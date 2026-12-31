/**
 * @fileoverview The business-owner datasets, abscs and absnesd, through the data and discovery
 * tools: owner groups as filters and breakdowns, the industry column across the 2022 NAICS revision,
 * values withheld as 0 on some vintages and null on others, and the slow abscs state listing.
 * @module tests/tools/census-business-owners.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusListPredicateValues } from '@/mcp-server/tools/definitions/census-list-predicate-values.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { censusSearchVariables } from '@/mcp-server/tools/definitions/census-search-variables.tool.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import { readNotice } from '../helpers/markdown-readback.js';

const KING = 'King County, Washington';
const WA = 'Washington';

/** The code each filter takes when a query leaves it unset, with its published label. */
const DEFAULTS: Record<string, [code: string, label: string]> = {
  SEX: ['001', 'Total'],
  ETH_GROUP: ['001', 'Total'],
  RACE_GROUP: ['00', 'Total'],
  VET_GROUP: ['001', 'Total'],
  NAICS2017: ['00', 'Total for all sectors'],
  NAICS2022: ['00', 'Total for all sectors'],
};
const LABELS: Record<string, string> = {
  'SEX 002': 'Female',
  'SEX 003': 'Male',
  'SEX 004': 'Equally male-owned and female-owned',
  'RACE_GROUP 50': 'American Indian and Alaska Native',
  'RACE_GROUP 70': 'Native Hawaiian and Other Pacific Islander',
};

/** A published row: geography codes in order, name, the filters off their default, and its cells. */
type Published = readonly [
  geography: string,
  name: string,
  filters: Record<string, string>,
  cells: Record<string, string | null>,
];
const women = { SEX: '002' };
const firms = (FIRMPDEMP: string) => ({ FIRMPDEMP });

/** Rows as api.census.gov answered them on 2026-12-31, trimmed. */
const ROWS: Record<string, readonly Published[]> = {
  'abscs 2017 state': [['53', WA, women, firms('29770')]],
  'abscs 2020 state': [
    ['02', 'Alaska', women, firms('3830')],
    ['06', 'California', women, firms('171932')],
    ['29', 'Missouri', women, firms('24855')],
    ['30', 'Montana', women, firms('6336')],
    ['36', 'New York', women, firms('99018')],
    ['48', 'Texas', women, firms('94940')],
  ],
  'abscs 2020 metropolitan statistical area/micropolitan statistical area': [
    ['42660', 'Seattle-Tacoma-Bellevue, WA Metro Area', women, firms('19176')],
  ],
  'abscs 2021 state': [['53', WA, { NAICS2017: '72' }, firms('13582')]],
  'abscs 2022 state': [
    ['53', WA, { NAICS2022: '72' }, firms('13866')],
    ['53', WA, { NAICS2022: '1131' }, { FIRMPDEMP: '0', FIRMPDEMP_F: 'S', EMP: '0', EMP_F: 'c' }],
  ],
  'abscs 2023 county': [
    ['53 033', KING, { SEX: '003' }, { ...firms('28536'), FIRMPDEMP_S: '2.9' }],
    ['53 033', KING, { SEX: '004' }, { ...firms('7827'), FIRMPDEMP_S: '4.2' }],
    ['53 033', KING, {}, { ...firms('54078'), FIRMPDEMP_S: '1.8' }],
    ['53 033', KING, women, { ...firms('14047'), FIRMPDEMP_S: '5.1' }],
  ],
  'abscs 2024 state': [
    ['48', 'Texas', {}, firms('479432')],
    ['48', 'Texas', women, firms('110065')],
    ['53', WA, women, firms('37456')],
  ],
  'abscs 2024 county': [
    ['06 059', 'Orange County, California', women, firms('21035')],
    ['06 037', 'Los Angeles County, California', women, firms('65246')],
    ['17 031', 'Cook County, Illinois', women, firms('23949')],
    ['13 001', 'Appling County, Georgia', { RACE_GROUP: '40' }, firms('6')],
    ['13 001', 'Appling County, Georgia', {}, firms('287')],
    ['13 121', 'Fulton County, Georgia', { RACE_GROUP: '40' }, firms('4170')],
    ['13 121', 'Fulton County, Georgia', {}, firms('30683')],
    [
      '53 033',
      KING,
      { RACE_GROUP: '50' },
      { FIRMPDEMP: null, FIRMPDEMP_F: 'S', EMP: null, EMP_F: 'h' },
    ],
  ],
  'abscs 2017 economic place': [
    ['53 63000', 'Seattle city, Washington', {}, firms('22311')],
    ['09 98005', 'Balance of Litchfield County, Connecticut', {}, firms('248')],
  ],
  'absnesd 2018 state': [
    [
      '50',
      'Vermont',
      { RACE_GROUP: '70' },
      { FIRMPDEMP: '0', FIRMPDEMP_F: null, RCPPDEMP: '0', RCPPDEMP_F: 'B' },
    ],
  ],
  'absnesd 2023 county': [
    ['53 033', KING, women, { FIRMNOPD: '81000', FIRMALL: '95047', FIRMPDEMP: '14047' }],
  ],
};

