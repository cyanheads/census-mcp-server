/**
 * @fileoverview The 2020 Island Areas files through the data and discovery tools: one area per
 * dataset, estates, placeholder rows, blank block populations and code lookups that stay in the area.
 * @module tests/tools/census-island-areas.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusListGeographies } from '@/mcp-server/tools/definitions/census-list-geographies.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { censusSearchVariables } from '@/mcp-server/tools/definitions/census-search-variables.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

const VI = 'United States Virgin Islands';
const MP = 'Commonwealth of the Northern Mariana Islands';

/** Published rows, trimmed from each file's listing: geography codes in order, then the total. */
const ROWS: Record<string, readonly (readonly [codes: string, name: string, total: string])[]> = {
  'dec/dpgu state': [['66', 'Guam', '153836']],
  'dec/dhcgu state': [['66', 'Guam', '153836']],
  'dec/dpvi state': [['78', VI, '87146']],
  'dec/dhcvi state': [['78', VI, '87146']],
  'dec/dpas state': [['60', 'American Samoa', '49710']],
  'dec/dhcas state': [['60', 'American Samoa', '49710']],
  'dec/dpmp state': [['69', MP, '47329']],
  'dec/dhcmp state': [['69', MP, '47329']],
  'dec/dpgu county subdivision': [
    ['66 010 00000', 'County subdivision not defined, Guam, Guam', '0'],
    ['66 010 04650', 'Agana Heights municipality, Guam, Guam', '3673'],
    ['66 010 07250', 'Agat municipality, Guam, Guam', '4515'],
  ],
  'dec/dpvi county subdivision': [
    ['78 010 00000', `Island subdivision not defined, St. Croix Island, ${VI}`, '0'],
    ['78 020 00000', `Island subdivision not defined, St. John Island, ${VI}`, '0'],
    ['78 030 00000', `Island subdivision not defined, St. Thomas Island, ${VI}`, '0'],
    ['78 010 14950', `Christiansted subdistrict, St. Croix Island, ${VI}`, '1866'],
  ],
  'dec/dpmp county subdivision': [
    ['69 085 00000', `Municipality subdivision not defined, Northern Islands, ${MP}`, '0'],
    ['69 100 00000', `Municipality subdivision not defined, Rota Municipality, ${MP}`, '0'],
    ['69 110 00000', `Municipality subdivision not defined, Saipan Municipality, ${MP}`, '0'],
    ['69 120 00000', `Municipality subdivision not defined, Tinian Municipality, ${MP}`, '0'],
    ['69 110 02000', `Saipan District 1, Saipan Municipality, ${MP}`, '9560'],
  ],
  'dec/dpvi estate': [
    ['78 010 00620', `Estate Allandale, St. Croix Island, ${VI}`, '0'],
    ['78 010 00800', `Estate All for the Better, St. Croix Island, ${VI}`, '114'],
  ],
};

const level = (
  name: string,
  geoLevelDisplay: string,
  requires?: string[],
  wildcard?: string[],
) => ({
  name,
  geoLevelDisplay,
  ...(requires && { requires }),
  ...(wildcard && { wildcard, optionalWithWCFor: wildcard[0] }),
});
const LEVELS = [
  level('state', '040'),
  level('county', '050', ['state'], ['state']),
  level('county subdivision', '060', ['state', 'county'], ['county']),
  level('place', '160', ['state'], ['state']),
];
/** An estate takes no wildcard county: the live geography.json declares none. */
const ESTATE = level('estate', '06V', ['state', 'county']);
const TRACT_LEVELS = [
  level('tract', '140', ['state', 'county'], ['county']),
  level('block', '100', ['state', 'county', 'tract'], ['county', 'tract']),
];

