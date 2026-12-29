/**
 * @fileoverview One paced, cancellable InterPro request boundary for every tool workflow.
 * @module services/interpro/interpro-service
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { z } from '@cyanheads/mcp-ts-core';
import {
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createPacer, defaultIsTransient, withRetry } from '@cyanheads/mcp-ts-core/utils';
import {
  boundNotFoundBody,
  CALL_BUDGET_MS,
  type InterproFetch,
  interproHttpFetch,
  MAX_RESPONSE_BYTES,
  toCallBudget,
  upstreamStatusError,
} from './http-adapter.js';
import { RelationshipGraphSchema } from './relationships.js';
import { readReleaseSources } from './release-sources.js';
import { type ApiPath, type ApiQuery, apiUrl } from './routing.js';
import { detailSchema, isAccession, JsonObjectSchema, JsonValueSchema } from './schemas.js';

/**
 * One request start per second toward EBI. Up to three run at once, so an uncached page that holds
 * its slot for half a minute does not shed every other call queued behind it.
 */
const START_GAP_MS = 1000;
let lastStartMs = -Infinity;
const pacer = createPacer({
  name: 'interpro',
  minStartGapMs: START_GAP_MS,
  maxConcurrent: 3,
  maxQueueDepth: 20,
});

/** Wait outside the queue until this source could next admit an idle request. */
async function waitForOptionalStart(signal: AbortSignal): Promise<void> {
  const untilNextStartMs = lastStartMs + START_GAP_MS - Date.now();
  if (untilNextStartMs <= 0) return;
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, untilNextStartMs);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}
/**
 * Most one attempt may wait, further bounded by what remains of the call. InterPro computes an
 * uncached query against its own 30-second timeout and answers 408 when it expires; this lets that
 * answer arrive first.
 */
const ATTEMPT_MS = 32_000;
/**
 * The retry policy, minus `upstream_timeout` (this attempt bound, HTTP 408, or HTTP 504): the query
 * is still running upstream, and an identical request starts a separate computation that cannot
 * finish sooner. The error stays `retryable: true` for the caller, whose later call can succeed.
 */
const isTransient = (error: unknown) =>
  !(error instanceof McpError && error.data?.reason === 'upstream_timeout') &&
  defaultIsTransient(error);
const budgetExhausted = (options?: ErrorOptions) =>
  timeout(
    'InterPro call exhausted its 50-second budget.',
    { reason: 'retry_deadline_exceeded', retryable: true, deadlineMs: CALL_BUDGET_MS },
    options,
  );
/** One deadline shared by every distinct operation of a tool invocation. */
export interface InterproCall {
  readonly ctx: Context;
  readonly deadline: number;
  /** Secondary checks may use idle starts only. Preserve a failed attempt if its retry cannot run. */
  readonly idleOnly?: true;
}
/** Keep an established primary page if follow-up work runs out of local capacity. */
export async function idleRead<T>(call: InterproCall, read: (idle: InterproCall) => Promise<T>) {
  try {
    return { value: await read({ ...call, idleOnly: true }) } as const;
  } catch (error) {
    call.ctx.signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    if (error.data?.reason === 'pacer_shed')
      return { unavailable: 'The InterPro queue is busy.' } as const;
    if (error.data?.reason === 'retry_deadline_exceeded')
      return { unavailable: 'The call deadline interrupted verification.' } as const;
    throw error;
  }
}

/** The record a request addresses, reported under `reason` when InterPro has no such record. */
export interface MissingRecord {
  readonly accession: string;
  /** A list scoped to the record: 204 is a valid empty page, so only 404 reports it missing. */
  readonly list?: boolean;
  readonly reason:
    | 'entry_not_found'
    | 'protein_not_found'
    | 'clan_not_found'
    | 'structure_not_found'
    | 'taxon_not_found'
    | 'proteome_not_found'
    | 'isoform_not_found';
  readonly sourceDatabase: string;
}
/** Upstream fields of a 410 body that are echoed in the withdrawal error. */
const WITHDRAWAL_FIELDS: ReadonlySet<string> = new Set([
  'accession',
  'source_database',
  'deletion_date',
  'short_name',
  'history',
]);
/**
 * Single-line forms a withdrawal date or short name must match whole before the message names it;
 * any other upstream value stays in error data only.
 */
