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
    variables: ['popestimate2025', 'SUMLEV'],
  });
  expect(result.structuredContent).toMatchObject({
    sources: [
      {
        year: 2025,
        publisher: 'U.S. Census Bureau',
        url: expect.stringContaining('sub-est2025.csv'),
      },
    ],
    rows: [
      {
        geography_geoid: '5358410',
        variables: { POPESTIMATE2025: { estimate: 16132 }, SUMLEV: { value: '162' } },
      },
    ],
  });
  expect(result.structuredContent).not.toHaveProperty('rows.0.record');
  expect(result.structuredContent).not.toHaveProperty('sources.0.period');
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

it('offers the ACS period estimate for uncovered subdivisions and CDPs', async () => {
  vi.stubGlobal('fetch', async () => new Response(population));
  const base = {
    dataset: 'pep/subcounty',
    geography_level: 'place',
    variables: ['POPESTIMATE2025'],
  };
  const subdivision = { ...base, geography_level: 'county subdivision' };
  for (const result of [
    await runToolContract(censusQueryData, {
      ...subdivision,
      geography_fips: '*',
      parent_fips: 'WA',
    }),
    await runToolContract(censusCompareGeographies, { ...subdivision, within: 'WA' }),
  ]) {
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'no_data', recovery: { hint: expect.stringContaining('20 states') } },
      },
    });
    expect(JSON.stringify(result.content)).toContain('B01003_001E');
  }
  for (const result of [
    await runToolContract(censusQueryData, { ...base, geography_fips: '2407125,5358410' }),
    await runToolContract(censusCompareGeographies, {
      ...base,
      geographies: ['2407125', '5358410'],
    }),
  ]) {
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      notice: expect.stringContaining('Urban Honolulu'),
    });
    expect(JSON.stringify(result.content)).toContain('B01003_001E');
  }
  const invalid = await runToolContract(censusQueryData, {
    ...base,
    geography_fips: '*',
    parent_fips: '53',
    county_fips: '033',
  });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'parent_not_accepted' } },
  });
});

it('names the release preserving the older state identifiers', async () => {
  const result = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    year: 2026,
    geography_fips: '53',
    geography_level: 'state',
    variables: ['STNAME', 'CTYNAME', 'COUNTY'],
  });
  expect(result.structuredContent).toMatchObject({
    error: {
      data: { reason: 'variable_not_found', recovery: { hint: expect.stringContaining('2025') } },
    },
  });
  expect(JSON.stringify(result.content)).toContain('2025');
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
const countyHeader = `Survey,FIPS,FIPS,Region,Division,County\nDate,State,County,Code,Code,Name,${triples}`;
const counties = { ...permits, geography_level: 'county' };
const permitsByOffice = `${officeHeader}
2025,36,082500,005,2505,51000,00000,1,2,3,,,10457,1,2,0,Bronx borough,${estimates}
2025,36,084500,047,2505,51000,00000,1,2,3,,,11201,1,2,12,Brooklyn borough,${estimates}`;

