/**
 * @fileoverview Tests for where a searched name sits in the words of a geography's name.
 * @module tests/services/geography/name-words.test
 */

import { describe, expect, it } from 'vitest';
import {
  holdsWholeWords,
  readsCutShort,
  startsWordOf,
  withPrefixApart,
} from '@/services/geography/name-words.js';

describe('startsWordOf and holdsWholeWords', () => {
  it.each([
    // term, row name, starts a word, is whole words
    ['WINSTON', 'WINSTON-SALEM CITY', true, true],
    ['SALEM', 'WINSTON-SALEM CITY', true, true],
    ['FALLON', "O'FALLON CITY", true, true],
    ['PASO ROBLES', 'EL PASO DE ROBLES (PASO ROBLES) CITY', true, true],
    ['PRINCE GEORGE', "PRINCE GEORGE'S COUNTY", true, true],
    ['CEDAR RAPID', 'CEDAR RAPIDS CITY', true, false],
    ['WELLS', 'WELLSTON CDP', true, false],
    ['KALB', 'DEKALB CITY', false, false],
    ['S POINT', "MORGAN'S POINT CITY", false, false],
    ['NYC', 'ONYCHA TOWN', false, false],
    // A later occurrence can be the whole word an earlier one is not.
    ['LAKE', 'LAKELAND LAKE CDP', true, true],
    // A tract number's decimals belong to it.
    ['CENSUS TRACT 71', 'CENSUS TRACT 71.01', true, false],
    ['CENSUS TRACT 71', 'CENSUS TRACT 710', true, false],
    // A term ending in a mark that is no letter ends its own word.
    ['ST.', 'ST.LOUIS CITY', true, true],
    ['LONGER THAN THE NAME', 'LONGER', false, false],
  ])('reads %j in %j', (term, name, starts, whole) => {
    expect(startsWordOf(term, name)).toBe(starts);
    expect(holdsWholeWords(term, name)).toBe(whole);
  });
});

describe('withPrefixApart', () => {
  it.each([
    ['McMinnville city', 'Mc Minnville city'],
    ['DeKalb County', 'De Kalb County'],
    ['Leflore County', 'Leflore County'],
    ['Wellston CDP', 'Wellston CDP'],
  ])('reads %j as %j', (name, apart) => {
    expect(withPrefixApart(name)).toBe(apart);
  });
});

describe('readsCutShort', () => {
  /** The row name in the reading a lookup compares it in, and how much of it is its own. */
  const read = (term: string, ownName: string, type: string) =>
    readsCutShort(term, `${ownName} ${type}`, ownName.length);

  it.each([
    ['ANORHAVEN VILLAGE', 'MANORHAVEN', 'VILLAGE'],
    ['ANORHAVEN', 'MANORHAVEN', 'VILLAGE'],
    ['EVADA', 'NEVADA', 'CITY'],
    ['OS ANGELES', 'LOS ANGELES', 'CITY'],
    ['A PAZ COUNTY', 'LA PAZ', 'COUNTY'],
    ['RIGG COUNTY', 'TRIGG', 'COUNTY'],
    ['YE COUNTY', 'NYE', 'COUNTY'],
    ['UNCY', 'MUNCY', 'BOROUGH'],
    ['L OJO', 'EL OJO', 'COMUNIDAD'],
  ])('reads %j as %j with its first letters missing', (term, ownName, type) => {
    expect(read(term, ownName, type)).toBe(true);
  });

  it.each([
    // Under five letters, a name short of more than its first letter could be initials.
    ['NCY', 'MUNCY', 'BOROUGH'],
    ['UNC', 'MUNCY', 'BOROUGH'],
    ['NYC', 'ONYCHA', 'TOWN'],
    // The letters end before the word does.
    ['NORHAVE', 'MANORHAVEN', 'VILLAGE'],
    // Initials, then the type of geography.
    ['LA COUNTY', 'TUSCOLA', 'COUNTY'],
    ['LA COUNTY', 'GILA', 'COUNTY'],
    ['LA PARISH', 'CATAHOULA', 'PARISH'],
    ['VA COUNTY', 'GENEVA', 'COUNTY'],
  ])('reads %j in %j as letters alone', (term, ownName, type) => {
    expect(read(term, ownName, type)).toBe(false);
  });
});
