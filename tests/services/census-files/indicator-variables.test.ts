/**
 * @fileoverview Codes, labels and lay words for the columns of the five published files.
 * @module tests/services/census-files/indicator-variables.test
 */
import { describe, expect, it } from 'vitest';
import { indicatorVariable } from '@/services/census-files/indicator-variables.js';
import type { IndicatorDataset } from '@/services/census-files/indicators.js';
import { INDICATOR_DATASETS, indicatorFile } from '../../helpers/indicator-files.js';

const columns = new Map(
  INDICATOR_DATASETS.map((dataset) => [
    dataset,
    new Map(indicatorFile(dataset).variables.map((variable) => [variable.code, variable])),
  ]),
);
const column = (dataset: IndicatorDataset, code: string) => columns.get(dataset)?.get(code);

describe('indicatorVariable', () => {
  it.each([
    [
      'eits/resconst',
      'ASTARTS_TOTAL_SA',
      'Annual Rate for Housing Units Started — Total Units (thousands, seasonally adjusted)',
      'Housing starts',
    ],
    [
      'eits/resconst',
      'STARTS_E_TOTAL',
      'Housing Units Started — Relative Standard Error for Total Units (percent, not seasonally adjusted)',
      'Housing starts, sampling error',
    ],
    [
      'eits/ressales',
      'SOLD_MEDIAN',
      'New Single-family Houses Sold — Median Sales Price (dollars, not seasonally adjusted)',
      'New home sales and prices',
    ],
    [
      'eits/ressales',
      'FORSALE_MONSUP_SA',
      "New Single-family Houses For Sale — Months' Supply at Current Sales Rate (months, seasonally adjusted)",
      'New homes for sale and inventory',
    ],
    [
      'eits/marts',
      '44X72_SM_SA',
      '44X72: Retail Trade and Food Services — Sales - Monthly (millions of dollars, seasonally adjusted)',
      'Retail sales',
    ],
    [
      'eits/marts',
      '4451_MPCSM',
      '4451: Grocery Stores — Sales - Monthly Percent Change (percent, not seasonally adjusted)',
      'Retail sales by kind of business',
    ],
    [
      'eits/hv',
      'RATE_HOR',
      'Rate — Homeownership Rate (percent, not seasonally adjusted)',
      'Homeownership and vacancy rates',
    ],
    [
      'eits/bfs',
      'TOTAL_BA_BA_SA',
      'Total for All NAICS — Business Applications (number, seasonally adjusted)',
      'New business applications and formations',
    ],
    [
      // Filed under plain units, though the description gives quarters.
      'eits/bfs',
      'NAICS72_BF_DUR4Q',
      'Accommodation and Food Services — Average Duration (in Quarters) from Business Application to Formation within Four Quarters (quarters, not seasonally adjusted)',
      'New business applications and formations by industry',
    ],
  ] as const)('describes %s %s', (dataset, code, label, concept) => {
    expect(column(dataset, code)).toEqual({ code, label, concept, predicateType: 'float' });
  });

  it('lists the 733 published columns and no combination the files leave out', () => {
    expect([...columns].map(([dataset, { size }]) => [dataset, size])).toEqual([
      ['eits/resconst', 48],
      ['eits/ressales', 34],
      ['eits/marts', 168],
      ['eits/hv', 21],
      ['eits/bfs', 462],
    ]);
    expect(column('eits/resconst', 'STARTS_TOTAL_SA')).toBeUndefined();
    expect(column('eits/resconst', 'ASTARTS_TOTAL')).toBeUndefined();
  });

  it('falls back to the program name and to the unit code as written', () => {
    expect(
      indicatorVariable(
        'eits/hv',
        { code: 'RENT', description: 'Asking Rent' },
        { code: 'MED', description: 'Median', unit: 'GAL' },
        { adjusted: false, error: false },
      ),
    ).toEqual({
      code: 'RENT_MED',
      label: 'Asking Rent — Median (GAL, not seasonally adjusted)',
      concept: 'Housing Vacancies and Homeownership',
      predicateType: 'float',
    });
  });
});
