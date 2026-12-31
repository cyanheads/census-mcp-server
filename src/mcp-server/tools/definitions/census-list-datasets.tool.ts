/**
 * @fileoverview Tool to list available Census Bureau datasets and their vintage years.
 * @module mcp-server/tools/definitions/census-list-datasets
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { renderNotice } from '@/mcp-server/tools/notice-trailer.js';
import { DATASET_AVAILABLE_YEARS } from '@/services/variable-cache/variable-cache-service.js';
import { everyWordMatcher } from '@/services/variable-cache/variable-search.js';

/** The 2020 Island Areas Censuses: a profile and a file of detailed tables for each area. */
const ISLAND_AREA_DATASETS = (
  [
    ['gu', 'Guam', '66', 'county subdivision and place'],
    [
      'vi',
      'the U.S. Virgin Islands',
      '78',
      'county subdivision, estate and place',
      ' (St. Croix, St. John and St. Thomas)',
    ],
    ['as', 'American Samoa', '60', 'county subdivision and place'],
    [
      'mp',
      'the Northern Mariana Islands',
      '69',
      'county subdivision and place',
      ' (Saipan, Tinian and Rota)',
    ],
  ] as const
).flatMap(([suffix, area, state, levels, islands = '']) => [
  {
    datasetId: `dec/dp${suffix}`,
    name: `2020 Island Areas Census Demographic Profile — ${area.replace(/^the /, '')}`,
    description: `2020 Census profile of ${area}${islands} alone (state ${state}), which the ACS does not cover. DP1 holds population by age, race and household, DP2 education, language and place of birth, DP3 employment, health insurance, 2019 income and poverty, DP4 housing, rent and home value. Each line is published as a count with the C suffix (DP1_0001C, total population) and a percent with the P suffix (DP1_0001P). Look codes up in this dataset: the same code can name a different line in dec/dp and in the other Island Areas profiles. Levels are state, county, ${levels}. dec/dhc${suffix} goes down to the block.`,
  },
  {
    datasetId: `dec/dhc${suffix}`,
    name: `2020 Island Areas Census Detailed Tables — ${area.replace(/^the /, '')}`,
    description: `2020 Census detailed tables for ${area}${islands} alone (state ${state}), from the whole area down to the tract, block group and block. P1_001N is total population and H1_001N housing units. Population is not published at the block, where housing units are, and is blank rather than zero in some other small areas; dec/dp${suffix} counts every place. Look codes up in this dataset: the same table ID can hold another subject in dec/dhc and in the other Island Areas files (P12 is household type here and sex by age in dec/dhc). No filter dimension, so each geography comes back on one row.`,
  },
]);

/**
 * Static dataset catalog. Census dataset metadata doesn't change frequently. Vintages are not
 * repeated here — `DATASET_AVAILABLE_YEARS` is what the query path validates against, so
 * advertising a second list would let the two drift.
 */
