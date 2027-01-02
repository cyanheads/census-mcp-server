/**
 * @fileoverview Quarterly Workforce Indicators requests and rows, from the request the server sends
 * to the names, labels, statuses and explanations a data tool returns.
 * @module tests/services/workforce/workforce-queries.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CensusApiService,
  queryDataWithSources,
} from '@/services/census-api/census-api-service.js';
import { censusCallContext } from '@/services/census-api/census-request.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import type { WorkforceQuery } from '@/services/workforce/workforce-queries.js';
import { captured, dataRequests, stubWorkforceUpstream } from '../../helpers/workforce-upstream.js';

const METRO = 'metropolitan statistical area/micropolitan statistical area';
const NOTHING = () => new Response(null, { status: 204 });

let service: CensusApiService;
let ctx: ReturnType<typeof censusCallContext>;

beforeEach(() => {
  vi.stubEnv('CENSUS_API_KEY', 'fake');
  service = new CensusApiService();
  initVariableCacheService();
  ctx = censusCallContext(createMockContext());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Orleans Parish restaurants in 2025-Q4, as the data tools send it. */
const orleans: WorkforceQuery = {
  dataset: 'timeseries/qwi/sa',
  year: 2025,
  geographyLevel: 'county',
  geographyFips: '071',
  parentFips: '22',
  variables: ['EmpEnd'],
  flagColumns: { EmpEnd: 'sEmpEnd' },
  predicates: { industry: '722', ownercode: 'A05', quarter: '4' },
};
/** A state-level call sends no parent, so `parentFips: undefined` takes Louisiana out. */
type Overrides = Omit<Partial<WorkforceQuery>, 'parentFips'> & { parentFips?: string | undefined };
const queryOf = (overrides: Overrides): WorkforceQuery => {
  const { parentFips, ...query } = { ...orleans, ...overrides };
  return parentFips === undefined ? query : { ...query, parentFips };
};
const run = (overrides: Overrides = {}) => queryDataWithSources(service, queryOf(overrides), ctx);
const explain = (overrides: Overrides = {}) =>
  service.workforce.explainEmpty(queryOf(overrides), ctx);

describe('request', () => {
  it('sends the year as time, the quarter as a predicate, and no name column', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    await run();
    const [url] = dataRequests(requests);
    expect(url?.searchParams.getAll('time')).toEqual(['2025']);
    expect(url?.searchParams.getAll('quarter')).toEqual(['4']);
    expect(url?.searchParams.get('get')).toBe('EmpEnd,sEmpEnd');
    expect(url?.searchParams.get('for')).toBe('county:071');
    expect(url?.searchParams.get('in')).toBe('state:22');
    expect(url?.searchParams.has('year')).toBe(false);
  });

  it('names a "*" dimension in get and leaves a listed one to its predicates', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansIndustries2025Q4);
    await run({
      predicates: { industry: '*', sex: ['1', '2'] },
      wildcardColumns: [{ code: 'industry' }, { code: 'sex' }],
    });
    const [url] = dataRequests(requests);
    expect(url?.searchParams.get('get')).toBe('EmpEnd,industry,sEmpEnd');
    expect(url?.searchParams.has('industry')).toBe(false);
    expect(url?.searchParams.getAll('sex')).toEqual(['1', '2']);
  });

  it('does not name a dimension in get that a predicate already pins', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025);
    const { rows } = await run({
      variables: ['EmpEnd', 'industry'],
      predicates: { industry: '722' },
      codeColumns: ['industry'],
    });
    expect(dataRequests(requests)[0]?.searchParams.get('get')).toBe('EmpEnd,sEmpEnd');
    expect(rows[0]?.variables.industry).toEqual({
      estimate: null,
      suppressed: false,
      value: '722',
    });
  });

  it.each([
    [METRO, '06', '12540,31080,42200,99999'],
    ['workforce investment area', '22', '220005,220025'],
  ])('expands "*" at %s from the state label file', async (geographyLevel, parentFips, codes) => {
    const requests = stubWorkforceUpstream(() => captured.californiaMetros2025Q4);
    await run({ geographyLevel, geographyFips: '*', parentFips });
    expect(dataRequests(requests)[0]?.searchParams.get('for')).toBe(`${geographyLevel}:${codes}`);
  });

  it('expands every state to the 50 states, DC and Puerto Rico', async () => {
    const requests = stubWorkforceUpstream(() => captured.statesWithoutMichigan2025Q4);
    await run({ geographyLevel: 'state', geographyFips: '*', parentFips: undefined });
    const codes = dataRequests(requests)[0]?.searchParams.get('for')?.slice(6).split(',') ?? [];
    expect(codes).toHaveLength(52);
    expect(codes).toEqual(expect.arrayContaining(['01', '11', '56', '72']));
    expect(codes).not.toEqual(expect.arrayContaining(['60']));
  });

  it('keeps "*" for counties, which the endpoint lists in full', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    await run({ geographyFips: '*' });
    expect(dataRequests(requests)[0]?.searchParams.get('for')).toBe('county:*');
  });

  it('sends nothing for an Island Area alone and drops one from a list', async () => {
    const requests = stubWorkforceUpstream(() => captured.statesWithoutMichigan2025Q4);
    const state = { geographyLevel: 'state', parentFips: undefined };
    expect((await run({ ...state, geographyFips: '60,66,69,78' })).rows).toEqual([]);
    expect((await run({ parentFips: '78', geographyFips: '*' })).rows).toEqual([]);
    expect(dataRequests(requests)).toHaveLength(0);
    await run({ ...state, geographyFips: '22,60,53' });
    expect(dataRequests(requests)[0]?.searchParams.get('for')).toBe('state:22,53');
  });
});

