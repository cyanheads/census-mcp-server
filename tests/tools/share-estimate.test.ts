/**
 * @fileoverview Tests for the share census_compare_geographies ranks on when denominator is set:
 * its percent, its margin of error by the Census proportion and ratio formulas, why a row has
 * neither, and the wording that renders and explains it. The value table lives here once; the
 * tool's own tests prove the wiring.
 * @module tests/tools/share-estimate.test
 */

import { describe, expect, it } from 'vitest';
import {
  computeShare,
  describeNotComputed,
  describeSelfShare,
  describeShareDefinition,
  describeUnsharedRows,
  renderShare,
  type ShareGap,
  type ShareParts,
} from '@/mcp-server/tools/share-estimate.js';
import type { CensusVariableValue } from '@/services/census-api/types.js';

const parts = (overrides: Partial<ShareParts> = {}): ShareParts => ({
  numerator: 'X_E',
  denominator: 'Y_E',
  nested: true,
  marginless: [],
  ...overrides,
});

const number = (estimate: number, moe?: number | null): CensusVariableValue => ({
  estimate,
  suppressed: false,
  ...(moe !== undefined && { moe }),
});

const WITHHELD: CensusVariableValue = {
  estimate: null,
  suppressed: true,
  suppressionReason: 'Withheld to avoid disclosing data for individual companies',
  flag: { code: 'D', meaning: 'Withheld' },
};
const SENTINEL: CensusVariableValue = {
  estimate: null,
  suppressed: true,
  suppressionReason: 'Estimate not computable: too few sample observations',
};
/** A text cell, as an annotation column requested by name returns one. */
const TEXT: CensusVariableValue = { estimate: null, suppressed: false, value: '250,000+' };
const EMPTY: CensusVariableValue = { estimate: null, suppressed: false };
/** A median published as "250,000+": a figure that stands for an interval (#142). */
const OPEN_ENDED: CensusVariableValue = {
  estimate: 250001,
  moe: null,
  suppressed: false,
  openEnded: true,
};

const share = (
  x: CensusVariableValue | undefined,
  y: CensusVariableValue | undefined,
  p = parts(),
) => computeShare(p, { ...(x && { X_E: x }), ...(y && { Y_E: y }) });

describe('computeShare — the percent', () => {
  it('is 100 × numerator ÷ denominator, unrounded', () => {
    const { share: entry, gaps } = share(number(1186, 286), number(4509, 0));
    expect(entry.percent).toBeCloseTo(26.30294965624307, 12);
    expect(gaps).toEqual([]);
  });

  it('is 0 for a zero numerator', () => {
    const { share: entry } = share(number(0, 19), number(500, 30));
    expect(entry.percent).toBe(0);
    expect(entry.moe).toBeCloseTo(3.8, 12);
  });

  it.each([
    ['a zero denominator', number(5, 1), number(0, 0)],
    ['a zero numerator over a zero denominator', number(0, 0), number(0, 0)],
  ])('is null with its reason for %s', (_name, x, y) => {
    expect(share(x, y)).toEqual({
      share: { percent: null, reason: 'Y_E is 0, so the share is undefined' },
      gaps: ['zero'],
    });
  });

  it.each([
    ['withheld by a flag', WITHHELD, 'withheld', 'was withheld'],
    ['withheld by an ACS sentinel', SENTINEL, 'withheld', 'was withheld'],
    ['text, as a code or annotation column is', TEXT, 'text', 'holds text, not a number'],
    ['open-ended (#142)', OPEN_ENDED, 'open_ended', 'falls in an open-ended interval'],
    ['empty', EMPTY, 'empty', 'has no value'],
    ['missing from the row', undefined, 'empty', 'has no value'],
  ] as const)('is null when the numerator is %s', (_name, value, gap, words) => {
    expect(share(value, number(100, 3))).toEqual({
      share: { percent: null, reason: `X_E ${words}` },
      gaps: [gap],
    });
  });

  it.each([
    ['withheld', WITHHELD, 'withheld', 'was withheld'],
    ['text', TEXT, 'text', 'holds text, not a number'],
    ['open-ended (#142)', OPEN_ENDED, 'open_ended', 'falls in an open-ended interval'],
    ['missing from the row', undefined, 'empty', 'has no value'],
  ] as const)('is null when the denominator is %s', (_name, value, gap, words) => {
    expect(share(number(10, 2), value)).toEqual({
      share: { percent: null, reason: `Y_E ${words}` },
      gaps: [gap],
    });
  });

  it('names both parts when both are missing a number', () => {
    expect(share(WITHHELD, TEXT)).toEqual({
      share: { percent: null, reason: 'X_E was withheld and Y_E holds text, not a number' },
      gaps: ['withheld', 'text'],
    });
  });

  /** The other side of the open-ended gap: an estimate with an ordinary margin keeps its share. */
  it('keeps the percent of a part that is not open-ended (#142)', () => {
    expect(share(number(250001, 9000), number(500002, 12000)).share.percent).toBe(50);
    const { openEnded: _flag, ...unflagged } = OPEN_ENDED;
    expect(share(unflagged, number(500002, 0)).share.percent).toBe(50);
  });
});

