/**
 * @fileoverview One deflated entry of a zip held in memory, checked against its directory record.
 * @module services/census-files/zip-entry
 */
import { crc32, inflateRawSync } from 'node:zlib';
import { changedLayout, incompleteDownload } from './file-row.js';

const END_OF_DIRECTORY = Buffer.from([0x50, 0x4b, 5, 6]);
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const DEFLATED = 8;

/**
 * The bytes of the entry called exactly `name`, at most `maxBytes` of them. An entry name is only
 * compared, never used as a path. The size the directory declares bounds the inflation, so an entry
 * that holds more than it declares stops there.
 *
 * @throws {McpError} `upstream_error`: retryable for a body that is no whole zip, or whose entry
 *   fails its size or checksum; not retryable for a zip without a deflated `name` within `maxBytes`.
 */
export function readZipEntry(zip: Uint8Array, name: string, maxBytes: number): Buffer {
  const bytes = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = bytes.lastIndexOf(END_OF_DIRECTORY);
  if (end < 0 || end + 22 > bytes.length) throw incompleteDownload();

  let at = bytes.readUInt32LE(end + 16);
  for (let left = bytes.readUInt16LE(end + 10); left > 0; left--) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== DIRECTORY_ENTRY) throw incompleteDownload();
    const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
    if (bytes.toString('latin1', at + 46, nameEnd) !== name) {
      at = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
      continue;
    }

    const size = bytes.readUInt32LE(at + 24);
    if (bytes.readUInt16LE(at + 10) !== DEFLATED || size > maxBytes) throw changedLayout();
    const local = bytes.readUInt32LE(at + 42);
    if (local + 30 > at || bytes.readUInt32LE(local) !== LOCAL_HEADER) throw incompleteDownload();
    // The local header's own lengths: its extra field can differ from the directory's.
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const packed = bytes.subarray(start, start + bytes.readUInt32LE(at + 20));

    let entry: Buffer;
    try {
      entry = inflateRawSync(packed, { maxOutputLength: size });
    } catch (error) {
      throw incompleteDownload(error);
    }
    if (entry.length !== size || crc32(entry) !== bytes.readUInt32LE(at + 16))
      throw incompleteDownload();
    return entry;
  }
  throw changedLayout();
}
