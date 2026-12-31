/**
 * @fileoverview The layout of a full GEOID at each level whose GEOID carries its parents — the
 * parent codes its prefix holds and the width of the level's own code after them — and the reading
 * of a `geography_fips` list against a call's scope, which sends each GEOID member as its level
 * code under the parents it names. The 2000 Census files list a whole-number tract by 4 digits where every
 * other vintage lists 6, so a tract code, alone or inside a GEOID, goes out in the vintage's form.
 * @module mcp-server/tools/geoid-layout
 */

import type { SuppliedParent } from '@/services/census-api/types.js';

/** The width the Census stores each parent code at, in the order a GEOID carries them. */
const PARENT_WIDTHS = {
  state: 2,
  county: 3,
  tract: 6,
} as const satisfies Record<SuppliedParent, number>;

/** The dataset and vintage year a call reads. */
export interface Vintage {
  readonly dataset: string;
  readonly year: number;
}

/**
 * Whether a vintage lists a whole-number tract — one whose 6-digit code ends in 00, as Tract 71 is
 * "007100" — by the 4 digits before the 00, answering the 6-digit code with nothing. The 2000 Census
 * files do this. Across every state, DC, and Puerto Rico, dec/pl lists 40,786 of its 66,304 tracts in
 * 4 digits and none of the other 25,518 ends in 00, so the two forms never name different tracts.
 * acs/acs5 2009, drawn on the same 2000 tracts, lists all 6 digits.
 */
function shortensWholeTracts({ dataset, year }: Vintage): boolean {
  return year === 2000 && (dataset === 'dec/pl' || dataset === 'dec/sf1' || dataset === 'dec/sf3');
}

/** A 6-digit tract code in the form the vintage lists it: "007100" is "0071" on dec/pl 2000. */
function tractAsListed(code: string, vintage: Vintage): string {
  return shortensWholeTracts(vintage) && /^\d{4}00$/.test(code) ? code.slice(0, 4) : code;
}

/** A level's GEOID: the codes of its parents, outermost first, then the level's own code. */
export interface GeoidLayout {
  /** Matches the level's own code whole: the characters the Census serves in it. */
  readonly codeCharacters: RegExp;
  /** Characters in the level's own code, the last part of the GEOID. */
  readonly codeWidth: number;
  /** The parents whose codes the GEOID opens with, outermost first. */
  readonly parents: readonly SuppliedParent[];
  /** Characters in the whole GEOID. */
  readonly width: number;
}

/** Every parent code, and the own code of most levels, is digits only. */
const DIGITS = /^\d+$/;

/** A congressional district: digits, or "ZZ" for the part of a state no district covers. */
const CONGRESSIONAL_DISTRICT = /^[\dA-Z]+$/;

/**
 * A state legislative district: digits and uppercase letters (Alaska's senate "00B", Massachusetts'
 * "D18", "ZZZ" for the part of a state no district covers), and the hyphen of Vermont's house
 * districts ("A-1"). The Census matches the code literally, case included, so a lowercase letter
 * names no district.
 */
const LEGISLATIVE_DISTRICT = /^[\dA-Z-]+$/;

const layoutOf = (
  parents: SuppliedParent[],
  codeWidth: number,
  codeCharacters = DIGITS,
): GeoidLayout => ({
  parents,
  codeCharacters,
  codeWidth,
  width: parents.reduce((sum, parent) => sum + PARENT_WIDTHS[parent], codeWidth),
});

/** The tract level's layout, whose own code is the tract. */
const TRACT = layoutOf(['state', 'county'], 6);

/**
 * The levels whose GEOID is a fixed chain of parent codes followed by the level's own code, keyed
 * by level name in lowercase. No level answers its GEOID as a `for=` member, so reading one as its
 * parts never changes what a call that worked before asks for.
 */
