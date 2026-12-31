/**
 * @fileoverview Notices that a newer population release revises a result, by dataset, level and
 * vintage, and on both surfaces of both data tools.
 * @module tests/tools/file-sources.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { releaseNotices } from '@/mcp-server/tools/file-sources.js';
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

const NEWER_SERIES =
  'The 2025 release revises these estimates. Use year 2025 for the revised series.';
const NEWER_TOTALS =
  'The 2026 release revises the population totals at this level. pep/components year 2026 has them, without age, sex, race or Hispanic origin detail.';
const METRO = 'metropolitan statistical area/micropolitan statistical area';

describe('releaseNotices (#207)', () => {
  it.each([
    ['pep/charv', 2023, 'us', [NEWER_SERIES, NEWER_TOTALS]],
    ['pep/charv', 2023, 'region', [NEWER_SERIES, NEWER_TOTALS]],
    ['pep/charv', 2023, 'state', [NEWER_SERIES, NEWER_TOTALS]],
    ['pep/charv', 2023, 'county', [NEWER_SERIES]],
    ['pep/charv', 2023, METRO, [NEWER_SERIES]],
    ['pep/charv', 2025, 'us', [NEWER_TOTALS]],
    ['pep/charv', 2025, 'region', [NEWER_TOTALS]],
    ['pep/charv', 2025, 'state', [NEWER_TOTALS]],
    ['pep/charv', 2025, 'county', []],
    ['pep/charv', 2025, METRO, []],
    ['pep/charv', 2025, 'metropolitan division', []],
    ['pep/charv', 2025, 'combined statistical area', []],
    [
      'pep/components',
      2025,
      'state',
      ['The 2026 release revises the 2025 state figures. Use year 2026 for the revised series.'],
    ],
    ['pep/components', 2025, 'county', []],
    ['pep/components', 2026, 'state', []],
    ['pep/subcounty', 2010, 'state', []],
    ['pep/subcounty', 2020, 'place', []],
  ])('%s %i at %s', (dataset, year, level, notices) => {
    expect(releaseNotices(undefined, dataset, level, year)).toEqual(notices);
  });

  it('keeps the months a year-to-date permit file covers', () => {
    const permits = {
      publisher: 'U.S. Census Bureau',
      url: 'https://www2.census.gov/x',
      year: 2026,
    } as const;
    expect(
      releaseNotices(
        [{ ...permits, period: 'year_to_date', last_month: '2026-06' }],
        'bps',
        'state',
        2026,
      ),
    ).toEqual([
      'Year-to-date permit totals cover January–June 2026. Annual totals cover the full year and may include revisions.',
    ]);
    expect(
      releaseNotices(
        [{ ...permits, year: 2025, period: 'annual', last_month: '2025-12' }],
        'bps',
        'state',
        2025,
      ),
    ).toEqual([]);
  });
});

describe('a superseded pep/charv vintage (#207)', () => {
  const dimension = (label: string, code: string) => ({
    label,
    predicateType: 'string',
    required: 'default displayed',
    attributes: `${code}_DESC`,
  });
  const variables = {
    POP: { label: 'Population', predicateType: 'int' },
    MEDAGE: { label: 'Median Age', predicateType: 'float' },
    YEAR: { label: 'Vintage Year', predicateType: 'string', required: 'default displayed' },
    MONTH: { label: 'Vintage Month', predicateType: 'string', attributes: 'MONTH_DESC' },
    SEX: dimension('Sex Code', 'SEX'),
  };
  /** July 2023 population as each vintage publishes it. */
  const july2023: Record<number, Record<string, string>> = {
    2023: { '086': '2686867', '119': '151565' },
    2025: { '086': '2793511', '119': '151889' },
  };

  beforeEach(() => {
    initCensusApiService();
    initVariableCacheService();
    vi.stubGlobal('fetch', async (input: URL | string) => {
      const url = new URL(input);
      const year = Number(url.pathname.split('/')[2]);
      if (url.pathname.endsWith('/variables.json')) return Response.json({ variables });
      if (url.pathname.endsWith('/geography.json'))
        return Response.json({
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
          ],
        });
      const columns = (url.searchParams.get('get') ?? '').split(',');
      const [level = '', codes = ''] = (url.searchParams.get('for') ?? '').split(':');
      const counties = Object.keys(july2023[year] ?? {});
      const places =
        level === 'county'
          ? codes === '*'
            ? counties
            : codes.split(',')
          : [codes === '*' ? '12' : codes];
      const cells: Record<string, string> = {
        NAME: 'Florida',
        MEDAGE: '42.6',
        MONTH: '7',
        MONTH_DESC: 'July',
        SEX: '1',
        SEX_DESC: 'Male',
      };
      return Response.json([
        [...columns, ...(level === 'county' ? ['state'] : []), level],
        ...places.map((place) => [
          ...columns.map((column) =>
            column === 'POP' ? (july2023[year]?.[place] ?? '23462518') : cells[column],
          ),
          ...(level === 'county' ? ['12'] : []),
          place,
        ]),
      ]);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const july = { dataset: 'pep/charv', predicates: { YEAR: '2023', MONTH: '7' } };
  const florida = { ...july, geography_level: 'state', geography_fips: '12' };
  const counties = { ...july, geography_level: 'county', geography_fips: '12086,12119' };
  const run = async (
    tool: typeof censusQueryData | typeof censusCompareGeographies,
    input: object,
  ) => {
    const result = await runToolContract(tool as typeof censusQueryData, input as never);
    expect(result.isError).toBeFalsy();
    const text = result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    const { notice = '', rows } = result.structuredContent as {
      notice?: string;
      rows: Array<{ variables: Record<string, { estimate: number }> }>;
    };
    for (const sentence of [NEWER_SERIES, NEWER_TOTALS])
      expect(text.includes(sentence)).toBe(notice.includes(sentence));
    return { notice, rows };
  };
  const count = (text: string, sentence: string) => text.split(sentence).length - 1;

  it('says so for the counties the 2025 release revised, and not for 2025 itself', async () => {
    const older = await run(censusQueryData, { ...counties, variables: ['POP'], year: 2023 });
    expect(older.rows.map((row) => row.variables.POP?.estimate)).toEqual([2686867, 151565]);
    expect(count(older.notice, NEWER_SERIES)).toBe(1);
    expect(older.notice).not.toContain(NEWER_TOTALS);

    const newer = await run(censusQueryData, { ...counties, variables: ['POP'], year: 2025 });
    expect(newer.rows.map((row) => row.variables.POP?.estimate)).toEqual([2793511, 151889]);
    expect(newer.notice).not.toContain('revises');
  });

  it('carries both sentences for a 2023 state, on any measure or breakdown', async () => {
    const queries = [
      { variables: ['POP'] },
      { variables: ['MEDAGE'] },
      { variables: ['POP'], predicates: { ...july.predicates, SEX: '1' } },
      { variables: ['POP', 'SEX'] },
      { variables: ['POP'], predicates: undefined },
    ];
    for (const query of queries) {
      const { notice } = await run(censusQueryData, { ...florida, year: 2023, ...query });
      expect(count(notice, NEWER_SERIES)).toBe(1);
      expect(count(notice, NEWER_TOTALS)).toBe(1);
    }
    const nation = { ...july, geography_level: 'us', geography_fips: '1', variables: ['POP'] };
    expect((await run(censusQueryData, { ...nation, year: 2025 })).notice).toContain(NEWER_TOTALS);
  });

  it('groups them by the vintages each applies to', async () => {
    const input = { variables: ['POP'], years: [2023, 2025] };
    const state = await run(censusQueryData, { ...florida, ...input });
    expect(state.notice).toContain(`2023: ${NEWER_SERIES}`);
    expect(state.notice).toContain(`2023, 2025: ${NEWER_TOTALS}`);
    expect(count(state.notice, NEWER_SERIES)).toBe(1);
    expect(count(state.notice, NEWER_TOTALS)).toBe(1);

    const county = await run(censusQueryData, { ...counties, ...input });
    expect(county.notice).toContain(`2023: ${NEWER_SERIES}`);
    expect(county.notice).not.toContain(NEWER_TOTALS);
  });

  it('says the same on a comparison', async () => {
    const compare = { ...july, variables: ['POP'] };
    const county = { ...compare, geography_level: 'county', within: '12' };
    const older = await run(censusCompareGeographies, { ...county, year: 2023 });
    expect(older.notice.startsWith(NEWER_SERIES)).toBe(true);
    expect(older.notice).not.toContain(NEWER_TOTALS);
    expect((await run(censusCompareGeographies, { ...county, year: 2025 })).notice).not.toContain(
      'revises',
    );
    const state = await run(censusCompareGeographies, {
      ...compare,
      geography_level: 'state',
      year: 2023,
    });
    expect(state.notice.startsWith(`${NEWER_SERIES} ${NEWER_TOTALS}`)).toBe(true);
  });
});
