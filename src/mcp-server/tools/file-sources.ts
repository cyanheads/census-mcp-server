/**
 * @fileoverview Public-file provenance and permit periods shared by both Census data tools.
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

/** One release can revise earlier estimates, or cover a partial year across all requested regions. */
export function fileReleaseNotice(
  sources: FileSource[] | undefined,
  dataset: string,
  level: string,
  year: number,
) {
  if (dataset === 'pep/components' && level === 'state' && year === 2025)
    return 'The 2026 release revises the 2025 state figures. Use year 2026 for the revised series.';
  const first = sources?.[0];
  if (first?.period !== 'year_to_date' || !first.last_month) return;
  const month = new Date(`${first.last_month}-01T00:00:00Z`).toLocaleString('en-US', {
    month: 'long',
    timeZone: 'UTC',
  });
  const span = month === 'January' ? month : `January–${month}`;
  return `Year-to-date permit totals cover ${span} ${first.year}. Annual totals cover the full year and may include revisions.`;
}

/** Render every field once, including the machine-readable period and final month. */
export function renderFileSources(sources: FileSource[] | undefined): string[] {
  if (!sources?.length) return [];
  return [
    '**Sources**',
    ...sources.map(
      ({ publisher, year, period, last_month, url }) =>
        `- [${publisher}](<${url}>), ${year}${period ? `, ${period} through ${last_month}` : ''}`,
    ),
    '',
  ];
}
