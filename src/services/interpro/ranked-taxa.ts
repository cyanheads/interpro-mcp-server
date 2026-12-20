/**
 * @fileoverview Rank-reduced InterPro taxonomy trees and their service-local cache.
 * @module services/interpro/ranked-taxa
 */
import { z } from '@cyanheads/mcp-ts-core';
import type { InterproCall, InterproService } from './interpro-service.js';
import type { resolveEntry } from './routing.js';

/** Ranks present in InterPro's taxa projection, in parent-to-child order. */
export const RankSchema = z.enum([
  'domain',
  'kingdom',
  'phylum',
  'class',
  'order',
  'family',
  'genus',
  'species',
]);
type Rank = z.infer<typeof RankSchema>;

const fields = z.object({
  id: z.string().regex(/^[1-9][0-9]{0,9}(?:-[0-9]){0,8}$/),
  rank: RankSchema,
  name: z.string().nullish(),
  proteins: z.number().int().nonnegative().nullish(),
  species: z.number().int().nonnegative().nullish(),
});
type Branch = z.infer<typeof fields> & { children: Branch[] };

/** Bound validation by rank depth, even on a malformed upstream tree. */
function branches(depth: number): z.ZodType<Branch[]> {
  if (depth === RankSchema.options.length) return z.array(z.never());
  return z.array(fields.extend({ children: branches(depth + 1) }));
}
const TreeSchema = z.object({
  taxa: z.object({ id: z.literal('1'), rank: z.null(), children: branches(0) }),
});
type Root = z.infer<typeof TreeSchema>['taxa'];
type CachedTree = { root: Root; sourceUrl: string; expiresAtMs: number; sizeBytes: number };
const trees = new WeakMap<InterproService, Map<string, CachedTree>>();
// Two maximum-sized payloads. Parsed trees measured about 1.6× their serialized size.
const CACHE_BYTES = 8 * 1024 * 1024;
const MAX_TREES = 32;
const TTL_MS = 10 * 60_000;

async function readTree(
  service: InterproService,
  call: InterproCall,
  target: ReturnType<typeof resolveEntry>,
) {
  const cache = trees.get(service) ?? new Map<string, CachedTree>();
  trees.set(service, cache);
  const key = `${target.sourceDatabase}/${target.accession}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAtMs > performance.now()) return hit;
  const path = ['entry', target.sourceDatabase, target.accession];
  const missing = { reason: 'entry_not_found', ...target } as const;
  const { data, sourceUrl } = await service.request(call, path, { taxa: '' }, TreeSchema, {
    missing: { ...missing, list: true },
  });
  if (!data) {
    await service.confirm(call, path, missing);
    return { root: undefined, sourceUrl };
  }
  const sizeBytes = Buffer.byteLength(JSON.stringify(data.taxa));
  cache.delete(key);
  let retained = sizeBytes;
  const now = performance.now();
  for (const [id, item] of cache) {
    if (item.expiresAtMs <= now) cache.delete(id);
    else retained += item.sizeBytes;
  }
  for (const [id, item] of cache) {
    if (retained <= CACHE_BYTES && cache.size < MAX_TREES) break;
    cache.delete(id);
    retained -= item.sizeBytes;
  }
  const result = { root: data.taxa, sourceUrl, expiresAtMs: now + TTL_MS, sizeBytes };
  cache.set(key, result);
  return result;
}

/** Keep walking through unnamed synthetic slots. An absent anchor has no known page or total. */
export async function rankedTaxa(
  service: InterproService,
  call: InterproCall,
  target: ReturnType<typeof resolveEntry>,
  taxonId: string,
  rank: Rank,
  offset: number,
  limit: number,
) {
  call.ctx.signal.throwIfAborted();
  const { root, sourceUrl } = await readTree(service, call, target);
  call.ctx.signal.throwIfAborted();
  if (!root) return { sourceUrl, listing: undefined };
  const parentRank = RankSchema.options[RankSchema.options.indexOf(rank) - 1];
  const taxa = [];
  let total = 0;
  let found = false;
  function* descendants(
    node: Root | Branch,
    parent?: Branch,
    inside = false,
  ): Generator<{ node: Branch; parent: Branch | undefined }> {
    const selected = inside || node.id === taxonId;
    if (selected) found = true;
    if (selected && node.rank === rank && !node.id.includes('-')) yield { node, parent };
    for (const child of node.children)
      yield* descendants(child, node.rank === null ? undefined : node, selected);
  }
  for (const { node, parent } of descendants(root)) {
    if (total++ < offset || taxa.length === limit) continue;
    taxa.push({
      taxId: node.id,
      rank,
      ...(node.name != null && { name: node.name }),
      ...(node.proteins != null && { proteins: node.proteins }),
      ...(node.species != null && { species: node.species }),
      ...(parent &&
        parent.rank === parentRank &&
        !parent.id.includes('-') && { parentTaxId: parent.id }),
    });
  }
  return { sourceUrl, listing: found ? { taxa, total } : undefined };
}