describe('rows', () => {
  it('returns the published figures with their name, quarter and filter defaults', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const variables = ['EmpEnd', 'HirA', 'Sep', 'EarnS'];
    const { rows, notices } = await run({
      variables,
      flagColumns: Object.fromEntries(variables.map((code) => [code, `s${code}`])),
    });
    expect(rows).toEqual([
      {
        geographyName: 'Orleans Parish, Louisiana',
        geographyFips: '071',
        geographyGeoid: '22071',
        variables: {
          EmpEnd: { estimate: 26242, suppressed: false },
          HirA: { estimate: 8206, suppressed: false },
          Sep: { estimate: 7787, suppressed: false },
          EarnS: { estimate: 2945, suppressed: false },
        },
        appliedFilters: {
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
    expect(notices).toEqual([]);
  });

  it('labels each category, drops the repeated total, and keeps a real zero', async () => {
    stubWorkforceUpstream(() => captured.orleansIndustries2025Q4);
    const { rows } = await run({
      predicates: { industry: '*', quarter: '4' },
      wildcardColumns: [{ code: 'industry' }],
    });
    expect(rows.map((row) => [row.record?.industry, row.variables.EmpEnd])).toEqual([
      [
        { code: '1112', label: 'Vegetable and Melon Farming' },
        { estimate: 48, suppressed: false },
      ],
      [
        { code: '1114', label: 'Greenhouse, Nursery, and Floriculture Production' },
        expect.objectContaining({ estimate: null, suppressed: true }),
      ],
      [
        { code: '1119', label: 'Other Crop Farming' },
        { estimate: 0, suppressed: false },
      ],
      [
        { code: '00', label: 'All NAICS Sectors' },
        { estimate: 180655, suppressed: false },
      ],
      [
        { code: '722', label: 'Food Services and Drinking Places' },
        { estimate: 26246, suppressed: false },
      ],
    ]);
    expect(rows[0]?.appliedFilters).toMatchObject({
      ownercode: 'State and local government plus private ownership',
    });
    expect(rows[0]?.appliedFilters).not.toHaveProperty('industry');
  });

  it('reads withheld, derived and negative measures by status', async () => {
    const [measures, values] = captured.orleansAllMeasures2025Q4;
    const [statuses, codes] = captured.orleansAllStatuses2025Q4;
    stubWorkforceUpstream(() => [
      [...(statuses ?? []).slice(0, -3), ...(measures ?? [])],
      [...(codes ?? []).slice(0, -3), ...(values ?? [])],
    ]);
    const variables = ['Payroll', 'HirAEndR', 'TurnOvrS', 'FrmJbC'];
    const { rows } = await run({
      variables,
      flagColumns: Object.fromEntries(variables.map((code) => [code, `s${code}`])),
    });
    expect(rows[0]?.geographyGeoid).toBe('22071');
    expect(rows[0]?.variables).toEqual({
      Payroll: expect.objectContaining({
        estimate: null,
        suppressed: true,
        suppressionReason:
          'Value suppressed because it does not meet US Census Bureau publication standards',
      }),
      HirAEndR: expect.objectContaining({
        estimate: 0.113,
        suppressed: false,
        flag: expect.objectContaining({ code: '6' }),
      }),
      TurnOvrS: expect.objectContaining({
        suppressed: true,
        suppressionReason: 'Data not available to compute this estimate',
      }),
      FrmJbC: { estimate: 719, suppressed: false },
    });
  });

  it('names states, metro areas and workforce areas, with full GEOIDs', async () => {
    const names = async (overrides: Overrides) =>
      (await run(overrides)).rows.map((row) => [row.geographyGeoid, row.geographyName]);
    stubWorkforceUpstream((url) => {
      const level = url.searchParams.get('for') ?? '';
      if (level.startsWith('state')) return captured.statesWithoutMichigan2025Q4;
      return level.startsWith('workforce')
        ? captured.louisianaWorkforceArea2025Q4
        : captured.californiaMetros2025Q4;
    });
    expect(
      await names({ geographyLevel: 'state', geographyFips: '22,53', parentFips: undefined }),
    ).toEqual([
      ['22', 'Louisiana'],
      ['53', 'Washington'],
    ]);
    expect(
      await names({ geographyLevel: 'workforce investment area', geographyFips: '220025' }),
    ).toEqual([['22220025', 'Orleans Parish WIA, Louisiana']]);
    expect(
      (await names({ geographyLevel: METRO, geographyFips: '31080', parentFips: '06' }))[0],
    ).toEqual(['0631080', 'Los Angeles-Long Beach-Anaheim, CA']);
  });

  it('names each listed or expanded state with no row', async () => {
    stubWorkforceUpstream(() => captured.statesWithoutMichigan2025Q4);
    const state = { geographyLevel: 'state', parentFips: undefined };
    const listed = await run({ ...state, geographyFips: '22,53,26' });
    expect(listed.missingStates).toEqual(['26']);
    expect(listed.notices?.[0]).toMatch(
      /^timeseries\/qwi\/sa \(2025\) returned no row for Michigan \(26\)\./,
    );
    const every = await run({ ...state, geographyFips: '*' });
    expect(every.missingStates).toHaveLength(50);
    expect(every.notices?.[0]).toContain('Alaska (02)');
  });

  it('names the quarters with no row when the query set none', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025.slice(0, 3));
    expect((await run({ predicates: {} })).notices).toEqual([
      'timeseries/qwi/sa (2025) returned no row for quarters 3 and 4, which can be outside the range the state publishes.',
    ]);
    expect((await run({ predicates: { quarter: ['1', '2'] } })).notices).toEqual([]);
  });

  it('says a measure was computed on no row, and not when one row has it', async () => {
    const measures = { variables: ['EmpEnd'], flagColumns: { EmpEnd: 'sEmpEnd' }, predicates: {} };
    const state = {
      ...measures,
      geographyLevel: 'state',
      geographyFips: '26',
      parentFips: undefined,
    };
    const [header = [], ...rows] = captured.michiganPeriod;
    const newest = rows.filter((row) => row[2] === '2021-Q4');
    stubWorkforceUpstream(() => [header, ...newest]);
    const { notices } = await run({ ...state, year: 2021, predicates: { quarter: '4' } });
    expect(notices).toEqual([
      "EmpEnd has no value on any row, because the data to compute it is not available. A measure drawn from the quarters before or after is missing at the start and end of a state's published range, so try an earlier or later quarter.",
    ]);
    stubWorkforceUpstream(() => [header, ...rows.filter((row) => row[2]?.startsWith('2021'))]);
    expect((await run({ ...state, year: 2021 })).notices).toEqual([]);
  });

  it('gives the reason for each listed category that came back with no row', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const { notices } = await run({
      predicates: { industry: ['722', '722511'], quarter: '4' },
      wildcardColumns: [{ code: 'industry' }],
    });
    expect(notices).toEqual([
      'Five- and six-digit industries are published for states only. Use "7225", or query the state.',
    ]);
  });

  it('says a firm category needs private ownership when only the total came back', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const { notices } = await run({ predicates: { firmsize: '*', quarter: '4' } });
    expect(notices).toEqual([
      'firmsize is published only for private employers, so add ownercode "A05" to predicates.',
    ]);
  });
});

