/**
 * @fileoverview Query contract across vintages and tract boundaries.
 * @module tests/tools/query-years-tracts.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { conceptKey } from '@/mcp-server/tools/vintage-changes.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import { readVariableLabels } from '../helpers/variable-labels-readback.js';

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
/** `count` relabelled lines of a retitled table, each an estimate and its margin once parsed. */
const relabelledTable = (id: string, count: number, year: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `${id}_C01_00${i + 1}E`,
      {
        label: `Estimate!!${year === 2014 ? 'Insured' : 'Uninsured'}!!Line ${i + 1}`,
        concept:
          year === 2014
            ? 'HEALTH INSURANCE COVERAGE STATUS [6]'
            : 'Selected Characteristics of Health Insurance Coverage',
        predicateType: 'int',
        group: id,
      },
    ]),
  );
const files: string[] = [];
const dictionaries: number[] = [];
const dataCalls: URL[] = [];
const headers = 'GEOID_TRACT_20|GEOID_TRACT_10|AREALAND_TRACT_20|AREALAND_TRACT_10|AREALAND_PART';
beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  files.length = 0;
  dictionaries.length = 0;
  dataCalls.length = 0;
  vi.stubGlobal('fetch', async (input: URL | string) => {
    const url = new URL(input);
    if (url.hostname === 'www2.census.gov') {
      files.push(url.pathname);
      if (url.pathname.endsWith('/')) return new Response('<a href="co2612y.txt"></a>');
      if (url.pathname.includes('/bps/')) {
        const triples = 'Bldgs,Units,Value,'.repeat(8).slice(0, -1);
        const header = `Survey,FIPS,FIPS,Region,Division,County\nDate,State,County,Code,Code,Name,${triples}`;
        const date = url.pathname.endsWith('y.txt')
          ? '202612'
          : url.pathname.includes('1990')
            ? '1990'
            : '2025';
        const vals = '4,4,100,1,2,200,1,3,300,1,8,400,4,4,100,1,2,200,1,3,300,0,0,0';
        return new Response(`${header}\n${date},53,033,4,9,King County,${vals}`);
      }
      if (url.pathname.includes('co-est2025-alldata.csv')) {
        const yrs = [2020, 2021, 2022, 2023, 2024, 2025];
        const rates = ['BIRTH', 'DEATH', 'NATURALCHG', 'INTERNATIONALMIG', 'DOMESTICMIG', 'NETMIG'];
        const fields = [
          'SUMLEV',
          'REGION',
          'DIVISION',
          'STATE',
          'COUNTY',
          'STNAME',
          'CTYNAME',
          'ESTIMATESBASE2020',
          ...['POPESTIMATE', 'NPOPCHG', 'BIRTHS', 'DEATHS', ...rates.slice(2), 'RESIDUAL'].flatMap(
            (prefix) => yrs.map((y) => `${prefix}${y}`),
          ),
          'GQESTIMATESBASE2020',
          ...yrs.map((y) => `GQESTIMATES${y}`),
          ...rates.flatMap((prefix) => yrs.slice(1).map((y) => `R${prefix}${y}`)),
        ];
        const row: Record<string, string> = {
          SUMLEV: '050',
          REGION: '4',
          DIVISION: '9',
          STATE: '53',
          COUNTY: '033',
          STNAME: 'Washington',
          CTYNAME: 'King County',
          POPESTIMATE2025: '2344939',
        };
        return new Response(
          [fields.join(','), fields.map((key) => row[key] ?? '').join(',')].join('\n'),
        );
      }
      if (url.pathname.endsWith('st06.txt')) return new Response('not found', { status: 404 });
      if (url.pathname.endsWith('st09.txt'))
        return new Response(
          [
            headers,
            '09001000100|09001000100|100|100|100',
            '09001990000|09001990000|0|0|0',
            '09003990000|09003990000|0|0|0',
            '09001990100|09001990100|0|0|0',
            '09007990100|09007990100|0|0|0',
          ].join('\r\n'),
        );
      return new Response(
        [
          headers,
          '53033007101|53033007100|574|1000|574',
          '53033007102|53033007100|426|1000|426',
        ].join('\r\n'),
      );
    }
    const year = Number(url.pathname.split('/')[2]);
    if (url.pathname.endsWith('/variables.json')) dictionaries.push(year);
    if (url.pathname.endsWith('/geography.json')) {
      const baseLevels = [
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
      ];
      if (url.pathname.endsWith('/acs/acs5/geography.json')) {
        const extra = Array.from({ length: 11 }, (_, i) => ({
          name: `level ${i + 1}`,
          geoLevelDisplay: String(200 + i),
        }));
        return Response.json({
          fips: [
            ...baseLevels,
            ...extra,
            ...(year >= 2011 ? [{ name: 'zip code tabulation area', geoLevelDisplay: '860' }] : []),
          ],
        });
      }
      if (url.pathname.endsWith('/dec/pl/geography.json')) {
        return Response.json({
          fips: [
            ...baseLevels,
            {
              name: 'voting district',
              geoLevelDisplay: '700',
              requires: ['state', 'county'],
              wildcard: ['county'],
              optionalWithWCFor: 'county',
            },
          ],
        });
      }
      return Response.json({ fips: baseLevels });
    }
    if (url.pathname.endsWith('/variables.json'))
      return Response.json({
        variables: {
          B01003_001E: {
            label: 'Population',
            concept: year === 2024 ? 'Total Population' : 'TOTAL POPULATION',
            predicateType: 'int',
            group: year === 2016 ? 'N/A' : 'B01003',
          },
          B27011_001E: {
            label: 'Estimate!!Total',
            concept:
              year === 2014
                ? 'HEALTH INSURANCE COVERAGE STATUS AND TYPE BY EMPLOYMENT STATUS BY AGE [1]'
                : 'Health Insurance Coverage Status and Type by Employment Status',
            predicateType: 'int',
            group: 'B27011',
          },
          ucgid: { label: 'Census geographies' },
          YEAR: { label: 'Year', predicateType: 'int' },
          ...(url.pathname.includes('pep/charv') && {
            YEAR: {
              label: 'Year',
              predicateType: 'int',
              required: 'default displayed',
            },
            MONTH: {
              label: 'Month',
              attributes: 'MONTH_DESC',
              predicateType: 'int',
              values: { item: { '4': 'April', '7': 'July' } },
            },
            POP: {
              label: 'Population',
              ...(year === 2023 && { concept: 'Annual Resident Population Estimates' }),
              predicateType: 'int',
            },
          }),
          ...(url.pathname.includes('/dec/pl') && {
            P001001: { label: 'Total', predicateType: 'int' },
            VTD: { label: 'Voting District', predicateType: 'string' },
          }),
          ...(url.pathname.includes('/dec/sf1') && {
            P031001: {
              label: 'Total',
              concept:
                year === 2000
                  ? 'FAMILIES [1]'
                  : 'HOUSEHOLD TYPE BY RELATIONSHIP FOR THE POPULATION UNDER 18 YEARS',
              predicateType: 'int',
              group: year === 2000 ? 'P031' : 'P31',
            },
            P005001: {
              label: 'Total',
              concept:
                year === 2000
                  ? 'RACE FOR THE POPULATION 18 YEARS AND OVER [71]'
                  : 'HISPANIC OR LATINO ORIGIN BY RACE',
              predicateType: 'int',
              group: year === 2000 ? 'P005' : 'P5',
            },
            P011001: {
              label: 'Total',
              concept:
                year === 2000
                  ? 'HISPANIC OR LATINO [1]'
                  : 'HISPANIC OR LATINO, AND NOT HISPANIC OR LATINO BY RACE FOR THE POPULATION 18 YEARS AND OVER',
              predicateType: 'int',
              group: year === 2000 ? 'P011' : 'P11',
            },
            P013001: {
              label: 'Median age!!Both sexes',
              concept: year === 2000 ? 'MEDIAN AGE BY SEX [3]' : 'MEDIAN AGE BY SEX',
              predicateType: 'float',
              group: year === 2000 ? 'P013' : 'P13',
            },
          }),
          ...(url.pathname.includes('/cbp') && {
            ESTAB: {
              label: 'Number of establishments',
              concept:
                year >= 2021
                  ? `All Sectors: County Business Patterns, including ZIP Code Business Patterns, by Legal Form of Organization and Employment Size Class for the U.S., States, and Selected Geographies: ${year}`
                  : `All Sectors: County Business Patterns  by Legal Form of Organization and Employment Size Class for U.S., States, and Selected Geographies: ${year}`,
              predicateType: 'int',
              group: `CB${String(year).slice(2)}00CBP`,
            },
            EMPSZES: {
              label: 'Employment size of establishments',
              attributes: 'EMPSZES_LABEL',
              predicateType: 'string',
              required: 'default displayed',
            },
            LFO: {
              label: 'Legal form of organization',
              attributes: 'LFO_LABEL',
              predicateType: 'string',
              required: 'default displayed',
            },
            ...(year >= 2017
              ? {
                  NAICS2017: {
                    label: '2017 NAICS code',
                    attributes: 'NAICS2017_LABEL',
                    predicateType: 'string',
                    required: 'default displayed',
                  },
                }
              : {
                  NAICS2012: {
                    label: '2012 NAICS code',
                    attributes: 'NAICS2012_LABEL',
                    predicateType: 'string',
                    required: 'default displayed',
                  },
                }),
          }),
          ...(url.pathname.includes('/acs/acs5/profile') && {
            DP02_0001E: {
              label: 'Estimate!!HOUSEHOLDS BY TYPE!!Total households',
              concept:
                year === 2009
                  ? 'Selected Social Characteristics in the United States: 2005-2009'
                  : 'Selected Social Characteristics in the United States',
              predicateType: 'int',
              group: 'DP02',
            },
          }),
          ...(url.pathname.includes('/acs/acs5/subject') && {
            ...relabelledTable('S2702', 6, year),
            ...relabelledTable('S2703', 5, year),
            // Four of its six lines start in 2014.
            ...relabelledTable('S2704', year < 2014 ? 2 : 6, year),
          }),
          ...(url.pathname.includes('/acs/acs1/cprofile') && {
            [`CP03_${year}_001E`]: {
              label: `${year} Estimate!!EMPLOYMENT STATUS`,
              concept:
                year === 2012
                  ? 'SELECTED ECONOMIC CHARACTERISTICS'
                  : 'Comparative Economic Characteristics',
              predicateType: 'int',
              group: 'CP03',
            },
          }),
          SAEMHI_PT: { label: 'Income', predicateType: 'int' },
          B19013_001E: {
            label: `Median income (in ${year} inflation-adjusted dollars)`,
            concept:
              year === 2024
                ? `Median Household Income in the Past 12 Months (in ${year} Inflation-Adjusted Dollars)`
                : `MEDIAN HOUSEHOLD INCOME IN THE PAST 12 MONTHS (IN ${year} INFLATION-ADJUSTED DOLLARS)`,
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
    if (url.searchParams.get('for') === 'tract:*') {
      const inClause = url.searchParams.get('in') ?? '';
      if (inClause.includes('state:06'))
        return Response.json([
          ['NAME', 'B01003_001E', 'state', 'county', 'tract'],
          ['CA 1', '100', '06', '001', '000100'],
          ['CA 2', '200', '06', '001', '000200'],
          ['CA 3', '300', '06', '001', '000300'],
        ]);
      if (inClause.includes('state:09'))
        return Response.json([
          ['NAME', 'B01003_001E', 'state', 'county', 'tract'],
          ['CT 1', '100', '09', '110', '000100'],
          ['CT water 1', '0', '09', '120', '990000'],
          ['CT water 2', '0', '09', '130', '990100'],
        ]);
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
    }
    if (url.pathname.endsWith('/dec/sf1')) {
      const getVars = (url.searchParams.get('get') ?? '').split(',').filter((v) => v !== 'NAME');
      const vals: Record<number, Record<string, string>> = {
        2000: { P031001: '419959', P005001: '1346388', P011001: '95242', P013001: '35.7' },
        2010: { P031001: '413502', P005001: '1931249', P011001: '1517747', P013001: '37.1' },
      };
      return Response.json([
        ['NAME', ...getVars, 'state', 'county'],
        ['King County, Washington', ...getVars.map((v) => vals[year]?.[v] ?? '0'), '53', '033'],
      ]);
    }
    if (url.pathname.endsWith('/cbp')) {
      const naicsList = url.searchParams.getAll('NAICS2017');
      if (naicsList.includes('999999')) return new Response(null, { status: 204 });
      const getCols = (url.searchParams.get('get') ?? 'NAME,ESTAB').split(',');
      const defaultCell = (col: string, naicsCode?: string): string => {
        if (col === 'NAME') return 'King County, Washington';
        if (col === 'ESTAB') {
          if (naicsCode === '11') return year === 2021 ? '85' : '90';
          if (naicsCode === '21') return year === 2021 ? '14' : '15';
          if (naicsCode === '22') return year === 2021 ? '44' : '46';
          return year === 2017 ? '412' : year === 2021 ? '507' : '577';
        }
        if (col === 'EMPSZES_LABEL') return 'All establishments';
        if (col === 'LFO_LABEL') return 'All establishments';
        if (col === 'NAICS2017_LABEL') {
          const labels: Record<string, string> = {
            '11': 'Agriculture, forestry, fishing and hunting',
            '21': 'Mining, quarrying, and oil and gas extraction',
            '22': 'Utilities',
          };
          return (naicsCode && labels[naicsCode]) || 'Total for all sectors';
        }
        if (col === 'NAICS2012_LABEL') return 'Total for all sectors';
        return '0';
      };
      if (naicsList.length > 1) {
        return Response.json([
          [...getCols, 'NAICS2017', 'state', 'county'],
          ...naicsList.map((code) => [
            ...getCols.map((col) => defaultCell(col, code)),
            code,
            '53',
            '033',
          ]),
        ]);
      }
      return Response.json([
        [...getCols, 'state', 'county'],
        [...getCols.map((col) => defaultCell(col)), '53', '033'],
      ]);
    }
    if (url.pathname.endsWith('/dec/pl') && url.searchParams.has('ucgid')) {
      return Response.json([
        ['NAME', 'P001001', 'VTD', 'ucgid'],
        ['Twiggs Precinct', '500', 'JV/W', '7000000US13289000001'],
      ]);
    }
    if (url.searchParams.get('for')?.startsWith('zip code tabulation area:')) {
      return Response.json([
        ['NAME', 'B01003_001E', 'zip code tabulation area'],
        ['ZCTA5 98101', '14500', '98101'],
      ]);
    }
    if (url.pathname.endsWith('/acs/acs5/profile'))
      return Response.json([
        ['NAME', 'DP02_0001E', 'state', 'county'],
        ['King County, Washington', year === 2009 ? '750000' : '900000', '53', '033'],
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
    const sent = (url.searchParams.get('get') ?? '').split(',');
    if (year === 2017 && sent.includes('S2701_C05_001E'))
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
    if (url.searchParams.get('get')?.includes('group(B27011)'))
      return Response.json([
        ['NAME', 'B27011_001E', 'state', 'county'],
        ['King County, Washington', year === 2014 ? '1000' : '1200', '53', '033'],
      ]);
    if (url.pathname.endsWith('/acs/acs1/cprofile'))
      return Response.json([
        ['NAME', `CP03_${year}_001E`, 'state', 'county'],
        ['King County, Washington', '100', '53', '033'],
      ]);
    const table = /group\((S270[234])\)/.exec(url.searchParams.get('get') ?? '')?.[1];
    if (table)
      return Response.json([
        ['NAME', `${table}_C01_001E`, `${table}_C01_001M`, 'state', 'county'],
        ['King County, Washington', year === 2014 ? '1000' : '1200', '50', '53', '033'],
      ]);
    if (url.pathname.endsWith('/subject')) {
      const cells: Record<string, string> = {
        S2701_C05_001E: year === 2014 ? '88.9' : '5.2',
        S1701_C03_001E: '13.4',
      };
      const codes = sent.filter((code) => code !== 'NAME');
      return Response.json([
        ['NAME', ...codes, 'state', 'county'],
        ['King', ...codes.map((code) => cells[code] ?? null), '53', '033'],
      ]);
    }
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
it('reuses a primed vintage across pages, then serves a scalar call from that same cache', async () => {
  const input = { ...survey, years: [2014, 2018, 2020, 2021, 2024], limit: 1 };
  await runToolContract(censusQueryData, { ...survey, year: 2014 });
  expect(dictionaries).toEqual([2014]);
  for (const offset of [0, 1, 5]) {
    const r = await runToolContract(censusQueryData, { ...input, offset });
    expect(r.structuredContent).toMatchObject({ years: input.years });
  }
  await runToolContract(censusQueryData, { ...survey, year: 2024 });
  expect(dictionaries.toSorted()).toEqual([2014, 2018, 2020, 2021, 2024]);
});

it('retains loaded dictionaries even when a sibling request fails', async () => {
  const failed = await runToolContract(censusQueryData, { ...survey, years: [2014, 2015] });
  expect(failed.structuredContent).toMatchObject({ error: { data: { status: 403 } } });
  const retry = await runToolContract(censusQueryData, { ...survey, year: 2014 });
  expect(retry.structuredContent).toMatchObject({ totalCount: 1 });
  expect(dictionaries.toSorted()).toEqual([2014, 2015]);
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
    variables: ['S2701_C05_001E'],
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
  const r = await runToolContract(censusQueryData, {
    ...survey,
    variables: ['S2701_C05_001E'],
    years: [2001, 2017, 2019],
  });
  expect(r.structuredContent).toMatchObject({ error: { data: { reason: 'variable_not_found' } } });
  for (const year of [2001, 2017, 2019]) expect(text(r)).toContain(String(year));
});
it("says which codes are in each year's own dollars, whatever the page (#202)", async () => {
  const input = { ...tract, variables: ['B19013_001E'], years: [2018, 2020, 2024], limit: 1 };
  const label = (year: number) => `Median income (in ${year} inflation-adjusted dollars)`;
  for (const offset of [0, 2, 3]) {
    const r = await runToolContract(censusQueryData, { ...input, offset });
    expect(r.structuredContent).toMatchObject({
      variable_labels: { B19013_001E: label(2024) },
      variable_labels_by_year: {
        B19013_001E: { 2018: label(2018), 2020: label(2020), 2024: label(2024) },
      },
      notice: expect.stringContaining(
        "Dollar amounts and income brackets are in each year's own dollars for B19013_001E (2018, 2020, 2024), so changes between years include inflation.",
      ),
    });
    expect((r.structuredContent as { notice: string }).notice).not.toContain('differ by year');
    const rendered = text(r);
    expect(rendered).toContain("in each year's own dollars for B19013_001E (2018, 2020, 2024)");
    for (const year of [2018, 2020, 2024])
      expect(rendered).toContain(`- **B19013_001E (${year}):** ${label(year)}`);
  }
  const single = await runToolContract(censusQueryData, {
    ...tract,
    variables: ['B19013_001E'],
    year: 2024,
  });
  expect(single.structuredContent).not.toHaveProperty('notice');
  expect(single.structuredContent).not.toHaveProperty('variable_labels_by_year');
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
  [{ years: [2017], variables: ['S2701_C05_001E'] }, 'variable_not_found'],
  [{ years: [2014, 2015] }, 'upstream_error'],
  [{ years: [2014, 2018], predicates: { BAD: '1' } }, 'predicate_not_supported'],
] as const)('retains typed errors on %j', async (args, reason) => {
  const variables = 'variables' in args ? [...args.variables] : survey.variables;
  const r = await runToolContract(censusQueryData, {
    ...survey,
    ...args,
    variables,
    years: [...args.years],
  });
  expect(r.structuredContent).toMatchObject({ error: { data: { reason } } });
  expect(text(r)).toContain(reason);
});

it('flags differing table titles (concepts) across years when labels stay identical (#175)', async () => {
  const input = {
    dataset: 'dec/sf1',
    years: [2000, 2010],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['P031001', 'P005001', 'P011001', 'P013001'],
    limit: 1,
  };
  const first = await runToolContract(censusQueryData, input);
  const past = await runToolContract(censusQueryData, { ...input, offset: 2 });
  for (const r of [first, past]) {
    expect(r.structuredContent).not.toHaveProperty('variable_labels_by_year');
    expect(r.structuredContent).toMatchObject({
      variable_concepts_by_year: {
        P031001: {
          2000: 'FAMILIES [1]',
          2010: 'HOUSEHOLD TYPE BY RELATIONSHIP FOR THE POPULATION UNDER 18 YEARS',
        },
        P005001: {
          2000: 'RACE FOR THE POPULATION 18 YEARS AND OVER [71]',
          2010: 'HISPANIC OR LATINO ORIGIN BY RACE',
        },
        P011001: {
          2000: 'HISPANIC OR LATINO [1]',
          2010: 'HISPANIC OR LATINO, AND NOT HISPANIC OR LATINO BY RACE FOR THE POPULATION 18 YEARS AND OVER',
        },
      },
      notice: expect.stringContaining('Table titles differ by year'),
    });
    expect(r.structuredContent).not.toHaveProperty('variable_concepts_by_year.P013001');
    const notice = (r.structuredContent as { notice?: string }).notice ?? '';
    for (const code of ['P031001', 'P005001', 'P011001']) expect(notice).toContain(code);
    expect(notice).not.toContain('P013001');
    expect(notice).toContain('does not establish a change in meaning');
    const rendered = text(r);
    expect(rendered).toContain('FAMILIES');
    expect(rendered).toContain('HISPANIC OR LATINO ORIGIN BY RACE');
  }
});

it('ignores vintage suffixes, inflation dollar years, and missing-concept vintages (#175)', async () => {
  const cbpSame = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2021, 2023],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: '5112' },
  });
  expect(cbpSame.structuredContent).not.toHaveProperty('variable_concepts_by_year');

  const profileSame = await runToolContract(censusQueryData, {
    dataset: 'acs/acs5/profile',
    years: [2009, 2024],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['DP02_0001E'],
  });
  expect(profileSame.structuredContent).not.toHaveProperty('variable_concepts_by_year');

  const pepMixedConcept = await runToolContract(censusQueryData, {
    dataset: 'pep/charv',
    years: [2023, 2025],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['POP'],
    predicates: { YEAR: '2020' },
  });
  expect(pepMixedConcept.structuredContent).not.toHaveProperty('variable_concepts_by_year');

  const groupConcept = await runToolContract(censusQueryData, {
    dataset: 'acs/acs5',
    years: [2014, 2024],
    geography_level: 'county',
    geography_fips: '53033',
    group: 'B27011',
  });
  expect(groupConcept.structuredContent).toMatchObject({
    variable_concepts_by_year: {
      B27011: {
        2014: 'HEALTH INSURANCE COVERAGE STATUS AND TYPE BY EMPLOYMENT STATUS BY AGE [1]',
        2024: 'Health Insurance Coverage Status and Type by Employment Status',
      },
    },
    notice: expect.stringContaining('Table titles differ by year for B27011 (2014, 2024).'),
  });
  expect(text(groupConcept)).toContain('**Table titles by year**');
  expect(text(groupConcept)).toContain(
    'HEALTH INSURANCE COVERAGE STATUS AND TYPE BY EMPLOYMENT STATUS BY AGE \\[1\\]',
  );

  const scalarSf1 = await runToolContract(censusQueryData, {
    dataset: 'dec/sf1',
    year: 2000,
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['P031001'],
  });
  expect(scalarSf1.structuredContent).not.toHaveProperty('variable_concepts_by_year');

  expect(conceptKey('MEDIAN INCOME IN 2024 INFLATION-ADJUSTED DOLLARS')).toBe(
    conceptKey('MEDIAN INCOME IN 2019 INFLATION-ADJUSTED DOLLARS'),
  );
  expect(conceptKey('MEDIAN INCOME IN 2024 INFLATION-ADJUSTED DOLLARS')).not.toBe(
    conceptKey('MEDIAN INCOME IN INFLATION-ADJUSTED DOLLARS'),
  );
});

const subjectYears = {
  dataset: 'acs/acs5/subject',
  years: [2014, 2024],
  geography_level: 'county',
  geography_fips: '53033',
};

it('reports a retitled group once, whatever the page (#179)', async () => {
  const input = { ...subjectYears, group: 'S2702', limit: 1 };
  const titles = {
    2014: 'HEALTH INSURANCE COVERAGE STATUS [6]',
    2024: 'Selected Characteristics of Health Insurance Coverage',
  };
  for (const offset of [0, 1, 2]) {
    const r = await runToolContract(censusQueryData, { ...input, offset });
    const { notice, variable_concepts_by_year, variable_labels, variable_labels_by_year } =
      r.structuredContent as {
        notice: string;
        variable_concepts_by_year: unknown;
        variable_labels: Record<string, string>;
        variable_labels_by_year: Record<string, unknown>;
      };
    expect(variable_concepts_by_year).toEqual({ S2702: titles });
    expect(notice).toContain('Table titles differ by year for S2702 (2014, 2024).');
    expect(notice).toContain('Labels differ by year for 12 columns of S2702 (2014, 2024).');
    expect(notice).not.toContain('S2702_');
    expect(Object.keys(variable_labels_by_year)).toHaveLength(12);
    expect(variable_labels_by_year.S2702_C01_006M).toEqual({
      2014: 'Margin of Error!!Insured!!Line 6',
      2024: 'Margin of Error!!Uninsured!!Line 6',
    });
    const rendered = text(r);
    expect(rendered).toContain('**Table titles by year**');
    expect(rendered).toContain('- **S2702 (2014):** HEALTH INSURANCE COVERAGE STATUS \\[6\\]');
    expect(rendered).toContain('- **S2702_C01_006M (2024):** Margin of Error!!Uninsured!!Line 6');
    expect(readVariableLabels(rendered)).toEqual(variable_labels);
  }
});

it('names requested codes beside a group, and the columns of one with few changes (#179)', async () => {
  const beside = await runToolContract(censusQueryData, {
    ...subjectYears,
    variables: ['s2702_c01_002e'],
    group: 'S2702',
  });
  expect(beside.structuredContent).toMatchObject({
    notice: expect.stringMatching(
      /Labels differ by year for S2702_C01_002E \(2014, 2024\); 12 columns of S2702 \(2014, 2024\)\..*Table titles differ by year for S2702_C01_002E \(2014, 2024\); S2702 \(2014, 2024\)\./,
    ),
  });
  expect(
    Object.keys(
      (beside.structuredContent as { variable_concepts_by_year: object }).variable_concepts_by_year,
    ),
  ).toEqual(['S2702_C01_002E', 'S2702']);

  const few = await runToolContract(censusQueryData, { ...subjectYears, group: 'S2703' });
  const { notice } = few.structuredContent as { notice: string };
  for (let line = 1; line <= 5; line++)
    for (const suffix of ['E', 'M'])
      expect(notice).toContain(`S2703_C01_00${line}${suffix} (2014, 2024)`);
  expect(notice).not.toContain('columns of');
});

it('counts relabelled columns once, under every year one of them changed (#208)', async () => {
  const r = await runToolContract(censusQueryData, {
    ...subjectYears,
    years: [2012, 2014, 2024],
    group: 'S2704',
  });
  // Four of the twelve start in 2012 and the rest in 2014.
  expect(r.structuredContent).toMatchObject({
    notice: expect.stringContaining(
      'Labels differ by year for 12 columns of S2704 (2012, 2014, 2024). Check',
    ),
  });
});

it('compares the titles of a group whose column codes carry the year (#179)', async () => {
  const input = {
    dataset: 'acs/acs1/cprofile',
    geography_level: 'county',
    geography_fips: '53033',
    group: 'CP03',
  };
  const r = await runToolContract(censusQueryData, { ...input, years: [2012, 2018, 2024] });
  expect(r.structuredContent).toMatchObject({
    notice: expect.stringContaining(
      'Table titles differ by year for CP03 (2012, 2018). Each holds until the next year listed. Check',
    ),
  });
  expect(
    (r.structuredContent as { variable_concepts_by_year: unknown }).variable_concepts_by_year,
  ).toEqual({
    CP03: {
      2012: 'SELECTED ECONOMIC CHARACTERISTICS',
      2018: 'Comparative Economic Characteristics',
    },
  });
  expect(text(r)).not.toContain('CP03 (2024)');
  expect(r.structuredContent).not.toHaveProperty('variable_labels_by_year');

  const same = await runToolContract(censusQueryData, { ...input, years: [2018, 2024] });
  expect(same.structuredContent).toMatchObject({ totalCount: 2 });
  expect(same.structuredContent).not.toHaveProperty('variable_concepts_by_year');
  expect(same.structuredContent).not.toHaveProperty('notice');
});

it('keeps successful vintages when a predicate exists in only some years (#176)', async () => {
  const r = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2015, 2016, 2017, 2021, 2023],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: '5112' },
  });
  expect(r.structuredContent).toMatchObject({
    years: [2015, 2016, 2017, 2021, 2023],
    year: 2023,
    totalCount: 3,
    rows: [
      { year: 2017, variables: { ESTAB: { estimate: 412 } } },
      { year: 2021, variables: { ESTAB: { estimate: 507 } } },
      { year: 2023, variables: { ESTAB: { estimate: 577 } } },
    ],
  });
  const notice = (r.structuredContent as { notice?: string }).notice ?? '';
  expect(notice).toContain('NAICS2017 is not a variable in cbp (2015).');
  expect(notice).toContain('NAICS2017 is not a variable in cbp (2016).');
  expect(notice).not.toContain('2015: NAICS2017');
  expect(dataCalls).toHaveLength(3);

  const allBad = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2015, 2016],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: '5112' },
  });
  expect(allBad.structuredContent).toMatchObject({
    error: {
      data: { reason: 'predicate_not_supported' },
      message: expect.stringMatching(/2015.*2016/),
    },
  });

  const fileDataset = await runToolContract(censusQueryData, {
    dataset: 'bps',
    years: [2020, 2021, 2022],
    geography_level: 'state',
    geography_fips: '53',
    variables: ['UNITS'],
    predicates: { NAICS2017: '5112' },
  });
  expect(fileDataset.structuredContent).toMatchObject({
    error: {
      data: { reason: 'predicate_not_supported' },
      message: 'bps does not support predicates.',
    },
  });
});

