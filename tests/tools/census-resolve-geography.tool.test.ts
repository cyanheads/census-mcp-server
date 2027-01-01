/**
 * @fileoverview Tests for census_resolve_geography tool.
 * @module tests/tools/census-resolve-geography.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { censusResolveGeography } from '@/mcp-server/tools/definitions/census-resolve-geography.tool.js';
import { latestYearOf } from '@/services/variable-cache/variable-cache-service.js';
import { readNotice } from '../helpers/markdown-readback.js';

vi.mock('@/services/geography/geography-service.js', () => ({
  getGeographyService: vi.fn(),
}));

const mockResolveGeography = vi.fn();

beforeEach(async () => {
  vi.clearAllMocks();
  const { getGeographyService } = await import('@/services/geography/geography-service.js');
  vi.mocked(getGeographyService).mockReturnValue({
    resolveGeography: mockResolveGeography,
  } as never);
});

describe('censusResolveGeography', () => {
  it('resolves a county name to FIPS codes', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'King County, Washington',
      geographyType: 'county',
      stateFips: '53',
      countyFips: '033',
      fipsSummary: '033',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: 'King County, WA' });
    const result = await censusResolveGeography.handler(input, ctx);

    expect(result.name).toBe('King County, Washington');
    expect(result.geography_type).toBe('county');
    expect(result.state_fips).toBe('53');
    expect(result.county_fips).toBe('033');
    expect(result.fips_summary).toBe('033');
    expect(result).not.toHaveProperty('tract_fips');
    expect(result).not.toHaveProperty('place_fips');
  });

  it('resolves a state name to FIPS', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Washington',
      geographyType: 'state',
      stateFips: '53',
      fipsSummary: '53',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: 'Washington' });
    const result = await censusResolveGeography.handler(input, ctx);

    expect(result.state_fips).toBe('53');
    expect(result.geography_type).toBe('state');
    expect(result).not.toHaveProperty('county_fips');
  });

  it('includes tract_fips when resolved from an address', async () => {
    mockResolveGeography.mockResolvedValue({
      name: '1600 Pennsylvania Ave NW, Washington, DC 20500',
      geographyType: 'tract',
      stateFips: '11',
      countyFips: '001',
      tractFips: '010100',
      fipsSummary: '010100',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({
      name: '1600 Pennsylvania Ave NW, Washington, DC 20500',
    });
    const result = await censusResolveGeography.handler(input, ctx);

    expect(result.tract_fips).toBe('010100');
    expect(result.county_fips).toBe('001');
  });

  it('throws no_match when geography is not found', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockResolveGeography.mockRejectedValue(
      notFound('No geography matched "Nonexistent Place XYZ"', { reason: 'no_match' }),
    );

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: 'Nonexistent Place XYZ' });
    await expect(censusResolveGeography.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
  });

  it('passes geography_type hint to service when provided', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'California',
      geographyType: 'state',
      stateFips: '06',
      fipsSummary: '06',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({
      name: 'California',
      geography_type: 'state',
    });
    await censusResolveGeography.handler(input, ctx);

    expect(mockResolveGeography).toHaveBeenCalledWith(
      { name: 'California', geographyType: 'state' },
      expect.anything(),
    );
  });

  it('passes county_fips through to the service', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Census Tract 104.01',
      geographyType: 'tract',
      stateFips: '05',
      countyFips: '143',
      tractFips: '010401',
      fipsSummary: '010401',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({
      name: 'Census Tract 104.01, AR',
      geography_type: 'tract',
      county_fips: '143',
    });
    const result = await censusResolveGeography.handler(input, ctx);

    expect(mockResolveGeography).toHaveBeenCalledWith(
      { name: 'Census Tract 104.01, AR', geographyType: 'tract', countyFips: '143' },
      expect.anything(),
    );
    expect(result.county_fips).toBe('143');
    expect(result.tract_fips).toBe('010401');
  });

  it('omits countyFips from the service call when it was not supplied', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Washington',
      geographyType: 'state',
      stateFips: '53',
      fipsSummary: '53',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: 'Washington' });
    await censusResolveGeography.handler(input, ctx);

    expect(mockResolveGeography).toHaveBeenCalledWith({ name: 'Washington' }, expect.anything());
  });

  it('rejects a non-numeric or over-long county_fips at the schema boundary', () => {
    for (const county_fips of ['033a', '0333', '', 'abc']) {
      expect(() =>
        censusResolveGeography.input.parse({ name: 'Census Tract 104.01, AR', county_fips }),
      ).toThrow();
    }
    expect(() =>
      censusResolveGeography.input.parse({ name: 'Census Tract 104.01, AR', county_fips: '33' }),
    ).not.toThrow();
  });

  it('resolves a metropolitan statistical area with no state_fips', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Seattle-Tacoma-Bellevue, WA Metro Area',
      geographyType: 'metropolitan statistical area/micropolitan statistical area',
      fipsSummary: '42660',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({
      name: 'Seattle-Tacoma-Bellevue, WA',
      geography_type: 'metropolitan statistical area/micropolitan statistical area',
    });
    const result = await censusResolveGeography.handler(input, ctx);

    expect(result.geography_type).toBe(
      'metropolitan statistical area/micropolitan statistical area',
    );
    expect(result.fips_summary).toBe('42660');
    expect(result).not.toHaveProperty('state_fips');
  });

  it('accepts every geography level the service resolves', () => {
    for (const geography_type of [
      'state',
      'county',
      'county subdivision',
      'place',
      'tract',
      'metropolitan statistical area/micropolitan statistical area',
      'combined statistical area',
      'consolidated city',
      'zip code tabulation area',
      'economic place',
    ]) {
      expect(() =>
        censusResolveGeography.input.parse({ name: 'Somewhere', geography_type }),
      ).not.toThrow();
    }
  });

  it('throws county_scope_unsupported when the service rejects the county scope', async () => {
    const { McpError, JsonRpcErrorCode: codes } = await import('@cyanheads/mcp-ts-core/errors');
    mockResolveGeography.mockRejectedValue(
      new McpError(codes.ValidationError, 'county_fips does not apply to the place level', {
        reason: 'county_scope_unsupported',
      }),
    );

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({
      name: 'Seattle, WA',
      geography_type: 'place',
      county_fips: '033',
    });
    await expect(censusResolveGeography.handler(input, ctx)).rejects.toMatchObject({
      code: codes.ValidationError,
      data: { reason: 'county_scope_unsupported' },
    });
  });

  it('names the workforce exception for a CBSA without guessing the state', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Kansas City, MO-KS',
      geographyType: 'metropolitan statistical area/micropolitan statistical area',
      fipsSummary: '28140',
    });
    const result = await runToolContract(censusResolveGeography, {
      name: 'Kansas City, KS',
      geography_type: 'msa',
    });
    expect(result.structuredContent).toMatchObject({ fips_summary: '28140' });
    expect(result.structuredContent).not.toHaveProperty('state_fips');
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('timeseries/qwi/sa');
    expect(text).toContain('one state the area sits in as `parent_fips`');
  });

  it('format names the level to query at and reports no parent for a statistical area', () => {
    const blocks = censusResolveGeography.format!({
      name: 'Seattle-Tacoma, WA CSA',
      geography_type: 'combined statistical area',
      fips_summary: '500',
    });
    const text = (blocks[0] as { type: string; text: string }).text;

    expect(text).toContain('geography_level');
    expect(text).toContain('combined statistical area');
    expect(text).toContain('without `parent_fips`');
    expect(text).not.toContain('timeseries/qwi/sa');
    expect(text).not.toContain('State FIPS');
  });

  it('resolves a ZIP to its ZCTA with no state_fips in structuredContent', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'ZCTA5 98109',
      geographyType: 'zip code tabulation area',
      fipsSummary: '98109',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: '98109' });
    const result = await censusResolveGeography.handler(input, ctx);

    expect(result).toEqual({
      name: 'ZCTA5 98109',
      geography_type: 'zip code tabulation area',
      fips_summary: '98109',
    });
  });

  it('format says which vintages take a ZCTA without a parent, and never claims all do', () => {
    const blocks = censusResolveGeography.format!({
      name: 'ZCTA5 98109',
      geography_type: 'zip code tabulation area',
      fips_summary: '98109',
    });
    const text = (blocks[0] as { type: string; text: string }).text;

    expect(text).toContain('ZCTA5 98109');
    expect(text).toContain('**Type:** zip code tabulation area');
    expect(text).toContain('`98109`');
    expect(text).not.toContain('this level is queried without `parent_fips`');
    expect(text).toContain('acs/acs5');
    expect(text).toContain('2020');
    expect(text).toContain('acs/acs5/subject');
    expect(text).toContain('2019');
    // Earlier vintages need a state this result cannot supply.
    expect(text).toContain('2011');
    expect(text).toContain('state');
    // cbp's zip code level is a different unit.
    expect(text).toContain('not cbp');
  });

  it('describes name and geography_type with the forms the resolver accepts', () => {
    const shape = censusResolveGeography.input.shape;
    const name = shape.name.description ?? '';
    const level = shape.geography_type.description ?? '';

    expect(name).toContain('full name');
    expect(name).toContain('98109');
    expect(name).toContain('leading city');
    expect(name).not.toContain('the full hyphenated one the Census publishes');
    expect(level).toContain('zip code tabulation area');
  });

  /** #144: the spellings a caller can send the way a document writes them. */
  it('describes the spellings name reads as their plain forms', () => {
    const name = censusResolveGeography.input.shape.name.description ?? '';

    for (const form of [
      'a space for a hyphen ("Winston Salem, NC")',
      '"Ft.", "Mt.", "Pt.", "N.", "S.", "E.", or "W." for Fort, Mount, Point or Port, North, South, East, or West',
      'joined or separated prefixes ("La Salle, IL", "LeSueur, MN")',
      'region code in the notice or ambiguity hint',
      '("Mt. Bullion, CA") still resolves as written',
      'Curly apostrophes, every dash, and runs of spaces',
      '% and _ as spaces rather than wildcards',
      '"D.C." as DC',
      'a country after the state ("Seattle, WA, USA")',
      'a ZIP code after it ("Seattle, WA 98109")',
    ]) {
      expect(name).toContain(form);
    }
  });

  /** #151: an ʻokina or apostrophe a caller types for the other, or leaves out. */
  it('describes the ʻokina and apostrophe name reads typed either way or left out', () => {
    const name = censusResolveGeography.input.shape.name.description ?? '';

    expect(name).toContain(
      'an ʻokina or apostrophe typed for the other or left out ("Hawaii County, HI", "Kapaʻa, HI", "Prince Georges County, MD", "Hilo, Hawaiʻi")',
    );
    expect(name).not.toContain('an apostrophe for an ʻokina');
  });

  /**
   * #144: the service reads the name the way TIGERweb writes names, so it is the one that can tell
   * a name with no letter or digit left — the blank-name tests run over the real service, in
   * tests/services/geography/geography-service.test.ts.
   */
  it('declares name_required as the service’s, for a name with no letter or digit', () => {
    const contract = censusResolveGeography.errors?.find((e) => e.reason === 'name_required');

    expect(contract).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    expect(contract?.when).toContain('no letter or digit');
    expect(contract?.when).toContain('the % and _ read as spaces');
    expect(contract?.when).toContain('before any request');
  });

  /** #149: the hints over the real service are in tests/services/geography/geography-service.test.ts. */
  it('names the levels it resolves no name at, wherever it says what it resolves', () => {
    const levels = [
      'congressional, state legislative, or school district',
      'urban area',
      'American Indian, Alaska Native, or Hawaiian home land area',
    ];
    for (const level of levels) expect(censusResolveGeography.description).toContain(level);
    expect(censusResolveGeography.description).toContain('geography_fips "*"');
    expect(censusResolveGeography.description).toContain('("WA-07"), the direct call');

    const geographyType = censusResolveGeography.input.shape.geography_type.description ?? '';
    expect(geographyType).toContain(
      'The congressional, state legislative, and school district levels, urban area, and american indian area/alaska native area/hawaiian home land are not among them',
    );

    const noMatch = censusResolveGeography.errors?.find((e) => e.reason === 'no_match');
    expect(noMatch?.when).toContain(
      'No name lookup covers congressional, state legislative, or school districts, urban areas, or American Indian, Alaska Native, and Hawaiian home land areas',
    );
    expect(noMatch?.recovery).toContain(
      'census_query_data at its geography_level with geography_fips "*" lists the names and codes, paged with limit and offset',
    );
  });

  /** #152: how the real service reads each form is in tests/services/geography/geography-service.test.ts. */
  it('names every form a state reads in after the place name', () => {
    const name = censusResolveGeography.input.shape.name.description ?? '';

    expect(name).toContain(
      'Include the state after a comma — its postal code, AP abbreviation ("Wash.", "W.Va."), or full name',
    );
    expect(name).toContain(
      'an AP abbreviation also reads without the comma when it keeps its period ("Seattle Wash.")',
    );
  });

  it('includes place_fips when service resolves a place', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Seattle, Washington',
      geographyType: 'place',
      stateFips: '53',
      placeFips: '63000',
      fipsSummary: '63000',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: 'Seattle, WA' });
    const result = await censusResolveGeography.handler(input, ctx);

    expect(result.place_fips).toBe('63000');
    expect(result.geography_type).toBe('place');
    expect(result).not.toHaveProperty('county_fips');
  });

  it('returns an economic place as its 8-digit code, and says how the code is built', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Auburn city',
      geographyType: 'economic place',
      stateFips: '53',
      placeFips: '03180',
      fipsSummary: '00003180',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const result = await censusResolveGeography.handler(
      censusResolveGeography.input.parse({ name: 'Auburn, WA', geography_type: 'economic place' }),
      ctx,
    );

    expect(result).toEqual({
      name: 'Auburn city',
      geography_type: 'economic place',
      state_fips: '53',
      place_fips: '03180',
      fips_summary: '00003180',
    });
    const text = (censusResolveGeography.format!(result)[0] as { text: string }).text;
    expect(text).toContain('`00003180`');
    expect(text).toContain('`000`');
    expect(text).toContain('more than one county');
    expect(text).toContain('ecnbasic');
    // The earlier vintages publish place, which place_fips reaches.
    expect(text).toContain('2017');
    expect(text).toContain('`place`');
    // abscs and absnesd publish the level too, abscs 2017 by the place code alone (#211).
    expect(text).toContain('abscs 2022 and 2024, and absnesd from 2022');
    expect(text).toContain('abscs 2017 takes `place_fips` at this level');
  });

  it('names the county prefix of a single-county economic place', () => {
    const text = (
      censusResolveGeography.format!({
        name: 'Seattle city',
        geography_type: 'economic place',
        state_fips: '53',
        place_fips: '63000',
        fips_summary: '03363000',
      })[0] as { text: string }
    ).text;

    expect(text).toContain('county `033`');
    expect(text).not.toContain('more than one county');
  });

  it('distinguishes the ACS and QWI parents for the Seattle metro code', () => {
    const summary = censusResolveGeography.output.shape.fips_summary.description;
    expect(summary).toContain('acs/acs5 2024');
    expect(summary).toContain('parent_fips "53" on timeseries/qwi/sa');
  });

  it('describes the place fallback for names ending in Tract', () => {
    expect(censusResolveGeography.input.shape.geography_type.description).toContain('Tract CDP');
  });

  it('describes economic place as never auto-detected, with its 8-digit code', () => {
    const level = censusResolveGeography.input.shape.geography_type.description ?? '';
    expect(level).toContain('"economic place"');
    expect(level).toContain('8-digit');
    expect(level).toContain('000');
  });

  /** #132 */
  it('describes an explicit level as searched first for a name that starts with a number', () => {
    const level = censusResolveGeography.input.shape.geography_type.description ?? '';
    expect(level).toContain(
      'an explicit level is searched first for a name that starts with a number, which auto-detection reads as a street address: "15025 UT, MN" at "county subdivision"',
    );
    expect(level).toContain(
      'Tract and zip code tabulation area names are generated from their codes ("Census Tract 71.01"), so at those levels such a name goes straight to the geocoder.',
    );
    const notice = censusResolveGeography.enrichment?.notice.description ?? '';
    expect(notice).toContain('could not reach TIGERweb');
  });

  it('hands over an address block group and place, ready for a block-group query', async () => {
    mockResolveGeography.mockResolvedValue({
      name: '400 BROAD ST, SEATTLE, WA, 98109',
      geographyType: 'tract',
      stateFips: '53',
      countyFips: '033',
      tractFips: '007101',
      blockGroupFips: '2',
      placeFips: '63000',
      fipsSummary: '007101',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const result = await censusResolveGeography.handler(
      censusResolveGeography.input.parse({ name: '400 Broad St, Seattle, WA 98109' }),
      ctx,
    );

    expect(result).toEqual({
      name: '400 BROAD ST, SEATTLE, WA, 98109',
      geography_type: 'tract',
      state_fips: '53',
      county_fips: '033',
      tract_fips: '007101',
      block_group_fips: '2',
      place_fips: '63000',
      fips_summary: '007101',
    });
    const text = (censusResolveGeography.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Block group FIPS:** `2`');
    expect(text).toContain('"block group"');
    expect(text).toContain('tract_fips');
    expect(text).toContain('**Place FIPS:** `63000`');
    expect(text).toContain('**Type:** tract');
  });

  it('describes block_group_fips and an address place_fips in the output schema', () => {
    const shape = censusResolveGeography.output.shape;
    expect(shape.block_group_fips.description).toContain('tract_fips');
    expect(shape.place_fips.description).toContain('street address');
  });

  /** What the service resolves "400 Broad St, Seattle, WA 98109" to, with every address field. */
  const broadStResolved = {
    name: '400 BROAD ST, SEATTLE, WA, 98109',
    geographyType: 'tract',
    stateFips: '53',
    countyFips: '033',
    tractFips: '007101',
    fipsSummary: '007101',
    congressionalDistrictFips: '07',
    congress: 119,
    stateLegislativeDistrictUpperFips: '036',
    stateLegislativeDistrictLowerFips: '036',
    legislativeDistrictYear: 2024,
    schoolDistrictUnifiedFips: '07710',
    // No address has all three; each is rendered on its own.
    schoolDistrictElementaryFips: '06300',
    schoolDistrictSecondaryFips: '06330',
    zctaFips: '98109',
    cbsaFips: '42660',
    latitude: 47.619822816651,
    longitude: -122.348868336565,
  };

  it("hands over an address's districts, ZCTA, metro area, and coordinates, on both surfaces", async () => {
    mockResolveGeography.mockResolvedValue(broadStResolved);

    const result = await runToolContract(censusResolveGeography, {
      name: '400 Broad St, Seattle, WA 98109',
    });

    expect(result.structuredContent).toMatchObject({
      congressional_district_fips: '07',
      congress: 119,
      state_legislative_district_upper_fips: '036',
      state_legislative_district_lower_fips: '036',
      legislative_district_year: 2024,
      school_district_unified_fips: '07710',
      school_district_elementary_fips: '06300',
      school_district_secondary_fips: '06330',
      zcta_fips: '98109',
      cbsa_fips: '42660',
      latitude: 47.619822816651,
      longitude: -122.348868336565,
    });
    const text = result.content.map((c) => (c as { text?: string }).text ?? '').join('\n');
    for (const line of [
      '**Congressional district FIPS:** `07` (119th Congress) — use as `geography_fips` at `geography_level` "congressional district" with `state_fips` as `parent_fips`',
      '**State legislative district (upper chamber) FIPS:** `036` — use as `geography_fips` at `geography_level` "state legislative district (upper chamber)" with `state_fips` as `parent_fips`',
      '**State legislative district (lower chamber) FIPS:** `036` — use as `geography_fips` at `geography_level` "state legislative district (lower chamber)" with `state_fips` as `parent_fips`',
      '**Legislative district year:** `2024` — the plan year of the state legislative district codes above',
      '**School district (unified) FIPS:** `07710` — use as `geography_fips` at `geography_level` "school district (unified)" with `state_fips` as `parent_fips`',
      '**School district (elementary) FIPS:** `06300` — use as `geography_fips` at `geography_level` "school district (elementary)" with `state_fips` as `parent_fips`',
      '**School district (secondary) FIPS:** `06330` — use as `geography_fips` at `geography_level` "school district (secondary)" with `state_fips` as `parent_fips`',
      '**ZCTA FIPS:** `98109` — use as `geography_fips` at `geography_level` "zip code tabulation area", with no `parent_fips` on acs/acs5 from 2020',
      '**Metro/micro area FIPS:** `42660` — use as `geography_fips` at `geography_level` "metropolitan statistical area/micropolitan statistical area", with no `parent_fips` except on timeseries/qwi/sa, which takes one state the area sits in as `parent_fips`',
      '**Coordinates:** latitude `47.619822816651`, longitude `-122.348868336565`',
    ]) {
      expect(text).toContain(line);
    }
  });

  /** #125: a plan year can come with one chamber's code alone — Nebraska has a single chamber. */
  it('ties the plan year to whichever chamber codes the result carries, on both surfaces', async () => {
    mockResolveGeography.mockResolvedValue({
      name: '1445 K ST, LINCOLN, NE, 68508',
      geographyType: 'tract',
      stateFips: '31',
      countyFips: '109',
      tractFips: '000700',
      fipsSummary: '000700',
      stateLegislativeDistrictUpperFips: '028',
      legislativeDistrictYear: 2024,
    });

    const result = await runToolContract(censusResolveGeography, {
      name: '1445 K St, Lincoln, NE 68508',
    });

    expect(result.structuredContent).toMatchObject({
      state_legislative_district_upper_fips: '028',
      legislative_district_year: 2024,
    });
    expect(result.structuredContent).not.toHaveProperty('state_legislative_district_lower_fips');
    const text = result.content.map((c) => (c as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(
      '**State legislative district (upper chamber) FIPS:** `028` — use as `geography_fips` at `geography_level` "state legislative district (upper chamber)" with `state_fips` as `parent_fips`',
    );
    expect(text).toContain(
      '**Legislative district year:** `2024` — the plan year of the state legislative district codes above',
    );
    expect(text).not.toContain('lower chamber');
    expect(text).not.toContain('both chamber codes');
    expect(censusResolveGeography.output.shape.legislative_district_year.description).toBe(
      `The year of the state legislative district plan the chamber codes this result carries come from — upper, lower, or both: the one acs/acs5 ${latestYearOf('acs/acs5')} tabulates.`,
    );
  });

  it('renders none of the address lines for a result that carries none of their fields', () => {
    const text = (
      censusResolveGeography.format!({
        name: 'King County, Washington',
        geography_type: 'county',
        state_fips: '53',
        county_fips: '033',
        fips_summary: '033',
      })[0] as { text: string }
    ).text;

    for (const label of [
      'Congressional',
      'legislative',
      'School district',
      'ZCTA FIPS',
      'Metro/micro',
      'Coordinates',
    ]) {
      expect(text).not.toContain(label);
    }
  });

  it.each([
    [111, '111th'],
    [112, '112th'],
    [113, '113th'],
    [121, '121st'],
    [122, '122nd'],
    [123, '123rd'],
  ])('names congress %d as the %s Congress', (congress, ordinal) => {
    const text = (
      censusResolveGeography.format!({
        name: '1 MAIN ST',
        geography_type: 'tract',
        state_fips: '53',
        fips_summary: '007101',
        congressional_district_fips: '07',
        congress,
      })[0] as { text: string }
    ).text;

    expect(text).toContain(`\`07\` (${ordinal} Congress)`);
  });

  it('describes each address field with the level it is queried at, and the vintage it is drawn from', () => {
    const shape = censusResolveGeography.output.shape;
    const year = latestYearOf('acs/acs5');

    expect(shape.congressional_district_fips.description).toContain('"congressional district"');
    expect(shape.congress.description).toContain(`acs/acs5 ${year}`);
    expect(shape.state_legislative_district_upper_fips.description).toContain(
      '"state legislative district (upper chamber)"',
    );
    expect(shape.state_legislative_district_lower_fips.description).toContain(
      '"state legislative district (lower chamber)"',
    );
    expect(shape.legislative_district_year.description).toContain(`acs/acs5 ${year}`);
    expect(shape.school_district_unified_fips.description).toContain('"school district (unified)"');
    expect(shape.school_district_elementary_fips.description).toContain(
      '"school district (elementary)"',
    );
    expect(shape.school_district_secondary_fips.description).toContain(
      '"school district (secondary)"',
    );
    expect(shape.zcta_fips.description).toContain('"zip code tabulation area"');
    expect(shape.cbsa_fips.description).toContain(
      '"metropolitan statistical area/micropolitan statistical area"',
    );
    expect(shape.latitude.description).toContain('as the Census Geocoder returns it');
    expect(shape.longitude.description).toContain('as the Census Geocoder returns it');
    expect(censusResolveGeography.description).toContain('congressional district');
    expect(censusResolveGeography.description).toContain(`acs/acs5 ${year}`);
  });

  /** An address whose matches share every core code but split on a district and the metro area. */
  const splitResolved = {
    name: '1 MAIN ST, SPRINGFIELD, MA, 01151',
    geographyType: 'tract',
    stateFips: '25',
    countyFips: '013',
    tractFips: '800202',
    fipsSummary: '800202',
    zctaFips: '01151',
    latitude: 42.16,
    longitude: -72.51,
    addressMatches: {
      omitted: ['congressionalDistrictFips', 'cbsaFips'],
      matches: [
        {
          matchedAddress: '1 MAIN ST, SPRINGFIELD, MA, 01151',
          values: { congressionalDistrictFips: '01', cbsaFips: '44140' },
        },
        {
          matchedAddress: '1 MAIN STREET, SPRINGFIELD, MA, 01151',
          values: { congressionalDistrictFips: '02' },
        },
      ],
    },
  };

  it("names each match's value of the codes left out, an absent one included, on both surfaces", async () => {
    mockResolveGeography.mockResolvedValue(splitResolved);

    const result = await runToolContract(censusResolveGeography, {
      name: '1 Main St, Springfield, MA',
    });

    const split =
      'The Census Geocoder matched 2 addresses that share every code this result reports but differ in congressional_district_fips and cbsa_fips, which are left out: "1 MAIN ST, SPRINGFIELD, MA, 01151" (congressional_district_fips 01, cbsa_fips 44140) and "1 MAIN STREET, SPRINGFIELD, MA, 01151" (congressional_district_fips 02, no cbsa_fips). The name and coordinates are the first\'s; re-call census_resolve_geography with one of these addresses to resolve it alone.';
    const structured = result.structuredContent as Record<string, unknown>;
    // The split leads, and the 2020-tract note every address result carries follows it.
    expect(
      String(structured.notice).startsWith(`${split} Tract 800202 is a 2020 census tract`),
    ).toBe(true);
    expect(readNotice(result)).toBe(structured.notice);
    expect(structured).toMatchObject({ zcta_fips: '01151', fips_summary: '800202' });
    for (const field of ['congressional_district_fips', 'cbsa_fips', 'address_matches']) {
      expect(structured).not.toHaveProperty(field);
    }
  });

  it('offers no re-call by address when two matches carry the same address', async () => {
    mockResolveGeography.mockResolvedValue({
      ...splitResolved,
      addressMatches: {
        omitted: ['zctaFips'],
        matches: [
          { matchedAddress: '1 MAIN ST, SPRINGFIELD, MA, 01151', values: { zctaFips: '01151' } },
          { matchedAddress: '1 MAIN ST, SPRINGFIELD, MA, 01151', values: { zctaFips: '01105' } },
        ],
      },
    });

    const result = await runToolContract(censusResolveGeography, {
      name: '1 Main St, Springfield, MA',
    });

    expect((result.structuredContent as { notice: string }).notice).toContain(
      '"1 MAIN ST, SPRINGFIELD, MA, 01151" (zcta_fips 01151) and "1 MAIN ST, SPRINGFIELD, MA, 01151" (zcta_fips 01105). The name and coordinates are the first\'s. Tract',
    );
  });

  it('describes which multiple matches fail and which resolve with the codes they agree on', () => {
    const name = censusResolveGeography.input.shape.name.description ?? '';
    const notice = censusResolveGeography.enrichment?.notice.description ?? '';
    const entry = censusResolveGeography.errors?.find((e) => e.reason === 'ambiguous_name');

    expect(name).toContain('block group');
    expect(name).toContain('"100 State St, Chicago, IL"');
    expect(entry?.when).toContain('block group');
    expect(notice).toContain('matched addresses');
  });

  it('says a census-designated place is one, on both surfaces', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Bethesda CDP',
      geographyType: 'place',
      stateFips: '24',
      placeFips: '07125',
      fipsSummary: '07125',
      censusDesignatedPlace: true,
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const result = await censusResolveGeography.handler(
      censusResolveGeography.input.parse({ name: 'Bethesda, MD' }),
      ctx,
    );

    expect(result).toMatchObject({ place_fips: '07125', census_designated_place: true });
    const text = (censusResolveGeography.format!(result)[0] as { text: string }).text;
    expect(text).toContain('census-designated place');
    expect(text).toContain('`07125`');
  });

  it('carries no CDP flag or note for an incorporated place', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Seattle city',
      geographyType: 'place',
      stateFips: '53',
      placeFips: '63000',
      fipsSummary: '63000',
    });

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const result = await censusResolveGeography.handler(
      censusResolveGeography.input.parse({ name: 'Seattle, WA' }),
      ctx,
    );

    expect(result).not.toHaveProperty('census_designated_place');
    const text = (censusResolveGeography.format!(result)[0] as { text: string }).text;
    expect(text).not.toContain('census-designated');
  });

  it('discloses a New York City borough mapped to its county, on both surfaces', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Richmond County',
      geographyType: 'county',
      stateFips: '36',
      countyFips: '085',
      fipsSummary: '085',
      borough: 'Staten Island',
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Staten Island, NY' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      name: 'Richmond County',
      fips_summary: '085',
      notice: '"Staten Island" is the New York City borough coextensive with Richmond County.',
    });
    expect(result.structuredContent).not.toHaveProperty('borough');
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).toContain(
      '"Staten Island" is the New York City borough coextensive with Richmond County.',
    );
  });

  it('carries no notice when the service mapped no borough', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Queens County',
      geographyType: 'county',
      stateFips: '36',
      countyFips: '081',
      fipsSummary: '081',
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Queens, NY' });

    expect(result.structuredContent).not.toHaveProperty('notice');
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(text).not.toContain('borough');
  });

  it('declares the notice in the advertised output and names boroughs in the name description', () => {
    expect(Object.keys(censusResolveGeography.enrichment ?? {})).toEqual(['notice']);
    expect(censusResolveGeography.input.shape.name.description).toContain('Brooklyn, NY');
  });

  const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((c) => c.text ?? '').join('\n');

  /**
   * #132: a street address the level's lookup by name could not check. Only a transient TIGERweb
   * failure promises that a retry checks the name; a refusal answers the retry the same way.
   */
  it.each([
    [
      true,
      "The place lookup of the name as given could not reach TIGERweb, so this is the Census Geocoder's match of the name read as a street address; retrying checks the name at the place level.",
    ],
    [
      false,
      "TIGERweb refused the place lookup of the name as given, so this is the Census Geocoder's match of the name read as a street address; the name was not checked at the place level.",
    ],
    [
      undefined,
      "TIGERweb returned no usable feature list for the place lookup. This is the Census Geocoder's match for the street address. It is unclear whether trying again will help.",
    ],
  ] as const)(
    'words the street-address fallback from whether the lookup failure was retryable (%s)',
    async (retryable, fallback) => {
      mockResolveGeography.mockResolvedValue({
        name: '400 BROAD ST, SEATTLE, WA, 98109',
        geographyType: 'tract',
        stateFips: '53',
        countyFips: '033',
        tractFips: '007101',
        fipsSummary: '007101',
        nameLookupUnavailable: { level: 'place', retryable },
      });

      const result = await runToolContract(censusResolveGeography, {
        name: '400 Broad St, Seattle, WA 98109',
        geography_type: 'place',
      });

      const { notice } = result.structuredContent as { notice: string };
      expect(notice.startsWith(`${fallback} Tract 007101 is a 2020 census tract`)).toBe(true);
      expect(readNotice(result)).toBe(notice);
      expect(textOf(result)).toContain(fallback);
      expect(result.structuredContent).not.toHaveProperty('name_lookup_unavailable');
    },
  );

  it('returns a county subdivision with its own code and the county_fips it is queried under', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Edison township',
      geographyType: 'county subdivision',
      stateFips: '34',
      countyFips: '023',
      countySubdivisionFips: '20230',
      fipsSummary: '20230',
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Edison, NJ' });

    expect(result.structuredContent).toEqual({
      name: 'Edison township',
      geography_type: 'county subdivision',
      state_fips: '34',
      county_fips: '023',
      county_subdivision_fips: '20230',
      fips_summary: '20230',
    });
    const text = textOf(result);
    expect(text).toContain('**County subdivision FIPS:** `20230`');
    expect(text).toContain('for county subdivision queries');
    // A resolved subdivision is queried by fips_summary, so its own line carries no usage note.
    expect(text).toMatch(/^\*\*County subdivision FIPS:\*\* `20230`$/m);
  });

  it('names every active subdivision of the name, each with its county and code', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Union County',
      geographyType: 'county',
      stateFips: '34',
      countyFips: '039',
      fipsSummary: '039',
      namesakes: {
        kind: 'found',
        subdivisions: [
          { name: 'Union township', countyFips: '019', countySubdivisionFips: '74420' },
          { name: 'Union township', countyFips: '039', countySubdivisionFips: '74480' },
        ],
      },
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Union, NJ' });

    const notice =
      '2 county subdivisions with their own governments share this name — Union township (county 019, county subdivision 74420), Union township (county 039, county subdivision 74480): resolve one with geography_type "county subdivision" and its county_fips.';
    expect(result.structuredContent).toMatchObject({ fips_summary: '039', notice });
    expect(textOf(result)).toContain(notice);
    expect(result.structuredContent).not.toHaveProperty('namesakes');
  });

  it.each([
    ['transient', 'Retry later'],
    ['deadline', 'ran out of time. Retry'],
    ['refused', 'refused'],
    ['incomplete', 'incomplete'],
    ['unknown', 'unclear whether trying again will help'],
  ])(
    'preserves the namesake notice when a respelling fails (%s)',
    async (respellingUnavailable, guidance) => {
      mockResolveGeography.mockResolvedValue({
        name: 'New Hartford Center CDP',
        geographyType: 'place',
        stateFips: '09',
        placeFips: '51420',
        fipsSummary: '51420',
        respellingUnavailable,
        namesakes: { kind: 'unavailable' },
      });
      const result = await runToolContract(censusResolveGeography, {
        name: 'W Hartford, CT',
        geography_type: 'place',
      });
      const notice = readNotice(result);
      expect(result.structuredContent).toMatchObject({ notice, place_fips: '51420' });
      expect(notice).toContain('inside a word');
      expect(notice).toContain('different place');
      expect(notice).toContain('another spelling');
      expect(notice).toContain(guidance);
      expect(notice).toContain('Whether a county subdivision');
      if (respellingUnavailable !== 'transient' && respellingUnavailable !== 'deadline') {
        expect(notice).not.toMatch(/retry/i);
        expect(notice).toContain('full name');
      }
    },
  );

  it('joins every notice a result carries into the one notice field', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Kings County',
      geographyType: 'county',
      stateFips: '36',
      countyFips: '047',
      fipsSummary: '047',
      borough: 'Brooklyn',
      namesakes: { kind: 'unavailable' },
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Brooklyn, NY' });

    expect((result.structuredContent as { notice: string }).notice).toBe(
      '"Brooklyn" is the New York City borough coextensive with Kings County. Whether a county subdivision with its own government shares this name could not be checked, because TIGERweb did not answer; geography_type "county subdivision" resolves one directly.',
    );
  });

  it('orders the name notices: how it matched, its subdivision, its places, then where it lies', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Tamuning CDP',
      geographyType: 'place',
      stateFips: '66',
      placeFips: '71460',
      fipsSummary: '71460',
      partialName: 'Tamun',
      namesakes: { kind: 'unavailable' },
      sameNamePlaces: [{ name: 'Tamun CDP', placeFips: '71461' }],
    });

    const notice = readNotice(await runToolContract(censusResolveGeography, { name: 'Tamun, GU' }));

    const starts = [
      '"Tamun" matches only part of the name Tamuning CDP.',
      'Whether a county subdivision',
      'Tamun CDP (place 71461) also goes by this name.',
      'Guam',
    ].map((text) => notice.indexOf(text));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(starts[0]).toBe(0);
    expect(starts).not.toContain(-1);
  });

  it('distinguishes same-name places from longer place names without exposing either list', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Alpine County',
      geographyType: 'county',
      stateFips: '06',
      countyFips: '003',
      fipsSummary: '003',
      sameNamePlaces: [{ name: 'Alpine CDP', placeFips: '01192' }],
      longerPlaceNames: [{ name: 'Alpine Village CDP', placeFips: '01228' }],
    });
    const result = await runToolContract(censusResolveGeography, { name: 'Alpine, CA' });
    const notice = readNotice(result);
    expect(notice).toContain('Alpine CDP (place 01192) also goes by this name.');
    expect(notice).toContain('Alpine Village CDP (place 01228) starts with this name.');
    expect(result.structuredContent).toMatchObject({ notice });
    expect(result.structuredContent).not.toHaveProperty('longerPlaceNames');
  });

  it('lists several same-named places with one instruction', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Valencia County',
      geographyType: 'county',
      stateFips: '35',
      countyFips: '061',
      fipsSummary: '061',
      sameNamePlaces: [
        { name: 'Valencia CDP', placeFips: '81800' },
        { name: 'Valencia CDP', placeFips: '81801' },
        { name: 'Valencia CDP', placeFips: '81802' },
      ],
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Valencia, NM' });

    expect(result.structuredContent).toMatchObject({
      notice:
        'Valencia CDP (place 81800), Valencia CDP (place 81801), and Valencia CDP (place 81802) also go by this name. Use one of these place codes as geography_fips and 35 as parent_fips at geography_level "place".',
    });
    expect(result.structuredContent).not.toHaveProperty('sameNamePlaces');
  });

  it('says a Connecticut county is the pre-2022 one, with the vintages that publish it', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Windham County',
      geographyType: 'county',
      stateFips: '09',
      countyFips: '015',
      fipsSummary: '015',
      legacyCounty: true,
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Windham County, CT' });

    expect(result.structuredContent).toMatchObject({
      county_fips: '015',
      notice:
        "Windham County (county 015) is one of Connecticut's eight counties before 2022: vintages through 2021, the 2020 Census included, publish it, and vintages from 2022 publish the nine planning regions (counties 110–190) in its place. Three datasets differ: bps publishes it through 2022, and timeseries/bds and timeseries/qwi/sa use planning regions in every year.",
    });
    expect(result.structuredContent).not.toHaveProperty('legacy_county');
  });

  it('describes county subdivisions, the twelve-state tier, and Connecticut counties', () => {
    const { name, geography_type, county_fips } = censusResolveGeography.input.shape;
    const output = censusResolveGeography.output.shape;
    const notice = censusResolveGeography.enrichment?.notice.description ?? '';

    expect(name.description).toContain('Cherry Hill, NJ');
    expect(name.description).toContain('Clinton Township, MI');
    expect(name.description).toContain('Fairfield County, CT');
    expect(geography_type.description).toContain('CT, ME, MA, MI, MN, NH, NJ, NY, PA, RI, VT, WI');
    expect(geography_type.description).toContain('Plymouth, MA');
    expect(county_fips.description).toContain('county subdivision');
    // census_query_data zero-pads its county_fips the same way.
    expect(county_fips.description).not.toContain('pads nothing');
    expect(output.county_subdivision_fips.description).toContain('street address');
    expect(notice).toContain('county subdivision');
    expect(notice).toContain('Connecticut');
  });

  it('names county subdivision in the ambiguous_name and county_scope_unsupported recoveries', () => {
    const recovery = (reason: string) =>
      censusResolveGeography.errors?.find((e) => e.reason === reason)?.recovery ?? '';

    expect(recovery('ambiguous_name')).toContain('county subdivision');
    expect(recovery('county_scope_unsupported')).toBe(
      'Drop county_fips, or set geography_type to "county", "county subdivision", or "tract" to use it.',
    );
  });

  it('declares ambiguous_name for a street address matched in several geographies, and says how to pick one', () => {
    const entry = censusResolveGeography.errors?.find((e) => e.reason === 'ambiguous_name');

    expect(entry?.when).toContain('street address');
    // A street address takes no county_fips, so its step is the matched address or a ZIP.
    expect(entry?.recovery).toMatch(/street address, re-call with the matched address .*ZIP code/);
    const name = censusResolveGeography.input.shape.name.description ?? '';
    expect(name).toContain('"1 Main St, Springfield, MA"');
    expect(name).toContain('ambiguous_name');
  });

  it('throws ambiguous_name when service rejects with ambiguity', async () => {
    const { McpError, JsonRpcErrorCode: codes } = await import('@cyanheads/mcp-ts-core/errors');
    mockResolveGeography.mockRejectedValue(
      new McpError(codes.ValidationError, 'Matched multiple geographies', {
        reason: 'ambiguous_name',
      }),
    );

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: 'Springfield' });
    await expect(censusResolveGeography.handler(input, ctx)).rejects.toMatchObject({
      code: codes.ValidationError,
    });
  });

  it('throws resolution_unavailable when service is down', async () => {
    const { McpError, JsonRpcErrorCode: codes } = await import('@cyanheads/mcp-ts-core/errors');
    mockResolveGeography.mockRejectedValue(
      new McpError(codes.ServiceUnavailable, 'Geography endpoint unreachable', {
        reason: 'resolution_unavailable',
      }),
    );

    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({ name: 'California' });
    await expect(censusResolveGeography.handler(input, ctx)).rejects.toMatchObject({
      code: codes.ServiceUnavailable,
    });
  });

  it('rejects invalid geography_type values at the schema boundary', () => {
    expect(() =>
      censusResolveGeography.input.parse({
        name: 'Texas',
        geography_type: 'city',
      }),
    ).toThrow();
  });

  /**
   * A client's padded or uppercase type has always been answered, through the framework's option
   * repair. That repair does not reach an enum behind a preprocess, so the schema reads them.
   */
  it.each(['  state  ', 'STATE', 'states'])(
    'reads the geography_type %j as state at the schema boundary',
    (geography_type) => {
      expect(
        censusResolveGeography.input.parse({ name: 'Texas', geography_type }).geography_type,
      ).toBe('state');
    },
  );

  it('format includes tract_fips and place_fips when present', () => {
    const output = {
      name: '1600 Pennsylvania Ave NW, Washington, DC',
      geography_type: 'tract',
      state_fips: '11',
      county_fips: '001',
      tract_fips: '010100',
      fips_summary: '010100',
    };
    const blocks = censusResolveGeography.format!(output);
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).toContain('010100');
  });

  it('format notes county_fips usage as county_fips in census_query_data for tract-level results', () => {
    const output = {
      name: '1600 Pennsylvania Ave NW, Washington, DC',
      geography_type: 'tract',
      state_fips: '11',
      county_fips: '001',
      tract_fips: '010100',
      fips_summary: '010100',
    };
    const blocks = censusResolveGeography.format!(output);
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).toContain('county_fips');
  });

  it('format does not note county_fips usage for non-tract results', () => {
    const output = {
      name: 'King County, Washington',
      geography_type: 'county',
      state_fips: '53',
      county_fips: '033',
      fips_summary: '033',
    };
    const blocks = censusResolveGeography.format!(output);
    const text = (blocks[0] as { type: string; text: string }).text;
    // county_fips appears in the parent_fips line for non-tract geography types but not the county_fips instruction
    expect(text).toContain('033');
    expect(text).not.toContain('also use as');
  });

  it('format output never contains API key or secrets', () => {
    const output = {
      name: 'King County, Washington',
      geography_type: 'county',
      state_fips: '53',
      county_fips: '033',
      fips_summary: '033',
    };
    const blocks = censusResolveGeography.format!(output);
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).not.toMatch(/CENSUS_API_KEY/);
    expect(text).not.toMatch(/api.key/i);
    expect(text).not.toMatch(/secret/i);
  });

  it('injection attempt in name does not crash handler', async () => {
    const { McpError, JsonRpcErrorCode: codes } = await import('@cyanheads/mcp-ts-core/errors');
    mockResolveGeography.mockRejectedValue(
      new McpError(codes.NotFound, 'No geography matched', { reason: 'no_match' }),
    );
    const ctx = createMockContext({ errors: censusResolveGeography.errors });
    const input = censusResolveGeography.input.parse({
      name: "'; SELECT * FROM geographies; --",
    });
    await expect(censusResolveGeography.handler(input, ctx)).rejects.toMatchObject({
      code: codes.NotFound,
    });
  });

  it('formats output with state and geography FIPS', () => {
    const output = {
      name: 'King County, Washington',
      geography_type: 'county',
      state_fips: '53',
      county_fips: '033',
      fips_summary: '033',
    };
    const blocks = censusResolveGeography.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).toContain('King County, Washington');
    expect(text).toContain('53');
    expect(text).toContain('033');
    expect(text).toContain('parent_fips');
    expect(text).toContain('geography_fips');
  });
});

