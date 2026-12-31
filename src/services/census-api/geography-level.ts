/**
 * @fileoverview Reads a caller's geography level name as one a vintage publishes: its own spelling,
 * a common short name ("zcta", "msa"), or a plural ("counties").
 * @module services/census-api/geography-level
 */

import { CBSA } from '@/services/census-files/permits.js';

const ZCTA = 'zip code tabulation area';
const ZIP = 'zip code';

/**
 * Common names that mean one level, by the published name each stands for. A name that could mean
 * several levels ("city", "town", "school district") is left out, and `zip` stays apart from `zcta`
 * because a ZIP code and a ZIP Code Tabulation Area are different units.
 */
const LEVEL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['nation', 'us'],
  ['zcta', ZCTA],
  ['msa', CBSA],
  ['cbsa', CBSA],
  ['metro', CBSA],
  ['metro area', CBSA],
  ['metropolitan area', CBSA],
  ['metropolitan statistical area', CBSA],
  ['core based statistical area', CBSA],
  ['csa', 'combined statistical area'],
  ['census tract', 'tract'],
  ['necta', 'new england city and town area'],
  ['puma', 'public use microdata area'],
  ['vtd', 'voting district'],
  ['zip', ZIP],
]);

/** A level name as read against the names a vintage publishes. */
export interface LevelReading {
  /** True when the text named the level by an alias or a plural rather than its published name. */
  alias: boolean;
  /** The published name, or the text as normalized when it names none of them. */
  level: string;
}

/** The plural of one noun ahead of any parenthesized qualifier: `school districts (unified)`. */
function pluralOf(noun: string): string {
  const qualifier = noun.indexOf(' (');
  const head = qualifier === -1 ? noun : noun.slice(0, qualifier);
  const plural = /[^aeiou]y$/.test(head) ? `${head.slice(0, -1)}ies` : `${head}s`;
  return plural + noun.slice(head.length);
}

/** True when `given` holds the slash-separated nouns of `name`, any of them in the plural. */
function isNameOrPlural(given: readonly string[], name: string): boolean {
  const nouns = name.split('/');
  return (
    given.length === nouns.length &&
    nouns.every((noun, i) => given[i] === noun || given[i] === pluralOf(noun))
  );
}

/**
 * Read `text` as one of the level names in `published`. Case, surrounding space, and underscores or
 * repeated spaces between words are ignored. A published name always wins, then an alias, then a
 * plural of either; an alias whose level is not in `published` names nothing there.
 */
export function readGeographyLevel(text: string, published: Iterable<string>): LevelReading {
  const level = text
    .replace(/[\s_]+/g, ' ')
    .trim()
    .toLowerCase();
  const names = new Set(Array.from(published, (name) => name.toLowerCase()));
  if (names.has(level)) return { level, alias: false };
  const given = level.split('/');
  for (const [alias, name] of LEVEL_ALIASES) {
    if (names.has(name) && isNameOrPlural(given, alias)) return { level: name, alias: true };
  }
  for (const name of names) {
    if (isNameOrPlural(given, name)) return { level: name, alias: true };
  }
  return { level, alias: false };
}

/**
 * Name the level an alias or plural was read as, for the notice, or `undefined` when the caller gave
 * the published name. The metro level holds micropolitan areas too, which "msa" does not say; a
 * vintage can still publish none of them (`bps` before 2024).
 */
export function describeLevelReading(
  text: string,
  reading: LevelReading,
  dataset: string,
): string | undefined {
  if (!reading.alias) return;
  const micro =
    reading.level === CBSA
      ? `, so micropolitan areas are included where ${dataset} publishes them`
      : '';
  return `geography_level "${text.trim()}" was read as "${reading.level}"${micro}.`;
}

/**
 * The next step for a ZIP code asked of a vintage that publishes only ZCTAs, or the reverse. The two
 * are different units, so the level is named for the caller to choose rather than substituted.
 */
export function zipLevelHint(
  level: string,
  published: readonly string[],
  vintage: { dataset: string; year: number },
): string | undefined {
  const asked = readGeographyLevel(level, [ZIP, ZCTA]).level;
  const other = asked === ZIP ? ZCTA : asked === ZCTA ? ZIP : undefined;
  if (other === undefined || !published.includes(other)) return;
  return `${vintage.dataset} (${vintage.year}) publishes "${other}" instead, which is a different unit. Set geography_level to it if that unit answers the question.`;
}
