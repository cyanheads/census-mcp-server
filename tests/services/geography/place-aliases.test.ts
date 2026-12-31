/**
 * @fileoverview Tests for the names a TIGERweb place goes by, over rows captured from its place and
 * census-designated place layers on 2026-12-31.
 * @module tests/services/geography/place-aliases.test
 */

import { describe, expect, it } from 'vitest';
import { placeAliases } from '@/services/geography/place-aliases.js';

describe('placeAliases', () => {
  it.each([
    // NAME, BASENAME, a name it goes by
    ['Evans CDP', 'Evans', 'Evans'],
    ['Macon-Bibb County', 'Macon-Bibb County', 'Macon'],
    ['Macon-Bibb County', 'Macon-Bibb County', 'Bibb'],
    ['Macon-Bibb County', 'Macon-Bibb County', 'Bibb County'],
    ['Hartsville/Trousdale County', 'Hartsville/Trousdale County', 'Trousdale'],
    ['Lexington-Fayette urban county', 'Lexington-Fayette', 'Fayette'],
    [
      'Cusseta-Chattahoochee County unified government',
      'Cusseta-Chattahoochee County',
      'Chattahoochee',
    ],
    ['Lynchburg, Moore County metropolitan government', 'Lynchburg, Moore County', 'Moore'],
    // On a "(balance)" row the BASENAME still carries the type of government.
    [
      'Augusta-Richmond County consolidated government (balance)',
      'Augusta-Richmond County consolidated government (balance)',
      'Richmond',
    ],
    [
      'Louisville/Jefferson County metro government (balance)',
      'Louisville/Jefferson County metro government (balance)',
      'Jefferson',
    ],
    [
      'Nashville-Davidson metropolitan government (balance)',
      'Nashville-Davidson metropolitan government (balance)',
      'Davidson',
    ],
    ['Butte-Silver Bow (balance)', 'Butte-Silver Bow (balance)', 'Silver Bow'],
    ['San Buenaventura (Ventura) city', 'San Buenaventura (Ventura)', 'Ventura'],
    ['Urban Honolulu CDP', 'Urban Honolulu', 'Honolulu'],
  ])('%s (%s) goes by %j', (NAME, BASENAME, alias) => {
    expect(placeAliases({ NAME, BASENAME })).toContain(alias);
  });

  it.each([
    ['Mentor-on-the-Lake city', 'Mentor-on-the-Lake'],
    ['Candler-McAfee CDP', 'Candler-McAfee'],
    ['Fleming-Neon city', 'Fleming-Neon'],
    ['East Honolulu CDP', 'East Honolulu'],
    ['Urbana city', 'Urbana'],
    ['Parish village', 'Parish'],
    ['Lake City city', 'Lake City'],
    ['Old Town city', 'Old Town'],
    ['Cape Town CDP', 'Cape Town'],
  ])('%s goes by its own name alone', (NAME, BASENAME) => {
    expect(placeAliases({ NAME, BASENAME })).toEqual([BASENAME]);
  });

  it.each([
    ['Franklin Town city', 'Franklin Town', 'Franklin'],
    ['Barnstable Town city', 'Barnstable Town', 'Barnstable'],
  ])('%s, Massachusetts, goes by its name without "Town"', (NAME, BASENAME, alias) => {
    expect(placeAliases({ NAME, BASENAME, STATE: '25' })).toEqual([BASENAME, alias]);
    expect(placeAliases({ NAME, BASENAME, STATE: '23' })).toEqual([BASENAME]);
  });

  it('splits no government named for its county alone', () => {
    expect(
      placeAliases({ NAME: 'Echols County consolidated government', BASENAME: 'Echols County' }),
    ).toEqual(['Echols County']);
  });
});
