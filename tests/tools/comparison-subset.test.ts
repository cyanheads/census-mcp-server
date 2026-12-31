/**
 * @fileoverview Tests for the comparison's geographies filter: codes, names as published, and names
 * read with accents, apostrophes, hyphens, "St.", and AP state abbreviations folded. Names and codes
 * are rows acs/acs5 2024 and pep/subcounty 2025 publish.
 * @module tests/tools/comparison-subset.test
 */

import { describe, expect, it } from 'vitest';
import { comparisonSubset } from '@/mcp-server/tools/comparison-subset.js';
import type { CensusDataRow } from '@/services/census-api/types.js';

const row = (geographyGeoid: string, geographyName: string, fipsLength: number): CensusDataRow => ({
  geographyGeoid,
  geographyFips: geographyGeoid.slice(-fipsLength),
  geographyName,
  variables: {},
});

const COUNTIES = [
  row('12086', 'Miami-Dade County, Florida', 3),
  row('13089', 'DeKalb County, Georgia', 3),
  row('15001', 'Hawaii County, Hawaii', 3),
  row('22059', 'LaSalle Parish, Louisiana', 3),
  row('24033', "Prince George's County, Maryland", 3),
  row('29186', 'Ste. Genevieve County, Missouri', 3),
  row('29189', 'St. Louis County, Missouri', 3),
  row('29510', 'St. Louis city, Missouri', 3),
  row('35013', 'Doña Ana County, New Mexico', 3),
  row('36047', 'Kings County, New York', 3),
  row('53033', 'King County, Washington', 3),
  row('54039', 'Kanawha County, West Virginia', 3),
];

const ACS = { dataset: 'acs/acs5', year: 2024 } as const;
const inCounties = (...entries: string[]) => comparisonSubset(COUNTIES, entries, 'county', ACS);
const geoids = (rows: CensusDataRow[]) => rows.map((r) => r.geographyGeoid);

describe('comparisonSubset — a name read with both sides folded', () => {
  it('returns every county the issue lists, and one row for both spellings of St. Louis County', () => {
    const subset = inCounties(
      'Prince George’s County, MD',
      'Dona Ana County, NM',
      'St Louis County, MO',
      'Saint Louis County, MO',
      'Miami Dade County, FL',
      'King County, Wash.',
      'LaSalle Parish, LA',
    );

    expect(geoids(subset.rows)).toEqual(['12086', '22059', '24033', '29189', '35013', '53033']);
    expect(subset.unmatched).toEqual([]);
    expect(subset.ambiguousNames).toEqual([]);
  });

  it.each([
    ['Prince Georges County, MD', '24033'],
    ["PRINCE GEORGE'S COUNTY, Md.", '24033'],
    ['Miami–Dade County, Florida', '12086'],
    ['Sainte Genevieve County, MO', '29186'],
    ['Ste Genevieve County, Mo.', '29186'],
    ['St. Louis city, Missouri', '29510'],
    ['St Louis city, MO', '29510'],
    ['St Louis County, MO', '29189'],
    ['Kings County, N.Y.', '36047'],
    ['Kings County, N. Y', '36047'],
    ['Kanawha County, W. Va.', '54039'],
    ['Kanawha County, W Va', '54039'],
    ['King County, wash', '53033'],
    // A period that ends the entry, not an abbreviation.
    ['Kings County, NY.', '36047'],
    ['King County, Washington.', '53033'],
    ['Miami Dade County, FL. ', '12086'],
    // Every form at once.
    ['Dona  Ana County, N.M.', '35013'],
  ])('reads %j as %s alone', (entry, geoid) => {
    const subset = inCounties(entry);

    expect(geoids(subset.rows)).toEqual([geoid]);
    expect(subset.unmatched).toEqual([]);
  });

  it.each([
    // A space where the name has none is another spelling, not a folded one.
    'La Salle Parish, LA',
    'De Kalb County, GA',
    // An AP abbreviation is read only after a comma or semicolon, and AP writes no "Ia.".
    'King County Wash.',
    'Sioux County, Ia.',
    'St. Louis, MO',
  ])('leaves %j unmatched', (entry) => {
    expect(inCounties(entry)).toMatchObject({ rows: [], unmatched: [entry] });
  });

  it('reads an abbreviation after a semicolon, and one that is the whole entry', () => {
    const tract = row('53033000101', 'Census Tract 1.01; King County; Washington', 6);
    expect(
      geoids(
        comparisonSubset([tract], ['Census Tract 1.01; King County; Wash.'], 'tract', ACS).rows,
      ),
    ).toEqual(['53033000101']);

    // Tract names join their parts with semicolons from 2022 and with commas before.
    for (const entry of [
      'Census Tract 1.01, King County, Washington',
      'Census Tract 1.01, King County, WA',
    ])
      expect(geoids(comparisonSubset([tract], [entry], 'tract', ACS).rows)).toEqual([
        '53033000101',
      ]);

    const states = [row('06', 'California', 2), row('36', 'New York', 2)];
    expect(geoids(comparisonSubset(states, ['Calif.', 'N.Y.'], 'state', ACS).rows)).toEqual([
      '06',
      '36',
    ]);
  });

  it('reads an abbreviation as the postal code a dataset publishes in its names', () => {
    const office = row('48001', 'Abilene  TX', 3);
    const arkansas = row('05001', 'Fort Smith  AR', 3);

    const subset = comparisonSubset([office, arkansas], ['Fort Smith, Ark.'], 'county', ACS);

    expect(geoids(subset.rows)).toEqual(['05001']);
  });

  it('expands no state inside a published metro name', () => {
    const metro = 'metropolitan statistical area/micropolitan statistical area';
    const rows = [
      row('46140', 'Tulsa, OK Metro Area', 5),
      row('49180', 'Winston-Salem, NC Metro Area', 5),
    ];

    const subset = comparisonSubset(
      rows,
      ['Tulsa, OK Metro Area', 'Tulsa, Okla. Metro Area', 'Winston Salem, NC Metro Area'],
      metro,
      ACS,
    );

    expect(geoids(subset.rows)).toEqual(['46140', '49180']);
    expect(subset.unmatched).toEqual(['Tulsa, Okla. Metro Area']);
  });
});

