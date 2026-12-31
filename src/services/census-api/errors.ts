/**
 * @fileoverview Turns a failed Census API request into an error a caller can act on, and keeps
 * the upstream error page out of the response whatever the status was.
 * @module services/census-api/errors
 */

import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';
import { readGeographyLevel } from '@/services/census-api/geography-level.js';
import { CBSA } from '@/services/census-files/permits.js';
import { releaseCoverage } from '@/services/census-files/population.js';

/**
 * Render a year list with contiguous runs collapsed — `[2005…2019, 2021…2025]` reads as
 * "2005-2019, 2021-2025". The lists run to twenty vintages, and a caller looking for the
 * gap in a flat sequence of numbers has to find it by eye.
 */
export function formatYears(years: number[]): string {
  const sorted = [...new Set(years)].sort((a, b) => a - b);
  const runs: Array<[number, number]> = [];
  for (const year of sorted) {
    const last = runs.at(-1);
    if (last && year === last[1] + 1) last[1] = year;
    else runs.push([year, year]);
  }
  return runs.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(', ');
}

/**
 * Most levels a `geography_not_supported` message spells out; `acs/acs5` 2024 publishes 43 (in 65
 * geography.json entries, one per parent hierarchy — `census_list_geographies` counts the same 43).
 */
const LEVELS_NAMED_LIMIT = 12;

/**
 * Message for a geography level a dataset and vintage do not publish. A short level list is
 * spelled out, so a caller that sees only the text answer can retry without another call; a
 * long one is counted, and the contract's recovery points at `census_list_geographies` for it.
 * When `year` is omitted and `releaseLevels` carries each level's releases (e.g. `pep/components`),
 * every level is listed alongside its release years instead of stamping one release.
 */
export function levelNotSupportedMessage(
  level: string,
  dataset: string,
  year: number | undefined,
  availableLevels: string[],
  releaseLevels?: ReadonlyArray<{ name: string; releases: readonly number[] }>,
): string {
  if (year === undefined && releaseLevels?.length) {
    const listed = releaseLevels
      .map((entry) => `${entry.name} (${entry.releases.join(', ')})`)
      .join(', ');
    return `Geography level "${level}" does not exist in ${dataset}. Available levels: ${listed}.`;
  }
  const head = `Geography level "${level}" does not exist in ${dataset}${year === undefined ? '' : ` (${year})`}.`;
  // The vintage does not publish the level, so an alias or plural of it reaches here as typed.
  const namesOneOf = (levels: string[]) => levels.includes(readGeographyLevel(level, levels).level);
  const otherRelease = year === 2026 ? ['county', CBSA] : ['us', 'region'];
  if (dataset === 'pep/components' && year !== undefined && namesOneOf(otherRelease))
    return `${head} Use year ${year === 2026 ? 2025 : 2026} or omit year to select the latest release for this level. Available levels in ${year}: ${availableLevels.join(', ')}.`;
  if (dataset === 'pep/subcounty' && year === 2025 && namesOneOf(['county', 'state']))
    return `${head} Use year 2010 or 2020 for intercensal estimates, or pep/components for recent estimates.`;
  if (dataset === 'bps' && year !== undefined && year < 1990 && namesOneOf(['county']))
    return `${head} County permit files start in 1990; use year 1990 or later, or omit year for the latest year. Available levels in ${year}: ${availableLevels.join(', ')}.`;
  return availableLevels.length <= LEVELS_NAMED_LIMIT
    ? `${head} Available levels: ${availableLevels.join(', ')}.`
    : `${head} It publishes ${availableLevels.length} geography levels.`;
}

/** The years to retry with, and what each one holds where a year names a release. */
export function availableYearsHint(dataset: string, availableYears: number[] | undefined): string {
  return availableYears?.length
    ? `Retry with a year this dataset serves: ${formatYears(availableYears)}. ${releaseCoverage(dataset)}`.trim()
    : 'Call census_list_datasets and retry with a year listed under available_years for this dataset.';
}

/**
 * The vintage a query named is not one this server can query the dataset for.
 *
 * Two causes, one answer: the Census API publishes no such vintage at all (`pep/charv` serves
 * 2023 and 2025, and 2020 through 2022 and 2024 are values of their own `YEAR` dimension inside
 * them), or it publishes one that rejects the `NAME` column every query here sends (`cbp` before
 * 2012, `nonemp` 2008 through 2011). The wording says the year cannot be queried rather than that
 * the dataset does not publish it, because the second kind is published — it just cannot be read
 * in the shape every query here takes. The years are what the caller retries with, so they sit in
 * the hint alone.
 */
export function yearNotAvailable(
  dataset: string,
  year: number,
  availableYears: number[] | undefined,
): McpError {
  return validationError(`${dataset} cannot be queried for ${year}.`, {
    reason: 'year_not_available',
    dataset,
    year,
    ...(availableYears?.length && { availableYears }),
    recovery: { hint: availableYearsHint(dataset, availableYears) },
  });
}