describe('lookups that fail', () => {
  it('propagates caller cancellation during an optional explanation after the row arrived', async () => {
    const caller = new AbortController();
    ctx = censusCallContext(createMockContext({ signal: caller.signal }));
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const upstream = fetch;
    const reason = new Error('client is gone');
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
      if (!String(input).endsWith('/label_ownercode.csv')) return upstream(input, init);
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        caller.abort(reason);
      });
    });
    await expect(
      run({
        predicates: { ...orleans.predicates, industry: ['722', '999999'] },
        wildcardColumns: [{ code: 'industry' }],
      }),
    ).rejects.toBe(reason);
    expect(dataRequests(requests)).toHaveLength(1);
  });

  it('gives late optional work less than the remaining call budget', async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(47_000);
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const upstream = fetch;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
      if (!new URL(input).pathname.endsWith('/geoinfo')) return upstream(input, init);
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }),
      );
    });
    const pending = run();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(vi.getTimerCount()).toBe(0);
    expect((await pending).rows[0]?.geographyName).toBe('22071');
  });

  it('does not keep late name responses even if the transport ignores the abort', async () => {
    vi.useFakeTimers();
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const upstream = fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await upstream(input, init);
      if (new URL(input).pathname.endsWith('/geoinfo')) vi.advanceTimersByTime(10_001);
      return response;
    });
    expect((await run()).rows[0]?.geographyName).toBe('22071');
    vi.stubGlobal('fetch', upstream);
    ctx = censusCallContext(createMockContext());
    expect((await run()).rows[0]?.geographyName).toBe('Orleans Parish, Louisiana');
    expect(requests.filter((url) => url.pathname.endsWith('/geoinfo'))).toHaveLength(2);
  });

  it('shares one optional budget over years without shortening the primary request', async () => {
    vi.useFakeTimers();
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const upstream = fetch;
    let reads = 0;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path.endsWith('/geoinfo')) {
        reads++;
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }),
        );
      }
      if (path.endsWith('/sa')) await new Promise((resolve) => setTimeout(resolve, 11_000));
      return upstream(input, init);
    });
    const pending = Promise.all([run(), run({ year: 2024 })]);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(reads).toBe(1);
    for (const { rows } of await pending) {
      expect(rows[0]?.geographyName).toBe('22071');
      expect(rows[0]?.variables.EmpEnd?.estimate).toBe(26242);
      expect(rows[0]?.record?.quarter?.label).toContain('4th Quarter');
    }
  });

  it('keeps total expiry fatal during optional publication checks', async () => {
    vi.useFakeTimers();
    stubWorkforceUpstream(NOTHING);
    vi.advanceTimersByTime(50_001);
    await expect(explain({ predicates: {} })).rejects.toMatchObject({
      data: { reason: 'upstream_error', callDeadlineExceeded: true },
    });
  });

  it.each(['cancel', 'expire'])(
    'never returns a late successful primary response after %s',
    async (mode) => {
      vi.useFakeTimers();
      const caller = new AbortController();
      ctx = censusCallContext(createMockContext({ signal: caller.signal }));
      stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
      await run();
      const upstream = fetch;
      const reason = new Error('request withdrawn');
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
        const response = await upstream(input, init);
        if (mode === 'cancel') caller.abort(reason);
        else vi.advanceTimersByTime(50_001);
        return response;
      });
      ctx = censusCallContext(createMockContext({ signal: caller.signal }));
      if (mode === 'cancel') await expect(run()).rejects.toBe(reason);
      else
        await expect(run()).rejects.toMatchObject({
          data: { reason: 'upstream_error', callDeadlineExceeded: true },
        });
    },
  );

  it('uses the usable names in a partial directory and retains its missing-entry notice', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    const upstream = fetch;
    let reads = 0;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
      if (!new URL(input).pathname.endsWith('/geoinfo')) return upstream(input, init);
      reads++;
      return Response.json([
        ['NAME', 'state', 'county'],
        ['Jefferson Parish, Louisiana', '22', '051'],
        [null, '22', '071'],
      ]);
    });
    for (const year of [2024, 2025]) {
      ctx = censusCallContext(createMockContext());
      const result = await run({ year });
      expect(result.rows[0]?.geographyName).toBe('22071');
      expect(result.notices?.[0]).toContain('No name is published for 22071');
    }
    expect(reads).toBe(1);
  });

  it('keeps a missing member of a populated history distinct from a failed lookup', async () => {
    const requests = stubWorkforceUpstream(() => captured.michiganPeriod);
    const states = {
      geographyLevel: 'state',
      geographyFips: '22,26',
      parentFips: undefined,
      predicates: {},
    };
    const hint = await explain(states);
    expect(hint).toContain('No published quarter was found for Louisiana (22).');
    expect(hint).toContain('Michigan (26) is published from 2000-Q3 through 2021-Q3.');
    ctx = censusCallContext(createMockContext());
    expect(await explain(states)).toBe(hint);
    expect(dataRequests(requests)).toHaveLength(1);
  });

  it('leaves the GEOID as the name and codes as labels, and says so', async () => {
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4, ['geoinfo', 'quarter', 'sex']);
    const { rows, notices } = await run();
    expect(rows[0]).toMatchObject({
      geographyName: '22071',
      variables: { EmpEnd: { estimate: 26242 } },
      appliedFilters: { sex: '0', agegrp: 'All Ages (14-99)' },
      record: { quarter: { code: '4', label: '4' } },
    });
    expect(notices).toEqual([
      'The names of these geographies could not be read for timeseries/qwi/sa (2025), so geography_name holds each full GEOID.',
      'The labels of quarter and sex could not be read for timeseries/qwi/sa (2025), so record and applied_filters show codes for them.',
    ]);
  });

  it('names an area its list leaves out by GEOID', async () => {
    stubWorkforceUpstream(() => captured.californiaMetros2025Q4);
    const { rows, notices } = await run({
      geographyLevel: METRO,
      geographyFips: '31080,43760',
      parentFips: '06',
    });
    expect(rows.at(-1)?.geographyName).toBe('0643760');
    expect(notices).toEqual([
      'No name is published for 0643760, so geography_name holds the full GEOID.',
    ]);
  });

  it('fails the call when "*" cannot be expanded, before any data request', async () => {
    const requests = stubWorkforceUpstream(() => captured.californiaMetros2025Q4, ['geography_ca']);
    await expect(
      run({ geographyLevel: METRO, geographyFips: '*', parentFips: '06' }),
    ).rejects.toMatchObject({
      message: 'The LEHD label file label_geography_ca.csv could not be read.',
      data: {
        reason: 'upstream_error',
        retryable: false,
        // The listed codes answer without the file, so the step is one that works while it is down.
        recovery: {
          hint: 'Retrying is unlikely to help. Only "*" needs this file: census_query_data still returns figures for area codes listed in geography_fips.',
        },
      },
    });
    expect(dataRequests(requests)).toHaveLength(0);
  });

  it('asks for a failed file once per call, however many years the call loads', async () => {
    const requests = stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4, ['geoinfo']);
    await Promise.all([2023, 2024].map((year) => run({ year })));
    await run();
    const lookups = (path: string) => requests.filter((url) => url.pathname.endsWith(path)).length;
    expect(lookups('/geoinfo')).toBe(1);
    expect(lookups('/label_quarter.csv')).toBe(1);
    // A later call tries the file that failed again and reuses the one that loaded.
    await queryDataWithSources(service, orleans, censusCallContext(createMockContext()));
    expect(lookups('/geoinfo')).toBe(2);
    expect(lookups('/label_quarter.csv')).toBe(1);
  });

  it('ends with the caller rather than degrading', async () => {
    const controller = new AbortController();
    ctx = censusCallContext(createMockContext({ signal: controller.signal }));
    stubWorkforceUpstream(() => captured.orleansFoodPrivate2025Q4);
    controller.abort(new Error('caller left'));
    await expect(run()).rejects.toThrow();
  });
});

