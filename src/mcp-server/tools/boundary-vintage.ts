/**
 * @fileoverview Boundary-vintage guidance for a named code the data tools found no row for: a
 * vintage drawn on earlier tracts than the 2020 ones census_resolve_geography returns,
 * Connecticut's switch from eight counties to nine planning regions, in the 2022 vintages of most
 * datasets, and Guam, which is one county on some vintages and 19 on others.
 * @module mcp-server/tools/boundary-vintage
 */

import { splitGeoid, type Vintage } from '@/mcp-server/tools/geoid-layout.js';
import { isWorkforceDataset } from '@/services/variable-cache/estimate-series.js';

/** The levels drawn on census tracts: a tract, and the block groups and blocks inside one. */
const TRACT_LEVELS = new Set(['tract', 'block group', 'block']);

/** Connecticut's state FIPS — the one state whose county codes changed between vintages. */
export const CONNECTICUT = '09';

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * The decennial census whose tracts a vintage publishes, for a vintage drawn on tracts older than
 * the 2020 ones: 2000 tracts through 2009 (acs/acs5 2009, dec/pl 2000), 2010 tracts through 2019.
 * Every registered dataset that publishes a tract-level geography follows this rule.
 */
function tractCensus(year: number): 2000 | 2010 | undefined {
  if (year < 2010) return 2000;
  if (year < 2020) return 2010;
  return;
}

/**
 * Which of Connecticut's two county schemes a code belongs to: the eight former counties
 * (001–015) or the nine planning regions that replaced them (110–190).
 */
function connecticutScheme(code: string): 'counties' | 'regions' | undefined {
  if (!/^\d{3}$/.test(code)) return;
  const n = Number(code);
  if (n >= 1 && n <= 15) return 'counties';
  if (n >= 110 && n <= 190) return 'regions';
  return;
}

/** The first vintage publishing the planning regions. BDS and QWI restate every year on them. */
function firstRegionsYear(dataset: string): number {
  if (dataset === 'timeseries/bds' || isWorkforceDataset(dataset)) return Number.NEGATIVE_INFINITY;
  return dataset === 'bps' ? 2023 : 2022;
}

/** Guam's state FIPS — the one territory whose county codes differ between vintages. */
const GUAM = '66';

/**
 * How a vintage's county level holds Guam: as the single county 010, or as its 19 municipalities
 * (020–190). Read from the level's rows on cbp 2012, 2015, 2018, 2021 and 2023, which agree, geoinfo
 * 2020 and 2022, and the 2020 Island Areas files. American Samoa, the Northern Marianas, the Virgin
 * Islands and Puerto Rico keep one set of codes everywhere. Undefined where no county row holds Guam.
 */
function guamScheme(dataset: string, year: number): 'one' | 'municipalities' | undefined {
  if (dataset === 'cbp' || (dataset === 'geoinfo' && year === 2022)) return 'municipalities';
  if (dataset === 'dec/dpgu' || dataset === 'dec/dhcgu') return 'one';
  return dataset === 'geoinfo' && year === 2020 ? 'one' : undefined;
}

/** The data tool a hint is written for, which decides the inputs its steps name. */
export type BoundaryTool = 'census_query_data' | 'census_compare_geographies';

/** Which way the vintage lists Guam, and what to send, for a call naming it the other way. */
function describeGuamCounties({
  tool,
  dataset,
  year,
  level,
  guamCounties: named,
}: BoundaryCall): { text: string; literals: string[] } | undefined {
  const query = tool === 'census_query_data';
  const lead = `${dataset} (${year}) publishes Guam`;
  switch (guamScheme(dataset, year)) {
    case 'municipalities':
      if (level !== 'county' || !named.includes('010')) return;
      return {
        text: `${lead} by municipality (county codes 020–190), not as the single county 010. ${query ? 'geography_fips "*" at the county level with parent_fips "66" lists them' : 'Omitting geographies at the county level with within "66" lists them'}, and geography_level "state" returns Guam as a whole.`,
        literals: query ? ['*', GUAM] : [GUAM],
      };
    case 'one':
      if (!named.some((code) => /^\d{3}$/.test(code) && Number(code) >= 20 && Number(code) <= 190))
        return;
      return {
        text: `${lead} as the single county 010, not by municipality (county codes 020–190). ${query ? `Use ${level === 'county' ? 'geography_fips' : 'county_fips'} "010" with parent_fips "66".` : level === 'county' ? 'Use "66010" in geographies.' : 'Use within_county "010" with within "66".'}`,
        literals: query || level !== 'county' ? ['010', GUAM] : ['66010'],
      };
    default:
      return;
  }
}

/** What a data call named that a boundary difference could explain. */
interface BoundaryCall {
  /** County codes the call names in Connecticut, in either scheme. */
  connecticutCounties: readonly string[];
  dataset: string;
  /** County codes the call names in Guam, in either scheme. */
  guamCounties: readonly string[];
  /** The level as geography.json names it, lowercase — the data tools normalize it on entry. */
  level: string;
  /** The call names a tract: a tract code, a `tract_fips`, or a `geographies` entry carrying one. */
  namesTract: boolean;
  tool: BoundaryTool;
  year: number;
}

/** A `geography_fips` member or `geographies` entry, as the caller wrote it and as it was sent. */
interface NamedCode {
  /** Set on a GEOID that names another parent than the call does. */
  conflict?: unknown;
  given: string;
  sent: string;
}

