/**
 * @fileoverview Rows, notices and next steps read from the published indicator files. Values are the
 * files' own, read 2026-12-31.
 * @module tests/services/census-files/indicator-query.test
 */
import { describe, expect, it } from 'vitest';
import type { IndicatorFile } from '@/services/census-files/indicator-file.js';
import {
  describeIndicatorRows,
  type IndicatorQuery,
  indicatorGeographyHint,
  indicatorSource,
  newestPeriodHint,
  queryIndicatorFile,
} from '@/services/census-files/indicator-query.js';
import type { IndicatorDataset } from '@/services/census-files/indicators.js';
import { INDICATOR_DATASETS, indicatorCsv, indicatorFile } from '../../helpers/indicator-files.js';

const files = Object.fromEntries(
  INDICATOR_DATASETS.map((dataset) => [dataset, indicatorFile(dataset)]),
) as Record<IndicatorDataset, IndicatorFile>;

type Request = Partial<IndicatorQuery> & Pick<IndicatorQuery, 'variables'>;
const queryOf = (request: Request): IndicatorQuery => ({
  geographyLevel: 'us',
  geographyFips: '*',
  year: 2026,
  ...request,
});
const rowsOf = (dataset: IndicatorDataset, request: Request) =>
  queryIndicatorFile(files[dataset], queryOf(request));
const noticesOf = (dataset: IndicatorDataset, request: Request) =>
  describeIndicatorRows(files[dataset], queryOf(request), rowsOf(dataset, request));

function failureOf(dataset: IndicatorDataset, request: Request) {
  try {
    rowsOf(dataset, request);
  } catch (error) {
    const { message, data } = error as { message: string; data: Record<string, unknown> };
    return { message, ...data, hint: (data.recovery as { hint: string }).hint };
  }
  throw new Error('Expected a failure');
}

