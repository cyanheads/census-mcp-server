/**
 * @fileoverview Tests for CensusApiService — GEOID composition in parseResponse across
 * geography levels, and the geography.json-driven parent pre-validation in checkGeography.
 * @module tests/services/census-api/census-api-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDiscoveryConfig, getServerConfig } from '@/config/server-config.js';
import {
  CensusApiService,
  codesSentFor,
  describeColumnBudget,
  describeColumnLimit,
  describeNotVariableCodes,
  getCensusApiService,
  getColumnsFor,
  initCensusApiService,
  normalizePredicates,
  normalizeVariableCodes,
  observeRecordValues,
  openEndedColumnsFor,
  padFips,
  planQueryColumns,
  readVariableCode,
  readVariableEntries,
  readVariableItems,
  rowCodesFor,
} from '@/services/census-api/census-api-service.js';
import { censusCallContext } from '@/services/census-api/census-request.js';
import type { SuppliedParent } from '@/services/census-api/types.js';
import type { CensusGroup, CensusVariable } from '@/services/variable-cache/types.js';
import {
  initVariableCacheService,
  VariableCacheService,
} from '@/services/variable-cache/variable-cache-service.js';

vi.mock('@/config/server-config.js', () => ({
  getDiscoveryConfig: vi.fn(() => ({ variableCacheTtlHours: 24, clampLimits: true })),
  getServerConfig: vi.fn(() => ({
    censusApiKey: 'test-key',
    variableCacheTtlHours: 24,
    clampLimits: true,
  })),
}));

/**
 * Bodies handed out in call order. A queued `Response` is served as-is, which is how a non-2xx
 * status and its body are staged; anything else is served as a 200 JSON body. A request past the
 * end of the queue rejects, so a test cannot pass on a request it never staged.
 */
let responses: unknown[] = [];
/** Every URL the service requested, in order. */
let requestedUrls: string[] = [];

const queue = (...bodies: unknown[]) => {
  responses = bodies;
};

let service: CensusApiService;

beforeEach(() => {
  responses = [];
  requestedUrls = [];
  service = new CensusApiService();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL) => {
      requestedUrls.push(String(url));
      if (responses.length === 0) return Promise.reject(new Error('unmocked fetch'));
      const body = responses.shift();
      if (body instanceof Response) return Promise.resolve(body);
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
});

/** The `get=` list of the n-th request, decoded and split. */
const getColumns = (n = 0) =>
  decodeURIComponent(requestedUrls[n]?.match(/[?&]get=([^&]*)/)?.[1] ?? '').split(',');

afterEach(() => {
  vi.unstubAllGlobals();
});

const query = (
  geographyLevel: string,
  overrides: Partial<Parameters<CensusApiService['queryData']>[0]> = {},
) =>
  service.queryData(
    {
      variables: ['B19013_001E'],
      geographyLevel,
      geographyFips: '*',
      dataset: 'acs/acs5',
      year: 2023,
      ...overrides,
    },
    createMockContext(),
  );

describe('encoded geography lists (#166)', () => {
  const ids = Array.from({ length: 1100 }, (_, i) => `1400000US53033${String(i).padStart(6, '0')}`);
  it('combines nonempty chunks around a 204, once per requested identifier', async () => {
    const row = (id: string) => [
      ['NAME', 'B19013_001E', 'ucgid'],
      ['Tract', '42', id],
    ];
    queue(
      row('1400000US53033000000'),
      new Response(null, { status: 204 }),
      row('1400000US53033000700'),
      row('1400000US53033001099'),
    );
    const rows = await query('tract', { ucgid: [...ids, ids[0]].join(',') });
    expect(requestedUrls.length).toBeGreaterThan(2);
    expect(requestedUrls.every((url) => url.length <= 7400)).toBe(true);
    expect(
      requestedUrls.flatMap((url) => new URL(url).searchParams.get('ucgid')?.split(',')),
    ).toEqual(ids);
    expect(rows.map((row) => row.geographyGeoid)).toEqual([
      '53033000000',
      '53033000700',
      '53033001099',
    ]);
  });

  it('charges encoded separators, predicates and variables to each direct list request', async () => {
    const codes = Array.from({ length: 1900 }, (_, i) => String(i).padStart(5, '0'));
    queue([], [], [], []);
    await query('zip code tabulation area', {
      geographyFips: codes.join(','),
      predicates: { LABEL: 'é'.repeat(160) },
    });
    expect(requestedUrls.length).toBeGreaterThan(2);
    expect(requestedUrls.every((url) => url.length <= 7400)).toBe(true);
    expect(
      requestedUrls.flatMap((url) => {
        const params = new URL(url).searchParams;
        expect(params.get('LABEL')).toBe('é'.repeat(160));
        expect(params.get('get')).toContain('B19013_001E');
        return params.get('for')?.split(':')[1]?.split(',');
      }),
    ).toEqual(codes);
  });

  it('rejects an unsplittable item before fetching any chunk', async () => {
    await expect(
      query('place', { geographyFips: `63000,${'0'.repeat(7500)}`, parentFips: '53' }),
    ).rejects.toMatchObject({
      data: { reason: 'request_too_long', recovery: { hint: expect.stringContaining('shorter') } },
    });
    expect(requestedUrls).toHaveLength(0);
  });

  it('propagates a later refusal without returning partial data', async () => {
    queue(
      [
        ['NAME', 'B19013_001E', 'ucgid'],
        ['Tract', '42', '1400000US53033000000'],
      ],
      new Response('invalid query', { status: 400 }),
    );
    await expect(query('tract', { ucgid: ids.join(',') })).rejects.toMatchObject({
      data: { status: 400 },
    });
    expect(requestedUrls).toHaveLength(2);
  });
});

describe('abscs state requests (#211)', () => {
  /** The states and DC in the two requests every abscs state listing is sent as. */
  const HALVES = [
    'state:01,02,04,05,06,08,09,10,11,12,13,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29',
    'state:30,31,32,33,34,35,36,37,38,39,40,41,42,44,45,46,47,48,49,50,51,53,54,55,56',
  ];
  const scopes = () => requestedUrls.map((url) => new URL(url).searchParams.get('for'));
  const women = {
    dataset: 'abscs',
    year: 2020,
    variables: ['FIRMPDEMP'],
    predicates: { SEX: '002' },
  };
  /** Women-owned firms, 2020 (state-2020-women-list). */
  const body = (...rows: [name: string, firms: string, state: string][]) => [
    ['NAME', 'FIRMPDEMP', 'SEX', 'state'],
    ...rows.map(([name, firms, state]) => [name, firms, '002', state]),
  ];

  it('sends "*" as two lists of state codes and merges their rows', async () => {
    queue(
      body(['California', '171932', '06'], ['Alaska', '3830', '02']),
      body(['Texas', '94940', '48']),
    );
    const rows = await query('state', women);
    expect(scopes()).toEqual(HALVES);
    expect(requestedUrls.map((url) => new URL(url).searchParams.get('SEX'))).toEqual([
      '002',
      '002',
    ]);
    expect(
      rows.map((row) => [row.geographyGeoid, row.geographyFips, row.variables.FIRMPDEMP?.estimate]),
    ).toEqual([
      ['06', '06', 171932],
      ['02', '02', 3830],
      ['48', '48', 94940],
    ]);
  });

  it('keeps the rows of one list when the other matches nothing', async () => {
    queue(new Response(null, { status: 204 }), body(['Texas', '94940', '48']));
    const rows = await query('state', women);
    expect(rows.map((row) => row.geographyFips)).toEqual(['48']);
  });

  it('fails the call, with no partial listing, when the second list is refused', async () => {
    queue(body(['Alaska', '3830', '02']), new Response('invalid query', { status: 400 }));
    await expect(query('state', women)).rejects.toMatchObject({ data: { status: 400 } });
  });

  it.each([
    ['a single code', 'state', '53', 'state:53'],
    ['a short list', 'state', '53,06', 'state:53,06'],
    ['another level', 'county', '*', 'county:*'],
  ])('sends %s as given', async (_, level, geographyFips, sent) => {
    queue([]);
    await query(level, { ...women, geographyFips });
    expect(scopes()).toEqual([sent]);
  });

  it('splits a list of every state typed out the same way', async () => {
    queue([], []);
    const every = HALVES.map((half) => half.slice('state:'.length)).join(',');
    await query('state', { ...women, geographyFips: every });
    expect(scopes()).toEqual(HALVES);
  });

  it('leaves the other business datasets on "*"', async () => {
    queue([], []);
    await query('state', { ...women, dataset: 'absnesd', year: 2023 });
    await query('state', { ...women, dataset: 'cbp', year: 2023, predicates: {} });
    expect(scopes()).toEqual(['state:*', 'state:*']);
  });

  it('leaves a ucgid collection alone', async () => {
    queue([
      ['NAME', 'FIRMPDEMP', 'ucgid'],
      ['Alaska', '3830', '0400000US02'],
    ]);
    await query('state', { ...women, ucgid: 'pseudo(0100000US$0400000)' });
    expect(requestedUrls).toHaveLength(1);
    expect(scopes()).toEqual([null]);
  });

  it('enumerates codes at the state level from both lists, once each', async () => {
    const sizes = (...rows: [label: string, code: string, state: string][]) => [
      ['EMPSZFI_LABEL', 'EMPSZFI', 'state'],
      ...rows,
    ];
    const params = {
      dataset: 'abscs',
      year: 2021,
      code: 'EMPSZFI',
      labelAttribute: 'EMPSZFI_LABEL',
      geographyLevel: 'state',
    };
    queue(
      sizes(['All firms', '001', '06'], ['Firms with 1 to 4 employees', '612', '06']),
      sizes(['All firms', '001', '48'], ['Firms with 500 employees or more', '657', '48']),
    );
    const read = () => service.fetchPredicateValues(params, createMockContext());
    await expect(read()).resolves.toEqual([
      { code: '001', label: 'All firms' },
      { code: '612', label: 'Firms with 1 to 4 employees' },
      { code: '657', label: 'Firms with 500 employees or more' },
    ]);
    expect(scopes()).toEqual(HALVES);
    await read();
    expect(requestedUrls).toHaveLength(2);
  });

  it('gives both lists of an enumeration one deadline', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      // The first list answers after 10 s and the second never does.
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_url: string, init: RequestInit) =>
            new Promise((resolve, reject) => {
              calls += 1;
              if (calls === 1)
                setTimeout(() => resolve(new Response(null, { status: 204 })), 10_000);
              init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            }),
        ),
      );
      const startedAt = Date.now();
      const settled = service
        .fetchPredicateValues(
          { dataset: 'abscs', year: 2021, code: 'SEX', geographyLevel: 'state' },
          createMockContext(),
        )
        .catch((error: unknown) => ({ error, elapsedMs: Date.now() - startedAt }));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await settled).toMatchObject({ error: { data: { reason: 'upstream_error' } } });
      expect((await settled) as { elapsedMs: number }).toHaveProperty('elapsedMs', 40_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('direct VTD codes', () => {
  const scope = {
    dataset: 'dec/pl',
    year: 2010,
    variables: ['P001001'],
    ucgid: 'pseudo(0500000US01013$7000000)',
  };

  it('keeps requested VTD and GEO_ID values and the collection identity', async () => {
    queue([
      ['NAME', 'VTD', 'GEO_ID', 'ucgid'],
      ['Providence', '0010', '7000000US01013000010', '7000000US01013000010'],
    ]);
    // The tools mark VTD and GEO_ID as codes (codeColumnsFor): dec/pl lists both in no table.
    const [row] = await query('voting district', {
      ...scope,
      variables: ['VTD', 'GEO_ID'],
      codeColumns: ['VTD', 'GEO_ID'],
    });
    expect(getColumns()).toEqual(['NAME', 'VTD', 'GEO_ID']);
    expect(row).toMatchObject({
      geographyFips: '000010',
      geographyGeoid: '01013000010',
      variables: { VTD: { value: '0010' }, GEO_ID: { value: '7000000US01013000010' } },
    });
    expect(row?.directGeography).toEqual({ fips: '0010', geoid: '010130010' });
  });

  it.each([
    [2010, '25013002744', '2744', '250132744'],
    [2010, '0401300011a', '11a', '0401311a'],
    [2010, '1328900JV/W', 'JV/W', '13289JV/W'],
    [2010, '01013012-4A', '12-4A', '0101312-4A'],
    [2000, '06037000000', '999999', '06037999999'],
  ] as const)(
    'uses the raw %i code for child %s across variants',
    async (year, id, fips, geoid) => {
      const code = year === 2000 ? 'PL001001' : 'P001001';
      queue([
        ['NAME', code, 'VTD', 'ucgid'],
        ['District', '15', fips, `7000000US${id}`],
      ]);
      const [row] = await query('voting district', {
        ...scope,
        year,
        variables: [code],
        ucgid: `pseudo(0400000US${id.slice(0, 2)}$700A100)`,
      });
      expect(getColumns()).toEqual(['NAME', code, 'VTD']);
      expect(row?.directGeography).toEqual({ fips, geoid });
      expect(row?.variables).not.toHaveProperty('VTD');
      expect(requestedUrls).toHaveLength(1);
    },
  );

  it('keeps unknown codes distinct from non-collection rows', async () => {
    queue([
      ['NAME', 'P001001', 'VTD', 'ucgid'],
      ['District', '12', null, '7000000US01013000010'],
      ['District', '13', ' ', '7000000US01013000011'],
      ['District', '14', '12', '1400000US01013000012'],
      ['District', '15', '13', '7000000US000013'],
      ['District', '16', '14', '7000000USABCDE000014'],
    ]);
    const rows = await query('voting district', scope);
    expect(rows.map((row) => row.directGeography)).toEqual([null, null, null, null, null]);
  });

  it.each([
    { year: 2020 },
    { dataset: 'dec/sf1' },
    { ucgid: 'pseudo(0500000US01013$1400000)' },
    { ucgid: '' },
  ])('leaves other scopes alone even if VTD is returned (%o)', async (other) => {
    queue([
      ['NAME', 'P001001', 'VTD', 'ucgid'],
      ['District', '12', '0010', '7000000US01013000010'],
    ]);
    const [row] = await query('voting district', { ...scope, ...other });
    expect(getColumns()).toEqual(['NAME', 'P001001']);
    expect(row).not.toHaveProperty('directGeography');
  });

  it('fits VTD beside a table and 48 codes without displacing a 49th code', async () => {
    const group = { id: 'P1', columns: ['NAME', 'GEO_ID', 'P001001'] };
    const codes = Array.from({ length: 48 }, (_, i) => `P002${String(i + 1).padStart(3, '0')}`);
    queue(
      [
        ['NAME', 'VTD', 'ucgid'],
        ['District', '0010', '7000000US01013000010'],
      ],
      [
        ['NAME', 'ucgid'],
        ['District', '7000000US01013000010'],
      ],
    );
    await query('voting district', { ...scope, group, variables: ['P001001', ...codes] });
    const [row] = await query('voting district', {
      ...scope,
      group,
      variables: [...codes, 'P002049'],
    });
    expect(getColumns()).toEqual(['NAME', ...codes, 'VTD', 'group(P1)']);
    expect(getColumns(1)).toEqual(['NAME', ...codes, 'P002049', 'group(P1)']);
    expect(row?.directGeography).toBeNull();
    expect(requestedUrls).toHaveLength(2);
  });
});

describe('CensusApiService.parseResponse — GEOID composition', () => {
  it.each([
    ['tract', ['state', 'county'], ['53', '033'], '0071', '53033007100'],
    ['block', ['state', 'county', 'tract'], ['53', '033', '0071'], '1000', '530330071001000'],
    ['tract', ['state', 'county'], ['53', '033'], '000401', '53033000401'],
  ] as const)(
    'emits canonical dec/pl 2000 %s GEOID for %s / %s / %s',
    async (level, parents, scope, fips, geoid) => {
      queue([
        ['NAME', 'PL001001', ...parents, level],
        ['Geography', '87', ...scope, fips],
      ]);
      const rows = await query(level, { variables: ['PL001001'], dataset: 'dec/pl', year: 2000 });
      expect(rows).toMatchObject([{ geographyFips: fips, geographyGeoid: geoid }]);
    },
  );
  it('sends the collection alone and reads the row GEOID without requesting GEO_ID', async () => {
    queue([
      ['NAME', 'B19013_001E', 'ucgid'],
      ['King County, Washington', '122148', '0500000US53033'],
    ]);

    const collection = { ucgid: 'pseudo(310M700US42660$0500000)' };
    const rows = await query('county', collection);
    const params = new URL(requestedUrls[0] as string).searchParams;
    expect(params.get('ucgid')).toBe(collection.ucgid);
    expect(params.has('for')).toBe(false);
    expect(params.has('in')).toBe(false);
    expect(params.get('get')).toBe('NAME,B19013_001E');
    expect(rows[0]).toMatchObject({
      geographyFips: '033',
      geographyGeoid: '53033',
      variables: { B19013_001E: { estimate: 122148 } },
    });
    expect(rows[0]?.variables).not.toHaveProperty('GEO_ID');
  });

  it('reads an alphanumeric summary code for a county-qualified estate', async () => {
    queue([
      ['NAME', 'B19013_001E', 'ucgid'],
      ['Estate', '12000', '06V0000US7801012345'],
    ]);

    const rows = await query('estate', { ucgid: 'pseudo(0500000US78010$06V0000)' });
    expect(rows[0]).toMatchObject({ geographyFips: '12345', geographyGeoid: '7801012345' });
  });

  it('keeps the canonical historic GEOID and uses the local code the ordinary API expects', async () => {
    queue([
      ['NAME', 'B19013_001E', 'ucgid'],
      ['Census Tract 1', '5530', '1400000US53033000100'],
      ['Census Tract 1.01', '3417', '1400000US53033000101'],
    ]);

    const rows = await query('tract', {
      dataset: 'dec/pl',
      year: 2000,
      ucgid: 'pseudo(0500000US53033$1400000)',
    });
    expect(rows.map((row) => [row.geographyFips, row.geographyGeoid])).toEqual([
      ['0001', '53033000100'],
      ['000101', '53033000101'],
    ]);
  });

  it('reads a digit-only collection, a second "US" inside the GEOID included', async () => {
    queue([
      ['NAME', 'P1_001N', 'ucgid'],
      ['SHL 32-0001 Voting District', '1002', '7000000US53033000001'],
      ['US01 Voting District', '980', '7000000US1719500US01'],
    ]);

    const rows = await query('voting district', {
      variables: ['P1_001N'],
      dataset: 'dec/pl',
      year: 2020,
      ucgid: 'pseudo(0500000US53033$7000000)',
    });
    expect(rows.map((row) => [row.geographyFips, row.geographyGeoid])).toEqual([
      ['000001', '53033000001'],
      ['00US01', '1719500US01'],
    ]);
  });

  it("reads the nation's echo, which carries nothing after US, as GEOID 1", async () => {
    queue([
      ['NAME', 'B19013_001E', 'ucgid'],
      ['United States', '78538', '0100000US'],
    ]);

    const rows = await query('us', { ucgid: 'pseudo(0100000US$0100000)' });
    expect(rows[0]).toMatchObject({ geographyFips: '1', geographyGeoid: '1' });
  });

  /**
   * The GEOID after "US" is read as published. Each form here is one the Census echoes: Vermont's
   * legislative districts on acs/acs5 2019 and 2024, and voting districts on dec/pl 2000, 2010, and
   * 2020, whose codes carry hyphens, periods, slashes, and lowercase letters.
   */
  it.each([
    ['state legislative district (lower chamber)', 'acs/acs5', 2024, '620L900US50A-1', 'A-1'],
    ['state legislative district (lower chamber)', 'acs/acs5', 2024, '620L900US50A-R', 'A-R'],
    ['state legislative district (lower chamber)', 'acs/acs5', 2019, '620L600US50B-1', 'B-1'],
    ['state legislative district (upper chamber)', 'acs/acs5', 2019, '610U600US50E-O', 'E-O'],
    ['voting district', 'dec/pl', 2020, '7000000US010130012.2', '0012.2'],
    ['voting district', 'dec/pl', 2020, '7000000US72001055.10', '055.10'],
    ['voting district', 'dec/pl', 2020, '7000000US17091Arom01', 'Arom01'],
    ['voting district', 'dec/pl', 2020, '7000000US3002301-77E', '01-77E'],
    ['voting district', 'dec/pl', 2020, '7000000US05081000L/C', '000L/C'],
    ['voting district', 'dec/pl', 2010, '7000000US1328900JV/W', '00JV/W'],
    ['voting district', 'dec/pl', 2010, '7000000US0401300011a', '00011a'],
    ['voting district', 'dec/pl', 2010, '7000000US490350z1104', '0z1104'],
    ['voting district', 'dec/pl', 2010, '7000000US17099BC6/10', 'BC6/10'],
    ['voting district', 'dec/pl', 2010, '7000000US46023VTD-3c', 'VTD-3c'],
    ['voting district', 'dec/pl', 2000, '7000000US4900300R/EG', '00R/EG'],
    ['voting district', 'dec/pl', 2000, '7000000US49013DU1-02', 'DU1-02'],
  ] as const)(
    'reads %s on %s %i from %s, the GEOID unchanged',
    async (level, dataset, year, echo, fips) => {
      queue([
        ['NAME', 'P1_001N', 'ucgid'],
        ['Geography', '100', echo],
      ]);

      const rows = await query(level, {
        variables: ['P1_001N'],
        dataset,
        year,
        ucgid: `pseudo(0400000US${echo.slice(9, 11)}$${echo.slice(0, 3)}0000)`,
      });
      expect(rows).toMatchObject([{ geographyFips: fips, geographyGeoid: echo.slice(9) }]);
    },
  );

  it('reads every row of a collection that mixes digit-only and other GEOIDs', async () => {
    queue([
      ['NAME', 'P001001', 'ucgid'],
      ['289DB - DRY BRANCH Voting District', '2477', '7000000US132890000DB'],
      ['289JV/W - JEFFERSONVILLE Voting District', '1895', '7000000US1328900JV/W'],
      ['289SG/T - SHADY GROVE/TAR Voting District', '1156', '7000000US1328900SG/T'],
    ]);

    const rows = await query('voting district', {
      variables: ['P001001'],
      dataset: 'dec/pl',
      year: 2010,
      ucgid: 'pseudo(0500000US13289$7000000)',
    });
    expect(rows.map((row) => [row.geographyFips, row.geographyGeoid])).toEqual([
      ['0000DB', '132890000DB'],
      ['00JV/W', '1328900JV/W'],
      ['00SG/T', '1328900SG/T'],
    ]);
    expect(rows.map((row) => row.variables.P001001?.estimate)).toEqual([2477, 1895, 1156]);
  });

  /**
   * A row whose echo is not the seven-character summary identifier, "US", and a GEOID fails the
   * whole response. The same request returns the same response, so the failure is not retryable
   * and its hint names the request to make instead.
   */
  it.each([
    ['a bare GEOID', '53033000001'],
    ['a six-character summary identifier', '700000US53033000001'],
    ['a lowercase "us"', '7000000us53033000001'],
    ['no "US" after the summary identifier', '7000000XX53033000001'],
    ['a lowercase summary identifier', '620l900US50A-1'],
    ['an empty cell', ''],
    ['a space in the GEOID', '7000000US53033 00001'],
    ['a line break after the GEOID', '7000000US53033000001\n'],
    ['a character outside ASCII', '7000000US5303300000é'],
    ['nothing after "US" below the nation', '0500000US'],
  ])('fails the collection, not retryable, on %s', async (_, echo) => {
    queue([
      ['NAME', 'P1_001N', 'ucgid'],
      ['SHL 32-0001 Voting District', '1002', '7000000US53033000001'],
      ['Geography', '100', echo],
    ]);

    const error = await query('voting district', {
      variables: ['P1_001N'],
      dataset: 'dec/pl',
      year: 2020,
      ucgid: 'pseudo(0500000US53033$7000000)',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'upstream_error',
        retryable: false,
        recovery: { hint: expect.stringContaining('geography_level') },
      },
    });
    expect((error as McpError).data?.recovery).not.toMatchObject({
      hint: expect.stringMatching(/retry/i),
    });
    expect(requestedUrls).toHaveLength(1);
  });

  it('fails the collection when the response carries no ucgid column', async () => {
    queue([
      ['NAME', 'P1_001N'],
      ['SHL 32-0001 Voting District', '1002'],
    ]);

    await expect(
      query('voting district', {
        variables: ['P1_001N'],
        dataset: 'dec/pl',
        year: 2020,
        ucgid: 'pseudo(0500000US53033$7000000)',
      }),
    ).rejects.toMatchObject({ data: { reason: 'upstream_error', retryable: false } });
  });

  it('sends comma-separated ucgid lists with literal commas and parses local FIPS + canonical GEOID (#162)', async () => {
    queue([
      ['NAME', 'B01003_001E', 'ucgid'],
      ['Marion County, Indiana', '971822', '0500000US18097'],
      ['Franklin County, Ohio', '1321635', '0500000US39049'],
    ]);

    const rows = await query('county', {
      variables: ['B01003_001E'],
      dataset: 'acs/acs5',
      year: 2023,
      geographyFips: '39049,18097',
      ucgid: '0500000US39049,0500000US18097',
    });

    expect(requestedUrls[0]).toContain('&ucgid=0500000US39049,0500000US18097&');
    expect(requestedUrls[0]).not.toContain('0500000US39049%2C');
    expect(rows).toEqual([
      {
        geographyName: 'Marion County, Indiana',
        geographyFips: '097',
        geographyGeoid: '18097',
        variables: { B01003_001E: { estimate: 971822, suppressed: false } },
      },
      {
        geographyName: 'Franklin County, Ohio',
        geographyFips: '049',
        geographyGeoid: '39049',
        variables: { B01003_001E: { estimate: 1321635, suppressed: false } },
      },
    ]);
  });

  it('does not trigger direct VTD handling on a dec/pl 2000/2010 synthesized ucgid list whose tail contains 700 (#162)', async () => {
    queue([
      ['NAME', 'P001001', 'ucgid'],
      ['Census Tract 10.01, County 070, Washington', '4200', '1400000US53070001001'],
    ]);

    const rows = await query('tract', {
      variables: ['P001001'],
      dataset: 'dec/pl',
      year: 2010,
      geographyFips: '53070001001',
      ucgid: '1400000US53070001001',
    });

    const sentGet = new URL(requestedUrls[0]!).searchParams.get('get');
    expect(sentGet).toBe('NAME,P001001');
    expect(rows[0]).not.toHaveProperty('directGeography');
  });

  it('uses non-collection wording when a synthesized ucgid list echoes a malformed ucgid (#162)', async () => {
    queue([
      ['NAME', 'B01003_001E', 'ucgid'],
      ['Franklin County, Ohio', '1321635', 'bad-echo'],
    ]);

    const error = await query('county', {
      variables: ['B01003_001E'],
      dataset: 'acs/acs5',
      year: 2023,
      geographyFips: '39049,18097',
      ucgid: '0500000US39049,0500000US18097',
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).message).not.toContain('collection');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'upstream_error',
        retryable: false,
        recovery: { hint: expect.not.stringContaining('collection') },
      },
    });
  });

  it('composes the state-qualified GEOID for a nationwide county query', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state', 'county'],
      ['King County, Washington', '122148', '53', '033'],
      ['Los Angeles County, California', '85398', '06', '037'],
    ]);

    const rows = await query('county');

    // The bare level code is preserved for the census_query_data round-trip...
    expect(rows.map((r) => r.geographyFips)).toEqual(['033', '037']);
    // ...and the composed GEOID is what makes cross-state matching possible.
    expect(rows.map((r) => r.geographyGeoid)).toEqual(['53033', '06037']);
    expect(rows[0]?.geographyName).toBe('King County, Washington');
  });

  it('composes state+county+tract for a tract query', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state', 'county', 'tract'],
      ['Census Tract 1.01; King County; Washington', '69028', '53', '033', '000101'],
    ]);

    const rows = await query('tract', { parentFips: '53', countyFips: '033' });

    expect(rows[0]?.geographyFips).toBe('000101');
    expect(rows[0]?.geographyGeoid).toBe('53033000101');
  });

  it('composes state+county+tract+block group for a block-group query', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state', 'county', 'tract', 'block group'],
      [
        'Block Group 1; Census Tract 1.01; King County; Washington',
        '112841',
        '53',
        '033',
        '000101',
        '1',
      ],
    ]);

    const rows = await query('block group', { parentFips: '53', countyFips: '033' });

    expect(rows[0]?.geographyGeoid).toBe('53033000101' + '1');
  });

  it('scopes a block group by its tract after the county in the in= clause', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state', 'county', 'tract', 'block group'],
      [
        'Block Group 2; Census Tract 71.01; King County; Washington',
        '136034',
        '53',
        '033',
        '007101',
        '2',
      ],
    ]);

    const rows = await query('block group', {
      geographyFips: '2',
      parentFips: '53',
      countyFips: '033',
      tractFips: '007101',
    });

    expect(requestedUrls[0]).toContain(
      '&for=block%20group%3A2&in=state:53%20county:033%20tract:007101&',
    );
    expect(rows.map((r) => r.geographyGeoid)).toEqual(['530330071012']);
  });

  it('leaves a single-column level GEOID equal to its bare FIPS', async () => {
    queue([
      ['NAME', 'B19013_001E', 'zip code tabulation area'],
      ['ZCTA5 00601', '18571', '00601'],
    ]);

    const rows = await query('zip code tabulation area');

    expect(rows[0]?.geographyFips).toBe('00601');
    expect(rows[0]?.geographyGeoid).toBe('00601');
  });

  it('excludes requested MOE variables from the composed GEOID', async () => {
    queue([
      ['NAME', 'B19013_001E', 'B19013_001M', 'state', 'county'],
      ['King County, Washington', '122148', '1808', '53', '033'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['B19013_001E', 'B19013_001M'],
        geographyLevel: 'county',
        geographyFips: '*',
        dataset: 'acs/acs5',
        year: 2023,
      },
      createMockContext(),
    );

    expect(rows[0]?.geographyGeoid).toBe('53033');
    expect(rows[0]?.variables.B19013_001E?.moe).toBe(1808);
  });

  /**
   * The Census API echoes every predicate it filtered on back as its own column, positioned
   * between the requested variables and the geography hierarchy. Treating those as geography
   * columns would splice industry and size codes into the GEOID.
   */
  it('excludes echoed predicate columns from the composed GEOID', async () => {
    queue([
      ['NAME', 'ESTAB', 'NAICS2017', 'LFO', 'EMPSZES', 'state', 'county'],
      ['King County, Washington', '577', '5112', '001', '001', '53', '033'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['ESTAB'],
        geographyLevel: 'county',
        geographyFips: '033',
        parentFips: '53',
        predicates: { NAICS2017: '5112', LFO: '001', EMPSZES: '001' },
        dataset: 'cbp',
        year: 2023,
      },
      createMockContext(),
    );

    expect(rows[0]?.geographyGeoid).toBe('53033');
    expect(rows[0]?.geographyFips).toBe('033');
    expect(rows[0]?.variables.ESTAB?.estimate).toBe(577);
  });

  /**
   * The applied-default label arrives as an extra column with no marker distinguishing it from
   * a geography column, so leaving it out of the exclusion set splices "European alone" into
   * the GEOID a caller round-trips back into another query.
   */
  it('excludes an applied-default label column from the composed GEOID', async () => {
    queue([
      ['NAME', 'T01001_001N', 'POPGROUP_LABEL', 'state', 'county'],
      ['King County, Washington', '1119875', 'European alone', '53', '033'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['T01001_001N'],
        geographyLevel: 'county',
        geographyFips: '*',
        parentFips: '53',
        defaultLabelColumns: { POPGROUP: 'POPGROUP_LABEL' },
        dataset: 'dec/ddhca',
        year: 2020,
      },
      createMockContext(),
    );

    expect(rows[0]?.geographyGeoid).toBe('53033');
    expect(rows[0]?.geographyFips).toBe('033');
    expect(rows[0]?.appliedFilters).toEqual({ POPGROUP: 'European alone' });
  });

  /**
   * Requesting the bare predicate code in `get=` flips the API from applying one default to
   * enumerating every category of it — 2,996 rows for a single state on dec/ddhca. Only the
   * `_LABEL` attribute echoes the applied default back at one row.
   */
  it('requests the label attribute and never the bare predicate code', async () => {
    queue([
      ['NAME', 'T01001_001N', 'POPGROUP_LABEL', 'state'],
      ['California', '9653100', 'European alone', '06'],
    ]);

    await service.queryData(
      {
        variables: ['T01001_001N'],
        geographyLevel: 'state',
        geographyFips: '06',
        defaultLabelColumns: { POPGROUP: 'POPGROUP_LABEL' },
        dataset: 'dec/ddhca',
        year: 2020,
      },
      createMockContext(),
    );

    const getClause = requestedUrls[0]?.match(/[?&]get=([^&]*)/)?.[1] ?? '';
    expect(decodeURIComponent(getClause)).toBe('NAME,T01001_001N,POPGROUP_LABEL');
    expect(decodeURIComponent(getClause).split(',')).not.toContain('POPGROUP');
  });

  it('carries no appliedFilters when the query set every dimension itself', async () => {
    queue([
      ['NAME', 'T01001_001N', 'POPGROUP', 'state'],
      ['California', '9653100', '1002', '06'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['T01001_001N'],
        geographyLevel: 'state',
        geographyFips: '06',
        predicates: { POPGROUP: '1002' },
        dataset: 'dec/ddhca',
        year: 2020,
      },
      createMockContext(),
    );

    expect(rows[0]?.appliedFilters).toBeUndefined();
    expect(rows[0]?.geographyGeoid).toBe('06');
  });

  it('matches the geography column however the caller cased the level name', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state', 'county'],
      ['King County, Washington', '122148', '53', '033'],
    ]);

    const rows = await query('County');

    expect(rows[0]?.geographyFips).toBe('033');
    expect(rows[0]?.geographyGeoid).toBe('53033');
  });

  it('decodes suppression sentinels rather than passing them through', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state', 'place'],
      ['Abanda CDP, Alabama', '-666666666', '01', '00100'],
    ]);

    const rows = await query('place');

    expect(rows[0]?.geographyGeoid).toBe('0100100');
    expect(rows[0]?.variables.B19013_001E?.suppressed).toBe(true);
    expect(rows[0]?.variables.B19013_001E?.estimate).toBeNull();
    expect(rows[0]?.variables.B19013_001E?.suppressionReason).toMatch(
      /too few sample observations/i,
    );
  });
});

