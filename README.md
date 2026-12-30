<div align="center">
  <h1>@cyanheads/openfda-mcp-server</h1>
  <p><b>Search FDA adverse events, recalls, drug labels, approvals, shortages, NDCs, and device clearances via MCP. STDIO or Streamable HTTP.</b>
  <div>15 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.13.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/openfda-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/openfda-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/openfda-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/openfda-mcp-server/releases/latest/download/openfda-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22openfda-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fopenfda-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://openfda.caseyjhand.com/mcp](https://openfda.caseyjhand.com/mcp)

</div>

---

## Overview

FDA data on drugs, food, cosmetics, devices, tobacco, and veterinary products from the openFDA public API, plus the Purple Book, REMS programs, and FDA's list of AI-enabled devices, read from files FDA publishes. Search adverse events, recalls, drug approvals (Drugs@FDA, the Orange Book, Complete Response Letters, biologics with their biosimilar and interchangeable status, REMS programs), drug shortages, device clearances and classifications, AI-enabled devices, and tobacco problem reports; look up a device by its barcode (UDI) or model number; look up NDC codes and drug labels; count a field's values on any openFDA endpoint. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above. Ships the `openfda-guide` agent skill (`skill://openfda-guide/SKILL.md`), which MCP clients read for the checks to make before calling a record absent or comparing counts, where each identifier comes from, and how to join records across endpoints.

### Tools

| Tool | Description |
|:---|:---|
| `openfda_drug_profile` | Profile one drug by name: identity, label highlights, adverse events, recalls, approval, and shortage status |
| `openfda_search_adverse_events` | Search adverse event reports across drugs, food, devices, and cosmetics |
| `openfda_search_animal_events` | Search adverse event reports for veterinary drugs and devices |
| `openfda_search_drug_shortages` | Search FDA drug shortage records by status, therapeutic category, ingredient, or company |
| `openfda_search_tobacco_reports` | Search problem reports for tobacco products, e-cigarettes, and vaping devices |
| `openfda_search_recalls` | Search enforcement reports and recall actions across drugs, food, and devices |
| `openfda_count_values` | Count a field's values on any openFDA endpoint, ranked, or by month, quarter, or year |
| `openfda_describe_fields` | List the searchable field paths of an openFDA endpoint or FDA data file, grouped by category |
| `openfda_get_drug_label` | Look up FDA drug labeling (package inserts / SPL documents) |
| `openfda_search_drug_approvals` | Search Drugs@FDA applications (NDA, ANDA, BLA), Orange Book patents and exclusivities, Complete Response Letters, Purple Book biologics and biosimilars, and REMS programs |
| `openfda_search_device_clearances` | Look up a device by barcode (UDI) or model number, or search 510(k) clearances, PMA approvals, product classifications, and FDA's AI-enabled devices |
| `openfda_lookup_ndc` | Look up drugs in the NDC (National Drug Code) Directory or the NSDE package file |
| `openfda_dataframe_describe` | List tables and column schemas staged on a DataCanvas |
| `openfda_dataframe_query` | Run read-only SQL over a result set staged on a DataCanvas |
| `openfda_dataframe_drop` | Delete one table staged on a DataCanvas (opt-in, off by default) |

## Capability reference

### `openfda_drug_profile` <sub>tool</sub>

- One `drug` name, brand or generic. `identity` and `label` come from an original packager's label when one matches, else from another matching label; with no label, `identity` comes from the NDC Directory. `meta.resolvedVia` is `label`, `ndc`, or `none`
- `approval` is the best match among the name's Drugs@FDA applications. When its `applicationNumber` differs from `identity.application_number`, `label` and `approval` describe different products
- `recalls` lists the newest 5 of `recalls_total`. The search uses `meta.fanOutKey`, usually the ingredient, and can also match the typed brand in the product description. Check `product` before attributing a recall to a brand or dosage form
- `shortage` shows one record beside its match `total` and `statusCounts`. It uses `meta.shortageKey` when present, otherwise `meta.fanOutKey`. For Primatene Mist, recalls cover epinephrine while the shortage search keeps `EPINEPHRINE INHALATION`. Check `product` and `presentation` for the form and strength
- A section that matched nothing is `null` (`recalls` is empty). One whose lookup failed or ran past the 50-second deadline is also in `degraded[]` with its `reason`, and is unknown rather than absent
- The call as a whole fails as `blank_drug_name` when the name has no ASCII letter or digit, as `query_too_long` when every section failed on HTTP 414, and on a rejected API key

