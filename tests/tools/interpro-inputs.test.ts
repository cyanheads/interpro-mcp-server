/**
 * @fileoverview Canonical input handling across entry, clan and discovery tools.
 * @module tests/tools/interpro-inputs
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { interproFindProteinsByDomain as proteins } from '@/mcp-server/tools/definitions/interpro-find-proteins-by-domain.tool.js';
import { interproFindStructures as structures } from '@/mcp-server/tools/definitions/interpro-find-structures.tool.js';
import { interproGetClan as clan } from '@/mcp-server/tools/definitions/interpro-get-clan.tool.js';
import { interproGetEntry as entry } from '@/mcp-server/tools/definitions/interpro-get-entry.tool.js';
import { interproSearchEntries as search } from '@/mcp-server/tools/definitions/interpro-search-entries.tool.js';
import { encodeCursor } from '@/services/interpro/cursors.js';
import { initInterproService } from '@/services/interpro/interpro-service.js';
import { failure, queuedFetch, settle, text, twin } from './contract-helpers.js';

const none = () => new Response(null, { status: 204 });
const detail = (accession: string, source_database: string) =>
  Response.json({ metadata: { accession, source_database } });
function network(...responses: Response[]) {
  const fetch = queuedFetch(responses);
  initInterproService(fetch);
  return fetch;
}

// The module-wide pacer needs one monotonic clock across all the injected services.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
});
afterAll(() => vi.useRealTimers());

it('carries a mixed-case GO and type selection through a canonical continuation', async () => {
  const fetch = network(
    Response.json({
      count: 2,
      next: '?cursor=next',
      previous: null,
      results: [{ metadata: { accession: 'IPR011615', source_database: 'interpro' } }],
    }),
    none(),
    none(),
  );
  const raw = {
    sourceDatabase: ' InterPro ',
    entryType: ' Domain ',
    goTerm: ' go:0000976 ',
    goCategory: '  ',
  };
  const query = { sourceDatabase: 'interpro', entryType: 'domain', goTerm: 'GO:0000976' };
  const first = twin(await settle(runToolContract(search, raw)));
  expect(first.query).toEqual(query);
  const cursor = first.page.nextCursor;
  expect(cursor).toBeTruthy();
  const last = twin(await settle(runToolContract(search, { ...query, cursor })));
  expect(last.page.hasMore).toBe(false);
  expect(last.query).toEqual(query);
  expect(
    twin(await settle(runToolContract(search, { goCategory: ' f ', sourceDatabase: ' ' }))).query,
  ).toEqual({ sourceDatabase: 'interpro', goCategory: 'F' });
  expect(fetch.mock.calls.map(([url]) => Object.fromEntries(new URL(url).searchParams))).toEqual([
    { type: 'domain', go_term: 'GO:0000976', page_size: '20' },
    { type: 'domain', go_term: 'GO:0000976', page_size: '20', cursor: 'next' },
    { go_category: 'F', page_size: '20' },
  ]);
});

it('keeps source, GO and clan constraints after folding', async () => {
  const fetch = network();
  failure(
    await runToolContract(search, { sourceDatabase: 'Pfam', goCategory: 'f' }),
    'go_filters_require_interpro',
    search,
  );
  failure(
    await runToolContract(search, { goTerm: 'go:0000976', goCategory: 'f' }),
    'incompatible_go_filters',
    search,
  );
  const mismatch = await runToolContract(entry, {
    accession: 'ps01180',
    sourceDatabase: 'Prosite',
  });
  failure(mismatch, 'database_mismatch', entry);
  expect(mismatch.structuredContent).toMatchObject({
    error: {
      data: { accession: 'ps01180', sourceDatabase: 'prosite', inferredSourceDatabase: 'profile' },
    },
  });
  for (const result of [
    await runToolContract(clan, { accession: 'CL0016', sourceDatabase: 'InterPro' }),
    await runToolContract(search, { entryType: 'MadeUp' }),
    await runToolContract(search, { goTerm: 'go:976' }),
    await runToolContract(search, { goCategory: 'q' }),
    await runToolContract(structures, { entryAccession: 'PF00870', taxonId: ' ' }),
    await runToolContract(structures, { entryAccession: 'PF00870', experimentType: ' ' as never }),
  ]) {
    expect(result.structuredContent).toMatchObject({
      error: { code: -32602, data: { reason: 'invalid_arguments' } },
    });
    expect(text(result)).toContain('invalid_arguments');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('routes member lookups, search guidance, clan and discovery independently', async () => {
  const fetch = network(
    detail('PS01180', 'profile'),
    none(),
    none(),
    detail('CL0016', 'pfam'),
    none(),
    none(),
  );
  const selected = twin(
    await settle(runToolContract(entry, { accession: 'ps01180', sourceDatabase: ' Profile ' })),
  );
  expect(selected).toMatchObject({ accession: 'PS01180', sourceDatabase: 'profile' });
  for (const query of ['pS60000', 'pS69999']) {
    const result = await settle(runToolContract(search, { query }));
    expect(twin(result).query.query).toBe(query);
    if (query === 'pS60000') {
      expect(text(result)).toContain('infer its member database');
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('infer its member database'),
      });
    } else expect(text(result)).not.toContain('infer its member database');
  }
  expect(
    twin(await settle(runToolContract(clan, { accession: 'cl0016', sourceDatabase: ' Pfam ' })))
      .sourceDatabase,
  ).toBe('pfam');
  const cursor = encodeCursor(
    proteins.name,
    { sourceDatabase: 'cdd', accession: 'SD00044', taxonId: '9606', reviewedOnly: true },
    'next',
  );
  const discovery = twin(
    await settle(
      runToolContract(proteins, { accession: 'SD00044', sourceDatabase: ' CDD ', cursor }),
    ),
  );
  expect(discovery.query).toMatchObject({ sourceDatabase: 'cdd', accession: 'sd00044' });
  expect(fetch.mock.calls.at(-1)?.[0]).toContain('/entry/cdd/sd00044/');
});

it('omits empty form filters for structure targets, accepting a padded method beside a repaired taxon', async () => {
  const fetch = network(none(), none(), none(), none());
  for (const target of [
    { entryAccession: 'PF00870', sourceDatabase: 'pfam' },
    { proteinAccession: 'P04637' },
  ]) {
    const cursor = encodeCursor(structures.name, target, 'next');
    const result = await settle(
      runToolContract(structures, { ...target, cursor, taxonId: '', experimentType: '' as never }),
    );
    expect(twin(result).query).toEqual(target);
  }
  const query = { entryAccession: 'PF00870', sourceDatabase: 'pfam', experimentType: 'x-ray' };
  const cursor = encodeCursor(structures.name, query, 'next');
  const result = await settle(
    runToolContract(structures, {
      entryAccession: 'PF00870',
      sourceDatabase: ' Pfam ',
      cursor,
      taxonId: '',
      experimentType: ' X-RAY ' as never,
    }),
  );
  expect(twin(result).query).toEqual(query);
  expect(fetch.mock.calls[2]?.[0]).toContain('experiment_type=x-ray');
  const legacy = encodeCursor(
    structures.name,
    { entryAccession: 'ps01180', sourceDatabase: 'profile' },
    'next',
  );
  failure(
    await runToolContract(structures, {
      entryAccession: 'PS01180',
      cursor: legacy,
      experimentType: 'em',
    }),
    'invalid_cursor',
    structures,
  );
  const last = twin(
    await settle(runToolContract(structures, { entryAccession: 'PS01180', cursor: legacy })),
  );
  expect(last.query).toEqual({ entryAccession: 'PS01180', sourceDatabase: 'profile' });
  expect(last.page.hasMore).toBe(false);
  expect(fetch.mock.calls.at(-1)?.[0]).toContain('/entry/profile/PS01180/');
});
