# openfda-mcp-server: design

This server gives language-model agents read-only access to the [openFDA API](https://open.fda.gov/apis/) and to a few [datasets FDA publishes as files](#decisions-datasets-read-from-fda-files). This file holds what the code cannot show: what each tool is for, how openFDA behaves where the code depends on it, and the decisions in force with their reasons.

Parameters, output fields, and error texts are in the tool definitions (`src/mcp-server/tools/definitions/`). Environment variables are in the README's [Configuration](../README.md#configuration) section. Calling advice for agents is in `skills/openfda-guide/SKILL.md`.

A measured figure carries its date. The datasets grow, so a later reading will differ.

- [Purpose and tools](#purpose-and-tools)
- [How openFDA behaves](#how-openfda-behaves)
- Decisions: [search](#decisions-search) · [paging and size](#decisions-paging-and-size) · [drug profile](#decisions-drug-profile) · [counts and the field catalog](#decisions-counts-and-the-field-catalog) · [labels](#decisions-labels) · [other search tools](#decisions-other-search-tools) · [FDA files](#decisions-datasets-read-from-fda-files) · [rendering](#decisions-rendering) · [staging](#decisions-datacanvas-staging) · [mirror](#decisions-local-bulk-mirror) · [errors](#decisions-errors)
- [References](#references)

---

## Purpose and tools

### Who calls it and for what

The callers are agents answering questions about FDA-regulated products: whether a drug or device is approved or cleared, what a label says, which adverse events and recalls are on record, whether a drug is in shortage, which product an NDC names. Two rules follow from that and hold everywhere:

- **A zero reads as a safety finding.** openFDA often answers a misread query with HTTP 200 and the wrong records, or with none. The server says what it searched, how openFDA read the query, and what it left out.
- **`content[]` and `structuredContent` carry the same data.** Clients forward one or the other to the model, so neither is cut alone.

The 24 endpoints share one query interface (`search`, `count`, `sort`, `limit`, `skip`), so one service, `src/services/openfda/openfda-service.ts`, sends every openFDA request. Each tool adds its defaults, its guards, and its rendering.

### Tool map

| Tool | What it is for | openFDA endpoints |
|:-----|:---------------|:------------------|
| `openfda_drug_profile` | One drug name to its identity, label highlights, adverse-event summary, recalls, approval, and shortage in one call | `drug/label`, `drug/ndc`, `drug/drugsfda`, `drug/event`, `drug/enforcement`, `drug/shortages` |
| `openfda_search_adverse_events` | Adverse event reports for drugs, food, devices, and cosmetics | `drug/event`, `food/event`, `device/event`, `cosmetic/event` |
| `openfda_search_recalls` | Enforcement reports for drugs, food, and devices, and the device recall database with root causes | `drug/enforcement`, `food/enforcement`, `device/enforcement`, `device/recall` |
| `openfda_count_values` | Top values, distributions, and trends over a whole match, on any endpoint | all 24 |
| `openfda_get_drug_label` | Label text by section | `drug/label` |
| `openfda_search_drug_approvals` | Drugs@FDA applications, Orange Book patents and exclusivities, Complete Response Letters, Purple Book biologics and their biosimilars, REMS programs | `drug/drugsfda`, `drug/orangebook`, `transparency/crl`; the last two are FDA files, `drug/purplebook` and `drug/rems` |
| `openfda_search_device_clearances` | 510(k) clearances, PMA approvals, the product-code classification registry, FDA's list of AI-enabled devices, and any device by its barcode or model number | `device/510k`, `device/pma`, `device/classification`, `device/udi`; the list is an FDA file, `device/ai-enabled` |
| `openfda_lookup_ndc` | Currently listed drug products, or any package by its 11-digit NDC, ended ones included | `drug/ndc`, `other/nsde` |
| `openfda_search_animal_events` | Adverse event reports for veterinary products | `animalandveterinary/event` |
| `openfda_search_drug_shortages` | Shortage status, reason, and timeline per presentation | `drug/shortages` |
| `openfda_search_tobacco_reports` | Problem reports on tobacco products and e-cigarettes | `tobacco/problem` |
| `openfda_describe_fields` | The searchable fields of an endpoint or FDA file, and the form in which each counts, sorts, and matches | none, reads the catalog |
| `openfda_dataframe_describe` | Tables and columns on a DataCanvas | none |
| `openfda_dataframe_query` | Read-only SQL over staged tables | none |
| `openfda_dataframe_drop` | Delete one staged table; off unless the operator enables it | none |

### Endpoints that only count

Three endpoints are reachable through `openfda_count_values` and have no search tool. Give one a search tool when a use for its individual records appears. openFDA serves a few endpoints that no tool reaches, such as `other/historicaldocument` (2026-12-25).

| Endpoint | Why no search tool |
|:---------|:-------------------|
| `device/registrationlisting` | Useful mostly for facility lookups; 510(k), PMA, and recall records answer more questions |
| `device/covid19serology` | Narrow domain |
| `other/substance` | Reference data; a count answers which substances exist |

### Rules for the whole surface

- **Each rule a description states is written once, and shared text stays short.** A client loads the whole tool catalog before its first call, so a rule repeated on ten tools is paid for ten times and drifts. Shared builders hold the text (`sortDescription`, `fieldsDescription`, `SKIP_DESCRIPTION`, `SEARCH_SYNTAX_NOTE`, `stageInput`, `canvasIdInput`). A description repeated on two or more tools stays within 300 bytes and a shared clause within 120, and `tests/mcp-server/tools/definitions/wire-contract.test.ts` enforces both along with a ceiling on the total.
- **A description keeps only what prevents a silent wrong answer.** A rule the server enforces by rejecting or normalizing the input is left out, since the enforcement tells the caller.
- **Common wrong parameter names are accepted and never advertised.** `query`, `_query`, and `_search` read as `search` on every tool that takes one, `ndc` as `search` on `openfda_lookup_ndc`, `drug_name` and `name` as `drug`, `field` as `count`, and `sql` as `query` on `openfda_dataframe_query` (`inputAliases`). An alias sent beside its parameter is rejected, except that `search` wins over `_query` and `_search`. Those two are listed because the framework drops an undeclared `_` name, which would answer a filtered question with the whole dataset.
- **An empty string on an optional input counts as omitted.** Form-based clients send `""` for an unset field. The framework reads it that way, and `src/index.ts` passes it `OPENFDA_BLANK_AS_UNSET`, so `false` rejects `""`. A whitespace-only string is always rejected. `search` alone has a wrapper of its own (`blankSearchAsUnset`), because a blank one gets a notice. The `openfda.input.blank_as_unset` metric therefore counts `search` only, once per parse, so a call the framework repairs adds more than one; `mcp.input.coerced` counts the calls that needed a blank removed elsewhere.

---

## How openFDA behaves

openFDA is a REST API over Elasticsearch. The facts below were read from live responses, and the code relies on them.

### Access, limits, and freshness

- **Rate limits.** 240 requests a minute, and 1,000 a day per IP address without a key or 120,000 a day with one. A key is free and is sent as the `api_key` query parameter. openFDA also takes it as a Basic auth header.
- **Request length.** The path and query together take 8,177 characters, URL-encoded (2026-12-28). A longer request answers HTTP 414.
- **No field selection.** `fields=`, `_source=`, and `_source_includes=` each answer HTTP 400, so a page always arrives whole.
- **Freshness differs per endpoint.** `meta.last_updated` dates each dataset. On 2026-12-25 it read 2026-12-25 for labels, the NDC Directory, and shortages, 2026-12-16 for drug enforcement reports, 2026-10-28 for drug events, and 2026-10-05 for animal events. An endpoint's newest records can be months older than its update date.
- **Drug event reports start in 2004**, apart from 387 of 21,054,159 with an earlier `receivedate` (2026-12-25).
- **Failures can arrive as HTTP 200.** The proxy in front of openFDA can serve an HTML page, or cut a body short, with a success status.

### Query syntax

- **A space means `OR`.** `AND`, `OR`, and `NOT` work only in uppercase. A lowercase one is a word, and a word with no field is searched in every field.
- **`AND` and `OR` have no precedence.** openFDA uses Lucene's classic parser, which reads `a AND b OR c` as `+a +b c`: `c` is ignored, and the total is that of `a AND b` (241 drug recalls either way, 2026-12-25).
- **Each clause is tested against the whole record.** Two `AND`-ed clauses on fields under one array can be met by different entries: `submissions.submission_type:"ORIG" AND submissions.review_priority:"PRIORITY"` matches an application with an `ORIG` submission and a separate `PRIORITY` one. A `NOT` or `_missing_:` clause is met only when no entry holds the value.
- **On the enforcement endpoints an ungrouped `OR` loses records.** `drug/enforcement`, `food/enforcement`, and `device/enforcement` share one index, and openFDA appends its own product-type clause to `search`. A top-level `A OR B` then matches only `B`: food `cheese OR milk` answers 1,688 ungrouped and 3,165 inside parentheses (2026-12-25). On the other endpoints, and for a query with no top-level `OR`, parentheses change nothing.
- **A barcode on `identifiers.id` goes out as `device/udi` stores it** (`search-barcodes.ts`), here and on `openfda_count_values`. The field holds the device number alone and matches it whole, so a scan, a number without its leading zeros, or a lowercase one matches nothing as typed. A bare `(01)…(17)…` is worse: openFDA reads the parentheses as a group and answers with 34,858 unrelated devices (2026-12-28). The step reads the caller's text before anything that parses it, because a scan holds `( ) + / $`. An unpadded or lowercase number also goes out as typed, since about 1,100 records keep a 12- or 13-digit number and nine a lowercase one. `01…` without parentheses needs a check digit that fits. On a number typed whole or after `(01)` the digit settles nothing, and 212 devices are stored under a number whose digit is wrong (`00008315920000`). `(01)` with 12 or 13 digits is padded too: device event reports write it that way over 220,000 times. A number in the parts a box prints (`0 41167 08045 0`) is joined where its digit fits, which an NDC or a phone number seldom does. Text around a number stays as typed.
  - **The scans are the ones [FDA lists per issuing agency](https://www.fda.gov/media/96648/download)**: GS1 with the number anywhere in it, HIBCC (`+…/$$…`), and ICCBBA (`=/…`, and `=)…` on blood bags).
  - **A HIBCC number typed with `+` alone can end in a check character, which is not stored.** The number without it also goes out only where HIBCC's sum gives that character. Dropping the last character of every such number would add another device to the answer: it does for 7 of 1,490 stored ones.
- **openFDA's documentation writes a space as `+`** because it shows the URL form. Sent decoded, a `+` inside a phrase is a literal plus: `reactionmeddrapt.exact:"INJECTION+SITE+PAIN"` matches 0 reports and the spaced phrase 299,526 (2026-10-26). A `+` can be data (`brand_name.exact:"Bausch + Lomb"` on `device/udi`, `device_name.exact:Knee+` on `device/510k`), and a leading `+field:` is Lucene's required operator.
- **An unquoted hyphen splits a term on a text field.** The analyzer reads `recall_number:D-0123-2024` as `D OR 0123 OR 2024`, which matches 18,219 of 18,237 drug recalls where the quoted form matches 1 (2026-12-25). Keyword and date fields are not split.
- **An unquoted slash is refused or splits.** openFDA rejects `nirmatrelvir/ritonavir` and can read `a/b/c` as several terms, since `/` opens a regular expression.
- **Quotes on a text field ask for a phrase**, which can sit inside a longer stored value. The analyzer drops punctuation inside it. `*` is the only wildcard, and it is literal inside quotes.
- **Loose forms change the match with no error.** Single quotes around a value and a comparator split from its value (`> 100`) both leave words that are searched in every field. A lowercase `to` in a range answers HTTP 500.
- **Some characters are refused anywhere in a query**, inside a phrase and after a backslash alike: `!`, `#`, `$`, `;`, `?`, `^`, `|`, `~`, the backtick, every whitespace character but the space, and everything outside printable ASCII. The reply is HTTP 400 `Search not supported`, which echoes the whole query and never names the character. There is no boost or fuzzy operator.
- **Most names are stored without accents, and some keep them.** A plain letter misses the ones that do: `device_name:ProtegeAI` matches 2 on `device/510k` and `device_name:prot*g*ai` 7, `brand_name:Protege` misses the `Protégé` records on `device/udi`, and `products.name_brand:creme` misses `CRÈME` on `food/event` (2026-12-28). Since the accent itself is refused, `*` in its place is the only way to them, and only outside quotes. No accented drug name turned up on the drug endpoints.
- **A clause on a text field with no letter or digit is dropped.** The rest of the query answers without it, so `recalling_firm:"..."` returns every recall. Beside a word it changes nothing: `(Smith & Nephew)` and `(Smith Nephew)` match the same device recalls.
- **A trailing backslash escapes whatever openFDA appends.** On `drug/enforcement`, `recalling_firm:pfizer\` swallows the space before the product-type clause and answers HTTP 200 with 18,856 records, other product types included, where `recalling_firm:pfizer` has 155. Where nothing is appended it is a parser error.

What a delimiter means depends on where it stands, and a backslash escapes the next character in every context:

| Inside | Ends at | Other delimiters |
|:-------|:--------|:-----------------|
| Plain query | | `"` opens a phrase, `[` or `{` a range, `/` a regular expression, `(` a group. An unmatched closing one is refused, and `reason_for_recall:foo[bar` is an unclosed range. |
| Phrase | `"` | Literal: `product_description:"Packaged as a) 4 FL OZ"` matches a real record |
| Range | `]` or `}`, whichever bracket opened it, so `[X TO Y}` closes | Literal: `report_date:[(20200101 TO 20201231]` is answered |
| Regular expression | the next unescaped `/` | Literal: `reason_for_recall:/undeclared)/` is accepted |

### Stored values and letter case

- **A string field is indexed in one of a few ways:** as text, matched word by word in any case; as text with an `.exact` form that matches the whole value; or as a keyword, whose bare path matches only the whole value (a few have an `.exact` form as well). openFDA's published `fields.yaml` does not say which, since its `is_exact: false` fields include both keyword and text fields.
- **A keyword field matches only in the stored letter case.** Any other case returns zero with no hint. Most `.exact` forms behave the same, but some ignore case, such as `patient.reaction.reactionmeddrapt.exact`, which stores `Liver injury` and matches `LIVER INJURY`.
- **Range comparisons follow character order, so case changes them.** Uppercase sorts before lowercase: `application_number:<nda` matches all 29,537 Drugs@FDA applications and `<NDA` 23,606 (2026-12-25).
- **Unquoted words side by side in a `field:( … )` group are one value** on a keyword or `.exact` form, as in `proprietary_name:(Oxycodone And Acetaminophen)`. An `AND` or `OR` beside them splits off the nearest word: `sponsor_name:(VISTAPHARM LLC OR ESPERION THERAPS INC)` matches 1 application, and 22 with each name quoted. So does a `+`, `-`, or `NOT` with the word after it, but not the one before. A word holding a `*` is always a value of its own: `(WATSON LAB*)` matches 11 applications, and `WATSON\ LAB*` 1,041 (2026-12-28).

### Dates

- Most date fields take `YYYYMMDD` or `YYYY-MM-DD`, alone or in a range (`[20200101 TO 20201231]`). A year or a month alone is read as its first day.
- **A slash date is misread.** `receivedate:01/20/2024` matched 6,906,254 drug reports, the quoted form none, and `"2024-01-20"` the 838 of that day (2026-12-12).
- **A date that does not exist matches the wrong records.** `receivedate:20240231` returned 17,614,036 reports and `receivedate:>=20240231` all 21,054,159.
- **`drug/shortages` is the exception.** Its four date fields store `MM/DD/YYYY` and are queried as `YYYY-MM-DD`. They also accept epoch milliseconds, so a compact `20261120` selects an instant on 1970-01-01.
- Complete Response Letters store `letter_date` as `MM/DD/YYYY` but are queried as `YYYYMMDD`.
- Some stored dates are wrong or partial. `drug/event` `receiptdate` holds stray values centuries ahead, and animal reports store many `drug.lot_expiration` values as `YYYY-MM`, which openFDA reads as the first of the month.

### Sorting

- **`sort` takes a comma-separated list** of `field:direction` keys. A key with no direction sorts ascending.
- **Any direction but lowercase `asc` or `desc` is dropped silently.** openFDA splits a key on its last colon and checks only the field, so `report_date:DESC` answers HTTP 200 in the unsorted order. In a multi-field sort the other keys still apply. This holds on all 21 openFDA endpoints the search tools page.
- openFDA trims whitespace around the whole value and spaces around each key. Whitespace inside a key is an error.
- **With no `sort`, records come in index order.** They are not ranked by relevance, and a bare request can lead with records decades old (device events from 1992, 2026-11-10).
- Records that lack a sort field sort last. Records that tie keep a stable order across pages.
- `device/classification` has no date. `decision_date:desc` answers HTTP 500 there and `product_code:asc` HTTP 400, while a few other fields sort, such as `device_name.exact` and `regulation_number.exact`.

### Paging

- `limit` is at most 1,000, and `skip` at most 25,000.
- **A page read at `skip` 0 links its continuation.** The `Link` header's `rel="next"` target carries a `search_after` value, which is not bound by the 25,000 ceiling. A page read at a higher `skip` is linked by `skip` instead.
- `search_after` with a `skip` above 0 answers HTTP 400, and an empty `search_after` returns the first page.
- **A `search_after` value taken from another endpoint, search, or sort direction answers HTTP 200** with silently repositioned records.
- `meta.results.skip` reads 0 on every `search_after` page.
- **A sorted walk breaks when it reaches records that lack the sort field.** The link then carries a missing-value marker: `±9223372036854776000` on a date sort, the empty value on a keyword sort. Following the first answers HTTP 500. Following the second restarts the walk (ascending) or repeats one page forever (descending). A stored `""` writes the same empty value, and that walk continues normally, so the marker is known only from the last record on the page.
- A last page that is exactly full is still linked, and the link answers 404. A page past the end answers the same `No matches found!` as a search with no match.

### Counts

- A count returns `{ term, count }` rows, at most 1,000 of them, with no total of distinct terms. A higher `limit` answers HTTP 400.
- **A count on a date field ignores `limit`.** It returns every day with records as `{ time, count }`, oldest first: 749 days for `limit=2` on `drug/enforcement` `report_date` (2026-12-25), and up to 15,310 days in 865 KB for `drug/drugsfda` `submissions.submission_status_date`.
- **Two different 404s come back.** `No matches found!` means that the search matched nothing, and openFDA answers it before it reads the count expression. `Nothing to count` means that the expression does not aggregate, usually `.exact` on a keyword field, or that the matched records hold no value for the field.
- Counting a text field without `.exact` answers a 5xx `illegal_argument_exception` whose advice, `fielddata=true`, is an index setting no caller can reach. Some text fields count in neither form.
- An unscoped count takes 3–5 s on `drug/event` and `device/event`.

### The `openfda` block

openFDA adds a harmonized `openfda` object (brand and generic names, manufacturer, RxCUI, NDC, pharmacologic class) where it linked a record to a product.

- Drug events hold it under `patient.drug`, device events under `device`, and UDI records under `product_codes`, where it describes the product code. Food, cosmetic, animal, tobacco, Orange Book, Complete Response Letter, and NSDE records have none.
- **Coverage is partial**, so an `openfda.*` miss is no proof of absence. It is filled on 3,097 of 18,043 drug enforcement reports (2026-10-26), 12,526 of 29,452 Drugs@FDA applications (2026-11-10), and 1,437 of 1,596 shortage records (2026-12-11).
- `openfda.is_original_packager` is stored only as true, on 65,436 of the 87,575 labels that have a block (2026-11-10). Repackagers' labels lack it.
- On Drugs@FDA the block drops a biologic's suffix: `TRASTUZUMAB` for `TRASTUZUMAB-PKRB`.
- On device recalls, 510(k), and PMA records the registration lists cover every establishment registered under the product code, not just the record's own firm.

### Records by dataset

- **Drug events.** `patient.drug.medicinalproduct` is free text as the reporter typed it. Some reports carry no `serious` value. FDA's field reference leaves some stored codes undefined: `drugadditional` 4, `fulfillexpeditecriteria` 3–5, `sendertype` 1, 4, and 6, and dose units from `005` up. It labels both `drugintervaldosagedefinition` 807 and 811 "Trimester".
- **Device events.** Most fields arrive on every record as `""` when unset.
- **Animal events.** Every record stores `MSK`, FDA's "masked" null flavor, as `drug.brand_name` and `drug.manufacturer.name`. The ingredient name often includes the product form (`Fluralaner Chew Tablets`), and `drug.manufacturer.registration_number` is the only field that narrows to one approval.
- **Enforcement reports.** `code_info`, the lot list, is cut at 32,600 characters, mid-token, and continues in `more_code_info`. No report carries `product_code` or `res_event_number`. One drug report has an empty `recall_number`.
- **Device recalls.** There is no hazard classification. `openfda.device_class` is the product's regulatory class.
- **Drugs@FDA.** `submissions[]` is not in date order and mixes the original approval with supplements that have their own status dates. `reference_drug` marks 3,854 of 5,910 NDAs and no BLA (2026-11-10). `sponsor_name` is a keyword stored in uppercase, except for 4 of 29,537 names. `submissions.submission_class_code:"TYPE 1"` selects new molecular entities.
- **Orange Book.** One record per strength, each with exactly one `products` entry. The application number is six digits with no prefix, and `products.application_type` says `N` for an NDA or `A` for an ANDA. `approved_prior_to_1982` stands in for `approval_date` on older products. Most records have no patents or exclusivity.
- **Complete Response Letters.** The application number has a space, `NDA 210274`, where Drugs@FDA writes `NDA210274`. It matches only as a whole value, and a wildcard reaches the prefix (`NDA*`), never the number. One PDF can hold several letters, so `application_number`, `file_name`, and `letter_date` together identify one.
- **Labels.** openFDA serves only the current revision of a `set_id`. A brand name matches the original packager's label and every repackager's copy. A warfarin label is about 130 KB in 36 top-level keys, 39 KB of it in `*_table` markup whose content is mostly not repeated in the prose (2026-07-26).
- **NDC Directory.** It lists only currently marketed products, by hyphenated 10-digit NDC. One `product_ndc` can have many records (`41701-013` has 35, 2026-12-25); `product_id` identifies one.
- **NSDE.** One flat row per package, ended packages included. `package_ndc11` takes 11 digits with no hyphens, `package_ndc` the hyphenated 10-digit form or a product NDC for all its packages, and `proprietary_name` the whole name in stored case. A few BLA rows have no `package_ndc11`.
- **Shortages.** `package_ndc` does not identify a record: 29 of 1,579 packages have two, 17 of them one `Current` and one `To Be Discontinued` (2026-12-25). `generic_name` words combinations, salts, and dosage forms its own way (`Semaglutide Tablet` where the label says `ORAL SEMAGLUTIDE`). `update_date` was on or after `initial_posting_date` on every record sampled.
- **510(k) and PMA.** `advisory_committee_description` on `device/510k` matches only the whole value in stored Title Case, while on `device/pma` any word of it matches.
- **Classification.** `device_class` is `1`, `2`, `3`, `U` (unclassified), `N` (not classified), or a lowercase `f` (HDE). `submission_type_id` is `1` 510(k), `2` PMA, `3` contact ODE, or `4` 510(k) exempt, and openFDA also stores `6`, `7`, `8`, and empty. Neither field counts in either form, nor do `product_code` and the `*_flag` fields.

---

## Decisions: search

A caller's `search` runs through `prepareSearch` (`src/mcp-server/tools/search-expression.ts`) before any request. It rejects what openFDA would misread, rewrites forms that have one reading, and sends the rest with a notice. Inline pages, staging, cursors, mirror lookups, echoes, and count notices all use the string it returns.

- **Every `search` sent to openFDA goes inside one pair of parentheses.** That makes `OR` a union on the enforcement endpoints and changes nothing elsewhere. `buildUrl` in `openfda-service.ts` adds them, so echoes and the mirror gate keep the string without them.
- **On an openFDA endpoint, field names and boolean structure are left to openFDA.** It names an unknown field in its own error, and `openfda_describe_fields` covers discovery. The service forwards the string it is given, which `tests/services/openfda/openfda-service-security.test.ts` asserts.
- **An empty result carries guidance.** Its notice names the endpoint's own product field, a few cataloged field paths, and any clause whose letter case could be the reason. This reaches agents that never call `openfda_describe_fields`.

### Rejected before the request

Each of these fails as `malformed_search`, with the character, position, or value named. The alternative is a parser error that points at nothing useful, or silently wrong records. The check is a handler guard, not a schema rule: a balance test cannot be a regular expression, and a schema rejection would carry neither a reason nor recovery text.

- **A character openFDA refuses, checked first so its position is exact.** The message names it (`U+XXXX` outside ASCII, so an invisible character never lands in the text) and gives the syntax that works. Replacing it with a space was rejected: outside a phrase several of these are Lucene operators, so a space would change the query's structure. Whitespace is the exception and becomes a space, since Lucene reads it as a separator anyway.
- **A phrase, group, range, or regular expression left open, or a trailing backslash.** Delimiters are read in context, so a `)` inside a phrase is data.
- **A date that does not exist**, because openFDA answers it with the wrong records. A day past the end of its month is read as the last day where that is the edge compared (after `>` or `<=`, or beside `{` or `]`), and rejected elsewhere.
- **A text-field clause with no letter or digit**, because openFDA drops it and answers without it. The rule reads a whole `field:( … )` group, so a mark beside a word passes. An unquoted wildcard, a keyword field, and an `.exact` form pass too, since there the value is a real search.

### Rewritten to the one form openFDA reads

- **Only a form with one reading is rewritten** (`search-rewrites.ts`): single quotes around a value, a lowercase `to` in a range, a comparator split from its value, and `and`, `or`, or `not` where it can only be an operator. The one exception is `and` between two names on five fields that list several values per record, which is sent both ways with a notice (next section).
- **Attach a spaced sign where it modifies a clause**, as in `recalling_firm:pfizer - classification:"Class I"`. Leaving the space lets records from other firms in. Between plain words (`vitamin - mineral`) the sign may be punctuation. Beside another modifier (`NOT -`) attaching it can make openFDA refuse the query. In both cases leave the sign in place and explain the ambiguity.
- **Lowercase operator words are capitalized by position.** `and` and `or` are capitalized between two operands, unless both are unquoted words (`Johnson and Johnson`). In a `field:( … )` group they are capitalized there too, unless the field can store the word (next section). `not` is capitalized before a clause, a group, or a quoted value, and after `AND` or `OR`. Anywhere else it stays a word, because `product NOT sterile` would return the opposite records.
- **Curly quotes and typographic dashes are folded to ASCII where their position allows one reading**, with a notice: double quotes always, an apostrophe between letters, a dash between letters or digits. In any other position they are refused characters.
- **A `+` becomes a space only where it separates** (`spaceSeparatorPluses`, `search-plus.ts`): beside an operator word, after a closing delimiter, or before the next `field:`. Reading every `+` as a space would break values that hold one and turn a leading `+field:` from required to optional (435,387 records became 12,065,512). A query written with the required operator keeps it.
- **A `+` inside a phrase is never rewritten**, since it can be data. An empty result with one gets a hint that shows the spaced phrase.
- **An unquoted term joined by hyphens or slashes is sent as a phrase** (`D-0123-2024`, `nirmatrelvir/ritonavir`). A notice alone would leave unrelated records ranked first, and escaping a slash can match more than the phrase does. A decimal can be part of a term that has a slash (`0.5mg/mL`, 33 recalls), which openFDA would otherwise read as an open regular expression. In a `field:( … )` group on a field matched by its whole value, the words beside it go into the phrase too (next section).
- **A comma ends a joined term even when the next word touches it.** Otherwise the two slashes in `10 mg/1,20 mg/1` can enclose a regular expression. FDA stores commas in forms and routes, so keep an internal comma in a whole value. An explicit `OR` after a comma separates the strengths. For an empty result, suggest `active_ingredients.strength:("10 mg/1" OR "20 mg/1")` for the pair or `active_ingredients.strength:("10 mg/1")` for a lone strength with a stray comma.
- **Words with no field, and `AND` mixed with `OR`, are sent as written with a notice** (`search-reading.ts`). More than one meaning is plausible, so the notice says what openFDA does and writes out the likely queries for the caller to choose from. On a keyword or `.exact` form with a wildcard, the words are written as one term with escaped spaces: `sponsor_name:NOVO\ NORD*` matches 22 applications, and `sponsor_name:(NOVO AND NORD*)` none.

### Values and operator words on a field matched only as stored

Those on letter case apply to a keyword field or `.exact` form that the field catalog records as case-sensitive, and those on words side by side to every one. The catalog also records what case the stored values are in: `storedCase` (`upper`, `lower`, or `never-lower` for uppercase with a few mixed-case exceptions), or `storedValues` where they are a short list.

- **A value is sent in its stored case where the catalog settles that case and the value cannot match as written** (`rewriteLetterCase`, `search-letter-case.ts`). On a `never-lower` field only an all-lowercase value with no wildcard changes, since a mixed-case one may be stored that way. Queries the server suggests follow the same rule, and there a mixed-case name is offered both ways.
- **Ranges, comparisons, regular expressions, and existence clauses go as written**, because case changes what a comparison matches.
- **A case the catalog does not settle is named after an empty result, never guessed.** Inside a whole-value `field:( … )` group, `letterCaseHint` groups contiguous unquoted words as one run (`sponsor_name:(Fake Pharma Corp)`) instead of naming each word separately.
- **Settled multi-word `storedValues` inside `field:( … )` rewrite to their quoted stored form**, at any depth of nested groups (`rewriteGroupStoredValues`, `search-letter-case.ts`): `status:(To Be Discontinued OR Current)` becomes `status:("To Be Discontinued" OR Current)` and `patient.sequence_number_outcome:(death or not applicable)` becomes `patient.sequence_number_outcome:(Death OR "Not Applicable")`.
- **A lowercase `and`, `or`, or `not` in a `field:( … )` group stays a word where a stored value can hold it in lowercase** (`storesLowercaseWords`, `field-catalog.ts`), and lowercase `and` between unquoted words also stays part of the value on a field marked `storesAnd`, the five below aside: `sponsor_name:(smith and nephew)` becomes `sponsor_name:("SMITH AND NEPHEW")` and `products.brand_name.exact:(telmisartan and hydrochlorothiazide)` becomes `products.brand_name.exact:("TELMISARTAN AND HYDROCHLOROTHIAZIDE")` (never quoting `"AND"` alone), while `or` and `and not` remain operators and notices that split a `storesAnd` name at uppercase `AND` also offer the whole quoted name. `proprietary_name:(Oxycodone and Acetaminophen)` goes out as written with a notice.
- **On five `storesAnd` fields a lowercase `and` between two unquoted names is sent both ways, with a notice** (`andJoins` in the catalog; `joinNames`, `search-rewrites.ts`): `(metformin and glipizide)` becomes `("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE))`. The five are the `.exact` forms of `patient.drug.activesubstance.activesubstancename`, `patient.drug.openfda.brand_name`, and `patient.drug.openfda.generic_name` on `drug/event`, `active_ingredients.name` on `drug/ndc`, and `reactions` on `food/event`. Their records list several values each, so `and` can join two drugs, and they store combination products under names with `AND`. On the other 12 a record usually holds one name, a combination product's included.
  - Either reading alone can answer 0 where the other holds every report, and a caller who reads only the total would take it as the answer. `sacubitril and valsartan` is 116,184 reports as one name and none joined; `metformin and glipizide` is 20,928 joined and none as one name (2026-12-28).
  - Reports with the combination product and reports with both drugs are together the answer to "both drugs": 34,515 for `lisinopril and hydrochlorothiazide`, 24,350 of them joined and 10,270 as one name. The notice writes the whole search each way alone, for a caller who wants one of the two.
  - Each value of several words is sent as one, since openFDA would split it beside `AND`: `("OXYCODONE HYDROCHLORIDE" AND ACETAMINOPHEN)`. A hyphenated word belongs to its value, so the step runs before the one that quotes such words.
  - The two readings are one operand. They take parentheses of their own beside another operand, and after a sign or `NOT`, which then covers both: `(aspirin and not amoxicillin and clavulanate potassium)` is 539,747 reports, and 0 with `NOT` on amoxicillin alone.
  - Beside a quoted value, a clause, a range, or a group, or before an excluded value, `and` has one reading and gets no notice.
  - In a list of three names or more, each is asked for on its own or inside a stored name with its neighbours: `("A AND B AND C" OR ((A OR "A AND B") AND (B OR "A AND B" OR "B AND C") AND (C OR "B AND C")))`. A combination product beside a third drug is stored as a pair and a value, so the first two readings of `(sacubitril and valsartan and aspirin)` answer 0 and this one 5,317, in either order. Writing the splits out was rejected, since they double with each name.
  - It covers each split into stored names of up to three, besides the whole list as one. Few are longer (3 reports hold a generic name of four or more, 322 a brand name), and with no limit the search grows much faster than the list.
  - If the expanded search would exceed 7,000 URL-encoded characters (`LONGEST_SEARCH`), send the list as one name or separate values. The remaining space is for the other request parameters. On `patient.drug.openfda.generic_name.exact`, the expanded form fits about 30 one-word names the length of `METFORMIN` or 16 two-word names the length of `METFORMIN HYDROCHLORIDE`.
  - Reading a comma before `and` as a sign of one name was rejected, as a second rule for a case that sending both already covers.
- **Open-vocabulary multi-word runs beside an operator or modifier on a whole-value field stay as written with a notice** (`search-reading.ts`), including case-insensitive `.exact` forms such as `patient.reaction.reactionmeddrapt.exact`. openFDA splits bare space-separated single-word codes beside `OR` (`product_code:(DXN MNH OR LZG)` matches 1,622 records, identical to `DXN OR MNH OR LZG`), so auto-quoting them would drop working calls; the notice offers the quoted or escaped-wildcard form. A run with a `*` in it gets the notice with no operator beside it, since openFDA splits it there too, and a run followed by only `NOT` or a sign gets none. A run with a hyphenated or slashed word is the exception.
- **A hyphenated or slashed word is one value with the unquoted words beside it** (`findJoinedRuns`, `search-letter-case.ts`): `reactions.exact:(non-cardiac chest pain or nausea)` becomes `reactions.exact:("NON-CARDIAC CHEST PAIN" OR NAUSEA)`. The word has to be quoted, and quoted alone it splits the value: `patient.reaction.reactionmeddrapt.exact:("non-cardiac" chest pain)` answers 185,379 reports, and the reaction has 3,168 (2026-12-28). An operator, a quoted value, or a clause ends the value.
  - Words that are all hyphenated or slashed stay a list, the way callers write identifiers: `product_ndc:(0002-1433 0002-1434)` finds both products.
  - So do words on a field where such a word is always a whole value (`LONE_JOINED_WORDS` and any field with `storedValues`, `field-catalog.ts`). `openfda.route.exact:(oral intra-articular)` matches 46,697 labels as a list, and as one value none. Device model and catalog numbers are on the list too, where a hyphenated one has a space in it on 1% of the most reported (`device.model_number.exact:(9500-161 24600)`, 330,677 reports).
  - On `drug/ndc`, `dosage_form.exact:(LOTION/SHAMPOO TABLET)` lists two stored forms. Extending that exception to the whole field would also split `extended-release tablet` and return every plain tablet.
  - After a `+` or `-` they stay as written, since openFDA gives a sign only the word after it: `(-fatigue covid-19)` is 161,984 reports, and `-"fatigue covid-19"` leaves out none of the 21,054,159. `NOT` before them covers the whole value, as it reads.
  - When a value can change which records match but need not occur in every match, the notice gives the list reading. This includes alternatives and exclusions. A single positive clause beside exclusions is required. An optional clause beside a required one only affects ranking. Neither needs that notice.
  - Where the letter case is open, a run that keeps an `and`, `or`, or `not` goes out with the hyphenated word quoted alone, and the notice on that word writes both readings. An `and` or `or` right beside the hyphenated word is an operator there, so `recalling_firm.exact:(Hy-Vee or Kroger)` is two firms. The cost is a name with `And` in that place, which needs quotes: `openfda.device_name.exact:"Culture Media, Selective And Non-Differential"` has 307 510(k)s.
- **An empty result says how words side by side were read** (`wholeValueHint`, `search-expression.ts`), since nothing in the words shows whether they were meant as one value or a list. `openfda.route.exact:(ORAL TOPICAL)` matches no label, and the hint writes `(ORAL OR TOPICAL)`, which matches 73,754. Hyphenated names side by side get the opposite form: `fam-trastuzumab deruxtecan-nxki` is 10,910 reports as one name and none as two. A value with a lowercase `not` between its words gets the form that leaves out the value after it. An excluded group cannot add matches by switching to a list. Check each enclosing group, since a second negation can make the value positive again. Skip groups that only affect ranking.
- **The `+` around a lowercase operator word marks where a value ends** (`readOperatorPluses`, `search-plus.ts`). It is read before letter case is applied, which would otherwise turn `product_code:(dxn+or+mnh)` into one value that matches nothing.
  - `or` separates two values, and `not` after `and` or `or` negates the next. `and` separates them unless the field is marked `storesAnd`: 17 of the 138 fields with a settled case store names such as `SMITH AND NEPHEW` (2026-12-25). On the five that also list several values, a term with `and` between names goes on as its spaced form, in a group of its own where it stands beside another operand, for `joinNames` to read both ways. `to` is always text, and so is the whole of a term that opens with `not`.
  - The words of one value become a phrase, or a term with escaped spaces when it holds a `*`.
  - Parentheses are added where a value would otherwise leave its field (`product_code:dxn+or+mnh`), or where openFDA would ignore an operand beside an `AND` (`product_code:(lzg or dxn+and+mnh)`). A term joined by `or`, or one under `NOT`, has a second reading there and gets none.
  - A term with a value whose case is open stays as typed, because half of it would match and the total would look complete. So does a term on a field searched by word, or on an uncataloged path, where the word can be text (`salt+and+vinegar`).
  - Sending the same query as its spaced form was rejected. Spaces do not show where a name ends, and 29 of 289 groups of real values went from no match to a wrong total with nothing to say so.

### Date rewrites

- **Dates are rewritten only on paths the endpoint's catalog types as dates** (`search-dates.ts`). `M/D/YYYY` and `YYYY/M/D` become `YYYY-MM-DD`. A year or month alone becomes the whole interval, or as a bound the edge that is compared. Epoch values, date math, date-times, `.exact` forms, and unknown paths are left alone. A slash date on an uncataloged path gets a hint after an empty result.
- **On `drug/shortages`, compact and unpadded dates are converted too**, since `20261120` copied from a count bucket would otherwise select an instant in 1970.

### Sort expressions

- **A direction is normalized when its meaning is certain and rejected otherwise.** `asc`, `desc`, `ascending`, and `descending` in any case become lowercase `asc` or `desc`. Anything else is a validation error: openFDA never applies it, so rejecting it loses no working call.
- **Whitespace around the value and spaces around a key are accepted**, because openFDA trims them. Whitespace inside a key is not.
- **The grammar is a schema `pattern`**, so a client sees it in `tools/list` before it spends a call.
- **The pattern is lookaheads over one character class.** On JavaScriptCore the plain repeated-group form costs several hundred times more at 320,000 characters of caller text than at 5,000. Tests pin the pattern to the plain grammar and bound its growth.
- **A field that only sorts or counts in its other form is switched before the request**, with a notice (`rewriteQueryForms`). When a switched form fails, the error points to `openfda_describe_fields` and never back to the caller's form.

### Clauses on one array

A matched search with two required clauses under one array gets a notice that names the array and its fields and gives SQL for a single entry (`search-array-ties.ts`, with the SQL built in `search-array-filter.ts`).

- **The per-entry answer is a notice with SQL.** The server cannot make openFDA match per entry, but a staged table holds each array as a `JSON` column, so one `EXISTS` condition answers it. The lateral `UNNEST` form is avoided because the SQL gate refuses it. `openfda_count_values` names the endpoint's search tool instead, since a count has no table.
- **A pair counts only when every match must meet both clauses**, as the classic parser reads the group: `a AND b OR c` still pairs `a` and `b`, while an optional operand openFDA ignores beside a required one (and any subgroup under it) neither pairs inside itself nor propagates clauses upward. Clauses joined only by `OR`, the same field twice, two arrays, and a negated clause beside a positive one raise nothing.
- **Every comparison in the SQL is at least as wide as openFDA's.** Terms use `ILIKE` on their words, because stored values hold more words, other punctuation, lists, or another case. Dates compare by day as text, with partial dates padded to their first day. A substring is too wide where no stored value is a list: on `device/udi` a value compares from end to end, since `device_sizes.value:"3"` would also find `3.25`, and on an FDA data file by whole words, since `products.application_type:NDA` would also find every `ANDA`. A required clause dropped no entry that meets it in 1,200 random searches over live records. One exception is known: a number written another way (`5.0` for a stored `5`).
- **Unquoted words that are one value are one comparison** (`joinValueWords`, `search-clauses.ts`): `device_sizes.type.exact:(Stent Diameter)` gives the SQL of `"Stent Diameter"`. Compared word by word, it would find no entry on `device/udi`, and on other endpoints let through entries holding one of the words. The search over an FDA data file reads its groups with the same step.
- **A clause the SQL cannot state is left out only where that widens it, and is named.** A caller who runs the SQL alone would otherwise take the extra entries as matches. A negated clause that every match satisfies is left out as well, since the wider comparison could drop an entry openFDA let through: `NOT exclusivity.exclusivity_code:"NP"` would drop one coded `NPP`.
- **A pair inside `NOT (a AND b)` gets a sentence and no SQL.** openFDA also drops records whose different entries meet the two, and negating the wider condition would drop records that belong.
- **`OBJECT_ARRAY_PATHS` lists what has been surveyed** (`field-catalog.ts`): ten datasets with arrays, and `transparency/crl` and `other/nsde` with none. An endpoint missing from it has not been read. `drug/orangebook` `products` holds one entry per record, so two of its own fields raise nothing, while a pair under `products.active_ingredients` does.

### Queries the server builds from a drug name

`openfda_drug_profile` takes a name, not a query, so a delimiter in it is not a caller error.

- **The name is read once** (`readDrugName`): accents are folded to their letter, since openFDA stores names unaccented, and each run of whitespace and refused characters becomes one space.
- **`\` and `"` are escaped for the phrase, never stripped.** Stripping only the quotes lets a trailing `\` escape the closing one: `aspirin\` then matched 27,101 unrelated labels instead of 743. The analyzer discards an escaped delimiter, so escaping costs no matches.
- **A name with no ASCII letter or digit fails as `blank_drug_name`.** Its phrase would match nothing, and the profile would describe whatever ranks first.

---

## Decisions: paging and size

### Page size

- **Output size is the caller's `limit`.** A byte budget on each page was rejected: it overrides an explicit `limit` with a record count the caller cannot predict, and the next page is no longer at `skip + limit`.
- **Each endpoint has its own default and cap** (`PAGE_SIZES`, `schema-utils.ts`), because record size spans three orders of magnitude. A food event is about 440 bytes, a drug event about 30 KB on average (median 6.8 KB, 2026-11-10), and one device recall can exceed 4 MB.
- **A cap is the median record count that serializes to about 1 MB**, rounded down to a multiple of 25, or openFDA's 1,000 where a full page is at most 1.27 MB. It was measured 2026-11-10 on `structuredContent`. The cap on `drug/event`, 25, sits between its product-search median (about 18) and its median over all windows (about 50). Defaults are 25 for short records and 5 or 10 for heavy ones.
- **A `limit` above the cap is clamped with a notice.** `OPENFDA_CLAMP_LIMITS=false` advertises the cap as the schema `maximum` and rejects a larger value instead. On a tool with several endpoints, a value between the selected endpoint's cap and the tool's largest one then fails as `limit_above_cap`.
- **Aggregates and composed results are not measured.** A count row and a catalog field are small and fixed, a profile is a fixed set of bounded sections, and a SQL result is the caller's own projection.

### Oversized records

- **A record over 24,000 bytes is returned whole and its size is stated** (`page-budget.ts`). A lower `limit` cannot shrink one record, and a record trimmed unasked looks like openFDA's own sparsity. Replacing it with a field outline, as labels do, was rejected: `results` would be empty for a real match, and the re-call would still need `fields`.
- **The notice names the deepest field that alone holds the excess** (`patient.drug.openfda`, not `patient`), so the caller can drop it and keep the rest.
- **The record is measured once and the breakdown rides the response.** `format()` cannot see the handler's notice, and measuring there again would walk a multi-megabyte record twice.
- **Sizes are UTF-8 bytes of the serialized JSON.** String length undercounts non-ASCII text; one device recall's `code_info` holds over 529,000 non-ASCII characters.
- **The page is measured and the staging drain is estimated.** The inline page is in hand. The drain's rows are not fetched yet, so its cap comes from an average, which would misjudge single records.

### `fields` and `include`

- **Projection is done by the server, and only when asked** (`record-projection.ts`). openFDA has no field selection, so the page is fetched whole and then cut.
- **`fields` is an include list.** An exclude list has no bound: a device enforcement record without `more_code_info` still holds tens of kilobytes of `code_info`.
- **A projected record always keeps its identity key**, and an array keeps its length, with `{}` for an entry that holds none of the paths, so a report's drug count survives.
- **A path that no record on the page carries is named in a notice, never an error.** Records are sparse, so absence from one page does not prove a typo.
- **A projected record renders as its identity heading and the fields it holds.** The normal renderers choose a layout by record shape and fill gaps with `N/A`, so they would misroute it or print placeholders for fields that were cut.
- **The path pattern is a flat character class with lookaheads.** It accepts what the nested form accepts and stays linear on JavaScriptCore, where the nested form costs about sixty times more at 320,000 characters than at 80,000.
- **`fields`, `include`, and `sections` also take their names in one string**, between commas or line breaks (`listOrString`, `schema-utils.ts`). No name holds either, so the split is exact. The same step reads a single name, because the framework leaves a lone string alone on an input with a preprocess. Separators with no name are refused, since an empty list means the whole record. The list's own message says what to send, since the framework writes no recovery line behind a preprocess.
- **On seven endpoints a default page leaves out the heaviest paths and names them** (`LEFT_OUT_BY_DEFAULT`). `omitted_fields` lists each path with its bytes, which separates the cut from openFDA's sparsity, and `include` returns it in one call.

| Endpoint | Left out | Share of a default page | Why it can go |
|:---------|:---------|:------------------------|:--------------|
| `drug/event` | `patient.drug.openfda` | 92% (2026-11-22) | `medicinalproduct` and `activesubstance` name the drug |
| `device/enforcement` | `code_info`, `more_code_info` | 89% (2026-11-22) | Lot and serial lists |
| `device/recall` | `code_info` and three `openfda` lists (`k_number`, `fei_number`, `registration_number`) | 78% (2026-11-22) | The lists describe the product code, not the recall. `device_class` stays, the only class a device recall has. |
| `device/510k`, `device/pma` | `openfda.registration_number`, `openfda.fei_number` | 95% of a 510(k) page for product code LLZ (2026-12-17) | Same lists |
| `drug/drugsfda` | `submissions.application_docs` | 25–49% on four queries (2026-12-21) | Links to documents |
| `transparency/crl` | `text` | 96% (2026-12-21) | The other fields say which letter it is |

- **A `search` clause on a left-out path counts as an include**, so a caller who filters on a block gets it back.
- **A parent named in `include` returns the left-out paths beneath it, not the whole parent.** With `fields`, no default cut applies and the paths in `include` join the projection.

### Newest-first browse

- **A call with neither `search` nor `sort` sorts by date, newest first** (`sortOrNewest`, `default-sort.ts`), because index order leads with decades-old records. The sorted request is also faster upstream (1.7 s against 3.4 s on drug events, 2026-11-10). A `search` alone sends no sort, which keeps the mirror's exact-key routing.
- **Reports sort by the date FDA first received them:** `receivedate` on drug and `initial_received_date` on cosmetic events. `latest_received_date` would lead with follow-ups to old reports.
- **Shortages sort on `update_date`**, which puts a new posting near the top as well.
- **Drugs@FDA sorts by latest submission status date, supplements included.** That is not the approval date, and the description says so.
- **Device identifier records sort on `publish_date`**, which every record has. `public_version_date` would lead with edits to old devices.
- **Labels, NDC records, and classification have no default sort.** Labels and NDC lookups require a `search`, and a classification record carries no date.
- **No tie-breaker is added**, since openFDA keeps ties in a stable order across pages (checked 2026-11-10).

### Reading past 25,000 records

`cursor` and `next_cursor` (`pagination-cursor.ts`) continue a walk from `skip` 0 on the eight multi-row search tools and `openfda_get_drug_label`.

- **A cursor wraps openFDA's own `search_after` value and is bound to its query.** The token holds the walk position, that value, and a short SHA-256 hash of the endpoint, `search`, and `sort` as sent. openFDA answers a value from another query with the wrong records, so a mismatch has to fail before the request.
- **The token is not signed.** An edited one can only move a caller within its own query, which `skip` already allows. The server never fetches the `Link` URL: every request is rebuilt from validated inputs.
- **The position advances by the records a page held**, never by the requested `limit`, so a short page skips nothing. `meta.skip` reports it, since openFDA reports 0.
- **A link the walk cannot follow is withheld** (`continuationOf`, `openfda-service.ts`). A page whose link carries a missing-value marker, or repeats the value it was read with, gets no `next_cursor` and a notice with the ways on: `skip` while within the ceiling, an `_exists_:` clause per sort field, or another sort. A token that fails or loops would cost the caller a request and explain nothing.
- **A cursor is read inline only.** It is refused beside `skip`, `stage`, or `canvas_id`, and a staged call returns none.
- **The `skip` ceiling is a handler check, not a schema `.max()`.** A schema maximum fails first as a generic validation error, and the declared `pagination_limit_reached` reason and its recovery text would never reach the caller.

---

## Decisions: drug profile

`openfda_drug_profile` replaces a chain of five tools and the identifier mismatches between them. `drug-profile.tool.ts` holds the requests and the rendering. The rules are pure functions beside it: `drug-profile-identity.ts` reads the name and settles the identity and the fan-out key, `drug-profile-sections.ts` builds each section, `drug-profile-failures.ts` turns a failed request into a degraded section, and `drug-profile-notices.ts` words the notice.

### Rounds and failures

1. The name is searched on original packagers' labels and on Drugs@FDA together.
2. Only when no such label matches, any label is searched, with the NDC Directory beside it.
3. Everything else runs in parallel: three adverse-event queries, recalls, shortages, and either the picked application's own label or a fallback approval search.

A profile costs 7 requests, or 8 when round 3 needs that last lookup. A name with no original packager's label costs up to 10.

- **One 50 s deadline covers every request**, below the 60 s that MCP SDK clients allow by default. A request it cuts is a `timeout` in `degraded`, and the call still answers.
- **Each section is best-effort.** A failed one is `null` and listed in `degraded`, and a failed recall search reports `recalls_total: null`, never 0. An empty one names the fields searched, so it does not claim that no record exists. A failed label lookup degrades `label` only when no label is in hand. Otherwise a notice says whose label is shown.
- **HTTP 414 fails the whole call only when every section failed that way.** Sections encode the name at different lengths, so a name too long for Drugs@FDA can still resolve a label. Within a section HTTP 414 is reported first, then other permanent failures, then transient ones, because a retry helps only when all of a section's failures were transient.
- **A name with no US label or application gets a notice saying so.** Adverse events usually match some reporter's spelling of a foreign name, and the zero recalls beside them would read as facts about the drug.

### The name each section searches

Adverse events search the typed name, which matches reporters' free text best. `meta.fanOutKey` gives the recall search name. Shortages use the same name unless `meta.shortageKey` gives a more specific one.

- **A typed ingredient is the key.** It is used when its words appear whole and in order in the resolved generic name. One label's generic can be a single product's string: `ADALIMUMAB-AACF` matched 1 application where `adalimumab` matches 11 (2026-10-26). Rejected: the most common generic across label matches, which fragments biosimilars and costs a request, and `openfda.substance_name`, whose salts do not phrase-match each other.
- **For a brand, recalls use the picked application's single ingredient** when it occurs as whole words in the resolved generic. A generic can add a route, form or hydrate that few recall descriptions repeat. An ingredient outside the generic can belong to another drug (`Versed` resolves to a zinc oxide label) or have a different name in the feed (`INSULIN GLARGINE RECOMBINANT`).
  - A generic that joins several ingredients, or a drug and its diluent, stays the key. A comma or slash also sets off a form or a strength (`GLUCAGON INJECTION, SOLUTION`), and joins nothing when the label's `openfda.substance_name` lists one substance.
  - One Drugs@FDA entry can hold several ingredients (`CARBIDOPA, LEVODOPA`, `DAPAGLIFLOZIN || METFORMIN`) or an inverted name (`GONADOTROPIN, CHORIONIC`). Neither is used as one ingredient.
  - The resolved names still rank the applications, so the ingredient never changes which one is picked.
- **When the application search succeeds with no match**, the label can supply the recall key. Require a matching brand and a single `openfda.substance_name` present as whole words in its generic. This finds `ASPIRIN` for `BAYER ASPIRIN EXTRA STRENGTH`. Keep the longer name for the approval fallback and shortage search. Aspirin alone finds unrelated applications and a suppository.
- **With no generic resolved, a whole brand name can identify an application's single ingredient.** `Toradol` uses its ingredient for both searches. A name that only opens a brand (`MS` of `MS Contin`) is insufficient, and a typed ingredient that is also a brand (`kanamycin`, listed as `KANAMYCIN SULFATE`) stays the key.
- **A numbered brand can identify a strength.** Check the picked application's product strengths before treating the base name as a brand. `DURAGESIC-37` lists 37.5 MCG/HR. A trailing number alone could also be a pack size or an isotope. Use the ingredient for recalls and keep the brand for shortages so the patch does not pick up injection shortages.
- **Recalls also search a whole brand name in `product_description`.** Some descriptions name only the brand, including 3 for `Accupril` and 4 for `Paxil` (2026-12-28). A fragment such as `MS` would also match addresses in Mississippi.
- **Shortages keep the resolved generic when recalls use a shorter ingredient.** `EPINEPHRINE` matches injection shortages that `EPINEPHRINE INHALATION` does not. The recall total still spans forms, even when a displayed row names the brand. Neither search establishes a match to one product.
- **A name found only inside a longer brand is not taken as that product.** `adrenaline` appears on one US label, a hand gel whose generic, `ALCOHOL`, matched 466 recalls. Such a name keys the search with the generic of the application whose own brand it opens, else with the label's generic when every matched application carries it, else with itself. Asking only the picked application to agree was rejected: over 480 names it took 8 shared brand words, such as `Diskus`, for one drug's (2026-12-25).
- **Identity and label are kept in that case, under a notice** that names the brand and its generic. Clearing them would lose the right product for a name like `DayQuil`.
- **Recalls also search `product_description`, and approvals the products' own ingredients**, since openFDA fills `openfda.*` on a minority of those records. `insulin glargine` matched no recall on the block and 3 on the description. There is no precision filter: 1 of 111 sampled description-only matches was unrelated (2026-10-26).
- **Shortages also search `openfda.generic_name`.** The feed words names its own way, so Adderall's key matched 0 records on `generic_name` and 56 with both (2026-12-11). A diluent key also matches drugs premixed in it, which is accepted. Rejected: an `openfda.spl_set_id` clause, since a name can resolve to a label no shortage record links, and `openfda.generic_name` alone, which drops records without a block.

### How Drugs@FDA applications are ranked

The selection searches the typed name, matching NDAs and BLAs by ingredient and any application by a brand that differs from its ingredient name. `pickApplication` ranks up to 100 matches. When none match, the fallback ranks matches for the name used to search shortages.

An application ranks as its best product. The first tier where two differ decides:

1. A brand name equal to the input, else one opening with it when some match's brand is the input and then a space. No brand counts when any match lists the input as an ingredient: every typed word is an ingredient word of one of its products, or a connective.
2. One ingredient, or several when the key names a combination.
3. Ingredients with no biologic suffix (`-aacf`), one of them opening with the key's words unless the key names a combination.
4. `reference_drug: "Yes"`.
5. An NDA or BLA over an ANDA.
6. Prescription or over-the-counter, over discontinued, over tentative or none.
7. The lowest application number, the original filing.

- **Whether a brand counts is read off the whole page of matches, once per call.** A product can be named for an ingredient it does not list: `NDA020079` is `METHOTREXATE SODIUM` and lists only salts and dextrose, so checking each product against its own ingredients would rank it above every methotrexate application. When the page is cut at 100, the application that lists the name can lie past the cut. Brands then count, and the notice says how many matches were ranked.
- **A brand that opens with the name ranks above one that only contains it.** For `Loestrin`, `LOESTRIN FE 1/20` (`NDA017354`) comes before `LO LOESTRIN FE` (`NDA022501`).
- **A brand with a hyphen after the name counts only beside one with a space there.** `ISOVUE-250` (`NDA018735`) then ranks level with `ISOVUE READI` (`NDA220583`), and a later tier decides. With no spaced brand matched, `CORTROPHIN-ZINC` (`NDA009854`, discontinued) stays below `PURIFIED CORTROPHIN GEL` (`NDA008975`, marketed). Rejected: counting every hyphen, which puts `CORTROPHIN-ZINC` first, and counting one only before a digit, which misses `NAPHCON-A`. `nameMatch` stays on `startsWithWords`, so a sole hyphenated brand (`TOPROL-XL`, `DURAGESIC-100`) still classifies as `'brand'`.
- **The ranking reads `products[]`, never the `openfda` block**, which is missing on most applications and drops a biologic's suffix.
- **`reference_drug` ranks after the ingredient tiers** because no BLA carries it.
- **More than 100 matches raises a notice**, since the drug's own application may lie beyond them.

### Choosing the record each section shows

Each section is picked by a rule and names its product. The first record of an arbitrary page would show a repackager's NDC for metformin, or a generic's application for Lipitor.

- **The label is an original packager's.** The picked application's own label replaces the one in hand when they differ. That lookup runs beside the other round 3 searches, so it adds a request and no round.
- **Among labels that match equally well, the newest wins**, and single-ingredient labels come before combinations. The name searches stay unsorted, because by date newer combinations would crowd out plain labels.
- **A label older than its application's supplements is flagged, not replaced.** The notice counts only approved `EFFICACY` and `LABELING` supplements more than 30 days newer, since a label is often dated days before the approval of text it already holds. It reads records already fetched and costs no request.
- **When identity and approval come from different applications, `content[]` says so.**
- **The approval's date, priority, and class come from one submission:** the earliest `ORIG` submission with status `AP`. A tentative approval, or a record that starts at a supplement, has none and reports `null`, never a supplement's date.
- **The shortage shown is the brand's own, else the ingredient's alone, else the newest.** For a brand, an exact name outranks a longer one that starts with it, the linked `openfda.brand_name` keeps qualifiers such as `MARCAINE SPINAL`, and a longer name gets a notice. For an ingredient, a combination or a drug premixed in a diluent gives way to the drug by itself. The separator test here also reads ` in ` (`Cefazolin in Dextrose`), which the application ranking does not.
- **The adverse-event total is a `limit=0` search.** Summing the `serious` counts misses reports with none recorded: 106 for metformin, 257 for aspirin (2026-10-26). The section needs all three of its queries, or it is `null`.
- **Recalls show the newest five and the match total.** Five rows alone would hide the rest (`metformin`: 5 of 91). Each carries its `recall_number`, so lots and distribution come from `openfda_search_recalls`, and a brand that none of the five names gets a pointer there, unless the search took the brand and every match is listed.

---

## Decisions: counts and the field catalog

### The field catalog

`field-catalog.ts` lists searchable fields for all 24 endpoints, and takes those of the three FDA files from `field-catalog-files.ts`. It feeds `openfda_describe_fields`, the empty-result hints, the letter-case and date rewrites, and the count and sort errors.

- **Count form, sort form, and letter case are recorded per field from live probes.** `fields.yaml` cannot give them, and count and sort forms differ on 19 fields. Probing at runtime was rejected: `Nothing to count` can be about the data instead of the field, and an unscoped count takes seconds on the large indexes. An index remap needs a new probe.
- **A runtime probe is only a fallback.** An expression outside the catalog that answers `Nothing to count` under a `search` is asked once more without it.

### Count results

- **Completeness comes from one extra term.** openFDA gives no total of distinct terms, so the tool asks for `limit + 1` and reports truncation only when the extra term arrives. At 1,000 there is no room for it, and a notice says that more may exist.
- **Date counts are ranked by the server.** openFDA sends every day oldest first, so its first rows are the oldest dates, not the largest counts.
- **`interval` rolls days up by month, quarter, or year, in time order, keeping the newest periods.** An empty period between two others is 0, which is exact because openFDA sends every day with records. None is added beyond either end, since the bounds are the caller's to know.
- **Stray future dates are explained.** One can push the whole window past today, so the notice offers the caller's search with an upper bound of today, but only when a day on or before today has records.
- **A period that is still open is marked partial**, with the newest date counted in it, because records can stop months before the dataset's update date.
- **A tally that matched records with no value for the field is empty, not an error.**
- **Rows with no value or no numeric count are left out, and the notice says how many.**
- **Counting a per-record identifier is allowed with a notice.** The catalog marks 15 such fields, `safetyreportid` among them. The notice points to the search tool's total, which is what the caller usually wants.
- **A truncated staged table points here**, since a `GROUP BY` over it describes only the staged rows.

---

## Decisions: labels

A label page is one or more documents, so `openfda_get_drug_label` is sized by section. The size limit is the framework's `outlineOnOverflow` budget, 24,000 bytes. That helper measures string length, so a page of non-ASCII text can pass it and still exceed 24,000 UTF-8 bytes.

- **A page over the budget returns an outline by default:** every section with its size, plus how to ask for them with `sections`. A complex prescription label runs 5–10 times over. Cutting only `content[]` was rejected because it would hide data that `structuredContent` shows.
- **An outline names its records.** Section sizes are summed across the page, so `page_labels` lists each label's identity, original-packager flag, and own size, and a caller can re-read one by `set_id`.
- **The suggested re-call is measured.** A section's cost depends on `limit`, so the notice names the largest section that fits at this page's record count. It skips the most expensive one and the metadata every reply carries. When metadata alone fills the budget (about 31 KB for 40 metformin labels), it says to lower `limit`.
- **A `sections` selection over the budget is returned whole with its size.** The caller chose it, and a shortened payload would look complete.
- **An unknown section name is reported**, because a typo and an absent section otherwise look the same.
- **A search that leaves labels unread names two routes to the original packager's:** the `openfda.is_original_packager:true` filter and the profile's `spl_set_id`.
- **`*_table` sections render as Markdown tables in `content[]` and stay raw in `structuredContent`** (`spl-table.ts`). The markup is about 73% of their characters, and the raw string keeps the byte figures true. Markup that does not parse falls back to its text. The renderer is a small tokenizer in this repo, since no framework utility reads these tables without optional peer dependencies.
- **Prose sections get no markup pass**, since some hold literal angle brackets (`<E050800>`) that one would delete.

---

## Decisions: other search tools

- **One approvals tool serves five datasets.** They share every input and answer one kind of question, so a `dataset` selector replaces five near-identical tools. It defaults to Drugs@FDA. [Two are files FDA publishes](#decisions-datasets-read-from-fda-files).
- **An empty NDC Directory page names the NSDE search.** An 11-digit NDC, an unhyphenated one, and an ended package all miss in the Directory and are found in NSDE. An unhyphenated 10-digit NDC is ambiguous, because the padding zero can belong to any segment, so its three spellings are named. The match refuses a letter, digit, underscore, or hyphen on either side, which keeps it off dates, UPCs, and UUIDs.
- **A search on a masked animal brand name is explained, not rewritten.** Every record stores `MSK`, so a brand filter returns a zero that reads as a clean safety record. The description, the catalog, and the empty-result notice point to the ingredient name without `.exact`, and to the registration number. `content[]` labels the value as masked, and `structuredContent` keeps it.
- **Code meanings live in one module that the catalog also reads** (`drug-event-codes.ts`, `device-codes.ts`), so `openfda_describe_fields` and the rendered report cannot disagree. `content[]` shows the label beside the code, and every other surface keeps the raw code. A code FDA's reference leaves undefined, or labels twice, renders raw. Two of its misspellings are corrected (`049` oropharyngeal, `057` subconjunctival).
- **`format()` chooses a layout by record shape**, because it never sees the input. A device recall is recognized by `product_res_number`, a letter by `letter_date`, a REMS program by `rems_id`, a Purple Book presentation by `bla_number`, and an Orange Book product by a top-level `product_number`, which a presentation has too and so is asked last. Under the enforcement heading a device recall would print as unnumbered and unclassified.

---

## Decisions: datasets read from FDA files

Some answers are in no openFDA endpoint but in a CSV file on FDA's own site. The server reads the file, holds it in memory, and searches it itself (`src/services/fda-files/`). Figures are from 2026-12-28.

| Dataset | What only it answers | Records |
|:--------|:---------------------|--------:|
| `drug/purplebook` | Which biosimilars a biologic has, and which presentations are interchangeable. Also the 385 BLAs licensed by CBER, none of which is in Drugs@FDA | 2,261 presentations |
| `drug/rems` | Whether a drug has a REMS (a restricted-use safety program) in force, and what it requires. A label or a `REMS` supplement outlives the program | 342 programs |
| `device/ai-enabled` | Which authorized devices use AI. A 510(k) record has no such marker, and a search for AI words in `device_name` finds 90 of the 1,687 on the list that are in `device/510k` | 1,709 authorizations |

- **A file is a dataset of a search tool that exists, not a tool of its own.** Its records then page, project with `fields`, and stage as openFDA records do, with the same code: `OpenFdaService.query()` answers a file's name from the file, and everything above it is unaware. The names are this server's, and none is ever sent to `api.fda.gov`.
- **`openfda_count_values` does not take them.** Staging the search and grouping in SQL gives the same tally.
- **Every page states what its dataset cannot show** (`coverage` in `search-page.ts`), an empty page included. A blank exclusivity date read as "no exclusivity", or a moved REMS read as an ended one, is a wrong answer that looks complete.
- **A record carries an application number as Drugs@FDA spells it** (`BLA125057`, `NDA203479`), so it leads to the other datasets, labels, and recalls.

### Reading a file

- **A refusal is never read as an empty dataset.** `accessdata.fda.gov` turns away some `User-Agent` values, Bun's default among them, with a redirect to a page that answers 404. Followed, that is the answer for a month not posted yet. So redirects are not followed, any 3xx is a failure, and the header names this server and its version. An HTML body, a missing column, a row with too few or too many cells, and a file with no records fail too. Each is a retryable `upstream_error` that names the file.
- **Nothing is served past its lifetime.** A dataset stays in memory for six hours, and callers who need it at once share one load. When a refresh fails, the call fails: an old copy would answer "is there a REMS now" with the past.
- **The Purple Book reader starts at the current month and goes back up to six on a 404.** FDA posts a month between its 25th and the 14th of the next, and in late 2025 may have fallen three behind.
- **The Purple Book reader takes every way FDA has written a cell.** The format changes from month to month (23 files, January 2025 to November 2026), and a reader built on one month would misread another without failing:
  - BLA numbers lack their leading zeros in 11 months, and product numbers in 8. Both are padded, so a record keeps its identity.
  - Dates have two-digit years in 12 months, in some rows or all. A year is read only where one century fits. `13-Mar-24` is 1924 on 88 allergenic extracts, and the BLA numbers old enough for that (10xxxx) also have approvals from 2025 and 2026. Those cells keep FDA's text. Over all 12 months the rule gives no date in the wrong century and leaves about 90 of 2,200 unread.
  - A missing reference product is blank in some months and `N/A` in others. Both leave the field out.
- **`Exclusivity Expiration Date` is not a field.** FDA has left it blank on every row since January 2025. Searching it would answer "none", where the unknown-field error names the three exclusivity dates FDA fills.
- **A REMS row that names a program missing from the program file fails its file.** Dropped, it would hide a program. None does today, and no program lacks a version. Six have no product rows and come back without `products`.
- **A REMS flag in words the reader does not know fails the file.** Read as unknown, a change in how FDA writes its flags would leave every program without a status, and `status:current` would find none.
- **A REMS version date that is filled in and names no day fails the file.** The newest date decides the status and every requirement. With `13-Jun-25` on Clozapine's newest version, the answer would come from one of 2023, which still required certified pharmacies. A blank date is accepted.
- **So does any other cell that settles more than its own field.** On REMS these are a `VersionID` that has to order two versions of one day, and an application type or number that would join to a number Drugs@FDA does not have (`N021880`). In the Purple Book it is the BLA number, which also gives the century of the two-digit years in its row. A date shown as FDA wrote it settles nothing else, so it stays text.
- **A Purple Book whose last list is shorter than the one above it fails.** The first list is the month's changes (13 rows in November 2026) and the last every presentation (2,261), so swapped they would load the changes as the whole book. Taking the longer list was rejected: once a full list is cut short of the changes, it loads the changes.

### Searching a file

- **A query means here what it means on openFDA.** It goes through the same preparation, and the evaluator (`file-search.ts`) walks the tree `parseSearch` builds with the same reading of `AND`, `OR`, and `NOT`, so the notice about mixing them stays true.
- **What cannot be right is an error, not a zero.** openFDA answers an unknown field with no matches. Here it fails and lists the fields the dataset has. So do a regular expression, a range on a field that is not a date, a value on a date field that is no date, a boolean that is neither `true` nor `false`, and an unknown value on a field that takes only a few (`fewValues` in the catalog). `status:active` is FDA's own word for a program in force, and zero would read as "no REMS".
- **Words match in any letter case and without accents**, and split at every mark but a period or comma between two digits. That is openFDA's split, except that a period, an apostrophe, or an underscore between letters splits too: `Reddy` finds `Dr. Reddy's`.
- **`*` is matched without building a regular expression from caller text**, and a `search` holds at most 8,000 characters, since it runs without a pause. Unquoted words that are one value in a `field.exact:( … )` group stay one when a word holds a `*`, where openFDA splits there: `products.dosage_form.exact:(tablet, film*)` finds the film-coated tablets.
- **A page shares its records with every other call**, so nothing downstream may write to one.

### Whether a REMS is in force

The answer decides whether a caller is told a drug is restricted, and no single column gives it. The first row that applies wins:

| Test | `status` | Programs |
|:-----|:---------|---------:|
| `Inactive_Flag` is `Inactive` | `inactive` | 10 |
| newest version has `Released_Flag` | `released` | 224 |
| newest version has `Moved_to_Shared_System_Flag` | `moved to shared system` | 37 |
| newest version has `Current_Approved_Flag` | `current` | 71 |
| none, no version, or a blank flag on the way | left out | 0 |

- **It matches FDA's own lists, program by program:** 71 current, of them 58 with elements to assure safe use and 13 with a communication plan alone, and 224 released.
- **Each flag is wrong alone.** `Inactive_Flag` reads `Active` on released programs. `Current_Approved_Flag` stays set on ten whose products are all withdrawn.
- **The newest version is the one with the latest date, not the highest `VersionID`.** The two disagree on 128 programs. By number, Clozapine would still require certified pharmacies, a requirement FDA ended on 2025-06-13. The number settles two versions of one day, which no program has yet: among recent versions a later one has the higher number in 102 of 104 cases. The three versions with no date count as the oldest.
- **Released is asked before moved,** because Adempas moved to a shared program in 2022 and was released in 2026.
- **A moved program is neither ended nor in force by itself.** FDA's files do not name the program it moved to. Of the 35 that share an application number with one, 26 lead to a program that is current and 9 to one released since, so the page sends the caller back to search with `status:current`.

### The list of AI-enabled devices

- **It is incomplete, and every page says so.** FDA calls it not comprehensive. K252608 (AI-Rad Companion Prostate MR), K200899 (Quantib AI Node), and DEN250044 were decided inside its dates and are missing. "Not listed" read as "no AI" is the wrong answer to prevent, so the sentence is on full pages too, not only empty ones.
- **`meta.lastUpdated` is the newest decision date, never the date FDA posted the file.** This copy was posted 2026-12-09 and ends at 2026-09-30, so the posting date would claim ten weeks it does not cover, and a search of October would read as "none authorized". A row with a date the reader cannot read keeps FDA's text and stays out of this one, which can only make it older.
- **A record is an authorization, not a device.** BriefCase is listed 18 times under 18 numbers, and 1,709 records hold 1,407 names. A total counts authorizations.
- **`submission_number` is the only join.** Every `K` and `DEN` number is a `k_number` on `device/510k`, De Novo grants included, and `P130020/S005` splits into `pma_number` and `supplement_number` on `device/pma`. `company` differs from `applicant` on 467 of 1,687, and `panel` differs from `advisory_committee_description` in wording: `General and Plastic Surgery` against `General, Plastic Surgery`. Both stay as FDA wrote them, `Clinical Toxcicology` included.
- **U+0080 to U+009F are read as Windows-1252.** Some punctuation reached the UTF-8 file as the number it has in that encoding, so `EnSite™` arrives with a control character for the trademark sign. 38 rows hold at least one.
- **The pathway is `ai_enabled`, though FDA now writes "super intelligence".** Callers ask for AI. The description names the new term once.

---

## Decisions: rendering

Upstream and caller text goes into Markdown that agents read and copy from (`format-utils.ts`).

- **Table cells escape only what would change the rendering** (`escapeTableCell`). A blanket escape would corrupt text agents reuse, such as a column name like `recall_number` in their next query, or `p<0.05`. A web address that Markdown parsers link whole is left alone, because a backslash inside it would end up in the link. An address that needs an escape has its opener escaped instead, so it renders as plain text.
- **Record values on a line are flattened to one line and protected with code spans where Markdown would alter them.** A barcode such as `*+M405M163I*` would otherwise lose its asterisks. Ordinary identifiers and links stay as they are, and `structuredContent` keeps the source value.
- **Caller text in prose is a code literal, never backslash-escaped** (`codeLiteral`). In a Lucene query `\*` is a literal asterisk, so an escaped query copied out of a notice would mean something else: `openfda.brand_name:*cillin*` matches 566 labels, and the escaped form none. Label prose and letter text use code literals too. A table cell cannot, since GFM splits on `|` even inside a code span.

---

## Decisions: DataCanvas staging

`stage: true` on any of the eight multi-row search tools also loads the match into a DuckDB table for SQL (`src/services/openfda/canvas-spill.ts`). It needs `CANVAS_PROVIDER_TYPE=duckdb`, which is the default and does not run on Cloudflare Workers. Without `stage`, a search costs the same requests as on a server with no canvas.

- **The inline page is the same whether or not the call stages.** `limit`, `skip`, `fields`, and the left-out paths shape only that page. The table always gets whole records.
- **Passing a `canvas_id` implies staging**, so successive searches collect on one canvas and can be joined.
- **Every staging text names `openfda_dataframe_describe` before `openfda_dataframe_query`.** The inline page shows nested blocks that are not columns, so SQL written from it fails.

### The drain

- **The drain stops at about 16 MB, the end of the match, 50 s, or a page that fails.** The byte budget becomes a row cap from a 100-row probe. A flat row cap would starve small records or stall on large ones. `staged_rows` against `meta.total` shows how much landed, and `truncated_by` names what stopped it.
- **The 50 s covers drain pages only.** The probe and the inline page are what a plain search already spends, so a deadline over them could fail a call that would have worked. The worst case is a shorter table.
- **`search_after` is used only past 25,000 rows.** A smaller drain walks by `skip`, which has fewer ways to fail.
- **A failed page never fails the call.** Under 25,000 rows a failed continuation goes on by `skip`, with the page a `skip` walk would have read. When that page fails too, or the walk is already past 25,000, the drain ends as `upstream_error`. The caller keeps the inline page and every row staged so far, and the notice gives the reason and says to repeat the call. Only the probe and the inline page, read before the drain, can fail it.

### Tables

- **A table has one nullable column per top-level field its endpoint returns, fixed per endpoint.** Columns read off the matched rows would not `UNION ALL` with the next staging, and a missing field could not be reached by SQL. Scalars are `VARCHAR`, since openFDA returns most values as strings, and nested values are `JSON`. The true or false fields of `drug/rems` are `BOOLEAN`.
- **Enforcement reports and device recalls stage different columns.** A shared list would drop a device recall's identity and status.
- Reading the columns correctly takes these facts:
  - No adverse-event table has an `openfda` column. Read it from `patient` (`$.drug[N].openfda`) or `device` (`$[N].openfda`).
  - On device events test `= ''`, not `IS NULL`.
  - `reportduplicate` on a drug event is an object on some reports and an array on others.
  - `code_info || coalesce(more_code_info, '')` rebuilds an enforcement report's whole lot list.
  - A shortage's `therapeutic_category` is one comma-joined string. No category name holds a comma.
  - A letter's `application_number` and `approver_center` are lists, and `letter_date` stays `MM/DD/YYYY`.

### SQL and deletion

- **SQL failures use this tool's own reasons.** The framework's gate allows only `SELECT` and words its refusals for canvas code. They are mapped to `invalid_query` and `missing_table`, with recovery text that names the tools. A `FROM`-clause `UNNEST` is steered to the `SELECT`-list form, and a failed `CAST` to `TRY_CAST`.
- **A result is capped at the canvas row limit, 10,000 by default, and says so.** `truncated` marks a cut result, and the notice points to `ORDER BY` with `LIMIT` and `OFFSET`.
- **System catalogs are denied.** The gate matches names, so an alias spelled like one is refused as well, and the message says to rename it.
- **`openfda_dataframe_drop` is off by default.** A `canvas_id` is the only access control, so any holder could delete another caller's table. Staged tables otherwise expire with the canvas.

---

## Decisions: local bulk mirror

The mirror (`src/services/openfda/mirror/`) serves some lookups from openFDA's bulk downloads. It is off by default, and with it off the service is the live client and nothing else. It exists because bulk and repeated lookups use up the daily quota, and a 429 blocks every tool. The downloads have the API's own record schema.

### What it answers

- **Exact-key lookups only.** openFDA tokenizes and orders results in Elasticsearch, and a local index would diverge on counts and order in ways a caller cannot see. The gate (`query.ts`) needs all four of these:
  1. The search is one quoted `field:"value"` term.
  2. The field is a declared key and the value has its canonical spelling, case included. Anything else routes live, where it may match.
  3. There is no `count`, `sort`, `skip`, or `search_after`.
  4. The value matches exactly one record.
- **A match of several records routes live, even when it would fit the page.** openFDA returns them in its own index order, which the downloads do not contain. That costs little: 98.6% of `product_ndc` and 69.2% of `event_id` values match one record.
- **Counts are never mirrored.** A stale or partial mirror would return a plausible tally with no sign that it is incomplete.
- **A lookup that matches nothing goes to the API by default**, as does one on a cold or failing store. A mirror one refresh behind cannot tell a new record from a missing one. `OPENFDA_MIRROR_FALLBACK_LIVE=false` turns this off for a deployment that must not spend quota.
- **`meta.lastUpdated` is the download's own date**, which can differ from the live API's. Reporting the live one would misstate how old the data is.

### What it holds

| Dataset | Primary key | Other key |
|:--------|:------------|:----------|
| `drug/label` | `id` | `set_id` |
| `drug/ndc` | `product_id` | `product_ndc` |
| `drug/enforcement` | `recall_number` | `event_id` |
| `drug/drugsfda` | `application_number` | |

Every other endpoint routes live. `drug/event` and `device/event` are left out for their size and device data for the licensing reason below. The rest, `drug/shortages` included, have a download that the mirror does not read.

**GMDN carve-out.** openFDA data is public domain (CC0) with one exception. GMDN term codes, names, and definitions are licensed from The GMDN Agency, and redistributing them or using them for AI training needs a separate licence. They are in `gmdn_terms[]` on `device/udi`. `device/classification` carries none: its `definition` is the regulation's identification text. Live `device/udi` records lose the block where openFDA's answer enters the service (`gmdn-terms.ts`), so no page, staged table, or log can hold it. It is not a path left out by default, because `include` returns those. A sort on it is refused, because openFDA links the next page by the last record's sort value and `next_cursor` would carry the term. A `search` on it still filters, and `openfda_count_values` still tallies it.

- **No device dataset is mirrored.** `MIRRORED_ENDPOINTS` is a closed list of four drug datasets. Adding `device/classification` is a licensing decision that has not been made, and `device/udi` needs the licence first.
- **Every ingested record is also checked for a GMDN key, and one aborts the sync** (`assertNoGmdnContent`). A schema change upstream then fails loudly instead of writing licensed content to disk.

### Sync and lifecycle

- **`init` and `refresh` both read every partition**, because openFDA publishes no incremental feed. A refresh is skipped when the export date has not advanced. Rows from an older export are deleted only after a complete pass, and the export date is saved last, so an interrupted run never looks finished.
- **The download is streamed and read strictly** (`bulk-stream.ts`). A partition unpacks to hundreds of megabytes, and a lenient parse of an unexpected archive would leave a mirror with missing records.
- **Each dataset has its own SQLite file**, since the framework keeps one sync state per database. Each row holds the original record, so a mirrored answer returns the API's JSON. A record with no primary key cannot be looked up and is skipped.
- **`init` runs out of band** (`bun run mirror:init`), never at startup, because a first harvest can take hours. The scheduled refresh skips a dataset that was never initialized or that another process is syncing.
- **The schedule runs on HTTP only.** A stdio server lives as long as its client, so its operator runs `bun run mirror:refresh`.
- **A mirror keeps serving during a refresh and after a failed one.** Shutdown stops a refresh and waits for it before the files close, and the next run resumes it.

---

## Decisions: errors

Each tool declares its reasons with recovery text. The rules below are about how openFDA's replies map to them.

| openFDA's reply | What the server does |
|:----------------|:---------------------|
| 404 `No matches found!` | Returns an empty result with guidance |
| 404 `Nothing to count` | `not_aggregatable`, or an empty tally when the field does count |
| 400 `Sorting allowed by non-analyzed fields only`, or a 5xx naming one of the request's sort keys | `not_sortable` |
| 400 otherwise, or a 5xx carrying a query exception | `query_error`, not retried |
| 5xx `illegal_argument_exception` on a count | `not_aggregatable` |
| 414 | `query_too_long`, not retried |
| 429 | `rate_limited`, retried |
| 401, 403 | `unauthorized` or `forbidden`, not retried; `openfda_drug_profile` fails the whole call instead of listing sections as degraded |
| Any other 5xx, or a 200 that is not openFDA JSON | `upstream_error`, retried |

- **A 5xx is not always an outage.** openFDA reports syntax and field errors as 5xx with the exception's name in `error.details`. Those fail the same way every time, so they are not retried. Its generic "Check your request and try again" also comes with real outages, so that text decides nothing.
- **An empty page at a `skip` or cursor is checked once.** openFDA answers past the end and no match alike, so one `limit=0` request finds the real total. It gets a single attempt. If it fails, the page returns at once with `meta.totalUnverified`.
- **A count on a cataloged field with no countable form is rejected even when the search matched nothing**, since an empty tally would suggest that the field counts.
- **A refusal is `not_sortable` only when it names one of the request's own sort keys.** Any other stays `query_error`.
- **One call settles within 50 s**, retries included. Four 15 s attempts with backoff would outlast the 60 s MCP SDK clients allow, and the caller would see a transport timeout instead of the reason. A `Retry-After` that does not fit fails at once.
- **Query length is not checked in advance for openFDA.** The limit applies to the encoded request, so HTTP 414 is the test. A file dataset [checks its own](#searching-a-file).
- **openFDA's own words are passed on.** `error.details` is preferred and used as sent. `error.message` is HTML-escaped and is decoded once, so an echoed query reads as it was written. An HTML page contributes only its title.
- **A `skip` refusal is matched at the start of the message**, since a refused search echoes the caller's text and could contain `25000`.

---

## References

- [openFDA API](https://open.fda.gov/apis/) · [query syntax](https://open.fda.gov/apis/query-syntax/) · [authentication and rate limits](https://open.fda.gov/apis/authentication/)
- [Drug adverse event fields](https://open.fda.gov/apis/drug/event/searchable-fields/)
- [Bulk downloads](https://open.fda.gov/data/downloads/) · [license: CC0 with the GMDN exception](https://open.fda.gov/license/)
- [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)
