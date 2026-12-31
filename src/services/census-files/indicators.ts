/**
 * @fileoverview The Census Bureau economic indicator programs served from their bulk files. A program
 * has one file, holding its whole history, replaced at each release.
 * @module services/census-files/indicators
 */
import type { CensusGeographyLevel } from '@/services/census-api/types.js';

/** The geography levels the indicator files publish, in the order they are listed. */
export type IndicatorLevel = 'us' | 'region' | 'state';

const DISPLAY: Record<IndicatorLevel, string> = { us: '010', region: '020', state: '040' };

/**
 * Each program's file code, its name in the download page's list, and the first year with data at
 * each level (files read 2026-12-31).
 */
const PROGRAMS = {
  'eits/resconst': {
    code: 'RESCONST',
    program: 'New Residential Construction',
    since: { us: 1959, region: 1959 },
  },
  'eits/ressales': {
    code: 'RESSALES',
    program: 'New Home Sales',
    since: { us: 1963, region: 1973 },
  },
  'eits/marts': {
    code: 'MARTS',
    program: 'Advance Monthly Sales for Retail and Food Services',
    since: { us: 1992 },
  },
  'eits/hv': {
    code: 'HV',
    program: 'Housing Vacancies and Homeownership',
    since: { us: 1956, region: 1956 },
  },
  'eits/bfs': {
    code: 'BFS',
    program: 'Business Formation Statistics',
    since: { us: 2004, region: 2004, state: 2004 },
  },
} as const satisfies Record<
  string,
  { code: string; program: string; since: Partial<Record<IndicatorLevel, number>> }
>;

export type IndicatorDataset = keyof typeof PROGRAMS;

export function isIndicatorDataset(dataset: string): dataset is IndicatorDataset {
  return Object.hasOwn(PROGRAMS, dataset);
}

/** The program name the Census Bureau asks every use of its file to credit. */
export function indicatorProgram(dataset: IndicatorDataset): string {
  return PROGRAMS[dataset].program;
}

/** The CSV entry inside a program's zip. */
export function indicatorEntry(dataset: IndicatorDataset): string {
  return `${PROGRAMS[dataset].code}-mf.csv`;
}

/** A code the site doesn't know answers HTTP 200 with an empty body, so a status proves nothing. */
export function indicatorUrl(dataset: IndicatorDataset): string {
  return `https://www.census.gov/econ_getzippedfile/?programCode=${PROGRAMS[dataset].code}`;
}

/**
 * The first year with data through the current one, so a new year opens with no edit here. The
 * current year can hold no period yet: `defaultYearOf` says which one a file reaches.
 */
export function indicatorYears(dataset: IndicatorDataset): number[] {
  const first = Math.min(...Object.values(PROGRAMS[dataset].since));
  return Array.from({ length: new Date().getUTCFullYear() - first + 1 }, (_, i) => first + i);
}

/** The levels with data in `year`. None sits within a parent. */
export function indicatorLevels(dataset: IndicatorDataset, year: number): CensusGeographyLevel[] {
  return Object.entries(PROGRAMS[dataset].since)
    .filter(([, since]) => year >= since)
    .map(([name]) => ({ name, geoLevelDisplay: DISPLAY[name as IndicatorLevel] }));
}
