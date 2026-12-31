/**
 * @fileoverview The one CSV layout every economic indicator program publishes, read into typed arrays
 * of one cell per column, geography and period. A file with anything out of place is refused whole.
 * @module services/census-files/indicator-file
 */
import { CsvError, parse } from 'csv-parse/sync';
import { US_STATES } from '@/services/geography/us-states.js';
import type { CensusVariable } from '@/services/variable-cache/types.js';
import { changedLayout } from './file-row.js';
import {
  type IndicatorFrequency,
  type IndicatorPeriod,
  monthNumber,
  readPeriod,
} from './indicator-periods.js';
import { decimalAt, type IndicatorRow, scanIndicatorRows } from './indicator-rows.js';
import { type IndicatorTerm, indicatorVariable } from './indicator-variables.js';
import type { IndicatorDataset, IndicatorLevel } from './indicators.js';

export interface IndicatorGeography {
  /** Code at the level, which is also the GEOID: no level sits within another. */
  fips: string;
  level: IndicatorLevel;
  name: string;
}

/** One column at one geography, a cell for each of the file's periods. */
interface IndicatorSeries {
  /** Positions in `periods` of the first and last published cells. */
  first: number;
  last: number;
  /** 0 for no published cell, 1 for a number in `values`, else a text at `symbols[state - 2]`. */
  states: Uint8Array;
  values: Float64Array;
}

/** By position in `geographies`. */
type Column = (IndicatorSeries | undefined)[];

/** A parsed file, shared by every caller of the cache that holds it. */
export interface IndicatorFile {
  /** Columns that are annual rates, each with the column of the period's own count, when published. */
  annualRates: ReadonlyMap<string, string | undefined>;
  dataset: IndicatorDataset;
  frequency: IndicatorFrequency;
  /** In GEOID order within each level. */
  geographies: readonly IndicatorGeography[];
  /** The newest period with a published cell. The file lists later ones, to the end of its year. */
  newest: IndicatorPeriod;
  /** The first period with a published cell, which can follow the first one listed. */
  oldest: IndicatorPeriod;
  /** In time order. */
  periods: readonly IndicatorPeriod[];
  /** By column code. Only columns with a published cell. */
  series: ReadonlyMap<string, Readonly<Column>>;
  /** Distinct texts published in place of a number. */
  symbols: readonly string[];
  /** Geographies in the file that this server has no code for, left out of `geographies`. */
  unnamed: readonly string[];
  /** The day the Census Bureau last updated the data, `YYYY-MM-DD`. */
  updated: string;
  variables: readonly CensusVariable[];
}

/** In file order. Only `ERROR TYPES` can be missing: a program without sampling error has none. */
const SECTIONS = [
  'CATEGORIES',
  'DATA TYPES',
  'ERROR TYPES',
  'GEO LEVELS',
  'TIME PERIODS',
  'NOTES',
  'DATA UPDATED ON',
  'DATA',
] as const;
type Section = (typeof SECTIONS)[number];

/** Most cells a file can hold, at nine bytes each. The largest had 463,680 on 2026-12-31. */
const MAX_CELLS = 4_000_000;
/** Distinct texts a cell's state byte can point at. */
const MAX_SYMBOLS = 254;

const CODE = /^[A-Z0-9_]+$/;
const NUMBER = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const ANNUAL_RATE = 'Annual Rate for ';

/**
 * The bytes under each title. A title is alone on its line and is looked for after the one before:
 * `NOTES` is free text, which rules out splitting on blank lines.
 */
function readSections(bytes: Buffer): Map<Section, Buffer> {
  const found: { title: Section; at: number; body: number }[] = [];
  let from = 0;
  for (const title of SECTIONS) {
    const line = `${title}\r\n`;
    const leads = from === 0 && bytes.toString('latin1', 0, line.length) === line;
    const at = leads ? 0 : bytes.indexOf(`\n${line}`, from) + 1;
    if (at === 0 && !leads) {
      if (title === 'ERROR TYPES') continue;
      throw changedLayout();
    }
    found.push({ title, at, body: at + line.length });
    // Back over the line break, which the next title needs before it.
    from = at + line.length - 1;
  }
  return new Map(
    found.map(({ title, body }, i) => [title, bytes.subarray(body, found[i + 1]?.at)]),
  );
}

/** A metadata table by its index column. */
function readTable(section: Buffer | undefined, header: string): Map<number, string[]> {
  if (!section) throw changedLayout();
  let rows: string[][];
  try {
    // Rows end in CRLF, the blank lines after them in LF alone.
    rows = parse(section, {
      record_delimiter: ['\r\n', '\n'],
      skip_empty_lines: true,
      trim: true,
    });
  } catch (error) {
    if (error instanceof CsvError) throw changedLayout(error);
    throw error;
  }
  const [columns, ...body] = rows;
  if (columns?.join() !== header) throw changedLayout();
  const table = new Map<number, string[]>();
  for (const [index = '', ...cells] of body) {
    if (!/^\d{1,9}$/.test(index) || table.has(Number(index))) throw changedLayout();
    table.set(Number(index), cells);
  }
  return table;
}

