/**
 * @fileoverview The five Census indicator files cut to a few periods, and the zip each is served in.
 * Every table in `tests/fixtures/eits` is as published (files read 2026-12-31): only `DATA` rows of
 * other periods are gone.
 * @module tests/helpers/indicator-files
 */
import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import { vi } from 'vitest';
import { parseIndicatorFile } from '@/services/census-files/indicator-file.js';
import type { IndicatorDataset } from '@/services/census-files/indicators.js';

const PROGRAMS = {
  'eits/resconst': 'RESCONST',
  'eits/ressales': 'RESSALES',
  'eits/marts': 'MARTS',
  'eits/hv': 'HV',
  'eits/bfs': 'BFS',
} as const satisfies Record<IndicatorDataset, string>;

export const INDICATOR_DATASETS = Object.keys(PROGRAMS) as IndicatorDataset[];

/** The day the fixtures were read, for tests that omit a year. */
export const READ_ON = new Date('2026-12-31T12:00:00Z');

/** A file's text, its CRLF rows and LF blank lines as published. */
export function indicatorCsv(dataset: IndicatorDataset): string {
  return readFileSync(
    new URL(`../fixtures/eits/${PROGRAMS[dataset]}-mf.csv`, import.meta.url),
    'latin1',
  );
}

export function indicatorFile(dataset: IndicatorDataset, csv = indicatorCsv(dataset)) {
  return parseIndicatorFile(dataset, Buffer.from(csv, 'latin1'));
}

/** One zip entry, whose directory record can be made to lie about it. */
interface Entry {
  crc?: number;
  data: Uint8Array;
  method?: number;
  name: string;
  size?: number;
}

/** A zip of deflated entries, or stored ones where `method` says so. */
export function zipOf(...entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { data, name, method = 8, size = data.length, crc = crc32(data) } of entries) {
    const packed = method === 8 ? deflateRawSync(data) : Buffer.from(data);
    const label = Buffer.from(name, 'latin1');
    // A local header's extra field can differ from the directory's, so give it one the other lacks.
    const extra = Buffer.from([0, 0, 0, 0]);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(label.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(method, 10);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(packed.length, 20);
    record.writeUInt32LE(size, 24);
    record.writeUInt16LE(label.length, 28);
    record.writeUInt32LE(offset, 42);
    locals.push(local, label, extra, packed);
    directory.push(record, label);
    offset += local.length + label.length + extra.length + packed.length;
  }
  const records = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(records.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, records, end]);
}

/** The download as served: the CSV, then a readme under an absolute path. */
export function indicatorZip(dataset: IndicatorDataset, csv = indicatorCsv(dataset)): Buffer {
  return zipOf(
    { name: `${PROGRAMS[dataset]}-mf.csv`, data: Buffer.from(csv, 'latin1') },
    { name: '/README', data: Buffer.from('About this file') },
  );
}

/** Serve the fixtures at the Census Bureau's address and nothing anywhere else. */
export function serveIndicators() {
  const request = vi.fn(async (input: string | URL) => {
    const url = new URL(input);
    const code = url.searchParams.get('programCode');
    const dataset = INDICATOR_DATASETS.find((name) => PROGRAMS[name] === code);
    if (`${url.origin}${url.pathname}` !== 'https://www.census.gov/econ_getzippedfile/' || !dataset)
      throw new Error(`Unexpected request: ${url}`);
    return new Response(new Uint8Array(indicatorZip(dataset)));
  });
  vi.stubGlobal('fetch', request);
  return request;
}
