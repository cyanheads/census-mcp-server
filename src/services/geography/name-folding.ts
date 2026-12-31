/**
 * @fileoverview The spellings of a geography name that read as one: marks, accents, apostrophes,
 * hyphens, Saint and St., and a state written the AP Stylebook's way. Read by the name lookup and by
 * the comparison's geographies filter, so both accept the same spellings.
 * @module services/geography/name-folding
 */

import { currentPostalCode, STATE_ABBR_TO_FIPS } from './us-states.js';

/**
 * Format characters a pasted name can carry and no geography name has: zero-width spaces, soft
 * hyphens, byte-order and direction marks.
 */
const INVISIBLE = /\p{Cf}+/gu;

/** Double quotation marks of every kind, around or inside a name — no geography name has one. */
const DOUBLE_QUOTES = /["“”„‟″«»‹›＂]+/g;

/**
 * The marks written for an apostrophe — curly, reversed, low, modifier-letter, fullwidth, and the
 * typewriter grave and acute — which TIGERweb writes straight ("Prince George's County"). The ʻokina
 * of "Hawaiʻi County" is a letter, so it stays.
 */
const APOSTROPHES = /[‘’‚‛ʼ＇`´]/g;

/**
 * A run of whitespace of any kind — no-break and narrow no-break spaces, tabs, line breaks — or of
 * `%` and `_`, which a `LIKE` would read as wildcards and no geography name contains.
 */
const SPACING = /[\s%_]+/g;

/** A dash of any kind, or the minus sign — TIGERweb writes each as a hyphen ("Winston-Salem city"). */
const DASH = /[\p{Pd}\u2212]/gu;

/**
 * The name with each mark a document or word processor writes read as the plain one: format
 * characters and double quotation marks go, every apostrophe mark is a straight one, a run of
 * whitespace, `%`, or `_` is one space, and every dash is a hyphen. Takes time linear in the name's
 * length.
 */
export const plainMarks = (name: string) =>
  name
    .replace(INVISIBLE, '')
    .replace(DOUBLE_QUOTES, '')
    .replace(APOSTROPHES, "'")
    .replace(SPACING, ' ')
    .replace(DASH, '-')
    .trim();

/** The ʻokina and the apostrophe, which TIGERweb writes into some names and a caller can leave out. */
export const OKINA_OR_APOSTROPHE = /['ʻ]/g;

const COMBINING_MARKS = /\p{M}+/gu;

/**
 * Strip diacritics — "Doña Ana" becomes "Dona Ana". Marks already apart from their letters go
 * before the name is decomposed, which keeps the fold linear in the name's length.
 */
export const stripMarks = (value: string) =>
  value.replace(COMBINING_MARKS, '').normalize('NFD').replace(COMBINING_MARKS, '');

/** Lowercase and strip diacritics — "Doña Ana" and "dona ana" fold to the same string. */
export const fold = (value: string) => stripMarks(value).toLowerCase().trim();

/** A run of spaces and hyphens, which a folded name reads as one separator. */
export const SEPARATORS = /[ -]+/g;

/**
 * Folded, with every ʻokina and apostrophe dropped and a run of spaces and hyphens read as one space:
 * "Kapaʻa", "Kapa'a", and "Kapaa" read alike, as do "Prince Georges County" and "Prince George's
 * County". It expects the marks {@link plainMarks} leaves, since a curly apostrophe or an en dash is
 * neither of its own.
 */
export const foldAlike = (value: string) =>
  fold(value).replace(OKINA_OR_APOSTROPHE, '').replace(SEPARATORS, ' ');

/** The name with each Saint token before another word written as `saint`, and Sainte as `sainte`. */
const withSaints = (name: string, saint: string, sainte: string) =>
  name.replace(/\b(?:Sainte|Ste\.?)(?=\s)/gi, sainte).replace(/\b(?:Saint|St\.?)(?=\s)/gi, saint);

/** The name with each Saint token spelled out — "St Louis" and "St. Louis" are "Saint Louis". */
export const spelledOutSaints = (name: string) => withSaints(name, 'Saint', 'Sainte');

/**
 * The name respelled with each Saint token in TIGERweb's abbreviated form ("Saint Louis" →
 * "St. Louis", "Ste Genevieve" → "Ste. Genevieve"), then in the spelled-out form ("St. Jo" →
 * "Saint Jo") — only the spellings that differ from the name as given.
 */
export const saintSpellings = (name: string): string[] => {
  const seen = new Set([name.toUpperCase()]);
  return [withSaints(name, 'St.', 'Ste.'), spelledOutSaints(name)].filter((spelling) => {
    const key = spelling.toUpperCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** An AP abbreviation as {@link AP_ABBREVIATIONS} keys it: lowercase, its periods and spaces dropped. */
export const apKey = (form: string) => form.toLowerCase().replace(/[. ]/g, '');

/**
 * The AP Stylebook's abbreviation of each state it abbreviates, by {@link apKey}, to the state's
 * postal code. AP spells out Alaska, Hawaii, Idaho, Iowa, Maine, Ohio, Texas, and Utah, and
 * abbreviates no territory; its nine two-initial forms ("N.Y.", "S.C.") are postal codes written
 * with periods, which {@link undotted} reads, so they are not here. A `Map`, since the key is the
 * caller's text.
 */
export const AP_ABBREVIATIONS = new Map(
  (
    [
      ['Ala.', 'AL'],
      ['Ariz.', 'AZ'],
      ['Ark.', 'AR'],
      ['Calif.', 'CA'],
      ['Colo.', 'CO'],
      ['Conn.', 'CT'],
      ['Del.', 'DE'],
      ['Fla.', 'FL'],
      ['Ga.', 'GA'],
      ['Ill.', 'IL'],
      ['Ind.', 'IN'],
      ['Kan.', 'KS'],
      ['Ky.', 'KY'],
      ['La.', 'LA'],
      ['Md.', 'MD'],
      ['Mass.', 'MA'],
      ['Mich.', 'MI'],
      ['Minn.', 'MN'],
      ['Miss.', 'MS'],
      ['Mo.', 'MO'],
      ['Mont.', 'MT'],
      ['Neb.', 'NE'],
      ['Nev.', 'NV'],
      ['Okla.', 'OK'],
      ['Ore.', 'OR'],
      ['Pa.', 'PA'],
      ['Tenn.', 'TN'],
      ['Vt.', 'VT'],
      ['Va.', 'VA'],
      ['Wash.', 'WA'],
      ['W.Va.', 'WV'],
      ['Wis.', 'WI'],
      ['Wyo.', 'WY'],
    ] as const
  ).map(([form, abbr]): [string, string] => [apKey(form), abbr]),
);

/** An AP abbreviation as a whole segment, with or without its periods — "Wash", "W. Va.", "W Va". */
const AP_SEGMENT = /^(?:W\.? ?Va|[A-Za-z]+)\.?$/i;

/**
 * The postal code of the state a whole segment after a comma abbreviates the AP Stylebook's way, in
 * any case, with or without its periods.
 */
export const apSegmentState = (segment: string) =>
  AP_SEGMENT.test(segment) ? AP_ABBREVIATIONS.get(apKey(segment)) : undefined;

/**
 * Two letters written with periods at the end of a name — "D.C.", "D. C" — after a comma, a space,
 * or nothing.
 */
const DOTTED_CODE = /(^|[ ,])([A-Za-z])\. ?([A-Za-z])\.?$/;

/**
 * The name with a state or territory postal code written with periods at its end written without
 * them — "Washington, D.C." is "Washington, DC", and "D.C." alone is "DC". Two letters that are no
 * postal code stay as written.
 */
export const undotted = (spelling: string) => {
  const dotted = DOTTED_CODE.exec(spelling);
  if (!dotted) return spelling;
  const [, before = '', first = '', second = ''] = dotted;
  const code = `${first}${second}`.toUpperCase();
  return STATE_ABBR_TO_FIPS[currentPostalCode(code)]
    ? `${spelling.slice(0, dotted.index)}${before}${code}`
    : spelling;
};
