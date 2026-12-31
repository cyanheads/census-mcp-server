/**
 * @fileoverview The territory-coverage table, tabled once at its own seam: which of the Island Area
 * and Puerto Rico state codes each registered dataset vintage publishes values for, and the notices
 * built from it. The data tools' and the resolver's tests prove only the wiring.
 * @module tests/tools/territory-coverage.test
 */

import { describe, expect, it } from 'vitest';
import { readGeoids } from '@/mcp-server/tools/geoid-layout.js';
import {
  describeIslandArea,
  describeTerritoryGap,
  explainTerritoryMisses,
  oneAreaExamples,
  stateNamedByEntry,
  statesNamedBy,
  territoryCoverage,
} from '@/mcp-server/tools/territory-coverage.js';
import { DATASET_AVAILABLE_YEARS } from '@/services/variable-cache/variable-cache-service.js';

const ISLAND_AREAS = ['60', '66', '69', '78'];
const ALL = ['60', '66', '69', '72', '78'];

/**
 * The vintages whose `for=state:*` listing, swept on 2026-12-03 (pep/charv 2025 on 2026-12-16),
 * holds more or less than Puerto Rico alone, with the listed codes that answered a measure with
 * nulls or no row. Every vintage not named here listed Puerto Rico (72) alone, with values.
 */
const EXCEPTIONS: Record<string, { listed: string[]; withoutValues: string[] }> = {
  'acs/acs5/subject 2011': { listed: ALL, withoutValues: ISLAND_AREAS },
  'acs/acs1/spp 2016': { listed: ALL, withoutValues: ALL },
  'acs/acs1/spp 2017': { listed: ALL, withoutValues: ALL },
  'geoinfo 2020': { listed: ALL, withoutValues: [] },
  'geoinfo 2022': { listed: ALL, withoutValues: [] },
};
const exceptionFor = (dataset: string, year: number) => {
  // Read from the files on 2026-12-31. Only business applications has states, Puerto Rico with them.
  if (dataset.startsWith('eits/') && dataset !== 'eits/bfs')
    return { listed: [], withoutValues: [] };
  if (
    dataset === 'pep/subcounty' ||
    (dataset === 'pep/components' && year === 2025) ||
    dataset === 'timeseries/bds'
  )
    return { listed: [], withoutValues: [] };
  if (dataset === 'bps')
    return {
      listed: [
        // Read from every annual state file, 1980 to 2025, on 2026-12-31.
        ...(year === 2025 ? ['60'] : []),
        ...(year < 1998 || [2012, 2013, 2017, 2020, 2026].includes(year) ? [] : ['72']),
        ...(year < 2007 || year === 2026 ? [] : ['78']),
      ],
      withoutValues: [],
    };
  const exception = EXCEPTIONS[`${dataset} ${year}`];
  if (exception) return exception;
  if (dataset === 'cbp') return { listed: ALL, withoutValues: [] };
  if (
    dataset === 'timeseries/poverty/saipe' ||
    dataset === 'timeseries/healthins/sahie' ||
    (dataset === 'timeseries/poverty/saipe/schdist' && year === 1999) ||
    (dataset === 'timeseries/qwi/sa' && year < 2010)
  )
    return { listed: [], withoutValues: [] };
  if (['ecnbasic', 'nonemp', 'abscs', 'absnesd'].includes(dataset))
    return { listed: [], withoutValues: [] };
  // acs/acs1/spp lists Puerto Rico in every vintage and answers it with nulls or no row.
  if (dataset === 'acs/acs1/spp') return { listed: ['72'], withoutValues: ['72'] };
  // Each 2020 Island Areas file answers `for=state:*` with its own area alone.
  const [, area] = dataset.match(/^dec\/(?:dp|dhc)(gu|vi|as|mp)$/) ?? [];
  if (area)
    return { listed: [{ gu: '66', vi: '78', as: '60', mp: '69' }[area] ?? ''], withoutValues: [] };
  return { listed: ['72'], withoutValues: [] };
};

