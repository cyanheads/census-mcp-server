/**
 * @fileoverview Census variable cache service. Fetches and caches variables.json per dataset+year
 * with a configurable TTL, then performs client-side keyword search across label and concept
 * fields. Attribute columns and table universes, which variables.json does not carry, are fetched
 * on first lookup and cached with it.
 * @module services/variable-cache/variable-cache-service
 */

import {
  McpError,
  notFound,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  BoundedCache,
  defaultIsTransient,
  fetchWithTimeout,
  type RequestContext,
} from '@cyanheads/mcp-ts-core/utils';
import { getDiscoveryConfig } from '@/config/server-config.js';
import { geoidLayout } from '@/mcp-server/tools/geoid-layout.js';
import type { WildcardColumn } from '@/services/census-api/census-api-service.js';
import {
  type CensusRequestContext as Context,
  censusRemainingMs,
  isCensusCallDeadline,
  readCensusText,
  withCensusRetry,
} from '@/services/census-api/census-request.js';
import { censusHttpError, yearNotAvailable } from '@/services/census-api/errors.js';
import { readGeographyLevel } from '@/services/census-api/geography-level.js';
import type { CensusDataRow } from '@/services/census-api/types.js';
import {
  fileLevels,
  fileVariables,
  isFileDataset,
  populationColumnHint,
  type YearlyDataset,
} from '@/services/census-files/census-files.js';
import type { IndicatorFile } from '@/services/census-files/indicator-file.js';
import { loadIndicatorFile } from '@/services/census-files/indicator-store.js';
import { PERIOD, PERIOD_VARIABLE } from '@/services/census-files/indicator-variables.js';
import { checkIndicatorPredicates } from '@/services/census-files/indicator-years.js';
import { indicatorYears, isIndicatorDataset } from '@/services/census-files/indicators.js';
import { POPULATION_FILES } from '@/services/census-files/population.js';
import {
  CATEGORY_DIMENSIONS,
  DEFAULT_DIMENSIONS,
  describeWorkforceDefaults,
  describeWorkforceRows,
  readQuarters,
  TIME_COLUMNS,
} from '@/services/workforce/workforce-dimensions.js';
import { censusDatasetUrl, isEstimateSeries, isWorkforceDataset } from './estimate-series.js';
import type {
  CensusGroup,
  CensusVariable,
  PredicateCheck,
  RawGroupsJson,
  RawVariableEntry,
  RawVariableRecord,
  RawVariablesJson,
  RecordDimension,
  UnsetPredicate,
} from './types.js';
import {
  CODE_CHARACTERS,
  type CompactVariableSource,
  codeToken,
  isPuertoRicoTable,
  isSharedAcrossTables,
  looksLikeCode,
  rankVariables,
  tableOf,
  tableOfGroup,
  type VariableSearchResult,
} from './variable-search.js';

const annual = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, i) => first + i);

/**
 * Vintages each dataset can be queried for, and the only place they are written down —
 * `KNOWN_DATASETS`, `latestYearOf`, and the `available_years` census_list_datasets
 * advertises all derive from it, so a caller cannot be pointed at a year the query path refuses.
 * The `eits/*` lists run to the current year and are worked out on each read, so nothing may keep
 * a copy.
 *
 * The list is what a query here can answer with, which is narrower than what the Census API
 * hosts, for three separate reasons. A vintage can be absent upstream: `pep/charv` publishes the
 * 2023 and 2025 vintages alone, and 2020 through 2022 and 2024 are estimate years inside them —
 * values of their own `YEAR` dimension — so `variables.json` 404s for those paths. It can exist
 * upstream and reject the `NAME` column every query here requests, which is `cbp` before 2012 and
 * `nonemp` 2008 through 2011. Or upstream can fail on it: `acs/acs1/spp` answers HTTP 500 to
 * `POPGROUP_LABEL` on 2008 and to every `us` query on 2010. `yearNotAvailable` therefore says a
 * year cannot be queried rather than that the dataset does not publish it, which would be false
 * for the last two kinds.
 *
 * A vintage the Census publishes that is missing here is refused before the network, so the
 * lists are checked against `api.census.gov/data/<year>.json` — the per-vintage catalog — rather
 * than trimmed by hand. Adding a vintage the Census releases is an edit here; until it is made,
 * the new year fails with `year_not_available`.
 */
export const DATASET_AVAILABLE_YEARS: Record<string, number[]> = {
  'acs/acs5': [
    2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024,
  ],
  'acs/acs5/profile': [
    2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024,
  ],
  'acs/acs5/subject': [
    2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024,
  ],
  'acs/acs1': [
    2005, 2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021,
    2022, 2023, 2024, 2025,
  ],
  'acs/acs1/profile': [
    2005, 2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021,
    2022, 2023, 2024, 2025,
  ],
  'acs/acs1/subject': [
    2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025,
  ],
  'acs/acs5/cprofile': [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024],
  'acs/acs1/cprofile': [
    2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025,
  ],
  'acs/acsse': [2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025],
  'acs/acs1/spp': [
    2009, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025,
  ],
  'pep/charv': [2023, 2025],
  'pep/subcounty': [...POPULATION_FILES['pep/subcounty'].keys()],
  'pep/components': [...POPULATION_FILES['pep/components'].keys()],
  bps: annual(1980, 2026),
  get 'eits/resconst'() {
    return indicatorYears('eits/resconst');
  },
  get 'eits/ressales'() {
    return indicatorYears('eits/ressales');
  },
  get 'eits/marts'() {
    return indicatorYears('eits/marts');
  },
  get 'eits/hv'() {
    return indicatorYears('eits/hv');
  },
  get 'eits/bfs'() {
    return indicatorYears('eits/bfs');
  },
  'dec/pl': [2000, 2010, 2020],
  'dec/sf1': [2000, 2010],
  'dec/sf3': [2000],
  'dec/dhc': [2020],
  'dec/dp': [2020],
  'dec/sdhc': [2020],
  'dec/ddhca': [2020],
  'dec/ddhcb': [2020],
  'dec/dpgu': [2020],
  'dec/dhcgu': [2020],
  'dec/dpvi': [2020],
  'dec/dhcvi': [2020],
  'dec/dpas': [2020],
  'dec/dhcas': [2020],
  'dec/dpmp': [2020],
  'dec/dhcmp': [2020],
  cbp: [2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023],
  ecnbasic: [2012, 2017, 2022],
  nonemp: [
    1997, 1998, 1999, 2000, 2001, 2002, 2003, 2004, 2005, 2006, 2007, 2012, 2013, 2014, 2015, 2016,
    2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024,
  ],
  abscs: annual(2017, 2024),
  absnesd: annual(2018, 2024),
  geoinfo: [2020, 2021, 2022, 2023, 2024, 2025],
  // Years returned by selecting YEAR without a filter. Both SAIPE dictionaries stop at 2021.
  'timeseries/poverty/saipe': [1989, 1993, ...annual(1995, 2025)],
  'timeseries/poverty/saipe/schdist': [1995, 1997, ...annual(1999, 2025)],
  'timeseries/healthins/sahie': annual(2006, 2024),
  'timeseries/bds': annual(1978, 2023),
  // 2026-Q1 holds beginning-of-quarter employment alone, which repeats the end of 2025-Q4.
  'timeseries/qwi/sa': annual(1990, 2025),
};

/** Known dataset codes for validation. */
export const KNOWN_DATASETS = new Set(Object.keys(DATASET_AVAILABLE_YEARS));

/** The recovery every `dataset_not_found` carries. */
const DATASET_RECOVERY = {
  hint: 'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
};

/**
 * Resolve a caller's dataset code to the registered one, or throw `dataset_not_found`.
 *
 * The input is trimmed and lowercased — every registered code is lowercase, so each code accepted
 * as spelled still resolves to itself. A blank input is `fallback` when the tool's dataset is
 * optional and an error when it is required. A single segment resolves when it is the second
 * segment of exactly one two-segment code (`acs5` is `acs/acs5`, `pl` is `dec/pl`). A third segment
 * (`profile`, `subject`) never resolves, because it is or can become shared — acs/acs5/subject
 * stopped being the only `subject` when acs/acs1/subject was added — so its recovery names the
 * codes that end in it instead. The Census API's path for an indicator program
 * (`timeseries/eits/resconst`) resolves to its file here, which holds the same series.
 */
export function resolveDataset(input: string | undefined, fallback?: string): string {
  const trimmed = input?.trim() ?? '';
  if (!trimmed) {
    if (fallback) return fallback;
    throw notFound('No dataset code was given.', {
      reason: 'dataset_not_found',
      dataset: trimmed,
      recovery: DATASET_RECOVERY,
    });
  }

  const code = trimmed.toLowerCase();
  if (KNOWN_DATASETS.has(code)) return code;
  const program = code.replace(/^timeseries\/(?=eits\/)/, '');
  if (isIndicatorDataset(program)) return program;

  if (!code.includes('/')) {
    const segments = [...KNOWN_DATASETS].map((known) => known.split('/'));
    const [only, ...others] = segments.filter((s) => s.length === 2 && s[1] === code);
    if (only && others.length === 0) return only.join('/');

    const endingIn = segments
      .filter((s) => s.length >= 3 && s.at(-1) === code)
      .map((s) => s.join('/'));
    if (endingIn.length > 0) {
      throw notFound(
        `Unknown dataset: "${trimmed}" is the last segment of a dataset code, not a dataset code of its own.`,
        {
          reason: 'dataset_not_found',
          dataset: trimmed,
          recovery: { hint: `Pass the full code — ${listCodes(endingIn, 'or')}.` },
        },
      );
    }
  }

  throw notFound(`Unknown dataset: "${trimmed}".`, {
    reason: 'dataset_not_found',
    dataset: trimmed,
    recovery: DATASET_RECOVERY,
  });
}

/**
 * The vintage a call that omits `year` reads: the dataset's newest. Every registered dataset has
 * one, and `resolveDataset` rejects an unregistered code before any handler reads this, so a
 * miss is a programmer error rather than a caller's. On `eits/*` it is the current year, which can
 * have no data yet: `defaultYearOf` gives the year such a call reads.
 */
export function latestYearOf(dataset: string): number {
  const years = DATASET_AVAILABLE_YEARS[dataset];
  if (years === undefined) throw new Error(`No vintage is registered for dataset "${dataset}".`);
  return Math.max(...years);
}

/**
 * The year a call that omits `year` reads on any dataset: `latestYearOf`, or on `eits/*` the year of
 * the newest period in the file, which this downloads when it is not held.
 */
export async function defaultYearOf(dataset: string, ctx: Context): Promise<number> {
  return isIndicatorDataset(dataset)
    ? (await loadIndicatorFile(dataset, ctx)).newest.year
    : latestYearOf(dataset);
}

/**
 * The year a Quarterly Workforce Indicators call reads. The request sends it as `time`, which
 * cannot be combined with a `year` predicate, so the predicate is taken out of the map and any
 * `quarter` beside it is put in the published form. Both keys are matched in any case.
 */
function selectWorkforceYear(
  dataset: string,
  year: number | undefined,
  predicates: Record<string, string | string[]>,
): number {
  for (const [key, value] of Object.entries(predicates)) {
    if (key.toUpperCase() !== 'QUARTER') continue;
    const quarters = readQuarters(value, dataset);
    if (quarters === undefined) delete predicates[key];
    else predicates[key] = quarters;
  }
  const yearKey = Object.keys(predicates).find((key) => key.toUpperCase() === 'YEAR');
  if (yearKey === undefined) return year ?? latestYearOf(dataset);
  const selected = predicates[yearKey];
  if (year !== undefined || typeof selected !== 'string' || !/^\d{4}$/.test(selected)) {
    throw validationError(
      year !== undefined
        ? 'The year input conflicts with predicates.year.'
        : 'predicates.year takes one four-digit year.',
      {
        reason: 'invalid_year_selector',
        dataset,
        recovery: {
          hint: 'Remove year from predicates and use the year input, or years in census_query_data for several.',
        },
      },
    );
  }
  const available = DATASET_AVAILABLE_YEARS[dataset];
  if (!available?.includes(Number(selected)))
    throw yearNotAvailable(dataset, Number(selected), available);
  delete predicates[yearKey];
  return Number(selected);
}

/**
 * Set YEAR on the normalized predicate map for an annual series. Selecting YEAR without
 * filtering it requests every estimate. The newest requested year scopes shared metadata.
 * Vintage-based products such as pep/charv keep their independent YEAR predicate, and a quarterly
 * series gives its year up to `time` (`selectWorkforceYear`).
 */
export function selectDataYear(
  dataset: string,
  year: number | undefined,
  predicates: Record<string, string | string[]>,
  variables: readonly string[],
  geographyLevel?: string,
): number {
  if (dataset === 'pep/components' && year === undefined) {
    return (
      DATASET_AVAILABLE_YEARS[dataset]?.findLast((release) => {
        const names = fileLevels(dataset, release).map((entry) => entry.name);
        return names.includes(readGeographyLevel(geographyLevel ?? '', names).level);
      }) ?? latestYearOf(dataset)
    );
  }
  if (isWorkforceDataset(dataset)) return selectWorkforceYear(dataset, year, predicates);
  if (!isEstimateSeries(dataset)) return year ?? latestYearOf(dataset);
  const selected = predicates.YEAR;
  if (selected === undefined) {
    const estimate = year ?? latestYearOf(dataset);
    if (year !== undefined || !variables.includes('YEAR')) predicates.YEAR = String(estimate);
    return estimate;
  }
  const codes = Array.isArray(selected) ? selected : [selected];
  const years = codes.map(Number);
  if (
    year !== undefined ||
    years.some((value, i) => !Number.isInteger(value) || String(value) !== codes[i])
  ) {
    throw validationError(
      year !== undefined
        ? 'The year input conflicts with predicates.YEAR.'
        : 'predicates.YEAR requires an integer estimate year.',
      {
        reason: 'invalid_year_selector',
        dataset,
        recovery: {
          hint: 'Remove the YEAR predicate and set year to a value from census_list_datasets.',
        },
      },
    );
  }
  const available = DATASET_AVAILABLE_YEARS[dataset];
  for (const estimate of years) {
    if (!available?.includes(estimate)) throw yearNotAvailable(dataset, estimate, available);
  }
  return Math.max(...years);
}

/**
 * True for the ACS dataset family, the only family where the `E` estimate / `M` margin-of-error
 * suffix convention holds. ACS omits its `M` codes from variables.json but serves them from the
 * data API, so they are inferred; other families use `E`-final codes for unrelated fields
 * (`ecnbasic` `INVTOTE`, `cbp` `STATE`) that have no margin of error at all.
 */
export function isAcsDataset(dataset: string): boolean {
  return dataset.startsWith('acs/');
}

/**
 * True for the ACS datasets that publish margins of error beside their estimates. The comparison
 * profiles (`acs/acs5/cprofile`, `acs/acs1/cprofile`) publish none — the data API answers
 * `CP03_2024_062M` with HTTP 400 — so inferring M codes there advertises columns that cannot be
 * queried. They still write ACS sentinels, which `isAcsDataset` keeps decoding.
 */
function publishesMarginsOfError(dataset: string): boolean {
  return isAcsDataset(dataset) && !dataset.endsWith('/cprofile');
}

/**
 * An ACS table line: a table ID, then its segments and line number, then the suffix —
 * `B25035_001E`, `DP02PR_0015PE`, `S0101_C01_001E`, `CP03_2024to2019_062SS`.
 */
const ACS_TABLE_LINE = /^[A-Z]+\d+[A-Z]*(?:_[A-Z]*\d+(?:to\d+)?)+[A-Z]*$/;

/**
 * True for a column of codes rather than measures, judged from its raw variables.json entry: a
 * geography code (`STATE`, `COUNTY`), a category code (`pep/charv` `AGE`, `cbp` `NAICS2017` and
 * `EMPSZES`, `acs/acs1/spp` `POPGROUP`), or an identifier or label (`GEO_ID`, `geoinfo` `STATENS`,
 * `NAME`). Read as a number, a code loses its leading zeros — `AGE` "0100" (age 1) becomes 100,
 * which matches nothing when passed back as a predicate — so the data tools keep it as text.
 *
 * The declared type alone cannot decide it: the ACS median-year lines (`B25035_001E`) are typed
 * `string` and hold years, and the geography columns publish no type at all. A column is a code
 * when it is typed neither `int` nor `float`, is typed `string` or sits in no table (`group`
 * "N/A"), and on ACS is not shaped like a table line. That last test reads the code rather than
 * the table, since `POPGROUP` sits in table `S0201` and holds codes. A column with no type in a
 * table (`dec/pl` 2010 `P001001`, the total population) stays a measure.
 */
