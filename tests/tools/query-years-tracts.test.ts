/**
 * @fileoverview Query contract across vintages and tract boundaries.
 * @module tests/tools/query-years-tracts.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

vi.mock('@/config/server-config.js', () => ({
  activeDiscoveryConfig: () => ({
    variableCacheTtlHours: 24,
    clampLimits: true,
    predicateLists: true,
    shortTractFips: true,
  }),
  getDiscoveryConfig: () => ({ variableCacheTtlHours: 24, clampLimits: true }),
  getServerConfig: () => ({ variableCacheTtlHours: 24, censusApiKey: 'test-key' }),
}));

const tract = {
  geography_level: 'tract',
  geography_fips: '53033007101',
  variables: ['B01003_001E'],
};
const survey = {
  dataset: 'acs/acs5/subject',
  geography_level: 'county',
  geography_fips: '53033',
  variables: ['S2701_C05_001E', 'S1701_C03_001E'],
};
const files: string[] = [];
const dataCalls: URL[] = [];
const headers = 'GEOID_TRACT_20|GEOID_TRACT_10|AREALAND_TRACT_20|AREALAND_TRACT_10|AREALAND_PART';
beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  files.length = 0;
  dataCalls.length = 0;
  vi.stubGlobal('fetch', async (input: URL | string) => {
    const url = new URL(input);
    if (url.hostname === 'www2.census.gov') {
      files.push(url.pathname);
      if (url.pathname.endsWith('st06.txt')) return new Response('not found', { status: 404 });
      return new Response(
        [
          headers,
          '53033007101|53033007100|574|1000|574',
          '53033007102|53033007100|426|1000|426',
        ].join('\r\n'),
      );
    }
    const year = Number(url.pathname.split('/')[2]);
    if (url.pathname.endsWith('/geography.json'))
      return Response.json({
        fips: [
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
        ],
      });
    if (url.pathname.endsWith('/variables.json'))
      return Response.json({
        variables: {
          B01003_001E: {
            label: 'Population',
            predicateType: 'int',
            group: year === 2016 ? 'N/A' : 'B01003',
          },
          ucgid: { label: 'Census geographies' },
          YEAR: { label: 'Year', predicateType: 'int' },
          ...(url.pathname.includes('pep/charv') && {
            MONTH: {
              label: 'Month',
              attributes: 'MONTH_DESC',
              predicateType: 'int',
              values: { item: { '4': 'April', '7': 'July' } },
            },
            POP: { label: 'Population', predicateType: 'int' },
          }),
          SAEMHI_PT: { label: 'Income', predicateType: 'int' },
          B19013_001E: {
            label: `Income (in ${year} inflation-adjusted dollars)`,
            predicateType: 'int',
          },
          S2701_C05_001E: {
            label: year === 2014 ? 'Percent Insured' : 'Percent Uninsured',
            predicateType: 'float',
          },
          S1701_C03_001E: {
            label:
              year === 2014
                ? 'Estimate!!Percent below poverty level'
                : 'Percent below poverty level!!Estimate',
            predicateType: 'float',
          },
        },
      });
    if (url.pathname.endsWith('.json')) return new Response(null, { status: 404 });
    dataCalls.push(url);
    if (url.searchParams.get('for') === 'tract:*')
      return Response.json([
        ['NAME', 'B01003_001E', 'state', 'county', 'tract'],
        ...Array.from({ length: 42 }, (_, i) => [
          'Seattle',
          '123',
          '53',
          '033',
          String(i).padStart(6, '0'),
        ]),
      ]);
    if (url.pathname.endsWith('/saipe'))
      return Response.json([
        ['NAME', 'SAEMHI_PT', 'YEAR', 'state', 'county'],
        ['King', '100', '2024', '53', '033'],
        ['King', '50', '2014', '53', '033'],
      ]);
    if (url.pathname.endsWith('/pep/charv'))
      return Response.json([
        ['NAME', 'POP', 'YEAR', 'MONTH', 'MONTH_DESC', 'state', 'county'],
        ['King', '1500', '2020', '7', 'July', '53', '033'],
        ['King', '1400', '2020', '4', 'April', '53', '033'],
      ]);
    if (year === 2017)
      return new Response("error: unknown variable 'S2701_C05_001E'", { status: 400 });
    if (year === 2015) return new Response(null, { status: 403 });
    if (year === 2019) return new Response(null, { status: 204 });
    if (url.searchParams.has('ucgid'))
      return Response.json([
        ['NAME', 'B01003_001E', 'ucgid'],
        ['Seattle', '3104', year < 2020 ? '1400000US53033007100' : '1400000US53033007101'],
      ]);
    if (url.searchParams.get('in')?.includes('state:06'))
      return Response.json([
        ['NAME', 'B01003_001E', 'state', 'county', 'tract'],
        ['CA', '123', '06', '001', '000100'],
      ]);
    if (url.pathname.endsWith('/subject'))
      return Response.json([
        ['NAME', ...survey.variables, 'state', 'county'],
        ['King', year === 2014 ? '88.9' : '5.2', '13.4', '53', '033'],
      ]);
    return Response.json([
      ['NAME', 'B01003_001E', 'state', 'county', 'tract'],
      ['Seattle', '3104', '53', '033', year >= 2020 ? '007101' : '007100'],
    ]);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n');

it('preserves scalar shape and avoids relationship files by default', async () => {
  const r = await runToolContract(censusQueryData, { ...tract, year: 2024 });
  expect(r.structuredContent).toMatchObject({
    year: 2024,
    totalCount: 1,
    rows: [{ geography_geoid: '53033007101' }],
  });
  expect(r.structuredContent).not.toHaveProperty('years');
  expect(r.structuredContent).not.toHaveProperty('rows.0.year');
  expect(files).toEqual([]);
});
it('adds the predecessor to the existing 2010-vintage recovery', async () => {
  const r = await runToolContract(censusQueryData, { ...tract, year: 2019 });
  expect(r.structuredContent).toMatchObject({
    error: {
      data: { reason: 'no_data', recovery: { hint: expect.stringContaining('53033007100') } },
    },
  });
  expect(text(r)).toContain('53033007100');
  expect(text(r)).toContain('2010 Census');
});
it('matches both directions over one state file', async () => {
  const r = await runToolContract(censusQueryData, { ...tract, year: 2024, tract_match: true });
  expect(r.structuredContent).toMatchObject({
    rows: [
      {
        tract_match: [
          { geoid: '53033007100', percent_of_this_tract: 100, percent_of_that_tract: 57.4 },
        ],
      },
    ],
  });
  expect(text(r)).toContain('53033007100');
  expect(text(r)).toContain('57.4%');
  const before = await runToolContract(censusQueryData, {
    ...tract,
    geography_fips: '53033007100',
    year: 2018,
    tract_match: true,
  });
  expect(before.structuredContent).toMatchObject({
    rows: [
      {
        tract_match: [
          { geoid: '53033007101', percent_of_this_tract: 57.4 },
          { geoid: '53033007102', percent_of_this_tract: 42.6 },
        ],
      },
    ],
  });
  expect(files.length).toBeLessThanOrEqual(1);
});
it('pages the ordered union once and compares labels independently of paging', async () => {
  const input = { ...survey, years: [2024, 2014, 2014], limit: 1 };
  const first = await runToolContract(censusQueryData, input);
  const second = await runToolContract(censusQueryData, { ...input, offset: 1 });
  const past = await runToolContract(censusQueryData, { ...input, offset: 2 });
  for (const r of [first, second, past]) {
    expect(r.structuredContent).toMatchObject({
      years: [2014, 2024],
      year: 2024,
      totalCount: 2,
      variable_labels: { S2701_C05_001E: 'Percent Uninsured' },
      variable_labels_by_year: {
        S2701_C05_001E: { 2014: 'Percent Insured', 2024: 'Percent Uninsured' },
      },
      notice: expect.stringContaining('S2701_C05_001E'),
    });
    expect(r.structuredContent).not.toHaveProperty('variable_labels_by_year.S1701_C03_001E');
    expect(text(r)).toContain('Percent Insured');
    expect(text(r)).toContain('Percent Uninsured');
  }
  expect(first.structuredContent).toMatchObject({ nextOffset: 1, rows: [{ year: 2014 }] });
  expect(second.structuredContent).toMatchObject({ truncated: false, rows: [{ year: 2024 }] });
  expect(past.structuredContent).toMatchObject({ truncated: false, rows: [] });
});

it('preserves rows across more than one batch, with a single clamp and offset', async () => {
  const r = await runToolContract(censusQueryData, {
    ...tract,
    geography_fips: '*',
    parent_fips: '53',
    county_fips: '033',
    years: Array.from({ length: 15 }, (_, i) => 2010 + i),
    offset: 42,
    limit: 600,
  });
  expect(r.structuredContent).toMatchObject({
    totalCount: 630,
    totalRows: 500,
    nextOffset: 542,
    truncated: true,
    notice: expect.stringContaining('500'),
  });
  expect(r.structuredContent).toHaveProperty('rows.0.year', 2011);
  expect(r.structuredContent).toHaveProperty('rows.499.year', 2022);
  expect(text(r)).toContain('542');
});

it('keeps estimates beside gaps, including past the end', async () => {
  const r = await runToolContract(censusQueryData, {
    ...survey,
    years: [2001, 2017, 2019, 2024],
    offset: 1,
  });
  expect(r.structuredContent).toMatchObject({
    year: 2024,
    totalCount: 1,
    rows: [],
    years: [2001, 2017, 2019, 2024],
  });
  for (const needle of ['2001', '2017', '2019', 'S2701_C05_001E', 'No data'])
    expect(r.structuredContent).toMatchObject({ notice: expect.stringContaining(needle) });
  expect(text(r)).toContain('2019');
});
it('keeps groups, collection IDs and both directions of land-area overlap', async () => {
  const ucgid = 'pseudo(0500000US53033$1400000)';
  const r = await runToolContract(censusQueryData, {
    group: 'B01003',
    ucgid,
    years: [2016, 2018, 2024],
    tract_match: true,
  });
  expect(r.structuredContent).toMatchObject({
    ucgid,
    totalCount: 2,
    notice: expect.stringContaining('B01003'),
    rows: [
      { year: 2018, tract_match: [{ geoid: '53033007101' }, { geoid: '53033007102' }] },
      { year: 2024, tract_match: [{ geoid: '53033007100' }] },
    ],
  });
  expect(text(r)).toContain('2016');
  expect(text(r)).toContain('53033007100');
});
it('keeps the original estimate or error when the state file is missing', async () => {
  const input = { ...tract, geography_fips: '06001000100', tract_match: true };
  const r = await runToolContract(censusQueryData, { ...input, year: 2024 });
  expect(r.structuredContent).toMatchObject({
    rows: [{ variables: { B01003_001E: { estimate: 123 } } }],
    notice: expect.stringContaining('state 06 unavailable'),
  });
  expect(text(r)).toContain('state 06 unavailable');
  const gap = await runToolContract(censusQueryData, { ...input, year: 2019 });
  expect(gap.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'no_data',
        recovery: { hint: expect.stringContaining('state 06 unavailable') },
      },
    },
  });
  expect(text(gap)).toContain('2010 Census');
});
it('selects estimate years in one request and pages by year', async () => {
  const result = await runToolContract(censusQueryData, {
    ...survey,
    dataset: 'timeseries/poverty/saipe',
    variables: ['SAEMHI_PT'],
    years: [2024, 2014, 2014, 1990],
    limit: 1,
  });
  expect(result.structuredContent).toMatchObject({
    totalCount: 2,
    year: 2024,
    rows: [{ year: 2014, record: { YEAR: { code: '2014' } } }],
    notice: expect.stringContaining('1990'),
  });
  expect(dataCalls).toHaveLength(1);
  expect(dataCalls[0]?.searchParams.getAll('YEAR')).toEqual(['2014', '2024']);
  expect(text(result)).toContain('2014');
  expect(text(result)).toContain('1990, 2014, 2024');
});
it('keeps repeated records and the estimate year independent of the vintage', async () => {
  const r = await runToolContract(censusQueryData, {
    ...survey,
    dataset: 'pep/charv',
    variables: ['POP'],
    predicates: { YEAR: ['2020'] },
    years: [2025, 2023],
    offset: 1,
    limit: 2,
  });
  expect(r.structuredContent).toMatchObject({
    totalCount: 4,
    nextOffset: 3,
    rows: [
      { year: 2023, record: { YEAR: { code: '2020' }, MONTH: { code: '7' } } },
      { year: 2025, record: { YEAR: { code: '2020' }, MONTH: { code: '4' } } },
    ],
  });
  expect(text(r)).toContain('2020');
});
it('preserves every reason and year if no year succeeds', async () => {
  const r = await runToolContract(censusQueryData, { ...survey, years: [2001, 2017, 2019] });
  expect(r.structuredContent).toMatchObject({ error: { data: { reason: 'variable_not_found' } } });
  for (const year of [2001, 2017, 2019]) expect(text(r)).toContain(String(year));
});
it('ignores changes in the inflation dollar year', async () => {
  const r = await runToolContract(censusQueryData, {
    ...tract,
    variables: ['B19013_001E'],
    years: [2018, 2024],
  });
  expect(r.structuredContent).toMatchObject({
    variable_labels: { B19013_001E: 'Income (in 2024 inflation-adjusted dollars)' },
  });
  expect(r.structuredContent).not.toHaveProperty('variable_labels_by_year');
});
it.each([
  [{ years: [] }, 'invalid_arguments'],
  [{ years: [2014], year: 2014 }, 'invalid_year_selector'],
  [
    { years: [2014], dataset: 'timeseries/poverty/saipe', predicates: { year: '2014' } },
    'invalid_year_selector',
  ],
  [{ years: [2001] }, 'year_not_available'],
  [{ years: [2019] }, 'no_data'],
  [{ years: [2017] }, 'variable_not_found'],
  [{ years: [2014, 2015] }, 'upstream_error'],
  [{ years: [2014, 2018], predicates: { BAD: '1' } }, 'predicate_not_supported'],
] as const)('retains typed errors on %j', async (args, reason) => {
  const r = await runToolContract(censusQueryData, { ...survey, ...args, years: [...args.years] });
  expect(r.structuredContent).toMatchObject({ error: { data: { reason } } });
  expect(text(r)).toContain(reason);
});
