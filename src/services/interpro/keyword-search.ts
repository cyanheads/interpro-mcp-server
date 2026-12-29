/**
 * @fileoverview Literal all-word queries against the InterPro index in EMBL-EBI Search.
 * @module services/interpro/keyword-search
 */
import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { decodePositionCursor, encodePositionCursor } from './cursors.js';
import type { InterproCall, InterproService } from './interpro-service.js';
import { AccessionSchema, type EntryTypeSchema, type SourceDatabase } from './schemas.js';

const WINDOW = 100_000;
const Offset = z.number().int().positive().lt(WINDOW);
const Page = z.object({
  hitCount: z.number().int().nonnegative(),
  entries: z.array(
    z.object({
      id: AccessionSchema,
      fields: z.object({
        source_database: z.tuple([z.string()]),
        type: z.tuple([z.string().min(1)]),
        name: z.array(z.string()).max(1).optional(),
        GO: z.array(z.string()).optional(),
      }),
    }),
  ),
});
interface Selection {
  entryType?: z.infer<typeof EntryTypeSchema>;
  keywords: string;
  sourceDatabase: SourceDatabase;
}

/** Request one relevance-ordered page. The index accepts offsets only inside its result window. */
export async function keywordSearch(
  service: InterproService,
  call: InterproCall,
  operation: string,
  query: Selection,
  cursor: string | undefined,
  limit: number,
) {
  const words = query.keywords.normalize('NFC').match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu);
  if (!words)
    throw validationError('Keywords must include a letter or number.', {
      reason: 'invalid_keywords',
      retryable: false,
    });
  const start = decodePositionCursor(cursor, operation, query, Offset) ?? 0;
  const database = query.sourceDatabase.toUpperCase();
  const size = Math.min(limit, WINDOW - start);
  const { data, sourceUrl } = await service
    .request(
      call,
      'ebi-search',
      {
        query: words.map((word) => `"${word.toLowerCase()}"`).join(' AND '),
        facets: `source_database:${database}${query.entryType ? `,type:${query.entryType}` : ''}`,
        fields: 'name,type,source_database,GO',
        format: 'json',
        start,
        size,
      },
      Page,
      { continuation: start > 0 },
    )
    .catch((cause: unknown) => {
      call.ctx.signal.throwIfAborted();
      if (!(cause instanceof McpError) || cause.data?.reason !== 'upstream_unavailable')
        throw cause;
      throw serviceUnavailable(
        'EBI Search could not serve the InterPro keyword search.',
        {
          ...cause.data,
          reason: 'ebi_search_unavailable',
        },
        { cause },
      );
    });
  if (
    !data ||
    data.entries.length > size ||
    start + data.entries.length > data.hitCount ||
    (!data.entries.length && data.hitCount > start) ||
    data.entries.some(
      ({ fields }) =>
        fields.source_database[0] !== database ||
        (query.entryType && fields.type[0] !== query.entryType),
    )
  ) {
    throw serviceUnavailable('EBI Search returned an inconsistent keyword page.', {
      reason: 'upstream_shape_invalid',
      retryable: false,
    });
  }
  const entries = data.entries.map(({ id, fields }) => ({
    accession: id,
    source_database: query.sourceDatabase,
    type: fields.type[0],
    ...(fields.name?.[0] !== undefined ? { name: fields.name[0] } : {}),
    ...(fields.GO && { go_ids: fields.GO }),
  }));
  const next = start + entries.length;
  const hasMore = next < Math.min(data.hitCount, WINDOW);
  const page = {
    total: data.hitCount,
    returned: entries.length,
    limit,
    hasMore,
    ...(hasMore && { nextCursor: encodePositionCursor(operation, query, next) }),
  };
  const notice =
    data.hitCount > WINDOW
      ? 'EBI Search exposes only the first 100,000 hits. Narrow keywords or add an entryType filter to reach a smaller result set.'
      : undefined;
  return { entries, page, sourceUrl, notice };
}