describe('comparisonSubset — which match wins', () => {
  it('returns both rows of a folded name once, reported as ambiguous like the published name', () => {
    const rows = [
      row('2756680', 'St. Anthony city, Minnesota', 5),
      row('2756698', 'St. Anthony city, Minnesota', 5),
    ];
    const pep = { dataset: 'pep/subcounty', year: 2025 } as const;

    for (const entries of [
      ['Saint Anthony city, MN'],
      ['St. Anthony city, MN'],
      ['Saint Anthony city, MN', 'St. Anthony city, MN', '2756680'],
    ]) {
      const subset = comparisonSubset(rows, entries, 'place', pep);
      expect(geoids(subset.rows)).toEqual(['2756680', '2756698']);
      expect(subset.ambiguousNames).toEqual(entries.filter((entry) => entry !== '2756680'));
    }
  });

  it('takes a code, then a published name, before a name that only reads alike', () => {
    const rows = [
      row('01001', 'St. Clair County, Alabama', 3),
      row('01003', 'Saint Clair County, Alabama', 3),
      row('01005', '01001', 3),
    ];

    expect(geoids(comparisonSubset(rows, ['01001'], 'county', ACS).rows)).toEqual(['01001']);
    // Each spelling is a published name here, its state abbreviated or not.
    expect(geoids(comparisonSubset(rows, ['Saint Clair County, AL'], 'county', ACS).rows)).toEqual([
      '01003',
    ]);
    expect(geoids(comparisonSubset(rows, ['St. Clair County, Ala.'], 'county', ACS).rows)).toEqual([
      '01001',
    ]);
    // "St" is neither, so it reads as both.
    expect(comparisonSubset(rows, ['St Clair County, AL'], 'county', ACS)).toMatchObject({
      rows: [{ geographyGeoid: '01001' }, { geographyGeoid: '01003' }],
      ambiguousNames: ['St Clair County, AL'],
    });
  });
});

describe('comparisonSubset — a region or division named without its level', () => {
  const regions = [
    row('1', 'Northeast Region', 1),
    row('2', 'Midwest Region', 1),
    row('3', 'South Region', 1),
    row('4', 'West Region', 1),
  ];
  const divisions = [
    row('5', 'South Atlantic Division', 1),
    row('6', 'East South Central Division', 1),
  ];

  it.each([
    ['South', '3'],
    ['west', '4'],
    ['South.', '3'],
    ['Northeast Region', '1'],
  ])('reads %j as its region', (entry, geoid) => {
    const subset = comparisonSubset(regions, [entry], 'region', ACS);
    expect(geoids(subset.rows)).toEqual([geoid]);
    expect(subset.unmatched).toEqual([]);
  });

  it('reads a division the same way, and half a name as none', () => {
    const subset = comparisonSubset(divisions, ['South Atlantic', 'South'], 'division', ACS);
    expect(geoids(subset.rows)).toEqual(['5']);
    expect(subset.unmatched).toEqual(['South']);
  });

  it('adds the word at no other level', () => {
    expect(inCounties('King, WA').unmatched).toEqual(['King, WA']);
  });
});
