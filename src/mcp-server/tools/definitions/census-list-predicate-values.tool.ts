/**
 * @fileoverview Tool to list the codes a Census filter dimension accepts — or a dimension that
 * separates several records for one geography, such as pep/charv MONTH — from the dataset's
 * published value map when it has one and from a wildcard group-by query when it does not. The
 * Quarterly Workforce Indicators have neither, so their codes come from LEHD's label files.
 * A published value map is a classification, not a record of what the dataset serves, so the
 * codes read from one are checked against the dataset's own published rows before being returned.
 * @module mcp-server/tools/definitions/census-list-predicate-values
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { countLimit } from '@/mcp-server/tools/count-limit.js';
import type { Vintage } from '@/mcp-server/tools/geoid-layout.js';
import { renderNotice } from '@/mcp-server/tools/notice-trailer.js';
import {
  describeRenamedInputs,
  readVintageInputs,
  unknownPredicateHint,
} from '@/mcp-server/tools/vintage-inputs.js';
import { getCensusApiService } from '@/services/census-api/census-api-service.js';
import {
  type CensusRequestContext as Context,
  censusCallContext,
  isCensusCallDeadline,
} from '@/services/census-api/census-request.js';
import { levelNotSupportedMessage } from '@/services/census-api/errors.js';
import {
  describeLevelReading,
  readGeographyLevel,
  zipLevelHint,
} from '@/services/census-api/geography-level.js';
import type { CensusPredicateValue } from '@/services/census-api/types.js';
import type { IndicatorFile } from '@/services/census-files/indicator-file.js';
import { newestPeriodHint } from '@/services/census-files/indicator-query.js';
import { loadIndicatorFile } from '@/services/census-files/indicator-store.js';
import { publishedPeriods } from '@/services/census-files/indicator-years.js';
import { isIndicatorDataset } from '@/services/census-files/indicators.js';
import { isEstimateSeries, isWorkforceDataset } from '@/services/variable-cache/estimate-series.js';
import type { CensusVariable } from '@/services/variable-cache/types.js';
import {
  DATASET_AVAILABLE_YEARS,
  defaultYearOf,
  describeNaicsSectorRange,
  getVariableCacheService,
  isFilterDimension,
  isRecordDimension,
  knownAppliedFilterDefaults,
  NAICS_DIMENSION,
  resolveDataset,
} from '@/services/variable-cache/variable-cache-service.js';
import { everyWordMatcher } from '@/services/variable-cache/variable-search.js';

/**
 * Codes per page. The longest whole list, cbp NAICS2017 unverified at 6,694 codes, is about 455 KB
 * of structuredContent, so every list fits under the cap.
 */
const LIMIT = countLimit({
  tool: 'census_list_predicate_values',
  default: 50,
  cap: 10_000,
  unit: ['code', 'codes'],
  describe: (bounds) =>
    `Codes per page. ${bounds} totalCount counts matches before offset and limit; nextOffset continues the list.`,
});

const n = (value: number) => value.toLocaleString('en-US');

/** How many withheld codes a notice names before it stops listing them. */
const WITHHELD_SAMPLE_SIZE = 3;

/**
 * The test `query` narrows the list with, for published and withheld codes alike: a code or label
 * containing the query as typed, case-insensitively — a prefix (`manufactur`) or a code (`7225`,
 * `31-33`) included — or a label holding every word of it in any singular, plural, or possessive
 * form, in any order (`everyWordMatcher`), as census_search_variables reads words: `company` finds
 * "Management of companies and enterprises". The word test sits beside the substring rather than
 * replacing it, since whole words alone would drop the prefixes and codes callers type. Undefined
 * when no query narrows the list.
 */
function queryMatcher(
  query: string | undefined,
): ((value: CensusPredicateValue) => boolean) | undefined {
  const keyword = query?.trim().toLowerCase();
  if (!keyword) return;
  const holdsEveryWord = everyWordMatcher(keyword);
  return (v) =>
    v.code.toLowerCase().includes(keyword) ||
    v.label.toLowerCase().includes(keyword) ||
    holdsEveryWord(v.label);
}

const inProse = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/**
 * The defaults a dimension that separates records was enumerated under, or `''` when the call
 * left no filter dimension unset. Its codes depend on them: on pep/charv, MONTH takes 4 and 7
 * under the YEAR 2020 default and 7 alone under each later YEAR. A default is named the way
 * the data tools' unset-dimension notice names one, and only where the server knows it without an
 * upstream label (`knownAppliedFilterDefaults`); the enumeration requests no other label column, so
 * the rest are said to be unseen rather than guessed. The check it suggests sets the dimensions
 * whose default it named, or the first unset one when it named none.
 */
