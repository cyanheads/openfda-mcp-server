# openfda-mcp-server - Directory Structure

Generated on: 2026-12-30 03:28:04

```text
openfda-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.13.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── claude-plans/
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── openfda-mirror.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── openfda-guide/
│       ├── references/
│       │   └── query-syntax.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── count-values.tool.ts
│   │       │   ├── dataframe-describe.tool.ts
│   │       │   ├── dataframe-drop.tool.ts
│   │       │   ├── dataframe-query.tool.ts
│   │       │   ├── describe-fields.tool.ts
│   │       │   ├── drug-profile.tool.ts
│   │       │   ├── get-drug-label.tool.ts
│   │       │   ├── index.ts
│   │       │   ├── lookup-ndc.tool.ts
│   │       │   ├── search-adverse-events.tool.ts
│   │       │   ├── search-animal-events.tool.ts
│   │       │   ├── search-device-clearances.tool.ts
│   │       │   ├── search-drug-approvals.tool.ts
│   │       │   ├── search-drug-shortages.tool.ts
│   │       │   ├── search-recalls.tool.ts
│   │       │   └── search-tobacco-reports.tool.ts
│   │       ├── adverse-event-canvas-schemas.ts
│   │       ├── calendar-date.ts
│   │       ├── default-sort.ts
│   │       ├── device-codes.ts
│   │       ├── diacritics.ts
│   │       ├── drug-approval-layouts.ts
│   │       ├── drug-event-codes.ts
│   │       ├── drug-profile-failures.ts
│   │       ├── drug-profile-identity.ts
│   │       ├── drug-profile-notices.ts
│   │       ├── drug-profile-sections.ts
│   │       ├── field-catalog-files.ts
│   │       ├── field-catalog.ts
│   │       ├── format-utils.ts
│   │       ├── pagination-cursor.ts
│   │       ├── schema-utils.ts
│   │       ├── search-array-filter.ts
│   │       ├── search-array-ties.ts
│   │       ├── search-barcodes.ts
│   │       ├── search-clauses.ts
│   │       ├── search-dates.ts
│   │       ├── search-enrichment.ts
│   │       ├── search-expression.ts
│   │       ├── search-letter-case.ts
│   │       ├── search-page.ts
│   │       ├── search-plus.ts
│   │       ├── search-reading.ts
│   │       ├── search-rewrites.ts
│   │       └── spl-table.ts
│   ├── services/
│   │   ├── canvas/
│   │   │   └── canvas-accessor.ts
│   │   ├── fda-files/
│   │   │   ├── ai-enabled-devices.ts
│   │   │   ├── cells.ts
│   │   │   ├── csv-file.ts
│   │   │   ├── datasets.ts
│   │   │   ├── days.ts
│   │   │   ├── file-datasets.ts
│   │   │   ├── file-search.ts
│   │   │   ├── file-table.ts
│   │   │   ├── purple-book.ts
│   │   │   ├── record-set.ts
│   │   │   ├── rems.ts
│   │   │   ├── types.ts
│   │   │   └── words.ts
│   │   └── openfda/
│   │       ├── mirror/
│   │       │   ├── bulk-stream.ts
│   │       │   ├── datasets.ts
│   │       │   ├── harvester.ts
│   │       │   ├── index.ts
│   │       │   ├── mirror-registry.ts
│   │       │   ├── query.ts
│   │       │   └── refresh-schedule.ts
│   │       ├── canvas-spill.ts
│   │       ├── gmdn-terms.ts
│   │       ├── html-entities.ts
│   │       ├── openfda-service.ts
│   │       ├── page-budget.ts
│   │       ├── record-projection.ts
│   │       └── types.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── ai-enabled-devices.ts
│   │   ├── device-records.ts
│   │   ├── purple-book.ts
│   │   ├── rems.ts
│   │   └── spl-tables.ts
│   ├── helpers/
│   │   ├── commonmark.ts
│   │   ├── content.ts
│   │   ├── cpu-timing.ts
│   │   ├── fda-files.ts
│   │   ├── mock-setters.ts
│   │   ├── parsed-arguments.ts
│   │   ├── search-shapes.ts
│   │   ├── staging-canvas.ts
│   │   ├── tool-registry.test.ts
│   │   ├── tool-registry.ts
│   │   └── upstream-responses.ts
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── canvas-acquire-failures.test.ts
│   │       │   ├── canvas-staging-parity.test.ts
│   │       │   ├── count-values.classification.test.ts
│   │       │   ├── count-values.tool.test.ts
│   │       │   ├── count-values.truncation.test.ts
│   │       │   ├── dataframe-describe.tool.test.ts
│   │       │   ├── dataframe-drop.tool.test.ts
│   │       │   ├── dataframe-query.tool.test.ts
│   │       │   ├── describe-fields.catalog-gap.test.ts
│   │       │   ├── describe-fields.tool.test.ts
│   │       │   ├── drug-profile-aliases.test.ts
│   │       │   ├── drug-profile-fan-out.test.ts
│   │       │   ├── drug-profile.tool.test.ts
│   │       │   ├── get-drug-label.tool.test.ts
│   │       │   ├── input-validation.test.ts
│   │       │   ├── lookup-ndc-staging-columns.test.ts
│   │       │   ├── lookup-ndc.tool.test.ts
│   │       │   ├── page-budget-contract.test.ts
│   │       │   ├── pagination-contract.test.ts
│   │       │   ├── pagination-past-end.test.ts
│   │       │   ├── record-parity.test.ts
│   │       │   ├── search-adverse-events-edge.test.ts
│   │       │   ├── search-adverse-events-staging-columns.test.ts
│   │       │   ├── search-adverse-events.tool.test.ts
│   │       │   ├── search-aliases.test.ts
│   │       │   ├── search-animal-events-staging-columns.test.ts
│   │       │   ├── search-animal-events.tool.test.ts
│   │       │   ├── search-device-clearances-staging-columns.test.ts
│   │       │   ├── search-device-clearances-udi.test.ts
│   │       │   ├── search-device-clearances.tool.test.ts
│   │       │   ├── search-drug-approvals-fda-files.test.ts
│   │       │   ├── search-drug-approvals-staging-columns.test.ts
│   │       │   ├── search-drug-approvals.tool.test.ts
│   │       │   ├── search-drug-shortages-staging-columns.test.ts
│   │       │   ├── search-drug-shortages.tool.test.ts
│   │       │   ├── search-recalls-canvas.test.ts
│   │       │   ├── search-recalls-staging-columns.test.ts
│   │       │   ├── search-recalls.tool.test.ts
│   │       │   ├── search-tobacco-reports.tool.test.ts
│   │       │   ├── tools-edge-cases.test.ts
│   │       │   └── wire-contract.test.ts
│   │       ├── default-sort.test.ts
│   │       ├── drug-approval-layouts.test.ts
│   │       ├── drug-event-codes.test.ts
│   │       ├── field-catalog.test.ts
│   │       ├── format-utils.test.ts
│   │       ├── pagination-cursor.test.ts
│   │       ├── schema-utils.test.ts
│   │       ├── search-array-ties.test.ts
│   │       ├── search-barcodes.test.ts
│   │       ├── search-boundaries.test.ts
│   │       ├── search-clauses.test.ts
│   │       ├── search-dates.test.ts
│   │       ├── search-enrichment.test.ts
│   │       ├── search-expression.test.ts
│   │       ├── search-letter-case.test.ts
│   │       ├── search-page.test.ts
│   │       ├── search-reading.test.ts
│   │       ├── search-rewrites.test.ts
│   │       └── spl-table.test.ts
│   ├── services/
│   │   ├── fda-files/
│   │   │   ├── ai-enabled-devices.test.ts
│   │   │   ├── cells.test.ts
│   │   │   ├── csv-file.test.ts
│   │   │   ├── days.test.ts
│   │   │   ├── file-datasets.test.ts
│   │   │   ├── file-search.test.ts
│   │   │   ├── purple-book.test.ts
│   │   │   └── rems.test.ts
│   │   └── openfda/
│   │       ├── mirror/
│   │       │   ├── bulk-stream.test.ts
│   │       │   ├── datasets.test.ts
│   │       │   ├── harvester.test.ts
│   │       │   ├── mirror-fixture.ts
│   │       │   ├── query.test.ts
│   │       │   ├── refresh-schedule.test.ts
│   │       │   └── routing.test.ts
│   │       ├── canvas-spill.test.ts
│   │       ├── gmdn-terms.test.ts
│   │       ├── html-entities.test.ts
│   │       ├── openfda-service-security.test.ts
│   │       ├── openfda-service.side-requests.test.ts
│   │       ├── openfda-service.test.ts
│   │       ├── page-budget.test.ts
│   │       └── record-projection.test.ts
│   ├── index-env.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