const REGISTERED = Object.entries(DATASET_AVAILABLE_YEARS).flatMap(([dataset, years]) =>
  years.map((year) => [dataset, year] as const),
);

describe('territoryCoverage — the table', () => {
  it('has an entry for every vintage the dataset registry lists', () => {
    const missing = REGISTERED.filter(
      ([dataset, year]) => territoryCoverage({ dataset, year }) === undefined,
    ).map(([dataset, year]) => `${dataset} ${year}`);
    expect(missing).toEqual([]);
  });

  it('has no entry for a vintage nobody measured, so a new registry year fails the check above', () => {
    expect(territoryCoverage({ dataset: 'acs/acs5', year: 2030 })).toBeUndefined();
    expect(territoryCoverage({ dataset: 'cbp', year: 2011 })).toBeUndefined();
    expect(territoryCoverage({ dataset: 'acs/acs1', year: 2020 })).toBeUndefined();
    expect(territoryCoverage({ dataset: 'not/a/dataset', year: 2024 })).toBeUndefined();
  });

  it.each(REGISTERED)(
    'records what %s %i lists, and which listed codes carry no values',
    (dataset, year) => {
      const coverage = territoryCoverage({ dataset, year });
      const expected = exceptionFor(dataset, year);
      expect([...(coverage?.listed ?? [])].sort()).toEqual(expected.listed);
      expect([...(coverage?.withoutValues ?? [])].sort()).toEqual(expected.withoutValues);
    },
  );

  /**
   * Read on 2026-12-31 from every annual county file (1990–2025) and West region office file
   * (1980–2025). No file has a row for Guam (66) or the Northern Marianas (69).
   */
  const bpsCountyYears = { '60': [], '66': [], '69': [], '72': [1999, 2000], '78': [1999, 2000] };
  const from1980 = (last: number) => Array.from({ length: last - 1979 }, (_, i) => 1980 + i);
  const bpsPlaceYears = {
    '60': [],
    '66': [],
    '69': [],
    '72': from1980(2002),
    '78': [...from1980(2003), 2022],
  };
  it.each([
    ['county', 1990, bpsCountyYears],
    ['place', 1980, bpsPlaceYears],
  ] as const)(
    'records the years bps carries each territory at %s (#199)',
    (level, first, years) => {
      for (const code of ALL) {
        const published = from1980(2025).filter(
          (year) =>
            year >= first &&
            territoryCoverage({ dataset: 'bps', year }, level)?.listed.some((c) => c === code),
        );
        expect([code, published]).toEqual([code, years[code as keyof typeof years]]);
      }
    },
  );

  it('answers every other dataset by its state listing where no level was measured (#199)', () => {
    for (const [dataset, year] of REGISTERED) {
      if (['bps', 'cbp', 'geoinfo'].includes(dataset)) continue;
      for (const level of ['county', 'place', 'tract'])
        expect(territoryCoverage({ dataset, year }, level)).toBe(
          territoryCoverage({ dataset, year }),
        );
    }
  });

  /** Listed on 2026-12-31 with a measure at each level under the five codes. */
  it.each([
    ['geoinfo', 2020, 'county', ALL],
    ['geoinfo', 2020, 'county subdivision', ALL],
    ['geoinfo', 2020, 'place', ALL],
    ['geoinfo', 2020, 'tract', ALL],
    ['geoinfo', 2020, 'block group', ALL],
    ['geoinfo', 2020, 'congressional district', ['72']],
    ['geoinfo', 2020, 'state legislative district (upper chamber)', ['72']],
    ['geoinfo', 2020, 'state legislative district (lower chamber)', ['72']],
    ['geoinfo', 2020, 'school district (unified)', ['72']],
    ['geoinfo', 2020, 'public use microdata area', ['72']],
    ['geoinfo', 2022, 'county', ALL],
    ['geoinfo', 2022, 'county subdivision', ['72']],
    ['geoinfo', 2022, 'place', ['72']],
    ['geoinfo', 2022, 'tract', ['72']],
    ['geoinfo', 2022, 'block group', ['72']],
    ['geoinfo', 2022, 'congressional district', ['72']],
    ['geoinfo', 2022, 'school district (unified)', ['72']],
    ['geoinfo', 2025, 'tract', ['72']],
    ['cbp', 2012, 'county', ALL],
    ['cbp', 2023, 'county', ALL],
    ['cbp', 2014, 'congressional district', []],
    ['cbp', 2015, 'congressional district', ['72']],
    ['cbp', 2023, 'congressional district', ['72']],
  ])('records what %s %i lists at %s (#199)', (dataset, year, level, listed) => {
    expect([...(territoryCoverage({ dataset, year }, level)?.listed ?? [])].sort()).toEqual(listed);
  });
});

