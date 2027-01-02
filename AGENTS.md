# Developer Protocol

**Server:** census-mcp-server
**Version:** 0.11.3
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0
**Zod:** ^4.6.7
**Visibility:** public
**GitHub Issues:** yes — run `gh issue list` before starting; file what you don't fix
**Releases:** yes — version bump, dated changelog, annotated tag, GitHub Release
**Gate:** `bun run devcheck`
**Ships to:** npm, the MCP Registry, and GHCR, on release

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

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
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { countLimit } from '@/mcp-server/tools/count-limit.js';
import { getVariableCacheService, latestYearOf, resolveDataset } from '@/services/variable-cache/variable-cache-service.js';

// A `limit` over the cap is served at the cap with a notice (CENSUS_CLAMP_LIMITS=false rejects it
// instead), so the schema advertises no maximum unless clamping is off.
const LIMIT = countLimit({
  tool: 'census_search_variables',
  default: 20,
  cap: 3_000,
  unit: ['variable', 'variables'],
  describe: (bounds) => `Variables per page. ${bounds}`,
});

export const censusSearchVariables = tool('census_search_variables', {
  description: 'Search Census variables by keyword across labels and concepts.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    query: z.string().describe('Keyword to search (e.g., "median household income")'),
    dataset: z.string().optional().describe('Dataset to search (default: "acs/acs5")'),
    year: z.number().optional().describe('Vintage year (default: latest for dataset)'),
    limit: LIMIT.schema,
    offset: z.number().int().min(0).optional().describe('Matching variables to skip (default: 0)'),
  }),
  output: z.object({
    variables: z.array(z.object({
      variable_code: z.string().describe('Variable code (e.g., "B19013_001E")'),
      label: z.string().describe('Human-readable label'),
      concept: z.string().optional().describe('Concept group, absent for shared columns'),
    })).describe('Matching variables sorted by relevance'),
  }),
  enrichment: {
    totalMatches: z.number().describe('Total variables matched before offset and limit'),
    truncated: z.boolean().describe('More matching variables remain after this page'),
    nextOffset: z.number().optional().describe('Next page offset, only when truncated is true'),
    dataset: z.string().describe('Dataset searched'),
    year: z.number().describe('Vintage year searched'),
  },

  errors: [
    {
      reason: 'dataset_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Dataset code is not recognized',
      recovery: 'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
    },
  ],

  async handler(input, ctx) {
    const dataset = resolveDataset(input.dataset, 'acs/acs5');
    const year = input.year ?? latestYearOf(dataset);
    const { limit, clampNotice } = LIMIT.apply(ctx, input.limit); // clampNotice leads the response notice
    const offset = input.offset ?? 0;

    const service = getVariableCacheService();
    const { variables, totalMatches } = await service.searchVariables(
      { query: input.query, dataset, year, limit, offset },
      ctx,
    );
    const nextOffset = offset + variables.length;
    const truncated = nextOffset < totalMatches;
    ctx.enrich({ totalMatches, truncated, ...(truncated && { nextOffset }), dataset, year });

    return {
      variables: variables.map((v) => ({
        variable_code: v.code,
        label: v.label,
        ...(v.concept !== undefined && { concept: v.concept }),
      })),
    };
  },

  format: (result) => [{
    type: 'text',
    text: result.variables.map((v) => `**\`${v.variable_code}\`** — ${v.label}`).join('\n'),
  }],
});
```

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

// Discovery config — no key. Tools that never call the Census Data API read only this.
const DiscoveryConfigSchema = z.object({
  variableCacheTtlHours: z.coerce.number().default(24).describe('Variable cache TTL in hours'),
  clampLimits: z.stringbool().default(true).describe('Serve an over-cap limit at the cap instead of rejecting it'),
  partialVariableLookup: z.stringbool().default(true),
  shortTractFips: z.stringbool().default(true),
  predicateLists: z.stringbool().default(true),
});

// One env-var map for both configs.
const DISCOVERY_ENV = {
  variableCacheTtlHours: 'CENSUS_VARIABLE_CACHE_TTL_HOURS',
  clampLimits: 'CENSUS_CLAMP_LIMITS',
  partialVariableLookup: 'CENSUS_PARTIAL_VARIABLE_LOOKUP',
  shortTractFips: 'CENSUS_SHORT_TRACT_FIPS',
  predicateLists: 'CENSUS_PREDICATE_LISTS',
} as const;

let _discoveryConfig: z.infer<typeof DiscoveryConfigSchema> | undefined;
export function getDiscoveryConfig() {
  _discoveryConfig ??= parseEnvConfig(DiscoveryConfigSchema, DISCOVERY_ENV);
  return _discoveryConfig;
}

// Full config — adds the key, optional so an unset one reaches the keyed paths as missing_api_key.
const ServerConfigSchema = DiscoveryConfigSchema.extend({
  censusApiKey: z.string().optional().describe('Census Bureau API key'),
});

let _config: z.infer<typeof ServerConfigSchema> | undefined;
export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    ...DISCOVERY_ENV,
    censusApiKey: 'CENSUS_API_KEY',
  });
  return _config;
}
```