/**
 * A column that holds text used to be coerced with `Number` like every other, so it arrived as
 * `estimate: null` with `suppressed: false` — the same shape a geography with no value has, and
 * with the text itself dropped.
 */
describe('CensusApiService.parseResponse — text values', () => {
  it('keeps a text value the caller can read instead of reporting it as missing', async () => {
    queue([
      ['NAME', 'B19013_001E', 'GEO_ID', 'state', 'county'],
      ['King County, Washington', '122148', '0500000US53033', '53', '033'],
    ]);

    const rows = await query('county', { variables: ['B19013_001E', 'GEO_ID'] });

    expect(rows[0]?.variables.GEO_ID).toEqual({
      estimate: null,
      suppressed: false,
      value: '0500000US53033',
    });
    // The measure alongside it is untouched.
    expect(rows[0]?.variables.B19013_001E?.estimate).toBe(122148);
    expect(rows[0]?.variables.B19013_001E?.value).toBeUndefined();
  });

  /**
   * `variables.json` declares the ACS median-year codes `predicateType: "string"` and serves them
   * ordinary years, so a fix keyed on the declared type would stop returning a number for them.
   */
  it('leaves a numeric value the dataset declares a string as a number', async () => {
    queue([
      ['NAME', 'B25035_001E', 'state', 'county'],
      ['King County, Washington', '1983', '53', '033'],
    ]);

    const rows = await query('county', { variables: ['B25035_001E'] });

    expect(rows[0]?.variables.B25035_001E?.estimate).toBe(1983);
    expect(rows[0]?.variables.B25035_001E?.value).toBeUndefined();
  });

  it('reports an empty cell as missing rather than as text or as zero', async () => {
    queue([
      ['NAME', 'B19013_001E', 'GEO_ID', 'state', 'county'],
      ['King County, Washington', '', null, '53', '033'],
    ]);

    const rows = await query('county', { variables: ['B19013_001E', 'GEO_ID'] });

    for (const code of ['B19013_001E', 'GEO_ID']) {
      expect(rows[0]?.variables[code]?.estimate).toBeNull();
      expect(rows[0]?.variables[code]?.value).toBeUndefined();
      expect(rows[0]?.variables[code]?.suppressed).toBe(false);
    }
  });

  it('keeps a suppressed cell suppressed rather than reading its sentinel as text', async () => {
    queue([
      ['NAME', 'B19013_001E', 'GEO_ID', 'state', 'tract'],
      [
        'Census Tract 118.02; King County; Washington',
        '-666666666',
        '1400000US53033011802',
        '53',
        '011802',
      ],
    ]);

    const rows = await query('tract', { variables: ['B19013_001E', 'GEO_ID'] });

    expect(rows[0]?.variables.B19013_001E?.suppressed).toBe(true);
    expect(rows[0]?.variables.B19013_001E?.value).toBeUndefined();
    // Suppression and text are separate states, readable side by side on one row.
    expect(rows[0]?.variables.GEO_ID?.suppressed).toBe(false);
    expect(rows[0]?.variables.GEO_ID?.value).toBe('1400000US53033011802');
  });

  it('does not read a text value that names an Object member as a suppression code', async () => {
    queue([
      ['NAME', 'UNIVERSE', 'state'],
      ['Washington', 'constructor', '53'],
    ]);

    const rows = await query('state', { variables: ['UNIVERSE'] });

    expect(rows[0]?.variables.UNIVERSE?.suppressed).toBe(false);
    expect(rows[0]?.variables.UNIVERSE?.suppressionReason).toBeUndefined();
    expect(rows[0]?.variables.UNIVERSE?.value).toBe('constructor');
  });
});

/**
 * A code column (`isCodeColumn`) passed in `codeColumns` reads as the text the dataset writes:
 * `Number` would turn `pep/charv` `AGE` "0100" into 100, which matches nothing as a predicate.
 */
describe('CensusApiService.parseResponse — code columns (#141)', () => {
  it.each([
    ['pep/charv', 'AGE', '0100'],
    ['pep/charv', 'YEAR', '2023'],
    ['cbp', 'EMPSZES', '001'],
    ['cbp', 'EMPSZES', '210'],
    ['cbp', 'NAICS2017', '00'],
    ['cbp', 'NAICS2017', '722511'],
    ['cbp', 'NAICS2017', '31-33'],
    ['acs/acs5', 'STATE', '01'],
    ['acs/acs5', 'STATE', '53'],
    ['acs/acs5', 'COUNTY', '001'],
    ['acs/acs1/spp', 'POPGROUP', '001'],
    ['geoinfo', 'STATENS', '01779804'],
  ])('keeps %s %s "%s" as written', async (dataset, code, cell) => {
    queue([
      ['NAME', code, 'state'],
      ['Washington', cell, '53'],
    ]);

    const rows = await query('state', { dataset, variables: [code], codeColumns: [code] });

    expect(rows[0]?.variables[code]).toEqual({ estimate: null, suppressed: false, value: cell });
  });

  it('reads an empty code cell as missing, and every other column per cell', async () => {
    queue([
      ['NAME', 'POP', 'AGE', 'SEX', 'MEDAGE', 'state'],
      ['Washington', '0', '', '0100', '38.1', '53'],
      ['Washington', '589', null, '2', '', '53'],
    ]);

    const rows = await query('state', {
      dataset: 'pep/charv',
      variables: ['POP', 'AGE', 'SEX', 'MEDAGE'],
      codeColumns: ['AGE'],
    });

    expect(rows.map((row) => row.variables)).toEqual([
      {
        POP: { estimate: 0, suppressed: false },
        AGE: { estimate: null, suppressed: false },
        // Not named a code column, so it is read as a number.
        SEX: { estimate: 100, suppressed: false },
        MEDAGE: { estimate: 38.1, suppressed: false },
      },
      {
        POP: { estimate: 589, suppressed: false },
        AGE: { estimate: null, suppressed: false },
        SEX: { estimate: 2, suppressed: false },
        MEDAGE: { estimate: null, suppressed: false },
      },
    ]);
  });
});

describe('CensusApiService.queryData — record columns', () => {
  /**
   * `pep/charv` publishes an April estimates base and a July estimate for every geography, so a
   * query answers with two rows carrying different numbers. Requesting MONTH and its `_DESC` is
   * what lets a caller tell which row is which; without them the two are identical apart from
   * the value.
   */
  it('labels each row with the record it came from', async () => {
    queue([
      ['NAME', 'POP', 'MONTH', 'MONTH_DESC', 'state'],
      ['Washington', '7705267', '4', 'April', '53'],
      ['Washington', '7724566', '7', 'July', '53'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['POP'],
        geographyLevel: 'state',
        geographyFips: '53',
        recordColumns: { MONTH: 'MONTH_DESC' },
        dataset: 'pep/charv',
        year: 2023,
      },
      createMockContext(),
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]?.record).toEqual({ MONTH: { code: '4', label: 'April' } });
    expect(rows[1]?.record).toEqual({ MONTH: { code: '7', label: 'July' } });
    expect(rows[0]?.variables.POP?.estimate).toBe(7705267);
    expect(rows[1]?.variables.POP?.estimate).toBe(7724566);
    const getClause = requestedUrls[0]?.match(/[?&]get=([^&]*)/)?.[1] ?? '';
    expect(decodeURIComponent(getClause)).toBe('NAME,POP,MONTH,MONTH_DESC');
  });

  /**
   * The GEOID is composed from whatever columns are left once the requested ones are excluded, so
   * a record column that is not excluded gets concatenated into it — "534" instead of "53", which
   * then fails every downstream round-trip.
   */
  it('keeps record columns out of the composed GEOID', async () => {
    queue([
      ['NAME', 'POP', 'MONTH', 'MONTH_DESC', 'state', 'county'],
      ['Adams County, Washington', '20609', '4', 'April', '53', '001'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['POP'],
        geographyLevel: 'county',
        geographyFips: '*',
        parentFips: '53',
        recordColumns: { MONTH: 'MONTH_DESC' },
        dataset: 'pep/charv',
        year: 2023,
      },
      createMockContext(),
    );

    expect(rows[0]?.geographyGeoid).toBe('53001');
    expect(rows[0]?.geographyFips).toBe('001');
  });

  it('carries no record on a dataset that returns one row per geography', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state'],
      ['Washington', '94605', '53'],
    ]);

    const rows = await query('state');

    expect(rows[0]?.record).toBeUndefined();
  });
});

describe('observeRecordValues', () => {
  /**
   * A column that took one value across the response separated nothing; only the ones that took
   * several explain why a geography came back more than once, and their codes are what a caller
   * pins the record with.
   */
  it('collects the distinct values each record column took', () => {
    const observed = observeRecordValues([
      {
        geographyName: 'Washington',
        geographyFips: '53',
        geographyGeoid: '53',
        variables: {},
        record: { MONTH: { code: '7', label: 'July' }, UNIVERSE: { code: 'R', label: 'Resident' } },
      },
      {
        geographyName: 'Washington',
        geographyFips: '53',
        geographyGeoid: '53',
        variables: {},
        record: {
          MONTH: { code: '4', label: 'April' },
          UNIVERSE: { code: 'R', label: 'Resident' },
        },
      },
    ]);

    expect(observed.MONTH).toEqual([
      { code: '4', label: 'April' },
      { code: '7', label: 'July' },
    ]);
    expect(observed.UNIVERSE).toEqual([{ code: 'R', label: 'Resident' }]);
  });
});

describe('CensusApiService.queryData — predicates', () => {
  it('appends each predicate to the request URL as its own query parameter', async () => {
    queue([
      ['NAME', 'ESTAB', 'NAICS2017', 'state', 'county'],
      ['King County, Washington', '577', '5112', '53', '033'],
    ]);

    await service.queryData(
      {
        variables: ['ESTAB'],
        geographyLevel: 'county',
        geographyFips: '033',
        parentFips: '53',
        predicates: { NAICS2017: '5112' },
        dataset: 'cbp',
        year: 2023,
      },
      createMockContext(),
    );

    expect(requestedUrls[0]).toContain('&NAICS2017=5112');
    expect(requestedUrls[0]).toContain('for=county%3A033');
  });

  it('percent-encodes a predicate value so it cannot inject another parameter', async () => {
    queue([
      ['NAME', 'ESTAB', 'state'],
      ['Washington', '1', '53'],
    ]);

    await service.queryData(
      {
        variables: ['ESTAB'],
        geographyLevel: 'state',
        geographyFips: '53',
        predicates: { NAICS2017: '51&key=stolen' },
        dataset: 'cbp',
        year: 2023,
      },
      createMockContext(),
    );

    expect(requestedUrls[0]).toContain('&NAICS2017=51%26key%3Dstolen');
    expect(requestedUrls[0]?.match(/[?&]key=/g)).toHaveLength(1);
  });

  it('sends no predicate parameters when none were supplied', async () => {
    queue([
      ['NAME', 'B19013_001E', 'state'],
      ['Washington', '95000', '53'],
    ]);

    await query('state', { geographyFips: '53' });

    expect(requestedUrls[0]).not.toContain('&NAICS');
  });
});

