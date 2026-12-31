/**
 * @fileoverview Rows of one year from an indicator file, what a caller must know to read them, and why
 * a request found none.
 * @module services/census-files/indicator-query
 */
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import {
  CENSUS_FLAGS,
  type CensusDataRow,
  type CensusVariableValue,
} from '@/services/census-api/types.js';
import type { FileSource } from './file-source.js';
import type { IndicatorFile, IndicatorGeography } from './indicator-file.js';
import { PERIOD_FORM } from './indicator-periods.js';
import { PERIOD } from './indicator-variables.js';
import { indicatorProgram, indicatorUrl } from './indicators.js';

export interface IndicatorQuery {
  /** `"*"`, one code, or several separated by commas. */
  geographyFips: string;
  /** Lowercase. */
  geographyLevel: string;
  /** The period codes to keep, those outside `year` included. Absent for every period. */
  periods?: readonly string[] | undefined;
  /** Codes in the file's spelling. */
  variables: readonly string[];
  year: number;
}

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });
const codesAre = (codes: readonly string[], singular: string, plural: string) =>
  `${LIST.format(codes)} ${codes.length === 1 ? singular : plural}`;

/** The one entry a response cites, the same for every year read from the file. */
export function indicatorSource(file: IndicatorFile): FileSource {
  return {
    url: indicatorUrl(file.dataset),
    publisher: 'U.S. Census Bureau',
    program: indicatorProgram(file.dataset),
    year: file.newest.year,
    updated: file.updated,
    last_period: file.newest.code,
  };
}

/**
 * What a text in place of a number means, whether or not the file wraps it in parentheses. `HV`
 * writes `(z)`, which its published tables footnote as "Less than 0.05".
 */
const SYMBOLS: ReadonlyMap<string, { meaning: string; withheld: boolean }> = new Map([
  // The business datasets' own meaning adds that the data are in higher level totals, which these files don't say.
  [
    'D',
    { meaning: 'Withheld to avoid disclosing data of individual establishments', withheld: true },
  ],
  ['S', { meaning: CENSUS_FLAGS.get('S')?.meaning ?? '', withheld: true }],
  ['NA', { meaning: 'Not available', withheld: true }],
  ['Z', { meaning: 'Rounds to zero', withheld: false }],
]);

/** Undefined where the file publishes no cell. A text with no known meaning comes back as text. */
function cellAt(
  file: IndicatorFile,
  code: string,
  geography: number,
  period: number,
): CensusVariableValue | undefined {
  const series = file.series.get(code)?.[geography];
  const state = series?.states[period];
  if (!series || !state) return;
  if (state === 1) return { estimate: series.values[period] as number, suppressed: false };
  const text = file.symbols[state - 2] as string;
  const known = SYMBOLS.get(text.replace(/^\((.*)\)$/, '$1').toUpperCase());
  if (!known) return { estimate: null, suppressed: false, value: text };
  const flag = { code: text, meaning: known.meaning };
  return known.withheld
    ? { estimate: null, suppressed: true, suppressionReason: known.meaning, flag }
    : { estimate: null, suppressed: false, flag };
}

/** Positions in `file.geographies` of a level's geographies, all or those `fips` names. */
function positionsAt(file: IndicatorFile, level: string, fips = '*'): number[] {
  const wanted = new Set(fips.split(',').map((code) => code.trim()));
  return file.geographies.flatMap((geography, position) =>
    geography.level === level && (wanted.has('*') || wanted.has(geography.fips)) ? [position] : [],
  );
}

/**
 * Refuse codes the file or the level lacks, naming the levels that publish the latter. One dictionary
 * covers every year, so the error names none and a call over several stops at the first.
 */
