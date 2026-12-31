/**
 * @fileoverview One download of an indicator file for every caller, an hour at a time, and none kept
 * from a download that failed.
 * @module tests/services/census-files/indicator-store.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCensusApiService } from '@/services/census-api/census-api-service.js';
import { CensusFiles } from '@/services/census-files/census-files.js';
import { loadIndicatorFile } from '@/services/census-files/indicator-store.js';
import { VariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import {
  indicatorCsv,
  indicatorZip,
  READ_ON,
  serveIndicators,
  zipOf,
} from '../../helpers/indicator-files.js';

const HOUR = 60 * 60 * 1000;
let request: ReturnType<typeof serveIndicators>;
beforeEach(() => {
  vi.useFakeTimers({ now: READ_ON });
  initCensusApiService();
  request = serveIndicators();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const load = () => loadIndicatorFile('eits/hv', createMockContext());
/** A load that fails, with its retries' waits run out. */
async function failureOf(run: Promise<unknown>) {
  const outcome = run.then(
    () => undefined,
    (error: { message: string; data: Record<string, unknown> }) => error,
  );
  await vi.runAllTimersAsync();
  const error = await outcome;
  return error?.data ?? {};
}
const bytes = (body: Uint8Array | string) =>
  new Response(typeof body === 'string' ? body : new Uint8Array(body));

