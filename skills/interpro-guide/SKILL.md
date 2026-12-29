---
name: interpro-guide
description: Identifier chains, gates, and numbering conventions for the interpro_* tools - domain maps for UniProt proteins, PDB chains, and raw sequences; member signatures versus InterPro entries; Pfam, CDD, and PIRSF clans; GO terms; entry-filtered taxonomy; same-architecture protein discovery. Use when asked which domains a protein, structure chain, or sequence carries, when converting chain, author, and UniProt residue numbers, or when an interpro_* result feeds the next call.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.4"
---

## Scope

InterPro signature annotation, keyless: which InterPro entries and member-database signatures (Pfam, CDD, SMART, PANTHER, CATH-Gene3D, SUPERFAMILY, PROSITE, PRINTS, and others) match a UniProt protein, a PDB chain, or a raw sequence; entry metadata, filtered taxonomy, and GO terms; Pfam, CDD, and PIRSF clans; and the UniProt proteins that carry a signature.

A UniProt entry name such as `P53_HUMAN` works directly on protein maps and structure lists. A gene symbol such as `TP53` or a free-text protein name needs a UniProt lookup first. Use other sources for similarity search, structure coordinates and curated protein function.

## Identifiers

| Identifier | Shape | Where it comes from | Where it goes |
|:--|:--|:--|:--|
| InterPro entry | `IPR011615` | `interpro_search_entries`; a member signature's `integrated` | `interpro_get_entry`, `interpro_find_proteins_by_domain`, `interpro_find_structures` |
| Member signature | `PF00870`, `cd08367`, `G3DSA:2.60.40.720` | map matches; an InterPro entry's `member_databases`; scan `signature.accession` | `interpro_get_entry`, `interpro_find_proteins_by_domain`, `interpro_find_structures` |
| Clan | `CL0073` (Pfam, four digits), `cl21453` (CDD, five digits), `PIRSF…` | `set_info.accession` on a Pfam, CDD, or PIRSF signature | `interpro_get_clan` |
| GO term | `GO:0000976` | `go_terms` on an InterPro entry or `go_ids` on a keyword hit | `interpro_search_entries` GO filter |
| Architecture | 40 hex characters | `extra_fields.ida_id` from a protein discovery row, `ida_id` from `interpro_find_architectures` or `protein.ida_accession`, first segment of `interpro_get_protein_domains` | `interpro_find_proteins_by_domain` |
| Proteome and taxon | `UP000005640`, `9606` | `protein.proteome` and `protein.source_organism.taxId`, same first segment | `interpro_find_proteins_by_domain`, as a pair |
| Taxonomy node | `6072` | `matches[].taxId`, `taxa[].taxId` or `children[].taxId` from `interpro_get_entry_taxonomy` | `interpro_get_entry_taxonomy` or `interpro_find_proteins_by_domain` as `taxonId` |
| PDB ID | `1tsr` | `metadata.accession` of a row from `interpro_find_structures` | `interpro_get_structure_domains` as `pdbId` |
| PDB chain | `A`, case-sensitive | `structure.chains`, first segment of `interpro_get_structure_domains`; `chain` on a record from `interpro_find_structures` | `interpro_get_structure_domains`, one chain |
| Isoform | `P04637-2` | `isoforms`, first segment of `interpro_get_protein_domains` for a canonical protein | `interpro_get_protein_domains` as `accession` |
| Chain's UniProt protein | `p04637`, lowercase | `record.protein` in structure records; null when unmapped | `interpro_get_protein_domains`, any case |
| Scan job | `iprscan6-R…` | `interpro_scan_sequence` when no precalculated result exists | `interpro_get_scan_result`, for seven days |

Continuation segments omit the first segment's `protein` or `structure` metadata, so take these identifiers from the call without a cursor.

## Gates

