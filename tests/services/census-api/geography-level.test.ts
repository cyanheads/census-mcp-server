/**
 * @fileoverview Tests for reading a caller's geography level name against the names a vintage
 * publishes. Published names are copied from geography.json of the vintages each case names.
 * @module tests/services/census-api/geography-level.test
 */

import { describe, expect, it } from 'vitest';
import {
  describeLevelReading,
  readGeographyLevel,
  zipLevelHint,
} from '@/services/census-api/geography-level.js';

const CBSA = 'metropolitan statistical area/micropolitan statistical area';
const ZCTA = 'zip code tabulation area';

/** acs/acs5 2024, one of each shape of name it publishes. */
const ACS = [
  'us',
  'state',
  'county',
  'county subdivision',
  'tract',
  'block group',
  'county (or part)',
  'consolidated city',
  'american indian area/alaska native area/hawaiian home land',
  'american indian area (off-reservation trust land only)/hawaiian home land',
  'tribal subdivision/remainder',
  'tribal census tract',
  CBSA,
  'combined statistical area',
  'congressional district',
  'school district (elementary)',
  'school district (secondary)',
  'school district (unified)',
  ZCTA,
];
/** cbp 2023 */
const CBP = ['us', 'state', 'county', CBSA, 'combined statistical area', 'zip code'];
/** geoinfo 2023, which publishes both ZIP levels. */
const GEOINFO = ['us', 'state', 'county', 'zip code', ZCTA];

describe('readGeographyLevel', () => {
  it.each([
    ['nation', 'us'],
    ['zcta', ZCTA],
    ['ZCTA', ZCTA],
    ['zctas', ZCTA],
    ['msa', CBSA],
    ['MSAs', CBSA],
    ['cbsa', CBSA],
    ['metro', CBSA],
    ['metros', CBSA],
    ['metro area', CBSA],
    ['metropolitan area', CBSA],
    ['metropolitan areas', CBSA],
    ['Metro Areas', CBSA],
    ['metropolitan statistical area', CBSA],
    ['metropolitan statistical areas', CBSA],
    ['csa', 'combined statistical area'],
    ['census tract', 'tract'],
    ['census tracts', 'tract'],
    ['census_tract', 'tract'],
    ['counties', 'county'],
    ['consolidated cities', 'consolidated city'],
    [' States ', 'state'],
    ['block groups', 'block group'],
    ['counties (or part)', 'county (or part)'],
    ['congressional districts', 'congressional district'],
    ['school districts (unified)', 'school district (unified)'],
    ['zip code tabulation areas', ZCTA],
    ['metropolitan statistical areas/micropolitan statistical areas', CBSA],
    ['metropolitan statistical area/micropolitan statistical areas', CBSA],
    ['tribal subdivisions/remainders', 'tribal subdivision/remainder'],
    ['tribal census tracts', 'tribal census tract'],
    [
      'american indian areas (off-reservation trust land only)/hawaiian home lands',
      'american indian area (off-reservation trust land only)/hawaiian home land',
    ],
  ])('reads %j as %j on acs/acs5 2024', (text, level) => {
    expect(readGeographyLevel(text, ACS)).toEqual({ level, alias: true });
  });

  it.each([
    ['county', 'county'],
    ['  County ', 'county'],
    ['county  subdivision', 'county subdivision'],
    ['block_group', 'block group'],
    ['us', 'us'],
  ])('reads the published name %j as itself, with nothing to disclose', (text, level) => {
    expect(readGeographyLevel(text, ACS)).toEqual({ level, alias: false });
  });

  it.each([
    'city',
    'cities',
    'town',
    'school district',
    'school districts',
    'school district (unified)s',
    'zip',
    'zip code',
    'zip codes',
    'division',
    's',
    '/',
    '',
  ])('leaves %j unread on acs/acs5 2024', (text) => {
    expect(readGeographyLevel(text, ACS)).toEqual({ level: text, alias: false });
  });

  it('keeps a ZIP code and a ZCTA apart where a vintage publishes one or both', () => {
    expect(readGeographyLevel('zip', CBP).level).toBe('zip code');
    expect(readGeographyLevel('zcta', CBP)).toEqual({ level: 'zcta', alias: false });
    expect(readGeographyLevel('zips', GEOINFO).level).toBe('zip code');
    expect(readGeographyLevel('zctas', GEOINFO).level).toBe(ZCTA);
    expect(readGeographyLevel('zip codes', GEOINFO).level).toBe('zip code');
  });

  it('gives a published name precedence over an alias and a plural that spell it', () => {
    expect(readGeographyLevel('msa', ['msa', CBSA])).toEqual({ level: 'msa', alias: false });
    expect(readGeographyLevel('states', ['state', 'states'])).toEqual({
      level: 'states',
      alias: false,
    });
  });

  it.each([
    ['puma', 'public use microdata area'],
    ['PUMAs', 'public use microdata area'],
    ['vtd', 'voting district'],
    ['necta', 'new england city and town area'],
    ['core based statistical area', CBSA],
  ])('reads %j as %j where the vintage publishes that level, and not on cbp', (text, level) => {
    const published = [
      'public use microdata area',
      'voting district',
      'new england city and town area',
      'necta division',
      CBSA,
    ];
    expect(readGeographyLevel(text, published)).toEqual({ level, alias: true });
    expect(readGeographyLevel(text, ['us', 'state'])).toEqual({
      level: text.toLowerCase(),
      alias: false,
    });
  });

  it('refuses msa on dec/sf1 2000, whose metro levels are other areas', () => {
    const published = [
      'consolidated metropolitan statistical area',
      'primary metropolitan statistical area',
      'new england county metropolitan area',
    ];
    expect(readGeographyLevel('msa', published)).toEqual({ level: 'msa', alias: false });
  });

  it('passes the text through when no level is published to read it against', () => {
    expect(readGeographyLevel(' Counties ', [])).toEqual({ level: 'counties', alias: false });
  });
});

