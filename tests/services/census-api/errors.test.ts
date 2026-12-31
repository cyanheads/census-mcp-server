/**
 * @fileoverview Tests for the Census API failure translation in `errors.ts`: which statuses a caller
 * is told to retry, and that the verdict on the wire is the one the retry loop acts on.
 * @module tests/services/census-api/errors.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { defaultIsTransient, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { censusHttpError, levelNotSupportedMessage } from '@/services/census-api/errors.js';
import { fileLevelsAcrossReleases } from '@/services/census-files/census-files.js';
import { CBSA } from '@/services/census-files/permits.js';
import { DATASET_AVAILABLE_YEARS } from '@/services/variable-cache/variable-cache-service.js';

/** The servlet container error page the Census API answers a missing dataset+year path with. */
const TOMCAT_404 =
  '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title><style type="text/css">body {font-family:Tahoma,Arial,sans-serif;}</style></head><body><h1>HTTP Status 404 – Not Found</h1></body></html>';

/**
 * The error `fetchWithTimeout` throws for an upstream status — the object `censusHttpError`
 * receives in production, built by the framework rather than by hand, so a status the framework
 * marks on its own (501's `retryable: false`) arrives here as it does there.
 */
const fetchFailure = async (status: number, body: string): Promise<McpError> => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(new Response(body, { status, headers: { 'content-type': 'text/plain' } })),
    ),
  );
  const error = await fetchWithTimeout(
    'https://api.census.gov/data/2024/acs/acs5?get=NAME&for=state:*',
    5_000,
    createMockContext() as never,
  ).then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(error instanceof McpError)) throw new Error(`HTTP ${status} did not fail the fetch`);
  return error;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Exercised directly: the retry path's own backoff makes a 5xx too slow to stage as a fetch. */
describe('censusHttpError', () => {
  it('tells a caller to retry a status that is transient', async () => {
    const error = censusHttpError(await fetchFailure(503, 'upstream unavailable'), {
      dataset: 'acs/acs5',
      year: 2024,
      availableYears: DATASET_AVAILABLE_YEARS['acs/acs5'],
    }) as McpError;

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((error.data as { recovery: { hint: string } }).recovery.hint).toBe(
      'Retry the request; if it persists, the Census API is temporarily unavailable for this dataset and year.',
    );
    expect(error.message).toBe(
      'Census API returned HTTP 503 for acs/acs5 (2024). Upstream: upstream unavailable',
    );
  });

  it('leaves a timeout or network failure for its own handling', () => {
    const aborted = new McpError(JsonRpcErrorCode.Timeout, 'timed out', {
      errorSource: 'FetchTimeout',
    });

    expect(censusHttpError(aborted, { dataset: 'acs/acs5', year: 2024 })).toBe(aborted);
  });

  it('answers a year outside the catalog with year_not_available', async () => {
    const error = censusHttpError(await fetchFailure(404, TOMCAT_404), {
      dataset: 'pep/charv',
      year: 2021,
      availableYears: DATASET_AVAILABLE_YEARS['pep/charv'],
    }) as McpError;

    expect(error.data).toMatchObject({ reason: 'year_not_available', year: 2021 });
    expect(JSON.stringify(error.data)).not.toContain('HTTP Status 404');
  });

  /**
   * #128: the tool contracts declare `upstream_error` retryable, so a translation that set no
   * `retryable` of its own was reported retryable at every status, a deterministic 400 included,
   * under a hint saying the opposite. The verdict is the framework's own transient check applied to
   * the failure, the one `withRetry` acts on, so the caller is told to retry exactly the statuses the
   * server itself retried. Listed vintages only: a 404 on one the catalog lacks is
   * year_not_available (above).
   */
  describe('says whether a retry can succeed, as the retry loop decides it (#128)', () => {
    const scope = {
      dataset: 'acs/acs5',
      year: 2024,
      availableYears: DATASET_AVAILABLE_YEARS['acs/acs5'],
    };
    const RETRY =
      'Retry the request; if it persists, the Census API is temporarily unavailable for this dataset and year.';
    const CHANGE =
      'Change the query — the Census API rejected it rather than failing transiently, so retrying it unchanged returns the same status.';

    it.each([
      [400, false],
      [403, false],
      [404, false],
      [408, true],
      [425, true],
      [429, true],
      [500, true],
      [501, false],
      [502, true],
      [503, true],
      [504, true],
    ])('HTTP %i is retryable: %s', async (status, retryable) => {
      const failure = await fetchFailure(status, 'error: rejected');
      // The framework's own verdict on what the fetch threw.
      expect(defaultIsTransient(failure)).toBe(retryable);

      const error = censusHttpError(failure, scope) as McpError;

      expect(error.data).toMatchObject({
        reason: 'upstream_error',
        status,
        retryable,
        recovery: { hint: retryable ? RETRY : CHANGE },
      });
      // Retry behavior is unchanged: the translation keeps the status-mapped code, and the retry
      // loop reads the same verdict off it that the caller is shown.
      expect(error.code).toBe(failure.code);
      expect(defaultIsTransient(error)).toBe(retryable);
    });
  });
});

