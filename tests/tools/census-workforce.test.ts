/**
 * @fileoverview Quarterly Workforce Indicators through the data and discovery tools, against
 * captured upstream responses. The request, names, statuses and reasons themselves are tested with
 * the service, so these cover what each handler passes on and what a caller reads.
 * @module tests/tools/census-workforce.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusListPredicateValues } from '@/mcp-server/tools/definitions/census-list-predicate-values.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { censusSearchVariables } from '@/mcp-server/tools/definitions/census-search-variables.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import { captured, dataRequests, stubWorkforceUpstream } from '../helpers/workforce-upstream.js';

const dataset = 'timeseries/qwi/sa';
const METRO = 'metropolitan statistical area/micropolitan statistical area';
const NOTHING = () => new Response(null, { status: 204 });

beforeEach(() => {
  vi.stubEnv('CENSUS_API_KEY', 'fake');
  initCensusApiService();
  initVariableCacheService();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Orleans Parish restaurants, private employers, every quarter of 2025. */
const orleans = {
  dataset,
  geography_level: 'county',
  geography_fips: '071',
  parent_fips: '22',
  variables: ['EmpEnd'],
  predicates: { industry: '722', ownercode: 'A05' },
};
const quarter = (code: string) => ({ ...orleans.predicates, quarter: code });

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => block.text ?? '').join('\n');

type Input = Record<string, unknown>;
async function read(
  tool: Parameters<typeof runToolContract>[0],
  input: Input,
): Promise<{ out: Record<string, any>; text: string; notice: string }> {
  const result = await runToolContract(tool, input);
  const out = result.structuredContent as Record<string, any>;
  return { out, text: textOf(result), notice: String(out.notice ?? '') };
}
const query = (input: Input = {}) => read(censusQueryData, { ...orleans, ...input });
const compare = (input: Input) => read(censusCompareGeographies, { dataset, ...input });
const list = (input: Input) => read(censusListPredicateValues, { dataset, ...input });
const errorOf = ({ out }: { out: Record<string, any> }) => ({
  reason: out.error?.data?.reason,
  message: out.error?.message,
  hint: out.error?.data?.recovery?.hint,
});

