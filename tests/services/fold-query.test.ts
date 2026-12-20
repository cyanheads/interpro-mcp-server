/**
 * @fileoverview Alternative spellings for literal entry and organism searches.
 * @module tests/services/fold-query
 */
import { describe, expect, it } from 'vitest';
import { foldQuery } from '@/services/interpro/fold-query.js';

describe('alternative spelling', () => {
  it.each([
    ['‘’′“”″', "'".repeat(3) + '"'.repeat(3)],
    ['‐‑‒–—−', '------'],
    ['zinc\u00a0 \r\n finger', 'zinc finger'],
    [
      'α Β γ Δ ε Ζ η Θ ι Κ λ Μ ν Ξ ο Π ρ Σ ς τ Υ φ Χ ψ Ω',
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma sigma tau upsilon phi chi psi omega',
    ],
    ['p53, DNA-binding domain', 'p53, DNA-binding domain'],
  ])('offers an alternative for %s', (literal, folded) => expect(foldQuery(literal)).toBe(folded));
});
