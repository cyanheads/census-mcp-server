<div align="center">
  <h1>@cyanheads/census-mcp-server</h1>
  <p><b>Query U.S. Census Bureau data, variables, and geography via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.11.2-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/census-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/census-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/census-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/census-mcp-server/releases/latest/download/census-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22census-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fcensus-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://census.caseyjhand.com/mcp](https://census.caseyjhand.com/mcp)

</div>

---

## Overview

US Census Bureau demographic, economic, and housing data. Find datasets and variables, resolve place names or addresses to FIPS codes, and query or rank estimates across any set of geographies.

### Tools

| Tool | Description |
|:-----|:------------|
| `census_list_datasets` | Browse available Census Bureau datasets (ACS5 and ACS1 with their profile, subject, and comparison tables, ACS Supplemental Estimates and Selected Population Profiles, Population Estimates, Building Permits, monthly and quarterly economic indicators, SAIPE, SAHIE, Decennial including SF1, SF3 and the 2020 Island Areas files, County Business Patterns, Business Dynamics Statistics, Quarterly Workforce Indicators, Economic Census, Nonemployer Statistics, firms by owner from the Annual Business Survey and Nonemployer Statistics by Demographics, and `geoinfo` land area) with vintage years and dataset codes. |
| `census_list_geographies` | List the geography levels supported by a dataset and year, with parent requirements and example FIPS values. |
| `census_search_variables` | Keyword search across variable labels and concept groups, or lookup by variable or table code. On ACS, returns estimate and margin-of-error codes together. |
| `census_get_variable` | Fetch full metadata for one or more variable codes — label, concept, predicate type, universe, MOE sibling — including the annotation and flag columns the data tools accept. |
| `census_list_predicate_values` | List the codes a filter dimension accepts (`EMPSZES`, `LFO`, `POPGROUP`, `NAICS2017`…), or a dimension that separates records (`pep/charv` `MONTH`), from the dataset dictionary or a live wildcard enumeration. |
| `census_resolve_geography` | Convert place names (e.g., "King County, WA"), ZIP codes, or street addresses to Census FIPS identifiers via TIGERweb and Census Geocoder. |
| `census_query_data` | Query a Census dataset for variables at one geography, a comma-separated list of them, or every geography at a level across one or more years. Returns estimates with MOE, Census sentinel values and withheld business values resolved to their published meanings, and predicate filtering for the business datasets. |
| `census_compare_geographies` | Rank and compare variables across multiple geographies — all counties in a state, all states nationally, or a named set — on one variable's value or on a share of two codes. Sorted table output, with the same predicate filtering. |

---

## Capability reference

### `census_list_datasets` <sub>tool</sub>

- Returns dataset codes, names, descriptions, and available vintage years, with an optional keyword `filter`: a dataset matches when its ID, name, or description contains the keyword as typed, or when its name and description hold every word of it in any singular, plural, or possessive form, in any order. Covers ACS5 and ACS1 (data profiles, subject tables, comparison profiles, and `acs/acs1/spp`), `acs/acsse`, Population Estimates, building permits, poverty, income and health insurance estimates, the Decennial files (Redistricting (P.L. 94-171) for 2000, 2010, and 2020; `dec/sf1` for 2000 and 2010, `dec/sf3` for 2000, `dec/dhc`, `dec/dp`, `dec/sdhc`, `dec/ddhca`, `dec/ddhcb` for 2020), the 2020 Island Areas profiles and detailed tables (`dec/dpgu` and `dec/dhcgu` for Guam, with `vi`, `as` and `mp` for the other areas), `cbp`, `ecnbasic`, `nonemp`, `abscs`, `absnesd`, `timeseries/bds`, `timeseries/qwi/sa`, the economic indicators (`eits/resconst`, `eits/ressales`, `eits/marts`, `eits/hv`, `eits/bfs`), and `geoinfo` (land and water area and internal points for every geography level, 2020 onward; the denominator for population density — query a count and `AREALAND_SQMI` at the same level and codes with the same explicit `year`, then divide)
- Each description names the filter predicates the dataset requires and the geography levels it publishes
- Dataset codes (e.g., `acs/acs5`) are what the other tools take. Case is ignored and a two-part code works by its last part alone (`acs5`, `pl`); three-part codes such as `acs/acs5/profile` must be given in full. `timeseries/eits/marts` reads as `eits/marts`, and the other indicator programs likewise
- `available_years` lists supported years. On `eits/*` they run through the current year, which has no data until its first month or quarter is published. A single unsupported year fails with `year_not_available`. A multi-year query can still return other years.

