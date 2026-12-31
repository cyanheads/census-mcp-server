/**
 * @fileoverview The zip reader against whole, damaged and dishonest archives.
 * @module tests/services/census-files/zip-entry.test
 */
import { describe, expect, it } from 'vitest';
import { readZipEntry } from '@/services/census-files/zip-entry.js';
import { zipOf } from '../../helpers/indicator-files.js';

const MIB = 1024 * 1024;
const text = Buffer.from('a,b\r\n'.repeat(100));
const read = (zip: Uint8Array, max = 32 * MIB) => readZipEntry(zip, 'HV-mf.csv', max);

/** What the reader threw, as a caller branches on it. */
function refusal(zip: Uint8Array, max?: number) {
  try {
    read(zip, max);
  } catch (error) {
    const { data } = error as { data?: Record<string, unknown> };
    return { reason: data?.reason, retryable: data?.retryable, hint: data?.recovery };
  }
  return 'read';
}
const DAMAGED = {
  reason: 'upstream_error',
  retryable: true,
  hint: { hint: 'The Census Bureau download came back empty or incomplete. Retry the request.' },
};
const UNREADABLE = {
  reason: 'upstream_error',
  retryable: false,
  hint: {
    hint: "The file at www.census.gov/econ_datasets/ has changed layout. Retrying won't help.",
  },
};

describe('readZipEntry', () => {
  it('reads the named entry whatever sits beside it', () => {
    const readme = { name: '/README', data: Buffer.from('About') };
    const entry = { name: 'HV-mf.csv', data: text };
    expect(read(zipOf(entry, readme)).equals(text)).toBe(true);
    expect(read(zipOf(readme, entry)).equals(text)).toBe(true);
    // A view into a larger buffer reads from its own start.
    const zip = zipOf(entry);
    const padded = Buffer.concat([Buffer.alloc(7, 1), zip]);
    expect(read(padded.subarray(7)).equals(text)).toBe(true);
  });

  it('reads past a comment after the directory', () => {
    const zip = zipOf({ name: 'HV-mf.csv', data: text });
    const comment = Buffer.from('built nightly');
    zip.writeUInt16LE(comment.length, zip.length - 2);
    expect(read(Buffer.concat([zip, comment])).equals(text)).toBe(true);
  });

  it.each([
    ['an empty body', Buffer.alloc(0)],
    ['a web page', Buffer.from('<!DOCTYPE html><html><body>Unavailable</body></html>')],
    [
      'a body cut off before the directory',
      zipOf({ name: 'HV-mf.csv', data: text }).subarray(0, 40),
    ],
    ['a wrong checksum', zipOf({ name: 'HV-mf.csv', data: text, crc: 1 })],
    ['fewer bytes than declared', zipOf({ name: 'HV-mf.csv', data: text, size: 5000 })],
    ['no bytes declared', zipOf({ name: 'HV-mf.csv', data: text, size: 0 })],
    ['an end record alone', zipOf().subarray(0, 21)],
  ])('asks for a retry on %s', (_, zip) => {
    expect(refusal(zip)).toEqual(DAMAGED);
  });

  it('asks for a retry on a body that lost bytes in the middle', () => {
    const zip = zipOf({ name: 'HV-mf.csv', data: text });
    const lost = Buffer.concat([zip.subarray(0, 45), zip.subarray(60)]);
    expect(refusal(lost)).toEqual(DAMAGED);
  });

  it.each([
    ['another entry alone', zipOf({ name: 'HV-mf.xlsx', data: text })],
    ['no entry', zipOf()],
    ['an entry that is not deflated', zipOf({ name: 'HV-mf.csv', data: text, method: 0 })],
    ['more bytes declared than allowed', zipOf({ name: 'HV-mf.csv', data: text, size: 33 * MIB })],
  ])('refuses %s for good', (_, zip) => {
    expect(refusal(zip)).toEqual(UNREADABLE);
  });

  it('allows an entry of exactly the limit and no more', () => {
    const zip = zipOf({ name: 'HV-mf.csv', data: text });
    expect(read(zip, text.length).equals(text)).toBe(true);
    expect(refusal(zip, text.length - 1)).toEqual(UNREADABLE);
  });

  it('stops at the declared size of an entry that holds more', () => {
    const zip = zipOf({ name: 'HV-mf.csv', data: Buffer.alloc(64 * MIB), size: 100 });
    const before = process.memoryUsage().arrayBuffers;
    expect(refusal(zip)).toEqual(DAMAGED);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(8 * MIB);
  });
});
