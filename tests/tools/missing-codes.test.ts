/**
 * @fileoverview Multi-year queries over vintages that lack some of the requested codes, run through
 * the real services over a fake Census API that rejects an unknown column the way the live one does.
 * Dictionaries and cells are trimmed from captured responses.
 * @module tests/tools/missing-codes.test
 */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { collectOmissions, queryPublishedCodes } from '@/mcp-server/tools/missing-codes.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import { dataRequests, stubWorkforceUpstream } from '../helpers/workforce-upstream.js';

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

interface Column {
  attributes?: string;
  concept?: string;
  group?: string;
  label: string;
  predicateType?: string;
  required?: string;
}

interface Vintage {
  /** Published cell of each column, or one list per row for a breakdown. */
  cells: Record<string, string | string[]>;
  variables: Record<string, Column>;
}

const acs = (code: string, label: string): Record<string, Column> => ({
  [`${code}E`]: {
    label,
    concept: `Table ${code.split('_')[0]}`,
    predicateType: 'int',
    group: code.split('_')[0] ?? '',
    attributes: `${code}EA,${code}M,${code}MA`,
  },
});
/** `GEO_ID` is filed under every table of its vintage, and `NAME` is listed only as its attribute. */
const geo = (tables: string): Record<string, Column> => ({
  GEO_ID: { label: 'Geography', attributes: 'NAME', group: tables },
  ucgid: { label: 'Uniform Census Geography Identifier clause' },
});
const dimension = (code: string, label: string): Record<string, Column> => ({
  [code]: {
    label,
    predicateType: 'string',
    required: 'default displayed',
    attributes: `${code}_F,${code}_LABEL`,
  },
});
const business = (naics: string): Record<string, Column> => ({
  ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
  ...dimension(naics, `${naics.slice(5)} NAICS code`),
  ...dimension('LFO', 'Legal form of organization code'),
  ucgid: { label: 'Uniform Census Geography Identifier clause' },
});

const population = { B01003_001M: '-555555555', B01003_001EA: '', B01003_001MA: '*****' };
const internet = Object.assign(
  {},
  ...['001', '013'].map((line) => acs(`B28002_${line}`, `Line ${line}`)),
);

/** The published vintages, keyed by `<year>/<dataset>`. */
let published: Record<string, Vintage>;
const vintages = (): Record<string, Vintage> => ({
  '2012/acs/acs5': {
    variables: { ...acs('B01003_001', 'Estimate!!Total'), ...geo('B01003') },
    cells: { ...population, B01003_001E: '1940777', GEO_ID: '0500000US53033' },
  },
  '2024/acs/acs5': {
    variables: {
      ...acs('B01003_001', 'Estimate!!Total'),
      ...internet,
      ...geo('B01003,B28002'),
    },
    cells: {
      ...population,
      B01003_001E: '2287171',
      B28002_001E: '930000',
      B28002_013E: '27350',
      GEO_ID: '0500000US53033',
    },
  },
  '2000/dec/pl': {
    variables: { PL001001: { label: 'Total', predicateType: 'int' } },
    cells: { PL001001: '1737034' },
  },
  '2010/dec/pl': {
    variables: { P001001: { label: 'Total', predicateType: 'int' } },
    cells: { P001001: '1931249' },
  },
  '2020/dec/pl': {
    variables: { P1_001N: { label: ' !!Total:', predicateType: 'int' } },
    cells: { P1_001N: '2269675' },
  },
  '2012/cbp': {
    variables: business('NAICS2012'),
    cells: {
      NAICS2012: ['00', '11', '72'],
      NAICS2012_LABEL: ['Total for all sectors', 'Agriculture', 'Accommodation and food services'],
      ESTAB: ['8565', '5', '1239'],
      ESTAB_F: ['', '', ''],
      LFO_LABEL: ['All establishments', 'All establishments', 'All establishments'],
    },
  },
  '2017/cbp': {
    variables: business('NAICS2017'),
    cells: {
      NAICS2017: ['00'],
      NAICS2017_LABEL: ['Total for all sectors'],
      ESTAB: ['9422'],
      ESTAB_F: [''],
      LFO_LABEL: ['All establishments'],
    },
  },
  ...Object.fromEntries(
    [2019, 2024].map((year) => [
      `${year}/acs/acs5/cprofile`,
      {
        variables: {
          [`CP03_${year}_001E`]: {
            label: `${year} Estimate`,
            predicateType: 'int',
            attributes: `CP03_${year}_001EA,CP03_${year}to${year - 5}_001SS`,
          },
        },
        cells: { [`CP03_${year}_001E`]: '100', [`CP03_${year}to${year - 5}_001SS`]: '*' },
      },
    ]),
  ),
});