/** Longest upstream message worth putting in front of a caller. */
const UPSTREAM_MESSAGE_LIMIT = 200;

/**
 * The upstream body, when it is a short line of prose rather than a page of markup.
 *
 * The Census API answers a rejected query with one `text/plain` line — `error: unknown variable
 * 'NAME'`, `error: unknown/unsupported geography hierarchy` — which is the whole diagnosis and
 * has no other route to the caller. It answers a path that does not exist with a servlet
 * container's HTML page, which is several hundred bytes of styling and says nothing. Length and
 * the absence of markup separate the two.
 */
function upstreamMessage(body: unknown): string | undefined {
  if (typeof body !== 'string') return;
  const text = body.trim();
  if (text === '' || text.length > UPSTREAM_MESSAGE_LIMIT || /[<>]/.test(text)) return;
  return text;
}

/** How every data-request `variable_not_found` recovery ends: upstream stops at the first miss. */
export const FIRST_UNKNOWN_ONLY =
  'The Census API names only the first unknown code in a request, so check the others before retrying.';

/** The next step for a code a data request found unknown when no other dataset is known to hold it. */
export const FIND_CODES_HINT =
  'Call census_search_variables to find valid codes for this dataset and year, or census_get_variable to confirm one.';

/** The next step for a data-endpoint failure that a later call can get past. */
export const RETRY_LATER_HINT =
  'Retry the request; if it persists, the Census API is temporarily unavailable for this dataset and year.';

/** The same step for a file that comes from another server. */
export const FILE_RETRY_HINT =
  'Retry the request; if it persists, the file server is temporarily unavailable.';

/**
 * The next step for a data query that spent its deadline. Each attempt is capped, response body
 * included, so a response too large to arrive inside one attempt is cut off on every retry: every
 * Los Angeles County block on dec/dhc 2020 with 49 variables is 28.7 MB, its first byte arriving
 * at about 10 s and its last at 42 s. Retrying cannot tell that apart from an outage; asking for
 * less per call can, and fewer rows is what counts most: the same blocks with 5 variables still run
 * out the deadline, while one tract's blocks with all 49 answer in about 5 s.
 */
const DATA_DEADLINE_HINT =
  'Retry the request once. If it fails the same way, request a narrower geography or fewer variables per call: a response too large to arrive within one attempt fails on every retry. Otherwise the Census API is temporarily unavailable for this dataset and year.';

/**
 * The same step for a query that requested a whole table. Every column of a wide table over a broad
 * scope is one response (`group(DP05)` returns 866 columns a row, for every county requested), so
 * asking for less means a narrower geography or naming only the table's codes that are needed. The
 * call's shared upstream budget running out on such a query gives the same step.
 */
export const GROUP_DEADLINE_HINT =
  'Retry the request once. If it fails the same way, request a narrower geography, or list only the codes you need from the table in variables in place of group: a response too large to arrive within one attempt fails on every retry. Otherwise the Census API is temporarily unavailable for this dataset and year.';

/**
 * The data request's spent deadline as the retryable `upstream_error` the keyed tools declare; any
 * other error unchanged.
 *
 * `withRetry` rejects an expired `deadlineMs` with a `Timeout` carrying `reason:
 * 'retry_deadline_exceeded'`, a reason no tool contract declares, so it would reach the caller with
 * no recovery hint. A caller's own cancellation never takes this shape — `withRetry` passes it
 * through ahead of the deadline — so it stays a cancellation. A data query (`scope.variables`
 * present) is told to ask for less as well as to retry, and one that requested a whole table
 * (`scope.group`) is told the two ways to ask for less of it; an enumeration's response is small,
 * so its spent deadline reads as an outage.
 */
export function censusDeadlineError(
  error: unknown,
  scope: {
    dataset: string;
    year: number;
    variables?: readonly string[];
    group?: { readonly id: string };
    fileServer?: string;
  },
): unknown {
  if (!(error instanceof McpError) || error.data?.reason !== 'retry_deadline_exceeded')
    return error;
  const { deadlineMs, elapsedMs, retryAttempts } = error.data as {
    deadlineMs: number;
    elapsedMs: number;
    retryAttempts: number;
  };
  return new McpError(
    JsonRpcErrorCode.ServiceUnavailable,
    `${scope.fileServer ?? 'The Census API'} did not finish answering for ${scope.dataset} (${scope.year}) within ${deadlineMs / 1000} s, across ${retryAttempts} attempt${retryAttempts === 1 ? '' : 's'}.`,
    {
      reason: 'upstream_error',
      retryable: true,
      dataset: scope.dataset,
      year: scope.year,
      deadlineMs,
      elapsedMs,
      retryAttempts,
      recovery: {
        hint: scope.fileServer
          ? FILE_RETRY_HINT
          : scope.group
            ? GROUP_DEADLINE_HINT
            : scope.variables
              ? DATA_DEADLINE_HINT
              : RETRY_LATER_HINT,
      },
    },
    { cause: error },
  );
}