function readTerms(section: Buffer | undefined, header: string): Map<number, IndicatorTerm> {
  return new Map(
    [...readTable(section, header)].map(([index, [code = '', description = '', unit]]) => {
      if (!CODE.test(code) || !description) throw changedLayout();
      return [index, { code, description, ...(unit !== undefined && { unit }) }];
    }),
  );
}

const REGIONS = ['Northeast', 'Midwest', 'South', 'West'];
const STATES = new Map(US_STATES.map(({ name, fips }) => [name, fips]));

/** Read from the name: the code `NE` is the Northeast in one file and Nebraska in another. */
function geographyNamed(name: string): IndicatorGeography | undefined {
  if (name === 'United States' || name === 'U.S. Total')
    return { level: 'us', fips: '1', name: 'United States' };
  const region = REGIONS.indexOf(name);
  if (region >= 0) return { level: 'region', fips: String(region + 1), name: `${name} Region` };
  const fips = STATES.get(name);
  return fips === undefined ? undefined : { level: 'state', fips, name };
}

/** The named geographies in GEOID order, and the position of each file index among them. */
function readGeographies(section: Buffer | undefined) {
  const named: { geography: IndicatorGeography; index: number }[] = [];
  const unnamed: string[] = [];
  const at = new Map<number, number>();
  for (const [index, [, name = '']] of readTable(section, 'geo_idx,geo_code,geo_desc')) {
    const geography = geographyNamed(name);
    if (geography) {
      named.push({ geography, index });
    } else {
      unnamed.push(name);
      at.set(index, -1);
    }
  }
  named.sort((a, b) => a.geography.fips.localeCompare(b.geography.fips));
  for (const [position, { index }] of named.entries()) at.set(index, position);
  const geographies = named.map(({ geography }) => geography);
  if (new Set(geographies.map(({ level, fips }) => `${level} ${fips}`)).size !== named.length)
    throw changedLayout();
  return { at, geographies, unnamed };
}

/** The periods in time order, and the position of each file index among them. */
function readPeriods(section: Buffer | undefined) {
  const read = [...readTable(section, 'per_idx,per_name')].map(([index, [name = '']]) => {
    const found = readPeriod(name);
    if (!found) throw changedLayout();
    return { index, ...found };
  });
  read.sort((a, b) => (a.period.code < b.period.code ? -1 : 1));
  const frequency = read[0]?.frequency;
  if (
    !frequency ||
    read.some(
      (entry, i) => entry.frequency !== frequency || entry.period.code === read[i - 1]?.period.code,
    )
  )
    throw changedLayout();
  return {
    at: new Map(read.map(({ index }, position) => [index, position])),
    frequency,
    periods: read.map(({ period }) => period),
  };
}

/** `Wednesday, 23-Dec-26 07:43:41 EST` as `2026-12-23`. */
function readUpdated(section: Buffer | undefined): string {
  const [, day = '', name = '', year] =
    /\b(\d{2})-([A-Za-z]{3})-(\d{2})\b/.exec(section?.toString('latin1') ?? '') ?? [];
  const month = monthNumber(name);
  if (!month || Number(day) < 1 || Number(day) > 31) throw changedLayout();
  return `20${year}-${String(month).padStart(2, '0')}-${day}`;
}

/** The columns a file's rows name, each added on its first row. */
class IndicatorColumns {
  readonly variables = new Map<string, CensusVariable>();
  readonly series = new Map<string, Column>();
  /** Each annual rate with the code the period's own count would have. */
  readonly rates = new Map<string, string | undefined>();
  private readonly byIndexes = new Map<string, Column>();
  private readonly dataset: IndicatorDataset;
  private readonly categories: ReadonlyMap<number, IndicatorTerm>;
  private readonly types: ReadonlyMap<number, IndicatorTerm>;
  private readonly errors: ReadonlyMap<number, IndicatorTerm> | undefined;

  constructor(dataset: IndicatorDataset, sections: ReadonlyMap<Section, Buffer>) {
    this.dataset = dataset;
    this.categories = readTerms(sections.get('CATEGORIES'), 'cat_idx,cat_code,cat_desc,cat_indent');
    this.types = readTerms(sections.get('DATA TYPES'), 'dt_idx,dt_code,dt_desc,dt_unit');
    this.errors = sections.has('ERROR TYPES')
      ? readTerms(sections.get('ERROR TYPES'), 'et_idx,err_code,err_desc,err_unit')
      : undefined;
  }

