/**
 * @fileoverview Alternate geography scope shared by the data and comparison tools.
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getCensusApiService } from '@/services/census-api/census-api-service.js';
import type { CensusRequestContext } from '@/services/census-api/census-request.js';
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