it('retains the published alternate name beside the original county GEOID', async () => {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(`${countyHeader}
2015,02,020,4,9,Anchorage Borough,${estimates}
2015,02,020,4,9,Anchorage Municipality,${estimates}`),
  );
  const result = await runToolContract(censusQueryData, {
    ...counties,
    year: 2015,
    geography_fips: '02020',
  });
  expect(result.structuredContent).toMatchObject({
    rows: [
      { geography_geoid: '02020', record: { ALTERNATE_NAME: { code: 'Anchorage Municipality' } } },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('Anchorage Municipality');
  expect(JSON.stringify(result.content)).toContain('Anchorage Borough, Alaska');
});

it('qualifies office names without duplicating a postal suffix', async () => {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(`${officeHeader}
2025,48,493500,085,2505,51000,00000,1,2,3,,,10457,1,2,0,Nevada,${estimates}
2025,48,693500,037,2505,51000,00000,1,2,3,,,10457,1,2,0,Texarkana TX,${estimates}`),
  );
  const result = await runToolContract(censusCompareGeographies, { ...permits, within: 'TX' });
  expect(result.structuredContent).toMatchObject({
    rows: [{ geography_name: 'Nevada, Texas' }, { geography_name: 'Texarkana TX' }],
  });
  expect(JSON.stringify(result.content)).toContain('Nevada, Texas');
});

it('explains county coverage for empty and partially matched permit queries', async () => {
  vi.stubGlobal(
    'fetch',
    async () => new Response(`${countyHeader}\n2025,48,201,3,7,Harris County,${estimates}`),
  );
  for (const empty of [
    await runToolContract(censusQueryData, { ...counties, geography_fips: '48301' }),
    await runToolContract(censusCompareGeographies, { ...counties, geographies: ['48301'] }),
  ]) {
    expect(empty.structuredContent).toMatchObject({
      error: {
        data: { reason: 'no_data', recovery: { hint: expect.stringContaining('zero permits') } },
      },
    });
    expect(JSON.stringify(empty.content)).toContain('zero permits');
    expect(JSON.stringify(empty.content)).not.toContain('Census API');
  }
  for (const partial of [
    await runToolContract(censusQueryData, { ...counties, geography_fips: '48301,48201' }),
    await runToolContract(censusCompareGeographies, {
      ...counties,
      geographies: ['48301', '48201'],
    }),
  ]) {
    expect(partial.structuredContent).toMatchObject({
      totalCount: 1,
      notice: expect.stringContaining('zero permits'),
    });
    expect(JSON.stringify(partial.content)).toContain('zero permits');
    expect(JSON.stringify(partial.content)).not.toContain('Census API');
  }
});

it('filters shared place codes by office county before ranking or paging', async () => {
  vi.stubGlobal('fetch', async () => new Response(permitsByOffice));
  for (const scoped of [
    await runToolContract(censusQueryData, {
      ...permits,
      geography_fips: '3651000',
      county_fips: '5',
    }),
    await runToolContract(censusCompareGeographies, {
      ...permits,
      within: 'NY',
      within_county: '005',
      geographies: ['3651000'],
    }),
  ]) {
    expect(scoped.structuredContent).toMatchObject({
      totalCount: 1,
      rows: [{ geography_geoid: '36082500' }],
    });
    expect(JSON.stringify(scoped.content)).toContain('Bronx borough');
    expect(JSON.stringify(scoped.content)).not.toContain('Brooklyn');
  }
  const wildcard = await runToolContract(censusCompareGeographies, {
    ...permits,
    within: 'NY',
    within_county: '*',
  });
  expect(wildcard.structuredContent).toMatchObject({ totalCount: 2 });
  for (const invalid of [
    await runToolContract(censusCompareGeographies, {
      ...permits,
      within: '*',
      within_county: '005',
    }),
    await runToolContract(censusQueryData, { ...permits, geography_fips: '*', county_fips: '005' }),
  ]) {
    expect(invalid.structuredContent).toMatchObject({
      error: { data: { reason: 'parent_required' } },
    });
    expect(JSON.stringify(invalid.content)).toContain('state');
  }
});
it('names the county filter as one reason a valid office is left out', async () => {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(`${officeHeader}
2025,53,475000,033,2505,63000,00000,1,2,3,,,98104,4,9,12,Seattle,${estimates}
2025,53,415000,053,2505,58235,00000,1,2,3,,,98391,4,9,12,Bonney Lake,${estimates}`),
  );
  for (const [input, results] of [
    [
      'county_fips "033"',
      ['53415000,53475000', '53415000'].map((geography_fips) =>
        runToolContract(censusQueryData, {
          ...permits,
          geography_fips,
          parent_fips: '53',
          county_fips: '033',
        }),
      ),
    ],
    [
      'within_county "033"',
      [['53415000', '53475000'], ['53415000']].map((geographies) =>
        runToolContract(censusCompareGeographies, {
          ...permits,
          geographies,
          within: 'WA',
          within_county: '033',
        }),
      ),
    ],
  ] as const) {
    for (const result of await Promise.all(results)) {
      expect(JSON.stringify(result.structuredContent)).toContain(
        JSON.stringify(input).slice(1, -1),
      );
      expect(JSON.stringify(result.content)).toContain('assigned county');
    }
  }
  const unscoped = await runToolContract(censusQueryData, {
    ...permits,
    geography_fips: '53475000,53999999',
  });
  expect(JSON.stringify(unscoped.structuredContent)).toContain('53999999');
  expect(JSON.stringify(unscoped.structuredContent)).not.toContain('assigned county');

  // Characterization: named-office calls with an unmatched county keep the assigned-county + office hint.
  const namedQuery = await runToolContract(censusQueryData, {
    ...permits,
    geography_fips: '5363000',
    parent_fips: '53',
    county_fips: '999',
  });
  expect(namedQuery.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'no_data',
        recovery: { hint: expect.stringContaining('county_fips "999" keeps only offices') },
      },
    },
  });
  expect(JSON.stringify(namedQuery.content)).toContain('assigned county');
  expect(JSON.stringify(namedQuery.content)).toContain('survey ID');

  const namedCompare = await runToolContract(censusCompareGeographies, {
    ...permits,
    within: 'WA',
    within_county: '999',
    geographies: ['53475000'],
  });
  expect(namedCompare.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'no_data',
        recovery: { hint: expect.stringContaining('within_county "999" keeps only offices') },
      },
    },
  });
  expect(JSON.stringify(namedCompare.content)).toContain('assigned county');
  expect(JSON.stringify(namedCompare.content)).toContain('survey ID');

  // Characterization: wildcard county "*" is treated as omitted and returns every state office.
  const starCounty = await runToolContract(censusQueryData, {
    ...permits,
    geography_fips: '*',
    parent_fips: '53',
    county_fips: '*',
  });
  expect(starCounty.structuredContent).toMatchObject({ totalCount: 2 });

  // Characterization: census_compare_geographies reports territory coverage gaps ahead of office advice.
  vi.stubGlobal('fetch', async (url: string) => {
    const year = url.match(/(\d{4})a\.txt$/)?.[1] ?? '2024';
    return new Response(
      `${officeHeader}\n${year},53,475000,033,2505,63000,00000,1,2,3,,,98104,4,9,12,Seattle,${estimates}`,
    );
  });
  for (const [year, within, territory] of [
    [2024, '66', 'Guam (state 66)'],
    [2020, '72', 'Puerto Rico (state 72)'],
  ] as const) {
    const gap = await runToolContract(censusCompareGeographies, {
      ...permits,
      year,
      within,
      within_county: '999',
    });
    expect(gap.structuredContent).toMatchObject({
      error: {
        data: { reason: 'no_data', recovery: { hint: expect.stringContaining(territory) } },
      },
    });
    expect(JSON.stringify(gap.content)).toContain(territory);
    expect(JSON.stringify(gap.content)).not.toContain('within_county');
  }
});

