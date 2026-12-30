# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.13.2](changelog/0.13.x/0.13.2.md) — 2026-12-29

Drug profiles keep form and route details in shortage searches while finding recalls by ingredient. Searches preserve clause modifiers and group strengths and dosage forms correctly.

## [0.13.1](changelog/0.13.x/0.13.1.md) — 2026-12-28

Keeps a hyphenated word with the rest of its value, finds a stored drug pair inside a longer list, finds more brand recalls in openfda_drug_profile, fails REMS and Purple Book cells that would mislead, and takes sections, fields, and include as one comma-separated string.

## [0.13.0](changelog/0.13.x/0.13.0.md) — 2026-12-28 · ⚠️ Breaking

Adds FDA's Purple Book, REMS programs, AI-enabled device list, and device lookup by barcode or model number to the approval and clearance searches, accepts query as an alias of search, corrects the approval openfda_drug_profile picks, and finds records that list both names when a search joins them with a lowercase 'and'.

## [0.12.3](changelog/0.12.x/0.12.3.md) — 2026-12-25

Field groups keep multi-word values and storesAnd names intact, cross-entry notices skip ignored clauses, drug profiles rank brand-prefix approvals above contains-only matches, and canvas staging preserves partial rows on mid-drain upstream errors.

## [0.12.2](changelog/0.12.x/0.12.2.md) — 2026-12-25

Plus-sign searches keep names whole, suggested queries use the stored letter case, drug profiles stop taking recalls and shortages from a longer brand's drug, and count_values accepts field for count.

## [0.12.1](changelog/0.12.x/0.12.1.md) — 2026-12-21

Searches are read the way they are typed: operators, quotes, dates, and letter case are normalized or explained, and clauses openFDA would drop are rejected. Drug profiles show the newest label and date their sections. Default approval pages leave out review documents and letter text.

## [0.12.0](changelog/0.12.x/0.12.0.md) — 2026-12-20 · ⚠️ Breaking

Omit high-cardinality registration and FEI arrays by default on 510(k) and PMA clearances, auto-rewrite cataloged count and sort forms, fold smart punctuation, treat empty optional inputs as unset, flag partial interval rollups, surface recall products in drug profiles, and expand date-field coverage.

## [0.11.4](changelog/0.11.x/0.11.4.md) — 2026-12-12

Searches distinguish slash-separated terms from dates and regular expressions. Drug profiles flag longer brand names in shortage records and tell you when to shorten a query.

## [0.11.3](changelog/0.11.x/0.11.3.md) — 2026-12-11

Drug profiles find shortages the feed words differently, count intervals fill empty periods with 0, label text renders as code literals, shortage records label linked-label fields, and describe_fields catalogs 36 more device and shortage fields.

## [0.11.2](changelog/0.11.x/0.11.2.md) — 2026-12-06

Adds sortAs field metadata, 30 catalog fields, date-interval rollups on openfda_count_values, sql alias and SELECT-list UNNEST guidance on openfda_dataframe_query, opt-in usage reports, and fixes for label outline counts, NSDE formatting, array-tie SQL, and skip validation.

## [0.11.1](changelog/0.11.x/0.11.1.md) — 2026-11-25

Staged searches drain past openFDA's 25,000-row skip ceiling by search_after and report why a drain stopped in truncated_by. A refused sort fails as not_sortable, a 200 that is not openFDA JSON fails as upstream_error, and next_cursor is withheld on a page whose next link cannot be followed.

## [0.11.0](changelog/0.11.x/0.11.0.md) — 2026-11-22 · ⚠️ Breaking

Five more openFDA datasets: the Orange Book, Complete Response Letters, NSDE, cosmetic adverse events, and device classification. `cursor` pages past the 25,000-record skip ceiling, and staged tables carry every upstream field. Breaking: default drug adverse-event and device recall pages leave their heaviest fields out, returned by `include`.

## [0.10.0](changelog/0.10.x/0.10.0.md) — 2026-11-10 · ⚠️ Breaking

`limit` is now the page size, with per-endpoint defaults and caps in place of a 24,000-byte page cut; six search tools browse newest first; `openfda_drug_profile` picks the drug's own application, label, and shortage. Breaking: `page_omitted` is removed, and `openfda_dataframe_query` refuses an alias or CTE named after a DuckDB system view.

## [0.9.1](changelog/0.9.x/0.9.1.md) — 2026-10-26

Search and drug_profile accuracy fixes: top-level OR on the enforcement endpoints returns the full union, URL-style + separators read as spaces, date-field counts return real dates, and drug_profile keys recalls and approval on the typed ingredient and marks failed sections unknown.

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-10-25

Publishes the openfda-guide agent skill, served over MCP as skill://openfda-guide/SKILL.md, and moves to mcp-ts-core 0.13.18: the HTTP per-request memory leak of 0.13.16 is fixed (0.13.17), query echoes in content[] render as code spans (0.13.18), and DataCanvas runs on DuckDB 2.

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-10-25

