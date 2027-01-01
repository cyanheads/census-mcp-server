/**
 * @fileoverview Tool to compare variables across multiple geographies at the same level.
 * @module mcp-server/tools/definitions/census-compare-geographies
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describeAcsCoverage } from '@/mcp-server/tools/acs-coverage.js';
import { countySchemesNamed, describeBoundaryChange } from '@/mcp-server/tools/boundary-vintage.js';
import { comparisonSubset } from '@/mcp-server/tools/comparison-subset.js';
import { countLimit } from '@/mcp-server/tools/count-limit.js';
import {
  fileSourcesSchema,
  releaseNotices,
  renderFileSources,
} from '@/mcp-server/tools/file-sources.js';
import {
  fileCoverageHint,
  misplacedCodeHint,
  permitOfficeCountyHint,
  permitOfficeHint,
} from '@/mcp-server/tools/geography-recovery.js';
import { describeShortenedTracts, type Vintage } from '@/mcp-server/tools/geoid-layout.js';
import { selectIndicatorScope } from '@/mcp-server/tools/indicator-scope.js';
import { renderNotice } from '@/mcp-server/tools/notice-trailer.js';
import { describeRemainderRanks, isRemainderRow } from '@/mcp-server/tools/remainder-rows.js';
import {
  computeShare,
  describeNotComputed,
  describeSelfShare,
  describeShareDefinition,
  describeUnsharedRows,
  renderShare,
  type ShareParts,
} from '@/mcp-server/tools/share-estimate.js';
import {
  describeTerritoryGap,
  explainTerritoryMisses,
  stateNamedByEntry,
  type TerritoryMisses,
} from '@/mcp-server/tools/territory-coverage.js';
import {
  directGeographyFields,
  directVtdNotices,
  emptyUcgidHint,
  geographyFields,
  renderGeographyCodes,
  resolveUcgidLevel,
  ucgidInput,
  ucgidScopeErrors,
  vtdGapFor,
} from '@/mcp-server/tools/ucgid-scope.js';
import {
  renderVariable,
  renderVariableLabels,
  toVariableEntry,
  type VariableEntry,
  variableLabels,
} from '@/mcp-server/tools/variable-entry.js';
import {
  describeRenamedInputs,
  readVintageInputs,
  unknownPredicateHint,
} from '@/mcp-server/tools/vintage-inputs.js';
import {
  breakdownColumnsFor,
  describeColumnBudget,
  describeColumnLimit,
  describeNotVariableCodes,
  getCensusApiService,
  needsDirectVtd,
  normalizePredicates,
  observeRecordValues,
  openEndedColumnsFor,
  padFips,
  planQueryColumns,
  queryDataWithSources,
  readVariableCode,
  readVariableEntries,
  readVariableItems,
} from '@/services/census-api/census-api-service.js';
import { censusCallContext } from '@/services/census-api/census-request.js';
import { levelNotSupportedMessage } from '@/services/census-api/errors.js';
import {
  describeLevelReading,
  type LevelReading,
  readGeographyLevel,
  zipLevelHint,
} from '@/services/census-api/geography-level.js';
import type { CensusDataRow } from '@/services/census-api/types.js';
import { fileLevelsAcrossReleases } from '@/services/census-files/census-files.js';
import {
  describeAbsentGeographies,
  describeIndicatorRows,
} from '@/services/census-files/indicator-query.js';
import { preprocessStateScope } from '@/services/geography/us-states.js';
import { isWorkforceDataset } from '@/services/variable-cache/estimate-series.js';
import {
  ambiguousRowDetails,
  codeColumnsFor,
  defaultLabelColumnsFor,
  describeAmbiguousRows,
  describeEmptyPredicatedResult,
  describeSentPredicateValues,
  describeTableSplit,
  describeUnsetPredicates,
  flagColumnsFor,
  getVariableCacheService,
  recordLabelColumnsFor,
  resolveDataset,
  type ShareRelation,
  selectDataYear,
  shareColumnsFor,
  splitUnsetDimensions,
  wildcardColumnsFor,
} from '@/services/variable-cache/variable-cache-service.js';

/** Geographies per page. At the cap, 2 codes are about 118 KB of structuredContent, 49 about 1.3 MB. */
const LIMIT = countLimit({
  tool: 'census_compare_geographies',
  default: 50,
  cap: 500,
  unit: ['geography', 'geographies'],
  describe: (bounds) =>
    `Geographies per page. ${bounds} totalCount counts the matched set before paging; nextOffset reaches the next page.`,
});

const OR = new Intl.ListFormat('en', { type: 'disjunction' });

/** `geographies` entries as a notice lists them — each quoted, since a name holds commas of its own. */
const quoteEntries = (entries: readonly string[]) =>
  entries.map((entry) => `"${entry}"`).join(', ');

/** The input that supplies a parent this tool can scope by — it has none for a tract. */
const scopeInput = (parent: string) => (parent === 'state' ? 'within' : 'within_county');

/** An ACS detailed table line (`B28002_013E`, `B17001A_002E`): its table and line number. */
const DETAILED_LINE = /^([BC]\d{5}[A-Z]*)_(\d{3})E$/;

/** A decennial table line (`P1_003N`, `PCT12_004N`): its table and line number. */
const DECENNIAL_LINE = /^([A-Z]+\d+[A-Z]*)_(\d{3})N$/;

/**
 * The first line of the table `code` is a later line of, read from the code alone: an ACS detailed
 * table's (`B28002_013E` → `B28002_001E`) or a decennial table's (`P1_003N` → `P1_001N`). In a
 * count table that line is the total the others count part of; a median or quintile table's is a
 * statistic of its own. Undefined for the first line itself and for any other shape — a subject or
 * profile column, a business measure — whose table has no line to name. Both patterns are anchored
 * and backtrack over disjoint character runs, so the read is linear in the code's length.
 */
function firstLineOf(code: string): string | undefined {
  const detailed = DETAILED_LINE.exec(code);
  const [, table, line] = detailed ?? DECENNIAL_LINE.exec(code) ?? [];
  if (table === undefined || line === '001') return;
  return `${table}_001${detailed ? 'E' : 'N'}`;
}