it.each([
  [2025, '110', '001', 'nine planning regions (110–190) that replaced them'],
  [2022, '001', '110', 'eight counties from before 2023 (001–015)'],
] as const)(
  'explains a %i Connecticut office filter in the other county scheme',
  async (year, published, asked, scheme) => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          `${officeHeader}\n${year},09,012000,${published},2505,08000,00000,1,2,3,,,06604,1,1,12,Bridgeport,${estimates}`,
        ),
    );
    for (const result of [
      await runToolContract(censusQueryData, {
        ...permits,
        year,
        geography_fips: '*',
        parent_fips: '09',
        county_fips: asked,
      }),
      await runToolContract(censusCompareGeographies, {
        ...permits,
        year,
        within: 'CT',
        within_county: asked,
      }),
    ]) {
      expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'no_data' } } });
      const text = JSON.stringify(result.content);
      expect(text).toContain(scheme);
      expect(text).toContain('record.COUNTY');
      expect(text).not.toContain('Tracts and county subdivisions');
      expect(text).not.toContain('assigned county');
      expect(text).not.toContain('A published place FIPS');
      expect(text).not.toContain('survey ID');
    }
  },
);

it('names an unmatched county filter on wildcard and unfiltered permit office calls (#195)', async () => {
  const officeHeader2005 = `Survey,State,6-Digit,County,Census Place,Pop,CSA,CBSA,Footnote,Central,Zip,Region,Months Rep,Place\nDate,Code,ID,Code,Code,,Code,Code,Code,City,Code,Code,Months Rep,Name,${triples}`;
  const request = vi.fn(async (input: string) => {
    const url = String(input);
    const year = url.match(/(\d{4})a\.txt$/)?.[1] ?? '2024';
    if (year === '2005') {
      return new Response(
        `${officeHeader2005}\n2005,53,475000,033,2505,1,2,3,,,98104,4,12,Seattle,${estimates}`,
      );
    }
    const state = url.includes('Northeast') ? '09' : '53';
    const county = state === '09' ? (Number(year) >= 2023 ? '110' : '009') : '033';
    const name = state === '09' ? 'Bridgeport' : 'Seattle';
    return new Response(
      `${officeHeader}\n${year},${state},475000,${county},2505,63000,00000,1,2,3,,,98104,4,9,12,${name},${estimates}`,
    );
  });
  vi.stubGlobal('fetch', request);

  // Wildcard query + unfiltered compare with 3-digit, 1-digit, and 2-digit county codes.
  for (const [raw, padded] of [
    ['999', '999'],
    ['2', '002'],
    ['98', '098'],
  ] as const) {
    const q = await runToolContract(censusQueryData, {
      ...permits,
      year: 2024,
      geography_fips: '*',
      parent_fips: '53',
      county_fips: raw,
    });
    expect(q.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'no_data',
          recovery: {
            hint: `No permit offices in state 53 matched county_fips "${padded}" in bps (2024). Check the 3-digit county FIPS with census_resolve_geography, or omit county_fips to list all offices in state 53 with their county in record.COUNTY.`,
          },
        },
      },
    });
    const qText = JSON.stringify(q.content);
    expect(qText).toContain(`county_fips \\"${padded}\\"`);
    expect(qText).toContain('bps (2024)');
    expect(qText).not.toContain('A published place FIPS');
    expect(qText).not.toContain('survey ID');
    expect(qText).not.toContain('assigned county');

    const c = await runToolContract(censusCompareGeographies, {
      ...permits,
      year: 2024,
      within: 'WA',
      within_county: raw,
    });
    expect(c.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'no_data',
          recovery: {
            hint: `No permit offices in state 53 matched within_county "${padded}" in bps (2024). Check the 3-digit county FIPS with census_resolve_geography, or omit within_county to list all offices in state 53 with their county in record.COUNTY.`,
          },
        },
      },
    });
    const cText = JSON.stringify(c.content);
    expect(cText).toContain(`within_county \\"${padded}\\"`);
    expect(cText).toContain('bps (2024)');
    expect(cText).not.toContain('A published place FIPS');
    expect(cText).not.toContain('survey ID');
    expect(cText).not.toContain('assigned county');
  }
  // All 6 probes above reused the cached we2024a.txt download (zero extra fetches for stateHasRows).
  expect(request).toHaveBeenCalledTimes(1);

  // Pre-2007 wildcard + unfiltered compare name the county filter without pre-2007 place-FIPS text.
  for (const [result, field] of [
    [
      await runToolContract(censusQueryData, {
        ...permits,
        year: 2005,
        geography_fips: '*',
        parent_fips: '53',
        county_fips: '999',
      }),
      'county_fips',
    ],
    [
      await runToolContract(censusCompareGeographies, {
        ...permits,
        year: 2005,
        within: 'WA',
        within_county: '999',
      }),
      'within_county',
    ],
  ] as const) {
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'no_data',
          recovery: { hint: expect.stringContaining(`${field} "999" in bps (2005)`) },
        },
      },
    });
    const text = JSON.stringify(result.content);
    expect(text).not.toContain('before 2007');
    expect(text).not.toContain('survey ID');
  }

  // Multi-year query deduplicates the unmatched-county recovery via `bps (<year>)`.
  const multiYear = await runToolContract(censusQueryData, {
    dataset: 'bps',
    years: [2023, 2024],
    geography_level: 'place',
    geography_fips: '*',
    parent_fips: '53',
    county_fips: '999',
    variables: ['UNITS'],
  });
  expect(multiYear.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'no_data',
        recovery: {
          hint: 'For 2023-2024: No permit offices in state 53 matched county_fips "999" in bps. Check the 3-digit county FIPS with census_resolve_geography, or omit county_fips to list all offices in state 53 with their county in record.COUNTY.',
        },
      },
    },
  });
  expect(JSON.stringify(multiYear.content)).toContain('For 2023-2024:');

  // Connecticut non-scheme county code (999) gets the unmatched-county hint, not a scheme hint.
  const ctNonScheme = await runToolContract(censusQueryData, {
    ...permits,
    year: 2023,
    geography_fips: '*',
    parent_fips: '09',
    county_fips: '999',
  });
  expect(ctNonScheme.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'no_data',
        recovery: { hint: expect.stringContaining('county_fips "999" in bps (2023)') },
      },
    },
  });
  expect(JSON.stringify(ctNonScheme.content)).not.toContain('planning regions');

  // Connecticut multi-year cross-scheme returns 2022 rows + 2023 boundary notice without boilerplate.
  const ctMulti = await runToolContract(censusQueryData, {
    dataset: 'bps',
    years: [2022, 2023],
    geography_level: 'place',
    geography_fips: '*',
    parent_fips: '09',
    county_fips: '009',
    variables: ['UNITS'],
  });
  expect(ctMulti.structuredContent).toMatchObject({
    totalCount: 1,
    rows: [{ year: 2022, geography_geoid: '09475000' }],
    notice: expect.stringContaining('nine planning regions (110–190)'),
  });
  expect(JSON.stringify(ctMulti.content)).not.toContain('assigned county');
  expect(JSON.stringify(ctMulti.content)).not.toContain('A published place FIPS');

  // Fold-in 195-A: census_query_data reports territory gaps ahead of office advice for Guam 66 & PR 72 (2020).
  for (const [year, parent_fips, county_fips, territory] of [
    [2024, '66', '999', 'Guam (state 66)'],
    [2020, '72', undefined, 'Puerto Rico (state 72)'],
    [2020, '72', '999', 'Puerto Rico (state 72)'],
  ] as const) {
    const gap = await runToolContract(censusQueryData, {
      ...permits,
      year,
      geography_fips: '*',
      parent_fips,
      ...(county_fips ? { county_fips } : {}),
    });
    expect(gap.structuredContent).toMatchObject({
      error: {
        data: { reason: 'no_data', recovery: { hint: expect.stringContaining(territory) } },
      },
    });
    const text = JSON.stringify(gap.content);
    expect(text).toContain(territory);
    expect(text).not.toContain('county_fips');
    expect(text).not.toContain('A published place FIPS');
  }

  // Empty-state guard: PR 72 (2024), USVI 78 (2024), and invalid state 99 have zero offices in the
  // place file, so neither tool blames county_fips / within_county.
  for (const state of ['72', '78', '99'] as const) {
    const qEmpty = await runToolContract(censusQueryData, {
      ...permits,
      year: 2024,
      geography_fips: '*',
      parent_fips: state,
      county_fips: '999',
    });
    expect(qEmpty.structuredContent).toMatchObject({ error: { data: { reason: 'no_data' } } });
    expect(JSON.stringify(qEmpty.structuredContent)).not.toContain('county_fips');
    expect(JSON.stringify(qEmpty.content)).not.toContain('county_fips');

    const cEmpty = await runToolContract(censusCompareGeographies, {
      ...permits,
      year: 2024,
      within: state,
      within_county: '999',
    });
    expect(cEmpty.structuredContent).toMatchObject({ error: { data: { reason: 'no_data' } } });
    expect(JSON.stringify(cEmpty.structuredContent)).not.toContain('within_county');
    expect(JSON.stringify(cEmpty.content)).not.toContain('within_county');
  }
});

