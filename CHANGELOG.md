# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-12-28 · ⚠️ Breaking

Search InterPro descriptions by keyword and filter domain maps by database or entry type. Chain sequences now require an explicit request.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-12-19

Search an entry’s taxonomy by organism name or list taxa by rank. Empty first pages now distinguish missing accessions from valid searches with no matches and flag unfinished checks.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-12-10 · ⚠️ Breaking

Walk an entry’s taxonomy and trace annotations to source database releases.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-11-21

Discover domain architectures from domain combinations and filter PDB structures by experimental method, resolution, or organism.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-11-15 · ⚠️ Breaking

Adds interpro_find_structures to list PDB structures for a protein or entry, maps UniProt isoforms, and pages large results by a caller limit instead of a byte budget. Breaking: interpro_get_protein_domains omits protein.sequence unless includeSequence is true.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-28

Adds PDB structure domain maps, raw-sequence scanning through precalculated matches or InterProScan jobs, and a proteome filter for protein discovery.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-10-24

Selectable entry metadata, residue-rule annotations, and Pfam architecture discovery.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-10-24

GO-aware entry search, readable descriptions, and fragment-aware protein discovery.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-10-21

First public release: six read-only tools for InterPro entries, protein domain maps, and clans over the keyless EMBL-EBI InterPro API, with 100 KB response budgets that continue by whole record, on STDIO or Streamable HTTP.
