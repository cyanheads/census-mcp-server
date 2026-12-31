/**
 * @fileoverview Validated public-file cells, before projection into a data tool's requested columns.
 * @module services/census-files/file-row
 */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { CensusDataRow } from '@/services/census-api/types.js';

/** A file row is identified within its summary level, including its parent codes. */
export interface FileRow {
  fips: string;
  geoid: string;
  level: string;
  name: string;
  record: NonNullable<CensusDataRow['record']>;
  values: Record<string, number | string | null>;
}

/** Refuse an unreadable release as a unit before caching any of its rows. */
export function invalidFile() {
  return serviceUnavailable(
    'The Census Bureau file does not match its published layout or period.',
    {
      reason: 'upstream_error',
      retryable: false,
      recovery: { hint: 'Check the release on www2.census.gov or try a different vintage.' },
    },
  );
}

/** An indicator download that arrived empty, cut short or damaged, which the next one can fix. */
export function incompleteDownload(cause?: unknown) {
  return serviceUnavailable(
    'The Census Bureau indicator file could not be unpacked.',
    {
      reason: 'upstream_error',
      retryable: true,
      recovery: {
        hint: 'The Census Bureau download came back empty or incomplete. Retry the request.',
      },
    },
    cause === undefined ? undefined : { cause },
  );
}

/** An indicator file this server can no longer read. Each program has one file, with no vintage to fall back on. */
export function changedLayout(cause?: unknown) {
  return serviceUnavailable(
    'The Census Bureau indicator file does not match the layout this server reads.',
    {
      reason: 'upstream_error',
      retryable: false,
      recovery: {
        hint: "The file at www.census.gov/econ_datasets/ has changed layout. Retrying won't help.",
      },
    },
    cause === undefined ? undefined : { cause },
  );
}

/** A missing field is a layout error. An empty field is still a published cell. */
export function fieldAt(row: string[], at: number): string {
  const value = row[at];
  if (value === undefined) throw invalidFile();
  return value;
}

/** Empty cells are unknown, including blanks among reported-only permits. */
export function measure(text: string, fractional = false): number | null {
  if (!text) return null;
  const number = Number(text);
  if (!Number.isFinite(number) || (!fractional && !Number.isSafeInteger(number)))
    throw invalidFile();
  return number;
}
