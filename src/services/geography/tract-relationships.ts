/**
 * @fileoverview Census Bureau 2020 tract relationship files, partitioned by the 2020 state.
 * @module services/geography/tract-relationships
 */
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, type RequestContext } from '@cyanheads/mcp-ts-core/utils';
import { CONNECTICUT } from '@/mcp-server/tools/boundary-vintage.js';
import {
  type CensusRequestContext,
  readCensusText,
  withCensusRetry,
} from '@/services/census-api/census-request.js';
import { BORDER_FILES } from './tract-border-files.js';

/** Shares of land area. A water-only tract has no defined percentage. */
export interface TractMatch {
  geoid: string;
  percent_of_that_tract: number | null;
  percent_of_this_tract: number | null;
}

type Index = Map<string, TractMatch[]>;
interface StateFile {
  earlier: Index;
  later: Index;
  regions: Map<string, string | null>;
}

function share(part: number, land: number) {
  return land === 0 ? null : Math.round((1000 * part) / land) / 10;
}

function add(index: Index, id: string, piece: TractMatch) {
  const pieces = index.get(id);
  if (pieces) pieces.push(piece);
  else index.set(id, [piece]);
}

/** Reject an incomplete file rather than presenting a partial split as the full match. */
function parseState(text: string, state: string): StateFile | undefined {
  const [header, ...lines] = text.trim().split(/\r?\n/);
  if (!header || !lines.length) return;
  const columns = header.split('|');
  const oldId = columns.indexOf('GEOID_TRACT_10');
  const newId = columns.indexOf('GEOID_TRACT_20');
  const oldLand = columns.indexOf('AREALAND_TRACT_10');
  const newLand = columns.indexOf('AREALAND_TRACT_20');
  const part = columns.indexOf('AREALAND_PART');
  if ([oldId, newId, oldLand, newLand, part].includes(-1)) return;
  const earlier: Index = new Map();
  const later: Index = new Map();
  const regions = new Map<string, string | null>();
  for (const line of lines) {
    const fields = line.split('|');
    const from = fields[oldId];
    const to = fields[newId];
    const land10 = fields[oldLand];
    const land20 = fields[newLand];
    const piece = fields[part];
    if (
      !from ||
      !to ||
      !/^\d{11}$/.test(from) ||
      !/^\d{11}$/.test(to) ||
      !to.startsWith(state) ||
      ![land10, land20, piece].every(
        (x) => x !== undefined && /^\d+$/.test(x) && Number.isSafeInteger(Number(x)),
      )
    )
      return;
    const first = share(Number(piece), Number(land10));
    const second = share(Number(piece), Number(land20));
    add(earlier, from, { geoid: to, percent_of_this_tract: first, percent_of_that_tract: second });
    add(later, to, { geoid: from, percent_of_this_tract: second, percent_of_that_tract: first });
    if (state === CONNECTICUT) {
      const suffix = to.slice(5);
      const known = regions.get(suffix);
      regions.set(suffix, known === undefined || known === to ? to : null);
    }
  }
  return { earlier, later, regions };
}

// A fixed Census release, with at most one entry per two-digit state.
const states = new Map<string, StateFile>();

async function stateFile(state: string, ctx: CensusRequestContext, expiresAtMs: number) {
  const cached = states.get(state);
  if (cached) return cached;
  const deadlineMs = expiresAtMs - Date.now();
  if (deadlineMs <= 0) return;
  const url = `https://www2.census.gov/geo/docs/maps-data/data/rel2020/tract/tab20_tract20_tract10_st${state}.txt`;
  try {
    const file = await withCensusRetry(
      async ({ signal, remainingMs }) => {
        const response = await fetchWithTimeout(
          url,
          remainingMs,
          ctx as unknown as RequestContext,
          { signal },
        );
        return parseState(await readCensusText(response, ctx), state);
      },
      {
        operation: 'tractRelationships',
        signal: ctx.signal,
        deadlineMs,
        context: ctx as unknown as RequestContext,
      },
      ctx,
      { dataset: 'tract relationships', year: 2020 },
    );
    if (file) states.set(state, file);
    return file;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    return;
  }
}

