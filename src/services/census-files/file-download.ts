/**
 * @fileoverview One Census Bureau file download, and the deadline each caller waits for it under.
 * @module services/census-files/file-download
 */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, type RequestContext } from '@cyanheads/mcp-ts-core/utils';
import {
  type CensusRequestContext,
  censusRemainingMs,
  isRetryableFileFailure,
  withCensusRetry,
} from '@/services/census-api/census-request.js';
import { FILE_RETRY_HINT } from '@/services/census-api/errors.js';

const DOWNLOAD_DEADLINE_MS = 40_000;

/** The server named when a download runs out of time. */
const FILE_SERVER = { fileServer: 'The Census Bureau file server' };

type Scope = Parameters<typeof censusRemainingMs>[1];

/** Text of the population and permit files, which hold names in Latin-1. */
export function latin1(bytes: Uint8Array): string {
  return new TextDecoder('latin1').decode(bytes);
}

/** Download and decode one file, retrying both together. */
export function download<T>(
  url: string,
  signal: AbortSignal,
  ctx: CensusRequestContext,
  scope: Scope,
  decode: (body: Uint8Array) => T,
): Promise<T> {
  const context = ctx as unknown as RequestContext;
  return withCensusRetry(
    async (attempt) => {
      let bytes: ArrayBuffer;
      try {
        const response = await fetchWithTimeout(
          url,
          Math.min(15000, attempt.remainingMs),
          context,
          { signal: attempt.signal },
        );
        bytes = await response.arrayBuffer();
      } catch (error) {
        signal.throwIfAborted();
        throw serviceUnavailable(
          'A Census Bureau download failed.',
          {
            reason: 'upstream_error',
            retryable: isRetryableFileFailure(error),
            recovery: { hint: 'Retry when the Census Bureau file is available.' },
          },
          { cause: error },
        );
      }
      signal.throwIfAborted();
      return decode(new Uint8Array(bytes));
    },
    { operation: 'CensusFiles.download', signal, deadlineMs: DOWNLOAD_DEADLINE_MS, context },
    { signal },
    { ...scope, ...FILE_SERVER },
  );
}

/**
 * Run `read` under one caller's cancellation and what is left of its budget. A cached load outlives
 * a caller that leaves it, so the deadline belongs to the wait, not to the download.
 */
export async function withFileDeadline<T>(
  ctx: CensusRequestContext,
  scope: Scope,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([ctx.signal, controller.signal]);
  const waitMs = Math.min(
    DOWNLOAD_DEADLINE_MS,
    censusRemainingMs(ctx, { ...scope, ...FILE_SERVER }),
  );
  const timeout = setTimeout(() => controller.abort(), waitMs);
  try {
    return await read(signal);
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (signal.aborted)
      throw serviceUnavailable(
        `${FILE_SERVER.fileServer} did not finish answering for ${scope.dataset} (${scope.year}) within ${Math.ceil(waitMs / 1000)} s.`,
        {
          reason: 'upstream_error',
          retryable: true,
          dataset: scope.dataset,
          year: scope.year,
          recovery: { hint: FILE_RETRY_HINT },
        },
        { cause: error },
      );
    throw error;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