- **Search names as a phrase.** InterPro matches the supplied substring against the full name, short name, or accession, including punctuation. A literal match wins, including a prime in `3′ End`. After a miss, check the applied `query.query` for a change of spelling (for example, `P–loop` → `P-loop`). If a notice reports an unfinished spelling or accession check, retry later before changing filters. If a multi-word phrase misses, try one distinctive word.
- **Search descriptions by keyword.** For a concept such as `Alzheimer`, use `keywords` instead of `query`. EBI Search requires all words, in any order, and can match cross-references. Punctuation splits words and Boolean operators count as words. Use only database and type filters. Read the hit with `interpro_get_entry` before drawing conclusions about integration or which field matched.
- **Check who reviewed the text.** An entry's AI review flag can differ from an individual description's. Read `is_reviewed_llm` for an AI-generated entry and each flagged description's `checked` value for that fragment. An absent review flag leaves review unknown.
- **Clans hang off member signatures.** An InterPro entry's `set_info` is null even when its Pfam member sits in a clan (IPR011615: null; its member PF00870: CL0073). From an InterPro entry, read `member_databases`, then the Pfam, CDD, or PIRSF member's `set_info`. `set_info` is core metadata, kept even when `sections` is empty.
- **Follow integration for GO annotations.** A member signature can lack `go_terms` (PF00870 has none; IPR011615 carries GO:0000976). Follow the member's `integrated` to its InterPro entry first. `integrated: null` marks an unintegrated signature: there is no integrating entry to follow. PANTHER subfamilies can carry their own GO terms.
- **Pass the proteome with its taxon.** Take `protein.proteome` and `protein.source_organism.taxId` from the same map and pass both. PF00870 in mouse proteome UP000000589 returns 0 proteins under the default taxon and 3 with taxon 10090.
- **Discovery defaults to reviewed human proteins.** To search every organism, pass `taxonId` `1`, the taxonomy root; add `reviewedOnly: false` to include unreviewed proteins. A proteome still needs a `taxonId` that is its organism or an ancestor, and `1` is an ancestor of all.
- **Interpreting empty protein discovery.** An empty first page checks the entry, non-root taxon and any supplied proteome. A verified empty intersection suggests ways to broaden only the active selections, such as changing the human or reviewed defaults or dropping a proteome filter. An empty continuation reports only that page. An HTTP 204 continuation leaves the total unknown. Follow `page.nextCursor` while `page.hasMore` is true. For a PANTHER subfamily, use the parent family in the missing-entry error with `interpro_get_entry` and `linkedRecords: "subfamilies"`.
- **Walk the entry’s filtered tree.** Call `interpro_get_entry_taxonomy` with an entry or member accession and `taxonId: "1"`, then pass a child row's `taxId` to walk deeper. The tree can omit taxa and can include rows with zero matching proteins. `proteomes` counts all proteomes for that taxon. Missing counts are unknown. Filtered counts may differ from protein-list totals. An empty `children` array marks a supplied empty list. If the filtered node is unavailable, the tool verifies the entry and taxon and returns the requested identity with a notice and no counts or children. Unknown selectors fail as `entry_not_found` or `taxon_not_found`.
- **Maps and lists are limit-sized segments.** The protein map (`limit` 20, up to 200), structure map (10, up to 60), `interpro_find_structures` (20, up to 50), scan tools (20, up to 200), and a clan graph (`relationshipLimit` 20, up to 5,000) clamp larger values with a notice. Follow the cursor, or the next offset, until `hasMore` is false before concluding a region, chain, or relationship is absent.
- **Entry overlaps page at 20.** An `overlaps_with` array of more than 20 records returns its first 20 with `overlapsPage`; continue with `overlapOffset` (and `overlapLimit` up to 10,000 for larger pages) before counting overlaps.
- **Follow the records behind a counter.** Use `{"accession":"IPR011615","sections":[],"linkedRecords":"pathways"}` to keep the page small. Use the member’s `integrated` accession for pathways and interactions. For PANTHER subfamilies use the family accession, such as `PTHR11447`. Continue from `linked.nextOffset` as `linkedOffset`. Count from the list's total because the counter can differ.
- **Isoforms map from the isoform accession.** `interpro_get_protein_domains` takes `P04637-2`, but extra features and residue annotations are canonical-only, so an isoform with either flag fails. `protein.sequence` is omitted unless `includeSequence: true`; `protein.length` always gives the count.
- **Paste a UniProt FASTA header as an accession.** The protein map and the protein target of `interpro_find_structures` accept one `sp|ACC|NAME` or `tr|ACC|NAME` line with an optional leading `>` and an optional description separated by a space or tab. Use letters, digits, or underscores in the name and leave out sequence lines. The notice gives the extracted accession. Plain and header forms share cursors for the same normalized accession and selection. Structure discovery requires a canonical accession even in a header.
- **A capped structure match can hide chains.** Before saying a chain lacks a match that has `chainRecordLimitReached`, map that chain alone (1ryp has 28 protein chains; IPR001353 and G3DSA:3.60.20.10 list 20 each).
- **Mapped chains with no structure annotations.** An unfiltered empty structure match list can still have chain-to-UniProt mappings. Follow the mapped accession with `interpro_get_protein_domains` and use `structure_protein_locations` to relate the coordinates. A completed structure match list describes InterPro’s available annotations.
- **Restrict a map to one source.** `sourceDatabase: "pfam"` and `entryType: "domain"` select Pfam domains on protein and structure maps. Keep both filters when paging. Remove them to see other signatures or recover mappings. They leave requested extra features and residue annotations alone. Set `includeSequence: true` on entry structure lists and structure maps when you need chain sequences.
- **A missing match is not missing function.** No signature hit means no model matched, not that the protein lacks the activity or fold.
- **Continue precalculated scans by cursor alone.** `interpro_scan_sequence` with only the `cursor` resumes the matches without resending the sequence.
- **Read a scan job by its jobId.** `interpro_scan_sequence` hands back an existing job only while that job is pending and this server process is tracking it. Once the finished result has been read, or after a server restart, calling it again with the same sequence submits a new job. After the first call, poll and page only through `interpro_get_scan_result`. Each poll waits well under a minute, so expect several over a run, and give the user the jobId when the work may outlast the session.
- **The precalculated lookup is an exact-sequence match.** It keys on the MD5 of the residues, so one substitution misses, and a designed or mutated sequence nearly always needs a job. A server that cannot submit jobs answers `scan_not_configured`: tell the user only sequences already in UniParc can be scanned there, and don't retry.
- **Prefer the accession when one exists.** For a sequence that is a UniProt protein, `interpro_get_protein_domains` returns what a scan lacks: protein metadata with `ida_accession`, `proteome`, and GO terms, plus optional residue rules.