describe('CensusApiService.parseResponse — margin-of-error pairing', () => {
  it('pairs a requested E value with its requested M value on ACS', async () => {
    queue([
      ['NAME', 'B19013_001E', 'B19013_001M', 'state'],
      ['Washington', '95000', '812', '53'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['B19013_001E', 'B19013_001M'],
        geographyLevel: 'state',
        geographyFips: '53',
        dataset: 'acs/acs5',
        year: 2024,
      },
      createMockContext(),
    );

    expect(rows[0]?.variables.B19013_001E?.moe).toBe(812);
  });

  /**
   * Outside ACS the E/M suffix carries no estimate/margin relationship, so two codes that
   * happen to share a stem are unrelated variables — pairing them would report a margin of
   * error on a value that has none.
   */
  it('leaves two same-stem codes unpaired outside ACS', async () => {
    queue([
      ['NAME', 'INVTOTE', 'INVTOTM', 'state'],
      ['Washington', '5000', '7000', '53'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['INVTOTE', 'INVTOTM'],
        geographyLevel: 'state',
        geographyFips: '53',
        dataset: 'ecnbasic',
        year: 2022,
      },
      createMockContext(),
    );

    expect(rows[0]?.variables.INVTOTE?.moe).toBeUndefined();
    expect(rows[0]?.variables.INVTOTE?.estimate).toBe(5000);
    expect(rows[0]?.variables.INVTOTM?.estimate).toBe(7000);
  });
});

/** The acs/acs5 hierarchy as the Census geography.json actually publishes it. */
const geographyJson = {
  fips: [
    { name: 'us', geoLevelDisplay: '010' },
    { name: 'state', geoLevelDisplay: '040' },
    {
      name: 'county',
      geoLevelDisplay: '050',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'tract',
      geoLevelDisplay: '140',
      requires: ['state', 'county'],
      wildcard: ['county'],
      optionalWithWCFor: 'county',
    },
    {
      name: 'block group',
      geoLevelDisplay: '150',
      requires: ['state', 'county', 'tract'],
      wildcard: ['county', 'tract'],
      optionalWithWCFor: 'tract',
    },
    {
      name: 'state legislative district (upper chamber)',
      geoLevelDisplay: '610',
      requires: ['state'],
    },
    { name: 'zip code tabulation area', geoLevelDisplay: '860' },
  ],
};

const check = (
  geographyLevel: string,
  params: {
    geographyFips?: string;
    parentFips?: string;
    countyFips?: string;
    tractFips?: string;
    /** The parents the calling tool has inputs for; census_query_data's three by default. */
    scopeParents?: readonly SuppliedParent[];
  } = {},
) =>
  service.checkGeography(
    {
      dataset: 'acs/acs5',
      year: 2023,
      geographyLevel,
      geographyFips: params.geographyFips ?? '*',
      scopeParents: params.scopeParents ?? ['state', 'county', 'tract'],
      ...(params.parentFips !== undefined && { parentFips: params.parentFips }),
      ...(params.countyFips !== undefined && { countyFips: params.countyFips }),
      ...(params.tractFips !== undefined && { tractFips: params.tractFips }),
    },
    createMockContext(),
  );

/**
 * Levels geography.json lists under several hierarchies, each entry as the Census publishes it:
 * the NECTA and AIANNH entries from dec/dhc 2020 and the `state (or part)` entries from acs/acs5
 * 2020, in their published order.
 */
const repeatedLevelsJson = {
  fips: [
    { name: 'state', geoLevelDisplay: '040' },
    {
      name: 'american indian area/alaska native area/hawaiian home land (or part)',
      geoLevelDisplay: '144',
      requires: ['state', 'county', 'tract'],
    },
    {
      name: 'american indian area/alaska native area/hawaiian home land (or part)',
      geoLevelDisplay: '154',
      requires: ['state', 'county', 'tract', 'block group'],
    },
    {
      name: 'state (or part)',
      geoLevelDisplay: '260',
      requires: ['american indian area/alaska native area/hawaiian home land'],
    },
    {
      name: 'american indian area/alaska native area/hawaiian home land (or part)',
      geoLevelDisplay: '280',
      requires: ['state'],
    },
    {
      name: 'state (or part)',
      geoLevelDisplay: '311',
      requires: ['metropolitan statistical area/micropolitan statistical area'],
    },
    {
      name: 'state (or part)',
      geoLevelDisplay: '336',
      requires: ['combined new england city and town area'],
      wildcard: ['combined new england city and town area'],
      optionalWithWCFor: 'combined new england city and town area',
    },
    {
      name: 'new england city and town area',
      geoLevelDisplay: '337',
      requires: ['combined new england city and town area'],
    },
    {
      name: 'new england city and town area (or part)',
      geoLevelDisplay: '346',
      requires: ['state', 'combined new england city and town area (or part)'],
    },
    { name: 'new england city and town area', geoLevelDisplay: '350' },
    {
      name: 'new england city and town area (or part)',
      geoLevelDisplay: '360',
      requires: ['state'],
    },
    {
      name: 'american indian area/alaska native area/hawaiian home land (or part)',
      geoLevelDisplay: '550',
      requires: ['state', 'congressional district'],
    },
  ],
};

describe('CensusApiService.checkGeography', () => {
  beforeEach(() => {
    queue(geographyJson);
  });

  it('accepts a level with no parent requirements', async () => {
    await expect(check('state')).resolves.toEqual({ status: 'ok', acceptedParents: [] });
  });

  it('accepts a wildcard county query with no parent — the API infers the state', async () => {
    await expect(check('county')).resolves.toEqual({ status: 'ok', acceptedParents: ['state'] });
  });

  it('requires the state parent for a concrete county FIPS', async () => {
    await expect(check('county', { geographyFips: '033' })).resolves.toEqual({
      status: 'parent_required',
      missingParents: ['state'],
      wildcardRelaxes: true,
    });
  });

  it('requires the state parent for a wildcard tract query', async () => {
    await expect(check('tract')).resolves.toEqual({
      status: 'parent_required',
      missingParents: ['state'],
      wildcardRelaxes: false,
    });
  });

  it('flags that a wildcard would drop the tract parent a single block group needs', async () => {
    await expect(
      check('block group', { geographyFips: '1', parentFips: '53', countyFips: '033' }),
    ).resolves.toEqual({
      status: 'parent_required',
      missingParents: ['tract'],
      wildcardRelaxes: true,
    });
  });

  it('accepts a wildcard tract query scoped by state — county is optional under a wildcard', async () => {
    await expect(check('tract', { parentFips: '53' })).resolves.toEqual({
      status: 'ok',
      acceptedParents: ['state', 'county'],
    });
  });

  it('requires both state and county for a wildcard block-group query', async () => {
    await expect(check('block group')).resolves.toEqual({
      status: 'parent_required',
      missingParents: ['state', 'county'],
      wildcardRelaxes: false,
    });
  });

  it('accepts a block-group query scoped by state and county', async () => {
    await expect(check('block group', { parentFips: '53', countyFips: '033' })).resolves.toEqual({
      status: 'ok',
      acceptedParents: ['state', 'county', 'tract'],
    });
  });

  it('requires the state parent even under a wildcard when the level has no wildcard cutoff', async () => {
    await expect(check('state legislative district (upper chamber)')).resolves.toEqual({
      status: 'parent_required',
      missingParents: ['state'],
      wildcardRelaxes: false,
    });
  });

  it('reports an unknown level as unsupported with the levels the dataset does have', async () => {
    const result = await check('bogus level');
    expect(result).toMatchObject({ status: 'level_not_supported' });
    expect((result as { availableLevels: string[] }).availableLevels).toContain('county');
  });

  it('matches the level name case-insensitively', async () => {
    await expect(check('County')).resolves.toEqual({ status: 'ok', acceptedParents: ['state'] });
  });

  describe('a "*" parent', () => {
    it.each([
      ['county', { geographyFips: '033', parentFips: '*' }, 'state'],
      ['tract', { geographyFips: '950100', parentFips: '53', countyFips: '*' }, 'county'],
    ] as const)(
      'requires a concrete parent for a specific %s under %j',
      async (level, scope, parent) => {
        await expect(check(level, scope)).resolves.toEqual({
          status: 'parent_required',
          missingParents: [parent],
          wildcardRelaxes: true,
        });
      },
    );
    /** The shapes the Census API answers: each `*` sits on a parent the entry lists under `wildcard`. */
    it.each([
      ['county', { parentFips: '*' }, ['state']],
      ['county', { geographyFips: ' * ', parentFips: '*' }, ['state']],
      ['tract', { parentFips: '53', countyFips: '*' }, ['state', 'county']],
      ['block group', { parentFips: '53', countyFips: '*' }, ['state', 'county', 'tract']],
    ] as const)(
      'is accepted where the entry wildcards it (%s, %j)',
      async (level, scope, accepted) => {
        await expect(check(level, scope)).resolves.toEqual({
          status: 'ok',
          acceptedParents: accepted,
        });
      },
    );

    /**
     * `wildcard` names the parents `*` may stand in for; the Census API answers any other with
     * HTTP 400 "wildcard not allowed for 'state' in geography hierarchy", so the parent still
     * needs a concrete code.
     */
    it.each([
      ['tract', { parentFips: '*' }, ['state']],
      ['tract', { parentFips: '*', countyFips: '*' }, ['state']],
      ['block group', { parentFips: '*', countyFips: '*' }, ['state']],
      ['block group', { parentFips: '*', countyFips: '033' }, ['state']],
      ['state legislative district (upper chamber)', { parentFips: '*' }, ['state']],
    ] as const)(
      'needs a concrete code where the entry does not wildcard it (%s, %j)',
      async (level, scope, missing) => {
        await expect(check(level, scope)).resolves.toEqual({
          status: 'parent_required',
          missingParents: missing,
          wildcardRelaxes: false,
        });
      },
    );

    /** A `*` on a parent the level never names is the parent to drop, as any value there is. */
    it('on a parent the level does not take is the parent to drop', async () => {
      await expect(check('zip code tabulation area', { parentFips: '*' })).resolves.toEqual({
        status: 'parent_not_accepted',
        unacceptedParents: ['state'],
        acceptedParents: [],
      });
    });
  });

  /**
   * The mirror of the missing-parent case. `zip code tabulation area` names no parent at all,
   * so the `in=state:53` clause built from a supplied state is a hierarchy the Census API
   * answers with an opaque 400 — the same cached metadata already rules it out.
   */
  it('rejects a state parent on a level that names no parent', async () => {
    await expect(check('zip code tabulation area', { parentFips: '53' })).resolves.toEqual({
      status: 'parent_not_accepted',
      unacceptedParents: ['state'],
      acceptedParents: [],
    });
  });

  it('rejects a county parent on a level whose only parent is state', async () => {
    await expect(
      check('state legislative district (upper chamber)', { parentFips: '53', countyFips: '033' }),
    ).resolves.toEqual({
      status: 'parent_not_accepted',
      unacceptedParents: ['county'],
      acceptedParents: ['state'],
    });
  });

  it('names both parents when a level that takes neither was given both', async () => {
    await expect(
      check('zip code tabulation area', { parentFips: '53', countyFips: '033' }),
    ).resolves.toEqual({
      status: 'parent_not_accepted',
      unacceptedParents: ['state', 'county'],
      acceptedParents: [],
    });
  });

  /**
   * Acceptance is a property of the level, not of the `*` relaxation: a wildcard changes which
   * parents are mandatory, never which ones are allowed. `tract` names county under
   * optionalWithWCFor, so a `*` target drops it from the mandatory set — reading acceptance off
   * that relaxed set would reject the county scope on the most ordinary tract comparison there
   * is, one the live API answers.
   */
  it('still accepts a parent the wildcard made optional', async () => {
    await expect(
      check('tract', { geographyFips: '*', parentFips: '53', countyFips: '033' }),
    ).resolves.toEqual({ status: 'ok', acceptedParents: ['state', 'county'] });
    await expect(
      check('block group', { geographyFips: '*', parentFips: '53', countyFips: '033' }),
    ).resolves.toEqual({ status: 'ok', acceptedParents: ['state', 'county', 'tract'] });
  });

  /**
   * A level can be under-scoped and over-scoped at once. Both halves ride one outcome, so the
   * caller fixes the call in one step instead of adding the parent and then meeting
   * `parent_not_accepted` on the retry.
   */
  it('reports a missing required parent together with an unaccepted one', async () => {
    await expect(
      check('state legislative district (upper chamber)', { countyFips: '033' }),
    ).resolves.toEqual({
      status: 'parent_required',
      missingParents: ['state'],
      wildcardRelaxes: false,
      unacceptedParents: ['county'],
    });
  });

  describe('a tract scope', () => {
    const bgScope = { parentFips: '53', countyFips: '033', tractFips: '007101' };

    it('satisfies the tract parent a single block group needs', async () => {
      await expect(check('block group', { ...bgScope, geographyFips: '2' })).resolves.toEqual({
        status: 'ok',
        acceptedParents: ['state', 'county', 'tract'],
      });
    });

    it('narrows a wildcard block-group query to one tract', async () => {
      await expect(check('block group', bgScope)).resolves.toEqual({
        status: 'ok',
        acceptedParents: ['state', 'county', 'tract'],
      });
    });

    it.each(['2', '*'])('requires the county a tract sits in (block group %s)', async (fips) => {
      await expect(
        check('block group', { geographyFips: fips, parentFips: '53', tractFips: '007101' }),
      ).resolves.toEqual({
        status: 'parent_required',
        missingParents: ['county'],
        wildcardRelaxes: false,
      });
    });

    /**
     * A single block group needs its tract, and a tract needs a concrete county, so a `*` county is
     * named alongside the missing tract — adding the tract alone would meet the "wildcard mismatch"
     * refusal below on the retry.
     */
    it('asks for a concrete county alongside the tract a single block group needs', async () => {
      await expect(
        check('block group', { parentFips: '53', countyFips: '*', geographyFips: '2' }),
      ).resolves.toEqual({
        status: 'parent_required',
        missingParents: ['county', 'tract'],
        wildcardRelaxes: true,
      });
    });

    /** Upstream answers `county:* tract:007101` with HTTP 400 "wildcard mismatch". */
    it('requires a concrete county, not "*", under a tract scope', async () => {
      await expect(
        check('block group', { ...bgScope, countyFips: '*', geographyFips: '2' }),
      ).resolves.toEqual({
        status: 'parent_required',
        missingParents: ['county'],
        wildcardRelaxes: false,
      });
    });

    it.each([
      ['tract', bgScope, ['state', 'county']],
      ['county', { parentFips: '53', tractFips: '007101' }, ['state']],
    ])(
      'rejects a tract scope on the %s level, which does not sit in a tract',
      async (level, scope, accepted) => {
        await expect(check(level, scope)).resolves.toEqual({
          status: 'parent_not_accepted',
          unacceptedParents: ['tract'],
          acceptedParents: accepted,
        });
      },
    );
  });

  it('defers to the data call when the dataset+year has no geography metadata', async () => {
    // A 404 from geography.json (unavailable year) yields an empty level list.
    responses = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('', { status: 404 }))),
    );
    // With no metadata there is no list of parents to report either.
    await expect(check('tract')).resolves.toEqual({ status: 'ok' });
  });
});

describe('CensusApiService.checkGeography — a level listed under several hierarchies', () => {
  const NECTA = 'new england city and town area';
  const NECTA_PART = 'new england city and town area (or part)';
  const AIANNH_PART = 'american indian area/alaska native area/hawaiian home land (or part)';
  const STATE_PART = 'state (or part)';
  const CNECTA = 'combined new england city and town area';

  beforeEach(() => {
    queue(repeatedLevelsJson);
  });

  /**
   * Every entry with the name is a hierarchy the level can be queried in, so a call any one of
   * them accepts runs — and the scopes the call could still narrow by are that entry's parents.
   */
  it.each([
    ['NECTA, "*", no parent (second entry)', NECTA, {}, []],
    ['NECTA, a concrete code, no parent', NECTA, { geographyFips: '70450' }, []],
    ['NECTA (or part) under a state', NECTA_PART, { parentFips: '25' }, ['state']],
    [
      'AIANNH (or part) under a state (its third entry)',
      AIANNH_PART,
      { parentFips: '04' },
      ['state'],
    ],
    [
      'state (or part), "*", no parent (the CNECTA entry the wildcard relaxes)',
      STATE_PART,
      {},
      [CNECTA],
    ],
  ] as const)('accepts %s', async (_label, level, scope, accepted) => {
    await expect(check(level, scope)).resolves.toEqual({
      status: 'ok',
      acceptedParents: accepted,
    });
  });

  /** A supplied parent is intent (#21): an entry reached by adding one beats one reached by dropping one. */
  it('reports the parent to add, not the one to drop, when one change of each would work', async () => {
    await expect(check(AIANNH_PART, { parentFips: '04', countyFips: '001' })).resolves.toEqual({
      status: 'parent_required',
      missingParents: ['tract'],
      wildcardRelaxes: false,
    });
  });

  it.each([
    [
      'NECTA under a state: drop it (the entry needing CNECTA is out of reach)',
      NECTA,
      { parentFips: '25' },
      { status: 'parent_not_accepted', unacceptedParents: ['state'], acceptedParents: [] },
    ],
    [
      'NECTA (or part) with no parent: add the state, not the unreachable CNECTA (or part)',
      NECTA_PART,
      {},
      { status: 'parent_required', missingParents: ['state'], wildcardRelaxes: false },
    ],
    [
      'AIANNH (or part) with no parent: one parent to add beats three',
      AIANNH_PART,
      {},
      { status: 'parent_required', missingParents: ['state'], wildcardRelaxes: false },
    ],
    [
      'AIANNH (or part) under a state and county, from a tool with no tract input: drop the county',
      AIANNH_PART,
      { parentFips: '04', countyFips: '001', scopeParents: ['state', 'county'] },
      { status: 'parent_not_accepted', unacceptedParents: ['county'], acceptedParents: ['state'] },
    ],
  ] as const)(
    'reports the entry closest to the call — %s',
    async (_label, level, scope, expected) => {
      await expect(check(level, scope)).resolves.toEqual(expected);
    },
  );

  /**
   * No entry is reachable through the scope inputs, so an out-of-reach parent has to be named —
   * and the one a `*` target drops is the one worth naming, since `*` is an input the caller has.
   */
  it('names the parent a "*" target relaxes when no entry can be satisfied', async () => {
    await expect(check(STATE_PART, { geographyFips: '25' })).resolves.toEqual({
      status: 'parent_required',
      missingParents: [CNECTA],
      wildcardRelaxes: true,
    });
  });

  /**
   * The closest entry can need a parent added and a supplied one dropped at once; the outcome
   * names both, so one retry reaches it.
   */
  it.each([
    [
      'NECTA (or part) under a county alone: add the state, drop the county',
      NECTA_PART,
      { countyFips: '009' },
      { missingParents: ['state'], wildcardRelaxes: false, unacceptedParents: ['county'] },
    ],
    [
      'state (or part), a concrete code under a state: "*" for the CNECTA, drop the state',
      STATE_PART,
      { geographyFips: '25', parentFips: '25' },
      { missingParents: [CNECTA], wildcardRelaxes: true, unacceptedParents: ['state'] },
    ],
  ] as const)('reports both changes — %s', async (_label, level, scope, expected) => {
    await expect(check(level, scope)).resolves.toEqual({ status: 'parent_required', ...expected });
  });

  /**
   * A `"*"` state no entry wildcards satisfies none of them, so the state-only entry is the one
   * a concrete state reaches — the same entry that accepts `parent_fips: "04"` above.
   */
  it.each([AIANNH_PART, NECTA_PART])(
    'reports a "*" state on %s as a state to name',
    async (level) => {
      await expect(check(level, { parentFips: '*' })).resolves.toEqual({
        status: 'parent_required',
        missingParents: ['state'],
        wildcardRelaxes: false,
      });
    },
  );

  /** The CNECTA entry takes `*` with no parent, so under a state the one change is dropping it. */
  it('reports a state scope on "state (or part)", "*" as the parent to drop', async () => {
    await expect(check(STATE_PART, { parentFips: '25' })).resolves.toEqual({
      status: 'parent_not_accepted',
      unacceptedParents: ['state'],
      acceptedParents: [CNECTA],
    });
  });
});

describe('CensusApiService.queryData — empty upstream response', () => {
  /** The Census API answers a well-formed query that matches nothing with 204, no body. */
  it('reads a 204 as zero rows rather than an unparseable response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );

    await expect(query('county', { geographyFips: '999', parentFips: '53' })).resolves.toEqual([]);
  });
});

/** Verify 512-entry LRU eviction and dynamic discovery TTL (1h hit/expiry, 0h uncached). */
async function expectBoundedDiscoveryCache<K>(options: {
  fetchStub: (url: string | URL) => Response;
  keyAt: (index: number) => K;
  loadEntry: (
    target: CensusApiService,
    key: K,
    ctx: ReturnType<typeof createMockContext>,
  ) => Promise<unknown>;
  ttlKey: K;
  uncachedKey: K;
}) {
  vi.useFakeTimers();
  const defaultDiscovery = {
    variableCacheTtlHours: 24,
    clampLimits: true,
    partialVariableLookup: true,
    shortTractFips: true,
    predicateLists: true,
  };
  try {
    const ctx = createMockContext();
    const cap = 512;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        requestedUrls.push(String(url));
        return Promise.resolve(options.fetchStub(url));
      }),
    );

    // Fill to the 512-entry cap, touch entry 0 so entry 1 is LRU, then insert a 513th entry.
    for (let i = 0; i < cap; i++) {
      await options.loadEntry(service, options.keyAt(i), ctx);
    }
    expect(requestedUrls).toHaveLength(cap);

    // Re-reading entry 0 refreshes its recency without fetching.
    await options.loadEntry(service, options.keyAt(0), ctx);
    expect(requestedUrls).toHaveLength(cap);

    // The 513th distinct key evicts entry 1 (LRU), keeping entry 0.
    await options.loadEntry(service, options.keyAt(cap), ctx);
    expect(requestedUrls).toHaveLength(cap + 1);

    await options.loadEntry(service, options.keyAt(0), ctx);
    expect(requestedUrls).toHaveLength(cap + 1);

    await options.loadEntry(service, options.keyAt(1), ctx);
    expect(requestedUrls).toHaveLength(cap + 2);

    // Dynamic TTL: a 1-hour discovery TTL expires after 1 hour; 0 hours skips caching.
    const ttlService = new CensusApiService();
    vi.mocked(getDiscoveryConfig).mockReturnValue({
      ...defaultDiscovery,
      variableCacheTtlHours: 1,
    });
    requestedUrls = [];
    await options.loadEntry(ttlService, options.ttlKey, ctx);
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    await options.loadEntry(ttlService, options.ttlKey, ctx);
    expect(requestedUrls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    await options.loadEntry(ttlService, options.ttlKey, ctx);
    expect(requestedUrls).toHaveLength(2);

    vi.mocked(getDiscoveryConfig).mockReturnValue({
      ...defaultDiscovery,
      variableCacheTtlHours: 0,
    });
    await options.loadEntry(ttlService, options.uncachedKey, ctx);
    await options.loadEntry(ttlService, options.uncachedKey, ctx);
    expect(requestedUrls).toHaveLength(4);
  } finally {
    vi.mocked(getDiscoveryConfig).mockReturnValue(defaultDiscovery);
    vi.useRealTimers();
  }
}