/**
 * The county codes a data call names in each state whose codes differ between vintages: `county`
 * under it as `state` (pass `undefined` when scope county is not a candidate cause), the county of
 * each of its non-conflicting full GEOIDs — its own code at the county level, the county it carries
 * below — and, at the county level, a bare code it scopes as `state`. `level` is lowercase, as
 * geography.json names it.
 */
export function countySchemesNamed(
  call: {
    level: string;
    vintage: Vintage;
    state: string | undefined;
    county: string | undefined;
  },
  codes: readonly NamedCode[],
): Pick<BoundaryCall, 'connecticutCounties' | 'guamCounties'> {
  const { level, vintage, state, county } = call;
  const atCounty = level === 'county';
  const namedIn = (wanted: string) => [
    ...(state === wanted && county ? [county] : []),
    ...codes.flatMap(({ conflict, given, sent }) => {
      if (conflict) return [];
      const geoid = splitGeoid(level, given, vintage);
      // A place or district GEOID carries the state alone, so it names no county.
      if (geoid?.parents.state === wanted) {
        const code = atCounty ? geoid.code : geoid.parents.county;
        return code ? [code] : [];
      }
      return atCounty && state === wanted && sent.length === 3 ? [sent] : [];
    }),
  ];
  return { connecticutCounties: namedIn(CONNECTICUT), guamCounties: namedIn(GUAM) };
}

/**
 * Word the boundary change behind a named code that found no row, as one possible cause beside a
 * wrong code — never a diagnosis from the empty result alone. Three are covered:
 *
 * - A tract-drawn level (tract, block group, block) on a vintage before 2020, when the call names
 *   a tract: the vintage publishes 2000 or 2010 tracts, and the resolver's tract codes are 2020 ones.
 *   A call that names no tract (a tract-level `"*"`) has nothing to mistake.
 * - A Connecticut county code in the scheme the vintage does not publish: a planning region on a
 *   vintage before the switch, or an old county on one after it. Tracts and county subdivisions kept
 *   their codes across the change, so the step for those levels lists them by `"*"` county. Permit
 *   offices (`bps` places) take the county as a filter only, so their step drops it.
 * - Guam as one county on a vintage that lists its municipalities as counties, or the reverse.
 *
 * `literals` are the values the text quotes for the caller to send back, for an error's `literals`.
 */
export function describeBoundaryChange(
  call: BoundaryCall,
): { text: string; literals: string[] } | undefined {
  const { tool, dataset, year, level } = call;
  const query = tool === 'census_query_data';
  const sentences: string[] = [];
  const literals = new Set<string>();

  const census = tractCensus(year);
  if (census && call.namesTract && TRACT_LEVELS.has(level)) {
    const within = level === 'tract' ? '' : `, along with its ${level}s`;
    sentences.push(
      `${dataset} (${year}) publishes census tracts as drawn for the ${census} Census, not the 2020 tracts census_resolve_geography returns — the 2020 Census split, merged, or renumbered many of them, so a 2020 tract code can be missing here${within}.`,
      query
        ? 'geography_fips "*" at geography_level "tract", with the same parent_fips and county_fips, lists the tracts this vintage publishes.'
        : `Omitting geographies, with the same within and within_county, lists every ${level} this vintage publishes, each GEOID carrying its tract.`,
    );
    if (query) literals.add('*');
  }

  const switched = firstRegionsYear(dataset);
  const published = year < switched ? 'counties' : 'regions';
  // BDS and QWI have no earlier vintage of their own to contrast with.
  const cut = Number.isFinite(switched) ? switched : 2022;
  const otherScheme = [...new Set(call.connecticutCounties)].filter((code) => {
    const scheme = connecticutScheme(code);
    return scheme !== undefined && scheme !== published;
  });
  if (otherScheme.length > 0) {
    const subject =
      otherScheme.length === 1
        ? `Connecticut's county ${otherScheme[0]} is`
        : `Connecticut's counties ${LIST.format(otherScheme)} are`;
    sentences.push(
      published === 'counties'
        ? `${subject} among the nine planning regions (110–190) that vintages from ${cut} publish; ${dataset} (${year}) publishes the eight counties from before ${cut} (001–015) in their place.`
        : `${subject} among the eight counties from before ${cut} (001–015); ${dataset} (${year}) publishes the nine planning regions (110–190) that replaced them.`,
    );
    if (level === 'county') {
      sentences.push(
        query
          ? 'geography_fips "*" at the county level with parent_fips "09" lists them.'
          : 'Omitting geographies at the county level with within "09" lists them.',
      );
      if (query) literals.add('*');
    } else if (level === 'place') {
      sentences.push(
        query
          ? 'geography_fips "*" with parent_fips "09" and no county_fips lists every permit office, with its county in record.COUNTY.'
          : 'within "09" with no within_county or geographies lists every permit office, with its county in record.COUNTY.',
      );
      if (query) literals.add('*');
    } else {
      sentences.push(
        query
          ? 'Tracts and county subdivisions kept their codes and changed only county: at either level, geography_fips "*" with county_fips "*" and parent_fips "09" lists each under the county this vintage publishes it in.'
          : 'Tracts and county subdivisions kept their codes and changed only county: within_county "*" with within "09", and no geographies, lists each under the county this vintage publishes it in.',
      );
      literals.add('*');
    }
    literals.add(CONNECTICUT);
  }

  const guam = describeGuamCounties(call);
  if (guam) {
    sentences.push(guam.text);
    for (const literal of guam.literals) literals.add(literal);
  }

  if (sentences.length === 0) return;
  return { text: sentences.join(' '), literals: [...literals] };
}
