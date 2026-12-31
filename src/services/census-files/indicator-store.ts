/**
 * @fileoverview The parsed indicator files, held once for the data tools and the variable dictionary.
 * @module services/census-files/indicator-store
 */
import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import type { CensusRequestContext } from '@/services/census-api/census-request.js';
import { download, withFileDeadline } from './file-download.js';
import { type IndicatorFile, parseIndicatorFile } from './indicator-file.js';
import { type IndicatorDataset, indicatorEntry, indicatorUrl } from './indicators.js';
import { readZipEntry } from './zip-entry.js';

/** Four times the largest file on 2026-12-31. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** An hour, not the day other files keep: these are read on the morning they are replaced. */
const files = new BoundedCache<IndicatorFile>({
  name: 'census-indicators',
  maxBytes: 64 * 1024 * 1024,
  ttlMs: 60 * 60 * 1000,
});

/** Start empty, with any download still running left out. */
export function resetIndicatorFiles(): void {
  files.clear();
}

/**
 * A program's file, downloaded without a key when none newer than an hour is held.
 *
 * @throws {McpError} `upstream_error` for a failed, damaged or unreadable download, which is not kept.
 */
export async function loadIndicatorFile(
  dataset: IndicatorDataset,
  ctx: CensusRequestContext,
): Promise<IndicatorFile> {
  const url = indicatorUrl(dataset);
  const held = files.get(url);
  if (held) return held;
  const scope = { dataset, year: new Date().getUTCFullYear() };
  return await withFileDeadline(ctx, scope, (signal) =>
    files.getOrLoad(
      url,
      (loadSignal) =>
        download(url, loadSignal, ctx, scope, (body) => {
          const entry = readZipEntry(body, indicatorEntry(dataset), MAX_FILE_BYTES);
          const file = parseIndicatorFile(dataset, entry);
          if (file.unnamed.length > 0)
            ctx.log.warning('Left out indicator geographies this server has no code for', {
              dataset,
              geographies: [...file.unnamed],
            });
          return file;
        }),
      { signal },
    ),
  );
}
