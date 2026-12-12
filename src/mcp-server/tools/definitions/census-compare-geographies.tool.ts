/**
 * @fileoverview Tool to compare variables across multiple geographies at the same level.
 * @module mcp-server/tools/definitions/census-compare-geographies
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describeAcsCoverage } from '@/mcp-server/tools/acs-coverage.js';
import { CONNECTICUT, describeBoundaryChange } from '@/mcp-server/tools/boundary-vintage.js';
import { countLimit } from '@/mcp-server/tools/count-limit.js';
import {
  describeShortenedTracts,
  listedForm,
  splitGeoid,
  type Vintage,
} from '@/mcp-server/tools/geoid-layout.js';
import { renderNotice } from '@/mcp-server/tools/notice-trailer.js';
import { describeRemainderRanks, isRemainderRow } from '@/mcp-server/tools/remainder-rows.js';
import {
  describeTerritoryGap,
  explainTerritoryMisses,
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
} from '@/mcp-server/tools/ucgid-scope.js';
import {
  renderVariable,
  renderVariableLabels,
  toVariableEntry,
  type VariableEntry,
  variableLabels,
} from '@/mcp-server/tools/variable-entry.js';
import {
  describeColumnBudget,
  describeColumnLimit,
  getCensusApiService,
  needsDirectVtd,
  normalizePredicates,
  normalizeVariableCodes,
  observeRecordValues,
  padFips,
  planQueryColumns,
} from '@/services/census-api/census-api-service.js';
import { censusCallContext } from '@/services/census-api/census-request.js';
import { levelNotSupportedMessage } from '@/services/census-api/errors.js';
import type { CensusDataRow } from '@/services/census-api/types.js';
import {
  appliedDefaultDimensions,
  defaultLabelColumnsFor,
  describeAmbiguousRows,
  describeEmptyPredicatedResult,
  describeSentPredicateValues,
  describeTableSplit,
  describeUnsetPredicates,
  flagColumnsFor,
  getVariableCacheService,
  latestYearOf,
  recordLabelColumnsFor,
  resolveDataset,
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

/** The input that supplies a parent this tool can scope by — it has none for a tract. */
const scopeInput = (parent: string) => (parent === 'state' ? 'within' : 'within_county');

/**
 * The Connecticut county codes a comparison names: within_county under a Connecticut within, the
 * county of each full Connecticut GEOID — its own code at the county level, the county it carries
 * below — and, at the county level, a bare code a Connecticut within scopes. `level` is lowercase,
 * as geography.json names it.
 */
function connecticutCountiesNamed(
  level: string,
  within: string | undefined,
  withinCounty: string | undefined,
  entries: readonly string[],
  vintage: Vintage,
): string[] {
  const county = level === 'county';
  return [
    ...(within === CONNECTICUT && withinCounty ? [withinCounty] : []),
    ...entries.flatMap((entry) => {
      const geoid = splitGeoid(level, entry, vintage);
      // A place or district GEOID carries the state alone, so it names no county.
      if (geoid?.parents.state === CONNECTICUT) {
        const code = county ? geoid.code : geoid.parents.county;
        return code ? [code] : [];
      }
      return county && within === CONNECTICUT && entry.length === 3 ? [entry] : [];
    }),
  ];
}

