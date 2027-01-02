/**
 * @fileoverview Census Bureau Data API service. Handles data queries, response parsing,
 * and suppression code resolution for api.census.gov/data endpoints.
 * @module services/census-api/census-api-service
 */

import {
  McpError,
  requestCancelled,
  serviceUnavailable,
  timeout,
  unauthorized,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  BoundedCache,
  fetchWithTimeout,
  httpErrorFromResponse,
  type RequestContext,
} from '@cyanheads/mcp-ts-core/utils';
import { getDiscoveryConfig, getServerConfig } from '@/config/server-config.js';
import {
  canonicalGeoid,
  geoidLayout,
  listedForm,
  shortGeoidWidth,
  splitGeoid,
} from '@/mcp-server/tools/geoid-layout.js';
import { CensusFiles, fileLevels, isFileDataset } from '@/services/census-files/census-files.js';
import type { FileSource } from '@/services/census-files/file-source.js';
import type { IndicatorFile } from '@/services/census-files/indicator-file.js';
import { resetIndicatorFiles } from '@/services/census-files/indicator-store.js';
import { nameWithState, US_STATES } from '@/services/geography/us-states.js';
import {
  censusDatasetUrl,
  geographyNameColumn,
  isEstimateSeries,
  isWorkforceDataset,
} from '@/services/variable-cache/estimate-series.js';
import type { CensusGroup, CensusVariable } from '@/services/variable-cache/types.js';
import {
  annotationColumnsFor,
  DATASET_AVAILABLE_YEARS,
  describeSiblingHolders,
  getVariableCacheService,
  isAcsDataset,
  knownAppliedFilterDefaults,
  usesDecennialSentinels,
} from '@/services/variable-cache/variable-cache-service.js';
import { CODE_CHARACTERS, stripAroundCode } from '@/services/variable-cache/variable-search.js';
import { WorkforceQueries, type WorkforceResult } from '@/services/workforce/workforce-queries.js';
import { applyWorkforceStatus } from '@/services/workforce/workforce-status.js';
import {
  type CensusRequestContext as Context,
  isCensusCallDeadline,
  readCensusText,
  withCensusRetry,
} from './census-request.js';
import { censusHttpError, FIRST_UNKNOWN_ONLY } from './errors.js';
import type {
  CensusDataRow,
  CensusGeographyLevel,
  CensusPredicateValue,
  CensusRawResponse,
  CensusVariableValue,
  GeographyCheck,
  SuppliedParent,
} from './types.js';
import {
  ACS_CONTROLLED_MOE,
  ACS_NOT_APPLICABLE,
  ACS_NOT_COMPUTABLE_MOE,
  ACS_OPEN_ENDED_MOE,
  ACS_SENTINEL_REASONS,
  ACS_SYMBOL_SENTINELS,
  CENSUS_FLAGS,
  DECENNIAL_SENTINEL_REASONS,
} from './types.js';

/**
 * Census answers oversized requests with either a 400 or a retryable 5xx. Plan all chunks first,
 * including the encoded get list, repeated predicates and key, so one bad member costs no requests.
 * A literal comma separates ucgids, while a comma in the for clause is percent-encoded.
 * `maxMembers` caps the codes of one request where the dataset answers a longer list too slowly.
 */
function dataUrls(
  prefix: string,
  members: string,
  separator: ',' | '%2C',
  suffix: string,
  maxMembers = Number.POSITIVE_INFINITY,
): string[] {
  const room = 7400 - prefix.length - suffix.length;
  const encoded = members.split(',').map((member) => encodeURIComponent(member));
  const joined = encoded.join(separator);
  if (joined.length <= room && encoded.length <= maxMembers) return [`${prefix}${joined}${suffix}`];

  const urls: string[] = [];
  let chunk = '';
  let held = 0;
  for (const member of new Set(encoded)) {
    if (member.length > room || member === '*') {
      throw validationError(
        'The encoded Census request is too long even without a list of geographies.',
        {
          reason: 'request_too_long',
          retryable: false,
          recovery: {
            hint: 'Send shorter geography codes, fewer variables or fewer predicate values. Send a wildcard by itself.',
          },
        },
      );
    }
    if (chunk && (held === maxMembers || chunk.length + separator.length + member.length > room)) {
      urls.push(`${prefix}${chunk}${suffix}`);
      chunk = '';
      held = 0;
    }
    chunk = chunk ? `${chunk}${separator}${member}` : member;
    held += 1;
  }
  urls.push(`${prefix}${chunk}${suffix}`);
  return urls;
}

/** The 50 states and DC, every state `abscs` publishes (`territory-coverage.ts`). */
const STATES_AND_DC = US_STATES.flatMap(({ fips }) => (Number(fips) < 60 ? [fips] : [])).join(',');

/**
 * The most states one `abscs` request names. The 2020 and 2021 vintages take 12 to 33 s to answer
 * `state:*` or a list of all 51 codes, where one attempt gets 15 (`DATA_ATTEMPT_TIMEOUT_MS`), and 1
 * to 6 s for each half of that list. 2022 to 2024 are near the limit too (11 to 14 s for `*`), and
 * 2017 to 2019 answer either form within a second (api.census.gov, 2026-12-31). Levels inside a
 * state are slow another way (`slowOwnerFilters`), and no level of `absnesd` is slow.
 */
const ABSCS_STATES_PER_REQUEST = 26;

/** The `for=` clause of `geographyFips` at a level, as one or more request URLs. */
function forUrls(
  { dataset, geographyLevel }: { dataset: string; geographyLevel: string },
  geographyFips: string,
  prefix: string,
  suffix: string,
): string[] {
  const split = dataset === 'abscs' && geographyLevel.trim().toLowerCase() === 'state';
  return dataUrls(
    `${prefix}&for=${encodeURIComponent(geographyLevel)}%3A`,
    split && geographyFips.trim() === '*' ? STATES_AND_DC : geographyFips,
    '%2C',
    suffix,
    split ? ABSCS_STATES_PER_REQUEST : undefined,
  );
}

/** The code that counts every firm in each owner dimension of `abscs`. */
const ABSCS_OWNER_TOTALS = [
  ['SEX', '001'],
  ['ETH_GROUP', '001'],
  ['RACE_GROUP', '00'],
  ['VET_GROUP', '001'],
] as const;

/**
 * The owner dimensions a query of several `abscs` geographies in one state pins to a single group,
 * each with its total's code. Alone, `RACE_GROUP=40` takes 23 to 43 s over a state's counties and
 * past 60 over its economic places, on every attempt. Beside the total it takes under 2 s, as it
 * does for `SEX=002` across every race (api.census.gov, 2022 to 2024, 2026-12-31). `queryData`
 * therefore asks for both and drops the total's rows.
 */
function slowOwnerFilters(
  params: { dataset: string; geographyFips: string; parentFips?: string },
  predicates: Readonly<Record<string, string | readonly string[]>>,
): (typeof ABSCS_OWNER_TOTALS)[number][] {
  const { dataset, geographyFips, parentFips } = params;
  if (dataset !== 'abscs' || !parentFips || parentFips === '*' || !/[*,]/.test(geographyFips))
    return [];
  return ABSCS_OWNER_TOTALS.filter(([code, total]) => {
    const value = predicates[code];
    const [only, ...others] = typeof value === 'string' ? [value] : (value ?? []);
    return only !== undefined && others.length === 0 && only !== '*' && only !== total;
  });
}

/** `raw` without the rows that hold the total of a dimension in `totals`. */
function withoutTotals(
  raw: CensusRawResponse,
  totals: readonly (readonly [code: string, total: string])[],
): CensusRawResponse {
  const [header, ...rows] = raw;
  if (!header || totals.length === 0) return raw;
  const held = totals.map(([code, total]) => [header.indexOf(code), total] as const);
  return [header, ...rows.filter((row) => held.every(([at, total]) => row[at] !== total))];
}

/** The Census API rejects a request whose `get=` list names more than this many columns. */
const GET_COLUMN_LIMIT = 50;

/**
 * Local code widths for compound collection GEOIDs outside the ordinary geography_fips layouts.
 * Keys are Census summary levels, which can contain letters (e.g. 06V for an estate).
 */
const COLLECTION_CODE_WIDTHS = new Map([
  ['06V', 5], // Estate
  ['170', 5], // Consolidated city
  ['251', 3], // Tribal subdivision
  ['256', 6], // Tribal census tract
  ['258', 1], // Tribal block group
  ['420', 5], // Urban area within state
  ['610', 3], // Upper state legislative district
  ['620', 3], // Lower state legislative district
  ['700', 6], // Voting district
  ['795', 5], // Public use microdata area
  ['871', 5], // ZCTA (or part) within state
  ['904', 3], // Planning region within state
  ['950', 5], // Elementary school district
  ['960', 5], // Secondary school district
  ['980', 5], // Administrative school district
]);

/**
 * A collection row's echoed ucgid: the child's seven-character summary identifier (its summary
 * level, then its variant, as in `620L900`), `US`, then the row's GEOID as the Census publishes it,
 * whatever its characters — voting district codes carry hyphens, periods, slashes, and lowercase
 * letters (`7000000US1328900JV/W`, `7000000US0401300011a`), Vermont's legislative districts
 * hyphens (`620L900US50A-1`). The identifier starts after the fixed nine characters, so a second
 * `US` inside it (`7000000US1719500US01`) is part of it. Every GEOID the Census publishes is
 * printable ASCII without a space, so a value with whitespace, a control character, or a character
 * outside ASCII is not one. Only the nation's (`0100000US`) is empty.
 */
const COLLECTION_UCGID = /^([A-Z0-9]{3})[A-Z0-9]{4}US([!-~]*)$/;

/** These collections echo a six-character suffix that can differ from the direct VTD code. */
export function needsDirectVtd(dataset: string, year: number, ucgid?: string): boolean {
  return (
    dataset === 'dec/pl' &&
    (year === 2000 || year === 2010) &&
    Boolean(ucgid?.startsWith('pseudo(')) &&
    ucgid?.slice(-8, -5) === '700'
  );
}

const DATA_ATTEMPT_TIMEOUT_MS = 15_000;
// Widened decennial interval checks cap headers at 15 s, then allow up to 30 s for the body.
const DECENNIAL_INTERVAL_ATTEMPT_MS = 30_000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

