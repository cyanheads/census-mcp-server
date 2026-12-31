/**
 * @fileoverview The five economic indicator datasets through the tools, on both client surfaces.
 * Values are the published files' own, read 2026-12-31.
 * @module tests/tools/census-indicators.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusGetVariable } from '@/mcp-server/tools/definitions/census-get-variable.tool.js';
import { censusListDatasets } from '@/mcp-server/tools/definitions/census-list-datasets.tool.js';
import { censusListGeographies } from '@/mcp-server/tools/definitions/census-list-geographies.tool.js';
import { censusListPredicateValues } from '@/mcp-server/tools/definitions/census-list-predicate-values.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { censusSearchVariables } from '@/mcp-server/tools/definitions/census-search-variables.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import {
  indicatorCsv,
  indicatorZip,
  READ_ON,
  serveIndicators,
} from '../helpers/indicator-files.js';

let request: ReturnType<typeof serveIndicators>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: READ_ON });
  vi.stubEnv('CENSUS_API_KEY', '');
  initVariableCacheService();
  initCensusApiService();
  request = serveIndicators();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const textOf = (content: ReadonlyArray<object>) =>
  content.map((block) => ('text' in block ? String(block.text) : '')).join('\n');

describe('discovery', () => {
  it.each([
    ['housing starts', 'eits/resconst'],
    ['home sales', 'eits/ressales'],
    ['retail sales', 'eits/marts'],
    ['homeownership', 'eits/hv'],
    ['business applications', 'eits/bfs'],
  ])('finds "%s" among the datasets, with its years', async (filter, dataset) => {
    const result = await runToolContract(censusListDatasets, { filter });
    const { datasets } = result.structuredContent as {
      datasets: { dataset_id: string; available_years: number[] }[];
    };
    const found = datasets.find(({ dataset_id }) => dataset_id === dataset);
    expect(found?.available_years.at(-1)).toBe(2026);
    expect(textOf(result.content)).toContain(`\`${dataset}\``);
  });

  it('lists the levels of a year without a download', async () => {
    const levels = async (dataset: string, year: number) => {
      const result = await runToolContract(censusListGeographies, { dataset, year });
      const { geography_levels } = result.structuredContent as {
        geography_levels: { geography_level: string; requires_parent: boolean }[];
      };
      expect(geography_levels.some((level) => level.requires_parent)).toBe(false);
      return geography_levels.map((level) => level.geography_level);
    };
    expect(await levels('ressales', 1972)).toEqual(['us']);
    expect(await levels('ressales', 1973)).toEqual(['us', 'region']);
    expect(await levels('timeseries/eits/bfs', 2026)).toEqual(['us', 'region', 'state']);
    expect(request).not.toHaveBeenCalled();
  });

  it('searches and looks up columns without a key', async () => {
    const search = await runToolContract(censusSearchVariables, {
      dataset: 'eits/marts',
      query: '44X72_SM_SA',
    });
    expect(search.structuredContent).toMatchObject({
      variables: [{ variable_code: '44X72_SM_SA' }],
    });
    expect(textOf(search.content)).toContain('44X72_SM_SA');
    const lookup = await runToolContract(censusGetVariable, {
      dataset: 'eits/ressales',
      variables: ['sold_median'],
    });
    expect(lookup.structuredContent).toMatchObject({
      variables: [
        {
          variable_code: 'SOLD_MEDIAN',
          label:
            'New Single-family Houses Sold — Median Sales Price (dollars, not seasonally adjusted)',
        },
      ],
    });
  });
});

describe('data', () => {
  it.each([
    ['eits/resconst', 'ASTARTS_TOTAL_SA', '2026-11', 1191, '1,191', 'thousands, seasonally'],
    ['eits/ressales', 'SOLD_MEDIAN', '2026-11', 411800, '411,800', 'dollars, not seasonally'],
    ['eits/marts', '44X72_SM_SA', '2026-11', 748738, '748,738', 'millions of dollars, seasonally'],
    ['eits/hv', 'RATE_HOR', '2026-Q3', 65.5, '65.5', 'percent, not seasonally'],
    ['eits/bfs', 'TOTAL_BA_BA_SA', '2026-11', 513508, '513,508', 'number, seasonally'],
  ])(
    'answers %s with its label, unit and source',
    async (dataset, code, period, estimate, shown, unit) => {
      const result = await runToolContract(censusQueryData, {
        dataset,
        year: 2026,
        geography_level: 'us',
        geography_fips: '1',
        variables: [code],
        predicates: { PERIOD: period },
      });
      expect(result.structuredContent).toMatchObject({
        variable_labels: { [code]: expect.stringContaining(unit) },
        rows: [{ record: { PERIOD: { code: period } }, variables: { [code]: { estimate } } }],
        sources: [
          { program: expect.any(String), updated: expect.any(String), last_period: period },
        ],
      });
      const text = textOf(result.content);
      for (const part of [shown, unit, period]) expect(text).toContain(part);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('renders every field of the source in text', async () => {
    const result = await runToolContract(censusQueryData, {
      dataset: 'resconst',
      year: 2026,
      geography_level: 'us',
      geography_fips: '*',
      variables: ['STARTS_TOTAL'],
    });
    expect(textOf(result.content)).toContain(
      '- [U.S. Census Bureau](<https://www.census.gov/econ_getzippedfile/?programCode=RESCONST>), New Residential Construction, 2026, updated 2026-12-23, data through 2026-11',
    );
  });

  it('downloads and cites one file once for every year', async () => {
    const result = await runToolContract(censusQueryData, {
      dataset: 'eits/resconst',
      years: Array.from({ length: 68 }, (_, i) => 1959 + i),
      geography_level: 'us',
      geography_fips: '*',
      variables: ['ASTARTS_TOTAL_SA'],
    });
    const { rows, sources } = result.structuredContent as {
      rows: { year: number }[];
      sources: unknown[];
    };
    expect(sources).toHaveLength(1);
    expect(textOf(result.content).match(/programCode=RESCONST/g)).toHaveLength(1);
    expect(rows[0]).toMatchObject({ year: 1959, record: { PERIOD: { code: '1959-01' } } });
    expect(rows.at(-1)).toMatchObject({ year: 2026, record: { PERIOD: { code: '2026-11' } } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('names the periods a stopped series has', async () => {
    const result = await runToolContract(censusQueryData, {
      dataset: 'eits/bfs',
      year: 2026,
      geography_level: 'us',
      geography_fips: '1',
      variables: ['TOTAL_BF_BF8Q'],
    });
    const hint = 'TOTAL_BF_BF8Q runs 2004-07 through 2022-12 at us. Use a year in that range.';
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'no_data', recovery: { hint } } },
    });
    expect(textOf(result.content)).toContain(hint);
  });

  it('ranks states on one month, and suggests the newest when none is picked', async () => {
    const input = {
      dataset: 'eits/bfs',
      year: 2026,
      geography_level: 'state',
      variables: ['TOTAL_BA_BA_SA'],
    };
    const ranked = await runToolContract(censusCompareGeographies, {
      ...input,
      predicates: { PERIOD: '2026-11' },
    });
    expect(ranked.structuredContent).toMatchObject({ totalCount: 52 });
    const { rows } = ranked.structuredContent as {
      rows: { geography_name: string; variables: Record<string, { estimate: number }> }[];
    };
    expect(
      rows.slice(0, 3).map((r) => [r.geography_name, r.variables.TOTAL_BA_BA_SA?.estimate]),
    ).toEqual([
      ['Florida', 60948],
      ['Texas', 49159],
      ['California', 47007],
    ]);
    const open = await runToolContract(censusCompareGeographies, input);
    expect(open.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'ambiguous_rows',
          recovery: { hint: expect.stringContaining('e.g. {"PERIOD": "2026-11"}') },
        },
      },
    });
    expect(textOf(open.content)).toContain('e.g. {"PERIOD": "2026-11"}');
  });
});

interface Outcome {
  error?: {
    message: string;
    data: { reason: string; recovery?: { hint: string } } & Record<string, unknown>;
  };
  notice?: string;
  rows: {
    geography_geoid: string;
    geography_name: string;
    record: Record<string, { code: string; label: string }>;
    variables: Record<string, Record<string, unknown>>;
    year?: number;
  }[];
  sources?: unknown[];
  totalCount?: number;
  year?: number;
  years?: number[];
}

/** One call's structured answer beside its text, which must say all of it too. */
async function call(tool: Parameters<typeof runToolContract>[0], input: Record<string, unknown>) {
  const result = await runToolContract(tool, input);
  return { ...(result.structuredContent as unknown as Outcome), text: textOf(result.content) };
}