/**
 * Rows of the published annual files, one per territory the file carries beside a Washington row.
 * The 2024 and 2025 place and county files carry no territory at all.
 */
const PERMIT_FILES: Record<string, string> = {
  'we2002a.txt': `Survey\nDate,Code,ID,Code,Code,CMSA,Code,City,Code,Code,Code,Months Rep,,Name,${triples}
2002,43,001000,001,    ,9999,9999, ,00940      ,4,9,12,,Puerto Rico,14293,14293,754791000,69,138,3627000,38,140,4131000,338,5209,280402000,14293,14293,754791000,69,138,3627000,38,140,4131000,338,5209,280402000
2002,53,475000,033,1140,7602,7600,1,981045070  ,4,9,12,,Seattle,886,886,140943159,0,0,0,4,13,1884031,70,2871,248514089,886,886,140943159,0,0,0,4,13,1884031,70,2871,248514089`,
  'we2003a.txt': `Survey\nDate,Code,ID,Code,Code,CSA,Code,City,Code,Code,Code,Months Rep,,Name,${triples}
2003,53,475000,033,1140,500,42660,1,981045070  ,4,9,12,,Seattle,${estimates}`,
  'we2012a.txt': `${officeHeader}
2012,53,475000,033,1140,63000 ,00000 ,563374 ,500,42660, ,1,981244019  ,4,9,12,Seattle,${estimates}`,
  'we2022a.txt': `${officeHeader}
2022,53,475000,033,1140,63000 ,00000 ,733919 ,500,42660, ,1,981244019  ,4,9,12,Seattle,${estimates}
2022,78,001000,010,    ,  ,  , ,999,99999, , ,00840      ,4,9,0,St. Croix,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0`,
  'we2024a.txt': `${officeHeader}
2024,53,475000,033,1140,63000 ,00000 ,769714 ,500,42660, ,1,981244019  ,4,9,12,Seattle,405,405,125340190,315,630,169853481,100,322,70809117,82,4538,807867694,405,405,125340190,315,630,169853481,100,322,70809117,82,4538,807867694`,
  'we2025a.txt': `${officeHeader}
2025,53,475000,033,1140,63000 ,00000 ,780995 ,500,42660, ,1,981244019  ,4,9,12,Seattle,${estimates}`,
  'co2000a.txt': `${countyHeader}
2000,43,001,4,9,Puerto Rico                   ,12840,12840,618361000,62,124,2755000,27,99,2324000,383,5426,298976000,12840,12840,618361000,62,124,2755000,27,99,2324000,383,5426,298976000
2000,53,033,4,9,King County                   ,4483,4483,874743480,104,208,21574380,131,474,42407365,233,6561,439654846,4482,4482,874360483,104,208,21574380,131,474,42407365,233,6561,439654846`,
  'co2024a.txt': `${countyHeader}
2024,53,033,4,9,King County                   ,2352,2352,1152070953,377,754,215111353,105,339,76126816,133,7119,1266817038,2030,2030,1031229171,377,754,215111353,105,339,76126816,121,6970,1248840937`,
  'co2025a.txt': `${countyHeader}\n2025,53,033,4,9,King County,${estimates}`,
  'st2025a.txt': `Survey,FIPS,Region,Division,State\nDate,State,Code,Code,Name,${triples}
202599,53,4,9,Washington,${estimates}
202599,60,0,0,American Samoa,3,3,0,46,92,0,57,190,0,8,41,0,3,3,0,46,92,0,57,190,0,8,41,0
202599,72,0,0,Puerto Rico,3089,3089,457033,25,50,3018,10,33,2742,11,235,70155,3089,3089,457033,25,50,3018,10,33,2742,11,235,70155
202599,78,0,0,Virgin Islands,32,32,10146,9,18,5237,3,9,2927,1,6,951,6,6,376,6,12,3613,0,0,0,1,6,951`,
};
const OTHER_REGION = (year: string) =>
  `${officeHeader}\n${year},01,042000,073,2505,07000,00000,1,2,3,,,35203,3,6,12,Birmingham,${estimates}`;

