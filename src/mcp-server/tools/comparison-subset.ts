/**
 * @fileoverview Resolve comparison filters within the ranked Census scope.
 * @module mcp-server/tools/comparison-subset
 */
import type { CensusDataRow } from '@/services/census-api/types.js';
import { currentPostalCode, US_STATES } from '@/services/geography/us-states.js';
import { listedForm, type Vintage } from './geoid-layout.js';

const stateNames = new Map(US_STATES.map(({ abbr, name }) => [abbr, name.toLowerCase()]));

const collapse = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** Some files publish a postal suffix after a comma ("Seattle, WA"), others after spaces ("Abilene  TX"). */
const nameKey = (name: string) => collapse(name).replace(/[,;] ?([a-z]{2})$/, ' $1');

/** Try the final token only after a literal match, so a published name ending in UT wins. */
function expandPostalCode(name: string) {
  const split = Math.max(name.lastIndexOf(' '), name.lastIndexOf(','));
  const suffix = name.slice(split + 1);
  if (suffix.length !== 2) return;
  const state = stateNames.get(currentPostalCode(suffix.toUpperCase()));
  if (!state) return;
  if (split === -1) return state;
  // Tract names from 2022 separate their parts with a semicolon.
  const prefix = name.slice(0, split + 1).trimEnd();
  const separator = prefix.endsWith(';') ? ';' : ',';
  return `${/[,;]$/.test(prefix) ? prefix.slice(0, -1).trimEnd() : prefix}${separator} ${state}`;
}

/** Preserve every earlier code match, including multi-office place codes and legacy tracts. */
export function comparisonSubset(
  rows: CensusDataRow[],
  entries: string[],
  level: string,
  vintage: Vintage,
) {
  const requested = entries.map((given) => ({ given, form: listedForm(level, given, vintage) }));
  const wanted = new Set(requested.map(({ form }) => form));
  const matched = new Set<string>();
  const selected = new Set<CensusDataRow>();
  const bareMatches = new Map<string, number>();
  for (const row of rows) {
    const place = vintage.dataset === 'bps' && row.record?.PLACE?.code;
    const codes = [row.geographyGeoid, row.geographyFips];
    if (place) codes.push(place, row.geographyGeoid.slice(0, 2) + place);
    for (const code of codes) {
      if (!wanted.has(code)) continue;
      matched.add(code);
      selected.add(row);
    }
    if (row.geographyGeoid !== row.geographyFips && wanted.has(row.geographyFips))
      bareMatches.set(row.geographyFips, (bareMatches.get(row.geographyFips) ?? 0) + 1);
  }

  const unmatched: string[] = [];
  const ambiguousNames: string[] = [];
  const remaining = requested.filter(({ form }) => !matched.has(form));
  if (remaining.length) {
    const names = Map.groupBy(rows, (row) => nameKey(row.geographyName));
    for (const { given } of remaining) {
      const expanded = expandPostalCode(collapse(given));
      const matches = names.get(nameKey(given)) ?? (expanded && names.get(expanded));
      if (!matches) {
        unmatched.push(given);
        continue;
      }
      if (matches.length > 1) ambiguousNames.push(given);
      for (const row of matches) selected.add(row);
    }
  }

  return {
    rows: rows.filter((row) => selected.has(row)),
    unmatched,
    ambiguousNames,
    ambiguousCodes: requested
      .filter(({ form }) => (bareMatches.get(form) ?? 0) > 1)
      .map(({ given }) => given),
    shortened: new Map(
      requested
        .filter(({ given, form }) => form.length < given.length)
        .map(({ given, form }) => [given, form]),
    ),
  };
}
