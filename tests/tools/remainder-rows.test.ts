/**
 * @fileoverview The remainder table both data tools read: which rows of a level stand for the part
 * of a parent outside every geography at it, and how the notice words them.
 * @module tests/tools/remainder-rows.test
 */

import { describe, expect, it } from 'vitest';
import {
  describeRemainderRanks,
  describeRemainderRows,
  isRemainderRow,
} from '@/mcp-server/tools/remainder-rows.js';

/** A row with a code and a name; the name matters only where the rule reads it. */
const fips = (geographyFips: string, geographyName = `Geography ${geographyFips}, Some State`) => ({
  geographyFips,
  geographyName,
});
/** The scope of a result at `level` on acs/acs5, unless another dataset is named. */
const at = (level: string, dataset = 'acs/acs5') => ({ dataset, level });

describe('placeholder geographies (#119)', () => {
  it.each([
    ['county subdivision', '00000', '01000'],
    ['congressional district', 'ZZ', '00'],
    ['state legislative district (upper chamber)', 'ZZZ', '001'],
    ['state legislative district (lower chamber)', 'ZZZ', '001'],
  ])('names %s %s a placeholder by code alone, and %s a geography', (level, code, real) => {
    expect(isRemainderRow(at(level), fips(code))).toBe(true);
    expect(isRemainderRow(at(level), fips(real))).toBe(false);
  });

  it.each([
    ['county', '00000'],
    ['place', '00000'],
    ['voting district', 'ZZZZZZ'],
    ['voting district', '000000'],
  ])('leaves %s %s to rank as a geography', (level, code) => {
    expect(isRemainderRow(at(level), fips(code))).toBe(false);
    expect(describeRemainderRows(at(level), [fips(code)])).toBeUndefined();
  });

  it('words the state legislative placeholders for both tools', () => {
    const rows = ['001', '002', 'ZZZ'].map((code) => fips(code));
    expect(describeRemainderRows(at('state legislative district (lower chamber)'), rows)).toBe(
      '1 of the 3 rows is a placeholder coded geography_fips "ZZZ", standing for the part of a state outside every state legislative district (lower chamber) rather than for a state legislative district (lower chamber).',
    );
    expect(
      describeRemainderRanks(at('state legislative district (upper chamber)'), rows),
    ).toContain('so it ranks last in either sort direction, at rank 3.');
    expect(describeRemainderRanks(at('county subdivision'), rows)).toBeUndefined();
  });

  it('keeps the count of the whole for a result that also holds real rows', () => {
    const rows = ['00000', '01000', '00000'].map((code) => fips(code));

    expect(describeRemainderRows(at('county subdivision'), rows)).toMatch(
      /^2 of the 3 rows are placeholders coded/,
    );
    expect(describeRemainderRanks(at('county subdivision'), rows)).toMatch(
      /^2 of the 3 matched geographies are placeholders coded .*, so they rank last in either sort direction, taking ranks 2–3 in GEOID order\.$/,
    );
  });

  it('words a result that holds nothing but placeholders without "1 of the 1"', () => {
    const lone = [fips('ZZ')];
    const every = ['00000', '00000', '00000'].map((code) => fips(code));

    expect(describeRemainderRows(at('congressional district'), lone)).toBe(
      'The only row is a placeholder coded geography_fips "ZZ", standing for the part of a state outside every congressional district rather than for a congressional district.',
    );
    expect(describeRemainderRows(at('county subdivision'), every)).toBe(
      'All 3 rows are placeholders coded geography_fips "00000", standing for the part of a county outside every county subdivision rather than for a county subdivision.',
    );
    expect(describeRemainderRanks(at('congressional district'), lone)).toBe(
      'The only matched geography is a placeholder coded geography_fips "ZZ", standing for the part of a state outside every congressional district rather than for a congressional district.',
    );
    expect(describeRemainderRanks(at('county subdivision'), every)).toBe(
      'All 3 matched geographies are placeholders coded geography_fips "00000", standing for the part of a county outside every county subdivision rather than for a county subdivision, so they take ranks 1–3 in GEOID order in either sort direction.',
    );
  });
});

/**
 * Rows as the Census API publishes them, from sweeps of acs/acs5 2024, dec/pl and dec/dhc 2020,
 * dec/pl 2010 and 2000, and ecnbasic 2022, 2017, and 2012.
 */