const WITHDRAWAL_DATE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?$/;
const SHORT_NAME = /^[A-Za-z0-9_.:+-]{1,100}$/;
const RECORD_NOUNS = {
  entry_not_found: 'entry',
  clan_not_found: 'set',
  protein_not_found: 'protein',
  structure_not_found: 'structure',
  taxon_not_found: 'taxon',
  proteome_not_found: 'proteome',
  isoform_not_found: 'isoform',
} as const;
/** Name a record in a caller-facing message, e.g. `entry PF00870 in pfam`. */
const describeRecord = ({ reason, accession, sourceDatabase }: MissingRecord) =>
  `${RECORD_NOUNS[reason]} ${accession} in ${sourceDatabase}`;
/** Domain status handling selected by the tool workflow. */
export interface RequestOptions {
  /** Failure of a related read cannot establish that the primary record was withdrawn. */
  readonly auxiliary?: 'linked records' | 'protein name lookup';
  readonly continuation?: boolean;
  readonly missing?: MissingRecord;
  /** Best-effort enrichment may use a free start but never enter the required-read queue. */
  readonly opportunistic?: boolean;
  /** Recovery for expensive queries that hit InterPro's own computation limit. */
  readonly timeout408Hint?: string;
}
/** Validated response plus headers needed for release consistency. */
export interface InterproResponse<T> {
  readonly data: T | null;
  readonly headers: Headers;
  readonly sourceUrl: string;
}

/** Clan metadata with upstream fields preserved for per-call projection. */
export const ClanMetadataSchema = z
  .object({
    accession: z.string().describe('Upstream set accession.'),
    source_database: z.string().describe('Upstream set database.'),
  })
  .catchall(JsonValueSchema);
const ClanDetailSchema = detailSchema(ClanMetadataSchema);
interface ClanDetail {
  readonly metadata: z.infer<typeof ClanMetadataSchema>;
  readonly sourceUrl: string;
}

/**
 * Retain at most eight validated detail records, each read under the regular 4 MiB response cap.
 * Five minutes covers a page walk while allowing the next read to observe a source update.
 */
const CLAN_CACHE_MAX_ENTRIES = 8;
const CLAN_CACHE_TTL_MS = 5 * 60_000;

/** InterPro service; inject only the network seam, retaining the real domain behavior. */
export class InterproService {
  private readonly clanDetails = new Map<string, { detail: ClanDetail; expiresAtMs: number }>();

  constructor(private readonly fetch: InterproFetch = interproHttpFetch) {}

  /** Start a 50-second call budget, once per handler invocation. */
  begin(ctx: Context): InterproCall {
    return { ctx, deadline: performance.now() + CALL_BUDGET_MS };
  }

  /** A necessary condition for a follow-up read, even with an otherwise idle queue. */
  canStartBeforeDeadline(call: InterproCall): boolean {
    call.ctx.signal.throwIfAborted();
    const waitMs = Math.max(0, lastStartMs + START_GAP_MS - Date.now());
    return performance.now() + waitMs < call.deadline;
  }

  /** Verify a selector without waiting for its detail body. Keep error bodies for classification. */
  async confirm(
    call: InterproCall,
    segments: readonly string[],
    missing: MissingRecord,
  ): Promise<string> {
    const result = await this.execute(call, segments, {}, null, { missing });
    return result.sourceUrl;
  }

  /** Fetch, classify, parse and validate one fixed-origin operation within a shared call. */
  request<T extends z.ZodType>(
    call: InterproCall,
    segments: ApiPath,
    query: ApiQuery,
    schema: T,
    options: RequestOptions = {},
  ): Promise<InterproResponse<z.output<T>>> {
    return this.execute(call, segments, query, schema, options);
  }

