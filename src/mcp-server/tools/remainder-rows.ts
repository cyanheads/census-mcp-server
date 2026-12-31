/**
 * @fileoverview The remainder rows some Census levels publish beside their geographies: one per
 * parent, standing for the part of that parent outside every geography at the level. Both data
 * tools count them in the notice, and census_compare_geographies ranks them after every other row,
 * in GEOID order. A remainder row is one of two kinds. A placeholder stands for no geography of
 * the level and is worded that way. A residual row holds the people of that part (on ecnbasic the
 * establishments, on abscs and absnesd the firms, on timeseries/qwi/sa the jobs), which count toward
 * the parent, and is never called a placeholder.
 * @module mcp-server/tools/remainder-rows
 */

import type { CensusDataRow } from '@/services/census-api/types.js';
import { CBSA } from '@/services/census-files/permits.js';
import { UNDEFINED_SUBDIVISION } from '@/services/geography/geography-service.js';

type Row = Pick<CensusDataRow, 'geographyFips' | 'geographyName'>;

/** The dataset (as resolveDataset returns it) and level (lowercase) a result was fetched at. */
export interface RemainderScope {
  dataset: string;
  level: string;
}

/** Which rows of a level are remainder rows, and the words the notice identifies them by. */
interface Rule {
  /** Called with the first matched row and every matched row, in the order given. */
  identify: (first: Row, found: readonly Row[]) => string;
  matches: (row: Row) => boolean;
}

type RemainderLevel = Rule & {
  /** The geography each row is the remainder of. */
  parent: string;
  /** What the notice calls the level, where its own name reads badly. */
  noun?: string;
  /** The one dataset whose rows at the level follow the rule, where others publish the level. */
  dataset?: string;
} & ({ kind: 'placeholder' } | { kind: 'residual'; members: 'people' | 'establishments' | 'jobs' });

const OR = new Intl.ListFormat('en', { type: 'disjunction' });

/** Rows identified by a reserved code; the notice quotes the codes among the rows found. */
const coded = (...codes: string[]): Rule => ({
  matches: (row) => codes.includes(row.geographyFips),
  identify: (_, found) =>
    `coded geography_fips ${OR.format([...new Set(found.map((row) => `"${row.geographyFips}"`))].sort())}`,
});

/**
 * Rows identified by the name before the first comma, in any letter case, whatever their code;
 * the notice quotes the name.
 */
const named = (name: string): Rule => {
  const lower = name.toLowerCase();
  return {
    matches: ({ geographyName }) => {
      const comma = geographyName.indexOf(',');
      return (comma < 0 ? geographyName : geographyName.slice(0, comma)).toLowerCase() === lower;
    },
    identify: () => `named "${name}"`,
  };
};

/** The datasets of county balances that count firms, where ecnbasic counts establishments. */
const FIRM_DATASETS: ReadonlySet<string> = new Set(['abscs', 'absnesd']);

/**
 * A business dataset's county balance: its place code (the last five digits) is 98 and the county's
 * code. The notice quotes the first one found as the example.
 */
const countyBalance = (matches: (fips: string) => boolean): Rule => ({
  matches: (row) => matches(row.geographyFips),
  identify: ({ geographyFips }) =>
    `coded with a place part of "98" plus the county code (geography_fips "${geographyFips}" is county ${geographyFips.slice(-3)}'s)`,
});

/** The tribal subdivision level's rule, which the table keys under both of the level's names. */
const TRIBAL_SUBDIVISION: RemainderLevel = {
  kind: 'residual',
  members: 'people',
  parent: 'American Indian area',
  noun: 'tribal subdivision',
  ...coded('999'),
};

/**
 * Each level's remainder rows and the parent they fill, measured across every state, DC, and
 * Puerto Rico on acs/acs5 2024 and dec/pl and dec/dhc 2020, with dec/pl 2010 and 2000 samples.
 *
 * Placeholders carry a reserved code that appears only on rows named "… not defined" ("County
 * subdivisions not defined, Alcona County, Michigan"; "Congressional Districts not defined (119th
 * Congress), Connecticut"; "State House Districts not defined (2024); Connecticut"). A level's
 * other reserved-looking codes are real: congressional district "00" is an at-large district.
 * Their values vary, so none identifies a placeholder: most hold 0 people, Menominee County,
 * Michigan's holds 3 on dec/pl 2020, and Michigan's hold the counties' Great Lakes water on geoinfo.
 *
 * Residual rows hold real counts. School districts: "Remainder of <State>" is 99999 at all three
 * levels, and at unified "School District Not Defined, <State>" is 99997 and its 2010 "(Water)"
 * twin 99998; Vermont's 99901–99952 and New Hampshire's 99965 are real districts. A tribal
 * subdivision's "Remainder of <area>" is 999 under both names the level goes by: "tribal
 * subdivision/remainder", and "american indian tribal subdivision" on most 2010–2019 ACS 5-year
 * vintages, every one of which names each 999 row, and no other, "Remainder of …" (its 900–990
 * codes are real chapters and districts). A voting district's "Voting Districts not defined"
 * row has no code of its own — ZZZZZZ or 000000 on 2020, ZZZZZZ or none on 2010, 999999 on 2000 —
 * and dec/pl 2020 also gives 000000 to seven real precincts and 999999 to "LAKE ERIE", so the
 * name identifies it. A business dataset's county balance ("Balance of Harris County, Texas", or the
 * county itself where it holds no economic place) is place code 98 plus its county's code: the 2022
 * economic place 20198201 also carries that county as its prefix, and the 2017 and 2012 ecnbasic
 * place and 2017 abscs economic place 98201 carry no county. No ACS or decennial place code begins
 * with 98. The workforce series lists metro areas within a state and gives the jobs outside them the
 * code 99999.
 */
