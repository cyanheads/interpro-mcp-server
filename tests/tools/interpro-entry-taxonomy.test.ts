/**
 * @fileoverview Entry taxonomy filtering, sparse rows, and selector verification.
 * @module tests/tools/interpro-entry-taxonomy
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodePositionCursor } from '@/services/interpro/cursors.js';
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
  const ranked = { accession: 'PF00870', taxonId: '1', rank: 'phylum' } as const;
  const tree = () =>
    Response.json({
      taxa: {
        id: '1',
        rank: null,
        children: [
          {
            id: '2759',
            rank: 'domain',
            name: 'Eukaryota',
            children: [
              {
                id: '2759-1',
                rank: 'kingdom',
                name: null,
                children: [
                  {
                    id: '2759-1-2',
                    rank: 'phylum',
                    name: null,
                    children: [{ id: '28009', rank: 'class', children: [] }],
                  },
                  { id: '555280', rank: 'phylum', name: 'Discosea', children: [] },
                ],
              },
              {
                id: '33208',
                rank: 'kingdom',
                children: [
                  {
                    id: '6073',
                    rank: 'phylum',
                    name: 'Cnidaria',
                    proteins: 73,
                    species: 13,
                    children: [],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
  const search = { accession: 'PF00870', query: 'danio', limit: 1 };
  const list = (next: string | null = null) =>
    Response.json({
      count: 2,
      previous: null,
      next,
      results: [
        {
          metadata: next
            ? { accession: '7955', name: 'Danio rerio (Zebrafish)', parent: '7954' }
            : { accession: '2873325' },
        },
      ],
    });
  it('resumes a ranked listing with equivalent source and rank spellings in either direction', async () => {
    const fetch = network([tree()]);
    const mixed = { ...ranked, sourceDatabase: ' Pfam ', query: '', rank: ' PhYluM ' };
    for (const [start, resume] of [
      [ranked, mixed],
      [mixed, ranked],
    ] as const) {
      const first = twin(await settle(runToolContract(taxonomy, { ...start, limit: 1 })));
      expect(first).toMatchObject({
        sourceDatabase: 'pfam',
        rank: 'phylum',
        page: { hasMore: true },
      });
      const last = twin(
        await settle(runToolContract(taxonomy, { ...resume, cursor: first.page.nextCursor })),
      );
      expect(last.taxa).toMatchObject([{ taxId: '6073', rank: 'phylum' }]);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('pages only real IDs through synthetic ranks and reuses the tree for different anchors and ranks', async () => {
    const fetch = network([tree()]);
    const first = twin(await settle(runToolContract(taxonomy, { ...ranked, limit: 1 })));
    expect(first.taxa).toEqual([{ rank: 'phylum', name: 'Discosea', taxId: '555280' }]);
    expect(first.page).toMatchObject({ total: 2, hasMore: true, returned: 1 });
    const cursor = first.page.nextCursor;
    const last = twin(await settle(runToolContract(taxonomy, { ...ranked, cursor })));
    expect(last.taxa).toEqual([
      {
        rank: 'phylum',
        name: 'Cnidaria',
        taxId: '6073',
        proteins: 73,
        species: 13,
        parentTaxId: '33208',
      },
    ]);
    expect(last.page).toEqual({ total: 2, returned: 1, limit: 20, hasMore: false });
    for (const change of [
      { rank: 'class' as const },
      { taxonId: '6073' },
      { accession: 'PF02196' },
    ]) {
      failure(
        await settle(runToolContract(taxonomy, { ...ranked, ...change, cursor })),
        'invalid_cursor',
        taxonomy,
      );
    }
    failure(
      await settle(runToolContract(taxonomy, { ...search, cursor })),
      'invalid_cursor',
      taxonomy,
    );
    const anchor = twin(await settle(runToolContract(taxonomy, { ...ranked, taxonId: '6073' })));
    expect(anchor.taxa).toEqual(last.taxa);
    const classes = twin(await settle(runToolContract(taxonomy, { ...ranked, rank: 'class' })));
    expect(classes.taxa).toEqual([{ rank: 'class', taxId: '28009' }]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${entryUrl}?taxa=`]);
  });
  it('separates an empty subtree, missing clade, invalid taxon and past-end page', async () => {
    network([tree(), Response.json({ metadata: { accession: '6072' } }), empty()]);
    const none = twin(await settle(runToolContract(taxonomy, { ...ranked, taxonId: '28009' })));
    expect(none.taxa).toEqual([]);
    expect(none.page.total).toBe(0);
    const absent = await settle(runToolContract(taxonomy, { ...ranked, taxonId: '6072' }));
    expect(twin(absent)).toEqual({
      ...ranked,
      taxonId: '6072',
      sourceDatabase: 'pfam',
      sourceUrl: `${entryUrl}?taxa=`,
    });
    expect(text(absent)).toContain('not represented');
    failure(
      await settle(runToolContract(taxonomy, { ...ranked, taxonId: '999999999' })),
      'taxon_not_found',
      taxonomy,
    );
    const cursor = encodePositionCursor(
      'interpro_get_entry_taxonomy',
      { ...ranked, sourceDatabase: 'pfam' },
      99,
    );
    const past = twin(await settle(runToolContract(taxonomy, { ...ranked, cursor })));
    expect(past.taxa).toEqual([]);
    expect(past.page.total).toBe(2);
  });
  it('expires ranked trees and never caches failed reads', async () => {
    const fetch = network([
      empty(),
      empty(),
      Response.json({ taxa: { id: '1', rank: null, children: [{ id: 'bad' }] } }),
      tree(),
      tree(),
    ]);
    failure(await settle(runToolContract(taxonomy, ranked)), 'entry_not_found', taxonomy);
    failure(await settle(runToolContract(taxonomy, ranked)), 'upstream_shape_invalid', taxonomy);
    twin(await settle(runToolContract(taxonomy, ranked)));
    await vi.advanceTimersByTimeAsync(600_001);
    twin(await settle(runToolContract(taxonomy, ranked)));
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it('evicts older trees by serialized bytes and isolates cached pages from the caller', async () => {
    const large = () =>
      Response.json({
        taxa: {
          id: '1',
          rank: null,
          children: [
            {
              id: '2759',
              rank: 'domain',
              name: 'a'.repeat(3_000_000),
              children: [{ id: '6073', rank: 'phylum', name: 'Cnidaria', children: [] }],
            },
          ],
        },
      });
    const fetch = network([large(), large(), large(), tree()]);
    const cold = await settle(runToolContract(taxonomy, ranked));
    const first = twin(cold);
    const output = cold.structuredContent;
    if (!output || typeof output !== 'object' || !('taxa' in output) || !Array.isArray(output.taxa))
      throw new Error('Expected a ranked listing.');
    output.taxa[0].name = 'changed';
    const hot = twin(await settle(runToolContract(taxonomy, ranked)));
    expect(hot).toEqual(first);
    const controller = new AbortController();
    controller.abort();
    const cancelled = await settle(
      runToolContract(taxonomy, ranked, { context: { signal: controller.signal } }),
    );
    expect(cancelled.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    for (const accession of ['PF00069', 'PF02196', 'PF00870'])
      twin(await settle(runToolContract(taxonomy, { ...ranked, accession })));
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it('verifies an empty tree response independently of the entry and taxon', async () => {
    network([empty(), entryDetail(), Response.json({ metadata: { accession: '1' } })]);
    const result = await settle(runToolContract(taxonomy, ranked));
    expect(twin(result)).not.toHaveProperty('page');
    expect(text(result)).toContain('unavailable');
  });
  it('treats an empty form selector as absent without changing the target rules', async () => {
    const fetch = network([Response.json(root), list()]);
    const accession = 'PF00870';
    twin(await settle(runToolContract(taxonomy, { accession, taxonId: '1', query: '' })));
    twin(await settle(runToolContract(taxonomy, { ...search, taxonId: '' })));
    for (const pair of [
      { taxonId: '' },
      { taxonId: '', query: '' },
      { taxonId: '1', query: 'danio' },
    ]) {
      failure(
        await settle(runToolContract(taxonomy, { accession, ...pair })),
        'invalid_target',
        taxonomy,
      );
    }
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      filteredUrl('1'),
      `${taxonBase}/entry/pfam/PF00870/?search=danio&page_size=1`,
    ]);
  });
  it('rejects a whitespace-only query even with a valid anchor', async () => {
    const fetch = network([Response.json(root)]);
    for (const input of [{}, { taxonId: '1' }]) {
      const result = await settle(
        runToolContract(taxonomy, { accession: 'PF00870', query: '  ', ...input }),
      );
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });
      expect(text(result)).toContain('query');
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('suggests node traversal when a ranked tree times out or exceeds the body bound', async () => {
    network([new Response(null, { status: 408 }), new Response('x'.repeat(4 * 1024 * 1024 + 1))]);
    for (const reason of ['upstream_timeout', 'upstream_response_too_large']) {
      const result = await settle(runToolContract(taxonomy, ranked));
      failure(result, reason, taxonomy);
      expect(text(result)).toContain('without rank');
    }
  });
  it('binds search pagination to the applied spelling and omits missing names and parents', async () => {
    const fetch = network([empty(), list('?cursor=second'), list(), list()]);
    const input = { ...search, query: 'Danio–rerio' };
    const result = await settle(runToolContract(taxonomy, input));
    const first = twin(result);
    expect(first.query).toBe('Danio-rerio');
    expect(text(result)).toContain('normalized');
    expect(first.matches).toEqual([
      { taxId: '7955', name: 'Danio rerio (Zebrafish)', parentTaxId: '7954' },
    ]);
    expect(first).not.toHaveProperty('node');
    const cursor = first.page.nextCursor;
    for (const query of [input.query, first.query]) {
      const last = twin(await settle(runToolContract(taxonomy, { ...input, query, cursor })));
      expect(last.matches).toEqual([{ taxId: '2873325' }]);
      expect(last.page.hasMore).toBe(false);
    }
    failure(
      await settle(runToolContract(taxonomy, { ...search, cursor })),
      'invalid_cursor',
      taxonomy,
    );
    expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('search'))).toEqual([
      'Danio–rerio',
      'Danio-rerio',
      'Danio-rerio',
      'Danio-rerio',
    ]);
    expect(new URL(fetch.mock.calls[2]![0]).searchParams.get('cursor')).toBe('second');
  });
  it('keeps literal hits, clamps page size and never confirms empty continuations', async () => {
    const fetch = network([list('?cursor=last'), empty()]);
    const input = { ...search, query: 'β', limit: 101 };
    const page = await settle(runToolContract(taxonomy, input));
    expect(text(page)).toContain('clamped');
    const first = twin(page);
    expect(first.query).toBe('β');
    expect(first.page.limit).toBe(100);
    const last = twin(
      await settle(runToolContract(taxonomy, { ...input, cursor: first.page.nextCursor })),
    );
    expect(last.page).not.toHaveProperty('total');
    expect(last.matches).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('checks only the entry after an empty first search and reports no biological conclusion', async () => {
    const fetch = network([
      empty(),
      entryDetail(),
      empty(),
      empty(),
      new Response(null, { status: 410 }),
    ]);
    const result = await settle(runToolContract(taxonomy, search));
    expect(twin(result)).toMatchObject({ matches: [], page: { total: 0 } });
    expect(text(result)).toContain('does not establish absence');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${taxonBase}/entry/pfam/PF00870/?search=danio&page_size=1`,
      entryUrl,
    ]);
    failure(await settle(runToolContract(taxonomy, search)), 'entry_not_found', taxonomy);
    failure(await settle(runToolContract(taxonomy, search)), 'entry_withdrawn', taxonomy);
  });
  it('rejects incompatible selectors before any requests', async () => {
    const fetch = network([]);
    for (const selection of [
      {},
      { query: 'fish', taxonId: '1' },
      { query: 'fish', rank: 'class' as const },
      { rank: 'genus' as const },
      { taxonId: '1', limit: 1 },
      { taxonId: '1', cursor: 'bad' },
    ]) {
      failure(
        await settle(runToolContract(taxonomy, { accession: 'PF00870', ...selection })),
        'invalid_target',
        taxonomy,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects a wrong identity in the unfiltered detail', async () => {
    network([empty(), entryDetail(), Response.json(root)]);
    failure(
      await settle(runToolContract(taxonomy, { accession: 'PF00870', taxonId: '3702' })),
      'upstream_shape_invalid',
      taxonomy,
    );
  });

  it('distinguishes taxon-wide proteomes from matching proteins', async () => {
    network([
      Response.json({
        metadata: {
          accession: '2',
          children: ['1783272'],
          counters: { proteins: 0, proteomes: 18281 },
        },
        children: { '1783272': { proteomes: 0 } },
      }),
    ]);
    const output = twin(
      await settle(runToolContract(taxonomy, { accession: 'PF00870', taxonId: '2' })),
    );
    expect(output.node).toEqual({ taxId: '2', proteins: 0, proteomes: 18281 });
    expect(output.children).toEqual([{ taxId: '1783272', proteomes: 0 }]);
    expect(taxonomy.description).toMatch(/proteomes.*taxon.*total/i);
  });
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

  const unrelated = () => Response.json({ ...root, metadata: { accession: '2759' } });
  it.each([() => Response.json(root), empty, unrelated])(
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

  it.each(['  ', '0', '12/34', '1'.repeat(11), -9606])(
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
