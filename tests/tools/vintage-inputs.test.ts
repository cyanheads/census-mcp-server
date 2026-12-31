/**
 * @fileoverview Tests for reading a call's codes as one vintage spells them. The industry column
 * comes from a stubbed cache lookup, whose own rule is tested with the service.
 * @module tests/tools/vintage-inputs.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CallerInputs,
  describeRenamedInputs,
  readVintageInputs,
  unknownPredicateHint,
} from '@/mcp-server/tools/vintage-inputs.js';
import { censusCallContext } from '@/services/census-api/census-request.js';
import { getVariableCacheService } from '@/services/variable-cache/variable-cache-service.js';

vi.mock('@/services/variable-cache/variable-cache-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/variable-cache/variable-cache-service.js')>()),
  getVariableCacheService: vi.fn(),
}));

const findIndustryColumn = vi.fn();
/** Every dictionary here spells its codes as normalized, but the workforce one. */
const resolvePredicates = vi.fn();
const workforce = { dataset: 'timeseries/qwi/sa', year: 2025 };
const cbp2015 = { dataset: 'cbp', year: 2015 };
const ctx = () => censusCallContext(createMockContext());

beforeEach(() => {
  vi.clearAllMocks();
  findIndustryColumn.mockResolvedValue('NAICS2012');
  resolvePredicates.mockImplementation(async (predicates: object) => predicates);
  vi.mocked(getVariableCacheService).mockReturnValue({
    findIndustryColumn,
    resolvePredicates,
  } as never);
});

describe('readVintageInputs', () => {
  it('sends NAICS as the vintage column in predicates and variables, order kept', async () => {
    const given: CallerInputs = {
      predicates: { LFO: '001', NAICS: ['722', '31'], EMPSZES: '*' },
      variables: ['ESTAB', 'NAICS', 'EMP'],
    };
    const read = await readVintageInputs(given, cbp2015, ctx());

    expect(read).toEqual({
      predicates: { LFO: '001', NAICS2012: ['722', '31'], EMPSZES: '*' },
      variables: ['ESTAB', 'NAICS2012', 'EMP'],
      wildcards: ['EMPSZES'],
      listedPredicates: ['NAICS2012'],
      renamed: new Map([['NAICS', 'NAICS2012']]),
    });
    expect(Object.keys(read.predicates)).toEqual(['LFO', 'NAICS2012', 'EMPSZES']);
    expect(given.predicates).toHaveProperty('NAICS');
  });

  it('names a "*" on NAICS as a wildcard on the vintage column', async () => {
    const read = await readVintageInputs(
      { predicates: { NAICS: '*' }, variables: ['ESTAB'] },
      cbp2015,
      ctx(),
    );
    expect(read.wildcards).toEqual(['NAICS2012']);
  });

  it.each([
    ['both as predicates', { predicates: { NAICS: '722', NAICS2017: '722' }, variables: [] }],
    ['a column in variables', { predicates: { NAICS: '722' }, variables: ['NAICS2017'] }],
    ['a column as a predicate', { predicates: { NAICS2017: '722' }, variables: ['NAICS'] }],
  ])('leaves every name as given beside a revision column: %s', async (_case, given) => {
    const read = await readVintageInputs(given, cbp2015, ctx());
    expect(read.predicates).toEqual(given.predicates);
    expect(read.variables).toEqual(given.variables);
    expect(read.renamed.size).toBe(0);
    expect(findIndustryColumn).not.toHaveBeenCalled();
  });

  it('looks nothing up for a call that does not name NAICS, a label column included', async () => {
    const given = { predicates: { NAICS_LABEL: 'x', LFO: '001' }, variables: ['ESTAB'] };
    const read = await readVintageInputs(given, cbp2015, ctx());
    expect(read.predicates).toEqual(given.predicates);
    expect(findIndustryColumn).not.toHaveBeenCalled();
  });

  it.each([['NAICS'], [undefined]])(
    'changes nothing where the vintage publishes %s as its industry column',
    async (column) => {
      findIndustryColumn.mockResolvedValue(column);
      const read = await readVintageInputs(
        { predicates: { NAICS: '72' }, variables: ['NAICS'] },
        { dataset: 'timeseries/bds', year: 2023 },
        ctx(),
      );
      expect(read.predicates).toEqual({ NAICS: '72' });
      expect(read.variables).toEqual(['NAICS']);
      expect(read.renamed.size).toBe(0);
    },
  );

  it('takes wildcards and lists from the keys as the dataset spells them', async () => {
    findIndustryColumn.mockResolvedValue('industry');
    resolvePredicates.mockResolvedValue({ industry: '*', agegrp: ['A01', 'A02'] });
    const read = await readVintageInputs(
      { predicates: { NAICS: '*', AGEGRP: ['A01', 'A02'] }, variables: ['EMPEND', 'NAICS'] },
      workforce,
      ctx(),
    );
    expect(resolvePredicates).toHaveBeenCalledWith(
      { industry: '*', AGEGRP: ['A01', 'A02'] },
      'timeseries/qwi/sa',
      2025,
      expect.anything(),
    );
    expect(read).toMatchObject({
      predicates: { industry: '*', agegrp: ['A01', 'A02'] },
      variables: ['EMPEND', 'industry'],
      wildcards: ['industry'],
      listedPredicates: ['agegrp'],
      renamed: new Map([['NAICS', 'industry']]),
    });
  });

  it('leaves NAICS as given beside the column it would become', async () => {
    findIndustryColumn.mockResolvedValue('industry');
    const read = await readVintageInputs(
      { predicates: { NAICS: '72', INDUSTRY: '722' }, variables: [] },
      workforce,
      ctx(),
    );
    expect(read.predicates).toEqual({ NAICS: '72', INDUSTRY: '722' });
    expect(read.renamed.size).toBe(0);
  });

  it('reads no dictionary ahead of the level check where the codes are uppercase', async () => {
    await readVintageInputs({ predicates: { LFO: '001' }, variables: ['ESTAB'] }, cbp2015, ctx());
    expect(resolvePredicates).not.toHaveBeenCalled();
    expect(findIndustryColumn).not.toHaveBeenCalled();
  });

  it('keeps a predicate named like an object member as a key of its own', async () => {
    const given = { predicates: Object.assign(Object.create(null), { ['__proto__']: '1' }) };
    const read = await readVintageInputs({ ...given, variables: [] }, cbp2015, ctx());
    expect(Object.keys(read.predicates)).toEqual(['__proto__']);
  });
});