const level = (name: string, geoLevelDisplay: string, requires?: string[]) => ({
  name,
  geoLevelDisplay,
  ...(requires && { requires, wildcard: requires, optionalWithWCFor: requires[0] }),
});
const NATIONAL = [
  level('us', '010'),
  level('state', '040'),
  level('metropolitan statistical area/micropolitan statistical area', '310'),
];
const COUNTY = level('county', '050', ['state']);
const ECONOMIC_PLACE = level('economic place', 'E60', ['state']);
/** The levels each vintage's geography.json lists, less the ones no test here asks for. */
const levelsOf = (dataset: string, year: number) => {
  const employers = dataset === 'abscs';
  const counties = employers ? year === 2017 || year >= 2022 : year >= 2021;
  const places = employers && [2017, 2022, 2024].includes(year);
  return [...NATIONAL, ...(counties ? [COUNTY] : []), ...(places ? [ECONOMIC_PLACE] : [])];
};

/** Every measure sits in several tables, so the published concept joins them and is dropped. */
const TABLES = 'AB2300CSA05,AB2300CSA01';
const variablesOf = (year: number) => {
  const dimension = (label: string, code: string) => ({
    label,
    concept: 'Annual Business Survey: one table;Annual Business Survey: another',
    group: TABLES,
    required: 'default displayed',
    predicateType: 'string',
    attributes: `${code}_LABEL`,
  });
  const measure = (label: string, code: string) => ({
    label,
    concept: 'Annual Business Survey: one table;Annual Business Survey: another',
    group: TABLES,
    predicateType: 'int',
    attributes: `${code}_F`,
  });
  const industry = year < 2022 ? 'NAICS2017' : 'NAICS2022';
  return {
    SEX: dimension('Sex code', 'SEX'),
    ETH_GROUP: dimension('Ethnicity code', 'ETH_GROUP'),
    RACE_GROUP: dimension('Race code', 'RACE_GROUP'),
    VET_GROUP: dimension('Veteran code', 'VET_GROUP'),
    [industry]: dimension(`${year < 2022 ? 2017 : 2022} NAICS code`, industry),
    FIRMPDEMP: measure('Number of employer firms', 'FIRMPDEMP'),
    FIRMPDEMP_S: {
      ...measure('Relative standard error of employer firms (%)', 'FIRMPDEMP_S'),
      predicateType: 'float',
    },
    EMP: measure('Number of employees', 'EMP'),
    RCPPDEMP: measure('Sales of employer firms ($1,000)', 'RCPPDEMP'),
    FIRMNOPD: measure('Number of nonemployer firms', 'FIRMNOPD'),
    FIRMALL: measure('Total number of employer and nonemployer firms', 'FIRMALL'),
    ucgid: { label: 'Uniform Census Geography Identifier clause', predicateType: 'ucgid' },
  };
};

/** Every data request, in order. */
const data: URL[] = [];

