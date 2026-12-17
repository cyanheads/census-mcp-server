/**
 * @fileoverview How text is read as a Census code — the characters a code holds and the punctuation
 * dropped around one — and the ranking for Census variable search: a query that is a variable or
 * table code first, then whole-word matching on label and concept, with singular, plural, and
 * possessive forms folded together, an all-terms filter, a most-terms fallback, and one sort-key
 * order with no weights. The same word reading tests a predicate value's label for every word of a
 * query (`everyWordMatcher`).
 * @module services/variable-cache/variable-search
 */

import type { CensusVariable } from './types.js';

/** Result of ranking a variable set against a query. */
export interface VariableSearchResult {
  /** Variables matched as a code — the leading part of `variables` — before any limit. */
  codeMatches: number;
  /**
   * Distinct query terms the returned variables contain — every term, unless no variable held
   * them all and the search fell back to the variables that contain the most. A query that
   * matched as a code counts every term.
   */
  matchedTermCount: number;
  /** Distinct words in the query. Zero when the query holds no letters or digits. */
  termCount: number;
  /** Variables matched — the code tier and the keyword tier together — before any limit. */
  totalMatches: number;
  /** Matching variables in rank order, paged by offset and limit. */
  variables: CensusVariable[];
}

/**
 * True for a `group` naming more than one table (`"B17015,B18104,…"`). Such a column's concept
 * joins every one of those tables' concepts, so it describes none of them.
 */
export function isSharedAcrossTables(group: string | undefined): boolean {
  return group?.includes(',') ?? false;
}

/** The one table a variable belongs to, or undefined for shared and table-less columns. */
export function tableOf(variable: CensusVariable): string | undefined {
  const { group } = variable;
  return group && group !== 'N/A' && !isSharedAcrossTables(group) ? group : undefined;
}

/**
 * True for an ACS table published for Puerto Rico alone, whose ID ends in `PR` (`B05012PR`,
 * `S0701PR`, `DP02PR`, `CP02PR`, `K200501PR`). The concept does not always say so — `S2602PR`'s
 * never mentions Puerto Rico — so the ID is what is read. Most such tables have a national twin
 * without the suffix that covers the 50 states and DC. No other dataset family's table IDs end in
 * `PR`.
 */
export function isPuertoRicoTable(table: string): boolean {
  return table.endsWith('PR');
}

/**
 * Every character a column code or table ID holds: ASCII letters, digits, and `_`. Text holding any
 * other character names no column and no table in any dataset.
 */
export const CODE_CHARACTERS = /^[A-Za-z0-9_]+$/;

/** A character a code can start or end with: a letter or digit of any script, or `_`. */
const CODE_EDGE = /[\p{L}\p{N}_]/u;

/**
 * `text` less what comes before its first letter, digit, or underscore and after its last — quotes,
 * backticks, brackets, a trailing period (`"B19013_001E".` reads as `B19013_001E`); no code starts or
 * ends with one. One pass from each end, so linear in the text's length.
 */
export function stripAroundCode(text: string): string {
  const chars = Array.from(text);
  let start = 0;
  let end = chars.length;
  while (start < end && !CODE_EDGE.test(chars[start] as string)) start++;
  while (end > start && !CODE_EDGE.test(chars[end - 1] as string)) end--;
  return chars.slice(start, end).join('');
}

/**
 * The query when it is a single token — the only form a code can take — else undefined, read with
 * the punctuation around it dropped (`stripAroundCode`): `"B19013",` reads as `B19013`. Linear in
 * the query's length.
 */
export function codeToken(query: string): string | undefined {
  const token = stripAroundCode(query);
  return /^\S+$/.test(token) ? token : undefined;
}

/**
 * True for a token shaped like a Census code: a letter, then letters, digits, and underscores, with
 * at least one digit or underscore. A number (`2020`, `65`) or a hyphenated word (`covid-19`) is a
 * keyword, never a code. Letter-only words (`AGE`, `SEX`, `STATE`) are column codes on some
 * datasets and ordinary keywords everywhere, so `rankVariables` reads such a token as a code only
 * when no keyword matched it, or when it was typed in the code's own uppercase spelling.
 */
export function looksLikeCode(token: string): boolean {
  return /^\p{L}[\p{L}\p{N}_]*$/u.test(token) && /[\d_]/.test(token);
}

