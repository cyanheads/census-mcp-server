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
import type { FileSource } from './file-source.js';
import { CBSA, parsePermits, permitSources, permitVariables } from './permits.js';
import {
  isPopulationDataset,
  POPULATION_FILES,
  parsePopulation,
  populationPath,
  populationVariables,
} from './population.js';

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
  return dataset === 'bps' || isPopulationDataset(dataset);
}

/** Local columns use the same spelling and label search as the API dictionaries. */
export function fileVariables(dataset: FileDataset, year: number) {
  return dataset === 'bps' ? permitVariables : populationVariables(dataset, year);
}

/** Only list summary levels represented by whole geographies in this vintage. */
export function fileLevels(dataset: FileDataset, year: number): CensusGeographyLevel[] {
  const state = { name: 'state', geoLevelDisplay: '040' };
  const withinState = { requires: ['state'], wildcard: ['state'], optionalWithWCFor: 'state' };
  const county = { name: 'county', geoLevelDisplay: '050', ...withinState };
  const cbsa = { name: CBSA, geoLevelDisplay: '310' };
  if (dataset === 'pep/components')
    return year === 2026
      ? [{ name: 'us', geoLevelDisplay: '010' }, { name: 'region', geoLevelDisplay: '020' }, state]
      : [state, county, cbsa];
  if (dataset === 'pep/subcounty')
    return [
      ...(year === 2025 ? [] : [state, county]),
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
    cbsa,
  ];
}

/**
 * Every distinct geography level a population dataset publishes across all its releases, with the
 * release years that carry each level (oldest first, matching `POPULATION_FILES`).
 */
export function fileLevelsAcrossReleases(
  dataset: keyof typeof POPULATION_FILES,
): Array<CensusGeographyLevel & { releases: number[] }> {
  const byName = new Map<string, CensusGeographyLevel & { releases: number[] }>();
  for (const release of POPULATION_FILES[dataset].keys()) {
    for (const level of fileLevels(dataset, release)) {
      const existing = byName.get(level.name);
      if (existing) existing.releases.push(release);
      else byName.set(level.name, { ...level, releases: [release] });
    }
  }
  return [...byName.values()];
}

const EITHER = new Intl.ListFormat('en', { type: 'disjunction' });
const NAME_COLUMNS = new Set(['NAME', 'STNAME', 'CTYNAME']);

/** The column that names a `pep/components` row at one level of one release. */
function nameColumn(year: number, level: string | undefined) {
  if (year === 2026 || level === CBSA) return 'NAME';
  return level === 'county' ? 'CTYNAME with STNAME' : 'STNAME';
}

/**
 * Where a population dataset publishes columns this release or level lacks. The `pep/components`
 * releases serve different levels under different names, so a step names a release only for a level
 * it covers. `placed` holds the codes the hint accounts for. A lookup has no level.
 */
export function populationColumnHint(
  dataset: string,
  year: number,
  missing: readonly string[],
  level?: string,
): { hint: string; placed: Set<string> } | undefined {
  if (!isPopulationDataset(dataset)) return;
  const published = [...POPULATION_FILES[dataset].keys()].flatMap((release) =>
    fileLevels(dataset, release).map(({ name }) => ({
      release,
      name,
      codes: new Set(populationVariables(dataset, release, name).map((v) => v.code)),
    })),
  );
  const steps = new Map<string, string[]>();
  for (const code of missing) {
    const homes = published.filter(({ codes }) => codes.has(code));
    if (!homes.length) continue;
    const releases = (at: typeof homes) =>
      EITHER.format(new Set(at.map(({ release }) => `${release}`)));
    const column =
      dataset === 'pep/components' && NAME_COLUMNS.has(code) ? nameColumn(year, level) : undefined;
    const sameLevel = homes.filter(
      ({ release, name }) => release !== year && (!level || name === level),
    );
    const here = homes.filter(({ release }) => release === year);
    const levels = EITHER.format((here.length ? here : homes).map(({ name }) => `"${name}"`));
    const step = sameLevel.length
      ? `Use year: ${releases(sameLevel)}${column ? `, or ${column} in this release,` : ''} for`
      : column
        ? `Use ${column} in place of`
        : `Use ${here.length ? '' : `year: ${releases(homes)} and `}geography_level ${levels} for`;
    steps.set(step, [...(steps.get(step) ?? []), code]);
  }
  if (!steps.size) return;
  return {
    hint: [...steps].map(([step, codes]) => `${step} ${codes.join(', ')}.`).join(' '),
    placed: new Set([...steps.values()].flat()),
  };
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
          url: `https://www2.census.gov/programs-surveys/popest/datasets/${populationPath(dataset, params.year, params.geographyLevel)}`,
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
  ): Promise<{ rows: CensusDataRow[]; sources: FileSource[]; stateHasRows: boolean }> {
    const { year, geographyLevel: level, variables, parentFips, countyFips } = params;
    const columns = dataset === 'bps' ? permitVariables : populationVariables(dataset, year, level);
    const known = new Set(columns.map((v) => v.code));
    const missing = variables.filter((code) => !known.has(code));
    if (missing.length) {
      const elsewhere = populationColumnHint(dataset, year, missing, level);
      const hint = [
        elsewhere?.hint,
        missing.every((code) => elsewhere?.placed.has(code))
          ? ''
          : 'Use census_search_variables with this dataset and year to find published column names.',
      ]
        .filter(Boolean)
        .join(' ');
      throw notFound(
        `Unknown variables at ${level} in ${dataset} (${year}): ${missing.join(', ')}.`,
        {
          reason: 'variable_not_found',
          dataset,
          year,
          recovery: { hint },
        },
      );
    }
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
                    : parsePopulation(dataset, year, level, rows);
                // The US and the Northeast region both have code 1.
                if (
                  !result.length ||
                  new Set(result.map((r) => `${r.level}:${r.geoid}`)).size !== result.length
                )
                  throw invalidFile();
                return result;
              }),
            { signal },
          ),
        ),
      );
      signal.throwIfAborted();
      const wanted = new Set(params.geographyFips.split(',').map((s) => s.trim()));
      const result: CensusDataRow[] = [];
      let stateHasRows = false;
      for (const file of files) {
        for (const { level: rowLevel, geoid, fips, name, record, values } of file) {
          if (level !== rowLevel) continue;
          if (parentFips && parentFips !== '*' && !geoid.startsWith(parentFips)) continue;
          stateHasRows = true;
          if (countyFips && countyFips !== '*') {
            const county =
              dataset === 'bps' && level === 'place' ? record.COUNTY?.code : geoid.slice(2, 5);
            if (county !== countyFips) continue;
          }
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
            ...(Object.keys(record).length && { record: structuredClone(record) }),
            variables: cells,
          });
        }
      }
      return {
        rows: result.sort((a, b) => a.geographyGeoid.localeCompare(b.geographyGeoid)),
        sources: sources.map(({ url, month }) => ({
          url,
          publisher: 'U.S. Census Bureau',
          year,
          ...(dataset === 'bps' && {
            period: month ? 'year_to_date' : 'annual',
            last_month: `${year}-${month ?? '12'}`,
          }),
        })),
        stateHasRows,
      };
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
