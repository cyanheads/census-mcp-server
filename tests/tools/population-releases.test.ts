/**
 * @fileoverview Release and geography selection for public PEP downloads.
 * @module tests/tools/population-releases.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusGetVariable } from '@/mcp-server/tools/definitions/census-get-variable.tool.js';
import { censusListGeographies } from '@/mcp-server/tools/definitions/census-list-geographies.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

beforeEach(() => {
  initVariableCacheService();
  initCensusApiService();
  vi.stubEnv('CENSUS_API_KEY', '');
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  ['STNAME', true],
  ['NOT_A_COLUMN', false],
] as const)(
  'only directs a mixed lookup for %s to 2025 if that release publishes it',
  async (missing, older) => {
    const r = await runToolContract(censusGetVariable, {
      dataset: 'components',
      variables: ['POPESTIMATE2026', missing],
    });
    expect(r.structuredContent).toMatchObject({
      year: 2026,
      variables: [{ variable_code: 'POPESTIMATE2026' }],
      not_found: [{ code: missing }],
    });
    if (older) {
      expect(r.structuredContent).toMatchObject({ notice: expect.stringContaining('2025') });
      expect(JSON.stringify(r.content)).toContain('2025');
    } else {
      expect(r.structuredContent).not.toHaveProperty('notice');
      expect(JSON.stringify(r.content)).not.toContain('2025');
    }
  },
);

it('retains state and county identifiers in the 2025 release', async () => {
  const result = await runToolContract(censusGetVariable, {
    dataset: 'components',
    year: 2025,
    variables: ['STNAME', 'CTYNAME', 'COUNTY'],
  });
  expect(result.structuredContent).toMatchObject({
    variables: ['STNAME', 'CTYNAME', 'COUNTY'].map((variable_code) => ({
      variable_code,
      predicate_type: 'string',
    })),
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['components', 2026, 'NPOPCHG2026'],
  ['subcounty', 2010, 'CENSUS2010POP'],
  ['subcounty', 2020, 'POPESTIMATE2015'],
  ['components', 2025, 'CBSA'],
] as const)('discovers %s %i %s locally', async (dataset, year, code) => {
  const result = await runToolContract(censusGetVariable, { dataset, year, variables: [code] });
  expect(result.structuredContent).toMatchObject({ variables: [{ variable_code: code }] });
  expect(JSON.stringify(result.content)).toContain(code);
  expect(fetch).not.toHaveBeenCalled();
});

const cbsa = 'metropolitan statistical area/micropolitan statistical area';
const state = {
  dataset: 'components',
  geography_level: 'state',
  geography_fips: '53',
  variables: ['POPESTIMATE2026'],
};
const place = { dataset: 'subcounty', geography_level: 'place', geography_fips: '5358410' };
const rank = {
  dataset: 'components',
  geography_level: cbsa,
  variables: ['POPESTIMATE2025'],
  denominator: 'POPESTIMATE2024',
};

it.each([
  ['components', 2026, ['us', 'region', 'state']],
  ['components', 2025, ['state', 'county', cbsa]],
  ['subcounty', 2020, ['state', 'county', 'place', 'county subdivision']],
  ['subcounty', 2025, ['place', 'county subdivision']],
] as const)('restricts %s geography discovery to %i', async (dataset, year, levels) => {
  const result = await runToolContract(censusListGeographies, { dataset, year });
  expect(result.structuredContent).toMatchObject({
    year,
    totalLevels: levels.length,
    geography_levels: levels.map((geography_level) => ({ geography_level })),
  });
  expect(fetch).not.toHaveBeenCalled();
});

/** Keep the published component headers. Blank cells avoid repeating a hundred measures per fixture. */
function componentFile(release: 'counties' | 2025 | 2026, rows: Record<string, string>[]) {
  const year = release === 'counties' ? 2025 : release;
  const years = Array.from({ length: year - 2019 }, (_, i) => 2020 + i);
  const rates = ['BIRTH', 'DEATH', 'NATURALCHG', 'INTERNATIONALMIG', 'DOMESTICMIG', 'NETMIG'];
  const fields = [
    ...(release === 'counties'
      ? ['SUMLEV', 'REGION', 'DIVISION', 'STATE', 'COUNTY', 'STNAME', 'CTYNAME']
      : year === 2026
        ? ['SUMLEV', 'REGION', 'DIVISION', 'STATE', 'NAME']
        : ['CBSA', 'MDIV', 'STCOU', 'NAME', 'LSAD']),
    'ESTIMATESBASE2020',
    ...[
      'POPESTIMATE',
      year === 2026 ? 'NPOPCHG_' : 'NPOPCHG',
      'BIRTHS',
      'DEATHS',
      ...rates.slice(2),
      'RESIDUAL',
    ].flatMap((prefix) => years.map((y) => prefix + y)),
    ...(release !== 2025
      ? [
          'GQESTIMATESBASE2020',
          ...years.map((y) => `GQESTIMATES${y}`),
          ...rates.flatMap((prefix) => years.slice(1).map((y) => `R${prefix}${y}`)),
        ]
      : []),
  ];
  return [
    fields.join(','),
    ...rows.map((row) => fields.map((key) => row[key] ?? '').join(',')),
  ].join('\n');
}

