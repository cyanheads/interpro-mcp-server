/**
 * @fileoverview Entry-filtered InterPro taxonomy nodes and immediate children.
 * @module mcp-server/tools/definitions/interpro-get-entry-taxonomy.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatInterpro } from '@/services/interpro/format.js';
import { getInterproService } from '@/services/interpro/interpro-service.js';
import { resolveEntry } from '@/services/interpro/routing.js';
import {
  AccessionSchema,
  detailSchema,
  JsonObjectSchema,
  optionalString,
  SourceDatabaseSchema,
} from '@/services/interpro/schemas.js';
import { UPSTREAM_ERRORS } from '@/services/interpro/upstream-errors.js';

const ROOT_TAXON = '1';
const TAXON_ID = /^[1-9][0-9]*$/;
const TaxonIdSchema = z.string().max(10).regex(TAXON_ID);
const TaxonNameSchema = z.object({ name: z.string().nullish() });
const TaxonMetadataSchema = z.object({
  accession: TaxonIdSchema,
  name: TaxonNameSchema.nullish(),
});
const CounterSchema = z.number().int().nonnegative();
const CountersSchema = z.object({
  proteins: CounterSchema.nullish(),
  proteomes: CounterSchema.nullish(),
  structures: CounterSchema.nullish(),
});
const FilteredTaxonomySchema = z.object({
  metadata: TaxonMetadataSchema.extend({
    children: z.array(TaxonIdSchema).nullish(),
    counters: CountersSchema.nullish(),
  }),
  children: z.record(TaxonIdSchema, CountersSchema.nullable()).nullish(),
  names: z.record(TaxonIdSchema, TaxonNameSchema.nullable()).nullish(),
});
const TaxonSchema = z.object({
  taxId: z.string().describe('NCBI taxon ID, accepted as taxonId in the next traversal call.'),
  name: z.string().optional().describe('Scientific name, when supplied by InterPro.'),
  proteins: CounterSchema.optional().describe(
    'Protein count from entry-filtered taxonomy, when supplied.',
  ),
  proteomes: CounterSchema.optional().describe(
    'Proteome count from entry-filtered taxonomy, when supplied.',
  ),
  structures: CounterSchema.optional().describe(
    'Structure count from entry-filtered taxonomy, when supplied.',
  ),
});

function taxon(
  taxId: string,
  name: string | null | undefined,
  counters?: z.infer<typeof CountersSchema> | null,
) {
  return {
    taxId,
    ...(name == null ? {} : { name }),
    ...(counters?.proteins == null ? {} : { proteins: counters.proteins }),
    ...(counters?.proteomes == null ? {} : { proteomes: counters.proteomes }),
    ...(counters?.structures == null ? {} : { structures: counters.structures }),
  };
}

/** Read the filtered taxonomy for one entry and one NCBI taxon. */
export const interproGetEntryTaxonomy = tool('interpro_get_entry_taxonomy', {
  title: 'InterPro entry taxonomy',
  description:
    'Retrieve entry-filtered counts and named immediate child taxa for one NCBI taxonomy node. Use taxonId 1 for the root, then pass a child taxId to walk deeper or to interpro_find_proteins_by_domain.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  auth: ['tool:interpro_get_entry_taxonomy:read'],
  input: z.object({
    accession: AccessionSchema.describe(
      'InterPro or member-database entry accession, such as IPR011615 or PF00870.',
    ),
    sourceDatabase: optionalString(SourceDatabaseSchema).describe(
      'Entry database slug, inferred from standard accession prefixes when omitted.',
    ),
    taxonId: z
      .string()
      .trim()
      .max(10)
      .regex(TAXON_ID)
      .describe(
        'Positive NCBI taxonomy identifier as a string, such as 9606 for humans or 1 for the root.',
      ),
  }),
  output: z.object({
    accession: z.string().describe('Canonical entry accession.'),
    sourceDatabase: SourceDatabaseSchema,
    node: TaxonSchema.describe('Requested taxonomy node. Missing counters are unknown.'),
    children: z
      .array(TaxonSchema.describe('One filtered child taxon with its available counters.'))
      .optional()
      .describe(
        'Immediate children in the entry-filtered taxonomy. Empty means InterPro supplied no filtered children. Omitted means the filtered children are unavailable.',
      ),
    sourceUrl: z.string().describe('Official entry-filtered taxonomy API URL.'),
  }),
  enrichment: {
    notice: z.string().optional().describe('Availability of the requested filtered taxonomy.'),
  },
  errors: [
    {
      reason: 'database_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Explicit database conflicts with accession routing.',
      retryable: false,
      recovery:
        'Call interpro_list_reference with topic accession_patterns, then retry with the matching sourceDatabase.',
      thrownBy: 'service',
    },
    {
      reason: 'accession_source_unknown',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No inferred or explicit entry database.',
      retryable: false,
      recovery:
        'Call interpro_search_entries and retry with the accession and source database returned.',
      thrownBy: 'service',
    },
    {
      reason: 'entry_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The accession is a set, or entry detail returns HTTP 204 or 404 during selector verification.',
      retryable: false,
      recovery:
        'Call interpro_search_entries in the correct database, or interpro_list_reference with topic accession_patterns.',
      thrownBy: 'service',
    },
    {
      reason: 'taxon_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Taxonomy detail returns HTTP 204 or 404 during selector verification.',
      retryable: false,
      recovery:
        'Use a valid NCBI taxonomy identifier, such as a child taxId returned by this tool.',
      thrownBy: 'service',
    },
    {
      reason: 'entry_withdrawn',
      code: JsonRpcErrorCode.NotFound,
      when: 'InterPro reports a withdrawn record with HTTP 410.',
      retryable: false,
      recovery:
        'Call interpro_search_entries for a current replacement; consult interpro_list_reference with topic databases for source names.',
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The shared fifty-second deadline expires during the taxonomy or selector detail reads.',
      retryable: true,
      recovery: 'Wait a few seconds and repeat the same taxonomy request.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_shape_invalid',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The upstream shape or the returned taxon identity is incompatible.',
      retryable: false,
      recovery:
        'Retry the same tool later; call interpro_list_reference with topic release to check upstream availability.',
    },
    ...UPSTREAM_ERRORS,
  ],
  async handler({ accession, sourceDatabase, taxonId }, ctx) {
    const target = resolveEntry(accession, sourceDatabase);
    const service = getInterproService();
    const call = service.begin(ctx);
    const taxonPath = ['taxonomy', 'uniprot', taxonId];
    const entryPath = ['entry', target.sourceDatabase, target.accession];
    const { data, sourceUrl } = await service.request(
      call,
      [...taxonPath, ...entryPath],
      { filter_by_entry: target.accession },
      FilteredTaxonomySchema,
    );
    if (data?.metadata.accession === taxonId) {
      const { metadata, names } = data;
      if (metadata.children == null)
        ctx.enrich.notice('InterPro did not supply filtered child IDs for this taxon.');
      const children = metadata.children?.map((id) =>
        taxon(id, names?.[id]?.name, data.children?.[id]),
      );
      return {
        ...target,
        node: taxon(taxonId, metadata.name?.name ?? names?.[taxonId]?.name, metadata.counters),
        ...(children === undefined ? {} : { children }),
        sourceUrl,
      };
    }
    if (data && data.metadata.accession !== ROOT_TAXON)
      throw ctx.fail('upstream_shape_invalid', 'InterPro returned a different taxonomy node.');

    /** The filtered endpoint can be empty or return the root for a valid non-root request. */
    await service.request(call, entryPath, {}, detailSchema(JsonObjectSchema), {
      missing: { reason: 'entry_not_found', ...target },
    });
    const verified = await service.request(call, taxonPath, {}, detailSchema(TaxonMetadataSchema), {
      missing: { reason: 'taxon_not_found', accession: taxonId, sourceDatabase: 'uniprot' },
    });
    if (verified.data?.metadata.accession !== taxonId)
      throw ctx.fail(
        'upstream_shape_invalid',
        'InterPro taxonomy detail returned a different node.',
      );
    ctx.enrich.notice(
      'The entry and taxon exist, but InterPro did not supply a filtered node for this pair. Counts and filtered children are unavailable.',
    );
    return { ...target, node: taxon(taxonId, verified.data.metadata.name?.name), sourceUrl };
  },
  format: formatInterpro,
});
