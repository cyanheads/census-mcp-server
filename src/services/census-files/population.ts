/**
 * @fileoverview Population Estimates Program release layouts and whole-geography selection.
 * @module services/census-files/population
 */
import type { CensusVariable } from '@/services/variable-cache/types.js';
import { type FileRow, fieldAt, invalidFile, measure } from './file-row.js';
import { CBSA } from './permits.js';

/** The release year selects a file. Estimate years are columns within that file. */
export const POPULATION_FILES = {
  'pep/subcounty': new Map([
    [2010, '2000-2010/intercensal/cities/sub-est00int.csv'],
    [2020, '2010-2020/intercensal/cities/sub-est2020int.csv'],
    [2025, '2020-2025/cities/totals/sub-est2025.csv'],
  ]),
  'pep/components': new Map([
    [2025, '2020-2025/counties/totals/co-est2025-alldata.csv'],
    [2026, '2020-2026/state/totals/NST-EST2026-ALLDATA.csv'],
  ]),
} as const;
type PopulationDataset = keyof typeof POPULATION_FILES;

export function isPopulationDataset(dataset: string): dataset is PopulationDataset {
  return Object.hasOwn(POPULATION_FILES, dataset);
}

/** The 2025 CBSA release is separate from the county and state file. */
export function populationPath(dataset: PopulationDataset, year: number, level: string): string {
  if (level === CBSA && year === 2025 && dataset === 'pep/components')
    return '2020-2025/metro/totals/cbsa-est2025-alldata.csv';
  const path = POPULATION_FILES[dataset].get(year);
  if (!path) throw invalidFile();
  return path;
}

/** The July estimates in one release. The 2020 intercensal series ends at the April census. */
function julyEstimates(release: number) {
  return { first: release < 2025 ? release - 10 : 2020, last: release === 2020 ? 2019 : release };
}

/** A caller can mistake a release for an estimate year, so say which years each release holds. */
export function releaseCoverage(dataset: string): string {
  if (!isPopulationDataset(dataset)) return '';
  const spans = [...POPULATION_FILES[dataset].keys()].map((release) => {
    const { first, last } = julyEstimates(release);
    return `${release} covers ${first}–${last}`;
  });
  return `Each year names a release: ${spans.join(', ')}. Column names carry the estimate year, such as POPESTIMATE2022.`;
}

const identifiers = {
  SUMLEV: 'Summary level',
  STATE: 'State FIPS code',
  COUNTY: 'County FIPS code',
  STNAME: 'State name',
};
const changes = [
  ['NPOPCHG', 'Population change'],
  ['BIRTHS', 'Births', 'RBIRTH'],
  ['DEATHS', 'Deaths', 'RDEATH'],
  ['NATURALCHG', 'Natural population change (births minus deaths)', 'RNATURALCHG'],
  ['INTERNATIONALMIG', 'Net international migration', 'RINTERNATIONALMIG'],
  ['DOMESTICMIG', 'Net domestic migration', 'RDOMESTICMIG'],
  ['NETMIG', 'Net migration', 'RNETMIG'],
  ['RESIDUAL', 'Residual population change'],
] as const;

/** Discovery spans a release. A data request must match the selected file exactly. */
export function populationVariables(
  dataset: PopulationDataset,
  release: number,
  level?: string,
): CensusVariable[] {
  const components = dataset === 'pep/components';
  const metro = level === CBSA;
  const split = components && release === 2025;
  const areas = {
    CBSA: 'Core based statistical area code',
    MDIV: 'Metropolitan division code',
    STCOU: 'State and county code',
    NAME: 'Geography name',
    LSAD: 'Legal/statistical area description',
  };
  const regions = { REGION: 'Census region', DIVISION: 'Census division' };
  const fields: Record<string, string> = !components
    ? {
        ...identifiers,
        PLACE: 'Place FIPS code',
        COUSUB: 'County subdivision FIPS code',
        ...(release !== 2010 && {
          CONCIT: 'Consolidated city code',
          PRIMGEO_FLAG: 'Primary geography flag',
          FUNCSTAT: 'Functional status',
        }),
        NAME: 'Geography name',
      }
    : metro
      ? areas
      : split
        ? { ...identifiers, ...regions, CTYNAME: 'County name', ...(level === undefined && areas) }
        : {
            SUMLEV: identifiers.SUMLEV,
            STATE: identifiers.STATE,
            ...regions,
            NAME: 'Geography name',
          };
  const variables: CensusVariable[] = Object.entries(fields).map(([code, label]) => ({
    code,
    label: split
      ? `${label} (${Object.hasOwn(areas, code) ? 'metro and micro areas' : 'states and counties'} only)`
      : label,
    predicateType: 'string',
    codeColumn: true,
  }));
  const add = (code: string, label: string, rate = false) => {
    variables.push({
      code,
      label:
        split && (rate || code.startsWith('GQ')) ? `${label} (states and counties only)` : label,
      predicateType: rate ? 'float' : 'int',
      concept: components
        ? 'Resident population and components of change'
        : release === 2025
          ? 'City, town and county subdivision population'
          : 'State, county, city, town and county subdivision population',
    });
  };
  const { first: base, last: lastJuly } = julyEstimates(release);
  add(`ESTIMATESBASE${base}`, `Resident population estimates base, April 1, ${base}`);
  if (release < 2025) add(`CENSUS${release}POP`, `Census population, April 1, ${release}`);
  if (components && !metro)
    add('GQESTIMATESBASE2020', 'Group quarters population estimates base, April 1, 2020');
  for (let year = base; year <= lastJuly; year++) {
    add(`POPESTIMATE${year}`, `Resident population estimate, July 1, ${year}`);
    if (!components) continue;
    if (!metro) add(`GQESTIMATES${year}`, `Group quarters population estimate, July 1, ${year}`);
    const interval =
      year === 2020 ? 'April 1 to July 1, 2020' : `July 1, ${year - 1} to July 1, ${year}`;
    for (const [prefix, label, rate] of changes) {
      add(prefix + year, `${label}, ${interval}`);
      if (!metro && rate && year > 2020)
        add(rate + year, `${label} rate per 1,000 residents, ${interval}`, true);
    }
  }
  return variables;
}

