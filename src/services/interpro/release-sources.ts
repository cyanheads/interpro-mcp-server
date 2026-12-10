/**
 * @fileoverview Read the source database versions that belong to an InterPro release.
 * @module services/interpro/release-sources
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { InterproCall, InterproService } from './interpro-service.js';

const version = z.string().describe('Version reported by the source database.');
const releaseDate = z.string().describe('Release date reported by the source database.');

/** Every source slug remains present even when neither provenance field is known. */
export const ReleaseSourcesSchema = z
  .record(
    z.string(),
    z.object({ version: version.optional(), releaseDate: releaseDate.optional() }),
  )
  .describe('Version and release date by source database slug, where supplied.');
const rootSchema = z.object({
  databases: z.record(
    z.string(),
    z.object({ version: version.nullish(), releaseDate: releaseDate.nullish() }),
  ),
});

/** Bound the optional lookup, including pacing and reading the root response body. */
const SOURCE_LOOKUP_MS = 5000;

/** Keep the required release response available during source outages and release transitions. */
export async function readReleaseSources(
  service: InterproService,
  call: InterproCall,
  selectedVersion: string,
  advertisedVersions: readonly (string | null)[],
) {
  try {
    const root = await service.request(
      { ...call, deadline: Math.min(call.deadline, performance.now() + SOURCE_LOOKUP_MS) },
      [],
      {},
      rootSchema,
      { opportunistic: true },
    );
    if (
      !root.data ||
      root.data.databases.interpro?.version !== selectedVersion ||
      root.headers.get('interpro-version') !== selectedVersion ||
      advertisedVersions.some((header) => header !== null && header !== selectedVersion)
    ) {
      return {
        notice:
          'Source versions are unavailable for this InterPro release. The API root did not confirm the selected release.',
      } as const;
    }
    const sources = Object.fromEntries(
      Object.entries(root.data.databases).map(([slug, source]) => [
        slug,
        {
          ...(source.version != null ? { version: source.version } : {}),
          ...(source.releaseDate != null ? { releaseDate: source.releaseDate } : {}),
        },
      ]),
    );
    return { sources, sourceUrl: root.sourceUrl } as const;
  } catch (error) {
    call.ctx.signal.throwIfAborted();
    if (error instanceof McpError && error.data?.reason === 'pacer_shed')
      return {
        notice:
          'Source versions are unavailable because the InterPro request queue is busy. Retry the release topic to retrieve them.',
      } as const;
    if (
      !(error instanceof McpError) ||
      ![
        JsonRpcErrorCode.Timeout,
        JsonRpcErrorCode.RateLimited,
        JsonRpcErrorCode.ServiceUnavailable,
        JsonRpcErrorCode.NotFound,
      ].some((code) => code === error.code)
    )
      throw error;
    return {
      notice:
        'Source versions are unavailable because the InterPro API root could not be read. Retry the release topic to retrieve them.',
    } as const;
  }
}