type MatchResult = { pieces: TractMatch[] } | { gap: string; perTract: boolean };

/** One tract-match failure recorded for notice summarization. */
export interface TractMatchGap {
  gap: string;
  geoid: string;
  perTract: boolean;
  year?: number;
}

const NAMED_TRACT_GAP_LIMIT = 10;
const TRACT_LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Summarize tract-match gaps as one sentence per year and reason, counting unique affected
 * tracts and naming GEOIDs only when the reason is specific to those tracts.
 */
export function describeTractMatchGaps(
  entries: readonly TractMatchGap[],
  { paged = false }: { paged?: boolean } = {},
): string[] {
  const groups = new Map<
    string,
    { year: number | undefined; gap: string; perTract: boolean; geoids: Set<string> }
  >();
  for (const entry of entries) {
    const key = `${entry.year ?? ''}\0${entry.perTract ? '1' : '0'}\0${entry.gap}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        year: entry.year,
        gap: entry.gap,
        perTract: entry.perTract,
        geoids: new Set(),
      };
      groups.set(key, group);
    }
    group.geoids.add(entry.geoid);
  }
  const sentences: string[] = [];
  for (const { year, gap, perTract, geoids } of groups.values()) {
    const count = geoids.size;
    const scope = `${count.toLocaleString('en-US')} ${count === 1 ? 'tract' : 'tracts'}${paged ? ' on this page' : ''}${year === undefined ? '' : ` in ${year}`}`;
    if (!perTract) {
      sentences.push(`Tract match unavailable for ${scope} (${gap}).`);
      continue;
    }
    const all = [...geoids];
    const shown = all.slice(0, NAMED_TRACT_GAP_LIMIT);
    const extra = all.length - shown.length;
    const named =
      extra > 0
        ? `${shown.join(', ')}, and ${extra.toLocaleString('en-US')} more`
        : TRACT_LIST.format(shown);
    sentences.push(`Tract match unavailable for ${scope} — ${named} (${gap}).`);
  }
  return sentences;
}

/** Share one optional lookup budget and one attempt per file across the call's vintages. */
export function tractLookup(ctx: CensusRequestContext) {
  let expiresAtMs: number | undefined;
  const requests = new Map<string, Promise<StateFile | undefined>>();
  function load(state: string) {
    const existing = requests.get(state);
    if (existing) return existing;
    expiresAtMs ??= Math.min(ctx.censusBudget?.expiresAtMs ?? Infinity, Date.now() + 6000);
    const request = stateFile(state, ctx, expiresAtMs);
    requests.set(state, request);
    return request;
  }
  return async (geoid: string, year: number): Promise<MatchResult> => {
    ctx.signal.throwIfAborted();
    if (year < 2010) return { gap: 'requires a 2010 or 2020 tract GEOID', perTract: false };
    if (!/^\d{11}$/.test(geoid))
      return { gap: 'requires a 2010 or 2020 tract GEOID', perTract: true };
    const state = geoid.slice(0, 2);
    const pieces: TractMatch[] = [];
    const files = year < 2020 ? [state, ...(BORDER_FILES.get(geoid) ?? [])] : [state];
    for (const id of files) {
      const file = await load(id);
      ctx.signal.throwIfAborted();
      if (!file)
        return { gap: `Census relationship file for state ${id} unavailable`, perTract: false };
      const region = state === CONNECTICUT && year >= 2022 && /^1[1-9]0$/.test(geoid.slice(2, 5));
      const code = region ? file.regions.get(geoid.slice(5)) : geoid;
      if (code === null)
        return { gap: 'tract code is ambiguous across Connecticut counties', perTract: true };
      if (code) pieces.push(...((year < 2020 ? file.earlier : file.later).get(code) ?? []));
    }
    if (!pieces.length)
      return { gap: 'no identified tract in the Census relationship file', perTract: true };
    pieces.sort(
      (a, b) =>
        (b.percent_of_this_tract ?? 0) - (a.percent_of_this_tract ?? 0) ||
        a.geoid.localeCompare(b.geoid),
    );
    return { pieces: pieces.map((piece) => ({ ...piece })) };
  };
}