function describeRecordDefaults(
  predicate: string,
  unset: readonly CensusVariable[],
  known: Readonly<Record<string, string>>,
): string {
  const [first] = unset;
  if (!first) return '';
  const named = unset.filter((d) => Object.hasOwn(known, d.code));
  const unseen = unset.filter((d) => !Object.hasOwn(known, d.code));
  const parts = [
    ...named.map((d) => `${d.code} (${d.label}) — the API applied "${known[d.code]}"`),
    ...(unseen.length > 0
      ? [
          `${inProse.format(unseen.map((d) => `${d.code} (${d.label})`))} — which ${unseen.length === 1 ? 'value' : 'values'} the API applied this enumeration does not show`,
        ]
      : []),
  ];
  const checked = (named.length > 0 ? named : [first]).map((d) => d.code);
  const example = [`"${predicate}": "*"`, ...checked.map((code) => `"${code}": "<value>"`)];
  return `As a dimension that separates records, ${predicate} takes the codes listed under the defaults the Census API applies to the filter dimensions this call leaves unset: ${parts.join('; ')}. Another value of ${unset.length === 1 ? 'that dimension' : 'one of those dimensions'} can publish fewer codes, so confirm a code with census_query_data, setting predicates {${example.join(', ')}} with the ${inProse.format(checked)} you need.`;
}

/**
 * Time each publication probe gets, every attempt and backoff included — half the 40 s a data
 * request gets by default. The check is best-effort and the value map answers without it, so a
 * probe that never answers costs the call 20 s before the unchecked list goes out. A failing
 * probe's four fast attempts and their 1/2/4 s backoff (at most 8.75 s with jitter) still fit; the
 * probes run in parallel, so two of them do not lengthen it.
 */
const PUBLICATION_CHECK_DEADLINE_MS = 20_000;

/**
 * The codes a dimension's published value map declares that the dataset actually serves rows for;
 * `missing_api_key` when the check could not run for want of a working key; `undefined` when it
 * could not be made for any other reason.
 *
 * A `values.item` map is a classification the Census shares across products — `dec/ddhca` declares
 * 5,543 `POPGROUP` codes and publishes 2,996 of them, `cbp` declares 6,694 `NAICS2017` codes and
 * publishes 2,003. Wildcarding the dimension against one of the dataset's measure columns answers
 * with the published set, cached for the discovery TTL. That is one call on every dataset but
 * `dec/ddhcb`, where no table publishes every group and the set is the union of two tables' calls.
 *
 * The check is best-effort by design: a failure downgrades the answer to the unchecked map with a
 * notice saying so, which is worse than a checked list but better than no list at all. The value
 * map itself needs no key, so a missing or rejected one costs only the check — the service refuses
 * an unset key before any request and a rejected one on its first answer. A caller's cancellation
 * is not a failure of the check, so it propagates.
 */
