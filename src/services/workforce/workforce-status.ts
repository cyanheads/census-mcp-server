/**
 * @fileoverview Status codes the Quarterly Workforce Indicators publish beside each measure.
 * @module services/workforce/workforce-status
 */

import type { CensusVariableValue } from '@/services/census-api/types.js';

/** The code of a measure released as computed, which needs no flag. */
const RELEASED = '1';

/**
 * Every other code in LEHD's label_flags.csv. A withheld measure arrives as null, so a `0` is a
 * count. These numbers share spellings with the business datasets' data-quality bands
 * (`CENSUS_FLAGS`), where `1` beside a `0` means the opposite.
 */
const STATUSES: ReadonlyMap<string, { effect: 'withholds' | 'annotates'; meaning: string }> =
  new Map([
    [
      '-2',
      {
        effect: 'withholds',
        meaning: 'No data available in this category for this quarter',
      },
    ],
    ['-1', { effect: 'withholds', meaning: 'Data not available to compute this estimate' }],
    [
      '5',
      {
        effect: 'withholds',
        meaning: 'Value suppressed because it does not meet US Census Bureau publication standards',
      },
    ],
    [
      '6',
      {
        effect: 'annotates',
        meaning: 'Value calculated from other released measures - no significant distortion',
      },
    ],
    [
      '7',
      {
        effect: 'annotates',
        meaning:
          'Value calculated from other released measures - some of which have significantly distorted data',
      },
    ],
    [
      '9',
      {
        effect: 'annotates',
        meaning: 'Data significantly distorted - fuzzed value released',
      },
    ],
    ['10', { effect: 'annotates', meaning: 'Aggregate of cells - no significant distortion' }],
    [
      '11',
      {
        effect: 'withholds',
        meaning:
          'Aggregate of cells not released because component cells do not meet U.S. Census Bureau publication standards',
      },
    ],
    [
      '12',
      {
        effect: 'annotates',
        meaning: 'Aggregate of cells - some of which have significantly distorted data',
      },
    ],
  ]);

/**
 * Read a measure with the status published beside it. A code LEHD does not define is reported as
 * undefined and leaves the measure as published, since a withheld one would be null.
 */
export function applyWorkforceStatus(
  value: CensusVariableValue,
  rawStatus: string | null | undefined,
): CensusVariableValue {
  const code = rawStatus?.trim();
  if (!code || code === RELEASED) return value;
  const known = STATUSES.get(code);
  const flag = {
    code,
    meaning: known?.meaning ?? `Status code "${code}", which LEHD's label file does not define`,
  };
  return known?.effect === 'withholds'
    ? { estimate: null, suppressed: true, suppressionReason: flag.meaning, flag }
    : { ...value, flag };
}