function checkCodes(file: IndicatorFile, level: string, codes: readonly string[]): void {
  const positions = positionsAt(file, level);
  const missing = codes.filter((code) => {
    const column = file.series.get(code);
    return !positions.some((position) => column?.[position]);
  });
  if (missing.length === 0) return;
  const elsewhere = Map.groupBy(
    missing.filter((code) => file.series.has(code)),
    (code) =>
      LIST.format(
        new Set(
          file.geographies.flatMap((geography, position) =>
            file.series.get(code)?.[position] ? [geography.level] : [],
          ),
        ),
      ),
  );
  const hints = [...elsewhere].map(
    ([levels, held]) => `${codesAre(held, 'is', 'are')} published only at ${levels}.`,
  );
  if (missing.some((code) => !file.series.has(code)))
    hints.push('Use census_search_variables with this dataset to find published column names.');
  throw notFound(`Unknown variables at ${level} in ${file.dataset}: ${missing.join(', ')}.`, {
    reason: 'variable_not_found',
    missingCodes: missing,
    dataset: file.dataset,
    recovery: { hint: hints.join(' ') },
  });
}

/** `at us`, or out of the few places a request named, those with figures for any of `codes`. */
function placesOf(
  file: IndicatorFile,
  level: string,
  positions: readonly number[],
  codes: readonly string[],
): string {
  if (positions.length === positionsAt(file, level).length) return `at ${level}`;
  const held = positions.filter((at) => codes.some((code) => file.series.get(code)?.[at]));
  return held.length > 5
    ? 'in the geographies requested'
    : `in ${LIST.format(held.map((at) => file.geographies[at]?.name ?? ''))}`;
}

/** The first through last period each code covers over `positions`, for the codes with any. */
function spansOver(file: IndicatorFile, codes: readonly string[], positions: readonly number[]) {
  const spans = new Map<string, { codes: string[]; first: number; last: number }>();
  for (const code of codes) {
    const held = positions.flatMap((position) => file.series.get(code)?.[position] ?? []);
    if (held.length === 0) continue;
    const first = Math.min(...held.map((series) => series.first));
    const last = Math.max(...held.map((series) => series.last));
    const span = spans.get(`${first} ${last}`);
    if (span) span.codes.push(code);
    else spans.set(`${first} ${last}`, { codes: [code], first, last });
  }
  return [...spans.values()];
}

const periodCode = (file: IndicatorFile, at: number) => file.periods[at]?.code ?? '';

/** Codes with no cell at some of `positions`, grouped by the places that lack them. */
function absentOver(file: IndicatorFile, codes: readonly string[], positions: readonly number[]) {
  const places = (code: string) =>
    LIST.format(
      positions.flatMap((position) =>
        file.series.get(code)?.[position] ? [] : [file.geographies[position]?.name ?? ''],
      ),
    );
  return [...Map.groupBy(codes, places)].filter(([names]) => names);
}

/** Where the newest data is, for a year the file holds nothing of yet. */
export function newestPeriodHint(file: IndicatorFile): string {
  return `The newest period is ${file.newest.code}. Use year ${file.newest.year}.`;
}

/** One sentence for each span the codes cover at the requested geographies, then for each absence. */
function describeCoverage(
  file: IndicatorFile,
  query: IndicatorQuery,
  codes: readonly string[],
  positions: readonly number[],
) {
  const spans = spansOver(file, codes, positions);
  return {
    spans,
    text: [
      ...spans.map(
        ({ codes: held, first, last }) =>
          `${codesAre(held, 'runs', 'run')} ${periodCode(file, first)} through ${periodCode(file, last)} ${placesOf(file, query.geographyLevel, positions, held)}.`,
      ),
      ...absentOver(file, codes, positions).map(
        ([names, held]) => `${codesAre(held, 'has', 'have')} no figures for ${names}.`,
      ),
    ].join(' '),
  };
}

/**
 * The next step when the requested geographies have no cell in the year or periods asked for. It
 * names no year of the request, so a call over many years gives it once.
 */
function gapHint(
  file: IndicatorFile,
  query: IndicatorQuery,
  codes: readonly string[],
  positions: readonly number[],
): string {
  const { spans, text } = describeCoverage(file, query, codes, positions);
  const reachesNewest = spans.some(({ last }) => periodCode(file, last) === file.newest.code);
  if (query.year > file.newest.year && (codes.length === 0 || reachesNewest))
    return newestPeriodHint(file);
  if (spans.length === 0) return text;
  return `${text} Use a ${query.periods ? PERIOD : 'year'} in ${spans.length > 1 ? 'those ranges' : 'that range'}.`;
}

