/**
 * @fileoverview Lossless InterPro wire schemas and shared input vocabulary.
 * @module services/interpro/schemas
 */
import { z } from '@cyanheads/mcp-ts-core';

/** Shared wording for the native composition string on both discovery tools. */
export const ARCHITECTURE_DESCRIPTION =
  "Pfam accessions in sequence order, separated by '-' with repeats retained. A ':' and InterPro accession follow an integrated domain.";

/** JSON values retained verbatim from upstream records. */
export const JsonValueSchema = z.json().describe('An unmodified JSON value.');
/** An upstream object with every additional JSON field retained. */
export const JsonObjectSchema = z
  .record(z.string(), JsonValueSchema)
  .describe('Complete upstream JSON object.');
/** Supported entry API routes, including separate PROSITE pattern and profile routes. */
export const SourceDatabaseSchema = z
  .enum([
    'interpro',
    'pfam',
    'prosite',
    'profile',
    'smart',
    'cdd',
    'panther',
    'cathgene3d',
    'ssf',
    'ncbifam',
    'hamap',
    'prints',
    'pirsf',
    'sfld',
    'antifam',
  ])
  .describe('InterPro entry API database slug.');
/** Entry annotation categories. */
export const EntryTypeSchema = z
  .enum([
    'domain',
    'family',
    'repeat',
    'homologous_superfamily',
    'active_site',
    'binding_site',
    'conserved_site',
    'ptm',
    'region',
    'coiled_coil',
    'disordered',
  ])
  .describe('Entry annotation type.');
/** A validated database route. */
export type SourceDatabase = z.infer<typeof SourceDatabaseSchema>;
/** A blank or whitespace-only string from a form client reads as omitted. */
const omitBlank = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
/** Form clients may submit blank optional strings. */
export const optionalString = <T extends z.ZodType>(schema: T) =>
  z.preprocess(omitBlank, schema.optional());
/** A blank string takes the `.default()` that `schema` declares, as an omitted one does. */
export const defaultedString = <T extends z.ZodType>(schema: T) => z.preprocess(omitBlank, schema);
/** Fold closed vocabulary inputs without changing the canonical schema used for output. */
export const vocabularyInput = <T extends z.ZodType>(
  schema: T,
  casing: 'lower' | 'upper' = 'lower',
) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return;
    return casing === 'upper' ? trimmed.toUpperCase() : trimmed.toLowerCase();
  }, schema);
/** A blank database selector leaves the source unspecified. */
export const OptionalSourceDatabaseSchema = vocabularyInput(SourceDatabaseSchema.optional());
/** A blank entry type leaves the search unfiltered by category. */
export const OptionalEntryTypeSchema = vocabularyInput(EntryTypeSchema.optional());
/** Safe identifiers are encoded as a single path segment after validation. */
export const AccessionSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.:-]+$/)
  .refine((value) => value !== '.' && value !== '..', 'Dot segments are not accessions.')
  .describe('Identifier encoded as one path segment; no URL syntax.');
/**
 * Whether an upstream value is exactly an accession, the only form server-written text may name
 * it in. The schema trims, so a value padded with blank lines must not pass as one.
 */
export const isAccession = (value: unknown): value is string =>
  typeof value === 'string' && AccessionSchema.safeParse(value).data === value;
/**
 * UniProt's canonical accession grammar, shared by the canonical and isoform schemas. Both letter
 * cases are spelled out: an advertised JSON Schema pattern carries no `i` flag, so a flag here
 * would advertise uppercase only while the server accepts any case.
 */
const UNIPROT_CANONICAL =
  '(?:[OPQopq][0-9][A-Za-z0-9]{3}[0-9]|[A-NR-Za-nr-z][0-9](?:[A-Za-z][A-Za-z0-9]{2}[0-9]){1,2})';
/** InterPro's lookup must return a canonical accession, never another name or header. */
export const ProteinLookupSchema = z.object({
  endpoint: z.literal('protein'),
  accession: z
    .string()
    .regex(new RegExp(`^${UNIPROT_CANONICAL}$`))
    .toUpperCase(),
});
/** Reviewed names use a mnemonic, unreviewed names an accession. Neither is a stable ID. */
const UNIPROT_NAME = `(?:[A-Za-z0-9]{1,5}|${UNIPROT_CANONICAL})_[A-Za-z0-9]{1,5}`;

/** Only bare entry names need a lookup. A FASTA header's accession is authoritative. */
function proteinAccessionInput(pattern: string, error: string) {
  return z
    .string()
    .trim()
    .regex(
      new RegExp(
        String.raw`^(?:${pattern}|${UNIPROT_NAME}|>?(?:sp|tr)\|${pattern}\|[A-Za-z0-9_]+(?:[ \t].*)?)$`,
      ),
      { error },
    )
    .transform((value) => {
      const [, headerAccession] = value.split('|', 2);
      if (!headerAccession && value.includes('_')) return { entryName: value.toUpperCase() };
      const accession = (headerAccession ?? value).toUpperCase();
      const notice =
        headerAccession === undefined
          ? undefined
          : `Extracted ${accession} from the UniProt FASTA header.`;
      return { accession, notice };
    });
}

