/**
 * @fileoverview Recovery for a level's own FIPS code passed as a parent.
 * @module mcp-server/tools/geography-recovery
 */
import type { SuppliedParent } from '@/services/census-api/types.js';

/** Older permit files identify offices without a place FIPS column. */
export function permitOfficeHint(dataset: string, level: string, year: number) {
  if (dataset !== 'bps' || level !== 'place') return;
  const coverage =
    year < 2007
      ? 'Place FIPS codes are unavailable before 2007.'
      : 'A published place FIPS selects all matching offices.';
  return `${coverage} Use the two-digit state plus six-digit survey ID for one office. List offices with census_query_data at geography_level "place" and geography_fips "*" without parents in the same year and dataset, then copy geography_geoid. Any state filter must match its first two digits.`;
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