describe('censusResolveGeography — a resolved tract is a 2020 tract (#94)', () => {
  const TRACT_NOTICE =
    'Tract 007101 is a 2020 census tract: ACS 5-year vintages from 2020 and the 2020 Census files publish it and its block groups, while earlier vintages publish earlier tracts — 2010 tracts, or 2000 tracts on acs/acs5 2009 and the 2000 dec/pl, dec/sf1 and dec/sf3 files — where this code can be missing.';

  it.each([
    [
      'a street address',
      '400 Broad St, Seattle, WA 98109',
      { name: '400 BROAD ST, SEATTLE, WA, 98109', blockGroupFips: '2', placeFips: '63000' },
    ],
    [
      'a tract name',
      'Census Tract 71.01, King County, WA',
      { name: 'Census Tract 71.01; King County; Washington' },
    ],
  ])('says so on both surfaces for %s', async (_kind, name, fields) => {
    mockResolveGeography.mockResolvedValue({
      geographyType: 'tract',
      stateFips: '53',
      countyFips: '033',
      tractFips: '007101',
      fipsSummary: '007101',
      ...fields,
    });

    const result = await runToolContract(censusResolveGeography, { name });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ tract_fips: '007101', notice: TRACT_NOTICE });
    expect(readNotice(result)).toBe(TRACT_NOTICE);
  });

  it.each([
    [
      'a county',
      { name: 'King County', geographyType: 'county', stateFips: '53', countyFips: '033' },
      '033',
    ],
    [
      'a place',
      { name: 'Seattle city', geographyType: 'place', stateFips: '53', placeFips: '63000' },
      '63000',
    ],
  ])('carries no tract notice for %s', async (_kind, fields, fipsSummary) => {
    mockResolveGeography.mockResolvedValue({ ...fields, fipsSummary });

    const result = await runToolContract(censusResolveGeography, { name: 'Seattle, WA' });

    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(result.content.map((c) => ('text' in c ? c.text : '')).join('\n')).not.toContain(
      '2020 census tract',
    );
  });

  it('names the planning region and the earlier county scheme for a Connecticut tract, "*" intact', async () => {
    mockResolveGeography.mockResolvedValue({
      name: '1 MAIN ST, GREENWICH, CT, 06830',
      geographyType: 'tract',
      stateFips: '09',
      countyFips: '190',
      tractFips: '010101',
      countySubdivisionFips: '33620',
      fipsSummary: '010101',
    });

    const result = await runToolContract(censusResolveGeography, {
      name: '1 Main St, Greenwich, CT 06830',
    });

    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toBe(
      'Tract 010101 is a 2020 census tract: ACS 5-year vintages from 2020 and the 2020 Census files publish it and its block groups, while earlier vintages publish earlier tracts — 2010 tracts, or 2000 tracts on acs/acs5 2009 and the 2000 dec/pl, dec/sf1 and dec/sf3 files — where this code can be missing. In Connecticut it sits under its planning region, county 190, which vintages from 2022 publish; vintages through 2021, the 2020 Census included, publish the same tract code under one of the eight counties from before 2022 (001–015) — census_query_data at the tract level with geography_fips "*", county_fips "*", and parent_fips "09" lists each under its county there.',
    );
    // A bare "*" pair in live Markdown would read as emphasis; the notice reads back exactly.
    expect(readNotice(result)).toBe(notice);
  });

  it('joins the tract notice after the other notes a result carries', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Census Tract 7071.01; Plymouth County; Massachusetts',
      geographyType: 'tract',
      stateFips: '25',
      countyFips: '023',
      tractFips: '707101',
      fipsSummary: '707101',
      namesakes: { kind: 'unavailable' },
    });

    const result = await runToolContract(censusResolveGeography, {
      name: 'Census Tract 7071.01, MA',
    });

    expect((result.structuredContent as { notice: string }).notice).toMatch(
      /could not be checked, because TIGERweb did not answer; .* Tract 707101 is a 2020 census tract:/,
    );
  });

  it('states it in the tract_fips and notice descriptions', () => {
    expect(censusResolveGeography.output.shape.tract_fips.description).toContain(
      'It is a 2020 census tract, which ACS 5-year vintages from 2020 and the 2020 Census files publish',
    );
    expect(censusResolveGeography.enrichment?.notice.description).toContain(
      'or a census tract, which is a 2020 tract',
    );
  });

  it('declares resolution_unavailable for every way an upstream fails, with a retry recovery', () => {
    const entry = censusResolveGeography.errors?.find((e) => e.reason === 'resolution_unavailable');
    expect(entry?.when).toContain('HTTP error');
    expect(entry?.when).toContain('did not answer in time');
    expect(entry?.when).toContain("the call's 50-second upstream budget");
    expect(entry?.when).toContain(
      'A request either service refused outright, rather than failing transiently, is marked not retryable, as is a row missing its code.',
    );
    expect(entry?.recovery).toBe(
      'Retry the request; if it keeps failing, the Census geography service is temporarily unavailable.',
    );
  });
});

