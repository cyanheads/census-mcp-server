/**
 * @fileoverview The years and periods a call reads, chosen from `year`, `years` and `PERIOD`.
 * @module tests/services/census-files/indicator-years.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetIndicatorFiles } from '@/services/census-files/indicator-store.js';
import {
  checkIndicatorPredicates,
  publishedPeriods,
  readPeriodPredicate,
  selectIndicatorYears,
} from '@/services/census-files/indicator-years.js';
import type { IndicatorDataset } from '@/services/census-files/indicators.js';
import {
  indicatorCsv,
  indicatorFile,
  indicatorZip,
  READ_ON,
  serveIndicators,
} from '../../helpers/indicator-files.js';

let request: ReturnType<typeof serveIndicators>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: READ_ON });
  resetIndicatorFiles();
  request = serveIndicators();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Selection = Parameters<typeof selectIndicatorYears>[1];
const select = (dataset: IndicatorDataset, input: Selection) =>
  selectIndicatorYears(dataset, input, createMockContext());
async function refusalOf(dataset: IndicatorDataset, input: Selection) {
  const error = await select(dataset, input).then(
    () => undefined,
    (thrown: { code: number; message: string; data: Record<string, unknown> }) => thrown,
  );
  return { code: error?.code, message: error?.message, ...error?.data };
}

describe('selectIndicatorYears', () => {
  it.each([
    ['the newest year with data when nothing is given', {}, { years: [2026] }],
    ['the year given', { year: 2019 }, { years: [2019] }],
    ['the years given, in order', { years: [2026, 1959] }, { years: [1959, 2026] }],
    [
      'the year of PERIOD',
      { predicates: { PERIOD: '2019-03' } },
      { years: [2019], periods: ['2019-03'] },
    ],
    [
      'every year a list names, once each',
      { predicates: { PERIOD: ['2026-11', '2025-11', '2026-10', '2026-11'] } },
      { years: [2025, 2026], periods: ['2025-11', '2026-10', '2026-11'] },
    ],
    [
      'the same year from both',
      { year: 2026, predicates: { PERIOD: 'November 2026' } },
      { years: [2026], periods: ['2026-11'] },
    ],
    [
      'only the years that hold a named period',
      { years: [2019, 2025, 2026], predicates: { PERIOD: ['2025-11', '2026-11'] } },
      { years: [2025, 2026], periods: ['2025-11', '2026-11'] },
    ],
    ['the year alone beside "*"', { year: 2019, predicates: { PERIOD: '*' } }, { years: [2019] }],
    ['the newest year beside "*"', { predicates: { PERIOD: ' * ' } }, { years: [2026] }],
  ])('reads %s', async (_, input, selection) => {
    expect(await select('eits/resconst', input)).toEqual(selection);
  });

  it('reads a quarter in any case', async () => {
    expect(await select('eits/hv', { predicates: { PERIOD: '2026-q3' } })).toEqual({
      years: [2026],
      periods: ['2026-Q3'],
    });
  });

  it.each([
    [
      { year: 2026, predicates: { PERIOD: '2019-03' } },
      'PERIOD 2019-03 is outside year 2026.',
      'PERIOD already names its year. Omit year, or use a PERIOD inside it.',
    ],
    [
      { years: [2024, 2025, 2026], predicates: { PERIOD: ['2019-03', '2026-11', '2020-01'] } },
      'PERIOD 2019-03 and 2020-01 is outside years 2024-2026.',
      'PERIOD already names its year. Omit years, or use a PERIOD inside them.',
    ],
  ])('refuses a PERIOD outside the year given', async (input, message, hint) => {
    expect(await refusalOf('eits/resconst', input)).toEqual({
      code: JsonRpcErrorCode.ValidationError,
      message,
      reason: 'invalid_year_selector',
      dataset: 'eits/resconst',
      recovery: { hint },
    });
  });

  it.each([
    ['eits/resconst', '2026-12', 'PERIOD is YYYY-MM on eits/resconst, 1959-01 through 2026-11.'],
    ['eits/resconst', '1958-12', 'PERIOD is YYYY-MM on eits/resconst, 1959-01 through 2026-11.'],
    ['eits/resconst', 'last month', 'PERIOD is YYYY-MM on eits/resconst, 1959-01 through 2026-11.'],
    ['eits/resconst', '2026-Q3', 'PERIOD is YYYY-MM on eits/resconst, 1959-01 through 2026-11.'],
    // Listed by the file, which has data only from July of its first year.
    ['eits/bfs', '2004-06', 'PERIOD is YYYY-MM on eits/bfs, 2004-07 through 2026-11.'],
    ['eits/hv', '2026-11', 'PERIOD is YYYY-Qn on eits/hv, 1956-Q1 through 2026-Q3.'],
    [
      'eits/hv',
      '2025',
      'PERIOD is YYYY-Qn on eits/hv, 1956-Q1 through 2026-Q3. For every quarter of a year, omit PERIOD and set year.',
    ],
  ] as const)('finds no data on %s for PERIOD %s', async (dataset, period, hint) => {
    expect(await refusalOf(dataset, { predicates: { PERIOD: period } })).toEqual({
      code: JsonRpcErrorCode.NotFound,
      message: `No data returned for PERIOD "${period}" in ${dataset}.`,
      reason: 'no_data',
      dataset,
      recovery: { hint },
    });
  });

  it('keeps the listed periods that exist and names the rest', async () => {
    expect(
      await select('eits/resconst', { predicates: { PERIOD: ['2026-11', '2026-12', 'soon'] } }),
    ).toEqual({
      years: [2026],
      periods: ['2026-11'],
      notice:
        'No row for PERIOD "2026-12" and "soon": eits/resconst has 1959-01 through 2026-11, as YYYY-MM.',
    });
  });

  it('refuses another predicate before any download', async () => {
    expect(
      await refusalOf('eits/resconst', { predicates: { PERIOD: '2026-11', MONTH: '11' } }),
    ).toEqual({
      code: JsonRpcErrorCode.ValidationError,
      message: 'eits/resconst accepts only PERIOD in predicates.',
      reason: 'predicate_not_supported',
      unknownPredicates: ['MONTH'],
      recovery: {
        hint: 'Choose the category in variables. Use PERIOD to keep one month or quarter.',
      },
    });
    expect(request).not.toHaveBeenCalled();
    expect(() => checkIndicatorPredicates('eits/hv', ['PERIOD'])).not.toThrow();
  });

  it('stays on the year with data in January, and moves when its first month is out', async () => {
    vi.setSystemTime(new Date('2027-01-15T12:00:00Z'));
    expect(await select('eits/resconst', {})).toEqual({ years: [2026] });

    vi.setSystemTime(new Date('2027-02-20T12:00:00Z'));
    const csv = `${indicatorCsv('eits/resconst')}817,4,1,0,1,1,1200\r\n`.replace(
      '\r\n816,Dec-2026\r\n',
      '\r\n816,Dec-2026\r\n817,Jan-2027\r\n',
    );
    request.mockResolvedValueOnce(new Response(new Uint8Array(indicatorZip('eits/resconst', csv))));
    expect(await select('eits/resconst', {})).toEqual({ years: [2027] });
  });
});

describe('readPeriodPredicate', () => {
  const file = indicatorFile('eits/hv');
  it('keeps every period without a value or with "*"', () => {
    for (const value of [undefined, [], '*', ['2026-Q3', '*']])
      expect(readPeriodPredicate(file, value)).toBeUndefined();
  });

  it('puts the periods in time order, each once however it is spelled', () => {
    expect(readPeriodPredicate(file, ['2026-Q3', 'Q1 2026', '2026-q1'])).toEqual({
      periods: [
        { code: '2026-Q1', label: 'Q1 2026', year: 2026 },
        { code: '2026-Q3', label: 'Q3 2026', year: 2026 },
      ],
      unmatched: [],
    });
  });
});

describe('publishedPeriods', () => {
  it('lists the periods of one year with data, oldest first', () => {
    expect(publishedPeriods(indicatorFile('eits/hv'), 2026, 'us')).toEqual([
      { code: '2026-Q1', label: 'Q1 2026' },
      { code: '2026-Q2', label: 'Q2 2026' },
      { code: '2026-Q3', label: 'Q3 2026' },
    ]);
    const months = publishedPeriods(indicatorFile('eits/resconst'), 2026, 'region');
    expect(months).toHaveLength(11);
    expect(months.at(-1)).toEqual({ code: '2026-11', label: 'November 2026' });
  });

  it('counts only the level asked for', () => {
    const ressales = indicatorFile('eits/ressales');
    expect(publishedPeriods(ressales, 1972, 'us')).toEqual([
      { code: '1972-12', label: 'December 1972' },
    ]);
    expect(publishedPeriods(ressales, 1972, 'region')).toEqual([]);
    expect(publishedPeriods(ressales, 1973, 'region')).toHaveLength(1);
    expect(publishedPeriods(ressales, 2027, 'us')).toEqual([]);
  });
});
