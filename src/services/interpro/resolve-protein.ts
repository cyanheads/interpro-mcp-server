/**
 * @fileoverview Resolve bare UniProt names within the calling tool's request deadline.
 * @module services/interpro/resolve-protein
 */
import type { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { InterproCall, InterproService } from './interpro-service.js';
import { ProteinLookupSchema, type ProteinOrIsoformAccessionSchema } from './schemas.js';

/** Resolve before binding cursor scope so names, accessions and FASTA headers share a walk. */
export async function resolveProtein(
  service: InterproService,
  call: InterproCall,
  input: z.infer<typeof ProteinOrIsoformAccessionSchema>,
): Promise<{ accession: string; notice: string | undefined; sourceUrl?: string }> {
  if (input.entryName === undefined) return input;
  const { entryName } = input;
  const { data, sourceUrl } = await service.request(
    call,
    ['utils', 'accession', entryName],
    {},
    ProteinLookupSchema,
    {
      auxiliary: 'protein name lookup',
      missing: { reason: 'protein_not_found', accession: entryName, sourceDatabase: 'uniprot' },
    },
  );
  if (!data)
    throw serviceUnavailable('InterPro returned no protein lookup result.', {
      reason: 'upstream_shape_invalid',
      retryable: false,
    });
  return {
    accession: data.accession,
    notice: `Resolved UniProt entry name ${entryName} to ${data.accession}.`,
    sourceUrl,
  };
}