it('pins legacy state identifiers, distinguishes county defaults and flags superseded states', async () => {
  const file = componentFile('counties', [
    {
      SUMLEV: '040',
      STATE: '53',
      COUNTY: '000',
      STNAME: 'Washington',
      CTYNAME: 'Washington',
      POPESTIMATE2025: '8001020',
    },
    {
      SUMLEV: '050',
      STATE: '53',
      COUNTY: '033',
      STNAME: 'Washington',
      CTYNAME: 'King County',
      POPESTIMATE2025: '2344939',
    },
  ]);
  vi.mocked(fetch).mockResolvedValueOnce(new Response(file));
  const variables = ['STNAME', 'CTYNAME', 'COUNTY', 'POPESTIMATE2025'];
  const legacy = await runToolContract(censusQueryData, { ...state, year: 2025, variables });
  expect(legacy.structuredContent).toMatchObject({
    year: 2025,
    notice: expect.stringContaining('2026'),
    rows: [
      {
        variables: {
          STNAME: { value: 'Washington' },
          CTYNAME: { value: 'Washington' },
          COUNTY: { value: '000' },
          POPESTIMATE2025: { estimate: 8001020 },
        },
      },
    ],
  });
  expect(JSON.stringify(legacy.content)).toContain('2026');
  const ranked = await runToolContract(censusCompareGeographies, {
    dataset: 'components',
    year: 2025,
    geography_level: 'state',
    variables: ['POPESTIMATE2025'],
  });
  expect(ranked.structuredContent).toMatchObject({ notice: expect.stringContaining('2026') });
  expect(JSON.stringify(ranked.content)).toContain('2026');
  const county = {
    dataset: 'components',
    geography_level: 'county',
    geography_fips: '53033',
    variables,
  };
  const current = await runToolContract(censusQueryData, county);
  expect(current.structuredContent).toMatchObject({
    year: 2025,
    rows: [{ variables: { COUNTY: { value: '033' }, POPESTIMATE2025: { estimate: 2344939 } } }],
  });
  expect(JSON.stringify(current.content)).not.toContain('2026');
  const wrong = await runToolContract(censusQueryData, { ...county, year: 2026 });
  expect(wrong.structuredContent).toMatchObject({
    error: { data: { reason: 'geography_not_supported' } },
  });
  expect(JSON.stringify(wrong.content)).toContain('2025');
  expect(fetch).toHaveBeenCalledTimes(1);
});

const washington = {
  SUMLEV: '040',
  STATE: '53',
  NAME: 'Washington',
  REGION: '4',
  DIVISION: '9',
  POPESTIMATE2025: '7994696',
  POPESTIMATE2026: '8023225',
  NPOPCHG_2026: '28529',
};