it('summarizes repeated tract_match gaps by year and reason without listing tracts for shared gaps (#177)', async () => {
  const multi = await runToolContract(censusQueryData, {
    ...tract,
    geography_fips: '*',
    parent_fips: '53',
    county_fips: '033',
    years: [2009, 2018],
    tract_match: true,
    limit: 50,
  });
  const multiNotice = (multi.structuredContent as { notice?: string }).notice ?? '';
  expect(multiNotice).toContain(
    'Tract match unavailable for 42 tracts on this page in 2009 (requires a 2010 or 2020 tract GEOID).',
  );
  expect(multiNotice).not.toContain('(2009)');
  expect(multiNotice).toContain(
    'Tract match unavailable for 8 tracts on this page in 2018 — 53033000000',
  );
  expect(text(multi)).toContain('42 tracts on this page in 2009');

  const single2009 = await runToolContract(censusQueryData, {
    ...tract,
    geography_fips: '*',
    parent_fips: '53',
    county_fips: '033',
    year: 2009,
    tract_match: true,
    limit: 50,
  });
  const singleNotice = (single2009.structuredContent as { notice?: string }).notice ?? '';
  expect(singleNotice).toContain(
    'Tract match unavailable for 42 tracts in 2009 (requires a 2010 or 2020 tract GEOID).',
  );
  expect(singleNotice).not.toContain('53033000000');

  const unavail = await runToolContract(censusQueryData, {
    ...tract,
    geography_fips: '*',
    parent_fips: '06',
    county_fips: '001',
    year: 2024,
    tract_match: true,
  });
  const unavailNotice = (unavail.structuredContent as { notice?: string }).notice ?? '';
  expect(unavailNotice).toContain(
    'Tract match unavailable for 3 tracts in 2024 (Census relationship file for state 06 unavailable).',
  );
  expect(unavailNotice).not.toContain('06001000100');

  const ct = await runToolContract(censusQueryData, {
    ...tract,
    geography_fips: '*',
    parent_fips: '09',
    county_fips: '*',
    year: 2024,
    tract_match: true,
  });
  const ctNotice = (ct.structuredContent as { notice?: string }).notice ?? '';
  expect(ctNotice).toContain(
    'Tract match unavailable for 2 tracts in 2024 — 09120990000 and 09130990100 (tract code is ambiguous across Connecticut counties).',
  );

  const noDataMulti = await runToolContract(censusQueryData, {
    ...tract,
    geography_fips: '06001000100,06001000200,06001000300',
    year: 2019,
  });
  const hint =
    (noDataMulti.structuredContent as { error?: { data?: { recovery?: { hint?: string } } } }).error
      ?.data?.recovery?.hint ?? '';
  expect(hint).toContain(
    'Tract match unavailable for 3 tracts (Census relationship file for state 06 unavailable).',
  );
  expect(hint.match(/state 06 unavailable/g)).toHaveLength(1);
});