describe('optional workforce lookups', () => {
  it.each([
    ['204', NOTHING],
    ['header only', () => Response.json([['NAME', 'state', 'county']])],
    [
      'no usable name',
      () =>
        Response.json([
          ['NAME', 'state', 'county'],
          [' ', '22', '071'],
        ]),
    ],
    [
      'invalid code',
      () =>
        Response.json([
          ['NAME', 'state', 'county'],
          ['Orleans Parish, Louisiana', '22', '???'],
        ]),
    ],
  ] as const)('retries a county directory with %s on the next tool call', async (_, empty) => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const upstream = fetch;
    let attempts = 0;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) =>
      new URL(input).pathname.endsWith('/geoinfo') && ++attempts === 1
        ? empty()
        : upstream(input, init),
    );
    const first = await query({ predicates: quarter('4'), years: [2024, 2025] });
    expect(attempts).toBe(1);
    expect(first.out.rows[0].geography_name).toBe('22071');
    expect(first.notice).toContain('names of these geographies could not be read');
    expect(first.text).toContain('names of these geographies could not be read');
    const second = await compare({
      geography_level: 'county',
      within: '22',
      variables: ['EmpEnd'],
      predicates: quarter('4'),
    });
    expect(second.out.rows[0].geography_name).toBe('Orleans Parish, Louisiana');
    expect(second.text).toContain('Orleans Parish, Louisiana');
    expect((await query({ predicates: quarter('4') })).out.rows[0].geography_name).toBe(
      'Orleans Parish, Louisiana',
    );
    expect(attempts).toBe(2);
  });

  it('preserves no_data when a history has no usable record', async () => {
    stubWorkforceUpstream(NOTHING);
    const result = await query({
      geography_level: 'state',
      geography_fips: '26',
      parent_fips: undefined,
      predicates: {},
    });
    expect(errorOf(result).reason).toBe('no_data');
    expect(errorOf(result).hint).toContain('quarters for Michigan (26) could not be read');
    expect(result.text).toContain('quarters for Michigan (26) could not be read');
  });

  const predicates = {
    industry: '999999',
    ownercode: 'A05',
    sex: '0',
    agegrp: 'A00',
    firmage: '0',
    firmsize: '0',
    quarter: '4',
  };

  it.each([200, 500])(
    'bounds stalled HTTP %i bodies across labels and explanations',
    async (status) => {
      vi.useFakeTimers();
      stubWorkforceUpstream((url) =>
        url.searchParams.getAll('industry').includes('722')
          ? captured.orleansFoodPrivate2025Q4
          : NOTHING(),
      );
      const upstream = fetch;
      const pending: AbortSignal[] = [];
      vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
        if (new URL(input).hostname !== 'lehd.ces.census.gov') return upstream(input, init);
        const signal = init.signal;
        if (!signal) throw new Error('Missing signal');
        pending.push(signal);
        return new Response(
          new ReadableStream({
            start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
          }),
          { status },
        );
      });
      const calls = Promise.all([
        query({ predicates: { ...predicates, industry: ['722', '999999'] } }),
        query({ predicates }),
        compare({ geography_level: 'county', within: '22', variables: ['EmpEnd'], predicates }),
      ]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pending.length).toBeGreaterThan(0);
      expect(pending.every((signal) => signal.aborted)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      const [matched, ...empty] = await calls;
      expect(matched.out.rows[0].variables.EmpEnd.estimate).toBe(26242);
      expect(matched.out.rows[0].record.industry).toEqual({ code: '722', label: '722' });
      expect(matched.notice).toContain('could not be read');
      expect(matched.text).toContain('26,242');
      expect(matched.text).toContain('could not be read');
      for (const result of empty) {
        expect(errorOf(result).reason).toBe('no_data');
        expect(errorOf(result).hint).toContain(
          'Five- and six-digit industries are published for states only',
        );
        expect(result.text).toContain(
          'Five- and six-digit industries are published for states only',
        );
        expect(errorOf(result).hint).not.toContain('Use "9999"');
        expect(result.text).not.toContain('Use "9999"');
      }
    },
  );

  it('preserves Michigan published quarters after a 15 s data stall in query and compare (#226)', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const range =
      'Michigan (26) is published from 2000-Q3 through 2021-Q3. Choose a quarter in that range.';

    for (const runCase of [
      () =>
        query({
          geography_level: 'state',
          geography_fips: '26',
          parent_fips: undefined,
          predicates: { quarter: '4' },
        }),
      () =>
        compare({
          geography_level: 'county',
          within: '26',
          variables: ['EmpEnd'],
          predicates: { quarter: '4' },
        }),
    ]) {
      initCensusApiService();
      initVariableCacheService();
      const requests = stubWorkforceUpstream((url) =>
        url.searchParams.get('time')?.startsWith('from ') ? captured.michiganPeriod : NOTHING(),
      );
      const upstream = fetch;
      let stalled = false;
      vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const isData =
          url.pathname === '/data/timeseries/qwi/sa' &&
          !url.searchParams.get('time')?.startsWith('from ');
        if (isData && !stalled) {
          stalled = true;
          requests.push(url);
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return upstream(input, init);
      });

      const pending = runCase();
      await vi.advanceTimersByTimeAsync(16_000);
      const result = await pending;
      expect(errorOf(result).reason).toBe('no_data');
      expect(errorOf(result).hint).toBe(range);
      expect(result.text).toContain(range);
      expect(
        dataRequests(requests).filter((url) => url.searchParams.get('time')?.startsWith('from ')),
      ).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('preserves Michigan published quarters across years 2003-2025 when year 2010 stalls once (#226)', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const years = Array.from({ length: 23 }, (_, i) => 2003 + i);
    const requests = stubWorkforceUpstream((url) => {
      const time = url.searchParams.get('time') ?? '';
      if (time.startsWith('from ')) return captured.michiganPeriod;
      const year = Number(time);
      if (year >= 2003 && year <= 2021) {
        return [
          ['EmpEnd', 'sEmpEnd', 'time', 'state'],
          ['4000000', '1', `${year}-Q3`, '26'],
        ];
      }
      return NOTHING();
    });
    const upstream = fetch;
    let stalled2010 = false;
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (
        url.pathname === '/data/timeseries/qwi/sa' &&
        url.searchParams.get('time') === '2010' &&
        !stalled2010
      ) {
        stalled2010 = true;
        requests.push(url);
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return upstream(input, init);
    });

    const pending = query({
      years,
      geography_level: 'state',
      geography_fips: '26',
      parent_fips: undefined,
      predicates: {},
    });
    await vi.advanceTimersByTimeAsync(16_000);
    const result = await pending;
    const range =
      'Michigan (26) is published from 2000-Q3 through 2021-Q3. Choose a quarter in that range.';
    expect(result.out.rows).toHaveLength(19);
    expect(result.notice).toContain(`For 2022-2025: ${range}`);
    expect(result.text).toContain(`For 2022-2025: ${range}`);
    expect(
      dataRequests(requests).filter((url) => url.searchParams.get('time')?.startsWith('from ')),
    ).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('census_query_data', () => {
  it('checks for repeated GEOIDs before slicing the first quarter onto its own page', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025);
    const { out, notice, text } = await query({ limit: 1 });
    expect(out.totalCount).toBe(4);
    expect(notice).toContain('offset: 1');
    expect(notice).not.toContain('use census_compare_geographies');
    expect(text).not.toContain('use census_compare_geographies');
  });

  it.each(['firmage', 'firmsize'])(
    'advises private ownership only where %s needs it',
    async (dimension) => {
      const args = {
        geography_level: 'state',
        geography_fips: '22',
        parent_fips: undefined,
        variables: ['EmpEnd', 'ownercode', dimension],
      };
      const header = ['EmpEnd', 'sEmpEnd', 'time', 'ownercode', dimension, 'state'];
      const total = ['12', '1', '2024-Q4', 'A00', '0', '22'];
      const privateRow = ['5', '1', '2024-Q4', 'A05', '1', '22'];
      stubWorkforceUpstream(() => [header, total, privateRow]);
      for (const predicates of [
        { quarter: '4' },
        { quarter: '4', ownercode: '*' },
        { quarter: '4', ownercode: ['A00', 'A05'] },
      ]) {
        const { out, notice, text } = await query({ ...args, year: 2024, predicates });
        expect(out.rows[1].record.ownercode.code).toBe('A05');
        expect(notice).not.toContain('add ownercode');
        expect(text).not.toContain('add ownercode');
      }
      stubWorkforceUpstream(() => [header, total]);
      for (const ownercode of ['A00', ['A00', 'A01']]) {
        const { notice, text } = await query({
          ...args,
          year: 2024,
          predicates: { quarter: '4', ownercode },
        });
        expect(notice).toContain('add ownercode "A05"');
        expect(text).toContain('add ownercode "A05"');
      }
    },
  );

  it('still offers ranking on a page of single-quarter states', async () => {
    stubWorkforceUpstream(() => captured.statesWithoutMichigan2025Q4);
    const { notice, text } = await query({
      geography_level: 'state',
      geography_fips: '*',
      parent_fips: undefined,
      predicates: quarter('4'),
      limit: 1,
    });
    expect(notice).toContain('use census_compare_geographies to rank');
    expect(text).toContain('use census_compare_geographies to rank');
  });

  it('returns the published figures on both surfaces, with the quarter in the record', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const { out, text } = await query({
      variables: ['EmpEnd', 'HirA', 'Sep', 'EarnS'],
      predicates: quarter('4'),
    });
    expect(out.rows).toEqual([
      {
        geography_name: 'Orleans Parish, Louisiana',
        geography_fips: '071',
        geography_geoid: '22071',
        variables: {
          EmpEnd: { estimate: 26242, suppressed: false },
          HirA: { estimate: 8206, suppressed: false },
          Sep: { estimate: 7787, suppressed: false },
          EarnS: { estimate: 2945, suppressed: false },
        },
        applied_filters: {
          sex: 'All Sexes',
          agegrp: 'All Ages (14-99)',
          firmage: 'All Firm Ages',
          firmsize: 'All Firm Sizes',
          seasonadj: 'Not seasonally adjusted',
        },
        record: {
          year: { code: '2025', label: '2025' },
          quarter: { code: '4', label: '4th Quarter of the Year (October-December)' },
        },
      },
    ]);
    expect(out.year).toBe(2025);
    for (const shown of [
      '### Orleans Parish, Louisiana',
      'quarter 4 (4th Quarter of the Year (October-December))',
      '26,242',
      '8,206',
      '7,787',
      '2,945',
      'firmsize = All Firm Sizes',
    ])
      expect(text).toContain(shown);
  });

  it('matches dimension and measure names in any case, and NAICS as industry', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const { out, notice } = await query({
      geography_level: 'counties',
      geography_fips: '22071',
      parent_fips: undefined,
      variables: ['empend'],
      predicates: { NAICS: '722', OwnerCode: 'A05', Quarter: 'Q4' },
    });
    const [url] = dataRequests(requests);
    expect(url?.searchParams.getAll('industry')).toEqual(['722']);
    expect(url?.searchParams.getAll('ownercode')).toEqual(['A05']);
    expect(url?.searchParams.getAll('quarter')).toEqual(['4']);
    expect(url?.searchParams.get('for')).toBe('county:071');
    expect(out.rows[0].variables).toEqual({ EmpEnd: { estimate: 26242, suppressed: false } });
    expect(notice).toMatch(/^NAICS was read as industry \(2025\)\./);
  });

  it('gives a row per quarter and names the totals the numbers cover', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025);
    const { out, notice, text } = await query({ predicates: { industry: '722' } });
    expect(
      out.rows.map((row: any) => [row.record.quarter.code, row.variables.EmpEnd.estimate]),
    ).toEqual([
      ['1', 27556],
      ['2', 26697],
      ['3', 25827],
      ['4', 26242],
    ]);
    expect(notice).toBe(
      'timeseries/qwi/sa (2025) took the total for each filter this query left unset: agegrp "All Ages (14-99)", firmage "All Firm Ages", firmsize "All Firm Sizes", ownercode "State and local government plus private ownership" (no federal jobs), and sex "All Sexes". The figures are not seasonally adjusted. applied_filters repeats these on every row. Set a filter in predicates to narrow it, with a code from census_list_predicate_values. Each geography has a row per quarter, named in record. Set predicates {"quarter": "4"} to keep one quarter.',
    );
    expect(text).toContain('Each geography has a row per quarter, named in record.');
  });

  it('breaks a dimension down with its repeated total dropped, in sort_by order', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansIndustries2025Q4);
    const { out, notice } = await query({
      predicates: { INDUSTRY: '*', quarter: '4' },
      sort_by: 'empend',
      limit: 2,
    });
    const [url] = dataRequests(requests);
    expect(url?.searchParams.get('get')).toBe('EmpEnd,industry,sEmpEnd');
    expect(url?.searchParams.has('industry')).toBe(false);
    expect(out.totalCount).toBe(5);
    expect(out.nextOffset).toBe(2);
    expect(out.rows.map((row: any) => row.record.industry)).toEqual([
      { code: '00', label: 'All NAICS Sectors' },
      { code: '722', label: 'Food Services and Drinking Places' },
    ]);
    expect(notice).toContain(
      'Each geography has a row per industry, named in record. industry "00" is a total that counts the other categories again.',
    );
    expect(notice).not.toContain('quarters are ordered together');
  });

  it('says a sort mixes the quarters when none is set', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025);
    const { out, notice } = await query({ sort_by: 'EmpEnd', sort_dir: 'asc' });
    expect(out.rows.map((row: any) => row.record.quarter.code)).toEqual(['3', '4', '2', '1']);
    expect(notice).toContain(
      'The quarters are ordered together, so set one in predicates to compare categories within it.',
    );
  });

  it('keeps a published zero, and gives the reason a value was withheld', async () => {
    stubWorkforceUpstream(() => captured.orleansIndustries2025Q4);
    const { out, text } = await query({ predicates: { industry: '*', quarter: '4' } });
    const cells = new Map(
      out.rows.map((row: any) => [row.record.industry.code, row.variables.EmpEnd]),
    );
    expect(cells.get('1119')).toEqual({ estimate: 0, suppressed: false });
    const meaning =
      'Value suppressed because it does not meet US Census Bureau publication standards';
    expect(cells.get('1114')).toEqual({
      estimate: null,
      suppressed: true,
      suppression_reason: meaning,
      flag: { code: '5', meaning },
    });
    expect(text).toContain(meaning);
  });

  /** Michigan publishes 2000-Q3 through 2021-Q3. */
  const michigan = (url: URL) => {
    const time = url.searchParams.get('time') ?? '';
    const [header, ...rows] = captured.michiganPeriod;
    const inYear = rows.filter((row) => time.startsWith('from') || row[2]?.startsWith(time));
    return inYear.length > 0 ? [header ?? [], ...inYear] : NOTHING();
  };
  const state = { geography_level: 'state', parent_fips: undefined, predicates: {} };

  it('returns the years a state has and says which range covers the rest', async () => {
    stubWorkforceUpstream(michigan);
    const { out, notice } = await query({ ...state, geography_fips: '26', years: [2021, 2025] });
    expect(out.rows.map((row: any) => [row.year, row.record.quarter.code])).toEqual([
      [2021, '1'],
      [2021, '2'],
      [2021, '3'],
      [2021, '4'],
    ]);
    expect(notice).toContain(
      'No data returned for state in timeseries/qwi/sa (2025). For 2025: Michigan (26) is published from 2000-Q3 through 2021-Q3. Choose a quarter in that range.',
    );
  });

  it('pages the merged quarters of several years', async () => {
    stubWorkforceUpstream(michigan);
    const page = { ...state, geography_fips: '26', years: [2000, 2021], limit: 2 };
    const { out } = await query({ ...page, offset: 1 });
    expect(out.rows.map((row: any) => [row.year, row.record.quarter.code])).toEqual([
      [2000, '4'],
      [2021, '1'],
    ]);
    expect(out).toMatchObject({ totalCount: 6, truncated: true, nextOffset: 3 });
    const past = await query({ ...page, offset: 6 });
    expect(past.out).toMatchObject({ rows: [], totalCount: 6, truncated: false });
    expect(past.notice).toContain('offset 6 is past the last of the 6 rows');
  });

  it('names each listed state with no row once, and a territory beside it', async () => {
    stubWorkforceUpstream(() => captured.statesWithoutMichigan2025Q4);
    const { out, notice } = await query({
      ...state,
      geography_fips: '22,53,26,60',
      predicates: quarter('4'),
    });
    expect(out.totalCount).toBe(2);
    expect(notice).toContain('timeseries/qwi/sa (2025) returned no row for Michigan (26).');
    expect(notice).toContain('No row came back for 1 of the 3 other geography_fips codes: 60.');
    expect(notice).toContain('publishes no values for American Samoa');
    expect(notice).not.toContain('matches each code literally');
  });

  it('says why a listed category has no row, without advice for other datasets', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const { notice } = await query({
      predicates: { ...quarter('4'), industry: ['722', '722511', '45'] },
    });
    expect(notice).toContain('publishes sector 44-45 only as the range "44-45"');
    expect(notice).toContain(
      'Five- and six-digit industries are published for states only. Use "7225", or query the state.',
    );
    expect(notice).toContain(
      'No row came back for 2 of the 3 listed predicate values: industry "722511" and industry "45".',
    );
    expect(notice).not.toContain('live enumeration');
  });

  it.each<[string, Input, string, string]>([
    [
      'years beside predicates.year',
      { years: [2024, 2025], predicates: { year: '2019' } },
      'invalid_year_selector',
      'Use years alone',
    ],
    [
      'year beside predicates.year',
      { year: 2025, predicates: { YEAR: '2019' } },
      'invalid_year_selector',
      'Remove year from predicates',
    ],
    ['a fifth quarter', { predicates: { quarter: '5' } }, 'invalid_year_selector', '"1", "2"'],
    [
      'a year before the first',
      { predicates: { year: '1989' } },
      'year_not_available',
      '1990-2025',
    ],
    [
      'a time predicate',
      { predicates: { time: '2024-Q1' } },
      'predicate_not_supported',
      'Choose the period with year or years, and one quarter with predicates {"quarter": "4"}.',
    ],
    [
      'NAICS beside industry',
      { predicates: { NAICS: '72', industry: '722' } },
      'predicate_not_supported',
      'The filters here are industry, ownercode, sex,',
    ],
    [
      'a metro area without its state',
      { geography_level: 'msa', geography_fips: '28140', parent_fips: undefined },
      'parent_required',
      'set parent_fips to one state the area sits in, which its name ends with ("Kansas City, MO-KS")',
    ],
    [
      'counties of two states',
      { geography_fips: '22071,48201', parent_fips: undefined },
      'parent_required',
      'make one call per state',
    ],
    ['a table', { variables: undefined, group: 'QWI1' }, 'variable_not_found', 'census_search'],
  ])('refuses %s before any data request', async (_, input, reason, hint) => {
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const error = errorOf(await query(input));
    expect(error.reason).toBe(reason);
    expect(error.hint).toContain(hint);
    expect(dataRequests(requests)).toHaveLength(0);
  });

  it('gives the publication rule an empty result met, and nothing generic', async () => {
    stubWorkforceUpstream(NOTHING);
    const error = errorOf(await query({ predicates: { ...quarter('4'), industry: '722511' } }));
    expect(error).toEqual({
      reason: 'no_data',
      message: 'No data returned for county in timeseries/qwi/sa (2025).',
      hint: 'Five- and six-digit industries are published for states only. Use "7225", or query the state.',
    });
  });

  it('names the state a GEOID belongs to ahead of the code it was sent as', async () => {
    stubWorkforceUpstream(NOTHING);
    const { hint } = errorOf(await query({ geography_fips: '48201' }));
    expect(hint).toMatch(
      /^"48201" is a GEOID in state 48, not parent_fips "22", so it was sent as written; query it as geography_fips "201" with parent_fips "48"\. Louisiana \(22\) has no county coded "48201"\./,
    );
  });
});

