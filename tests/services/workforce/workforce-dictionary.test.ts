/**
 * @fileoverview How a Quarterly Workforce Indicators call is read against its dictionary: spelling,
 * dimensions, statuses, periods, geography and the column budget.
 * @module tests/services/workforce/workforce-dictionary.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pageOrder } from '@/mcp-server/tools/query-row-order.js';
import {
  breakdownColumnsFor,
  CensusApiService,
  describeColumnBudget,
  describeColumnLimit,
  getColumnsFor,
  planQueryColumns,
} from '@/services/census-api/census-api-service.js';
import { censusDatasetUrl, isEstimateSeries } from '@/services/variable-cache/estimate-series.js';
import {
  flagColumnsFor,
  selectDataYear,
  VariableCacheService,
} from '@/services/variable-cache/variable-cache-service.js';
import { stubWorkforceUpstream } from '../../helpers/workforce-upstream.js';

const dataset = 'timeseries/qwi/sa';
let cache: VariableCacheService;
let requests: URL[];
const ctx = createMockContext();

beforeEach(() => {
  cache = new VariableCacheService();
  requests = stubWorkforceUpstream(() => new Response(null, { status: 204 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it('shares the versionless endpoint of the annual series but not their YEAR predicate', () => {
  expect(censusDatasetUrl(dataset, 2024)).toBe('https://api.census.gov/data/timeseries/qwi/sa');
  expect(isEstimateSeries(dataset)).toBe(false);
  expect(isEstimateSeries('timeseries/bds')).toBe(true);
  expect(isEstimateSeries('cbp')).toBe(false);
});

it('matches codes and predicates in any case, preferring the spelling with a status column', async () => {
  expect(
    await cache.resolveSpellings(
      ['EMPEND', 'HIRAS', 'HIRNS', 'HIRAENDREPLR', 'NOPE'],
      dataset,
      2025,
      ctx,
    ),
  ).toEqual(['EmpEnd', 'HirAs', 'HirNs', 'HirAEndReplr', 'NOPE']);
  expect(
    await cache.resolvePredicates(
      { INDUSTRY: '722', Quarter: ['1', '4'], TIME: '2025' },
      dataset,
      2025,
      ctx,
    ),
  ).toEqual({ industry: '722', quarter: ['1', '4'], TIME: '2025' });
  expect((await cache.findVariable('OWNERCODE', dataset, 2025, ctx))?.code).toBe('ownercode');
});

it('pairs each measure with its status column', async () => {
  const codes = ['EmpEnd', 'HirAs', 'sEmpEnd', 'industry'];
  const metadata = await cache.lookupVariables(codes, dataset, 2025, ctx);
  expect(flagColumnsFor(codes, metadata)).toEqual({ EmpEnd: 'sEmpEnd', HirAs: 'sHirAs' });
});

it('leaves out of the unset filters what offers no choice, and requests no time column', async () => {
  const check = await cache.checkPredicates({ dataset, year: 2025, supplied: ['industry'] }, ctx);
  expect(check.unknown).toEqual([]);
  expect(check.unset.map(({ code }) => code)).toEqual([
    'agegrp',
    'firmage',
    'firmsize',
    'ownercode',
    'seasonadj',
    'sex',
  ]);
  expect(check.filterDimensions).toContain('race');
  expect(check.filterDimensions).not.toContain('year');
  expect(await cache.getRecordDimensions(dataset, 2025, ctx)).toEqual([]);
});

it('takes the year out of the predicates and normalizes the quarter', () => {
  const predicates = { YEAR: '2019', QUARTER: 'q2', INDUSTRY: '722' };
  expect(selectDataYear(dataset, undefined, predicates, [])).toBe(2019);
  expect(predicates).toEqual({ QUARTER: '2', INDUSTRY: '722' });
  const every = { quarter: '*' };
  expect(selectDataYear(dataset, 2024, every, [])).toBe(2024);
  expect(every).toEqual({});
  expect(selectDataYear(dataset, undefined, {}, ['YEAR'])).toBe(2025);
});

it.each([
  [2024, { YEAR: '2019' }, 'invalid_year_selector'],
  [undefined, { YEAR: '*' }, 'invalid_year_selector'],
  [undefined, { YEAR: ['2019', '2024'] }, 'invalid_year_selector'],
  [undefined, { YEAR: '2026' }, 'year_not_available'],
  [undefined, { QUARTER: '5' }, 'invalid_year_selector'],
])('refuses year %j with predicates %j as %s', (year, predicates, reason) => {
  expect(() => selectDataYear(dataset, year, { ...predicates }, [])).toThrowError(
    expect.objectContaining({ data: expect.objectContaining({ reason }) }),
  );
});

it('asks for one state below the state level, and reads geography.json once for every year', async () => {
  const api = new CensusApiService();
  const check = (geographyLevel: string, parentFips?: string, year = 2025) =>
    api.checkGeography(
      {
        dataset,
        year,
        geographyLevel,
        geographyFips: '*',
        scopeParents: ['state', 'county', 'tract'],
        ...(parentFips && { parentFips }),
      },
      ctx,
    );
  expect(await check('state')).toMatchObject({ status: 'ok' });
  expect(await check('workforce investment area', '22', 1995)).toMatchObject({ status: 'ok' });
  for (const parent of [undefined, '*'])
    expect(await check('workforce investment area', parent)).toMatchObject({
      status: 'parent_required',
      missingParents: ['state'],
    });
  expect(await check('us')).toMatchObject({ status: 'level_not_supported' });
  expect(requests).toHaveLength(1);
});

it('counts a "*" dimension as a required column and adds no name', () => {
  const predicates = { industry: '*', sex: ['1', '2'], quarter: '4' };
  const breakdownColumns = breakdownColumnsFor(dataset, predicates);
  expect(breakdownColumns).toEqual(['industry']);
  expect(breakdownColumnsFor('cbp', { NAICS2017: '*' })).toEqual([]);
  const codes = Array.from({ length: 50 }, (_, i) => `M${i}`);
  expect(getColumnsFor({ dataset, variables: ['EmpEnd'], breakdownColumns })).toEqual([
    'EmpEnd',
    'industry',
  ]);
  const over = planQueryColumns({ dataset, variables: codes, breakdownColumns });
  expect(over).toMatchObject({ status: 'over_limit', maxVariables: 49 });
  if (over.status !== 'over_limit') return;
  expect(describeColumnLimit(50, over)).toBe(
    '50 variable codes requested, but this query can carry at most 49: the Census API accepts 50 columns per request, and this query also sends industry.',
  );
  expect(describeColumnLimit(51, { maxVariables: 50, addedColumns: [] })).toBe(
    '51 variable codes requested, but this query can carry at most 50: the Census API accepts 50 columns per request.',
  );
});

it('says an unchecked status hides a reason, never that a withheld value reads as 0', () => {
  const variables = Array.from({ length: 30 }, (_, i) => `M${i}`);
  const plan = planQueryColumns({
    dataset,
    variables,
    flagColumns: Object.fromEntries(variables.map((code) => [code, `s${code}`])),
  });
  expect(plan).toMatchObject({ status: 'ok', codeRoom: 50, withheldAsNull: true });
  if (plan.status !== 'ok') return;
  expect(plan.uncheckedFlags).toHaveLength(10);
  const notice = describeColumnBudget(plan);
  expect(notice).toContain('a null there comes without its reason');
  expect(notice).not.toContain('reads as 0');
});

it('orders rows by quarter ahead of their categories', () => {
  const row = (quarter: string, agegrp: string) => ({
    geographyFips: '071',
    geographyGeoid: '22071',
    geographyName: 'Orleans Parish, Louisiana',
    variables: {},
    record: {
      quarter: { code: quarter, label: quarter },
      agegrp: { code: agegrp, label: agegrp },
    },
  });
  const rows = [row('2', 'A01'), row('1', 'A02'), row('1', 'A01'), row('2', 'A00')];
  expect(
    pageOrder(rows, undefined, 'desc', []).ordered.map(
      ({ record }) => `${record?.quarter?.code} ${record?.agegrp?.code}`,
    ),
  ).toEqual(['1 A01', '1 A02', '2 A00', '2 A01']);
});