describe('describeIslandArea — the resolver notice', () => {
  it.each([
    [
      '60',
      'American Samoa (state 60)',
      'bps 2025 (building permits), dec/dpas (2020 population and housing profile), dec/dhcas (2020 population and housing tables)',
    ],
    [
      '66',
      'Guam (state 66)',
      'dec/dpgu (2020 population and housing profile), dec/dhcgu (2020 population and housing tables)',
    ],
    [
      '69',
      'The Commonwealth of the Northern Mariana Islands (state 69)',
      'dec/dpmp (2020 population and housing profile), dec/dhcmp (2020 population and housing tables)',
    ],
    [
      '78',
      'The United States Virgin Islands (state 78)',
      'bps 1980-2003, 2007-2025 (building permits), dec/dpvi (2020 population and housing profile), dec/dhcvi (2020 population and housing tables)',
    ],
  ])('names where %s has values', (code, label, own) => {
    expect(describeIslandArea(code)).toBe(
      `${label} is an Island Area: of the datasets here, only ${own}, cbp, and geoinfo 2020 and 2022 (land and water area) publish values for it.`,
    );
  });

  it.each([['72'], ['53'], ['11'], ['02'], ['15'], ['6'], ['660'], [''], [undefined]])(
    'carries none for %s',
    (code) => {
      expect(describeIslandArea(code)).toBeUndefined();
    },
  );
});