const byCode = (a: CensusVariable, b: CensusVariable) =>
  a.code < b.code ? -1 : a.code > b.code ? 1 : 0;

/**
 * Words ending in s that are not the plural of the word without it: "Means of Transportation" is
 * not "mean", the "States" of "United States" not "state", "news" not "new", and "Laos" not "Lao".
 */
const UNFOLDED = new Set(['means', 'states', 'news', 'laos']);

/** Endings whose `es` is dropped whole, so `businesses`, `taxes`, `churches` keep their last letters. */
const ES_ENDINGS = ['sses', 'xes', 'ches', 'shes'];

/** The singular of `women`, `men`, and a word ending in `children` (`grandchildren`). */
function irregularSingular(word: string): string | undefined {
  if (word === 'women') return 'woman';
  if (word === 'men') return 'man';
  return word.endsWith('children') ? word.slice(0, -'ren'.length) : undefined;
}

/**
 * The form a lowercase word is matched in, so its singular and plural meet: a final `ies` reads as
 * `y` (`families`), `es` after `ss`, `x`, `ch`, or `sh` is dropped (`businesses`, `taxes`), and so
 * is any other final `s` (`houses`, `bachelors`). `women`, `men`, and `children`, also at the end of
 * a word and before an s (`womens`), read as their singulars. A word ending in `ss` (`business`),
 * one of three characters or fewer (`us`, which would otherwise meet the "U" of "U.S."), and the
 * `UNFOLDED` words stay as they are. Only the word's ending is read, and a word ending in neither
 * `s` nor `n` — most of a dictionary's — returns at once.
 */
function fold(word: string): string {
  if (word.endsWith('n')) return irregularSingular(word) ?? word;
  if (!word.endsWith('s') || word.length <= 3 || word.endsWith('ss') || UNFOLDED.has(word)) {
    return word;
  }
  const stem = word.endsWith('ies')
    ? `${word.slice(0, -3)}y`
    : ES_ENDINGS.some((ending) => word.endsWith(ending))
      ? word.slice(0, -2)
      : word.slice(0, -1);
  return irregularSingular(stem) ?? stem;
}

/**
 * The words of a text in the form written. The text is lowercased, a possessive `'s` or `’s` after
 * a letter or digit is dropped, and the rest is split on every run of characters that is not a
 * letter or a digit — so `rate` matches the word "rate" and never the inside of "separated", and
 * `Total:` reads as `total`.
 */
function surfaceWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(?<=[\p{L}\p{N}])['’]s(?![\p{L}\p{N}])/gu, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * A test of whether a text holds every word of `query`, in any order, each word on both sides read
 * as `rankVariables` reads them (`surfaceWords`, then `fold`): whole words, with a word's singular,
 * plural, and possessive forms one word. `company` finds "Management of companies and enterprises",
 * and `bank holding company` finds "Offices of Bank Holding Companies". A query with no letter or
 * digit holds no word, so its test matches no text rather than every one. The query is read once,
 * here, and each text stops at the first query word it lacks, so testing many texts costs time
 * linear in the query's length plus theirs.
 */
export function everyWordMatcher(query: string): (text: string) => boolean {
  const terms = [...new Set(surfaceWords(query).map(fold))];
  if (terms.length === 0) return () => false;
  return (text) => {
    const words = new Set(surfaceWords(text).map(fold));
    return terms.every((term) => words.has(term));
  };
}

/** A word list joined for whole-word containment: `' a b c '` holds `' b '` and `' a b '`. */
const padded = (tokens: string[]) => ` ${tokens.join(' ')} `;

/**
 * A label or concept read for matching, each word list `padded`: `folded` is what a term matches,
 * its `surfaceWords` each folded (`fold`), so "bachelors", "bachelor's", and "Bachelor's" are one
 * word; `surface` is the words as written, which tell a word typed as the label spells it from one
 * reached through its fold.
 */
interface Tokens {
  folded: string;
  surface: string;
}

function tokenize(text: string): Tokens {
  const surface = surfaceWords(text);
  return { folded: padded(surface.map(fold)), surface: padded(surface) };
}

const NO_TOKENS: Tokens = { folded: '', surface: '' };

/**
 * Where the query appears in a variable, best first. A label's last `!!` segment names the row
 * itself (`Estimate!!Total:!!Hispanic or Latino`), so it equalling the query marks the variable
 * the query describes; the whole concept equalling it marks the table it describes. Every
 * placement ranks below the code tier, which `rankVariables` puts ahead of all of them.
 */
const Placement = {
  Exact: 0,
  LabelAndConcept: 1,
  Label: 2,
  Concept: 3,
  TermsOnly: 4,
} as const;

interface Candidate {
  conceptLength: number;
  depth: number;
  /** Matched query words the variable holds only in another form than the one typed. */
  foldedOnly: number;
  /** In a Puerto Rico–only table or a `B99` allocation table (see `rankVariables`). */
  narrowTable: boolean;
  placement: (typeof Placement)[keyof typeof Placement];
  variable: CensusVariable;
}

/**
 * Rank `variables` against `query`.
 *
 * `code` is the query in the dataset's own spelling when it is a single token (`codeToken`). The
 * variables whose code equals it, or whose single table (`tableOf`) does, form a code tier in code
 * order ahead of every keyword match, and are not repeated among them: `B19013` returns
 * `B19013_001E` then `B19013_001M`. A token without a digit or underscore takes the code tier when
 * the keyword search matched nothing, so `POPGROUP` and `popgroup` find their column; otherwise
 * only when it was typed exactly as the dataset spells the code and its keyword matches leave a
 * variable of it out or reach one only through a fold. So `STATE` on `dec/dhc` leads the six labels
 * holding "state" with the column labelled "Geography", while `state` and `State` return those six
 * alone; `BENEFIT` on `ecnbasic` leads with its column, labelled "Total fringe benefits", which
 * "benefit" reaches only through the plural, while `benefit` leads with `BENPEB`, whose label holds
 * "benefit" as typed; and `AGE` on `pep/charv` keeps its keyword order, since its label holds "age".
 * Once the code tier matched, a most-terms keyword fallback is dropped: the query matched whole,
 * and the variables holding only some of its words are noise beside it.
 *
 * A term matches a whole word of the label or of the concept, each read folded (`Tokens`), so
 * singular, plural, and possessive forms match one another. A variable without a concept — a
 * column shared across tables, whose concept joins every table's — matches on its label alone. A
 * margin of error matches on its estimate's label: its own opens with `Margin of Error!!`, and
 * those three words would otherwise rank it alone above its estimate whenever the query holds one
 * of them ("median value of") that the estimate does not.
 * A result contains every distinct term; when no variable does, the result is the variables that
 * contain the most terms, and `matchedTermCount` says how many that was.
 *
 * Results sort on six keys in order. First, fewer matched terms held only in another form than the
 * one typed: a variable holding the word as typed ranks ahead of one reached only through its
 * singular, plural, or possessive form, so folding adds matches without displacing the ones the
 * query spelled — `securities` leads with the B24 rows for securities sales agents ahead of every
 * "Social Security" row, and `times` with the B12505 "times married" rows ahead of every "Travel
 * Time" row, while `security` and `time` keep those rows first. A word typed in two forms counts
 * as typed where either appears. Then where the query phrase appears (see `Placement`), read on the
 * words as written for a variable holding every matched word as typed — so those rank among
 * themselves as a search without folding ranks them — and on folded words for the rest. Then fewer
 * `!!` segments in the label, then a table other than a Puerto Rico–only one (`isPuertoRicoTable`)
 * or a `B99` allocation table, then a shorter concept, then the code. Those two kinds of ACS table
 * cover Puerto Rico alone or count imputed answers, and their concepts run shorter than the
 * national table's ("Nativity in Puerto Rico" beside "Nativity in the United States"), so without
 * the fourth key they lead common queries; placement still puts one first when the query names it
 * ("nativity in puerto rico"). The last key puts an estimate ahead of its tied margin of error,
 * since `…E` sorts before `…M`.
 */
export function rankVariables(
  variables: ReadonlyMap<string, CensusVariable>,
  query: string,
  limit: number,
  code?: string,
  offset = 0,
): VariableSearchResult {
  const typed = surfaceWords(query);
  const queryWords = typed.map(fold);
  // Each term with the forms the query typed it in: `grandchild grandchildren` is one term, typed
  // as either.
  const forms = new Map<string, string[]>();
  typed.forEach((surface, i) => {
    const term = queryWords[i] as string;
    const termForms = forms.get(term) ?? [];
    if (!termForms.includes(` ${surface} `)) termForms.push(` ${surface} `);
    forms.set(term, termForms);
  });
  const terms = [...forms.keys()];
  if (terms.length === 0) {
    return { variables: [], totalMatches: 0, codeMatches: 0, matchedTermCount: 0, termCount: 0 };
  }

  const phrase = padded(queryWords);
  const bare = queryWords.join(' ');
  const typedQuery = { phrase: padded(typed), bare: typed.join(' ') };
  let best = 0;
  let tier: Candidate[] = [];

  // A table's concept repeats on every one of its variables (acs/acs5 carries ~1,200 distinct
  // concepts across ~57,000 entries), so each distinct string is tokenized once per search.
  const tokenized = new Map<string, Tokens>();
  const normalize = (text: string) => {
    let value = tokenized.get(text);
    if (value === undefined) {
      value = tokenize(text);
      tokenized.set(text, value);
    }
    return value;
  };

  for (const variable of variables.values()) {
    const estimate = variable.estimateCode ? variables.get(variable.estimateCode) : undefined;
    const labelText = estimate?.label ?? variable.label;
    const labelTokens = normalize(labelText);
    const conceptTokens = variable.concept === undefined ? NO_TOKENS : normalize(variable.concept);
    const label = labelTokens.folded;
    const concept = conceptTokens.folded;

    let count = 0;
    let foldedOnly = 0;
    for (const [term, termForms] of forms) {
      const word = ` ${term} `;
      if (!label.includes(word) && !concept.includes(word)) continue;
      count++;
      const held = termForms.some(
        (form) => labelTokens.surface.includes(form) || conceptTokens.surface.includes(form),
      );
      if (!held) foldedOnly++;
    }
    if (count === 0 || count < best) continue;
    if (count > best) {
      best = count;
      tier = [];
    }

    // A variable holding every matched word as typed is placed on its words as written, as a
    // search without folding would place it; one reached through a fold, on its folded words.
    const asTyped = foldedOnly === 0;
    const placed = asTyped
      ? { label: labelTokens.surface, concept: conceptTokens.surface, ...typedQuery }
      : { label, concept, phrase, bare };
    const segments = labelText.split('!!');
    const lastSegment = surfaceWords(segments.at(-1) ?? '');
    const inLabel = placed.label.includes(placed.phrase);
    const inConcept = placed.concept.includes(placed.phrase);
    const placement =
      (asTyped ? lastSegment : lastSegment.map(fold)).join(' ') === placed.bare ||
      placed.concept.trim() === placed.bare
        ? Placement.Exact
        : inLabel && inConcept
          ? Placement.LabelAndConcept
          : inLabel
            ? Placement.Label
            : inConcept
              ? Placement.Concept
              : Placement.TermsOnly;

    const table = tableOf(variable);
    tier.push({
      variable,
      foldedOnly,
      placement,
      depth: segments.length,
      narrowTable: table !== undefined && (isPuertoRicoTable(table) || table.startsWith('B99')),
      conceptLength: variable.concept?.length ?? 0,
    });
  }

  tier.sort(
    (a, b) =>
      a.foldedOnly - b.foldedOnly ||
      a.placement - b.placement ||
      a.depth - b.depth ||
      Number(a.narrowTable) - Number(b.narrowTable) ||
      a.conceptLength - b.conceptLength ||
      byCode(a.variable, b.variable),
  );

  const asCode =
    code === undefined
      ? []
      : [...variables.values()].filter((v) => v.code === code || tableOf(v) === code).sort(byCode);
  const heldAsTyped = new Set(tier.filter((c) => c.foldedOnly === 0).map((c) => c.variable));
  const codeTier =
    code !== undefined &&
    (looksLikeCode(code) ||
      tier.length === 0 ||
      (codeToken(query) === code && asCode.some((v) => !heldAsTyped.has(v))))
      ? asCode
      : [];

  if (codeTier.length === 0) {
    return {
      variables: tier.slice(offset, offset + limit).map((c) => c.variable),
      totalMatches: tier.length,
      codeMatches: 0,
      matchedTermCount: best,
      termCount: terms.length,
    };
  }

  const inCodeTier = new Set(codeTier);
  const ranked = [
    ...codeTier,
    ...(best === terms.length
      ? tier.map((c) => c.variable).filter((variable) => !inCodeTier.has(variable))
      : []),
  ];
  return {
    variables: ranked.slice(offset, offset + limit),
    totalMatches: ranked.length,
    codeMatches: codeTier.length,
    matchedTermCount: terms.length,
    termCount: terms.length,
  };
}
