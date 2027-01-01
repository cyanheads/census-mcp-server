# census-mcp-server - Directory Structure

Generated on: 2027-01-01 06:29:51

```text
census-mcp-server/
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
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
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
│   ├── release-github.ts
│   ├── tract-border-files.ts
│   └── tree.ts
├── skills/
│   └── census-guide/
│       ├── references/
│       │   └── derived-estimates.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── census-compare-geographies.tool.ts
│   │       │   ├── census-get-variable.tool.ts
│   │       │   ├── census-list-datasets.tool.ts
│   │       │   ├── census-list-geographies.tool.ts
│   │       │   ├── census-list-predicate-values.tool.ts
│   │       │   ├── census-query-data.tool.ts
│   │       │   ├── census-resolve-geography.tool.ts
│   │       │   ├── census-search-variables.tool.ts
│   │       │   └── index.ts
│   │       ├── acs-coverage.ts
│   │       ├── boundary-vintage.ts
│   │       ├── comparison-subset.ts
│   │       ├── count-limit.ts
│   │       ├── file-sources.ts
│   │       ├── geography-recovery.ts
│   │       ├── geoid-layout.ts
│   │       ├── indicator-scope.ts
│   │       ├── missing-codes.ts
│   │       ├── notice-trailer.ts
│   │       ├── query-predicate-schema.ts
│   │       ├── query-row-order.ts
│   │       ├── query-vintages.ts
│   │       ├── remainder-rows.ts
│   │       ├── share-estimate.ts
│   │       ├── territory-coverage.ts
│   │       ├── ucgid-scope.ts
│   │       ├── variable-entry.ts
│   │       ├── vintage-changes.ts
│   │       └── vintage-inputs.ts
│   ├── services/
│   │   ├── census-api/
│   │   │   ├── census-api-service.ts
│   │   │   ├── census-request.ts
│   │   │   ├── errors.ts
│   │   │   ├── geography-level.ts
│   │   │   └── types.ts
│   │   ├── census-files/
│   │   │   ├── census-files.ts
│   │   │   ├── file-download.ts
│   │   │   ├── file-row.ts
│   │   │   ├── file-source.ts
│   │   │   ├── indicator-file.ts
│   │   │   ├── indicator-periods.ts
│   │   │   ├── indicator-query.ts
│   │   │   ├── indicator-rows.ts
│   │   │   ├── indicator-store.ts
│   │   │   ├── indicator-variables.ts
│   │   │   ├── indicator-years.ts
│   │   │   ├── indicators.ts
│   │   │   ├── permits.ts
│   │   │   ├── population.ts
│   │   │   └── zip-entry.ts
│   │   ├── geography/
│   │   │   ├── geography-service.ts
│   │   │   ├── name-folding.ts
│   │   │   ├── name-words.ts
│   │   │   ├── place-aliases.ts
│   │   │   ├── tract-border-files.ts
│   │   │   ├── tract-relationships.ts
│   │   │   ├── types.ts
│   │   │   └── us-states.ts
│   │   ├── variable-cache/
│   │   │   ├── estimate-series.ts
│   │   │   ├── types.ts
│   │   │   ├── variable-cache-service.ts
│   │   │   └── variable-search.ts
│   │   └── workforce/
│   │       ├── lehd-labels.ts
│   │       ├── lookup-cache.ts
│   │       ├── workforce-dimensions.ts
│   │       ├── workforce-queries.ts
│   │       └── workforce-status.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── eits/
│   │   │   ├── BFS-mf.csv
│   │   │   ├── HV-mf.csv
│   │   │   ├── MARTS-mf.csv
│   │   │   ├── RESCONST-mf.csv
│   │   │   └── RESSALES-mf.csv
│   │   ├── dec-ddhcb-2020-popgroup.json
│   │   └── qwi-upstream.json
│   ├── helpers/
│   │   ├── indicator-files.ts
│   │   ├── markdown-readback.ts
│   │   ├── variable-labels-readback.ts
│   │   └── workforce-upstream.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── census-api/
│   │   │   ├── census-api-service.test.ts
│   │   │   ├── errors.test.ts
│   │   │   └── geography-level.test.ts
│   │   ├── census-files/
│   │   │   ├── file-download.test.ts
│   │   │   ├── indicator-file.test.ts
│   │   │   ├── indicator-periods.test.ts
│   │   │   ├── indicator-query.test.ts
│   │   │   ├── indicator-rows.test.ts
│   │   │   ├── indicator-store.test.ts
│   │   │   ├── indicator-variables.test.ts
│   │   │   ├── indicator-years.test.ts
│   │   │   ├── indicators.test.ts
│   │   │   └── zip-entry.test.ts
│   │   ├── geography/
│   │   │   ├── geography-service.test.ts
│   │   │   ├── name-folding.test.ts
│   │   │   ├── name-words.test.ts
│   │   │   ├── place-aliases.test.ts
│   │   │   ├── tract-relationships.test.ts
│   │   │   └── us-states.test.ts
│   │   ├── variable-cache/
│   │   │   └── variable-cache-service.test.ts
│   │   └── workforce/
│   │       ├── workforce-dictionary.test.ts
│   │       ├── workforce-dimensions.test.ts
│   │       ├── workforce-queries.test.ts
│   │       └── workforce-status.test.ts
│   ├── tools/
│   │   ├── boundary-vintage.test.ts
│   │   ├── census-bds.test.ts
│   │   ├── census-business-owners.test.ts
│   │   ├── census-compare-geographies.tool.test.ts
│   │   ├── census-data-tools.contract.test.ts
│   │   ├── census-estimate-series.test.ts
│   │   ├── census-files.test.ts
│   │   ├── census-get-variable.tool.test.ts
│   │   ├── census-indicators.test.ts
│   │   ├── census-island-areas.test.ts
│   │   ├── census-list-datasets.tool.test.ts
│   │   ├── census-list-geographies.tool.test.ts
│   │   ├── census-list-predicate-values.tool.test.ts
│   │   ├── census-query-data.tool.test.ts
│   │   ├── census-resolve-geography.tool.test.ts
│   │   ├── census-search-variables.tool.test.ts
│   │   ├── census-summary-files.test.ts
│   │   ├── census-variable-tools.contract.test.ts
│   │   ├── census-workforce.test.ts
│   │   ├── comparison-subset.test.ts
│   │   ├── count-limit.test.ts
│   │   ├── file-sources.test.ts
│   │   ├── geoid-layout.test.ts
│   │   ├── missing-codes.test.ts
│   │   ├── notice-trailer.test.ts
│   │   ├── population-releases.test.ts
│   │   ├── query-predicate-schema.test.ts
│   │   ├── query-years-tracts.test.ts
│   │   ├── query-years-zcta.test.ts
│   │   ├── remainder-rows.test.ts
│   │   ├── share-estimate.test.ts
│   │   ├── territory-coverage.test.ts
│   │   ├── tool-input-contract.test.ts
│   │   ├── variable-entry.test.ts
│   │   ├── vintage-changes.test.ts
│   │   └── vintage-inputs.test.ts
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