/** Answer a data request the way the Census API does: defaults on unset filters, 204 on no match. */
function answer(url: URL, dataset: string, year: number): Response {
  const { searchParams: params } = url;
  const [asked = '', codes = ''] = (params.get('for') ?? '').split(':');
  const parent = params.get('in')?.match(/state:([\d*]+)/)?.[1] ?? '*';
  const get = (params.get('get') ?? '').split(',');
  const filters = Object.keys(DEFAULTS).filter(
    (code) => !code.startsWith('NAICS') || code === (year < 2022 ? 'NAICS2017' : 'NAICS2022'),
  );
  const codeOf = (row: Published, filter: string) => row[2][filter] ?? DEFAULTS[filter]?.[0] ?? '';
  const rows = (ROWS[`${dataset} ${year} ${asked}`] ?? []).filter((row) => {
    const parts = row[0].split(' ');
    return (
      (codes === '*' || codes.split(',').includes(parts.at(-1) ?? '')) &&
      (parts.length === 1 || parent === '*' || parent === parts[0]) &&
      filters.every((filter) => {
        const sent = params.getAll(filter);
        if (sent.includes('*') || (sent.length === 0 && get.includes(filter))) return true;
        const code = codeOf(row, filter);
        return sent.length === 0 ? code === DEFAULTS[filter]?.[0] : sent.includes(code);
      })
    );
  });
  if (rows.length === 0) return new Response(null, { status: 204 });
  const echoed = filters.filter((filter) => params.has(filter) && !get.includes(filter));
  const geography = rows[0]?.[0].includes(' ') ? ['state', asked] : [asked];
  return Response.json([
    [...get, ...echoed, ...geography],
    ...rows.map((row) => [
      ...[...get, ...echoed].map((column) => {
        if (column === 'NAME') return row[1];
        if (filters.includes(column)) return codeOf(row, column);
        const filter = column.replace(/_LABEL$/, '');
        if (filters.includes(filter)) {
          const code = codeOf(row, filter);
          return LABELS[`${filter} ${code}`] ?? DEFAULTS[filter]?.[1] ?? code;
        }
        return row[3][column] ?? null;
      }),
      ...row[0].split(' '),
    ]),
  ]);
}

beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  data.length = 0;
  vi.stubEnv('CENSUS_API_KEY', 'fake');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    const [, year = '', dataset = '', rest] =
      url.pathname.match(/^\/data\/(\d{4})\/(abscs|absnesd)(?:\/(.*))?$/) ?? [];
    if (rest === 'geography.json') return Response.json({ fips: levelsOf(dataset, Number(year)) });
    if (rest === 'variables.json') return Response.json({ variables: variablesOf(Number(year)) });
    if (rest === 'groups.json') return Response.json({ groups: [] });
    expect([rest, dataset]).toEqual([undefined, expect.stringMatching(/^abs/)]);
    data.push(url);
    if (url.searchParams.get('for') === 'us:1' && url.searchParams.get('SEX') === '*')
      return Response.json([
        ['SEX_LABEL', 'SEX', 'us'],
        ['Male', '003', '1'],
        ['Equally male-owned and female-owned', '004', '1'],
        ['Total', '001', '1'],
        ['Female', '002', '1'],
      ]);
    return answer(url, dataset, Number(year));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Cell = {
  estimate: number | null;
  suppressed: boolean;
  suppression_reason?: string;
  flag?: { code: string; meaning: string };
};
type Row = {
  geography_fips: string;
  geography_geoid: string;
  geography_name: string;
  rank?: number;
  record?: Record<string, { code: string; label: string }>;
  share?: { percent: number | null };
  variables: Record<string, Cell>;
  year?: number;
};
type Result = Awaited<ReturnType<typeof runToolContract>>;
const structured = (result: Result) =>
  result.structuredContent as {
    rows: Row[];
    totalCount: number;
    notice?: string;
    error?: { message: string; data: { reason: string; recovery?: { hint?: string } } };
  };
const textOf = (result: Result) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
const query = (input: Record<string, unknown>) =>
  runToolContract(censusQueryData, { dataset: 'abscs', variables: ['FIRMPDEMP'], ...input });
const compare = (input: Record<string, unknown>) =>
  runToolContract(censusCompareGeographies, {
    dataset: 'abscs',
    variables: ['FIRMPDEMP'],
    ...input,
  });
const king = { geography_level: 'county', geography_fips: '53033' };
const washington = { geography_level: 'state', geography_fips: '53' };