  of({ category, type, error, adjusted }: Readonly<IndicatorRow>): Column {
    const indexes = `${category} ${type} ${error} ${adjusted}`;
    const existing = this.byIndexes.get(indexes);
    if (existing) return existing;
    const isError = error !== 0;
    const topic = this.categories.get(category);
    const measure = isError ? this.errors?.get(error) : this.types.get(type);
    // An error row names no data type.
    if (!topic || !measure || (isError && type !== 0) || (adjusted !== 0 && adjusted !== 1))
      throw changedLayout();
    const variable = indicatorVariable(this.dataset, topic, measure, {
      adjusted: adjusted === 1,
      error: isError,
    });
    if (this.variables.has(variable.code)) throw changedLayout();
    if (!isError && topic.description.startsWith(ANNUAL_RATE)) {
      const counted = topic.description.slice(ANNUAL_RATE.length);
      const count = [...this.categories.values()].find((term) => term.description === counted);
      this.rates.set(variable.code, count && `${count.code}_${measure.code}`);
    }
    const column: Column = [];
    this.variables.set(variable.code, variable);
    this.series.set(variable.code, column);
    this.byIndexes.set(indexes, column);
    return column;
  }

  /** Forget the columns no row published a cell of. */
  dropEmpty(): void {
    for (const [code, column] of this.series) {
      if (column.some(Boolean)) continue;
      this.series.delete(code);
      this.variables.delete(code);
      this.rates.delete(code);
    }
  }
}

/**
 * Read a whole program file.
 *
 * @throws {McpError} `upstream_error`, not retryable, unless every row, index, code and date reads.
 */
export function parseIndicatorFile(dataset: IndicatorDataset, bytes: Buffer): IndicatorFile {
  const sections = readSections(bytes);
  const columns = new IndicatorColumns(dataset, sections);
  const { at: geographyAt, geographies, unnamed } = readGeographies(sections.get('GEO LEVELS'));
  const { at: periodAt, frequency, periods } = readPeriods(sections.get('TIME PERIODS'));
  const updated = readUpdated(sections.get('DATA UPDATED ON'));
  const data = sections.get('DATA') as Buffer;

  const symbols: string[] = [];
  const stateOf = (text: string) => {
    const known = symbols.indexOf(text);
    if (known < 0 && symbols.length === MAX_SYMBOLS) throw changedLayout();
    return (known < 0 ? symbols.push(text) - 1 : known) + 2;
  };

  // The rows of a series follow one another, so its column is looked up once and not once a row.
  let held:
    | Pick<IndicatorRow, 'adjusted' | 'category' | 'error' | 'geography' | 'type'>
    | undefined;
  let column: Column | undefined;
  let position = 0;
  let cells = 0;
  scanIndicatorRows(data, sections.has('ERROR TYPES'), (row) => {
    const period = periodAt.get(row.period);
    if (period === undefined) throw changedLayout();
    if (
      row.category !== held?.category ||
      row.type !== held.type ||
      row.error !== held.error ||
      row.geography !== held.geography ||
      row.adjusted !== held.adjusted
    ) {
      const { category, type, error, geography, adjusted } = row;
      held = { category, type, error, geography, adjusted };
      const at = geographyAt.get(geography);
      if (at === undefined) throw changedLayout();
      position = at;
      column = at < 0 ? undefined : columns.of(row);
    }
    if (!column) return;

    let value = decimalAt(data, row.from, row.to);
    let state = 1;
    if (Number.isNaN(value)) {
      const text = data.toString('latin1', row.from, row.to).trim();
      // An empty cell publishes nothing.
      if (!text) return;
      const number = NUMBER.test(text) ? Number(text) : Number.NaN;
      if (Number.isFinite(number)) value = number;
      else state = stateOf(text);
    }

    let series = column[position];
    if (!series) {
      cells += periods.length;
      if (cells > MAX_CELLS) throw changedLayout();
      series = {
        first: period,
        last: period,
        states: new Uint8Array(periods.length),
        values: new Float64Array(periods.length),
      };
      column[position] = series;
    }
    if (series.states[period]) throw changedLayout();
    series.states[period] = state;
    if (state === 1) series.values[period] = value;
    series.first = Math.min(series.first, period);
    series.last = Math.max(series.last, period);
  });
  columns.dropEmpty();

  let oldest = periods.length;
  let newest = -1;
  let hasNational = false;
  for (const held of columns.series.values()) {
    for (const [at, series] of held.entries()) {
      if (!series) continue;
      oldest = Math.min(oldest, series.first);
      newest = Math.max(newest, series.last);
      hasNational ||= geographies[at]?.level === 'us';
    }
  }
  if (!hasNational) throw changedLayout();

  return {
    annualRates: new Map(
      [...columns.rates].map(([code, count]) => [
        code,
        count && columns.series.has(count) ? count : undefined,
      ]),
    ),
    dataset,
    frequency,
    geographies,
    newest: periods[newest] as IndicatorPeriod,
    oldest: periods[oldest] as IndicatorPeriod,
    periods,
    series: columns.series,
    symbols,
    unnamed,
    updated,
    variables: [...columns.variables.values()],
  };
}
