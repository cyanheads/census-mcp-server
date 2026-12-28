/**
 * @fileoverview Census relationship parsing, shared lookup budget and caching.
 * @module tests/services/geography/tract-relationships.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { tractLookup } from '@/services/geography/tract-relationships.js';

const header =
  '\uFEFFGEOID_TRACT_20|GEOID_TRACT_10|AREALAND_TRACT_20|AREALAND_TRACT_10|AREALAND_PART';
afterEach(() => {
  vi.unstubAllGlobals();
});

it('disambiguates a planning region only when the suffix identifies one 2020 tract', async () => {
  const request = vi.fn(
    async () =>
      new Response(
        [
          header,
          '09001000100|09001000101|0|100|0',
          '09001000100|09001000102|0|0|0',
          '09001990000|09001990000|0|0|0',
          '09003990000|09003990000|0|0|0',
        ].join('\n'),
      ),
  );
  vi.stubGlobal('fetch', request);
  const lookup = tractLookup(createMockContext());
  expect(await lookup('09110000100', 2022)).toEqual({
    pieces: [
      { geoid: '09001000101', percent_of_this_tract: null, percent_of_that_tract: 0 },
      { geoid: '09001000102', percent_of_this_tract: null, percent_of_that_tract: null },
    ],
  });
  expect(await lookup('09110990000', 2024)).toMatchObject({
    gap: expect.stringContaining('ambiguous'),
  });
  expect(await lookup('09110000100', 2021)).toHaveProperty('gap');
  expect(await lookup('09003990000', 2021)).toMatchObject({ pieces: [{ geoid: '09003990000' }] });
  expect(await tractLookup(createMockContext())('09110000100', 2024)).toHaveProperty('pieces');
  expect(request).toHaveBeenCalledTimes(1);
});
it('includes a 2010 split whose second piece appears only in a neighboring state file', async () => {
  vi.stubGlobal(
    'fetch',
    async (input: URL | string) =>
      new Response(
        [
          header,
          String(input).endsWith('st41.txt')
            ? '41063960200|41063960200|99|100|99'
            : '53003960100|41063960200|10|100|1',
        ].join('\n'),
      ),
  );
  expect(await tractLookup(createMockContext())('41063960200', 2015)).toEqual({
    pieces: [
      { geoid: '41063960200', percent_of_this_tract: 99, percent_of_that_tract: 100 },
      { geoid: '53003960100', percent_of_this_tract: 1, percent_of_that_tract: 10 },
    ],
  });
});
it('does not trust a partial parse, cache a failed download or swallow caller cancellation', async () => {
  const request = vi.fn(
    async () => new Response([header, '01001999900|01001999900|0|0|0', 'malformed'].join('\n')),
  );
  vi.stubGlobal('fetch', request);
  const lookup = tractLookup(createMockContext());
  expect(await lookup('01001999900', 2024)).toHaveProperty('gap');
  expect(await lookup('01001999900', 2024)).toHaveProperty('gap');
  expect(request).toHaveBeenCalledTimes(1);
  const controller = new AbortController();
  request.mockImplementation(async () => {
    controller.abort();
    throw controller.signal.reason;
  });
  await expect(
    tractLookup(createMockContext({ signal: controller.signal }))('01001999900', 2024),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledTimes(2);
});
it('isolates returned overlaps from later queries of the same tract', async () => {
  const request = vi.fn(
    async () => new Response([header, '30001999900|30001999900|100|100|100'].join('\n')),
  );
  vi.stubGlobal('fetch', request);
  const read = () => tractLookup(createMockContext())('30001999900', 2024);
  const result = await read();
  if (!('pieces' in result) || !result.pieces[0]) throw new Error('Missing tract');
  result.pieces[0].percent_of_this_tract = 0;
  expect(await read()).toMatchObject({ pieces: [{ percent_of_this_tract: 100 }] });
  expect(request).toHaveBeenCalledTimes(1);
});
it('never starts a fetch for an exhausted call, invalid identifier or 2000 tract', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const lookup = tractLookup({
    ...createMockContext(),
    censusBudget: { startedAtMs: 0, expiresAtMs: 1 },
  });
  for (const [id, year] of [
    ['02001999900', 2024],
    ['02001999900', 2009],
    ['bad', 2024],
  ] as const)
    expect(await lookup(id, year)).toHaveProperty('gap');
  expect(request).not.toHaveBeenCalled();
});