it('keeps conceptKey normalization linear across large inputs', () => {
  const shapes: Array<[string, (n: number) => string, string]> = [
    ['digits-in-bracket', (n) => `[${'1'.repeat(n)}x`, '1'],
    ['long-line-break', (n) => `${'a: 2024 '.repeat(n)}\ny`, 'a 2024'],
    ['repeated-crlf', (n) => `${'  \r\n'.repeat(n)}z`, 'z'],
  ];
  const measureUs = (fn: () => void, reps: number) => {
    const before = process.threadCpuUsage();
    for (let i = 0; i < reps; i++) fn();
    const delta = process.threadCpuUsage(before);
    return (delta.user + delta.system) / reps;
  };
  for (const [, make, expectedPrefix] of shapes) {
    // Warm up JIT
    for (let i = 0; i < 20; i++) conceptKey(make(100));
    const small = make(5_000);
    expect(conceptKey(small).startsWith(expectedPrefix)).toBe(true);
    for (const size of [10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
      const big = make(size);
      const out = conceptKey(big);
      expect(out.startsWith(expectedPrefix)).toBe(true);
      const reps = size >= 160_000 ? 1 : 3;
      let leastBigUs = Number.POSITIVE_INFINITY;
      let leastGrowth = Number.POSITIVE_INFINITY;
      for (let trial = 0; trial < 5; trial++) {
        const baseUs = Math.max(
          measureUs(() => conceptKey(small), 10),
          1,
        );
        const bigUs = measureUs(() => conceptKey(big), reps);
        leastBigUs = Math.min(leastBigUs, bigUs);
        leastGrowth = Math.min(leastGrowth, bigUs / baseUs);
      }
      expect(leastBigUs).toBeLessThan(1_500_000);
      if (size === 320_000) expect(leastGrowth).toBeLessThan(256);
    }
  }
}, 0);

const PREDICATE_RECOVERY =
  'Remove the unrecognized key. Call census_search_variables on this dataset and year for the codes it does define — predicate names are vintage-specific, so NAICS2017 and NAICS2022 belong to different years.';
/** A `NAICS…` key the vintage lacks is answered with its own industry column (#209). */
const INDUSTRY_RECOVERY =
  "cbp names its industry column NAICS2012. Use that name, or NAICS, which reads as each year's own column when the call names no other NAICS column.";
const GEOGRAPHY_RECOVERY =
  'Call census_list_geographies to see supported geography levels for this dataset.';

it('keeps scalar, single-year years[], and timeseries notices/hints intact (characterization)', async () => {
  const singleYearPredicate = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2016],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { BAD: '1' },
  });
  expect(singleYearPredicate.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'predicate_not_supported',
        recovery: { hint: PREDICATE_RECOVERY },
      },
    },
  });
  expect(text(singleYearPredicate)).not.toContain('For 2016:');

  const scalarCbp = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    year: 2021,
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: '72' },
  });
  const scalarNotice = (scalarCbp.structuredContent as { notice?: string }).notice ?? '';
  expect(scalarNotice).toContain('cbp (2021) filters on dimensions this query left unset');
  expect(scalarNotice).not.toMatch(/^2021: /);

  const seriesResult = await runToolContract(censusQueryData, {
    dataset: 'timeseries/poverty/saipe',
    years: [2014, 2024],
    geography_level: 'county',
    geography_fips: '53033,53999',
    variables: ['SAEMHI_PT'],
  });
  const seriesNotice = (seriesResult.structuredContent as { notice?: string }).notice ?? '';
  expect(seriesNotice).toContain('No row came back for 1 of the 2 geography_fips codes: 53999.');
  expect(seriesNotice).not.toMatch(/^(2014|2024): /);
});