describe('describeLevelReading', () => {
  it('names the level an alias was read as, quoting the caller', () => {
    expect(describeLevelReading(' Counties ', { level: 'county', alias: true }, 'cbp')).toBe(
      'geography_level "Counties" was read as "county".',
    );
  });

  it('says a metro alias takes in micropolitan areas', () => {
    expect(describeLevelReading('msa', { level: CBSA, alias: true }, 'acs/acs5')).toBe(
      `geography_level "msa" was read as "${CBSA}", so micropolitan areas are included where acs/acs5 publishes them.`,
    );
  });

  it('says nothing of a published name', () => {
    expect(describeLevelReading(CBSA, { level: CBSA, alias: false }, 'acs/acs5')).toBeUndefined();
  });
});

describe('zipLevelHint', () => {
  const acs = { dataset: 'acs/acs5', year: 2024 };
  const cbp = { dataset: 'cbp', year: 2023 };

  it.each(['zip', 'zips', 'zip code', 'ZIP Codes'])(
    'names the ZCTA level for %j on acs/acs5 2024',
    (level) => {
      expect(zipLevelHint(level, ACS, acs)).toBe(
        'acs/acs5 (2024) publishes "zip code tabulation area" instead, which is a different unit. Set geography_level to it if that unit answers the question.',
      );
    },
  );

  it.each(['zcta', 'zctas', 'zip code tabulation area'])(
    'names the ZIP code level for %j on cbp 2023',
    (level) => {
      expect(zipLevelHint(level, CBP, cbp)).toBe(
        'cbp (2023) publishes "zip code" instead, which is a different unit. Set geography_level to it if that unit answers the question.',
      );
    },
  );

  it('says nothing where neither is published, or of any other level', () => {
    expect(zipLevelHint('zcta', ['us', 'state'], { dataset: 'cbp', year: 2015 })).toBeUndefined();
    expect(zipLevelHint('town', ACS, acs)).toBeUndefined();
    expect(zipLevelHint('tract', CBP, cbp)).toBeUndefined();
  });
});