## Workflows

### Reading residue numbers

Structure records carry three numberings for each match. Never assume two of them agree:

| Field | Numbering |
|:--|:--|
| `entry_structure_locations` `start`/`end` | chain: position in the chain's own sequence, starting at 1 |
| `entry_structure_locations` `auth_start`/`auth_end` | author: residue numbers as deposited |
| `entry_protein_locations` | UniProt |

- On 1tsr chain B, PF00870 is chain 7–195, author 100–288, UniProt 100–288. On 1hho chain A, PF00042 is chain and author 26–136 but UniProt 27–137.
- `entry_protein_locations` is the signature's match on the whole UniProt protein, not clipped to what the chain covers. On 1tsr chain B, family IPR002117 spans UniProt 3–369 while the chain covers UniProt 94–312, and PRINTS PR00386 lists a sixth motif (326–350) that is not on the chain. To say what lies on the chain, read `entry_structure_locations`. To convert between chain and UniProt numbering, use `structure_protein_locations`.
- `auth_start`/`auth_end` can be null on some matches and not others (4 of 12 matches on 1tsr chain B). For those, no author numbering is available here: report chain or UniProt numbers labelled as such, never as author numbers.
- A match can have several locations (PRINTS motifs, repeats), and a location can have several fragments. A residue is covered only when it falls inside a fragment, not merely between a match's first start and last end.

### Counting and naming domains

- One region shows up once per database. On P04637 the DNA-binding domain is IPR011615, PF00870, and cd08367, and the map holds 22 match rows across 9 InterPro entries. Count InterPro entries, grouping members by `integrated`, and list unintegrated signatures separately.
- Report each match by its entry type. A family such as IPR002117 (P04637 3–369) describes the whole protein, not a domain.
- Scan results are InterProScan records verbatim, so match records are not domains. Calmodulin (P0DP23) returns 23 records, among them three CATH-Gene3D records for G3DSA:1.10.238.10. Records whose `source` is InterPro-N sit beside the member database's own record for the same signature and carry no score and no InterPro entry. PIRSR records are residue-site rules with no InterPro entry. Group by `signature.accession` and `source` before counting, and compare signatures by accession, not by name: library names vary within one result (`PROSITE profiles` and `PROSITE Profiles`), and types are capitalized (`Homologous_superfamily`) where the InterPro API writes them lowercase.