/** `[period, estimate]` of each row for one column. */
const seriesOf = ({ rows }: Outcome, code: string) =>
  rows.map((row) => [row.record.PERIOD?.code, row.variables[code]?.estimate]);

const occurrences = (text: string | undefined, part: string) => (text ?? '').split(part).length - 1;

describe('the years a query reads', () => {
  const starts = {
    dataset: 'eits/resconst',
    geography_level: 'us',
    geography_fips: '1',
    variables: ['ASTARTS_TOTAL_SA'],
  };

  it('answers an omitted year with the year of the newest period', async () => {
    const answer = await call(censusQueryData, starts);
    expect(answer).toMatchObject({ year: 2026, totalCount: 11 });
    expect(answer.years).toBeUndefined();
    expect(seriesOf(answer, 'ASTARTS_TOTAL_SA').at(-1)).toEqual(['2026-11', 1191]);
    expect(answer.notice).toBe(
      'Each row is one month, named in record.PERIOD. Set predicates {"PERIOD": "YYYY-MM"} to keep one. ASTARTS_TOTAL_SA is an annual rate: the total a year would reach at that month\'s pace. Don\'t add months or read one as that month\'s count. STARTS_TOTAL is the month\'s own count, not seasonally adjusted.',
    );
    expect(answer.text).toContain(answer.notice);
  });

  it('keeps last year in January, when the registry lists the new one and the file does not', async () => {
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'));
    expect(await call(censusQueryData, starts)).toMatchObject({ year: 2026, totalCount: 11 });
    const early = await call(censusQueryData, { ...starts, year: 2027 });
    expect(early.error).toMatchObject({
      message: 'No data returned for us in eits/resconst (2027).',
      data: {
        reason: 'no_data',
        recovery: { hint: 'The newest period is 2026-11. Use year 2026.' },
      },
    });
    const both = await call(censusQueryData, { ...starts, years: [2026, 2027] });
    expect(both).toMatchObject({ year: 2026, years: [2026, 2027], totalCount: 11 });
    expect(both.notice).toContain(
      'No data returned for us in eits/resconst (2027). For 2027: The newest period is 2026-11. Use year 2026.',
    );
  });

  it('moves to the new year with the first file that holds a month of it', async () => {
    vi.setSystemTime(new Date('2027-02-20T12:00:00Z'));
    const csv = `${indicatorCsv('eits/resconst')}817,4,1,0,1,1,1234\r\n`.replace(
      '\r\n816,Dec-2026\r\n',
      '\r\n816,Dec-2026\r\n817,Jan-2027\r\n',
    );
    request.mockResolvedValueOnce(new Response(new Uint8Array(indicatorZip('eits/resconst', csv))));
    const answer = await call(censusQueryData, starts);
    expect(answer).toMatchObject({ year: 2027, totalCount: 1 });
    expect(seriesOf(answer, 'ASTARTS_TOTAL_SA')).toEqual([['2027-01', 1234]]);
  });

  it('reads the year PERIOD names', async () => {
    const answer = await call(censusQueryData, { ...starts, predicates: { period: 'March 2019' } });
    expect(answer).toMatchObject({ year: 2019, totalCount: 1 });
    expect(answer.years).toBeUndefined();
    expect(answer.rows[0]?.year).toBeUndefined();
    expect(seriesOf(answer, 'ASTARTS_TOTAL_SA')).toEqual([['2019-03', 1191]]);
    expect(answer.notice).not.toContain('Each row is one month');
  });

  it('compares a month with the year before in one call', async () => {
    const answer = await call(censusQueryData, {
      ...starts,
      variables: ['STARTS_TOTAL'],
      predicates: { PERIOD: ['2026-11', '2025-11'] },
    });
    expect(answer).toMatchObject({
      year: 2026,
      years: [2025, 2026],
      totalCount: 2,
      rows: [{ year: 2025 }, { year: 2026 }],
    });
    expect(seriesOf(answer, 'STARTS_TOTAL')).toEqual([
      ['2025-11', 100.9],
      ['2026-11', 90.6],
    ]);
    expect(answer.sources).toHaveLength(1);
    expect(answer.notice).toBeUndefined();
    expect(answer.text).toContain('**Requested years:** 2025, 2026');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('pages a list of periods over two years', async () => {
    const input = {
      ...starts,
      geography_level: 'region',
      geography_fips: '*',
      variables: ['STARTS_TOTAL'],
      predicates: { PERIOD: ['2025-11', '2026-10', '2026-11'] },
      limit: 5,
    };
    const first = await call(censusQueryData, input);
    expect(first).toMatchObject({ totalCount: 12, nextOffset: 5, truncated: true });
    expect(first.rows.map((row) => [row.geography_geoid, row.record.PERIOD?.code])).toEqual([
      ['1', '2025-11'],
      ['2', '2025-11'],
      ['3', '2025-11'],
      ['4', '2025-11'],
      ['1', '2026-10'],
    ]);
    // A ranking holds one period, so the paging advice doesn't offer it for three.
    expect(first.notice).not.toContain('census_compare_geographies');
    const last = await call(censusQueryData, { ...input, offset: 10 });
    expect(last.rows.map((row) => [row.geography_geoid, row.record.PERIOD?.code])).toEqual([
      ['4', '2026-10'],
      ['4', '2026-11'],
    ]);
    const past = await call(censusQueryData, { ...input, offset: 12 });
    expect(past).toMatchObject({ totalCount: 12, rows: [] });
    expect(past.notice).toContain('offset 12 is past the last of the 12 rows');
  });

  it.each([
    [
      { year: 2026, predicates: { PERIOD: '2019-03' } },
      'PERIOD 2019-03 is outside year 2026.',
      'PERIOD already names its year. Omit year, or use a PERIOD inside it.',
    ],
    [
      { years: [2025, 2026], predicates: { PERIOD: ['2019-03', '2026-11'] } },
      'PERIOD 2019-03 is outside years 2025-2026.',
      'PERIOD already names its year. Omit years, or use a PERIOD inside them.',
    ],
  ])('refuses a PERIOD outside the years given', async (selector, message, hint) => {
    const { error, text } = await call(censusQueryData, { ...starts, ...selector });
    expect(error).toMatchObject({
      message,
      data: { reason: 'invalid_year_selector', recovery: { hint } },
    });
    for (const part of [message, hint]) expect(text).toContain(part);
  });

  it('keeps only the years of a list that hold a named period', async () => {
    const answer = await call(censusQueryData, {
      ...starts,
      years: [2019, 2025, 2026],
      predicates: { PERIOD: '2026-11' },
    });
    expect(answer).toMatchObject({ year: 2026, years: [2019, 2025, 2026], totalCount: 1 });
    expect(answer.notice).not.toContain('No data');
  });

  it('refuses a year or a scope no file is needed to judge before downloading one', async () => {
    const old = await call(censusQueryData, { ...starts, year: 1958 });
    expect(old.error?.data).toMatchObject({
      reason: 'year_not_available',
      recovery: { hint: 'Retry with a year this dataset serves: 1959-2026.' },
    });
    const { error } = await call(censusQueryData, {
      dataset: 'eits/resconst',
      variables: ['STARTS_TOTAL'],
    });
    expect(error?.data.reason).toBe('geography_scope_required');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('what a query says of its rows', () => {
  it('names a listed period the file lacks once, whatever the years', async () => {
    const answer = await call(censusQueryData, {
      dataset: 'eits/resconst',
      geography_level: 'us',
      geography_fips: '1',
      variables: ['STARTS_TOTAL'],
      predicates: { PERIOD: ['2025-11', '2026-11', '2026-12'] },
    });
    expect(answer.notice).toBe(
      'No row for PERIOD "2026-12": eits/resconst has 1959-01 through 2026-11, as YYYY-MM.',
    );
  });

  it('gives each notice and each gap of many years once', async () => {
    const answer = await call(censusQueryData, {
      dataset: 'eits/hv',
      years: Array.from({ length: 71 }, (_, i) => 1956 + i),
      geography_level: 'us',
      geography_fips: '1',
      variables: ['RATE_HOR'],
    });
    expect(answer.sources).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(answer.notice?.length).toBeLessThan(900);
    expect(answer.notice).toContain('No data returned for us in eits/hv (1956-1964, 1966-1971, ');
    expect(occurrences(answer.notice, 'No data returned')).toBe(1);
    expect(occurrences(answer.notice, 'RATE_HOR runs 1965-Q1 through 2026-Q3 at us.')).toBe(1);
    expect(occurrences(answer.notice, 'Each row is one quarter')).toBe(1);
  });

  it('gives one message and one hint when every year fails alike', async () => {
    const { error, text } = await call(censusQueryData, {
      dataset: 'eits/hv',
      years: [2024, 2025, 2026],
      geography_level: 'us',
      geography_fips: '01',
      variables: ['RATE_HOR'],
    });
    expect(error).toMatchObject({
      message: 'No data returned for us in eits/hv (2024-2026).',
      data: {
        reason: 'no_data',
        recovery: { hint: 'For 2024-2026: eits/hv takes "1" (United States) at us, or "*".' },
      },
    });
    expect(occurrences(text, 'No data returned')).toBe(1);
  });

  it('explains each kind of null once over years that lack different columns', async () => {
    const answer = await call(censusQueryData, {
      dataset: 'eits/bfs',
      years: [2022, 2023, 2026],
      geography_level: 'state',
      geography_fips: '48,72',
      variables: ['TOTAL_BA_BA_SA', 'TOTAL_BF_BF4Q', 'TOTAL_BF_BF8Q'],
    });
    expect(occurrences(answer.notice, 'no figures for Puerto Rico')).toBe(1);
    expect(occurrences(answer.notice, 'TOTAL_BF_BF8Q is published for')).toBe(1);
    expect(answer.notice).toContain(
      '2022-2023, 2026: TOTAL_BF_BF4Q and TOTAL_BF_BF8Q have no figures for Puerto Rico and read null there.',
    );
    expect(answer.notice).toContain(
      'TOTAL_BF_BF8Q is published for 2004-07 through 2022-12 in Texas. Rows outside that read null. 2026: TOTAL_BF_BF4Q is published for 2004-07 through 2023-12 in Texas.',
    );
  });

  it('says once that no year has a code, and fails the call', async () => {
    const { error, text } = await call(censusQueryData, {
      dataset: 'eits/bfs',
      years: [2022, 2023, 2025, 2026],
      geography_level: 'state',
      geography_fips: '*',
      variables: ['TOTAL_BA_BA_SA', 'NAICS23_BA_BA_SA', 'NOPE'],
    });
    expect(error).toMatchObject({
      message: 'Unknown variables at state in eits/bfs: NAICS23_BA_BA_SA, NOPE.',
      data: {
        reason: 'variable_not_found',
        missingCodes: ['NAICS23_BA_BA_SA', 'NOPE'],
        recovery: {
          hint: 'NAICS23_BA_BA_SA is published only at us. Use census_search_variables with this dataset to find published column names.',
        },
      },
    });
    expect(occurrences(text, 'Unknown variables')).toBe(1);
  });

  it.each([{ year: 2026 }, { years: [2025, 2026] }])(
    'has no table for group, in %j',
    async (when) => {
      const { error, text } = await call(censusQueryData, {
        dataset: 'eits/hv',
        ...when,
        geography_level: 'us',
        geography_fips: '1',
        group: 'RATE',
      });
      expect(error).toMatchObject({
        message: 'eits/hv has individual columns and no table groups.',
        data: {
          reason: 'variable_not_found',
          recovery: {
            hint: 'Omit group and use census_search_variables to choose individual columns.',
          },
        },
      });
      expect(occurrences(text, 'no table groups')).toBe(1);
    },
  );

  it.each([{ year: 2026 }, { years: [2025, 2026] }])(
    'lists the levels it has in place of another, in %j',
    async (when) => {
      const { error } = await call(censusQueryData, {
        dataset: 'eits/hv',
        ...when,
        geography_level: 'state',
        geography_fips: '*',
        variables: ['RATE_HOR'],
      });
      expect(error?.data.reason).toBe('geography_not_supported');
      expect(occurrences(error?.message, 'Available levels: us, region.')).toBe(1);
    },
  );

  it('names the codes of a level in place of one it lacks', async () => {
    const at = (geography_level: string, geography_fips: string) =>
      call(censusQueryData, {
        dataset: 'eits/bfs',
        geography_level,
        geography_fips,
        variables: ['TOTAL_BA_BA_SA'],
        predicates: { PERIOD: '2026-11' },
      });
    expect((await at('region', '01')).error?.data).toMatchObject({
      reason: 'no_data',
      recovery: {
        hint: 'eits/bfs takes "1" (Northeast Region), "2" (Midwest Region), "3" (South Region), and "4" (West Region) at region, or "*".',
      },
    });
    const guam = (await at('state', '66')).error?.data.recovery?.hint;
    expect(guam).toMatch(/Guam/);
    expect(guam).not.toContain('census_list_predicate_values');
    const some = await at('state', '48,72,99');
    expect(some.rows.map((row) => row.geography_name)).toEqual(['Texas', 'Puerto Rico']);
    expect(some.notice).toContain(
      'No row came back for 1 of the 3 geography_fips codes: 99. Use one of the 52 two-digit state codes eits/bfs publishes,',
    );
  });

  it('says a listed geography has no figures for the columns asked', async () => {
    const answer = await call(censusQueryData, {
      dataset: 'eits/bfs',
      geography_level: 'state',
      geography_fips: '48,72',
      variables: ['TOTAL_BF_PBF4Q'],
      predicates: { PERIOD: '2026-11' },
    });
    expect(answer.rows.map((row) => row.variables.TOTAL_BF_PBF4Q?.estimate)).toEqual([2385]);
    expect(answer.notice).toBe(
      'No row came back for 1 of the 2 geography_fips codes: 72. TOTAL_BF_PBF4Q has no figures for Puerto Rico.',
    );
  });

  it('orders months by a value within each year', async () => {
    const answer = await call(censusQueryData, {
      dataset: 'eits/resconst',
      geography_level: 'nation',
      geography_fips: '*',
      variables: ['ASTARTS_TOTAL_SA', 'PERIOD'],
      sort_by: 'astarts_total_sa',
    });
    expect(seriesOf(answer, 'ASTARTS_TOTAL_SA').slice(0, 3)).toEqual([
      ['2026-03', 1522],
      ['2026-06', 1439],
      ['2026-04', 1414],
    ]);
    expect(answer.rows[0]?.variables.PERIOD).toMatchObject({ estimate: null, value: '2026-03' });
    expect(answer.notice).toContain('Months are ordered by ASTARTS_TOTAL_SA descending');
    const one = await call(censusQueryData, {
      dataset: 'eits/hv',
      geography_level: 'us',
      geography_fips: '*',
      variables: ['RATE_HOR'],
      predicates: { PERIOD: '2026-Q3' },
      sort_by: 'RATE_HOR',
    });
    expect(one.notice).toContain('one row per year, so there are no quarters to order');
  });

  it('counts its own limit, and no API columns, for too many codes', async () => {
    const search = await runToolContract(censusSearchVariables, {
      dataset: 'eits/bfs',
      query: 'applications',
      limit: 49,
    });
    const { variables } = search.structuredContent as { variables: { variable_code: string }[] };
    const codes = variables.map((variable) => variable.variable_code);
    expect(codes).toHaveLength(49);
    const { error, text } = await call(censusQueryData, {
      dataset: 'eits/bfs',
      geography_level: 'us',
      geography_fips: '1',
      variables: codes,
    });
    expect(error).toMatchObject({
      message: '49 variable codes requested, but one eits/bfs call carries at most 48.',
      data: {
        reason: 'too_many_variables',
        maxVariables: 48,
        recovery: { hint: 'Split the codes across calls of at most 48 each.' },
      },
    });
    expect(text).not.toContain('Census API accepts');
    const most = await call(censusQueryData, {
      dataset: 'eits/bfs',
      geography_level: 'us',
      geography_fips: '1',
      variables: codes.slice(0, 48),
    });
    expect(Object.keys(most.rows[0]?.variables ?? {})).toHaveLength(48);
  });

  it('refuses every other predicate once, before a download', async () => {
    const { error, text } = await call(censusQueryData, {
      dataset: 'eits/resconst',
      years: [2025, 2026],
      geography_level: 'us',
      geography_fips: '1',
      variables: ['STARTS_TOTAL'],
      predicates: { time: '2026-11' },
    });
    expect(error).toMatchObject({
      message: 'eits/resconst accepts only PERIOD in predicates.',
      data: { reason: 'predicate_not_supported' },
    });
    expect(occurrences(text, 'accepts only PERIOD')).toBe(1);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('comparisons', () => {
  const states = {
    dataset: 'eits/bfs',
    geography_level: 'state',
    variables: ['TOTAL_BA_BA_SA'],
  };

  it('reads the year of PERIOD, and without one the newest', async () => {
    const past = await call(censusCompareGeographies, {
      ...states,
      predicates: { PERIOD: '2004-07' },
      limit: 1,
    });
    expect(past).toMatchObject({ year: 2004, totalCount: 52 });
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'));
    const open = await call(censusCompareGeographies, states);
    expect(open.error).toMatchObject({
      message: expect.stringContaining('eits/bfs (2026) returned 2 rows for each state'),
      data: {
        reason: 'ambiguous_rows',
        recovery: { hint: expect.stringContaining('e.g. {"PERIOD": "2026-11"}') },
      },
    });
    const conflict = await call(censusCompareGeographies, {
      ...states,
      year: 2026,
      predicates: { PERIOD: '2025-11' },
    });
    expect(conflict.error).toMatchObject({
      message: 'PERIOD 2025-11 is outside year 2026.',
      data: { reason: 'invalid_year_selector' },
    });
  });

  it('ranks states on a share of all applications', async () => {
    const answer = await call(censusCompareGeographies, {
      ...states,
      variables: ['TOTAL_BA_HBA_SA'],
      denominator: 'TOTAL_BA_BA_SA',
      predicates: { PERIOD: '2026-11' },
      geographies: ['Delaware', 'TX', '72'],
    });
    expect(answer.totalCount).toBe(3);
    const delaware = answer.rows.find((row) => row.geography_geoid === '10');
    // 1,773 of 4,884
    expect(delaware).toMatchObject({
      share: { percent: expect.closeTo(36.3022, 3) },
      record: { PERIOD: { code: '2026-11', label: 'November 2026' } },
    });
    expect(answer.notice).toBeUndefined();
  });

  it('ranks regions and names the annual rate', async () => {
    const answer = await call(censusCompareGeographies, {
      dataset: 'resconst',
      geography_level: 'regions',
      variables: ['ASTARTS_TOTAL_SA'],
      predicates: { PERIOD: '2026-11' },
    });
    expect(
      answer.rows.map((r) => [r.geography_name, r.variables.ASTARTS_TOTAL_SA?.estimate]),
    ).toEqual([
      ['South Region', 561],
      ['West Region', 278],
      ['Midwest Region', 197],
      ['Northeast Region', 155],
    ]);
    expect(answer.notice).toContain('ASTARTS_TOTAL_SA is an annual rate');
    expect(answer.text).toContain('data through 2026-11');
  });

  it('says why an entry has no row', async () => {
    const formations = {
      ...states,
      variables: ['TOTAL_BF_PBF4Q'],
      predicates: { PERIOD: '2026-11' },
    };
    const some = await call(censusCompareGeographies, {
      ...formations,
      geographies: ['Texas', 'PR', 'Atlantis'],
    });
    expect(some.rows.map((row) => row.geography_name)).toEqual(['Texas']);
    expect(some.notice).toBe(
      'No state matched 2 of the requested geographies: "PR", "Atlantis". TOTAL_BF_PBF4Q has no figures for Puerto Rico. Use the two-digit code or full name of one of the 52 state rows eits/bfs publishes, or omit geographies for all of them.',
    );
    const none = await call(censusCompareGeographies, { ...formations, geographies: ['72'] });
    expect(none.error?.data).toMatchObject({
      reason: 'no_data',
      recovery: { hint: 'TOTAL_BF_PBF4Q has no figures for Puerto Rico.' },
    });
    const region = await call(censusCompareGeographies, {
      ...formations,
      geography_level: 'region',
      geographies: ['5'],
    });
    expect(region.error?.data.recovery?.hint).toBe(
      'eits/bfs takes "1" (Northeast Region), "2" (Midwest Region), "3" (South Region), and "4" (West Region) at region, by code or full name.',
    );
  });

  it('names the span of a series that ended before the period', async () => {
    const { error } = await call(censusCompareGeographies, {
      ...states,
      variables: ['TOTAL_BF_BF8Q'],
      predicates: { PERIOD: '2026-11' },
    });
    expect(error?.data).toMatchObject({
      reason: 'no_data',
      recovery: {
        hint: 'TOTAL_BF_BF8Q runs 2004-07 through 2022-12 at state. TOTAL_BF_BF8Q has no figures for Puerto Rico. Use a PERIOD in that range.',
      },
    });
  });

  it('counts its own limit beside a denominator', async () => {
    const search = await runToolContract(censusSearchVariables, {
      dataset: 'eits/bfs',
      query: 'applications',
      limit: 48,
    });
    const { variables } = search.structuredContent as { variables: { variable_code: string }[] };
    const codes = variables.map((variable) => variable.variable_code);
    const { error, text } = await call(censusCompareGeographies, {
      dataset: 'eits/bfs',
      geography_level: 'us',
      variables: codes,
      denominator: 'TOTAL_BF_PBF4Q',
      predicates: { PERIOD: '2026-11' },
    });
    expect(error).toMatchObject({
      message:
        '48 variable codes requested besides the denominator TOTAL_BF_PBF4Q, but one eits/bfs call carries at most 47 beside it.',
      data: { reason: 'too_many_variables', maxVariables: 47 },
    });
    expect(text).not.toContain('Census API accepts');
  });
});

describe('census_list_predicate_values on PERIOD', () => {
  interface Listing extends Pick<Outcome, 'error' | 'notice' | 'totalCount' | 'year'> {
    geography_level?: string;
    source?: string;
    values: { code: string; label: string }[];
  }
  const list = async (input: Record<string, unknown>) => {
    const result = await runToolContract(censusListPredicateValues, {
      predicate: 'PERIOD',
      ...input,
    } as Parameters<typeof runToolContract<typeof censusListPredicateValues>>[1]);
    return {
      ...(result.structuredContent as unknown as Listing),
      text: textOf(result.content),
    };
  };

  it('lists the periods with data from the file, without a key', async () => {
    const answer = await list({ dataset: 'eits/hv', predicate: 'period' });
    expect(answer).toMatchObject({
      year: 2026,
      source: 'published_file',
      geography_level: 'us',
      totalCount: 3,
      values: [
        { code: '2026-Q1', label: 'Q1 2026' },
        { code: '2026-Q2', label: 'Q2 2026' },
        { code: '2026-Q3', label: 'Q3 2026' },
      ],
    });
    expect(answer.notice).toBe(
      'These are the quarters of 2026 with data at geography level "us". The file runs 1956-Q1 through 2026-Q3, and a column can start later or stop sooner. Set year to list another year\'s.',
    );
    expect(answer.text).toContain('- **`2026-Q3`** — Q3 2026');
    expect(answer.text).toContain(answer.notice);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reads a level by its common name, and narrows by query', async () => {
    const answer = await list({ dataset: 'bfs', geography_level: 'states', query: 'nov' });
    expect(answer).toMatchObject({
      geography_level: 'state',
      values: [{ code: '2026-11', label: 'November 2026' }],
    });
    const refused = await list({ dataset: 'eits/hv', geography_level: 'state' });
    expect(refused.error).toMatchObject({
      message: expect.stringContaining('Available levels: us, region.'),
      data: { reason: 'geography_not_supported' },
    });
    const early = await list({ dataset: 'eits/ressales', year: 1963, geography_level: 'region' });
    expect(early.error?.data.reason).toBe('geography_not_supported');
  });

  it('points a year with no period yet at the newest', async () => {
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'));
    expect(await list({ dataset: 'eits/resconst' })).toMatchObject({ year: 2026, totalCount: 11 });
    const early = await list({ dataset: 'eits/resconst', year: 2027 });
    expect(early.error).toMatchObject({
      message: 'PERIOD returned no codes in eits/resconst (2027).',
      data: {
        reason: 'no_values',
        recovery: { hint: 'The newest period is 2026-11. Use year 2026.' },
      },
    });
    expect(early.text).toContain('Use year 2026.');
  });

  it('has no list for a measure', async () => {
    const answer = await list({ dataset: 'eits/hv', predicate: 'RATE_HOR' });
    expect(answer.error?.data.reason).toBe('not_a_filter_dimension');
  });
});

it('echoes the year with data from every discovery tool in January', async () => {
  vi.setSystemTime(new Date('2027-01-05T12:00:00Z'));
  const answers = await Promise.all([
    runToolContract(censusSearchVariables, {
      dataset: 'eits/hv',
      query: 'homeownership rate',
      limit: 2,
    }),
    runToolContract(censusGetVariable, { dataset: 'eits/hv', variables: ['RATE_HOR', 'PERIOD'] }),
    runToolContract(censusListGeographies, { dataset: 'eits/hv' }),
  ]);
  for (const { structuredContent } of answers)
    expect(structuredContent).toMatchObject({ year: 2026 });
  expect(answers[0].structuredContent).toMatchObject({
    variables: [{ variable_code: 'RATE_HOR' }, { variable_code: 'RATE_SAHOR_SA' }],
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([
  ['census_query_data', censusQueryData],
  ['census_compare_geographies', censusCompareGeographies],
] as const)('sends a ucgid call to the standard inputs in %s', async (_, tool) => {
  const { error } = await call(tool, {
    dataset: 'eits/bfs',
    ucgid: 'pseudo(0100000US$0400000)',
    variables: ['TOTAL_BA_BA'],
  });
  expect(error?.data).toMatchObject({
    reason: 'ucgid_not_supported',
    recovery: {
      hint: 'Use geography_level and the standard geography inputs. No year of eits/bfs takes ucgid.',
    },
  });
});