it('falls back to declared errors[] recovery for predicate_not_supported and geography_not_supported gaps (#194)', async () => {
  // Partial-success API predicate_not_supported collapses shared recovery across failing years.
  const partialPredicate = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2015, 2016, 2018],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: '72' },
  });
  const partialPredicateNotice =
    (partialPredicate.structuredContent as { notice?: string }).notice ?? '';
  expect(partialPredicate.structuredContent).toMatchObject({
    totalCount: 1,
    rows: [{ year: 2018 }],
  });
  expect(partialPredicateNotice).toContain('NAICS2017 is not a variable in cbp (2015).');
  expect(partialPredicateNotice).toContain('NAICS2017 is not a variable in cbp (2016).');
  expect(partialPredicateNotice).toContain(`For 2015-2016: ${INDUSTRY_RECOVERY}`);
  expect(partialPredicateNotice.match(/names its industry column/g)).toHaveLength(1);
  expect(text(partialPredicate)).toContain(`For 2015-2016: ${INDUSTRY_RECOVERY}`);
  expect(dataCalls).toHaveLength(1);

  // Uniform multi-year all-fail keeps predicate_not_supported reason and collapses the declared hint.
  const uniformAllFail = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2016, 2018],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { BAD: '1' },
  });
  expect(uniformAllFail.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'predicate_not_supported',
        recovery: { hint: `For 2016, 2018: ${PREDICATE_RECOVERY}` },
      },
    },
  });
  expect(text(uniformAllFail)).toContain(`For 2016, 2018: ${PREDICATE_RECOVERY}`);

  // Mixed multi-year all-fail (predicate_not_supported + no_data) preserves BOTH hints.
  const mixedAllFail = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2016, 2018],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: '999999' },
  });
  const mixedHint =
    (mixedAllFail.structuredContent as { error?: { data?: { recovery?: { hint?: string } } } })
      .error?.data?.recovery?.hint ?? '';
  expect(mixedAllFail.structuredContent).toMatchObject({
    error: { data: { reason: 'predicate_not_supported' } },
  });
  expect(mixedHint).toContain(`For 2016: ${INDUSTRY_RECOVERY}`);
  expect(mixedHint).toContain('For 2018:');
  expect(text(mixedAllFail)).toContain(`For 2016: ${INDUSTRY_RECOVERY}`);
  expect(text(mixedAllFail)).toContain('For 2018:');

  // Partial-success API geography_not_supported (>12 levels, no levels listed in message).
  const acsGeo = await runToolContract(censusQueryData, {
    dataset: 'acs/acs5',
    years: [2009, 2010, 2011],
    geography_level: 'zip code tabulation area',
    geography_fips: '98101',
    variables: ['B01003_001E'],
  });
  const acsGeoNotice = (acsGeo.structuredContent as { notice?: string }).notice ?? '';
  expect(acsGeo.structuredContent).toMatchObject({
    totalCount: 1,
    rows: [{ year: 2011 }],
  });
  expect(acsGeoNotice).toContain('It publishes 13 geography levels.');
  expect(acsGeoNotice).toContain(`For 2009-2010: ${GEOGRAPHY_RECOVERY}`);
  expect(acsGeoNotice.match(/census_list_geographies/g)).toHaveLength(1);
  expect(text(acsGeo)).toContain(`For 2009-2010: ${GEOGRAPHY_RECOVERY}`);

  // Partial-success file-dataset geography_not_supported: bps [1989, 1990] county and pep/components [2025, 2026] county.
  const bpsGeo = await runToolContract(censusQueryData, {
    dataset: 'bps',
    years: [1989, 1990],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['UNITS'],
  });
  const bpsGeoNotice = (bpsGeo.structuredContent as { notice?: string }).notice ?? '';
  expect(bpsGeo.structuredContent).toMatchObject({
    totalCount: 1,
    rows: [{ year: 1990 }],
  });
  expect(bpsGeoNotice).toContain('County permit files start in 1990');
  expect(bpsGeoNotice).toContain(`For 1989: ${GEOGRAPHY_RECOVERY}`);
  expect(text(bpsGeo)).toContain(`For 1989: ${GEOGRAPHY_RECOVERY}`);

  const pepGeo = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    years: [2025, 2026],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['POPESTIMATE2025'],
  });
  const pepGeoNotice = (pepGeo.structuredContent as { notice?: string }).notice ?? '';
  expect(pepGeo.structuredContent).toMatchObject({
    totalCount: 1,
    rows: [{ year: 2025 }],
  });
  expect(pepGeoNotice).toContain(`For 2026: ${GEOGRAPHY_RECOVERY}`);
  expect(text(pepGeo)).toContain(`For 2026: ${GEOGRAPHY_RECOVERY}`);
});

