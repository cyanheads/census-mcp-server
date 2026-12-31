/**
 * @fileoverview Tests for one Census Bureau file download: what its caller is told when the file
 * server runs out the deadline, or the call's budget.
 * @module tests/services/census-files/file-download.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusCallContext } from '@/services/census-api/census-request.js';
import { download, latin1, withFileDeadline } from '@/services/census-files/file-download.js';

const URL_2025 = 'https://www2.census.gov/econ/bps/Place/West%20Region/we2025a.txt';
const PERMITS_2025 = { dataset: 'bps', year: 2025 };

describe('a file server that does not answer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('is named, not the Census API, when the download runs out its deadline', async () => {
    const ctx = createMockContext();
    const outcome = download(URL_2025, ctx.signal, ctx, PERMITS_2025, latin1).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(41_000);

    expect(await outcome).toMatchObject({
      message: expect.stringMatching(
        /^The Census Bureau file server did not finish answering for bps \(2025\) within 40 s/,
      ),
      data: {
        reason: 'upstream_error',
        retryable: true,
        recovery: {
          hint: 'Retry the request; if it persists, the file server is temporarily unavailable.',
        },
      },
    });
  });

  it('is named to a caller waiting on the download, whose own deadline ends first', async () => {
    const ctx = censusCallContext(createMockContext());
    const outcome = withFileDeadline(ctx, PERMITS_2025, (signal) =>
      download(URL_2025, signal, ctx, PERMITS_2025, latin1),
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(41_000);

    expect(await outcome).toMatchObject({
      message: 'The Census Bureau file server did not finish answering for bps (2025) within 40 s.',
      data: {
        reason: 'upstream_error',
        retryable: true,
        recovery: {
          hint: 'Retry the request; if it persists, the file server is temporarily unavailable.',
        },
      },
    });
  });

  it('is named when the call has no budget left to wait for it', async () => {
    const ctx = censusCallContext(createMockContext());
    await vi.advanceTimersByTimeAsync(51_000);

    await expect(withFileDeadline(ctx, PERMITS_2025, async () => 'read')).rejects.toMatchObject({
      message:
        "The Census Bureau file server did not finish answering for bps (2025) within the call's 50 s upstream budget.",
      data: {
        callDeadlineExceeded: true,
        recovery: {
          hint: 'Retry the request; if it persists, the file server is temporarily unavailable.',
        },
      },
    });
  });
});