/**
 * One row for each geography and period of the year with a published cell among the requested
 * columns, in GEOID then time order. Empty when `geographyFips` names no geography in the file.
 *
 * @throws {McpError} `variable_not_found` for a column the file or the level lacks, `no_data` when
 *   the geographies have no published cell in the periods asked for.
 */
export function queryIndicatorFile(file: IndicatorFile, query: IndicatorQuery): CensusDataRow[] {
  const { geographyLevel: level, variables, year } = query;
  const codes = variables.filter((code) => code !== PERIOD);
  checkCodes(file, level, codes);
  const positions = positionsAt(file, level, query.geographyFips);
  if (positions.length === 0) return [];

  const kept = query.periods && new Set(query.periods);
  const periods = file.periods.flatMap((period, at) =>
    period.year === year && (!kept || kept.has(period.code)) ? [{ ...period, at }] : [],
  );
  // PERIOD alone asks which periods there are, so any column's cell makes a row.
  const evidence = codes.length > 0 ? codes : [...file.series.keys()];
  const rows: CensusDataRow[] = [];
  for (const position of positions) {
    const geography = file.geographies[position] as IndicatorGeography;
    for (const { at, code: period, label } of periods) {
      if (!evidence.some((code) => file.series.get(code)?.[position]?.states[at])) continue;
      const cells: CensusDataRow['variables'] = Object.create(null);
      for (const code of variables)
        cells[code] =
          code === PERIOD
            ? { estimate: null, suppressed: false, value: period }
            : (cellAt(file, code, position, at) ?? { estimate: null, suppressed: false });
      rows.push({
        geographyName: geography.name,
        geographyGeoid: geography.fips,
        geographyFips: geography.fips,
        record: { [PERIOD]: { code: period, label } },
        variables: cells,
      });
    }
  }
  if (rows.length === 0)
    throw notFound(`No data returned for ${level} in ${file.dataset} (${year}).`, {
      reason: 'no_data',
      dataset: file.dataset,
      year,
      geographyLevel: level,
      recovery: { hint: gapHint(file, query, codes, positions) },
    });
  return rows;
}

/**
 * What a level takes, for a request that named something else: codes in `geography_fips`, or in the
 * `geographies` of a comparison, codes and full names.
 */
export function indicatorGeographyHint(
  file: IndicatorFile,
  level: string,
  input: 'geography_fips' | 'geographies' = 'geography_fips',
): string {
  const held = file.geographies.filter((geography) => geography.level === level);
  const isComparison = input === 'geographies';
  if (held.length > 10)
    return isComparison
      ? `Use the two-digit code or full name of one of the ${held.length} ${level} rows ${file.dataset} publishes, or omit geographies for all of them.`
      : `Use one of the ${held.length} two-digit ${level} codes ${file.dataset} publishes, or geography_fips "*" for all of them. census_resolve_geography returns the code for a name.`;
  const listed = LIST.format(held.map(({ fips, name }) => `"${fips}" (${name})`));
  return `${file.dataset} takes ${listed} at ${level}, ${isComparison ? 'by code or full name' : 'or "*"'}.`;
}

/**
 * Why some `listed` codes of `input` have no row in `rows`: geographies the requested columns or
 * periods leave out, and codes the level does not have.
 */
export function describeAbsentGeographies(
  file: IndicatorFile,
  query: IndicatorQuery,
  listed: readonly string[],
  rows: readonly CensusDataRow[],
  input: 'geography_fips' | 'geographies',
): string {
  const level = query.geographyLevel;
  const returned = new Set(rows.map((row) => row.geographyGeoid));
  const named = listed.map((code) =>
    file.geographies.findIndex((held) => held.level === level && held.fips === code.trim()),
  );
  const absent = named.filter((at) => at >= 0 && !returned.has(file.geographies[at]?.fips ?? ''));
  const codes = query.variables.filter((code) => code !== PERIOD);
  return [
    describeCoverage(file, query, codes, absent).text,
    named.includes(-1) && indicatorGeographyHint(file, level, input),
  ]
    .filter(Boolean)
    .join(' ');
}

