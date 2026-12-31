/**
 * @fileoverview The years and periods a data tool call reads from an indicator file (`eits/*`).
 * @module mcp-server/tools/indicator-scope
 */
import type { CensusRequestContext } from '@/services/census-api/census-request.js';
import {
  type IndicatorSelection,
  selectIndicatorYears,
} from '@/services/census-files/indicator-years.js';
import { isIndicatorDataset } from '@/services/census-files/indicators.js';
import { getVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

/**
 * What `year`, `years` or `PERIOD` selects on an `eits/*` dataset, else the year of the newest period
 * in its file. Undefined on every other dataset. Downloads the file when it is not held.
 *
 * @throws {McpError} `year_not_available` before any download, and what `selectIndicatorYears` throws.
 */
export async function selectIndicatorScope(
  dataset: string,
  input: Parameters<typeof selectIndicatorYears>[1],
  ctx: CensusRequestContext,
): Promise<IndicatorSelection | undefined> {
  if (!isIndicatorDataset(dataset)) return;
  if (input.year !== undefined) getVariableCacheService().validateYear(dataset, input.year);
  return await selectIndicatorYears(dataset, input, ctx);
}
