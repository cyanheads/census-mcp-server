/**
 * @fileoverview File-backed discovery, office identity, and population estimates.
 * @module tests/tools/census-files.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusGetVariable } from '@/mcp-server/tools/definitions/census-get-variable.tool.js';
import { censusListDatasets } from '@/mcp-server/tools/definitions/census-list-datasets.tool.js';
import { censusListGeographies } from '@/mcp-server/tools/definitions/census-list-geographies.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { censusSearchVariables } from '@/mcp-server/tools/definitions/census-search-variables.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { CensusFiles } from '@/services/census-files/census-files.js';
import {
  initVariableCacheService,
  latestYearOf,
} from '@/services/variable-cache/variable-cache-service.js';

beforeEach(() => {
  initVariableCacheService();
  initCensusApiService();
  vi.stubEnv('CENSUS_API_KEY', '');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it('keeps the PEP characteristics release default', () => {
  expect(latestYearOf('pep/charv')).toBe(2025);
});
it.each(['pep/subcounty', 'pep/components', 'bps'])('discovers %s', async (dataset) => {
  const result = await runToolContract(censusListDatasets, { filter: dataset });
  expect(result.structuredContent).toMatchObject({
    datasets: [expect.objectContaining({ dataset_id: dataset })],
  });
  expect(JSON.stringify(result.content)).toContain(dataset);
});
const population =
  'SUMLEV,STATE,COUNTY,PLACE,COUSUB,CONCIT,PRIMGEO_FLAG,FUNCSTAT,NAME,STNAME,ESTIMATESBASE2020,POPESTIMATE2020,POPESTIMATE2021,POPESTIMATE2022,POPESTIMATE2023,POPESTIMATE2024,POPESTIMATE2025\n162,53,000,58410,00000,00000,0,A,Ridgefield city,Washington,10367,10875,12237,13841,14720,15314,16132\n157,53,011,58410,00000,00000,0,A,Ridgefield city,Washington,10367,10875,12237,13841,14720,15314,16132';
it('queries places keylessly without counting their county parts twice', async () => {
  const request = vi.fn(() => Promise.resolve(new Response(population)));
  vi.stubGlobal('fetch', request);
  const result = await runToolContract(censusQueryData, {
    dataset: 'subcounty',
    geography_level: 'place',
    geography_fips: '5358410',
    variables: ['popestimate2025'],
  });
  expect(result.structuredContent).toMatchObject({
    rows: [{ geography_geoid: '5358410', variables: { POPESTIMATE2025: { estimate: 16132 } } }],
  });
  expect(JSON.stringify(result.content)).toContain('Ridgefield');
  expect(JSON.stringify(result.content)).toContain('sub-est2025.csv');
  const ranked = await runToolContract(censusCompareGeographies, {
    dataset: 'pep/subcounty',
    geography_level: 'place',
    within: 'WA',
    variables: ['POPESTIMATE2025'],
    denominator: 'POPESTIMATE2024',
  });
  expect(ranked.structuredContent).toMatchObject({
    rows: [{ rank: 1, geography_geoid: '5358410' }],
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it('uses local metadata for rates, intervals and annual coverage', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const info = await runToolContract(censusGetVariable, {
    dataset: 'components',
    variables: ['rbirth2025', 'BIRTHS2020', 'GQESTIMATESBASE2020'],
  });
  expect(info.structuredContent).toMatchObject({
    variables: [
      { variable_code: 'RBIRTH2025', predicate_type: 'float' },
      { label: 'Births, April 1 to July 1, 2020' },
      { label: 'Group quarters population estimates base, April 1, 2020' },
    ],
  });
  expect(JSON.stringify(info.content)).toContain('per 1,000');
  const search = await runToolContract(censusSearchVariables, {
    dataset: 'bps',
    query: 'reported_units_5_plus',
  });
  expect(search.structuredContent).toMatchObject({
    variables: expect.arrayContaining([
      expect.objectContaining({ variable_code: 'REPORTED_UNITS_5_PLUS' }),
    ]),
  });
  expect(JSON.stringify(search.content)).toContain('reported only');
  const levels = await runToolContract(censusListGeographies, { dataset: 'bps', year: 1989 });
  expect(levels.structuredContent).toMatchObject({ totalLevels: 3 });
  expect(JSON.stringify(levels.content)).not.toContain('county');
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [{ variables: ['RBIRTH2020'] }, 'variable_not_found'],
  [{ year: 2024 }, 'year_not_available'],
  [{ predicates: { BIRTHS2025: '0' } }, 'predicate_not_supported'],
  [{ group: 'B01001' }, 'variable_not_found'],
])('refuses unsupported file selectors %j before fetching', async (input, reason) => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const output = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['BIRTHS2025'],
    ...input,
  });
  expect(output.structuredContent).toMatchObject({ error: { data: { reason } } });
  expect(JSON.stringify(output.content)).toContain('Recovery');
  expect(request).not.toHaveBeenCalled();
});

const triples = 'Bldgs,Units,Value,'.repeat(8).slice(0, -1);
const estimates = '4,4,100,1,2,200,1,3,300,1,8,400,4,4,100,1,2,200,1,3,300,0,0,0';
const officeHeader = `Survey,State,6-Digit,County,Census Place,FIPS Place,FIPS MCD,Pop,CSA,CBSA,Footnote,Central,Zip,Region,Division,Number of,Place\nDate,Code,ID,Code,Code,Code,Code,,Code,Code,Code,City,Code,Code,Code,Months Rep,Name,${triples}`;
const permits = {
  dataset: 'bps',
  year: 2025,
  geography_level: 'place',
  variables: ['UNITS', 'UNITS_5_PLUS', 'REPORTED_UNITS', 'VALUE'],
};
it('keeps offices with shared FIPS distinct across filters, shares, and pages', async () => {
  const request = vi.fn(() =>
    Promise.resolve(
      new Response(
        `${officeHeader}\n2025,36,082500,005,2505,51000,00000,1,2,3,,,10457,1,2,0,Bronx borough,${estimates}\n2025,36,084500,047,2505,51000,00000,1,2,3,,,11201,1,2,12,Brooklyn borough,${estimates}`,
      ),
    ),
  );
  vi.stubGlobal('fetch', request);
  const result = await runToolContract(censusQueryData, {
    ...permits,
    geography_fips: '3651000,36082500',
    limit: 1,
  });
  expect(result.structuredContent).toMatchObject({
    totalCount: 2,
    nextOffset: 1,
    rows: [
      {
        geography_geoid: '36082500',
        record: { MONTHS_REPORTED: { code: '0' }, PLACE: { code: '51000' } },
        variables: {
          UNITS: { estimate: 17 },
          REPORTED_UNITS: { estimate: 9 },
          VALUE: { estimate: 1000 },
        },
      },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('082500');
  expect(JSON.stringify(result.content)).not.toContain('No row came back');
  const ranking = {
    ...permits,
    within: 'NY',
    geographies: ['3651000'],
    sort_by: 'UNITS_5_PLUS',
    denominator: 'UNITS',
  };
  const ranked = await runToolContract(censusCompareGeographies, ranking);
  expect(ranked.structuredContent).toMatchObject({
    totalCount: 2,
    rows: [
      { rank: 1, share: { percent: 47.05882352941176 } },
      { rank: 1, geography_geoid: '36084500' },
    ],
  });
  expect(JSON.stringify(ranked.content)).toContain('Brooklyn');
  const past = await runToolContract(censusCompareGeographies, { ...ranking, offset: 2 });
  expect(past.structuredContent).toMatchObject({ rows: [], totalCount: 2 });
  const empty = await runToolContract(censusQueryData, { ...permits, geography_fips: '3699999' });
  expect(empty.structuredContent).toMatchObject({ error: { data: { reason: 'no_data' } } });
  expect(request).toHaveBeenCalledTimes(1);
});

it('selects the newest common cumulative month across regions', async () => {
  const files: string[] = [];
  vi.stubGlobal('fetch', (input: string) => {
    const url = String(input);
    const [prefix, state] = url.includes('West')
      ? ['we', '53']
      : url.includes('Northeast')
        ? ['ne', '36']
        : url.includes('Midwest')
          ? ['mw', '17']
          : ['so', '01'];
    if (url.endsWith('/'))
      return Promise.resolve(
        new Response(
          `<a href="${prefix}2609y.txt"></a><a href="${prefix}2610c.txt"></a>${prefix === 'we' ? '' : `<a href="${prefix}2610y.txt"></a>`}`,
        ),
      );
    files.push(url);
    return Promise.resolve(
      new Response(
        `${officeHeader}\n202609,${state},001000,005,,00000,00001,1,2,3,,,10457,1,2,8,Town,${estimates}`,
      ),
    );
  });
  const result = await runToolContract(censusQueryData, {
    ...permits,
    year: 2026,
    geography_fips: '*',
  });
  expect(files).toHaveLength(4);
  expect(files.every((url) => url.endsWith('2609y.txt'))).toBe(true);
  expect(result.structuredContent).toMatchObject({
    totalCount: 4,
    rows: expect.arrayContaining([
      expect.objectContaining({
        record: expect.objectContaining({
          PERIOD: expect.objectContaining({ code: 'YTD' }),
          LAST_MONTH: expect.objectContaining({ code: '09' }),
        }),
      }),
    ]),
  });
  expect(JSON.stringify(result.content)).toContain('2026-09');
  const pair = await runToolContract(censusQueryData, {
    ...permits,
    year: 2026,
    geography_fips: '53001000,36001000',
  });
  expect(pair.structuredContent).toMatchObject({ totalCount: 2 });
  expect(JSON.stringify(pair.content)).not.toContain('No row came back');
});

it('never caches a failed release or turns blank reported cells into zeros', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response('invalid'))
    .mockResolvedValueOnce(
      new Response(
        `Survey,FIPS,Region,Division,State\nDate,State,Code,Code,Name,${triples}\n201099,43,0,0,Puerto Rico,4294,4294,262516,32,64,2377,24,92,2984,35,774,62175,,,,,,,,,,,,\n201099,US,0,0,United States,${estimates}`,
      ),
    );
  vi.stubGlobal('fetch', request);
  const input = { ...permits, year: 2010, geography_level: 'state', geography_fips: '*' };
  const failed = await runToolContract(censusQueryData, input);
  expect(failed.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_error', retryable: false } },
  });
  expect(JSON.stringify(failed.content)).toContain('www2.census.gov');
  const second = await runToolContract(censusQueryData, input);
  expect(second.structuredContent).toMatchObject({
    rows: [
      {
        geography_geoid: '72',
        variables: { VALUE: { estimate: 330052000 }, REPORTED_UNITS: { estimate: null } },
      },
    ],
  });
  expect(JSON.stringify(second.content)).toContain('Puerto Rico');
});

it.each([
  [1984, '8499,2,500,20,380,,4,9,12,12,ANCHORAGE BOROUGH', '02000500', 'ANCHORAGE BOROUGH'],
  [1998, '9899,47,083000,163,3660,9999,3,6,12,,Bristol, TN', '47083000', 'Bristol, TN'],
] as const)(
  'keeps historical survey identity and local names in %i',
  async (year, row, geoid, name) => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(
          `Survey,State,6-Digit,County,MSA/,PMSA,Region,Division,Number of,,Place\nDate,Code,ID,Code,CMSA,Code,Code,Code,Months Rep,,Name,${triples}\n${row},${estimates}\n\x1a`,
        ),
      ),
    );
    const result = await runToolContract(censusQueryData, {
      ...permits,
      year,
      geography_fips: geoid,
    });
    expect(result.structuredContent).toMatchObject({
      rows: [
        {
          geography_geoid: geoid,
          geography_name: name,
          record: { MONTHS_REPORTED: { code: '12' } },
        },
      ],
    });
    expect(JSON.stringify(result.content)).toContain(name);
    const state = geoid.slice(0, 2);
    for (const missing of [
      await runToolContract(censusQueryData, {
        ...permits,
        year,
        geography_fips: `${state}00000`,
      }),
      await runToolContract(censusCompareGeographies, {
        ...permits,
        year,
        within: state,
        geographies: [`${state}00000`],
      }),
    ]) {
      expect(missing.structuredContent).toMatchObject({
        error: {
          data: { reason: 'no_data', recovery: { hint: expect.stringContaining('survey ID') } },
        },
      });
      expect(JSON.stringify(missing.content)).toContain('2007');
    }
    for (const partial of [
      await runToolContract(censusQueryData, {
        ...permits,
        year,
        geography_fips: `${state}00000,${geoid}`,
      }),
      await runToolContract(censusCompareGeographies, {
        ...permits,
        year,
        within: state,
        geographies: [`${state}00000`, geoid],
      }),
    ]) {
      expect(partial.structuredContent).toMatchObject({
        totalCount: 1,
        notice: expect.stringContaining('2007'),
      });
      expect(JSON.stringify(partial.content)).toContain('survey ID');
    }
  },
);

it('separates metro and micro areas and converts construction values to dollars', async () => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      new Response(
        `Survey,CSA,CBSA,HHEADER,CBSA\nDate,Code,Code,,Name,${triples}\n202599,101,10180,2,Abilene TX,${estimates}\n202599,999,10100,5,Aberdeen SD,${estimates}`,
      ),
    ),
  );
  const result = await runToolContract(censusQueryData, {
    ...permits,
    geography_level: 'metropolitan statistical area/micropolitan statistical area',
    geography_fips: '*',
  });
  expect(result.structuredContent).toMatchObject({
    rows: [
      { record: { AREA_TYPE: { code: '5' } }, variables: { VALUE: { estimate: 1000000 } } },
      { record: { AREA_TYPE: { code: '2' } } },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('Micropolitan statistical area');
});

it('stops an outstanding file fetch on caller cancellation', async () => {
  const started = Promise.withResolvers<void>();
  const controller = new AbortController();
  let aborted = false;
  vi.stubGlobal(
    'fetch',
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(init.signal?.reason);
          },
          { once: true },
        );
        started.resolve();
      }),
  );
  const pending = runToolContract(
    censusQueryData,
    { ...permits, geography_fips: '5358410' },
    { context: { signal: controller.signal } },
  );
  await started.promise;
  controller.abort();
  const result = await pending;
  expect(aborted).toBe(true);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(JSON.stringify(result.content)).toMatch(/abort|cancel/i);
});

it('isolates nested record fields from later queries of the same file', async () => {
  const request = vi.fn(async () => new Response(population));
  vi.stubGlobal('fetch', request);
  const files = new CensusFiles();
  const read = () =>
    files.query(
      'pep/subcounty',
      {
        dataset: 'pep/subcounty',
        year: 2025,
        geographyLevel: 'place',
        geographyFips: '58410',
        parentFips: '53',
        variables: ['POPESTIMATE2025'],
      },
      createMockContext(),
    );
  const [row] = await read();
  if (!row?.record?.SUMLEV) throw new Error('Missing summary level');
  row.record.SUMLEV.code = '999';
  delete row.record.SOURCE;
  expect(await read()).toMatchObject([
    { record: { SUMLEV: { code: '162' }, SOURCE: { label: 'U.S. Census Bureau' } } },
  ]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps a shared download alive past the first caller’s remaining budget', async () => {
  vi.useFakeTimers();
  try {
    const files = new CensusFiles();
    const params = {
      dataset: 'pep/subcounty',
      year: 2025,
      geographyLevel: 'place',
      geographyFips: '58410',
      parentFips: '53',
      variables: ['POPESTIMATE2025'],
    };
    const response = Promise.withResolvers<Response>();
    const request = vi.fn((_url: string, init: RequestInit) => {
      init.signal?.addEventListener('abort', () => response.reject(init.signal?.reason), {
        once: true,
      });
      return response.promise;
    });
    vi.stubGlobal('fetch', request);
    const first = files.query('pep/subcounty', params, {
      ...createMockContext(),
      censusBudget: { startedAtMs: Date.now() - 49900, expiresAtMs: Date.now() + 100 },
    });
    const other = files.query('pep/subcounty', params, createMockContext());
    const expired = expect(first).rejects.toMatchObject({ data: { reason: 'upstream_error' } });
    const survives = expect(other).resolves.toMatchObject([{ geographyGeoid: '5358410' }]);
    const checks = Promise.all([expired, survives]);
    await vi.advanceTimersByTimeAsync(101);
    response.resolve(new Response(population));
    await checks;
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