describe('CensusApiService.fetchGeographyLevels', () => {
  it('serves a repeat dataset+year from cache instead of refetching', async () => {
    queue(geographyJson);
    const ctx = createMockContext();

    const first = await service.fetchGeographyLevels('acs/acs5', 2023, ctx);
    const second = await service.fetchGeographyLevels('acs/acs5', 2023, ctx);

    expect(second).toBe(first);
    expect(requestedUrls).toHaveLength(1);
  });

  it('fetches separately per dataset+year', async () => {
    queue(geographyJson, geographyJson);
    const ctx = createMockContext();

    await service.fetchGeographyLevels('acs/acs5', 2023, ctx);
    await service.fetchGeographyLevels('acs/acs5', 2022, ctx);

    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[1]).toContain('/2022/acs/acs5/geography.json');
  });

  it('evicts the least recently used entry at the 512-entry cap and expires entries after the discovery TTL', async () => {
    await expectBoundedDiscoveryCache({
      fetchStub: () =>
        new Response(JSON.stringify(geographyJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      keyAt: (i) => 1000 + i,
      loadEntry: (target, year, ctx) => target.fetchGeographyLevels('acs/acs5', year, ctx),
      ttlKey: 2024,
      uncachedKey: 2023,
    });
  });
});

describe('CensusApiService.fetchPredicateValues', () => {
  it('separates national and county caches while deduplicating counties', async () => {
    queue(
      [
        ['EMPSZES_LABEL', 'EMPSZES', 'us'],
        ['All establishments', '001', '1'],
      ],
      [
        ['EMPSZES_LABEL', 'EMPSZES', 'state', 'county'],
        ['All establishments', '001', '06', '037'],
        ['5,000 employees or more', '273', '06', '037'],
        ['5,000 employees or more', '273', '53', '033'],
      ],
    );
    const national = await service.fetchPredicateValues(
      { dataset: 'cbp', year: 2023, code: 'EMPSZES', labelAttribute: 'EMPSZES_LABEL' },
      createMockContext(),
    );
    const county = await service.fetchPredicateValues(
      {
        dataset: 'cbp',
        year: 2023,
        code: 'EMPSZES',
        labelAttribute: 'EMPSZES_LABEL',
        geographyLevel: 'county',
      },
      createMockContext(),
    );
    const nationalAgain = await service.fetchPredicateValues(
      {
        dataset: 'cbp',
        year: 2023,
        code: 'EMPSZES',
        labelAttribute: 'EMPSZES_LABEL',
        geographyLevel: 'us',
      },
      createMockContext(),
    );
    expect(national.map((v) => v.code)).toEqual(['001']);
    expect(county.map((v) => v.code)).toEqual(['001', '273']);
    expect(nationalAgain.map((v) => v.code)).toEqual(['001']);
    expect(requestedUrls).toHaveLength(2);
    expect(new URL(requestedUrls[0]!).searchParams.get('for')).toBe('us:1');
    expect(new URL(requestedUrls[1]!).searchParams.get('for')).toBe('county:*');
  });

  it('evicts the least recently used entry at the 512-entry cap and expires entries after the discovery TTL', async () => {
    await expectBoundedDiscoveryCache({
      fetchStub: (url) => {
        const code = new URL(String(url)).searchParams.get('get') ?? 'DIM';
        return new Response(
          JSON.stringify([
            [code, 'us'],
            ['01', '1'],
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      keyAt: (i) => `DIM_${i}`,
      loadEntry: (target, code, ctx) =>
        target.fetchPredicateValues({ dataset: 'cbp', year: 2023, code }, ctx),
      ttlKey: 'EMPSZES',
      uncachedKey: 'LFO',
    });
  });

  const enumerate = (overrides: Record<string, unknown> = {}) =>
    service.fetchPredicateValues(
      {
        dataset: 'cbp',
        year: 2023,
        code: 'EMPSZES',
        labelAttribute: 'EMPSZES_LABEL',
        ...overrides,
      },
      createMockContext(),
    );

  it('reads the wildcard group-by response into labeled codes', async () => {
    queue([
      ['EMPSZES_LABEL', 'EMPSZES', 'us'],
      ['All establishments', '001', '1'],
      ['Establishments with less than 5 employees', '210', '1'],
    ]);

    await expect(enumerate()).resolves.toEqual([
      { code: '001', label: 'All establishments' },
      { code: '210', label: 'Establishments with less than 5 employees' },
    ]);
    expect(requestedUrls[0]).toContain('EMPSZES=*');
    expect(requestedUrls[0]).toContain('get=EMPSZES_LABEL');
  });

  /**
   * A dimension's own label column is answerable from the dataset's published value map, so a
   * label-only wildcard on dec/ddhca reports all 5,543 declared POPGROUP codes. Naming a measure
   * instead forces the read against the data file, which answers with the ones it publishes.
   */
  it('requests the measure in place of the label column when one is given', async () => {
    queue([
      ['T01001_001N', 'POPGROUP', 'us'],
      ['9653100', '1002', '1'],
    ]);

    await expect(
      enumerate({
        dataset: 'dec/ddhca',
        year: 2020,
        code: 'POPGROUP',
        labelAttribute: 'POPGROUP_LABEL',
        measure: 'T01001_001N',
      }),
    ).resolves.toEqual([{ code: '1002', label: '1002' }]);
    expect(requestedUrls[0]).toContain('get=T01001_001N');
    expect(requestedUrls[0]).not.toContain('POPGROUP_LABEL');
  });

  /**
   * The checked and unchecked answers to the same dimension are different lists, so sharing one
   * cache slot would serve whichever ran first to both callers.
   */
  it('caches the measure-backed enumeration separately from the label-backed one', async () => {
    queue(
      [
        ['POPGROUP_LABEL', 'POPGROUP', 'us'],
        ['Total population', '001', '1'],
        ['European alone', '1002', '1'],
      ],
      [
        ['T01001_001N', 'POPGROUP', 'us'],
        ['9653100', '1002', '1'],
      ],
    );

    const base = { dataset: 'dec/ddhca', year: 2020, code: 'POPGROUP' };
    const declared = await enumerate({ ...base, labelAttribute: 'POPGROUP_LABEL' });
    const published = await enumerate({ ...base, measure: 'T01001_001N' });

    expect(declared.map((v) => v.code)).toEqual(['001', '1002']);
    expect(published.map((v) => v.code)).toEqual(['1002']);
    expect(requestedUrls).toHaveLength(2);
  });

  /** A wildcarded dimension repeats each code once per combination of the others. */
  it('returns each code once even when the response repeats it', async () => {
    queue([
      ['YEAR', 'YEAR', 'us'],
      ['2020', '2020', '1'],
      ['2020', '2020', '1'],
      ['2021', '2021', '1'],
    ]);

    const values = await service.fetchPredicateValues(
      { dataset: 'pep/charv', year: 2023, code: 'YEAR' },
      createMockContext(),
    );

    expect(values).toEqual([
      { code: '2020', label: '2020' },
      { code: '2021', label: '2021' },
    ]);
  });

  it('scopes the enumeration by an industry when one is supplied', async () => {
    queue([
      ['TAXSTAT_LABEL', 'TAXSTAT', 'NAICS2022', 'us'],
      ['All establishments', '00', '62', '1'],
      ['Establishments subject to federal income tax', 'T', '62', '1'],
    ]);

    const values = await service.fetchPredicateValues(
      {
        dataset: 'ecnbasic',
        year: 2022,
        code: 'TAXSTAT',
        labelAttribute: 'TAXSTAT_LABEL',
        naicsScope: { code: 'NAICS2022', value: '62' },
      },
      createMockContext(),
    );

    expect(values).toHaveLength(2);
    expect(requestedUrls[0]).toContain('&NAICS2022=62');
  });

  it('reads a 204 as no codes rather than an unparseable response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );

    await expect(enumerate()).resolves.toEqual([]);
  });

  it('serves a repeat dimension from cache but refetches for a different industry scope', async () => {
    queue(
      [
        ['EMPSZES_LABEL', 'EMPSZES', 'us'],
        ['All establishments', '001', '1'],
      ],
      [
        ['EMPSZES_LABEL', 'EMPSZES', 'NAICS2017', 'us'],
        ['All establishments', '001', '62', '1'],
      ],
    );

    await enumerate();
    await enumerate();
    expect(requestedUrls).toHaveLength(1);

    await enumerate({ naicsScope: { code: 'NAICS2017', value: '62' } });
    expect(requestedUrls).toHaveLength(2);
  });
});

describe('CensusApiService — the API key', () => {
  /** The two methods that send the key, each with a request shape that otherwise succeeds. */
  const keyed = [
    [
      'queryData',
      () => query('state', { geographyFips: '53' }),
      [
        ['NAME', 'B19013_001E', 'state'],
        ['Washington', '94952', '53'],
      ],
    ],
    [
      'fetchPredicateValues',
      () =>
        service.fetchPredicateValues(
          { dataset: 'cbp', year: 2023, code: 'EMPSZES', labelAttribute: 'EMPSZES_LABEL' },
          createMockContext(),
        ),
      [
        ['EMPSZES_LABEL', 'EMPSZES', 'us'],
        ['All establishments', '001', '1'],
      ],
    ],
  ] as const;

  /** Where api.census.gov sends a request whose key it refuses: a same-origin 302 to this page. */
  const INVALID_KEY_URL = 'https://api.census.gov/data/invalid_key.html';

  /** The page api.census.gov redirects a request with a bad key to. */
  const invalidKeyPage = () =>
    new Response(
      '<!DOCTYPE html><html><body><p>Invalid Key</p><a href="key_signup.html">Request a key</a></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );

  /**
   * The rejection a call settles with, under fake timers so a retried failure runs its backoff
   * without waiting it out — a regression that retried would otherwise time the test out.
   */
  const rejectionOf = async (call: () => Promise<unknown>) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const settled = call().then(
        () => undefined,
        (err: { code: number; message: string; data?: Record<string, unknown> }) => err,
      );
      await vi.advanceTimersByTimeAsync(300_000);
      return await settled;
    } finally {
      vi.useRealTimers();
    }
  };

  /** Serve every request with `respond`, recording it. */
  const serveEvery = (respond: (url: string) => Response) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        requestedUrls.push(String(url));
        return Promise.resolve(respond(String(url)));
      }),
    );
  };

  afterEach(() => {
    vi.mocked(getServerConfig).mockReset();
  });

  it.each(keyed)(
    '%s fails missing_api_key before any request when no key is set',
    async (_m, call) => {
      vi.mocked(getServerConfig).mockReturnValue({
        variableCacheTtlHours: 24,
        clampLimits: true,
        shortTractFips: true,
        predicateLists: true,
        partialVariableLookup: true,
      });

      const error = await rejectionOf(call);

      expect(error?.code).toBe(JsonRpcErrorCode.Unauthorized);
      expect(error?.data?.reason).toBe('missing_api_key');
      expect(error?.message).toContain('CENSUS_API_KEY is not set');
      expect(requestedUrls).toEqual([]);
    },
  );

  it.each(keyed)('%s sends the configured key (characterization)', async (_m, call, body) => {
    queue(body);

    await call();

    expect(new URL(requestedUrls[0] ?? '').searchParams.get('key')).toBe('test-key');
  });

  /**
   * A rejected key is a configuration fault, not a transient one: retrying sends the same key to
   * the same refusal three more times and then reports an outage.
   */
  it.each(keyed)(
    '%s reports a rejected key as missing_api_key after one request',
    async (_m, call) => {
      serveEvery(invalidKeyPage);

      const error = await rejectionOf(call);

      expect(error?.code).toBe(JsonRpcErrorCode.Unauthorized);
      expect(error?.data?.reason).toBe('missing_api_key');
      expect(error?.data?.retryable).not.toBe(true);
      expect(requestedUrls).toHaveLength(1);
    },
  );

  /**
   * The refusal arrives as a 302, and `fetchWithTimeout` follows it itself rather than leaving
   * it to the runtime, so the invalid-key page is still the response the body is read from and
   * the call still ends on that one hop.
   */
  it.each(keyed)(
    '%s follows the redirect to the invalid-key page and reports missing_api_key',
    async (_m, call) => {
      serveEvery((url) =>
        url === INVALID_KEY_URL
          ? invalidKeyPage()
          : new Response(null, { status: 302, headers: { location: INVALID_KEY_URL } }),
      );

      const error = await rejectionOf(call);

      expect(error?.code).toBe(JsonRpcErrorCode.Unauthorized);
      expect(error?.data?.reason).toBe('missing_api_key');
      expect(requestedUrls).toHaveLength(2);
      expect(requestedUrls[1]).toBe(INVALID_KEY_URL);
    },
  );

  it.each(keyed)(
    '%s still retries any other HTML page as upstream_error (characterization)',
    async (_m, call) => {
      serveEvery(
        () =>
          new Response('<!DOCTYPE html><html><body>Maintenance</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      );

      const error = await rejectionOf(call);

      expect(error?.data?.reason).toBe('upstream_error');
      expect(requestedUrls).toHaveLength(4);
    },
  );
});

describe('CensusApiService — one deadline across the data request’s attempts (#78)', () => {
  /** api.census.gov accepting the connection and never answering: each request waits on its signal. */
  const hang = () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }),
    );
  };

  type Call = (ctx: ReturnType<typeof createMockContext>) => Promise<unknown>;
  const queryState: Call = (ctx) =>
    service.queryData(
      {
        variables: ['B19013_001E'],
        geographyLevel: 'state',
        geographyFips: '53',
        dataset: 'acs/acs5',
        year: 2023,
      },
      ctx,
    );
  const enumerate =
    (deadlineMs?: number): Call =>
    (ctx) =>
      service.fetchPredicateValues(
        {
          dataset: 'cbp',
          year: 2023,
          code: 'EMPSZES',
          labelAttribute: 'EMPSZES_LABEL',
          ...(deadlineMs !== undefined && { deadlineMs }),
        },
        ctx,
      );

  const interval = {
    dataset: 'dec/dhc',
    year: 2020,
    variables: ['P13H_002N'],
    annotationColumns: { P13H_002N: 'P13H_002NA' },
    geographyLevel: 'zip code tabulation area',
    geographyFips: '*',
  };

  /** A call's settlement, observable without awaiting it. */
  const track = (promise: Promise<unknown>) => {
    const state: { done: boolean; error?: unknown } = { done: false };
    const settled = promise.then(
      () => {
        state.done = true;
      },
      (error: unknown) => {
        state.done = true;
        state.error = error;
      },
    );
    return { state, settled };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    hang();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Two full 15 s attempts fit in 40 s with backoff, leaving 7 s for a third.
   * Widened decennial requests also cap time to headers at 15 s before allowing up to 30 s for the body.
   */
  const RETRY_HINT =
    'Retry the request; if it persists, the Census API is temporarily unavailable for this dataset and year.';
  /**
   * A data request whose response is too large to arrive within one attempt fails the same way on
   * every retry — every Los Angeles County block on dec/dhc 2020 with 49 variables is 28.7 MB that
   * takes 42 s to arrive — so its hint names the narrowing that gets it through, geography first.
   */
  const NARROW_HINT =
    'Retry the request once. If it fails the same way, request a narrower geography or fewer variables per call: a response too large to arrive within one attempt fails on every retry. Otherwise the Census API is temporarily unavailable for this dataset and year.';

  it.each([
    ['queryData', queryState, 'acs/acs5 (2023)', 40_000, 3, NARROW_HINT],
    [
      'decennial interval with an extra annotation column',
      (ctx) => service.queryData(interval, ctx),
      'dec/dhc (2020)',
      40_000,
      3,
      NARROW_HINT,
    ],
    [
      'decennial interval with its annotation already requested',
      (ctx) => service.queryData({ ...interval, variables: ['P13H_002N', 'P13H_002NA'] }, ctx),
      'dec/dhc (2020)',
      40_000,
      3,
      NARROW_HINT,
    ],
    ['fetchPredicateValues', enumerate(), 'cbp (2023)', 40_000, 3, RETRY_HINT],
    [
      'fetchPredicateValues with a caller-set deadline',
      enumerate(20_000),
      'cbp (2023)',
      20_000,
      2,
      RETRY_HINT,
    ],
  ] satisfies [string, Call, string, number, number, string][])(
    '%s settles a hung endpoint at its deadline as a retryable upstream_error',
    async (_m, call, scope, deadlineMs, attempts, hint) => {
      const { state, settled } = track(call(createMockContext()));

      await vi.advanceTimersByTimeAsync(deadlineMs - 1);
      expect(state.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await settled;

      expect(state.error).toBeInstanceOf(McpError);
      const error = state.error as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toBe(
        `The Census API did not finish answering for ${scope} within ${deadlineMs / 1000} s, across ${attempts} attempts.`,
      );
      expect(error.data).toMatchObject({
        reason: 'upstream_error',
        retryable: true,
        deadlineMs,
        retryAttempts: attempts,
        recovery: { hint },
      });
      expect(requestedUrls).toHaveLength(attempts);
      // Nothing is left running once the call has settled.
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  /** Abort-aware streaming response whose headers arrive after `headersMs`. */
  const streamingResponse = (
    signal: AbortSignal | null | undefined,
    headersMs: number,
    bodyMs: number | 'hang',
    payload: unknown,
    init: ResponseInit = { status: 200 },
  ) =>
    new Promise<Response>((resolve, reject) => {
      const onPreHeaderAbort = () => {
        clearTimeout(headerTimer);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onPreHeaderAbort, { once: true });
      const headerTimer = setTimeout(() => {
        signal?.removeEventListener('abort', onPreHeaderAbort);
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              const onBodyAbort = () => {
                clearTimeout(bodyTimer);
                controller.error(signal?.reason);
              };
              if (signal?.aborted) {
                controller.error(signal.reason);
                return;
              }
              signal?.addEventListener('abort', onBodyAbort, { once: true });
              const bodyTimer =
                bodyMs === 'hang'
                  ? undefined
                  : setTimeout(() => {
                      signal?.removeEventListener('abort', onBodyAbort);
                      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
                      controller.enqueue(new TextEncoder().encode(text));
                      controller.close();
                    }, bodyMs - headersMs);
            },
          },
          { highWaterMark: 0 },
        );
        resolve(new Response(body, init));
      }, headersMs);
    });

  const dpCounty = {
    dataset: 'dec/dp',
    year: 2020,
    variables: ['DP1_0073C'],
    annotationColumns: { DP1_0073C: 'DP1_0073CA' },
    geographyLevel: 'county',
    geographyFips: '033',
    parentFips: '53',
  };
  const dpKingCountyFixture = [
    ['NAME', 'DP1_0073C', 'DP1_0073CA', 'state', 'county'],
    ['King County, Washington', '36.9', null, '53', '033'],
  ];
  const dhcCounty = {
    dataset: 'dec/dhc',
    year: 2020,
    variables: ['P13_001N'],
    annotationColumns: { P13_001N: 'P13_001NA' },
    geographyLevel: 'county',
    geographyFips: '033',
    parentFips: '53',
  };
  const dhcKingCountyFixture = [
    ['NAME', 'P13_001N', 'P13_001NA', 'state', 'county'],
    ['King County, Washington', '36.9', null, '53', '033'],
  ];

  it('keeps a widened decennial body alive through 22 s once headers arrive and cancels it on request (#225)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        return streamingResponse(init?.signal, 6_000, 'hang', dhcKingCountyFixture);
      }),
    );
    const controller = new AbortController();
    const { state, settled } = track(
      service.queryData(interval, createMockContext({ signal: controller.signal })),
    );
    await vi.advanceTimersByTimeAsync(22_000);
    expect(state.done).toBe(false);
    expect(requestedUrls).toHaveLength(1);
    controller.abort();
    await settled;
    expect(state.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['1 stall on dec/dp', dpCounty, dpKingCountyFixture, 'DP1_0073C', 1, 16_000],
    ['2 stalls on dec/dhc', dhcCounty, dhcKingCountyFixture, 'P13_001N', 2, 33_000],
  ] as const)(
    'retries widened decennial pre-header hangs at 15 s (%s) (#225)',
    async (_label, params, fixture, code, stalls, answerAtMs) => {
      let attempt = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          requestedUrls.push(String(url));
          if (++attempt <= stalls) {
            return new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                once: true,
              });
            });
          }
          return Promise.resolve(Response.json(fixture));
        }),
      );

      const pending = service.queryData(params, createMockContext());
      const { state, settled } = track(pending);

      await vi.advanceTimersByTimeAsync(answerAtMs - 1);
      expect(state.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await settled;

      expect(state.error).toBeUndefined();
      const rows = await pending;
      expect(rows[0]?.variables[code]?.estimate).toBe(36.9);
      expect(requestedUrls).toHaveLength(stalls + 1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('allows a widened decennial response to finish up to 30 s once headers arrive before 15 s (#225)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        return streamingResponse(init?.signal, 14_000, 28_000, dpKingCountyFixture);
      }),
    );

    const pending = service.queryData(dpCounty, createMockContext());
    const { state, settled } = track(pending);

    await vi.advanceTimersByTimeAsync(27_999);
    expect(state.done).toBe(false);
    expect(requestedUrls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settled;

    expect(state.error).toBeUndefined();
    expect((await pending)[0]?.variables.DP1_0073C?.estimate).toBe(36.9);
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a widened decennial body stalled past 30 s and retries within the 40 s deadline (#225)', async () => {
    let attempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        if (++attempt === 1) {
          return streamingResponse(init?.signal, 2_000, 'hang', dhcKingCountyFixture);
        }
        return Promise.resolve(Response.json(dhcKingCountyFixture));
      }),
    );

    const pending = service.queryData(dhcCounty, createMockContext());
    const { state, settled } = track(pending);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(state.done).toBe(false);
    expect(requestedUrls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_001);
    await settled;

    expect(state.error).toBeUndefined();
    expect((await pending)[0]?.variables.P13_001N?.estimate).toBe(36.9);
    expect(requestedUrls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates caller cancellation before headers on a widened decennial request (#225)', async () => {
    const controller = new AbortController();
    const { state, settled } = track(
      service.queryData(dpCounty, createMockContext({ signal: controller.signal })),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await settled;

    expect(state.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves HTTP error classification before 15 s on a widened decennial request (#225)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        requestedUrls.push(String(url));
        return Promise.resolve(
          new Response("error: unknown variable 'DP1_0073C'", { status: 400 }),
        );
      }),
    );
    await expect(
      service.queryData({ ...dpCounty, siblingLookup: false }, createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'variable_not_found' } });
    expect(requestedUrls).toHaveLength(1);

    requestedUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        requestedUrls.push(String(url));
        return Promise.resolve(new Response('error: unsupported', { status: 400 }));
      }),
    );
    await expect(service.queryData(dpCounty, createMockContext())).rejects.toMatchObject({
      data: { reason: 'upstream_error', retryable: false },
    });
    expect(requestedUrls).toHaveLength(1);

    requestedUrls.length = 0;
    let attempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        requestedUrls.push(String(url));
        return Promise.resolve(
          ++attempt === 1
            ? new Response('server error', { status: 500 })
            : Response.json(dpKingCountyFixture),
        );
      }),
    );
    const pending = service.queryData(dpCounty, createMockContext());
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await pending)[0]?.variables.DP1_0073C?.estimate).toBe(36.9);
    expect(requestedUrls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [
      'non-widened decennial (explicit annotation)',
      { ...dhcCounty, variables: ['P13_001N', 'P13_001NA'] },
      dhcKingCountyFixture,
    ],
    [
      'non-widened decennial (group)',
      {
        ...dhcCounty,
        group: { id: 'P13', columns: ['P13_001N', 'P13_001NA'] },
      },
      dhcKingCountyFixture,
    ],
    [
      'non-decennial (acs/acs5)',
      {
        dataset: 'acs/acs5',
        year: 2023,
        variables: ['B19013_001E'],
        annotationColumns: { B19013_001E: 'B19013_001EA' },
        geographyLevel: 'state',
        geographyFips: '53',
      },
      [
        ['NAME', 'B19013_001E', 'B19013_001EA', 'state'],
        ['Washington', '94605', null, '53'],
      ],
    ],
  ] satisfies [string, Parameters<CensusApiService['queryData']>[0], (string | null)[][]][])(
    'keeps the 15 s body timeout on %s (#225)',
    async (_label, params, fixture) => {
      let attempt = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          requestedUrls.push(String(url));
          if (++attempt === 1) {
            return streamingResponse(init?.signal, 2_000, 'hang', fixture);
          }
          return Promise.resolve(Response.json(fixture));
        }),
      );

      const pending = service.queryData(params, createMockContext());
      const { state, settled } = track(pending);

      await vi.advanceTimersByTimeAsync(15_999);
      expect(state.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await settled;

      expect(state.error).toBeUndefined();
      expect(requestedUrls).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('caps a widened decennial request by a tighter remaining deadline (#225)', async () => {
    const { state, settled } = track(
      service.queryData({ ...dpCounty, deadlineMs: 12_000 }, createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(11_999);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await settled;

    expect(state.error).toBeInstanceOf(McpError);
    expect((state.error as McpError).data).toMatchObject({
      reason: 'upstream_error',
      deadlineMs: 12_000,
      retryAttempts: 1,
    });
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [
      'HTTP 400 with stalled error body',
      { status: 400 },
      { reason: 'upstream_error', status: 400, retryable: false },
    ],
    [
      'HTTP 429 Retry-After: 60 with stalled error body',
      { status: 429, headers: { 'retry-after': '60' } },
      { reason: 'upstream_error', status: 429, retryable: true, retryAfter: 60 },
    ],
    [
      'HTTP 501 with stalled error body',
      { status: 501 },
      { reason: 'upstream_error', status: 501, retryable: false },
    ],
  ] as const)(
    'preserves non-2xx classification without retrying when %s stalls past 15 s on a widened decennial request (#225)',
    async (_label, responseInit, expectedData) => {
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          requestedUrls.push(String(url));
          return streamingResponse(init?.signal, 2_000, 'hang', '', responseInit);
        }),
      );

      const { state, settled } = track(service.queryData(dpCounty, createMockContext()));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(state.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.done).toBe(true);
      await settled;

      expect(state.error).toBeInstanceOf(McpError);
      expect((state.error as McpError).data).toMatchObject(expectedData);
      expect(requestedUrls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('captures a slow non-2xx error body finishing after 15 s on a widened decennial request (#225)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        return streamingResponse(
          init?.signal,
          14_000,
          16_000,
          "error: unknown variable 'DP1_0073C'",
          { status: 400 },
        );
      }),
    );

    const { state, settled } = track(
      service.queryData({ ...dpCounty, siblingLookup: false }, createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(15_999);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.done).toBe(true);
    await settled;

    expect(state.error).toBeInstanceOf(McpError);
    expect((state.error as McpError).data).toMatchObject({ reason: 'variable_not_found' });
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates caller cancellation during a stalled non-2xx error body on a widened decennial request (#225)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        return streamingResponse(init?.signal, 2_000, 'hang', '', { status: 400 });
      }),
    );
    const controller = new AbortController();
    const { state, settled } = track(
      service.queryData(dpCounty, createMockContext({ signal: controller.signal })),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await settled;

    expect(state.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a redirect chain stalling before final headers at 15 s and retries on a widened decennial request (#225)', async () => {
    let attempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        const parsed = new URL(String(url));
        if (attempt === 0 && !parsed.searchParams.has('hop2')) {
          attempt = 1;
          parsed.searchParams.set('hop2', '1');
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: parsed.toString() } }),
          );
        }
        if (attempt === 1 && parsed.searchParams.has('hop2')) {
          attempt = 2;
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return Promise.resolve(Response.json(dpKingCountyFixture));
      }),
    );

    const pending = service.queryData(dpCounty, createMockContext());
    const { state, settled } = track(pending);
    await vi.advanceTimersByTimeAsync(15_999);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await settled;

    expect(state.error).toBeUndefined();
    expect((await pending)[0]?.variables.DP1_0073C?.estimate).toBe(36.9);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('redacts the API key and preserves transport code on widened decennial body read failures (#225)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        const href = String(url);
        requestedUrls.push(href);
        const bodyError = Object.assign(new TypeError(`Connection reset reading "${href}"`), {
          code: 'ECONNRESET',
        });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(bodyError);
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }),
    );

    const { state, settled } = track(service.queryData(dpCounty, createMockContext()));
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(state.error).toBeInstanceOf(McpError);
    expect((state.error as McpError).data).toMatchObject({
      reason: 'upstream_error',
      retryable: true,
      retryAttempts: 4,
    });
    const causes: Error[] = [];
    let current: unknown = state.error;
    while (current instanceof Error) {
      causes.push(current);
      current = current.cause;
    }
    expect(causes.some((err) => err.message.includes('test-key'))).toBe(false);
    expect(causes.some((err) => err.message.includes('key=REDACTED'))).toBe(true);
    expect(causes.some((err) => (err as { code?: unknown }).code === 'ECONNRESET')).toBe(true);
    expect(requestedUrls).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a caller cancelling mid-attempt gets the cancellation, not the deadline', async () => {
    const controller = new AbortController();
    const { state, settled } = track(queryState(createMockContext({ signal: controller.signal })));

    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await settled;

    expect(state.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((state.error as McpError).data?.reason).toBeUndefined();
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a caller cancelling during a backoff gets its own abort reason', async () => {
    const controller = new AbortController();
    const { state, settled } = track(queryState(createMockContext({ signal: controller.signal })));

    // The first attempt times out at 15 s; the backoff before the second is under way.
    await vi.advanceTimersByTimeAsync(15_100);
    expect(requestedUrls).toHaveLength(1);
    controller.abort();
    await settled;

    expect(state.error).toBe(controller.signal.reason);
    expect(requestedUrls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Census upstream budgets and transport errors (#79)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('preserves Context accessors, symbols, methods, and the caller signal', () => {
    const original = createMockContext();
    const symbol = Symbol('context-store');
    const store = {};
    Object.defineProperty(original, symbol, { value: store });
    const get = vi.fn(() => 'current');
    Object.defineProperty(original, 'accessor', { get });
    const scoped = censusCallContext(original);
    expect(get).not.toHaveBeenCalled();
    for (const key of Reflect.ownKeys(original)) {
      expect(Object.getOwnPropertyDescriptor(scoped, key)).toEqual(
        Object.getOwnPropertyDescriptor(original, key),
      );
    }
    expect(scoped.signal).toBe(original.signal);
    expect(scoped.enrich).toBe(original.enrich);
    expect(scoped.state).toBe(original.state);
    expect(Object.getOwnPropertyDescriptor(scoped, symbol)?.value).toBe(store);
  });

  const operations = [
    [
      'data',
      (ctx: ReturnType<typeof createMockContext>) =>
        service.queryData(
          {
            variables: ['B19013_001E'],
            dataset: 'acs/acs5',
            year: 2023,
            geographyLevel: 'state',
            geographyFips: '53',
          },
          ctx,
        ),
      'upstream_error',
    ],
    [
      'geography',
      (ctx: ReturnType<typeof createMockContext>) =>
        service.fetchGeographyLevels('acs/acs5', 2023, ctx),
      'upstream_error',
    ],
    [
      'variables',
      (ctx: ReturnType<typeof createMockContext>) =>
        new VariableCacheService().lookupVariables(['B19013_001E'], 'acs/acs5', 2023, ctx),
      'variables_unavailable',
    ],
    [
      'enumeration',
      (ctx: ReturnType<typeof createMockContext>) =>
        service.fetchPredicateValues({ dataset: 'cbp', year: 2023, code: 'EMPSZES' }, ctx),
      'upstream_error',
    ],
  ] as const;

  it.each(operations)(
    '%s normalizes exhausted header and streamed-body network failures',
    async (_name, call, reason) => {
      for (const afterHeaders of [false, true]) {
        let attempts = 0;
        vi.stubGlobal(
          'fetch',
          vi.fn(() => {
            attempts++;
            const error = new TypeError('connection reset; private upstream text');
            return afterHeaders
              ? Promise.resolve(
                  new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.error(error);
                      },
                    }),
                  ),
                )
              : Promise.reject(error);
          }),
        );
        const pending = call(censusCallContext(createMockContext())).catch(
          (error: unknown) => error,
        );
        await vi.runAllTimersAsync();
        const error = (await pending) as McpError;
        expect(error.data).toMatchObject({
          reason,
          retryable: true,
          retryAttempts: 4,
          recovery: { hint: expect.stringContaining('Retry the request') },
        });
        expect(error.message).not.toContain('private upstream text');
        expect(error.data).not.toHaveProperty('body');
        expect(error.data).not.toHaveProperty('responseBody');
        expect(attempts).toBe(4);
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  it.each(operations)(
    '%s bounds stalled bodies within the invocation budget',
    async (_name, call, reason) => {
      const signals: AbortSignal[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((_url: string | URL, init?: RequestInit) => {
          const signal = init?.signal as AbortSignal;
          signals.push(signal);
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  signal.addEventListener('abort', () => controller.error(signal.reason), {
                    once: true,
                  });
                },
              }),
            ),
          );
        }),
      );
      let settled = false;
      const pending = call(censusCallContext(createMockContext()))
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(settled).toBe(true);
      const error = (await pending) as McpError;
      expect(error.data).toMatchObject({ reason, retryable: true });
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  /**
   * The call's budget runs out inside the data request once earlier stages have spent part of it,
   * or before the request when they spent all of it. A query that requested a whole table is told
   * the two ways to ask for less of it (#88); any other data query keeps its wording.
   */
  const VARIABLES_HINT =
    'Retry the request once. If it persists, the Census API is temporarily unavailable; request a narrower geography, fewer variables or fewer years per call.';
  const GROUP_HINT =
    'Retry the request once. If it fails the same way, request a narrower geography, or list only the codes you need from the table in variables in place of group: a response too large to arrive within one attempt fails on every retry. Otherwise the Census API is temporarily unavailable for this dataset and year.';
  const table: CensusGroup = {
    id: 'B01001',
    columns: ['B01001_001E', 'B01001_001EA', 'B01001_001M', 'B01001_001MA', 'GEO_ID', 'NAME'],
  };

  it.each([
    ['codes, spent inside the data request (characterization)', undefined, 20_000, VARIABLES_HINT],
    ['a table, spent inside the data request', table, 20_000, GROUP_HINT],
    ['a table, spent before the data request', table, 50_000, GROUP_HINT],
  ] as const)(
    'a data query for %s names its own way to ask for less',
    async (_label, group, spentMs, hint) => {
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          requestedUrls.push(String(url));
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }),
      );
      const ctx = censusCallContext(createMockContext());
      // The geography and variable stages before the data request spent this much of the 50 s.
      vi.advanceTimersByTime(spentMs);

      const pending = service
        .queryData(
          {
            variables: ['B19013_001E'],
            ...(group && { group }),
            geographyLevel: 'county',
            geographyFips: '*',
            dataset: 'acs/acs5',
            year: 2024,
          },
          ctx,
        )
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(50_000 - spentMs);
      const error = (await pending) as McpError;

      expect(error.message).toBe(
        "The Census API did not finish answering for acs/acs5 (2024) within the call's 50 s upstream budget.",
      );
      expect(error.data).toMatchObject({
        reason: 'upstream_error',
        retryable: true,
        callDeadlineExceeded: true,
        recovery: { hint },
      });
      expect(requestedUrls.length > 0).toBe(spentMs < 50_000);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe('padFips', () => {
  /**
   * The Census API compares FIPS literally, so `state:5` finds nothing where `state:05` finds
   * Arkansas. Both parent inputs have a fixed width, which makes padding unambiguous.
   */
  it('zero-pads a short code to the width the Census stores', () => {
    expect(padFips('5', 2)).toBe('05');
    expect(padFips('51', 3)).toBe('051');
  });

  it('leaves a full-width code alone', () => {
    expect(padFips('05', 2)).toBe('05');
    expect(padFips('051', 3)).toBe('051');
  });

  it('reads a blank or absent value as omitted', () => {
    expect(padFips('', 2)).toBeUndefined();
    expect(padFips('   ', 2)).toBeUndefined();
    expect(padFips(undefined, 2)).toBeUndefined();
  });

  /**
   * `in=state:53 county:*` is the only hierarchy that reaches every block group in a state, so
   * `*` has to survive as itself — padded it becomes `00*`, which matches no county.
   */
  it('passes a wildcard scope through unpadded', () => {
    expect(padFips('*', 2)).toBe('*');
    expect(padFips('*', 3)).toBe('*');
  });
});