describe('levelNotSupportedMessage', () => {
  it('lists all pep/components levels with their releases when year is omitted (#196)', () => {
    const releaseLevels = fileLevelsAcrossReleases('pep/components');
    expect(
      levelNotSupportedMessage(
        'place',
        'pep/components',
        undefined,
        releaseLevels.map((entry) => entry.name),
        releaseLevels,
      ),
    ).toBe(
      `Geography level "place" does not exist in pep/components. Available levels: state (2025, 2026), county (2025), ${CBSA} (2025), us (2026), region (2026).`,
    );
  });

  it('keeps explicit-year pep/components release hints intact', () => {
    expect(
      levelNotSupportedMessage('county', 'pep/components', 2026, ['us', 'region', 'state']),
    ).toBe(
      'Geography level "county" does not exist in pep/components (2026). Use year 2025 or omit year to select the latest release for this level. Available levels in 2026: us, region, state.',
    );
    expect(
      levelNotSupportedMessage('region', 'pep/components', 2025, ['state', 'county', CBSA]),
    ).toBe(
      `Geography level "region" does not exist in pep/components (2025). Use year 2026 or omit year to select the latest release for this level. Available levels in 2025: state, county, ${CBSA}.`,
    );
  });

  it('notes county permit files start in 1990 for pre-1990 bps county requests (196-A)', () => {
    expect(levelNotSupportedMessage('county', 'bps', 1989, ['state', 'place', CBSA])).toBe(
      `Geography level "county" does not exist in bps (1989). County permit files start in 1990; use year 1990 or later, or omit year for the latest year. Available levels in 1989: state, place, ${CBSA}.`,
    );
    expect(levelNotSupportedMessage('tract', 'bps', 1989, ['state', 'place', CBSA])).toBe(
      `Geography level "tract" does not exist in bps (1989). Available levels: state, place, ${CBSA}.`,
    );
  });

  it.each([
    ['counties', 'pep/components', 2026, 'Use year 2025 or omit year'],
    ['msa', 'pep/components', 2026, 'Use year 2025 or omit year'],
    ['nation', 'pep/components', 2025, 'Use year 2026 or omit year'],
    ['states', 'pep/subcounty', 2025, 'Use year 2010 or 2020'],
    ['counties', 'bps', 1989, 'County permit files start in 1990'],
  ])(
    'gives %j on %s %i the release advice its published name gets',
    (level, dataset, year, advice) => {
      const message = levelNotSupportedMessage(level, dataset, year, ['place']);
      expect(message).toContain(
        `Geography level "${level}" does not exist in ${dataset} (${year}). `,
      );
      expect(message).toContain(advice);
    },
  );

  it('gives no release advice to an alias of a level no release publishes', () => {
    expect(levelNotSupportedMessage('zcta', 'pep/components', 2026, ['us', 'region'])).toBe(
      'Geography level "zcta" does not exist in pep/components (2026). Available levels: us, region.',
    );
  });
});