it('shares the national file across levels and preserves textual codes and signed change', async () => {
  const file = componentFile(2026, [
    {
      SUMLEV: '010',
      STATE: '00',
      NAME: 'United States',
      REGION: '0',
      POPESTIMATE2026: '342294771',
    },
    {
      SUMLEV: '020',
      STATE: '00',
      NAME: 'Northeast Region',
      REGION: '1',
      POPESTIMATE2026: '57909862',
    },
    { SUMLEV: '030', STATE: '00', NAME: 'New England', REGION: '1', DIVISION: '1' },
    washington,
    {
      SUMLEV: '040',
      STATE: '72',
      NAME: 'Puerto Rico',
      REGION: 'X',
      DIVISION: 'X',
      NPOPCHG_2026: '-8562',
    },
  ]);
  vi.mocked(fetch).mockResolvedValueOnce(new Response(file));
  const result = await runToolContract(censusQueryData, {
    ...state,
    geography_fips: '53,72',
    variables: [
      'SUMLEV',
      'REGION',
      'DIVISION',
      'NPOPCHG2026',
      'POPESTIMATE2025',
      'POPESTIMATE2026',
    ],
  });
  expect(result.structuredContent).toMatchObject({
    year: 2026,
    rows: [
      {
        geography_geoid: '53',
        variables: {
          SUMLEV: { value: '040' },
          NPOPCHG2026: { estimate: 28529 },
          POPESTIMATE2025: { estimate: 7994696 },
          POPESTIMATE2026: { estimate: 8023225 },
        },
      },
      {
        geography_geoid: '72',
        variables: {
          REGION: { value: 'X' },
          DIVISION: { value: 'X' },
          NPOPCHG2026: { estimate: -8562 },
        },
      },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('Puerto Rico');
  for (const [geography_level, estimate] of [
    ['us', 342294771],
    ['region', 57909862],
  ] as const) {
    const one = await runToolContract(censusQueryData, {
      ...state,
      geography_level,
      geography_fips: '1',
      variables: ['STATE', 'POPESTIMATE2026'],
    });
    expect(one.structuredContent).toMatchObject({
      rows: [
        {
          geography_geoid: '1',
          variables: { STATE: { value: '00' }, POPESTIMATE2026: { estimate } },
        },
      ],
    });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  componentFile(2026, [washington, washington]),
  componentFile(2026, [washington]).replace('NPOPCHG_2026', 'NPOPCHG2026'),
  componentFile(2026, [{ ...washington, STATE: '5' }]),
])('rejects duplicate identities, malformed codes and changed layouts', async (body) => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(body));
  const result = await runToolContract(censusQueryData, state);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_error', retryable: false } },
  });
});

it('keeps whole CBSAs across ranking, projection and paging', async () => {
  const file = componentFile(2025, [
    {
      CBSA: '27600',
      NAME: '"Jefferson, GA"',
      LSAD: 'Micropolitan Statistical Area',
      POPESTIMATE2024: '94302',
      POPESTIMATE2025: '99265',
    },
    {
      CBSA: '42660',
      NAME: '"Seattle-Tacoma-Bellevue, WA"',
      LSAD: 'Metropolitan Statistical Area',
      POPESTIMATE2024: '4100000',
      POPESTIMATE2025: '4161883',
      DOMESTICMIG2025: '-8422',
    },
    { CBSA: '42660', NAME: 'Everett', LSAD: 'Metropolitan Division', MDIV: '21794' },
    { CBSA: '42660', NAME: 'King County', LSAD: 'County or equivalent', STCOU: '53033' },
  ]);
  vi.mocked(fetch).mockResolvedValueOnce(new Response(file));
  const result = await runToolContract(censusCompareGeographies, { ...rank, limit: 1 });
  expect(result.structuredContent).toMatchObject({
    year: 2025,
    totalCount: 2,
    nextOffset: 1,
    rows: [{ rank: 1, geography_geoid: '27600', record: { AREA_TYPE: { code: 'M2' } } }],
  });
  expect(JSON.stringify(result.content)).toContain('Micropolitan statistical area');
  const past = await runToolContract(censusCompareGeographies, { ...rank, offset: 2 });
  expect(past.structuredContent).toMatchObject({ rows: [], totalCount: 2 });
  const metro = await runToolContract(censusQueryData, {
    dataset: 'components',
    geography_level: cbsa,
    geography_fips: '42660',
    variables: ['CBSA', 'LSAD', 'DOMESTICMIG2025'],
  });
  expect(metro.structuredContent).toMatchObject({
    rows: [
      {
        geography_geoid: '42660',
        record: { AREA_TYPE: { code: 'M1' } },
        variables: {
          CBSA: { value: '42660' },
          LSAD: { value: 'Metropolitan Statistical Area' },
          DOMESTICMIG2025: { estimate: -8422 },
        },
      },
    ],
  });
  expect(JSON.stringify(metro.content)).toContain('Metropolitan statistical area');
});

