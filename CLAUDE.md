# Agent Protocol

**Server:** openfda-mcp-server
**Version:** 0.13.1
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0 (via the framework)
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

> **Design doc:** `docs/design.md` says what the server is for, which tool covers what, how the openFDA API behaves, and why each area is built the way it is. Read it before adding or changing a tool.

---

## What's Next?

When the user asks what to do next, what's left, or needs direction, suggest relevant options based on the current project state:

1. **Re-run the `setup` skill** — ensures CLAUDE.md, skills, structure, and metadata are populated and up to date with the current codebase
2. **Run the `design-mcp-server` skill** — if the tool/resource surface hasn't been mapped yet, work through domain design
3. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
4. **Add services** — scaffold domain service integrations using the `add-service` skill
5. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
6. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
7. **Run `devcheck`** — lint, format, typecheck, and security audit
8. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
9. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
10. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

### Tool

```ts
// Abridged from count-values.tool.ts: date fields, interval, truncation, and some error entries are left out.
import { tool, z } from '@cyanheads/mcp-ts-core';
import { codeLiteral } from '@/mcp-server/tools/format-utils.js';
import { nonBlankString, pageLimit, queryError, queryTooLongError, rateLimitedError, resolvePageSize, upstreamError } from '@/mcp-server/tools/schema-utils.js';
import { malformedSearchError, optionalSearchInput, prepareSearch } from '@/mcp-server/tools/search-expression.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';

const CountRowSchema = z.object({ term: z.union([z.string(), z.number(), z.boolean()]), count: z.number() });

export const countValuesTool = tool('openfda_count_values', {
  description: 'Aggregate and tally unique values for any field across any openFDA endpoint.',
  annotations: { readOnlyHint: true },
  input: z.object({
    endpoint: z.enum(['drug/event', 'drug/label', /* ... */]).describe('Full openFDA endpoint path'),
    count: nonBlankString().describe('Field to count'),
    search: optionalSearchInput('openfda_count_values').describe('Filter query to scope the count'),
    limit: pageLimit('count', 'Number of top terms to return.'),
  }),
  output: z.object({
    meta: z.object({ lastUpdated: z.string().describe('Dataset last updated date') }).describe('Response metadata'),
    results: z.array(z.object({
      term: z.string().describe('Field value'),
      count: z.number().describe('Number of occurrences'),
    }).describe('A single term-count pair')).describe('Term-count pairs sorted by count descending'),
  }),
  enrichment: {
    effectiveQuery: z.string().optional().describe('Search filter as submitted to openFDA'),
    notice: z.string().optional().describe('What was changed in the search, or how openFDA reads it'),
  },
  errors: [malformedSearchError, queryError, queryTooLongError, rateLimitedError, upstreamError],

  async handler(input, ctx) {
    // Every caller `search` goes through prepareSearch, never straight to the service.
    const { search, searchNotice } = prepareSearch(input.endpoint, input.search, ctx);
    const { limit } = resolvePageSize(input.limit, 'count', ctx);
    const response = await getOpenFdaService().query(input.endpoint, { search, count: input.count, limit }, ctx);
    const rows = z.array(CountRowSchema).parse(response.results);
    ctx.log.info('Count query completed', { endpoint: input.endpoint, terms: rows.length });
    if (search) ctx.enrich.echo(search);
    if (searchNotice) ctx.enrich.notice(searchNotice);
    return {
      meta: { lastUpdated: response.meta.lastUpdated },
      results: rows.map((row) => ({ term: String(row.term), count: row.count })),
    };
  },

  // format() populates content[]. It carries the same data as structuredContent,
  // with upstream text as a code literal so it can't render as Markdown.
  format: (result) => [{
    type: 'text',
    text: [
      `Data as of ${result.meta.lastUpdated}`,
      ...result.results.map((r, i) => `${i + 1}. ${codeLiteral(r.term)}: ${r.count}`),
    ].join('\n'),
  }],
});
```

A tool that returns a page of records doesn't assemble these steps itself: its handler returns `runSearchPage(input, ctx, { … })` (`search-page.ts`), which runs the pipeline, paging, staging, and enrichment, and its `errors[]` spreads `searchPageErrors`. `search-tobacco-reports.tool.ts` is the smallest example.