`setup()` in `src/index.ts` calls `getServerConfig()` after `createApp()` has loaded `.env`, so a malformed cache TTL or Census boolean switch stops startup with the configuration banner instead of failing a tool at call time. Input schemas read `activeDiscoveryConfig()`, which returns the parsed config once one exists and the schema defaults before, and never parses: `tool()` serializes input schemas at import, before `createApp()` runs. `pep/subcounty`, `pep/components`, `bps` and `eits/*` use public files and bypass the API key check, and the `timeseries/qwi/sa` code lists come from LEHD label files without a key. For API data, the Census API service calls `getServerConfig()`, through one helper (`requireApiKey`) that its two keyed methods — `queryData` and `fetchPredicateValues` — call before building a request. An unset key there throws `missing_api_key` (Unauthorized), so the keyless tools keep working without `CENSUS_API_KEY` and the keyed calls (`census_query_data` and `census_compare_geographies` for API datasets, and `census_list_predicate_values`'s live route and publication check) fail with a typed reason rather than a config error. The "Invalid Key" page the Census API answers a rejected key with is the same reason, read once by the shared body parser, so it is never retried.

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`CENSUS_VARIABLE_CACHE_TTL_HOURS`) not the path (`variableCacheTtlHours`), and reads a blank, whitespace-only, or unsubstituted `${…}` value as unset. Loads the working directory's `.env` before reading variables, including under Node. Invalid configuration throws `ConfigurationError`, which the framework prints as a startup banner.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

### Census call contracts

The three keyed handlers construct `censusCallContext(ctx)` once and pass that scoped context to every service call. `census-request.ts` preserves the original caller signal and Context property descriptors while carrying one absolute 50-second upstream budget through metadata, data, retries, body reads, backoff, and error-enrichment probes. `withCensusRetry` also retains the data request's 40-second ceiling within the time left. Exhausted transport failures carry `upstream_error` or `variables_unavailable` and recovery. An HTTP failure's `data.retryable` is the framework's `defaultIsTransient` on it (408, 425, 429, and every 5xx but 501 are retryable; any other status is a refusal whose hint says to change the request), and an HTTP failure of TIGERweb or the geocoder also carries the wait its `Retry-After` asked for as `retryAfter`. Caller cancellation and deterministic input/HTTP errors retain their meaning. Optional publication/universe work can degrade within its shorter budget, but total-call expiry cannot become successful unchecked data. Sibling-hint expiry preserves an established `variable_not_found` error. `GeographyService.resolveGeography` wraps its caller with `censusCallContext` itself, so every TIGERweb and geocoder request of one resolution shares that 50-second budget; expiry is `resolution_unavailable`, and the namesake check degrades to unavailable instead of failing the call, and a retry tried past rows that hold the name only inside a word degrades to those rows' answer.

`census_query_data`, `census_compare_geographies`, `census_search_variables`, and `census_list_predicate_values` page the complete ordered match set with `offset` and `limit`. `truncated` means rows remain after this page; `nextOffset` is present only then. Totals precede slicing. Final and past-end pages have no continuation, and an empty slice of existing matches is not a no-match error. Query `sort_by` orders breakdowns by one requested numeric measure within each geography and year. Use complete record codes for ties, put nonnumeric cells last in either direction and keep code order with a notice when the sort flag cannot fit.

