/**
 * @fileoverview Keyless Census Bureau downloads, discovery and projections shared by both data tools.
 * @module services/census-files/census-files
 */
import { McpError, notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout, type RequestContext } from '@cyanheads/mcp-ts-core/utils';
import { CsvError, parse } from 'csv-parse/sync';
import {
  type CensusRequestContext,
  censusRemainingMs,
  withCensusRetry,
} from '@/services/census-api/census-request.js';
import type { CensusDataRow, CensusGeographyLevel } from '@/services/census-api/types.js';
import { type FileRow, invalidFile } from './file-row.js';
import { CBSA, parsePermits, permitSources, permitVariables } from './permits.js';
import { POPULATION_FILES, parsePopulation, populationVariables } from './population.js';

type FileDataset = keyof typeof POPULATION_FILES | 'bps';
interface FileQuery {
  countyFips?: string;
  dataset: string;
  geographyFips: string;
  geographyLevel: string;
  parentFips?: string;
  variables: string[];
  year: number;
}

/** File sources have local metadata and never call an API-key endpoint. */
export function isFileDataset(dataset: string): dataset is FileDataset {
  return dataset === 'bps' || Object.hasOwn(POPULATION_FILES, dataset);
}

/** Local columns use the same spelling and label search as the API dictionaries. */
export function fileVariables(dataset: FileDataset) {
  return dataset === 'bps' ? permitVariables : populationVariables(dataset);
}

/** Only list summary levels represented by whole geographies in this vintage. */
export function fileLevels(dataset: FileDataset, year: number): CensusGeographyLevel[] {
  const state = { name: 'state', geoLevelDisplay: '040' };
  const withinState = { requires: ['state'], wildcard: ['state'], optionalWithWCFor: 'state' };
  const county = { name: 'county', geoLevelDisplay: '050', ...withinState };
  if (dataset === 'pep/components') return [state, county];
  if (dataset === 'pep/subcounty')
    return [
      { name: 'place', geoLevelDisplay: '162', ...withinState },
      {
        name: 'county subdivision',
        geoLevelDisplay: '061',
        requires: ['state', 'county'],
        wildcard: ['state', 'county'],
        optionalWithWCFor: 'state',
      },
    ];
  return [
    state,
    ...(year >= 1990 ? [county] : []),
    { name: 'place', geoLevelDisplay: 'BPS', ...withinState },
    { name: CBSA, geoLevelDisplay: '310' },
  ];
}

const BPS_BASE = 'https://www2.census.gov/econ/bps/';
const DOWNLOAD_DEADLINE_MS = 40_000;

function decodeRows(body: string) {
  try {
    return parse(body, { trim: true, skip_empty_lines: true, relax_column_count: true });
  } catch (error) {
    if (error instanceof CsvError) throw invalidFile();
    throw error;
  }
}

function download<T>(
  url: string,
  signal: AbortSignal,
  ctx: CensusRequestContext,
  params: FileQuery,
  decode: (body: string) => T,
) {
  const context = ctx as unknown as RequestContext;
  return withCensusRetry(
    async (attempt) => {
      let bytes: ArrayBuffer;
      try {
        const response = await fetchWithTimeout(
          url,
          Math.min(15000, attempt.remainingMs),
          context,
          { signal: attempt.signal },
        );
        bytes = await response.arrayBuffer();
      } catch (error) {
        signal.throwIfAborted();
        const status = error instanceof McpError ? error.data?.status : undefined;
        throw serviceUnavailable(
          'A Census Bureau download failed.',
          {
            reason: 'upstream_error',
            retryable:
              typeof status !== 'number' || status >= 500 || status === 408 || status === 429,
            recovery: { hint: 'Retry when the Census Bureau file is available.' },
          },
          { cause: error },
        );
      }
      signal.throwIfAborted();
      return decode(new TextDecoder('latin1').decode(bytes));
    },
    { operation: 'CensusFiles.download', signal, deadlineMs: DOWNLOAD_DEADLINE_MS, context },
    { signal },
    params,
  );
}

/** File downloads and directory listings have different freshness requirements. */
export class CensusFiles {
  private readonly files = new BoundedCache<FileRow[]>({
    name: 'census-files',
    maxBytes: 192 * 1024 * 1024,
    ttlMs: 24 * 60 * 60 * 1000,
  });
  private readonly listings = new BoundedCache<string[]>({
    name: 'census-permit-listings',
    maxBytes: 1024 * 1024,
    ttlMs: 60 * 60 * 1000,
  });

