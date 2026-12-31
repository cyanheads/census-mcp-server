/**
 * @fileoverview Which years and periods of an indicator file a call reads. A file holds its whole
 * history, so a year only selects rows, and `PERIOD` selects the year with them.
 * @module services/census-files/indicator-years
 */
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { CensusRequestContext } from '@/services/census-api/census-request.js';
import { formatYears } from '@/services/census-api/errors.js';
import type { CensusPredicateValue } from '@/services/census-api/types.js';
import type { IndicatorFile } from './indicator-file.js';
import { type IndicatorPeriod, PERIOD_FORM, readPeriod } from './indicator-periods.js';
import { loadIndicatorFile } from './indicator-store.js';
import { PERIOD } from './indicator-variables.js';
import type { IndicatorDataset } from './indicators.js';

type Predicates = Readonly<Record<string, string | readonly string[]>>;

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Refuse every predicate but `PERIOD`. The error carries no `year`: it holds for all of them, so a
 * call over several years stops at the first.
 *
 * @throws {McpError} `predicate_not_supported`.
 */
export function checkIndicatorPredicates(
  dataset: IndicatorDataset,
  codes: readonly string[],
): void {
  const unknownPredicates = codes.filter((code) => code !== PERIOD);
  if (unknownPredicates.length === 0) return;
  throw validationError(`${dataset} accepts only ${PERIOD} in predicates.`, {
    reason: 'predicate_not_supported',
    unknownPredicates,
    recovery: {
      hint: `Choose the category in variables. Use ${PERIOD} to keep one month or quarter.`,
    },
  });
}

const spanOf = ({ oldest, newest }: IndicatorFile) => `${oldest.code} through ${newest.code}`;

/**
 * The published periods a `PERIOD` predicate names, in time order, and the values that name none.
 * Undefined for no predicate or `"*"`, which both keep every period.
 *
 * @throws {McpError} `no_data` when no value names a published period.
 */
export function readPeriodPredicate(
  file: IndicatorFile,
  value: string | readonly string[] | undefined,
): { periods: IndicatorPeriod[]; unmatched: string[] } | undefined {
  const values = typeof value === 'string' ? [value] : (value ?? []);
  if (values.length === 0 || values.some((text) => text.trim() === '*')) return;
  const { oldest, newest } = file;
  const periods = new Map<string, IndicatorPeriod>();
  const unmatched: string[] = [];
  for (const text of values) {
    const read = readPeriod(text);
    const isPublished =
      read?.frequency === file.frequency &&
      read.period.code >= oldest.code &&
      read.period.code <= newest.code;
    if (isPublished) periods.set(read.period.code, read.period);
    else unmatched.push(text);
  }
  if (periods.size === 0)
    throw notFound(
      `No data returned for ${PERIOD} ${LIST.format(unmatched.map((text) => `"${text}"`))} in ${file.dataset}.`,
      {
        reason: 'no_data',
        dataset: file.dataset,
        recovery: {
          hint: `${PERIOD} is ${PERIOD_FORM[file.frequency]} on ${file.dataset}, ${spanOf(file)}.${unmatched.some((text) => /^\d{4}$/.test(text.trim())) ? ` For every ${file.frequency} of a year, omit ${PERIOD} and set year.` : ''}`,
        },
      },
    );
  return {
    periods: [...periods.values()].sort((a, b) => (a.code < b.code ? -1 : 1)),
    unmatched,
  };
}

export interface IndicatorSelection {
  /** Names the listed `PERIOD` values the file has no data for, when others matched. */
  notice?: string;
  /** `PERIOD` as the rows carry it. Absent when every period of the years is kept. */
  periods?: string[];
  /** The years to read, ascending. */
  years: number[];
}

/**
 * The years a call reads, from `year`, `years` or `PERIOD`, else the year of the file's newest
 * period, which in January is not yet the calendar's. Of several `years`, only those holding a named
 * period.
 *
 * @throws {McpError} `invalid_year_selector` for a `PERIOD` outside the year given, `no_data` when
 *   it names no published period, `predicate_not_supported` for any other predicate, and
 *   `upstream_error` when the file cannot be read.
 */
export async function selectIndicatorYears(
  dataset: IndicatorDataset,
  input: {
    predicates?: Predicates | undefined;
    year?: number | undefined;
    years?: readonly number[] | undefined;
  },
  ctx: CensusRequestContext,
): Promise<IndicatorSelection> {
  const { predicates = {}, year, years } = input;
  checkIndicatorPredicates(dataset, Object.keys(predicates));
  const given = years ?? (year === undefined ? undefined : [year]);
  const file = await loadIndicatorFile(dataset, ctx);
  const named = readPeriodPredicate(file, predicates[PERIOD]);
  if (!named) return { years: given ? [...given].sort((a, b) => a - b) : [file.newest.year] };

  const { periods, unmatched } = named;
  const outside = given ? periods.filter((period) => !given.includes(period.year)) : [];
  if (given && outside.length > 0) {
    const [selector, pronoun] = years ? ['years', 'them'] : ['year', 'it'];
    throw validationError(
      `${PERIOD} ${LIST.format(outside.map(({ code }) => code))} is outside ${selector} ${formatYears([...given])}.`,
      {
        reason: 'invalid_year_selector',
        dataset,
        recovery: {
          hint: `${PERIOD} already names its year. Omit ${selector}, or use a ${PERIOD} inside ${pronoun}.`,
        },
      },
    );
  }
  return {
    years: [...new Set(periods.map((period) => period.year))],
    periods: periods.map(({ code }) => code),
    ...(unmatched.length > 0 && {
      notice: `No row for ${PERIOD} ${LIST.format(unmatched.map((text) => `"${text}"`))}: ${dataset} has ${spanOf(file)}, as ${PERIOD_FORM[file.frequency]}.`,
    }),
  };
}

/** The periods of `year` with a published cell at `level`, as census_list_predicate_values lists them. */
export function publishedPeriods(
  file: IndicatorFile,
  year: number,
  level: string,
): CensusPredicateValue[] {
  const isAtLevel = file.geographies.map((geography) => geography.level === level);
  const columns = [...file.series.values()];
  return file.periods.flatMap(({ code, label, year: periodYear }, at) =>
    periodYear === year &&
    columns.some((column) => column.some((series, i) => isAtLevel[i] && series?.states[at]))
      ? [{ code, label }]
      : [],
  );
}