describe('queryIndicatorFile', () => {
  it.each([
    ['eits/resconst', 'ASTARTS_TOTAL_SA', '2026-11', 'November 2026', 1191],
    ['eits/ressales', 'SOLD_MEDIAN', '2026-11', 'November 2026', 411800],
    ['eits/marts', '44X72_SM_SA', '2026-11', 'November 2026', 748738],
    ['eits/hv', 'RATE_HOR', '2026-Q3', 'Q3 2026', 65.5],
    ['eits/bfs', 'TOTAL_BA_BA_SA', '2026-11', 'November 2026', 513508],
  ] as const)('answers %s %s for the newest period', (dataset, code, period, label, estimate) => {
    expect(rowsOf(dataset, { variables: [code], periods: [period] })).toEqual([
      {
        geographyName: 'United States',
        geographyFips: '1',
        geographyGeoid: '1',
        record: { PERIOD: { code: period, label } },
        variables: { [code]: { estimate, suppressed: false } },
      },
    ]);
  });

  it.each([
    ['eits/resconst', 'ASTARTS_TOTAL_SA', '2026-11', [155, 197, 561, 278]],
    ['eits/hv', 'RATE_HOR', '2026-Q3', [62.9, 69.5, 67.2, 60.6]],
  ] as const)('gives %s regions the codes 1 to 4', (dataset, code, period, estimates) => {
    const rows = rowsOf(dataset, {
      geographyLevel: 'region',
      variables: [code],
      periods: [period],
    });
    expect(rows.map((row) => [row.geographyFips, row.variables[code]?.estimate])).toEqual(
      estimates.map((estimate, i) => [String(i + 1), estimate]),
    );
    expect(rows[0]?.geographyName).toBe('Northeast Region');
  });

  it('gives states their FIPS codes, Nebraska and Puerto Rico included', () => {
    const rows = rowsOf('eits/bfs', {
      geographyLevel: 'state',
      variables: ['TOTAL_BA_BA_SA'],
      periods: ['2026-11'],
    });
    expect(rows).toHaveLength(52);
    expect(rows.map((row) => row.geographyFips)).toEqual(
      rows.map((row) => row.geographyFips).toSorted(),
    );
    const held = new Map(rows.map((row) => [row.geographyFips, row]));
    expect(held.get('31')).toMatchObject({
      geographyName: 'Nebraska',
      variables: { TOTAL_BA_BA_SA: { estimate: 1969 } },
    });
    expect(held.get('12')?.variables.TOTAL_BA_BA_SA?.estimate).toBe(60948);
    expect(held.get('72')).toMatchObject({
      geographyName: 'Puerto Rico',
      variables: { TOTAL_BA_BA_SA: { estimate: 2125 } },
    });
  });

  it('gives every period of a year in time order, one geography after another', () => {
    const rows = rowsOf('eits/resconst', {
      geographyLevel: 'region',
      geographyFips: ' 4, 2 ',
      variables: ['STARTS_TOTAL'],
    });
    expect(rows).toHaveLength(22);
    expect(rows.map((row) => row.geographyFips).join('')).toBe('2'.repeat(11) + '4'.repeat(11));
    expect(rows.slice(0, 11).map((row) => row.record?.PERIOD?.code)).toEqual(
      Array.from({ length: 11 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`),
    );
    expect(rowsOf('eits/resconst', { variables: ['STARTS_TOTAL'], year: 2019 })).toHaveLength(1);
  });

  it('returns PERIOD as text when it is asked for, and every period when it is asked for alone', () => {
    const [row] = rowsOf('eits/hv', { variables: ['PERIOD', 'RATE_HOR'], periods: ['2026-Q3'] });
    expect(row?.variables).toEqual({
      PERIOD: { estimate: null, suppressed: false, value: '2026-Q3' },
      RATE_HOR: { estimate: 65.5, suppressed: false },
    });
    expect(
      rowsOf('eits/hv', { variables: ['PERIOD'] }).map((r) => r.variables.PERIOD?.value),
    ).toEqual(['2026-Q1', '2026-Q2', '2026-Q3']);
  });

  it.each([
    [
      'D',
      'eits/bfs',
      'TOTAL_BF_BF8Q',
      { geographyLevel: 'state', geographyFips: '02', year: 2004 },
      '2004-07',
      'Withheld to avoid disclosing data of individual establishments',
    ],
    [
      'S',
      'eits/bfs',
      'NAICS11_BF_PBF4Q',
      { year: 2023 },
      '2023-10',
      'Withheld because the estimate did not meet publication standards',
    ],
  ] as const)('reads %s as withheld', (symbol, dataset, code, request, period, meaning) => {
    const [row] = rowsOf(dataset, { ...request, variables: [code], periods: [period] });
    expect(row?.variables[code]).toEqual({
      estimate: null,
      suppressed: true,
      suppressionReason: meaning,
      flag: { code: symbol, meaning },
    });
  });

  it.each([
    ['Z', 'eits/marts', '452_E_MPCSM', '2026-09', 2026],
    ['(z)', 'eits/hv', 'RATE_E_HVR', '2004-Q2', 2004],
  ] as const)(
    'reads %s as rounded to zero, never as a number',
    (symbol, dataset, code, period, year) => {
      const [row] = rowsOf(dataset, { variables: [code], periods: [period], year });
      expect(row?.variables[code]).toEqual({
        estimate: null,
        suppressed: false,
        flag: { code: symbol, meaning: 'Rounds to zero' },
      });
    },
  );

  it.each([
    [
      'NA',
      {
        suppressed: true,
        suppressionReason: 'Not available',
        flag: { code: 'NA', meaning: 'Not available' },
      },
    ],
    ['(D)', { suppressed: true, flag: { code: '(D)' } }],
    ['see note', { suppressed: false, value: 'see note' }],
  ])('reads %s, which no file holds yet, for what it says', (text, cell) => {
    const file = indicatorFile(
      'eits/resconst',
      `${indicatorCsv('eits/resconst')}816,4,1,0,1,1,${text}\r\n`,
    );
    const [row] = queryIndicatorFile(
      file,
      queryOf({ variables: ['ASTARTS_TOTAL_SA'], periods: ['2026-12'] }),
    );
    expect(row?.variables.ASTARTS_TOTAL_SA).toMatchObject({ estimate: null, ...cell });
  });

  it('keeps a published zero', () => {
    const [row] = rowsOf('eits/marts', { variables: ['44X72_MPCSM_SA'], periods: ['2026-11'] });
    expect(row?.variables['44X72_MPCSM_SA']).toEqual({ estimate: 0, suppressed: false });
  });

  it('keeps a row that has some of the columns, with a bare null for the rest', () => {
    const rows = rowsOf('eits/bfs', {
      geographyLevel: 'state',
      geographyFips: '72',
      variables: ['TOTAL_BA_BA_SA', 'TOTAL_BF_PBF4Q_SA'],
      periods: ['2026-11'],
    });
    expect(rows[0]?.variables).toEqual({
      TOTAL_BA_BA_SA: { estimate: 2125, suppressed: false },
      TOTAL_BF_PBF4Q_SA: { estimate: null, suppressed: false },
    });
  });

  it('returns nothing for a geography the file does not hold', () => {
    const variables = ['TOTAL_BA_BA_SA'];
    expect(rowsOf('eits/bfs', { geographyLevel: 'state', geographyFips: '78', variables })).toEqual(
      [],
    );
    expect(
      rowsOf('eits/bfs', { geographyLevel: 'region', geographyFips: 'NE', variables }),
    ).toEqual([]);
  });

  it('gives rows that share nothing with the file', () => {
    const request = { variables: ['RATE_HOR'], periods: ['2026-Q3'] };
    const [row] = rowsOf('eits/hv', request);
    if (!row?.record?.PERIOD || !row.variables.RATE_HOR) throw new Error('Expected a row');
    row.record.PERIOD.code = 'changed';
    row.variables.RATE_HOR.estimate = -1;
    expect(rowsOf('eits/hv', request)[0]).toMatchObject({
      record: { PERIOD: { code: '2026-Q3' } },
      variables: { RATE_HOR: { estimate: 65.5 } },
    });
  });
});

describe('codes a request cannot have', () => {
  it('sends an unknown code to search', () => {
    const failure = failureOf('eits/resconst', { variables: ['STARTS_TOTAL', 'STARTS_TOTAL_SA'] });
    expect(failure).toMatchObject({
      message: 'Unknown variables at us in eits/resconst: STARTS_TOTAL_SA.',
      reason: 'variable_not_found',
      missingCodes: ['STARTS_TOTAL_SA'],
      hint: 'Use census_search_variables with this dataset to find published column names.',
    });
    // One dictionary covers every year, which is how a call over several knows to stop.
    expect(failure).not.toHaveProperty('year');
  });

  it('names the level that publishes a code the requested one lacks', () => {
    expect(
      failureOf('eits/bfs', { geographyLevel: 'state', variables: ['NAICS23_BA_BA_SA'] }),
    ).toMatchObject({
      reason: 'variable_not_found',
      hint: 'NAICS23_BA_BA_SA is published only at us.',
    });
    expect(
      failureOf('eits/resconst', {
        geographyLevel: 'region',
        variables: ['STARTS_MULTI', 'NOPE', 'PERMITS_MULTI'],
      }).hint,
    ).toBe(
      'STARTS_MULTI and PERMITS_MULTI are published only at us. Use census_search_variables with this dataset to find published column names.',
    );
  });

  it('reads the same for every year', () => {
    const hints = [2004, 2015, 2026].map(
      (year) =>
        failureOf('eits/bfs', { geographyLevel: 'region', variables: ['NAICS23_BA_BA_SA'], year })
          .hint,
    );
    expect(new Set(hints).size).toBe(1);
  });
});

describe('years and periods with nothing published', () => {
  it.each([
    [
      'after an actual formation series stops',
      'eits/bfs',
      { variables: ['TOTAL_BF_BF8Q'] },
      'TOTAL_BF_BF8Q runs 2004-07 through 2022-12 at us. Use a year in that range.',
    ],
    [
      'before a rate starts',
      'eits/hv',
      { variables: ['RATE_HOR'], year: 1960 },
      'RATE_HOR runs 1965-Q1 through 2026-Q3 at us. Use a year in that range.',
    ],
    [
      'for a period before a series starts',
      'eits/hv',
      { variables: ['ESTIMATE_TOTAL'], year: 2000, periods: ['2000-Q1'] },
      'ESTIMATE_TOTAL runs 2000-Q2 through 2026-Q3 at us. Use a PERIOD in that range.',
    ],
    [
      'for columns with different spans',
      'eits/bfs',
      { variables: ['TOTAL_BF_BF8Q', 'TOTAL_BF_BF4Q', 'TOTAL_BF_BF8Q_SA'] },
      'TOTAL_BF_BF8Q and TOTAL_BF_BF8Q_SA run 2004-07 through 2022-12 at us. TOTAL_BF_BF4Q runs 2004-07 through 2023-12 at us. Use a year in those ranges.',
    ],
    [
      'for one state',
      'eits/bfs',
      { geographyLevel: 'state', geographyFips: '12', variables: ['TOTAL_BF_BF8Q'] },
      'TOTAL_BF_BF8Q runs 2004-07 through 2022-12 in Florida. Use a year in that range.',
    ],
    [
      'for a place the series skips',
      'eits/bfs',
      { geographyLevel: 'state', geographyFips: '72', variables: ['TOTAL_BF_PBF4Q'] },
      'TOTAL_BF_PBF4Q has no figures for Puerto Rico.',
    ],
    [
      'in a year with no period yet',
      'eits/resconst',
      { variables: ['ASTARTS_TOTAL_SA'], year: 2027 },
      'The newest period is 2026-11. Use year 2026.',
    ],
    [
      'in a year with no period yet, on a series that stopped before it',
      'eits/bfs',
      { variables: ['TOTAL_BF_BF8Q'], year: 2027 },
      'TOTAL_BF_BF8Q runs 2004-07 through 2022-12 at us. Use a year in that range.',
    ],
  ] as const)('says where the data is %s', (_, dataset, request, hint) => {
    expect(failureOf(dataset, request)).toMatchObject({ reason: 'no_data', hint });
  });

  it('names the level and year in the message', () => {
    expect(failureOf('eits/bfs', { variables: ['TOTAL_BF_BF8Q'] })).toMatchObject({
      message: 'No data returned for us in eits/bfs (2026).',
      dataset: 'eits/bfs',
      year: 2026,
      geographyLevel: 'us',
    });
  });
});

describe('indicatorGeographyHint', () => {
  it('lists the codes of a short level and counts a long one', () => {
    expect(indicatorGeographyHint(files['eits/hv'], 'region')).toBe(
      'eits/hv takes "1" (Northeast Region), "2" (Midwest Region), "3" (South Region), and "4" (West Region) at region, or "*".',
    );
    expect(indicatorGeographyHint(files['eits/marts'], 'us')).toBe(
      'eits/marts takes "1" (United States) at us, or "*".',
    );
    expect(indicatorGeographyHint(files['eits/bfs'], 'state')).toContain(
      'one of the 52 two-digit state codes',
    );
  });
});

describe('describeIndicatorRows', () => {
  it('says each row is a month or a quarter until one is picked', () => {
    expect(noticesOf('eits/marts', { variables: ['44X72_SM_SA'] })).toEqual([
      'Each row is one month, named in record.PERIOD. Set predicates {"PERIOD": "YYYY-MM"} to keep one.',
    ]);
    expect(noticesOf('eits/hv', { variables: ['RATE_HOR'] })).toEqual([
      'Each row is one quarter, named in record.PERIOD. Set predicates {"PERIOD": "YYYY-Qn"} to keep one.',
    ]);
    expect(
      noticesOf('eits/marts', { variables: ['44X72_SM_SA'], periods: ['2026-10', '2026-11'] }),
    ).toEqual([]);
    // One month of the year is all there is, so there is nothing to choose from.
    expect(noticesOf('eits/bfs', { variables: ['TOTAL_BA_BA_SA'], year: 2025 })).toEqual([]);
  });

  it('warns of an annual rate and names the count it is not', () => {
    const periods = ['2026-11'];
    expect(noticesOf('eits/resconst', { variables: ['ASTARTS_TOTAL_SA'], periods })).toEqual([
      "ASTARTS_TOTAL_SA is an annual rate: the total a year would reach at that month's pace. Don't add months or read one as that month's count. STARTS_TOTAL is the month's own count, not seasonally adjusted.",
    ]);
    expect(
      noticesOf('eits/resconst', {
        variables: ['APERMITS_TOTAL_SA', 'ACOMPLETIONS_TOTAL_SA', 'STARTS_TOTAL'],
        geographyLevel: 'region',
        periods,
      }),
    ).toEqual([
      "APERMITS_TOTAL_SA and ACOMPLETIONS_TOTAL_SA are annual rates: the total a year would reach at that month's pace. Don't add months or read one as that month's count. PERMITS_TOTAL and COMPLETIONS_TOTAL are the month's own counts, not seasonally adjusted.",
    ]);
  });

  it('warns of no rate for a count, a price, a percent change or a rate’s own error', () => {
    const periods = ['2026-11'];
    const variables = ['STARTS_TOTAL', 'ASTARTS_E_TOTAL_SA', 'UNDERCONST_TOTAL_SA'];
    expect(noticesOf('eits/resconst', { variables, periods })).toEqual([]);
    expect(noticesOf('eits/ressales', { variables: ['SOLD_MEDIAN'], periods })).toEqual([]);
    expect(noticesOf('eits/marts', { variables: ['44X72_MPCSM_SA'], periods })).toEqual([]);
  });

  it('leaves the count out where the file has none', () => {
    const csv = indicatorCsv('eits/resconst').replace(
      ',STARTS,"Housing Units Started"',
      ',STARTS,"Units Begun"',
    );
    const file = indicatorFile('eits/resconst', csv);
    const query = queryOf({ variables: ['ASTARTS_TOTAL_SA'], periods: ['2026-11'] });
    expect(describeIndicatorRows(file, query, queryIndicatorFile(file, query))).toEqual([
      "ASTARTS_TOTAL_SA is an annual rate: the total a year would reach at that month's pace. Don't add months or read one as that month's count.",
    ]);
  });

  it('explains a null by the span of its column', () => {
    const request = { variables: ['TOTAL_BA_BA_SA', 'TOTAL_BF_BF4Q'], periods: ['2026-11'] };
    expect(noticesOf('eits/bfs', request)).toEqual([
      'TOTAL_BF_BF4Q is published for 2004-07 through 2023-12 at us. Rows outside that read null.',
    ]);
    expect(
      noticesOf('eits/bfs', {
        ...request,
        variables: ['TOTAL_BA_BA_SA', 'TOTAL_BF_BF4Q'],
        geographyLevel: 'state',
        geographyFips: '12,06',
      }),
    ).toEqual([
      'TOTAL_BF_BF4Q is published for 2004-07 through 2023-12 in California and Florida. Rows outside that read null.',
    ]);
  });

  it('names the place a column skips', () => {
    expect(
      noticesOf('eits/bfs', {
        geographyLevel: 'state',
        variables: ['TOTAL_BA_BA_SA', 'TOTAL_BF_PBF4Q_SA', 'TOTAL_BF_PBF8Q_SA'],
        periods: ['2026-11'],
      }),
    ).toEqual([
      'TOTAL_BF_PBF4Q_SA and TOTAL_BF_PBF8Q_SA have no figures for Puerto Rico and read null there.',
    ]);
  });

  it('says nothing of a withheld, rounded or published cell', () => {
    expect(
      noticesOf('eits/bfs', {
        geographyLevel: 'state',
        geographyFips: '38,44,46',
        variables: ['TOTAL_BF_BF8Q'],
        year: 2022,
      }),
    ).toEqual([]);
    expect(noticesOf('eits/marts', { variables: ['452_E_MPCSM'], periods: ['2026-09'] })).toEqual(
      [],
    );
  });

  it('covers only the rows it is given', () => {
    const query = queryOf({
      geographyLevel: 'state',
      variables: ['TOTAL_BA_BA_SA', 'TOTAL_BF_PBF4Q_SA'],
      periods: ['2026-11'],
    });
    const rows = queryIndicatorFile(files['eits/bfs'], query);
    const mainland = rows.filter((row) => row.geographyFips !== '72');
    expect(describeIndicatorRows(files['eits/bfs'], query, mainland)).toEqual([]);
  });

  it('names a listed period that has no row for these columns', () => {
    expect(
      noticesOf('eits/hv', {
        variables: ['ESTIMATE_TOTAL'],
        year: 2000,
        periods: ['2000-Q1', '2000-Q2', '2026-Q3'],
      }),
    ).toEqual(['No row for PERIOD 2000-Q1. ESTIMATE_TOTAL runs 2000-Q2 through 2026-Q3 at us.']);
  });

  it('reads the same for every year, so a call over many gives each text once', () => {
    const variables = ['TOTAL_BA_BA_SA', 'TOTAL_BF_BF4Q'];
    const texts = [2025, 2026].map((year) =>
      noticesOf('eits/bfs', { variables, year }).filter((text) => !text.startsWith('Each row')),
    );
    expect(texts[0]).toEqual(texts[1]);
    expect(texts[0]).toHaveLength(1);
  });
});

describe('indicatorSource', () => {
  it('credits the program and dates the data', () => {
    expect(indicatorSource(files['eits/hv'])).toEqual({
      url: 'https://www.census.gov/econ_getzippedfile/?programCode=HV',
      publisher: 'U.S. Census Bureau',
      program: 'Housing Vacancies and Homeownership',
      year: 2026,
      updated: '2026-10-28',
      last_period: '2026-Q3',
    });
    expect(newestPeriodHint(files['eits/hv'])).toBe('The newest period is 2026-Q3. Use year 2026.');
  });
});