describe('firms by owner (#211)', () => {
  it('counts every employer firm by default, and one owner group with its filter', async () => {
    const texas = { year: 2024, geography_level: 'state', geography_fips: '48' };
    const all = await query(texas);
    expect(structured(all).rows[0]?.variables.FIRMPDEMP?.estimate).toBe(479432);
    expect(structured(all).notice).toContain('SEX (Sex code) — the API applied "Total"');
    expect(textOf(all)).toContain('479,432');

    const owned = await query({ ...texas, predicates: women });
    expect(structured(owned).rows[0]?.variables.FIRMPDEMP?.estimate).toBe(110065);
    expect(structured(owned).notice).not.toContain('SEX (Sex code)');
    expect(textOf(owned)).toContain('110,065');
  });

  it('breaks a county down by owner sex, labelled and sorted', async () => {
    const result = await query({
      year: 2023,
      ...king,
      predicates: { SEX: '*' },
      sort_by: 'FIRMPDEMP',
    });
    expect(
      structured(result).rows.map((row) => [
        row.record?.SEX?.code,
        row.record?.SEX?.label,
        row.variables.FIRMPDEMP?.estimate,
      ]),
    ).toEqual([
      ['001', 'Total', 54078],
      ['003', 'Male', 28536],
      ['002', 'Female', 14047],
      ['004', 'Equally male-owned and female-owned', 7827],
    ]);
    for (const text of ['54,078', 'Female', '14,047', 'Equally male-owned and female-owned'])
      expect(textOf(result)).toContain(text);
  });

  it('returns a relative standard error as a plain number, never as a margin', async () => {
    const result = await query({
      year: 2023,
      ...king,
      variables: ['FIRMPDEMP', 'FIRMPDEMP_S'],
      predicates: women,
    });
    const [row] = structured(result).rows;
    expect(row?.variables.FIRMPDEMP_S).toEqual({ estimate: 5.1, suppressed: false });
    expect(row?.variables.FIRMPDEMP).not.toHaveProperty('moe');
    expect(textOf(result)).toContain('Relative standard error of employer firms (%)');
  });

  it('counts firms without employees and all firms on absnesd', async () => {
    const result = await query({
      dataset: 'absnesd',
      year: 2023,
      ...king,
      variables: ['FIRMNOPD', 'FIRMALL'],
      predicates: women,
    });
    expect(structured(result).rows).toMatchObject([
      { variables: { FIRMNOPD: { estimate: 81000 }, FIRMALL: { estimate: 95047 } } },
    ]);
    expect(textOf(result)).toContain('95,047');
  });

  it('reads a metro area', async () => {
    const result = await query({
      year: 2020,
      geography_level: 'metropolitan statistical area/micropolitan statistical area',
      geography_fips: '42660',
      predicates: women,
    });
    expect(structured(result).rows).toMatchObject([
      { variables: { FIRMPDEMP: { estimate: 19176 } } },
    ]);
  });

  it('lists the owner groups', async () => {
    const result = await runToolContract(censusListPredicateValues, {
      dataset: 'abscs',
      predicate: 'sex',
    });
    expect(result.structuredContent).toMatchObject({
      year: 2024,
      values: [
        { code: '001', label: 'Total' },
        { code: '002', label: 'Female' },
        { code: '003', label: 'Male' },
        { code: '004', label: 'Equally male-owned and female-owned' },
      ],
    });
    expect(textOf(result)).toContain('**`002`** — Female');
  });

  it('points a search for an owner group at the filters that hold it', async () => {
    const result = await runToolContract(censusSearchVariables, {
      dataset: 'abscs',
      query: 'women-owned',
    });
    const { notice } = result.structuredContent as { notice?: string };
    expect(notice).toContain('abscs (2024) filters on ETH_GROUP (Ethnicity code), NAICS2022');
    expect(notice).toContain('SEX (Sex code)');
    expect(textOf(result)).toContain('census_list_predicate_values');
  });
});