/** Several annual rates share one sentence, with the period's own counts the level publishes. */
function annualRateNotice(file: IndicatorFile, query: IndicatorQuery, codes: readonly string[]) {
  const rates = codes.filter((code) => file.annualRates.has(code));
  if (rates.length === 0) return;
  const positions = positionsAt(file, query.geographyLevel);
  const counts = rates.flatMap((code) => {
    const count = file.annualRates.get(code);
    return count && positions.some((at) => file.series.get(count)?.[at]) ? [count] : [];
  });
  const own = `the ${file.frequency}'s own`;
  return [
    `${codesAre(rates, 'is an annual rate', 'are annual rates')}: the total a year would reach at that ${file.frequency}'s pace. Don't add ${file.frequency}s or read one as that ${file.frequency}'s count.`,
    ...(counts.length > 0
      ? [`${codesAre(counts, `is ${own} count`, `are ${own} counts`)}, not seasonally adjusted.`]
      : []),
  ].join(' ');
}

/** Positions of the geographies `rows` cover. */
function returnedPositions(
  file: IndicatorFile,
  query: IndicatorQuery,
  rows: readonly CensusDataRow[],
) {
  const returned = new Set(rows.map((row) => row.geographyGeoid));
  return positionsAt(file, query.geographyLevel).filter((position) =>
    returned.has(file.geographies[position]?.fips ?? ''),
  );
}

/**
 * Why a returned row reads null: a column that starts later, stops sooner, or skips the place. One
 * text for each cause, since the years of a call can share one and not the other.
 */
function unpublishedNotices(
  file: IndicatorFile,
  query: IndicatorQuery,
  codes: readonly string[],
  rows: readonly CensusDataRow[],
) {
  const positions = returnedPositions(file, query, rows);
  const absent = absentOver(file, codes, positions);
  const held = new Map(positions.map((at) => [file.geographies[at]?.fips, at]));
  const outside = codes.filter((code) =>
    rows.some((row) => {
      const cell = row.variables[code];
      const isBare =
        cell?.estimate === null && !cell.suppressed && !cell.flag && cell.value === undefined;
      return isBare && file.series.get(code)?.[held.get(row.geographyGeoid) ?? -1];
    }),
  );
  return [
    ...spansOver(file, outside, positions).map(
      ({ codes: spanned, first, last }) =>
        `${codesAre(spanned, 'is', 'are')} published for ${periodCode(file, first)} through ${periodCode(file, last)} ${placesOf(file, query.geographyLevel, positions, spanned)}. Rows outside that read null.`,
    ),
    ...absent.map(
      ([names, lacking]) =>
        `${codesAre(lacking, 'has', 'have')} no figures for ${names} and ${lacking.length === 1 ? 'reads' : 'read'} null there.`,
    ),
  ];
}

/** The listed periods no row came back for, though the file has them for other columns. */
function emptyPeriodsNotice(
  file: IndicatorFile,
  query: IndicatorQuery,
  codes: readonly string[],
  rows: readonly CensusDataRow[],
) {
  const returned = new Set(rows.map((row) => row.record?.[PERIOD]?.code));
  const empty = file.periods.flatMap(({ code, year }) =>
    year === query.year && query.periods?.includes(code) && !returned.has(code) ? [code] : [],
  );
  if (empty.length === 0) return;
  const { text } = describeCoverage(file, query, codes, returnedPositions(file, query, rows));
  return `No row for ${PERIOD} ${LIST.format(empty)}. ${text}`;
}

/**
 * What a caller must know to read `rows`, one text each. None names a year, so a call over many
 * years, which merges equal texts, gives each once.
 */
export function describeIndicatorRows(
  file: IndicatorFile,
  query: IndicatorQuery,
  rows: readonly CensusDataRow[],
): string[] {
  const codes = query.variables.filter((code) => code !== PERIOD);
  const isSeries = new Set(rows.map((row) => row.geographyGeoid)).size < rows.length;
  return [
    query.periods || !isSeries
      ? undefined
      : `Each row is one ${file.frequency}, named in record.${PERIOD}. Set predicates {"${PERIOD}": "${PERIOD_FORM[file.frequency]}"} to keep one.`,
    annualRateNotice(file, query, codes),
    ...unpublishedNotices(file, query, codes, rows),
    emptyPeriodsNotice(file, query, codes, rows),
  ].filter((text) => text !== undefined);
}
