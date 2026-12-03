/**
 * @fileoverview The placeholder rows some Census levels publish beside their geographies: one per
 * parent, under a reserved code, standing for the part of that parent outside every geography at
 * the level. Both data tools identify them by that code alone and count them in the notice, and
 * census_compare_geographies ranks them after every other row.
 * @module mcp-server/tools/placeholder-geographies
 */

import type { CensusDataRow } from '@/services/census-api/types.js';
import { UNDEFINED_SUBDIVISION } from '@/services/geography/geography-service.js';

/**
 * Each level's placeholder code and the parent its rows fill. Across every state, DC, and Puerto
 * Rico on acs/acs5 2024 and dec/pl 2020, these codes appear only on rows named "… not defined"
 * ("County subdivisions not defined, Alcona County, Michigan"; "Congressional Districts not defined
 * (119th Congress), Connecticut"; "State House Districts not defined (2024); Connecticut"), and no
 * other code at the level carries that name. A level's other reserved-looking codes are real:
 * congressional district "00" is an at-large district. Values vary, so none of them identifies a
 * placeholder: most hold 0 people, Menominee County, Michigan's holds 3 on dec/pl 2020, and
 * Michigan's hold the counties' Great Lakes water on geoinfo.
 *
 * Voting districts are left out: their "not defined" rows are coded ZZZZZZ or 000000, and dec/pl
 * 2020 also gives 000000 to real precincts, so the code alone cannot tell them apart.
 */
const PLACEHOLDERS: ReadonlyMap<string, { code: string; parent: string }> = new Map([
  ['county subdivision', { code: UNDEFINED_SUBDIVISION, parent: 'county' }],
  ['congressional district', { code: 'ZZ', parent: 'state' }],
  ['state legislative district (upper chamber)', { code: 'ZZZ', parent: 'state' }],
  ['state legislative district (lower chamber)', { code: 'ZZZ', parent: 'state' }],
]);

type Row = Pick<CensusDataRow, 'geographyFips'>;

const n = (value: number) => value.toLocaleString('en-US');

/** Whether a row at `level` (lowercase, as geography.json names it) is the level's placeholder. */
export function isPlaceholderRow(level: string, row: Row): boolean {
  return PLACEHOLDERS.get(level)?.code === row.geographyFips;
}

/**
 * How many of `rows` are placeholders, and the sentence that says what they are. A result holding
 * nothing else is worded as such ("The only row is…", "All 3 rows are…"), never "1 of the 1".
 */
function countPlaceholders(
  level: string,
  rows: readonly Row[],
  [singular, plural]: readonly [string, string],
) {
  const placeholder = PLACEHOLDERS.get(level);
  if (!placeholder) return;
  const count = rows.filter((row) => row.geographyFips === placeholder.code).length;
  if (count === 0) return;
  const one = count === 1;
  const all = count === rows.length;
  const share = all
    ? one
      ? `The only ${singular} is a placeholder`
      : `All ${n(count)} ${plural} are placeholders`
    : `${n(count)} of the ${n(rows.length)} ${plural} ${one ? 'is a placeholder' : 'are placeholders'}`;
  return {
    count,
    one,
    all,
    text: `${share} coded geography_fips "${placeholder.code}", standing for the part of a ${placeholder.parent} outside every ${level} rather than for a ${level}`,
  };
}

/**
 * Word the placeholders among a query's matched rows, which sit among the real ones in GEOID
 * order. Counted over every row matched, so each page says the same. Undefined when there are none.
 */
export function describePlaceholderRows(level: string, rows: readonly Row[]): string | undefined {
  const found = countPlaceholders(level, rows, ['row', 'rows']);
  return found && `${found.text}.`;
}

/**
 * Word the placeholders among a comparison's matched set, `ranked` in rank order, where they take
 * the last ranks. A set of placeholders alone takes every rank, in GEOID order, so it is not said to
 * rank last; a lone one needs no rank named. Undefined when there are none.
 */
export function describePlaceholderRanks(
  level: string,
  ranked: readonly Row[],
): string | undefined {
  const found = countPlaceholders(level, ranked, ['matched geography', 'matched geographies']);
  if (!found) return;
  if (found.all) {
    return found.one
      ? `${found.text}.`
      : `${found.text}, so they take ranks 1–${n(ranked.length)} in GEOID order in either sort direction.`;
  }
  const first = ranked.length - found.count + 1;
  return `${found.text}, so ${found.one ? `it ranks last in either sort direction, at rank ${n(first)}` : `they rank last in either sort direction, taking ranks ${n(first)}–${n(ranked.length)} in GEOID order`}.`;
}
