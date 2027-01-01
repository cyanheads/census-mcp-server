/**
 * @fileoverview Geography resolution service. Converts place names and addresses to
 * Census FIPS codes using TIGERweb MapServer REST API and Census Geocoder.
 * @module services/geography/geography-service
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  defaultIsTransient,
  fetchWithTimeout,
  type RequestContext,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import {
  type CensusRequestContext as Context,
  censusCallContext,
} from '@/services/census-api/census-request.js';
import { latestYearOf } from '@/services/variable-cache/variable-cache-service.js';
import {
  AP_ABBREVIATIONS,
  apKey,
  apSegmentState,
  fold,
  foldAlike,
  OKINA_OR_APOSTROPHE,
  plainMarks,
  SEPARATORS,
  saintSpellings,
  stripMarks,
  undotted,
} from './name-folding.js';
import {
  holdsWholeWords,
  leavesOutLeadingWord,
  readsCutShort,
  startsWordOf,
  withPrefixApart,
} from './name-words.js';
import { placeAliases } from './place-aliases.js';
import type {
  AddressAreaField,
  CountyPlace,
  GeocoderMatch,
  GeocoderResult,
  GeocoderRow,
  GeographyType,
  NamesakeCheck,
  ResolvedGeography,
  TigerwebFeature,
  TigerwebResponse,
} from './types.js';
import { ADDRESS_AREA_FIELDS, GEOGRAPHY_TYPES } from './types.js';
import {
  currentPostalCode,
  STATE_ABBR_TO_FIPS,
  STATE_FIPS_TO_ABBR,
  STATE_NAME_TO_ABBR,
  statePostalCode,
} from './us-states.js';

/** Root of the TIGERweb ArcGIS services — the `TIGERweb` folder and the `Econ` folder beside it. */
const TIGERWEB_SERVICES = 'https://tigerweb.geo.census.gov/arcgis/rest/services';
const GEOCODER_BASE = 'https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress';

/** The two upstreams a resolution calls, as an error names them mid-sentence. */
type GeographyUpstream = 'TIGERweb' | 'the Census Geocoder';

/**
 * What a request to each upstream is logged as, and the longest one attempt at it waits — less
 * once the resolution's upstream budget has less left.
 */
const UPSTREAM_REQUESTS = {
  TIGERweb: { operation: 'GeographyService.requestTigerweb', attemptTimeoutMs: 10_000 },
  'the Census Geocoder': { operation: 'GeographyService.resolveAddress', attemptTimeoutMs: 15_000 },
} as const satisfies Record<GeographyUpstream, { operation: string; attemptTimeoutMs: number }>;

/** An upstream as an error's first words name it — "TIGERweb", "The Census Geocoder". */
const subjectOf = (upstream: GeographyUpstream) =>
  `${upstream.charAt(0).toUpperCase()}${upstream.slice(1)}`;

/** The step after an upstream failed in a way a later call can outlast. */
const retryHint = (upstream: GeographyUpstream) =>
  `Retry the request; if it keeps failing, ${upstream} is temporarily unavailable.`;

/** The body the Census Geocoder answers a request it rejects with. */
const GeocoderRejectionSchema = z.object({ errors: z.array(z.string()).min(1) });

/**
 * The wait an HTTP failure's Retry-After asked for, as the fetch layer captured it, ready to spread
 * into the error rebuilt from it — the caller sees it as `data.retryAfter` and a `retry after` term.
 */
const upstreamWait = (error: McpError) =>
  error.data?.retryAfter === undefined ? undefined : { retryAfter: error.data.retryAfter };

/**
 * Label a transport failure of TIGERweb or the Census Geocoder — an HTTP error status, a network
 * error, or a per-attempt timeout, after the retries `withRetry` gave it — with the
 * `resolution_unavailable` reason census_resolve_geography declares, under the ServiceUnavailable
 * code it declares that reason with, and the step that follows. A status is retryable exactly when
 * `defaultIsTransient`, the predicate `withRetry` retries on, calls it transient — 408, 425, 429,
 * and every 5xx but 501, which declares the method absent; any other status refuses the request as
 * sent and is not. The upstream's body never reaches the error: the status is the diagnosis, beside
 * the wait its Retry-After asked for when it sent one. The resolution's upstream budget running out
 * partway through a request's attempts and backoffs is {@link budgetSpent}. A caller cancellation,
 * and every failure this service already classified (an HTML page, an unparseable body, an ArcGIS
 * error), pass through unchanged.
 */
function upstreamFailure(error: unknown, upstream: GeographyUpstream, ctx: Context): unknown {
  if (ctx.signal.aborted || !(error instanceof McpError)) return error;
  if (error.data?.reason === 'retry_deadline_exceeded' && ctx.censusBudget) {
    return budgetSpent(ctx.censusBudget, upstream, error);
  }
  const source = error.data?.errorSource;
  const attempts = typeof error.data?.retryAttempts === 'number' ? error.data.retryAttempts : 1;
  const subject = subjectOf(upstream);
  const tries = attempts > 1 ? ` on all ${attempts} attempts` : '';
  const labelled = {
    reason: 'resolution_unavailable',
    ...(attempts > 1 && { retryAttempts: attempts }),
  };

  if (source === 'FetchHttpError') {
    const status = error.data?.status;
    const retryable = defaultIsTransient(error);
    return new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      `${subject} answered HTTP ${String(status)}${tries}.`,
      {
        ...labelled,
        status,
        retryable,
        ...upstreamWait(error),
        recovery: {
          hint: retryable
            ? retryHint(upstream)
            : 'The request was refused rather than failing transiently, so retrying it unchanged gets the same status. Resolve the geography by another name or level, or pass FIPS codes already in hand straight to the data tools.',
        },
      },
      { cause: error },
    );
  }
  if (source === 'FetchNetworkErrorWrapper' || source === 'FetchTimeout') {
    const failed =
      source === 'FetchTimeout'
        ? `did not answer within ${UPSTREAM_REQUESTS[upstream].attemptTimeoutMs / 1000} s`
        : 'could not be reached';
    return serviceUnavailable(
      `${subject} ${failed}${tries}.`,
      { ...labelled, retryable: true, recovery: { hint: retryHint(upstream) } },
      { cause: error },
    );
  }
  return error;
}

/**
 * The failure of a request the resolution's upstream budget ran out on, before it was sent or
 * partway through its attempts and backoffs: `resolution_unavailable`, with the call-deadline
 * fields the Census data tools' budget expiry carries.
 */