const redactApiKey = (text: string): string =>
  text.replace(/([?&]key=)[^&\s"'`<>]+/gi, '$1REDACTED');

/** Redact any `key=` query parameter from a runtime error (and nested causes) before chaining. */
function redactErrorCause(error: Error, depth = 0): Error {
  const redacted = redactApiKey(error.message);
  const cause =
    error.cause instanceof Error
      ? depth < 4
        ? redactErrorCause(error.cause, depth + 1)
        : undefined
      : typeof error.cause === 'string'
        ? redactApiKey(error.cause)
        : error.cause;
  if (redacted === error.message && cause === error.cause) return error;
  const copy = new Error(redacted, cause === undefined ? undefined : { cause });
  copy.name = error.name;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? Object.assign(copy, { code }) : copy;
}

const isTimeoutReason = (reason: unknown): boolean =>
  typeof reason === 'object' &&
  reason !== null &&
  'name' in reason &&
  reason.name === 'TimeoutError';

/**
 * Fetch a Census GET request whose response headers are capped at `headerTimeoutMs` while a
 * started reply (2xx body or non-2xx error body) gets up to `totalTimeoutMs` total. Disarms the
 * header timer as soon as final non-redirect headers arrive so a slow or stalled non-2xx error
 * body still preserves its HTTP status, retryability, and `Retry-After` instead of aborting as a
 * retryable header timeout.
 */
async function fetchTextWithHeaderTimeout(
  url: string,
  headerTimeoutMs: number,
  totalTimeoutMs: number,
  signal: AbortSignal,
  ctx: Context,
): Promise<{ status: number; text: string }> {
  const headerAbort = new AbortController();
  const headerReason = new DOMException(
    `Census API response headers timed out after ${headerTimeoutMs}ms.`,
    'TimeoutError',
  );
  const totalAbort = new AbortController();
  const totalReason = new DOMException(
    `Census API response timed out after ${totalTimeoutMs}ms.`,
    'TimeoutError',
  );
  const headerTimer = setTimeout(() => headerAbort.abort(headerReason), headerTimeoutMs);
  const totalTimer = setTimeout(() => totalAbort.abort(totalReason), totalTimeoutMs);
  const fetchSignal = AbortSignal.any([signal, totalAbort.signal, headerAbort.signal]);

  const classifyAbort = (cause: unknown): McpError | undefined => {
    if (ctx.signal.aborted) {
      return isTimeoutReason(ctx.signal.reason)
        ? timeout('Census API request timed out.', { errorSource: 'FetchSignalTimeout' })
        : requestCancelled('Census API request was aborted.', { errorSource: 'FetchAborted' });
    }
    if (signal.aborted) {
      return isTimeoutReason(signal.reason)
        ? timeout('Census API request exceeded its retry deadline.', {
            errorSource: 'FetchSignalTimeout',
          })
        : requestCancelled('Census API request was aborted.', { errorSource: 'FetchAborted' });
    }
    const safeCause = cause instanceof Error ? { cause: redactErrorCause(cause) } : undefined;
    if (headerAbort.signal.reason === headerReason) {
      return timeout(headerReason.message, { errorSource: 'FetchTimeout' }, safeCause);
    }
    if (totalAbort.signal.reason === totalReason) {
      return timeout(totalReason.message, { errorSource: 'FetchTimeout' }, safeCause);
    }
    return;
  };

  try {
    let target = url;
    let currentUrl = new URL(url);
    let redirects = 0;
    let response: Response;
    for (;;) {
      response = await fetch(target, { redirect: 'manual', signal: fetchSignal });
      const location = REDIRECT_STATUS.has(response.status)
        ? response.headers.get('location')
        : null;
      if (!location) break;
      await response.body?.cancel().catch(() => undefined);
      redirects += 1;
      if (redirects > MAX_REDIRECTS) {
        throw validationError(`Too many redirects (${MAX_REDIRECTS}) — possible redirect loop`, {
          maxRedirects: MAX_REDIRECTS,
          reason: 'too_many_redirects',
        });
      }
      const next = new URL(location, currentUrl);
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw validationError('Only HTTP and HTTPS URLs are allowed.', { reason: 'invalid_url' });
      }
      currentUrl = next;
      target = next.href;
    }

    // Final headers arrived: disarm the 15 s header timer before reading either a 2xx or non-2xx body.
    clearTimeout(headerTimer);

    if (!response.ok) {
      const httpError = await httpErrorFromResponse(response, {
        service: 'Census API',
        data: { errorSource: 'FetchHttpError' },
      });
      // Caller cancellation and retry-deadline expiry outrank the HTTP status (matching
      // `fetchWithTimeout`), whereas a per-attempt body timeout preserves the HTTP status.
      if (signal.aborted) throw classifyAbort(httpError) ?? httpError;
      throw httpError;
    }

    const text = await response.text();
    return { status: response.status, text };
  } catch (error) {
    if (error instanceof McpError && error.data?.errorSource === 'FetchHttpError') {
      throw error;
    }
    const aborted = classifyAbort(error);
    if (aborted) throw aborted;
    if (error instanceof McpError) throw error;
    throw serviceUnavailable(
      'Network error during Census API request.',
      {
        originalErrorName: error instanceof Error ? error.name : 'UnknownError',
        errorSource: 'FetchNetworkErrorWrapper',
      },
      error instanceof Error ? { cause: redactErrorCause(error) } : undefined,
    );
  } finally {
    clearTimeout(headerTimer);
    clearTimeout(totalTimer);
  }
}

/**
 * Time a data-endpoint request gets, every attempt and backoff included. Without it a hung
 * endpoint held the call through four 15-second attempts and their backoff, about 67 s — past the
 * 60-second request timeout MCP SDK clients default to, so the caller saw a client timeout rather
 * than this server's error. Every California block group on acs/acs5 2024 with 49 variables
 * answered in 11–14 s end to end, so the first attempt keeps its full 15 s and a second full
 * attempt still fits after a fast transient failure. A hung endpoint settles here, 20 s inside the
 * client default once metadata is cached. Metadata and this local ceiling also share a 50 s
 * upstream budget on keyed tool calls; standalone metadata calls retain their local timeouts.
 */
const DATA_REQUEST_DEADLINE_MS = 40_000;

/**
 * Zero-pad a fixed-width parent FIPS code to the width the Census API matches on, returning
 * undefined for a blank value so it reads as omitted. State codes are 2 digits and county codes
 * 3; the API compares them literally, so `state:5` finds nothing where `state:05` finds Arkansas.
 *
 * `*` is a scope, not a code — `in=state:53 county:*` is the only way to reach every block group
 * in a state — so it passes through untouched rather than becoming `00*`.
 */
export function padFips(value: string | undefined, width: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return;
  return trimmed === '*' ? trimmed : trimmed.padStart(width, '0');
}

/**
 * Canonicalize caller variable codes to the uppercase form they are compared and deduplicated in.
 * The Census API matches `get=` case-sensitively — `b19013_001e` is a 400 — and every column is
 * uppercase except the comparison profiles' significance columns (`CP03_2024to2019_062SS`) and the
 * Quarterly Workforce Indicators (`EmpEnd`), so the data tools pass these codes through
 * `VariableCacheService.resolveSpellings` for the spelling the request sends and the response is
 * keyed by. Three pairs of workforce measures are the only columns that collide once uppercased, and
 * both spellings of each hold the same value. A blank code names no column, so it is dropped the way
 * a blank scope input is, and a repeat is dropped because the response is keyed by code and can hold
 * each one once.
 */
export function normalizeVariableCodes(codes: readonly string[]): string[] {
  return [...new Set(codes.map((code) => code.trim().toUpperCase()).filter(Boolean))];
}

/**
 * One item of a caller's `variables` list. An entry can hold several (`"B01003_001E, B19013_001E"`),
 * so the tools read items, never entries.
 *
 * - `code`: a token of ASCII letters, digits, and underscores alone, as written.
 * - `group`: a table in the Census API's whole-table syntax, `group(<ID>)` in any case; its ID.
 * - `not_code`: text that names no column — a token holding any other character (`B01003-001E`),
 *   or a piece or entry with no letter, digit, or underscore at all (`-`). No column of any dataset
 *   and vintage the server lists holds a character outside ASCII letters, digits, and `_`, and the
 *   Census API answers such a code with an empty 204 rather than an error.
 */
export type VariableItem =
  | { kind: 'code'; code: string }
  | { kind: 'group'; table: string }
  | { kind: 'not_code'; text: string };

/**
 * A `group(<ID>)` item in any case, its ID captured. `[^()]` stops every attempt at the next
 * parenthesis, so cutting the items out of an entry is linear in its length.
 */
const GROUP_ITEM = /group\(([^()]*)\)/i;

/** What separates two codes inside one entry. */
const CODE_SEPARATOR = /[\s,;]+/;

/**
 * The items a caller's `variables` entries hold, in input order. An entry's `group(<ID>)` items are
 * cut out first, so a space inside one (`group( B01001 )`) splits nothing; the rest splits on commas,
 * semicolons, and whitespace, and each piece drops the punctuation around it (`stripAroundCode`). A
 * blank entry or piece holds nothing, as a blank scope input does. A nonblank entry left holding no
 * item (`","`) is itself `not_code`, so nothing a caller wrote is passed over unread. Linear in the
 * entries' total length.
 */
export function readVariableItems(entries: readonly string[]): VariableItem[] {
  return entries.flatMap((entry) => {
    const items: VariableItem[] = [];
    // Split on a pattern with one capture group, so every odd part is a group ID.
    entry.split(GROUP_ITEM).forEach((part, index) => {
      if (index % 2 === 1) {
        items.push({ kind: 'group', table: stripAroundCode(part) || part.trim() });
        return;
      }
      for (const piece of part.split(CODE_SEPARATOR)) {
        if (!piece) continue;
        const token = stripAroundCode(piece);
        items.push(
          CODE_CHARACTERS.test(token)
            ? { kind: 'code', code: token }
            : { kind: 'not_code', text: token || piece },
        );
      }
    });
    const trimmed = entry.trim();
    if (items.length === 0 && trimmed) items.push({ kind: 'not_code', text: trimmed });
    return items;
  });
}

/** A caller's `variables` as a data query reads them (`readVariableItems`). */
export interface VariableEntries {
  /** The codes, uppercased, each once, in input order (`normalizeVariableCodes`). */
  codes: string[];
  /** Text that names no column, uppercased, each once, in input order. */
  notCodes: string[];
  /** The IDs of the `group(<ID>)` items, uppercased, each once; a blank ID names no table. */
  tables: string[];
}

/** Both data tools' reading of `variables`: each list deduplicated, each text uppercased. */
export function readVariableEntries(entries: readonly string[]): VariableEntries {
  const items = readVariableItems(entries);
  return {
    codes: normalizeVariableCodes(
      items.flatMap((item) => (item.kind === 'code' ? [item.code] : [])),
    ),
    notCodes: normalizeVariableCodes(
      items.flatMap((item) => (item.kind === 'not_code' ? [item.text] : [])),
    ),
    tables: normalizeVariableCodes(
      items.flatMap((item) => (item.kind === 'group' ? [item.table] : [])),
    ),
  };
}

/**
 * An input that names one column (`sort_by`), read by the rules a `variables` entry is
 * (`readVariableItems`) — `"b19013_001e."` is B19013_001E. Text is uppercased, as codes are.
 *
 * - `omitted`: blank or absent.
 * - `code`: one code.
 * - `not_code`: one item that names no column, a table included (`group(B01001)`).
 * - `several`: more than one item, given as the whole input.
 */
export type SingleVariableCode =
  | { kind: 'omitted' }
  | { kind: 'code'; code: string }
  | { kind: 'not_code'; text: string }
  | { kind: 'several'; text: string };

/** Read a one-column input (`SingleVariableCode`); the caller decides what each kind fails as. */
export function readVariableCode(value: string | undefined): SingleVariableCode {
  const text = value?.trim() ?? '';
  const [item, ...rest] = readVariableItems([text]);
  if (item === undefined) return { kind: 'omitted' };
  if (rest.length > 0) return { kind: 'several', text: text.toUpperCase() };
  switch (item.kind) {
    case 'code':
      return { kind: 'code', code: item.code.toUpperCase() };
    case 'group':
      return { kind: 'not_code', text: `group(${item.table.toUpperCase()})` };
    case 'not_code':
      return { kind: 'not_code', text: item.text.toUpperCase() };
  }
}

const CONJUNCTION = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * The message and recovery of the `variable_not_found` a data query fails with, before any request,
 * when `variables` holds text that names no column (`VariableEntries.notCodes`): every such text,
 * quoted, and what to send instead.
 */
export function describeNotVariableCodes(texts: readonly string[]): {
  message: string;
  hint: string;
} {
  const quoted = CONJUNCTION.format(texts.map((text) => `"${text}"`));
  return {
    message:
      texts.length === 1
        ? `${quoted} is not a variable code.`
        : `${quoted} are not variable codes.`,
    hint: 'A code holds only letters, digits, and underscores, as B01003_001E does. Send each code as its own entry, or several in one entry separated by commas, semicolons, or spaces; census_search_variables finds the code for a concept.',
  };
}

/**
 * Canonicalize a caller's predicate map. Keys are uppercased, since `naics2017` has exactly one
 * meaning, and `VariableCacheService.resolvePredicates` gives them the dataset's own spelling once its
 * dictionary is loaded. Values are trimmed, and a blank value
 * is dropped: the Census API reads `NAICS2017=` as a group-by over every category, the same as
 * `*`, while a blank is what a form-based client sends for a field it left empty — and "blank is
 * treated as omitted" is the rule the scope inputs already follow.
 *
 * `*` stays and a list remains a list. Query input validation has already rejected blank or
 * wildcard list elements.
 */
export function normalizePredicates(
  input: Readonly<Record<string, string | readonly string[]>> | undefined,
): {
  predicates: Record<string, string | string[]>;
  wildcards: string[];
} {
  const predicates: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of Object.entries(input ?? {})) {
    const trimmed = typeof value === 'string' ? value.trim() : value.map((code) => code.trim());
    if (trimmed) predicates[key.trim().toUpperCase()] = trimmed;
  }
  return {
    predicates,
    wildcards: Object.keys(predicates).filter((code) => predicates[code] === '*'),
  };
}

