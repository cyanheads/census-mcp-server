/**
 * @fileoverview The placeholder table both data tools read: which code is a level's placeholder.
 * @module tests/tools/placeholder-geographies.test
 */

import { describe, expect, it } from 'vitest';
import {
  describePlaceholderRanks,
  describePlaceholderRows,
  isPlaceholderRow,
} from '@/mcp-server/tools/placeholder-geographies.js';

const fips = (geographyFips: string) => ({ geographyFips });

describe('placeholder geographies (#119)', () => {
  it.each([
    ['county subdivision', '00000', '01000'],
    ['congressional district', 'ZZ', '00'],
    ['state legislative district (upper chamber)', 'ZZZ', '001'],
    ['state legislative district (lower chamber)', 'ZZZ', '001'],
  ])('names %s %s a placeholder by code alone, and %s a geography', (level, code, real) => {
    expect(isPlaceholderRow(level, fips(code))).toBe(true);
    expect(isPlaceholderRow(level, fips(real))).toBe(false);
  });

  it.each([
    ['county', '00000'],
    ['place', '00000'],
    ['voting district', 'ZZZZZZ'],
    ['voting district', '000000'],
    ['school district (unified)', '99999'],
  ])('leaves %s %s to rank as a geography', (level, code) => {
    expect(isPlaceholderRow(level, fips(code))).toBe(false);
    expect(describePlaceholderRows(level, [fips(code)])).toBeUndefined();
  });

  it('words the state legislative placeholders for both tools', () => {
    const rows = ['001', '002', 'ZZZ'].map(fips);
    expect(describePlaceholderRows('state legislative district (lower chamber)', rows)).toBe(
      '1 of the 3 rows is a placeholder coded geography_fips "ZZZ", standing for the part of a state outside every state legislative district (lower chamber) rather than for a state legislative district (lower chamber).',
    );
    expect(describePlaceholderRanks('state legislative district (upper chamber)', rows)).toContain(
      'so it ranks last in either sort direction, at rank 3.',
    );
    expect(describePlaceholderRanks('county subdivision', rows)).toBeUndefined();
  });

  it('keeps the count of the whole for a result that also holds real rows', () => {
    const rows = ['00000', '01000', '00000'].map(fips);

    expect(describePlaceholderRows('county subdivision', rows)).toMatch(
      /^2 of the 3 rows are placeholders coded/,
    );
    expect(describePlaceholderRanks('county subdivision', rows)).toMatch(
      /^2 of the 3 matched geographies are placeholders coded .*, so they rank last in either sort direction, taking ranks 2–3 in GEOID order\.$/,
    );
  });

  it('words a result that holds nothing but placeholders without "1 of the 1"', () => {
    const lone = [fips('ZZ')];
    const every = ['00000', '00000', '00000'].map(fips);

    expect(describePlaceholderRows('congressional district', lone)).toBe(
      'The only row is a placeholder coded geography_fips "ZZ", standing for the part of a state outside every congressional district rather than for a congressional district.',
    );
    expect(describePlaceholderRows('county subdivision', every)).toBe(
      'All 3 rows are placeholders coded geography_fips "00000", standing for the part of a county outside every county subdivision rather than for a county subdivision.',
    );
    expect(describePlaceholderRanks('congressional district', lone)).toBe(
      'The only matched geography is a placeholder coded geography_fips "ZZ", standing for the part of a state outside every congressional district rather than for a congressional district.',
    );
    expect(describePlaceholderRanks('county subdivision', every)).toBe(
      'All 3 matched geographies are placeholders coded geography_fips "00000", standing for the part of a county outside every county subdivision rather than for a county subdivision, so they take ranks 1–3 in GEOID order in either sort direction.',
    );
  });
});