  private async execute<T extends z.ZodType>(
    call: InterproCall,
    segments: ApiPath,
    query: ApiQuery,
    schema: T | null,
    options: RequestOptions,
  ): Promise<InterproResponse<z.output<T>>> {
    call.ctx.signal.throwIfAborted();
    const remaining = call.deadline - performance.now();
    if (remaining <= 0) throw budgetExhausted();
    const sourceUrl = apiUrl(segments, query);
    const isSearch = segments === 'ebi-search';
    const provider = isSearch ? 'EBI Search' : 'InterPro';
    const idleOnly = call.idleOnly || options.opportunistic;
    let failedAttempt: McpError | undefined;
    return await withRetry(
      async ({ signal }) => {
        if (idleOnly) await waitForOptionalStart(signal);
        return pacer.run(
          async () => {
            const remainingMs = call.deadline - performance.now();
            // A slot that opens at the deadline sends nothing.
            if (remainingMs <= 0) throw budgetExhausted();
            lastStartMs = Date.now();
            const controller = new AbortController();
            /**
             * The attempt bound is armed only when it ends before the call does. Otherwise the
             * retry deadline alone ends the attempt, so an expiry at the call deadline is always
             * retry_deadline_exceeded, never a same-instant upstream_timeout.
             */
            const timer =
              remainingMs > ATTEMPT_MS
                ? setTimeout(
                    () =>
                      controller.abort(
                        timeout(`${provider} attempt deadline elapsed.`, {
                          reason: 'upstream_timeout',
                          retryable: true,
                        }),
                      ),
                    ATTEMPT_MS,
                  )
                : undefined;
            const attemptSignal = AbortSignal.any([signal, controller.signal, call.ctx.signal]);
            try {
              const response = await this.fetch(sourceUrl, {
                ...(schema === null && { confirm: true }),
                signal: attemptSignal,
                headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
                redirect: 'manual',
              });
              attemptSignal.throwIfAborted();
              // InterPro also uses 404 for database outages, even on valid detail URLs.
              if (!isSearch && response.status === 404) {
                const notFoundTimer = boundNotFoundBody((error) => controller.abort(error));
                const body = await readBody(response, attemptSignal).finally(() =>
                  clearTimeout(notFoundTimer),
                );
                let payload: unknown;
                try {
                  payload = JSON.parse(body);
                } catch (error) {
                  if (!(error instanceof SyntaxError)) throw error;
                }
                if (z.object({ Error: z.literal(1040) }).safeParse(payload).success)
                  throw serviceUnavailable('InterPro is temporarily unavailable.', {
                    reason: 'upstream_unavailable',
                    retryable: true,
                    status: 404,
                  });
              }
              if (
                (response.status === 400 || (!isSearch && response.status === 404)) &&
                options.continuation
              )
                throw validationError(`${provider} rejected the continuation cursor.`, {
                  reason: 'invalid_cursor',
                  retryable: false,
                  status: response.status,
                });
              const { missing } = options;
              if (
                missing &&
                (response.status === 404 || (response.status === 204 && !missing.list))
              ) {
                const family =
                  missing.reason === 'entry_not_found' && missing.sourceDatabase === 'panther'
                    ? /^(PTHR\d+):SF\d+$/.exec(missing.accession)?.[1]
                    : undefined;
                throw notFound(`InterPro could not find ${describeRecord(missing)}.`, {
                  reason: missing.reason,
                  retryable: false,
                  status: response.status,
                  accession: missing.accession,
                  sourceDatabase: missing.sourceDatabase,
                  ...(family
                    ? {
                        recovery: {
                          hint: `Use PANTHER family ${family} as the entry accession. List its subfamilies with interpro_get_entry ${JSON.stringify({ accession: family, linkedRecords: 'subfamilies' })}.`,
                        },
                      }
                    : {}),
                });
              }
              if (response.status === 204 && !isSearch)
                return { data: null, sourceUrl, headers: response.headers };
              if (options.auxiliary && (response.status === 404 || response.status === 410)) {
                const hint =
                  options.auxiliary === 'linked records'
                    ? 'Retry later or omit linkedRecords, linkedLimit and linkedOffset to read the entry alone.'
                    : 'Retry with a canonical UniProt accession instead of an entry name.';
                throw serviceUnavailable(
                  `InterPro rejected the ${options.auxiliary} request (HTTP ${response.status}).`,
                  {
                    reason: 'upstream_rejected',
                    retryable: false,
                    status: response.status,
                    recovery: { hint },
                  },
                );
              }
              if (response.status === 410 && !isSearch) {
                const body = await readBody(response, attemptSignal);
                let withdrawal: Record<string, unknown> = {};
                try {
                  const parsed = JsonObjectSchema.parse(JSON.parse(body));
                  withdrawal = Object.fromEntries(
                    Object.entries(parsed).filter(
                      ([key, value]) =>
                        WITHDRAWAL_FIELDS.has(key) && JSON.stringify(value).length <= 4096,
                    ),
                  );
                } catch {
                  /* A withdrawn record need not include valid metadata. */
                }
                const { accession, deletion_date: deleted, short_name: shortName } = withdrawal;
                const subject = missing
                  ? describeRecord(missing)
                  : isAccession(accession)
                    ? `record ${accession}`
                    : 'the requested record';
                const on =
                  typeof deleted === 'string' && WITHDRAWAL_DATE.test(deleted)
                    ? ` on ${deleted}`
                    : '';
                const named =
                  typeof shortName === 'string' && SHORT_NAME.test(shortName)
                    ? ` (short name ${shortName})`
                    : '';
                throw notFound(`InterPro reports that ${subject} was withdrawn${on}${named}.`, {
                  reason: 'entry_withdrawn',
                  retryable: false,
                  status: 410,
                  ...withdrawal,
                  // The canonical accession the message names wins over upstream's spelling.
                  ...(missing ? { accession: missing.accession } : {}),
                });
              }
              if (!response.ok)
                throw await upstreamStatusError(response, provider, options.timeout408Hint);
              if (schema === null) {
                // Cancellation closes the stream synchronously. Producer teardown can hang.
                response.body?.cancel().catch(() => {
                  call.ctx.log.debug('InterPro confirmation stream teardown failed.');
                });
                attemptSignal.throwIfAborted();
                if (response.status !== 200)
                  throw serviceUnavailable('InterPro returned an unexpected detail status.', {
                    reason: 'upstream_shape_invalid',
                    retryable: false,
                  });
                return { data: null, sourceUrl, headers: response.headers };
              }
              const encoding = response.headers.get('content-encoding');
              if (encoding && encoding.toLowerCase() !== 'identity')
                throw serviceUnavailable(`${provider} returned an unexpected content encoding.`, {
                  reason: 'upstream_shape_invalid',
                  retryable: false,
                });
              const body = await readBody(response, attemptSignal);
              if (/^\s*<(?:!doctype\s+html|html[\s>])/i.test(body))
                throw serviceUnavailable(`${provider} returned HTML instead of JSON.`, {
                  reason: 'upstream_unavailable',
                  retryable: true,
                });
              let json: unknown;
              try {
                json = JSON.parse(body);
              } catch (cause) {
                throw serviceUnavailable(
                  `${provider} returned malformed JSON.`,
                  { reason: 'upstream_shape_invalid', retryable: false },
                  { cause },
                );
              }
              const parsed = schema.safeParse(json);
              if (!parsed.success)
                throw serviceUnavailable(
                  `${provider} JSON does not match the required response structure.`,
                  { reason: 'upstream_shape_invalid', retryable: false },
                );
              attemptSignal.throwIfAborted();
              if (performance.now() > call.deadline) throw budgetExhausted();
              return { data: parsed.data, sourceUrl, headers: response.headers };
            } catch (cause) {
              if (call.ctx.signal.aborted) throw call.ctx.signal.reason;
              if (signal.aborted) throw signal.reason;
              if (controller.signal.aborted) throw controller.signal.reason;
              if (cause instanceof McpError) throw cause;
              throw serviceUnavailable(
                `${provider} network request failed.`,
                { reason: 'upstream_unavailable', retryable: true },
                { cause },
              );
            } finally {
              clearTimeout(timer);
            }
          },
          {
            signal,
            maxWaitMs: idleOnly
              ? 0
              : Math.max(0, Math.min(5000, call.deadline - performance.now())),
          },
        );
      },
      {
        signal: call.ctx.signal,
        context: call.ctx,
        operation: 'interpro.request',
        deadlineMs: remaining,
        maxRetries: options.opportunistic ? 0 : 1,
        baseDelayMs: 1000,
        maxDelayMs: 3000,
        isTransient(error) {
          const transient = isTransient(error);
          if (call.idleOnly && transient && error instanceof McpError) failedAttempt = error;
          return transient;
        },
      },
    ).catch((error) => {
      call.ctx.signal.throwIfAborted();
      if (
        failedAttempt &&
        error instanceof McpError &&
        (error.data?.reason === 'pacer_shed' || error.data?.reason === 'retry_deadline_exceeded')
      )
        throw failedAttempt;
      return toCallBudget(error, budgetExhausted);
    });
  }