describe('describeTerritoryGap — the data tools notice', () => {
  const whereWith = (own: string) =>
    `of the datasets here, only ${own}, cbp, and geoinfo 2020 and 2022 (land and water area) publish values for`;
  const files = (area: string) =>
    `dec/dp${area} (2020 population and housing profile), dec/dhc${area} (2020 population and housing tables)`;
  const GUAM_WHERE = whereWith(files('gu'));
  const PR_WHERE =
    'every dataset here but acs/acs1/spp, pep/subcounty, pep/components 2025, bps 2012-2013, 2017, 2020, 2026 (building permits), eits/resconst, eits/ressales, eits/marts, eits/hv, ecnbasic, nonemp, abscs, absnesd, timeseries/poverty/saipe, timeseries/poverty/saipe/schdist 1999, timeseries/healthins/sahie, timeseries/bds, and timeseries/qwi/sa 1990-2009 publishes values for';

  it('names one Island Area the vintage does not publish', () => {
    expect(describeTerritoryGap({ dataset: 'acs/acs5', year: 2024 }, 'state', ['66'])).toEqual({
      codes: ['66'],
      text: `acs/acs5 (2024) publishes no values for Guam (state 66): ${GUAM_WHERE} it.`,
    });
  });

  it('gives each Island Area its own sentence, naming its own files', () => {
    expect(
      describeTerritoryGap({ dataset: 'acs/acs1', year: 2025 }, 'state', ['78', '60', '66', '69']),
    ).toEqual({
      codes: ['60', '66', '69', '78'],
      text: `acs/acs1 (2025) publishes no values for American Samoa (state 60): ${whereWith(`bps 2025 (building permits), ${files('as')}`)} it. acs/acs1 (2025) publishes no values for Guam (state 66): ${GUAM_WHERE} it. acs/acs1 (2025) publishes no values for the Commonwealth of the Northern Mariana Islands (state 69): ${whereWith(files('mp'))} it. acs/acs1 (2025) publishes no values for the United States Virgin Islands (state 78): ${whereWith(`bps 1980-2003, 2007-2025 (building permits), ${files('vi')}`)} it.`,
    });
  });

  it('leaves the 50 states, DC, and repeated codes out of the codes it explains', () => {
    expect(
      describeTerritoryGap({ dataset: 'acs/acs5', year: 2024 }, 'county', [
        '53',
        '66',
        '11',
        '66',
        '99',
      ]),
    ).toEqual({
      codes: ['66'],
      text: `acs/acs5 (2024) publishes no values for Guam (state 66): ${GUAM_WHERE} it.`,
    });
  });

  it.each([
    ['ecnbasic', 2022],
    ['nonemp', 2024],
    ['abscs', 2024],
    ['absnesd', 2018],
    ['acs/acs1/spp', 2019],
  ])('names Puerto Rico where %s %i publishes no values for it', (dataset, year) => {
    expect(describeTerritoryGap({ dataset, year }, 'state', ['72'])).toEqual({
      codes: ['72'],
      text: `${dataset} (${year}) publishes no values for Puerto Rico (state 72): ${PR_WHERE} it.`,
    });
  });

  it('gives Puerto Rico and an Island Area each their own sentence', () => {
    expect(
      describeTerritoryGap({ dataset: 'ecnbasic', year: 2022 }, 'state', ['72', '66']),
    ).toEqual({
      codes: ['66', '72'],
      text: `ecnbasic (2022) publishes no values for Guam (state 66): ${GUAM_WHERE} it. ecnbasic (2022) publishes no values for Puerto Rico (state 72): ${PR_WHERE} it.`,
    });
  });

  it('names a listed Island Area whose every value is null', () => {
    expect(
      describeTerritoryGap({ dataset: 'acs/acs5/subject', year: 2011 }, 'state', ['66', '72']),
    ).toEqual({
      codes: ['66'],
      text: `acs/acs5/subject (2011) publishes no values for Guam (state 66): ${GUAM_WHERE} it.`,
    });
  });

  it.each([
    [{ dataset: 'cbp', year: 2023 }, 'state', ALL],
    [{ dataset: 'cbp', year: 2023 }, 'county', ALL],
    [{ dataset: 'geoinfo', year: 2022 }, 'state', ['66']],
    [{ dataset: 'geoinfo', year: 2022 }, 'county', ALL],
    [{ dataset: 'geoinfo', year: 2020 }, 'state', ISLAND_AREAS],
    [{ dataset: 'geoinfo', year: 2020 }, 'tract', ALL],
    [{ dataset: 'acs/acs5', year: 2024 }, 'state', ['72', '53']],
    [{ dataset: 'acs/acs5', year: 2024 }, 'county', []],
    [{ dataset: 'acs/acs5', year: 2030 }, 'state', ['66']],
    // A level nobody measured reads as the state listing, so nothing is claimed about it.
    [{ dataset: 'geoinfo', year: 2022 }, 'urban area', ['66']],
    [{ dataset: 'bps', year: 2002 }, 'place', ['72', '78']],
    [{ dataset: 'bps', year: 2022 }, 'place', ['78']],
    [{ dataset: 'bps', year: 2000 }, 'county', ['72', '78']],
    [{ dataset: 'bps', year: 2024 }, 'place', ['53', '99']],
  ])('explains nothing for %o at %s %o', (vintage, level, codes) => {
    expect(describeTerritoryGap(vintage, level, codes)).toBeUndefined();
  });

  it('names geoinfo by its publishing years where only some publish the Island Areas', () => {
    expect(describeTerritoryGap({ dataset: 'geoinfo', year: 2021 }, 'tract', ['69'])?.text).toBe(
      `geoinfo (2021) publishes no values for the Commonwealth of the Northern Mariana Islands (state 69): ${whereWith(files('mp'))} it.`,
    );
  });

  it.each([
    [
      'bps',
      2024,
      'place',
      ['72'],
      'bps (2024) publishes a state total but no permit office rows for Puerto Rico (state 72): use geography_level "state".',
    ],
    [
      'bps',
      2024,
      'county',
      ['78', '72'],
      'bps (2024) publishes a state total but no county rows for Puerto Rico (state 72) and the United States Virgin Islands (state 78): use geography_level "state".',
    ],
    [
      'bps',
      1995,
      'county',
      ['72'],
      'bps (1995) publishes permit office rows but no county rows for Puerto Rico (state 72): use geography_level "place".',
    ],
    [
      'bps',
      2001,
      'county',
      ['72'],
      'bps (2001) publishes state and permit office rows but no county rows for Puerto Rico (state 72): use geography_level "state" or "place".',
    ],
    [
      'bps',
      2003,
      'county',
      ['78'],
      'bps (2003) publishes permit office rows but no county rows for the United States Virgin Islands (state 78): use geography_level "place".',
    ],
    [
      'bps',
      1995,
      'state',
      ['72', '78'],
      'bps (1995) publishes permit office rows but no state total for Puerto Rico (state 72) and the United States Virgin Islands (state 78): use geography_level "place".',
    ],
    [
      'cbp',
      2023,
      'congressional district',
      ['66'],
      'cbp (2023) publishes a state total but no congressional district rows for Guam (state 66): use geography_level "state".',
    ],
    [
      'cbp',
      2014,
      'congressional district',
      ['72'],
      'cbp (2014) publishes a state total but no congressional district rows for Puerto Rico (state 72): use geography_level "state", or years 2015-2023 for congressional district rows.',
    ],
    [
      'geoinfo',
      2022,
      'tract',
      ['66'],
      'geoinfo (2022) publishes state and county rows but no tract rows for Guam (state 66): use geography_level "state" or "county", or year 2020 for tract rows.',
    ],
    [
      'geoinfo',
      2020,
      'congressional district',
      ['60'],
      'geoinfo (2020) publishes state, county, county subdivision, place, tract, and block group rows but no congressional district rows for American Samoa (state 60): use geography_level "state", "county", "county subdivision", "place", "tract", or "block group".',
    ],
  ] as const)(
    'points %s %i at %s to the levels that carry %o (#199)',
    (dataset, year, level, codes, text) => {
      expect(describeTerritoryGap({ dataset, year }, level, codes)).toEqual({
        codes: [...codes].sort(),
        text,
      });
    },
  );

  it('gives a code the vintage leaves out altogether its own sentence below the state (#199)', () => {
    expect(describeTerritoryGap({ dataset: 'bps', year: 2024 }, 'place', ['72', '66'])).toEqual({
      codes: ['66', '72'],
      text: `bps (2024) publishes no values for Guam (state 66): ${GUAM_WHERE} it. bps (2024) publishes a state total but no permit office rows for Puerto Rico (state 72): use geography_level "state".`,
    });
    expect(describeTerritoryGap({ dataset: 'bps', year: 2012 }, 'place', ['72'])?.text).toBe(
      `bps (2012) publishes no values for Puerto Rico (state 72): ${PR_WHERE} it.`,
    );
  });

  it.each([
    ['dec/dpgu', 'Guam (state 66)'],
    ['dec/dhcvi', 'the United States Virgin Islands (state 78)'],
    ['dec/dpas', 'American Samoa (state 60)'],
    ['dec/dhcmp', 'the Commonwealth of the Northern Mariana Islands (state 69)'],
  ])('says %s covers one area for a state outside it (#210)', (dataset, area) => {
    expect(describeTerritoryGap({ dataset, year: 2020 }, 'county', ['53'])).toEqual({
      codes: ['53'],
      text: `${dataset} (2020) covers only ${area}, so it has no rows for state 53. census_list_datasets lists the datasets that cover the states.`,
    });
  });

  it('names where another territory is on a one-area file, beside the states outside it (#210)', () => {
    const dpgu = { dataset: 'dec/dpgu', year: 2020 };
    const VI = `dec/dpgu (2020) publishes no values for the United States Virgin Islands (state 78): ${whereWith(`bps 1980-2003, 2007-2025 (building permits), ${files('vi')}`)} it.`;
    expect(describeTerritoryGap(dpgu, 'state', ['78'])).toEqual({ codes: ['78'], text: VI });
    expect(describeTerritoryGap(dpgu, 'state', ['78', '53', '66', '06'])).toEqual({
      codes: ['06', '53', '78'],
      text: `dec/dpgu (2020) covers only Guam (state 66), so it has no rows for states 06 or 53. census_list_datasets lists the datasets that cover the states. ${VI}`,
    });
    // Its own area, and a code of another width, keep the caller's other guidance.
    expect(describeTerritoryGap(dpgu, 'county', ['66', '6', '066', '*'])).toBeUndefined();
  });

  it('keeps the one-area files out of what other areas are told (#210)', () => {
    const text = describeTerritoryGap({ dataset: 'nonemp', year: 2024 }, 'state', ALL)?.text ?? '';
    const sentences = text.split(/(?<=it\.) /);
    expect(sentences).toHaveLength(5);
    for (const [i, area] of ['as', 'gu', 'mp', undefined, 'vi'].entries()) {
      const named = [...(sentences[i] ?? '').matchAll(/dec\/(?:dp|dhc)(gu|vi|as|mp)/g)];
      expect(named.map((match) => match[1])).toEqual(area ? [area, area] : []);
    }
  });
});

