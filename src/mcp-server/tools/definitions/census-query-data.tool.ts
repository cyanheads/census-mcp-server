/**
 * @fileoverview Tool to query a Census dataset for variables at one geography, a list of them, or
 * every geography at a level.
 * @module mcp-server/tools/definitions/census-query-data
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { activeDiscoveryConfig } from '@/config/server-config.js';
import { describeAcsCoverage } from '@/mcp-server/tools/acs-coverage.js';
import { countySchemesNamed, describeBoundaryChange } from '@/mcp-server/tools/boundary-vintage.js';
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
import {
  canonicalGeoid,
  describeShortenedTracts,
  fixedUcgidDisplay,
  GEOID_LEVELS,
  type GeoidMember,
  type GeoidReading,
  geoidLayout,
  listedGeographyFips,
  readGeoids,
  shortGeoidWidth,
  splitGeoid,
  synthesizeUcgidList,
  type Vintage,
} from '@/mcp-server/tools/geoid-layout.js';
import { selectIndicatorScope } from '@/mcp-server/tools/indicator-scope.js';
import {
  describeMissingRecovery,
  queryPublishedCodes,
  unpublishedError,
} from '@/mcp-server/tools/missing-codes.js';
import { renderNotice } from '@/mcp-server/tools/notice-trailer.js';
import { queryPredicateSchema } from '@/mcp-server/tools/query-predicate-schema.js';
import { pageOrder } from '@/mcp-server/tools/query-row-order.js';
import { queryVintages } from '@/mcp-server/tools/query-vintages.js';
import { describeRemainderRows } from '@/mcp-server/tools/remainder-rows.js';
import { explainTerritoryMisses, statesNamedBy } from '@/mcp-server/tools/territory-coverage.js';
import {
  directGeographyFields,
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
  variableConcepts,
  variableLabels,
} from '@/mcp-server/tools/variable-entry.js';
import {
  type CallerInputs,
  describeRenamedInputs,
  readVintageInputs,
  unknownPredicateHint,
  type VintageInputs,
} from '@/mcp-server/tools/vintage-inputs.js';
import {
  breakdownColumnsFor,
  codesSentFor,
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
  rowCodesFor,
} from '@/services/census-api/census-api-service.js';
import { censusCallContext } from '@/services/census-api/census-request.js';
import { availableYearsHint, levelNotSupportedMessage } from '@/services/census-api/errors.js';
import {
  describeLevelReading,
  type LevelReading,
  readGeographyLevel,
  zipLevelHint,
} from '@/services/census-api/geography-level.js';
import type { CensusDataRow, SuppliedParent } from '@/services/census-api/types.js';
import { fileLevelsAcrossReleases, isFileDataset } from '@/services/census-files/census-files.js';
import {
  describeAbsentGeographies,
  describeIndicatorRows,
  indicatorGeographyHint,
} from '@/services/census-files/indicator-query.js';
import { isIndicatorDataset } from '@/services/census-files/indicators.js';
import { CBSA } from '@/services/census-files/permits.js';
import { releaseCoverage } from '@/services/census-files/population.js';
import {
  describeTractMatchGaps,
  type TractMatch,
  type TractMatchGap,
  tractLookup,
} from '@/services/geography/tract-relationships.js';
import { preprocessStateScope } from '@/services/geography/us-states.js';
import { isEstimateSeries, isWorkforceDataset } from '@/services/variable-cache/estimate-series.js';
import {
  codeColumnsFor,
  DATASET_AVAILABLE_YEARS,
  defaultLabelColumnsFor,
  describeEmptyPredicatedResult,
  describeRecordRows,
  describeSentPredicateValues,
  describeTableSplit,
  describeUnmatchedPredicateValues,
  describeUnsetPredicates,
  flagColumnsFor,
  getVariableCacheService,
  recordLabelColumnsFor,
  resolveDataset,
  selectDataYear,
  splitUnsetDimensions,
  wildcardColumnsFor,
} from '@/services/variable-cache/variable-cache-service.js';

/**
 * Rows per page. At the cap, 2 codes are about 112 KB of structuredContent and 49 codes about
 * 1.3 MB; a whole table in group runs larger, by the caller's choice of columns.
 */
const LIMIT = countLimit({
  tool: 'census_query_data',
  default: 50,
  cap: 500,
  unit: ['row', 'rows'],
  describe: (bounds) =>
    `Rows per page. ${bounds} Rows come in GEOID order, whether geography_fips is "*" or a comma-separated list, a geography's records or categories in code order unless sort_by is set, and each one counts, so a geography returned as several records (pep/charv April and July, each quarter of timeseries/qwi/sa) or as one row per category of a "*" predicate or a filter dimension named in variables takes one row each. totalCount says how many rows matched.`,
});

const shortTractCounter = createCounter(
  'census.tract_fips.short',
  'Tool calls that accepted a four-digit whole-number tract parent',
  '{calls}',
);
const predicateListCounter = createCounter(
  'census.predicates.lists',
  'Query calls using a list of predicate values',
  '{calls}',
);

/** The switch applies to validation and the pattern advertised on each tools/list. */
const tractFipsPattern = () =>
  activeDiscoveryConfig().shortTractFips ? /^\d{4}(\d{2})?$/ : /^\d{6}$/;
const tractFipsDescription = () =>
  activeDiscoveryConfig().shortTractFips
    ? 'Exactly 4 or 6 digits. Four digits name a whole-number tract by omitting its trailing 00.'
    : 'Exactly 6 digits. For a four-digit Census 2000 code, append 00, e.g. "0071" becomes "007100".';

/** The input that supplies each parent a query can be scoped by. */
const SCOPE_INPUTS = {
  state: 'parent_fips',
  county: 'county_fips',
  tract: 'tract_fips',
} as const satisfies Record<SuppliedParent, string>;

/**
 * Word which rows a page holds and how to reach the rest. A sorted breakdown carries the
 * actual order in a separate notice, even when the entire result fits on one page.
 * Only the ways that apply are offered: `openScopes` names the scope inputs the query left spanning
 * everything. A ranking cannot hold a category breakdown or repeated rows for any one GEOID.
 */
function describePage(page: {
  offset: number;
  limit: number;
  shown: number;
  total: number;
  openScopes: string[];
  rankable: boolean;
  byYear: boolean;
  categorySort: boolean;
}): string {
  const n = (value: number) => value.toLocaleString('en-US');
  const { offset, limit, shown, total } = page;
  if (shown === 0) {
    const lastPage = Math.max(total - limit, 0);
    return `offset ${n(offset)} is past the last of the ${n(total)} rows this query matched, so no rows are returned. Pass an offset below ${n(total)} — offset: ${lastPage} returns the last ${n(Math.min(limit, total))}.`;
  }
  const end = offset + shown;
  const order = page.categorySort
    ? ''
    : `, in ${page.byYear ? 'year then GEOID' : 'GEOID'} order — not a ranking or a sample`;
  const range = `Rows ${n(offset + 1)}–${n(end)} of ${n(total)}${order}.`;
  if (end >= total) {
    return `${range} This is the last page; offset: 0 starts from the first row.`;
  }
  const ways = [
    `call again with offset: ${end} for the next page`,
    ...(limit < LIMIT.cap ? [`raise limit (max ${n(LIMIT.cap)})`] : []),
    ...(page.openScopes.length > 0
      ? [`narrow the scope with ${page.openScopes.join(' or ')}`]
      : []),
    ...(page.rankable ? ['use census_compare_geographies to rank rather than list'] : []),
  ];
  const options = ways.length > 1 ? `${ways.slice(0, -1).join(', ')}, or ${ways.at(-1)}` : ways[0];
  return `${range} To see more, ${options}.`;
}

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Why a place code finds no economic place, which the resolver hands a caller who names a city
 * without a level. Undefined where the vintage lists economic places by that code.
 */
function describePlaceCodes(
  level: string,
  vintage: Vintage,
  members: readonly GeoidMember[],
): string | undefined {
  if (level !== 'economic place' || geoidLayout(level, vintage)?.codeWidth !== 8) return;
  const codes = members.flatMap(({ sent }) => (/^\d{5}$/.test(sent) ? [`"${sent}"`] : []));
  if (codes.length === 0) return;
  const [subject, object] =
    codes.length === 1 ? ['is a 5-digit place code', 'name'] : ['are 5-digit place codes', 'names'];
  return `${LIST.format(codes)} ${subject}, and an economic place in ${vintage.dataset} (${vintage.year}) takes 8 digits, the county's 3 ahead of them. census_resolve_geography with geography_type "economic place" returns them for the place ${object}.`;
}

/**
 * The GEOID form a level whose GEOID carries its parents also accepts, for the width guidance of a
 * no_data hint, which on its own would read a full GEOID as a code of the wrong width. On a vintage
 * that lists a whole-number tract in 4 digits, the shorter GEOID carrying one is named too. Its
 * parents are digits, and so is the level's own code except at the district levels, whose code can
 * also hold uppercase letters (Alaska's senate "00B") and in a state legislature a hyphen — read off
 * the layout's own character class, so the GEOID is measured in characters there.
 */
function describeGeoidForm(level: string, vintage: Vintage): string | undefined {
  const layout = geoidLayout(level, vintage);
  if (!layout) return;
  const extra = [
    ...(layout.codeCharacters.test('A') ? ['uppercase letters'] : []),
    ...(layout.codeCharacters.test('-') ? ['hyphens'] : []),
  ];
  const unit = extra.length > 0 ? 'characters' : 'digits';
  const short = shortGeoidWidth(level, vintage);
  const widths = short
    ? `${layout.width} ${unit}, or ${short} with a whole-number tract in the 4 digits ${vintage.dataset} (${vintage.year}) lists it by`
    : `${layout.width} ${unit}`;
  const code =
    extra.length > 0
      ? `${layout.codeWidth}-character ${level} code, which can hold ${LIST.format(['digits', ...extra])}`
      : `${layout.codeWidth}-digit ${level} code`;
  return `A full ${level} GEOID (${widths}) is also accepted, read as its ${LIST.format(layout.parents)} ${layout.parents.length === 1 ? 'code' : 'codes'} plus the ${code}; ${LIST.format(layout.parents.map((parent) => SCOPE_INPUTS[parent]))} can then be omitted, and must match the GEOID when given.`;
}

/**
 * Each GEOID member sent as written because it names a parent other than the concrete one the
 * scope gives, with the level code and parents to query it by. The call to make names every parent
 * the GEOID carries, since one the scope took from the members was never the caller's to resend.
 * `literals` are those values, for an error's `literals`.
 */
function describeGeoidConflicts(
  level: string,
  members: readonly GeoidMember[],
): { text: string; literals: string[] } | undefined {
  const carried = geoidLayout(level)?.parents ?? [];
  const literals = new Set<string>();
  const sentences = members.flatMap(({ given, conflict }) => {
    if (!conflict) return [];
    const { parents, geoid, scope } = conflict;
    for (const code of [geoid.code, ...carried.flatMap((parent) => geoid.parents[parent] ?? [])]) {
      literals.add(code);
    }
    const own = LIST.format(parents.map((parent) => `${parent} ${geoid.parents[parent]}`));
    const scoped = LIST.format(
      parents.map((parent) => `${SCOPE_INPUTS[parent]} "${scope[parent]}"`),
    );
    const send = LIST.format(
      carried.map((parent) => `${SCOPE_INPUTS[parent]} "${geoid.parents[parent]}"`),
    );
    return [
      `"${given}" is a GEOID in ${own}, not ${scoped}, so it was sent as written; query it as geography_fips "${geoid.code}" with ${send}.`,
    ];
  });
  if (sentences.length === 0) return;
  return { text: sentences.join(' '), literals: [...literals] };
}

/**
 * The parents a list of GEOIDs names more than one code for among those a parent_required call
 * still `missing`, which one call cannot scope at once.
 */
function describeGeoidDisagreements(
  disagreements: GeoidReading['disagreements'],
  missing: readonly string[],
  canCompare: boolean,
): string | undefined {
  const split = [...disagreements].filter(([parent]) => missing.includes(parent));
  if (split.length === 0) return;
  const named = LIST.format(
    split.map(([parent, codes]) => `more than one ${parent} (${LIST.format(codes)})`),
  );
  const inputs = LIST.format(split.map(([parent]) => SCOPE_INPUTS[parent]));
  const perParent = `make one call per ${LIST.format(split.map(([parent]) => parent))}`;
  return `The geography_fips GEOIDs name ${named}, and one call takes one ${inputs}: ${canCompare ? `pass them as geographies to census_compare_geographies, or ${perParent}` : perParent}.`;
}

