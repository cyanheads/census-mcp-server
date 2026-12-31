/**
 * @fileoverview Tool to search Census Bureau variables by code, or by keyword across labels and
 * concepts.
 * @module mcp-server/tools/definitions/census-search-variables
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { countLimit } from '@/mcp-server/tools/count-limit.js';
import { renderNotice } from '@/mcp-server/tools/notice-trailer.js';
import type { CensusVariable } from '@/services/variable-cache/types.js';
import {
  type CodeMiss,
  defaultYearOf,
  describeSiblingHolders,
  getVariableCacheService,
  type LabelsOnly,
  resolveDataset,
} from '@/services/variable-cache/variable-cache-service.js';

/**
 * Variables per page: about 1 MB a surface at the cap (acs/acs5 "income" at 3,000 variables), the
 * size the data tools reach with their widest variables list.
 */
const LIMIT = countLimit({
  tool: 'census_search_variables',
  default: 20,
  cap: 3_000,
  unit: ['variable', 'variables'],
  describe: (bounds) =>
    `Variables per page. ${bounds} Follow nextOffset to continue the same search.`,
});

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/** The empty-result notice for a query shaped like a code, by why it matched nothing. */
function codeMissNotice(
  query: string,
  miss: CodeMiss,
  scope: { dataset: string; year: number },
): string {
  const where = `${scope.dataset} (${scope.year})`;
  switch (miss.kind) {
    case 'attribute':
      return `${miss.code} is an attribute column of ${where} — an annotation, flag, label, or significance column published beside a variable, which search does not list. Call census_get_variable with ${miss.code} for its label and the variable it belongs to.`;
    case 'sibling':
      return `No variables matched "${query}" in ${where}. ${describeSiblingHolders(new Map([[miss.code, miss.sibling]]))}`;
    case 'absent':
      return `No variable or table in ${where} has the code "${miss.code}", and no label or concept contains it. Codes differ by dataset and vintage: check the code and year, or search with words from the variable's label.`;
  }
}

/**
 * The notice sentence for a dictionary that gives no variable a concept of its own, naming the
 * nearest vintage measured to give its variables concepts when the service recorded one.
 */
function labelsOnlyNotice(
  labelsOnly: LabelsOnly,
  scope: { dataset: string; year: number },
): string {
  const { conceptYear } = labelsOnly;
  const elsewhere =
    conceptYear === undefined
      ? ''
      : ` ${scope.dataset} (${conceptYear}) does: search it with year: ${conceptYear} to match concepts too — codes can differ between vintages.`;
  return `${scope.dataset} (${scope.year}) gives no variable a concept of its own, so keywords match variable labels alone.${elsewhere}`;
}

/**
 * Where a keyword that names a category can match instead ("women" on abscs, "restaurants" on cbp):
 * a category is a code of a filter dimension, so no variable's label holds it.
 */
function describeCategories(
  dimensions: ReadonlyArray<Pick<CensusVariable, 'code' | 'label'>>,
  scope: { dataset: string; year: number },
): string {
  if (dimensions.length === 0) return '';
  const named = LIST.format(dimensions.map(({ code, label }) => `${code} (${label})`));
  return ` A category is a code of a filter dimension rather than a variable: ${scope.dataset} (${scope.year}) filters on ${named}, and census_list_predicate_values lists the codes of each.`;
}