describe('upstream refusals', () => {
  it('reports the cell limit as final, with a way to ask for less', async () => {
    const requests = stubWorkforceUpstream(
      () =>
        new Response('error: estimated query results exceed cell limit of 400000', { status: 400 }),
    );
    await expect(run({ geographyFips: '*', predicates: { industry: '*' } })).rejects.toMatchObject({
      data: {
        reason: 'upstream_error',
        retryable: false,
        recovery: {
          hint: 'Name the categories you need in predicates instead of asking for every one, or query fewer geographies.',
        },
      },
    });
    expect(dataRequests(requests)).toHaveLength(1);
  });
});

describe('explainEmpty', () => {
  it('gives the published range of a state outside its quarters, read once', async () => {
    const requests = stubWorkforceUpstream(() => captured.michiganPeriod);
    const michigan = { geographyLevel: 'state', geographyFips: '26', parentFips: undefined };
    const outside = await explain({ ...michigan, predicates: {} });
    expect(outside).toBe(
      'Michigan (26) is published from 2000-Q3 through 2021-Q3. Choose a quarter in that range.',
    );
    const inside = await explain({ ...michigan, year: 2021, predicates: { quarter: ['3', '4'] } });
    expect(inside).toMatch(
      /^Michigan \(26\) is published from 2000-Q3 through 2021-Q3\. A valid category can also be unpublished/,
    );
    expect(dataRequests(requests).map((url) => url.searchParams.get('time'))).toEqual([
      'from 1990 to 2025',
    ]);
  });

  it.each<[string, Overrides, string]>([
    [
      'a six-digit industry below the state',
      { predicates: { industry: '722511' } },
      'Five- and six-digit industries are published for states only. Use "7225", or query the state.',
    ],
    [
      'an industry code that does not exist',
      { predicates: { industry: '9999' } },
      'industry has no code "9999". census_list_predicate_values lists its codes.',
    ],
    [
      'codes joined by a comma',
      { predicates: { industry: '722,721' } },
      'A comma is read as part of one code.',
    ],
    [
      'a two-digit code inside a sector range',
      { predicates: { industry: '45' } },
      'publishes sector 44-45 only as the range "44-45"',
    ],
    [
      'federal ownership',
      { predicates: { ownercode: 'A01' } },
      'timeseries/qwi/sa does not publish ownercode "A01".',
    ],
    [
      'a race category',
      { predicates: { race: 'A2' } },
      'timeseries/qwi/sa does not publish race "A2".',
    ],
    [
      'a firm age without private ownership',
      { predicates: { firmage: '1' } },
      'firmage is published only for private employers, so add ownercode "A05" to predicates.',
    ],
    [
      'both firm categories at once',
      { predicates: { firmage: '1', firmsize: '1', ownercode: 'A05' } },
      'firmage and firmsize are published one at a time, so leave one of them unset.',
    ],
    [
      'a firm age for a subsector of a county',
      { predicates: { firmage: '1', ownercode: 'A05', industry: '722' } },
      'firmage is published below the state level only for whole sectors',
    ],
    [
      'a county the state does not have',
      { geographyFips: '999' },
      'Louisiana (22) has no county coded "999". Codes at this level have 3 digits, such as "051", and "*" lists them all.',
    ],
    [
      'a metro GEOID in place of its code',
      { geographyLevel: METRO, geographyFips: '2235380' },
      'Send "35380", without the state code.',
    ],
    [
      'a workforce area without its leading digit',
      { geographyLevel: 'workforce investment area', geographyFips: '20025' },
      'Codes at this level have 6 digits, such as "220005"',
    ],
    [
      'a state code of one digit',
      { geographyLevel: 'state', geographyFips: '5', parentFips: undefined },
      '"5" is not a state code.',
    ],
  ])('names %s without reading the period', async (_, overrides, expected) => {
    const requests = stubWorkforceUpstream(NOTHING);
    expect(await explain(overrides)).toContain(expected);
    expect(dataRequests(requests)).toHaveLength(0);
  });

  it('reads the period too when a listed code or area could have had a row', async () => {
    const requests = stubWorkforceUpstream(() => captured.michiganPeriod);
    const hint = await explain({
      geographyLevel: 'state',
      geographyFips: '26',
      parentFips: undefined,
      predicates: { industry: ['722', '9999'], firmage: ['0', '1'] },
    });
    expect(hint).toBe(
      'industry has no code "9999". census_list_predicate_values lists its codes. firmage is published only for private employers, so add ownercode "A05" to predicates. Michigan (26) is published from 2000-Q3 through 2021-Q3. Choose a quarter in that range.',
    );
    expect(dataRequests(requests)).toHaveLength(1);
  });

  it('leaves an Island Area to the territory table', async () => {
    stubWorkforceUpstream(NOTHING);
    expect(await explain({ parentFips: '78' })).toBe('');
    expect(
      await explain({ geographyLevel: 'state', geographyFips: '60', parentFips: undefined }),
    ).toBe('');
  });

  it.each([
    ['204', NOTHING],
    ['header only', () => Response.json([captured.michiganPeriod[0]])],
    [
      'no usable quarter',
      () => Response.json([captured.michiganPeriod[0], [null, '-1', '2021-Q4', '26']]),
    ],
    [
      'another state',
      () => Response.json([captured.michiganPeriod[0], ['100', '1', '2021-Q4', '22']]),
    ],
    [
      'another period',
      () => Response.json([captured.michiganPeriod[0], ['100', '1', '1980-Q4', '26']]),
    ],
  ] as const)('retries a history with %s on the next call', async (_, empty) => {
    let attempts = 0;
    stubWorkforceUpstream(() => (++attempts === 1 ? empty() : captured.michiganPeriod));
    const state = {
      geographyLevel: 'state',
      geographyFips: '26',
      parentFips: undefined,
      predicates: {},
    };
    for (const hint of await Promise.all([explain(state), explain({ ...state, year: 2024 })]))
      expect(hint).toContain('quarters for Michigan (26) could not be read');
    expect(attempts).toBe(1);
    ctx = censusCallContext(createMockContext());
    expect(await explain(state)).toContain(
      'Michigan (26) is published from 2000-Q3 through 2021-Q3.',
    );
    expect(attempts).toBe(2);
  });

  it('says the period is unknown when it cannot be read', async () => {
    stubWorkforceUpstream(() => new Response('error: no', { status: 400 }));
    expect(await explain()).toMatch(
      /the quarters for Louisiana \(22\) could not be read\. A valid category/,
    );
  });
});