const LAYOUTS: ReadonlyMap<string, GeoidLayout> = new Map([
  ['county', layoutOf(['state'], 3)],
  ['place', layoutOf(['state'], 5)],
  ['school district (elementary)', layoutOf(['state'], 5)],
  ['school district (secondary)', layoutOf(['state'], 5)],
  ['school district (unified)', layoutOf(['state'], 5)],
  ['school district administrative area', layoutOf(['state'], 5)],
  ['state legislative district (upper chamber)', layoutOf(['state'], 3, LEGISLATIVE_DISTRICT)],
  ['state legislative district (lower chamber)', layoutOf(['state'], 3, LEGISLATIVE_DISTRICT)],
  ['economic place', layoutOf(['state'], 8)],
  ['workforce investment area', layoutOf(['state'], 6)],
  ['congressional district', layoutOf(['state'], 2, CONGRESSIONAL_DISTRICT)],
  ['county subdivision', layoutOf(['state', 'county'], 5)],
  ['estate', layoutOf(['state', 'county'], 5)],
  ['tract', TRACT],
  ['block group', layoutOf(['state', 'county', 'tract'], 1)],
  ['block', layoutOf(['state', 'county', 'tract'], 4)],
]);

/**
 * An economic place on `abscs` 2017, listed by its 5-digit place code alone (Seattle is `63000`).
 * Every other vintage that publishes the level puts the 3-digit county ahead of it (`03363000`).
 */
const PLACE_CODED_ECONOMIC_PLACE = layoutOf(['state'], 5);

/** Every level a GEOID is read at, in table order — the list a tool description names. */
export const GEOID_LEVELS: readonly string[] = [...LAYOUTS.keys()];

/**
 * The 11 levels in `LAYOUTS` whose Census `ucgid` uses a fixed `0000` variant
 * (`<display>0000US<geoid>`), mapped to the exact `geoLevelDisplay` from `geography.json` that
 * confirms it. Matching `geoLevelDisplay` excludes `ecnbasic` 2012/2017 `place`, which publishes
 * `E60` with an embedded county code (`E600000US<state><county><place>`) rather than `160`.
 *
 * School district administrative areas on SAIPE have no ucgid support. The legislative levels
 * (`congressional district`, `state legislative district (upper
 * chamber)`, `state legislative district (lower chamber)`) use vintage-specific 4-character
 * variants (`5001800`, `610U800`, `620L800`, …) not published in `geography.json` or
 * `variables.json`, so `<display>0000US...` returns HTTP 204 and they stay excluded.
 */
const FIXED_UCGID_DISPLAYS: ReadonlyMap<string, string> = new Map([
  ['county', '050'],
  ['county subdivision', '060'],
  ['estate', '06V'],
  ['block', '100'],
  ['tract', '140'],
  ['block group', '150'],
  ['place', '160'],
  ['economic place', 'E60'],
  ['school district (elementary)', '950'],
  ['school district (secondary)', '960'],
  ['school district (unified)', '970'],
]);

/**
 * The fixed `0000`-variant summary-level code for `level` when cross-parent `ucgid` synthesis is
 * supported, or undefined for levels with vintage-specific variants or no GEOID layout.
 */
export function fixedUcgidDisplay(level: string): string | undefined {
  return FIXED_UCGID_DISPLAYS.get(level.trim().toLowerCase());
}

/**
 * The GEOID layout of a level, matched the way the Census API matches level names, as `vintage`
 * lists it. Without one, the layout every other vintage shares, whose parents are the same.
 */
export function geoidLayout(level: string, vintage?: Vintage): GeoidLayout | undefined {
  const name = level.trim().toLowerCase();
  return name === 'economic place' && vintage?.dataset === 'abscs' && vintage.year === 2017
    ? PLACE_CODED_ECONOMIC_PLACE
    : LAYOUTS.get(name);
}

/** Where a level's GEOID carries a tract: as the level's own code, as a parent, or nowhere. */
function tractPartOf(layout: GeoidLayout): 'code' | 'parent' | undefined {
  if (layout === TRACT) return 'code';
  return layout.parents.includes('tract') ? 'parent' : undefined;
}

