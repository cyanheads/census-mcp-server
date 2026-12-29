/**
 * @fileoverview Tests for census_list_geographies tool.
 * @module tests/tools/census-list-geographies.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { censusListGeographies } from '@/mcp-server/tools/definitions/census-list-geographies.tool.js';
import { initVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

vi.mock('@/services/census-api/census-api-service.js', () => ({
  getCensusApiService: vi.fn(),
}));

vi.mock('@/config/server-config.js', () => ({
  getDiscoveryConfig: vi.fn(() => ({ variableCacheTtlHours: 24, clampLimits: true })),
}));

const mockFetchGeographyLevels = vi.fn();

beforeEach(async () => {
  vi.clearAllMocks();
  // The vintage check reads the catalog alone, so the real service runs it without a request.
  initVariableCacheService();
  const { getCensusApiService } = await import('@/services/census-api/census-api-service.js');
  vi.mocked(getCensusApiService).mockReturnValue({
    fetchGeographyLevels: mockFetchGeographyLevels,
  } as never);
});

describe('censusListGeographies', () => {
  it('lists the distinct components levels and their releases without a year', async () => {
    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const result = await censusListGeographies.handler({ dataset: 'components' }, ctx);
    expect(getEnrichment(ctx)).toMatchObject({ year: 2026, totalLevels: 5 });
    expect(result.geography_levels).toMatchObject([
      { geography_level: 'state', available_years: [2025, 2026] },
      { geography_level: 'county', available_years: [2025], required_parent_levels: ['state'] },
      {
        geography_level: 'metropolitan statistical area/micropolitan statistical area',
        available_years: [2025],
      },
      { geography_level: 'us', available_years: [2026] },
      { geography_level: 'region', available_years: [2026] },
    ]);
    const text = (censusListGeographies.format!(result)[0] as { text: string }).text;
    expect(text).toContain('### county\n**Releases:** 2025 (latest is the default)');
    expect(text).toContain('### state\n**Releases:** 2025, 2026');
    expect(mockFetchGeographyLevels).not.toHaveBeenCalled();
  });

  it('returns geography levels for a valid dataset', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'us', geoLevelDisplay: '010', requires: [] },
      { name: 'state', geoLevelDisplay: '040', requires: [] },
      { name: 'county', geoLevelDisplay: '050', requires: ['state'] },
      { name: 'tract', geoLevelDisplay: '140', requires: ['state', 'county'] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5' });
    const result = await censusListGeographies.handler(input, ctx);

    expect(result.geography_levels).toHaveLength(4);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.dataset).toBe('acs/acs5');
    expect(enrichment.year).toBe(2024);

    const county = result.geography_levels.find((g) => g.geography_level === 'county');
    expect(county?.requires_parent).toBe(true);
    expect(county?.required_parent_levels).toContain('state');

    const state = result.geography_levels.find((g) => g.geography_level === 'state');
    expect(state?.requires_parent).toBe(false);
  });

  it('throws dataset_not_found for unknown dataset', async () => {
    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'invalid/dataset' });
    await expect(censusListGeographies.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dataset_not_found' },
    });
  });

  /** The only tool of the six that took its dataset untrimmed (#32). */
  it.each(['acs5', 'ACS5', 'ACS/ACS5', ' acs5 ', ' acs/acs5 '])(
    'resolves %j to acs/acs5 and echoes the canonical code (#32)',
    async (dataset) => {
      mockFetchGeographyLevels.mockResolvedValue([
        { name: 'state', geoLevelDisplay: '040', requires: [] },
      ]);

      const ctx = createMockContext({ errors: censusListGeographies.errors });
      await censusListGeographies.handler(censusListGeographies.input.parse({ dataset }), ctx);

      expect(mockFetchGeographyLevels).toHaveBeenCalledWith('acs/acs5', 2024, expect.anything());
      expect(getEnrichment(ctx)).toMatchObject({ dataset: 'acs/acs5', year: 2024 });
    },
  );

  it('takes its default year from the resolved code (#32)', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'state', geoLevelDisplay: '040', requires: [] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    await censusListGeographies.handler(censusListGeographies.input.parse({ dataset: 'PL' }), ctx);

    expect(mockFetchGeographyLevels).toHaveBeenCalledWith('dec/pl', 2020, expect.anything());
  });

  it('rejects a blank dataset as a missing code, before any request (#32)', async () => {
    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: '  ' });

    await expect(censusListGeographies.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringMatching(/no dataset code/i),
      data: { reason: 'dataset_not_found' },
    });
    expect(mockFetchGeographyLevels).not.toHaveBeenCalled();
  });

  it('names both profile datasets for a bare "profile" (#32)', async () => {
    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'profile' });

    // #62: the codes to pass are the next step, so the hint names them and the message does not.
    await expect(censusListGeographies.handler(input, ctx)).rejects.toMatchObject({
      message:
        'Unknown dataset: "profile" is the last segment of a dataset code, not a dataset code of its own.',
      data: { recovery: { hint: 'Pass the full code — acs/acs5/profile or acs/acs1/profile.' } },
    });
  });

  it('refuses a year outside the dataset catalog before requesting geography.json (#129)', async () => {
    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5', year: 1900 });
    await expect(censusListGeographies.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'year_not_available' },
    });
    expect(mockFetchGeographyLevels).not.toHaveBeenCalled();
  });

  it('names the years the dataset serves, in the hint alone, for a year outside them', async () => {
    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'dec/pl', year: 2015 });
    await expect(censusListGeographies.handler(input, ctx)).rejects.toMatchObject({
      message: 'dec/pl cannot be queried for 2015.',
      data: {
        reason: 'year_not_available',
        availableYears: [2000, 2010, 2020],
        recovery: { hint: 'Retry with a year this dataset serves: 2000, 2010, 2020.' },
      },
    });
    expect(mockFetchGeographyLevels).not.toHaveBeenCalled();
  });

  /**
   * #129: these vintages publish a geography.json, so the tool listed levels for them that every
   * data tool refuses — cbp before 2012 and nonemp 2008-2011 reject the NAME column every query
   * sends, and acs/acs1/spp 2010 answers HTTP 500. acs/acs1 2020 has no vintage at all. Each is
   * refused the way the data tools refuse it, before the request.
   */
  it.each([
    ['cbp', 2011, 'Retry with a year this dataset serves: 2012-2023.'],
    ['nonemp', 2010, 'Retry with a year this dataset serves: 1997-2007, 2012-2024.'],
    ['acs/acs1/spp', 2010, 'Retry with a year this dataset serves: 2009, 2011-2019, 2021-2025.'],
    ['acs/acs1', 2020, 'Retry with a year this dataset serves: 2005-2019, 2021-2025.'],
  ])(
    'refuses %s %i as the data tools do, before any request (#129)',
    async (dataset, year, hint) => {
      mockFetchGeographyLevels.mockResolvedValue([
        { name: 'state', geoLevelDisplay: '040', requires: [] },
      ]);

      const ctx = createMockContext({ errors: censusListGeographies.errors });
      const error = await Promise.resolve(
        censusListGeographies.handler(censusListGeographies.input.parse({ dataset, year }), ctx),
      ).catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `${dataset} cannot be queried for ${year}.`,
        data: {
          reason: 'year_not_available',
          dataset,
          year,
          availableYears: expect.not.arrayContaining([year]),
          recovery: { hint },
        },
      });
      expect(mockFetchGeographyLevels).not.toHaveBeenCalled();
    },
  );

  it('names no year list when a year the dataset serves has no geography list', async () => {
    mockFetchGeographyLevels.mockResolvedValue([]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5', year: 2024 });
    const error = await Promise.resolve(censusListGeographies.handler(input, ctx)).catch(
      (e: unknown) => e,
    );

    expect(error).toMatchObject({
      message: 'No geography data found for acs/acs5 (2024).',
      data: { reason: 'year_not_available' },
    });
    expect((error as { data: Record<string, unknown> }).data).not.toHaveProperty('availableYears');
  });

  it('counts a level listed under several parent hierarchies once', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'state', geoLevelDisplay: '040', requires: [] },
      { name: 'county', geoLevelDisplay: '050', requires: ['state'] },
      { name: 'county', geoLevelDisplay: '050', requires: ['combined statistical area'] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5' });
    const result = await censusListGeographies.handler(input, ctx);

    expect(result.geography_levels).toHaveLength(3);
    expect(getEnrichment(ctx).totalLevels).toBe(2);
    const text = (censusListGeographies.format!(result)[0] as { text: string }).text;
    expect(text).toContain(
      '**2 levels available** — 3 entries, since a level published under more than one parent hierarchy is listed once for each',
    );
  });

  it('assigns example FIPS values for known level names', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'state', geoLevelDisplay: '040', requires: [] },
      { name: 'county', geoLevelDisplay: '050', requires: ['state'] },
      { name: 'zip code tabulation area', geoLevelDisplay: '860', requires: [] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5' });
    const result = await censusListGeographies.handler(input, ctx);

    const state = result.geography_levels.find((g) => g.geography_level === 'state');
    expect(state?.example).toContain('06');

    const zcta = result.geography_levels.find(
      (g) => g.geography_level === 'zip code tabulation area',
    );
    expect(zcta?.example).toContain('90001');
  });

  it('assigns example FIPS for "us" and "block group" levels', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'us', geoLevelDisplay: '010', requires: [] },
      { name: 'block group', geoLevelDisplay: '150', requires: ['state', 'county', 'tract'] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5' });
    const result = await censusListGeographies.handler(input, ctx);

    const us = result.geography_levels.find((g) => g.geography_level === 'us');
    expect(us?.example).toBe('1');

    const bg = result.geography_levels.find((g) => g.geography_level === 'block group');
    expect(bg?.example).toBe('1');
  });

  it('assigns wildcard example for unrecognized geography names', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'congressional district', geoLevelDisplay: '500', requires: ['state'] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5' });
    const result = await censusListGeographies.handler(input, ctx);

    const cd = result.geography_levels.find((g) => g.geography_level === 'congressional district');
    expect(cd?.example).toBe('* (all)');
  });

  it('uses default year when year not provided', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'state', geoLevelDisplay: '040', requires: [] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5' });
    await censusListGeographies.handler(input, ctx);

    const { getEnrichment } = await import('@cyanheads/mcp-ts-core/testing');
    expect(getEnrichment(ctx).year).toBe(2024);
  });

  it('passes custom year to api service', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'state', geoLevelDisplay: '040', requires: [] },
    ]);

    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5', year: 2019 });
    await censusListGeographies.handler(input, ctx);

    expect(mockFetchGeographyLevels).toHaveBeenCalledWith('acs/acs5', 2019, expect.anything());
  });

  it('enrich reports correct totalLevels count', async () => {
    mockFetchGeographyLevels.mockResolvedValue([
      { name: 'state', geoLevelDisplay: '040', requires: [] },
      { name: 'county', geoLevelDisplay: '050', requires: ['state'] },
      { name: 'tract', geoLevelDisplay: '140', requires: ['state', 'county'] },
    ]);

    const { getEnrichment } = await import('@cyanheads/mcp-ts-core/testing');
    const ctx = createMockContext({ errors: censusListGeographies.errors });
    const input = censusListGeographies.input.parse({ dataset: 'acs/acs5' });
    await censusListGeographies.handler(input, ctx);
    expect(getEnrichment(ctx).totalLevels).toBe(3);
  });

  it('formats output listing geography levels', () => {
    const output = {
      geography_levels: [
        {
          geography_level: 'state',
          requires_parent: false,
          required_parent_levels: [],
          example: '06 (California)',
        },
        {
          geography_level: 'county',
          requires_parent: true,
          required_parent_levels: ['state'],
          example: '037 (Los Angeles County)',
        },
      ],
    };
    const blocks = censusListGeographies.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).toContain('state');
    expect(text).toContain('county');
    expect(text).toContain('06 (California)');
    expect(text).toContain('037 (Los Angeles County)');
  });

  it('format output does not contain API key or secrets', () => {
    const output = {
      geography_levels: [
        {
          geography_level: 'state',
          requires_parent: false,
          required_parent_levels: [],
          example: '06 (California)',
        },
      ],
    };
    const blocks = censusListGeographies.format!(output);
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).not.toMatch(/CENSUS_API_KEY/);
    expect(text).not.toMatch(/api.key/i);
  });
});
