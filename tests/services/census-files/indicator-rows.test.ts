/**
 * @fileoverview Decimals and rows read from bytes, and the time the scan takes as a file grows.
 * @module tests/services/census-files/indicator-rows.test
 */
import { describe, expect, it } from 'vitest';
import {
  decimalAt,
  type IndicatorRow,
  scanIndicatorRows,
} from '@/services/census-files/indicator-rows.js';

const HEADER = 'per_idx,cat_idx,dt_idx,et_idx,geo_idx,is_adj,val\r\n';

function rowsOf(text: string, hasErrors = true): Array<IndicatorRow & { value: string }> {
  const data = Buffer.from(text, 'latin1');
  const rows: Array<IndicatorRow & { value: string }> = [];
  scanIndicatorRows(data, hasErrors, (row) => {
    rows.push({ ...row, value: data.toString('latin1', row.from, row.to) });
  });
  return rows;
}

describe('decimalAt', () => {
  const read = (text: string) => {
    const bytes = Buffer.from(`,${text},`);
    return decimalAt(bytes, 1, bytes.length - 1);
  };

  it.each([
    ['0', 0],
    ['0.0', 0],
    ['-0.0', 0],
    ['1191', 1191],
    ['-0.4', -0.4],
    ['65.5', 65.5],
    ['0.1', 0.1],
    ['8.05', 8.05],
    ['5.', 5],
    ['.5', 0.5],
    ['123456789012345', 123456789012345],
    ['0.12345678901234', 0.12345678901234],
  ])('reads %j', (text, value) => {
    expect(read(text)).toBe(value);
  });

  it.each(['', '-', '.', '-.', 'D', '(z)', '1.2.3', '--1', '1-', '1e5', '+1', ' 1', '1 '])(
    'leaves %j to the text reader',
    (text) => {
      expect(read(text)).toBeNaN();
    },
  );

  it('leaves more digits than a double holds to the text reader', () => {
    expect(read('1234567890123456')).toBeNaN();
    expect(read('0.123456789012345')).toBeNaN();
  });

  it('rounds as parsing the text does', () => {
    for (let i = 0; i < 20_000; i++) {
      const text = `${(i * 7919) % 100_000}.${String((i * 104_729) % 1000).padStart(3, '0')}`;
      expect(read(text)).toBe(Number(text));
    }
  });
});

describe('scanIndicatorRows', () => {
  it('reads each row with and without an error column, past blank lines and a missing last break', () => {
    expect(rowsOf(`${HEADER}815,4,1,0,1,1,1191\r\n\r\n\n815,4,0,1,2,1,D`)).toEqual([
      expect.objectContaining({
        period: 815,
        category: 4,
        type: 1,
        error: 0,
        geography: 1,
        adjusted: 1,
        value: '1191',
      }),
      expect.objectContaining({ type: 0, error: 1, geography: 2, value: 'D' }),
    ]);
    const [row] = rowsOf(
      'per_idx,cat_idx,dt_idx,geo_idx,is_adj,val\r\n7,1,2,3,0,165857\r\n',
      false,
    );
    expect(row).toMatchObject({
      period: 7,
      category: 1,
      type: 2,
      error: 0,
      geography: 3,
      adjusted: 0,
      value: '165857',
    });
  });

  it('gives an index that is no number as one no table holds', () => {
    const [row] = rowsOf(`${HEADER}x,,1.5,-1,1234567890,1,5\r\n`);
    expect(row).toMatchObject({ period: -1, category: -1, type: -1, error: -1, geography: -1 });
  });

  it.each([
    ['a missing field', `${HEADER}1,1,1,0,1,5\r\n`],
    ['a field too many', `${HEADER}1,1,1,0,1,0,1,234\r\n`],
    ['a row of one field', `${HEADER}Unavailable\r\n`],
    ['another header', 'per_idx,cat_idx,dt_idx,geo_idx,is_adj,val\r\n1,1,1,1,0,5\r\n'],
    ['no header', ''],
  ])('refuses %s', (_, text) => {
    expect(() => rowsOf(text)).toThrow('does not match the layout');
  });
});

/**
 * Time grows with length, whatever the bytes hold. Each larger size is divided by the slowest
 * baseline seen, since a short run can land on a faster core. CPU time of this thread, not the
 * clock, so a loaded machine fails nothing.
 */
describe('scan time', () => {
  const BASE = 5_000;
  const row = '815,4,1,0,1,1,1191\r\n';
  const cpuMs = (run: () => void, repeat: number) => {
    const from = process.threadCpuUsage();
    for (let i = 0; i < repeat; i++) run();
    const { user, system } = process.threadCpuUsage(from);
    return (user + system) / 1000 / repeat;
  };
  const shapes: [string, (length: number) => string][] = [
    ['rows', (length) => row.repeat(length / row.length)],
    ['one long value', (length) => `1,1,1,0,1,0,${'9'.repeat(length)}`],
    ['one long line, then a break', (length) => `1,1,1,0,1,0,${'§1 x'.repeat(length / 4)}\ny`],
    ['line breaks alone', (length) => '\r\n'.repeat(length / 2)],
    ['carriage returns alone', (length) => `1,1,1,0,1,0,${'\r'.repeat(length)}`],
    ['one long index', (length) => `${'1'.repeat(length)},1,1,0,1,0,5`],
  ];
  it.each(shapes)(
    'stays linear on %s',
    (_, shape) => {
      const scan = (length: number) => {
        const data = Buffer.from(HEADER + shape(length), 'latin1');
        return () => {
          try {
            scanIndicatorRows(data, true, (r) => void decimalAt(data, r.from, r.to));
          } catch {
            // A refused file takes its time too.
          }
        };
      };
      const small = scan(BASE);
      cpuMs(small, 200);
      let slowest = 0;
      for (let size = BASE * 2; size <= BASE * 64; size *= 2) {
        const large = scan(size);
        let least = Number.POSITIVE_INFINITY;
        for (let i = 0; i < 5; i++) {
          slowest = Math.max(slowest, cpuMs(small, 50));
          least = Math.min(least, cpuMs(large, 1));
        }
        expect(least).toBeLessThan(Math.max(0.5, slowest * 4 * (size / BASE)));
      }
    },
    0,
  );
});
