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
import { ENTRY_ROUTES } from '@/services/interpro/routing.js';
import {
  defaultedString,
  EntrySummarySchema,
  EntryTypeSchema,
  JsonValueSchema,
  listSchema,
  optionalString,
  PageSchema,
  SourceDatabaseSchema,
} from '@/services/interpro/schemas.js';
import { UPSTREAM_ERRORS } from '@/services/interpro/upstream-errors.js';

const OPERATION = 'interpro_search_entries';
const MAX_LIMIT = 100;
const QuerySchema = z.object({
  sourceDatabase: SourceDatabaseSchema,
  query: z.string().optional().describe('Applied text search.'),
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
    'Search InterPro entries and member signatures by a case-insensitive substring of the full name, short name, or accession, preserving word order and punctuation. Filter by entry type or GO annotation. GO filters require sourceDatabase interpro; integratedInto selects member signatures for an InterPro accession. Results are cursor-paged; use interpro_get_entry for full metadata.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  auth: ['tool:interpro_search_entries:read'],
  input: z.object({
    sourceDatabase: defaultedString(SourceDatabaseSchema.default('interpro')).describe(
      'Database to search; defaults to interpro.',
    ),
    query: optionalString(SearchQuerySchema).describe(
      'Case-insensitive substring of the full name, short name, or accession. Word order and punctuation matter. After a literal miss, the tool may retry once with normalized quotes, dashes, whitespace and spelled-out Greek letters. Descriptions are outside the search. Omit all filters to browse the database.',
    ),
    entryType: optionalString(EntryTypeSchema).describe('Entry annotation type.'),
    goTerm: optionalString(
      z
        .string()
        .trim()
        .regex(/^GO:\d{7}$/),
    ).describe(
      'GO annotation identifier such as GO:0003677; requires sourceDatabase interpro and cannot combine with goCategory.',
    ),
    goCategory: optionalString(z.enum(['P', 'F', 'C'])).describe(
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
      .array(EntrySummarySchema.describe('Complete entry summary.'))
      .describe('Complete entry summaries from this page.'),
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
    const query = {
      sourceDatabase: input.sourceDatabase,
      ...(input.query ? { query: input.query } : {}),
      ...(input.entryType ? { entryType: input.entryType } : {}),
      ...(input.goTerm ? { goTerm: input.goTerm } : {}),
      ...(input.goCategory ? { goCategory: input.goCategory } : {}),
      ...(input.integratedInto ? { integratedInto: input.integratedInto.toUpperCase() } : {}),
    };
    const service = getInterproService();
    const call = service.begin(ctx);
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
    ctx.enrich.total(page.total);
    ctx.enrich.echo(JSON.stringify(query));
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
      if (page.total === 0 && applied && /\s/.test(applied))
        notices.push(
          'Retry with one distinctive word, such as p53, or match the entry name’s word order and punctuation.',
        );
    }
    if (next) {
      notices.push(pageGuidance(OPERATION, 'entries', limit, MAX_LIMIT));
      ctx.enrich.truncated({ shown: entries.length, cap: limit, guidance: notices.join(' ') });
    } else if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { query, entries, page, sourceUrl: response.sourceUrl };
  },
  format: formatInterpro,
});