/**
 * A dimension a predicate set to `*`. The API echoes its code on every row; `labelColumn` is the
 * dimension's own `_LABEL`/`_DESC` attribute, requested alongside when the dataset publishes one.
 */
export interface WildcardColumn {
  code: string;
  labelColumn?: string;
}

/** Every family of column a data query can put in `get=`, beyond `NAME`. */
export interface QueryColumns {
  /**
   * Annotation column per ACS or decennial interval statistic (`openEndedColumnsFor`),
   * read to tell an estimate standing for an open-ended interval ("2,000,000+") from an exact one,
   * and never returned. Keyed by the estimate's code, or by its margin of error's when the margin
   * was listed without it, since the margin beside such an estimate is no margin; for such a
   * margin on the acs/acs1 and acs/acs5 2010 year columns, the column is the estimate itself,
   * whose cell names the interval. A column a requested table already returns is read from the
   * table rather than sent. Fitted in the order it lists codes.
   */
  annotationColumns?: Record<string, string>;
  /**
   * Dimensions to name in `get=` for a row per category (`breakdownColumnsFor`), on a dataset that
   * refuses a `*` predicate. The query cannot run without them, so they are required columns.
   */
  breakdownColumns?: readonly string[];
  /** The district series uses SD_NAME for the geography column, and the workforce series has none. */
  dataset?: string;
  /** Label attribute per filter dimension the query left unset, keyed by dimension code. */
  defaultLabelColumns?: Record<string, string>;
  /**
   * Flag column per measure, keyed by the measure's code (e.g. `{ RCPTOT: 'RCPTOT_F' }`), fitted
   * in the order it lists codes.
   */
  flagColumns?: Record<string, string>;
  /** A table requested whole, sent as one `group(<ID>)` item that returns all its columns. */
  group?: CensusGroup;
  /** Label column per record dimension, keyed by dimension code; both are requested. */
  recordColumns?: Record<string, string>;
  /**
   * The columns a comparison's share (`denominator`) reads: its denominator, which also sits in
   * `variables` since every row returns it, and each part's margin of error (ACS) or flag column
   * (the business datasets) where the dataset publishes one (`shareColumnsFor`). Required like the
   * caller's codes, and counted as columns the server adds whether or not the caller names them. A
   * margin column the caller did not name is read only to pair with its estimate, never returned.
   */
  shareColumns?: string[];
  /** The caller's variable codes. */
  variables: string[];
  /** Dimensions a predicate set to `*`; only their label columns are requested. */
  wildcardColumns?: WildcardColumn[];
}

/** The `get=` item that requests a whole table — the Census API matches the ID's case exactly. */
function groupToken(group: CensusGroup): string {
  return `group(${group.id})`;
}

/**
 * The caller's codes a request names one by one: every one, less those a requested table already
 * returns. The Census API answers such a code twice when it is also named, and naming it would
 * spend a column of the limit on nothing.
 */
export function codesSentFor(columns: Pick<QueryColumns, 'group' | 'variables'>): string[] {
  if (!columns.group) return columns.variables;
  const returned = new Set(columns.group.columns);
  return columns.variables.filter((code) => !returned.has(code));
}

/**
 * The codes each row is keyed by, in order: the caller's, then each column of a requested table
 * they do not already name, in the table's line order (`CensusGroup.columns`). A table's
 * annotation columns — a code plus `A` (`B01001_001EA`, `P1_001NA`), whose sentinels the decoded
 * value already explains — and the `GEO_ID` and `NAME` every table carries are left out unless
 * the caller names them; every other column stays, the comparison profiles' significance columns
 * (`CP03_2024to2019_062SS`) and the ACS margins of error included. `variable_labels` is built from
 * the same list, so the rows and the map cover the same columns.
 */
export function rowCodesFor(columns: Pick<QueryColumns, 'group' | 'variables'>): string[] {
  if (!columns.group) return columns.variables;
  const returned = new Set(columns.group.columns);
  const listed = new Set(columns.variables);
  const annotation = (code: string) => code.endsWith('A') && returned.has(code.slice(0, -1));
  return [
    ...columns.variables,
    ...columns.group.columns.filter(
      (code) => !listed.has(code) && code !== 'GEO_ID' && code !== 'NAME' && !annotation(code),
    ),
  ];
}

/**
 * True for the vintages that write an open-ended estimate as its interval in the estimate cell
 * ("1939-", "2005+") in the columns they type `string`, the year columns `B25035`, `B25037`, and
 * `B25039`: acs/acs1 and acs/acs5 2010. The estimate cell names every such interval, while the
 * annotation column leaves 4–7% of them empty, each beside a margin published as a number
 * (api.census.gov: every county and place on acs/acs1, every county and the Massachusetts tracts on
 * acs/acs5). The few the annotation names and the estimate cell does not sit beside `"***"`, which
 * reads as the open-ended sentinel on its own.
 */
function writesIntervalInEstimate(vintage: { dataset: string; year: number }): boolean {
  return (
    vintage.year === 2010 && (vintage.dataset === 'acs/acs1' || vintage.dataset === 'acs/acs5')
  );
}

/**
 * The columns a query reads to tell an open-ended ACS or decennial estimate from an exact one
 * (`QueryColumns.annotationColumns`), in the order `codes` lists them: each qualifying estimate's
 * own annotation column (`annotationColumnsFor`), and for a margin of error listed without its
 * estimate, the column that names the estimate's interval, keyed by the margin. The margin alone
 * does not say: acs/acs5 2009 and acs/acs1 2005–2009 publish an open-ended estimate's margin as
 * `0`, and acs/acs1 and acs/acs5 2010 as a number beside some of the intervals their year columns
 * write in the estimate cell, where later vintages write `-333333333` (the `"***"` 2010 writes
 * beside the rest reads as that sentinel on its own). That column is the estimate's annotation
 * column, or on those 2010 year columns the estimate itself (`writesIntervalInEstimate`), read and
 * never returned. `metadata` must hold such a margin's estimate (`CensusVariable.estimateCode`) for
 * its column to be found; a margin listed beside its estimate adds nothing, since the estimate's
 * own entry decides both.
 */
export function openEndedColumnsFor(
  codes: readonly string[],
  metadata: ReadonlyMap<string, CensusVariable>,
  vintage: { dataset: string; year: number },
): Record<string, string> {
  const listed = new Set(codes);
  const intervalInEstimate = writesIntervalInEstimate(vintage);
  return Object.fromEntries(
    codes.flatMap((code) => {
      const estimate = metadata.get(code)?.estimateCode;
      const source = estimate === undefined || listed.has(estimate) ? code : estimate;
      const column = annotationColumnsFor([source], metadata)[source];
      if (!column) return [];
      const namedInEstimate =
        source !== code && intervalInEstimate && metadata.get(source)?.predicateType === 'string';
      return [[code, namedInEstimate ? source : column]];
    }),
  );
}

/**
 * The dimensions a query breaks down by naming them in `get=`: each predicate set to `*` on the
 * Quarterly Workforce Indicators, which answer the `*` itself with a 400. Listed codes are left out,
 * since the API echoes those, and naming one as well makes it size the response by every category
 * and refuse it.
 */
export function breakdownColumnsFor(
  dataset: string,
  predicates: Readonly<Record<string, string | readonly string[]>> = {},
): string[] {
  if (!isWorkforceDataset(dataset)) return [];
  return Object.keys(predicates).filter((code) => predicates[code] === '*');
}

/**
 * The `get=` list a query sends, in order. `queryData` builds its request from this and
 * `planQueryColumns` counts it, so the count cannot drift from what goes over the wire.
 *
 * Each column appears once. A caller can name a column the server adds anyway — `MONTH_DESC` on
 * `pep/charv`, a flag or label column — and sending it twice would spend a second slot of the
 * 50-column limit on nothing. A requested table goes last as its `group(<ID>)` item, and neither a
 * code it returns (`codesSentFor`) nor an annotation column it returns is named again.
 */
export function getColumnsFor(columns: QueryColumns, includeVtd = false): string[] {
  const returned = new Set(columns.group?.columns);
  const name = columns.dataset ? geographyNameColumn(columns.dataset) : 'NAME';
  const sent = new Set([
    ...(name ? [name] : []),
    ...codesSentFor(columns),
    ...(columns.shareColumns ?? []),
    ...Object.values(columns.defaultLabelColumns ?? {}),
    ...Object.entries(columns.recordColumns ?? {}).flat(),
    ...(columns.breakdownColumns ?? []),
    ...(columns.wildcardColumns ?? []).flatMap((w) => (w.labelColumn ? [w.labelColumn] : [])),
    ...Object.values(columns.flagColumns ?? {}),
    ...Object.values(columns.annotationColumns ?? {}).filter((column) => !returned.has(column)),
  ]);
  // VTD takes only a spare slot after the planned labels and flags. A group costs none.
  if (includeVtd && sent.size < GET_COLUMN_LIMIT && !columns.group?.columns.includes('VTD')) {
    sent.add('VTD');
  }
  if (columns.group) sent.add(groupToken(columns.group));
  return [...sent];
}

/** Outcome of fitting a query's columns under `GET_COLUMN_LIMIT`. */
export type ColumnPlan =
  | {
      status: 'over_limit';
      /** Columns the query would need, counting every one the server adds. */
      columnCount: number;
      /** Most variable codes this query can carry once the added columns are counted. */
      maxVariables: number;
      /**
       * The columns the server adds that count against the limit: NAME, label, and record columns,
       * and a share's columns.
       */
      addedColumns: string[];
      /** A share's columns (`QueryColumns.shareColumns`) among `addedColumns`, when it has any. */
      shareColumns?: string[];
    }
  | {
      status: 'ok';
      /** Wildcard dimensions to send, each with its label column only when it fit. */
      wildcardColumns: WildcardColumn[];
      /** Flag columns that fit. */
      flagColumns: Record<string, string>;
      /** Wildcarded dimensions whose label column did not fit — their rows carry the code alone. */
      unlabelledWildcards: string[];
      /** Measures whose flag column did not fit — a withheld value among them cannot be told apart. */
      uncheckedFlags: string[];
      /**
       * Set where a withheld measure is null rather than `0`, so an unread flag column hides the
       * reason and any distortion, never the withholding.
       */
      withheldAsNull?: true;
      /** Annotation columns that fit or a requested table returns, when any was asked for. */
      annotationColumns?: Record<string, string>;
      /**
       * Codes whose annotation column did not fit, when any — an estimate among them that stands
       * for an open-ended interval reads as an exact figure unless its margin of error says
       * otherwise, and a margin listed without its estimate reads as the figure published there.
       */
      uncheckedAnnotations?: string[];
      /**
       * Columns a call like this one has for codes: the limit less NAME, the label, record, and
       * share columns, and the wildcard label columns, whichever codes it carries. A code takes
       * one, or two with the flag or annotation column it is checked by, so a call checks every
       * code at up to half of it. The notices that name unchecked or unlabelled codes count from it.
       */
      codeRoom: number;
    };

