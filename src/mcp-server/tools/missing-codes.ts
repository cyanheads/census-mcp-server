/**
 * @fileoverview Answer one vintage of a multi-year query without the codes it does not publish, and
 * word what was left out.
 * @module mcp-server/tools/missing-codes
 */
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  type CensusRequestContext,
  isCensusCallDeadline,
} from '@/services/census-api/census-request.js';
import { FIND_CODES_HINT } from '@/services/census-api/errors.js';
import { isFileDataset } from '@/services/census-files/census-files.js';
import {
  describeMissingCodes,
  describeMissingTable,
  getVariableCacheService,
} from '@/services/variable-cache/variable-cache-service.js';

/** The codes, and the table named in `group`, that one vintage does not publish. */
export interface MissingCodes {
  codes: readonly string[];
  table?: string | undefined;
}

type PublishedAnswer<T> =
  | { status: 'answered'; answer: T; missing: string[] }
  /** The vintage publishes none of the codes, and no table went out beside them. */
  | { status: 'unpublished'; rejection: McpError };

/** The codes a `variable_not_found` names. */
function rejectedCodes(error: McpError): readonly string[] {
  return error.data?.reason === 'variable_not_found'
    ? ((error.data.missingCodes as string[] | undefined) ?? [])
    : [];
}

/**
 * Run `query` over `codes`, and again without the ones the vintage does not publish.
 *
 * A rejection is the trigger. The Census API names only the first unknown code of a request, so the
 * first rejection also drops every code in `unlisted`, the ones the vintage's dictionary lists
 * nowhere. A listed code rejected all the same is dropped by the rejection that names it, one per
 * request. A table the vintage lacks (`missingTable`) no longer returns the codes listed beside it,
 * so a request they push over the column limit drops the unlisted ones too.
 *
 * Any other failure of a request that had already left something out carries it in
 * `data.missingCodes`, so the caller can keep the other vintages beside this one.
 */
export async function queryPublishedCodes<T>(options: {
  codes: readonly string[];
  /** The vintage publishes the table in `group`, so a request without codes still has columns. */
  hasTable: boolean;
  missingTable?: string | undefined;
  unlisted: ReadonlySet<string>;
  signal: AbortSignal;
  query: (codes: string[]) => Promise<T>;
}): Promise<PublishedAnswer<T>> {
  const { codes, hasTable, missingTable, unlisted, signal, query } = options;
  const dropped = new Set<string>();
  for (;;) {
    const sent = codes.filter((code) => !dropped.has(code));
    const missing = codes.filter((code) => dropped.has(code));
    try {
      return { status: 'answered', answer: await query(sent), missing };
    } catch (error) {
      // A rejection that lands as the caller cancels is the cancellation, not a missing code.
      signal.throwIfAborted();
      if (!(error instanceof McpError)) throw error;
      const overLimit = missingTable !== undefined && error.data?.reason === 'too_many_variables';
      const rejected = sent.filter((code) =>
        overLimit ? unlisted.has(code) : rejectedCodes(error).includes(code),
      );
      if (rejected.length === 0) {
        const omitted = [...missing, ...(missingTable ? [`table ${missingTable}`] : [])];
        if (omitted.length === 0) throw error;
        throw new McpError(
          error.code,
          `${error.message} That request had left out what the vintage does not publish: ${omitted.join(', ')}.`,
          { ...error.data, missingCodes: missing },
          { cause: error },
        );
      }
      for (const code of [...rejected, ...unlisted]) dropped.add(code);
      if (!hasTable && codes.every((code) => dropped.has(code)))
        return { status: 'unpublished', rejection: error };
    }
  }
}

/**
 * The next step for codes and a table a vintage does not publish: the sibling dataset, release or
 * level that has them when one is known, or the search that finds a code.
 */
