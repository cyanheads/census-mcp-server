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
  if (
    dataset === 'pep/subcounty' ||
    (dataset === 'pep/components' && year === 2025) ||
    dataset === 'timeseries/bds'
  )
    return { listed: [], withoutValues: [] };
  if (dataset === 'bps')
    return {
      listed: [
        ...(year === 2025 ? ['60'] : []),
        ...([2012, 2013, 2017, 2020, 2026].includes(year) ? [] : ['72']),
        ...([2004, 2005, 2006, 2026].includes(year) ? [] : ['78']),
      ],
      withoutValues: [],
    };
  const exception = EXCEPTIONS[`${dataset} ${year}`];
  if (exception) return exception;
  if (dataset === 'cbp') return { listed: ALL, withoutValues: [] };
  if (
    dataset === 'timeseries/poverty/saipe' ||
    dataset === 'timeseries/healthins/sahie' ||
    (dataset === 'timeseries/poverty/saipe/schdist' && year === 1999)
  )
    return { listed: [], withoutValues: [] };
  if (dataset === 'ecnbasic' || dataset === 'nonemp') return { listed: [], withoutValues: [] };
  // acs/acs1/spp lists Puerto Rico in every vintage and answers it with nulls or no row.
  if (dataset === 'acs/acs1/spp') return { listed: ['72'], withoutValues: ['72'] };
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
});