const servePermitFiles = () =>
  vi.stubGlobal('fetch', async (input: string) => {
    const file = String(input).split('/').at(-1) ?? '';
    const [, region, year] = file.match(/^(ne|mw|so)(\d{4})a\.txt$/) ?? [];
    const body =
      region && year
        ? OTHER_REGION(year).replace(',01,', `,${{ ne: '36', mw: '17', so: '01' }[region]},`)
        : PERMIT_FILES[file];
    return body ? new Response(body) : new Response('', { status: 404 });
  });

const stateTotal = (year: number, label: string, rows: string) =>
  `bps (${year}) publishes a state total but no ${rows} rows for ${label}: use geography_level "state".`;
const PR = 'Puerto Rico (state 72)';
const VI = 'the United States Virgin Islands (state 78)';
const AS = 'American Samoa (state 60)';

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;
const recoveryOf = (result: ToolResult) =>
  (result.structuredContent as { error?: { data?: { recovery?: { hint?: string } } } }).error?.data
    ?.recovery?.hint;
const noticeOf = (result: ToolResult) =>
  (result.structuredContent as { notice?: string }).notice ?? '';

it.each([
  [2024, '72', PR],
  [2024, '78', VI],
  [2025, '60', AS],
] as const)(
  'points a %i permit query below state %s at the state total (#199)',
  async (year, state, label) => {
    servePermitFiles();
    const base = { dataset: 'bps', year, variables: ['UNITS'] };
    const place = { ...base, geography_level: 'place' };
    const county = { ...base, geography_level: 'county' };
    for (const [result, rows] of [
      [runToolContract(censusQueryData, { ...place, geography_fips: '*', parent_fips: state })],
      [
        runToolContract(censusQueryData, {
          ...place,
          geography_fips: '*',
          parent_fips: state,
          county_fips: '127',
        }),
      ],
      [runToolContract(censusQueryData, { ...place, geography_fips: `${state}76770` })],
      [runToolContract(censusQueryData, { ...place, geography_fips: `${state}001000` })],
      [runToolContract(censusCompareGeographies, { ...place, within: state })],
      [
        runToolContract(censusCompareGeographies, {
          ...place,
          within: state,
          within_county: '127',
        }),
      ],
      [
        runToolContract(censusCompareGeographies, {
          ...place,
          within: state,
          geographies: [`${state}76770`],
        }),
      ],
      [runToolContract(censusCompareGeographies, { ...place, geographies: [`${state}76770`] })],
      [
        runToolContract(censusQueryData, { ...county, geography_fips: '*', parent_fips: state }),
        'county',
      ],
      [
        runToolContract(censusQueryData, { ...county, geography_fips: '127', parent_fips: state }),
        'county',
      ],
      [runToolContract(censusQueryData, { ...county, geography_fips: `${state}127` }), 'county'],
      [runToolContract(censusCompareGeographies, { ...county, within: state }), 'county'],
      [
        runToolContract(censusCompareGeographies, { ...county, geographies: [`${state}127`] }),
        'county',
      ],
    ] as const) {
      const output = await result;
      const hint = stateTotal(year, label, rows ?? 'permit office');
      expect(output.structuredContent).toMatchObject({ error: { data: { reason: 'no_data' } } });
      expect(recoveryOf(output)).toBe(hint);
      expect(JSON.stringify(output.content)).toContain(JSON.stringify(hint).slice(1, -1));
    }
  },
);