describe('across vintages (#211)', () => {
  it('compares 2017 and 2024', async () => {
    const result = await query({ years: [2017, 2024], ...washington, predicates: women });
    expect(
      structured(result).rows.map((row) => [row.year, row.variables.FIRMPDEMP?.estimate]),
    ).toEqual([
      [2017, 29770],
      [2024, 37456],
    ]);
  });

  it('returns the year that has counties and names the one that does not', async () => {
    const result = await query({ years: [2019, 2023], ...king });
    expect(structured(result).rows).toMatchObject([
      { year: 2023, variables: { FIRMPDEMP: { estimate: 54078 } } },
    ]);
    expect(structured(result).notice).toContain(
      'Geography level "county" does not exist in abscs (2019). Available levels: us, state, metropolitan statistical area/micropolitan statistical area.',
    );
    expect(textOf(result)).toContain('does not exist in abscs (2019)');
  });

  it('reads NAICS as each side of the 2022 revision names it', async () => {
    const result = await query({
      years: [2021, 2022],
      ...washington,
      predicates: { NAICS: '72' },
    });
    expect(
      structured(result).rows.map((row) => [row.year, row.variables.FIRMPDEMP?.estimate]),
    ).toEqual([
      [2021, 13582],
      [2022, 13866],
    ]);
    expect(structured(result).notice).toMatch(
      /^NAICS was read as NAICS2017 \(2021\) and NAICS2022 \(2022\)\./,
    );
  });

  it('names the published range for a sector code inside one', async () => {
    const result = await query({ year: 2024, ...washington, predicates: { NAICS2022: '44' } });
    expect(structured(result).error?.data).toMatchObject({
      reason: 'no_data',
      recovery: {
        hint: expect.stringContaining('abscs (2024) publishes sector 44-45 only as the range'),
      },
    });
  });
});

describe('a value that is withheld and one that is zero (#211)', () => {
  const STANDARDS = 'Withheld because the estimate did not meet publication standards';

  it.each([
    [
      'null on abscs 2024',
      { year: 2024, ...king, predicates: { RACE_GROUP: '50' } },
      'h',
      '2,500 to 4,999 employees',
    ],
    [
      '0 on abscs 2022',
      { year: 2022, ...washington, predicates: { NAICS2022: '1131' } },
      'c',
      '100 to 249 employees',
    ],
  ])('reads a withheld value stored as %s by its flag', async (_, scope, code, range) => {
    const result = await query({ ...scope, variables: ['FIRMPDEMP', 'EMP'] });
    expect(structured(result).rows[0]?.variables).toEqual({
      FIRMPDEMP: {
        estimate: null,
        suppressed: true,
        suppression_reason: STANDARDS,
        flag: { code: 'S', meaning: STANDARDS },
      },
      EMP: {
        estimate: null,
        suppressed: true,
        suppression_reason: expect.stringContaining(range),
        flag: { code, meaning: expect.stringContaining(range) },
      },
    });
    expect(textOf(result)).toContain(STANDARDS);
    expect(textOf(result)).toContain(range);
  });

  it('keeps an unflagged 0, beside a withheld 0 in the same row', async () => {
    const result = await query({
      dataset: 'absnesd',
      year: 2018,
      geography_level: 'state',
      geography_fips: '50',
      variables: ['FIRMPDEMP', 'RCPPDEMP'],
      predicates: { RACE_GROUP: '70' },
    });
    expect(structured(result).rows[0]?.variables).toMatchObject({
      FIRMPDEMP: { estimate: 0, suppressed: false },
      RCPPDEMP: { estimate: null, suppressed: true, flag: { code: 'B' } },
    });
    expect(textOf(result)).toContain('less than $1 million');
  });
});

