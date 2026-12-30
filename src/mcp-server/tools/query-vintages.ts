/**
 * @fileoverview Combine Census query results in vintage order without retaining off-page rows.
 * @module mcp-server/tools/query-vintages
 */
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { formatYears } from '@/services/census-api/errors.js';
import type { CensusDataRow } from '@/services/census-api/types.js';
import type { FileSource } from '@/services/census-files/file-source.js';
import type { CensusGroup } from '@/services/variable-cache/types.js';
import { directVtdNotices, geographyFields, type VtdGap } from './ucgid-scope.js';

interface VintageResult {
  /** Published table title of each code in `variables`, and of `group` under its table ID. */
  concepts: Record<string, string>;
  /** Table the query requested whole. */
  group?: CensusGroup;
  /** Published label of every column the rows key. */
  labels: Record<string, string>;
  level: string;
  notices: string[];
  openScopes: string[];
  ordered: CensusDataRow[];
  rankable: boolean;
  sources?: FileSource[];
  /** Codes the query named one by one, in the dataset's spelling. */
  variables: readonly string[];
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

/** Normalize table titles for comparison across vintages (linear in input length). */
export function conceptKey(concept: string) {
  return concept
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ ?\[\d+\]$/, '')
    .replace(/\b\d{4}(?= inflation-adjusted dollars\b)/g, 'year')
    .replace(/: ?\d{4}(?:-\d{4})?$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Metadata that differs between vintages, including those outside the requested page. */
function changedEntries(
  history: Map<string, Record<string, string>>,
  keyOf: (value: string) => string,
) {
  const changed: Record<string, Record<string, string>> = Object.create(null);
  for (const [code, entries] of history)
    if (new Set(Object.values(entries).map(keyOf)).size > 1) changed[code] = entries;
  return Object.keys(changed).length > 0 ? changed : undefined;
}

/** Most relabelled columns of a requested table the notice names; past it they are counted. */
const NAMED_COLUMNS = 10;

/**
 * Name each changed code with its years. Once more than `NAMED_COLUMNS` columns of `counted`
 * changed, name only the codes it marks as requested, then count the table's columns.
 */
function listChanges(
  changed: Record<string, Record<string, string>>,
  counted?: { columns: ReadonlySet<string>; id: string; requested: ReadonlySet<string> },
) {
  const named = ([code, entries]: [string, Record<string, string>]) =>
    `${code} (${Object.keys(entries).join(', ')})`;
  const all = Object.entries(changed);
  const inTable = all.filter(([code]) => counted?.columns.has(code));
  if (!counted || inTable.length <= NAMED_COLUMNS) return all.map(named).join('; ');
  // Counted per set of years, since a table can add or drop columns between vintages.
  const byYears = Map.groupBy(inTable, ([, entries]) => Object.keys(entries).join(', '));
  return [
    ...all.filter(([code]) => counted.requested.has(code)).map(named),
    ...[...byYears].map(
      ([years, { length }]) =>
        `${length.toLocaleString('en-US')} ${length === 1 ? 'column' : 'columns'} of ${counted.id} (${years})`,
    ),
  ].join('; ');
}

function recordHistory(
  history: Map<string, Record<string, string>>,
  year: number,
  values: Record<string, string>,
) {
  for (const [code, value] of Object.entries(values)) {
    const entries: Record<string, string> = history.get(code) ?? Object.create(null);
    entries[year] = value;
    history.set(code, entries);
  }
}

const GAP_REASONS = [
  'variable_not_found',
  'predicate_not_supported',
  'no_data',
  'geography_not_supported',
  'ucgid_not_supported',
] as const;

/** Error reasons treated as per-vintage gaps when querying multiple years. */
export type GapReason = (typeof GAP_REASONS)[number];

const GAPS = new Set<string>(GAP_REASONS);

function isGapReason(value: unknown): value is GapReason {
  return typeof value === 'string' && GAPS.has(value);
}

/**
 * The next step of each vintage that failed. Steps alike but for the "(2019)" naming their vintage
 * are given once, under every year they apply to.
 */
function gapRecoveries(
  gaps: ReadonlyArray<{ year: number; reason: GapReason; error: McpError }>,
  fallback?: Partial<Record<GapReason, string | undefined>>,
) {
  const steps = new Map<string, number[]>();
  for (const { year, reason, error } of gaps) {
    const hint =
      (error.data?.recovery as { hint?: string } | undefined)?.hint || fallback?.[reason];
    if (!hint) continue;
    const step = hint.replaceAll(` (${year})`, '');
    steps.set(step, [...(steps.get(step) ?? []), year]);
  }
  return [...steps].map(([step, years]) => `For ${formatYears(years)}: ${step}`);
}

/**
 * Collapse per-vintage notices that differ only by `<dataset> (<year>)` into one entry per shared
 * year set, preserving first-seen order of both notices and year groups.
 */
function groupVintageNotices(perNotice: ReadonlyMap<string, number[]>) {
  return [...Map.groupBy(perNotice, ([, entryYears]) => formatYears(entryYears))].map(
    ([label, items]) => `${label}: ${items.map(([text]) => text).join(' ')}`,
  );
}

/** Bound concurrent downloads and live row sets independently of the shared dictionary cache. */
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
  dataset: string;
  vintages: number[];
  availability: string | undefined;
  years: number[] | undefined;
  series: boolean;
  offset: number;
  limit: number;
  signal: AbortSignal;
  gapRecoveries?: Record<GapReason, string | undefined>;
  load: (year: number) => Promise<VintageResult>;
}) {
  const { dataset, years, series, offset, limit, signal } = options;
  const page: Array<{ row: CensusDataRow; year: number }> = [];
  const notices: string[] = options.availability ? [options.availability] : [];
  const sources: FileSource[] = [];
  const labels: Record<string, string> = Object.create(null);
  const history = new Map<string, Record<string, string>>();
  const conceptHistory = new Map<string, Record<string, string>>();
  let table: { columns: Set<string>; id: string; requested: Set<string> } | undefined;
  const gaps: Array<{ year: number; reason: GapReason; error: McpError }> = [];
  const vintageNotices = new Map<string, number[]>();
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
      if (signal.aborted || !years || !(error instanceof McpError)) throw error;
      const reason = error.data?.reason;
      // A dataset-wide predicate refusal (file datasets, no vintage year) cannot succeed in any year.
      if (
        !isGapReason(reason) ||
        (reason === 'predicate_not_supported' && error.data?.year === undefined)
      )
        throw error;
      gaps.push({ year, reason, error });
      notices.push(
        error.message.includes(`(${year})`) ? error.message : `${year}: ${error.message}`,
      );
      continue;
    }
    signal.throwIfAborted();
    const result = outcome.value;
    if (result.sources) sources.push(...result.sources);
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
    Object.assign(labels, result.labels);
    if (years && !series) {
      recordHistory(history, year, result.labels);
      recordHistory(conceptHistory, year, result.concepts);
      if (result.group) {
        table ??= { columns: new Set(), id: result.group.id, requested: new Set() };
        for (const code of result.group.columns) table.columns.add(code);
        for (const code of result.variables) table.requested.add(code);
      }
    }
    const start = Math.max(0, offset - totalCount);
    const slice = ordered.slice(start, start + limit - page.length);
    for (const row of slice) page.push({ row, year: rowYear(row) });
    totalCount += ordered.length;
    if (result.vtd)
      result.notices.push(...directVtdNotices(slice.map(geographyFields), result.vtd.gap));
    if (result.notices.length) {
      if (years && !series) {
        const vintageStamp = `${dataset} (${year})`;
        for (const text of result.notices) {
          const normalized = text.replaceAll(vintageStamp, dataset);
          const seen = vintageNotices.get(normalized);
          if (!seen) vintageNotices.set(normalized, [year]);
          else if (seen.at(-1) !== year) seen.push(year);
        }
      } else {
        notices.push(result.notices.join(' '));
      }
    }
  }
  if (newest === undefined) {
    const first = gaps[0]?.error;
    if (!first) throw new Error('Expected a vintage result or a typed Census error.');
    if (gaps.length === 1 && !options.availability) throw first;
    const hint = gapRecoveries(gaps, options.gapRecoveries).join(' ');
    const literals = [...new Set(gaps.flatMap(({ error }) => error.literals ?? []))];
    throw new McpError(
      first.code,
      notices.join(' '),
      { ...first.data, ...(hint && { recovery: { hint } }) },
      { cause: first, ...(literals.length > 0 && { literals }) },
    );
  }
  notices.push(...gapRecoveries(gaps, options.gapRecoveries));
  notices.push(...groupVintageNotices(vintageNotices));
  const changes = changedEntries(history, labelKey);
  if (changes)
    notices.push(
      `Labels differ by year for ${listChanges(changes, table)}. Check variable_labels_by_year before comparing estimates. A label change alone does not establish a change in meaning.`,
    );
  const concepts = changedEntries(conceptHistory, conceptKey);
  if (concepts)
    notices.push(
      `Table titles differ by year for ${listChanges(concepts)}. Check variable_concepts_by_year before comparing estimates. A title difference alone does not establish a change in meaning.`,
    );
  return {
    page,
    sources,
    year: newest,
    notices,
    labels,
    changes,
    concepts,
    totalCount,
    level,
    openScopes,
    rankable,
  };
}