  private async sources(
    params: FileQuery,
    dataset: FileDataset,
    ctx: CensusRequestContext,
    signal: AbortSignal,
  ) {
    if (dataset !== 'bps')
      return [
        {
          url: `https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/${POPULATION_FILES[dataset]}`,
          month: undefined,
        },
      ];
    const { year, geographyLevel, parentFips } = params;
    const sources = permitSources(geographyLevel, year, params.geographyFips, parentFips);
    if (!sources.length) return [];
    let month: string | undefined;
    // Final annual files are immutable. Only an open year needs the live publication indexes.
    if (year > 2025) {
      const listings = await Promise.all(
        sources.map((source) => {
          const directory = BPS_BASE + source.slice(0, source.lastIndexOf('/') + 1);
          const prefix = source.slice(source.lastIndexOf('/') + 1);
          return this.listings.getOrLoad(
            directory,
            (loadSignal) =>
              download(directory, loadSignal, ctx, params, (body) => {
                const periods: string[] = [];
                for (const [, filePrefix, period] of body.matchAll(
                  /href="([a-z]+)(\d{4}[ay])\.txt"/gi,
                )) {
                  if (filePrefix === prefix && period) periods.push(period);
                }
                if (!periods.length) throw invalidFile();
                return periods;
              }),
            { signal },
          );
        }),
      );
      if (!listings.every((list) => list.includes(`${year}a`))) {
        const months = Array.from({ length: 12 }, (_, i) => String(12 - i).padStart(2, '0'));
        month = months.find((m) =>
          listings.every((list) => list.includes(`${String(year).slice(2)}${m}y`)),
        );
        if (!month)
          throw serviceUnavailable(
            'No common year-to-date period was found in the Census Bureau permit listings.',
            {
              reason: 'upstream_error',
              retryable: true,
              recovery: {
                hint: 'Try a completed year or retry after all regions publish the same period.',
              },
            },
          );
      }
    }
    const suffix = month ? `${String(year).slice(2)}${month}y` : `${year}a`;
    return sources.map((source) => ({ url: `${BPS_BASE}${source}${suffix}.txt`, month }));
  }

  /** Project columns only after validating the complete source and selecting the requested scope. */
  async query(
    dataset: FileDataset,
    params: FileQuery,
    ctx: CensusRequestContext,
  ): Promise<CensusDataRow[]> {
    const { year, geographyLevel: level, variables, parentFips, countyFips } = params;
    const known = new Set(fileVariables(dataset).map((v) => v.code));
    const missing = variables.filter((code) => !known.has(code));
    if (missing.length)
      throw notFound(`Unknown variables in ${dataset} (${year}): ${missing.join(', ')}.`, {
        reason: 'variable_not_found',
        dataset,
        year,
        recovery: {
          hint: 'Use census_search_variables with this dataset to find published column names.',
        },
      });
    const controller = new AbortController();
    const signal = AbortSignal.any([ctx.signal, controller.signal]);
    const waitMs = Math.min(DOWNLOAD_DEADLINE_MS, censusRemainingMs(ctx, params));
    const timeout = setTimeout(() => controller.abort(), waitMs);
    try {
      const sources = await this.sources(params, dataset, ctx, signal);
      const files = await Promise.all(
        sources.map(({ url, month }) =>
          this.files.getOrLoad(
            url,
            (loadSignal) =>
              download(url, loadSignal, ctx, params, (body) => {
                const rows = decodeRows(body);
                const result =
                  dataset === 'bps'
                    ? parsePermits(level, year, month, rows)
                    : parsePopulation(dataset, rows);
                if (!result.length || new Set(result.map((r) => r.geoid)).size !== result.length)
                  throw invalidFile();
                const source = { code: url, label: 'U.S. Census Bureau' };
                for (const row of result) row.record.SOURCE = source;
                return result;
              }),
            { signal },
          ),
        ),
      );
      signal.throwIfAborted();
      const wanted = new Set(params.geographyFips.split(',').map((s) => s.trim()));
      const result: CensusDataRow[] = [];
      for (const file of files) {
        for (const { level: rowLevel, geoid, fips, name, record, values } of file) {
          if (level !== rowLevel) continue;
          if (parentFips && parentFips !== '*' && !geoid.startsWith(parentFips)) continue;
          if (countyFips && countyFips !== '*' && geoid.slice(2, 5) !== countyFips) continue;
          const place = record.PLACE?.code;
          if (
            !wanted.has('*') &&
            !wanted.has(fips) &&
            !wanted.has(geoid) &&
            !(place && (wanted.has(place) || wanted.has(geoid.slice(0, 2) + place)))
          )
            continue;
          const cells: CensusDataRow['variables'] = Object.create(null);
          for (const code of variables) {
            const value = values[code];
            if (value === undefined) throw invalidFile();
            cells[code] =
              typeof value === 'string'
                ? { estimate: null, value, suppressed: false }
                : { estimate: value, suppressed: false };
          }
          result.push({
            geographyName: name,
            geographyGeoid: geoid,
            geographyFips: fips,
            record: structuredClone(record),
            variables: cells,
          });
        }
      }
      return result.sort((a, b) => a.geographyGeoid.localeCompare(b.geographyGeoid));
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (signal.aborted)
        throw serviceUnavailable(
          'The Census Bureau files did not arrive within the request deadline.',
          { reason: 'upstream_error', retryable: true },
          { cause: error },
        );
      throw error;
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
}