/**
 * The width of a level's GEOID when it carries a whole-number tract in the 4 digits the vintage
 * lists it by — 2 short of the full width — or undefined where the vintage or the level has no such
 * form.
 */
export function shortGeoidWidth(level: string, vintage: Vintage): number | undefined {
  if (!shortensWholeTracts(vintage)) return;
  const layout = geoidLayout(level);
  if (!layout || !tractPartOf(layout)) return;
  return layout.width - 2;
}

/** A GEOID read as the parent codes it carries and the level's own code. */
export interface GeoidParts {
  readonly code: string;
  readonly parents: Readonly<Partial<Record<SuppliedParent, string>>>;
}

/**
 * Read a trimmed `member` as a GEOID of `level`: exactly the level's GEOID width, its parents all
 * digits and its own code the characters the Census serves at that level — digits, or at a district
 * level the letters (and in a state legislative district the hyphen) it also uses. On a vintage that
 * lists a whole-number tract in 4 digits, a GEOID 2 digits shorter at a level whose GEOID carries a
 * tract is read as carrying that 4-digit tract. The tract comes back in 6 digits either way, so
 * GEOIDs and the scope compare as one code. A bare level code, `*`, or a code at an unsupported
 * level passes through.
 */
export function splitGeoid(
  level: string,
  member: string,
  vintage: Vintage,
): GeoidParts | undefined {
  const layout = geoidLayout(level, vintage);
  if (!layout) return;
  const tract = tractPartOf(layout);
  const short = member.length === shortGeoidWidth(level, vintage);
  const office =
    vintage.dataset === 'bps' && level.trim().toLowerCase() === 'place' && member.length === 8;
  if (member.length !== layout.width && !short && !office) return;
  // A whole-number tract's 4 digits are its 6-digit code without the trailing 00.
  const widened = (code: string) => (short ? `${code}00` : code);
  const parents: Partial<Record<SuppliedParent, string>> = {};
  let at = 0;
  for (const parent of layout.parents) {
    const end = at + (parent === 'tract' && short ? 4 : PARENT_WIDTHS[parent]);
    const code = member.slice(at, end);
    parents[parent] = parent === 'tract' ? widened(code) : code;
    at = end;
  }
  const code = member.slice(at);
  if (!DIGITS.test(member.slice(0, at)) || !layout.codeCharacters.test(code)) return;
  return { parents, code: tract === 'code' ? widened(code) : code };
}

/**
 * Canonicalize a GEOID containing a 4-digit Census 2000 tract, including a legacy input GEOID.
 */
export function canonicalGeoid(level: string, entry: string, vintage: Vintage): string {
  if (entry.length !== shortGeoidWidth(level, vintage)) return entry;
  const geoid = splitGeoid(level, entry, vintage);
  if (!geoid) return entry;
  const { state, county, tract } = geoid.parents;
  return [state, county, tract, geoid.code].join('');
}

/**
 * A comparison entry in the form the vintage's rows carry it: a canonical GEOID or a bare tract
 * code as published. Legacy short GEOIDs and canonical ones match the same row.
 */
export function listedForm(level: string, entry: string, vintage: Vintage): string {
  return geoidLayout(level) === TRACT
    ? canonicalGeoid(level, tractAsListed(entry, vintage), vintage)
    : canonicalGeoid(level, entry, vintage);
}

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * The sentence saying which codes were read in the 4-digit form Census 2000 lists a whole-number
 * tract by, so a row carrying "0071" reads as the tract written "007100". `read` maps each code as
 * written to the form it was read as; an empty map says nothing.
 */