| Dataset | Choosing a year and measure |
|---|---|
| `pep/subcounty` | July 1 population of incorporated places and county subdivisions (20 states). Urban Honolulu CDP appears in releases 2020 and 2025 only. Use release 2010 for 2000–2010, 2020 for 2010–2019 or 2025 (default) for 2020–2025. The historical releases also cover states and counties. July 2010 differs between releases. |
| `pep/components` | Request columns such as `POPESTIMATE2025`, `BIRTHS2025` and `DOMESTICMIG2025` from one release. US, regions and states (including Puerto Rico) default to 2026. Counties and metro/micro areas use 2025. Metro/micro areas lack rates and group quarters. For state identifiers `STNAME`, `CTYNAME` or `COUNTY`, specify 2025. The 2026 file uses `NAME` and revises earlier estimates. |
| `bps` | New housing authorized by building permits. Query states, counties (from 1990), metro areas or permit offices (`place`). Compare `UNITS_5_PLUS` with `UNITS` as denominator. `REPORTED_UNITS` excludes imputation. Check `sources` for the period and `record` for months reported. Missing coverage does not mean zero, and a county without a total can still have offices. Puerto Rico's early county and permit office row covers the whole island, so county code `001` there is not Adjuntas. |
| `eits/resconst`, `eits/ressales`, `eits/marts`, `eits/hv`, `eits/bfs` | Economic indicators from Census Bureau files, no key: housing starts, permits and completions; new home sales; retail sales (US only); homeownership and vacancy rates (quarterly); business applications (also by state and Puerto Rico). Each row is one month or quarter in `record.PERIOD`. In the two housing files, `APERMITS`, `ASTARTS`, `ACOMPLETIONS` and `ASOLD` codes are annual rates. The newest `eits/marts` month is an advance estimate, revised later. |
| `timeseries/bds` | Business Dynamics Statistics, 1978–2023 (default 2023). Compare establishment openings (`ESTABS_ENTRY`) and closings (`ESTABS_EXIT`), jobs created (`JOB_CREATION`) and lost (`JOB_DESTRUCTION`). US, states, counties and metro/micro areas, excluding Puerto Rico. Use `NAICS` sectors below the national level. |
| `timeseries/qwi/sa` | Quarterly Workforce Indicators, 1990–2025, one row per quarter: jobs (`EmpEnd`), hires (`HirA`), separations (`Sep`), average monthly earnings (`EarnS`) and payroll (`Payroll`) by industry, sex and age. States, and within one state its counties, metro/micro areas and workforce investment areas, with no national row. The unset ownership total leaves out federal jobs, figures are not seasonally adjusted, and states publish different ranges of quarters. |
| `abscs`, `absnesd` | Businesses by the owner's sex, ethnicity, race and veteran status (`SEX`, `ETH_GROUP`, `RACE_GROUP`, `VET_GROUP`). `abscs` counts firms with employees (2017–2024); `absnesd` also counts firms without them (2018–2024). Owner groups need not add up to the total, and `_S` columns are relative standard errors in percent. 50 states and DC only. In 2017, `abscs` takes an economic place by its 5-digit place code. At combined statistical areas and economic places, `absnesd` 2023 and 2024 publish only `FIRMNOPD` and `RCPNOPD`. |
| `dec/dpgu`, `dec/dhcgu`, and the `vi`, `as`, `mp` pairs | 2020 only, one Island Area each. `dp` holds profile lines (`DP1_0001C` count, `P` suffix percent); `dhc` holds detailed tables down to the block, where population is blank. Look codes up in the dataset being queried: they differ between areas and from `dec/dp` and `dec/dhc`. |
| `timeseries/poverty/saipe`, `timeseries/poverty/saipe/schdist` | Model estimates for a single year. Use `SAEMHI_PT` for median household income in that year's dollars or `SAEPOVRTALL_PT` for all-age poverty. Districts use `SAEPOVRAT5_17RV_PT`. |
| `timeseries/healthins/sahie` | `PCTUI_PT` gives the uninsured rate. Check the population in `applied_filters` and select categories with `AGECAT`, `SEXCAT`, `RACECAT` and `IPRCAT`. |
| `dec/sf1`, `dec/sf3` | Look up variables for each file and vintage. SF1 covers age, households and tenure. SF3 has long-form sample estimates with sampling error and no API margins. |

---

### `census_list_geographies` <sub>tool</sub>

- Returns one row per geography level and parent hierarchy: `geography_level`, whether a parent is required, `required_parent_levels`, and an example FIPS value. `totalLevels` counts each level once
- Pass the returned `geography_level` to either data tool. With no `year`, `pep/components` lists `available_years` per level. Other datasets use their latest vintage, and `eits/*` the year of the newest period in its file.
- `dec/dpvi` and `dec/dhcvi` add an `estate` level. Each Island Areas dataset shows example codes from its own area.
- Fails with `dataset_not_found` or `year_not_available` (naming the years served), for any year outside `available_years`, as the data tools do

---

### `census_search_variables` <sub>tool</sub>

- Whole-word search across label and concept, where singular, plural, and possessive forms match each other (`households` and `household`, `bachelors` and `Bachelor's`) except `means`, `states`, `news`, and `Laos`: every query word must match, otherwise the closest matches come back with a notice. A variable holding the words as typed ranks ahead of one reached only through another form (`securities` lists the securities rows before Social Security income). A dictionary that gives no variable a concept of its own (`pep/charv` 2025) matches labels alone, and the notice says so and names the year that has concepts (2023). A variable or table code in any case returns that variable, or the whole table in code order, first (`B19013` returns `B19013_001E` then `B19013_001M`). A table ID it returns is what `census_query_data` takes as `group`. `eits/*` columns are searchable by everyday words such as "housing starts"
- A code the dataset does not publish gets a notice naming the sibling dataset that holds it (`S1701` in `acs/acs5` points to `acs/acs5/subject`) or `census_get_variable` for an attribute column such as `B19013_001EA`. A code missing from one Island Areas file is looked for only in that area's other file. A search that matches nothing names the dataset's filter dimensions, where it has any, since a category such as an industry or owner group is a code of one
- On ACS datasets, estimate (E suffix) and margin-of-error (M suffix) codes come back together; comparison profiles and the `B98` and `B99` data-quality tables omit margins. For SAIPE and SAHIE, look up the published margin and bound columns separately. Also finds predicate codes by keyword (`naics`) or code (`NAICS2017` in `cbp`)
- `limit` is an integer of 1 or more (default 20); a value over 3,000 returns 3,000 variables and the notice says so. `offset` pages the complete match ordering; `totalMatches` counts matches before paging, `truncated` means another page exists, and `nextOffset` names it. variables.json is cached per endpoint (default TTL 24h)

---

### `census_get_variable` <sub>tool</sub>