describe('describeRenamedInputs', () => {
  const as = (column: string) => new Map([['NAICS', column]]);

  it('groups the vintages of each column in year order, whatever order they loaded in', () => {
    expect(
      describeRenamedInputs(
        new Map([
          [2023, as('NAICS2017')],
          [2015, as('NAICS2012')],
          [2019, as('NAICS2017')],
        ]),
      ),
    ).toBe(
      'NAICS was read as NAICS2012 (2015) and NAICS2017 (2019, 2023). A code can cover different industries in different revisions.',
    );
  });

  it('adds no caution where every vintage used one column', () => {
    expect(
      describeRenamedInputs(
        new Map([
          [2018, as('NAICS2017')],
          [2019, as('NAICS2017')],
        ]),
      ),
    ).toBe('NAICS was read as NAICS2017 (2018-2019).');
  });

  it('says nothing when no vintage renamed a code', () => {
    expect(describeRenamedInputs(new Map([[2023, new Map()]]))).toBeUndefined();
    expect(describeRenamedInputs(new Map())).toBeUndefined();
  });
});

describe('unknownPredicateHint', () => {
  it('names the vintage column for an unsupported NAICS key, and NAICS for any year', async () => {
    expect(await unknownPredicateHint(['NAICS2017'], cbp2015, ctx())).toBe(
      "cbp (2015) names its industry column NAICS2012. Use that name, or NAICS, which reads as each year's own column when the call names no other NAICS column.",
    );
  });

  it('names NAICS alone where that is the published name', async () => {
    findIndustryColumn.mockResolvedValue('NAICS');
    expect(
      await unknownPredicateHint(['NAICS_LABEL'], { dataset: 'timeseries/bds', year: 2023 }, ctx()),
    ).toBe('timeseries/bds (2023) names its industry column NAICS. Use that name.');
  });

  it('keeps a step for the other unknown keys beside it', async () => {
    expect(await unknownPredicateHint(['BAD', 'NAICS2017', 'WORSE'], cbp2015, ctx())).toMatch(
      /For BAD and WORSE, call census_search_variables for the codes this dataset and year define\.$/,
    );
  });

  it('names the filters of the workforce series for any unknown key', async () => {
    expect(await unknownPredicateHint(['TIME'], workforce, ctx())).toBe(
      'Choose the period with year or years, and one quarter with predicates {"quarter": "4"}. The filters here are industry, ownercode, sex, agegrp, firmage, firmsize, seasonadj, and quarter. census_list_predicate_values lists the codes each one takes.',
    );
    expect(await unknownPredicateHint(['NAICS2022'], workforce, ctx())).toMatch(
      /^The filters here are industry, /,
    );
    expect(findIndustryColumn).not.toHaveBeenCalled();
  });

  it('says nothing without a NAICS key, or where the vintage has no industry column', async () => {
    expect(await unknownPredicateHint(['BAD'], cbp2015, ctx())).toBeUndefined();
    expect(findIndustryColumn).not.toHaveBeenCalled();
    findIndustryColumn.mockResolvedValue(undefined);
    expect(
      await unknownPredicateHint(['NAICS'], { dataset: 'acs/acs5', year: 2024 }, ctx()),
    ).toBeUndefined();
  });
});