DataCanvas staging and SQL are enabled by default for npm and Docker, with framework maintenance.

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-10-12

Adds `fields` projection to the search tools and names the largest fields of any over-budget page, normalizes `sort` directions, escapes Markdown in `content[]`, stages every enforcement field, and corrects field notes, the drug_profile adverse-event total, and masked animal-event brands.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-10-03

Adds openfda_dataframe_drop, opt-in through OPENFDA_DATAFRAME_DROP_ENABLED, and moves to mcp-ts-core 0.13.11: error responses now end with a request ID and no longer carry stack traces or request context.

## [0.7.9](changelog/0.7.x/0.7.9.md) — 2026-09-22

openfda_get_drug_label renders *_table sections as Markdown tables; openfda_search_recalls renders and stages device/recall by its own field shape

## [0.7.8](changelog/0.7.x/0.7.8.md) — 2026-09-22

openfda_describe_fields records each field's verified count form; count_values and pagination stop misreporting aggregability, truncation, and past-the-end totals

## [0.7.7](changelog/0.7.x/0.7.7.md) — 2026-09-22

Staging search tools declare canvas_not_found and canvas_capacity_exhausted, staged responses point to openfda_dataframe_describe before openfda_dataframe_query, and tests/ is now typechecked

## [0.7.6](changelog/0.7.x/0.7.6.md) — 2026-09-21

openfda_drug_profile takes drug_name/name aliases, canvas_id inputs validate against the minted id shape, and mcp-ts-core bumps to 0.13.6

## [0.7.5](changelog/0.7.x/0.7.5.md) — 2026-09-16 · 🛡️ Security

Adopts mcp-ts-core 0.13.x: the HTTP transport declares itself stateless, shutdown closes the local bulk mirror through a teardown hook, and three inherited framework security fixes land — an SSRF DNS-guard bypass, an unevictable rate-limit key, and a linear-time SQL-comment scan.

## [0.7.4](changelog/0.7.x/0.7.4.md) — 2026-08-25

Adopts @cyanheads/mcp-ts-core 0.12.x and its MCP SDK v2 migration — every tool advertises strict inputs and JSON Schema 2020-12, outputSchema declares the failure envelope, and the HTTP endpoint serves protocol revision 2026-07-28

## [0.7.3](changelog/0.7.x/0.7.3.md) — 2026-08-07