---

### `openfda_search_adverse_events` <sub>tool</sub>

- `category` (`drug`, `food`, `device`, `cosmetic`) selects the endpoint and its record schema; `limit` defaults to 5 (cap 25) for drug, 25 (cap 1000) for food and cosmetic, 10 (cap 175) for device
- Each category has its own received-date field to sort on: `receivedate` (drug), `date_created` (food), `date_received` (device), `initial_received_date` (cosmetic). Another category's field fails as `not_sortable`
- Drug reports leave out `patient.drug.openfda`, most of a page's bytes; `include` returns it
- Text output labels the coded drug-report fields (`elderly (6)`, `via oral (048)`); structured output keeps the bare codes

---

### `openfda_search_animal_events` <sub>tool</sub>

- Optional `search` on fields such as `animal.species`, `drug.active_ingredients.name`, `reaction.veddra_term_name`, or `serious_ae`; `limit` defaults to 25 (cap 450)
- FDA masks brand and manufacturer names as `MSK` on every record, so search by active ingredient; `drug.manufacturer.registration_number` narrows to one approval
- Records carry the animal's species, breed, age, and weight, the drug and route, VeDDRA reaction terms, and the outcome

---

### `openfda_search_drug_shortages` <sub>tool</sub>

- Optional `search` on `status` (`Current`, `To Be Discontinued`, `Resolved`), `therapeutic_category`, `generic_name`, or `company_name`; `limit` defaults to 25 (cap 1000)
- Usually one record per package; a few packages have two, sometimes one `Current` and one `To Be Discontinued`. Dates are stored `MM/DD/YYYY` and searched as `YYYY-MM-DD`
- The `openfda` block, on records openFDA linked to a product, carries the `brand_name`, `product_ndc`, and `rxcui` that lead to `openfda_get_drug_label` and `openfda_lookup_ndc`

---

### `openfda_search_tobacco_reports` <sub>tool</sub>

- Optional `search` on `tobacco_products`, `reported_health_problems`, `reported_product_problems`, or `nonuser_affected`; `limit` defaults to 25 (cap 1000)
- Reports list the products, health problems, and product problems, each with its count (`number_tobacco_products`, `number_health_problems`, `number_product_problems`)

---

### `openfda_search_recalls` <sub>tool</sub>

- `category` (`drug`, `food`, `device`) and `endpoint`: `enforcement` (default) or `recall` (devices only; another category fails as `recall_endpoint_non_device`). `limit` defaults to 25 (cap 1000) for drug and food enforcement, 10 (cap 125) for device enforcement, 10 (cap 50) for device recall
- Enforcement records carry `recall_number`, `classification` (Class I, II, or III), and `status`; device recall records carry `product_res_number` and `recall_status`, with no hazard class
- `search` on `code_info` finds a recall by lot number or device barcode; no match does not clear the item
- Device records leave out their lot lists (`code_info`, `more_code_info`), and device recalls also `openfda.k_number`, `openfda.fei_number`, and `openfda.registration_number`; `include` returns them

---

### `openfda_count_values` <sub>tool</sub>

- `endpoint` (any of the 24 openFDA endpoints), the `count` field, and an optional `search` to narrow the records; returns the top `limit` terms, 100 by default (cap 1000), ranked by count. A field openFDA can't count fails as `not_aggregatable`
- On `device/udi`, a barcode on `identifiers.id` is sent in the form stored
- `interval` (`month`, `quarter`, `year`) turns a date field into a series in time order, keeping the newest `limit` periods and flagging one still in progress. Without it, a date field returns its busiest days first; on any other field, `interval` fails as `interval_requires_date_field`
- `truncated` says more terms exist past `limit`. At 1000 terms on a non-date field openFDA can't show whether more exist, and a notice says so