export function describeShortenedTracts(
  { dataset, year }: Vintage,
  read: ReadonlyMap<string, string>,
): string | undefined {
  if (read.size === 0) return;
  const pairs = [...read].map(([written, listed]) => `"${written}" was read as "${listed}"`);
  return `${dataset} (${year}) lists a census tract whose 6-digit code ends in 00 by its first 4 digits, so ${LIST.format(pairs)}.`;
}

/** The parent codes a call is scoped by, padded; `*` spans every code and is never compared. */
export type GeoidScope = Readonly<Record<SuppliedParent, string | undefined>>;

/** One distinct member of a `geography_fips` list. */
export interface GeoidMember {
  /**
   * Set for a GEOID naming a parent other than the concrete one the scope gives, which is sent as
   * written: the parents that differ, outermost first, the GEOID's own parts, and the scope's codes
   * for those parents as given.
   */
  readonly conflict?: {
    readonly parents: readonly SuppliedParent[];
    readonly geoid: GeoidParts;
    readonly scope: Readonly<Partial<Record<SuppliedParent, string>>>;
  };
  /** The member as written, trimmed. */
  readonly given: string;
  /**
   * What is sent for it: the level code of a GEOID whose parents the scope gives, else `given` — a
   * tract code in the form the vintage lists it.
   */
  readonly sent: string;
}

/**
 * The codes a comma-separated `geography_fips` lists, each trimmed, in the order written. A blank
 * member — the empty one a leading, doubled, or trailing comma leaves, or one of spaces — names no
 * geography and is dropped, so a value of nothing but blanks and commas lists none.
 */
export function listedGeographyFips(geographyFips: string): string[] {
  return geographyFips.split(',').flatMap((member) => member.trim() || []);
}

/** A `geography_fips` list read against a call's scope. */
export interface GeoidReading {
  /** Omitted or wildcard parents the GEOIDs name more than one code for, in order. */
  readonly disagreements: ReadonlyMap<SuppliedParent, readonly string[]>;
  /**
   * What to send: `geography_fips` unchanged when no member was read and none was blank, else each
   * sent code once — empty when every member was blank.
   */
  readonly geographyFips: string;
  /** The distinct members, in the order written, blank ones dropped. */
  readonly members: readonly GeoidMember[];
  /**
   * The parents to send: the scope, with each omitted parent the members' GEOIDs all name filled
   * in, and its tract in the form the vintage lists it.
   */
  readonly scope: GeoidScope;
  /**
   * Each tract code written in 6 digits — alone, in tract_fips, or inside a full-width GEOID — that
   * went out in the 4 the vintage lists it by, as written → as sent, in order of first mention.
   */
  readonly shortened: ReadonlyMap<string, string>;
}

/**
 * Read each member of a comma-separated `geographyFips` that is a full GEOID of `level` as its
 * parents plus its level code. A parent the scope omits is filled in only when every member is a
 * GEOID and they all name the same code for it. A GEOID is then sent as its level code when every
 * parent it carries matches a concrete scope code; one that contradicts a concrete code is sent as
 * written, with the contradiction recorded; one under a `*` or still-missing parent is sent as
 * written. Bare codes, `*`, and levels with no layout pass through untouched, except that a tract
 * code — a bare one at the tract level, the scope's tract, or a GEOID's — goes out in the form the
 * vintage lists it. Parents compare with a tract in 6 digits, whichever width the input carries.
 * A blank member is dropped before any of this (`listedGeographyFips`), so it neither goes out as
 * an empty `for=` code nor keeps the other members' GEOIDs from filling in a parent.
 */