export async function describeMissingRecovery(
  { codes, table }: MissingCodes,
  scope: { dataset: string; year: number; level: string },
  ctx: CensusRequestContext,
): Promise<string> {
  const { dataset, year } = scope;
  const siblings = async (missing: readonly string[], kind: 'variables' | 'groups') => {
    try {
      return await getVariableCacheService().findSiblingDatasets(missing, dataset, year, ctx, kind);
    } catch (error) {
      // The lookup only adds to a miss already established, so a spent budget leaves it out.
      if (isCensusCallDeadline(error) && !ctx.signal.aborted) return new Map<string, string>();
      throw error;
    }
  };
  const steps: string[] = [];
  if (codes.length > 0)
    steps.push(
      describeMissingCodes(codes, await siblings(codes, 'variables'), {
        ...scope,
        search: isFileDataset(dataset)
          ? 'Use census_search_variables with this dataset and year to find published column names.'
          : FIND_CODES_HINT,
      }),
    );
  if (table)
    steps.push(
      describeMissingTable(table, dataset, (await siblings([table], 'groups')).get(table)),
    );
  return steps.join(' ');
}

/** The error of a vintage that publishes nothing requested, naming every code and the table. */
export async function unpublishedError(
  rejection: McpError,
  { codes, table }: MissingCodes,
  scope: { dataset: string; year: number; level: string },
  ctx: CensusRequestContext,
): Promise<McpError> {
  const where = `${scope.dataset} (${scope.year})`;
  const message = [
    rejectedCodes(rejection).length === codes.length
      ? rejection.message
      : `Variable codes not found in ${where}: ${codes.join(', ')}.`,
    ...(table ? [`Table ${table} not found in ${where}.`] : []),
  ].join(' ');
  return new McpError(
    rejection.code,
    message,
    {
      ...rejection.data,
      missingCodes: codes,
      ...(table && { group: table }),
      recovery: { hint: await describeMissingRecovery({ codes, table }, scope, ctx) },
    },
    { cause: rejection, ...(table && { literals: ['B01001', 'B01001_001E'] }) },
  );
}

/**
 * What the vintages that returned rows left out: each code in the order requested, then the table,
 * with the years that lack it, and those no returned vintage publishes (`unpublished`). A code reads
 * in the spelling of a year that publishes it (`CP03_2024to2019_062SS`).
 */
export function collectOmissions(
  returned: ReadonlyArray<{
    year: number;
    missing?: MissingCodes | undefined;
    variables: readonly string[];
  }>,
  requested: readonly string[],
): { omitted: Map<string, number[]>; unpublished: MissingCodes } {
  const spellings = new Map(
    returned.flatMap(({ variables }) => variables.map((code) => [code.toUpperCase(), code])),
  );
  const lacking = new Map<string, number[]>(requested.map((code) => [code, []]));
  const withoutTable: number[] = [];
  let table: string | undefined;
  for (const { year, missing } of returned) {
    for (const code of missing?.codes ?? []) {
      const key = code.toUpperCase();
      lacking.set(key, [...(lacking.get(key) ?? []), year]);
    }
    if (missing?.table) {
      table = missing.table;
      withoutTable.push(year);
    }
  }
  const omitted = new Map(
    [...lacking]
      .filter(([, years]) => years.length > 0)
      .map(([code, years]) => [spellings.get(code) ?? code, years]),
  );
  const codes = [...omitted].flatMap(([code, years]) =>
    years.length === returned.length ? [code] : [],
  );
  if (table) omitted.set(`table ${table}`, withoutTable);
  return {
    omitted,
    unpublished: { codes, table: withoutTable.length === returned.length ? table : undefined },
  };
}

/** What a multi-year query left out of the years that lack it, each named once with those years. */
export function describeOmissions(omitted: ReadonlyMap<string, readonly number[]>): string {
  const listed = [...omitted].map(([code, years]) => `${code} (${years.join(', ')})`);
  return `Not published in every year, so left out of those years' rows: ${listed.join('; ')}. An omitted code has no figure for that year, which is not zero.`;
}
