/**
 * @fileoverview Tests for the spellings of a geography name that read as one. How a lookup and a
 * comparison use them is covered with each.
 * @module tests/services/geography/name-folding.test
 */

import { describe, expect, it } from 'vitest';
import {
  apSegmentState,
  foldAlike,
  plainMarks,
  saintSpellings,
  spelledOutSaints,
  undotted,
} from '@/services/geography/name-folding.js';

describe('name folding', () => {
  it.each([
    ['Prince George’s County', "Prince George's County"],
    ['  “Miami–Dade”\u00a0 County ', 'Miami-Dade County'],
    ['Win\u200bston_Salem%', 'Winston Salem'],
    ['Hawaiʻi', 'Hawaiʻi'],
  ])('plainMarks writes %j as %j', (name, plain) => {
    expect(plainMarks(name)).toBe(plain);
  });

  it.each([
    ['Doña Ana', 'dona ana'],
    ["Prince George's County", 'prince georges county'],
    ['Kapaʻa', 'kapaa'],
    ['Winston - Salem', 'winston salem'],
  ])('foldAlike reads %j as %j', (name, folded) => {
    expect(foldAlike(name)).toBe(folded);
  });

  it.each([
    ['St Louis', ['St. Louis', 'Saint Louis'], 'Saint Louis'],
    ['Saint Louis', ['St. Louis'], 'Saint Louis'],
    ['Ste. Genevieve', ['Sainte Genevieve'], 'Sainte Genevieve'],
    ['Port St. Lucie', ['Port Saint Lucie'], 'Port Saint Lucie'],
    ['Stanton', [], 'Stanton'],
  ])('respells the Saint tokens of %j', (name, respelled, spelledOut) => {
    expect(saintSpellings(name)).toEqual(respelled);
    expect(spelledOutSaints(name)).toBe(spelledOut);
  });

  it.each([
    ['Wash.', 'WA'],
    ['calif', 'CA'],
    ['W. Va.', 'WV'],
    ['W Va', 'WV'],
    ['Ia.', undefined],
    ['Tex.', undefined],
    ['constructor', undefined],
    // A two-initial form is a postal code with periods, which undotted reads.
    ['N.Y.', undefined],
  ])('apSegmentState reads %j as %j', (segment, state) => {
    expect(apSegmentState(segment)).toBe(state);
  });

  it.each([
    ['Washington, D.C.', 'Washington, DC'],
    ['N. Y', 'NY'],
    ['Kings County, N.Y.', 'Kings County, NY'],
    ['Borough of S.X.', 'Borough of S.X.'],
  ])('undotted writes %j as %j', (name, written) => {
    expect(undotted(name)).toBe(written);
  });
});
