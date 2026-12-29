/**
 * @fileoverview InterPro entry taxonomy traversal, ranked listings and organism search.
 * @module mcp-server/tools/definitions/interpro-get-entry-taxonomy.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  continuation,
  decodePositionCursor,
  encodeCursor,
  encodePositionCursor,
  pageGuidance,
} from '@/services/interpro/cursors.js';
import { SearchQuerySchema, searchPage } from '@/services/interpro/fold-query.js';
import { formatInterpro } from '@/services/interpro/format.js';
import { getInterproService } from '@/services/interpro/interpro-service.js';
import { RankSchema, rankedTaxa } from '@/services/interpro/ranked-taxa.js';
import { resolveEntry } from '@/services/interpro/routing.js';
import {
  AccessionSchema,
  detailSchema,
  listSchema,
  OptionalSourceDatabaseSchema,
  optionalString,
  PageSchema,
  SourceDatabaseSchema,
  vocabularyInput,
} from '@/services/interpro/schemas.js';
import { UPSTREAM_ERRORS } from '@/services/interpro/upstream-errors.js';

const TOOL = 'interpro_get_entry_taxonomy';
const MAX_LIMIT = 100;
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
    'Total proteomes in this taxon across all entries, when supplied.',
  ),
  structures: CounterSchema.optional().describe(
    'Structure count from entry-filtered taxonomy, when supplied.',
  ),
});

const MatchSchema = TaxonSchema.pick({ taxId: true, name: true }).extend({
  parentTaxId: z
    .string()
    .optional()
    .describe(
      'Parent taxon ID when supplied. In ranked results only the immediately preceding rank qualifies.',
    ),
});
const SearchRows = listSchema(
  z.object({
    metadata: z.object({
      accession: TaxonIdSchema,
      name: z.string().nullish(),
      parent: TaxonIdSchema.nullish(),
    }),
  }),
);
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

/** Walk a node, list a rank or search for taxa within one entry. */
export const interproGetEntryTaxonomy = tool(TOOL, {
  title: 'InterPro entry taxonomy',
  description:
    'Walk an entry’s taxonomy by taxonId (1 for root). Node and child proteins and structures are entry-specific. Proteomes are taxon-wide totals. Add rank to list represented taxa at or below the node, or supply query instead of taxonId for entry-scoped organism search. Pass a taxId to interpro_find_proteins_by_domain.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  auth: ['tool:interpro_get_entry_taxonomy:read'],
  input: z.object({
    accession: AccessionSchema.describe(
      'InterPro or member-database entry accession, such as IPR011615 or PF00870.',
    ),
    sourceDatabase: OptionalSourceDatabaseSchema.describe(
      'Entry database slug, inferred from standard accession prefixes when omitted.',
    ),
    taxonId: z
      .string()
      .trim()
      .max(10)
      .regex(TAXON_ID)
      .optional()
      .describe(
        'Positive NCBI taxonomy identifier as a string, such as 9606 for humans or 1 for the root.',
      ),
    rank: vocabularyInput(RankSchema.optional()).describe(
      'List this rank at or below taxonId in the reduced tree. Omit to walk immediate children.',
    ),
    query: SearchQuerySchema.optional().describe(
      'Organism name or taxon ID in place of taxonId. A spelling variant may be tried after an empty first page.',
    ),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Page size for rank or query only. Defaults to 20, clamped to 100 with a notice.'),
    cursor: optionalString(z.string().trim().max(4096)).describe(
      'Next rank or search page with unchanged selectors.',
    ),
  }),
  output: z.object({
    accession: z.string().describe('Canonical entry accession.'),
    sourceDatabase: SourceDatabaseSchema,
    node: TaxonSchema.optional().describe(
      'Requested node in traversal mode. Missing counters are unknown.',
    ),
    query: z.string().optional().describe('Applied organism search spelling.'),
    matches: z
      .array(MatchSchema.describe('One upstream search match.'))
      .optional()
      .describe('Organism search results for this page.'),
    taxonId: z.string().optional().describe('Requested anchor in rank mode.'),
    rank: RankSchema.optional().describe('Requested rank.'),
    taxa: z
      .array(
        MatchSchema.extend({
          rank: RankSchema.describe('Represented taxonomic rank.'),
          proteins: CounterSchema.optional().describe('Matching proteins reported for the taxon.'),
          species: CounterSchema.optional().describe('Matching species reported for the taxon.'),
        }).describe('One represented taxon.'),
      )
      .optional()
      .describe('Ranked taxa in tree order, absent when the anchor is unavailable.'),
    page: PageSchema.extend({
      total: CounterSchema.optional().describe('Total matches when known.'),
      hasMore: z.boolean().describe('Whether another page is available.'),
    })
      .optional()
      .describe('Continuation for search or ranked taxa.'),
    children: z
      .array(TaxonSchema.describe('One filtered child taxon with its available counters.'))
      .optional()
      .describe(
        'Immediate children in the entry-filtered taxonomy. Empty means InterPro supplied no filtered children. Omitted means the filtered children are unavailable.',
      ),
    sourceUrl: z.string().describe('Official API URL for the traversal, ranked tree or search.'),
  }),
  enrichment: {
    notice: z.string().optional().describe('Availability, spelling and pagination guidance.'),
    totalCount: z.number().optional().describe('Known number of matches.'),
    truncated: z.boolean().optional().describe('More records remain.'),
    shown: z.number().int().optional().describe('Records in this page.'),
    cap: z.number().int().optional().describe('Effective page size.'),
  },
  errors: [
    {
      reason: 'invalid_target',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Missing or conflicting taxonomy selectors, or pagination without rank or query.',
      retryable: false,
      recovery:
        'Supply exactly one of taxonId and query. Use rank only with taxonId, and limit or cursor only with rank or query.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Invalid continuation, changed entry or taxonomy selectors, or upstream rejection of a continuation.',
      retryable: false,
      recovery: 'Repeat the same taxonomy call without cursor to restart pagination.',
      thrownBy: 'service',
    },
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
      recovery:
        'Wait a few seconds and repeat the same taxonomy request. For a ranked tree, try walking by taxonId without rank, limit or cursor.',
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
    ...UPSTREAM_ERRORS.map((error) =>
      error.reason === 'upstream_timeout' || error.reason === 'upstream_response_too_large'
        ? {
            ...error,
            recovery:
              'After a timeout, wait and retry. For a large or slow tree, walk by taxonId without rank, limit or cursor. For name search try a smaller limit.',
          }
        : error,
    ),
  ],
  async handler(
    { accession, sourceDatabase, taxonId, query, rank, limit: requested, cursor },
    ctx,
  ) {
    if (
      (taxonId !== undefined && query !== undefined) ||
      (query && rank) ||
      (!rank && !query && (requested !== undefined || cursor))
    )
      throw ctx.fail(
        'invalid_target',
        'Supply taxonId for traversal or ranked taxa, or query alone for name search. Only listings accept limit and cursor.',
      );
    const target = resolveEntry(accession, sourceDatabase);
    const service = getInterproService();
    const call = service.begin(ctx);
    const entryPath = ['entry', target.sourceDatabase, target.accession];
    const missing = { reason: 'entry_not_found', ...target } as const;
    const limit = Math.min(requested ?? 20, MAX_LIMIT);
    const notices: string[] = [];
    if (requested && requested > limit) notices.push(`limit was clamped to ${limit}.`);
    function page(returned: number, total?: number, nextCursor?: string) {
      if (total != null) ctx.enrich.total(total);
      if (nextCursor) {
        notices.push(pageGuidance(TOOL, 'taxa', limit, MAX_LIMIT));
        ctx.enrich.truncated({ shown: returned, cap: limit, guidance: notices.join(' ') });
      } else if (notices.length) ctx.enrich.notice(notices.join(' '));
      return {
        returned,
        limit,
        hasMore: !!nextCursor,
        ...(total != null && { total }),
        ...(nextCursor && { nextCursor }),
      };
    }
    if (taxonId === undefined) {
      if (!query) throw ctx.fail('invalid_target', 'Supply a taxonId or query.');
      const scope = { ...target, query };
      const result = await searchPage(call, cursor, TOOL, scope, (request, search, token) =>
        service.request(
          request,
          ['taxonomy', 'uniprot', ...entryPath],
          { search, page_size: limit, cursor: token },
          SearchRows,
          { continuation: token !== undefined, missing: { ...missing, list: true } },
        ),
      );
      const { data, sourceUrl } = result.response;
      if (result.notice) notices.push(result.notice);
      const matches =
        data?.results.map(({ metadata }) => ({
          taxId: metadata.accession,
          ...(metadata.name != null && { name: metadata.name }),
          ...(metadata.parent != null && { parentTaxId: metadata.parent }),
        })) ?? [];
      const next = continuation(data?.next ?? null, new Set(result.cursor ? [result.cursor] : []));
      if (!matches.length) {
        if (!result.cursor) await service.confirm(call, entryPath, missing);
        notices.push(
          result.cursor
            ? 'This search page is empty.'
            : 'InterPro returned no matching taxa for this entry and search. This does not establish absence of the entry in an organism.',
        );
      }
      return {
        ...target,
        query: result.query,
        matches,
        sourceUrl,
        page: page(
          matches.length,
          data?.count ?? (result.cursor ? undefined : 0),
          next ? encodeCursor(TOOL, { ...target, query: result.query }, next) : undefined,
        ),
      };
    }
    const taxonPath = ['taxonomy', 'uniprot', taxonId];
    async function verifyTaxon(id: string) {
      const verified = await service.request(
        call,
        taxonPath,
        {},
        detailSchema(TaxonMetadataSchema),
        { missing: { reason: 'taxon_not_found', accession: id, sourceDatabase: 'uniprot' } },
      );
      if (verified.data?.metadata.accession !== id)
        throw ctx.fail(
          'upstream_shape_invalid',
          'InterPro taxonomy detail returned a different node.',
        );
      return verified.data.metadata;
    }
    if (rank) {
      const scope = { ...target, taxonId, rank };
      const offset = decodePositionCursor(cursor, TOOL, scope, CounterSchema) ?? 0;
      const { sourceUrl, listing } = await rankedTaxa(
        service,
        call,
        target,
        taxonId,
        rank,
        offset,
        limit,
      );
      if (!listing) {
        await verifyTaxon(taxonId);
        notices.push(
          'The taxon exists but is not represented in the supplied ranked data. Ranked results are unavailable. Try walking by taxonId without rank, limit or cursor.',
        );
        ctx.enrich.notice(notices.join(' '));
        return { ...scope, sourceUrl };
      }
      const { taxa, total } = listing;
      const end = offset + taxa.length;
      if (!taxa.length)
        notices.push(
          total
            ? 'This page is past the last ranked taxon.'
            : 'No taxa of this rank are represented at or below this node.',
        );
      return {
        ...scope,
        sourceUrl,
        taxa,
        page: page(
          taxa.length,
          total,
          end < total ? encodePositionCursor(TOOL, scope, end) : undefined,
        ),
      };
    }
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
    // Even a well-formed non-root response can point to an unrelated taxon.
    await service.confirm(call, entryPath, missing);
    const verified = await verifyTaxon(taxonId);
    ctx.enrich.notice(
      'The entry and taxon exist, but InterPro did not supply a filtered node for this pair. Counts and filtered children are unavailable.',
    );
    return { ...target, node: taxon(taxonId, verified.name?.name), sourceUrl };
  },
  format: formatInterpro,
});