export function isCodeColumn(
  code: string,
  entry: Pick<RawVariableEntry, 'group' | 'predicateType'>,
  dataset: string,
): boolean {
  const type = entry.predicateType;
  // SAHIE declares its margins as strings but publishes numeric values.
  if (dataset === 'timeseries/healthins/sahie' && code.endsWith('_MOE')) return false;
  if (type === 'int' || type === 'float') return false;
  if (type !== 'string' && entry.group !== 'N/A') return false;
  return !(isAcsDataset(dataset) && ACS_TABLE_LINE.test(code));
}

/**
 * Required predicates that carry no subject-matter choice. `GEOCOMP` selects a geography's
 * component and defaults to the whole geography, and every Census dataset declares it — listing
 * it beside real filter dimensions like `NAICS2017` would bury the ones that change the answer.
 */
const NON_FILTERING_PREDICATES = new Set(['GEOCOMP']);

/**
 * A filter dimension: a variable the dataset marks required — the Census API applies its own
 * default to it when a query omits it — other than one that carries no subject-matter choice.
 */
export function isFilterDimension(variable: CensusVariable): boolean {
  return (
    variable.required === true &&
    !NON_FILTERING_PREDICATES.has(variable.code) &&
    !isRecordDimension(variable)
  );
}

/**
 * A record dimension: a variable the dataset does not mark required that carries its own label
 * column (see `RecordDimension`). The one rule `getRecordDimensions` and
 * census_list_predicate_values both read, so the codes the tool enumerates are the ones the data
 * tools name as separating records.
 */
export function isRecordDimension(
  variable: CensusVariable,
): variable is CensusVariable & { labelAttribute: string } {
  // BDS declares YEAR as default displayed, but the server always selects or filters the
  // annual series year explicitly. It labels each record even for a single estimate year.
  return (
    variable.labelAttribute !== undefined &&
    (variable.required !== true || variable.labelAttribute === variable.code)
  );
}

/** Filter dimensions carrying an industry classification, under any NAICS revision's name. */
export const NAICS_DIMENSION = /^NAICS(?:\d{4})?$/;

/** Join codes into readable prose: `A`, `A and B`, `A, B, and C` (or `A or B` for alternatives). */
function listCodes(codes: readonly string[], conjunction: 'and' | 'or' = 'and'): string {
  if (codes.length <= 1) return codes[0] ?? '';
  if (codes.length === 2) return `${codes[0]} ${conjunction} ${codes[1]}`;
  return `${codes.slice(0, -1).join(', ')}, ${conjunction} ${codes.at(-1)}`;
}

/**
 * Tables that split a dataset's `POPGROUP` groups between them. At each geography a group is
 * published in only one table of a family, so a table answers for some groups there and not for
 * others, and which one holds a group changes from geography to geography (api.census.gov,
 * 2026-10-13). On `dec/ddhca` the sex-by-age tables `T02001`–`T02003` publish 295, 573, and 551
 * groups nationally with none in two of them, while `T01001` publishes all 2,996 and splits nothing.
 * On `dec/ddhcb` household type (`T03001`–`T03004`) and tenure (`T04001`–`T04002`) each split the
 * same 2,996 groups, and no table publishes them all.
 *
 * Read off the published rows rather than variables.json, which describes the tables without
 * saying which groups each one serves — so the list is written down here, per dataset.
 */
const POPGROUP_TABLE_FAMILIES: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  'dec/ddhca': [['T02001', 'T02002', 'T02003']],
  'dec/ddhcb': [
    ['T03001', 'T03002', 'T03003', 'T03004'],
    ['T04001', 'T04002'],
  ],
};

/**
 * Word why a result on tables that split `POPGROUP` groups can lack a group, a geography, or a
 * value, naming the other tables of each family a requested code belongs to. Costs no request: the
 * exact table a group sits in at a geography takes up to three requests per geography to find, so
 * the guidance names where to look instead.
 *
 * Returns `''` when no requested code is in such a table, or when `singleCell` says the request
 * named one geography and one group and its codes come from one table — a value came back and
 * nothing beside it can be missing. Codes from several tables always get the guidance: the Census
 * answers only where the first-listed table publishes the group, so a later table that does not
 * publish it there reads null, and the reverse order returns nothing. Only a measure code — a table
 * prefix with a digit, then `_` — names a table: `GEO_ID` and `NAME` are columns of every table and
 * play no part in which rows come back.
 */
export function describeTableSplit(
  codes: readonly string[],
  dataset: string,
  singleCell: boolean,
): string {
  const tables = [...new Set(codes.filter((code) => /^[A-Z]+\d\w*_/.test(code)).map(tableOfCode))];
  const families = (POPGROUP_TABLE_FAMILIES[dataset] ?? []).flatMap((family) => {
    const requested = tables.filter((table) => family.includes(table));
    return requested.length > 0 ? [{ family, requested }] : [];
  });
  if (families.length === 0 || (singleCell && tables.length === 1)) return '';

  const only = families.map(({ family }) => `only one of ${listCodes(family)}`).join(', and in ');
  const elsewhere = families
    .map(({ family, requested }, i) => {
      const others = family.filter((table) => !requested.includes(table));
      const candidates = others.length > 0 ? listCodes(others, 'or') : 'another of them';
      return i === 0
        ? `a group or geography missing from ${listCodes(requested, 'or')} may be published in ${candidates} at that geography instead`
        : `one missing from ${listCodes(requested, 'or')} in ${candidates}`;
    })
    .join(', ');
  const parts = [
    `Each geography publishes a POPGROUP group in ${only}, so ${elsewhere}, or not at all.`,
  ];
  if (tables.length > 1) {
    parts.push(
      `With codes from more than one table, rows follow the first-listed one, ${tables[0]}: a group or geography it does not publish has no row, and a later table that does not publish the group there reads null. Query each table on its own to see every group it publishes.`,
    );
  }
  return parts.join(' ');
}

/**
 * Word what each ACS Puerto Rico table pair covers, for the codes in `empty` — each a bare null on
 * some row, in request order. A Puerto Rico–only table (`isPuertoRicoTable`) reads null everywhere
 * else, the `us` row included, and its national twin — the same ID without `PR` — covers the 50
 * states and DC and reads null in Puerto Rico, at every level. Both nulls come back bare, and the
 * twins share a concept and often a label, so the wrong table reads as missing data. A code in
 * neither kind of table is left out, as is a national table with no Puerto Rico twin.
 *
 * Each table gets one coverage sentence, then the twin to use where it reads null. A code's twin is
 * the same-numbered code of the twin table, named only when the two labels are identical: the line
 * numbers do not always line up (`B05006PR_004E` is Western Europe, `B05006_004E` Denmark). A code
 * without one gets the census_search_variables call that lists the twin table in one page: the
 * call's own dataset and year, which a search otherwise defaults away from, and a limit of the
 * twin's own columns, which is what a search for a table ID returns (`rankVariables`) — B07201's 14
 * lines and their margins run past the default page of 20. A table requested whole (`group`) is
 * named without its columns.
 */
function describePuertoRicoTables(
  empty: readonly string[],
  {
    tables,
    entry,
    dataset,
    year,
    group,
  }: {
    tables: ReadonlyMap<string, TableMembers>;
    entry: CacheEntry;
    dataset: string;
    year: number;
    group: string | undefined;
  },
): string {
  const byTable = Map.groupBy(
    empty.flatMap((code) => {
      const variable = getVariable(entry, code);
      const table = variable && tableOf(variable);
      return table ? [{ code, table, label: variable.label }] : [];
    }),
    ({ table }) => table,
  );
  return [...byTable]
    .flatMap(([table, entries]) => {
      const puertoRico = isPuertoRicoTable(table);
      const twin = tables.get((puertoRico ? table.slice(0, -2) : `${table}PR`).toUpperCase());
      if (!puertoRico && !twin) return [];
      const codes = entries.map(({ code }) => code);
      const subject =
        table === group
          ? 'its columns are'
          : `${listCodes(codes)} ${codes.length === 1 ? 'is' : 'are'}`;
      const coverage = puertoRico
        ? `${table} is a Puerto Rico–only table, so ${subject} null outside Puerto Rico.`
        : `${table} covers the 50 states and DC, with a U.S. total that excludes Puerto Rico, so ${subject} null in Puerto Rico.`;
      if (!twin) return [coverage];
      const use = puertoRico
        ? `For the 50 states and DC, use its national twin ${twin.id}`
        : `For Puerto Rico, use its Puerto Rico twin ${twin.id}`;
      if (table === group) return [`${coverage} ${use}.`];

      const pairs: string[] = [];
      const unpaired: string[] = [];
      for (const { code, label } of entries) {
        const twinCode = `${twin.id}${code.slice(table.length)}`;
        if (getVariable(entry, twinCode)?.label === label)
          pairs.push(`${twinCode} in place of ${code}`);
        else unpaired.push(code);
      }
      const mapping = pairs.length > 0 ? ` — ${listCodes(pairs)}` : '';
      const one = unpaired.length === 1;
      let twinColumns = 0;
      for (const memberCode of twin.members) {
        const stored = entry.variables.get(memberCode);
        if (!stored || tableOfGroup(groupOf(entry, stored)) !== twin.id) continue;
        twinColumns += (stored.flags & VAR_FLAG_SYNTH_MOE) !== 0 ? 2 : 1;
      }
      const lookup =
        unpaired.length > 0
          ? ` ${listCodes(unpaired)} ${one ? 'has' : 'have'} no line of the same number and label in ${twin.id}: find ${one ? 'its' : 'their'} counterpart with census_search_variables, query "${twin.id}", dataset "${dataset}", year ${year}, limit ${twinColumns}.`
          : '';
      return [`${coverage} ${use}${mapping}.${lookup}`];
    })
    .join(' ');
}

/**
 * A row's state code where its level carries one: the code itself at the state level, else the
 * first 2 digits of a GEOID that opens with the state — a level whose layout `geoidLayout` reads,
 * or a public use microdata area, which every ACS vintage listing it nests under a state alone, so
 * its GEOID is the state code then the area's (`5320501`). Undefined at `us`, ZCTA, CBSA, and any
 * other level: a row keeps no record of which part of its GEOID came from which geography column,
 * and an "(or part)" level such as `county (or part)` sits under a state in some hierarchies and
 * under an urban area or a tribal area in others.
 */
function stateOfRow(level: string, row: CensusDataRow): string | undefined {
  if (level === 'state') return row.geographyFips;
  const opensWithState =
    level === 'public use microdata area' || geoidLayout(level)?.parents[0] === 'state';
  return opensWithState ? row.geographyGeoid.slice(0, 2) : undefined;
}

/**
 * The datasets that can publish a code, by its table prefix. ACS splits its table families across
 * datasets, so a code asked of the wrong one is unknown there and present in a sibling: `S1701`
 * lives in the subject tables, `S0201` alone in `acs/acs1/spp`, `DP1` in `dec/dp`. A prefix counts
 * only when a digit follows it, so `SEX`, `STATE`, and `CPOP` match no row and `CP03` is never read
 * as a `C` table. Decennial `P`/`H` tables sit in several `dec/*` datasets at once and the
 * business and estimate datasets carry no table prefix, so neither has a row. The Island Areas
 * profiles stay out of the `DP` row: each covers one area, and reads the same code as another line.
 */
const SIBLING_CANDIDATES: ReadonlyArray<readonly [prefix: string, datasets: readonly string[]]> = [
  ['CP', ['acs/acs5/cprofile', 'acs/acs1/cprofile']],
  ['DP', ['acs/acs5/profile', 'acs/acs1/profile', 'dec/dp']],
  ['B', ['acs/acs5', 'acs/acs1']],
  ['C', ['acs/acs5', 'acs/acs1']],
  ['S', ['acs/acs5/subject', 'acs/acs1/subject', 'acs/acs1/spp']],
  ['K', ['acs/acsse']],
];

/**
 * The two 2020 files of each Island Area, its profile (`DP` lines) and its detailed tables. A code
 * one of them lacks is looked for in the other alone: a dataset that publishes the code for the
 * states has no row for the area.
 */
const ISLAND_AREA_FILES: ReadonlyArray<readonly [profile: string, tables: string]> = [
  ['dec/dpgu', 'dec/dhcgu'],
  ['dec/dpvi', 'dec/dhcvi'],
  ['dec/dpas', 'dec/dhcas'],
  ['dec/dpmp', 'dec/dhcmp'],
];

/** 2020 profiles and detailed tables use negative sentinels beside their annotation symbols. */
export function usesDecennialSentinels(dataset: string): boolean {
  return (
    dataset === 'dec/dp' ||
    dataset === 'dec/dhc' ||
    ISLAND_AREA_FILES.some((files) => files.includes(dataset))
  );
}

/** Most tables one failed lookup probes siblings for. */
const SIBLING_LOOKUP_TABLE_LIMIT = 5;

/**
 * The one deadline every sibling probe for an error shares. A per-variable lookup measured
 * 0.30–0.77 s, so 2.5 s covers the longest chain — three candidates — at the slowest of them; tables
 * are probed in parallel, so more tables do not lengthen it.
 */
export const SIBLING_LOOKUP_DEADLINE_MS = 2_500;

/** `acs/acs5/subject` and `acs/acs5` are one survey; `acs/acs1/spp` is another. */
function surveyOf(dataset: string): string {
  return dataset.split('/').slice(0, 2).join('/');
}

/** The table a variable code belongs to: `S1701` for `S1701_C03_001E`. */
function tableOfCode(code: string): string {
  return code.split('_')[0] ?? code;
}

/**
 * A code as the per-variable endpoint spells it. That endpoint matches case, so the uppercased form
 * a missing code arrives in would 404 for the comparison profiles' significance columns
 * (`CP03_2024to2019_062SS`) in the very dataset that publishes them.
 */
function publishedSpelling(code: string): string {
  return code.replace(/^(CP\d{2}(?:PR)?_\d{4})TO(\d{4}_\d+SS)$/, '$1to$2');
}

/**
 * The datasets to probe for a code missing from `dataset`, in order: the requested dataset left
 * out, only those listed for `year`, and the requested survey's own datasets first. Text holding a
 * character no column or table ID holds (`CODE_CHARACTERS`) has none, since no dataset publishes it.
 * An Island Area file has one, the area's other file, for a code shaped like that file's tables.
 */
function siblingCandidates(code: string, dataset: string, year: number): string[] {
  if (!CODE_CHARACTERS.test(code)) return [];
  const area = ISLAND_AREA_FILES.find((files) => files.includes(dataset));
  if (area) {
    const [profile, tables] = area;
    if (dataset === tables) return /^DP\d/.test(code) ? [profile] : [];
    return /^(?:P|H|PCT|HCT|PBG|HBG)\d/.test(code) ? [tables] : [];
  }
  const row = SIBLING_CANDIDATES.find(
    ([prefix]) => code.startsWith(prefix) && /\d/.test(code.charAt(prefix.length)),
  );
  const listed = (row?.[1] ?? []).filter(
    (candidate) => candidate !== dataset && DATASET_AVAILABLE_YEARS[candidate]?.includes(year),
  );
  const survey = surveyOf(dataset);
  return [
    ...listed.filter((candidate) => surveyOf(candidate) === survey),
    ...listed.filter((candidate) => surveyOf(candidate) !== survey),
  ];
}

/**
 * The recovery sentence for missing codes a sibling dataset was confirmed to hold:
 * `S1701_C03_001E is in acs/acs5/subject — query that dataset instead.` The dataset and year that
 * lack them are the diagnosis the paired message already states, and the sibling was confirmed for
 * that same year, so neither is named again.
 */
export function describeSiblingHolders(holders: ReadonlyMap<string, string>): string {
  const bySibling = Map.groupBy(holders, ([, sibling]) => sibling);
  const parts = [...bySibling].map(([sibling, entries]) => {
    const codes = entries.map(([code]) => code);
    return `${listCodes(codes)} ${codes.length === 1 ? 'is' : 'are'} in ${sibling}`;
  });
  return `${listCodes(parts)} — query ${bySibling.size === 1 ? 'that dataset' : 'those datasets'} instead.`;
}

/**
 * Map each unset dimension to the attribute column that echoes back the label of the default
 * the Census API applied, skipping the dimensions that publish none. Both data tools share it
 * so the row echo and the warning wording cannot drift apart.
 *
 * Requesting the bare predicate code instead of its attribute would flip the API from applying
 * one default to enumerating every category of it.
 */