The eight multi-row search tools bound their inline page to a 24,000-byte budget and disclose any records withheld (#39); openfda_get_drug_label's overflow re-call example is now measured to fit that same budget, and an over-budget sections selection discloses its size instead of returning oversized (#41)

## [0.7.2](changelog/0.7.x/0.7.2.md) — 2026-08-07

Rejects locally-detectable malformed search/sort before the upstream request on every search-bearing tool (#38, #43); openfda_count_values names the .exact correction in both directions (#40); openfda_drug_profile escapes its composed queries instead of stripping quotes (#42); @cyanheads/mcp-ts-core ^0.11.0 → ^0.11.1

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-07-27

Narrows the local mirror's non-unique-key eligibility gate to a single-record match, fixing an order divergence between mirrored and live recall/NDC/label lookups (#37)

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-07-27

Adds an opt-in local SQLite mirror of four openFDA drug datasets (label, NDC, enforcement, drugsfda) that answers exact-key lookups without spending API budget, with automatic live fallback (#4); fixes a tree-generator bug that let gitignored directories leak into docs/tree.md

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-07-26 · ⚠️ Breaking

openfda_get_drug_label outlines label sections on size overflow (#11), fixes an unreachable pagination_limit_reached contract (#27), content[]/structuredContent field-parity gaps across the search tools (#24), and points truncated canvas staging at openfda_count_values for whole-population aggregates (#36)

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-07-26 · ⚠️ Breaking

DataCanvas staging becomes opt-in and size-bounded (#30), fixes an empty-preview false-negative (#31), skip disagreeing between staged/unstaged modes (#32), leaked canvas errors (#28), and an undisclosed 10k-row query cap (#29)

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-07-26

Fixes six openFDA classification and input-validation bugs (#22, #25, #26, #33, #34, #35) and adopts mcp-ts-core ^0.11.0 with a Socket security scanner and .mcpb native-binding stripping

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-07-11

Removes content-output truncation across recalls, adverse events, device clearances, drug approvals, drug shortages, and NDC lookup so text output matches the full structuredContent data

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-07-11

Corrects sponsor_name and sort-field examples, classifies unmapped-sort 500s as non-retryable query errors, and adopts mcp-ts-core ^0.10.14 template hardening (supply-chain release-age guard, pinned Docker base image, SECURITY.md)

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-07-03

openfda_describe_fields reaches 20-endpoint parity with openfda_count_values (5 new count-only endpoints), and openfda_drug_profile now surfaces Rx boxed-warning safety text instead of null

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-07-03 · 🛡️ Security

Reclassifies openFDA 5xx query errors as non-retryable, types the disabled-DataCanvas error, fixes canvas-spill preview limit/skip, adopts fetchWithTimeout, and clears 8 security advisories via bundled dependency bumps

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-06-20

@cyanheads/mcp-ts-core ^0.10.6 → ^0.10.9; new check-dependency-specifiers devcheck step + plugin-manifest packaging checks; fresh-scaffold devcheck guards; re-synced framework scripts and skills

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-06-12

@cyanheads/mcp-ts-core ^0.9.21 → ^0.10.6; truncation disclosure on count_values and get_drug_label; DataCanvas system-catalog lockout; explicit server identity; bundle agent-doc strip

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-06-08

DataCanvas spillover for tabular search results — opt-in DuckDB SQL surface across all multi-row search tools

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-06-08 · ⚠️ Breaking

Breaking: openfda_count renamed to openfda_count_values; openfda_drug_profile surfaces meta.fanOutKey for identifier reconciliation

## [0.1.20](changelog/0.1.x/0.1.20.md) — 2026-06-05

New composite tool openfda_drug_profile: single-call consolidated FDA drug profile resolving identity once and fanning out across label, adverse events, recalls, approvals, and shortage

## [0.1.19](changelog/0.1.x/0.1.19.md) — 2026-06-04

Two new tools: openfda_search_drug_shortages (drug/shortages endpoint) and openfda_describe_fields (field path discovery); reactive field hints on empty results across all 9 search tools

## [0.1.18](changelog/0.1.x/0.1.18.md) — 2026-06-02

@cyanheads/mcp-ts-core ^0.9.16 → ^0.9.21; per-request log context, secret-stripping, retryable flag; skills sync; release:github script

## [0.1.17](changelog/0.1.x/0.1.17.md) — 2026-05-30

Animal/veterinary adverse events and tobacco product reports; typed errors[] contracts with recovery hints on all tools; 401/403 mapped to Unauthorized/Forbidden in service layer

## [0.1.16](changelog/0.1.x/0.1.16.md) — 2026-05-30

Enrichment adoption across all 7 tools — query echoes, result totals, and empty-result guidance now surface in a typed enrichment block reaching both structuredContent and content[]

## [0.1.15](changelog/0.1.x/0.1.15.md) — 2026-05-28

@cyanheads/mcp-ts-core ^0.9.6 → ^0.9.13: HTTP body cap, session-init gate, quieter client-error logging, landing page keywords; placeholder preprocess for API key; manifest default

## [0.1.14](changelog/0.1.x/0.1.14.md) — 2026-05-23

Upgrade @cyanheads/mcp-ts-core ^0.9.1 → ^0.9.6; add zod ^4.4.3 runtime dep; add publish-mcp script; scaffold manifest.json + .mcpbignore for MCPB bundle support; add install badges to README.

## [0.1.13](changelog/0.1.x/0.1.13.md) — 2026-05-16

Upgrade @cyanheads/mcp-ts-core ^0.8.19 → ^0.9.1; adopt the new createApp({ instructions }) field to forward server-level orientation to the model on initialize; raise changelog summary cap 250 → 350 chars; fix bun outdated parser in devcheck.

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-05-08

Disambiguate empty-result responses (no-match vs paginated-past-end); cache last_updated per endpoint for 404 fallback; richer field rendering and tool-description polish across the surface.

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-05-08

Upgrade mcp-ts-core ^0.7.0 → ^0.8.19 — adopt typed error contract in search-recalls; bump engines to Node ≥24 / Bun ≥1.3.

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-04-24

Upgrade mcp-ts-core 0.5.3 → 0.7.0 — HTML landing page, Server Card, directory-based changelog, locale-aware format-parity linter.

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-04-20

Upgrade mcp-ts-core ^0.2.12 → ^0.5.3; rework all 7 format() functions for the new format-parity lint rule; adopt parseEnvConfig.

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-04-04

Shared format-utils module (truncate, humanizeField, formatRemainingFields); all tool format() functions now render every API response field instead of hardcoded subsets.

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-04-04

Add public hosted server notice in README (https://openfda.caseyjhand.com/mcp); bump TypeScript dev dep ^5.9.3 → ^6.0.2.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-04-03

Refined package and server descriptions — name plus transport context (STDIO or Streamable HTTP) across package.json, server.json, README.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-04-03

Drop redundant .optional() on fields with .default() across all 7 tool definitions.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-04-03

README expansion (bunx/npx/Docker examples, full env-var table); package.json metadata polish; simplified server.json.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-04-03

Repo polish — Apache-2.0 LICENSE, bunfig.toml, docs/tree.md, OCI Dockerfile labels, bun engine pin, README rewrite.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-04-03

Boxed warning rendering in drug labels; richer product detail in drug approvals; decision_description in device clearances.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-04-03

Drop URL-encoded operators from descriptions; better empty-result messages; trade/generic names in PMA headings.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-04-03

Initial release: 7-tool surface for openFDA — adverse events, drug labels, drug approvals, NDC lookup, device clearances, recalls, count aggregation.
