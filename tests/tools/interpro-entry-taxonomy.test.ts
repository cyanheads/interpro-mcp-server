/**
 * @fileoverview Entry taxonomy filtering, sparse rows, and selector verification.
 * @module tests/tools/interpro-entry-taxonomy
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure, queuedFetch, settle, text, twin } from './contract-helpers.js';

let taxonomy: typeof import('@/mcp-server/tools/definitions/interpro-get-entry-taxonomy.tool.js')['interproGetEntryTaxonomy'];
let init: typeof import('@/services/interpro/interpro-service.js')['initInterproService'];

const root = {
  metadata: {
    accession: '1',
    name: { name: 'root' },
    children: ['131567'],
    counters: { proteins: 5771 },
  },
  names: { '131567': { name: 'cellular organisms' } },
  children: { '131567': { proteins: 5771 } },
};
const taxonBase = 'https://www.ebi.ac.uk/interpro/api/taxonomy/uniprot';
const entryUrl = 'https://www.ebi.ac.uk/interpro/api/entry/pfam/PF00870/';
const entryDetail = () => Response.json({ metadata: { accession: 'PF00870' } });
const empty = () => new Response(null, { status: 204 });
const filteredUrl = (taxId: string) =>
  `${taxonBase}/${taxId}/entry/pfam/PF00870/?filter_by_entry=PF00870`;

function network(responses: Response[]) {
  const fetch = queuedFetch(responses);
  init(fetch);
  return fetch;
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  ({ interproGetEntryTaxonomy: taxonomy } = await import(
    '@/mcp-server/tools/definitions/interpro-get-entry-taxonomy.tool.js'
  ));
  ({ initInterproService: init } = await import('@/services/interpro/interpro-service.js'));
});
afterEach(() => vi.useRealTimers());

describe('entry taxonomy', () => {
  it('walks from root through two descendant levels, using filtered IDs and names', async () => {
    const fetch = network([
      Response.json(root),
      Response.json({
        metadata: { accession: '131567', children: ['2759', '2'] },
        names: {
          '1': { name: 'root' },
          '2': { name: 'Bacteria' },
          '2759': { name: 'Eukaryota' },
          '131567': { name: 'cellular organisms' },
          '2157': { name: 'Archaea' },
        },
        children: {
          '2': { proteins: 0, structures: 1, proteomes: 18281 },
          '2157': { proteins: 100 },
        },
      }),
      Response.json({
        metadata: {
          accession: '2',
          name: { name: 'Bacteria' },
          children: ['1783272'],
          counters: { proteins: 0, structures: 1 },
        },
        names: { '1783272': null },
        children: { '1783272': { proteins: 0, structures: null, proteomes: 7839 } },
      }),
      Response.json({
        metadata: { accession: '1783272', name: { name: 'Bacillati' }, children: [] },
      }),
    ]);
    const input = { accession: ' pf00870 ', sourceDatabase: ' ' };
    const first = twin(await settle(runToolContract(taxonomy, { ...input, taxonId: ' 1 ' })));
    expect(first).toEqual({
      accession: 'PF00870',
      sourceDatabase: 'pfam',
      node: { taxId: '1', name: 'root', proteins: 5771 },
      children: [{ taxId: '131567', name: 'cellular organisms', proteins: 5771 }],
      sourceUrl: filteredUrl('1'),
    });
    const second = twin(
      await settle(runToolContract(taxonomy, { ...input, taxonId: first.children[0].taxId })),
    );
    expect(second.node).toEqual({ taxId: '131567', name: 'cellular organisms' });
    expect(second.children).toEqual([
      { taxId: '2759', name: 'Eukaryota' },
      { taxId: '2', name: 'Bacteria', proteins: 0, structures: 1, proteomes: 18281 },
    ]);
    const third = twin(
      await settle(runToolContract(taxonomy, { ...input, taxonId: second.children[1].taxId })),
    );
    expect(third.node).toEqual({ taxId: '2', name: 'Bacteria', proteins: 0, structures: 1 });
    expect(third.children).toEqual([{ taxId: '1783272', proteins: 0, proteomes: 7839 }]);
    const leaf = twin(
      await settle(runToolContract(taxonomy, { ...input, taxonId: third.children[0].taxId })),
    );
    expect(leaf.children).toEqual([]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(
      ['1', '131567', '2', '1783272'].map(filteredUrl),
    );
  });

  it('preserves a matched node with unavailable children and ignores orphaned counter rows', async () => {
    const fetch = network([
      Response.json({
        metadata: {
          accession: '6072',
          name: { name: 'Eumetazoa' },
          counters: { proteins: 5749, structures: 232 },
        },
        children: { '33213': { proteins: 5671 } },
      }),
    ]);
    const result = await settle(
      runToolContract(taxonomy, { accession: 'IPR011615', taxonId: '6072' }),
    );
    const output = twin(result);
    expect(output.node).toEqual({
      taxId: '6072',
      name: 'Eumetazoa',
      proteins: 5749,
      structures: 232,
    });
    expect(output).not.toHaveProperty('children');
    const notice = 'InterPro did not supply filtered child IDs for this taxon.';
    expect(result.structuredContent).toHaveProperty('notice', notice);
    expect(text(result)).toContain(notice);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${taxonBase}/6072/entry/interpro/IPR011615/?filter_by_entry=IPR011615`,
    ]);
  });

  it.each([() => Response.json(root), empty])(
    'verifies a valid pair whose filtered node is unavailable (%#)',
    async (filtered) => {
      const fetch = network([
        filtered(),
        entryDetail(),
        Response.json({
          metadata: {
            accession: '2157',
            name: { name: 'Archaea' },
            counters: { proteins: 1819066 },
            children: ['48510'],
          },
        }),
      ]);
      const result = await settle(
        runToolContract(taxonomy, { accession: 'PF00870', taxonId: '2157' }),
      );
      expect(twin(result)).toEqual({
        accession: 'PF00870',
        sourceDatabase: 'pfam',
        node: { taxId: '2157', name: 'Archaea' },
        sourceUrl: filteredUrl('2157'),
      });
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('Counts and filtered children are unavailable.'),
      });
      expect(text(result)).toContain('Counts and filtered children are unavailable.');
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        filteredUrl('2157'),
        entryUrl,
        `${taxonBase}/2157/`,
      ]);
    },
  );

  it('checks missing entry before attempting taxonomy detail', async () => {
    const fetch = network([empty(), empty()]);
    const result = await settle(
      runToolContract(taxonomy, { accession: 'PF99999', taxonId: '999999999' }),
    );
    failure(result, 'entry_not_found', taxonomy);
    expect(text(result)).toContain('PF99999');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${taxonBase}/999999999/entry/pfam/PF99999/?filter_by_entry=PF99999`,
      'https://www.ebi.ac.uk/interpro/api/entry/pfam/PF99999/',
    ]);
  });

  it('classifies an independently missing taxon', async () => {
    const fetch = network([empty(), entryDetail(), new Response(null, { status: 404 })]);
    const result = await settle(
      runToolContract(taxonomy, { accession: 'PF00870', taxonId: '999999999' }),
    );
    failure(result, 'taxon_not_found', taxonomy);
    expect(text(result)).toContain('999999999');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      filteredUrl('999999999'),
      entryUrl,
      `${taxonBase}/999999999/`,
    ]);
  });

  it.each([
    [
      'upstream_shape_invalid',
      () => Response.json({ ...root, metadata: { accession: '2', counters: { proteins: -1 } } }),
    ],
    ['upstream_shape_invalid', () => Response.json({ ...root, metadata: { accession: '2759' } })],
    ['entry_withdrawn', () => Response.json({ accession: 'PF00870' }, { status: 410 })],
    ['upstream_timeout', () => new Response(null, { status: 408 })],
  ] as const)('preserves declared recovery for %s', async (reason, response) => {
    const fetch = network([response()]);
    const result = await settle(
      runToolContract(taxonomy, { accession: 'PF00870', taxonId: '2157' }),
    );
    failure(result, reason, taxonomy);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stops during a cancelled fallback without issuing taxonomy detail', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string) => {
      if (url === filteredUrl('2157')) return Response.json(root);
      controller.abort(new Error('Caller cancelled'));
      return entryDetail();
    });
    init(fetch);
    const result = await settle(
      runToolContract(
        taxonomy,
        { accession: 'PF00870', taxonId: '2157' },
        { context: { signal: controller.signal } },
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(text(result)).toMatch(/cancel/i);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([filteredUrl('2157'), entryUrl]);
  });

  it('shares one deadline across the filtered request and both detail checks', async () => {
    const responses = [empty(), entryDetail()];
    const starts: number[] = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      starts.push(performance.now());
      const response = responses.shift();
      return new Promise<Response>((resolve, reject) => {
        const timer = response ? setTimeout(() => resolve(response), 24_000) : undefined;
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });
    });
    init(fetch);
    const pending = runToolContract(taxonomy, { accession: 'PF00870', taxonId: '2157' });
    await vi.advanceTimersByTimeAsync(50_000);
    failure(await pending, 'retry_deadline_exceeded', taxonomy);
    expect(starts).toEqual([0, 24_000, 48_000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['', '0', '12/34', '1'.repeat(11), -9606])(
    'rejects invalid taxon input %j before calling upstream',
    async (taxonId) => {
      const fetch = network([]);
      // MCP clients can send JSON arguments outside the typed test helper's contract.
      const result = await settle(
        runToolContract(taxonomy, { accession: 'PF00870', taxonId: taxonId as string }),
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(text(result)).toContain('taxonId');
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