function budgetSpent(
  budget: NonNullable<Context['censusBudget']>,
  upstream: GeographyUpstream,
  cause?: unknown,
): McpError {
  const deadlineMs = budget.expiresAtMs - budget.startedAtMs;
  return serviceUnavailable(
    `${subjectOf(upstream)} did not finish answering within the call's ${deadlineMs / 1000} s upstream budget.`,
    {
      reason: 'resolution_unavailable',
      retryable: true,
      deadlineMs,
      elapsedMs: Date.now() - budget.startedAtMs,
      callDeadlineExceeded: true,
      recovery: { hint: retryHint(upstream) },
    },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Milliseconds left of the resolution's upstream budget as a request is about to start; unbounded
 * on a context that carries none. A spent budget fails the request before it is sent, while a
 * caller that has already cancelled still reaches the transport, which reports the cancellation.
 */
function budgetLeftMs(ctx: Context, upstream: GeographyUpstream): number {
  if (!ctx.censusBudget) return Number.POSITIVE_INFINITY;
  const leftMs = ctx.censusBudget.expiresAtMs - Date.now();
  if (leftMs <= 0 && !ctx.signal.aborted) throw budgetSpent(ctx.censusBudget, upstream);
  return Math.max(1, leftMs);
}

/**
 * A request TIGERweb or the Census Geocoder could not answer — any failure labelled
 * `resolution_unavailable`, a refusal and a spent budget included — for a lookup the resolution
 * can do without.
 */
const upstreamUnavailable = (error: unknown): error is McpError =>
  error instanceof McpError && error.data?.reason === 'resolution_unavailable';

/** A missing code is nonretryable too. Only a failed HTTP request carries a status. */
function respellingFailure({ data }: McpError) {
  if (data?.callDeadlineExceeded) return 'deadline';
  if (data?.retryable === true) return 'transient';
  if (data?.retryable === false) return data.status === undefined ? 'incomplete' : 'refused';
  return 'unknown';
}

/**
 * The whole statement the Census Geocoder answers with when it refuses a request parameter this
 * server sets — "Invalid vintage in request", "Invalid benchmark in request". Matched whole, since a
 * statement about the address can quote words of it ("1 Vintage Ave").
 */
const SERVER_SET_PARAMETER = /^Invalid (?:vintage|benchmark) in request$/i;

/**
 * A request the Census Geocoder rejected (HTTP 400) is about the address — it states why, as it
 * does for one past its 100-character limit — so it is a validation error carrying that statement,
 * not an unavailable upstream. The exception is a rejected vintage or benchmark, which the server
 * sets: the vintage follows acs/acs5's latest year, which the geocoder can stop serving, and no
 * change to the address gets past that, so it is `resolution_unavailable` and not retryable.
 * Anything else goes to {@link upstreamFailure}.
 */
function geocoderFailure(error: unknown, ctx: Context): unknown {
  if (
    ctx.signal.aborted ||
    !(error instanceof McpError) ||
    error.data?.errorSource !== 'FetchHttpError' ||
    error.data?.status !== 400
  ) {
    return upstreamFailure(error, 'the Census Geocoder', ctx);
  }
  let statements: string[] = [];
  try {
    const parsed = GeocoderRejectionSchema.safeParse(JSON.parse(String(error.data.body)));
    if (parsed.success) statements = parsed.data.errors;
  } catch {
    // An unparseable body states nothing; the rejection itself is still the answer.
  }
  const stated = statements.length > 0 ? statements.join('; ') : undefined;
  if (statements.some((statement) => SERVER_SET_PARAMETER.test(statement.trim()))) {
    return serviceUnavailable(
      `The Census Geocoder refused the request this server sent: ${stated}.`,
      {
        reason: 'resolution_unavailable',
        status: 400,
        retryable: false,
        upstreamMessage: stated,
        ...upstreamWait(error),
        recovery: {
          hint: 'Every street address fails this way until the server asks for a vintage and benchmark the geocoder serves; resolve the city or county by name instead (e.g., "Seattle, WA"), or pass FIPS codes already in hand straight to the data tools.',
        },
      },
      { cause: error },
    );
  }
  return validationError(
    `The Census Geocoder rejected the address${stated ? `: ${stated}` : ''}.`,
    {
      reason: 'address_rejected',
      status: 400,
      ...(stated && { upstreamMessage: stated }),
      ...upstreamWait(error),
      recovery: {
        hint: 'Send a shorter or corrected address — house number, street, city, state, and ZIP code are enough — or resolve the city or county by name instead (e.g., "Seattle, WA").',
      },
    },
    { cause: error },
  );
}

/**
 * The January 2022 boundaries (the ACS 2022 vintage) an economic place's county prefix is read
 * from. Both sides of the county test come from this one vintage: the 2022 Economic Census
 * delineates its places on 2022 boundaries, and a place and a county drawn from the same vintage
 * share their common edges exactly, so an interior test finds no sliver along a county line.
 */
const BOUNDARIES_2022 = {
  service: 'TIGERweb/tigerWMS_ACS2022',
  incorporatedPlaces: 24,
  censusDesignatedPlaces: 26,
  countySubdivisions: 18,
  counties: 78,
} as const;

const ECONOMIC_PLACE = 'economic place' satisfies GeographyType;
const COUNTY_SUBDIVISION = 'county subdivision' satisfies GeographyType;

/**
 * The step after an economic place's 8-digit code could not be completed from TIGERweb: read it off
 * the state's own ecnbasic 2022 rows, by the place code the error's message states. `parentFips` is
 * the `parent_fips` clause — the state's code, quoted, or how to choose one.
 */
const economicPlaceListing = (parentFips: string) =>
  `Query ecnbasic 2022 at geography_level "economic place" with geography_fips "*", parent_fips ${parentFips}, and an industry predicate, and take the row whose code ends in the place code.`;

/**
 * The twelve states whose county subdivisions — towns and townships — are general-purpose local
 * governments that can perform the same functions as incorporated places, which the Census
 * publishes everywhere it publishes places (Census geography glossary, "County Subdivision"). Only
 * a name with one of these suffixes auto-detects to the subdivision level: elsewhere a subdivision
 * is a statistical census county division or a township without a place's powers — nonfunctioning,
 * or a government such as an Ohio or Illinois township — and would displace a closer answer
 * ("Winston, NC" is Winston-Salem, not Winston township).
 */
const GOVERNMENT_SUBDIVISION_STATES = new Set([
  'CT',
  'ME',
  'MA',
  'MI',
  'MN',
  'NH',
  'NJ',
  'NY',
  'PA',
  'RI',
  'VT',
  'WI',
]);

/** A trailing "Township" in an uppercased subdivision term — "CLINTON TOWNSHIP". */
const TRAILING_TOWNSHIP = / TOWNSHIP$/;

/** A name holding the word "County" or "Parish", in any case — "Macon-Bibb County", "County Line". */
const COUNTY_WORD = /\b(?:county|parish)\b/i;

/** The folded NAME of a Michigan charter township — "clinton charter township". */
const CHARTER_TOWNSHIP = / charter township$/;

/** TIGERweb's "County subdivisions not defined" placeholder rows, one per county they fill. */
export const UNDEFINED_SUBDIVISION = '00000';

/** Joins the levels a lookup tried — "place or county", "place, county, or county subdivision". */
const LEVEL_LIST = new Intl.ListFormat('en', { type: 'disjunction' });

/**
 * One TIGERweb layer group — the fields a level exposes and the WHERE clauses it accepts.
 *
 * Field availability differs per layer and a clause naming an absent field is answered with
 * HTTP 200 carrying an ArcGIS error body, not an empty result, so scoping is declared here
 * rather than assumed: `STUSAB` exists only on the state layer, and the CBSA and CSA layers
 * carry no `STATE` at all. `BASENAME` is the unqualified name ("Seattle" for `NAME` "Seattle
 * city") and is present on every layer.
 */
interface TigerwebLayerSpec {
  /** Layer holding this level's census-designated places, when it has one. */
  cdpLayer?: number;
  /** Attribute holding this level's own code, and the width that code zero-pads to. */
  codeField: string;
  codeLength: number;
  /** Layer carries `COUNTY`, so a county FIPS can scope the query. */
  countyScoped: boolean;
  /** Layer IDs making up this level — queried together, since a level can span two of them. */
  layers: number[];
  /**
   * The form every name on this level takes, when the Census generates it from the level's code
   * rather than a name anyone gave it — no such name starts with a number.
   */
  namedByCode?: string;
  outFields: string;
  /** MapServer service, relative to the TIGERweb services root (`TIGERweb/…` or `Econ/…`). */
  service: string;
  /**
   * Layer has no `STATE` field but spells the states it spans into `NAME` ("Aberdeen, WA Micro
   * Area"), so a state suffix scopes the rows after the fetch instead of the WHERE clause.
   */
  stateInName: boolean;
  /** Layer carries `STATE`, so a state suffix on the name can scope the query. */
  stateScoped: boolean;
  /**
   * Layer's names include what a caller can write another way — Saint abbreviations ("St. Louis
   * city"), accented letters ("Doña Ana County"), hyphens ("Athens-Clarke County"), or a first word
   * spelled out ("Fort Worth city") — so a lookup that finds no row is retried in those spellings.
   * Tract and ZCTA names are generated from their codes, and a state resolves through its name or
   * postal code exactly, where a wildcard retry of "WA" would match every state with a W in it.
   */
  variantRetries: boolean;
}

/** TIGERweb layer config per geography type. */
const TIGERWEB_LAYERS = {
  state: {
    service: 'TIGERweb/State_County',
    layers: [0],
    outFields: 'NAME,BASENAME,STATE,STUSAB',
    codeField: 'STATE',
    codeLength: 2,
    stateScoped: true,
    countyScoped: false,
    stateInName: false,
    variantRetries: false,
  },
  county: {
    service: 'TIGERweb/State_County',
    layers: [1],
    outFields: 'NAME,BASENAME,STATE,COUNTY',
    codeField: 'COUNTY',
    codeLength: 3,
    stateScoped: true,
    countyScoped: true,
    stateInName: false,
    variantRetries: true,
  },
  // The Census `place` level is incorporated places (layer 4 of Places_CouSub_ConCity_SubMCD)
  // and census-designated places (layer 5) together — layer 0 is Estates, layer 1 County
  // Subdivisions.
  place: {
    service: 'TIGERweb/Places_CouSub_ConCity_SubMCD',
    layers: [4, 5],
    cdpLayer: 5,
    outFields: 'NAME,BASENAME,STATE,PLACE',
    codeField: 'PLACE',
    codeLength: 5,
    stateScoped: true,
    countyScoped: false,
    stateInName: false,
    variantRetries: true,
  },
  // Every state has county subdivisions: towns and townships that govern like places in twelve of
  // them; elsewhere census county divisions (CCDs), nonfunctioning townships, and township
  // governments with narrower powers. FUNCSTAT tells a government (A) from the rest.
  'county subdivision': {
    service: 'TIGERweb/Places_CouSub_ConCity_SubMCD',
    layers: [1],
    outFields: 'NAME,BASENAME,STATE,COUNTY,COUSUB,FUNCSTAT',
    codeField: 'COUSUB',
    codeLength: 5,
    stateScoped: true,
    countyScoped: true,
    stateInName: false,
    variantRetries: true,
  },
  tract: {
    service: 'TIGERweb/Tracts_Blocks',
    layers: [0],
    namedByCode: '"Census Tract <number>"',
    outFields: 'NAME,BASENAME,STATE,COUNTY,TRACT',
    codeField: 'TRACT',
    codeLength: 6,
    stateScoped: true,
    countyScoped: true,
    stateInName: false,
    variantRetries: false,
  },
  // Metropolitan (layer 3) and micropolitan (layer 4) areas are one Census level split across
  // two layers, so both are queried — a name can match either and neither layer knows the other.
  'metropolitan statistical area/micropolitan statistical area': {
    service: 'TIGERweb/CBSA',
    layers: [3, 4],
    outFields: 'NAME,BASENAME,GEOID,CBSA',
    codeField: 'GEOID',
    codeLength: 5,
    stateScoped: false,
    countyScoped: false,
    stateInName: true,
    variantRetries: true,
  },
  'combined statistical area': {
    service: 'TIGERweb/CBSA',
    layers: [0],
    outFields: 'NAME,BASENAME,GEOID,CSA',
    codeField: 'GEOID',
    codeLength: 3,
    stateScoped: false,
    countyScoped: false,
    stateInName: true,
    variantRetries: true,
  },
  'consolidated city': {
    service: 'TIGERweb/Places_CouSub_ConCity_SubMCD',
    layers: [3],
    outFields: 'NAME,BASENAME,STATE,CONCITY',
    codeField: 'CONCITY',
    codeLength: 5,
    stateScoped: true,
    countyScoped: false,
    stateInName: false,
    variantRetries: true,
  },
  // 2020 Census ZCTAs. A ZCTA is named by its code, so it is matched on GEOID rather than
  // NAME, and the layer carries no STATE — a ZCTA can straddle a state line.
  'zip code tabulation area': {
    service: 'TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA',
    layers: [1],
    namedByCode: '"ZCTA5 <code>"',
    outFields: 'NAME,BASENAME,GEOID,ZCTA5',
    codeField: 'GEOID',
    codeLength: 5,
    stateScoped: false,
    countyScoped: false,
    stateInName: false,
    variantRetries: false,
  },
  // The 2022 Economic Census places — incorporated places and minor civil divisions (layer 2),
  // CDPs (layer 3), and each county's balance (layer 4) — which list every economic place
  // whether or not it has published data. Its code is 8 digits, the county and then PLACE; the
  // layers carry no COUNTY, so economicPlaceCounty finds the prefix.
  'economic place': {
    service: 'Econ/EconPlaces',
    layers: [2, 3, 4],
    cdpLayer: 3,
    outFields: 'NAME,BASENAME,STATE,PLACE',
    codeField: 'PLACE',
    codeLength: 5,
    stateScoped: true,
    countyScoped: false,
    stateInName: false,
    variantRetries: true,
  },
} satisfies Record<GeographyType, TigerwebLayerSpec>;

/**
 * New York City's five boroughs, keyed by their folded name, each coextensive with one New York
 * county — TIGERweb holds exactly one county subdivision, the borough, in each of the five. Three
 * are published under a different county name, so the county level asks for that name instead.
 * The relationship has been fixed since 1914, when Bronx County was split from New York County
 * (Richmond borough became Staten Island in 1975, the county keeping its name), so this table
 * does not drift with TIGERweb vintages the way a spelling alias would.
 */
const NYC_BOROUGHS = new Map<string, { borough: string; county: string; countyFips: string }>([
  ['brooklyn', { borough: 'Brooklyn', county: 'Kings', countyFips: '047' }],
  ['manhattan', { borough: 'Manhattan', county: 'New York', countyFips: '061' }],
  ['staten island', { borough: 'Staten Island', county: 'Richmond', countyFips: '085' }],
  ['bronx', { borough: 'The Bronx', county: 'Bronx', countyFips: '005' }],
  ['queens', { borough: 'Queens', county: 'Queens', countyFips: '081' }],
]);

/**
 * Connecticut's eight counties, keyed by their folded name. The Census replaced them with nine
 * planning regions (110–190) from the 2022 vintages on, but every vintage through 2021 — the 2020
 * Census included — still publishes these codes. Current TIGERweb holds only the planning regions,
 * so the county level answers these names from this table without a request. The list is closed:
 * Connecticut abolished county government in 1960, and no later vintage brings the codes back.
 */
const CONNECTICUT_COUNTIES_BEFORE_2022 = new Map<string, { name: string; countyFips: string }>([
  ['fairfield', { name: 'Fairfield County', countyFips: '001' }],
  ['hartford', { name: 'Hartford County', countyFips: '003' }],
  ['litchfield', { name: 'Litchfield County', countyFips: '005' }],
  ['middlesex', { name: 'Middlesex County', countyFips: '007' }],
  ['new haven', { name: 'New Haven County', countyFips: '009' }],
  ['new london', { name: 'New London County', countyFips: '011' }],
  ['tolland', { name: 'Tolland County', countyFips: '013' }],
  ['windham', { name: 'Windham County', countyFips: '015' }],
]);

/** Candidates listed in an `ambiguous_name` error, or in a `no_match` for letters inside words. */
const MAX_CANDIDATES = 10;

/** The levels whose names repeat within a state, so only the county tells two rows apart. */
const COUNTY_SEPARATED: ReadonlySet<GeographyType> = new Set(['tract', COUNTY_SUBDIVISION]);

/**
 * The states a CBSA or CSA name spans — `MO-KS` out of "Kansas City, MO-KS Metro Area".
 *
 * Every name on those layers carries exactly one comma, followed by the hyphenated state list
 * and the area suffix, so the list is the segment between them.
 */
const NAME_STATE_LIST = /,\s*([A-Z]{2}(?:-[A-Z]{2})*)\b/;

/** A state suffix spelled as two-letter abbreviations, one or a hyphenated list, either case. */
const STATE_LIST_SUFFIX = /^[A-Za-z]{2}(?:\s*-\s*[A-Za-z]{2})*$/;

/**
 * The uppercase two-letter list that ends a name with no comma — "Washington DC", "Seattle XX-WA" —
 * matched in time linear in the name's length.
 */
const bareListStart = (name: string): number | undefined => {
  // The name is trimmed. Walk back one code and separator at a time.
  let end = name.length;
  while (end > 2) {
    const start = end - 2;
    if (!/^[A-Z]{2}$/.test(name.slice(start, end))) return;
    end = start;
    while (end > 0 && /\s/.test(name.charAt(end - 1))) end--;
    if (name.charAt(end - 1) !== '-') return end < start ? start : undefined;
    end--;
    while (end > 0 && /\s/.test(name.charAt(end - 1))) end--;
  }
  return;
};

/** The state a name's suffix scopes its lookup by. */
interface SuffixState {
  /** Postal code of the first state or territory the suffix names. */
  abbr: string;
  /** Only a lone code without a comma can double as part of a subdivision name. */
  bareCode?: boolean;
  fips: string;
  /** The suffix as the caller's hint should echo it — "GA", or a list such as "NE-IA". */
  label: string;
  /**
   * Read only from an AP abbreviation a period marks, with no comma ("Lee Mont."), so the name read
   * whole can still be the answer ({@link GeographyService.resolveUnmarked}).
   */
  marked?: true;
}

/**
 * A name with its trailing state split off — or, when the suffix is shaped like a list of postal
 * codes but names no state or territory ("Vancouver, BC"), the whole name with that suffix noted,
 * since nothing it names can scope the lookup.
 */
type SplitName =
  | { placeName: string; state: SuffixState; unrecognizedSuffix?: never }
  | { placeName: string; state?: never; unrecognizedSuffix?: string };

/**
 * The state a two-letter list scopes by: its first member that is a state or territory postal code,
 * a retired one included — "XX-WA" is Washington. `undefined` when no member is one.
 */
const listState = (list: string): SuffixState | undefined => {
  const label = list.toUpperCase();
  for (const member of label.split('-')) {
    const abbr = currentPostalCode(member.trim());
    const fips = STATE_ABBR_TO_FIPS[abbr];
    if (fips) return { abbr, fips, label };
  }
  return undefined;
};

/**
 * A name split at its last comma when a place comes before it — the segment after it is where a
 * state is written ("Seattle, WA"). `undefined` for a name with no comma or nothing before it.
 */
const commaSuffix = (name: string) => {
  const comma = name.lastIndexOf(',');
  if (comma === -1) return;
  const placeName = name.slice(0, comma).trim();
  return placeName ? { placeName, suffix: name.slice(comma + 1).trim() } : undefined;
};

const ZCTA = 'zip code tabulation area' satisfies GeographyType;

/** A 5-digit ZIP, or a ZIP+4 whose first five digits name the ZCTA. */
const ZIP_CODE = /^(\d{5})(?:-\d{4})?$/;

/** An address already ending in a ZIP or ZIP+4, which a hint asking for one would send back unchanged. */
const TRAILING_ZIP = /\b\d{5}(?:-\d{4})?\s*$/;

/**
 * The base letters the accent retry wildcards, since a `LIKE` has no accent-insensitive comparison:
 * the base of every accented character in the TIGERweb names the retry searches — county, place,
 * county subdivision, consolidated city, CBSA, CSA, and economic place (ñ, í, ó, ü, á, å, ö, ú) —
 * but E and C, measured on 2026-12-17. E and C are common in names, and TIGERweb writes them
 * accented in only 18 (é, č), so a `_` for each would widen many a retry to every row in its scope
 * ("Ace, TX" to every Texas place); the rows holding É or Č are matched on their own instead
 * (`MATCHED_ALONE`).
 */
const ACCENTED_BASE_LETTERS = new Set(['A', 'I', 'N', 'O', 'U']);

/**
 * Every character the wildcard retry sends as `_`: the accented letters' bases, and the characters
 * a caller and TIGERweb write for one another — a space for a hyphen ("Winston Salem" for
 * Winston-Salem), and an apostrophe for an ʻokina or the other way round ("Hawai'i County" for
 * Hawaiʻi County, "Fagaʻalu" for Faga'alu).
 */
const WILDCARDED = new Set([...ACCENTED_BASE_LETTERS, ' ', '-', "'", 'ʻ']);

/**
 * The characters TIGERweb writes into names that the accent retry's pattern does not stand in for,
 * every one on the layers the retry searches, measured on 2026-12-17: É and Č (U+00C9, U+010C),
 * whose base letters the pattern keeps; the ʻokina of "Hawaiʻi County" and "Kauaʻi County" and the
 * apostrophe of about a hundred names ("Prince George's County"), which a caller can leave out,
 * where a `_` stands only for a character the caller typed; and the dot above that "Utqiaġvik"
 * stores as a character of its own (U+0307). The retry's request matches each on its own, which
 * brings back every row in its scope holding one — a few dozen at most — for the fold to read.
 */
const MATCHED_ALONE: readonly string[] = ['\u00c9', '\u010c', 'ʻ', "'", '\u0307'];

/** One spelling of the searched name — the `LIKE` body sent and how its rows are read back. */
interface SearchTerm {
  /**
   * Further uppercased `LIKE` bodies the same request ORs in — on the wildcard term, the name with
   * its ʻokina and apostrophes dropped, and each of `MATCHED_ALONE`.
   */
  alternates?: readonly string[];
  /** Term the exact-name preference compares rows against. */
  exactTerm: string;
  /** Additional spellings that must match a whole name to count, never a substring. */
  exactVariants?: { kind: 'prefix' | 'pt'; names: string[] };
  /** Uppercased `LIKE` body, without the surrounding `%`; `_` may stand in for a `WILDCARDED` one. */
  pattern: string;
  /**
   * Pattern wildcards characters, so keep only rows whose name, folded the way `foldAlike` folds
   * it, contains the term folded the same way — and compare exact names, and where the term starts
   * a word, that way too.
   */
  wildcarded?: boolean;
}

/** A TIGERweb row, tagged with the layer it came from. */
type LayerFeature = TigerwebFeature & { layer: number };

/** Each reading of a name can outlast a missing layer if another spelling resolves it. */
interface LayerSearch {
  unavailable?: McpError;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTigerwebFeature = (value: unknown): value is TigerwebFeature =>
  isPlainObject(value) && isPlainObject(value.attributes);

const hasNonEmptyString = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().length > 0;

/**
 * Every `findMatches` layer requests both `NAME` and its level's `codeField`; a row carrying
 * neither (such as `{ attributes: {} }`) is incomplete rather than a matchable geography.
 */
const hasLayerIdentity = (attrs: TigerwebFeature['attributes'], codeField: string): boolean => {
  if (hasNonEmptyString(attrs.NAME)) return true;
  const code = attrs[codeField];
  return hasNonEmptyString(code) || (typeof code === 'number' && Number.isFinite(code));
};

function unusableLayer(message: string, search?: LayerSearch): TigerwebFeature[] {
  const error = serviceUnavailable(message, {
    reason: 'resolution_unavailable',
    recovery: { hint: 'Try the full name or another geography type.' },
  });
  if (!search) throw error;
  search.unavailable = error;
  return [];
}

/** A completed query with no matches has an empty features array. */
function layerFeatures(response: TigerwebResponse, search?: LayerSearch): TigerwebFeature[] {
  if (!isPlainObject(response) || !Array.isArray(response.features)) {
    return unusableLayer('TIGERweb returned no feature list for the layer.', search);
  }
  if (!response.features.every(isTigerwebFeature)) {
    return unusableLayer('TIGERweb returned a malformed feature row for the layer.', search);
  }
  return response.features;
}

/**
 * The rows one level query narrowed to, before {@link GeographyService.settle} resolves them —
 * one row is the geography, several are `ambiguous_name`.
 */
interface LevelMatch {
  /** The New York City borough the county level was queried through, by its county's name. */
  borough?: string;
  /**
   * Every row is a census-designated place named exactly the term. A CDP is a statistical area
   * rather than a government, so it answers only when no later level has an exact row: "Arlington,
   * VA" is Arlington County, whose whole area the Arlington CDP repeats.
   */
  cdpOnly: boolean;
  /**
   * Every row is named exactly the term, rather than a longer name the term starts a word of — or,
   * in a `midWord` match, holds inside one.
   */
  exact: boolean;
  features: LayerFeature[];
  geographyType: GeographyType;
  /** Every row the query found for the term, before {@link LevelMatch.features} narrowed them. */
  held?: LayerFeature[];
  /** The row is one of Connecticut's counties before 2022, from the fixed table. */
  legacyCounty?: true;
  /**
   * A `midWord` match whose letters read as no row's name: in none do they start at a capital inside
   * a word ("Lennan County" in "McLennan County") or run on as that name cut short
   * ({@link readsCutShort}). Once the search completes, such rows are no answer, with a state in the
   * name or without: "NYC" is no Onycha town, nor "OKC, OK" Bokchito town.
   */
  lettersOnly?: true;
  /**
   * The term starts no word of any row's name and sits only inside one ("W Hartford" in "New
   * Hartford Center CDP", "Kalb" in "DeKalb city"), so no row is plainly the name asked for. Such a
   * match answers only when no respelling finds a row the name starts a word of.
   */
  midWord: boolean;
  /** The name as the caller gave it. */
  name: string;
  /**
   * Every row's name holds more than the term reads as: the term sits inside a word ("Kalb" in
   * "DeKalb city"), starts one and ends early ("Cedar Rapid" in "Cedar Rapids city"), or leaves out
   * the name's first word ("Hollywood" in "West Hollywood city").
   */
  partOfName?: true;
  /** The rows the chain's place level found under the same spelling before this county answered. */
  placeRows?: LayerFeature[];
  /** The spelling the rows were found under. */
  term: SearchTerm;
}

/** What every level query of one lookup shares. */
interface NameLookup {
  countyFips: string | undefined;
  ctx: Context;
  layerSearch?: LayerSearch;
  /** The name as the caller gave it — for `ambiguous_name` and a row with no `NAME`. */
  name: string;
  /** The level the caller set, when they set one — auto-detection leaves it undefined. */
  requestedType: GeographyType | undefined;
  /** Make each TIGERweb request once, without retries — for a check the answer can do without. */
  singleAttempt?: true;
  split: SplitName;
}

/** One stage of a name lookup — the name as given, its respellings, or the whole name. */
type MatchStage = () => Promise<LevelMatch | null | undefined>;

/**
 * The name read again whole, in place of an outcome its marked state settled on — `stateScoped`
 * returns that outcome or throws it ({@link GeographyService.resolveUnmarked}).
 */
type UnmarkedReading = (stateScoped: () => ResolvedGeography) => Promise<ResolvedGeography>;

/** Every code a street address resolves to: its geography without the matched address or point. */
type AddressCodes = Omit<ResolvedGeography, 'name' | 'latitude' | 'longitude' | 'addressMatches'>;

/** A geocoder match with the codes it resolves to. */
interface LocatedMatch {
  codes: AddressCodes;
  match: GeocoderMatch;
}

/** The geocoder matches that sit in the same core geographies, in the geocoder's order. */
type CoreGroup = [LocatedMatch, ...LocatedMatch[]];

const AREA_FIELDS: ReadonlySet<string> = new Set(ADDRESS_AREA_FIELDS);

/** The core codes a match resolves to — every code but its area codes — as one comparable key. */
const coreKey = (codes: AddressCodes) =>
  JSON.stringify(Object.entries(codes).filter(([field]) => !AREA_FIELDS.has(field)));

/** The state list a CBSA or CSA `BASENAME` ends in — ", OR" off "Bend, OR". */
const BASENAME_STATE_LIST = /,\s*[A-Z]{2}(?:-[A-Z]{2})*$/;

/** A name holding no letter or digit names nothing. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * The United States as an address writes it: "USA", "U.S.A.", "US", "U.S.", "United States", and
 * "United States of America", in any case.
 */
const COUNTRY = String.raw`(?:u\.? ?s\.?(?: ?a\.?)?|united states(?: of america)?)`;

/** A whole segment that is the United States. */
const COUNTRY_SEGMENT = new RegExp(`^${COUNTRY}$`, 'i');

/**
 * A ZIP code or ZIP+4 ending a name, after a space or comma, with the country an address line can
 * follow it with ("98109 USA").
 */
const ZIP_TAIL = new RegExp(String.raw`[ ,] ?\d{5}(?:-\d{4})?(?: ${COUNTRY})?$`, 'i');

/**
 * Whether the period before `end` closes an initialism — the last of "S.N.P.J." — and so belongs to
 * the name.
 */
const closesInitialism = (spelling: string, end: number) =>
  /\. ?[A-Za-z]$/.test(spelling.slice(Math.max(0, end - 4), end - 1));

/**
 * An AP abbreviation ending a name after a space, written with a period — "Wash.", "W.Va", "W Va."
 * — read in the last {@link MARKED_AP_SPAN} characters.
 */
const MARKED_AP = / (W\. ?Va\.?|W ?Va\.|[A-Za-z]+\.)$/i;

/** A space and the longest form {@link MARKED_AP} reads ("Calif.", "W. Va."). */
const MARKED_AP_SPAN = 7;

/**
 * The state an AP abbreviation ending `spelling` before `end` names, and where the abbreviation
 * starts, when a period marks it and no comma comes before it — "Seattle Wash.", "Charleston W.Va".
 * Without a comma the period is what tells the abbreviation from a last word of the name ("Lee
 * Mont" is a Virginia CDP). An uppercase two-letter code is no such mark: with or without the period
 * it is a bare postal code ("Seattle WA."), which can also end a subdivision's own name.
 */
const markedAbbreviation = (spelling: string, end = spelling.length) => {
  const from = Math.max(0, end - MARKED_AP_SPAN);
  const marked = MARKED_AP.exec(spelling.slice(from, end));
  const form = marked?.[1];
  if (!marked || !form || /^[A-Z]{2}\.$/.test(form)) return;
  const start = from + marked.index + 1;
  if (spelling.lastIndexOf(',', start) !== -1) return;
  const abbr = AP_ABBREVIATIONS.get(apKey(form));
  const state = abbr && listState(abbr);
  return state && { start, state };
};

/**
 * The name without the sentence punctuation a document leaves after it: spaces and a run of commas,
 * semicolons, colons, and periods — all but a period that closes an initialism or marks an AP
 * abbreviation written without a comma ({@link markedAbbreviation}).
 */
const withoutTrailingPunctuation = (spelling: string) => {
  let end = spelling.length;
  for (;;) {
    const last = spelling.charAt(end - 1);
    const punctuation =
      last === '.'
        ? !closesInitialism(spelling, end) && !markedAbbreviation(spelling, end)
        : last !== '' && ' ,;:'.includes(last);
    if (!punctuation) return spelling.slice(0, end);
    end--;
  }
};

/**
 * The name without the United States after its last comma ("Seattle, WA, USA") — the one country the
 * Census covers, so it narrows nothing.
 */
const withoutCountry = (spelling: string) => {
  const comma = spelling.lastIndexOf(',');
  return comma >= 0 && COUNTRY_SEGMENT.test(spelling.slice(comma + 1).trim())
    ? spelling.slice(0, comma)
    : spelling;
};

/**
 * First words TIGERweb spells out ("Fort Worth city", "North Las Vegas city"), by the abbreviation a
 * document writes them in. Only "Mt. Bullion CDP" (CA) and "E. Lopez CDP" (TX) start with one in
 * TIGERweb, measured on 2026-12-16, and the name as written finds those before any respelling.
 */
const SPELLED_OUT_FIRST_WORDS = new Map([
  ['FT', 'Fort'],
  ['MT', 'Mount'],
  ['PT', 'Point'],
  ['N', 'North'],
  ['S', 'South'],
  ['E', 'East'],
  ['W', 'West'],
]);

/** A first word of one or two letters, with or without its period, followed by a space. */
const ABBREVIATED_FIRST_WORD = /^([A-Za-z]{1,2})\.? (?=\S)/;

/**
 * The name with its first word spelled out — "Ft. Worth" is "Fort Worth" — or undefined when that
 * word is none of `SPELLED_OUT_FIRST_WORDS`.
 */
const spelledOutFirstWord = (name: string) => {
  const abbreviated = ABBREVIATED_FIRST_WORD.exec(name);
  const word = abbreviated && SPELLED_OUT_FIRST_WORDS.get(abbreviated[1]?.toUpperCase() ?? '');
  return word ? `${word} ${name.slice(abbreviated[0].length)}` : undefined;
};

/**
 * The New York City borough a name gives, when its state suffix is New York — "Brooklyn", "The
 * Bronx", or the Census's own "Queens borough" form.
 */
const nycBorough = ({ placeName, state }: SplitName) =>
  state?.abbr === 'NY'
    ? NYC_BOROUGHS.get(
        fold(placeName)
          .replace(/\s+/g, ' ')
          .replace(/^the /, '')
          .replace(/\s+borough$/, ''),
      )
    : undefined;

/**
 * The Connecticut county before 2022 a name gives, when its state suffix is Connecticut and the
 * name says "County" or the caller asked for the county level. A bare "Fairfield, CT" found at the
 * county level of an auto-detected chain is left to the current geographies — Fairfield town —
 * since this table would otherwise end the chain on county 001 before the subdivision level.
 */
const connecticutCountyBefore2022 = ({ placeName, state }: SplitName, countyRequested: boolean) => {
  if (state?.abbr !== 'CT') return;
  const folded = fold(placeName).replace(/\s+/g, ' ');
  const saysCounty = folded.endsWith(' county');
  if (!saysCounty && !countyRequested) return;
  return CONNECTICUT_COUNTIES_BEFORE_2022.get(folded.replace(/ county$/, ''));
};

/**
 * The rows a level listing asks census_query_data for: that tool's `limit` cap, so a level's names
 * come back in the fewest pages.
 */
const LISTING_LIMIT = 500;

const UPPER_CHAMBER = 'state legislative district (upper chamber)';
const LOWER_CHAMBER = 'state legislative district (lower chamber)';

/**
 * A level census_query_data queries that no TIGERweb layer here names, so a name at it can only be
 * found in the level's listing.
 */
interface UnnamedLevel {
  /** How a code at the level reads, for a caller who can write one without the listing. */
  codes?: string;
  /**
   * A district: listed within one state, its `parent_fips`, and returned for a street address
   * inside it. Urban areas and American Indian areas are listed nationally, with no parent.
   */
  district: boolean;
  /** census_query_data's `geography_level` for it — one level, or each one it is split into. */
  levels: readonly string[];
  /** What the level holds, as a hint opens on it. */
  noun: string;
  /**
   * The words a name shows the level by, matched whole in any case, the last also plural — the
   * forms the Census names the level's geographies in, and the abbreviations a caller writes.
   */
  words: readonly string[];
}

/**
 * The levels with no name lookup here — every district level of acs/acs5 and its two levels with
 * no parent — in the order a name's words are tried against them: a congressional district before
 * a state house district ("U.S. House District 7"), and one chamber before both.
 */
const UNNAMED_LEVELS: readonly UnnamedLevel[] = [
  {
    words: ['congressional district', 'u s house district', 'us house district'],
    noun: 'Congressional districts',
    levels: ['congressional district'],
    district: true,
    codes: 'A numbered district\'s code is its number in two digits ("07" for District 7).',
  },
  {
    words: ['senate district'],
    noun: 'State legislative districts',
    levels: [UPPER_CHAMBER],
    district: true,
  },
  {
    words: ['assembly district', 'house district'],
    noun: 'State legislative districts',
    levels: [LOWER_CHAMBER],
    district: true,
  },
  {
    words: ['legislative district'],
    noun: 'State legislative districts',
    levels: [UPPER_CHAMBER, LOWER_CHAMBER],
    district: true,
  },
  {
    words: ['school district', 'school dist', 'schools', 'elementary district', 'isd', 'usd'],
    noun: 'School districts',
    levels: [
      'school district (unified)',
      'school district (elementary)',
      'school district (secondary)',
    ],
    district: true,
  },
  {
    words: ['urban area', 'urbanized area', 'urban cluster'],
    noun: 'Urban areas',
    levels: ['urban area'],
    district: false,
  },
  {
    words: [
      'reservation',
      'trust land',
      'rancheria',
      'hawaiian home land',
      'alaska native village',
      'tribal statistical area',
      'tribal designated statistical area',
      'anvsa',
      'otsa',
      'sdtsa',
      'tdsa',
    ],
    noun: 'American Indian, Alaska Native, and Hawaiian home land areas',
    levels: ['american indian area/alaska native area/hawaiian home land'],
    district: false,
  },
];

/**
 * The level a name's words show, when they show one of {@link UNNAMED_LEVELS}. The name is read as
 * lowercase words between spaces, so each phrase is one substring search: time linear in the
 * name's length.
 */
const unnamedLevelShown = (spelling: string): UnnamedLevel | undefined => {
  const words = ` ${spelling.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return UNNAMED_LEVELS.find((level) =>
    level.words.some((phrase) => words.includes(` ${phrase} `) || words.includes(` ${phrase}s `)),
  );
};

/** `parent_fips` for a district listing: the state the name gives, or its state's code. */
const parentClause = (stateFips: string | undefined) =>
  stateFips ? `parent_fips "${stateFips}"` : "parent_fips set to the state's two-digit FIPS code";

/** Levels as a hint quotes them — `"a"`, `"a" or "b"`, `"a", "b", or "c"`. */
const quotedLevels = (levels: Iterable<string>) =>
  LEVEL_LIST.format([...levels].map((level) => `"${level}"`));

/** The census_query_data listing of a level with no name lookup, scoped to the state the name gives. */
const unnamedLevelRoute = (
  { codes, district, levels, noun }: UnnamedLevel,
  stateFips: string | undefined,
) => {
  const scope = district
    ? `variables GEO_ID, ${parentClause(stateFips)}, geography_fips "*", and limit ${LISTING_LIMIT}`
    : `variables GEO_ID, geography_fips "*", limit ${LISTING_LIMIT}, and no parent_fips`;
  return [
    `${noun} have no name lookup: census_query_data at geography_level ${quotedLevels(levels)} with ${scope} lists each one's name and code — page with offset until the name appears.`,
    codes,
    district && 'A street address inside the district resolves to its code.',
  ]
    .filter(Boolean)
    .join(' ');
};

/** The census_query_data listing of every level with no name lookup, for a name that shows none. */
const everyUnnamedLevelRoute = (stateFips: string | undefined) => {
  const levelsOf = (districts: boolean) =>
    new Set(
      UNNAMED_LEVELS.filter((level) => level.district === districts).flatMap((l) => l.levels),
    );
  return `Congressional, state legislative, and school districts, urban areas, and American Indian, Alaska Native, and Hawaiian home land areas have no name lookup: census_query_data lists each one's name and code with variables GEO_ID, geography_fips "*", and limit ${LISTING_LIMIT}, paged with offset until the name appears, at geography_level ${quotedLevels(levelsOf(true))} with ${parentClause(stateFips)}, or ${quotedLevels(levelsOf(false))} with no parent_fips.`;
};

/** A Census region by name, which no layer searched here holds. Its code is the same everywhere. */
const CENSUS_REGION = /^(northeast|midwest|south|west)(?: region)?$/i;
const REGION_FIPS: ReadonlyMap<string, string> = new Map([
  ['northeast', '1'],
  ['midwest', '2'],
  ['south', '3'],
  ['west', '4'],
]);

const regionCode = (name: string) =>
  REGION_FIPS.get(CENSUS_REGION.exec(name)?.[1]?.toLowerCase() ?? '');

/**
 * A congressional district written as its state's postal code and number, or `AL` for an at-large
 * seat — "WA-07", "wa-7", "WA - 07", "AK-AL". Anchored at both ends, with every quantifier
 * bounded, so it reads at most a few characters of a name.
 */
const CONGRESSIONAL_DISTRICT_CODE = /^([A-Za-z]{2}) ?- ?(\d{1,2}|al)$/i;

/**
 * The state and district a name written as a congressional district gives — the district code
 * zero-padded to the two digits census_query_data takes, or absent for an at-large seat, whose code
 * the listing gives. `undefined` unless the two letters are a state or territory postal code.
 */
const congressionalDistrictCode = (
  spelling: string,
): { stateFips: string; district?: string } | undefined => {
  const parsed = CONGRESSIONAL_DISTRICT_CODE.exec(spelling);
  const stateFips = parsed && STATE_ABBR_TO_FIPS[currentPostalCode(parsed[1]?.toUpperCase() ?? '')];
  if (!parsed || !stateFips) return;
  const district = parsed[2] ?? '';
  return /\d/.test(district) ? { stateFips, district: district.padStart(2, '0') } : { stateFips };
};

/**
 * The hint of an auto-detected miss, given the steps every miss of its kind gets (`steps`). A name
 * written as a congressional district gets the census_query_data call for it instead. A name that
 * shows a level with no name lookup leads with that level's listing, then the steps. A miss on the
 * place chain that shows none adds the listing of every such level after the steps. `literals` are
 * the values the hint quotes for the caller to send back, for the error's `literals`.
 */
const unnamedLevelHint = (
  spelling: string,
  stateFips: string | undefined,
  placeChain: boolean,
  steps: string,
): { hint: string; literals?: string[] } => {
  const district = congressionalDistrictCode(spelling);
  if (district?.district) {
    return {
      hint: `It reads as a congressional district: census_query_data at geography_level "congressional district" with parent_fips "${district.stateFips}" and geography_fips "${district.district}" queries it directly.`,
    };
  }
  if (district) {
    return {
      hint: `It reads as an at-large congressional district: census_query_data at geography_level "congressional district" with parent_fips "${district.stateFips}" and geography_fips "*" returns the state's districts — a state with an at-large seat has only that one.`,
      literals: ['*'],
    };
  }
  const shown = unnamedLevelShown(spelling);
  if (shown) {
    const otherwise = `${steps.charAt(0).toLowerCase()}${steps.slice(1)}`;
    return {
      hint: `${unnamedLevelRoute(shown, stateFips)} Otherwise, ${otherwise}`,
      literals: ['*'],
    };
  }
  return placeChain
    ? { hint: `${steps} ${everyUnnamedLevelRoute(stateFips)}`, literals: ['*'] }
    : { hint: steps };
};

/**
 * The uppercased name with every character of `WILDCARDED` sent as `_`: each letter that carries an
 * accent somewhere, each run of spaces and hyphens ("Winston - Salem" is Winston-Salem), and each
 * apostrophe and ʻokina.
 */
const wildcardVariants = (name: string) =>
  [...stripMarks(name).toUpperCase().replace(SEPARATORS, ' ')]
    .map((char) => (WILDCARDED.has(char) ? '_' : char))
    .join('');

/**
 * Joined prefixes in TIGERweb place and county names. Read the boundary from the published
 * spelling on the way back, so "De Nver" cannot invent a prefix in Denver.
 */
const PREFIX = /^(la|le|de|mc|du|mac|sea|wa)([ -]?)(?=\p{L})/iu;

function prefixVariant(name: string): string | undefined {
  const match = PREFIX.exec(name);
  if (!match) return;
  return `${match[1]}${match[2] ? '' : ' '}${name.slice(match[0].length)}`;
}

/** Point and Port have equal standing, including when the next word is itself abbreviated. */
function pointAndPort(point: string): string[] {
  const port = `Port ${point.slice('Point '.length)}`;
  return [point, ...saintSpellings(point), port, ...saintSpellings(port)];
}

export class GeographyService {
  /**
   * Resolve a place name or address to Census FIPS identifiers.
   *
   * Without an explicit `geographyType` the name is matched against an ordered chain of
   * layers (see {@link GeographyService.detectGeographyTypes}); a layer with no rows falls
   * through to the next, and so does one whose rows are longer names the name starts a word of —
   * "King, WA" finds "Kingston CDP" on the place level, which yields to "King County" named exactly
   * that, and is answered only when no later level has an exact row. A place level whose exact rows
   * are all CDPs yields the same way to an exact county, while still outranking a longer name (see
   * {@link GeographyService.preferredLevel}). A row whose name holds the name only inside a word
   * ("New Hartford Center CDP" for "W Hartford") ranks below every row the name starts a word of.
   * Before any query the name is written the way TIGERweb writes names
   * ({@link GeographyService.lookupSpelling}) and its state suffix split off; a name with no letter
   * or digit left is `name_required`, with no request made. A street address still goes to the
   * Census Geocoder as typed. Every level's name is tried as given first, so a real name on a later
   * level beats a respelling on an earlier one; only when no level has a row the name starts a word
   * of are the respellings tried ({@link GeographyService.retryTerms}), rows that hold it only inside
   * a word answer only once they find none either ({@link GeographyService.outlastMidWord}), and
   * only an exhausted chain is a `no_match` — or a finished one whose rows merely contain the name's
   * letters ("NYC" in Onycha town). A state read only from an AP abbreviation a
   * period marks, with no comma ("Lee Mont."), stands only when its lookup ends in a row the name
   * starts a word of; otherwise the name is read again whole
   * ({@link GeographyService.resolveUnmarked}).
   *
   * A `countyFips` restricts that chain to the levels whose layers carry `COUNTY`, so the
   * scope is either applied or reported — never carried past a layer that cannot express it.
   *
   * Every request a resolution makes — each level and respelling, an economic place's county test,
   * the address lookup, the namesake check — spends from one upstream budget started here, the one
   * the Census data tools' calls carry, so the call settles before an MCP client's request timeout.
   * Each attempt, backoff, and body read stops where the budget ends, and a request it runs out on
   * fails the resolution as `resolution_unavailable`; only the advisory namesake check reports
   * itself unavailable instead, a respelling tried past rows that hold the name inside a word
   * gives way to those rows with a warning. A failed whole-name reading still fails the call.
   */
  async resolveGeography(
    params: { name: string; geographyType?: GeographyType; countyFips?: string },
    caller: Context,
  ): Promise<ResolvedGeography> {
    const ctx = censusCallContext(caller);
    const { name, geographyType } = params;
    const spelling = this.lookupSpelling(name);
    if (!LETTER_OR_DIGIT.test(spelling)) {
      throw validationError(
        name.trim()
          ? 'Place name is required: the name given has no letter or digit.'
          : 'Place name is required.',
        { reason: 'name_required' },
      );
    }
    // TIGERweb stores COUNTY zero-padded, so an unpadded '51' would match nothing at all.
    const countyFips = params.countyFips?.padStart(3, '0');
    ctx.log.info('Resolving geography', { name, geographyType, countyFips });

    const isAddress = this.looksLikeAddress(spelling);
    const split = this.splitStateSuffix(spelling);
    // A name that starts with a number is a street address only to auto-detection: an explicit
    // level is searched for it by name first (see resolveNumberedName).
    const detected = geographyType
      ? [geographyType]
      : isAddress
        ? []
        : this.detectGeographyTypes(spelling, split);

    // A level with no COUNTY field answers exactly as it would have with no county named, so
    // the scope narrows the chain rather than riding along unapplied: a caller who scoped a
    // lookup must never get back a match that ignored the scope. A chain the filter empties
    // is the answer, not a licence to fall through to an unscoped layer.
    const types = countyFips
      ? detected.filter((type) => TIGERWEB_LAYERS[type].countyScoped)
      : detected;

    if (countyFips && types.length === 0) {
      throw this.countyScopeUnsupported(geographyType, isAddress, detected);
    }

    const lookup: NameLookup = { name, split, countyFips, ctx, requestedType: geographyType };
    if (isAddress) return this.resolveNumberedName(spelling, lookup);

    if (!split.state?.marked) return await this.resolveByName(spelling, types, lookup);
    let readWhole = false;
    const unmarked: UnmarkedReading = (stateScoped) => {
      readWhole = true;
      return this.resolveUnmarked(spelling, lookup, stateScoped);
    };
    try {
      return await this.resolveByName(spelling, types, lookup, unmarked);
    } catch (err) {
      // The state's lookup is the reading the period adds; the name read whole is the one made
      // before AP abbreviations were, so a state lookup that fails upstream still gives way to it.
      if (readWhole || lookup.ctx.signal.aborted || !upstreamUnavailable(err)) throw err;
      return await unmarked(() => {
        throw err;
      });
    }
  }

  /**
   * Match a name through the stages of a lookup by name. With `unmarked`, the name read again whole
   * takes the place of an outcome that is a `no_match` or only rows that hold the name inside a word
   * ({@link GeographyService.resolveUnmarked}). `missed` holds the levels already searched for the
   * name with no row, which a `no_match` names beside `types`.
   */
  private async resolveByName(
    spelling: string,
    types: GeographyType[],
    lookup: NameLookup,
    unmarked?: UnmarkedReading,
    missed: GeographyType[] = [],
  ): Promise<ResolvedGeography> {
    const { split } = lookup;
    const layerSearch: LayerSearch = {};
    const search = { ...lookup, layerSearch };
    // The name as given at every level, then its respellings — a level's respellings are tried in
    // order and its first hit stands for the level — then the whole name as a subdivision's. The
    // first stage with a row the name starts a word of answers.
    const stages: MatchStage[] = [
      () =>
        this.preferredLevel(types.map((type) => () => this.resolvePrimary(spelling, type, search))),
      () =>
        this.preferredLevel(
          types.map((type) => async () => {
            for (const term of this.retryTerms(split, type)) {
              const respelled = await this.resolveTerm(type, term, search);
              if (respelled) return respelled;
            }
            return null;
          }),
        ),
      () => this.resolveWholeSubdivision(spelling, search),
    ];
    const searched = [...missed, ...types];
    for (const [at, stage] of stages.entries()) {
      const match = await stage();
      if (!match) continue;
      if (!match.midWord) return this.answer(match, searched, lookup);
      return this.outlastMidWord(match, {
        later: stages.slice(at + 1),
        layerSearch,
        lookup,
        spelling,
        types: searched,
        ...(unmarked && { unmarked }),
      });
    }
    if (layerSearch.unavailable) throw layerSearch.unavailable;
    if (this.readsAsPlaceNext(types, lookup)) {
      return this.resolveByName(spelling, ['place'], lookup, unmarked, searched);
    }
    const noMatch = this.noMatch(spelling, searched, lookup);
    if (unmarked) {
      return unmarked(() => {
        throw noMatch;
      });
    }
    throw noMatch;
  }

  /**
   * A few CDP names end in "Tract" ("Patterson Tract"). A numbered tract never takes this
   * fallback. A name no county matched can also be a place: an auto-detected name holding
   * "County" or "Parish", which a merged city-county government's own name does ("Macon-Bibb County,
   * GA", "Augusta-Richmond County consolidated government (balance)"), as do a few places' ("Parish,
   * NY", "County Line, AL"). An ordinary county name ends its lookup at the county level, so only a
   * miss there costs the further requests, and a name that shows a level with no name lookup ("Pima
   * County School District") is no place either.
   */
  private readsAsPlaceNext(
    types: GeographyType[],
    { countyFips, requestedType, split }: NameLookup,
  ): boolean {
    if (requestedType || countyFips || types.length !== 1) return false;
    if (types[0] === 'tract') {
      return / tract(?: cdp)?$/i.test(split.placeName) && !/\d|\bcensus\b/i.test(split.placeName);
    }
    return (
      types[0] === 'county' &&
      COUNTY_WORD.test(split.placeName) &&
      !unnamedLevelShown(split.placeName)
    );
  }

  /**
   * Read a name whose state came only from an AP abbreviation a period marks, with no comma, the way
   * it was read before AP abbreviations were: whole, its trailing period dropped, with no state. A
   * last word can belong to the name — "Lee Mont." is Lee Mont CDP, in Virginia, and holds "Lee" in
   * Montana only inside "Arlee" and "Sand Coulee" — so once the state's lookup ends in a `no_match`,
   * in rows that hold the name only inside a word, or in a request that fails as
   * `resolution_unavailable`, what the whole name finds answers instead,
   * an `ambiguous_name` among its rows included. The whole name is read once, through the same
   * stages and with no further reading of its own.
   *
   * When it finds nothing, the state's outcome stands, its `no_match` hint included. When one of its
   * requests fails as `resolution_unavailable` — refused, failing transiently, timing out, or
   * outlasting the call's upstream budget — that failure stands, as it did when the whole name was
   * the only reading: the state's outcome holds the name only inside a word or not at all, so it
   * never answers for a reading that could not run. A cancelled call still fails as cancelled.
   */
  private async resolveUnmarked(
    spelling: string,
    lookup: NameLookup,
    stateScoped: () => ResolvedGeography,
  ): Promise<ResolvedGeography> {
    const whole = spelling.endsWith('.') ? spelling.slice(0, -1) : spelling;
    // Split by hand: splitStateSuffix would read a "W.Va" left behind as a state again.
    const split: SplitName = { placeName: whole };
    const detected = lookup.requestedType
      ? [lookup.requestedType]
      : this.detectGeographyTypes(whole, split);
    const types = lookup.countyFips
      ? detected.filter((type) => TIGERWEB_LAYERS[type].countyScoped)
      : detected;
    try {
      return await this.resolveByName(whole, types, { ...lookup, split });
    } catch (err) {
      if (lookup.ctx.signal.aborted) throw err;
      if (err instanceof McpError && err.data?.reason === 'no_match') return stateScoped();
      throw err;
    }
  }

  /**
   * Answer a name whose rows all hold it only inside a word from the stages after the one that found
   * them, when one finds a row the name starts a word of — "W Hartford, CT" sits inside "New
   * Hartford Center CDP" as typed, and spelled out is West Hartford town. Only when none does are
   * those rows the answer, and only when the name reads as one of theirs: "Kalb, IL" is DeKalb city
   * and "Lennan County" McLennan County, while initials that sit in a longer word ("NYC" in Onycha
   * town, "OKC, OK" in Bokchito town) are a `no_match` that lists them.
   *
   * Their answer is settled first, with any request it takes (an economic place's county test, the
   * namesake check) made before the later stages spend any of the upstream budget. A later stage's
   * request that fails as `resolution_unavailable` — refused, failing transiently, timing out, or
   * outlasting the budget — then leaves that answer standing rather than failing the call. A
   * cancelled call still fails as cancelled. With `unmarked`, the name read whole has its turn before
   * that answer stands ({@link GeographyService.resolveUnmarked}).
   */
  private async outlastMidWord(
    midWord: LevelMatch,
    {
      later,
      layerSearch,
      lookup,
      spelling,
      types,
      unmarked,
    }: {
      later: MatchStage[];
      layerSearch: LayerSearch;
      lookup: NameLookup;
      spelling: string;
      types: GeographyType[];
      unmarked?: UnmarkedReading;
    },
  ): Promise<ResolvedGeography> {
    const { ctx } = lookup;
    const settled = await this.answer(midWord, types, lookup).then(
      (result) => () => result,
      (error: unknown) => {
        if (ctx.signal.aborted) throw error;
        return (): never => {
          throw error;
        };
      },
    );
    try {
      for (const stage of later) {
        const match = await stage();
        if (match && !match.midWord) return await this.answer(match, types, lookup);
      }
      if (layerSearch.unavailable) throw layerSearch.unavailable;
    } catch (err) {
      if (ctx.signal.aborted || !upstreamUnavailable(err)) throw err;
      const fallback = () => {
        // An unfinished search says more about the match than how much of its name was typed.
        const { partialName: _, ...result } = settled();
        result.respellingUnavailable = respellingFailure(err);
        ctx.log.warning('A respelling failed, leaving a match only inside a word', {
          name: lookup.name,
          failure: result.respellingUnavailable,
        });
        return result;
      };
      return unmarked ? unmarked(fallback) : fallback();
    }
    const outcome = midWord.lettersOnly
      ? (): never => {
          throw this.noMatch(spelling, types, lookup, midWord);
        }
      : settled;
    return unmarked ? unmarked(outcome) : outcome();
  }

  /**
   * The spelling every TIGERweb lookup reads a name in — the one reading of each mark a document or
   * word processor writes a name with, before any query. Format characters and double quotation
   * marks go; every apostrophe mark becomes a straight one; a run of whitespace, `%`, or `_` becomes
   * one space; and every dash a hyphen. Then what a document leaves after the state goes, from the
   * end: sentence punctuation (a period that closes an initialism, or marks an AP abbreviation of a
   * state written without a comma, stays), the United States after the last comma, and a ZIP code
   * or ZIP+4 (and a country after it) that follows a state; and a postal code written with periods
   * ("D.C.") loses them. Each step reads the name once, or only its end, so the whole takes time
   * linear in the name's length.
   */
  private lookupSpelling(name: string): string {
    const countryless = withoutTrailingPunctuation(
      withoutCountry(withoutTrailingPunctuation(plainMarks(name))),
    );
    return undotted(withoutTrailingPunctuation(this.withoutZipCode(countryless)));
  }

  /**
   * The name without a ZIP code or ZIP+4 that follows its state — "Seattle, WA 98109" is "Seattle,
   * WA" — with any country written after the ZIP. A ZIP that follows no place and state stays: "WA
   * 98109" and "Seattle 98109" carry nothing that marks it as part of an address.
   */
  private withoutZipCode(spelling: string): string {
    const zip = ZIP_TAIL.exec(spelling);
    if (!zip) return spelling;
    const rest = withoutTrailingPunctuation(spelling.slice(0, zip.index));
    return this.splitStateSuffix(undotted(rest)).state ? rest : spelling;
  }

  /** A single bare code can belong to the subdivision name itself, as in "Elmwood UT". */
  private async resolveWholeSubdivision(
    spelling: string,
    lookup: NameLookup,
  ): Promise<LevelMatch | null> {
    if (lookup.requestedType !== COUNTY_SUBDIVISION || !lookup.split.state?.bareCode) return null;
    const match = await this.resolvePrimary(spelling, COUNTY_SUBDIVISION, {
      ...lookup,
      split: { placeName: spelling },
    });
    return match?.exact ? match : null;
  }

  /**
   * Resolve a name that starts with a number. Auto-detection reads it as a street address, for the
   * Census Geocoder. At an explicit level it is that level's name first: a few geographies carry a
   * leading number ("15025 UT, MN" is a Minnesota unorganized territory, a county subdivision), so
   * the level is searched for the name as given — never respelled, since no respelling suits a
   * house number and street — and only a level with no row for it sends it on to the geocoder. A
   * county scope ends the lookup there instead, since a street address takes none.
   *
   * When the geocoder follows, each query gets one attempt. A TIGERweb failure falls through to
   * the geocoder rather than failing the call: such a name is nearly always a street address, which
   * keeps most of the call's upstream budget and the answer it had before the lookup ran; the answer
   * records the level and whether the failure was transient, which is what a retry needs to check
   * the name there. Only when the geocoder matches no address either does the TIGERweb failure
   * stand, since the name was then never checked at the level asked for. A cancelled call still
   * fails as cancelled.
   */
  private async resolveNumberedName(
    spelling: string,
    lookup: NameLookup,
  ): Promise<ResolvedGeography> {
    const { countyFips, ctx, name, requestedType } = lookup;
    if (!requestedType) return this.resolveAddress(name, ctx);

    // A level named by code has no name that starts with a number, so there is none to look up.
    const { namedByCode }: TigerwebLayerSpec = TIGERWEB_LAYERS[requestedType];
    if (namedByCode) {
      if (countyFips) {
        throw validationError(
          `Every ${requestedType} is named ${namedByCode}, so "${name}" reads as a street address, and county_fips does not apply to a street address, which already resolves to one county on its own.`,
          {
            reason: 'county_scope_unsupported',
            geographyType: requestedType,
            countyFips,
            recovery: { hint: 'Drop county_fips to resolve it as a street address.' },
          },
        );
      }
      return this.resolveAddress(name, ctx);
    }

    const layerSearch: LayerSearch = {};
    const byName = async (scope: NameLookup) => {
      const search = { ...scope, layerSearch };
      const match =
        (await this.resolvePrimary(spelling, requestedType, search)) ??
        (await this.resolveWholeSubdivision(spelling, search));
      if (!match && layerSearch.unavailable) throw layerSearch.unavailable;
      return match?.lettersOnly ? null : match;
    };

    if (countyFips) {
      const match = await byName(lookup);
      if (!match) throw this.streetAddressInCounty(lookup.split, requestedType, countyFips);
      return this.answer(match, [requestedType], lookup);
    }

    let match: LevelMatch | null = null;
    let unchecked: McpError | undefined;
    try {
      match = await byName({ ...lookup, singleAttempt: true });
    } catch (err) {
      if (ctx.signal.aborted || !upstreamUnavailable(err)) throw err;
      ctx.log.warning('TIGERweb did not answer the lookup by name; resolving as a street address', {
        name,
        geographyType: requestedType,
      });
      unchecked = err;
    }
    if (match) return this.answer(match, [requestedType], lookup);

    try {
      const address = await this.resolveAddress(name, ctx);
      if (unchecked) {
        // A missing feature list says nothing about whether a retry can complete this lookup.
        address.nameLookupUnavailable = {
          level: requestedType,
          retryable:
            unchecked === layerSearch.unavailable ? undefined : unchecked.data?.retryable !== false,
        };
      }
      return address;
    } catch (err) {
      if (unchecked && err instanceof McpError && err.data?.reason === 'no_match') throw unchecked;
      throw err;
    }
  }

  /**
   * The geography a level's match resolves to, with the check for a governing county subdivision
   * of the same name where {@link GeographyService.checksNamesakes} calls for it.
   */
  private async answer(
    match: LevelMatch,
    types: GeographyType[],
    lookup: NameLookup,
  ): Promise<ResolvedGeography> {
    const region =
      !lookup.requestedType && !lookup.countyFips && !lookup.split.state
        ? regionCode(lookup.split.placeName)
        : undefined;
    const regionHint = region
      ? `For the Census region, query geography_level "region" with geography_fips "${region}".`
      : undefined;
    if (match.features.length > 1) {
      throw this.ambiguousName(match.name, match.geographyType, match.features, regionHint);
    }
    const result = await this.settle(match, lookup.ctx);
    if (regionHint) result.regionHint = regionHint;
    if (match.partOfName) result.partialName = lookup.split.placeName;
    if (this.checksNamesakes(match, result, types, lookup)) {
      const namesakes = await this.namesakeSubdivisions(match.term, lookup);
      if (namesakes) result.namesakes = namesakes;
    }
    if (match.placeRows) this.addCountyPlaces(result, match.placeRows, match.term, lookup);
    return result;
  }

  /**
   * Only aliases can cross state lines. Lake City shares a prefix with Lake County, but that
   * alone says nothing about what people call the city or which county it lies in.
   */
  private addCountyPlaces(
    result: ResolvedGeography,
    placeRows: LayerFeature[],
    term: SearchTerm,
    { split }: NameLookup,
  ): void {
    const read = term.wildcarded ? foldAlike : fold;
    const asked = read(term.exactTerm);
    const aliases: CountyPlace[] = [];
    const longer: CountyPlace[] = [];
    for (const { attributes } of placeRows) {
      const placeFips = this.levelCode(attributes, 'PLACE', 5);
      const stateFips = this.levelCode(attributes, 'STATE', 2);
      if (!placeFips || !stateFips) continue;
      if (placeAliases(attributes).some((alias) => read(alias) === asked)) {
        aliases.push({ name: attributes.NAME, placeFips, ...(!split.state && { stateFips }) });
      } else if (stateFips === result.stateFips && attributes.BASENAME) {
        const base = read(attributes.BASENAME);
        if (base === `${asked} city` || base === `${asked} town` || base === `${asked} village`) {
          longer.push({ name: attributes.NAME, placeFips });
        }
      }
    }
    const [alias, ...others] = aliases;
    const [prefix, ...more] = longer;
    if (alias) result.sameNamePlaces = [alias, ...others];
    if (prefix) result.longerPlaceNames = [prefix, ...more];
  }

  /**
   * Whether an answer gets the check for a governing county subdivision of the same name: a county
   * auto-detected through the twelve-state chain ("Plymouth, MA" is Plymouth County, and Plymouth
   * town is what the name ordinarily means), or a CDP answered at `geography_type: "place"` in one
   * of those states ("Greenwich, CT" there is the Greenwich CDP inside Greenwich town). A borough
   * is skipped — it carries its own notice, and a borough is no government.
   */
  private checksNamesakes(
    match: LevelMatch,
    result: ResolvedGeography,
    types: GeographyType[],
    { requestedType, split }: NameLookup,
  ): boolean {
    if (match.borough) return false;
    if (result.geographyType === 'county') {
      return requestedType === undefined && types.includes(COUNTY_SUBDIVISION);
    }
    return (
      requestedType === 'place' &&
      result.censusDesignatedPlace === true &&
      GOVERNMENT_SUBDIVISION_STATES.has(split.state?.abbr ?? '')
    );
  }

  /**
   * The governing county subdivisions (`FUNCSTAT` `A`) named exactly the term, within the caller's
   * state and county scope. Advisory, so one attempt: when TIGERweb cannot answer it — any failure
   * labelled `resolution_unavailable`, a refusal included — or the resolution's upstream budget runs
   * out first, the result says the check did not run rather than failing an answer already found.
   * A cancelled call still fails.
   */
  private async namesakeSubdivisions(
    term: SearchTerm,
    lookup: NameLookup,
  ): Promise<NamesakeCheck | undefined> {
    let match: LevelMatch | null;
    try {
      match = await this.resolveTerm(COUNTY_SUBDIVISION, term, { ...lookup, singleAttempt: true });
    } catch (err) {
      if (lookup.ctx.signal.aborted || !upstreamUnavailable(err)) throw err;
      return { kind: 'unavailable' };
    }
    if (!match?.exact) return;

    const subdivisions = match.features.flatMap((f) => {
      const countyFips = this.levelCode(f.attributes, 'COUNTY', 3);
      const countySubdivisionFips = this.levelCode(f.attributes, 'COUSUB', 5);
      return f.attributes.FUNCSTAT === 'A' && countyFips && countySubdivisionFips
        ? [{ name: String(f.attributes.NAME ?? ''), countyFips, countySubdivisionFips }]
        : [];
    });
    return subdivisions.length > 0 ? { kind: 'found', subdivisions } : undefined;
  }

  /**
   * Walk the chain's levels in order and pick the match that answers the name: the first level
   * with an exact row that is not only CDPs, else the first exact CDP match, else the first level
   * whose rows are longer names the name starts a word of, else the first whose rows hold it only
   * inside a word. Levels after the answer are never queried.
   */
  private async preferredLevel(
    levels: Array<() => Promise<LevelMatch | null>>,
  ): Promise<LevelMatch | undefined> {
    let fallback: LevelMatch | undefined;
    let placeRows: LayerFeature[] | undefined;
    for (const level of levels) {
      const match = await level();
      if (!match) continue;
      if (match.geographyType === 'place') placeRows = match.held;
      if (match.exact && !match.cdpOnly) {
        return placeRows && match.geographyType === 'county' ? { ...match, placeRows } : match;
      }
      if (!fallback || (fallback.midWord && !match.midWord) || (match.exact && !fallback.exact)) {
        fallback = match;
      }
    }
    return fallback;
  }

  /**
   * Build the `county_scope_unsupported` error for a `county_fips` no level reached by this
   * call can apply — only `county`, `county subdivision`, and `tract` sit inside a county, and a
   * street address resolves to a single point rather than a set a county could narrow. An explicit
   * level is the subject even for a name that starts with a number, which that level would have
   * been searched for.
   */
  private countyScopeUnsupported(
    geographyType: GeographyType | undefined,
    isAddress: boolean,
    detected: GeographyType[],
  ) {
    const subject = geographyType
      ? `the ${geographyType} level`
      : isAddress
        ? 'a street address, which already resolves to one county on its own'
        : `the ${LEVEL_LIST.format(detected)} level${detected.length > 1 ? 's' : ''} this name auto-detects to`;

    return validationError(
      `county_fips does not apply to ${subject} — only county, county subdivision, and tract sit within a county.`,
      {
        reason: 'county_scope_unsupported',
        ...(geographyType && { geographyType }),
        ...(detected.length > 0 && { attemptedTypes: detected }),
        recovery: {
          hint: 'Drop county_fips, or set geography_type to "county", "county subdivision", or "tract" to use it.',
        },
      },
    );
  }

  /**
   * Build the `county_scope_unsupported` error for a name that starts with a number and that its
   * explicit level has no row for in the county asked for: the geocoder would read it as a street
   * address, which resolves to one point a county scope cannot narrow, so the miss ends here.
   */
  private streetAddressInCounty(
    { placeName, state }: SplitName,
    geographyType: GeographyType,
    countyFips: string,
  ) {
    const inState = state ? ` in ${state.label}` : '';
    const inCounty = geographyType === 'county' ? 'has code' : 'lies in county';
    return validationError(
      `No ${geographyType} named "${placeName}"${inState} ${inCounty} ${countyFips}, and county_fips does not apply to a street address, which already resolves to one county on its own.`,
      {
        reason: 'county_scope_unsupported',
        geographyType,
        attemptedTypes: [geographyType],
        countyFips,
        recovery: {
          hint: 'Check the name and county_fips, or drop county_fips to resolve it as a street address.',
        },
      },
    );
  }

  /**
   * Query one geography level for the name as given. Resolves to `null` when its layers have
   * no row for it.
   *
   * A New York City borough is read at the county level as its county's own name ("Brooklyn, NY"
   * asks for Kings), as that level's query term rather than a retry, so a place row that only
   * contains the borough name never outranks the county. The place level keeps the name as given:
   * "Manhattan" read as "New York" there would answer with New York city, a different geography.
   *
   * A Connecticut county from before 2022 is answered at the county level from its fixed table,
   * with no request — current TIGERweb no longer holds it — when the caller's county scope admits
   * it.
   */
  private async resolvePrimary(
    spelling: string,
    geographyType: GeographyType,
    lookup: NameLookup,
  ): Promise<LevelMatch | null> {
    if (geographyType === 'county') {
      const legacy = connecticutCountyBefore2022(lookup.split, lookup.requestedType === 'county');
      if (legacy) {
        if (lookup.countyFips && lookup.countyFips !== legacy.countyFips) return null;
        return {
          features: [
            {
              // Connecticut's state code, on the county level's layer — the row TIGERweb would
              // return if it still held these counties.
              attributes: {
                NAME: legacy.name,
                BASENAME: legacy.name.replace(/ County$/, ''),
                STATE: '09',
                COUNTY: legacy.countyFips,
              },
              layer: 1,
            },
          ],
          exact: true,
          cdpOnly: false,
          midWord: false,
          geographyType,
          legacyCounty: true,
          name: lookup.name,
          term: { pattern: legacy.name.toUpperCase(), exactTerm: legacy.name },
        };
      }
    }

    // A ZCTA is named by its code, which the layer holds in GEOID — a ZIP+4 names the ZCTA of
    // its first five digits, and anything else names no ZCTA at all.
    if (geographyType === ZCTA) {
      const zip = ZIP_CODE.exec(spelling)?.[1];
      if (!zip) return Promise.resolve(null);
      return this.findMatches({
        ...lookup,
        geographyType,
        term: { pattern: zip, exactTerm: zip },
        whereClause: `GEOID='${zip}'`,
      });
    }

    // The state layer's NAME is the full legal name, so a bare abbreviation has to match on
    // STUSAB — 'WA' is not a substring of 'Washington' — and so does a territory alias, which is no
    // substring of its legal name either ("U.S. Virgin Islands" of "United States Virgin Islands").
    // A name outside the state-name table keeps the NAME search.
    const postalCode = geographyType === 'state' ? statePostalCode(spelling) : undefined;
    if (postalCode) {
      return this.findMatches({
        ...lookup,
        geographyType,
        term: { pattern: postalCode, exactTerm: postalCode },
        whereClause: `STUSAB='${postalCode}'`,
      });
    }

    const { placeName } = lookup.split;
    const borough = geographyType === 'county' ? nycBorough(lookup.split) : undefined;
    if (borough && fold(borough.county) !== fold(placeName)) {
      const match = await this.resolveTerm(
        geographyType,
        { pattern: borough.county.toUpperCase(), exactTerm: borough.county },
        lookup,
      );
      return match && { ...match, borough: borough.borough };
    }

    return this.resolveTerm(
      geographyType,
      { pattern: placeName.toUpperCase(), exactTerm: placeName },
      lookup,
    );
  }

  /**
   * The respellings tried on a level once no level had a row for the name as given: the Saint
   * token in TIGERweb's forms, then the name with every character TIGERweb can write another way
   * wildcarded — accent-bearing letters, spaces and hyphens, the ʻokina and apostrophe — in one
   * request, which also asks for the name with its ʻokina and apostrophes dropped ("Kapaʻa" for the
   * Kapaa CDP) and for every row holding a character the pattern does not stand in for
   * (`MATCHED_ALONE`: "Hawaii County" for Hawaiʻi County, "Cesar Chavez" for César Chávez), then —
   * on the statistical-area levels — the name's leading city alone. Levels whose vocabulary carries
   * none of these get no retry. A name with nothing to wildcard gets no accent retry either: every
   * name TIGERweb writes with É or Č also holds a wildcarded character (measured on 2026-12-17).
   *
   * A first word TIGERweb spells out ("Ft.", "Mt.", "Pt.", "N.", "S.", "E.", "W.") is spelled out
   * first ("Fort Worth"), and every later respelling starts from that spelling: TIGERweb's two names
   * that open with one of those abbreviations were already found as written, so a respelling that
   * keeps the abbreviation finds nothing.
   *
   * OMB renames a CBSA or CSA by its trailing cities ("Denver-Aurora-Lakewood" became
   * "Denver-Aurora-Centennial"), and every CBSA renamed between the 2020 and 2023 delineations
   * kept its leading city, so the text before the first hyphen still finds the area. A merged
   * CSA is found the same way, through the area that now contains the city. A name still carrying
   * a suffix that names no state ("Seattle-Tacoma, XX") gets no leading city, which would drop
   * the suffix and answer with an area in any state.
   */
  private retryTerms(
    { placeName, unrecognizedSuffix }: SplitName,
    geographyType: GeographyType,
  ): SearchTerm[] {
    const spec = TIGERWEB_LAYERS[geographyType];
    if (!spec.variantRetries) return [];

    const spelledOut = spelledOutFirstWord(placeName);
    const base = spelledOut ?? placeName;
    const pt = spelledOut?.startsWith('Point ');
    const spellings = pt
      ? []
      : spelledOut
        ? [spelledOut, ...saintSpellings(spelledOut)]
        : saintSpellings(base);
    const terms: SearchTerm[] = spellings.map((spelling) => ({
      pattern: spelling.toUpperCase(),
      exactTerm: spelling,
    }));

    const wildcarded = wildcardVariants(base);
    // The ʻokina is a letter to the blank-name check but folds away here, so a name with no other
    // letter or digit would read every row in scope back as the name.
    const variant = prefixVariant(base);
    if ((wildcarded.includes('_') || variant) && LETTER_OR_DIGIT.test(foldAlike(base))) {
      const unmarked = base.replace(OKINA_OR_APOSTROPHE, '');
      const exactVariants = pt ? pointAndPort(base) : variant ? [variant] : [];
      const patterns = new Set(exactVariants.map(wildcardVariants));
      patterns.delete(wildcarded);
      if (unmarked !== base) patterns.add(wildcardVariants(unmarked));
      terms.push({
        pattern: wildcarded,
        exactTerm: base,
        wildcarded: true,
        alternates: [...patterns, ...MATCHED_ALONE],
        ...(exactVariants.length > 0 && {
          exactVariants: { kind: pt ? 'pt' : 'prefix', names: exactVariants },
        }),
      });
    }

    const leadingCity = base.split('-')[0]?.trim();
    if (spec.stateInName && !unrecognizedSuffix && leadingCity && leadingCity !== base) {
      terms.push({ pattern: leadingCity.toUpperCase(), exactTerm: leadingCity });
    }

    return terms;
  }

  /**
   * Query one geography level for one spelling of the name. Matching is case-insensitive —
   * TIGERweb's `LIKE` is not, so both sides are uppercased — and scoped by the state suffix
   * and county the caller gave, wherever the layer can express them.
   *
   * A New York City borough is no place, so on the place and economic place levels a row that
   * only contains its name is a different geography ("Bronx, NY" would settle on Bronxville
   * village, "Queens, NY" on Queensbury town) and counts as no row; a place named exactly the term
   * still answers. Every spelling of the name passes through here, so the rule holds for the
   * respelling retries too.
   */
  private async resolveTerm(
    geographyType: GeographyType,
    term: SearchTerm,
    lookup: NameLookup,
  ): Promise<LevelMatch | null> {
    const spec = TIGERWEB_LAYERS[geographyType];
    const { state } = lookup.split;

    // A Michigan charter township is named "Clinton charter township", which "Clinton Township"
    // is not a substring of, so the subdivision level asks for that form as well. A term's
    // alternates ride in the same request.
    const likePatterns = [
      ...(geographyType === COUNTY_SUBDIVISION && TRAILING_TOWNSHIP.test(term.pattern)
        ? [term.pattern, term.pattern.replace(TRAILING_TOWNSHIP, ' CHARTER TOWNSHIP')]
        : [term.pattern]),
      ...(term.alternates ?? []),
    ];
    const nameLike = (pattern: string) => `UPPER(NAME) LIKE '%${pattern.replace(/'/g, "''")}%'`;
    const nameClause = likePatterns.map(nameLike).join(' OR ');
    let whereClause = likePatterns.length > 1 ? `(${nameClause})` : nameClause;

    // A statistical area spans whatever states it spans, so its layer carries no STATE to
    // filter on — scoping it would be an ArcGIS error, not a narrower answer.
    if (state && spec.stateScoped) {
      whereClause +=
        geographyType === 'state' ? ` AND STUSAB='${state.abbr}'` : ` AND STATE='${state.fips}'`;
    }

    if (lookup.countyFips && spec.countyScoped) {
      whereClause += ` AND COUNTY='${lookup.countyFips}'`;
    }

    // A county's placeholder row, "County subdivisions not defined", is the part of the county
    // outside every subdivision, which is no geography a name means.
    if (geographyType === COUNTY_SUBDIVISION) {
      whereClause += ` AND COUSUB<>'${UNDEFINED_SUBDIVISION}'`;
    }

    const match = await this.findMatches({
      ...lookup,
      geographyType,
      likePatterns,
      term,
      whereClause,
      // The statistical-area layers have no STATE to filter on, so the state the caller named
      // is matched against the row names instead — dropping it would answer "Aberdeen, WA"
      // with the South Dakota micro area alongside the Washington one.
      ...(state && spec.stateInName && { nameStateAbbr: state.abbr }),
    });

    const placeLevel = geographyType === 'place' || geographyType === ECONOMIC_PLACE;
    if (match && !match.exact && placeLevel && nycBorough(lookup.split)) {
      return null;
    }
    return match;
  }

  /**
   * Fetch TIGERweb features across a level's layers and narrow them to the rows that name the
   * term exactly, when any do, else to the rows whose longer name the term starts a word of
   * ({@link startsWordOf}). When it starts no word of any row's name, every row stays, as a
   * `midWord` match. Resolves to `null` when the level has no row for the term.
   */
  private async findMatches(opts: {
    ctx: Context;
    geographyType: GeographyType;
    layerSearch?: LayerSearch;
    /**
     * The uppercased `LIKE` bodies the WHERE clause matched `NAME` by, which a row is read against
     * for where the term starts a word. Absent on a lookup by code, whose rows that reading never
     * narrows.
     */
    likePatterns?: readonly string[];
    name: string;
    /** State abbreviation to match against row names, on layers that carry no `STATE`. */
    nameStateAbbr?: string;
    singleAttempt?: true;
    term: SearchTerm;
    whereClause: string;
  }): Promise<LevelMatch | null> {
    const {
      ctx,
      geographyType,
      likePatterns,
      name,
      nameStateAbbr,
      singleAttempt,
      term,
      whereClause,
    } = opts;
    const spec: TigerwebLayerSpec = TIGERWEB_LAYERS[geographyType];

    const perLayer = await Promise.all(
      spec.layers.map(async (layer) => {
        const response = await this.queryLayer(
          `${spec.service}/MapServer/${layer}`,
          whereClause,
          spec.outFields,
          ctx,
          { ...(singleAttempt && { singleAttempt }) },
        );
        const rows = layerFeatures(response, opts.layerSearch);
        if (!rows.every((f) => hasLayerIdentity(f.attributes, spec.codeField))) {
          unusableLayer(
            'TIGERweb returned an incomplete feature row for the layer.',
            opts.layerSearch,
          );
          return [];
        }
        return rows.map((f) => ({ ...f, layer }));
      }),
    );
    const fetched = perLayer.flat();
    const inState = nameStateAbbr ? this.filterByStateInName(fetched, nameStateAbbr) : fetched;
    if (term.exactVariants) {
      const exact = this.exactVariants(inState, term, term.exactVariants, geographyType);
      if (exact) {
        return {
          ...exact,
          name,
          geographyType,
          held: inState,
          exact: true,
          midWord: false,
          cdpOnly: exact.features.every((f) => f.layer === spec.cdpLayer),
        };
      }
    }
    // A wildcard stands for any character, not only the one it replaced, so "D_n_" also matches
    // "Dina" — only a row whose folded name holds the term is the name asked for.
    const folded = term.wildcarded ? foldAlike(term.exactTerm) : undefined;
    const features =
      folded === undefined
        ? inState
        : inState.filter((f) => foldAlike(String(f.attributes.NAME ?? '')).includes(folded));

    if (features.length === 0) return null;

    const preferred = this.preferExactMatches(features, term, geographyType);
    // A row named exactly the term starts with it, and holds it whole. Any other row is read the way
    // its request matched it — folded for a wildcard term, uppercased against each LIKE body
    // otherwise — and a lookup by code has no term to read in its rows.
    const read = folded === undefined ? (value: string) => value.toUpperCase() : foldAlike;
    const terms = folded === undefined ? likePatterns : [folded];
    const anyTerm = (test: (searched: string) => boolean) => terms?.some(test) ?? true;
    const nameOf = (row: LayerFeature) => String(row.attributes.NAME ?? '');

    const wordStart = preferred.exact
      ? preferred.features
      : preferred.features.filter((row) => anyTerm((t) => startsWordOf(t, read(nameOf(row)))));
    const midWord = wordStart.length === 0;
    const rows = midWord ? preferred.features : wordStart;
    // A name made from a code ("Census Tract 71.01") leaves out no word that tells it apart.
    const partOfName =
      !preferred.exact &&
      !rows.some((row) =>
        anyTerm(
          (t) =>
            holdsWholeWords(t, read(nameOf(row))) &&
            (spec.namedByCode !== undefined || !leavesOutLeadingWord(t, read(nameOf(row)))),
        ),
      );
    const lettersOnly =
      midWord &&
      !rows.some((row) => {
        const rowName = read(nameOf(row));
        // TIGERweb matched a row it sent without its name, so how the name was typed is unknown.
        if (!rowName) return true;
        const prefixApart = read(withPrefixApart(nameOf(row)));
        const ownName = read(
          String(row.attributes.BASENAME ?? '').replace(BASENAME_STATE_LIST, ''),
        );
        const ownLength = rowName.startsWith(ownName) ? ownName.length : rowName.length;
        return anyTerm((t) => startsWordOf(t, prefixApart) || readsCutShort(t, rowName, ownLength));
      });
    return {
      exact: preferred.exact,
      features: rows,
      held: features,
      midWord,
      ...(lettersOnly && { lettersOnly }),
      ...(partOfName && { partOfName }),
      cdpOnly: preferred.exact && rows.every((f) => f.layer === spec.cdpLayer),
      geographyType,
      name,
      term,
    };
  }

  /**
   * Keep each expansion's best exact rows. Point Isabel CDP and Port Isabel city are different
   * names, so the latter's incorporation must not break the tie between expansions.
   */
  private exactVariants(
    rows: LayerFeature[],
    term: SearchTerm,
    variants: NonNullable<SearchTerm['exactVariants']>,
    level: GeographyType,
  ) {
    const features = new Set<LayerFeature>();
    let matched: SearchTerm | undefined;
    for (const exactTerm of variants.names) {
      const variant = { ...term, exactTerm };
      const exact = this.preferExactMatches(rows, variant, level);
      if (!exact.exact) continue;
      for (const row of exact.features) {
        if (variants.kind === 'prefix') {
          const published = row.attributes.BASENAME ?? row.attributes.NAME;
          const boundary = PREFIX.exec(published);
          if (
            !boundary ||
            (!boundary[2] && !/\p{Lu}/u.test(published.charAt(boundary[0].length)))
          ) {
            continue;
          }
        }
        features.add(row);
        matched = variant;
      }
    }
    return matched && { features: [...features], term: matched };
  }

  /** Resolve a level's match to its geography. */
  private async settle(match: LevelMatch, ctx: Context): Promise<ResolvedGeography> {
    const { features, geographyType, name } = match;
    const spec: TigerwebLayerSpec = TIGERWEB_LAYERS[geographyType];

    // biome-ignore lint/style/noNonNullAssertion: a match is never built from an empty row set
    const row = features[0]!;
    const attrs = row.attributes;

    const stateFips = this.levelCode(attrs, 'STATE', 2);
    const countyFips = this.levelCode(attrs, 'COUNTY', 3);
    const countySubdivisionFips = this.levelCode(attrs, 'COUSUB', 5);
    const placeFips = this.levelCode(attrs, 'PLACE', 5);
    const tractFips = this.levelCode(attrs, 'TRACT', 6);
    const fipsSummary = this.levelCode(attrs, spec.codeField, spec.codeLength);

    if (!fipsSummary) {
      throw serviceUnavailable(
        `TIGERweb returned a ${geographyType} row without its ${spec.codeField} code.`,
        {
          reason: 'resolution_unavailable',
          retryable: false,
          recovery: {
            hint: 'Resolve the name spelled another way or at another geography_type, or pass FIPS codes already in hand straight to the data tools.',
          },
        },
      );
    }

    const result: ResolvedGeography = {
      name: String(attrs.NAME ?? name),
      geographyType,
      fipsSummary,
    };

    if (stateFips) result.stateFips = stateFips;
    if (countyFips) result.countyFips = countyFips;
    if (countySubdivisionFips) result.countySubdivisionFips = countySubdivisionFips;
    if (tractFips) result.tractFips = tractFips;
    if (placeFips) result.placeFips = placeFips;
    const cdp = row.layer === spec.cdpLayer;
    if (cdp) result.censusDesignatedPlace = true;
    if (match.borough) result.borough = match.borough;
    if (match.legacyCounty) result.legacyCounty = true;

    if (geographyType === ECONOMIC_PLACE) {
      if (!stateFips) {
        throw serviceUnavailable(
          `TIGERweb returned an economic place row (place code ${fipsSummary}) without its STATE code.`,
          {
            reason: 'resolution_unavailable',
            retryable: false,
            recovery: { hint: economicPlaceListing('set to the state it lies in') },
          },
          { literals: ['*'] },
        );
      }
      const county = await this.economicPlaceCounty(stateFips, fipsSummary, cdp, ctx);
      if (!county) throw this.economicPlaceUnplaced(result.name, stateFips, fipsSummary);
      result.fipsSummary = `${county}${fipsSummary}`;
    }

    return result;
  }

  /**
   * The 3-digit county prefix of an economic place's code: the one county the place lies in, or
   * `000` when it spans several. Resolves to `undefined` when no 2022 boundary locates it.
   *
   * A balance of county is coded `98` plus its county, so its prefix is in the code. An
   * incorporated place or CDP is tested against the counties whose interiors its own interior
   * meets (DE-9IM `T********`), so a county it only borders never counts. A layer-2 economic
   * place with no place boundary is a minor civil division — a New Jersey township, a New England
   * town — and a county subdivision nests in one county, which its row names.
   */
  private async economicPlaceCounty(
    stateFips: string,
    placeFips: string,
    cdp: boolean,
    ctx: Context,
  ): Promise<string | undefined> {
    if (placeFips.startsWith('98')) return placeFips.slice(2);

    const { service, incorporatedPlaces, censusDesignatedPlaces, countySubdivisions, counties } =
      BOUNDARIES_2022;
    const boundary = await this.queryLayer(
      `${service}/MapServer/${cdp ? censusDesignatedPlaces : incorporatedPlaces}`,
      `STATE='${stateFips}' AND PLACE='${placeFips}'`,
      'PLACE',
      ctx,
      { returnGeometry: true },
    );
    const layerSearch: LayerSearch = {};
    const boundaryFeatures = layerFeatures(boundary, layerSearch);
    const geometry = boundaryFeatures[0]?.geometry;
    if (boundaryFeatures.length > 0 && !geometry) {
      unusableLayer('TIGERweb returned a boundary row without geometry.', layerSearch);
    }

    const economicPlaceUnavailable = (message: string) =>
      serviceUnavailable(
        message,
        {
          reason: 'resolution_unavailable',
          retryable: false,
          recovery: { hint: economicPlaceListing(`"${stateFips}"`) },
        },
        { literals: ['*', stateFips] },
      );

    if (geometry) {
      const url = `${TIGERWEB_SERVICES}/${service}/MapServer/${counties}/query`;
      ctx.log.debug('TIGERweb county intersection', { url, stateFips, placeFips });
      // A city's polygon runs to hundreds of kilobytes, past any URL limit, so it is POSTed.
      const within = await this.requestTigerweb(url, ctx, {
        method: 'POST',
        body: new URLSearchParams({
          geometry: JSON.stringify(geometry),
          geometryType: 'esriGeometryPolygon',
          inSR: String(boundary.spatialReference?.wkid ?? ''),
          spatialRel: 'esriSpatialRelRelation',
          relationParam: 'T********',
          where: `STATE='${stateFips}'`,
          outFields: 'COUNTY',
          returnGeometry: 'false',
          f: 'json',
        }),
      });
      const withinFeatures = layerFeatures(within);
      const codes = withinFeatures.flatMap((f) => {
        const code = this.levelCode(f.attributes, 'COUNTY', 3);
        return code ? [code] : [];
      });
      if (codes.length < withinFeatures.length) {
        throw economicPlaceUnavailable(
          `TIGERweb returned a county intersection row for place ${placeFips} of state ${stateFips} without its COUNTY code.`,
        );
      }
      if (codes.length === 0) {
        throw economicPlaceUnavailable(
          `TIGERweb placed place ${placeFips} of state ${stateFips} in no county.`,
        );
      }
      return codes.length === 1 ? codes[0] : '000';
    }

    if (cdp) {
      if (layerSearch.unavailable) throw layerSearch.unavailable;
      return;
    }
    const subdivision = await this.queryLayer(
      `${service}/MapServer/${countySubdivisions}`,
      `STATE='${stateFips}' AND COUSUB='${placeFips}'`,
      'COUNTY',
      ctx,
    );
    const subdivisionFeatures = layerFeatures(subdivision);
    const attrs = subdivisionFeatures[0]?.attributes;
    const county = attrs && this.levelCode(attrs, 'COUNTY', 3);
    if (subdivisionFeatures.length > 0 && !county) {
      throw economicPlaceUnavailable(
        `TIGERweb returned a county subdivision row for place ${placeFips} of state ${stateFips} without its COUNTY code.`,
      );
    }
    if (!county && layerSearch.unavailable) throw layerSearch.unavailable;
    return county;
  }

  /**
   * Build the `no_match` error for an economic place whose county prefix no 2022 boundary could
   * supply — its code cannot be completed, and a guessed prefix would query a different place.
   */
  private economicPlaceUnplaced(name: string, stateFips: string, placeFips: string) {
    return notFound(
      `"${name}" is a 2022 economic place (place code ${placeFips}), but no 2022 boundary locates its county, so its 8-digit code cannot be completed.`,
      {
        reason: 'no_match',
        name,
        attemptedTypes: [ECONOMIC_PLACE],
        recovery: { hint: economicPlaceListing(`"${stateFips}"`) },
      },
      { literals: ['*', stateFips] },
    );
  }

  /** Query one TIGERweb layer by WHERE clause. */
  private queryLayer(
    layerPath: string,
    whereClause: string,
    outFields: string,
    ctx: Context,
    options: { returnGeometry?: boolean; singleAttempt?: true } = {},
  ): Promise<TigerwebResponse> {
    const url = `${TIGERWEB_SERVICES}/${layerPath}/query?where=${encodeURIComponent(whereClause)}&outFields=${outFields}&returnGeometry=${options.returnGeometry ?? false}&f=json`;

    ctx.log.debug('TIGERweb query', { url, whereClause });

    return this.requestTigerweb(url, ctx, {}, options.singleAttempt);
  }

  /**
   * Send one TIGERweb request, retrying transient failures unless `singleAttempt` is set, and read
   * its JSON body.
   */
  private async requestTigerweb(
    url: string,
    ctx: Context,
    init: { method?: 'POST'; body?: URLSearchParams } = {},
    singleAttempt?: true,
  ): Promise<TigerwebResponse> {
    const data = await this.requestJson<TigerwebResponse>(
      'TIGERweb',
      url,
      ctx,
      init,
      singleAttempt,
    );

    if (data?.error) {
      throw serviceUnavailable(`TIGERweb error: ${data.error.message}`, {
        reason: 'resolution_unavailable',
      });
    }

    return data;
  }

  /**
   * Send one request to TIGERweb or the Census Geocoder and read its JSON body, retrying transient
   * failures unless `singleAttempt` is set — all within what is left of the resolution's upstream
   * budget. Every attempt, backoff, and body read shares that budget, and an attempt's own timeout
   * is cut to the time left, so no request runs past it.
   */
  private async requestJson<T>(
    upstream: GeographyUpstream,
    url: string,
    ctx: Context,
    init: { method?: 'POST'; body?: URLSearchParams } = {},
    singleAttempt?: true,
  ): Promise<T> {
    const { operation, attemptTimeoutMs } = UPSTREAM_REQUESTS[upstream];
    const leftMs = budgetLeftMs(ctx, upstream);
    return await withRetry(
      async ({ signal, remainingMs }) => {
        const response = await fetchWithTimeout(
          url,
          Math.min(attemptTimeoutMs, remainingMs),
          ctx as unknown as RequestContext,
          { ...init, signal },
        );
        const text = await response.text();

        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(`${subjectOf(upstream)} returned HTML instead of JSON.`, {
            reason: 'resolution_unavailable',
          });
        }
        try {
          return JSON.parse(text) as T;
        } catch {
          throw serviceUnavailable(`${subjectOf(upstream)} response could not be parsed.`, {
            reason: 'resolution_unavailable',
          });
        }
      },
      {
        operation,
        context: ctx as unknown as RequestContext,
        baseDelayMs: 1000,
        signal: ctx.signal,
        ...(Number.isFinite(leftMs) && { deadlineMs: leftMs }),
        ...(singleAttempt && { maxRetries: 0 }),
      },
    ).catch((error: unknown) => {
      throw upstream === 'TIGERweb'
        ? upstreamFailure(error, upstream, ctx)
        : geocoderFailure(error, ctx);
    });
  }

  /**
   * Read one code off a TIGERweb or geocoder row, zero-padded to its documented width.
   *
   * TIGERweb drops leading zeros on some numeric fields — an unpadded `5` for Arkansas would
   * miss every FIPS lookup keyed on `05`.
   */
  private levelCode(
    attrs: TigerwebFeature['attributes'] | GeocoderRow,
    field: string,
    length: number,
  ): string | undefined {
    const raw = attrs[field];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed === '' ? undefined : trimmed.padStart(length, '0');
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return String(raw).padStart(length, '0');
    }
    return undefined;
  }

  /**
   * Narrow to rows whose name spans the state the caller named.
   *
   * A statistical area covers whatever states it covers, so its layer carries no `STATE` to
   * put in a WHERE clause — but its name ends in the hyphenated list of those states, which
   * means the named one can sit second or third rather than first: "Kansas City, MO" and
   * "Kansas City, KS" are both the MO-KS metro area. A row whose name yields no state list
   * fails the check, since an unverifiable row does not satisfy a scope that was asked for.
   */
  private filterByStateInName(features: LayerFeature[], stateAbbr: string): LayerFeature[] {
    return features.filter((f) => {
      const states = NAME_STATE_LIST.exec(String(f.attributes.NAME ?? ''))?.[1];
      return states?.split('-').includes(stateAbbr) ?? false;
    });
  }

  /**
   * Narrow to rows whose name is exactly the queried term, when any are.
   *
   * A `NAME LIKE '%term%'` query also matches longer names — "Kansas City" returns
   * "North Kansas City city" alongside "Kansas City city" — so without this the first
   * row TIGERweb happens to return can be a different place than the one asked for.
   *
   * A row whose own name (`BASENAME`) is the term outranks one whose full `NAME` is: compared
   * case-insensitively, "Jersey City" is both Jersey City's `BASENAME` and the `NAME` "Jersey
   * city" of Jersey, GA, and only the first is the place the caller named.
   *
   * Among exact rows, an incorporated place outranks a census-designated place of the same name,
   * since a CDP is a statistical area and the government is what the name ordinarily means —
   * "Paradise, CA" is Paradise town, not the Paradise CDP in Mono County. A CDP is still reached
   * by its full name ("Paradise CDP, CA").
   *
   * `exact` says whether the rows kept are named the term or are longer names that hold it, which
   * is what lets a later level's exact row outrank them; {@link GeographyService.findMatches} then
   * reads those longer names for where the term starts a word.
   *
   * On the county subdivision level a charter township is also named exactly "<name> Township":
   * that is what "Clinton charter township" is called.
   *
   * A wildcard term compares names as it matched them, so "Miami Dade County" is named exactly
   * "Miami-Dade County".
   */
  private preferExactMatches(
    features: LayerFeature[],
    searchTerm: SearchTerm,
    geographyType: GeographyType,
  ): { features: LayerFeature[]; exact: boolean } {
    const spec: TigerwebLayerSpec = TIGERWEB_LAYERS[geographyType];
    const read = searchTerm.wildcarded ? foldAlike : fold;
    const term = read(searchTerm.exactTerm);
    if (!term) return { features, exact: false };

    const byBasename = features.filter((f) => {
      const basename = String(f.attributes.BASENAME ?? '');
      // A statistical area's BASENAME keeps its state list ("Bend, OR"), which the split term
      // never carries — compared whole, the exact row could never match its own name.
      const bare = spec.stateInName ? basename.replace(BASENAME_STATE_LIST, '') : basename;
      return read(bare) === term;
    });
    const byName = features.filter((f) => {
      const name = read(String(f.attributes.NAME ?? ''));
      return (
        name === term ||
        (geographyType === COUNTY_SUBDIVISION &&
          name.replace(CHARTER_TOWNSHIP, ' township') === term)
      );
    });
    const exact = byBasename.length > 0 ? byBasename : byName;
    if (exact.length === 0) return { features, exact: false };

    const governed = exact.filter((f) => f.layer !== spec.cdpLayer);
    return { features: governed.length > 0 ? governed : exact, exact: true };
  }

  /**
   * The rows an error offers a caller, each with enough to act on without a re-query: its own code,
   * plus the state that separates same-named places — and for a tract or county subdivision, whose
   * names repeat within a state, the county. `listed` is the same rows as a hint names them, and
   * `literals` the codes in it.
   */
  private listCandidates(geographyType: GeographyType, matches: TigerwebFeature[]) {
    const spec = TIGERWEB_LAYERS[geographyType];
    const countySeparated = COUNTY_SEPARATED.has(geographyType);

    const candidates = matches.slice(0, MAX_CANDIDATES).map((f) => {
      const stateFips = this.levelCode(f.attributes, 'STATE', 2);
      const countyFips = this.levelCode(f.attributes, 'COUNTY', 3);
      const tractFips = this.levelCode(f.attributes, 'TRACT', 6);
      const code = this.levelCode(f.attributes, spec.codeField, spec.codeLength) ?? '';
      return {
        name: String(f.attributes.NAME ?? ''),
        geographyType,
        // Every candidate carries the value resolving it would have returned, so the caller
        // can take one straight to census_query_data instead of narrowing the name. An economic
        // place's code needs a county prefix only a spatial lookup finds, so its candidates
        // carry the place code alone rather than a lookup per candidate.
        ...(geographyType === ECONOMIC_PLACE ? { placeFips: code } : { fipsSummary: code }),
        ...(stateFips && { stateFips, stateAbbr: STATE_FIPS_TO_ABBR[stateFips] ?? '' }),
        ...(countyFips && { countyFips }),
        // Tract candidates share a name, so the FIPS pair is the only way to act on one.
        ...(tractFips && { tractFips }),
      };
    });

    const names = candidates
      .map((c) => {
        const state = c.stateAbbr ? `, ${c.stateAbbr}` : '';
        const county = countySeparated && c.countyFips ? ` (county ${c.countyFips})` : '';
        return `"${c.name}${state}"${county}`;
      })
      .join(', ');
    const remaining = matches.length - candidates.length;
    return {
      candidates,
      listed: remaining > 0 ? `${names}, and ${remaining} more` : names,
      literals: countySeparated
        ? candidates.flatMap((c) => (c.countyFips ? [c.countyFips] : []))
        : [],
    };
  }

  /** Build the `ambiguous_name` error over the rows a name matched ({@link listCandidates}). */
  private ambiguousName(
    name: string,
    geographyType: GeographyType,
    matches: TigerwebFeature[],
    regionHint?: string,
  ) {
    const { candidates, listed, literals } = this.listCandidates(geographyType, matches);
    const countySeparated = COUNTY_SEPARATED.has(geographyType);

    // A tract or same-named subdivision is not re-queryable by name alone — the candidates carry
    // the same name and state, so the county FIPS is the input that separates them. Two
    // subdivisions can also share a county (Maine's Rangeley town and Rangeley plantation, both
    // county 007), and there only the full name as listed tells them apart.
    const counties = candidates.map((c) => c.countyFips);
    const sharedCounty = new Set(counties).size < counties.length;
    const next = countySeparated
      ? ` — ${geographyType} names repeat within a state, so re-call census_resolve_geography with county_fips set to the county of the one you want${sharedCounty ? ', and with its full name as listed where two share a county' : ''}`
      : geographyType === ECONOMIC_PLACE
        ? ' — an economic place code carries a county prefix only resolution finds, so re-call census_resolve_geography with the name of the one you want'
        : '';

    return validationError(
      `"${name}" matched ${matches.length} geographies.`,
      {
        reason: 'ambiguous_name',
        candidates,
        recovery: {
          hint: `Re-query with one of: ${listed}${next}.${regionHint ? ` ${regionHint}` : ''}`,
        },
      },
      { literals },
    );
  }

  /**
   * Build the `no_match` error for a name no layer in the chain matched. The message states the
   * miss from the split name — the place and state apart, never a second state appended to a name
   * that already carries one — and the hint states only what to try next. `spelling` is the name
   * as the lookups read it ({@link GeographyService.lookupSpelling}). An auto-detected chain's miss
   * can be a level with no name lookup here ({@link unnamedLevelHint}).
   *
   * `lettersIn` is the match whose rows hold the name only as letters inside a longer word. They are
   * listed as `ambiguous_name` lists its candidates, after the one step that finds the geography
   * meant: its full name, since the same letters with a state are the same miss.
   */
  private noMatch(
    spelling: string,
    types: GeographyType[],
    lookup: NameLookup,
    lettersIn?: LevelMatch,
  ) {
    const { countyFips, name } = lookup;
    const { message, hint, literals } = this.describeNoMatch(spelling, types, lookup);
    const data = {
      reason: 'no_match',
      name,
      attemptedTypes: types,
      ...(countyFips && { countyFips }),
    };
    if (!lettersIn) {
      return notFound(message, { ...data, recovery: { hint } }, literals && { literals });
    }
    const held = this.listCandidates(lettersIn.geographyType, lettersIn.features);
    return notFound(
      `${message.replace(/\.$/, '')}: these letters appear only inside longer words.`,
      {
        ...data,
        candidates: held.candidates,
        recovery: {
          hint: `Spell the name out in full first. Names that contain these letters: ${held.listed}. ${hint}`,
        },
      },
      { literals: [...held.literals, ...(literals ?? [])] },
    );
  }

  private describeNoMatch(
    spelling: string,
    types: GeographyType[],
    { countyFips, name, requestedType, split }: NameLookup,
  ): { message: string; hint: string; literals?: string[] } {
    const { placeName, unrecognizedSuffix } = split;
    const stateLabel = split.state?.label;
    const attempted = LEVEL_LIST.format(types);
    const regionFips = regionCode(spelling);
    if (regionFips)
      return {
        message: `No ${attempted} matched "${name}".`,
        hint: `Census regions have no name lookup. Query this one at geography_level "region" with geography_fips "${regionFips}". census_list_geographies shows whether a dataset publishes regions.`,
      };
    // The levels a caller could switch to — the ones just tried are the miss, not an option.
    const otherLevels = GEOGRAPHY_TYPES.filter((type) => !types.includes(type)).join(', ');
    const statisticalArea = types.every((type) => TIGERWEB_LAYERS[type].stateInName);
    // county_fips narrows the chain to the levels that sit in a county, so it is part of why
    // nothing matched — a caller told only to check the spelling would re-run the same miss. On a
    // county search it is the county's own code, not a place the county sits in.
    const countyCode = countyFips !== undefined && types.every((type) => type === 'county');
    const inCounty = countyFips ? ` ${countyCode ? 'with code' : 'in county'} ${countyFips}` : '';
    const dropScope = countyFips ? ' drop county_fips,' : '';

    // A ZCTA is not a ZIP: ZIPs that serve only PO boxes or a single address have none, yet
    // cbp publishes data for them under the ZIP itself, so a miss here says nothing about cbp.
    if (types.includes(ZCTA)) {
      const zip = ZIP_CODE.exec(spelling)?.[1];
      return zip
        ? {
            message: `No ZIP Code Tabulation Area (ZCTA) has the code "${zip}" — it was checked only as a ZCTA, not as a ZIP.`,
            hint: 'cbp publishes ZIP-level data by the ZIP itself: pass the ZIP as geography_fips with geography_level "zip code" — it needs no resolution.',
          }
        : {
            message: `No zip code tabulation area matched "${name}": a ZCTA is named by its 5-digit code.`,
            hint: `Pass the 5-digit ZIP (e.g., "98109"), or set geography_type to search a named level (${otherLevels}).`,
          };
    }

    // A suffix that names no state or territory stayed in the name, which no row carried, so the
    // suffix is the miss — never a reason to add a state the caller already tried to give. The
    // Census draws no geography outside the states, DC, and the five territories.
    if (unrecognizedSuffix) {
      const replace = statisticalArea
        ? 'replace the suffix with the postal code of a state it spans (e.g., "Seattle-Tacoma, WA"), or name the area by a single city it contains'
        : `replace the suffix with its state's postal code (e.g., "Portland, OR"),${dropScope} set geography_type to search a different level (${otherLevels}), or pass a full street address`;
      return {
        message: `No ${attempted} matched "${name}"${inCounty}: "${unrecognizedSuffix}" is not the postal code of a US state, DC, or territory.`,
        hint: `Census geographies cover only the 50 states, DC, and the five territories (AS, GU, MP, PR, VI), so a place outside them has none. For a US ${statisticalArea ? 'area' : 'geography'}, ${replace}.`,
      };
    }

    // A statistical area was asked for by level, so another level or a street address would
    // not answer the call — a single city the area contains would.
    if (statisticalArea) {
      const leadingCity = placeName.split('-')[0]?.trim() ?? '';
      const inState = stateLabel ? ` covers ${stateLabel}` : '';
      const leading =
        leadingCity !== placeName ? `, and none contains its leading city "${leadingCity}"` : '';
      return {
        message: `No ${attempted} named "${placeName}"${inState}${leading}.`,
        hint: 'Check the spelling, or name the area by a single city it contains, as in "Seattle, WA" for the Seattle-Tacoma-Bellevue metro area.',
      };
    }

    const where =
      stateLabel &&
      (countyFips && !countyCode ? `county ${countyFips} of ${stateLabel}` : stateLabel);
    const named = countyCode
      ? `No county named "${placeName}" has code ${countyFips} in ${where}.`
      : `No ${attempted} named "${placeName}" exists in ${where}.`;

    // A borough reaches its county only at the county level, so a miss here is another level
    // asked for alone, or a county scope that rules the borough's county out.
    const borough = nycBorough(split);
    if (borough) {
      const coextensive = `It is the New York City borough coextensive with ${borough.county} County (county ${borough.countyFips})`;
      const otherCounty = countyFips !== undefined && countyFips !== borough.countyFips;
      if (otherCounty && types.includes('county')) {
        return {
          message: named,
          hint: `${coextensive}, so drop county_fips or change it to ${borough.countyFips}.`,
        };
      }
      const rescope = otherCounty
        ? ` with county_fips dropped or set to ${borough.countyFips},`
        : '';
      // ecnbasic 2022 keys New York city by its economic place code, which the place level lacks.
      const cityLevel = types.includes(ECONOMIC_PLACE) ? ECONOMIC_PLACE : 'place';
      return {
        message: named,
        hint: `${coextensive}: set geography_type "county", or omit it,${rescope} to resolve the borough as its county; New York City as a whole is "New York, NY" at geography_type "${cityLevel}".`,
      };
    }

    // Only places that clear the Economic Census threshold are economic places, so a real town
    // can miss here — its establishments are tabulated in its county's balance.
    if (types.includes(ECONOMIC_PLACE)) {
      return {
        message: where
          ? `No 2022 economic place named "${placeName}" exists in ${where}.`
          : `No 2022 economic place named "${placeName}".`,
        hint: `Economic places are the incorporated places, census-designated places, and county subdivisions with 2,500 or more residents or jobs, plus each county's remainder ("Balance of Adams County"), which holds the establishments of every smaller place in it. Check the spelling, or resolve "Balance of <county> County" for a smaller place.`,
      };
    }

    // A name searched at the state level is itself the state, so a state suffix would only scope
    // the same search to a state again. A name that reads as a postal code was searched by that
    // code, so the miss is TIGERweb's, and the code's FIPS reaches the data tools without a row.
    if (!where && types.every((type) => type === 'state')) {
      const postalCode = statePostalCode(spelling);
      const fips = postalCode && STATE_ABBR_TO_FIPS[postalCode];
      return fips
        ? {
            message: `No state matched "${name}": TIGERweb returned no row for postal code ${postalCode}.`,
            hint: `${postalCode} is state FIPS "${fips}", which census_query_data and census_compare_geographies take with no resolution — as geography_fips at geography_level "state", or as parent_fips or within — or retry the resolution later.`,
          }
        : {
            message: `No state matched "${name}".`,
            hint: `Check the spelling, or pass the full state name or its two-letter postal abbreviation (e.g., "Washington" or "WA"), set geography_type to search a different level (${otherLevels}), or pass a full street address.`,
          };
    }

    const message = where ? named : `No ${attempted} matched "${name}"${inCounty}.`;
    // With no state read, a segment after the last comma is the state the caller wrote in a form
    // the lookup does not read ("Austin, Tex.") — so the hint says so rather than asking for one.
    const unread = where ? undefined : commaSuffix(spelling)?.suffix;
    const lead = where
      ? 'Check the spelling'
      : unread
        ? `"${unread}" after the last comma was not read as a state: write the state as its postal code, AP abbreviation, or full name ("Springfield, IL", "Springfield, Ill.", or "Springfield, Illinois")`
        : 'Add the state abbreviation (e.g., "Springfield, IL")';
    const steps = `${lead},${dropScope} set geography_type to search a different level (${otherLevels}), or pass a full street address.`;
    // A level the caller set is the level they meant; only a detected chain can have missed a
    // level it never searches.
    if (requestedType) return { message, hint: steps };
    return {
      message,
      ...unnamedLevelHint(spelling, split.state?.fips, types[0] === 'place', steps),
    };
  }

  /**
   * Split a trailing state off a place name — "Seattle, WA", "Seattle, wa", "Chatham County,
   * Georgia", or a statistical area's "Omaha-Council Bluffs, NE-IA".
   *
   * After a comma, the whole final segment must be a state: a full name or territory alias
   * matched exactly and case-insensitively, an AP Stylebook abbreviation ("Wash.", "W.Va.") in
   * any case with or without its periods, or two-letter abbreviations in either case, hyphenated
   * into a list with optional spaces around each hyphen. Matching the whole segment keeps
   * "McDowell County, West Virginia" from reading as Virginia. Without a comma only uppercase
   * abbreviations and an AP abbreviation its period marks ({@link markedAbbreviation}) split,
   * since a trailing state word cannot be told apart from a place name ending in one.
   *
   * A list splits only when one of its members is a state or territory postal code, and scopes by
   * the first that is — the state the area is named for, past any member that names none
   * ("Seattle, XX-WA" is Washington). A list with no such member scopes nothing, so it stays in the
   * name, searched whole: "District II" is a West Virginia county subdivision, not "District" in a
   * state "II", and "Vancouver, BC" is no Vancouver in any state.
   */
  private splitStateSuffix(name: string): SplitName {
    const written = commaSuffix(name);
    if (written) {
      const { placeName, suffix } = written;
      // A state's name or AP abbreviation reads as its postal code, a one-member list.
      const list =
        STATE_NAME_TO_ABBR.get(suffix.toLowerCase()) ??
        apSegmentState(suffix) ??
        (STATE_LIST_SUFFIX.test(suffix) ? suffix : undefined);
      if (!list) return { placeName: name };
      const state = listState(list);
      return state ? { placeName, state } : { placeName: name, unrecognizedSuffix: suffix };
    }

    // "Charleston W. VA" is West Virginia, not a place "Charleston W." in Virginia.
    const marked = markedAbbreviation(name);
    if (marked) {
      return {
        placeName: name.slice(0, marked.start).trimEnd(),
        state: { ...marked.state, marked: true },
      };
    }

    const start = bareListStart(name);
    if (start === undefined) return { placeName: name };
    const bare = name.slice(start);
    const state = listState(bare);
    return state
      ? {
          placeName: name.slice(0, start).trimEnd(),
          state: { ...state, bareCode: bare.length === 2 },
        }
      : { placeName: name, unrecognizedSuffix: bare };
  }

  /**
   * Resolve a street address through the Census Geocoder, to the tract it sits in and every other
   * geography the tool reports for it.
   *
   * The request names the ACS vintage of acs/acs5's latest year (`ACS2024_Current` while that is
   * 2024), so the congressional and state legislative districts it answers are the ones that
   * dataset tabulates rather than the newer ones the geocoder's current vintage can hold. Layer
   * numbers and some code fields differ per vintage, so the request asks for every layer and
   * {@link GeographyService.addressCodes} reads each by name.
   */
  private async resolveAddress(address: string, ctx: Context): Promise<ResolvedGeography> {
    const vintage = `ACS${latestYearOf('acs/acs5')}_Current`;
    const url = `${GEOCODER_BASE}?address=${encodeURIComponent(address)}&benchmark=4&vintage=${vintage}&layers=all&format=json`;

    ctx.log.debug('Census Geocoder query', { address, vintage });

    const data = await this.requestJson<GeocoderResult>('the Census Geocoder', url, ctx);

    const matches = data.result?.addressMatches ?? [];

    if (matches.length === 0) {
      throw notFound(`Address "${address}" could not be geocoded.`, {
        reason: 'no_match',
        address,
        recovery: {
          hint: TRAILING_ZIP.test(address)
            ? 'Check the house number and street name, or resolve the city or county by name instead (e.g., "Seattle, WA").'
            : 'Add the ZIP code (e.g., "1600 Pennsylvania Ave NW, Washington, DC 20500"), or resolve the city or county by name instead.',
        },
      });
    }

    /**
     * Several matches are one answer when they share every core code — state, county, county
     * subdivision, tract, block group, and place. The geocoder lists them in state-name order and
     * scores none, so the first is no likelier than the rest to be the address meant: matches that
     * differ in a core code are each a distinct geography, kept under the first address that reached
     * it. Matches in the same core geographies can still fall on either side of a district or ZCTA
     * line; {@link GeographyService.agreedAddress} answers those with the codes they agree on.
     */
    const located = new Map<string, CoreGroup>();
    for (const match of matches) {
      const codes = this.addressCodes(match);
      if (!codes) continue;
      const key = coreKey(codes);
      const group = located.get(key);
      if (group) group.push({ match, codes });
      else located.set(key, [{ match, codes }]);
    }
    const groups = [...located.values()];
    const [only, ...others] = groups;

    if (!only) {
      throw notFound('Geocoder matched address but returned no geographic identifiers.', {
        reason: 'no_match',
        address,
        recovery: { hint: 'Verify the address is in a valid US location.' },
      });
    }
    if (others.length > 0) {
      throw this.ambiguousAddress(
        address,
        groups.map(([first]) => first),
      );
    }
    return this.agreedAddress(only);
  }

  /**
   * One street address from the matches of one core geography: every code they agree on, under the
   * first match's address and point. An area code the matches disagree on is left out rather than
   * taken from the first, with each match's value of it in `addressMatches`; a congress or plan year
   * goes with it once the code it qualifies is gone.
   */
  private agreedAddress(group: CoreGroup): ResolvedGeography {
    const [{ match, codes }] = group;
    const omitted = ADDRESS_AREA_FIELDS.filter(
      (field) => new Set(group.map((located) => located.codes[field])).size > 1,
    );
    const { congress, legislativeDistrictYear, ...agreed } = Object.fromEntries(
      Object.entries(codes).filter(([field]) => !omitted.includes(field as AddressAreaField)),
    ) as AddressCodes;
    const chamber =
      agreed.stateLegislativeDistrictUpperFips ?? agreed.stateLegislativeDistrictLowerFips;
    const { x, y } = match.coordinates ?? {};

    return {
      name: match.matchedAddress,
      ...agreed,
      ...(agreed.congressionalDistrictFips !== undefined && congress !== undefined && { congress }),
      ...(chamber !== undefined &&
        legislativeDistrictYear !== undefined && { legislativeDistrictYear }),
      ...(typeof y === 'number' && { latitude: y }),
      ...(typeof x === 'number' && { longitude: x }),
      ...(omitted.length > 0 && {
        addressMatches: {
          omitted,
          matches: group.map((located) => ({
            matchedAddress: located.match.matchedAddress,
            values: Object.fromEntries(
              omitted.flatMap((field) => {
                const value = located.codes[field];
                return value === undefined ? [] : [[field, value]];
              }),
            ),
          })),
        },
      }),
    };
  }

  /**
   * The codes one geocoder match resolves to — every code the tool reports, without the matched
   * address or its point. Undefined when the match names no state.
   *
   * State, county, and tract come from the tract layer, or the block group's, which carries the
   * same fields; the state falls back to an incorporated place, then the state layer. Most layers
   * are read by their whole name, which keeps a neighbor out: "Tribal Census Tracts" is no tract,
   * "Census Designated Places" no incorporated place, "Metropolitan Divisions" no metro area. The
   * district and ZCTA layers name the vintage's congress or year ("119th Congressional Districts",
   * "2024 State Legislative Districts - Upper", "2020 Census ZIP Code Tabulation Areas"), so they
   * are read by the rest of the name. A district code is its `GEOID` after the 2-digit state, since
   * the field holding it alone changes name with the congress (`CD119`, `CD120`). A layer the
   * geocoder does not answer leaves its field absent.
   */
  private addressCodes(match: GeocoderMatch): AddressCodes | undefined {
    const layers = match.geographies ?? {};
    const layer = (name: string) => layers[name]?.[0];
    const layerEndingIn = (suffix: string) =>
      Object.entries(layers).find(([name]) => name.endsWith(suffix))?.[1][0];
    const code = (row: GeocoderRow | undefined, field: string, width = 0) =>
      row && this.levelCode(row, field, width);
    const withinState = (row: GeocoderRow | undefined) => code(row, 'GEOID')?.slice(2) || undefined;
    const whole = (row: GeocoderRow | undefined, field: string) => {
      const value = code(row, field);
      return value && /^\d+$/.test(value) ? Number(value) : undefined;
    };

    const tract = layer('Census Tracts') ?? layer('Census Block Groups');
    const stateFips =
      code(tract, 'STATE', 2) ??
      code(layer('Incorporated Places'), 'STATE', 2) ??
      code(layer('States'), 'STATE', 2);
    if (!stateFips) return;

    const countyFips = code(tract, 'COUNTY', 3);
    const tractFips = code(tract, 'TRACT', 6);
    const countySubdivisionFips = code(layer('County Subdivisions'), 'COUSUB', 5);
    const blockGroupFips = code(layer('Census Block Groups'), 'BLKGRP', 1);
    const placeFips = code(layer('Incorporated Places'), 'PLACE', 5);
    const district = layerEndingIn(' Congressional Districts');
    const congressionalDistrictFips = withinState(district);
    const congress = congressionalDistrictFips && whole(district, 'CDSESSN');
    const upper = layerEndingIn(' State Legislative Districts - Upper');
    const lower = layerEndingIn(' State Legislative Districts - Lower');
    const upperFips = withinState(upper);
    const lowerFips = withinState(lower);
    const planYear = (upperFips || lowerFips) && (whole(upper, 'LSY') ?? whole(lower, 'LSY'));
    const unifiedFips = withinState(layer('Unified School Districts'));
    const elementaryFips = withinState(layer('Elementary School Districts'));
    const secondaryFips = withinState(layer('Secondary School Districts'));
    const zctaFips = code(layerEndingIn(' ZIP Code Tabulation Areas'), 'GEOID', 5);
    const cbsaFips = code(
      layer('Metropolitan Statistical Areas') ?? layer('Micropolitan Statistical Areas'),
      'GEOID',
      5,
    );

    return {
      geographyType: tractFips ? 'tract' : countyFips ? 'county' : 'state',
      fipsSummary: tractFips ?? countyFips ?? stateFips,
      stateFips,
      ...(countyFips && { countyFips }),
      ...(countySubdivisionFips && { countySubdivisionFips }),
      ...(tractFips && { tractFips }),
      ...(blockGroupFips && { blockGroupFips }),
      ...(placeFips && { placeFips }),
      ...(congressionalDistrictFips && { congressionalDistrictFips }),
      ...(typeof congress === 'number' && { congress }),
      ...(upperFips && { stateLegislativeDistrictUpperFips: upperFips }),
      ...(lowerFips && { stateLegislativeDistrictLowerFips: lowerFips }),
      ...(typeof planYear === 'number' && { legislativeDistrictYear: planYear }),
      ...(unifiedFips && { schoolDistrictUnifiedFips: unifiedFips }),
      ...(elementaryFips && { schoolDistrictElementaryFips: elementaryFips }),
      ...(secondaryFips && { schoolDistrictSecondaryFips: secondaryFips }),
      ...(zctaFips && { zctaFips }),
      ...(cbsaFips && { cbsaFips }),
    };
  }

  /**
   * Build the `ambiguous_name` error for a street address the geocoder matched in several core
   * geographies. Each candidate is named by its matched address beside every core code it resolves
   * to, so the caller can re-call with it or take its codes straight to census_query_data. The hint
   * lists each candidate's county and tract, plus every other core code the candidates differ in —
   * the state, county subdivision, block group, or incorporated place — so no two read alike. An
   * address takes no county scope, so the hint never points at county_fips, and it asks for a ZIP
   * only when the address has none and the matched addresses' ZIPs tell them apart.
   */
  private ambiguousAddress(address: string, located: LocatedMatch[]) {
    const candidates = located.slice(0, MAX_CANDIDATES).map(({ match, codes }) => ({
      name: match.matchedAddress,
      geographyType: codes.geographyType,
      fipsSummary: codes.fipsSummary,
      ...(codes.stateFips && {
        stateFips: codes.stateFips,
        stateAbbr: STATE_FIPS_TO_ABBR[codes.stateFips] ?? '',
      }),
      ...(codes.countyFips && { countyFips: codes.countyFips }),
      ...(codes.countySubdivisionFips && { countySubdivisionFips: codes.countySubdivisionFips }),
      ...(codes.tractFips && { tractFips: codes.tractFips }),
      ...(codes.blockGroupFips && { blockGroupFips: codes.blockGroupFips }),
      ...(codes.placeFips && { placeFips: codes.placeFips }),
    }));

    const differs = (
      field: 'stateFips' | 'countySubdivisionFips' | 'blockGroupFips' | 'placeFips',
    ) => new Set(located.map(({ codes }) => codes[field])).size > 1;
    const separating = {
      state: differs('stateFips'),
      subdivision: differs('countySubdivisionFips'),
      blockGroup: differs('blockGroupFips'),
      place: differs('placeFips'),
    };
    const listed = candidates
      .map((c) => {
        const within = [
          separating.state && `state ${c.stateFips}`,
          c.countyFips && `county ${c.countyFips}`,
          separating.subdivision &&
            (c.countySubdivisionFips
              ? `county subdivision ${c.countySubdivisionFips}`
              : 'no county subdivision'),
          c.tractFips && `tract ${c.tractFips}`,
          separating.blockGroup &&
            (c.blockGroupFips ? `block group ${c.blockGroupFips}` : 'no block group'),
          separating.place && (c.placeFips ? `place ${c.placeFips}` : 'no incorporated place'),
        ]
          .filter(Boolean)
          .join(', ');
        return `"${c.name}"${within && ` (${within})`}`;
      })
      .join(', ');
    const remaining = located.length - candidates.length;
    const more = remaining > 0 ? `, and ${remaining} more` : '';
    const zips = located.map(({ match }) => TRAILING_ZIP.exec(match.matchedAddress)?.[0].trim());
    const sharedZip = zips[0] !== undefined && zips.every((zip) => zip === zips[0]);
    const zip =
      TRAILING_ZIP.test(address) || sharedZip ? '' : ' — or add the ZIP code to the address';

    return validationError(
      `"${address}" matched ${located.length} addresses in different geographies.`,
      {
        reason: 'ambiguous_name',
        candidates,
        recovery: {
          hint: `Re-call census_resolve_geography with the matched address you mean — ${listed}${more}${zip}.`,
        },
      },
    );
  }

  /**
   * Ordered layer chain for a name with no explicit `geography_type`.
   *
   * A bare 5-digit ZIP (or ZIP+4) is a ZCTA — only codes are digits, and a caller holding a
   * place, county, or CBSA code has no reason to resolve it. Anything that is neither that, a
   * state name, nor a county/tract keyword is tried as a place
   * first and a county second, so "Seattle, WA" reaches the place layer while a name that
   * exists only as a county-equivalent still resolves. Keywords match whole words only —
   * "Marlborough" and "Parishville" are places — and "borough" tries the county layer before
   * the place layer, since it names an Alaska county-equivalent and a PA/NJ place alike. A name with
   * "County" or "Parish" asks the county layer alone, and the place layer only after a miss there
   * ({@link GeographyService.readsAsPlaceNext}).
   * A spelled-out state name must match
   * the whole input — a substring test would read "West Virginia University" as a state.
   *
   * "New York" resolves to the state: the Census place name for New York City is also
   * exactly "New York", and there is no qualifier a caller would naturally add to tell them
   * apart, so the city requires an explicit `geography_type: "place"`.
   *
   * A state suffix naming one of the twelve states whose towns and townships govern adds the
   * county subdivision level after county: an exact subdivision then outranks a place with a
   * longer name or a CDP named exactly it ("Greenwich, CT" is Greenwich town), while an exact county
   * still answers first ("Plymouth, MA" is Plymouth County). A subdivision whose longer name the
   * input starts a word of outranks a place or county that holds it only inside a word ("Ida, WI"
   * is Mount Ida town, not Oneida County).
   */
  private detectGeographyTypes(name: string, { state }: SplitName): GeographyType[] {
    const trimmed = name.trim();
    const lower = trimmed.toLowerCase();

    if (ZIP_CODE.test(trimmed)) return [ZCTA];
    if (statePostalCode(trimmed)) return ['state'];
    if (COUNTY_WORD.test(trimmed)) return ['county'];
    if (/\bborough\b/.test(lower)) return ['county', 'place'];
    if (/\btract\b/.test(lower)) return ['tract'];
    return GOVERNMENT_SUBDIVISION_STATES.has(state?.abbr ?? '')
      ? ['place', 'county', COUNTY_SUBDIVISION]
      : ['place', 'county'];
  }

  private looksLikeAddress(name: string): boolean {
    return /^\d+\s+\w/.test(name.trim());
  }
}

// --- Init/accessor pattern ---

let _service: GeographyService | undefined;

export function initGeographyService(): void {
  _service = new GeographyService();
}

export function getGeographyService(): GeographyService {
  if (!_service) {
    throw new Error('GeographyService not initialized — call initGeographyService() in setup()');
  }
  return _service;
}
