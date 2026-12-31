/**
 * @fileoverview The filter dimensions of the Quarterly Workforce Indicators by sex and age, which
 * codes that file publishes, and the reading of a `quarter` filter.
 * @module services/workforce/workforce-dimensions
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';

interface WorkforceDimension {
  /** The code an unset dimension takes. */
  readonly total: string;
  /** The dimension is published at its total alone, so leaving it unset hides no choice. */
  readonly totalOnly?: true;
  /** Codes the label file lists that this dataset answers with no row. */
  readonly unpublished?: RegExp;
}

/** Keyed by the published spelling. All but seasonadj's `S` were measured on api.census.gov. */
const DIMENSIONS: ReadonlyMap<string, WorkforceDimension> = new Map<string, WorkforceDimension>([
  ['industry', { total: '00', unpublished: /^0{3,6}$/ }],
  ['ownercode', { total: 'A00', unpublished: /^A01$/ }],
  ['sex', { total: '0' }],
  ['agegrp', { total: 'A00' }],
  ['firmage', { total: '0', unpublished: /^N$/ }],
  ['firmsize', { total: '0', unpublished: /^N$/ }],
  ['seasonadj', { total: 'U', unpublished: /^S$/ }],
  ['race', { total: 'A0', totalOnly: true }],
  ['ethnicity', { total: 'A0', totalOnly: true }],
  ['education', { total: 'E0', totalOnly: true }],
  ['periodicity', { total: 'Q', totalOnly: true }],
]);

/** The time columns, which `time` selects and every row echoes. */
export const TIME_COLUMNS: ReadonlySet<string> = new Set(['year', 'quarter']);

/** Whether `code` filters this dataset. The time columns do not. */
export function isWorkforceDimension(code: string): boolean {
  return DIMENSIONS.has(code);
}

/** Whether a dimension has a category to choose. Race, for one, is published here as all races. */
export function offersCategories(code: string): boolean {
  const dimension = DIMENSIONS.get(code);
  return dimension !== undefined && !dimension.totalOnly;
}

/** The dimensions with a category to choose, in the order a row lists them. */
export const CATEGORY_DIMENSIONS: readonly string[] = [...DIMENSIONS.keys()].filter(
  offersCategories,
);

/** The code the Census API applies to a dimension the query leaves unset. */
export function totalCodeOf(code: string): string | undefined {
  return DIMENSIONS.get(code)?.total;
}

/** Whether the dataset can return a row for `value`, a code listed in the dimension's label file. */
export function publishesCategory(code: string, value: string): boolean {
  const dimension = DIMENSIONS.get(code);
  if (!dimension) return false;
  return dimension.totalOnly ? value === dimension.total : !dimension.unpublished?.test(value);
}

/** The codes a predicate names, or none for a `"*"` breakdown. */
export function namedCodes(value: string | readonly string[] | undefined): readonly string[] {
  if (value === undefined || value === '*') return [];
  return typeof value === 'string' ? [value] : value;
}

const QUARTER = /^q?0?([1-4])$/i;

/**
 * Read a `quarter` predicate as the codes `time` pairs with a year. `"Q4"` reads as `"4"`, and
 * `"*"` returns undefined, since a query with no quarter already returns all four.
 *
 * @throws `invalid_year_selector` for anything else.
 */
export function readQuarters(
  value: string | readonly string[],
  dataset: string,
): string | string[] | undefined {
  if (value === '*') return;
  const read = (text: string) => {
    const quarter = QUARTER.exec(text.trim())?.[1];
    if (quarter) return quarter;
    throw validationError(`"${text}" is not a quarter of the year.`, {
      reason: 'invalid_year_selector',
      dataset,
      recovery: {
        hint: 'Set predicates.quarter to "1", "2", "3" or "4", and choose the year with year or years. Omit it for all four quarters.',
      },
    });
  };
  return typeof value === 'string' ? read(value) : [...new Set(value.map(read))];
}