async function fetchPublishedCodes(
  dataset: string,
  year: number,
  predicate: string,
  ctx: Context,
): Promise<Set<string> | 'missing_api_key' | undefined> {
  try {
    const measures = await getVariableCacheService().findPublicationProbes(dataset, year, ctx);
    if (measures.length === 0) return;

    // Every probe ends with the call: the first to fail aborts the rest, and each is awaited, so
    // none is left retrying after the answer goes out. Failures are kept in the order they landed,
    // so the one reported is the one that ended the check rather than a sibling it aborted.
    const controller = new AbortController();
    const failures: unknown[] = [];
    const answers = await Promise.all(
      measures.map((measure) =>
        getCensusApiService()
          .fetchPredicateValues(
            {
              dataset,
              year,
              code: predicate,
              measure,
              deadlineMs: PUBLICATION_CHECK_DEADLINE_MS,
              signal: controller.signal,
            },
            ctx,
          )
          .catch((error: unknown) => {
            failures.push(error);
            controller.abort();
          }),
      ),
    );
    if (failures.length > 0) throw failures[0];
    const published = answers.filter((answer) => answer !== undefined);
    // An empty answer is the probe saying nothing rather than the dimension having no codes —
    // withholding every code on the strength of it would hide the whole dimension, and a union
    // missing one table's groups would hide those.
    if (published.some((values) => values.length === 0)) return;
    return new Set(published.flatMap((values) => values.map((v) => v.code)));
  } catch (error) {
    if (ctx.signal.aborted || isCensusCallDeadline(error)) throw error;
    if (error instanceof McpError && error.data?.reason === 'missing_api_key') {
      return 'missing_api_key';
    }
    ctx.log.warning('Publication check failed; falling back to the unchecked value map', {
      dataset,
      year,
      predicate,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
}

export const censusListPredicateValues = tool('census_list_predicate_values', {
  title: 'List Census Predicate Values',
  description:
    "List the codes a Census filter dimension accepts, or a dimension that separates several records for one geography such as pep/charv MONTH, so a predicates map can be written without guessing. Answers the question left open when census_query_data or census_compare_geographies reports that a dimension was left unset or that a geography came back on several records. The route depends on the vintage. Current NAICS and POPGROUP lists come from the dataset dictionary. On eits/*, PERIOD lists the months or quarters of one year with data, read from the public file without a key. On timeseries/bds, use NAICS for industries (sectors below national level). Every timeseries/qwi/sa list but year (industry, ownercode, sex, agegrp, firmage, firmsize, quarter) comes from the Census Bureau's LEHD label files and needs no key. For nonemp 1997–2007, use geography_level: \"state\" for NAICS. Those years need a Census API key for live enumeration, as do MONTH, UNIVERSE, the current EMPSZES, LFO, RCPSZES, TAXSTAT and TYPOP dimensions, and the business owner groups of abscs and absnesd (SEX, ETH_GROUP, RACE_GROUP, VET_GROUP). A dictionary value list is a classification shared across Census products rather than a list of what one dataset serves, and roughly half of its codes typically return no rows anywhere — those are checked against the dataset's own published rows and dropped, a check that also reads the data endpoint and so needs the key; without a working key the dictionary list comes back unchecked, and the response source field says whether that check ran. The dictionary lists run to thousands of codes and are best narrowed with query. Pass the returned code as the dimension's value in predicates.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    predicate: z
      .string()
      .describe(
        'Dimension code to enumerate: a filter dimension (e.g., "EMPSZES", "LFO", "POPGROUP", "NAICS2017"), or one that separates several records for one geography (e.g., "MONTH" on pep/charv, "PERIOD" on eits/*). Matched regardless of case, and the response echoes the dataset\'s own spelling. "NAICS" reads as the vintage\'s own industry column, such as NAICS2017 or timeseries/qwi/sa industry, which the response echoes instead. The response notice of census_query_data names the dimensions a dataset declares, and census_search_variables finds them by keyword.',
      ),
    dataset: z
      .string()
      .describe(
        'Dataset the dimension belongs to (e.g., "cbp", "nonemp", "ecnbasic", "abscs", "absnesd", "dec/ddhca", "dec/ddhcb", "pep/charv", "acs/acs1/spp"). Use census_list_datasets to discover valid values. Case is ignored, and a two-part code can be given by its last part alone — "ddhca" is dec/ddhca, "charv" is pep/charv. Three-part codes such as acs/acs1/spp must be given in full. The response echoes the resolved code. Dimension codes are vintage-specific, so the dataset and year must match the query the values are for.',
      ),
    year: z
      .number()
      .optional()
      .describe(
        'Vintage year (default: latest available for the dataset). On SAIPE, SAHIE and BDS, year selects the estimate year. On eits/*, PERIOD lists one year at a time (default: the newest with data).',
      ),
    geography_level: z
      .string()
      .optional()
      .describe(
        'Geography level for live enumeration, or for PERIOD on eits/* (default: "us"). Codes can differ by level. Only levels whose dataset/year geography metadata permits a wildcard without concrete parents are supported, such as "county" on cbp. Dictionary lists and every timeseries/qwi/sa list remain dataset-wide and do not validate publication at this level.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Matching codes to skip in code order (default: 0). Follow nextOffset with the same predicate, dataset, year, query, geography_level and within_naics.',
      ),
    query: z
      .string()
      .optional()
      .describe(
        'Keyword to narrow the list, matched case-insensitively (e.g., "software" against NAICS2017, "exempt" against TAXSTAT). A code or label matches when it contains the keyword as typed, and a label also matches when it holds every word of the keyword as a whole word in any singular, plural, or possessive form ("company" finds "Management of companies and enterprises"), as census_search_variables matches words. Omit to list from the start. NAICS and POPGROUP run to thousands of codes, so a keyword is the practical way to use them.',
      ),
    within_naics: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^\d{2,8}(-\d{2})?$/)
          .describe(
            'A NAICS code: 2 to 8 digits, or a hyphenated sector range — "31-33", "44-45", or "48-49".',
          ),
      ])
      .optional()
      .describe(
        'Industry code to scope the enumeration by, for dimensions the Census publishes per industry. On ecnbasic, TAXSTAT and TYPOP return only the all-establishments row until a NAICS sector is named — pass a sector code such as "62" (Health Care) or "42" (Wholesale Trade) and the result is complete for that industry alone. cbp, ecnbasic, nonemp, abscs, absnesd and timeseries/bds publish three sectors only as ranges — "31-33" manufacturing, "44-45" retail trade, and "48-49" transportation and warehousing — so a two-digit code inside one, such as "31", returns nothing. Not applied to a dimension with a published value list or to the NAICS column itself, and the notice says so. Get sector codes by calling this tool on the dataset\'s own NAICS dimension. An empty string is treated as omitted.',
      ),
    limit: LIMIT.schema,
  }),
  // The name census_list_datasets returns the code under, and a common name for a search term.
  inputAliases: { dataset_id: 'dataset', keyword: 'query' },
  output: z.object({
    values: z
      .array(
        z
          .object({
            code: z
              .string()
              .describe(
                'The value to send for this dimension in a predicates map (e.g., "210" for EMPSZES).',
              ),
            label: z
              .string()
              .describe(
                'What the code means (e.g., "Establishments with less than 5 employees"). Falls back to the code when the dataset publishes no label for it.',
              ),
          })
          .describe('One accepted code for the dimension, with its label.'),
      )
      .describe('Codes the dimension accepts, sorted by code.'),
    predicate: z
      .string()
      .describe(
        'Dimension enumerated — a filter dimension, or one that separates several records for one geography.',
      ),
    predicate_label: z
      .string()
      .describe('Label of the dimension itself (e.g., "Employment size of establishments code").'),
    dataset: z.string().describe('Dataset queried.'),
    year: z.number().describe('Vintage or estimate year queried.'),
  }),

  enrichment: {
    totalCount: z.number().describe('Codes matched before the limit was applied.'),
    truncated: z.boolean().describe('True when matching codes remain after the current page.'),
    nextOffset: z
      .number()
      .optional()
      .describe('Offset for the next page; absent when no matching codes remain after this page.'),
    geography_level: z
      .string()
      .optional()
      .describe(
        'Effective level of a live enumeration or a published_file list. Absent for a list from any other source, which does not validate geography-specific publication.',
      ),
    source: z
      .string()
      .describe(
        'Where the codes came from. "dataset_catalog" lists the years supported on SAIPE, SAHIE, BDS and timeseries/qwi/sa, including years absent from the Census dictionary. "lehd_label_file" is the LEHD label file of a timeseries/qwi/sa dimension, without the codes that dataset does not publish. "live_query" is a wildcard group-by against the data endpoint, which returns only codes the dataset publishes. "published_file" is the public file of an eits/* dataset, listing the periods of the year with data at the level. "dataset_dictionary_verified" is the dataset\'s published value map with the codes it serves no rows for removed. Plain "dataset_dictionary" is that map unchecked — every code in it is declared by the dataset, but some of them return nothing at any geography, and the notice says why the check did not run.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the list was truncated or a limit above 10,000 was served at 10,000, when query matched no published code, when codes from the dataset dictionary could not be checked against its published rows, or when the codes returned are complete only for a named industry rather than for the dimension as a whole. For a dimension that separates records, it names the filter-dimension defaults its codes were listed under, since another filter value can publish fewer of them. On eits/*, gives the span of the whole file. Also names the column NAICS was read as, the level a common or plural name in geography_level was read as, and a within_naics that was not applied.',
      ),
  },
  // The notice quotes the query and the labels of withheld codes.
  enrichmentTrailer: { notice: { render: renderNotice } },

  errors: [
    {
      reason: 'geography_not_supported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An explicit geography level is not listed by this dataset and year.',
      recovery:
        'Call census_list_geographies for this dataset and year and choose a supported level.',
    },
    {
      reason: 'parent_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An explicit live geography level needs concrete parents even with a wildcard target.',
      recovery:
        'Call census_list_geographies and choose a level enumerable without concrete parents; this tool accepts no parent scope.',
    },
    {
      reason: 'dataset_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Dataset code is missing or not recognized, even after case and shorthand resolution.',
      thrownBy: 'service',
      recovery: 'Call census_list_datasets to discover valid dataset codes like cbp or nonemp.',
    },
    {
      reason: 'missing_api_key',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'A dimension with no published value list is enumerated against the data endpoint, and CENSUS_API_KEY is not configured or the key is invalid.',
      thrownBy: 'service',
      recovery:
        'Set the CENSUS_API_KEY environment variable and restart the server. Register a free key at api.census.gov/data/key_signup.html.',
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
      reason: 'predicate_not_supported',
      code: JsonRpcErrorCode.NotFound,
      when: 'The predicate code is not a variable in this dataset and year.',
      recovery:
        'Call census_search_variables on this dataset and year for the codes it does define — dimension names are vintage-specific, so NAICS2017 and NAICS2022 belong to different years.',
    },
    {
      reason: 'not_a_filter_dimension',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The code is neither a dimension the dataset filters on nor one that separates several records for one geography (such as pep/charv MONTH or eits/* PERIOD), so it takes no value list.',
      recovery:
        'Pass a dimension the dataset filters on, or one its rows split on such as pep/charv MONTH or eits/hv PERIOD. The response notice of census_query_data names every dimension a dataset declares, and census_get_variable confirms what a code is.',
    },
    {
      reason: 'no_values',
      code: JsonRpcErrorCode.NotFound,
      when: 'The dimension returned no codes for the scope requested.',
      recovery:
        'Try another geography_level for a live list, another year from census_list_datasets, or confirm the dimension with census_get_variable.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Census API returned an error, was unreachable, an LEHD label file could not be read, explicit geography metadata was unavailable, or upstream work exceeded the shared 50-second call budget or the enumeration local 40-second ceiling across retries. A request the Census API refused outright, rather than failing transiently, is marked not retryable. Also raised when the file of an eits/* dataset fails to download or cannot be read.',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if the error persists, the Census API may be temporarily unavailable.',
    },
    {
      reason: 'variables_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The dataset's variables.json for this year, which the predicate is checked against, came back as HTML or could not be parsed, still failed in transport (a network error, timeout, or unreadable body) once its retries were spent, or could not be fetched within what was left of the shared 50-second upstream budget.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if persistent, the dataset and year combination may not be available.',
    },
  ],

  async handler(input, ctx) {
    const upstream = censusCallContext(ctx);
    const dataset = resolveDataset(input.dataset);
    const year = input.year ?? (await defaultYearOf(dataset, upstream));
    const { limit, clampNotice } = LIMIT.apply(ctx, input.limit);
    const offset = input.offset ?? 0;
    /** The level a live enumeration reads, set once its geography metadata has named it. */
    let geographyLevel = 'us';
    let levelNotice: string | undefined;
    const asked = input.predicate.trim().toUpperCase();
    const vintage: Vintage = { dataset, year };
    const { renamed } = await readVintageInputs(
      { predicates: {}, variables: [asked] },
      vintage,
      upstream,
    );
    const code = renamed.get(asked) ?? asked;

    ctx.log.info('Listing predicate values', { predicate: code, dataset, year });

    const variableCacheService = getVariableCacheService();
    const variable = await variableCacheService.findVariable(code, dataset, year, upstream);

    if (!variable) {
      const hint = await unknownPredicateHint([code], vintage, upstream);
      throw ctx.fail(
        'predicate_not_supported',
        `"${code}" is not a variable in ${dataset} (${year}).`,
        { dataset, year, predicate: code, ...(hint && { recovery: { hint } }) },
      );
    }
    // The dataset's own spelling, which is lowercase on the workforce series.
    const predicate = variable.code;

    // The two kinds of dimension the data tools report, by the rules they report them by. GEOCOMP
    // is marked required on every dataset but selects a geography component rather than a
    // subject-matter category, so it is neither, and enumerating it would advertise a dimension
    // nothing else on this server treats as one.
    if (!isFilterDimension(variable) && !isRecordDimension(variable)) {
      throw ctx.fail(
        'not_a_filter_dimension',
        `"${predicate}" is not a dimension ${dataset} (${year}) filters on, nor one that separates several records for one geography.`,
        { dataset, year, predicate },
      );
    }

    // A dimension without a values.item map needs live enumeration, including early nonemp NAICS.
    let all: CensusPredicateValue[];
    let source: string;
    /** The file the periods of an `eits/*` dataset came from. */
    let indicators: IndicatorFile | undefined;
    /** The industry the live enumeration was scoped to, when within_naics applied. */
    let naicsScope: { code: string; value: string } | undefined;
    const naicsValue = input.within_naics?.trim();
    /** Declared codes the dataset publishes no rows for — dropped from `all`, named in a notice. */
    let withheld: CensusPredicateValue[] = [];
    /** Why the declared codes were returned unchecked, when they were. */
    let unchecked: 'per_industry' | 'missing_api_key' | 'check_unavailable' | undefined;

    const dimensions = await variableCacheService.getFilterDimensions(dataset, year, upstream);
    /** The dataset's own industry dimension, when it has one. */
    const naicsCode = dimensions.find((d) => NAICS_DIMENSION.test(d.code))?.code;

    // The workforce endpoint refuses the wildcard a live enumeration sends, and its dictionary holds
    // no labels, so its codes come from LEHD's files.
    const workforce = isWorkforceDataset(dataset)
      ? await getCensusApiService().workforce.listDimension(predicate, vintage, upstream)
      : undefined;

    if (workforce) {
      all = workforce.values;
      source = workforce.source;
    } else if (isEstimateSeries(dataset) && predicate === 'YEAR') {
      // SAIPE publishes more estimate years than its code list declares.
      all = (DATASET_AVAILABLE_YEARS[dataset] ?? []).map((value) => ({
        code: String(value),
        label: String(value),
      }));
      source = 'dataset_catalog';
    } else if (variable.values) {
      const declared = Object.entries(variable.values)
        .map(([code, label]) => ({ code, label }))
        .sort((a, b) => a.code.localeCompare(b.code));

      // A dimension the dataset publishes per industry serves a different set under each one, so
      // an unscoped check would withhold codes a NAICS-scoped query does return.
      const perIndustry = naicsCode !== undefined && naicsCode !== predicate;
      const published = perIndustry
        ? undefined
        : await fetchPublishedCodes(dataset, year, predicate, upstream);

      if (published instanceof Set) {
        all = declared.filter((v) => published.has(v.code));
        withheld = declared.filter((v) => !published.has(v.code));
        source = 'dataset_dictionary_verified';
      } else {
        all = declared;
        source = 'dataset_dictionary';
        unchecked = perIndustry ? 'per_industry' : (published ?? 'check_unavailable');
      }
    } else {
      // The established national default needs no new metadata round trip; an explicit level
      // must be proven enumerable without parents before the wildcard request is sent.
      if (input.geography_level?.trim()) {
        const apiService = getCensusApiService();
        const reading = readGeographyLevel(
          input.geography_level,
          (await apiService.fetchGeographyLevels(dataset, year, upstream)).map((l) => l.name),
        );
        geographyLevel = reading.level;
        levelNotice = describeLevelReading(input.geography_level, reading, dataset);
        const check = await apiService.checkGeography(
          {
            dataset,
            year,
            geographyLevel,
            geographyFips: geographyLevel === 'us' ? '1' : '*',
            scopeParents: [],
          },
          upstream,
        );
        if (check.status === 'level_not_supported') {
          const zipHint = zipLevelHint(geographyLevel, check.availableLevels, { dataset, year });
          throw ctx.fail(
            'geography_not_supported',
            levelNotSupportedMessage(geographyLevel, dataset, year, check.availableLevels),
            {
              geographyLevel,
              availableLevels: check.availableLevels,
              ...(zipHint && { recovery: { hint: zipHint } }),
            },
          );
        }
        if (check.status !== 'ok') {
          throw ctx.fail(
            'parent_required',
            `Geography level "${geographyLevel}" cannot be enumerated without concrete parents in ${dataset} (${year}).`,
            {
              geographyLevel,
              recovery: {
                hint: 'Call census_list_geographies and choose a level enumerable without concrete parents; this tool accepts no parent scope.',
              },
            },
          );
        }
        // A listed year whose geography.json answers 404 — the catalog has drifted from the API,
        // which a retry does not change. The national default needs no geography metadata.
        if (check.acceptedParents === undefined) {
          throw ctx.fail(
            'upstream_error',
            `Geography metadata is unavailable for ${dataset} (${year}), so geography_level "${geographyLevel}" could not be validated.`,
            {
              geographyLevel,
              retryable: false,
              recovery: {
                hint: 'Omit geography_level to enumerate the codes nationally, which needs no geography metadata.',
              },
            },
          );
        }
      }
      if (isIndicatorDataset(dataset)) {
        indicators = await loadIndicatorFile(dataset, upstream);
        all = publishedPeriods(indicators, year, geographyLevel);
        source = 'published_file';
      } else {
        // The industry column cannot scope its own list: the Census API refuses it sent twice.
        if (naicsCode && naicsCode !== predicate && naicsValue) {
          naicsScope = { code: naicsCode, value: naicsValue };
        }

        all = await getCensusApiService().fetchPredicateValues(
          {
            dataset,
            year,
            code: predicate,
            geographyLevel,
            ...(variable.labelAttribute && { labelAttribute: variable.labelAttribute }),
            ...(naicsScope && { naicsScope }),
          },
          upstream,
        );
        source = 'live_query';
      }
    }

    if (all.length === 0) {
      // Early nonemp publishes industry codes at state level even when the national list is empty.
      let hint: string | undefined;
      if (dataset === 'nonemp' && year <= 2007 && geographyLevel === 'us') {
        hint = `Retry with geography_level: "state" to list ${predicate} codes published for states. The national request returned none.`;
      } else if (indicators) {
        hint = newestPeriodHint(indicators);
      } else if (naicsScope) {
        hint =
          describeNaicsSectorRange(dataset, year, 'within_naics', naicsScope.value) ||
          'Drop within_naics, or try a broader industry code — a narrow leaf industry often publishes only the all-establishments row.';
      }
      throw ctx.fail('no_values', `${predicate} returned no codes in ${dataset} (${year}).`, {
        dataset,
        year,
        predicate,
        ...(hint && { recovery: { hint } }),
      });
    }

    const matchesQuery = queryMatcher(input.query);
    const matched = matchesQuery ? all.filter(matchesQuery) : all;

    const values = matched.slice(offset, offset + limit);
    const nextOffset = offset + values.length;
    const truncated = nextOffset < matched.length;

    ctx.enrich({
      totalCount: matched.length,
      truncated,
      source,
      ...(truncated && { nextOffset }),
      ...((source === 'live_query' || indicators) && { geography_level: geographyLevel }),
    });

    const renameNotice = describeRenamedInputs(new Map([[year, renamed]]));
    const notices: string[] = [renameNotice, levelNotice].filter((text) => text !== undefined);
    if (naicsValue && !naicsScope) {
      notices.push(
        NAICS_DIMENSION.test(predicate)
          ? `within_naics was not applied: it scopes another dimension by industry, and ${predicate} is the industry column itself. Use query to narrow this list.`
          : 'within_naics was not applied to this list.',
      );
    }
    if (workforce) {
      if (workforce.notice) notices.push(workforce.notice);
      if (input.geography_level?.trim())
        notices.push('geography_level was not applied: the list is the same at every level.');
    } else if (source === 'live_query') {
      const recordDefaults = isRecordDimension(variable)
        ? describeRecordDefaults(
            predicate,
            dimensions.filter((d) => d.code !== naicsScope?.code),
            knownAppliedFilterDefaults(dataset, year, [variable.labelAttribute], {
              [predicate]: '*',
              ...(naicsScope && { [naicsScope.code]: naicsScope.value }),
            }),
          )
        : '';
      notices.push(
        `These codes cover geography level "${geographyLevel}"; codes can vary by geography level, industry and individual geography.${recordDefaults ? ` ${recordDefaults}` : ''} Keep geography_level unchanged when following nextOffset.`,
      );
    } else if (source === 'dataset_catalog') {
      notices.push(
        'These are estimate years for the series as a whole. Individual geographies can have fewer years. Use year or predicates.YEAR, or request YEAR in variables without a year filter to list all years at a geography.',
      );
    } else if (indicators) {
      const { frequency, oldest, newest } = indicators;
      notices.push(
        `These are the ${frequency}s of ${year} with data at geography level "${geographyLevel}". The file runs ${oldest.code} through ${newest.code}, and a column can start later or stop sooner. Set year to list another year's.`,
      );
    } else if (input.geography_level?.trim()) {
      notices.push(
        `This dictionary list does not validate publication at geography_level "${input.geography_level.trim()}"; its classification and any publication check remain dataset-wide. Confirm a code with census_query_data at the geography you need.`,
      );
    }
    const singleLiveCode = source === 'live_query' && all.length === 1;
    // A lone record such as BDS METRO=A does not imply an industry-specific classification.
    const industryFilter = naicsCode && isFilterDimension(variable) && naicsCode !== predicate;
    if (singleLiveCode && geographyLevel !== 'us') {
      const industryCheck =
        industryFilter && !naicsScope
          ? ' Set within_naics to a sector code (for example "62" or "42") to check publication in that industry at this level.'
          : '';
      notices.push(
        `Only one code came back for ${predicate} at "${geographyLevel}". Try geography_level: "us" to check national publication. Each level can publish codes absent at another level.${industryCheck}`,
      );
    }
    if (naicsScope) {
      notices.push(
        `These codes are the ones ${predicate} takes under ${naicsScope.code}=${naicsScope.value}, and are complete for that industry only — a different industry can publish a different set. Send the same ${naicsScope.code} value alongside ${predicate} in predicates.`,
      );
    } else if (singleLiveCode && geographyLevel === 'us' && industryFilter) {
      notices.push(
        `Only one code came back for ${predicate}, which is what a dimension published per industry rather than dataset-wide returns unscoped. Set within_naics to a sector code (for example "62" or "42") to see the codes ${predicate} takes there.`,
      );
    }
    if (withheld.length > 0) {
      notices.push(
        `${dataset} (${year}) declares ${n(withheld.length + all.length)} ${predicate} codes and publishes rows for ${n(all.length)} of them; only those are listed. The rest belong to the wider classification the value map is shared from and return nothing at any geography. A single geography, or a more detailed table, can publish fewer still.`,
      );
    } else if (unchecked === 'per_industry') {
      notices.push(
        `${dataset} (${year}) publishes ${predicate} per industry, so which of these codes return rows depends on the ${naicsCode} value sent alongside them. These are the codes ${predicate} declares, not a list of what any one industry serves — confirm one with a census_query_data call that sets both.`,
      );
    } else if (unchecked === 'missing_api_key') {
      notices.push(
        `These are the codes ${predicate} declares in ${dataset} (${year}), unchecked against the rows the dataset publishes: that check reads the Census data API, which needs a CENSUS_API_KEY this server has not set or that the Census API rejected. The list itself needs no key. A declared code can return nothing at any geography, so confirm one with census_query_data once a valid key is configured.`,
      );
    } else if (unchecked === 'check_unavailable') {
      notices.push(
        `These are the codes ${predicate} declares in ${dataset} (${year}); checking them against the rows the dataset publishes was not possible on this call. A declared code can return nothing at any geography, so confirm one with census_query_data before relying on it.`,
      );
    }
    // A clamped limit is disclosed where the paging sentence goes, ahead of it.
    if (clampNotice) notices.push(clampNotice);
    if (truncated) {
      notices.push(
        `Showing ${n(values.length)} of ${n(matched.length)} codes. Call again with offset: ${nextOffset}, keeping predicate, dataset, year, query, geography_level and within_naics unchanged, for the next page. Narrow with query${limit < LIMIT.cap ? `, or raise limit (max ${n(LIMIT.cap)})` : ' for fewer matches'}.`,
      );
    } else if (matched.length > 0 && values.length === 0) {
      notices.push(
        `offset ${n(offset)} is past the last of the ${n(matched.length)} matching codes. Pass an offset below ${n(matched.length)}, or offset: 0 to start again.`,
      );
    } else if (matched.length > 0 && offset > 0) {
      notices.push(
        `This is the last page of ${n(matched.length)} matching codes; offset: 0 starts again.`,
      );
    } else if (matched.length === 0) {
      // A keyword that matches only withheld codes is the sharpest version of this dimension's
      // trap: on dec/ddhca "total population" matches 001, a code the dataset serves nothing for.
      // Naming what it matched is what separates "no such code" from "that code is a dead end".
      const withheldMatches = matchesQuery ? withheld.filter(matchesQuery) : [];
      if (withheldMatches.length > 0) {
        const named = withheldMatches
          .slice(0, WITHHELD_SAMPLE_SIZE)
          .map((v) => `${v.code} (${v.label.trim()})`)
          .join(', ');
        const plural = withheldMatches.length === 1 ? 'code' : 'codes';
        notices.push(
          `No published ${predicate} code matched "${input.query?.trim()}". ${dataset} (${year}) does declare ${n(withheldMatches.length)} matching ${plural} — ${named} — but publishes no rows for ${withheldMatches.length === 1 ? 'it' : 'them'} at any geography, so ${withheldMatches.length === 1 ? 'it is' : 'they are'} not listed. A declared code a dataset serves nothing for means the category it names is outside what that dataset covers, not that the query was wrong — try another keyword, or census_list_datasets for a dataset that reports it.`,
        );
      } else {
        notices.push(
          `No ${predicate} code matched "${input.query?.trim()}". ${predicate} takes ${n(all.length)} ${all.length === 1 ? 'code' : 'codes'} here — drop query to list them, or try a broader keyword.`,
        );
      }
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      values,
      predicate,
      predicate_label: variable.label,
      dataset,
      year,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## ${result.predicate} — ${result.predicate_label}`,
      `**${result.dataset} (${result.year})** · ${n(result.values.length)} ${result.values.length === 1 ? 'code' : 'codes'}\n`,
    ];
    for (const v of result.values) {
      lines.push(`- **\`${v.code}\`** — ${v.label}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
