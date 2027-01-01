/**
 * @fileoverview Combine Census query results in vintage order without retaining off-page rows.
 * @module mcp-server/tools/query-vintages
 */
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { formatYears } from '@/services/census-api/errors.js';
import type { CensusDataRow } from '@/services/census-api/types.js';
import type { FileSource } from '@/services/census-files/file-source.js';
import { isIndicatorDataset } from '@/services/census-files/indicators.js';
import type { GeoidMember } from './geoid-layout.js';
import { collectOmissions, describeOmissions, type MissingCodes } from './missing-codes.js';
import { directVtdNotices, geographyFields, type VtdGap } from './ucgid-scope.js';
import { describeVintageChanges, type VintageMetadata } from './vintage-changes.js';

interface VintageResult extends Omit<VintageMetadata, 'year'> {
  level: string;
  /** What the query named and this vintage does not publish, left out of its rows. */
  missing?: MissingCodes | undefined;
  notices: string[];
  openScopes: string[];
  ordered: CensusDataRow[];
  rankable: boolean;
  sources?: FileSource[];
  vtd?: { gap: VtdGap | undefined };
  zctaScope?: { state: string; members: readonly GeoidMember[] };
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

/** A vintage that returned no rows while the others may have. */
interface Gap {
  error: McpError;
  year: number;
}

interface Recovery {
  hint: string | undefined;
  year: number;
}

/**
 * Whether one vintage's failure leaves the others standing. Besides the gap reasons, that is any
 * failure of a request sent without the codes the vintage rejected (`queryPublishedCodes`), which
 * alone already left the vintage out. A dataset-wide refusal of a predicate, code or table (file
 * datasets, no vintage year) cannot succeed in any year.
 */
function isGap({ data }: McpError) {
  const holdsForEveryYear =
    data?.reason === 'predicate_not_supported' || data?.reason === 'variable_not_found';
  if (holdsForEveryYear && data?.year === undefined) return false;
  return isGapReason(data?.reason) || data?.missingCodes !== undefined;
}

/**
 * What each year without rows answered. An indicator file spans decades that mostly fail alike, so
 * there one answer is given for all the years it holds for.
 */
function describeGaps(dataset: string, gaps: readonly Gap[]): string[] {
  if (!isIndicatorDataset(dataset))
    return gaps.map(({ year, error: { message } }) =>
      message.includes(`(${year})`) ? message : `${year}: ${message}`,
    );
  const alike = Map.groupBy(gaps, ({ year, error }) => error.message.replace(`(${year})`, '()'));
  return [...alike].map(([message, held]) =>
    message.replace('()', `(${formatYears(held.map(({ year }) => year))})`),
  );
}

/** The next step of a vintage that failed: its error's own, or the one declared for its reason. */
function gapRecovery(
  { year, error: { data } }: Gap,
  fallback?: Partial<Record<GapReason, string | undefined>>,
): Recovery {
  const declared = isGapReason(data?.reason) ? fallback?.[data.reason] : undefined;
  return { year, hint: (data?.recovery as { hint?: string } | undefined)?.hint || declared };
}

/**
 * Steps alike but for the "(2019)" naming their vintage are given once, under every year they apply
 * to.
 */
function groupRecoveries(hints: readonly Recovery[]) {
  const steps = new Map<string, number[]>();
  for (const { year, hint } of hints) {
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
async function* loadBatches<T>(
  vintages: number[],
  load: (year: number) => Promise<T>,
  signal: AbortSignal,
) {
  const concurrency = 3;
  for (let i = 0; i < vintages.length; i += concurrency) {
    signal.throwIfAborted();
    const batch = vintages.slice(i, i + concurrency);
    const results = await Promise.allSettled(batch.map((year) => load(year)));
    const entries = [];
    for (const [index, year] of batch.entries()) {
      const result = results[index];
      if (result) entries.push({ year, result });
    }
    yield entries;
  }
}

/** Only a change between a state and no parent can be a ZCTA gap. */
function zctaParentGap(error: unknown): 'parent_required' | 'parent_not_accepted' | undefined {
  if (!(error instanceof McpError)) return;
  const data = error.data;
  if (data?.geographyLevel !== 'zip code tabulation area') return;
  const stateOnly = (parents: unknown) =>
    Array.isArray(parents) && parents.length === 1 && parents[0] === 'state';
  if (
    data.reason === 'parent_required' &&
    !data.unacceptedParents &&
    stateOnly(data.missingParents)
  )
    return data.reason;
  if (
    data.reason === 'parent_not_accepted' &&
    Array.isArray(data.acceptedParents) &&
    data.acceptedParents.length === 0 &&
    stateOnly(data.unacceptedParents)
  )
    return data.reason;
  return;
}

type Load = (year: number, confirmedZctas?: string) => Promise<VintageResult>;

/**
 * Older vintages nest ZCTAs under state. Only their matched, explicitly requested codes can
 * cross into a parentless hierarchy. Check the full result before paging, then retry only the
 * metadata refusals in this batch. The refused years have spent no data request yet.
 */
async function* loadVintages(vintages: number[], load: Load, signal: AbortSignal) {
  const confirmed = new Set<string>();
  const scoped: number[] = [];
  let state: string | undefined;
  for await (const batch of loadBatches(vintages, load, signal)) {
    for (const { year, result } of batch) {
      if (result.status !== 'fulfilled' || !result.value.zctaScope) continue;
      const scope = result.value.zctaScope;
      const requested = new Set(scope.members.map(({ sent }) => sent));
      for (const { geographyFips, geographyGeoid } of result.value.ordered) {
        if (requested.has(geographyFips) && geographyGeoid === scope.state + geographyFips)
          confirmed.add(geographyFips);
      }
      state = scope.state;
      scoped.push(year);
    }
    if (confirmed.size > 0) {
      const retry = batch.filter(
        ({ result }) =>
          result.status === 'rejected' && zctaParentGap(result.reason) === 'parent_not_accepted',
      );
      if (retry.length) {
        signal.throwIfAborted();
        const codes = [...confirmed].join(',');
        const answers = await Promise.allSettled(retry.map(({ year }) => load(year, codes)));
        for (const [index, answer] of answers.entries()) {
          const entry = retry[index];
          if (!entry) continue;
          entry.result = answer;
          if (answer.status === 'fulfilled')
            answer.value.notices.push(
              `Queried without parent_fips for explicit ZCTAs returned under state ${state} in ${scoped.length === 1 ? formatYears(scoped) : `at least one of these years: ${formatYears(scoped)}`}. ZCTA boundaries can differ by year.`,
            );
        }
      }
    }
    yield* batch;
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
  /** The codes the query named one by one, uppercased, in the order it named them. */
  requested: readonly string[];
  gapRecoveries?: Record<GapReason, string | undefined>;
  /** The next step, in one vintage, for codes and a table that no returned vintage publishes. */
  missingRecovery: (year: number, missing: MissingCodes, level: string) => Promise<string>;
  load: Load;
}) {
  const { dataset, years, series, offset, limit, signal } = options;
  const page: Array<{ row: CensusDataRow; year: number }> = [];
  const notices: string[] = options.availability ? [options.availability] : [];
  const sources: FileSource[] = [];
  const labels: Record<string, string> = Object.create(null);
  const gaps: Gap[] = [];
  /** The vintages of a `years` query that returned rows, less the rows. */
  const returned: Array<VintageMetadata & Pick<VintageResult, 'missing'>> = [];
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
      if (!isGap(error) && !(options.vintages.length > 1 && zctaParentGap(error))) throw error;
      gaps.push({ year, error });
      continue;
    }
    signal.throwIfAborted();
    const result = outcome.value;
    if (years && !series) {
      const { concepts, group, labels, missing, variables } = result;
      returned.push({ year, concepts, group, labels, missing, variables });
    }
    // One indicator file holds every year, so it is cited once and not once a year.
    for (const source of result.sources ?? [])
      if (!sources.some(({ url }) => url === source.url)) sources.push(source);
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
  notices.push(...describeGaps(dataset, gaps));
  if (newest === undefined) {
    const invalidScope = gaps.find(({ error }) => zctaParentGap(error));
    if (invalidScope) {
      const { error } = invalidScope;
      if (
        zctaParentGap(error) === 'parent_not_accepted' &&
        gaps.some((gap) => gap.error.data?.reason === 'no_data')
      ) {
        const hint =
          'Check the ZCTA codes in geography_fips against the state in parent_fips for the years that accept a state. Only explicit codes confirmed there can carry over to years without a state parent.';
        throw new McpError(
          error.code,
          notices.join(' '),
          { ...error.data, recovery: { hint } },
          { cause: error },
        );
      }
      throw error;
    }
    // A request that got no answer can succeed on a retry, which the other gaps cannot.
    const first = (gaps.find(({ error }) => !isGapReason(error.data?.reason)) ?? gaps[0])?.error;
    if (!first) throw new Error('Expected a vintage result or a typed Census error.');
    if (gaps.length === 1 && !options.availability) throw first;
    const hint = groupRecoveries(gaps.map((gap) => gapRecovery(gap, options.gapRecoveries))).join(
      ' ',
    );
    const literals = [...new Set(gaps.flatMap(({ error }) => error.literals ?? []))];
    throw new McpError(
      first.code,
      notices.join(' '),
      { ...first.data, ...(hint && { recovery: { hint } }) },
      { cause: first, ...(literals.length > 0 && { literals }) },
    );
  }
  const recoveries = gaps.map((gap) =>
    zctaParentGap(gap.error) === 'parent_not_accepted'
      ? {
          year: gap.year,
          hint: 'To compare only ZCTAs in that state, pass explicit ZCTA codes in geography_fips with a concrete parent_fips. Dropping the parent for "*" would list the whole country.',
        }
      : gapRecovery(gap, options.gapRecoveries),
  );
  const { omitted, unpublished } = collectOmissions(returned, options.requested);
  if (omitted.size > 0) notices.push(describeOmissions(omitted));
  if (unpublished.codes.length > 0 || unpublished.table) {
    const vintagesReturned = returned.map(({ year }) => year);
    const recover = (year: number) => options.missingRecovery(year, unpublished, level);
    for await (const batch of loadBatches(vintagesReturned, recover, signal)) {
      for (const { year, result } of batch) {
        if (result.status === 'rejected') throw result.reason;
        recoveries.push({ year, hint: result.value });
      }
    }
  }
  notices.push(...groupRecoveries(recoveries));
  notices.push(...groupVintageNotices(vintageNotices));
  const changes = describeVintageChanges(returned, dataset);
  notices.push(...changes.notices);
  return {
    page,
    sources,
    year: newest,
    notices,
    labels,
    labelsByYear: changes.labels,
    conceptsByYear: changes.concepts,
    totalCount,
    level,
    openScopes,
    rankable,
  };
}