describe('CensusApiService accessor', () => {
  it('throws until initCensusApiService has run', async () => {
    vi.resetModules();
    const mod = await import('@/services/census-api/census-api-service.js');
    expect(() => mod.getCensusApiService()).toThrow(/not initialized/);
    mod.initCensusApiService();
    expect(mod.getCensusApiService()).toBeInstanceOf(mod.CensusApiService);
  });

  it('returns the initialized singleton', () => {
    initCensusApiService();
    expect(getCensusApiService()).toBeInstanceOf(CensusApiService);
  });
});

/**
 * The Census estimate and annotation values table
 * (census.gov/data/developers/data-sets/acs-1year/notes-on-acs-estimate-and-annotation-values.html)
 * is the source for every meaning below. Rows are real King County / Harris County / Alabama
 * responses captured from `acs/acs5` and `acs/acs1/subject` 2024.
 */
describe('CensusApiService.parseResponse — ACS sentinel values', () => {
  const acs = (
    header: string[],
    row: Array<string | null>,
    variables: string[],
    dataset = 'acs/acs5',
    level = 'tract',
  ) => {
    queue([header, row]);
    return service.queryData(
      {
        variables,
        geographyLevel: level,
        geographyFips: '*',
        parentFips: '53',
        dataset,
        year: 2024,
      },
      createMockContext(),
    );
  };

  /**
   * Subject and profile percent columns write the sentinels as floats. An exact string lookup
   * resolved `-666666666` and left `-666666666.0` in the same row suppressed with no reason.
   */
  it('resolves a decimal sentinel to the same reason as its integer form', async () => {
    const rows = await acs(
      [
        'NAME',
        'S1701_C03_001E',
        'S1701_C03_001M',
        'S1903_C03_001E',
        'S1903_C03_001M',
        'state',
        'county',
        'tract',
      ],
      [
        'Census Tract 9901; King County; Washington',
        '-666666666.0',
        '-222222222.0',
        '-666666666',
        '-222222222',
        '53',
        '033',
        '990100',
      ],
      ['S1701_C03_001E', 'S1701_C03_001M', 'S1903_C03_001E', 'S1903_C03_001M'],
      'acs/acs5/subject',
    );

    const v = rows[0]?.variables ?? {};
    expect(v.S1701_C03_001E?.suppressionReason).toBeDefined();
    expect(v.S1701_C03_001E?.suppressionReason).toBe(v.S1903_C03_001E?.suppressionReason);
    expect(v.S1701_C03_001M?.suppressionReason).toBe(v.S1903_C03_001M?.suppressionReason);
    expect(v.S1701_C03_001E?.suppressionReason).toMatch(/could not be computed|not computable/i);
    expect(v.S1701_C03_001M?.suppressionReason).toMatch(/margin of error/i);
  });

  it('words each sentinel the way the Census table defines it', async () => {
    const rows = await acs(
      ['NAME', 'A_001E', 'A_002E', 'A_003E', 'A_004M', 'A_005M', 'state', 'county'],
      [
        'Calhoun County, Alabama',
        '-666666666',
        '-999999999',
        '-888888888',
        '-222222222',
        '-333333333',
        '01',
        '015',
      ],
      ['A_001E', 'A_002E', 'A_003E', 'A_004M', 'A_005M'],
      'acs/acs1/subject',
      'county',
    );

    const v = rows[0]?.variables ?? {};
    expect(v.A_001E?.suppressionReason).toMatch(/too few sample observations/i);
    expect(v.A_002E?.suppressionReason).toMatch(/cannot be displayed/i);
    expect(v.A_003E?.suppressionReason).toMatch(/not applicable or not available/i);
    expect(v.A_004M?.suppressionReason).toMatch(/margin of error.*too few sample observations/i);
    expect(v.A_005M?.suppressionReason).toMatch(/open-ended/i);
    // None of the wrong meanings the lookup used to carry survive.
    const reasons = Object.values(v).map((x) => x.suppressionReason ?? '');
    for (const wrong of [/revised or superseded/i, /geography too small/i, /^Not applicable$/]) {
      expect(reasons.some((r) => wrong.test(r))).toBe(false);
    }
    for (const x of Object.values(v)) {
      expect(x.suppressed).toBe(true);
      expect(x.estimate).toBeNull();
    }
  });

  /**
   * `-555555555` means the estimate is controlled to an independent count and "the margin of
   * error may be treated as zero" — the 2009 vintage writes the same county MOE as a literal 0.
   */
  it('reads a controlled-estimate MOE as zero and pairs it with its estimate', async () => {
    const rows = await acs(
      ['NAME', 'B01003_001E', 'B01003_001M', 'B01003_001EA', 'B01003_001MA', 'state', 'county'],
      ['King County, Washington', '2287171', '-555555555', null, '*****', '53', '033'],
      ['B01003_001E', 'B01003_001M', 'B01003_001EA', 'B01003_001MA'],
      'acs/acs5',
      'county',
    );

    const v = rows[0]?.variables ?? {};
    expect(v.B01003_001M).toMatchObject({ estimate: 0, suppressed: false });
    expect(v.B01003_001M?.suppressionReason).toBeUndefined();
    expect(v.B01003_001E).toMatchObject({ estimate: 2287171, moe: 0, suppressed: false });
    // The annotation column is text and stays text.
    expect(v.B01003_001MA).toMatchObject({ estimate: null, value: '*****', suppressed: false });
  });

  /**
   * A median in an open-ended interval is published as a figure standing for the interval — usually
   * its boundary (`250001` for "250,000+", `9999` for "10,000-"). With no annotation column read, the
   * `-333333333` MOE says so (#142 adds the annotation). The figure is kept and the estimate flagged.
   */
  it('keeps a top-coded median and marks it open-ended when its MOE is -333333333', async () => {
    const rows = await acs(
      [
        'NAME',
        'B19013_001E',
        'B19013_001M',
        'B19013_001EA',
        'B19013_001MA',
        'state',
        'county',
        'tract',
      ],
      [
        'Census Tract 41.01; King County; Washington',
        '250001',
        '-333333333',
        '250,000+',
        '***',
        '53',
        '033',
        '004101',
      ],
      ['B19013_001E', 'B19013_001M', 'B19013_001EA', 'B19013_001MA'],
    );

    const v = rows[0]?.variables ?? {};
    expect(v.B19013_001E).toMatchObject({
      estimate: 250001,
      moe: null,
      openEnded: true,
      suppressed: false,
    });
    expect(v.B19013_001M?.suppressed).toBe(true);
    expect(v.B19013_001M?.suppressionReason).toMatch(/open-ended/i);
    expect(v.B19013_001EA).toMatchObject({ value: '250,000+', suppressed: false });
    expect(v.B19013_001EA?.suppressionReason).toBeUndefined();
  });

  it('marks a bottom-coded median open-ended the same way', async () => {
    const rows = await acs(
      ['NAME', 'B25077_001E', 'B25077_001M', 'state', 'county', 'tract'],
      ['Census Tract 4320.06; Harris County; Texas', '9999', '-333333333', '48', '201', '432006'],
      ['B25077_001E', 'B25077_001M'],
    );

    expect(rows[0]?.variables.B25077_001E).toMatchObject({ estimate: 9999, openEnded: true });
  });

  it('leaves an ordinary estimate and MOE pair unmarked', async () => {
    const rows = await acs(
      ['NAME', 'B19013_001E', 'B19013_001M', 'state', 'county', 'tract'],
      ['Census Tract 1.01; King County; Washington', '69577', '14341', '53', '033', '000101'],
      ['B19013_001E', 'B19013_001M'],
    );

    expect(rows[0]?.variables.B19013_001E).toEqual({
      estimate: 69577,
      moe: 14341,
      suppressed: false,
    });
  });

  /**
   * The table is the ACS one. Other families withhold through flag columns rather than negative
   * sentinels, so a value that low outside ACS is still withheld — but with no borrowed meaning,
   * and a `-555555555` there is not a controlled MOE.
   */
  it('keeps the ACS meanings, zero MOE, and open_ended off the other families', async () => {
    queue([
      ['NAME', 'POP', 'POPM', 'state'],
      ['Washington', '-666666666', '-555555555', '53'],
    ]);
    const rows = await service.queryData(
      {
        variables: ['POP', 'POPM'],
        geographyLevel: 'state',
        geographyFips: '53',
        dataset: 'pep/charv',
        year: 2023,
      },
      createMockContext(),
    );

    for (const code of ['POP', 'POPM']) {
      expect(rows[0]?.variables[code]).toMatchObject({ estimate: null, suppressed: true });
      expect(rows[0]?.variables[code]?.suppressionReason).toBeUndefined();
    }
  });

  /**
   * "(X)" in an estimate cell is the annotation symbol for -888888888, which the 2010 profiles write
   * in the same cells the 2008–2009 profiles fill with "(X)" (#154). A text column — an annotation
   * column, GEO_ID — still never resolves to a reason.
   */
  it('reads "(X)" in an estimate as not applicable, and never a text cell as a sentinel', async () => {
    const rows = await acs(
      ['NAME', 'DP02_0070E', 'B19013_001EA', 'GEO_ID', 'state', 'county'],
      ['King County, Washington', '(X)', '250,000+', '0500000US53033', '53', '033'],
      ['DP02_0070E', 'B19013_001EA', 'GEO_ID'],
      'acs/acs5/profile',
      'county',
    );

    const v = rows[0]?.variables ?? {};
    expect(v.DP02_0070E).toEqual({
      estimate: null,
      suppressed: true,
      suppressionReason: 'Not applicable or not available',
    });
    expect(v.B19013_001EA).toMatchObject({ value: '250,000+', suppressed: false });
    expect(v.GEO_ID).toMatchObject({ value: '0500000US53033', suppressed: false });
    for (const code of ['B19013_001EA', 'GEO_ID']) {
      expect(v[code]?.suppressionReason).toBeUndefined();
      expect(v[code]?.estimate).toBeNull();
    }
  });
});

/**
 * #142: an ACS median, quartile, or quintile in an open-ended interval, read from its annotation
 * column. The annotation table lives here once; the tools' tests prove the wiring.
 */
describe('CensusApiService.parseResponse — open-ended annotations (#142)', () => {
  const tractOf = (
    header: string[],
    cells: Array<string | null>,
    overrides: Partial<Parameters<CensusApiService['queryData']>[0]>,
  ) => {
    queue([
      [...header, 'state', 'county', 'tract'],
      [...cells, '53', '033', '005302'],
    ]);
    return query('tract', { parentFips: '53', countyFips: '033', ...overrides }).then(
      (rows) => rows[0]?.variables ?? {},
    );
  };

  it.each([
    ['a top interval with commas', '2,000,000+'],
    ['a comparison profile’s, without commas', '2000000+'],
    ['a decimal top interval', '50.0+'],
    ['a decimal bottom interval', '10.0-'],
    ['a bottom year', '1939-'],
    ['a top year', '2005+'],
  ])('flags %s ("%s") with no margin requested', async (_name, annotation) => {
    const v = await tractOf(['NAME', 'B25077_001E', 'B25077_001EA'], ['T', '2000001', annotation], {
      variables: ['B25077_001E'],
      annotationColumns: { B25077_001E: 'B25077_001EA' },
    });

    expect(v).toEqual({ B25077_001E: { estimate: 2000001, suppressed: false, openEnded: true } });
  });

  it.each([
    ['a dash, the not-computed mark', '-'],
    ['asterisks', '***'],
    ['five asterisks', '*****'],
    ['not applicable', '(X)'],
    ['an empty cell', ''],
    ['a null cell', null],
    ['a bare number', '2000000'],
    ['a sign before the number', '+2000000'],
    ['text around the interval', '2,000,000+ (top-coded)'],
  ])('leaves %s unflagged', async (_name, annotation) => {
    const v = await tractOf(['NAME', 'B25077_001E', 'B25077_001EA'], ['T', '412300', annotation], {
      variables: ['B25077_001E'],
      annotationColumns: { B25077_001E: 'B25077_001EA' },
    });

    expect(v.B25077_001E).toEqual({ estimate: 412300, suppressed: false });
  });

  /** acs/acs5 2009 and acs/acs1 2005 publish an open-ended estimate's margin as 0. */
  it('reads the 0 beside an open-ended estimate as no margin, on both cells', async () => {
    const v = await tractOf(
      ['NAME', 'B25077_001E', 'B25077_001M', 'B25077_001EA'],
      ['T', '1000001', '0', '1,000,000+'],
      {
        variables: ['B25077_001E', 'B25077_001M'],
        annotationColumns: { B25077_001E: 'B25077_001EA' },
        year: 2009,
      },
    );

    expect(v.B25077_001E).toEqual({
      estimate: 1000001,
      moe: null,
      suppressed: false,
      openEnded: true,
    });
    expect(v.B25077_001M).toMatchObject({ estimate: null, suppressed: true });
    // The same reading the -333333333 later vintages write gets.
    const sentinel = await tractOf(
      ['NAME', 'B25077_001E', 'B25077_001M'],
      ['T', '1000001', '-333333333'],
      {
        variables: ['B25077_001E', 'B25077_001M'],
      },
    );
    expect(v.B25077_001M).toEqual(sentinel.B25077_001M);
  });

  /**
   * A margin requested without its estimate is read against the estimate's annotation column,
   * keyed by the margin's code: acs/acs5 2009 and acs/acs1 2005–2009 publish an open-ended
   * estimate's margin as 0 (api.census.gov). The "***" acs/acs5 and acs/acs1 2010 write, like
   * -333333333, reads the same with no annotation read (#154).
   */
  it.each([
    ['0', '0'],
    ['"***"', '***'],
    ['-333333333', '-333333333'],
  ])(
    'reads a margin published as %s, alone, as not computable beside an open-ended estimate',
    async (_name, cell) => {
      const v = await tractOf(['NAME', 'B25077_001M', 'B25077_001EA'], ['T', cell, '1,000,000+'], {
        variables: ['B25077_001M'],
        annotationColumns: { B25077_001M: 'B25077_001EA' },
        year: 2009,
      });

      expect(Object.keys(v)).toEqual(['B25077_001M']);
      expect(v.B25077_001M).toMatchObject({ estimate: null, suppressed: true });
      expect(v.B25077_001M?.suppressionReason).toMatch(
        /^Margin of error not computable: .*open-ended/,
      );
      expect(v.B25077_001M).not.toHaveProperty('openEnded');
    },
  );

  it.each([
    ['an ordinary margin', '30120', null, { estimate: 30120, suppressed: false }],
    ['a 0 beside an exact estimate', '0', '', { estimate: 0, suppressed: false }],
    ['a number beside a not-computed mark', '3', '-', { estimate: 3, suppressed: false }],
  ])('keeps %s alone', async (_name, cell, annotation, expected) => {
    const v = await tractOf(['NAME', 'B25077_001M', 'B25077_001EA'], ['T', cell, annotation], {
      variables: ['B25077_001M'],
      annotationColumns: { B25077_001M: 'B25077_001EA' },
      year: 2009,
    });

    expect(v.B25077_001M).toEqual(expected);
  });

  /**
   * acs/acs5 2009 publishes the margin of an estimate it could not compute as 0, where 2012 and
   * 2024 write -222222222 (api.census.gov, King County tracts): B25035_001E for tract 032212 is
   * -666666666, annotated "-", beside a margin of 0 annotated "**". That 0 is no margin either.
   */
  it.each([
    ['alone, beside an estimate annotated "-"', ['B25035_001M'], { B25035_001M: 'B25035_001EA' }],
    ['beside its withheld estimate', ['B25035_001E', 'B25035_001M'], {}],
  ])('reads a 0 margin %s as not computable', async (_name, variables, annotationColumns) => {
    for (const margin of ['0', '-222222222']) {
      const v = await tractOf(
        ['NAME', 'B25035_001E', 'B25035_001M', 'B25035_001EA'],
        ['T', '-666666666', margin, '-'],
        { variables, annotationColumns, year: 2009 },
      );

      expect(v.B25035_001M).toEqual({
        estimate: null,
        suppressed: true,
        suppressionReason: 'Margin of error not computable: too few sample observations',
      });
      if (variables.includes('B25035_001E')) {
        expect(v.B25035_001E).toMatchObject({ estimate: null, moe: null, suppressed: true });
      }
    }
  });

  it('keeps a margin sentinel of its own beside a withheld estimate', async () => {
    const v = await tractOf(
      ['NAME', 'B25035_001E', 'B25035_001M'],
      ['T', '-888888888', '-888888888'],
      { variables: ['B25035_001E', 'B25035_001M'] },
    );

    expect(v.B25035_001M).toEqual({
      estimate: null,
      suppressed: true,
      suppressionReason: 'Not applicable or not available',
    });
  });

  it('keeps an ordinary margin, and the controlled 0, beside an unannotated estimate', async () => {
    const v = await tractOf(
      ['NAME', 'B25077_001E', 'B25077_001M', 'B01003_001E', 'B01003_001M', 'B25077_001EA'],
      ['T', '412300', '30120', '5112', '0', null],
      {
        variables: ['B25077_001E', 'B25077_001M', 'B01003_001E', 'B01003_001M'],
        annotationColumns: { B25077_001E: 'B25077_001EA' },
        year: 2009,
      },
    );

    expect(v.B25077_001E).toEqual({ estimate: 412300, moe: 30120, suppressed: false });
    expect(v.B01003_001E).toEqual({ estimate: 5112, moe: 0, suppressed: false });
    expect(v.B01003_001M).toEqual({ estimate: 0, suppressed: false });
  });

  it('nulls the margin of a share part it reads but does not return', async () => {
    const v = await tractOf(
      ['NAME', 'B25077_001E', 'B19013_001E', 'B25077_001M', 'B19013_001M', 'B25077_001EA'],
      ['T', '1000001', '90000', '0', '7000', '1,000,000+'],
      {
        variables: ['B25077_001E', 'B19013_001E'],
        shareColumns: ['B19013_001E', 'B25077_001M', 'B19013_001M'],
        annotationColumns: { B25077_001E: 'B25077_001EA' },
        year: 2009,
      },
    );

    expect(Object.keys(v)).toEqual(['B25077_001E', 'B19013_001E']);
    expect(v.B25077_001E).toMatchObject({ moe: null, openEnded: true });
    expect(v.B19013_001E).toEqual({ estimate: 90000, moe: 7000, suppressed: false });
  });

  it('never flags a withheld estimate, whatever its annotation', async () => {
    const v = await tractOf(
      ['NAME', 'B25077_001E', 'B25077_001EA'],
      ['T', '-666666666', '2,000,000+'],
      {
        variables: ['B25077_001E'],
        annotationColumns: { B25077_001E: 'B25077_001EA' },
      },
    );

    expect(v.B25077_001E).toMatchObject({ estimate: null, suppressed: true });
    expect(v.B25077_001E?.openEnded).toBeUndefined();
  });

  it('still flags from a -333333333 margin when no annotation column was read', async () => {
    const v = await tractOf(['NAME', 'B19013_001E', 'B19013_001M'], ['T', '250001', '-333333333'], {
      variables: ['B19013_001E', 'B19013_001M'],
    });

    expect(v.B19013_001E).toEqual({
      estimate: 250001,
      moe: null,
      suppressed: false,
      openEnded: true,
    });
  });

  it('keeps an annotation column the caller named as its own text variable', async () => {
    const v = await tractOf(['NAME', 'B19013_001E', 'B19013_001EA'], ['T', '250001', '250,000+'], {
      variables: ['B19013_001E', 'B19013_001EA'],
      annotationColumns: { B19013_001E: 'B19013_001EA' },
    });

    expect(getColumns()).toEqual(['NAME', 'B19013_001E', 'B19013_001EA']);
    expect(v.B19013_001E).toMatchObject({ openEnded: true });
    expect(v.B19013_001EA).toEqual({ estimate: null, suppressed: false, value: '250,000+' });
  });

  /** A code past the first row of a group response, read from the table's own annotation column. */
  it('reads a table’s annotation columns from the group response, past its first line', async () => {
    const b19080: CensusGroup = {
      id: 'B19080',
      columns: ['B19080_001E', 'B19080_001EA', 'B19080_005E', 'B19080_005EA', 'GEO_ID', 'NAME'],
    };
    queue([
      ['NAME', ...b19080.columns, 'state', 'county', 'tract'],
      [
        'T',
        '52000',
        null,
        '250001',
        '250,000+',
        '1400000US53033004101',
        'T',
        '53',
        '033',
        '004101',
      ],
    ]);
    const [row] = await query('tract', {
      variables: [],
      group: b19080,
      parentFips: '53',
      countyFips: '033',
      geographyFips: '004101',
      annotationColumns: { B19080_001E: 'B19080_001EA', B19080_005E: 'B19080_005EA' },
    });

    expect(getColumns()).toEqual(['NAME', 'group(B19080)']);
    expect(row?.geographyGeoid).toBe('53033004101');
    expect(row?.variables).toEqual({
      B19080_001E: { estimate: 52000, suppressed: false },
      B19080_005E: { estimate: 250001, suppressed: false, openEnded: true },
    });
  });

  it.each([
    ['dec/dhc', 2020, 'P13H_002N', '06475', 'Big Bend CDP', '115.1', '115+', 115.1],
    ['dec/sf1', 2000, 'P013E003', '23616', 'Farmersville city', '0.5', '1.0-', 0.5],
    ['dec/sf3', 2000, 'PCT074H006', '00212', 'Acton CDP', '2499', '2,500-', 2499],
  ] as const)(
    'flags %s intervals without pairing a margin',
    async (dataset, year, code, place, name, raw, mark, estimate) => {
      queue([
        ['NAME', code, `${code}A`, 'state', 'place'],
        [name, raw, mark, '06', place],
      ]);
      const [row] = await service.queryData(
        {
          variables: [code],
          annotationColumns: { [code]: `${code}A` },
          geographyLevel: 'place',
          geographyFips: place,
          parentFips: '06',
          dataset,
          year,
        },
        createMockContext(),
      );
      expect(row?.variables).toEqual({ [code]: { estimate, suppressed: false, openEnded: true } });
    },
  );

  it('ignores an interval-shaped annotation outside ACS and the decennial censuses', async () => {
    queue([
      ['NAME', 'POP', 'POPA', 'state'],
      ['Washington', '85', '85.0+', '53'],
    ]);
    const [row] = await service.queryData(
      {
        variables: ['POP'],
        annotationColumns: { POP: 'POPA' },
        geographyLevel: 'state',
        geographyFips: '53',
        dataset: 'pep/charv',
        year: 2023,
      },
      createMockContext(),
    );

    expect(row?.variables).toEqual({ POP: { estimate: 85, suppressed: false } });
  });
});

/**
 * #154: acs/acs1 and acs/acs5 2010 write the sentinels of their year columns (`B25035`, `B25037`,
 * `B25039`) as the symbols of the Census estimate and annotation values table, and an open-ended
 * estimate as the interval itself ("1939-", "2005+"); acs/acs1/profile 2008–2009 and
 * acs/acs5/profile 2009 write "(X)" (api.census.gov). Each reads as the vintages around it write the
 * same cell. The symbol table lives here once; the tools' tests prove the wiring.
 */
