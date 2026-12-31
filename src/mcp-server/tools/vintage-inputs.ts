/**
 * @fileoverview Reads the codes a call names as one vintage spells them. The Census renames a column
 * between vintages, so a call spanning several can name it once and have each vintage send its own.
 * @module mcp-server/tools/vintage-inputs
 */

import type { Vintage } from '@/mcp-server/tools/geoid-layout.js';
import type { CensusRequestContext } from '@/services/census-api/census-request.js';
import { formatYears } from '@/services/census-api/errors.js';
import { isWorkforceDataset } from '@/services/variable-cache/estimate-series.js';
import { getVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';
import { workforcePredicateHint } from '@/services/workforce/workforce-dimensions.js';

/** The codes a call names, normalized but in the caller's words, the same for every vintage. */
export interface CallerInputs {
  /** `normalizePredicates`' map. */
  predicates: Readonly<Record<string, string | string[]>>;
  /** Variable codes, uppercased. */
  variables: readonly string[];
}

/** The same codes as one vintage takes them, in the caller's order. */
export interface VintageInputs {
  /** Predicates holding a list of values. */
  listedPredicates: string[];
  predicates: Record<string, string | string[]>;
  /** Each code sent under another name: the caller's, then the vintage's. */
  renamed: ReadonlyMap<string, string>;
  variables: string[];
  /** Predicates set to `*`. */
  wildcards: string[];
}

/** The name a caller gives the industry column of any vintage, and `timeseries/bds`'s own. */
const INDUSTRY = 'NAICS';

/** An industry column under the name of one NAICS revision. */
const REVISION_COLUMN = /^NAICS\d{4}$/;

/**
 * Read a call's codes for one vintage. `NAICS` becomes the vintage's industry column, unless the
 * call also names that column or a revision's (`NAICS2017`), which leaves every name as given.
 * Predicate keys take the dataset's own spelling (`INDUSTRY` is `industry` on `timeseries/qwi/sa`).
 * Reads the cached variables.json, and only on that dataset or for a call that names `NAICS`.
 */
export async function readVintageInputs(
  given: CallerInputs,
  { dataset, year }: Vintage,
  ctx: CensusRequestContext,
): Promise<VintageInputs> {
  const renamed = new Map<string, string>();
  const named = [...Object.keys(given.predicates), ...given.variables];
  if (named.includes(INDUSTRY) && !named.some((code) => REVISION_COLUMN.test(code))) {
    const column = await getVariableCacheService().findIndustryColumn(dataset, year, ctx);
    if (column !== undefined && column !== INDUSTRY && !named.includes(column.toUpperCase()))
      renamed.set(INDUSTRY, column);
  }
  const asSent = (code: string) => renamed.get(code) ?? code;
  let predicates: VintageInputs['predicates'] = Object.create(null);
  for (const [code, value] of Object.entries(given.predicates)) predicates[asSent(code)] = value;
  // Every other dataset publishes its dimensions in uppercase, as the keys already are, so its
  // dictionary is left until the level has been checked.
  if (isWorkforceDataset(dataset))
    predicates = await getVariableCacheService().resolvePredicates(predicates, dataset, year, ctx);
  const codes = Object.keys(predicates);
  return {
    listedPredicates: codes.filter((code) => Array.isArray(predicates[code])),
    predicates,
    renamed,
    variables: given.variables.map(asSent),
    wildcards: codes.filter((code) => predicates[code] === '*'),
  };
}

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * Name the column each renamed code was read as, with the vintages that read it so, or `undefined`
 * when every vintage took the codes as given. `renames` is `VintageInputs.renamed` by year.
 */
export function describeRenamedInputs(
  renames: ReadonlyMap<number, ReadonlyMap<string, string>>,
): string | undefined {
  const readings = new Map<string, Map<string, number[]>>();
  for (const [year, renamed] of [...renames].sort(([a], [b]) => a - b)) {
    for (const [code, column] of renamed) {
      const columns = readings.get(code) ?? new Map<string, number[]>();
      columns.set(column, [...(columns.get(column) ?? []), year]);
      readings.set(code, columns);
    }
  }
  const sentences = [...readings].map(([code, columns]) => {
    const read = LIST.format(
      [...columns].map(([column, years]) => `${column} (${formatYears(years)})`),
    );
    const caution =
      code === INDUSTRY && columns.size > 1
        ? ' A code can cover different industries in different revisions.'
        : '';
    return `${code} was read as ${read}.${caution}`;
  });
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}

/**
 * The next step for predicate keys the vintage does not publish: on the Quarterly Workforce
 * Indicators the filters there are, and elsewhere, when one key is a `NAICS…` name, the column the
 * vintage filters industry by. `undefined` when none is, or the vintage has no such column.
 */
export async function unknownPredicateHint(
  unknown: readonly string[],
  { dataset, year }: Vintage,
  ctx: CensusRequestContext,
): Promise<string | undefined> {
  if (isWorkforceDataset(dataset)) return workforcePredicateHint(unknown);
  const others = unknown.filter((code) => !code.startsWith(INDUSTRY));
  if (others.length === unknown.length) return;
  const column = await getVariableCacheService().findIndustryColumn(dataset, year, ctx);
  if (column === undefined) return;
  return [
    `${dataset} (${year}) names its industry column ${column}.`,
    column === INDUSTRY
      ? 'Use that name.'
      : `Use that name, or ${INDUSTRY}, which reads as each year's own column when the call names no other NAICS column.`,
    ...(others.length > 0
      ? [
          `For ${LIST.format(others)}, call census_search_variables for the codes this dataset and year define.`,
        ]
      : []),
  ].join(' ');
}
