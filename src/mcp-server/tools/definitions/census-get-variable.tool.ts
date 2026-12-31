/**
 * @fileoverview Tool to fetch full metadata for one or more Census variable codes.
 * @module mcp-server/tools/definitions/census-get-variable
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createCounter, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { readVariableItems } from '@/services/census-api/census-api-service.js';
import { populationColumnHint } from '@/services/census-files/census-files.js';
import {
  defaultYearOf,
  getVariableCacheService,
  resolveDataset,
} from '@/services/variable-cache/variable-cache-service.js';

const partialLookups = createCounter(
  'census.variable_lookup.partial',
  'Variable lookups returning both found and missing codes',
  '{calls}',
);

export const censusGetVariable = tool('census_get_variable', {
  title: 'Get Census Variable Metadata',
  description:
    "Fetch full metadata for one or more Census variable codes — label, concept group, predicate type, the table's universe, and margin-of-error sibling references. Use to confirm a variable code before building a query, or to look up what a known code means. On ACS datasets it returns estimate_code and moe_code sibling references so you can request both without a separate search, and a margin-of-error code carries attribute_of (its estimate) and attribute_type MARGIN_OF_ERROR; the ACS comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile), the ACS data-quality tables (B98, B99), and other dataset families carry none of these fields. SAIPE and SAHIE list margins as separate _MOE variables where available, and the eits/* surveys (all but eits/bfs) list sampling errors as variables of their own. It also resolves the annotation and flag columns the data tools accept, such as B19013_001EA or EMP_F, naming the column each one belongs to, and predicate codes such as NAICS2017 or SEX, confirming a filter dimension exists in a dataset before a query uses it — for the values a dimension accepts rather than the dimension itself, call census_list_predicate_values.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    variables: z
      .array(z.string())
      .describe(
        'One or more variable codes to look up (e.g., ["B19013_001E", "B19013_001M"]). An entry can hold several codes separated by commas, semicolons, or spaces, and punctuation around a code is dropped, as in census_query_data: "B19013_001E, B19013_001M" is two codes and "B19013_001E." is one. Codes are looked up in input order, repeats kept, and a blank entry is ignored. Codes are matched regardless of case, and the response echoes the dataset\'s own spelling — uppercase everywhere except the comparison profiles\' significance columns (e.g., CP03_2024to2019_062SS) and timeseries/qwi/sa (EmpEnd, industry).',
      ),
    dataset: z
      .string()
      .optional()
      .describe(
        'Dataset the variables belong to (default: "acs/acs5"). Use census_list_datasets to discover valid values. Case is ignored, and a two-part code can be given by its last part alone — "acs5" is acs/acs5, "pl" is dec/pl. Three-part codes such as acs/acs5/profile must be given in full. The response echoes the resolved code.',
      ),
    year: z
      .number()
      .optional()
      .describe(
        'Vintage year (default: latest available for the dataset). On SAIPE, SAHIE and timeseries/bds, year selects the estimate year. For pep/components county or metro/micro columns, use 2025. An eits/* dataset has the same variables in every year.',
      ),
  }),
  // Names census_list_datasets and variable outputs return these codes under.
  inputAliases: {
    dataset_id: 'dataset',
    variable_codes: 'variables',
    variable_code: 'variables',
  },
  output: z.object({
    variables: z
      .array(
        z
          .object({
            variable_code: z.string().describe('Census variable code (e.g., "B19013_001E").'),
            label: z.string().describe('Human-readable label from the Census data dictionary.'),
            concept: z
              .string()
              .optional()
              .describe(
                'Concept of the table the variable belongs to. Absent for a column shared across tables, such as GEO_ID, whose concept joins every table it appears in, and for a column the dataset publishes no concept for, such as STATE. On eits/*, whose files publish none, a topic this server assigns, such as "Housing starts".',
              ),
            predicate_type: z.string().describe('Data type (e.g., "int", "string", "float").'),
            universe: z
              .string()
              .optional()
              .describe(
                'Universe of the variable\'s table (e.g., "Households", "Population 25 years and over"). Absent when the table publishes none — the ACS subject, profile, and selected population profile tables, dec/dp, the business datasets, pep/charv, geoinfo, and every ACS and dec/pl vintage before 2020 publish none — and for a column that belongs to no single table. Also absent when the universe lookup failed, which the notice names along with the affected codes; retrying can return it.',
              ),
            attribute_of: z
              .string()
              .optional()
              .describe(
                'For an annotation, flag, or margin-of-error column, the column it belongs to, as the Census publishes it (e.g., "B19013_001E" for B19013_001EA or B19013_001M). Absent on ordinary variables.',
              ),
            attribute_type: z
              .string()
              .optional()
              .describe(
                'For an annotation, flag, or margin-of-error column, its kind in upper-snake case (e.g., "ANNOTATION", "FLAG", "MARGIN_OF_ERROR"), whatever spelling the vintage publishes — older vintages write "Annotation" or "Margin of Error". Absent on ordinary variables.',
              ),
            estimate_code: z
              .string()
              .optional()
              .describe(
                'Estimate sibling variable code when this is a margin-of-error variable. ACS datasets only, apart from the comparison profiles — request published _MOE columns separately on SAIPE and SAHIE.',
              ),
            moe_code: z
              .string()
              .optional()
              .describe(
                'Margin-of-error sibling code when this is an estimate variable. Include both in census_query_data for complete data. ACS datasets only, apart from the comparison profiles (acs/acs5/cprofile, acs/acs1/cprofile) and the data-quality tables (B98, B99) — there and on other families an E-final code has no margin-of-error sibling, so the field is absent.',
              ),
          })
          .describe('Full metadata for a single Census variable.'),
      )
      .describe('Metadata for found codes, in input order.'),
    not_found: z
      .array(
        z
          .object({
            code: z.string().describe('Requested code absent from this dataset and year.'),
            dataset: z
              .string()
              .optional()
              .describe('Sibling dataset confirmed to publish this code for the same year.'),
          })
          .describe('A missing variable and its confirmed sibling dataset when known.'),
      )
      .optional()
      .describe('Missing codes when the lookup also found variables.'),
    dataset: z.string().describe('Dataset queried.'),
    year: z.number().describe('Vintage or estimate year queried.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "Reports an empty or blank-only input list, names the release or column to use for a pep/components or pep/subcounty code this release lacks, or names the codes returned without universe because the dataset's universe lookup failed and says to retry.",
      ),
  },

  errors: [
    {
      reason: 'variable_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'None of the requested codes were found, or a code was missing with partial lookup disabled.',
      thrownBy: 'service',
      recovery:
        'When a lookup confirms a sibling dataset publishes a missing code, the error names it, so look the code up there. Otherwise use census_search_variables to discover valid variable codes for this dataset and year.',
    },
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
      when: "The dataset's variables.json for this year came back as HTML or could not be parsed, or still failed in transport (a network error, timeout, or unreadable body) once its retries were spent; or the per-variable record of a requested attribute column (a code variables.json lists only under another variable, such as an annotation or flag column) could not be fetched or read, for any of those reasons or an HTTP error. A record the Census API refused outright, rather than failing transiently, is marked not retryable.",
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

    // Each entry read as the data tools read it, every code kept in its place, repeats included; case
    // is resolved against the dataset's own spellings by the variable cache. Text that names no
    // column is looked up as read, so it comes back missing where it stood.
    const codes = readVariableItems(input.variables).map((item) =>
      item.kind === 'code' ? item.code : item.kind === 'group' ? `group(${item.table})` : item.text,
    );

    ctx.log.info('Getting Census variable metadata', { variables: codes, dataset, year });

    const service = getVariableCacheService();
    const { variables, notFound } = await service.getVariablesByCode(codes, dataset, year, ctx);
    if (codes.length === 0) ctx.enrich.notice('No variable codes were supplied.');
    if (notFound.length > 0) {
      ctx.log.info('Returning partial variable metadata', {
        found: variables.length,
        missing: notFound.length,
      });
      partialLookups.add(1);
      const elsewhere = populationColumnHint(
        dataset,
        year,
        notFound.map(({ code }) => code),
      );
      if (elsewhere) ctx.enrich.notice(elsewhere.hint);
    }

    const universeless = [
      ...new Set(variables.filter((v) => v.universeUnavailable).map((v) => v.code)),
    ];
    if (universeless.length > 0) {
      ctx.enrich.notice(
        `No universe returned for ${universeless.join(', ')}: the Census groups.json for ${dataset} (${year}) could not be read, so their tables may still publish one. A retry returns it for each table that does.`,
      );
    }

    return {
      variables: variables.map((v) => ({
        variable_code: v.code,
        label: v.label,
        ...(v.concept !== undefined && { concept: v.concept }),
        predicate_type: v.predicateType,
        ...(v.universe && { universe: v.universe }),
        ...(v.attributeOf && { attribute_of: v.attributeOf }),
        ...(v.attributeType && { attribute_type: v.attributeType }),
        ...(v.estimateCode && { estimate_code: v.estimateCode }),
        ...(v.moeCode && { moe_code: v.moeCode }),
      })),
      dataset,
      year,
      ...(notFound.length > 0 && { not_found: notFound }),
    };
  },

  format: (result) => {
    const lines: string[] = [`## Variable Metadata — ${result.dataset} (${result.year})\n`];

    for (const v of result.variables) {
      lines.push(`### \`${v.variable_code}\``);
      lines.push(`**Label:** ${v.label}`);
      if (v.concept !== undefined) lines.push(`**Concept:** ${v.concept}`);
      lines.push(`**Type:** ${v.predicate_type}`);
      if (v.universe) lines.push(`**Universe:** ${v.universe}`);
      if (v.attribute_of) lines.push(`**Attribute of:** \`${v.attribute_of}\``);
      if (v.attribute_type) lines.push(`**Attribute type:** ${v.attribute_type}`);
      if (v.moe_code) lines.push(`**MOE sibling:** \`${v.moe_code}\``);
      if (v.estimate_code) lines.push(`**Estimate sibling:** \`${v.estimate_code}\``);
      lines.push('');
    }

    if (result.not_found) {
      lines.push('### Missing variables');
      for (const { code, dataset } of result.not_found) {
        lines.push(
          `- ${escapeMarkdownInline(code)}${dataset ? ` — ${escapeMarkdownInline(dataset)}` : ''}`,
        );
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
