/**
 * @fileoverview Status codes published beside Quarterly Workforce Indicators measures.
 * @module tests/services/workforce/workforce-status.test
 */

import { expect, it } from 'vitest';
import { applyWorkforceStatus } from '@/services/workforce/workforce-status.js';

const measure = (estimate: number | null) => ({ estimate, suppressed: false });

it.each([
  ['1', 26_246],
  ['1', 0],
  ['', 5],
  [null, 5],
  [undefined, null],
])('leaves a measure with status %j as published (%j)', (status, estimate) => {
  expect(applyWorkforceStatus(measure(estimate), status)).toEqual({ estimate, suppressed: false });
});

it.each([
  ['-2', 'No data available in this category for this quarter'],
  ['-1', 'Data not available to compute this estimate'],
  ['5', 'Value suppressed because it does not meet US Census Bureau publication standards'],
  [
    '11',
    'Aggregate of cells not released because component cells do not meet U.S. Census Bureau publication standards',
  ],
])('reads status %s as withheld, with its reason', (code, meaning) => {
  expect(applyWorkforceStatus(measure(null), code)).toEqual({
    estimate: null,
    suppressed: true,
    suppressionReason: meaning,
    flag: { code, meaning },
  });
});

it.each([
  ['6', 'Value calculated from other released measures - no significant distortion'],
  [
    '7',
    'Value calculated from other released measures - some of which have significantly distorted data',
  ],
  ['9', 'Data significantly distorted - fuzzed value released'],
  ['10', 'Aggregate of cells - no significant distortion'],
  ['12', 'Aggregate of cells - some of which have significantly distorted data'],
])('keeps a figure with status %s and adds the flag, a zero included', (code, meaning) => {
  for (const estimate of [0.113, 0])
    expect(applyWorkforceStatus(measure(estimate), code)).toEqual({
      estimate,
      suppressed: false,
      flag: { code, meaning },
    });
});

it('reports an undefined code without withholding the figure beside it', () => {
  expect(applyWorkforceStatus(measure(12), '8')).toEqual({
    estimate: 12,
    suppressed: false,
    flag: { code: '8', meaning: 'Status code "8", which LEHD\'s label file does not define' },
  });
});
