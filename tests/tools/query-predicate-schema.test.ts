/**
 * @fileoverview Configured JSON Schema and validation for census_query_data predicates.
 * @module tests/tools/query-predicate-schema.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { activeDiscoveryConfig } from '@/config/server-config.js';
import { queryPredicateSchema } from '@/mcp-server/tools/query-predicate-schema.js';

vi.mock('@/config/server-config.js', () => ({
  activeDiscoveryConfig: vi.fn(),
}));

const schema = z.object({ predicates: queryPredicateSchema('Filter codes.') });

function config(predicateLists: boolean) {
  vi.mocked(activeDiscoveryConfig).mockReturnValue({
    predicateLists,
    variableCacheTtlHours: 24,
    clampLimits: true,
    partialVariableLookup: true,
    shortTractFips: true,
  });
}

beforeEach(() => config(true));

describe('query predicate schema', () => {
  it('advertises the same array bounds it accepts, beside scalar strings', () => {
    expect(z.toJSONSchema(schema)).toMatchObject({
      properties: {
        predicates: {
          additionalProperties: {
            anyOf: [
              { type: 'string' },
              { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } },
            ],
          },
        },
      },
    });
    const values = Array.from({ length: 100 }, (_, i) => String(i));
    const predicates = { NAICS2017: values, EMPSZES: '*', LFO: ' ', YEAR: '2020,2023' };
    expect(schema.parse({ predicates })).toEqual({ predicates });
  });

  it('tells a list caller the notice names each listed code no row came back for (#114)', () => {
    expect(z.toJSONSchema(schema)).toMatchObject({
      properties: {
        predicates: {
          description: expect.stringContaining(
            'the notice names each listed code no row came back for',
          ),
        },
      },
    });
  });

  it.each([
    ['empty', []],
    ['blank element', [' ']],
    ['wildcard element', [' * ']],
    ['numeric element', [42]],
    ['over capacity', Array.from({ length: 101 }, () => '001')],
  ])('rejects an invalid list with %s', (_case, value) => {
    expect(schema.safeParse({ predicates: { NAICS2017: value } }).success).toBe(false);
  });

  it('restores scalar advertisement and exact rejection once configured off', () => {
    config(false);
    expect(z.toJSONSchema(schema)).toMatchObject({
      properties: {
        predicates: { description: 'Filter codes.', additionalProperties: { type: 'string' } },
      },
    });
    for (const value of [[], ['5112'], true]) {
      expect(schema.safeParse({ predicates: { NAICS2017: value } })).toMatchObject({
        success: false,
        error: {
          issues: [{ code: 'invalid_type', expected: 'string', path: ['predicates', 'NAICS2017'] }],
        },
      });
    }
    expect(schema.parse({ predicates: { NAICS2017: '5112' } })).toEqual({
      predicates: { NAICS2017: '5112' },
    });
  });
});