type Identity = Omit<FileRow, 'values'>;
type Field = (key: string) => string;

function areaIdentity(field: Field): Identity | undefined {
  const kind = field('LSAD');
  if (kind === 'County or equivalent' || kind === 'Metropolitan Division') return;
  const metro = kind === 'Metropolitan Statistical Area';
  const fips = field('CBSA');
  if (
    (!metro && kind !== 'Micropolitan Statistical Area') ||
    !/^\d{5}$/.test(fips) ||
    field('MDIV') ||
    field('STCOU')
  )
    throw invalidFile();
  return {
    level: CBSA,
    fips,
    geoid: fips,
    name: field('NAME'),
    record: {
      AREA_TYPE: {
        code: metro ? 'M1' : 'M2',
        label: metro ? 'Metropolitan statistical area' : 'Micropolitan statistical area',
      },
    },
  };
}

function summaryIdentity(
  field: Field,
  dataset: PopulationDataset,
  year: number,
): Identity | undefined {
  const summary = field('SUMLEV');
  const state = field('STATE');
  if (!/^\d{2}$/.test(state)) throw invalidFile();
  const record = {};
  if (year === 2026) {
    if (summary === '030') return;
    const name = field('NAME');
    if (summary === '040' && state !== '00')
      return { level: 'state', fips: state, geoid: state, name, record };
    if (state !== '00') throw invalidFile();
    if (summary === '010') return { level: 'us', fips: '1', geoid: '1', name, record };
    const fips = field('REGION');
    if (summary === '020' && /^[1-4]$/.test(fips))
      return { level: 'region', fips, geoid: fips, name, record };
    throw invalidFile();
  }
  const county = field('COUNTY');
  const stateName = field('STNAME');
  if (!/^\d{3}$/.test(county) || !stateName) throw invalidFile();
  const subcounty = dataset === 'pep/subcounty';
  if (!subcounty || year !== 2025) {
    if (summary === '040')
      return { level: 'state', fips: state, geoid: state, name: stateName, record };
    if (summary === '050') {
      const countyName = field(subcounty ? 'NAME' : 'CTYNAME');
      if (!countyName) throw invalidFile();
      return {
        level: 'county',
        fips: county,
        geoid: state + county,
        name: `${countyName}, ${stateName}`,
        record,
      };
    }
    if (!subcounty) throw invalidFile();
  }
  // County parts and consolidated city totals overlap the whole-place series.
  if (summary !== '162' && summary !== '061') return;
  const place = summary === '162';
  const fips = field(place ? 'PLACE' : 'COUSUB');
  if (!/^\d{5}$/.test(fips) || !field('NAME')) throw invalidFile();
  return {
    level: place ? 'place' : 'county subdivision',
    fips,
    geoid: state + (place ? '' : county) + fips,
    name: `${field('NAME')}, ${stateName}`,
    record,
  };
}

/** Decode every served level before caching by URL. Only the CBSA file is level-specific. */
export function parsePopulation(
  dataset: PopulationDataset,
  year: number,
  level: string,
  rows: string[][],
): FileRow[] {
  const header = rows.shift();
  const columns = new Map(
    populationVariables(dataset, year, level).map((v) => [
      year === 2026 ? v.code.replace('NPOPCHG', 'NPOPCHG_') : v.code,
      v,
    ]),
  );
  if (!header || new Set(header).size !== columns.size || header.length !== columns.size)
    throw invalidFile();
  const layout = header.map((key) => {
    const variable = columns.get(key);
    if (!variable) throw invalidFile();
    return variable;
  });
  const result: FileRow[] = [];
  for (const row of rows) {
    if (row.length !== header.length) throw invalidFile();
    const field = (key: string) => fieldAt(row, header.indexOf(key));
    const identity = level === CBSA ? areaIdentity(field) : summaryIdentity(field, dataset, year);
    if (!identity) continue;
    if (!identity.name) throw invalidFile();
    const values: FileRow['values'] = Object.create(null);
    for (const [i, { code, predicateType }] of layout.entries()) {
      const cell = fieldAt(row, i);
      values[code] = predicateType === 'string' ? cell : measure(cell, predicateType === 'float');
    }
    result.push({ ...identity, values });
  }
  return result;
}
