/**
 * @fileoverview BDS year, industry and flag semantics through the data and discovery tools.
 * @module tests/tools/census-bds.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusListPredicateValues } from '@/mcp-server/tools/definitions/census-list-predicate-values.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

const dataset = 'timeseries/bds';
const county = {
  dataset,
  geography_level: 'county',
  geography_fips: '53033',
  variables: ['ESTAB'],
};
const calls: URLSearchParams[] = [];
const dimension = { required: 'default displayed', predicateType: 'string' };

beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  calls.length = 0;
  vi.stubEnv('CENSUS_API_KEY', 'fake');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const { pathname, searchParams: params } = new URL(String(input));
    if (pathname === '/data/timeseries/bds/geography.json')
      return Response.json({
        fips: [{ name: 'county', geoLevelDisplay: '050', requires: ['state'] }],
      });
    if (pathname === '/data/timeseries/bds/variables.json')
      return Response.json({
        variables: {
          time: { required: 'true', predicateType: 'datetime' },
          YEAR: { ...dimension, label: 'Year' },
          NAICS: { ...dimension, label: '2017 NAICS Code', attributes: 'NAICS_LABEL' },
          FAGE: { ...dimension, label: 'Firm age code', attributes: 'FAGE_LABEL' },
          METRO: { label: 'Metro', predicateType: 'string', attributes: 'METRO_LABEL' },
          ESTAB: { label: 'Establishments', predicateType: 'int', attributes: 'ESTAB_F' },
          ESTABS_ENTRY_RATE: {
            label: 'Entry rate',
            predicateType: 'float',
            attributes: 'ESTABS_ENTRY_RATE_F',
          },
        },
      });
    expect(pathname).toBe('/data/timeseries/bds');
    calls.push(params);
    if (/^(?:31|\d{3,})$/.test(params.get('NAICS') ?? ''))
      return new Response(null, { status: 204 });
    if (params.get('METRO') === '*')
      return Response.json([
        ['METRO_LABEL', 'METRO', 'YEAR', 'us'],
        ['Total', 'A', '2023', '1'],
      ]);
    if (params.get('FAGE') === '*' && params.get('for') === 'us:1')
      return Response.json([
        ['FAGE_LABEL', 'FAGE', 'NAICS', 'YEAR', 'us'],
        ['Total', '001', '72', '2023', '1'],
        ['0 years', '010', '72', '2023', '1'],
      ]);
    const header = [...(params.get('get')?.split(',') ?? []), 'state', 'county'];
    if (!header.includes('YEAR')) header.push('YEAR');
    const row = (fields: Record<string, string>) => {
      const cells = new Map(
        Object.entries({
          METRO: 'A',
          METRO_LABEL: 'Total',
          NAICS_LABEL: 'Total for all sectors',
          FAGE_LABEL: 'Total',
          YEAR: '2023',
          state: '20',
          ...fields,
        }),
      );
      return header.map((key) => cells.get(key) ?? null);
    };
    if (params.get('in') === 'state:20')
      return Response.json([
        header,
        row({
          NAME: 'Hodgeman',
          county: '083',
          ESTABS_ENTRY_RATE: '0.000',
          ESTABS_ENTRY_RATE_F: 'D',
        }),
        row({ NAME: 'Greeley', county: '071', ESTABS_ENTRY_RATE: '22.222' }),
        row({ NAME: 'Lane', county: '101', ESTABS_ENTRY_RATE: '15.385' }),
      ]);
    if (params.get('FAGE') === '*') {
      header.push('FAGE');
      return Response.json([
        header,
        ...(
          [
            ['2023', '010', '4085'],
            ['2022', '001', '62381'],
            ['2023', '001', '62364'],
            ['2022', '010', '4090'],
          ] as const
        ).map(([YEAR, FAGE, ESTAB]) =>
          row({
            NAME: 'King',
            state: '53',
            county: '033',
            YEAR,
            FAGE,
            ESTAB,
            FAGE_LABEL: FAGE === '001' ? 'Total' : '0 years',
          }),
        ),
      ]);
    }
    const years = params.getAll('YEAR');
    return Response.json([
      header,
      ...(years.length ? years : ['1978', '2022', '2023']).map((YEAR) =>
        row({
          NAME: 'King',
          state: '53',
          county: '033',
          YEAR,
          ESTAB: YEAR === '1978' ? '29786' : YEAR === '2022' ? '62381' : '62364',
        }),
      ),
    ]);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('labels the default year and totals even though BDS marks YEAR as default displayed', async () => {
  const result = await runToolContract(censusQueryData, county);
  expect(calls[0]?.getAll('YEAR')).toEqual(['2023']);
  expect(result.structuredContent).toMatchObject({
    year: 2023,
    rows: [
      {
        record: { YEAR: { code: '2023' }, METRO: { code: 'A' } },
        applied_filters: { NAICS: 'Total for all sectors', FAGE: 'Total' },
        variables: { ESTAB: { estimate: 62364 } },
      },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('YEAR 2023');
  expect(JSON.stringify(result.content)).toContain('Total for all sectors');
});

it('repeats selected years, enumerates via get=YEAR and discovers the complete year range', async () => {
  const result = await runToolContract(censusQueryData, { ...county, years: [2023, 2022] });
  expect(calls[0]?.getAll('YEAR')).toEqual(['2022', '2023']);
  expect(result.structuredContent).toMatchObject({ rows: [{ year: 2022 }, { year: 2023 }] });
  const all = await runToolContract(censusQueryData, { ...county, variables: ['ESTAB', 'YEAR'] });
  expect(calls[1]?.has('YEAR')).toBe(false);
  expect(JSON.stringify(all.content)).toContain('YEAR 1978');
  const years = await runToolContract(censusListPredicateValues, {
    dataset,
    predicate: 'YEAR',
    offset: 45,
  });
  expect(years.structuredContent).toMatchObject({ totalCount: 46, values: [{ code: '2023' }] });
});

it.each([
  { years: [2023, 2022], predicates: { FAGE: '*' } },
  { predicates: { FAGE: '*', YEAR: ['2023', '2022'] } },
  { variables: ['ESTAB', 'YEAR'], predicates: { FAGE: '*' } },
])('sorts a breakdown within each estimate year using %j', async (selectors) => {
  const result = await runToolContract(censusQueryData, {
    ...county,
    ...selectors,
    sort_by: 'ESTAB',
  });
  expect(result.structuredContent).toMatchObject({
    rows: [
      { record: { YEAR: { code: '2022' }, FAGE: { code: '001' } } },
      { record: { YEAR: { code: '2022' }, FAGE: { code: '010' } } },
      { record: { YEAR: { code: '2023' }, FAGE: { code: '001' } } },
      { record: { YEAR: { code: '2023' }, FAGE: { code: '010' } } },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('ESTAB descending');
});

it.each(['asc', 'desc'] as const)(
  'orders numeric rates %s before D-flagged zeroes',
  async (sort_dir) => {
    const result = await runToolContract(censusCompareGeographies, {
      dataset,
      geography_level: 'county',
      within: '20',
      variables: ['ESTABS_ENTRY_RATE'],
      sort_dir,
    });
    expect(result.structuredContent).toMatchObject({
      rows: [
        {
          geography_name: sort_dir === 'asc' ? 'Lane' : 'Greeley',
          record: { YEAR: { code: '2023' } },
        },
        { rank: 2 },
        {
          geography_name: 'Hodgeman',
          variables: {
            ESTABS_ENTRY_RATE: { estimate: null, suppressed: true, flag: { code: 'D' } },
          },
        },
      ],
    });
    expect(JSON.stringify(result.content)).toContain('Withheld');
  },
);

it('does not infer an industry-specific classification from a single METRO record', async () => {
  const result = await runToolContract(censusListPredicateValues, { dataset, predicate: 'METRO' });
  expect(result.structuredContent).toMatchObject({
    values: [{ code: 'A', label: 'Total' }],
    notice: expect.not.stringContaining('within_naics'),
  });
  expect(JSON.stringify(result.content)).not.toContain('within_naics');
});

it('scopes live age enumeration with bare NAICS and gives a range correction on no_data', async () => {
  const ages = await runToolContract(censusListPredicateValues, {
    dataset,
    predicate: 'FAGE',
    within_naics: '72',
  });
  expect(calls[0]?.get('NAICS')).toBe('72');
  expect(ages.structuredContent).toMatchObject({ values: [{ code: '001' }, { code: '010' }] });
  expect(JSON.stringify(ages.content)).toContain('NAICS=72');
  const empty = await runToolContract(censusQueryData, { ...county, predicates: { NAICS: '31' } });
  expect(empty.structuredContent).toMatchObject({ error: { data: { reason: 'no_data' } } });
  expect(JSON.stringify(empty.content)).toContain('31-33');
});

it.each([
  ['722', '72'],
  ['311', '31-33'],
  ['441', '44-45'],
  ['4841', '48-49'],
])('names the published sector for %s below the national level', async (industry, sector) => {
  const result = await runToolContract(censusQueryData, {
    ...county,
    predicates: { NAICS: industry },
  });
  expect(result.structuredContent).toMatchObject({
    error: {
      data: { reason: 'no_data', recovery: { hint: expect.stringContaining(`"${sector}"`) } },
    },
  });
  expect(JSON.stringify(result.content)).toContain('whole US');
});
