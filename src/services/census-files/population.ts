/**
 * @fileoverview Population Estimates Program national files for the 2025 release.
 * @module services/census-files/population
 */
import type { CensusVariable } from '@/services/variable-cache/types.js';
import { type FileRow, fieldAt, invalidFile, measure } from './file-row.js';

/** The release year selects a file. Estimate years are columns within that file. */
export const POPULATION_FILES = {
  'pep/subcounty': 'cities/totals/sub-est2025.csv',
  'pep/components': 'counties/totals/co-est2025-alldata.csv',
} as const;
type PopulationDataset = keyof typeof POPULATION_FILES;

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

/** The two Census record layouts share the resident population series. */
export function populationVariables(dataset: PopulationDataset): CensusVariable[] {
  const components = dataset === 'pep/components';
  const fields = components
    ? {
        ...identifiers,
        REGION: 'Census region',
        DIVISION: 'Census division',
        CTYNAME: 'County name',
      }
    : {
        ...identifiers,
        PLACE: 'Place FIPS code',
        COUSUB: 'County subdivision FIPS code',
        CONCIT: 'Consolidated city code',
        PRIMGEO_FLAG: 'Primary geography flag',
        FUNCSTAT: 'Functional status',
        NAME: 'Geography name',
      };
  const variables: CensusVariable[] = Object.entries(fields).map(([code, label]) => ({
    code,
    label,
    predicateType: 'string',
    codeColumn: true,
  }));
  const add = (code: string, label: string, rate = false) => {
    variables.push({
      code,
      label,
      predicateType: rate ? 'float' : 'int',
      concept: components
        ? 'Resident population and components of change'
        : 'City, town and county subdivision population',
    });
  };
  add('ESTIMATESBASE2020', 'Resident population estimates base, April 1, 2020');
  if (components)
    add('GQESTIMATESBASE2020', 'Group quarters population estimates base, April 1, 2020');
  for (let year = 2020; year <= 2025; year++) {
    add(`POPESTIMATE${year}`, `Resident population estimate, July 1, ${year}`);
    if (!components) continue;
    add(`GQESTIMATES${year}`, `Group quarters population estimate, July 1, ${year}`);
    const interval =
      year === 2020 ? 'April 1 to July 1, 2020' : `July 1, ${year - 1} to July 1, ${year}`;
    for (const [prefix, label, rate] of changes) {
      add(prefix + year, `${label}, ${interval}`);
      if (rate && year > 2020)
        add(rate + year, `${label} rate per 1,000 residents, ${interval}`, true);
    }
  }
  return variables;
}

const summaries = new Map([
  ['162', { level: 'place', fipsColumn: 'PLACE', nameColumn: 'NAME' }],
  ['061', { level: 'county subdivision', fipsColumn: 'COUSUB', nameColumn: 'NAME' }],
  ['040', { level: 'state', fipsColumn: 'STATE', nameColumn: 'STNAME' }],
  ['050', { level: 'county', fipsColumn: 'COUNTY', nameColumn: 'CTYNAME' }],
]);

/** Whole places and subdivisions only. A county part is not another place. */
export function parsePopulation(dataset: PopulationDataset, rows: string[][]): FileRow[] {
  const header = rows.shift();
  const columns = new Map(populationVariables(dataset).map((v) => [v.code, v.predicateType]));
  if (
    !header ||
    new Set(header).size !== columns.size ||
    header.length !== columns.size ||
    header.some((key) => !columns.has(key))
  )
    throw invalidFile();
  const result: FileRow[] = [];
  for (const row of rows) {
    if (row.length !== header.length) throw invalidFile();
    const field = (key: string) => fieldAt(row, header.indexOf(key));
    const summary = field('SUMLEV');
    const layout = summaries.get(summary);
    if (dataset === 'pep/subcounty' && summary !== '162' && summary !== '061') continue;
    if (!layout || (dataset === 'pep/components' && summary !== '040' && summary !== '050'))
      throw invalidFile();
    const { level, fipsColumn, nameColumn } = layout;
    const state = field('STATE');
    const county = field('COUNTY');
    const fips = field(fipsColumn);
    const name = field(nameColumn);
    if (
      !name ||
      !field('STNAME') ||
      !/^\d{2}$/.test(state) ||
      !/^\d{3}$/.test(county) ||
      (dataset === 'pep/subcounty' && !/^\d{5}$/.test(fips))
    )
      throw invalidFile();
    const values: FileRow['values'] = Object.create(null);
    for (const [i, code] of header.entries()) {
      const type = columns.get(code);
      const cell = fieldAt(row, i);
      values[code] = type === 'string' ? cell : measure(cell, type === 'float');
    }
    result.push({
      level,
      name: level === 'state' ? name : `${name}, ${field('STNAME')}`,
      fips,
      geoid:
        level === 'state' ? state : state + (level === 'county subdivision' ? county : '') + fips,
      record: { SUMLEV: { code: summary, label: level } },
      values,
    });
  }
  return result;
}
