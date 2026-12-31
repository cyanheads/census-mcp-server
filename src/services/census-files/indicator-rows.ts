/**
 * @fileoverview The `DATA` section of an indicator file, scanned byte by byte. It is nearly all of the
 * file, and cutting it into strings costs several times as much and can keep the whole text alive
 * behind the pieces.
 * @module services/census-files/indicator-rows
 */
import { changedLayout } from './file-row.js';

/** One row: the index each field gives, -1 where it is none, and where the value sits. */
export interface IndicatorRow {
  adjusted: number;
  category: number;
  /** 0 on a row that is no error estimate. */
  error: number;
  from: number;
  geography: number;
  period: number;
  to: number;
  type: number;
}

const LF = 10;
const CR = 13;
const COMMA = 44;
const MINUS = 45;
const POINT = 46;
const ZERO = 48;

/** Digits as a number, or -1, which no table defines, for anything else. */
function indexAt(bytes: Buffer, from: number, to: number): number {
  if (from === to || to - from > 9) return -1;
  let index = 0;
  for (let at = from; at < to; at++) {
    const digit = (bytes[at] as number) - ZERO;
    if (digit < 0 || digit > 9) return -1;
    index = index * 10 + digit;
  }
  return index;
}

/**
 * A plain decimal of up to 15 digits, or NaN for anything else. The digits and the power of ten are
 * then both exact, so the one division rounds as reading the text would.
 */
export function decimalAt(bytes: Buffer, from: number, to: number): number {
  const negative = bytes[from] === MINUS;
  let digits = 0;
  let count = 0;
  /** 0 before a decimal point, then ten to the digits after it. */
  let scale = 0;
  for (let at = negative ? from + 1 : from; at < to; at++) {
    const byte = bytes[at] as number;
    if (byte === POINT && scale === 0) {
      scale = 1;
      continue;
    }
    if (byte < ZERO || byte > ZERO + 9 || ++count > 15) return Number.NaN;
    digits = digits * 10 + byte - ZERO;
    scale *= 10;
  }
  if (count === 0) return Number.NaN;
  const value = scale > 1 ? digits / scale : digits;
  return negative && value !== 0 ? -value : value;
}

/**
 * Visit every row of `data`, which starts at the header. The row is one object, rewritten each time.
 *
 * @throws {McpError} `upstream_error` for another header or a row of another width.
 */
export function scanIndicatorRows(
  data: Buffer,
  hasErrors: boolean,
  visit: (row: Readonly<IndicatorRow>) => void,
): void {
  const header = `per_idx,cat_idx,dt_idx,${hasErrors ? 'et_idx,' : ''}geo_idx,is_adj,val\r\n`;
  if (data.toString('latin1', 0, header.length) !== header) throw changedLayout();
  const width = hasErrors ? 7 : 6;
  const ends = new Int32Array(width);
  const indexIn = (field: number) =>
    indexAt(data, (ends[field - 1] as number) + 1, ends[field] as number);
  const row: IndicatorRow = {
    adjusted: 0,
    category: 0,
    error: 0,
    from: 0,
    geography: 0,
    period: 0,
    to: 0,
    type: 0,
  };
  for (let at = header.length; at < data.length; at++) {
    const start = at;
    let field = 0;
    for (; at < data.length && data[at] !== LF; at++) {
      if (data[at] !== COMMA) continue;
      if (field === width - 1) throw changedLayout();
      ends[field++] = at;
    }
    row.to = data[at - 1] === CR ? at - 1 : at;
    if (row.to <= start) continue;
    if (field !== width - 1) throw changedLayout();
    row.period = indexAt(data, start, ends[0] as number);
    row.category = indexIn(1);
    row.type = indexIn(2);
    if (hasErrors) row.error = indexIn(3);
    row.geography = indexIn(width - 3);
    row.adjusted = indexIn(width - 2);
    row.from = (ends[width - 2] as number) + 1;
    visit(row);
  }
}