describe('ranking (#211)', () => {
  it('ranks counties by women-owned firms', async () => {
    const result = await compare({ year: 2024, geography_level: 'county', predicates: women });
    expect(
      structured(result).rows.map((row) => [
        row.rank,
        row.geography_geoid,
        row.variables.FIRMPDEMP?.estimate,
      ]),
    ).toEqual([
      [1, '06037', 65246],
      [2, '17031', 23949],
      [3, '06059', 21035],
    ]);
    expect(data[0]?.searchParams.get('for')).toBe('county:*');
  });

  // One race alone over a state's counties takes the Census API 23 to 43 s, with its total under 2 s.
  it('asks for the total beside one owner group in a state, and leaves it out of the answer', async () => {
    const scope = { year: 2024, geography_level: 'county', predicates: { RACE_GROUP: '40' } };
    const ranked = await compare({ ...scope, within: '13' });
    expect(data.map((url) => url.searchParams.getAll('RACE_GROUP'))).toEqual([['40', '00']]);
    expect(structured(ranked).totalCount).toBe(2);
    expect(
      structured(ranked).rows.map((row) => [
        row.geography_geoid,
        row.variables.FIRMPDEMP?.estimate,
      ]),
    ).toEqual([
      ['13121', 4170],
      ['13001', 6],
    ]);

    data.length = 0;
    const listed = await query({ ...scope, geography_fips: '*', parent_fips: '13' });
    expect(structured(listed).totalCount).toBe(2);
    expect(structured(listed).rows.map((row) => row.record)).toEqual([undefined, undefined]);

    data.length = 0;
    await compare(scope);
    expect(data.map((url) => url.searchParams.getAll('RACE_GROUP'))).toEqual([['40']]);
  });

  it('ranks the states from two lists, reported as one scope', async () => {
    const result = await compare({ year: 2020, geography_level: 'state', predicates: women });
    expect(data.map((url) => url.searchParams.get('for')?.split(',').length)).toEqual([26, 25]);
    expect(structured(result).totalCount).toBe(6);
    expect(structured(result).rows.map((row) => [row.rank, row.geography_name])).toEqual([
      [1, 'California'],
      [2, 'New York'],
      [3, 'Texas'],
      [4, 'Missouri'],
      [5, 'Montana'],
      [6, 'Alaska'],
    ]);
  });

  it('pages a state listing in GEOID order across the two lists', async () => {
    const result = await query({
      year: 2020,
      geography_level: 'state',
      geography_fips: '*',
      predicates: women,
      limit: 3,
      offset: 2,
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 6,
      truncated: true,
      nextOffset: 5,
    });
    expect(structured(result).rows.map((row) => row.geography_fips)).toEqual(['29', '30', '36']);
  });

  it('says a share of a code over itself is 100, and how to get the share asked for', async () => {
    const result = await compare({
      year: 2024,
      geography_level: 'state',
      denominator: 'FIRMPDEMP',
      predicates: women,
    });
    expect(structured(result).rows.map((row) => row.share?.percent)).toEqual([100, 100]);
    const advice =
      'census_query_data with that dimension set to "*" returns the category and the total as rows to divide.';
    expect(structured(result).notice).toContain(advice);
    expect(readNotice(result)).toContain(advice);
  });
});

describe('places and territories (#211)', () => {
  it.each(['abscs', 'absnesd'])('says %s has no values for Puerto Rico', async (dataset) => {
    const reason = `${dataset} (2024) publishes no values for Puerto Rico (state 72)`;
    for (const result of [
      await query({ dataset, year: 2024, geography_level: 'state', geography_fips: '72' }),
      await query({ dataset, year: 2024, geography_level: 'county', geography_fips: '72127' }),
      await compare({ dataset, year: 2024, geography_level: 'county', within: 'PR' }),
    ]) {
      expect(structured(result).error?.data.reason).toBe('no_data');
      expect(structured(result).error?.data.recovery?.hint).toContain(reason);
      expect(textOf(result)).toContain(reason);
    }
  });

  it('reads a 2017 economic place by its place code or the GEOID its row returns', async () => {
    for (const scope of [
      { geography_fips: '63000', parent_fips: '53' },
      { geography_fips: '5363000' },
    ]) {
      const result = await query({ year: 2017, geography_level: 'economic place', ...scope });
      expect(structured(result).rows).toMatchObject([
        {
          geography_fips: '63000',
          geography_geoid: '5363000',
          variables: { FIRMPDEMP: { estimate: 22311 } },
        },
      ]);
    }
    const balance = await query({
      year: 2017,
      geography_level: 'economic place',
      geography_fips: '*',
      parent_fips: '09',
    });
    expect(structured(balance).notice).toContain('whose firms count toward the county');
  });

  it('says a place code needs its county, and which lookup gives the 8 digits', async () => {
    const result = await query({
      year: 2022,
      geography_level: 'economic place',
      geography_fips: '63000',
      parent_fips: '53',
      predicates: women,
    });
    expect(structured(result).error?.data.recovery?.hint).toMatch(
      /^"63000" is a 5-digit place code, and an economic place in abscs \(2022\) takes 8 digits, the county's 3 ahead of them\. census_resolve_geography with geography_type "economic place" returns them for the place name\. /,
    );
  });

  it('gives the 5-digit width when a 2022 economic place code finds nothing in 2017', async () => {
    const result = await query({
      year: 2017,
      geography_level: 'economic place',
      geography_fips: '03363000',
      parent_fips: '53',
    });
    expect(structured(result).error?.data.recovery?.hint).toContain(
      'read as its state code plus the 5-digit economic place code',
    );
  });
});