export function defaultLabelColumnsFor(unset: UnsetPredicate[]): Record<string, string> {
  return Object.fromEntries(
    unset.flatMap((p) => (p.labelAttribute ? [[p.code, p.labelAttribute]] : [])),
  );
}

/** Map each record dimension to the attribute column carrying its per-row label. */
export function recordLabelColumnsFor(dimensions: RecordDimension[]): Record<string, string> {
  return Object.fromEntries(dimensions.map((d) => [d.code, d.labelAttribute]));
}

/**
 * Map each requested measure that publishes a flag column to that column. A withheld business
 * value holds `0` or null, so the flag is what the response needs to read the number at all.
 */
export function flagColumnsFor(
  codes: readonly string[],
  metadata: ReadonlyMap<string, CensusVariable>,
): Record<string, string> {
  return Object.fromEntries(
    codes.flatMap((code) => {
      const flag = metadata.get(code)?.flagAttribute;
      return flag ? [[code, flag]] : [];
    }),
  );
}

/**
 * The columns a share of `numerator` over `denominator` reads (`QueryColumns.shareColumns`): the
 * denominator, then each part's margin of error where it publishes one (ACS, the comparison profiles
 * and the B98 and B99 tables excepted), then each part's flag column (the business datasets). A
 * margin derives the share's own, and a flag is what tells a withheld part, which holds `0` or null,
 * from a real zero or an empty cell.
 */
export function shareColumnsFor(
  numerator: string,
  denominator: string,
  metadata: ReadonlyMap<string, CensusVariable>,
): string[] {
  const parts = [numerator, denominator].map((code) => metadata.get(code));
  return [
    ...new Set([
      denominator,
      ...parts.flatMap((part) => (part?.moeCode ? [part.moeCode] : [])),
      ...parts.flatMap((part) => (part?.flagAttribute ? [part.flagAttribute] : [])),
    ]),
  ];
}

/**
 * How a share's numerator sits under its denominator in variables.json
 * (`VariableCacheService.relateShareParts`).
 */
export interface ShareRelation {
  /**
   * True when both codes are lines of one ACS detailed table (`B` or `C`) and the denominator's line
   * is the numerator's or an ancestor of it in the label path, so the numerator counts part of what
   * the denominator counts and the share takes the Census proportion margin. A profile or subject
   * table's label path lays out the table rather than nesting its lines, so its codes never nest.
   */
  nested: boolean;
  /** The lines labelled "Not computed" under the denominator's line in its detailed table. */
  notComputed: string[];
}

/** An ACS detailed table ID: `B` or `C`, then its digits (`B28002`, `C16002`, `B17001A`). */
const DETAILED_TABLE = /^[BC]\d/;

/** A label's path of segments, each without the colon a vintage may end it with. */
function labelPath(label: string): string[] {
  return label.split('!!').map((segment) => {
    const trimmed = segment.trim();
    return (trimmed.endsWith(':') ? trimmed.slice(0, -1) : trimmed).trim();
  });
}

/** True when `path` sits strictly under `ancestor`. */
function isUnder(path: readonly string[], ancestor: readonly string[]): boolean {
  return path.length > ancestor.length && ancestor.every((segment, i) => segment === path[i]);
}

/**
 * A statistic the ACS interpolates within a distribution of intervals, so it can land in an
 * open-ended one: a median, a quartile, or a quintile upper limit. A quintile mean (`B19081`) or
 * share of aggregate income (`B19082`) is computed from the amounts themselves and cannot.
 */
const INTERVAL_STATISTIC = /\b(?:medians?|quartiles?|quintile upper limits?)\b/i;

/**
 * A label segment that makes its cell a percent: a percent column ("Percent", "Percent Male",
 * "Percent households receiving food stamps/SNAP", a profile's `…PE` column) or a row of allocation
 * or imputation rates ("PERCENT ALLOCATED", "PERCENT IMPUTED"). On a median row such a cell is
 * "(X)" or a rate. The housing tables' percent columns are the exception (`HOUSING_UNITS`).
 */
const PERCENT_SEGMENT = /^percent\b/i;

/**
 * The percent columns of the housing tables (`S2503`, `S2506`, `S2507`) — "Percent owner-occupied
 * housing units" and the like — repeat the median on a median row, and their annotation cells mark
 * open intervals ("4,000+").
 */
const HOUSING_UNITS = /\bhousing units\b/i;

/**
 * Map each requested ACS or decennial statistic that can stand for an open-ended interval to its annotation
 * column (`QueryColumns.annotationColumns`), which writes the interval ("2,000,000+", "2,500-",
 * "1939-"). A code qualifies when its label names an `INTERVAL_STATISTIC`, or, on a detailed
 * table (ACS `B` or `C`, decennial `P` or `H`), when its concept does. `B19080_005E` is labelled
 * "Lower Limit of Top 5 Percent" in
 * "Household Income Quintile Upper Limits". A profile or subject table's concept spans its count
 * columns — `S1903`'s "Median Income…" covers `S1903_C01`, household counts — so it qualifies none.
 *
 * A code still does not qualify when its cell is a percent (`PERCENT_SEGMENT`) outside the housing
 * tables' percent columns, or is a median of coefficients of variation (`S9801`), taken over tract
 * values rather than interpolated in intervals. Their annotation cells hold "(X)" or nothing
 * (api.census.gov, acs/acs5 2024, every ZCTA): annotating them would only spend the request's column
 * budget. A code with no published annotation column (`annotationAttribute`) is left out.
 */
export function annotationColumnsFor(
  codes: readonly string[],
  metadata: ReadonlyMap<string, CensusVariable>,
): Record<string, string> {
  return Object.fromEntries(
    codes.flatMap((code) => {
      const variable = metadata.get(code);
      const column = variable?.annotationAttribute;
      if (!variable || !column) return [];
      const named =
        INTERVAL_STATISTIC.test(variable.label) ||
        ((/^[PH]/.test(code) || DETAILED_TABLE.test(variable.group ?? '')) &&
          INTERVAL_STATISTIC.test(variable.concept ?? ''));
      const percent = variable.label
        .split('!!')
        .some((segment) => PERCENT_SEGMENT.test(segment.trim()) && !HOUSING_UNITS.test(segment));
      const ofVariation = /\bcoefficients? of variation\b/i.test(variable.label);
      return named && !percent && !ofVariation ? [[code, column]] : [];
    }),
  );
}

/**
 * The requested columns that hold codes (`isCodeColumn`), read as the text the dataset writes. A
 * code with no variables.json entry (`B19013_001EA`) is not among them and is read per cell.
 */
export function codeColumnsFor(
  codes: readonly string[],
  metadata: ReadonlyMap<string, CensusVariable>,
): string[] {
  return codes.filter((code) => metadata.get(code)?.codeColumn);
}

/**
 * The dimensions a query breaks down by category to label — a `"*"` or listed predicate, or a
 * filter dimension named in get= without one (`splitUnsetDimensions`) — each with its own
 * `_LABEL`/`_DESC` column when the dataset publishes one. A dimension that is already a record
 * column is labelled that way and skipped.
 */
export function wildcardColumnsFor(
  wildcards: readonly string[],
  recordColumns: Record<string, string>,
  metadata: ReadonlyMap<string, CensusVariable>,
): WildcardColumn[] {
  return wildcards
    .filter((code) => !Object.hasOwn(recordColumns, code))
    .map((code) => {
      const labelColumn = metadata.get(code)?.labelAttribute;
      return labelColumn ? { code, labelColumn } : { code };
    });
}

/**
 * Most values a notice quotes for one record column. A wildcarded dimension can split one
 * geography into over a thousand rows (`cbp` `NAICS2017: "*"` gives 1,552 for one county), and a
 * list of every code would be longer than the data it describes.
 */
const QUOTED_VALUE_LIMIT = 10;

/**
 * Each record column's values, a file's periods turned newest first: a caller ranks the newest, and
 * the texts below quote and suggest from the front.
 */
function newestPeriodFirst(
  observed: Record<string, Array<{ code: string; label: string }>>,
): Array<[string, Array<{ code: string; label: string }>]> {
  return Object.entries(observed).map(([code, values]) => [
    code,
    code === PERIOD ? values.toReversed() : values,
  ]);
}

/** Keep comparison errors proportional to the number of dimensions, even for whole industries. */
export function ambiguousRowDetails(
  observed: Record<string, Array<{ code: string; label: string }>>,
) {
  const entries = newestPeriodFirst(observed);
  return {
    recordValues: Object.fromEntries(
      entries.map(([code, values]) => [code, values.slice(0, QUOTED_VALUE_LIMIT)]),
    ),
    recordValueCounts: Object.fromEntries(entries.map(([code, values]) => [code, values.length])),
  };
}

/** Quote a column's values as `"4" (April) and "7" (July)`, the tail past the limit as a count. */
function quoteValues(values: Array<{ code: string; label: string }>): string {
  const quoted = values.slice(0, QUOTED_VALUE_LIMIT).map((v) => `"${v.code}" (${v.label})`);
  const rest = values.length - quoted.length;
  return rest > 0
    ? `${quoted.join(', ')}, and ${rest.toLocaleString('en-US')} more`
    : quoted.join(' and ');
}

/**
 * The record columns that actually split the response, with the predicate a caller pins one with.
 * A column that took a single value labelled the rows without separating them, so naming it as a
 * cause would send the caller to a predicate that changes nothing. Returns `undefined` when no
 * column took more than one value, which is the caller's cue that the split is unexplained.
 */
function splittingRecordColumns(
  observed: Record<string, Array<{ code: string; label: string }>>,
):
  | { entries: Array<[string, Array<{ code: string; label: string }>]>; example: string }
  | undefined {
  const entries = newestPeriodFirst(observed).filter(([, values]) => values.length > 1);
  const first = entries[0];
  if (!first) return;
  const [column, values] = first;
  const example = column === PERIOD ? values[0] : values.slice(0, QUOTED_VALUE_LIMIT).at(-1);
  return { entries, example: `{"${column}": "${example?.code ?? ''}"}` };
}

/**
 * Word the warning that one geography came back on several rows. Each is a separate record the
 * dataset publishes, not a repeat of the same number, so reading either one as "the" answer picks
 * a record the query never asked for. The values observed in the response are what a caller pins
 * the record with.
 *
 * A breakdown splits rows as requested: a `"*"` predicate (`wildcards`), or a filter dimension the
 * query named in variables without a predicate (`requested`, from `splitUnsetDimensions`), each
 * worded by what asked for it, and so do listed predicates. Two breakdowns or more give one row per
 * published combination of their categories, named in column order as the rows are sorted. Only
 * the other record dimensions are presented as choices the caller still needs to make.
 *
 * Rows nothing in the response separates are pinned by a filter dimension when the dataset declares
 * one. One that declares none (`filterDimensions` empty) has no predicate to pick a record by, and
 * its rows differ only in `GEO_ID` — `geoinfo` 2020 publishes a ZCTA once per delineation,
 * `8600000US98101` and `860Z200US98101` — so the warning names that column instead.
 */
export function describeRecordRows(
  dataset: string,
  year: number,
  rowsPerGeography: number,
  observed: Record<string, Array<{ code: string; label: string }>>,
  wildcards: readonly string[],
  filterDimensions: readonly string[],
  listedPredicates: readonly string[] = [],
  requested: readonly string[] = [],
  uneven = false,
): string {
  const quarterly = isWorkforceDataset(dataset)
    ? describeWorkforceRows(observed, listedPredicates)
    : undefined;
  if (quarterly) return quarterly;
  const rows = `${uneven ? 'up to ' : ''}${rowsPerGeography.toLocaleString('en-US')}`;
  const brokenDown = (code: string) => wildcards.includes(code) || requested.includes(code);
  const breakdowns = Object.entries(observed)
    .filter(([code]) => brokenDown(code))
    .sort(([a], [b]) => a.localeCompare(b));
  const listed = Object.entries(observed).filter(([code]) => listedPredicates.includes(code));
  const splitting = splittingRecordColumns(
    Object.fromEntries(
      Object.entries(observed).filter(
        ([code]) => !brokenDown(code) && !listedPredicates.includes(code),
      ),
    ),
  );
  const cause = (code: string) =>
    requested.includes(code) ? 'variables named it' : 'predicates set it to "*"';
  const [first] = breakdowns;
  const inVariables = breakdowns.find(([code]) => requested.includes(code));
  const pin = inVariables
    ? ` Set ${inVariables[0]} in predicates to keep one category, e.g. {"${inVariables[0]}": "${inVariables[1][0]?.code ?? ''}"}.`
    : '';
  const wildcardNotice = !first
    ? undefined
    : breakdowns.length === 1
      ? `Each geography came back on ${rows} rows: one row per category of ${first[0]}, because ${cause(first[0])} — the record field on each row names its category, taking ${quoteValues(first[1])}.${pin}`
      : `Each geography came back on ${rows} rows, one per published combination of ${listCodes(breakdowns.map(([code]) => code))}, and the record field on each row names its categories: ${breakdowns.map(([code, values]) => `${code}, because ${cause(code)}, taking ${quoteValues(values)}`).join('; ')}.${pin}`;
  const listNotice =
    listed.length > 0
      ? `The query returns the published combinations for the listed predicates. The record field names the codes returned for ${listed.map(([code, values]) => `${code}: ${quoteValues(values)}`).join('; ')}.`
      : undefined;
  const breakdown = [wildcardNotice, listNotice].filter(Boolean).join(' ');
  if (!splitting) {
    if (breakdown) return breakdown;
    return filterDimensions.length > 0
      ? `${dataset} (${year}) returned ${rows} rows for a single geography and nothing in the response separates them. Set the dataset's filter dimensions explicitly in predicates to pin one — census_list_predicate_values enumerates the codes each one accepts.`
      : `${dataset} (${year}) returned ${rows} rows for a single geography, and only GEO_ID tells them apart: each is a separate record of it, and the dataset declares no dimension to pick one by. GEO_ID among the variables labels each row; pin the one you want with predicates {"GEO_ID": "<its GEO_ID>"}.`;
  }
  const named = splitting.entries
    .map(([code, values]) => `${code} separates them, taking ${quoteValues(values)}`)
    .join('; ');
  const records = `${dataset} (${year}) also publishes more than one record for each, and the record field on each row says which: ${named}. The numbers differ between them, so pick the record you want rather than the first row — add it to predicates, e.g. ${splitting.example}.`;
  return breakdown
    ? `${breakdown} ${records}`
    : `Each geography came back on ${rows} rows, one per record ${dataset} (${year}) publishes for it, and the record field on each row says which: ${named}. The numbers differ between them, so pick the record you want rather than the first row — add it to predicates, e.g. ${splitting.example}.`;
}

/**
 * Word the recovery for a comparison that came back with several rows per geography. A rank is a
 * statement about one geography, so a ranking that lists the same one twice with two different
 * numbers is wrong however the rows are labelled — the fix is to pin the record, and the values
 * observed in the response are what the caller pins it to. The row count is the diagnosis, which
 * the paired message states, so the hint carries only the pin and the values to pick from. Rows
 * nothing separates on a dataset that declares no filter dimension differ only in `GEO_ID`, as
 * `describeRecordRows` words for one geography. A splitting dimension the comparison named in
 * variables without a predicate (`requested`) is what broke each geography down, so the hint also
 * offers dropping it, which ranks under the default the Census API applies to it, and an example
 * that names it pins its first category, as `describeRecordRows` does.
 */
export function describeAmbiguousRows(
  observed: Record<string, Array<{ code: string; label: string }>>,
  filterDimensions: readonly string[],
  requested: readonly string[] = [],
): string {
  const splitting = splittingRecordColumns(observed);
  if (!splitting) {
    return filterDimensions.length > 0
      ? "Set the dataset's filter dimensions explicitly in predicates — census_list_predicate_values enumerates the codes each one accepts — or query one geography at a time with census_query_data."
      : 'Only GEO_ID tells the rows apart, and no predicate picks one per geography. Query one geography at a time with census_query_data, adding GEO_ID to variables to label its rows and a GEO_ID predicate to pin one, or compare a vintage that publishes one row per geography.';
  }
  const named = splitting.entries
    .map(([code, values]) => `${code} took ${quoteValues(values)}`)
    .join('; ');
  const inVariables = splitting.entries
    .map(([code]) => code)
    .filter((code) => requested.includes(code));
  const one = inVariables.length === 1;
  const drop =
    inVariables.length > 0
      ? ` Naming ${listCodes(inVariables)} in variables is what returned one row per category; drop ${one ? 'it' : 'them'} from variables to rank under the ${one ? 'default' : 'defaults'} the Census API applies instead.`
      : '';
  // A dimension named in variables is pinned to its first category, as describeRecordRows pins it.
  const [first] = splitting.entries;
  const example =
    first && requested.includes(first[0])
      ? `{"${first[0]}": "${first[1][0]?.code ?? ''}"}`
      : splitting.example;
  const catalog = splitting.entries.some(([, values]) => values.length > QUOTED_VALUE_LIMIT)
    ? ' Only examples are shown here. Use census_list_predicate_values for the catalog.'
    : '';
  return `Add the record you want to predicates, e.g. ${example} — ${named} in the data.${drop}${catalog} census_query_data returns the observed breakdown with the same scope and predicates. Use sort_by there to order categories within each geography and year.`;
}