### Finding a taxon for protein discovery

- For a name, call `interpro_get_entry_taxonomy` with `{"accession":"PF00870","query":"danio"}`. Pick the `Danio rerio` row by name and pass its `taxId` (`7955`) as `taxonId` to `interpro_find_proteins_by_domain`. An empty name search can miss a clade that appears in the tree. Try a known ID or walk from the root.
- To compare taxa at one rank, start with `{"accession":"PF00870","taxonId":"1","rank":"phylum"}`. Follow `page.nextCursor` with the same selection. InterPro can skip ranks or omit a clade from the ranked tree. If the anchor is missing, drop `rank` to visit that node directly. Never add child counts to fill a missing parent count.
- To group protein hits, use the `extra_fields.ida_id` values InterPro supplies. Pass a shared ID back as `architectureId` with the same domain and filters. A shared Pfam grouping alone cannot establish equivalent function. To compare compositions directly, request `includeArchitecture: true`. In `extra_fields.ida`, each hyphen starts another Pfam domain and a colon links a domain to its InterPro entry. Keep repeated domains.

### Chains worth knowing

- **Which structures contain a protein or entry.** Call `interpro_find_structures` with exactly one of `proteinAccession` or `entryAccession`; filter by `experimentType` or `maxResolution`, and on entry targets by `taxonId`. A resolution bound excludes structures without a numeric resolution. Rows come in PDB ID order with experiment type and resolution (null for NMR and some EM). Pass a row's `metadata.accession` and a record's `chain` to `interpro_get_structure_domains`. InterPro nests at most 20 chain records per row (`chainRecordLimitReached`), so a capped row can omit chains: read the structure with `interpro_get_structure_domains`.
- **A structure chain in author numbering.** Call `interpro_get_structure_domains` with the PDB ID and the chain exactly as `structure.chains` spells it. Nucleic-acid chains are not listed. For residue rules or the architecture, follow `record.protein` to `interpro_get_protein_domains`.
- **From domains to proteins.** Pass Pfam or integrated InterPro accessions to `interpro_find_architectures`. Use `ordered` when domain order matters and `exact` for the full ordered composition. On an empty first page the tool checks required and excluded accessions. If the queue is busy or time runs out, verify the listed accessions and integrations with `interpro_get_entry`. If a required InterPro entry integrates no Pfam signature, look at its members with `interpro_get_entry`. `page.totalRelation: "gte"` means at least 10,000 architectures matched. Use the cursor to continue beyond that count when `page.hasMore` is true. Take a row’s `ida_id` into `interpro_find_proteins_by_domain` as `architectureId`, with a member domain as `accession`. Its default human and reviewed filters narrow the architecture’s all-organism protein count.
- **Same architecture in the protein's proteome.** The first `interpro_get_protein_domains` segment gives `ida_accession`, `proteome`, and `source_organism.taxId`. Then call `interpro_find_proteins_by_domain` with any Pfam signature of that architecture plus all three. The query protein comes back too, so drop it when asked for others. For P04637 (PF00870, UP000005640, taxon 9606) the reviewed result is P04637 alone.
- **What else is in a clan.** `interpro_get_entry` on the Pfam signature, then `interpro_get_clan` with its `set_info.accession`. Members are signatures of that database, each with its own `integrated` InterPro entry (CL0073 has 17 Pfam members). Set `includeCounters: true` for the listing's per-member `extra_fields.counters` when supplied. Member pages default to five and cap at five with counters, versus 20 and 100 otherwise. If the counter page times out at one member, restart without counters or cursor. Keep the selection on member and relationship continuations. Listing counts can differ from entry-detail counts.
- **Record source release versions.** The `release` topic of `interpro_list_reference` includes `release.sources` when the API root confirms the selected InterPro release. Use the source slug to read its supplied version and release date. If source versions are unavailable, retain the reported InterPro release and counts and treat the source versions as unknown.
- **GO, both directions.** For an entry's GO terms, call `interpro_get_entry` on the InterPro entry with the `go_terms` section. For the entries carrying a term, call `interpro_search_entries` in the InterPro database, then read `member_databases` for the signatures.
