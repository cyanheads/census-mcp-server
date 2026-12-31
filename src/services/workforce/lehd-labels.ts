/**
 * @fileoverview Label files of the Census Bureau's LEHD program, which hold the code meanings and
 * area names the Quarterly Workforce Indicators endpoint leaves out.
 * @module services/workforce/lehd-labels
 */

import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, type RequestContext } from '@cyanheads/mcp-ts-core/utils';
import { CsvError, parse } from 'csv-parse/sync';
import {
  type CensusRequestContext as Context,
  isRetryableFileFailure,
  readCensusText,
  withCensusRetry,
} from '@/services/census-api/census-request.js';

const SCHEMA_URL = 'https://lehd.ces.census.gov/data/schema/latest';

/**
 * Time one file gets, retries included. The largest is 104 KB, and it is read beside a data request
 * that can take longer.
 */
export const LABEL_DEADLINE_MS = 10_000;

/** An area file expands `*` and names areas. Codes the caller lists need neither. */
function unreadable(file: string, cause?: unknown): McpError {
  const retryable = isRetryableFileFailure(cause);
  const step = retryable ? 'Retry the request.' : 'Retrying is unlikely to help.';
  return serviceUnavailable(
    `The LEHD label file ${file} could not be read.`,
    {
      reason: 'upstream_error',
      retryable,
      recovery: {
        hint: file.startsWith('label_geography_')
          ? `${step} Only "*" needs this file: census_query_data still returns figures for area codes listed in geography_fips.`
          : `${step} LEHD serves this file apart from the Census data API.`,
      },
    },
    cause === undefined ? undefined : { cause },
  );
}

/** Code to label. Every file opens with its code column, named for what it codes, then `label`. */
function decode(body: string, column: string, file: string): ReadonlyMap<string, string> {
  let rows: string[][];
  try {
    rows = parse(body, { bom: true, trim: true, skip_empty_lines: true });
  } catch (error) {
    if (error instanceof CsvError) throw unreadable(file, error);
    throw error;
  }
  const [header, ...entries] = rows;
  if (header?.[0] !== column || header[1] !== 'label' || entries.length === 0)
    throw unreadable(file);
  return new Map(entries.map(([code = '', label = '']) => [code, label]));
}

/** Read one label file: a dimension's codes, or one state's areas by postal code. */
export function fetchLehdLabels(
  source: { dimension: string } | { stateAbbr: string },
  scope: { dataset: string; year: number },
  ctx: Context,
): Promise<ReadonlyMap<string, string>> {
  const [file, column] =
    'dimension' in source
      ? [`label_${source.dimension}.csv`, source.dimension]
      : [`label_geography_${source.stateAbbr.toLowerCase()}.csv`, 'geography'];
  return withCensusRetry(
    async ({ signal, remainingMs }) => {
      let response: Response;
      try {
        response = await fetchWithTimeout(
          `${SCHEMA_URL}/${file}`,
          Math.min(5_000, remainingMs),
          ctx as unknown as RequestContext,
          { signal },
        );
      } catch (error) {
        // Only an HTTP answer is this file's own failure. The shared boundary words the others.
        throw error instanceof McpError && error.data?.errorSource === 'FetchHttpError'
          ? unreadable(file, error)
          : error;
      }
      return decode(await readCensusText(response, ctx), column, file);
    },
    {
      operation: 'fetchLehdLabels',
      context: ctx as unknown as RequestContext,
      baseDelayMs: 500,
      signal: ctx.signal,
      deadlineMs: LABEL_DEADLINE_MS,
    },
    ctx,
    { ...scope, fileServer: 'The LEHD file server' },
  );
}