it('explains an uncovered territory code beside a covered one in the notice (#199)', async () => {
  servePermitFiles();
  const base = { dataset: 'bps', year: 2024, variables: ['UNITS'] };
  for (const [output, geoid, lead, hint] of [
    [
      await runToolContract(censusQueryData, {
        ...base,
        geography_level: 'county',
        geography_fips: '53033,72127',
      }),
      '53033',
      'No row came back for 1 of the 2 geography_fips codes: 72127.',
      stateTotal(2024, PR, 'county'),
    ],
    [
      await runToolContract(censusQueryData, {
        ...base,
        geography_level: 'county',
        parent_fips: '53',
        geography_fips: '033,72127',
      }),
      '53033',
      'No row came back for 1 of the 2 geography_fips codes: 72127.',
      stateTotal(2024, PR, 'county'),
    ],
    [
      await runToolContract(censusQueryData, {
        ...base,
        geography_level: 'place',
        geography_fips: '5363000,7276770',
      }),
      '53475000',
      'No row came back for 1 of the 2 geography_fips codes: 7276770.',
      stateTotal(2024, PR, 'permit office'),
    ],
    [
      await runToolContract(censusCompareGeographies, {
        ...base,
        geography_level: 'county',
        geographies: ['53033', '72127'],
      }),
      '53033',
      'No county matched 1 of the requested geographies: "72127".',
      stateTotal(2024, PR, 'county'),
    ],
    [
      await runToolContract(censusCompareGeographies, {
        ...base,
        geography_level: 'place',
        geographies: ['53475000', '7276770', '78001000'],
      }),
      '53475000',
      'No place matched 2 of the requested geographies: "7276770", "78001000".',
      stateTotal(2024, `${PR} and ${VI}`, 'permit office'),
    ],
  ] as const) {
    expect(output.structuredContent).toMatchObject({
      totalCount: 1,
      rows: [{ geography_geoid: geoid }],
    });
    expect(noticeOf(output)).toBe(`${lead} ${hint}`);
    expect(JSON.stringify(output.content)).toContain(JSON.stringify(hint).slice(1, -1));
  }
});

it('keeps the office advice for a listed code the territory table does not explain (#199)', async () => {
  servePermitFiles();
  const base = { dataset: 'bps', year: 2024, variables: ['UNITS'], geography_level: 'place' };
  const query = await runToolContract(censusQueryData, {
    ...base,
    geography_fips: '5363000,7276770,5399999',
  });
  expect(noticeOf(query)).toBe(
    `No row came back for 2 of the 3 geography_fips codes: 7276770, 5399999. ${stateTotal(2024, PR, 'permit office')} For 5399999: A published place FIPS, such as one from census_resolve_geography, selects all matching offices. Use the two-digit state plus six-digit survey ID for one office. List offices with census_query_data at geography_level "place" and geography_fips "*" without parents in the same year and dataset, then copy geography_geoid. Any state filter must match its first two digits.`,
  );
  const compare = await runToolContract(censusCompareGeographies, {
    ...base,
    geographies: ['53475000', '7276770', '5399999'],
  });
  expect(noticeOf(compare)).toContain(
    `"7276770", "5399999". ${stateTotal(2024, PR, 'permit office')} A published place FIPS`,
  );
  // An invalid state alone keeps the advice as it was, with no territory named.
  for (const output of [
    await runToolContract(censusQueryData, { ...base, geography_fips: '*', parent_fips: '99' }),
    await runToolContract(censusCompareGeographies, { ...base, within: '99' }),
  ]) {
    expect(recoveryOf(output)).toMatch(/^A published place FIPS/);
    expect(JSON.stringify(output.content)).not.toContain('state total');
  }
});

it('names the datasets that publish a territory where the year has no state total either (#199)', async () => {
  servePermitFiles();
  const base = { dataset: 'bps', year: 2012, variables: ['UNITS'], geography_level: 'place' };
  for (const output of [
    await runToolContract(censusQueryData, { ...base, geography_fips: '*', parent_fips: '72' }),
    await runToolContract(censusCompareGeographies, { ...base, within: 'PR' }),
  ]) {
    expect(recoveryOf(output)).toMatch(
      /^bps \(2012\) publishes no values for Puerto Rico \(state 72\): every dataset here but /,
    );
    expect(JSON.stringify(output.content)).toContain('publishes values for it.');
  }
});