/** Canonical UniProt accessions exclude isoform suffixes, including inside headers. */
export const ProteinAccessionSchema = proteinAccessionInput(
  UNIPROT_CANONICAL,
  'Canonical UniProt accession such as P04637 or entry name such as P53_HUMAN required. Use interpro_get_protein_domains for an isoform such as P04637-2.',
).describe('Canonical UniProt accession or entry name, without an isoform suffix.');

/**
 * A canonical UniProt accession, or an isoform of one: the canonical accession, a hyphen, and a
 * positive isoform number without a leading zero. The bound applies to the accession token.
 */
export const ProteinOrIsoformAccessionSchema = proteinAccessionInput(
  `(?=[A-Za-z0-9-]{1,100}(?![A-Za-z0-9-]))${UNIPROT_CANONICAL}(?:-[1-9][0-9]*)?`,
  'Expected a UniProt accession such as P04637, or an isoform such as P04637-2. A UniProt entry name such as P53_HUMAN also works.',
).describe(
  'UniProt entry name such as P53_HUMAN, or canonical or isoform accession such as P04637 or P04637-2, alone or in a single UniProt FASTA header such as >sp|P04637-2|P53_HUMAN.',
);
/** GO annotation returned by InterPro. */
export const GoTermSchema = z
  .object({
    identifier: z.string().describe('GO identifier.'),
    name: z.string().describe('GO term name.'),
    category: z
      .object({
        code: z.string().describe('GO category code.'),
        name: z.string().describe('GO category name.'),
      })
      .catchall(JsonValueSchema)
      .describe('GO category.'),
  })
  .catchall(JsonValueSchema)
  .describe('GO annotation.');
/** Sparse list metadata; only routing fields are required. */
export const EntrySummarySchema = z
  .object({
    accession: z.string().describe('Entry accession.'),
    source_database: z.string().describe('Upstream source database.'),
    name: z.string().nullable().optional().describe('Entry name when supplied.'),
    type: z.string().nullable().optional().describe('Entry type when supplied.'),
    integrated: z.string().nullable().optional().describe('Integrated InterPro accession.'),
    member_databases: z
      .record(z.string(), z.record(z.string(), z.string()))
      .nullable()
      .optional()
      .describe('Member signatures grouped by database.'),
    go_terms: z.array(GoTermSchema).nullable().optional().describe('GO annotations when supplied.'),
  })
  .catchall(JsonValueSchema);
/** Detail metadata differs from summary metadata: names are objects. */
export const EntryMetadataSchema = z
  .object({
    accession: z.string().describe('Entry accession.'),
    source_database: z.string().describe('Upstream database.'),
    name: z
      .object({
        name: z.string().nullable().optional().describe('Full name.'),
        short: z.string().nullable().optional().describe('Short name.'),
      })
      .catchall(JsonValueSchema)
      .nullable()
      .optional()
      .describe('Detail name object.'),
  })
  .catchall(JsonValueSchema);
/** Detail-only output adds readable text without changing upstream description fields. */
export const EntryDetailMetadataSchema = EntryMetadataSchema.extend({
  is_llm: z
    .boolean()
    .nullish()
    .describe(
      'InterPro AI-generation flag for the entry, independent of description fragment flags.',
    ),
  is_reviewed_llm: z
    .boolean()
    .nullish()
    .describe('Curator review status of an AI-generated entry. Missing or null means unknown.'),
  descriptionText: z
    .string()
    .optional()
    .describe(
      'Readable text decoded from source HTML fragments, absent without textual content. Check description[].llm and checked for each fragment, independently of is_llm and is_reviewed_llm on the entry.',
    ),
});
/** Complete location fragments retain discontinuity and arbitrary annotations. */
export const LocationSchema = z
  .object({
    fragments: z
      .array(
        z
          .object({
            start: z.number().int().positive().describe('Inclusive 1-based start residue.'),
            end: z.number().int().positive().describe('Inclusive 1-based end residue.'),
            'dc-status': z.string().optional().describe('Discontinuity status.'),
          })
          .catchall(JsonValueSchema)
          .refine((fragment) => fragment.start <= fragment.end, 'Fragment start exceeds end.')
          .describe('Complete continuous or discontinuous sequence fragment.'),
      )
      .min(1)
      .describe('Nonempty sequence fragments.'),
    representative: z.boolean().nullable().optional().describe('Representative match flag.'),
    model: z.string().nullable().optional().describe('Source model.'),
    score: z.number().nullable().optional().describe('Upstream match score.'),
  })
  .catchall(JsonValueSchema)
  .describe('Complete upstream match location.');