describe('CensusApiService.parseResponse — ACS 2008–2010 symbol cells (#154)', () => {
  type Cells = Record<string, string | null>;

  /** One tract row holding `cells` (every one requested unless `variables` says otherwise). */
  const tractOf = (
    cells: Cells,
    overrides: Partial<Parameters<CensusApiService['queryData']>[0]> = {},
  ) => {
    queue([
      ['NAME', ...Object.keys(cells), 'state', 'county', 'tract'],
      ['T', ...Object.values(cells), '25', '025', '000100'],
    ]);
    return query('tract', {
      variables: Object.keys(cells),
      parentFips: '25',
      countyFips: '025',
      year: 2010,
      ...overrides,
    }).then((rows) => rows[0]?.variables ?? {});
  };

  const OPEN_ENDED_MARGIN = /^Margin of error not computable: .*open-ended/;
  const NOT_COMPUTABLE_MARGIN = 'Margin of error not computable: too few sample observations';

  it.each([
    ['-', '-666666666', true],
    ['N', '-999999999', true],
    ['(X)', '-888888888', true],
    ['**', '-222222222', true],
    ['***', '-333333333', true],
    ['*****', '-555555555', false],
  ])('reads "%s" in an estimate or margin cell as %s', async (symbol, sentinel, suppressed) => {
    // Unpaired codes, so each cell reads on its own: an estimate, a margin, a percent and its margin.
    const codes = ['B25035_001E', 'B25037_001M', 'DP04_0036PE', 'DP04_0047PM'];
    const read = (cell: string) => tractOf(Object.fromEntries(codes.map((code) => [code, cell])));

    const fromSymbol = await read(symbol);

    expect(fromSymbol).toEqual(await read(sentinel));
    for (const code of codes) {
      expect(fromSymbol[code]).not.toHaveProperty('value');
      expect(fromSymbol[code]?.suppressed).toBe(suppressed);
    }
  });

  it.each([
    ['a bottom year', '1939-', 1939],
    ['a top year', '2005+', 2005],
    ['a top interval with commas', '2,000,000+', 2000000],
    ['a decimal bottom interval', '10.0-', 10],
  ])('reads %s ("%s") as open-ended at the number it names, alone', async (_name, cell, n) => {
    expect(await tractOf({ B25035_001E: cell })).toEqual({
      B25035_001E: { estimate: n, suppressed: false, openEnded: true },
    });
  });

  /**
   * acs/acs5 2010 writes Boston's "1939-" beside "***"; acs/acs1 2010 writes Montgomery County,
   * AL's B25039_001E "2005+" beside a margin of 1 and an empty annotation.
   */
  it.each([
    ['"***", its annotation not read', '1939-', 1939, '***', undefined],
    ['"***", its annotation read', '1939-', 1939, '***', '1939-'],
    ['a number, its annotation empty', '2005+', 2005, '1', null],
    ['a number, its annotation not read', '2005+', 2005, '1', undefined],
    ['0', '1939-', 1939, '0', undefined],
  ])(
    'reads an interval beside a margin of %s as open-ended, with no margin',
    async (_name, estimate, named, margin, annotation) => {
      const v = await tractOf(
        {
          B25039_001E: estimate,
          B25039_001M: margin,
          ...(annotation !== undefined && { B25039_001EA: annotation }),
        },
        {
          variables: ['B25039_001E', 'B25039_001M'],
          ...(annotation !== undefined && { annotationColumns: { B25039_001E: 'B25039_001EA' } }),
        },
      );

      expect(Object.keys(v)).toEqual(['B25039_001E', 'B25039_001M']);
      expect(v.B25039_001E).toEqual({
        estimate: named,
        moe: null,
        suppressed: false,
        openEnded: true,
      });
      expect(v.B25039_001M).toEqual({
        estimate: null,
        suppressed: true,
        suppressionReason: expect.stringMatching(OPEN_ENDED_MARGIN),
      });
    },
  );

  it('reads "-" beside "**" as a withheld estimate with no margin', async () => {
    const v = await tractOf({ B25035_001E: '-', B25035_001M: '**' });

    expect(v.B25035_001E).toEqual({
      estimate: null,
      moe: null,
      suppressed: true,
      suppressionReason: expect.stringMatching(/^Estimate not computable: too few sample/),
    });
    expect(v.B25035_001M).toEqual({
      estimate: null,
      suppressed: true,
      suppressionReason: NOT_COMPUTABLE_MARGIN,
    });
  });

  /**
   * acs/acs1/profile 2008–2009 and acs/acs5/profile 2009 publish 0 beside every "(X)", where the
   * vintages after them publish -888888888 beside -888888888 (api.census.gov: acs/acs5/profile 2015,
   * every county).
   */
  it('reads the 0 margin beside "(X)" as not applicable, as the later profiles publish it', async () => {
    const profile = { variables: ['DP02_0067PE', 'DP02_0067PM'], dataset: 'acs/acs5/profile' };

    const from2009 = await tractOf(
      { DP02_0067PE: '(X)', DP02_0067PM: '0' },
      { ...profile, year: 2009 },
    );

    expect(from2009).toEqual(
      await tractOf(
        { DP02_0067PE: '-888888888', DP02_0067PM: '-888888888' },
        { ...profile, year: 2015 },
      ),
    );
    expect(from2009.DP02_0067PM?.suppressionReason).toBe('Not applicable or not available');
  });

  it.each([
    ['"**"', '**', NOT_COMPUTABLE_MARGIN],
    ['"***"', '***', expect.stringMatching(OPEN_ENDED_MARGIN)],
  ])('reads a margin of %s alone, with no annotation read', async (_name, cell, reason) => {
    expect(await tractOf({ B25035_001M: cell })).toEqual({
      B25035_001M: { estimate: null, suppressed: true, suppressionReason: reason },
    });
  });

  it('flags a numeric estimate from a "***" margin, as from -333333333', async () => {
    const v = await tractOf({ B25035_001E: '1952', B25035_001M: '***' });

    expect(v.B25035_001E).toEqual({
      estimate: 1952,
      moe: null,
      suppressed: false,
      openEnded: true,
    });
  });

  it('keeps every other text cell as text, never as a sentinel or an interval', async () => {
    const cells = {
      // Annotation columns requested by name, and the identifier.
      B25035_001EA: '1939-',
      B25035_001MA: '***',
      B25039_001EA: '2005+',
      GEO_ID: '1400000US25025000100',
      // Code columns, whose suffix is no estimate's or margin's.
      STATE: '(X)',
      COUNTY: '-',
      // Text the Census table does not define, and an interval in a margin cell.
      B25037_001E: '****',
      B25037_002E: '(NA)',
      B25037_003E: '2005 +',
      B25039_002E: '+',
      B25039_003M: '1939-',
    };

    const v = await tractOf(cells, { codeColumns: ['STATE', 'COUNTY'] });

    expect(v).toEqual(
      Object.fromEntries(
        Object.entries(cells).map(([code, value]) => [
          code,
          { estimate: null, suppressed: false, value },
        ]),
      ),
    );
  });

  it.each([
    ['dec/pl', 2010, 'P001001'],
    ['pep/charv', 2023, 'POP'],
    ['cbp', 2022, 'EMP'],
  ])('reads no symbol or interval on %s', async (dataset, year, code) => {
    const cells = ['-', 'N', '(X)', '**', '***', '*****', '1939-', '2005+'];
    queue([['NAME', code, 'state'], ...cells.map((cell) => ['Washington', cell, '53'])]);

    const rows = await service.queryData(
      { variables: [code], geographyLevel: 'state', geographyFips: '*', dataset, year },
      createMockContext(),
    );

    expect(rows.map((row) => row.variables[code])).toEqual(
      cells.map((value) => ({ estimate: null, suppressed: false, value })),
    );
  });
});

/**
 * The annotation columns a data query reads (`openEndedColumnsFor`): each median's own, and for a
 * margin of error requested without its estimate, the estimate's, keyed by the margin's code.
 * Which estimates qualify is `annotationColumnsFor`'s rule and tabled at its own seam.
 */
describe('openEndedColumnsFor', () => {
  /** acs/acs5 entries as the variable cache records them, the margin synthesized. */
  const metadata = new Map<string, CensusVariable>([
    [
      'B25077_001E',
      {
        code: 'B25077_001E',
        label: 'Estimate!!Median value (dollars)',
        concept: 'Median Value (Dollars)',
        group: 'B25077',
        predicateType: 'int',
        annotationAttribute: 'B25077_001EA',
        moeCode: 'B25077_001M',
      },
    ],
    [
      'B25077_001M',
      {
        code: 'B25077_001M',
        label: 'Margin of Error!!Median value (dollars)',
        group: 'B25077',
        predicateType: 'int',
        estimateCode: 'B25077_001E',
      },
    ],
    [
      'B01003_001E',
      {
        code: 'B01003_001E',
        label: 'Estimate!!Total',
        concept: 'Total Population',
        group: 'B01003',
        predicateType: 'int',
        annotationAttribute: 'B01003_001EA',
        moeCode: 'B01003_001M',
      },
    ],
    [
      'B01003_001M',
      {
        code: 'B01003_001M',
        label: 'Margin of Error!!Total',
        group: 'B01003',
        predicateType: 'int',
        estimateCode: 'B01003_001E',
      },
    ],
  ]);
  const acs5 = { dataset: 'acs/acs5', year: 2024 };

  it('keys a margin listed without its estimate to the estimate’s annotation column', () => {
    expect(openEndedColumnsFor(['B25077_001M'], metadata, acs5)).toEqual({
      B25077_001M: 'B25077_001EA',
    });
  });

  it('reads an estimate’s own column, and adds nothing for a margin listed beside it', () => {
    expect(openEndedColumnsFor(['B25077_001E', 'B25077_001M'], metadata, acs5)).toEqual({
      B25077_001E: 'B25077_001EA',
    });
    expect(openEndedColumnsFor(['B25077_001M', 'B25077_001E'], metadata, acs5)).toEqual({
      B25077_001E: 'B25077_001EA',
    });
  });

  it('adds nothing for the margin of a count, nor for a margin the metadata does not list', () => {
    expect(openEndedColumnsFor(['B01003_001M', 'B19013_001M'], metadata, acs5)).toEqual({});
  });

  it('keeps the order the codes are listed in', () => {
    expect(
      Object.keys(openEndedColumnsFor(['B25077_001M', 'B01003_001E'], metadata, acs5)),
    ).toEqual(['B25077_001M']);
    const twoMedians = new Map([
      ...metadata,
      [
        'B19013_001E',
        {
          code: 'B19013_001E',
          label: 'Estimate!!Median household income in the past 12 months',
          concept: 'Median Household Income in the Past 12 Months',
          group: 'B19013',
          predicateType: 'int',
          annotationAttribute: 'B19013_001EA',
        },
      ],
    ]);
    expect(
      Object.keys(openEndedColumnsFor(['B19013_001E', 'B25077_001M'], twoMedians, acs5)),
    ).toEqual(['B19013_001E', 'B25077_001M']);
    expect(
      Object.keys(openEndedColumnsFor(['B25077_001M', 'B19013_001E'], twoMedians, acs5)),
    ).toEqual(['B25077_001M', 'B19013_001E']);
  });

  /**
   * acs/acs1 and acs/acs5 2010 write an open-ended estimate of the year columns as its interval in
   * the estimate cell, and leave the annotation beside 4–7% of those intervals empty, each beside a
   * margin published as a number (api.census.gov, every county and place on acs/acs1 2010, every
   * county and the Massachusetts tracts on acs/acs5 2010). The estimate cell names every one (#154).
   */
  describe('a 2010 year column', () => {
    const yearColumns = new Map<string, CensusVariable>([
      ...metadata,
      [
        'B25039_001E',
        {
          code: 'B25039_001E',
          label: 'Estimate!!Median year householder moved into unit!!Total',
          group: 'B25039',
          predicateType: 'string',
          annotationAttribute: 'B25039_001EA',
          moeCode: 'B25039_001M',
        },
      ],
      [
        'B25039_001M',
        {
          code: 'B25039_001M',
          label: 'Margin of Error!!Median year householder moved into unit!!Total',
          group: 'B25039',
          predicateType: 'string',
          estimateCode: 'B25039_001E',
        },
      ],
    ]);

    it.each(['acs/acs1', 'acs/acs5'])(
      'keys a margin listed alone to its estimate’s own column on %s 2010',
      (dataset) => {
        expect(openEndedColumnsFor(['B25039_001M'], yearColumns, { dataset, year: 2010 })).toEqual({
          B25039_001M: 'B25039_001E',
        });
      },
    );

    it.each([
      ['acs/acs1', 2009],
      ['acs/acs1', 2011],
      ['acs/acs5', 2009],
      ['acs/acs5', 2011],
      ['acs/acs5', 2024],
      ['acs/acs1/profile', 2010],
    ])('keeps the annotation column on %s %i', (dataset, year) => {
      expect(openEndedColumnsFor(['B25039_001M'], yearColumns, { dataset, year })).toEqual({
        B25039_001M: 'B25039_001EA',
      });
    });

    it('keeps the annotation column for a numeric median, and adds none beside the estimate', () => {
      const vintage = { dataset: 'acs/acs1', year: 2010 };
      expect(openEndedColumnsFor(['B25077_001M'], yearColumns, vintage)).toEqual({
        B25077_001M: 'B25077_001EA',
      });
      expect(openEndedColumnsFor(['B25039_001M', 'B25039_001E'], yearColumns, vintage)).toEqual({
        B25039_001E: 'B25039_001EA',
      });
    });

    /** The parse side: the estimate cell names the interval its margin stands beside. */
    it.each([
      ['an interval beside 1', '2005+', '1', 'open-ended'],
      ['a year beside 3', '1985', '3', 3],
      ['"-" beside "**"', '-', '**', 'not computable'],
    ])('reads a lone margin from the estimate cell: %s', async (_name, e, m, reads) => {
      queue([
        ['NAME', 'B25039_001M', 'B25039_001E', 'state', 'county'],
        ['Montgomery County, Alabama', m, e, '01', '101'],
      ]);
      const [row] = await query('county', {
        dataset: 'acs/acs1',
        year: 2010,
        variables: ['B25039_001M'],
        parentFips: '01',
        geographyFips: '101',
        annotationColumns: { B25039_001M: 'B25039_001E' },
      });

      expect(getColumns()).toEqual(['NAME', 'B25039_001M', 'B25039_001E']);
      expect(Object.keys(row?.variables ?? {})).toEqual(['B25039_001M']);
      const margin = row?.variables.B25039_001M;
      if (typeof reads === 'number') {
        expect(margin).toEqual({ estimate: reads, suppressed: false });
      } else {
        expect(margin).toMatchObject({ estimate: null, suppressed: true });
        expect(margin?.suppressionReason).toMatch(
          reads === 'open-ended'
            ? /^Margin of error not computable: .*open-ended/
            : /^Margin of error not computable: too few sample observations$/,
        );
      }
    });
  });
});