describe('census_compare_geographies', () => {
  it('ranks the metro areas "*" leaves out, with the rest of the state last', async () => {
    const [header, ...metros] = captured.californiaMetros2025Q4;
    const requests = stubWorkforceUpstream(() => [
      header ?? [],
      ['9000000', '1', '2025-Q4', '06', '99999'],
      ...metros,
    ]);
    const { out, notice, text } = await compare({
      geography_level: 'metro areas',
      within: 'CA',
      variables: ['EmpEnd'],
      predicates: { quarter: '4' },
    });
    expect(dataRequests(requests)[0]?.searchParams.get('for')).toBe(
      `${METRO}:12540,31080,42200,99999`,
    );
    expect(
      out.rows.map((row: any) => [row.rank, row.geography_geoid, row.variables.EmpEnd.estimate]),
    ).toEqual([
      [1, '0631080', 6636409],
      [2, '0642200', 189127],
      [3, '0643760', 17026],
      [4, '0699999', 9000000],
    ]);
    expect(notice).toContain('whose jobs count toward the state, so it ranks last');
    expect(text).toContain('### 1. Los Angeles-Long Beach-Anaheim, CA');
    expect(text).toContain('6,636,409');
  });

  it('refuses to rank four quarters at once, and names the quarters', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025);
    const result = await compare({
      geography_level: 'county',
      within: '22',
      variables: ['EmpEnd'],
    });
    expect(errorOf(result)).toMatchObject({
      reason: 'ambiguous_rows',
      hint: expect.stringContaining('Add the record you want to predicates, e.g. {"quarter": "4"}'),
    });
    expect(result.out.error.data.recordValues.quarter.map((value: any) => value.code)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
  });

  it('divides by a denominator, reading the status of both parts', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const { out } = await compare({
      geography_level: 'county',
      within: '22',
      variables: ['HirA'],
      denominator: 'empend',
      predicates: quarter('4'),
    });
    const columns = dataRequests(requests)[0]?.searchParams.get('get')?.split(',');
    expect(columns).toEqual(expect.arrayContaining(['HirA', 'EmpEnd', 'sHirA', 'sEmpEnd']));
    expect(out.share_of).toEqual({ numerator: 'HirA', denominator: 'EmpEnd' });
    // 8,206 hires over 26,242 jobs.
    expect(out.rows[0].share.percent).toBeCloseTo(31.2705, 3);
  });

  const states = {
    geography_level: 'state',
    variables: ['EmpEnd'],
    predicates: quarter('4'),
  };

  it('leaves the code guidance out for a state named as having no row', async () => {
    stubWorkforceUpstream(() => captured.statesWithoutMichigan2025Q4);
    const { out, notice } = await compare({ ...states, geographies: ['Michigan', '22'] });
    expect(out.rows.map((row: any) => row.geography_geoid)).toEqual(['22']);
    expect(notice).toContain('No state matched 1 of the requested geographies: "Michigan".');
    expect(notice).toMatch(/returned no row for .*Michigan \(26\)/);
    expect(notice).not.toContain('Entries must be a full GEOID');
  });

  it('gives that reason when no requested state has a row', async () => {
    stubWorkforceUpstream(() => captured.statesWithoutMichigan2025Q4);
    const { reason, hint } = errorOf(await compare({ ...states, geographies: ['26'] }));
    expect(reason).toBe('no_data');
    expect(hint).toMatch(/^timeseries\/qwi\/sa \(2025\) returned no row for .*Michigan \(26\)/);
    expect(hint).not.toContain('matches a row');
  });

  it('gives the publication rule an empty scope met', async () => {
    stubWorkforceUpstream(NOTHING);
    const error = errorOf(
      await compare({
        geography_level: 'county',
        within: '22',
        variables: ['EmpEnd'],
        predicates: { quarter: '4', firmage: '1' },
      }),
    );
    expect(error).toEqual({
      reason: 'no_data',
      message: 'No geographies returned for county in timeseries/qwi/sa (2025).',
      hint: 'firmage is published only for private employers, so add ownercode "A05" to predicates.',
    });
  });
});

