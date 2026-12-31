/**
 * @fileoverview Resolve comparison filters within the ranked Census scope.
 * @module mcp-server/tools/comparison-subset
 */
import type { CensusDataRow } from '@/services/census-api/types.js';
import {
  apSegmentState,
  foldAlike,
  plainMarks,
  spelledOutSaints,
  undotted,
} from '@/services/geography/name-folding.js';
import { currentPostalCode, US_STATES } from '@/services/geography/us-states.js';
import { listedForm, type Vintage } from './geoid-layout.js';

const stateNames = new Map(US_STATES.map(({ abbr, name }) => [abbr, name.toLowerCase()]));

const collapse = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** Some files publish a postal suffix after a comma ("Seattle, WA"), others after spaces ("Abilene  TX"). */
const nameKey = (name: string) => collapse(name).replace(/[,;] ?([a-z]{2})$/, ' $1');

/**
 * A name as the spellings of it that read alike: accents dropped, an apostrophe of any style the same
 * as none, a hyphen or dash the same as a space, "St" and "St." the same as "Saint", and the semicolons
 * tract names use from 2022 the same as the commas they used before.
 */
const foldedKey = (name: string) =>
  nameKey(spelledOutSaints(foldAlike(plainMarks(name))).replaceAll(';', ','));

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

/**
 * The name with an AP abbreviation after its last comma or semicolon ("Wash.", "W. Va.") written as
 * that state's postal code, and a postal code at its end written without its periods ("N.Y.").
 */
function withPostalCode(name: string) {
  const at = Math.max(name.lastIndexOf(','), name.lastIndexOf(';')) + 1;
  const segment = name.slice(at).trim();
  const written = apSegmentState(segment) ?? undotted(segment);
  return written === segment ? undefined : `${name.slice(0, at)} ${written}`;
}

/**
 * An entry as each name it can stand for: as given, then with its state's abbreviation read, then both
 * again without a period that ends the entry ("Kings County, NY."). A region or division also reads
 * without that word ("South" for South Region).
 */
const readingsOf = (given: string, level: string) => {
  const whole = given.trim();
  const entries = [whole, ...(whole.endsWith('.') ? [whole.slice(0, -1)] : [])];
  if (level === 'region' || level === 'division')
    entries.push(...entries.map((entry) => `${entry} ${level}`));
  return entries
    .flatMap((entry) => [entry, withPostalCode(entry)])
    .flatMap((name) =>
      name === undefined ? [] : [name, expandPostalCode(collapse(name)) ?? name],
    );
};

/** Rows by the key a name is compared in, looked up by the first of an entry's readings that hits. */
function rowsByName(rows: CensusDataRow[], key: (name: string) => string) {
  const byKey = Map.groupBy(rows, (row) => key(row.geographyName));
  return (readings: string[]) => {
    for (const reading of readings) {
      const matches = byKey.get(key(reading));
      if (matches) return matches;
    }
    return;
  };
}

/**
 * Preserve every earlier code match, including multi-office place codes and legacy tracts. An entry
 * no code matches is compared with the names as published, then with both sides folded
 * ({@link foldedKey}), so a name the Census publishes always wins over one it only reads like.
 */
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
    const published = rowsByName(rows, nameKey);
    let folded: typeof published | undefined;
    for (const { given } of remaining) {
      const readings = readingsOf(given, level);
      let matches = published(readings);
      if (!matches) {
        folded ??= rowsByName(rows, foldedKey);
        matches = folded(readings);
      }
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