const attributesOf = ({ variables }: Vintage) =>
  Object.values(variables).flatMap(({ attributes }) => attributes?.split(',') ?? []);

const level = (name: string, geoLevelDisplay: string, ...requires: string[]) => ({
  name,
  geoLevelDisplay,
  ...(requires.length > 0 && { requires, wildcard: requires, optionalWithWCFor: requires.at(-1) }),
});

let dataCalls: URL[];
let probes: string[];
/** Answers a data request in place of the vintage, or returns undefined to leave it alone. */
let intercept: ((url: URL, init?: RequestInit) => Promise<Response> | Response | undefined) | null;

function answer(url: URL, vintage: Vintage): Response {
  const listed = new Set([...Object.keys(vintage.variables), ...attributesOf(vintage)]);
  const columns: string[] = [];
  for (const column of getList(url)) {
    const table = /^group\((\w+)\)$/.exec(column)?.[1];
    if (table) {
      for (const [code, { group, attributes }] of Object.entries(vintage.variables))
        if (group === table) columns.push(code, ...(attributes?.split(',') ?? []));
    } else if (column === 'NAME' || listed.has(column)) {
      columns.push(column);
    } else {
      return new Response(`error: unknown variable '${column}'`, { status: 400 });
    }
  }
  const cell = (column: string, row: number) => {
    const value = vintage.cells[column];
    return (Array.isArray(value) ? value[row] : value) || null;
  };
  // A dimension named in get= is broken down; otherwise the default category is the only row.
  const named = columns.find((column) => /^NAICS\d{4}$/.test(column));
  const count = named ? (vintage.cells[named]?.length ?? 1) : 1;
  const collection = url.searchParams.has('ucgid');
  const [target = '', codes = ''] = (url.searchParams.get('for') ?? '').split(':');
  const parents = target === 'tract' ? ['state', 'county'] : ['state'];
  const places = collection
    ? [['0500000US53033']]
    : codes.split(',').map((code) => [...['53', '033'].slice(0, parents.length), code]);
  return Response.json([
    [...columns, ...(collection ? ['ucgid'] : [...parents, target])],
    ...places.flatMap((place) =>
      Array.from({ length: count }, (_, row) => [
        ...columns.map((column) =>
          column === 'NAME' ? 'King County, Washington' : cell(column, row),
        ),
        ...place,
      ]),
    ),
  ]);
}

const getList = (url: URL) => (url.searchParams.get('get') ?? '').split(',');

