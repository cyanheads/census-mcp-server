/**
 * @fileoverview How an indicator file's columns read as Census variables: their codes, labels, units
 * and the everyday words search finds them by. Which columns exist comes from each file.
 * @module services/census-files/indicator-variables
 */
import type { CensusVariable } from '@/services/variable-cache/types.js';
import { type IndicatorDataset, indicatorProgram } from './indicators.js';

/** The column that says which month or quarter a row is, and the only predicate the files take. */
export const PERIOD = 'PERIOD';

/** A record dimension that labels itself, so the data tools name every row by it. */
export const PERIOD_VARIABLE: CensusVariable = {
  code: PERIOD,
  label: 'Month (YYYY-MM) or quarter (YYYY-Qn) of the row',
  predicateType: 'string',
  codeColumn: true,
  labelAttribute: PERIOD,
};

/** One line of a file's `CATEGORIES`, `DATA TYPES` or `ERROR TYPES` table. */
export interface IndicatorTerm {
  code: string;
  description: string;
  /** Unit code, on data and error types. */
  unit?: string;
}

/** The unit codes the files' README lists. */
const UNITS: ReadonlyMap<string, string> = new Map([
  ['K', 'thousands'],
  ['PCT', 'percent'],
  ['DOL', 'dollars'],
  ['MO', 'months'],
  ['MLN$', 'millions of dollars'],
  ['BLN$', 'billions of dollars'],
  ['K$', 'thousands of dollars'],
  ['CP$', 'cents per dollar'],
  ['%PTS', 'percentage points'],
  ['CENTS', 'cents'],
  ['RATIO', 'ratio'],
  ['UNITS', 'number'],
]);

/**
 * Everyday words for each category, since a file's own ("Housing Units Started") hold none of the
 * words a caller searches by ("housing starts"). A category not listed takes `''`, then the
 * program's name.
 */
const TOPICS: Record<IndicatorDataset, ReadonlyMap<string, string>> = {
  'eits/resconst': new Map([
    ['PERMITS', 'Building permits'],
    ['APERMITS', 'Building permits'],
    ['AUTHNOTSTD', 'Building permits not yet started'],
    ['STARTS', 'Housing starts'],
    ['ASTARTS', 'Housing starts'],
    ['UNDERCONST', 'Homes under construction'],
    ['COMPLETIONS', 'Housing completions'],
    ['ACOMPLETIONS', 'Housing completions'],
  ]),
  'eits/ressales': new Map([
    ['SOLD', 'New home sales and prices'],
    ['ASOLD', 'New home sales and prices'],
    ['FORSALE', 'New homes for sale and inventory'],
  ]),
  'eits/marts': new Map([
    ['44X72', 'Retail sales'],
    ['454', 'Retail sales, online and nonstore'],
    ['722', 'Retail sales, restaurants and bars'],
    ['', 'Retail sales by kind of business'],
  ]),
  'eits/hv': new Map([
    ['RATE', 'Homeownership and vacancy rates'],
    ['ESTIMATE', 'Housing units, occupied and vacant'],
  ]),
  'eits/bfs': new Map([
    ['TOTAL', 'New business applications and formations'],
    ['', 'New business applications and formations by industry'],
  ]),
};

/** `BFS` files its durations as plain units and names the real one in the description. */
function unitOf({ description, unit = '' }: IndicatorTerm): string {
  const named = unit === 'UNITS' ? /\(in ([a-z]{1,20})\)/i.exec(description)?.[1] : undefined;
  return named?.toLowerCase() ?? UNITS.get(unit) ?? unit;
}

/** The column for one category, measure and adjustment. Errors keep the file's own words for what they are. */
export function indicatorVariable(
  dataset: IndicatorDataset,
  category: IndicatorTerm,
  measure: IndicatorTerm,
  { adjusted, error }: { adjusted: boolean; error: boolean },
): CensusVariable {
  const topics = TOPICS[dataset];
  const topic = topics.get(category.code) ?? topics.get('') ?? indicatorProgram(dataset);
  return {
    code: `${category.code}_${measure.code}${adjusted ? '_SA' : ''}`,
    label: `${category.description} — ${measure.description} (${unitOf(measure)}, ${adjusted ? '' : 'not '}seasonally adjusted)`,
    // Longer than its figures' concept, so search lists an error after them.
    concept: error ? `${topic}, sampling error` : topic,
    predicateType: 'float',
  };
}
