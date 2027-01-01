/**
 * @fileoverview Contract tests for census_query_data and census_compare_geographies, run through
 * the real CensusApiService and VariableCacheService over a strict fetch fake. Response parsing,
 * the column plan, and error classification all sit inside the tools here, so these tests exercise
 * them on both client surfaces rather than a stubbed service's return value. The file closes with
 * a sweep across every tool's declared failure reasons, checking that no error repeats itself
 * between its message and its recovery hint.
 * @module tests/tools/census-data-tools.contract.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusListPredicateValues } from '@/mcp-server/tools/definitions/census-list-predicate-values.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { initGeographyService } from '@/services/geography/geography-service.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import { readBlockquotes, readNotice, readParagraphs } from '../helpers/markdown-readback.js';
import { readVariableLabels } from '../helpers/variable-labels-readback.js';

vi.mock('@/config/server-config.js', () => ({
  activeDiscoveryConfig: vi.fn(() => ({
    variableCacheTtlHours: 24,
    clampLimits: true,
    predicateLists: true,
    shortTractFips: true,
  })),
  getDiscoveryConfig: vi.fn(() => ({ variableCacheTtlHours: 24, clampLimits: true })),
  getServerConfig: vi.fn(() => ({
    censusApiKey: 'test-key',
    variableCacheTtlHours: 24,
    clampLimits: true,
  })),
}));

/** A request the upstream accepts and never answers; it settles only when its signal aborts. */
const HANG = Symbol('hang');

type Body = unknown[][] | Record<string, unknown> | Response | typeof HANG;

interface Route {
  match: (url: URL) => boolean;
  respond: (url: URL) => Body;
}

let routes: Route[] = [];
let calls: URL[] = [];

beforeEach(() => {
  routes = [];
  calls = [];
  initCensusApiService();
  initVariableCacheService();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(url);
      const route = routes.find((r) => r.match(url));
      if (!route) return Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
      const body = route.respond(url);
      if (body === HANG) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return Promise.resolve(
        body instanceof Response
          ? body
          : new Response(JSON.stringify(body), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const at = (dataset: string, year: number) => `/data/${year}/${dataset}`;

/** Serve a dataset's variables.json and a geography.json with state, county, and tract. */
const serveMetadata = (dataset: string, year: number, variables: Record<string, unknown>) => {
  routes.push(
    {
      match: (u) => u.pathname === `${at(dataset, year)}/variables.json`,
      respond: () => ({ variables }),
    },
    {
      match: (u) => u.pathname === `${at(dataset, year)}/geography.json`,
      respond: () => ({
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
          {
            name: 'tract',
            geoLevelDisplay: '140',
            requires: ['state', 'county'],
            wildcard: ['county'],
            optionalWithWCFor: 'county',
          },
        ],
      }),
    },
  );
};

/** Serve the data endpoint itself. */
const serveData = (dataset: string, year: number, respond: (url: URL) => Body) => {
  routes.push({ match: (u) => u.pathname === at(dataset, year), respond });
};

/** The data requests that went out (metadata requests excluded). */
const dataCalls = (dataset: string, year: number) =>
  calls.filter((u) => u.pathname === at(dataset, year));

const getList = (url: URL | undefined) => (url?.searchParams.get('get') ?? '').split(',');

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((c) => c.text ?? '').join('\n');

const structured = (result: { structuredContent?: unknown }) =>
  result.structuredContent as {
    variable_labels: Record<string, string>;
    rows: Array<{
      geography_name: string;
      geography_geoid: string;
      rank?: number;
      record?: Record<string, { code: string; label: string }>;
      applied_filters?: Record<string, string>;
      variables: Record<
        string,
        {
          estimate: number | null;
          moe?: number | null;
          suppressed: boolean;
          suppression_reason?: string;
          open_ended?: boolean;
          flag?: { code: string; meaning: string };
          value?: string;
        }
      >;
    }>;
    notice?: string;
    sortVariable?: string;
  };

const errorOf = (result: { structuredContent?: unknown }) =>
  (
    result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    }
  ).error;

describe('Census geography collections', () => {
  const ucgid = 'pseudo(310M700US42660$0500000)';
  const base = { ucgid, year: 2024, variables: ['B01003_001E'] };
  const tools = [censusQueryData, censusCompareGeographies] as const;
  const measure = { label: 'Population', predicateType: 'int' };
  // dec/pl 2000 and 2010 publish VTD in no table and with no type, so it reads as a code.
  const vtd = { label: 'Voting District', group: 'N/A', limit: 0 };

  const district = {
    dataset: 'dec/pl',
    year: 2010,
    variables: ['P001001'],
    ucgid: 'pseudo(0500000US01013$7000000)',
  };

  it.each(tools)('pages direct VTD codes under the collection identity (%s)', async (tool) => {
    serveMetadata('dec/pl', 2010, {
      ucgid: { label: 'Census Geographies' },
      P001001: measure,
      VTD: vtd,
    });
    serveData('dec/pl', 2010, () => [
      ['NAME', 'P001001', 'GEO_ID', 'VTD', 'ucgid'],
      ['First', '999', '7000000US01013000001', null, '7000000US01013000001'],
      ['Providence', '825', '7000000US01013000010', '0010', '7000000US01013000010'],
    ]);
    const comparison = tool === censusCompareGeographies;
    const args = {
      ...district,
      variables: ['P001001', 'GEO_ID', 'VTD'],
      ...(comparison && { geographies: ['000010'] }),
      limit: 1,
      offset: comparison ? 0 : 1,
    };
    const result = await runToolContract(tool, args);
    expect(getList(dataCalls('dec/pl', 2010)[0])).toEqual(['NAME', 'P001001', 'GEO_ID', 'VTD']);
    expect(result.structuredContent).toMatchObject({
      rows: [
        {
          geography_fips: '000010',
          geography_geoid: '01013000010',
          direct_geography_fips: '0010',
          direct_geography_geoid: '010130010',
          variables: { VTD: { value: '0010' }, GEO_ID: { value: '7000000US01013000010' } },
          ...(comparison && { rank: 1, scope_rank: 2 }),
        },
      ],
    });
    expect(textOf(result)).toContain('**Direct FIPS:** `0010` · **Direct GEOID:** `010130010`');
    expect(textOf(result)).not.toContain('unavailable');
    const past = await runToolContract(tool, { ...args, offset: 2 });
    expect(past.structuredContent).toMatchObject({ rows: [], truncated: false });
    expect(textOf(past)).not.toContain('Direct FIPS');
  });

  it.each(tools)(
    'explains unavailable direct VTD codes without another request (%s)',
    async (tool) => {
      serveMetadata('dec/pl', 2010, {
        ucgid: { label: 'Census Geographies' },
        VTD: vtd,
        P001001: measure,
      });
      serveData('dec/pl', 2010, () => [
        ['NAME', 'P001001', 'ucgid'],
        ['Providence', '825', '7000000US01013000010'],
      ]);
      const full = Array.from({ length: 49 }, (_, i) => `P001${String(i + 1).padStart(3, '0')}`);
      const notices: string[] = [];
      for (const variables of [full, district.variables]) {
        const result = await runToolContract(tool, { ...district, variables });
        expect(result.structuredContent).toMatchObject({
          rows: [{ geography_fips: '000010' }],
          notice: expect.stringContaining('VTD'),
        });
        expect(structured(result).rows[0]).not.toHaveProperty('direct_geography_fips');
        expect(textOf(result)).toContain('county_fips');
        expect(textOf(result)).toContain('geography_fips');
        notices.push(structured(result).notice ?? '');
      }
      // 49 codes leave VTD no spare column, so the notice names how many do; with VTD sent and
      // missing from the response, fewer codes would not bring it back.
      expect(notices[0]).toContain('Retry with at most 48 variables');
      expect(notices[1]).toContain('unavailable for some rows');
      expect(notices[1]).not.toContain('Retry with');
      expect(dataCalls('dec/pl', 2010).map(getList)).toEqual([
        ['NAME', ...full],
        ['NAME', 'P001001', 'VTD'],
      ]);
    },
  );

  it.each(tools)(
    'routes period and slash VTD codes through county comparisons (%s)',
    async (tool) => {
      serveMetadata('dec/pl', 2010, {
        ucgid: { label: 'Census Geographies' },
        VTD: vtd,
        P001001: measure,
      });
      serveData('dec/pl', 2010, () => [
        ['NAME', 'P001001', 'VTD', 'ucgid'],
        ['First', '999', '10.01', '7000000US01007010.01'],
        ['Second', '825', '12-4A', '7000000US01013012-4A'],
        ['Third', '12', 'JV/W', '7000000US1328900JV/W'],
      ]);
      for (const [offset, code] of [
        [0, '10.01'],
        [1, '12-4A'],
        [2, 'JV/W'],
      ] as const) {
        const result = await runToolContract(tool, {
          ...district,
          ucgid: 'pseudo(0100000US$7000000)',
          limit: 1,
          offset,
        });
        expect(textOf(result)).toContain(`**Direct FIPS:** \`${code}\``);
        expect(textOf(result).includes('within_county')).toBe(offset !== 1);
        expect(structured(result).notice?.includes('direct_geography_geoid')).toBe(offset !== 1);
      }
    },
  );

  it('uses the collection alone when the vintage does not declare VTD', async () => {
    serveMetadata('dec/pl', 2010, { ucgid: { label: 'Census Geographies' }, P001001: measure });
    serveData('dec/pl', 2010, () => [
      ['NAME', 'P001001', 'ucgid'],
      ['Providence', '825', '7000000US01013000010'],
    ]);
    const result = await runToolContract(censusQueryData, district);
    expect(dataCalls('dec/pl', 2010).map(getList)).toEqual([['NAME', 'P001001']]);
    expect(textOf(result)).toContain('keep using ucgid');
    expect(structured(result).notice).toContain('do not list the VTD column');
    expect(structured(result).notice).not.toContain('Retry with');
  });

  function collectionMetadata() {
    serveMetadata('acs/acs5', 2024, {
      ucgid: { label: 'Census Geographies' },
      B01003_001E: measure,
    });
  }

  it('keeps the full collection order and scope on both surfaces when paging', async () => {
    collectionMetadata();
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B01003_001E', 'ucgid'],
      ['Snohomish County', '8', '0500000US53061'],
      ['King County', '9', '0500000US53033'],
      ['Pierce County', '8', '0500000US53053'],
    ]);
    const first = await runToolContract(censusQueryData, { ...base, limit: 1 });
    const last = await runToolContract(censusQueryData, { ...base, limit: 2, offset: 1 });
    const past = await runToolContract(censusQueryData, { ...base, offset: 3 });

    expect(first.structuredContent).toMatchObject({
      ucgid,
      totalCount: 3,
      nextOffset: 1,
      rows: [{ geography_fips: '033', geography_geoid: '53033' }],
    });
    expect(textOf(first)).toContain(ucgid);
    expect(textOf(first)).toContain('**FIPS:** `033` · **GEOID:** `53033`');
    expect(last.structuredContent).toMatchObject({
      truncated: false,
      rows: [{ geography_geoid: '53053' }, { geography_geoid: '53061' }],
    });
    expect(past.structuredContent).toMatchObject({ totalCount: 3, truncated: false, rows: [] });
    expect(textOf(past)).toContain('past the last');
    expect(dataCalls('acs/acs5', 2024).map((u) => [...u.searchParams.keys()])).toEqual(
      Array.from({ length: 3 }, () => ['get', 'ucgid', 'key']),
    );

    const ranked = await runToolContract(censusCompareGeographies, { ...base, limit: 1 });
    expect(ranked.structuredContent).toMatchObject({
      ucgid,
      scopeCount: 3,
      totalCount: 3,
      nextOffset: 1,
      rows: [{ geography_geoid: '53033', rank: 1 }],
    });
    const subset = await runToolContract(censusCompareGeographies, {
      ...base,
      geographies: ['53053', '061'],
      limit: 1,
      offset: 1,
    });
    expect(subset.structuredContent).toMatchObject({
      ucgid,
      scopeCount: 3,
      totalCount: 2,
      truncated: false,
      rows: [{ geography_geoid: '53061', rank: 1, scope_rank: 2 }],
    });
    expect(textOf(subset)).toContain(ucgid);
    expect(textOf(subset)).toContain('**scopeCount:** 3');
    expect(textOf(subset)).toContain('**Scope rank:** 2');
  });

  it('explains that an unmatched full GEOID can fall outside a collection', async () => {
    collectionMetadata();
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B01003_001E', 'ucgid'],
      ['King County', '9', '0500000US53033'],
    ]);

    const empty = await runToolContract(censusCompareGeographies, {
      ...base,
      geographies: ['06037'],
    });
    const partial = await runToolContract(censusCompareGeographies, {
      ...base,
      geographies: ['53033', '06037'],
    });
    expect(errorOf(empty).data).toMatchObject({
      reason: 'no_data',
      ucgid,
      recovery: { hint: expect.stringContaining('outside this collection') },
    });
    expect(textOf(empty)).toContain('outside this collection');
    expect(partial.structuredContent).toMatchObject({
      notice: expect.stringContaining('outside this collection'),
    });
    expect(textOf(partial)).toContain('outside this collection');
  });

  it.each(tools)('rejects conflicting scopes before fetching metadata (%s)', async (tool) => {
    const result = await runToolContract(tool, { ...base, geography_level: 'county' });
    expect(errorOf(result).data.reason).toBe('ucgid_scope_conflict');
    expect(textOf(result)).toContain('Pass ucgid by itself');
    expect(calls).toHaveLength(0);
  });

  it.each(tools)('rejects a vintage that does not declare ucgid (%s)', async (tool) => {
    serveMetadata('nonemp', 1997, { NESTAB: measure });
    const result = await runToolContract(tool, {
      ...base,
      dataset: 'nonemp',
      year: 1997,
      variables: ['NESTAB'],
    });
    expect(errorOf(result).data.reason).toBe('ucgid_not_supported');
    expect(textOf(result)).toContain('variables.json');
    expect(calls.map((url) => url.pathname)).toEqual(['/data/1997/nonemp/variables.json']);
  });

  it.each(tools)(
    'distinguishes an empty collection from an unsupported vintage (%s)',
    async (tool) => {
      collectionMetadata();
      serveData('acs/acs5', 2024, () => new Response(null, { status: 204 }));
      const result = await runToolContract(tool, base);
      expect(errorOf(result).data).toMatchObject({ reason: 'no_data', ucgid });
      expect(textOf(result)).toContain('Check the parent with GEO_ID');
      expect(textOf(result)).toContain(ucgid);
    },
  );

  it.each(tools)('rejects individual IDs and multiple collections (%s)', async (tool) => {
    for (const invalid of ['0500000US53033', `${ucgid},${ucgid}`]) {
      const result = await runToolContract(tool, { ...base, ucgid: invalid });
      expect(result.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it('does not spend a get column on the ucgid echo and preserves explicit GEO_ID', async () => {
    collectionMetadata();
    const extra = Array.from({ length: 47 }, (_, i) => `V${i}`);
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B01003_001E', 'GEO_ID', ...extra, 'ucgid'],
      ['ZCTA 98001', '12', '860Z200US98001', ...extra.map(() => '1'), '860Z200US98001'],
    ]);
    const result = await runToolContract(censusQueryData, {
      ...base,
      ucgid: 'pseudo(0500000US53033$8600000)',
      variables: ['B01003_001E', 'GEO_ID', ...extra],
    });
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B01003_001E',
      'GEO_ID',
      ...extra,
    ]);
    expect(result.structuredContent).toMatchObject({
      rows: [
        {
          geography_fips: '98001',
          geography_geoid: '98001',
          variables: { GEO_ID: { value: '860Z200US98001' } },
        },
      ],
    });
    expect(textOf(result)).toContain('860Z200US98001');
  });

  it('matches both the historic shortened tract GEOID and its canonical collection GEOID', async () => {
    const vintage = {
      dataset: 'dec/pl',
      year: 2000,
      variables: ['PL001001'],
      ucgid: 'pseudo(0500000US53033$1400000)',
    };
    serveMetadata('dec/pl', 2000, { ucgid: {}, PL001001: measure });
    serveData('dec/pl', 2000, () => [
      ['NAME', 'PL001001', 'ucgid'],
      ['Census Tract 1', '5530', '1400000US53033000100'],
      ['Census Tract 1.01', '3417', '1400000US53033000101'],
    ]);
    for (const entry of ['530330001', '53033000100']) {
      const result = await runToolContract(censusCompareGeographies, {
        ...vintage,
        geographies: [entry],
      });
      expect(result.structuredContent).toMatchObject({
        scopeCount: 2,
        totalCount: 1,
        rows: [{ geography_fips: '0001', geography_geoid: '53033000100', rank: 1, scope_rank: 1 }],
      });
      expect(textOf(result)).toContain('**FIPS:** `0001` · **GEOID:** `53033000100`');
    }
  });
});

describe('ACS missing-geography coverage on both client surfaces', () => {
  it.each([
    { tool: 'query', dataset: 'acs/acsse', mode: 'empty', threshold: '20,000' },
    { tool: 'query', dataset: 'acs/acs1', mode: 'partial', threshold: '65,000' },
    { tool: 'compare', dataset: 'acs/acsse', mode: 'empty', threshold: '20,000' },
    { tool: 'compare', dataset: 'acs/acs5/cprofile', mode: 'partial', threshold: '5,000' },
    { tool: 'compare', dataset: 'acs/acs5/cprofile', mode: 'all-missing', threshold: '5,000' },
    { tool: 'compare', dataset: 'acs/acs1/spp', mode: 'all-missing', threshold: '500,000' },
  ])(
    '$tool $dataset $mode retains code checks and explains possible coverage',
    async ({ tool, dataset, mode, threshold }) => {
      serveMetadata(dataset, 2024, {
        B01003_001E: { label: 'Population', predicateType: 'int' },
      });
      serveData(dataset, 2024, (url) =>
        mode === 'empty'
          ? new Response(null, { status: 204 })
          : [
              [...getList(url), 'state', 'county'],
              ...['033', '053'].map((county) => [
                ...getList(url).map((code) => (code === 'NAME' ? `County ${county}` : '100000')),
                '53',
                county,
              ]),
            ],
      );
      const common = {
        variables: ['B01003_001E'],
        dataset,
        year: 2024,
        geography_level: 'county',
        limit: 1,
      };
      const result =
        tool === 'query'
          ? await runToolContract(censusQueryData, {
              ...common,
              parent_fips: '53',
              geography_fips: '019,033,053',
            })
          : await runToolContract(censusCompareGeographies, {
              ...common,
              within: '53',
              geographies: mode === 'all-missing' ? ['53019'] : ['53019', '53033', '53053'],
            });
      if (mode === 'partial') {
        expect(result.isError).not.toBe(true);
        const notice = structured(result).notice;
        expect(notice).toContain(threshold);
        expect(notice).toContain('possible');
        expect(notice).toContain('census_search_variables');
        expect(notice).toContain(tool === 'query' ? '1 of the 3' : '1 of the requested');
        expect(readNotice(result)).toBe(notice);
      } else {
        expect(result.isError).toBe(true);
        const error = errorOf(result);
        expect(error.data.reason).toBe('no_data');
        const recovery = error.data.recovery as { hint: string };
        expect(recovery.hint).toContain(threshold);
        expect(recovery.hint).toContain('possible');
        expect(recovery.hint).toContain('census_search_variables');
        expect(recovery.hint).toContain(
          mode === 'all-missing' ? 'GEOID' : 'census_resolve_geography',
        );
        expect(textOf(result)).toContain(threshold);
        expect(textOf(result)).toContain('census_search_variables');
      }
      expect(dataCalls(dataset, 2024)).toHaveLength(1);
    },
  );

  it.each(['acs/acs5', 'acs/acs5/profile', 'cbp'])(
    'does not invent a population floor for %s',
    async (dataset) => {
      const year = dataset === 'cbp' ? 2023 : 2024;
      serveMetadata(dataset, year, { B01003_001E: { label: 'Population', predicateType: 'int' } });
      serveData(dataset, year, () => new Response(null, { status: 204 }));
      const common = { variables: ['B01003_001E'], dataset, year, geography_level: 'county' };
      const results = [
        await runToolContract(censusQueryData, {
          ...common,
          parent_fips: '53',
          geography_fips: '999',
        }),
        await runToolContract(censusCompareGeographies, { ...common, within: '53' }),
      ];
      for (const result of results) {
        expect(errorOf(result).data.reason).toBe('no_data');
        expect(textOf(result)).not.toContain('population');
        expect(textOf(result)).not.toContain('Coverage is a possible');
      }
    },
  );

  it('does not call a matched but off-page geography missing', async () => {
    serveMetadata('acs/acs1', 2024, { B01003_001E: { label: 'Population', predicateType: 'int' } });
    serveData('acs/acs1', 2024, (url) => [
      [...getList(url), 'state', 'county'],
      ...['033', '053'].map((county) => [
        ...getList(url).map((code) => (code === 'NAME' ? `County ${county}` : '100000')),
        '53',
        county,
      ]),
    ]);
    const common = {
      variables: ['B01003_001E'],
      dataset: 'acs/acs1',
      year: 2024,
      geography_level: 'county',
      limit: 1,
    };
    const results = [
      await runToolContract(censusQueryData, {
        ...common,
        parent_fips: '53',
        geography_fips: '033,053',
      }),
      await runToolContract(censusCompareGeographies, {
        ...common,
        within: '53',
        geographies: ['53033', '53053'],
      }),
    ];
    for (const result of results) {
      expect(result.isError).not.toBe(true);
      expect(textOf(result)).not.toContain('Coverage is a possible');
      expect(textOf(result)).not.toContain('No row came back');
      expect(textOf(result)).not.toContain('No county matched');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// #118 — a state the vintage publishes no values for
// ---------------------------------------------------------------------------------------------

describe('a territory the vintage does not publish, on both client surfaces (#118)', () => {
  const ISLAND_AREA_WHERE =
    'of the datasets here, only dec/dpgu (2020 population and housing profile), dec/dhcgu (2020 population and housing tables), cbp, and geoinfo 2020 and 2022 (land and water area) publish values for it.';
  const PUERTO_RICO_WHERE =
    'every dataset here but acs/acs1/spp, pep/subcounty, pep/components 2025, bps 2012-2013, 2017, 2020, 2026 (building permits), eits/resconst, eits/ressales, eits/marts, eits/hv, ecnbasic, nonemp, abscs, absnesd, timeseries/poverty/saipe, timeseries/poverty/saipe/schdist 1999, timeseries/healthins/sahie, timeseries/bds, and timeseries/qwi/sa 1990-2009 publishes values for it.';
  const guamGap = (dataset: string, year: number) =>
    `${dataset} (${year}) publishes no values for Guam (state 66): ${ISLAND_AREA_WHERE}`;
  const WIDTH = 'The Census API matches each code literally';
  const measure = { label: 'Estimate!!Total', predicateType: 'int' };
  /** ecnbasic 2022's industry dimension; "00" is no code it lists. */
  const ECNBASIC_NAICS = {
    label: '2022 NAICS code',
    required: 'default displayed',
    predicateType: 'string',
    attributes: 'NAICS2022_LABEL',
  };
  const ECNBASIC_PUERTO_RICO = `ecnbasic (2022) publishes no values for Puerto Rico (state 72): ${PUERTO_RICO_WHERE}`;
  const NAICS_VALUE_CHECK =
    'A predicate value that does not exist in ecnbasic (2022) also returns nothing rather than an error, so check the NAICS2022 value this query sent — census_list_predicate_values enumerates the codes each dimension accepts. A valid code can also be unpublished at the queried geography level; pass the same geography_level to a live enumeration, while dictionary lists do not validate publication at that level.';

  /**
   * Answer a request with the rows of `published` it names — every one for "*" — at the state
   * level, or with the counties of `counties` under the state it is scoped by; 204 when none.
   */
  const answer =
    (
      published: Record<string, [name: string, value: string | null]>,
      counties: Record<string, [name: string, value: string]> = {},
    ) =>
    (url: URL) => {
      const [level, asked = ''] = (url.searchParams.get('for') ?? '').split(':');
      const get = getList(url);
      if (level === 'county') {
        const state = url.searchParams.get('in')?.replace('state:', '');
        const geoids = Object.keys(counties).filter(
          (geoid) =>
            (state === undefined || geoid.startsWith(state)) &&
            (asked === '*' || asked.split(',').includes(geoid.slice(2))),
        );
        if (geoids.length === 0) return new Response(null, { status: 204 });
        return [
          [...get, 'state', 'county'],
          ...geoids.map((geoid) => {
            const [name, value] = counties[geoid] as [string, string];
            return [
              ...get.map((col) => (col === 'NAME' ? name : value)),
              geoid.slice(0, 2),
              geoid.slice(2),
            ];
          }),
        ];
      }
      const codes = Object.keys(published).filter(
        (code) => asked === '*' || asked.split(',').includes(code),
      );
      if (codes.length === 0) return new Response(null, { status: 204 });
      return [
        [...get, 'state'],
        ...codes.map((code) => {
          const [name, value] = published[code] as [string, string | null];
          return [...get.map((col) => (col === 'NAME' ? name : value)), code];
        }),
      ];
    };

  const STATES: Record<string, [string, string]> = {
    '53': ['Washington', '7958180'],
    '72': ['Puerto Rico', '3203295'],
  };

  type Result = Awaited<ReturnType<typeof runToolContract>>;

  const expectNoData = (result: Result, hint: string) => {
    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data.reason).toBe('no_data');
    expect((error.data.recovery as { hint: string }).hint).toBe(hint);
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
  };

  const noticeOf = (result: Result) => {
    expect(result.isError).not.toBe(true);
    const notice = structured(result).notice ?? '';
    expect(readNotice(result)).toBe(notice);
    return notice;
  };

  describe('census_query_data', () => {
    it.each([
      ['acs/acs5', 2024],
      ['acs/acs1', 2025],
    ])('fails no_data on %s %i at state 66 with the reason alone', async (dataset, year) => {
      serveMetadata(dataset, year, { B01003_001E: measure });
      serveData(dataset, year, answer(STATES));

      const result = await runToolContract(censusQueryData, {
        variables: ['B01003_001E'],
        dataset,
        year,
        geography_level: 'state',
        geography_fips: '66',
      });

      expectNoData(result, guamGap(dataset, year));
      expect(textOf(result)).not.toContain('short code');
      expect(textOf(result)).not.toContain('65,000');
    });

    it.each([
      ['county 010 under parent_fips 66', { geography_fips: '010', parent_fips: '66' }],
      ['the GEOID "66010" with no parent_fips', { geography_fips: '66010' }],
    ])('fails no_data for %s with the reason alone', async (_kind, scope) => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES));

      const result = await runToolContract(censusQueryData, {
        variables: ['B01003_001E'],
        geography_level: 'county',
        ...scope,
      });

      expectNoData(result, guamGap('acs/acs5', 2024));
      expect(textOf(result)).not.toContain('GEOID');
      expect(dataCalls('acs/acs5', 2024)[0]?.searchParams.get('in')).toBe('state:66');
    });

    it.each([
      ['ecnbasic', 2022, 'ESTAB'],
      ['nonemp', 2024, 'NESTAB'],
    ])('fails no_data on %s %i at state 72 naming Puerto Rico', async (dataset, year, code) => {
      serveMetadata(dataset, year, { [code]: measure });
      serveData(dataset, year, answer({ '53': ['Washington', '210000'] }));

      const result = await runToolContract(censusQueryData, {
        variables: [code],
        dataset,
        year,
        geography_level: 'state',
        geography_fips: '72',
      });

      expectNoData(
        result,
        `${dataset} (${year}) publishes no values for Puerto Rico (state 72): ${PUERTO_RICO_WHERE}`,
      );
    });

    it('keeps the predicate value check after the reason when a predicate was sent', async () => {
      serveMetadata('ecnbasic', 2022, { ESTAB: measure, NAICS2022: ECNBASIC_NAICS });
      serveData('ecnbasic', 2022, answer({ '53': ['Washington', '210000'] }));

      const result = await runToolContract(censusQueryData, {
        variables: ['ESTAB'],
        dataset: 'ecnbasic',
        year: 2022,
        geography_level: 'state',
        geography_fips: '72',
        predicates: { NAICS2022: '00' },
      });

      expectNoData(result, `${ECNBASIC_PUERTO_RICO} ${NAICS_VALUE_CHECK}`);
      expect(textOf(result)).not.toContain('short code');
    });

    it('drops the unset-dimension advice when the reason explains every state named', async () => {
      serveMetadata('ecnbasic', 2022, { ESTAB: measure, NAICS2022: ECNBASIC_NAICS });
      serveData('ecnbasic', 2022, answer({ '53': ['Washington', '210000'] }));

      const result = await runToolContract(censusQueryData, {
        variables: ['ESTAB'],
        dataset: 'ecnbasic',
        year: 2022,
        geography_level: 'state',
        geography_fips: '72',
      });

      expectNoData(result, ECNBASIC_PUERTO_RICO);
      expect(textOf(result)).not.toContain('add predicates');
    });

    it('keeps the unset-dimension advice beside the reason when another state is unexplained', async () => {
      serveMetadata('ecnbasic', 2022, { ESTAB: measure, NAICS2022: ECNBASIC_NAICS });
      serveData('ecnbasic', 2022, answer({ '53': ['Washington', '210000'] }));

      const result = await runToolContract(censusQueryData, {
        variables: ['ESTAB'],
        dataset: 'ecnbasic',
        year: 2022,
        geography_level: 'state',
        geography_fips: '72,99',
      });

      const hint = (errorOf(result).data.recovery as { hint: string }).hint;
      expect(hint).toContain(
        `${ECNBASIC_PUERTO_RICO} ecnbasic (2022) may publish nothing at this level until NAICS2022 is set — add predicates, e.g. {"NAICS2022": "<code>"}. Confirm the FIPS codes exist in ecnbasic (2022)`,
      );
    });

    it.each([
      ['acs/acs5', 2024],
      ['acs/acs1', 2025],
    ])(
      'names 66 in the %s %i list notice, with no width or threshold guidance',
      async (dataset, year) => {
        serveMetadata(dataset, year, { B01003_001E: measure });
        serveData(dataset, year, answer(STATES));

        const result = await runToolContract(censusQueryData, {
          variables: ['B01003_001E'],
          dataset,
          year,
          geography_level: 'state',
          geography_fips: '53,66,72',
        });

        expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53', '72']);
        const notice = noticeOf(result);
        expect(notice).toContain(
          `No row came back for 1 of the 3 geography_fips codes: 66. ${guamGap(dataset, year)}`,
        );
        expect(notice).not.toContain(WIDTH);
        expect(notice).not.toContain('65,000');
      },
    );

    it('keeps the width sentence, and the threshold, for the code the table does not explain', async () => {
      serveMetadata('acs/acs1', 2025, { B01003_001E: measure });
      serveData('acs/acs1', 2025, answer(STATES));

      const result = await runToolContract(censusQueryData, {
        variables: ['B01003_001E'],
        dataset: 'acs/acs1',
        year: 2025,
        geography_level: 'state',
        geography_fips: '66,99,53',
      });

      const notice = noticeOf(result);
      expect(notice).toContain(
        `No row came back for 2 of the 3 geography_fips codes: 66, 99. ${guamGap('acs/acs1', 2025)} ${WIDTH}, width and case included, and leaves out one it publishes nothing for in this query, so check 99 against the codes that did come back, such as "53".`,
      );
      expect(notice).toContain('65,000');
    });

    it("keeps today's wording, word for word, for misses the table does not explain", async () => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES));
      const query = (geography_fips: string) =>
        runToolContract(censusQueryData, {
          variables: ['B01003_001E'],
          geography_level: 'state',
          geography_fips,
        });

      expect(noticeOf(await query('99,53'))).toContain(
        `No row came back for 1 of the 2 geography_fips codes: 99. ${WIDTH}, width and case included, and leaves out one it publishes nothing for in this query, so check each against the codes that did come back, such as "53".`,
      );
      expectNoData(
        await query('99'),
        'Confirm the FIPS codes exist in acs/acs5 (2024) — census_resolve_geography returns them for a place name, and geography_fips "*" lists the districts, urban areas, and American Indian areas it cannot name. The Census API matches geography_fips literally at the width of its level, so a short code finds nothing: a county is "051", not "51". If the level itself is in doubt, call census_list_geographies.',
      );
    });

    it("puts the reason ahead of today's guidance when a miss mixes explained and unexplained codes", async () => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES));

      const result = await runToolContract(censusQueryData, {
        variables: ['B01003_001E'],
        geography_level: 'state',
        geography_fips: '66,99',
      });

      expectNoData(
        result,
        `${guamGap('acs/acs5', 2024)} Confirm the FIPS codes exist in acs/acs5 (2024) — census_resolve_geography returns them for a place name, and geography_fips "*" lists the districts, urban areas, and American Indian areas it cannot name. The Census API matches geography_fips literally at the width of its level, so a short code finds nothing: a county is "051", not "51". If the level itself is in doubt, call census_list_geographies.`,
      );
    });

    it('names a GEOID in an unpublished state by the reason alone, not a call that finds nothing', async () => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES, { '53033': ['King County', '2287171'] }));
      const query = (geography_fips: string) =>
        runToolContract(censusQueryData, {
          variables: ['B01003_001E'],
          geography_level: 'county',
          parent_fips: '53',
          geography_fips,
        });

      expect(noticeOf(await query('033,66010'))).toContain(
        `No row came back for 1 of the 2 geography_fips codes: 66010. ${guamGap('acs/acs5', 2024)}`,
      );
      expect(noticeOf(await query('033,66010'))).not.toContain('parent_fips "66"');
      // One in a published state keeps the call that reaches it, in a list and in an empty result.
      expect(noticeOf(await query('033,06037,66010'))).toContain(
        'query it as geography_fips "037" with parent_fips "06".',
      );
      const empty = await query('06037,66010');
      const hint = (errorOf(empty).data.recovery as { hint: string }).hint;
      expect(hint).toContain(guamGap('acs/acs5', 2024));
      expect(hint).toContain('parent_fips "06"');
      expect(hint).not.toContain('parent_fips "66"');
    });

    it('points a tract query for 66 on geoinfo 2022 at the levels and year that carry it (#199)', async () => {
      serveMetadata('geoinfo', 2022, { AREALAND_SQMI: measure });
      serveData('geoinfo', 2022, () => new Response(null, { status: 204 }));
      const hint =
        'geoinfo (2022) publishes state and county rows but no tract rows for Guam (state 66): use geography_level "state" or "county", or year 2020 for tract rows.';
      const common = {
        variables: ['AREALAND_SQMI'],
        dataset: 'geoinfo',
        year: 2022,
        geography_level: 'tract',
      };

      expectNoData(
        await runToolContract(censusQueryData, {
          ...common,
          geography_fips: '*',
          parent_fips: '66',
          county_fips: '*',
        }),
        hint,
      );
      expectNoData(
        await runToolContract(censusCompareGeographies, {
          ...common,
          within: 'GU',
          within_county: '*',
        }),
        hint,
      );
    });

    it.each([
      ['cbp', 2023, 'ESTAB', '60,66,69,72,78', 5],
      ['geoinfo', 2022, 'AREALAND_SQMI', '66', 1],
      ['acs/acs5/subject', 2011, 'S0101_C01_001E', '66', 1],
    ])(
      'adds no coverage text where %s %i lists the code',
      async (dataset, year, code, fips, count) => {
        serveMetadata(dataset, year, { [code]: measure });
        const value = dataset === 'acs/acs5/subject' ? null : '1000';
        serveData(
          dataset,
          year,
          answer({
            '60': ['American Samoa', value],
            '66': ['Guam', value],
            '69': ['Commonwealth of the Northern Mariana Islands', value],
            '72': ['Puerto Rico', value],
            '78': ['United States Virgin Islands', value],
          }),
        );

        const result = await runToolContract(censusQueryData, {
          variables: [code],
          dataset,
          year,
          geography_level: 'state',
          geography_fips: fips,
        });

        expect(result.isError).not.toBe(true);
        expect(structured(result).rows).toHaveLength(count);
        expect(textOf(result)).not.toContain('publishes no values');
      },
    );
  });

  describe('Guam as county 010 on a vintage that lists its municipalities', () => {
    /** cbp 2023 county rows, trimmed: no row is coded 66010. */
    const COUNTIES: Record<string, [string, string]> = {
      '53033': ['King County, Washington', '71226'],
      '66020': ['Agana Heights Municipality, Guam', '20'],
      '66070': ['Dededo Municipality, Guam', '459'],
    };
    const LEAD =
      'cbp (2023) publishes Guam by municipality (county codes 020–190), not as the single county 010.';
    const LISTED = `${LEAD} geography_fips "*" at the county level with parent_fips "66" lists them, and geography_level "state" returns Guam as a whole.`;
    const cbp = { variables: ['ESTAB'], dataset: 'cbp', year: 2023, geography_level: 'county' };
    beforeEach(() => {
      serveMetadata('cbp', 2023, { ESTAB: measure });
      serveData('cbp', 2023, answer({ '66': ['Guam', '3200'] }, COUNTIES));
    });

    it.each([
      ['the GEOID', { geography_fips: '66010' }],
      ['the code under its parent', { geography_fips: '010', parent_fips: 'GU' }],
    ])('census_query_data says so for %s', async (_, scope) => {
      const error = errorOf(await runToolContract(censusQueryData, { ...cbp, ...scope }));
      expect(error.data.reason).toBe('no_data');
      expect((error.data.recovery as { hint: string }).hint).toContain(LISTED);
    });

    it('census_query_data says so in the notice of a list that found other counties', async () => {
      const result = await runToolContract(censusQueryData, {
        ...cbp,
        geography_fips: '010,070',
        parent_fips: '66',
      });
      expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['66070']);
      expect(noticeOf(result)).toContain(`1 of the 2 geography_fips codes: 010. ${LISTED}`);
    });

    it('census_compare_geographies says so for an unmatched entry and an empty subset', async () => {
      const compared = `${LEAD} Omitting geographies at the county level with within "66" lists them, and geography_level "state" returns Guam as a whole.`;
      const partial = await runToolContract(censusCompareGeographies, {
        ...cbp,
        geographies: ['66010', '53033'],
      });
      expect(noticeOf(partial)).toContain(compared);
      const none = errorOf(
        await runToolContract(censusCompareGeographies, { ...cbp, geographies: ['66010'] }),
      );
      expect((none.data.recovery as { hint: string }).hint).toContain(compared);
    });

    it('leaves a municipality, and the municipalities a "*" lists, without the text', async () => {
      for (const scope of [{ geography_fips: '66070' }, { geography_fips: '*', parent_fips: '66' }])
        expect(textOf(await runToolContract(censusQueryData, { ...cbp, ...scope }))).not.toContain(
          'single county',
        );
    });
  });

  describe('census_compare_geographies', () => {
    it('fails no_data for counties within 66 with the reason alone', async () => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES, { '53033': ['King County', '2287171'] }));

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        geography_level: 'county',
        within: '66',
      });

      expectNoData(result, guamGap('acs/acs5', 2024));
      expect(textOf(result)).not.toContain('check the state and county FIPS');
    });

    it('keeps the predicate value check after the reason for counties within 72', async () => {
      serveMetadata('ecnbasic', 2022, { ESTAB: measure, NAICS2022: ECNBASIC_NAICS });
      serveData('ecnbasic', 2022, answer(STATES, { '53033': ['King County', '2287171'] }));

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['ESTAB'],
        dataset: 'ecnbasic',
        year: 2022,
        geography_level: 'county',
        within: '72',
        predicates: { NAICS2022: '00' },
      });

      expectNoData(result, `${ECNBASIC_PUERTO_RICO} ${NAICS_VALUE_CHECK}`);
      expect(textOf(result)).not.toContain('check the state and county FIPS');
    });

    it('drops the unset-dimension advice for counties within 72', async () => {
      serveMetadata('ecnbasic', 2022, { ESTAB: measure, NAICS2022: ECNBASIC_NAICS });
      serveData('ecnbasic', 2022, answer(STATES, { '53033': ['King County', '2287171'] }));

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['ESTAB'],
        dataset: 'ecnbasic',
        year: 2022,
        geography_level: 'county',
        within: '72',
      });

      expectNoData(result, ECNBASIC_PUERTO_RICO);
      expect(textOf(result)).not.toContain('add predicates');
    });

    it('names 66 in the geographies notice, in place of the GEOID guidance', async () => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES));

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        geography_level: 'state',
        geographies: ['53', '66'],
      });

      expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53']);
      const notice = noticeOf(result);
      expect(notice).toContain(
        `No state matched 1 of the requested geographies: "66". ${guamGap('acs/acs5', 2024)}`,
      );
      expect(notice).not.toContain('Entries must be');
    });

    it('reads the state of a GEOID entry, and drops the threshold once every entry is explained', async () => {
      serveMetadata('acs/acs1', 2025, { B01003_001E: measure });
      serveData(
        'acs/acs1',
        2025,
        answer(STATES, {
          '53033': ['King County', '2287171'],
          '53053': ['Pierce County', '927380'],
        }),
      );

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        dataset: 'acs/acs1',
        year: 2025,
        geography_level: 'county',
        geographies: ['53033', '66010'],
      });

      const notice = noticeOf(result);
      expect(notice).toContain(
        `No county matched 1 of the requested geographies: "66010". ${guamGap('acs/acs1', 2025)}`,
      );
      expect(notice).not.toContain('Entries must be');
      expect(notice).not.toContain('65,000');
    });

    it('fails no_data for geographies ["66"] alone with the reason alone', async () => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES));

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        geography_level: 'state',
        geographies: ['66'],
      });

      expectNoData(result, guamGap('acs/acs5', 2024));
      expect(errorOf(result).message).toBe(
        'None of the 1 requested geographies matched a state in acs/acs5 (2024): "66".',
      );
    });

    it('keeps the GEOID guidance and the threshold after the reason when an entry is unexplained', async () => {
      serveMetadata('acs/acs1', 2025, { B01003_001E: measure });
      serveData('acs/acs1', 2025, answer(STATES));

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        dataset: 'acs/acs1',
        year: 2025,
        geography_level: 'state',
        geographies: ['66', '99'],
      });

      const hint = (errorOf(result).data.recovery as { hint: string }).hint;
      expect(
        hint.startsWith(
          `${guamGap('acs/acs1', 2025)} The geographies filter matches a row's full GEOID`,
        ),
      ).toBe(true);
      expect(hint).toContain('65,000');
      expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
    });

    it('names all accepted forms for an entry the table does not explain', async () => {
      serveMetadata('acs/acs5', 2024, { B01003_001E: measure });
      serveData('acs/acs5', 2024, answer(STATES));

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        geography_level: 'state',
        geographies: ['53', '99'],
      });

      expect(noticeOf(result)).toContain(
        'No state matched 1 of the requested geographies: "99". Entries must be a full GEOID (level plus parents, e.g. "53033"), a bare level code when within scopes the comparison to one state, or a full geography_name.',
      );
    });
  });
});

const acsVariables = {
  B01003_001E: { label: 'Estimate!!Total', concept: 'Total Population', predicateType: 'int' },
  B19013_001E: {
    label: 'Estimate!!Median household income in the past 12 months',
    concept: 'Median Household Income',
    predicateType: 'int',
    attributes: 'B19013_001EA,B19013_001M,B19013_001MA',
  },
  GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
};

// ---------------------------------------------------------------------------------------------
// #37 — ACS sentinel values
// ---------------------------------------------------------------------------------------------

describe('ACS sentinel values reach both surfaces with the Census meaning', () => {
  it('census_query_data reads a controlled-estimate MOE as zero', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B01003_001E', 'B01003_001M', 'state', 'county'],
      ['King County, Washington', '2287171', '-555555555', '53', '033'],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['B01003_001E', 'B01003_001M'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
    });

    const v = structured(result).rows[0]?.variables ?? {};
    expect(v.B01003_001E).toMatchObject({ estimate: 2287171, moe: 0, suppressed: false });
    expect(v.B01003_001M).toMatchObject({ estimate: 0, suppressed: false });
    expect(v.B01003_001M?.suppression_reason).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain('**B01003_001E:** 2,287,171 ± 0');
    expect(text).not.toContain('Suppressed');
  });

  it('census_query_data gives a float sentinel the same reason as its integer form', async () => {
    serveMetadata('acs/acs5/subject', 2024, {
      S1701_C03_001E: { label: 'Percent below poverty level', predicateType: 'float' },
      S1903_C03_001E: { label: 'Median income (dollars)', predicateType: 'int' },
      GEOCOMP: {
        label: 'GEO_ID Component',
        required: 'default displayed',
        predicateType: 'string',
      },
    });
    serveData('acs/acs5/subject', 2024, () => [
      ['NAME', 'S1701_C03_001E', 'S1903_C03_001E', 'state', 'county', 'tract'],
      [
        'Census Tract 9901; King County; Washington',
        '-666666666.0',
        '-666666666',
        '53',
        '033',
        '990100',
      ],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['S1701_C03_001E', 'S1903_C03_001E'],
      geography_level: 'tract',
      geography_fips: '990100',
      parent_fips: '53',
      county_fips: '033',
      dataset: 'acs/acs5/subject',
    });

    const v = structured(result).rows[0]?.variables ?? {};
    const reason = v.S1903_C03_001E?.suppression_reason;
    expect(reason).toMatch(/too few sample observations/i);
    expect(v.S1701_C03_001E?.suppression_reason).toBe(reason);
    expect(textOf(result).split(`Suppressed (${reason})`)).toHaveLength(3);
  });

  it('census_query_data marks a top-coded median open-ended on both surfaces', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B19013_001E', 'B19013_001M', 'state', 'county', 'tract'],
      [
        'Census Tract 41.01; King County; Washington',
        '250001',
        '-333333333',
        '53',
        '033',
        '004101',
      ],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['B19013_001E', 'B19013_001M'],
      geography_level: 'tract',
      geography_fips: '004101',
      parent_fips: '53',
      county_fips: '033',
    });

    const v = structured(result).rows[0]?.variables ?? {};
    expect(v.B19013_001E).toMatchObject({ estimate: 250001, open_ended: true, suppressed: false });
    expect(v.B19013_001M?.suppressed).toBe(true);
    expect(v.B19013_001M?.suppression_reason).toMatch(/open-ended/i);
    expect(textOf(result)).toMatch(/\*\*B19013_001E:\*\* 250,001 \(open-ended/);
  });

  /**
   * The captured King County tract ranking: 20 tracts share the `250001` top code, and two cannot
   * be computed at all. Rows here are a slice of that response.
   */
  const tractRows = [
    ['NAME', 'B19013_001E', 'B19013_001M', 'state', 'county', 'tract'],
    [
      'Census Tract 118.02; King County; Washington',
      '-666666666',
      '-222222222',
      '53',
      '033',
      '011802',
    ],
    ['Census Tract 1.01; King County; Washington', '69577', '14341', '53', '033', '000101'],
    ['Census Tract 41.01; King County; Washington', '250001', '-333333333', '53', '033', '004101'],
    ['Census Tract 1.02; King County; Washington', '89840', '23009', '53', '033', '000102'],
    ['Census Tract 62; King County; Washington', '250001', '-333333333', '53', '033', '006200'],
  ];

  it.each(['desc', 'asc'] as const)(
    'census_compare_geographies carries the reason and ranks the suppressed row last (%s)',
    async (sortDir) => {
      serveMetadata('acs/acs5', 2024, acsVariables);
      serveData('acs/acs5', 2024, () => tractRows);

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B19013_001E', 'B19013_001M'],
        geography_level: 'tract',
        within: '53',
        within_county: '033',
        sort_dir: sortDir,
      });

      const rows = structured(result).rows;
      expect(rows.at(-1)?.geography_name).toBe('Census Tract 118.02; King County; Washington');
      expect(rows.at(-1)?.variables.B19013_001E?.suppression_reason).toMatch(
        /too few sample observations/i,
      );
      expect(rows.at(-1)?.variables.B19013_001M?.suppression_reason).toMatch(/margin of error/i);
      const order = rows.map((r) => r.variables.B19013_001E?.estimate);
      expect(order).toEqual(
        sortDir === 'desc'
          ? [250001, 250001, 89840, 69577, null]
          : [69577, 89840, 250001, 250001, null],
      );
      const topCoded = rows.filter((r) => r.variables.B19013_001E?.estimate === 250001);
      expect(topCoded.every((r) => r.variables.B19013_001E?.open_ended === true)).toBe(true);
      expect(
        rows.find((r) => r.variables.B19013_001E?.estimate === 69577)?.variables.B19013_001E
          ?.open_ended,
      ).toBeUndefined();

      const text = textOf(result);
      expect(text).toMatch(/\*\*B19013_001E:\*\* Suppressed \(.*too few sample observations/i);
      expect(text).toMatch(/250,001 \(open-ended/);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// #120 — Puerto Rico–only ACS tables and their national twins
// ---------------------------------------------------------------------------------------------

describe('a Puerto Rico–only ACS table, or its national twin in Puerto Rico, is named where it reads null (#120)', () => {
  const ZCTA = 'zip code tabulation area';
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';
  const BG = 'block group';

  /** Three lines of acs/acs5 2024 B05012PR and its national twin B05012, which share labels. */
  const LINES = [
    ['001', 'Estimate!!Total:'],
    ['002', 'Estimate!!Total:!!Native'],
    ['003', 'Estimate!!Total:!!Foreign-born'],
  ] as const;
  const TABLES = { B05012PR: 'Nativity in Puerto Rico', B05012: 'Nativity in the United States' };
  const twinVariables = {
    ucgid: { label: 'Census Geographies' },
    B19013_001E: acsVariables.B19013_001E,
    ...Object.fromEntries(
      Object.entries(TABLES).flatMap(([table, concept]) =>
        LINES.map(([line, label]) => [
          `${table}_${line}E`,
          {
            label,
            concept,
            predicateType: 'int',
            group: table,
            attributes: `${table}_${line}EA,${table}_${line}M,${table}_${line}MA`,
          },
        ]),
      ),
    ),
  };
  /** A table's columns as `group(<ID>)` lays them out: each estimate, then its attributes. */
  const tableColumns = (table: string) =>
    LINES.flatMap(([line]) => ['E', 'EA', 'M', 'MA'].map((suffix) => `${table}_${line}${suffix}`));

  interface Place {
    /**
     * Codes that read a bare null here for a reason of their own — a table unpublished at the
     * row's level, or filtered out of it — whichever side of Puerto Rico the row is on.
     */
    blank?: readonly string[];
    /** The geography columns the Census appends to the row, in order. */
    codes: Record<string, string>;
    name: string;
    /** What every numeric cell of the row reads, except where the Census sends a bare null. */
    value: number;
  }
  const PLACES: readonly Place[] = [
    { codes: { us: '1' }, name: 'United States', value: 49_000_000 },
    { codes: { state: '06' }, name: 'California', value: 10_500_000 },
    { codes: { state: '53' }, name: 'Washington', value: 1_206_843 },
    { codes: { state: '72' }, name: 'Puerto Rico', value: 87_466 },
    { codes: { state: '53', county: '033' }, name: 'King County, Washington', value: 589_378 },
    {
      codes: { state: '53', county: '053' },
      name: 'Pierce County, Washington',
      value: 110_000,
      blank: ['B19013_001E'],
    },
    { codes: { state: '53', county: '061' }, name: 'Snohomish County, Washington', value: 150_000 },
    // A county a table is filtered out of, the way acs/acs1 drops B05006 in most WA counties.
    {
      codes: { state: '53', county: '077' },
      name: 'Yakima County, Washington',
      value: 80_000,
      blank: tableColumns('B05012'),
    },
    // Neither table is published at block group, on either side of Puerto Rico.
    ...['1', '2'].map((blockGroup) => ({
      codes: { state: '53', county: '033', tract: '007101', [BG]: blockGroup },
      name: `Block Group ${blockGroup}; Census Tract 71.01; King County; Washington`,
      value: 1_200,
      blank: tableColumns('B05012'),
    })),
    {
      codes: { state: '72', county: '127', tract: '000100', [BG]: '1' },
      name: 'Block Group 1; Census Tract 1; San Juan Municipio; Puerto Rico',
      value: 900,
      blank: tableColumns('B05012PR'),
    },
    { codes: { [ZCTA]: '98101' }, name: 'ZCTA5 98101', value: 3_500 },
    { codes: { [CBSA]: '42660' }, name: 'Seattle-Tacoma-Bellevue, WA Metro Area', value: 900_000 },
  ];

  /**
   * The Census answer: a B05012PR column is a bare null outside Puerto Rico, a B05012 column a bare
   * null inside it, and an annotation column null everywhere.
   */
  const cell = (column: string, place: Place) => {
    if (column === 'NAME') return place.name;
    const table = column.split('_')[0];
    const inPuertoRico = place.codes.state === '72';
    const bare =
      /\d(E|M)A$/.test(column) ||
      (table === 'B05012PR' && !inPuertoRico) ||
      (table === 'B05012' && inPuertoRico) ||
      place.blank?.includes(column);
    return bare ? null : String(place.value);
  };

  const serveTwins = () => {
    routes.push(
      {
        match: (u) => u.pathname === `${at('acs/acs5', 2024)}/variables.json`,
        respond: () => ({ variables: twinVariables }),
      },
      {
        match: (u) => u.pathname === `${at('acs/acs5', 2024)}/geography.json`,
        respond: () => ({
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
            {
              name: 'tract',
              geoLevelDisplay: '140',
              requires: ['state', 'county'],
              wildcard: ['county'],
              optionalWithWCFor: 'county',
            },
            {
              name: BG,
              geoLevelDisplay: '150',
              requires: ['state', 'county', 'tract'],
              wildcard: ['county', 'tract'],
              optionalWithWCFor: 'tract',
            },
            { name: CBSA, geoLevelDisplay: '310' },
            { name: ZCTA, geoLevelDisplay: '860' },
          ],
        }),
      },
    );
    serveData('acs/acs5', 2024, (url) => {
      const columns = getList(url).flatMap((item) => {
        const table = /^group\((\w+)\)$/.exec(item)?.[1];
        return table ? tableColumns(table) : [item];
      });
      const ucgid = url.searchParams.get('ucgid');
      const [level = '', target = ''] = (url.searchParams.get('for') ?? '').split(':');
      const scope = (url.searchParams.get('in') ?? '')
        .split(' ')
        .filter(Boolean)
        .map((part) => part.split(':'));
      // The collection is the Seattle metro's counties, each keyed by its GEO_ID.
      const places = PLACES.filter(({ codes }) =>
        ucgid
          ? codes.state === '53' &&
            Object.keys(codes).at(-1) === 'county' &&
            ['033', '053', '061'].includes(codes.county ?? '')
          : Object.keys(codes).at(-1) === level &&
            (target === '*' || target.split(',').includes(codes[level] ?? '')) &&
            scope.every(([column = '', code]) => code === '*' || codes[column] === code),
      );
      if (places.length === 0) return new Response(null, { status: 204 });
      const geography = ucgid ? ['ucgid'] : Object.keys(places[0]?.codes ?? {});
      return [
        [...columns, ...geography],
        ...places.map((place) => [
          ...columns.map((column) => cell(column, place)),
          ...(ucgid
            ? [`0500000US${place.codes.state}${place.codes.county}`]
            : geography.map((column) => place.codes[column])),
        ]),
      ];
    });
  };

  const PUERTO_RICO_ONLY =
    'B05012PR is a Puerto Rico–only table, so B05012PR_003E is null outside Puerto Rico. For the 50 states and DC, use its national twin B05012 — B05012_003E in place of B05012PR_003E.';
  const NATIONAL =
    'B05012 covers the 50 states and DC, with a U.S. total that excludes Puerto Rico, so B05012_003E is null in Puerto Rico. For Puerto Rico, use its Puerto Rico twin B05012PR — B05012PR_003E in place of B05012_003E.';

  type DataTool = (typeof allToolDefinitions)[number];
  /** Run a tool and return its notice, asserting content[] reads back the same text. */
  const noticeOf = async (definition: DataTool, input: Record<string, unknown>) => {
    const result = await runToolContract<DataTool>(definition, input);
    expect(result.isError).toBeFalsy();
    const { notice } = structured(result);
    if (notice === undefined) expect(readBlockquotes(textOf(result))).toEqual([]);
    else expect(readNotice(result)).toBe(notice);
    return { notice, rows: structured(result).rows };
  };
  const query = (input: Record<string, unknown>) => noticeOf(censusQueryData, input);
  const compare = (input: Record<string, unknown>) => noticeOf(censusCompareGeographies, input);

  it('census_query_data names B05012PR as Puerto Rico–only and B05012_003E as its twin (step 1)', async () => {
    serveTwins();
    const { notice, rows } = await query({
      variables: ['B05012PR_003E', 'B05012_003E'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
    });

    expect(rows[0]?.variables).toEqual({
      B05012PR_003E: { estimate: null, suppressed: false },
      B05012_003E: { estimate: 589_378, suppressed: false },
    });
    expect(notice).toBe(PUERTO_RICO_ONLY);
  });

  it('census_query_data names B05012PR_003E for the national code in Puerto Rico', async () => {
    serveTwins();
    const { notice } = await query({
      variables: ['B05012_003E'],
      geography_level: 'state',
      geography_fips: '72',
    });

    expect(notice).toBe(NATIONAL);
  });

  it.each([
    ['us', { geography_level: 'us', geography_fips: '1' }],
    ['ZCTA 98101', { geography_level: ZCTA, geography_fips: '98101' }],
    ['CBSA 42660', { geography_level: CBSA, geography_fips: '42660' }],
    ['a ucgid collection', { ucgid: 'pseudo(310M700US42660$0500000)' }],
  ])('census_query_data reads the table, not a state, at %s', async (_where, scope) => {
    serveTwins();
    const { notice, rows } = await query({ variables: ['B05012PR_003E'], ...scope });

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.variables.B05012PR_003E?.estimate === null)).toBe(true);
    expect(notice).toContain(PUERTO_RICO_ONLY);
    expect(notice?.split('Puerto Rico–only table')).toHaveLength(2);
  });

  it('census_query_data gives a table requested whole one sentence, naming no column (step 4)', async () => {
    serveTwins();
    const { notice, rows } = await query({
      group: 'B05012PR',
      geography_level: 'state',
      geography_fips: '53',
    });

    expect(Object.values(rows[0]?.variables ?? {})).toHaveLength(6);
    expect(Object.values(rows[0]?.variables ?? {}).every((v) => v.estimate === null)).toBe(true);
    expect(notice).toBe(
      'B05012PR is a Puerto Rico–only table, so its columns are null outside Puerto Rico. For the 50 states and DC, use its national twin B05012.',
    );
  });

  it.each([
    ['B05012PR_003E in Puerto Rico alone', ['B05012PR_003E'], { geography_fips: '72' }],
    ['a bare null outside the twin tables', ['B19013_001E'], { geography_fips: '053' }],
  ])('census_query_data adds no notice for %s', async (_case, variables, target) => {
    serveTwins();
    const { notice } = await query({
      variables,
      geography_level: target.geography_fips === '72' ? 'state' : 'county',
      ...(target.geography_fips === '053' && { parent_fips: '53' }),
      ...target,
    });

    expect(notice).toBeUndefined();
  });

  it('census_compare_geographies says the column is empty and names its table across WA counties (step 3)', async () => {
    serveTwins();
    const { notice } = await compare({
      variables: ['B05012PR_003E'],
      geography_level: 'county',
      within: '53',
    });

    expect(notice).toBe(
      `No row carries a number for B05012PR_003E — it is empty on every row — so the rows are not ranked: rank follows the order the Census returned them. Set sort_by to a numeric code among the variables to rank on it. ${PUERTO_RICO_ONLY}`,
    );
  });

  it('census_compare_geographies ranks Puerto Rico first among the states and names the table', async () => {
    serveTwins();
    const { notice, rows } = await compare({
      variables: ['B05012PR_003E'],
      geography_level: 'state',
    });

    expect(rows.map((row) => [row.geography_geoid, row.rank])).toEqual([
      ['72', 1],
      ['06', 2],
      ['53', 3],
    ]);
    expect(rows[0]?.variables.B05012PR_003E?.estimate).toBe(87_466);
    expect(notice).toBe(PUERTO_RICO_ONLY);
  });

  it('census_compare_geographies judges the matched rows: Puerto Rico alone gets no notice', async () => {
    serveTwins();
    const { notice, rows } = await compare({
      variables: ['B05012PR_003E'],
      geography_level: 'state',
      geographies: ['72'],
    });

    expect(rows.map((row) => row.geography_geoid)).toEqual(['72']);
    expect(notice).toBeUndefined();
  });

  /** The block groups of one tract: Census Tract 71.01 in King County, or Tract 1 in San Juan. */
  const SEATTLE_BLOCK_GROUPS = {
    geography_level: BG,
    geography_fips: '*',
    parent_fips: '53',
    county_fips: '033',
    tract_fips: '007101',
  };
  const SAN_JUAN_BLOCK_GROUPS = {
    geography_level: BG,
    geography_fips: '*',
    parent_fips: '72',
    county_fips: '127',
    tract_fips: '000100',
  };
  const unranked = (code: string) =>
    `No row carries a number for ${code} — it is empty on every row — so the rows are not ranked: rank follows the order the Census returned them. Set sort_by to a numeric code among the variables to rank on it.`;

  it.each([
    ['B05012PR_003E in Seattle', ['B05012PR_003E'], SEATTLE_BLOCK_GROUPS, PUERTO_RICO_ONLY],
    ['B05012_003E in San Juan', ['B05012_003E'], SAN_JUAN_BLOCK_GROUPS, NATIONAL],
  ])(
    'census_query_data names the table at block group for %s, the side it does not cover',
    async (_case, variables, scope, text) => {
      serveTwins();
      const { notice, rows } = await query({ variables, ...scope });

      expect(rows.length).toBeGreaterThan(0);
      expect(notice).toBe(text);
    },
  );

  it('census_compare_geographies names the table at block group in Seattle for B05012PR_003E', async () => {
    serveTwins();
    const { notice } = await compare({
      variables: ['B05012PR_003E'],
      geography_level: BG,
      within: '53',
      within_county: '033',
    });

    expect(notice).toBe(`${unranked('B05012PR_003E')} ${PUERTO_RICO_ONLY}`);
  });

  /**
   * A null on the side a table covers has a cause of its own: B05012 and B05012PR are unpublished
   * at block group, and acs/acs1 filters a table out of most Washington counties. Naming the twin
   * there would send the caller to a table that reads null too.
   */
  it.each([
    ['B05012_003E at block group in Seattle', ['B05012_003E'], SEATTLE_BLOCK_GROUPS],
    ['B05012PR_003E at block group in San Juan', ['B05012PR_003E'], SAN_JUAN_BLOCK_GROUPS],
    [
      'B05012_003E in a WA county the table is filtered out of',
      ['B05012_003E'],
      { geography_level: 'county', geography_fips: '077', parent_fips: '53' },
    ],
  ])('census_query_data adds no Puerto Rico notice for %s', async (_case, variables, scope) => {
    serveTwins();
    const { notice, rows } = await query({ variables, ...scope });

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.variables[variables[0] ?? '']?.estimate === null)).toBe(true);
    expect(notice).toBeUndefined();
  });

  it('census_query_data adds no notice for a table requested whole across WA counties, one filtered', async () => {
    serveTwins();
    const { notice, rows } = await query({
      group: 'B05012',
      geography_level: 'county',
      geography_fips: '*',
      parent_fips: '53',
    });

    expect(rows.map((row) => row.geography_geoid)).toEqual(['53033', '53053', '53061', '53077']);
    expect(rows[3]?.variables.B05012_003E?.estimate).toBeNull();
    expect(notice).toBeUndefined();
  });

  it.each([
    ['B05012_003E at block group in Seattle', 'B05012_003E', '53', '033'],
    ['B05012PR_003E at block group in San Juan', 'B05012PR_003E', '72', '127'],
  ])(
    'census_compare_geographies says the column is empty, naming no twin, for %s',
    async (_case, code, within, within_county) => {
      serveTwins();
      const { notice } = await compare({
        variables: [code],
        geography_level: BG,
        within,
        within_county,
      });

      expect(notice).toBe(unranked(code));
    },
  );

  it('census_compare_geographies ranks WA counties with no notice when one has the table filtered out', async () => {
    serveTwins();
    const { notice, rows } = await compare({
      variables: ['B05012_003E'],
      geography_level: 'county',
      within: '53',
    });

    expect(rows.map((row) => [row.geography_geoid, row.rank])).toEqual([
      ['53033', 1],
      ['53061', 2],
      ['53053', 3],
      ['53077', 4],
    ]);
    expect(notice).toBeUndefined();
  });

  it('reads the variable metadata the call already loaded, sending no request of its own', async () => {
    const sentBy = async (definition: DataTool, input: Record<string, unknown>) => {
      initCensusApiService();
      initVariableCacheService();
      calls = [];
      const { notice } = await noticeOf(definition, input);
      expect(notice).toContain('Puerto Rico–only table');
      return calls.map((u) => u.pathname);
    };
    serveTwins();
    const metadataAndData = [
      `${at('acs/acs5', 2024)}/variables.json`,
      `${at('acs/acs5', 2024)}/geography.json`,
      at('acs/acs5', 2024),
    ];

    const atKing = { geography_level: 'county', geography_fips: '033', parent_fips: '53' };
    expect(
      (await sentBy(censusQueryData, { ...atKing, variables: ['B05012PR_003E'] })).sort(),
    ).toEqual(metadataAndData.sort());
    expect((await sentBy(censusQueryData, { ...atKing, group: 'B05012PR' })).sort()).toEqual(
      metadataAndData.sort(),
    );
    expect(
      (
        await sentBy(censusCompareGeographies, {
          variables: ['B05012PR_003E'],
          geography_level: 'county',
          within: '53',
        })
      ).sort(),
    ).toEqual(metadataAndData.sort());
  });
});

// ---------------------------------------------------------------------------------------------
// #45 — unknown variables and case
// ---------------------------------------------------------------------------------------------

describe('an unknown variable code is variable_not_found, and case is normalized', () => {
  const rejectUnknown = (code: string) => () =>
    new Response(`error: unknown variable '${code}'`, {
      status: 400,
      headers: { 'content-type': 'text/plain' },
    });

  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '033', parent_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, { within: '53' }],
  ] as const)(
    '%s reports it as NotFound and points at variable search',
    async (_name, definition, scope) => {
      serveMetadata('acs/acs5', 2024, acsVariables);
      serveData('acs/acs5', 2024, rejectUnknown('B19013_001X'));

      const result = await runToolContract(
        definition as typeof censusQueryData,
        {
          variables: ['B19013_001X'],
          geography_level: 'county',
          ...scope,
        } as never,
      );

      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data).toMatchObject({
        reason: 'variable_not_found',
        missingCodes: ['B19013_001X'],
      });
      expect(error.message).toContain('B19013_001X');
      const text = textOf(result);
      expect(text).toContain('census_search_variables');
      expect(text).toContain('reason variable_not_found');
      expect(text).not.toMatch(/(^|\W)retryable/);
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
    },
  );

  it('census_query_data uppercases codes and keys the response by the canonical code', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B19013_001E', 'B19013_001M', 'GEO_ID', 'state', 'county'],
      ['King County, Washington', '122148', '1808', '0500000US53033', '53', '033'],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['b19013_001e', ' B19013_001m ', 'geo_id'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
    });

    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B19013_001E',
      'B19013_001M',
      'GEO_ID',
      'B19013_001EA',
    ]);
    const v = structured(result).rows[0]?.variables ?? {};
    expect(Object.keys(v)).toEqual(['B19013_001E', 'B19013_001M', 'GEO_ID']);
    expect(v.B19013_001E).toMatchObject({
      estimate: 122148,
      moe: 1808,
    });
    expect(structured(result).variable_labels.B19013_001E).toBe(
      'Estimate!!Median household income in the past 12 months',
    );
  });

  /**
   * `B19013_001EA` is accepted by the data API but has no `variables.json` entry. Before, its miss
   * failed the whole label lookup and every code in the response lost its label. It keys its row
   * values, and has no label of its own to state.
   */
  it('census_query_data keeps each label when an annotation column rides along', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B19013_001E', 'B19013_001M', 'B19013_001EA', 'state', 'county'],
      ['King County, Washington', '122148', '1808', null, '53', '033'],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['B19013_001E', 'B19013_001M', 'b19013_001ea'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
    });

    const out = structured(result);
    const v = out.rows[0]?.variables ?? {};
    expect(Object.keys(v)).toEqual(['B19013_001E', 'B19013_001M', 'B19013_001EA']);
    for (const entry of Object.values(v)) expect(entry).not.toHaveProperty('label');
    expect(out.variable_labels).toEqual({
      B19013_001E: 'Estimate!!Median household income in the past 12 months',
      B19013_001M: 'Margin of Error!!Median household income in the past 12 months',
    });
    const text = textOf(result);
    expect(readVariableLabels(text)).toEqual(out.variable_labels);
    for (const label of Object.values(out.variable_labels)) {
      expect(JSON.stringify(result.structuredContent).split(label)).toHaveLength(2);
      expect(text.split(label)).toHaveLength(2);
    }
  });

  /** A business dataset's flag column, like an ACS annotation, sits only in another entry. */
  it('census_query_data gives a cbp flag column requested as a code no label', async () => {
    serveMetadata('cbp', 2023, {
      EMP: { label: 'Number of employees', predicateType: 'int', attributes: 'EMP_F' },
    });
    serveData('cbp', 2023, () => [
      ['NAME', 'EMP', 'EMP_F', 'state', 'county'],
      ['King County, Washington', '1234567', 'r', '53', '033'],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['EMP', 'EMP_F'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      year: 2023,
    });

    const out = structured(result);
    expect(Object.keys(out.rows[0]?.variables ?? {})).toEqual(['EMP', 'EMP_F']);
    expect(out.variable_labels).toEqual({ EMP: 'Number of employees' });
    expect(readVariableLabels(textOf(result))).toEqual({ EMP: 'Number of employees' });
  });

  it('census_compare_geographies ranks by a lowercase sort_by as its canonical code', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B19013_001E', 'state'],
      ['Alabama', '62027', '01'],
      ['Alaska', '95665', '02'],
      ['Arizona', '77315', '04'],
    ]);

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['b19013_001e'],
      geography_level: 'state',
      sort_by: 'b19013_001e',
    });

    const out = structured(result);
    expect(out.rows.map((r) => r.geography_name)).toEqual(['Alaska', 'Arizona', 'Alabama']);
    expect(out.rows[0]?.variables.B19013_001E?.estimate).toBe(95665);
    expect(out.sortVariable).toBe('B19013_001E');
  });
});

/** A plain-text upstream answer at a status, as the Census API sends its one-line rejections. */
const plainStatus = (status: number, body: string) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain' } });

/**
 * #128: the contracts declare upstream_error retryable, so a refusal that set no verdict of its own
 * reached the caller as retryable under a hint saying not to retry. The status table lives at the
 * translation's own seam (tests/services/census-api/errors.test.ts); this pins one status on each
 * side through a tool's wire. The 400 names a column the server added rather than one the caller
 * sent, so it stays upstream_error rather than variable_not_found.
 */
describe('an upstream_error says whether a retry can succeed, on both surfaces (#128)', () => {
  it.each([
    [
      "a 400 naming a column the caller did not send (error: unknown variable 'NAME')",
      () => plainStatus(400, "error: unknown variable 'NAME'"),
      false,
      'Change the query — the Census API rejected it rather than failing transiently, so retrying it unchanged returns the same status.',
      1,
    ],
    [
      'a 503 that persists',
      () => plainStatus(503, 'Service Unavailable'),
      true,
      'Retry the request; if it persists, the Census API is temporarily unavailable for this dataset and year.',
      4,
    ],
  ])('census_query_data: %s', async (_label, respond, retryable, hint, requests) => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, respond);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = runToolContract(censusQueryData, {
        variables: ['B19013_001E'],
        geography_level: 'state',
        geography_fips: '53',
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      const error = errorOf(result);
      expect(error.data).toMatchObject({ reason: 'upstream_error', retryable, recovery: { hint } });
      const text = textOf(result);
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain(
        `(reason upstream_error · ${retryable ? 'retryable' : 'not retryable'})`,
      );
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(requests);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// #59 — the comparison profiles' mixed-case significance columns
// ---------------------------------------------------------------------------------------------

/**
 * acs/acs5/cprofile 2024 names each compared line's significance column in mixed case. The data
 * fake answers the way the Census API does: the dataset's spelling is a column, the uppercased one
 * is a 400 naming it. Values are the live response for Alabama, Alaska, and Washington.
 */
describe('the comparison-profile significance columns are sent and keyed as the dataset spells them', () => {
  // A median's annotation column is read too (#142); no state's is open-ended.
  const CPROFILE_COLUMNS: Record<string, Record<string, string | null>> = {
    '01': {
      NAME: 'Alabama',
      CP03_2024_062E: '63999',
      CP03_2024_062EA: null,
      CP03_2024to2019_062SS: '*',
    },
    '02': {
      NAME: 'Alaska',
      CP03_2024_062E: '92788',
      CP03_2024_062EA: null,
      CP03_2024to2019_062SS: '*',
    },
    '53': {
      NAME: 'Washington',
      CP03_2024_062E: '98141',
      CP03_2024_062EA: null,
      CP03_2024to2019_062SS: '*',
    },
  };

  const serveCprofile = () => {
    serveMetadata('acs/acs5/cprofile', 2024, {
      CP03_2024_062E: {
        label:
          '2020-2024 Estimates!!INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)',
        concept: 'Comparative Economic Characteristics',
        predicateType: 'int',
        group: 'CP03',
        attributes: 'CP03_2024_062EA,CP03_2024to2019_062SS',
      },
      GEOCOMP: {
        label: 'GEO_ID Component',
        required: 'default displayed',
        predicateType: 'string',
      },
    });
    serveData('acs/acs5/cprofile', 2024, (url) => {
      const get = getList(url);
      const unknown = get.find((code) => !(code in (CPROFILE_COLUMNS['53'] ?? {})));
      if (unknown) {
        return new Response(`error: unknown variable '${unknown}'`, {
          status: 400,
          headers: { 'content-type': 'text/plain' },
        });
      }
      const fips = url.searchParams.get('for')?.split(':')[1] ?? '';
      const states = fips === '*' ? ['01', '02', '53'] : [fips];
      return [
        [...get, 'state'],
        ...states.map((state) => [...get.map((code) => CPROFILE_COLUMNS[state]?.[code]), state]),
      ];
    });
  };

  it.each(['CP03_2024to2019_062SS', 'cp03_2024to2019_062ss', 'CP03_2024TO2019_062SS'])(
    'census_query_data sends %s as CP03_2024to2019_062SS and keys the row by it',
    async (code) => {
      serveCprofile();

      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5/cprofile',
        variables: ['CP03_2024_062E', code],
        geography_level: 'state',
        geography_fips: '53',
      });

      expect(result.isError).toBeFalsy();
      expect(getList(dataCalls('acs/acs5/cprofile', 2024)[0])).toEqual([
        'NAME',
        'CP03_2024_062E',
        'CP03_2024to2019_062SS',
        'CP03_2024_062EA',
      ]);
      const [row] = structured(result).rows;
      expect(row?.geography_name).toBe('Washington');
      expect(Object.keys(row?.variables ?? {})).toEqual([
        'CP03_2024_062E',
        'CP03_2024to2019_062SS',
      ]);
      expect(row?.variables.CP03_2024_062E?.estimate).toBe(98141);
      expect(row?.variables.CP03_2024to2019_062SS).toMatchObject({ estimate: null, value: '*' });
      expect(textOf(result)).toContain('CP03_2024to2019_062SS');
    },
  );

  it('census_compare_geographies ranks on a lowercase sort_by naming the significance column', async () => {
    serveCprofile();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'acs/acs5/cprofile',
      variables: ['CP03_2024_062E', 'cp03_2024to2019_062ss'],
      geography_level: 'state',
      sort_by: 'cp03_2024to2019_062ss',
    });

    expect(result.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5/cprofile', 2024)[0])).toEqual([
      'NAME',
      'CP03_2024_062E',
      'CP03_2024to2019_062SS',
      'CP03_2024_062EA',
    ]);
    const out = structured(result);
    expect(out.sortVariable).toBe('CP03_2024to2019_062SS');
    expect(out.rows.map((r) => r.variables.CP03_2024to2019_062SS?.value)).toEqual(['*', '*', '*']);
    // The column holds text on every row, so the notice names it as the unranked sort key.
    expect(out.notice).toContain('No row carries a number for CP03_2024to2019_062SS');
    expect(textOf(result)).toContain('No row carries a number for CP03_2024to2019_062SS');
  });

  it('census_compare_geographies still ranks the estimate when sort_by names it in lowercase', async () => {
    serveCprofile();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'acs/acs5/cprofile',
      variables: ['cp03_2024_062e', 'CP03_2024to2019_062SS'],
      geography_level: 'state',
      sort_by: 'cp03_2024_062e',
    });

    const out = structured(result);
    expect(out.sortVariable).toBe('CP03_2024_062E');
    expect(out.rows.map((r) => r.geography_name)).toEqual(['Washington', 'Alaska', 'Alabama']);
  });

  it('refuses a sort_by outside the variables before any request, in uppercase', async () => {
    serveCprofile();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'acs/acs5/cprofile',
      variables: ['CP03_2024_062E'],
      geography_level: 'state',
      sort_by: 'cp03_2024to2019_062ss',
    });

    expect(errorOf(result).data).toMatchObject({
      reason: 'sort_by_not_requested',
      sortBy: 'CP03_2024TO2019_062SS',
      variables: ['CP03_2024_062E'],
    });
    expect(calls).toHaveLength(0);
  });

  it('names an unknown code in its uppercased form', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, (url) => {
      const unknown = getList(url).find((code) => code !== 'NAME' && !(code in acsVariables));
      return new Response(`error: unknown variable '${unknown}'`, {
        status: 400,
        headers: { 'content-type': 'text/plain' },
      });
    });

    const result = await runToolContract(censusQueryData, {
      variables: ['b19013_001x'],
      geography_level: 'state',
      geography_fips: '53',
    });

    expect(errorOf(result).data).toMatchObject({
      reason: 'variable_not_found',
      missingCodes: ['B19013_001X'],
    });
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', 'B19013_001X']);
  });

  /**
   * The predicate check has already loaded variables.json when the codes are spelled, so a
   * successful call sends the same requests it always has: geography.json, variables.json, data.
   */
  it.each([
    [
      'census_query_data',
      censusQueryData,
      { geography_fips: '53', variables: ['CP03_2024_062E', 'cp03_2024to2019_062ss'] },
    ],
    [
      'census_compare_geographies',
      censusCompareGeographies,
      { variables: ['CP03_2024_062E', 'cp03_2024to2019_062ss'] },
    ],
  ] as const)('%s spends no request on spelling', async (_name, definition, input) => {
    serveCprofile();

    const result = await runToolContract(
      definition as typeof censusQueryData,
      { dataset: 'acs/acs5/cprofile', geography_level: 'state', ...input } as never,
    );

    expect(result.isError).toBeFalsy();
    expect(calls.map((u) => u.pathname)).toEqual([
      '/data/2024/acs/acs5/cprofile/geography.json',
      '/data/2024/acs/acs5/cprofile/variables.json',
      '/data/2024/acs/acs5/cprofile',
    ]);
  });
});

/**
 * A successful call's upstream requests, pinned before the spelling and sibling lookups landed:
 * neither may add a request to a call that succeeds.
 */
describe('a successful data call sends the same requests as before (characterization)', () => {
  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, {}],
  ] as const)(
    '%s sends geography.json, variables.json, then the data request',
    async (_n, def, scope) => {
      serveMetadata('acs/acs5', 2024, acsVariables);
      serveData('acs/acs5', 2024, () => [
        ['NAME', 'B19013_001E', 'state'],
        ['Washington', '103748', '53'],
      ]);

      const result = await runToolContract(
        def as typeof censusQueryData,
        { variables: ['b19013_001e'], geography_level: 'state', ...scope } as never,
      );

      expect(result.isError).toBeFalsy();
      expect(calls.map((u) => u.pathname)).toEqual([
        '/data/2024/acs/acs5/geography.json',
        '/data/2024/acs/acs5/variables.json',
        '/data/2024/acs/acs5',
      ]);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// #65 — variable_not_found names the sibling dataset that holds the code
// ---------------------------------------------------------------------------------------------

describe('variable_not_found names the sibling dataset that publishes the code', () => {
  /** The servlet container page the per-variable endpoint answers a code it lacks with. */
  const notHeld = () =>
    new Response(
      '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title></head><body><h1>HTTP Status 404 – Not Found</h1></body></html>',
      { status: 404, headers: { 'content-type': 'text/html' } },
    );

  /** The live 2024 acs/acs5/subject record for S1701_C03_001E. */
  const S1701_RECORD = {
    name: 'S1701_C03_001E',
    label:
      'Estimate!!Percent below poverty level!!Population for whom poverty status is determined',
    concept: 'Poverty Status in the Past 12 Months',
    predicateType: 'float',
    group: 'S1701',
    limit: 0,
    attributes: 'S1701_C03_001EA,S1701_C03_001M,S1701_C03_001MA',
  };

  const rejectUnknown = (url: URL) => {
    const unknown = getList(url).find((code) => code !== 'NAME' && !(code in acsVariables));
    return new Response(`error: unknown variable '${unknown}'`, {
      status: 400,
      headers: { 'content-type': 'text/plain' },
    });
  };

  const lookups = () => calls.filter((u) => u.pathname.includes('/variables/'));

  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, {}],
  ] as const)(
    '%s points S1701_C03_001E on acs/acs5 at acs/acs5/subject',
    async (_n, def, scope) => {
      serveMetadata('acs/acs5', 2024, acsVariables);
      serveData('acs/acs5', 2024, rejectUnknown);
      routes.push({
        match: (u) => u.pathname === '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json',
        respond: () => S1701_RECORD,
      });

      const result = await runToolContract(
        def as typeof censusQueryData,
        { variables: ['S1701_C03_001E'], geography_level: 'state', ...scope } as never,
      );

      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data).toMatchObject({
        reason: 'variable_not_found',
        missingCodes: ['S1701_C03_001E'],
        dataset: 'acs/acs5',
      });
      const hint = (error.data.recovery as { hint: string }).hint;
      expect(hint).toContain('S1701_C03_001E is in acs/acs5/subject — query that dataset');
      expect(hint).not.toContain('not acs/acs5');
      expect(hint).toContain('names only the first unknown code');
      expect(textOf(result)).toContain('S1701_C03_001E is in acs/acs5/subject');
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
      expect(lookups().map((u) => u.pathname)).toEqual([
        '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json',
      ]);
    },
  );

  it('keeps the search hint when no candidate holds the code', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, rejectUnknown);
    routes.push({ match: (u) => u.pathname.includes('/variables/S9999_'), respond: notHeld });

    const result = await runToolContract(censusQueryData, {
      variables: ['S9999_C99_999E'],
      geography_level: 'state',
      geography_fips: '53',
    });

    const hint = (errorOf(result).data.recovery as { hint: string }).hint;
    expect(hint).toBe(
      'Call census_search_variables to find valid codes for this dataset and year, or census_get_variable to confirm one. The Census API names only the first unknown code in a request, so check the others before retrying.',
    );
    expect(lookups().map((u) => u.pathname)).toEqual([
      '/data/2024/acs/acs5/subject/variables/S9999_C99_999E.json',
      '/data/2024/acs/acs1/subject/variables/S9999_C99_999E.json',
      '/data/2024/acs/acs1/spp/variables/S9999_C99_999E.json',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// #46 — the 50-column get= limit
// ---------------------------------------------------------------------------------------------

describe('the Census 50-column limit is enforced before the data request', () => {
  const codes = (n: number) =>
    Array.from({ length: n }, (_, i) => `B01001_${String(i + 1).padStart(3, '0')}E`);

  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, {}],
  ] as const)(
    '%s refuses 50 ACS codes, which with NAME is 51 columns',
    async (_name, definition, scope) => {
      serveMetadata('acs/acs5', 2024, acsVariables);
      serveData('acs/acs5', 2024, () => [
        ['NAME', 'state'],
        ['Washington', '53'],
      ]);

      const result = await runToolContract(
        definition as typeof censusQueryData,
        {
          variables: codes(50),
          geography_level: 'state',
          ...scope,
        } as never,
      );

      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({
        reason: 'too_many_variables',
        maxVariables: 49,
        requested: 50,
      });
      expect(error.message).toContain('49');
      expect(textOf(result)).toMatch(/at most 49/);
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(0);
    },
  );

  it('census_query_data sends 49 ACS codes', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, (url) => {
      const header = getList(url);
      return [
        [...header, 'state'],
        ['Washington', ...header.slice(1).map(() => '1'), '53'],
      ];
    });

    const result = await runToolContract(censusQueryData, {
      variables: codes(49),
      geography_level: 'state',
      geography_fips: '53',
    });

    expect(result.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toHaveLength(50);
  });

  /** cbp 2023 adds a label column for every filter dimension the query leaves unset. */
  const cbpVariables = {
    ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
    EMP: { label: 'Number of employees', predicateType: 'int', attributes: 'EMP_F' },
    PAYANN: { label: 'Annual payroll ($1,000)', predicateType: 'int', attributes: 'PAYANN_F' },
    NAICS2017: {
      label: '2017 NAICS code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'NAICS2017_F,NAICS2017_LABEL,NAICS2017_F',
    },
    LFO: {
      label: 'Legal form of organization code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'LFO_LABEL',
    },
    EMPSZES: {
      label: 'Employment size of establishments code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'EMPSZES_LABEL',
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  };

  it('counts the label columns added for unset dimensions, and names them', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, () => [
      ['NAME', 'state'],
      ['Washington', '53'],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: codes(47),
      geography_level: 'state',
      geography_fips: '53',
      dataset: 'cbp',
    });

    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'too_many_variables',
      maxVariables: 46,
      requested: 47,
    });
    for (const column of ['EMPSZES_LABEL', 'LFO_LABEL', 'NAICS2017_LABEL']) {
      expect(error.message).toContain(column);
    }
    expect(dataCalls('cbp', 2023)).toHaveLength(0);
  });

  /**
   * Flag columns are extras the server adds. When they do not fit, the request still goes out and
   * the response says which values went unchecked — a request that fit before must not fail now.
   */
  it('sends the request without the flag columns that do not fit, and says so', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      return [
        [...header, 'state'],
        ['Washington', ...header.slice(1).map((h) => (h.endsWith('_LABEL') ? 'All' : '5')), '53'],
      ];
    });

    // NAME + 3 label columns + 45 codes = 49, leaving room for one of the three flag columns.
    const result = await runToolContract(censusQueryData, {
      variables: ['ESTAB', 'EMP', 'PAYANN', ...codes(42)],
      geography_level: 'state',
      geography_fips: '53',
      dataset: 'cbp',
    });

    expect(result.isError).toBeFalsy();
    const sent = getList(dataCalls('cbp', 2023)[0]);
    expect(sent).toHaveLength(50);
    expect(sent).toContain('ESTAB_F');
    expect(sent).not.toContain('EMP_F');
    const notice = structured(result).notice ?? '';
    expect(notice).toMatch(/not checked/i);
    expect(notice).toContain('EMP');
    expect(notice).toContain('PAYANN');
    expect(textOf(result)).toMatch(/not checked/i);
    // NAME and the 3 label columns leave 46 for codes, so 23 flagged codes are checked per call.
    expect(notice).toContain('Query those codes in calls of at most 23 to check them');
    expect(notice).toContain('has 46 of the 50 columns for codes');
    expect(readNotice(result)).toContain('calls of at most 23');
  });

  /**
   * A comparison ranks on sort_by, and a withheld value of it read as 0 ranks as one, so the free
   * flag column goes to it ahead of the codes listed before it.
   */
  it('census_compare_geographies gives the free flag column to sort_by', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      return [
        [...header, 'state'],
        ['Washington', ...header.slice(1).map((h) => (h.endsWith('_LABEL') ? 'All' : '5')), '53'],
      ];
    });

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['ESTAB', 'EMP', 'PAYANN', ...codes(42)],
      sort_by: 'PAYANN',
      geography_level: 'state',
      dataset: 'cbp',
    });

    expect(result.isError).toBeFalsy();
    const sent = getList(dataCalls('cbp', 2023)[0]);
    expect(sent).toHaveLength(50);
    expect(sent.filter((column) => column.endsWith('_F'))).toEqual(['PAYANN_F']);
    const notice = structured(result).notice ?? '';
    expect(notice).toContain('Flags were not checked for ESTAB, EMP:');
    expect(notice).toContain('Query those codes in calls of at most 23 to check them');
  });
});

// ---------------------------------------------------------------------------------------------
// #47 — business-dataset flag columns
// ---------------------------------------------------------------------------------------------

describe('a withheld business-dataset value is reported as withheld, not zero', () => {
  const ecnbasicVariables = {
    ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
    RCPTOT: {
      label: 'Sales, value of shipments, or revenue ($1,000)',
      predicateType: 'int',
      attributes: 'RCPTOT_F',
    },
    EMP: { label: 'Number of employees', predicateType: 'int', attributes: 'EMP_F' },
    NAICS2022: {
      label: '2022 NAICS code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'NAICS2022_F,NAICS2022_LABEL,NAICS2022_F',
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  };

  /** Live `ecnbasic` 2022 hospital rows (NAICS2022=622), trimmed to the columns requested. */
  const hospitalRows = (url: URL) => {
    const rows: Record<string, Record<string, string | null>> = {
      '007': {
        NAME: 'Chelan County, Washington',
        ESTAB: '4',
        RCPTOT: '0',
        RCPTOT_F: 'D',
        EMP: '2955',
        EMP_F: null,
      },
      '033': {
        NAME: 'King County, Washington',
        ESTAB: '25',
        RCPTOT: '14293515',
        RCPTOT_F: null,
        EMP: '54853',
        EMP_F: null,
      },
      '053': {
        NAME: 'Pierce County, Washington',
        ESTAB: '11',
        RCPTOT: '0',
        RCPTOT_F: 'D',
        EMP: '0',
        EMP_F: 'j',
      },
      '057': {
        NAME: 'Skagit County, Washington',
        ESTAB: '3',
        RCPTOT: '504352',
        RCPTOT_F: null,
        EMP: '2472',
        EMP_F: null,
      },
    };
    const header = getList(url);
    const county = url.searchParams.get('for')?.split(':')[1] ?? '*';
    const pick = county === '*' ? Object.keys(rows) : [county];
    return [
      [...header, 'NAICS2022', 'state', 'county'],
      ...pick.map((c) => [...header.map((h) => rows[c]?.[h] ?? null), '622', '53', c]),
    ];
  };

  it('census_query_data reports the flagged receipts as suppressed on both surfaces', async () => {
    serveMetadata('ecnbasic', 2022, ecnbasicVariables);
    serveData('ecnbasic', 2022, hospitalRows);

    const result = await runToolContract(censusQueryData, {
      variables: ['ESTAB', 'RCPTOT', 'EMP'],
      geography_level: 'county',
      geography_fips: '007',
      parent_fips: '53',
      dataset: 'ecnbasic',
      predicates: { NAICS2022: '622' },
    });

    expect(getList(dataCalls('ecnbasic', 2022)[0])).toEqual([
      'NAME',
      'ESTAB',
      'RCPTOT',
      'EMP',
      'ESTAB_F',
      'RCPTOT_F',
      'EMP_F',
    ]);
    const v = structured(result).rows[0]?.variables ?? {};
    expect(v.RCPTOT).toMatchObject({ estimate: null, suppressed: true, flag: { code: 'D' } });
    expect(v.RCPTOT?.suppression_reason).toMatch(/withheld to avoid disclosing/i);
    expect(v.EMP).toMatchObject({ estimate: 2955, suppressed: false });
    expect(v.ESTAB).toMatchObject({ estimate: 4, suppressed: false });
    expect(structured(result).rows[0]?.geography_geoid).toBe('53007');
    const text = textOf(result);
    expect(text).toMatch(/\*\*RCPTOT:\*\* Suppressed \(Withheld to avoid disclosing/);
    expect(text).not.toMatch(/\*\*RCPTOT:\*\* 0/);
  });

  it.each(['desc', 'asc'] as const)(
    'census_compare_geographies never ranks a withheld zero as a number (%s)',
    async (sortDir) => {
      serveMetadata('ecnbasic', 2022, ecnbasicVariables);
      serveData('ecnbasic', 2022, hospitalRows);

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['RCPTOT', 'EMP'],
        geography_level: 'county',
        within: '53',
        dataset: 'ecnbasic',
        predicates: { NAICS2022: '622' },
        sort_dir: sortDir,
      });

      const rows = structured(result).rows;
      const ranked = rows.map((r) => [
        r.geography_name.split(' ')[0],
        r.variables.RCPTOT?.estimate,
      ]);
      expect(ranked.slice(0, 2)).toEqual(
        sortDir === 'desc'
          ? [
              ['King', 14293515],
              ['Skagit', 504352],
            ]
          : [
              ['Skagit', 504352],
              ['King', 14293515],
            ],
      );
      expect(ranked.slice(2).map(([, estimate]) => estimate)).toEqual([null, null]);
      const pierce = rows.find((r) => r.geography_name.startsWith('Pierce'));
      expect(pierce?.variables.EMP?.suppression_reason).toContain('10,000 to 24,999 employees');
      expect(pierce?.variables.RCPTOT?.flag).toMatchObject({ code: 'D' });
      expect(textOf(result)).toMatch(/\*\*EMP:\*\* Suppressed \(.*10,000 to 24,999 employees/);
    },
  );

  /**
   * `RCPTOT_IMP` publishes its answer as a digit band in its flag and `0` in the measure on every
   * row. Ranked as numbers, every county ties at 0 and the Census return order reads as a ranking.
   */
  it('census_compare_geographies does not rank the zeros of a range column', async () => {
    serveMetadata('ecnbasic', 2022, {
      ...ecnbasicVariables,
      RCPTOT_IMP: {
        label: 'Range indicating imputed percentage of total sales, value of shipments, or revenue',
        predicateType: 'int',
        attributes: 'RCPTOT_IMP_F',
      },
    });
    serveData('ecnbasic', 2022, (url) => {
      const header = getList(url);
      const bands: Record<string, string> = { '001': '4', '003': '1', '005': '3' };
      return [
        [...header, 'NAICS2022', 'state', 'county'],
        ...Object.entries(bands).map(([county, band]) => [
          ...header.map((h) =>
            h === 'NAME' ? `County ${county}, Washington` : h === 'RCPTOT_IMP_F' ? band : '0',
          ),
          '62',
          '53',
          county,
        ]),
      ];
    });

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['RCPTOT_IMP'],
      geography_level: 'county',
      within: '53',
      dataset: 'ecnbasic',
      predicates: { NAICS2022: '62' },
    });

    const out = structured(result);
    expect(out.rows.map((r) => r.variables.RCPTOT_IMP?.estimate)).toEqual([null, null, null]);
    expect(out.rows[0]?.variables.RCPTOT_IMP?.flag).toMatchObject({ code: '4' });
    expect(out.notice).toMatch(/not ranked/i);
    expect(textOf(result)).toMatch(/\*\*RCPTOT_IMP:\*\* Suppressed \(.*40% to less than 50%/);
  });
});

// ---------------------------------------------------------------------------------------------
// #41 — blank and "*" predicate values
// ---------------------------------------------------------------------------------------------

describe('predicate values: blank is omitted, "*" is a labelled breakdown', () => {
  const cbpVariables = {
    ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
    NAICS2017: {
      label: '2017 NAICS code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'NAICS2017_F,NAICS2017_LABEL,NAICS2017_F',
    },
    LFO: {
      label: 'Legal form of organization code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'LFO_LABEL',
    },
    EMPSZES: {
      label: 'Employment size of establishments code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'EMPSZES_LABEL',
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  };

  /** Echo the requested columns, one row per NAICS category when NAICS2017 is wildcarded. */
  const cbpRows = (url: URL) => {
    const header = getList(url);
    const naics = url.searchParams.get('NAICS2017');
    const categories =
      naics === '*'
        ? [
            ['00', 'Total for all sectors', '93517'],
            ['11', 'Agriculture, forestry, fishing and hunting', '177'],
            ['1151', 'Support activities for crop production', '12'],
          ]
        : [[naics ?? '00', 'Total for all sectors', naics ? '577' : '202177']];
    const echoed = ['NAICS2017', 'LFO', 'EMPSZES'].filter((k) => url.searchParams.has(k));
    return [
      [...header, ...echoed, 'state', 'county'],
      ...categories.map(([code, label, estab]) => [
        ...header.map((h) =>
          h === 'NAME'
            ? 'King County, Washington'
            : h === 'ESTAB'
              ? estab
              : h === 'NAICS2017_LABEL'
                ? label
                : h.endsWith('_LABEL')
                  ? 'All establishments'
                  : null,
        ),
        ...echoed.map((k) => (k === 'NAICS2017' ? code : url.searchParams.get(k))),
        '53',
        '033',
      ]),
    ];
  };

  it('census_query_data labels each category row from the dimension label column', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, cbpRows);

    const result = await runToolContract(censusQueryData, {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { NAICS2017: '*', LFO: '001', EMPSZES: '001' },
    });

    const call = dataCalls('cbp', 2023)[0];
    expect(call?.searchParams.get('NAICS2017')).toBe('*');
    expect(getList(call)).toEqual(['NAME', 'ESTAB', 'NAICS2017_LABEL', 'ESTAB_F']);
    const out = structured(result);
    expect(out.rows.map((r) => r.record)).toEqual([
      { NAICS2017: { code: '00', label: 'Total for all sectors' } },
      { NAICS2017: { code: '11', label: 'Agriculture, forestry, fishing and hunting' } },
      { NAICS2017: { code: '1151', label: 'Support activities for crop production' } },
    ]);
    expect(out.rows.every((r) => r.geography_geoid === '53033')).toBe(true);
    expect(out.notice).toContain('NAICS2017');
    expect(out.notice).toContain('"11" (Agriculture, forestry, fishing and hunting)');
    const text = textOf(result);
    expect(text).toContain(
      '### King County, Washington — NAICS2017 11 (Agriculture, forestry, fishing and hunting)',
    );
  });

  it('census_query_data treats a blank value as omitted and reports the default applied', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, cbpRows);

    const result = await runToolContract(censusQueryData, {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { NAICS2017: '  ', LFO: '001', EMPSZES: '001' },
    });

    const call = dataCalls('cbp', 2023)[0];
    expect(call?.searchParams.has('NAICS2017')).toBe(false);
    expect(getList(call)).toContain('NAICS2017_LABEL');
    const out = structured(result);
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]?.applied_filters).toEqual({ NAICS2017: 'Total for all sectors' });
    expect(out.rows[0]?.record).toBeUndefined();
    expect(out.notice).toContain(
      'NAICS2017 (2017 NAICS code) — the API applied "Total for all sectors"',
    );
  });

  it('census_query_data matches a lowercase predicate key to its canonical code', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, cbpRows);

    const result = await runToolContract(censusQueryData, {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { naics2017: '5112', lfo: '001', Empszes: '001' },
    });

    expect(result.isError).toBeFalsy();
    const call = dataCalls('cbp', 2023)[0];
    expect(call?.searchParams.get('NAICS2017')).toBe('5112');
    expect(call?.searchParams.has('naics2017')).toBe(false);
    expect(structured(result).rows[0]?.variables.ESTAB?.estimate).toBe(577);
    expect(structured(result).notice).toBeUndefined();
  });

  it('census_compare_geographies refuses a "*" breakdown and names the dimension to pin', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, cbpRows);

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['ESTAB'],
      geography_level: 'county',
      within: '53',
      dataset: 'cbp',
      predicates: { NAICS2017: '*', LFO: '001', EMPSZES: '001' },
    });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'ambiguous_rows' });
    const hint = (error.data.recovery as { hint: string }).hint;
    expect(hint).toContain('NAICS2017');
    expect(hint).toContain('"11" (Agriculture, forestry, fishing and hunting)');
  });

  /**
   * Two King County rows nothing in the response separates. cbp declares filter dimensions, so
   * both tools send the caller to them — never to GEO_ID, which pins rows only on a dataset that
   * declares none (geoinfo, #92).
   */
  const unseparatedRows = (url: URL) => {
    const [header = [], row = []] = cbpRows(url);
    return [header, row, header.map((column, i) => (column === 'ESTAB' ? '612' : row[i]))];
  };
  const pinned = { NAICS2017: '00', LFO: '001', EMPSZES: '001' };

  it('census_query_data names the filter dimensions for one geography on rows nothing separates', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, unseparatedRows);

    const result = await runToolContract(censusQueryData, {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: pinned,
    });

    expect(structured(result).rows).toHaveLength(2);
    const notice = structured(result).notice ?? '';
    expect(notice).toContain(
      "cbp (2023) returned 2 rows for a single geography and nothing in the response separates them. Set the dataset's filter dimensions explicitly in predicates to pin one — census_list_predicate_values enumerates the codes each one accepts.",
    );
    expect(notice).not.toContain('GEO_ID');
    expect(readNotice(result)).toBe(notice);
  });

  it('census_compare_geographies names the filter dimensions for rows nothing separates', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, unseparatedRows);

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['ESTAB'],
      geography_level: 'county',
      within: '53',
      dataset: 'cbp',
      predicates: pinned,
    });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'ambiguous_rows', rowsPerGeography: 2 });
    const hint = (error.data.recovery as { hint: string }).hint;
    expect(hint).toBe(
      "Set the dataset's filter dimensions explicitly in predicates — census_list_predicate_values enumerates the codes each one accepts — or query one geography at a time with census_query_data.",
    );
    const paragraphs = readParagraphs(textOf(result));
    expect(paragraphs.find((p) => p.startsWith('Recovery: '))).toBe(`Recovery: ${hint}`);
  });
});

// ---------------------------------------------------------------------------------------------
// #209 — NAICS for whichever industry column a vintage publishes
// ---------------------------------------------------------------------------------------------

describe('NAICS reads as the industry column of each vintage (#209)', () => {
  /** Orleans Parish food services establishments, as each cbp vintage answers 722. */
  const FOOD_SERVICES: Record<number, string> = { 2015: '1273', 2019: '1406', 2023: '1504' };
  const columnOf = (year: number) => (year < 2017 ? 'NAICS2012' : 'NAICS2017');
  const LABELS: Record<string, string> = {
    '00': 'Total for all sectors',
    '722': 'Food services and drinking places',
  };
  const scope = { dataset: 'cbp', geography_level: 'county' };
  const query = { ...scope, variables: ['ESTAB'], geography_fips: '22071' };
  const pinned = { LFO: '001', EMPSZES: '001' };

  beforeEach(() => {
    for (const year of [2015, 2019, 2023]) {
      const column = columnOf(year);
      const dimension = (label: string, code: string) => ({
        label,
        required: 'default displayed',
        predicateType: 'string',
        attributes: `${code}_LABEL`,
      });
      serveMetadata('cbp', year, {
        ESTAB: { label: 'Number of establishments', predicateType: 'int' },
        EMP: { label: 'Number of employees', predicateType: 'int' },
        [column]: dimension(`${column.slice(-4)} NAICS code`, column),
        LFO: dimension('Legal form of organization code', 'LFO'),
        EMPSZES: dimension('Employment size of establishments code', 'EMPSZES'),
      });
      serveData('cbp', year, (url) => {
        const header = getList(url);
        const unknown = [...header, ...url.searchParams.keys()].find(
          (code) => /^NAICS(?!\d{4}_LABEL$)/.test(code) && code !== column,
        );
        if (unknown) {
          return new Response(`error: unknown variable '${unknown}'`, { status: 400 });
        }
        const sent = url.searchParams.getAll(column);
        const every = sent.includes('*') || (sent.length === 0 && header.includes(column));
        const codes = every ? ['00', '722'] : sent.filter((code) => code in LABELS);
        if (codes.length === 0) return new Response(null, { status: 204 });
        const echoed = [column, 'LFO', 'EMPSZES'].filter((key) => url.searchParams.has(key));
        return [
          [...header, ...echoed, 'state', 'county'],
          ...codes.map((code) => {
            const cells: Record<string, string> = {
              NAME: 'Orleans Parish, Louisiana',
              ESTAB: code === '722' ? (FOOD_SERVICES[year] as string) : '9117',
              EMP: code === '722' ? '30000' : '180000',
              [column]: code,
              [`${column}_LABEL`]: LABELS[code] as string,
              LFO: '001',
              EMPSZES: '001',
              LFO_LABEL: 'All establishments',
              EMPSZES_LABEL: 'All establishments',
            };
            return [...[...header, ...echoed].map((key) => cells[key]), '22', '071'];
          }),
        ];
      });
    }
  });

  const TWO_COLUMNS =
    'NAICS was read as NAICS2012 (2015) and NAICS2017 (2019, 2023). A code can cover different industries in different revisions.';
  const estimates = (result: { structuredContent?: unknown }) =>
    structured(result).rows.map((row) => row.variables.ESTAB?.estimate);

  it.each(['NAICS', 'naics'])('answers %s across a revision in one call', async (key) => {
    const result = await runToolContract(censusQueryData, {
      ...query,
      years: [2015, 2019, 2023],
      predicates: { [key]: '722', ...pinned },
    });

    expect(estimates(result)).toEqual([1273, 1406, 1504]);
    expect(dataCalls('cbp', 2015)[0]?.searchParams.get('NAICS2012')).toBe('722');
    expect(dataCalls('cbp', 2023)[0]?.searchParams.get('NAICS2017')).toBe('722');
    expect(calls.every((url) => !url.searchParams.has('NAICS'))).toBe(true);
    // The dictionary and geography each vintage reads anyway, and one data request.
    expect(calls).toHaveLength(9);
    expect(structured(result).notice).toBe(TWO_COLUMNS);
    expect(readNotice(result)).toBe(TWO_COLUMNS);
  });

  it('breaks down by industry for "*" and for variables, keeping the published names', async () => {
    const byPredicate = await runToolContract(censusQueryData, {
      ...query,
      years: [2015, 2019],
      sort_by: 'ESTAB',
      sort_dir: 'asc',
      predicates: { NAICS: '*', ...pinned },
    });
    const records = [
      { NAICS2012: { code: '722', label: 'Food services and drinking places' } },
      { NAICS2012: { code: '00', label: 'Total for all sectors' } },
      { NAICS2017: { code: '722', label: 'Food services and drinking places' } },
      { NAICS2017: { code: '00', label: 'Total for all sectors' } },
    ];
    expect(structured(byPredicate).rows.map((row) => row.record)).toEqual(records);
    expect(estimates(byPredicate)).toEqual([1273, 9117, 1406, 9117]);

    const byVariable = await runToolContract(censusQueryData, {
      ...query,
      variables: ['ESTAB', 'NAICS'],
      years: [2015, 2019],
      sort_by: 'ESTAB',
      sort_dir: 'asc',
      predicates: pinned,
    });
    expect(structured(byVariable).rows.map((row) => row.record)).toEqual(records);
    expect(Object.keys(structured(byVariable).variable_labels)).toEqual([
      'ESTAB',
      'NAICS2012',
      'NAICS2017',
    ]);
    expect(structured(byVariable).rows[0]?.variables.NAICS2012?.value).toBe('722');
    expect(textOf(byVariable)).toContain(
      'Orleans Parish, Louisiana — 2019 — NAICS2017 722 (Food services and drinking places)',
    );
  });

  it('sorts by NAICS named as the only variable, which holds codes, so code order stays', async () => {
    const result = await runToolContract(censusQueryData, {
      ...query,
      variables: ['NAICS'],
      year: 2015,
      sort_by: 'NAICS',
      predicates: pinned,
    });
    expect(structured(result).rows.map((row) => row.variables.NAICS2012?.value)).toEqual([
      '00',
      '722',
    ]);
    expect(structured(result).notice).toMatch(/^NAICS was read as NAICS2012 \(2015\)\. /);
    expect(structured(result).notice).toContain('because NAICS2012 has no numeric estimates');
  });

  it('takes a list, with the sector range hint on the code that matched nothing', async () => {
    const result = await runToolContract(censusQueryData, {
      ...query,
      geography_level: 'counties',
      year: 2023,
      predicates: { NAICS: ['722', '31'], ...pinned },
    });
    expect(dataCalls('cbp', 2023)[0]?.searchParams.getAll('NAICS2017')).toEqual(['722', '31']);
    const { notice } = structured(result);
    expect(notice).toMatch(
      /^NAICS was read as NAICS2017 \(2023\)\. geography_level "counties" was read as "county"\. /,
    );
    expect(notice).toContain('NAICS2017 "31" returns no row — send "31-33"');
  });

  it('works in census_compare_geographies, beside a denominator', async () => {
    const result = await runToolContract(censusCompareGeographies, {
      ...scope,
      variables: ['EMP'],
      denominator: 'ESTAB',
      within: '22',
      year: 2023,
      predicates: { NAICS: '722', ...pinned },
    });
    expect(dataCalls('cbp', 2023)[0]?.searchParams.get('NAICS2017')).toBe('722');
    expect(structured(result).rows).toMatchObject([
      { variables: { EMP: { estimate: 30000 }, ESTAB: { estimate: 1504 } }, rank: 1 },
    ]);
    expect(structured(result).notice).toBe('NAICS was read as NAICS2017 (2023).');
    expect(readNotice(result)).toBe('NAICS was read as NAICS2017 (2023).');
  });

  it('names the published column when a comparison breaks down by NAICS', async () => {
    for (const input of [
      { variables: ['ESTAB'], predicates: { NAICS: '*', ...pinned } },
      { variables: ['ESTAB', 'NAICS'], sort_by: 'NAICS', predicates: pinned },
    ]) {
      const result = await runToolContract(censusCompareGeographies, {
        ...scope,
        within: '22',
        year: 2015,
        ...input,
      });
      const { data } = errorOf(result);
      expect(data.reason).toBe('ambiguous_rows');
      expect((data.recovery as { hint: string }).hint).toContain('NAICS2012');
    }
  });

  it('keeps the sector range hint of a comparison that matched nothing', async () => {
    const result = await runToolContract(censusCompareGeographies, {
      ...scope,
      variables: ['ESTAB'],
      within: '22',
      year: 2023,
      predicates: { NAICS: '31', ...pinned },
    });
    expect((errorOf(result).data.recovery as { hint: string }).hint).toContain(
      'never as "31" alone, so NAICS2017 "31" returns no row — send "31-33"',
    );
  });

  it('refuses NAICS beside a revision column, naming each vintage’s own', async () => {
    const result = await runToolContract(censusQueryData, {
      ...query,
      years: [2015, 2019],
      predicates: { NAICS: '722', NAICS2017: '722' },
    });
    const { message, data } = errorOf(result);
    expect(message).toBe(
      'NAICS, NAICS2017 are not variables in cbp (2015). NAICS is not a variable in cbp (2019).',
    );
    expect(data.reason).toBe('predicate_not_supported');
    const step = (column: string) =>
      `cbp names its industry column ${column}. Use that name, or NAICS, which reads as each year's own column when the call names no other NAICS column.`;
    const hint = `For 2015: ${step('NAICS2012')} For 2019: ${step('NAICS2017')}`;
    expect((data.recovery as { hint: string }).hint).toBe(hint);
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
  });

  it('leaves NAICS unread beside a published column in variables', async () => {
    const result = await runToolContract(censusQueryData, {
      ...query,
      variables: ['ESTAB', 'NAICS2017'],
      year: 2019,
      predicates: { NAICS: '722' },
    });
    expect(errorOf(result).message).toBe('NAICS is not a variable in cbp (2019).');
    expect(dataCalls('cbp', 2019)).toEqual([]);
  });

  it('keeps a published name’s per-year gap, with no notice of a reading', async () => {
    const result = await runToolContract(censusQueryData, {
      ...query,
      years: [2015, 2019],
      predicates: { NAICS2017: '722', ...pinned },
    });
    expect(estimates(result)).toEqual([1406]);
    expect(structured(result).notice).toMatch(/^NAICS2017 is not a variable in cbp \(2015\)\. /);
    expect(structured(result).notice).not.toContain('was read as');
  });

  it('names a comparison’s own industry column for one it lacks', async () => {
    const result = await runToolContract(censusCompareGeographies, {
      ...scope,
      variables: ['ESTAB'],
      year: 2015,
      predicates: { NAICS2017: '722' },
    });
    expect((errorOf(result).data.recovery as { hint: string }).hint).toMatch(
      /^cbp \(2015\) names its industry column NAICS2012\. Use that name, or NAICS,/,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// #35 — census_query_data caps and pages its rows
// ---------------------------------------------------------------------------------------------

/**
 * A deterministic shuffle, so the fake answers out of GEOID order and a test can tell a sort from
 * an upstream order that happened to be sorted already.
 */
const shuffled = <T>(items: T[]): T[] => {
  const out = [...items];
  let seed = 7;
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const j = seed % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
};

/** `n` Los Angeles County tract codes, ascending. */
const tractCodes = (n: number) =>
  Array.from({ length: n }, (_, i) => String(101 + i * 3).padStart(6, '0'));

/** Serve LA County tracts for `acs/acs5` 2024, answering in a shuffled order. */
const serveTracts = (n: number) => {
  serveMetadata('acs/acs5', 2024, acsVariables);
  const tracts = shuffled(tractCodes(n));
  serveData('acs/acs5', 2024, (url) => {
    const header = getList(url);
    const tract = url.searchParams.get('for')?.split(':')[1] ?? '*';
    const pick = tract === '*' ? tracts : tracts.filter((t) => t === tract);
    return [
      [...header, 'state', 'county', 'tract'],
      ...pick.map((t) => [
        ...header.map((h) =>
          h === 'NAME' ? `Census Tract ${Number(t) / 100}; Los Angeles County; California` : '1000',
        ),
        '06',
        '037',
        t,
      ]),
    ];
  });
};

const laTracts = (overrides: Record<string, unknown> = {}) => ({
  variables: ['B19013_001E'],
  geography_level: 'tract',
  geography_fips: '*',
  parent_fips: '06',
  county_fips: '037',
  ...overrides,
});

type Paged = ReturnType<typeof structured> & {
  totalCount?: number;
  totalRows?: number;
  truncated?: boolean;
  nextOffset?: number;
};

const paged = (result: { structuredContent?: unknown }) => structured(result) as Paged;

describe('census_query_data returns at most limit rows, in GEOID order, paged by offset', () => {
  const all = tractCodes(1234).map((t) => `06037${t}`);

  it('caps an unbounded wildcard at 50 rows and discloses the total on both surfaces', async () => {
    serveTracts(1234);

    const result = await runToolContract(censusQueryData, laTracts());

    expect(result.isError).toBeFalsy();
    const out = paged(result);
    expect(out.rows.map((r) => r.geography_geoid)).toEqual(all.slice(0, 50));
    expect(out.totalCount).toBe(1234);
    expect(out.totalRows).toBe(50);
    expect(out.truncated).toBe(true);
    expect(out.notice).toContain('Rows 1–50 of 1,234');
    expect(out.notice).toContain('in GEOID order — not a ranking or a sample');
    expect(out.notice).toContain('offset: 50');

    const text = textOf(result);
    expect(text).toContain('Rows 1–50 of 1,234');
    expect(text).toContain('offset: 50');
    expect(text).toMatch(/totalCount:\*\* 1234/);
    expect(text).toMatch(/truncated:\*\* true/);
    // format() sees the rows it renders, not the enrichment, so the total rides in the trailer.
    expect(text).toContain('**50 geography rows**');
    // The request is the one wildcard it always was — paging slices it, it never re-queries.
    expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
  });

  it('walks every page in order without overlap or gap, ending on a short page', async () => {
    serveTracts(1234);

    const pages: Paged[] = [];
    for (const offset of [0, 500, 1000]) {
      pages.push(paged(await runToolContract(censusQueryData, laTracts({ limit: 500, offset }))));
    }

    expect(pages.map((p) => p.rows.length)).toEqual([500, 500, 234]);
    expect(pages.flatMap((p) => p.rows.map((r) => r.geography_geoid))).toEqual(all);
    expect(pages.map((p) => p.totalCount)).toEqual([1234, 1234, 1234]);
    expect(pages.map((p) => p.truncated)).toEqual([true, true, false]);
    expect(pages.map((p) => p.nextOffset)).toEqual([500, 1000, undefined]);
    expect(pages[1]?.notice).toContain('Rows 501–1,000 of 1,234');
    expect(pages[1]?.notice).toContain('offset: 1000');
    // The last page names no next offset: there is nothing after it.
    expect(pages[2]?.notice).toContain('Rows 1,001–1,234 of 1,234');
    expect(pages[2]?.notice).toMatch(/last page/i);
    expect(pages[2]?.notice).not.toContain('offset: 1500');
  });

  /** #95: a limit above the 500 cap is served at the cap and said so, ahead of the paging sentence. */
  it.each([501, '600'])(
    'serves limit %j at 500 rows, saying so on both surfaces',
    async (limit) => {
      serveTracts(1234);

      const result = await runToolContract(censusQueryData, laTracts({ limit }));

      expect(result.isError).toBeFalsy();
      const out = paged(result);
      expect(out.rows).toHaveLength(500);
      expect(out.totalCount).toBe(1234);
      expect(out.nextOffset).toBe(500);
      const sentence = `limit ${Number(limit)} is over the 500-row cap, so this page holds up to 500 rows. Rows 1–500 of 1,234`;
      expect(out.notice).toContain(sentence);
      expect(out.notice).not.toContain('raise limit');
      expect(textOf(result)).toContain(sentence);
    },
  );

  it('reads the served limit past the end, naming the last 500 rows rather than 600', async () => {
    serveTracts(1234);

    const out = paged(
      await runToolContract(censusQueryData, laTracts({ limit: 600, offset: 1234 })),
    );

    expect(out.rows).toEqual([]);
    expect(out.notice).toContain('offset: 734 returns the last 500.');
  });

  it('adds no clamp sentence at the cap itself', async () => {
    serveTracts(1234);

    const out = paged(await runToolContract(censusQueryData, laTracts({ limit: 500 })));

    expect(out.rows).toHaveLength(500);
    expect(out.notice).not.toContain('is over the');
    expect(out.notice).toContain('Rows 1–500 of 1,234');
  });

  it('serves limit 600 at 500 and says so when every row fits the page', async () => {
    serveTracts(3);

    const out = paged(await runToolContract(censusQueryData, laTracts({ limit: 600 })));

    expect(out.rows).toHaveLength(3);
    expect(out.notice).toBe(
      'limit 600 is over the 500-row cap, so this page holds up to 500 rows.',
    );
  });

  it('names the last rows a past-end offset reaches when fewer rows match than the limit', async () => {
    serveTracts(3);

    const out = paged(await runToolContract(censusQueryData, laTracts({ offset: 10 })));

    expect(out.rows).toEqual([]);
    expect(out.notice).toBe(
      'offset 10 is past the last of the 3 rows this query matched, so no rows are returned. Pass an offset below 3 — offset: 0 returns the last 3.',
    );
  });

  it('states the default page and the cap in the tool description', () => {
    expect(censusQueryData.description).toContain(
      'rows come back in GEOID order, up to limit per call (default 50, at most 500), with totalCount giving how many matched',
    );
  });

  it.each([1234, 5000])(
    'answers an offset of %s, at or past the end, with no rows rather than no_data',
    async (offset) => {
      serveTracts(1234);

      const result = await runToolContract(censusQueryData, laTracts({ offset }));

      expect(result.isError).toBeFalsy();
      const out = paged(result);
      expect(out.rows).toEqual([]);
      expect(out.totalCount).toBe(1234);
      expect(out.totalRows).toBe(0);
      expect(out.truncated).toBe(false);
      expect(out.nextOffset).toBeUndefined();
      expect(out.notice).toContain(`offset ${offset.toLocaleString('en-US')}`);
      expect(out.notice).toContain('1,234 rows');
      expect(out.notice).toMatch(/offset below 1,234/);
      const text = textOf(result);
      expect(text).toContain('**0 geography rows**');
      expect(text).toMatch(/totalCount:\*\* 1234/);
      expect(text).toContain(`offset ${offset.toLocaleString('en-US')}`);
    },
  );

  it('returns a single geography as before, with totalCount 1 and truncated false', async () => {
    serveTracts(1234);

    const result = await runToolContract(
      censusQueryData,
      laTracts({ geography_fips: tractCodes(1234)[7] }),
    );

    const out = paged(result);
    expect(out.rows).toHaveLength(1);
    expect(out.totalCount).toBe(1);
    expect(out.totalRows).toBe(1);
    expect(out.truncated).toBe(false);
    expect(out.notice).toBeUndefined();
    expect(textOf(result)).toContain('**1 geography row**');
  });

  it('returns a full final page exactly, naming no next offset', async () => {
    serveTracts(1234);

    const out = paged(await runToolContract(censusQueryData, laTracts({ offset: 1184 })));

    expect(out.rows.map((r) => r.geography_geoid)).toEqual(all.slice(1184));
    expect(out.notice).toContain('Rows 1,185–1,234 of 1,234');
    expect(out.notice).toMatch(/last page/i);
  });

  /**
   * Narrowing is advice only where a scope input is still open. One county's tracts are already
   * as narrow as this tool can express, so pointing at parent_fips or county_fips there sends the
   * caller nowhere.
   */
  it('suggests narrowing only through a scope input the query left open', async () => {
    serveTracts(1234);
    const pinned = paged(await runToolContract(censusQueryData, laTracts()));
    expect(pinned.notice).not.toContain('narrow the scope');

    const everyCounty = paged(
      await runToolContract(censusQueryData, laTracts({ county_fips: '*' })),
    );
    expect(everyCounty.notice).toContain('narrow the scope with county_fips');
    expect(everyCounty.notice).not.toContain('parent_fips');
  });

  it('suggests parent_fips for a nationwide wildcard', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, (url) => {
      const header = getList(url);
      return [
        [...header, 'state', 'county'],
        ...Array.from({ length: 60 }, (_, i) => [
          ...header.map((h) => (h === 'NAME' ? `County ${i}` : '1')),
          String(1 + Math.floor(i / 10)).padStart(2, '0'),
          String(1 + (i % 10) * 2).padStart(3, '0'),
        ]),
      ];
    });

    const out = paged(
      await runToolContract(censusQueryData, {
        variables: ['B19013_001E'],
        geography_level: 'county',
        geography_fips: '*',
      }),
    );

    expect(out.totalCount).toBe(60);
    expect(out.notice).toContain('narrow the scope with parent_fips');
  });

  it('suggests county_fips for a statewide tract wildcard, and no scope for states', async () => {
    serveTracts(1234);
    const statewide = paged(
      await runToolContract(censusQueryData, {
        variables: ['B19013_001E'],
        geography_level: 'tract',
        geography_fips: '*',
        parent_fips: '06',
      }),
    );
    expect(statewide.notice).toContain('narrow the scope with county_fips');
    expect(statewide.notice).not.toContain('parent_fips');

    // A state takes no parent, so 52 states past the default 50 have only offset and limit.
    serveData('acs/acs5', 2024, () => []);
    routes.unshift({
      match: (u) => u.pathname === at('acs/acs5', 2024) && u.searchParams.get('for') === 'state:*',
      respond: (url) => {
        const header = getList(url);
        return [
          [...header, 'state'],
          ...Array.from({ length: 52 }, (_, i) => [
            ...header.map((h) => (h === 'NAME' ? `State ${i}` : '1')),
            String(i + 1).padStart(2, '0'),
          ]),
        ];
      },
    });
    const states = paged(
      await runToolContract(censusQueryData, {
        variables: ['B19013_001E'],
        geography_level: 'state',
        geography_fips: '*',
      }),
    );
    expect(states.totalCount).toBe(52);
    expect(states.notice).toContain('offset: 50');
    expect(states.notice).not.toContain('narrow the scope');
  });

  /** Three counties, each split into three NAICS categories by a `"*"` predicate. */
  const cbpVariables = {
    ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
    NAICS2017: {
      label: '2017 NAICS code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'NAICS2017_F,NAICS2017_LABEL,NAICS2017_F',
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  };

  it('bounds comparison examples and reports uneven county counts on both tools (#185)', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      return [
        [...header, 'NAICS2017', 'state', 'county'],
        ...Array.from({ length: 1701 }, (_, i) => [
          ...header.map((h) =>
            h === 'NAME' ? 'County' : h === 'NAICS2017_LABEL' ? `Industry ${i}` : '5',
          ),
          String(i + 1000),
          '53',
          i === 1700 ? '007' : '033',
        ]),
      ];
    });
    const base = {
      variables: ['ESTAB'],
      geography_level: 'county',
      dataset: 'cbp',
      predicates: { NAICS2017: '*' },
    };
    const comparison = await runToolContract(censusCompareGeographies, { ...base, within: '53' });
    const error = errorOf(comparison);
    expect(error.data).toMatchObject({
      reason: 'ambiguous_rows',
      rowsPerGeography: 1700,
      recordValueCounts: { NAICS2017: 1701 },
      recordValues: {
        NAICS2017: Array.from({ length: 10 }, (_, i) => ({
          code: String(1000 + i),
          label: `Industry ${i}`,
        })),
      },
    });
    const text = textOf(comparison);
    expect(text).toContain('up to 1,700 rows');
    expect(text).toContain('1,691 more');
    expect(text).toContain('census_list_predicate_values');
    expect(text).toContain('census_query_data');
    expect(text).not.toContain('Industry 10)');
    const query = await runToolContract(censusQueryData, {
      ...base,
      parent_fips: '53',
      geography_fips: '*',
    });
    expect(paged(query).notice).toContain('up to 1,700 rows');
    expect(textOf(query)).toContain('up to 1,700 rows');
  });

  it('sorts within each geography before paging, breaking ties by code and keeping flags last (#189)', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    let request = 0;
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      const cells = [
        ['033', '11', '0', 'D'],
        ['033', '51', '9', null],
        ['033', '54', '12', null],
        ['033', '541', '12', null],
        ['033', '62', null, null],
        ['007', '11', '99', null],
        ['007', '51', '0', null],
      ];
      if (++request % 2 === 0) cells.reverse();
      return [
        [...header, 'NAICS2017', 'state', 'county'],
        ...cells.map(([county, code, estimate, flag]) => [
          ...header.map((h) => {
            if (h === 'NAME') return `County ${county}`;
            if (h === 'ESTAB') return estimate;
            if (h === 'ESTAB_F') return flag;
            return code;
          }),
          code,
          '53',
          county,
        ]),
      ];
    });
    const base = {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '*',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { NAICS2017: '*' },
      sort_by: 'estab.',
    };
    const read = async (options: Record<string, unknown>) => {
      const result = await runToolContract(censusQueryData, { ...base, ...options });
      expect(result.isError).toBeFalsy();
      for (const surface of [structured(result).notice, textOf(result)]) {
        expect(surface).toContain('ESTAB descending');
      }
      return structured(result).rows.map((row) => row.record?.NAICS2017?.code);
    };
    expect(await read({ limit: 3 })).toEqual(['11', '51', '54']);
    expect(await read({ limit: 3, offset: 3 })).toEqual(['541', '51', '11']);
    expect(await read({ limit: 3, offset: 6 })).toEqual(['62']);
    expect(await read({ offset: 7 })).toEqual([]);
    const ascending = await runToolContract(censusQueryData, {
      ...base,
      sort_dir: 'asc',
      limit: 501,
    });
    expect(structured(ascending).rows.map((row) => row.record?.NAICS2017?.code)).toEqual([
      '51',
      '11',
      '51',
      '54',
      '541',
      '11',
      '62',
    ]);
    expect(textOf(ascending)).toContain('ESTAB ascending');
    expect(textOf(ascending)).toContain('Withheld');
  });

  it.each(['EMP', 'ESTAB,EMP', 'group(B01001)'])(
    'rejects sort_by %s before any request',
    async (sort_by) => {
      const result = await runToolContract(censusQueryData, {
        variables: ['ESTAB'],
        dataset: 'cbp',
        geography_level: 'state',
        geography_fips: '53',
        sort_by,
      });
      expect(errorOf(result).data.reason).toBe('sort_by_not_requested');
      expect(textOf(result)).toContain('sort_by');
      expect(dataCalls('cbp', 2023)).toHaveLength(0);
    },
  );

  it('fits the sort flag first and refuses to order unchecked zeroes (#189)', async () => {
    serveMetadata('cbp', 2023, {
      ...cbpVariables,
      EMP: { label: 'Employment', predicateType: 'int', attributes: 'EMP_F' },
    });
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      return [
        [...header, 'NAICS2017', 'state', 'county'],
        ...['11', '62'].map((code) => [
          ...header.map((h) => {
            if (h === 'NAME') return 'King County';
            if (h === 'EMP_F') return code === '11' ? 'D' : null;
            if (h === 'NAICS2017_LABEL') return code;
            return code === '11' ? '0' : '4';
          }),
          code,
          '53',
          '033',
        ]),
      ];
    });
    const base = {
      dataset: 'cbp',
      predicates: { NAICS2017: '*' },
      geography_level: 'county',
      geography_fips: '53033',
      sort_by: 'EMP',
      sort_dir: 'asc' as const,
    };
    const variables = ['ESTAB', ...Array.from({ length: 45 }, (_, i) => `V${i}`), 'EMP'];
    const checked = await runToolContract(censusQueryData, { ...base, variables });
    expect(getList(dataCalls('cbp', 2023)[0])).toContain('EMP_F');
    expect(structured(checked).rows[0]?.record?.NAICS2017?.code).toBe('62');
    const full = await runToolContract(censusQueryData, {
      ...base,
      variables: [...variables, 'V45'],
    });
    expect(getList(dataCalls('cbp', 2023)[1])).not.toContain('EMP_F');
    expect(structured(full).rows[0]?.record?.NAICS2017?.code).toBe('11');
    expect(textOf(full)).toContain('prevented checking the flag for EMP');
  });

  it('keeps code order when the sort column has no numbers and skips singleton sorts', async () => {
    serveCbpBreakdown();
    const result = await runToolContract(censusQueryData, {
      dataset: 'cbp',
      variables: ['NAICS2017'],
      geography_level: 'county',
      geography_fips: '*',
      parent_fips: '53',
      sort_by: 'NAICS2017',
    });
    expect(structured(result).notice).toContain('no numeric estimates');
    expect(textOf(result)).toContain('no numeric estimates');
    serveTracts(3);
    const single = await runToolContract(
      censusQueryData,
      laTracts({ sort_by: laTracts({}).variables[0] }),
    );
    expect(structured(single).notice).toContain('no categories to order');
    expect(textOf(single)).toContain('census_compare_geographies');
  });

  const serveCbpBreakdown = () => {
    serveMetadata('cbp', 2023, cbpVariables);
    const categories = [
      ['00', 'Total for all sectors'],
      ['11', 'Agriculture, forestry, fishing and hunting'],
      ['1151', 'Support activities for crop production'],
    ];
    // Upstream order within each county is category order; the counties themselves arrive shuffled.
    const counties = ['063', '007', '033'];
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      return [
        [...header, 'NAICS2017', 'state', 'county'],
        ...counties.flatMap((county) =>
          categories.map(([code, label]) => [
            ...header.map((h) =>
              h === 'NAME'
                ? `County ${county}, Washington`
                : h === 'NAICS2017_LABEL'
                  ? label
                  : h === 'ESTAB'
                    ? String(Number(county) * 10)
                    : null,
            ),
            code,
            '53',
            county,
          ]),
        ),
      ];
    });
  };

  /**
   * The Census documents no row order, and the category order within one geography has changed
   * between identical live requests (`cbp` 2023 King County `NAICS2017=*` put `11521` before
   * `1151` in one response and after it in the next). Each page is its own request, so paging on
   * the upstream order within a geography can repeat one category and skip another.
   */
  it('pages a "*" breakdown without overlap or gap when upstream category order varies', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    const categories = ['00', '11', '1151', '11511', '1152', '11521'];
    let call = 0;
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      call += 1;
      const order = call % 2 === 0 ? [...categories].reverse() : categories;
      return [
        [...header, 'NAICS2017', 'state', 'county'],
        ...order.map((code) => [
          ...header.map((h) =>
            h === 'NAME' ? 'County 033, Washington' : h === 'ESTAB' ? '5' : null,
          ),
          code,
          '53',
          '033',
        ]),
      ];
    });
    const input = {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { NAICS2017: '*' },
      limit: 3,
    };

    const codes = [];
    for (const offset of [0, 3]) {
      const page = paged(await runToolContract(censusQueryData, { ...input, offset }));
      codes.push(...page.rows.map((r) => r.record?.NAICS2017?.code));
    }

    expect(codes).toEqual(categories);
  });

  it('counts each category row a "*" predicate returns against limit', async () => {
    serveCbpBreakdown();
    const input = {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '*',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { NAICS2017: '*' },
      limit: 4,
    };

    const pages = [
      paged(await runToolContract(censusQueryData, { ...input, offset: 0 })),
      paged(await runToolContract(censusQueryData, { ...input, offset: 4 })),
      paged(await runToolContract(censusQueryData, { ...input, offset: 8 })),
    ];

    expect(pages.map((p) => p.rows.length)).toEqual([4, 4, 1]);
    expect(pages.every((p) => p.totalCount === 9)).toBe(true);
    // GEOID order across counties, category code order within each one.
    expect(
      pages.flatMap((p) => p.rows.map((r) => `${r.geography_geoid}/${r.record?.NAICS2017?.code}`)),
    ).toEqual([
      '53007/00',
      '53007/11',
      '53007/1151',
      '53033/00',
      '53033/11',
      '53033/1151',
      '53063/00',
      '53063/11',
      '53063/1151',
    ]);
    // A ranking cannot hold a per-category breakdown, so the notice does not send the caller there.
    expect(pages[0]?.notice).toContain('offset: 4');
    expect(pages[0]?.notice).not.toContain('census_compare_geographies');
  });

  it('pages listed categories and identifies published values on both surfaces', async () => {
    serveMetadata('cbp', 2023, cbpVariables);
    const published = [
      ['518210', 'Data processing, hosting, and related services', '277'],
      ['5112', 'Software publishers', '577'],
    ] as const;
    serveData('cbp', 2023, (url) => {
      const codes = url.searchParams.getAll('NAICS2017');
      const rows = published.filter(([code]) => codes.includes(code));
      return rows.length > 0
        ? [
            ['NAME', 'ESTAB', 'NAICS2017_LABEL', 'NAICS2017', 'state', 'county'],
            ...rows.map(([code, label, estimate]) => [
              'King County',
              estimate,
              label,
              code,
              '53',
              '033',
            ]),
          ]
        : new Response(null, { status: 204 });
    });
    const input = {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { naics2017: [' 5112 ', '518210', '999999'] },
      limit: 1,
    };
    const first = await runToolContract(censusQueryData, input);
    const second = await runToolContract(censusQueryData, { ...input, offset: 1 });
    const past = await runToolContract(censusQueryData, { ...input, offset: 2 });
    expect(paged(first)).toMatchObject({ totalCount: 2, nextOffset: 1, truncated: true });
    expect(paged(first).notice).not.toContain('census_compare_geographies');
    expect(textOf(first)).not.toContain('census_compare_geographies');
    expect(paged(second)).toMatchObject({ totalCount: 2, totalRows: 1, truncated: false });
    expect(paged(past)).toMatchObject({ totalCount: 2, rows: [], truncated: false });
    expect(paged(past).notice).toContain('offset 2 is past');
    expect(textOf(past)).toContain('offset 2 is past');
    // 999999 matched no row of the whole result, so every page names it, the one past the end too.
    for (const result of [first, second, past]) {
      expect(paged(result).notice).toContain(
        'No row came back for 1 of the 3 listed predicate values: NAICS2017 "999999".',
      );
      expect(paged(result).notice).toContain('so check NAICS2017 "999999"');
      expect(readNotice(result)).toBe(paged(result).notice);
    }
    for (const [result, code, label, estimate] of [
      [first, '5112', 'Software publishers', 577],
      [second, '518210', 'Data processing, hosting, and related services', 277],
    ] as const) {
      expect(paged(result).rows[0]).toMatchObject({
        geography_geoid: '53033',
        variables: { ESTAB: { estimate } },
        record: { NAICS2017: { code, label } },
      });
      expect(paged(result).notice).toContain('published combinations');
      expect(textOf(result)).toContain(code);
      expect(textOf(result)).toContain(label);
      expect(textOf(result)).toContain('published combinations');
    }
    expect(dataCalls('cbp', 2023).map((url) => url.searchParams.getAll('NAICS2017'))).toEqual(
      Array.from({ length: 3 }, () => ['5112', '518210', '999999']),
    );
    for (const [value, hint] of [
      [['999998', '999999'], 'check the NAICS2017 values'],
      ['5112,518210', '{"NAICS2017":["5112","518210"]}'],
    ] as const) {
      const empty = await runToolContract(censusQueryData, {
        ...input,
        predicates: { NAICS2017: value },
      });
      expect(errorOf(empty).data).toMatchObject({
        reason: 'no_data',
        recovery: { hint: expect.stringContaining(hint) },
      });
      expect(readParagraphs(textOf(empty)).join('\n')).toContain(hint);
    }
    const unknown = await runToolContract(censusQueryData, {
      ...input,
      predicates: { unknown: ['5112'] },
    });
    expect(errorOf(unknown).data.reason).toBe('predicate_not_supported');
    expect(dataCalls('cbp', 2023)).toHaveLength(5);
  });

  /**
   * King County in cbp 2023 as the Census API answers predicate lists: one row per published
   * combination of the values sent, each predicate echoed as sent, and 204 when none is published.
   * Live, `NAICS2017=5112&NAICS2017=48` with `EMPSZES=001` and `LFO=001` returns 5112 alone: 48 is
   * published only inside 48-49.
   */
  const serveCbpCombinations = () => {
    serveMetadata('cbp', 2023, {
      ...cbpVariables,
      LFO: {
        label: 'Legal form of organization code',
        required: 'default displayed',
        predicateType: 'string',
        attributes: 'LFO_LABEL',
      },
      EMPSZES: {
        label: 'Employment size of establishments code',
        required: 'default displayed',
        predicateType: 'string',
        attributes: 'EMPSZES_LABEL',
      },
    });
    const published = [
      { NAICS2017: '5112', EMPSZES: '001', LFO: '001', ESTAB: '577' },
      { NAICS2017: '518210', EMPSZES: '001', LFO: '001', ESTAB: '277' },
      { NAICS2017: '5112', EMPSZES: '001', LFO: '002', ESTAB: '41' },
    ];
    serveData('cbp', 2023, (url) => {
      const dimensions = ['NAICS2017', 'EMPSZES', 'LFO'].filter((d) => url.searchParams.has(d));
      const rows = published.filter((combo) =>
        dimensions.every((d) =>
          url.searchParams.getAll(d).some((v) => v === '*' || v === combo[d as keyof typeof combo]),
        ),
      );
      if (rows.length === 0) return new Response(null, { status: 204 });
      const header = getList(url);
      return [
        [...header, ...dimensions, 'state', 'county'],
        ...rows.map((combo) => [
          ...header.map((h) =>
            h === 'NAME' ? 'King County, Washington' : h === 'ESTAB' ? combo.ESTAB : null,
          ),
          ...dimensions.map((d) => combo[d as keyof typeof combo]),
          '53',
          '033',
        ]),
      ];
    });
  };
  const kingCbp = (predicates: Record<string, string | string[]>) => ({
    variables: ['ESTAB'],
    geography_level: 'county',
    geography_fips: '033',
    parent_fips: '53',
    dataset: 'cbp',
    year: 2023,
    predicates,
  });

  it('adds no unmatched-value sentence when every listed value matched, or for scalar and "*" predicates (characterization, #114)', async () => {
    serveCbpCombinations();
    const listed = await runToolContract(
      censusQueryData,
      kingCbp({ NAICS2017: ['5112', '518210'], EMPSZES: '001', LFO: '001' }),
    );
    expect(paged(listed).rows.map((row) => row.record?.NAICS2017?.code)).toEqual([
      '5112',
      '518210',
    ]);
    expect(paged(listed).notice).toBe(
      'The query returns the published combinations for the listed predicates. The record field names the codes returned for NAICS2017: "5112" (5112) and "518210" (518210).',
    );
    expect(readNotice(listed)).toBe(paged(listed).notice);
    for (const predicates of [
      { NAICS2017: '5112', EMPSZES: '001', LFO: '001' },
      { NAICS2017: '*', EMPSZES: '001', LFO: '001' },
    ]) {
      const result = await runToolContract(censusQueryData, kingCbp(predicates));
      expect(result.isError).not.toBe(true);
      expect(paged(result).notice ?? '').not.toContain('No row came back');
      expect(paged(result).notice ?? '').not.toContain('does not exist in cbp');
    }
  });

  it('names a listed NAICS value no row came back for, with its sector range, on both surfaces (#114)', async () => {
    serveCbpCombinations();
    const result = await runToolContract(
      censusQueryData,
      kingCbp({ NAICS2017: ['5112', '48'], EMPSZES: '001', LFO: '001' }),
    );
    expect(paged(result)).toMatchObject({ totalCount: 1, truncated: false });
    expect(paged(result).rows[0]?.record?.NAICS2017?.code).toBe('5112');
    expect(paged(result).notice).toBe(
      'No row came back for 1 of the 2 listed predicate values: NAICS2017 "48". cbp (2023) publishes sector 48-49 only as the range "48-49", never as "48" alone, so NAICS2017 "48" returns no row — send "48-49" for the whole sector, or a longer code starting with 48 for part of it.',
    );
    expect(readNotice(result)).toBe(paged(result).notice);
  });

  it('judges each listed dimension on its own, naming 48 under NAICS2017 and 999 under LFO (#114)', async () => {
    serveCbpCombinations();
    const result = await runToolContract(
      censusQueryData,
      kingCbp({ NAICS2017: ['5112', '48'], EMPSZES: '001', LFO: ['001', '999'] }),
    );
    expect(paged(result).rows.map((row) => row.record?.LFO?.code)).toEqual(['001']);
    const notice = paged(result).notice ?? '';
    expect(notice).toContain(
      'No row came back for 2 of the 4 listed predicate values: NAICS2017 "48" and LFO "999".',
    );
    expect(notice).toContain('send "48-49" for the whole sector');
    expect(notice).toContain(
      'A predicate value that does not exist in cbp (2023) also returns nothing rather than an error, so check LFO "999" — census_list_predicate_values enumerates the codes each dimension accepts.',
    );
    expect(notice).toContain('or in combination with the other predicates this query sent');
    expect(notice).not.toContain('NAICS2017 "5112"');
    expect(readNotice(result)).toBe(notice);
  });

  it('rejects invalid list elements and keeps rankings scalar-only', async () => {
    const query = await runToolContract(censusQueryData, { predicates: { NAICS2017: ['*'] } });
    const rank = await runToolContract<(typeof allToolDefinitions)[number]>(
      censusCompareGeographies,
      {
        variables: ['ESTAB'],
        geography_level: 'county',
        predicates: { NAICS2017: ['5112', '518210'] },
      },
    );
    for (const result of [query, rank]) {
      expect(errorOf(result).data.reason).toBe('invalid_arguments');
      expect(textOf(result)).toContain('predicates.NAICS2017');
    }
    expect(calls).toEqual([]);
  });

  /** `pep/charv` with its MONTH record dimension and one unset filter dimension. */
  const charvVariables = {
    POP: { label: 'Population', predicateType: 'int' },
    MONTH: { label: 'Vintage Month', predicateType: 'int', attributes: 'MONTH_DESC' },
    YEAR: { label: 'Year', required: 'default displayed', predicateType: 'int' },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  };

  /**
   * Every county answers with an April and a July row, in that order. `year` defaults to the vintage
   * a call that omits it reads (#146).
   */
  const serveCharvCounties = (n: number, year = 2025) => {
    serveMetadata('pep/charv', year, charvVariables);
    const counties = Array.from({ length: n }, (_, i) => String(1 + i * 2).padStart(3, '0'));
    serveData('pep/charv', year, (url) => {
      const header = getList(url);
      const month = url.searchParams.get('MONTH');
      const records = [
        ['4', 'April'],
        ['7', 'July'],
      ].filter(([code]) => !month || code === month);
      return [
        [...header, ...(month ? ['MONTH'] : []), 'state', 'county'],
        ...shuffled(counties).flatMap((county) =>
          records.map(([code, label]) => [
            ...header.map((h) =>
              h === 'NAME'
                ? `County ${county}, Washington`
                : h === 'MONTH'
                  ? code
                  : h === 'MONTH_DESC'
                    ? label
                    : String(1000 + Number(county)),
            ),
            ...(month ? [month] : []),
            '53',
            county,
          ]),
        ),
      ];
    });
  };

  const charvCounties = (overrides: Record<string, unknown> = {}) => ({
    variables: ['POP'],
    geography_level: 'county',
    geography_fips: '*',
    parent_fips: '53',
    dataset: 'pep/charv',
    ...overrides,
  });

  it('keeps the unset-dimension and record-row notices together (characterization)', async () => {
    serveCharvCounties(3);

    const result = await runToolContract(censusQueryData, charvCounties());

    const notice = structured(result).notice ?? '';
    expect(notice).toContain('YEAR (Year)');
    expect(notice).toContain('MONTH separates them');
    expect(notice).toContain('"4" (April) and "7" (July)');
    expect(textOf(result)).toContain('MONTH separates them');
  });

  /** #146: the 2025 vintage applies the same YEAR 2020 default as 2023. */
  it.each([2023, 2025])(
    'renders the applied estimate year and specific recovery on query and rank surfaces (%i)',
    async (year) => {
      serveCharvCounties(3, year);
      const query = await runToolContract(
        censusQueryData,
        charvCounties({ year, predicates: { MONTH: '7' } }),
      );
      const rankInput = {
        variables: ['POP'],
        geography_level: 'county',
        within: '53',
        dataset: 'pep/charv',
        year,
      };
      const rank = await runToolContract(censusCompareGeographies, {
        ...rankInput,
        predicates: { MONTH: '7' },
      });
      for (const result of [query, rank]) {
        expect(structured(result).rows.map((r) => r.applied_filters)).toEqual([
          { YEAR: '2020' },
          { YEAR: '2020' },
          { YEAR: '2020' },
        ]);
        expect(structured(result).notice).toContain(`{"YEAR": "${year}"}`);
        expect(textOf(result)).toContain(`{"YEAR": "${year}"}`);
      }
      const unpinned = await runToolContract(censusCompareGeographies, rankInput);
      expect(errorOf(unpinned).data.reason).toBe('ambiguous_rows');
    },
  );

  it('counts both pep/charv records per county against limit and keeps every notice', async () => {
    serveCharvCounties(30);

    const result = await runToolContract(censusQueryData, charvCounties());

    const out = paged(result);
    expect(out.rows).toHaveLength(50);
    expect(out.totalCount).toBe(60);
    expect(out.truncated).toBe(true);
    // April before July within each county, by MONTH code.
    expect(
      out.rows.slice(0, 4).map((r) => `${r.geography_geoid}/${r.record?.MONTH?.code}`),
    ).toEqual(['53001/4', '53001/7', '53003/4', '53003/7']);
    const notice = out.notice ?? '';
    expect(notice).toContain('YEAR (Year)');
    expect(notice).toContain('MONTH separates them');
    expect(notice).toContain('Rows 1–50 of 60');
    expect(notice).toContain('offset: 50');
    expect(notice).not.toContain('use census_compare_geographies');
    const text = textOf(result);
    expect(text).not.toContain('use census_compare_geographies');
    expect(text).toContain('YEAR (Year)');
    expect(text).toContain('Rows 1–50 of 60');
  });

  it('fits both pep/charv records per county under the cap', async () => {
    serveCharvCounties(20);

    const out = paged(await runToolContract(censusQueryData, charvCounties()));

    expect(out.rows).toHaveLength(40);
    expect(out.totalCount).toBe(40);
    expect(out.truncated).toBe(false);
    expect(out.notice).not.toContain('Rows ');
  });

  /**
   * A record column the caller also names as a variable used to go out twice in `get=`, and the
   * column plan counted it twice, so a query that fit was refused one code early.
   */
  it('sends a record column the caller also requests once, and counts it once', async () => {
    serveCharvCounties(1);
    const codes = Array.from({ length: 46 }, (_, i) => `POP${i}`);

    const result = await runToolContract(
      censusQueryData,
      charvCounties({
        variables: ['POP', ...codes, 'MONTH_DESC'],
        geography_fips: '001',
        predicates: { MONTH: '7' },
      }),
    );

    expect(result.isError).toBeFalsy();
    const sent = getList(dataCalls('pep/charv', 2025)[0]);
    expect(sent.filter((c) => c === 'MONTH_DESC')).toHaveLength(1);
    expect(sent).toHaveLength(50);
    expect(new Set(sent).size).toBe(sent.length);
    const row = structured(result).rows[0];
    expect(row?.variables.MONTH_DESC?.value).toBe('July');
    expect(row?.record).toEqual({ MONTH: { code: '7', label: 'July' } });
  });
});

/**
 * #146: pep/charv publishes a 2025 vintage beside 2023, and none for 2024. A call that omits year
 * reads 2025, whose figures revise 2023's back to April 2020. Its dictionary files every column
 * under group "N/A", and with YEAR unset it answers YEAR 2020 on the April base and July estimate
 * rows alike, as 2023 does.
 */
describe('pep/charv 2025 beside 2023 (#146)', () => {
  const sharedGroup = 'PEP_SYASEX,PEP_AGESEX,PEP_ALLDATA';
  /** Each vintage's variables.json, trimmed to the columns these queries read. */
  const charvDictionary = (year: number) => {
    const group = (table: string) => (year === 2025 ? 'N/A' : table);
    return {
      POP: { label: 'Population Estimate', predicateType: 'int', group: group(sharedGroup) },
      MEDAGE: { label: 'Median Age', predicateType: 'float', group: group('PEP_AGESEX') },
      MONTH: {
        label: 'Vintage Month',
        predicateType: 'string',
        group: group(sharedGroup),
        attributes: 'MONTH_DESC',
      },
      YEAR: {
        label: 'Vintage Year',
        required: 'default displayed',
        predicateType: 'string',
        group: group(sharedGroup),
      },
      GEOCOMP: {
        label: 'GEO_ID Component',
        required: 'default displayed',
        predicateType: 'string',
        group: 'N/A',
      },
      STATE: { label: 'State', group: 'N/A' },
      COUNTY: { label: 'County', group: 'N/A' },
    };
  };

  /** Sumter County, Florida's YEAR 2020 rows, a different population in each vintage. */
  const POP = { 2023: { 4: '129752', 7: '130125' }, 2025: { 4: '129760', 7: '130140' } } as const;
  const serveSumter = (year: 2023 | 2025) => {
    serveMetadata('pep/charv', year, charvDictionary(year));
    serveData('pep/charv', year, (url) => {
      const header = getList(url);
      const month = url.searchParams.get('MONTH');
      const records = [
        ['4', 'April'],
        ['7', 'July'],
      ].filter(([code]) => !month || code === month) as Array<['4' | '7', string]>;
      return [
        [...header, ...(month ? ['MONTH'] : []), 'state', 'county'],
        ...records.map(([code, label]) => [
          ...header.map((h) =>
            h === 'NAME'
              ? 'Sumter County, Florida'
              : h === 'MONTH'
                ? code
                : h === 'MONTH_DESC'
                  ? label
                  : h === 'MEDAGE'
                    ? '68.1'
                    : POP[year][code],
          ),
          ...(month ? [month] : []),
          '12',
          '119',
        ]),
      ];
    });
  };
  const sumter = (overrides: Record<string, unknown> = {}) => ({
    dataset: 'pep/charv',
    variables: ['POP'],
    geography_level: 'county',
    geography_fips: '119',
    parent_fips: '12',
    ...overrides,
  });

  it('reads 2025 when year is omitted and 2023 when it is passed, and refuses 2024 unsent', async () => {
    serveSumter(2023);
    serveSumter(2025);
    const july = { predicates: { MONTH: '7' } };

    const omitted = await runToolContract(censusQueryData, sumter(july));
    const pinned = await runToolContract(censusQueryData, sumter({ ...july, year: 2023 }));
    const callsBefore = calls.length;
    const refused = await runToolContract(censusQueryData, sumter({ ...july, year: 2024 }));

    expect(structured(omitted)).toMatchObject({ year: 2025 });
    expect(structured(omitted).rows[0]?.variables.POP?.estimate).toBe(130140);
    expect(textOf(omitted)).toContain('130,140');
    expect(structured(pinned)).toMatchObject({ year: 2023 });
    expect(structured(pinned).rows[0]?.variables.POP?.estimate).toBe(130125);
    expect(dataCalls('pep/charv', 2025)).toHaveLength(1);
    expect(dataCalls('pep/charv', 2023)).toHaveLength(1);
    expect(errorOf(refused).data).toMatchObject({
      reason: 'year_not_available',
      availableYears: [2023, 2025],
    });
    expect(calls.length).toBe(callsBefore);
  });

  it.each([2023, 2025] as const)(
    'applies YEAR 2020 to the April and July rows of the %i vintage, on both surfaces',
    async (year) => {
      serveSumter(year);

      const result = await runToolContract(censusQueryData, sumter({ year }));

      const rows = structured(result).rows;
      expect(rows.map((r) => [r.record?.MONTH?.code, r.applied_filters])).toEqual([
        ['4', { YEAR: '2020' }],
        ['7', { YEAR: '2020' }],
      ]);
      expect(structured(result).notice).toContain('YEAR (Vintage Year) — the API applied "2020"');
      expect(structured(result).notice).toContain(`{"YEAR": "${year}"}`);
      const text = textOf(result);
      expect(text.match(/\*\*Applied filter defaults:\*\* YEAR = 2020/g)).toHaveLength(2);
      expect(text).toContain(`{"YEAR": "${year}"}`);
    },
  );

  /** #141's line for this vintage: no table holds POP or MEDAGE, and both stay measures. */
  it('keeps POP and MEDAGE as estimates on 2025, on both surfaces', async () => {
    serveSumter(2025);

    const result = await runToolContract(
      censusQueryData,
      sumter({ variables: ['POP', 'MEDAGE'], predicates: { MONTH: '7' } }),
    );

    expect(structured(result).rows[0]?.variables).toEqual({
      POP: { estimate: 130140, suppressed: false },
      MEDAGE: { estimate: 68.1, suppressed: false },
    });
    expect(textOf(result)).toContain('- **MEDAGE:** 68.1');
  });
});

describe('nonemp 2002 industry records (#135)', () => {
  const scope = { dataset: 'nonemp', year: 2002, geography_level: 'state' };
  const query = { ...scope, geography_fips: '06', variables: ['NESTAB'] };
  const industries = [
    { NAICS2002: '00', NAICS_TTL: 'Total', NESTAB: '2252375' },
    {
      NAICS2002: '11',
      NAICS_TTL: 'Forestry, Fishing, Hunting, and Agriculture Support',
      NESTAB: '12502',
    },
    { NAICS2002: '113', NAICS_TTL: 'Forestry and Logging', NESTAB: '1756' },
  ];

  beforeEach(() => {
    serveMetadata('nonemp', 2002, {
      NAICS2002: { label: 'NAICS Industry Code', predicateType: 'string' },
      NAICS_TTL: { label: 'Title of NAICS code' },
      NESTAB: { label: 'Number of establishments', predicateType: 'int' },
      GEO_ID: { label: 'Geography' },
    });
    serveData('nonemp', 2002, (url) => {
      const codes = url.searchParams.getAll('NAICS2002');
      const matches = industries.filter(
        (row) => !codes.length || codes.includes('*') || codes.includes(row.NAICS2002),
      );
      if (!matches.length || url.searchParams.get('for') === 'us:1') {
        return new Response(null, { status: 204 });
      }
      const header = [...getList(url), ...(codes.length ? ['NAICS2002'] : []), 'state'];
      return [
        header,
        ...matches.map((row) => {
          const cells: Record<string, string> = {
            ...row,
            state: '06',
            NAME: 'California',
            GEO_ID: '0400000US06',
          };
          return header.map((code) => cells[code]);
        }),
      ];
    });
  });

  it.each([
    ['00', 2252375],
    ['11', 12502],
  ] as const)('keeps the scalar %s estimate in both tools', async (code, estimate) => {
    const predicates = { NAICS2002: code };
    const results = [
      await runToolContract(censusQueryData, { ...query, predicates }),
      await runToolContract(censusCompareGeographies, {
        ...scope,
        variables: ['NESTAB'],
        predicates,
      }),
    ];
    for (const result of results) {
      expect(structured(result).rows).toMatchObject([
        { geography_geoid: '06', variables: { NESTAB: { estimate } } },
      ]);
      expect(textOf(result)).toContain(estimate.toLocaleString('en-US'));
    }
  });

  it('reports a missing table without suggesting the vintage publishes it', async () => {
    const result = await runToolContract(censusQueryData, {
      ...scope,
      geography_fips: '06',
      group: 'P1',
    });
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Table P1 not found in nonemp (2002).',
      data: { reason: 'variable_not_found', group: 'P1' },
    });
    expect(textOf(result)).toContain('Table P1 not found in nonemp (2002).');
    expect(textOf(result)).toContain('census_search_variables with words');
    expect(dataCalls('nonemp', 2002)).toHaveLength(0);
  });

  it('preserves the requested code cell and geography ID', async () => {
    const result = await runToolContract(censusQueryData, {
      ...query,
      variables: ['NAICS2002', 'GEO_ID', 'NAICS_TTL'],
      limit: 1,
    });
    expect(paged(result)).toMatchObject({
      totalCount: 3,
      nextOffset: 1,
      rows: [
        {
          geography_geoid: '06',
          variables: {
            // A code column keeps the code as written (#141), as record.NAICS2002 does.
            NAICS2002: { estimate: null, value: '00' },
            GEO_ID: { value: '0400000US06' },
            NAICS_TTL: { value: 'Total' },
          },
        },
      ],
    });
  });

  it.each([
    { selection: 'omitted', extra: {}, count: 3 },
    { selection: 'explicit', extra: { variables: ['NAICS2002', 'NAICS_TTL'] }, count: 3 },
    { selection: 'wildcard', extra: { predicates: { NAICS2002: '*' } }, count: 3 },
    { selection: 'list', extra: { predicates: { NAICS2002: ['00', '11'] } }, count: 2 },
  ])('labels $selection industries on both surfaces', async ({ extra, count }) => {
    const result = await runToolContract(censusQueryData, { ...query, ...extra });
    const page = paged(result);
    expect(page.totalCount).toBe(count);
    expect(page.rows[0]?.record).toEqual({ NAICS2002: { code: '00', label: 'Total' } });
    expect(page.rows[1]?.record?.NAICS2002?.code).toBe('11');
    expect(textOf(result)).toContain('California — NAICS2002 00 (Total)');
    expect(textOf(result)).toContain('California — NAICS2002 11 (Forestry, Fishing');
    expect(page.notice).not.toContain('GEO_ID');
    const columns = getList(dataCalls('nonemp', 2002)[0]);
    expect(columns.filter((code) => code === 'NAICS_TTL')).toHaveLength(1);
    if (!('predicates' in extra)) {
      expect(page.notice).toContain('NAICS2002 separates them');
      expect(textOf(result)).toContain('add it to predicates');
      expect(columns.filter((code) => code === 'NAICS2002')).toHaveLength(1);
    }
  });

  it('identifies the last industry and keeps a past-end page empty', async () => {
    const last = await runToolContract(censusQueryData, { ...query, offset: 2, limit: 1 });
    expect(paged(last).rows[0]?.record?.NAICS2002).toEqual({
      code: '113',
      label: 'Forestry and Logging',
    });
    expect(textOf(last)).toContain('NAICS2002 113 (Forestry and Logging)');
    const beyond = await runToolContract(censusQueryData, { ...query, offset: 3 });
    expect(paged(beyond)).toMatchObject({ rows: [], totalCount: 3, truncated: false });
    expect(textOf(beyond)).toContain('offset');
  });

  it('directs an ambiguous ranking to a single industry', async () => {
    const result = await runToolContract(censusCompareGeographies, {
      ...scope,
      variables: ['NESTAB'],
    });
    expect(errorOf(result).data).toMatchObject({
      reason: 'ambiguous_rows',
      recovery: { hint: expect.stringContaining('{"NAICS2002":') },
    });
    expect(textOf(result)).toContain('NAICS2002');
    expect(textOf(result)).not.toContain('GEO_ID');
  });

  it('enumerates the labelled records at state scope and pages the cached list', async () => {
    const args = { ...scope, predicate: 'NAICS2002', limit: 1 };
    const first = await runToolContract(censusListPredicateValues, args);
    expect(first.structuredContent).toMatchObject({
      source: 'live_query',
      geography_level: 'state',
      totalCount: 3,
      nextOffset: 1,
      values: [{ code: '00', label: 'Total' }],
    });
    expect(textOf(first)).toContain('Total');
    const second = await runToolContract(censusListPredicateValues, { ...args, offset: 1 });
    expect(second.structuredContent).toMatchObject({ values: [{ code: '11' }] });
    expect(textOf(second)).toContain('Forestry, Fishing');
    const empty = await runToolContract(censusListPredicateValues, { ...args, offset: 3 });
    expect(empty.structuredContent).toMatchObject({ values: [], totalCount: 3, truncated: false });
    expect(textOf(empty)).toContain('past the last');
    expect(dataCalls('nonemp', 2002)).toHaveLength(1);
    expect(getList(dataCalls('nonemp', 2002)[0])).toEqual(['NAICS_TTL']);
  });

  it('keeps the national scope on a miss and recommends state', async () => {
    const result = await runToolContract(censusListPredicateValues, {
      dataset: 'nonemp',
      year: 2002,
      predicate: 'NAICS2002',
    });
    expect(errorOf(result).data).toMatchObject({
      reason: 'no_values',
      recovery: { hint: expect.stringContaining('geography_level: "state"') },
    });
    expect(textOf(result)).toContain('geography_level: "state"');
    expect(dataCalls('nonemp', 2002).map((url) => url.searchParams.get('for'))).toEqual(['us:1']);
  });

  it('requires a key to enumerate industries', async () => {
    vi.mocked(getServerConfig).mockReturnValueOnce({ ...getServerConfig(), censusApiKey: '' });
    const result = await runToolContract(censusListPredicateValues, {
      ...scope,
      predicate: 'NAICS2002',
    });
    expect(errorOf(result).data.reason).toBe('missing_api_key');
    expect(textOf(result)).toContain('CENSUS_API_KEY');
    expect(dataCalls('nonemp', 2002)).toHaveLength(0);
  });
});

describe('a "*" breakdown notice says the rows are categories the caller asked for', () => {
  it('words the split as one row per category of the wildcarded dimension', async () => {
    serveMetadata('cbp', 2023, {
      ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
      NAICS2017: {
        label: '2017 NAICS code',
        required: 'default displayed',
        predicateType: 'string',
        attributes: 'NAICS2017_F,NAICS2017_LABEL,NAICS2017_F',
      },
      GEOCOMP: {
        label: 'GEO_ID Component',
        required: 'default displayed',
        predicateType: 'string',
      },
    });
    serveData('cbp', 2023, (url) => {
      const header = getList(url);
      return [
        [...header, 'NAICS2017', 'state', 'county'],
        ...[
          ['00', 'Total for all sectors'],
          ['11', 'Agriculture, forestry, fishing and hunting'],
        ].map(([code, label]) => [
          ...header.map((h) =>
            h === 'NAME' ? 'King County, Washington' : h === 'NAICS2017_LABEL' ? label : '5',
          ),
          code,
          '53',
          '033',
        ]),
      ];
    });

    const result = await runToolContract(censusQueryData, {
      variables: ['ESTAB'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'cbp',
      predicates: { NAICS2017: '*' },
    });

    const notice = structured(result).notice ?? '';
    expect(notice).toContain('one row per category of NAICS2017');
    expect(notice).toContain('predicates set it to "*"');
    expect(notice).toContain('"11" (Agriculture, forestry, fishing and hunting)');
    expect(notice).not.toContain('pick the record you want rather than the first row');
    expect(textOf(result)).toContain('one row per category of NAICS2017');
  });
});

// ---------------------------------------------------------------------------------------------
// #140 — a filter dimension named in variables is a breakdown, not an applied default
// ---------------------------------------------------------------------------------------------

/**
 * A filter dimension's bare code in get= makes the Census API answer once per category of it, the
 * way a "*" predicate does: cbp 2023 restaurants (NAICS2017 722) in Orleans Parish with EMPSZES among
 * the variables come back on 8 rows, one per size class (api.census.gov, 2026-12-16). The fake
 * answers every dimension by that rule and lists the rows in a new order on each request, since the
 * Census documents no row order.
 */
describe('a filter dimension named in variables is a breakdown, not an applied default (#140)', () => {
  type Category = readonly [code: string, label: string];
  interface Dimension {
    /** The categories it takes, its default first. */
    categories: readonly Category[];
    /** The dimension's variables.json entry. */
    entry: Record<string, unknown>;
  }
  interface Place {
    county?: string;
    name: string;
    state: string;
  }

  const filter = (label: string, attributes?: string) => ({
    label,
    required: 'default displayed',
    predicateType: 'string',
    ...(attributes && { attributes }),
  });
  const measure = (label: string) => ({ label, predicateType: 'int' });
  const GEOCOMP = filter('GEO_ID Component');
  /** Counts the answered requests, so each lists its rows in an order of its own. */
  let rotation = 0;

  /**
   * A predicate selects its values ("*" every category); a dimension whose bare code is in get= and
   * has no predicate comes back once per category; any other comes back at its default. Each
   * predicate is echoed after the requested columns, and a dimension's label column carries the
   * row's category label. A scope with no row answers 204.
   */
  const answerDimensions =
    (
      dimensions: Record<string, Dimension>,
      places: readonly Place[],
      value: (cells: Record<string, string>) => string,
    ) =>
    (url: URL): Body => {
      const get = getList(url);
      const [level, fips] = (url.searchParams.get('for') ?? '').split(':');
      const state = url.searchParams.get('in')?.split(':')[1];
      const scope = places.filter((place) =>
        level === 'state'
          ? place.county === undefined && (fips === '*' || place.state === fips)
          : place.county !== undefined &&
            place.state === state &&
            (fips === '*' || place.county === fips),
      );
      const choices = Object.entries(dimensions).map(([code, { categories }]) => {
        const sent = url.searchParams.getAll(code);
        const picked =
          sent.length > 0
            ? categories.filter(([category]) => sent.includes('*') || sent.includes(category))
            : get.includes(code)
              ? categories
              : categories.slice(0, 1);
        return picked.map(([category, label]) => ({
          [code]: category,
          [`${code}_LABEL`]: label,
          [`${code}_DESC`]: label,
        }));
      });
      const combinations = choices.reduce<Array<Record<string, string>>>(
        (prefixes, options) =>
          prefixes.flatMap((prefix) => options.map((option) => ({ ...prefix, ...option }))),
        [{}],
      );
      const echoed = [...new Set(url.searchParams.keys())].filter((key) =>
        Object.hasOwn(dimensions, key),
      );
      const geoColumns = level === 'state' ? ['state'] : ['state', 'county'];
      const rows = scope.flatMap((place) =>
        combinations.map((combination) => {
          const cells: Record<string, string> = {
            ...combination,
            NAME: place.name,
            state: place.state,
            ...(place.county && { county: place.county }),
          };
          return [
            ...get.map((column) => cells[column] ?? value(cells)),
            ...echoed.map((key) => cells[key]),
            ...geoColumns.map((column) => cells[column]),
          ];
        }),
      );
      if (rows.length === 0) return new Response(null, { status: 204 });
      rotation++;
      const turn = (rotation * 5) % rows.length;
      const rotated = [...rows.slice(turn), ...rows.slice(0, turn)];
      return [[...get, ...echoed, ...geoColumns], ...(rotation % 2 ? rotated.reverse() : rotated)];
    };

  const serveDimensions = (
    dataset: string,
    year: number,
    measures: Record<string, unknown>,
    dimensions: Record<string, Dimension>,
    places: readonly Place[],
    value: (cells: Record<string, string>) => string = () => '100',
  ) => {
    serveMetadata(dataset, year, {
      ...measures,
      ...Object.fromEntries(Object.entries(dimensions).map(([code, { entry }]) => [code, entry])),
      GEOCOMP,
    });
    serveData(dataset, year, answerDimensions(dimensions, places, value));
  };

  const louisiana: Place[] = [
    { name: 'Louisiana', state: '22' },
    { name: 'Jefferson Parish, Louisiana', state: '22', county: '051' },
    { name: 'Orleans Parish, Louisiana', state: '22', county: '071' },
  ];

  const SIZES: readonly Category[] = [
    ['001', 'All establishments'],
    ['210', 'Establishments with less than 5 employees'],
    ['220', 'Establishments with 5 to 9 employees'],
    ['230', 'Establishments with 10 to 19 employees'],
    ['241', 'Establishments with 20 to 49 employees'],
    ['242', 'Establishments with 50 to 99 employees'],
    ['251', 'Establishments with 100 to 249 employees'],
    ['252', 'Establishments with 250 to 499 employees'],
  ];
  const cbp: Record<string, Dimension> = {
    EMPSZES: {
      entry: filter('Employment size of establishments code', 'EMPSZES_LABEL'),
      categories: SIZES,
    },
    LFO: {
      entry: filter('Legal form of organization code', 'LFO_LABEL'),
      categories: [
        ['001', 'All establishments'],
        ['920', 'Individual proprietorships'],
      ],
    },
    NAICS2017: {
      entry: filter('2017 NAICS code', 'NAICS2017_LABEL'),
      categories: [
        ['00', 'Total for all sectors'],
        ['722', 'Food services and drinking places'],
        ['7225', 'Restaurants and other eating places'],
      ],
    },
  };
  /** Restaurant establishments by size class: 001, 210, and 220 as Orleans Parish publishes them. */
  const ESTAB: Record<string, number> = {
    '001': 1504,
    '210': 398,
    '220': 312,
    '230': 301,
    '241': 333,
    '242': 117,
    '251': 36,
    '252': 7,
  };
  /** The same counts in every parish, scaled for the all-sectors total and for one legal form. */
  const estab = (cells: Record<string, string>) => {
    const count = (ESTAB[cells.EMPSZES ?? ''] ?? 0) * (cells.NAICS2017 === '00' ? 9 : 1);
    return String(cells.LFO === '001' ? count : Math.floor(count / 4));
  };
  const serveCbp = () =>
    serveDimensions(
      'cbp',
      2023,
      { ESTAB: measure('Number of establishments') },
      cbp,
      louisiana,
      estab,
    );
  /** Call 1 of #140: Orleans Parish restaurants with EMPSZES named in variables. */
  const orleans = (overrides: Record<string, unknown> = {}) => ({
    dataset: 'cbp',
    year: 2023,
    variables: ['ESTAB', 'EMPSZES'],
    geography_level: 'county',
    geography_fips: '071',
    parent_fips: '22',
    predicates: { NAICS2017: '722' },
    ...overrides,
  });

  it('labels each size class in record and reports only LFO as a default, on both surfaces', async () => {
    serveCbp();

    const result = await runToolContract(censusQueryData, orleans());

    const out = structured(result);
    expect(out.rows.map((row) => row.record)).toEqual(
      SIZES.map(([code, label]) => ({ EMPSZES: { code, label } })),
    );
    expect(out.rows.map((row) => row.variables.EMPSZES?.value)).toEqual(SIZES.map(([c]) => c));
    expect(out.rows.map((row) => row.variables.ESTAB?.estimate)).toEqual(
      SIZES.map(([code]) => ESTAB[code]),
    );
    expect(out.rows.every((row) => row.geography_geoid === '22071')).toBe(true);
    expect(out.rows.map((row) => row.applied_filters)).toEqual(
      SIZES.map(() => ({ LFO: 'All establishments' })),
    );
    const notice = out.notice ?? '';
    expect(notice).toContain(
      'Each geography came back on 8 rows: one row per category of EMPSZES, because variables named it — the record field on each row names its category, taking "001" (All establishments) and "210" (Establishments with less than 5 employees) and',
    );
    expect(notice).toContain(
      'LFO (Legal form of organization code) — the API applied "All establishments"',
    );
    expect(notice).not.toContain('EMPSZES (Employment size of establishments code)');
    expect(notice).not.toContain('set it to "*"');
    expect(notice).not.toContain('nothing in the response separates');
    expect(readNotice(result)).toBe(notice);
    // Requested once with its label column, and never sent as a predicate.
    const call = dataCalls('cbp', 2023)[0];
    expect(getList(call).filter((column) => column.startsWith('EMPSZES'))).toEqual([
      'EMPSZES',
      'EMPSZES_LABEL',
    ]);
    expect(call?.searchParams.has('EMPSZES')).toBe(false);
    expect(call?.searchParams.get('NAICS2017')).toBe('722');
    const text = textOf(result);
    expect(text).toContain(
      '### Orleans Parish, Louisiana — EMPSZES 210 (Establishments with less than 5 employees)',
    );
    expect(text).not.toContain('EMPSZES = ');
    expect(text.match(/\*\*Applied filter defaults:\*\* LFO = All establishments/g)).toHaveLength(
      8,
    );
  });

  it('returns the records EMPSZES "*" returns, with the same applied defaults', async () => {
    serveCbp();

    const named = await runToolContract(censusQueryData, orleans());
    const starred = await runToolContract(
      censusQueryData,
      orleans({ variables: ['ESTAB'], predicates: { NAICS2017: '722', EMPSZES: '*' } }),
    );

    const read = (result: { structuredContent?: unknown }) =>
      structured(result).rows.map((row) => [row.record, row.variables.ESTAB, row.applied_filters]);
    expect(read(named)).toEqual(read(starred));
    expect(read(named)).toHaveLength(8);
  });

  it('pages the 8 size classes in code order at limit 3, though each request lists them anew', async () => {
    serveCbp();

    const pages: Paged[] = [];
    const texts: string[] = [];
    for (const offset of [0, 3, 6, 9]) {
      const result = await runToolContract(censusQueryData, orleans({ limit: 3, offset }));
      pages.push(paged(result));
      texts.push(textOf(result));
    }

    expect(pages.map((page) => page.rows.map((row) => row.variables.EMPSZES?.value))).toEqual([
      ['001', '210', '220'],
      ['230', '241', '242'],
      ['251', '252'],
      [],
    ]);
    expect(pages.map((page) => page.rows.map((row) => row.record?.EMPSZES?.code))).toEqual([
      ['001', '210', '220'],
      ['230', '241', '242'],
      ['251', '252'],
      [],
    ]);
    expect(pages.map((page) => [page.totalCount, page.truncated, page.nextOffset])).toEqual([
      [8, true, 3],
      [8, true, 6],
      [8, false, undefined],
      [8, false, undefined],
    ]);
    expect(pages[0]?.notice).toContain('Rows 1–3 of 8');
    // A breakdown is a list, which a ranking cannot hold.
    expect(pages[0]?.notice).not.toContain('census_compare_geographies');
    expect(pages[2]?.notice).toContain('This is the last page');
    expect(pages[3]?.notice).toContain('offset 9 is past the last of the 8 rows');
    expect(texts[1]).toContain('— EMPSZES 230 (Establishments with 10 to 19 employees)');
    expect(dataCalls('cbp', 2023)).toHaveLength(4);
  });

  it('breaks each geography down by two dimensions named at once, one row per combination', async () => {
    serveCbp();

    const result = await runToolContract(
      censusQueryData,
      orleans({ variables: ['ESTAB', 'EMPSZES', 'LFO'] }),
    );

    const out = structured(result);
    expect(out.rows.map((row) => [row.record?.EMPSZES?.code, row.record?.LFO?.code])).toEqual(
      SIZES.flatMap(([size]) => [
        [size, '001'],
        [size, '920'],
      ]),
    );
    expect(out.rows[1]?.record?.LFO).toEqual({ code: '920', label: 'Individual proprietorships' });
    expect(out.rows.every((row) => row.applied_filters === undefined)).toBe(true);
    const notice = out.notice ?? '';
    expect(notice).toContain(
      'Each geography came back on 16 rows, one per published combination of EMPSZES and LFO, and the record field on each row names its categories: EMPSZES, because variables named it, taking "001" (All establishments) and',
    );
    expect(notice).toContain(
      '; LFO, because variables named it, taking "001" (All establishments) and "920" (Individual proprietorships).',
    );
    expect(notice).not.toContain('filters on dimensions this query left unset');
    expect(readNotice(result)).toBe(notice);
  });

  it('names a "*" predicate and a dimension named in variables each by its own cause', async () => {
    serveCbp();

    const result = await runToolContract(
      censusQueryData,
      orleans({ predicates: { NAICS2017: '*' }, limit: 100 }),
    );

    const out = structured(result);
    expect(out.rows).toHaveLength(24);
    expect(out.rows.slice(0, 4).map((row) => row.record)).toEqual([
      {
        EMPSZES: { code: '001', label: 'All establishments' },
        NAICS2017: { code: '00', label: 'Total for all sectors' },
      },
      {
        EMPSZES: { code: '001', label: 'All establishments' },
        NAICS2017: { code: '722', label: 'Food services and drinking places' },
      },
      {
        EMPSZES: { code: '001', label: 'All establishments' },
        NAICS2017: { code: '7225', label: 'Restaurants and other eating places' },
      },
      {
        EMPSZES: { code: '210', label: 'Establishments with less than 5 employees' },
        NAICS2017: { code: '00', label: 'Total for all sectors' },
      },
    ]);
    expect(new Set(out.rows.map((row) => JSON.stringify(row.applied_filters)))).toEqual(
      new Set([JSON.stringify({ LFO: 'All establishments' })]),
    );
    const notice = out.notice ?? '';
    expect(notice).toContain('one per published combination of EMPSZES and NAICS2017');
    expect(notice).toContain('EMPSZES, because variables named it, taking');
    expect(notice).toContain('NAICS2017, because predicates set it to "*", taking');
    expect(readNotice(result)).toBe(notice);
  });

  /**
   * The rule's other side: a dimension left out of variables keeps its default, one pinned in
   * predicates keeps one row whether or not variables names it, and its label column alone echoes
   * the default without enumerating anything.
   */
  it('keeps a default, a pinned dimension, and a label column alone on one row (characterization)', async () => {
    serveCbp();

    const unset = structured(
      await runToolContract(censusQueryData, orleans({ variables: ['ESTAB'] })),
    );
    const pinned = structured(
      await runToolContract(
        censusQueryData,
        orleans({ predicates: { NAICS2017: '722', EMPSZES: '210' } }),
      ),
    );
    const naics = structured(
      await runToolContract(censusQueryData, orleans({ variables: ['ESTAB', 'NAICS2017'] })),
    );
    const label = structured(
      await runToolContract(censusQueryData, orleans({ variables: ['ESTAB', 'EMPSZES_LABEL'] })),
    );

    const defaults = { EMPSZES: 'All establishments', LFO: 'All establishments' };
    expect(unset.rows.map((row) => [row.variables.ESTAB?.estimate, row.applied_filters])).toEqual([
      [1504, defaults],
    ]);
    expect(unset.notice).toContain(
      'EMPSZES (Employment size of establishments code) — the API applied "All establishments"; LFO (Legal form of organization code) — the API applied "All establishments"',
    );
    expect(pinned.rows).toEqual([
      expect.objectContaining({
        variables: {
          ESTAB: { estimate: 398, suppressed: false },
          EMPSZES: { estimate: null, suppressed: false, value: '210' },
        },
        applied_filters: { LFO: 'All establishments' },
      }),
    ]);
    expect(naics.rows).toEqual([
      expect.objectContaining({
        variables: {
          ESTAB: { estimate: 1504, suppressed: false },
          NAICS2017: { estimate: null, suppressed: false, value: '722' },
        },
        applied_filters: defaults,
      }),
    ]);
    expect(label.rows).toEqual([
      expect.objectContaining({
        variables: {
          ESTAB: { estimate: 1504, suppressed: false },
          EMPSZES_LABEL: { estimate: null, suppressed: false, value: 'All establishments' },
        },
        applied_filters: defaults,
      }),
    ]);
    for (const out of [unset, pinned, naics, label]) {
      expect(out.rows[0]?.record).toBeUndefined();
      expect(out.notice ?? '').not.toContain('one row per');
    }
  });

  /** Each dataset's dictionary as far as these queries read it, at the Louisiana state level. */
  const pepCharv = (vintage: number): Record<string, Dimension> => ({
    AGE: {
      entry: filter('Age Group Code', 'AGE_DESC'),
      categories: [
        ['0000', 'All ages'],
        ['0100', 'Age 1 year'],
        ['0200', 'Age 2 years'],
      ],
    },
    MONTH: {
      entry: { label: 'Vintage Month', predicateType: 'string', attributes: 'MONTH_DESC' },
      categories: [
        ['4', 'April'],
        ['7', 'July'],
      ],
    },
    SEX: {
      entry: filter('Sex Code', 'SEX_DESC'),
      categories: [
        ['0', 'Both sexes'],
        ['1', 'Male'],
        ['2', 'Female'],
      ],
    },
    YEAR: {
      entry: filter('Vintage Year'),
      categories: Array.from({ length: vintage - 2019 }, (_, i) => {
        const year = String(2020 + i);
        return [year, year] as const;
      }),
    },
  });
  const popgroup = (categories: readonly Category[]): Record<string, Dimension> => ({
    POPGROUP: { entry: filter('Population Group', 'POPGROUP_LABEL'), categories },
  });
  const GROUPS: readonly Category[] = [
    ['1002', 'European alone'],
    ['1360', 'Alaska Native alone'],
    ['3910', 'Thai alone'],
  ];
  /** ecnbasic's NAICS default is one sector rather than a total. */
  const ecnbasic: Record<string, Dimension> = {
    NAICS2022: {
      entry: filter('2022 NAICS code', 'NAICS2022_LABEL'),
      categories: [
        ['31-33', 'Manufacturing'],
        ['722', 'Food services and drinking places'],
      ],
    },
    TAXSTAT: {
      entry: filter('Tax status code', 'TAXSTAT_LABEL'),
      categories: [
        ['00', 'All establishments'],
        ['A', 'Establishments subject to federal income tax'],
        ['B', 'Establishments exempt from federal income tax'],
      ],
    },
    TYPOP: {
      entry: filter('Type of operation code', 'TYPOP_LABEL'),
      categories: [
        ['00', 'All establishments'],
        ['10', 'Single-unit establishments'],
      ],
    },
  };
  const datasets = [
    {
      dataset: 'cbp',
      year: 2023,
      measure: 'ESTAB',
      dimensions: cbp,
      named: 'EMPSZES',
      predicates: { NAICS2017: '722' },
      defaults: { LFO: 'All establishments' },
    },
    ...(['NAICS2022', 'TAXSTAT'] as const).map((named) => ({
      dataset: 'ecnbasic',
      year: 2022,
      measure: 'ESTAB',
      dimensions: ecnbasic,
      named,
      predicates: named === 'TAXSTAT' ? { NAICS2022: '722' } : {},
      defaults:
        named === 'TAXSTAT'
          ? { TYPOP: 'All establishments' }
          : { TAXSTAT: 'All establishments', TYPOP: 'All establishments' },
    })),
    {
      dataset: 'nonemp',
      year: 2024,
      measure: 'NESTAB',
      dimensions: {
        LFO: {
          entry: filter('Legal form of organization code', 'LFO_LABEL'),
          categories: [
            ['001', 'All establishments'],
            ['920', 'Individual proprietorships'],
          ],
        },
        NAICS2022: {
          entry: filter('2022 NAICS code', 'NAICS2022_LABEL'),
          categories: [
            ['00', 'Total for all sectors'],
            ['722', 'Food services and drinking places'],
          ],
        },
        RCPSZES: {
          entry: filter('Receipts size of establishments code', 'RCPSZES_LABEL'),
          categories: [
            ['001', 'All establishments'],
            ['511', 'Establishments with receipts less than $10,000'],
          ],
        },
      } satisfies Record<string, Dimension>,
      named: 'RCPSZES',
      predicates: { NAICS2022: '722' },
      defaults: { LFO: 'All establishments' },
    },
    ...[2023, 2025].flatMap((vintage) =>
      (['AGE', 'SEX'] as const).map((named) => ({
        dataset: 'pep/charv',
        year: vintage,
        measure: 'POP',
        dimensions: pepCharv(vintage),
        named,
        predicates: { YEAR: String(vintage), MONTH: '7' },
        defaults: named === 'AGE' ? { SEX: 'Both sexes' } : { AGE: 'All ages' },
      })),
    ),
    ...(
      [
        ['acs/acs1/spp', 2024, 'S0201_001E'],
        ['dec/ddhca', 2020, 'T01001_001N'],
        ['dec/ddhcb', 2020, 'T04001_001N'],
      ] as const
    ).map(([dataset, year, code]) => ({
      dataset,
      year,
      measure: code,
      dimensions: popgroup(
        dataset === 'acs/acs1/spp'
          ? [
              ['001', 'Total population'],
              ['002', 'White alone'],
              ['004', 'Black or African American alone'],
            ]
          : GROUPS,
      ),
      named: 'POPGROUP',
      predicates: {},
      defaults: undefined,
    })),
  ];

  it.each(datasets)(
    '$dataset ($year) labels $named in record and applies no default to it',
    async ({ dataset, year, measure: code, dimensions, named, predicates, defaults }) => {
      serveDimensions(dataset, year, { [code]: measure('Measure') }, dimensions, louisiana);
      const dimension = (dimensions as Record<string, Dimension>)[named];
      const categories = dimension?.categories ?? [];

      const result = await runToolContract(censusQueryData, {
        dataset,
        year,
        variables: [code, named],
        geography_level: 'state',
        geography_fips: '22',
        predicates,
      });

      const out = structured(result);
      expect(out.rows.map((row) => row.record?.[named])).toEqual(
        categories.map(([value, label]) => ({ code: value, label })),
      );
      expect(out.rows.map((row) => row.applied_filters)).toEqual(categories.map(() => defaults));
      const notice = out.notice ?? '';
      expect(notice).toContain(`one row per category of ${named}, because variables named it`);
      // Named as a breakdown, never among the unset dimensions with an applied default.
      expect(notice).not.toContain(`${named} (${dimension?.entry.label}) —`);
      expect(readNotice(result)).toBe(notice);
      const [value, label] = categories[1] ?? [];
      expect(textOf(result)).toContain(`${named} ${value} (${label})`);
      expect(dataCalls(dataset, year)[0]?.searchParams.has(named)).toBe(false);
    },
  );

  const servePep = (vintage: number) =>
    serveDimensions(
      'pep/charv',
      vintage,
      { POP: measure('Population Estimate') },
      pepCharv(vintage),
      louisiana,
    );

  /**
   * #107 kept YEAR out of applied_filters when variables named it. The notice still called the
   * rows inseparable, which is the half this pins on both vintages.
   */
  it.each([2023, 2025])(
    'breaks pep/charv %i down by YEAR in variables and never labels a row 2020 by default',
    async (vintage) => {
      servePep(vintage);

      const result = await runToolContract(censusQueryData, {
        dataset: 'pep/charv',
        year: vintage,
        variables: ['POP', 'YEAR'],
        geography_level: 'state',
        geography_fips: '22',
        predicates: { MONTH: '7' },
      });

      const out = structured(result);
      const years = Array.from({ length: vintage - 2019 }, (_, i) => String(2020 + i));
      expect(out.rows.map((row) => row.record)).toEqual(
        years.map((year) => ({
          MONTH: { code: '7', label: 'July' },
          YEAR: { code: year, label: year },
        })),
      );
      expect(out.rows.map((row) => row.applied_filters)).toEqual(
        years.map(() => ({ AGE: 'All ages', SEX: 'Both sexes' })),
      );
      const notice = out.notice ?? '';
      expect(notice).toContain('one row per category of YEAR, because variables named it');
      expect(notice).not.toContain('the API applied "2020"');
      expect(notice).not.toContain('nothing in the response separates');
      expect(notice).not.toContain(`{"YEAR": "${vintage}"}`);
      const text = textOf(result);
      expect(text).not.toContain('YEAR = 2020');
      expect(text).toContain(`— MONTH 7 (July) · YEAR ${vintage} (${vintage})`);
    },
  );

  /** The default the rule leaves alone: YEAR out of variables and predicates is still 2020. */
  it.each([2023, 2025])(
    'still applies YEAR 2020 on pep/charv %i when variables leaves YEAR out (characterization)',
    async (vintage) => {
      servePep(vintage);

      const result = await runToolContract(censusQueryData, {
        dataset: 'pep/charv',
        year: vintage,
        variables: ['POP'],
        geography_level: 'state',
        geography_fips: '22',
        predicates: { MONTH: '7' },
      });

      expect(structured(result).rows.map((row) => row.applied_filters)).toEqual([
        { AGE: 'All ages', SEX: 'Both sexes', YEAR: '2020' },
      ]);
      expect(structured(result).notice).toContain('YEAR (Vintage Year) — the API applied "2020"');
    },
  );

  /** dec/ddhca T02001 and dec/ddhcb T03001 each sit in a family of tables that split the groups. */
  const splitTables = [
    ['dec/ddhca', 'T02001_001N', 'T02002 or T02003'],
    ['dec/ddhcb', 'T03001_001N', 'T03002, T03003, or T03004'],
  ] as const;

  it.each(splitTables)(
    '%s %s with POPGROUP in variables for one geography names the sibling tables',
    async (dataset, code, siblings) => {
      serveDimensions(dataset, 2020, { [code]: measure('!!Total:') }, popgroup(GROUPS), louisiana);

      const result = await runToolContract(censusQueryData, {
        dataset,
        variables: [code, 'POPGROUP'],
        geography_level: 'state',
        geography_fips: '22',
      });

      const out = structured(result);
      expect(out.rows.map((row) => row.record?.POPGROUP?.code)).toEqual(['1002', '1360', '3910']);
      expect(out.notice).toMatch(SPLIT);
      expect(out.notice).toContain(siblings);
      expect(out.notice).toContain('one row per category of POPGROUP, because variables named it');
      expect(readNotice(result)).toBe(out.notice);
    },
  );

  it.each(splitTables)(
    '%s %s with POPGROUP in variables and no row has a no_data hint that never asks to set POPGROUP',
    async (dataset, code, siblings) => {
      serveDimensions(dataset, 2020, { [code]: measure('!!Total:') }, popgroup(GROUPS), louisiana);

      const named = await runToolContract(censusQueryData, {
        dataset,
        variables: [code, 'POPGROUP'],
        geography_level: 'state',
        geography_fips: '15',
      });
      const unset = await runToolContract(censusQueryData, {
        dataset,
        variables: [code],
        geography_level: 'state',
        geography_fips: '15',
      });

      const hint = (errorOf(named).data.recovery as { hint: string }).hint;
      expect(errorOf(named).data).toMatchObject({ reason: 'no_data' });
      expect(hint).toContain(siblings);
      expect(hint).not.toContain('until POPGROUP is set');
      expect(hint).not.toContain('{"POPGROUP": "<code>"}');
      expect(readParagraphs(textOf(named))).toContain(`Recovery: ${hint}`);
      // The other side: an unset POPGROUP defaults to one group, which can be the cause.
      expect((errorOf(unset).data.recovery as { hint: string }).hint).toContain(
        'until POPGROUP is set',
      );
    },
  );

  it('ecnbasic with NAICS2022 in variables and no row does not ask to set NAICS2022', async () => {
    serveDimensions(
      'ecnbasic',
      2022,
      { ESTAB: measure('Number of establishments') },
      ecnbasic,
      louisiana,
    );

    const named = await runToolContract(censusQueryData, {
      dataset: 'ecnbasic',
      variables: ['ESTAB', 'NAICS2022'],
      geography_level: 'state',
      geography_fips: '15',
    });
    const unset = await runToolContract(censusQueryData, {
      dataset: 'ecnbasic',
      variables: ['ESTAB'],
      geography_level: 'state',
      geography_fips: '15',
    });

    expect(errorOf(named).data).toMatchObject({ reason: 'no_data' });
    expect((errorOf(named).data.recovery as { hint: string }).hint).not.toContain('NAICS2022');
    expect((errorOf(unset).data.recovery as { hint: string }).hint).toContain(
      'until NAICS2022 is set',
    );
  });

  it('census_compare_geographies fails a dimension named in variables with ambiguous_rows naming it', async () => {
    serveCbp();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'cbp',
      year: 2023,
      variables: ['ESTAB', 'EMPSZES'],
      geography_level: 'county',
      within: '22',
      predicates: { NAICS2017: '722' },
    });

    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'ambiguous_rows', rowsPerGeography: 8 });
    expect((error.data.recordValues as Record<string, unknown>).EMPSZES).toEqual(
      SIZES.map(([code, label]) => ({ code, label })),
    );
    const hint = (error.data.recovery as { hint: string }).hint;
    expect(hint).toMatch(/^Add the record you want to predicates, e\.g\. \{"EMPSZES": "001"\} — /);
    expect(hint).toContain('EMPSZES took "001" (All establishments) and "210"');
    expect(hint).toContain(
      'Naming EMPSZES in variables is what returned one row per category; drop it from variables to rank under the default the Census API applies instead.',
    );
    expect(readParagraphs(textOf(result)).find((p) => p.startsWith('Recovery: '))).toBe(
      `Recovery: ${hint}`,
    );
  });

  it('census_compare_geographies ranks a dimension named in variables once it is pinned (characterization)', async () => {
    serveCbp();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'cbp',
      year: 2023,
      variables: ['ESTAB', 'EMPSZES'],
      geography_level: 'county',
      within: '22',
      predicates: { NAICS2017: '722', EMPSZES: '210' },
    });

    expect(result.isError).toBeFalsy();
    const out = structured(result);
    expect(out.rows.map((row) => [row.geography_geoid, row.variables.EMPSZES?.value])).toEqual([
      ['22051', '210'],
      ['22071', '210'],
    ]);
    expect(out.rows.map((row) => row.applied_filters)).toEqual([
      { LFO: 'All establishments' },
      { LFO: 'All establishments' },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// #38, #49 — census_compare_geographies ranks only on a requested, numeric column
// ---------------------------------------------------------------------------------------------

describe('census_compare_geographies refuses a ranking it cannot make', () => {
  const states = [
    ['NAME', 'B19013_001E', 'GEO_ID', 'state'],
    ['Alabama', '63999', '0400000US01', '01'],
    ['Alaska', '92788', '0400000US02', '02'],
    ['District of Columbia', '109870', '0400000US11', '11'],
  ];

  const serveStates = () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, (url) => {
      const header = getList(url);
      return [
        [...header, 'state'],
        ...states
          .slice(1)
          .map((row) => [...header.map((h) => row[states[0]?.indexOf(h) ?? -1] ?? null), row[3]]),
      ];
    });
  };

  it('rejects a sort_by that names no requested code, before any Census request', async () => {
    serveStates();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B19013_001E'],
      geography_level: 'state',
      sort_by: 'B19013_01E',
      limit: 3,
    });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'sort_by_not_requested',
      sortBy: 'B19013_01E',
      variables: ['B19013_001E'],
    });
    expect(error.message).toContain('B19013_01E');
    expect(error.message).toContain('B19013_001E');
    const text = textOf(result);
    expect(text).toContain('reason sort_by_not_requested');
    expect(text).toMatch(/sort_by to one of the codes in variables/);
    expect(calls).toHaveLength(0);
  });

  it('ranks a case-slipped sort_by on the requested code and echoes it as spelled there', async () => {
    serveStates();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B19013_001E'],
      geography_level: 'state',
      sort_by: 'b19013_001e',
    });

    const out = structured(result);
    expect(out.rows[0]?.geography_name).toBe('District of Columbia');
    expect(out.sortVariable).toBe('B19013_001E');
    expect(out.notice ?? '').not.toMatch(/not ranked/i);
  });

  /** A state takes no parent, so `within` cannot narrow a ranking of states. */
  it('offers only the scope inputs the level takes when a ranking is truncated', async () => {
    serveStates();

    const states = structured(
      await runToolContract(censusCompareGeographies, {
        variables: ['B19013_001E'],
        geography_level: 'state',
        limit: 2,
      }),
    );
    expect(states.notice).toContain('1 more geography not shown');
    expect(states.notice).toContain('increase the limit parameter (max 500)');
    expect(states.notice).not.toContain('within');

    serveData('acs/acs5', 2024, () => []);
    routes.unshift({
      match: (u) => u.pathname === at('acs/acs5', 2024) && u.searchParams.get('for') === 'county:*',
      respond: (url) => {
        const header = getList(url);
        return [
          [...header, 'state', 'county'],
          ...['001', '003', '005'].map((county, i) => [
            ...header.map((h) => (h === 'NAME' ? `County ${county}` : String(1000 + i))),
            '53',
            county,
          ]),
        ];
      },
    });
    const counties = structured(
      await runToolContract(censusCompareGeographies, {
        variables: ['B19013_001E'],
        geography_level: 'county',
        limit: 2,
      }),
    );
    expect(counties.notice).toContain('use within to narrow the scope');
    expect(counties.notice).not.toContain('within_county');
  });

  it('keeps the rows but says they are unranked when the sort column holds no number', async () => {
    serveStates();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['GEO_ID', 'B19013_001E'],
      geography_level: 'state',
    });

    expect(result.isError).toBeFalsy();
    const out = structured(result);
    expect(out.rows.map((r) => r.geography_name)).toEqual([
      'Alabama',
      'Alaska',
      'District of Columbia',
    ]);
    expect(out.sortVariable).toBe('GEO_ID');
    const notice = out.notice ?? '';
    expect(notice).toContain('GEO_ID');
    expect(notice).toMatch(/not ranked/i);
    expect(notice).toContain('order the Census returned them');
    expect(textOf(result)).toMatch(/not ranked/i);
  });

  /** Rows that are not ranked have no other end, so flipping sort_dir reaches nothing new. */
  it('does not offer the other end of a ranking it did not make', async () => {
    serveStates();

    const out = structured(
      await runToolContract(censusCompareGeographies, {
        variables: ['GEO_ID', 'B19013_001E'],
        geography_level: 'state',
        limit: 2,
      }),
    );

    expect(out.notice).toMatch(/not ranked/i);
    expect(out.notice).toContain('1 more geography not shown');
    expect(out.notice).not.toContain('sort_dir');
  });

  it('offers the next page when an unranked, unscoped list is at the maximum limit', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, (url) => {
      const header = getList(url);
      return [
        [...header, 'state'],
        ...Array.from({ length: 501 }, (_, i) => [
          ...header.map((h) => (h === 'NAME' ? `Area ${i}` : `0400000US${i}`)),
          String(i).padStart(2, '0'),
        ]),
      ];
    });

    const out = structured(
      await runToolContract(censusCompareGeographies, {
        variables: ['GEO_ID'],
        geography_level: 'state',
        limit: 500,
      }),
    );

    expect(out.rows).toHaveLength(500);
    expect(out.notice).toContain('Results truncated — 1 more geography not shown.');
    expect(out.notice).not.toContain('undefined');
    expect(out.notice).toContain('offset: 500');
  });

  it.each([
    ['an empty list', []],
    ['only blank codes', ['  ', '']],
  ])('rejects %s of variables before any Census request', async (_label, variables) => {
    serveStates();

    const result = await runToolContract(censusCompareGeographies, {
      variables,
      geography_level: 'state',
    });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    // #62: the message states what is missing; where to find codes is the hint's.
    expect(error.message).toBe('At least one variable code is required.');
    expect(error.data).toMatchObject({
      reason: 'variables_required',
      variableCount: 0,
      recovery: {
        hint: 'Pass variable codes such as B01003_001E — census_search_variables finds them.',
      },
    });
    expect(calls).toHaveLength(0);
  });

  /** A form-based client sends a field it left empty as "", which reads as omitted everywhere else. */
  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, {}],
  ] as const)(
    '%s reads a blank dataset as the acs/acs5 default',
    async (_name, definition, scope) => {
      serveStates();

      const result = await runToolContract(
        definition as typeof censusQueryData,
        { variables: ['B19013_001E'], geography_level: 'state', dataset: ' ', ...scope } as never,
      );

      expect(result.isError).toBeFalsy();
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
    },
  );

  it('census_query_data rejects only blank codes the same way', async () => {
    serveStates();

    const result = await runToolContract(censusQueryData, {
      variables: ['  '],
      geography_level: 'state',
      geography_fips: '53',
    });

    expect(result.isError).toBe(true);
    // #88: a table in group is the other way to name something to retrieve.
    expect(errorOf(result).message).toBe(
      'At least one variable code or a table in group is required.',
    );
    expect(errorOf(result).data.reason).toBe('variables_or_group_required');
    expect(textOf(result)).toContain(
      'Recovery: Pass variable codes such as `B01003_001E`, or a table ID such as `B01001` in group — census_search_variables finds both.',
    );
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// #42 — a tract scope reaches one block group
// ---------------------------------------------------------------------------------------------

describe('census_query_data scopes block groups by tract_fips', () => {
  /** King County block groups, two to a tract, answered the way the Census API scopes them. */
  const kingTracts = Array.from({ length: 40 }, (_, i) => String(100 + i * 100).padStart(6, '0'));
  const blockGroups = [...kingTracts, '007101'].flatMap((tract) => [`${tract}1`, `${tract}2`]);

  const serveBlockGroups = () => {
    routes.push({
      match: (u) => u.pathname === `${at('acs/acs5', 2024)}/variables.json`,
      respond: () => ({ variables: acsVariables }),
    });
    routes.push({
      match: (u) => u.pathname === `${at('acs/acs5', 2024)}/geography.json`,
      respond: () => ({
        fips: [
          { name: 'state', geoLevelDisplay: '040' },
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
          {
            name: 'block group',
            geoLevelDisplay: '150',
            requires: ['state', 'county', 'tract'],
            wildcard: ['county', 'tract'],
            optionalWithWCFor: 'tract',
          },
        ],
      }),
    });
    serveData('acs/acs5', 2024, (url) => {
      const header = getList(url);
      const target = url.searchParams.get('for')?.split(':')[1] ?? '*';
      const tract = /tract:(\d{6})/.exec(url.searchParams.get('in') ?? '')?.[1];
      const pick = blockGroups.filter(
        (bg) => (!tract || bg.startsWith(tract)) && (target === '*' || bg.endsWith(target)),
      );
      return [
        [...header, 'state', 'county', 'tract', 'block group'],
        ...pick.map((bg) => [
          ...header.map((h) =>
            h === 'NAME'
              ? `Block Group ${bg.slice(6)}; Census Tract ${Number(bg.slice(0, 6)) / 100}; King County; Washington`
              : bg === '0071012'
                ? '136034'
                : '1000',
          ),
          '53',
          '033',
          bg.slice(0, 6),
          bg.slice(6),
        ]),
      ];
    });
  };

  const kingBlockGroups = (overrides: Record<string, unknown> = {}) => ({
    variables: ['B19013_001E'],
    geography_level: 'block group',
    geography_fips: '2',
    parent_fips: '53',
    county_fips: '033',
    tract_fips: '007101',
    ...overrides,
  });

  it('returns the one block group a tract scope names, on both surfaces', async () => {
    serveBlockGroups();

    const result = await runToolContract(censusQueryData, kingBlockGroups());

    expect(result.isError).toBeFalsy();
    const out = paged(result);
    expect(out.rows.map((r) => r.geography_geoid)).toEqual(['530330071012']);
    expect(out.rows[0]?.variables.B19013_001E?.estimate).toBe(136034);
    expect(out.totalCount).toBe(1);
    expect(dataCalls('acs/acs5', 2024)[0]?.searchParams.get('in')).toBe(
      'state:53 county:033 tract:007101',
    );
    const text = textOf(result);
    expect(text).toContain('`530330071012`');
    expect(text).toContain('136,034');
  });

  it('returns every block group in the tract for "*"', async () => {
    serveBlockGroups();

    const out = paged(
      await runToolContract(censusQueryData, kingBlockGroups({ geography_fips: '*' })),
    );

    expect(out.rows.map((r) => r.geography_geoid)).toEqual(['530330071011', '530330071012']);
    expect(out.truncated).toBe(false);
  });

  it('answers an offset past the tract with no rows and no narrower scope to offer', async () => {
    serveBlockGroups();

    const result = await runToolContract(
      censusQueryData,
      kingBlockGroups({ geography_fips: '*', offset: 5 }),
    );

    expect(result.isError).toBeFalsy();
    const out = paged(result);
    expect(out.rows).toEqual([]);
    expect(out.totalCount).toBe(2);
    expect(out.notice).toContain('offset 5');
    expect(out.notice).toMatch(/offset below 2/);
    expect(out.notice).not.toContain('narrow the scope');
    expect(dataCalls('acs/acs5', 2024)[0]?.searchParams.get('in')).toBe(
      'state:53 county:033 tract:007101',
    );
    expect(textOf(result)).toContain('**0 geography rows**');
  });

  it.each([
    ['omitted', {}],
    ['"*"', { county_fips: '*' }],
  ])(
    'refuses a tract scope whose county_fips is %s with parent_required, before the data call',
    async (_label, county) => {
      serveBlockGroups();
      const { county_fips: _drop, ...scope } = kingBlockGroups();

      const result = await runToolContract(censusQueryData, { ...scope, ...county });

      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.data.reason).toBe('parent_required');
      expect(error.data.missingParents).toEqual(['county']);
      expect(String((error.data.recovery as { hint: string }).hint)).toContain('county_fips');
      expect(textOf(result)).toContain('county_fips');
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(0);
    },
  );

  it.each([
    ['tract', '007101'],
    ['county', '033'],
  ])('refuses tract_fips on the %s level with parent_not_accepted', async (level, fips) => {
    serveBlockGroups();

    const result = await runToolContract(
      censusQueryData,
      kingBlockGroups({
        geography_level: level,
        geography_fips: fips,
        ...(level === 'county' && { county_fips: '' }),
      }),
    );

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data.reason).toBe('parent_not_accepted');
    expect(error.data.unacceptedParents).toEqual(['tract']);
    expect(textOf(result)).toContain('Drop tract_fips');
    expect(dataCalls('acs/acs5', 2024)).toHaveLength(0);
  });

  it('names tract_fips, not the wildcard, when a single block group has no tract', async () => {
    serveBlockGroups();

    const result = await runToolContract(censusQueryData, kingBlockGroups({ tract_fips: '' }));

    const error = errorOf(result);
    expect(error.data.reason).toBe('parent_required');
    expect(error.data.missingParents).toEqual(['tract']);
    expect(textOf(result)).toContain('tract_fips');
    expect(textOf(result)).not.toContain('geography_fips to "*"');
  });

  /** Adding the tract alone would leave `county:*` under it, which the Census API refuses. */
  it('names the concrete county and the tract a single block group under a "*" county needs', async () => {
    serveBlockGroups();

    const result = await runToolContract(
      censusQueryData,
      kingBlockGroups({ county_fips: '*', tract_fips: '' }),
    );

    const error = errorOf(result);
    expect(error.data.reason).toBe('parent_required');
    expect(error.data.missingParents).toEqual(['county', 'tract']);
    expect((error.data.recovery as { hint: string }).hint).toBe(
      'To query this level, set county_fips to one 3-digit county FIPS instead of "*" (census_resolve_geography returns it as county_fips), and add tract_fips (census_resolve_geography returns it as tract_fips, and for a street address also returns the block group as block_group_fips).',
    );
    expect(dataCalls('acs/acs5', 2024)).toHaveLength(0);
  });

  it('offers tract_fips as a narrowing scope when a county-wide list is truncated', async () => {
    serveBlockGroups();

    const out = paged(
      await runToolContract(
        censusQueryData,
        kingBlockGroups({ geography_fips: '*', tract_fips: '' }),
      ),
    );

    expect(out.totalCount).toBe(blockGroups.length);
    expect(out.truncated).toBe(true);
    expect(out.notice).toContain('narrow the scope with tract_fips');
    expect(out.notice).not.toContain('county_fips');
  });

  it('never offers tract_fips once the tract is set, or while the county is open', async () => {
    serveBlockGroups();

    const statewide = paged(
      await runToolContract(
        censusQueryData,
        kingBlockGroups({ geography_fips: '*', county_fips: '*', tract_fips: '' }),
      ),
    );
    expect(statewide.notice).toContain('narrow the scope with county_fips');
    expect(statewide.notice).not.toContain('tract_fips');

    const oneTract = paged(
      await runToolContract(censusQueryData, kingBlockGroups({ geography_fips: '*', limit: 1 })),
    );
    expect(oneTract.truncated).toBe(true);
    expect(oneTract.notice).not.toContain('narrow the scope');
  });
});

// ---------------------------------------------------------------------------------------------
// #43, #52 — added datasets
// ---------------------------------------------------------------------------------------------

describe('the added datasets answer on both surfaces', () => {
  /**
   * acs/acs1/spp 2012 through 2017 label POPGROUP through POPGROUP_TTL. Requesting it is what names
   * the default the API applied when the query leaves POPGROUP unset.
   */
  it('census_query_data names the acs/acs1/spp POPGROUP default through POPGROUP_TTL (#52)', async () => {
    serveMetadata('acs/acs1/spp', 2012, {
      S0201_001E: {
        label: 'Estimate!!TOTAL NUMBER OF RACES REPORTED!!Total population',
        concept: 'SELECTED POPULATION PROFILE IN THE UNITED STATES',
        predicateType: 'int',
        group: 'S0201',
      },
      POPGROUP: {
        label: 'Race/Ethnic Group',
        required: 'default displayed',
        predicateType: 'string',
        group: 'S0201PR,S0201',
        attributes: 'POPGROUP_TTL',
      },
      GEOCOMP: {
        label: 'GEO_ID Component',
        required: 'default displayed',
        predicateType: 'string',
      },
    });
    serveData('acs/acs1/spp', 2012, () => [
      ['NAME', 'S0201_001E', 'POPGROUP_TTL', 'state'],
      ['Washington', '6897012', 'Total population', '53'],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['S0201_001E'],
      geography_level: 'state',
      geography_fips: '53',
      dataset: 'acs/acs1/spp',
      year: 2012,
    });

    expect(getList(dataCalls('acs/acs1/spp', 2012)[0])).toContain('POPGROUP_TTL');
    const [row] = structured(result).rows;
    expect(row?.variables.S0201_001E?.estimate).toBe(6897012);
    expect(row?.applied_filters).toEqual({ POPGROUP: 'Total population' });
    expect(structured(result).notice).toContain(
      'POPGROUP (Race/Ethnic Group) — the API applied "Total population"',
    );
    const text = textOf(result);
    expect(text).toContain('**Applied filter defaults:** POPGROUP = Total population');
    expect(text).toContain('6,897,012');
  });

  /** The comparison profiles publish no margins, but keep the ACS sentinel meanings. */
  it('census_query_data decodes an acs/acs1/cprofile sentinel with its ACS meaning (#52)', async () => {
    serveMetadata('acs/acs1/cprofile', 2024, {
      CP03_2020_062E: {
        label: '2020 Estimates!!Median household income (dollars)',
        concept: 'Comparative Economic Characteristics',
        predicateType: 'int',
        group: 'CP03',
      },
      GEOCOMP: {
        label: 'GEO_ID Component',
        required: 'default displayed',
        predicateType: 'string',
      },
    });
    serveData('acs/acs1/cprofile', 2024, () => [
      ['NAME', 'CP03_2020_062E', 'state'],
      ['Washington', '-888888888', '53'],
    ]);

    const result = await runToolContract(censusQueryData, {
      variables: ['CP03_2020_062E'],
      geography_level: 'state',
      geography_fips: '53',
      dataset: 'acs/acs1/cprofile',
      // The 2021–2024 vintages carry the 2020 columns; the 2025 default does not (#91).
      year: 2024,
    });

    const value = structured(result).rows[0]?.variables.CP03_2020_062E;
    expect(value).toMatchObject({
      estimate: null,
      suppressed: true,
      suppression_reason: 'Not applicable or not available',
    });
    expect(textOf(result)).toContain('Not applicable or not available');
  });
});

// ---------------------------------------------------------------------------------------------
// #54, #68 — tables that split POPGROUP groups between them
// ---------------------------------------------------------------------------------------------

/**
 * A tables-of-one-family model of dec/ddhcb and dec/ddhca, built from api.census.gov answers
 * captured on 2026-10-13. Each table publishes a group at a geography or it does not; within a
 * family a group sits in only one table there. A request is answered the way the Census answers
 * it: rows only where the first-listed table publishes the group (HTTP 204 when none), and null in
 * a later column whose table does not.
 */
interface SplitModel {
  /** Cell values by `<code>|<group>|<geography key>`; any other published cell reads 100. */
  cells: Record<string, string>;
  /** The groups each table publishes, per geography key (`us`, `53`, `53:011`). */
  publishes: Record<string, Record<string, readonly string[]>>;
}

const ddhcbWashingtonT03004 = (
  JSON.parse(
    readFileSync(new URL('../fixtures/dec-ddhcb-2020-popgroup.json', import.meta.url), 'utf8'),
  ) as { washington: { T03004_001N: string } }
).washington.T03004_001N.split(' ');

const WA_COUNTIES_WITH_1002_IN_T03004 = {
  '011': ['Clark County, Washington', '71093'],
  '033': ['King County, Washington', '240919'],
  '053': ['Pierce County, Washington', '108879'],
  '061': ['Snohomish County, Washington', '103172'],
  '063': ['Spokane County, Washington', '76863'],
} as const;

const ddhcbModel: SplitModel = {
  publishes: {
    '53': {
      T03001: ['3910'],
      T03002: ['1360'],
      T03003: ['1631'],
      T03004: ddhcbWashingtonT03004,
      T04001: ['3910'],
      T04002: ['1002'],
    },
    ...Object.fromEntries(
      Object.keys(WA_COUNTIES_WITH_1002_IN_T03004).map((county) => [
        `53:${county}`,
        { T03004: ['1002'] },
      ]),
    ),
  },
  cells: {
    'T03001_001N|3910|53': '997',
    'T03002_002N|1360|53': '1769',
    'T03003_003N|1631|53': '9491',
    'T03004_002N|1002|53': '932571',
    'T04001_001N|3910|53': '950',
    'T04002_004N|1002|53': '457109',
    'T04002_001N|1002|53': '1467827',
    ...Object.fromEntries(
      Object.entries(WA_COUNTIES_WITH_1002_IN_T03004).map(([county, [, value]]) => [
        `T03004_002N|1002|53:${county}`,
        value,
      ]),
    ),
  },
};

const ddhcaModel: SplitModel = {
  publishes: {
    us: { T01001: ['1002', '1360'], T02002: ['1360'], T02003: ['1002'] },
    '02': { T01001: ['1360'], T02002: ['1360'] },
    '06': { T01001: ['1002'], T02001: ['1002'] },
    '53': { T01001: ['1002'], T02001: ['1002'] },
  },
  cells: {
    'T02002_001N|1360|us': '133311',
    'T01001_001N|1360|us': '133311',
    'T02003_001N|1002|us': '120113090',
    'T02002_001N|1360|02': '102765',
  },
};

const GROUP_LABELS: Record<string, string> = {
  '1002': 'European alone',
  '1360': 'Alaska Native alone',
  '1631': 'Mexican',
  '3910': 'Thai alone',
};

/** Answer a data request against a model; the default POPGROUP is 1002 (European alone). */
const answerSplit =
  (model: SplitModel) =>
  (url: URL): Body => {
    const get = getList(url);
    const measures = get.filter((code) => /^T\d{5}_\d{3}N$/.test(code));
    const tableOf = (code: string) => code.split('_')[0] as string;
    const [level, fips] = (url.searchParams.get('for') ?? '').split(':') as [string, string];
    const state = url.searchParams.get('in')?.split(':')[1];
    const keys =
      level === 'us'
        ? ['us']
        : level === 'state'
          ? fips === '*'
            ? Object.keys(model.publishes).filter((key) => /^\d{2}$/.test(key))
            : fips.split(',').filter((one) => Object.hasOwn(model.publishes, one))
          : Object.keys(model.publishes).filter(
              (key) =>
                key.startsWith(`${state}:`) &&
                (fips === '*' || fips.split(',').some((one) => key === `${state}:${one}`)),
            );
    const sent = url.searchParams.getAll('POPGROUP');
    const published = (table: string, key: string) => model.publishes[key]?.[table] ?? [];
    const first = tableOf(measures[0] as string);

    const rows = keys.flatMap((key) => {
      const groups = sent.includes('*') ? published(first, key) : sent.length ? sent : ['1002'];
      return groups
        .filter((group) => published(first, key).includes(group))
        .map((group) => [
          ...get.map((code) => {
            if (code === 'NAME') return level === 'us' ? 'United States' : `Place ${key}`;
            if (code === 'GEO_ID') return `GEO${key.replace(':', '')}`;
            if (code === 'POPGROUP_LABEL') return GROUP_LABELS[group] ?? `Group ${group}`;
            return published(tableOf(code), key).includes(group)
              ? (model.cells[`${code}|${group}|${key}`] ?? '100')
              : null;
          }),
          ...(sent.length ? [group] : []),
          ...(level === 'county' ? [state, key.split(':')[1]] : [key === 'us' ? '1' : key]),
        ]);
    });
    if (rows.length === 0) return new Response(null, { status: 204 });
    const geoColumns = level === 'county' ? ['state', 'county'] : [level];
    return [[...get, ...(sent.length ? ['POPGROUP'] : []), ...geoColumns], ...rows];
  };

const popgroupDimension = (group: string) => ({
  POPGROUP: {
    label: 'Race/Ethnic Group',
    required: 'default displayed',
    predicateType: 'string',
    group,
    attributes: 'POPGROUP_LABEL',
  },
  GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
});

const ddhcbVariables = {
  T03001_001N: { label: '!!Total', predicateType: 'int', group: 'T03001' },
  T03002_002N: { label: '!!Total:!!Family households', predicateType: 'int', group: 'T03002' },
  T03003_003N: {
    label: '!!Total:!!Family households:!!Married couple family',
    predicateType: 'int',
    group: 'T03003',
  },
  T03004_002N: { label: '!!Total:!!Family households:', predicateType: 'int', group: 'T03004' },
  T04001_001N: { label: '!!Total', predicateType: 'int', group: 'T04001' },
  T04002_001N: { label: '!!Total:', predicateType: 'int', group: 'T04002' },
  T04002_004N: { label: '!!Total:!!Renter occupied', predicateType: 'int', group: 'T04002' },
  ...popgroupDimension('T03002,T03001,T04002,T04001,T03004,T03003'),
};

const ddhcaVariables = {
  T01001_001N: { label: ' !!Total', predicateType: 'int', group: 'T01001' },
  T02001_001N: { label: ' !!Total:', predicateType: 'int', group: 'T02001' },
  T02002_001N: { label: ' !!Total:', predicateType: 'int', group: 'T02002' },
  T02003_001N: { label: ' !!Total:', predicateType: 'int', group: 'T02003' },
  ...popgroupDimension('T02001,T01001,T02002,T02003'),
};

const serveDdhcb = () => {
  serveMetadata('dec/ddhcb', 2020, ddhcbVariables);
  serveData('dec/ddhcb', 2020, answerSplit(ddhcbModel));
};

const serveDdhca = () => {
  serveMetadata('dec/ddhca', 2020, ddhcaVariables);
  serveData('dec/ddhca', 2020, answerSplit(ddhcaModel));
};

const inWashington = { dataset: 'dec/ddhcb', geography_level: 'state', geography_fips: '53' };

/** The table-split guidance, recognized by the sentence every form of it carries. */
const SPLIT = /publishes a POPGROUP group in only one of/;

describe('dec/ddhcb answers the acceptance cells in WA, with no guidance on a one-cell result (#54)', () => {
  it.each([
    ['T03001_001N', '3910', 997],
    ['T03002_002N', '1360', 1769],
    ['T03003_003N', '1631', 9491],
    ['T03004_002N', '1002', 932571],
    ['T04001_001N', '3910', 950],
    ['T04002_004N', '1002', 457109],
  ])('%s for POPGROUP %s is %d', async (code, group, value) => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: [code],
      predicates: { POPGROUP: group },
    });

    expect(result.isError).toBeFalsy();
    expect(structured(result).rows[0]?.variables[code]?.estimate).toBe(value);
    expect(structured(result)).not.toHaveProperty('notice');
    expect(textOf(result)).toContain(value.toLocaleString('en-US'));
    expect(textOf(result)).not.toMatch(SPLIT);
    expect(calls.map((u) => u.pathname)).toEqual([
      '/data/2020/dec/ddhcb/geography.json',
      '/data/2020/dec/ddhcb/variables.json',
      '/data/2020/dec/ddhcb',
    ]);
  });

  /** An unset POPGROUP applies 1002, European alone — echoed, and the one value asked for. */
  it('answers T04002_001N with POPGROUP unset as European alone, 1,467,827', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['T04002_001N'],
    });

    const [row] = structured(result).rows;
    expect(row?.variables.T04002_001N?.estimate).toBe(1467827);
    expect(row?.applied_filters).toEqual({ POPGROUP: 'European alone' });
    expect(structured(result).notice).toContain('the API applied "European alone"');
    expect(structured(result).notice).not.toMatch(SPLIT);
    expect(textOf(result)).toContain('**Applied filter defaults:** POPGROUP = European alone');
  });
});

describe('dec/ddhcb results that can miss a group or geography carry the table guidance (#54)', () => {
  it('no_data on T03001_001N for 1002 names T03002, T03003, and T03004, on both surfaces', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['T03001_001N'],
      predicates: { POPGROUP: '1002' },
    });

    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'no_data' });
    const hint = (error.data.recovery as { hint: string }).hint;
    expect(hint).toMatch(SPLIT);
    expect(hint).toContain('T03002, T03003, or T03004');
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
    expect(calls).toHaveLength(3);
  });

  it('explains the null in T04002_004N when T03001_001N leads, on both surfaces', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['T03001_001N', 'T04002_004N'],
      predicates: { POPGROUP: '3910' },
    });

    const [row] = structured(result).rows;
    expect(row?.variables.T03001_001N?.estimate).toBe(997);
    expect(row?.variables.T04002_004N).toMatchObject({ estimate: null, suppressed: false });
    const notice = structured(result).notice as string;
    expect(notice).toContain('missing from T04002');
    expect(notice).toContain('T04001');
    expect(notice).toMatch(/first-listed one, T03001/);
    expect(textOf(result)).toContain(notice);
    expect(dataCalls('dec/ddhcb', 2020)).toHaveLength(1);
  });

  it('answers the reverse order with no_data and the same guidance', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['T04002_004N', 'T03001_001N'],
      predicates: { POPGROUP: '3910' },
    });

    const hint = (errorOf(result).data.recovery as { hint: string }).hint;
    expect(errorOf(result).data).toMatchObject({ reason: 'no_data' });
    expect(hint).toContain('missing from T04002');
    expect(hint).toContain('T04001');
    expect(hint).toMatch(/first-listed one, T04002/);
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
  });

  it('breaks T03004_002N out by POPGROUP "*" into 160 rows, with the guidance', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['T03004_002N'],
      predicates: { POPGROUP: '*' },
      limit: 500,
    });

    const out = structured(result);
    expect(out.rows).toHaveLength(160);
    expect(out.rows.find((r) => r.record?.POPGROUP?.code === '1002')?.variables).toMatchObject({
      T03004_002N: { estimate: 932571 },
    });
    expect(out.notice).toContain('one row per category of POPGROUP');
    expect(out.notice).toContain('missing from T03004');
    expect(out.notice).toContain('T03001, T03002, or T03003');
    // The notice quotes "*", which content[] carries escaped and reads back as written (#72).
    expect(readNotice(result)).toBe(out.notice);
    expect(dataCalls('dec/ddhcb', 2020)).toHaveLength(1);
  });

  /** WA has 39 counties; 1002 sits in T03004 in 5 of them, T03003 in 19, T03002 in 10, T03001 in 5. */
  it('ranks the 5 counties T03004 publishes 1002 in, and says the rest may sit elsewhere', async () => {
    serveDdhcb();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'dec/ddhcb',
      variables: ['T03004_002N'],
      geography_level: 'county',
      within: '53',
      predicates: { POPGROUP: '1002' },
    });

    const out = structured(result);
    expect(out.rows.map((r) => r.variables.T03004_002N?.estimate)).toEqual([
      240919, 108879, 103172, 76863, 71093,
    ]);
    expect(out.notice).toMatch(SPLIT);
    expect(out.notice).toContain('T03001, T03002, or T03003');
    expect(textOf(result)).toContain(out.notice as string);
    expect(calls.map((u) => u.pathname)).toEqual([
      '/data/2020/dec/ddhcb/geography.json',
      '/data/2020/dec/ddhcb/variables.json',
      '/data/2020/dec/ddhcb',
    ]);
  });

  it('carries the guidance on a comparison that came back empty', async () => {
    serveDdhcb();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'dec/ddhcb',
      variables: ['T03002_002N'],
      geography_level: 'county',
      within: '53',
      predicates: { POPGROUP: '1360' },
    });

    expect(errorOf(result).data).toMatchObject({ reason: 'no_data' });
    const hint = (errorOf(result).data.recovery as { hint: string }).hint;
    expect(hint).toContain('T03001, T03003, or T03004');
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
  });

  it('carries the guidance when a geographies filter matched no row', async () => {
    serveDdhcb();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'dec/ddhcb',
      variables: ['T03004_002N'],
      geography_level: 'county',
      within: '53',
      predicates: { POPGROUP: '1002' },
      geographies: ['53001'],
    });

    expect(errorOf(result).data).toMatchObject({ reason: 'no_data' });
    const hint = (errorOf(result).data.recovery as { hint: string }).hint;
    expect(hint).toContain('GEOID');
    expect(hint).toContain('T03001, T03002, or T03003');
  });
});

describe('dec/ddhca T02001–T02003 carry the same guidance (#68)', () => {
  const atUs = { dataset: 'dec/ddhca', geography_level: 'us', geography_fips: '1' };

  it('names sibling tables when a POPGROUP list on one geography is partially published', async () => {
    serveDdhca();

    const result = await runToolContract(censusQueryData, {
      dataset: 'dec/ddhca',
      geography_level: 'state',
      geography_fips: '02',
      variables: ['T02002_001N'],
      predicates: { POPGROUP: ['1360', '1002'] },
    });

    expect(structured(result).rows.map((row) => row.record?.POPGROUP?.code)).toEqual(['1360']);
    expect(structured(result).notice).toContain('T02001 or T02003');
    expect(readNotice(result)).toBe(structured(result).notice);
  });

  it('no_data on T02003_001N for 1360 names T02001 and T02002', async () => {
    serveDdhca();

    const result = await runToolContract(censusQueryData, {
      ...atUs,
      variables: ['T02003_001N'],
      predicates: { POPGROUP: '1360' },
    });

    expect(errorOf(result).data).toMatchObject({ reason: 'no_data' });
    const hint = (errorOf(result).data.recovery as { hint: string }).hint;
    expect(hint).toContain('T02001 or T02002');
    expect(hint.indexOf('T02002')).toBeLessThan(hint.indexOf('check the POPGROUP value'));
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
  });

  it('answers T02002_001N for 1360 with 133,311 and no notice', async () => {
    serveDdhca();

    const result = await runToolContract(censusQueryData, {
      ...atUs,
      variables: ['T02002_001N'],
      predicates: { POPGROUP: '1360' },
    });

    expect(structured(result).rows[0]?.variables.T02002_001N?.estimate).toBe(133311);
    expect(structured(result)).not.toHaveProperty('notice');
    expect(textOf(result)).toContain('133,311');
  });

  /** T01001 publishes every group the dataset serves: nothing about it is split. */
  it('adds nothing to a T01001_001N comparison across states (characterization)', async () => {
    serveDdhca();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'dec/ddhca',
      variables: ['T01001_001N'],
      geography_level: 'state',
      predicates: { POPGROUP: '1002' },
    });

    expect(structured(result).rows).toHaveLength(2);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('adds the guidance to a T02001_001N comparison across states', async () => {
    serveDdhca();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'dec/ddhca',
      variables: ['T02001_001N'],
      geography_level: 'state',
      predicates: { POPGROUP: '1002' },
    });

    expect(structured(result).rows).toHaveLength(2);
    expect(structured(result).notice).toContain('T02002 or T02003');
    expect(textOf(result)).toContain(structured(result).notice as string);
    expect(dataCalls('dec/ddhca', 2020)).toHaveLength(1);
  });
});

/**
 * GEO_ID and NAME are columns of every table, not tables: the Census picks the rows by the first
 * measure listed, so `GEO_ID,T03001_001N` for 1002 in WA is HTTP 204 and `GEO_ID,T03004_002N` is
 * T03004's one row (api.census.gov, 2026-10-13).
 */
describe('table-split guidance reads only measure codes as tables (#54, #68)', () => {
  it('stays off a one-cell, one-table answer that also asks for GEO_ID, on both surfaces', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['GEO_ID', 'T03004_002N'],
      predicates: { POPGROUP: '1002' },
    });

    expect(structured(result).rows[0]?.variables.T03004_002N?.estimate).toBe(932571);
    expect(structured(result)).not.toHaveProperty('notice');
    expect(textOf(result)).not.toMatch(SPLIT);
  });

  it('stays off a one-cell, one-table answer that lists NAME after the measure', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['T03004_002N', 'NAME'],
      predicates: { POPGROUP: '1002' },
    });

    expect(structured(result).rows[0]?.variables.T03004_002N?.estimate).toBe(932571);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('blames the measure table, not GEO_ID, when GEO_ID leads an empty query', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      ...inWashington,
      variables: ['GEO_ID', 'T03001_001N'],
      predicates: { POPGROUP: '1002' },
    });

    expect(errorOf(result).data).toMatchObject({ reason: 'no_data' });
    const hint = (errorOf(result).data.recovery as { hint: string }).hint;
    expect(hint).toContain('missing from T03001 may be published in T03002, T03003, or T03004');
    expect(hint).not.toContain('first-listed');
    expect(hint).not.toMatch(/\bGEO\b/);
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
  });

  it('names the first measure table on a multi-table comparison that leads with GEO_ID', async () => {
    serveDdhcb();

    const result = await runToolContract(censusCompareGeographies, {
      dataset: 'dec/ddhcb',
      variables: ['GEO_ID', 'T03004_002N', 'T04002_004N'],
      sort_by: 'T03004_002N',
      geography_level: 'county',
      within: '53',
      predicates: { POPGROUP: '1002' },
    });

    const notice = structured(result).notice as string;
    expect(notice).toMatch(/first-listed one, T03004/);
    expect(notice).not.toMatch(/\bGEO\b/);
    expect(textOf(result)).toContain(notice);
  });
});

/**
 * The Census API takes a comma-separated list in `for=` (`county:033,001`), and the tool passes
 * geography_fips through, so a list is several geographies: Adams County (001) publishes 1002 in
 * T03001, not T03004, and drops out of the rows.
 */
describe('a comma-separated geography_fips gets the table guidance (#54)', () => {
  it('names the sibling tables when a listed county has no row, on both surfaces', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      dataset: 'dec/ddhcb',
      geography_level: 'county',
      geography_fips: '033,001',
      parent_fips: '53',
      variables: ['T03004_002N'],
      predicates: { POPGROUP: '1002' },
    });

    expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['53033']);
    const notice = structured(result).notice as string;
    expect(notice).toContain('missing from T03004 may be published in T03001, T03002, or T03003');
    expect(textOf(result)).toContain(notice);
  });

  it('stays off one county named on its own (characterization)', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      dataset: 'dec/ddhcb',
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      variables: ['T03004_002N'],
      predicates: { POPGROUP: '1002' },
    });

    expect(structured(result).rows[0]?.variables.T03004_002N?.estimate).toBe(240919);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  /** #100: the list reads as one county, so it is one cell like the code on its own. */
  it('stays off one county listed twice by its GEOID', async () => {
    serveDdhcb();

    const result = await runToolContract(censusQueryData, {
      dataset: 'dec/ddhcb',
      geography_level: 'county',
      geography_fips: '53033,53033',
      variables: ['T03004_002N'],
      predicates: { POPGROUP: '1002' },
    });

    expect(structured(result).rows[0]?.variables.T03004_002N?.estimate).toBe(240919);
    expect(structured(result)).not.toHaveProperty('notice');
  });
});

// ---------------------------------------------------------------------------------------------
// #74 — a comma-separated geography_fips names the members that matched no row
// #72 — caller text quoted in a notice reads back literally from content[]
// ---------------------------------------------------------------------------------------------

/**
 * acs/acs5 2024 as api.census.gov answers a `for=` list (2026-10-29): each member trimmed, a code
 * it does not publish (99, or the unpadded 6) dropped without an error, a repeat collapsed, rows in
 * GEOID order whatever the list order, and HTTP 204 when no member matched.
 */
const LIST_STATES: Record<string, string> = {
  '02': 'Alaska',
  '06': 'California',
  '16': 'Idaho',
  '32': 'Nevada',
  '41': 'Oregon',
  '53': 'Washington',
};
const LIST_COUNTIES: Record<string, string> = {
  '033': 'King County, Washington',
  '061': 'Snohomish County, Washington',
};

const serveLists = () => {
  serveMetadata('acs/acs5', 2024, acsVariables);
  serveData('acs/acs5', 2024, (url) => {
    const get = getList(url);
    const [level, list] = (url.searchParams.get('for') ?? '').split(':') as [string, string];
    const known = level === 'state' ? LIST_STATES : LIST_COUNTIES;
    const codes =
      list === '*'
        ? Object.keys(known)
        : [...new Set(list.split(',').map((m) => m.trim()))].filter((m) => Object.hasOwn(known, m));
    if (codes.length === 0) return new Response(null, { status: 204 });
    const geo = level === 'state' ? ['state'] : ['state', 'county'];
    return [
      [...get, ...geo],
      ...codes
        .sort()
        .map((code) => [
          ...get.map((c) => (c === 'NAME' ? (known[code] as string) : '100')),
          ...(level === 'state' ? [code] : ['53', code]),
        ]),
    ];
  });
};

const listQuery = (geography_fips: string, extra: Record<string, unknown> = {}) => ({
  variables: ['B01003_001E'],
  geography_level: 'state',
  geography_fips,
  ...extra,
});

describe('a comma-separated geography_fips names the members that matched no row (#74)', () => {
  it.each([
    ['06,53', ['06', '53']],
    ['53,06', ['06', '53']],
    ['06, 53', ['06', '53']],
    ['06,06', ['06']],
  ])('%j returns %j with no notice (characterization)', async (fips, expected) => {
    serveLists();

    const result = await runToolContract(censusQueryData, listQuery(fips));

    expect(result.isError).toBeFalsy();
    expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(expected);
    expect(paged(result).totalCount).toBe(expected.length);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('returns two counties for "033,061" under parent_fips 53, with no notice (characterization)', async () => {
    serveLists();

    const result = await runToolContract(
      censusQueryData,
      listQuery('033,061', { geography_level: 'county', parent_fips: '53' }),
    );

    expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['53033', '53061']);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it.each(['06', '*'])('%j behaves as before, with no notice (characterization)', async (fips) => {
    serveLists();

    const result = await runToolContract(censusQueryData, listQuery(fips));

    expect(result.isError).toBeFalsy();
    expect(structured(result).rows.length).toBe(fips === '*' ? 6 : 1);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it.each([
    ['06,99', '99'],
    ['06,6', '6'],
    ['06,99,99', '99'],
  ])('%j returns California and names %j on both surfaces', async (fips, missing) => {
    serveLists();

    const result = await runToolContract(censusQueryData, listQuery(fips));

    expect(structured(result).rows.map((r) => r.geography_name)).toEqual(['California']);
    expect(paged(result).totalCount).toBe(1);
    const notice = structured(result).notice as string;
    expect(notice).toContain(`No row came back for 1 of the 2 geography_fips codes: ${missing}.`);
    expect(notice).toContain('the codes that did come back, such as "06".');
    expect(readNotice(result)).toBe(notice);
  });

  /** The width a code needs is the level's, shown by a code that matched, not a fixed table. */
  it('shows a code that matched at the level queried as the one to check against', async () => {
    serveLists();

    const result = await runToolContract(
      censusQueryData,
      listQuery('033,61', { geography_level: 'county', parent_fips: '53' }),
    );

    expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['53033']);
    const notice = structured(result).notice as string;
    expect(notice).toContain('No row came back for 1 of the 2 geography_fips codes: 61.');
    expect(notice).toContain(
      'the codes that did come back, such as "033" or its full GEOID "53033".',
    );
    expect(notice).not.toContain('a state is 2 digits');
  });

  /** The paging notice and the unmatched-code notice describe the same response; both survive. */
  it('judges the members against every matched row, not the page', async () => {
    serveLists();

    const result = await runToolContract(
      censusQueryData,
      listQuery('53,06,41,16,99', { limit: 2 }),
    );

    expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['06', '16']);
    expect(paged(result).totalCount).toBe(4);
    const notice = structured(result).notice as string;
    expect(notice).toContain('No row came back for 1 of the 5 geography_fips codes: 99.');
    expect(notice).toContain('Rows 1–2 of 4');
    expect(readNotice(result)).toBe(notice);
  });

  it('pages a list with no unmatched member and adds no unmatched notice (characterization)', async () => {
    serveLists();

    const result = await runToolContract(
      censusQueryData,
      listQuery('53,06,41,16,32', { limit: 2, offset: 2 }),
    );

    expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['32', '41']);
    expect(paged(result).totalCount).toBe(5);
    const notice = structured(result).notice as string;
    expect(notice).toContain('Rows 3–4 of 5');
    expect(notice).not.toContain('geography_fips codes');
  });

  /**
   * A list member holding anything but a code never reaches a notice — api.census.gov answers
   * `state:06,_9_` with HTTP 400 — so the read-back runs on the other quoted text the notice
   * carries: the label of the default the API applied to an unset dimension, an upstream string.
   */
  it('quotes an applied-default label literally in content[] and raw in structuredContent (#72)', async () => {
    const label = 'Total *for* `all` [sectors](x)';
    serveMetadata('cbp', 2023, {
      ESTAB: { label: 'Number of establishments', predicateType: 'int' },
      NAICS2017: {
        label: '2017 NAICS code',
        required: 'default displayed',
        predicateType: 'string',
        attributes: 'NAICS2017_LABEL',
      },
    });
    serveData('cbp', 2023, (url) => {
      const get = getList(url);
      return [
        [...get, 'state'],
        [...get.map((c) => (c === 'NAME' ? 'Washington' : c === 'ESTAB' ? '5' : label)), '53'],
      ];
    });

    const result = await runToolContract(
      censusQueryData,
      listQuery('53', { dataset: 'cbp', variables: ['ESTAB'] }),
    );

    const notice = structured(result).notice as string;
    expect(notice).toContain(`"${label}"`);
    expect(readNotice(result)).toBe(notice);
  });

  /** WA publishes 1360 (Alaska Native alone) in no T02 sex-by-age table; Alaska does in T02002. */
  it('names 53 for dec/ddhca T02002_001N under 1360 and keeps the table guidance', async () => {
    serveDdhca();

    const result = await runToolContract(censusQueryData, {
      dataset: 'dec/ddhca',
      variables: ['T02002_001N'],
      geography_level: 'state',
      geography_fips: '02,53',
      predicates: { POPGROUP: '1360' },
    });

    const [row] = structured(result).rows;
    expect(structured(result).rows).toHaveLength(1);
    expect(row?.geography_geoid).toBe('02');
    expect(row?.variables.T02002_001N?.estimate).toBe(102765);
    const notice = structured(result).notice as string;
    expect(notice).toContain('No row came back for 1 of the 2 geography_fips codes: 53.');
    expect(notice).toMatch(SPLIT);
    expect(notice).toContain('T02001 or T02003');
    // The missing code first, then where its group may sit instead.
    expect(notice.indexOf('geography_fips codes: 53.')).toBeLessThan(notice.search(SPLIT));
    expect(readNotice(result)).toBe(notice);
    expect(textOf(result)).toContain('102,765');
  });
});

describe('census_compare_geographies quotes unmatched geographies literally (#72)', () => {
  it('reads the unmatched entry back from content[] exactly as structuredContent holds it', async () => {
    serveLists();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'county',
      within: '53',
      geographies: ['53033', '*x* `y` [z](w)'],
      limit: 2,
    });

    expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['53033']);
    const notice = structured(result).notice as string;
    expect(notice).toContain('requested geographies: "*x* `y` [z](w)".');
    expect(readNotice(result)).toBe(notice);
  });
});

// ---------------------------------------------------------------------------------------------
// #32 — dataset-code case and shorthand
// ---------------------------------------------------------------------------------------------

describe('a dataset code resolves regardless of case, padding, or a bare acs5/acs1', () => {
  const serveWashington = () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B19013_001E', 'state'],
      ['Washington', '103748', '53'],
    ]);
  };

  const enrichmentOf = (result: { structuredContent?: unknown }) =>
    result.structuredContent as { dataset?: string; year?: number };

  it.each(['acs5', 'ACS5', 'ACS/ACS5', ' acs5 '])(
    'census_query_data resolves %j to acs/acs5 and echoes the canonical code',
    async (dataset) => {
      serveWashington();

      const result = await runToolContract(censusQueryData, {
        variables: ['B19013_001E'],
        geography_level: 'state',
        geography_fips: '53',
        dataset,
      });

      expect(result.isError).toBeFalsy();
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
      expect(enrichmentOf(result)).toMatchObject({ dataset: 'acs/acs5', year: 2024 });
      expect(textOf(result)).toContain('acs/acs5');
    },
  );

  it.each(['acs5', 'ACS5', 'ACS/ACS5', ' acs5 '])(
    'census_compare_geographies resolves %j to acs/acs5 and echoes the canonical code',
    async (dataset) => {
      serveWashington();

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B19013_001E'],
        geography_level: 'state',
        dataset,
      });

      expect(result.isError).toBeFalsy();
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
      expect(enrichmentOf(result)).toMatchObject({ dataset: 'acs/acs5', year: 2024 });
    },
  );

  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, {}],
  ] as const)(
    '%s names both profile datasets for a bare "profile", before any request',
    async (_name, definition, scope) => {
      const result = await runToolContract(
        definition as typeof censusQueryData,
        {
          variables: ['B19013_001E'],
          geography_level: 'state',
          dataset: 'profile',
          ...scope,
        } as never,
      );

      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data).toMatchObject({ reason: 'dataset_not_found' });
      const text = textOf(result);
      expect(text).toContain('acs/acs5/profile');
      expect(text).toContain('acs/acs1/profile');
      expect(calls).toHaveLength(0);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// census_list_geographies and the data tools count the same levels
// ---------------------------------------------------------------------------------------------

describe('census_list_geographies and the data tools give one level count per dataset-year', () => {
  const listGeographies = allToolDefinitions.find((d) => d.name === 'census_list_geographies');

  /**
   * 13 levels in 16 entries: geography.json lists a level once per parent hierarchy it is
   * published under, as acs/acs5 2024 lists county five times (65 entries, 43 levels).
   */
  const serveRepeatedLevels = () => {
    routes.unshift({
      match: (u) => u.pathname === '/data/2024/acs/acs5/geography.json',
      respond: () => ({
        fips: [
          { name: 'us', geoLevelDisplay: '010' },
          { name: 'state', geoLevelDisplay: '040' },
          { name: 'county', geoLevelDisplay: '050', requires: ['state'] },
          ...[['combined statistical area'], ['urban area'], ['state', 'place']].map(
            (requires) => ({ name: 'county', geoLevelDisplay: '050', requires }),
          ),
          ...Array.from({ length: 10 }, (_, i) => ({
            name: `level ${i}`,
            geoLevelDisplay: `9${i}`,
          })),
        ],
      }),
    });
    serveMetadata('acs/acs5', 2024, acsVariables);
  };

  it('census_list_geographies counts distinct levels and names the extra hierarchy entries', async () => {
    serveRepeatedLevels();

    const result = await runToolContract(
      listGeographies as never,
      { dataset: 'acs/acs5' } as never,
    );

    const out = result.structuredContent as {
      geography_levels: Array<{ geography_level: string }>;
      totalLevels: number;
    };
    expect(out.geography_levels).toHaveLength(16);
    expect(out.totalLevels).toBe(13);
    const text = textOf(result);
    expect(text).toContain('**13 levels available**');
    expect(text).toContain('16 entries');
  });

  it('lists entries with no note when no level repeats', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);

    const result = await runToolContract(
      listGeographies as never,
      { dataset: 'acs/acs5' } as never,
    );

    expect((result.structuredContent as { totalLevels: number }).totalLevels).toBe(4);
    expect(textOf(result)).toContain('**4 levels available**\n');
    expect(textOf(result)).not.toContain('entries');
  });

  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, {}],
  ] as const)(
    '%s refuses an unknown level with the same count',
    async (_name, definition, scope) => {
      serveRepeatedLevels();

      const result = await runToolContract(
        definition as typeof censusQueryData,
        { variables: ['B01003_001E'], geography_level: 'bogus', ...scope } as never,
      );

      const error = errorOf(result);
      expect(error.data).toMatchObject({ reason: 'geography_not_supported' });
      expect(error.message).toBe(
        'Geography level "bogus" does not exist in acs/acs5 (2024). It publishes 13 geography levels.',
      );
      expect(error.data.availableLevels).toHaveLength(13);
    },
  );

  /**
   * #129: the year is checked against the catalog before the request, as every other dataset+year
   * tool checks it. The 404 stays routed so a request that did go out would be answered and seen.
   */
  it('census_list_geographies names the years a dataset serves without requesting geography.json for one it does not', async () => {
    routes.push({
      match: (u) => u.pathname === '/data/1999/acs/acs5/geography.json',
      respond: () => new Response('Not Found', { status: 404 }),
    });

    const result = await runToolContract(
      listGeographies as never,
      { dataset: 'acs/acs5', year: 1999 } as never,
    );

    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe('acs/acs5 cannot be queried for 1999.');
    expect(error.data).toMatchObject({
      reason: 'year_not_available',
      dataset: 'acs/acs5',
      year: 1999,
      availableYears: expect.arrayContaining([2009, 2024]),
      recovery: { hint: 'Retry with a year this dataset serves: 2009-2024.' },
    });
    const text = textOf(result);
    expect(text).toContain('Error: acs/acs5 cannot be queried for 1999.');
    expect(text).toContain('Recovery: Retry with a year this dataset serves: 2009-2024.');
    expect(calls.filter((u) => u.pathname.endsWith('/geography.json'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// #206 — a level named by an alias or a plural
// ---------------------------------------------------------------------------------------------

describe('geography_level reads common names and plurals as the published level (#206)', () => {
  const METRO = 'metropolitan statistical area/micropolitan statistical area';
  const ZCTA = 'zip code tabulation area';
  const withinState = { requires: ['state'], wildcard: ['state'], optionalWithWCFor: 'state' };
  const base = { variables: ['B01003_001E'], dataset: 'acs/acs5' };

  /** Levels as acs/acs5 writes them: the ZCTA level sits within a state on 2015 and alone on 2024. */
  const serveLevels = (dataset: string, year: number, zip: Record<string, unknown>) => {
    routes.unshift({
      match: (u) => u.pathname === `${at(dataset, year)}/geography.json`,
      respond: () => ({
        fips: [
          { name: 'us', geoLevelDisplay: '010' },
          { name: 'state', geoLevelDisplay: '040' },
          { name: 'county', geoLevelDisplay: '050', ...withinState },
          { name: METRO, geoLevelDisplay: '310' },
          zip,
        ],
      }),
    });
    serveMetadata(dataset, year, acsVariables);
  };
  const metadataCalls = () => calls.filter((u) => u.pathname.endsWith('/geography.json'));
  const hintOf = (result: { structuredContent?: unknown }) =>
    (errorOf(result).data.recovery as { hint: string }).hint;

  it('census_query_data answers zcta, naming the level read, for one geography.json request', async () => {
    serveLevels('acs/acs5', 2024, { name: ZCTA, geoLevelDisplay: '860' });
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B01003_001E', ZCTA],
      ['ZCTA5 98101', '17153', '98101'],
    ]);

    const result = await runToolContract(censusQueryData, {
      ...base,
      year: 2024,
      geography_level: 'zcta',
      geography_fips: '98101',
    });

    expect(dataCalls('acs/acs5', 2024)[0]?.searchParams.get('for')).toBe(`${ZCTA}:98101`);
    expect(metadataCalls()).toHaveLength(1);
    expect(structured(result).rows[0]?.variables.B01003_001E?.estimate).toBe(17153);
    const notice = 'geography_level "zcta" was read as "zip code tabulation area".';
    expect(structured(result).notice).toBe(notice);
    expect(readNotice(result)).toBe(notice);
  });

  it('census_compare_geographies ranks msa and says micropolitan areas are included', async () => {
    serveLevels('acs/acs5', 2024, { name: ZCTA, geoLevelDisplay: '860' });
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B01003_001E', METRO],
      ['Aberdeen, SD Micro Area', '41925', '10100'],
      ['Abilene, TX Metro Area', '180408', '10180'],
    ]);

    const result = await runToolContract(censusCompareGeographies, {
      ...base,
      year: 2024,
      geography_level: 'msa',
    });

    expect(dataCalls('acs/acs5', 2024)[0]?.searchParams.get('for')).toBe(`${METRO}:*`);
    expect(metadataCalls()).toHaveLength(1);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['10180', '10100']);
    const notice = `geography_level "msa" was read as "${METRO}", so micropolitan areas are included where acs/acs5 publishes them.`;
    expect(structured(result).notice).toBe(notice);
    expect(readNotice(result)).toBe(notice);
  });

  it('reads a full GEOID under a plural level, once per year, with one shared notice', async () => {
    for (const year of [2023, 2024]) {
      serveLevels('acs/acs5', year, { name: ZCTA, geoLevelDisplay: '860' });
      serveData('acs/acs5', year, () => [
        ['NAME', 'B01003_001E', 'state', 'county'],
        ['King County, Washington', '2287171', '53', '033'],
      ]);
    }

    const result = await runToolContract(censusQueryData, {
      ...base,
      years: [2023, 2024],
      geography_level: 'Counties',
      geography_fips: '53033',
    });

    const [call] = dataCalls('acs/acs5', 2024);
    expect(call?.searchParams.get('for')).toBe('county:033');
    expect(call?.searchParams.get('in')).toBe('state:53');
    expect(structured(result).rows).toHaveLength(2);
    expect(structured(result).notice).toBe(
      '2023-2024: geography_level "Counties" was read as "county".',
    );
  });

  it('names the published level in an error after the level is read', async () => {
    serveLevels('acs/acs5', 2015, { name: ZCTA, geoLevelDisplay: '860', ...withinState });

    const result = await runToolContract(censusQueryData, {
      ...base,
      year: 2015,
      geography_level: 'zcta',
      geography_fips: '98101',
    });

    const error = errorOf(result);
    expect(error.message).toBe(
      'Geography level "zip code tabulation area" in acs/acs5 (2015) must be scoped by state.',
    );
    expect(error.data).toMatchObject({ reason: 'parent_required', geographyLevel: ZCTA });
    expect(dataCalls('acs/acs5', 2015)).toEqual([]);
  });

  it.each([
    ['census_query_data', censusQueryData, { geography_fips: '98101' }],
    ['census_compare_geographies', censusCompareGeographies, {}],
  ] as const)(
    '%s names the one ZIP level a vintage publishes in place of reading the other',
    async (_name, definition, scope) => {
      serveLevels('acs/acs5', 2024, { name: ZCTA, geoLevelDisplay: '860' });
      serveLevels('cbp', 2023, { name: 'zip code', geoLevelDisplay: '861' });
      const run = (dataset: string, year: number, geography_level: string) =>
        runToolContract(
          definition as typeof censusQueryData,
          { ...base, dataset, year, geography_level, ...scope } as never,
        );

      for (const [dataset, year, asked, published] of [
        ['acs/acs5', 2024, 'zip', ZCTA],
        ['acs/acs5', 2024, 'zip codes', ZCTA],
        ['cbp', 2023, 'zcta', 'zip code'],
        ['cbp', 2023, ZCTA, 'zip code'],
      ] as const) {
        const result = await run(dataset, year, asked);
        const error = errorOf(result);
        expect(error.data).toMatchObject({
          reason: 'geography_not_supported',
          geographyLevel: asked,
        });
        const hint = `${dataset} (${year}) publishes "${published}" instead, which is a different unit. Set geography_level to it if that unit answers the question.`;
        expect(hintOf(result)).toBe(hint);
        expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hint}`);
        expect(dataCalls(dataset, year)).toEqual([]);
      }
    },
  );

  it.each(['city', 'town', 'school district'])(
    'refuses %s, which could name several levels',
    async (geography_level) => {
      serveLevels('acs/acs5', 2024, { name: ZCTA, geoLevelDisplay: '860' });
      const result = await runToolContract(censusQueryData, {
        ...base,
        year: 2024,
        geography_level,
        geography_fips: '*',
      });
      expect(errorOf(result).data.reason).toBe('geography_not_supported');
      expect(hintOf(result)).toContain('census_list_geographies');
    },
  );

  it('still refuses a level beside ucgid, alias or not', async () => {
    const result = await runToolContract(censusQueryData, {
      ...base,
      year: 2024,
      geography_level: 'counties',
      ucgid: 'pseudo(310M700US42660$0500000)',
    });
    expect(errorOf(result).data.reason).toBe('ucgid_scope_conflict');
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// #70 — a level geography.json lists under several hierarchies
// ---------------------------------------------------------------------------------------------

describe('a level listed under several hierarchies runs when any of them accepts the call (#70)', () => {
  const NECTA = 'new england city and town area';
  const NECTA_PART = 'new england city and town area (or part)';
  const AIANNH_PART = 'american indian area/alaska native area/hawaiian home land (or part)';

  /** The dec/dhc 2020 entries for these levels, in the order geography.json publishes them. */
  const serveDhc = () => {
    routes.push(
      {
        match: (u) => u.pathname === '/data/2020/dec/dhc/variables.json',
        respond: () => ({
          variables: {
            P1_001N: { label: ' !!Total', concept: 'Total Population', predicateType: 'int' },
          },
        }),
      },
      {
        match: (u) => u.pathname === '/data/2020/dec/dhc/geography.json',
        respond: () => ({
          fips: [
            { name: 'state', geoLevelDisplay: '040' },
            { name: AIANNH_PART, geoLevelDisplay: '144', requires: ['state', 'county', 'tract'] },
            {
              name: AIANNH_PART,
              geoLevelDisplay: '154',
              requires: ['state', 'county', 'tract', 'block group'],
            },
            { name: AIANNH_PART, geoLevelDisplay: '280', requires: ['state'] },
            {
              name: NECTA,
              geoLevelDisplay: '337',
              requires: ['combined new england city and town area'],
            },
            {
              name: NECTA_PART,
              geoLevelDisplay: '346',
              requires: ['state', 'combined new england city and town area (or part)'],
            },
            { name: NECTA, geoLevelDisplay: '350' },
            { name: NECTA_PART, geoLevelDisplay: '360', requires: ['state'] },
          ],
        }),
      },
    );
    // Three geographies at whatever level was asked for, under whatever state scoped it.
    serveData('dec/dhc', 2020, (url) => {
      const level = (url.searchParams.get('for') ?? '').split(':')[0] as string;
      const state = url.searchParams.get('in')?.match(/state:(\d+)/)?.[1];
      const geo = state ? ['state', level] : [level];
      return [
        [...getList(url), ...geo],
        ...['70450', '71650', '72400'].map((code, i) => [
          `Area ${code}`,
          String(5_064_479 - i * 1000),
          ...(state ? [state] : []),
          code,
        ]),
      ];
    });
  };

  const dhc = { variables: ['P1_001N'], dataset: 'dec/dhc', year: 2020 };
  const query = (input: Record<string, unknown>) =>
    runToolContract(censusQueryData, { ...dhc, geography_fips: '*', ...input } as never);
  const compare = (input: Record<string, unknown>) =>
    runToolContract(censusCompareGeographies, { ...dhc, ...input } as never);
  const hintOf = (result: { structuredContent?: unknown }) =>
    (errorOf(result).data.recovery as { hint: string }).hint;

  beforeEach(serveDhc);

  it('census_query_data lists a NECTA nationally — the entry that names no parent', async () => {
    const result = await query({ geography_level: NECTA });

    expect(result.isError).toBeFalsy();
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual([
      '70450',
      '71650',
      '72400',
    ]);
    expect(structured(result).rows[0]?.variables.P1_001N?.estimate).toBe(5_064_479);
    expect(textOf(result)).toContain('Area 70450');
    const [request] = dataCalls('dec/dhc', 2020);
    expect(request?.searchParams.get('for')).toBe(`${NECTA}:*`);
    expect(request?.searchParams.has('in')).toBe(false);
  });

  /**
   * The scopes the paging notice offers come from the entry that accepted the call. The first
   * AIANNH (or part) entry names county and tract as well; offering them would send the next call
   * into a hierarchy this one never ran in.
   */
  it('census_query_data pages an AIANNH (or part) query with the accepting entry’s scopes', async () => {
    const result = await query({ geography_level: AIANNH_PART, parent_fips: '04', limit: 1 });

    expect(result.isError).toBeFalsy();
    const out = structured(result);
    expect(out.rows.map((row) => row.geography_geoid)).toEqual(['0470450']);
    expect(out.notice).toContain('Rows 1–1 of 3');
    expect(out.notice).not.toContain('narrow the scope');
    expect(textOf(result)).toContain('Rows 1–1 of 3');
    expect(dataCalls('dec/dhc', 2020)[0]?.searchParams.get('in')).toBe('state:04');
  });

  it('census_compare_geographies ranks NECTA (or part) within a state', async () => {
    const result = await compare({ geography_level: NECTA_PART, within: '25' });

    expect(result.isError).toBeFalsy();
    expect(structured(result).rows.map((row) => [row.rank, row.geography_geoid])).toEqual([
      [1, '2570450'],
      [2, '2571650'],
      [3, '2572400'],
    ]);
    expect(textOf(result)).toContain('Area 70450');
  });

  it('a state scope on a NECTA is the parent to drop, not a CNECTA to add', async () => {
    const result = await query({ geography_level: NECTA, parent_fips: '25' });

    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'parent_not_accepted',
      unacceptedParents: ['state'],
      acceptedParents: [],
    });
    expect(hintOf(result)).toContain('Drop parent_fips');
    expect(textOf(result)).toContain('Recovery: Drop parent_fips');
    expect(dataCalls('dec/dhc', 2020)).toHaveLength(0);
  });

  it('a NECTA (or part) with no parent needs the state alone', async () => {
    const result = await query({ geography_level: NECTA_PART });

    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'parent_required', missingParents: ['state'] });
    expect(error.message).not.toContain('combined');
    expect(hintOf(result)).toContain('add parent_fips');
    expect(dataCalls('dec/dhc', 2020)).toHaveLength(0);
  });

  it('an AIANNH (or part) with no parent needs the state alone', async () => {
    const result = await compare({ geography_level: AIANNH_PART });

    expect(errorOf(result).data).toMatchObject({
      reason: 'parent_required',
      missingParents: ['state'],
    });
    expect(hintOf(result)).toContain('add within');
  });

  /**
   * Reachability is per tool. Under a state and county, census_query_data can add the tract the
   * first entry needs; census_compare_geographies has no tract input, so its one move is dropping
   * the county to reach the state-only entry.
   */
  it('a state and county on AIANNH (or part) is a tract to add or a county to drop, by tool', async () => {
    const queried = await query({
      geography_level: AIANNH_PART,
      parent_fips: '04',
      county_fips: '001',
    });
    expect(errorOf(queried).data).toMatchObject({
      reason: 'parent_required',
      missingParents: ['tract'],
    });
    expect(hintOf(queried)).toContain('add tract_fips');

    const compared = await compare({
      geography_level: AIANNH_PART,
      within: '04',
      within_county: '001',
    });
    expect(errorOf(compared).data).toMatchObject({
      reason: 'parent_not_accepted',
      unacceptedParents: ['county'],
      acceptedParents: ['state'],
    });
    expect(hintOf(compared)).toContain('Drop within_county');
    expect(textOf(compared)).toContain('Recovery: Drop within_county');
    // within stays, so the comparison keeps its state scope rather than running unscoped.
    expect(hintOf(compared)).toContain(
      'it sits within state only, so the comparison needs no other scope.',
    );
  });

  /**
   * The state-only NECTA (or part) entry needs a state added and does not take the county, so the
   * one error names both changes, and making them is the whole fix.
   */
  it('census_query_data names the parent to add and the one to drop in one error', async () => {
    const result = await query({ geography_level: NECTA_PART, county_fips: '009' });

    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'parent_required',
      missingParents: ['state'],
      unacceptedParents: ['county'],
    });
    expect(error.message).toBe(
      `Geography level "${NECTA_PART}" in dec/dhc (2020) must be scoped by state, and does not accept county as a parent.`,
    );
    expect(hintOf(result)).toBe(
      'To query this level, add parent_fips (census_resolve_geography returns it as state_fips), and drop county_fips.',
    );
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hintOf(result)}`);
    expect(dataCalls('dec/dhc', 2020)).toHaveLength(0);

    const retried = await query({ geography_level: NECTA_PART, parent_fips: '25' });
    expect(retried.isError).toBeFalsy();
    expect(structured(retried).rows).toHaveLength(3);
  });

  it('census_compare_geographies names within to add and within_county to drop', async () => {
    const result = await compare({ geography_level: NECTA_PART, within_county: '009' });

    expect(errorOf(result).data).toMatchObject({
      reason: 'parent_required',
      missingParents: ['state'],
      unacceptedParents: ['county'],
    });
    expect(hintOf(result)).toBe(
      'To compare at this level, add within (census_resolve_geography returns it as state_fips), and drop within_county.',
    );
    expect(readParagraphs(textOf(result))).toContain(`Recovery: ${hintOf(result)}`);

    const retried = await compare({ geography_level: NECTA_PART, within: '25' });
    expect(retried.isError).toBeFalsy();
  });
});

describe('a "*" parent the level does not wildcard is refused before the data request (#77)', () => {
  const serveAcs = () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    routes.push({
      match: (u) => u.pathname === '/data/2024/acs/acs5/groups.json',
      respond: () => ({ groups: [] }),
    });
    serveData('acs/acs5', 2024, (url) => [
      [...getList(url), 'state', 'county'],
      ...['01', '02'].map((state) => [
        ...getList(url).map((h) => (h === 'NAME' ? `County in ${state}` : '100')),
        state,
        '001',
      ]),
    ]);
  };
  const base = { variables: ['B01003_001E'], dataset: 'acs/acs5', year: 2024 };
  const hintOf = (result: { structuredContent?: unknown }) =>
    (errorOf(result).data.recovery as { hint: string }).hint;

  beforeEach(serveAcs);

  it('census_query_data names the state to send in place of "*" on a tract query', async () => {
    const result = await runToolContract(censusQueryData, {
      ...base,
      geography_level: 'tract',
      geography_fips: '*',
      parent_fips: '*',
      county_fips: '*',
    } as never);

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'parent_required', missingParents: ['state'] });
    expect(error.message).toBe(
      'Geography level "tract" in acs/acs5 (2024) must be scoped by state; "*" does not stand in for state here.',
    );
    expect(hintOf(result)).toBe(
      'To query this level, set parent_fips to one 2-digit state FIPS instead of "*" (census_resolve_geography returns it as state_fips).',
    );
    expect(readParagraphs(textOf(result))).toEqual(
      expect.arrayContaining([`Error: ${error.message}`, `Recovery: ${hintOf(result)}`]),
    );
    expect(dataCalls('acs/acs5', 2024)).toHaveLength(0);
  });

  it('census_compare_geographies names the state to send in place of "*" on a tract comparison', async () => {
    const result = await runToolContract(censusCompareGeographies, {
      ...base,
      geography_level: 'tract',
      within: '*',
    } as never);

    expect(result.isError).toBe(true);
    expect(errorOf(result).data).toMatchObject({
      reason: 'parent_required',
      missingParents: ['state'],
    });
    expect(hintOf(result)).toContain('set within to one 2-digit state FIPS instead of "*"');
    expect(textOf(result)).toContain('Recovery: To compare at this level, set within to one');
    expect(dataCalls('acs/acs5', 2024)).toHaveLength(0);
  });

  /** county lists state under `wildcard`, so `in=state:*` is a request the Census API answers. */
  it.each([
    [
      'census_query_data',
      () =>
        runToolContract(censusQueryData, {
          ...base,
          geography_level: 'county',
          geography_fips: '*',
          parent_fips: '*',
        } as never),
    ],
    [
      'census_compare_geographies',
      () =>
        runToolContract(censusCompareGeographies, {
          ...base,
          geography_level: 'county',
          within: '*',
        } as never),
    ],
  ])('%s still sends a "*" state on a county query (characterization)', async (_tool, call) => {
    const result = await call();

    expect(result.isError).toBeFalsy();
    expect(
      structured(result)
        .rows.map((row) => row.geography_geoid)
        .sort(),
    ).toEqual(['01001', '02001']);
    expect(dataCalls('acs/acs5', 2024)[0]?.searchParams.get('in')).toBe('state:*');
  });
});

describe('keyed calls share one upstream budget (#79)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Successful metadata remains useful even when it consumes most of the call budget. */
  const slowMetadata = (data: Body) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(url);
        const delayMs = url.pathname.endsWith('geography.json') ? 9_000 : 29_000;
        const metadata = url.pathname.endsWith('geography.json')
          ? { fips: [{ name: 'state', geoLevelDisplay: '040' }] }
          : { variables: acsVariables };
        if (url.pathname.endsWith('.json')) {
          return new Promise<Response>((resolve) =>
            setTimeout(() => resolve(new Response(JSON.stringify(metadata))), delayMs),
          );
        }
        if (data === HANG)
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        return Promise.resolve(new Response(JSON.stringify(data)));
      }),
    );
  };
  const input = { variables: ['B19013_001E'], geography_level: 'state', geography_fips: '53' };

  it('slow successful metadata still produces the same answer (characterization)', async () => {
    slowMetadata([
      ['NAME', 'B19013_001E', 'state'],
      ['Washington', '103748', '53'],
    ]);
    const pending = runToolContract(censusQueryData, input);
    await vi.advanceTimersByTimeAsync(38_000);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(structured(result).rows[0]?.geography_name).toBe('Washington');
    expect(textOf(result)).toContain('Washington');
    expect(calls).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the data request gets only the time left after metadata', async () => {
    slowMetadata(HANG);
    let settled = false;
    const pending = runToolContract(censusQueryData, input).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(50_000);
    const atDeadline = settled;
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(atDeadline).toBe(true);
    expect(result.isError).toBe(true);
    expect(errorOf(result).data).toMatchObject({ reason: 'upstream_error', retryable: true });
    const hint = (errorOf(result).data.recovery as { hint: string }).hint;
    expect(textOf(result)).toContain(hint);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['query', censusQueryData, input],
    ['compare', censusCompareGeographies, { variables: ['B19013_001E'], geography_level: 'state' }],
    ['predicate', censusListPredicateValues, { dataset: 'cbp', year: 2023, predicate: 'EMPSZES' }],
  ] as const)(
    '%s caps cold variables metadata on both error surfaces',
    async (_name, definition, args) => {
      serveMetadata('acs/acs5', 2024, acsVariables);
      routes.unshift({ match: (u) => u.pathname.endsWith('variables.json'), respond: () => HANG });
      let settled = false;
      const pending = runToolContract(definition as never, args as never).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(50_000);
      const atDeadline = settled;
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(atDeadline).toBe(true);
      const error = errorOf(result);
      expect(['upstream_error', 'variables_unavailable']).toContain(error.data.reason);
      expect(error.data.retryable).toBe(true);
      expect(textOf(result)).toContain((error.data.recovery as { hint: string }).hint);
      expect(textOf(result)).toContain(`reason ${error.data.reason}`);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['headers', 'body', 'backoff'] as const)(
    'caller cancellation during metadata %s remains cancellation',
    async (stage) => {
      const controller = new AbortController();
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          calls.push(new URL(String(url)));
          if (String(url).endsWith('geography.json'))
            return Promise.resolve(
              new Response(JSON.stringify({ fips: [{ name: 'state', geoLevelDisplay: '040' }] })),
            );
          if (stage === 'backoff') return Promise.reject(new TypeError('connection refused'));
          if (stage === 'body')
            return Promise.resolve(
              new Response(
                new ReadableStream({
                  start(stream) {
                    init?.signal?.addEventListener(
                      'abort',
                      () => stream.error(init.signal?.reason),
                      { once: true },
                    );
                  },
                }),
              ),
            );
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        }),
      );
      const pending = runToolContract(censusQueryData, input, {
        context: { signal: controller.signal },
      });
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(errorOf(result).data?.reason).toBeUndefined();
      expect(textOf(result)).not.toContain('Recovery:');
      expect(textOf(result)).toContain(errorOf(result).message);
      expect(calls).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('exhausted transport failures carry reason and recovery on both surfaces', async () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => {
      throw new TypeError('connection reset');
    });
    const pending = runToolContract(censusQueryData, input);
    await vi.runAllTimersAsync();
    const result = await pending;
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'upstream_error',
      retryable: true,
      retryAttempts: 4,
    });
    expect(textOf(result)).toContain((error.data.recovery as { hint: string }).hint);
    expect(textOf(result)).toContain('reason upstream_error');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a sibling-enrichment hang cannot outlive the call or replace variable_not_found', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(url);
        if (url.pathname.includes('/variables/'))
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        const delayMs = url.pathname.endsWith('geography.json')
          ? 9_000
          : url.pathname.endsWith('variables.json')
            ? 29_000
            : 11_000;
        const body = url.pathname.endsWith('geography.json')
          ? { fips: [{ name: 'state', geoLevelDisplay: '040' }] }
          : { variables: acsVariables };
        return new Promise<Response>((resolve) =>
          setTimeout(
            () =>
              resolve(
                url.pathname.endsWith('.json')
                  ? new Response(JSON.stringify(body))
                  : new Response("error: unknown variable 'S1701_C03_001E'", { status: 400 }),
              ),
            delayMs,
          ),
        );
      }),
    );
    const pending = runToolContract(censusQueryData, { ...input, variables: ['S1701_C03_001E'] });
    await vi.advanceTimersByTimeAsync(50_000);
    const result = await pending;
    expect(errorOf(result).data.reason).toBe('variable_not_found');
    expect(textOf(result)).toContain('census_search_variables');
    expect(calls.filter((url) => url.pathname.includes('/variables/'))).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a hung data endpoint settles inside the client timeout (#78)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, () => HANG);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const atState = {
    variables: ['B19013_001E'],
    dataset: 'acs/acs5',
    year: 2024,
    geography_level: 'state',
  };

  /** The service seam tables the deadline itself; this pins that it reaches each data tool's wire. */
  it.each([
    ['census_query_data', censusQueryData, { ...atState, geography_fips: '53' }],
    ['census_compare_geographies', censusCompareGeographies, atState],
  ] as const)(
    '%s reports it as a retryable upstream_error on both surfaces',
    async (_n, definition, input) => {
      let settled = false;
      const pending = runToolContract(definition as never, input as never).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(39_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_error',
        retryable: true,
        deadlineMs: 40_000,
      });
      const paragraphs = readParagraphs(textOf(result));
      expect(paragraphs).toContain(`Error: ${error.message}`);
      expect(paragraphs).toContain(
        'Recovery: Retry the request once. If it fails the same way, request a narrower geography or fewer variables per call: a response too large to arrive within one attempt fails on every retry. Otherwise the Census API is temporarily unavailable for this dataset and year.',
      );
      expect(textOf(result)).toContain('(reason upstream_error · retryable');
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(3);
    },
  );

  it('a caller cancelling the hung request gets a cancellation', async () => {
    const controller = new AbortController();
    const pending = runToolContract(
      censusQueryData,
      { ...atState, geography_fips: '53' } as never,
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
    controller.abort();
    // Nothing waits on the clock past the abort; this only lets the settle path's timers run.
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.data.reason).toBeUndefined();
    expect(error.message).toMatch(/was aborted\.$/);
    expect(readParagraphs(textOf(result))).toEqual([`Error: ${error.message}`]);
    expect(dataCalls('acs/acs5', 2024)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// #62 — no error says the same thing twice
// ---------------------------------------------------------------------------------------------

/**
 * Words too common to make two clauses one statement. "no" stays a content word: "No county
 * matched" and "No county named" open the same miss.
 */
const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'so',
  'that',
  'the',
  'this',
  'to',
  'with',
]);

const tokensOf = (text: string) =>
  text
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/^[^\w/]+|[^\w/]+$/g, ''))
    .filter(Boolean);

const clausesOf = (text: string) => text.split(/(?<=[.;!?])\s+|\s+—\s+/).filter(Boolean);

const contentTokensOf = (clause: string) =>
  new Set(tokensOf(clause).filter((token) => !STOPWORDS.has(token)));

/** Year runs (`2012-2023`) and comma lists of three or more items, each as a set of its items. */
const valueListsOf = (text: string): Array<Set<string>> => {
  const runs = (text.match(/\b\d{4}-\d{4}\b/g) ?? []).map((run) => new Set([run]));
  const item = String.raw`(?:"[^"]*"|[\w/.-]+)`;
  const lists =
    text.match(new RegExp(`${item}(?:, ${item})+(?:,? (?:and|or) ${item})?`, 'g')) ?? [];
  return [
    ...runs,
    ...lists
      .map(
        (list) =>
          new Set(list.split(/,\s*(?:and\s+|or\s+)?|\s+(?:and|or)\s+/).map((v) => v.trim())),
      )
      .filter((set) => set.size >= 3),
  ];
};

/** The longest run of consecutive tokens two token lists share. */
const longestSharedRun = (a: string[], b: string[]): string[] => {
  let best: string[] = [];
  const lengths = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] !== b[j - 1]) continue;
      const length = (lengths[i - 1]?.[j - 1] ?? 0) + 1;
      (lengths[i] as number[])[j] = length;
      if (length > best.length) best = a.slice(i - length, i);
    }
  }
  return best;
};

/**
 * Every way an error's message and its recovery hint repeat each other, empty when they do not:
 * a tool both name (the step stated twice), a value list both carry, a run of four or more words
 * both contain, or a clause of three or more content words of which 60% sit inside a clause of
 * the other (a diagnosis or a step restated in other words).
 */
const repeatsBetween = (message: string, hint: string): string[] => {
  const found: string[] = [];

  const toolsIn = (text: string) => new Set(text.match(/\bcensus_[a-z_]+/g) ?? []);
  const hintTools = toolsIn(hint);
  for (const tool of toolsIn(message)) if (hintTools.has(tool)) found.push(`both name ${tool}`);

  for (const list of valueListsOf(message)) {
    for (const other of valueListsOf(hint)) {
      const shared = [...list].filter((value) => other.has(value));
      if (shared.length === list.size || shared.length >= 3) {
        found.push(`both list ${shared.join(', ')}`);
      }
    }
  }

  const run = longestSharedRun(tokensOf(message), tokensOf(hint));
  if (run.length >= 4) found.push(`both say "${run.join(' ')}"`);

  for (const a of clausesOf(message)) {
    for (const b of clausesOf(hint)) {
      const [small, large] = [contentTokensOf(a), contentTokensOf(b)].sort(
        (x, y) => x.size - y.size,
      );
      if (!small || !large || small.size < 3) continue;
      const inside = [...small].filter((token) => large.has(token)).length;
      if (inside / small.size >= 0.6) found.push(`"${a}" restates "${b}"`);
    }
  }

  return found;
};

describe('repeatsBetween (the detector the sweep below runs)', () => {
  it.each([
    [
      'Unknown dataset: "bogus". Use census_list_datasets to see valid dataset codes.',
      'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
    ],
    [
      'acs/acs5 cannot be queried for 1999. Years available: 2009-2024.',
      'Retry with a year acs/acs5 serves: 2009-2024.',
    ],
    [
      "Census API returned HTTP 400 for acs/acs5 (2024). Upstream: error: invalid 'for' argument",
      "The Census API rejected this request rather than failing transiently: error: invalid 'for' argument. Change the query.",
    ],
    [
      'No county matched "Chatham County, WA".',
      'No county named "Chatham County" exists in WA — check the spelling.',
    ],
    [
      'Address "1 Main St, Faketown, WA 98999" could not be geocoded. Verify the address format and include a ZIP code.',
      'Include a full address with ZIP code (e.g., "1600 Pennsylvania Ave NW, Washington, DC 20500").',
    ],
    [
      'Census API key is invalid or missing. Set CENSUS_API_KEY and restart.',
      'Set the CENSUS_API_KEY environment variable and restart the server.',
    ],
  ])('flags %j', (message, hint) => {
    expect(repeatsBetween(message, hint)).not.toEqual([]);
  });

  it.each([
    [
      'Unknown dataset: "bogus".',
      'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
    ],
    ['acs/acs5 cannot be queried for 1999.', 'Retry with a year this dataset serves: 2009-2024.'],
    [
      'No data returned for state in acs/acs5 (2024).',
      'Confirm the FIPS codes exist in acs/acs5 (2024) — census_resolve_geography returns them.',
    ],
  ])('passes %j', (message, hint) => {
    expect(repeatsBetween(message, hint)).toEqual([]);
  });
});

describe('no error repeats itself between its message and its recovery hint (#62)', () => {
  type Definition = (typeof allToolDefinitions)[number];

  beforeEach(() => {
    initGeographyService();
  });

  afterEach(() => {
    vi.mocked(getServerConfig).mockReset();
  });

  /** Configure the server with no key, as an unset, blank, or unsubstituted one parses. */
  const unsetKey = () => {
    vi.mocked(getServerConfig).mockReturnValue({
      variableCacheTtlHours: 24,
      clampLimits: true,
      shortTractFips: true,
      predicateLists: true,
      partialVariableLookup: true,
    });
  };

  interface Scenario {
    /** Drive retry backoffs with fake timers — the failure is one `withRetry` retries. */
    backoff?: boolean;
    input: Record<string, unknown>;
    label: string;
    /** The `data.reason` the call fails with; `undefined` for a reasonless validation error. */
    reason: string | undefined;
    serve?: () => void;
    tool: Definition;
  }

  const tool = (name: string) => {
    const found = allToolDefinitions.find((definition) => definition.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };

  const plain = (status: number, body: string) =>
    new Response(body, { status, headers: { 'content-type': 'text/plain' } });
  const htmlPage = (body = 'Maintenance') =>
    new Response(`<!DOCTYPE html><html><body>${body}</body></html>`, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  const noContent = () => new Response(null, { status: 204 });

  /** A route for one exact path, ahead of every route already registered. */
  const override = (path: string, respond: (url: URL) => Body) => {
    routes.unshift({ match: (u) => u.pathname === path, respond });
  };

  /** Rows for every geography, one per record, each requested column filled. */
  const answer =
    (geoColumn: string, geos: string[], records: Array<Record<string, string>> = [{}]) =>
    (url: URL): Body => {
      const header = getList(url);
      return [
        [...header, geoColumn],
        ...geos.flatMap((geo) =>
          records.map((record) => [
            ...header.map((h) => (h === 'NAME' ? `Place ${geo}` : (record[h] ?? '100'))),
            geo,
          ]),
        ),
      ];
    };

  const serveAcs = () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    routes.push({
      match: (u) => u.pathname === '/data/2024/acs/acs5/groups.json',
      respond: () => ({ groups: [] }),
    });
    serveData('acs/acs5', 2024, answer('state', ['53', '06']));
  };

  /** A geography.json that publishes more levels than a message spells out. */
  const serveManyLevels = () => {
    override('/data/2024/acs/acs5/geography.json', () => ({
      fips: Array.from({ length: 13 }, (_, i) => ({
        name: `level ${i}`,
        geoLevelDisplay: `9${i}`,
      })),
    }));
    serveAcs();
  };

  /** A geography.json whose county subdivision needs a county and offers no wildcard for it. */
  const serveSubdivisions = () => {
    override('/data/2024/acs/acs5/geography.json', () => ({
      fips: [
        { name: 'state', geoLevelDisplay: '040' },
        { name: 'county', geoLevelDisplay: '050', requires: ['state'] },
        { name: 'county subdivision', geoLevelDisplay: '060', requires: ['state', 'county'] },
      ],
    }));
    serveAcs();
  };

  const cbpVariables = {
    ESTAB: { label: 'Number of establishments', predicateType: 'int', group: 'CB2300CBP' },
    NAICS2017: {
      label: 'Meaning of NAICS code',
      required: 'default displayed',
      predicateType: 'string',
      values: { item: { '00': 'Total for all sectors' } },
    },
    EMPSZES: {
      label: 'Employment size of establishments code',
      required: 'default displayed',
      predicateType: 'string',
    },
  };
  const serveCbp = () => serveMetadata('cbp', 2023, cbpVariables);

  const charvVariables = {
    POP: { label: 'Population', predicateType: 'int' },
    MONTH: { label: 'Vintage Month', predicateType: 'int', attributes: 'MONTH_DESC' },
  };
  // The vintage a call that omits year reads (#146).
  const serveCharv = () => {
    serveMetadata('pep/charv', 2025, charvVariables);
    serveData(
      'pep/charv',
      2025,
      answer(
        'state',
        ['53', '06'],
        [
          { MONTH: '4', MONTH_DESC: 'April' },
          { MONTH: '7', MONTH_DESC: 'July' },
        ],
      ),
    );
  };

  const tigerweb = (respond: (url: URL) => Body = () => ({ features: [] })) => {
    routes.push({ match: (u) => u.hostname === 'tigerweb.geo.census.gov', respond });
  };
  const geocoderMisses = () => {
    routes.push({
      match: (u) => u.hostname === 'geocoding.geo.census.gov',
      respond: () => ({ result: { addressMatches: [] } }),
    });
  };
  const twoWashingtonCounties = (url: URL): Body =>
    url.pathname.includes('State_County/MapServer/1')
      ? {
          features: [
            {
              attributes: {
                NAME: 'Washington County',
                BASENAME: 'Washington',
                STATE: '05',
                COUNTY: '143',
              },
            },
            {
              attributes: {
                NAME: 'Washington County',
                BASENAME: 'Washington',
                STATE: '51',
                COUNTY: '191',
              },
            },
          ],
        }
      : { features: [] };

  const fiftyCodes = Array.from(
    { length: 50 },
    (_, i) => `B99999_${String(i + 1).padStart(3, '0')}E`,
  );
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';

  const query = tool('census_query_data');
  const compare = tool('census_compare_geographies');
  const atState = { geography_level: 'state', geography_fips: '53' };

  const scenarios: Scenario[] = [
    ...[query, compare].flatMap((definition) => {
      const collection = {
        ucgid: 'pseudo(310M700US42660$0500000)',
        variables: ['B19013_001E'],
        year: 2024,
      };
      return [
        {
          tool: definition,
          reason: 'ucgid_scope_conflict',
          label: 'competing geography scopes',
          input: { ...collection, geography_level: 'county' },
        },
        {
          tool: definition,
          reason: 'ucgid_not_supported',
          label: 'a vintage without collection support',
          input: collection,
          serve: serveAcs,
        },
        {
          tool: definition,
          reason: 'geography_scope_required',
          label: 'no collection or standard geography',
          input: { variables: ['B19013_001E'] },
        },
        {
          tool: definition,
          reason: 'variable_not_found',
          label: 'an entry holding text that names no column',
          input: {
            variables: ['B19013_001E', 'B01003-001E; -'],
            ...(definition === query ? atState : { geography_level: 'state' }),
          },
        },
      ];
    }),
    // census_search_variables
    ...(['bogus', 'profile'] as const).map((dataset) => ({
      tool: tool('census_search_variables'),
      reason: 'dataset_not_found',
      label: `dataset "${dataset}"`,
      input: { query: 'income', dataset },
    })),
    {
      tool: tool('census_search_variables'),
      reason: 'year_not_available',
      label: 'a year acs/acs5 does not serve',
      input: { query: 'income', year: 1999 },
    },
    {
      tool: tool('census_search_variables'),
      reason: 'variables_unavailable',
      label: 'variables.json answered as HTML',
      input: { query: 'income' },
      serve: () => override('/data/2024/acs/acs5/variables.json', () => htmlPage()),
      backoff: true,
    },
    {
      tool: tool('census_search_variables'),
      reason: 'upstream_error',
      label: 'variables.json rejected with a 400',
      input: { query: 'income' },
      serve: () =>
        override('/data/2024/acs/acs5/variables.json', () =>
          plain(400, 'error: unsupported request'),
        ),
    },

    // census_get_variable
    {
      tool: tool('census_get_variable'),
      reason: 'variable_not_found',
      label: 'a code no dataset publishes',
      input: { variables: ['X99_001E'] },
      serve: serveAcs,
    },
    {
      tool: tool('census_get_variable'),
      reason: 'dataset_not_found',
      label: 'dataset "bogus"',
      input: { variables: ['B19013_001E'], dataset: 'bogus' },
    },
    {
      tool: tool('census_get_variable'),
      reason: 'year_not_available',
      label: 'a year acs/acs5 does not serve',
      input: { variables: ['B19013_001E'], year: 1999 },
    },
    {
      tool: tool('census_get_variable'),
      reason: 'variables_unavailable',
      label: 'an attribute record that cannot be fetched',
      input: { variables: ['B19013_001EA'] },
      serve: () => {
        override('/data/2024/acs/acs5/variables/B19013_001EA.json', () =>
          plain(503, 'unavailable'),
        );
        serveAcs();
      },
      backoff: true,
    },
    {
      tool: tool('census_get_variable'),
      reason: 'variables_unavailable',
      label: 'an attribute record the Census API refuses',
      input: { variables: ['B19013_001EA'] },
      serve: () => {
        override('/data/2024/acs/acs5/variables/B19013_001EA.json', () => plain(404, 'Not Found'));
        serveAcs();
      },
    },
    {
      tool: tool('census_get_variable'),
      reason: 'upstream_error',
      label: 'variables.json failing with a 503',
      input: { variables: ['B19013_001E'] },
      serve: () => override('/data/2024/acs/acs5/variables.json', () => plain(503, 'unavailable')),
      backoff: true,
    },

    // census_list_geographies
    {
      tool: tool('census_list_geographies'),
      reason: 'dataset_not_found',
      label: 'a blank required dataset',
      input: { dataset: ' ' },
    },
    {
      tool: tool('census_list_geographies'),
      reason: 'year_not_available',
      label: 'geography.json answered 404 for a listed year',
      input: { dataset: 'acs/acs5' },
      serve: () => override('/data/2024/acs/acs5/geography.json', () => plain(404, 'Not Found')),
    },
    {
      tool: tool('census_list_geographies'),
      reason: 'year_not_available',
      label: 'a year acs/acs5 does not serve',
      input: { dataset: 'acs/acs5', year: 1999 },
    },
    {
      tool: tool('census_list_geographies'),
      reason: 'upstream_error',
      label: 'geography.json rejected with a 400',
      input: { dataset: 'acs/acs5' },
      serve: () =>
        override('/data/2024/acs/acs5/geography.json', () => plain(400, 'error: bad request')),
    },

    // census_list_predicate_values
    {
      tool: tool('census_list_predicate_values'),
      reason: 'geography_not_supported',
      label: 'an unknown live enumeration level',
      input: { dataset: 'cbp', predicate: 'EMPSZES', geography_level: 'unknown level' },
      serve: serveCbp,
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'parent_required',
      label: 'a live enumeration level requiring a concrete parent',
      input: { dataset: 'cbp', predicate: 'EMPSZES', geography_level: 'tract' },
      serve: serveCbp,
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'dataset_not_found',
      label: 'a blank required dataset',
      input: { dataset: ' ', predicate: 'NAICS2017' },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'year_not_available',
      label: 'a year cbp does not serve',
      input: { dataset: 'cbp', year: 2009, predicate: 'NAICS2017' },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'predicate_not_supported',
      label: 'a code cbp does not define',
      input: { dataset: 'cbp', predicate: 'FOO' },
      serve: serveCbp,
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'not_a_filter_dimension',
      label: 'a measure, not a dimension',
      input: { dataset: 'cbp', predicate: 'ESTAB' },
      serve: serveCbp,
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'no_values',
      label: 'a dimension the data endpoint enumerates as empty',
      input: { dataset: 'cbp', predicate: 'EMPSZES' },
      serve: () => {
        serveCbp();
        serveData('cbp', 2023, noContent);
      },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'missing_api_key',
      label: 'a live-route dimension with CENSUS_API_KEY unset',
      input: { dataset: 'cbp', predicate: 'EMPSZES' },
      serve: () => {
        serveCbp();
        unsetKey();
      },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'missing_api_key',
      label: 'a live-route dimension with the Census API refusing the key',
      input: { dataset: 'cbp', predicate: 'EMPSZES' },
      serve: () => {
        serveCbp();
        serveData('cbp', 2023, () => htmlPage('Invalid Key — see key_signup'));
      },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'upstream_error',
      label: 'the enumeration rejected with a 400',
      input: { dataset: 'cbp', predicate: 'EMPSZES' },
      serve: () => {
        serveCbp();
        serveData('cbp', 2023, () => plain(400, "error: unknown predicate variable: 'X'"));
      },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'upstream_error',
      label: 'an enumeration the data endpoint never answers',
      input: { dataset: 'cbp', predicate: 'EMPSZES' },
      serve: () => {
        serveCbp();
        serveData('cbp', 2023, () => HANG);
      },
      backoff: true,
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'upstream_error',
      label: 'an explicit level on a listed year whose geography.json answers 404',
      input: { dataset: 'cbp', predicate: 'EMPSZES', geography_level: 'county' },
      serve: () => {
        override('/data/2023/cbp/geography.json', () => plain(404, 'Not Found'));
        serveCbp();
      },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'variables_unavailable',
      label: 'variables.json answered as HTML',
      input: { dataset: 'cbp', predicate: 'EMPSZES' },
      serve: () => override('/data/2023/cbp/variables.json', () => htmlPage()),
      backoff: true,
    },

    // census_resolve_geography
    ...(
      [
        [
          'a county miss in a named state',
          { name: 'Chatham County, WA', geography_type: 'county' },
        ],
        ['an auto-detected miss in a named state', { name: 'Nonexistent Place XYZ, WA' }],
        ['a miss with no state', { name: 'Nonexistent Place XYZ' }],
        // #149: the levels no name lookup covers.
        ['a school district in a named state', { name: 'Seattle School District, WA' }],
        ['an urban area', { name: 'Seattle urban area' }],
        ['a congressional district by state and number', { name: 'WA-07' }],
        [
          'a county-scoped miss',
          { name: 'Nowhere County, WA', geography_type: 'county', county_fips: '033' },
        ],
        ['a borough asked for as a place', { name: 'Brooklyn, NY', geography_type: 'place' }],
        ['a borough ruled out by its county scope', { name: 'Brooklyn, NY', county_fips: '061' }],
        ['an economic place miss', { name: 'Krupp, WA', geography_type: 'economic place' }],
        ['a statistical area miss', { name: 'Nowhere-Else, CO', geography_type: CBSA }],
        ['a ZIP with no ZCTA', { name: '98111' }],
        [
          'a name sent to the ZCTA level',
          { name: 'Seattle', geography_type: 'zip code tabulation area' },
        ],
        ['an address with a ZIP', { name: '99999 Nonexistent Boulevard, Faketown, WA 98999' }],
        ['an address without a ZIP', { name: '99999 Nonexistent Boulevard, Faketown, WA' }],
      ] as const
    ).map(([label, input]) => ({
      tool: tool('census_resolve_geography'),
      reason: 'no_match',
      label,
      input,
      serve: () => {
        tigerweb();
        geocoderMisses();
      },
    })),
    {
      tool: tool('census_resolve_geography'),
      reason: 'ambiguous_name',
      label: 'a county name two states share',
      input: { name: 'Washington County' },
      serve: () => tigerweb(twoWashingtonCounties),
    },
    {
      tool: tool('census_resolve_geography'),
      reason: 'county_scope_unsupported',
      label: 'county_fips on a state',
      input: { name: 'California', county_fips: '001' },
    },
    {
      tool: tool('census_resolve_geography'),
      reason: 'resolution_unavailable',
      label: 'TIGERweb answering with an error',
      input: { name: 'Seattle, WA' },
      serve: () => tigerweb(() => ({ error: { message: 'Unable to complete operation.' } })),
      backoff: true,
    },
    {
      tool: tool('census_resolve_geography'),
      reason: 'address_rejected',
      label: 'an address the geocoder rejects as too long',
      input: { name: `1 ${'Long '.repeat(25)}St, Seattle, WA 98109` },
      serve: () => {
        routes.push({
          match: (u) => u.hostname === 'geocoding.geo.census.gov',
          respond: () =>
            new Response(
              JSON.stringify({
                errors: ['Address cannot be empty and cannot exceed 100 characters'],
                status: '400',
              }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            ),
        });
      },
    },
    {
      tool: tool('census_resolve_geography'),
      reason: 'name_required',
      label: 'a blank name',
      input: { name: '   ' },
    },

    // census_query_data and census_compare_geographies share most of their failures.
    ...[query, compare].flatMap((definition): Scenario[] => {
      const base =
        definition === query
          ? { variables: ['B19013_001E'], ...atState }
          : { variables: ['B19013_001E'], geography_level: 'state' };
      const atLevel = (geography_level: string) =>
        definition === query
          ? { variables: ['B19013_001E'], geography_level, geography_fips: '*' }
          : { variables: ['B19013_001E'], geography_level };
      const scoped =
        definition === query
          ? { ...atLevel('county subdivision'), parent_fips: '53' }
          : { ...atLevel('county subdivision'), within: '53' };
      const parented =
        definition === query ? { ...base, parent_fips: '06' } : { ...base, within: '06' };
      return [
        {
          tool: definition,
          reason: 'dataset_not_found',
          label: 'dataset "bogus"',
          input: { ...base, dataset: 'bogus' },
        },
        {
          tool: definition,
          reason: 'dataset_not_found',
          label: 'dataset "profile"',
          input: { ...base, dataset: 'profile' },
        },
        {
          tool: definition,
          reason: 'year_not_available',
          label: 'a year acs/acs5 does not serve',
          input: { ...base, year: 1999 },
        },
        {
          tool: definition,
          reason: 'missing_api_key',
          label: 'the Census API refusing the key',
          input: base,
          serve: () => {
            serveMetadata('acs/acs5', 2024, acsVariables);
            serveData('acs/acs5', 2024, () => htmlPage('Invalid Key — see key_signup'));
          },
        },
        {
          tool: definition,
          reason: 'missing_api_key',
          label: 'CENSUS_API_KEY unset',
          input: base,
          serve: () => {
            serveAcs();
            unsetKey();
          },
        },
        {
          tool: definition,
          reason: 'variable_not_found',
          label: 'a code the Census API rejects as unknown',
          input: { ...base, variables: ['X99_001E'] },
          serve: () => {
            serveMetadata('acs/acs5', 2024, acsVariables);
            serveData('acs/acs5', 2024, () => plain(400, "error: unknown variable 'X99_001E'"));
          },
        },
        {
          tool: definition,
          reason: 'variables_unavailable',
          label: 'variables.json answered as HTML',
          input: base,
          serve: () => {
            override('/data/2024/acs/acs5/variables.json', () => htmlPage());
            serveAcs();
          },
          backoff: true,
        },
        {
          tool: definition,
          reason: 'geography_not_supported',
          label: 'a level outside a short list',
          input: atLevel('place'),
          serve: serveAcs,
        },
        {
          tool: definition,
          reason: 'geography_not_supported',
          label: 'a level outside a long list',
          input: atLevel('place'),
          serve: serveManyLevels,
        },
        {
          tool: definition,
          reason: 'parent_required',
          label: 'a county subdivision with no county',
          input: scoped,
          serve: serveSubdivisions,
        },
        {
          tool: definition,
          reason: 'parent_required',
          label: 'a "*" state on a tract, which does not wildcard it',
          input:
            definition === query
              ? { ...atLevel('tract'), parent_fips: '*' }
              : { ...atLevel('tract'), within: '*' },
          serve: serveAcs,
        },
        {
          tool: definition,
          reason: 'parent_required',
          label: 'a county subdivision under a "*" state and a county it does take',
          input:
            definition === query
              ? { ...atLevel('county subdivision'), parent_fips: '*', county_fips: '033' }
              : { ...atLevel('county subdivision'), within: '*', within_county: '033' },
          serve: serveSubdivisions,
        },
        {
          tool: definition,
          reason: 'parent_required',
          label: 'a parent to add and one to drop',
          input:
            definition === query
              ? { ...atLevel('state legislative district (upper chamber)'), county_fips: '033' }
              : { ...atLevel('state legislative district (upper chamber)'), within_county: '033' },
          serve: () => {
            override('/data/2024/acs/acs5/geography.json', () => ({
              fips: [
                { name: 'state', geoLevelDisplay: '040' },
                {
                  name: 'state legislative district (upper chamber)',
                  geoLevelDisplay: '610',
                  requires: ['state'],
                },
              ],
            }));
            serveAcs();
          },
        },
        {
          tool: definition,
          reason: 'parent_not_accepted',
          label: 'a state with a parent',
          input: parented,
          serve: serveAcs,
        },
        {
          tool: definition,
          reason: 'too_many_variables',
          label: 'fifty codes',
          input: {
            ...base,
            variables: fiftyCodes,
            ...(definition === compare && { sort_by: fiftyCodes[0] }),
          },
          serve: serveAcs,
        },
        {
          tool: definition,
          reason: 'invalid_year_selector',
          label: 'competing estimate years',
          input: {
            ...base,
            dataset: 'timeseries/poverty/saipe',
            variables: ['SAEMHI_PT'],
            year: 2024,
            predicates: { YEAR: '2020' },
          },
        },
        {
          tool: definition,
          reason: 'request_too_long',
          label: 'a predicate alone exceeds the encoded request budget',
          input: {
            ...base,
            dataset: 'cbp',
            year: 2023,
            variables: ['ESTAB'],
            predicates: { EMPSZES: '1'.repeat(7500) },
          },
          serve: serveCbp,
        },
        {
          tool: definition,
          reason: 'predicate_not_supported',
          label: 'a predicate the dataset does not define',
          input: { ...base, predicates: { FOO: '1' } },
          serve: serveAcs,
        },
        {
          tool: definition,
          reason: 'no_data',
          label: 'a query that matches nothing',
          input: base,
          serve: () => {
            serveMetadata('acs/acs5', 2024, acsVariables);
            serveData('acs/acs5', 2024, noContent);
          },
        },
        {
          tool: definition,
          reason: 'upstream_error',
          label: 'a query the Census API rejects',
          input: base,
          serve: () => {
            serveMetadata('acs/acs5', 2024, acsVariables);
            serveData('acs/acs5', 2024, () => plain(400, "error: invalid 'for' argument"));
          },
        },
        {
          tool: definition,
          reason: 'upstream_error',
          label: 'a data response that is an HTML page',
          input: base,
          serve: () => {
            serveMetadata('acs/acs5', 2024, acsVariables);
            serveData('acs/acs5', 2024, () => htmlPage());
          },
          backoff: true,
        },
        {
          tool: definition,
          reason: 'upstream_error',
          label: 'a data endpoint that never answers',
          input: base,
          serve: () => {
            serveMetadata('acs/acs5', 2024, acsVariables);
            serveData('acs/acs5', 2024, () => HANG);
          },
          backoff: true,
        },
        {
          tool: definition,
          reason: definition === query ? 'variables_or_group_required' : 'variables_required',
          label: 'only blank codes',
          input: { ...base, variables: ['  '] },
        },
      ];
    }),
    {
      tool: query,
      reason: 'sort_by_not_requested',
      label: 'a category sort outside the requested variables',
      input: {
        variables: ['B19013_001E'],
        geography_level: 'state',
        geography_fips: '53',
        sort_by: 'B01003_001E',
      },
    },
    {
      tool: compare,
      reason: 'sort_by_not_requested',
      label: 'a sort_by outside the variables',
      input: { variables: ['B19013_001E'], geography_level: 'state', sort_by: 'B01003_001E' },
    },
    {
      tool: compare,
      reason: 'sort_by_not_requested',
      label: 'a sort_by holding two codes',
      input: {
        variables: ['B19013_001E', 'B01003_001E'],
        geography_level: 'state',
        sort_by: 'B19013_001E B01003_001E',
      },
    },
    ...(
      [
        ['a denominator holding two codes', 'B01003_001E B19013_001E'],
        ['a denominator that names no column', 'B01003-001E'],
        ['a whole table as the denominator', 'group(B01003)'],
      ] as const
    ).map(
      ([label, denominator]): Scenario => ({
        tool: compare,
        reason: 'invalid_denominator',
        label,
        input: { variables: ['B19013_001E'], geography_level: 'state', denominator },
      }),
    ),
    {
      tool: compare,
      reason: 'variable_not_found',
      label: 'a whole table, which a comparison does not take',
      input: { variables: ['group(B19013), B01003_001E'], geography_level: 'state' },
    },
    {
      tool: compare,
      reason: 'ambiguous_rows',
      label: 'two records per state',
      input: { variables: ['POP'], geography_level: 'state', dataset: 'pep/charv' },
      serve: serveCharv,
    },
    {
      tool: compare,
      reason: 'no_data',
      label: 'a geographies filter that matches no row',
      input: { variables: ['B19013_001E'], geography_level: 'state', geographies: ['99'] },
      serve: serveAcs,
    },

    // Tables that split POPGROUP groups between them (#54, #68).
    {
      tool: query,
      reason: 'no_data',
      label: 'a dec/ddhcb table that does not publish the group there',
      input: { ...inWashington, variables: ['T03001_001N'], predicates: { POPGROUP: '1002' } },
      serve: serveDdhcb,
    },
    {
      tool: query,
      reason: 'no_data',
      label: 'a dec/ddhcb request whose first-listed table lacks the group',
      input: {
        ...inWashington,
        variables: ['T04002_004N', 'T03001_001N'],
        predicates: { POPGROUP: '3910' },
      },
      serve: serveDdhcb,
    },
    {
      tool: query,
      reason: 'no_data',
      label: 'a dec/ddhca sex-by-age table that does not publish the group',
      input: {
        dataset: 'dec/ddhca',
        geography_level: 'us',
        geography_fips: '1',
        variables: ['T02003_001N'],
        predicates: { POPGROUP: '1360' },
      },
      serve: serveDdhca,
    },
    {
      tool: compare,
      reason: 'no_data',
      label: 'a dec/ddhcb comparison no county publishes the group in',
      input: {
        dataset: 'dec/ddhcb',
        variables: ['T03002_002N'],
        geography_level: 'county',
        within: '53',
        predicates: { POPGROUP: '1360' },
      },
      serve: serveDdhcb,
    },
    {
      tool: compare,
      reason: 'no_data',
      label: 'a dec/ddhcb geographies filter that matches no row',
      input: {
        dataset: 'dec/ddhcb',
        variables: ['T03004_002N'],
        geography_level: 'county',
        within: '53',
        predicates: { POPGROUP: '1002' },
        geographies: ['53001'],
      },
      serve: serveDdhcb,
    },

    // no_values names within_naics only when the call set it.
    {
      tool: tool('census_list_predicate_values'),
      reason: 'no_values',
      label: 'an industry-scoped enumeration that came back empty',
      input: { dataset: 'ecnbasic', predicate: 'TAXSTAT', within_naics: '541990' },
      serve: () => {
        serveMetadata('ecnbasic', 2022, {
          ESTAB: { label: 'Number of establishments', predicateType: 'int', group: 'EC2200BASIC' },
          NAICS2022: {
            label: '2022 NAICS code',
            required: 'default displayed',
            predicateType: 'string',
            values: { item: { '00': 'Total for all sectors' } },
          },
          TAXSTAT: {
            label: 'Tax status code',
            required: 'default displayed',
            predicateType: 'string',
            attributes: 'TAXSTAT_LABEL',
          },
        });
        serveData('ecnbasic', 2022, noContent);
      },
    },
    {
      tool: tool('census_list_predicate_values'),
      reason: 'no_values',
      label: 'a value map that kept no published code',
      input: { dataset: 'dec/ddhca', predicate: 'POPGROUP' },
      serve: () => {
        serveMetadata('dec/ddhca', 2020, {
          T01001_001N: { label: ' !!Total', predicateType: 'int', group: 'T01001' },
          POPGROUP: {
            label: 'Race/Ethnic Group',
            required: 'default displayed',
            predicateType: 'string',
            values: { item: { '001': 'Total population' } },
          },
        });
        serveData('dec/ddhca', 2020, () => [
          ['T01001_001N', 'POPGROUP', 'us'],
          ['191697647', '1002', '1'],
        ]);
      },
    },

    // variable_not_found when a sibling dataset is confirmed to hold the code (#65): the hint
    // then names that dataset instead of the search step.
    {
      tool: tool('census_get_variable'),
      reason: 'variable_not_found',
      label: 'a code a sibling dataset holds',
      input: { variables: ['S1701_C03_001E'] },
      serve: () => {
        serveAcs();
        override('/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json', () => ({
          name: 'S1701_C03_001E',
        }));
      },
    },
    {
      tool: tool('census_get_variable'),
      reason: 'variable_not_found',
      label: 'codes a sibling holds, its table holds, and nothing holds',
      input: { variables: ['S1701_C03_001E', 'S1701_C03_002E', 'X99_001E', 'X98_001E'] },
      serve: () => {
        serveAcs();
        override('/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json', () => ({
          name: 'S1701_C03_001E',
        }));
      },
    },
    ...[query, compare].map(
      (definition): Scenario => ({
        tool: definition,
        reason: 'variable_not_found',
        label: 'a code the Census API rejects and a sibling dataset holds',
        input:
          definition === query
            ? { variables: ['S1701_C03_001E'], ...atState }
            : { variables: ['S1701_C03_001E'], geography_level: 'state' },
        serve: () => {
          serveMetadata('acs/acs5', 2024, acsVariables);
          serveData('acs/acs5', 2024, () => plain(400, "error: unknown variable 'S1701_C03_001E'"));
          override('/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json', () => ({
            name: 'S1701_C03_001E',
          }));
        },
      }),
    ),

    // A table requested whole through group (#88).
    {
      tool: query,
      reason: 'group_not_supported',
      label: 'a table on a dataset whose tables carry filter dimensions',
      input: { ...atState, dataset: 'cbp', group: 'CB2300CBP' },
      serve: serveCbp,
    },
    {
      tool: query,
      reason: 'multiple_groups',
      label: 'group and a group() entry naming two tables',
      input: { ...atState, variables: ['group(B19013)'], group: 'B01001' },
    },
    {
      tool: query,
      reason: 'variable_not_found',
      label: 'a table the dataset does not publish',
      input: { ...atState, group: 'B99999' },
      serve: () => {
        serveAcs();
        override('/data/2024/acs/acs1/groups/B99999.json', () => plain(404, 'Not Found'));
      },
    },
    {
      tool: query,
      reason: 'variable_not_found',
      label: 'a table a sibling dataset publishes',
      input: { ...atState, group: 'S1701' },
      serve: () => {
        serveAcs();
        override('/data/2024/acs/acs5/subject/groups/S1701.json', () => ({ name: 'S1701' }));
      },
    },
    {
      tool: query,
      reason: 'upstream_error',
      label: 'a whole table the data endpoint never answers',
      input: { ...atState, group: 'B19013' },
      serve: () => {
        serveMetadata('acs/acs5', 2024, {
          ...acsVariables,
          B19013_001E: { ...acsVariables.B19013_001E, group: 'B19013' },
        });
        serveData('acs/acs5', 2024, () => HANG);
      },
      backoff: true,
    },
  ];

  const run = async (scenario: Scenario) => {
    scenario.serve?.();
    const pending = runToolContract(scenario.tool as never, scenario.input as never);
    if (!scenario.backoff) return await pending;
    await vi.advanceTimersByTimeAsync(300_000);
    return await pending;
  };

  it('has a scenario for every reason every tool declares', () => {
    const covered = new Set(scenarios.map((s) => `${s.tool.name} ${s.reason}`));
    const declared = allToolDefinitions.flatMap((definition) =>
      ((definition as { errors?: ReadonlyArray<{ reason: string }> }).errors ?? []).map(
        (entry) => `${definition.name} ${entry.reason}`,
      ),
    );

    expect(declared.filter((key) => !covered.has(key))).toEqual([]);
  });

  it.each(
    scenarios.map(
      (scenario) =>
        [
          `${scenario.tool.name} ${scenario.reason ?? '(no reason)'}: ${scenario.label}`,
          scenario,
        ] as const,
    ),
  )('%s', async (_name, scenario) => {
    if (scenario.backoff) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = await run(scenario);

      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.data.reason).toBe(scenario.reason);
      // A reason a tool can fail with is one its contract declares.
      if (scenario.reason !== undefined) {
        const declared =
          (scenario.tool as { errors?: ReadonlyArray<{ reason: string }> }).errors ?? [];
        expect(declared.map((entry) => entry.reason)).toContain(scenario.reason);
      }

      // Read back as a client renders it: the text escapes Markdown punctuation such as "*", and a
      // value the error declares as a literal is a code span, which shows its text as written.
      const paragraphs = readParagraphs(textOf(result)).map((p) =>
        p.replace(/«code_inline:([^»]*)»/g, '$1'),
      );
      const message = paragraphs.find((p) => p.startsWith('Error: '))?.slice('Error: '.length);
      const hint = paragraphs.find((p) => p.startsWith('Recovery: '))?.slice('Recovery: '.length);
      expect(message).toBe(error.message);
      expect(hint, 'every failure names a next step').toBeDefined();
      expect(repeatsBetween(message ?? '', hint ?? '')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// #92 — geoinfo: land area and internal points
// ---------------------------------------------------------------------------------------------

/**
 * geoinfo modelled on api.census.gov answers captured on 2026-11-15, in the shape every query here
 * sends. GEOCOMP is its only required variable, so it declares no filter dimension, and its 2020
 * vintage publishes a ZCTA once per delineation, told apart only by GEO_ID.
 */
describe('geoinfo answers land area and internal points (#92)', () => {
  type Cells = Readonly<Record<string, string>>;

  const measure = (label: string, predicateType: 'int' | 'float') => ({
    label,
    concept: 'Annual Geographic Information Table',
    predicateType,
    group: 'GEOINFO',
  });
  const geoinfoVariables = {
    AREALAND: measure('Area (Land, in square meters)', 'int'),
    AREAWATR: measure('Area (Water, in square meters)', 'int'),
    AREALAND_SQMI: measure('Area (Land, in square miles)', 'float'),
    AREAWATR_SQMI: measure('Area (Water, in square miles)', 'float'),
    INTPTLAT: measure('Internal Point (Latitude)', 'float'),
    INTPTLON: measure('Internal Point (Longitude)', 'float'),
    GEO_ID: {
      label: 'Geographic Identifier',
      concept: 'Annual Geographic Information Table',
      predicateType: 'string',
      group: 'GEOINFO',
      attributes: 'NAME',
    },
    GEOCOMP: {
      label: 'GEO_ID Component',
      required: 'default displayed',
      predicateType: 'string',
      group: 'N/A',
    },
    // The geography columns publish no predicate type.
    STATE: { label: 'State', predicateType: null, group: 'N/A' },
    ZCTA: { label: 'ZIP Code Tabulation Area', predicateType: null, group: 'N/A' },
  };

  const ZCTA = 'zip code tabulation area';
  const levels = [
    { name: 'us', geoLevelDisplay: '010' },
    { name: 'state', geoLevelDisplay: '040' },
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
    {
      name: 'place',
      geoLevelDisplay: '160',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    { name: ZCTA, geoLevelDisplay: '860' },
  ];

  /** Land area in square miles of every Washington county, 2024. */
  const WA_COUNTIES = [
    ['001', 'Adams', '1924.989'],
    ['003', 'Asotin', '636.075'],
    ['005', 'Benton', '1700.128'],
    ['007', 'Chelan', '2921.178'],
    ['009', 'Clallam', '1738.774'],
    ['011', 'Clark', '628.501'],
    ['013', 'Columbia', '868.585'],
    ['015', 'Cowlitz', '1141.159'],
    ['017', 'Douglas', '1819.244'],
    ['019', 'Ferry', '2203.241'],
    ['021', 'Franklin', '1241.596'],
    ['023', 'Garfield', '710.835'],
    ['025', 'Grant', '2679.547'],
    ['027', 'Grays Harbor', '1901.464'],
    ['029', 'Island', '208.474'],
    ['031', 'Jefferson', '1803.728'],
    ['033', 'King', '2115.696'],
    ['035', 'Kitsap', '395.111'],
    ['037', 'Kittitas', '2297.291'],
    ['039', 'Klickitat', '1871.636'],
    ['041', 'Lewis', '2402.782'],
    ['043', 'Lincoln', '2310.599'],
    ['045', 'Mason', '959.553'],
    ['047', 'Okanogan', '5266.193'],
    ['049', 'Pacific', '933.373'],
    ['051', 'Pend Oreille', '1400.245'],
    ['053', 'Pierce', '1668.004'],
    ['055', 'San Juan', '173.914'],
    ['057', 'Skagit', '1730.231'],
    ['059', 'Skamania', '1658.268'],
    ['061', 'Snohomish', '2086.515'],
    ['063', 'Spokane', '1764.224'],
    ['065', 'Stevens', '2477.103'],
    ['067', 'Thurston', '722.501'],
    ['069', 'Wahkiakum', '262.928'],
    ['071', 'Walla Walla', '1270.033'],
    ['073', 'Whatcom', '2107.949'],
    ['075', 'Whitman', '2159.262'],
    ['077', 'Yakima', '4294.512'],
  ] as const;

  /** King County's other measures, as the Census prints them. */
  const KING_COUNTY = {
    AREAWATR_SQMI: '191.707',
    INTPTLAT: '47.49055180',
    INTPTLON: '-121.83397650',
  };

  const published2024: Cells[] = [
    ...WA_COUNTIES.map(([county, name, landSqmi]) => ({
      NAME: `${name} County, Washington`,
      AREALAND_SQMI: landSqmi,
      ...(county === '033' && KING_COUNTY),
      state: '53',
      county,
    })),
    {
      NAME: 'Census Tract 71.01; King County; Washington',
      AREALAND_SQMI: '0.191',
      state: '53',
      county: '033',
      tract: '007101',
    },
    { NAME: 'Seattle city, Washington', AREALAND_SQMI: '84.000', state: '53', place: '63000' },
  ];

  /** 2020 publishes each ZCTA under its 2010 (8600000) and its 2020 (860Z200) delineation. */
  const published2020: Cells[] = (
    [
      ['98101', '0.519', '0.528'],
      ['98102', '1.292', '1.273'],
    ] as const
  ).flatMap(([zcta, land2010, land2020]) => [
    { NAME: `ZCTA5 ${zcta}`, AREALAND_SQMI: land2010, GEO_ID: `8600000US${zcta}`, [ZCTA]: zcta },
    { NAME: `ZCTA5 ${zcta}`, AREALAND_SQMI: land2020, GEO_ID: `860Z200US${zcta}`, [ZCTA]: zcta },
  ]);

  /**
   * Answer a data request the way the Census does: the rows matching `for`, `in`, and a GEO_ID
   * predicate, with the requested columns, the echoed predicate, then the geography columns.
   */
  const answer =
    (published: readonly Cells[]) =>
    (url: URL): Body => {
      const [level = '', codes = ''] = (url.searchParams.get('for') ?? '').split(':');
      const parents = (url.searchParams.get('in') ?? '')
        .split(' ')
        .filter(Boolean)
        .map((clause) => clause.split(':') as [string, string]);
      // A row is at the requested level when its geography columns are exactly the clause's.
      const geoColumns = [...parents.map(([column]) => column), level];
      const pinned = url.searchParams.get('GEO_ID');
      const rows = published.filter(
        (cells) =>
          Object.keys(cells)
            .filter((column) => /^[a-z]/.test(column))
            .join('|') === geoColumns.join('|') &&
          (codes === '*' || codes.split(',').includes(cells[level] ?? '')) &&
          parents.every(([column, code]) => cells[column] === code) &&
          (pinned === null || cells.GEO_ID === pinned),
      );
      if (rows.length === 0) return new Response(null, { status: 204 });
      const header = [...getList(url), ...(pinned === null ? [] : ['GEO_ID']), ...geoColumns];
      return [header, ...rows.map((cells) => header.map((column) => cells[column] ?? null))];
    };

  const serveGeoinfo = (year: number, published: readonly Cells[]) => {
    routes.push(
      {
        match: (u) => u.pathname === `${at('geoinfo', year)}/variables.json`,
        respond: () => ({ variables: geoinfoVariables }),
      },
      {
        match: (u) => u.pathname === `${at('geoinfo', year)}/geography.json`,
        respond: () => ({ fips: levels }),
      },
    );
    serveData('geoinfo', year, answer(published));
  };

  it('census_query_data returns the areas and internal point of a county, with no notice and no applied_filters', async () => {
    serveGeoinfo(2024, published2024);

    const result = await runToolContract(censusQueryData, {
      variables: ['AREALAND_SQMI', 'AREAWATR_SQMI', 'INTPTLAT', 'INTPTLON'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      dataset: 'geoinfo',
      year: 2024,
    });

    expect(result.isError).toBeFalsy();
    // No filter dimension, record dimension, or flag column adds anything to the request.
    expect(getList(dataCalls('geoinfo', 2024)[0])).toEqual([
      'NAME',
      'AREALAND_SQMI',
      'AREAWATR_SQMI',
      'INTPTLAT',
      'INTPTLON',
    ]);
    const out = structured(result);
    expect(out.rows).toHaveLength(1);
    const [row] = out.rows;
    expect(row?.geography_name).toBe('King County, Washington');
    expect(row?.geography_geoid).toBe('53033');
    expect(row?.variables.AREALAND_SQMI?.estimate).toBe(2115.696);
    expect(row?.variables.AREAWATR_SQMI?.estimate).toBe(191.707);
    expect(row?.variables.INTPTLAT?.estimate).toBe(47.4905518);
    expect(row?.variables.INTPTLON?.estimate).toBe(-121.8339765);
    expect(row).not.toHaveProperty('applied_filters');
    expect(row).not.toHaveProperty('record');
    expect(out.notice).toBeUndefined();
    expect(textOf(result)).toContain('King County, Washington');
  });

  it.each([
    [
      'tract 007101',
      { geography_level: 'tract', geography_fips: '007101', parent_fips: '53', county_fips: '033' },
      'Census Tract 71.01; King County; Washington',
      0.191,
    ],
    [
      'place 63000',
      { geography_level: 'place', geography_fips: '63000', parent_fips: '53' },
      'Seattle city, Washington',
      84,
    ],
  ])('census_query_data returns the land area of %s', async (_name, geography, name, landSqmi) => {
    serveGeoinfo(2024, published2024);

    const result = await runToolContract(censusQueryData, {
      variables: ['AREALAND_SQMI'],
      dataset: 'geoinfo',
      year: 2024,
      ...geography,
    });

    const [row] = structured(result).rows;
    expect(row?.geography_name).toBe(name);
    expect(row?.variables.AREALAND_SQMI?.estimate).toBe(landSqmi);
    expect(structured(result).notice).toBeUndefined();
  });

  it('census_compare_geographies ranks Washington counties by land area, Okanogan first of 39', async () => {
    serveGeoinfo(2024, published2024);

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['AREALAND_SQMI'],
      geography_level: 'county',
      within: '53',
      dataset: 'geoinfo',
      year: 2024,
      limit: 3,
    });

    expect(result.isError).toBeFalsy();
    const out = structured(result) as ReturnType<typeof structured> & { totalCount: number };
    expect(out.totalCount).toBe(39);
    expect(
      out.rows.map((row) => [row.rank, row.geography_name, row.variables.AREALAND_SQMI?.estimate]),
    ).toEqual([
      [1, 'Okanogan County, Washington', 5266.193],
      [2, 'Yakima County, Washington', 4294.512],
      [3, 'Chelan County, Washington', 2921.178],
    ]);
  });

  it('census_query_data returns one 2020 ZCTA on two rows, which GEO_ID labels when requested', async () => {
    serveGeoinfo(2020, published2020);

    const bare = await runToolContract(censusQueryData, {
      variables: ['AREALAND_SQMI'],
      geography_level: ZCTA,
      geography_fips: '98101',
      dataset: 'geoinfo',
      year: 2020,
    });
    expect(structured(bare).rows.map((row) => row.variables.AREALAND_SQMI?.estimate)).toEqual([
      0.519, 0.528,
    ]);
    const notice = structured(bare).notice ?? '';
    expect(notice).toContain('returned 2 rows for a single geography');
    // geoinfo declares no filter dimension, so the notice names the one column that separates them.
    expect(notice).toContain('only GEO_ID tells them apart');
    expect(notice).toContain('{"GEO_ID": "<its GEO_ID>"}');
    expect(notice).not.toMatch(/filter dimension/);
    expect(notice).not.toContain('census_list_predicate_values');
    expect(readNotice(bare)).toBe(notice);

    const labelled = await runToolContract(censusQueryData, {
      variables: ['AREALAND_SQMI', 'GEO_ID'],
      geography_level: ZCTA,
      geography_fips: '98101',
      dataset: 'geoinfo',
      year: 2020,
    });
    expect(structured(labelled).rows.map((row) => row.variables.GEO_ID?.value)).toEqual([
      '8600000US98101',
      '860Z200US98101',
    ]);
    const text = textOf(labelled);
    expect(text).toContain('8600000US98101');
    expect(text).toContain('860Z200US98101');
  });

  it('census_query_data pins one 2020 delineation with a GEO_ID predicate, as the catalog says', async () => {
    serveGeoinfo(2020, published2020);

    const result = await runToolContract(censusQueryData, {
      variables: ['AREALAND_SQMI'],
      geography_level: ZCTA,
      geography_fips: '98101',
      dataset: 'geoinfo',
      year: 2020,
      predicates: { GEO_ID: '860Z200US98101' },
    });

    expect(dataCalls('geoinfo', 2020)[0]?.searchParams.get('GEO_ID')).toBe('860Z200US98101');
    const out = structured(result);
    expect(out.rows.map((row) => row.variables.AREALAND_SQMI?.estimate)).toEqual([0.528]);
    expect(out.notice).toBeUndefined();
  });

  it('census_compare_geographies refuses to rank 2020 ZCTAs published once per delineation', async () => {
    serveGeoinfo(2020, published2020);

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['AREALAND_SQMI'],
      geography_level: ZCTA,
      geographies: ['98101', '98102'],
      dataset: 'geoinfo',
      year: 2020,
    });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'ambiguous_rows',
      dataset: 'geoinfo',
      year: 2020,
      rowsPerGeography: 2,
    });
    // The recovery names GEO_ID, not filter dimensions geoinfo does not have.
    const hint = (error.data.recovery as { hint: string }).hint;
    expect(hint).toMatch(/^Only GEO_ID tells the rows apart/);
    expect(hint).toContain('census_query_data');
    expect(hint).not.toMatch(/filter dimension/);
    expect(hint).not.toContain('census_list_predicate_values');
    const paragraphs = readParagraphs(textOf(result));
    expect(paragraphs.find((p) => p.startsWith('Recovery: '))).toBe(`Recovery: ${hint}`);
    expect(repeatsBetween(error.message, hint)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// #94 — a vintage drawn on earlier tracts, and Connecticut's two county schemes
// ---------------------------------------------------------------------------------------------

/**
 * Modelled on api.census.gov answers probed on 2026-11-15: King County, WA tract 007100 (Census
 * Tract 71) is published through 2019, and the 2020 Census split it into 007101 and 007102; acs/acs5
 * 2021 publishes Connecticut's eight counties and 2022 its nine planning regions, with the same
 * tract codes under each.
 */
describe('a code a vintage draws differently from the resolver is named as a possible cause (#94)', () => {
  const TRACT_2010 =
    'acs/acs5 (2019) publishes census tracts as drawn for the 2010 Census, not the 2020 tracts census_resolve_geography returns — the 2020 Census split, merged, or renumbered many of them, so a 2020 tract code can be missing here';
  const QUERY_LISTING =
    'geography_fips "*" at geography_level "tract", with the same parent_fips and county_fips, lists the tracts this vintage publishes.';
  const WIDTH = 'Confirm the FIPS codes exist in';
  const GEOID_GUIDANCE = "The geographies filter matches a row's full GEOID";

  /** Every level from state down to block, each listed with the parents and wildcards it takes. */
  const serveLevels = (dataset: string, year: number) => {
    routes.push(
      {
        match: (u) => u.pathname === `${at(dataset, year)}/variables.json`,
        respond: () => ({ variables: acsVariables }),
      },
      {
        match: (u) => u.pathname === `${at(dataset, year)}/geography.json`,
        respond: () => ({
          fips: [
            { name: 'state', geoLevelDisplay: '040' },
            {
              name: 'county',
              geoLevelDisplay: '050',
              requires: ['state'],
              wildcard: ['state'],
              optionalWithWCFor: 'state',
            },
            {
              name: 'county subdivision',
              geoLevelDisplay: '060',
              requires: ['state', 'county'],
              wildcard: ['county'],
              optionalWithWCFor: 'county',
            },
            {
              name: 'tract',
              geoLevelDisplay: '140',
              requires: ['state', 'county'],
              wildcard: ['county'],
              optionalWithWCFor: 'county',
            },
            {
              name: 'block group',
              geoLevelDisplay: '150',
              requires: ['state', 'county', 'tract'],
              wildcard: ['county', 'tract'],
              optionalWithWCFor: 'tract',
            },
            {
              name: 'block',
              geoLevelDisplay: '100',
              requires: ['state', 'county', 'tract'],
              wildcard: ['county', 'tract'],
              optionalWithWCFor: 'tract',
            },
          ],
        }),
      },
    );
  };

  /** The geography columns the Census API answers a level with ahead of its own, named or not. */
  const PARENT_COLUMNS: Readonly<Record<string, string[]>> = {
    county: ['state'],
    'county subdivision': ['state', 'county'],
    tract: ['state', 'county'],
    'block group': ['state', 'county', 'tract'],
    block: ['state', 'county', 'tract'],
  };

  /**
   * Answer the data endpoint from the codes `published` holds, each a row of codes from state down
   * to the requested level, filtered by the request's `for` and `in` as the Census API filters them.
   * A parent the request leaves out of `in` is still a column of every row. Nothing selected is a
   * 204, as the Census API answers it. The level name matches regardless of case and surrounding
   * space, as it does there (`for=County:053` and `for= county:053` answer as `county:053`).
   */
  const servePublished = (dataset: string, year: number, published: string[][]) => {
    serveLevels(dataset, year);
    serveData(dataset, year, (url) => {
      const header = getList(url);
      const [name = '', target = '*'] = (url.searchParams.get('for') ?? '').split(':');
      const level = name.trim().toLowerCase();
      const scope = (url.searchParams.get('in') ?? '').split(' ').filter(Boolean);
      const levels = [...(PARENT_COLUMNS[level] ?? []), level];
      const targets = target.split(',');
      const rows = published.filter(
        (codes) =>
          codes.length === levels.length &&
          scope.every((part) => {
            const [column = '', code] = part.split(':');
            return code === '*' || code === codes[levels.indexOf(column)];
          }) &&
          (target === '*' || targets.includes(codes.at(-1) ?? '')),
      );
      if (rows.length === 0) return new Response(null, { status: 204 });
      return [
        [...header, ...levels],
        ...rows.map((codes) => [
          ...header.map((h) => (h === 'NAME' ? `${level} ${codes.at(-1)}` : '5301')),
          ...codes,
        ]),
      ];
    });
  };

  /** The King County tracts and block groups a 2019 vintage publishes around Tract 71. */
  const king2019 = (dataset = 'acs/acs5', year = 2019) => {
    // The original boundary guidance must survive an unavailable relationship file.
    routes.push({
      match: (url) =>
        url.pathname === '/geo/docs/maps-data/data/rel2020/tract/tab20_tract20_tract10_st53.txt',
      respond: () => new Response(null, { status: 404 }),
    });
    servePublished(dataset, year, [
      ['53', '033'],
      ['53', '033', '007000'],
      ['53', '033', '007100'],
      ['53', '033', '007100', '1'],
      ['53', '033', '007100', '2'],
    ]);
  };

  const hintOf = (result: { structuredContent?: unknown }) =>
    (errorOf(result).data.recovery as { hint: string }).hint;

  /** content[]'s Recovery paragraph, read back with each code span's text in place of its marker. */
  const recoveryShown = (result: { content: Array<{ type: string; text?: string }> }) =>
    readParagraphs(textOf(result))
      .find((p) => p.startsWith('Recovery: '))
      ?.slice('Recovery: '.length)
      .replace(/«code_inline:([^»]*)»/g, '$1');

  /** The no_data contract for a hint that names a boundary change ahead of the code guidance. */
  const expectBoundaryHint = (
    result: Awaited<ReturnType<typeof runToolContract>>,
    boundary: string,
    guidance: string,
  ) => {
    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data.reason).toBe('no_data');
    const hint = hintOf(result);
    expect(hint).toContain(boundary);
    // The width or GEOID guidance stays, as the second cause.
    expect(hint.indexOf(guidance)).toBeGreaterThan(hint.indexOf(boundary));
    // A value to send back ("*", "09") reaches content[] as a code span a model copies verbatim,
    // and the whole hint reads back as structuredContent carries it.
    for (const value of ['*', '09']) {
      if (hint.includes(`"${value}"`)) expect(textOf(result)).toContain(`"\`${value}\`"`);
    }
    expect(recoveryShown(result)).toBe(hint);
    expect(repeatsBetween(error.message, hint)).toEqual([]);
  };

  const kingTract = (overrides: Record<string, unknown> = {}) => ({
    variables: ['B01003_001E'],
    geography_level: 'tract',
    geography_fips: '007101',
    parent_fips: '53',
    county_fips: '033',
    year: 2019,
    ...overrides,
  });

  it('census_query_data: a 2020 tract on acs/acs5 2019 names the 2010 tracts and the listing first', async () => {
    king2019();

    const result = await runToolContract(censusQueryData, kingTract());

    expectBoundaryHint(result, `${TRACT_2010}. ${QUERY_LISTING}`, WIDTH);
    expect(errorOf(result).message).toBe('No data returned for tract in acs/acs5 (2019).');
    expect(hintOf(result)).toContain('a county is "051", not "51"');
    expect(dataCalls('acs/acs5', 2019)).toHaveLength(1);
  });

  it('census_compare_geographies: a 2020 tract GEOID on 2019 names the 2010 tracts and the listing first', async () => {
    king2019();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'tract',
      within: '53',
      within_county: '033',
      geographies: ['53033007101'],
      year: 2019,
    });

    expectBoundaryHint(
      result,
      `${TRACT_2010}. Omitting geographies, with the same within and within_county, lists every tract this vintage publishes, each GEOID carrying its tract.`,
      GEOID_GUIDANCE,
    );
  });

  it('census_query_data: a list returns the 2010 tract and names the 2020 one with the tract change', async () => {
    king2019();

    const result = await runToolContract(
      censusQueryData,
      kingTract({ geography_fips: '007101,007100' }),
    );

    expect(result.isError).not.toBe(true);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53033007100']);
    const notice = structured(result).notice ?? '';
    expect(notice).toContain(
      `No row came back for 1 of the 2 geography_fips codes: 007101. ${TRACT_2010}. ${QUERY_LISTING} The Census API matches each code literally`,
    );
    expect(readNotice(result)).toBe(notice);
  });

  it('census_compare_geographies: a list ranks the 2010 tract and names the 2020 one with the tract change', async () => {
    king2019();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'tract',
      within: '53',
      within_county: '033',
      geographies: ['53033007101', '53033007100'],
      year: 2019,
    });

    expect(result.isError).not.toBe(true);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53033007100']);
    const notice = structured(result).notice ?? '';
    expect(notice).toContain(
      `No tract matched 1 of the requested geographies: "53033007101". ${TRACT_2010}. Omitting geographies`,
    );
    expect(notice).toContain('. Entries must be a full GEOID');
    expect(readNotice(result)).toBe(notice);
  });

  it.each([
    ['block group "2"', { geography_level: 'block group', geography_fips: '2' }],
    ['block group "*"', { geography_level: 'block group', geography_fips: '*' }],
  ])(
    'census_query_data: a %s inside the 2020 tract on 2019 gets the tract-vintage hint',
    async (_label, level) => {
      king2019();

      const result = await runToolContract(
        censusQueryData,
        kingTract({ ...level, tract_fips: '007101' }),
      );

      expectBoundaryHint(
        result,
        `${TRACT_2010}, along with its block groups. ${QUERY_LISTING}`,
        WIDTH,
      );
    },
  );

  it('census_query_data: a block group GEOID carrying the 2020 tract on 2019 gets the tract-vintage hint', async () => {
    king2019();

    const result = await runToolContract(
      censusQueryData,
      kingTract({ geography_level: 'block group', geography_fips: '530330071012' }),
    );

    expectBoundaryHint(
      result,
      `${TRACT_2010}, along with its block groups. ${QUERY_LISTING}`,
      WIDTH,
    );
  });

  it('census_query_data: block "*" inside the 2020 tract on dec/pl 2010 gets the tract-vintage hint', async () => {
    king2019('dec/pl', 2010);

    const result = await runToolContract(
      censusQueryData,
      kingTract({
        dataset: 'dec/pl',
        year: 2010,
        geography_level: 'block',
        geography_fips: '*',
        tract_fips: '007101',
      }),
    );

    expectBoundaryHint(
      result,
      'dec/pl (2010) publishes census tracts as drawn for the 2010 Census, not the 2020 tracts census_resolve_geography returns — the 2020 Census split, merged, or renumbered many of them, so a 2020 tract code can be missing here, along with its blocks.',
      WIDTH,
    );
  });

  it('census_compare_geographies: a block group GEOID inside the 2020 tract on 2019 gets the tract-vintage hint', async () => {
    king2019();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'block group',
      within: '53',
      within_county: '033',
      geographies: ['530330071012'],
      year: 2019,
    });

    expectBoundaryHint(result, `${TRACT_2010}, along with its block groups.`, GEOID_GUIDANCE);
  });

  it('census_compare_geographies: a bare block group code on 2019 names no tract change, carrying no tract', async () => {
    king2019();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'block group',
      within: '53',
      within_county: '033',
      geographies: ['1', '3'],
      year: 2019,
    });

    expect(result.isError).not.toBe(true);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['530330071001']);
    const notice = structured(result).notice ?? '';
    expect(notice).toContain(
      'No block group matched 1 of the requested geographies: "3". Entries must be a full GEOID',
    );
    expect(notice).not.toContain('census tracts as drawn');
  });

  it.each([
    ['acs/acs5', 2009],
    ['dec/pl', 2000],
  ])('%s %i names 2000 tracts', async (dataset, year) => {
    king2019(dataset, year);

    const result = await runToolContract(censusQueryData, kingTract({ dataset, year }));

    expectBoundaryHint(
      result,
      `${dataset} (${year}) publishes census tracts as drawn for the 2000 Census`,
      WIDTH,
    );
  });

  it.each([
    ['a 2020 vintage', kingTract({ year: 2020, geography_fips: '999999' }), 2020],
    ['a tract-level "*"', kingTract({ geography_fips: '*', county_fips: '999' }), 2019],
    [
      'the county level',
      {
        ...kingTract({ geography_level: 'county', geography_fips: '999' }),
        county_fips: undefined,
      },
      2019,
    ],
    [
      'a block group "*" with a blank tract_fips',
      kingTract({
        geography_level: 'block group',
        geography_fips: '*',
        county_fips: '999',
        tract_fips: '',
      }),
      2019,
    ],
  ])('names no tract change for %s', async (_label, input, year) => {
    king2019('acs/acs5', year);

    const result = await runToolContract(censusQueryData, input);

    expect(errorOf(result).data.reason).toBe('no_data');
    expect(hintOf(result)).not.toContain('census tracts as drawn');
    expect(textOf(result)).not.toContain('census tracts as drawn');
  });

  /** Connecticut on acs/acs5 2021 and 2022: the eight counties, then the nine planning regions. */
  const connecticut = () => {
    servePublished('acs/acs5', 2021, [
      ['09', '001'],
      ['09', '005'],
      ['09', '001', '010101'],
    ]);
    servePublished('acs/acs5', 2022, [
      ['09', '110'],
      ['09', '190'],
      ['09', '190', '010101'],
    ]);
  };
  const ctCounty = (year: number, code: string) => ({
    variables: ['B01003_001E'],
    geography_level: 'county',
    geography_fips: code,
    parent_fips: '09',
    year,
  });

  it.each([
    [
      2021,
      '190',
      "Connecticut's county 190 is among the nine planning regions (110–190) that vintages from 2022 publish; acs/acs5 (2021) publishes the eight counties from before 2022 (001–015) in their place.",
    ],
    [
      2022,
      '001',
      "Connecticut's county 001 is among the eight counties from before 2022 (001–015); acs/acs5 (2022) publishes the nine planning regions (110–190) that replaced them.",
    ],
  ])(
    'census_query_data: a Connecticut county on %i in the other scheme (%s) names the scheme change',
    async (year, code, sentence) => {
      connecticut();

      const result = await runToolContract(censusQueryData, ctCounty(year, code));

      expectBoundaryHint(
        result,
        `${sentence} geography_fips "*" at the county level with parent_fips "09" lists them.`,
        WIDTH,
      );
      expect(textOf(result)).toContain('"`09`"');
    },
  );

  it('census_query_data: a tract scoped by a planning region on 2021 names the earlier counties', async () => {
    connecticut();

    const result = await runToolContract(censusQueryData, {
      ...ctCounty(2021, '010101'),
      geography_level: 'tract',
      county_fips: '190',
    });

    expectBoundaryHint(
      result,
      "Connecticut's county 190 is among the nine planning regions (110–190) that vintages from 2022 publish; acs/acs5 (2021) publishes the eight counties from before 2022 (001–015) in their place. Tracts and county subdivisions kept their codes and changed only county",
      WIDTH,
    );
    // A 2021 vintage is drawn on 2020 tracts, so no tract change is named.
    expect(hintOf(result)).not.toContain('census tracts as drawn');
  });

  it('census_query_data: a tract GEOID in a planning region on 2021 names the earlier counties', async () => {
    connecticut();

    const result = await runToolContract(censusQueryData, {
      variables: ['B01003_001E'],
      geography_level: 'tract',
      geography_fips: '09190010101',
      year: 2021,
    });

    expectBoundaryHint(
      result,
      `Connecticut's county 190 is among the nine planning regions (110–190) that vintages from 2022 publish; acs/acs5 (2021) publishes the eight counties from before 2022 (001–015) in their place. Tracts and county subdivisions kept their codes and changed only county: at either level, geography_fips "*" with county_fips "*" and parent_fips "09" lists each under the county this vintage publishes it in.`,
      WIDTH,
    );
  });

  it('census_query_data: a Connecticut county list names only the code of the other scheme', async () => {
    connecticut();

    const result = await runToolContract(censusQueryData, ctCounty(2021, '001,190'));

    expect(result.isError).not.toBe(true);
    const notice = structured(result).notice ?? '';
    expect(notice).toContain(
      "No row came back for 1 of the 2 geography_fips codes: 190. Connecticut's county 190 is among the nine planning regions",
    );
    expect(readNotice(result)).toBe(notice);
  });

  it('census_compare_geographies: a planning-region within_county on 2021 names the earlier counties', async () => {
    connecticut();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'tract',
      within: '09',
      within_county: '190',
      year: 2021,
    });

    expectBoundaryHint(
      result,
      'Tracts and county subdivisions kept their codes and changed only county: within_county "*" with within "09", and no geographies, lists each under the county this vintage publishes it in.',
      'Confirm tract is supported',
    );
  });

  it.each([
    ['GEOID', '09001'],
    ['bare code within "09"', '001'],
  ])(
    'census_compare_geographies: a pre-2022 county %s on 2022 names the planning regions',
    async (_label, entry) => {
      connecticut();

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        geography_level: 'county',
        within: '09',
        geographies: [entry],
        year: 2022,
      });

      expectBoundaryHint(
        result,
        'Connecticut\'s county 001 is among the eight counties from before 2022 (001–015); acs/acs5 (2022) publishes the nine planning regions (110–190) that replaced them. Omitting geographies at the county level with within "09" lists them.',
        GEOID_GUIDANCE,
      );
    },
  );

  /**
   * Below the county level a GEOID carries its county after the state, at a width set by the level.
   * Greenwich town (county subdivision 33620) sits in Fairfield County (001) on 2021 and in the
   * Western Connecticut planning region (190) from 2022.
   */
  it.each([
    ['county subdivision', '0919033620', ['09', '001', '33620']],
    ['tract', '09190010101', ['09', '001', '010101']],
    ['block group', '091900101011', ['09', '001', '010101', '1']],
  ])(
    'census_compare_geographies: a %s GEOID under a planning region on 2021 names the earlier counties',
    async (level, entry, published) => {
      servePublished('acs/acs5', 2021, [published]);

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B01003_001E'],
        geography_level: level,
        within: '09',
        within_county: '*',
        geographies: [entry],
        year: 2021,
      });

      expectBoundaryHint(
        result,
        'Connecticut\'s county 190 is among the nine planning regions (110–190) that vintages from 2022 publish; acs/acs5 (2021) publishes the eight counties from before 2022 (001–015) in their place. Tracts and county subdivisions kept their codes and changed only county: within_county "*" with within "09", and no geographies, lists each under the county this vintage publishes it in.',
        GEOID_GUIDANCE,
      );
    },
  );

  it.each([
    [2021, '001'],
    [2022, '190'],
  ])(
    'census_query_data names no scheme change for a county in the scheme %i publishes (%s)',
    async (year, code) => {
      connecticut();

      const result = await runToolContract(censusQueryData, ctCounty(year, `${code},999`));

      expect(result.isError).not.toBe(true);
      expect(structured(result).notice).toContain('No row came back for 1 of the 2');
      expect(structured(result).notice).not.toContain('planning regions');
    },
  );

  it('census_query_data describes the boundary guidance its notice can carry', () => {
    expect(censusQueryData.enrichment?.notice.description).toContain(
      'for a list of tracts on a vintage before 2020 or of Connecticut or Guam counties in the other county scheme, which boundaries that vintage publishes',
    );
  });

  /**
   * The Census API matches a level name regardless of case, so "Tract" and "County" reach the rows
   * "tract" and "county" do; the guidance keyed on the level follows them, and the request carries
   * the level as geography.json names it.
   */
  it.each([
    ['Tract', {}, `${TRACT_2010}. ${QUERY_LISTING}`, 'tract:007101'],
    [
      'Block Group',
      { geography_fips: '2', tract_fips: '007101' },
      `${TRACT_2010}, along with its block groups. ${QUERY_LISTING}`,
      'block group:2',
    ],
  ])(
    'census_query_data: geography_level %j on 2019 names the 2010 tracts',
    async (level, extra, boundary, request) => {
      king2019();

      const result = await runToolContract(
        censusQueryData,
        kingTract({ geography_level: level, ...extra }),
      );

      expectBoundaryHint(result, boundary, WIDTH);
      expect(dataCalls('acs/acs5', 2019).map((url) => url.searchParams.get('for'))).toEqual([
        request,
      ]);
    },
  );

  it('census_query_data: geography_level "County" names the scheme change for a Connecticut county', async () => {
    connecticut();

    const result = await runToolContract(censusQueryData, {
      ...ctCounty(2021, '190'),
      geography_level: 'County',
    });

    expectBoundaryHint(
      result,
      `Connecticut's county 190 is among the nine planning regions (110–190) that vintages from 2022 publish; acs/acs5 (2021) publishes the eight counties from before 2022 (001–015) in their place. geography_fips "*" at the county level with parent_fips "09" lists them.`,
      WIDTH,
    );
  });

  it('census_query_data: a " County " list names the scheme change for its unmatched code', async () => {
    connecticut();

    const result = await runToolContract(censusQueryData, {
      ...ctCounty(2021, '001,190'),
      geography_level: ' County ',
    });

    expect(result.isError).not.toBe(true);
    const notice = structured(result).notice ?? '';
    expect(notice).toContain(
      "No row came back for 1 of the 2 geography_fips codes: 190. Connecticut's county 190 is among the nine planning regions",
    );
    expect(readNotice(result)).toBe(notice);
  });

  it('census_compare_geographies: geography_level "Tract" names the 2010 tracts for an unmatched tract', async () => {
    king2019();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'Tract',
      within: '53',
      within_county: '033',
      geographies: ['53033007101'],
      year: 2019,
    });

    expectBoundaryHint(
      result,
      `${TRACT_2010}. Omitting geographies, with the same within and within_county, lists every tract this vintage publishes, each GEOID carrying its tract.`,
      GEOID_GUIDANCE,
    );
  });

  it('census_compare_geographies: geography_level "Tract" is sent as geography.json names it', async () => {
    king2019();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'Tract',
      within: '53',
      within_county: '033',
      year: 2019,
    });

    expect(result.isError).not.toBe(true);
    expect(dataCalls('acs/acs5', 2019).map((url) => url.searchParams.get('for'))).toEqual([
      'tract:*',
    ]);
  });

  it('census_compare_geographies: geography_level "Block Group" names the 2010 tracts for an unmatched block group GEOID', async () => {
    king2019();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'Block Group',
      within: '53',
      within_county: '033',
      geographies: ['530330071012'],
      year: 2019,
    });

    expectBoundaryHint(result, `${TRACT_2010}, along with its block groups.`, GEOID_GUIDANCE);
  });

  it('census_compare_geographies: geography_level "County" names the planning regions for a pre-2022 county', async () => {
    connecticut();

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B01003_001E'],
      geography_level: 'County',
      within: '09',
      geographies: ['001'],
      year: 2022,
    });

    expectBoundaryHint(
      result,
      'Connecticut\'s county 001 is among the eight counties from before 2022 (001–015); acs/acs5 (2022) publishes the nine planning regions (110–190) that replaced them. Omitting geographies at the county level with within "09" lists them.',
      GEOID_GUIDANCE,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// #100 — a full GEOID in geography_fips is read as its parents and its level code
// ---------------------------------------------------------------------------------------------

/**
 * Modelled on api.census.gov answers to acs/acs5 2021 and 2022 probed on 2026-11-26: each `for=`
 * member is matched literally against the level's own code, so a full GEOID ("53053" at county)
 * matches nothing, alone (HTTP 204) or in a list (left out), and every row carries its parent
 * columns ahead of the level's own. The levels take the parents and wildcards the 2022
 * geography.json lists. Codes and names are the published ones; only Pierce County's population
 * (918,993) is the published figure, the rest are the fixture's own.
 */
describe('a full GEOID in geography_fips is read as its parents and its level code (#100)', () => {
  const PARENT_COLUMNS: Readonly<Record<string, string[]>> = {
    county: ['state'],
    place: ['state'],
    'state legislative district (upper chamber)': ['state'],
    tract: ['state', 'county'],
    'block group': ['state', 'county', 'tract'],
    'zip code tabulation area': [],
  };

  /** A published geography: its level, its codes from the state down, its name, its population. */
  type Published = [level: string, codes: string[], name: string, population: string];
  const PUBLISHED_2022: Published[] = [
    ['county', ['06', '037'], 'Los Angeles County, California', '9800'],
    ['county', ['29', '213'], 'Taney County, Missouri', '5600'],
    ['county', ['53', '033'], 'King County, Washington', '2200'],
    ['county', ['53', '053'], 'Pierce County, Washington', '918993'],
    ['county', ['53', '061'], 'Snohomish County, Washington', '8200'],
    ['place', ['53', '53545'], 'Pasco city, Washington', '7700'],
    [
      'state legislative district (upper chamber)',
      ['53', '001'],
      'Senate District 1, Washington',
      '9000',
    ],
    [
      'state legislative district (upper chamber)',
      ['02', '00A'],
      'Senate District A, Alaska',
      '35000',
    ],
    ['tract', ['29', '213', '480108'], 'Census Tract 4801.08; Taney County; Missouri', '4100'],
    ['tract', ['53', '033', '007101'], 'Census Tract 71.01; King County; Washington', '3700'],
    [
      'block group',
      ['53', '033', '007101', '1'],
      'Block Group 1; Census Tract 71.01; King County; Washington',
      '1200',
    ],
  ];
  /** acs/acs5 2021 publishes Connecticut's eight counties, so planning region 110 has no row. */
  const PUBLISHED_2021: Published[] = [
    ['county', ['09', '001'], 'Fairfield County, Connecticut', '9500'],
    ['county', ['09', '003'], 'Hartford County, Connecticut', '8900'],
  ];

  const serveYear = (year: number, published: Published[]) => {
    routes.push(
      {
        match: (u) => u.pathname === `${at('acs/acs5', year)}/variables.json`,
        respond: () => ({ variables: acsVariables }),
      },
      {
        match: (u) => u.pathname === `${at('acs/acs5', year)}/geography.json`,
        respond: () => ({
          fips: [
            { name: 'state', geoLevelDisplay: '040' },
            {
              name: 'county',
              geoLevelDisplay: '050',
              requires: ['state'],
              wildcard: ['state'],
              optionalWithWCFor: 'state',
            },
            {
              name: 'place',
              geoLevelDisplay: '160',
              requires: ['state'],
              wildcard: ['state'],
              optionalWithWCFor: 'state',
            },
            {
              name: 'state legislative district (upper chamber)',
              geoLevelDisplay: '610',
              requires: ['state'],
            },
            {
              name: 'tract',
              geoLevelDisplay: '140',
              requires: ['state', 'county'],
              wildcard: ['county'],
              optionalWithWCFor: 'county',
            },
            {
              name: 'block group',
              geoLevelDisplay: '150',
              requires: ['state', 'county', 'tract'],
              wildcard: ['county', 'tract'],
              optionalWithWCFor: 'tract',
            },
            { name: 'zip code tabulation area', geoLevelDisplay: '860' },
          ],
        }),
      },
    );
    serveData('acs/acs5', year, (url) => {
      const get = getList(url);
      const [level = '', target = ''] = (url.searchParams.get('for') ?? '').split(':');
      const parents = PARENT_COLUMNS[level] ?? [];
      const scope = (url.searchParams.get('in') ?? '').split(' ').filter(Boolean);
      const targets = target.split(',').map((member) => member.trim());
      const rows = published.filter(
        ([rowLevel, codes]) =>
          rowLevel === level &&
          scope.every((part) => {
            const [column = '', code] = part.split(':');
            return code === '*' || code === codes[parents.indexOf(column)];
          }) &&
          (target === '*' || targets.includes(codes.at(-1) ?? '')),
      );
      if (rows.length === 0) return new Response(null, { status: 204 });
      return [
        [...get, ...parents, level],
        ...rows.map(([, codes, name, population]) => [
          ...get.map((column) => (column === 'NAME' ? name : population)),
          ...codes,
        ]),
      ];
    });
  };

  beforeEach(() => {
    serveYear(2022, PUBLISHED_2022);
    serveYear(2021, PUBLISHED_2021);
  });

  const query = (
    geography_level: string,
    geography_fips: string,
    extra: Record<string, unknown> = {},
  ) =>
    runToolContract(censusQueryData, {
      variables: ['B01003_001E'],
      year: 2022,
      geography_level,
      geography_fips,
      ...extra,
    });

  /** The `for` and `in` clauses of each data request that went out. */
  const sent = (year = 2022) =>
    dataCalls('acs/acs5', year).map((url) => [
      url.searchParams.get('for'),
      url.searchParams.get('in'),
    ]);

  const namesOf = (result: { structuredContent?: unknown }) =>
    structured(result).rows.map((row) => row.geography_name);

  const hintOf = (result: { structuredContent?: unknown }) =>
    (errorOf(result).data.recovery as { hint: string }).hint;

  /** content[]'s Recovery paragraph, read back with each code span's text in place of its marker. */
  const recoveryShown = (result: { content: Array<{ type: string; text?: string }> }) =>
    readParagraphs(textOf(result))
      .find((p) => p.startsWith('Recovery: '))
      ?.slice('Recovery: '.length)
      .replace(/«code_inline:([^»]*)»/g, '$1');

  it.each([
    ['county', '053', { parent_fips: '53' }, 'state:53', ['Pierce County, Washington']],
    [
      'county',
      '*',
      { parent_fips: '53' },
      'state:53',
      ['King County, Washington', 'Pierce County, Washington', 'Snohomish County, Washington'],
    ],
    ['place', '53545', { parent_fips: '53' }, 'state:53', ['Pasco city, Washington']],
  ])(
    'sends %s %j as written and returns its rows (characterization)',
    async (level, fips, extra, scope, names) => {
      const result = await query(level, fips, extra);

      expect(sent()).toEqual([[`${level}:${fips}`, scope]]);
      expect(namesOf(result)).toEqual(names);
    },
  );

  it.each([
    ['county', '51', { parent_fips: '53' }, 'state:53'],
    ['zip code tabulation area', '5398109', {}, null],
  ])(
    'sends %s %j as written and finds no row (characterization)',
    async (level, fips, extra, scope) => {
      const result = await query(level, fips, extra);

      expect(sent()).toEqual([[`${level}:${fips}`, scope]]);
      expect(errorOf(result).data.reason).toBe('no_data');
      expect(hintOf(result)).toContain('a county is "051", not "51"');
      expect(hintOf(result)).not.toContain('is a GEOID in');
    },
  );

  it('adds no GEOID form to the no_data hint of a ZCTA (characterization)', async () => {
    const result = await query('zip code tabulation area', '5398109');
    expect(hintOf(result)).not.toContain('GEOID');
  });

  it.each([
    ['53001', {}, '001', '53', '53001'],
    ['53001', { parent_fips: '53' }, '001', '53', '53001'],
    ['00A', { parent_fips: '02' }, '00A', '02', '0200A'],
    // A district code with letters reads as a GEOID too, alone or under its own state.
    ['0200A', {}, '00A', '02', '0200A'],
    ['0200A', { parent_fips: '02' }, '00A', '02', '0200A'],
  ] as const)(
    'matches upper legislative district input %j under %j',
    async (input, extra, code, state, geoid) => {
      const result = await query('state legislative district (upper chamber)', input, extra);
      expect(sent()).toEqual([
        [`state legislative district (upper chamber):${code}`, `state:${state}`],
      ]);
      expect(structured(result).rows).toMatchObject([
        { geography_fips: code, geography_geoid: geoid },
      ]);
      expect(textOf(result)).toContain(`\`${geoid}\``);
    },
  );

  it('keeps "53053,061" with no parent_fips parent_required, unchanged (characterization)', async () => {
    const result = await query('county', '53053,061');

    expect(errorOf(result).data).toMatchObject({
      reason: 'parent_required',
      missingParents: ['state'],
    });
    expect(hintOf(result)).toBe(
      'To query this level, add parent_fips (census_resolve_geography returns it as state_fips).',
    );
    expect(sent()).toEqual([]);
  });

  it('reads "53053" under parent_fips "53" as county 053 and returns Pierce County', async () => {
    const result = await query('county', '53053', { parent_fips: '53' });

    expect(result.isError).toBeFalsy();
    expect(sent()).toEqual([['county:053', 'state:53']]);
    const [row] = structured(result).rows;
    expect(row).toMatchObject({
      geography_name: 'Pierce County, Washington',
      geography_fips: '053',
      geography_geoid: '53053',
    });
    expect(row?.variables.B01003_001E?.estimate).toBe(918993);
    expect(textOf(result)).toContain('### Pierce County, Washington');
    expect(textOf(result)).toContain('918,993');
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('returns "53053,053" as Pierce County once, with no unmatched notice', async () => {
    const result = await query('county', '53053,053', { parent_fips: '53' });

    expect(sent()).toEqual([['county:053', 'state:53']]);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53053']);
    expect(paged(result).totalCount).toBe(1);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('reads tract "29213480108" under parent_fips "29" as tract 480108 of county 213', async () => {
    const result = await query('tract', '29213480108', { parent_fips: '29' });

    expect(sent()).toEqual([['tract:480108', 'state:29 county:213']]);
    expect(namesOf(result)).toEqual(['Census Tract 4801.08; Taney County; Missouri']);
    expect(textOf(result)).toContain('### Census Tract 4801.08; Taney County; Missouri');
  });

  it.each([
    ['county', '53053', 'county:053', 'state:53', 'Pierce County, Washington'],
    [
      'tract',
      '53033007101',
      'tract:007101',
      'state:53 county:033',
      'Census Tract 71.01; King County; Washington',
    ],
  ])(
    'reads the parents of %s %j from its prefix when no parent is given',
    async (level, fips, target, scope, name) => {
      const result = await query(level, fips);

      expect(result.isError).toBeFalsy();
      expect(sent()).toEqual([[target, scope]]);
      expect(namesOf(result)).toEqual([name]);
    },
  );

  it('reads a block group GEOID as its tract as well, under the given state and county', async () => {
    const result = await query('block group', '530330071011', {
      parent_fips: '53',
      county_fips: '033',
    });

    expect(sent()).toEqual([['block group:1', 'state:53 county:033 tract:007101']]);
    expect(namesOf(result)).toEqual(['Block Group 1; Census Tract 71.01; King County; Washington']);
  });

  it('returns two rows for "53053,061" under parent_fips "53"', async () => {
    const result = await query('county', '53053,061', { parent_fips: '53' });

    expect(sent()).toEqual([['county:053,061', 'state:53']]);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53053', '53061']);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('keeps "53033,06037" with no parent_fips parent_required, naming census_compare_geographies or a call per state', async () => {
    const result = await query('county', '53033,06037');

    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'parent_required', missingParents: ['state'] });
    expect(hintOf(result)).toBe(
      'To query this level, add parent_fips (census_resolve_geography returns it as state_fips). The geography_fips GEOIDs name more than one state (53 and 06), and one call takes one parent_fips: pass them as geographies to census_compare_geographies, or make one call per state.',
    );
    expect(recoveryShown(result)).toBe(hintOf(result));
    expect(repeatsBetween(error.message, hintOf(result))).toEqual([]);
    expect(sent()).toEqual([]);
  });

  it('retains cross-state GEOID guidance for a wildcard state before any data request', async () => {
    const result = await query('county', '53033,06037', { parent_fips: '*' });
    expect(errorOf(result).data).toMatchObject({
      reason: 'parent_required',
      missingParents: ['state'],
    });
    expect(hintOf(result)).toContain('set parent_fips to one 2-digit state FIPS');
    expect(hintOf(result)).toContain(
      'pass them as geographies to census_compare_geographies, or make one call per state',
    );
    expect(recoveryShown(result)).toBe(hintOf(result));
    expect(sent()).toEqual([]);
  });

  it('offers per-state queries for cross-state GEOIDs with a predicate list', async () => {
    const result = await query('county', '53033,06037', {
      parent_fips: '*',
      predicates: { GEO_ID: ['0500000US53033', '0500000US06037'] },
    });

    expect(errorOf(result).data).toMatchObject({ reason: 'parent_required' });
    expect(hintOf(result)).toContain('make one call per state');
    expect(hintOf(result)).not.toContain('census_compare_geographies');
    expect(recoveryShown(result)).toBe(hintOf(result));
    expect(sent()).toEqual([]);
  });

  it.each([
    [
      'county',
      '06037',
      { parent_fips: '53' },
      ['county:06037', 'state:53'],
      '"06037" is a GEOID in state 06, not parent_fips "53", so it was sent as written; query it as geography_fips "037" with parent_fips "06".',
      ['037', '06'],
    ],
    [
      'tract',
      '53033007101',
      { parent_fips: '53', county_fips: '061' },
      ['tract:53033007101', 'state:53 county:061'],
      '"53033007101" is a GEOID in county 033, not county_fips "061", so it was sent as written; query it as geography_fips "007101" with parent_fips "53" and county_fips "033".',
      ['007101', '53', '033'],
    ],
    [
      // The county is read from the GEOID, so the call to make names it beside the state.
      'tract',
      '06037007101',
      { parent_fips: '53' },
      ['tract:06037007101', 'state:53 county:037'],
      '"06037007101" is a GEOID in state 06, not parent_fips "53", so it was sent as written; query it as geography_fips "007101" with parent_fips "06" and county_fips "037".',
      ['007101', '06', '037'],
    ],
    [
      'tract',
      '06037007101',
      { parent_fips: '53', county_fips: '033' },
      ['tract:06037007101', 'state:53 county:033'],
      '"06037007101" is a GEOID in state 06 and county 037, not parent_fips "53" and county_fips "033", so it was sent as written; query it as geography_fips "007101" with parent_fips "06" and county_fips "037".',
      ['007101', '06', '037'],
    ],
  ])(
    'sends %s %j under %j, which it contradicts, as written and names the code and parents to send',
    async (level, fips, extra, request, sentence, literals) => {
      const result = await query(level, fips, extra);

      expect(sent()).toEqual([request]);
      const error = errorOf(result);
      expect(error.data.reason).toBe('no_data');
      expect(hintOf(result)).toContain(sentence);
      // The values to send back reach content[] as code spans, and the hint reads back whole.
      for (const value of literals) expect(textOf(result)).toContain(`"\`${value}\`"`);
      expect(recoveryShown(result)).toBe(hintOf(result));
      expect(repeatsBetween(error.message, hintOf(result))).toEqual([]);
    },
  );

  it('names only the contradicting member of a list, with the code and parent to send', async () => {
    const result = await query('county', '53053,06037', { parent_fips: '53' });

    expect(sent()).toEqual([['county:053,06037', 'state:53']]);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53053']);
    const notice = structured(result).notice as string;
    expect(notice).toBe(
      'No row came back for 1 of the 2 geography_fips codes: 06037. "06037" is a GEOID in state 06, not parent_fips "53", so it was sent as written; query it as geography_fips "037" with parent_fips "06". The Census API matches each code literally, width and case included, and leaves out one it publishes nothing for in this query, so check each against the codes that did come back, such as "053" or its full GEOID "53053".',
    );
    expect(readNotice(result)).toBe(notice);
  });

  it('judges GEOID members against every matched row, not the page', async () => {
    const result = await query('county', '53053,53061', { parent_fips: '53', limit: 1, offset: 1 });

    expect(sent()).toEqual([['county:053,061', 'state:53']]);
    expect(structured(result).rows.map((row) => row.geography_geoid)).toEqual(['53061']);
    expect(paged(result).totalCount).toBe(2);
    const notice = structured(result).notice as string;
    expect(notice).toContain('Rows 2–2 of 2');
    expect(notice).not.toContain('geography_fips codes');
  });

  it('offers no parent_fips narrowing for a page whose state the GEOIDs supplied', async () => {
    const result = await query('county', '53033,53053,53061', { limit: 1 });

    expect(sent()).toEqual([['county:033,053,061', 'state:53']]);
    expect(structured(result).notice).toBe(
      'Rows 1–1 of 3, in GEOID order — not a ranking or a sample. To see more, call again with offset: 1 for the next page, raise limit (max 500), or use census_compare_geographies to rank rather than list.',
    );
  });

  it('names the levels a GEOID is read at, and how it is read, in the geography_fips description', () => {
    const description = censusQueryData.input.shape.geography_fips.description;

    expect(description).toContain(
      'A full GEOID, as geography_geoid returns it, is also accepted at the levels whose GEOID carries its parents (county, place, school district (elementary), school district (secondary), school district (unified), school district administrative area, state legislative district (upper chamber), state legislative district (lower chamber), economic place, workforce investment area, congressional district, county subdivision, estate, tract, block group, and block): it is read as those parents and the level code, so "53053" is county "053" with parent_fips "53", and "0200B" is state legislative district (upper chamber) "00B" with parent_fips "02". The parent codes are digits, as is the level code everywhere but a congressional district, whose code can also hold uppercase letters, and a state legislative district, whose code can also hold uppercase letters and a hyphen.',
    );
    expect(description).toContain(
      'Full GEOIDs spanning several states or counties also work in one call (with parents omitted or "*") on ucgid-capable vintages for county, county subdivision, estate, block, tract, block group, place (except ecnbasic 2012/2017), economic place (except abscs 2017), and school districts; congressional and state legislative districts and vintages without ucgid (such as nonemp 1997–2007) still need one parent per call.',
    );
  });

  it('quotes an unmatched GEOID member as the caller wrote it, not as it was sent', async () => {
    const result = await query('county', '53053,53099', { parent_fips: '53' });

    expect(sent()).toEqual([['county:053,099', 'state:53']]);
    const notice = structured(result).notice as string;
    expect(notice).toContain('No row came back for 1 of the 2 geography_fips codes: 53099.');
    expect(notice).not.toContain('is a GEOID in');
  });

  it.each([
    [
      'county',
      '51',
      { parent_fips: '53' },
      'a county is "051", not "51". A full county GEOID (5 digits) is also accepted, read as its state code plus the 3-digit county code; parent_fips can then be omitted, and must match the GEOID when given. If the level itself is in doubt',
    ],
    [
      'tract',
      '999999',
      { parent_fips: '53', county_fips: '033' },
      'a county is "051", not "51". A full tract GEOID (11 digits) is also accepted, read as its state and county codes plus the 6-digit tract code; parent_fips and county_fips can then be omitted, and must match the GEOID when given. If the level itself is in doubt',
    ],
    [
      'state legislative district (upper chamber)',
      '00Z',
      { parent_fips: '02' },
      'a county is "051", not "51". A full state legislative district (upper chamber) GEOID (5 characters) is also accepted, read as its state code plus the 3-character state legislative district (upper chamber) code, which can hold digits, uppercase letters, and hyphens; parent_fips can then be omitted, and must match the GEOID when given. If the level itself is in doubt',
    ],
  ])(
    'adds the %s GEOID form to the width guidance of a no_data hint',
    async (level, fips, extra, guidance) => {
      const result = await query(level, fips, extra);

      expect(errorOf(result).data.reason).toBe('no_data');
      expect(hintOf(result)).toContain(guidance);
      expect(recoveryShown(result)).toBe(hintOf(result));
    },
  );

  it('names the planning-region change for "09110" on 2021, its state read from the prefix', async () => {
    const result = await query('county', '09110', { year: 2021 });

    expect(sent(2021)).toEqual([['county:110', 'state:09']]);
    expect(errorOf(result).data.reason).toBe('no_data');
    expect(hintOf(result)).toContain(
      `Connecticut's county 110 is among the nine planning regions (110–190) that vintages from 2022 publish; acs/acs5 (2021) publishes the eight counties from before 2022 (001–015) in their place. geography_fips "*" at the county level with parent_fips "09" lists them.`,
    );
    expect(textOf(result)).toContain('"`09`"');
    expect(recoveryShown(result)).toBe(hintOf(result));
  });

  it('names the planning-region change for an unmatched "09110" in a 2021 list of GEOIDs', async () => {
    const result = await query('county', '09001,09110', { year: 2021 });

    expect(sent(2021)).toEqual([['county:001,110', 'state:09']]);
    expect(namesOf(result)).toEqual(['Fairfield County, Connecticut']);
    const notice = structured(result).notice as string;
    expect(notice).toContain(
      "No row came back for 1 of the 2 geography_fips codes: 09110. Connecticut's county 110 is among the nine planning regions",
    );
    expect(readNotice(result)).toBe(notice);
  });
});

// ---------------------------------------------------------------------------------------------
// #97 — dec/pl 2000 lists a whole-number tract by 4 digits
// ---------------------------------------------------------------------------------------------

/**
 * Modelled on api.census.gov answers probed on 2026-11-26. dec/pl 2000 lists King County's Tract 71
 * as "0071" (GEOID 53033007100, PL001001 1,809) beside Tract 4.01 as "000401", and answers
 * `for=tract:007100` and blocks under `in=…tract:007100` with a 204, as it answers `tract:0004`.
 * acs/acs5 2009 and dec/pl 2010 list Tract 71 as "007100". Tract 71's and Block 1000's (87)
 * populations are the published ones; the rest are the fixture's own.
 */
describe('dec/pl 2000 reads a 6-digit whole-number tract as the 4 digits it lists (#97)', () => {
  const PARENT_COLUMNS: Readonly<Record<string, string[]>> = {
    county: ['state'],
    tract: ['state', 'county'],
    block: ['state', 'county', 'tract'],
  };
  const plVariables = {
    PL001001: { label: 'Total', concept: 'RACE', predicateType: 'int' },
  };
  const SHORTENED =
    'dec/pl (2000) lists a census tract whose 6-digit code ends in 00 by its first 4 digits, so';

  /** A published geography: its level, its codes from the state down, its name, its population. */
  type Published = [level: string, codes: string[], name: string, population: string];
  const KING_2000: Published[] = [
    ['tract', ['53', '033', '000401'], 'Census Tract 4.01, King County, Washington', '4100'],
    ['tract', ['53', '033', '0071'], 'Census Tract 71, King County, Washington', '1809'],
    [
      'block',
      ['53', '033', '0071', '1000'],
      'Block 1000, Census Tract 71, King County, Washington',
      '87',
    ],
    [
      'block',
      ['53', '033', '0071', '1001'],
      'Block 1001, Census Tract 71, King County, Washington',
      '40',
    ],
  ];
  const KING_6_DIGITS: Published[] = [
    ['tract', ['53', '033', '007100'], 'Census Tract 71, King County, Washington', '2000'],
  ];

  const serve = (dataset: string, year: number, published: Published[]) => {
    routes.push(
      {
        match: (u) => u.pathname === `${at(dataset, year)}/variables.json`,
        respond: () => ({ variables: { ...acsVariables, ...plVariables } }),
      },
      {
        match: (u) => u.pathname === `${at(dataset, year)}/geography.json`,
        respond: () => ({
          fips: [
            { name: 'state', geoLevelDisplay: '040' },
            {
              name: 'county',
              geoLevelDisplay: '050',
              requires: ['state'],
              wildcard: ['state'],
              optionalWithWCFor: 'state',
            },
            {
              name: 'block',
              geoLevelDisplay: '100',
              requires: ['state', 'county', 'tract'],
              wildcard: ['county', 'tract'],
              optionalWithWCFor: 'tract',
            },
            {
              name: 'tract',
              geoLevelDisplay: '140',
              requires: ['state', 'county'],
              wildcard: ['county'],
              optionalWithWCFor: 'county',
            },
          ],
        }),
      },
    );
    serveData(dataset, year, (url) => {
      const get = getList(url);
      const [level = '', target = ''] = (url.searchParams.get('for') ?? '').split(':');
      const parents = PARENT_COLUMNS[level] ?? [];
      const scope = (url.searchParams.get('in') ?? '').split(' ').filter(Boolean);
      const targets = target.split(',').map((member) => member.trim());
      const rows = published.filter(
        ([rowLevel, codes]) =>
          rowLevel === level &&
          scope.every((part) => {
            const [column = '', code] = part.split(':');
            return code === '*' || code === codes[parents.indexOf(column)];
          }) &&
          (target === '*' || targets.includes(codes.at(-1) ?? '')),
      );
      if (rows.length === 0) return new Response(null, { status: 204 });
      return [
        [...get, ...parents, level],
        ...rows.map(([, codes, name, population]) => [
          ...get.map((column) => (column === 'NAME' ? name : population)),
          ...codes,
        ]),
      ];
    });
  };

  beforeEach(() => {
    serve('dec/pl', 2000, KING_2000);
    serve('acs/acs5', 2009, KING_6_DIGITS);
    serve('dec/pl', 2010, KING_6_DIGITS);
  });

  const KING = { parent_fips: '53', county_fips: '033' };
  const query = (geography_fips: string, extra: Record<string, unknown> = {}) =>
    runToolContract(censusQueryData, {
      variables: ['PL001001'],
      dataset: 'dec/pl',
      year: 2000,
      geography_level: 'tract',
      geography_fips,
      ...extra,
    });

  /** The `for` and `in` clauses of each data request that went out. */
  const sent = (dataset = 'dec/pl', year = 2000) =>
    dataCalls(dataset, year).map((url) => [
      url.searchParams.get('for'),
      url.searchParams.get('in'),
    ]);

  const geoidsOf = (result: { structuredContent?: unknown }) =>
    structured(result).rows.map((row) => row.geography_geoid);

  const hintOf = (result: { structuredContent?: unknown }) =>
    (errorOf(result).data.recovery as { hint: string }).hint;

  /** content[]'s Recovery paragraph, read back with each code span's text in place of its marker. */
  const recoveryShown = (result: { content: Array<{ type: string; text?: string }> }) =>
    readParagraphs(textOf(result))
      .find((p) => p.startsWith('Recovery: '))
      ?.slice('Recovery: '.length)
      .replace(/«code_inline:([^»]*)»/g, '$1');

  it('sends tract "007100" as "0071" and returns Tract 71, naming the code it was read as', async () => {
    const result = await query('007100', KING);

    expect(result.isError).toBeFalsy();
    expect(sent()).toEqual([['tract:0071', 'state:53 county:033']]);
    const [row] = structured(result).rows as Array<Record<string, unknown>>;
    expect(row).toMatchObject({
      geography_name: 'Census Tract 71, King County, Washington',
      geography_fips: '0071',
      geography_geoid: '53033007100',
    });
    expect(structured(result).rows[0]?.variables.PL001001?.estimate).toBe(1809);
    expect(textOf(result)).toContain('1,809');
    const notice = structured(result).notice;
    expect(notice).toBe(`${SHORTENED} "007100" was read as "0071".`);
    expect(readNotice(result)).toBe(notice);
  });

  it('sends tract_fips "007100" as "0071" and returns the blocks of Tract 71', async () => {
    const result = await query('*', { geography_level: 'block', ...KING, tract_fips: '007100' });

    expect(sent()).toEqual([['block:*', 'state:53 county:033 tract:0071']]);
    expect(structured(result).rows.map((row) => row.geography_name)).toEqual([
      'Block 1000, Census Tract 71, King County, Washington',
      'Block 1001, Census Tract 71, King County, Washington',
    ]);
    expect(structured(result).rows[0]?.variables.PL001001?.estimate).toBe(87);
    expect(structured(result).notice).toBe(`${SHORTENED} "007100" was read as "0071".`);
  });

  it('accepts the short parent through paging and emits canonical block GEOIDs', async () => {
    const args = { geography_level: 'block', ...KING, tract_fips: '0071', limit: 1 };
    const first = await query('*', args);
    const second = await query('*', { ...args, offset: 1 });
    const past = await query('*', { ...args, offset: 2 });

    expect(sent()).toEqual(
      Array.from({ length: 3 }, () => ['block:*', 'state:53 county:033 tract:0071']),
    );
    expect(geoidsOf(first)).toEqual(['530330071001000']);
    expect(textOf(first)).toContain('`530330071001000`');
    expect(first.structuredContent).toMatchObject({ truncated: true, nextOffset: 1 });
    expect(geoidsOf(second)).toEqual(['530330071001001']);
    expect(geoidsOf(past)).toEqual([]);
    expect(past.structuredContent).toMatchObject({ truncated: false, totalCount: 2 });
  });

  it('returns "0071,007100,000401" as two rows with no unmatched-code notice', async () => {
    const result = await query('0071,007100,000401', KING);

    expect(sent()).toEqual([['tract:0071,000401', 'state:53 county:033']]);
    expect(geoidsOf(result)).toEqual(['53033000401', '53033007100']);
    expect(structured(result).notice).toBe(`${SHORTENED} "007100" was read as "0071".`);
  });

  it.each([
    ['tract', '53033007100', 'tract:0071', 'state:53 county:033', ['53033007100'], true],
    ['tract', '530330071', 'tract:0071', 'state:53 county:033', ['53033007100'], false],
    [
      'block',
      '530330071001000',
      'block:1000',
      'state:53 county:033 tract:0071',
      ['530330071001000'],
      true,
    ],
    [
      'block',
      '5303300711000',
      'block:1000',
      'state:53 county:033 tract:0071',
      ['530330071001000'],
      false,
    ],
  ])(
    'reads the %s GEOID %j, with no parent given, as %j under %j',
    async (level, fips, target, scope, geoids, noticed) => {
      const result = await query(fips, { geography_level: level });

      expect(result.isError).toBeFalsy();
      expect(sent()).toEqual([[target, scope]]);
      expect(geoidsOf(result)).toEqual(geoids);
      expect(structured(result).notice).toBe(
        noticed ? `${SHORTENED} "007100" was read as "0071".` : undefined,
      );
    },
  );

  it.each([
    ['0071', 'tract:0071'],
    ['000401', 'tract:000401'],
  ])('sends %j as written and returns its row with no notice', async (fips, target) => {
    const result = await query(fips, KING);

    expect(sent()).toEqual([[target, 'state:53 county:033']]);
    expect(geoidsOf(result)).toHaveLength(1);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('keeps "0004" no_data, sent as written, with no shortened code named', async () => {
    const result = await query('0004', KING);

    expect(sent()).toEqual([['tract:0004', 'state:53 county:033']]);
    expect(errorOf(result).data.reason).toBe('no_data');
    // The whole hint, so a 4-digit code that gained a shortened-code sentence, or lost the
    // boundary-vintage cause ahead of the width guidance, fails here.
    expect(hintOf(result)).toBe(
      'dec/pl (2000) publishes census tracts as drawn for the 2000 Census, not the 2020 tracts census_resolve_geography returns — the 2020 Census split, merged, or renumbered many of them, so a 2020 tract code can be missing here. geography_fips "*" at geography_level "tract", with the same parent_fips and county_fips, lists the tracts this vintage publishes. Confirm the FIPS codes exist in dec/pl (2000) — census_resolve_geography returns them for a place name, and geography_fips "*" lists the districts, urban areas, and American Indian areas it cannot name. The Census API matches geography_fips literally at the width of its level, so a short code finds nothing: a county is "051", not "51". A full tract GEOID (11 digits, or 9 with a whole-number tract in the 4 digits dec/pl (2000) lists it by) is also accepted, read as its state and county codes plus the 6-digit tract code; parent_fips and county_fips can then be omitted, and must match the GEOID when given. If the level itself is in doubt, call census_list_geographies.',
    );
  });

  it.each([
    ['acs/acs5', 2009],
    ['dec/pl', 2010],
  ])('sends "007100" on %s %i as written', async (dataset, year) => {
    const result = await query('007100', { dataset, year, ...KING });

    expect(sent(dataset, year)).toEqual([['tract:007100', 'state:53 county:033']]);
    expect(geoidsOf(result)).toEqual(['53033007100']);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('names the 4-digit code a 6-digit code it lists in neither form was sent as, beside the boundary-vintage hint', async () => {
    const result = await query('999900', KING);

    expect(sent()).toEqual([['tract:9999', 'state:53 county:033']]);
    const error = errorOf(result);
    expect(error.data.reason).toBe('no_data');
    const hint = hintOf(result);
    expect(hint).toContain(
      `${SHORTENED} "999900" was read as "9999". dec/pl (2000) publishes census tracts as drawn for the 2000 Census`,
    );
    expect(hint.indexOf('Confirm the FIPS codes exist in')).toBeGreaterThan(
      hint.indexOf('drawn for the 2000 Census'),
    );
    expect(recoveryShown(result)).toBe(hint);
    expect(repeatsBetween(error.message, hint)).toEqual([]);
  });

  it('offers the 9-digit tract GEOID dec/pl 2000 carries beside the 11-digit one in a no_data hint', async () => {
    const result = await query('999900', KING);

    expect(hintOf(result)).toContain(
      'A full tract GEOID (11 digits, or 9 with a whole-number tract in the 4 digits dec/pl (2000) lists it by) is also accepted',
    );
  });

  it('names a block GEOID in another tract than tract_fips with the 6-digit tract_fips to send', async () => {
    const result = await query('5303300721000', {
      geography_level: 'block',
      ...KING,
      tract_fips: '007100',
    });

    expect(sent()).toEqual([['block:5303300721000', 'state:53 county:033 tract:0071']]);
    expect(errorOf(result).data.reason).toBe('no_data');
    expect(hintOf(result)).toContain(
      '"5303300721000" is a GEOID in tract 007200, not tract_fips "007100", so it was sent as written; query it as geography_fips "1000" with parent_fips "53", county_fips "033", and tract_fips "007200".',
    );
    // The tract to send back reaches content[] as a code span, and the hint reads back whole.
    expect(textOf(result)).toContain('"`007200`"');
    expect(recoveryShown(result)).toBe(hintOf(result));
  });

  const compare = (input: Record<string, unknown>) =>
    runToolContract(censusCompareGeographies, {
      variables: ['PL001001'],
      dataset: 'dec/pl',
      year: 2000,
      geography_level: 'tract',
      within: '53',
      within_county: '033',
      ...input,
    });

  it.each([
    ['53033007100', undefined],
    ['530330071', undefined],
    ['007100', `${SHORTENED} "007100" was read as "0071".`],
  ])(
    'census_compare_geographies matches Tract 71 for [%j] using the canonical GEOID',
    async (entry, expectedNotice) => {
      const result = await compare({ geographies: [entry] });

      expect(result.isError).toBeFalsy();
      expect(geoidsOf(result)).toEqual(['53033007100']);
      expect(textOf(result)).toContain('`53033007100`');
      const notice = structured(result).notice;
      expect(notice).toBe(expectedNotice);
      if (expectedNotice) expect(readNotice(result)).toBe(expectedNotice);
    },
  );

  it('census_compare_geographies matches "530330071" and "000401" with no notice', async () => {
    const result = await compare({ geographies: ['530330071', '000401'] });

    // Ranked by PL001001, highest first.
    expect(geoidsOf(result)).toEqual(['53033000401', '53033007100']);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it('census_compare_geographies names an entry it read in neither listed form as unmatched, as written', async () => {
    const result = await compare({ geographies: ['53033007100', '53033999900'] });

    expect(geoidsOf(result)).toEqual(['53033007100']);
    const notice = structured(result).notice ?? '';
    expect(notice).not.toContain(SHORTENED);
    expect(notice).toContain('No tract matched 1 of the requested geographies: "53033999900".');
    expect(readNotice(result)).toBe(notice);
  });

  it('census_compare_geographies names a lone unmatched canonical entry as written in no_data', async () => {
    const result = await compare({ geographies: ['53033999900'] });

    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'no_data', unmatchedGeographies: ['53033999900'] });
    expect(error.message).toBe(
      'None of the 1 requested geographies matched a tract in dec/pl (2000): "53033999900".',
    );
    const hint = hintOf(result);
    expect(hint).not.toContain(SHORTENED);
    expect(hint).toContain('dec/pl (2000) publishes census tracts as drawn for the 2000 Census');
    expect(recoveryShown(result)).toBe(hint);
  });

  it('census_compare_geographies matches "53033007100" on acs/acs5 2009 as written', async () => {
    const result = await compare({ dataset: 'acs/acs5', year: 2009, geographies: ['53033007100'] });

    expect(geoidsOf(result)).toEqual(['53033007100']);
    expect(structured(result)).not.toHaveProperty('notice');
  });

  it.each([
    [
      'census_query_data geography_fips',
      censusQueryData.input.shape.geography_fips.description,
      'except that each 2000 Census file (dec/pl, dec/sf1, dec/sf3) lists a tract whose code ends in 00 by its first 4 digits ("0071" for Tract 71), so on those files such a 6-digit code is sent in that form and the notice says so.',
    ],
    [
      'census_query_data geography_fips',
      censusQueryData.input.shape.geography_fips.description,
      'On the 2000 Census files (dec/pl, dec/sf1, dec/sf3), legacy GEOIDs carrying a 4-digit tract still work.',
    ],
    [
      'census_query_data tract_fips',
      censusQueryData.input.shape.tract_fips.description,
      'Each 2000 Census file (dec/pl, dec/sf1, dec/sf3) lists a tract whose code ends in 00 by its first 4 digits, so there such a code is sent in that form ("007100" as "0071") and the notice says so.',
    ],
    [
      'census_compare_geographies geographies',
      censusCompareGeographies.input.shape.geographies.description,
      'On the 2000 Census files (dec/pl, dec/sf1, dec/sf3), whole-number tracts have a 4-digit bare code ("0071") and a full GEOID ("53033007100"). The 6-digit bare code ("007100") and legacy short GEOID ("530330071") also match.',
    ],
  ])(
    '%s describes the 4-digit form dec/pl 2000 lists a tract by',
    (_field, description, sentence) => {
      expect(description).toContain(sentence);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// #143 — a variables entry holding several codes, or punctuation around one
// ---------------------------------------------------------------------------------------------

describe('a variables entry is read as the codes it holds (#143)', () => {
  const atKing = { geography_level: 'county', geography_fips: '033', parent_fips: '53' };
  const inWashington = { geography_level: 'county', within: '53' };

  const counties: Record<string, Record<string, string>> = {
    '033': { NAME: 'King County, Washington', B01003_001E: '2287171', B19013_001E: '122148' },
    '053': { NAME: 'Pierce County, Washington', B01003_001E: '927380', B19013_001E: '99234' },
  };

  /** Answer as api.census.gov does: the get= columns, then state and county, one row a county. */
  const answerCounties = (url: URL): Body => {
    const header = getList(url);
    const wanted = url.searchParams.get('for')?.replace('county:', '') ?? '*';
    return [
      [...header, 'state', 'county'],
      ...Object.keys(counties)
        .filter((county) => wanted === '*' || county === wanted)
        .map((county) => [...header.map((h) => counties[county]?.[h] ?? null), '53', county]),
    ];
  };

  const serveCounties = () => {
    serveMetadata('acs/acs5', 2024, acsVariables);
    serveData('acs/acs5', 2024, answerCounties);
  };

  const both = [
    ['census_query_data', censusQueryData, atKing],
    ['census_compare_geographies', censusCompareGeographies, inWashington],
  ] as const;

  /** Call either data tool. */
  const call = (tool: (typeof both)[number][1], input: Record<string, unknown>) =>
    runToolContract(tool as never, input as never);

  it.each(both)(
    '%s ignores a blank entry beside a code (characterization)',
    async (_name, tool, scope) => {
      serveCounties();

      const result = await call(tool, { ...scope, variables: ['B01003_001E', '', '  '] });

      expect(result.isError).toBeFalsy();
      expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', 'B01003_001E']);
      expect(structured(result).rows[0]?.variables).toEqual({
        B01003_001E: { estimate: 2287171, suppressed: false },
      });
    },
  );

  const kingValues = {
    B01003_001E: { estimate: 2287171, suppressed: false },
    B19013_001E: { estimate: 122148, suppressed: false },
  };

  /** Every separator, punctuation around a code, and a code split across two entries. */
  const joined = [
    'B01003_001E,B19013_001E',
    'B01003_001E, B19013_001E',
    'B01003_001E B19013_001E',
    'B01003_001E;B19013_001E',
    ' B01003_001E\tB19013_001E\n',
    '["B01003_001E", "B19013_001E"]',
    'b01003_001e , , b19013_001e.',
  ];

  /** Before, the entry went out as one code and the row was keyed under a GEOID of glued values. */
  it.each(joined)('census_query_data reads %j as both codes of King County', async (entry) => {
    serveCounties();

    const result = await runToolContract(censusQueryData, { ...atKing, variables: [entry] });

    expect(result.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B01003_001E',
      'B19013_001E',
      'B19013_001EA',
    ]);
    const [row] = structured(result).rows;
    expect(row?.geography_geoid).toBe('53033');
    expect(row?.variables).toEqual(kingValues);
    const text = textOf(result);
    expect(text).toContain('**GEOID:** `53033`');
    expect(text).toContain('**B01003_001E:** 2,287,171');
    expect(text).toContain('**B19013_001E:** 122,148');
  });

  it.each(joined)('census_compare_geographies ranks %j as both codes', async (entry) => {
    serveCounties();

    const result = await runToolContract(censusCompareGeographies, {
      ...inWashington,
      variables: [entry],
    });

    expect(result.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B01003_001E',
      'B19013_001E',
      'B19013_001EA',
    ]);
    const out = structured(result);
    expect(out.sortVariable).toBe('B01003_001E');
    expect(out.rows.map((row) => [row.geography_geoid, row.rank])).toEqual([
      ['53033', 1],
      ['53053', 2],
    ]);
    expect(out.rows[0]?.variables).toEqual(kingValues);
    expect(textOf(result)).toContain('**B19013_001E:** 122,148');
  });

  it('reads a code split across entries in input order, each once', async () => {
    serveCounties();

    await runToolContract(censusQueryData, {
      ...atKing,
      variables: ['B19013_001E; b01003_001e', 'B01003_001E'],
    });

    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B19013_001E',
      'B01003_001E',
      'B19013_001EA',
    ]);
  });

  it.each(both)('%s reads punctuation around a code as the code', async (_name, tool, scope) => {
    for (const entry of ['B01003_001E.', '"B01003_001E"', '`b01003_001e`', '(B01003_001E)']) {
      calls = [];
      serveCounties();
      const result = await call(tool, { ...scope, variables: [entry] });
      expect(result.isError, entry).toBeFalsy();
      expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', 'B01003_001E']);
      expect(structured(result).rows[0]?.variables).toEqual({
        B01003_001E: kingValues.B01003_001E,
      });
    }
  });

  /** Before, B01003-001E went out as sent, and the 204 the Census API answers read as no_data. */
  it.each(both)(
    '%s refuses text that names no column before any request, naming every one',
    async (_name, tool, scope) => {
      serveCounties();

      const single = await call(tool, { ...scope, variables: ['B01003-001E'] });
      const several = await call(tool, {
        ...scope,
        variables: ['b01003-001e', 'B01003_001E', 'B19013_001E; x/y', '-', ',', 'B01003-001E'],
      });

      expect(calls).toHaveLength(0);
      for (const result of [single, several]) {
        const error = errorOf(result);
        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.data.reason).toBe('variable_not_found');
        expect(textOf(result)).toContain('reason variable_not_found');
        expect(textOf(result)).toContain('letters, digits, and underscores');
      }
      expect(errorOf(single).data.missingCodes).toEqual(['B01003-001E']);
      expect(errorOf(single).message).toBe('"B01003-001E" is not a variable code.');
      expect(errorOf(several).data.missingCodes).toEqual(['B01003-001E', 'X/Y', '-', ',']);
      expect(errorOf(several).message).toBe(
        '"B01003-001E", "X/Y", "-", and "," are not variable codes.',
      );
      const paragraphs = readParagraphs(textOf(several));
      expect(paragraphs).toContain(`Error: ${errorOf(several).message}`);
    },
  );

  it('census_query_data reads a group(<ID>) item beside codes in one entry', async () => {
    serveMetadata('acs/acs5', 2024, {
      ...acsVariables,
      B01001_001E: { label: 'Estimate!!Total:', predicateType: 'int', group: 'B01001' },
    });
    serveData('acs/acs5', 2024, (url) => {
      const items = getList(url).flatMap((item) =>
        item === 'group(B01001)' ? ['B01001_001E'] : [item],
      );
      return [
        [...items, 'state', 'county'],
        [
          ...items.map((h) => ({ ...counties['033'], B01001_001E: '2287171' })[h] ?? null),
          '53',
          '033',
        ],
      ];
    });

    for (const entry of ['B19013_001E, group( b01001 )', 'group("B01001");B19013_001E']) {
      calls = [];
      const result = await runToolContract(censusQueryData, { ...atKing, variables: [entry] });
      expect(result.isError, entry).toBeFalsy();
      expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
        'NAME',
        'B19013_001E',
        'B19013_001EA',
        'group(B01001)',
      ]);
      expect(Object.keys(structured(result).rows[0]?.variables ?? {})).toEqual([
        'B19013_001E',
        'B01001_001E',
      ]);
    }
  });

  it('census_compare_geographies names a group(<ID>) entry, which it does not take', async () => {
    serveCounties();

    const result = await runToolContract(censusCompareGeographies, {
      ...inWashington,
      variables: ['group(b01001), B01003_001E'],
    });

    expect(calls).toHaveLength(0);
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'variable_not_found',
      missingCodes: ['group(B01001)'],
    });
    expect(textOf(result)).toContain('a whole table');
  });

  /** Before, one entry was one code, so 50 codes joined in it counted as 1 and went out. */
  it.each(both)(
    '%s counts the codes of an entry against the 49-code limit',
    async (_name, tool, scope) => {
      serveCounties();
      const codes = Array.from(
        { length: 50 },
        (_, i) => `B01001_${String(i + 1).padStart(3, '0')}E`,
      );
      const oneEntry = [codes.join(',')];
      const twoEntries = [codes.slice(0, 25).join(' '), codes.slice(25).join(';')];

      for (const variables of [oneEntry, twoEntries]) {
        const refused = await call(tool, { ...scope, variables });
        expect(errorOf(refused).data).toMatchObject({
          reason: 'too_many_variables',
          requested: 50,
        });
      }
      expect(dataCalls('acs/acs5', 2024)).toHaveLength(0);

      const fits = await call(tool, { ...scope, variables: [codes.slice(0, 49).join(', ')] });
      expect(fits.isError).toBeFalsy();
      expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', ...codes.slice(0, 49)]);
    },
  );

  it('census_compare_geographies reads sort_by as one code, punctuation dropped', async () => {
    serveCounties();

    const result = await runToolContract(censusCompareGeographies, {
      ...inWashington,
      variables: ['B01003_001E, B19013_001E'],
      sort_by: 'b19013_001e.',
      sort_dir: 'asc',
    });

    const out = structured(result);
    expect(out.sortVariable).toBe('B19013_001E');
    expect(out.rows.map((row) => [row.geography_geoid, row.rank])).toEqual([
      ['53053', 1],
      ['53033', 2],
    ]);
  });

  it('census_compare_geographies refuses a sort_by holding more than one code', async () => {
    serveCounties();

    const result = await runToolContract(censusCompareGeographies, {
      ...inWashington,
      variables: ['B01003_001E', 'B19013_001E'],
      sort_by: 'B01003_001E, B19013_001E',
    });

    expect(calls).toHaveLength(0);
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'sort_by_not_requested',
      sortBy: 'B01003_001E, B19013_001E',
      variables: ['B01003_001E', 'B19013_001E'],
    });
    expect(error.message).toBe(
      'sort_by "B01003_001E, B19013_001E" holds more than one code, and a comparison ranks on one.',
    );
    expect(textOf(result)).toContain(
      'Recovery: Name one of the requested variables alone in sort_by, or omit sort_by to rank on the first.',
    );
  });
});

// ---------------------------------------------------------------------------------------------
// #88 — a whole table through group(<ID>)
// ---------------------------------------------------------------------------------------------

/**
 * census_query_data's `group` input, end to end through the real services. The data endpoint lays
 * a response out as api.census.gov does (2024 vintages, captured 2026-11-15): `NAME` and the codes
 * named one by one, then every column of the table in its own order, then the geography.
 */
describe('census_query_data reads a whole table through group (#88)', () => {
  /** Two lines of acs/acs5 B01001; GEO_ID is filed under every table and NAME is its attribute. */
  const groupAcsVariables = {
    ...acsVariables,
    B01001_002E: {
      label: 'Estimate!!Total:!!Male:',
      concept: 'Sex by Age',
      predicateType: 'int',
      group: 'B01001',
      attributes: 'B01001_002EA,B01001_002M,B01001_002MA',
    },
    B01001_001E: {
      label: 'Estimate!!Total:',
      concept: 'Sex by Age',
      predicateType: 'int',
      group: 'B01001',
      attributes: 'B01001_001EA,B01001_001M,B01001_001MA',
    },
    GEO_ID: {
      label: 'Geography',
      predicateType: 'string',
      group: 'B19013,B01001',
      attributes: 'NAME',
    },
  };

  /** Each table as `group(<ID>)` lays it out. */
  const tables: Record<string, readonly string[]> = {
    B01001: [
      'B01001_001E',
      'B01001_001EA',
      'B01001_001M',
      'B01001_001MA',
      'B01001_002E',
      'B01001_002EA',
      'B01001_002M',
      'B01001_002MA',
      'GEO_ID',
      'NAME',
    ],
    DP05: [
      'DP05_0001E',
      'DP05_0001EA',
      'DP05_0001M',
      'DP05_0001MA',
      'DP05_0001PE',
      'DP05_0001PEA',
      'DP05_0001PM',
      'DP05_0001PMA',
      'GEO_ID',
      'NAME',
    ],
    CP03: [
      'CP03_2019_001E',
      'CP03_2019_001EA',
      'CP03_2024to2019_001SS',
      'CP03_2024_001E',
      'CP03_2024_001EA',
      'GEO_ID',
      'NAME',
    ],
    P1: ['GEO_ID', 'NAME', 'P1_001N', 'P1_001NA', 'P1_002N', 'P1_002NA'],
  };

  const cells: Record<string, string> = {
    B19013_001E: '122148',
    B19013_001M: '1808',
    B01001_001E: '2287171',
    B01001_001M: '-555555555',
    B01001_002E: '1140843',
    B01001_002M: '1234',
    DP05_0001E: '7785786',
    DP05_0001M: '-555555555',
    DP05_0001PE: '7785786',
    DP05_0001PM: '-888888888',
    CP03_2019_001E: '6100000',
    CP03_2024to2019_001SS: '*',
    CP03_2024_001E: '6300000',
    P1_001N: '7705281',
    P1_002N: '7101093',
  };

  /** Answer as api.census.gov does, for one geography whose columns `geography` gives. */
  const answerGroup =
    (geography: Record<string, string>, name = 'King County, Washington') =>
    (url: URL): Body => {
      const items = getList(url);
      const token = items.find((item) => item.startsWith('group('));
      const header = [
        ...items.filter((item) => item !== token),
        ...(token ? (tables[token.slice('group('.length, -1)] ?? []) : []),
        ...Object.keys(geography),
      ];
      return [
        header,
        header.map(
          (column) =>
            geography[column] ??
            cells[column] ??
            (column === 'NAME' ? name : column === 'GEO_ID' ? `0500000US53033` : null),
        ) as string[],
      ];
    };

  const atKing = { geography_level: 'county', geography_fips: '033', parent_fips: '53' };
  const kingGeography = { state: '53', county: '033' };

  /** Pins the request a call without group sends — the regression the feature must not move. */
  it('sends the same get= and returns the same row without group (characterization)', async () => {
    serveMetadata('acs/acs5', 2024, groupAcsVariables);
    serveData('acs/acs5', 2024, answerGroup(kingGeography));

    const result = await runToolContract(censusQueryData, {
      ...atKing,
      variables: ['b19013_001e', 'B19013_001M'],
    });

    // The median's annotation column is the one addition since (#142).
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B19013_001E',
      'B19013_001M',
      'B19013_001EA',
    ]);
    expect(structured(result).rows).toEqual([
      {
        geography_name: 'King County, Washington',
        geography_fips: '033',
        geography_geoid: '53033',
        variables: {
          B19013_001E: { estimate: 122148, moe: 1808, suppressed: false },
          B19013_001M: { estimate: 1808, suppressed: false },
        },
      },
    ]);
  });

  /** Sent as a code, it went out as `GROUP(B01001)`, which api.census.gov answers 204. */
  it('sends a group(<ID>) entry of variables as the table, in the dataset spelling', async () => {
    serveMetadata('acs/acs5', 2024, groupAcsVariables);
    serveData('acs/acs5', 2024, answerGroup(kingGeography));

    const result = await runToolContract(censusQueryData, {
      ...atKing,
      variables: ['group(b01001)'],
    });

    expect(result.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', 'group(B01001)']);
  });

  it('returns the table E/M-paired without annotations, its GEOID free of table columns', async () => {
    serveMetadata('acs/acs5', 2024, groupAcsVariables);
    serveData('acs/acs5', 2024, answerGroup(kingGeography));

    const result = await runToolContract(censusQueryData, { ...atKing, group: 'b01001' });
    const out = structured(result);

    expect(out.rows).toHaveLength(1);
    const row = out.rows[0];
    expect(row?.geography_geoid).toBe('53033');
    expect(Object.keys(row?.variables ?? {})).toEqual([
      'B01001_001E',
      'B01001_001M',
      'B01001_002E',
      'B01001_002M',
    ]);
    expect(row?.variables.B01001_001E).toEqual({ estimate: 2287171, moe: 0, suppressed: false });
    expect(row?.variables.B01001_002E).toEqual({ estimate: 1140843, moe: 1234, suppressed: false });
    expect(out.variable_labels).toEqual({
      B01001_001E: 'Estimate!!Total:',
      B01001_001M: 'Margin of Error!!Total:',
      B01001_002E: 'Estimate!!Total:!!Male:',
      B01001_002M: 'Margin of Error!!Total:!!Male:',
    });

    // content[] carries the same columns, labels, and numbers.
    const text = textOf(result);
    expect(readVariableLabels(text)).toEqual(out.variable_labels);
    expect(text).toContain('**GEOID:** `53033`');
    expect(text).toContain('- **B01001_001E:** 2,287,171 ± 0');
    expect(text).toContain('- **B01001_002E:** 1,140,843 ± 1,234');
    expect(text).toContain('- **B01001_002M:** 1,234');
    expect(text).not.toContain('B01001_001EA');
  });

  it('keys the listed codes first and sends a code the table returns only once', async () => {
    serveMetadata('acs/acs5', 2024, groupAcsVariables);
    serveData('acs/acs5', 2024, answerGroup(kingGeography));

    const result = await runToolContract(censusQueryData, {
      ...atKing,
      variables: ['B19013_001E', 'B01001_001E'],
      group: 'B01001',
    });

    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B19013_001E',
      'B19013_001EA',
      'group(B01001)',
    ]);
    const out = structured(result);
    expect(Object.keys(out.rows[0]?.variables ?? {})).toEqual([
      'B19013_001E',
      'B01001_001E',
      'B01001_001M',
      'B01001_002E',
      'B01001_002M',
    ]);
    expect(Object.keys(out.variable_labels)).toEqual([
      'B19013_001E',
      'B01001_001E',
      'B01001_001M',
      'B01001_002E',
      'B01001_002M',
    ]);
  });

  it.each([
    [
      'acs/acs5/profile',
      'DP05',
      {
        DP05_0001E: { estimate: 7785786, moe: 0, suppressed: false },
        DP05_0001M: { estimate: 0, suppressed: false },
        DP05_0001PE: { estimate: 7785786, moe: null, suppressed: false },
        DP05_0001PM: {
          estimate: null,
          suppressed: true,
          suppression_reason: 'Not applicable or not available',
        },
      },
    ],
    [
      'acs/acs5/cprofile',
      'CP03',
      {
        CP03_2019_001E: { estimate: 6100000, suppressed: false },
        CP03_2024to2019_001SS: { estimate: null, suppressed: false, value: '*' },
        CP03_2024_001E: { estimate: 6300000, suppressed: false },
      },
    ],
    [
      'dec/pl',
      'P1',
      {
        P1_001N: { estimate: 7705281, suppressed: false },
        P1_002N: { estimate: 7101093, suppressed: false },
      },
    ],
  ])('keys each column family %s publishes in %s', async (dataset, table, expected) => {
    const year = dataset === 'dec/pl' ? 2020 : 2024;
    const columns = tables[table] ?? [];
    // variables.json for the table: each member with the attribute columns that follow it.
    const isAttribute = (column: string) =>
      column === 'NAME' ||
      /(?:\d+M|PM|SS)$/.test(column) ||
      (column.endsWith('A') && columns.includes(column.slice(0, -1)));
    const members: Array<[string, string[]]> = [];
    for (const column of columns) {
      if (isAttribute(column)) members.at(-1)?.[1].push(column);
      else members.push([column, []]);
    }
    const variables = Object.fromEntries(
      members.map(([code, attributes]) => [
        code,
        {
          label: `Label of ${code}`,
          predicateType: code === 'GEO_ID' ? 'string' : 'int',
          group: table,
          attributes: attributes.join(','),
        },
      ]),
    );
    serveMetadata(dataset, year, variables);
    serveData(dataset, year, answerGroup({ state: '53' }, 'Washington'));

    const result = await runToolContract(censusQueryData, {
      dataset,
      year,
      group: table,
      geography_level: 'state',
      geography_fips: '53',
    });

    expect(result.isError).toBeFalsy();
    const row = structured(result).rows[0];
    expect(row?.variables).toEqual(expected);
    expect(Object.keys(row?.variables ?? {})).toEqual(Object.keys(expected));
    expect(row?.geography_geoid).toBe('53');
  });

  it('fails an unknown table before any data request, naming search', async () => {
    serveMetadata('acs/acs5', 2024, groupAcsVariables);
    routes.push({
      match: (u) => u.pathname === '/data/2024/acs/acs1/groups/B99999.json',
      respond: () => new Response('Not Found', { status: 404 }),
    });

    const result = await runToolContract(censusQueryData, { ...atKing, group: 'B99999' });

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Table B99999 not found in acs/acs5 (2024).',
      data: { reason: 'variable_not_found', group: 'B99999' },
    });
    expect(dataCalls('acs/acs5', 2024)).toEqual([]);
  });

  it('names the sibling dataset that publishes the table, as a code span', async () => {
    serveMetadata('acs/acs5', 2024, groupAcsVariables);
    routes.push({
      match: (u) => u.pathname === '/data/2024/acs/acs5/subject/groups/S1701.json',
      respond: () => ({ name: 'S1701' }),
    });

    const result = await runToolContract(censusQueryData, { ...atKing, group: 'S1701' });

    expect(errorOf(result).data).toMatchObject({
      reason: 'variable_not_found',
      recovery: { hint: 'S1701 is in acs/acs5/subject — query that dataset instead.' },
    });
    expect(textOf(result)).toContain(
      'Recovery: S1701 is in `acs/acs5/subject` — query that dataset instead.',
    );
    expect(dataCalls('acs/acs5', 2024)).toEqual([]);
  });

  it('refuses a table on cbp, whose tables carry its filter dimensions, before the data request', async () => {
    serveMetadata('cbp', 2023, {
      ESTAB: { label: 'Number of establishments', predicateType: 'int', group: 'CB2300CBP' },
      NAICS2017: {
        label: 'Meaning of NAICS code',
        required: 'default displayed',
        predicateType: 'string',
        group: 'CB2300CBP',
      },
      LFO: { label: 'Legal form', required: 'default displayed', predicateType: 'string' },
      EMPSZES: { label: 'Employment size', required: 'default displayed', predicateType: 'string' },
    });

    const result = await runToolContract(censusQueryData, {
      ...atKing,
      dataset: 'cbp',
      group: 'CB2300CBP',
    });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'group_not_supported', dimensions: ['EMPSZES', 'LFO', 'NAICS2017'] },
    });
    expect(dataCalls('cbp', 2023)).toEqual([]);
  });

  it('names a narrower geography or the needed codes when the data deadline runs out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      serveMetadata('acs/acs5', 2024, groupAcsVariables);
      serveData('acs/acs5', 2024, () => HANG);

      const pending = runToolContract(censusQueryData, {
        geography_level: 'county',
        geography_fips: '*',
        parent_fips: '*',
        group: 'B01001',
      });
      await vi.advanceTimersByTimeAsync(300_000);
      const result = await pending;

      expect(errorOf(result).data).toMatchObject({
        reason: 'upstream_error',
        recovery: {
          hint: 'Retry the request once. If it fails the same way, request a narrower geography, or list only the codes you need from the table in variables in place of group: a response too large to arrive within one attempt fails on every retry. Otherwise the Census API is temporarily unavailable for this dataset and year.',
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('code columns keep the codes the dataset writes (#141)', () => {
  const geographyColumn = (label: string) => ({ label, group: 'N/A' });

  /**
   * The readings the rule leaves alone: a measure, an ACS year median the dataset types `string`
   * (#29), a table column variables.json gives no type, and an attribute column it has no entry for.
   */
  it('reads measures, typed or not, and unlisted columns per cell (characterization)', async () => {
    serveMetadata('acs/acs5', 2024, {
      B19013_001E: { label: 'Estimate!!Median household income', predicateType: 'int' },
      B25035_001E: {
        label: 'Estimate!!Median year structure built',
        predicateType: 'string',
        group: 'B25035',
      },
      STATE: geographyColumn('State'),
    });
    serveData('acs/acs5', 2024, () => [
      ['NAME', 'B19013_001E', 'B25035_001E', 'B19013_001EA', 'state'],
      ['Washington', '0', '1983', '-666666666', '53'],
    ]);
    serveMetadata('dec/pl', 2010, {
      P001001: { label: 'Total', concept: 'RACE', group: 'P1' },
      STATE: geographyColumn('State'),
    });
    serveData('dec/pl', 2010, () => [
      ['NAME', 'P001001', 'state'],
      ['Washington', '6724540', '53'],
    ]);

    const acs = await runToolContract(censusQueryData, {
      variables: ['B19013_001E', 'B25035_001E', 'B19013_001EA'],
      geography_level: 'state',
      geography_fips: '53',
      year: 2024,
    });
    const pl = await runToolContract(censusQueryData, {
      variables: ['P001001'],
      dataset: 'dec/pl',
      year: 2010,
      geography_level: 'state',
      geography_fips: '53',
    });

    expect(structured(acs).rows[0]?.variables).toEqual({
      B19013_001E: { estimate: 0, suppressed: false },
      B25035_001E: { estimate: 1983, suppressed: false },
      B19013_001EA: {
        estimate: null,
        suppressed: true,
        suppression_reason: expect.stringMatching(/too few sample observations/),
      },
    });
    expect(structured(pl).rows[0]?.variables).toEqual({
      P001001: { estimate: 6724540, suppressed: false },
    });
    expect(textOf(acs)).toContain('- **B25035_001E:** 1983');
    expect(textOf(pl)).toContain('- **P001001:** 6,724,540');
  });

  const pepVariables = {
    POP: { label: 'Population Estimate', predicateType: 'int', group: 'PEP_SYASEX' },
    AGE: {
      label: 'Age Group Code',
      required: 'default displayed',
      predicateType: 'string',
      group: 'PEP_SYASEX',
    },
    YEAR: {
      label: 'Vintage Year',
      required: 'default displayed',
      predicateType: 'string',
      group: 'PEP_SYASEX',
    },
    STATE: geographyColumn('State'),
    COUNTY: geographyColumn('County'),
  };

  it('returns a code with its leading zeros on both surfaces, and it pins a record as sent', async () => {
    serveMetadata('pep/charv', 2023, pepVariables);
    const counts: Record<string, string> = { '0000': '3105', '0100': '589' };
    serveData('pep/charv', 2023, (url) => {
      const age = url.searchParams.get('AGE');
      const ages = age ? [age] : Object.keys(counts);
      return [
        ['NAME', 'POP', 'AGE', 'YEAR', 'state', 'county'],
        ...ages.map((code) => [
          'Indian River County, Florida',
          counts[code] ?? null,
          code,
          '2023',
          '12',
          '061',
        ]),
      ];
    });
    const scope = {
      dataset: 'pep/charv',
      year: 2023,
      geography_level: 'county',
      geography_fips: '061',
      parent_fips: '12',
    };

    const listed = await runToolContract(censusQueryData, {
      ...scope,
      variables: ['POP', 'AGE', 'YEAR'],
      predicates: { YEAR: '2023' },
    });
    const age = structured(listed).rows[1]?.variables.AGE?.value as string;
    const pinned = await runToolContract(censusQueryData, {
      ...scope,
      variables: ['POP'],
      predicates: { YEAR: '2023', AGE: age },
    });

    expect(structured(listed).rows.map((row) => row.variables)).toEqual([
      {
        POP: { estimate: 3105, suppressed: false },
        AGE: { estimate: null, suppressed: false, value: '0000' },
        YEAR: { estimate: null, suppressed: false, value: '2023' },
      },
      {
        POP: { estimate: 589, suppressed: false },
        AGE: { estimate: null, suppressed: false, value: '0100' },
        YEAR: { estimate: null, suppressed: false, value: '2023' },
      },
    ]);
    expect(textOf(listed)).toContain('- **AGE:** 0100');
    expect(textOf(listed)).toContain('- **AGE:** 0000');
    expect(dataCalls('pep/charv', 2023)[1]?.searchParams.get('AGE')).toBe('0100');
    expect(structured(pinned).rows.map((row) => row.variables)).toEqual([
      { POP: { estimate: 589, suppressed: false } },
    ]);
  });

  it('prints a code without digit grouping, beside a measure that keeps it', async () => {
    serveMetadata('cbp', 2023, {
      ESTAB: { label: 'Number of establishments', predicateType: 'int', group: 'CB2300CBP' },
      PAYANN: { label: 'Annual payroll ($1,000)', predicateType: 'int', group: 'CB2300CBP' },
      NAICS2017: {
        label: '2017 NAICS code',
        required: 'default displayed',
        predicateType: 'string',
        group: 'CB2300CBP',
      },
      EMPSZES: {
        label: 'Employment size of establishments',
        required: 'default displayed',
        predicateType: 'string',
        group: 'CB2300CBP',
      },
      STATE: geographyColumn('State'),
    });
    serveData('cbp', 2023, () => [
      ['NAME', 'ESTAB', 'PAYANN', 'NAICS2017', 'EMPSZES', 'state', 'county'],
      ['King County, Washington', '0', '1234567', '722511', '001', '53', '033'],
    ]);

    const result = await runToolContract(censusQueryData, {
      dataset: 'cbp',
      year: 2023,
      variables: ['ESTAB', 'PAYANN', 'NAICS2017', 'EMPSZES'],
      geography_level: 'county',
      geography_fips: '033',
      parent_fips: '53',
      predicates: { NAICS2017: '722511', EMPSZES: '001' },
    });

    expect(structured(result).rows[0]?.variables).toEqual({
      ESTAB: { estimate: 0, suppressed: false },
      PAYANN: { estimate: 1234567, suppressed: false },
      NAICS2017: { estimate: null, suppressed: false, value: '722511' },
      EMPSZES: { estimate: null, suppressed: false, value: '001' },
    });
    const text = textOf(result);
    expect(text).toContain('- **NAICS2017:** 722511');
    expect(text).not.toContain('722,511');
    expect(text).toContain('- **EMPSZES:** 001');
    expect(text).toContain('- **ESTAB:** 0');
    expect(text).toContain('- **PAYANN:** 1,234,567');
  });

  describe('census_compare_geographies', () => {
    const counties = [
      ['Pierce County, Washington', '053', '927380'],
      ['Adams County, Washington', '001', '20613'],
      ['King County, Washington', '033', '2269675'],
    ];
    const compare = (sortBy: string) => {
      serveMetadata('acs/acs5', 2024, {
        B01003_001E: { label: 'Estimate!!Total', predicateType: 'int', group: 'B01003' },
        STATE: geographyColumn('State'),
        COUNTY: geographyColumn('County'),
      });
      serveData('acs/acs5', 2024, () => [
        ['NAME', 'COUNTY', 'B01003_001E', 'state', 'county'],
        ...counties.map(([name, county, total]) => [name, county, total, '53', county]),
      ]);
      return runToolContract(censusCompareGeographies, {
        variables: ['COUNTY', 'B01003_001E'],
        geography_level: 'county',
        within: '53',
        year: 2024,
        sort_by: sortBy,
      });
    };
    /** Each row's rank beside its COUNTY code. */
    const ranks = (result: { structuredContent?: unknown }) =>
      structured(result).rows.map((row) => [row.rank, row.variables.COUNTY?.value]);

    it('says rows sorted on a code column are not ranked, keeping the codes', async () => {
      const result = await compare('COUNTY');

      expect(ranks(result)).toEqual([
        [1, '053'],
        [2, '001'],
        [3, '033'],
      ]);
      expect(structured(result).rows[0]?.variables.COUNTY?.estimate).toBeNull();
      expect(structured(result).notice).toContain(
        'No row carries a number for COUNTY — it holds text on every row — so the rows are not ranked',
      );
      expect(textOf(result)).toContain('- **COUNTY:** 053');
    });

    it('ranks on a measure beside a code column', async () => {
      const result = await compare('B01003_001E');

      expect(ranks(result)).toEqual([
        [1, '033'],
        [2, '053'],
        [3, '001'],
      ]);
      expect(structured(result).notice ?? '').not.toContain('not ranked');
      expect(textOf(result)).toContain('### 3. Adams County, Washington');
      expect(textOf(result)).toContain('- **COUNTY:** 001');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// #148 — census_compare_geographies ranks on a share of two variables
// ---------------------------------------------------------------------------------------------

describe('census_compare_geographies ranks on a share of two variables (#148)', () => {
  type Cells = Readonly<Record<string, string | null>>;
  interface Share {
    moe?: number;
    percent: number | null;
    reason?: string;
  }
  interface ShareRow {
    geography_geoid: string;
    rank: number;
    scope_rank?: number;
    share?: Share;
    variables: Record<string, { estimate: number | null; moe?: number | null; value?: string }>;
  }
  interface ShareOutput {
    nextOffset?: number;
    notice?: string;
    rows: ShareRow[];
    scopeCount?: number;
    share_of?: { numerator: string; denominator: string; margin_formula?: string };
    totalCount: number;
    truncated: boolean;
    variable_labels: Record<string, string>;
  }
  const out = (result: { structuredContent?: unknown }) => result.structuredContent as ShareOutput;

  const line = (label: string, group: string) => ({
    label,
    concept: group,
    predicateType: 'int',
    group,
  });
  /** acs/acs5 2024 lines as variables.json labels them. */
  const detailed = {
    B28002_001E: line('Estimate!!Total:', 'B28002'),
    B28002_002E: line('Estimate!!Total:!!With an Internet subscription', 'B28002'),
    B28002_013E: line('Estimate!!Total:!!No Internet access', 'B28002'),
    B11001_001E: line('Estimate!!Total:', 'B11001'),
    B25070_001E: line('Estimate!!Total:', 'B25070'),
    B25070_010E: line('Estimate!!Total:!!50.0 percent or more', 'B25070'),
    B25070_011E: line('Estimate!!Total:!!Not computed', 'B25070'),
    B25072_001E: line('Estimate!!Total:', 'B25072'),
    B25072_002E: line('Estimate!!Total:!!Householder 15 to 24 years:', 'B25072'),
    B25072_007E: line(
      'Estimate!!Total:!!Householder 15 to 24 years:!!35.0 percent or more',
      'B25072',
    ),
    B25072_008E: line('Estimate!!Total:!!Householder 15 to 24 years:!!Not computed', 'B25072'),
    B25072_015E: line('Estimate!!Total:!!Householder 25 to 34 years:!!Not computed', 'B25072'),
    STATE: { label: 'Geography', predicateType: 'string', group: 'N/A' },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  };

  /**
   * Answer as api.census.gov does: the get= columns, any predicate echoed, then the parents and
   * the level, one row a geography in the order given. A column a row lacks is an empty cell; a
   * label column names the total.
   */
  const answer =
    (rows: ReadonlyArray<readonly [string, Cells]>, parents: readonly string[] = ['54']) =>
    (url: URL): Body => {
      const header = getList(url);
      const echoes = [...url.searchParams.keys()].filter(
        (key) => !['get', 'for', 'in', 'key'].includes(key),
      );
      const level = url.searchParams.get('for')?.split(':')[0] ?? 'county';
      const parentColumns = parents.length === 1 ? ['state'] : ['state', 'county'];
      return [
        [...header, ...echoes, ...parentColumns, level],
        ...rows.map(([code, cells]) => [
          ...header.map((column) =>
            column === 'NAME'
              ? `Geography ${code}`
              : column in cells
                ? (cells[column] ?? null)
                : column.endsWith('_LABEL') || column.endsWith('_DESC')
                  ? 'Total'
                  : null,
          ),
          ...echoes.map((key) => url.searchParams.get(key)),
          ...parents,
          code,
        ]),
      ];
    };

  /** West Virginia counties in GEOID order, as the Census returns them. */
  const WV: ReadonlyArray<readonly [string, Cells]> = [
    // No households at all.
    ['001', { B28002_013E: '0', B28002_013M: '13', B28002_001E: '0', B28002_001M: '13' }],
    // A numerator too thin to publish.
    [
      '003',
      {
        B28002_013E: '-666666666',
        B28002_013M: '-222222222',
        B28002_001E: '3000',
        B28002_001M: '100',
      },
    ],
    ['005', { B28002_013E: '0', B28002_013M: '19', B28002_001E: '500', B28002_001M: '30' }],
    [
      '039',
      {
        B28002_013E: '6800',
        B28002_013M: '700',
        B28002_001E: '80000',
        B28002_001M: '600',
        B11001_001E: '81000',
        B11001_001M: '650',
      },
    ],
    ['047', { B28002_013E: '800', B28002_013M: '200', B28002_001E: '6000', B28002_001M: '150' }],
    [
      '089',
      {
        B28002_013E: '1186',
        B28002_013M: '286',
        B28002_001E: '4509',
        B28002_001M: '187',
        B28002_002E: '3200',
        B28002_002M: '250',
        B11001_001E: '4600',
        B11001_001M: '190',
      },
    ],
  ];

  const serveWv = (variables: Record<string, unknown> = detailed) => {
    serveMetadata('acs/acs5', 2024, variables);
    serveData('acs/acs5', 2024, answer(WV));
  };

  const inWv = { geography_level: 'county', within: '54', year: 2024 };
  const noInternet = { ...inWv, variables: ['B28002_013E'], denominator: 'B28002_001E' };
  const compare = (input: Record<string, unknown>) =>
    runToolContract(censusCompareGeographies, input as never);
  const ranked = (result: { structuredContent?: unknown }) =>
    out(result).rows.map((row) => [row.geography_geoid, row.rank]);

  it('ranks on the value of sort_by alone and carries no share without a denominator (characterization)', async () => {
    serveWv();

    const result = await compare({ ...inWv, variables: ['B28002_013E'] });

    expect(result.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', 'B28002_013E']);
    expect(ranked(result)).toEqual([
      ['54039', 1],
      ['54089', 2],
      ['54047', 3],
      ['54001', 4],
      ['54005', 4],
      ['54003', 6],
    ]);
    for (const row of out(result).rows) expect(row).not.toHaveProperty('share');
    expect(out(result)).not.toHaveProperty('share_of');
    expect(textOf(result)).not.toContain('Share');
  });

  it.each([
    ['blank', ''],
    ['whitespace', '  '],
  ])('reads a %s denominator as omitted', async (_name, denominator) => {
    serveWv();

    const result = await compare({ ...inWv, variables: ['B28002_013E'], denominator });

    expect(result.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', 'B28002_013E']);
    expect(ranked(result)[0]).toEqual(['54039', 1]);
    for (const row of out(result).rows) expect(row).not.toHaveProperty('share');
    expect(out(result)).not.toHaveProperty('share_of');
    expect(textOf(result)).not.toContain('Share');
  });

  it('ranks on the share with its proportion margin, on both surfaces', async () => {
    serveWv();

    const result = await compare(noInternet);

    expect(result.isError).toBeFalsy();
    // The denominator and both margins join the request; the margins are not returned as variables.
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B28002_013E',
      'B28002_001E',
      'B28002_013M',
      'B28002_001M',
    ]);
    const data = out(result);
    expect(data.rows.map((row) => [row.geography_geoid, row.rank, row.share])).toEqual([
      ['54089', 1, { percent: 26.30294965624307, moe: 6.248362942056496 }],
      ['54047', 2, { percent: 13.333333333333334, moe: 3.3166247903554003 }],
      ['54039', 3, { percent: 8.5, moe: 0.8726745885494777 }],
      ['54005', 4, { percent: 0, moe: 3.8 }],
      ['54001', 5, { percent: null, reason: 'B28002_001E is 0, so the share is undefined' }],
      ['54003', 6, { percent: null, reason: 'B28002_013E was withheld' }],
    ]);
    expect(data.share_of).toEqual({
      numerator: 'B28002_013E',
      denominator: 'B28002_001E',
      margin_formula: 'proportion',
    });
    expect(data.variable_labels).toEqual({
      B28002_013E: 'Estimate!!Total:!!No Internet access',
      B28002_001E: 'Estimate!!Total:',
    });
    expect(data.rows[0]?.variables).toEqual({
      B28002_013E: { estimate: 1186, moe: 286, suppressed: false },
      B28002_001E: { estimate: 4509, moe: 187, suppressed: false },
    });
    expect(structured(result).sortVariable).toBe('B28002_013E');

    const text = textOf(result);
    expect(text).toContain(
      '**Share:** 100 × B28002_013E ÷ B28002_001E, computed by this server from the two codes rather than published by the Census; the rows rank on it.',
    );
    expect(text).toContain('### 1. Geography 089');
    expect(text).toContain('**Share:** 26.30294965624307% ± 6.248362942056496');
    expect(text).toContain('**Share:** N/A (B28002_001E is 0, so the share is undefined)');
    expect(text).toContain('**Share:** N/A (B28002_013E was withheld)');
    expect(text).toContain('### 6. Geography 003');
    expect(text).not.toContain('B28002_013M');
  });

  it('ranks the shares ascending with every null after the numbers', async () => {
    serveWv();

    const result = await compare({ ...noInternet, sort_dir: 'asc' });

    expect(ranked(result)).toEqual([
      ['54005', 1],
      ['54039', 2],
      ['54047', 3],
      ['54089', 4],
      ['54001', 5],
      ['54003', 6],
    ]);
  });

  it('keeps the ranking across pages, and scope_rank within a subset', async () => {
    serveWv();
    const pages = [];
    for (const offset of [0, 2, 4, 6]) {
      const result = await compare({ ...noInternet, limit: 2, offset });
      pages.push(out(result));
    }

    expect(
      pages.flatMap((page) => page.rows.map((row) => [row.geography_geoid, row.rank])),
    ).toEqual([
      ['54089', 1],
      ['54047', 2],
      ['54039', 3],
      ['54005', 4],
      ['54001', 5],
      ['54003', 6],
    ]);
    expect(pages.map((page) => [page.truncated, page.nextOffset])).toEqual([
      [true, 2],
      [true, 4],
      [false, undefined],
      [false, undefined],
    ]);
    expect(pages[3]?.rows).toEqual([]);
    expect(pages[3]?.notice).toContain('offset 6 is at or past the last of the 6 matched rows');

    const subset = out(await compare({ ...noInternet, geographies: ['54001', '54039', '54047'] }));
    expect(subset.rows.map((row) => [row.geography_geoid, row.rank, row.scope_rank])).toEqual([
      ['54047', 1, 2],
      ['54039', 2, 3],
      ['54001', 3, 5],
    ]);
    expect(subset.scopeCount).toBe(6);
  });

  it('ties the tracts that share a 0% share and ranks the one with no households last', async () => {
    serveMetadata('acs/acs5', 2024, detailed);
    serveData(
      'acs/acs5',
      2024,
      answer(
        [
          [
            '000101',
            { B28002_013E: '0', B28002_013M: '13', B28002_001E: '900', B28002_001M: '80' },
          ],
          [
            '000102',
            { B28002_013E: '45', B28002_013M: '30', B28002_001E: '1500', B28002_001M: '90' },
          ],
          [
            '000200',
            { B28002_013E: '0', B28002_013M: '13', B28002_001E: '1100', B28002_001M: '95' },
          ],
          ['990100', { B28002_013E: '0', B28002_013M: '13', B28002_001E: '0', B28002_001M: '13' }],
        ],
        ['53', '033'],
      ),
    );
    const tracts = {
      ...noInternet,
      geography_level: 'tract',
      within: '53',
      within_county: '033',
    };

    const desc = out(await compare(tracts));
    expect(desc.rows.map((row) => [row.geography_geoid, row.rank, row.share?.percent])).toEqual([
      ['53033000102', 1, 3],
      ['53033000101', 2, 0],
      ['53033000200', 2, 0],
      ['53033990100', 4, null],
    ]);
    const asc = out(await compare({ ...tracts, sort_dir: 'asc', limit: 1, offset: 1 }));
    expect(asc.rows.map((row) => [row.geography_geoid, row.rank])).toEqual([['53033000200', 1]]);
    expect(asc.notice).toContain('A page boundary falls inside a numeric tie group');
    const last = out(await compare({ ...tracts, sort_dir: 'asc', limit: 1, offset: 3 }));
    expect(last.rows.map((row) => [row.geography_geoid, row.rank])).toEqual([['53033990100', 4]]);
  });

  it.each([
    ['a sibling line', 'B28002_002E', { percent: 37.0625, moe: 9.394832182761357 }],
    [
      'a line of another table',
      'B11001_001E',
      { percent: 25.782608695652176, moe: 6.307934583481463 },
    ],
  ])('takes the ratio margin over %s', async (_name, denominator, summers) => {
    serveWv();

    const result = await compare({ ...noInternet, denominator });

    expect(out(result).share_of?.margin_formula).toBe('ratio');
    const row = out(result).rows.find((r) => r.geography_geoid === '54089');
    expect(row?.share?.percent).toBeCloseTo(summers.percent, 12);
    expect(row?.share?.moe).toBeCloseTo(summers.moe, 12);
    expect(textOf(result)).toContain('Its margin of error follows the Census ratio formula.');
  });

  it('returns a denominator or margin the caller listed as its own variable, once', async () => {
    serveWv();

    const result = await compare({
      ...noInternet,
      variables: ['B28002_013E', 'B28002_013M', 'b28002_001e'],
      denominator: 'B28002_001E.',
    });

    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'NAME',
      'B28002_013E',
      'B28002_013M',
      'B28002_001E',
      'B28002_001M',
    ]);
    expect(Object.keys(out(result).rows[0]?.variables ?? {})).toEqual([
      'B28002_013E',
      'B28002_013M',
      'B28002_001E',
    ]);
    expect(out(result).rows[0]?.share).toEqual({
      percent: 26.30294965624307,
      moe: 6.248362942056496,
    });
  });

  it.each([
    ['B25070_010E', 'B25070_001E', 'B25070_011E, a line'],
    ['B25072_007E', 'B25072_002E', 'B25072_008E, a line'],
    ['B25072_007E', 'B25072_001E', 'B25072_008E and B25072_015E, lines'],
  ])('names the "Not computed" lines under %s ÷ %s', async (numerator, denominator, named) => {
    serveMetadata('acs/acs5', 2024, detailed);
    serveData('acs/acs5', 2024, answer([['089', { [numerator]: '10', [denominator]: '100' }]]));

    const result = await compare({ ...inWv, variables: [numerator], denominator });

    const notice = `The denominator ${denominator} includes ${named} the Census labels "Not computed"`;
    expect(out(result).notice).toContain(notice);
    expect(readNotice(result)).toContain(notice);
  });

  it('names no "Not computed" line where none sits under the denominator', async () => {
    serveWv();

    const result = await compare(noInternet);

    expect(out(result).notice ?? '').not.toContain('Not computed');
  });

  /** Every dataset family the tool serves: what the share reads, and what each row gets. */
  const families: ReadonlyArray<{
    dataset: string;
    year: number;
    variables: Record<string, unknown>;
    numerator: string;
    denominator: string;
    predicates?: Record<string, string>;
    rows: ReadonlyArray<readonly [string, Cells]>;
    reads: string[];
    shares: Share[];
    margin_formula?: string;
  }> = [
    {
      dataset: 'acs/acs5/profile',
      year: 2024,
      variables: {
        DP04_0001E: line('Estimate!!HOUSING OCCUPANCY!!Total housing units', 'DP04'),
        DP04_0003E: line(
          'Estimate!!HOUSING OCCUPANCY!!Total housing units!!Vacant housing units',
          'DP04',
        ),
      },
      numerator: 'DP04_0003E',
      denominator: 'DP04_0001E',
      rows: [
        ['001', { DP04_0003E: '300', DP04_0003M: '40', DP04_0001E: '2000', DP04_0001M: '50' }],
        ['003', { DP04_0003E: '10', DP04_0003M: '5', DP04_0001E: '0', DP04_0001M: '5' }],
      ],
      reads: ['DP04_0001E', 'DP04_0003M', 'DP04_0001M'],
      shares: [
        { percent: 15, moe: 2.0348525745124633 },
        { percent: null, reason: 'DP04_0001E is 0, so the share is undefined' },
      ],
      margin_formula: 'ratio',
    },
    {
      dataset: 'acs/acs5/subject',
      year: 2024,
      variables: {
        S2801_C01_001E: line('Estimate!!Total!!Total households', 'S2801'),
        S2801_C01_019E: line(
          'Estimate!!Total!!Total households!!TYPE OF INTERNET SUBSCRIPTIONS!!Without an Internet subscription',
          'S2801',
        ),
      },
      numerator: 'S2801_C01_019E',
      denominator: 'S2801_C01_001E',
      rows: [
        [
          '001',
          {
            S2801_C01_019E: '120',
            S2801_C01_019M: '30',
            S2801_C01_001E: '1000',
            S2801_C01_001M: '60',
          },
        ],
        [
          '003',
          {
            S2801_C01_019E: '-888888888',
            S2801_C01_019M: '-888888888',
            S2801_C01_001E: '800',
            S2801_C01_001M: '40',
          },
        ],
      ],
      reads: ['S2801_C01_001E', 'S2801_C01_019M', 'S2801_C01_001M'],
      shares: [
        { percent: 12, moe: 3.085190431723786 },
        { percent: null, reason: 'S2801_C01_019E was withheld' },
      ],
      margin_formula: 'ratio',
    },
    {
      dataset: 'acs/acs5/cprofile',
      year: 2024,
      variables: {
        CP04_2024_001E: line('2020-2024 Estimates!!HOUSING OCCUPANCY!!Total housing units', 'CP04'),
        CP04_2024_003E: line(
          '2020-2024 Estimates!!HOUSING OCCUPANCY!!Total housing units!!Vacant housing units',
          'CP04',
        ),
      },
      numerator: 'CP04_2024_003E',
      denominator: 'CP04_2024_001E',
      rows: [
        ['001', { CP04_2024_003E: '300', CP04_2024_001E: '2000' }],
        // "(X)" is the annotation symbol for -888888888, not applicable (#154).
        ['003', { CP04_2024_003E: '(X)', CP04_2024_001E: '900' }],
      ],
      reads: ['CP04_2024_001E'],
      shares: [{ percent: 15 }, { percent: null, reason: 'CP04_2024_003E was withheld' }],
    },
    {
      // An allocation table: its attribute lists name no margin, and the API rejects an M code.
      dataset: 'acs/acs5',
      year: 2024,
      variables: {
        B99191_001E: { ...line('Estimate!!Total:', 'B99191'), attributes: 'B99191_001EA' },
        B99191_002E: {
          ...line('Estimate!!Total:!!No income allocated', 'B99191'),
          attributes: 'B99191_002EA',
        },
      },
      numerator: 'B99191_002E',
      denominator: 'B99191_001E',
      rows: [
        ['001', { B99191_002E: '600', B99191_001E: '1000' }],
        ['003', { B99191_002E: '5', B99191_001E: '0' }],
      ],
      reads: ['B99191_001E'],
      shares: [
        { percent: 60 },
        { percent: null, reason: 'B99191_001E is 0, so the share is undefined' },
      ],
    },
    {
      dataset: 'dec/pl',
      year: 2020,
      variables: {
        P1_001N: line(' !!Total:', 'P1'),
        P1_003N: line(' !!Total:!!Population of one race:!!White alone', 'P1'),
      },
      numerator: 'P1_003N',
      denominator: 'P1_001N',
      rows: [
        ['001', { P1_003N: '700', P1_001N: '1000' }],
        ['003', { P1_003N: '50', P1_001N: null }],
      ],
      reads: ['P1_001N'],
      shares: [{ percent: 70 }, { percent: null, reason: 'P1_001N has no value' }],
    },
    {
      dataset: 'pep/charv',
      year: 2023,
      variables: {
        POP: { label: 'Population Estimate', predicateType: 'int', group: 'PEP_ALLDATA' },
        MEDAGE: { label: 'Median Age', predicateType: 'float', group: 'PEP_AGESEX' },
        MONTH: {
          label: 'Vintage Month',
          predicateType: 'string',
          group: 'PEP_ALLDATA',
          attributes: 'MONTH_DESC',
        },
        GEOCOMP: {
          label: 'GEO_ID Component',
          required: 'default displayed',
          predicateType: 'string',
          group: 'N/A',
        },
      },
      numerator: 'MEDAGE',
      denominator: 'POP',
      predicates: { MONTH: '7' },
      rows: [
        ['001', { MEDAGE: '40.5', POP: '1000', MONTH: '7', MONTH_DESC: 'July' }],
        ['003', { MEDAGE: '38', POP: '0', MONTH: '7', MONTH_DESC: 'July' }],
      ],
      reads: ['POP'],
      shares: [{ percent: 4.05 }, { percent: null, reason: 'POP is 0, so the share is undefined' }],
    },
    {
      dataset: 'cbp',
      year: 2023,
      variables: {
        ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
        EMP: { label: 'Number of employees', predicateType: 'int', attributes: 'EMP_F' },
      },
      numerator: 'EMP',
      denominator: 'ESTAB',
      rows: [
        ['001', { EMP: '500', EMP_F: '', ESTAB: '20', ESTAB_F: '' }],
        ['003', { EMP: '0', EMP_F: 'D', ESTAB: '12', ESTAB_F: '' }],
      ],
      reads: ['ESTAB', 'EMP_F', 'ESTAB_F'],
      shares: [{ percent: 2500 }, { percent: null, reason: 'EMP was withheld' }],
    },
    {
      dataset: 'ecnbasic',
      year: 2022,
      variables: {
        ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
        RCPTOT: { label: 'Sales ($1,000)', predicateType: 'int', attributes: 'RCPTOT_F' },
      },
      numerator: 'RCPTOT',
      denominator: 'ESTAB',
      rows: [
        ['001', { RCPTOT: '9000', RCPTOT_F: '', ESTAB: '30', ESTAB_F: '' }],
        ['003', { RCPTOT: '400', RCPTOT_F: '', ESTAB: '0', ESTAB_F: 'D' }],
      ],
      reads: ['ESTAB', 'RCPTOT_F', 'ESTAB_F'],
      shares: [{ percent: 30000 }, { percent: null, reason: 'ESTAB was withheld' }],
    },
    {
      dataset: 'nonemp',
      year: 2022,
      variables: {
        NESTAB: {
          label: 'Number of nonemployer establishments',
          predicateType: 'int',
          attributes: 'NESTAB_F',
        },
        NRCPTOT: {
          label: 'Nonemployer sales ($1,000)',
          predicateType: 'int',
          attributes: 'NRCPTOT_F',
        },
      },
      numerator: 'NRCPTOT',
      denominator: 'NESTAB',
      rows: [
        ['001', { NRCPTOT: '1200', NRCPTOT_F: '', NESTAB: '40', NESTAB_F: '' }],
        ['003', { NRCPTOT: '0', NRCPTOT_F: 'D', NESTAB: '0', NESTAB_F: 'D' }],
      ],
      reads: ['NESTAB', 'NRCPTOT_F', 'NESTAB_F'],
      shares: [
        { percent: 3000 },
        { percent: null, reason: 'NRCPTOT was withheld and NESTAB was withheld' },
      ],
    },
  ];

  it.each(families.map((family) => [family.dataset, family] as const))(
    '%s reads the share columns it publishes and shares every row',
    async (_name, family) => {
      serveMetadata(family.dataset, family.year, family.variables);
      serveData(family.dataset, family.year, answer(family.rows));

      const result = await compare({
        geography_level: 'county',
        within: '54',
        dataset: family.dataset,
        year: family.year,
        variables: [family.numerator],
        denominator: family.denominator,
        ...(family.predicates && { predicates: family.predicates }),
      });

      expect(result.isError).toBeFalsy();
      const get = getList(dataCalls(family.dataset, family.year)[0]);
      expect(get.slice(0, 2)).toEqual(['NAME', family.numerator]);
      expect(get).toEqual(expect.arrayContaining(family.reads));
      // A margin column only where the dataset publishes one.
      expect(get.filter((column) => /\dM$/.test(column))).toEqual(
        family.reads.filter((column) => /\dM$/.test(column)),
      );
      const data = out(result);
      expect(data.rows.map((row) => row.share)).toEqual(
        family.shares.map((share) =>
          share.moe === undefined ? share : { ...share, moe: expect.closeTo(share.moe, 12) },
        ),
      );
      expect(data.rows.map((row) => row.rank)).toEqual([1, 2]);
      expect(data.share_of).toEqual({
        numerator: family.numerator,
        denominator: family.denominator,
        ...(family.margin_formula && { margin_formula: family.margin_formula }),
      });
      for (const row of data.rows) {
        expect(Object.keys(row.variables)).toEqual([family.numerator, family.denominator]);
      }
      const text = textOf(result);
      expect(text).toContain(`**Share:** 100 × ${family.numerator} ÷ ${family.denominator}`);
      expect(text).toContain(`**Share:** N/A (${family.shares[1]?.reason})`);
    },
  );

  it('shares nothing on a code column and says the rows are not ranked', async () => {
    serveMetadata('acs/acs5', 2024, detailed);
    serveData(
      'acs/acs5',
      2024,
      answer(WV.map(([code, cells]) => [code, { ...cells, STATE: '54' }])),
    );

    const result = await compare({ ...noInternet, denominator: 'STATE' });

    expect(result.isError).toBeFalsy();
    expect(out(result).rows[0]?.share).toEqual({
      percent: null,
      reason: 'STATE holds text, not a number',
    });
    expect(out(result).rows[0]?.variables.STATE).toEqual({
      estimate: null,
      suppressed: false,
      value: '54',
    });
    expect(ranked(result).map(([, rank]) => rank)).toEqual([1, 2, 3, 4, 5, 6]);
    const notice =
      // Every row's STATE holds text, and one row's numerator was withheld besides.
      'No row carries a share of B28002_013E ÷ STATE — on every row a part holds text or was withheld — so the rows are not ranked';
    expect(out(result).notice).toContain(notice);
    expect(readNotice(result)).toContain(notice);
  });

  it('says the rows are not ranked when every denominator is 0', async () => {
    serveMetadata('acs/acs5', 2024, detailed);
    serveData(
      'acs/acs5',
      2024,
      answer([
        ['001', { B28002_013E: '0', B28002_001E: '0' }],
        ['003', { B28002_013E: '-666666666', B28002_001E: '0' }],
      ]),
    );

    const result = await compare(noInternet);

    expect(out(result).notice).toContain(
      'No row carries a share of B28002_013E ÷ B28002_001E — on every row a part was withheld or B28002_001E is 0 —',
    );
  });

  it.each([
    [
      'two codes',
      'B28002_001E, B11001_001E',
      'denominator "B28002_001E, B11001_001E" holds more than one code, and a share divides by one.',
    ],
    ['a code with a hyphen', 'B28002-001E', 'denominator "B28002-001E" is not a variable code.'],
    [
      'a whole table',
      'group(B28002)',
      'denominator "group(B28002)" names a whole table, and a share divides by one column.',
    ],
  ])('refuses a denominator holding %s before any request', async (_name, denominator, message) => {
    const result = await compare({ ...noInternet, denominator });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.data.reason).toBe('invalid_denominator');
    expect(error.message).toBe(message);
    expect(calls).toEqual([]);
  });

  /**
   * The recovery names a code from the caller's own sort_by — its table's first line, read from
   * the code's shape before any request — and no other table's: B28002_001E followed verbatim on
   * acs/acs5/profile is variable_not_found.
   */
  const generic =
    "Name one code alone in denominator, usually the total sort_by counts part of, or omit it to rank on sort_by's own value.";
  it.each([
    [
      'an ACS detailed line',
      'B17001_002E',
      "Name one code alone in denominator, usually the total sort_by counts part of (in a count table, its table's first line: B17001_001E for B17001_002E), or omit it to rank on sort_by's own value.",
      ['B17001_001E', 'B17001_002E'],
    ],
    [
      'a decennial line',
      'P1_003N',
      "Name one code alone in denominator, usually the total sort_by counts part of (in a count table, its table's first line: P1_001N for P1_003N), or omit it to rank on sort_by's own value.",
      ['P1_001N', 'P1_003N'],
    ],
    ['a table’s first line', 'B19013_001E', generic, []],
    ['a subject column', 'S1701_C03_001E', generic, []],
    ['a profile percentage', 'DP03_0128PE', generic, []],
    ['a business measure', 'EMP', generic, []],
  ])('names no other table than %s’s own in the recovery', async (_name, sortBy, hint, codes) => {
    const result = await compare({
      ...inWv,
      variables: [sortBy],
      denominator: 'B28002_001E B11001_001E',
    });

    const error = errorOf(result);
    expect(error.data.reason).toBe('invalid_denominator');
    expect((error.data.recovery as { hint: string }).hint).toBe(hint);
    const text = textOf(result);
    for (const code of codes) expect(text).toContain(`\`${code}\``);
    expect(calls).toEqual([]);
  });

  it.each([
    [
      'a whole table',
      'group(B11001)',
      'B17001_002E',
      "Name one column instead, usually the total sort_by counts part of (in a count table, its table's first line: B17001_001E for B17001_002E).",
    ],
    [
      'a code with a hyphen',
      'B17001-001E',
      'B17001_002E',
      "A code holds only letters, digits, and underscores, as sort_by's B17001_002E does; census_search_variables finds the code for a concept.",
    ],
  ])('words the recovery for %s from sort_by', async (_name, denominator, sortBy, hint) => {
    const result = await compare({ ...inWv, variables: [sortBy], denominator });

    expect((errorOf(result).data.recovery as { hint: string }).hint).toBe(hint);
    expect(textOf(result)).not.toContain('B28002');
  });

  /** Every code the message quotes renders as code in content[], not the first alone. */
  it('renders each code the message quotes as code in content[]', async () => {
    const result = await compare({ ...noInternet, denominator: 'b28002_001e, B11001_001E' });

    const text = textOf(result);
    expect(text).toContain(
      'Error: denominator "`B28002_001E`, `B11001_001E`" holds more than one code',
    );
    expect(text).toContain('`B28002_001E` for `B28002_013E`');
  });

  it('counts the share columns against the column limit and names them', async () => {
    const lines = Object.fromEntries(
      Array.from({ length: 48 }, (_, i) => {
        const code = `B01001_${String(i + 1).padStart(3, '0')}E`;
        return [code, line(`Estimate!!Total:!!Line ${i + 1}`, 'B01001')];
      }),
    );
    serveMetadata('acs/acs5', 2024, lines);
    serveData('acs/acs5', 2024, answer([['089', {}]]));
    const codes = Object.keys(lines);

    const over = await compare({ ...inWv, variables: codes.slice(0, 47), denominator: codes[47] });

    expect(over.isError).toBe(true);
    expect(errorOf(over).data).toMatchObject({
      reason: 'too_many_variables',
      requested: 47,
      maxVariables: 46,
    });
    expect(errorOf(over).message).toBe(
      "47 variable codes requested besides the share's columns, but this query can carry at most 46: the Census API accepts 50 columns per request, and every query also sends NAME, plus the 3 columns the share reads (B01001_048E, B01001_001M, B01001_048M): its denominator, and each part's margin of error or flag where the dataset publishes one, counted here whether or not variables names them.",
    );
    expect(dataCalls('acs/acs5', 2024)).toEqual([]);

    const fits = await compare({ ...inWv, variables: codes.slice(0, 46), denominator: codes[47] });
    expect(fits.isError).toBeFalsy();
    expect(getList(dataCalls('acs/acs5', 2024)[0])).toHaveLength(50);
  });
});

// ---------------------------------------------------------------------------------------------
// #142 — an ACS median, quartile, or quintile in an open-ended interval
// ---------------------------------------------------------------------------------------------

describe('an open-ended ACS median, quartile, or quintile is flagged from its annotation (#142)', () => {
  type Cells = Readonly<Record<string, string | null>>;

  /** A variables.json estimate entry, listing its annotation and margin columns as ACS does. */
  const estimate = (label: string, concept: string, code: string, predicateType = 'int') => ({
    label,
    concept,
    predicateType,
    group: code.split('_')[0],
    attributes: `${code}A,${code.slice(0, -1)}M,${code.slice(0, -1)}MA`,
  });
  /** acs/acs5 lines as variables.json labels them (2024, and 2009 where noted). */
  const lines = {
    B25077_001E: estimate(
      'Estimate!!Median value (dollars)',
      'Median Value (Dollars)',
      'B25077_001E',
    ),
    B25078_001E: estimate(
      'Estimate!!Upper value quartile (dollars)',
      'Upper Value Quartile (Dollars)',
      'B25078_001E',
    ),
    // The label names no statistic; the detailed table's concept does.
    B19080_005E: estimate(
      'Estimate!!Lower Limit of Top 5 Percent',
      'Household Income Quintile Upper Limits',
      'B19080_005E',
    ),
    B19013_001E: estimate(
      'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      'B19013_001E',
    ),
    B25035_001E: estimate(
      'Estimate!!Median year structure built',
      'Median Year Structure Built',
      'B25035_001E',
      'string',
    ),
    B01003_001E: estimate('Estimate!!Total', 'Total Population', 'B01003_001E'),
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  };

  /**
   * Answer as api.census.gov does: the get= columns, a `group(<ID>)` item spread into its table's
   * columns, then the parents and the tract, one row a tract in the order given. A column a row
   * does not list is an empty cell.
   */
  const answer =
    (
      rows: ReadonlyArray<readonly [string, Cells]>,
      parents: readonly [string, string] = ['53', '033'],
      groups: Readonly<Record<string, readonly string[]>> = {},
    ) =>
    (url: URL): Body => {
      const header = getList(url).flatMap((column) => groups[column] ?? [column]);
      return [
        [...header, 'state', 'county', 'tract'],
        ...rows.map(([tract, cells]) => [
          ...header.map((column) =>
            column === 'NAME' ? `Census Tract ${tract}` : (cells[column] ?? null),
          ),
          ...parents,
          tract,
        ]),
      ];
    };

  const tract = { geography_level: 'tract', parent_fips: '53', county_fips: '033' };
  const annotations = (url: URL | undefined) => getList(url).filter((c) => c.endsWith('EA'));

  // Characterization: what holds before and after the annotation check.
  it('asks no annotation for a count and flags none, as before', async () => {
    serveMetadata('acs/acs5', 2024, lines);
    serveData(
      'acs/acs5',
      2024,
      answer([['004101', { B01003_001E: '5112', B01003_001EA: null, B01003_001M: '402' }]]),
    );

    const result = await runToolContract(censusQueryData, {
      ...tract,
      variables: ['B01003_001E', 'B01003_001M'],
      geography_fips: '004101',
    });

    expect(getList(dataCalls('acs/acs5', 2024)[0])).toEqual(['NAME', 'B01003_001E', 'B01003_001M']);
    expect(structured(result).rows[0]?.variables.B01003_001E).toEqual({
      estimate: 5112,
      moe: 402,
      suppressed: false,
    });
    expect(structured(result).notice).toBeUndefined();
  });

  it('flags call 1’s top-coded median, quartile, and quintile limit with no M code requested', async () => {
    serveMetadata('acs/acs5', 2024, lines);
    serveData(
      'acs/acs5',
      2024,
      answer([
        [
          '004101',
          {
            B25077_001E: '2000001',
            B25077_001EA: '2,000,000+',
            B25078_001E: '2000001',
            B25078_001EA: '2,000,000+',
            B19080_005E: '250001',
            B19080_005EA: '250,000+',
          },
        ],
      ]),
    );

    const result = await runToolContract(censusQueryData, {
      ...tract,
      variables: ['B25077_001E', 'B25078_001E', 'B19080_005E'],
      geography_fips: '004101',
    });

    expect(annotations(dataCalls('acs/acs5', 2024)[0])).toEqual([
      'B25077_001EA',
      'B25078_001EA',
      'B19080_005EA',
    ]);
    const output = structured(result);
    // The annotation columns the server added are read, never returned or labelled.
    expect(Object.keys(output.rows[0]?.variables ?? {})).toEqual([
      'B25077_001E',
      'B25078_001E',
      'B19080_005E',
    ]);
    expect(Object.keys(output.variable_labels)).toEqual([
      'B25077_001E',
      'B25078_001E',
      'B19080_005E',
    ]);
    expect(output.rows[0]?.variables).toEqual({
      B25077_001E: { estimate: 2000001, suppressed: false, open_ended: true },
      B25078_001E: { estimate: 2000001, suppressed: false, open_ended: true },
      B19080_005E: { estimate: 250001, suppressed: false, open_ended: true },
    });
    const text = textOf(result);
    expect(text).toMatch(/\*\*B25077_001E:\*\* 2,000,001 \(open-ended/);
    expect(text).toMatch(/\*\*B25078_001E:\*\* 2,000,001 \(open-ended/);
    expect(text).toMatch(/\*\*B19080_005E:\*\* 250,001 \(open-ended/);
    expect(text).not.toContain('B25077_001EA');
  });

  it('flags call 2’s tied top-coded tracts in a comparison, ranked by the figure', async () => {
    serveMetadata('acs/acs5', 2024, lines);
    serveData(
      'acs/acs5',
      2024,
      answer(
        [
          ['000700', { B19013_001E: '250001', B19013_001EA: '250,000+' }],
          ['001300', { B19013_001E: '249091', B19013_001EA: null }],
          ['007100', { B19013_001E: '250001', B19013_001EA: '250,000+' }],
        ],
        ['36', '061'],
      ),
    );

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B19013_001E'],
      geography_level: 'tract',
      within: '36',
      within_county: '061',
    });

    expect(annotations(dataCalls('acs/acs5', 2024)[0])).toEqual(['B19013_001EA']);
    const rows = structured(result).rows;
    expect(
      rows.map((r) => [r.geography_geoid, r.rank, r.variables.B19013_001E?.open_ended]),
    ).toEqual([
      ['36061000700', 1, true],
      ['36061007100', 1, true],
      ['36061001300', 3, undefined],
    ]);
    expect(textOf(result).match(/250,001 \(open-ended/g)).toHaveLength(2);
    expect(textOf(result)).not.toMatch(/249,091 \(open-ended/);
  });

  /**
   * acs/acs5 2009 publishes an open-ended estimate's margin as 0 (api.census.gov, King County
   * tracts): 005302 is "1,000,000+" at 1000001 ± 0, and 23 tracts are "1939-" at 1939 ± 0.
   */
  it('flags call 3’s 2009 estimates whose margin is published as 0, with moe null', async () => {
    serveMetadata('acs/acs5', 2009, {
      ...lines,
      B25035_001E: {
        ...lines.B25035_001E,
        concept: 'MEDIAN YEAR STRUCTURE BUILT',
        predicateType: 'int',
      },
    });
    serveData(
      'acs/acs5',
      2009,
      answer([
        [
          '000100',
          {
            B25077_001E: '412300',
            B25077_001M: '30120',
            B25035_001E: '1952',
            B25035_001M: '3',
          },
        ],
        [
          '005302',
          {
            B25077_001E: '1000001',
            B25077_001EA: '1,000,000+',
            B25077_001M: '0',
            B25035_001E: '1939',
            B25035_001EA: '1939-',
            B25035_001M: '0',
          },
        ],
      ]),
    );

    const result = await runToolContract(censusQueryData, {
      ...tract,
      year: 2009,
      variables: ['B25077_001E', 'B25077_001M', 'B25035_001E', 'B25035_001M'],
      geography_fips: '*',
      limit: 500,
    });

    expect(annotations(dataCalls('acs/acs5', 2009)[0])).toEqual(['B25077_001EA', 'B25035_001EA']);
    const [ordinary, open] = structured(result).rows;
    expect(ordinary?.variables.B25077_001E).toEqual({
      estimate: 412300,
      moe: 30120,
      suppressed: false,
    });
    expect(ordinary?.variables.B25035_001E).toEqual({ estimate: 1952, moe: 3, suppressed: false });
    for (const code of ['B25077_001E', 'B25035_001E']) {
      expect(open?.variables[code]).toMatchObject({
        moe: null,
        open_ended: true,
        suppressed: false,
      });
      // The 0 beside it is no margin.
      const margin = open?.variables[`${code.slice(0, -1)}M`];
      expect(margin).toMatchObject({ estimate: null, suppressed: true });
      expect(margin?.suppression_reason).toMatch(/open-ended/);
    }
    const text = textOf(result);
    expect(text).toMatch(/\*\*B25077_001E:\*\* 1,000,001 \(open-ended/);
    expect(text).toContain('**B25035_001E:** 1952 ± 3');
    expect(text).toMatch(/\*\*B25035_001E:\*\* 1939 \(open-ended/);
    expect(text).not.toContain('± 0');
    expect(text).toContain('**B25077_001E:** 412,300 ± 30,120');
  });

  it('reads a cell as open-ended only when it is a number followed by + or -', async () => {
    serveMetadata('acs/acs5', 2024, lines);
    const cells = [
      '2,000,000+',
      '2000000+',
      '50.0+',
      '10.0-',
      '1939-',
      '-',
      '***',
      '(X)',
      '',
      null,
    ];
    serveData(
      'acs/acs5',
      2024,
      answer(
        cells.map((cell, i) => [
          String(i + 1).padStart(6, '0'),
          { B25077_001E: '2000001', B25077_001EA: cell },
        ]),
      ),
    );

    const result = await runToolContract(censusQueryData, {
      ...tract,
      variables: ['B25077_001E'],
      geography_fips: '*',
    });

    expect(
      structured(result).rows.map((r) => r.variables.B25077_001E?.open_ended ?? false),
    ).toEqual([true, true, true, true, true, false, false, false, false, false]);
  });

  /** acs/acs5 2009 `group(B25077)` for tract 005302, whose margin is published as 0. */
  it('reads the annotation a group query returns, without naming it in get=', async () => {
    const table = ['B25077_001E', 'B25077_001EA', 'B25077_001M', 'B25077_001MA', 'GEO_ID', 'NAME'];
    serveMetadata('acs/acs5', 2009, lines);
    serveData(
      'acs/acs5',
      2009,
      answer(
        [
          [
            '005302',
            {
              B25077_001E: '1000001',
              B25077_001EA: '1,000,000+',
              B25077_001M: '0',
              B25077_001MA: null,
              GEO_ID: '1400000US53033005302',
            },
          ],
        ],
        ['53', '033'],
        { 'group(B25077)': table },
      ),
    );

    const result = await runToolContract(censusQueryData, {
      ...tract,
      year: 2009,
      group: 'B25077',
      geography_fips: '005302',
    });

    expect(getList(dataCalls('acs/acs5', 2009)[0])).toEqual(['NAME', 'group(B25077)']);
    const variables = structured(result).rows[0]?.variables ?? {};
    expect(Object.keys(variables)).toEqual(['B25077_001E', 'B25077_001M']);
    expect(variables.B25077_001E).toEqual({
      estimate: 1000001,
      moe: null,
      suppressed: false,
      open_ended: true,
    });
  });

  it('flags a comparison profile, which publishes no margin, from its annotation alone', async () => {
    routes.push({
      match: (u) => u.pathname === `${at('acs/acs5/cprofile', 2024)}/geography.json`,
      respond: () => ({
        fips: [
          { name: 'state', geoLevelDisplay: '040' },
          { name: 'place', geoLevelDisplay: '160', requires: ['state'], wildcard: ['state'] },
        ],
      }),
    });
    serveMetadata('acs/acs5/cprofile', 2024, {
      CP04_2024_089E: {
        label: '2020-2024 Estimates!!VALUE!!Owner-occupied units!!Median (dollars)',
        concept: 'Comparative Housing Characteristics',
        predicateType: 'int',
        group: 'CP04',
        attributes: 'CP04_2024_089EA,CP04_2024to2019_089SS',
      },
      GEOCOMP: lines.GEOCOMP,
    });
    serveData('acs/acs5/cprofile', 2024, (url) => [
      [...getList(url), 'state', 'place'],
      ['Atherton town, California', '2000001', '2000000+', '06', '03092'],
    ]);

    const result = await runToolContract(censusQueryData, {
      dataset: 'acs/acs5/cprofile',
      variables: ['CP04_2024_089E'],
      geography_level: 'place',
      geography_fips: '03092',
      parent_fips: '06',
    });

    expect(getList(dataCalls('acs/acs5/cprofile', 2024)[0])).toEqual([
      'NAME',
      'CP04_2024_089E',
      'CP04_2024_089EA',
    ]);
    expect(structured(result).rows[0]?.variables.CP04_2024_089E).toEqual({
      estimate: 2000001,
      suppressed: false,
      open_ended: true,
    });
  });

  /**
   * A subject table's concept spans its count columns: S1903's "Median Income…" covers
   * S1903_C01, household counts, so only a column whose own label names a median is checked.
   */
  it('checks a subject column by its own label, never by its table’s concept', async () => {
    serveMetadata('acs/acs5/subject', 2024, {
      S1903_C01_001E: estimate(
        'Estimate!!Number!!HOUSEHOLD INCOME BY RACE AND HISPANIC OR LATINO ORIGIN OF HOUSEHOLDER!!Households',
        'Median Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
        'S1903_C01_001E',
      ),
      S1903_C03_001E: estimate(
        'Estimate!!Median income (dollars)!!HOUSEHOLD INCOME BY RACE AND HISPANIC OR LATINO ORIGIN OF HOUSEHOLDER!!Households',
        'Median Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
        'S1903_C03_001E',
      ),
      GEOCOMP: lines.GEOCOMP,
    });
    serveData(
      'acs/acs5/subject',
      2024,
      answer(
        [
          [
            '007100',
            { S1903_C01_001E: '1820', S1903_C03_001E: '250001', S1903_C03_001EA: '250,000+' },
          ],
        ],
        ['36', '061'],
      ),
    );

    const result = await runToolContract(censusQueryData, {
      dataset: 'acs/acs5/subject',
      variables: ['S1903_C01_001E', 'S1903_C03_001E'],
      geography_level: 'tract',
      geography_fips: '007100',
      parent_fips: '36',
      county_fips: '061',
    });

    expect(annotations(dataCalls('acs/acs5/subject', 2024)[0])).toEqual(['S1903_C03_001EA']);
    const variables = structured(result).rows[0]?.variables ?? {};
    expect(variables.S1903_C01_001E).toEqual({ estimate: 1820, suppressed: false });
    expect(variables.S1903_C03_001E).toMatchObject({ estimate: 250001, open_ended: true });
  });

  describe('the column limit', () => {
    /** 48 count lines and one median: NAME and 49 codes fill the request. */
    const counts = Object.fromEntries(
      Array.from({ length: 48 }, (_, i) => {
        const code = `B01001_${String(i + 1).padStart(3, '0')}E`;
        return [code, estimate(`Estimate!!Total:!!Line ${i + 1}`, 'Sex by Age', code)];
      }),
    );
    const full = [...Object.keys(counts), 'B25077_001E'];
    const topCoded = { B25077_001E: '2000001', B25077_001EA: '2,000,000+' };

    it.each([
      ['census_query_data', censusQueryData, { ...tract, geography_fips: '004101' }],
      [
        'census_compare_geographies',
        censusCompareGeographies,
        { geography_level: 'tract', within: '53', within_county: '033', sort_by: 'B25077_001E' },
      ],
    ] as const)(
      '%s checks the annotation in a spare column and names the code without one',
      async (_name, tool, scope) => {
        serveMetadata('acs/acs5', 2024, { ...lines, ...counts });
        serveData('acs/acs5', 2024, answer([['004101', topCoded]]));

        const spare = await runToolContract(tool, { ...scope, variables: full.slice(1) });
        expect(getList(dataCalls('acs/acs5', 2024)[0])).toHaveLength(50);
        expect(structured(spare).rows[0]?.variables.B25077_001E?.open_ended).toBe(true);
        expect(structured(spare).notice ?? '').not.toContain('B25077_001E');

        const crowded = await runToolContract(tool, { ...scope, variables: full });
        expect(getList(dataCalls('acs/acs5', 2024)[1])).toEqual(['NAME', ...full]);
        expect(structured(crowded).rows[0]?.variables.B25077_001E?.open_ended).toBeUndefined();
        const notice = structured(crowded).notice ?? '';
        expect(notice).toContain('Open-ended intervals were not checked for B25077_001E');
        expect(notice).not.toContain('B01001_001E');
        expect(readNotice(crowded)).toContain(
          'Open-ended intervals were not checked for B25077_001E',
        );
      },
    );

    /**
     * A comparison ranks on sort_by, and a share reads both its parts, so a free annotation column
     * goes to sort_by first, then to the denominator, ahead of the medians listed before them.
     */
    it('census_compare_geographies checks sort_by first, then the denominator', async () => {
      serveMetadata('acs/acs5', 2024, { ...lines, ...counts });
      serveData(
        'acs/acs5',
        2024,
        answer([
          [
            '004101',
            {
              B19013_001E: '250001',
              B19013_001EA: '250,000+',
              B25077_001E: '2000001',
              B25077_001EA: '2,000,000+',
            },
          ],
        ]),
      );
      const scope = { geography_level: 'tract', within: '53', within_county: '033' };
      const listed = (n: number) => [
        ...Object.keys(counts).slice(0, n),
        'B25077_001E',
        'B19013_001E',
      ];

      // NAME + 48 codes = 49: one column is free.
      const ranked = await runToolContract(censusCompareGeographies, {
        ...scope,
        variables: listed(46),
        sort_by: 'B19013_001E',
      });
      expect(annotations(dataCalls('acs/acs5', 2024)[0])).toEqual(['B19013_001EA']);
      expect(structured(ranked).rows[0]?.variables.B19013_001E?.open_ended).toBe(true);
      const notice = structured(ranked).notice ?? '';
      expect(notice).toContain('Open-ended intervals were not checked for B25077_001E:');
      expect(notice).toContain(
        'Query those codes in calls of at most 24 to check them: a call like this one has 49 of the 50 columns for codes',
      );

      // NAME + 44 codes + the denominator and both parts' margins = 48: two are free.
      const shared = await runToolContract(censusCompareGeographies, {
        ...scope,
        variables: listed(42),
        sort_by: 'B19013_001E',
        denominator: 'B25078_001E',
      });
      expect(annotations(dataCalls('acs/acs5', 2024)[1])).toEqual(['B19013_001EA', 'B25078_001EA']);
      const sharedNotice = structured(shared).notice ?? '';
      expect(sharedNotice).toContain('Open-ended intervals were not checked for B25077_001E:');
      // NAME and the share's three columns leave 46 for codes.
      expect(sharedNotice).toContain('calls of at most 23 to check them');
      expect(readNotice(shared)).toContain('calls of at most 23 to check them');
    });
  });

  /**
   * A margin requested without its estimate: acs/acs5 2009 publishes an open-ended estimate's
   * margin as 0 (api.census.gov, King County tracts), so the estimate's annotation column is read
   * for it and the margin reads as not computable, never as a zero margin.
   */
  it.each([
    ['census_query_data', censusQueryData, { ...tract, geography_fips: '*', limit: 500 }],
    [
      'census_compare_geographies',
      censusCompareGeographies,
      { geography_level: 'tract', within: '53', within_county: '033' },
    ],
  ] as const)(
    '%s reads a margin requested alone against its estimate’s annotation (2009)',
    async (_name, tool, scope) => {
      serveMetadata('acs/acs5', 2009, lines);
      serveData(
        'acs/acs5',
        2009,
        answer([
          ['000100', { B25077_001M: '30120', B25077_001EA: null, B25035_001M: '3' }],
          [
            '005302',
            {
              B25077_001M: '0',
              B25077_001EA: '1,000,000+',
              B25035_001M: '0',
              B25035_001EA: '1939-',
            },
          ],
        ]),
      );

      const result = await runToolContract(tool, {
        ...scope,
        year: 2009,
        variables: ['B25077_001M', 'B25035_001M'],
      });

      expect(result.isError).toBeFalsy();
      expect(getList(dataCalls('acs/acs5', 2009)[0])).toEqual([
        'NAME',
        'B25077_001M',
        'B25035_001M',
        'B25077_001EA',
        'B25035_001EA',
      ]);
      const output = structured(result);
      expect(Object.keys(output.variable_labels)).toEqual(['B25077_001M', 'B25035_001M']);
      const rowOf = (geoid: string) => output.rows.find((r) => r.geography_geoid === geoid);
      expect(rowOf('53033000100')?.variables).toEqual({
        B25077_001M: { estimate: 30120, suppressed: false },
        B25035_001M: { estimate: 3, suppressed: false },
      });
      for (const code of ['B25077_001M', 'B25035_001M']) {
        const margin = rowOf('53033005302')?.variables[code];
        expect(margin).toMatchObject({ estimate: null, suppressed: true });
        expect(margin?.suppression_reason).toMatch(/^Margin of error not computable: .*open-ended/);
      }
      expect(textOf(result)).not.toMatch(/\*\*B25077_001M:\*\* 0\b/);
      expect(output.notice ?? '').not.toContain('not checked');
    },
  );

  /**
   * The Census writes -666666666 for a ratio of medians when one falls in an open-ended interval,
   * and a share of an open-ended part is that ratio: it has no percent, and ranks after the shares.
   */
  it('leaves a share of an open-ended part without a percent', async () => {
    serveMetadata('acs/acs5', 2024, lines);
    serveData(
      'acs/acs5',
      2024,
      answer([
        [
          '004101',
          {
            B25077_001E: '2000001',
            B25077_001EA: '2,000,000+',
            B25077_001M: '-333333333',
            B19013_001E: '250001',
            B19013_001EA: '250,000+',
            B19013_001M: '-333333333',
          },
        ],
        [
          '004200',
          {
            B25077_001E: '900000',
            B25077_001M: '50000',
            B19013_001E: '150000',
            B19013_001M: '20000',
          },
        ],
      ]),
    );

    const result = await runToolContract(censusCompareGeographies, {
      variables: ['B25077_001E'],
      denominator: 'B19013_001E',
      geography_level: 'tract',
      within: '53',
      within_county: '033',
    });

    const rows = (
      result.structuredContent as {
        rows: Array<{
          geography_geoid: string;
          rank: number;
          share?: { percent: number | null; reason?: string };
        }>;
      }
    ).rows;
    expect(rows.map((r) => [r.geography_geoid, r.rank, r.share?.percent])).toEqual([
      ['53033004200', 1, 600],
      ['53033004101', 2, null],
    ]);
    expect(rows[1]?.share?.reason).toBe(
      'B25077_001E falls in an open-ended interval and B19013_001E falls in an open-ended interval',
    );
    expect(textOf(result)).toContain(`**Share:** N/A (${rows[1]?.share?.reason})`);
  });

  /**
   * #154: acs/acs1 and acs/acs5 2010 write the year columns' sentinels as symbols and an
   * open-ended estimate as its interval, and acs/acs1/profile 2009 writes "(X)" (api.census.gov).
   * The symbol table is the service's; these prove both tools read through it.
   */
  describe('2008–2010 symbol cells (#154)', () => {
    /** acs/acs1 2010 and acs/acs1/profile 2009 as variables.json declares them: typed string. */
    const B25039_001E = {
      label: 'Estimate!!Median year householder moved into unit!!Total',
      predicateType: 'string',
      group: 'B25039',
      attributes: 'B25039_001EA,B25039_001M,B25039_001MA',
    };
    const DP04_0036PE = {
      label: 'Percent!!Estimate!!ROOMS!!Median rooms',
      concept: 'Selected Housing Characteristics:  2009',
      predicateType: 'string',
      group: 'DP04',
      attributes: 'DP04_0036PEA,DP04_0036PM,DP04_0036PMA',
    };
    /** One row per county — name, state and county codes, cells: the get= columns, then state and county. */
    const countyAnswer =
      (
        ...rows: ReadonlyArray<
          readonly [name: string, parents: readonly [string, string], cells: Cells]
        >
      ) =>
      (url: URL): Body => [
        [...getList(url), 'state', 'county'],
        ...rows.map(([name, parents, cells]) => [
          ...getList(url).map((c) => (c === 'NAME' ? name : (cells[c] ?? null))),
          ...parents,
        ]),
      ];

    /** King County tract 025006 publishes B25035_001M as "**" beside an estimate annotated "-". */
    it('census_query_data reads a margin of "**" as not computable, on both surfaces', async () => {
      serveMetadata('acs/acs5', 2010, lines);
      serveData('acs/acs5', 2010, answer([['025006', { B25035_001M: '**', B25035_001EA: '-' }]]));

      const result = await runToolContract(censusQueryData, {
        ...tract,
        year: 2010,
        variables: ['B25035_001M'],
        geography_fips: '025006',
      });

      expect(structured(result).rows[0]?.variables).toEqual({
        B25035_001M: {
          estimate: null,
          suppressed: true,
          suppression_reason: 'Margin of error not computable: too few sample observations',
        },
      });
      expect(textOf(result)).toContain(
        '**B25035_001M:** Suppressed (Margin of error not computable: too few sample observations)',
      );
    });

    /**
     * Boston writes B25035_001E as "1939-" beside "***", the annotation column requested by name
     * keeps the text, and acs/acs5 2011 writes the same cells as 1939 and -333333333.
     */
    it('census_query_data reads "1939-" beside "***" as 1939, open-ended, with no margin', async () => {
      serveMetadata('acs/acs5', 2010, lines);
      serveData(
        'acs/acs5',
        2010,
        answer([['000100', { B25035_001E: '1939-', B25035_001M: '***', B25035_001EA: '1939-' }]]),
      );

      const result = await runToolContract(censusQueryData, {
        ...tract,
        year: 2010,
        variables: ['B25035_001E', 'B25035_001M', 'B25035_001EA'],
        geography_fips: '000100',
      });

      const variables = structured(result).rows[0]?.variables ?? {};
      expect(variables.B25035_001E).toEqual({
        estimate: 1939,
        moe: null,
        suppressed: false,
        open_ended: true,
      });
      expect(variables.B25035_001M).toMatchObject({ estimate: null, suppressed: true });
      expect(variables.B25035_001M?.suppression_reason).toMatch(/open-ended/);
      expect(variables.B25035_001EA).toEqual({ estimate: null, suppressed: false, value: '1939-' });
      const text = textOf(result);
      expect(text).toMatch(/\*\*B25035_001E:\*\* 1939 \(open-ended/);
      expect(text).toContain('**B25035_001EA:** 1939-');
    });

    /** Montgomery County, AL (01/101): "2005+" beside a margin of 1 and an empty annotation. */
    it('census_query_data reads acs/acs1 2010 "2005+" beside a numeric margin as open-ended', async () => {
      serveMetadata('acs/acs1', 2010, { B25039_001E, GEOCOMP: lines.GEOCOMP });
      serveData(
        'acs/acs1',
        2010,
        countyAnswer([
          'Montgomery County, Alabama',
          ['01', '101'],
          { B25039_001E: '2005+', B25039_001M: '1', B25039_001EA: null },
        ]),
      );

      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs1',
        year: 2010,
        variables: ['B25039_001E', 'B25039_001M'],
        geography_level: 'county',
        geography_fips: '101',
        parent_fips: '01',
      });

      const variables = structured(result).rows[0]?.variables ?? {};
      expect(variables.B25039_001E).toEqual({
        estimate: 2005,
        moe: null,
        suppressed: false,
        open_ended: true,
      });
      expect(variables.B25039_001M?.suppression_reason).toMatch(/open-ended/);
      expect(textOf(result)).toContain('**B25039_001E:** 2005 (open-ended');
      expect(textOf(result)).not.toContain('± 1');
    });

    it('census_query_data reads acs/acs1/profile 2009 "(X)" as not applicable', async () => {
      serveMetadata('acs/acs1/profile', 2009, { DP04_0036PE, GEOCOMP: lines.GEOCOMP });
      serveData(
        'acs/acs1/profile',
        2009,
        countyAnswer(['Suffolk County, Massachusetts', ['25', '025'], { DP04_0036PE: '(X)' }]),
      );

      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs1/profile',
        year: 2009,
        variables: ['DP04_0036PE'],
        geography_level: 'county',
        geography_fips: '025',
        parent_fips: '25',
      });

      expect(structured(result).rows[0]?.variables.DP04_0036PE).toEqual({
        estimate: null,
        suppressed: true,
        suppression_reason: 'Not applicable or not available',
      });
      expect(textOf(result)).toContain(
        '**DP04_0036PE:** Suppressed (Not applicable or not available)',
      );
    });

    /**
     * A margin listed alone reads the estimate cell, which names the interval where the annotation
     * is empty: Montgomery County, AL publishes "2005+" beside a margin of 1, and Autauga County
     * a year beside a margin of 3.
     */
    it('census_query_data reads a 2010 margin alone as it reads beside its estimate', async () => {
      serveMetadata('acs/acs1', 2010, { B25039_001E, GEOCOMP: lines.GEOCOMP });
      serveData(
        'acs/acs1',
        2010,
        countyAnswer(
          ['Autauga County, Alabama', ['01', '001'], { B25039_001E: '1985', B25039_001M: '3' }],
          ['Montgomery County, Alabama', ['01', '101'], { B25039_001E: '2005+', B25039_001M: '1' }],
        ),
      );
      const call = (variables: string[]) =>
        runToolContract(censusQueryData, {
          dataset: 'acs/acs1',
          year: 2010,
          variables,
          geography_level: 'county',
          geography_fips: '001,101',
          parent_fips: '01',
        });

      const alone = await call(['B25039_001M']);
      const beside = await call(['B25039_001E', 'B25039_001M']);

      const [aloneGet, besideGet] = dataCalls('acs/acs1', 2010).map(getList);
      expect(aloneGet).toEqual(['NAME', 'B25039_001M', 'B25039_001E']);
      expect(besideGet).toEqual(['NAME', 'B25039_001E', 'B25039_001M', 'B25039_001EA']);
      const output = structured(alone);
      expect(Object.keys(output.variable_labels)).toEqual(['B25039_001M']);
      expect(output.rows.map((row) => Object.keys(row.variables))).toEqual([
        ['B25039_001M'],
        ['B25039_001M'],
      ]);
      expect(output.rows[0]?.variables.B25039_001M).toEqual({ estimate: 3, suppressed: false });
      expect(output.rows[1]?.variables.B25039_001M).toMatchObject({
        estimate: null,
        suppressed: true,
        suppression_reason: expect.stringMatching(/^Margin of error not computable: .*open-ended/),
      });
      expect(output.rows.map((row) => row.variables.B25039_001M)).toEqual(
        structured(beside).rows.map((row) => row.variables.B25039_001M),
      );
      const text = textOf(alone);
      expect(text).toMatch(/\*\*B25039_001M:\*\* Suppressed \(Margin of error not computable/);
      expect(text).not.toContain('B25039_001E');
      expect(output.notice ?? '').not.toContain('not checked');
    });

    /** A margin ranked alone: the one beside "1939-" is no margin, so it ranks after the numbers. */
    it('census_compare_geographies ranks a 2010 margin alone beside an interval as withheld', async () => {
      serveMetadata('acs/acs5', 2010, lines);
      serveData(
        'acs/acs5',
        2010,
        answer(
          [
            ['000100', { B25035_001E: '1939-', B25035_001M: '8' }],
            ['000200', { B25035_001E: '1985', B25035_001M: '3' }],
            ['000300', { B25035_001E: '1952', B25035_001M: '5' }],
            ['000400', { B25035_001E: '1939-', B25035_001M: '***' }],
          ],
          ['25', '025'],
        ),
      );

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B25035_001M'],
        geography_level: 'tract',
        within: '25',
        within_county: '025',
        year: 2010,
      });

      expect(result.isError).toBeFalsy();
      expect(getList(dataCalls('acs/acs5', 2010)[0])).toEqual([
        'NAME',
        'B25035_001M',
        'B25035_001E',
      ]);
      const rows = structured(result).rows;
      expect(
        rows.map((r) => [
          r.geography_geoid,
          r.rank,
          r.variables.B25035_001M?.estimate,
          r.variables.B25035_001M?.suppressed,
        ]),
      ).toEqual([
        ['25025000300', 1, 5, false],
        ['25025000200', 2, 3, false],
        ['25025000100', 3, null, true],
        ['25025000400', 4, null, true],
      ]);
      expect(rows.map((r) => Object.keys(r.variables))).toEqual(rows.map(() => ['B25035_001M']));
      expect(textOf(result)).not.toContain('B25035_001E');
    });

    /** Suffolk County, MA tracts: "1939-" tracts tie as numbers, a "-" tract ranks after them. */
    it('census_compare_geographies ranks "1939-" tracts as tied numbers and "-" last', async () => {
      serveMetadata('acs/acs5', 2010, lines);
      serveData(
        'acs/acs5',
        2010,
        answer(
          [
            ['000100', { B25035_001E: '1939-', B25035_001EA: '1939-' }],
            ['000200', { B25035_001E: '1985', B25035_001EA: null }],
            ['000300', { B25035_001E: '-', B25035_001EA: '-' }],
            ['000400', { B25035_001E: '1939-', B25035_001EA: '1939-' }],
            ['000500', { B25035_001E: '1952', B25035_001EA: null }],
          ],
          ['25', '025'],
        ),
      );

      const result = await runToolContract(censusCompareGeographies, {
        variables: ['B25035_001E'],
        geography_level: 'tract',
        within: '25',
        within_county: '025',
        year: 2010,
        sort_dir: 'asc',
      });

      expect(result.isError).toBeFalsy();
      const rows = structured(result).rows;
      expect(
        rows.map((r) => [
          r.geography_geoid,
          r.rank,
          r.variables.B25035_001E?.estimate,
          r.variables.B25035_001E?.open_ended,
        ]),
      ).toEqual([
        ['25025000100', 1, 1939, true],
        ['25025000400', 1, 1939, true],
        ['25025000500', 3, 1952, undefined],
        ['25025000200', 4, 1985, undefined],
        ['25025000300', 5, null, undefined],
      ]);
      expect(rows[4]?.variables.B25035_001E?.suppression_reason).toMatch(
        /^Estimate not computable/,
      );
      expect(textOf(result).match(/1939 \(open-ended/g)).toHaveLength(2);
      expect(textOf(result)).toContain('**B25035_001E:** 1985');
      expect(structured(result).notice ?? '').not.toContain('not ranked');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// #162 — Cross-parent full GEOIDs via synthesized ucgid list
// ---------------------------------------------------------------------------------------------

describe('cross-parent full GEOIDs in census_query_data (#162)', () => {
  const ucgidAcsVariables = {
    ucgid: {
      label: 'Uniform Census Geography Identifier clause',
      predicateType: 'ucgid',
      predicateOnly: true,
      hasGeoCollectionSupport: true,
    },
    B01003_001E: {
      label: 'Estimate!!Total',
      concept: 'Total Population',
      predicateType: 'int',
      group: 'B01003',
    },
    B01003_001M: {
      label: 'Margin of Error!!Total',
      concept: 'Total Population',
      predicateType: 'int',
      group: 'B01003',
    },
    GEO_ID: { label: 'Geography', predicateType: 'string' },
    NAME: { label: 'Geographic Area Name', predicateType: 'string' },
  };

  const fullGeographies = [
    { name: 'us', geoLevelDisplay: '010' },
    { name: 'state', geoLevelDisplay: '040' },
    {
      name: 'county',
      geoLevelDisplay: '050',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'county subdivision',
      geoLevelDisplay: '060',
      requires: ['state', 'county'],
      wildcard: ['county'],
      optionalWithWCFor: 'county',
    },
    {
      name: 'block',
      geoLevelDisplay: '100',
      requires: ['state', 'county', 'tract'],
      wildcard: ['county', 'tract'],
      optionalWithWCFor: 'tract',
    },
    {
      name: 'tract',
      geoLevelDisplay: '140',
      requires: ['state', 'county'],
      wildcard: ['county'],
      optionalWithWCFor: 'county',
    },
    {
      name: 'block group',
      geoLevelDisplay: '150',
      requires: ['state', 'county', 'tract'],
      wildcard: ['county', 'tract'],
      optionalWithWCFor: 'tract',
    },
    {
      name: 'place',
      geoLevelDisplay: '160',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'congressional district',
      geoLevelDisplay: '500',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'state legislative district (upper chamber)',
      geoLevelDisplay: '610',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'state legislative district (lower chamber)',
      geoLevelDisplay: '620',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'school district (elementary)',
      geoLevelDisplay: '950',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'school district (secondary)',
      geoLevelDisplay: '960',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
    {
      name: 'school district (unified)',
      geoLevelDisplay: '970',
      requires: ['state'],
      wildcard: ['state'],
      optionalWithWCFor: 'state',
    },
  ];

  const serveUcgidVintage = (
    dataset: string,
    year: number,
    variables: Record<string, unknown>,
    fips: unknown[],
    dataHandler: (url: URL) => Body,
  ) => {
    routes.push(
      {
        match: (u) => u.pathname === `${at(dataset, year)}/variables.json`,
        respond: () => ({ variables }),
      },
      {
        match: (u) => u.pathname === `${at(dataset, year)}/geography.json`,
        respond: () => ({ fips }),
      },
    );
    serveData(dataset, year, dataHandler);
  };

  describe('characterization — same-parent and negative-control routes preserved', () => {
    beforeEach(() => {
      serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, (url) => {
        const forParam = url.searchParams.get('for') ?? '';
        const inParam = url.searchParams.get('in') ?? '';
        if (forParam === 'county:049,035' && inParam === 'state:39') {
          return [
            ['NAME', 'B01003_001E', 'state', 'county'],
            ['Franklin County, Ohio', '1321635', '39', '049'],
            ['Cuyahoga County, Ohio', '1249387', '39', '035'],
          ];
        }
        if (forParam === 'county:049,18097' && inParam === 'state:39') {
          return [
            ['NAME', 'B01003_001E', 'state', 'county'],
            ['Franklin County, Ohio', '1321635', '39', '049'],
          ];
        }
        return new Response(null, { status: 204 });
      });
    });

    it('keeps same-state county GEOIDs on for=/in= (no ucgid)', async () => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,39035',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBeFalsy();
      expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['39035', '39049']);
      const [req] = dataCalls('acs/acs5', 2023);
      expect(req?.searchParams.get('for')).toBe('county:049,035');
      expect(req?.searchParams.get('in')).toBe('state:39');
      expect(req?.searchParams.has('ucgid')).toBe(false);
    });

    it('preserves bare county under wildcard state refusal (#112)', async () => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '033',
        parent_fips: '*',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['state'],
      });
      expect(dataCalls('acs/acs5', 2023)).toHaveLength(0);
    });

    it('preserves bare tract under wildcard county refusal (#112)', async () => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'tract',
        geography_fips: '000101',
        parent_fips: '53',
        county_fips: '*',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['county'],
      });
      expect(dataCalls('acs/acs5', 2023)).toHaveLength(0);
    });

    it('preserves concrete parent conflict on counties (39049,18097 + parent_fips "39")', async () => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,18097',
        parent_fips: '39',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBeFalsy();
      expect(structured(result).rows.map((r) => r.geography_geoid)).toEqual(['39049']);
      expect(structured(result).notice).toContain(
        '"18097" is a GEOID in state 18, not parent_fips "39"',
      );
      const [req] = dataCalls('acs/acs5', 2023);
      expect(req?.searchParams.get('for')).toBe('county:049,18097');
      expect(req?.searchParams.has('ucgid')).toBe(false);
    });

    it('preserves concrete parent conflict on cross-state tracts (parent_fips "41")', async () => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'tract',
        geography_fips: '53033000101,53053060200',
        parent_fips: '41',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['county'],
      });
      expect(dataCalls('acs/acs5', 2023)).toHaveLength(0);
    });

    it('preserves unacceptedParents refusal when tract_fips is passed on county', async () => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,18097',
        tract_fips: '007101',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['state'],
        unacceptedParents: ['tract'],
      });
      expect(dataCalls('acs/acs5', 2023)).toHaveLength(0);
    });

    it('preserves mixed bare + GEOID parent_required refusal', async () => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,097',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['state'],
      });
      expect(dataCalls('acs/acs5', 2023)).toHaveLength(0);
    });

    it.each([
      ['congressional district', '4101,5301'],
      ['state legislative district (upper chamber)', '0200B,53001'],
      ['state legislative district (lower chamber)', '50A-1,53001'],
    ])('keeps vintage-variant %s on parent_required', async (level, fips) => {
      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: level,
        geography_fips: fips,
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['state'],
      });
      expect(dataCalls('acs/acs5', 2023)).toHaveLength(0);
    });

    it('keeps nonemp 2002 (no ucgid in variables.json) on parent_required', async () => {
      serveUcgidVintage(
        'nonemp',
        2002,
        {
          NESTAB: { label: 'Number of nonemployer establishments', predicateType: 'int' },
          NAICS2002: { label: '2002 NAICS code', predicateType: 'string' },
          NAICS_TTL: { label: 'Meaning of 2002 NAICS code', predicateType: 'string' },
        },
        [
          {
            name: 'county',
            geoLevelDisplay: '050',
            requires: ['state'],
            wildcard: ['state'],
            optionalWithWCFor: 'state',
          },
        ],
        () => new Response(null, { status: 204 }),
      );

      const result = await runToolContract(censusQueryData, {
        dataset: 'nonemp',
        year: 2002,
        geography_level: 'county',
        geography_fips: '39049,18097',
        variables: ['NESTAB'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['state'],
      });
      expect(dataCalls('nonemp', 2002)).toHaveLength(0);
    });

    it('keeps ecnbasic 2017 place (geoLevelDisplay E60, not 160) on parent_required', async () => {
      serveUcgidVintage(
        'ecnbasic',
        2017,
        {
          ucgid: { label: 'Uniform Census Geography Identifier clause', predicateOnly: true },
          ESTAB: { label: 'Number of establishments', predicateType: 'int' },
        },
        [
          {
            name: 'place',
            geoLevelDisplay: 'E60',
            requires: ['state'],
            wildcard: ['state'],
            optionalWithWCFor: 'state',
          },
        ],
        () => new Response(null, { status: 204 }),
      );

      const result = await runToolContract(censusQueryData, {
        dataset: 'ecnbasic',
        year: 2017,
        geography_level: 'place',
        geography_fips: '5363000,4159000',
        variables: ['ESTAB'],
      });

      expect(result.isError).toBe(true);
      expect(errorOf(result).data).toMatchObject({
        reason: 'parent_required',
        missingParents: ['state'],
      });
      expect(dataCalls('ecnbasic', 2017)).toHaveLength(0);
    });
  });

  describe('synthesized ucgid list — core routing, all 10 levels, seam parity, and combinations', () => {
    it.each([
      ['omitted parent_fips', {}],
      ['wildcard parent_fips "*"', { parent_fips: '*' }],
    ])(
      'answers cross-state counties 39049,18097 with %s in 1 data call and 0 extra metadata calls',
      async (_label, extra) => {
        serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, (url) => {
          expect(url.href).toContain('&ucgid=0500000US39049,0500000US18097&');
          expect(url.searchParams.has('for')).toBe(false);
          expect(url.searchParams.has('in')).toBe(false);
          return [
            ['NAME', 'B01003_001E', 'ucgid'],
            ['Marion County, Indiana', '971822', '0500000US18097'],
            ['Franklin County, Ohio', '1321635', '0500000US39049'],
          ];
        });

        const result = await runToolContract(censusQueryData, {
          dataset: 'acs/acs5',
          year: 2023,
          geography_level: 'county',
          geography_fips: '39049,18097',
          variables: ['B01003_001E'],
          ...extra,
        });

        expect(result.isError).toBeFalsy();
        const out = result.structuredContent as Record<string, unknown> & {
          rows: Array<{
            geography_name: string;
            geography_fips: string;
            geography_geoid: string;
            variables: Record<string, { estimate: number | null }>;
          }>;
          totalCount: number;
          totalRows: number;
        };
        expect(out).not.toHaveProperty('ucgid');
        expect(out.totalCount).toBe(2);
        expect(out.totalRows).toBe(2);
        expect(out.rows).toEqual([
          {
            geography_name: 'Marion County, Indiana',
            geography_fips: '097',
            geography_geoid: '18097',
            variables: { B01003_001E: { estimate: 971822, suppressed: false } },
          },
          {
            geography_name: 'Franklin County, Ohio',
            geography_fips: '049',
            geography_geoid: '39049',
            variables: { B01003_001E: { estimate: 1321635, suppressed: false } },
          },
        ]);
        const text = textOf(result);
        expect(text).toContain('Marion County, Indiana');
        expect(text).toContain('971,822');
        expect(text).toContain('Franklin County, Ohio');
        expect(text).toContain('1,321,635');
        expect(text).not.toContain('**ucgid:**');

        expect(dataCalls('acs/acs5', 2023)).toHaveLength(1);
        const metadataCalls = calls.filter((u) => u.pathname.endsWith('.json'));
        expect(metadataCalls.map((u) => u.pathname).sort()).toEqual([
          '/data/2023/acs/acs5/geography.json',
          '/data/2023/acs/acs5/variables.json',
        ]);
      },
    );

    it.each([
      [
        'county subdivision',
        '5303391056,4105190663',
        {},
        '0600000US5303391056,0600000US4105190663',
        [
          ['Corbett CCD, Multnomah County, Oregon', '4038', '0600000US4105190663'],
          ['Enumclaw Plateau CCD, King County, Washington', '71962', '0600000US5303391056'],
        ],
        [
          { fips: '90663', geoid: '4105190663' },
          { fips: '91056', geoid: '5303391056' },
        ],
      ],
      [
        'tract',
        '53033000101,53053060200',
        {},
        '1400000US53033000101,1400000US53053060200',
        [
          ['Census Tract 1.01; King County; Washington', '3370', '1400000US53033000101'],
          ['Census Tract 602; Pierce County; Washington', '1294', '1400000US53053060200'],
        ],
        [
          { fips: '000101', geoid: '53033000101' },
          { fips: '060200', geoid: '53053060200' },
        ],
      ],
      [
        'tract',
        '53033000101,53053060200',
        { parent_fips: '53', county_fips: '*' },
        '1400000US53033000101,1400000US53053060200',
        [
          ['Census Tract 1.01; King County; Washington', '3370', '1400000US53033000101'],
          ['Census Tract 602; Pierce County; Washington', '1294', '1400000US53053060200'],
        ],
        [
          { fips: '000101', geoid: '53033000101' },
          { fips: '060200', geoid: '53053060200' },
        ],
      ],
      [
        'block group',
        '530330001011,410510001011',
        {},
        '1500000US530330001011,1500000US410510001011',
        [
          [
            'Block Group 1; Census Tract 1.01; Multnomah County; Oregon',
            '1819',
            '1500000US410510001011',
          ],
          [
            'Block Group 1; Census Tract 1.01; King County; Washington',
            '1235',
            '1500000US530330001011',
          ],
        ],
        [
          { fips: '1', geoid: '410510001011' },
          { fips: '1', geoid: '530330001011' },
        ],
      ],
      [
        'block',
        '530330001011000,410510001011000',
        {},
        '1000000US530330001011000,1000000US410510001011000',
        [
          ['Block 1000, Multnomah County, Oregon', '110', '1000000US410510001011000'],
          ['Block 1000, King County, Washington', '74', '1000000US530330001011000'],
        ],
        [
          { fips: '1000', geoid: '410510001011000' },
          { fips: '1000', geoid: '530330001011000' },
        ],
      ],
      [
        'place',
        '5363000,4159000',
        {},
        '1600000US5363000,1600000US4159000',
        [
          ['Portland city, Oregon', '642715', '1600000US4159000'],
          ['Seattle city, Washington', '741440', '1600000US5363000'],
        ],
        [
          { fips: '59000', geoid: '4159000' },
          { fips: '63000', geoid: '5363000' },
        ],
      ],
      [
        'school district (elementary)',
        '0600012,0400004',
        {},
        '9500000US0600012,9500000US0400004',
        [
          ['Clarkdale-Jerome Elementary District, Arizona', '4012', '9500000US0400004'],
          ['Twin Ridges Elementary School District, California', '2217', '9500000US0600012'],
        ],
        [
          { fips: '00004', geoid: '0400004' },
          { fips: '00012', geoid: '0600012' },
        ],
      ],
      [
        'school district (secondary)',
        '0601650,0400082',
        {},
        '9600000US0601650,9600000US0400082',
        [
          ['Colorado River Union High School District, Arizona', '68967', '9600000US0400082'],
          ['Acalanes Union High School District, California', '118942', '9600000US0601650'],
        ],
        [
          { fips: '00082', geoid: '0400082' },
          { fips: '01650', geoid: '0601650' },
        ],
      ],
      [
        'school district (unified)',
        '5300001,4100001',
        {},
        '9700000US5300001,9700000US4100001',
        [
          ['Adel School District 21, Oregon', '120', '9700000US4100001'],
          ['Enumclaw School District, Washington', '28118', '9700000US5300001'],
        ],
        [
          { fips: '00001', geoid: '4100001' },
          { fips: '00001', geoid: '5300001' },
        ],
      ],
    ] as const)(
      'routes cross-parent %s (%s) through synthesized ucgid',
      async (level, fips, extra, expectedUcgid, fixtureRows, expectedIds) => {
        serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, (url) => {
          expect(url.searchParams.get('ucgid')).toBe(expectedUcgid);
          return [['NAME', 'B01003_001E', 'ucgid'], ...fixtureRows.map((row) => [...row])];
        });

        const result = await runToolContract(censusQueryData, {
          dataset: 'acs/acs5',
          year: 2023,
          geography_level: level,
          geography_fips: fips,
          variables: ['B01003_001E'],
          ...extra,
        });

        expect(result.isError).toBeFalsy();
        const rows = (
          result.structuredContent as {
            rows: Array<{ geography_fips: string; geography_geoid: string }>;
          }
        ).rows;
        expect(rows.map((r) => ({ fips: r.geography_fips, geoid: r.geography_geoid }))).toEqual(
          expectedIds,
        );
        expect(result.structuredContent).not.toHaveProperty('ucgid');
      },
    );

    it('routes ecnbasic 2022 economic place (geoLevelDisplay E60) through synthesized ucgid', async () => {
      serveUcgidVintage(
        'ecnbasic',
        2022,
        {
          ucgid: { label: 'Uniform Census Geography Identifier clause', predicateOnly: true },
          ESTAB: { label: 'Number of establishments', predicateType: 'int' },
          NAICS2022: { label: '2022 NAICS code', predicateType: 'string' },
        },
        [
          {
            name: 'economic place',
            geoLevelDisplay: 'E60',
            requires: ['state'],
            wildcard: ['state'],
            optionalWithWCFor: 'state',
          },
        ],
        (url) => {
          expect(url.searchParams.get('ucgid')).toBe('E600000US5300003180,E600000US4100001000');
          return [
            ['NAME', 'ESTAB', 'NAICS2022', 'ucgid'],
            ['Albany city, Oregon', '136', '72', 'E600000US4100001000'],
            ['Auburn city, Washington', '164', '72', 'E600000US5300003180'],
          ];
        },
      );

      const result = await runToolContract(censusQueryData, {
        dataset: 'ecnbasic',
        year: 2022,
        geography_level: 'economic place',
        geography_fips: '5300003180,4100001000',
        predicates: { NAICS2022: '72' },
        variables: ['ESTAB'],
      });

      expect(result.isError).toBeFalsy();
      const rows = (
        result.structuredContent as {
          rows: Array<{ geography_fips: string; geography_geoid: string }>;
        }
      ).rows;
      expect(rows.map((r) => [r.geography_fips, r.geography_geoid])).toEqual([
        ['00001000', '4100001000'],
        ['00003180', '5300003180'],
      ]);
    });

    it('sends canonical 6-digit tract ucgids on dec/pl 2000 and returns 4-digit geography_fips', async () => {
      serveUcgidVintage(
        'dec/pl',
        2000,
        {
          ucgid: { label: 'Uniform Census Geography Identifier clause', predicateOnly: true },
          PL001001: { label: 'Total', predicateType: 'int' },
        },
        fullGeographies,
        (url) => {
          expect(url.searchParams.get('ucgid')).toBe('1400000US53033007100,1400000US41051000100');
          return [
            ['NAME', 'PL001001', 'ucgid'],
            ['Census Tract 1, Multnomah County, Oregon', '5923', '1400000US41051000100'],
            ['Census Tract 71, King County, Washington', '1809', '1400000US53033007100'],
          ];
        },
      );

      for (const fips of [
        '53033007100,41051000100',
        '530330071,41051000100',
        '530330071,53033007100,41051000100',
      ]) {
        const result = await runToolContract(censusQueryData, {
          dataset: 'dec/pl',
          year: 2000,
          geography_level: 'tract',
          geography_fips: fips,
          variables: ['PL001001'],
        });

        expect(result.isError).toBeFalsy();
        const out = result.structuredContent as {
          rows: Array<{ geography_fips: string; geography_geoid: string }>;
          notice?: string;
        };
        expect(out.rows.map((r) => [r.geography_fips, r.geography_geoid])).toEqual([
          ['0001', '41051000100'],
          ['0071', '53033007100'],
        ]);
        expect(out.notice).toBeUndefined();
      }
    });

    it('matches unmatched codes by canonical GEOID so 53033,99033 flags 99033', async () => {
      serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, () => [
        ['NAME', 'B01003_001E', 'ucgid'],
        ['King County, Washington', '2271380', '0500000US53033'],
      ]);

      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '53033,99033',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBeFalsy();
      const notice = structured(result).notice as string;
      expect(notice).toContain('No row came back for 1 of the 2 geography_fips codes: 99033.');
      expect(readNotice(result)).toBe(notice);
    });

    it('includes territory guidance on cross-state partial misses and no_data (39049,60010 and 60010,66010)', async () => {
      serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, (url) => {
        if (url.searchParams.get('ucgid')?.includes('39049')) {
          return [
            ['NAME', 'B01003_001E', 'ucgid'],
            ['Franklin County, Ohio', '1321635', '0500000US39049'],
          ];
        }
        return new Response(null, { status: 204 });
      });

      const partial = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,60010',
        variables: ['B01003_001E'],
      });
      expect(partial.isError).toBeFalsy();
      const notice = structured(partial).notice as string;
      expect(notice).toContain('No row came back for 1 of the 2 geography_fips codes: 60010.');
      expect(notice).toContain('American Samoa (state 60)');
      expect(notice).not.toContain('matches each code literally');
      expect(readNotice(partial)).toBe(notice);

      const empty = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '60010,66010',
        variables: ['B01003_001E'],
      });
      expect(empty.isError).toBe(true);
      const err = errorOf(empty);
      expect(err.data.reason).toBe('no_data');
      expect(err.data).not.toHaveProperty('ucgid');
      const hint = (err.data.recovery as { hint: string }).hint;
      expect(hint).toContain('American Samoa (state 60)');
      expect(hint).toContain('Guam (state 66)');
      expect(hint).not.toContain('collection');
    });

    it('includes Connecticut county-scheme guidance on cross-state partial misses and no_data (39049,09001 and 09001,99999)', async () => {
      serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, (url) => {
        if (url.searchParams.get('ucgid')?.includes('39049')) {
          return [
            ['NAME', 'B01003_001E', 'ucgid'],
            ['Franklin County, Ohio', '1321635', '0500000US39049'],
          ];
        }
        return new Response(null, { status: 204 });
      });

      const partial = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,09001',
        variables: ['B01003_001E'],
      });
      expect(partial.isError).toBeFalsy();
      const notice = structured(partial).notice as string;
      expect(notice).toContain('No row came back for 1 of the 2 geography_fips codes: 09001.');
      expect(notice).toContain("Connecticut's county 001 is among the eight counties");
      expect(readNotice(partial)).toBe(notice);

      const empty = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '09001,99999',
        variables: ['B01003_001E'],
      });
      expect(empty.isError).toBe(true);
      const err = errorOf(empty);
      expect(err.data.reason).toBe('no_data');
      expect(err.data).not.toHaveProperty('ucgid');
      expect((err.data.recovery as { hint: string }).hint).toContain(
        "Connecticut's county 001 is among the eight counties",
      );
    });

    it('handles all-invalid cross-state GEOIDs with standard no_data copy (no ucgid collection text)', async () => {
      serveUcgidVintage(
        'acs/acs5',
        2023,
        ucgidAcsVariables,
        fullGeographies,
        () => new Response(null, { status: 204 }),
      );

      const result = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '99999,98998',
        variables: ['B01003_001E'],
      });

      expect(result.isError).toBe(true);
      const err = errorOf(result);
      expect(err.data.reason).toBe('no_data');
      expect(err.data).not.toHaveProperty('ucgid');
      expect(err.message).toBe('No data returned for county in acs/acs5 (2023).');
      expect((err.data.recovery as { hint: string }).hint).not.toContain('collection');
      expect(dataCalls('acs/acs5', 2023)[0]?.searchParams.get('ucgid')).toBe(
        '0500000US99999,0500000US98998',
      );
    });

    it('supports combinations: group, repeated predicates, paging (including past-end), blanks & duplicates', async () => {
      // 1. group(B01003) + blanks + duplicates
      serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, (url) => {
        expect(url.searchParams.get('get')).toBe('NAME,group(B01003)');
        expect(url.searchParams.get('ucgid')).toBe('0500000US39049,0500000US18097');
        return [
          ['NAME', 'B01003_001E', 'B01003_001M', 'GEO_ID', 'NAME', 'ucgid'],
          [
            'Marion County, Indiana',
            '971822',
            '-555555555',
            '0500000US18097',
            'Marion County, Indiana',
            '0500000US18097',
          ],
          [
            'Franklin County, Ohio',
            '1321635',
            '-555555555',
            '0500000US39049',
            'Franklin County, Ohio',
            '0500000US39049',
          ],
        ];
      });
      routes.push({
        match: (u) => u.pathname === '/data/2023/acs/acs5/groups.json',
        respond: () => ({ groups: [{ name: 'B01003', description: 'TOTAL POPULATION' }] }),
      });
      routes.push({
        match: (u) => u.pathname === '/data/2023/acs/acs5/groups/B01003.json',
        respond: () => ({
          variables: {
            B01003_001E: ucgidAcsVariables.B01003_001E,
            B01003_001M: ucgidAcsVariables.B01003_001M,
            GEO_ID: ucgidAcsVariables.GEO_ID,
            NAME: ucgidAcsVariables.NAME,
          },
        }),
      });

      const grouped = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: ' 39049 , , 18097 , 39049 ',
        group: 'B01003',
      });
      expect(grouped.isError).toBeFalsy();
      expect(structured(grouped).rows.map((r) => r.geography_geoid)).toEqual(['18097', '39049']);
      expect(structured(grouped).rows[0]?.variables.B01003_001E?.moe).toBe(0);
      expect(structured(grouped)).not.toHaveProperty('notice');

      // 2. Paging (first page + past-end offset) without offering parent_fips narrowing
      const page1 = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,18097',
        group: 'B01003',
        limit: 1,
        offset: 0,
      });
      expect(page1.isError).toBeFalsy();
      expect(paged(page1).totalCount).toBe(2);
      expect(paged(page1).truncated).toBe(true);
      expect(paged(page1).nextOffset).toBe(1);
      expect(paged(page1).notice).not.toContain('narrow the scope');

      const pastEnd = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,18097',
        group: 'B01003',
        limit: 1,
        offset: 5,
      });
      expect(pastEnd.isError).toBeFalsy();
      expect(paged(pastEnd).rows).toEqual([]);
      expect(paged(pastEnd).totalCount).toBe(2);
      expect(paged(pastEnd).truncated).toBe(false);
      expect(paged(pastEnd).notice).toContain('past the last');

      // 3. Repeated predicates on pep/charv 2023
      serveUcgidVintage(
        'pep/charv',
        2023,
        {
          ucgid: { label: 'Uniform Census Geography Identifier clause', predicateOnly: true },
          POP: { label: 'Population', predicateType: 'int' },
          YEAR: { label: 'Estimate Year', predicateType: 'string' },
          MONTH: { label: 'Month', predicateType: 'string', attributes: 'MONTH_DESC' },
          MONTH_DESC: { label: 'Month Description', predicateType: 'string' },
        },
        [
          {
            name: 'county',
            geoLevelDisplay: '050',
            requires: ['state'],
            wildcard: ['state'],
            optionalWithWCFor: 'state',
          },
        ],
        (url) => {
          expect(url.searchParams.get('ucgid')).toBe('0500000US39049,0500000US18097');
          expect(url.searchParams.getAll('YEAR')).toEqual(['2022', '2023']);
          expect(url.searchParams.get('MONTH')).toBe('7');
          return [
            ['NAME', 'POP', 'MONTH', 'MONTH_DESC', 'YEAR', 'ucgid'],
            ['Marion County, Indiana', '969466', '7', 'July', '2022', '0500000US18097'],
            ['Marion County, Indiana', '971822', '7', 'July', '2023', '0500000US18097'],
            ['Franklin County, Ohio', '1316756', '7', 'July', '2022', '0500000US39049'],
            ['Franklin County, Ohio', '1321635', '7', 'July', '2023', '0500000US39049'],
          ];
        },
      );

      const multiPred = await runToolContract(censusQueryData, {
        dataset: 'pep/charv',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,18097',
        predicates: { YEAR: ['2022', '2023'], MONTH: '7' },
        variables: ['POP'],
      });
      expect(multiPred.isError).toBeFalsy();
      expect(structured(multiPred).rows).toHaveLength(4);
      expect(
        structured(multiPred).rows.map((r) => [r.geography_geoid, r.record?.YEAR?.code]),
      ).toEqual([
        ['18097', '2022'],
        ['18097', '2023'],
        ['39049', '2022'],
        ['39049', '2023'],
      ]);
    });

    it('preserves remainder-row notices on cross-state ucgid lists', async () => {
      serveUcgidVintage('acs/acs5', 2023, ucgidAcsVariables, fullGeographies, () => [
        ['NAME', 'B01003_001E', 'ucgid'],
        ['County subdivisions not defined, Adams County, Michigan', '0', '0600000US2600100000'],
        ['Corbett CCD, Multnomah County, Oregon', '4038', '0600000US4105190663'],
      ]);

      const remainder = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county subdivision',
        geography_fips: '2600100000,4105190663',
        variables: ['B01003_001E'],
      });
      expect(remainder.isError).toBeFalsy();
      expect(structured(remainder).notice).toContain('placeholder');
      expect(structured(remainder).notice).toContain('"00000"');
    });

    it('preserves Puerto Rico twin notices on cross-state ucgid lists', async () => {
      serveUcgidVintage(
        'acs/acs5',
        2023,
        {
          ...ucgidAcsVariables,
          B05001_001E: {
            label: 'Estimate!!Total:',
            concept: 'Nativity and Citizenship Status in the United States',
            predicateType: 'int',
            group: 'B05001',
          },
          B05001PR_001E: {
            label: 'Estimate!!Total:',
            concept: 'Nativity and Citizenship Status in Puerto Rico',
            predicateType: 'int',
            group: 'B05001PR',
          },
        },
        fullGeographies,
        () => [
          ['NAME', 'B05001_001E', 'ucgid'],
          ['Franklin County, Ohio', '1321635', '0500000US39049'],
          ['San Juan Municipio, Puerto Rico', null, '0500000US72127'],
        ],
      );

      const pr = await runToolContract(censusQueryData, {
        dataset: 'acs/acs5',
        year: 2023,
        geography_level: 'county',
        geography_fips: '39049,72127',
        variables: ['B05001_001E'],
      });
      expect(pr.isError).toBeFalsy();
      expect(structured(pr).notice).toContain('B05001PR');
      expect(readNotice(pr)).toBe(structured(pr).notice);
    });
  });
});
