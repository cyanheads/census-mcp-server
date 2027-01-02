# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.11.4](changelog/0.11.x/0.11.4.md) — 2027-01-01

Widened decennial requests now cap response-header waits at 15 s while keeping 30 s for started replies, and QWI optional lookups charge their 10 s budget only while in flight so slow data requests keep diagnostics.

## [0.11.3](changelog/0.11.x/0.11.3.md) — 2026-12-31

Place lookups flag alternative matches, and queries across years preserve ZCTA state scope and identify ACS amounts in each vintage’s dollars.

## [0.11.2](changelog/0.11.x/0.11.2.md) — 2026-12-31

New datasets for business owners, quarterly jobs and pay, economic indicators and the 2020 Island Areas censuses. Queries across years return the codes each vintage publishes, and place lookups refuse or flag matches inside longer words.

## [0.11.1](changelog/0.11.x/0.11.1.md) — 2026-12-29

Compact dictionary cache, multi-year notices and file-dataset hints

## [0.11.0](changelog/0.11.x/0.11.0.md) — 2026-12-29 · ⚠️ Breaking

New 2026 and 2000–2019 population releases, metro areas and Business Dynamics Statistics, plus category sorting and name filters. File datasets move source details out of record, and pep/components state data now defaults to 2026.

## [0.10.2](changelog/0.10.x/0.10.2.md) — 2026-12-28

Multi-year census_query_data reports a group's table-title change once, and ACS estimates that publish no margin of error no longer get an invented margin code.

## [0.10.1](changelog/0.10.x/0.10.1.md) — 2026-12-28

Multi-year census_query_data now flags differing table titles in variable_concepts_by_year, keeps rows when predicates are vintage-specific, and summarizes repeated tract_match gaps by year and reason.

## [0.10.0](changelog/0.10.x/0.10.0.md) — 2026-12-28 · ⚠️ Breaking

Query several years at once, compare tract boundaries and read eight more Census datasets. Retry waits are now numeric seconds.

## [0.9.3](changelog/0.9.x/0.9.3.md) — 2026-12-26

Cross-parent GEOID queries in one call, state postal codes and names for within/parent_fips, new address and variable_codes aliases, and malformed TIGERweb row guards.

## [0.9.2](changelog/0.9.x/0.9.2.md) — 2026-12-21

ACS median years display without thousands separators, and geography lookups warn when an incomplete search leaves a potentially wrong match.

## [0.9.1](changelog/0.9.x/0.9.1.md) — 2026-12-17

census_resolve_geography matches a name where it starts a word, reads AP state abbreviations, and resolves Hawaiian names with or without the ʻokina; ACS symbol cells read as their sentinels; list_predicate_values query and list_datasets filter match singular, plural, and possessive forms.

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-12-16 · ⚠️ Breaking

census_compare_geographies ranks on a share of two variables with its margin of error, code columns such as STATE and AGE return as strings with their leading zeros, open-ended ACS medians are flagged without their margin, and pep/charv 2025 joins the catalog as the default vintage.

## [0.8.5](changelog/0.8.x/0.8.5.md) — 2026-12-12

County subdivision lookups now recognize names that end in a postal code.

## [0.8.4](changelog/0.8.x/0.8.4.md) — 2026-12-09 · 🛡️ Security

Residual rows (school districts, tribal subdivisions, voting districts, economic-place county balances) rank last, retry verdicts follow the framework's transient-status predicate, state suffixes scope by the first recognized postal code, and blank list members are dropped before any request.

## [0.8.3](changelog/0.8.x/0.8.3.md) — 2026-12-03

A street address now resolves to its districts, ZIP code tabulation area, metro area, and coordinates, and fails as ambiguous when matches differ in a core code. Notices name territory coverage, unmatched predicate values, placeholder rows, and Puerto Rico–only tables.

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-12-01

Query and rank intersecting Census geographies, select multiple values per query predicate, and retrieve the known codes from a mixed variable lookup.

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-11-26

A limit above a tool's cap is served at the cap with a notice, full GEOIDs and dec/pl 2000 whole-number tracts reach their rows, cbp NAICS sector ranges are named when a two-digit code returns nothing, and the tools accept dataset_id, place_name, keyword, and the resolver's field names as input aliases.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-11-15 · ⚠️ Breaking

census_query_data takes a whole table through group, variable labels move to one top-level variable_labels map, census_resolve_geography reaches county subdivisions and Connecticut's pre-2022 counties, and the 2025 ACS 1-year vintages, nonemp 2024, and geoinfo land area join the catalog.

## [0.7.2](changelog/0.7.x/0.7.2.md) — 2026-11-03

Census result pagination, geography-scoped predicate discovery, and shared upstream request budgets.

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-10-29

Geography checks read every hierarchy a level is listed under, wildcard parents a level cannot take are refused before the request, an unset or rejected CENSUS_API_KEY fails as missing_api_key on every keyed tool, data requests stop at 40 s, and notices quoting caller text render literally in content[].

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-10-28

Publishes the census-guide Agent Skill over MCP as skill:// resources and adopts mcp-ts-core 0.13.18: MCP SDK 2.4, hosted HTTP no longer leaks memory per request, enrichment trailer strings render as code spans, and the Agent Plugins root plugin.json and mcp.json join the package.

## [0.6.3](changelog/0.6.x/0.6.3.md) — 2026-10-25

Framework response formatting and dependency updates.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-10-13