export const censusCompareGeographies = tool('census_compare_geographies', {
  title: 'Compare Census Geographies',
  description:
    'Compare one or more variables across multiple geographies at the same level — all counties in a state, all states nationally, or a named set of specific geographies — ranked on the value of one of them. Covers queries like "compare median income across WA counties" or "which states have the most people below the poverty line." A count ranks geographies by size, not by rate, so to rank a rate, rank a published percentage: S1701_C03_001E (percent below the poverty level, dataset acs/acs5/subject), DP03_0128PE (the same percentage, acs/acs5/profile), or DP04_0047PE (percent of occupied housing units that are renter-occupied, acs/acs5/profile). Profile and subject tables reach tracts but not block groups. Omit within to compare all geographies nationally at the level. Suppressed values are decoded to human-readable labels rather than passed through as raw negative sentinels. On the business datasets (cbp, ecnbasic, nonemp), pep/charv, dec/ddhca, dec/ddhcb, and acs/acs1/spp, use predicates to rank within one industry, size class, or population group — an omitted filter can default to a total or one category. In nonemp 2002, pin one industry to avoid ambiguous_rows, e.g. predicates {"NAICS2002": "00"} for the total. Each row names the defaults that were applied in applied_filters, and census_list_predicate_values enumerates the codes a dimension accepts. Some dec/ddhca and dec/ddhcb tables split the population groups between them, publishing each group at a geography in only one table of the family, so a ranking on one of them leaves out the geographies whose group sits in a sibling table — the notice names those tables. A dataset that publishes several records per geography cannot be ranked until one is pinned: pep/charv publishes an April estimates base and a July estimate, so a comparison that pins neither fails with ambiguous_rows rather than giving every geography two ranks — pass predicates {"MONTH": "7"} for the July estimate.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    variables: z
      .array(z.string())
      .describe(
        'Variable codes to compare (e.g., ["B19013_001E", "B19013_001M"]); the ranking is on one of them, set by sort_by. Codes are matched regardless of case and sent in the dataset\'s own spelling, which keys each row — uppercase everywhere except the comparison profiles\' significance columns (CP03_2024to2019_062SS). A code the dataset does not list is sent uppercased. At most 49 per call: the Census API accepts 50 columns per request and every query also sends NAME. On datasets where a label column is added for each filter dimension left unset, or record columns are added (cbp, ecnbasic, nonemp, pep/charv, dec/ddhca, dec/ddhcb, acs/acs1/spp), the maximum is lower, and too_many_variables states the exact number for the comparison. On ACS datasets, add the margin-of-error counterpart of a code (same code, E suffix swapped for M) for reliability context. The ACS comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile) and the other dataset families (pep, dec, cbp, ecnbasic, nonemp, geoinfo) publish no margins of error.',
      ),
    ucgid: ucgidInput,
    geography_level: z
      .string()
      .optional()
      .describe(
        'The level to compare across (e.g., "state", "county", "tract"). Required for standard scopes; omit for ucgid. A blank value, empty or spaces only, is treated as omitted. Use census_list_geographies to see valid values for the dataset.',
      ),
    within: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^(\*|\d{1,2})$/, {
            error:
              'Use one state FIPS. To compare several states, omit within where the level supports a national comparison and pass full GEOIDs in geographies, or make one call per state.',
          })
          .describe('1 to 2 digits, zero-padded here to the 2 the Census stores, or "*".'),
      ])
      .optional()
      .describe(
        'State FIPS to constrain results (e.g., "53" to compare counties or tracts within WA only). Omit to compare all geographies at the level nationally. Use census_resolve_geography to get state_fips. Pass "*" to span every state on the levels whose hierarchy lets "*" stand in for the state, such as county and place; tract, block group, and county subdivision need one state. An empty string is treated as omitted.',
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
        'County FIPS to constrain tract or block-group comparisons to a single county within the state specified by within (e.g., "033" for King County). Required when geography_level is "tract" or "block group" and you want county-scoped results. census_resolve_geography returns this as county_fips. Pass "*" to span every county in the state, which is the only way a block-group comparison reaches a whole state; "*" works on the levels whose hierarchy lets it stand in for the county, such as tract and block group. An empty string is treated as omitted.',
      ),
    geographies: z
      .array(z.string())
      .optional()
      .describe(
        'Optional list of specific geographies to include; only these are returned. Prefer full GEOIDs — the level concatenated with its parents, e.g. "53033" for King County WA and "06037" for Los Angeles County CA — which are nationally unique and so work across states. Bare level codes ("033") are also accepted but match that code under every parent the comparison leaves open: in every state unless within names one, and in every county unless within_county does. A GEOID is easiest taken from the geography_geoid field of a census_query_data or census_compare_geographies row; from census_resolve_geography, concatenate state_fips, then county_fips when it is present, then fips_summary. On dec/pl 2000, whole-number tracts have a 4-digit bare code ("0071") and a full GEOID ("53033007100"). The 6-digit bare code ("007100") and legacy short GEOID ("530330071") also match. Entries that match nothing, and bare codes that match more than one geography, are named in the response notice. Blank entries are ignored, so a list of nothing but blanks compares every geography in scope, as an empty list does.',
      ),
    predicates: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Filter values keyed by variable code, applied to every geography in the comparison — e.g. {"NAICS2017": "5112"} to rank counties by their software-publisher establishment count in cbp. The business datasets (cbp, ecnbasic, nonemp), pep/charv, dec/ddhca, dec/ddhcb, and acs/acs1/spp declare filter dimensions such as industry (NAICS2017/NAICS2022), legal form (LFO), size class (EMPSZES/RCPSZES), tax status (TAXSTAT), operation type (TYPOP), sex (SEX), age (AGE), and population group (POPGROUP). For nonemp 2002, set NAICS2002 to select one industry. For defaulted dimensions the Census API substitutes its own value, which is the all-categories total on cbp NAICS2017 but a single population group on dec/ddhca and dec/ddhcb POPGROUP and a single sector on ecnbasic NAICS2022 — so a ranking can read like an overall one without being it. Every unset dimension is named in the response notice and its applied default is echoed per row in applied_filters. Keys are matched case-insensitively, and a blank value is treated as omitted. A value of "*" returns every geography once per category of that dimension, which a ranking cannot hold, so it fails with ambiguous_rows naming the dimension to pin — use census_query_data for a per-category breakdown. Code names vary by dataset and vintage — cbp 2023 uses NAICS2017 while nonemp 2023 uses NAICS2022 — so read them from the notice or from census_search_variables. Call census_list_predicate_values for the codes a dimension accepts; NAICS values are standard North American Industry Classification System codes (51 information, 5112 software publishers), except that cbp, ecnbasic, and nonemp publish three sectors only as ranges — 31-33 manufacturing, 44-45 retail trade, and 48-49 transportation and warehousing — so a two-digit code inside one, such as 48, returns no row.',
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
      .describe('Vintage year (default: latest available for the dataset).'),
    sort_by: z
      .string()
      .optional()
      .describe(
        "Variable code to rank on (default: the first code in variables), matched regardless of case like the variables. Must be one of the requested codes, or the call fails with sort_by_not_requested. Geographies rank on that code's own value, so a count ranks by size and only a published percentage such as S1701_C03_001E or DP03_0128PE ranks by rate.",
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
        'Rows to skip in the sorted matched set (default: 0), not a rank. Equal numeric estimates share competition ranks and are ordered by GEOID. An offset at or past totalCount returns no rows.',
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
                'Full GEOID — the compared level concatenated with its parent levels (e.g., "53033" for King County, "53033000101" for a tract). The tract segment always has six digits, including on dec/pl 2000. Nationally unique, unlike geography_fips, so this is the value to pass back in the geographies filter.',
              ),
            ...directGeographyFields.shape,
            variables: z
              .object({})
              .passthrough()
              .describe(
                'Map of variable code to value entry. Each key is a variable code from the variables input, in the dataset\'s spelling — uppercase except the comparison profiles\' significance columns (CP03_2024to2019_062SS) — and its label is in variable_labels; each value has: estimate (number|null), moe (number|null, optional), suppressed (boolean), suppression_reason (string, optional), open_ended (true, optional), flag ({code, meaning}, optional), value (string, optional). An estimate of null means one of three things and the other fields say which: suppressed true is a number the Census withheld, a value field is a cell holding text rather than a number (GEO_ID returns "0500000US53033"; the older ACS profile vintages write not-applicable as "(X)" in a column that is a number elsewhere), and neither is a cell with nothing in it — how a Puerto Rico–only table reads outside Puerto Rico and its national twin inside it; the notice names the table to use. suppression_reason carries the meaning the Census publishes for the sentinel or flag, and a suppressed value ranks after every number in either sort direction. On ACS, a margin of error the Census treats as zero (a controlled estimate) is moe 0. open_ended true marks an ACS median that falls in the lowest or highest interval of an open-ended distribution, so the estimate is that interval\'s boundary (250001 for "250,000+") — it ranks by that figure, so geographies sharing it are tied, and it appears only when the matching M code was requested. flag is the symbol a business dataset (cbp, ecnbasic, nonemp) published beside the value: a withholding flag comes with suppressed true, and so does a noise or data-quality band beside a 0, which is the range a range column such as EMP_N or RCPTOT_IMP publishes in place of a number; a quality note keeps the estimate. Text has no ordering, so sorting on a column of it leaves every row tied and ranked in the order the Census returned them, and the notice says so.',
              ),
            applied_filters: z
              .object({})
              .passthrough()
              .optional()
              .describe(
                'Filter dimensions the comparison left unset, mapped to the defaults the Census API applied. A published label identifies the category (e.g. {"POPGROUP": "European alone"}); a verified default may be shown by code where there is no label (e.g. {"YEAR": "2020"} on pep/charv 2023). Set the dimension in predicates to choose it yourself.',
              ),
            record: z
              .object({})
              .passthrough()
              .optional()
              .describe(
                'Which record the ranking is over, for a dataset that publishes more than one per geography — keyed by the column that separates them, each value carrying a code and a label (e.g. {"MONTH": {"code": "7", "label": "July"}}). Present on every row whenever the dataset publishes such a column, whether predicates pinned it or another predicate narrowed the result to one record per geography. A comparison that would put each geography on several rows fails with ambiguous_rows instead of ranking it, so a ranking that returned at all is a ranking of the single record named here. Absent on the datasets that publish one record per geography.',
              ),
            rank: z
              .number()
              .describe(
                'Competition rank in the matched set before paging (1 = highest when sort_dir is desc). Equal numeric estimates share a rank, with gaps after ties: 1, 2, 2, 4. Nonnumeric rows follow every number with sequential ordinals; an entirely nonnumeric comparison retains Census return order. Remainder rows, each standing for the part of a parent outside every geography at the level, follow every other row, nonnumeric ones included, with sequential ordinals in GEOID order, and keep their values. Placeholders stand for no geography of the level: geography_fips "00000" at the county subdivision level, the part of a county, and "ZZ" at congressional district and "ZZZ" at either state legislative district level, the part of a state. Residual rows hold the people of that part, who count toward the parent: "99999" at each school district level and "99997" and "99998" at school district (unified), the part of a state; "999" at tribal subdivision/remainder or american indian tribal subdivision (that level\'s name on most 2010–2019 ACS 5-year vintages), the part of an American Indian area; and a voting district named "Voting Districts not defined", whatever its code, the part of a county. On ecnbasic, an economic place, or a 2017 or 2012 place, whose place code is "98" plus its county\'s code is that county\'s balance, whose establishments count toward the county.',
              ),
            scope_rank: z
              .number()
              .optional()
              .describe(
                'Rank among all fetched geographies before the geographies filter, using the same competition rule as rank. Present only with a nonempty geographies filter; scopeCount gives the size of that fetched set.',
              ),
          })
          .describe('One ranked geography row with variable values.'),
      )
      .describe('Geographies sorted by the requested variable. Suppressed values are labeled.'),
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
        "Variable code the rows are ranked on, in the dataset's spelling, as it keys each row's variables.",
      ),
    dataset: z.string().describe('Dataset queried.'),
    year: z.number().describe('Vintage year queried.'),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance when results were truncated or a limit above 500 was served at 500, when the sort column holds no number on any row, saying whether its cells hold text, were withheld, or are empty (so the rows are in the order the Census returned them rather than ranked), when a geographies entry carrying a 6-digit tract was matched by its first 4 digits because dec/pl 2000 lists a tract whose code ends in 00 that way, when geographies entries matched no row, when a bare level code matched more than one geography, when matched geographies are remainder rows (listed under rank) — placeholders, or residual rows whose people (on ecnbasic, establishments) count toward the parent — each the part of a parent outside every geography at the level, with how many, the codes they carry (the name, at voting district), and the last ranks they take, when a requested code in an ACS Puerto Rico–only table, or in a national table with a Puerto Rico twin, reads as an empty cell on a row the table does not cover, judged by the row's own state where its GEOID carries one (by the table alone at us, ZCTA, and CBSA, and not at all at an \"(or part)\" level), with the table's coverage and the twin table to use, naming the twin code only when its label matches and otherwise the census_search_variables call that lists it, or when the dataset declares filter dimensions the comparison left unset — how to narrow scope, raise the limit, correct the FIPS codes, or add the predicates that pin what the ranking covers. Unmatched geographies include applicable ACS publication coverage guidance and variable rediscovery when switching datasets, and, for a tract or block group entry on a vintage before 2020 or a Connecticut county in the other county scheme, which boundaries that vintage publishes. A geographies entry in a state the vintage publishes no values for (an Island Area, or Puerto Rico on acs/acs1/spp, ecnbasic, and nonemp), at the state level or by its GEOID's state, is named with the datasets that publish values for it in place of the GEOID guidance and ACS coverage, which stay when another entry is unmatched. For an unset dimension it also quotes the label of the default the Census API applied, which is what says whether the ranking is on a total or on one category. On dec/ddhca and dec/ddhcb tables that split the population groups between them, it names the sibling tables a geography left out of the ranking may sit in. Also names any variable codes whose flags could not be checked because the request had no room left under the Census 50-column limit — a withheld value there reads as 0 and ranks as one.",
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
        'Drop the parent this level does not name. Levels such as urban area, zip code tabulation area, and metropolitan statistical area/micropolitan statistical area are compared nationally with no scope at all; census_list_geographies shows the parents each level takes.',
    },
    {
      reason: 'year_not_available',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The dataset does not serve the requested vintage year.',
      thrownBy: 'service',
      recovery:
        'Retry with a year from available_years in census_list_datasets; the error names the years this dataset serves.',
    },
    {
      reason: 'variable_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The Census API rejected a variable code as unknown for this dataset and year. It names only the first unknown code in a request.',
      thrownBy: 'service',
      recovery:
        'When a lookup confirms a sibling dataset publishes the code, the error names it, so compare in that dataset instead. Otherwise use census_search_variables or census_get_variable to confirm codes for this dataset and year.',
    },
    {
      reason: 'too_many_variables',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The variable codes plus NAME and the label and record columns added for the dataset exceed the 50 columns the Census API accepts per request.',
      recovery:
        'Split the codes across several comparisons of at most the maximum the error states — 49 on ACS, fewer where label or record columns are added.',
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
      reason: 'predicate_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A key in predicates is not a variable in this dataset and year.',
      recovery:
        'Remove the unrecognized key. Call census_search_variables on this dataset and year for the codes it does define — predicate names are vintage-specific, so NAICS2017 and NAICS2022 belong to different years.',
    },
    {
      reason: 'sort_by_not_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sort_by names a code that is not among the requested variables, so no column exists to rank on.',
      recovery:
        'Set sort_by to one of the codes in variables, or add that code to variables and rank on it.',
    },
    {
      reason: 'ambiguous_rows',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The dataset publishes several records per geography and the comparison pinned none of them, so every geography would occupy several ranks with different values. A record column such as pep/charv MONTH or nonemp 2002 NAICS2002 separates them. On geoinfo 2020 only GEO_ID does, since a ZIP code tabulation area appears once per delineation.',
      recovery:
        'Add the record column named in the error to predicates to pin one record — on pep/charv that is MONTH, where "7" selects the July estimate and "4" the April estimates base. Where only GEO_ID tells the rows apart, no predicate pins one per geography, so compare a vintage that publishes one row per geography instead. census_query_data returns every record for a single geography if you need to see them first — with GEO_ID among the variables where nothing else labels them.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'No geographies were returned for the query, or no row matched any entry in the geographies list.',
      recovery:
        'Confirm the level is populated for this dataset and year with census_list_geographies, and that any geographies entries are valid FIPS codes from census_resolve_geography.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "Census API returned an error, was unreachable, or exceeded the shared 50-second upstream budget or the data request's 40-second ceiling within it. A request the Census API refused outright, rather than failing transiently, is marked not retryable, as is a ucgid response whose row echo cannot be read as a collection identifier.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if the error persists, the Census API may be temporarily unavailable.',
    },
  ],

  async handler(input, ctx) {
    const upstream = censusCallContext(ctx);
    const requestedCodes = normalizeVariableCodes(input.variables);
    if (requestedCodes.length === 0) {
      throw ctx.fail('variables_required', 'At least one variable code is required.', {
        variableCount: 0,
      });
    }

    const dataset = resolveDataset(input.dataset, 'acs/acs5');
    const year = input.year ?? latestYearOf(dataset);
    const { limit, clampNotice } = LIMIT.apply(ctx, input.limit);
    // The Census API matches a level name regardless of case and surrounding space, so every check
    // and request below works on the name as geography.json writes it.
    const { ucgid } = input;
    // A blank geography_level names no level; resolveUcgidLevel already reads it as omitted.
    if (ucgid === undefined && !input.geography_level?.trim()) {
      throw ctx.fail('geography_scope_required', 'The request is missing its geography scope.');
    }
    const vintage: Vintage = { dataset, year };
    const sortDir = input.sort_dir ?? 'desc';
    // Compared uppercased, as the variables are: a sort key in the caller's casing would match
    // nothing and leave every row tied.
    const sortKey = input.sort_by?.trim().toUpperCase() || (requestedCodes[0] as string);
    // A sort key that names no requested column leaves every row tied, and the Census return order
    // would come back labelled as a ranking. Only the input is needed to tell, so no request is spent.
    if (!requestedCodes.includes(sortKey)) {
      throw ctx.fail(
        'sort_by_not_requested',
        `sort_by "${sortKey}" is not one of the requested variables (${requestedCodes.join(', ')}), so there is nothing to rank on.`,
        { sortBy: sortKey, variables: requestedCodes },
      );
    }

    const variableCacheService = getVariableCacheService();
    // Ahead of the geography check, which is the first request this handler makes. A vintage the
    // dataset does not serve has no geography metadata either, so leaving the check downstream
    // spends a round trip and reports the wrong problem for a year that is simply wrong.
    variableCacheService.validateYear(dataset, year);
    const level =
      ucgid === undefined
        ? (input.geography_level?.trim().toLowerCase() ?? '')
        : await resolveUcgidLevel(
            ucgid,
            {
              geography_level: input.geography_level,
              within: input.within,
              within_county: input.within_county,
            },
            dataset,
            year,
            upstream,
          );

    ctx.log.info('Comparing geographies', {
      variables: requestedCodes,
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

    const apiService = getCensusApiService();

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
      throw ctx.fail(
        'geography_not_supported',
        levelNotSupportedMessage(level, dataset, year, check.availableLevels),
        {
          dataset,
          year,
          geographyLevel: level,
          availableLevels: check.availableLevels,
        },
      );
    }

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
          recovery: { hint: `To compare at this level, ${steps.join(', and ')}.` },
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
            hint: `Drop ${inputs.join(' and ')} — ${scope}, so the comparison needs no other scope. Call census_list_geographies to see the parents each level takes.`,
          },
        },
      );
    }

    // Reject unknown predicate keys before spending the call — the Census API answers them with
    // a 400 whose surfaced message names only the request URL, never which key it rejected.
    const { predicates, wildcards } = normalizePredicates(input.predicates);
    const predicateCheck = await variableCacheService.checkPredicates(
      { dataset, year, supplied: Object.keys(predicates) },
      upstream,
    );

    if (predicateCheck.unknown.length > 0) {
      throw ctx.fail(
        'predicate_not_supported',
        `${predicateCheck.unknown.join(', ')} ${predicateCheck.unknown.length === 1 ? 'is not a variable' : 'are not variables'} in ${dataset} (${year}).`,
        {
          dataset,
          year,
          unknownPredicates: predicateCheck.unknown,
        },
      );
    }

    // The dataset's own spelling of each code, which the request sends and the rows are keyed by.
    // The predicate check has loaded variables.json, so this spends no request, and the mapping is
    // one-to-one, so the sort key keeps its place among the codes.
    const variables = await variableCacheService.resolveSpellings(
      requestedCodes,
      dataset,
      year,
      upstream,
    );
    const sortBy = variables[requestedCodes.indexOf(sortKey)] as string;
    const tableSplit = describeTableSplit(variables, dataset, false);

    const unfiltered = appliedDefaultDimensions(predicateCheck.unset, dataset, year, variables);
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

    // Count every column the request will send against the Census API's 50-column limit before
    // spending it. Label columns for "*" dimensions and flag columns are fitted into what is left.
    const plan = planQueryColumns({
      variables,
      defaultLabelColumns,
      recordColumns,
      wildcardColumns: wildcardColumnsFor(wildcards, recordColumns, metadata),
      flagColumns: flagColumnsFor(variables, metadata),
    });
    if (plan.status === 'over_limit') {
      throw ctx.fail('too_many_variables', describeColumnLimit(variables.length, plan), {
        requested: variables.length,
        maxVariables: plan.maxVariables,
        addedColumns: plan.addedColumns,
        recovery: {
          hint: `Split the codes across comparisons of at most ${plan.maxVariables} each.`,
        },
      });
    }

    const rows = await apiService.queryData(
      {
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
        ...(plan.wildcardColumns.length > 0 && { wildcardColumns: plan.wildcardColumns }),
        ...(Object.keys(plan.flagColumns).length > 0 && { flagColumns: plan.flagColumns }),
        dataset,
        year,
      },
      upstream,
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
        connecticutCounties: connecticutCountiesNamed(level, parentFips, countyFips, [], vintage),
      });
      // A within the vintage publishes no values for is the whole cause of the empty scope. The check
      // of the predicate values sent still follows it, since a value that exists nowhere is a fault
      // of its own; setting a dimension or switching tables cannot fill that state, so that advice
      // is left out.
      const territory = describeTerritoryGap(vintage, parentFips ? [parentFips] : []);
      const hint = territory
        ? [territory.text, describeSentPredicateValues(predicates, dataset, year)]
            .filter(Boolean)
            .join(' ')
        : `${predicateHint ? `${predicateHint} ` : ''}${coverage ? `${coverage} ` : ''}${boundary ? `${boundary.text} ` : ''}Confirm ${level} is supported in ${dataset} (${year}) with census_list_geographies, and check the state and county FIPS codes with census_resolve_geography.`;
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
        `${dataset} (${year}) returned ${maxRowsPerGeography.toLocaleString('en-US')} rows for each ${level}, so a ranking would list every one of them more than once with different values.`,
        {
          dataset,
          year,
          geographyLevel: level,
          rowsPerGeography: maxRowsPerGeography,
          recordValues: observed,
          recovery: { hint: describeAmbiguousRows(observed, predicateCheck.filterDimensions) },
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
    const sortedScope = [...rows].sort((a, b) => {
      const aHolds = remainder(a);
      const bHolds = remainder(b);
      if (aHolds || bHolds) return aHolds && bHolds ? byGeoid(a, b) : aHolds ? 1 : -1;
      const aVal = a.variables[sortBy]?.estimate;
      const bVal = b.variables[sortBy]?.estimate;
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
        const value = row.variables[sortBy]?.estimate;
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
    let ambiguousGeographies: string[] = [];
    let shortened: string | undefined;
    const collectionFilterHint =
      'A valid GEOID can fall outside this collection. Pass full geography_geoid values from census_query_data using the same ucgid, or omit geographies to see all collection members.';
    // A blank entry names no geography, so a list of nothing but blanks is no subset: every
    // geography in scope is compared, with no scope_rank or scopeCount, as for an empty list.
    const subset = [...new Set((input.geographies ?? []).map((g) => g.trim()).filter(Boolean))];
    const hasSubset = subset.length > 0;
    if (hasSubset) {
      // Match canonical GEOIDs and the vintage's bare level codes. A bare code can match in
      // multiple parents when a comparison leaves those parents open.
      const requested = subset.map((given) => ({ given, form: listedForm(level, given, vintage) }));
      const geoSet = new Set(requested.map((entry) => entry.form));
      filteredRows = sortedScope.filter(
        (r) => geoSet.has(r.geographyGeoid) || geoSet.has(r.geographyFips),
      );

      const matched = new Set(filteredRows.flatMap((r) => [r.geographyGeoid, r.geographyFips]));
      unmatchedGeographies = requested
        .filter((entry) => !matched.has(entry.form))
        .map((entry) => entry.given);
      // A bare code carries no parent, so an unscoped comparison matches it in every state.
      // The rows are real, but they are not the one geography the caller named.
      const bareMatches = new Map<string, number>();
      for (const r of filteredRows) {
        if (r.geographyGeoid !== r.geographyFips && geoSet.has(r.geographyFips)) {
          bareMatches.set(r.geographyFips, (bareMatches.get(r.geographyFips) ?? 0) + 1);
        }
      }
      ambiguousGeographies = requested
        .filter((entry) => (bareMatches.get(entry.form) ?? 0) > 1)
        .map((entry) => entry.given);
      shortened = describeShortenedTracts(
        vintage,
        new Map(
          requested
            .filter((entry) => entry.form.length < entry.given.length)
            .map((entry) => [entry.given, entry.form]),
        ),
      );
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
        connecticutCounties: connecticutCountiesNamed(
          level,
          parentFips,
          countyFips,
          unmatchedGeographies,
          vintage,
        ),
      });
      // An entry in a state the vintage publishes no values for — the entry itself at the state
      // level, else its GEOID's state — is explained by the territory table, which leaves a
      // collection's members alone.
      unmatchedTerritory =
        ucgid === undefined
          ? explainTerritoryMisses(vintage, unmatchedGeographies, (entry) =>
              level === 'state' ? entry : splitGeoid(level, entry, vintage)?.parents.state,
            )
          : undefined;

      if (filteredRows.length === 0) {
        const coverage = describeAcsCoverage(dataset);
        throw ctx.fail(
          'no_data',
          `None of the ${requested.length} requested geographies matched a ${level} in ${dataset} (${year}): ${requested.map((entry) => entry.given).join(', ')}.`,
          {
            dataset,
            year,
            geographyLevel: level,
            ...(ucgid !== undefined && { ucgid }),
            unmatchedGeographies,
            recovery: {
              hint:
                unmatchedTerritory?.unexplained.length === 0
                  ? unmatchedTerritory.text
                  : `${unmatchedTerritory ? `${unmatchedTerritory.text} ` : ''}${shortened ? `${shortened} ` : ''}${unmatchedBoundary ? `${unmatchedBoundary.text} ` : ''}${ucgid !== undefined ? collectionFilterHint : 'The geographies filter matches a row\'s full GEOID (level plus parents, e.g. "53033" for a WA county) or its bare level code ("033") when within scopes the comparison to one state. Take a GEOID from the geography_geoid field of a census_query_data row, or build it from census_resolve_geography by concatenating state_fips, then county_fips when present, then fips_summary.'}${coverage ? ` ${coverage}` : ''}${tableSplit ? ` ${tableSplit}` : ''}`,
            },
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

      return {
        ...geographyFields(row),
        variables: enrichedVariables,
        ...(row.appliedFilters && { applied_filters: row.appliedFilters }),
        ...(row.record && { record: row.record }),
        rank,
        ...(hasSubset && { scope_rank: scopeRanks.get(row) }),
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
    // Text, a withheld number, and an empty cell have no ordering: every row ties and the ranks are
    // just the order the rows arrived in. The notice says which of the three the column holds.
    const ranked = filteredRows.some((row) => typeof row.variables[sortBy]?.estimate === 'number');
    if (!ranked) {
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
    if (unmatchedGeographies.length > 0) {
      // Entries the territory table explains need neither the GEOID guidance nor coverage.
      const explained = unmatchedTerritory?.unexplained.length === 0;
      notices.push(
        `No ${level} matched ${unmatchedGeographies.length} of the requested geographies: ${unmatchedGeographies.join(', ')}.${unmatchedTerritory ? ` ${unmatchedTerritory.text}` : ''}${unmatchedBoundary ? ` ${unmatchedBoundary.text}` : ''}${explained ? '' : ` ${ucgid !== undefined ? collectionFilterHint : 'Entries must be a full GEOID (level plus parents, e.g. "53033"), or a bare level code when within scopes the comparison to one state.'}`}`,
      );
      const coverage = explained ? undefined : describeAcsCoverage(dataset);
      if (coverage) notices.push(coverage);
    }
    // The matches differ in a parent the comparison left open — a state, a county, or a tract no
    // scope input names — so the advice offers only the scope inputs still open.
    if (ambiguousGeographies.length > 0) {
      notices.push(
        `${ambiguousGeographies.join(', ')} matched more than one ${level} because a bare level code carries no parent. ${scopes.length > 0 ? `Use ${scopes.join(' or ')} to scope the comparison, or pass` : 'Pass'} full GEOIDs (e.g. "53033") to name exactly the geographies you want.`,
      );
    }
    const budget = describeColumnBudget(plan);
    if (budget) notices.push(budget);
    if (directVtd) notices.push(...directVtdNotices(resultRows));
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return { variable_labels: variableLabels(variables, metadata), rows: resultRows };
  },

  format: (result) => {
    const lines: string[] = [`## Geography Comparison\n`];
    const legend = renderVariableLabels(result.variable_labels);
    if (legend.length > 0) lines.push(...legend, '');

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