describe('describeIslandArea — the resolver notice', () => {
  it.each([
    ['60', 'American Samoa (state 60)'],
    ['66', 'Guam (state 66)'],
    ['69', 'The Commonwealth of the Northern Mariana Islands (state 69)'],
    ['78', 'The United States Virgin Islands (state 78)'],
  ])('names where %s has values', (code, label) => {
    const permits =
      code === '60'
        ? 'bps 2025 (building permits), cbp,'
        : code === '78'
          ? 'bps 1980-2003, 2007-2025 (building permits), cbp,'
          : 'cbp';
    expect(describeIslandArea(code)).toBe(
      `${label} is an Island Area: of the datasets here, only ${permits} and geoinfo 2020 and 2022 (land and water area) publish values for it.`,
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
  const GUAM_WHERE =
    'of the datasets here, only cbp and geoinfo 2020 and 2022 (land and water area) publish values for';
  const PR_WHERE =
    'every dataset here but acs/acs1/spp, pep/subcounty, pep/components 2025, bps 2012-2013, 2017, 2020, 2026 (building permits), ecnbasic, nonemp, timeseries/poverty/saipe, timeseries/poverty/saipe/schdist 1999, timeseries/healthins/sahie, and timeseries/bds publishes values for';

  it('names one Island Area the vintage does not publish', () => {
    expect(describeTerritoryGap({ dataset: 'acs/acs5', year: 2024 }, ['66'])).toEqual({
      codes: ['66'],
      text: `acs/acs5 (2024) publishes no values for Guam (state 66): ${GUAM_WHERE} it.`,
    });
  });

  it('joins Island Areas whose values sit in the same datasets into one sentence', () => {
    expect(
      describeTerritoryGap({ dataset: 'acs/acs1', year: 2025 }, ['78', '60', '66', '69']),
    ).toEqual({
      codes: ['60', '66', '69', '78'],
      text: `acs/acs1 (2025) publishes no values for American Samoa (state 60): of the datasets here, only bps 2025 (building permits), cbp, and geoinfo 2020 and 2022 (land and water area) publish values for it. acs/acs1 (2025) publishes no values for Guam (state 66) or the Commonwealth of the Northern Mariana Islands (state 69): ${GUAM_WHERE} them. acs/acs1 (2025) publishes no values for the United States Virgin Islands (state 78): of the datasets here, only bps 1980-2003, 2007-2025 (building permits), cbp, and geoinfo 2020 and 2022 (land and water area) publish values for it.`,
    });
  });

  it('leaves the 50 states, DC, and repeated codes out of the codes it explains', () => {
    expect(
      describeTerritoryGap({ dataset: 'acs/acs5', year: 2024 }, ['53', '66', '11', '66', '99']),
    ).toEqual({
      codes: ['66'],
      text: `acs/acs5 (2024) publishes no values for Guam (state 66): ${GUAM_WHERE} it.`,
    });
  });

  it.each([
    ['ecnbasic', 2022],
    ['nonemp', 2024],
    ['acs/acs1/spp', 2019],
  ])('names Puerto Rico where %s %i publishes no values for it', (dataset, year) => {
    expect(describeTerritoryGap({ dataset, year }, ['72'])).toEqual({
      codes: ['72'],
      text: `${dataset} (${year}) publishes no values for Puerto Rico (state 72): ${PR_WHERE} it.`,
    });
  });

  it('gives Puerto Rico and an Island Area each their own sentence', () => {
    expect(describeTerritoryGap({ dataset: 'ecnbasic', year: 2022 }, ['72', '66'])).toEqual({
      codes: ['66', '72'],
      text: `ecnbasic (2022) publishes no values for Guam (state 66): ${GUAM_WHERE} it. ecnbasic (2022) publishes no values for Puerto Rico (state 72): ${PR_WHERE} it.`,
    });
  });

  it('names a listed Island Area whose every value is null', () => {
    expect(describeTerritoryGap({ dataset: 'acs/acs5/subject', year: 2011 }, ['66', '72'])).toEqual(
      {
        codes: ['66'],
        text: `acs/acs5/subject (2011) publishes no values for Guam (state 66): ${GUAM_WHERE} it.`,
      },
    );
  });

  it.each([
    [{ dataset: 'cbp', year: 2023 }, ALL],
    [{ dataset: 'geoinfo', year: 2022 }, ['66']],
    [{ dataset: 'geoinfo', year: 2020 }, ISLAND_AREAS],
    [{ dataset: 'acs/acs5', year: 2024 }, ['72', '53']],
    [{ dataset: 'acs/acs5', year: 2024 }, []],
    [{ dataset: 'acs/acs5', year: 2030 }, ['66']],
  ])('explains nothing for %o at %o', (vintage, codes) => {
    expect(describeTerritoryGap(vintage, codes)).toBeUndefined();
  });

  it('names geoinfo by its publishing years where only some publish the Island Areas', () => {
    expect(describeTerritoryGap({ dataset: 'geoinfo', year: 2021 }, ['69'])?.text).toBe(
      `geoinfo (2021) publishes no values for the Commonwealth of the Northern Mariana Islands (state 69): ${GUAM_WHERE} it.`,
    );
  });
});

describe('explainTerritoryMisses — which misses the table explains', () => {
  const vintage = { dataset: 'acs/acs5', year: 2024 };
  const stateOf = (entry: string) => (entry.length >= 2 ? entry.slice(0, 2) : undefined);

  it('leaves nothing unexplained when every item names an unpublished territory', () => {
    expect(explainTerritoryMisses(vintage, ['66010', '66'], stateOf)).toEqual({
      text: describeTerritoryGap(vintage, ['66'])?.text,
      unexplained: [],
    });
  });

  it('keeps the items in a published state, or naming none, in input order', () => {
    expect(
      explainTerritoryMisses(vintage, ['99', '66', '7', '53033'], stateOf)?.unexplained,
    ).toEqual(['99', '7', '53033']);
  });

  it('explains nothing — so the caller keeps its own guidance — when no item is explained', () => {
    expect(explainTerritoryMisses(vintage, ['99', '53033', '7'], stateOf)).toBeUndefined();
    expect(explainTerritoryMisses(vintage, [], stateOf)).toBeUndefined();
    expect(explainTerritoryMisses({ dataset: 'cbp', year: 2023 }, ['66'], stateOf)).toBeUndefined();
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