describe('oneAreaExamples — example codes on a one-area file (#210)', () => {
  it.each([
    ['dec/dpgu', '66 (Guam)', '010 (Guam)', '950100'],
    ['dec/dhcvi', '78 (United States Virgin Islands)', '010 (St. Croix Island)', '970100'],
    ['dec/dpas', '60 (American Samoa)', '010 (Eastern District)', '950100'],
    [
      'dec/dhcmp',
      '69 (Commonwealth of the Northern Mariana Islands)',
      '110 (Saipan Municipality)',
      '000200',
    ],
  ])('uses %s codes', (dataset, state, county, tract) => {
    expect(oneAreaExamples({ dataset, year: 2020 })).toEqual(
      new Map([
        ['state', state],
        ['county', county],
        ['tract', tract],
      ]),
    );
  });

  it('has none where a vintage covers the states', () => {
    expect(oneAreaExamples({ dataset: 'dec/dp', year: 2020 })).toBeUndefined();
    expect(oneAreaExamples({ dataset: 'nonemp', year: 2024 })).toBeUndefined();
    expect(oneAreaExamples({ dataset: 'dec/dpgu', year: 2010 })).toBeUndefined();
  });
});

describe('explainTerritoryMisses — which misses the table explains', () => {
  const vintage = { dataset: 'acs/acs5', year: 2024 };
  const stateOf = (entry: string) => (entry.length >= 2 ? entry.slice(0, 2) : undefined);

  it('leaves nothing unexplained when every item names an unpublished territory', () => {
    expect(explainTerritoryMisses(vintage, 'county', ['66010', '66'], stateOf)).toEqual({
      text: describeTerritoryGap(vintage, 'county', ['66'])?.text,
      unexplained: [],
    });
  });

  it('keeps the items in a published state, or naming none, in input order', () => {
    expect(
      explainTerritoryMisses(vintage, 'county', ['99', '66', '7', '53033'], stateOf)?.unexplained,
    ).toEqual(['99', '7', '53033']);
  });

  it('explains nothing — so the caller keeps its own guidance — when no item is explained', () => {
    const cbp = { dataset: 'cbp', year: 2023 };
    expect(
      explainTerritoryMisses(vintage, 'county', ['99', '53033', '7'], stateOf),
    ).toBeUndefined();
    expect(explainTerritoryMisses(vintage, 'county', [], stateOf)).toBeUndefined();
    expect(explainTerritoryMisses(cbp, 'county', ['66'], stateOf)).toBeUndefined();
  });

  it('explains an item by the level asked, not the state listing (#199)', () => {
    const bps = { dataset: 'bps', year: 2024 };
    expect(explainTerritoryMisses(bps, 'state', ['72', '99'], stateOf)).toBeUndefined();
    expect(explainTerritoryMisses(bps, 'county', ['72127', '53999'], stateOf)?.unexplained).toEqual(
      ['53999'],
    );
  });
});