it('returns the territory rows the permit files do carry (#199)', async () => {
  servePermitFiles();
  const rows = async (input: Record<string, unknown>) =>
    (
      (
        await runToolContract(censusQueryData, {
          dataset: 'bps',
          variables: ['UNITS'],
          geography_fips: '*',
          ...input,
        })
      ).structuredContent as {
        rows: { geography_geoid: string; variables: { UNITS: { estimate: number } } }[];
      }
    ).rows.map((row) => [row.geography_geoid, row.variables.UNITS.estimate]);
  expect(await rows({ year: 2002, geography_level: 'place', parent_fips: '72' })).toEqual([
    ['72001000', 19780],
  ]);
  expect(await rows({ year: 2022, geography_level: 'place', parent_fips: '78' })).toEqual([
    ['78001000', 0],
  ]);
  expect(await rows({ year: 2000, geography_level: 'county', parent_fips: '72' })).toEqual([
    ['72001', 18489],
  ]);
  expect(await rows({ year: 2025, geography_level: 'state', geography_fips: '60,72,78' })).toEqual([
    ['60', 326],
    ['72', 3407],
    ['78', 65],
  ]);
});

it('gives the state-total explanation once for the years of a list it covers (#199)', async () => {
  servePermitFiles();
  const output = await runToolContract(censusQueryData, {
    dataset: 'bps',
    years: [2002, 2003, 2024],
    variables: ['UNITS'],
    geography_level: 'place',
    geography_fips: '*',
    parent_fips: '72',
  });
  expect(output.structuredContent).toMatchObject({
    totalCount: 1,
    rows: [{ year: 2002, geography_geoid: '72001000' }],
  });
  const notice = noticeOf(output);
  expect(notice).toContain(
    `For 2003, 2024: bps publishes a state total but no permit office rows for ${PR}: use geography_level "state".`,
  );
  expect(notice.split('state total')).toHaveLength(2);
  expect(notice).not.toContain('survey ID');
  expect(JSON.stringify(output.content)).toContain('but no permit office rows');
});

it('notes county permit files start in 1990 for pre-1990 bps county calls (196-A)', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  for (const result of [
    await runToolContract(censusQueryData, {
      ...counties,
      year: 1989,
      geography_fips: '*',
      parent_fips: '53',
    }),
    await runToolContract(censusCompareGeographies, {
      ...counties,
      year: 1989,
      within: 'WA',
    }),
  ]) {
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('1990'),
        data: { reason: 'geography_not_supported', year: 1989 },
      },
    });
    expect(JSON.stringify(result.content)).toContain('1990');
  }
  expect(request).not.toHaveBeenCalled();
});

it('allows for unpublished areas, and dates micropolitan coverage', async () => {
  const metro = {
    ...permits,
    geography_level: 'metropolitan statistical area/micropolitan statistical area',
    geography_fips: '10140,10180',
  };
  const file = (period: string) =>
    `Survey,CSA,CBSA,MONCOV,CBSA\nDate,Code,Code,,Name,${triples}\n${period},Abilene  TX,${estimates}`;
  vi.stubGlobal(
    'fetch',
    async (url: string) =>
      new Response(file(url.includes('2023') ? '202399,101,10180,C' : '202599,101,10180,2')),
  );
  const older = await runToolContract(censusQueryData, { ...metro, year: 2023 });
  expect(older.structuredContent).toMatchObject({
    totalCount: 1,
    notice: expect.stringMatching(/10140.*from 2024/),
  });
  expect(JSON.stringify(older.content)).toContain('publishes nothing for');
  expect(JSON.stringify(older.content)).not.toContain('Census API');
  const newer = await runToolContract(censusQueryData, metro);
  expect(newer.structuredContent).toMatchObject({
    notice: expect.stringContaining('publishes nothing for'),
  });
  expect(JSON.stringify(newer.content)).not.toContain('from 2024');
  for (const name of ['Abilene, TX', 'abilene TX', 'Abilene  TX']) {
    const { geography_fips: _, ...scope } = metro;
    const named = await runToolContract(censusCompareGeographies, {
      ...scope,
      geographies: [name],
    });
    expect(named.structuredContent).toMatchObject({ rows: [{ geography_geoid: '10180' }] });
  }
});

it('points an unknown file code at the resolver for levels it can name', async () => {
  vi.stubGlobal(
    'fetch',
    async () => new Response(`${countyHeader}\n2025,48,201,3,7,Harris County,${estimates}`),
  );
  const result = await runToolContract(censusQueryData, { ...counties, geography_fips: '48999' });
  expect(result.structuredContent).toMatchObject({
    error: { data: { recovery: { hint: expect.stringContaining('census_resolve_geography') } } },
  });
});