---

### `openfda_describe_fields` <sub>tool</sub>

- `endpoint`: the 24 that `openfda_count_values` accepts, plus `drug/purplebook`, `drug/rems`, and `device/ai-enabled`. Reads a built-in catalog, so it makes no request
- Each field has its `path`, `type`, a note, `countAs` and `sortAs` (the form openFDA counts or sorts on, `null` when it can't), and `letterCase` (the case a value matches in); `queryTips` covers search syntax

---

### `openfda_get_drug_label` <sub>tool</sub>

- Required `search` on fields such as `openfda.brand_name`, `openfda.generic_name`, `openfda.manufacturer_name`, or `set_id`; `limit` defaults to 5 (cap 1000)
- A page over 24,000 bytes, which one prescription label usually exceeds, returns `kind: "outline"`: the section names and sizes, with `page_labels` naming each label. Call again with `sections` for the text, which comes back whole whatever its size
- A brand search also matches repackagers' copies of a label; add `AND openfda.is_original_packager:true` to keep the original packager's
- Text output renders `*_table` sections as Markdown tables; structured output keeps the SPL markup

---

### `openfda_search_drug_approvals` <sub>tool</sub>

- `dataset: "drugsfda"` (default) searches Drugs@FDA applications, each with its sponsor, products, and full submission history, on fields such as `products.brand_name` or `sponsor_name`; `limit` defaults to 10 (cap 375)
- `dataset: "orangebook"` searches Orange Book products, one record per strength, with patents and exclusivities, on `products.brand_name`, `patents.patent_number`, or `exclusivity.exclusivity_code`; `limit` defaults to 25 (cap 1000)
- `dataset: "crl"` searches the Complete Response Letters FDA has published, on `application_number`, `company_name`, or `text`; `limit` defaults to 5 (cap 75)
- `dataset: "purplebook"` searches FDA's Purple Book of licensed biologics, one record per presentation, with biosimilar or interchangeable status, reference product, and exclusivity dates, on `proper_name`, `ref_product_proprietary_name`, or `license_type` (`"351(k)"` covers biosimilars and interchangeables); `limit` defaults to 25 (cap 1000). A missing exclusivity or first-licensure date does not mean there is none
- `dataset: "rems"` searches REMS safety programs, ended ones included, with status, requirements, goals, and products, on `products.trade_name`, `products.established_name`, or `status`; `limit` defaults to 10 (cap 1000). A program moved to a shared system may have ended since, so search the drug again with `status:current`
- Each dataset spells an application number its own way: `NDA210274` in Drugs@FDA, `NDA 210274` in a letter, `products.application_number:"210274"` with `products.application_type:"N"` in the Orange Book (`"A"` for an ANDA), and the Drugs@FDA form in `application_number` on `purplebook` (`BLA125057`) and `products.application_number` on `rems`
- Drugs@FDA records leave out review-document links (`submissions.application_docs`), and letters leave out their `text`; `include` returns them

---

### `openfda_search_device_clearances` <sub>tool</sub>

- `pathway` (`510k`, `pma`, `classification`, `ai_enabled`, or `udi`) and an optional `search`; the first three take `applicant`, `product_code`, `advisory_committee_description`, or `openfda.device_name`. `limit` defaults to 10 (cap 175) for 510(k), 25 (cap 575) for PMA, 25 (cap 600) for classification
- `pathway: "udi"` searches the device identifier database, one record per device version with its barcode numbers, sizes, MRI safety, and submission numbers, on `identifiers.id`, `version_or_model_number`, or `catalog_number`; `limit` defaults to 25 (cap 575). `identifiers.id` takes a whole GS1, HIBCC, or ICCBBA scan, or the number typed without leading zeros, in printed parts, or in lowercase. GMDN terms are left off every record, since they are licensed from The GMDN Agency
- `pathway: "ai_enabled"` searches FDA's list of AI-enabled devices on `device_name`, `company`, or `panel`; `limit` defaults to 25 (cap 1000). `submission_number` leads to the full record on `510k` or `pma`. The list is not complete, so a device missing from it may still use AI
- 510(k) records carry `k_number`, `device_name`, and `decision_date`; PMA records carry `pma_number`, `supplement_number`, and `trade_name`
- Classification has one record per product code: `product_code`, `device_name`, `device_class`, `regulation_number`, and `submission_type_id`, the submission the device type requires (`4` is 510(k) exempt)
- 510(k) and PMA records leave out `openfda.registration_number` and `openfda.fei_number`; `include` returns them

---

### `openfda_lookup_ndc` <sub>tool</sub>

- `dataset: "ndc"` (default) is the NDC Directory: currently listed products with their ingredients and packaging. Search `product_ndc`, `brand_name`, `generic_name`, `labeler_name`, or `active_ingredients.name`
- `dataset: "nsde"` is the NDC SPL Data Elements file: one row per package, ended packages included. Use it for an 11-digit NDC (`package_ndc11:"00093171201"`) or a package that has left the Directory
- `search` is required (`ndc` and `query` are accepted for it); `limit` defaults to 25 (cap 1000)

---

### `openfda_dataframe_describe` <sub>tool</sub>

- Takes the `canvas_id` a staged search returned; lists each table's name, kind, row count, and columns with their DuckDB types
- Fails as `canvas_disabled` when `CANVAS_PROVIDER_TYPE=none`, or `canvas_not_found` when the canvas has expired or never existed. On an HTTP server with `MCP_AUTH_MODE=none`, a canvas idle for 10 minutes can also be replaced once the canvas cap is reached

---

### `openfda_dataframe_query` <sub>tool</sub>

- `canvas_id` and one read-only `SELECT` in `query`; DDL, DML, `COPY`, file readers, and lateral `UNNEST` are rejected. Scalars are stored as text (`CAST` for math), REMS true or false fields as `BOOLEAN`, and nested blocks as JSON columns
- Rows stop at the canvas row limit; `truncated: true` means page on with `ORDER BY` plus `LIMIT` and `OFFSET`
- Fails as `canvas_disabled`, `canvas_not_found`, `missing_table`, `invalid_query`, or `query_out_of_memory`

---

### `openfda_dataframe_drop` <sub>tool</sub>

- Off by default: set `OPENFDA_DATAFRAME_DROP_ENABLED=true` to enable it; until then it is absent from `tools/list`
- `canvas_id` and a `table` name from `openfda_dataframe_describe`; deletes that table and returns `remaining_tables`, leaving the rest of the canvas in place
- Fails as `canvas_disabled`, `canvas_not_found`, or `missing_table`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

openFDA-specific:

- One client for all 24 openFDA endpoints. It retries rate limits, 5xx errors, and timeouts, and gives each request 50 seconds, retries included
- The Purple Book, REMS, and the AI-enabled device list are in no openFDA endpoint. The server reads them from files FDA publishes, with its own `User-Agent` and no key, holds them in memory for six hours, and searches them itself
- `search` takes openFDA's own syntax, `field:value` clauses over the dotted paths `openfda_describe_fields` lists (`query` is accepted for `search`). `AND` and `OR` have no precedence, so a query with both needs parentheses
- Query repair: a slip with only one sensible reading is fixed before the search runs (lowercase `and` between two clauses, single or curly quotes, `1/20/2024`, a lowercase value where openFDA stores capitals). In `field:(a and b)` on five fields that list several values per record, `and` can be `AND` or part of one stored name: the search asks for both, and the notice gives each alone. A search that can't run, such as one with an unclosed quote or a refused character, fails as `malformed_search` and says what to write instead
- Paging: `limit` above an endpoint's cap returns the cap with a notice, and `skip` runs to openFDA's 25,000-record ceiling. To read past it, start at `skip` 0 and pass each page's `next_cursor` as `cursor`
- With neither `search` nor `sort`, a search tool returns its newest records first. Drugs@FDA goes by an application's latest submission, and device classifications have no date to sort on
- `fields` cuts each record to the paths you name. Without it, the heaviest endpoints leave their largest fields out and name them in `omitted_fields`, and `include` returns them
- Each clause is tested against a whole record, so two clauses on one array (a report's `patient.drug`, an application's `submissions`) can be met by different entries. A search or count that does this carries a notice with the SQL that requires one entry
- `stage: true` on an `openfda_search_*` tool or `openfda_lookup_ndc` also loads the match into a DataCanvas table for SQL, and `canvas_id` adds a table to the same canvas so results can be joined
- An optional [local bulk mirror](#local-bulk-mirror) answers exact-key lookups without spending API quota

Agent-friendly output:

- The query as sent: `effectiveQuery` echoes the search after any repair, and `notice` says what changed or how the query will be read
- Disclosed cuts: `omitted_fields` lists what a record left out, and a staged table reports `staged_rows` against the match total, with `truncated_by` naming what stopped it (`size_budget` at about 16 MB, `time_budget`, `row_ceiling`, `upstream_end`, or `upstream_error`)
- Typed failures: callers branch on `error.data.reason` (`rate_limited`, `query_error`, `query_too_long`, `not_aggregatable`) instead of parsing messages
- Empty-result guidance: a search with no match suggests broader terms or the endpoint's own product-name field, and names a clause whose letter case may be the cause

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http openfda-mcp-server https://openfda.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add openfda-mcp-server -- npx -y @cyanheads/openfda-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "openfda-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/openfda-mcp-server"]
    }
  }
}
```

No API key is needed. A free [openFDA API key](https://open.fda.gov/apis/authentication/) set as `OPENFDA_API_KEY` raises the limit from 1K to 120K requests per day. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `OPENFDA_API_KEY` | Free API key from [open.fda.gov](https://open.fda.gov/apis/authentication/); raises the daily limit from 1K to 120K requests. | none |
| `OPENFDA_BASE_URL` | openFDA API base URL override, for a proxy or mock. The FDA data files are not read through it. | `https://api.fda.gov` |
| `OPENFDA_CLAMP_LIMITS` | Clamp a `limit` above its endpoint's cap to the cap, with a notice; `false` rejects it and advertises the cap as the schema `maximum`. | `true` |
| `OPENFDA_BLANK_AS_UNSET` | Treat an empty string `""` on an optional input as omitted (with a notice when `search` is `""`; whitespace-only strings stay rejected); `false` rejects `""`. | `true` |
| `OPENFDA_MIRROR_ENABLED` | Answer exact-key lookups from the [local bulk mirror](#local-bulk-mirror). | `false` |
| `OPENFDA_MIRROR_PATH` | Directory holding one SQLite file per mirrored dataset. | `./data/openfda-mirror` |
| `OPENFDA_MIRROR_REFRESH_CRON` | Cron expression for the in-process mirror refresh (HTTP transport only). | none |
| `OPENFDA_MIRROR_FALLBACK_LIVE` | Fall back to the live API when the mirror is cold, missing the record, or failing. | `true` |
| `OPENFDA_MIRROR_REFRESH_TIMEOUT_MS` | Time allowed to harvest one dataset, scheduled or from the CLI, before it is aborted, in ms. | `21600000` (6h) |
| `OPENFDA_MIRROR_BASE_URL` | Host serving the bulk download manifest (`download.json`). | `https://api.fda.gov` |
| `CANVAS_PROVIDER_TYPE` | DataCanvas staging and SQL. `none` disables them; dataframe tools remain listed and return `canvas_disabled`. | `duckdb` |
| `OPENFDA_DATAFRAME_DROP_ENABLED` | Enable `openfda_dataframe_drop`, which deletes a staged table. Needs `CANVAS_PROVIDER_TYPE=duckdb`. | `false` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

The Claude Desktop bundle (`.mcpb`) runs with DataCanvas and the local mirror off, since it ships neither the DuckDB nor the SQLite native module. Use npm or Docker for either.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

### Local bulk mirror

With `OPENFDA_MIRROR_ENABLED=true` the server keeps a local SQLite copy of four openFDA bulk dumps (`drug/label`, `drug/ndc`, `drug/enforcement`, `drug/drugsfda`). Only exact lookups are answered locally: one quoted `field:"value"` clause holding a whole `id`, `set_id`, `product_id`, `product_ndc`, `recall_number`, `event_id`, or `application_number`, with no `count`, `sort`, `skip`, or `cursor`, that matches one record. Everything else goes to the API.

The initial harvest runs separately, never at startup:

```sh
bun run mirror:init                  # all four datasets
bun run mirror:init drug/enforcement # one dataset
bun run mirror:status                # sync state per dataset
bun run mirror:verify                # integrity check + row counts
bun run mirror:refresh               # re-harvest datasets whose dump has advanced
```

A refresh re-reads the whole dump, and server shutdown stops a refresh in progress; the next refresh resumes it. Set `OPENFDA_MIRROR_REFRESH_CRON` to run it in-process on the HTTP transport; on stdio, run `bun run mirror:refresh` from the host. A mirrored response's `meta.lastUpdated` is the served dump's stamp, which can differ from the live API's.

On Node, install the optional `better-sqlite3` peer dependency (Bun uses its built-in `bun:sqlite`). `OPENFDA_MIRROR_REFRESH_CRON` also needs the optional `node-cron` peer dependency, which the Docker image leaves out; without it the server fails at startup.

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/openfda-mcp-server.git
  cd openfda-mcp-server && bun install
  cp .env.example .env   # optionally set OPENFDA_API_KEY and the mirror or canvas options
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/openfda-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/openfda-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/openfda-mcp-server:latest"]`. To build locally, `docker build -t openfda-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them. To keep a mirror harvest across container replacement, mount a volume over `/usr/src/app/data/openfda-mirror`.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: tool registration, service setup, mirror refresh wiring. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/definitions` | Tool definitions (`*.tool.ts`), fifteen in all. |
| `src/mcp-server/tools` | Shared tool helpers: field catalog, input schemas and guards, the `search` pipeline, cursor tokens, formatters, SPL table rendering. |
| `src/services/openfda` | openFDA API client (retry, deadline, error normalization), record projection, canvas staging. |
| `src/services/fda-files` | Datasets read from files FDA publishes (Purple Book, REMS, AI-enabled devices): download, parsing, cache, search. |
| `src/services/openfda/mirror` | Opt-in local bulk mirror: dataset registry, dump reader, harvester, mirror-or-live gate, refresh schedule. |
| `src/services/canvas` | DataCanvas accessor for staging and SQL. |
| `scripts/openfda-mirror.ts` | Mirror lifecycle CLI behind the `mirror:*` scripts. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |
| `skills/` | The published `openfda-guide` agent skill, served over MCP and shipped in the package, the `.mcpb` bundle, and the Docker image. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging
- Register new tools in the barrel at `src/mcp-server/tools/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate a field openFDA didn't return

## Data attribution

Data comes from [openFDA](https://open.fda.gov), a U.S. Food and Drug Administration service, except three datasets read from files FDA publishes: the [Purple Book](https://purplebooksearch.fda.gov/) monthly data file and the [REMS@FDA](https://www.accessdata.fda.gov/scripts/cder/rems/index.cfm) data files, both on `accessdata.fda.gov`, and the list of AI-enabled devices on `fda.gov`. Under the [openFDA license](https://open.fda.gov/license/) openFDA data is dedicated to the public domain under CC0 1.0, with one exception: GMDN® device nomenclature terms (Term Code, Term Name, and Term Definition, carried by `device/udi` records) are licensed from The GMDN Agency, and redistributing them or using them to train AI requires a separate license from the Agency. `openfda_search_device_clearances` removes `gmdn_terms` from the `device/udi` records it returns.

That is why the local mirror covers drug datasets only. `device/classification` and every other device endpoint are excluded from it, and the ingester rejects any record carrying a GMDN-bearing field rather than writing it to disk.

FDA does not endorse this project. Do not rely on openFDA to make decisions regarding medical care.

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