describe('residual rows (#122, #123)', () => {
  it.each([
    ['school district (elementary)', '99999', 'Remainder of California, California', 'acs/acs5'],
    ['school district (secondary)', '99999', 'Remainder of Illinois, Illinois', 'dec/pl'],
    ['school district (unified)', '99999', 'Remainder of Arizona, Arizona', 'dec/dhc'],
    ['school district (unified)', '99997', 'School District Not Defined, Arizona', 'dec/pl'],
    [
      'school district (unified)',
      '99998',
      'School District Not Defined (Water), Michigan',
      'dec/pl',
    ],
    [
      'tribal subdivision/remainder',
      '999',
      'Remainder of Red Lake Reservation, MN; Red Lake Reservation, MN',
      'acs/acs5',
    ],
    // The same level's name on most 2010–2019 ACS 5-year vintages.
    [
      'american indian tribal subdivision',
      '999',
      'Remainder of Menominee Reservation; Menominee Reservation, WI',
      'acs/acs5',
    ],
    [
      'voting district',
      '000000',
      'Voting Districts not defined, Penobscot County, Maine',
      'dec/pl',
    ],
    [
      'voting district',
      'ZZZZZZ',
      'Voting Districts Not Defined, Alcona County, Michigan',
      'dec/pl',
    ],
    ['voting district', '', 'Voting Districts not defined, Baker County, Oregon', 'dec/pl'],
    ['voting district', '999999', 'Voting Districts not defined, Adams County, Ohio', 'dec/pl'],
    ['voting district', 'ZZZZZZ', 'VOTING DISTRICTS NOT DEFINED', 'dec/pl'],
    ['economic place', '20198201', 'Balance of Harris County, Texas', 'ecnbasic'],
    ['economic place', '30198301', 'Loving County, Texas', 'ecnbasic'],
    ['place', '98005', 'Balance of Cheshire County, New Hampshire', 'ecnbasic'],
    ['economic place', '00198001', 'Balance of Anderson County, Texas', 'abscs'],
    ['economic place', '98005', 'Balance of Litchfield County, Connecticut', 'abscs'],
  ])('reads %s "%s" (%s) on %s as a residual row', (level, code, name, dataset) => {
    expect(isRemainderRow(at(level, dataset), fips(code, name))).toBe(true);
  });

  it.each([
    [
      'school district (elementary)',
      '99906',
      'Bennington Rutland Supervisory Union, Vermont',
      'dec/pl',
    ],
    [
      'school district (secondary)',
      '99965',
      'Pemi-Baker Regional School District, New Hampshire',
      'acs/acs5',
    ],
    [
      'school district (unified)',
      '99901',
      'Mt. Abraham Unified School District, Vermont',
      'dec/pl',
    ],
    ['school district (unified)', '82001', 'Aroostook Unorganized Territory, Maine', 'acs/acs5'],
    [
      'tribal subdivision/remainder',
      '100',
      'Deer Creek Segment; Bois Forte Reservation and Off-Reservation Trust Land, MN',
      'acs/acs5',
    ],
    [
      'american indian tribal subdivision',
      '937',
      'Whippoorwill Chapter; Navajo Nation Reservation and Off-Reservation Trust Land, AZ--NM--UT',
      'acs/acs5',
    ],
    ['voting district', '000000', 'St Peter Apostle Church, Jefferson County, Alabama', 'dec/pl'],
    ['voting district', '999999', 'LAKE ERIE, Erie County, Pennsylvania', 'dec/pl'],
    [
      'voting district',
      'ZZZZZZ',
      'Precinct 4, Voting Districts not defined, Alcona County',
      'dec/pl',
    ],
    [
      'county subdivision',
      '12345',
      'Voting Districts not defined, Alcona County, Michigan',
      'acs/acs5',
    ],
    ['economic place', '20198301', 'Somewhere city, Texas', 'ecnbasic'],
    ['economic place', '00035000', 'Houston city, Texas', 'ecnbasic'],
    ['place', '45140', 'Manchester city, New Hampshire', 'ecnbasic'],
    ['place', '98005', 'Somewhere town, New Hampshire', 'acs/acs5'],
  ])('ranks %s "%s" (%s) on %s as a geography', (level, code, name, dataset) => {
    expect(isRemainderRow(at(level, dataset), fips(code, name))).toBe(false);
    expect(describeRemainderRows(at(level, dataset), [fips(code, name)])).toBeUndefined();
  });

  it('quotes every code found, and only those, never calling the rows placeholders', () => {
    const unified = at('school district (unified)', 'dec/pl');
    const mesa = fips('04970', 'Mesa Unified District, Arizona');
    const remainder = fips('99999', 'Remainder of Arizona, Arizona');
    const notDefined = fips('99997', 'School District Not Defined, Arizona');
    const rows = [mesa, remainder, notDefined];

    expect(describeRemainderRows(unified, rows)).toBe(
      '2 of the 3 rows are residual rows coded geography_fips "99997" or "99999", standing for the part of a state outside every school district (unified), whose people count toward the state.',
    );
    expect(describeRemainderRows(unified, [...rows, fips('99998', 'Water')])).toMatch(
      /^3 of the 4 rows are residual rows coded geography_fips "99997", "99998", or "99999", /,
    );
    expect(describeRemainderRanks(unified, [mesa, notDefined, remainder])).toBe(
      '2 of the 3 matched geographies are residual rows coded geography_fips "99997" or "99999", standing for the part of a state outside every school district (unified), whose people count toward the state, so they rank last in either sort direction, taking ranks 2–3 in GEOID order.',
    );
    expect(describeRemainderRows(unified, rows)).not.toContain('placeholder');
  });

  it('names the parent and the level a tribal subdivision remainder stands for', () => {
    expect(
      describeRemainderRanks(at('tribal subdivision/remainder'), [
        fips('100', 'Deer Creek Segment; Bois Forte Reservation, MN'),
        fips('999', 'Remainder of Red Lake Reservation, MN; Red Lake Reservation, MN'),
      ]),
    ).toBe(
      '1 of the 2 matched geographies is a residual row coded geography_fips "999", standing for the part of an American Indian area outside every tribal subdivision, whose people count toward the American Indian area, so it ranks last in either sort direction, at rank 2.',
    );
  });

  it('quotes the voting district name in place of a code, and words a set of nothing else', () => {
    const vtd = at('voting district', 'dec/pl');
    const lone = [fips('000000', 'Voting Districts not defined, Penobscot County, Maine')];
    const every = [
      ...lone,
      fips('ZZZZZZ', 'Voting Districts Not Defined, Alcona County, Michigan'),
      fips('', 'Voting Districts not defined, Baker County, Oregon'),
    ];

    expect(describeRemainderRows(vtd, lone)).toBe(
      'The only row is a residual row named "Voting Districts not defined", standing for the part of a county outside every voting district, whose people count toward the county.',
    );
    expect(describeRemainderRanks(vtd, every)).toBe(
      'All 3 matched geographies are residual rows named "Voting Districts not defined", standing for the part of a county outside every voting district, whose people count toward the county, so they take ranks 1–3 in GEOID order in either sort direction.',
    );
    expect(describeRemainderRanks(vtd, lone)).toBe(
      'The only matched geography is a residual row named "Voting Districts not defined", standing for the part of a county outside every voting district, whose people count toward the county.',
    );
  });

  it('counts the jobs outside every metro area of a state on QWI alone', () => {
    const level = 'metropolitan statistical area/micropolitan statistical area';
    const rows = [fips('35380', 'New Orleans-Metairie, LA'), fips('99999')];
    expect(describeRemainderRows(at(level, 'timeseries/qwi/sa'), rows)).toBe(
      '1 of the 2 rows is a residual row coded geography_fips "99999", standing for the part of a state outside every metropolitan or micropolitan area, whose jobs count toward the state.',
    );
    expect(describeRemainderRows(at(level, 'cbp'), rows)).toBeUndefined();
  });

  it('gives an ecnbasic county balance by the first one found, counting establishments', () => {
    const rows = [
      fips('00035000', 'Houston city, Texas'),
      fips('20198201', 'Balance of Harris County, Texas'),
      fips('30198301', 'Loving County, Texas'),
    ];

    expect(describeRemainderRows(at('economic place', 'ecnbasic'), rows)).toBe(
      '2 of the 3 rows are residual rows coded with a place part of "98" plus the county code (geography_fips "20198201" is county 201\'s), standing for the part of a county outside every economic place, whose establishments count toward the county.',
    );
  });

  it.each([
    ['abscs', '00198001', 'Balance of Anderson County, Texas', '001'],
    ['absnesd', '00198001', 'Balance of Anderson County, Texas', '001'],
    ['abscs', '98005', 'Balance of Litchfield County, Connecticut', '005'],
  ])('counts firms in an %s county balance coded %s (#211)', (dataset, code, name, county) => {
    const rows = [fips('63000', 'Seattle city, Washington'), fips(code, name)];
    expect(describeRemainderRows(at('economic place', dataset), rows)).toBe(
      `1 of the 2 rows is a residual row coded with a place part of "98" plus the county code (geography_fips "${code}" is county ${county}'s), standing for the part of a county outside every economic place, whose firms count toward the county.`,
    );
  });
});