it('groups repeated per-vintage notices per item while preserving data years and splits (#197)', async () => {
  // Identical notices across contiguous range collapse under one year-range prefix.
  const contiguous = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2021, 2022, 2023],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: ['11', '21', '22'] },
    sort_by: 'ESTAB',
  });
  const contiguousNotice = (contiguous.structuredContent as { notice?: string }).notice ?? '';
  expect(contiguousNotice).toContain('2021-2023: Categories are ordered by ESTAB descending');
  expect(contiguousNotice).toContain('cbp filters on dimensions this query left unset');
  expect(contiguousNotice).toContain(
    'The query returns the published combinations for the listed predicates.',
  );
  expect(contiguousNotice.match(/Categories are ordered by ESTAB/g)).toHaveLength(1);
  expect(contiguousNotice.match(/filters on dimensions this query left unset/g)).toHaveLength(1);
  expect(contiguousNotice.match(/published combinations for the listed predicates/g)).toHaveLength(
    1,
  );
  expect(contiguousNotice).not.toContain('cbp (2021)');
  expect(contiguousNotice).not.toContain('cbp (2022)');
  expect(contiguousNotice).not.toContain('cbp (2023)');
  expect(text(contiguous)).toContain('2021-2023: Categories are ordered by ESTAB descending');

  // Offset past the end and clamped limit keep grouped per-vintage notices alongside global notices.
  const pastEnd = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2021, 2022],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: ['11', '21', '22'] },
    sort_by: 'ESTAB',
    offset: 100,
    limit: 600,
  });
  const pastNotice = (pastEnd.structuredContent as { notice?: string }).notice ?? '';
  expect(pastEnd.structuredContent).toMatchObject({ totalCount: 6, rows: [] });
  expect(pastNotice).toContain('2021-2022: Categories are ordered by ESTAB descending');
  expect(pastNotice).toContain('500');
  expect(pastNotice).toContain('offset 100 is past the last');

  // Substantive split + non-contiguous collapse: 2016 (NAICS2012) vs 2018, 2021 (NAICS2017).
  const split = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2016, 2018, 2021],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
  });
  const splitNotice = (split.structuredContent as { notice?: string }).notice ?? '';
  expect(splitNotice).toContain('2016: cbp filters on dimensions this query left unset');
  expect(splitNotice).toContain('NAICS2012 (2012 NAICS code)');
  expect(splitNotice).toContain('2018, 2021: cbp filters on dimensions this query left unset');
  expect(splitNotice).toContain('NAICS2017 (2017 NAICS code)');
  expect(splitNotice).not.toContain('cbp (2016)');
  expect(splitNotice).not.toContain('cbp (2018)');
  expect(splitNotice).not.toContain('cbp (2021)');
  expect(splitNotice.match(/NAICS2017 \(2017 NAICS code\)/g)).toHaveLength(1);
  expect(text(split)).toContain('2018, 2021: cbp filters on dimensions this query left unset');

  // Per-item split + collapse: pep/charv [2023, 2025] unset YEAR splits {"YEAR": "2023"} vs {"YEAR": "2025"}
  // while collapsing the shared MONTH split under 2023, 2025:.
  const pepCharv = await runToolContract(censusQueryData, {
    dataset: 'pep/charv',
    years: [2023, 2025],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['POP'],
  });
  const pepNotice = (pepCharv.structuredContent as { notice?: string }).notice ?? '';
  expect(pepNotice).toContain(
    '2023: The 2025 release revises these estimates. Use year 2025 for the revised series. pep/charv filters on dimensions this query left unset',
  );
  expect(pepNotice).toContain('{"YEAR": "2023"}');
  expect(pepNotice).toContain('2025: pep/charv filters on dimensions this query left unset');
  expect(pepNotice).toContain('{"YEAR": "2025"}');
  expect(pepNotice).toContain(
    '2023, 2025: Each geography came back on 2 rows, one per record pep/charv publishes for it',
  );
  expect(pepNotice.match(/Each geography came back on 2 rows/g)).toHaveLength(1);
  expect(pepNotice).not.toContain('pep/charv (2023)');
  expect(pepNotice).not.toContain('pep/charv (2025)');
  expect(text(pepCharv)).toContain('2023, 2025: Each geography came back on 2 rows');

  // BPS YTD preserves data year ("January–December 2026") under 2026:.
  const bpsYtd = await runToolContract(censusQueryData, {
    dataset: 'bps',
    years: [2025, 2026],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['UNITS'],
  });
  const bpsYtdNotice = (bpsYtd.structuredContent as { notice?: string }).notice ?? '';
  expect(bpsYtdNotice).toContain('2026: Year-to-date permit totals cover January–December 2026.');

  // directVtdNotices collapses across dec/pl [2000, 2010] under 2000, 2010:.
  const vtd = await runToolContract(censusQueryData, {
    dataset: 'dec/pl',
    years: [2000, 2010],
    ucgid: 'pseudo(0500000US13289$7000000)',
    variables: ['P001001'],
  });
  const vtdNotice = (vtd.structuredContent as { notice?: string }).notice ?? '';
  expect(vtdNotice).toContain(
    '2000, 2010: The Census API rejects a period or slash in a direct voting district query.',
  );
  expect(vtdNotice.match(/period or slash in a direct voting district query/g)).toHaveLength(1);

  // Combined #194 gap + #197 grouped per-vintage notices on cbp [2016, 2018, 2021].
  const combined = await runToolContract(censusQueryData, {
    dataset: 'cbp',
    years: [2016, 2018, 2021],
    geography_level: 'county',
    geography_fips: '53033',
    variables: ['ESTAB'],
    predicates: { NAICS2017: '72' },
  });
  const combinedNotice = (combined.structuredContent as { notice?: string }).notice ?? '';
  expect(combinedNotice).toContain('NAICS2017 is not a variable in cbp (2016).');
  expect(combinedNotice).toContain(`For 2016: ${INDUSTRY_RECOVERY}`);
  expect(combinedNotice).toContain('2018, 2021: cbp filters on dimensions this query left unset');
  expect(combinedNotice.match(/filters on dimensions this query left unset/g)).toHaveLength(1);
});