const DATASETS = [
  {
    datasetId: 'acs/acs5',
    name: 'American Community Survey 5-Year Estimates',
    description:
      'ACS 5-year estimates covering all geographies down to block group. Most reliable for small areas. The default for most use cases.',
  },
  {
    datasetId: 'acs/acs5/profile',
    name: 'ACS 5-Year Data Profiles',
    description:
      'Pre-computed ACS5 social, economic, housing, and demographic profiles. Simpler DP-prefix codes (e.g., DP03_0062E) covering ~80% of common queries. Recommended starting point.',
  },
  {
    datasetId: 'acs/acs5/subject',
    name: 'ACS 5-Year Subject Tables',
    description:
      'ACS5 subject tables with S-prefix codes. Organized by topic (income, poverty, education, housing). More readable than B-table codes.',
  },
  {
    datasetId: 'acs/acs1',
    name: 'American Community Survey 1-Year Estimates',
    description:
      'ACS 1-year estimates — more current but only covers geographies with 65,000+ population. Tracts, block groups, and most rural counties are not available. Note: 2020 ACS1 was not released due to COVID-19.',
  },
  {
    datasetId: 'acs/acs1/profile',
    name: 'ACS 1-Year Data Profiles',
    description:
      'ACS 1-year data profiles with DP-prefix codes. Same coverage restriction as ACS1 (65K+ population geographies only).',
  },
  {
    datasetId: 'acs/acs1/subject',
    name: 'ACS 1-Year Subject Tables',
    description:
      'ACS 1-year subject tables with S-prefix codes, organized by topic (income, poverty, education, housing). Same coverage restriction as ACS1 (geographies with 65,000+ population only), and no 2020 vintage, since the 2020 ACS1 was not released.',
  },
  {
    datasetId: 'acs/acs5/cprofile',
    name: 'ACS 5-Year Comparison Profiles',
    description:
      "ACS 5-year profile lines for the latest period beside the non-overlapping period five years earlier, with CP-prefix codes whose middle segment names the end year of the period — CP03_2024_062E is 2020–2024 median household income and CP03_2019_062E the same line for 2015–2019, both in the vintage year's dollars. The comparison profiles publish no margins of error: no M code exists for any estimate. Geography levels are us, state, county, place, and metropolitan/micropolitan statistical area, with no tract level.",
  },
  {
    datasetId: 'acs/acs1/cprofile',
    name: 'ACS 1-Year Comparison Profiles',
    description:
      'ACS 1-year profile lines for the vintage year beside the four years before it, with CP-prefix codes whose middle segment names the year — CP03_2024_062E is 2024 median household income. The 2021 through 2024 vintages carry 2020 columns that come back as not applicable, since the 2020 ACS1 was not released; later vintages have no 2020 columns. The comparison profiles publish no margins of error: no M code exists for any estimate. Same coverage restriction as ACS1 (geographies with 65,000+ population only).',
  },
  {
    datasetId: 'acs/acsse',
    name: 'ACS 1-Year Supplemental Estimates',
    description:
      'A small set of ACS 1-year tables with K-prefix codes (e.g., K200101_001E, total population by sex), published for geographies with 20,000+ population — smaller areas than the 1-year estimates reach, with far fewer tables. Estimates carry margins of error at the matching M code. No 2020 vintage.',
  },
  {
    datasetId: 'acs/acs1/spp',
    name: 'ACS 1-Year Selected Population Profiles',
    description:
      'ACS 1-year S0201 profiles (e.g., S0201_001E, total population) for one race, ethnic, ancestry, or tribal group at a time. Every value is scoped by the predicate POPGROUP, and a query that omits it is answered for "Total population" — each row names the group under applied_filters. census_list_predicate_values on POPGROUP finds a group code by keyword, such as "filipino". Coverage follows the 1-year estimates, and a group is published only where it is large enough. The 2008 and 2010 vintages exist upstream but are not listed: the Census API answers them with server errors.',
  },
  {
    datasetId: 'pep/charv',
    name: 'Population Estimates Program',
    description:
      'Annual population estimates between decennial censuses, including age, sex, race, and Hispanic origin characteristics. Two vintages are published, 2023 and 2025, with none for 2024, and a call that omits year reads 2025. Each vintage holds every estimate year from 2020 to its own — 2020 through 2025 in the 2025 vintage — reached through the YEAR filter rather than through the year parameter. A later vintage revises the whole series back to April 2020 and replaces the figures of the vintage before it, so read the years you compare from one vintage, not as a trend across two. Filters on SEX, AGE, HISP, POPGROUP, and YEAR; the first four default to their all-categories total, but YEAR defaults to 2020, so set it explicitly to get the year you want — predicates {"YEAR": "2022"} for the 2022 estimate. Separate from the filters, 2020 carries two records per geography — an April 1 estimates base and a July 1 estimate — so a query that pins neither returns two rows with different numbers. MONTH is what separates them, and each row carries it: pass predicates {"MONTH": "7"} for the July estimate or "4" for the April base. census_list_predicate_values enumerates the codes each dimension takes.',
  },
  {
    datasetId: 'pep/subcounty',
    name: 'Population Estimates Program — cities and towns',
    description:
      'Census Bureau files, no API key. July 1 populations for whole incorporated places and county subdivisions in 20 states. Urban Honolulu is the only census-designated place included, in 2020 and 2025. No Puerto Rico. Choose release 2010 for 2000–2010 or 2020 for 2010–2019, both intercensal and also covering states and counties. July 2010 differs between releases. The default 2025 release covers places and subdivisions only, with POPESTIMATE2020 through POPESTIMATE2025 and the April 1 ESTIMATESBASE2020.',
  },
  {
    datasetId: 'pep/components',
    name: 'Population Estimates Program — components of change',
    description:
      'Census Bureau files, no API key. Population, births, deaths and migration. The default release for US, region and state (including DC and Puerto Rico) is 2026. It revises earlier state figures. Counties and metro/micro areas use 2025. Choose year 2025 in variable discovery for those levels. Change starts with April–July 2020, then July to July. Rates per 1,000 start in 2021. Metro and micro areas have neither rates nor group quarters counts.',
  },
  {
    datasetId: 'bps',
    name: 'Building Permits Survey',
    description:
      'Census Bureau files, no API key. New housing authorized by permit, annually or latest common year to date. Check sources for the period. State, metro, permit office (place) and county (from 1990). Micropolitan areas included from 2024. Use UNITS, BUILDINGS or VALUE in dollars, optionally suffixed _1, _2, _3_4 or _5_PLUS and prefixed REPORTED_ to exclude imputation. Place IDs combine state and six-digit survey ID. From 2007, a published place FIPS can match multiple offices. A county filter within a state selects offices by assigned county. Missing coverage does not mean zero, and a county without a total can still have offices. Puerto Rico has a state total in most years. Its only county (1999 and 2000) and permit office (through 2002) row covers all of Puerto Rico, so county code 001 there is not Adjuntas, as it is in other datasets.',
  },
  {
    datasetId: 'eits/resconst',
    name: 'New Residential Construction',
    description:
      'Census Bureau file, no API key. Monthly housing starts, building permits, homes under construction and housing completions, from 1959, for the US and four regions. APERMITS, ASTARTS and ACOMPLETIONS codes (ASTARTS_TOTAL_SA) are seasonally adjusted annual rates, not monthly counts. STARTS_TOTAL is the month\'s own count. Every row is one month in record.PERIOD. Pick one with predicates {"PERIOD": "2026-11"}. For permits by state, county or city, use the Building Permits Survey.',
  },
  {
    datasetId: 'eits/ressales',
    name: 'New Home Sales',
    description:
      "Census Bureau file, no API key. Monthly new home sales, median and average sales prices, homes for sale and months' supply, from 1963 for the US and 1973 for regions. ASOLD_TOTAL_SA is an annual rate, SOLD_TOTAL the month's own count. New single-family houses only, not existing homes. Every row is one month in record.PERIOD.",
  },
  {
    datasetId: 'eits/marts',
    name: 'Advance Monthly Retail Sales',
    description:
      'Census Bureau file, no API key. Monthly retail sales and food services by kind of business, from 1992, US only, in millions of dollars, with month-over-month percent changes. 44X72_SM_SA is total retail and food services sales. The newest month is an advance estimate from a smaller sample and is revised later. Every row is one month in record.PERIOD.',
  },
  {
    datasetId: 'eits/hv',
    name: 'Housing Vacancies and Homeownership',
    description:
      'Census Bureau file, no API key. Quarterly homeownership rate (RATE_HOR, from 1965), rental and homeowner vacancy rates (from 1956) and housing inventory (from the second quarter of 2000), for the US and four regions. Every row is one quarter in record.PERIOD, such as 2026-Q3. For tenure and vacancy in states and smaller areas, use the American Community Survey.',
  },
  {
    datasetId: 'eits/bfs',
    name: 'Business Formation Statistics',
    description:
      'Census Bureau file, no API key. Monthly new business applications (startups) and formations, from July 2004, for the US, regions, states, DC and Puerto Rico. Industry detail is US only. The US total leaves out Puerto Rico, which has applications only. Actual formations (BF_BF4Q, BF_BF8Q) run years behind, since each waits out its window. Projected (PBF) and spliced (SBF) series run to the newest month. Every row is one month in record.PERIOD.',
  },
  {
    datasetId: 'timeseries/bds',
    name: 'Business Dynamics Statistics (BDS)',
    description:
      'Annual establishment openings and closings (ESTABS_ENTRY, ESTABS_EXIT), establishments (ESTAB), jobs created and lost (JOB_CREATION, JOB_DESTRUCTION) for 1978–2023. Use year for one year (default 2023), years for a list or YEAR in variables without a year filter for all. US, states, counties and metro/micro areas. Connecticut uses planning regions throughout. No Puerto Rico. Industry, age and size default to totals. Use NAICS without a year suffix, with sectors below the national level. Manufacturing, retail and transportation use 31-33, 44-45 and 48-49 only, so a two-digit code inside one of these ranges returns no row.',
  },
  {
    datasetId: 'timeseries/qwi/sa',
    name: 'Quarterly Workforce Indicators (QWI) by Sex and Age',
    description:
      'Quarterly jobs, hiring, separations, turnover and pay by county and industry for 1990–2025, from the LEHD program. EmpEnd is jobs at the end of the quarter, HirA hires, Sep separations, TurnOvrS the turnover rate, EarnS average monthly earnings in full-quarter jobs, Payroll total quarterly pay. Use year or years. Each quarter is a row, and predicates {"quarter": "4"} keeps one. States, and within one state its counties, metro/micro areas and workforce investment areas. No national row. Connecticut uses planning regions throughout. States start and stop at different quarters. Alaska ends in 2016 and Michigan in 2021. Unset filters take totals. ownercode counts private employers plus state and local government, without federal jobs, and "A05" is private alone. industry takes NAICS codes of up to four digits, or six for states, with 31-33, 44-45 and 48-49 only as ranges. Also sex, agegrp, and for private employers firmage or firmsize. census_list_predicate_values lists each filter.',
  },
  {
    datasetId: 'timeseries/poverty/saipe',
    name: 'Small Area Income and Poverty Estimates (SAIPE)',
    description:
      'Annual model estimates for the US, states and counties. SAEMHI_PT is median household income in nominal dollars, SAEPOVRTALL_PT the all-age poverty rate. Census comparison guidance for these state and county measures covers 2006–2025. Request published _MOE, _LB90 and _UB90 columns separately. Use GEOID, not GEO_ID. Year selects an estimate (default latest). To see every year, request YEAR in variables with no year filter.',
  },
  {
    datasetId: 'timeseries/poverty/saipe/schdist',
    name: 'Small Area Income and Poverty Estimates (SAIPE) for School Districts',
    description:
      'Annual model estimates for elementary, secondary and unified school districts, plus school district administrative area from 2021. SAEPOVRAT5_17RV_PT gives the poverty rate for related children ages 5–17. Use SD_NAME and GEOID. Year selects an estimate (default latest). The SAIPE state and county comparison guidance does not cover districts.',
  },
  {
    datasetId: 'timeseries/healthins/sahie',
    name: 'Small Area Health Insurance Estimates (SAHIE)',
    description:
      'Annual model estimates for the US, states and counties, with consistent methods from 2008. Year selects an estimate (default latest). PCTUI_PT is the uninsured percentage, by default for people under age 65. AGECAT, SEXCAT, RACECAT and IPRCAT select age, sex, race and income groups. Availability varies by geography. Use GEOID and request published _MOE, _LB90 and _UB90 columns separately.',
  },
  {
    datasetId: 'dec/sf1',
    name: 'Decennial Census Summary File 1 (SF1)',
    description:
      'Age, households, family type and tenure down to blocks. Look up codes for each file and year. Median age P013001 belongs to group P013 in 2000 and P13 in 2010. P037001 covers group quarters in 2000 and average family size in 2010.',
  },
  {
    datasetId: 'dec/sf3',
    name: 'Decennial Census Summary File 3 (SF3)',
    description:
      'Sample estimates of income, poverty, education, rent and home value down to block groups. Subject to sampling error. The API publishes no margins of error. Look up SF3 codes separately from SF1. P037001 covers educational attainment, P053001 median household income and H063001 median gross rent.',
  },
  {
    datasetId: 'dec/pl',
    name: 'Decennial Census Redistricting Data (P.L. 94-171)',
    description:
      'Decennial Census population and housing unit counts used for congressional redistricting. Most granular geography coverage.',
  },
  {
    datasetId: 'dec/dhc',
    name: 'Decennial Census Demographic and Housing Characteristics File (DHC)',
    description:
      '2020 Census counts by age, sex, race, Hispanic origin, household type, and tenure, down to the block for many tables — the file for questions dec/pl cannot answer, such as population by age and sex for a tract (P12_001N is the total of that table). No filter dimension, so each geography comes back on one row.',
  },
  {
    datasetId: 'dec/dp',
    name: 'Decennial Census Demographic Profile',
    description:
      '2020 Census profile of population and housing characteristics. Each line is published as a count with the C suffix (DP1_0001C, total population) and a percent with the P suffix (DP1_0001P).',
  },
  {
    datasetId: 'dec/sdhc',
    name: 'Decennial Census Supplemental Demographic and Housing Characteristics File (S-DHC)',
    description:
      '2020 Census household and family characteristics for the nation and the states only — geography levels us and state. Each cell is published three ways: the estimated count in its COL1 code (e.g., PH7_COL1_R1, population in occupied housing units) and the low and high ends of its 90% interval in the matching COL2 and COL3 codes.',
  },
  {
    datasetId: 'dec/ddhca',
    name: 'Detailed Demographic and Housing Characteristics File A (DDHC-A)',
    description:
      'Detailed demographic and housing characteristics from the Decennial Census, published per detailed race and ethnic group. Every value is scoped by the predicate POPGROUP, and there is no code for all groups combined — the "Total population" code 001 that appears in the dataset dictionary returns nothing at any level. A query that omits POPGROUP is answered with one group the API picks rather than an error, so read the applied_filters label on each row before treating a number as a population total, and use dec/pl P1_001N when the total is what is wanted. T01001 publishes every group, but the sex-by-age tables T02001, T02002, and T02003 split the groups between them: at each geography a group is published in at most one of the three, and many groups in none, with only their T01001 total published there. A query on one table returns nothing for a group another holds there or none of them publishes, and the no_data hint or the response notice names the other two. census_list_predicate_values on POPGROUP finds a group code by keyword.',
  },
  {
    datasetId: 'dec/ddhcb',
    name: 'Detailed Demographic and Housing Characteristics File B (DDHC-B)',
    description:
      'Household type and tenure from the 2020 Census, published per detailed race and ethnic group through the predicate POPGROUP. At each geography a group is published in only one household-type table — T03001 (total only), T03002, T03003, or T03004 — and only one tenure table, T04001 (total only) or T04002, so a query on one table returns nothing for a group another holds there, and the no_data hint or the response notice names the other tables. There is no code for all groups combined: the dictionary declares codes below 1002, and none of them is published. A query that omits POPGROUP is answered with 1002 (European alone) rather than an error, so read the applied_filters label before treating a number as a total. T03001_001N (households) and T04001_001N (occupied housing units) are separate estimates and usually differ for the same group. census_list_predicate_values on POPGROUP finds a group code by keyword.',
  },
  ...ISLAND_AREA_DATASETS,
  {
    datasetId: 'cbp',
    name: 'County Business Patterns',
    description:
      'Annual establishment counts, employment, and payroll for employer businesses, broken out by industry. Queries must set the predicates NAICS2017 (industry; vintages before 2017 use NAICS2012), LFO (legal form of organization), and EMPSZES (employment size class) — omitting one returns the total across every category of it rather than an error, and census_list_predicate_values enumerates the codes each one takes. Manufacturing, retail trade, and transportation and warehousing are published only as the NAICS ranges 31-33, 44-45, and 48-49, so a two-digit code inside one, such as 48, returns no row. Geography levels are us, state, county, metropolitan/micropolitan statistical area, combined statistical area, congressional district, and zip code; census_resolve_geography turns a name into a code for the state, county, metropolitan/micropolitan statistical area, and combined statistical area levels of that set. A congressional district is its zero-padded district number, queried with parent_fips set to the state — "00" for an at-large seat, "98" for the District of Columbia\'s delegate — and follows the congress of the vintage (the 118th in 2021, the 119th in 2023). A zip code is the 5-digit ZIP itself, queried with no parent, and us takes the literal value 1. The Census API publishes vintages back to 1986, but only those listed here accept the NAME column every query here requests.',
  },
  {
    datasetId: 'ecnbasic',
    name: 'Economic Census',
    description:
      'Industry statistics collected every five years — establishments, revenue, payroll, and employment by industry. Queries must set the predicates NAICS2022 (industry; NAICS2017 in the 2017 vintage), TAXSTAT (tax status), and TYPOP (type of operation) — census_list_predicate_values enumerates the codes each one takes, and TAXSTAT and TYPOP are published per industry, so pass within_naics to see theirs. Manufacturing, retail trade, and transportation and warehousing are published only as the NAICS ranges 31-33, 44-45, and 48-49, so a two-digit code inside one, such as 48, returns no row. An unset NAICS is not an all-industry total here: at the national and state levels the API answers with one sector alone — Construction in the 2022 vintage, Mining, quarrying, and oil and gas extraction in 2017 and 2012 — and at finer levels it often returns nothing at all. Each row carries the applied sector under applied_filters, so read it rather than assuming which one this vintage picks. Geography levels in 2022 are us, region, state, county, consolidated city, metropolitan/micropolitan statistical area, metropolitan division, combined statistical area, and economic place; the 2017 and 2012 vintages publish place instead of economic place, keyed by the plain 5-digit place code. census_resolve_geography turns a name into a code for the state, county, place, consolidated city, metropolitan/micropolitan statistical area, combined statistical area, and economic place levels of that set. region is one of four fixed codes — 1 Northeast, 2 Midwest, 3 South, 4 West — and the Economic Census publishes regions for the Construction sector only; metropolitan division needs a code from another source and a CBSA parent that census_query_data has no input for; and us takes the literal value 1.',
  },
  {
    datasetId: 'nonemp',
    name: 'Nonemployer Statistics',
    description:
      'Businesses with no paid employees — sole proprietors, self-employed, and other single-person operations that County Business Patterns excludes. The latest vintage defaults NAICS2022 (industry), LFO (legal form of organization), and RCPSZES (receipts size class) to totals. Use census_list_predicate_values to enumerate the codes. Industry uses NAICS2012 in 2012–2016, NAICS2017 in 2017–2021 and NAICS2022 from 2022. In 1997–2007 only industry applies (NAICS1997 through 2001, NAICS2002 in 2002–2007). Those years have no applied_filters and need a Census API key and geography_level: "state" for industry discovery. In 2002 alone an omitted industry returns one row per industry, identified by record.NAICS2002. Set predicates {"NAICS2002": "00"} for the total. Manufacturing, retail trade, and transportation and warehousing are published only as the NAICS ranges 31-33, 44-45, and 48-49, so a two-digit code inside one, such as 48, returns no row. Geography levels vary by year and in the latest vintage are us, state, county, metropolitan/micropolitan statistical area, and combined statistical area; census_resolve_geography turns a name into a code for every one of those but us, which takes the literal value 1. The 2008 through 2011 vintages exist upstream but reject the NAME column every query here requests, so they are not listed.',
  },
  {
    datasetId: 'abscs',
    name: 'Annual Business Survey — employer firms by owner',
    description:
      'Firms with paid employees by who owns them: women-owned, minority-owned, Black-owned, Hispanic-owned, Asian-owned and veteran-owned businesses. FIRMPDEMP counts firms, EMP employees, and PAYANN (payroll) and RCPPDEMP (sales) are in $1,000. Pick an owner group with SEX, ETH_GROUP, RACE_GROUP or VET_GROUP, e.g. {"SEX": "002"} for women-owned, or send "*" for every group. census_list_predicate_values enumerates the codes. These filters, industry, and firm size, age and location (EMPSZFI, RCPSZFI, YIBSZFI, URSZFI) default to totals. Groups need not add up to the total, which also counts firms with unclassifiable owners, and a firm can count under more than one race. Groups can be combined, such as Black women, though a county can lack the combination. Industry is NAICS2017 through 2021 and NAICS2022 from 2022, and NAICS reads as either. Manufacturing, retail trade, and transportation and warehousing are published only as the NAICS ranges 31-33, 44-45, and 48-49, so a two-digit code inside one, such as 48, returns no row. A column ending in _S is a relative standard error in percent, not a margin of error: FIRMPDEMP_S 5.1 beside 14,047 firms is a standard error of about 716 firms. Every vintage has us, state and metropolitan/micropolitan statistical area. County is in 2017 and 2022–2024, congressional district in 2023 and 2024, and combined statistical area, economic place and metropolitan division in 2017, 2022 and 2024. census_resolve_geography turns a name into a code for all of those but us, which takes the literal value 1, congressional district, which takes its zero-padded district number with parent_fips set to the state, and metropolitan division, which needs a CBSA parent that census_query_data has no input for. In 2017 an economic place takes its 5-digit place code alone. Covers the 50 states and DC, not Puerto Rico or any other territory. Firms without employees are in absnesd.',
  },
  {
    datasetId: 'absnesd',
    name: 'Nonemployer Statistics by Demographics (NES-D) — all firms by owner',
    description:
      'Firms without paid employees (FIRMNOPD, sales RCPNOPD), firms with them (FIRMPDEMP, RCPPDEMP, EMP, PAYANN) and both together (FIRMALL, RCPALL), by who owns them. Use it to count all women-owned, minority-owned or veteran-owned businesses, sole proprietors and other self-employed people included. Sales and payroll are in $1,000. Pick an owner group with SEX, ETH_GROUP, RACE_GROUP or VET_GROUP as in abscs, e.g. {"SEX": "002"} for women-owned. These filters, industry, legal form (LFO), and firm size and location (RCPSZFI, URSZFI) default to totals, and census_list_predicate_values enumerates the codes. Industry is NAICS2017 through 2021 and NAICS2022 from 2022, and NAICS reads as either. Manufacturing, retail trade, and transportation and warehousing are published only as the NAICS ranges 31-33, 44-45, and 48-49, so a two-digit code inside one, such as 48, returns no row. A column ending in _S is a relative standard error in percent, not a margin of error; FIRMNOPD and RCPNOPD have none. Every vintage has us, state and metropolitan/micropolitan statistical area. County starts in 2021, and combined statistical area, economic place and metropolitan division in 2022. At combined statistical areas and economic places, 2023 and 2024 publish only FIRMNOPD and RCPNOPD, and the rest read as withheld. census_resolve_geography turns a name into a code for every level but us, which takes the literal value 1, and metropolitan division, which needs a CBSA parent that census_query_data has no input for. Covers the 50 states and DC, not Puerto Rico or any other territory.',
  },
  {
    datasetId: 'geoinfo',
    name: 'Geography Information — Land Area and Internal Points',
    description:
      'Land area, water area, and internal point of every geography level from us down to block group and ZIP code tabulation area (ZCTA) — the denominator the count datasets lack. AREALAND and AREAWATR are in square meters, AREALAND_SQMI and AREAWATR_SQMI in square miles, and INTPTLAT and INTPTLON are the latitude and longitude of the internal point. No filter dimension and no margins of error. For population density, query the count (e.g., acs/acs5 B01003_001E or dec/pl P1_001N) and AREALAND_SQMI at the same geography level and codes, passing the same year to both calls — each dataset defaults to its own latest vintage — then divide. Areas start with 2020, on that decade\'s tract boundaries; a tract count from 2019 or earlier is on 2010 tracts, so a GEOID join drops every tract the 2020 Census redrew and pairs the codes it kept with 2020 areas. A water-only tract has an AREALAND_SQMI of 0. The 2020 vintage returns ZCTAs, urban areas, congressional districts, and state legislative districts once per delineation it publishes, told apart only by GEO_ID: 8600000US98101 is the 2010 ZCTA acs/acs5 2020 uses, 860Z200US98101 the 2020 ZCTA of dec/dhc and later ACS vintages. Add GEO_ID to variables to label those rows, and pin one with predicates {"GEO_ID": "860Z200US98101"}. The 2021 and 2022 vintages carry 32,923 of the 33,774 2020 ZCTAs; 2023 onward carries all of them.',
  },
];