beforeEach(() => {
  initCensusApiService();
  initVariableCacheService();
  published = vintages();
  dataCalls = [];
  probes = [];
  intercept = null;
  vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname.replace('/data/', '');
    const metadata = /^(.+)\/(variables|geography)\.json$/.exec(path);
    if (metadata?.[2] === 'geography')
      return Response.json({
        fips: [
          level('state', '040'),
          level('county', '050', 'state'),
          level('tract', '140', 'state', 'county'),
        ],
      });
    const vintage = published[metadata?.[1] ?? path];
    if (metadata && vintage) return Response.json({ variables: vintage.variables });
    if (path.endsWith('.json')) {
      probes.push(path);
      return new Response(null, { status: 404 });
    }
    if (!vintage) return new Response(null, { status: 404 });
    dataCalls.push(url);
    return (await intercept?.(url, init)) ?? answer(url, vintage);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const king = { geography_level: 'county', geography_fips: '53033' };
const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
const requestsOf = (year: number) =>
  dataCalls.filter((url) => url.pathname.startsWith(`/data/${year}/`));

interface Answer {
  notice?: string;
  rows: Array<{
    applied_filters?: Record<string, string>;
    record?: Record<string, { code: string }>;
    variables: Record<string, { estimate: number | null; value?: string }>;
    year: number;
  }>;
  totalCount: number;
  variable_labels: Record<string, string>;
}
interface Failure {
  error: { code: number; data: Record<string, unknown>; message: string };
}

/** Run a query that must return rows, and check that `content[]` carries the notice too. */
async function query(input: Parameters<typeof runToolContract>[1]) {
  const result = await runToolContract(censusQueryData, input as never);
  expect(result.isError, text(result)).toBeFalsy();
  const data = result.structuredContent as unknown as Answer;
  if (data.notice) expect(text(result)).toContain(data.notice.slice(0, 40));
  return { ...data, notice: data.notice ?? '', text: text(result) };
}
async function fail(input: Parameters<typeof runToolContract>[1]) {
  const result = await runToolContract(censusQueryData, input as never);
  expect(result.isError).toBe(true);
  const { error } = result.structuredContent as unknown as Failure;
  const { hint } = error.data.recovery as { hint: string };
  return { ...error, hint, text: text(result) };
}
const estimates = ({ rows }: Pick<Answer, 'rows'>) =>
  rows.map(({ year, variables }) => [
    year,
    Object.fromEntries(Object.entries(variables).map(([code, cell]) => [code, cell.estimate])),
  ]);
const ZERO = 'An omitted code has no figure for that year, which is not zero.';

describe('a vintage that lacks some of the codes (#201)', () => {
  it('returns the codes it publishes, and names the rest once', async () => {
    const result = await query({
      ...king,
      dataset: 'acs/acs5',
      years: [2012, 2024],
      variables: ['B01003_001E', 'B28002_013E'],
    });
    expect(estimates(result)).toEqual([
      [2012, { B01003_001E: 1940777 }],
      [2024, { B01003_001E: 2287171, B28002_013E: 27350 }],
    ]);
    expect(result.notice).toBe(
      `Not published in every year, so left out of those years' rows: B28002_013E (2012). ${ZERO}`,
    );
    expect(result.text.match(/\*\*B28002_013E:\*\* 27,350/g)).toHaveLength(1);
    // One rejection and one answer, and no sibling dataset asked for a code another year returned.
    expect(requestsOf(2012).map(getList)).toEqual([
      ['NAME', 'B01003_001E', 'B28002_013E'],
      ['NAME', 'B01003_001E'],
    ]);
    expect(requestsOf(2024)).toHaveLength(1);
    expect(probes).toEqual([]);
  });

  it('follows a code renamed in every vintage, naming codes in the order requested', async () => {
    const result = await query({
      ...king,
      dataset: 'dec/pl',
      years: [2000, 2010, 2020],
      variables: ['PL001001', 'P001001', 'P1_001N'],
    });
    expect(estimates(result)).toEqual([
      [2000, { PL001001: 1737034 }],
      [2010, { P001001: 1931249 }],
      [2020, { P1_001N: 2269675 }],
    ]);
    expect(result.notice).toBe(
      `Not published in every year, so left out of those years' rows: PL001001 (2010, 2020); P001001 (2000, 2020); P1_001N (2000, 2010). ${ZERO}`,
    );
    for (const year of [2000, 2010, 2020]) expect(requestsOf(year)).toHaveLength(2);
  });

  it('keeps NAME, GEO_ID, margin, annotation, flag and label columns beside a missing code', async () => {
    const beside = ['NAME', 'GEO_ID', 'B01003_001E', 'B01003_001M', 'B01003_001EA', 'B01003_001MA'];
    const acsRows = await query({
      ...king,
      dataset: 'acs/acs5',
      years: [2012, 2024],
      variables: ['B28002_013E', ...beside],
    });
    expect(Object.keys(acsRows.rows[0]?.variables ?? {})).toEqual(beside);
    expect(acsRows.notice).toContain('rows: B28002_013E (2012).');

    const flags = ['ESTAB', 'ESTAB_F', 'LFO_LABEL'];
    const cbpRows = await query({
      ...king,
      dataset: 'cbp',
      years: [2012, 2017],
      variables: ['NAICS2012_F', ...flags],
    });
    expect(Object.keys(cbpRows.rows[1]?.variables ?? {})).toEqual(flags);
    expect(cbpRows.notice).toContain('rows: NAICS2012_F (2017).');
  });

  it('answers without a table the vintage lacks, naming it in the same sentence', async () => {
    const input = { ...king, dataset: 'acs/acs5', years: [2012, 2024], group: 'b28002' };
    const result = await query({ ...input, variables: ['B01003_001E'] });
    expect(result.rows[0]?.variables).toEqual({
      B01003_001E: { estimate: 1940777, suppressed: false },
    });
    expect(Object.keys(result.rows[1]?.variables ?? {})).toEqual([
      'B01003_001E',
      'B28002_001E',
      'B28002_001M',
      'B28002_013E',
      'B28002_013M',
    ]);
    expect(result.notice).toContain(`rows: table B28002 (2012). ${ZERO}`);
    expect(dataCalls).toHaveLength(2);
    expect(probes).toEqual([]);

    // Without codes of its own the table is the whole query, so the vintage stays a gap.
    const alone = await query(input);
    expect(alone.rows.map(({ year }) => year)).toEqual([2024]);
    expect(alone.notice).toContain('Table B28002 not found in acs/acs5 (2012).');
    expect(alone.notice).not.toContain('Not published in every year');

    // Everything the query names is missing in 2012: one gap that names all of it.
    const both = await query({ ...input, variables: ['B28002_013E'] });
    expect(both.rows.map(({ year }) => year)).toEqual([2024]);
    expect(both.notice).toContain(
      'Variable code not found in acs/acs5 (2012): B28002_013E. Table B28002 not found in acs/acs5 (2012).',
    );
  });

  it('still answers when a missing table leaves its codes to count against the column limit', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `B28002_${String(i + 1).padStart(3, '0')}`);
    const current = published['2024/acs/acs5'];
    if (!current) throw new Error('fixture');
    Object.assign(current.variables, ...lines.map((line) => acs(line, line)));
    const input = { ...king, dataset: 'acs/acs5', group: 'B28002' };
    const variables = ['B01003_001E', ...lines.map((line) => `${line}E`)];
    const result = await query({ ...input, years: [2012, 2024], variables });
    expect(result.rows[0]?.variables).toEqual({
      B01003_001E: { estimate: 1940777, suppressed: false },
    });
    expect(result.rows[1]?.year).toBe(2024);
    expect(requestsOf(2012).map(getList)).toEqual([['NAME', 'B01003_001E']]);

    // Codes the vintage does publish can pass the limit too, and then the year is still only a gap.
    const older = published['2012/acs/acs5'];
    if (!older) throw new Error('fixture');
    const extra = Array.from({ length: 50 }, (_, i) => `B01001_${String(i + 1).padStart(3, '0')}`);
    for (const vintage of [older, current])
      Object.assign(vintage.variables, ...extra.map((line) => acs(line, line)));
    const listed = Array.from({ length: 49 }, (_, i) => `${extra[i]}E`);
    initVariableCacheService();
    const full = await query({
      ...input,
      years: [2012, 2024],
      variables: [...listed, `${extra[49]}E`.replace('B01001_050E', 'B28002_001E')],
    });
    expect(full.rows.map(({ year }) => year)).toEqual([2012, 2024]);
    expect(Object.keys(full.rows[0]?.variables ?? {})).toEqual(listed);
  });

  it('keeps record code order in a year that lacks the sort_by code', async () => {
    const result = await query({
      ...king,
      dataset: 'cbp',
      years: [2012, 2017],
      variables: ['ESTAB', 'NAICS2017_LABEL'],
      predicates: undefined,
      sort_by: 'NAICS2017_LABEL',
    });
    expect(result.notice).toContain(
      '2012: Rows are in record code order because sort_by NAICS2017_LABEL is not published in cbp.',
    );
    expect(result.notice).not.toContain('2017: Rows are in record code order');

    // Several records to order: 2012 breaks down by industry, and only 2017 has the code sorted on.
    const breakdown = published['2017/cbp'];
    if (!breakdown) throw new Error('fixture');
    breakdown.variables.EMP = { label: 'Number of employees', predicateType: 'int' };
    breakdown.cells.EMP = ['100'];
    initVariableCacheService();
    const rows = await query({
      ...king,
      dataset: 'cbp',
      years: [2012, 2017],
      variables: ['NAICS2012', 'ESTAB', 'EMP'],
      sort_by: 'emp',
    });
    expect(rows.rows.map(({ year, record }) => [year, record?.NAICS2012?.code])).toEqual([
      [2012, '00'],
      [2012, '11'],
      [2012, '72'],
      [2017, undefined],
    ]);
    expect(rows.notice).toContain('because sort_by EMP is not published in cbp.');
  });

  it('gives the default of a dimension whose own column was left out', async () => {
    const result = await query({
      ...king,
      dataset: 'cbp',
      years: [2012, 2017],
      variables: ['NAICS2012', 'ESTAB'],
    });
    const total = result.rows.at(-1);
    expect(total).toMatchObject({
      year: 2017,
      variables: { ESTAB: { estimate: 9422 } },
      applied_filters: { NAICS2017: 'Total for all sectors' },
    });
    expect(result.rows.filter(({ year }) => year === 2012)).toHaveLength(3);
    expect(getList(requestsOf(2017).at(-1) as URL)).toContain('NAICS2017_LABEL');
  });

  it('keeps a missing predicate a gap beside a missing code', async () => {
    const result = await query({
      ...king,
      dataset: 'cbp',
      years: [2012, 2017],
      variables: ['ESTAB', 'NAICS2012_F'],
      predicates: { NAICS2017: '00' },
    });
    expect(result.rows.map(({ year }) => year)).toEqual([2017]);
    expect(result.notice).toContain('NAICS2017 is not a variable in cbp (2012).');
    expect(result.notice).toContain('rows: NAICS2012_F (2017).');
    expect(requestsOf(2012)).toHaveLength(0);
  });

  it('names a code no year publishes for every year, with its next step', async () => {
    const input = { ...king, dataset: 'acs/acs5', years: [2012, 2024] };
    const search =
      'Call census_search_variables to find valid codes for this dataset and year, or census_get_variable to confirm one.';
    const result = await query({ ...input, variables: ['BOGUS_PT', 'B01003_001E'] });
    expect(estimates(result)).toEqual([
      [2012, { B01003_001E: 1940777 }],
      [2024, { B01003_001E: 2287171 }],
    ]);
    expect(result.notice).toBe(
      `Not published in every year, so left out of those years' rows: BOGUS_PT (2012, 2024). ${ZERO} For 2012, 2024: ${search}`,
    );

    const alone = await fail({ ...input, variables: ['BOGUS_PT'] });
    expect(alone).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'variable_not_found', missingCodes: ['BOGUS_PT'] },
      hint: `For 2012, 2024: ${search}`,
    });
    // Every code a year lacks is named, not only the one the rejection named.
    const several = await fail({ ...input, years: [2012], variables: ['BOGUS_PT', 'B28002_013E'] });
    expect(several.message).toBe(
      'Variable codes not found in acs/acs5 (2012): BOGUS_PT, B28002_013E.',
    );
    expect(several.data.missingCodes).toEqual(['BOGUS_PT', 'B28002_013E']);
  });

  it('asks a sibling dataset only for a code no year returned', async () => {
    published['2012/acs/acs1'] = { variables: {}, cells: {} };
    const stub = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) =>
      String(input).endsWith('/acs/acs5/subject/variables/S1701_C03_001E.json')
        ? Promise.resolve(Response.json({ name: 'S1701_C03_001E', label: 'Percent' }))
        : stub(input, init),
    );
    const result = await query({
      ...king,
      dataset: 'acs/acs5',
      years: [2012, 2024],
      variables: ['B01003_001E', 'S1701_C03_001E', 'B28002_013E'],
    });
    expect(result.notice).toContain('S1701_C03_001E (2012, 2024); B28002_013E (2012).');
    expect(result.notice).toContain(
      'For 2012, 2024: S1701_C03_001E is in acs/acs5/subject — query that dataset instead.',
    );
    expect(probes).toEqual([]);
  });

  it('drops a listed code the API rejects all the same, one request at a time', async () => {
    intercept = (url) => {
      const refused = getList(url).find((code) => /^B28002_/.test(code));
      return refused
        ? new Response(`error: unknown variable '${refused}'`, { status: 400 })
        : undefined;
    };
    const result = await query({
      ...king,
      dataset: 'acs/acs5',
      years: [2024],
      variables: ['B28002_013E', 'B01003_001E', 'B28002_001E'],
    });
    expect(estimates(result)).toEqual([[2024, { B01003_001E: 2287171 }]]);
    expect(dataCalls.map(getList)).toEqual([
      ['NAME', 'B28002_013E', 'B01003_001E', 'B28002_001E'],
      ['NAME', 'B01003_001E', 'B28002_001E'],
      ['NAME', 'B01003_001E'],
    ]);
    expect(result.notice).toContain('rows: B28002_013E (2024); B28002_001E (2024).');
  });

  it("names a comparison profile's mixed-case column as the year that has it spells it", async () => {
    const result = await query({
      ...king,
      dataset: 'acs/acs5/cprofile',
      years: [2019, 2024],
      variables: ['cp03_2024to2019_001ss', 'CP03_2019_001E'],
    });
    expect(result.notice).toContain('rows: CP03_2024to2019_001SS (2019); CP03_2019_001E (2024).');
  });
});

