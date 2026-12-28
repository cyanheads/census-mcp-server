/**
 * @fileoverview Combine Census query results in vintage order without retaining off-page rows.
 * @module mcp-server/tools/query-vintages
 */
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { CensusDataRow } from '@/services/census-api/types.js';
import { directVtdNotices, geographyFields, type VtdGap } from './ucgid-scope.js';

interface VintageResult {
  labels: Record<string, string>;
  level: string;
  notices: string[];
  openScopes: string[];
  ordered: CensusDataRow[];
  rankable: boolean;
  vtd?: { gap: VtdGap | undefined };
}

function labelKey(label: string) {
  const parts = label
    .toLowerCase()
    .replace(/\b\d{4}(?= inflation-adjusted dollars\b)/g, 'YEAR')
    .split('!!')
    .map((part) => part.trim().replace(/:$/, ''));
  return JSON.stringify(parts.sort());
}

/** Compare published labels, including those outside the requested page. */
function labelChanges(history: Map<string, Record<string, string>>) {
  const changed: Record<string, Record<string, string>> = Object.create(null);
  const descriptions: string[] = [];
  for (const [code, entries] of history) {
    if (new Set(Object.values(entries).map(labelKey)).size < 2) continue;
    changed[code] = entries;
    descriptions.push(`${code} (${Object.keys(entries).join(', ')})`);
  }
  if (!descriptions.length) return;
  return {
    changed,
    notice: `Labels differ by year for ${descriptions.join('; ')}. Check variable_labels_by_year before comparing estimates. A label change alone does not establish a change in meaning.`,
  };
}

const GAPS = new Set([
  'variable_not_found',
  'no_data',
  'geography_not_supported',
  'ucgid_not_supported',
]);

/** Limit live dictionaries and row sets while overlapping Census network waits. */
async function* loadVintages(
  vintages: number[],
  load: (year: number) => Promise<VintageResult>,
  signal: AbortSignal,
) {
  const concurrency = 3;
  for (let i = 0; i < vintages.length; i += concurrency) {
    signal.throwIfAborted();
    const batch = vintages.slice(i, i + concurrency);
    const results = await Promise.allSettled(batch.map(load));
    for (const [index, year] of batch.entries()) {
      const result = results[index];
      if (result) yield { year, result };
    }
  }
}

/** Each call loads one vintage, or all requested estimate years from a single timeseries endpoint. */
export async function queryVintages(options: {
  vintages: number[];
  availability: string | undefined;
  years: number[] | undefined;
  series: boolean;
  offset: number;
  limit: number;
  signal: AbortSignal;
  load: (year: number) => Promise<VintageResult>;
}) {
  const { years, series, offset, limit, signal } = options;
  const page: Array<{ row: CensusDataRow; year: number }> = [];
  const notices: string[] = options.availability ? [options.availability] : [];
  const labels: Record<string, string> = Object.create(null);
  const history = new Map<string, Record<string, string>>();
  const gaps: McpError[] = [];
  let totalCount = 0;
  let newest: number | undefined;
  let openScopes: string[] = [];
  let rankable = false;
  let level = '';
  for await (const { year, result: outcome } of loadVintages(
    options.vintages,
    options.load,
    signal,
  )) {
    if (outcome.status === 'rejected') {
      const error: unknown = outcome.reason;
      if (signal.aborted) throw error;
      if (!years || !(error instanceof McpError) || !GAPS.has(String(error.data?.reason)))
        throw error;
      gaps.push(error);
      notices.push(
        error.message.includes(`(${year})`) ? error.message : `${year}: ${error.message}`,
      );
      continue;
    }
    signal.throwIfAborted();
    const result = outcome.value;
    const { ordered } = result;
    level = result.level;
    openScopes = result.openScopes;
    rankable = result.rankable && !years;
    const rowYear = (row: CensusDataRow) =>
      series && years ? Number(row.record?.YEAR?.code) : year;
    if (series && years) {
      const requested = new Set(years);
      if (ordered.some((row) => !requested.has(rowYear(row))))
        throw serviceUnavailable('Census returned an estimate without a matching YEAR.', {
          reason: 'upstream_error',
          retryable: false,
          recovery: { hint: 'Try one estimate year at a time.' },
        });
      ordered.sort((a, b) => rowYear(a) - rowYear(b));
    }
    const last = ordered.at(-1);
    if (last) newest = rowYear(last);
    for (const [code, label] of Object.entries(result.labels)) {
      labels[code] = label;
      if (years && !series) {
        const entries: Record<string, string> = history.get(code) ?? Object.create(null);
        entries[year] = label;
        history.set(code, entries);
      }
    }
    const start = Math.max(0, offset - totalCount);
    const slice = ordered.slice(start, start + limit - page.length);
    for (const row of slice) page.push({ row, year: rowYear(row) });
    totalCount += ordered.length;
    if (result.vtd)
      result.notices.push(...directVtdNotices(slice.map(geographyFields), result.vtd.gap));
    if (result.notices.length) {
      const notice = result.notices.join(' ');
      notices.push(years && !series ? `${year}: ${notice}` : notice);
    }
  }
  if (newest === undefined) {
    const [first] = gaps;
    if (!first) throw new Error('Expected a vintage result or a typed Census error.');
    if (gaps.length === 1 && !options.availability) throw first;
    throw new McpError(first.code, notices.join(' '), first.data, {
      cause: first,
      ...(first.literals && { literals: first.literals }),
    });
  }
  const changes = labelChanges(history);
  if (changes) notices.push(changes.notice);
  return {
    page,
    year: newest,
    notices,
    labels,
    changes: changes?.changed,
    totalCount,
    level,
    openScopes,
    rankable,
  };
}
