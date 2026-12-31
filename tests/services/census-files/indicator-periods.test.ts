/**
 * @fileoverview The spellings a month or quarter arrives in, from the files and from callers.
 * @module tests/services/census-files/indicator-periods.test
 */
import { describe, expect, it } from 'vitest';
import { monthNumber, readPeriod } from '@/services/census-files/indicator-periods.js';

const november = { code: '2026-11', label: 'November 2026', year: 2026 };
const third = { code: '2026-Q3', label: 'Q3 2026', year: 2026 };

describe('readPeriod', () => {
  it.each([
    ['2026-11', november],
    [' 2026-11 ', november],
    ['Nov-2026', november],
    ['Nov2026', november],
    ['november 2026', november],
    ['2026-1', { code: '2026-01', label: 'January 2026', year: 2026 }],
    ['Sept 2026', { code: '2026-09', label: 'September 2026', year: 2026 }],
    ['May-2026', { code: '2026-05', label: 'May 2026', year: 2026 }],
  ])('reads %j as a month', (text, period) => {
    expect(readPeriod(text)).toEqual({ frequency: 'month', period });
  });

  it.each(['2026-Q3', '2026-q3', '2026Q3', 'Q3-2026', 'Q32026', 'q3 2026'])(
    'reads %j as a quarter',
    (text) => {
      expect(readPeriod(text)).toEqual({ frequency: 'quarter', period: third });
    },
  );

  it.each([
    '',
    '*',
    '2026',
    '202611',
    '2026-13',
    '2026-00',
    '2026-Q5',
    '2026-11-01',
    '2025-11,2026-11',
    'Nov',
    'No 2026',
    'Novembre 2026',
    'Q3',
    '11/2026',
  ])('reads %j as no period', (text) => {
    expect(readPeriod(text)).toBeUndefined();
  });
});

describe('monthNumber', () => {
  it('takes a name or its first three letters or more, in any case', () => {
    expect(['Jan', 'JUNE', 'jul', 'Dece'].map(monthNumber)).toEqual([1, 6, 7, 12]);
    // "Ju" and "Ma" each begin two months.
    expect(['Ju', 'Ma', '', 'Janx'].map(monthNumber)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});
