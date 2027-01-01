/**
 * @fileoverview Multi-year ACS requests across the change in ZCTA hierarchy.
 * @module tests/tools/query-years-zcta.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

vi.mock('@/config/server-config.js', () => ({
  activeDiscoveryConfig: () => ({ clampLimits: true, predicateLists: true, shortTractFips: true }),
  getDiscoveryConfig: () => ({ variableCacheTtlHours: 24 }),
  getServerConfig: () => ({ censusApiKey: 'test-key' }),
}));

const level = 'zip code tabulation area';
const base = {
  dataset: 'acs/acs5',
  geography_level: level,
  geography_fips: '98101',
  variables: ['B01003_001E'],
};
const calls: URL[] = [];
const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n');

beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  calls.length = 0;
  vi.stubGlobal('fetch', async (input: URL | string) => {
    const url = new URL(input);
    const year = Number(url.pathname.split('/')[2]);
    const scoped = year < 2020;
    const state = { requires: ['state'], wildcard: ['state'], optionalWithWCFor: 'state' };
    if (url.pathname.endsWith('/geography.json'))
      return Response.json({
        fips: [
          { name: level, geoLevelDisplay: '860', ...(scoped && state) },
          { name: 'county', geoLevelDisplay: '050', ...state },
        ],
      });
    if (url.pathname.endsWith('/variables.json'))
      return Response.json({
        variables: {
          B01003_001E: { label: 'Estimate!!Total', group: 'B01003', predicateType: 'int' },
          B25064_001E: {
            label: 'Estimate!!Median gross rent',
            concept: 'Median Gross Rent (Dollars)',
            group: 'B25064',
            predicateType: 'int',
          },
        },
      });
    calls.push(url);
    if (year === 2022) return new Response(null, { status: 403 });
    const scope = url.searchParams.get('in');
    if (scope && scope !== 'state:53') return new Response(null, { status: 204 });
    const target = url.searchParams.get('for')?.split(':')[1];
    const codes = ['98101', '98102', '97201'].filter(
      (code) =>
        !(year === 2018 && code === '98102') &&
        !(year === 2019 && code === '98101') &&
        (!scope || code !== '97201') &&
        (target === '*' || target?.split(',').some((part) => part.trim() === code)),
    );
    if (!codes.length) return new Response(null, { status: 204 });
    const rent = url.searchParams.get('get')?.includes('B25064_001E');
    return Response.json([
      ['NAME', rent ? 'B25064_001E' : 'B01003_001E', ...(scoped ? ['state'] : []), level],
      ...codes.map((code) => [
        `ZCTA5 ${code}`,
        rent ? '1200' : scoped ? '11291' : '17153',
        ...(scoped ? [code === '97201' ? '41' : '53'] : []),
        code,
      ]),
    ]);
  });
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  [{ year: 2015 }, 'parent_required', 'set parent_fips'],
  [{ years: [2015], parent_fips: '*' }, 'parent_required', 'set parent_fips'],
  [{ year: 2024, parent_fips: '53' }, 'parent_not_accepted', 'Drop parent_fips'],
  [{ years: [2023, 2024], parent_fips: '53' }, 'parent_not_accepted', 'Drop parent_fips'],
  [
    { years: [2015, 2024], parent_fips: '53', county_fips: '033' },
    'parent_not_accepted',
    'county_fips',
  ],
  [
    { years: [2015, 2024], geography_level: 'county', geography_fips: '033' },
    'parent_required',
    'parent_fips',
  ],
])('preserves invalid scope %j', async (args, reason, hint) => {
  const result = await runToolContract(censusQueryData, { ...base, ...args });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(text(result)).toContain(hint);
  expect(calls).toHaveLength(0);
});

it('keeps national wildcard listings without a state and reports no dollar year inside one vintage', async () => {
  const national = await runToolContract(censusQueryData, {
    ...base,
    years: [2015, 2024],
    geography_fips: '*',
  });
  expect(national.structuredContent).toMatchObject({ totalCount: 6 });
  const single = await runToolContract(censusQueryData, {
    ...base,
    years: [2024],
    variables: ['B25064_001E'],
  });
  expect(single.structuredContent).toMatchObject({ totalCount: 1 });
  expect(text(single)).not.toContain('inflation');
});

const mixed = { ...base, years: [2024, 2015], parent_fips: '53' };
it('carries only matched ZCTAs across the state hierarchy change and pages once', async () => {
  for (const offset of [0, 1, 2, 3, 4]) {
    const result = await runToolContract(censusQueryData, {
      ...mixed,
      parent_fips: 'WA',
      geography_level: 'zcta',
      geography_fips: '98101, 98102,97201',
      offset,
      limit: 1,
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 4,
      rows:
        offset === 4
          ? []
          : [
              {
                year: offset < 2 ? 2015 : 2024,
                geography_fips: offset % 2 === 0 ? '98101' : '98102',
                variables: { B01003_001E: { estimate: offset < 2 ? 11291 : 17153 } },
              },
            ],
      notice: expect.stringContaining('97201'),
    });
    for (const part of ['2015', 'state 53', '2024', 'without parent_fips', '97201']) {
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(part) });
      expect(text(result)).toContain(part);
    }
  }
  for (const call of calls.filter((url) => url.pathname.includes('/2024/'))) {
    expect(call.searchParams.get('for')).toBe(`${level}:98101,98102`);
    expect(call.searchParams.has('in')).toBe(false);
  }
});

it('keeps every year of an explicit ZCTA beyond one batch', async () => {
  const result = await runToolContract(censusQueryData, {
    ...mixed,
    years: [2024, 2015, 2023, 2018, 2017],
    limit: 500,
  });
  expect(result.structuredContent).toMatchObject({
    totalCount: 5,
    rows: [2015, 2017, 2018, 2023, 2024].map((year) => ({ year, geography_fips: '98101' })),
  });
  expect(text(result)).toContain('without parent_fips');
});

it('identifies the union when older ZCTA memberships differ', async () => {
  const result = await runToolContract(censusQueryData, {
    ...mixed,
    years: [2024, 2023, 2019, 2018],
    geography_fips: '98101,98102',
  });
  expect(result.structuredContent).toMatchObject({
    totalCount: 6,
    notice: expect.stringContaining('at least one'),
  });
  expect(text(result)).toContain('at least one');
});

it('propagates a failed data request after confirming the ZCTA', async () => {
  const result = await runToolContract(censusQueryData, { ...mixed, years: [2015, 2022] });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_error', status: 403 } },
  });
  expect(text(result)).toContain('403');
});

it.each([
  [{ parent_fips: undefined }, 2024, 'set parent_fips', 1],
  [{ geography_fips: '*' }, 2015, 'does not accept state', 2],
] as const)('serves only the compatible ZCTA vintage for %j', async (scope, year, hint, count) => {
  const result = await runToolContract(censusQueryData, { ...mixed, ...scope });
  expect(result.structuredContent).toMatchObject({
    totalCount: count,
    year,
    notice: expect.stringContaining(hint),
  });
  expect(text(result)).toContain(hint);
  expect(calls).toHaveLength(1);
});

it('does not advise broadening a scoped listing to recover a missing year', async () => {
  const result = await runToolContract(censusQueryData, { ...mixed, geography_fips: '*' });
  expect(text(result)).not.toContain('Drop parent_fips');
  expect(text(result)).toContain('explicit ZCTA codes');
});

it.each(['41', '99'])('never drops a state with no matching code (%s)', async (parent_fips) => {
  const result = await runToolContract(censusQueryData, { ...mixed, parent_fips });
  expect(result.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'parent_not_accepted',
        recovery: { hint: expect.stringContaining('Check the ZCTA') },
      },
    },
  });
  expect(text(result)).toContain('Check the ZCTA');
  expect(text(result)).not.toContain('Drop parent_fips');
  expect(calls.every((url) => url.searchParams.has('in'))).toBe(true);
});

it('warns about undated rent even off the page', async () => {
  const result = await runToolContract(censusQueryData, {
    ...base,
    variables: ['B25064_001E'],
    years: [2023, 2024],
    offset: 2,
  });
  expect(result.structuredContent).toMatchObject({
    rows: [],
    notice: expect.stringContaining('B25064_001E (2023, 2024)'),
  });
  expect(text(result)).toContain('include inflation');
});
