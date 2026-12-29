/**
 * @fileoverview InterPro AI labels for selected entry metadata.
 * @module services/interpro/entry-provenance
 */
import type { z } from '@cyanheads/mcp-ts-core';
import type { EntryMetadataSchema } from './schemas.js';

function review(value: unknown) {
  return value === true ? 'reviewed' : value === false ? 'unreviewed' : 'review status unknown';
}

/** Entry and fragment reviews can disagree. Index the raw array before text rendering skips blanks. */
export function entryProvenance(entry: z.infer<typeof EntryMetadataSchema>): string[] {
  const notices: string[] = [];
  if (entry.is_llm === true) {
    const subject = entry.source_database === 'interpro' ? 'entry name and short name' : 'entry';
    notices.push(
      `InterPro marks this ${subject} as AI-generated (${review(entry.is_reviewed_llm)}).`,
    );
  }
  if (Array.isArray(entry.description)) {
    for (const [index, part] of entry.description.entries()) {
      if (part && typeof part === 'object' && !Array.isArray(part) && part.llm === true)
        notices.push(
          `InterPro marks entry.description[${index}] as AI-generated (${review(part.checked)}).`,
        );
    }
  }
  return notices;
}