it.each(['RBIRTH2025', 'GQESTIMATES2025'])(
  'rejects unavailable CBSA denominator %s before download',
  async (denominator) => {
    const result = await runToolContract(censusCompareGeographies, { ...rank, denominator });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'variable_not_found',
          recovery: { hint: expect.stringMatching(/state.*county/) },
        },
      },
    });
    expect(JSON.stringify(result.content)).toMatch(/state.*county/);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('separates the July overlap, April census and missing vintage columns', async () => {
  const first =
    'SUMLEV,STATE,COUNTY,PLACE,COUSUB,NAME,STNAME,ESTIMATESBASE2000,POPESTIMATE2000,POPESTIMATE2001,POPESTIMATE2002,POPESTIMATE2003,POPESTIMATE2004,POPESTIMATE2005,POPESTIMATE2006,POPESTIMATE2007,POPESTIMATE2008,POPESTIMATE2009,CENSUS2010POP,POPESTIMATE2010\n162,53,000,58410,00000,Ridgefield city,Washington,2324,2384,2643,2897,3140,3410,3669,3910,4148,4378,4600,4763,4782\n061,09,001,00000,04720,Bethel town,Connecticut,18063,18095,18169,18228,18283,18291,18271,18223,18237,18343,18466,18584,18623';
  const second =
    'SUMLEV,STATE,COUNTY,PLACE,COUSUB,CONCIT,PRIMGEO_FLAG,FUNCSTAT,NAME,STNAME,ESTIMATESBASE2010,POPESTIMATE2010,POPESTIMATE2011,POPESTIMATE2012,POPESTIMATE2013,POPESTIMATE2014,POPESTIMATE2015,POPESTIMATE2016,POPESTIMATE2017,POPESTIMATE2018,POPESTIMATE2019,CENSUS2020POP\n162,53,000,58410,00000,00000,0,A,Ridgefield city,Washington,4781,4798,5003,5160,5470,5914,6203,6741,7612,7974,8765,10315\n050,09,001,00000,00000,00000,0,N,Fairfield County,Connecticut,916910,919717,929832,938418,944702,950424,952611,953776,954174,956966,957231,957430';
  vi.mocked(fetch).mockImplementation(
    async (url) => new Response(String(url).includes('sub-est00int.csv') ? first : second),
  );
  const result = await runToolContract(censusQueryData, {
    ...place,
    years: [2010, 2020],
    variables: ['POPESTIMATE2010'],
  });
  expect(result.structuredContent).toMatchObject({
    rows: [
      { year: 2010, variables: { POPESTIMATE2010: { estimate: 4782 } } },
      { year: 2020, variables: { POPESTIMATE2010: { estimate: 4798 } } },
    ],
  });
  const gaps = await runToolContract(censusQueryData, {
    ...place,
    years: [2010, 2020, 2025],
    variables: ['POPESTIMATE2015'],
  });
  expect(gaps.structuredContent).toMatchObject({
    rows: [{ year: 2020, variables: { POPESTIMATE2015: { estimate: 6203 } } }],
    notice: expect.stringMatching(/2010.*2025/),
  });
  expect(JSON.stringify(gaps.content)).toMatch(/2010.*2025/);
  for (const [year, geography_level, geography_fips, code, estimate] of [
    [2010, 'county subdivision', '0900104720', 'CENSUS2010POP', 18584],
    [2020, 'county', '09001', 'CENSUS2020POP', 957430],
  ] as const) {
    const local = await runToolContract(censusQueryData, {
      dataset: 'subcounty',
      year,
      geography_level,
      geography_fips,
      variables: [code, 'COUNTY'],
    });
    expect(local.structuredContent).toMatchObject({
      rows: [
        {
          geography_geoid: geography_fips,
          variables: { [code]: { estimate }, COUNTY: { value: '001' } },
        },
      ],
    });
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

const hintOf = (result: Awaited<ReturnType<typeof runToolContract>>) => {
  const { error } = result.structuredContent as {
    error: { data: { recovery: { hint: string } } };
  };
  expect(JSON.stringify(result.content)).toContain(
    JSON.stringify(error.data.recovery.hint).slice(1, -1),
  );
  return error.data.recovery.hint;
};

it.each([
  ['us', 2026, 'STNAME', ['Use NAME in place of STNAME'], ['2025']],
  ['region', 2026, 'COUNTY', ['Use year: 2025 and geography_level "state" or "county" for'], []],
  ['state', 2026, 'STNAME', ['Use year: 2025, or NAME in this release, for STNAME'], []],
  ['state', 2025, 'NAME', ['Use year: 2026, or STNAME in this release'], ['metropolitan']],
  ['county', 2025, 'NAME', ['CTYNAME with STNAME in place of NAME'], ['metropolitan', '2026']],
  ['state', 2025, 'POPESTIMATE2026', ['Use year: 2026 for POPESTIMATE2026'], []],
  [
    'county',
    2025,
    'POPESTIMATE2026',
    ['Use year: 2026 and geography_level "us", "region", or "state"'],
    [],
  ],
  [cbsa, 2025, 'RBIRTH2026', ['Use year: 2026 and geography_level "us", "region", or "state"'], []],
  ['state', 2025, 'LSAD', [`Use geography_level "${cbsa}" for LSAD`], ['2026']],
] as const)(
  'sends a %s query in %i for %s only where the column is published',
  async (geography_level, year, code, says, omits) => {
    const result = await runToolContract(censusQueryData, {
      dataset: 'components',
      geography_level,
      geography_fips: '*',
      year,
      variables: [code, 'NOT_A_COLUMN'],
    });
    const hint = hintOf(result);
    for (const text of says) expect(hint).toContain(text);
    for (const text of omits) expect(hint).not.toContain(text);
    expect(hint).toContain('census_search_variables');
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  [2025, 'POPESTIMATE2015', '2020'],
  [2025, 'POPESTIMATE2010', '2010 or 2020'],
  [2020, 'POPESTIMATE2025', '2025'],
])('names the subcounty release holding a column %i lacks: %s', async (year, code, releases) => {
  const hint = hintOf(
    await runToolContract(censusQueryData, { ...place, year, variables: [code] }),
  );
  expect(hint).toBe(`Use year: ${releases} for ${code}.`);
  expect(fetch).not.toHaveBeenCalled();
});

it('names the newer release in a lookup and for the levels only it covers', async () => {
  const lookup = await runToolContract(censusGetVariable, {
    dataset: 'components',
    year: 2025,
    variables: ['POPESTIMATE2025', 'POPESTIMATE2026'],
  });
  expect(lookup.structuredContent).toMatchObject({
    notice: expect.stringContaining('Use year: 2026 for POPESTIMATE2026'),
  });
  expect(JSON.stringify(lookup.content)).toContain('Use year: 2026');
  for (const geography_level of ['us', 'region']) {
    const result = await runToolContract(censusQueryData, {
      ...state,
      year: 2025,
      geography_level,
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'geography_not_supported' } },
    });
    expect(JSON.stringify(result.content)).toContain('Use year 2026');
  }
});

it.each([
  [['STNAME'], ''],
  [['STNAME', 'NOPE'], ' For NOPE, use census_search_variables'],
])('looks up %j by search only where no release has the column', async (variables, search) => {
  const hint = hintOf(
    await runToolContract(censusGetVariable, { dataset: 'components', variables }),
  );
  expect(hint).toContain(`Use year: 2025, or NAME in this release, for STNAME.${search}`);
  if (!search) expect(hint).not.toContain('census_search_variables');
});

it('says which estimate years a release covers when a year names none', async () => {
  for (const selector of [{ year: 2005 }, { years: [2005] }]) {
    const hint = hintOf(
      await runToolContract(censusQueryData, {
        ...place,
        ...selector,
        variables: ['POPESTIMATE2005'],
      }),
    );
    expect(hint).toContain('2010 covers 2000–2010, 2020 covers 2010–2019, 2025 covers 2020–2025');
  }
  const components = hintOf(await runToolContract(censusQueryData, { ...state, year: 2022 }));
  expect(components).toContain('2025 covers 2020–2025, 2026 covers 2020–2026');
});

it('keeps each recovery once when several releases fail', async () => {
  const missing = { ...place, variables: ['POPESTIMATE1999'] };
  const failed = await runToolContract(censusQueryData, { ...missing, years: [2010, 2020, 2025] });
  const hint = hintOf(failed);
  expect(hint).toContain('2010, 2020, 2025');
  expect(hint.match(/census_search_variables/g)).toHaveLength(1);
  const single = await runToolContract(censusQueryData, { ...missing, years: [2010] });
  expect(hintOf(single)).not.toContain('2010');

  vi.mocked(fetch).mockResolvedValueOnce(new Response(componentFile(2026, [washington])));
  const partial = await runToolContract(censusQueryData, {
    ...state,
    years: [2025, 2026],
  });
  expect(partial.structuredContent).toMatchObject({
    totalCount: 1,
    notice: expect.stringMatching(/POPESTIMATE2026.*Use year: 2026 for POPESTIMATE2026/),
  });
  expect(JSON.stringify(partial.content)).toContain('Use year: 2026');
});

/** Seattle in the three subcounty releases, each file under its published header. */
const seattleFiles: Record<string, string> = {
  'sub-est00int.csv':
    'SUMLEV,STATE,COUNTY,PLACE,COUSUB,NAME,STNAME,ESTIMATESBASE2000,POPESTIMATE2000,POPESTIMATE2001,POPESTIMATE2002,POPESTIMATE2003,POPESTIMATE2004,POPESTIMATE2005,POPESTIMATE2006,POPESTIMATE2007,POPESTIMATE2008,POPESTIMATE2009,CENSUS2010POP,POPESTIMATE2010\n162,53,000,63000,00000,Seattle city,Washington,563374,,,,,,573336,,,,,608660,610728',
  'sub-est2020int.csv':
    'SUMLEV,STATE,COUNTY,PLACE,COUSUB,CONCIT,PRIMGEO_FLAG,FUNCSTAT,NAME,STNAME,ESTIMATESBASE2010,POPESTIMATE2010,POPESTIMATE2011,POPESTIMATE2012,POPESTIMATE2013,POPESTIMATE2014,POPESTIMATE2015,POPESTIMATE2016,POPESTIMATE2017,POPESTIMATE2018,POPESTIMATE2019,CENSUS2020POP\n162,53,000,63000,00000,00000,0,A,Seattle city,Washington,,609927,,,,,672929,,,,,',
  'sub-est2025.csv':
    'SUMLEV,STATE,COUNTY,PLACE,COUSUB,CONCIT,PRIMGEO_FLAG,FUNCSTAT,NAME,STNAME,ESTIMATESBASE2020,POPESTIMATE2020,POPESTIMATE2021,POPESTIMATE2022,POPESTIMATE2023,POPESTIMATE2024,POPESTIMATE2025\n162,53,000,63000,00000,00000,0,A,Seattle city,Washington,,,,,,773205,',
};
const seattle = {
  dataset: 'pep/subcounty',
  geography_level: 'place',
  geography_fips: '5363000',
  years: [2010, 2020, 2025],
};

it('returns from each release the columns it publishes (#201)', async () => {
  vi.mocked(fetch).mockImplementation(
    async (url) => new Response(seattleFiles[String(url).split('/').at(-1) ?? '']),
  );
  const result = await runToolContract(censusQueryData, {
    ...seattle,
    variables: ['POPESTIMATE2005', 'POPESTIMATE2015', 'POPESTIMATE2024'],
  });
  const { rows, notice } = result.structuredContent as {
    rows: Array<{ year: number; variables: object }>;
    notice: string;
  };
  expect(rows.map(({ year, variables }) => [year, variables])).toEqual([
    [2010, { POPESTIMATE2005: { estimate: 573336, suppressed: false } }],
    [2020, { POPESTIMATE2015: { estimate: 672929, suppressed: false } }],
    [2025, { POPESTIMATE2024: { estimate: 773205, suppressed: false } }],
  ]);
  expect(notice).toBe(
    "Not published in every year, so left out of those years' rows: POPESTIMATE2005 (2020, 2025); POPESTIMATE2015 (2010, 2025); POPESTIMATE2024 (2010, 2020). An omitted code has no figure for that year, which is not zero.",
  );
  const rendered = result.content.map((block) => (block as { text: string }).text).join('\n');
  expect(rendered).toContain('- **POPESTIMATE2005:** 573,336');
  expect(rendered.match(/- \*\*POPESTIMATE2005:\*\* [\d,]+/g)).toHaveLength(1);
  // A missing column is known before the download, so each release is one file and one request.
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('names a column no requested release has, with its next step (#201)', async () => {
  vi.mocked(fetch).mockImplementation(
    async (url) => new Response(seattleFiles[String(url).split('/').at(-1) ?? '']),
  );
  const nowhere = await runToolContract(censusQueryData, {
    ...seattle,
    variables: ['POPESTIMATE1999', 'NAME'],
    years: [2010, 2020],
  });
  expect(nowhere.structuredContent).toMatchObject({
    totalCount: 2,
    notice: expect.stringMatching(
      /POPESTIMATE1999 \(2010, 2020\)\..* For 2010, 2020: Use census_search_variables with this dataset and year to find published column names\.$/,
    ),
  });
  // The one release that has the column was not requested, so naming it is a real step.
  const elsewhere = await runToolContract(censusQueryData, {
    ...seattle,
    variables: ['POPESTIMATE2005', 'NAME'],
    years: [2020, 2025],
  });
  expect(elsewhere.structuredContent).toMatchObject({
    totalCount: 2,
    notice: expect.stringMatching(/For 2020, 2025: Use year: 2010 for POPESTIMATE2005\.$/),
  });
  expect(JSON.stringify(elsewhere.content)).toContain('Use year: 2010 for POPESTIMATE2005');
  // The next step is worked out for the level the plural was read as (#206).
  const plural = await runToolContract(censusQueryData, {
    ...seattle,
    geography_level: 'places',
    variables: ['POPESTIMATE2005', 'NAME'],
    years: [2020, 2025],
  });
  expect(plural.structuredContent).toMatchObject({
    totalCount: 2,
    notice: expect.stringMatching(/For 2020, 2025: Use year: 2010 for POPESTIMATE2005\./),
  });
});

it('keeps explicit pep/components years and sibling file datasets scoped per release', async () => {
  const explicit2026 = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    year: 2026,
    geography_level: 'place',
    geography_fips: '*',
    parent_fips: '53',
    variables: ['POPESTIMATE2025'],
  });
  expect(explicit2026.structuredContent).toMatchObject({
    error: {
      message:
        'Geography level "place" does not exist in pep/components (2026). Available levels: us, region, state.',
      data: {
        reason: 'geography_not_supported',
        year: 2026,
        availableLevels: ['us', 'region', 'state'],
      },
    },
  });

  const explicit2025 = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    year: 2025,
    geography_level: 'place',
    geography_fips: '*',
    parent_fips: '53',
    variables: ['POPESTIMATE2025'],
  });
  expect(explicit2025.structuredContent).toMatchObject({
    error: {
      message: `Geography level "place" does not exist in pep/components (2025). Available levels: state, county, ${cbsa}.`,
      data: {
        reason: 'geography_not_supported',
        year: 2025,
        availableLevels: ['state', 'county', cbsa],
      },
    },
  });

  const years2026Only = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    years: [2026],
    geography_level: 'place',
    geography_fips: '*',
    parent_fips: '53',
    variables: ['POPESTIMATE2025'],
  });
  expect(years2026Only.structuredContent).toMatchObject({
    error: {
      message:
        'Geography level "place" does not exist in pep/components (2026). Available levels: us, region, state.',
      data: {
        reason: 'geography_not_supported',
        year: 2026,
        availableLevels: ['us', 'region', 'state'],
      },
    },
  });

  const yearsBoth = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    years: [2025, 2026],
    geography_level: 'place',
    geography_fips: '*',
    parent_fips: '53',
    variables: ['POPESTIMATE2025'],
  });
  expect(yearsBoth.structuredContent).toMatchObject({
    error: {
      message: expect.stringMatching(
        /pep\/components \(2025\)\. Available levels: state, county.*pep\/components \(2026\)\. Available levels: us, region, state\./,
      ),
      data: { reason: 'geography_not_supported' },
    },
  });

  const compareCounty2026 = await runToolContract(censusCompareGeographies, {
    dataset: 'pep/components',
    year: 2026,
    geography_level: 'county',
    within: '53',
    variables: ['POPESTIMATE2025'],
  });
  expect(compareCounty2026.structuredContent).toMatchObject({
    error: {
      message:
        'Geography level "county" does not exist in pep/components (2026). Use year 2025 or omit year to select the latest release for this level. Available levels in 2026: us, region, state.',
      data: { reason: 'geography_not_supported', year: 2026 },
    },
  });

  for (const level of ['state', 'county'] as const) {
    const subcounty = await runToolContract(censusQueryData, {
      dataset: 'pep/subcounty',
      geography_level: level,
      geography_fips: '*',
      variables: ['POPESTIMATE2025'],
    });
    expect(subcounty.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining(
          'Use year 2010 or 2020 for intercensal estimates, or pep/components for recent estimates.',
        ),
        data: { reason: 'geography_not_supported', year: 2025 },
      },
    });
  }

  const subcountyTract = await runToolContract(censusQueryData, {
    dataset: 'pep/subcounty',
    geography_level: 'tract',
    geography_fips: '*',
    parent_fips: '53',
    variables: ['POPESTIMATE2025'],
  });
  expect(subcountyTract.structuredContent).toMatchObject({
    error: {
      message:
        'Geography level "tract" does not exist in pep/subcounty (2025). Available levels: place, county subdivision.',
      data: { reason: 'geography_not_supported', year: 2025 },
    },
  });

  const bpsTract = await runToolContract(censusQueryData, {
    dataset: 'bps',
    geography_level: 'tract',
    geography_fips: '*',
    parent_fips: '53',
    variables: ['UNITS'],
  });
  expect(bpsTract.structuredContent).toMatchObject({
    error: {
      message: `Geography level "tract" does not exist in bps (2026). Available levels: state, county, place, ${cbsa}.`,
      data: { reason: 'geography_not_supported', year: 2026 },
    },
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['counties', 'county', 2025],
  ['msa', cbsa, 2025],
  ['nation', 'us', 2026],
  ['regions', 'region', 2026],
  ['states', 'state', 2026],
])(
  'picks the newest pep/components release for %j as for its published name (#206)',
  async (geography_level, level, release) => {
    // An unknown column fails before the file is read, naming the level and release picked.
    for (const definition of [censusQueryData, censusCompareGeographies]) {
      const result = await runToolContract(
        definition as typeof censusQueryData,
        {
          dataset: 'pep/components',
          geography_level,
          variables: ['NOT_A_COLUMN'],
          ...(definition === censusQueryData && { geography_fips: '*' }),
        } as never,
      );
      expect(result.structuredContent).toMatchObject({
        error: {
          message: `Unknown variables at ${level} in pep/components (${release}): NOT_A_COLUMN.`,
          data: { reason: 'variable_not_found', year: release },
        },
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('points counties in the 2026 pep/components release at 2025, as county is (#206)', async () => {
  const result = await runToolContract(censusQueryData, {
    dataset: 'pep/components',
    year: 2026,
    geography_level: 'counties',
    geography_fips: '*',
    parent_fips: '53',
    variables: ['POPESTIMATE2025'],
  });
  expect(result.structuredContent).toMatchObject({
    error: {
      message:
        'Geography level "counties" does not exist in pep/components (2026). Use year 2025 or omit year to select the latest release for this level. Available levels in 2026: us, region, state.',
      data: { reason: 'geography_not_supported', year: 2026 },
    },
  });
});

it.each(['place', 'tract', 'county subdivision'])(
  'lists all five pep/components levels with their releases when year is omitted for %s (#196)',
  async (geography_level) => {
    const expectedLevels = ['state', 'county', cbsa, 'us', 'region'];
    const expectedMessage = `Geography level "${geography_level}" does not exist in pep/components. Available levels: state (2025, 2026), county (2025), ${cbsa} (2025), us (2026), region (2026).`;

    const queryResult = await runToolContract(censusQueryData, {
      dataset: 'pep/components',
      geography_level,
      geography_fips: '*',
      parent_fips: '53',
      variables: ['POPESTIMATE2025'],
    });
    const compareResult = await runToolContract(censusCompareGeographies, {
      dataset: 'pep/components',
      geography_level,
      within: '53',
      variables: ['POPESTIMATE2025'],
    });

    for (const result of [queryResult, compareResult]) {
      expect(result.structuredContent).toMatchObject({
        error: {
          message: expectedMessage,
          data: {
            reason: 'geography_not_supported',
            dataset: 'pep/components',
            geographyLevel: geography_level,
            availableLevels: expectedLevels,
          },
        },
      });
      const errorData = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error.data;
      expect(errorData).not.toHaveProperty('year');
      const text = JSON.stringify(result.content);
      expect(text).toContain('pep/components. Available levels:');
      expect(text).not.toContain('pep/components (2026)');
      expect(text).toContain('county (2025)');
      expect(text).toContain(`${cbsa} (2025)`);
      expect(text).toContain('state (2025, 2026)');
      expect(text).toContain('us (2026)');
      expect(text).toContain('region (2026)');
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);