describe('CensusApiService.queryData — unknown variable rejection', () => {
  const rejectWith = (body: string, status = 400) =>
    new Response(body, { status, headers: { 'content-type': 'text/plain' } });

  // A variable_not_found asks the variable cache which sibling dataset publishes the code.
  beforeEach(() => initVariableCacheService());

  it('reports an unknown variable the caller sent as variable_not_found, without retrying', async () => {
    queue(rejectWith("error: unknown variable 'B19013_001X'"));

    const error = await query('county', {
      variables: ['B19013_001X'],
      geographyFips: '033',
      parentFips: '53',
    }).then(
      () => undefined,
      (err: { code: number; data: Record<string, unknown>; message: string }) => err,
    );

    expect(error?.code).toBe(-32001);
    expect(error?.data).toMatchObject({
      reason: 'variable_not_found',
      missingCodes: ['B19013_001X'],
      dataset: 'acs/acs5',
      year: 2023,
    });
    expect(error?.message).toContain('B19013_001X');
    expect(error?.data).toMatchObject({
      recovery: { hint: expect.stringContaining('census_search_variables') },
    });
    expect(error?.data.retryable).not.toBe(true);
    // One data request; the acs/acs1 sibling probe after it is unstaged, so it fails quietly.
    expect(requestedUrls.filter((url) => !url.includes('/variables/'))).toHaveLength(1);
  });

  /** The live 2024 acs/acs5/subject record for S1701_C03_001E. */
  const S1701_RECORD = {
    name: 'S1701_C03_001E',
    label:
      'Estimate!!Percent below poverty level!!Population for whom poverty status is determined',
    concept: 'Poverty Status in the Past 12 Months',
    predicateType: 'float',
    group: 'S1701',
    limit: 0,
    attributes: 'S1701_C03_001EA,S1701_C03_001M,S1701_C03_001MA',
  };

  const unknownS1701 = () =>
    query('state', { variables: ['S1701_C03_001E'], geographyFips: '53', year: 2024 }).then(
      () => undefined,
      (err: { code: number; data: Record<string, unknown>; message: string }) => err,
    );

  it('names the sibling dataset that publishes the code, probed once after the data request', async () => {
    queue(rejectWith("error: unknown variable 'S1701_C03_001E'"), S1701_RECORD);

    const error = await unknownS1701();

    expect(error?.code).toBe(-32001);
    expect(error?.message).toBe('Variable code not found in acs/acs5 (2024): S1701_C03_001E.');
    expect(error?.data).toMatchObject({
      reason: 'variable_not_found',
      missingCodes: ['S1701_C03_001E'],
      status: 400,
      upstreamMessage: "error: unknown variable 'S1701_C03_001E'",
      recovery: {
        hint: 'S1701_C03_001E is in acs/acs5/subject — query that dataset instead. The Census API names only the first unknown code in a request, so check the others before retrying.',
      },
    });
    expect(requestedUrls.map((url) => new URL(url).pathname)).toEqual([
      '/data/2024/acs/acs5',
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json',
    ]);
  });

  it('keeps the search hint when the probe fails, spending one request on it', async () => {
    queue(rejectWith("error: unknown variable 'S1701_C03_001E'"), rejectWith('unavailable', 503));

    const error = await unknownS1701();

    expect(error?.data).toMatchObject({
      reason: 'variable_not_found',
      recovery: {
        hint: 'Call census_search_variables to find valid codes for this dataset and year, or census_get_variable to confirm one. The Census API names only the first unknown code in a request, so check the others before retrying.',
      },
    });
    // The probe runs outside the retry loop: a 503 is one request, not a retried one.
    expect(requestedUrls).toHaveLength(2);
  });

  it('cancels the call when the caller leaves during the probe, rather than answering without it', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        requestedUrls.push(String(url));
        if (requestedUrls.length === 1) {
          return Promise.resolve(rejectWith("error: unknown variable 'S1701_C03_001E'"));
        }
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
        );
      }),
    );

    const pending = service
      .queryData(
        {
          variables: ['S1701_C03_001E'],
          geographyLevel: 'state',
          geographyFips: '53',
          dataset: 'acs/acs5',
          year: 2024,
        },
        createMockContext({ signal: controller.signal }),
      )
      .then(
        () => undefined,
        (err: { code: number; data?: Record<string, unknown> }) => err,
      );
    await vi.waitFor(() => expect(requestedUrls).toHaveLength(2));
    controller.abort();

    const error = await pending;
    expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error?.data?.reason).not.toBe('variable_not_found');
  });

  it.each([
    ["error: unknown predicate variable: 'FOO'"],
    ['error: unknown/unsupported geography hierarchy'],
    ["error: 'get' is limited to 50 variables"],
  ])('keeps a different 400 (%s) on upstream_error', async (body) => {
    queue(rejectWith(body));

    await expect(query('county', { geographyFips: '033', parentFips: '53' })).rejects.toMatchObject(
      {
        data: { reason: 'upstream_error', status: 400, upstreamMessage: body },
      },
    );
  });

  /**
   * NAME, label, record, and flag columns are the server's own additions. Naming one of them as
   * the caller's missing code would send the caller hunting for a code they never passed.
   */
  it('does not blame the caller for an unknown column the server added', async () => {
    queue(rejectWith("error: unknown variable 'NAME'"));

    await expect(query('county', { geographyFips: '033', parentFips: '53' })).rejects.toMatchObject(
      {
        data: { reason: 'upstream_error' },
      },
    );
  });

  it('still retries a 5xx and reports it as upstream_error when it persists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      queue(
        rejectWith('upstream unavailable', 503),
        rejectWith('upstream unavailable', 503),
        rejectWith('upstream unavailable', 503),
        rejectWith('upstream unavailable', 503),
      );
      const pending = query('county', { geographyFips: '033', parentFips: '53' }).then(
        () => undefined,
        (err: { code: number; data: Record<string, unknown> }) => err,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      const error = await pending;

      expect(error?.code).toBe(-32000);
      expect(error?.data).toMatchObject({ reason: 'upstream_error', status: 503 });
      expect(requestedUrls.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The business datasets withhold a cell by writing `0` in the measure and a symbol in its `_F`
 * column. Rows are the live `ecnbasic` 2022 `NAICS2022=622` (hospitals) response for Washington
 * counties: Chelan's receipts are withheld (`D`), Pierce's employment is withheld with a range
 * (`j` = 10,000 to 24,999 employees).
 */
describe('CensusApiService.parseResponse — business-dataset flag columns', () => {
  const ecnbasic = async (rows: Array<Array<string | null>>) => {
    queue([
      ['NAME', 'ESTAB', 'RCPTOT', 'EMP', 'RCPTOT_F', 'EMP_F', 'NAICS2022', 'state', 'county'],
      ...rows,
    ]);
    return service.queryData(
      {
        variables: ['ESTAB', 'RCPTOT', 'EMP'],
        geographyLevel: 'county',
        geographyFips: '*',
        parentFips: '53',
        predicates: { NAICS2022: '622' },
        flagColumns: { RCPTOT: 'RCPTOT_F', EMP: 'EMP_F' },
        dataset: 'ecnbasic',
        year: 2022,
      },
      createMockContext(),
    );
  };

  it('reports a withheld cell as suppressed with the flag meaning, never as a zero', async () => {
    const rows = await ecnbasic([
      ['Chelan County, Washington', '4', '0', '2955', 'D', null, '622', '53', '007'],
      ['Pierce County, Washington', '11', '0', '0', 'D', 'j', '622', '53', '053'],
      ['King County, Washington', '25', '14293515', '54853', null, null, '622', '53', '033'],
    ]);

    const [chelan, pierce, king] = rows;
    expect(chelan?.variables.RCPTOT).toMatchObject({
      estimate: null,
      suppressed: true,
      flag: { code: 'D' },
    });
    expect(chelan?.variables.RCPTOT?.suppressionReason).toMatch(/withheld to avoid disclosing/i);
    // Unflagged cells beside it keep their numbers.
    expect(chelan?.variables.EMP).toMatchObject({ estimate: 2955, suppressed: false });
    expect(chelan?.variables.EMP?.flag).toBeUndefined();
    expect(chelan?.variables.ESTAB?.estimate).toBe(4);

    expect(pierce?.variables.EMP).toMatchObject({
      estimate: null,
      suppressed: true,
      flag: { code: 'j' },
    });
    expect(pierce?.variables.EMP?.suppressionReason).toContain('10,000 to 24,999 employees');

    expect(king?.variables.RCPTOT).toMatchObject({ estimate: 14293515, suppressed: false });
    expect(king?.variables.RCPTOT?.flag).toBeUndefined();

    // The flag columns are neither geography columns nor variables of their own.
    expect(rows.map((r) => r.geographyGeoid)).toEqual(['53007', '53053', '53033']);
    expect(chelan?.variables).not.toHaveProperty('RCPTOT_F');
    expect(getColumns()).toEqual(['NAME', 'ESTAB', 'RCPTOT', 'EMP', 'RCPTOT_F', 'EMP_F']);
  });

  /** `s` (relative standard error above 40%) annotates a published figure — ecnbasic 2012 WA ESTAB 53. */
  it('keeps a published figure whose flag is a quality note and carries the note', async () => {
    const rows = await ecnbasic([
      ['Somewhere, Washington', '53', '1200', '40', 's', null, '622', '53', '999'],
    ]);

    expect(rows[0]?.variables.RCPTOT).toMatchObject({
      estimate: 1200,
      suppressed: false,
      flag: { code: 's' },
    });
    expect(rows[0]?.variables.RCPTOT?.flag?.meaning).toMatch(/relative standard error/i);
  });

  it('treats a symbol with no published meaning as withheld rather than trusting the zero', async () => {
    const rows = await ecnbasic([
      ['Somewhere, Washington', '3', '0', '12', '~', null, '622', '53', '999'],
    ]);

    expect(rows[0]?.variables.RCPTOT).toMatchObject({
      estimate: null,
      suppressed: true,
      flag: { code: '~' },
    });
    expect(rows[0]?.variables.RCPTOT?.suppressionReason).toContain('"~"');
  });

  /**
   * The range columns publish their answer in the flag and hold `0` in the measure: `ecnbasic`
   * `RCPTOT_IMP` ("Range indicating percent … imputed") carries a digit band, and `cbp` `EMP_N`
   * ("Noise range for number of employees") a noise letter. Values are from the live `ecnbasic`
   * 2022 King County (NAICS2022=62) and `cbp` 2023 King County responses.
   */
  it('reads the zero beside a range flag as a range, not as the number 0', async () => {
    queue([
      ['NAME', 'RCPTOT', 'RCPTOT_IMP', 'EMP_N', 'RCPTOT_IMP_F', 'EMP_N_F', 'state', 'county'],
      ['King County, Washington', '31688958', '0', '0', '2', 'G', '53', '033'],
    ]);
    const rows = await service.queryData(
      {
        variables: ['RCPTOT', 'RCPTOT_IMP', 'EMP_N'],
        geographyLevel: 'county',
        geographyFips: '033',
        parentFips: '53',
        flagColumns: { RCPTOT_IMP: 'RCPTOT_IMP_F', EMP_N: 'EMP_N_F' },
        dataset: 'ecnbasic',
        year: 2022,
      },
      createMockContext(),
    );

    const v = rows[0]?.variables ?? {};
    expect(v.RCPTOT_IMP).toMatchObject({ estimate: null, suppressed: true, flag: { code: '2' } });
    expect(v.RCPTOT_IMP?.suppressionReason).toMatch(/range.*20% to less than 30%/i);
    expect(v.EMP_N).toMatchObject({ estimate: null, suppressed: true, flag: { code: 'G' } });
    expect(v.EMP_N?.suppressionReason).toMatch(/range.*less than 2%/i);
    expect(v.RCPTOT).toMatchObject({ estimate: 31688958, suppressed: false });
  });

  it('keeps a nonzero figure a range flag rides beside, and carries the flag', async () => {
    const rows = await ecnbasic([
      ['Somewhere, Washington', '53', '1200', '40', 'H', null, '622', '53', '999'],
    ]);

    expect(rows[0]?.variables.RCPTOT).toMatchObject({
      estimate: 1200,
      suppressed: false,
      flag: { code: 'H' },
    });
  });
});

/**
 * A predicate value of `*` turns the dimension into a group-by. The API echoes the dimension's
 * code on every row; its own `_LABEL`/`_DESC` column adds the label without changing which rows
 * come back (1,552 rows for King County `NAICS2017=*` either way).
 */
describe('CensusApiService.queryData — known defaults', () => {
  it('attributes every pep/charv row to the applied estimate year without requesting YEAR', async () => {
    queue([
      ['NAME', 'POP', 'MONTH', 'MONTH_DESC', 'state'],
      ['Washington', '7705267', '4', 'April', '53'],
      ['Washington', '7724566', '7', 'July', '53'],
    ]);

    const rows = await query('state', {
      dataset: 'pep/charv',
      variables: ['POP'],
      recordColumns: { MONTH: 'MONTH_DESC' },
    });

    expect(rows.map((r) => r.appliedFilters)).toEqual([{ YEAR: '2020' }, { YEAR: '2020' }]);
    expect(getColumns()).not.toContain('YEAR');
    expect(new URL(requestedUrls[0]!).searchParams.has('YEAR')).toBe(false);
  });

  it('does not annotate a default when selecting or filtering YEAR (characterization)', async () => {
    queue(
      [
        ['NAME', 'POP', 'YEAR', 'state'],
        ['Washington', '7724566', '2020', '53'],
        ['Washington', '7812880', '2023', '53'],
      ],
      [
        ['NAME', 'POP', 'YEAR', 'state'],
        ['Washington', '7812880', '2023', '53'],
      ],
    );
    const enumeration = await query('state', { dataset: 'pep/charv', variables: ['POP', 'YEAR'] });
    const explicit = await query('state', {
      dataset: 'pep/charv',
      variables: ['POP'],
      predicates: { YEAR: '2023' },
    });
    expect(enumeration.map((r) => r.variables.YEAR?.estimate)).toEqual([2020, 2023]);
    expect([...enumeration, ...explicit].map((r) => r.appliedFilters)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('CensusApiService.queryData — wildcarded dimensions', () => {
  it('sends repeated keys once per requested value and labels echoed combinations', async () => {
    queue([
      ['NAME', 'ESTAB', 'NAICS2017_LABEL', 'NAICS2017', 'EMPSZES', 'LFO', 'state', 'county'],
      ['King County', '577', 'Software publishers', '5112', '001', '001', '53', '033'],
      ['King County', '299', 'Software publishers', '5112', '210', '001', '53', '033'],
      ['King County', '277', 'Data processing', '518210', '001', '001', '53', '033'],
    ]);
    const rows = await query('county', {
      dataset: 'cbp',
      variables: ['ESTAB'],
      geographyFips: '033',
      parentFips: '53',
      predicates: { NAICS2017: ['5112', '518210'], EMPSZES: ['001', '210'], LFO: '001' },
      wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }, { code: 'EMPSZES' }],
    });
    const sent = new URL(requestedUrls[0]!).searchParams;
    expect(sent.getAll('NAICS2017')).toEqual(['5112', '518210']);
    expect(sent.getAll('EMPSZES')).toEqual(['001', '210']);
    expect(sent.getAll('LFO')).toEqual(['001']);
    expect(getColumns()).toEqual(['NAME', 'ESTAB', 'NAICS2017_LABEL']);
    expect(rows.map((row) => row.geographyGeoid)).toEqual(['53033', '53033', '53033']);
    expect(rows[2]?.record).toEqual({
      NAICS2017: { code: '518210', label: 'Data processing' },
      EMPSZES: { code: '001', label: '001' },
    });
  });

  it('labels each per-category row with the code and label of its category', async () => {
    queue([
      ['NAME', 'ESTAB', 'NAICS2017_LABEL', 'NAICS2017', 'LFO', 'EMPSZES', 'state', 'county'],
      [
        'King County, Washington',
        '93517',
        'Total for all sectors',
        '00',
        '001',
        '001',
        '53',
        '033',
      ],
      [
        'King County, Washington',
        '177',
        'Agriculture, forestry, fishing and hunting',
        '11',
        '001',
        '001',
        '53',
        '033',
      ],
      [
        'King County, Washington',
        '12',
        'Support activities for crop production',
        '1151',
        '001',
        '001',
        '53',
        '033',
      ],
    ]);

    const rows = await service.queryData(
      {
        variables: ['ESTAB'],
        geographyLevel: 'county',
        geographyFips: '033',
        parentFips: '53',
        predicates: { NAICS2017: '*', LFO: '001', EMPSZES: '001' },
        wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
        dataset: 'cbp',
        year: 2023,
      },
      createMockContext(),
    );

    expect(rows.map((r) => r.record)).toEqual([
      { NAICS2017: { code: '00', label: 'Total for all sectors' } },
      { NAICS2017: { code: '11', label: 'Agriculture, forestry, fishing and hunting' } },
      { NAICS2017: { code: '1151', label: 'Support activities for crop production' } },
    ]);
    expect(rows.map((r) => r.geographyGeoid)).toEqual(['53033', '53033', '53033']);
    expect(rows[1]?.variables).toEqual({
      ESTAB: { estimate: 177, suppressed: false },
    });
    // Only the label column is requested; the code arrives as the predicate echo.
    expect(getColumns()).toEqual(['NAME', 'ESTAB', 'NAICS2017_LABEL']);
  });

  it('falls back to the code for a dimension that publishes no label column', async () => {
    queue([
      ['NAME', 'POP', 'MONTH', 'MONTH_DESC', 'YEAR', 'state'],
      ['Washington', '7724566', '7', 'July', '2020', '53'],
      ['Washington', '7812880', '7', 'July', '2023', '53'],
    ]);

    const rows = await service.queryData(
      {
        variables: ['POP'],
        geographyLevel: 'state',
        geographyFips: '53',
        predicates: { MONTH: '7', YEAR: '*' },
        recordColumns: { MONTH: 'MONTH_DESC' },
        wildcardColumns: [{ code: 'YEAR' }],
        dataset: 'pep/charv',
        year: 2023,
      },
      createMockContext(),
    );

    expect(rows.map((r) => r.record)).toEqual([
      { MONTH: { code: '7', label: 'July' }, YEAR: { code: '2020', label: '2020' } },
      { MONTH: { code: '7', label: 'July' }, YEAR: { code: '2023', label: '2023' } },
    ]);
    expect(rows.map((r) => r.geographyGeoid)).toEqual(['53', '53']);
    expect(getColumns()).toEqual(['NAME', 'POP', 'MONTH', 'MONTH_DESC']);
  });
});

describe('normalizePredicates', () => {
  it('uppercases keys, trims values, and drops a blank value as omitted', () => {
    expect(normalizePredicates({ naics2017: ' 5112 ', LFO: '', EMPSZES: '   ', sex: '1' })).toEqual(
      { predicates: { NAICS2017: '5112', SEX: '1' }, wildcards: [] },
    );
  });

  it('names the dimensions a "*" value wildcards', () => {
    expect(normalizePredicates({ NAICS2017: '*', year: ' * ', LFO: '001' })).toEqual({
      predicates: { NAICS2017: '*', YEAR: '*', LFO: '001' },
      wildcards: ['NAICS2017', 'YEAR'],
    });
  });

  it('reads an absent map as no predicates', () => {
    expect(normalizePredicates(undefined)).toEqual({ predicates: {}, wildcards: [] });
  });
});

/**
 * The Census API rejects a `get=` list longer than 50 columns (NAME + 49 codes succeeds, NAME + 50
 * fails), and every column this server adds counts toward it.
 */
describe('planQueryColumns', () => {
  const codes = (n: number) =>
    Array.from({ length: n }, (_, i) => `B01001_${String(i + 1).padStart(3, '0')}E`);

  it('fits NAME plus 49 codes and refuses the 50th', () => {
    expect(planQueryColumns({ variables: codes(49) })).toMatchObject({ status: 'ok' });
    expect(planQueryColumns({ variables: codes(50) })).toEqual({
      status: 'over_limit',
      columnCount: 51,
      maxVariables: 49,
      addedColumns: ['NAME'],
    });
  });

  it('counts the default-label and record columns the service adds', () => {
    const columns = {
      defaultLabelColumns: { POPGROUP: 'POPGROUP_LABEL' },
      recordColumns: { MONTH: 'MONTH_DESC' },
    };

    expect(planQueryColumns({ variables: codes(46), ...columns })).toMatchObject({ status: 'ok' });
    expect(planQueryColumns({ variables: codes(47), ...columns })).toEqual({
      status: 'over_limit',
      columnCount: 51,
      maxVariables: 46,
      addedColumns: ['NAME', 'POPGROUP_LABEL', 'MONTH', 'MONTH_DESC'],
    });
  });

  /**
   * Wildcard label and flag columns are the server's own extras. Adding them must never turn a
   * request that fit into one that fails, so they take what is left and the rest is reported.
   */
  it('fits optional label and flag columns into what is left, and reports the rest', () => {
    const plan = planQueryColumns({
      variables: ['ESTAB', 'EMP', 'PAYANN', ...codes(44)],
      defaultLabelColumns: { LFO: 'LFO_LABEL' },
      wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
      flagColumns: { ESTAB: 'ESTAB_F', EMP: 'EMP_F', PAYANN: 'PAYANN_F' },
    });

    // NAME + 47 codes + LFO_LABEL = 49, so one optional column fits. NAME, LFO_LABEL, and the
    // label column leave 47 for codes.
    expect(plan).toEqual({
      status: 'ok',
      wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
      flagColumns: {},
      unlabelledWildcards: [],
      uncheckedFlags: ['ESTAB', 'EMP', 'PAYANN'],
      codeRoom: 47,
    });
  });

  it('keeps every optional column when there is room', () => {
    expect(
      planQueryColumns({
        variables: ['ESTAB', 'EMP'],
        wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }, { code: 'YEAR' }],
        flagColumns: { ESTAB: 'ESTAB_F', EMP: 'EMP_F' },
      }),
    ).toEqual({
      status: 'ok',
      wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }, { code: 'YEAR' }],
      flagColumns: { ESTAB: 'ESTAB_F', EMP: 'EMP_F' },
      unlabelledWildcards: [],
      uncheckedFlags: [],
      codeRoom: 48,
    });
  });

  /**
   * The columns a call like this one has for codes (`codeRoom`): the limit less NAME, the label,
   * record, and share columns, and the wildcard label columns — whichever codes it carries. The
   * notices that name unchecked or unlabelled codes count from it.
   */
  it.each([
    ['NAME alone', {}, 49],
    [
      'the default-label and record columns',
      {
        defaultLabelColumns: { POPGROUP: 'POPGROUP_LABEL' },
        recordColumns: { MONTH: 'MONTH_DESC' },
      },
      46,
    ],
    [
      'a share’s columns, wherever the caller lists them',
      { shareColumns: ['B01001_002E', 'B01001_001M', 'B01001_002M'] },
      46,
    ],
    [
      'each wildcard label column, but not a dimension without one',
      {
        wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }, { code: 'YEAR' }],
      },
      48,
    ],
    [
      'no table requested whole, nor its annotation columns',
      {
        group: { id: 'B25077', columns: ['B25077_001E', 'B25077_001EA', 'GEO_ID', 'NAME'] },
        annotationColumns: { B25077_001E: 'B25077_001EA' },
      },
      49,
    ],
  ])('counts the room for codes beside %s', (_name, columns, room) => {
    for (const variables of [codes(2), [...codes(40), 'B01001_002E']]) {
      expect(planQueryColumns({ variables, ...columns })).toMatchObject({
        status: 'ok',
        codeRoom: room,
      });
    }
  });

  it('builds the same get= list queryData sends', () => {
    expect(
      getColumnsFor({
        variables: ['ESTAB'],
        defaultLabelColumns: { LFO: 'LFO_LABEL' },
        recordColumns: { MONTH: 'MONTH_DESC' },
        wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }, { code: 'YEAR' }],
        flagColumns: { ESTAB: 'ESTAB_F' },
      }),
    ).toEqual(['NAME', 'ESTAB', 'LFO_LABEL', 'MONTH', 'MONTH_DESC', 'NAICS2017_LABEL', 'ESTAB_F']);
  });

  /**
   * A caller can name a column the server would add anyway — `MONTH_DESC` on pep/charv, a flag
   * column, a dimension's label column. The Census API needs it once, so it is sent and counted
   * once, and the per-call maximum is not lowered by a column that costs nothing extra.
   */
  it('sends and counts a column the caller also requests once', () => {
    const columns = {
      variables: ['POP', 'MONTH_DESC', 'EMP_F', 'NAICS2017_LABEL', 'POP'],
      recordColumns: { MONTH: 'MONTH_DESC' },
      wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
      flagColumns: { EMP: 'EMP_F' },
    };

    expect(getColumnsFor(columns)).toEqual([
      'NAME',
      'POP',
      'MONTH_DESC',
      'EMP_F',
      'NAICS2017_LABEL',
      'MONTH',
    ]);
  });

  /**
   * #148: a share's denominator and its parts' margin or flag columns are required, so they decide
   * whether the query runs at all, and they count as added columns whether or not the caller names
   * them — so the maximum holds whichever codes the caller drops to fit.
   */
  describe('share columns (#148)', () => {
    const share = ['B28002_001E', 'B28002_013M', 'B28002_001M'];

    it('sends them after the caller codes, each once, the denominator beside its own listing', () => {
      expect(
        getColumnsFor({
          variables: ['B28002_013E', 'B28002_013M', 'B28002_001E'],
          shareColumns: share,
        }),
      ).toEqual(['NAME', 'B28002_013E', 'B28002_013M', 'B28002_001E', 'B28002_001M']);
    });

    it('counts them against the limit ahead of any optional column', () => {
      // NAME + 46 codes + 3 share columns = 50: full, so no flag column fits.
      expect(
        planQueryColumns({
          variables: codes(46),
          shareColumns: share,
          flagColumns: { B01001_001E: 'B01001_001E_F' },
        }),
      ).toEqual({
        status: 'ok',
        wildcardColumns: [],
        flagColumns: {},
        unlabelledWildcards: [],
        uncheckedFlags: ['B01001_001E'],
        codeRoom: 46,
      });
      expect(planQueryColumns({ variables: codes(47), shareColumns: share })).toEqual({
        status: 'over_limit',
        columnCount: 51,
        maxVariables: 46,
        addedColumns: ['NAME', ...share],
        shareColumns: share,
      });
    });

    it('charges a share column the caller also lists once, and still counts it as added', () => {
      // The caller names all three: 47 of their 50 codes are their own, one more than fits.
      const plan = planQueryColumns({ variables: [...codes(47), ...share], shareColumns: share });
      expect(plan).toMatchObject({ status: 'over_limit', columnCount: 51, maxVariables: 46 });
      // 46 of their own beside the three fits, wherever the three are listed.
      expect(
        planQueryColumns({ variables: [...codes(46), ...share], shareColumns: share }),
      ).toMatchObject({ status: 'ok' });
    });

    it('keeps a share flag column as required, so the flag loop never drops it', () => {
      const plan = planQueryColumns({
        variables: [...codes(45), 'EMP', 'ESTAB'],
        shareColumns: ['ESTAB', 'EMP_F', 'ESTAB_F'],
        flagColumns: { EMP: 'EMP_F', ESTAB: 'ESTAB_F', B01001_001E: 'B01001_001E_F' },
      });
      // NAME + 47 codes + 2 share flags = 50.
      expect(plan).toMatchObject({
        status: 'ok',
        flagColumns: { EMP: 'EMP_F', ESTAB: 'ESTAB_F' },
        uncheckedFlags: ['B01001_001E'],
      });
    });

    it('leaves a plan without a share as it was', () => {
      expect(planQueryColumns({ variables: codes(50), shareColumns: [] })).toEqual({
        status: 'over_limit',
        columnCount: 51,
        maxVariables: 49,
        addedColumns: ['NAME'],
      });
    });
  });

  it('does not charge a record, label, or flag column the caller already requested', () => {
    // NAME + MONTH + MONTH_DESC leaves 47 codes; naming MONTH_DESC among them costs nothing.
    expect(
      planQueryColumns({
        variables: [...codes(47), 'MONTH_DESC'],
        recordColumns: { MONTH: 'MONTH_DESC' },
      }),
    ).toMatchObject({ status: 'ok' });

    // NAME + 49 codes is full; the flag and label columns the caller named are already in it.
    expect(
      planQueryColumns({
        variables: [...codes(47), 'EMP_F', 'NAICS2017_LABEL'],
        wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
        flagColumns: { EMP: 'EMP_F' },
      }),
    ).toEqual({
      status: 'ok',
      wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
      flagColumns: { EMP: 'EMP_F' },
      unlabelledWildcards: [],
      uncheckedFlags: [],
      codeRoom: 48,
    });
  });

  /**
   * #142: annotation columns are an optional family, fitted last — after wildcard labels and flags,
   * and after a share's required columns — at the 50-column limit, with and without a table.
   */
  describe('annotation columns (#142)', () => {
    const annotated = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => {
          const code = `B25077_${String(i + 1).padStart(3, '0')}E`;
          return [code, `${code}A`];
        }),
      );

    it('fits one into the last spare column and names the next as unchecked', () => {
      // NAME + 48 codes leaves one column.
      expect(planQueryColumns({ variables: codes(48), annotationColumns: annotated(2) })).toEqual({
        status: 'ok',
        wildcardColumns: [],
        flagColumns: {},
        unlabelledWildcards: [],
        uncheckedFlags: [],
        annotationColumns: { B25077_001E: 'B25077_001EA' },
        uncheckedAnnotations: ['B25077_002E'],
        codeRoom: 49,
      });
    });

    it('checks none at NAME + 49 codes, and never turns the query away', () => {
      expect(planQueryColumns({ variables: codes(49), annotationColumns: annotated(1) })).toEqual({
        status: 'ok',
        wildcardColumns: [],
        flagColumns: {},
        unlabelledWildcards: [],
        uncheckedFlags: [],
        uncheckedAnnotations: ['B25077_001E'],
        codeRoom: 49,
      });
    });

    /**
     * Each family is fitted in the order its map lists codes, so a caller that lists one code first
     * — the comparison its ranked code and its share's parts — gives it the free column.
     */
    it('fits a family in the order its map lists codes, not the order of variables (characterization)', () => {
      const variables = codes(48);
      const plan = planQueryColumns({
        variables,
        annotationColumns: { B25077_002E: 'B25077_002EA', B25077_001E: 'B25077_001EA' },
      });
      expect(plan).toMatchObject({
        annotationColumns: { B25077_002E: 'B25077_002EA' },
        uncheckedAnnotations: ['B25077_001E'],
      });
      expect(
        planQueryColumns({
          variables: [...variables.slice(1), 'EMP'],
          flagColumns: { EMP: 'EMP_F', B01001_002E: 'B01001_002E_F' },
        }),
      ).toMatchObject({ flagColumns: { EMP: 'EMP_F' }, uncheckedFlags: ['B01001_002E'] });
    });

    it('reads the ones a table returns for nothing, even at the limit', () => {
      const b25077: CensusGroup = {
        id: 'B25077',
        columns: ['B25077_001E', 'B25077_001EA', 'B25077_001M', 'B25077_001MA', 'GEO_ID', 'NAME'],
      };
      const columns = {
        variables: codes(49),
        group: b25077,
        annotationColumns: { ...annotated(1), B19013_001E: 'B19013_001EA' },
      };

      expect(planQueryColumns(columns)).toMatchObject({
        status: 'ok',
        annotationColumns: { B25077_001E: 'B25077_001EA' },
        uncheckedAnnotations: ['B19013_001E'],
      });
      // Read from the table, so never named in get=.
      const sent = getColumnsFor({
        ...columns,
        annotationColumns: { B25077_001E: 'B25077_001EA' },
      });
      expect(sent).not.toContain('B25077_001EA');
      expect(sent.at(-1)).toBe('group(B25077)');
    });

    it('takes a column only after the wildcard labels and flags', () => {
      // NAME + 46 codes + POPGROUP_LABEL (unset default) = 48: two optional columns fit.
      const plan = planQueryColumns({
        variables: ['EMP', ...codes(45)],
        defaultLabelColumns: { POPGROUP: 'POPGROUP_LABEL' },
        wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
        flagColumns: { EMP: 'EMP_F' },
        annotationColumns: annotated(1),
      });

      expect(plan).toMatchObject({
        status: 'ok',
        wildcardColumns: [{ code: 'NAICS2017', labelColumn: 'NAICS2017_LABEL' }],
        flagColumns: { EMP: 'EMP_F' },
        uncheckedAnnotations: ['B25077_001E'],
      });
      expect(plan).not.toHaveProperty('annotationColumns');
    });

    it('takes a column only after a share’s required columns', () => {
      // NAME + 45 codes + 3 share columns = 49: one annotation fits.
      const plan = planQueryColumns({
        variables: codes(45),
        shareColumns: ['B28002_001E', 'B28002_013M', 'B28002_001M'],
        annotationColumns: annotated(2),
      });

      expect(plan).toMatchObject({
        status: 'ok',
        annotationColumns: { B25077_001E: 'B25077_001EA' },
        uncheckedAnnotations: ['B25077_002E'],
      });
    });

    it('charges nothing for an annotation column the caller already requested', () => {
      expect(
        planQueryColumns({
          variables: [...codes(48), 'B25077_001EA'],
          annotationColumns: annotated(1),
        }),
      ).toMatchObject({ status: 'ok', annotationColumns: { B25077_001E: 'B25077_001EA' } });
    });

    it('sends them after the flag columns, each once', () => {
      expect(
        getColumnsFor({
          variables: ['B25077_001E', 'B25077_001EA'],
          flagColumns: { EMP: 'EMP_F' },
          annotationColumns: { B25077_001E: 'B25077_001EA', B19013_001E: 'B19013_001EA' },
        }),
      ).toEqual(['NAME', 'B25077_001E', 'B25077_001EA', 'EMP_F', 'B19013_001EA']);
    });
  });
});

describe('CensusApiService.queryData — share columns (#148)', () => {
  const shareColumns = ['B28002_001E', 'B28002_013M', 'B28002_001M'];

  it('pairs an unlisted share margin with its estimate and returns no variable for it', async () => {
    queue([
      ['NAME', 'B28002_013E', 'B28002_001E', 'B28002_013M', 'B28002_001M', 'state', 'county'],
      ['Summers County, West Virginia', '1186', '4509', '286', '-555555555', '54', '089'],
    ]);

    const rows = await query('county', {
      variables: ['B28002_013E', 'B28002_001E'],
      shareColumns,
      parentFips: '54',
      year: 2024,
    });

    expect(getColumns()).toEqual([
      'NAME',
      'B28002_013E',
      'B28002_001E',
      'B28002_013M',
      'B28002_001M',
    ]);
    expect(rows[0]?.geographyGeoid).toBe('54089');
    // The controlled-estimate sentinel is the margin zero, read the same way unlisted.
    expect(rows[0]?.variables).toEqual({
      B28002_013E: { estimate: 1186, moe: 286, suppressed: false },
      B28002_001E: { estimate: 4509, moe: 0, suppressed: false },
    });
  });

  it('returns a share margin the caller listed as its own variable too', async () => {
    queue([
      ['NAME', 'B28002_013E', 'B28002_013M', 'B28002_001E', 'B28002_001M', 'state'],
      ['West Virginia', '76000', '1500', '700000', '2100', '54'],
    ]);

    const rows = await query('state', {
      variables: ['B28002_013E', 'B28002_013M', 'B28002_001E'],
      shareColumns,
      year: 2024,
    });

    expect(Object.keys(rows[0]?.variables ?? {})).toEqual([
      'B28002_013E',
      'B28002_013M',
      'B28002_001E',
    ]);
    expect(rows[0]?.variables.B28002_013M).toEqual({ estimate: 1500, suppressed: false });
    expect(rows[0]?.variables.B28002_001E?.moe).toBe(2100);
  });

  it('reads a share flag column as the flag of its measure, not as a variable', async () => {
    queue([
      ['NAME', 'EMP', 'ESTAB', 'EMP_F', 'ESTAB_F', 'state'],
      ['Wyoming', '0', '20', 'D', '', '56'],
    ]);

    const rows = await query('state', {
      dataset: 'cbp',
      year: 2023,
      variables: ['EMP', 'ESTAB'],
      shareColumns: ['ESTAB', 'EMP_F', 'ESTAB_F'],
      flagColumns: { EMP: 'EMP_F', ESTAB: 'ESTAB_F' },
    });

    expect(Object.keys(rows[0]?.variables ?? {})).toEqual(['EMP', 'ESTAB']);
    expect(rows[0]?.variables.EMP).toMatchObject({ estimate: null, suppressed: true });
    expect(rows[0]?.variables.ESTAB).toEqual({ estimate: 20, suppressed: false });
  });
});

