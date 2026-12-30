/**
 * @fileoverview Recovery for gaps in file coverage, permit office codes, and a level's own FIPS code
 * passed as a parent.
 * @module mcp-server/tools/geography-recovery
 */
import type { SuppliedParent } from '@/services/census-api/types.js';
import { CBSA } from '@/services/census-files/permits.js';

/** A missing file row alone cannot distinguish an invalid code from a gap in coverage. */
export function fileCoverageHint(dataset: string, level: string, year: number) {
  if (dataset === 'bps' && level === 'county')
    return 'County coverage varies by period. A missing total implies neither zero permits nor the absence of a permit office.';
  if (dataset === 'bps' && level === CBSA && year < 2024)
    return 'Micropolitan areas are included from 2024.';
  if (dataset !== 'pep/subcounty') return;
  const alternative = 'For a five-year population estimate, use acs/acs5 with B01003_001E.';
  if (level === 'county subdivision')
    return `This release covers county subdivisions in only 20 states. ${alternative}`;
  if (level === 'place')
    return `This release covers incorporated places${year === 2010 ? ' only' : ' and Urban Honolulu CDP'}. ${alternative}`;
  return;
}

/**
 * Older permit files identify offices without a place FIPS column. `countyFilter` is the input and
 * code of a single county the call kept offices to, e.g. `county_fips "033"`, which can leave out a
 * valid office.
 */
export function permitOfficeHint(
  dataset: string,
  level: string,
  year: number,
  countyFilter: string | undefined,
) {
  if (dataset !== 'bps' || level !== 'place') return;
  const coverage =
    year < 2007
      ? 'Place FIPS codes are unavailable before 2007.'
      : 'A published place FIPS, such as one from census_resolve_geography, selects all matching offices.';
  const county = countyFilter
    ? `${countyFilter} keeps only offices with that assigned county (record.COUNTY), so a valid code in another county is left out. Drop it to check. `
    : '';
  return `${county}${coverage} Use the two-digit state plus six-digit survey ID for one office. List offices with census_query_data at geography_level "place" and geography_fips "*" without parents in the same year and dataset, then copy geography_geoid. Any state filter must match its first two digits.`;
}

/**
 * Unmatched county filter on a wildcard or unfiltered `bps` `place` call whose state has offices in
 * that year's file. Formats the vintage as `bps (<year>)` so multi-year recoveries deduplicate.
 */
export function permitOfficeCountyHint(
  field: 'county_fips' | 'within_county',
  countyFips: string,
  stateFips: string | undefined,
  year: number,
): string {
  const inState = stateFips ? ` in state ${stateFips}` : '';
  return `No permit offices${inState} matched ${field} "${countyFips}" in bps (${year}). Check the 3-digit county FIPS with census_resolve_geography, or omit ${field} to list all offices${inState} with their county in record.COUNTY.`;
}

/** Offer a single target only for a concrete misplaced code and no competing selection. */
export function misplacedCodeHint(
  level: string,
  unaccepted: readonly SuppliedParent[],
  scope: Partial<Record<SuppliedParent, string | undefined>>,
  target: 'geography_fips' | 'geographies',
): string {
  const own = unaccepted.find((parent) => parent === level);
  if (!own) return '';
  const value = scope[own];
  if (!value || value === '*') return '';
  const field =
    target === 'geographies'
      ? own === 'state'
        ? 'within'
        : 'within_county'
      : own === 'state'
        ? 'parent_fips'
        : `${own}_fips`;
  const selection = target === 'geographies' ? `["${value}"]` : `"${value}"`;
  const all = target === 'geographies' ? 'omit geographies' : 'set geography_fips to "*"';
  return `Move ${field} to ${target} as ${selection} for that ${level}. For every ${level} in scope, ${all}. `;
}
