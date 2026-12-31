/**
 * @fileoverview A fake of the endpoints a Quarterly Workforce Indicators call reads, served from
 * captured responses: the dictionary, the LEHD label files, geoinfo county names and the data.
 * @module tests/helpers/workforce-upstream
 */

import { vi } from 'vitest';
import fixture from '../fixtures/qwi-upstream.json' with { type: 'json' };

/** Captured data responses, header row first. */
export const captured = fixture.data;

/** Rows in the shape the data endpoint returns, or a whole response for a status or a body. */
type Answer = readonly (readonly (string | null)[])[] | Response;

const GEOGRAPHY = new Set([
  'state',
  'county',
  'metropolitan statistical area/micropolitan statistical area',
  'workforce investment area',
]);

/** The columns the endpoint would return: those requested, the predicates it echoes, and the area. */
function asRequested(rows: Exclude<Answer, Response>, { searchParams }: URL) {
  const requested = new Set([
    ...(searchParams.get('get')?.split(',') ?? []),
    ...searchParams.keys(),
  ]);
  const [header = []] = rows;
  const kept = header.flatMap((column, index) =>
    column !== null && (requested.has(column) || GEOGRAPHY.has(column)) ? [index] : [],
  );
  return rows.map((row) => kept.map((index) => row[index]));
}

/**
 * Stub `fetch` for one test. `answer` gives the data endpoint's rows, cut to the columns the request
 * asked for, an entry of `unavailable` (`industry`, `geography_la`, `geoinfo`) answers with a refusal,
 * and every request is returned.
 */
export function stubWorkforceUpstream(
  answer: (url: URL) => Answer,
  unavailable: readonly string[] = [],
): URL[] {
  const requests: URL[] = [];
  const labels = new Map(Object.entries(fixture.labels));
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    requests.push(url);
    const { pathname } = url;
    if (pathname.endsWith('/variables.json'))
      return Response.json({ variables: fixture.variables });
    if (pathname.endsWith('/geography.json')) return Response.json(fixture.geography);
    if (url.host === 'lehd.ces.census.gov') {
      const name = /label_(\w+)\.csv$/.exec(pathname)?.[1] ?? '';
      const body = labels.get(name);
      return body === undefined || unavailable.includes(name)
        ? new Response('<html>Not Found</html>', { status: 404 })
        : new Response(body);
    }
    if (pathname.endsWith('/geoinfo'))
      return unavailable.includes('geoinfo')
        ? new Response('error: unsupported', { status: 400 })
        : Response.json(fixture.counties);
    const response = answer(url);
    return response instanceof Response ? response : Response.json(asRequested(response, url));
  });
  return requests;
}

/** The requests that reached the workforce data endpoint. */
export const dataRequests = (requests: readonly URL[]) =>
  requests.filter((url) => url.pathname === '/data/timeseries/qwi/sa');