describe('normalizeVariableCodes', () => {
  it('trims, uppercases, drops blanks, and keeps the first of any repeat', () => {
    expect(normalizeVariableCodes([' b19013_001e', '', '  ', 'B19013_001E', 'geo_id'])).toEqual([
      'B19013_001E',
      'GEO_ID',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// #143 — a variables entry holding several codes, or punctuation around one
// ---------------------------------------------------------------------------------------------

describe('readVariableItems', () => {
  const code = (value: string) => ({ kind: 'code', code: value });
  const notCode = (text: string) => ({ kind: 'not_code', text });
  const group = (table: string) => ({ kind: 'group', table });
  const pair = [code('B01003_001E'), code('B19013_001E')];

  it.each([
    'B01003_001E,B19013_001E',
    'B01003_001E, B19013_001E',
    'B01003_001E;B19013_001E',
    'B01003_001E; B19013_001E',
    'B01003_001E B19013_001E',
    'B01003_001E\tB19013_001E',
    'B01003_001E\r\nB19013_001E',
    'B01003_001E\u00a0B19013_001E',
    ' , B01003_001E ,; ,B19013_001E;, ',
    '["B01003_001E","B19013_001E"]',
    "'B01003_001E', 'B19013_001E'.",
  ])('splits %j into its two codes', (entry) => {
    expect(readVariableItems([entry])).toEqual(pair);
  });

  it.each([
    '"B01003_001E"',
    "'B01003_001E'",
    '`B01003_001E`',
    '(B01003_001E)',
    '[B01003_001E]',
    'B01003_001E.',
    '«B01003_001E»',
    '-B01003_001E-',
  ])('drops the punctuation around %j', (entry) => {
    expect(readVariableItems([entry])).toEqual([code('B01003_001E')]);
  });

  /** Every form a column takes upstream reads as written, for the tools to canonicalize. */
  it.each([
    'cp03_2024to2019_062ss',
    'CP03_2024to2019_062SS',
    'B19013_001EA',
    'b19013_001e',
    'GEO_ID',
    'NAME',
    'ucgid',
    'NAICS2017',
    'EMP_F',
    'P1_001N',
  ])('leaves %j alone', (entry) => {
    expect(readVariableItems([entry])).toEqual([code(entry)]);
  });

  it.each([
    ['B01003-001E', [notCode('B01003-001E')]],
    ['"B01003-001E".', [notCode('B01003-001E')]],
    ['-', [notCode('-')]],
    ['""', [notCode('""')]],
    [',', [notCode(',')]],
    [' ,; ', [notCode(',;')]],
    ['x/y', [notCode('x/y')]],
    ['B01003_001É', [notCode('B01003_001É')]],
    ['B01003_001E - B19013_001E', [code('B01003_001E'), notCode('-'), code('B19013_001E')]],
    ['B01003_001E|B19013_001E', [notCode('B01003_001E|B19013_001E')]],
    ['group(B01001', [notCode('group(B01001')]],
  ])('reads %j as text that names no column', (entry, items) => {
    expect(readVariableItems([entry])).toEqual(items);
  });

  it.each([[['']], [['  ']], [['\t\r\n']], [[]]])('reads %j as nothing', (entries) => {
    expect(readVariableItems(entries)).toEqual([]);
  });

  it.each([
    ['group(B01001)', [group('B01001')]],
    ['Group( b01001 )', [group('b01001')]],
    ['GROUP("B01001")', [group('B01001')]],
    ['group()', [group('')]],
    ['group(-)', [group('-')]],
    [
      'B19013_001E group(B01001), b01003_001e',
      [code('B19013_001E'), group('B01001'), code('b01003_001e')],
    ],
    ['group(B01001);group(B19013)', [group('B01001'), group('B19013')]],
  ])('cuts the group(<ID>) items out of %j first', (entry, items) => {
    expect(readVariableItems([entry])).toEqual(items);
  });

  it('keeps every item in input order across entries, repeats included', () => {
    expect(
      readVariableItems(['B19013_001E; B01003_001E', '', 'b19013_001e', 'x-y, group(B01001)']),
    ).toEqual([
      code('B19013_001E'),
      code('B01003_001E'),
      code('b19013_001e'),
      notCode('x-y'),
      group('B01001'),
    ]);
  });
});

describe('readVariableEntries', () => {
  it('uppercases each list and keeps the first of every repeat, in input order', () => {
    expect(
      readVariableEntries([
        'b19013_001e, B01003_001E',
        'B19013_001E',
        'b01003-001e; B01003-001E',
        '-',
        'group(b01001), GROUP(B01001)',
        'group()',
      ]),
    ).toEqual({
      codes: ['B19013_001E', 'B01003_001E'],
      notCodes: ['B01003-001E', '-'],
      tables: ['B01001'],
    });
  });

  it('reads blank entries as nothing', () => {
    expect(readVariableEntries(['', '  '])).toEqual({ codes: [], notCodes: [], tables: [] });
  });
});

describe('readVariableCode', () => {
  it.each([undefined, '', '   '])('reads %j as omitted', (value) => {
    expect(readVariableCode(value)).toEqual({ kind: 'omitted' });
  });

  it.each(['b19013_001e.', '"B19013_001E"', ' B19013_001E '])('reads %j as one code', (value) => {
    expect(readVariableCode(value)).toEqual({ kind: 'code', code: 'B19013_001E' });
  });

  it.each([
    ['b01003-001e', 'B01003-001E'],
    ['-', '-'],
    ['group(b01001)', 'group(B01001)'],
  ])('reads %j as one item that names no column', (value, text) => {
    expect(readVariableCode(value)).toEqual({ kind: 'not_code', text });
  });

  it.each([
    ['b01003_001e, B19013_001E', 'B01003_001E, B19013_001E'],
    ['B01003_001E B19013_001E', 'B01003_001E B19013_001E'],
    [' B01003_001E - ', 'B01003_001E -'],
  ])('reads %j as several items', (value, text) => {
    expect(readVariableCode(value)).toEqual({ kind: 'several', text });
  });
});

describe('describeNotVariableCodes', () => {
  it('quotes every text, in one sentence, and says what a code holds', () => {
    expect(describeNotVariableCodes(['B01003-001E'])).toEqual({
      message: '"B01003-001E" is not a variable code.',
      hint: expect.stringContaining('letters, digits, and underscores'),
    });
    expect(describeNotVariableCodes(['B01003-001E', '-', 'X/Y']).message).toBe(
      '"B01003-001E", "-", and "X/Y" are not variable codes.',
    );
  });
});

/**
 * Reading `variables` takes thread CPU time linear in the length of the entry: from 5,000 to
 * 320,000 characters, a call's time grows by no more than four times the growth in length, and no
 * call takes 100 ms.
 */
describe('readVariableEntries — time linear in the length of an entry', () => {
  const BASE_CHARS = 5_000;
  const MAX_CALL_MS = 100;
  /** Calls the 5,000-character baseline is timed over: one alone costs below the timer's resolution. */
  const BASE_BATCH = 32;

  /** Thread CPU time of one read, in ms, averaged over `calls` reads. */
  const cpuMs = (entry: string, calls = 1) => {
    const started = process.threadCpuUsage();
    for (let call = 0; call < calls; call++) readVariableEntries([entry]);
    const { user, system } = process.threadCpuUsage(started);
    return (user + system) / 1000 / calls;
  };

  it.each([
    ['a long digit run', (chars: number) => `B${'1'.repeat(chars - 1)}`],
    ['punctuation inside one piece', (chars: number) => `a${'-'.repeat(chars - 2)}a`],
    [
      'punctuation around one piece',
      (chars: number) => `${'"'.repeat(chars / 2)}a${'.'.repeat(chars / 2)}`,
    ],
    ['repeated group( openers', (chars: number) => 'group('.repeat(chars / 6)],
    ['one unclosed group(', (chars: number) => `group(${'x'.repeat(chars - 6)}`],
    ['overlapping group prefixes', (chars: number) => `${'grou'.repeat(chars / 4)}p(x)`],
    ['separator runs', (chars: number) => `a${', ;'.repeat(chars / 3)}b`],
    ['many codes', (chars: number) => 'B1,'.repeat(chars / 3)],
    ['many group items', (chars: number) => 'group(B1)'.repeat(chars / 9)],
    ['one long line ending in a break', (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`],
    ['breaks throughout', (chars: number) => `a${'  \r\n'.repeat(chars / 4)}x`],
  ])(
    'grows linearly on %s, doubling from 5,000 to 320,000 characters',
    (_shape, build) => {
      const base = build(BASE_CHARS);
      for (let chars = BASE_CHARS * 2; chars <= BASE_CHARS * 64; chars *= 2) {
        const large = build(chars);
        /**
         * The baseline is timed again beside each run at this size, and the least of the runs is
         * kept: a pause or a slower core only ever adds time.
         */
        let leastGrowth = Number.POSITIVE_INFINITY;
        let leastMs = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 5; run++) {
          const baseMs = cpuMs(base, BASE_BATCH);
          const largeMs = cpuMs(large);
          leastMs = Math.min(leastMs, largeMs);
          leastGrowth = Math.min(leastGrowth, largeMs / Math.max(baseMs, 0.001));
        }
        expect(leastMs, `${chars} characters`).toBeLessThan(MAX_CALL_MS);
        expect(leastGrowth, `${chars} characters`).toBeLessThan(4 * (chars / BASE_CHARS));
      }
    },
    0,
  );
});

describe('column-limit wording', () => {
  it('states the per-call maximum and the columns that lower it', () => {
    expect(describeColumnLimit(50, { maxVariables: 49, addedColumns: ['NAME'] })).toBe(
      '50 variable codes requested, but this query can carry at most 49: the Census API accepts 50 columns per request, and every query also sends NAME.',
    );
    expect(
      describeColumnLimit(47, {
        maxVariables: 46,
        addedColumns: ['NAME', 'EMPSZES_LABEL', 'LFO_LABEL', 'NAICS2017_LABEL'],
      }),
    ).toContain('at most 46');
  });

  it('counts the share columns apart from the codes and names them (#148)', () => {
    const share = ['B28002_001E', 'B28002_013M', 'B28002_001M'];
    expect(
      describeColumnLimit(47, {
        maxVariables: 46,
        addedColumns: ['NAME', ...share],
        shareColumns: share,
      }),
    ).toBe(
      "47 variable codes requested besides the share's columns, but this query can carry at most 46: the Census API accepts 50 columns per request, and every query also sends NAME, plus the 3 columns the share reads (B28002_001E, B28002_013M, B28002_001M): its denominator, and each part's margin of error or flag where the dataset publishes one, counted here whether or not variables names them.",
    );
    expect(
      describeColumnLimit(45, {
        maxVariables: 44,
        addedColumns: ['NAME', 'LFO_LABEL', 'ESTAB', 'EMP_F', 'ESTAB_F'],
        shareColumns: ['ESTAB', 'EMP_F', 'ESTAB_F'],
      }),
    ).toContain(
      'every query also sends NAME, plus the 1 label and record column added for this dataset (LFO_LABEL), and the 3 columns the share reads (ESTAB, EMP_F, ESTAB_F)',
    );
    expect(
      describeColumnLimit(49, {
        maxVariables: 48,
        addedColumns: ['NAME', 'P1_001N'],
        shareColumns: ['P1_001N'],
      }),
    ).toContain('plus the 1 column the share reads (P1_001N)');
  });

  it('names the codes whose flags went unchecked and the dimensions left unlabelled', () => {
    const text = describeColumnBudget({
      uncheckedFlags: ['EMP', 'PAYANN'],
      unlabelledWildcards: ['NAICS2017'],
      codeRoom: 47,
    });

    expect(text).toBe(
      "Flags were not checked for EMP, PAYANN: the Census API accepts 50 columns per request and this one had no room left for their flag columns, so a value the Census withheld there reads as 0 or as an empty cell rather than as withheld. Query those codes in calls of at most 23 to check them: a call like this one has 47 of the 50 columns for codes, and each of those codes takes two, itself and its flag column, where any other code takes one. No room was left under the 50-column limit for the label column of NAICS2017, so each row's record carries that category's code as its label. Query at most 47 variables to get the labels.",
    );
  });

  it('says nothing when every optional column fit', () => {
    expect(
      describeColumnBudget({ uncheckedFlags: [], unlabelledWildcards: [], codeRoom: 49 }),
    ).toBeUndefined();
    expect(
      describeColumnBudget({
        uncheckedFlags: [],
        unlabelledWildcards: [],
        uncheckedAnnotations: [],
        codeRoom: 49,
      }),
    ).toBeUndefined();
  });

  it.each(['CP04_2024_134E', 'DP4_0104C', 'HBG50_001N'])(
    'omits the margin warning for %s',
    (code) => {
      const notice = describeColumnBudget({
        uncheckedFlags: [],
        unlabelledWildcards: [],
        uncheckedAnnotations: [code],
        codeRoom: 49,
      });
      expect(notice).toContain(`Open-ended intervals were not checked for ${code}`);
      expect(notice).not.toContain('margin of error');
    },
  );

  it('names the estimates whose open-ended interval went unchecked (#142)', () => {
    expect(
      describeColumnBudget({
        uncheckedFlags: [],
        unlabelledWildcards: [],
        uncheckedAnnotations: ['B25077_001E', 'B19080_005E'],
        codeRoom: 49,
      }),
    ).toBe(
      'Open-ended intervals were not checked for B25077_001E, B19080_005E: the Census API accepts 50 columns per request and this one had no room left for the columns that name their intervals, so where an estimate stands for an open-ended interval such as "250,000+" it can read as an exact figure, and its margin of error as a number the Census did not compute. Query those codes in calls of at most 24 to check them: a call like this one has 49 of the 50 columns for codes, and each of those codes takes two, itself and the column that names its interval, where any other code takes one.',
    );
  });

  /**
   * The number is the planner's: half the room for codes, rounded down, since a checked code takes
   * two columns. 49 codes that each need one fit in three calls (24 + 24 + 1), and a call of 25
   * leaves one unchecked; a share's or a dataset's added columns lower it.
   */
  it.each([
    [49, 24],
    [48, 24],
    [46, 23],
    [41, 20],
  ])('states the per-call number from a room of %i columns: %i', (codeRoom, perCall) => {
    for (const plan of [
      { uncheckedFlags: ['EMP'], unlabelledWildcards: [] },
      { uncheckedFlags: [], unlabelledWildcards: [], uncheckedAnnotations: ['B25077_001E'] },
    ]) {
      const text = describeColumnBudget({ ...plan, codeRoom }) ?? '';
      expect(text).toContain(`Query those codes in calls of at most ${perCall} to check them`);
      expect(text).toContain(`has ${codeRoom} of the 50 columns for codes`);
      expect(text).not.toContain('fewer variables');
    }
  });

  it('states the room for codes when a label column is left out', () => {
    expect(
      describeColumnBudget({ uncheckedFlags: [], unlabelledWildcards: ['YEAR'], codeRoom: 41 }),
    ).toContain('Query at most 41 variables to get the labels.');
  });

  /** The two agree: a call of the stated size checks every code the notice named. */
  it('states a number at which the planner checks every code', () => {
    const medians = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => {
          const code = `B25077_${String(i + 1).padStart(3, '0')}E`;
          return [code, `${code}A`];
        }),
      );
    const crowded = planQueryColumns({
      variables: Object.keys(medians(49)),
      annotationColumns: medians(49),
    });
    if (crowded.status !== 'ok') throw new Error('expected a plan that runs');
    const perCall = Number(
      describeColumnBudget(crowded)?.match(/calls of at most (\d+)/)?.[1] ?? Number.NaN,
    );
    expect(perCall).toBe(24);

    const fits = planQueryColumns({
      variables: Object.keys(medians(perCall)),
      annotationColumns: medians(perCall),
    });
    expect(fits).toMatchObject({ status: 'ok' });
    expect(fits).not.toHaveProperty('uncheckedAnnotations');
    const over = planQueryColumns({
      variables: Object.keys(medians(perCall + 1)),
      annotationColumns: medians(perCall + 1),
    });
    expect(over).toMatchObject({ uncheckedAnnotations: [`B25077_0${perCall + 1}E`] });
  });
});

// ---------------------------------------------------------------------------------------------
// #88 — a whole table through group(<ID>)
// ---------------------------------------------------------------------------------------------

/**
 * Two lines of acs/acs5 B01001 laid out as `group(B01001)` returns them (api.census.gov, 2024): each
 * estimate followed by its annotation, margin of error, and the margin's annotation, then the
 * table's GEO_ID and NAME.
 */
const b01001: CensusGroup = {
  id: 'B01001',
  columns: [
    'B01001_001E',
    'B01001_001EA',
    'B01001_001M',
    'B01001_001MA',
    'B01001_002E',
    'B01001_002EA',
    'B01001_002M',
    'B01001_002MA',
    'GEO_ID',
    'NAME',
  ],
};

describe('rowCodesFor — the columns a group query keys its rows by', () => {
  it('is the caller codes alone without a group', () => {
    expect(rowCodesFor({ variables: ['B19013_001E', 'GEO_ID'] })).toEqual([
      'B19013_001E',
      'GEO_ID',
    ]);
  });

  it('puts the caller codes first, then the table in line order, without repeating one', () => {
    expect(rowCodesFor({ variables: ['B19013_001E', 'B01001_001E'], group: b01001 })).toEqual([
      'B19013_001E',
      'B01001_001E',
      'B01001_001M',
      'B01001_002E',
      'B01001_002M',
    ]);
  });

  it('keys the table GEO_ID, NAME, and an annotation only when the caller lists them', () => {
    expect(rowCodesFor({ variables: [], group: b01001 })).toEqual([
      'B01001_001E',
      'B01001_001M',
      'B01001_002E',
      'B01001_002M',
    ]);
    expect(
      rowCodesFor({ variables: ['GEO_ID', 'B01001_002EA'], group: b01001 }).slice(0, 2),
    ).toEqual(['GEO_ID', 'B01001_002EA']);
  });

  /** Column families from api.census.gov group() headers (2024 ACS, 2020 dec/pl). */
  it.each([
    [
      'profile: E, M, PE, PM kept',
      ['DP05_0001E', 'DP05_0001EA', 'DP05_0001M', 'DP05_0001MA', 'DP05_0001PE', 'DP05_0001PEA'],
      ['DP05_0001E', 'DP05_0001M', 'DP05_0001PE'],
    ],
    [
      'comparison profile: significance kept beside estimates without margins',
      [
        'CP03_2019_001E',
        'CP03_2019_001EA',
        'CP03_2024to2019_001SS',
        'CP03_2024_001E',
        'CP03_2024_001EA',
        'GEO_ID',
        'NAME',
      ],
      ['CP03_2019_001E', 'CP03_2024to2019_001SS', 'CP03_2024_001E'],
    ],
    [
      'decennial: N kept, NA dropped',
      ['GEO_ID', 'NAME', 'P1_001N', 'P1_001NA', 'P1_002N', 'P1_002NA'],
      ['P1_001N', 'P1_002N'],
    ],
    [
      'an older vintage: an errata column is no annotation',
      ['GEO_ID', 'NAME', 'P001001', 'P001001ERR', 'P001002'],
      ['P001001', 'P001001ERR', 'P001002'],
    ],
  ])('%s', (_label, columns, expected) => {
    expect(rowCodesFor({ variables: [], group: { id: 'T', columns } })).toEqual(expected);
  });
});

describe('the get= list of a group query', () => {
  const codes = (n: number) =>
    Array.from({ length: n }, (_, i) => `B19001_${String(i + 1).padStart(3, '0')}E`);

  it('sends group(<ID>) last and a listed code the table returns only through the table', () => {
    expect(getColumnsFor({ variables: ['B19013_001E', 'B01001_001E'], group: b01001 })).toEqual([
      'NAME',
      'B19013_001E',
      'group(B01001)',
    ]);
    expect(codesSentFor({ variables: ['B19013_001E', 'B01001_001E'], group: b01001 })).toEqual([
      'B19013_001E',
    ]);
  });

  /** api.census.gov: NAME + group(B01001) + 49 codes answers 200; + 50 codes, a 400. */
  it('does not count the group, so NAME and 49 codes still fit beside it', () => {
    expect(planQueryColumns({ variables: codes(49), group: b01001 })).toMatchObject({
      status: 'ok',
    });
    expect(planQueryColumns({ variables: codes(50), group: b01001 })).toEqual({
      status: 'over_limit',
      columnCount: 51,
      maxVariables: 49,
      addedColumns: ['NAME'],
    });
  });

  it('does not count a listed code the table returns', () => {
    expect(
      planQueryColumns({ variables: [...codes(49), 'B01001_002M'], group: b01001 }),
    ).toMatchObject({ status: 'ok' });
  });

  it('says beside which table the codes were counted', () => {
    expect(describeColumnLimit(50, { maxVariables: 49, addedColumns: ['NAME'] }, 'B01001')).toBe(
      '50 variable codes requested beside table B01001, but this query can carry at most 49: the Census API accepts 50 columns per request, and every query also sends NAME. The table itself, and any code listed in variables that it returns, are not counted.',
    );
  });
});

describe('CensusApiService.queryData — a group query', () => {
  /** What api.census.gov answers `get=NAME,B19013_001E,group(B01001)` with for King County. */
  const kingCounty = [
    ['NAME', 'B19013_001E', ...b01001.columns, 'state', 'county'],
    [
      'King County, Washington',
      '122148',
      '2287171',
      null,
      '-555555555',
      '-555555555',
      '1140843',
      null,
      '1234',
      null,
      '0500000US53033',
      'King County, Washington',
      '53',
      '033',
    ],
  ];

  const queryKing = (variables: string[]) =>
    service.queryData(
      {
        variables,
        group: b01001,
        geographyLevel: 'county',
        geographyFips: '033',
        parentFips: '53',
        dataset: 'acs/acs5',
        year: 2024,
      },
      createMockContext(),
    );

  it('keeps every column of the table out of the GEOID', async () => {
    queue(kingCounty);
    const [row] = await queryKing(['B19013_001E', 'B01001_001E']);

    expect(row?.geographyGeoid).toBe('53033');
    expect(row?.geographyFips).toBe('033');
    expect(row?.geographyName).toBe('King County, Washington');
  });

  it('keys the caller codes, then the table, decoded and paired as listed codes are', async () => {
    queue(kingCounty);
    const [row] = await queryKing(['B19013_001E', 'B01001_001E']);

    expect(getColumns()).toEqual(['NAME', 'B19013_001E', 'group(B01001)']);
    expect(Object.keys(row?.variables ?? {})).toEqual([
      'B19013_001E',
      'B01001_001E',
      'B01001_001M',
      'B01001_002E',
      'B01001_002M',
    ]);
    expect(row?.variables.B01001_001E).toEqual({ estimate: 2287171, moe: 0, suppressed: false });
    expect(row?.variables.B01001_002E).toEqual({ estimate: 1140843, moe: 1234, suppressed: false });
    expect(row?.variables.B19013_001E).toEqual({ estimate: 122148, suppressed: false });
  });

  it('reads a table GEO_ID the caller lists from the table, without sending it twice', async () => {
    queue([
      ['NAME', ...b01001.columns, 'state', 'county'],
      [
        'King County, Washington',
        '2287171',
        null,
        '-555555555',
        null,
        '1140843',
        null,
        '1234',
        null,
        '0500000US53033',
        'King County, Washington',
        '53',
        '033',
      ],
    ]);
    const [row] = await queryKing(['GEO_ID']);

    expect(getColumns()).toEqual(['NAME', 'group(B01001)']);
    expect(Object.keys(row?.variables ?? {})[0]).toBe('GEO_ID');
    expect(row?.variables.GEO_ID).toEqual({
      estimate: null,
      suppressed: false,
      value: '0500000US53033',
    });
    expect(row?.geographyGeoid).toBe('53033');
  });

  it('composes a tract GEOID from the geography columns alone', async () => {
    queue([
      ['NAME', ...b01001.columns, 'state', 'county', 'tract'],
      [
        'Census Tract 1.01',
        '5000',
        null,
        '300',
        null,
        '2500',
        null,
        '200',
        null,
        '1400000US53033000101',
        'Census Tract 1.01',
        '53',
        '033',
        '000101',
      ],
    ]);
    const [row] = await service.queryData(
      {
        variables: [],
        group: b01001,
        geographyLevel: 'tract',
        geographyFips: '000101',
        parentFips: '53',
        countyFips: '033',
        dataset: 'acs/acs5',
        year: 2024,
      },
      createMockContext(),
    );

    expect(row?.geographyGeoid).toBe('53033000101');
  });

  it('does not pair margins outside ACS', async () => {
    queue([
      ['NAME', 'GEO_ID', 'NAME', 'P1_001N', 'P1_001NA', 'state'],
      ['Washington', '0400000US53', 'Washington', '7705281', null, '53'],
    ]);
    const [row] = await service.queryData(
      {
        variables: [],
        group: { id: 'P1', columns: ['GEO_ID', 'NAME', 'P1_001N', 'P1_001NA'] },
        geographyLevel: 'state',
        geographyFips: '53',
        dataset: 'dec/pl',
        year: 2020,
      },
      createMockContext(),
    );

    expect(row?.variables).toEqual({ P1_001N: { estimate: 7705281, suppressed: false } });
    expect(row?.geographyGeoid).toBe('53');
  });

  describe('a spent data deadline', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          requestedUrls.push(String(url));
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }),
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('names a narrower geography or the needed codes as the way to ask for less', async () => {
      const settled = service
        .queryData(
          {
            variables: [],
            group: b01001,
            geographyLevel: 'county',
            geographyFips: '*',
            dataset: 'acs/acs5',
            year: 2024,
          },
          createMockContext(),
        )
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(40_000);
      const error = (await settled) as McpError;

      expect(error.data).toMatchObject({
        reason: 'upstream_error',
        retryable: true,
        recovery: {
          hint: 'Retry the request once. If it fails the same way, request a narrower geography, or list only the codes you need from the table in variables in place of group: a response too large to arrive within one attempt fails on every retry. Otherwise the Census API is temporarily unavailable for this dataset and year.',
        },
      });
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