  /** Reuse validated clan details across pages while retaining independent cold reads. */
  async clanDetail(
    call: InterproCall,
    target: { sourceDatabase: string; accession: string },
  ): Promise<ClanDetail> {
    call.ctx.signal.throwIfAborted();
    const nowMs = performance.now();
    if (nowMs >= call.deadline) throw budgetExhausted();
    const key = `${target.sourceDatabase}/${target.accession}`;
    const cached = this.clanDetails.get(key);
    this.clanDetails.delete(key);
    if (cached && cached.expiresAtMs > nowMs) {
      this.clanDetails.set(key, cached);
      return structuredClone(cached.detail);
    }

    const response = await this.request(
      call,
      ['set', target.sourceDatabase, target.accession],
      {},
      ClanDetailSchema,
      { missing: { reason: 'clan_not_found', ...target } },
    );
    if (!response.data)
      throw serviceUnavailable('Clan metadata response is missing.', {
        reason: 'upstream_shape_invalid',
        retryable: false,
      });
    const detail = { metadata: response.data.metadata, sourceUrl: response.sourceUrl };
    // A caller may omit a malformed optional graph, but a later request for it needs a fresh read.
    if (!RelationshipGraphSchema.safeParse(detail.metadata.relationships).success) return detail;
    const loadedAtMs = performance.now();
    for (const [cachedKey, entry] of this.clanDetails)
      if (entry.expiresAtMs <= loadedAtMs) this.clanDetails.delete(cachedKey);
    this.clanDetails.delete(key);
    if (this.clanDetails.size >= CLAN_CACHE_MAX_ENTRIES) {
      const oldest = this.clanDetails.keys().next();
      if (!oldest.done) this.clanDetails.delete(oldest.value);
    }
    this.clanDetails.set(key, {
      detail: structuredClone(detail),
      expiresAtMs: loadedAtMs + CLAN_CACHE_TTL_MS,
    });
    return detail;
  }

