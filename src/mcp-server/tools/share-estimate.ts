/**
 * @fileoverview A geography's share of a denominator — 100 × numerator ÷ denominator — with its
 * margin of error derived by the Census Bureau's proportion and ratio formulas (Understanding and
 * Using American Community Survey Data, 2020, chapter 8), and the wording that renders and explains
 * it. census_compare_geographies ranks on it when denominator is set.
 * @module mcp-server/tools/share-estimate
 */

import type { CensusVariableValue } from '@/services/census-api/types.js';

/** One row's share, as census_compare_geographies returns it in `rows[].share`. */
export interface ShareEntry {
  /** Margin of error in percentage points; present only when both parts publish one. */
  moe?: number | undefined;
  /** 100 × numerator ÷ denominator, unrounded, or null when either part holds no usable number. */
  percent: number | null;
  /** Why `percent` or `moe` is missing. */
  reason?: string | undefined;
}

/**
 * Why a row has no percent: a part holds text, was withheld, stands for an open-ended interval, or
 * is empty, or the denominator is 0.
 */
export type ShareGap = 'text' | 'withheld' | 'open_ended' | 'empty' | 'zero';

/** The two codes of a share and what the formulas need to know about them. */
export interface ShareParts {
  denominator: string;
  /** Parts the dataset publishes no margin of error for. With both, the share has none, silently. */
  marginless: readonly string[];
  /** The numerator counts part of what the denominator counts (`ShareRelation.nested`). */
  nested: boolean;
  /** `sort_by`. */
  numerator: string;
}

/** What a share's top-level label (`share_of`) carries. */
export interface ShareDefinition {
  denominator: string;
  margin_formula?: 'proportion' | 'ratio' | undefined;
  numerator: string;
}

const AND = new Intl.ListFormat('en', { type: 'conjunction' });
const OR = new Intl.ListFormat('en', { type: 'disjunction' });

/**
 * A cell's number, or the gap it leaves where one should be. An open-ended part stands for an
 * interval ("250,000+"), and a ratio of it is one the Census itself writes as not computable
 * (`-666666666` for a ratio of medians), so it leaves a gap too.
 */
function readPart(value: CensusVariableValue | undefined): number | Exclude<ShareGap, 'zero'> {
  if (value?.value !== undefined) return 'text';
  if (value?.suppressed) return 'withheld';
  if (value?.openEnded) return 'open_ended';
  return value?.estimate ?? 'empty';
}

const GAP_WORDS: Record<Exclude<ShareGap, 'zero'>, string> = {
  text: 'holds text, not a number',
  withheld: 'was withheld',
  open_ended: 'falls in an open-ended interval',
  empty: 'has no value',
};

/**
 * The share of one row (`values`, keyed by code), and the gaps that left it without a percent. The
 * margin takes the proportion formula for a nested pair, MOE(P) = √(MOE(X)² − P²·MOE(Y)²) / |Y|,
 * and the ratio formula, √(MOE(X)² + P²·MOE(Y)²) / |Y|, for every other pair and for a nested one
 * whose value under the root is negative. Both ignore the covariance of the parts, as the handbook
 * notes. A margin the Census treats as zero (a controlled estimate) reaches here as 0.
 */