const AND = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Word the filters a query left unset. Every default here is a total, bar the ownership one, which
 * leaves out federal jobs, and seasonadj, which has a single published value and so no choice to
 * name. `applied` is a row's `appliedFilters`.
 */
export function describeWorkforceDefaults(
  { dataset, year }: { dataset: string; year: number },
  unset: readonly string[],
  applied: Readonly<Record<string, string>>,
): string {
  const adjustment = unset.includes('seasonadj') ? ' The figures are not seasonally adjusted.' : '';
  const totals = unset.filter((code) => code !== 'seasonadj');
  if (totals.length === 0) return `${dataset} (${year}):${adjustment}`;
  const named = totals.map(
    (code) =>
      `${code} "${applied[code] ?? totalCodeOf(code)}"${code === 'ownercode' ? ' (no federal jobs)' : ''}`,
  );
  return `${dataset} (${year}) took the total for each filter this query left unset: ${AND.format(named)}.${adjustment} applied_filters repeats these on every row. Set a filter in predicates to narrow it, with a code from census_list_predicate_values.`;
}

/** Whether one industry of a result is part of another: `722` of `72`, or `311` of `31-33`. */
function industriesNest(codes: readonly string[]): boolean {
  const listed = new Set(codes);
  const ranges = codes.filter((code) => code.includes('-')).map((code) => code.split('-'));
  return codes.some((code) => {
    if (!/^\d{3,}$/.test(code)) return false;
    const sector = code.slice(0, 2);
    if (ranges.some(([from = '', to = '']) => sector >= from && sector <= to)) return true;
    for (let width = 2; width < code.length; width++)
      if (listed.has(code.slice(0, width))) return true;
    return false;
  });
}

/**
 * Word what splits a geography into several rows, or undefined when nothing in the record does.
 * `observed` is `observeRecordValues` over the result, and `listed` the predicates given as lists.
 */
export function describeWorkforceRows(
  observed: Readonly<Record<string, ReadonlyArray<{ code: string }>>>,
  listed: readonly string[],
): string | undefined {
  const codesOf = (dimension: string) => (observed[dimension] ?? []).map(({ code }) => code);
  const split = Object.keys(observed)
    .filter((dimension) => codesOf(dimension).length > 1)
    .sort((a, b) => Number(b === 'quarter') - Number(a === 'quarter') || (a < b ? -1 : 1));
  if (split.length === 0) return;
  const totals = split.flatMap((dimension) => {
    const total = totalCodeOf(dimension);
    return total !== undefined && codesOf(dimension).includes(total)
      ? [`${dimension} "${total}"`]
      : [];
  });
  return [
    split.length === 1
      ? `Each geography has a row per ${split[0]}, named in record.`
      : `Each geography has a row per published combination of ${AND.format(split)}, named in record.`,
    ...(totals.length > 0
      ? [
          `${AND.format(totals)} ${totals.length === 1 ? 'is a total that counts' : 'are totals that count'} the other categories again.`,
        ]
      : []),
    ...(industriesNest(codesOf('industry'))
      ? ['Industry codes nest, so a sector counts its subsectors again.']
      : []),
    ...(split.includes('quarter') && !listed.includes('quarter')
      ? [`Set predicates {"quarter": "${codesOf('quarter').at(-1)}"} to keep one quarter.`]
      : []),
  ].join(' ');
}

/** What to send in place of a predicate this dataset does not define, `TIME` above all. */
export function workforcePredicateHint(unknown: readonly string[]): string {
  const period = unknown.some((code) => code.toUpperCase() === 'TIME')
    ? 'Choose the period with year or years, and one quarter with predicates {"quarter": "4"}. '
    : '';
  return `${period}The filters here are ${new Intl.ListFormat('en').format([...CATEGORY_DIMENSIONS, 'quarter'])}. census_list_predicate_values lists the codes each one takes.`;
}
