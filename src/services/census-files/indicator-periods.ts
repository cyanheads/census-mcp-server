/**
 * @fileoverview The months and quarters of an indicator file: how the file spells one, how a caller
 * can, and the `YYYY-MM` or `YYYY-Qn` code both are read as.
 * @module services/census-files/indicator-periods
 */

/** Every program publishes by month or by quarter, never both. */
export type IndicatorFrequency = 'month' | 'quarter';

export interface IndicatorPeriod {
  /** `2026-11` or `2026-Q3`. Codes of one frequency sort in time order. */
  code: string;
  /** `November 2026` or `Q3 2026`. */
  label: string;
  year: number;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** The form of each frequency's codes, as texts name it. */
export const PERIOD_FORM = { month: 'YYYY-MM', quarter: 'YYYY-Qn' } as const;

/** The month (1–12) a name or its first three or more letters give, in any case. */
export function monthNumber(name: string): number | undefined {
  const prefix = name.toLowerCase();
  const at =
    prefix.length < 3 ? -1 : MONTHS.findIndex((month) => month.toLowerCase().startsWith(prefix));
  return at < 0 ? undefined : at + 1;
}

function period(year: string, frequency: IndicatorFrequency, part: number): IndicatorPeriod {
  return frequency === 'month'
    ? {
        code: `${year}-${String(part).padStart(2, '0')}`,
        label: `${MONTHS[part - 1]} ${year}`,
        year: Number(year),
      }
    : { code: `${year}-Q${part}`, label: `Q${part} ${year}`, year: Number(year) };
}

/**
 * The period a text names: the code (`2026-11`, `2026-q3`), the label (`November 2026`, `Q3 2026`),
 * or the file's spelling (`Nov-2026`, `Q3-2026`, documented as `Nov2026` and `Q32026`), in any case.
 */
export function readPeriod(
  text: string,
): { frequency: IndicatorFrequency; period: IndicatorPeriod } | undefined {
  const value = text.trim();
  const [, year, quarter, month] =
    /^(\d{4})[- ]?(?:q([1-4])|(?<=[- ])(\d{1,2}))$/i.exec(value) ?? [];
  const [, name, quarterFirst, yearLast] =
    /^(?:([a-z]{3,9})|q([1-4]))[- ]?(\d{4})$/i.exec(value) ?? [];
  const q = quarter ?? quarterFirst;
  const y = year ?? yearLast;
  if (!y) return;
  if (q) return { frequency: 'quarter', period: period(y, 'quarter', Number(q)) };
  const m = month ? Number(month) : monthNumber(name ?? '');
  if (!m || m > 12) return;
  return { frequency: 'month', period: period(y, 'month', m) };
}