export function computeShare(
  parts: ShareParts,
  values: Readonly<Record<string, CensusVariableValue>>,
): { gaps: ShareGap[]; share: ShareEntry } {
  const x = values[parts.numerator];
  const y = values[parts.denominator];
  const xValue = readPart(x);
  const yValue = readPart(y);
  // A code over itself is one part: a reason names it once.
  const distinct = parts.numerator !== parts.denominator;
  if (typeof xValue === 'string' || typeof yValue === 'string') {
    const missing = [
      ...(typeof xValue === 'string' ? [[parts.numerator, xValue] as const] : []),
      ...(typeof yValue === 'string' && distinct ? [[parts.denominator, yValue] as const] : []),
    ];
    return {
      share: {
        percent: null,
        reason: missing.map(([code, gap]) => `${code} ${GAP_WORDS[gap]}`).join(' and '),
      },
      gaps: missing.map(([, gap]) => gap),
    };
  }
  if (yValue === 0) {
    return {
      share: { percent: null, reason: `${parts.denominator} is 0, so the share is undefined` },
      gaps: ['zero'],
    };
  }
  const ratio = xValue / yValue;
  const percent = 100 * ratio;
  if (parts.marginless.length === 2) return { share: { percent }, gaps: [] };
  if (parts.marginless.length === 1) {
    return {
      share: {
        percent,
        reason: `${parts.marginless[0]} publishes no margin of error, so the share has none`,
      },
      gaps: [],
    };
  }

  const xMoe = x?.moe;
  const yMoe = y?.moe;
  if (typeof xMoe !== 'number' || typeof yMoe !== 'number') {
    const without = [
      ...(typeof xMoe === 'number' ? [] : [parts.numerator]),
      ...(typeof yMoe === 'number' || !distinct ? [] : [parts.denominator]),
    ];
    const subject =
      without.length === 1
        ? `the margin of error of ${without[0]} is`
        : `the margins of error of ${AND.format(without)} are`;
    return {
      share: { percent, reason: `${subject} not published here, so the share has none` },
      gaps: [],
    };
  }
  const proportion = xMoe ** 2 - ratio ** 2 * yMoe ** 2;
  const square = parts.nested && proportion >= 0 ? proportion : xMoe ** 2 + ratio ** 2 * yMoe ** 2;
  return { share: { percent, moe: (100 * Math.sqrt(square)) / Math.abs(yValue) }, gaps: [] };
}

/** The phrase each part gap reads as in the unranked notice, in the order they are listed. */
const PART_GAP_PHRASES: ReadonlyArray<readonly [Exclude<ShareGap, 'zero'>, string]> = [
  ['text', 'holds text'],
  ['withheld', 'was withheld'],
  ['open_ended', 'falls in an open-ended interval'],
  ['empty', 'has no value'],
];

/**
 * The notice for a comparison whose share holds no number on any row, so the rows are in the order
 * the Census returned them, saying what the rows held instead.
 */
export function describeUnsharedRows(parts: ShareParts, gaps: ReadonlySet<ShareGap>): string {
  const partGaps = PART_GAP_PHRASES.filter(([gap]) => gaps.has(gap)).map(([, phrase]) => phrase);
  const held = [
    ...(partGaps.length > 0 ? [`a part ${OR.format(partGaps)}`] : []),
    ...(gaps.has('zero') ? [`${parts.denominator} is 0`] : []),
  ];
  return `No row carries a share of ${parts.numerator} ÷ ${parts.denominator} — on every row ${OR.format(held)} — so the rows are not ranked: rank follows the order the Census returned them. Set sort_by and denominator to codes that hold numbers in this scope to rank on their share.`;
}

/**
 * The notice for a code divided by itself, which a caller reaches for to get one category's share of
 * the total (women-owned firms of all firms). `filtered` says the call sent a predicate, which
 * scopes both parts and so cannot tell them apart.
 */
export function describeSelfShare(code: string, filtered: boolean): string {
  const lead = `sort_by and denominator are both ${code}, so every share is 100 and the shares rank nothing.`;
  return filtered
    ? `${lead} A predicate applies to both, so one comparison cannot divide a category by the total: census_query_data with that dimension set to "*" returns the category and the total as rows to divide.`
    : lead;
}

/** The notice for a denominator whose detailed table counts "Not computed" lines under it. */
export function describeNotComputed(denominator: string, lines: readonly string[]): string {
  const one = lines.length === 1;
  return `The denominator ${denominator} includes ${AND.format(lines)}, ${one ? 'a line' : 'lines'} the Census labels "Not computed", so each share is out of a total that counts ${one ? 'it' : 'them'} too.`;
}

/** A row's share as the line `format()` emits; numbers carry the digits structuredContent does. */
export function renderShare(share: ShareEntry): string {
  const value =
    share.percent === null
      ? 'N/A'
      : `${String(share.percent)}%${share.moe === undefined ? '' : ` ± ${String(share.moe)}`}`;
  return `**Share:** ${value}${share.reason ? ` (${share.reason})` : ''}`;
}

/** The line `format()` opens a share comparison with, labelling the figure as computed. */
export function describeShareDefinition(definition: ShareDefinition): string {
  const formula =
    definition.margin_formula === undefined
      ? ''
      : ` Its margin of error follows the Census ${definition.margin_formula} formula${definition.margin_formula === 'proportion' ? ", or the ratio formula on a row where the proportion's is undefined" : ''}.`;
  return `**Share:** 100 × ${definition.numerator} ÷ ${definition.denominator}, computed by this server from the two codes rather than published by the Census; the rows rank on it.${formula}`;
}