export function readGeoids(
  level: string,
  geographyFips: string,
  given: GeoidScope,
  vintage: Vintage,
): GeoidReading {
  const nonBlank = listedGeographyFips(geographyFips);
  // Fewer codes than comma-separated parts means a blank one was dropped, so the value as written
  // would send an empty code.
  const blankDropped = nonBlank.length < geographyFips.split(',').length;
  const written = [...new Set(nonBlank)];
  const layout = geoidLayout(level, vintage);
  const geoids = written.map((member) => splitGeoid(level, member, vintage));
  const scope: Record<SuppliedParent, string | undefined> = { ...given };
  if (scope.tract?.length === 4) scope.tract = `${scope.tract}00`;
  const disagreements = new Map<SuppliedParent, string[]>();
  if (layout && geoids.every((parts): parts is GeoidParts => parts !== undefined)) {
    for (const parent of layout.parents) {
      if (scope[parent] !== undefined && scope[parent] !== '*') continue;
      const codes = [...new Set(geoids.flatMap((parts) => parts.parents[parent] ?? []))];
      if (codes.length > 1) disagreements.set(parent, codes);
      else if (scope[parent] === undefined) scope[parent] = codes[0];
    }
  }

  const tractCodes = layout !== undefined && tractPartOf(layout) === 'code';
  const members = written.map((member, i): GeoidMember => {
    const geoid = geoids[i];
    if (!geoid || !layout) {
      return { given: member, sent: tractCodes ? tractAsListed(member, vintage) : member };
    }
    const scoped = layout.parents.map((parent) => scope[parent]);
    const parents = layout.parents.filter(
      (parent, at) =>
        scoped[at] !== undefined && scoped[at] !== '*' && scoped[at] !== geoid.parents[parent],
    );
    if (parents.length > 0) {
      const contradicted = Object.fromEntries(parents.map((parent) => [parent, given[parent]]));
      return { given: member, sent: member, conflict: { parents, geoid, scope: contradicted } };
    }
    const complete = scoped.every((code) => code !== undefined && code !== '*');
    if (!complete) return { given: member, sent: member };
    return { given: member, sent: tractCodes ? tractAsListed(geoid.code, vintage) : geoid.code };
  });

  // Only a code the caller wrote in 6 digits is named: a GEOID 2 digits short already carries the
  // 4-digit tract, and a member sent as written sent no tract of its own.
  const shortened = new Map<string, string>();
  const note = (code: string | undefined) => {
    if (code === undefined) return;
    const listed = tractAsListed(code, vintage);
    if (listed !== code) shortened.set(code, listed);
  };
  note(given.tract);
  for (const [i, member] of written.entries()) {
    const geoid = geoids[i];
    if (members[i]?.sent === member || (geoid && member.length !== layout?.width)) continue;
    note(tractCodes ? (geoid?.code ?? member) : geoid?.parents.tract);
  }

  return {
    geographyFips:
      !blankDropped && members.every((member) => member.sent === member.given)
        ? geographyFips
        : [...new Set(members.map((member) => member.sent))].join(','),
    scope: { ...scope, tract: scope.tract && tractAsListed(scope.tract, vintage) },
    members,
    disagreements,
    shortened,
  };
}

/**
 * Build a comma-separated `ucgid` list (`<display>0000US<canonicalGeoid>,...`) when `reading`
 * consists solely of conflict-free full GEOIDs of `level` and `display` matches the level's fixed
 * `0000`-variant summary level. Returns undefined if `level` has no fixed `0000` variant, `display`
 * does not match it, the vintage lists the level by a shorter code than its `ucgid` carries
 * (`E600000US5303363000` for abscs 2017's `5363000`), or any member is not a conflict-free full GEOID
 * of `level`.
 */
export function synthesizeUcgidList(
  level: string,
  display: string,
  reading: GeoidReading,
  vintage: Vintage,
): string | undefined {
  if (fixedUcgidDisplay(level) !== display) return;
  if (geoidLayout(level, vintage) === PLACE_CODED_ECONOMIC_PLACE) return;
  if (reading.members.length === 0) return;
  const geoids: string[] = [];
  for (const member of reading.members) {
    if (member.conflict) return;
    if (!splitGeoid(level, member.given, vintage)) return;
    geoids.push(canonicalGeoid(level, member.given, vintage));
  }
  return [...new Set(geoids)].map((geoid) => `${display}0000US${geoid}`).join(',');
}