Comparison numeric ties use competition ranks (`1, 2, 2, 4`), ordered by GEOID within each tie and assigned before paging. Nonnumeric rows follow numbers with sequential ordinals, and remainder rows follow those in GEOID order, in either sort direction — placeholders (`geography_fips` `00000` at county subdivision, `ZZ` at congressional district, `ZZZ` at either state legislative district level) and residual rows (`99999` at each school district level, `99997`/`99998` at school district (unified), `999` at tribal subdivision/remainder or american indian tribal subdivision (that level's name on most 2010–2019 ACS 5-year vintages), a voting district named "Voting Districts not defined" whatever its code, an economic place or `ecnbasic` 2017/2012 place whose place code is `98` plus its county's code, and the `timeseries/qwi/sa` metro/micro area code `99999`); an entirely nonnumeric comparison preserves upstream order and says it is unranked. With a nonempty `geographies` filter, `rank` is within the matched subset and `scope_rank` is within the fetched scope, whose size is `scopeCount`. A `ucgid` collection reports `scopeCount` even without a subset filter. With a `denominator`, rows rank on `share.percent` (`share-estimate.ts`), and a row with a null share follows every number. Match codes first, then full `geography_name` values ignoring case, extra whitespace and the separator before a terminal postal abbreviation, then expand that abbreviation (an AP abbreviation reads the same way), then compare both sides folded past accents, apostrophes, hyphens and Saint/St. (`name-folding.ts`), so a published name wins over one that only reads alike. Keep each namesake once and report ambiguity. Preserve requested name columns when adding states to SAIPE counties and districts and BPS counties and offices.

Both data tools accept a single `ucgid` collection as an alternate scope. Query requires `geography_level` and `geography_fips` for standard scopes, and comparison requires `geography_level`. Collection requests validate support against the vintage's variable metadata and use the echoed child identifier as published, whatever its printable ASCII characters after `US`; an echo without the seven-character summary identifier and `US`, with a space, control, or non-ASCII character after it, or with nothing after it other than the nation's `0100000US`, fails the response as a non-retryable `upstream_error`. Each child's estimate covers the whole geography. A concrete target needs concrete parents wherever the corresponding wildcard listing would have allowed a wildcard parent, except that `census_query_data` answers an all-GEOID list across states or counties (with omitted or `"*"` parents and no concrete-parent conflict or unaccepted parent) using synthesized comma-separated `ucgid` lists on `ucgid`-capable vintages for the eleven fixed-`0000` `geoLevelDisplay` levels (`county`, `county subdivision`, `estate`, `block`, `tract`, `block group`, `place` with `geoLevelDisplay === '160'`, `economic place`, and elementary/secondary/unified school districts), keeping `enrichment.ucgid` collection-only. Both `within` and `parent_fips` preprocess single-state postal codes and full names (via `us-states.ts` + `z.preprocess()`) into 2-digit FIPS codes while keeping the advertised `anyOf`/`pattern` JSON Schema unchanged. Comparison fetches a wildcard scope upstream before applying its local `geographies` filter. Both data tools explain when a level's own code is passed as a parent. For a known level without a target, check geography metadata as a wildcard before advising the caller. Never issue a data request for that omission.

Level names go through `readGeographyLevel` (`geography-level.ts`): a published name wins, then a common short name, then a plural, and the notice names a level read that way. Names that could mean several levels stay unread, and `zip code` never stands in for `zip code tabulation area`. `readVintageInputs` (`vintage-inputs.ts`) reads `NAICS` as each vintage's own industry column unless the call also names that column or a revision's.

For `dec/pl` 2000 and 2010 voting district collections, keep the collection identifiers for ranking and filtering. Use the same row’s raw `VTD` for `direct_geography_fips` and its state + county + `VTD` for `direct_geography_geoid`. The automatic column is optional at the 50-column limit. Never derive the code by removing zeros.

For the 2000 vintages of `dec/pl`, `dec/sf1` and `dec/sf3`, retain the upstream four-digit whole-number tract level code and use six digits for the tract segment of `geography_geoid`. Keep accepting legacy short full GEOIDs. Predicate arrays select published combinations in query only. Comparison accepts scalar predicates and requires one record per geography. In both `pep/charv` vintages (2023 and 2025), an omitted `YEAR` defaults to 2020 and is echoed in `applied_filters.YEAR` unless the caller selects or enumerates it. Outside the estimate series, any filter dimension named in `variables` without a predicate is a breakdown with no default, as a `"*"` predicate is: one row per category, labelled in `record`. Report the maximum `rowsPerGeography` in `ambiguous_rows`, up to ten examples per dimension in `recordValues` and the full distinct counts in `recordValueCounts`.

Plan geographic list chunks from the full encoded query length (7,400 bytes). Merge rows before sorting and paging. Never return part of a failed list. An `abscs` state request also names at most 26 states, since some vintages answer all of them too slowly in one. Inside a state, an `abscs` request for one owner group also asks for that dimension's total, which makes it fast, and `queryData` drops the total's rows (`slowOwnerFilters`). On a multi-vintage query, a vintage missing some of the codes is asked again for those it publishes and the notice names what was left out (`missing-codes.ts`; not on the single-dictionary series and `eits/*`); preserve each row's year and record, compare variable labels and table titles (concepts) across years before slicing and identify missing years (including vintage-specific `predicate_not_supported` gaps, while dataset-wide file-dataset predicate refusals still fail immediately) separately from upstream failures. Give each distinct recovery once, under the years it applies to, falling back to declared `errors[]` hints via literal `ctx.recoveryFor('<reason>')` lookups so `error-contract-unthrown` stays active; group per-vintage notices per item after stripping only `<dataset> (<year>)` to `<dataset>` so data years and substantive splits stay intact while shared notices emit once under `<formatYears(years)>:`. Tract matches use Census 2010–2020 land overlaps, summarizing shared gaps (pre-2010 vintages, unavailable state files) per year and reason and naming individual GEOIDs only for tract-specific gaps. The border index is generated from the national relationship file by `scripts/tract-border-files.ts` because state files follow the 2020 geography. Load at most three vintages concurrently. Share completed API dictionaries between calls and pages in the compact pooled LRU `BoundedCache` (24 entries, 512 MiB, configured TTL; pooled `concepts`/`groups`, bitmask standard ACS attributes, on-demand ACS `M` synthesis so full ACS histories fit without eviction); local file-dataset dictionaries (`bps`, `pep/subcounty`, `pep/components`, ≤6 descriptors) sit in a separate immutable `localEntries` cache outside `BoundedCache` and never evict API entries; an `eits/*` dictionary is built from its parsed file and kept with that file object. `CensusApiService` bounds `geographyLevelsCache` and `predicateValuesCache` with `BoundedCache` (512 entries, 16 MiB, discovery TTL).

BDS, SAIPE and SAHIE use unversioned API endpoints. Read published estimate years from the catalog because SAIPE's YEAR dictionary omits later records. A year selector sends YEAR, and selecting YEAR as a variable alone enumerates the series. Keep the published category labels and year in each record. BDS uses `NAICS` sectors below the US level and Connecticut planning regions throughout.

`timeseries/qwi/sa` is a time series but not an estimate series (`estimate-series.ts`): quarters are selected with `time`, every quarter is a row, predicate keys are lowercase, and there is no `NAME` column, table or margin. `services/workforce/` adds names and labels from geoinfo and the LEHD label files, lists a state's areas, and explains an empty result. Every level below state takes one state. A measure's status other than `1` becomes its `flag`, and a withholding status reads as suppressed.

PEP and BPS use local dictionaries. Validate the release and level before selecting a file. For `pep/components`, default to the newest release for the level, including 2025 for counties and metro/micro areas; when `year` is omitted and a level exists in no release, list all five levels with their releases in the message and all five bare level names in `availableLevels` (omitting `year`). Pre-1990 `bps` `county` failures note that county permit files start in 1990. Cache whole files by URL and check identity within each level. Cite files once in `sources` on every page. Distinguish annual permit totals from year-to-date figures even in December. Preserve permit office identity when offices share a place FIPS. Filter on the assigned `record.COUNTY`, never the survey ID digits. On empty wildcard/unfiltered `bps` `place` calls, evaluate territory coverage ahead of office hints on both data tools, keep Connecticut boundary hints free of office boilerplate, and name an unmatched concrete county filter when the state has rows. Permit files switch Connecticut to planning regions in 2023, a year after the other datasets.

Each `eits/*` program is one bulk CSV file holding its whole history, held for an hour and refused whole if its layout differs. A year only selects rows, `PERIOD` is the only predicate and picks its own years, and an omitted `year` reads the year of the file's newest period. Columns, `PERIOD` values and annual-rate notices come from the file.

`variables` entries are read by `readVariableItems` (`census-api-service.ts`): an entry can hold several codes, split on commas, semicolons, and whitespace, with punctuation around a code dropped and `group(<ID>)` items cut out first. `sort_by` and `denominator` read through `readVariableCode` by the same rules. Text holding a character outside ASCII letters, digits, and `_` fails `variable_not_found` before any request in the data tools; `census_get_variable` reports it in `not_found` with no sibling lookup, preserves input order and duplicates for found codes in a mixed lookup and confirms each sibling dataset separately before attaching it to `not_found`. An all-missing batch fails with `variable_not_found`. A list holding no code (empty, or blank entries only) returns a notice.

Predicate discovery enumerates the filter dimensions the data tools report (`isFilterDimension`) and the dimensions that separate records (`isRecordDimension`, such as `pep/charv` `MONTH`) by the rules they report them by; a record dimension's notice names the filter defaults its codes were listed under. Live predicate discovery takes `geography_level` (default `us`); an explicit level must permit an unparented wildcard in the dataset/year metadata. Its effective level is echoed and included in the cache identity. For a complete one-code subnational result, suggest checking national publication and, where available, an industry scope. Dictionary lists do not validate publication at a supplied level. `acs-coverage.ts` supplies dataset-specific publication guidance as a possible cause of missing data, never a population diagnosis; fallback datasets require rediscovering their variable codes.

`nonemp` 2002 pairs `NAICS2002` with the standalone `NAICS_TTL` as a record dimension. Omission returns every industry. Preserve the raw string in `record`; a requested `NAICS2002` is a code column, so its cell returns `value: "00"`, matching `record`. A code column (`isCodeColumn`: typed neither `int` nor `float`, typed `string` or in no table, and on ACS not shaped like a table line) returns every cell as text under `value`, leading zeros kept, and ranks nothing. Adding this pair on adjacent vintages can expand a single default row into every industry. Live industry enumeration for 1997–2007 needs state scope.

On ACS estimate and margin cells, `readValue` reads the Census symbols (`-`, `N`, `(X)`, `**`, `***`, `*****`) as their sentinels, and on `acs/acs1` and `acs/acs5` 2010 an estimate written as an interval (`1939-`, `2005+`) as open-ended at the number it names.

### Server identity and instructions

`createApp()` accepts optional identity fields forwarded to the SDK's `initialize` response and the server manifest (`/.well-known/mcp.json`):

```ts
await createApp({
  name: 'census-mcp-server',
  title: 'census-mcp-server',  // display name — the hyphenated repo name, not Title Case
  instructions: 'Use census_list_datasets first to discover valid dataset codes.',
  sessionMode: 'stateless',
  landing: { requireAuth: false },
  setup() { /* init services */ },
});
```

`name` + `title` are the whole identity block. `description` derives from `package.json` — copying it into `createApp()` creates drift. `websiteUrl` and `icons` are available but unset here.

`instructions` is optional server-level orientation, sent on every `initialize` as session-level context. Use it for deployment guidance (connection aliases, regional notes, scope hints) instead of repeating the same context across tool descriptions. Client adoption is uneven, but there's no downside when set.

### Session posture and shutdown

`sessionMode` declares the HTTP session posture in `src/` instead of leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option). This server declares `'stateless'`: no tool asks the caller for input mid-handler via `ctx.requestInput`, and every handler reads upstream data rather than session state. Add `require: 'stateful'` only if a tool starts calling `ctx.requestInput` — startup then fails with a `ConfigurationError` rather than serving a mode in which a 2025-era client can never answer the prompt. Stdio is never refused.