const REMAINDERS = new Map<string, RemainderLevel>([
  [
    'county subdivision',
    { kind: 'placeholder', parent: 'county', ...coded(UNDEFINED_SUBDIVISION) },
  ],
  ['congressional district', { kind: 'placeholder', parent: 'state', ...coded('ZZ') }],
  [
    'state legislative district (upper chamber)',
    { kind: 'placeholder', parent: 'state', ...coded('ZZZ') },
  ],
  [
    'state legislative district (lower chamber)',
    { kind: 'placeholder', parent: 'state', ...coded('ZZZ') },
  ],
  [
    'school district (elementary)',
    { kind: 'residual', members: 'people', parent: 'state', ...coded('99999') },
  ],
  [
    'school district (secondary)',
    { kind: 'residual', members: 'people', parent: 'state', ...coded('99999') },
  ],
  [
    'school district (unified)',
    { kind: 'residual', members: 'people', parent: 'state', ...coded('99997', '99998', '99999') },
  ],
  ['tribal subdivision/remainder', TRIBAL_SUBDIVISION],
  ['american indian tribal subdivision', TRIBAL_SUBDIVISION],
  [
    'voting district',
    {
      kind: 'residual',
      members: 'people',
      parent: 'county',
      ...named('Voting Districts not defined'),
    },
  ],
  [
    'economic place',
    {
      kind: 'residual',
      members: 'establishments',
      parent: 'county',
      ...countyBalance((fips) =>
        fips.length === 5
          ? fips.startsWith('98')
          : fips.length === 8 && fips.slice(3) === `98${fips.slice(0, 3)}`,
      ),
    },
  ],
  [
    'place',
    {
      kind: 'residual',
      members: 'establishments',
      parent: 'county',
      dataset: 'ecnbasic',
      ...countyBalance((fips) => fips.length === 5 && fips.startsWith('98')),
    },
  ],
  [
    CBSA,
    {
      kind: 'residual',
      members: 'jobs',
      parent: 'state',
      noun: 'metropolitan or micropolitan area',
      dataset: 'timeseries/qwi/sa',
      ...coded('99999'),
    },
  ],
]);

const n = (value: number) => value.toLocaleString('en-US');

function remainderLevel({ dataset, level }: RemainderScope): RemainderLevel | undefined {
  const entry = REMAINDERS.get(level);
  return entry && (entry.dataset === undefined || entry.dataset === dataset) ? entry : undefined;
}

/** Whether a row fetched at `scope` stands for the part of a parent outside every geography. */
export function isRemainderRow(scope: RemainderScope, row: Row): boolean {
  return remainderLevel(scope)?.matches(row) ?? false;
}

/**
 * How many of `rows` are remainder rows, and the sentence that says what they are. A result
 * holding nothing else is worded as such ("The only row is…", "All 3 rows are…"), never "1 of
 * the 1".
 */
function countRemainders(
  scope: RemainderScope,
  rows: readonly Row[],
  [singular, plural]: readonly [string, string],
) {
  const entry = remainderLevel(scope);
  if (!entry) return;
  const found = rows.filter(entry.matches);
  const [first] = found;
  if (!first) return;
  const count = found.length;
  const one = count === 1;
  const all = count === rows.length;
  const [a, some] =
    entry.kind === 'placeholder'
      ? ['a placeholder', 'placeholders']
      : ['a residual row', 'residual rows'];
  const share = all
    ? one
      ? `The only ${singular} is ${a}`
      : `All ${n(count)} ${plural} are ${some}`
    : `${n(count)} of the ${n(rows.length)} ${plural} ${one ? `is ${a}` : `are ${some}`}`;
  const noun = entry.noun ?? scope.level;
  const part = `standing for the part of ${/^[aeiou]/i.test(entry.parent) ? 'an' : 'a'} ${entry.parent} outside every ${noun}`;
  const role =
    entry.kind === 'placeholder'
      ? ` rather than for a ${noun}`
      : `, whose ${FIRM_DATASETS.has(scope.dataset) ? 'firms' : entry.members} count toward the ${entry.parent}`;
  return { count, one, all, text: `${share} ${entry.identify(first, found)}, ${part}${role}` };
}

/**
 * Word the remainder rows among a query's matched rows, which sit among the real ones in GEOID
 * order. Counted over every row matched, so each page says the same. Undefined when there are
 * none.
 */
export function describeRemainderRows(
  scope: RemainderScope,
  rows: readonly Row[],
): string | undefined {
  const found = countRemainders(scope, rows, ['row', 'rows']);
  return found && `${found.text}.`;
}

/**
 * Word the remainder rows among a comparison's matched set, `ranked` in rank order, where they
 * take the last ranks. A set of them alone takes every rank, in GEOID order, so it is not said to
 * rank last; a lone one needs no rank named. Undefined when there are none.
 */
export function describeRemainderRanks(
  scope: RemainderScope,
  ranked: readonly Row[],
): string | undefined {
  const found = countRemainders(scope, ranked, ['matched geography', 'matched geographies']);
  if (!found) return;
  if (found.all) {
    return found.one
      ? `${found.text}.`
      : `${found.text}, so they take ranks 1–${n(ranked.length)} in GEOID order in either sort direction.`;
  }
  const first = ranked.length - found.count + 1;
  return `${found.text}, so ${found.one ? `it ranks last in either sort direction, at rank ${n(first)}` : `they rank last in either sort direction, taking ranks ${n(first)}–${n(ranked.length)} in GEOID order`}.`;
}
