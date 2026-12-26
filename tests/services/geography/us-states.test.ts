/**
 * @fileoverview Seam tests for the shared U.S. state, DC, and territory table and single-state
 * scope preprocessing (`resolveStateFips`, `preprocessStateScope`).
 * @module tests/services/geography/us-states.test
 */

import { describe, expect, it } from 'vitest';
import {
  currentPostalCode,
  POSTAL_CODE_ALIASES,
  preprocessStateScope,
  resolveStateFips,
  STATE_ABBR_TO_FIPS,
  STATE_FIPS_TO_ABBR,
  STATE_NAME_ALIASES,
  STATE_NAME_TO_ABBR,
  statePostalCode,
  US_STATES,
} from '@/services/geography/us-states.js';

describe('shared state table (us-states)', () => {
  it('contains all 50 states, DC, Puerto Rico, and 4 Island Areas with unique codes and names', () => {
    expect(US_STATES).toHaveLength(56);
    expect(new Set(US_STATES.map((s) => s.abbr)).size).toBe(56);
    expect(new Set(US_STATES.map((s) => s.fips)).size).toBe(56);
    expect(new Set(US_STATES.map((s) => s.name.toLowerCase())).size).toBe(56);

    expect(STATE_ABBR_TO_FIPS.DC).toBe('11');
    expect(STATE_ABBR_TO_FIPS.PR).toBe('72');
    expect(STATE_ABBR_TO_FIPS.AS).toBe('60');
    expect(STATE_ABBR_TO_FIPS.GU).toBe('66');
    expect(STATE_ABBR_TO_FIPS.MP).toBe('69');
    expect(STATE_ABBR_TO_FIPS.VI).toBe('78');
    expect(STATE_FIPS_TO_ABBR['53']).toBe('WA');
    expect(POSTAL_CODE_ALIASES.get('CM')).toBe('MP');
    expect(currentPostalCode('CM')).toBe('MP');
    expect(currentPostalCode('WA')).toBe('WA');
    expect(Object.keys(STATE_NAME_ALIASES)).toHaveLength(6);
  });

  it('uses prototype-safe lookups so Object.prototype keys never resolve as states', () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(STATE_ABBR_TO_FIPS[key]).toBeUndefined();
      expect(STATE_FIPS_TO_ABBR[key]).toBeUndefined();
      expect(STATE_NAME_TO_ABBR.get(key)).toBeUndefined();
      expect(resolveStateFips(key)).toBeUndefined();
      expect(preprocessStateScope(key)).toBe(key);
    }
  });

  it('keeps statePostalCode case-sensitive for two-letter codes and case-insensitive for names', () => {
    expect(statePostalCode('WA')).toBe('WA');
    expect(statePostalCode('CM')).toBe('MP');
    expect(statePostalCode('wa')).toBeUndefined();
    expect(statePostalCode('North Carolina')).toBe('NC');
    expect(statePostalCode('us virgin islands')).toBe('VI');
  });
});

describe('resolveStateFips', () => {
  it('resolves every US_STATES postal code and legal name in mixed case with extra whitespace', () => {
    for (const { abbr, fips, name } of US_STATES) {
      expect(resolveStateFips(abbr)).toBe(fips);
      expect(resolveStateFips(abbr.toLowerCase())).toBe(fips);
      expect(resolveStateFips(`  ${abbr.charAt(0).toLowerCase()}${abbr.charAt(1)}  `)).toBe(fips);
      expect(resolveStateFips(name)).toBe(fips);
      expect(resolveStateFips(name.toUpperCase())).toBe(fips);
      expect(resolveStateFips(`  ${name.replace(/ /g, '   \t ')}  `)).toBe(fips);
    }
  });

  it.each([
    ['CM', '69'],
    ['cm', '69'],
    ['  Cm ', '69'],
    ['Northern Mariana Islands', '69'],
    ['northern  mariana\tislands', '69'],
    ['US Virgin Islands', '78'],
    ['U.S. Virgin Islands', '78'],
    ['Virgin Islands', '78'],
    ['Hawai\u02BBi', '15'],
    ['HAWAI\u02BBI', '15'],
    ["Hawai'i", '15'],
    ['Hawai\u2018i', '15'],
    ['Hawai\u2019i', '15'],
    ['Hawai\u02BCi', '15'],
    ['  Hawai\u2019i  ', '15'],
    ['Washington', '53'],
    ['District of Columbia', '11'],
    ['Virginia', '51'],
    ['West Virginia', '54'],
    ['Kansas', '20'],
    ['Arkansas', '05'],
  ])('resolves alias/variant %j to %s', (input, expected) => {
    expect(resolveStateFips(input)).toBe(expected);
  });

  it.each([
    '',
    '   ',
    '*',
    '6',
    '53',
    ' 53 ',
    '53,41',
    'WA,OR',
    'W A',
    '53033',
    '033',
    'US',
    'XX',
    'BC',
    'UK',
    'Wash.',
    'Calif.',
    'W.Va.',
    'Washington, D.C.',
    'D.C.',
    'abc',
    '__proto__',
    'constructor',
  ])('returns undefined for %j so existing validation or passthrough handles it', (input) => {
    expect(resolveStateFips(input)).toBeUndefined();
  });
});

describe('preprocessStateScope', () => {
  it('resolves recognized state strings to 2-digit FIPS codes', () => {
    expect(preprocessStateScope('WA')).toBe('53');
    expect(preprocessStateScope('  north   carolina  ')).toBe('37');
    expect(preprocessStateScope('cm')).toBe('69');
    expect(preprocessStateScope('Hawai\u2019i')).toBe('15');
  });

  it('passes non-strings and non-state strings through untouched', () => {
    const obj = { state: 'WA' };
    expect(preprocessStateScope(53)).toBe(53);
    expect(preprocessStateScope(6)).toBe(6);
    expect(preprocessStateScope(null)).toBeNull();
    expect(preprocessStateScope(undefined)).toBeUndefined();
    expect(preprocessStateScope(true)).toBe(true);
    expect(preprocessStateScope(obj)).toBe(obj);
    expect(preprocessStateScope('')).toBe('');
    expect(preprocessStateScope('*')).toBe('*');
    expect(preprocessStateScope('6')).toBe('6');
    expect(preprocessStateScope('53')).toBe('53');
    expect(preprocessStateScope(' 53 ')).toBe(' 53 ');
    expect(preprocessStateScope('   ')).toBe('   ');
    expect(preprocessStateScope('WA,OR')).toBe('WA,OR');
  });
});
