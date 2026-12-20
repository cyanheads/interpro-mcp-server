/**
 * @fileoverview Architecture discovery with native rows, modifiers, and continuation fixtures.
 * @module tests/tools/interpro-architectures
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure, queuedFetch, settle, text, twin } from './contract-helpers.js';

let architectures: typeof import('@/mcp-server/tools/definitions/interpro-find-architectures.tool.js')['interproFindArchitectures'];
let init: typeof import('@/services/interpro/interpro-service.js')['initInterproService'];

const domain = {
  accession: 'PF00069',
  name: 'Pkinase',
  coordinates: [{ fragments: [{ start: 31, end: 283, status: 'complete' }], score: null }],
  flags: ['retained'],
};
const row = {
  ida: 'PF00069:IPR000719-PF00017:IPR000980',
  ida_id: '619edbb2b445bfa3ad51bd894e3c115b025a5f25',
  unique_proteins: 26,
  representative: {
    accession: 'B0E6J5',
    length: 490,
    domains: [
      domain,
      {
        accession: 'PF00017',
        name: 'SH2',
        coordinates: [
          {
            fragments: [
              { start: 384, end: 410 },
              { start: 415, end: 440 },
            ],
          },
          { fragments: [{ start: 450, end: 480 }] },
        ],
      },
    ],
    extra: { version: 1 },
  },
  unknown: [true, null],
};
const page = (rows: unknown[], next: string | null = null, count = rows.length) =>
  Response.json({ count, next, previous: null, results: rows });

function network(responses: Response[]) {
  const fetch = queuedFetch(responses);
  init(fetch);
  return fetch;
}

function delayedNetwork(answer: (url: string) => [number, Response]) {
  const aborted: string[] = [];
  const fetch = vi.fn(
    (url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const [delayMs, response] = answer(url);
        const timer = setTimeout(() => {
          init.signal?.removeEventListener('abort', abort);
          resolve(response);
        }, delayMs);
        function abort() {
          clearTimeout(timer);
          aborted.push(url);
          reject(init.signal?.reason);
        }
        init.signal?.addEventListener('abort', abort, { once: true });
      }),
  );
  init(fetch);
  return { fetch, aborted };
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  ({ interproFindArchitectures: architectures } = await import(
    '@/mcp-server/tools/definitions/interpro-find-architectures.tool.js'
  ));
  ({ initInterproService: init } = await import('@/services/interpro/interpro-service.js'));
});
afterEach(() => vi.useRealTimers());

describe('architecture discovery', () => {
  it('preserves upstream timeout on a selector check that did start', async () => {
    const fetch = network([page([]), new Response(null, { status: 408 })]);
    failure(
      await settle(runToolContract(architectures, { domains: ['PF00069'] })),
      'upstream_timeout',
      architectures,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('aborts a primary lookup that spends its remaining budget on a retry', async () => {
    const { fetch, aborted } = delayedNetwork(() => [30_000, new Response(null, { status: 503 })]);
    failure(
      await settle(runToolContract(architectures, { domains: ['PF00069'] })),
      'retry_deadline_exceeded',
      architectures,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(aborted).toEqual([
      'https://www.ebi.ac.uk/interpro/api/entry/?ida_search=PF00069&page_size=20',
    ]);
  });
  it('retains the empty page when the shared deadline interrupts a selector check', async () => {
    const domains = Array.from({ length: 23 }, (_, i) => `IPR${100000 + i}`);
    const { fetch, aborted } = delayedNetwork((url) =>
      url.includes('ida_search') ? [16_133, page([])] : [1500, new Response()],
    );
    const result = await settle(runToolContract(architectures, { domains }));
    expect(aborted).toEqual(['https://www.ebi.ac.uk/interpro/api/entry/interpro/IPR100022/']);
    expect(fetch).toHaveBeenCalledTimes(24);
    expect(twin(result).architectures).toEqual([]);
    const notice = 'Unverified accessions: IPR100022.';
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
    expect(text(result)).toContain(notice);
    expect(text(result)).toContain('Unchecked Pfam integrations: IPR100000, IPR100001');
    expect(text(result)).not.toContain('integrates no Pfam signature');
  });
  it('preserves a selector failure whose retry would overrun the shared budget', async () => {
    const { fetch } = delayedNetwork((url) =>
      url.includes('ida_search')
        ? [25_000, page([])]
        : [24_999, new Response(null, { status: 503 })],
    );
    failure(
      await settle(runToolContract(architectures, { domains: ['PF00069'] })),
      'upstream_unavailable',
      architectures,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('propagates caller cancellation during verification', async () => {
    const controller = new AbortController();
    const { fetch, aborted } = delayedNetwork((url) =>
      url.includes('ida_search') ? [0, page([])] : [2000, new Response()],
    );
    const pending = runToolContract(
      architectures,
      { domains: ['PF00069', 'PF00017'] },
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(1500);
    controller.abort(new Error('Caller cancelled'));
    const result = await settle(pending);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(text(result)).toMatch(/cancel/i);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(aborted).toEqual(['https://www.ebi.ac.uk/interpro/api/entry/pfam/PF00069/']);
  });
  it('keeps queued primary requests ahead of selector checks and reports skipped checks', async () => {
    const fetch = network([page([]), page([row])]);
    const [empty, queued] = await settle(
      Promise.all([
        runToolContract(architectures, { domains: ['IPR002117'] }),
        runToolContract(architectures, { domains: ['PF00069'] }),
      ]),
    );
    expect(twin(queued).architectures).toEqual([row]);
    expect(twin(empty).architectures).toEqual([]);
    expect(text(empty)).toContain('queue is busy');
    expect(text(empty)).toContain('Unverified accessions: IPR002117.');
    expect(empty.structuredContent).toMatchObject({
      notice: expect.stringContaining('Unchecked Pfam integrations: IPR002117.'),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('names selectors the pacer cannot start before the deadline', async () => {
    const domains = Array.from({ length: 60 }, (_, i) => `PF${10000 + i}`);
    const fetch = network([page([]), ...domains.map(() => new Response())]);
    const result = await settle(runToolContract(architectures, { domains }));
    expect(twin(result).page).toEqual({ total: 0, returned: 0, limit: 20, hasMore: false });
    const notice =
      'Unverified accessions: PF10049, PF10050, PF10051, PF10052, PF10053, PF10054, PF10055, PF10056, PF10057, PF10058, PF10059.';
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
    expect(text(result)).toContain(notice);
    expect(fetch).toHaveBeenCalledTimes(50);
    expect(performance.now()).toBe(49_000);
  });
  it('distinguishes unchecked Pfam integrations from confirmed missing integrations', async () => {
    const domains = [
      1, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 18, 20, 21, 23, 25, 26, 28, 30, 31, 32, 33, 34, 35,
    ].map((id) => `IPR${String(id).padStart(6, '0')}`);
    const fetch = network([
      page([]),
      ...domains.map(() => new Response()),
      ...domains.map(() => page([])),
    ]);
    const result = await settle(runToolContract(architectures, { domains }));
    expect(twin(result).architectures).toEqual([]);
    const notice = 'Unchecked Pfam integrations: IPR000035.';
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
    expect(text(result)).toContain(notice);
    expect(text(result)).toContain('IPR000034 integrates no Pfam signature');
    expect(text(result)).not.toContain('IPR000035 integrates no Pfam signature');
    expect(fetch).toHaveBeenCalledTimes(50);
    expect(fetch.mock.calls.at(-1)?.[0]).toContain('/entry/pfam/?integrated=IPR000034&page_size=1');
  });
  it('reports a withdrawn selector after an empty architecture listing', async () => {
    network([page([]), Response.json({ accession: 'IPR002117' }, { status: 410 })]);
    failure(
      await settle(runToolContract(architectures, { domains: ['IPR002117'] })),
      'entry_withdrawn',
      architectures,
    );
  });
  it('characterizes the exact count presentation and cursor bytes', async () => {
    network([page([row], '?cursor=26%7Cfirst', 9999)]);
    const result = await settle(runToolContract(architectures, { domains: ['PF00069'], limit: 1 }));
    const output = twin(result);
    expect(output.page).toEqual({
      total: 9999,
      returned: 1,
      limit: 1,
      hasMore: true,
      nextCursor:
        'eyJ2IjoxLCJvcGVyYXRpb24iOiJpbnRlcnByb19maW5kX2FyY2hpdGVjdHVyZXMiLCJzY29wZSI6IlwiejM2MVJPMUswRnlQbGtJc2NjTTNiZGhoS1E0VEt3d1pZeWdjUGVicE5nd1wiIiwidXBzdHJlYW1DdXJzb3IiOiIyNnxmaXJzdCJ9',
    });
    expect(result.structuredContent).toMatchObject({ totalCount: 9999 });
    expect(text(result)).toContain('**9999 total**');
  });

  it('qualifies capped totals across initial, resumed, and terminal pages', async () => {
    const fetch = network([
      page([row], '?cursor=26%7Cfirst', 10000),
      page([row], '?cursor=3%7Csecond', 10000),
      page([row], null, 10000),
    ]);
    const input = { domains: ['PF00069'], limit: 201 };
    const first = await settle(runToolContract(architectures, input));
    const second = await settle(
      runToolContract(architectures, { ...input, cursor: twin(first).page.nextCursor }),
    );
    const last = await settle(
      runToolContract(architectures, { ...input, cursor: twin(second).page.nextCursor }),
    );
    for (const [index, result] of [first, second, last].entries()) {
      expect(twin(result).page).toMatchObject({
        total: 10000,
        totalRelation: 'gte',
        returned: 1,
        limit: 200,
        hasMore: index < 2,
      });
      expect(result.structuredContent).not.toHaveProperty('totalCount');
      const { notice } = z.object({ notice: z.string() }).parse(result.structuredContent);
      expect(notice).toContain('at least 10,000 architectures');
      expect(text(result)).toContain(notice);
      expect(text(result)).toContain('was clamped to 200');
      expect(text(result)).not.toContain('**10000 total**');
    }
    expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('cursor'))).toEqual([
      null,
      '26|first',
      '3|second',
    ]);
    expect(twin(last).page).not.toHaveProperty('nextCursor');
  });

  it('passes native IDs and complete representative coordinates to both surfaces', async () => {
    const fetch = network([page([row])]);
    const result = await settle(
      runToolContract(architectures, { domains: [' pf00069 ', 'ipr000980'], cursor: ' ' }),
    );
    const output = twin(result);
    expect(output).toMatchObject({
      query: { domains: ['PF00069', 'IPR000980'], ordered: false, exact: false },
      architectures: [row],
      page: { total: 1, returned: 1, limit: 20, hasMore: false },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = new URL(fetch.mock.calls[0]?.[0] ?? '');
    expect(url.pathname).toBe('/interpro/api/entry/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ida_search: 'PF00069,IPR000980',
      page_size: '20',
    });
    const { interproFindProteinsByDomain } = await import(
      '@/mcp-server/tools/definitions/interpro-find-proteins-by-domain.tool.js'
    );
    const id = output.architectures[0].ida_id;
    const proteinFetch = network([
      page(
        [
          {
            metadata: { accession: 'B0E6J5', length: 490, source_database: 'unreviewed' },
            extra_fields: { ida_id: id },
          },
        ],
        null,
        26,
      ),
    ]);
    const proteins = twin(
      await settle(
        runToolContract(interproFindProteinsByDomain, {
          accession: 'PF00069',
          architectureId: id,
          taxonId: '1',
          reviewedOnly: false,
        }),
      ),
    );
    expect(proteins.page.total).toBe(26);
    expect(proteins.proteins[0].extra_fields.ida_id).toBe(row.ida_id);
    expect(new URL(proteinFetch.mock.calls[0]?.[0] ?? '').searchParams.get('ida')).toBe(row.ida_id);
  });

  it('keeps normalized filters and a fresh opaque cursor across three pages', async () => {
    const secondRow = { ...row, ida_id: 'd29104c18408f488a4fd5276036ed312bcfe2b11' };
    const fetch = network([
      page([row], 'https://ignored.example/outside?cursor=26%7Cfirst&ordered=false', 2),
      page([secondRow], '?cursor=3%7Csecond', 2),
      page([], null, 2),
    ]);
    const input = { domains: ['PF00069', 'PF00017', 'PF00069'], ignore: ['PF07714'], exact: true };
    const first = twin(await settle(runToolContract(architectures, { ...input, limit: 1 })));
    expect(first.query).toEqual({ ...input, ordered: true });
    expect(first.architectures).toEqual([row]);
    for (const changed of [
      { domains: ['PF00017', 'PF00069', 'PF00069'] },
      { ignore: ['PF00870'] },
      { exact: false, ordered: true },
    ]) {
      failure(
        await settle(
          runToolContract(architectures, { ...input, ...changed, cursor: first.page.nextCursor }),
        ),
        'invalid_cursor',
        architectures,
      );
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    const secondResult = await settle(
      runToolContract(architectures, {
        ...input,
        ordered: true,
        cursor: first.page.nextCursor,
        limit: 250,
      }),
    );
    const second = twin(secondResult);
    expect(second.architectures).toEqual([secondRow]);
    expect(second.page).toMatchObject({ limit: 200, hasMore: true });
    expect(text(secondResult)).toContain('was clamped to 200');
    const lastResult = await settle(
      runToolContract(architectures, { ...input, cursor: second.page.nextCursor }),
    );
    expect(twin(lastResult).page).toEqual({ total: 2, returned: 0, limit: 20, hasMore: false });
    expect(text(lastResult)).toContain('This continuation page is empty');
    const urls = fetch.mock.calls.map(([url]) => new URL(url));
    expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([
      null,
      '26|first',
      '3|second',
    ]);
    expect(urls.map((url) => url.searchParams.get('page_size'))).toEqual(['1', '200', '20']);
    for (const url of urls) {
      expect(url.href).toMatch(/^https:\/\/www\.ebi\.ac\.uk\/interpro\/api\/entry\/\?/);
      expect(url.searchParams.get('ordered')).toBe('');
      expect(url.searchParams.get('exact')).toBe('');
      expect(url.searchParams.get('ida_search')).toBe('PF00069,PF00017,PF00069');
      expect(url.searchParams.get('ida_ignore')).toBe('PF07714');
    }
  });

  it('checks distinct selectors before interpreting missing integrations', async () => {
    const fetch = network([
      page([]),
      new Response(),
      new Response(),
      new Response(null, { status: 204 }),
    ]);
    const result = await settle(
      runToolContract(architectures, {
        domains: ['IPR002117', 'PF07714', 'IPR002117'],
        ignore: ['PF07714', 'PF99999'],
      }),
    );
    failure(result, 'entry_not_found', architectures);
    expect(text(result)).toContain('PF99999');
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/interpro/api/entry/',
      '/interpro/api/entry/interpro/IPR002117/',
      '/interpro/api/entry/pfam/PF07714/',
      '/interpro/api/entry/pfam/PF99999/',
    ]);
  });
  it.each([true, false])(
    'reports no Pfam signature only after checking membership (%s)',
    async (empty) => {
      const fetch = network([
        page([]),
        new Response(),
        new Response(),
        empty
          ? new Response(null, { status: 204 })
          : page([{ metadata: { accession: 'PF00870' } }]),
      ]);
      const result = await settle(
        runToolContract(architectures, {
          domains: ['IPR002117', 'IPR002117'],
          ignore: ['IPR000980'],
        }),
      );
      expect(twin(result).architectures).toEqual([]);
      const hint = empty
        ? 'IPR002117 integrates no Pfam signature'
        : 'InterPro found no architectures';
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(hint) });
      expect(text(result)).toContain(hint);
      expect(fetch.mock.calls).toHaveLength(4);
      expect(fetch.mock.calls[3]?.[0]).toContain('/entry/pfam/?integrated=IPR002117&page_size=1');
    },
  );
  it('returns an empty success for a verified domain with no results', async () => {
    const fetch = network([page([]), new Response()]);
    const result = await settle(
      runToolContract(architectures, {
        domains: ['PF99999'],
        ignore: [],
        ordered: false,
        exact: false,
        limit: 201,
      }),
    );
    expect(twin(result)).toMatchObject({
      query: { domains: ['PF99999'], ordered: false, exact: false },
      architectures: [],
      page: { total: 0, returned: 0, limit: 200, hasMore: false },
    });
    expect(text(result)).toContain('InterPro found no architectures');
    expect(text(result)).toContain('was clamped to 200');
    expect(Object.fromEntries(new URL(fetch.mock.calls[0]?.[0] ?? '').searchParams)).toEqual({
      page_size: '200',
      ida_search: 'PF99999',
    });
  });

  it('reports no architectures on an initial 204 and an unknown total on a continuation 204', async () => {
    const none = () => new Response(null, { status: 204 });
    const fetch = network([none(), new Response(), page([row], '?cursor=next', 10000), none()]);
    const input = { domains: ['PF00069'] };
    const empty = await settle(runToolContract(architectures, input));
    expect(twin(empty).page).toEqual({ total: 0, returned: 0, limit: 20, hasMore: false });
    expect(empty.structuredContent).toMatchObject({ totalCount: 0 });
    const first = twin(await settle(runToolContract(architectures, input)));
    const end = await settle(
      runToolContract(architectures, { ...input, cursor: first.page.nextCursor }),
    );
    expect(twin(end).page).toEqual({ returned: 0, limit: 20, hasMore: false });
    expect(end.structuredContent).not.toHaveProperty('totalCount');
    expect(text(end)).not.toContain('**0 total**');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('continues a page with a long domain exclusion list', async () => {
    const fetch = network([page([row], '?cursor=next', 2), page([row], null, 2)]);
    const input = {
      domains: ['PF00069'],
      ignore: Array.from({ length: 300 }, (_, index) => `PF${String(20000 + index)}`),
      limit: 1,
    };
    const first = twin(await settle(runToolContract(architectures, input)));
    expect(first.page).toMatchObject({ hasMore: true, nextCursor: expect.any(String) });
    const second = twin(
      await settle(runToolContract(architectures, { ...input, cursor: first.page.nextCursor })),
    );
    expect(second.page).toEqual({ total: 2, returned: 1, limit: 1, hasMore: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { domains: [] },
    { domains: ['PF00069', 'PF00017,PF00870'] },
    { domains: ['PTHR11447'] },
    { domains: ['PF00069'], ignore: ['cd00165'] },
    { domains: ['PF00069'], limit: 0 },
  ])('rejects malformed input before requesting %j', async (input) => {
    const fetch = network([]);
    const result = await settle(runToolContract(architectures, input));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32602, data: { reason: 'invalid_arguments' } },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    () => page([{ ...row, ida_id: 'invalid' }]),
    () => page([row], 'https://www.ebi.ac.uk/interpro/api/entry/?page_size=1'),
  ])('uses upstream recovery for an invalid row or continuation', async (response) => {
    const fetch = network([response()]);
    failure(
      await settle(runToolContract(architectures, { domains: ['PF00069'] })),
      'upstream_shape_invalid',
      architectures,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('returns the declared recovery when upstream rejects its continuation', async () => {
    const fetch = network([page([row], '?cursor=next', 2), new Response(null, { status: 404 })]);
    const input = { domains: ['PF00069'] };
    const first = twin(await settle(runToolContract(architectures, input)));
    const rejected = await settle(
      runToolContract(architectures, { ...input, cursor: first.page.nextCursor }),
    );
    failure(rejected, 'invalid_cursor', architectures);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('preserves upstream withdrawal status and recovery', async () => {
    network([Response.json({ accession: 'IPR011615' }, { status: 410 })]);
    const result = await settle(runToolContract(architectures, { domains: ['IPR011615'] }));
    failure(result, 'entry_withdrawn', architectures);
    expect(result.structuredContent).toMatchObject({
      error: { data: { accession: 'IPR011615', status: 410 } },
    });
  });
});
