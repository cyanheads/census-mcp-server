/**
 * @fileoverview Where a searched name sits in the words of a geography's name: at the start of one,
 * over whole words, or only inside one. Each function compares both strings as given, so the caller
 * reads them the same way first.
 * @module services/geography/name-words
 */

/** A letter, a combining mark, or a digit — what a word of a geography name is made of. */
const WORD_CHARACTER = /[\p{L}\p{M}\p{N}]/u;

/** What carries a word on past a point in it: another of its characters, or a number's decimals. */
const WORD_GOES_ON = /^(?:[\p{L}\p{M}\p{N}]|\.\p{N})/u;

/** The "s" of a possessive "'s", read from the character after the apostrophe. */
const POSSESSIVE_S = /^s(?![\p{L}\p{M}\p{N}])/iu;

/** A lowercase letter with a capital after it — where a joined prefix ends ("McMinnville"). */
const JOINED_CAPITAL = /(\p{Ll})(\p{Lu})/gu;

const LETTERS = /\p{L}/gu;

const letterCount = (text: string) => text.match(LETTERS)?.length ?? 0;

/**
 * Every place `term` occurs in the row name `name`. Its cost grows with the row name, not the
 * caller's text: a term longer than the name occurs nowhere in it.
 */
function* occurrences(term: string, name: string) {
  for (let at = name.indexOf(term); at !== -1; at = name.indexOf(term, at + 1)) yield at;
}

const startsWordAt = (name: string, at: number) => {
  if (at === 0) return true;
  const before = name.charAt(at - 1);
  if (WORD_CHARACTER.test(before)) return false;
  return !(before === "'" && POSSESSIVE_S.test(name.slice(at, at + 2)));
};

const endsWordAt = (name: string, end: number) =>
  !WORD_CHARACTER.test(name.charAt(end - 1)) || !WORD_GOES_ON.test(name.slice(end, end + 2));

/**
 * Whether `term` starts a word of the row name `name`: it occurs at the name's start, or after a
 * character that is no letter, mark, or digit — "Hartford" in "West Hartford", "Salem" in
 * "Winston-Salem", "Fallon" in "O'Fallon" — though not after the apostrophe of a possessive "'s"
 * ("S Point" starts no word of "Morgan's Point"). "W Hartford" sits inside a word of "New Hartford
 * Center", and "Kalb" inside "DeKalb".
 */
export const startsWordOf = (term: string, name: string): boolean =>
  occurrences(term, name).some((at) => startsWordAt(name, at));

/**
 * Whether `term` is whole words of the row name `name`, starting one and ending one — "Winston" in
 * "Winston-Salem", though not "Cedar Rapid" in "Cedar Rapids", nor "Tract 71" in "Tract 71.01".
 */
export const holdsWholeWords = (term: string, name: string): boolean =>
  occurrences(term, name).some(
    (at) => startsWordAt(name, at) && endsWordAt(name, at + term.length),
  );

/**
 * Whether `term` starts a word of the row name `name` only past a word it leaves out — "Hollywood" in
 * "West Hollywood city" — which is another place's name as often as a short form of this one. "The"
 * is no such word ("Dalles" for The Dalles), and a word joined to the one before it by a hyphen or an
 * apostrophe is part of one name ("Salem" in "Winston-Salem", "Fallon" in "O'Fallon").
 */
export const leavesOutLeadingWord = (term: string, name: string): boolean =>
  startsWordOf(term, name) &&
  !occurrences(term, name).some(
    (at) =>
      startsWordAt(name, at) &&
      (!/\s/.test(name.charAt(at - 1)) || /^the\s$/i.test(name.slice(0, at))),
  );

/**
 * The name with a space before each capital inside a word — "Mc Minnville", "De Kalb County" — so
 * that a name typed without its joined prefix starts a word of it.
 */
export const withPrefixApart = (name: string) => name.replace(JOINED_CAPITAL, '$1 $2');

/** Letters that run to the end of a word are a name cut short, not initials, from this many on. */
const CUT_SHORT_LETTERS = 5;

/**
 * Whether `term`, found only inside a word of the row name `name`, reads as that name with its first
 * letters missing, rather than initials that happen to sit in a longer word ("NYC" in "Onycha"). It
 * does in two cases:
 *
 * - It is the geography's whole own name but for the first letter: "ulsa" for Tulsa, "hio" for Ohio.
 * - It has five or more letters that run to the end of a word: "anorhaven village" in "Manorhaven
 *   village".
 *
 * `ownLength` is how much of `name` is the geography's own, before its type. Initials with a type
 * after them ("LA County" in "Tuscola County") are still initials, so with fewer than five letters
 * in the geography's own name the term reads as a name only when it holds more of the word it starts
 * in than it leaves out ("rigg County" in "Trigg County").
 */
export const readsCutShort = (term: string, name: string, ownLength: number): boolean =>
  name.slice(1, ownLength) === term ||
  (letterCount(term) >= CUT_SHORT_LETTERS &&
    occurrences(term, name).some((at) => {
      const end = at + term.length;
      if (!endsWordAt(name, end)) return false;
      const own = letterCount(name.slice(at, Math.min(end, ownLength)));
      if (own >= CUT_SHORT_LETTERS) return true;
      let start = at;
      while (start > 0 && WORD_CHARACTER.test(name.charAt(start - 1))) start--;
      return own > letterCount(name.slice(start, at));
    }));