/**
 * Word the warning that a query left filter dimensions unset. Both data tools share it so the
 * two cannot drift into warning about the same silent default with different force.
 *
 * The default the Census API substitutes is not one shape: `cbp` defaults `NAICS2017` to the
 * all-industries total, while `dec/ddhca` defaults `POPGROUP` to a single population group and
 * `ecnbasic` defaults its NAICS dimension to one sector. Calling every default an all-category
 * total would be wrong, so `applied` carries the label the API echoed back per dimension and the
 * warning names it — that label is what separates a total from one ordinary category.
 *
 * A verified default such as `pep/charv` `YEAR` can be named without an echo. When neither a
 * value nor a label is available, the notice names the dimension and says its default is unknown.
 */
export function describeUnsetPredicates(
  unset: UnsetPredicate[],
  dataset: string,
  year: number,
  applied: Record<string, string> = {},
): string {
  if (isWorkforceDataset(dataset))
    return describeWorkforceDefaults(
      { dataset, year },
      unset.map(({ code }) => code),
      applied,
    );
  const named = unset
    .map((p) => {
      const label = applied[p.code];
      return label
        ? `${p.code} (${p.label}) — the API applied "${label}"`
        : `${p.code} (${p.label}) — which value the API applied is not visible, since this dimension publishes no label`;
    })
    .join('; ');
  const defaultYear = pepEstimateYearDefault(dataset, year);
  const yearDefaultApplied = defaultYear !== undefined && applied.YEAR === defaultYear;
  const control = yearDefaultApplied
    ? ` Set predicates {"YEAR": "${year}"} to select the vintage's own estimate year`
    : ` Set a dimension explicitly to control what the numbers cover, e.g. {"${unset[0]?.code ?? ''}": "<code>"}`;
  const echo =
    Object.keys(applied).length > 0
      ? ` The ${yearDefaultApplied ? 'applied values' : 'labels'} quoted above are repeated on every row under applied_filters, and reading them is what separates a value that is a total from one that is not: a default is the all-categories total on some dimensions and one ordinary category on others.`
      : ' A default is the all-categories total on some dimensions and one ordinary category on others, and nothing in the response says which this one is.';
  return `${dataset} (${year}) filters on dimensions this query left unset: ${named}. The Census API applied its own default to each rather than rejecting the query.${echo}${control}; census_list_predicate_values enumerates the codes each one accepts.`;
}

/**
 * The `pep/charv` vintages measured to answer an unset `YEAR` with estimate year 2020, on both
 * the April 1 base row and the July 1 row (api.census.gov: 2023 and 2025, 2026-12-16). A vintage
 * added to the registry stays out until it is measured, so its default is reported as unknown.
 */
const PEP_YEAR_2020_VINTAGES: ReadonlySet<number> = new Set([2023, 2025]);

function pepEstimateYearDefault(dataset: string, year: number): '2020' | undefined {
  return dataset === 'pep/charv' && PEP_YEAR_2020_VINTAGES.has(year) ? '2020' : undefined;
}

/**
 * Split the filter dimensions a query left out of predicates by whether `columns`, the codes it
 * sends in get=, names one. The Census API applies its default to a dimension get= leaves out. One
 * whose bare code get= names gets no default: the API answers once per category of it, as a `"*"`
 * predicate does (cbp `EMPSZES` returns a row per size class, pep/charv `YEAR` a row per estimate
 * year), so it is a breakdown the caller asked for, labelled in `record` rather than reported in
 * `applied_filters`. A dimension's label column alone (`EMPSZES_LABEL`) enumerates nothing, so the
 * dimension stays defaulted.
 */
export function splitUnsetDimensions(
  unset: readonly UnsetPredicate[],
  columns: readonly string[],
): { defaulted: UnsetPredicate[]; requested: string[] } {
  const named = new Set(columns);
  return {
    defaulted: unset.filter((dimension) => !named.has(dimension.code)),
    requested: unset.flatMap((dimension) => (named.has(dimension.code) ? [dimension.code] : [])),
  };
}

/**
 * Defaults known for this request without an upstream label. Both pep/charv vintages apply
 * YEAR=2020 only when YEAR is absent from both the predicate map and the selected columns.
 */
export function knownAppliedFilterDefaults(
  dataset: string,
  year: number,
  columns: readonly string[],
  predicates: Readonly<Record<string, string | readonly string[]>> = {},
): Record<string, string> {
  const yearDefault = pepEstimateYearDefault(dataset, year);
  return yearDefault && !Object.hasOwn(predicates, 'YEAR') && !columns.includes('YEAR')
    ? { YEAR: yearDefault }
    : {};
}

/**
 * The two-digit NAICS codes the business datasets publish only inside a sector range. `cbp`,
 * `ecnbasic`, `nonemp`, `abscs`, and `absnesd` publish manufacturing, retail trade, and
 * transportation and warehousing as `31-33`, `44-45`, and `48-49` under every NAICS revision they
 * declare, and answer `31`, `32`, `33`, `44`, `45`, `48`, and `49` with no row (api.census.gov:
 * `cbp` 2012–2023, `ecnbasic` 2012, 2017, and 2022, `nonemp` 1997, 2012, and 2024, `abscs` 2020,
 * 2021, and 2023, `absnesd` 2023). Keyed by caller-supplied value.
 */
const NAICS_SECTOR_RANGES: ReadonlyMap<string, string> = new Map([
  ['31', '31-33'],
  ['32', '31-33'],
  ['33', '31-33'],
  ['44', '44-45'],
  ['45', '44-45'],
  ['48', '48-49'],
  ['49', '48-49'],
]);

/** The datasets whose NAICS dimensions publish those sectors only as ranges. */
const NAICS_RANGE_DATASETS: ReadonlySet<string> = new Set([
  'cbp',
  'ecnbasic',
  'nonemp',
  'abscs',
  'absnesd',
  'timeseries/bds',
  'timeseries/qwi/sa',
]);

/**
 * Word why a NAICS code came back empty when the dataset publishes its sector another way: a
 * two-digit code inside a published sector range, or a longer code on `timeseries/bds`, which
 * publishes three- and four-digit industries only for the whole US. `field` is the input the value
 * arrived in — a dimension code (`NAICS2017`) or `within_naics`. Returns `''` for any other value
 * or dataset.
 *
 * The value is named rather than rewritten: `49` alone is narrower than `48-49`, so swapping one
 * for the other would answer a question the caller did not ask.
 */
export function describeNaicsSectorRange(
  dataset: string,
  year: number,
  field: string,
  value: string,
): string {
  if (dataset === 'timeseries/bds' && /^\d{3,}$/.test(value)) {
    const sector = value.slice(0, 2);
    return `${dataset} (${year}) publishes sectors at every level, but three- and four-digit industries only for the whole US, so ${field} "${value}" can return no row — send "${NAICS_SECTOR_RANGES.get(sector) ?? sector}" for its sector.`;
  }
  const range = NAICS_RANGE_DATASETS.has(dataset) ? NAICS_SECTOR_RANGES.get(value) : undefined;
  if (!range) return '';
  const detail =
    dataset === 'timeseries/bds'
      ? '. More detailed industries are available only at the national level.'
      : `, or a longer code starting with ${value} for part of it.`;
  return `${dataset} (${year}) publishes sector ${range} only as the range "${range}", never as "${value}" alone, so ${field} "${value}" returns no row — send "${range}" for the whole sector${detail}`;
}

/**
 * The filter dimensions whose default can leave a result empty, by dataset. Most defaults are
 * the all-categories total, which publishes wherever its geography does — `cbp` `NAICS2017`,
 * `EMPSZES`, and `LFO`; every `nonemp` dimension; `ecnbasic` `TAXSTAT` and `TYPOP`; `acs/acs1/spp`
 * `POPGROUP` — or a category that always publishes (`pep/charv` `YEAR` 2020). Naming one of those
 * sends the caller to set a dimension that changes nothing. Two defaults are one ordinary category
 * instead: `ecnbasic` answers an unset NAICS with one sector, which a county often lacks (county
 * `053` in Washington answers 204), and `dec/ddhca` and `dec/ddhcb` answer an unset `POPGROUP`
 * with one group, which a table can leave unpublished (`dec/ddhcb` `T03001_001N` in Washington
 * answers 204).
 */
const EMPTYING_DEFAULTS: ReadonlyMap<string, RegExp> = new Map([
  ['ecnbasic', NAICS_DIMENSION],
  ['dec/ddhca', /^POPGROUP$/],
  ['dec/ddhcb', /^POPGROUP$/],
]);

/**
 * Word why a predicated query came back empty, for the `no_data` recovery hint. Covers four
 * causes: a requested table that does not publish the group at that geography while a sibling
 * table does (`dec/ddhca` `T02003` lacks `1360`, which `T02002` publishes); a dimension left unset
 * whose default is one category (`ecnbasic` answers an unset NAICS with one sector at the national
 * and state levels and often with nothing below them, `dec/ddhca` and `dec/ddhcb` an unset
 * `POPGROUP` with one group — see `EMPTYING_DEFAULTS`); a two-digit NAICS code inside a sector the
 * business datasets publish only as a range (`48` for `48-49`); and a supplied value that does not
 * exist (an unknown `NAICS2017` value is a `204`, not a `400`) or is unpublished at the level or
 * beside the other predicates' values. `unset` holds only the dimensions the API defaulted
 * (`splitUnsetDimensions`): one the query named in variables took every category rather than a
 * default, so setting it is no remedy. `predicates` is the normalized map
 * the query sent, read for its values as well as its keys. The sibling tables lead, since the
 * value is usually valid there. Returns `''` when none applies, so the caller falls back to its
 * own dataset-aware hint.
 */
export function describeEmptyPredicatedResult(
  unset: UnsetPredicate[],
  predicates: Readonly<Record<string, string | readonly string[]>>,
  dataset: string,
  year: number,
  variables: readonly string[],
  predicateLists = false,
): string {
  const parts = [describeTableSplit(variables, dataset, false)];

  const emptying = EMPTYING_DEFAULTS.get(dataset);
  const codes = emptying ? unset.map((p) => p.code).filter((code) => emptying.test(code)) : [];
  if (codes.length > 0) {
    parts.push(
      `${dataset} (${year}) may publish nothing at this level until ${listCodes(codes)} ${codes.length === 1 ? 'is' : 'are'} set — add predicates, e.g. {"${codes[0]}": "<code>"}.`,
    );
  }

  parts.push(describeSentPredicateValues(predicates, dataset, year, predicateLists));
  return parts.filter(Boolean).join(' ');
}

/**
 * The part of `describeEmptyPredicatedResult` about the values the query sent: a NAICS code inside
 * a published sector range, a comma read as part of one code, and the check that each value exists
 * and is published at the level. It is what still applies when the geography itself is the cause —
 * a state the vintage publishes no values for — where advice to set an unset dimension or try a
 * sibling table could not fill the result. `''` when the query sent no predicate.
 */
export function describeSentPredicateValues(
  predicates: Readonly<Record<string, string | readonly string[]>>,
  dataset: string,
  year: number,
  predicateLists = false,
): string {
  const parts: string[] = [];
  for (const [code, value] of Object.entries(predicates)) {
    for (const codeValue of typeof value === 'string' ? [value] : new Set(value)) {
      const range = describePredicateRange(dataset, year, code, codeValue);
      if (range) parts.push(range);
    }
    if (predicateLists && typeof value === 'string' && value.includes(',')) {
      const values = value.split(',').map((part) => part.trim());
      if (values.every((part) => part && part !== '*')) {
        parts.push(
          `A comma in ${code} is sent as part of one code. To select multiple codes, pass an array, e.g. ${JSON.stringify({ [code]: values })}.`,
        );
      }
    }
  }

  const supplied = Object.keys(predicates);
  if (supplied.length > 0) {
    const single = supplied.length === 1 && typeof predicates[supplied[0] ?? ''] === 'string';
    parts.push(
      describePredicateValueCheck(
        dataset,
        year,
        `the ${listCodes(supplied)} ${single ? 'value' : 'values'} this query sent`,
        supplied.length > 1,
      ),
    );
  }

  return parts.join(' ');
}

/** The sector-range guidance for a value of a NAICS dimension, or `''` for any other dimension. */
function describePredicateRange(
  dataset: string,
  year: number,
  dimension: string,
  value: string,
): string {
  const industry = isWorkforceDataset(dataset)
    ? dimension === 'industry'
    : NAICS_DIMENSION.test(dimension);
  return industry ? describeNaicsSectorRange(dataset, year, dimension, value) : '';
}

/**
 * Word the check for predicate values that came back with no row. The Census API answers a value
 * it publishes nothing for with no row rather than an error, whether the value is unknown,
 * unpublished at the queried level, or unpublished beside the other predicates' values (`cbp`
 * withholds a size class of an industry in a small county). `values` names what to check;
 * `combined` says other predicates were sent beside it.
 */
function describePredicateValueCheck(
  dataset: string,
  year: number,
  values: string,
  combined: boolean,
): string {
  return `A predicate value that does not exist in ${dataset} (${year}) also returns nothing rather than an error, so check ${values} — census_list_predicate_values enumerates the codes each dimension accepts. A valid code can also be unpublished at the queried geography level${combined ? ' or in combination with the other predicates this query sent' : ''}; pass the same geography_level to a live enumeration, while dictionary lists do not validate publication at that level.`;
}

/**
 * Word the listed predicate values no row came back for, for the notice of a result that has rows.
 * The Census API answers a list with the published combinations of its values and drops a value
 * it publishes nothing for without an error, so the result reads as complete without it.
 *
 * A value is unmatched when no record of the whole result — every page, not only the returned one
 * — carries it for its dimension. `observed` is `observeRecordValues` over that result. Values are
 * compared literally, as the API matches them (`MONTH=07` and `EMPSZES=1` return no row where `7`
 * and `001` do) and echoes a matched one. Each dimension is judged on its own: a combination of
 * matched values with no row is one of the published combinations the record-rows notice describes,
 * and a dimension no record carries is not judged at all. A NAICS value inside a published sector
 * range is named with the range; every other value gets the value check `no_data` gives. Returns
 * undefined when every listed value matched.
 */
export function describeUnmatchedPredicateValues(
  predicates: Readonly<Record<string, string | readonly string[]>>,
  observed: Readonly<Record<string, ReadonlyArray<{ code: string }>>>,
  dataset: string,
  year: number,
): string | undefined {
  const listed = Object.entries(predicates).flatMap(([dimension, value]) => {
    if (typeof value === 'string' || !Object.hasOwn(observed, dimension)) return [];
    const returned = new Set(observed[dimension]?.map((entry) => entry.code));
    return [...new Set(value)].map((code) => ({ dimension, code, matched: returned.has(code) }));
  });
  const unmatched = listed.filter((value) => !value.matched);
  if (unmatched.length === 0) return;

  const quote = (value: { dimension: string; code: string }) =>
    `${value.dimension} "${value.code}"`;
  // The workforce query itself says which of its publication rules a listed value met.
  if (isWorkforceDataset(dataset))
    return `No row came back for ${unmatched.length} of the ${listed.length} listed predicate values: ${listCodes(unmatched.map(quote))}. A quarter outside the range the state publishes, or a category unpublished for the geography or beside the other predicates, has no row.`;
  const ranges = unmatched.map((value) =>
    describePredicateRange(dataset, year, value.dimension, value.code),
  );
  const unexplained = unmatched.filter((_, index) => !ranges[index]);
  return [
    `No row came back for ${unmatched.length} of the ${listed.length} listed predicate values: ${listCodes(unmatched.map(quote))}.`,
    ...ranges.filter(Boolean),
    ...(unexplained.length > 0
      ? [
          describePredicateValueCheck(
            dataset,
            year,
            listCodes(unexplained.map(quote)),
            Object.keys(predicates).length > 1,
          ),
        ]
      : []),
  ].join(' ');
}

