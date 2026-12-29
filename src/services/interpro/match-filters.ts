/**
 * @fileoverview Shared signature filters for protein and structure match pages.
 * @module services/interpro/match-filters
 */
import type { z } from '@cyanheads/mcp-ts-core';
import {
  type EntryTypeSchema,
  OptionalEntryTypeSchema,
  OptionalSourceDatabaseSchema,
  type SourceDatabase,
} from './schemas.js';

/** Match filters are independent of the protein's or structure's own database. */
export const matchFilterInputs = {
  sourceDatabase: OptionalSourceDatabaseSchema.describe(
    'Restrict signature matches to this database, such as pfam or interpro. Omit for all databases.',
  ),
  entryType: OptionalEntryTypeSchema.describe(
    'Restrict signature matches to this entry type, such as domain, across the selected databases.',
  ),
};

/** Keep old cursor scopes unchanged when neither selector is active. */
export function matchFilters(input: {
  sourceDatabase?: SourceDatabase | undefined;
  entryType?: z.infer<typeof EntryTypeSchema> | undefined;
}) {
  const { sourceDatabase, entryType } = input;
  return {
    ...(sourceDatabase ? { sourceDatabase } : {}),
    ...(entryType ? { entryType } : {}),
  };
}

/** State the active intersection even when this segment contains no matches. */
export function matchFilterNotice(filters: ReturnType<typeof matchFilters>, total: number) {
  const labels = Object.entries(filters)
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
  return total === 0
    ? `No signature matches passed the filters (${labels}).`
    : `Signature matches filtered by ${labels}.`;
}
