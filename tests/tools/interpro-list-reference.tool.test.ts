/**
 * @fileoverview Public contract tests for local and live InterPro reference topics.
 * @module tests/tools/interpro-list-reference.tool
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

describe('interpro_list_reference contract', () => {
  // Load the module graph once, outside any test; each test still re-imports it after resetModules.
  beforeAll(async () => {
    await import('@/mcp-server/tools/definitions/interpro-list-reference.tool.js');
  });
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  });
  afterEach(() => vi.useRealTimers());

  async function setup(responses: Response[] = []) {
    const { initInterproService } = await import('@/services/interpro/interpro-service.js');
    const fetch = vi.fn(async (_url: string) => {
      const response = responses.shift();
      if (!response) throw new Error('Unexpected network operation');
      return response;
    });
    initInterproService(fetch);
    const { interproListReference } = await import(
      '@/mcp-server/tools/definitions/interpro-list-reference.tool.js'
    );
    return { definition: interproListReference, fetch };
  }

  it.each(['databases', 'entry_types', 'accession_patterns', 'taxa'] as const)(
    'returns complete %s vocabulary on both surfaces without network',
    async (topic) => {
      const { definition, fetch } = await setup();
      const result = await runToolContract(definition, { topic });
      expect(result.isError).not.toBe(true);
      const text = result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      const json = text.match(/`+json\n([\s\S]*?)\n`+/)?.[1];
      expect(JSON.parse(json ?? '')).toEqual(result.structuredContent);
      expect(result.structuredContent).toMatchObject({ topic, items: expect.any(Array) });
      expect(fetch).not.toHaveBeenCalled();
      if (topic === 'databases') expect(text).toContain('profile');
      if (topic === 'taxa') expect(text).toContain('9606');
    },
  );

  it.each(['databases', 'accession_patterns'] as const)(
    'advertises exactly one source per PROSITE and CDD accession in %s',
    async (topic) => {
      const { definition } = await setup();
      const result = await runToolContract(definition, { topic });
      const { items } = result.structuredContent as {
        items: { sourceDatabase?: string; accessionPattern: string }[];
      };
      for (const [database, accessions] of Object.entries({
        profile: [
          'PS01031',
          'PS01033',
          'PS01124',
          'PS01178',
          'PS01179',
          'PS01180',
          'PS01225',
          'PS50011',
        ],
        prosite: ['PS00107', 'PS01000', 'PS40000', 'PS60000'],
        cdd: ['CD08367', 'SD00044'],
      })) {
        for (const accession of accessions) {
          const sources = items.filter(
            (item) => item.sourceDatabase && new RegExp(item.accessionPattern, 'i').test(accession),
          );
          expect(
            sources.map((item) => item.sourceDatabase),
            accession,
          ).toEqual([database]);
        }
      }
    },
  );

  it('lists the taxonomy root as all organisms ahead of the nine unchanged common examples', async () => {
    const { definition, fetch } = await setup();
    const result = await runToolContract(definition, { topic: 'taxa' });
    const { items } = result.structuredContent as { items: Record<string, string>[] };
    const root = {
      id: '1',
      label: 'All organisms',
      taxonId: '1',
      description:
        'NCBI taxonomy root, the ancestor of every organism; passed as interpro_find_proteins_by_domain taxonId, it selects all organisms.',
    };
    expect(items[0]).toEqual(root);
    expect(items.slice(1)).toEqual(
      [
        ['9606', 'Human'],
        ['10090', 'Mouse'],
        ['10116', 'Rat'],
        ['7955', 'Zebrafish'],
        ['7227', 'Fruit fly'],
        ['6239', 'Nematode'],
        ['559292', 'Budding yeast'],
        ['3702', 'Arabidopsis'],
        ['562', 'Escherichia coli'],
      ].map(([taxonId, label]) => ({
        id: taxonId,
        label,
        taxonId,
        description: 'Common taxonomy example; this is not an exhaustive taxonomy.',
      })),
    );
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(JSON.parse(text.match(/`+json\n([\s\S]*?)\n`+/)?.[1] ?? '')).toEqual(
      result.structuredContent,
    );
    expect(text).toContain(root.description);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('lists every entry type the search filter accepts, including region', async () => {
    const { definition } = await setup();
    const { EntryTypeSchema } = await import('@/services/interpro/schemas.js');
    const result = await runToolContract(definition, { topic: 'entry_types' });
    const { items } = result.structuredContent as {
      items: { id: string; label: string; description: string }[];
    };
    expect(items.map((item) => item.id)).toEqual(EntryTypeSchema.options);
    expect(items.slice(-3)).toEqual([
      {
        id: 'region',
        label: 'Region',
        description:
          'A sequence region; AntiFam signatures of spurious protein predictions use this type.',
      },
      {
        id: 'coiled_coil',
        label: 'Coiled coil',
        description: 'A coiled-coil region, where alpha-helices wind around each other.',
      },
      {
        id: 'disordered',
        label: 'Disordered region',
        description:
          'An intrinsically disordered region without a fixed three-dimensional structure.',
      },
    ]);
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    for (const item of items.slice(-3)) expect(text).toContain(item.description);
  });

  it('returns nested live release counts through both consumption paths', async () => {
    const { definition, fetch } = await setup([
      Response.json({ '110.0': '2026-01-01' }),
      Response.json({ entries: { pfam: { entries: 99, nested: { unknown: null } } } }),
      Response.json(
        {
          databases: {
            interpro: { version: '110.0', releaseDate: '2026-01-01' },
            pfam: { version: '39.0', releaseDate: null },
            other: { version: null, releaseDate: 'other date' },
            reactome: { version: null, releaseDate: null },
          },
        },
        { headers: { 'interpro-version': '110.0' } },
      ),
    ]);
    const pending = runToolContract(definition, { topic: 'release' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      release: {
        databaseCounts: { entries: { pfam: { nested: { unknown: null } } } },
        sources: {
          interpro: { version: '110.0', releaseDate: '2026-01-01' },
          pfam: { version: '39.0' },
          other: { releaseDate: 'other date' },
          reactome: {},
        },
      },
    });
    expect(result.structuredContent).toHaveProperty(
      'sourceUrls',
      expect.arrayContaining(['https://www.ebi.ac.uk/interpro/api/']),
    );
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(JSON.parse(text.match(/`+json\n([\s\S]*?)\n`+/)?.[1] ?? '')).toEqual(
      result.structuredContent,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['missing', () => new Response(null, { status: 204 })],
    ['malformed', () => Response.json({ databases: { interpro: { version: 110 } } })],
    ['rejected', () => new Response(null, { status: 403 })],
    ['no root header', () => Response.json({ databases: { interpro: { version: '110.0' } } })],
    [
      'root header mismatch',
      () =>
        Response.json(
          { databases: { interpro: { version: '110.0' } } },
          { headers: { 'interpro-version': '111.0' } },
        ),
    ],
    [
      'root body mismatch',
      () =>
        Response.json(
          { databases: { interpro: { version: '111.0' } } },
          { headers: { 'interpro-version': '110.0' } },
        ),
    ],
  ] as const)('retains the release and discloses %s source metadata', async (_name, root) => {
    const { definition } = await setup([
      Response.json({ '110.0': '2026-01-01' }),
      Response.json({ entries: { pfam: 99 } }),
      root(),
    ]);
    const pending = runToolContract(definition, { topic: 'release' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toHaveProperty('release', {
      version: '110.0',
      date: '2026-01-01',
      databaseCounts: { entries: { pfam: 99 } },
    });
    expect(result.structuredContent).toHaveProperty('sourceUrls', [
      'https://www.ebi.ac.uk/interpro/api/utils/release/',
      'https://www.ebi.ac.uk/interpro/api/entry/',
    ]);
    expect(result.structuredContent).toHaveProperty(
      'notice',
      expect.stringContaining('Source versions'),
    );
    expect(JSON.stringify(result.content)).toContain('Source versions are unavailable');
  });

  it('yields the next start to required reads already waiting for the pacer', async () => {
    const release = () => Response.json({ '110.0': 'date' });
    const counts = () => Response.json({ entries: {} });
    const { definition, fetch } = await setup([
      release(),
      counts(),
      release(),
      counts(),
      Response.json(
        { databases: { interpro: { version: '110.0' } } },
        { headers: { 'interpro-version': '110.0' } },
      ),
    ]);
    const first = runToolContract(definition, { topic: 'release' });
    await vi.advanceTimersByTimeAsync(1100);
    expect(fetch).toHaveBeenCalledTimes(2);
    const second = runToolContract(definition, { topic: 'release' });
    await vi.runAllTimersAsync();
    const [contended, idle] = await Promise.all([first, second]);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/interpro/api/utils/release/',
      '/interpro/api/entry/',
      '/interpro/api/utils/release/',
      '/interpro/api/entry/',
      '/interpro/api/',
    ]);
    expect(contended.structuredContent).toMatchObject({
      release: { version: '110.0', databaseCounts: { entries: {} } },
      notice: expect.stringContaining('InterPro request queue is busy'),
    });
    expect(JSON.stringify(contended.content)).toContain('InterPro request queue is busy');
    expect(idle.structuredContent).toMatchObject({
      release: { sources: { interpro: { version: '110.0' } } },
    });
  });

  it.each([true, false])(
    'cancels a stalled source read (caller cancellation: %s)',
    async (abort) => {
      const controller = new AbortController();
      const cancel = vi.fn();
      const { definition, fetch } = await setup([
        Response.json({ '110.0': 'date' }),
        Response.json({ entries: {} }),
        new Response(new ReadableStream({ cancel })),
      ]);
      const pending = runToolContract(
        definition,
        { topic: 'release' },
        { context: { signal: controller.signal } },
      );
      await vi.advanceTimersByTimeAsync(2100);
      expect(fetch).toHaveBeenCalledTimes(3);
      if (abort) controller.abort(new Error('cancelled during source lookup'));
      else await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      if (abort) expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
      else {
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          release: { version: '110.0' },
          notice: expect.stringContaining('unavailable'),
        });
      }
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('returns declared recovery with malformed upstream JSON on both error surfaces', async () => {
    const { definition } = await setup([new Response('{bad')]);
    const pending = runToolContract(definition, { topic: 'release' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'upstream_shape_invalid',
          recovery: { hint: expect.stringContaining('interpro_list_reference') },
        },
      },
    });
    expect(JSON.stringify(result.content)).toContain('upstream_shape_invalid');
  });

  it('rejects missing topic through both error surfaces before network I/O', async () => {
    const { definition, fetch } = await setup();
    // The public runtime boundary accepts untrusted arguments despite its typed convenience API.
    const result = await runToolContract(
      definition,
      {} as Parameters<typeof definition.handler>[0],
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
    expect(JSON.stringify(result.content)).toContain('topic');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves cancellation on both surfaces and stops the release workflow', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const { definition, fetch } = await setup([new Response(new ReadableStream({ cancel }))]);
    const pending = runToolContract(
      definition,
      { topic: 'release' },
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('reference request cancelled'));
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
    expect(JSON.stringify(result.content)).toContain('cancelled');
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  /**
   * An upstream timeout is not retried inside the call, since the query is still running upstream,
   * yet stays retryable for the caller; other transient failures get one retry.
   */
  it.each([
    ['upstream_rejected', 403, false, 1],
    ['upstream_unavailable', 503, true, 2],
    ['upstream_timeout', 504, true, 1],
    ['upstream_rate_limited', 429, true, 2],
  ] as const)(
    'renders declared %s recovery for HTTP %i on both surfaces',
    async (reason, status, retryable, attempts) => {
      const { definition, fetch } = await setup([
        new Response(null, { status }),
        new Response(null, { status }),
      ]);
      const pending = runToolContract(definition, { topic: 'release' });
      await vi.runAllTimersAsync();
      const result = await pending;
      const recovery = definition.errors?.find((error) => error.reason === reason)?.recovery;
      expect(recovery).toBeTruthy();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, retryable, recovery: { hint: recovery } } },
      });
      const text = result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      expect(text).toContain(reason);
      expect(text).toContain(recovery ?? 'missing recovery');
      expect(fetch).toHaveBeenCalledTimes(attempts);
    },
  );

  it.each(['upstream_response_too_large', 'release_changed'] as const)(
    'renders declared %s recovery for multi-operation release failures',
    async (reason) => {
      const responses =
        reason === 'upstream_response_too_large'
          ? [new Response('x'.repeat(4 * 1024 * 1024 + 1))]
          : [
              Response.json({ '110.0': 'date' }, { headers: { 'interpro-version': '110.0' } }),
              Response.json({ entries: {} }, { headers: { 'interpro-version': '111.0' } }),
            ];
      const { definition } = await setup(responses);
      const pending = runToolContract(definition, { topic: 'release' });
      await vi.runAllTimersAsync();
      const result = await pending;
      const recovery = definition.errors?.find((error) => error.reason === reason)?.recovery;
      expect(recovery).toBeTruthy();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, recovery: { hint: recovery } } },
      });
      const text = result.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      expect(text).toContain(reason);
      expect(text).toContain(recovery ?? 'missing recovery');
    },
  );
});