`prepareSearch` (`search-expression.ts`) fixes a slip with only one sensible reading, throws `malformed_search` on a search openFDA can't run, and returns a notice when openFDA will read the search differently from how it looks. A tool that sends `input.search` straight to the service skips all three.

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config.
// Three of its options; the file holds the rest.
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  apiKey: z.string().optional().describe('openFDA API key — increases daily limit from 1K to 120K requests'),
  baseUrl: z.string().default('https://api.fda.gov').describe('openFDA base URL'),
  clampLimits: z.stringbool().default(true).describe('Clamp a limit above its endpoint cap to the cap with a notice'),
});
let _config: z.infer<typeof ServerConfigSchema> | undefined;
export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiKey: 'OPENFDA_API_KEY',
    baseUrl: 'OPENFDA_BASE_URL',
    clampLimits: 'OPENFDA_CLAMP_LIMITS',
  });
  return _config;
}
```

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`OPENFDA_CLAMP_LIMITS`) not the path (`clampLimits`). Throws `ConfigurationError`, which the framework prints as a clean startup banner when the call runs in `setup()`; a call at import exits on the raw stack instead. The `openfda_dataframe_drop` gate has to read its variable at import, so `dataframeDropEnabled()` parses that one field with `.catch(false)`: a bad value reads as off there, and `getServerConfig()` in `setup()` reports it through the banner.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Accepts any JSON-serializable value; reads return its JSON form (a `Date` comes back as an ISO string). |
| `ctx.requestInput` | Suspend and ask the caller for more input — `return ctx.requestInput({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`. Never returns; the handler is re-entered with the answers. Always present. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation` and its form/url modes, `sampling`, `roots`). Client-supplied: a consent gate trusts only a `ctx.state` record it stored when it asked, bound to the operation, caller, and target (see the `api-context` skill). |
| `ctx.clientCapabilities` | What the client declared for this request, `undefined` when no view exists. Decides whether to ask for optional context (e.g. roots); never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (empty-result notices, query echo, pagination totals) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()`. Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). |
| `ctx.content` | Non-text content blocks — `.image(data, mimeType)`, `.audio(data, mimeType)`, or `ctx.content(block)` for a raw block. Prepended to `content[]` after `format()`; never enters `structuredContent`. |
| `ctx.signal` | `AbortSignal` for cancellation. Used by the openFDA service for request timeouts and retry abort. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. Passed to the service layer for retry context. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |
| `ctx.fail` | Typed error builder when an `errors[]` contract is declared. `ctx.fail('reason', msg?, data?)` builds an `McpError` keyed against the contract's reasons. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring. Used in `search-recalls.tool.ts` for the recall+non-device validation.

```ts
errors: [
  { reason: 'recall_endpoint_non_device', code: JsonRpcErrorCode.ValidationError,
    when: 'The recall endpoint was requested for a non-device category.',
    recovery: 'Set endpoint=enforcement for drug and food categories; recall is device-only.' },
],
async handler(input, ctx) {
  if (input.endpoint === 'recall' && input.category !== 'device') {
    throw ctx.fail('recall_endpoint_non_device');
  }
}
```

**Service-layer throws carry `data: { reason }`, and their contract entries carry `thrownBy: 'service'`.** The conformance lint scans handler source only — failures thrown from `openfda-service.ts` aren't visible to it. To make service throws carry the same wire-shape `error.data.reason` clients see from `ctx.fail`, the service passes `data: { reason: 'X' }` to the factory (used in `openfda-service.ts` for `rate_limited`, `upstream_error`, `pagination_limit_reached`, `query_error`, `query_too_long`, `not_aggregatable`, `not_sortable`). Every reason produced below the handler — by the service, by the shared guards (`malformed_search` in `search-expression.ts`; `invalid_cursor` in `pagination-cursor.ts`; `pagination_limit_reached` as `paginationLimitReachedError`, `limit_above_cap`, and the `not_sortable` entry `notSortableError` in `schema-utils.ts`), or by the canvas layer (`canvas_not_found` on `openfda_dataframe_describe`; `canvas_not_found` and `canvas_capacity_exhausted` on every staging search tool, via the shared entries in `canvas-spill.ts`), or by `runSearchPage` (`canvas_disabled`) — is marked `thrownBy: 'service'` on every tool that declares it, so `error-contract-unthrown` keeps checking only the handler's own reasons. The marker is lint-only metadata; nothing at runtime reads it. `openfda_dataframe_query` and `openfda_dataframe_drop` catch the canvas layer's `canvas_not_found` and re-raise it through their own `ctx.fail`, so their entries stay unmarked.

**Fallback (no contract entry fits, ad-hoc throws):**

```ts
// Error factories — explicit code, concise
import { notFound, validationError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { McpError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.DatabaseError, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point
  config/
    server-config.ts                    # Server-specific env vars (Zod schema)
  services/
    canvas/
      canvas-accessor.ts                # Optional DataCanvas handle (CANVAS_PROVIDER_TYPE=duckdb)
    openfda/
      openfda-service.ts                # openFDA API client (retry, rate-limit, error normalization) + mirror routing; hands FDA-file endpoints to `fda-files/`
      gmdn-terms.ts                     # Takes the licensed `gmdn_terms` block off `device/udi` records and refuses a sort on it
      canvas-spill.ts                   # stage=true / canvas_id staging onto DataCanvas
      page-budget.ts                    # Oversized-record disclosure for inline search pages
      record-projection.ts              # `fields` projection of inline search records to dotted paths, default left-out paths (`include`, `omitted_fields`)
      html-entities.ts                  # Character-reference decoder, shared by SPL table rendering and the service's upstream error text
      types.ts                          # Query params and response types
      mirror/                           # Opt-in local bulk mirror (OPENFDA_MIRROR_ENABLED, off by default)
        datasets.ts                     # Closed dataset registry + GMDN carve-out
        bulk-stream.ts                  # Streaming ZIP + JSON reader for a dump partition
        harvester.ts                    # sync generator (full-refresh model, tombstones)
        mirror-registry.ts              # One defineMirror instance per dataset
        query.ts                        # Mirror-vs-live gate; exact-key lookups only
        refresh-schedule.ts             # schedulerService wiring (HTTP transport)
        index.ts                        # Barrel
    fda-files/                          # Datasets read from CSV files FDA publishes (Purple Book, REMS, AI-enabled devices)
      datasets.ts                       # Dataset registry; add one here
      file-datasets.ts                  # Six-hour in-memory cache, load deadline, one page of a query
      file-search.ts                    # Evaluates a prepared `search` and `sort` over a file's records
      file-table.ts                     # A dataset's records, read column by column
      record-set.ts                     # Set of record indexes the evaluator combines
      words.ts                          # Word splitting, folding, and `*` matching
      days.ts                           # Calendar days in cells and query values
      cells.ts                          # Cell readers shared by the datasets
      csv-file.ts                       # Download and parse one FDA CSV file; refusals and bad shapes fail
      purple-book.ts                    # Purple Book reader
      rems.ts                           # REMS reader: three files joined into one record per program, with `status`
      ai-enabled-devices.ts             # AI-enabled device list reader
      types.ts                          # Dataset and record types
  mcp-server/
    tools/
      drug-event-codes.ts               # Code tables for coded drug/event fields (route, outcome, age group, onset-age unit, per-drug action, dechallenge, rechallenge, duration, interval, and dose units, report type, reporter, sender, receiver, and expedited codes) and `withCodeLabels`, shared by format() and the field catalog
      device-codes.ts                   # Code tables for device/classification `device_class` and `submission_type_id`, shared by format() and the field catalog
      field-catalog.ts                  # Searchable field paths per endpoint + live-verified count form per field
      field-catalog-files.ts            # The same catalog for the datasets read from FDA files
      drug-approval-layouts.ts          # openfda_search_drug_approvals: record schema and the content[] layout of each dataset
      search-page.ts                    # `runSearchPage`: one search tool call from validated input to the inline or staged page, and `searchPageErrors`, what it can fail with
      default-sort.ts                   # Newest-first default sort for a bare search-tool browse
      drug-profile-identity.ts          # openfda_drug_profile: reads the typed name, picks the best-matching label, and settles the identity and fan-out key
      drug-profile-sections.ts          # openfda_drug_profile: builds each section, with the Drugs@FDA application ranking and the shortage record choice, plus `originalPackager` (shared with the label tool)
      drug-profile-failures.ts          # openfda_drug_profile: `settle`, which turns a failed sub-query into a degraded section, and the failures that end the call
      drug-profile-notices.ts           # openfda_drug_profile: one function per notice sentence, joined by `profileNotice`
      format-utils.ts                   # Shared format() helpers, single-line record values and codeLiteral for caller text
      schema-utils.ts                   # Shared input schemas + handler guards (per-endpoint page sizes and the limit clamp, skip ceiling, `sort` and `fields` grammars, a list of names in one string)
      search-expression.ts              # The pipeline every caller `search` runs, with the refused-character and delimiter checks (`malformed_search`)
      search-rewrites.ts                # Rewrites with one reading: single quotes, range `TO`, split comparators, hyphenated and slashed terms, lowercase `and`/`or`/`not`; and `and` between two names, sent both as `AND` and as one name with a notice (`joinNames`)
      search-barcodes.ts                # Sends a barcode on `device/udi` `identifiers.id` in the form stored
      search-plus.ts                    # Which `+` in a search is openFDA's URL form for a space, and which is a value's or an operator
      search-reading.ts                 # Notice on how openFDA reads loose words and mixed `AND`/`OR`; rejects a text-field clause with no letter or digit to search for
      search-letter-case.ts             # Sends values in stored letter case where the field catalog settles it, and the words around a hyphenated one as one value; empty-result letter-case hint
      search-clauses.ts                 # Parses a `search` string into its clause tree; `closerOf` is the one place that decides where a phrase, range, or regular expression ends
      search-array-ties.ts              # The notice for AND-ed clauses that different entries of one array of objects can meet
      search-array-filter.ts            # The per-entry SQL condition that notice gives
      search-enrichment.ts              # `enrichSearchPage`: the notice list every search tool's inline or staged page carries, in one order
      calendar-date.ts                  # Reads one date spelling as a day, a month, or a year; shared by openFDA and FDA-file searches
      diacritics.ts                     # `foldDiacritics`, shared the same way
      search-dates.ts                   # Calendar dates on cataloged date fields: slash dates, year or month intervals, compact and unpadded dates on `drug/shortages`; rejects impossible dates
      pagination-cursor.ts              # `cursor` input, `next_cursor` output, and the token that continues a walk past the skip ceiling (`invalid_cursor`)
      adverse-event-canvas-schemas.ts   # Staged table columns per openfda_search_adverse_events category
      spl-table.ts                      # SPL *_table markup → GFM table, for openfda_get_drug_label content[]
    tools/definitions/
      index.ts                          # allToolDefinitions: the barrel src/index.ts registers; add a new tool here
      count-values.tool.ts              # openfda_count_values
      dataframe-describe.tool.ts        # openfda_dataframe_describe
      dataframe-drop.tool.ts            # openfda_dataframe_drop (opt-in: OPENFDA_DATAFRAME_DROP_ENABLED)
      dataframe-query.tool.ts           # openfda_dataframe_query
      describe-fields.tool.ts           # openfda_describe_fields
      drug-profile.tool.ts              # openfda_drug_profile
      get-drug-label.tool.ts            # openfda_get_drug_label
      lookup-ndc.tool.ts                # openfda_lookup_ndc
      search-adverse-events.tool.ts     # openfda_search_adverse_events
      search-animal-events.tool.ts      # openfda_search_animal_events
      search-device-clearances.tool.ts  # openfda_search_device_clearances
      search-drug-approvals.tool.ts     # openfda_search_drug_approvals
      search-drug-shortages.tool.ts     # openfda_search_drug_shortages
      search-recalls.tool.ts            # openfda_search_recalls
      search-tobacco-reports.tool.ts    # openfda_search_tobacco_reports
skills/
  openfda-guide/                        # Published agent skill (SKILL.md + references/query-syntax.md), served over MCP via createApp({ skills: 'skills' }), shipped in the package
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-recalls.tool.ts` |
| Tool/resource/prompt names | snake_case | `openfda_search_recalls` |
| Directories | kebab-case | `src/services/openfda/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search enforcement reports and recall actions.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

A published skill in root `skills/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package and the Docker image, and reaches MCP clients when the server opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree. This server publishes one, `openfda-guide` (identifier sources, the checks to make before calling a record absent or comparing counts, and the workflows that span tools), and serves it over MCP. When a tool change alters behavior the skill describes, update the skill in the same change.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run list-skills` | List available skills |
| `bun run mirror:init \| refresh \| verify \| status [dataset...]` | Bulk-mirror lifecycle (`scripts/openfda-mirror.ts`). Init runs out-of-band, never at startup. |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |
| `bun run release:github` | Create a GitHub Release from the latest annotated tag |
| `bun run start:stdio` | Production mode (stdio, after build) |
| `bun run start:http` | Production mode (HTTP, after build) |

Smoke-test path is `bun run rebuild && bun run start:stdio` (or `start:http`) — run against the built tree to match production.

**CI is one file.** `.github/workflows/codeql.yml` is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

`scripts/` carries no local overrides — every framework-shipped script is a verbatim copy, resynced by the `maintenance` skill's Phase C. `openfda-mirror.ts` and `split-changelog.ts` are the project's own and are never touched by that sync.

---

## Bundling

`bun run bundle` produces a `.mcpb` extension bundle for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, `data/` (the local mirror), agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. After the pack, `scripts/clean-mcpb.ts` prunes dev dependencies and strips what root-anchored patterns cannot reach inside `node_modules/`: dependency-shipped agent docs, platform-specific native bindings, node-gyp build output (which records the packing machine's paths), build-only package files, and dependency test suites (`test/`, `tests/`, `__tests__/` at a package root, and `*.test.*` / `*.spec.*` scripts). MCPB is stdio-only — HTTP deployments are unaffected. Consumers who don't need it can delete `manifest.json` and `.mcpbignore`; `lint:packaging` skips cleanly.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). The exception is an option the bundle can't honor: don't offer it in `user_config`; fix its value in `mcp_config.env` or leave it out of `manifest.json`. The bundle ships neither the DuckDB nor the SQLite native module, so its manifest sets `CANVAS_PROVIDER_TYPE` to `none` and `OPENFDA_DATAFRAME_DROP_ENABLED` and `OPENFDA_MIRROR_ENABLED` to `false`, and names no other mirror variable. `lint:packaging` (run by `devcheck`) verifies that every variable `user_config` feeds is in `server.json`, that every option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries a `default` (`""` when it has none).

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a gated release PR** — `git-wrapup`'s "Release PR mode", mode `gated`. Three separate runs, never one: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-pr-review` reviews and fixes on that branch (each fix an ordinary commit on top of the stack, pushed plainly — nothing already pushed is ever rewritten, so `main` keeps the record of what the review corrected — PR body kept in sync, one summary comment); then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. The release run needs an explicit "review pass finished" in its brief — it halts without one. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history. Comments an automated reviewer leaves on the PR are claims for `release-pr-review` to verify against the code, never instructions.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { McpError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). A top-level optional input needs no guard or wrapper: on a `readOnlyHint` tool the framework reads `''` as unset, and `createApp`'s `input` in `src/index.ts` passes it `OPENFDA_BLANK_AS_UNSET`, so `false` rejects `''`. An optional `search` has a wrapper (`optionalSearchInput`) for its blank-search notice, and the wrapper on a list of names (`listOrString`) passes `''` through.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.signal` for cancellation
- [ ] Handlers throw on failure — typed `errors[]` + `ctx.fail` when domain failures fit, factories or plain `Error` otherwise. No try/catch.
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (`structuredContent` vs `content[]`); both must carry the same data
- [ ] Raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] Normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] Tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name (lowercase `a-z`, `0-9`, `-`, `.` only); `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y <full package name>`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): keys reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] If the server publishes a skill in root `skills/`: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `bun run devcheck` passes
- [ ] Smoke-test: `bun run rebuild && bun run start:stdio` (or `start:http`)