describe('the second request (#201)', () => {
  it('carries a collection scope', async () => {
    const result = await query({
      dataset: 'acs/acs5',
      ucgid: 'pseudo(0400000US53$0500000)',
      years: [2012, 2024],
      variables: ['B01003_001E', 'B28002_013E'],
    });
    expect(estimates(result)).toEqual([
      [2012, { B01003_001E: 1940777 }],
      [2024, { B01003_001E: 2287171, B28002_013E: 27350 }],
    ]);
    expect(requestsOf(2012).map((url) => url.searchParams.get('ucgid'))).toEqual([
      'pseudo(0400000US53$0500000)',
      'pseudo(0400000US53$0500000)',
    ]);
  });

  it('sends every chunk of a long geography list again after one rejection', async () => {
    // 1,000 tracts of 9 encoded bytes each, past the 7,400 bytes one request can carry.
    const codes = Array.from({ length: 1_000 }, (_, i) => String((i + 1) * 100).padStart(6, '0'));
    const result = await query({
      dataset: 'acs/acs5',
      geography_level: 'tract',
      parent_fips: '53',
      county_fips: '033',
      geography_fips: codes.join(','),
      years: [2012, 2024],
      variables: ['B01003_001E', 'B28002_013E'],
      limit: 1,
    });
    expect(result.totalCount).toBe(2_000);
    const [rejected, ...answered] = requestsOf(2012);
    expect(getList(rejected as URL)).toContain('B28002_013E');
    expect(answered.length).toBe(requestsOf(2024).length);
    expect(answered.length).toBeGreaterThan(1);
    const asked = answered.flatMap((url) => url.searchParams.get('for')?.split(':')[1]?.split(','));
    expect(asked).toEqual(codes);
    for (const url of answered) expect(getList(url)).not.toContain('B28002_013E');
  });

  it('plans its columns again, so a flag the first request had no room for is read', async () => {
    const measures = Array.from({ length: 24 }, (_, i) => `MEASURE${i}`);
    const gone = Array.from({ length: 24 }, (_, i) => `RENAMED${i}`);
    const columns = (codes: string[]) =>
      Object.fromEntries(
        codes.map((code) => [
          code,
          { label: code, predicateType: 'int', attributes: `${code}_F` } satisfies Column,
        ]),
      );
    published['2012/cbp'] = {
      variables: columns(measures),
      cells: { MEASURE23: '0', MEASURE23_F: 'D' },
    };
    published['2017/cbp'] = { variables: columns([...measures, ...gone]), cells: {} };
    const result = await query({
      ...king,
      dataset: 'cbp',
      years: [2012, 2017],
      variables: [...gone, ...measures],
    });
    expect(result.rows[0]?.variables.MEASURE23).toMatchObject({ estimate: null, suppressed: true });
    const [first, second] = requestsOf(2012).map(getList);
    expect(first).toHaveLength(50);
    expect(first).not.toContain('MEASURE23_F');
    expect(second).toHaveLength(49);
    expect(second).toContain('MEASURE23_F');
    // The year that sends every code has no room for the flags, and says so for itself alone.
    expect(result.notice).toContain('2017: Flags were not checked for');
    expect(result.notice).not.toContain('2012: Flags were not checked');
  });

  it('refuses a request over the column limit before sending any', async () => {
    const variables = Array.from(
      { length: 50 },
      (_, i) => `B01001_${String(i + 1).padStart(3, '0')}E`,
    );
    const error = await fail({ ...king, dataset: 'acs/acs5', years: [2012, 2024], variables });
    expect(error.data).toMatchObject({ reason: 'too_many_variables', requested: 50 });
    expect(dataCalls).toHaveLength(0);
  });
});

