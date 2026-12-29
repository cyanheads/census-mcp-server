/**
 * @fileoverview Annual estimate series through the query and discovery contracts.
 * @module tests/tools/census-estimate-series.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusListGeographies } from '@/mcp-server/tools/definitions/census-list-geographies.tool.js';
import { censusListPredicateValues } from '@/mcp-server/tools/definitions/census-list-predicate-values.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

const saipe = 'timeseries/poverty/saipe';
const districts = `${saipe}/schdist`;
const sahie = 'timeseries/healthins/sahie';
const county = {
  dataset: saipe,
  geography_level: 'county',
  geography_fips: '53023',
  variables: ['SAEMHI_PT'],
};
let calls: URL[];
beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  vi.stubEnv('CENSUS_API_KEY', 'fake');
  calls = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    const { pathname, searchParams } = url;
    if (pathname.endsWith('/geography.json'))
      return Response.json({
        fips: [
          { name: 'county', geoLevelDisplay: '050', requires: ['state'] },
          { name: 'school district (unified)', geoLevelDisplay: '970', requires: ['state'] },
          {
            name: 'school district administrative area',
            geoLevelDisplay: '980',
            requires: ['state'],
          },
        ],
      });
    if (pathname.endsWith('/variables.json'))
      return Response.json({
        variables: {
          time: { required: 'true', predicateType: 'datetime' },
          YEAR: {
            label: 'Estimate Year',
            predicateType: 'int',
            values: { item: { 2021: '2021' } },
          },
          SAEMHI_PT: { label: 'Median Household Income Estimate', predicateType: 'int' },
          ...(pathname.includes(sahie) && {
            PCTUI_PT: { label: 'Percent uninsured', predicateType: 'float' },
            PCTUI_MOE: { label: 'Margin of Error', predicateType: 'string' },
            AGECAT: { label: 'Age', required: 'default displayed' },
            AGE_DESC: { label: 'Age description' },
            SEXCAT: { label: 'Sex', required: 'default displayed' },
            SEX_DESC: { label: 'Sex description' },
          }),
        },
      });
    if (pathname.endsWith(districts))
      return Response.json([
        ['SD_NAME', 'YEAR', 'state', 'school district (unified)'],
        ['Enumclaw', '2025', '53', '00001'],
      ]);
    if (pathname.endsWith(sahie)) {
      if (searchParams.get('AGECAT') === '99') return new Response(null, { status: 204 });
      return Response.json([
        [
          'NAME',
          'PCTUI_PT',
          'PCTUI_MOE',
          'AGE_DESC',
          'SEX_DESC',
          'SEXCAT',
          'YEAR',
          'state',
          'county',
        ],
        ['Garfield', '7.3', '2.2', 'Under 65 years', 'Both Sexes', '0', '2024', '53', '023'],
      ]);
    }
    const years = searchParams.getAll('YEAR');
    return Response.json([
      ['NAME', 'SAEMHI_PT', 'YEAR', 'state', 'county'],
      ...(years.length ? years : ['1989', '2025']).map((year) => [
        'Garfield',
        '70689',
        year,
        '53',
        '023',
      ]),
    ]);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('defaults to the latest estimate and uses the unversioned dataset path', async () => {
  const result = await runToolContract(censusQueryData, county);
  expect(result.structuredContent).toMatchObject({
    rows: [
      {
        geography_geoid: '53023',
        record: { YEAR: { code: '2025' } },
        variables: { SAEMHI_PT: { estimate: 70689 } },
      },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('YEAR 2025');
  expect(calls.every((url) => url.pathname.startsWith(`/data/${saipe}`))).toBe(true);
  expect(calls.at(-1)?.searchParams.getAll('YEAR')).toEqual(['2025']);
});

it('repeats listed years and enumerates by selecting YEAR without a wildcard', async () => {
  const result = await runToolContract(censusQueryData, {
    ...county,
    predicates: { year: ['2010', '2024'] },
  });
  expect(calls.at(-1)?.searchParams.getAll('YEAR')).toEqual(['2010', '2024']);
  expect(result.structuredContent).toMatchObject({
    rows: [{ record: { YEAR: { code: '2010' } } }, { record: { YEAR: { code: '2024' } } }],
  });
  const all = await runToolContract(censusQueryData, { ...county, variables: ['YEAR'] });
  expect(calls.at(-1)?.searchParams.has('YEAR')).toBe(false);
  expect(JSON.stringify(all.content)).toContain('YEAR 1989');
});

it('labels SAHIE defaults and breakdowns and reads string-typed margins as measures', async () => {
  const result = await runToolContract(censusQueryData, {
    ...county,
    dataset: sahie,
    variables: ['PCTUI_PT', 'PCTUI_MOE'],
    predicates: { SEXCAT: '*' },
  });
  expect(result.structuredContent).toMatchObject({
    rows: [
      {
        applied_filters: { AGECAT: 'Under 65 years' },
        record: { SEXCAT: { label: 'Both Sexes' }, YEAR: { code: '2024' } },
        variables: { PCTUI_MOE: { estimate: 2.2 } },
      },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('Both Sexes');
  expect(calls.at(-1)?.searchParams.get('get')?.split(',')).toEqual(
    expect.arrayContaining(['AGE_DESC', 'SEX_DESC']),
  );
});

it('uses the district name and treats 2025 as a valid year despite the older dictionary', async () => {
  const result = await runToolContract(censusQueryData, {
    dataset: districts,
    variables: ['SD_NAME'],
    geography_level: 'school district (unified)',
    geography_fips: '5300001',
  });
  expect(result.structuredContent).toMatchObject({
    rows: [
      { geography_name: 'Enumclaw, Washington', variables: { SD_NAME: { value: 'Enumclaw' } } },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('Enumclaw, Washington');
  expect(calls.at(-1)?.searchParams.get('get')?.split(',')).toEqual(['SD_NAME', 'YEAR']);
  const list = await runToolContract(censusListPredicateValues, {
    dataset: districts,
    predicate: 'YEAR',
    query: '2025',
  });
  expect(list.structuredContent).toMatchObject({ values: [{ code: '2025' }] });
  expect(JSON.stringify(list.content)).toContain('2025');
});

it('lists administrative areas starting in 2021 even when years share geography.json', async () => {
  for (const year of [2021, 2020]) {
    const result = await runToolContract(censusListGeographies, { dataset: districts, year });
    expect(JSON.stringify(result.content).includes('school district administrative area')).toBe(
      year === 2021,
    );
    expect(
      JSON.stringify(result.structuredContent).includes('school district administrative area'),
    ).toBe(year === 2021);
  }
});

it.each([
  [{ year: 2024, predicates: { year: '2023' } }, 'invalid_year_selector'],
  [{ predicates: { YEAR: '*' } }, 'invalid_year_selector'],
  [{ predicates: { YEAR: ['1989', '1994'] } }, 'year_not_available'],
  [{ dataset: districts, year: 1998 }, 'year_not_available'],
  [{ dataset: sahie, year: 2025 }, 'year_not_available'],
] as const)(
  'rejects invalid estimate selectors %j before fetching metadata',
  async (extra, reason) => {
    const result = await runToolContract(censusQueryData, { ...county, ...extra });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.any(String) } } },
    });
    expect(JSON.stringify(result.content)).toContain('Recovery');
    expect(calls).toHaveLength(0);
  },
);

it('limits comparison to one selected year and labels the ranking', async () => {
  const input = {
    dataset: saipe,
    geography_level: 'county',
    within: '53',
    variables: ['SAEMHI_PT'],
    predicates: { year: '2010' },
  };
  const result = await runToolContract(censusCompareGeographies, input);
  expect(result.structuredContent).toMatchObject({
    year: 2010,
    rows: [{ rank: 1, geography_name: 'Garfield, Washington', record: { YEAR: { code: '2010' } } }],
  });
  expect(JSON.stringify(result.content)).toContain('YEAR 2010');
  expect(JSON.stringify(result.content)).toContain('Garfield, Washington');
  const ambiguous = await runToolContract(censusCompareGeographies, {
    ...input,
    predicates: {},
    variables: ['SAEMHI_PT', 'YEAR'],
  });
  expect(ambiguous.structuredContent).toMatchObject({
    error: { data: { reason: 'ambiguous_rows' } },
  });
});

it('rejects unsupported scope and groups and preserves empty publication results', async () => {
  const collection = await runToolContract(censusQueryData, {
    dataset: saipe,
    variables: county.variables,
    ucgid: 'pseudo(0400000US53$0500000)',
  });
  expect(collection.structuredContent).toMatchObject({
    error: { data: { reason: 'ucgid_not_supported' } },
  });
  const group = await runToolContract(censusQueryData, { ...county, group: 'P013' });
  expect(group.structuredContent).toMatchObject({
    error: { data: { reason: 'group_not_supported' } },
  });
  const empty = await runToolContract(censusQueryData, {
    ...county,
    dataset: sahie,
    variables: ['PCTUI_PT'],
    predicates: { AGECAT: '99' },
  });
  expect(empty.structuredContent).toMatchObject({ error: { data: { reason: 'no_data' } } });
});

it('pages actual estimate years without using a stale dictionary or the wildcard endpoint', async () => {
  const input = { dataset: saipe, predicate: 'YEAR', limit: 2 };
  const first = await runToolContract(censusListPredicateValues, input);
  expect(first.structuredContent).toMatchObject({
    source: 'dataset_catalog',
    values: [{ code: '1989' }, { code: '1993' }],
    nextOffset: 2,
    totalCount: 33,
  });
  const past = await runToolContract(censusListPredicateValues, { ...input, offset: 33 });
  expect(past.structuredContent).toMatchObject({ values: [], totalCount: 33, truncated: false });
  expect(calls.map((url) => url.pathname)).toEqual([
    '/data/timeseries/poverty/saipe/variables.json',
  ]);
});
