/**
 * @fileoverview Cursor-paged entry and signature discovery.
 * @module mcp-server/tools/definitions/interpro-search-entries.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  continuation,
  decodeCursor,
  encodeCursor,
  pageGuidance,
} from '@/services/interpro/cursors.js';
import { SearchQuerySchema, searchPage } from '@/services/interpro/fold-query.js';
import { formatInterpro, normalizeImages } from '@/services/interpro/format.js';
import {
  getInterproService,
  type InterproCall,
  idleRead,
} from '@/services/interpro/interpro-service.js';
import { keywordSearch } from '@/services/interpro/keyword-search.js';
import { ENTRY_ROUTES } from '@/services/interpro/routing.js';
import {
  EntrySummarySchema,
  EntryTypeSchema,
  JsonValueSchema,
  listSchema,
  OptionalEntryTypeSchema,
  optionalString,
  PageSchema,
  SourceDatabaseSchema,
  vocabularyInput,
} from '@/services/interpro/schemas.js';
import { UPSTREAM_ERRORS } from '@/services/interpro/upstream-errors.js';

const OPERATION = 'interpro_search_entries';
const MAX_LIMIT = 100;
const QuerySchema = z.object({
  sourceDatabase: SourceDatabaseSchema,
  query: z.string().optional().describe('Applied text search.'),
  keywords: z.string().optional().describe('Words searched in the EBI Search InterPro index.'),
  entryType: EntryTypeSchema.optional().describe('Applied entry type.'),
  goTerm: z.string().optional().describe('Applied GO identifier.'),
  goCategory: z.enum(['P', 'F', 'C']).optional().describe('Applied GO category.'),
  integratedInto: z.string().optional().describe('Applied integrating InterPro accession.'),
});
const EntryPageSchema = listSchema(
  z.object({ metadata: EntrySummarySchema.describe('Entry summary.') }).catchall(JsonValueSchema),
);

/** Search or browse one database without per-record detail requests. */
export const interproSearchEntries = tool(OPERATION, {
  title: 'Search InterPro entries',
  description:
    'Search InterPro entries and member signatures by a case-insensitive substring of the full name, short name, or accession, preserving word order and punctuation. Alternatively, use keywords for all words across indexed fields including names and descriptions via EBI Search. Both modes accept entry type. Only query or browsing supports GO annotation and integration filters. GO filters require sourceDatabase interpro; integratedInto selects member signatures for an InterPro accession. Results are cursor-paged; use interpro_get_entry for full metadata.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  auth: ['tool:interpro_search_entries:read'],
  input: z.object({
    sourceDatabase: vocabularyInput(SourceDatabaseSchema.default('interpro')).describe(
      'Database to search; defaults to interpro.',
    ),
    keywords: optionalString(SearchQuerySchema).describe(
      'All words in any order via EMBL-EBI Search, including descriptions and cross-references. Punctuation separates words. AND, OR and NOT are literal words. Combine only with sourceDatabase, entryType, limit and cursor. Results in relevance order, up to the first 100,000 hits.',
    ),
    query: optionalString(SearchQuerySchema).describe(
      'Case-insensitive substring of the full name, short name, or accession. Word order and punctuation matter. After a literal miss, the tool may retry once with normalized quotes, dashes, whitespace and spelled-out Greek letters. Descriptions are outside the search. Omit all filters to browse the database.',
    ),
    entryType: OptionalEntryTypeSchema.describe('Entry annotation type.'),
    goTerm: vocabularyInput(
      z
        .string()
        .regex(/^GO:\d{7}$/)
        .optional(),
      'upper',
    ).describe(
      'GO annotation identifier such as GO:0003677; requires sourceDatabase interpro and cannot combine with goCategory.',
    ),
    goCategory: vocabularyInput(z.enum(['P', 'F', 'C']).optional(), 'upper').describe(
      'GO category: P biological process, F molecular function, C cellular component; requires sourceDatabase interpro and cannot combine with goTerm.',
    ),
    integratedInto: optionalString(
      z
        .string()
        .trim()
        .regex(/^IPR\d{6}$/i),
    ).describe(
      'Integrating InterPro accession; requires a member sourceDatabase. An empty first page checks that the InterPro entry exists. A notice identifies unfinished checks.',
    ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(20)
      .describe(
        'Positive integer page size; values above 100 are clamped to 100 with a notice; defaults to 20.',
      ),
    cursor: optionalString(z.string().trim().max(4096)).describe(
      'Opaque nextCursor from this tool with unchanged filters; limit may change.',
    ),
  }),
  output: z.object({
    query: QuerySchema.describe('Applied canonical filters.'),
    entries: z
      .array(
        EntrySummarySchema.extend({
          go_ids: z
            .array(z.string())
            .optional()
            .describe(
              'GO identifiers supplied by EBI Search for keyword hits, without labels or categories.',
            ),
        }).describe('InterPro entry summary or EBI Search keyword hit.'),
      )
      .describe(
        'Keyword summaries omit integration, short names and full descriptions. Use interpro_get_entry for details.',
      ),
    page: PageSchema.describe('Continuation and upstream total.'),
    sourceUrl: z.string().describe('Official API source URL.'),
  }),
  enrichment: {
    notice: z.string().optional().describe('Interpretation or recovery guidance.'),
    totalCount: z.number().optional().describe('Upstream total matching records.'),
    truncated: z.boolean().optional().describe('More records remain.'),
    shown: z.number().int().optional().describe('Records returned in this page.'),
    cap: z.number().int().optional().describe('Effective page size after clamping.'),
    effectiveQuery: z.string().optional().describe('Applied filters as JSON.'),
  },
  errors: [
    {
      reason: 'incompatible_keyword_filters',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Keywords are combined with query, GO filters or integratedInto.',
      retryable: false,
      recovery:
        'Use keywords with only sourceDatabase, entryType, limit and cursor, or omit keywords.',
    },
    {
      reason: 'invalid_keywords',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A nonblank keyword search contains no letters or numbers.',
      retryable: false,
      recovery: 'Include at least one word or identifier in keywords.',
      thrownBy: 'service',
    },
    {
      reason: 'ebi_search_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The EBI Search index has a network or server failure.',
      retryable: true,
      recovery:
        'Retry the keyword search later. For a known name or accession, use query instead of keywords.',
      thrownBy: 'service',
    },
    {
      reason: 'incompatible_go_filters',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both goTerm and goCategory are supplied.',
      retryable: false,
      recovery:
        'Search with goTerm alone or goCategory alone; either supports query and entryType filters.',
    },
    {
      reason: 'go_filters_require_interpro',
      code: JsonRpcErrorCode.ValidationError,
      when: 'goTerm or goCategory is supplied for a member sourceDatabase.',
      retryable: false,
      recovery:
        "Search interpro_search_entries with sourceDatabase interpro and the GO filter, then read each result's member_databases with interpro_get_entry or search the member database with integratedInto set to that InterPro accession.",
    },
    {
      reason: 'database_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Integration filtering is requested on the integrating database.',
      retryable: false,
      recovery:
        'Call interpro_list_reference with topic accession_patterns, then retry with the matching sourceDatabase.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Cursor decoding or scope fails, or upstream rejects continuation.',
      retryable: false,
      recovery:
        'Repeat the same tool without cursor to restart pagination, keeping the intended filters.',
      thrownBy: 'service',
    },
    {
      reason: 'entry_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'An empty search names a missing integratedInto entry.',
      retryable: false,
      recovery:
        'Search interpro_search_entries in the interpro database for a current integratedInto accession.',
      thrownBy: 'service',
    },
    {
      reason: 'entry_withdrawn',
      code: JsonRpcErrorCode.NotFound,
      when: 'InterPro answers the search with HTTP 410, reporting a withdrawn record.',
      retryable: false,
      recovery:
        'Repeat interpro_search_entries with integratedInto set to a current InterPro accession, or without it; consult interpro_list_reference with topic databases for source names.',
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The shared fifty-second budget expires during search or entry verification.',
      retryable: true,
      recovery:
        'Retry interpro_search_entries after waiting, with a smaller limit for a lighter page.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_shape_invalid',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Upstream JSON, structure, or continuation is incompatible.',
      retryable: false,
      recovery:
        'Retry the same tool later; call interpro_list_reference with topic release to check upstream availability.',
      thrownBy: 'service',
    },
    ...UPSTREAM_ERRORS,
  ],
  async handler(input, ctx) {
    if (input.keywords && (input.query || input.goTerm || input.goCategory || input.integratedInto))
      throw ctx.fail(
        'incompatible_keyword_filters',
        'Use keywords separately from query, goTerm, goCategory and integratedInto.',
      );
    if (input.sourceDatabase !== 'interpro' && (input.goTerm || input.goCategory))
      throw ctx.fail(
        'go_filters_require_interpro',
        'GO filters select InterPro annotations and require sourceDatabase interpro.',
      );
    if (input.goTerm && input.goCategory)
      throw ctx.fail('incompatible_go_filters', 'goTerm and goCategory cannot be combined.');
    const limit = Math.min(input.limit, MAX_LIMIT);
    const notices =
      input.limit > limit ? [`Requested limit ${input.limit} was clamped to ${limit}.`] : [];
    if (input.integratedInto && input.sourceDatabase === 'interpro')
      throw ctx.fail('database_mismatch', 'integratedInto requires a member sourceDatabase.');
    const finish = (query: z.infer<typeof QuerySchema>, page: z.infer<typeof PageSchema>) => {
      ctx.enrich.total(page.total);
      ctx.enrich.echo(JSON.stringify(query));
      if (page.hasMore) {
        notices.push(pageGuidance(OPERATION, 'entries', limit, MAX_LIMIT));
        ctx.enrich.truncated({ shown: page.returned, cap: limit, guidance: notices.join(' ') });
      } else if (notices.length) ctx.enrich.notice(notices.join(' '));
    };
    const service = getInterproService();
    const call = service.begin(ctx);
    if (input.keywords) {
      const query = {
        sourceDatabase: input.sourceDatabase,
        keywords: input.keywords,
        ...(input.entryType && { entryType: input.entryType }),
      };
      const { entries, page, sourceUrl, notice } = await keywordSearch(
        service,
        call,
        OPERATION,
        query,
        input.cursor,
        limit,
      );
      if (notice) notices.push(notice);
      if (!page.total)
        notices.push(
          'No keyword hits in EBI Search. Try fewer words or a different sourceDatabase.',
        );
      finish(query, page);
      return { query, entries, page, sourceUrl };
    }
    const query = {
      sourceDatabase: input.sourceDatabase,
      ...(input.query ? { query: input.query } : {}),
      ...(input.entryType ? { entryType: input.entryType } : {}),
      ...(input.goTerm ? { goTerm: input.goTerm } : {}),
      ...(input.goCategory ? { goCategory: input.goCategory } : {}),
      ...(input.integratedInto ? { integratedInto: input.integratedInto.toUpperCase() } : {}),
    };
    const read = (request: InterproCall, search: string | undefined, cursor: string | undefined) =>
      service.request(
        request,
        ['entry', query.sourceDatabase],
        {
          search,
          type: query.entryType,
          go_term: query.goTerm,
          go_category: query.goCategory,
          integrated: query.integratedInto,
          page_size: limit,
          cursor,
        },
        EntryPageSchema,
        { continuation: cursor !== undefined },
      );
    const cursorForBrowse = query.query ? undefined : decodeCursor(input.cursor, OPERATION, query);
    const {
      cursor,
      response,
      notice,
      incomplete,
      query: applied,
    } = query.query
      ? await searchPage(call, input.cursor, OPERATION, { ...query, query: query.query }, read)
      : {
          cursor: cursorForBrowse,
          response: await read(call, undefined, cursorForBrowse),
          incomplete: false,
          notice: undefined,
          query: undefined,
        };
    if (applied) query.query = applied;
    if (notice) notices.push(notice);
    const entries = normalizeImages(response.data?.results.map((row) => row.metadata) ?? []);
    const next = continuation(response.data?.next ?? null, new Set(cursor ? [cursor] : []));
    const page = {
      total: response.data?.count ?? 0,
      returned: entries.length,
      limit,
      hasMore: next !== undefined,
      ...(next ? { nextCursor: encodeCursor(OPERATION, query, next) } : {}),
    };
    let unverified = false;
    const accession = query.integratedInto;
    if (!cursor && !next && !entries.length && page.total === 0 && accession) {
      const check = await idleRead(call, (idle) =>
        service.confirm(idle, ['entry', 'interpro', accession], {
          reason: 'entry_not_found',
          sourceDatabase: 'interpro',
          accession,
        }),
      );
      if (check.unavailable) {
        unverified = true;
        notices.push(
          `${check.unavailable} ${accession} remains unverified. Check the accession with interpro_get_entry.`,
        );
      }
    }
    if (!entries.length && !incomplete && !unverified) {
      const memberText =
        input.sourceDatabase === 'interpro' &&
        applied &&
        ENTRY_ROUTES.some((route) => route.source !== 'interpro' && route.pattern.test(applied));
      notices.push(
        'No entries matched the applied filters. Remove query, entryType, goTerm, goCategory, or integratedInto filters that are present; call interpro_list_reference with topic databases to check sourceDatabase.' +
          (memberText
            ? ' Use interpro_get_entry with the accession to infer its member database.'
            : ''),
      );
      if (!cursor && !next && page.total === 0 && applied && /[\p{L}\p{N}]/u.test(applied))
        notices.push(
          'For all words across indexed fields including descriptions, use keywords instead of query. Omit GO and integration filters.',
        );
      if (page.total === 0 && applied && /\s/.test(applied))
        notices.push(
          'Retry with one distinctive word, such as p53, or match the entry name’s word order and punctuation.',
        );
    }
    finish(query, page);
    return { query, entries, page, sourceUrl: response.sourceUrl };
  },
  format: formatInterpro,
});
