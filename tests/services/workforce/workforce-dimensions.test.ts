/**
 * @fileoverview Filter dimensions and the `quarter` filter of the Quarterly Workforce Indicators.
 * @module tests/services/workforce/workforce-dimensions.test
 */

import { expect, it } from 'vitest';
import {
  CATEGORY_DIMENSIONS,
  describeWorkforceDefaults,
  describeWorkforceRows,
  namedCodes,
  publishesCategory,
  readQuarters,
  totalCodeOf,
  workforcePredicateHint,
} from '@/services/workforce/workforce-dimensions.js';

const dataset = 'timeseries/qwi/sa';

it('offers the seven dimensions with a category to choose, each with its total', () => {
  expect(CATEGORY_DIMENSIONS.map((code) => [code, totalCodeOf(code)])).toEqual([
    ['industry', '00'],
    ['ownercode', 'A00'],
    ['sex', '0'],
    ['agegrp', 'A00'],
    ['firmage', '0'],
    ['firmsize', '0'],
    ['seasonadj', 'U'],
  ]);
});

it.each([
  ['industry', ['00', '31-33', '722', '722511'], ['000', '0000', '00000', '000000']],
  ['ownercode', ['A00', 'A05'], ['A01']],
  ['firmage', ['0', '5'], ['N']],
  ['firmsize', ['0', '5'], ['N']],
  ['seasonadj', ['U'], ['S']],
  ['race', ['A0'], ['A1', 'A2']],
  ['ethnicity', ['A0'], ['A2']],
  ['education', ['E0'], ['E1']],
  ['periodicity', ['Q'], ['A']],
])('%s publishes %j and not %j', (code, published, unpublished) => {
  expect(published.filter((value) => !publishesCategory(code, value))).toEqual([]);
  expect(unpublished.filter((value) => publishesCategory(code, value))).toEqual([]);
});

it.each([
  ['4', '4'],
  [' Q4 ', '4'],
  ['q1', '1'],
  ['02', '2'],
  [
    ['4', 'Q1', '4'],
    ['4', '1'],
  ],
  ['*', undefined],
])('reads quarter %j as %j', (value, expected) => {
  expect(readQuarters(value, dataset)).toEqual(expected);
});

it.each([['5'], ['0'], ['14'], ['2025-Q4'], ['winter'], [['1', '5']], [['*']]])(
  'refuses quarter %j and names the four',
  (value) => {
    expect(() => readQuarters(value, dataset)).toThrowError(
      expect.objectContaining({
        data: expect.objectContaining({
          reason: 'invalid_year_selector',
          recovery: { hint: expect.stringContaining('"1", "2", "3" or "4"') },
        }),
      }),
    );
  },
);

it('names no code for a breakdown or an unset predicate', () => {
  expect(namedCodes('*')).toEqual([]);
  expect(namedCodes(undefined)).toEqual([]);
  expect(namedCodes('722')).toEqual(['722']);
  expect(namedCodes(['721', '722'])).toEqual(['721', '722']);
});

it('names each unset total, leaves the single seasonadj value out of the choices', () => {
  const vintage = { dataset, year: 2024 };
  expect(
    describeWorkforceDefaults(vintage, ['ownercode', 'seasonadj', 'sex'], { sex: 'All Sexes' }),
  ).toBe(
    'timeseries/qwi/sa (2024) took the total for each filter this query left unset: ownercode "A00" (no federal jobs) and sex "All Sexes". The figures are not seasonally adjusted. applied_filters repeats these on every row. Set a filter in predicates to narrow it, with a code from census_list_predicate_values.',
  );
  expect(describeWorkforceDefaults(vintage, ['seasonadj'], {})).toBe(
    'timeseries/qwi/sa (2024): The figures are not seasonally adjusted.',
  );
});

const observed = (record: Record<string, string[]>) =>
  Object.fromEntries(
    Object.entries(record).map(([key, codes]) => [key, codes.map((code) => ({ code }))]),
  );

it.each<[string, Record<string, string[]>, string[], string | undefined]>([
  [
    'quarters alone',
    { year: ['2025'], quarter: ['1', '2'] },
    [],
    'Each geography has a row per quarter, named in record. Set predicates {"quarter": "2"} to keep one quarter.',
  ],
  [
    'listed quarters',
    { year: ['2025'], quarter: ['1', '4'] },
    ['quarter'],
    'Each geography has a row per quarter, named in record.',
  ],
  [
    'several dimensions, with their totals',
    { sex: ['0', '1'], quarter: ['1', '2'], agegrp: ['A00', 'A01'] },
    ['quarter'],
    'Each geography has a row per published combination of quarter, agegrp, and sex, named in record. agegrp "A00" and sex "0" are totals that count the other categories again.',
  ],
  [
    'a subsector beside its sector',
    { quarter: ['4'], industry: ['72', '722'] },
    ['industry'],
    'Each geography has a row per industry, named in record. Industry codes nest, so a sector counts its subsectors again.',
  ],
  [
    'a subsector beside the range that holds it',
    { industry: ['31-33', '336'] },
    ['industry'],
    'Each geography has a row per industry, named in record. Industry codes nest, so a sector counts its subsectors again.',
  ],
  [
    'industries apart from each other',
    { industry: ['31-33', '44-45', '722'] },
    ['industry'],
    'Each geography has a row per industry, named in record.',
  ],
  ['one record', { year: ['2025'], quarter: ['4'], industry: ['72'] }, [], undefined],
])('words the rows of %s', (_, record, listed, expected) => {
  expect(describeWorkforceRows(observed(record), listed)).toBe(expected);
});

it('points a time predicate at year and quarter, and any other at the filters', () => {
  expect(workforcePredicateHint(['TIME'])).toMatch(
    /^Choose the period with year or years, and one quarter with predicates \{"quarter": "4"\}\./,
  );
  const other = workforcePredicateHint(['NAICS2017']);
  expect(other).not.toContain('Choose the period');
  expect(other).toContain(
    'industry, ownercode, sex, agegrp, firmage, firmsize, seasonadj, and quarter',
  );
});