/**
 * The Census API's rejection of a `get=` column it does not publish. Anchored on both ends so
 * `error: unknown predicate variable: 'FOO'` — a filter key, not a column — does not match.
 */
const UNKNOWN_VARIABLE = /^error: unknown variable '([^']+)'$/;

/** The Census API's refusal of a breakdown it sizes above its limit, whatever the geography holds. */
const CELL_LIMIT = /exceed cell limit/;

/**
 * Translate a thrown Census API fetch failure.
 *
 * `fetchWithTimeout` attaches the first 500 bytes of the response body to `data.body` and
 * `data.responseBody`. That body is worth keeping when it is the Census API's one-line rejection
 * and worth dropping when it is the servlet container's HTML error page, so it is read rather
 * than forwarded or stripped wholesale: a short unmarked-up line becomes `upstreamMessage` and
 * lands in the error text, and anything else is discarded. Either way `body` and `responseBody`
 * are gone, so no markup reaches a caller from any status.
 *
 * A 404 on a vintage the catalog does not list is `year_not_available`. A 404 on one it does
 * list is not — the years were validated before the request, so the catalog has drifted from the
 * API and answering "no such vintage" while naming that vintage as available says nothing a
 * caller can act on.
 *
 * A 400 reading `error: unknown variable '<code>'` that names one of `requestedCodes` is
 * `variable_not_found`. The upstream rejection is the authority on which columns exist:
 * `variables.json` lists the annotation and flag columns the API accepts only inside each entry's
 * `attributes` string, so a pre-check against it would refuse `B19013_001EA`, `EMP_F`, and every
 * other column of that kind. A code the caller did not send — `NAME`, or a label, record, or flag
 * column the server added — stays `upstream_error`, since naming it as the caller's mistake would
 * send them looking for a code they never passed. The API names only the first unknown column.
 * Its recovery points at variable search here; `queryData` swaps in the sibling dataset that
 * publishes the code when a lookup confirms one, once its retries are over.
 *
 * Every other status keeps the status-mapped code it already had, which is what decides whether
 * `withRetry` tries again. `data.retryable` carries that same verdict — the framework's
 * `defaultIsTransient` on the failure, 501's own opt-out included — and the hint follows it, so
 * the caller is told to retry exactly the failures the server retried. It is written explicitly
 * because every tool contract declares `upstream_error` retryable, and the contract's value fills
 * any failure that carries none. Anything that is not an HTTP failure (timeout, abort, network
 * error) is returned unchanged for its own handling.
 *
 * Returns the error to throw rather than throwing, so the call site reads as a `throw`.
 */
export function censusHttpError(
  error: unknown,
  scope: {
    dataset: string;
    year: number;
    availableYears?: number[] | undefined;
    /** Variable codes the caller supplied, the only ones an unknown-variable rejection can blame. */
    requestedCodes?: readonly string[] | undefined;
  },
): unknown {
  if (!(error instanceof McpError) || error.data?.errorSource !== 'FetchHttpError') return error;

  const {
    status,
    body,
    responseBody: _responseBody,
    ...rest
  } = error.data as {
    status?: number;
    body?: unknown;
    responseBody?: unknown;
  } & Record<string, unknown>;

  if (status === 404 && !scope.availableYears?.includes(scope.year)) {
    return yearNotAvailable(scope.dataset, scope.year, scope.availableYears);
  }

  const upstream = upstreamMessage(body);

  const unknownCode = status === 400 ? upstream?.match(UNKNOWN_VARIABLE)?.[1] : undefined;
  if (unknownCode && scope.requestedCodes?.includes(unknownCode)) {
    return notFound(
      `Variable code not found in ${scope.dataset} (${scope.year}): ${unknownCode}.`,
      {
        reason: 'variable_not_found',
        missingCodes: [unknownCode],
        dataset: scope.dataset,
        year: scope.year,
        status,
        upstreamMessage: upstream,
        recovery: { hint: `${FIND_CODES_HINT} ${FIRST_UNKNOWN_ONLY}` },
      },
    );
  }

  const retryable = defaultIsTransient(error);

  return new McpError(
    error.code,
    `Census API returned HTTP ${status ?? 'error'} for ${scope.dataset} (${scope.year}).${
      upstream ? ` Upstream: ${upstream}` : ''
    }`,
    {
      ...rest,
      reason: 'upstream_error',
      retryable,
      dataset: scope.dataset,
      year: scope.year,
      ...(status !== undefined && { status }),
      ...(upstream && { upstreamMessage: upstream }),
      // The upstream line is the diagnosis, carried by the message; the hint is the next step.
      recovery: {
        hint: retryable
          ? RETRY_LATER_HINT
          : upstream && CELL_LIMIT.test(upstream)
            ? 'Name the categories you need in predicates instead of asking for every one, or query fewer geographies.'
            : 'Change the query — the Census API rejected it rather than failing transiently, so retrying it unchanged returns the same status.',
      },
    },
  );
}