Adds the dec/ddhcb 2020 dataset, sibling-table and sibling-dataset hints for codes and groups a table does not publish, variable and table code search, and NYC borough resolution; fixes mixed-case comparison-profile columns, Bronx and Queens place matches, and repeated error text.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-10-08

mcp-ts-core ^0.13.6 → ^0.13.14: tool error results end with a request ID and no longer carry server stack traces or root-cause text, more mistyped tool arguments are repaired before validation, and the Docker image moves to the multi-arch deps-stage layout with a health check.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-09-25 · ⚠️ Breaking

census_search_variables matches every query word as a whole word and ranks by one documented rule, census_get_variable resolves annotation and flag columns with table universes and the published margin labels, every tool accepts dataset codes in any case or by two-part shorthand, and eight new datasets join the catalog.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-09-25 · ⚠️ Breaking

census_resolve_geography reaches census-designated places, ZIP codes as ZCTAs, and ecnbasic 2022 economic places, matches names case-insensitively with every state-suffix form and respelling retries, and returns an address's block group for census_query_data's new tract_fips scope.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-09-25 · ⚠️ Breaking

census_query_data returns wildcard results 50 rows at a time with limit/offset paging; ACS sentinels and withheld business values decode to their published meanings; limit, sort_by, empty variables, and the variable count are validated before any Census request.

## [0.3.4](changelog/0.3.x/0.3.4.md) — 2026-09-19

Framework bump to mcp-ts-core 0.13.6 declares stateless HTTP session mode in src/index.ts, moves argument rejections to an InvalidParams envelope with a Recovery line and reason suffix, and moves the skill tree to framework-skills/; a public Streamable HTTP endpoint is now declared in server.json.

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-08-24 · 🛡️ Security

Framework bump to mcp-ts-core 0.12.3 adopts MCP SDK v2: tool inputs are now strict and reject an undeclared argument key instead of silently stripping it, advertised schemas move to JSON Schema 2020-12 with outputSchema declaring the error envelope, and bun audit clears from 35 advisories to 0 across 345 packages.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-07-31

Fixed census_list_datasets advertising pep/charv vintages the Census API does not publish, and a dataset+year miss reaching the caller as raw upstream HTML (#28); fixed string-valued variables returning estimate: null indistinguishable from genuinely missing data (#29)

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-07-31

Fixed census_list_predicate_values listing dataset-dictionary codes a dataset publishes no rows for (#26), and pep/charv returning two indistinguishable rows per geography that both entered comparison rankings (#27)

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-07-31

Added census_list_predicate_values to discover filter-dimension codes (#23), plus fixes for a raw 400 on an unaccepted parent (#21), silent no_data on an unpadded FIPS code (#25), and dec/ddhca/ecnbasic returning one category as if it were a total (#24)

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-07-31

census_resolve_geography now resolves metro/micro and combined statistical areas plus consolidated cities (#22), and takes a county_fips input to pin an ambiguous tract to one county (#20)

## [0.1.14](changelog/0.1.x/0.1.14.md) — 2026-07-31

Added County Business Patterns, Economic Census, and Nonemployer Statistics with predicate filtering (#9), and fixed census_search_variables/census_get_variable fabricating margin-of-error codes on non-ACS datasets (#17)

## [0.1.13](changelog/0.1.x/0.1.13.md) — 2026-07-31

census_query_data/census_compare_geographies: fixed cross-geography filtering with a new geography_geoid field (#16), and a geography level missing a required parent now fails before the query with an actionable error instead of a raw upstream 400 (#19)

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-07-31

census_resolve_geography auto-detects place/state before defaulting to county, fixing wrong-place results (#15) and blank-state ambiguous_name candidates (#18); mcp-ts-core ^0.10.9 → ^0.11.0 maintenance

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-06-20

mcp-ts-core ^0.10.6 → ^0.10.9 maintenance — ctx.content media collector, Canvas SQL invalid_sql classification, fresh-scaffold devcheck guards; new dependency-specifier + plugin-manifest packaging checks; skills + scripts re-synced; .codex-plugin longDescription filled

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-06-12

mcp-ts-core ^0.10.6 adoption — explicit server identity, NotFound for unknown variable codes, truncation disclosure on variable search; MCPB bundle hardening

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-06-04

county-scoped tract/block-group queries, geography_type enum validation, dataset_not_found error contract

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-06-02

@cyanheads/mcp-ts-core ^0.9.16 → ^0.9.21: per-request log context fix, fetchWithTimeout secret scrubbing, withRetry fail-fast on non-retryable errors

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-05-30

Enrichment adoption: query echo, result totals, and empty-result guidance in typed enrichment block on search/query/compare tools; @cyanheads/mcp-ts-core ^0.9.13 → ^0.9.16

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-05-28

mcp-ts-core ^0.9.13: HTTP body cap (413), session-init gate, quieter client-error logging, GET /mcp keywords; manifest user_config wiring; error code alignment

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-05-26

FUNDING.yml, Docker image, missing GitHub releases

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-05-24

Drop tsx, align all build scripts to bun-native execution; add funding metadata

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-05-24

Bug fixes and code simplification — geography resolution now fully functional (8 bugs fixed, 3 critical)

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-05-24

Scope npm package to @cyanheads/census-mcp-server

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-24

Launch release — full server implementation with 7 Census tools, 3 services, 47 tests, and polished docs/metadata

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-24

Initial release — US Census Bureau data via 7 MCP tools covering variable search, geography resolution, and ACS/decennial data queries