describe('listDimension', () => {
  const scope = { dataset: 'timeseries/qwi/sa', year: 2025 };

  it('lists the industries this dataset publishes, and where the long codes stop', async () => {
    stubWorkforceUpstream(NOTHING);
    const list = await service.workforce.listDimension('industry', scope, ctx);
    expect(list?.source).toBe('lehd_label_file');
    expect(list?.values).toContainEqual({ code: '31-33', label: 'Manufacturing' });
    expect(list?.values.map(({ code }) => code)).not.toEqual(expect.arrayContaining(['000']));
    expect(list?.notice).toContain('Five- and six-digit industries are published for states only.');
  });

  it.each([
    ['ownercode', ['A00', 'A05']],
    ['firmage', ['0', '1', '2', '3', '4', '5']],
    ['race', ['A0']],
    ['seasonadj', ['U']],
    ['quarter', ['1', '2', '3', '4']],
  ])('lists only the published codes of %s', async (code, codes) => {
    stubWorkforceUpstream(NOTHING);
    const list = await service.workforce.listDimension(code, scope, ctx);
    expect(list?.values.map((value) => value.code)).toEqual(codes);
  });

  it('lists the years from the catalog, and nothing for a measure', async () => {
    const requests = stubWorkforceUpstream(NOTHING);
    const years = await service.workforce.listDimension('year', scope, ctx);
    expect(years).toMatchObject({ source: 'dataset_catalog' });
    expect(years?.values.at(0)?.code).toBe('1990');
    expect(years?.values.at(-1)?.code).toBe('2025');
    expect(await service.workforce.listDimension('EmpEnd', scope, ctx)).toBeUndefined();
    expect(requests).toHaveLength(0);
  });

  it('fails when the list itself cannot be read', async () => {
    stubWorkforceUpstream(NOTHING, ['sex']);
    await expect(service.workforce.listDimension('sex', scope, ctx)).rejects.toMatchObject({
      data: { reason: 'upstream_error' },
    });
  });
});