/**
 * Name the codes of a comma-separated `geography_fips` that no row came back for. The Census API
 * drops a code it publishes nothing for — a wrong width ("6" for "06"), an unknown code, or a group
 * held in a sibling table — and answers with the rest, so without this the result reads as complete.
 * A list is the reading's distinct members, blank ones already dropped, so one code beside a stray
 * comma is no list and a blank one is never named or counted.
 * Judged against every row the query matched, not the page: each member is matched as it was sent
 * (a GEOID as its level code) and quoted as the caller wrote it, trimmed as the API trims it. A
 * GEOID sent as written because it names another parent is named with the code and parent to send.
 * The example to check against is a code that did match, so its width and case are the queried
 * level's — a block group's 1 digit or a voting district's "001AAA" as much as a county's "033" —
 * along with its GEOID at a level that reads one. `rows` is never empty here: a list no member of
 * which matched is `no_data`. A code in a state the vintage publishes no values for at the level is
 * named with where its values are, and the width guidance, or the `advice` of a file that knows why
 * (permit offices, `eits/*`), names only the codes the territory table leaves unexplained — every
 * code when it explains none — and is left out when it explains them all, which `explained` reports.
 * A boundary change `causeOf` the unmatched codes names comes next, as the more specific cause, and
 * the width guidance follows it. `reported` holds the codes another notice already named as missing,
 * which are left out of the count.
 */
function describeUnmatchedCodes(
  level: string,
  reading: GeoidReading,
  rows: CensusDataRow[],
  vintage: Vintage,
  advice: string | undefined,
  causeOf: (unmatched: readonly GeoidMember[]) => string | undefined,
  matchByGeoid: boolean,
  reported: readonly string[],
): { text: string; explained: boolean } | undefined {
  if (reading.members.length < 2) return;
  const members = reading.members.filter((member) => !reported.includes(member.sent));
  const returned = new Set(
    rows.map((row) => (matchByGeoid ? row.geographyGeoid : row.geographyFips)),
  );
  if (isFileDataset(vintage.dataset)) {
    for (const row of rows) {
      returned.add(row.geographyGeoid);
      const place = row.record?.PLACE?.code;
      if (place) {
        returned.add(place);
        returned.add(row.geographyGeoid.slice(0, 2) + place);
      }
    }
  }
  const unmatched = members.filter((member) =>
    matchByGeoid
      ? !returned.has(canonicalGeoid(level, member.given, vintage))
      : !returned.has(member.sent),
  );
  if (unmatched.length === 0) return;
  const lead = `No row came back for ${unmatched.length} of the ${members.length} ${reported.length > 0 ? 'other ' : ''}geography_fips codes: ${unmatched.map((member) => member.given).join(', ')}.`;
  const territory = explainTerritoryMisses(vintage, level, unmatched, (member) =>
    level === 'state' ? member.sent : splitGeoid(level, member.given, vintage)?.parents.state,
  );
  const unexplained = territory?.unexplained ?? unmatched;
  const named = LIST.format(unexplained.map((member) => member.given));
  if (advice) {
    const step = territory ? `For ${named}: ${advice}` : advice;
    return {
      text: [lead, territory?.text, unexplained.length > 0 && step].filter(Boolean).join(' '),
      explained: true,
    };
  }
  const [example] = rows;
  // A GEOID in a state the vintage does not publish finds nothing under its own parents either.
  const conflicts = describeGeoidConflicts(level, unexplained);
  const cause = causeOf(unmatched);
  const fileCoverage = fileCoverageHint(vintage.dataset, level, vintage.year);
  const geoid = geoidLayout(level) ? ` or its full GEOID "${example?.geographyGeoid}"` : '';
  const check = unexplained.length === unmatched.length ? 'each' : named;
  const width =
    unexplained.length > 0
      ? isFileDataset(vintage.dataset)
        ? `${fileCoverage ? ` ${fileCoverage}` : ''} The file leaves out a geography it publishes nothing for, and codes must match exactly, including width and case. Check ${check} against a returned code such as "${example?.geographyFips}"${geoid}.`
        : ` The Census API matches each code literally, width and case included, and leaves out one it publishes nothing for in this query, so check ${check} against the codes that did come back, such as "${example?.geographyFips}"${geoid}.`
      : '';
  return {
    text: `${lead}${conflicts ? ` ${conflicts.text}` : ''}${territory ? ` ${territory.text}` : ''}${cause ? ` ${cause}` : ''}${width}`,
    explained: unexplained.length === 0,
  };
}