export const censusListDatasets = tool('census_list_datasets', {
  title: 'List Census Datasets',
  description:
    'Browse available Census Bureau datasets with their supported vintage or estimate years. Use as the starting point when the right dataset is unknown — ACS5, ACS1, and their profile, subject, and comparison tables, population estimates, SAIPE and SAHIE annual model estimates, the decennial census files, the business datasets (County Business Patterns, Business Dynamics Statistics, Quarterly Workforce Indicators, Economic Census, Nonemployer Statistics, and the Annual Business Survey counts of firms by owner), the monthly and quarterly economic indicators (housing starts, new home sales, retail sales, homeownership and vacancy rates, new business applications), and geoinfo (land area and internal points, the denominator for population density) serve different use cases. Pass the dataset_id value to the dataset parameter in other census tools. Each description names the predicates a dataset requires and the geography levels it publishes, both of which vary by dataset.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    filter: z
      .string()
      .optional()
      .describe(
        'Keyword to filter datasets, matched case-insensitively. A dataset matches when its ID, name, or description contains the keyword as typed, or when its name and description hold every word of the keyword as a whole word in any singular, plural, or possessive form, in any order ("profiles" finds a description that says "profile"), as census_search_variables matches words. Omit to list all datasets.',
      ),
  }),
  output: z.object({
    datasets: z
      .array(
        z
          .object({
            dataset_id: z
              .string()
              .describe(
                'Dataset code to pass to the dataset parameter in other tools (e.g., "acs/acs5", "acs/acs5/profile").',
              ),
            name: z.string().describe('Human-readable dataset name.'),
            description: z
              .string()
              .describe('Description of the dataset including coverage and use case guidance.'),
            available_years: z
              .array(z.number())
              .describe(
                'Queryable vintage years, or estimate years on the timeseries datasets. On eits/* they run through the current year, which has no data until its first month or quarter is published. Passing any other year to a tool that takes a dataset and year (census_list_geographies, census_search_variables, census_get_variable, census_list_predicate_values, census_query_data, census_compare_geographies) fails with year_not_available rather than returning data — the list is exhaustive, not a sample. It is narrower than what the Census API hosts: pep/charv publishes its 2020-2022 and 2024 estimates inside its 2023 and 2025 vintages under the YEAR filter, the cbp and nonemp vintages left out reject the NAME column every query here sends, and the Census API answers the acs/acs1/spp 2008 and 2010 vintages with server errors.',
              ),
          })
          .describe('A single Census dataset entry.'),
      )
      .describe('Matching Census datasets.'),
  }),

  enrichment: {
    totalCount: z.number().describe('Total number of matching datasets.'),
    filterApplied: z
      .string()
      .optional()
      .describe('Filter keyword applied to the dataset list, when provided.'),
    notice: z.string().optional().describe('Guidance when no datasets matched the filter keyword.'),
  },
  // The notice quotes the filter.
  enrichmentTrailer: { notice: { render: renderNotice } },

  handler(input, ctx) {
    ctx.log.info('Listing Census datasets', { filter: input.filter });

    let results = DATASETS;
    const filterTrimmed = input.filter?.trim();

    if (filterTrimmed) {
      const filterLower = filterTrimmed.toLowerCase();
      const holdsEveryWord = everyWordMatcher(filterLower);
      results = DATASETS.filter(
        (d) =>
          d.name.toLowerCase().includes(filterLower) ||
          d.description.toLowerCase().includes(filterLower) ||
          d.datasetId.toLowerCase().includes(filterLower) ||
          holdsEveryWord(`${d.name} ${d.description}`),
      );
    }

    ctx.enrich({
      totalCount: results.length,
      ...(filterTrimmed && { filterApplied: filterTrimmed }),
    });
    if (results.length === 0) {
      ctx.enrich.notice(
        `No datasets matched "${filterTrimmed}". Try a broader keyword like "acs" or omit the filter to list all.`,
      );
    }

    return {
      datasets: results.map((d) => ({
        dataset_id: d.datasetId,
        name: d.name,
        description: d.description,
        available_years: DATASET_AVAILABLE_YEARS[d.datasetId] ?? [],
      })),
    };
  },

  format: (result) => {
    const lines: string[] = [`**${result.datasets.length} datasets**\n`];
    for (const d of result.datasets) {
      lines.push(`### ${d.name}`);
      lines.push(`**ID:** \`${d.dataset_id}\``);
      lines.push(d.description);
      lines.push(`**Years:** ${d.available_years.join(', ')}\n`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