/**
 * Fit a query's columns under the Census API's 50-column `get=` limit.
 *
 * `NAME`, the caller's codes, the default-label and record columns, and a share's columns are sent
 * whatever the dataset, so they decide whether the query can run at all; past the limit, the plan
 * says how many codes it can carry instead. Every optional family is fitted after them: wildcard
 * label columns, then flag columns, then annotation columns take whatever room is left, in that
 * order, each family in the order its map lists codes, and the ones that do not fit are named
 * rather than sent. Adding them never turns a query that fit into one the API rejects. A share's
 * columns count as added ones even where the caller names them, so the maximum holds whichever
 * codes the caller drops to fit.
 *
 * A requested table's `group(<ID>)` item is not counted: the Census API returns every column of
 * the table without charging any of them against the limit, so NAME and 49 codes still fit beside
 * it, and an annotation column the table returns fits whatever room is left.
 */
export function planQueryColumns(columns: QueryColumns): ColumnPlan {
  const { wildcardColumns = [], flagColumns = {}, annotationColumns = {}, ...fixed } = columns;
  const token = fixed.group && groupToken(fixed.group);
  const counted = (list: QueryColumns) => getColumnsFor(list).filter((column) => column !== token);
  const required = counted(fixed);
  const addedColumns = counted({ ...fixed, variables: [] });
  if (required.length > GET_COLUMN_LIMIT) {
    const shareColumns = [...new Set(fixed.shareColumns)];
    return {
      status: 'over_limit',
      columnCount: required.length,
      maxVariables: GET_COLUMN_LIMIT - addedColumns.length,
      addedColumns,
      ...(shareColumns.length > 0 && { shareColumns }),
    };
  }

  let room = GET_COLUMN_LIMIT - required.length;
  // An optional column already on the list — the caller named it — costs nothing more to keep.
  const sent = new Set(required);
  const fits = (column: string) => {
    if (sent.has(column)) return true;
    if (room === 0) return false;
    sent.add(column);
    room--;
    return true;
  };

  const fittedWildcards: WildcardColumn[] = [];
  const unlabelledWildcards: string[] = [];
  for (const wildcard of wildcardColumns) {
    if (!wildcard.labelColumn || fits(wildcard.labelColumn)) {
      fittedWildcards.push(wildcard);
    } else {
      fittedWildcards.push({ code: wildcard.code });
      unlabelledWildcards.push(wildcard.code);
    }
  }

  const fittedFlags: Record<string, string> = {};
  const uncheckedFlags: string[] = [];
  for (const [code, column] of Object.entries(flagColumns)) {
    if (fits(column)) {
      fittedFlags[code] = column;
    } else {
      uncheckedFlags.push(code);
    }
  }

  const returned = new Set(fixed.group?.columns);
  const fittedAnnotations: Record<string, string> = {};
  const uncheckedAnnotations: string[] = [];
  for (const [code, column] of Object.entries(annotationColumns)) {
    if (returned.has(column) || fits(column)) {
      fittedAnnotations[code] = column;
    } else {
      uncheckedAnnotations.push(code);
    }
  }

  const added = new Set(addedColumns);
  const labelColumns = new Set(
    wildcardColumns.flatMap((wildcard) =>
      wildcard.labelColumn && !added.has(wildcard.labelColumn) ? [wildcard.labelColumn] : [],
    ),
  );

  return {
    status: 'ok',
    wildcardColumns: fittedWildcards,
    flagColumns: fittedFlags,
    unlabelledWildcards,
    uncheckedFlags,
    ...(columns.dataset && isWorkforceDataset(columns.dataset) && { withheldAsNull: true }),
    ...(Object.keys(fittedAnnotations).length > 0 && { annotationColumns: fittedAnnotations }),
    ...(uncheckedAnnotations.length > 0 && { uncheckedAnnotations }),
    codeRoom: GET_COLUMN_LIMIT - addedColumns.length - labelColumns.size,
  };
}

/**
 * Word a query that would exceed the column limit, naming the real per-call maximum and why.
 * `requested` counts the codes the request names one by one (`codesSentFor`); beside a table
 * (`group`), the codes it returns are not among them, and the wording says so. A share's columns
 * (`shareColumns`) are not among them either, wherever the caller lists them, and are named apart.
 * A file `dataset` sends the Census API nothing, so there the maximum is this server's own.
 */
export function describeColumnLimit(
  requested: number,
  plan: { maxVariables: number; addedColumns: string[]; shareColumns?: string[] },
  group?: string,
  dataset?: string,
): string {
  const share = plan.shareColumns ?? [];
  if (dataset && isFileDataset(dataset))
    return `${requested} variable codes requested${share.length > 0 ? ` besides the denominator ${share.join(', ')}` : ''}, but one ${dataset} call carries at most ${plan.maxVariables}${share.length > 0 ? ' beside it' : ''}.`;
  const [name, ...rest] = plan.addedColumns;
  const added = rest.filter((column) => !share.includes(column));
  const addedPart =
    added.length > 0
      ? `, plus the ${added.length} label and record column${added.length === 1 ? '' : 's'} added for this dataset (${added.join(', ')})`
      : '';
  const sharePart =
    share.length > 0
      ? `, ${added.length > 0 ? 'and' : 'plus'} the ${share.length} column${share.length === 1 ? '' : 's'} the share reads (${share.join(', ')}): its denominator, and each part's margin of error or flag where the dataset publishes one, counted here whether or not variables names them`
      : '';
  const beside = `${group ? ` beside table ${group}` : ''}${share.length > 0 ? " besides the share's columns" : ''}`;
  const uncounted = group
    ? ' The table itself, and any code listed in variables that it returns, are not counted.'
    : '';
  const limit = `${requested} variable codes requested${beside}, but this query can carry at most ${plan.maxVariables}: the Census API accepts ${GET_COLUMN_LIMIT} columns per request`;
  if (name === 'NAME' || name === 'SD_NAME')
    return `${limit}, and every query also sends ${name}${addedPart}${sharePart}.${uncounted}`;
  // The workforce series has no name column, so a query can add nothing at all.
  const sent = plan.addedColumns.length > 0;
  return `${limit}${sent ? `, and this query also sends ${CONJUNCTION.format(plan.addedColumns)}` : ''}.${uncounted}`;
}

/**
 * Word what the column limit left out of a query that still ran, or `undefined` when nothing was.
 * A missing flag column is the serious one: a value the Census withheld reads as a real `0`, or as
 * an empty cell, without it, so the codes it covers are named. So are the codes whose annotation column did not
 * fit, since an open-ended estimate among them can read as an exact figure. Each names how many
 * codes a call like this one checks or labels (`codeRoom`), so one retry is enough.
 */