it('keeps offices with shared FIPS distinct across filters, shares, and pages', async () => {
  const request = vi.fn(async () => new Response(permitsByOffice));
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
    notice: expect.stringContaining('January–September'),
    sources: ['ne', 'mw', 'so', 'we'].map((region) => ({
      period: 'year_to_date',
      last_month: '2026-09',
      year: 2026,
      url: expect.stringContaining(`${region}2609y.txt`),
      publisher: 'U.S. Census Bureau',
    })),
  });
  expect(JSON.stringify(result.content)).toContain('2026-09');
  expect(JSON.stringify(result.content)).toContain('January–September');
  expect(JSON.stringify(result.structuredContent)).not.toMatch(/"PERIOD"|"LAST_MONTH"|"SOURCE"/);
  const pair = await runToolContract(censusQueryData, {
    ...permits,
    year: 2026,
    geography_fips: '53001000,36001000',
  });
  expect(pair.structuredContent).toMatchObject({ totalCount: 2 });
  expect(pair.structuredContent).toHaveProperty(
    'sources',
    expect.arrayContaining([
      expect.objectContaining({ url: expect.stringContaining('we2609y.txt') }),
      expect.objectContaining({ url: expect.stringContaining('ne2609y.txt') }),
    ]),
  );
  expect(JSON.stringify(pair.content)).not.toContain('No row came back');
});

it('distinguishes December YTD and annual provenance even past the last row', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/')) return new Response('<a href="co2612y.txt"></a>');
    const date = url.endsWith('y.txt') ? '202612' : '2025';
    return new Response(`${countyHeader}\n${date},53,033,4,9,King County,${estimates}`);
  });
  const { year, ...input } = counties;
  const annual = { year, period: 'annual', last_month: '2025-12' };
  const ytd = { year: 2026, period: 'year_to_date', last_month: '2026-12' };
  for (const offset of [0, 1, 2]) {
    const query = await runToolContract(censusQueryData, {
      ...input,
      years: [2025, 2026],
      geography_fips: '53033',
      limit: 1,
      offset,
    });
    expect(query.structuredContent).toMatchObject({ sources: [annual, ytd], totalCount: 2 });
    expect(JSON.stringify(query.structuredContent)).not.toContain('"record"');
    expect(JSON.stringify(query.content)).toContain('co2025a.txt');
    const comparison = await runToolContract(censusCompareGeographies, {
      ...input,
      within: 'WA',
      year: 2026,
      offset,
    });
    expect(comparison.structuredContent).toMatchObject({ sources: [ytd], totalCount: 1 });
    for (const result of [query, comparison]) {
      expect(result.structuredContent).toHaveProperty(
        'notice',
        expect.stringContaining('January–December'),
      );
      expect(JSON.stringify(result.content)).toContain('January–December');
      expect(JSON.stringify(result.content)).toContain('co2612y.txt');
    }
  }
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
  [1984, '8499,2,500,20,380,,4,9,12,12,ANCHORAGE BOROUGH', '02000500', 'ANCHORAGE BOROUGH, Alaska'],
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
    const byCounty = await runToolContract(censusQueryData, {
      ...permits,
      year,
      geography_fips: geoid,
      county_fips: year === 1984 ? '020' : '163',
    });
    expect(byCounty.structuredContent).toMatchObject({ rows: [{ geography_geoid: geoid }] });
    expect(JSON.stringify(byCounty.content)).toContain(name);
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
  const request = vi.fn(async () => new Response(permitsByOffice));
  vi.stubGlobal('fetch', request);
  const files = new CensusFiles();
  const read = () =>
    files.query(
      'bps',
      {
        dataset: 'bps',
        year: 2025,
        geographyLevel: 'place',
        geographyFips: '082500',
        parentFips: '36',
        variables: ['UNITS'],
      },
      createMockContext(),
    );
  const {
    rows: [row],
    sources,
  } = await read();
  if (!row?.record?.COUNTY) throw new Error('Missing county');
  row.record.COUNTY.code = '999';
  delete row.record.PLACE;
  sources.splice(0);
  expect(await read()).toMatchObject({
    rows: [{ record: { COUNTY: { code: '005' }, PLACE: { code: '51000' } } }],
    sources: [{ publisher: 'U.S. Census Bureau' }],
  });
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
    const survives = expect(other).resolves.toMatchObject({
      rows: [{ geographyGeoid: '5358410' }],
    });
    const checks = Promise.all([expired, survives]);
    await vi.advanceTimersByTimeAsync(101);
    response.resolve(new Response(population));
    await checks;
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
it.each([
  ['census_query_data', censusQueryData, { geography_fips: '*' }],
  ['census_compare_geographies', censusCompareGeographies, {}],
] as const)('words the code limit of a file as its own in %s', async (_, tool, scope) => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const found = await runToolContract(censusSearchVariables, {
    dataset: 'pep/components',
    year: 2025,
    query: 'population',
    limit: 50,
  });
  const { variables } = found.structuredContent as { variables: { variable_code: string }[] };
  const codes = variables.map((variable) => variable.variable_code);
  expect(codes).toHaveLength(50);
  const result = await runToolContract(tool, {
    dataset: 'pep/components',
    year: 2025,
    geography_level: 'state',
    variables: codes,
    ...scope,
  });
  const message = '50 variable codes requested, but one pep/components call carries at most 49.';
  expect(result.structuredContent).toMatchObject({
    error: { message, data: { reason: 'too_many_variables', maxVariables: 49 } },
  });
  const text = JSON.stringify(result.content);
  expect(text).toContain(message);
  expect(text).not.toContain('Census API accepts');
  expect(request).not.toHaveBeenCalled();
});