describe('computeShare — the margin of error, in percentage points', () => {
  it('uses the proportion formula for a nested pair', () => {
    // (1/100) × √(5² − 0.3² × 4²) = √23.56 / 100
    const { share: entry } = share(number(30, 5), number(100, 4));
    expect(entry).toMatchObject({ percent: 30 });
    expect(entry.moe).toBeCloseTo(4.853864439804639, 12);
    expect(entry).not.toHaveProperty('reason');
  });

  it('uses the ratio formula for a pair that is not nested', () => {
    // (1/100) × √(5² + 0.3² × 4²) = √26.44 / 100
    const { share: entry } = share(number(30, 5), number(100, 4), parts({ nested: false }));
    expect(entry.moe).toBeCloseTo(5.141984052872976, 12);
  });

  it('falls back to the ratio formula where the proportion has a negative value under the root', () => {
    // 1² − 0.5² × 10² = −24, so √(1² + 0.5² × 10²) / 20 = √26 / 20
    const { share: entry } = share(number(10, 1), number(20, 10));
    expect(entry.percent).toBe(50);
    expect(entry.moe).toBeCloseTo(25.49509756796392, 12);
  });

  it('is 0 where both margins are the controlled zero', () => {
    expect(share(number(30, 0), number(100, 0)).share).toEqual({ percent: 30, moe: 0 });
  });

  it('stays positive over a negative denominator', () => {
    const { share: entry } = share(number(30, 5), number(-100, 4), parts({ nested: false }));
    expect(entry.percent).toBe(-30);
    expect(entry.moe).toBeCloseTo(5.141984052872976, 12);
  });

  it('is left out, with no reason, on a dataset that publishes margins for neither part', () => {
    expect(share(number(30), number(100), parts({ marginless: ['X_E', 'Y_E'] }))).toEqual({
      share: { percent: 30 },
      gaps: [],
    });
  });

  it('is left out, with its reason, when one part publishes no margin', () => {
    expect(share(number(30, 5), number(100), parts({ marginless: ['Y_E'] })).share).toEqual({
      percent: 30,
      reason: 'Y_E publishes no margin of error, so the share has none',
    });
  });

  it.each([
    ['the numerator', number(30, null), number(100, 4), 'the margin of error of X_E is'],
    ['the denominator', number(30, 5), number(100), 'the margin of error of Y_E is'],
    ['both parts', number(30, null), number(100, null), 'the margins of error of X_E and Y_E are'],
  ])('is left out, with its reason, when this row has none for %s', (_name, x, y, words) => {
    expect(share(x, y).share).toEqual({
      percent: 30,
      reason: `${words} not published here, so the share has none`,
    });
  });

  describe('of a code over itself, names the code once', () => {
    const self = parts({ numerator: 'X_E', denominator: 'X_E' });

    it('when it falls in an open-ended interval', () => {
      expect(computeShare(self, { X_E: OPEN_ENDED })).toEqual({
        share: { percent: null, reason: 'X_E falls in an open-ended interval' },
        gaps: ['open_ended'],
      });
    });

    it('when this row has no margin for it', () => {
      expect(computeShare(self, { X_E: number(30, null) }).share).toEqual({
        percent: 100,
        reason: 'the margin of error of X_E is not published here, so the share has none',
      });
    });
  });
});

