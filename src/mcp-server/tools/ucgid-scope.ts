/**
 * @fileoverview Alternate geography scope shared by the data and comparison tools.
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getCensusApiService } from '@/services/census-api/census-api-service.js';
import type { CensusRequestContext } from '@/services/census-api/census-request.js';
import type { CensusDataRow } from '@/services/census-api/types.js';
import { getVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

/** One parent GEO_ID with its vintage variant and one seven-character child summary identifier. */
export const ucgidInput = z
  .string()
  .trim()
  .regex(/^pseudo\([A-Z0-9]{7}US[A-Z0-9]*\$[A-Z0-9]{7}\)$/)
  .optional()
  .describe(
    'One Census geography collection, e.g. "pseudo(310M700US42660$0500000)" for counties in the Seattle metro area. Use the parent’s fully qualified GEO_ID from the Census data, including its variant. Child identifiers include 0500000 (county), 1400000 (tract), 1600000 (place), and 8600000 (ZCTA). Omit geography_level and the other geography scope inputs. Child data cover the full geography, including geographies that only partially intersect the parent. Some dataset vintages do not support ucgid.',
  );

/** Older voting district collections have separate codes for direct requests. */
export const directGeographyFields = z.object({
  direct_geography_fips: z
    .string()
    .optional()
    .describe(
      'Raw VTD code for a dec/pl 2000 or 2010 voting district collection. For codes containing a period or slash use direct_geography_geoid in census_compare_geographies. Otherwise omit ucgid in census_query_data, set geography_level to "voting district", pass this code unchanged as geography_fips and use the first two and next three digits of geography_geoid as parent_fips and county_fips.',
    ),
  direct_geography_geoid: z
    .string()
    .optional()
    .describe(
      'State, county and direct_geography_fips together. Use in geographies for a voting district comparison scoped by within (state) and within_county (county). With ucgid keep using geography_geoid.',
    ),
});

/** Preserve collection identifiers even when no direct code can be established. */
export function geographyFields(row: CensusDataRow) {
  return {
    geography_name: row.geographyName,
    geography_fips: row.geographyFips,
    geography_geoid: row.geographyGeoid,
    ...(row.directGeography && {
      direct_geography_fips: row.directGeography.fips,
      direct_geography_geoid: row.directGeography.geoid,
    }),
  };
}

/** Keep both pairs together on the text surface. */
export function renderGeographyCodes(
  row: z.infer<typeof directGeographyFields> & { geography_fips: string; geography_geoid: string },
) {
  const lines = [`**FIPS:** \`${row.geography_fips}\` · **GEOID:** \`${row.geography_geoid}\``];
  if (row.direct_geography_fips !== undefined) {
    lines.push(
      `**Direct FIPS:** \`${row.direct_geography_fips}\` · **Direct GEOID:** \`${row.direct_geography_geoid}\``,
    );
  }
  return lines;
}

/** Only the current page needs follow-up instructions for the codes it displays. */
export function directVtdNotices(rows: z.infer<typeof directGeographyFields>[]): string[] {
  const notices: string[] = [];
  if (rows.some((row) => row.direct_geography_fips === undefined)) {
    notices.push(
      'Direct voting district codes are unavailable for some rows on this page. Retry with fewer variables to leave room for VTD under the 50-column limit, or call census_query_data in the same vintage without ucgid, using geography_level "voting district", geography_fips "*", parent_fips (state) and county_fips. Include GEO_ID to match the district. If the listing also lacks a code, keep using ucgid.',
    );
  }
  if (rows.some(({ direct_geography_fips: code }) => code?.includes('.') || code?.includes('/'))) {
    notices.push(
      'The Census API rejects a period or slash in a direct voting district query. For those codes call census_compare_geographies without ucgid, with geography_level "voting district", within (state), within_county (county) and the direct_geography_geoid in geographies.',
    );
  }
  return notices;
}

/** Errors shared by the tools before the upstream data request. */
export const ucgidScopeErrors = [
  {
    reason: 'ucgid_scope_conflict',
    code: JsonRpcErrorCode.ValidationError,
    when: 'ucgid is combined with a nonblank standard geography scope input.',
    recovery:
      'Pass ucgid by itself as the geography scope, or remove it and use the standard geography inputs.',
    thrownBy: 'service',
  },
  {
    reason: 'ucgid_not_supported',
    code: JsonRpcErrorCode.ValidationError,
    when: 'The dataset vintage does not declare the ucgid predicate.',
    recovery:
      'Use geography_level and the standard geography inputs, or choose a vintage that declares ucgid in variables.json.',
    thrownBy: 'service',
  },
] as const;

/** Check collection availability and resolve the requested child's level name for row handling. */
export async function resolveUcgidLevel(
  ucgid: string,
  competingScopes: Record<string, string | undefined>,
  dataset: string,
  year: number,
  ctx: CensusRequestContext,
): Promise<string> {
  const scopes = Object.entries(competingScopes)
    .filter(([, value]) => value?.trim())
    .map(([scope]) => scope);
  if (scopes.length > 0) {
    throw validationError(`ucgid cannot be combined with ${scopes.join(', ')}.`, {
      reason: 'ucgid_scope_conflict',
      scopes,
      recovery: { hint: ucgidScopeErrors[0].recovery },
    });
  }

  if (!(await getVariableCacheService().supportsUcgid(dataset, year, ctx))) {
    throw validationError(`${dataset} (${year}) does not support collection queries.`, {
      reason: 'ucgid_not_supported',
      dataset,
      year,
      recovery: { hint: ucgidScopeErrors[1].recovery },
    });
  }

  const childSummaryLevel = ucgid.slice(-8, -5);
  const levels = await getCensusApiService().fetchGeographyLevels(dataset, year, ctx);
  const level = levels.find((entry) => entry.geoLevelDisplay === childSummaryLevel);
  return level?.name.toLowerCase() ?? `summary level ${childSummaryLevel}`;
}

/** Recovery when a valid collection request returned no rows. */
export const emptyUcgidHint =
  'Check the parent with GEO_ID in the same dataset vintage and verify the child summary identifier. A vintage that declares ucgid may still publish no rows for that collection.';