- Takes one or more variable codes (case-insensitive) and returns label, concept, predicate type, and the table's universe, in the order given, repeats kept. An entry can hold several codes separated by commas, semicolons, or spaces, punctuation around a code is dropped, and blank entries are ignored. If `groups.json` can't be fetched, variables come back without universe and a notice says to retry
- Resolves annotation and flag columns such as `B19013_001EA` and `EMP_F`, with `attribute_of` naming the column each belongs to and `attribute_type` its kind (`ANNOTATION`, `FLAG`, `MARGIN_OF_ERROR`). On ACS datasets it also returns `estimate_code`/`moe_code` sibling references
- Confirms predicate dimension codes (`NAICS2017`, `SEX`) exist in a dataset; `census_list_predicate_values` lists their values. `dataset` defaults to `acs/acs5` and `year` to the latest vintage
- A mixed lookup returns metadata for found codes in input order and lists misses in `not_found`, with a sibling dataset when it confirms the exact code. Text that is not a code is looked up as written and reported in `not_found`. If every code is missing, the call fails with `variable_not_found`. A list holding no code (empty, or blank entries only) returns an empty result with a notice.

---

### `census_list_predicate_values` <sub>tool</sub>

- Lists the codes a filter dimension accepts — or a dimension that separates several records for one geography, such as `pep/charv` `MONTH` — read from the dataset dictionary when it publishes a list and enumerated live otherwise. On annual series, `YEAR` lists the supported estimate years from the catalog. `NAICS*` and `POPGROUP` can have long lists (thousands of codes; narrow with `query`); `EMPSZES`, `LFO`, `RCPSZES`, `TAXSTAT`, `TYPOP`, `MONTH`, `UNIVERSE`, and the `abscs`/`absnesd` owner groups are live-only. `NAICS` reads as the vintage's own industry column
- On `eits/*`, `PERIOD` lists one year's months or quarters with data, at `geography_level` (default `us`), from the public file without a key. Every `timeseries/qwi/sa` list but `year`, which comes from the catalog, is read from the Census Bureau's LEHD label files, also without a key, and covers the whole dataset
- Dictionary lists are checked against the rows the dataset actually publishes and unpublished codes are dropped; `source` says whether the check ran and the notice gives the number withheld. A dictionary list does not validate publication at a supplied geography level
- `nonemp` 1997–2007 needs a key for live industry discovery. Pass `geography_level: "state"` with `NAICS1997` through 2001 or `NAICS2002` from 2002 through 2007. A national request returns `no_values`
- Live enumeration takes `geography_level` (default `us`) and echoes that scope. Only levels whose dataset metadata permits an unparented wildcard are accepted. For a one-code result below `us`, check national publication and, on an industry dataset, try `within_naics`. Each scope can publish codes the other omits. For a dimension that separates records (`pep/charv` `MONTH`), the notice names the filter defaults the codes stand under (`YEAR` 2020); another `YEAR` can publish fewer.
- `query` matches a code or label containing it as typed (a prefix such as `manufactur` or a code such as `7225` included), and a label holding every word of it in any singular, plural, or possessive form, in any order, as `census_search_variables` matches words (`company` finds "Management of companies and enterprises"); results are sorted by code before `offset`/`limit` paging (`limit` default 50; a value over 10,000 returns 10,000 and the notice says so). `totalCount` counts all matches; `truncated` means another page exists, with `nextOffset` only then. On `ecnbasic`, `within_naics` scopes `TAXSTAT` and `TYPOP` to one industry; `cbp`, `ecnbasic`, `nonemp`, `abscs`, `absnesd`, `timeseries/bds`, and `timeseries/qwi/sa` publish manufacturing, retail trade, and transportation and warehousing only as the ranges `31-33`, `44-45`, and `48-49`, so a two-digit `within_naics` inside one names its range. `within_naics` is not applied to a dimension with a published list or to the industry column itself, and the notice says so
- The live route and the dictionary check read the data endpoint, so they need `CENSUS_API_KEY`: without a working key a live-only dimension fails with `missing_api_key`, while a dictionary list still answers, unchecked, with a notice naming the key

---

### `census_resolve_geography` <sub>tool</sub>