export const censusCompareGeographies = tool('census_compare_geographies', {
  title: 'Compare Census Geographies',
  description:
    'Compare one or more variables across multiple geographies at the same level — all counties in a state, all states nationally, or a named set of specific geographies — ranked on the value of one of them, or on its share of another. The public files pep/subcounty, pep/components, bps and eits/* need no API key and accept neither ucgid nor predicates, except that eits/* (housing starts, new home sales, retail sales, homeownership, business applications) ranks one month or quarter picked by PERIOD. Covers queries like "compare median income across WA counties" or "which states have the most people below the poverty line." A count ranks geographies by size, not by rate, so to rank a rate, rank a published percentage: S1701_C03_001E (percent below the poverty level, dataset acs/acs5/subject), DP03_0128PE (the same percentage, acs/acs5/profile), or DP04_0047PE (percent of occupied housing units that are renter-occupied, acs/acs5/profile). Profile and subject tables reach tracts but not block groups. Where the Census publishes no percentage for the share you need, or not at your level, set denominator: the rows then rank on 100 × sort_by ÷ denominator, a share this server computes, with a margin of error derived from the two parts\' margins — an approximation a published percentage\'s own margin does not need (e.g. B28002_013E over B28002_001E for households with no internet access). Omit within to compare all geographies nationally at the level. Suppressed values are decoded to human-readable labels rather than passed through as raw negative sentinels. On the business datasets (cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds), pep/charv, dec/ddhca, dec/ddhcb, and acs/acs1/spp, use predicates to rank within one industry, size class, business owner, or population group — an omitted filter can default to a total or one category. In nonemp 2002, pin one industry to avoid ambiguous_rows, e.g. predicates {"NAICS2002": "00"} for the total. Each row names the defaults that were applied in applied_filters, and census_list_predicate_values enumerates the codes a dimension accepts. Some dec/ddhca and dec/ddhcb tables split the population groups between them, publishing each group at a geography in only one table of the family, so a ranking on one of them leaves out the geographies whose group sits in a sibling table — the notice names those tables. A dataset that publishes several records per geography cannot be ranked until one is pinned: pep/charv publishes an April estimates base and a July estimate, so a comparison that pins neither fails with ambiguous_rows rather than giving every geography two ranks — pass predicates {"MONTH": "7"} for the July estimate. timeseries/qwi/sa (jobs, hires, separations and pay) publishes every quarter, so pin one there with predicates {"quarter": "4"}.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    variables: z
      .array(z.string())
      .describe(
        'Variable codes to compare (e.g., ["B19013_001E", "B19013_001M"]); the ranking is on one of them, set by sort_by, or on its share of denominator. An entry can hold several codes separated by commas, semicolons, or spaces, and punctuation around a code is dropped: "B19013_001E, B19013_001M" is two codes and "B19013_001E." is one. A code holding any character other than a letter, digit, or underscore fails as variable_not_found before any request, naming each such code, and so does a whole table written as group(<ID>), which a comparison does not take. Codes are matched regardless of case and sent in the dataset\'s own spelling, which keys each row — uppercase everywhere except the comparison profiles\' significance columns (CP03_2024to2019_062SS) and timeseries/qwi/sa (EmpEnd). A code the dataset does not list is sent uppercased. At most 49 codes per call, counted after entries are split: the Census API accepts 50 columns per request and every query also sends NAME (SD_NAME on SAIPE school districts), except on timeseries/qwi/sa, which has no name column. On datasets where a label column is added for each filter dimension left unset, or record columns are added (SAIPE, SAHIE, timeseries/bds, cbp, ecnbasic, nonemp, abscs, absnesd, pep/charv, dec/ddhca, dec/ddhcb, acs/acs1/spp), the maximum is lower, and too_many_variables states the exact number for the comparison. The public files take at most 49 too, or 48 on eits/*. A denominator lowers it too: the denominator and each part\'s margin of error or flag are counted apart from the codes, listed or not. On ACS datasets, add the margin-of-error counterpart of a code (same code, E suffix swapped for M) for reliability context. The ACS comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile), the ACS data-quality tables (B98, B99), and the other dataset families (pep, dec, cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds, timeseries/qwi/sa, geoinfo) publish no margins of error. A filter dimension named here with no predicate for it — cbp EMPSZES, pep/charv AGE or YEAR, POPGROUP — puts each geography on one row per category, as a "*" predicate does, which a ranking cannot hold: the comparison fails with ambiguous_rows naming it. Set it in predicates to rank one category.',
      ),
    ucgid: ucgidInput,
    geography_level: z
      .string()
      .optional()
      .describe(
        'The level to compare across (e.g., "state", "county", "tract"). Required for standard scopes; omit for ucgid. A blank value, empty or spaces only, is treated as omitted. Use census_list_geographies to see valid values for the dataset.',
      ),
    within: z
      .preprocess(
        preprocessStateScope,
        z.union([
          z.literal(''),
          z
            .string()
            .regex(/^(\*|\d{1,2})$/, {
              error:
                'Use one state as a FIPS code, postal code, or name. To compare several states, omit within where the level supports a national comparison and pass full GEOIDs in geographies, or make one call per state.',
            })
            .describe('1 to 2 digits, zero-padded here to the 2 the Census stores, or "*".'),
        ]),
      )
      .optional()
      .describe(
        'State FIPS to constrain results (e.g., "53" to compare counties or tracts within WA only). Omit to compare all geographies at the level nationally. Use census_resolve_geography to get state_fips. Pass "*" to span every state on the levels whose hierarchy lets "*" stand in for the state, such as county and place; tract, block group, and county subdivision need one state, as does every level below the state on timeseries/qwi/sa, metro areas included. An empty string is treated as omitted.',
      ),
    within_county: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^(\*|\d{1,3})$/)
          .describe('1 to 3 digits, zero-padded here to the 3 the Census stores, or "*".'),
      ])
      .optional()
      .describe(
        'On bps place, select offices by assigned county in a single state, or use "*" for all. Otherwise use county FIPS to constrain tract or block-group comparisons to a single county within the state specified by within (e.g., "033" for King County). Required when geography_level is "tract" or "block group" and you want county-scoped results. census_resolve_geography returns this as county_fips. Pass "*" to span every county in the state, which is the only way a block-group comparison reaches a whole state; "*" works on the levels whose hierarchy lets it stand in for the county, such as tract and block group. An empty string is treated as omitted.',
      ),
    geographies: z
      .array(z.string())
      .optional()
      .describe(
        'Optional list of specific geographies to include; only these are returned. After codes, entries match full geography_name values in scope, ignoring case, spacing, accents, and apostrophes, with a hyphen or dash read as a space and "St." as "Saint". A final postal abbreviation can stand for the state name, and so can an AP abbreviation after the last comma ("King County, Wash."). A region or division also matches without that word ("South"). A name spelled exactly as published wins over one that only reads alike. All namesakes match and the notice names ambiguous entries. Prefer full GEOIDs — the level concatenated with its parents, e.g. "53033" for King County WA and "06037" for Los Angeles County CA — which are nationally unique and so work across states. Bare level codes ("033") are also accepted but match that code under every parent the comparison leaves open: in every state unless within names one, and in every county unless within_county does. A GEOID is easiest taken from the geography_geoid field of a census_query_data or census_compare_geographies row; from census_resolve_geography, concatenate state_fips, then county_fips when it is present, then fips_summary. On the 2000 Census files (dec/pl, dec/sf1, dec/sf3), whole-number tracts have a 4-digit bare code ("0071") and a full GEOID ("53033007100"). The 6-digit bare code ("007100") and legacy short GEOID ("530330071") also match. Entries that match nothing, and bare codes that match more than one geography, are named in the response notice. A bps place is a permit office. Filter by its state plus six-digit survey ID, or from 2007 by a published place FIPS code for all offices sharing it. Blank entries are ignored, so a list of nothing but blanks compares every geography in scope, as an empty list does.',
      ),
    predicates: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Filter values keyed by variable code, applied to every geography in the comparison — e.g. {"NAICS2017": "5112"} to rank counties by their software-publisher establishment count in cbp. eits/* takes PERIOD alone, one month (2026-11) or quarter (2026-Q3), which also picks the year. Without it, a year with several fails with ambiguous_rows. SAHIE uses AGECAT, SEXCAT, RACECAT and IPRCAT. timeseries/qwi/sa uses industry, ownercode, sex, agegrp, firmage, firmsize and quarter ("1" to "4"), and quarter has to be set. The business datasets (cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds), pep/charv, dec/ddhca, dec/ddhcb, and acs/acs1/spp declare filter dimensions such as industry (NAICS2017/NAICS2022 or NAICS on timeseries/bds), legal form (LFO), size class (EMPSZES/RCPSZES), tax status (TAXSTAT), operation type (TYPOP), sex (SEX), age (AGE), population group (POPGROUP), and business owners (SEX, ETH_GROUP, RACE_GROUP and VET_GROUP on abscs and absnesd, e.g. {"SEX": "002"} for women-owned). For nonemp 2002, set NAICS2002 to select one industry. For defaulted dimensions the Census API substitutes its own value, which is the all-categories total on cbp NAICS2017 but a single population group on dec/ddhca and dec/ddhcb POPGROUP and a single sector on ecnbasic NAICS2022 — so a ranking can read like an overall one without being it. Every dimension left unset here and not named in variables is named in the response notice and its applied default is echoed per row in applied_filters. Keys are matched case-insensitively, and a blank value is treated as omitted. A value of "*", or the dimension named in variables, returns every geography once per category of that dimension, which a ranking cannot hold, so it fails with ambiguous_rows naming the dimension to pin — use census_query_data for a per-category breakdown. Code names vary by dataset and vintage — cbp 2023 uses NAICS2017 while nonemp 2023 uses NAICS2022 — so read them from the notice or from census_search_variables. For industry, NAICS reads as the vintage\'s own column, unless the call also names one such as NAICS2017, and the notice names it. Call census_list_predicate_values for the codes a dimension accepts; NAICS values are standard North American Industry Classification System codes (51 information, 5112 software publishers), except that cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds and timeseries/qwi/sa publish three sectors only as ranges — 31-33 manufacturing, 44-45 retail trade, and 48-49 transportation and warehousing — so a two-digit code inside one, such as 48, returns no row.',
      ),
    dataset: z
      .string()
      .optional()
      .describe(
        'Dataset to query (default: "acs/acs5"). Use census_list_datasets for valid values. Case is ignored, and a two-part code can be given by its last part alone — "acs5" is acs/acs5, "pl" is dec/pl. Three-part codes such as acs/acs5/profile must be given in full. The response echoes the resolved code.',
      ),
    year: z
      .number()
      .optional()
      .describe(
        'Vintage year (default: latest available for the dataset, by level for pep/components). On SAIPE, SAHIE and timeseries/bds, year selects the estimate year, as an alternative to predicates.YEAR. Pin one year per ranking, and on timeseries/qwi/sa one quarter of it in predicates. On eits/*, predicates.PERIOD already names the year.',
      ),
    sort_by: z
      .string()
      .optional()
      .describe(
        'Variable code to rank on (default: the first code in variables), read like a variables entry: matched regardless of case, with punctuation around it dropped ("b19013_001e." is B19013_001E). Must be one of the requested codes, and only one, or the call fails with sort_by_not_requested. Geographies rank on that code\'s own value, so a count ranks by size and only a published percentage such as S1701_C03_001E or DP03_0128PE ranks by rate — unless denominator is set, when they rank on the code\'s share of it. A code column such as COUNTY or NAICS2017 holds codes rather than numbers and ranks nothing.',
      ),
    denominator: z
      .string()
      .optional()
      .describe(
        "Variable code to divide sort_by by, read like sort_by (one code, matched regardless of case, punctuation around it dropped), usually the total sort_by counts part of — e.g. B28002_001E (households) for B28002_013E (households with no internet access). When set, the rows rank on each one's share, 100 × sort_by ÷ denominator, which each row carries in share with its margin of error, and share_of names the two codes. Prefer a published percentage where one answers the question at your level: this share is computed here, and its margin is derived from the two parts' margins by the Census formulas, a proportion when both codes are lines of one detailed (B or C) table and the denominator's line holds sort_by's, a ratio otherwise. The denominator need not be among variables: it is added, returned beside them, and counts toward the column limit with each part's margin-of-error column (ACS) or flag column (cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds, timeseries/qwi/sa). A zero denominator, or a part that holds text, was withheld, falls in an open-ended interval (open_ended), or is empty, leaves a row without a share, ranked after every share. Blank, empty or spaces only, is treated as omitted. Several codes or text that names no column fail with invalid_denominator before any request.",
      ),
    sort_dir: z
      .enum(['asc', 'desc'])
      .optional()
      .describe('Sort direction (default: "desc" — highest value first).'),
    limit: LIMIT.schema,
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Rows to skip in the sorted matched set (default: 0), not a rank. Equal numeric values — estimates, or shares when denominator is set — share competition ranks and are ordered by GEOID. An offset at or past totalCount returns no rows.',
      ),
  }),
  // The names census_list_datasets and census_resolve_geography return these values under, and
  // census_query_data's names for the two parents.
  inputAliases: {
    dataset_id: 'dataset',
    geography_type: 'geography_level',
    state_fips: 'within',
    parent_fips: 'within',
    county_fips: 'within_county',
  },
  output: z.object({
    sources: fileSourcesSchema,
    variable_labels: z
      .record(z.string(), z.string())
      .describe(
        'Map of variable code to its label from the Census data dictionary (e.g. {"B19013_001E": "Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)"}), stated once for the response rather than on every row. Keys follow the order the rows key variables. Built from the request, so every page of one comparison carries the same map, a page past the end included. A code the dictionary gives no label, such as an annotation or flag column (B19013_001EA, EMP_F), has no entry.',
      ),
    rows: z
      .array(
        z
          .object({
            geography_name: z.string().describe('Human-readable geography name.'),
            geography_fips: z
              .string()
              .describe(
                'Local code without its parents (e.g., "033" for King County). Pass it as geography_fips to census_query_data with within as parent_fips and within_county as county_fips where applicable. For dec/pl 2000 and 2010 voting district collections, use direct_geography_fips instead for a direct lookup.',
              ),
            geography_geoid: z
              .string()
              .describe(
                'Full GEOID — the compared level concatenated with its parent levels (e.g., "53033" for King County, "53033000101" for a tract). The tract segment always has six digits, including on dec/pl, dec/sf1 and dec/sf3 in 2000. Nationally unique, unlike geography_fips, so this is the value to pass back in the geographies filter.',
              ),
            ...directGeographyFields.shape,
            variables: z
              .object({})
              .passthrough()
              .describe(
                'Map of variable code to value entry. Each key is a variable code from the variables input, in the dataset\'s spelling — uppercase except the comparison profiles\' significance columns (CP03_2024to2019_062SS) and timeseries/qwi/sa (EmpEnd) — and its label is in variable_labels; each value has: estimate (number|null), moe (number|null, optional), suppressed (boolean), suppression_reason (string, optional), open_ended (true, optional), flag ({code, meaning}, optional), value (string, optional). An estimate of null means one of four things and the other fields say which: suppressed true is a number the Census withheld, a flag with suppressed false is a number that rounds to zero (Z on eits/marts, (z) on eits/hv), a value field is a cell holding text rather than a number (GEO_ID returns "0500000US53033"; every cell of a code column comes back this way, leading zeros kept, as STATE "01", pep/charv AGE "0100", or cbp NAICS2017 "722511"; an annotation column requested by name returns the interval as published, as B19013_001EA "250,000+"), and none of them is a cell with nothing in it — how a Puerto Rico–only table reads outside Puerto Rico and its national twin inside it, where the notice names the table to use, and how an eits/* column reads in a period it is not published for, where the notice names the periods it has. suppression_reason carries the meaning the Census publishes for the sentinel or flag, and a suppressed value ranks after every number in either sort direction. On ACS, an estimate or margin the Census wrote as the symbol for a sentinel (-, N, (X), **, ***, *****), as acs/acs1 and acs/acs5 2010 and the 2008–2009 profiles do in some cells, reads and ranks as that sentinel. On ACS, a margin of error the Census treats as zero (a controlled estimate) is moe 0; the 0 acs/acs5 2009 publishes beside an estimate it could not compute is no margin, and reads suppressed with moe null. On decennial files including the 2020 Island Areas, open_ended marks a median or quartile in the top or bottom open interval. The annotation column gives its limit (1000000+ for 1000001). Island Areas median years remain strings in value. Decennial files have no ACS margin columns. On ACS, open_ended true marks a median, quartile, or quintile upper limit that falls in the lowest or highest interval of an open-ended distribution, so the estimate stands for that interval ("250,000+", "1939-") rather than an exact value: usually the boundary (250001), though acs/acs5 2019 and 2021 write 0 for "1939-". It ranks by that figure, so geographies sharing it are tied; its moe is null, and a share of it has no percent. It is read from the code\'s annotation column, which the request adds while the column limit leaves room, sort_by\'s and then the denominator\'s first (the notice names any code it could not check), from a margin of error of -333333333, and from the cell itself where acs/acs1 and acs/acs5 2010 write the interval in place of the figure ("1939-" reads and ranks as 1939). An M code requested without its E code is read against the E code\'s annotation column the same way, or against the E code\'s own cell on the acs/acs1 and acs/acs5 2010 year columns, and reads suppressed beside an open-ended estimate, where acs/acs5 2009 and acs/acs1 2005–2009 publish 0 and those 2010 columns at times a number. flag is the symbol a business dataset (cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds) published beside the value, or an eits/* file in place of it: a withholding flag comes with suppressed true, and so does a noise or data-quality band beside a 0, which is the range a range column such as EMP_N or RCPTOT_IMP publishes in place of a number; a quality note keeps the estimate. On timeseries/qwi/sa flag is the status code published beside a measure, given for every status but 1 (released as computed): -2, -1, 5 and 11 come with suppressed true, while 6, 7, 9, 10 and 12 mark a derived or distorted value and keep it. A 0 there is a count. Text has no ordering, so sorting on a column of it, a code column such as COUNTY or NAICS2017 included, leaves every row tied and ranked in the order the Census returned them, and the notice says so.',
              ),
            applied_filters: z
              .object({})
              .passthrough()
              .optional()
              .describe(
                'Filter dimensions the comparison left unset, mapped to the defaults the Census API applied. A published label identifies the category (e.g. {"POPGROUP": "European alone"}); a verified default may be shown by code where there is no label (e.g. {"YEAR": "2020"} on pep/charv). Set the dimension in predicates to choose it yourself.',
              ),
            record: z
              .object({})
              .passthrough()
              .optional()
              .describe(
                'Which record the ranking is over, for a dataset that publishes more than one per geography — keyed by the column that separates them, each value carrying a code and a label (e.g. {"MONTH": {"code": "7", "label": "July"}}). Present on every row whenever the dataset publishes such a column, whether predicates pinned it, variables named it, or another predicate narrowed the result to one record per geography. A comparison that would put each geography on several rows fails with ambiguous_rows instead of ranking it, so a ranking that returned at all is a ranking of the single record named here. On eits/* this holds PERIOD, the month or quarter ranked. On the other file datasets it holds row-specific details such as area type or permit office identifiers, which cannot be used as predicates. See sources for files and permit periods.',
              ),
            rank: z
              .number()
              .describe(
                'Competition rank in the matched set before paging (1 = highest when sort_dir is desc), on the value of sort_by, or on share.percent when denominator is set. Equal numeric values share a rank, with gaps after ties: 1, 2, 2, 4. Nonnumeric rows, a row with a null share among them, follow every number with sequential ordinals; an entirely nonnumeric comparison retains Census return order. Remainder rows, each standing for the part of a parent outside every geography at the level, follow every other row, nonnumeric ones included, with sequential ordinals in GEOID order, and keep their values. Placeholders stand for no geography of the level: geography_fips "00000" at the county subdivision level, the part of a county, and "ZZ" at congressional district and "ZZZ" at either state legislative district level, the part of a state. Residual rows hold the people of that part, who count toward the parent: "99999" at each school district level and "99997" and "99998" at school district (unified), the part of a state; "999" at tribal subdivision/remainder or american indian tribal subdivision (that level\'s name on most 2010–2019 ACS 5-year vintages), the part of an American Indian area; and a voting district named "Voting Districts not defined", whatever its code, the part of a county. An economic place, or an ecnbasic 2017 or 2012 place, whose place code is "98" plus its county\'s code is that county\'s balance, whose establishments (firms on abscs and absnesd) count toward the county. On timeseries/qwi/sa, metro area "99999" holds the jobs of a state outside every metro area, which count toward the state.',
              ),
            scope_rank: z
              .number()
              .optional()
              .describe(
                'Rank among all fetched geographies before the geographies filter, using the same competition rule as rank. Present only with a nonempty geographies filter; scopeCount gives the size of that fetched set.',
              ),
            share: z
              .object({
                percent: z
                  .number()
                  .nullable()
                  .describe(
                    '100 × sort_by ÷ denominator, unrounded; rank and scope_rank are on it. Null when the denominator is 0 or either part holds text, was withheld, falls in an open-ended interval, or is empty, and reason says which.',
                  ),
                moe: z
                  .number()
                  .optional()
                  .describe(
                    "Margin of error of percent, in percentage points at the 90 percent level, derived from both parts' published margins by the formula share_of.margin_formula names. Present only where both parts publish one: on ACS, the comparison profiles and the data-quality tables (B98, B99) excepted.",
                  ),
                reason: z.string().optional().describe('Why percent or moe is missing.'),
              })
              .optional()
              .describe(
                "This row's share of denominator, computed by this server from the two codes rather than published by the Census. Present on every row when denominator is set, absent otherwise.",
              ),
          })
          .describe('One ranked geography row with variable values.'),
      )
      .describe(
        'Geographies sorted by the requested variable, or by its share of denominator. Suppressed values are labeled.',
      ),
    share_of: z
      .object({
        numerator: z.string().describe("sort_by, in the dataset's spelling."),
        denominator: z.string().describe("denominator, in the dataset's spelling."),
        margin_formula: z
          .enum(['proportion', 'ratio'])
          .optional()
          .describe(
            "The Census handbook formula each share's margin of error follows: proportion when numerator is denominator or a line under it in one ACS detailed (B or C) table, so it counts part of what denominator counts; ratio for every other pair, profile and subject lines included, whose label paths lay out a table rather than nest. A proportion row whose value under the square root is negative takes the ratio formula. Absent when the shares carry no margin.",
          ),
      })
      .optional()
      .describe(
        "Present only when denominator is set: each row's share is 100 × numerator ÷ denominator, a figure this server computes from the two codes rather than one the Census publishes, and the rows rank on it.",
      ),
  }),

  enrichment: {
    ucgid: z
      .string()
      .optional()
      .describe('Census geography collection used for the query, when supplied.'),
    totalCount: z
      .number()
      .describe('Total geographies matched after the geographies filter, before offset and limit.'),
    truncated: z.boolean().describe('True only when more matched rows remain after this page.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Row offset for the next page, present only when truncated is true. An offset counts rows rather than competition ranks.',
      ),
    scopeCount: z
      .number()
      .optional()
      .describe(
        'Number of fetched geographies before paging and the geographies filter; the denominator for scope_rank. Present for a ucgid collection or when the geographies filter is nonempty.',
      ),
    sortVariable: z
      .string()
      .describe(
        "Variable code the rows are ranked on, in the dataset's spelling, as it keys each row's variables — by its share of denominator when one is set (share_of).",
      ),
    dataset: z.string().describe('Dataset queried.'),
    year: z.number().describe('Vintage or estimate year queried.'),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance when results were truncated or a limit above 500 was served at 500, when the sort column holds no number on any row, saying whether its cells hold text, were withheld, or are empty, or with a denominator no row carries a share, saying whether a part held text, was withheld, fell in an open-ended interval, or was empty, or the denominator was 0 (so the rows are in the order the Census returned them rather than ranked), when sort_by and denominator are the same code, which makes every share 100, when a line the Census labels Not computed sits under the denominator's line in its detailed table, naming it, since each share is then out of a total that counts it, when a geographies entry carrying a 6-digit tract was matched by its first 4 digits because each 2000 Census file (dec/pl, dec/sf1, dec/sf3) lists a tract whose code ends in 00 that way, when geographies entries matched no row, when a bare level code matched more than one geography, when matched geographies are remainder rows (listed under rank) — placeholders, or residual rows whose people (on ecnbasic establishments, on abscs and absnesd firms, on timeseries/qwi/sa jobs) count toward the parent — each the part of a parent outside every geography at the level, with how many, the codes they carry (the name, at voting district), and the last ranks they take, when a requested code in an ACS Puerto Rico–only table, or in a national table with a Puerto Rico twin, reads as an empty cell on a row the table does not cover, judged by the row's own state where its GEOID carries one (by the table alone at us, ZCTA, and CBSA, and not at all at an \"(or part)\" level), with the table's coverage and the twin table to use, naming the twin code only when its label matches and otherwise the census_search_variables call that lists it, or when the dataset declares filter dimensions the comparison left unset — how to narrow scope, raise the limit, correct the FIPS codes, or add the predicates that pin what the ranking covers. Unmatched geographies include applicable ACS publication coverage guidance and variable rediscovery when switching datasets, and, for a tract or block group entry on a vintage before 2020 or a Connecticut or Guam county in the other county scheme, which boundaries that vintage publishes. A geographies entry in a state the vintage publishes no values for (an Island Area, or Puerto Rico on acs/acs1/spp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds and other releases without coverage), at the state level or by the state of its GEOID or name, is named with the datasets that publish values for it in place of the GEOID guidance and ACS coverage, which stay when another entry is unmatched. For an unset dimension it also quotes the label of the default the Census API applied, which is what says whether the ranking is on a total or on one category. On dec/ddhca and dec/ddhcb tables that split the population groups between them, it names the sibling tables a geography left out of the ranking may sit in. Also names any variable codes whose flags could not be checked because the request had no room left under the Census 50-column limit — a withheld value there reads as 0 and ranks as one, or reads as an empty cell where the vintage stores null — and, for the same reason, any ACS or decennial median, quartile, or quintile upper limit whose annotation column could not be read, or M code requested without its E code whose E code's interval could not be checked, which can leave an open-ended estimate reading as an exact figure and an ACS margin as a number; sort_by's and then the denominator's columns are fitted ahead of the rest, and each of these, and a category label left off for the same reason, says how many codes a call like this one checks or labels. Says when a newer Census release revises the estimates, and on eits/* which requested columns are annual rates and which periods a column that reads null is published for.",
      ),
  },
  // The notice quotes unmatched geographies entries and the labels of applied defaults.
  enrichmentTrailer: { notice: { render: renderNotice } },

  errors: [
    ...ucgidScopeErrors,
    {
      reason: 'geography_scope_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The request has neither ucgid nor all required standard geography inputs.',
      recovery: 'Pass geography_level, or use ucgid as the geography scope.',
    },
    {
      reason: 'variables_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No nonblank variable codes were supplied for the comparison.',
      recovery: 'Pass variable codes such as B01003_001E — census_search_variables finds them.',
    },
    {
      reason: 'dataset_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Dataset code is not recognized, even after case and shorthand resolution.',
      thrownBy: 'service',
      recovery: 'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
    },
    {
      reason: 'missing_api_key',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'CENSUS_API_KEY is not configured or the key is invalid.',
      thrownBy: 'service',
      recovery:
        'Set the CENSUS_API_KEY environment variable and restart the server. Register a free key at api.census.gov/data/key_signup.html.',
    },
    {
      reason: 'geography_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested geography level does not exist in this dataset and year.',
      recovery:
        'Call census_list_geographies to see supported geography levels for this dataset and year.',
    },
    {
      reason: 'parent_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The geography level requires a parent FIPS but within, or within_county, was not provided, or within or within_county is "*" where the level\'s hierarchy does not let "*" stand in for that parent. For a level the dataset lists under several hierarchies, no hierarchy accepts the call and the error describes the one closest to accepting it, which can need a parent this tool has no input for. When that hierarchy also does not take a parent the call supplied, the error names that parent to drop as well.',
      recovery:
        'Add the within parameter with the state FIPS from census_resolve_geography state_fips. For tract or block-group levels also add within_county from census_resolve_geography county_fips. Replace a "*" the error names with one concrete code, and drop any parent it names as not accepted.',
    },
    {
      reason: 'parent_not_accepted',
      code: JsonRpcErrorCode.ValidationError,
      when: 'within or within_county names a parent the geography level does not sit within — for a level listed under several hierarchies, one that dropping the parent reaches.',
      recovery:
        'Drop the unaccepted parent. To compare a level’s own codes, put them in geographies. Call census_list_geographies for the accepted parents.',
    },
    {
      reason: 'invalid_year_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A timeseries dataset has competing year selectors, a malformed YEAR predicate or a quarter other than "1" to "4", or an eits/* PERIOD falls outside year.',
      thrownBy: 'service',
      recovery:
        'Select one estimate with year alone, or with PERIOD alone on an eits dataset. Use census_query_data for a series.',
    },
    {
      reason: 'year_not_available',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The dataset does not serve the requested vintage or estimate year.',
      thrownBy: 'service',
      recovery:
        'Retry with a year from available_years in census_list_datasets; the error names the years this dataset serves.',
    },
    {
      reason: 'variable_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The Census API rejected a variable code as unknown for this dataset and year. It names only the first unknown code in a request. Text in variables that names no column — a code holding a character other than a letter, digit, or underscore, an entry with no code at all, or a whole table written as group(<ID>) — fails before any request, every such text named in missingCodes.',
      thrownBy: 'service',
      recovery:
        'When a lookup confirms a sibling dataset publishes the code, the error names it, so compare in that dataset instead. Otherwise use census_search_variables or census_get_variable to confirm codes for this dataset and year.',
    },
    {
      reason: 'too_many_variables',
      code: JsonRpcErrorCode.ValidationError,
      when: "The variable codes plus NAME (SD_NAME for school districts on SAIPE, nothing on timeseries/qwi/sa), the label and record columns added for the dataset, and a denominator's columns (it and each part's margin of error or flag) exceed the 50 columns the Census API accepts per request, or a public file (pep/subcounty, pep/components, bps, eits/*) is asked for more codes than one call carries.",
      recovery:
        'Split the codes across several comparisons of at most the maximum the error states — 49 on ACS and most public files, fewer where label or record columns or a denominator are added.',
    },
    {
      reason: 'variables_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The dataset's variables.json for this year, which the comparison is checked against, came back as HTML or could not be parsed, still failed in transport (a network error, timeout, or unreadable body) once its retries were spent, or could not be fetched within what was left of the shared 50-second upstream budget.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if it persists, the Census metadata endpoint is temporarily unavailable.',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The encoded Census request exceeds 7,400 bytes and cannot be split by geography.',
      recovery:
        'Use shorter geography codes, fewer variables or fewer predicate values. Send a wildcard by itself.',
    },
    {
      reason: 'predicate_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A key in predicates is not a variable in this dataset and year, or the dataset is a public file, which takes none but PERIOD on eits/*.',
      recovery:
        'Remove the unrecognized key. Call census_search_variables on this dataset and year for the codes it does define — predicate names are vintage-specific, so NAICS2017 and NAICS2022 belong to different years.',
    },
    {
      reason: 'sort_by_not_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sort_by names a code that is not among the requested variables, or holds more than one code, so no single column exists to rank on.',
      recovery:
        'Set sort_by to one of the codes in variables, or add that code to variables and rank on it.',
    },
    {
      reason: 'invalid_denominator',
      code: JsonRpcErrorCode.ValidationError,
      when: 'denominator holds more than one code, or text that names no column — a character other than a letter, digit, or underscore, or a whole table written as group(<ID>) — so there is no single column to divide by.',
      recovery:
        'Set denominator to one variable code, usually the total sort_by counts part of, or omit it to rank on the value of sort_by.',
    },
    {
      reason: 'ambiguous_rows',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The dataset publishes several records per geography and the comparison pinned none of them, so every geography would occupy several ranks with different values. A record column such as pep/charv MONTH, eits/* PERIOD, nonemp 2002 NAICS2002 or timeseries/qwi/sa quarter separates them, as does a filter dimension broken down by category — a "*" predicate, or a dimension named in variables with no predicate. On geoinfo 2020 only GEO_ID does, since a ZIP code tabulation area appears once per delineation.',
      recovery:
        'Add the record column named in the error to predicates to pin one record — on pep/charv that is MONTH, where "7" selects the July estimate and "4" the April estimates base. Where only GEO_ID tells the rows apart, no predicate pins one per geography, so compare a vintage that publishes one row per geography instead. census_query_data returns every record for a single geography if you need to see them first — with GEO_ID among the variables where nothing else labels them.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'No geographies were returned for the query, or no row matched any entry in the geographies list.',
      recovery:
        'Confirm the level is populated for this dataset and year with census_list_geographies, and that geographies contains full names from the comparison or valid codes from census_resolve_geography, or for a district, urban area, or American Indian area it cannot name, from census_query_data with geography_fips "*".',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "Census API returned an error, was unreachable, or exceeded the shared 50-second upstream budget or the data request's 40-second ceiling within it. A request the Census API refused outright, rather than failing transiently, is marked not retryable, as is a ucgid response whose row echo cannot be read as a collection identifier. Also raised when a public Census file fails to download or cannot be read.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if the error persists, the Census API may be temporarily unavailable.',
    },
  ],

  async handler(input, ctx) {
    const upstream = censusCallContext(ctx);
    const entries = readVariableEntries(input.variables);
    // Before any request: the Census API answers such a code with an empty 204, which would read as
    // a level with no data. A comparison ranks columns, so a whole table names nothing it takes.
    const notCodes = [...entries.notCodes, ...entries.tables.map((table) => `group(${table})`)];
    if (notCodes.length > 0) {
      const { message, hint } = describeNotVariableCodes(notCodes);
      throw ctx.fail(
        'variable_not_found',
        message,
        {
          missingCodes: notCodes,
          recovery: {
            hint:
              entries.tables.length > 0
                ? `A comparison ranks single columns, not a whole table: list the table's codes instead. ${hint}`
                : hint,
          },
        },
        { literals: ['B01003_001E'] },
      );
    }
    const requestedCodes = entries.codes;
    if (requestedCodes.length === 0) {
      throw ctx.fail('variables_required', 'At least one variable code is required.', {
        variableCount: 0,
      });
    }

    const dataset = resolveDataset(input.dataset, 'acs/acs5');
    const { predicates: givenPredicates } = normalizePredicates(input.predicates);
    const selectedYear = selectDataYear(
      dataset,
      input.year,
      givenPredicates,
      requestedCodes,
      input.geography_level,
    );
    const { limit, clampNotice } = LIMIT.apply(ctx, input.limit);
    // The Census API matches a level name regardless of case and surrounding space, so every check
    // and request below works on the name as geography.json writes it.
    const { ucgid } = input;
    // A blank geography_level names no level; resolveUcgidLevel already reads it as omitted.
    if (ucgid === undefined && !input.geography_level?.trim()) {
      throw ctx.fail('geography_scope_required', 'geography_level is missing.');
    }
    const sortDir = input.sort_dir ?? 'desc';
    // Read as a variables entry is, and compared uppercased as the variables are: a sort key in the
    // caller's casing or punctuation would match nothing and leave every row tied.
    const sortInput = readVariableCode(input.sort_by);
    if (sortInput.kind === 'several') {
      throw ctx.fail(
        'sort_by_not_requested',
        `sort_by "${sortInput.text}" holds more than one code, and a comparison ranks on one.`,
        {
          sortBy: sortInput.text,
          variables: requestedCodes,
          recovery: {
            hint: 'Name one of the requested variables alone in sort_by, or omit sort_by to rank on the first.',
          },
        },
      );
    }
    const sortKey =
      sortInput.kind === 'omitted'
        ? (requestedCodes[0] as string)
        : sortInput.kind === 'code'
          ? sortInput.code
          : sortInput.text;
    // A sort key that names no requested column leaves every row tied, and the Census return order
    // would come back labelled as a ranking. Only the input is needed to tell, so no request is spent.
    if (!requestedCodes.includes(sortKey)) {
      throw ctx.fail(
        'sort_by_not_requested',
        `sort_by "${sortKey}" is not one of the requested variables (${requestedCodes.join(', ')}), so there is nothing to rank on.`,
        { sortBy: sortKey, variables: requestedCodes },
      );
    }
    // A share divides by one column, read as sort_by is. Text that names none fails here, before
    // any request, as the Census API would answer it with an empty 204 that reads as no data.
    const denominatorInput = readVariableCode(input.denominator);
    if (denominatorInput.kind === 'several' || denominatorInput.kind === 'not_code') {
      const { text } = denominatorInput;
      // The example comes from the caller's own sort_by, never another table, which the dataset
      // may not publish: its table's first line, when the code's shape names one.
      const firstLine = firstLineOf(sortKey);
      const total = `usually the total sort_by counts part of${firstLine ? ` (in a count table, its table's first line: ${firstLine} for ${sortKey})` : ''}`;
      const [message, hint] =
        denominatorInput.kind === 'several'
          ? [
              `denominator "${text}" holds more than one code, and a share divides by one.`,
              `Name one code alone in denominator, ${total}, or omit it to rank on sort_by's own value.`,
            ]
          : text.startsWith('group(')
            ? [
                `denominator "${text}" names a whole table, and a share divides by one column.`,
                `Name one column instead, ${total}.`,
              ]
            : [
                `denominator "${text}" is not a variable code.`,
                `A code holds only letters, digits, and underscores, as sort_by's ${sortKey} does; census_search_variables finds the code for a concept.`,
              ];
      // Every code the message and hint quote renders as code, so it can be copied back as sent.
      const quoted = readVariableItems([text]).flatMap((item) =>
        item.kind === 'code' ? [item.code] : [],
      );
      throw ctx.fail(
        'invalid_denominator',
        message,
        { denominator: text, recovery: { hint } },
        { literals: [...quoted, sortKey, ...(firstLine ? [firstLine] : [])] },
      );
    }
    const denominatorKey = denominatorInput.kind === 'code' ? denominatorInput.code : undefined;

    // A comparison takes one PERIOD, so an indicator file has one year to read.
    const indicatorScope = await selectIndicatorScope(
      dataset,
      { year: input.year, predicates: givenPredicates },
      upstream,
    );
    const year = indicatorScope?.years[0] ?? selectedYear;
    const vintage: Vintage = { dataset, year };
    const variableCacheService = getVariableCacheService();
    // Ahead of every request this handler makes. A vintage the dataset does not serve has no metadata
    // either, so leaving the check downstream spends a round trip and reports the wrong problem for a
    // year that is simply wrong.
    variableCacheService.validateYear(dataset, year);
    // Every row returns a share's denominator beside the caller's codes, after them unless they list
    // it themselves.
    const rowCodes =
      denominatorKey === undefined || requestedCodes.includes(denominatorKey)
        ? requestedCodes
        : [...requestedCodes, denominatorKey];
    const {
      predicates,
      wildcards,
      variables: sentCodes,
      renamed,
    } = await readVintageInputs(
      { predicates: givenPredicates, variables: rowCodes },
      vintage,
      upstream,
    );
    const apiService = getCensusApiService();
    const levelText = input.geography_level ?? '';
    const levelReading: LevelReading =
      ucgid === undefined
        ? // The geography.json the check below reads, cached, so this spends no request of its own.
          readGeographyLevel(
            levelText,
            (await apiService.fetchGeographyLevels(dataset, year, upstream)).map((l) => l.name),
          )
        : {
            alias: false,
            level: await resolveUcgidLevel(
              ucgid,
              {
                geography_level: input.geography_level,
                within: input.within,
                within_county: input.within_county,
              },
              dataset,
              year,
              upstream,
            ),
          };
    const { level } = levelReading;

    ctx.log.info('Comparing geographies', {
      variables: requestedCodes,
      ...(denominatorKey !== undefined && { denominator: denominatorKey }),
      geographyLevel: level,
      within: input.within,
      dataset,
      year,
    });

    // Every geography at the level is fetched with a wildcard, then filtered client-side.
    const geographyFips = '*';
    // The Census API matches FIPS literally — `state:5` finds nothing where `state:05` finds
    // Arkansas. Both scopes have a fixed width, so padding is unambiguous. `*` is a scope
    // rather than a code and passes through unpadded.
    const parentFips = padFips(input.within, 2);
    const countyFips = padFips(input.within_county, 3);

    // Validate the level and its parents against the dataset's own geography.json before
    // spending a data query the Census API would reject with an opaque 400.
    const check =
      ucgid !== undefined
        ? { status: 'ok' as const }
        : await apiService.checkGeography(
            {
              dataset,
              year,
              geographyLevel: level,
              geographyFips,
              // No tract input: a hierarchy that needs one is out of this tool's reach.
              scopeParents: ['state', 'county'],
              ...(parentFips !== undefined && { parentFips }),
              ...(countyFips !== undefined && { countyFips }),
            },
            upstream,
          );

    if (check.status === 'level_not_supported') {
      const releaseLevels =
        dataset === 'pep/components' && input.year === undefined
          ? fileLevelsAcrossReleases('pep/components')
          : undefined;
      const availableLevels = releaseLevels
        ? releaseLevels.map((entry) => entry.name)
        : check.availableLevels;
      const zipHint = zipLevelHint(level, availableLevels, { dataset, year });
      throw ctx.fail(
        'geography_not_supported',
        levelNotSupportedMessage(
          level,
          dataset,
          releaseLevels ? undefined : year,
          availableLevels,
          releaseLevels,
        ),
        {
          dataset,
          ...(releaseLevels ? {} : { year }),
          geographyLevel: level,
          availableLevels,
          ...(zipHint && { recovery: { hint: zipHint } }),
        },
      );
    }

    const misplaced =
      check.status !== 'ok' && !input.geographies?.some((code) => code.trim())
        ? misplacedCodeHint(
            level,
            check.unacceptedParents ?? [],
            { state: parentFips, county: countyFips },
            'geographies',
          )
        : '';

    if (check.status === 'parent_required') {
      const missing = check.missingParents;
      // A parent sent as `*` is missing only because this level's hierarchy will not let `*`
      // stand in for it, so the step is a concrete code in its place rather than a new input.
      const starred = missing.filter(
        (parent) =>
          (parent === 'state' && parentFips === '*') || (parent === 'county' && countyFips === '*'),
      );
      const steps = missing.map((parent) => {
        if (parent === 'state') {
          return starred.includes('state')
            ? 'set within to one 2-digit state FIPS instead of "*" (census_resolve_geography returns it as state_fips)'
            : 'add within (census_resolve_geography returns it as state_fips)';
        }
        if (parent === 'county') {
          return starred.includes('county')
            ? 'set within_county to one 3-digit county FIPS instead of "*" (census_resolve_geography returns it as county_fips)'
            : 'add within_county (census_resolve_geography returns it as county_fips)';
        }
        return `scope the comparison by ${parent}, which this tool has no input for — call census_list_geographies and pick a level whose only parents are state and county`;
      });
      // The hierarchy that needs these parents can also refuse one the call sent; naming both
      // changes lets one retry reach it.
      const unaccepted = check.unacceptedParents ?? [];
      if (unaccepted.length > 0) {
        steps.push(`drop ${unaccepted.map(scopeInput).join(' and ')}`);
      }
      throw ctx.fail(
        'parent_required',
        `Geography level "${level}" in ${dataset} (${year}) must be scoped by ${missing.join(' and ')}${starred.length > 0 ? `; "*" does not stand in for ${starred.join(' or ')} here` : ''}${unaccepted.length > 0 ? `, and does not accept ${unaccepted.join(' or ')} as a parent` : ''}.`,
        {
          dataset,
          year,
          geographyLevel: level,
          missingParents: missing,
          ...(unaccepted.length > 0 && { unacceptedParents: unaccepted }),
          recovery: { hint: `${misplaced}To compare at this level, ${steps.join(', and ')}.` },
        },
      );
    }

    if (check.status === 'parent_not_accepted') {
      const inputs = check.unacceptedParents.map(scopeInput);
      const scope =
        check.acceptedParents.length > 0
          ? `it sits within ${check.acceptedParents.join(' and ')} only`
          : 'it sits within no parent geography';
      throw ctx.fail(
        'parent_not_accepted',
        `Geography level "${level}" in ${dataset} (${year}) does not accept ${check.unacceptedParents.join(' or ')} as a parent.`,
        {
          dataset,
          year,
          geographyLevel: level,
          unacceptedParents: check.unacceptedParents,
          acceptedParents: check.acceptedParents,
          recovery: {
            hint: `${misplaced}Drop ${inputs.join(' and ')} — ${scope}, so the comparison needs no other scope. Call census_list_geographies to see the parents each level takes.`,
          },
        },
      );
    }

    // Reject unknown predicate keys before spending the call — the Census API answers them with
    // a 400 whose surfaced message names only the request URL, never which key it rejected.
    const predicateCheck = await variableCacheService.checkPredicates(
      { dataset, year, supplied: Object.keys(predicates) },
      upstream,
    );

    if (predicateCheck.unknown.length > 0) {
      const hint = await unknownPredicateHint(predicateCheck.unknown, vintage, upstream);
      throw ctx.fail(
        'predicate_not_supported',
        `${predicateCheck.unknown.join(', ')} ${predicateCheck.unknown.length === 1 ? 'is not a variable' : 'are not variables'} in ${dataset} (${year}).`,
        {
          dataset,
          year,
          unknownPredicates: predicateCheck.unknown,
          ...(hint && { recovery: { hint } }),
        },
      );
    }

    // The dataset's own spelling of each code, which the request sends and the rows are keyed by.
    // The predicate check has loaded variables.json, so this spends no request, and both readings
    // are one-to-one, so the sort key and the denominator keep their places among the codes.
    const variables = await variableCacheService.resolveSpellings(
      sentCodes,
      dataset,
      year,
      upstream,
    );
    const sortBy = variables[rowCodes.indexOf(sortKey)] as string;
    const denominator =
      denominatorKey === undefined
        ? undefined
        : (variables[rowCodes.indexOf(denominatorKey)] as string);
    const tableSplit = describeTableSplit(variables, dataset, false);

    // A filter dimension named in variables comes back once per category, as a "*" predicate does,
    // so it is labelled like one and named by the ambiguous_rows hint rather than defaulted.
    const { defaulted: unfiltered, requested: namedDimensions } = splitUnsetDimensions(
      predicateCheck.unset,
      variables,
    );
    const defaultLabelColumns = defaultLabelColumnsFor(unfiltered);

    // A dataset that publishes several records per geography answers with one row each. The
    // columns that separate them are requested so an ambiguous ranking can name what to pin.
    const recordDimensions = await variableCacheService.getRecordDimensions(
      dataset,
      year,
      upstream,
    );
    const recordColumns = recordLabelColumnsFor(recordDimensions);

    // Labels, flag columns, and wildcard label columns all come from the same metadata. A code
    // with no entry just has none of them — the data API is the authority on which codes exist.
    const directVtd = needsDirectVtd(dataset, year, ucgid);
    const metadata = await variableCacheService.lookupVariables(
      [...variables, ...wildcards, ...(directVtd ? ['VTD'] : [])],
      dataset,
      year,
      upstream,
    );

    // A margin listed without its estimate is checked against the estimate's annotation column, so
    // the estimate's entry is read too. variables.json is loaded, so this spends no request.
    const estimates = await variableCacheService.lookupVariables(
      variables.flatMap((code) => metadata.get(code)?.estimateCode ?? []),
      dataset,
      year,
      upstream,
    );

    // A share reads its denominator and each part's margin or flag, all required: without a flag a
    // withheld part reads as 0, and without a margin the share's own cannot be derived.
    const shareColumns =
      denominator === undefined ? [] : shareColumnsFor(sortBy, denominator, metadata);
    // The rows rank on sort_by, and a share reads both its parts, so an optional column the limit
    // leaves room for goes to them first: a value withheld or open-ended there misranks a row.
    const fitOrder = [...new Set([sortBy, ...(denominator ? [denominator] : []), ...variables])];
    // Count every column the request will send against the Census API's 50-column limit before
    // spending it. Label columns for "*" dimensions, flag columns, and annotation columns are
    // fitted into what is left.
    const plan = planQueryColumns({
      dataset,
      variables,
      defaultLabelColumns,
      recordColumns,
      breakdownColumns: breakdownColumnsFor(dataset, predicates),
      ...(shareColumns.length > 0 && { shareColumns }),
      wildcardColumns: wildcardColumnsFor(
        [...wildcards, ...namedDimensions],
        recordColumns,
        metadata,
      ),
      flagColumns: flagColumnsFor(fitOrder, metadata),
      annotationColumns: openEndedColumnsFor(fitOrder, new Map([...metadata, ...estimates]), {
        dataset,
        year,
      }),
    });
    if (plan.status === 'over_limit') {
      // A share's columns are counted apart from the codes, wherever the caller lists them.
      const requested = variables.filter((code) => !shareColumns.includes(code)).length;
      const message = describeColumnLimit(requested, plan, undefined, dataset);
      throw ctx.fail('too_many_variables', message, {
        requested,
        maxVariables: plan.maxVariables,
        addedColumns: plan.addedColumns,
        recovery: {
          hint: `Split the codes across comparisons of at most ${plan.maxVariables} each.`,
        },
      });
    }

    // A code column holds text, not a number, so sorting on one ranks nothing and says so.
    const codeColumns = codeColumnsFor(variables, metadata);
    const request = {
      variables,
      geographyLevel: level,
      geographyFips,
      ...(directVtd && { vtdPublished: metadata.has('VTD') }),
      ...(ucgid !== undefined && { ucgid }),
      ...(parentFips !== undefined && { parentFips }),
      ...(countyFips !== undefined && { countyFips }),
      ...(Object.keys(predicates).length > 0 && { predicates }),
      ...(Object.keys(defaultLabelColumns).length > 0 && { defaultLabelColumns }),
      ...(Object.keys(recordColumns).length > 0 && { recordColumns }),
      ...(shareColumns.length > 0 && { shareColumns }),
      ...(plan.wildcardColumns.length > 0 && { wildcardColumns: plan.wildcardColumns }),
      ...(Object.keys(plan.flagColumns).length > 0 && { flagColumns: plan.flagColumns }),
      ...(plan.annotationColumns && { annotationColumns: plan.annotationColumns }),
      ...(codeColumns.length > 0 && { codeColumns }),
      dataset,
      year,
    };
    const {
      rows,
      sources,
      stateHasRows,
      indicators,
      notices: gaps = [],
      missingStates = [],
    } = await queryDataWithSources(apiService, request, upstream);
    const indicatorQuery = {
      geographyLevel: level,
      geographyFips,
      variables,
      year,
      periods: indicatorScope?.periods,
    };
    // A blank entry names no geography, so a list of nothing but blanks is no subset: every
    // geography in scope is compared, with no scope_rank or scopeCount, as for an empty list.
    const subset = [...new Set((input.geographies ?? []).map((g) => g.trim()).filter(Boolean))];
    const hasSubset = subset.length > 0;
    const fileCoverage = fileCoverageHint(dataset, level, year);
    const office = permitOfficeHint(
      dataset,
      level,
      year,
      hasSubset && countyFips && countyFips !== '*' ? `within_county "${countyFips}"` : undefined,
    );

    if (rows.length === 0) {
      // Predicate publication and ACS coverage are possible causes alongside code errors.
      const predicateHint = describeEmptyPredicatedResult(
        unfiltered,
        predicates,
        dataset,
        year,
        variables,
      );
      const coverage = describeAcsCoverage(dataset);
      if (ucgid !== undefined) {
        throw ctx.fail('no_data', `No data returned for ${ucgid} in ${dataset} (${year}).`, {
          dataset,
          year,
          ucgid,
          recovery: { hint: [emptyUcgidHint, predicateHint, coverage].filter(Boolean).join(' ') },
        });
      }
      // The fetch is a "*" listing, so no tract is named yet; a Connecticut within_county in the
      // county scheme the vintage does not publish empties it.
      const boundary = describeBoundaryChange({
        tool: 'census_compare_geographies',
        dataset,
        year,
        level,
        namesTract: false,
        ...countySchemesNamed({ level, vintage, state: parentFips, county: countyFips }, []),
      });
      // A within the vintage publishes no values for at the level is the whole cause of the empty
      // scope. The check of the predicate values sent still follows it, since a value that exists
      // nowhere is a fault of its own; setting a dimension or switching tables cannot fill that state,
      // so that advice is left out.
      const territory = describeTerritoryGap(vintage, level, parentFips ? [parentFips] : []);
      // The workforce series knows which of its own publication rules the comparison met, which none
      // of the general advice below names.
      if (isWorkforceDataset(dataset)) {
        const reason = await apiService.workforce.explainEmpty(request, upstream);
        throw ctx.fail('no_data', `No geographies returned for ${level} in ${dataset} (${year}).`, {
          dataset,
          year,
          geographyLevel: level,
          recovery: { hint: [territory?.text, reason].filter(Boolean).join(' ') },
        });
      }
      const officeFallback = office
        ? !hasSubset && boundary
          ? undefined
          : !hasSubset && countyFips && countyFips !== '*' && stateHasRows
            ? permitOfficeCountyHint('within_county', countyFips, parentFips, year)
            : office
        : `Confirm ${level} is supported in ${dataset} (${year}) with census_list_geographies, and check the state and county FIPS codes with census_resolve_geography.`;
      const hint = territory
        ? [territory.text, describeSentPredicateValues(predicates, dataset, year)]
            .filter(Boolean)
            .join(' ')
        : [predicateHint, coverage, boundary?.text, fileCoverage, officeFallback]
            .filter(Boolean)
            .join(' ');
      throw ctx.fail(
        'no_data',
        `No geographies returned for ${level} in ${dataset} (${year}).`,
        {
          dataset,
          year,
          geographyLevel: level,
          recovery: { hint },
        },
        boundary && { literals: boundary.literals },
      );
    }

    // A rank is a statement about one geography. When the dataset publishes several records per
    // geography and the query pinned none, every geography occupies several ranks with several
    // different values — a ranking that cannot be read correctly, whatever the rows are labelled
    // with. Refusing it and naming what to pin is the only answer that is not misleading.
    const rowsPerGeography = new Map<string, number>();
    for (const row of rows) {
      rowsPerGeography.set(row.geographyGeoid, (rowsPerGeography.get(row.geographyGeoid) ?? 0) + 1);
    }
    const maxRowsPerGeography = Math.max(...rowsPerGeography.values());
    if (maxRowsPerGeography > 1) {
      const observed = observeRecordValues(rows);
      throw ctx.fail(
        'ambiguous_rows',
        rows.length === maxRowsPerGeography * rowsPerGeography.size
          ? `${dataset} (${year}) returned ${maxRowsPerGeography.toLocaleString('en-US')} rows for each ${level}, so a ranking would list every one of them more than once with different values.`
          : `${dataset} (${year}) returned up to ${maxRowsPerGeography.toLocaleString('en-US')} rows per ${level}, so a ranking would list at least one geography more than once.`,
        {
          dataset,
          year,
          geographyLevel: level,
          rowsPerGeography: maxRowsPerGeography,
          ...ambiguousRowDetails(observed),
          recovery: {
            hint: describeAmbiguousRows(observed, predicateCheck.filterDimensions, namedDimensions),
          },
        },
      );
    }

    // A remainder row (a placeholder or a residual row) stands for the part of a parent outside
    // every geography at the level, not for one of them, so it follows every row that does —
    // withheld and text ones included — in either direction, in GEOID order.
    const remainders = new Set(rows.filter((row) => isRemainderRow({ dataset, level }, row)));
    const remainder = (row: CensusDataRow) => remainders.has(row);
    const byGeoid = (a: CensusDataRow, b: CensusDataRow) =>
      a.geographyGeoid < b.geographyGeoid ? -1 : a.geographyGeoid > b.geographyGeoid ? 1 : 0;
    // With a denominator each row ranks on its share of it, and a row whose share is null — a part
    // with no number, or a zero denominator — follows every share as a nonnumeric value does.
    const shareParts: (ShareParts & ShareRelation) | undefined =
      denominator === undefined
        ? undefined
        : {
            numerator: sortBy,
            denominator,
            marginless: [sortBy, denominator].filter((code) => !metadata.get(code)?.moeCode),
            ...(await variableCacheService.relateShareParts(
              sortBy,
              denominator,
              dataset,
              year,
              upstream,
            )),
          };
    const shares =
      shareParts && new Map(rows.map((row) => [row, computeShare(shareParts, row.variables)]));
    const rankValue = (row: CensusDataRow) =>
      shares ? shares.get(row)?.share.percent : row.variables[sortBy]?.estimate;
    const sortedScope = [...rows].sort((a, b) => {
      const aHolds = remainder(a);
      const bHolds = remainder(b);
      if (aHolds || bHolds) return aHolds && bHolds ? byGeoid(a, b) : aHolds ? 1 : -1;
      const aVal = rankValue(a);
      const bVal = rankValue(b);
      if (typeof aVal !== 'number') return typeof bVal === 'number' ? 1 : 0;
      if (typeof bVal !== 'number') return -1;
      if (aVal === bVal) return byGeoid(a, b);
      return sortDir === 'desc' ? bVal - aVal : aVal - bVal;
    });
    // Offsets count rows, while equal numeric values share a competition rank. Use the same
    // rule over the fetched scope and the matched subset before slicing either into pages.
    // Nonnumeric and remainder rows take sequential ordinals.
    const rankRows = (ordered: CensusDataRow[]) => {
      let rank = 0;
      let previous: number | null | undefined;
      return ordered.map((row, index) => {
        const value = rankValue(row);
        if (typeof value !== 'number' || value !== previous || remainder(row)) rank = index + 1;
        previous = value;
        return { row, rank };
      });
    };
    const scopeRanks = new Map(rankRows(sortedScope).map(({ row, rank }) => [row, rank]));
    let filteredRows = sortedScope;
    let unmatchedGeographies: string[] = [];
    let unmatchedBoundary: ReturnType<typeof describeBoundaryChange>;
    let unmatchedTerritory: TerritoryMisses<string> | undefined;
    /** Unmatched entries that neither the territory table nor a missing state accounts for. */
    let unexplained: readonly string[] = [];
    let ambiguousGeographies: string[] = [];
    let ambiguousNames: string[] = [];
    let nameHint: string | undefined;
    let shortened: string | undefined;
    /** Why entries matched nothing, on the files that can say. */
    let fileAdvice = office;
    const collectionFilterHint =
      'A valid GEOID can fall outside this collection. Pass full geography_geoid values from census_query_data using the same ucgid, or omit geographies to see all collection members.';
    if (hasSubset) {
      const selection = comparisonSubset(sortedScope, subset, level, vintage);
      filteredRows = selection.rows;
      unmatchedGeographies = selection.unmatched;
      ambiguousGeographies = selection.ambiguousCodes;
      ambiguousNames = selection.ambiguousNames;
      shortened = describeShortenedTracts(vintage, selection.shortened);
      // An unmatched entry can name a tract the vintage draws differently, or a Connecticut county
      // in the scheme it does not publish — the more specific cause, ahead of the GEOID guidance.
      // A bare block group code is one digit; an entry longer than that carries its tract.
      unmatchedBoundary = describeBoundaryChange({
        tool: 'census_compare_geographies',
        dataset,
        year,
        level,
        namesTract:
          level === 'tract' ||
          (level === 'block group' && unmatchedGeographies.some((entry) => entry.length > 1)),
        ...countySchemesNamed(
          { level, vintage, state: parentFips, county: countyFips },
          unmatchedGeographies.map((entry) => ({ given: entry, sent: entry })),
        ),
      });
      // An entry in a state the vintage publishes no values for at the level — the entry itself at the
      // state level, else the state of its GEOID or name — is explained by the territory table, which
      // leaves a collection's members alone.
      unmatchedTerritory =
        ucgid === undefined
          ? explainTerritoryMisses(vintage, level, unmatchedGeographies, (entry) =>
              stateNamedByEntry(level, entry, vintage),
            )
          : undefined;

      unexplained = (unmatchedTerritory?.unexplained ?? unmatchedGeographies).filter(
        (entry) => !missingStates.includes(stateNamedByEntry(level, entry, vintage) ?? ''),
      );
      if (indicators)
        fileAdvice = describeAbsentGeographies(
          indicators,
          indicatorQuery,
          unexplained.map((entry) => stateNamedByEntry(level, entry, vintage) ?? entry),
          rows,
          'geographies',
        );
      else if (unexplained.some((entry) => /\p{L}/u.test(entry)))
        nameHint = office
          ? 'Use the full geography_name from the permit office listing.'
          : 'Use the full geography_name from an unfiltered comparison. For places and counties, census_resolve_geography also finds codes by name.';
      if (filteredRows.length === 0) {
        const hints =
          unexplained.length === 0
            ? [unmatchedTerritory?.text, ...gaps]
            : fileAdvice
              ? [unmatchedTerritory?.text, fileAdvice, nameHint]
              : [
                  unmatchedTerritory?.text,
                  ...gaps,
                  shortened,
                  unmatchedBoundary?.text,
                  fileCoverage,
                  nameHint,
                  ucgid !== undefined
                    ? collectionFilterHint
                    : 'The geographies filter matches a row\'s full GEOID (level plus parents, e.g. "53033" for a WA county) or its bare level code ("033") when within scopes the comparison to one state. A full geography_name also matches. Take a GEOID from the geography_geoid field of a census_query_data row, or build it from census_resolve_geography by concatenating state_fips, then county_fips when present, then fips_summary.',
                  describeAcsCoverage(dataset),
                  tableSplit,
                ];
        throw ctx.fail(
          'no_data',
          `None of the ${subset.length} requested geographies matched a ${level} in ${dataset} (${year}): ${quoteEntries(subset)}.`,
          {
            dataset,
            year,
            geographyLevel: level,
            ...(ucgid !== undefined && { ucgid }),
            unmatchedGeographies,
            recovery: { hint: hints.filter(Boolean).join(' ') },
          },
          unmatchedBoundary && { literals: unmatchedBoundary.literals },
        );
      }
    }

    const totalCount = filteredRows.length;
    const offset = input.offset ?? 0;
    const rankedRows = rankRows(filteredRows);
    const sliced = rankedRows.slice(offset, offset + limit);
    const end = offset + sliced.length;
    const truncated = end < totalCount;

    const resultRows = sliced.map(({ row, rank }) => {
      const enrichedVariables: Record<string, VariableEntry> = {};
      for (const [code, val] of Object.entries(row.variables)) {
        enrichedVariables[code] = toVariableEntry(val);
      }
      const share = shares?.get(row)?.share;

      return {
        ...geographyFields(row),
        variables: enrichedVariables,
        ...(row.appliedFilters && { applied_filters: row.appliedFilters }),
        ...(row.record && { record: row.record }),
        rank,
        ...(hasSubset && { scope_rank: scopeRanks.get(row) }),
        ...(share && { share }),
      };
    });

    ctx.enrich({
      ...(ucgid !== undefined && { ucgid }),
      totalCount,
      truncated,
      ...(truncated && { nextOffset: end }),
      ...((hasSubset || ucgid !== undefined) && { scopeCount: rows.length }),
      sortVariable: sortBy,
      dataset,
      year,
    });

    const notices: string[] = [];
    // First, since every other notice names the codes as sent.
    const renameNotice = describeRenamedInputs(new Map([[year, renamed]]));
    if (renameNotice) notices.push(renameNotice);
    const levelNotice = describeLevelReading(levelText, levelReading, dataset);
    if (levelNotice) notices.push(levelNotice);
    notices.push(...releaseNotices(sources, dataset, level, year));
    notices.push(...gaps);
    if (indicators)
      notices.push(...describeIndicatorRows(indicators, indicatorQuery, filteredRows));
    // Counts in prose are grouped (3,222); an offset a caller sends back stays bare digits.
    const n = (value: number) => value.toLocaleString('en-US');
    // Lead with the unfiltered-dimension warning: it says the ranking answers a different
    // question, which outranks advice about how much of that ranking was shown.
    if (unfiltered.length > 0) {
      // The API applies the same default to every row, so the first one names them all.
      notices.push(
        describeUnsetPredicates(unfiltered, dataset, year, rows[0]?.appliedFilters ?? {}),
      );
    }
    // On tables that split POPGROUP groups, a geography whose group sits in a sibling table drops
    // out of the ranking, or has no row to match a `geographies` entry, with nothing in the rows
    // to say so.
    if (tableSplit) notices.push(tableSplit);
    // A total that counts a "Not computed" line is wider than the lines a share is usually taken
    // over, which nothing in the rows says.
    if (shareParts && shareParts.notComputed.length > 0) {
      notices.push(describeNotComputed(shareParts.denominator, shareParts.notComputed));
    }
    // Text, a withheld number, and an empty cell have no ordering: every row ties and the ranks are
    // just the order the rows arrived in. The notice says which of the three the column holds, or
    // with a denominator, what kept every row from a share.
    const ranked = filteredRows.some((row) => typeof rankValue(row) === 'number');
    if (ranked && denominator === sortBy) {
      notices.push(describeSelfShare(sortBy, Object.keys(predicates).length > 0));
    } else if (!ranked && shares && shareParts) {
      notices.push(
        describeUnsharedRows(
          shareParts,
          new Set(filteredRows.flatMap((row) => shares.get(row)?.gaps ?? [])),
        ),
      );
    } else if (!ranked) {
      const held = new Set(
        filteredRows.map((row) => {
          const cell = row.variables[sortBy];
          if (cell?.value !== undefined) return 'holds text';
          return cell?.suppressed ? 'was withheld' : 'is empty';
        }),
      );
      const kinds = (['holds text', 'was withheld', 'is empty'] as const).filter((kind) =>
        held.has(kind),
      );
      notices.push(
        `No row carries a number for ${sortBy} — it ${OR.format(kinds)} on every row — so the rows are not ranked: rank follows the order the Census returned them. Set sort_by to a numeric code among the variables to rank on it.`,
      );
    }
    // A Puerto Rico–only ACS table reads a bare null outside Puerto Rico, and its national twin
    // inside it, judged over the matched rows by each row's own state where it carries one.
    const puertoRico = await variableCacheService.describePuertoRicoCoverage(
      { dataset, year, level, rows: filteredRows },
      upstream,
    );
    if (puertoRico) notices.push(puertoRico);
    const remainderRanks = describeRemainderRanks({ dataset, level }, filteredRows);
    if (remainderRanks) notices.push(remainderRanks);
    // A scope input narrows only when the level takes that parent and the comparison left it
    // open; without geography metadata nothing is known about the parents, so none is offered.
    const accepted = check.acceptedParents ?? [];
    const open = (fips: string | undefined) => fips === undefined || fips === '*';
    const scopes = [
      ...(accepted.includes('state') && open(parentFips) ? ['within'] : []),
      ...(accepted.includes('county') && open(countyFips) ? ['within_county'] : []),
    ];
    // A clamped limit is disclosed where the paging sentence goes, ahead of it.
    if (clampNotice) notices.push(clampNotice);
    if (truncated) {
      const ways = [
        `call again with offset: ${end} for the next page`,
        ...(limit < LIMIT.cap ? [`increase the limit parameter (max ${LIMIT.cap})`] : []),
        ...(scopes.length > 0 ? [`use ${scopes.join(' or ')} to narrow the scope`] : []),
        ...(ranked ? ['flip sort_dir to see the other end of the ranking'] : []),
      ];
      const hidden = totalCount - end;
      const options =
        ways.length > 1 ? `${ways.slice(0, -1).join(', ')}, or ${ways.at(-1)}` : ways[0];
      notices.push(
        `Results truncated — ${n(hidden)} more ${hidden === 1 ? 'geography' : 'geographies'} not shown.${options ? ` To see more, ${options}.` : ''}`,
      );
    } else if (offset >= totalCount) {
      notices.push(
        `offset ${n(offset)} is at or past the last of the ${n(totalCount)} matched rows, so no rows are returned. Pass an offset below ${n(totalCount)}; offset: 0 starts from the first row.`,
      );
    } else if (offset > 0) {
      notices.push(
        `Rows ${n(offset + 1)}–${n(end)} of ${n(totalCount)}. This is the last page; offset: 0 starts from the first row.`,
      );
    }
    // Only a numeric tie shares a rank, so a boundary crosses one exactly where the rows on either
    // side of it share their rank — never beside a remainder row or a nonnumeric row.
    const crossesTie = (boundary: number) =>
      boundary > 0 &&
      boundary < rankedRows.length &&
      rankedRows[boundary - 1]?.rank === rankedRows[boundary]?.rank;
    if (sliced.length > 0 && (crossesTie(offset) || crossesTie(end))) {
      notices.push(
        'A page boundary falls inside a numeric tie group; equal values share a rank, and the remaining tied rows are on the adjacent page.',
      );
    }
    // An entry matched in the 4 digits its tract is listed by, named ahead of any entry that
    // matched nothing, which reads against it.
    if (shortened) notices.push(shortened);
    if (ambiguousNames.length)
      notices.push(
        `${quoteEntries(ambiguousNames)} matched more than one ${level}. Use full GEOIDs to distinguish the namesakes.`,
      );
    if (unmatchedGeographies.length > 0) {
      // Entries already explained need neither the GEOID guidance nor coverage.
      const explained = unexplained.length === 0;
      const hints = [
        `No ${level} matched ${unmatchedGeographies.length} of the requested geographies: ${quoteEntries(unmatchedGeographies)}.`,
        unmatchedTerritory?.text,
        unmatchedBoundary?.text,
      ];
      if (!explained)
        hints.push(
          fileCoverage,
          nameHint,
          fileAdvice ??
            (ucgid !== undefined
              ? collectionFilterHint
              : 'Entries must be a full GEOID (level plus parents, e.g. "53033"), a bare level code when within scopes the comparison to one state, or a full geography_name.'),
        );
      notices.push(hints.filter(Boolean).join(' '));
      const coverage = explained ? undefined : describeAcsCoverage(dataset);
      if (coverage) notices.push(coverage);
    }
    // The matches differ in a parent the comparison left open — a state, a county, or a tract no
    // scope input names — so the advice offers only the scope inputs still open.
    if (ambiguousGeographies.length > 0) {
      notices.push(
        `${quoteEntries(ambiguousGeographies)} matched more than one ${level} because a bare level code carries no parent. ${scopes.length > 0 ? `Use ${scopes.join(' or ')} to scope the comparison, or pass` : 'Pass'} full GEOIDs (e.g. "53033") to name exactly the geographies you want.`,
      );
    }
    const budget = describeColumnBudget(plan);
    if (budget) notices.push(budget);
    if (directVtd) {
      notices.push(
        ...directVtdNotices(resultRows, vtdGapFor(request, metadata.has('VTD'), plan.codeRoom)),
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      ...(sources && { sources }),
      variable_labels: variableLabels(variables, metadata),
      rows: resultRows,
      ...(shareParts && {
        share_of: {
          numerator: shareParts.numerator,
          denominator: shareParts.denominator,
          ...(shareParts.marginless.length === 0 && {
            margin_formula: shareParts.nested ? ('proportion' as const) : ('ratio' as const),
          }),
        },
      }),
    };
  },

  format: (result) => {
    const lines: string[] = [`## Geography Comparison\n`];
    lines.push(...renderFileSources(result.sources));
    const legend = renderVariableLabels(result.variable_labels);
    if (legend.length > 0) lines.push(...legend, '');
    // The share is this server's figure, not a published one, so content[] says so before any row.
    if (result.share_of) lines.push(describeShareDefinition(result.share_of), '');

    for (const row of result.rows) {
      const record = Object.entries(row.record ?? {}) as Array<
        [string, { code: string; label: string }]
      >;
      // A ranking on a dataset that publishes several records per geography is a ranking of one
      // of them. Without the record on the heading, content[] readers see a bare rank and cannot
      // tell which record the numbers came from.
      const recordSuffix =
        record.length > 0
          ? ` — ${record.map(([code, value]) => `${code} ${value.code} (${value.label})`).join(' · ')}`
          : '';
      lines.push(`### ${row.rank}. ${row.geography_name}${recordSuffix}`);
      lines.push(...renderGeographyCodes(row));
      if (row.scope_rank !== undefined) lines.push(`**Scope rank:** ${row.scope_rank}`);
      if (row.share) lines.push(renderShare(row.share));
      for (const [code, entry] of Object.entries(row.variables)) {
        lines.push(renderVariable(code, entry as VariableEntry));
      }
      const applied = Object.entries(row.applied_filters ?? {});
      if (applied.length > 0) {
        lines.push(
          `**Applied filter defaults:** ${applied.map(([code, label]) => `${code} = ${String(label)}`).join(' · ')}`,
        );
      }
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