export function describeColumnBudget(plan: {
  uncheckedFlags: string[];
  withheldAsNull?: true;
  unlabelledWildcards: string[];
  uncheckedAnnotations?: string[];
  codeRoom: number;
}): string | undefined {
  // A checked code takes two columns, itself and the one it is checked by.
  const recipe = (column: string) =>
    `Query those codes in calls of at most ${Math.floor(plan.codeRoom / 2)} to check them: a call like this one has ${plan.codeRoom} of the ${GET_COLUMN_LIMIT} columns for codes, and each of those codes takes two, itself and ${column}, where any other code takes one.`;
  const parts: string[] = [];
  if (plan.uncheckedFlags.length > 0) {
    const unread = plan.withheldAsNull
      ? 'a null there comes without its reason, and a value the Census distorted is not marked'
      : 'a value the Census withheld there reads as 0 or as an empty cell rather than as withheld';
    parts.push(
      `Flags were not checked for ${plan.uncheckedFlags.join(', ')}: the Census API accepts ${GET_COLUMN_LIMIT} columns per request and this one had no room left for their flag columns, so ${unread}. ${recipe('its flag column')}`,
    );
  }
  const unchecked = plan.uncheckedAnnotations ?? [];
  if (unchecked.length > 0) {
    // Only ACS E/M pairs have margins. Comparison profiles (CP) and decennial lines do not.
    const margin = unchecked.some((code) => pairHalfOf(code) && !code.startsWith('CP'))
      ? ', and its margin of error as a number the Census did not compute'
      : '';
    parts.push(
      `Open-ended intervals were not checked for ${unchecked.join(', ')}: the Census API accepts ${GET_COLUMN_LIMIT} columns per request and this one had no room left for the columns that name their intervals, so where an estimate stands for an open-ended interval such as "250,000+" it can read as an exact figure${margin}. ${recipe('the column that names its interval')}`,
    );
  }
  if (plan.unlabelledWildcards.length > 0) {
    parts.push(
      `No room was left under the ${GET_COLUMN_LIMIT}-column limit for the label column of ${plan.unlabelledWildcards.join(', ')}, so each row's record carries that category's code as its label. Query at most ${plan.codeRoom} variables to get the labels.`,
    );
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/**
 * The distinct values each record column took across a response, keyed by column code. A column
 * that took one value did not split anything; one that took several is why a geography came back
 * on several rows, and its codes are what a caller pins the record with.
 */
export function observeRecordValues(
  rows: CensusDataRow[],
): Record<string, Array<{ code: string; label: string }>> {
  const observed = new Map<string, Map<string, string>>();
  for (const row of rows) {
    for (const [column, value] of Object.entries(row.record ?? {})) {
      const values = observed.get(column) ?? new Map<string, string>();
      values.set(value.code, value.label);
      observed.set(column, values);
    }
  }
  return Object.fromEntries(
    [...observed].map(([column, values]) => [
      column,
      [...values]
        .map(([code, label]) => ({ code, label }))
        .sort((a, b) => a.code.localeCompare(b.code)),
    ]),
  );
}

/**
 * A cell naming the open-ended interval its estimate stands for: digits, with any thousands
 * commas and decimal point, then `+` for the top interval or `-` for the bottom one —
 * "2,000,000+", "2000000+" (the comparison profiles), "50.0+", "10.0-", "1939-". Written in an
 * estimate's annotation column, and by acs/acs1 and acs/acs5 2010 in the estimate cell itself. The
 * other annotations ("-", "***", "(X)") mark a value not computed or not applicable, and an empty
 * cell marks nothing. Anchored, with no nested quantifier, so a cell of any length is read in
 * linear time.
 */
const OPEN_INTERVAL = /^\d[\d,]*(?:\.\d+)?[+-]$/;

/** Which half of an ACS estimate/margin pair a column is. */
type PairHalf = 'estimate' | 'margin';

/**
 * Which half of an ACS estimate/margin pair a code names, by its last letter: `E` (`PE` on a
 * profile's percent) or `M` (`PM`). An annotation column ends in `A`, and a code that ends in
 * neither letter is neither half.
 */
function pairHalfOf(code: string): PairHalf | undefined {
  if (code.endsWith('E')) return 'estimate';
  return code.endsWith('M') ? 'margin' : undefined;
}

/**
 * The number a cell stands for, or null for an empty one. With `symbols` — an ACS estimate or
 * margin cell — an annotation symbol written in place of a sentinel is that sentinel
 * (`ACS_SYMBOL_SENTINELS`, matched on the whole trimmed cell). Any other text is `NaN`.
 */
function cellNumber(rawValue: string | null | undefined, symbols: boolean): number | null {
  const text = rawValue?.trim() ?? '';
  if (text === '') return null;
  const number = Number(text);
  return symbols && Number.isNaN(number) ? (ACS_SYMBOL_SENTINELS.get(text) ?? number) : number;
}

/**
 * Read one cell of a Census response into a value entry.
 *
 * Not every cell a caller can request is a number. `GEO_ID` carries `"0500000US53033"` on every
 * dataset and `pep/charv` `UNIVERSE` carries `"R"`; coercing those with `Number` produces `NaN`,
 * which serializes to the same `null` the response uses for a geography that has no value — so
 * the text is lost and what is left cannot be told apart from missing data. Text is kept under
 * `value` instead, leaving `estimate` null and `suppressed` false: `value` present means the cell
 * is text, `suppressed` means the Census withheld the number, and a bare null means the cell was
 * empty.
 *
 * A code column (`isCodeColumn`, passed as `code`) is text in every cell: `Number` would read
 * `pep/charv` `AGE` "0100" as 100 and `STATE` "01" as 1, and the stripped code matches nothing as
 * a predicate or a join key. Every other column is read per cell rather than per variable, for two
 * reasons. The dataset's own declared type does not survive contact with the data:
 * `variables.json` declares the ACS median-year-built codes (`B25035_001E` and the
 * `B25037`/`B25039` families) `predicateType: "string"`, and they serve ordinary years like
 * `"1983"` that callers rank and average. And what a cell holds is not always a property of the
 * whole column — acs/acs1 and acs/acs5 2010 write those same year columns' sentinels as symbols
 * (`"**"`, `"***"`, `"-"`) and an open-ended estimate as its interval (`"1939-"`), and the
 * 2008–2009 profiles write "not applicable" as `"(X)"`, in columns that hold numbers in every
 * other cell. On an ACS estimate or margin (`half`), such a symbol reads as the sentinel it stands
 * for, and an estimate's interval as the number it names, flagged open-ended — the figure the 2011
 * vintage publishes for the same cell (1939 for "1939-"). Any other text stays text.
 *
 * A number below −100,000,000 is a Census sentinel, never a measurement. On ACS it resolves by
 * numeric value against the Census table, so the float form the subject and profile percent
 * columns use (`-666666666.0`) reads like the integer one, and the controlled-estimate MOE
 * (`-555555555`) is the number zero the Census says to treat it as. Island Areas tables have a
 * separate symbol key, including on their text-valued median years.
 */
function readValue(
  rawValue: string | null,
  column: {
    acs: boolean;
    code: boolean;
    half?: PairHalf | undefined;
    decennialSentinels?: boolean;
  },
): CensusVariableValue {
  const text = rawValue?.trim() ?? '';
  if (column.decennialSentinels && text.startsWith('-')) {
    const suppressionReason = DECENNIAL_SENTINEL_REASONS.get(Number(text));
    if (suppressionReason) return { estimate: null, suppressed: true, suppressionReason };
  }
  if (column.code) {
    return { estimate: null, suppressed: false, ...(text !== '' && { value: text }) };
  }
  const { acs } = column;
  const half = acs ? column.half : undefined;
  const numValue = cellNumber(text, half !== undefined);
  if (half === 'estimate' && Number.isNaN(numValue) && OPEN_INTERVAL.test(text)) {
    return {
      estimate: Number(text.slice(0, -1).replaceAll(',', '')),
      suppressed: false,
      openEnded: true,
    };
  }
  const isNumber = numValue !== null && !Number.isNaN(numValue);

  if (acs && numValue === ACS_CONTROLLED_MOE) {
    return { estimate: 0, suppressed: false };
  }

  const suppressed = isNumber && numValue < -100_000_000;
  const suppressionReason = acs && isNumber ? ACS_SENTINEL_REASONS.get(numValue) : undefined;

  return {
    estimate: suppressed || !isNumber ? null : numValue,
    suppressed,
    ...(suppressionReason && { suppressionReason }),
    ...(!isNumber && text !== '' && { value: text }),
  };
}

/**
 * Apply the business-dataset flag published beside a measure. A withheld cell holds `0` in the
 * measure, or null on some vintages (`CENSUS_FLAGS`), so the flag is the only thing that separates
 * it from a real zero or an empty cell: a withholding symbol replaces the number with a suppression,
 * and an annotating one (revised, a high relative standard error) keeps the figure and rides along
 * with it. A range symbol (a noise or data-quality band) beside a `0` or a null is the value a range
 * column publishes, so that cell is a placeholder and the band is reported in its place; beside a
 * nonzero figure it annotates. A symbol with no published meaning is treated as withholding —
 * reading its zero as a measurement is the failure this exists to stop.
 */
function applyFlag(
  value: CensusVariableValue,
  rawFlag: string | null | undefined,
): CensusVariableValue {
  const code = rawFlag?.trim();
  if (!code) return value;

  const known = CENSUS_FLAGS.get(code);
  const flag = {
    code,
    meaning:
      known?.meaning ??
      `Flagged "${code}", a symbol the Census documentation for this dataset does not define, so the value beside it is not read as a number`,
  };
  const placeholder = value.estimate === 0 || value.estimate === null;
  if (known?.effect === 'annotates' || (known?.effect === 'ranges' && !placeholder)) {
    return { ...value, flag };
  }
  return {
    estimate: null,
    suppressed: true,
    suppressionReason:
      known?.effect === 'ranges'
        ? `Published as a range rather than a number: ${flag.meaning}`
        : flag.meaning,
    flag,
  };
}

/**
 * Read a data-endpoint body into rows. Both keyed requests answer the same way, so both read it
 * here, inside their retry loops.
 *
 * An HTML page in place of JSON is one of two things. api.census.gov redirects a request whose key
 * it refuses to a page naming the key signup form, which no retry changes, so that page is
 * `missing_api_key` and ends the loop on its first answer. Any other page is an outage page, worth
 * retrying as `upstream_error`.
 */
function parseDataBody(status: number, text: string): CensusRawResponse {
  // A well-formed query that matches nothing answers 204 with an empty body — the caller's
  // problem is no data, not an unparseable upstream response worth retrying.
  if (status === 204 || text.trim() === '') return [];

  if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
    if (text.includes('Invalid Key') || text.includes('key_signup')) {
      throw unauthorized('The Census API rejected CENSUS_API_KEY as invalid.', {
        reason: 'missing_api_key',
      });
    }
    throw serviceUnavailable('Census API returned HTML instead of JSON.', {
      reason: 'upstream_error',
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw serviceUnavailable('Census API returned unparseable response.', {
      reason: 'upstream_error',
    });
  }

  if (!Array.isArray(parsed)) {
    throw serviceUnavailable('Census API response was not an array.', {
      reason: 'upstream_error',
    });
  }

  return parsed as CensusRawResponse;
}

/** What one geography.json entry makes of a call, and the changes that would satisfy it. */
interface EntryVerdict {
  check: Exclude<GeographyCheck, { status: 'level_not_supported' }>;
  /** Parents the call would have to add, as it stands. */
  missing: string[];
  /** Parents it would have to add with a `*` target. */
  missingUnderWildcard: string[];
  /** Supplied parents it would have to drop. */
  unaccepted: SuppliedParent[];
}

/** Judge a call against one entry for its level, by the entry's own `requires` list. */
function judgeEntry(
  level: CensusGeographyLevel,
  call: {
    geographyFips: string;
    supplied: SuppliedParent[];
    parentFips?: string;
    countyFips?: string;
    tractFips?: string;
  },
): EntryVerdict {
  const required = level.requires ?? [];
  // A `*` target lets the Census API infer the innermost optional parent and everything
  // below it — `optionalWithWCFor` names where that cutoff starts. Without it, or with a
  // concrete FIPS target, every required parent must be supplied.
  const cutoff = level.optionalWithWCFor ? required.indexOf(level.optionalWithWCFor) : -1;
  const underWildcard = cutoff >= 0 ? required.slice(0, cutoff) : required;
  const wildcardTarget = call.geographyFips === '*';
  const effective = wildcardTarget ? underWildcard : required;

  // A concrete target needs concrete parents, even where the hierarchy permits wildcard listings.
  // A concrete tract scope also needs a concrete county when the target itself is a wildcard.
  const wildcards = level.wildcard ?? [];
  const starRefused = (name: string, mandatory: string[], wildcard: boolean) =>
    (name === 'state' && call.parentFips === '*' && (!wildcard || !wildcards.includes('state'))) ||
    (name === 'county' &&
      call.countyFips === '*' &&
      (!wildcard ||
        !wildcards.includes('county') ||
        (required.includes('tract') &&
          (call.tractFips !== undefined || mandatory.includes('tract')))));
  const lacking = (mandatory: string[], wildcard: boolean) => (name: string) =>
    starRefused(name, mandatory, wildcard) ||
    (mandatory.includes(name) && !call.supplied.some((parent) => parent === name));

  const missing = required.filter(lacking(effective, wildcardTarget));
  const missingUnderWildcard = required.filter(lacking(underWildcard, true));
  // The mirror of the missing-parent case: a parent the level never names produces an
  // `in=` clause the Census API answers with an opaque 400. Acceptance is a property of
  // the level, so it is checked against the full `requires` list rather than `effective` —
  // the `*` wildcard relaxes which parents are mandatory, never which ones are allowed.
  const unaccepted = call.supplied.filter((name) => !required.includes(name));
  const changes = { missing, missingUnderWildcard, unaccepted };

  if (missing.length > 0) {
    // A concrete target can demand parents (e.g. block group needs its tract) that a `*`
    // target would not — worth telling the caller, since `*` is an input they control.
    const wildcardRelaxes = !wildcardTarget && missingUnderWildcard.length < missing.length;
    // A parent to drop rides along, so one retry satisfies the entry rather than meeting
    // `parent_not_accepted` once the additions are in.
    return {
      ...changes,
      check: {
        status: 'parent_required',
        missingParents: missing,
        wildcardRelaxes,
        ...(unaccepted.length > 0 && { unacceptedParents: unaccepted }),
      },
    };
  }

  if (unaccepted.length > 0) {
    return {
      ...changes,
      check: {
        status: 'parent_not_accepted',
        unacceptedParents: unaccepted,
        acceptedParents: required,
      },
    };
  }

  return { ...changes, check: { status: 'ok', acceptedParents: required } };
}

/**
 * Route keyless downloads before the API key check, retaining provenance independently of rows, and
 * the workforce series through the names and labels its endpoint leaves out.
 */
export async function queryDataWithSources(
  service: CensusApiService,
  params: Parameters<CensusApiService['queryData']>[0],
  ctx: Context,
): Promise<
  { sources?: FileSource[]; stateHasRows?: boolean; indicators?: IndicatorFile } & Pick<
    WorkforceResult,
    'rows'
  > &
    Partial<WorkforceResult>
> {
  if (isFileDataset(params.dataset)) return service.files.query(params.dataset, params, ctx);
  if (isWorkforceDataset(params.dataset)) return service.workforce.query(params, ctx);
  return { rows: await service.queryData(params, ctx) };
}

/**
 * A response with each distinct row once. A workforce breakdown repeats its total row, every column
 * alike, and each row carries its geography, quarter and categories, so equal rows are one record.
 */
function distinctRows(raw: CensusRawResponse): CensusRawResponse {
  return [...new Map(raw.map((row) => [JSON.stringify(row), row])).values()];
}

export class CensusApiService {
  readonly files = new CensusFiles();
  readonly workforce = new WorkforceQueries(this);

  /** geography.json per dataset+year — bounded by entry count, estimated bytes, and discovery TTL. */
  private readonly geographyLevelsCache = new BoundedCache<CensusGeographyLevel[]>({
    name: 'census-geography-levels',
    maxEntries: 512,
    maxBytes: 16 * 1024 * 1024,
    ttlMs: () => Math.max(0, getDiscoveryConfig().variableCacheTtlHours * 3_600_000),
  });

  /** Wildcard group-by enumerations per dataset+year+dimension+scope — bounded by entry count, estimated bytes, and discovery TTL. */
  private readonly predicateValuesCache = new BoundedCache<CensusPredicateValue[]>({
    name: 'census-predicate-values',
    maxEntries: 512,
    maxBytes: 16 * 1024 * 1024,
    ttlMs: () => Math.max(0, getDiscoveryConfig().variableCacheTtlHours * 3_600_000),
  });

  /**
   * The configured Census API key, read by each method that sends one before it builds a request.
   * The config parse leaves an unset, blank, or unsubstituted key undefined, so the keyless tools
   * keep working; here it becomes the `missing_api_key` the keyed tools declare.
   */
  private requireApiKey(): string {
    const { censusApiKey } = getServerConfig();
    if (!censusApiKey) {
      throw unauthorized(
        'CENSUS_API_KEY is not set, so this call cannot reach the Census data API.',
        {
          reason: 'missing_api_key',
        },
      );
    }
    return censusApiKey;
  }

  /**
   * Query a Census dataset for variables at a specific geography.
   * Returns parsed rows with sentinels and flags resolved.
   *
   * The caller is responsible for fitting the columns under `GET_COLUMN_LIMIT` first —
   * `planQueryColumns` says which optional columns fit.
   */
  async queryData(
    params: QueryColumns & {
      geographyLevel: string;
      geographyFips: string;
      /** An alternate collection scope that replaces the ordinary for/in clauses. */
      ucgid?: string;
      /** False when this vintage's variable dictionary lacks the optional VTD column. */
      vtdPublished?: boolean;
      /** State FIPS code — required for sub-state geography levels. */
      parentFips?: string;
      /** County FIPS code — required when querying tracts or block groups within a specific county. */
      countyFips?: string;
      /**
       * Tract code in the form the vintage lists it — 6 digits, or on 2000 Census files the first 4 of a
       * whole-number tract — scoping a block-group or block query to one tract of the county.
       */
      tractFips?: string;
      /**
       * Dataset-specific filter values sent as extra query parameters, keyed by variable code
       * (e.g. `{ NAICS2017: '5112' }`). Repeated values become separate parameters. An omitted
       * dimension can apply an upstream default, which varies by dataset and vintage.
       */
      predicates?: Readonly<Record<string, string | readonly string[]>>;
      /**
       * The requested columns that hold codes (`codeColumnsFor`), read as the text the dataset
       * writes rather than as numbers. They change nothing in the request.
       */
      codeColumns?: readonly string[];
      /**
       * False leaves the sibling-dataset lookup off an unknown-code rejection, for a caller that
       * asks again without the code and so shows no recovery for it.
       */
      siblingLookup?: boolean;
      dataset: string;
      year: number;
      /** The `time` a workforce request sends, when it is more than the four quarters of `year`. */
      time?: string;
      /** Time every attempt gets together, for a query the caller can answer without. */
      deadlineMs?: number;
    },
    ctx: Context,
  ): Promise<CensusDataRow[]> {
    const censusApiKey = this.requireApiKey();
    const workforce = isWorkforceDataset(params.dataset);

    /**
     * Beyond the caller's codes, `get=` carries: the label attribute of each filter dimension the
     * query left unset (`POPGROUP_LABEL` — requesting the bare code instead would flip the API
     * from applying one default to enumerating every category); both columns of each record
     * dimension (`MONTH`, `MONTH_DESC`), which name the record a row is without changing which
     * rows come back; the label column of each wildcarded dimension, whose code the API already
     * echoes; each measure's flag column; each ACS or decennial interval statistic's
     * annotation column a requested table does not already return; and `group(<ID>)` for a table
     * requested whole. On the workforce series it also names each dimension set to `*`.
     */
    const directVtd = needsDirectVtd(params.dataset, params.year, params.ucgid);
    const predicates = params.predicates ?? {};
    const breakdownColumns = breakdownColumnsFor(params.dataset, predicates);
    const listed = getColumnsFor(
      { ...params, breakdownColumns },
      directVtd && params.vtdPublished !== false,
    );
    // A workforce dimension that a predicate pins is echoed on every row, so naming it as well only
    // enlarges the response the API sizes against its cell limit.
    const unpinned = workforce
      ? listed.filter((code) => !Object.hasOwn(predicates, code) || breakdownColumns.includes(code))
      : listed;
    const columns = unpinned.length > 0 ? unpinned : listed;
    const varList = columns.join(',');

    // Build compound in= clause, outermost scope first: state, then county, then tract.
    // checkGeography has already refused a tract without a concrete county.
    let inClause = '';
    if (params.parentFips) {
      inClause = `&in=state:${params.parentFips}`;
      if (params.countyFips) inClause += `%20county:${params.countyFips}`;
      if (params.tractFips) inClause += `%20tract:${params.tractFips}`;
    }

    const predicateKeys = Object.keys(predicates);
    const time = workforce ? `&time=${encodeURIComponent(params.time ?? params.year)}` : '';
    const predicateClause = Object.entries(predicates)
      .filter(([key]) => !breakdownColumns.includes(key))
      .flatMap(([key, value]) =>
        (typeof value === 'string' ? [value] : value).map(
          (code) => `&${encodeURIComponent(key)}=${encodeURIComponent(code)}`,
        ),
      )
      .join('');
    const ownerTotals = slowOwnerFilters(params, predicates);
    const ownerClause = ownerTotals.map(([code, total]) => `&${code}=${total}`).join('');

    const base = `${censusDatasetUrl(params.dataset, params.year)}?get=${encodeURIComponent(varList)}`;
    const suffix = `${time}${predicateClause}${ownerClause}&key=${censusApiKey}`;
    const urls = params.ucgid
      ? dataUrls(`${base}&ucgid=`, params.ucgid, ',', suffix)
      : forUrls(params, params.geographyFips, base, `${inClause}${suffix}`);

    ctx.log.debug('Census API query', {
      dataset: params.dataset,
      year: params.year,
      variables: params.variables,
      ...(params.group && { group: params.group.id }),
      geographyLevel: params.geographyLevel,
      geographyFips: params.geographyFips,
      predicates: predicateKeys,
    });

    const rows: CensusDataRow[] = [];
    const widened =
      params.dataset.startsWith('dec/') &&
      Object.values(params.annotationColumns ?? {}).some(
        (column) => !params.variables.includes(column) && !params.group?.columns.includes(column),
      );
    const deadline = Date.now() + (params.deadlineMs ?? DATA_REQUEST_DEADLINE_MS);
    for (const url of urls) {
      const raw = await this.requestData(
        url,
        params,
        {
          operation: 'CensusApiService.queryData',
          deadline,
          signal: ctx.signal,
          ...(widened && { attemptTimeoutMs: DECENNIAL_INTERVAL_ATTEMPT_MS }),
        },
        ctx,
      ).catch(async (error: unknown) => {
        throw params.siblingLookup === false
          ? error
          : await this.pointAtSibling(error, params, ctx);
      });
      const distinct = workforce ? distinctRows(raw) : withoutTotals(raw, ownerTotals);
      const batch = this.parseResponse(distinct, params, columns, directVtd, ctx);
      if (urls.length === 1) return batch;
      for (const row of batch) rows.push(row);
    }
    return rows;
  }

  /**
   * One data-endpoint exchange, retried until `deadline`, which the requests of one call share. A
   * request that matched nothing is an empty array (`parseDataBody`).
   */
  private requestData(
    url: string,
    scope: { dataset: string; year: number; variables?: string[]; group?: { readonly id: string } },
    {
      operation,
      deadline,
      signal: callerSignal,
      attemptTimeoutMs = DATA_ATTEMPT_TIMEOUT_MS,
    }: { operation: string; deadline: number; signal: AbortSignal; attemptTimeoutMs?: number },
    ctx: Context,
  ): Promise<CensusRawResponse> {
    return withCensusRetry(
      async ({ signal, remainingMs }) => {
        const totalTimeoutMs = Math.min(attemptTimeoutMs, remainingMs);
        let status: number;
        let text: string;
        try {
          if (totalTimeoutMs > DATA_ATTEMPT_TIMEOUT_MS) {
            ({ status, text } = await fetchTextWithHeaderTimeout(
              url,
              DATA_ATTEMPT_TIMEOUT_MS,
              totalTimeoutMs,
              signal,
              ctx,
            ));
          } else {
            const response = await fetchWithTimeout(
              url,
              totalTimeoutMs,
              ctx as unknown as RequestContext,
              { signal },
            );
            status = response.status;
            text = await readCensusText(response, ctx);
          }
        } catch (error) {
          throw censusHttpError(error, {
            dataset: scope.dataset,
            year: scope.year,
            availableYears: DATASET_AVAILABLE_YEARS[scope.dataset],
            ...(scope.variables && { requestedCodes: scope.variables }),
          });
        }
        return parseDataBody(status, text);
      },
      {
        operation,
        context: ctx as unknown as RequestContext,
        baseDelayMs: 1000,
        signal: callerSignal,
        deadlineMs: Math.max(1, deadline - Date.now()),
      },
      ctx,
      scope,
    );
  }

  /**
   * A `variable_not_found` whose code a sibling dataset publishes, with a recovery naming that
   * dataset; any other error unchanged. Runs once, after the retry loop has given up, so the
   * sibling probes spend none of its budget.
   */
  private async pointAtSibling(
    error: unknown,
    scope: { dataset: string; year: number },
    ctx: Context,
  ): Promise<unknown> {
    if (!(error instanceof McpError) || error.data?.reason !== 'variable_not_found') return error;
    let holders: Map<string, string>;
    try {
      holders = await getVariableCacheService().findSiblingDatasets(
        error.data.missingCodes as string[],
        scope.dataset,
        scope.year,
        ctx,
      );
    } catch (probeError) {
      // Enrichment cannot replace the upstream's deterministic rejection with a timeout.
      if (isCensusCallDeadline(probeError) && !ctx.signal.aborted) return error;
      throw probeError;
    }
    if (holders.size === 0) return error;
    return new McpError(error.code, error.message, {
      ...error.data,
      recovery: { hint: `${describeSiblingHolders(holders)} ${FIRST_UNKNOWN_ONLY}` },
    });
  }

  /**
   * Check a geography level and its supplied parents against the dataset's own
   * geography.json before spending a data query on a request the Census API will reject.
   *
   * geography.json can list one level name under several hierarchies — `new england city and
   * town area` sits both under a combined NECTA and on its own, and `state (or part)` ten ways on
   * acs/acs5 2020 — each entry a hierarchy the level can be queried in. Every entry
   * with the name is judged, and the call runs when any one accepts it, with that entry's parents
   * as the scopes left to narrow by. No served dataset-year has two entries accepting one call.
   *
   * When none accepts, the outcome reported is that of the entry the caller can satisfy with the
   * fewest changes to `scopeParents` — adding a parent ahead of dropping one, since a supplied
   * parent is the caller's intent. Failing that, an entry a `*` target would put within reach, since
   * `*` is also an input the caller has; only when neither exists is a parent out of reach named.
   * A level listed once has one entry to report, whatever it says. A `parent_required` outcome
   * also names the supplied parents that entry does not take, so one retry can satisfy it.
   *
   * Returns `ok` when the dataset has no metadata for the year — the data call then
   * reports the real problem rather than this check guessing at one.
   */
  async checkGeography(
    params: {
      dataset: string;
      year: number;
      geographyLevel: string;
      /** The `for=` value — `*` relaxes the innermost required parent. */
      geographyFips: string;
      /** The parents the calling tool has a scope input for. */
      scopeParents: readonly SuppliedParent[];
      /** State FIPS, when supplied by the caller. */
      parentFips?: string;
      /** County FIPS, when supplied by the caller. */
      countyFips?: string;
      /** Tract code, when supplied by the caller. */
      tractFips?: string;
    },
    ctx: Context,
  ): Promise<GeographyCheck> {
    const levels = await this.fetchGeographyLevels(params.dataset, params.year, ctx);
    if (levels.length === 0) return { status: 'ok' };

    const target = params.geographyLevel.trim().toLowerCase();
    const entries = levels.filter((l) => l.name.toLowerCase() === target);
    if (entries.length === 0) {
      return {
        status: 'level_not_supported',
        availableLevels: [...new Set(levels.map((l) => l.name))],
      };
    }

    // state, county, and tract are the only parents the `in=` clause can express.
    const office = params.dataset === 'bps' && target === 'place';
    const scoped = params.parentFips && params.parentFips !== '*';
    const supplied: SuppliedParent[] = [];
    if (params.parentFips) supplied.push('state');
    if (params.countyFips && !office) supplied.push('county');
    if (params.tractFips) supplied.push('tract');

    const geographyFips = params.geographyFips.trim();
    // A list of complete file GEOIDs already scopes every row, even across state boundaries.
    const fullFileIds =
      isFileDataset(params.dataset) &&
      geographyFips.split(',').every((id) => splitGeoid(target, id.trim(), params) !== undefined);
    // A permit office has a county assignment, but its GEOID contains only the state and survey ID.
    if (office && params.countyFips && params.countyFips !== '*' && !scoped)
      return {
        status: 'parent_required',
        missingParents: ['state'],
        wildcardRelaxes: false,
        ...(params.tractFips && { unacceptedParents: ['tract'] }),
      };
    const verdicts = entries.map((entry) =>
      judgeEntry(entry, { ...params, geographyFips: fullFileIds ? '*' : geographyFips, supplied }),
    );
    const accepting = verdicts.find((verdict) => verdict.check.status === 'ok');
    if (accepting)
      return office && scoped
        ? { status: 'ok', acceptedParents: ['state', 'county'] }
        : accepting.check;

    const reachable = (parents: string[]) =>
      parents.every((parent) => params.scopeParents.some((scope) => scope === parent));
    const rank = (verdict: EntryVerdict) => [
      reachable(verdict.missing)
        ? 0
        : geographyFips !== '*' && reachable(verdict.missingUnderWildcard)
          ? 1
          : 2,
      verdict.missing.length + verdict.unaccepted.length,
      verdict.unaccepted.length,
    ];
    const closer = (a: number[], b: number[]) => {
      const at = a.findIndex((value, i) => value !== b[i]);
      return at >= 0 && (a[at] as number) < (b[at] as number);
    };
    // Entry order breaks a tie, so a level listed once reports its only entry.
    return verdicts.reduce((best, verdict) => (closer(rank(verdict), rank(best)) ? verdict : best))
      .check;
  }

  /**
   * Fetch the list of geography levels supported by a dataset+year from the Census API.
   * Cached in-memory per dataset+year with the discovery TTL.
   */
  async fetchGeographyLevels(
    dataset: string,
    year: number,
    ctx: Context,
  ): Promise<CensusGeographyLevel[]> {
    if (isFileDataset(dataset)) return fileLevels(dataset, year);
    // A workforce call loads each of its years apart, and one document describes them all.
    const cacheKey = isWorkforceDataset(dataset) ? dataset : `${dataset}|${year}`;
    const cached = this.geographyLevelsCache.get(cacheKey);
    if (cached !== undefined) {
      ctx.log.debug('Geography levels cache hit', { dataset, year });
      return cached;
    }

    const url = `${censusDatasetUrl(dataset, year)}/geography.json`;

    ctx.log.debug('Fetching geography levels', { dataset, year });

    const levels = await withCensusRetry(
      async ({ signal, remainingMs }) => {
        let response: Response;
        try {
          response = await fetchWithTimeout(
            url,
            Math.min(10_000, remainingMs),
            ctx as unknown as RequestContext,
            {
              signal,
              // A 404 here is an expected outcome, not a fault — log it at debug.
              expectedStatuses: [404],
            },
          );
        } catch (err) {
          // 404 means the year has no data for this dataset — return empty so the handler
          // can throw year_not_available instead of a generic upstream error.
          if (err instanceof McpError && (err.data as { status?: number })?.status === 404) {
            return [];
          }
          throw censusHttpError(err, {
            dataset,
            year,
            availableYears: DATASET_AVAILABLE_YEARS[dataset],
          });
        }

        const text = await readCensusText(response, ctx);

        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable('Census API geography endpoint returned HTML.', {
            reason: 'upstream_error',
          });
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw serviceUnavailable('Census API geography response unparseable.', {
            reason: 'upstream_error',
          });
        }

        const obj = parsed as {
          fips?: Array<Omit<CensusGeographyLevel, 'wildcard'> & { wildcard?: string[] | false }>;
        };
        // The workforce series writes "no parent takes a wildcard" as false.
        const published = (obj.fips ?? []).map(({ wildcard, ...level }) => ({
          ...level,
          ...(wildcard && { wildcard }),
        }));
        // District geography.json spans every year. Administrative areas begin in 2021.
        if (dataset === 'timeseries/poverty/saipe/schdist' && year < 2021) {
          return published.filter((level) => level.name !== 'school district administrative area');
        }
        return published;
      },
      {
        operation: 'CensusApiService.fetchGeographyLevels',
        context: ctx as unknown as RequestContext,
        baseDelayMs: 1000,
        signal: ctx.signal,
      },
      ctx,
      { dataset, year },
    );

    this.geographyLevelsCache.set(cacheKey, levels);
    return levels;
  }

  /**
   * Enumerate the codes a filter dimension accepts, by wildcarding it on the data endpoint.
   *
   * Setting `<CODE>=*` turns the predicate into a group-by, so the response carries one row
   * per code the dimension takes for the scope queried. `variables.json` publishes a
   * `values.item` map for only two dimensions across the whole catalog, so this is the only
   * route to the rest. Cached per dataset+year+dimension+scope with the discovery TTL.
   *
   * The scope matters: on `ecnbasic` the codes `TAXSTAT` and `TYPOP` take are published per
   * industry, so an unscoped call returns only the all-establishments row and a `naicsScope`
   * is what makes the enumeration useful — and complete only for that industry.
   *
   * What lands in `get=` decides what the wildcard answers from. A dimension's own label column
   * can be served from the dataset's published value map, so on `dec/ddhca` a label-only request
   * hands back all 5,543 declared `POPGROUP` codes; naming a `measure` instead forces the read
   * against the data file, which answers with the 2,996 the dataset publishes rows for.
   */
  async fetchPredicateValues(
    params: {
      dataset: string;
      year: number;
      /** The filter dimension to enumerate (e.g. "EMPSZES"). */
      code: string;
      /** Attribute column carrying each code's label (e.g. "EMPSZES_LABEL"), when published. */
      labelAttribute?: string;
      /** Validated live enumeration level; dictionary publication checks retain the national scope. */
      geographyLevel?: string;
      /**
       * Measure variable to request instead of the label column, forcing the enumeration to
       * read the data file. Codes come back unlabelled, so this is for checking which codes the
       * dataset publishes rather than for building a list to show.
       */
      measure?: string;
      /** NAICS dimension code and industry value to scope the enumeration by. */
      naicsScope?: { code: string; value: string };
      /**
       * Time every attempt and backoff get together — the data-request deadline unless a caller
       * that can answer without this sets a shorter one.
       */
      deadlineMs?: number;
      /** Ends the request early alongside the caller's own signal — a sibling request failing. */
      signal?: AbortSignal;
    },
    ctx: Context,
  ): Promise<CensusPredicateValue[]> {
    const censusApiKey = this.requireApiKey();
    const scopeKey = params.naicsScope
      ? `${params.naicsScope.code}=${params.naicsScope.value}`
      : '';
    const geographyLevel = params.geographyLevel ?? 'us';
    const cacheKey = `${params.dataset}|${params.year}|${params.code}|${scopeKey}|${params.measure ?? ''}|${geographyLevel}`;
    const cached = this.predicateValuesCache.get(cacheKey);
    if (cached !== undefined) {
      ctx.log.debug('Predicate values cache hit', { dataset: params.dataset, code: params.code });
      return cached;
    }

    const scopeClause = params.naicsScope
      ? `&${encodeURIComponent(params.naicsScope.code)}=${encodeURIComponent(params.naicsScope.value)}`
      : '';
    const series = isEstimateSeries(params.dataset);
    // Selecting YEAR alone enumerates the series. YEAR=* is rejected by the API.
    const enumerateYears = series && params.code === 'YEAR';
    const getColumn = enumerateYears
      ? 'YEAR'
      : (params.measure ?? params.labelAttribute ?? params.code);
    const filter = enumerateYears
      ? ''
      : `&${encodeURIComponent(params.code)}=*${series ? `&YEAR=${params.year}` : ''}`;
    const urls = forUrls(
      { dataset: params.dataset, geographyLevel },
      geographyLevel === 'us' ? '1' : '*',
      `${censusDatasetUrl(params.dataset, params.year)}?get=${encodeURIComponent(getColumn)}${filter}${scopeClause}`,
      `&key=${censusApiKey}`,
    );

    ctx.log.debug('Enumerating predicate values', {
      dataset: params.dataset,
      year: params.year,
      code: params.code,
    });

    const values: CensusPredicateValue[] = [];
    const seen = new Set<string>();
    const deadline = Date.now() + (params.deadlineMs ?? DATA_REQUEST_DEADLINE_MS);
    for (const url of urls) {
      // A dimension with nothing to enumerate under this scope answers 204 with no body.
      const [headers = [], ...rows] = await this.requestData(
        url,
        params,
        {
          operation: 'CensusApiService.fetchPredicateValues',
          deadline,
          signal: params.signal ? AbortSignal.any([ctx.signal, params.signal]) : ctx.signal,
        },
        ctx,
      );
      const codeIdx = headers.indexOf(params.code);
      const labelIdx = params.labelAttribute ? headers.indexOf(params.labelAttribute) : -1;

      for (const row of rows) {
        const code = codeIdx >= 0 ? (row[codeIdx] ?? '') : '';
        // A wildcarded dimension repeats codes across the other dimensions' rows.
        if (!code || seen.has(code)) continue;
        seen.add(code);
        values.push({ code, label: (labelIdx >= 0 ? row[labelIdx] : undefined) || code });
      }
    }
    values.sort((a, b) => a.code.localeCompare(b.code));

    this.predicateValuesCache.set(cacheKey, values);
    ctx.log.info('Predicate values enumerated', { code: params.code, valueCount: values.length });
    return values;
  }

  private parseResponse(
    raw: CensusRawResponse,
    params: Parameters<CensusApiService['queryData']>[0],
    columns: string[],
    directVtd: boolean,
    ctx: Context,
  ): CensusDataRow[] {
    if (raw.length < 1) return [];

    const headers = raw[0] as string[];
    const acs = isAcsDataset(params.dataset);
    const decennial = params.dataset.startsWith('dec/');
    const decennialSentinels = usesDecennialSentinels(params.dataset);
    const defaultLabelColumns = params.defaultLabelColumns ?? {};
    const recordColumns = params.recordColumns ?? {};
    const flagColumns = params.flagColumns ?? {};
    const codeColumns = new Set(params.codeColumns);
    const workforce = isWorkforceDataset(params.dataset);
    const nameColumn = geographyNameColumn(params.dataset);
    const nameIdx = nameColumn ? headers.indexOf(nameColumn) : -1;
    // The workforce series echoes the quarter of each row here, whatever period was asked for.
    const timeIdx = workforce ? headers.indexOf('time') : -1;
    const withFlag = workforce ? applyWorkforceStatus : applyFlag;
    // The Census API echoes the level name in its own casing, so match it the way
    // checkGeography does rather than requiring the caller's exact spelling.
    const geoTarget = params.geographyLevel.trim().toLowerCase();
    const localName =
      (params.dataset === 'timeseries/poverty/saipe' && geoTarget === 'county') ||
      params.dataset === 'timeseries/poverty/saipe/schdist';
    const geoIdx = headers.findIndex((h) => h.toLowerCase() === geoTarget);
    const ucgidIdx = params.ucgid ? headers.indexOf('ucgid') : -1;
    const vtdIdx = directVtd ? headers.indexOf('VTD') : -1;
    const localWidth = geoidLayout(geoTarget, params)?.codeWidth;
    const shortWidth = shortGeoidWidth(geoTarget, params);

    // The Census API appends one column per geography level in the resolved hierarchy —
    // a county query returns state + county, a tract query state + county + tract. It also
    // echoes back every predicate that was filtered on. Once every requested column, every column
    // a requested table returns (its GEO_ID and NAME among them), and those echoed predicates are
    // excluded, what remains is the geography hierarchy, and concatenating it in order composes
    // the full GEOID.
    const nonGeoColumns = new Set([
      ...columns,
      ...(params.group?.columns ?? []),
      ...Object.keys(params.predicates ?? {}),
      ...(workforce ? ['time'] : []),
    ]);
    const geoColumnIdxs = headers.flatMap((header, idx) =>
      nonGeoColumns.has(header) ? [] : [idx],
    );
    // The caller's codes, then a requested table's columns.
    const rowCodes = rowCodesFor(params);
    const variableIdxs = rowCodes
      .map((code) => {
        const flagColumn = flagColumns[code];
        return [
          code,
          headers.indexOf(code),
          flagColumn ? headers.indexOf(flagColumn) : -1,
          { acs, decennialSentinels, code: codeColumns.has(code), half: pairHalfOf(code) },
        ] as const;
      })
      .filter(([, idx]) => idx >= 0);
    // A share's margin columns the caller did not name, read only to pair with their estimates.
    // Its denominator is among the row codes and its flag columns are read as flags.
    const flagged = new Set(Object.values(flagColumns));
    const presentColumns = (columnByCode: Iterable<readonly [string, string]>) =>
      [...columnByCode]
        .map(([code, column]) => [code, headers.indexOf(column)] as const)
        .filter(([, idx]) => idx >= 0);
    const marginIdxs = presentColumns(
      (params.shareColumns ?? [])
        .filter((code) => !rowCodes.includes(code) && !flagged.has(code))
        .map((code) => [code, code] as const),
    );
    const appliedFilterIdxs = presentColumns(Object.entries(defaultLabelColumns));
    // The annotation column of each median, quartile, or quintile upper limit, sent or returned by
    // a requested table, read only to tell an open-ended estimate from an exact one.
    const annotations =
      acs || decennial ? presentColumns(Object.entries(params.annotationColumns ?? {})) : [];
    const ownAnnotations = annotations.filter(([code, idx]) => headers[idx] === `${code}A`);
    const marginAnnotations = annotations.filter(([code, idx]) => headers[idx] !== `${code}A`);
    const knownDefaults = knownAppliedFilterDefaults(
      params.dataset,
      params.year,
      columns,
      params.predicates,
    );
    // A wildcarded dimension labels its rows the way a record dimension does: its code arrives as
    // the predicate echo, its label from the dimension's own label column when that was requested.
    const recordIdxs = [
      ...Object.entries(recordColumns).map(
        ([code, column]) => [code, headers.indexOf(code), headers.indexOf(column)] as const,
      ),
      ...(params.wildcardColumns ?? [])
        .filter((w) => !Object.hasOwn(recordColumns, w.code))
        .map(
          (w) =>
            [
              w.code,
              headers.indexOf(w.code),
              w.labelColumn ? headers.indexOf(w.labelColumn) : -1,
            ] as const,
        ),
    ].filter(([, codeIdx]) => codeIdx >= 0);

    const rows: CensusDataRow[] = [];

    for (let i = 1; i < raw.length; i++) {
      const row = raw[i] as string[];
      const geographyName = nameIdx >= 0 ? (row[nameIdx] ?? '') : '';
      let geographyFips = geoIdx >= 0 ? (row[geoIdx] ?? '') : '';
      let geographyGeoid = geoColumnIdxs.map((idx) => row[idx] ?? '').join('') || geographyFips;
      let directGeography: CensusDataRow['directGeography'];
      if (params.ucgid) {
        // The predicate is echoed even when GEO_ID wasn't requested. Its variant may differ
        // from the child's selector, and the suffix is the row's own unprefixed GEOID.
        const [, summary, id] = row[ucgidIdx]?.match(COLLECTION_UCGID) ?? [];
        if (summary === undefined || id === undefined || (id === '' && summary !== '010')) {
          const isCollection = params.ucgid.startsWith('pseudo(');
          throw serviceUnavailable(
            isCollection
              ? 'Census API collection response is missing a fully qualified ucgid.'
              : 'Census API response is missing a fully qualified ucgid.',
            {
              reason: 'upstream_error',
              // The Census answers the same request the same way, so the step is a different one.
              retryable: false,
              recovery: {
                hint: isCollection
                  ? 'The response could not be read as a collection. Request the same child geographies with geography_level and the standard geography inputs in place of ucgid.'
                  : 'The response could not be read as ucgid geographies. Query each parent scope separately with geography_level and explicit parent codes.',
              },
            },
          );
        }
        geographyGeoid = summary === '010' ? '1' : id;
        if (directVtd) {
          // Take the county from the child, since a collection can span counties.
          const fips = row[vtdIdx];
          directGeography =
            summary === '700' &&
            /^\d{5}[!-~]{6}$/.test(id) &&
            typeof fips === 'string' &&
            /^[!-~]{1,6}$/.test(fips)
              ? { fips, geoid: id.slice(0, 5) + fips }
              : null;
        }
        const width =
          geoTarget === 'tract' && id.length === shortWidth
            ? 4
            : (localWidth ?? COLLECTION_CODE_WIDTHS.get(summary));
        geographyFips =
          width === undefined ? geographyGeoid : listedForm(geoTarget, id.slice(-width), params);
      }

      const variables: Record<string, CensusVariableValue> = {};
      const rawValues = new Map<string, string | null>();

      for (const [varCode, idx, flagIdx, column] of variableIdxs) {
        const rawValue = row[idx] ?? null;
        rawValues.set(varCode, rawValue);
        const value = readValue(rawValue, column);
        variables[varCode] = flagIdx >= 0 ? withFlag(value, row[flagIdx]) : value;
      }
      const margins = new Map<string, CensusVariableValue>();
      for (const [code, idx] of marginIdxs) {
        const rawValue = row[idx] ?? null;
        rawValues.set(code, rawValue);
        margins.set(code, readValue(rawValue, { acs, code: false, half: pairHalfOf(code) }));
      }

      // Island Areas tables publish median years as text, including "2020" for "2019+".
      for (const [code, idx] of ownAnnotations) {
        const value = variables[code];
        if (
          value &&
          (value.estimate !== null || (decennial && value.value !== undefined)) &&
          OPEN_INTERVAL.test(row[idx]?.trim() ?? '')
        )
          value.openEnded = true;
      }

      // Pair each requested estimate with its margin of error. Only ACS uses the E/M suffix
      // for that relationship — elsewhere an E-final code is just a code, so pairing two of
      // them would attach a margin of error to a value that has none.
      if (acs) {
        const sentinel = (value: number) => readValue(String(value), { acs, code: false });
        // acs/acs5 2009 writes a literal 0 for a margin the Census computed none of, where later
        // vintages write a sentinel, so a 0 cell is read against what stands beside it.
        const zero = (code: string) => {
          const raw = rawValues.get(code)?.trim();
          return raw !== undefined && raw !== '' && Number(raw) === 0;
        };
        for (const [code, idx] of marginAnnotations) {
          if (!variables[code]) continue;
          const annotation = row[idx]?.trim() ?? '';
          // The estimate's annotation column, or on the 2010 year columns the estimate
          // cell itself, read for a margin listed without it (`openEndedColumnsFor`): beside an
          // open-ended estimate, or as a 0 beside one annotated "-" (not computed), that margin is
          // the sentinel its cell stands in for, as below.
          if (OPEN_INTERVAL.test(annotation)) {
            variables[code] = sentinel(ACS_OPEN_ENDED_MOE);
          } else if (annotation === '-' && zero(code)) {
            variables[code] = sentinel(ACS_NOT_COMPUTABLE_MOE);
          }
        }
        for (const varCode of rowCodes) {
          if (!varCode.endsWith('E')) continue;
          const moeCode = `${varCode.slice(0, -1)}M`;
          const est = variables[varCode];
          const moe = variables[moeCode] ?? margins.get(moeCode);
          if (!est || !moe) continue;
          // The -333333333 margin ("***" on 2010) is the second signal, read where no annotation
          // column was.
          if (
            est.estimate !== null &&
            cellNumber(rawValues.get(moeCode), true) === ACS_OPEN_ENDED_MOE
          ) {
            est.openEnded = true;
          }
          // A withheld estimate has no margin either: acs/acs5 2009 writes 0 beside one it could
          // not compute, where 2012 on write -222222222, and the 2008–2009 profiles 0 beside one
          // that does not apply ("(X)"), where the later profiles write -888888888.
          if (est.suppressed && zero(moeCode)) {
            est.moe = null;
            const notApplicable = cellNumber(rawValues.get(varCode), true) === ACS_NOT_APPLICABLE;
            if (variables[moeCode]) {
              variables[moeCode] = sentinel(
                notApplicable ? ACS_NOT_APPLICABLE : ACS_NOT_COMPUTABLE_MOE,
              );
            }
            continue;
          }
          if (!est.openEnded) {
            est.moe = moe.estimate;
            continue;
          }
          // An open-ended estimate has no margin, whatever is published beside it: acs/acs5 2009
          // and acs/acs1 2005–2009 write 0, and acs/acs1 and acs/acs5 2010 at times a number
          // beside the interval its estimate cell names, where later vintages write -333333333,
          // so that cell reads as the sentinel it stands in for.
          est.moe = null;
          if (variables[moeCode]) variables[moeCode] = sentinel(ACS_OPEN_ENDED_MOE);
        }
      }

      const appliedFilters = { ...knownDefaults };
      for (const [code, idx] of appliedFilterIdxs) {
        const label = row[idx];
        if (label) appliedFilters[code] = label;
      }

      const record: Record<string, { code: string; label: string }> = {};
      const [, year, quarter] = /^(\d{4})-Q([1-4])$/.exec(row[timeIdx] ?? '') ?? [];
      if (year && quarter) {
        record.year = { code: year, label: year };
        record.quarter = { code: quarter, label: quarter };
      }
      for (const [code, codeIdx, labelIdx] of recordIdxs) {
        const value = row[codeIdx];
        if (value) record[code] = { code: value, label: (labelIdx >= 0 && row[labelIdx]) || value };
      }

      rows.push({
        geographyName: localName ? nameWithState(geographyName, geographyGeoid) : geographyName,
        geographyFips,
        geographyGeoid: canonicalGeoid(geoTarget, geographyGeoid, params),
        ...(directGeography !== undefined && { directGeography }),
        variables,
        ...(Object.keys(appliedFilters).length > 0 && { appliedFilters }),
        ...(Object.keys(record).length > 0 && { record }),
      });
    }

    ctx.log.info('Census API response parsed', { rowCount: rows.length });
    return rows;
  }
}

// --- Init/accessor pattern ---

let _service: CensusApiService | undefined;

export function initCensusApiService(): void {
  resetIndicatorFiles();
  _service = new CensusApiService();
}

export function getCensusApiService(): CensusApiService {
  if (!_service) {
    throw new Error('CensusApiService not initialized — call initCensusApiService() in setup()');
  }
  return _service;
}