export const censusSearchVariables = tool('census_search_variables', {
  title: 'Search Census Variables',
  description:
    'Search Census variables by keyword across variable labels and concept groups, or look one up by its code. Returns variable codes with human-readable labels — use this to go from a concept like "median household income" to the variable code B19013_001E needed for data queries. A query that is one variable or table code, such as B19013_001E or B19013, returns that variable or the table\'s variables, in code order, ahead of any keyword matches; a code the dataset does not publish gets a notice naming the dataset that does, when one is confirmed. To retrieve every column of a table, pass its ID to census_query_data as group rather than listing its codes. On ACS datasets it returns both estimate (E suffix) and margin-of-error (M suffix) codes so you can request both; the ACS comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile) and the data-quality tables (B98, B99) publish no margins of error. SAIPE and SAHIE list margins as separate _MOE variables where available, and the eits/* surveys (all but eits/bfs) list sampling errors as variables of their own. Also use it to find the predicate codes a dataset filters on, such as NAICS2017 in cbp. Adding a word narrows the results, since every word must match. Use offset to continue the same search beyond limit; nextOffset names the next page.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Matching variables to skip in the existing rank order (default: 0). Keep query, dataset, year and limit unchanged when following nextOffset.',
      ),
    query: z
      .string()
      .describe(
        'Keywords to search (e.g., "median household income", "poverty", "bachelor\'s degree"), or one variable or table code (e.g., "B19013_001E", "B19013"). Each word must match a whole word of the label or of the concept, ignoring case and punctuation, so "rate" does not match "separated". Singular, plural, and possessive forms of a word match one another — "household" finds "households", "bachelors degree" finds "Bachelor\'s degree" — except "means", "states", "news", and "Laos", which never match "mean", "state", "new", and "Lao"; a variable holding the word as typed ranks ahead of one matched only through another form of it, so "securities" leads with securities rows ahead of Social Security. A column shared across tables, such as GEO_ID, is matched on its label only, and a margin of error on its estimate\'s label. When no variable contains every word, the results are the variables containing the most words, and the notice says how many that was. A single token that equals a variable code or a table ID, ignoring case and any quotes or punctuation around it, returns those variables first; that table ID is also what census_query_data takes as group to retrieve the whole table. A token with no digit or underscore, such as "state", is read as a code when no keyword matched; ahead of keyword matches only when typed in the code\'s own uppercase ("STATE").',
      ),
    dataset: z
      .string()
      .optional()
      .describe(
        'Dataset to search within (default: "acs/acs5"). Use census_list_datasets to discover options. Case is ignored, and a two-part code can be given by its last part alone — "acs5" is acs/acs5, "pl" is dec/pl. Three-part codes such as acs/acs5/profile must be given in full. The response echoes the resolved code, and the default year is that dataset\'s latest.',
      ),
    year: z
      .number()
      .optional()
      .describe(
        'Vintage or estimate year to search (default: latest available for the dataset). Use year 2025 for pep/components county and metro/micro columns. An eits/* dataset has the same variables in every year.',
      ),
    limit: LIMIT.schema,
  }),
  // The name census_list_datasets returns the code under, and a common name for a search term.
  inputAliases: { dataset_id: 'dataset', keyword: 'query' },
  output: z.object({
    variables: z
      .array(
        z
          .object({
            variable_code: z
              .string()
              .describe('Variable code to pass to census_query_data (e.g., "B19013_001E").'),
            label: z
              .string()
              .describe('Human-readable variable label from the Census data dictionary.'),
            concept: z
              .string()
              .optional()
              .describe(
                'Concept of the table the variable belongs to (e.g., "Median Household Income in the Past 12 Months"). Absent for a column shared across tables, such as GEO_ID, whose concept joins every table it appears in, and for a column the dataset publishes no concept for, such as STATE. On eits/*, whose files publish none, a topic this server assigns, such as "Housing starts".',
              ),
            predicate_type: z
              .string()
              .describe('Data type of the variable (e.g., "int", "string", "float").'),
            estimate_code: z
              .string()
              .optional()
              .describe(
                'Corresponding estimate variable code when this is a margin-of-error variable. ACS datasets only, apart from the comparison profiles — request published _MOE columns separately on SAIPE and SAHIE.',
              ),
            moe_code: z
              .string()
              .optional()
              .describe(
                'Corresponding margin-of-error variable code when this is an estimate variable. Request both estimate and MOE in census_query_data for complete data. ACS datasets only, apart from the comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile) and the data-quality tables (B98, B99) — there and on other families an E-final code has no margin-of-error sibling, so the field is absent.',
              ),
          })
          .describe('A single matching Census variable entry.'),
      )
      .describe(
        "Matching variables, best first: the variable whose code equals the query, or every variable of the table whose ID equals it, in code order; then the keyword matches, fewest words matched only through another form than the one typed first, and among those a variable whose label's last !!-separated segment or whose whole concept equals the query, then the query as a phrase in both label and concept, in the label only, in the concept only, then every word present but not as a phrase; ties go to fewer !! segments in the label, then a table other than an ACS Puerto Rico–only table (ID ending in PR, such as B05012PR) or a B99 allocation table, which counts imputed answers, and a timeseries/qwi/sa measure ahead of its status flag, then a shorter concept, then the code, which puts an E estimate before its M margin of error. A query naming one of those tables, such as nativity in puerto rico, still returns it first. On ACS datasets, codes ending in E are estimates and M are their margins of error, except on the comparison profiles and the data-quality tables (B98, B99), which publish no M codes; on other datasets the suffix carries no such meaning.",
      ),
  }),

  enrichment: {
    effectiveQuery: z.string().describe('Query as the server parsed it.'),
    dataset: z.string().describe('Dataset that was searched.'),
    year: z.number().describe('Vintage or estimate year searched.'),
    totalMatches: z
      .number()
      .describe(
        'Variables matched before the limit was applied: those matching the query as a code, plus those containing every query word — or, when none does and no code matched, the variables that contain the most words.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when more matching variables remain after the current page.'),
    nextOffset: z
      .number()
      .optional()
      .describe('Offset for the next page; absent when no matches remain after this page.'),
    shown: z.number().optional().describe('Number of variables returned after the limit.'),
    cap: z
      .number()
      .optional()
      .describe(
        'The limit the page was cut at: the requested one, or 3,000 when a larger one was served at the cap.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance for no matches (naming the filter dimensions a category such as an industry or owner group is a code of, where the dataset has any), partial-term matches, continuation, the final page or an offset past the end. For a code the dataset does not publish, names the confirmed sibling dataset or census_get_variable for an attribute column; for a table cut inside its code tier, names the last code shown and the next offset. A limit above 3,000 served at 3,000 is said so ahead of the paging guidance. On a dictionary that gives no variable a concept of its own (pep/charv 2025), every notice, with matches or without, ends by saying keywords match labels alone, and names the nearest vintage of the dataset known to publish concepts, when there is one.',
      ),
  },
  // The notice quotes the query.
  enrichmentTrailer: { notice: { render: renderNotice } },

  errors: [
    {
      reason: 'dataset_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Dataset code is not recognized, even after case and shorthand resolution.',
      thrownBy: 'service',
      recovery: 'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
    },
    {
      reason: 'year_not_available',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The dataset does not serve the requested vintage or estimate year.',
      thrownBy: 'service',
      recovery:
        'Retry with a year from available_years in census_list_datasets; the error names the years this dataset serves.',
    },
    {
      reason: 'variables_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The dataset's variables.json for this year came back as HTML or could not be parsed, or still failed in transport (a network error, timeout, or unreadable body) once its retries were spent.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if persistent, the dataset and year combination may not be available.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The Census API answered the dataset's variables.json with an HTTP error, after any retries a transient status earns. A request the Census API refused outright, rather than failing transiently, is marked not retryable. Also raised when the file of an eits/* dataset fails to download or cannot be read.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request if the failure was transient; if the Census API rejected the request outright, retrying it unchanged returns the same status, so change the dataset or year.',
    },
  ],

  async handler(input, ctx) {
    const dataset = resolveDataset(input.dataset, 'acs/acs5');
    const year = input.year ?? (await defaultYearOf(dataset, ctx));
    const { limit, clampNotice } = LIMIT.apply(ctx, input.limit);
    const offset = input.offset ?? 0;

    ctx.log.info('Searching Census variables', { query: input.query, dataset, year, limit });

    const service = getVariableCacheService();
    const {
      variables,
      totalMatches,
      codeMatches,
      matchedTermCount,
      termCount,
      codeMiss,
      labelsOnly,
    } = await service.searchVariables({ query: input.query, dataset, year, limit, offset }, ctx);

    ctx.enrich.echo(input.query);
    const nextOffset = offset + variables.length;
    const truncated = nextOffset < totalMatches;
    ctx.enrich({ dataset, year, totalMatches, truncated, ...(truncated && { nextOffset }) });

    // Counts in prose are grouped (19,423); offsets a caller sends back stay bare digits.
    const matches = totalMatches.toLocaleString('en-US');
    const partial =
      matchedTermCount < termCount
        ? `No variable contains every word of "${input.query}"; these are the ${matches} that contain ${matchedTermCount} of its ${termCount} words, and each can be missing a different one. Change or drop a word to match them all.`
        : undefined;

    // A clamped limit is disclosed ahead of the paging sentence, after the partial-match warning,
    // which says the page answers a different question. A dictionary without concepts is said last,
    // on every notice, matched or not.
    const clamp = clampNotice ? `${clampNotice} ` : '';
    const labels = labelsOnly ? labelsOnlyNotice(labelsOnly, { dataset, year }) : undefined;
    const withLabels = (text: string) => (labels ? `${text} ${labels}` : text);
    const max = LIMIT.cap.toLocaleString('en-US');
    if (termCount === 0) {
      ctx.enrich.notice(
        withLabels(
          `${clamp}"${input.query}" has no letters or digits to match. Search with words from a variable's label or concept, such as "median household income".`,
        ),
      );
    } else if (totalMatches > 0 && variables.length === 0) {
      ctx.enrich.notice(
        withLabels(
          `${clamp}offset ${offset.toLocaleString('en-US')} is past the last of the ${matches} matching variables. Pass an offset below ${matches}, or offset: 0 to start again.${partial ? ` ${partial}` : ''}`,
        ),
      );
    } else if (totalMatches === 0) {
      const miss = codeMiss
        ? codeMissNotice(input.query, codeMiss, { dataset, year })
        : `No variables matched "${input.query}". Try broader keywords or a different dataset.${describeCategories(await service.getFilterDimensions(dataset, year, ctx), { dataset, year })}`;
      ctx.enrich.notice(withLabels(`${clamp}${miss}`));
    } else if (truncated) {
      const shown = `${matches} variables matched — ${(totalMatches - variables.length).toLocaleString('en-US')} not shown`;
      // A table cut inside its code tier: words added to the code drop it, so narrowing cannot help.
      const continuation = `Call again with offset: ${nextOffset}, keeping query, dataset, year and limit unchanged, for the next page.`;
      const truncation =
        codeMatches > nextOffset
          ? `${shown}; the table continues in code order after ${variables.at(-1)?.code}. ${continuation}${limit < LIMIT.cap ? ` Raise limit (max ${max}) for a larger page.` : ''}`
          : `${shown}. ${continuation} ${limit < LIMIT.cap ? `Narrow the query or raise limit (max ${max}).` : 'Narrow the query for fewer matches.'}`;
      ctx.enrich.truncated({
        shown: variables.length,
        cap: limit,
        guidance: withLabels(`${partial ? `${partial} ` : ''}${clamp}${truncation}`),
      });
    } else if (offset > 0) {
      ctx.enrich.notice(
        withLabels(
          `${clamp}This is the last page of ${matches} matching variables; offset: 0 starts again.${partial ? ` ${partial}` : ''}`,
        ),
      );
    } else if (partial) {
      ctx.enrich.notice(withLabels(clampNotice ? `${partial} ${clampNotice}` : partial));
    } else if (clampNotice) {
      ctx.enrich.notice(withLabels(clampNotice));
    } else if (labels) {
      ctx.enrich.notice(labels);
    }

    return {
      variables: variables.map((v) => ({
        variable_code: v.code,
        label: v.label,
        ...(v.concept !== undefined && { concept: v.concept }),
        predicate_type: v.predicateType,
        ...(v.estimateCode && { estimate_code: v.estimateCode }),
        ...(v.moeCode && { moe_code: v.moeCode }),
      })),
    };
  },

  format: (result) => {
    const lines: string[] = [`## Variable Search Results\n`];

    for (const v of result.variables) {
      lines.push(`### \`${v.variable_code}\``);
      lines.push(`**Label:** ${v.label}`);
      if (v.concept !== undefined) lines.push(`**Concept:** ${v.concept}`);
      lines.push(`**Type:** ${v.predicate_type}`);
      if (v.moe_code) lines.push(`**MOE code:** \`${v.moe_code}\``);
      if (v.estimate_code) lines.push(`**Estimate code:** \`${v.estimate_code}\``);
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
