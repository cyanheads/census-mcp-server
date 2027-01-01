---
name: census-guide
description: "Census Bureau data through the census_* tools: choose the dataset and vintage a question needs, find variable codes for lay concepts (rent burden, poverty rate), reach geographies census_resolve_geography cannot name (tribal areas, urban areas, a district without an address), and read ACS margins of error before ranking places, comparing a tract with its county, or comparing years. Use before answering from census_query_data or census_compare_geographies numbers."
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.14"
---

## Scope

The census_* tools read the Census Bureau Data API and Census Bureau files. They cover the American Community Survey (ACS) 1-year and 5-year families, Population Estimates, Building Permits Survey, SAIPE, SAHIE, decennial files for 2000, 2010 and 2020 (with the 2020 Island Areas files), business datasets (County Business Patterns, Business Dynamics Statistics, Quarterly Workforce Indicators, Economic Census, Nonemployer Statistics, and firms by owner in abscs and absnesd), the monthly and quarterly economic indicators (eits/*) and geoinfo for land and water area. Census microdata (PUMS) is outside this catalog. Coverage of territories varies by dataset and year. Read the missing-state guidance before interpreting an empty result.

Dataset discovery, variable search and lookup, geography resolution, and geography listing need no key. census_query_data and census_compare_geographies read pep/subcounty, pep/components, bps and eits/* from public files without a key. Other datasets need CENSUS_API_KEY for data calls. So does census_list_predicate_values for a dimension it enumerates against the data endpoint; one answered from the dataset dictionary (such as POPGROUP) needs no key, though without one its codes come back unchecked against the rows the dataset publishes, and the notice says so. A key error is fixed in the server's configuration, not by retrying the call.

## Identifiers

| Identifier | Where it comes from |
|:-----------|:--------------------|
| Dataset code and vintage | census_list_datasets. Its available years are the only years the other tools accept. |
| Variable code | Search census_search_variables with a table ID (B25070, S1701) to get the whole table in code order, then confirm the exact code with census_get_variable in every vintage the query will use. Search matches whole words, singular, plural, and possessive forms alike, so use the Census wording in the vocabulary table below rather than a lay term. Where the notice says keywords match labels alone (pep/charv 2025), a concept word finds nothing: search the year it names, then confirm the code in the year you query. To pull every column of one table in a single call, pass its ID (the table ID search returns) as census_query_data's group instead of listing codes; see "A whole table" below. |
| FIPS for state, county, county subdivision (town, township), place, tract, ZCTA, metro/micro area, combined statistical area, consolidated city, economic place | census_resolve_geography. |
| Congressional district (with its congress), state legislative districts, school districts, ZCTA, metro/micro area of a street address | census_resolve_geography on the address. Use state_fips for the district codes. Check the dataset’s hierarchy for the ZCTA and metro/micro area. |
| Code for any other level (American Indian area, urban area, a district for a place you have no address in, and the rest) | No name resolver; its no_match hint gives the level, its parent, and the paging. Enumerate it: see "Levels the resolver cannot name" below. |

Read the resolver's notice before using a code. A match on only part of a name can be the wrong place. A merged city-county government is both a county and a place: take the one the question means ("Macon-Bibb County" is also place 49008).

## Gates

**Pick the survey before the variable.**
- Standard ACS 1-year products generally cover areas of 65,000 or more people; Supplemental Estimates (acs/acsse, K-prefixed tables) generally start at 20,000. Selected population profiles require an area of 500,000 and a subgroup of 65,000; selected subject tables have separate subgroup rules. Continuity and metropolitan-area exceptions apply, so a missing row does not prove an area is below a threshold. For broader coverage, use the corresponding ACS 5-year product and rediscover its variable codes; changing the dataset does not translate them.
- A 5-year estimate describes its whole period, not its last year: report acs/acs5 2024 as "2020–2024", never as "2024".
- Compare 1-year estimates only with 1-year estimates and 5-year only with 5-year, even when a larger area also has a 1-year figure.
- For July 1 population, choose pep/subcounty for incorporated places and county subdivisions (20 states). Select release 2010 for 2000–2010, 2020 for 2010–2019 or 2025 for 2020–2025, then read the year's POPESTIMATE column. The two historical releases also cover states and counties. Urban Honolulu appears only in 2020 and 2025. For other CDPs use acs/acs5 B01003_001E as a period estimate.
- For births, deaths or migration use pep/components. US, regions and states (including Puerto Rico) default to release 2026. Counties and metro/micro areas use 2025. Metro/micro areas lack rates and group quarters. In both population datasets, year selects the release. Use one release for overlapping years because revisions change the estimates, including July 2010 in pep/subcounty. pep/charv covers larger areas and defaults to estimate year 2020 inside its 2023 and 2025 vintages. Where its notice says a later release revised the figures, use that release if it carries the detail you need.
- For jobs, hires, separations or pay by quarter, use timeseries/qwi/sa: by county and industry, also by sex and age. Use cbp for establishment counts, employment-size classes and annual payroll of employers, and timeseries/bds for openings, closings and long-run job flows. QWI's job count includes state and local government, cbp's does not, so do not compare or splice the two.
- For current housing construction and sales, retail sales, homeownership or vacancy rates, or new business applications, use eits/*: eits/resconst (starts, completions, under construction; US and regions), eits/ressales (new houses only), eits/marts (retail, US only), eits/hv (quarterly; US and regions), eits/bfs (also states). For permits below the region use bps; for tenure or vacancy in a state or smaller area use the ACS.
- For who owns businesses (women, veteran, Black, Hispanic, Asian or other owners), use abscs for firms with employees and their employment and payroll, or absnesd for all firms including the self-employed, which is what "how many women-owned businesses" usually means. nonemp counts firms without employees with no owner detail.
- For American Samoa, Guam, the Northern Mariana Islands or the U.S. Virgin Islands, use that area's 2020 files (dec/dp* profile, dec/dhc* detailed tables, suffixes as, gu, mp, vi): the ACS does not cover them, and codes differ between areas and from dec/dp and dec/dhc. Guam is one county (010) there and on geoinfo 2020, but its municipalities are counties (020–190) on cbp and geoinfo 2022.
- For annual county income or poverty use timeseries/poverty/saipe. For uninsured rates use timeseries/healthins/sahie and check the age and income categories. These are model estimates. [Census guidance](https://www.census.gov/programs-surveys/saipe/guidance/comparisons.html) covers state and county median income and all-age poverty from 2006, with no district guidance. Use SAHIE from 2008 for consistent methods. Income is in each year's dollars.
- For historical counts use dec/sf1 for 2000 and 2010. For income or rent in 2000 use dec/sf3. Its sample estimates have sampling error even though the API publishes no margins. Look up codes and groups separately in each vintage.

**Read the margin before claiming a difference.**
- Request the margin-of-error code (M suffix) beside every ACS estimate (E suffix) the answer relies on, except on the comparison profiles and the data-quality tables (B98, B99), which publish none.
- ACS margins are 90 percent confidence intervals; the standard error is the margin divided by 1.645.
- Call two ACS estimates different only when |X1 − X2| > √(MOE1² + MOE2²). Do not treat overlapping or non-overlapping intervals as the test; compute it.
- In a ranking, run that test on any pair whose order the answer leans on. Two places whose difference fails it are not distinguishable, whatever their ranks.
- abscs and absnesd publish relative standard errors in percent (the _S columns), not margins: the standard error is estimate × _S / 100. QWI publishes neither; read each measure's flag.
- A median, quartile, or quintile upper limit flagged `open_ended` falls in the lowest or highest interval of an open-ended distribution ("2,000,000+"), so its figure stands for that interval, not an exact value, and any requested ACS margin is null. The 2020 Island Areas files use this marker too, even on a median year returned as text. Geographies tied at a top or bottom code are not ordered among themselves, whatever order the ranking returns them in.

**Change over time.**
- Use years on census_query_data to compare vintages. Check variable_labels_by_year and variable_concepts_by_year (and the notice) before treating a code as a series: S2701_C05_001E measures the insured share in 2014 and the uninsured share in 2024, and on dec/sf1 codes such as P031001 keep the label "Total" while moving to a different table between 2000 and 2010. With group, a changed table title is listed once under the table ID, and a long list of changed labels is only counted in the notice, so read the codes in variable_labels_by_year. A code renamed between vintages needs every spelling listed (PL001001, P001001, P1_001N), and a year's missing code is not a zero. Identical labels and titles can still cover different populations, so verify the concept and universe with census_get_variable.
- On BDS, SAIPE and SAHIE, year selects the estimate year. Use years or a list in predicates.YEAR for several estimates. To enumerate all, request YEAR in variables without a year selector. Avoid YEAR="*" on these endpoints.
- Consecutive 5-year estimates share four years of data. Compare 5-year periods that do not overlap (2015–2019 with 2020–2024), or 1-year with 1-year.
- Prefer the comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile) for change questions: the earlier period is restated in the vintage's dollars, and each line has a significance column ending in SS, marked `*` where the change is statistically significant at 90 percent and empty where it is not.
- The 5-year comparison profiles generally cover areas of 5,000 or more people. When an area is absent, check its code and coverage; for a change question, fall back to two non-overlapping acs/acs5 vintages and the test above. A single acs/acs5/profile result offers broader geographic coverage but does not preserve comparison history.
- ACS amounts and dollar brackets use each vintage’s dollars, including rents and home values whose labels omit the dollar year. Outside comparison profiles, adjust the earlier figure with the CPI-U-RS ratio of the two years. State that QWI earnings and payroll, business receipts and payroll, retail sales, home prices and permit values also lack inflation adjustment when comparing years.
- To compare explicit ZCTAs across ACS vintages, give the five-digit codes. Supply the state as parent_fips if a vintage requires it. Only codes confirmed under that state carry across to parentless years. A state-scoped wildcard skips those years. Compare by geography_fips because the older geography_geoid can include the state. Boundaries may differ.
- QWI gives one row per quarter, so never add jobs or average monthly earnings across quarters; keep one with predicates {"quarter": "4"} and compare the same quarter across years. Its default ownership total is private plus state and local government with no federal jobs, figures are not seasonally adjusted, and states publish different ranges of quarters. For a metro or micro area, supply one member state as parent_fips (within for a comparison).
- On eits/*, an APERMITS, ASTARTS, ACOMPLETIONS or ASOLD code (ASTARTS_TOTAL_SA) is a seasonally adjusted annual rate: do not add months or report it as one month's count. STARTS_TOTAL and SOLD_TOTAL are the month's own counts. Early in a calendar year the newest data is still the year before, and the latest months are revised.
- abscs and absnesd owner groups do not add up to the total: firms with unclassifiable owners are in the total, and a firm can count under more than one race. Sales and payroll are in $1,000.

**Boundaries change between vintages.**
- Business Dynamics Statistics and QWI use Connecticut’s nine planning regions throughout. For other datasets, the county level is the eight old counties (001–015) in vintages through 2021, the 2020 decennial files included, and nine planning regions (110–190) from the 2022 vintage onward. Permit files (bps) switch a year later, in 2023. Connecticut county figures do not line up across that break. census_resolve_geography answers "Fairfield County, CT" with old county 001 and a notice; for a vintage from 2022, name the planning region ("Western Connecticut Planning Region, CT"). Connecticut tracts and towns keep their codes across the 2022 change and only change county: a town or tract resolves under its planning region, so for a vintage through 2021 list them with geography_fips "*", county_fips "*", and parent_fips "09" (towns at geography_level "county subdivision") and read each under the old county it carries there, instead of passing the resolver's county_fips. A Connecticut county code in the wrong scheme for the vintage comes back empty with a hint naming the scheme that vintage publishes.
- ACS vintages from 2020 onward, and the 2020 decennial files, use 2020 census tracts, which are the tracts census_resolve_geography returns. Earlier vintages use 2010 tracts (2000 tracts for acs/acs5 2009 and the 2000 decennial files), redrawn since, so do not compare a tract across that break by its code, and expect a resolved tract code to be missing in an earlier vintage. A 2000 decennial listing shows a whole-number tract (a code ending in 00) as 4 digits, so Tract 71 is 0071 there; a 6-digit code such as 007100 is read as that form. To find a tract there, list the county's tracts with geography_fips "*" at geography_level "tract" and the same parent_fips and county_fips. Request tract_match on a 2010 or 2020 boundary vintage to find the tracts on the other map. A split can put all of a new tract inside one old tract while covering only part of that old tract. Both percentages describe land. Never use them as population weights.

**Puerto Rico has its own tables.** An ACS table ID ending in PR (B05012PR) covers Puerto Rico only and reads null everywhere else; its national twin, the same ID without PR, reads null in Puerto Rico. The notice states which and names the twin. Take the twin's code only when the notice names it, since the labels must be identical; line numbers do not always match. Otherwise run the census_search_variables call the notice gives, with its dataset, year, and limit, and pick the counterpart by label. A null on a row the table does cover (a national table on a Washington row) is filtered or unpublished there, not the wrong table, and gets no such notice.

**Remainder rows rank last; count them toward a parent's total, not per-geography statistics.** Some levels carry a row for the part of a parent outside every geography at the level. Placeholders stand for no geography of the level: county subdivision 00000, congressional district ZZ, state legislative district ZZZ. Residual rows hold real counts: school district 99999 (and 99997 or 99998 at school district (unified)), tribal subdivision 999 (at geography_level tribal subdivision/remainder, or american indian tribal subdivision on most 2010–2019 ACS 5-year vintages), any voting district named "Voting Districts not defined" whatever its code, and on ecnbasic, abscs and absnesd a county's balance, whose place code is 98 plus the county's code. census_compare_geographies ranks remainder rows after every other row in either direction, keeping their values, and both data tools' notices count them, so do not drop them by hand to rank. Leave placeholders out of any sum or average over the rows; count residual rows toward a state, county, or American Indian area total, but not toward per-district statistics. Placeholders share no name and do not all hold 0 people: Menominee County, Michigan's county subdivision placeholder holds 3 people on dec/pl 2020, and Michigan's hold Great Lakes water on geoinfo.

## Workflows

### Count homes authorized by permit

Choose bps for authorizations. Completions and housing starts are in eits/resconst, for the US and regions only. Compare UNITS with REPORTED_UNITS to separate totals including imputation from office reports. Read period and last_month in sources. Even a December year_to_date file can differ from an annual file. A missing county total tells you neither that permits were zero nor that no office reported. At place level, an office can cover an unincorporated area, and several offices can share one place FIPS. Before 2007, place FIPS codes are unavailable. List offices with geography_fips "*" and use the two-digit state plus six-digit survey ID. Keep each office's geography_geoid for follow-up calls. To rank offices assigned to a county, pair within and within_county. Use parent_fips and county_fips for a query. An office’s county assignment does not apportion its units across county lines.

### Openings, closings and industry breakdowns

Use timeseries/bds for establishment entries and exits or job creation and destruction, 1978–2023. Below the US level use sectors in NAICS, including 31-33, 44-45 and 48-49. A finer code can return no row even where establishments exist. NAICS as a variable or predicate name reads as each vintage's own industry column on every dataset; codes can mean different industries in different revisions.

To order industries within a county, use census_query_data with sort_by set to a requested measure. A wildcard mixes totals and subindustries. Compare peers by listing their codes, for example `{"NAICS2017":["54","62"]}` on cbp 2023. Check the notice before interpreting order. An unchecked withholding flag can leave categories in code order.

To rank counties, pin one industry in census_compare_geographies. An ambiguous_rows error shows examples and distinct counts. Read the observed breakdown with census_query_data. The census_list_predicate_values catalog can include codes outside the selected scope.

### Compare nonemployer businesses by industry

For nonemp 1997–2007, call census_list_predicate_values with geography_level "state" and a configured key. Use NAICS1997 through 2001 and NAICS2002 through 2007. National enumeration returns no codes. In 2002, leaving the industry out returns every industry for each geography, including the total. Adding those rows together counts businesses more than once, as do the per-category rows a filter dimension named in variables returns when no predicate pins it (labelled in record, as a `"*"` predicate does). Copy the string code from record.NAICS2002 into predicates for a comparison, keeping both zeros in `{"NAICS2002":"00"}` for all industries.

### A small area against its containers

For "this tract against its county and state", call census_query_data three times with the same dataset, year, and E and M codes: the tract (with its state, county, and tract codes from census_resolve_geography), then the county, then the state. census_compare_geographies ranks within one level only. Apply the difference test to each pair.

### Towns and townships

In CT, ME, MA, MI, MN, NH, NJ, NY, PA, RI, VT, and WI, put the state after the name ("Cherry Hill, NJ") and census_resolve_geography returns the town or township as a county subdivision: query it at geography_level "county subdivision" with county_subdivision_fips as geography_fips, state_fips as parent_fips, and county_fips. An exact county name still wins ("Plymouth, MA" is Plymouth County); its notice names the town of that name, and geography_type "county subdivision" resolves the town directly. A name shared across counties ("Springfield, PA") comes back ambiguous: re-call with county_fips. In any other state a county subdivision is never picked automatically: it is a statistical division, or a township that cannot act as an incorporated place does, even where it has a government of its own (Ohio, Illinois). Set geography_type "county subdivision" to resolve one.

### Levels the resolver cannot name

A street address already returns its districts, ZCTA, and metro/micro area from census_resolve_geography; enumerate for any other level, or a district of a place you have no address in. The resolver names no district, urban area, or American Indian area: its no_match hint for such a name gives the level, its parent, and the paging below, and for a congressional district written like "WA-07" the direct census_query_data call (the state as parent_fips, the two-digit number as geography_fips; "AK-AL" at-large gets the state's listing).

1. Call census_list_geographies for the dataset and year to get the level's exact name and the parents it requires.
2. Call census_query_data at that level with geography_fips `"*"`, requesting `GEO_ID` if available or a published measure otherwise with `limit` 500, paged with `offset` until the name appears, and supply the parents the level still requires. With `"*"` some levels need fewer parents than a single code does: on the 2020 decennial files county subdivision needs only the state, and the national American Indian area/Alaska Native area/Hawaiian home land level needs none. When following up with a concrete code, replace wildcard parents with the row's concrete parent codes.
3. Pick the row by its geography name, then carry its code and the same parents into the real query, or pass its GEOID (geography_geoid) or full geography_name to census_compare_geographies. Codes match first in scope. Keep the place type and state. A final postal or AP abbreviation expands after an exact name miss, and accents, apostrophes, hyphens and St./Saint need not match. When a name selects several rows, use their full GEOIDs to narrow the result. census_query_data reads GEOIDs for congressional districts, all three school district levels, and both state legislative chambers, a district code with letters included ("0200B", "50A-1").

Towns in the states above are county subdivisions ("Brookline town, Norfolk County, Massachusetts"), not places. To rank every town in a state, call census_compare_geographies at county subdivision within the state; its remainder rows rank last.

### Intersecting geographies

For counties in a metro, tracts in a city, or ZCTAs in a county, query the parent’s `GEO_ID` in the target dataset and vintage. Keep its variant prefix. Pass a collection such as `pseudo(310M700US42660$0500000)` as `ucgid` to either data tool and omit the standard geography level and parents. Comparison can still narrow the collection with `geographies`. Each estimate describes the entire child geography, even when it only partly overlaps the parent. Adding tract populations can therefore overcount a city’s residents.

On a dec/pl 2000 or 2010 voting district collection, keep geography_geoid for collection filters. To look up the district directly, omit ucgid, set geography_level to "voting district", and pass direct_geography_fips as geography_fips. Take parent_fips from the first two digits of direct_geography_geoid and county_fips from the next three. In 2010 the Agawam precinct with collection code `002744` takes `2744` under state `25` and county `013`. Other codes keep leading zeros. If the mapping is missing because the column limit left it no room, the notice says how many variables leave room (48); otherwise, or instead, list the county with geography_fips `"*"` and match by `GEO_ID`. If the listing also lacks a district code, keep the collection row. Never substitute a zero code for a missing value.

If Census rejects a literal code such as `JV/W`, use census_compare_geographies without ucgid. It fetches the county and matches the direct GEOID locally. For Twiggs County in 2010, pass `{"dataset":"dec/pl","year":2010,"variables":["P001001"],"geography_level":"voting district","within":"13","within_county":"289","geographies":["13289JV/W"]}`.

### Density and other per-area measures

No count dataset publishes area. Read it from geoinfo (2020 onward; AREALAND_SQMI is land area in square miles): query the count and AREALAND_SQMI at the same level and codes, pass the same explicit year to both calls since defaults differ by dataset, and divide. The recipe is in census_list_datasets under geoinfo. Areas sit on 2020 tracts; a tract count from 2019 or earlier is on 2010 tracts, so a GEOID join drops every tract the 2020 Census redrew and pairs the codes it kept with 2020 areas. A water-only tract has 0 land area. Where geoinfo returns several rows for one geography (ZCTAs, urban areas, and districts in 2020), request GEO_ID and pin one with predicates {"GEO_ID": "<id>"}.

### A whole table

When the answer needs every line of one table (sex by age B01001, a full DP05 profile), call census_query_data with group set to the table ID instead of listing codes, which stops at 49 per call. It comes back in one row per geography: any codes you also list first, then the table's columns with each estimate beside its margin; annotation columns are dropped, and comparison-profile SS columns stay. variable_labels names every column. One table per call, and not on the business datasets, SAIPE, SAHIE, pep/charv, dec/ddhca, dec/ddhcb, acs/acs1/spp, or the public files (pep/subcounty, pep/components, bps, eits/*): there, list the codes, and set predicates where the dataset takes them (the public files take none but PERIOD on eits/*). Keep the geography narrow, since a wide table over every county can run past the data request's time limit; if it does, list only the codes you need in variables.

### Derived measures

When the answer is a share the Census does not publish:
- Before deriving one, check whether a profile (DP) or subject (S) table already publishes it. A published percentage carries a better margin than one you derive.
- To rank geographies on it, set `denominator` on census_compare_geographies beside `sort_by` (B28002_013E over B28002_001E for households with no internet access), using the table's own total as the denominator. Each row carries `share.percent` and its margin `share.moe` in percentage points.
- The tool does not take a "Not computed" line out of the denominator: its notice names the line, and each share is out of a total that counts it.
- census_query_data returns no share. For one geography, divide or sum the estimates yourself. Margins for sums, shares, ratios, and percent change: [references/derived-estimates.md](references/derived-estimates.md).

### Vocabulary

Codes confirmed in the 2024 vintage; confirm each with census_get_variable in any other vintage before querying.

| Question | Census wording and code |
|:---------|:------------------------|
| Rent burden | "Gross rent as a percentage of household income", B25070 (acs/acs5): lines _007E–_010E are 30.0 percent or more, _011E is "Not computed" |
| Median rent burden | B25071_001E (acs/acs5) |
| Owner cost burden | "Selected monthly owner costs as a percentage of household income", B25091 (acs/acs5): with a mortgage _008E–_011E, without _019E–_022E at 30.0 percent or more; _012E and _023E are "Not computed" |
| Poverty rate | S1701_C03_001E (acs/acs5/subject) |
| Median household income | B19013_001E (acs/acs5) |
| Median home value | "Median value (dollars)", B25077_001E (acs/acs5); "home" is not in its label |
| Unemployment rate | S2301_C04_001E (acs/acs5/subject) |
| Uninsured rate | S2701_C05_001E, "Percent Uninsured" (acs/acs5/subject) |
| Bachelor's degree or higher, age 25+ | S1501_C02_015E (acs/acs5/subject); full detail in B15003 (acs/acs5) |
| Renter-occupied share | DP04_0047PE (acs/acs5/profile) |

## References

- [references/derived-estimates.md](references/derived-estimates.md): margin-of-error formulas for estimates you derive from published ones.