/** Protein metadata preserves omitted annotations and additional source fields. */
export const ProteinMetadataSchema = z
  .object({
    accession: z.string().describe('Protein accession.'),
    length: z.number().int().positive().describe('Sequence length in residues.'),
    sequence: z.string().optional().describe('Amino-acid sequence, one letter per residue.'),
    source_database: z.string().describe('Protein source database.'),
    name: z.string().nullable().optional().describe('Protein name.'),
    gene: z.string().nullable().optional().describe('Gene name.'),
    source_organism: z
      .object({
        taxId: z
          .union([
            z.string().describe('Taxonomy identifier as supplied text.'),
            z.number().int().describe('Taxonomy identifier as supplied integer.'),
          ])
          .describe('Taxonomy identifier.'),
        scientificName: z.string().describe('Scientific organism name.'),
        fullName: z.string().nullable().optional().describe('Full organism name.'),
      })
      .catchall(JsonValueSchema)
      .optional()
      .describe('Source organism.'),
    proteome: z
      .string()
      .nullable()
      .optional()
      .describe(
        'UniProt proteome accession, such as UP000000625; pass it as interpro_find_proteins_by_domain proteomeId with taxonId set to source_organism.taxId or an ancestor, such as 1 for all organisms. Null when the protein belongs to no proteome.',
      ),
  })
  .catchall(JsonValueSchema);
/** Protein match rows retain complete nested source records. */
export const MatchSchema = z
  .object({
    metadata: EntrySummarySchema.describe('Entry metadata.'),
    proteins: z
      .array(
        z
          .object({
            accession: z.string().describe('Matched protein accession.'),
            entry_protein_locations: z
              .array(LocationSchema)
              .min(1)
              .describe('Complete match locations.'),
          })
          .catchall(JsonValueSchema)
          .describe('Complete protein match object.'),
      )
      .min(1)
      .describe('Protein match objects.'),
  })
  .catchall(JsonValueSchema);
/** Feature-keyed extra annotations, not a protein detail envelope. */
export const ExtraFeaturesSchema = z.record(
  z.string(),
  z
    .object({
      accession: z.string().describe('Feature accession.'),
      source_database: z.string().describe('Feature source.'),
      locations: z.array(LocationSchema).describe('Feature locations.'),
    })
    .catchall(JsonValueSchema),
);
/** Separate residue-rule annotations retain complete provenance and location records. */
export const ResidueAnnotationsSchema = z.record(
  z.string(),
  z
    .object({
      accession: z.string().describe('Residue rule accession.'),
      source_database: z.string().describe('Rule source database.'),
      locations: z.array(LocationSchema).describe('Complete rule locations and residue fragments.'),
    })
    .catchall(JsonValueSchema),
);
/** One isoform from `/protein/uniprot/<canonical>/?isoforms=<isoform>`, every upstream field kept. */
export const IsoformSchema = z
  .object({
    accession: z.string().describe('Isoform accession.'),
    protein_acc: z.string().describe('Canonical accession the isoform belongs to.'),
    length: z.number().int().positive().describe('Isoform length in residues.'),
    sequence: z
      .string()
      .optional()
      .describe(
        'Isoform amino-acid sequence; interpro_get_protein_domains returns it only with includeSequence true.',
      ),
    features: z
      .record(
        z.string(),
        EntrySummarySchema.extend({
          locations: z
            .array(LocationSchema)
            .min(1)
            .describe('Complete match locations on the isoform.'),
        }),
      )
      .describe('Signature matches keyed by signature accession.'),
  })
  .catchall(JsonValueSchema);
/** The isoform record a map's first segment carries: every field but its features. */
export const IsoformMetadataSchema = IsoformSchema.omit({ features: true });
/** The isoform accessions InterPro lists for a canonical protein under `?isoforms`. */
export const IsoformListSchema = z
  .object({
    results: z.array(z.string()).describe('Isoform accessions, in upstream order.'),
    count: z.number().int().nonnegative().describe('Number of isoforms.'),
  })
  .catchall(JsonValueSchema);
/** Standard list envelope; callers select the operation-specific row schema. */
export const listSchema = <T extends z.ZodType>(row: T) =>
  z
    .object({
      count: z.number().int().nonnegative().describe('Total matching records.'),
      next: z.string().nullable().describe('Upstream continuation URL.'),
      previous: z.string().nullable().describe('Upstream previous URL.'),
      results: z.array(row).describe('Current page records.'),
    })
    .catchall(JsonValueSchema);
/** Detail response envelope. */
export const detailSchema = <T extends z.ZodType>(metadata: T) =>
  z.object({ metadata: metadata.describe('Complete detail metadata.') }).catchall(JsonValueSchema);
/** Server-owned page metadata. */
export const PageSchema = z.object({
  total: z.number().int().nonnegative().describe('Upstream total records.'),
  returned: z.number().int().nonnegative().describe('Records returned in this page.'),
  limit: z
    .number()
    .int()
    .positive()
    .describe('Effective page size after clamping to the tool maximum.'),
  hasMore: z.boolean().describe('Whether upstream advertises continuation.'),
  nextCursor: z
    .string()
    .optional()
    .describe('Opaque continuation with unchanged target and filters.'),
});