/**
 * The label the Census publishes for an estimate's margin-of-error column: the estimate label with
 * its `Estimate` segment replaced by `Margin of Error`, wherever it sits (`Estimate!!Total` on
 * current vintages, `Number!!Estimate!!…` and `Total!!Estimate!!…` on older ones). A current
 * profile percent column has no such segment and opens with `Percent!!`, which becomes
 * `Percent Margin of Error!!`. A label with neither is prefixed whole.
 */
function marginOfErrorLabel(estimateLabel: string): string {
  const segments = estimateLabel.split('!!');
  const estimate = segments.indexOf('Estimate');
  if (estimate !== -1) return segments.with(estimate, 'Margin of Error').join('!!');
  if (segments[0] === 'Percent')
    return ['Percent Margin of Error', ...segments.slice(1)].join('!!');
  return `Margin of Error!!${estimateLabel}`;
}

/** Per-variable requests in flight at once when one lookup names several attribute columns. */
const ATTRIBUTE_FETCH_CONCURRENCY = 4;

/**
 * Time groups.json gets, every attempt and backoff included. It only adds `universe`, so a stalled
 * one must not hold the call past the 60-second request timeout MCP SDK clients default to — four
 * 30-second attempt timeouts plus backoff came to 139 s. Four fast failures and their 2/4/8 s
 * backoff (at most 17.5 s with jitter) still fit; a fetch measured under 2 s.
 */
const UNIVERSE_DEADLINE_MS = 20_000;

/** A table's ID in the dataset's spelling, and every raw column variables.json files under it. */
interface TableMembers {
  id: string;
  members: string[];
}

/** Bitmask flags packed onto each raw `StoredVariable` in `CacheEntry.variables`. */
const VAR_FLAG_PT_INT = 1 << 0;
const VAR_FLAG_PT_FLOAT = 1 << 1;
const VAR_FLAG_PT_STRING = 1 << 2;
const VAR_FLAG_REQUIRED = 1 << 3;
const VAR_FLAG_CODE_COLUMN = 1 << 4;
const VAR_FLAG_HAS_ANNOTATION = 1 << 5;
const VAR_FLAG_HAS_FLAG = 1 << 6;
const VAR_FLAG_HAS_MOE = 1 << 7;
/** Estimate has an inferred `M` sibling omitted from `variables.json` (synthesized on demand). */
const VAR_FLAG_SYNTH_MOE = 1 << 8;
/** Raw `M` entry explicitly published in `variables.json` beside its `E` estimate. */
const VAR_FLAG_EXPLICIT_MOE = 1 << 9;
/** `attributes` is literally `[`${stem}EA`]` for an uppercase `E`-ending variable code. */
const VAR_FLAG_STD_ATTR_EA = 1 << 10;
/** `attributes` is literally `[`${stem}EA`, `${stem}M`, `${stem}MA`]` for an uppercase `E`-ending variable code. */
const VAR_FLAG_STD_ATTR_EAMMA = 1 << 11;
/** `attributes` is literally `[`${stem}M`, `${stem}MA`, `${stem}EA`]` (older ACS subject / 2005 vintages). */
const VAR_FLAG_STD_ATTR_MMAEA = 1 << 12;
/** A status column `s<code>` sits beside the measure (Quarterly Workforce Indicators). */
const VAR_FLAG_HAS_STATUS = 1 << 13;
const VAR_FLAG_STD_ATTR_WITH_MOE = VAR_FLAG_STD_ATTR_EAMMA | VAR_FLAG_STD_ATTR_MMAEA;
const VAR_FLAG_STD_ATTR_ANY = VAR_FLAG_STD_ATTR_EA | VAR_FLAG_STD_ATTR_WITH_MOE;

/**
 * Compact internal storage for one raw variable in `CacheEntry.variables`. The variable's `code`
 * lives only as the `Map` key, repeated `concept`/`group` strings live in entry-level pools by
 * numeric ID, and common `predicateType`, ACS attribute lists, and boolean flags pack into
 * `flags` — keeping every full multi-year ACS history well below `BoundedCache`'s 512 MiB cap in
 * both `estimateHeapBytes` and real RSS.
 */
interface StoredVariable {
  /** Index into `CacheEntry.concepts`, absent when the variable carries no concept. */
  conceptId?: number;
  flags: number;
  /** Index into `CacheEntry.groups`, absent when variables.json omits `group`. */
  groupId?: number;
  label: string;
  labelAttribute?: string;
  /** Present only when `predicateType` is neither `int`, `float`, nor `string`. */
  predicateType?: string;
  values?: Record<string, string>;
}

interface CacheEntry {
  /**
   * Non-standard `attributes` lists, in the order listed — `GEO_ID` → `["NAME"]`,
   * `CP03_2019_001E` → `["CP03_2019_001EA", "CP03_2024to2019_001SS"]`, business-dataset flags,
   * and any list whose order or members differ from standard ACS `[EA]` / `[EA, M, MA]` /
   * `[M, MA, EA]`.
   */
  attributeLists: Map<string, string[]>;
  /**
   * Non-standard attribute column names not covered by `VAR_FLAG_STD_ATTR_*` on a base `E` code.
   * `hasAttributeName` checks both this set and the standard ACS flags.
   */
  attributeNames: Set<string>;
  /** Attribute columns already resolved from the per-variable endpoint. */
  attributes: Map<string, CensusVariable>;
  /** No variable carries a concept of its own, so a keyword search matches labels alone. */
  conceptless: boolean;
  /** Distinct table concepts referenced by `StoredVariable.conceptId`. */
  concepts: string[];
  /** Distinct `group` values referenced by `StoredVariable.groupId`. */
  groups: string[];
  /**
   * The dataset's spelling of each column name that is not all uppercase, keyed by its uppercase
   * form. Only the comparison profiles (`CP03_2024to2019_062SS`) and the Quarterly Workforce
   * Indicators (`EmpEnd`, `industry`) have any, and upstream rejects the uppercased spelling.
   */
  spellings: Map<string, string>;
  supportsUcgid: boolean;
  /** Each table's ID and raw member columns, keyed by the ID uppercased; built by `tablesOf`. */
  tables?: Map<string, TableMembers>;
  /**
   * Universe per table from groups.json, loaded on the first lookup that needs one. Unset after a
   * failed read, so the next lookup tries again.
   */
  universes?: Map<string, string>;
  /** Raw variables only (no synthesized ACS `M` entries); `getVariable` hydrates/synthesizes on demand. */
  variables: Map<string, StoredVariable>;
}

function poolIndex(pool: string[], index: Map<string, number>, value: string): number {
  let id = index.get(value);
  if (id === undefined) {
    id = pool.length;
    pool.push(value);
    index.set(value, id);
  }
  return id;
}

function predicateTypeFlags(predicateType: string): number {
  if (predicateType === 'int') return VAR_FLAG_PT_INT;
  if (predicateType === 'float') return VAR_FLAG_PT_FLOAT;
  if (predicateType === 'string') return VAR_FLAG_PT_STRING;
  return 0;
}

function predicateTypeOf(stored: StoredVariable): string {
  const { flags } = stored;
  if ((flags & VAR_FLAG_PT_INT) !== 0) return 'int';
  if ((flags & VAR_FLAG_PT_FLOAT) !== 0) return 'float';
  if ((flags & VAR_FLAG_PT_STRING) !== 0) return 'string';
  return stored.predicateType ?? 'string';
}

function conceptOf(entry: CacheEntry, stored: StoredVariable): string | undefined {
  return stored.conceptId === undefined ? undefined : entry.concepts[stored.conceptId];
}

function groupOf(entry: CacheEntry, stored: StoredVariable): string | undefined {
  return stored.groupId === undefined ? undefined : entry.groups[stored.groupId];
}

/** Hydrate a raw `StoredVariable` into its public `CensusVariable` shape. */
function hydrateVariable(entry: CacheEntry, code: string, stored: StoredVariable): CensusVariable {
  const { flags } = stored;
  const variable: CensusVariable = {
    code,
    label: stored.label,
    predicateType: predicateTypeOf(stored),
  };
  const concept = conceptOf(entry, stored);
  if (concept !== undefined) variable.concept = concept;
  if ((flags & VAR_FLAG_REQUIRED) !== 0) variable.required = true;
  if (stored.values !== undefined) variable.values = stored.values;
  const group = groupOf(entry, stored);
  if (group !== undefined) variable.group = group;
  if ((flags & VAR_FLAG_CODE_COLUMN) !== 0) variable.codeColumn = true;
  if (stored.labelAttribute !== undefined) variable.labelAttribute = stored.labelAttribute;
  if ((flags & VAR_FLAG_HAS_ANNOTATION) !== 0) variable.annotationAttribute = `${code}A`;
  if ((flags & VAR_FLAG_HAS_FLAG) !== 0) variable.flagAttribute = `${code}_F`;
  if ((flags & VAR_FLAG_HAS_STATUS) !== 0) variable.flagAttribute = `s${code}`;
  if ((flags & VAR_FLAG_HAS_MOE) !== 0) variable.moeCode = `${code.slice(0, -1)}M`;
  if ((flags & VAR_FLAG_EXPLICIT_MOE) !== 0) {
    const estimateCode = `${code.slice(0, -1)}E`;
    variable.estimateCode = estimateCode;
    variable.attributeOf = estimateCode;
    variable.attributeType = 'MARGIN_OF_ERROR';
  }
  return variable;
}

/**
 * Synthesize the `M` entry that ACS `variables.json` leaves out, matching the per-variable record
 * the Census API publishes. A margin is typed `int` unless its estimate is `float` (year medians
 * are `string` estimates whose published margins are `int`).
 */
function synthesizeMoe(
  entry: CacheEntry,
  estimateCode: string,
  estimate: StoredVariable,
): CensusVariable {
  const concept = conceptOf(entry, estimate);
  const group = groupOf(entry, estimate);
  return {
    code: `${estimateCode.slice(0, -1)}M`,
    label: marginOfErrorLabel(estimate.label),
    ...(concept !== undefined && { concept }),
    ...(group !== undefined && { group }),
    predicateType: (estimate.flags & VAR_FLAG_PT_FLOAT) !== 0 ? 'float' : 'int',
    estimateCode,
    attributeOf: estimateCode,
    attributeType: 'MARGIN_OF_ERROR',
  };
}

/** Look up a raw variable or synthesize its omitted ACS `M` sibling on demand. */
function getVariable(entry: CacheEntry, code: string): CensusVariable | undefined {
  const stored = entry.variables.get(code);
  if (stored) return hydrateVariable(entry, code, stored);
  if (code.endsWith('M')) {
    const estimateCode = `${code.slice(0, -1)}E`;
    const estimate = entry.variables.get(estimateCode);
    if (estimate && (estimate.flags & VAR_FLAG_SYNTH_MOE) !== 0) {
      return synthesizeMoe(entry, estimateCode, estimate);
    }
  }
  return;
}

/** Whether `code` resolves to a raw variable or a synthesized ACS `M` entry. */
function hasVariable(entry: CacheEntry, code: string): boolean {
  if (entry.variables.has(code)) return true;
  if (code.endsWith('M')) {
    const estimate = entry.variables.get(`${code.slice(0, -1)}E`);
    return estimate !== undefined && (estimate.flags & VAR_FLAG_SYNTH_MOE) !== 0;
  }
  return false;
}

/**
 * Bitmask flag for standard uppercase ACS `attributes` lists (`[EA]`, `[EA, M, MA]`, `[M, MA, EA]`),
 * or 0 when the list must be stored verbatim in `CacheEntry.attributeLists`.
 */
function standardAttributeFlag(code: string, attributes: readonly string[]): number {
  if (!code.endsWith('E') || code !== code.toUpperCase()) return 0;
  const stem = code.slice(0, -1);
  if (attributes.length === 1 && attributes[0] === `${stem}EA`) return VAR_FLAG_STD_ATTR_EA;
  if (attributes.length !== 3) return 0;
  const [a, b, c] = attributes;
  if (a === `${stem}EA` && b === `${stem}M` && c === `${stem}MA`) return VAR_FLAG_STD_ATTR_EAMMA;
  if (a === `${stem}M` && b === `${stem}MA` && c === `${stem}EA`) return VAR_FLAG_STD_ATTR_MMAEA;
  return 0;
}

/** Whether `code` appears in any variable's `attributes` list (sparse set or standard ACS flags). */
function hasAttributeName(entry: CacheEntry, code: string): boolean {
  if (entry.attributeNames.has(code)) return true;
  if (code.endsWith('EA')) {
    const base = entry.variables.get(`${code.slice(0, -2)}E`);
    return base !== undefined && (base.flags & VAR_FLAG_STD_ATTR_ANY) !== 0;
  }
  if (code.endsWith('MA')) {
    const base = entry.variables.get(`${code.slice(0, -2)}E`);
    return base !== undefined && (base.flags & VAR_FLAG_STD_ATTR_WITH_MOE) !== 0;
  }
  if (code.endsWith('M')) {
    const base = entry.variables.get(`${code.slice(0, -1)}E`);
    return base !== undefined && (base.flags & VAR_FLAG_STD_ATTR_WITH_MOE) !== 0;
  }
  return false;
}

/** The `attributes` list for `code` in exact published order. */
function attributesOf(entry: CacheEntry, code: string): readonly string[] {
  const stored = entry.variables.get(code);
  if (stored) {
    if ((stored.flags & VAR_FLAG_STD_ATTR_EAMMA) !== 0) {
      const stem = code.slice(0, -1);
      return [`${stem}EA`, `${stem}M`, `${stem}MA`];
    }
    if ((stored.flags & VAR_FLAG_STD_ATTR_MMAEA) !== 0) {
      const stem = code.slice(0, -1);
      return [`${stem}M`, `${stem}MA`, `${stem}EA`];
    }
    if ((stored.flags & VAR_FLAG_STD_ATTR_EA) !== 0) {
      return [`${code.slice(0, -1)}EA`];
    }
  }
  return entry.attributeLists.get(code) ?? [];
}

/** Compact view of `entry` for `rankVariables` so searches allocate only the returned page. */
function compactSearchSource(entry: CacheEntry): CompactVariableSource {
  return {
    forEachRaw(visit) {
      for (const [code, stored] of entry.variables) {
        const estimateCode =
          (stored.flags & VAR_FLAG_EXPLICIT_MOE) !== 0 ? `${code.slice(0, -1)}E` : undefined;
        visit(
          code,
          stored.label,
          conceptOf(entry, stored),
          groupOf(entry, stored),
          estimateCode,
          (stored.flags & VAR_FLAG_SYNTH_MOE) !== 0,
        );
      }
    },
    labelOf: (code) => entry.variables.get(code)?.label,
    materialize: (code) => getVariable(entry, code),
  };
}

/** Build a compact immutable `CacheEntry` for a local file-dataset descriptor. */
function buildLocalEntry(localVars: readonly CensusVariable[]): CacheEntry {
  const variables = new Map<string, StoredVariable>();
  const concepts: string[] = [];
  const conceptIds = new Map<string, number>();
  const groups: string[] = [];
  const groupIds = new Map<string, number>();
  const spellings = new Map<string, string>();
  for (const v of localVars) {
    const ptFlags = predicateTypeFlags(v.predicateType);
    let flags = ptFlags;
    if (v.required) flags |= VAR_FLAG_REQUIRED;
    if (v.codeColumn) flags |= VAR_FLAG_CODE_COLUMN;
    const stored: StoredVariable = { flags, label: v.label };
    if (ptFlags === 0) stored.predicateType = v.predicateType;
    if (v.concept !== undefined) stored.conceptId = poolIndex(concepts, conceptIds, v.concept);
    if (v.group !== undefined) stored.groupId = poolIndex(groups, groupIds, v.group);
    if (v.labelAttribute !== undefined) stored.labelAttribute = v.labelAttribute;
    if (v.values !== undefined) stored.values = v.values;
    variables.set(v.code, stored);
    const upper = v.code.toUpperCase();
    if (upper !== v.code) spellings.set(upper, v.code);
  }
  return {
    variables,
    concepts,
    groups,
    supportsUcgid: false,
    spellings,
    attributeNames: new Set(),
    attributeLists: new Map(),
    attributes: new Map(),
    conceptless: false,
  };
}

/**
 * The next step for codes a vintage lacks: the release or level that has a population column, the
 * sibling dataset a probe confirmed (`holders`), and `search`, a sentence naming the tool that
 * finds a code, for the rest.
 */