- Named places (e.g., "King County, WA") resolve via TIGERweb; street addresses resolve to tract level via Census Geocoder, with `block_group_fips`, `place_fips`, `county_subdivision_fips`, `congressional_district_fips` (and its `congress`), `state_legislative_district_upper_fips` and `state_legislative_district_lower_fips` (and `legislative_district_year`), `school_district_unified_fips` or the `school_district_elementary_fips` and `school_district_secondary_fips` pair, `zcta_fips`, `cbsa_fips`, and the matched `latitude` and `longitude`, all on the boundaries the latest `acs/acs5` tabulates; a field the geocoder does not return is omitted, and a matched ZIP can differ from its ZCTA. Outside the Island Areas a resolved tract is a 2020 tract, published from ACS 5-year 2020 and the 2020 Census files; earlier vintages use 2010 tracts (2000 tracts on `acs/acs5` 2009 and `dec/pl` 2000), and a `notice` says so. A geography in American Samoa, Guam, the Northern Mariana Islands, or the U.S. Virgin Islands carries a `notice` naming the datasets with values for it (among them `cbp`, `geoinfo` 2020 and 2022, and that area's own 2020 Island Areas files). A 5-digit ZIP (or ZIP+4) resolves to its ZIP Code Tabulation Area (`zip code tabulation area`)
- Auto-detects `geography_type` for state, county, county subdivision, place, tract, and ZIP. Metropolitan/micropolitan statistical areas, combined statistical areas, consolidated cities, and economic places need an explicit `geography_type`; `economic place` returns the 8-digit `ecnbasic` code (Seattle `03363000`). `geography_type` also reads common names and plurals (`zcta`, `msa`, `metro area`, `census tract`, `counties`)
- An unscoped Census region name gives its code for `geography_level: "region"` in the notice or recovery hint, even when it matches places. Northeast is `1`, Midwest `2`, South `3` and West `4`. Add a state to look up a place such as West, TX
- Congressional, state legislative, and school districts, urban areas, and American Indian, Alaska Native, and Hawaiian home land areas have no name lookup. An auto-detected `no_match` for such a name gives the `census_query_data` call that lists the level's names and codes (`variables: ["GEO_ID"]`, `geography_fips: "*"`, `limit: 500`, plus `parent_fips` for a district level; page with `offset`), or the call for every such level when the name shows none. A congressional district written as a state and number (`WA-07`) gets the direct call, and an at-large seat (`AK-AL`) the state's listing
- The place level includes census-designated places, which answer a name only when no incorporated place or county matches exactly; use the full name ("Arlington CDP, VA") or `geography_type: "place"` to reach one. Optional `county_fips` scopes county, county subdivision, and tract resolution (`county_scope_unsupported` for any other level or an auto-detected address). A name that starts with a number reads as a street address to auto-detection; an explicit `geography_type` is searched for it by name first ("15025 UT, MN" at `county subdivision`), and only a level with no row for it sends it to the geocoder (`tract` and `zip code tabulation area` go straight there). With `county_fips` set, that miss is `county_scope_unsupported`, since a street address takes no county; when TIGERweb cannot answer the lookup by name, the geocoder's answer carries a `notice` saying the name was not checked at that level
- County subdivisions resolve in every state with `geography_type: "county subdivision"`, returning `county_subdivision_fips`. With a CT, ME, MA, MI, MN, NH, NJ, NY, PA, RI, VT, or WI suffix, where towns and townships govern like incorporated places, a town or township is also found without it ("Cherry Hill, NJ" → Cherry Hill township `12280`) and outranks a CDP or a place with a longer name; a trailing "Township" also matches a Michigan charter township. An exact county name still wins ("Plymouth, MA" is Plymouth County), and the `notice` names a same-named town or township with its codes
- For a subdivision whose name ends in a postal code, set `geography_type: "county subdivision"`. If the state lookup misses, the resolver checks the full name, including the code, for an exact match. “Elmwood UT” resolves in North Dakota. Use a comma (“Elmwood, UT”) to require Utah
- Matching ignores case, accepts a state as a postal code, AP abbreviation, full name, or territory alias ("U.S. Virgin Islands"; "Hawaiʻi" and "Hawai'i" read as Hawaii), reads an AP abbreviation after a comma in any case with or without periods ("Seattle, Wash.", "Charleston, W. Va.") and without a comma when it keeps its period ("Seattle Wash."), scopes a hyphenated suffix list ("NE-IA" or "NE - IA", uppercase required without a comma) by its first member that is a postal code of a state, DC, or territory (`CM`, the Northern Mariana Islands' code before `MP`, reads as `MP`; a list naming none stays in the name, and a suffix that is none of them is named in the `no_match`), and tolerates Saint/St. and accent differences, a space for a hyphen, an ʻokina or apostrophe typed for the other or left out ("Hawaii County, HI", "Kapaʻa, HI", "Prince Georges County, MD"), and Ft./Mt./Pt./N./S./E./W. opening a name ("Ft. Worth, TX", tried when the name as written finds no row it starts a word of). `Pt` can mean Point or Port. A state distinguishes Point Hope, AK from Port Hope, MI. A missed name can also resolve across a space after a prefix ("Mc Allen, TX" → McAllen, "LaCrosse, WI" → La Crosse). A literal match wins. Curly apostrophes, every dash, and runs of spaces read as plain, `%` and `_` as spaces, and "D.C." as DC; a trailing period (except the one marking an AP abbreviation without a comma, which stands only when the state holds a row the name starts a word of: "Lee Mont." is Lee Mont CDP, VA), a country after the state ("Seattle, WA, USA"), and a ZIP after it are ignored. New York City boroughs resolve to their counties ("Brooklyn, NY" → Kings County `047`) with a `notice`
- A `County` or `Parish` name that no county matches is looked up as a place ("Macon-Bibb County, GA" → place `49008`), and a name ending in “Tract” or “Tract CDP” can reach a place such as Patterson Tract, CA after a tract miss if it has no digits, “Census” or `county_fips` filter. A county answer names the places that go by the same name. A separate notice lists same-state places whose names add City, Town or Village. “Boise, ID” returns Boise County and gives the code for Boise City without implying that the city is in that county
- A match at the start of a word takes priority. "W Hartford, CT" resolves to West Hartford town. A match inside a word can still answer when no alternate spelling finds a better match ("Kalb, IL" → DeKalb), and the `notice` says the text matches only part of the name, as it does when the text leaves out the name's first word ("Hollywood, CA" → West Hollywood). Letters found only inside longer words are a `no_match` listing the names that hold them ("NYC" is no Onycha town, nor "OKC, OK" Bokchito town), unless they read as a name cut short: starting at a capital inside a word ("Lennan County"), five or more letters running to the end of a word, or a whole name without its first letter. If TIGERweb cannot complete the check and the resolver returns that fallback, a `notice` flags the uncertainty and says whether to retry
- "Fairfield County, CT" (a name saying "County", or `geography_type: "county"`) resolves to Connecticut's county from before 2022 (`001`; Hartford `003`, Litchfield `005`, Middlesex `007`, New Haven `009`, New London `011`, Tolland `013`, Windham `015`) with a `notice`: vintages through 2021, the 2020 Census included, publish it, and vintages from 2022 publish the nine planning regions (`110`–`190`). `bps` publishes it through 2022, and `timeseries/bds` and `timeseries/qwi/sa` use planning regions throughout. A bare "Fairfield, CT" resolves to Fairfield town
- A name matching several geographies returns `ambiguous_name` with every candidate's FIPS code and state; tract and county subdivision candidates are separated by county. A street address the geocoder matches at several addresses in different states, counties, county subdivisions, tracts, block groups, or places fails the same way, listing up to 10 matched addresses with the codes that tell them apart; re-call with the one meant, or add the ZIP when theirs differ. Matches that differ only in a district, ZCTA, or metro area resolve with the codes they agree on, and the notice names each match's value of the ones left out. Results carry `state_fips` (→ `parent_fips`) and `fips_summary` (→ `geography_fips`) for the next tool; statistical areas and ZCTAs omit `state_fips`
- A blank name, or one with no letter or digit (`%` included), fails with `name_required` before any request.

---

### `census_query_data` <sub>tool</sub>

- Pass `years` instead of `year` for several vintages. Rows carry their year and page in ascending year order, then by GEOID. Each vintage returns the codes and table it publishes, so list every spelling of a renamed code; the notice names what was left out of which year, and an omitted code has no figure for that year, which is not zero. A year that publishes none of them is a gap. On BDS, SAIPE, SAHIE, `timeseries/qwi/sa` and `eits/*` one dictionary covers every year, so an unknown code fails the call. Check the notice for per-year gaps (including vintage-specific predicates such as `NAICS2017`), the next step for each failed year, deduplicated per-vintage notices, and label or table-title differences (`variable_labels_by_year`, `variable_concepts_by_year`, each listing the first year and each year of change). A table in `group` has its title change listed once, under the table ID. The same code can measure a different population in another year. ACS dollar amounts and bracket cutoffs use each vintage’s dollars. The notice identifies them even when a rent or home value label omits the dollar year. The maps track published wording, and the server makes no inflation adjustment. For BDS, SAIPE and SAHIE, choose just one of `year`, `years` or `predicates.YEAR`. Request `YEAR` in `variables` without a year filter to enumerate the series.
- For ZCTAs across different hierarchies, give `parent_fips` and explicit codes. The query uses codes confirmed under that state for years that accept no parent and explains the scope change. A state-scoped `*` stays within that state and skips years that would list the whole country. Without the state, a year that requires one is a gap.
- `geography_level` reads common names and plurals (`nation`, `zcta`, `msa`, `metro area`, `census tract`, `counties`), and the notice names the level used. `city`, `town` and `school district` are not read, and ZIP code and ZCTA never stand in for each other. `NAICS` in `variables` or `predicates` reads as each vintage's own industry column unless the call also names that column or another revision's.
- For tracts on 2010 or 2020 boundaries, `tract_match: true` lists overlaps with the other decade as percentages of **land area**. These percentages cannot allocate people or estimates.
- The public file datasets (`pep/subcounty`, `pep/components`, `bps` and `eits/*`) need no key and support neither `group` nor `ucgid`, and no predicates except `PERIOD` on `eits/*`. Both tools cite each file once in `sources` on every page, including permit `period` and `last_month`, and an indicator file's `program`, `updated` and `last_period`. Even December `year_to_date` permit totals can differ from `annual` totals.
- On `eits/*`, `PERIOD` takes a month (`2026-11`) or quarter (`2026-Q3`), or a list that can span years, and picks those years. An omitted `year` reads the year of the file's newest period, which early in January is the year before. The notice names annual rates, which are not monthly or quarterly counts, and each column's published span where a row reads null outside it. A null can be a withheld value, one that rounds to zero, a text cell, or an empty one.
- On `timeseries/qwi/sa`, each quarter is a row (`record.year`, `record.quarter`), `predicates` `{"quarter": "4"}` keeps one, and `years` cannot be combined with `predicates.year`. Every level below state takes one state as `parent_fips`, metro areas included. An unset filter takes its total; the ownership total leaves out federal jobs. The figures are not seasonally adjusted, carry no margins, and a `flag` reports LEHD's status for a measure released any other way than as computed. If names or labels are unavailable, the rows keep their codes and the notice explains the gap.
- A BPS place identifies a permit office by state plus six-digit survey ID. From 2007, a published place FIPS code can select several offices. For earlier years, list offices with `geography_fips: "*"` and use each office’s `geography_geoid`. Filter offices by assigned county with `parent_fips` and `county_fips` in query or `within` and `within_county` in comparison. A full office GEOID can supply the state in query. County `"*"` leaves offices unrestricted within the state.
- Use `census_resolve_geography` for FIPS codes, or select an intersecting collection with `ucgid`. `geography_fips: "*"` returns every geography at the level within the parent; each row carries `geography_fips` and the nationally unique `geography_geoid`. Wildcards return up to `limit` rows (default 50; a value over 500 returns 500 and the notice says so) in GEOID order, with `offset` for paging and `totalCount` for all matches. `truncated` is true only when another page exists; `nextOffset` names that page
- Where the hierarchy allows a wildcard parent, use it with `geography_fips: "*"`. A concrete county needs one state and a concrete tract needs one county where required. For counties across states, send full county GEOIDs on a vintage supporting `ucgid`, or compare with `within: "*"` and full county GEOIDs in `geographies`.
- A comma-separated list (`"06,53"`, or `"033,061"` with `parent_fips: "53"`) returns matching rows at the same level, in GEOID order and paged the same way; codes take the level's width, no `"*"` member, and the parents a single code needs; blank members (a stray comma) are ignored, and a value with no code left counts as omitted. At county, place, school districts (unified, elementary and secondary), school district administrative areas, both state legislative chambers, economic place, workforce investment area, congressional district, county subdivision, estate, tract, block group, and block, a full GEOID (as `geography_geoid` returns it) is also accepted and read as its parents plus the level code, so the parents can be omitted when every GEOID names the same ones; its parents are digits, and so is the level code except at a congressional district (letters too) and a state legislative district (letters and a hyphen, as in `"0200B"`). The notice names each listed code no row came back for. Long API geography lists are split by encoded request length before paging. If one item cannot fit, `request_too_long` explains what to shorten.
- Up to 49 variable codes per call, counted after entries are split (an entry can hold several codes separated by commas, semicolons, or spaces, with punctuation around a code dropped), fewer on datasets that add label or record columns (`too_many_variables` states the maximum). A code holding any character other than a letter, digit, or underscore fails with `variable_not_found` before any request. The API can return the same error for an unknown code after a request. Parent scope errors are `parent_required` or `parent_not_accepted`. Missing level or target inputs return `geography_scope_required`. `tract_fips` scopes block groups or blocks to one tract in a concrete county. It accepts four digits for a whole-number tract or six digits for any tract. In 2000, `dec/pl`, `dec/sf1` and `dec/sf3` can return `0071` as the level code while its tract segment in `geography_geoid` is `007100`.
- `group` takes one table ID (`B01001`, any case; a `group(B01001)` item in `variables` reads the same, even inside an entry beside codes) and returns every column of that table in one call, beside or in place of `variables` (one of the two is required, else `variables_or_group_required`), outside the 49-code limit: the codes listed in `variables` first, then the table's columns in line order, decoded and estimate/margin paired as usual, with annotation columns (a code plus `A`) left out and the comparison profiles' `SS` columns kept. `variable_labels` labels every column; the table's `GEO_ID` and `NAME` appear only when `variables` lists them. Not available on `timeseries/bds`, SAIPE, SAHIE, `cbp`, `ecnbasic`, `nonemp`, `abscs`, `absnesd`, `pep/charv`, `dec/ddhca`, `dec/ddhcb`, or `acs/acs1/spp` (`group_not_supported`), nor on `timeseries/qwi/sa` or the public file datasets, which publish no tables, and one table per call (`multiple_groups`). A table the dataset doesn't publish fails `variable_not_found`, naming the sibling dataset that does. A wide table over a broad `"*"` scope can outrun the data request's time limit: narrow the geography or list only the codes needed in `variables`
- Optional `predicates` map filters the business, `timeseries/qwi/sa`, `pep/charv`, `dec`, SAIPE, SAHIE and `acs/acs1/spp` datasets (e.g., `{"NAICS2017": "5112"}`, or `{"SEX": "002"}` for women-owned firms on `abscs`; manufacturing, retail trade, and transportation and warehousing exist on `timeseries/bds`, `timeseries/qwi/sa`, `cbp`, `ecnbasic`, `nonemp`, `abscs`, and `absnesd` only as the ranges `31-33`, `44-45`, and `48-49`, and a hint names the range when a two-digit code inside one matches nothing). The server reports Census defaults in `applied_filters`. Except for the `YEAR` filter on BDS, SAIPE and SAHIE, `"*"` returns one row per category, labelled in `record`, and so does a filter dimension named in `variables` with no predicate for it: it is a breakdown, takes no default, and stays out of `applied_filters`. An array selects published values (e.g., `{"NAICS2017":["5112","518210"]}`), `record` identifies the returned category, and the notice names each listed value no row came back for. On `pep/charv`, `{"MONTH":"7","YEAR":"2023"}` selects July 2023, and `YEAR: "*"` or `YEAR` in `variables` enumerates years. Otherwise, an omitted `YEAR` defaults to 2020 on both vintages (2023 and 2025) and is reported in `applied_filters.YEAR`. The notice says when a later release has revised the estimates asked for.
- To order categories within each geography and year before paging, set `sort_by` to one code in `variables` (otherwise `sort_by_not_requested`). `sort_dir` defaults to `desc`. Ties use record codes. Text, suppressed and missing estimates sort last in either direction. If a flag cannot fit or no numbers are available, or a year in `years` does not publish the `sort_by` code, the notice explains why code order remains.
- A wildcard industry breakdown includes totals and subindustries. For peers only, pass a list such as `{"NAICS2017":["54","62"]}` on `cbp` 2023.
- `nonemp` 2002 returns all industries when `NAICS2002` is omitted. Read each row’s code and label in `record.NAICS2002`. For one row per geography, pass `predicates: {"NAICS2002":"00"}` for the total or select one industry. Use the same filter for comparisons
- Variable labels come once per response in `variable_labels` (code → label, the same on every page; annotation and flag columns such as `B19013_001EA` have none), not on each row. `content[]` opens with the same legend and prints every digit `structuredContent` carries, with thousands separators except for ACS median years (`1945`). Counts by year keep their separators (`1,504`)
- Decennial summary files, profiles and detailed tables (including the 2020 Island Areas) flag open-ended medians and quartiles with `open_ended`. For example, Marpi’s `DP4_0104C` in `dec/dpmp` is `1000001` for `1000000+`. Numeric values keep their rank. Median years remain text under `value`. The files publish no margins of error. On 2020 demographic profiles and detailed tables a standalone `-`, `N` or `(X)` has a `suppression_reason`
- ACS sentinel values resolve to their published meanings, and so do the Census symbols some vintages write in an estimate or margin cell in their place (`-`, `N`, `(X)`, `**`, `***`, `*****`). A median, quartile, or quintile upper limit in the lowest or highest interval of an open-ended distribution is flagged `open_ended` (read from its annotation column, so no margin-of-error code is needed; on `acs/acs1` and `acs/acs5` 2010, an estimate cell written as an interval, `1939-` or `2005+`, reads open-ended at the number it names) with a null `moe`; an M code requested without its E code is checked the same way (on those 2010 year columns against the estimate's own cell, so a numeric margin beside a `2005+` estimate reads suppressed), and on the older vintages that write such a margin as `0` or `***`, or a `0` beside a withheld estimate, the M entry reads as suppressed. On `cbp`, `ecnbasic`, `nonemp`, `abscs`, `absnesd`, and `timeseries/bds`, a withheld value (stored as `0`, or null in `abscs` 2024 and `absnesd` from 2022, beside a flag) is reported as suppressed with the flag's meaning. A null `estimate` means suppressed, rounds to zero (a `flag` with `suppressed` false), a text cell (returned under `value`), or empty. Every cell of a code column (`STATE`, `COUNTY`, `AGE`, `NAICS2017`, `EMPSZES`, `POPGROUP`) is text, written as the dataset writes it with leading zeros kept, so a code passes back as a predicate unchanged. An ACS table whose ID ends in `PR` covers Puerto Rico only, so it reads null elsewhere, and its national twin reads null in Puerto Rico: on a row the table does not cover, judged by the row's own state where its GEOID carries one, the notice states the coverage and names the twin table, and the twin's code when the labels match, or else the `census_search_variables` call (with the call's dataset and year, and a limit covering the twin table) that lists it
- On `dec/ddhca` and `dec/ddhcb`, a geography's `POPGROUP` group sits in only one table of a family; a `no_data` hint or notice names the sibling tables. Requires `CENSUS_API_KEY`
- A state the vintage publishes no values for (for example, Puerto Rico on `nonemp`) is named in the hint and the unmatched-code notice with the datasets that do publish values for it, in place of the width and threshold guidance; when it explains every state the call names, the hint keeps only the predicate advice about values the call sent. A territory with a state total but no rows at the level asked for is told so (`bps (2024) publishes a state total but no permit office rows for Puerto Rico (state 72)`), and a state outside an Island Areas dataset's area is told which state that dataset covers. Guam has one county (`010`) on `geoinfo` 2020, `dec/dpgu` and `dec/dhcgu`, and its municipalities as counties (`020`–`190`) on `cbp` and `geoinfo` 2022; a code from the other scheme gets a hint. Missing-geography guidance names applicable ACS publication thresholds as possible causes alongside code checks, and pairs broader-coverage datasets with variable rediscovery. When a call names a tract (or a block group or block) on a vintage before 2020, the hint and the unmatched-code notice say that vintage publishes 2010 tracts (2000 tracts on `acs/acs5` 2009 and the 2000 decennial files), not the 2020 tracts `census_resolve_geography` returns, and point to the `"*"` tract listing. BDS and `timeseries/qwi/sa` use planning regions in all years. Elsewhere, a Connecticut county code in the scheme the vintage does not publish (a planning region 110–190 through 2021, a pre-2022 county 001–015 from 2022, one year later on `bps`) gets a hint naming the scheme the vintage publishes; tracts and county subdivisions keep their codes across the change, so below the county level it points to `geography_fips: "*"` with `county_fips: "*"`

---

### `census_compare_geographies` <sub>tool</sub>

- Ranks all geographies at a level, or a `geographies` list of GEOIDs, bare codes or full `geography_name` values. `within` and `within_county` scope to a state and county. Omit both for a national comparison. A `ucgid` collection can also supply the rank scope. For example, `pseudo(310M700US42660$0500000)` selects counties intersecting the Seattle metro. Read the parent’s fully qualified `GEO_ID`, including its variant. Each result covers the whole child geography.
- Codes match first within the fetched scope. Full names ignore case and outer whitespace. A trailing postal abbreviation expands only after an exact miss (`Franklin County, OH`), and so does an AP abbreviation after the last comma (`King County, Wash.`). A name not found as published is read past accents, apostrophes, hyphens and dashes, and "St."/"Saint". All namesakes appear once, and the notice quotes ambiguous and unmatched entries. Use full GEOIDs to disambiguate.
- With either data tool, supply `ucgid` in place of the geography level and parent scope. A conflicting scope fails with `ucgid_scope_conflict`, a vintage without collection support with `ucgid_not_supported`, and an empty collection with `no_data`.
- For `dec/pl` 2000 and 2010 voting districts, filter the collection with its `geography_fips` or `geography_geoid`. For a direct lookup, use `direct_geography_fips` with the same state and county. If Census rejects the literal code, as it does for `JV/W` and `10.01`, use `census_compare_geographies` without `ucgid`. Set `within` and `within_county` and pass `direct_geography_geoid` in `geographies`. If the column limit leaves no room for the mapping, the notice gives the most variables that leave it a column (48), or list the county’s voting districts directly. If the listing has no district code, keep using the collection.
- Ranks on one variable: `sort_by` (default the first code; read like a `variables` entry, so `"b19013_001e."` is `B19013_001E`, and one requested code, else `sort_by_not_requested`, which several codes also give), `sort_dir` (default `desc`), and `limit` (default 50; a value over 500 returns 500 and the notice says so). Equal numeric values share competition ranks (`1, 2, 2, 4`) and are ordered by GEOID; a notice identifies a page boundary inside a tie. Rows standing for the part of a parent outside every geography at the level rank after every other row in either direction, keeping their values, and the notice counts them: placeholders (`00000` at county subdivision, `ZZ` at congressional district, `ZZZ` at either state legislative district level) and residual rows whose people count toward the parent (`99999` at each school district level and `99997`/`99998` at school district (unified), `999` at tribal subdivision/remainder or american indian tribal subdivision (that level's name on most 2010–2019 ACS 5-year vintages), a voting district named "Voting Districts not defined" whatever its code, on `ecnbasic`, `abscs` and `absnesd` a county balance — an economic place, or an `ecnbasic` 2017/2012 place, whose place code is `98` plus its county's code — and on `timeseries/qwi/sa` the metro/micro area code `99999`). A count ranks by size, not rate, so rank a published percentage for a rate (`S1701_C03_001E` in `acs/acs5/subject`, `DP04_0047PE` in `acs/acs5/profile`)
- `denominator` (one code, read like `sort_by`) ranks on the share `100 × sort_by ÷ denominator` where no published percentage covers the share or the level (`B28002_013E` over `B28002_001E`, households with no internet access). Each row carries `share` (`percent`, unrounded, and `moe` in percentage points, ACS only, with a `reason` when either is missing, except a `moe` missing because neither code publishes a margin) and the response `share_of` names the two codes and the `margin_formula`: `proportion` when both are lines of one detailed (`B` or `C`) table and the denominator's line holds the other's, `ratio` otherwise and on a row where the proportion's value under the root is negative. The denominator is returned beside the variables, and its column and each part's margin-of-error or flag column count toward the column limit. A zero denominator, or a part that is text, withheld, `open_ended`, or empty, leaves a null share, ranked after every share, and a "Not computed" line under the denominator's is named in a notice. Several codes, or text that names no column, fail with `invalid_denominator` before any request. A notice flags `sort_by` and `denominator` naming the same code
- `offset` counts rows in the sorted matched set; ranks are assigned before paging. `totalCount` counts that set, `truncated` means another page exists, and `nextOffset` appears only then. A collection or nonempty `geographies` filter returns the full fetched `scopeCount`. A filtered ranking also returns each row's `scope_rank` in that scope. An empty variable list fails with `variables_required`.
- Takes single-valued `predicates` for ranking, with the same `variables` reading (a `group(B01001)` item fails `variable_not_found`, since a comparison takes no table), variable limit, `variable_labels`, and `applied_filters` as `census_query_data`; a `"*"` predicate, a filter dimension named in `variables`, or a multi-record dataset fails with `ambiguous_rows` unless `predicates` pins one record (`{"MONTH": "7"}` on `pep/charv`); on `geoinfo` 2020 at levels delineated twice only `GEO_ID` separates the rows and no predicate pins one per geography, so compare a vintage with one row per geography. Suppressed values sort last with the same reasons, and text values, a code column such as `COUNTY` among them, can't be ranked (the notice says whether the sort column holds text, was withheld, or is empty). `ambiguous_rows` reports up to ten observed examples per dimension in `error.data.recordValues` and distinct counts in `recordValueCounts`. Use `census_query_data` for the breakdown or `census_list_predicate_values` for the catalog.
- An `eits/*` comparison ranks one `PERIOD`. A `timeseries/qwi/sa` comparison ranks one quarter (`predicates` `{"quarter": "4"}`), and below the state level stays within one state.

---

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Census-specific:

- Single-year and multi-year queries share a variable dictionary cache with configurable TTL, up to 24 entries and 512 MiB. Annual series share one dictionary across years.
- An economic indicator file is downloaded whole and held for one hour
- Census Data API and Census Bureau files for data, LEHD label files for workforce codes, TIGERweb for named places, Census Geocoder for addresses
- Automatic retry with backoff on transient failures of external API calls; a refusal (a 4xx other than 408, 425, and 429, or 501) is not retried, and its error says to change the request
- Keyed tool calls share a 50-second upstream budget across metadata, data, retries, and optional probes; data requests retain a 40-second ceiling within the remaining budget. `census_resolve_geography` runs every TIGERweb and geocoder request of one call inside the same 50-second budget
- FIPS formatting helpers — zero-padded state, county, and tract codes ready to pass between tools

Agent-friendly output:

- Use `fips_summary` as `geography_fips` for the resolved level. Use `state_fips` as `parent_fips` for levels inside the state.
- Suppression codes decoded — Census negative sentinel values (e.g., `-666666666`) and business-dataset withholding flags (e.g., `D`) surfaced as their published meanings instead of raw numbers or false zeros
- Recovery hints on errors — ambiguous geography names include candidate lists; missing API key errors include registration URL

---

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http census-mcp-server https://census.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add census-mcp-server -e CENSUS_API_KEY=your-key -- npx -y @cyanheads/census-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "census-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/census-mcp-server"],
      "env": { "CENSUS_API_KEY": "your-key" }
    }
  }
}
```

Register a free key at [api.census.gov/data/key_signup.html](https://api.census.gov/data/key_signup.html). API-backed queries require it, as does `census_list_predicate_values` for a dimension it enumerates live; variable search and geography resolution work without one. Queries on `pep/subcounty`, `pep/components`, `bps` and `eits/*` work without a key. For Docker or a source build, see [Running the server](#running-the-server).

---

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CENSUS_API_KEY` | **Required for API-backed queries** (all datasets except `pep/subcounty`, `pep/components`, `bps` and `eits/*`) and for `census_list_predicate_values` on a live-enumerated dimension; without it those fail with `missing_api_key`, and a dictionary list comes back unchecked. Register free at api.census.gov/data/key_signup.html. | — |
| `CENSUS_VARIABLE_CACHE_TTL_HOURS` | Hours to cache variables.json per endpoint in memory. | `24` |
| `CENSUS_CLAMP_LIMITS` | Serve a `limit` above a tool's cap at the cap, with a notice. `false` advertises each cap as the schema maximum and rejects a larger value. A malformed value stops startup. | `true` |
| `CENSUS_PARTIAL_VARIABLE_LOOKUP` | Return found codes in mixed lookups. Set to `false` to fail on any missing code. | `true` |
| `CENSUS_SHORT_TRACT_FIPS` | Accept four-digit whole-number tract parents. Set to `false` to require six digits. | `true` |
| `CENSUS_PREDICATE_LISTS` | Accept arrays of 1–100 values per query predicate. Set to `false` for string-only filters. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateful`, `stateless`, or `auto`. | `stateless` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable OpenTelemetry instrumentation. | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

---

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/census-mcp-server.git
  cd census-mcp-server && bun install
  cp .env.example .env   # set CENSUS_API_KEY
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
  bun run devcheck   # Lint, format, typecheck, security audit
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e CENSUS_API_KEY=your-key -p 3010:3010 ghcr.io/cyanheads/census-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/census-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-e", "CENSUS_API_KEY=your-key", "ghcr.io/cyanheads/census-mcp-server:latest"]`. To build locally, `docker build -t census-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

---

## Project structure

| Path | Purpose |
|:-----|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and initializes services. |
| `src/config/server-config.ts` | Census-specific env var parsing and validation with Zod. |
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`). |
| `src/services/census-api/` | Census Data API client — data queries, suppression code mapping, retry logic. |
| `src/services/census-files/` | Population, building permit and economic indicator file readers and cache. |
| `src/services/geography/` | Geography resolution — TIGERweb named-place lookup and Census Geocoder address-to-tract. |
| `src/services/variable-cache/` | In-process variables.json cache with TTL and keyword search. |
| `src/services/workforce/` | Quarterly Workforce Indicators — LEHD labels, area lists and status codes. |
| `tests/` | Vitest tests mirroring `src/` structure. |

---

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools via the barrel in `src/mcp-server/tools/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

---

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

---

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