const count = (label: string, concept: string, group: string) => ({
  label,
  concept,
  group,
  predicateType: 'int',
});
const PROFILE = {
  DP1_0001C: count(
    'Number!!SEX AND AGE!!Total population',
    'GENERAL DEMOGRAPHIC CHARACTERISTICS',
    'DP1',
  ),
};
const TABLES = {
  P1_001N: count(' !!Total', 'TOTAL POPULATION', 'P1'),
  P12_001N: count(' !!Total:', 'HOUSEHOLD TYPE', 'P12'),
  H1_001N: count(' !!Total', 'HOUSING UNITS', 'H1'),
};
const SHARED = {
  GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  ucgid: { label: 'Uniform Census Geography Identifier clause', predicateType: 'ucgid' },
};

const data: URL[] = [];
const probes: string[] = [];

beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  data.length = 0;
  probes.length = 0;
  vi.stubEnv('CENSUS_API_KEY', 'fake');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    const [, dataset = '', rest = ''] =
      url.pathname.match(/^\/data\/2020\/(dec\/[a-z]+)(?:\/(.*))?$/) ?? [];
    const profile = dataset.startsWith('dec/dp');
    const variables = profile ? PROFILE : TABLES;
    if (rest === 'geography.json')
      return Response.json({
        fips: [
          ...LEVELS,
          ...(dataset.endsWith('vi') ? [ESTATE] : []),
          ...(profile ? [] : TRACT_LEVELS),
        ],
      });
    if (rest === 'variables.json') return Response.json({ variables: { ...variables, ...SHARED } });
    if (rest === 'groups.json') return Response.json({ groups: [] });
    const lookup = rest.match(/^(?:variables|groups)\/(\w+)\.json$/)?.[1];
    if (lookup) {
      probes.push(`${dataset} ${lookup}`);
      // dec/dp and dec/dhc publish the codes under other meanings, for the states alone.
      const holds =
        dataset === 'dec/dp' ||
        dataset === 'dec/dhc' ||
        Object.keys(variables).some((code) => code === lookup || code.startsWith(`${lookup}_`));
      return holds ? Response.json({ name: lookup }) : new Response('', { status: 404 });
    }
    data.push(url);
    const get = (url.searchParams.get('get') ?? '').split(',');
    const [asked = '', codes = ''] = (url.searchParams.get('for') ?? '').split(':');
    if (asked === 'block')
      return Response.json([
        [...get, 'state', 'county', 'tract', 'block'],
        [
          ...get.map((code) => ({ NAME: 'Block 1000, Guam', H1_001N: '4' })[code] ?? null),
          ...['66', '010', '950200', '1000'],
        ],
      ]);
    const columns = { 'county subdivision': 3, estate: 3, county: 2 }[asked] ?? 1;
    const parents = [...(url.searchParams.get('in') ?? '').matchAll(/(state|county):([\d*]+)/g)];
    const rows = (ROWS[`${dataset} ${asked}`] ?? []).filter(([ids]) => {
      const parts = ids.split(' ');
      return (
        parents.every(([, , code], i) => code === '*' || code === parts[i]) &&
        (codes === '*' || codes.split(',').includes(parts.at(-1) ?? ''))
      );
    });
    if (rows.length === 0) return new Response(null, { status: 204 });
    return Response.json([
      [...get, ...['state', 'county', asked].slice(0, columns - 1), asked],
      ...rows.map(([ids, name, total]) => [
        ...get.map((code) => (code === 'NAME' ? name : total)),
        ...ids.split(' '),
      ]),
    ]);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Result = Awaited<ReturnType<typeof runToolContract>>;
type Row = {
  geography_geoid: string;
  geography_name: string;
  variables: Record<string, { estimate: number | null; suppressed: boolean }>;
};
const structured = (result: Result) =>
  result.structuredContent as {
    rows: Row[];
    totalCount: number;
    notice?: string;
    error?: { message: string; data: { reason: string; recovery?: { hint?: string } } };
  };
const textOf = (result: Result) => JSON.stringify(result.content);
const hintOf = (result: Result) => structured(result).error?.data.recovery?.hint ?? '';
const query = (dataset: string, input: Record<string, unknown>) =>
  runToolContract(censusQueryData, {
    dataset,
    variables: [dataset.startsWith('dec/dp') ? 'DP1_0001C' : 'P1_001N'],
    ...input,
  });

