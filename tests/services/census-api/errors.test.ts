/**
 * @fileoverview Tests for the Census API failure translation in `errors.ts`: which statuses a caller
 * is told to retry, and that the verdict on the wire is the one the retry loop acts on.
 * @module tests/services/census-api/errors.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { defaultIsTransient, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { censusHttpError } from '@/services/census-api/errors.js';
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
