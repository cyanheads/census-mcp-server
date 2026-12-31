/**
 * @fileoverview Public-file provenance, permit periods and superseded releases shared by both Census data tools.
 * @module mcp-server/tools/file-sources
 */
import { z } from '@cyanheads/mcp-ts-core';
import { type FileSource, fileSourceSchema } from '@/services/census-files/file-source.js';

/** Each page cites the full set of files contributing to the result. */
export const fileSourcesSchema = z
  .array(fileSourceSchema)
  .optional()
  .describe(
    'Distinct Census files read for the result across all years and regions, before pagination. Omitted on API datasets.',
  );

/** Levels the 2026 population release covers. A release for counties or metro areas adds them here. */
const LEVELS_REVISED_IN_2026 = new Set(['us', 'region', 'state']);

/**
 * The newer population releases that supersede a result. Each revises every estimate since the 2020
 * census, so neither pep/charv sentence depends on the estimate YEAR. They are separate notices, so
 * a query over several vintages states each once with the years it applies to.
 */
function revisedReleases(dataset: string, level: string, year: number): string[] {
  if (dataset === 'pep/components' && level === 'state' && year === 2025)
    return [
      'The 2026 release revises the 2025 state figures. Use year 2026 for the revised series.',
    ];
  if (dataset !== 'pep/charv') return [];
  return [
    ...(year === 2023
      ? ['The 2025 release revises these estimates. Use year 2025 for the revised series.']
      : []),
    ...(LEVELS_REVISED_IN_2026.has(level)
      ? [
          'The 2026 release revises the population totals at this level. pep/components year 2026 has them, without age, sex, race or Hispanic origin detail.',
        ]
      : []),
  ];
}

/** One release can revise earlier estimates, or cover a partial year across all requested regions. */
export function releaseNotices(
  sources: FileSource[] | undefined,
  dataset: string,
  level: string,
  year: number,
): string[] {
  const notices = revisedReleases(dataset, level, year);
  const first = sources?.[0];
  if (first?.period !== 'year_to_date' || !first.last_month) return notices;
  const month = new Date(`${first.last_month}-01T00:00:00Z`).toLocaleString('en-US', {
    month: 'long',
    timeZone: 'UTC',
  });
  const span = month === 'January' ? month : `January–${month}`;
  return [
    ...notices,
    `Year-to-date permit totals cover ${span} ${first.year}. Annual totals cover the full year and may include revisions.`,
  ];
}

/** Render every field once, including the machine-readable period and final month. */
export function renderFileSources(sources: FileSource[] | undefined): string[] {
  if (!sources?.length) return [];
  return [
    '**Sources**',
    ...sources.map(
      ({ publisher, program, year, period, last_month, updated, last_period, url }) =>
        `- [${publisher}](<${url}>)${program ? `, ${program}` : ''}, ${year}${period ? `, ${period} through ${last_month}` : ''}${updated ? `, updated ${updated}` : ''}${last_period ? `, data through ${last_period}` : ''}`,
    ),
    '',
  ];
}
