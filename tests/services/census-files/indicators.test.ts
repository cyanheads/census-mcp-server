/**
 * @fileoverview The indicator programs: their addresses, years and levels.
 * @module tests/services/census-files/indicators.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  indicatorEntry,
  indicatorLevels,
  indicatorProgram,
  indicatorUrl,
  indicatorYears,
  isIndicatorDataset,
} from '@/services/census-files/indicators.js';
import { INDICATOR_DATASETS, indicatorFile, READ_ON } from '../../helpers/indicator-files.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: READ_ON });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('indicator programs', () => {
  it('names the file, its CSV and the program to credit', () => {
    expect(indicatorUrl('eits/hv')).toBe(
      'https://www.census.gov/econ_getzippedfile/?programCode=HV',
    );
    expect(indicatorEntry('eits/hv')).toBe('HV-mf.csv');
    expect(indicatorProgram('eits/hv')).toBe('Housing Vacancies and Homeownership');
  });

  it('takes no other dataset, however its code is spelled', () => {
    for (const code of ['bps', 'eits', 'eits/ftd', 'EITS/HV', 'constructor', '__proto__', ''])
      expect(isIndicatorDataset(code)).toBe(false);
  });

  it.each([
    ['eits/resconst', 1959, ['us', 'region']],
    ['eits/ressales', 1972, ['us']],
    ['eits/ressales', 1973, ['us', 'region']],
    ['eits/marts', 2026, ['us']],
    ['eits/hv', 1956, ['us', 'region']],
    ['eits/bfs', 2004, ['us', 'region', 'state']],
    ['eits/bfs', 2027, ['us', 'region', 'state']],
  ] as const)('lists the levels of %s in %i', (dataset, year, levels) => {
    expect(indicatorLevels(dataset, year).map(({ name }) => name)).toEqual(levels);
  });

  it('starts each level in the first year its file has data for', () => {
    for (const dataset of INDICATOR_DATASETS) {
      const file = indicatorFile(dataset);
      const firstYear = new Map<string, number>();
      for (const column of file.series.values())
        for (const [at, series] of column.entries()) {
          const level = file.geographies[at]?.level;
          const year = file.periods[series?.first ?? -1]?.year;
          if (level && year) firstYear.set(level, Math.min(firstYear.get(level) ?? year, year));
        }
      expect(indicatorYears(dataset)[0]).toBe(Math.min(...firstYear.values()));
      for (const [level, year] of firstYear) {
        expect(indicatorLevels(dataset, year).map(({ name }) => name)).toContain(level);
        expect(indicatorLevels(dataset, year - 1).map(({ name }) => name)).not.toContain(level);
      }
    }
  });
});