describe('a second request that gets no answer (#201)', () => {
  const input = {
    ...king,
    dataset: 'acs/acs5',
    variables: ['B01003_001E', 'B28002_013E'],
  };
  const lacksInternet = (url: URL) =>
    url.pathname.includes('/2012/') && !getList(url).includes('B28002_013E');

  it('leaves the year a gap beside the others, saying what was asked', async () => {
    intercept = (url) =>
      lacksInternet(url) ? new Response('error: bad request', { status: 400 }) : undefined;
    const result = await query({ ...input, years: [2012, 2024] });
    expect(result.rows.map(({ year }) => year)).toEqual([2024]);
    expect(result.notice).toContain('Census API returned HTTP 400 for acs/acs5 (2012).');
    expect(result.notice).toContain(
      'That request had left out what the vintage does not publish: B28002_013E.',
    );
    expect(result.notice).toContain('For 2012: Change the query');

    // With nothing else to return, the failure is the upstream one, so a caller knows to retry.
    const alone = await fail({ ...input, years: [2012] });
    expect(alone.data).toMatchObject({ reason: 'upstream_error', missingCodes: ['B28002_013E'] });
  });

  it('leaves the year a gap when only its table was missing', async () => {
    intercept = (url) =>
      lacksInternet(url) ? new Response('error: bad request', { status: 400 }) : undefined;
    const result = await query({
      ...input,
      variables: ['B01003_001E'],
      group: 'B28002',
      years: [2012, 2024],
    });
    expect(result.rows.map(({ year }) => year)).toEqual([2024]);
    expect(result.notice).toContain('does not publish: table B28002.');
  });

  it('still fails the call on a first request the API refuses for another reason', async () => {
    intercept = (url) =>
      url.pathname.includes('/2012/')
        ? new Response('error: bad request', { status: 400 })
        : undefined;
    const error = await fail({ ...input, years: [2012, 2024] });
    expect(error.data).toMatchObject({ reason: 'upstream_error', year: 2012 });
    expect(error.data).not.toHaveProperty('missingCodes');
  });

  it("spends the call's one 50-second budget", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const startedAt = Date.now();
    let rejectedAt = 0;
    intercept = async (url, init) => {
      if (!url.pathname.includes('/2012/'))
        return answer(url, published['2024/acs/acs5'] as Vintage);
      if (!lacksInternet(url)) {
        // The rejection itself takes 10 s, longer than one retry-free attempt of the resend may add.
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        rejectedAt = Date.now();
        return new Response("error: unknown variable 'B28002_013E'", { status: 400 });
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    };
    let settledAt = 0;
    const pending = query({ ...input, years: [2012, 2024] }).finally(() => {
      settledAt = Date.now();
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;
    expect(rejectedAt - startedAt).toBeGreaterThanOrEqual(10_000);
    expect(settledAt - startedAt).toBeLessThanOrEqual(50_000);
    expect(result.rows.map(({ year }) => year)).toEqual([2024]);
    expect(result.notice).toMatch(/did not finish answering for acs\/acs5 \(2012\)/);
  });

  it('reads a cancellation as a cancellation, before and during it', async () => {
    for (const during of ['rejection', 'answer'] as const) {
      dataCalls = [];
      const controller = new AbortController();
      intercept = (url, init) => {
        if (lacksInternet(url) !== (during === 'answer')) return;
        if (!url.pathname.includes('/2012/')) return;
        controller.abort();
        return during === 'rejection'
          ? new Response("error: unknown variable 'B28002_013E'", { status: 400 })
          : Promise.reject(init?.signal?.reason);
      };
      const result = await runToolContract(
        censusQueryData,
        { ...input, years: [2012] },
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as unknown as Failure;
      expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(text(result)).not.toContain('B28002_013E');
      expect(dataCalls).toHaveLength(during === 'rejection' ? 1 : 2);
    }
  });
});

describe('queries that still fail on an unknown code (#201)', () => {
  it.each([
    [{ dataset: 'acs/acs5', year: 2012, variables: ['B01003_001E', 'B28002_013E'] }, 1],
    [{ dataset: 'acs/acs5', variables: ['B01003_001E', 'BOGUS_PT'] }, 1],
  ])('fails %j as one vintage', async (input, requests) => {
    const error = await fail({ ...king, ...input });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'variable_not_found' },
      hint: 'Call census_search_variables to find valid codes for this dataset and year, or census_get_variable to confirm one. The Census API names only the first unknown code in a request, so check the others before retrying.',
    });
    expect(dataCalls).toHaveLength(requests);
  });

  it('fails a series, whose one dictionary covers every year', async () => {
    const { answer: _unused, ...series } = {
      answer: null,
      dataset: 'timeseries/poverty/saipe',
      variables: ['SAEPOVRTALL_PT', 'BOGUS_PT'],
      years: [2020, 2021],
    };
    published['timeseries/poverty/saipe'] = {
      variables: {
        SAEPOVRTALL_PT: { label: 'Poverty rate', predicateType: 'float' },
        YEAR: { label: 'Estimate year', predicateType: 'int' },
      },
      cells: {},
    };
    const error = await fail({ ...king, ...series });
    expect(error.data).toMatchObject({
      reason: 'variable_not_found',
      missingCodes: ['BOGUS_PT'],
    });
    expect(dataCalls).toHaveLength(1);
  });

  it('fails the quarterly workforce series, which has one dictionary too', async () => {
    const requests = stubWorkforceUpstream(
      () => new Response("error: unknown variable 'BOGUS'", { status: 400 }),
    );
    const error = await fail({
      dataset: 'timeseries/qwi/sa',
      geography_level: 'state',
      geography_fips: '22',
      variables: ['EmpEnd', 'BOGUS'],
      years: [2025],
    });
    expect(error.data).toMatchObject({ reason: 'variable_not_found', missingCodes: ['BOGUS'] });
    expect(dataRequests(requests)).toHaveLength(1);
  });
});