describe('optional lookup active budget (#226)', () => {
  /** Stall the first data request for 15 s before answering normally on retry. */
  const stallFirstData = (answer: Parameters<typeof stubWorkforceUpstream>[0]) => {
    const requests = stubWorkforceUpstream(answer);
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
    return requests;
  };

  it('preserves publishedPeriods in explainEmpty after a 15 s data stall and retry', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    ctx = censusCallContext(createMockContext());
    const requests = stallFirstData((url) =>
      url.searchParams.get('time')?.startsWith('from ') ? captured.michiganPeriod : NOTHING(),
    );
    const michigan: Overrides = {
      geographyLevel: 'state',
      geographyFips: '26',
      parentFips: undefined,
      predicates: { quarter: '4' },
    };

    const queryPromise = run(michigan);
    await vi.advanceTimersByTimeAsync(16_000);
    expect((await queryPromise).rows).toEqual([]);

    const hint = await explain(michigan);
    expect(hint).toBe(
      'Michigan (26) is published from 2000-Q3 through 2021-Q3. Choose a quarter in that range.',
    );
    expect(
      dataRequests(requests).filter((url) => url.searchParams.get('time')?.startsWith('from ')),
    ).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves unlistedAreas and unpublishedCategories in explainEmpty after a 15 s data stall', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    ctx = censusCallContext(createMockContext());
    stallFirstData(NOTHING);
    const unlistedQuery: Overrides = { geographyFips: '999', predicates: { quarter: '4' } };
    const unlistedRun = run(unlistedQuery);
    await vi.advanceTimersByTimeAsync(16_000);
    await unlistedRun;
    expect(await explain(unlistedQuery)).toContain('Louisiana (22) has no county coded "999".');

    service = new CensusApiService();
    ctx = censusCallContext(createMockContext());
    stallFirstData(NOTHING);
    const unknownIndQuery: Overrides = { predicates: { industry: '9999', quarter: '4' } };
    const unknownRun = run(unknownIndQuery);
    await vi.advanceTimersByTimeAsync(16_000);
    await unknownRun;
    expect(await explain(unknownIndQuery)).toContain(
      'industry has no code "9999". census_list_predicate_values lists its codes.',
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves post-data unpublishedCategories inside query() when a listed category is dropped after a 15 s stall', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    ctx = censusCallContext(createMockContext());
    stallFirstData(() => captured.orleansFoodPrivate2025Q4);

    const pending = run({
      predicates: { industry: ['722', '999999'], sex: '9', quarter: '4' },
    });
    await vi.advanceTimersByTimeAsync(16_000);
    const result = await pending;
    expect(result.rows).toHaveLength(1);
    expect(result.notices?.join(' ')).toContain('sex has no code "9".');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts concurrent optional reads once and caps later hung reads to the remaining active budget', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    ctx = censusCallContext(createMockContext());
    stubWorkforceUpstream(NOTHING);
    const upstream = fetch;

    const pendingSignals: AbortSignal[] = [];
    let stalledData = false;
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/data/timeseries/qwi/sa') {
        if (url.searchParams.get('time')?.startsWith('from ')) {
          if (!init?.signal) throw new Error('Missing signal');
          pendingSignals.push(init.signal);
          return new Promise<Response>((_, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        if (!stalledData) {
          stalledData = true;
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
      }
      // Every initial LEHD file takes 4 s concurrently -> active time spent is 4 s, not 4 s * N.
      if (url.host === 'lehd.ces.census.gov') {
        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(init?.signal?.reason);
          };
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve(upstream(input, init));
          }, 4_000);
        });
      }
      return upstream(input, init);
    });

    const michigan: Overrides = {
      geographyLevel: 'state',
      geographyFips: '26',
      parentFips: undefined,
      predicates: { quarter: '4' },
    };
    const queryPromise = run(michigan);
    await vi.advanceTimersByTimeAsync(16_000);
    await queryPromise;

    // 4 s active optional time spent in initial query -> 6 s remaining for hung publishedPeriods.
    let done = false;
    const explainPromise = explain(michigan).then((text) => {
      done = true;
      return text;
    });
    await vi.advanceTimersByTimeAsync(5_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const hint = await explainPromise;
    expect(done).toBe(true);
    expect(pendingSignals.length).toBeGreaterThan(0);
    expect(pendingSignals.every((signal) => signal.aborted)).toBe(true);
    expect(hint).toContain('the quarters for Michigan (26) could not be read');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still bounds late post-data optional reads by the call deadline reserve and keeps 50 s fatal', async () => {
    vi.useFakeTimers();
    ctx = censusCallContext(createMockContext());
    stubWorkforceUpstream(NOTHING);
    const upstream = fetch;

    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.searchParams.get('time')?.startsWith('from ')) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return upstream(input, init);
    });

    const michigan: Overrides = {
      geographyLevel: 'state',
      geographyFips: '26',
      parentFips: undefined,
      predicates: { quarter: '4' },
    };
    // Simulate 44 s already elapsed in the 50 s call budget -> expiresAtMs - 1_000 leaves 5 s, not 10 s.
    await vi.advanceTimersByTimeAsync(44_000);
    let done = false;
    const explainPromise = explain(michigan).then((text) => {
      done = true;
      return text;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await explainPromise).toContain('the quarters for Michigan (26) could not be read');
    expect(vi.getTimerCount()).toBe(0);

    // Past the 50 s call budget, optional lookups surface the fatal call deadline error.
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(explain({ ...michigan, geographyFips: '22' })).rejects.toMatchObject({
      data: { reason: 'upstream_error', callDeadlineExceeded: true },
    });
  });

  it('does not leak active budget when an initial lookup fails before a slow data request', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    ctx = censusCallContext(createMockContext());
    const requests = stallFirstData((url) =>
      url.searchParams.get('time')?.startsWith('from ') ? captured.michiganPeriod : NOTHING(),
    );
    const upstream = fetch;
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/label_sex.csv')) {
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }
      return upstream(input, init);
    });

    const michigan: Overrides = {
      geographyLevel: 'state',
      geographyFips: '26',
      parentFips: undefined,
      predicates: { quarter: '4' },
    };
    const runPromise = run(michigan);
    await vi.advanceTimersByTimeAsync(16_000);
    await runPromise;

    // Failed label_sex.csv did not stick the active clock open during the 15 s data stall.
    const hint = await explain(michigan);
    expect(hint).toBe(
      'Michigan (26) is published from 2000-Q3 through 2021-Q3. Choose a quarter in that range.',
    );
    expect(
      dataRequests(requests).filter((url) => url.searchParams.get('time')?.startsWith('from ')),
    ).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
