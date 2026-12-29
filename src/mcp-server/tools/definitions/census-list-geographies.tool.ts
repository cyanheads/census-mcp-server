/**
 * @fileoverview Tool to list geography levels available for a Census dataset and year.
 * @module mcp-server/tools/definitions/census-list-geographies
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCensusApiService } from '@/services/census-api/census-api-service.js';
import type { CensusGeographyLevel } from '@/services/census-api/types.js';
import { fileLevels } from '@/services/census-files/census-files.js';
import { POPULATION_FILES } from '@/services/census-files/population.js';
import {
  getVariableCacheService,
  latestYearOf,
  resolveDataset,
} from '@/services/variable-cache/variable-cache-service.js';

/**
 * Distinct `geography_level` values — the count the data tools' `geography_not_supported` message
 * gives. geography.json lists a level once per parent hierarchy (acs/acs5 2024: 65 entries, 43
 * levels), so the entry count would tell a caller a different total for the same dataset-year.
 */
const countLevels = (levels: ReadonlyArray<{ geography_level: string }>) =>
  new Set(levels.map((level) => level.geography_level)).size;

export const censusListGeographies = tool('census_list_geographies', {
  title: 'List Census Geography Levels',
  description:
    'List the geography levels available for a given Census dataset and year, along with the parent geographies each level requires. Use before querying to confirm that the target geography level exists — ACS1 omits many sub-state levels, and not all datasets support tracts or block groups. The geography_level values returned here are the valid inputs to the geography_level parameter in census_query_data and census_compare_geographies.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    dataset: z
      .string()
      .describe(
        'Dataset code (e.g., "acs/acs5", "acs/acs1"). Use census_list_datasets to discover valid values. Case is ignored, and a two-part code can be given by its last part alone — "acs5" is acs/acs5, "pl" is dec/pl. Three-part codes such as acs/acs5/profile must be given in full. The response echoes the resolved code.',
      ),
    year: z
      .number()
      .optional()
      .describe(
        'Vintage year, or estimate year for SAIPE, SAHIE and timeseries/bds. Defaults to the latest year, except pep/components lists all releases by level when omitted.',
      ),
  }),
  // The name census_list_datasets returns the code under.
  inputAliases: { dataset_id: 'dataset' },
  output: z.object({
    geography_levels: z
      .array(
        z
          .object({
            geography_level: z
              .string()
              .describe(
                'Geography level name — the value to pass as geography_level in census_query_data (e.g., "county", "tract", "zip code tabulation area").',
              ),
            requires_parent: z
              .boolean()
              .describe(
                'Whether this level names any parent level. A parent is always mandatory for a concrete FIPS target; some levels drop their innermost parents when the target is "*", which is why a nationwide county query needs no parent_fips while a single county does.',
              ),
            required_parent_levels: z
              .array(z.string())
              .describe(
                'Names of the parent geography levels required when requires_parent is true.',
              ),
            example: z.string().describe('Example FIPS value for this geography level.'),
            available_years: z
              .array(z.number())
              .optional()
              .describe(
                'Releases for this level when listing pep/components without a year. The newest is the default for data calls.',
              ),
          })
          .describe('A single geography level available for this dataset.'),
      )
      .describe(
        'Geography levels supported by this dataset and year, one entry per parent hierarchy: a level published under several hierarchies (county under state, and under a metro area) appears once for each.',
      ),
  }),

  enrichment: {
    dataset: z.string().describe('Dataset queried.'),
    year: z
      .number()
      .describe('Vintage or estimate year queried, or newest listed release for pep/components.'),
    totalLevels: z
      .number()
      .describe(
        'Distinct geography levels available for this dataset and year — the count census_query_data and census_compare_geographies give for an unsupported level. Can be lower than the number of geography_levels entries, which repeat a level per parent hierarchy.',
      ),
  },

  errors: [
    {
      reason: 'dataset_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Dataset code is missing or not recognized, even after case and shorthand resolution.',
      thrownBy: 'service',
      recovery: 'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
    },
    {
      reason: 'year_not_available',
      code: JsonRpcErrorCode.ValidationError,
      when: "The requested year is outside the dataset's available_years, checked before any request as the data tools check it, and the error names the years the dataset serves. Also raised without a year list when a listed year's geography list answers 404.",
      recovery: 'Check available_years in census_list_datasets for valid years for this dataset.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The Census API answered the dataset's geography.json with an HTTP error other than a 404, or with HTML or an unparseable body. A request the Census API refused outright, rather than failing transiently, is marked not retryable.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request if the failure was transient; if the Census API rejected the request outright, retrying it unchanged returns the same status, so change the dataset or year.',
    },
  ],

  async handler(input, ctx) {
    const dataset = resolveDataset(input.dataset);
    const year = input.year ?? latestYearOf(dataset);

    // The vintage table every other dataset+year tool checks, so this tool never lists levels for a
    // year they refuse — some of those still publish a geography.json.
    getVariableCacheService().validateYear(dataset, year);

    ctx.log.info('Listing geography levels', { dataset, year });

    // Only components chooses a default release per level. API hierarchies must stay separate.
    let levels: (CensusGeographyLevel & { releases?: number[] })[];
    if (dataset === 'pep/components' && input.year === undefined) {
      const byName = new Map<string, CensusGeographyLevel & { releases: number[] }>();
      for (const release of POPULATION_FILES[dataset].keys()) {
        for (const level of fileLevels(dataset, release)) {
          const existing = byName.get(level.name);
          if (existing) existing.releases.push(release);
          else byName.set(level.name, { ...level, releases: [release] });
        }
      }
      levels = [...byName.values()];
    } else {
      levels = await getCensusApiService().fetchGeographyLevels(dataset, year, ctx);
    }

    if (levels.length === 0) {
      // A listed year that 404s means the catalog drifted from the API: naming it as available
      // beside "cannot be queried" would contradict itself, so no year list rides along.
      throw ctx.fail('year_not_available', `No geography data found for ${dataset} (${year}).`, {
        dataset,
        year,
      });
    }

    const result = levels.map((level) => {
      const requires = level.requires ?? [];
      const example =
        level.name === 'state'
          ? '06 (California)'
          : level.name === 'county'
            ? '037 (Los Angeles County)'
            : level.name === 'tract'
              ? '010100'
              : level.name === 'block group'
                ? '1'
                : level.name === 'zip code tabulation area'
                  ? '90001'
                  : level.name === 'us'
                    ? '1'
                    : '* (all)';

      return {
        geography_level: level.name,
        ...(level.releases && { available_years: level.releases }),
        requires_parent: requires.length > 0,
        required_parent_levels: requires,
        example,
      };
    });

    ctx.enrich({ dataset, year, totalLevels: countLevels(result) });

    return { geography_levels: result };
  },

  format: (result) => {
    const levels = countLevels(result.geography_levels);
    const entries = result.geography_levels.length;
    const lines: string[] = [
      `## Geography Levels\n`,
      `**${levels} levels available**${
        entries > levels
          ? ` — ${entries} entries, since a level published under more than one parent hierarchy is listed once for each`
          : ''
      }\n`,
    ];
    for (const level of result.geography_levels) {
      lines.push(`### ${level.geography_level}`);
      if (level.available_years)
        lines.push(`**Releases:** ${level.available_years.join(', ')} (latest is the default)`);
      lines.push(
        `**Requires parent:** ${level.requires_parent ? `Yes (${level.required_parent_levels.join(', ')})` : 'No'}`,
      );
      lines.push(`**Example FIPS:** \`${level.example}\`\n`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
