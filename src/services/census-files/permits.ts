/**
 * @fileoverview Building Permits Survey geography and vintage-specific layouts.
 * @module services/census-files/permits
 */
import type { CensusVariable } from '@/services/variable-cache/types.js';
import { type FileRow, fieldAt, invalidFile, measure } from './file-row.js';

/** The combined Census geography includes micropolitan areas starting in 2024. */
export const CBSA = 'metropolitan statistical area/micropolitan statistical area';

const regions = [
  ['Northeast', 'ne', '09 23 25 33 34 36 42 44 50'],
  ['Midwest', 'mw', '17 18 19 20 26 27 29 31 38 39 46 55'],
  ['South', 'so', '01 05 10 11 12 13 21 22 24 28 37 40 45 47 48 51 54'],
  ['West', 'we', '02 04 06 08 15 16 30 32 35 41 49 53 56 72 78'],
] as const;

/** Directory and filename prefix for each file needed to cover a scope. */
export function permitSources(level: string, year: number, target: string, state?: string) {
  if (level === 'state') return ['State/st'];
  if (level === 'county') return ['County/co'];
  if (level !== 'place')
    return [year >= 2024 ? 'CBSA%20(beginning%20Jan%202024)/cbsa' : 'Metro%20(ending%202023)/ma'];
  // Mixed-state lists retain their complete IDs, so unrelated regions need not hold back YTD.
  const selected =
    state && state !== '*'
      ? new Set([state])
      : target === '*'
        ? undefined
        : new Set(target.split(',').map((id) => id.trim().slice(0, 2)));
  return regions
    .filter(([, , states]) => !selected || states.split(' ').some((code) => selected.has(code)))
    .map(([region, prefix]) => `Place/${region}%20Region/${prefix}`);
}

const sizes = [
  ['1', '1-unit'],
  ['2', '2-unit'],
  ['3_4', '3–4 unit'],
  ['5_PLUS', '5+ unit'],
] as const;
const measures = [
  ['BUILDINGS', 'Buildings'],
  ['UNITS', 'Housing units'],
  ['VALUE', 'Construction value in dollars'],
] as const;
const series = [
  ['', 'including imputation'],
  ['REPORTED_', 'reported only'],
] as const;

/** Each series has the same four size bands, plus a total across those bands. */
export const permitVariables: CensusVariable[] = series.flatMap(([prefix, description]) =>
  measures.flatMap(([metric, label]) => {
    const code = prefix + metric;
    const info = {
      concept: 'Building Permits Survey — new privately owned housing authorized',
      predicateType: 'int',
    };
    return [
      { ...info, code, label: `${label}, all sizes, ${description}` },
      ...sizes.map(([suffix, size]) => ({
        ...info,
        code: `${code}_${suffix}`,
        label: `${label}, ${size} buildings, ${description}`,
      })),
    ];
  }),
);

function digits(value: string, width: number) {
  if (value.length > width || !/^\d+$/.test(value)) throw invalidFile();
  return value.padStart(width, '0');
}

/** State and metro dollar values are published in thousands, county and office values in dollars. */
function readMeasures(row: string[], scale: number) {
  const values: FileRow['values'] = Object.create(null);
  for (const [i, [prefix]] of series.entries()) {
    for (const [j, [metric]] of measures.entries()) {
      const code = prefix + metric;
      let total: number | null = 0;
      for (const [k, [suffix]] of sizes.entries()) {
        const raw = measure(fieldAt(row, row.length - 24 + i * 12 + k * 3 + j));
        const value = raw === null ? null : raw * (metric === 'VALUE' ? scale : 1);
        values[`${code}_${suffix}`] = value;
        total = total === null || value === null ? null : total + value;
      }
      values[code] = total;
    }
  }
  return values;
}

