/**
 * @fileoverview Literal-first text search and spelling-aware continuation.
 * @module services/interpro/fold-query
 */
import { z } from '@cyanheads/mcp-ts-core';
import { decodeSearchCursor } from './cursors.js';
import { type InterproCall, type InterproResponse, idleRead } from './interpro-service.js';

/** Literal and alternative spellings must fit the same search field. */
export const SearchQuerySchema = z.string().trim().min(1).max(300);

const greek = new Map([
  ['α', 'alpha'],
  ['β', 'beta'],
  ['γ', 'gamma'],
  ['δ', 'delta'],
  ['ε', 'epsilon'],
  ['ζ', 'zeta'],
  ['η', 'eta'],
  ['θ', 'theta'],
  ['ι', 'iota'],
  ['κ', 'kappa'],
  ['λ', 'lambda'],
  ['μ', 'mu'],
  ['ν', 'nu'],
  ['ξ', 'xi'],
  ['ο', 'omicron'],
  ['π', 'pi'],
  ['ρ', 'rho'],
  ['σ', 'sigma'],
  ['ς', 'sigma'],
  ['τ', 'tau'],
  ['υ', 'upsilon'],
  ['φ', 'phi'],
  ['χ', 'chi'],
  ['ψ', 'psi'],
  ['ω', 'omega'],
]);

/** Produce one alternative spelling without removing punctuation or changing word order. */
export function foldQuery(query: string): string {
  return query
    .replace(/[‘’′]/gu, "'")
    .replace(/[“”″]/gu, '"')
    .replace(/[‐‑‒–—−]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[Α-ΡΣ-Ωα-ω]/gu, (letter) => greek.get(letter.toLowerCase()) ?? letter);
}

interface Page {
  count: number;
  next: string | null;
  results: unknown[];
}
/** Retry a definitive first-page miss once. Both reads must use the same call budget. */
export async function searchPage<T extends Page>(
  call: InterproCall,
  token: string | undefined,
  operation: string,
  scope: { query: string },
  read: (
    call: InterproCall,
    query: string,
    cursor: string | undefined,
  ) => Promise<InterproResponse<T>>,
) {
  const folded = foldQuery(scope.query);
  const alternative = folded === scope.query ? undefined : SearchQuerySchema.safeParse(folded).data;
  const { query, cursor } = token
    ? decodeSearchCursor(token, operation, scope, alternative)
    : { query: scope.query, cursor: undefined };
  const response = await read(call, query, cursor);
  const page = response.data;
  if (
    cursor === undefined &&
    alternative &&
    (!page || (page.results.length === 0 && page.count === 0 && page.next === null))
  ) {
    const fallback = await idleRead(call, (idle) => read(idle, alternative, undefined));
    if (fallback.unavailable)
      return {
        response,
        query,
        cursor,
        incomplete: true,
        notice: `${fallback.unavailable} Only the literal spelling was checked. Retry later to check the alternate spelling.`,
      };
    return {
      response: fallback.value,
      query: alternative,
      cursor,
      notice: 'No literal matches. Applied the normalized spelling shown in the query.',
    };
  }
  return {
    response,
    query,
    cursor,
    notice:
      query === scope.query
        ? undefined
        : 'Continued with the normalized spelling shown in the query.',
  };
}
