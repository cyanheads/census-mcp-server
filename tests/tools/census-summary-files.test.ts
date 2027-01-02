/**
 * @fileoverview Summary file discovery and tract forms.
 * @module tests/tools/census-summary-files.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusListDatasets } from '@/mcp-server/tools/definitions/census-list-datasets.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { canonicalGeoid, listedForm, readGeoids } from '@/mcp-server/tools/geoid-layout.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

it.each(['dec/pl', 'dec/sf1', 'dec/sf3'])(
  'reads 2000 whole and decimal tracts in %s',
  (dataset) => {
    const vintage = { dataset, year: 2000 };
    const empty = { state: undefined, county: undefined, tract: undefined };
    const result = readGeoids('tract', '530330071,53033007100,53033000401', empty, vintage);
    expect(result.geographyFips).toBe('0071,000401');
    expect(result.scope).toMatchObject({ state: '53', county: '033' });
    expect(listedForm('tract', '007100', vintage)).toBe('0071');
    expect(canonicalGeoid('tract', '530330071', vintage)).toBe('53033007100');
    const level = dataset === 'dec/sf3' ? 'block group' : 'block';
    const suffix = level === 'block' ? '1001' : '1';
    expect(readGeoids(level, `53033007100${suffix}`, empty, vintage).scope.tract).toBe('0071');
    expect(canonicalGeoid(level, `530330071${suffix}`, vintage)).toBe(`53033007100${suffix}`);
  },
);

it('catalogs summary files with distinct vintages and sampling guidance', async () => {
  const result = await runToolContract(censusListDatasets, { filter: 'summary file' });
  expect(result.structuredContent).toMatchObject({
    datasets: expect.arrayContaining([
      expect.objectContaining({ dataset_id: 'dec/sf1', available_years: [2000, 2010] }),
      expect.objectContaining({ dataset_id: 'dec/sf3', available_years: [2000] }),
    ]),
  });
  expect(JSON.stringify(result.content)).toContain('sampling error');
  expect(listedForm('tract', '007100', { dataset: 'dec/sf1', year: 2010 })).toBe('007100');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  ['dec/sf1', 2000, 'P013', 'P13', 'P013001', 35.5],
  ['dec/sf1', 2010, 'P13', 'P013', 'P013001', 32.4],
  ['dec/sf3', 2000, 'P053', 'P53', 'P053001', 46012],
] as const)(
  'queries the published group and rejects the other spelling on %s %i',
  async (dataset, year, group, wrong, code, estimate) => {
    initCensusApiService();
    initVariableCacheService();
    vi.stubEnv('CENSUS_API_KEY', 'fake');
    const calls: URL[] = [];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = new URL(String(input));
      calls.push(url);
      const { pathname, searchParams } = url;
      if (pathname.endsWith('/geography.json'))
        return Response.json({
          fips: [
            { name: 'place', geoLevelDisplay: '160', requires: ['state'] },
            { name: 'tract', geoLevelDisplay: '140', requires: ['state', 'county'] },
          ],
        });
      if (pathname.endsWith('/variables.json'))
        return Response.json({
          variables: {
            ucgid: { label: 'Census Geographies' },
            [code]: { group, label: 'Measure', predicateType: 'float' },
            GEO_ID: { group, label: 'Geography', predicateType: 'string' },
          },
        });
      if (searchParams.has('ucgid'))
        return Response.json([
          ['NAME', code, 'ucgid'],
          ['Ridgefield', String(estimate), '1600000US5358410'],
        ]);
      if (searchParams.get('for') === 'tract:*')
        return Response.json([
          ['NAME', code, 'state', 'county', 'tract'],
          ['Tract 71', '30', '53', '033', year === 2000 ? '0071' : '007100'],
        ]);
      return Response.json([
        ['NAME', code, 'GEO_ID', 'state', 'place'],
        ['Ridgefield', String(estimate), '1600000US5358410', '53', '58410'],
      ]);
    });
    const place = { dataset, year, geography_level: 'place', geography_fips: '5358410' };
    const result = await runToolContract(censusQueryData, {
      ...place,
      variables: [`group(${group})`, 'GEO_ID'],
    });
    expect(result.structuredContent).toMatchObject({
      rows: [
        {
          geography_name: 'Ridgefield',
          geography_geoid: '5358410',
          variables: { [code]: { estimate }, GEO_ID: { value: '1600000US5358410' } },
        },
      ],
    });
    expect(JSON.stringify(result.content)).toContain('1600000US5358410');
    expect(calls.at(-1)?.pathname).toBe(`/data/${year}/${dataset}`);
    expect(calls.at(-1)?.searchParams.get('get')).toContain(`group(${group})`);
    const bad = await runToolContract(censusQueryData, { ...place, group: wrong });
    expect(bad.structuredContent).toMatchObject({
      error: { data: { reason: 'variable_not_found', group: wrong } },
    });
    const collection = await runToolContract(censusQueryData, {
      dataset,
      year,
      variables: [code],
      ucgid: 'pseudo(0400000US53$1600000)',
    });
    expect(collection.structuredContent).toMatchObject({
      rows: [{ geography_fips: '58410', geography_geoid: '5358410' }],
    });
    const comparison = await runToolContract(censusCompareGeographies, {
      dataset,
      year,
      variables: [code],
      geography_level: 'tract',
      within: '53',
      within_county: '033',
      geographies: [year === 2000 ? '530330071' : '53033007100'],
    });
    expect(comparison.structuredContent).toMatchObject({
      rows: [
        {
          geography_fips: year === 2000 ? '0071' : '007100',
          geography_geoid: '53033007100',
          rank: 1,
        },
      ],
    });
    expect(JSON.stringify(comparison.content)).toContain('53033007100');
  },
);

it('rejects the missing SF3 vintage before a network request', async () => {
  initVariableCacheService();
  const result = await runToolContract(censusQueryData, {
    dataset: 'SF3',
    year: 2010,
    variables: ['P053001'],
    geography_level: 'state',
    geography_fips: '53',
  });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'year_not_available', availableYears: [2000] } },
  });
  expect(JSON.stringify(result.content)).toContain('2000');
});

it.each([
  [
    'census_query_data on dec/dp DP1_0073C',
    () =>
      runToolContract(censusQueryData, {
        dataset: 'dec/dp',
        year: 2020,
        variables: ['DP1_0073C'],
        geography_level: 'county',
        geography_fips: '033',
        parent_fips: '53',
      }),
    'DP1_0073C',
    'DP1_0073CA',
  ],
  [
    'census_compare_geographies on dec/dhc P13_001N',
    () =>
      runToolContract(censusCompareGeographies, {
        dataset: 'dec/dhc',
        year: 2020,
        variables: ['P13_001N'],
        geography_level: 'county',
        within: '53',
      }),
    'P13_001N',
    'P13_001NA',
  ],
] as const)(
  'recovers from two pre-header stalls on widened decennial medians in %s (#225)',
  async (_label, runTool, code, annotation) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    initCensusApiService();
    initVariableCacheService();
    vi.stubEnv('CENSUS_API_KEY', 'fake');

    let dataAttempts = 0;
    vi.stubGlobal('fetch', (rawUrl: string | URL, init?: RequestInit) => {
      const url = new URL(String(rawUrl));
      if (url.pathname.endsWith('/geography.json')) {
        return Promise.resolve(
          Response.json({
            fips: [
              {
                name: 'county',
                geoLevelDisplay: '050',
                requires: ['state'],
                wildcard: ['state'],
                optionalWithWCFor: 'state',
              },
            ],
          }),
        );
      }
      if (url.pathname.endsWith('/variables.json')) {
        return Promise.resolve(
          Response.json({
            variables: {
              [code]: {
                label: 'Count!!MEDIAN AGE BY SEX!!Both sexes',
                concept: 'MEDIAN AGE BY SEX',
                predicateType: 'float',
                group: code.split('_')[0],
                attributes: annotation,
              },
            },
          }),
        );
      }
      dataAttempts += 1;
      if (dataAttempts <= 2) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return Promise.resolve(
        Response.json([
          ['NAME', code, annotation, 'state', 'county'],
          ['King County, Washington', '36.9', null, '53', '033'],
        ]),
      );
    });

    const pending = runTool();
    await vi.advanceTimersByTimeAsync(33_000);
    const result = await pending;

    expect(dataAttempts).toBe(3);
    expect(result.structuredContent).toMatchObject({
      rows: [
        {
          geography_geoid: '53033',
          geography_name: 'King County, Washington',
          variables: { [code]: { estimate: 36.9, suppressed: false } },
        },
      ],
    });
    expect(JSON.stringify(result.content)).toContain('36.9');
    expect(vi.getTimerCount()).toBe(0);
  },
);