  /** Retrieve a coherent current release and its complete database-count object. */
  async release(ctx: Context) {
    const call = this.begin(ctx);
    const releases = await this.request(
      call,
      ['utils', 'release'],
      {},
      z.record(z.string().regex(/^\d+(?:\.\d+)*$/), z.string()),
    );
    const counts = await this.request(
      call,
      ['entry'],
      {},
      z.object({ entries: JsonObjectSchema }).catchall(JsonValueSchema),
    );
    const [latest] = Object.entries(releases.data ?? {}).sort(([a], [b]) => {
      const left = a.split('.').map(Number);
      const right = b.split('.').map(Number);
      for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const difference = (right[index] ?? 0) - (left[index] ?? 0);
        if (difference) return difference;
      }
      return 0;
    });
    if (!latest || !counts.data)
      throw serviceUnavailable('InterPro release metadata is missing.', {
        reason: 'upstream_shape_invalid',
        retryable: false,
      });
    const [version, date] = latest;
    const firstVersion = releases.headers.get('interpro-version');
    const secondVersion = counts.headers.get('interpro-version');
    if (firstVersion && secondVersion && firstVersion !== secondVersion)
      throw serviceUnavailable('InterPro release changed between metadata responses.', {
        reason: 'release_changed',
        retryable: true,
      });
    const sourceInfo = await readReleaseSources(this, call, version, [firstVersion, secondVersion]);
    return {
      version,
      date,
      databaseCounts: counts.data,
      sourceUrls: [
        releases.sourceUrl,
        counts.sourceUrl,
        ...(sourceInfo.sourceUrl ? [sourceInfo.sourceUrl] : []),
      ],
      ...(sourceInfo.sources && { sources: sourceInfo.sources }),
      notice: sourceInfo.notice,
    };
  }
}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw serviceUnavailable('InterPro response exceeds 4 MiB.', {
          reason: 'upstream_response_too_large',
          retryable: false,
        });
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

let service: InterproService | undefined;
/** Initialize the process service in createApp.setup. */
export function initInterproService(fetch: InterproFetch = interproHttpFetch): void {
  service = new InterproService(fetch);
}
/** Obtain the initialized process service. */
export function getInterproService(): InterproService {
  if (!service) throw new Error('InterPro service is not initialized.');
  return service;
}
/** Dispose queued pacing work during application teardown. */
export function disposeInterproService(): void {
  pacer.dispose();
}