export const censusQueryData = tool('census_query_data', {
  title: 'Query Census Data',
  description:
    'Query a Census dataset for one or more variables at one geography, a list of geographies at the same level, or every geography at a level. Pass years to compare vintages and inspect label or table-title changes, or tract_match for 2010 and 2020 tract relationships. The public files pep/subcounty, pep/components, bps and eits/* need no API key and do not support group or ucgid. They take no predicates either, except PERIOD on eits/* (housing starts, new home sales, retail sales, homeownership, business applications), where each row is one month or quarter. Pass group with a table ID (e.g. "B01001") to retrieve every column of one table in a single call, beside or in place of variables and outside the 49-code limit. Accepts FIPS codes for the target geography — use census_resolve_geography to convert place names to FIPS when needed. On ACS datasets, labeled estimates and margin-of-error values are returned together (the comparison profiles and the B98 and B99 data-quality tables publish no margins), and the negative sentinel values the Census writes for an estimate or margin of error it cannot publish are decoded into the meanings the Census gives them rather than passed through as raw numbers. A value cbp, ecnbasic, nonemp, abscs, absnesd or timeseries/bds withheld is stored as 0 beside a flag, or as null in abscs 2024 and absnesd from 2022, and is reported as withheld, with the meaning of its flag, rather than as a zero. Pass geography_fips as "*" for every geography at the level within the parent, or as a comma-separated list of codes ("06,53") for several: rows come back in GEOID order, up to limit per call (default 50, at most 500), with totalCount giving how many matched and offset reaching the rest — the order is not a ranking, so use census_compare_geographies to rank geographies. Use sort_by to order categories within each geography and year. The notice names any listed code that no row came back for. On the business datasets (cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds), pep/charv, dec/ddhca, dec/ddhcb, and acs/acs1/spp, use predicates to filter by industry, size class, business owner, or population group — an omitted filter can default to a total or one category. In nonemp 2002, omitting NAICS2002 returns all published industries. Read the code and label in record.NAICS2002 or pass predicates {"NAICS2002": "00"} for the total. Each row names the defaults that were applied in applied_filters, and census_list_predicate_values enumerates the codes a dimension accepts. Some dec/ddhca and dec/ddhcb tables split the population groups between them, publishing each group at a geography in only one table of the family, so where a result can be missing a group, a geography, or a value, the notice names the sibling tables to look in. One geography can also come back on more than one row: pep/charv publishes an April estimates base alongside its July estimate, and each row carries a record field saying which it is. timeseries/qwi/sa publishes jobs, hires, separations and pay by industry, sex and age for every quarter, one row each, and predicates {"quarter": "4"} keeps one.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    variables: z
      .array(z.string())
      .optional()
      .describe(
        'Variable codes to retrieve (e.g., ["B19013_001E", "B19013_001M"]). Optional when group names a table — one of the two is required. An entry can hold several codes separated by commas, semicolons, or spaces, and punctuation around a code is dropped: "B19013_001E, B19013_001M" is two codes and "B19013_001E." is one. A code holding any character other than a letter, digit, or underscore fails as variable_not_found before any request, naming each such code. Codes are matched regardless of case and sent in the dataset\'s own spelling, which keys the response: "b19013_001e" reads as B19013_001E, and "cp03_2024to2019_062ss" as the comparison profiles\' mixed-case significance column CP03_2024to2019_062SS. A code the dataset does not list is sent uppercased. With years, a code a vintage does not publish is left out of that year\'s rows and named in the notice. At most 49 codes per call, counted after entries are split: the Census API accepts 50 columns per request and every query also sends NAME (SD_NAME on SAIPE school districts), except on timeseries/qwi/sa, which has no name column. A table in group is not counted, and neither is a code listed here that the table returns, which is sent once. On datasets where a label column is added for each filter dimension left unset, or record columns are added (SAIPE, SAHIE, timeseries/bds, cbp, ecnbasic, nonemp, abscs, absnesd, pep/charv, dec/ddhca, dec/ddhcb, acs/acs1/spp), the maximum is lower, and too_many_variables states the exact number for the query. The public files take at most 49 too, or 48 on eits/*. Use census_search_variables to find codes, or group to retrieve every column of one table — an entry written "group(B01001)" here reads as group. On ACS datasets only, apart from the comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile) and the data-quality tables (B98, B99), which publish none, each estimate has a margin-of-error counterpart at the same code with the E suffix swapped for M — request both to get the margin alongside the estimate. On SAIPE and SAHIE request published _MOE, _LB90 and _UB90 codes separately, and on eits/* the sampling error codes (RATE_E_HOR for RATE_HOR). Other dataset families (pep, dec, cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds, timeseries/qwi/sa, geoinfo) publish no margins of error, and an E-final code there is an ordinary code with no M sibling. A code can also name a text column rather than a measure — GEO_ID (GEOID on SAIPE and SAHIE) is the nationally unique geography identifier and comes back under value with estimate null, which is the code to request when a stable join key is what is wanted. So does a code column, as the dataset writes it, leading zeros kept: a geography code such as STATE ("01") or COUNTY ("001"), or a category code such as pep/charv AGE ("0100"), cbp NAICS2017 ("722511") and EMPSZES ("001"), or acs/acs1/spp POPGROUP ("001"), which passes back unchanged as a predicate. A filter dimension named here with no predicate for it — cbp EMPSZES, pep/charv AGE or YEAR, POPGROUP — is a breakdown, as a "*" predicate is: each geography comes back on one row per category, labelled in record, and the dimension takes no default in applied_filters. Set it in predicates as well to keep one category.',
      ),
    group: z
      .string()
      .optional()
      .describe(
        'A table ID whose every column to retrieve (e.g., "B01001" for sex by age, "DP05", "S1701", "P1"), beside or in place of variables — one of the two is required. Matched regardless of case and sent in the dataset\'s spelling. Each row keys any variables codes first, then the table\'s columns in line order: estimates paired with their margins of error on ACS as variables codes are, the margin-of-error columns themselves, and the comparison profiles\' significance (SS) columns. Annotation columns (a code plus A, such as B01001_001EA) are left out, since the value beside each is already decoded into the meaning its annotation gives, and the table\'s GEO_ID and NAME appear only when variables names them. variable_labels labels the columns. The table does not count against the 49-code limit of variables. One table per call: an entry written "group(B01001)" in variables reads the same way, and two different tables are refused. A table the dataset does not publish fails as variable_not_found, naming the sibling dataset that does when one is confirmed (S1701 asked of acs/acs5 is in acs/acs5/subject). With years, a vintage that lacks the table still returns the codes in variables. Not available on SAIPE, SAHIE, timeseries/bds, cbp, ecnbasic, nonemp, abscs, absnesd, pep/charv, dec/ddhca, dec/ddhcb, or acs/acs1/spp, whose tables carry filter or record dimensions, nor on timeseries/qwi/sa or the public files (pep/subcounty, pep/components, bps, eits/*), which have no tables: list codes in variables there. census_search_variables with the table ID as the query lists the table\'s variables. A whole table comes back for every geography matched, so a wide table over a broad "*" scope can take longer than the data request allows; narrow the geography, or list only the codes needed in variables. Blank is treated as omitted.',
      ),
    ucgid: ucgidInput,
    geography_level: z
      .string()
      .optional()
      .describe(
        'Level of the target geography (e.g., "county", "tract", "state", "zip code tabulation area"). Required with geography_fips for standard scopes; omit for ucgid. A blank value, empty or spaces only, is treated as omitted. Use census_list_geographies to see valid values for the dataset.',
      ),
    geography_fips: z
      .string()
      .optional()
      .describe(
        `FIPS code for the target geography (e.g., "033" for a county, "*" for every geography at the level within the parent, returned up to limit rows per call and paged with offset). For bps place, pass the state and six-digit permit office survey ID together, or from 2007 use a published place FIPS to select all matching offices. Long lists are split across API requests and paged together. Use census_resolve_geography to obtain this value — it is returned as fips_summary. It resolves no congressional, state legislative, or school district, urban area, or American Indian, Alaska Native, or Hawaiian home land area by name: "*" at that geography_level lists each one's name and code. This code must match literally and its width follows geography_level, so it is passed through unpadded: a county is 3 digits ("051", not "51") and a tract is 6, except that each 2000 Census file (dec/pl, dec/sf1, dec/sf3) lists a tract whose code ends in 00 by its first 4 digits ("0071" for Tract 71), so on those files such a 6-digit code is sent in that form and the notice says so. parent_fips and county_fips are zero-padded for you; this one is not. A full GEOID, as geography_geoid returns it, is also accepted at the levels whose GEOID carries its parents (${LIST.format(GEOID_LEVELS)}): it is read as those parents and the level code, so "53053" is county "053" with parent_fips "53", and "0200B" is state legislative district (upper chamber) "00B" with parent_fips "02". The parent codes are digits, as is the level code everywhere but a congressional district, whose code can also hold uppercase letters, and a state legislative district, whose code can also hold uppercase letters and a hyphen. On the 2000 Census files (dec/pl, dec/sf1, dec/sf3), legacy GEOIDs carrying a 4-digit tract still work. The parents it carries can be omitted when every listed code names the same ones, and must match it when given — a GEOID naming another parent is sent as written and returns no row. Full GEOIDs spanning several states or counties also work in one call (with parents omitted or "*") on ucgid-capable vintages for county, county subdivision, estate, block, tract, block group, place (except ecnbasic 2012/2017), economic place (except abscs 2017), and school districts; congressional and state legislative districts and vintages without ucgid (such as nonemp 1997–2007) still need one parent per call. Several codes at the same level can be joined with commas — "06,53" for two states, or "033,061" with parent_fips "53" for two counties — each at the level's width, none of them "*", and with the parents a single code needs. Spaces around a code are ignored and a repeated code returns one row. Blank codes — the empty one a stray comma leaves, or one of spaces — are ignored, so a value holding no code at all counts as omitted. Rows come back in GEOID order, not list order, paged by limit and offset with totalCount, and the notice names each code no row came back for. On dec/ddhca and dec/ddhcb tables that split the population groups between them, a code whose group is published in a sibling table there has no row, and the notice names the tables to look in.`,
      ),
    parent_fips: z
      .preprocess(
        preprocessStateScope,
        z.union([
          z.literal(''),
          z
            .string()
            .regex(/^(\*|\d{1,2})$/, {
              error:
                'Use one state as a FIPS code, postal code, or name, or "*" for a supported wildcard listing. To query several states, pass full GEOIDs in geography_fips with parent_fips omitted where supported, make one call per state, or use census_compare_geographies with full GEOIDs.',
            })
            .describe('1 to 2 digits, zero-padded here to the 2 the Census stores, or "*".'),
        ]),
      )
      .optional()
      .describe(
        'State FIPS code when querying sub-state levels (e.g., "53" for Washington). Required for county, tract, and block-group queries, unless every geography_fips code is a full GEOID (same-state, or cross-state on ucgid-capable vintages for county, county subdivision, estate, block, tract, block group, place except ecnbasic 2012/2017, economic place except abscs 2017, and school districts). census_resolve_geography returns this as state_fips. With geography_fips "*", pass "*" to span every state on levels such as county and place; tract, block group, and county subdivision need one state, as does every level below the state on timeseries/qwi/sa, metro areas included. An empty string is treated as omitted.',
      ),
    county_fips: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^(\*|\d{1,3})$/)
          .describe('1 to 3 digits, zero-padded here to the 3 the Census stores, or "*".'),
      ])
      .optional()
      .describe(
        'For bps place, optionally filter permit offices by their published county code within one state (parent_fips or a state inferred from full GEOIDs). "*" leaves all counties in scope. Otherwise, county FIPS code when querying tracts or block groups within a specific county (e.g., "033" for King County within WA). Required for tract and block-group queries scoped to a county — use alongside parent_fips (state) — unless every geography_fips code is a full GEOID (same-county, or cross-county on ucgid-capable vintages). census_resolve_geography returns this as county_fips. With geography_fips "*", pass "*" to span every county in the state; "*" works on the levels whose hierarchy lets it stand in for the county, such as tract and block group, and never under a tract_fips. An empty string is treated as omitted.',
      ),
    tract_fips: z
      .union([
        z.literal(''),
        z
          .string()
          .check((payload) => {
            const pattern = tractFipsPattern();
            if (!pattern.test(payload.value)) {
              payload.issues.push({
                code: 'invalid_format',
                origin: 'string',
                format: 'regex',
                pattern: pattern.toString(),
                input: payload.value,
                message: tractFipsDescription(),
              });
            }
          })
          .meta({
            get pattern() {
              return tractFipsPattern().source;
            },
            get description() {
              return tractFipsDescription();
            },
          }),
      ])
      .optional()
      .meta({
        get description() {
          return `Census tract code scoping the query to one tract (e.g., "007101" for Census Tract 71.01), for the levels that sit within a tract — block group on acs/acs5, block group and block on dec/pl. census_resolve_geography returns it as tract_fips, and for a street address also returns the block_group_fips to pass as geography_fips. A tract code is unique only within its county, so it needs parent_fips and a concrete county_fips. ${tractFipsDescription()} Each 2000 Census file (dec/pl, dec/sf1, dec/sf3) lists a tract whose code ends in 00 by its first 4 digits, so there such a code is sent in that form ("007100" as "0071") and the notice says so. A full block group or block GEOID in geography_fips carries its tract, so it can stand in for this. A level that does not sit within a tract rejects it. An empty string is treated as omitted.`;
        },
      }),
    predicates: queryPredicateSchema(
      'Filter values keyed by variable code, sent as extra query parameters — e.g. {"NAICS2017": "5112"} to count only software publishers in cbp. eits/* takes PERIOD alone, a month (2026-11) or quarter (2026-Q3), which also picks the year: {"PERIOD": ["2025-11", "2026-11"]} sets a month beside the year before. BDS uses NAICS for industries, with sector detail below the national level. SAHIE uses AGECAT, SEXCAT, RACECAT and IPRCAT. timeseries/qwi/sa uses industry, ownercode, sex, agegrp, firmage, firmsize and quarter ("1" to "4"). The business datasets (cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds), pep/charv, dec/ddhca, dec/ddhcb, and acs/acs1/spp declare filter dimensions such as industry (NAICS2017/NAICS2022), legal form (LFO), size class (EMPSZES/RCPSZES), tax status (TAXSTAT), operation type (TYPOP), sex (SEX), age (AGE), population group (POPGROUP), and business owners (SEX, ETH_GROUP, RACE_GROUP and VET_GROUP on abscs and absnesd). The Census API can apply its own default to an unset filter: the all-categories total on cbp NAICS2017, one population group on dec/ddhca and dec/ddhcb POPGROUP, one sector on ecnbasic NAICS2022, or estimate year 2020 on both pep/charv vintages. The response notice names unset dimensions, and each row carries available defaults in applied_filters. Keys are matched case-insensitively, and a blank string is treated as omitted. A value of "*" returns one row per category of that dimension for each geography, each row labelled with its category in record (e.g. {"NAICS2017": "*"} gives King County one row per industry) — a breakdown that can run to over a thousand rows. Naming the dimension in variables with no predicate for it does the same. Code names vary by dataset and vintage — cbp 2023 uses NAICS2017 while nonemp 2023 uses NAICS2022 — so read them from the notice or from census_search_variables. For industry, NAICS here or in variables reads as the column of each vintage queried, unless the call also names one such as NAICS2017, so one call can cross NAICS revisions; rows keep the published name and the notice says which vintage used which. Call census_list_predicate_values for the codes a dimension accepts; NAICS values are standard North American Industry Classification System codes (51 information, 5112 software publishers), except that cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds and timeseries/qwi/sa publish three sectors only as ranges — 31-33 manufacturing, 44-45 retail trade, and 48-49 transportation and warehousing — so a two-digit code inside one, such as 48, returns no row.',
    ),
    dataset: z
      .string()
      .optional()
      .describe(
        'Dataset to query (default: "acs/acs5"). Use census_list_datasets to discover valid values. Case is ignored, and a two-part code can be given by its last part alone — "acs5" is acs/acs5, "pl" is dec/pl. Three-part codes such as acs/acs5/profile must be given in full. The response echoes the resolved code.',
      ),
    year: z
      .number()
      .optional()
      .describe(
        'Vintage year (default: latest available for the dataset and level). For pep/components, US, regions and states default to 2026 with NAME. Counties and metro/micro areas default to 2025. On SAIPE, SAHIE and BDS, year selects the estimate year, as an alternative to predicates.YEAR. To enumerate every year, include YEAR in variables without a year filter. YEAR=* is unsupported. On timeseries/qwi/sa, year selects the quarters of one year. On eits/*, year returns its months or quarters (default: the newest year with data). Omit it when predicates has a PERIOD, which names its own year.',
      ),
    years: z
      .array(z.number().int())
      .min(1)
      .optional()
      .describe(
        "Distinct vintages to query instead of year, returned in ascending year then GEOID and record order (sort_by orders records within each geography and year). Each vintage returns the codes it publishes, so list every spelling of a code renamed between vintages (PL001001, P001001 and P1_001N on dec/pl). The notice names the codes and tables left out of a year. A year that is unavailable, publishes none of the codes, lacks a predicate or has no data is reported alongside successful years. Across ZCTA hierarchies, only explicit codes returned under the supplied state carry over to years without a state parent. A state listing skips those years. Without parent_fips, years requiring it are gaps. ACS amounts and dollar brackets are in each vintage's dollars, even when the label omits the dollar year. No inflation adjustment is applied. On SAIPE, SAHIE and BDS these are estimate years, an alternative to predicates.YEAR. On eits/* they are years of one file, so a long span costs no extra download. On timeseries/qwi/sa each year returns its quarters. On all of these one dictionary covers every year, so a code it lacks fails the whole call. On pep/charv they are vintages, independent of the YEAR filter.",
      ),
    tract_match: z
      .boolean()
      .optional()
      .describe(
        'On census tracts from 2010 onward, attach the corresponding tracts of the other census (2010 or 2020) and the share of land area in each overlap. Leaves estimates unchanged.',
      ),
    sort_by: z
      .string()
      .optional()
      .describe(
        'One code named in variables, matched regardless of case. Orders categories, or the months or quarters of eits/*, by its numeric estimate within each geography and year before paging. Ties keep record code order. Withheld, empty and text values follow numbers in both directions. With years, a vintage that does not publish the code keeps record code order. Omit for code order. NAICS "*" includes totals, sectors and their descendants together. List codes of one level in predicates to compare peers. Use census_compare_geographies to rank geographies.',
      ),
    sort_dir: z
      .enum(['asc', 'desc'])
      .optional()
      .describe('Direction for sort_by (default: "desc", highest first). Ignored without sort_by.'),
    limit: LIMIT.schema,
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Rows to skip before returning up to limit (default: 0). Pages run in GEOID order within each year, so offset 50 with limit 50 returns rows 51–100, and the notice names the offset of the next page. An offset at or past totalCount returns no rows.',
      ),
  }),
  // The names census_list_datasets and census_resolve_geography return these values under, and
  // census_compare_geographies' names for the two parents.
  inputAliases: {
    dataset_id: 'dataset',
    geography_type: 'geography_level',
    fips_summary: 'geography_fips',
    state_fips: 'parent_fips',
    within: 'parent_fips',
    within_county: 'county_fips',
  },
  output: z.object({
    sources: fileSourcesSchema,
    variable_labels_by_year: z
      .record(z.string(), z.record(z.string(), z.string()))
      .optional()
      .describe(
        "For each code whose published label changed between the returned years, the label of the first year and of each year it changed. An entry holds until the next year listed, except in a year the notice names. Ignores segment order, case and trailing colons. A dollar amount or income bracket named in variables is listed for every year whose label states that year's own dollars. A column of a table in group is not listed for its dollar year alone. Labels alone cannot establish comparability.",
      ),
    variable_concepts_by_year: z
      .record(z.string(), z.record(z.string(), z.string()))
      .optional()
      .describe(
        "For each code in variables, and once by its ID for a table in group, whose published table title (concept) changed between the returned years, the title of the first year and of each year it changed. An entry holds until the next year listed, except in a year the notice names as having no single title. Ignores case, punctuation, trailing cell counts and vintage suffixes. Where only the title states a dollar amount or income bracket's dollar year, it is listed for every year. A title difference alone does not establish a change in meaning.",
      ),
    variable_labels: z
      .record(z.string(), z.string())
      .describe(
        'Map of variable code to its newest available label among returned years from the Census data dictionary (e.g. {"B19013_001E": "Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)"}), stated once for the response rather than on every row. Keys follow the order the rows key variables. Built from the request, so every page of one query carries the same map, a page past the end included, and covers every column of a table requested in group. A code the dictionary gives no label, such as an annotation or flag column (B19013_001EA, EMP_F) or a comparison-profile significance column (CP03_2024to2019_062SS), has no entry.',
      ),
    rows: z
      .array(
        z
          .object({
            year: z
              .number()
              .optional()
              .describe(
                'Vintage or estimate year of this row when years was supplied, or an eits/* PERIOD list spans several.',
              ),
            tract_match: z
              .array(
                z
                  .object({
                    geoid: z
                      .string()
                      .describe(
                        'Corresponding tract GEOID from the other census, using Connecticut counties as of 2020.',
                      ),
                    percent_of_this_tract: z
                      .number()
                      .nullable()
                      .describe(
                        'Overlap as a percentage of this tract’s land area, null for zero land.',
                      ),
                    percent_of_that_tract: z
                      .number()
                      .nullable()
                      .describe(
                        'Overlap as a percentage of the corresponding tract’s land area, null for zero land.',
                      ),
                  })
                  .describe('One pair of 2010 and 2020 tracts and their shared land.'),
              )
              .optional()
              .describe(
                'US Census Bureau 2020 tract relationship file overlaps, by land area, not population. Rows before 2020 list 2020 tracts, later rows list 2010 tracts. Percentages rounded to one decimal place.',
              ),
            geography_name: z
              .string()
              .describe('Human-readable geography name (e.g., "King County, Washington").'),
            geography_fips: z
              .string()
              .describe(
                'Local code without its parents (e.g., "033" for King County). Pass it as geography_fips to census_query_data with the same parent_fips and county_fips where applicable. For dec/pl 2000 and 2010 voting district collections, use direct_geography_fips instead for a direct lookup.',
              ),
            geography_geoid: z
              .string()
              .describe(
                'Full GEOID — the queried level concatenated with its parent levels (e.g., "53033" for King County, "53033000101" for a tract). The tract segment always has six digits, including on dec/pl, dec/sf1 and dec/sf3 in 2000. Nationally unique, unlike geography_fips. Pass these to the geographies filter in census_compare_geographies to compare geographies across different states, or back as geography_fips here at the levels that input lists, where it is read as its parents plus the level code.',
              ),
            ...directGeographyFields.shape,
            variables: z
              .object({})
              .passthrough()
              .describe(
                'Map of variable code to value entry. Each key is a variable code from the variables input, or after them a column of the table requested in group, in the dataset\'s spelling — uppercase except the comparison profiles\' significance columns (CP03_2024to2019_062SS) and timeseries/qwi/sa (EmpEnd) — and its label is in variable_labels; each value has: estimate (number|null), moe (number|null, optional), suppressed (boolean), suppression_reason (string, optional), open_ended (true, optional), flag ({code, meaning}, optional), value (string, optional). An estimate of null means one of four things and the other fields say which: suppressed true is a number the Census withheld, a flag with suppressed false is a number that rounds to zero (Z on eits/marts, (z) on eits/hv), a value field is a cell holding text rather than a number (GEO_ID returns "0500000US53033"; every cell of a code column comes back this way, leading zeros kept, as STATE "01", pep/charv AGE "0100", or cbp NAICS2017 "722511"; an annotation column requested by name returns the interval as published, as B19013_001EA "250,000+"), and none of them is a cell with nothing in it — how a Puerto Rico–only table reads outside Puerto Rico and its national twin inside it, where the notice names the table to use, and how an eits/* column reads in a period it is not published for, where the notice names the periods it has. suppression_reason carries the meaning the Census publishes for the sentinel or flag. On ACS, an estimate or margin the Census wrote as the symbol for a sentinel (-, N, (X), **, ***, *****), as acs/acs1 and acs/acs5 2010 and the 2008–2009 profiles do in some cells, reads as that sentinel. On ACS, a margin of error the Census treats as zero (a controlled estimate) is moe 0, not a suppression; the 0 acs/acs5 2009 publishes beside an estimate it could not compute is no margin, and reads suppressed with moe null. On decennial files including the 2020 Island Areas, open_ended marks a median or quartile in the top or bottom open interval. The annotation column gives its limit (1000000+ for 1000001). Island Areas median years remain strings in value. Decennial files have no ACS margin columns. On ACS, open_ended true marks a median, quartile, or quintile upper limit that falls in the lowest or highest interval of an open-ended distribution, so the estimate stands for that interval ("2,000,000+", "10,000-", "1939-") rather than an exact value: usually the boundary (2000001, 9999), though some vintages write another figure (acs/acs5 2019 and 2021 write 0 for "1939-"). It is read from the code\'s annotation column, which the request adds while the column limit leaves room (the notice names any code it could not check), from a margin of error of -333333333, and from the cell itself where acs/acs1 and acs/acs5 2010 write the interval in place of the figure ("1939-" reads as 1939); its moe is null, and its M entry, when requested, reads suppressed. An M code requested without its E code is read against the E code\'s annotation column the same way, or against the E code\'s own cell on the acs/acs1 and acs/acs5 2010 year columns, and reads suppressed beside an open-ended estimate, where acs/acs5 2009 and acs/acs1 2005–2009 publish 0 and those 2010 columns at times a number. It does not say which end: request the code with A appended (B25077_001EA) to read the interval as published. flag is the symbol a business dataset (cbp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds) published beside the value, or an eits/* file in place of it: a withholding flag (D, S, an employment or sales range letter) comes with suppressed true, and so does a noise or data-quality band (G/H/J, 0-9) beside a 0, which is the range a range column such as EMP_N or RCPTOT_IMP publishes in place of a number; a quality note (r revised, s high relative standard error) keeps the estimate. On timeseries/qwi/sa flag is the status code published beside a measure, given for every status but 1 (released as computed): -2, -1, 5 and 11 come with suppressed true, while 6, 7, 9, 10 and 12 mark a derived or distorted value and keep it. A 0 there is a count.',
              ),
            applied_filters: z
              .object({})
              .passthrough()
              .optional()
              .describe(
                'Filter dimensions the query left unset, in predicates and in variables, mapped to the defaults the Census API applied. A published label identifies the category (e.g. {"POPGROUP": "European alone"}); a verified default may be shown by code where there is no label (e.g. {"YEAR": "2020"} on pep/charv). Set the dimension in predicates to choose it yourself.',
              ),
            record: z
              .object({})
              .passthrough()
              .optional()
              .describe(
                'The record or category of this row, keyed by dimension. Each value carries a code and label (e.g. {"MONTH": {"code": "7", "label": "July"}}). Dimensions selected with "*" or a list, and filter dimensions named in variables with no predicate, also identify their code here, with the code as its label when unavailable. Every timeseries/qwi/sa row holds its year and quarter. File sources and permit periods appear in sources. A bps office keeps its survey ID, published codes and months reported here when available, and those cannot be used as predicates. On eits/* this holds PERIOD, the month or quarter of the row. For PERIOD and API categories, pass a code in predicates (e.g. {"MONTH": "7"}) to select that category alone.',
              ),
          })
          .describe('Data for one geography — name, FIPS, and variable values.'),
      )
      .describe(
        'One row per geography, or per record or category where a geography has several. When geography_fips is "*", the rows from offset up to limit of every geography at the level within the parent, in GEOID order; when it is a comma-separated list, the rows of the listed geographies the Census returned, in the same order and paging.',
      ),
  }),

  enrichment: {
    ucgid: z
      .string()
      .optional()
      .describe('Census geography collection used for the query, when supplied.'),
    totalRows: z.number().describe('Number of rows returned.'),
    totalCount: z
      .number()
      .describe('Number of rows the query matched, before offset and limit were applied.'),
    truncated: z.boolean().describe('True when more matched rows remain after this page.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset for the next page, present only when more matched rows remain. Keep the other query inputs unchanged.',
      ),
    dataset: z.string().describe('Dataset queried.'),
    year: z
      .number()
      .describe(
        'Vintage or estimate year queried, or the newest year with rows when years was supplied.',
      ),
    years: z
      .array(z.number())
      .optional()
      .describe(
        'All requested years, deduplicated and sorted, including any gaps identified in the notice. On eits/*, also the years a PERIOD list spans.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Warning that the dataset declares filter dimensions the query left unset, naming each one alongside the label of the default the Census API applied to it. That default is an all-categories total on some dimensions and one ordinary category on others, so the label is what says which. Also explains the order requested with sort_by and carries the warning that a geography came back on more than one row, naming the column that separates the records and the values it took, or the dimension a "*" predicate or variables broke it down by; each 6-digit tract code, alone or inside a GEOID, sent as its first 4 digits because each 2000 Census file (dec/pl, dec/sf1, dec/sf3) lists a tract whose code ends in 00 that way; the codes of a comma-separated geography_fips that no row came back for, quoted as written and, for a GEOID naming a parent other than the one given, with the code and parent to send instead, with applicable ACS publication coverage guidance and variable rediscovery when switching datasets, and, for a list of tracts on a vintage before 2020 or of Connecticut or Guam counties in the other county scheme, which boundaries that vintage publishes, and, for a list of states or cross-state full GEOIDs, a code the vintage publishes no values for (an Island Area, or Puerto Rico on acs/acs1/spp, ecnbasic, nonemp, abscs, absnesd, timeseries/bds and other releases without coverage) named with the datasets that publish values for it in place of the width and ACS coverage guidance, which stay for any other code; each listed predicate value no row of the whole result came back for, with the NAICS sector range it sits in or a check that the value exists and is published at the level and alongside the other predicates; how many rows are remainder rows, each the part of a parent outside every geography at the level, with the codes they carry: placeholders, which stand for no geography of the level (geography_fips "00000" at county subdivision, "ZZ" at congressional district, "ZZZ" at either state legislative district level), or residual rows, whose people count toward the parent ("99999" at each school district level and "99997" and "99998" at school district (unified), the part of a state; "999" at tribal subdivision/remainder or american indian tribal subdivision (that level\'s name on most 2010–2019 ACS 5-year vintages), the part of an American Indian area; a voting district named "Voting Districts not defined", whatever its code, the part of a county, which the notice names in place of a code; and an economic place, or an ecnbasic 2017 or 2012 place, whose place code is "98" plus its county\'s code, the county\'s balance, whose establishments (firms on abscs and absnesd) count toward the county; and on timeseries/qwi/sa the metro area code "99999", the jobs of a state outside every metro area, which count toward the state); on timeseries/qwi/sa, each state, quarter, measure or category with nothing to return, and why; a requested code or table in an ACS Puerto Rico–only table, or in a national table with a Puerto Rico twin, that reads as an empty cell on a row the table does not cover, judged by the row\'s own state where its GEOID carries one (by the table alone at us, ZCTA, and CBSA, and not at all at an "(or part)" level), with the table\'s coverage and the twin table to use, naming the twin code only when its label matches and otherwise the census_search_variables call that lists it; a limit above 500 served at 500, and the range of rows returned when offset or limit left some out, with the offset of the next page; the sibling tables a missing group, geography, or value may sit in, on dec/ddhca and dec/ddhcb tables that split the population groups between them; and any variable codes whose flags could not be checked because the request had no room left under the Census 50-column limit — a withheld value there reads as 0, or as an empty cell where the vintage stores null — and, for the same reason, any ACS or decennial median, quartile, or quintile upper limit whose annotation column could not be read, or M code requested without its E code whose E code\'s interval could not be checked, which can leave an open-ended estimate reading as an exact figure and an ACS margin as a number; each of these, and a category label left off for the same reason, says how many codes a call like this one checks or labels. Says when a newer Census release revises the estimates. On eits/*, says that each row is a month or quarter, which requested columns are annual rates, and which periods a column is published for when it reads null in others. With years, also names each year that returned nothing and why, the codes and tables a year does not publish, how ZCTAs were scoped across hierarchies, the codes stated in each year\'s own dollars, and the labels and table titles that changed.',
      ),
  },
  // The notice quotes geography_fips codes and the labels of applied defaults.
  enrichmentTrailer: {
    notice: { render: renderNotice },
    years: { render: (values) => (values ? `**Requested years:** ${values.join(', ')}` : '') },
  },

  errors: [
    {
      reason: 'sort_by_not_requested',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sort_by does not name exactly one of the codes in variables.',
      recovery: 'Set sort_by to one code in variables, or omit sort_by for record code order.',
    },
    ...ucgidScopeErrors,
    {
      reason: 'geography_scope_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The request has neither ucgid nor all required standard geography inputs.',
      recovery:
        'Supply the missing geography_level or geography_fips. Use "*" for a listing within the required parents, or use ucgid alone for a collection.',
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
      reason: 'invalid_year_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both year and years are supplied, a timeseries dataset has competing year selectors, a malformed YEAR predicate or a quarter other than "1" to "4", or an eits/* PERIOD falls outside year or years.',
      thrownBy: 'service',
      recovery:
        'Choose year or years alone, or PERIOD alone on an eits dataset. On SAIPE, SAHIE and BDS, select YEAR in variables without a year filter for all estimates.',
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
      when: 'The Census API rejected a variable code as unknown for the requested dataset and year (it names only the first unknown code in a request), or group names a table the dataset does not publish, which is checked before the data request. With years, a vintage that publishes some of the codes returns those instead, except on SAIPE, SAHIE, BDS, timeseries/qwi/sa and eits/*, where one dictionary covers every year. Text in variables that names no column — a code holding a character other than a letter, digit, or underscore, or an entry with no code at all — fails before any request, every such text named in missingCodes.',
      thrownBy: 'service',
      recovery:
        'When a lookup confirms a sibling dataset publishes the code or table, the error names it, so query that dataset instead. Otherwise call census_search_variables or census_get_variable to confirm codes for this dataset and year.',
    },
    {
      reason: 'variables_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The dataset's variables.json for this year, which the query is checked against, came back as HTML or could not be parsed, still failed in transport (a network error, timeout, or unreadable body) once its retries were spent, or could not be fetched within what was left of the shared 50-second upstream budget.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if it persists, the Census metadata endpoint is temporarily unavailable.',
    },
    {
      reason: 'geography_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested geography level does not exist in this dataset and year.',
      recovery: 'Call census_list_geographies to see supported geography levels for this dataset.',
    },
    {
      reason: 'parent_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The geography level requires a parent FIPS code but parent_fips was not provided, a tract/block-group level requires county_fips but it was omitted, a single block group requires tract_fips, tract_fips was set without a concrete county_fips, or parent_fips or county_fips is "*" where the level\'s hierarchy does not let "*" stand in for that parent. For a level the dataset lists under several hierarchies, no hierarchy accepts the call and the error describes the one closest to accepting it, which can need a "*" geography_fips or a parent this tool has no input for. When that hierarchy also does not take a parent the call supplied, the error names that parent to drop as well.',
      recovery:
        'Add parent_fips (state FIPS) from census_resolve_geography state_fips. For tract or block-group levels also add county_fips from census_resolve_geography county_fips, and for a single block group add tract_fips. Replace a "*" the error names with one concrete code, and drop any parent it names as not accepted.',
    },
    {
      reason: 'parent_not_accepted',
      code: JsonRpcErrorCode.ValidationError,
      when: 'parent_fips, county_fips, or tract_fips names a parent the geography level does not sit within — for a level listed under several hierarchies, one that dropping the parent reaches.',
      recovery:
        'Drop the unaccepted parent. If it holds the target level’s own code, pass that code as geography_fips. Call census_list_geographies for the accepted parents.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'The query returned no rows.',
      recovery:
        'Confirm the FIPS codes exist for this dataset and year — census_resolve_geography returns them for a place name, geography_fips "*" lists the districts, urban areas, and American Indian areas it cannot name, and census_list_geographies confirms the level is supported.',
    },
    {
      reason: 'variables_or_group_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither variables nor group names anything to retrieve: both are omitted, or every value given is blank.',
      recovery:
        'Pass variable codes in variables, or a table ID in group — census_search_variables finds both.',
    },
    {
      reason: 'multiple_groups',
      code: JsonRpcErrorCode.ValidationError,
      when: 'group and the "group(<ID>)" entries of variables name more than one table; the Census API returns one table per request.',
      recovery:
        'Keep one table in group and query each other table in a call of its own, or list the codes you need from it in variables.',
    },
    {
      reason: 'too_many_variables',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The variable codes plus NAME (SD_NAME for school districts on SAIPE, nothing on timeseries/qwi/sa) and the label and record columns added for the dataset exceed the 50 columns the Census API accepts per request, or a public file (pep/subcounty, pep/components, bps, eits/*) is asked for more codes than one call carries. A table in group, and a listed code it returns, are not counted.',
      recovery:
        'Split the codes across several calls of at most the maximum the error states — 49 on ACS and most public files, fewer where label or record columns are added.',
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
      reason: 'group_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'group was set on a dataset with filter or record dimensions (SAIPE, SAHIE, timeseries/bds, cbp, ecnbasic, nonemp, abscs, absnesd, pep/charv, dec/ddhca, dec/ddhcb, acs/acs1/spp): requesting a table whole would turn the default each dimension takes into one row per category. Checked before the data request.',
      recovery:
        "List the codes you need in variables instead — census_search_variables with the table ID as the query returns them — and set the dataset's filter dimensions in predicates.",
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "Census API returned an error, was unreachable, or exceeded the shared 50-second upstream budget or the data request's 40-second ceiling within it. A request the Census API refused outright, rather than failing transiently, is marked not retryable, as is a ucgid response whose row echo cannot be read as a fully qualified geography identifier. Also raised when a public Census file fails to download or cannot be read.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if the error persists, the Census API may be temporarily unavailable.',
    },
  ],

  async handler(input, ctx) {
    const upstream = censusCallContext(ctx);
    const { predicates } = normalizePredicates(input.predicates);

    const entries = readVariableEntries(input.variables ?? []);
    // Before any request: the Census API answers such a code with an empty 204, which would read as
    // a geography with no data.
    if (entries.notCodes.length > 0) {
      const { message, hint } = describeNotVariableCodes(entries.notCodes);
      throw ctx.fail(
        'variable_not_found',
        message,
        { missingCodes: entries.notCodes, recovery: { hint } },
        { literals: ['B01003_001E'] },
      );
    }
    // One table per call: the group input and every `group(<ID>)` item, blanks dropped and each
    // table counted once whatever its case.
    const tables = [
      ...new Set(
        [input.group ?? '', ...entries.tables]
          .map((table) => table.trim().toUpperCase())
          .filter(Boolean),
      ),
    ];
    const [table, ...otherTables] = tables;
    if (table && otherTables.length > 0) {
      const named = `${tables.slice(0, -1).join(', ')}${tables.length > 2 ? ',' : ''} and ${tables.at(-1)}`;
      throw ctx.fail(
        'multiple_groups',
        `${named} are ${tables.length} different tables, and the Census API returns one table per request.`,
        {
          groups: tables,
          recovery: {
            hint: `Keep ${table} in group and query ${otherTables.join(' and ')} in ${otherTables.length === 1 ? 'a second call' : 'calls of their own'}, or list the codes you need from ${otherTables.length === 1 ? 'it' : 'them'} in variables.`,
          },
        },
      );
    }
    const requested = entries.codes;
    if (requested.length === 0 && !table) {
      throw ctx.fail(
        'variables_or_group_required',
        'At least one variable code or a table in group is required.',
        {
          variableCount: 0,
          recovery: {
            hint: 'Pass variable codes such as B01003_001E, or a table ID such as B01001 in group — census_search_variables finds both.',
          },
        },
        { literals: ['B01003_001E', 'B01001'] },
      );
    }

    const sort = readVariableCode(input.sort_by);
    if (sort.kind !== 'omitted' && (sort.kind !== 'code' || !requested.includes(sort.code))) {
      const sortBy = sort.kind === 'code' ? sort.code : sort.text;
      throw ctx.fail(
        'sort_by_not_requested',
        `sort_by "${sortBy}" must name one code listed in variables${requested.length ? ` (${requested.join(', ')})` : ''}.`,
        { sortBy, variables: requested },
      );
    }
    const sortIndex = sort.kind === 'code' ? requested.indexOf(sort.code) : -1;
    const dataset = resolveDataset(input.dataset, 'acs/acs5');
    const series = isEstimateSeries(dataset);
    const workforce = isWorkforceDataset(dataset);
    let years = input.years && [...new Set(input.years)].sort((a, b) => a - b);
    const yearPredicate = (series || workforce) && predicates.YEAR !== undefined;
    if (years && (input.year !== undefined || yearPredicate)) {
      throw ctx.fail(
        'invalid_year_selector',
        'years cannot be combined with year or a competing estimate-year predicate.',
        { recovery: { hint: 'Use years alone to select multiple years.' } },
      );
    }
    const unavailable =
      years?.filter((value) => !DATASET_AVAILABLE_YEARS[dataset]?.includes(value)) ?? [];
    const available = years?.filter((value) => DATASET_AVAILABLE_YEARS[dataset]?.includes(value));
    const refused = `${dataset} cannot be queried for ${unavailable.join(', ')}.`;
    if (available?.length === 0)
      throw ctx.fail('year_not_available', refused, {
        dataset,
        years,
        availableYears: DATASET_AVAILABLE_YEARS[dataset],
        recovery: { hint: availableYearsHint(dataset, DATASET_AVAILABLE_YEARS[dataset]) },
      });
    const availability = unavailable.length
      ? `${refused} ${releaseCoverage(dataset)}`.trim()
      : undefined;
    if (series && available) predicates.YEAR = available.map(String);
    const selected = selectDataYear(
      dataset,
      input.year,
      predicates,
      requested,
      input.geography_level,
    );
    const vintages = available && !series ? available : [selected];
    const lookup = tractLookup(upstream);
    const listedPredicates = Object.keys(predicates).filter((code) =>
      Array.isArray(predicates[code]),
    );
    if (listedPredicates.length > 0) {
      ctx.log.info('Query uses listed predicate values', { dimensions: listedPredicates });
      predicateListCounter.add(1, { [ATTR_MCP_TOOL_NAME]: 'census_query_data' });
    }
    const { limit, clampNotice } = LIMIT.apply(ctx, input.limit);
    // The Census API matches a level name regardless of case and surrounding space, so every check
    // and request below works on the name as geography.json writes it.
    const { ucgid } = input;
    // A blank geography_fips member names no geography and is dropped, so a value holding no code
    // is no scope at all: missing on its own, and no competing scope beside ucgid. A blank
    // geography_level names no level the same way; resolveUcgidLevel already reads it as omitted.
    const geographyFipsInput =
      input.geography_fips !== undefined && listedGeographyFips(input.geography_fips).length > 0
        ? input.geography_fips
        : undefined;
    if (ucgid === undefined && !input.geography_level?.trim()) {
      const missing =
        geographyFipsInput === undefined
          ? 'geography_level and geography_fips are'
          : 'geography_level is';
      throw ctx.fail('geography_scope_required', `${missing} missing.`, {
        recovery: {
          hint:
            geographyFipsInput === undefined
              ? 'Supply both fields, using "*" for a listing within the required parents, or use ucgid alone for a collection.'
              : 'Pass geography_level for the supplied geography_fips. Call census_list_geographies for the levels this dataset supports.',
        },
      });
    }
    const indicatorScope = await selectIndicatorScope(
      dataset,
      { year: input.year, years: available, predicates },
      upstream,
    );
    // A PERIOD list can span years without naming them.
    if (indicatorScope && indicatorScope.years.length > 1) years ??= indicatorScope.years;
    const offset = input.offset ?? 0;
    const callerInputs: CallerInputs = { predicates, variables: requested };
    /** The codes each vintage took under another name, for the notice after they are combined. */
    const renames = new Map<number, VintageInputs['renamed']>();
    const combined = await queryVintages({
      dataset,
      years,
      series,
      vintages: indicatorScope?.years ?? vintages,
      availability,
      limit,
      offset,
      signal: ctx.signal,
      gapRecoveries: {
        variable_not_found: ctx.recoveryFor('variable_not_found').recovery?.hint,
        predicate_not_supported: ctx.recoveryFor('predicate_not_supported').recovery?.hint,
        no_data: ctx.recoveryFor('no_data').recovery?.hint,
        geography_not_supported: ctx.recoveryFor('geography_not_supported').recovery?.hint,
        ucgid_not_supported: ctx.recoveryFor('ucgid_not_supported').recovery?.hint,
      },
      requested,
      missingRecovery: (year, missing, level) =>
        describeMissingRecovery(missing, { dataset, year, level }, upstream),
      async load(year, confirmedZctas) {
        const vintage: Vintage = { dataset, year };
        const variableCacheService = getVariableCacheService();
        // Ahead of every request this handler makes. A vintage the dataset does not serve has no
        // metadata either, so leaving the check downstream spends a round trip and reports the wrong
        // problem for a year that is simply wrong.
        variableCacheService.validateYear(dataset, year);
        // From here on these are the vintage's own codes, in place of the caller's outside `load`.
        const {
          predicates,
          wildcards,
          listedPredicates,
          variables: requested,
          renamed,
        } = await readVintageInputs(callerInputs, vintage, upstream);
        renames.set(year, renamed);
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
                    geography_fips: geographyFipsInput,
                    parent_fips: input.parent_fips,
                    county_fips: input.county_fips,
                    tract_fips: input.tract_fips,
                  },
                  dataset,
                  year,
                  upstream,
                  variableCacheService,
                ),
              };
        const { level } = levelReading;

        ctx.log.info('Querying Census data', {
          variables: requested,
          ...(table && { group: table }),
          geographyLevel: level,
          geographyFips: input.geography_fips,
          dataset,
          year,
        });

        // The Census API matches FIPS literally — `county:51` and `county:051` are different
        // queries and the short one answers 204, and a full GEOID matches no level's code at all. A
        // GEOID member is read as its parents plus its level code ahead of the geography check, so a
        // parent its prefix supplies counts as given and the code goes out at the level's width. A
        // tract code goes out in the form the vintage lists it, which on the 2000 Census files can be 4 digits.
        const reading = readGeoids(
          level,
          confirmedZctas ?? geographyFipsInput ?? '*',
          {
            // Both parents have a fixed width, so padding is unambiguous; census_resolve_geography
            // already pads the codes it hands back. `*` is a scope rather than a code and passes
            // through unpadded.
            state: confirmedZctas === undefined ? padFips(input.parent_fips, 2) : undefined,
            county: padFips(input.county_fips, 3),
            tract: input.tract_fips || undefined,
          },
          vintage,
        );
        const { geographyFips } = reading;
        const { state: parentFips, county: countyFips, tract: tractFips } = reading.scope;
        let widenedTract: string | undefined;
        if (input.tract_fips?.length === 4) {
          ctx.log.info('Accepted a four-digit tract parent', { dataset, year });
          shortTractCounter.add(1, { [ATTR_MCP_TOOL_NAME]: 'census_query_data' });
          if (tractFips !== input.tract_fips) {
            widenedTract = `tract_fips "${input.tract_fips}" was sent as "${tractFips}" for ${dataset} (${year}).`;
          }
        }
        const tractNotice = widenedTract ?? describeShortenedTracts(vintage, reading.shortened);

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
                  scopeParents: ['state', 'county', 'tract'],
                  ...(parentFips !== undefined && { parentFips }),
                  ...(countyFips !== undefined && { countyFips }),
                  ...(tractFips !== undefined && { tractFips }),
                },
                upstream,
              );

        if (check.status === 'level_not_supported') {
          const releaseLevels =
            dataset === 'pep/components' && input.year === undefined && !years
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

        const needsTarget = ucgid === undefined && geographyFipsInput === undefined;
        if (needsTarget && check.status === 'ok') {
          const scope = (['state', 'county', 'tract'] as const)
            .filter((parent) => reading.scope[parent] && reading.scope[parent] !== '*')
            .map((parent) => `${parent} ${reading.scope[parent]}`)
            .join(', ');
          const hint =
            check.acceptedParents === undefined
              ? 'Pass geography_fips. Geography metadata was unavailable, so check the level and parents with census_list_geographies.'
              : level === 'us'
                ? 'Pass "*" for the United States.'
                : `Pass "*" for every ${level}${scope ? ` in ${scope}` : ''}, or supply one ${level} code with its required parents.`;
          throw ctx.fail('geography_scope_required', 'geography_fips is missing.', {
            recovery: { hint },
          });
        }
        const misplaced =
          geographyFips === '*' && check.status !== 'ok'
            ? misplacedCodeHint(
                level,
                check.unacceptedParents ?? [],
                reading.scope,
                'geography_fips',
              )
            : '';

        // Cross-parent full GEOIDs (e.g. counties across states or tracts across counties, with
        // omitted or wildcard parents) can be answered using `ucgid` lists when the dataset-year
        // declares `ucgid` and the level's direct geography.json hierarchy uses a fixed `0000` variant.
        let synthesizedUcgid: string | undefined;
        if (check.status === 'parent_required' && (check.unacceptedParents?.length ?? 0) === 0) {
          const expectedDisplay = fixedUcgidDisplay(level);
          const layout = geoidLayout(level);
          const candidateUcgid =
            expectedDisplay !== undefined
              ? synthesizeUcgidList(level, expectedDisplay, reading, vintage)
              : undefined;
          if (candidateUcgid !== undefined && layout !== undefined) {
            const levels = await apiService.fetchGeographyLevels(dataset, year, upstream);
            const directEntry = levels.find(
              (entry) =>
                entry.name.toLowerCase() === level &&
                (entry.requires?.length ?? 0) === layout.parents.length &&
                layout.parents.every((parent, i) => entry.requires?.[i] === parent),
            );
            if (
              directEntry?.geoLevelDisplay === expectedDisplay &&
              (await variableCacheService.supportsUcgid(dataset, year, upstream))
            ) {
              synthesizedUcgid = candidateUcgid;
            }
          }
        }

        if (check.status === 'parent_required' && synthesizedUcgid === undefined) {
          const missing = check.missingParents;
          // A parent sent as `*` is missing only because this level's hierarchy will not let `*`
          // stand in for it, so the step is a concrete code in its place rather than a new input.
          const starred = missing.filter(
            (parent) =>
              (parent === 'state' && parentFips === '*') ||
              (parent === 'county' && countyFips === '*'),
          );
          const stepFor = (parent: string) => {
            if (parent === 'state') {
              // The resolver's ZCTA layer has no STATE, so it cannot supply this parent.
              if (level === 'zip code tabulation area') {
                return "set parent_fips to the 2-digit FIPS of the ZCTA's state — census_resolve_geography returns no state_fips for a ZCTA, so resolve the state's name for it";
              }
              // Nor does the metro layer, whose areas can cross states. A dataset that needs one here
              // publishes each state's part of an area apart.
              if (level === CBSA) {
                return `set parent_fips to one state the area sits in, which its name ends with ("Kansas City, MO-KS"). ${dataset} publishes each state's part of an area on its own, and census_resolve_geography returns no state_fips for one`;
              }
              return starred.includes('state')
                ? 'set parent_fips to one 2-digit state FIPS instead of "*" (census_resolve_geography returns it as state_fips)'
                : 'add parent_fips (census_resolve_geography returns it as state_fips)';
            }
            if (parent === 'county') {
              if (!starred.includes('county')) {
                return 'add county_fips (census_resolve_geography returns it as county_fips)';
              }
              // A tract code repeats across counties, so a tract scope needs the one it sits in.
              return tractFips
                ? 'set county_fips to the 3-digit county the tract sits in instead of "*" (census_resolve_geography returns it as county_fips)'
                : 'set county_fips to one 3-digit county FIPS instead of "*" (census_resolve_geography returns it as county_fips)';
            }
            if (parent === 'tract') {
              return 'add tract_fips (census_resolve_geography returns it as tract_fips, and for a street address also returns the block group as block_group_fips)';
            }
            return check.wildcardRelaxes
              ? `drop the ${parent} scope by setting geography_fips to "*", which returns every ${level} under the parents you did supply`
              : `scope the query by ${parent}, which this tool has no input for — call census_list_geographies and pick a level whose only parents are state, county, and tract`;
          };
          // The hierarchy that needs these parents can also refuse one the call sent; naming both
          // changes lets one retry reach it.
          const unaccepted = check.unacceptedParents ?? [];
          const steps = missing.map(stepFor);
          if (unaccepted.length > 0) {
            steps.push(`drop ${unaccepted.map((parent) => SCOPE_INPUTS[parent]).join(' and ')}`);
          }
          // GEOIDs that name several codes for a missing parent leave it unread, and no one value of
          // the input fits them all.
          const canCompare =
            check.wildcardRelaxes &&
            missing.length === 1 &&
            unaccepted.length === 0 &&
            !tractFips &&
            listedPredicates.length === 0;
          const disagreement = describeGeoidDisagreements(
            reading.disagreements,
            missing,
            canCompare,
          );
          throw ctx.fail(
            needsTarget ? 'geography_scope_required' : 'parent_required',
            needsTarget
              ? 'geography_fips is missing and the parent scope is incomplete.'
              : `Geography level "${level}" in ${dataset} (${year}) must be scoped by ${missing.join(' and ')}${starred.length > 0 ? `; "*" does not stand in for ${starred.join(' or ')} here` : ''}${unaccepted.length > 0 ? `, and does not accept ${unaccepted.join(' or ')} as a parent` : ''}.`,
            {
              dataset,
              year,
              geographyLevel: level,
              missingParents: missing,
              ...(unaccepted.length > 0 && { unacceptedParents: unaccepted }),
              recovery: {
                hint: `${misplaced}To query this level, ${steps.join(', and ')}.${needsTarget && !misplaced ? ' Supply geography_fips for a single target or "*" for a listing with those parents.' : ''}${disagreement ? ` ${disagreement}` : ''}`,
              },
            },
          );
        }

        if (check.status === 'parent_not_accepted') {
          const inputs = check.unacceptedParents.map((parent) => SCOPE_INPUTS[parent]);
          const scope =
            check.acceptedParents.length > 0
              ? `it sits within ${check.acceptedParents.join(' and ')} only`
              : 'it sits within no parent geography';
          throw ctx.fail(
            needsTarget ? 'geography_scope_required' : 'parent_not_accepted',
            needsTarget
              ? 'geography_fips is missing and the level does not accept the supplied parent scope.'
              : `Geography level "${level}" in ${dataset} (${year}) does not accept ${check.unacceptedParents.join(' or ')} as a parent.`,
            {
              dataset,
              year,
              geographyLevel: level,
              unacceptedParents: check.unacceptedParents,
              acceptedParents: check.acceptedParents,
              recovery: {
                hint: `${misplaced}Drop ${inputs.join(' and ')} — ${scope}.${needsTarget && !misplaced ? ' Pass geography_fips, using "*" for a listing.' : ''} Call census_list_geographies to see the parents each level takes.`,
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

        // A dataset that publishes several records per geography answers with one row each. Requesting
        // the columns that separate them is what makes a row attributable to a record rather than one
        // of two identical-looking answers; it does not change which rows come back.
        const recordDimensions = await variableCacheService.getRecordDimensions(
          dataset,
          year,
          upstream,
        );
        const recordColumns = recordLabelColumnsFor(recordDimensions);

        // Nonemp 2002 publishes no tables and already returns every industry, and the workforce series
        // and the files publish none either. Let resolveGroup report the missing table.
        if (
          table &&
          !workforce &&
          !(dataset === 'nonemp' && year === 2002) &&
          !isFileDataset(dataset)
        ) {
          // A table on a dataset with filter or record dimensions carries them as columns, and a
          // dimension's bare code in get= turns the default the Census API applies into one row per
          // category, so a whole table there cannot read as the query the caller made.
          const dimensions = [
            ...predicateCheck.filterDimensions,
            ...recordDimensions.map((dimension) => dimension.code),
          ];
          if (dimensions.length > 0) {
            throw ctx.fail(
              'group_not_supported',
              `group is not available on ${dataset}: its tables carry the ${dimensions.join(', ')} ${dimensions.length === 1 ? 'dimension' : 'dimensions'}, and requesting one whole turns the default the Census API applies to each into one row per category.`,
              {
                dataset,
                year,
                group: table,
                dimensions,
                recovery: {
                  hint: `List the codes you need from ${table} in variables instead (census_search_variables with ${table} as the query returns them), and pick a category in predicates where the default is not the one wanted.`,
                },
              },
              { literals: [table] },
            );
          }
        }
        // Each vintage of a years query has its own dictionary, so one that lacks a table or some of
        // the codes still answers with the rest. A single vintage, and a series, whose one dictionary
        // covers every year, fail instead.
        const partial =
          years !== undefined && !series && !workforce && !isIndicatorDataset(dataset);
        // Before any data request: an unknown table is variable_not_found, naming a sibling dataset
        // that publishes it when one is confirmed.
        const resolveTable = (id: string) =>
          partial && requested.length > 0
            ? variableCacheService.findGroup(id, dataset, year, upstream)
            : variableCacheService.resolveGroup(id, dataset, year, upstream);
        const group = table ? await resolveTable(table) : undefined;
        const missingTable = group ? undefined : table;

        // The dataset's own spelling of each code, which the request sends and the rows are keyed by.
        // The predicate check has loaded variables.json, so this spends no request.
        const spelled = await variableCacheService.resolveSpellings(
          requested,
          dataset,
          year,
          upstream,
        );
        const sortCode = spelled[sortIndex];
        const directVtd = needsDirectVtd(dataset, year, ucgid);
        const requestUcgid = ucgid ?? synthesizedUcgid;
        const effectiveTractNotice = synthesizedUcgid !== undefined ? undefined : tractNotice;

        // Plan and send one request for `variables`. A code left out frees room for the columns that
        // tell a withheld value from a zero, so every request is planned on its own.
        const send = async (variables: string[]) => {
          const columns = { variables, ...(group && { group }) };
          const rowCodes = rowCodesFor(columns);
          const sortBy =
            sortCode !== undefined && variables.includes(sortCode) ? sortCode : undefined;

          // A filter dimension the request names in get= comes back once per category rather than at
          // the API's default, so it is a breakdown like a "*" predicate and is labelled the same way.
          const { defaulted: unfiltered, requested: namedDimensions } = splitUnsetDimensions(
            predicateCheck.unset,
            rowCodes,
          );
          const defaultLabelColumns = defaultLabelColumnsFor(unfiltered);

          const categoryPredicates = [...wildcards, ...listedPredicates];
          const breakdowns = [...categoryPredicates, ...namedDimensions];
          // Labels, flag columns, and category label columns all come from the same metadata. A code
          // with no entry just has none of them — the data API accepts columns variables.json lists
          // only inside another entry's attributes, and it is the authority on which codes exist.
          const metadata = await variableCacheService.lookupVariables(
            [...rowCodes, ...categoryPredicates, ...(directVtd ? ['VTD'] : [])],
            dataset,
            year,
            upstream,
          );
          // A margin listed without its estimate is checked against the estimate's annotation column,
          // so the estimate's entry is read too. variables.json is loaded, so this spends no request.
          const estimates = await variableCacheService.lookupVariables(
            rowCodes.flatMap((code) => metadata.get(code)?.estimateCode ?? []),
            dataset,
            year,
            upstream,
          );

          // Count every column the request will send against the Census API's 50-column limit before
          // spending it. Category labels, flags, and annotations are fitted into what is left; a
          // table's own annotation columns come with it.
          const plan = planQueryColumns({
            dataset,
            ...columns,
            defaultLabelColumns,
            recordColumns,
            breakdownColumns: breakdownColumnsFor(dataset, predicates),
            wildcardColumns: wildcardColumnsFor(breakdowns, recordColumns, metadata),
            flagColumns: flagColumnsFor(sortBy ? [sortBy, ...variables] : variables, metadata),
            annotationColumns: openEndedColumnsFor(rowCodes, new Map([...metadata, ...estimates]), {
              dataset,
              year,
            }),
          });
          if (plan.status === 'over_limit') {
            const sent = codesSentFor(columns).length;
            const message = describeColumnLimit(sent, plan, group?.id, dataset);
            throw ctx.fail('too_many_variables', message, {
              requested: sent,
              maxVariables: plan.maxVariables,
              addedColumns: plan.addedColumns,
              recovery: {
                hint: group
                  ? `Keep at most ${plan.maxVariables} codes beside the table and query the rest in a second call.`
                  : `Split the codes across calls of at most ${plan.maxVariables} each.`,
              },
            });
          }

          // Codes keep the leading zeros a number would drop, so they pass back as predicates.
          const codeColumns = codeColumnsFor(rowCodes, metadata);
          const request = {
            ...columns,
            geographyLevel: level,
            geographyFips,
            ...(directVtd && { vtdPublished: metadata.has('VTD') }),
            ...(requestUcgid !== undefined && { ucgid: requestUcgid }),
            ...(synthesizedUcgid === undefined && parentFips !== undefined && { parentFips }),
            ...(synthesizedUcgid === undefined && countyFips !== undefined && { countyFips }),
            ...(synthesizedUcgid === undefined && tractFips !== undefined && { tractFips }),
            ...(Object.keys(predicates).length > 0 && { predicates }),
            ...(Object.keys(defaultLabelColumns).length > 0 && { defaultLabelColumns }),
            ...(Object.keys(recordColumns).length > 0 && { recordColumns }),
            ...(plan.wildcardColumns.length > 0 && { wildcardColumns: plan.wildcardColumns }),
            ...(Object.keys(plan.flagColumns).length > 0 && { flagColumns: plan.flagColumns }),
            ...(plan.annotationColumns && { annotationColumns: plan.annotationColumns }),
            ...(codeColumns.length > 0 && { codeColumns }),
            ...(partial && { siblingLookup: false }),
            dataset,
            year,
          };
          const answer = await queryDataWithSources(apiService, request, upstream);
          return {
            ...answer,
            breakdowns,
            columns,
            metadata,
            namedDimensions,
            plan,
            request,
            rowCodes,
            sortBy,
            unfiltered,
          };
        };
        const published = partial
          ? await queryPublishedCodes({
              codes: spelled,
              hasTable: group !== undefined,
              missingTable,
              unlisted: await variableCacheService.unlistedCodes(spelled, dataset, year, upstream),
              signal: ctx.signal,
              query: send,
            })
          : { status: 'answered' as const, answer: await send(spelled), missing: [] };
        if (published.status === 'unpublished')
          throw await unpublishedError(
            published.rejection,
            { codes: spelled, table: missingTable },
            { dataset, year, level },
            upstream,
          );
        const { answer, missing } = published;
        const { breakdowns, columns, metadata, namedDimensions, plan, request, rowCodes } = answer;
        const { rows, sources, stateHasRows, sortBy, unfiltered, indicators } = answer;
        const { notices: gaps = [], missingStates = [] } = answer;
        const { variables } = columns;
        const indicatorQuery = {
          geographyLevel: level,
          geographyFips,
          variables,
          year,
          periods: indicatorScope?.periods,
        };
        const office = permitOfficeHint(
          dataset,
          level,
          year,
          geographyFips !== '*' && countyFips && countyFips !== '*'
            ? `county_fips "${countyFips}"`
            : undefined,
        );

        if (rows.length === 0) {
          // Predicate publication and ACS coverage are possible causes alongside literal code errors.
          const predicateHint = describeEmptyPredicatedResult(
            unfiltered,
            predicates,
            dataset,
            year,
            variables,
            activeDiscoveryConfig().predicateLists,
          );
          const coverage = describeAcsCoverage(dataset);
          if (ucgid !== undefined) {
            throw ctx.fail('no_data', `No data returned for ${ucgid} in ${dataset} (${year}).`, {
              dataset,
              year,
              ucgid,
              recovery: {
                hint: [emptyUcgidHint, predicateHint, coverage].filter(Boolean).join(' '),
              },
            });
          }
          // A boundary the vintage draws differently from the resolver is the more specific cause, so
          // it precedes the literal-width guidance rather than replacing it.
          const boundary = describeBoundaryChange({
            tool: 'census_query_data',
            dataset,
            year,
            level,
            namesTract:
              level === 'tract'
                ? geographyFips !== '*'
                : tractFips !== undefined || synthesizedUcgid !== undefined,
            ...countySchemesNamed(
              { level, vintage, state: parentFips, county: countyFips },
              reading.members,
            ),
          });
          // A state the vintage publishes no values for at the level — as the code, the parent, or a
          // GEOID's — is the whole cause of the empty geography when it is every state the call names,
          // and leads the guidance otherwise. Evaluated ahead of permit-office recovery so unpublished
          // territories explain their coverage gap rather than returning place-FIPS advice.
          const territory = explainTerritoryMisses(
            vintage,
            level,
            statesNamedBy(level, reading, vintage),
            (code) => code,
          );
          const explained = territory !== undefined && territory.unexplained.length === 0;
          // Any other gap in an indicator file fails with its own hint, so these codes match nothing.
          if (indicators) {
            const codes = explained ? undefined : indicatorGeographyHint(indicators, level);
            throw ctx.fail('no_data', `No data returned for ${level} in ${dataset} (${year}).`, {
              dataset,
              year,
              geographyLevel: level,
              recovery: { hint: [territory?.text, codes].filter(Boolean).join(' ') },
            });
          }
          if (!explained && office) {
            const hint =
              geographyFips === '*' && boundary
                ? boundary.text
                : geographyFips === '*' && countyFips && countyFips !== '*' && stateHasRows
                  ? permitOfficeCountyHint('county_fips', countyFips, parentFips, year)
                  : [territory?.text, boundary?.text, office].filter(Boolean).join(' ');
            throw ctx.fail(
              'no_data',
              `No data returned for ${level} in ${dataset} (${year}).`,
              {
                dataset,
                year,
                geographyLevel: level,
                recovery: { hint },
              },
              boundary && { literals: boundary.literals },
            );
          }
          // A GEOID sent as written because it names another parent is a certain cause, named with the
          // call that reaches it; the width guidance after it also offers the GEOID form. One in a
          // state the territory reason covers has no such call.
          const conflicts = describeGeoidConflicts(
            level,
            reading.members.filter(
              ({ conflict }) =>
                !territory || territory.unexplained.includes(conflict?.geoid.parents.state ?? ''),
            ),
          );
          // The workforce series knows which of its own publication rules the query met, which none of
          // the general advice below names.
          if (workforce) {
            const reason = await apiService.workforce.explainEmpty(request, upstream);
            throw ctx.fail(
              'no_data',
              `No data returned for ${level} in ${dataset} (${year}).`,
              {
                dataset,
                year,
                geographyLevel: level,
                recovery: {
                  hint: [territory?.text, conflicts?.text, reason, boundary?.text]
                    .filter(Boolean)
                    .join(' '),
                },
              },
              { literals: [...(boundary?.literals ?? []), ...(conflicts?.literals ?? [])] },
            );
          }
          const geoidForm = describeGeoidForm(level, vintage);
          // The predicate guidance follows territory coverage: all of it beside a state left
          // unexplained, and only the check of the values sent when the reason covers every state,
          // since a value that exists nowhere is a fault of its own while setting a dimension or
          // switching tables cannot fill a state the vintage does not publish.
          const fileCoverage = fileCoverageHint(dataset, level, year);
          const hint = explained
            ? [
                territory.text,
                describeSentPredicateValues(
                  predicates,
                  dataset,
                  year,
                  activeDiscoveryConfig().predicateLists,
                ),
              ]
                .filter(Boolean)
                .join(' ')
            : [
                territory?.text,
                describePlaceCodes(level, vintage, reading.members),
                predicateHint,
                coverage,
                effectiveTractNotice,
                boundary?.text,
                conflicts?.text,
                fileCoverage,
                isFileDataset(dataset)
                  ? `Check the codes against geography_fips "*" at the same level in ${dataset} (${year})${level === 'us' || level === 'region' ? '' : ', or look one up by name with census_resolve_geography'}. Match the full width of each code, e.g. county "051" instead of "51".`
                  : `Confirm the FIPS codes exist in ${dataset} (${year}) — census_resolve_geography returns them for a place name, and geography_fips "*" lists the districts, urban areas, and American Indian areas it cannot name. The Census API matches geography_fips literally at the width of its level, so a short code finds nothing: a county is "051", not "51".`,
                geoidForm,
                'If the level itself is in doubt, call census_list_geographies.',
              ]
                .filter(Boolean)
                .join(' ');
          const relationships: string[] = [];
          if (!explained && level === 'tract' && year >= 2010 && year < 2020) {
            const relationshipGaps: TractMatchGap[] = [];
            for (const member of reading.members) {
              const geoid =
                member.given.length === 11
                  ? member.given
                  : `${parentFips ?? ''}${countyFips ?? ''}${member.sent}`;
              if (!/^\d{11}$/.test(geoid)) continue;
              const match = await lookup(geoid, 2022);
              if ('gap' in match)
                relationshipGaps.push({ geoid, gap: match.gap, perTract: match.perTract });
              else
                relationships.push(
                  `The Census relationship file links 2020 tract ${geoid} to 2010 ${match.pieces.length === 1 ? 'tract' : 'tracts'} ${LIST.format(match.pieces.map((piece) => piece.geoid))}.`,
                );
            }
            relationships.push(...describeTractMatchGaps(relationshipGaps));
          }
          const literals = explained
            ? []
            : [...(boundary?.literals ?? []), ...(conflicts?.literals ?? [])];
          throw ctx.fail(
            'no_data',
            `No data returned for ${level} in ${dataset} (${year}).`,
            {
              dataset,
              year,
              geographyLevel: level,
              recovery: { hint: [...relationships, hint].join(' ') },
            },
            literals.length > 0 ? { literals } : undefined,
          );
        }

        const { ordered, notice } = pageOrder(
          rows,
          sortBy,
          input.sort_dir ?? 'desc',
          plan.uncheckedFlags,
          indicators && (indicators.frequency === 'month' ? 'Months' : 'Quarters'),
        );
        const notices: string[] = notice ? [notice] : [];
        const levelNotice = describeLevelReading(levelText, levelReading, dataset);
        if (levelNotice) notices.push(levelNotice);
        if (sortCode !== undefined && sortBy === undefined)
          notices.push(
            `Rows are in record code order because sort_by ${sortCode} is not published in ${dataset} (${year}).`,
          );
        notices.push(...releaseNotices(sources, dataset, level, year));
        notices.push(...gaps);
        if (unfiltered.length > 0) {
          // The API applies the same default to every row, so the first one names them all.
          notices.push(
            describeUnsetPredicates(unfiltered, dataset, year, rows[0]?.appliedFilters ?? {}),
          );
        }
        // Several rows for one geography are several records, not several geographies. Reading one of
        // them as the answer is wrong, so the response has to say a choice is being made.
        const perGeography = new Map<string, number>();
        for (const row of rows) {
          perGeography.set(row.geographyGeoid, (perGeography.get(row.geographyGeoid) ?? 0) + 1);
        }
        const maxRowsPerGeography = Math.max(...perGeography.values());
        if (indicators) {
          notices.push(...describeIndicatorRows(indicators, indicatorQuery, rows));
        } else if (maxRowsPerGeography > 1) {
          notices.push(
            describeRecordRows(
              dataset,
              year,
              maxRowsPerGeography,
              observeRecordValues(rows),
              wildcards,
              predicateCheck.filterDimensions,
              listedPredicates,
              namedDimensions,
              rows.length !== maxRowsPerGeography * perGeography.size,
            ),
          );
        }
        // A 6-digit tract code sent in the 4 digits its rows carry, named ahead of any code the list
        // found nothing for, which reads against it.
        if (effectiveTractNotice) notices.push(effectiveTractNotice);
        // A list code the Census publishes nothing for is dropped from the rows without an error. Named
        // ahead of the table guidance, which says where such a code's group may sit instead.
        const unmatchedCodes = describeUnmatchedCodes(
          level,
          reading,
          rows,
          vintage,
          indicators
            ? describeAbsentGeographies(
                indicators,
                indicatorQuery,
                geographyFips.split(','),
                rows,
                'geography_fips',
              )
            : office,
          (unmatched) =>
            describeBoundaryChange({
              tool: 'census_query_data',
              dataset,
              year,
              level,
              // Rows came back from inside any tract_fips, so only a list of tracts (or cross-parent
              // block-group/block GEOIDs) names a missing tract.
              namesTract: level === 'tract' || synthesizedUcgid !== undefined,
              ...countySchemesNamed(
                { level, vintage, state: parentFips, county: undefined },
                unmatched,
              ),
            })?.text,
          synthesizedUcgid !== undefined,
          missingStates,
        );
        if (unmatchedCodes) {
          notices.push(unmatchedCodes.text);
          // A code the territory table explains is no coverage question.
          const coverage = unmatchedCodes.explained ? undefined : describeAcsCoverage(dataset);
          if (coverage) notices.push(coverage);
        }
        // A listed predicate value the Census publishes nothing for is dropped the same way. One year
        // of an indicator file never holds a PERIOD of another, and describeIndicatorRows has the rest.
        if (listedPredicates.length > 0 && !indicators) {
          const observed = observeRecordValues(rows);
          const unmatchedValues = describeUnmatchedPredicateValues(
            predicates,
            observed,
            dataset,
            year,
          );
          if (unmatchedValues) notices.push(unmatchedValues);
        }
        const remainderRows = describeRemainderRows({ dataset, level }, rows);
        if (remainderRows) notices.push(remainderRows);
        // A table can publish some of the requested geographies or POPGROUP groups and omit the rest.
        // Codes from several tables can also read null, with nothing in the rows to say so. POPGROUP
        // named in variables asks for every group, as "*" does.
        const popgroups = predicates.POPGROUP;
        const tableSplit = describeTableSplit(
          variables,
          dataset,
          geographyFips !== '*' &&
            !geographyFips.includes(',') &&
            popgroups !== '*' &&
            !namedDimensions.includes('POPGROUP') &&
            (!Array.isArray(popgroups) || new Set(popgroups).size === 1),
        );
        if (tableSplit) notices.push(tableSplit);
        // A Puerto Rico–only ACS table reads a bare null outside Puerto Rico, and its national twin
        // inside it, judged over every matched row by the row's own state where it carries one.
        const puertoRico = await variableCacheService.describePuertoRicoCoverage(
          { dataset, year, level, rows, ...(group && { group: group.id }) },
          upstream,
        );
        if (puertoRico) notices.push(puertoRico);
        // A scope input narrows only when the level takes that parent and the query left it open.
        // Without geography metadata nothing is known about the parents, so none is suggested. A
        // tract sits inside one county, so it is offered only once the county is concrete — with
        // the county open, narrowing to one is the step that comes first.
        const accepted = check.status === 'ok' ? (check.acceptedParents ?? []) : [];
        const open = (fips: string | undefined) => fips === undefined || fips === '*';
        const openScopes = [
          ...(accepted.includes('state') && open(parentFips) ? ['parent_fips'] : []),
          ...(accepted.includes('county') && open(countyFips) ? ['county_fips'] : []),
          ...(accepted.includes('tract') && !open(countyFips) && tractFips === undefined
            ? ['tract_fips']
            : []),
        ];
        const budget = describeColumnBudget(plan);
        if (budget) notices.push(budget);
        return {
          ordered,
          ...(years &&
            level === 'zip code tabulation area' &&
            parentFips &&
            parentFips !== '*' &&
            reading.members.every(({ sent }) => sent !== '*') &&
            check.status === 'ok' &&
            check.acceptedParents?.includes('state') && {
              zctaScope: { state: parentFips, members: reading.members },
            }),
          ...(sources && { sources }),
          labels: variableLabels(rowCodes, metadata),
          concepts: variableConcepts(columns, metadata),
          ...columns,
          missing: { codes: missing, table: missingTable },
          notices,
          openScopes,
          rankable: breakdowns.length === 0 && maxRowsPerGeography === 1,
          level,
          ...(directVtd && {
            vtd: { gap: vtdGapFor(request, metadata.has('VTD'), plan.codeRoom) },
          }),
        };
      },
    });
    const { page, totalCount, year, notices, openScopes, rankable, level } = combined;
    // First, since every other notice names the codes as sent.
    const renameNotice = describeRenamedInputs(renames);
    if (renameNotice) notices.unshift(renameNotice);
    if (indicatorScope?.notice) notices.push(indicatorScope.notice);

    const nextOffset = offset + page.length;
    const truncated = nextOffset < totalCount;
    const enrichedRows = [];
    const tractGaps: TractMatchGap[] = [];
    if (input.tract_match && level !== 'tract')
      notices.push('tract_match is available only at the tract level.');
    for (const { row, year: rowYear } of page) {
      const enrichedVariables: Record<string, VariableEntry> = Object.create(null);
      for (const [code, val] of Object.entries(row.variables))
        enrichedVariables[code] = toVariableEntry(val);
      let matches: TractMatch[] | undefined;
      if (input.tract_match && level === 'tract') {
        const match = await lookup(row.geographyGeoid, rowYear);
        if ('gap' in match)
          tractGaps.push({
            geoid: row.geographyGeoid,
            year: rowYear,
            gap: match.gap,
            perTract: match.perTract,
          });
        else matches = match.pieces;
      }
      enrichedRows.push({
        ...geographyFields(row),
        ...(years && { year: rowYear }),
        ...(matches && { tract_match: matches }),
        variables: enrichedVariables,
        ...(row.appliedFilters && { applied_filters: row.appliedFilters }),
        ...(row.record && { record: row.record }),
      });
    }
    notices.push(...describeTractMatchGaps(tractGaps, { paged: page.length < totalCount }));
    if (clampNotice) notices.push(clampNotice);
    if (page.length < totalCount)
      notices.push(
        describePage({
          offset,
          limit,
          shown: page.length,
          total: totalCount,
          openScopes,
          rankable,
          byYear: years !== undefined,
          categorySort: sortIndex !== -1,
        }),
      );
    ctx.enrich({
      ...(ucgid !== undefined && { ucgid }),
      totalRows: enrichedRows.length,
      totalCount,
      truncated,
      ...(truncated && { nextOffset }),
      dataset,
      year,
      ...(years && { years }),
    });
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      variable_labels: combined.labels,
      ...(combined.sources.length > 0 && { sources: combined.sources }),
      ...(combined.labelsByYear && { variable_labels_by_year: combined.labelsByYear }),
      ...(combined.conceptsByYear && { variable_concepts_by_year: combined.conceptsByYear }),
      rows: enrichedRows,
    };
  },

  format: (result) => {
    const count = result.rows.length;
    const lines: string[] = [
      `## Census Data`,
      `**${count} geography ${count === 1 ? 'row' : 'rows'}**\n`,
    ];
    const legend = renderVariableLabels(result.variable_labels);
    lines.push(...renderFileSources(result.sources));
    if (legend.length > 0) lines.push(...legend, '');
    const pushByYear = (
      byYear: Record<string, Record<string, string>> | undefined,
      heading: string,
    ) => {
      const flat: Record<string, string> = Object.create(null);
      for (const [code, entries] of Object.entries(byYear ?? {})) {
        for (const [year, value] of Object.entries(entries)) flat[`${code} (${year})`] = value;
      }
      const items = renderVariableLabels(flat).slice(1);
      if (items.length === 0) return;
      lines.push(heading, ...items, '');
    };
    pushByYear(result.variable_labels_by_year, '**Variable labels by year**');
    pushByYear(result.variable_concepts_by_year, '**Table titles by year**');

    for (const row of result.rows) {
      const record = Object.entries(row.record ?? {}) as Array<
        [string, { code: string; label: string }]
      >;
      // Without the record on the heading, two rows for one geography render as the same heading
      // twice with different numbers under it.
      const recordSuffix =
        record.length > 0
          ? ` — ${record.map(([code, value]) => `${code} ${value.code} (${value.label})`).join(' · ')}`
          : '';
      lines.push(
        `### ${row.geography_name}${row.year === undefined ? '' : ` — ${row.year}`}${recordSuffix}`,
      );
      lines.push(...renderGeographyCodes(row));
      const share = (value: number | null) => (value === null ? 'unknown' : `${value}%`);
      for (const match of row.tract_match ?? [])
        lines.push(
          `- Census tract ${match.geoid} — land overlap as a share of this tract: ${share(match.percent_of_this_tract)}, of that tract: ${share(match.percent_of_that_tract)}`,
        );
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