describe('describeUnsharedRows', () => {
  const p = parts({ numerator: 'B28002_013E', denominator: 'B28002_001E' });
  const notice = (gaps: ShareGap[]) => describeUnsharedRows(p, new Set(gaps));
  const tail =
    '— so the rows are not ranked: rank follows the order the Census returned them. Set sort_by and denominator to codes that hold numbers in this scope to rank on their share.';

  it.each([
    [['text'], 'a part holds text'],
    [['withheld', 'text'], 'a part holds text or was withheld'],
    [['empty', 'withheld', 'text'], 'a part holds text, was withheld, or has no value'],
    [['open_ended'], 'a part falls in an open-ended interval'],
    [['empty', 'open_ended'], 'a part falls in an open-ended interval or has no value'],
    [['zero'], 'B28002_001E is 0'],
    [['zero', 'empty'], 'a part has no value or B28002_001E is 0'],
  ] as const)('reads %j as "%s"', (gaps, words) => {
    expect(notice([...gaps])).toBe(
      `No row carries a share of B28002_013E ÷ B28002_001E — on every row ${words} ${tail}`,
    );
  });
});

describe('describeNotComputed', () => {
  it('names one line', () => {
    expect(describeNotComputed('B25070_001E', ['B25070_011E'])).toBe(
      'The denominator B25070_001E includes B25070_011E, a line the Census labels "Not computed", so each share is out of a total that counts it too.',
    );
  });

  it('names several lines', () => {
    expect(describeNotComputed('B25072_001E', ['B25072_008E', 'B25072_015E'])).toBe(
      'The denominator B25072_001E includes B25072_008E and B25072_015E, lines the Census labels "Not computed", so each share is out of a total that counts them too.',
    );
  });
});

describe('describeSelfShare (#211)', () => {
  it('says every share is 100, and how to divide one category by the total under a predicate', () => {
    expect(describeSelfShare('ESTAB', false)).toBe(
      'sort_by and denominator are both ESTAB, so every share is 100 and the shares rank nothing.',
    );
    expect(describeSelfShare('FIRMPDEMP', true)).toBe(
      'sort_by and denominator are both FIRMPDEMP, so every share is 100 and the shares rank nothing. A predicate applies to both, so one comparison cannot divide a category by the total: census_query_data with that dimension set to "*" returns the category and the total as rows to divide.',
    );
  });
});

describe('renderShare and describeShareDefinition', () => {
  it.each([
    [
      { percent: 26.30294965624307, moe: 6.3428698159237085 },
      '26.30294965624307% ± 6.3428698159237085',
    ],
    [{ percent: 0 }, '0%'],
    [
      { percent: 30, reason: 'Y_E publishes no margin of error, so the share has none' },
      '30% (Y_E publishes no margin of error, so the share has none)',
    ],
    [
      { percent: null, reason: 'Y_E is 0, so the share is undefined' },
      'N/A (Y_E is 0, so the share is undefined)',
    ],
  ])('renders %j', (entry, text) => {
    expect(renderShare(entry)).toBe(`**Share:** ${text}`);
  });

  it('labels the share as computed from the two codes, with its margin formula', () => {
    expect(
      describeShareDefinition({
        numerator: 'B28002_013E',
        denominator: 'B28002_001E',
        margin_formula: 'proportion',
      }),
    ).toBe(
      "**Share:** 100 × B28002_013E ÷ B28002_001E, computed by this server from the two codes rather than published by the Census; the rows rank on it. Its margin of error follows the Census proportion formula, or the ratio formula on a row where the proportion's is undefined.",
    );
    expect(
      describeShareDefinition({
        numerator: 'B28002_013E',
        denominator: 'B11001_001E',
        margin_formula: 'ratio',
      }),
    ).toContain('Its margin of error follows the Census ratio formula.');
    expect(describeShareDefinition({ numerator: 'EMP', denominator: 'ESTAB' })).toBe(
      '**Share:** 100 × EMP ÷ ESTAB, computed by this server from the two codes rather than published by the Census; the rows rank on it.',
    );
  });
});