describe('the 2020 Island Areas files (#210)', () => {
  it.each([
    ['dec/dpgu', 'DP1_0001C', '66', 153836],
    ['dec/dhcgu', 'P1_001N', '66', 153836],
    ['dec/dpvi', 'DP1_0001C', '78', 87146],
    ['dec/dhcvi', 'P1_001N', '78', 87146],
    ['dec/dpas', 'DP1_0001C', '60', 49710],
    ['dec/dhcas', 'P1_001N', '60', 49710],
    ['dec/dpmp', 'DP1_0001C', '69', 47329],
    ['dec/dhcmp', 'P1_001N', '69', 47329],
  ])('returns the %s total', async (dataset, code, state, total) => {
    for (const result of [
      await query(dataset, { geography_level: 'state', geography_fips: state }),
      await runToolContract(censusCompareGeographies, {
        dataset,
        variables: [code],
        geography_level: 'state',
      }),
    ]) {
      const [row] = structured(result).rows;
      expect(row?.geography_geoid).toBe(state);
      expect(row?.variables[code]?.estimate).toBe(total);
      expect(textOf(result)).toContain(total.toLocaleString('en-US'));
    }
  });

  it('says the file covers one area for a state outside it, without code-width advice', async () => {
    const reason =
      'dec/dpgu (2020) covers only Guam (state 66), so it has no rows for state 53. census_list_datasets lists the datasets that cover the states.';
    for (const result of [
      await query('dec/dpgu', { geography_level: 'state', geography_fips: '53' }),
      await query('dec/dpgu', {
        geography_level: 'county',
        geography_fips: '*',
        parent_fips: 'WA',
      }),
      await query('dec/dpgu', { geography_level: 'county', geography_fips: '53033' }),
      await runToolContract(censusCompareGeographies, {
        dataset: 'dec/dpgu',
        variables: ['DP1_0001C'],
        geography_level: 'county',
        within: '53',
      }),
    ]) {
      expect(structured(result).error?.data.reason).toBe('no_data');
      expect(hintOf(result)).toBe(reason);
      expect(textOf(result)).toContain('covers only Guam');
    }
    const partial = await query('dec/dpgu', {
      geography_level: 'state',
      geography_fips: '66,53',
    });
    expect(structured(partial).rows).toHaveLength(1);
    expect(structured(partial).notice).toBe(
      `No row came back for 1 of the 2 geography_fips codes: 53. ${reason}`,
    );
  });

  it("names another area's own files, and leaves dec/dp alone", async () => {
    const result = await query('dec/dpgu', { geography_level: 'state', geography_fips: '78' });
    expect(hintOf(result)).toMatch(
      /^dec\/dpgu \(2020\) publishes no values for the United States Virgin Islands \(state 78\): .*dec\/dpvi \(2020 population and housing profile\), dec\/dhcvi \(2020 population and housing tables\)/,
    );
    expect(textOf(result)).toContain('dec/dhcvi');
    expect(textOf(result)).not.toContain('covers only');
  });

  it('keeps the width advice for a county code the area does not have', async () => {
    const result = await query('dec/dpgu', {
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '66',
    });
    expect(hintOf(result)).toContain('Confirm the FIPS codes exist in dec/dpgu (2020)');
    expect(hintOf(result)).not.toContain('covers only');
  });

  it.each([
    ['dec/dpgu', '66', '1 of the 3 rows is a placeholder'],
    ['dec/dpvi', '78', '3 of the 4 rows are placeholders'],
    ['dec/dpmp', '69', '4 of the 5 rows are placeholders'],
  ])('counts the 00000 rows of %s as placeholders', async (dataset, state, words) => {
    const result = await query(dataset, {
      geography_level: 'county subdivision',
      geography_fips: '*',
      parent_fips: state,
      county_fips: '*',
    });
    expect(structured(result).notice).toContain(words);
    expect(textOf(result)).toContain(words);
  });

  it('reads an estate by code or full GEOID, and needs its county', async () => {
    const estate = { geography_level: 'estate' };
    for (const scope of [
      { geography_fips: '00800', parent_fips: '78', county_fips: '010' },
      { geography_fips: '7801000800' },
    ]) {
      const result = await query('dec/dpvi', { ...estate, ...scope });
      expect(structured(result).rows).toMatchObject([
        { geography_geoid: '7801000800', variables: { DP1_0001C: { estimate: 114 } } },
      ]);
      expect(data.at(-1)?.searchParams.get('for')).toBe('estate:00800');
      expect(data.at(-1)?.searchParams.get('in')).toBe('state:78 county:010');
    }
    const compared = await runToolContract(censusCompareGeographies, {
      dataset: 'dec/dpvi',
      variables: ['DP1_0001C'],
      ...estate,
      within: 'VI',
      within_county: '010',
      geographies: ['7801000800'],
    });
    expect(structured(compared).rows).toMatchObject([{ geography_geoid: '7801000800' }]);

    data.length = 0;
    const wildcard = await query('dec/dpvi', {
      ...estate,
      geography_fips: '*',
      parent_fips: '78',
      county_fips: '*',
    });
    expect(structured(wildcard).error?.data.reason).toBe('parent_required');
    expect(textOf(wildcard)).toContain('county');
    expect(data).toEqual([]);
  });

  it('sends estates of two islands as one ucgid list', async () => {
    await query('dec/dpvi', {
      geography_level: 'estate',
      geography_fips: '7801000800,7803008450',
    });
    expect(data.at(-1)?.searchParams.get('ucgid')).toBe('06V0000US7801000800,06V0000US7803008450');
  });

  it('leaves the population of a block null, never 0', async () => {
    const result = await query('dec/dhcgu', {
      variables: ['P1_001N', 'H1_001N'],
      geography_level: 'block',
      geography_fips: '*',
      parent_fips: '66',
      county_fips: '010',
      tract_fips: '950200',
    });
    expect(structured(result).rows).toMatchObject([
      {
        geography_geoid: '660109502001000',
        variables: {
          P1_001N: { estimate: null, suppressed: false },
          H1_001N: { estimate: 4 },
        },
      },
    ]);
    expect(textOf(result)).toContain('**P1_001N:** N/A');
  });

  it.each([
    // A code the file lacks, though dec/dp or dec/dhc holds it for the states.
    ['dec/dpgu', 'DP1_0160C', []],
    ['dec/dhcgu', 'P99_001N', []],
    // A code in the area's other file.
    ['dec/dpgu', 'P1_001N', ['dec/dhcgu P1_001N']],
    ['dec/dhcvi', 'DP1_0001C', ['dec/dpvi DP1_0001C']],
  ])('looks for a code %s lacks in the area alone: %s', async (dataset, code, asked) => {
    const result = await runToolContract(censusSearchVariables, { dataset, query: code });
    expect(probes).toEqual(asked);
    const notice = structured(result).notice ?? '';
    const [holder] = asked[0]?.split(' ') ?? [];
    if (holder) expect(notice).toContain(`${code} is in ${holder} — query that dataset instead.`);
    expect(notice).not.toMatch(/is in dec\/(?:dp|dhc)\b/);
    expect(textOf(result)).not.toMatch(/is in dec\/(?:dp|dhc)\b/);
  });

  it('shows example codes of the area itself', async () => {
    const result = await runToolContract(censusListGeographies, { dataset: 'dec/dhcvi' });
    const examples = Object.fromEntries(
      (
        result.structuredContent as {
          geography_levels: { geography_level: string; example: string }[];
        }
      ).geography_levels.map((entry) => [entry.geography_level, entry.example]),
    );
    expect(examples).toMatchObject({
      state: '78 (United States Virgin Islands)',
      county: '010 (St. Croix Island)',
      tract: '970100',
      place: '* (all)',
    });
    expect(textOf(result)).toContain('78 (United States Virgin Islands)');
    expect(textOf(result)).not.toContain('California');
    const states = await runToolContract(censusListGeographies, { dataset: 'dec/dhc' });
    expect(textOf(states)).toContain('06 (California)');
  });
});