describe('loadIndicatorFile', () => {
  it('serves both data tools and the dictionary from one download', async () => {
    const ctx = createMockContext();
    const files = new CensusFiles();
    const dictionary = new VariableCacheService();
    const query = (year: number) =>
      files.query(
        'eits/hv',
        {
          dataset: 'eits/hv',
          year,
          geographyLevel: 'us',
          geographyFips: '*',
          variables: ['RATE_HOR'],
        },
        ctx,
      );
    const [found, recent, older] = await Promise.all([
      dictionary.findVariable('RATE_HOR', 'eits/hv', 2026, ctx),
      query(2026),
      query(1972),
    ]);
    expect(found?.label).toBe('Rate — Homeownership Rate (percent, not seasonally adjusted)');
    expect(recent.rows.at(-1)?.variables.RATE_HOR?.estimate).toBe(65.5);
    expect(older.rows[0]?.variables.RATE_HOR?.estimate).toBe(64.3);
    expect(recent.sources).toEqual(older.sources);
    expect(recent.indicators).toBe(await load());
    expect(request.mock.calls).toEqual([
      ['https://www.census.gov/econ_getzippedfile/?programCode=HV', expect.anything()],
    ]);
  });

  it('downloads again after an hour and not before', async () => {
    const first = await load();
    vi.setSystemTime(READ_ON.getTime() + HOUR - 1);
    expect(await load()).toBe(first);
    expect(request).toHaveBeenCalledTimes(1);
    vi.setSystemTime(READ_ON.getTime() + HOUR);
    expect(await load()).not.toBe(first);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('starts empty with the services', async () => {
    await load();
    initCensusApiService();
    await load();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps a population file for its day', async () => {
    const ctx = createMockContext();
    const files = new CensusFiles();
    const population = vi.fn(
      async () =>
        new Response(
          'SUMLEV,STATE,COUNTY,PLACE,COUSUB,CONCIT,PRIMGEO_FLAG,FUNCSTAT,NAME,STNAME,ESTIMATESBASE2020,POPESTIMATE2020,POPESTIMATE2021,POPESTIMATE2022,POPESTIMATE2023,POPESTIMATE2024,POPESTIMATE2025\n162,53,000,58410,00000,00000,0,A,Ridgefield city,Washington,10367,10875,12237,13841,14720,15314,16132',
        ),
    );
    vi.stubGlobal('fetch', population);
    const read = () =>
      files.query(
        'pep/subcounty',
        {
          dataset: 'pep/subcounty',
          year: 2025,
          geographyLevel: 'place',
          geographyFips: '*',
          variables: ['POPESTIMATE2025'],
        },
        ctx,
      );
    await read();
    vi.setSystemTime(READ_ON.getTime() + 24 * HOUR - 1);
    await read();
    expect(population).toHaveBeenCalledTimes(1);
    vi.setSystemTime(READ_ON.getTime() + 24 * HOUR);
    await read();
    expect(population).toHaveBeenCalledTimes(2);
  });

  const csv = Buffer.from(indicatorCsv('eits/hv'), 'latin1');
  it.each([
    ['an empty body', () => bytes('')],
    ['a web page', () => bytes('<!DOCTYPE html><html><body>Try later</body></html>')],
    ['a wrong checksum', () => bytes(zipOf({ name: 'HV-mf.csv', data: csv, crc: 1 }))],
    ['a cut-off zip', () => bytes(indicatorZip('eits/hv').subarray(0, 5000))],
    ['a server error', () => new Response('Bad gateway', { status: 502 })],
  ])('retries %s, keeps nothing, and reads the next good answer', async (_, answer) => {
    request.mockImplementation(async () => answer());
    const failure = await failureOf(load());
    expect(failure).toMatchObject({ reason: 'upstream_error', retryable: true });
    expect(failure.recovery).toEqual({ hint: expect.stringMatching(/Retry/) });
    expect(request).toHaveBeenCalledTimes(4);

    request.mockImplementation(async () => bytes(indicatorZip('eits/hv')));
    expect((await load()).newest.code).toBe('2026-Q3');
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('recovers within a call when the second answer is whole', async () => {
    request.mockImplementationOnce(async () => bytes(''));
    const loading = load();
    await vi.runAllTimersAsync();
    expect((await loading).newest.code).toBe('2026-Q3');
    expect(request).toHaveBeenCalledTimes(2);
  });

  const BIG = 33 * 1024 * 1024;
  it.each([
    ['a size over the limit', () => bytes(zipOf({ name: 'HV-mf.csv', data: csv, size: BIG }))],
    [
      'a changed header',
      () => {
        const changed = indicatorCsv('eits/hv').replace('is_adj,val', 'adjusted,val');
        return bytes(indicatorZip('eits/hv', changed));
      },
    ],
    ['another file', () => bytes(zipOf({ name: 'BFS-mf.csv', data: csv }))],
    ['a missing page', () => new Response('Not found', { status: 404 })],
  ])('gives up at once on %s and keeps nothing', async (_, answer) => {
    request.mockImplementationOnce(async () => answer());
    expect(await failureOf(load())).toMatchObject({ reason: 'upstream_error', retryable: false });
    expect(request).toHaveBeenCalledTimes(1);
    await load();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('settles a hung download inside a client’s minute', async () => {
    request.mockImplementation(
      (_url, init?: RequestInit) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const from = Date.now();
    let settledAt = Number.POSITIVE_INFINITY;
    const outcome = load().catch((error: unknown) => {
      settledAt = Date.now();
      return error;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settledAt - from).toBeLessThanOrEqual(40_000);
    expect(await outcome).toMatchObject({ data: { reason: 'upstream_error', retryable: true } });
  });

  it('leaves a cancelled caller with its own cancellation and serves the next', async () => {
    const pending = Promise.withResolvers<Response>();
    request.mockImplementationOnce(() => pending.promise);
    const controller = new AbortController();
    const left = loadIndicatorFile('eits/hv', createMockContext({ signal: controller.signal }));
    const stayed = load();
    const outcome = expect(left).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await outcome;
    pending.resolve(bytes(indicatorZip('eits/hv')));
    expect((await stayed).newest.code).toBe('2026-Q3');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('logs the places it leaves out', async () => {
    const renamed = indicatorCsv('eits/hv').replace('"Midwest"', '"North Central"');
    request.mockImplementationOnce(async () => bytes(indicatorZip('eits/hv', renamed)));
    const ctx = createMockContext();
    const warning = vi.spyOn(ctx.log, 'warning');
    await loadIndicatorFile('eits/hv', ctx);
    expect(warning).toHaveBeenCalledWith(expect.any(String), {
      dataset: 'eits/hv',
      geographies: ['North Central'],
    });
  });
});