export function describeMissingCodes(
  missing: readonly string[],
  holders: ReadonlyMap<string, string>,
  scope: { dataset: string; year: number; level?: string; search: string },
): string {
  const { dataset, year, level, search } = scope;
  const elsewhere = populationColumnHint(dataset, year, missing, level);
  // One probe runs per table, so a code whose table a probe placed in a sibling is pointed
  // there too — never back at the dataset that cannot hold it. Text no column holds is in no
  // table, so it keeps the search hint.
  const tableHolders = new Map([...holders].map(([code, sibling]) => [tableOfCode(code), sibling]));
  const sameTable = new Map<string, string[]>();
  const unplaced: string[] = [];
  for (const code of missing) {
    if (holders.has(code) || elsewhere?.placed.has(code)) continue;
    const sibling = CODE_CHARACTERS.test(code) ? tableHolders.get(tableOfCode(code)) : undefined;
    if (sibling === undefined) {
      unplaced.push(code);
    } else {
      const codes = sameTable.get(sibling) ?? [];
      codes.push(code);
      sameTable.set(sibling, codes);
    }
  }
  const hints = [
    ...(elsewhere ? [elsewhere.hint] : []),
    ...(holders.size > 0 ? [describeSiblingHolders(holders)] : []),
    ...[...sameTable].map(
      ([sibling, sameCodes]) =>
        `${listCodes(sameCodes)} ${sameCodes.length === 1 ? 'is' : 'are'} from a table found in ${sibling}; look ${sameCodes.length === 1 ? 'it' : 'them'} up there.`,
    ),
    ...(unplaced.length === 0
      ? []
      : [
          unplaced.length === missing.length
            ? search
            : `For ${listCodes(unplaced)}, ${search.charAt(0).toLowerCase()}${search.slice(1)}`,
        ]),
  ];
  return hints.join(' ');
}

/** A lookup keeps the original failure and its sibling hints when no partial result is available. */
function missingVariablesError(
  missing: string[],
  holders: ReadonlyMap<string, string>,
  dataset: string,
  year: number,
) {
  return notFound(`Variable codes not found in ${dataset} (${year}): ${missing.join(', ')}`, {
    reason: 'variable_not_found',
    missingCodes: missing,
    dataset,
    year,
    recovery: {
      hint: describeMissingCodes(missing, holders, {
        dataset,
        year,
        search: 'Use census_search_variables to find valid codes for this dataset and year.',
      }),
    },
  });
}

/** The next step for a table a dataset lacks; `sibling` is the dataset a probe confirmed holds it. */
export function describeMissingTable(id: string, dataset: string, sibling?: string): string {
  if (isFileDataset(dataset))
    return 'Omit group and use census_search_variables to choose individual columns.';
  return sibling
    ? describeSiblingHolders(new Map([[id, sibling]]))
    : "Call census_search_variables with words from the table's subject: a table ID is the part of a variable code before its underscore (B01001 for B01001_001E).";
}

/** The entry's spelling of a code given in any case, or the code uppercased when it lists none. */
function spellingIn(entry: CacheEntry, code: string): string {
  const upper = code.toUpperCase();
  return entry.spellings.get(upper) ?? upper;
}

/**
 * The entry's tables, keyed by ID uppercased, each with its member columns — built from the
 * variables on the first group lookup and kept on the entry, so it expires with variables.json.
 * variables.json files each column under its tables in `group`: comma-joined for a column every
 * table shares (`GEO_ID`), so it is a member of each, and `N/A` for a column in none.
 */
function tablesOf(entry: CacheEntry): Map<string, TableMembers> {
  if (entry.tables) return entry.tables;
  const tables = new Map<string, TableMembers>();
  for (const [code, stored] of entry.variables) {
    for (const name of groupOf(entry, stored)?.split(',') ?? []) {
      const id = name.trim();
      if (!id || id === 'N/A') continue;
      const table = tables.get(id.toUpperCase()) ?? { id, members: [] };
      table.members.push(code);
      tables.set(id.toUpperCase(), table);
    }
  }
  entry.tables = tables;
  return tables;
}

/**
 * Why a query shaped like a code matched nothing, in the dataset's spelling of the code: a column
 * the dataset lists only as an attribute, a code a sibling dataset was confirmed to hold, or
 * neither.
 */
export type CodeMiss =
  | { kind: 'attribute'; code: string }
  | { kind: 'sibling'; code: string; sibling: string }
  | { kind: 'absent'; code: string };

/**
 * A dictionary that gives no variable a concept of its own, so a keyword search over it matches
 * labels alone, with the nearest vintage of the dataset measured to give its variables concepts
 * (`CONCEPT_VINTAGES`) when one is recorded.
 */
export interface LabelsOnly {
  conceptYear?: number;
}

/**
 * Vintages measured to give variables a concept of their own (api.census.gov, 2026-12-16), for
 * each dataset with a listed vintage measured to give none. `pep/charv` 2025 publishes no concept
 * at all, while `ecnbasic` 2012 and `nonemp` 2012, 2013, 2016, 2020, and 2023 publish concepts
 * only on columns shared across tables, whose joined concept describes none of them and is dropped
 * (`isSharedAcrossTables`). Only vintages whose dictionary was read are listed, so one named here
 * is known to carry concepts; a dictionary found to carry none at runtime with no year listed here
 * still says that keywords match labels alone, without naming a vintage.
 */
export const CONCEPT_VINTAGES: Readonly<Record<string, readonly number[]>> = {
  'pep/charv': [2023],
  ecnbasic: [2017, 2022],
  nonemp: [1997, 2002, 2007, 2024],
};

/** The vintage of `dataset` nearest `year` that `CONCEPT_VINTAGES` lists, the later on a tie. */
function nearestConceptVintage(dataset: string, year: number): number | undefined {
  return (CONCEPT_VINTAGES[dataset] ?? [])
    .filter((listed) => listed !== year)
    .sort((a, b) => Math.abs(a - year) - Math.abs(b - year) || b - a)[0];
}

export class VariableCacheService {
  /** Keep a full nonemp history. Share completed dictionaries, never a caller's cancellation or deadline. */
  private readonly cache = new BoundedCache<CacheEntry>({
    name: 'census-variables',
    maxEntries: 24,
    maxBytes: 512 * 1024 * 1024,
    ttlMs: () => Math.max(0, getDiscoveryConfig().variableCacheTtlHours * 3_600_000),
  });

  /**
   * Immutable local file-dataset dictionaries (`bps`, `pep/subcounty:<release>`,
   * `pep/components:<release>` — at most 6 tiny descriptors) kept outside `this.cache` so querying
   * local file datasets never consumes LRU slots or evicts downloaded API dictionaries.
   */
  private readonly localEntries = new Map<string, CacheEntry>();

  /** Dictionaries read from indicator files, each let go with the file it describes. */
  private readonly indicatorEntries = new WeakMap<IndicatorFile, CacheEntry>();

  /** Whether the dataset's raw variables metadata declares the geography predicate. */
  async supportsUcgid(dataset: string, year: number, ctx: Context): Promise<boolean> {
    return (await this.getEntry(dataset, year, ctx)).supportsUcgid;
  }

  /**
   * Search variables by a code or by keywords across label and concept fields. `rankVariables`
   * holds the matching and ordering rule; a single-token query also reaches it as a code, in the
   * dataset's own spelling.
   *
   * A single token shaped like a code (`looksLikeCode`) that matched no code and no variable
   * whole — nothing at all, or only some of its words (`CP03_2024_062E` shares "2024" with every
   * income label) — gets a `codeMiss`: an attribute column the dataset lists (no request), or else
   * the sibling dataset that holds it (`findSiblingDatasets`, a variable code by
   * `variables/<code>.json` and a table ID by `groups/<id>.json`). Either one replaces the
   * most-words keyword results, which hold only fragments of the code. A code neither one
   * explains keeps those results, or is `absent` when there were none. Only this path sends a
   * request past variables.json, and a lookup that fails counts as no sibling rather than failing
   * the search.
   *
   * On a dictionary that gives no variable a concept of its own, every result carries `labelsOnly`,
   * matched or not, read off the cached dictionary at no request.
   */
  async searchVariables(
    params: { query: string; dataset: string; year: number; limit: number; offset?: number },
    ctx: Context,
  ): Promise<VariableSearchResult & { codeMiss?: CodeMiss; labelsOnly?: LabelsOnly }> {
    const { dataset, year } = params;
    const entry = await this.getEntry(dataset, year, ctx);
    const token = codeToken(params.query);
    const code = token === undefined ? undefined : spellingIn(entry, token);
    const conceptYear = entry.conceptless ? nearestConceptVintage(dataset, year) : undefined;
    const result = {
      ...rankVariables(compactSearchSource(entry), params.query, params.limit, code, params.offset),
      ...(entry.conceptless && {
        labelsOnly: conceptYear === undefined ? {} : { conceptYear },
      }),
    };
    const unmatched = result.totalMatches === 0 || result.matchedTermCount < result.termCount;
    if (!unmatched || code === undefined || !looksLikeCode(code)) return result;

    const empty = { ...result, variables: [], totalMatches: 0, matchedTermCount: 0 };
    if (hasAttributeName(entry, code)) return { ...empty, codeMiss: { kind: 'attribute', code } };
    const kind = code.includes('_') ? 'variables' : 'groups';
    const sibling = (await this.findSiblingDatasets([code], dataset, year, ctx, kind)).get(code);
    if (sibling) return { ...empty, codeMiss: { kind: 'sibling', code, sibling } };
    return result.totalMatches > 0 ? result : { ...result, codeMiss: { kind: 'absent', code } };
  }