/** Rows from one annual or cumulative file, retaining survey-office IDs independently of FIPS. */
export function parsePermits(
  level: string,
  year: number,
  month: string | undefined,
  rows: string[][],
): FileRow[] {
  const [header, columns] = rows;
  const office = level === 'place';
  const metro = level === CBSA;
  const width = office ? (year < 1999 ? 35 : year < 2007 ? 38 : 41) : level === 'county' ? 30 : 29;
  const months = columns?.indexOf('Months Rep') ?? -1;
  if (
    header?.[0] !== 'Survey' ||
    columns?.[0] !== 'Date' ||
    columns.length !== width ||
    columns[width - 25] !== 'Name' ||
    columns.slice(-24).some((s, i) => s !== ['Bldgs', 'Units', 'Value'][i % 3]) ||
    (office && months < 0)
  )
    throw invalidFile();
  const dates = month
    ? [`${year}${month}`]
    : [String(year), `${year}99`, `${String(year).slice(2)}99`];
  const period = {
    PERIOD: month
      ? { code: 'YTD', label: `Year to date, ${year}` }
      : { code: 'ANNUAL', label: `Annual, ${year}` },
    LAST_MONTH: { code: month ?? '12', label: `${year}-${month ?? '12'}` },
  };
  const result: FileRow[] = [];
  const counties = new Map<string, FileRow>();
  for (const row of rows.slice(2)) {
    if (row[0] === '\x1a' && row.slice(1).every((cell) => !cell)) continue;
    // The two Bristol offices in the 1998 South file have unquoted state suffixes.
    const suffix = row[width - 24];
    const unquotedState =
      office && year === 1998 && row.length === width + 1 && (suffix === 'TN' || suffix === 'VA');
    const name = row.slice(width - 25, -24).join(', ');
    if ((!unquotedState && row.length !== width) || !name || !dates.includes(fieldAt(row, 0)))
      throw invalidFile();
    const record: FileRow['record'] = { ...period };
    let fips: string;
    let geoid: string;
    if (metro) {
      if (year < 2003) {
        const msa = digits(fieldAt(row, 1), 4);
        const pmsa = digits(fieldAt(row, 2), 4);
        record.MSA = { code: msa, label: 'MSA or CMSA' };
        record.PMSA = {
          code: pmsa,
          label: pmsa === '9999' ? 'Whole area' : 'Primary metropolitan statistical area',
        };
        fips = msa + pmsa;
      } else {
        fips = digits(fieldAt(row, 2), 5);
        const kind = fieldAt(row, 3);
        if (year >= 2024) {
          if (!['2', '4', '5'].includes(kind)) throw invalidFile();
          record.AREA_TYPE = {
            code: kind,
            label: kind === '5' ? 'Micropolitan statistical area' : 'Metropolitan statistical area',
          };
        }
      }
      geoid = fips;
    } else {
      const rawState = fieldAt(row, 1);
      if (level === 'state' && /^(?:US|R[1-4]|D[1-9])$/.test(rawState)) continue;
      const state = rawState === '43' ? '72' : rawState === '52' ? '78' : digits(rawState, 2);
      if (state !== rawState)
        record.STATE = { code: rawState, label: 'Published survey state code' };
      if (office) {
        fips = digits(fieldAt(row, 2), 6);
        record.SURVEY_ID = { code: fips, label: 'Permit office survey ID' };
        record.COUNTY = { code: digits(fieldAt(row, 3), 3), label: 'County code' };
        if (width === 41) {
          if (row[5]) record.PLACE = { code: digits(row[5], 5), label: 'Place FIPS' };
          if (row[6]) record.MCD = { code: digits(row[6], 5), label: 'Minor civil division FIPS' };
        }
        if (year >= 1999 && row[4])
          record.CENSUS_PLACE = { code: row[4], label: 'Census place code' };
        const reported = fieldAt(row, months);
        if (reported)
          record.MONTHS_REPORTED = {
            code: reported,
            label:
              Number(reported) <= 12
                ? 'Months reported'
                : 'Published code outside the calendar range, months unknown',
          };
      } else fips = level === 'county' ? digits(fieldAt(row, 2), 3) : state;
      geoid = level === 'state' ? state : state + fips;
    }
    const parsed = {
      level,
      fips,
      geoid,
      name,
      record,
      values: readMeasures(row, metro || level === 'state' ? 1000 : 1),
    };
    // The 2014 and 2015 county files repeat five counties under alternate names.
    if (level === 'county') {
      const previous = counties.get(geoid);
      if (previous) {
        if (
          previous.record.ALTERNATE_NAME ||
          Object.entries(previous.values).some(([key, value]) => value !== parsed.values[key])
        )
          throw invalidFile();
        previous.record.ALTERNATE_NAME = { code: name, label: 'Alternate county name' };
        continue;
      }
      counties.set(geoid, parsed);
    }
    result.push(parsed);
  }
  return result;
}
