/**
 * @fileoverview The other names a TIGERweb place goes by: a merged city-county government's halves,
 * a name in parentheses, the city an "Urban" census-designated place stands for, and a Massachusetts
 * city's name without its "Town".
 * @module services/geography/place-aliases
 */

import type { TigerwebFeature } from './types.js';

/**
 * The end of a merged city-county government's name — "Macon-Bibb County", "Lexington-Fayette urban
 * county", "Butte-Silver Bow (balance)", "Cusseta-Chattahoochee County unified government".
 */
const MERGED_GOVERNMENT =
  /(?: County| urban county| \(balance\)| (?:unified|consolidated|metropolitan|metro) government)$/;

/**
 * The type of government a `BASENAME` still ends in on a "(balance)" row — "Augusta-Richmond County
 * consolidated government (balance)" — where every other row's carries the name alone.
 */
const GOVERNMENT_TYPE =
  /(?: (?:unified|consolidated|metropolitan|metro) government)?(?: \(balance\))?$/;

/** FIPS code of Massachusetts, the one state whose cities TIGERweb names "<name> Town city". */
const MASSACHUSETTS = '25';

/** What a merged government's name joins its city and county with. */
const HALVES = /\s*[-/,]\s*/;

/**
 * The names a place goes by without its type: its own, then a merged government's city and county,
 * each half with and without "County" ("Augusta" and "Richmond"), a name in parentheses ("Ventura"
 * for San Buenaventura (Ventura) city), the name after "Urban" ("Honolulu" for Urban Honolulu CDP),
 * and the name before "Town" of a Massachusetts city ("Franklin" for Franklin Town city, where Old
 * Town city, Maine, is no "Old"). Only a merged government's name is split, since any other hyphenated name is one place's:
 * Mentor-on-the-Lake is no "Lake".
 */
export function placeAliases({ NAME, BASENAME, STATE }: TigerwebFeature['attributes']): string[] {
  const own = String(BASENAME ?? '').replace(GOVERNMENT_TYPE, '');
  const halves = MERGED_GOVERNMENT.test(NAME) ? own.split(HALVES) : [];
  return [
    own,
    ...(halves.length > 1 ? halves.flatMap((half) => [half, half.replace(/ County$/, '')]) : []),
    ...[
      /\(([^)]+)\)$/.exec(own)?.[1],
      /^Urban (.+)$/.exec(own)?.[1],
      STATE === MASSACHUSETTS ? /^(.+) Town$/.exec(own)?.[1] : undefined,
    ].filter((name) => name !== undefined),
  ];
}