describe('censusResolveGeography — an Island Area names where its data is (#118)', () => {
  const GUAM_NOTICE =
    'Guam (state 66) is an Island Area: of the datasets here, only dec/dpgu (2020 population and housing profile), dec/dhcgu (2020 population and housing tables), cbp, and geoinfo 2020 and 2022 (land and water area) publish values for it.';

  it.each([
    ['the area itself', 'Guam', { name: 'Guam', geographyType: 'state', fipsSummary: '66' }],
    [
      'a place in it',
      'Dededo, GU',
      { name: 'Dededo CDP', geographyType: 'place', placeFips: '27400', fipsSummary: '27400' },
    ],
    [
      'a county in it',
      'Guam, GU',
      { name: 'Guam', geographyType: 'county', countyFips: '010', fipsSummary: '010' },
    ],
  ])('carries the notice on both surfaces for %s', async (_kind, name, fields) => {
    mockResolveGeography.mockResolvedValue({ stateFips: '66', ...fields });

    const result = await runToolContract(censusResolveGeography, { name });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ state_fips: '66', notice: GUAM_NOTICE });
    expect(readNotice(result)).toBe(GUAM_NOTICE);
  });

  it('keys on the resolved state, naming each Island Area', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Saipan Municipality',
      geographyType: 'county',
      stateFips: '69',
      countyFips: '110',
      fipsSummary: '110',
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Saipan, MP' });

    expect((result.structuredContent as { notice: string }).notice).toBe(
      'The Commonwealth of the Northern Mariana Islands (state 69) is an Island Area: of the datasets here, only dec/dpmp (2020 population and housing profile), dec/dhcmp (2020 population and housing tables), cbp, and geoinfo 2020 and 2022 (land and water area) publish values for it.',
    );
  });

  it('replaces the tract notice, whose ACS and 2020 Census claims do not hold there', async () => {
    mockResolveGeography.mockResolvedValue({
      name: 'Census Tract 9501; Guam; Guam',
      geographyType: 'tract',
      stateFips: '66',
      countyFips: '010',
      tractFips: '950100',
      fipsSummary: '950100',
    });

    const result = await runToolContract(censusResolveGeography, {
      name: 'Census Tract 9501, Guam, GU',
    });

    expect((result.structuredContent as { notice: string }).notice).toBe(GUAM_NOTICE);
    expect(readNotice(result)).toBe(GUAM_NOTICE);
  });

  it.each([
    ['Puerto Rico', { name: 'Puerto Rico', geographyType: 'state', stateFips: '72' }, '72'],
    ['a state', { name: 'Washington', geographyType: 'state', stateFips: '53' }, '53'],
    ['DC', { name: 'District of Columbia', geographyType: 'state', stateFips: '11' }, '11'],
    [
      'a place in Puerto Rico',
      { name: 'San Juan zona urbana', geographyType: 'place', stateFips: '72', placeFips: '76770' },
      '76770',
    ],
    [
      'a metro area, which has no state',
      {
        name: 'Seattle-Tacoma-Bellevue, WA Metro Area',
        geographyType: 'metropolitan statistical area/micropolitan statistical area',
      },
      '42660',
    ],
  ])('carries none for %s', async (kind, fields, fipsSummary) => {
    mockResolveGeography.mockResolvedValue({ ...fields, fipsSummary });

    const result = await runToolContract(censusResolveGeography, { name: kind });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(result.content.map((c) => ('text' in c ? c.text : '')).join('\n')).not.toContain(
      'Island Area',
    );
  });

  it('states it in the notice description', () => {
    expect(censusResolveGeography.enrichment?.notice.description).toContain(
      'a geography in an Island Area (state 60, 66, 69, or 78), naming the few datasets that publish values for it',
    );
  });
});