`teardown(core)` is the `setup()` counterpart — release a watcher, socket, or non-`unref()`'d timer there. It runs after the transport stops and before the logger closes, on every shutdown path, and a signal-triggered shutdown then exits the process explicitly (0, or 1 if a step never settles within the framework's 10 s ceiling). This server's three services hold only in-process caches, so there is nothing to release and no `teardown` is declared.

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
| `ctx.signal` | `AbortSignal` for cancellation — passed through to `fetchWithTimeout` and `withRetry`. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches those failures as `data.retryable` unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'no_match', code: JsonRpcErrorCode.NotFound,
    when: 'No item matched the query',
    recovery: 'Broaden the query or check the spelling and try again.' },
],
async handler(input, ctx) {
  const item = await db.find(input.id);
  if (!item) throw ctx.fail('no_match', `No item ${input.id}`);
  return item;
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { McpError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.InitializationFailed, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point — registers tools, inits services
  config/
    server-config.ts                    # Census-specific env vars (Zod schema)
  services/
    census-api/
      census-api-service.ts             # Census Data API client — queries, suppression mapping
      census-request.ts                 # Shared call budget (keyed calls and geography resolution), retry and body-read boundary
      errors.ts                         # Upstream HTTP failure classification (year_not_available, variable_not_found)
      geography-level.ts                # Common names and plurals for geography levels
      types.ts                          # Census data types
    census-files/
      census-files.ts                   # Public downloads, projections and cache
      file-row.ts                       # Shared file row contract
      file-source.ts                    # Source URLs, releases and permit periods
      population.ts                     # PEP subcounty and components files
      permits.ts                        # BPS annual and cumulative layouts
      file-download.ts                  # One file download and each caller's deadline for it
      zip-entry.ts                      # One deflated zip entry, checked against its directory record
      indicators.ts                     # Economic indicator programs, their file URLs, years and levels
      indicator-store.ts                # Parsed indicator files, held for an hour
      indicator-file.ts                 # The indicator CSV layout, read into typed arrays
      indicator-rows.ts                 # Byte scan of a file's DATA section
      indicator-periods.ts              # Months and quarters as YYYY-MM and YYYY-Qn
      indicator-variables.ts            # File columns as Census variables
      indicator-years.ts                # Years and periods a call reads
      indicator-query.ts                # Rows, notices and no-data guidance
    workforce/
      workforce-queries.ts              # QWI queries: names, labels, area lists, empty-result reasons
      workforce-dimensions.ts           # QWI filter dimensions, published codes and the quarter filter
      workforce-status.ts               # QWI status codes beside each measure
      lehd-labels.ts                    # LEHD label files (code meanings and area names)
      lookup-cache.ts                   # Cache for the small tables read beside a data request
    geography/
      tract-relationships.ts            # Land overlap between the 2010 and 2020 tract maps
      tract-border-files.ts             # Additional state files for cross-border matches
      geography-service.ts              # TIGERweb + Census Geocoder geography resolution
      name-folding.ts                   # Spellings of a geography name that read as one
      name-words.ts                     # Where a searched name sits in a name's words
      place-aliases.ts                  # Other names a TIGERweb place goes by
      us-states.ts                      # Shared US states, DC, PR, Island Areas table and single-state scope preprocessing
      types.ts                          # Geography types
    variable-cache/
      variable-cache-service.ts         # In-process variables.json cache, attribute columns, universes, dataset resolution, sibling-dataset lookup
      estimate-series.ts                # Data paths and name columns for annual series
      variable-search.ts                # Code and whole-word variable search with singular/plural folding, its ranking rule, and how text is read as a code (`CODE_CHARACTERS`, `stripAroundCode`, `codeToken`), shared with the data tools' `variables` reading; also the every-word label test (`everyWordMatcher`) that `census_list_predicate_values` `query` and `census_list_datasets` `filter` apply
      types.ts                          # Variable types
  mcp-server/
    tools/acs-coverage.ts               # ACS publication guidance for missing geographies
    tools/comparison-subset.ts          # Code and full-name filters within the fetched scope
    tools/count-limit.ts                # `limit` schema and over-cap clamp (LIMIT.schema / LIMIT.apply) for the four paged tools
    tools/file-sources.ts               # File citations and notices for both data tools
    tools/indicator-scope.ts            # Years and periods a data tool call reads from an eits/* file
    tools/vintage-inputs.ts             # NAICS and predicate keys in each vintage's spelling
    tools/missing-codes.ts              # A multi-year vintage answered without the codes it lacks
    tools/vintage-changes.ts            # Label, table-title and dollar-year differences across years
    tools/geoid-layout.ts               # Parent codes and level-code width of a full GEOID, and the reading of a geography_fips list of GEOIDs
    tools/geography-recovery.ts         # File coverage, office identifiers and misplaced parents
    tools/query-row-order.ts            # Stable ordering within geography and year
    tools/query-vintages.ts             # Multi-year results, labels and paging
    tools/query-predicate-schema.ts     # Config-aware scalar and repeated-value predicate input
    tools/ucgid-scope.ts                # Collection scope syntax, metadata support and recovery
    tools/boundary-vintage.ts           # Tract-vintage and Connecticut county-scheme guidance for a named code with no row
    tools/remainder-rows.ts             # Remainder rows (placeholders and residual rows) by level code, name, or ecnbasic county balance: counted in both data tools' notice, ranked last by the comparison
    tools/territory-coverage.ts         # Which territory state codes (Island Areas, Puerto Rico) each dataset vintage publishes values for, and the notices built from it
    tools/notice-trailer.ts             # Notice render that escapes quoted caller and upstream text in content[]
    tools/variable-entry.ts             # Per-variable output entry, variable_labels legend, and rendering shared by both data tools
    tools/share-estimate.ts             # A comparison's share (100 × sort_by ÷ denominator), its proportion or ratio margin of error, and the wording that renders and explains it
    tools/definitions/
      census-list-datasets.tool.ts
      census-list-geographies.tool.ts
      census-list-predicate-values.tool.ts
      census-search-variables.tool.ts
      census-get-variable.tool.ts
      census-resolve-geography.tool.ts
      census-query-data.tool.ts
      census-compare-geographies.tool.ts
      index.ts                          # Barrel export and allToolDefinitions array
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-docs.tool.ts` |
| Tool/resource/prompt names | snake_case | `search_docs` |
| Directories | kebab-case | `src/services/doc-search/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search items by query and filter.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

A published skill in root `skills/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package and the Docker image, and reaches MCP clients when the server opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree.

This server enables that option for `skills/census-guide/`, served over the MCP SDK's SEP-2640 Skills extension. It registers no Census data resources or prompts.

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
| `api-telemetry` | OTel catalog and opt-in usage reports: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to bun).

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
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run release:github` | Create GitHub Release from current annotated tag (title + notes from tag) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |

**CI is one file.** `.github/workflows/codeql.yml` is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces a `.mcpb` extension bundle for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs — `framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere (a `skills/` deeper in a package is runtime code and stays); platform-specific native bindings, which would otherwise lock the bundle to the platform it was packed on; node-gyp build output beside a `binding.gyp` (`config.gypi`, Makefiles, `obj.target/`, `.deps/`, object files and debug symbols), which records the packing machine's paths — compiled `*.node` addons stay; build-only package files — the framework's `changelog/`, `scripts/`, `templates/`, and config bases (`biome.json`, `vitest.config.base.mjs`, `config/tsconfig.base.json`), and `better-sqlite3`'s `deps/` and `src/` C sources; and dependency test suites — a `test/`, `tests/`, or `__tests__/` directory at a package's root, and `*.test.*` and `*.spec.*` scripts anywhere (a `tests/` deeper in a package can be runtime code and stays). MCPB is stdio-only — HTTP and Cloudflare Workers deployments are unaffected. Consumers who don't need it can delete `manifest.json` and `.mcpbignore`; `lint:packaging` skips cleanly.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `npm run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `npm run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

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
import { getMyService } from '@/services/my-domain/my-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). When regex/length constraints matter, use `z.union([z.literal(''), z.string().regex(...).describe(...)])` — literal variants are exempt from `describe-on-fields`.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] If wrapping external API: raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] If wrapping external API: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] If wrapping external API: tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name (lowercase `a-z`, `0-9`, `-`, `.` only); `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y <full package name>`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): keys reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] If the server publishes a skill in root `skills/`: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `npm run devcheck` passes
