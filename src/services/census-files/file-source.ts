/**
 * @fileoverview Provenance for one published Census file, independent of its rows.
 * @module services/census-files/file-source
 */
import { z } from '@cyanheads/mcp-ts-core';

/** The publisher and release apply to the whole file, even on an empty page. */
export const fileSourceSchema = z
  .object({
    url: z.string().describe('Census Bureau download URL.'),
    publisher: z.literal('U.S. Census Bureau').describe('Publisher of the file.'),
    year: z.number().int().describe('Population release year or permit survey year.'),
    period: z
      .enum(['annual', 'year_to_date'])
      .optional()
      .describe('Permit totals are final annual or cumulative year to date.'),
    last_month: z.string().optional().describe('Last month included in permit totals (YYYY-MM).'),
  })
  .describe('One Census download and the release or survey period it covers.');

/** Metadata shared by all rows from a file. */
export type FileSource = z.infer<typeof fileSourceSchema>;
