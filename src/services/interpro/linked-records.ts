/**
 * @fileoverview Whole-record pages from InterPro entry links and PANTHER family listings.
 * @module services/interpro/linked-records
 */
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { continuation } from './cursors.js';
import type { InterproCall, InterproService } from './interpro-service.js';
import type { resolveEntry } from './routing.js';
import { JsonObjectSchema, JsonValueSchema, listSchema } from './schemas.js';

/** InterPro returns up to 200 subfamilies per request. */
export const MAX_LINKED_LIMIT = 200;
/** Select a single collection, independent of the projected detail sections. */
export const LinkedKindSchema = z.enum(['pathways', 'interactions', 'subfamilies']);
type Kind = z.infer<typeof LinkedKindSchema>;

const Pathway = z
  .object({
    id: z.string().min(1).describe('Pathway identifier in its source database.'),
    name: z.string().nullish().describe('Pathway name when supplied.'),
  })
  .catchall(JsonValueSchema);
const Pathways = z.object({ pathways: z.record(z.string().min(1), z.array(Pathway)) });
const Interaction = z
  .object({
    intact_id: z.string().min(1).describe('IntAct interaction identifier.'),
    molecule_1: JsonObjectSchema.describe('First participant, including its identifiers.'),
    molecule_2: JsonObjectSchema.describe('Second participant, including its identifiers.'),
  })
  .catchall(JsonValueSchema);
const Interactions = z.object({ interactions: z.array(Interaction) });
const Subfamily = z
  .object({
    metadata: z
      .object({
        accession: z
          .string()
          .regex(/^PTHR\d+:SF\d+$/)
          .describe('PANTHER subfamily accession.'),
        source_database: z.literal('panther').describe('Subfamily source database.'),
        integrated: z.string().nullish().describe('Parent PANTHER family when provided.'),
        go_terms: z
          .array(JsonObjectSchema)
          .nullish()
          .describe('Complete GO annotations when supplied.'),
      })
      .catchall(JsonValueSchema)
      .describe('Complete PANTHER subfamily metadata.'),
  })
  .catchall(JsonValueSchema);
const Subfamilies = listSchema(Subfamily);

const Page = z.object({
  total: z.number().int().nonnegative().describe('Total records in this linked collection.'),
  offset: z.number().int().nonnegative().describe('Zero-based offset into the collection.'),
  limit: z.number().int().positive().describe('Effective linked page size.'),
  returned: z.number().int().nonnegative().describe('Whole records on this page.'),
  hasMore: z.boolean().describe('Whether more linked records remain.'),
  nextOffset: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Next linkedOffset when more records remain.'),
});
/** Each collection has a distinct record shape, including all unknown source fields. */
export const LinkedPageSchema = z.discriminatedUnion('kind', [
  Page.extend({
    kind: z.literal('pathways').describe('Pathways grouped upstream by database.'),
    records: z
      .array(
        z
          .object({
            database: z.string().describe('Source database key from the pathway collection.'),
            pathway: Pathway.describe('Complete upstream pathway.'),
          })
          .describe('Pathway and its source.'),
      )
      .describe('Pathways in source order.'),
  }).describe('InterPro pathway page.'),
  Page.extend({
    kind: z.literal('interactions').describe('Molecular interactions.'),
    records: z
      .array(Interaction.describe('Complete interaction.'))
      .describe('Interactions in source order.'),
  }).describe('InterPro interaction page.'),
  Page.extend({
    kind: z.literal('subfamilies').describe('PANTHER family members.'),
    records: z
      .array(Subfamily.describe('Complete subfamily.'))
      .describe('Subfamilies in source order.'),
  }).describe('PANTHER subfamily page.'),
]);

/** Called after a successful detail read. An initial 204 here describes an empty collection. */
export async function linkedRecords(
  service: InterproService,
  call: InterproCall,
  target: ReturnType<typeof resolveEntry>,
  kind: Kind,
  offset: number,
  limit: number,
): Promise<z.infer<typeof LinkedPageSchema>> {
  const path = ['entry', target.sourceDatabase, target.accession];
  const options = { auxiliary: 'linked records' } as const;
  function page(total: number, returned: number) {
    const nextOffset = offset + returned;
    const hasMore = nextOffset < total;
    return { total, returned, offset, limit, hasMore, ...(hasMore && { nextOffset }) };
  }
  if (kind === 'pathways') {
    const { data } = await service.request(call, path, { pathways: '' }, Pathways, options);
    const records = [];
    let total = 0;
    for (const [database, pathways] of Object.entries(data?.pathways ?? {})) {
      for (const pathway of pathways) {
        if (total >= offset && records.length < limit) records.push({ database, pathway });
        total++;
      }
    }
    return { kind, records, ...page(total, records.length) };
  }
  if (kind === 'interactions') {
    const { data } = await service.request(call, path, { interactions: '' }, Interactions, options);
    const rows = data?.interactions ?? [];
    const records = rows.slice(offset, offset + limit);
    return { kind, records, ...page(rows.length, records.length) };
  }

  const seen = new Set<string>();
  const records: z.infer<typeof Subfamily>[] = [];
  let cursor: string | undefined;
  let total: number | undefined;
  let consumed = 0;
  do {
    const { data } = await service.request(
      call,
      path,
      { subfamilies: '', page_size: MAX_LINKED_LIMIT, cursor },
      Subfamilies,
      options,
    );
    if (!data && !cursor) return { kind, records, ...page(0, 0) };
    if (!data || (total !== undefined && total !== data.count))
      throw serviceUnavailable('PANTHER subfamily listing changed during pagination.', {
        reason: 'upstream_shape_invalid',
        retryable: false,
      });
    total = data.count;
    if (data.results.some(({ metadata }) => !metadata.accession.startsWith(`${target.accession}:`)))
      throw serviceUnavailable('PANTHER returned a subfamily outside the requested family.', {
        reason: 'upstream_shape_invalid',
        retryable: false,
      });
    cursor = continuation(data.next, seen);
    if (cursor) seen.add(cursor);
    const end = consumed + data.results.length;
    const moreExpected = end < total;
    if (end > total || Boolean(cursor) !== moreExpected || (cursor && !data.results.length))
      throw serviceUnavailable('PANTHER subfamily count and continuation disagree.', {
        reason: 'upstream_shape_invalid',
        retryable: false,
      });
    const start = Math.max(0, offset - consumed);
    records.push(...data.results.slice(start, start + limit - records.length));
    consumed = end;
  } while (cursor && records.length < limit && offset < total);
  return { kind, records, ...page(total, records.length) };
}