describe('census_list_predicate_values', () => {
  it('lists labelled industry codes without a key, under the published spelling', async () => {
    vi.stubEnv('CENSUS_API_KEY', '');
    stubWorkforceUpstream(NOTHING);
    const { out, notice, text } = await list({ predicate: 'INDUSTRY', query: 'restaurants' });
    expect(out).toMatchObject({
      predicate: 'industry',
      source: 'lehd_label_file',
      totalCount: 3,
      values: [
        { code: '7225', label: 'Restaurants and Other Eating Places' },
        { code: '72251', label: 'Restaurants and Other Eating Places' },
        { code: '722511', label: 'Full-Service Restaurants' },
      ],
    });
    expect(notice).toContain('Five- and six-digit industries are published for states only.');
    expect(text).toContain('**`722511`** — Full-Service Restaurants');
  });

  it('reads NAICS as industry and says the level was not applied', async () => {
    stubWorkforceUpstream(NOTHING);
    const { out, notice } = await list({ predicate: 'NAICS', geography_level: 'county' });
    expect(out.predicate).toBe('industry');
    expect(notice).toMatch(/^NAICS was read as industry \(2025\)\./);
    expect(notice).toContain('geography_level was not applied: the list is the same at every');
    expect(notice).not.toContain('dictionary');
  });

  it.each([
    ['Quarter', 'lehd_label_file', ['1', '2', '3', '4']],
    ['ownercode', 'lehd_label_file', ['A00', 'A05']],
    ['year', 'dataset_catalog', ['1990', '1991']],
  ])('lists the published codes of %s', async (predicate, source, codes) => {
    stubWorkforceUpstream(NOTHING);
    const { out, notice } = await list({ predicate, limit: codes.length });
    expect(out.source).toBe(source);
    expect(out.values.map((value: any) => value.code)).toEqual(codes);
    expect(notice).not.toContain('predicates.YEAR');
  });

  it('refuses a measure, and a name the dataset does not define', async () => {
    stubWorkforceUpstream(NOTHING);
    expect(errorOf(await list({ predicate: 'empend' })).reason).toBe('not_a_filter_dimension');
    expect(errorOf(await list({ predicate: 'NAICS2022' }))).toMatchObject({
      reason: 'predicate_not_supported',
      hint: expect.stringContaining('The filters here are industry,'),
    });
  });

  it('fails when the label file cannot be read', async () => {
    stubWorkforceUpstream(NOTHING, ['sex']);
    expect(errorOf(await list({ predicate: 'sex' }))).toMatchObject({
      reason: 'upstream_error',
      message: 'The LEHD label file label_sex.csv could not be read.',
    });
  });
});

it('suggests only selectable filters on a miss without hiding explicit single-code lists', async () => {
  stubWorkforceUpstream(NOTHING);
  const { notice, text } = await read(censusSearchVariables, { dataset, query: 'hispanic' });
  for (const surface of [notice, text]) {
    for (const code of ['agegrp', 'firmage', 'firmsize', 'industry', 'ownercode', 'sex'])
      expect(surface).toContain(code);
    for (const code of ['race', 'ethnicity', 'education', 'periodicity', 'seasonadj'])
      expect(surface).not.toContain(code);
  }
  const explicit = await list({ predicate: 'seasonadj' });
  expect(explicit.out.values).toEqual([{ code: 'U', label: 'Not seasonally adjusted' }]);
  expect(explicit.text).toContain('Not seasonally adjusted');
});

it('finds a measure ahead of the status flag that describes it', async () => {
  stubWorkforceUpstream(NOTHING);
  const { out } = await read(censusSearchVariables, { dataset, query: 'turnover' });
  expect(out.variables.map((variable: any) => variable.variable_code)).toEqual([
    'TurnOvrS',
    'sTurnOvrS',
  ]);
});