  /**
   * The dataset's own spelling of each code, matched regardless of case. Every column is uppercase
   * except the comparison profiles' significance columns (`CP03_2024to2019_062SS`) and the
   * Quarterly Workforce Indicators (`EmpEnd`, `industry`), whose uppercased forms the Census API
   * rejects. A code the dataset does not list comes back uppercased, so a rejection names it the
   * way it names the caller's other codes. Reads the cached variables.json, so it spends a request
   * only when nothing has loaded it yet.
   */
  async resolveSpellings(
    codes: readonly string[],
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<string[]> {
    const entry = await this.getEntry(dataset, year, ctx);
    return codes.map((code) => spellingIn(entry, code));
  }

  /**
   * A predicate map with each key in the dataset's own spelling, matched as `resolveSpellings`
   * matches a code. The Quarterly Workforce Indicators publish lowercase dimensions and reject
   * `INDUSTRY`. A key the dataset does not list comes back uppercased.
   */
  async resolvePredicates<T>(
    predicates: Readonly<Record<string, T>>,
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<Record<string, T>> {
    const entry = await this.getEntry(dataset, year, ctx);
    const resolved: Record<string, T> = Object.create(null);
    for (const [key, value] of Object.entries(predicates)) resolved[spellingIn(entry, key)] = value;
    return resolved;
  }

  /**
   * Which of `codes` (as `resolveSpellings` returns them) the dataset lists neither as a variable
   * nor inside a variable's `attributes`. The Census API answers every column in either list and
   * rejects the rest. Reads the cached variables.json.
   */
  async unlistedCodes(
    codes: readonly string[],
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<Set<string>> {
    const entry = await this.getEntry(dataset, year, ctx);
    return new Set(
      codes.filter((code) => !hasVariable(entry, code) && !hasAttributeName(entry, code)),
    );
  }

  /**
   * The table `id` names (`findGroup`). A table the dataset files no column under is
   * `variable_not_found`, thrown before any data request goes out — the Census API would answer it
   * with a 400. Its recovery names the sibling dataset that publishes the table when a
   * `groups/<ID>.json` probe confirms one (`findSiblingDatasets`): an `S` table asked of acs/acs5 is
   * in acs/acs5/subject. The error of a file dataset carries no `year`, since it has no table in any,
   * so a call over several years stops at the first.
   */
  async resolveGroup(
    id: string,
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<CensusGroup> {
    const group = await this.findGroup(id, dataset, year, ctx);
    if (group) return group;
    const wanted = id.trim().toUpperCase();
    if (isFileDataset(dataset))
      throw notFound(`${dataset} has individual columns and no table groups.`, {
        reason: 'variable_not_found',
        group: wanted,
        dataset,
        recovery: { hint: describeMissingTable(wanted, dataset) },
      });
    const data = { reason: 'variable_not_found', group: wanted, dataset, year };
    const sibling = (await this.findSiblingDatasets([wanted], dataset, year, ctx, 'groups')).get(
      wanted,
    );
    throw notFound(
      `Table ${wanted} not found in ${dataset} (${year}).`,
      { ...data, recovery: { hint: describeMissingTable(wanted, dataset, sibling) } },
      { literals: sibling ? [sibling] : ['B01001', 'B01001_001E'] },
    );
  }

  /**
   * The table `id` names, with every column `group(<ID>)` returns (`CensusGroup`), or undefined when
   * the dataset files no column under it. The ID is matched regardless of case and surrounding space
   * against the tables variables.json files its columns under, and comes back in the dataset's
   * spelling, which the Census API matches exactly. Reads the cached variables.json, so it spends no
   * request.
   */
  async findGroup(
    id: string,
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<CensusGroup | undefined> {
    const entry = await this.getEntry(dataset, year, ctx);
    const table = isFileDataset(dataset) ? undefined : tablesOf(entry).get(id.trim().toUpperCase());
    if (!table) return;

    // Each column is followed by its attributes, as the Census API lays a group out; a column
    // already placed — an ACS margin of error is both an attribute and a synthesized entry — stays
    // where it was first placed. Synthesized margins are included in sorted order so an estimate
    // with no attribute list still places its margin beside it.
    const members: string[] = [];
    for (const code of table.members) {
      members.push(code);
      const stored = entry.variables.get(code);
      if (stored && (stored.flags & VAR_FLAG_SYNTH_MOE) !== 0) {
        members.push(`${code.slice(0, -1)}M`);
      }
    }
    const columns = new Set<string>();
    for (const code of members.sort()) {
      columns.add(code);
      for (const attribute of attributesOf(entry, code)) columns.add(attribute);
    }
    return { id: table.id, columns: [...columns] };
  }

  /**
   * The notice for requested ACS codes in a Puerto Rico–only table, or in a national table with a
   * Puerto Rico twin, that read as a bare null — no number, no suppression, no text — on a row the
   * table does not cover (`describePuertoRicoTables`); `''` when none does. A row whose GEOID
   * carries its state (`stateOfRow`) is judged by it: a Puerto Rico–only code counts only outside
   * Puerto Rico and a national code only inside it, since a null on the covered side has another
   * cause (a table unpublished at the level, or filtered out of the geography). A row of a level
   * that carries no state — `us`, ZCTA, CBSA — counts for either kind. An "(or part)" level nests
   * under a state in some hierarchies, so its row's state is unknown rather than absent: a null
   * there has no side to judge, and counts for neither. `level` is the queried level in lowercase;
   * `group` names the table requested whole, if any.
   *
   * Reads the cached variables.json the data call already loaded, so it sends no request, and none
   * at all off ACS or when no row holds a bare null.
   */
  async describePuertoRicoCoverage(
    params: {
      dataset: string;
      year: number;
      level: string;
      rows: readonly CensusDataRow[];
      group?: string;
    },
    ctx: Context,
  ): Promise<string> {
    const { dataset, year, level, rows, group } = params;
    const [first] = rows;
    if (!isAcsDataset(dataset) || !first) return '';
    const bare = (row: CensusDataRow, code: string) => {
      const cell = row.variables[code];
      return cell?.estimate === null && !cell.suppressed && cell.value === undefined;
    };
    // Every row keys the same codes, in request order.
    const nulls = Object.keys(first.variables).filter((code) =>
      rows.some((row) => bare(row, code)),
    );
    if (nulls.length === 0) return '';
    const entry = await this.getEntry(dataset, year, ctx);
    const states = rows.map((row) => stateOfRow(level, row));
    const stateUnknown = level.endsWith('(or part)');
    const empty = nulls.filter((code) => {
      const variable = getVariable(entry, code);
      const table = variable && tableOf(variable);
      const puertoRicoOnly = table !== undefined && isPuertoRicoTable(table);
      return rows.some((row, i) => {
        const state = states[i];
        const uncovered = state === undefined ? !stateUnknown : (state === '72') !== puertoRicoOnly;
        return bare(row, code) && uncovered;
      });
    });
    return describePuertoRicoTables(empty, {
      tables: tablesOf(entry),
      entry,
      dataset,
      year,
      group,
    });
  }

  /**
   * Find the sibling dataset that publishes each code `dataset` lacks, for a recovery hint.
   * Returns each confirmed code mapped to the sibling that holds it; a code with no confirmed
   * sibling is left out.
   *
   * The code's table prefix picks the candidates (`SIBLING_CANDIDATES`), and each candidate is
   * asked for the code on its own: `variables/<code>.json` for a variable, `groups/<id>.json` for a
   * table ID, where a 200 holds it and a 404 does not. One chain runs per table — the first code of
   * each — for at most the first five tables, all under one deadline. The probes are a hint, never
   * the answer: one that fails or runs out of time ends its chain and leaves that code out, and they
   * go outside `withRetry`, so a probe expected to 404 spends no retry budget. A caller's
   * cancellation is rethrown, never answered with a partial result.
   */
  async findSiblingDatasets(
    codes: readonly string[],
    dataset: string,
    year: number,
    ctx: Context,
    kind: 'variables' | 'groups' = 'variables',
  ): Promise<Map<string, string>> {
    if (isFileDataset(dataset)) return new Map();
    const chains = new Map<string, { code: string; candidates: string[] }>();
    for (const code of codes) {
      const table = kind === 'groups' ? code : tableOfCode(code);
      if (chains.has(table)) continue;
      const candidates = siblingCandidates(code, dataset, year);
      if (candidates.length > 0) chains.set(table, { code, candidates });
      if (chains.size === SIBLING_LOOKUP_TABLE_LIMIT) break;
    }
    if (chains.size === 0) return new Map();

    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new Error('Sibling dataset lookup ran out of time.')),
      Math.min(SIBLING_LOOKUP_DEADLINE_MS, censusRemainingMs(ctx, { dataset, year })),
    );
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline.signal]) : deadline.signal;
    try {
      const found = await Promise.all(
        [...chains.values()].map(async ({ code, candidates }) => {
          for (const candidate of candidates) {
            const outcome = await this.probeSibling(
              candidate,
              year,
              kind,
              publishedSpelling(code),
              signal,
              ctx,
            );
            if (outcome === 'holds') return [[code, candidate] as const];
            if (outcome === 'failed') return [];
          }
          return [];
        }),
      );
      censusRemainingMs(ctx, { dataset, year });
      return new Map(found.flat());
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Get metadata for specific variable codes, in the order given, with each one's table universe.
   * Report missing codes alongside the found variables, naming a sibling only on confirmation.
   * Text holding a character no column holds is missing with no sibling lookup sent for it.
   * A wholly unknown batch, or any miss with partial lookup disabled, fails before enrichment.
   *
   * A code variables.json lists only inside an entry's `attributes` is resolved from the
   * per-variable endpoint, which publishes its label and the column it belongs to. A code in any
   * case resolves to the dataset's own spelling.
   *
   * When groups.json fails (`getUniverses`), each variable that belongs to a single table comes
   * back without `universe` and marked `universeUnavailable`, rather than failing the lookup.
   */
  async getVariablesByCode(
    requested: string[],
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<{ variables: CensusVariable[]; notFound: { code: string; dataset?: string }[] }> {
    const entry = await this.getEntry(dataset, year, ctx);
    const codes = requested.map((code) => spellingIn(entry, code));
    const missing: string[] = [];
    const requestedAttributes = new Set<string>();
    for (const code of codes) {
      if (hasVariable(entry, code)) continue;
      if (!hasAttributeName(entry, code)) missing.push(code);
      else requestedAttributes.add(code);
    }

    let notFound: { code: string; dataset?: string }[] = [];
    if (missing.length > 0) {
      const holders = await this.findSiblingDatasets(missing, dataset, year, ctx);
      if (codes.length === missing.length || !getDiscoveryConfig().partialVariableLookup) {
        throw missingVariablesError(missing, holders, dataset, year);
      }
      notFound = missing.map((code) => {
        const sibling = holders.get(code);
        return sibling ? { code, dataset: sibling } : { code };
      });
    }

    const unresolved = [...requestedAttributes].filter((code) => !entry.attributes.has(code));
    for (let i = 0; i < unresolved.length; i += ATTRIBUTE_FETCH_CONCURRENCY) {
      await Promise.all(
        unresolved.slice(i, i + ATTRIBUTE_FETCH_CONCURRENCY).map(async (code) => {
          entry.attributes.set(code, await this.fetchAttribute(code, dataset, year, ctx));
        }),
      );
    }

    const resolved = codes.flatMap((code) => {
      const variable = getVariable(entry, code) ?? entry.attributes.get(code);
      return variable ? [variable] : [];
    });

    const universes = resolved.some((v) => tableOf(v))
      ? await this.getUniverses(entry, dataset, year, ctx)
      : new Map<string, string>();

    const variables = resolved.map<CensusVariable>((variable) => {
      const table = tableOf(variable);
      if (!table) return variable;
      if (!universes) return { ...variable, universeUnavailable: true };
      const universe = universes.get(table);
      return universe ? { ...variable, universe } : variable;
    });
    return { variables, notFound };
  }

  /**
   * Check a caller's predicate map against the dataset's own variables.json.
   *
   * Census datasets mark some variables `required`, but the API does not enforce them: a query
   * that omits one succeeds and silently returns the aggregate across that whole dimension. A
   * `cbp` establishment count without `NAICS2017` is every industry, not the one that was asked
   * for. Reporting the unset dimensions is the only way a caller can tell those apart. Every
   * declared dimension, set or not, comes back too: whether there is any decides how rows nothing
   * separates can be pinned (`describeRecordRows`, `describeAmbiguousRows`).
   */
  async checkPredicates(
    params: { dataset: string; year: number; supplied: string[] },
    ctx: Context,
  ): Promise<PredicateCheck> {
    if (isIndicatorDataset(params.dataset))
      checkIndicatorPredicates(params.dataset, params.supplied);
    else if (isFileDataset(params.dataset) && params.supplied.length > 0)
      throw validationError(`${params.dataset} does not support predicates.`, {
        reason: 'predicate_not_supported',
        unknownPredicates: params.supplied,
        recovery: { hint: 'Omit predicates and select the published columns in variables.' },
      });
    const entry = await this.getEntry(params.dataset, params.year, ctx);
    const supplied = new Set(params.supplied);

    const filterDimensions: string[] = [];
    const unset: UnsetPredicate[] = [];
    for (const [code, stored] of entry.variables) {
      if ((stored.flags & VAR_FLAG_REQUIRED) === 0) continue;
      const variable = hydrateVariable(entry, code, stored);
      if (!isFilterDimension(variable)) continue;
      filterDimensions.push(code);
      const fixed = isWorkforceDataset(params.dataset) && !DEFAULT_DIMENSIONS.includes(code);
      if (!supplied.has(code) && !fixed) {
        unset.push({
          code,
          label: variable.label,
          ...(variable.labelAttribute && { labelAttribute: variable.labelAttribute }),
        });
      }
    }
    filterDimensions.sort((a, b) => a.localeCompare(b));
    unset.sort((a, b) => a.code.localeCompare(b.code));

    return {
      filterDimensions,
      unset,
      unknown: params.supplied.filter((code) => !hasVariable(entry, code)),
    };
  }

  /**
   * Look up each code on its own, leaving out the ones the dataset's `variables.json` has no entry
   * for rather than failing the rest. The data API accepts columns that file lists only inside an
   * entry's `attributes` (`B19013_001EA`, `EMP_F`), so a miss here says nothing about whether a
   * query will succeed — it only means there is no label to show.
   */
  async lookupVariables(
    codes: readonly string[],
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<Map<string, CensusVariable>> {
    const entry = await this.getEntry(dataset, year, ctx);
    const found = new Map<string, CensusVariable>();
    for (const code of codes) {
      const variable = getVariable(entry, code);
      if (variable) found.set(code, variable);
    }
    return found;
  }

  /**
   * Look up one variable in any case, returning undefined rather than throwing when it is not
   * defined. Its `code` is the dataset's own spelling.
   */
  async findVariable(
    code: string,
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<CensusVariable | undefined> {
    const entry = await this.getEntry(dataset, year, ctx);
    return getVariable(entry, spellingIn(entry, code));
  }

  /**
   * The vintage's industry column: `NAICS` where its variables.json publishes that name, else the
   * one code there naming a NAICS revision (`NAICS2017`). The Census renames the column at each
   * revision, so the dictionary is the authority rather than a list of datasets and years. Whether
   * it is marked required says nothing: `nonemp` 2002 leaves `NAICS2002` unmarked. Undefined when
   * the dictionary names none, or several revisions and no way to choose. The Quarterly Workforce
   * Indicators hold NAICS codes in `industry`, so that is theirs.
   */
  async findIndustryColumn(
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<string | undefined> {
    if (isWorkforceDataset(dataset)) return 'industry';
    const entry = await this.getEntry(dataset, year, ctx);
    const columns = [...entry.variables.keys()].filter((code) => NAICS_DIMENSION.test(code));
    if (columns.includes('NAICS')) return 'NAICS';
    return columns.length === 1 ? columns[0] : undefined;
  }

  /**
   * How `numerator` sits under `denominator` (`ShareRelation`), judged from the label paths
   * variables.json gives the lines of the denominator's table. A code the dataset does not list
   * nests nothing. Reads the cached variables.json, so it sends no request once the comparison has
   * loaded it.
   */
  async relateShareParts(
    numerator: string,
    denominator: string,
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<ShareRelation> {
    const entry = await this.getEntry(dataset, year, ctx);
    const total = getVariable(entry, denominator);
    const table = total?.group;
    if (!total || !table || !isAcsDataset(dataset) || !DETAILED_TABLE.test(table)) {
      return { nested: false, notComputed: [] };
    }
    const totalPath = labelPath(total.label);
    const lineUnder = (variable: CensusVariable | undefined): variable is CensusVariable =>
      variable?.group === table && isUnder(labelPath(variable.label), totalPath);
    const part = getVariable(entry, numerator);
    const isNotComputedUnder = (label: string) => {
      const path = labelPath(label);
      return isUnder(path, totalPath) && path.at(-1)?.toLowerCase() === 'not computed';
    };
    const notComputed: string[] = [];
    for (const code of tablesOf(entry).get(table.toUpperCase())?.members ?? []) {
      const stored = entry.variables.get(code);
      if (!stored || groupOf(entry, stored) !== table) continue;
      if (isNotComputedUnder(stored.label)) notComputed.push(code);
      if (
        (stored.flags & VAR_FLAG_SYNTH_MOE) !== 0 &&
        isNotComputedUnder(marginOfErrorLabel(stored.label))
      ) {
        notComputed.push(`${code.slice(0, -1)}M`);
      }
    }
    notComputed.sort();
    return {
      nested: part?.group === table && (numerator === denominator || lineUnder(part)),
      notComputed,
    };
  }

  /** The dataset's filter dimensions — every variable it marks required that changes the answer. */
  async getFilterDimensions(
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<CensusVariable[]> {
    const entry = await this.getEntry(dataset, year, ctx);
    const dimensions: CensusVariable[] = [];
    for (const [code, stored] of entry.variables) {
      if ((stored.flags & VAR_FLAG_REQUIRED) === 0) continue;
      if (isWorkforceDataset(dataset) && !CATEGORY_DIMENSIONS.includes(code)) continue;
      const variable = hydrateVariable(entry, code, stored);
      if (isFilterDimension(variable)) dimensions.push(variable);
    }
    return dimensions.sort((a, b) => a.code.localeCompare(b.code));
  }

  /**
   * Columns a geography's rows vary over that the dataset does not mark required — the reason
   * one geography can come back on more than one row. See `RecordDimension` for how they are
   * recognized and why the shape is read off variables.json instead of a per-dataset list.
   */
  async getRecordDimensions(
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<RecordDimension[]> {
    const entry = await this.getEntry(dataset, year, ctx);
    const dimensions: RecordDimension[] = [];
    // Every workforce row echoes its year and quarter in `time`, so neither is requested.
    const echoed = isWorkforceDataset(dataset) ? TIME_COLUMNS : new Set<string>();
    for (const [code, stored] of entry.variables) {
      if (stored.labelAttribute === undefined || echoed.has(code)) continue;
      const variable = hydrateVariable(entry, code, stored);
      if (isRecordDimension(variable)) {
        dimensions.push({
          code: variable.code,
          label: variable.label,
          labelAttribute: variable.labelAttribute,
        });
      }
    }
    return dimensions.sort((a, b) => a.code.localeCompare(b.code));
  }

  /**
   * Pick the measure variables to probe with when checking which of a dimension's codes the
   * dataset actually publishes rows for; the published set is the union of what each one returns.
   *
   * A wildcard group-by answers from the dataset's published value map when every requested
   * column can be served from metadata, and only reads the data file when a measure is among
   * them — so which measure is requested decides the answer. Coverage is per table. On
   * `dec/ddhca` the total-population table publishes 2,996 population groups and every
   * sex-by-age table a subset of them, so one measure from the coarsest table, which cell count
   * identifies, gives the widest set.
   *
   * The sex-by-age tables do not nest among themselves, though — each publishes groups the others
   * do not (see `POPGROUP_TABLE_FAMILIES`) — and on `dec/ddhcb` every table belongs to such a
   * family, so no single table holds every group. When the coarsest table is one of them, the
   * check probes one measure per table of the dataset's smallest family instead: each family
   * splits the same groups, so the one with the fewest tables is the cheapest complete union, at
   * one request per table per cache refresh.
   *
   * Some dictionaries file every column under `group: "N/A"` — `pep/charv` 2025, and `nonemp` 1997
   * through 2007 — so no table holds a measure to read coverage from. There the probe is the first
   * int column filed under no table (`POP`, `NESTAB`), which reads the same data file. A dataset
   * with a measure in any table never falls back to one, and one with no int column at all gets no
   * probe, which leaves the value map unchecked rather than checked against a guess.
   */
  async findPublicationProbes(dataset: string, year: number, ctx: Context): Promise<string[]> {
    const entry = await this.getEntry(dataset, year, ctx);
    const tables = new Map<string, string[]>();
    const untabled: string[] = [];
    for (const [code, stored] of entry.variables) {
      if ((stored.flags & VAR_FLAG_REQUIRED) !== 0 || (stored.flags & VAR_FLAG_PT_INT) === 0)
        continue;
      const group = groupOf(entry, stored);
      if (!group || group === 'N/A') {
        untabled.push(code);
        continue;
      }
      const members = tables.get(group) ?? [];
      members.push(code);
      tables.set(group, members);
    }
    const firstMeasureOf = (table: string) => tables.get(table)?.sort().slice(0, 1) ?? [];
    const [coarsest] = [...tables.keys()].sort(
      (a, b) => (tables.get(a)?.length ?? 0) - (tables.get(b)?.length ?? 0) || a.localeCompare(b),
    );
    if (coarsest === undefined) return untabled.sort().slice(0, 1);

    const families = POPGROUP_TABLE_FAMILIES[dataset] ?? [];
    if (!families.some((family) => family.includes(coarsest))) return firstMeasureOf(coarsest);
    const [smallest] = [...families].sort((a, b) => a.length - b.length);
    return (smallest ?? []).flatMap(firstMeasureOf);
  }

  /**
   * Validate that a dataset serves the requested vintage, before a query spends a round trip on
   * a path the Census API answers with a 404 and an HTML error page, or on a vintage it publishes
   * that no query here can read. Every lookup through the variable cache runs it first; the data
   * tools also run it ahead of their geography check, and census_list_geographies ahead of the
   * geography.json it reads without the variable cache, so every dataset+year tool refuses the
   * same years.
   */
  validateYear(dataset: string, year: number): void {
    const years = DATASET_AVAILABLE_YEARS[dataset];
    if (years && !years.includes(year)) throw yearNotAvailable(dataset, year, years);
  }

  /** Validate that a dataset code is known. */
  validateDataset(dataset: string): void {
    if (!KNOWN_DATASETS.has(dataset)) {
      throw notFound(`Unknown dataset: "${dataset}".`, {
        reason: 'dataset_not_found',
        dataset,
        recovery: DATASET_RECOVERY,
      });
    }
  }

  /**
   * GET one Census metadata document and parse it, retrying transient failures. `mapError`
   * translates a failed fetch (unchanged by default); an HTML page or unparseable body is
   * `variables_unavailable`. `deadlineMs` bounds every attempt and backoff together, for a
   * document the lookup can answer without.
   */
  private fetchMetadata(
    url: string,
    what: string,
    scope: { dataset: string; year: number },
    ctx: Context,
    {
      mapError = (error) => error,
      deadlineMs,
    }: { mapError?: (error: unknown) => unknown; deadlineMs?: number } = {},
  ): Promise<unknown> {
    return withCensusRetry(
      async ({ signal, remainingMs }) => {
        let response: Response;
        try {
          const timeoutMs = Math.min(30_000, remainingMs);
          response = await fetchWithTimeout(url, timeoutMs, ctx as unknown as RequestContext, {
            signal,
            // A 404 is an answer here, not a fault — a dropped vintage, or a dataset that
            // publishes no groups.json — so it is logged at debug and handled by the caller.
            expectedStatuses: [404],
          });
        } catch (error) {
          throw mapError(error);
        }
        const text = await readCensusText(response, ctx);

        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            `Census ${what} returned HTML for ${scope.dataset} (${scope.year}).`,
            { reason: 'variables_unavailable' },
          );
        }

        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw serviceUnavailable(
            `Census ${what} could not be parsed for ${scope.dataset} (${scope.year}).`,
            { reason: 'variables_unavailable' },
          );
        }
      },
      {
        operation: 'VariableCacheService.getVariables',
        context: ctx as unknown as RequestContext,
        baseDelayMs: 2000,
        signal: ctx.signal,
        ...(deadlineMs !== undefined && { deadlineMs }),
      },
      ctx,
      { ...scope, reason: 'variables_unavailable' },
    );
  }

  /**
   * The attribute record a failed per-variable fetch leaves the lookup without. `data.retryable`
   * is the retry loop's own verdict on the failure it stopped at (`defaultIsTransient`), written
   * explicitly because every contract declares `variables_unavailable` retryable and fills any
   * failure that carries no verdict. A refusal names the step that works; an outage leaves the
   * contract's retry step to fill the hint.
   */
  private metadataUnavailable(
    what: string,
    scope: { dataset: string; year: number },
    cause: unknown,
  ): McpError {
    const status =
      cause instanceof McpError ? (cause.data?.status as number | undefined) : undefined;
    const retryable = defaultIsTransient(cause);
    return serviceUnavailable(
      `Census ${what} could not be fetched for ${scope.dataset} (${scope.year})${status ? `: HTTP ${status}` : ''}.`,
      {
        reason: 'variables_unavailable',
        retryable,
        dataset: scope.dataset,
        year: scope.year,
        ...(status !== undefined && { status }),
        ...(!retryable && {
          recovery: {
            hint: "The Census API refused this column's metadata record rather than failing transiently, so retrying returns the same answer. Look up any other codes without it.",
          },
        }),
      },
      { cause },
    );
  }

  /**
   * Ask one sibling dataset whether it publishes `code`, in a single request. A 404 is the
   * expected "no", logged at debug; anything else that fails is `failed`, unless the caller has
   * gone, which is rethrown.
   */
  private async probeSibling(
    sibling: string,
    year: number,
    kind: 'variables' | 'groups',
    code: string,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<'holds' | 'absent' | 'failed'> {
    const url = `${censusDatasetUrl(sibling, year)}/${kind}/${encodeURIComponent(code)}.json`;
    try {
      // Past the shared deadline, so that deadline — not a per-probe timeout — ends a slow probe.
      const response = await fetchWithTimeout(
        url,
        SIBLING_LOOKUP_DEADLINE_MS * 2,
        ctx as unknown as RequestContext,
        { signal, expectedStatuses: [404] },
      );
      await response.body?.cancel();
      return 'holds';
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      return error instanceof McpError && error.data?.status === 404 ? 'absent' : 'failed';
    }
  }

  /**
   * Resolve one attribute column from the per-variable endpoint. Any failure is
   * `variables_unavailable`: the code was found in the dataset's own attributes index, so a miss
   * here is the endpoint failing rather than the code not existing. A caller's cancellation is
   * rethrown as it arrived.
   *
   * `attribute type` is the one published value normalized here, to upper-snake case: vintages
   * spell the same kind `Annotation` and `ANNOTATION`, `Margin of Error` and `MARGIN_OF_ERROR`.
   */
  private async fetchAttribute(
    code: string,
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<CensusVariable> {
    const url = `${censusDatasetUrl(dataset, year)}/variables/${encodeURIComponent(code)}.json`;
    const what = `variable metadata for ${code}`;
    let raw: RawVariableRecord;
    try {
      raw = (await this.fetchMetadata(url, what, { dataset, year }, ctx)) as RawVariableRecord;
    } catch (error) {
      if (ctx.signal?.aborted || isCensusCallDeadline(error)) throw error;
      throw this.metadataUnavailable(what, { dataset, year }, error);
    }

    const variable: CensusVariable = {
      code,
      label: raw.label ?? '',
      predicateType: raw.predicateType ?? 'string',
    };
    if (raw.concept && !isSharedAcrossTables(raw.group)) variable.concept = raw.concept;
    if (raw.group) variable.group = raw.group;
    if (raw['attribute of']) variable.attributeOf = raw['attribute of'];
    const attributeType = raw['attribute type']?.trim().toUpperCase().replace(/\s+/g, '_');
    if (attributeType) variable.attributeType = attributeType;
    return variable;
  }

  /**
   * Universe per table, from groups.json, cached on the entry so it expires with variables.json.
   * A dataset that publishes no groups.json (a 404) has no universes. Any other failure — once
   * retries are spent or `UNIVERSE_DEADLINE_MS` has passed, or a body with no `groups` list —
   * returns `undefined` and caches nothing, so the next lookup asks again; the variables are still
   * answered from variables.json. A caller's cancellation is rethrown, never turned into a lookup
   * without universes.
   */
  private async getUniverses(
    entry: CacheEntry,
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<Map<string, string> | undefined> {
    if (entry.universes) return entry.universes;

    const universes = new Map<string, string>();
    let raw: RawGroupsJson | undefined;
    try {
      raw = (await this.fetchMetadata(
        `${censusDatasetUrl(dataset, year)}/groups.json`,
        'groups.json',
        { dataset, year },
        ctx,
        { deadlineMs: UNIVERSE_DEADLINE_MS },
      )) as RawGroupsJson;
      // Every dataset answers with a `groups` array, empty where it publishes no tables.
      if (!Array.isArray(raw?.groups)) {
        throw serviceUnavailable(
          `Census groups.json for ${dataset} (${year}) carried no groups list.`,
          { reason: 'variables_unavailable' },
        );
      }
    } catch (error) {
      // Checked on the signal: an abort during the retry backoff rethrows its raw reason.
      if (ctx.signal?.aborted || isCensusCallDeadline(error)) throw error;
      if (!(error instanceof McpError && error.data?.status === 404)) {
        ctx.log.warning('groups.json could not be fetched; returning variables without universe', {
          dataset,
          year,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }

    for (const group of raw?.groups ?? []) {
      // The Census spells the key with a trailing space; the unpadded spelling is read too.
      const universe = (group['universe '] ?? group.universe)?.trim();
      if (group.name && universe) universes.set(group.name, universe);
    }

    entry.universes = universes;
    return universes;
  }

  /** Serve an immutable local file-dataset descriptor outside the downloaded-dictionary LRU. */
  private getFileEntry(dataset: YearlyDataset, year: number): CacheEntry {
    const localKey = dataset === 'bps' ? 'bps' : `${dataset}:${year}`;
    const existing = this.localEntries.get(localKey);
    if (existing) return existing;
    const entry = buildLocalEntry(fileVariables(dataset, year));
    this.localEntries.set(localKey, entry);
    return entry;
  }

  /** The dictionary an indicator file carries, the same for every year of it. */
  private getIndicatorEntry(file: IndicatorFile): CacheEntry {
    const existing = this.indicatorEntries.get(file);
    if (existing) return existing;
    const entry = buildLocalEntry([PERIOD_VARIABLE, ...file.variables]);
    this.indicatorEntries.set(file, entry);
    return entry;
  }

  /** Get or fetch the cache entry for a dataset+year. Cached in-memory with TTL. */
  private async getEntry(dataset: string, year: number, ctx: Context): Promise<CacheEntry> {
    this.validateDataset(dataset);
    this.validateYear(dataset, year);

    if (isFileDataset(dataset))
      return isIndicatorDataset(dataset)
        ? this.getIndicatorEntry(await loadIndicatorFile(dataset, ctx))
        : this.getFileEntry(dataset, year);

    const cacheKey = censusDatasetUrl(dataset, year);
    const existing = this.cache.get(cacheKey);

    if (existing) {
      ctx.log.debug('Variable cache hit', { dataset, year });
      return existing;
    }

    ctx.log.info('Fetching variables.json', { dataset, year });
    const raw = (await this.fetchMetadata(
      `${cacheKey}/variables.json`,
      'variables.json',
      { dataset, year },
      ctx,
      {
        mapError: (error) =>
          censusHttpError(error, {
            dataset,
            year,
            availableYears: DATASET_AVAILABLE_YEARS[dataset],
          }),
      },
    )) as RawVariablesJson;

    const variables = new Map<string, StoredVariable>();
    const concepts: string[] = [];
    const conceptIds = new Map<string, number>();
    const groups: string[] = [];
    const groupIds = new Map<string, number>();
    const attributeNames = new Set<string>();
    const attributeLists = new Map<string, string[]>();
    const spellings = new Map<string, string>();
    const rawVars = raw.variables ?? {};
    // The E/M suffix convention is an ACS table convention, not a Census-wide one — inferring
    // it elsewhere, or on the ACS comparison profiles, invents codes the dataset does not have.
    const inferMargins = publishesMarginsOfError(dataset);
    const workforce = isWorkforceDataset(dataset);
    const decennial = dataset.startsWith('dec/');

    for (const [code, entry] of Object.entries(rawVars)) {
      if (code === 'for' || code === 'in' || code === 'ucgid' || code === 'time') continue;

      const predicateType = entry.predicateType ?? 'string';
      const ptFlags = predicateTypeFlags(predicateType);
      let flags = ptFlags;
      if (entry.required != null) flags |= VAR_FLAG_REQUIRED;
      // From the raw entry: `predicateType` above reads a missing type as `string`.
      if (isCodeColumn(code, entry, dataset)) flags |= VAR_FLAG_CODE_COLUMN;

      // `attributes` is a comma-separated list mixing flag columns with the label column
      // (e.g. "NAICS2017_F,NAICS2017_LABEL,NAICS2017_F"). Standard uppercase ACS patterns
      // (`[EA]`, `[EA, M, MA]`, `[M, MA, EA]`) pack into `flags` instead of duplicating ~110k strings.
      const attributes =
        entry.attributes
          ?.split(',')
          .map((name) => name.trim())
          .filter(Boolean) ?? [];
      if (attributes.length > 0) {
        const stdAttrFlag = standardAttributeFlag(code, attributes);
        if (stdAttrFlag !== 0) {
          flags |= stdAttrFlag;
        } else {
          for (const name of attributes) attributeNames.add(name);
          attributeLists.set(code, attributes);
        }
      }

      // `_TTL` labels a filter dimension on some vintages (`acs/acs1/spp` 2012–2017 `POPGROUP_TTL`).
      // It is read only on a required dimension, since a labelled column that is not required is
      // taken as a record dimension, and requesting one changes which rows a query returns.
      let labelAttribute = attributes.find(
        (name) =>
          name === `${code}_LABEL` ||
          name === `${code}_DESC` ||
          ((flags & VAR_FLAG_REQUIRED) !== 0 && name === `${code}_TTL`),
      );

      // YEAR labels itself. SAHIE publishes each category label as a standalone column.
      if (isEstimateSeries(dataset) && code === 'YEAR') labelAttribute = code;
      if (workforce && TIME_COLUMNS.has(code)) labelAttribute = code;
      if (dataset === 'timeseries/healthins/sahie' && code.endsWith('CAT')) {
        const description = `${code.slice(0, -3)}_DESC`;
        if (Object.hasOwn(rawVars, description)) labelAttribute = description;
      }

      // On decennial profiles, a median's C column holds the figure and its P column is inapplicable.
      const canHaveInterval = decennial
        ? !code.endsWith('P')
        : isAcsDataset(dataset) && code.endsWith('E');
      if (canHaveInterval && attributes.includes(`${code}A`)) {
        flags |= VAR_FLAG_HAS_ANNOTATION;
      }

      /**
       * Only nonemp 2002 returns all industries when NAICS is omitted. Its title is a
       * standalone variable. Adding the same pair on neighboring vintages would expand
       * their single default row into every industry.
       */
      if (
        dataset === 'nonemp' &&
        year === 2002 &&
        code === 'NAICS2002' &&
        Object.hasOwn(rawVars, 'NAICS_TTL')
      ) {
        labelAttribute = 'NAICS_TTL';
      }

      // A measure's flag column is named in `attributes` on current vintages and published as a
      // variable of its own on the older `nonemp` ones (`NESTAB_F`). Numeric measures only: the
      // same suffix flags a dimension (`NAICS2017_F`) and footnotes a text column (`GEO_ID_F`),
      // neither of which withholds a value.
      const flagAttribute = `${code}_F`;
      if (
        (entry.predicateType === 'int' || entry.predicateType === 'float') &&
        (attributes.includes(flagAttribute) || Object.hasOwn(rawVars, flagAttribute))
      ) {
        flags |= VAR_FLAG_HAS_FLAG;
      }
      // The Quarterly Workforce Indicators publish the status as a variable of its own.
      const hasStatus = workforce && Object.hasOwn(rawVars, `s${code}`);
      if (hasStatus) flags |= VAR_FLAG_HAS_STATUS;

      // Infer E↔M sibling codes by suffix pattern: ACS variables.json omits M-suffix (MOE)
      // variables, but the data API serves one for each estimate that lists it in `attributes`.
      // The data-quality tables (B98, B99) list attributes without one, and the API rejects their
      // M codes. An estimate with no attribute list keeps the inference.
      // A geography column (`STATE`, `PLACE`, `LSAD_NAME`) sits beside the estimates with
      // `group: "N/A"`; it can end in E, but it is no estimate and has no margin.
      if (inferMargins && entry.group !== 'N/A') {
        if (code.endsWith('M')) {
          const estimateCode = `${code.slice(0, -1)}E`;
          if (rawVars[estimateCode]) flags |= VAR_FLAG_EXPLICIT_MOE;
        } else if (code.endsWith('E')) {
          const moeCode = `${code.slice(0, -1)}M`;
          if (
            attributes.length === 0 ||
            attributes.includes(moeCode) ||
            Object.hasOwn(rawVars, moeCode)
          ) {
            flags |= VAR_FLAG_HAS_MOE;
          }
        }
      }

      const stored: StoredVariable = { flags, label: entry.label ?? '' };
      if (ptFlags === 0) stored.predicateType = predicateType;
      if (entry.concept && !isSharedAcrossTables(entry.group)) {
        stored.conceptId = poolIndex(concepts, conceptIds, entry.concept);
      }
      if (entry.group) stored.groupId = poolIndex(groups, groupIds, entry.group);
      if (labelAttribute !== undefined) stored.labelAttribute = labelAttribute;
      if (entry.values?.item) stored.values = entry.values.item;

      variables.set(code, stored);
      const upper = code.toUpperCase();
      // Three pairs of workforce measures differ in case alone (`HirAs`, `HirAS`) and return the
      // same value. Either spelling reads as the one with a status column.
      if (upper !== code && (hasStatus || !spellings.has(upper))) spellings.set(upper, code);
    }

    // Mark estimates whose M sibling is absent from variables.json for on-demand synthesis.
    let synthesizedCount = 0;
    for (const [code, stored] of variables) {
      if ((stored.flags & VAR_FLAG_HAS_MOE) === 0) continue;
      const moeCode = `${code.slice(0, -1)}M`;
      if (!variables.has(moeCode)) {
        stored.flags |= VAR_FLAG_SYNTH_MOE;
        synthesizedCount++;
        const upper = moeCode.toUpperCase();
        if (upper !== moeCode) spellings.set(upper, moeCode);
      }
    }

    for (const name of attributeNames) {
      const upper = name.toUpperCase();
      if (upper !== name) spellings.set(upper, name);
    }

    const fresh: CacheEntry = {
      variables,
      concepts,
      groups,
      attributeLists,
      attributeNames,
      attributes: new Map(),
      conceptless: !concepts.some((concept) => concept.trim()),
      supportsUcgid: Object.hasOwn(rawVars, 'ucgid'),
      spellings,
    };
    this.cache.set(cacheKey, fresh);
    ctx.log.info('Variable cache populated', {
      dataset,
      year,
      variableCount: variables.size + synthesizedCount,
    });
    return fresh;
  }
}

// --- Init/accessor pattern ---

let _service: VariableCacheService | undefined;

export function initVariableCacheService(): void {
  _service = new VariableCacheService();
}

export function getVariableCacheService(): VariableCacheService {
  if (!_service) {
    throw new Error(
      'VariableCacheService not initialized — call initVariableCacheService() in setup()',
    );
  }
  return _service;
}