describe('stateNamedByEntry — the state a comparison entry names', () => {
  const bps = { dataset: 'bps', year: 2024 };
  it.each([
    ['state', '72', '72'],
    ['state', 'Puerto Rico', '72'],
    ['state', 'nowhere', 'nowhere'],
    ['county', '72127', '72'],
    ['county', 'Ponce Municipio, PR', '72'],
    ['county', 'Ponce Municipio, Puerto Rico', '72'],
    ['tract', 'Census Tract 9501; Eastern District; American Samoa', '60'],
    ['place', '7276770', '72'],
    ['place', '72001000', '72'],
    ['county', '127', undefined],
    ['county', 'District VI', undefined],
    ['county', 'Springfield, XX', undefined],
    // An area that can span states is not read for one.
    ['metropolitan statistical area/micropolitan statistical area', 'San Juan, PR', undefined],
  ])('at %s, reads %s as %s', (level, entry, state) => {
    expect(stateNamedByEntry(level, entry, bps)).toBe(state);
  });
});

describe('statesNamedBy — the states a geography_fips reading names', () => {
  const vintage = { dataset: 'acs/acs5', year: 2024 };
  const scope = (state?: string) => ({ state, county: undefined, tract: undefined });

  it('reads each code at the state level', () => {
    expect(statesNamedBy('state', readGeoids('state', '66, 99,53', scope(), vintage))).toEqual([
      '66',
      '99',
      '53',
    ]);
  });

  it('reads the concrete parent below it, given or filled from GEOIDs', () => {
    expect(statesNamedBy('county', readGeoids('county', '010', scope('66'), vintage))).toEqual([
      '66',
    ]);
    expect(statesNamedBy('county', readGeoids('county', '66010', scope(), vintage))).toEqual([
      '66',
    ]);
    expect(statesNamedBy('tract', readGeoids('tract', '66010950100', scope(), vintage))).toEqual([
      '66',
    ]);
  });

  it('adds the state of a GEOID sent as written because it names another parent', () => {
    expect(
      statesNamedBy('county', readGeoids('county', '033,66010', scope('53'), vintage)),
    ).toEqual(['53', '66']);
  });

  it('names no state for a "*" parent or none at all', () => {
    expect(statesNamedBy('county', readGeoids('county', '*', scope('*'), vintage))).toEqual([]);
    expect(
      statesNamedBy(
        'metropolitan statistical area/micropolitan statistical area',
        readGeoids(
          'metropolitan statistical area/micropolitan statistical area',
          '42660',
          scope(),
          vintage,
        ),
      ),
    ).toEqual([]);
  });

  it('extracts states from cross-state full GEOIDs with omitted or wildcard state (#162)', () => {
    expect(statesNamedBy('county', readGeoids('county', '39049,60010', scope(), vintage))).toEqual([
      '39',
      '60',
    ]);
    expect(
      statesNamedBy('county', readGeoids('county', '60010,66010', scope('*'), vintage)),
    ).toEqual(['60', '66']);
    expect(statesNamedBy('county', readGeoids('county', '60010', scope('*'), vintage))).toEqual([
      '60',
    ]);
  });

  it('extracts states from dec/pl 2000 short cross-state tract GEOIDs (#162)', () => {
    const pl2000 = { dataset: 'dec/pl', year: 2000 };
    expect(
      statesNamedBy('tract', readGeoids('tract', '660109501,530330071', scope(), pl2000), pl2000),
    ).toEqual(['66', '53']);
  });
});