describe('queryPublishedCodes', () => {
  const rejection = (...missingCodes: string[]) =>
    new McpError(JsonRpcErrorCode.NotFound, 'no', { reason: 'variable_not_found', missingCodes });
  const base = {
    hasTable: false,
    unlisted: new Set<string>(),
    signal: new AbortController().signal,
  };

  it('stops at an error that names no requested code', async () => {
    const error = rejection('SOMETHING_ELSE');
    const query = vi.fn().mockRejectedValue(error);
    await expect(queryPublishedCodes({ ...base, codes: ['A', 'B'], query })).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('leaves a programming error alone, even on a second request', async () => {
    const bug = new TypeError('bug');
    const query = vi.fn().mockRejectedValueOnce(rejection('A')).mockRejectedValueOnce(bug);
    await expect(queryPublishedCodes({ ...base, codes: ['A', 'B'], query })).rejects.toBe(bug);
  });

  it('sends a table alone once every code beside it is gone', async () => {
    const query = vi.fn().mockRejectedValueOnce(rejection('A')).mockResolvedValueOnce('rows');
    await expect(
      queryPublishedCodes({ ...base, hasTable: true, codes: ['A'], query }),
    ).resolves.toEqual({ status: 'answered', answer: 'rows', missing: ['A'] });
    expect(query.mock.calls).toEqual([[['A']], [[]]]);
  });

  it('reports a vintage that publishes none of the codes', async () => {
    const query = vi.fn().mockRejectedValueOnce(rejection('A'));
    const unlisted = new Set(['A', 'B']);
    await expect(
      queryPublishedCodes({ ...base, unlisted, codes: ['A', 'B'], query }),
    ).resolves.toMatchObject({ status: 'unpublished' });
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('collectOmissions', () => {
  it('counts a code as unpublished only when every returned vintage lacks it', () => {
    const { omitted, unpublished } = collectOmissions(
      [
        { year: 2012, variables: ['A'], missing: { codes: ['C', 'B'], table: 'T' } },
        { year: 2019, variables: ['A', 'B'], missing: { codes: ['C'], table: 'T' } },
      ],
      ['A', 'B', 'C'],
    );
    expect([...omitted]).toEqual([
      ['B', [2012]],
      ['C', [2012, 2019]],
      ['table T', [2012, 2019]],
    ]);
    expect(unpublished).toEqual({ codes: ['C'], table: 'T' });
  });
});
