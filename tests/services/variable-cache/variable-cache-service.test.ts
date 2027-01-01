/**
 * @fileoverview Tests for VariableCacheService — the ACS-scoped margin-of-error inference,
 * required-predicate reporting, and the dataset/code validation the tools depend on.
 * @module tests/services/variable-cache/variable-cache-service.test
 */

import {
  JsonRpcErrorCode,
  type McpError,
  McpError as McpErrorClass,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusCallContext } from '@/services/census-api/census-request.js';
import { resetIndicatorFiles } from '@/services/census-files/indicator-store.js';
import type { CensusVariable, RawVariablesJson } from '@/services/variable-cache/types.js';
import {
  ambiguousRowDetails,
  annotationColumnsFor,
  CONCEPT_VINTAGES,
  DATASET_AVAILABLE_YEARS,
  defaultYearOf,
  describeAmbiguousRows,
  describeEmptyPredicatedResult,
  describeNaicsSectorRange,
  describeRecordRows,
  describeTableSplit,
  describeUnmatchedPredicateValues,
  describeUnsetPredicates,
  getVariableCacheService,
  initVariableCacheService,
  isAcsDataset,
  isCodeColumn,
  isFilterDimension,
  isRecordDimension,
  KNOWN_DATASETS,
  knownAppliedFilterDefaults,
  latestYearOf,
  resolveDataset,
  SIBLING_LOOKUP_DEADLINE_MS,
  shareColumnsFor,
  splitUnsetDimensions,
  VariableCacheService,
} from '@/services/variable-cache/variable-cache-service.js';
import {
  codeToken,
  everyWordMatcher,
  rankVariables,
} from '@/services/variable-cache/variable-search.js';
import { READ_ON, serveIndicators } from '../../helpers/indicator-files.js';

vi.mock('@/config/server-config.js', () => ({
  getDiscoveryConfig: vi.fn(() => ({ variableCacheTtlHours: 24, clampLimits: true })),
  getServerConfig: vi.fn(() => ({
    censusApiKey: 'test-key',
    variableCacheTtlHours: 24,
    clampLimits: true,
  })),
}));

/**
 * Bodies handed out in call order; a request past the end sees an empty variables map. A queued
 * `Response` is served as-is, which is how a non-2xx status and its body are staged.
 */
let responses: unknown[] = [];
let requestedUrls: string[] = [];

const queue = (...bodies: unknown[]) => {
  responses = bodies;
};

/** The servlet container error page the Census API answers a missing dataset+year path with. */
const TOMCAT_404 =
  '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title><style type="text/css">body {font-family:Tahoma,Arial,sans-serif;}</style></head><body><h1>HTTP Status 404 – Not Found</h1></body></html>';

let service: VariableCacheService;

beforeEach(() => {
  responses = [];
  requestedUrls = [];
  service = new VariableCacheService();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL) => {
      requestedUrls.push(String(url));
      const body = responses.shift() ?? { variables: {} };
      if (body instanceof Response) return Promise.resolve(body);
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * A trimmed acs/acs5 variables.json. The Census API omits the `B19013_001M` margin-of-error
 * entry even though the data API serves it — that omission is what the inference exists for.
 */
const acsVariablesJson = {
  variables: {
    B19013_001E: {
      label: 'Estimate!!Median household income in the past 12 months',
      concept: 'Median Household Income',
      predicateType: 'int',
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
    for: { label: 'Census API FIPS' },
  },
};

/**
 * A trimmed pep/charv variables.json, carrying the codes the fabricated MOE entries were
 * derived from: UNIVERSE, AGE, and MEDAGE all end in `E` without being ACS estimates.
 */
const pepVariablesJson = {
  variables: {
    UNIVERSE: { label: 'Universe', concept: 'Population Estimates', predicateType: 'string' },
    AGE: { label: 'Age Group Code', required: 'default displayed', predicateType: 'int' },
    MEDAGE: { label: 'Median Age', concept: 'Population Estimates', predicateType: 'float' },
    POP: { label: 'Population', concept: 'Population Estimates', predicateType: 'int' },
    SEX: { label: 'Sex Code', required: 'default displayed', predicateType: 'int' },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  },
};

/** A trimmed cbp variables.json — `STATE` is a geography field that happens to end in `E`. */
const cbpVariablesJson = {
  variables: {
    ESTAB: {
      label: 'Number of establishments',
      concept: 'Business Patterns',
      predicateType: 'int',
    },
    STATE: { label: 'State', concept: '', predicateType: 'string' },
    NAICS2017: { label: '2017 NAICS code', required: 'default displayed', predicateType: 'string' },
    LFO: {
      label: 'Legal form of organization code',
      required: 'default displayed',
      predicateType: 'string',
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  },
};

/**
 * A trimmed dec/ddhca variables.json. POPGROUP is the one dimension it filters on and it
 * carries both a published value map and the `_LABEL` attribute.
 */
const ddhcaVariablesJson = {
  variables: {
    T01001_001N: { label: 'Total population', concept: 'Total Population', predicateType: 'int' },
    POPGROUP: {
      label: 'Race/Ethnic Group',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'POPGROUP_LABEL',
      values: { item: { '001': 'Total population', '1002': 'European alone' } },
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  },
};

/**
 * A trimmed ecnbasic variables.json. TAXSTAT publishes no value map, only a label attribute;
 * NAICS2022 carries the mixed flag/label `attributes` list the Census publishes for it.
 */
const ecnbasicVariablesJson = {
  variables: {
    ESTAB: { label: 'Number of establishments', concept: 'Economic Census', predicateType: 'int' },
    NAICS2022: {
      label: '2022 NAICS code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'NAICS2022_F,NAICS2022_LABEL,NAICS2022_F',
      values: {
        item: { '00': 'Total for all sectors', '62': 'Health Care and Social Assistance' },
      },
    },
    TAXSTAT: {
      label: 'Tax status code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'TAXSTAT_LABEL',
    },
  },
};

describe('isAcsDataset', () => {
  it.each([
    'acs/acs5',
    'acs/acs5/profile',
    'acs/acs5/subject',
    'acs/acs5/cprofile',
    'acs/acs1',
    'acs/acs1/profile',
    'acs/acs1/subject',
    'acs/acs1/cprofile',
    'acs/acs1/spp',
    'acs/acsse',
  ])('treats %s as ACS', (dataset) => {
    expect(isAcsDataset(dataset)).toBe(true);
  });

  it.each([
    'pep/charv',
    'dec/pl',
    'dec/dhc',
    'dec/dp',
    'dec/sdhc',
    'dec/ddhca',
    'cbp',
    'ecnbasic',
    'nonemp',
    'geoinfo',
  ])('treats %s as non-ACS', (dataset) => {
    expect(isAcsDataset(dataset)).toBe(false);
  });

  it('covers every registered dataset — no code falls outside the two branches', () => {
    for (const dataset of KNOWN_DATASETS) {
      expect(typeof isAcsDataset(dataset)).toBe('boolean');
      expect(latestYearOf(dataset)).toBeTypeOf('number');
    }
  });
});

describe('VariableCacheService — margin-of-error inference on ACS', () => {
  it('infers the unlisted M sibling of an E-suffix estimate', async () => {
    queue(acsVariablesJson);

    const {
      variables: [estimate],
    } = await service.getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, createMockContext());

    expect(estimate?.moeCode).toBe('B19013_001M');
  });

  it('synthesizes the M entry so a direct lookup of it resolves', async () => {
    queue(acsVariablesJson);

    const {
      variables: [moe],
    } = await service.getVariablesByCode(['B19013_001M'], 'acs/acs5', 2024, createMockContext());

    expect(moe?.code).toBe('B19013_001M');
    expect(moe?.label).toContain('Margin of Error');
    expect(moe?.estimateCode).toBe('B19013_001E');
  });

  it('invents no margin for an estimate whose attribute list names none', async () => {
    queue({
      variables: {
        B19013_001E: {
          label: 'Estimate!!Median household income',
          predicateType: 'int',
          group: 'B19013',
          attributes: 'B19013_001EA,B19013_001M,B19013_001MA',
        },
        // api.census.gov answers B99191_001M with HTTP 400 "unknown variable".
        B99191_001E: {
          label: 'Estimate!!Total:',
          concept: 'Allocation of Individuals Income',
          predicateType: 'int',
          group: 'B99191',
          attributes: 'B99191_001EA',
        },
      },
    });

    const found = await service.lookupVariables(
      ['B19013_001E', 'B19013_001M', 'B99191_001E', 'B99191_001M'],
      'acs/acs5',
      2024,
      createMockContext(),
    );
    const table = await service.resolveGroup('B99191', 'acs/acs5', 2024, createMockContext());

    expect([...found.keys()]).toEqual(['B19013_001E', 'B19013_001M', 'B99191_001E']);
    expect(found.get('B19013_001E')?.moeCode).toBe('B19013_001M');
    expect(found.get('B99191_001E')).not.toHaveProperty('moeCode');
    expect(table.columns).toEqual(['B99191_001E', 'B99191_001EA']);
  });

  /**
   * The Census publishes each M column's own record (`…/variables/B19013_001M.json`): the label
   * swaps the estimate's leading `Estimate!!` for `Margin of Error!!`, and the record names the
   * estimate it annotates. The synthesized entry has to read the same without fetching it.
   */
  it('labels the synthesized M entry the way the Census publishes it (#58)', async () => {
    queue(acsVariablesJson);

    const {
      variables: [moe],
    } = await service.getVariablesByCode(['B19013_001M'], 'acs/acs5', 2024, createMockContext());

    expect(moe).toMatchObject({
      label: 'Margin of Error!!Median household income in the past 12 months',
      attributeOf: 'B19013_001E',
      attributeType: 'MARGIN_OF_ERROR',
      predicateType: 'int',
    });
    expect(requestedUrls.filter((u) => u.includes('/variables/'))).toEqual([]);
  });

  it('marks an M code variables.json does list as the margin of its estimate (#58)', async () => {
    queue({
      variables: {
        B01003_001E: {
          label: 'Estimate!!Total',
          concept: 'Total Population',
          predicateType: 'int',
        },
        B01003_001M: {
          label: 'Margin of Error!!Total',
          concept: 'Total Population',
          predicateType: 'int',
        },
      },
    });

    const {
      variables: [moe],
    } = await service.getVariablesByCode(['B01003_001M'], 'acs/acs5', 2024, createMockContext());

    expect(moe).toMatchObject({
      label: 'Margin of Error!!Total',
      estimateCode: 'B01003_001E',
      attributeOf: 'B01003_001E',
      attributeType: 'MARGIN_OF_ERROR',
    });
  });

  /** A profile percent column is labelled `Percent!!…`; its margin is `Percent Margin of Error!!…`. */
  it('labels the margin of a Percent!! estimate as a percent margin of error (#58)', async () => {
    queue({
      variables: {
        DP03_0062PE: {
          label:
            'Percent!!INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)',
          concept: 'Selected Economic Characteristics',
          predicateType: 'int',
          group: 'DP03',
        },
      },
    });

    const {
      variables: [moe],
    } = await service.getVariablesByCode(
      ['DP03_0062PM'],
      'acs/acs5/profile',
      2024,
      createMockContext(),
    );

    expect(moe?.label).toBe(
      'Percent Margin of Error!!INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)',
    );
    expect(moe?.attributeOf).toBe('DP03_0062PE');
  });

  it('prefixes a label with no Estimate!! segment rather than dropping any of it (#58)', async () => {
    queue({
      variables: {
        B01003_001E: {
          label: 'Total population',
          concept: 'Total Population',
          predicateType: 'int',
        },
      },
    });

    const {
      variables: [moe],
    } = await service.getVariablesByCode(['B01003_001M'], 'acs/acs5', 2024, createMockContext());

    expect(moe?.label).toBe('Margin of Error!!Total population');
  });

  /** `S1701_C03_001E` is a float percentage and the Census publishes its M column as a float too. */
  it('gives the synthesized M entry the predicate type of its estimate', async () => {
    queue({
      variables: {
        S1701_C03_001E: {
          label:
            'Estimate!!Percent below poverty level!!Population for whom poverty status is determined',
          concept: 'Poverty Status in the Past 12 Months',
          predicateType: 'float',
          group: 'S1701',
        },
      },
    });

    const {
      variables: [moe],
    } = await service.getVariablesByCode(
      ['S1701_C03_001M'],
      'acs/acs5/subject',
      2024,
      createMockContext(),
    );

    expect(moe?.predicateType).toBe('float');
    expect(moe?.label).toBe(
      'Margin of Error!!Percent below poverty level!!Population for whom poverty status is determined',
    );
  });

  /**
   * The year medians (`B25035_001E`, median year structure built) are typed `string`, but the
   * Census publishes their margins as `int` (`/data/2024/acs/acs5/variables/B25035_001M.json`).
   */
  it('types the margin of a string-typed estimate as int, as the Census publishes it', async () => {
    queue({
      variables: {
        B25035_001E: {
          label: 'Estimate!!Median year structure built',
          concept: 'Median Year Structure Built',
          predicateType: 'string',
          group: 'B25035',
        },
      },
    });

    const {
      variables: [moe],
    } = await service.getVariablesByCode(['B25035_001M'], 'acs/acs5', 2024, createMockContext());

    expect(moe?.predicateType).toBe('int');
  });

  /**
   * Older vintages put `Estimate` in a later segment, and the published margin replaces that
   * segment in place: `/data/2010/acs/acs5/subject/variables/S0101_C01_001M.json` is
   * "Total!!Margin of Error!!Total population", and the 2009 profile publishes
   * "Number!!Margin of Error!!…" and "Percent!!Margin of Error!!…".
   */
  it.each([
    [
      'acs/acs5/subject',
      2010,
      'S0101_C01_001',
      'Total!!Estimate!!Total population',
      'Total!!Margin of Error!!Total population',
    ],
    [
      'acs/acs5/profile',
      2009,
      'DP02_0001',
      'Number!!Estimate!!HOUSEHOLDS BY TYPE!!Total households',
      'Number!!Margin of Error!!HOUSEHOLDS BY TYPE!!Total households',
    ],
    [
      'acs/acs5/profile',
      2009,
      'DP02_0001P',
      'Percent!!Estimate!!HOUSEHOLDS BY TYPE!!Total households',
      'Percent!!Margin of Error!!HOUSEHOLDS BY TYPE!!Total households',
    ],
  ])(
    'labels a %s %i margin by replacing its Estimate segment in place (#58)',
    async (dataset, year, stem, label, expected) => {
      queue({
        variables: {
          [`${stem}E`]: {
            label,
            concept: 'Profile',
            predicateType: 'int',
            group: stem.slice(0, 4),
          },
        },
      });

      const {
        variables: [moe],
      } = await service.getVariablesByCode([`${stem}M`], dataset, year, createMockContext());

      expect(moe?.label).toBe(expected);
    },
  );

  /**
   * ACS variables.json lists geography columns beside the estimates — `STATE` and `PLACE` on every
   * vintage, `AITSCE` and `LSAD_NAME` on the older ones — each with `group: "N/A"`. They end in E
   * but are no estimate, and `/data/2024/acs/acs5/variables/STATM.json` is a 404.
   */
  it('infers no margin for a table-less column that happens to end in E', async () => {
    queue({
      variables: {
        STATE: { label: 'State', group: 'N/A', limit: 0 },
        LSAD_NAME: {
          label: 'Legal/Statistical Area Description name',
          predicateType: 'string',
          group: 'N/A',
        },
        B19013_001E: {
          label: 'Estimate!!Median household income in the past 12 months',
          concept: 'Median Household Income',
          predicateType: 'int',
          group: 'B19013',
        },
      },
    });
    const ctx = createMockContext();

    const {
      variables: [state, name],
    } = await service.getVariablesByCode(['STATE', 'LSAD_NAME'], 'acs/acs5', 2009, ctx);
    expect(state?.moeCode).toBeUndefined();
    expect(name?.moeCode).toBeUndefined();
    await expect(
      service.getVariablesByCode(['STATM', 'LSAD_NAMM'], 'acs/acs5', 2009, ctx),
    ).rejects.toMatchObject({
      data: { reason: 'variable_not_found', missingCodes: ['STATM', 'LSAD_NAMM'] },
    });
    const { variables } = await service.searchVariables(
      { query: 'state', dataset: 'acs/acs5', year: 2009, limit: 10 },
      ctx,
    );
    expect(variables.map((v) => v.code)).toEqual(['STATE']);
  });

  /**
   * The synthesized label used to keep the estimate's `Estimate!!` segment, so every M code matched
   * one more word of an "estimate" query than its own estimate did and took the whole first tier.
   */
  it('ranks an estimate with its margin rather than behind it for an "estimate" query (#58)', async () => {
    queue(acsVariablesJson);

    const { variables } = await service.searchVariables(
      {
        query: 'annotation of estimate median household income',
        dataset: 'acs/acs5',
        year: 2024,
        limit: 20,
      },
      createMockContext(),
    );

    expect(variables[0]?.code).toBe('B19013_001E');
    expect(variables.map((v) => v.code)).toContain('B19013_001M');
  });
});

describe('VariableCacheService — margin-of-error inference off outside ACS', () => {
  it('leaves a pep/charv E-suffix code with no moeCode', async () => {
    queue(pepVariablesJson);

    const { variables: vars } = await service.getVariablesByCode(
      ['UNIVERSE', 'MEDAGE'],
      'pep/charv',
      2023,
      createMockContext(),
    );

    expect(vars.map((v) => v.moeCode)).toEqual([undefined, undefined]);
  });

  it('reports variable_not_found for the M code pep/charv never had', async () => {
    queue(pepVariablesJson);

    await expect(
      service.getVariablesByCode(['UNIVERSM', 'AGM'], 'pep/charv', 2023, createMockContext()),
    ).rejects.toMatchObject({
      data: { reason: 'variable_not_found', missingCodes: ['UNIVERSM', 'AGM'] },
    });
  });

  it('keeps synthetic MOE entries out of pep/charv search results', async () => {
    queue(pepVariablesJson);

    const { variables } = await service.searchVariables(
      { query: 'population', dataset: 'pep/charv', year: 2023, limit: 50 },
      createMockContext(),
    );

    expect(variables.map((v) => v.code)).not.toContain('MEDAGM');
    expect(variables.every((v) => !v.label.startsWith('Margin of Error'))).toBe(true);
  });

  it('does not fabricate a margin of error for the cbp STATE geography field', async () => {
    queue(cbpVariablesJson);

    const {
      variables: [state],
    } = await service.getVariablesByCode(['STATE'], 'cbp', 2023, createMockContext());
    expect(state?.moeCode).toBeUndefined();

    queue(cbpVariablesJson);
    await expect(
      service.getVariablesByCode(['STATM'], 'cbp', 2023, createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'variable_not_found' } });
  });
});

/**
 * A trimmed acs/acs5/cprofile 2024 variables.json. The comparison profiles publish no margins of
 * error at all: the data API answers `CP03_2024_062M` with HTTP 400, so an inferred M code would
 * advertise a column that cannot be queried.
 */
const cprofileVariablesJson = {
  variables: {
    CP03_2024_062E: {
      label:
        '2020-2024 Estimates!!INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)',
      concept: 'Comparative Economic Characteristics',
      predicateType: 'int',
      group: 'CP03',
      attributes: 'CP03_2024_062EA,CP03_2024to2019_062SS',
    },
    CP03_2019_062E: {
      label:
        '2015-2019 Estimates!!INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)',
      concept: 'Comparative Economic Characteristics',
      predicateType: 'int',
      group: 'CP03',
      attributes: 'CP03_2019_062EA,CP03_2024to2019_062SS',
    },
  },
};

describe('VariableCacheService — no margin-of-error inference on the comparison profiles (#52)', () => {
  it.each(['acs/acs5/cprofile', 'acs/acs1/cprofile'])(
    'leaves a %s estimate with no moeCode',
    async (dataset) => {
      queue(cprofileVariablesJson);

      const { variables: vars } = await service.getVariablesByCode(
        ['CP03_2024_062E', 'CP03_2019_062E'],
        dataset,
        2024,
        createMockContext(),
      );

      expect(vars.map((v) => v.moeCode)).toEqual([undefined, undefined]);
    },
  );

  it('reports variable_not_found for the M code the comparison profile does not publish', async () => {
    queue(cprofileVariablesJson);

    await expect(
      service.getVariablesByCode(
        ['CP03_2024_062M'],
        'acs/acs5/cprofile',
        2024,
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      data: { reason: 'variable_not_found', missingCodes: ['CP03_2024_062M'] },
    });
  });

  it('keeps synthesized margins out of a comparison-profile search', async () => {
    queue(cprofileVariablesJson);

    const { variables } = await service.searchVariables(
      { query: 'median household income', dataset: 'acs/acs5/cprofile', year: 2024, limit: 50 },
      createMockContext(),
    );

    expect(variables.map((v) => v.code)).toEqual(['CP03_2019_062E', 'CP03_2024_062E']);
    expect(variables.every((v) => v.moeCode === undefined)).toBe(true);
  });
});

/**
 * acs/acs1/spp labels POPGROUP through `POPGROUP_TTL` on the 2012 through 2017 vintages, and
 * through `POPGROUP_LABEL` elsewhere. Without the label column the applied default goes unnamed.
 */
const sppTtlVariablesJson = {
  variables: {
    S0201_001E: {
      label: 'Estimate!!TOTAL NUMBER OF RACES REPORTED!!Total population',
      concept: 'SELECTED POPULATION PROFILE IN THE UNITED STATES',
      predicateType: 'int',
      group: 'S0201',
    },
    POPGROUP: {
      label: 'Race/Ethnic Group',
      required: 'default displayed',
      predicateType: 'string',
      group: 'S0201PR,S0201',
      attributes: 'POPGROUP_TTL',
    },
    ITERATION: {
      label: 'Iteration code',
      predicateType: 'string',
      group: 'S0201',
      attributes: 'ITERATION_TTL',
    },
    GEOCOMP: { label: 'GEO_ID Component', required: 'default displayed', predicateType: 'string' },
  },
};

describe('VariableCacheService — a _TTL label attribute (#52)', () => {
  it('takes POPGROUP_TTL as the label column of a required dimension', async () => {
    queue(sppTtlVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'acs/acs1/spp', year: 2012, supplied: [] },
      createMockContext(),
    );

    expect(check.unset).toEqual([
      { code: 'POPGROUP', label: 'Race/Ethnic Group', labelAttribute: 'POPGROUP_TTL' },
    ]);
  });

  /**
   * A record dimension is recognized by its label column, and requesting one changes which rows
   * a query returns. `_TTL` is read as a label only where the dataset marks the dimension required.
   */
  it('does not turn a column with a _TTL attribute into a record dimension', async () => {
    queue(sppTtlVariablesJson);

    const dimensions = await service.getRecordDimensions('acs/acs1/spp', 2012, createMockContext());

    expect(dimensions).toEqual([]);
  });
});

describe('VariableCacheService.checkPredicates', () => {
  it('names every required predicate the caller left unset', async () => {
    queue(cbpVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'cbp', year: 2023, supplied: [] },
      createMockContext(),
    );

    expect(check.unset.map((p) => p.code)).toEqual(['LFO', 'NAICS2017']);
    expect(check.unset.find((p) => p.code === 'NAICS2017')?.label).toBe('2017 NAICS code');
    expect(check.unknown).toEqual([]);
  });

  it('drops a predicate from the unset list once it is supplied', async () => {
    queue(cbpVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'cbp', year: 2023, supplied: ['NAICS2017'] },
      createMockContext(),
    );

    expect(check.unset.map((p) => p.code)).toEqual(['LFO']);
    // A supplied dimension is still one the dataset declares (#92).
    expect(check.filterDimensions).toEqual(['LFO', 'NAICS2017']);
  });

  it('never reports GEOCOMP — every dataset declares it and its default is the whole geography', async () => {
    queue(cbpVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'cbp', year: 2023, supplied: [] },
      createMockContext(),
    );

    expect(check.unset.map((p) => p.code)).not.toContain('GEOCOMP');
    expect(check.filterDimensions).not.toContain('GEOCOMP');
  });

  it('leaves an ACS query with nothing to report — GEOCOMP is its only required entry', async () => {
    queue(acsVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'acs/acs5', year: 2024, supplied: [] },
      createMockContext(),
    );

    expect(check.unset).toEqual([]);
    expect(check.filterDimensions).toEqual([]);
  });

  it('reports pep/charv demographic dimensions, which default to an all-persons total', async () => {
    queue(pepVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'pep/charv', year: 2023, supplied: ['SEX'] },
      createMockContext(),
    );

    expect(check.unset.map((p) => p.code)).toEqual(['AGE']);
  });

  it('flags a supplied key that is not a variable in the dataset', async () => {
    queue(cbpVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'cbp', year: 2023, supplied: ['NAICS2022', 'BOGUSKEY'] },
      createMockContext(),
    );

    expect(check.unknown).toEqual(['NAICS2022', 'BOGUSKEY']);
  });

  it('accepts a known variable that is not marked required as a predicate', async () => {
    queue(cbpVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'cbp', year: 2023, supplied: ['ESTAB'] },
      createMockContext(),
    );

    expect(check.unknown).toEqual([]);
  });
});

describe('VariableCacheService — filter dimension metadata', () => {
  it('captures the published value map and the label attribute of a dimension', async () => {
    queue(ddhcaVariablesJson);

    const popgroup = await service.findVariable('POPGROUP', 'dec/ddhca', 2020, createMockContext());

    expect(popgroup?.labelAttribute).toBe('POPGROUP_LABEL');
    expect(popgroup?.values).toEqual({ '001': 'Total population', '1002': 'European alone' });
  });

  /**
   * `attributes` mixes flag columns with the label column, sometimes repeating one. Taking the
   * first entry would request `NAICS2022_F` and echo back a suppression flag instead of a label.
   */
  it('picks the label column out of a mixed attributes list', async () => {
    queue(ecnbasicVariablesJson);

    const naics = await service.findVariable('NAICS2022', 'ecnbasic', 2022, createMockContext());

    expect(naics?.labelAttribute).toBe('NAICS2022_LABEL');
  });

  it('leaves a dimension with no published values undecorated but still labeled', async () => {
    queue(ecnbasicVariablesJson);

    const taxstat = await service.findVariable('TAXSTAT', 'ecnbasic', 2022, createMockContext());

    expect(taxstat?.values).toBeUndefined();
    expect(taxstat?.labelAttribute).toBe('TAXSTAT_LABEL');
  });

  it('returns undefined for a code the dataset does not define', async () => {
    queue(cbpVariablesJson);

    await expect(
      service.findVariable('POPGROUP', 'cbp', 2023, createMockContext()),
    ).resolves.toBeUndefined();
  });

  it('carries the label attribute through to the unset-dimension report', async () => {
    queue(ddhcaVariablesJson);

    const check = await service.checkPredicates(
      { dataset: 'dec/ddhca', year: 2020, supplied: [] },
      createMockContext(),
    );

    expect(check.unset).toEqual([
      { code: 'POPGROUP', label: 'Race/Ethnic Group', labelAttribute: 'POPGROUP_LABEL' },
    ]);
  });

  it('lists the dimensions a dataset filters on, without GEOCOMP', async () => {
    queue(cbpVariablesJson);

    const dimensions = await service.getFilterDimensions('cbp', 2023, createMockContext());

    expect(dimensions.map((d) => d.code)).toEqual(['LFO', 'NAICS2017']);
  });
});

/**
 * A trimmed pep/charv variables.json carrying the two shapes #27 turns on: MONTH is not required
 * and publishes MONTH_DESC, so it labels which record a row is; YEAR is required and publishes no
 * attribute at all, so naming it in `get=` enumerates every vintage instead of echoing one.
 */
const charvRecordVariablesJson = {
  variables: {
    POP: {
      label: 'Population Estimate',
      concept: 'Population Estimates',
      predicateType: 'int',
      group: 'PEP_ALLDATA',
    },
    MEDAGE: {
      label: 'Median Age',
      concept: 'Population Estimates',
      predicateType: 'float',
      group: 'PEP_ALLDATA',
    },
    MONTH: {
      label: 'Vintage Month',
      predicateType: 'string',
      attributes: 'MONTH_DESC',
      group: 'PEP_ALLDATA',
    },
    UNIVERSE: {
      label: 'Universe',
      predicateType: 'string',
      attributes: 'UNIVERSE_DESC',
      group: 'PEP_ALLDATA',
    },
    YEAR: {
      label: 'Vintage Year',
      required: 'default displayed',
      predicateType: 'string',
      group: 'PEP_ALLDATA',
    },
    POPGROUP: {
      label: 'Population Group',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'POPGROUP_LABEL',
      group: 'PEP_ALLDATA',
    },
    SUMLEVEL: { label: 'Summary Level code', predicateType: 'string', group: 'N/A' },
  },
};

describe('VariableCacheService.findIndustryColumn (#209)', () => {
  /** Every NAICS-named entry each dictionary publishes, `required` as served. */
  const REQUIRED = { required: 'default displayed' };
  it.each([
    ['cbp', 2015, { NAICS2012: REQUIRED, NAICS2012_TTL: {} }, 'NAICS2012'],
    ['cbp', 2023, { NAICS2017: REQUIRED }, 'NAICS2017'],
    ['nonemp', 2002, { NAICS2002: {}, NAICS_TTL: {} }, 'NAICS2002'],
    ['ecnbasic', 2012, { NAICS2012: REQUIRED, NAICS2012_TTL: {}, FOOTID_NAICS: {} }, 'NAICS2012'],
    ['timeseries/bds', 2023, { NAICS: REQUIRED }, 'NAICS'],
    ['timeseries/bds', 2023, { NAICS: REQUIRED, NAICS2017: {} }, 'NAICS'],
    ['cbp', 2023, { NAICS2017: REQUIRED, NAICS2022: REQUIRED }, undefined],
    ['pep/charv', 2025, { AGE: REQUIRED }, undefined],
  ] as const)('%s %i reads %j as %s', async (dataset, year, entries, column) => {
    queue({
      variables: Object.fromEntries(
        Object.entries({ ESTAB: {}, ...entries }).map(([code, entry]) => [
          code,
          { label: code, predicateType: 'string', ...entry },
        ]),
      ),
    });
    expect(await service.findIndustryColumn(dataset, year, createMockContext())).toBe(column);
  });

  it('names none on a file dataset, for no request', async () => {
    expect(await service.findIndustryColumn('bps', 2024, createMockContext())).toBeUndefined();
    expect(requestedUrls).toEqual([]);
  });
});

describe('VariableCacheService.getRecordDimensions', () => {
  it.each([
    ['nonemp', 2002, true, true],
    ['nonemp', 2002, false, false],
    ['nonemp', 2003, true, false],
    ['cbp', 2023, true, false],
  ] as const)(
    'pairs a standalone industry title only on nonemp 2002 (#135): %s %i title=%s',
    async (dataset, year, title, paired) => {
      queue({
        variables: {
          NAICS2002: { label: 'NAICS Industry Code' },
          ...(title && { NAICS_TTL: { label: 'Title of NAICS code' } }),
        },
      });
      const dimensions = await service.getRecordDimensions(dataset, year, createMockContext());
      expect(dimensions).toEqual(
        paired
          ? [{ code: 'NAICS2002', label: 'NAICS Industry Code', labelAttribute: 'NAICS_TTL' }]
          : [],
      );
    },
  );

  /**
   * `pep/charv` returns an April estimates-base row and a July estimate row for one geography.
   * MONTH is what separates them; a query that does not request it gets two rows that differ only
   * in the number.
   *
   * The dimensions the dataset marks required are excluded even when they publish a label
   * attribute of their own. Those are not what splits the rows — the API applies one default to
   * them — and naming a required dimension's bare code in `get=` flips it from applying that
   * default to enumerating every category of it, which is thousands of rows for one geography.
   */
  it('finds the column that separates records and leaves the defaulted dimensions alone', async () => {
    queue(charvRecordVariablesJson);

    const dimensions = await service.getRecordDimensions('pep/charv', 2023, createMockContext());

    expect(dimensions).toEqual([
      { code: 'MONTH', label: 'Vintage Month', labelAttribute: 'MONTH_DESC' },
      { code: 'UNIVERSE', label: 'Universe', labelAttribute: 'UNIVERSE_DESC' },
    ]);
  });

  it('finds none on a dataset that returns one row per geography', async () => {
    queue(cbpVariablesJson);

    const dimensions = await service.getRecordDimensions('cbp', 2023, createMockContext());

    expect(dimensions).toEqual([]);
  });
});

/**
 * #131: the one rule each kind of dimension is recognized by. `getFilterDimensions`,
 * `getRecordDimensions`, and census_list_predicate_values all read these, so the tool accepts
 * exactly the codes the data tools name as filter or record dimensions.
 */
describe('isFilterDimension and isRecordDimension (#131)', () => {
  it.each([
    {
      dataset: 'pep/charv',
      year: 2023,
      json: charvRecordVariablesJson,
      code: 'MONTH',
      filter: false,
      record: true,
    },
    {
      dataset: 'pep/charv',
      year: 2023,
      json: charvRecordVariablesJson,
      code: 'UNIVERSE',
      filter: false,
      record: true,
    },
    {
      dataset: 'pep/charv',
      year: 2023,
      json: charvRecordVariablesJson,
      code: 'YEAR',
      filter: true,
      record: false,
    },
    {
      dataset: 'pep/charv',
      year: 2023,
      json: charvRecordVariablesJson,
      code: 'POPGROUP',
      filter: true,
      record: false,
    },
    {
      dataset: 'pep/charv',
      year: 2023,
      json: charvRecordVariablesJson,
      code: 'POP',
      filter: false,
      record: false,
    },
    {
      dataset: 'cbp',
      year: 2023,
      json: cbpVariablesJson,
      code: 'GEOCOMP',
      filter: false,
      record: false,
    },
    {
      dataset: 'cbp',
      year: 2023,
      json: cbpVariablesJson,
      code: 'ESTAB',
      filter: false,
      record: false,
    },
    // A _TTL attribute labels a required dimension only, so it never makes a record dimension.
    {
      dataset: 'acs/acs1/spp',
      year: 2012,
      json: sppTtlVariablesJson,
      code: 'ITERATION',
      filter: false,
      record: false,
    },
    {
      dataset: 'acs/acs1/spp',
      year: 2012,
      json: sppTtlVariablesJson,
      code: 'POPGROUP',
      filter: true,
      record: false,
    },
  ])(
    '$dataset $code: filter $filter, record $record',
    async ({ dataset, year, json, code, filter, record }) => {
      queue(json);

      const variable = await service.findVariable(code, dataset, year, createMockContext());

      expect(variable).toBeDefined();
      expect(isFilterDimension(variable as CensusVariable)).toBe(filter);
      expect(isRecordDimension(variable as CensusVariable)).toBe(record);
    },
  );
});

describe('VariableCacheService.findPublicationProbes', () => {
  /**
   * A wildcard group-by only reads the data file when a measure is in `get=`, and how many codes
   * come back depends on which table that measure belongs to: on dec/ddhca the total-population
   * table publishes far more population groups than the sex-by-age tables do. The coarsest table
   * gives the widest set, and cell count is what identifies it.
   */
  it('picks one measure, from the coarsest table', async () => {
    queue({
      variables: {
        T01001_001N: { label: 'Total', predicateType: 'int', group: 'T01001' },
        T02001_001N: { label: 'Total', predicateType: 'int', group: 'T02001' },
        T02001_002N: { label: 'Male', predicateType: 'int', group: 'T02001' },
        T02003_001N: { label: 'Total', predicateType: 'int', group: 'T02003' },
        T02003_002N: { label: 'Male', predicateType: 'int', group: 'T02003' },
        T02003_003N: { label: 'Female', predicateType: 'int', group: 'T02003' },
        POPGROUP: {
          label: 'Race/Ethnic Group',
          required: 'default displayed',
          predicateType: 'string',
          group: 'T01001,T02001,T02003',
        },
        SUMLEVEL: { label: 'Summary Level code', predicateType: 'string', group: 'N/A' },
      },
    });

    const probes = await service.findPublicationProbes('dec/ddhca', 2020, createMockContext());

    expect(probes).toEqual(['T01001_001N']);
  });

  /**
   * dec/ddhcb has no table every group sits in: at each geography a group is published in only
   * one household-type table and only one tenure table (api.census.gov, 2026-10-13: T03001 alone
   * publishes 1,497 of the 2,996 groups nationally). The coarsest table would withhold the other
   * half, so the check unions the two tenure tables, the family with the fewest members.
   */
  it('unions the smallest table family on dec/ddhcb, one measure per table', async () => {
    queue({
      variables: {
        T03001_001N: { label: '!!Total', predicateType: 'int', group: 'T03001' },
        T03002_001N: { label: '!!Total:', predicateType: 'int', group: 'T03002' },
        T03002_002N: {
          label: '!!Total:!!Family households',
          predicateType: 'int',
          group: 'T03002',
        },
        T03003_001N: { label: '!!Total:', predicateType: 'int', group: 'T03003' },
        T03003_003N: { label: '!!Married couple family', predicateType: 'int', group: 'T03003' },
        T03003_002N: { label: '!!Family households:', predicateType: 'int', group: 'T03003' },
        T03004_001N: { label: '!!Total:', predicateType: 'int', group: 'T03004' },
        T03004_002N: { label: '!!Family households:', predicateType: 'int', group: 'T03004' },
        T03004_003N: { label: '!!Married couple family', predicateType: 'int', group: 'T03004' },
        T03004_004N: { label: '!!Other family:', predicateType: 'int', group: 'T03004' },
        T04001_001N: { label: '!!Total', predicateType: 'int', group: 'T04001' },
        T04002_004N: { label: '!!Total:!!Renter occupied', predicateType: 'int', group: 'T04002' },
        T04002_001N: { label: '!!Total:', predicateType: 'int', group: 'T04002' },
        T04002_002N: { label: '!!Owned with a mortgage', predicateType: 'int', group: 'T04002' },
        POPGROUP: {
          label: 'Race/Ethnic Group',
          required: 'default displayed',
          predicateType: 'string',
          group: 'T03002,T03001,T04002,T04001,T03004,T03003',
        },
        GEO_ID: {
          label: 'Geography',
          predicateType: 'string',
          group: 'T03002,T03001,T04002,T04001,T03004,T03003',
        },
        SUMLEVEL: { label: 'Summary Level code', predicateType: 'string', group: 'N/A' },
      },
    });

    const probes = await service.findPublicationProbes('dec/ddhcb', 2020, createMockContext());

    expect(probes).toEqual(['T04001_001N', 'T04002_001N']);
    expect(requestedUrls).toHaveLength(1);
  });

  /**
   * Geography and metadata columns are answerable from the dataset's own dictionary, so naming
   * one leaves the wildcard reporting every declared code as if the dataset published it.
   */
  it('finds no probe when the dataset publishes no measure column', async () => {
    queue({
      variables: {
        SUMLEVEL: { label: 'Summary Level code', predicateType: 'string', group: 'N/A' },
        NAICS2002: {
          label: 'NAICS code',
          required: 'default displayed',
          predicateType: 'string',
          group: 'N/A',
        },
      },
    });

    const probes = await service.findPublicationProbes('nonemp', 2007, createMockContext());

    expect(probes).toEqual([]);
  });

  /**
   * Characterization: pep/charv 2023 files POP under its three tables at once, so the comma-joined
   * group is one table here and its only int column is the probe.
   */
  it('probes pep/charv 2023 with POP, filed under its three tables at once', async () => {
    queue(pepCharvLiveJson);

    const probes = await service.findPublicationProbes('pep/charv', 2023, createMockContext());

    expect(probes).toEqual(['POP']);
  });

  /**
   * Characterization, the side of the no-table rule it must leave alone: a dataset with a measure in
   * a table keeps probing with that measure, even beside an int column filed under no table.
   */
  it('keeps a tabled measure ahead of an int column filed under no table', async () => {
    queue({
      variables: {
        NRCPTOT: { label: 'Receipts', predicateType: 'int', group: 'N/A' },
        NESTAB: { label: 'Establishments', predicateType: 'int' },
        T01001_001N: { label: 'Total', predicateType: 'int', group: 'T01001' },
      },
    });

    const probes = await service.findPublicationProbes('dec/ddhca', 2020, createMockContext());

    expect(probes).toEqual(['T01001_001N']);
  });

  /**
   * The 2025 vintage files every column under `group: "N/A"`, so no table holds POP. Finding no
   * probe returned all 5,545 declared POPGROUP codes unchecked, where 2023 returns the ones the
   * dataset publishes; POP, an int column filed under no table, answers the same wildcard.
   */
  it('probes pep/charv 2025 with POP, an int column filed under no table', async () => {
    queue(pepCharv2025Json);

    const probes = await service.findPublicationProbes('pep/charv', 2025, createMockContext());

    expect(probes).toEqual(['POP']);
  });

  /**
   * Characterization, the other side of the no-table rule: a required int and a float filed under no
   * table are no probe, so nothing to check against stays nothing rather than a guess.
   */
  it('finds no probe when nothing filed under no table is an int measure', async () => {
    queue({
      variables: {
        AGE: { label: 'Age', required: 'default displayed', predicateType: 'int', group: 'N/A' },
        MEDAGE: { label: 'Median Age', predicateType: 'float', group: 'N/A' },
        YEAR: { label: 'Vintage Year', predicateType: 'string', group: 'N/A' },
      },
    });

    const probes = await service.findPublicationProbes('pep/charv', 2023, createMockContext());

    expect(probes).toEqual([]);
  });
});

/**
 * pep/charv 2025 as variables.json publishes it (api.census.gov, 2026-12-16), POPGROUP's 5,545
 * `values` trimmed to two: the 2023 vintage's 19 columns with the same types, required flags, and
 * label attributes, but every one filed under `group: "N/A"` and none carrying a concept.
 */
const pepCharv2025Json = {
  variables: {
    AGE: {
      label: 'Age Group Code',
      required: 'default displayed',
      predicateType: 'string',
      group: 'N/A',
      attributes: 'AGE_DESC',
    },
    CBSA: { label: 'Metropolitan/Micropolitan Statistical Area', group: 'N/A' },
    COUNTY: { label: 'County', group: 'N/A' },
    CSA: { label: 'Combined Statistical Area', group: 'N/A' },
    GEOCOMP: {
      label: 'GEO_ID Component',
      required: 'default displayed',
      predicateType: 'string',
      group: 'N/A',
    },
    GEO_ID: { label: 'Geography', predicateType: 'string', group: 'N/A', attributes: 'NAME' },
    HISP: {
      label: 'Hispanic Origin Code',
      required: 'default displayed',
      predicateType: 'string',
      group: 'N/A',
      attributes: 'HISP_DESC',
    },
    MEDAGE: { label: 'Median Age', predicateType: 'float', group: 'N/A' },
    METDIV: { label: 'Metropolitan Division', group: 'N/A' },
    MONTH: {
      label: 'Vintage Month',
      predicateType: 'string',
      group: 'N/A',
      attributes: 'MONTH_DESC',
    },
    NATION: { label: 'Nation', group: 'N/A' },
    POP: { label: 'Population Estimate', predicateType: 'int', group: 'N/A' },
    POPGROUP: {
      label: 'Population Group',
      required: 'default displayed',
      predicateType: 'string',
      group: 'N/A',
      attributes: 'POPGROUP_LABEL',
      values: { item: { '001': 'Total population', '002': 'White alone' } },
    },
    REGION: { label: 'Region', group: 'N/A' },
    SEX: {
      label: 'Sex Code',
      required: 'default displayed',
      predicateType: 'string',
      group: 'N/A',
      attributes: 'SEX_DESC',
    },
    STATE: { label: 'State', group: 'N/A' },
    SUMLEVEL: { label: 'Summary Level code', predicateType: 'string', group: 'N/A' },
    UNIVERSE: {
      label: 'Universe',
      predicateType: 'string',
      group: 'N/A',
      attributes: 'UNIVERSE_DESC',
    },
    YEAR: {
      label: 'Vintage Year',
      required: 'default displayed',
      predicateType: 'string',
      group: 'N/A',
    },
    for: { label: "Census API FIPS 'for' clause", predicateType: 'fips-for', group: 'N/A' },
    in: { label: "Census API FIPS 'in' clause", predicateType: 'fips-in', group: 'N/A' },
    ucgid: {
      label: 'Uniform Census Geography Identifier clause',
      predicateType: 'ucgid',
      group: 'N/A',
    },
  },
};

/**
 * #146: the 2025 dictionary files its columns differently from 2023's, but the data tools read the
 * same dimensions from it: the five filters 2023 declares, MONTH and UNIVERSE as the columns that
 * separate records, and POP and MEDAGE as measures rather than code columns (#141).
 */
describe('VariableCacheService — the pep/charv 2025 dictionary (#146)', () => {
  it('reads the filter and record dimensions 2023 declares, and POP and MEDAGE as measures', async () => {
    queue(pepCharv2025Json);
    const ctx = createMockContext();

    const filters = await service.getFilterDimensions('pep/charv', 2025, ctx);
    const records = await service.getRecordDimensions('pep/charv', 2025, ctx);
    const measures = await service.getVariablesByCode(['POP', 'MEDAGE'], 'pep/charv', 2025, ctx);

    expect(filters.map((d) => d.code)).toEqual(['AGE', 'HISP', 'POPGROUP', 'SEX', 'YEAR']);
    expect(records).toEqual([
      { code: 'MONTH', label: 'Vintage Month', labelAttribute: 'MONTH_DESC' },
      { code: 'UNIVERSE', label: 'Universe', labelAttribute: 'UNIVERSE_DESC' },
    ]);
    expect(measures.variables.map((v) => [v.code, v.codeColumn ?? false])).toEqual([
      ['POP', false],
      ['MEDAGE', false],
    ]);
    expect(requestedUrls).toEqual(['https://api.census.gov/data/2025/pep/charv/variables.json']);
  });
});

describe('describeUnsetPredicates', () => {
  it('names each dimension with its label and says the API supplied the default', () => {
    const text = describeUnsetPredicates(
      [
        { code: 'LFO', label: 'Legal form of organization code' },
        { code: 'NAICS2017', label: '2017 NAICS code' },
      ],
      'cbp',
      2023,
    );

    expect(text).toContain('NAICS2017 (2017 NAICS code)');
    expect(text).toContain('LFO (Legal form of organization code)');
    expect(text).toContain('applied its own default');
    expect(text).toContain('census_list_predicate_values');
  });

  /**
   * The label of the default the API applied is the only thing separating an all-categories
   * total from one arbitrary category, so it has to reach the caller verbatim.
   */
  it('quotes the applied default label for each dimension that echoed one', () => {
    const text = describeUnsetPredicates(
      [{ code: 'POPGROUP', label: 'Race/Ethnic Group', labelAttribute: 'POPGROUP_LABEL' }],
      'dec/ddhca',
      2020,
      { POPGROUP: 'European alone' },
    );

    expect(text).toContain('POPGROUP (Race/Ethnic Group)');
    expect(text).toContain('"European alone"');
    expect(text).toContain('applied_filters');
  });

  /**
   * pep/charv defaults YEAR to one vintage and returns a row per matching combination, but
   * declares no label attribute for it — so two rows come back identical apart from the number.
   * Naming YEAR without saying its default is unreadable leaves it looking like the one
   * dimension nothing was applied to, which is the opposite of the truth.
   */
  it('says so when a dimension publishes no label to echo', () => {
    const text = describeUnsetPredicates(
      [
        { code: 'SEX', label: 'Sex Code', labelAttribute: 'SEX_DESC' },
        { code: 'YEAR', label: 'Vintage Year' },
      ],
      'pep/charv',
      2023,
      { SEX: 'Both Male and Female' },
    );

    expect(text).toContain('SEX (Sex Code) — the API applied "Both Male and Female"');
    expect(text).toContain('YEAR (Vintage Year) — which value the API applied is not visible');
    expect(text).not.toContain('YEAR (Vintage Year) — the API applied');
  });

  /**
   * nonemp vintages before 2012 declare a NAICS dimension with no label attribute at all, so
   * their rows carry no applied_filters — promising the labels are repeated there sends a caller
   * looking for a field that is absent.
   */
  it('promises no per-row echo when no dimension published a label', () => {
    const text = describeUnsetPredicates(
      [{ code: 'NAICS2002', label: 'NAICS Industry Code' }],
      'nonemp',
      2005,
    );

    expect(text).not.toContain('applied_filters');
    expect(text).toContain('publishes no label');
  });

  /**
   * Only some defaults are an all-categories total. `pep/charv` defaults `YEAR` to 2020, so a
   * blanket "this is the total" would misreport it. Several rows for one geography is a separate
   * matter with its own wording — this warning stays about what a default covers.
   */
  it('does not claim the values are a total across every category', () => {
    const text = describeUnsetPredicates(
      [{ code: 'YEAR', label: 'Vintage Year' }],
      'pep/charv',
      2023,
    );

    expect(text).not.toMatch(/total across all categories/);
    expect(text).toContain('one ordinary category on others');
  });

  /**
   * `census_get_variable` resolves the dimension, not its values — pointing a caller there for
   * the code to supply sends them back with the same question they arrived with.
   */
  it('points at the value lookup rather than the variable lookup', () => {
    const text = describeUnsetPredicates([{ code: 'LFO', label: 'Legal form' }], 'cbp', 2023);
    expect(text).toContain('census_list_predicate_values');
    expect(text).not.toContain('census_get_variable');
  });

  it('names the applied 2020 estimate year and the filter for the vintage year', () => {
    const text = describeUnsetPredicates(
      [
        { code: 'AGE', label: 'Age group' },
        { code: 'YEAR', label: 'Vintage Year' },
      ],
      'pep/charv',
      2023,
      { AGE: 'All ages', YEAR: '2020' },
    );
    expect(text).toContain('YEAR (Vintage Year) — the API applied "2020"');
    expect(text).toContain('{"YEAR": "2023"}');
    expect(text).toContain('applied_filters');
  });

  /** #146: the 2025 vintage applies the same 2020 default, and its own year is 2025. */
  it('names the applied 2020 estimate year and the 2025 filter on the 2025 vintage', () => {
    const text = describeUnsetPredicates(
      [{ code: 'YEAR', label: 'Vintage Year' }],
      'pep/charv',
      2025,
      { YEAR: '2020' },
    );
    expect(text).toContain('YEAR (Vintage Year) — the API applied "2020"');
    expect(text).toContain(
      `Set predicates {"YEAR": "2025"} to select the vintage's own estimate year`,
    );
  });
});

describe('describeEmptyPredicatedResult', () => {
  it('suggests the array form for a comma-containing scalar only while enabled', () => {
    const predicates = { NAICS2017: '5112, 518210' };
    const enabled = describeEmptyPredicatedResult([], predicates, 'cbp', 2023, ['ESTAB'], true);
    expect(enabled).toContain('{"NAICS2017":["5112","518210"]}');
    expect(enabled).toContain('NAICS2017 value this query sent');
    const disabled = describeEmptyPredicatedResult([], predicates, 'cbp', 2023, ['ESTAB']);
    expect(disabled).not.toContain('pass an array');
  });

  it('keeps range and publication recovery for a list with no rows', () => {
    const text = describeEmptyPredicatedResult(
      [],
      { NAICS2017: ['48', '999999'] },
      'cbp',
      2023,
      ['ESTAB'],
      true,
    );
    expect(text).toContain('send "48-49"');
    expect(text).toContain('check the NAICS2017 values');
    expect(text).toContain('unpublished at the queried geography level');
  });

  it('names an unset ecnbasic NAICS dimension as the likely cause of an empty result', () => {
    const text = describeEmptyPredicatedResult(
      [{ code: 'NAICS2022', label: '2022 NAICS code' }],
      {},
      'ecnbasic',
      2022,
      ['ESTAB'],
    );

    expect(text).toContain('until NAICS2022 is set');
    expect(text).toContain('{"NAICS2022": "<code>"}');
  });

  /**
   * An unknown predicate value is a 204, not a 400, so an empty result can come from a value
   * the caller supplied rather than from a dimension it left out.
   */
  it('points at the supplied values too, since a bad one returns nothing rather than erroring', () => {
    const text = describeEmptyPredicatedResult([], { NAICS2017: 'ZZZZ' }, 'cbp', 2023, ['ESTAB']);

    expect(text).toContain('does not exist in cbp (2023)');
    expect(text).toContain('NAICS2017 value');
  });

  it('lists three codes as prose rather than chaining "and"', () => {
    const text = describeEmptyPredicatedResult(
      [],
      { EMPSZES: '001', LFO: '001', NAICS2017: '5112' },
      'cbp',
      2021,
      ['ESTAB'],
    );

    expect(text).toContain('check the EMPSZES, LFO, and NAICS2017 values');
    expect(text).not.toContain('and LFO and');
  });

  /**
   * #114: a valid code can be published at the level and still have no row beside the other
   * predicates' values — cbp withholds a size class of an industry in a small county — so with more
   * than one predicate the value check names that cause too. One predicate has nothing beside it.
   */
  it('names a combination with the other predicates as a cause only when several were sent', () => {
    const combined = describeEmptyPredicatedResult(
      [],
      { EMPSZES: '212', NAICS2017: '5112' },
      'cbp',
      2023,
      ['ESTAB'],
    );
    expect(combined).toBe(
      'A predicate value that does not exist in cbp (2023) also returns nothing rather than an error, so check the EMPSZES and NAICS2017 values this query sent — census_list_predicate_values enumerates the codes each dimension accepts. A valid code can also be unpublished at the queried geography level or in combination with the other predicates this query sent; pass the same geography_level to a live enumeration, while dictionary lists do not validate publication at that level.',
    );
    for (const predicates of [{ NAICS2017: '5112' }, { NAICS2017: ['5112', '48-49'] }]) {
      expect(
        describeEmptyPredicatedResult([], predicates, 'cbp', 2023, ['ESTAB'], true),
      ).not.toContain('in combination');
    }
  });

  it('returns nothing when the dataset has no predicates in play', () => {
    expect(describeEmptyPredicatedResult([], {}, 'acs/acs5', 2024, ['B19013_001E'])).toBe('');
  });

  /**
   * #101: a default that is the all-categories total publishes wherever its geography does, so
   * naming it sends the caller to set a dimension that changes nothing — cbp answers 204 for
   * NAICS2017 "48" with EMPSZES and LFO set to "001" exactly as it does with them unset. Only a
   * default that is one category can empty a result: ecnbasic's NAICS sector and the one
   * POPGROUP group dec/ddhca and dec/ddhcb fall back on.
   */
  it.each([
    ['ecnbasic', 2022, ['NAICS2022', 'TAXSTAT', 'TYPOP'], 'NAICS2022'],
    ['ecnbasic', 2012, ['NAICS2012', 'TAXSTAT', 'TYPOP'], 'NAICS2012'],
    ['dec/ddhca', 2020, ['POPGROUP'], 'POPGROUP'],
    ['dec/ddhcb', 2020, ['POPGROUP'], 'POPGROUP'],
    ['cbp', 2021, ['EMPSZES', 'LFO', 'NAICS2017'], undefined],
    ['nonemp', 2024, ['LFO', 'NAICS2022', 'RCPSZES'], undefined],
    ['acs/acs1/spp', 2024, ['POPGROUP'], undefined],
    ['pep/charv', 2023, ['YEAR'], undefined],
  ] as const)('%s (%i) with %j unset names only %s (#101)', (dataset, year, unset, named) => {
    const text = describeEmptyPredicatedResult(
      unset.map((code) => ({ code, label: `${code} label` })),
      {},
      dataset,
      year,
      ['ESTAB'],
    );

    if (named) {
      expect(text).toBe(
        `${dataset} (${year}) may publish nothing at this level until ${named} is set — add predicates, e.g. {"${named}": "<code>"}.`,
      );
    } else {
      expect(text).toBe('');
    }
  });

  describe('a two-digit NAICS value inside a published range (#101)', () => {
    it('names 48-49 for cbp NAICS2017 "48", keeps the value check, and blames neither EMPSZES nor LFO', () => {
      const text = describeEmptyPredicatedResult(
        [
          { code: 'EMPSZES', label: 'Employment size of establishments code' },
          { code: 'LFO', label: 'Legal form of organization code' },
        ],
        { NAICS2017: '48' },
        'cbp',
        2021,
        ['ESTAB'],
      );

      expect(text).toBe(
        'cbp (2021) publishes sector 48-49 only as the range "48-49", never as "48" alone, so NAICS2017 "48" returns no row — send "48-49" for the whole sector, or a longer code starting with 48 for part of it. A predicate value that does not exist in cbp (2021) also returns nothing rather than an error, so check the NAICS2017 value this query sent — census_list_predicate_values enumerates the codes each dimension accepts. A valid code can also be unpublished at the queried geography level; pass the same geography_level to a live enumeration, while dictionary lists do not validate publication at that level.',
      );
    });

    it.each([
      ['cbp', 2012, 'NAICS2012', '48', '48-49'],
      ['nonemp', 2024, 'NAICS2022', '44', '44-45'],
      ['nonemp', 1997, 'NAICS1997', '33', '31-33'],
      ['abscs', 2021, 'NAICS2017', '44', '44-45'],
      ['absnesd', 2023, 'NAICS2022', '48', '48-49'],
      ['timeseries/bds', 1978, 'NAICS', '31', '31-33'],
      ['timeseries/bds', 2023, 'NAICS', '45', '44-45'],
      ['timeseries/bds', 2023, 'NAICS', '49', '48-49'],
      ['ecnbasic', 2017, 'NAICS2017', '45', '44-45'],
    ])('names the range under %s (%i) %s "%s"', (dataset, year, code, value, range) => {
      const text = describeEmptyPredicatedResult([], { [code]: value }, dataset, year, ['ESTAB']);

      expect(text).toContain(`so ${code} "${value}" returns no row — send "${range}"`);
      expect(text).toContain(`check the ${code} value`);
    });

    it.each([
      ['NAICS2017', '5112'],
      ['NAICS2017', '48-49'],
      ['NAICS2017', '*'],
      ['LFO', '48'],
    ])('adds no range line for %s "%s"', (code, value) => {
      const text = describeEmptyPredicatedResult([], { [code]: value }, 'cbp', 2021, ['ESTAB']);

      expect(text).not.toContain('publishes sector');
      expect(text).toContain(`check the ${code} value`);
    });
  });

  /**
   * #68: dec/ddhca publishes 1360 (Alaska Native alone) in T02002 at `us`, so a T02003 query for it
   * comes back empty although the value exists. The tables that split the groups lead the hint;
   * the value check stays behind them, since an unknown value also returns nothing.
   */
  it('leads with the sibling tables when a dec/ddhca sex-by-age table came back empty (#68)', () => {
    const text = describeEmptyPredicatedResult([], { POPGROUP: '1360' }, 'dec/ddhca', 2020, [
      'T02003_001N',
    ]);

    expect(text).toContain('T02001 or T02002');
    expect(text.indexOf('T02002')).toBeLessThan(text.indexOf('check the POPGROUP value'));
  });

  it('names T03002, T03003, and T03004 for an empty dec/ddhcb T03001 query (#54)', () => {
    const text = describeEmptyPredicatedResult([], { POPGROUP: '1002' }, 'dec/ddhcb', 2020, [
      'T03001_001N',
    ]);

    expect(text).toContain('T03002, T03003, or T03004');
    expect(text).not.toContain('T04001');
  });

  /** An unset POPGROUP applies one group, which sits in one table per family like any other. */
  it('names the sibling tables when POPGROUP was left unset too', () => {
    const text = describeEmptyPredicatedResult(
      [{ code: 'POPGROUP', label: 'Race/Ethnic Group', labelAttribute: 'POPGROUP_LABEL' }],
      {},
      'dec/ddhcb',
      2020,
      ['T04002_004N'],
    );

    expect(text).toContain('T04001');
    expect(text).toContain('until POPGROUP is set');
  });

  /** T01001 publishes every group the dataset serves, so nothing about it is split. */
  it('adds no table guidance for dec/ddhca T01001 (characterization)', () => {
    const text = describeEmptyPredicatedResult([], { POPGROUP: '1002' }, 'dec/ddhca', 2020, [
      'T01001_001N',
    ]);

    expect(text).toBe(
      'A predicate value that does not exist in dec/ddhca (2020) also returns nothing rather than an error, so check the POPGROUP value this query sent — census_list_predicate_values enumerates the codes each dimension accepts. A valid code can also be unpublished at the queried geography level; pass the same geography_level to a live enumeration, while dictionary lists do not validate publication at that level.',
    );
  });
});

/**
 * #114: the Census API answers a predicate list with the published combinations of its values and
 * drops a value it publishes nothing for. Each listed value is judged against the codes the whole
 * result's records carry for its dimension, literally — `MONTH=07` and `EMPSZES=1` return no row
 * where `7` and `001` do, and a matched value is echoed as sent.
 */
describe('describeUnmatchedPredicateValues (#114)', () => {
  const codes = (...values: string[]) => values.map((code) => ({ code, label: code }));

  it('names a pep/charv YEAR no row came back for, with the value check', () => {
    expect(
      describeUnmatchedPredicateValues(
        { YEAR: ['2020', '2023', '2019'], MONTH: '7' },
        { YEAR: codes('2020', '2023'), MONTH: codes('7') },
        'pep/charv',
        2023,
      ),
    ).toBe(
      'No row came back for 1 of the 3 listed predicate values: YEAR "2019". A predicate value that does not exist in pep/charv (2023) also returns nothing rather than an error, so check YEAR "2019" — census_list_predicate_values enumerates the codes each dimension accepts. A valid code can also be unpublished at the queried geography level or in combination with the other predicates this query sent; pass the same geography_level to a live enumeration, while dictionary lists do not validate publication at that level.',
    );
  });

  it('says nothing when every listed value matched, and judges no scalar or "*" predicate', () => {
    for (const predicates of [
      { NAICS2017: ['5112', '518210'], LFO: '999' },
      { NAICS2017: '48', LFO: '*' },
      {},
    ]) {
      expect(
        describeUnmatchedPredicateValues(
          predicates,
          { NAICS2017: codes('5112', '518210'), LFO: codes('001') },
          'cbp',
          2023,
        ),
      ).toBeUndefined();
    }
  });

  it('compares literally, so "07" is unmatched beside a returned "7"', () => {
    const text = describeUnmatchedPredicateValues(
      { MONTH: ['07', '7'] },
      { MONTH: codes('7') },
      'pep/charv',
      2023,
    );
    expect(text).toContain('No row came back for 1 of the 2 listed predicate values: MONTH "07".');
    expect(text).toContain('so check MONTH "07"');
  });

  it('counts a repeated value once', () => {
    expect(
      describeUnmatchedPredicateValues(
        { NAICS2017: ['5112', '5112', '999999'] },
        { NAICS2017: codes('5112') },
        'cbp',
        2023,
      ),
    ).toContain('1 of the 2 listed predicate values: NAICS2017 "999999".');
  });

  it('gives a range value its range alone, and the value check only to the rest', () => {
    const rangeOnly = describeUnmatchedPredicateValues(
      { NAICS2017: ['5112', '48', '31'] },
      { NAICS2017: codes('5112') },
      'cbp',
      2023,
    );
    expect(rangeOnly).toBe(
      'No row came back for 2 of the 3 listed predicate values: NAICS2017 "48" and NAICS2017 "31". cbp (2023) publishes sector 48-49 only as the range "48-49", never as "48" alone, so NAICS2017 "48" returns no row — send "48-49" for the whole sector, or a longer code starting with 48 for part of it. cbp (2023) publishes sector 31-33 only as the range "31-33", never as "31" alone, so NAICS2017 "31" returns no row — send "31-33" for the whole sector, or a longer code starting with 31 for part of it.',
    );
    const mixed = describeUnmatchedPredicateValues(
      { NAICS2017: ['5112', '48', '999999'], LFO: ['001', '48'] },
      { NAICS2017: codes('5112'), LFO: codes('001') },
      'cbp',
      2023,
    );
    expect(mixed).toContain('send "48-49" for the whole sector');
    expect(mixed).toContain('so check NAICS2017 "999999" and LFO "48" —');
    // 48 is a NAICS range code, not an LFO one.
    expect(mixed?.match(/publishes sector/g)).toHaveLength(1);
  });

  /**
   * cbp lists "51" (Information) alone in every NAICS dictionary it declares, beside "48-49" and
   * never "48", so 51 is a two-digit sector it publishes, and a miss on it is a value to check.
   */
  it('names no range for a two-digit sector a business dataset publishes alone', () => {
    const text = describeUnmatchedPredicateValues(
      { NAICS2017: ['51', '5112'] },
      { NAICS2017: codes('5112') },
      'cbp',
      2023,
    );
    expect(text).toContain(
      'No row came back for 1 of the 2 listed predicate values: NAICS2017 "51".',
    );
    expect(text).not.toContain('publishes sector');
    expect(text).toContain('so check NAICS2017 "51"');
    expect(text).not.toContain('in combination');
  });

  it('judges no dimension the records do not carry', () => {
    expect(
      describeUnmatchedPredicateValues(
        { GEO_ID: ['0500000US53033', '0500000US53999'] },
        {},
        'acs/acs5',
        2024,
      ),
    ).toBeUndefined();
  });
});

describe('knownAppliedFilterDefaults', () => {
  /** #146: the 2025 vintage applies the same YEAR 2020 default (api.census.gov, 2026-12-16). */
  it.each([2023, 2025])(
    'reports YEAR for the pep/charv %i vintage while neither selected nor filtered',
    (vintage) => {
      expect(knownAppliedFilterDefaults('pep/charv', vintage, ['POP'], { MONTH: '7' })).toEqual({
        YEAR: '2020',
      });
      expect(knownAppliedFilterDefaults('pep/charv', vintage, ['POP', 'YEAR'])).toEqual({});
      for (const YEAR of [String(vintage), '*', ['2020', String(vintage)]]) {
        expect(knownAppliedFilterDefaults('pep/charv', vintage, ['POP'], { YEAR })).toEqual({});
      }
    },
  );

  it('reports nothing for a pep/charv year with no vintage, or another dataset', () => {
    expect(knownAppliedFilterDefaults('pep/charv', 2024, ['POP'])).toEqual({});
    expect(knownAppliedFilterDefaults('cbp', 2023, ['ESTAB'])).toEqual({});
  });
});

/**
 * #101: cbp, ecnbasic, and nonemp publish manufacturing, retail trade, and transportation and
 * warehousing only as 31-33, 44-45, and 48-49, and answer every two-digit code inside one with no
 * row. The value is named, never rewritten: 49 alone is narrower than 48-49.
 */
describe('describeNaicsSectorRange (#101)', () => {
  it.each([
    ['31', '31-33'],
    ['32', '31-33'],
    ['33', '31-33'],
    ['44', '44-45'],
    ['45', '44-45'],
    ['48', '48-49'],
    ['49', '48-49'],
  ])('names "%s" as part of "%s" on cbp, ecnbasic, and nonemp', (value, range) => {
    for (const dataset of ['cbp', 'ecnbasic', 'nonemp']) {
      expect(describeNaicsSectorRange(dataset, 2021, 'NAICS2017', value)).toBe(
        `${dataset} (2021) publishes sector ${range} only as the range "${range}", never as "${value}" alone, so NAICS2017 "${value}" returns no row — send "${range}" for the whole sector, or a longer code starting with ${value} for part of it.`,
      );
    }
  });

  it('names the input the value was sent in', () => {
    expect(describeNaicsSectorRange('ecnbasic', 2022, 'within_naics', '31')).toContain(
      'so within_naics "31" returns no row',
    );
  });

  it.each(['48-49', '31-33', '44-45', '5112', '481', '4', '11', '62', '*', ''])(
    'says nothing for %j',
    (value) => {
      expect(describeNaicsSectorRange('cbp', 2021, 'NAICS2017', value)).toBe('');
    },
  );

  it.each(['acs/acs5', 'acs/acs1/spp', 'dec/ddhca', 'pep/charv', 'geoinfo'])(
    'says nothing on %s',
    (dataset) => {
      expect(describeNaicsSectorRange(dataset, 2021, 'NAICS2017', '48')).toBe('');
    },
  );
});

describe('describeTableSplit (#54, #68)', () => {
  it('names every table of the family and the ones to look in', () => {
    const text = describeTableSplit(['T03001_001N'], 'dec/ddhcb', false);

    expect(text).toContain('in only one of T03001, T03002, T03003, and T03004');
    expect(text).toContain('missing from T03001');
    expect(text).toContain('T03002, T03003, or T03004');
    expect(text).not.toContain('first-listed');
  });

  it('stays silent on one geography and one group from one table', () => {
    expect(describeTableSplit(['T03004_002N', 'T03004_003N'], 'dec/ddhcb', true)).toBe('');
  });

  /**
   * The Census answers a multi-table query only where the first-listed table publishes the group,
   * and reads the others as null where they do not — `T03001_001N,T04002_004N` for 3910 in WA is
   * 997 and null; the reverse order is HTTP 204.
   */
  it('explains the first-listed table on a request spanning tables, even for one row', () => {
    const text = describeTableSplit(['T03001_001N', 'T04002_004N'], 'dec/ddhcb', true);

    expect(text).toContain('missing from T03001');
    expect(text).toContain('missing from T04002');
    expect(text).toContain('T04001');
    expect(text).toMatch(/first-listed one, T03001/);
    expect(text).toContain('null');
  });

  /** T01001 nests over the sex-by-age tables, so leading with it still leaves T02001 split. */
  it('covers a family table listed after one outside every family', () => {
    const text = describeTableSplit(['T01001_001N', 'T02001_002N'], 'dec/ddhca', true);

    expect(text).toContain('T02002 or T02003');
    expect(text).toMatch(/first-listed one, T01001/);
  });

  it('points at the rest of the family when every table of it was requested', () => {
    const text = describeTableSplit(['T04001_001N', 'T04002_004N'], 'dec/ddhcb', false);

    expect(text).toContain('missing from T04001 or T04002');
    expect(text).toContain('another of them');
  });

  it.each([
    ['dec/ddhca', ['T01001_001N']],
    ['acs/acs5', ['B19013_001E', 'B01003_001E']],
    ['dec/dhc', ['T03001_001N']],
  ])('says nothing on %s %j, which no family splits', (dataset, codes) => {
    expect(describeTableSplit(codes, dataset, false)).toBe('');
  });
});

describe('VariableCacheService.describePuertoRicoCoverage (#120)', () => {
  /**
   * A slice of acs/acs5 2024: Puerto Rico–only tables beside their national twins, with the
   * published labels. B05012's lines match its twin's; B05001 and B05006 number the same lines
   * differently (B05006PR_004E is Western Europe, B05006_004E Denmark); B07201 has no line 022.
   */
  const acsTwinVariables = {
    variables: Object.fromEntries(
      (
        [
          ['B05012PR_002E', 'Estimate!!Total:!!Native'],
          ['B05012PR_003E', 'Estimate!!Total:!!Foreign-born'],
          ['B05012_002E', 'Estimate!!Total:!!Native'],
          ['B05012_003E', 'Estimate!!Total:!!Foreign-born'],
          ['B05001PR_002E', 'Estimate!!Total:!!U.S. citizen, born in Puerto Rico'],
          ['B05001_002E', 'Estimate!!Total:!!U.S. citizen, born in the United States'],
          ['B05006PR_004E', 'Estimate!!Total:!!Europe:!!Western Europe'],
          ['B05006_004E', 'Estimate!!Total:!!Europe:!!Northern Europe:!!Denmark'],
          ['B07201PR_022E', 'Estimate!!Total:!!Abroad 1 year ago'],
          ['B07201_001E', 'Estimate!!Total:'],
          ['B19013_001E', 'Estimate!!Median household income in the past 12 months'],
        ] as const
      ).map(([code, label]) => [
        code,
        { label, concept: `Concept of ${code}`, predicateType: 'int', group: code.split('_')[0] },
      ]),
    ),
  };

  /** One row of a geography; a null in `values` is a bare null, the way the Census API sends it. */
  const row = (geoid: string, values: Record<string, number | null>) => ({
    geographyName: geoid,
    geographyFips: geoid,
    geographyGeoid: geoid,
    variables: Object.fromEntries(
      Object.entries(values).map(([code, estimate]) => [code, { estimate, suppressed: false }]),
    ),
  });

  const coverage = (
    rows: ReturnType<typeof row>[],
    {
      dataset = 'acs/acs5',
      year = 2024,
      level = 'state',
      group,
    }: { dataset?: string; year?: number; level?: string; group?: string } = {},
  ) =>
    service.describePuertoRicoCoverage(
      { dataset, year, level, rows, ...(group && { group }) },
      createMockContext(),
    );

  beforeEach(() => serve({ '/data/2024/acs/acs5/variables.json': acsTwinVariables }));

  it('names a Puerto Rico–only table outside Puerto Rico, with the twin code whose label matches', async () => {
    expect(
      await coverage([row('53033', { B05012PR_003E: null, B05012_003E: 589378 })], {
        level: 'county',
      }),
    ).toBe(
      'B05012PR is a Puerto Rico–only table, so B05012PR_003E is null outside Puerto Rico. For the 50 states and DC, use its national twin B05012 — B05012_003E in place of B05012PR_003E.',
    );
  });

  it('names the national table inside Puerto Rico, with its Puerto Rico twin code', async () => {
    expect(await coverage([row('72', { B05012_003E: null })])).toBe(
      'B05012 covers the 50 states and DC, with a U.S. total that excludes Puerto Rico, so B05012_003E is null in Puerto Rico. For Puerto Rico, use its Puerto Rico twin B05012PR — B05012PR_003E in place of B05012_003E.',
    );
  });

  /** acs/acs5 2024 state:53,72 answers each code where the other one is null. */
  it('describes each table of a swapped pair once, in request order', async () => {
    const text = await coverage([
      row('53', { B05012PR_003E: null, B05012_003E: 1206843 }),
      row('72', { B05012PR_003E: 87466, B05012_003E: null }),
    ]);

    expect(text.indexOf('B05012PR is a Puerto Rico–only table')).toBe(0);
    expect(text).toContain('so B05012_003E is null in Puerto Rico');
    expect(text.split('Puerto Rico–only table')).toHaveLength(2);
  });

  it('reads every row, not only the first', async () => {
    const text = await coverage([
      row('72', { B05012PR_003E: 87466 }),
      row('53', { B05012PR_003E: 1 }),
      row('06', { B05012PR_003E: null }),
    ]);

    expect(text).toContain('B05012PR_003E is null outside Puerto Rico');
  });

  const PUERTO_RICO_ONLY =
    'B05012PR is a Puerto Rico–only table, so B05012PR_003E is null outside Puerto Rico. For the 50 states and DC, use its national twin B05012 — B05012_003E in place of B05012PR_003E.';
  const NATIONAL =
    'B05012 covers the 50 states and DC, with a U.S. total that excludes Puerto Rico, so B05012_003E is null in Puerto Rico. For Puerto Rico, use its Puerto Rico twin B05012PR — B05012PR_003E in place of B05012_003E.';

  /** A row of a level with no state in its GEOID (us, ZCTA, CBSA) is judged by the table alone. */
  it.each([
    ['us', '1', 'B05012PR_003E', PUERTO_RICO_ONLY],
    ['zip code tabulation area', '98101', 'B05012PR_003E', PUERTO_RICO_ONLY],
    ['zip code tabulation area', '00601', 'B05012_003E', NATIONAL],
    [
      'metropolitan statistical area/micropolitan statistical area',
      '42660',
      'B05012PR_003E',
      PUERTO_RICO_ONLY,
    ],
  ])('reads the table at %s %s, whose row carries no state', async (level, geoid, code, text) => {
    expect(await coverage([row(geoid, { [code]: null })], { level })).toBe(text);
  });

  /** Below the state level, the state is the first 2 digits of the row's GEOID, at any depth. */
  it.each([
    ['county', '53033', 'B05012PR_003E', PUERTO_RICO_ONLY],
    ['tract', '53033007101', 'B05012PR_003E', PUERTO_RICO_ONLY],
    ['block group', '530330071011', 'B05012PR_003E', PUERTO_RICO_ONLY],
    ['congressional district', '7298', 'B05012_003E', NATIONAL],
    ['county subdivision', '7212779693', 'B05012_003E', NATIONAL],
    ['block group', '721270001001', 'B05012_003E', NATIONAL],
    ['public use microdata area', '7200100', 'B05012_003E', NATIONAL],
  ])(
    'names the table at %s %s, where the row is on its own side',
    async (level, geoid, code, text) => {
      expect(await coverage([row(geoid, { [code]: null })], { level })).toBe(text);
    },
  );

  /**
   * A null on the side a table covers has another cause — B05012 is unpublished at block group,
   * and acs/acs1 filters B05006 out of most Washington counties — so the twin is no answer there.
   */
  it.each([
    ['state', '53', 'B05012_003E'],
    ['state', '72', 'B05012PR_003E'],
    ['county', '53033', 'B05012_003E'],
    ['congressional district', '5309', 'B05012_003E'],
    ['block group', '530330071011', 'B05012_003E'],
    ['block group', '721270001001', 'B05012PR_003E'],
    // A public use microdata area sits under a state alone, and its GEOID opens with the state:
    // acs/acs1 2024 filters B05006 out of every Washington PUMA.
    ['public use microdata area', '5320501', 'B05006_004E'],
  ])(
    'says nothing for a null at %s %s in %s, which covers that row',
    async (level, geoid, code) => {
      expect(await coverage([row(geoid, { [code]: null })], { level })).toBe('');
    },
  );

  /**
   * An "(or part)" level nests under a state in some hierarchies and under an urban or tribal area
   * in others, so its row's state can't be read, and a null there has no known side to judge.
   */
  it.each([
    ['county (or part)', '5306320000', 'B05012_003E'],
    ['county (or part)', '7203280000', 'B05012PR_003E'],
    ['place (or part)', '53063000033', 'B05012_003E'],
  ])(
    'says nothing for a null at %s %s in %s, whose state cannot be read',
    async (level, geoid, code) => {
      expect(await coverage([row(geoid, { [code]: null })], { level })).toBe('');
    },
  );

  it('counts only the rows on the uncovered side of a mixed result', async () => {
    const washington = row('53', { B05012_003E: null, B05012PR_003E: null });
    const puertoRico = row('72', { B05012_003E: null, B05012PR_003E: null });

    // Each table is named once, in request order, for the row on its uncovered side.
    expect(await coverage([washington, puertoRico])).toBe(`${NATIONAL} ${PUERTO_RICO_ONLY}`);
    expect(
      await coverage([row('53', { B05012_003E: null }), row('06', { B05012_003E: null })]),
    ).toBe('');
  });

  it.each([
    ['B05001PR_002E', '53', 'national twin', 'B05001', 'B05001_002E'],
    ['B05006PR_004E', '53', 'national twin', 'B05006', 'B05006_004E'],
    ['B05006_004E', '72', 'Puerto Rico twin', 'B05006PR', 'B05006PR_004E'],
  ])(
    'names the twin table of %s, null at state %s, but no code when the line labels differ',
    async (code, state, kind, twin, twinCode) => {
      const text = await coverage([row(state, { [code]: null })]);

      expect(text).toContain(`use its ${kind} ${twin}. `);
      expect(text).not.toContain(twinCode);
      // Each twin table in this slice is one line and the margin of error inferred for it.
      expect(text).toContain(
        `${code} has no line of the same number and label in ${twin}: find its counterpart with census_search_variables, query "${twin}", dataset "acs/acs5", year 2024, limit 2.`,
      );
    },
  );

  it('names the twin table but no code when the twin table has no line of that number', async () => {
    const text = await coverage([row('53', { B07201PR_022E: null })]);

    expect(text).toContain('use its national twin B07201. ');
    expect(text).not.toContain('B07201_022E');
    expect(text).toContain(
      'B07201PR_022E has no line of the same number and label in B07201: find its counterpart with census_search_variables, query "B07201", dataset "acs/acs5", year 2024, limit 2.',
    );
  });

  /**
   * acs/acs1 2024: B07201PR_022E ("Abroad 1 year ago") has no line 022 in B07201, whose 14 lines
   * and their margins of error are 28 variables, so its counterpart B07201_014E sits past the
   * search's default page of 20 — and a search with no dataset reads acs/acs5.
   */
  it("gives a recipe that lands the counterpart in one search of the call's own vintage", async () => {
    const abroad = 'Estimate!!Total:!!Abroad 1 year ago';
    const lines = Array.from({ length: 14 }, (_, i) => `B07201_${String(i + 1).padStart(3, '0')}E`);
    serve({
      '/data/2024/acs/acs1/variables.json': {
        variables: Object.fromEntries([
          [
            'B07201PR_022E',
            {
              label: abroad,
              concept: 'Mobility in Puerto Rico',
              predicateType: 'int',
              group: 'B07201PR',
            },
          ],
          ...lines.map((code, i) => [
            code,
            {
              label: i === 13 ? abroad : `Estimate!!Total:!!Line ${i + 1}`,
              concept: 'Mobility in the United States',
              predicateType: 'int',
              group: 'B07201',
            },
          ]),
        ]),
      },
    });

    const text = await coverage([row('53', { B07201PR_022E: null })], { dataset: 'acs/acs1' });

    expect(text).toContain(
      'B07201PR_022E has no line of the same number and label in B07201: find its counterpart with census_search_variables, query "B07201", dataset "acs/acs1", year 2024, limit 28.',
    );
    const [, query = '', dataset = '', year, limit] =
      /query "([^"]+)", dataset "([^"]+)", year (\d+), limit (\d+)\./.exec(text) ?? [];
    const search = (pageSize: number) =>
      service.searchVariables(
        { query, dataset, year: Number(year), limit: pageSize },
        createMockContext(),
      );

    const found = await search(Number(limit));
    expect(found.variables.map((variable) => variable.code)).toContain('B07201_014E');
    expect(found.totalMatches).toBeLessThanOrEqual(Number(limit));
    expect((await search(20)).variables.map((variable) => variable.code)).not.toContain(
      'B07201_014E',
    );
  });

  it('pairs each code with its twin, or names the ones that have none', async () => {
    const text = await coverage([
      row('06', { B05012PR_002E: null, B05012PR_003E: null, B05001PR_002E: null }),
    ]);

    expect(text).toContain(
      'so B05012PR_002E and B05012PR_003E are null outside Puerto Rico. For the 50 states and DC, use its national twin B05012 — B05012_002E in place of B05012PR_002E and B05012_003E in place of B05012PR_003E.',
    );
    expect(text).toContain('B05001PR is a Puerto Rico–only table, so B05001PR_002E is null');
  });

  it('gives a twinless Puerto Rico–only table the coverage sentence alone', async () => {
    serve({
      '/data/2024/acs/acs1/variables.json': {
        variables: {
          C06010PR_001E: {
            label: 'Estimate!!Total:',
            concept:
              'Place of Birth by Individual Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars) in Puerto Rico',
            predicateType: 'int',
            group: 'C06010PR',
          },
        },
      },
    });

    expect(await coverage([row('53', { C06010PR_001E: null })], { dataset: 'acs/acs1' })).toBe(
      'C06010PR is a Puerto Rico–only table, so C06010PR_001E is null outside Puerto Rico.',
    );
  });

  it('gives a table requested whole one sentence, naming no column', async () => {
    const columns = { B05012PR_002E: null, B05012PR_002M: null, B05012PR_003E: null };

    expect(await coverage([row('53', columns)], { group: 'B05012PR' })).toBe(
      'B05012PR is a Puerto Rico–only table, so its columns are null outside Puerto Rico. For the 50 states and DC, use its national twin B05012.',
    );
  });

  it('pairs a margin of error with its twin margin', async () => {
    expect(await coverage([row('53', { B05012PR_003E: null, B05012PR_003M: null })])).toContain(
      'B05012_003E in place of B05012PR_003E and B05012_003M in place of B05012PR_003M',
    );
  });

  it.each([
    ['a number on every row', { B05012PR_003E: 87466 }],
    ['a code outside these tables', { B19013_001E: null }],
  ])('says nothing for %s', async (_case, values) => {
    expect(await coverage([row('72', values)])).toBe('');
  });

  it('reads only a bare null: a withheld value or a text cell is not one', async () => {
    const rows = [
      {
        ...row('53', {}),
        variables: {
          B05012PR_002E: { estimate: null, suppressed: true, suppressionReason: 'withheld' },
          // Annotation-column text, keyed to a Puerto Rico–only line so a bare-null misread names it.
          B05012PR_003E: { estimate: null, suppressed: false, value: '250,000+' },
        },
      },
    ];

    expect(await coverage(rows)).toBe('');
  });

  it('reads the cached table index without a request, and no metadata off ACS', async () => {
    await service.resolveSpellings(['B05012PR_003E'], 'acs/acs5', 2024, createMockContext());
    const before = requestedUrls.length;

    expect(await coverage([row('53', { B05012PR_003E: null })])).not.toBe('');
    expect(requestedUrls).toHaveLength(before);

    expect(await coverage([row('53', { P1_001N: null })], { dataset: 'dec/pl', year: 2020 })).toBe(
      '',
    );
    expect(requestedUrls).toHaveLength(before);
  });
});

describe('resolveDataset (#32)', () => {
  /** The error resolveDataset throws for `input`, or undefined when it resolves. */
  const rejectionOf = (input: string | undefined): McpError | undefined => {
    try {
      resolveDataset(input);
      return;
    } catch (e) {
      return e as McpError;
    }
  };

  it.each([...KNOWN_DATASETS])('resolves the registered code %s to itself', (dataset) => {
    expect(resolveDataset(dataset)).toBe(dataset);
  });

  it.each([
    ['acs5', 'acs/acs5'],
    ['ACS5', 'acs/acs5'],
    ['ACS/ACS5', 'acs/acs5'],
    [' acs5 ', 'acs/acs5'],
    [' acs/acs5 ', 'acs/acs5'],
    ['acs1', 'acs/acs1'],
    ['Acs1', 'acs/acs1'],
    ['charv', 'pep/charv'],
    ['pl', 'dec/pl'],
    ['ddhca', 'dec/ddhca'],
    ['ddhcb', 'dec/ddhcb'],
    ['dhc', 'dec/dhc'],
    ['DP', 'dec/dp'],
    ['sdhc', 'dec/sdhc'],
    ['acsse', 'acs/acsse'],
    ['CBP', 'cbp'],
    ['ACS/ACS5/PROFILE', 'acs/acs5/profile'],
    // #213: an indicator program by its short code, and by the Census API's path for it.
    ['RESCONST', 'eits/resconst'],
    ['hv', 'eits/hv'],
    ['timeseries/eits/marts', 'eits/marts'],
    [' Timeseries/EITS/BFS ', 'eits/bfs'],
  ])('resolves %j to %s', (input, expected) => {
    expect(resolveDataset(input)).toBe(expected);
  });

  it.each(['timeseries/eits', 'timeseries/eits/ftd', 'timeseries/bps', 'eits/timeseries/eits/hv'])(
    'reads %j as no dataset (#213)',
    (input) => {
      expect(rejectionOf(input)).toMatchObject({ data: { reason: 'dataset_not_found' } });
    },
  );

  it('reads a blank optional dataset as the fallback', () => {
    expect(resolveDataset(undefined, 'acs/acs5')).toBe('acs/acs5');
    expect(resolveDataset('', 'acs/acs5')).toBe('acs/acs5');
    expect(resolveDataset('   ', 'acs/acs5')).toBe('acs/acs5');
  });

  it('rejects a blank required dataset as a missing code, not an unknown one', () => {
    for (const input of [undefined, '', '  ']) {
      const error = rejectionOf(input);

      expect(error?.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error?.data).toMatchObject({ reason: 'dataset_not_found' });
      expect(error?.message).toMatch(/no dataset code/i);
      expect(error?.message).not.toContain('Unknown dataset: ""');
    }
  });

  /** #62: the message says what was wrong, the hint the next step — never both in each. */
  it('states a blank required code in the message and leaves census_list_datasets to the hint', () => {
    const error = rejectionOf('  ');
    const hint = (error?.data as { recovery: { hint: string } } | undefined)?.recovery.hint;

    expect(error?.message).toBe('No dataset code was given.');
    expect(hint).toBe('Call census_list_datasets to discover valid dataset codes like acs/acs5.');
  });

  it('states an unknown code in the message and leaves census_list_datasets to the hint', () => {
    const error = rejectionOf('bogus');
    const hint = (error?.data as { recovery: { hint: string } } | undefined)?.recovery.hint;

    expect(error?.message).toBe('Unknown dataset: "bogus".');
    expect(hint).toBe('Call census_list_datasets to discover valid dataset codes like acs/acs5.');
  });

  /**
   * A third segment is shared: `profile` is the last segment of both acs/acs5/profile and
   * acs/acs1/profile, and `subject` became shared once acs/acs1/subject joined acs/acs5/subject.
   * Resolving one while it is unique would break the input the day a sibling is added.
   */
  it.each([
    ['profile', ['acs/acs5/profile', 'acs/acs1/profile']],
    ['Subject', ['acs/acs5/subject', 'acs/acs1/subject']],
    ['cprofile', ['acs/acs5/cprofile', 'acs/acs1/cprofile']],
    ['spp', ['acs/acs1/spp']],
  ])(
    'never resolves the third segment %j, and its hint names the codes ending in it',
    (input, codes) => {
      const error = rejectionOf(input);
      const hint = (error?.data as { recovery: { hint: string } } | undefined)?.recovery.hint;

      expect(error?.data).toMatchObject({ reason: 'dataset_not_found', dataset: input });
      expect(error?.message).toBe(
        `Unknown dataset: "${input}" is the last segment of a dataset code, not a dataset code of its own.`,
      );
      for (const code of codes) {
        expect(hint).toContain(code);
        expect(error?.message).not.toContain(code);
      }
      expect(hint).toMatch(/^Pass the full code/);
    },
  );

  it.each(['acs', 'dec', 'pep', 'acs5/subject', 'nonemployer-statistics/ns'])(
    'rejects %j as an unknown dataset',
    (input) => {
      expect(() => resolveDataset(input)).toThrow(
        expect.objectContaining({
          code: JsonRpcErrorCode.NotFound,
          data: expect.objectContaining({ reason: 'dataset_not_found', dataset: input }),
        }),
      );
    },
  );

  it('carries the recovery hint that points at census_list_datasets', () => {
    expect(() => resolveDataset('nope/nope')).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({
          recovery: { hint: expect.stringContaining('census_list_datasets') },
        }),
      }),
    );
  });

  /** A second segment two codes shared would make its shorthand ambiguous. */
  it('keeps the second segment of every two-segment code unique', () => {
    const seconds = [...KNOWN_DATASETS]
      .map((code) => code.split('/'))
      .filter((segments) => segments.length === 2)
      .map((segments) => segments[1]);

    expect(new Set(seconds).size).toBe(seconds.length);
  });
});

describe('VariableCacheService.validateDataset', () => {
  it('accepts the business datasets added to the registry', () => {
    for (const dataset of ['cbp', 'ecnbasic', 'nonemp']) {
      expect(() => service.validateDataset(dataset)).not.toThrow();
    }
  });

  it('rejects an unregistered dataset', () => {
    expect(() => service.validateDataset('nonemployer-statistics/ns')).toThrow(/Unknown dataset/);
  });

  it('names the step only in the hint', () => {
    let error: McpError | undefined;
    try {
      service.validateDataset('nonemployer-statistics/ns');
    } catch (err) {
      error = err as McpError;
    }

    expect(error?.message).toBe('Unknown dataset: "nonemployer-statistics/ns".');
    expect((error?.data as { recovery: { hint: string } } | undefined)?.recovery.hint).toBe(
      'Call census_list_datasets to discover valid dataset codes like acs/acs5.',
    );
  });
});

/**
 * A vintage a dataset does not serve used to reach the caller as the raw fetch failure, carrying
 * the first 500 bytes of the Census API's servlet-container error page in `data.body` and
 * `data.responseBody` — several hundred bytes of markup and no statement of what to do instead.
 */
describe('VariableCacheService — a vintage the dataset does not serve', () => {
  it('refuses a year outside the dataset catalog without spending a request', async () => {
    await expect(
      service.getVariablesByCode(['POP'], 'pep/charv', 2021, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'year_not_available', dataset: 'pep/charv', year: 2021 },
    });

    expect(requestedUrls).toEqual([]);
  });

  it('names the years the dataset does serve, collapsing contiguous runs', async () => {
    const error = await service
      .getVariablesByCode(['ESTAB'], 'cbp', 2009, createMockContext())
      .then(
        () => undefined,
        (err: McpError) => err,
      );

    expect(error).toBeDefined();
    // #62: the years are the next step, so they sit in the hint alone.
    expect(error?.message).toBe('cbp cannot be queried for 2009.');
    const data = error?.data as { recovery: { hint: string }; availableYears: number[] };
    expect(data.recovery.hint).toBe('Retry with a year this dataset serves: 2012-2023.');
    expect(data.availableYears).toContain(2012);
  });

  /**
   * The year was checked against the catalog before the request went out, so a 404 on a year the
   * catalog lists means the catalog has drifted from the API. Answering "no such vintage" while
   * naming that same vintage under available_years is a loop, not a recovery.
   */
  it('does not call a catalogued year unavailable when the API 404s it', async () => {
    queue(new Response(TOMCAT_404, { status: 404, headers: { 'content-type': 'text/html' } }));

    const error = await service
      .getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, createMockContext())
      .then(
        () => undefined,
        (err: McpError) => err,
      );

    expect(error?.data).toMatchObject({ reason: 'upstream_error', year: 2024, status: 404 });
    expect(error?.data).not.toMatchObject({ reason: 'year_not_available' });
    expect(error?.message).toContain('acs/acs5 (2024)');
    // The servlet error page never reaches the caller, at any status.
    expect(JSON.stringify(error?.data)).not.toContain('HTTP Status 404');
    expect(error?.data).not.toHaveProperty('body');
    expect(error?.data).not.toHaveProperty('responseBody');
    expect(error?.message).not.toContain('<');
  });

  it('strips the upstream error page from a status that is not a 404 as well', async () => {
    queue(
      new Response('<!doctype html><html><body>HTTP Status 400 – Bad Request</body></html>', {
        status: 400,
        headers: { 'content-type': 'text/html' },
      }),
    );

    const error = await service
      .getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, createMockContext())
      .then(
        () => undefined,
        (err: McpError) => err,
      );

    expect(error?.data).toMatchObject({
      reason: 'upstream_error',
      dataset: 'acs/acs5',
      year: 2024,
    });
    expect(JSON.stringify(error?.data)).not.toContain('HTTP Status 400');
    expect(error?.data).not.toHaveProperty('body');
    expect(error?.data).not.toHaveProperty('upstreamMessage');
    expect(error?.message).toContain('acs/acs5 (2024)');
  });

  /**
   * The Census API states a rejected query's cause in one line of plain text and nowhere else.
   * Dropping it alongside the markup left the caller with a bare status and a maintainer with
   * only the log line.
   */
  it("carries the Census API's own one-line rejection through to the caller", async () => {
    queue(
      new Response("error: unknown variable 'NAME'", {
        status: 400,
        headers: { 'content-type': 'text/plain' },
      }),
    );

    const error = await service
      .getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, createMockContext())
      .then(
        () => undefined,
        (err: McpError) => err,
      );

    expect(error?.message).toContain("error: unknown variable 'NAME'");
    expect(error?.data).toMatchObject({ upstreamMessage: "error: unknown variable 'NAME'" });
    const data = error?.data as { recovery: { hint: string } };
    // A 400 is deterministic, so the hint must not send the caller back for another attempt.
    // #62: the upstream line is the diagnosis, so it stays in the message and out of the hint.
    expect(data.recovery.hint).toBe(
      'Change the query — the Census API rejected it rather than failing transiently, so retrying it unchanged returns the same status.',
    );
  });
});

/**
 * `KNOWN_DATASETS` and `latestYearOf` derive from `DATASET_AVAILABLE_YEARS` rather than
 * standing as their own literals. A wrong maximum would silently redirect every query that omits
 * `year` to a different vintage, so the defaults are pinned rather than recomputed by the test.
 */
describe('dataset registries derived from DATASET_AVAILABLE_YEARS', () => {
  /**
   * #91: the 2025 ACS 1-year vintages and nonemp 2024; #92: geoinfo's newest vintage; #146: the
   * pep/charv 2025 vintage.
   */
  it('defaults each dataset to its newest published vintage', () => {
    const latest = [...KNOWN_DATASETS].filter((dataset) => !dataset.startsWith('eits/'));
    expect(Object.fromEntries(latest.map((d) => [d, latestYearOf(d)]))).toEqual({
      'acs/acs5': 2024,
      'acs/acs5/profile': 2024,
      'acs/acs5/subject': 2024,
      'acs/acs1': 2025,
      'acs/acs1/profile': 2025,
      'acs/acs1/subject': 2025,
      'acs/acs5/cprofile': 2024,
      'acs/acs1/cprofile': 2025,
      'acs/acsse': 2025,
      'acs/acs1/spp': 2025,
      'pep/charv': 2025,
      'pep/subcounty': 2025,
      'pep/components': 2026,
      bps: 2026,
      'dec/pl': 2020,
      'dec/sf1': 2010,
      'dec/sf3': 2000,
      'timeseries/poverty/saipe': 2025,
      'timeseries/poverty/saipe/schdist': 2025,
      'timeseries/healthins/sahie': 2024,
      'timeseries/bds': 2023,
      'timeseries/qwi/sa': 2025,
      'dec/dhc': 2020,
      'dec/dp': 2020,
      'dec/sdhc': 2020,
      'dec/ddhca': 2020,
      'dec/ddhcb': 2020,
      'dec/dpgu': 2020,
      'dec/dhcgu': 2020,
      'dec/dpvi': 2020,
      'dec/dhcvi': 2020,
      'dec/dpas': 2020,
      'dec/dhcas': 2020,
      'dec/dpmp': 2020,
      'dec/dhcmp': 2020,
      cbp: 2023,
      ecnbasic: 2022,
      nonemp: 2024,
      abscs: 2024,
      absnesd: 2024,
      geoinfo: 2025,
    });
  });

  /** #213: an indicator file gains a year every January, with no restart and no edit here. */
  it('opens the new year on the indicator files alone, while the server runs', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T23:59:00Z') });
    try {
      const first = {
        'eits/resconst': 1959,
        'eits/ressales': 1963,
        'eits/marts': 1992,
        'eits/hv': 1956,
        'eits/bfs': 2004,
      };
      for (const [dataset, year] of Object.entries(first)) {
        expect(DATASET_AVAILABLE_YEARS[dataset]?.[0]).toBe(year);
        expect(DATASET_AVAILABLE_YEARS[dataset]?.at(-1)).toBe(2026);
        expect(DATASET_AVAILABLE_YEARS[dataset]).toHaveLength(2026 - year + 1);
      }
      expect(() => service.validateYear('eits/hv', 2027)).toThrow('cannot be queried for 2027');

      vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
      for (const dataset of Object.keys(first)) {
        expect(DATASET_AVAILABLE_YEARS[dataset]?.at(-1)).toBe(2027);
        expect(latestYearOf(dataset)).toBe(2027);
        expect(() => service.validateYear(dataset, 2027)).not.toThrow();
      }
      expect(latestYearOf('bps')).toBe(2026);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * #96: the vintage every tool reads when `year` is omitted. The datasets differ in their newest
   * vintage, so no single configured default year could stand in for them.
   */
  it.each([
    ['acs/acs5', 2024],
    ['acs/acs1', 2025],
    ['dec/pl', 2020],
    ['pep/charv', 2025],
  ])('latestYearOf(%s) is %i', (dataset, year) => {
    expect(latestYearOf(dataset)).toBe(year);
  });

  it('latestYearOf throws for an unregistered dataset rather than inventing a year', () => {
    expect(() => latestYearOf('acs/acs7')).toThrow(
      'No vintage is registered for dataset "acs/acs7".',
    );
  });

  /**
   * Checked against api.census.gov/data.json. `acs/acs1/spp` 2008 and 2010 are published but left
   * out: the Census answers HTTP 500 to `POPGROUP_LABEL` on 2008 and to every `us` query on 2010.
   */
  it.each([
    ['dec/dhc', [2020]],
    ['dec/dp', [2020]],
    ['dec/sdhc', [2020]],
    ['dec/ddhcb', [2020]],
    [
      'acs/acs1',
      [
        2005, 2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019,
        2021, 2022, 2023, 2024, 2025,
      ],
    ],
    [
      'acs/acs1/profile',
      [
        2005, 2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019,
        2021, 2022, 2023, 2024, 2025,
      ],
    ],
    [
      'acs/acs1/subject',
      [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025],
    ],
    ['acs/acs5/cprofile', [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024]],
    [
      'acs/acs1/cprofile',
      [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025],
    ],
    ['acs/acsse', [2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025]],
    [
      'acs/acs1/spp',
      [2009, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025],
    ],
    [
      'nonemp',
      [
        1997, 1998, 1999, 2000, 2001, 2002, 2003, 2004, 2005, 2006, 2007, 2012, 2013, 2014, 2015,
        2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024,
      ],
    ],
    ['geoinfo', [2020, 2021, 2022, 2023, 2024, 2025]],
    // #146: no 2024 vintage — variables.json answers 404 for it.
    ['pep/charv', [2023, 2025]],
  ])(
    'serves %s for the vintages it can be queried for (#43, #52, #91, #92, #146)',
    (dataset, years) => {
      expect(DATASET_AVAILABLE_YEARS[dataset]).toEqual(years);
    },
  );

  /**
   * Checked against api.census.gov/data/<year>.json on 2026-11-15: these vintages are published and
   * answer the query shape every call here sends.
   */
  it.each([
    ['acs/acs1', 2025],
    ['acs/acs1/profile', 2025],
    ['acs/acs1/subject', 2025],
    ['acs/acs1/cprofile', 2025],
    ['acs/acsse', 2025],
    ['acs/acs1/spp', 2025],
    ['nonemp', 2024],
    ['geoinfo', 2020],
    ['geoinfo', 2025],
    // #146, checked 2026-12-16.
    ['pep/charv', 2023],
    ['pep/charv', 2025],
    // #211, checked 2026-12-31.
    ['abscs', 2017],
    ['abscs', 2024],
    ['absnesd', 2018],
    ['absnesd', 2024],
  ])('asks the Census API for %s %i (#91, #92, #146, #211)', async (dataset, year) => {
    await service.checkPredicates({ dataset, year, supplied: [] }, createMockContext());

    expect(requestedUrls).toEqual([
      `https://api.census.gov/data/${year}/${dataset}/variables.json`,
    ]);
  });

  /** Unpublished as of 2026-11-15 — `variables.json` answers 404 for each. */
  it.each([
    ['nonemp', 2025],
    ['acs/acs5', 2025],
    ['acs/acs5/profile', 2025],
    ['acs/acs5/subject', 2025],
    ['acs/acs5/cprofile', 2025],
    ['cbp', 2024],
    ['pep/charv', 2024],
    ['geoinfo', 2019],
    ['geoinfo', 2026],
    ['abscs', 2025],
    ['absnesd', 2017],
  ])('refuses %s %i before any request (#91, #92, #211)', async (dataset, year) => {
    await expect(
      service.checkPredicates({ dataset, year, supplied: [] }, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'year_not_available', dataset, year },
    });
    expect(requestedUrls).toEqual([]);
  });

  it('refuses the unreleased 2020 ACS1 subject tables before any request (#43)', async () => {
    await expect(
      service.searchVariables(
        { query: 'poverty', dataset: 'acs/acs1/subject', year: 2020, limit: 5 },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'year_not_available', dataset: 'acs/acs1/subject', year: 2020 },
    });
    expect(requestedUrls).toEqual([]);
  });

  it('registers exactly the datasets the vintage table covers', () => {
    expect([...KNOWN_DATASETS].sort()).toEqual(Object.keys(DATASET_AVAILABLE_YEARS).sort());
  });

  /**
   * The Census API publishes these; a year the table omits is refused before the network, so an
   * omission here is a hard failure for a query that used to work rather than a missing hint.
   */
  it('serves the earliest vintage the Census API publishes for each ACS dataset', () => {
    expect(DATASET_AVAILABLE_YEARS['acs/acs5']?.[0]).toBe(2009);
    expect(DATASET_AVAILABLE_YEARS['acs/acs5/profile']?.[0]).toBe(2009);
    expect(DATASET_AVAILABLE_YEARS['acs/acs5/subject']?.[0]).toBe(2010);
    expect(DATASET_AVAILABLE_YEARS['acs/acs1']?.[0]).toBe(2005);
    expect(DATASET_AVAILABLE_YEARS['acs/acs1/profile']?.[0]).toBe(2005);
  });

  /** 2020 ACS1 was not released, and both ACS1 datasets follow the same release calendar. */
  it('omits the ACS1 vintage the Census never released', () => {
    expect(DATASET_AVAILABLE_YEARS['acs/acs1']).not.toContain(2020);
    expect(DATASET_AVAILABLE_YEARS['acs/acs1/profile']).not.toContain(2020);
  });
});

describe('VariableCacheService caching', () => {
  it('retries a failed dictionary on the next call and caches the successful response', async () => {
    queue(new Response(null, { status: 403 }), { variables: { ucgid: { label: 'Geography' } } });
    const read = () => service.supportsUcgid('acs/acs5', 2023, createMockContext());
    await expect(read()).rejects.toMatchObject({ data: { status: 403 } });
    expect(await read()).toBe(true);
    expect(await read()).toBe(true);
    expect(requestedUrls).toHaveLength(2);
  });

  it('points only retired state identifiers to the older release', async () => {
    for (const code of ['STNAME', 'CTYNAME', 'COUNTY', 'NOT_A_COLUMN']) {
      const lookup = service.getVariablesByCode(
        [code],
        'pep/components',
        2026,
        createMockContext(),
      );
      const hint =
        code === 'NOT_A_COLUMN'
          ? expect.not.stringContaining('2025')
          : expect.stringContaining('2025');
      await expect(lookup).rejects.toMatchObject({
        data: { reason: 'variable_not_found', recovery: { hint } },
      });
    }
    expect(requestedUrls).toEqual([]);
  });

  it('keeps a full nonemp history and evicts the least recently used vintage on overflow', async () => {
    const ctx = createMockContext();
    const read = (year: number) => service.supportsUcgid('nonemp', year, ctx);
    for (const year of DATASET_AVAILABLE_YEARS.nonemp ?? []) await read(year);
    expect(requestedUrls).toHaveLength(24);
    await read(1997);
    await service.supportsUcgid('cbp', 2022, ctx);
    await service.supportsUcgid('cbp', 2023, ctx);
    await read(1997);
    expect(requestedUrls).toHaveLength(26);
    await read(1998);
    await read(1999);
    expect(requestedUrls.slice(26)).toEqual([
      'https://api.census.gov/data/1998/nonemp/variables.json',
      'https://api.census.gov/data/1999/nonemp/variables.json',
    ]);
  });

  it('expires a shared series dictionary from load time even when a later year accessed it', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createMockContext();
      const read = (year: number) => service.supportsUcgid('timeseries/poverty/saipe', year, ctx);
      await read(2017);
      vi.advanceTimersByTime(86_399_999);
      await read(2020);
      expect(requestedUrls).toHaveLength(1);
      vi.advanceTimersByTime(1);
      await read(2025);
      expect(requestedUrls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves a repeat dataset+year from cache instead of refetching', async () => {
    queue(acsVariablesJson);
    const ctx = createMockContext();

    await service.getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, ctx);
    await service.getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, ctx);

    expect(requestedUrls).toHaveLength(1);
  });

  it('fetches separately per dataset', async () => {
    queue(acsVariablesJson, cbpVariablesJson);
    const ctx = createMockContext();

    await service.getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, ctx);
    await service.getVariablesByCode(['ESTAB'], 'cbp', 2023, ctx);

    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[1]).toContain('/2023/cbp/variables.json');
  });
});

describe('VariableCacheService accessor', () => {
  it('throws until initVariableCacheService has run', async () => {
    vi.resetModules();
    const mod = await import('@/services/variable-cache/variable-cache-service.js');
    expect(() => mod.getVariableCacheService()).toThrow(/not initialized/);
    mod.initVariableCacheService();
    expect(mod.getVariableCacheService()).toBeInstanceOf(mod.VariableCacheService);
  });

  it('returns the initialized singleton', () => {
    initVariableCacheService();
    expect(getVariableCacheService()).toBeInstanceOf(VariableCacheService);
  });
});

/**
 * A trimmed ecnbasic 2022 variables.json. Each measure names its `_F` flag column in
 * `attributes`; `GEO_ID_F` is a flag too ("Geo Footnote"), but on a text column that holds no
 * measure, and `NAICS2022_F` flags a dimension rather than a value.
 */
const ecnbasicFlagsVariablesJson = {
  variables: {
    ESTAB: { label: 'Number of establishments', predicateType: 'int', attributes: 'ESTAB_F' },
    RCPTOT: {
      label: 'Sales, value of shipments, or revenue ($1,000)',
      predicateType: 'int',
      attributes: 'RCPTOT_F',
    },
    EMP: { label: 'Number of employees', predicateType: 'int', attributes: 'EMP_F' },
    GEO_ID: {
      label: 'Geographic identifier code',
      predicateType: 'string',
      attributes: 'GEO_ID_F,NAME',
    },
    NAICS2022: {
      label: '2022 NAICS code',
      required: 'default displayed',
      predicateType: 'string',
      attributes: 'NAICS2022_F,NAICS2022_LABEL,NAICS2022_F',
    },
  },
};

describe('VariableCacheService.lookupVariables', () => {
  it('names the flag column of each measure that publishes one', async () => {
    queue(ecnbasicFlagsVariablesJson);

    const found = await service.lookupVariables(
      ['RCPTOT', 'EMP', 'GEO_ID', 'NAICS2022'],
      'ecnbasic',
      2022,
      createMockContext(),
    );

    expect(found.get('RCPTOT')?.flagAttribute).toBe('RCPTOT_F');
    expect(found.get('EMP')?.flagAttribute).toBe('EMP_F');
    // A footnote on a text column and a flag on a dimension carry no withheld value.
    expect(found.get('GEO_ID')?.flagAttribute).toBeUndefined();
    expect(found.get('NAICS2022')?.flagAttribute).toBeUndefined();
    expect(found.get('NAICS2022')?.labelAttribute).toBe('NAICS2022_LABEL');
  });

  /** `nonemp` 1997–2007 publish the flag as a variable of its own rather than an attribute. */
  it('finds a flag published as a standalone variable', async () => {
    queue({
      variables: {
        NESTAB: { label: 'Total number of Establishments', predicateType: 'int' },
        NESTAB_F: { label: 'Flag for Number of establishments', predicateType: 'string' },
        NRCPTOT: { label: 'Total Receipts (in thousands of dollars)', predicateType: 'int' },
      },
    });

    const found = await service.lookupVariables(
      ['NESTAB', 'NRCPTOT'],
      'nonemp',
      2005,
      createMockContext(),
    );

    expect(found.get('NESTAB')?.flagAttribute).toBe('NESTAB_F');
    expect(found.get('NRCPTOT')?.flagAttribute).toBeUndefined();
  });

  /**
   * `variables.json` lists annotation columns only inside `attributes`, so `B19013_001EA` has no
   * entry of its own. A lookup that failed as a whole on it cost `B19013_001E` its label too.
   */
  it('resolves each code on its own and leaves out only the ones with no entry', async () => {
    queue(acsVariablesJson);

    const found = await service.lookupVariables(
      ['B19013_001E', 'B19013_001EA', 'B19013_001M'],
      'acs/acs5',
      2024,
      createMockContext(),
    );

    expect(found.get('B19013_001E')?.label).toBe(
      'Estimate!!Median household income in the past 12 months',
    );
    expect(found.get('B19013_001M')?.label).toContain('Margin of Error');
    expect(found.has('B19013_001EA')).toBe(false);
  });

  /**
   * #142: an estimate's annotation column, recorded only where variables.json lists it — the
   * Census API answers a column it does not publish with a 400.
   */
  const entry = (label: string, code: string, attributes: string) => ({
    [code]: { label, predicateType: 'int', group: code.split('_')[0], attributes },
  });

  it.each([
    [
      'an ACS estimate',
      ['acs/acs5', 2024],
      entry('Estimate!!Median value (dollars)', 'B25077_001E', 'B25077_001EA,B25077_001M'),
      'B25077_001EA',
    ],
    [
      'a comparison profile estimate, listed beside no margin',
      ['acs/acs5/cprofile', 2024],
      entry('Median household income (dollars)', 'CP03_2024_062E', 'CP03_2024_062EA'),
      'CP03_2024_062EA',
    ],
    [
      'an ACS estimate that lists no annotation column',
      ['acs/acs5', 2024],
      entry('Estimate!!Median value (dollars)', 'B25077_001E', 'B25077_001M,B25077_001MA'),
      undefined,
    ],
    [
      'a 2020 decennial median',
      ['dec/dhc', 2020],
      entry(' !!Median age --!!Total', 'P13_001N', 'P13_001NA'),
      'P13_001NA',
    ],
    [
      'a summary-file median',
      ['dec/sf1', 2000],
      entry('Median age!!Female', 'P013E003', 'P013E003A'),
      'P013E003A',
    ],
    [
      'a decennial profile percent on a median row',
      ['dec/dp', 2020],
      entry('Percent!!MEDIAN AGE BY SEX!!Male', 'DP1_0074P', 'DP1_0074PA'),
      undefined,
    ],
  ] as const)(
    'records the annotation column of %s',
    async (_name, [dataset, year], variables, expected) => {
      queue({ variables });
      const [code = ''] = Object.keys(variables);
      const margin = `${code.slice(0, -1)}M`;

      const found = await service.lookupVariables(
        [code, margin],
        dataset,
        year,
        createMockContext(),
      );

      expect(found.get(code)?.annotationAttribute).toBe(expected);
      // A margin of error is never an estimate with an annotation of its own.
      expect(found.get(margin)?.annotationAttribute).toBeUndefined();
    },
  );
});

/**
 * A `*` predicate splits one geography into a row per category — 1,552 on `cbp` `NAICS2017` for
 * one county. The notices name the values a caller pins with, and a list of all of them would be
 * longer than the data.
 */
describe('record-row notices over a wildcarded dimension', () => {
  const naics = Array.from({ length: 1552 }, (_, i) => ({
    code: String(1000 + i),
    label: `Industry ${i}`,
  }));
  /** The filter dimensions each dataset declares. */
  const cbpDimensions = ['EMPSZES', 'LFO', 'NAICS2017'];
  const charvDimensions = ['AGE', 'HISP', 'POPGROUP', 'SEX', 'YEAR'];

  it('describeRecordRows names the dimension and a bounded sample of its values', () => {
    const text = describeRecordRows('cbp', 2023, 1552, { NAICS2017: naics }, [], cbpDimensions);

    expect(text).toContain('NAICS2017');
    expect(text).toContain('"1000" (Industry 0)');
    expect(text).toContain('1,542 more');
    expect(text).not.toContain('"2551"');
    expect(text.length).toBeLessThan(1500);
  });

  it('describeAmbiguousRows names the dimension to pin the same way', () => {
    const text = describeAmbiguousRows({ NAICS2017: naics }, cbpDimensions);

    expect(text).toContain('NAICS2017');
    expect(text).toContain('1,542 more');
    expect(text.length).toBeLessThan(1500);
    // #62: the row count is the paired message's diagnosis, so the hint opens on the pin.
    expect(text).toMatch(
      /^Add the record you want to predicates, e\.g\. \{"NAICS2017": "1009"\} — /,
    );
  });

  /** #213: periods run oldest first, and the newest is the one a caller ranks. */
  it('quotes and suggests the newest periods of an indicator file', () => {
    const months = (count: number) =>
      Array.from({ length: count }, (_, i) => {
        const code = `2026-${String(i + 1).padStart(2, '0')}`;
        return { code, label: `Month ${i + 1}` };
      });
    const text = describeAmbiguousRows({ PERIOD: months(11) }, []);
    expect(text).toMatch(
      /^Add the record you want to predicates, e\.g\. \{"PERIOD": "2026-11"\} — PERIOD took "2026-11" \(Month 11\), "2026-10" \(Month 10\), /,
    );
    expect(text).toContain('"2026-02" (Month 2), and 1 more in the data.');
    expect(text).not.toContain('"2026-01"');
    expect(describeAmbiguousRows({ PERIOD: months(2) }, [])).toContain(
      'e.g. {"PERIOD": "2026-02"} — PERIOD took "2026-02" (Month 2) and "2026-01" (Month 1) in the data.',
    );

    const details = ambiguousRowDetails({ PERIOD: months(11) });
    expect(details.recordValueCounts).toEqual({ PERIOD: 11 });
    expect(details.recordValues.PERIOD?.map(({ code }) => code)).toEqual([
      '2026-11',
      '2026-10',
      '2026-09',
      '2026-08',
      '2026-07',
      '2026-06',
      '2026-05',
      '2026-04',
      '2026-03',
      '2026-02',
    ]);
  });

  it('describeAmbiguousRows keeps only the steps when nothing in the response separates the rows', () => {
    expect(describeAmbiguousRows({}, cbpDimensions)).toBe(
      "Set the dataset's filter dimensions explicitly in predicates — census_list_predicate_values enumerates the codes each one accepts — or query one geography at a time with census_query_data.",
    );
  });

  /**
   * geoinfo declares no filter dimension, and its 2020 vintage publishes a ZCTA once per
   * delineation, so pointing at filter dimensions sends the caller to a dead end (#92).
   */
  it('describeAmbiguousRows names GEO_ID when the dataset declares no filter dimension', () => {
    const text = describeAmbiguousRows({}, []);

    expect(text).toBe(
      'Only GEO_ID tells the rows apart, and no predicate picks one per geography. Query one geography at a time with census_query_data, adding GEO_ID to variables to label its rows and a GEO_ID predicate to pin one, or compare a vintage that publishes one row per geography.',
    );
    expect(text).not.toMatch(/filter dimension/);
    expect(text).not.toContain('census_list_predicate_values');
  });

  it('describeRecordRows names GEO_ID when the dataset declares no filter dimension', () => {
    const text = describeRecordRows('geoinfo', 2020, 2, {}, [], []);

    expect(text).toBe(
      'geoinfo (2020) returned 2 rows for a single geography, and only GEO_ID tells them apart: each is a separate record of it, and the dataset declares no dimension to pick one by. GEO_ID among the variables labels each row; pin the one you want with predicates {"GEO_ID": "<its GEO_ID>"}.',
    );
    expect(text).not.toMatch(/filter dimension/);
    expect(text).not.toContain('census_list_predicate_values');
  });

  it('describeRecordRows keeps the filter-dimension steps on a dataset that declares one', () => {
    expect(describeRecordRows('cbp', 2023, 2, {}, [], cbpDimensions)).toBe(
      "cbp (2023) returned 2 rows for a single geography and nothing in the response separates them. Set the dataset's filter dimensions explicitly in predicates to pin one — census_list_predicate_values enumerates the codes each one accepts.",
    );
  });

  /** A record column or a "*" breakdown explains the rows whatever the dataset declares. */
  it('describeRecordRows and describeAmbiguousRows name an observed record column, with or without filter dimensions', () => {
    const month = {
      MONTH: [
        { code: '4', label: 'April' },
        { code: '7', label: 'July' },
      ],
    };
    for (const dimensions of [[], charvDimensions]) {
      expect(describeRecordRows('pep/charv', 2023, 2, month, [], dimensions)).toContain(
        'MONTH separates them',
      );
      expect(describeAmbiguousRows(month, dimensions)).toMatch(/^Add the record you want/);
      expect(
        describeRecordRows('cbp', 2023, 1552, { NAICS2017: naics }, ['NAICS2017'], dimensions),
      ).toContain('one row per category of NAICS2017');
    }
  });

  it('lists every value when there are only a few', () => {
    const text = describeRecordRows(
      'pep/charv',
      2023,
      2,
      {
        MONTH: [
          { code: '4', label: 'April' },
          { code: '7', label: 'July' },
        ],
      },
      [],
      charvDimensions,
    );

    expect(text).toContain('"4" (April) and "7" (July)');
    expect(text).not.toContain('more');
    expect(text).toContain('pick the record you want rather than the first row');
  });

  /**
   * A `"*"` predicate is a breakdown the caller asked for, not a split the dataset imposed, so
   * the notice says the rows are its categories rather than telling the caller to pick one.
   */
  it('describeRecordRows words a wildcarded dimension as the breakdown predicates asked for', () => {
    const text = describeRecordRows(
      'cbp',
      2023,
      1552,
      { NAICS2017: naics },
      ['NAICS2017'],
      cbpDimensions,
    );

    expect(text).toContain('one row per category of NAICS2017');
    expect(text).toContain('predicates set it to "*"');
    expect(text).toContain('"1000" (Industry 0)');
    expect(text).toContain('1,542 more');
    expect(text).not.toContain('pick the record you want rather than the first row');
  });

  /**
   * Every other count in the notices is grouped ("1,542 more"), so the row count is too. The
   * ambiguous-rows count lives in census_compare_geographies' message, whose test pins it there.
   */
  it('groups the thousands of a per-geography row count', () => {
    const split = { NAICS2017: naics };
    for (const text of [
      describeRecordRows('cbp', 2023, 1552, split, ['NAICS2017'], cbpDimensions),
      describeRecordRows('cbp', 2023, 1552, split, [], cbpDimensions),
      describeRecordRows('cbp', 2023, 1552, {}, [], cbpDimensions),
      describeRecordRows('geoinfo', 2020, 1552, {}, [], []),
    ]) {
      expect(text).toContain('1,552 rows');
      expect(text).not.toContain('1552');
    }
  });

  it('describeRecordRows words a wildcard and a record split each their own way', () => {
    const text = describeRecordRows(
      'pep/charv',
      2023,
      4,
      {
        MONTH: [
          { code: '4', label: 'April' },
          { code: '7', label: 'July' },
        ],
        SEX: [
          { code: '1', label: 'Male' },
          { code: '2', label: 'Female' },
        ],
      },
      ['SEX'],
      charvDimensions,
    );

    expect(text).toContain('one row per category of SEX');
    expect(text).toContain('MONTH separates them');
    expect(text).toContain('{"MONTH": "7"}');
  });
});

/**
 * #140: a filter dimension whose bare code a request sends in get= comes back once per category, as
 * a "*" predicate does, so it takes no default. The rule reads each dataset's declared dimensions
 * against the columns sent, so it is tabled here once for every dataset that declares them.
 */
describe('a filter dimension named in variables is a breakdown, not a default (#140)', () => {
  const unset = (...codes: string[]) =>
    codes.map((code) => ({ code, label: `${code} label`, labelAttribute: `${code}_LABEL` }));
  const cbp = ['EMPSZES', 'LFO', 'NAICS2017'];
  const charv = ['AGE', 'HISP', 'POPGROUP', 'SEX', 'YEAR'];

  it.each([
    ['cbp', cbp, ['ESTAB', 'EMPSZES'], ['EMPSZES']],
    ['cbp, two at once', cbp, ['ESTAB', 'LFO', 'EMPSZES'], ['EMPSZES', 'LFO']],
    ['ecnbasic', ['NAICS2022', 'TAXSTAT', 'TYPOP'], ['ESTAB', 'NAICS2022'], ['NAICS2022']],
    ['nonemp', ['LFO', 'NAICS2022', 'RCPSZES'], ['NESTAB', 'RCPSZES'], ['RCPSZES']],
    ['pep/charv (either vintage) YEAR', charv, ['POP', 'YEAR'], ['YEAR']],
    ['pep/charv (either vintage) AGE and SEX', charv, ['POP', 'SEX', 'AGE'], ['AGE', 'SEX']],
    ['acs/acs1/spp', ['POPGROUP'], ['S0201_001E', 'POPGROUP'], ['POPGROUP']],
    ['dec/ddhca', ['POPGROUP'], ['T02001_001N', 'POPGROUP'], ['POPGROUP']],
    ['dec/ddhcb', ['POPGROUP'], ['T03001_001N', 'POPGROUP'], ['POPGROUP']],
    // The other side: a label column, a measure alone, or no declared dimension enumerates nothing.
    ['cbp, a label column alone', cbp, ['ESTAB', 'EMPSZES_LABEL'], []],
    ['dec/ddhca, a measure alone', ['POPGROUP'], ['T02001_001N'], []],
    ['acs/acs5, no dimension declared', [], ['B19013_001E'], []],
  ])('%s: %j unset, %j sent, breaks down by %j', (_name, declared, columns, requested) => {
    const dimensions = unset(...declared);

    const split = splitUnsetDimensions(dimensions, columns);

    expect(split.requested).toEqual(requested);
    expect(split.defaulted).toEqual(dimensions.filter(({ code }) => !requested.includes(code)));
  });

  const sizes = [
    { code: '001', label: 'All establishments' },
    { code: '210', label: 'Establishments with less than 5 employees' },
  ];
  const sectors = [
    { code: '00', label: 'Total for all sectors' },
    { code: '722', label: 'Food services and drinking places' },
  ];
  const month = [
    { code: '4', label: 'April' },
    { code: '7', label: 'July' },
  ];

  it('describeRecordRows words a dimension named in variables as the breakdown it asked for', () => {
    expect(describeRecordRows('cbp', 2023, 2, { EMPSZES: sizes }, [], cbp, [], ['EMPSZES'])).toBe(
      'Each geography came back on 2 rows: one row per category of EMPSZES, because variables named it — the record field on each row names its category, taking "001" (All establishments) and "210" (Establishments with less than 5 employees). Set EMPSZES in predicates to keep one category, e.g. {"EMPSZES": "001"}.',
    );
  });

  it('describeRecordRows names breakdowns in column order, each by what asked for it', () => {
    expect(
      describeRecordRows(
        'cbp',
        2023,
        4,
        { NAICS2017: sectors, EMPSZES: sizes },
        ['NAICS2017'],
        cbp,
        [],
        ['EMPSZES'],
      ),
    ).toBe(
      'Each geography came back on 4 rows, one per published combination of EMPSZES and NAICS2017, and the record field on each row names its categories: EMPSZES, because variables named it, taking "001" (All establishments) and "210" (Establishments with less than 5 employees); NAICS2017, because predicates set it to "*", taking "00" (Total for all sectors) and "722" (Food services and drinking places). Set EMPSZES in predicates to keep one category, e.g. {"EMPSZES": "001"}.',
    );
    const starred = describeRecordRows(
      'cbp',
      2023,
      4,
      { NAICS2017: sectors, EMPSZES: sizes },
      ['NAICS2017', 'EMPSZES'],
      cbp,
    );
    expect(starred).toContain('one per published combination of EMPSZES and NAICS2017');
    expect(starred).toContain('EMPSZES, because predicates set it to "*"');
    expect(starred).not.toContain('variables named');
    expect(starred).not.toContain('to keep one category');
  });

  it('describeRecordRows keeps a record split beside a dimension named in variables', () => {
    const text = describeRecordRows(
      'pep/charv',
      2023,
      4,
      {
        MONTH: month,
        YEAR: [
          { code: '2020', label: '2020' },
          { code: '2021', label: '2021' },
        ],
      },
      [],
      charv,
      [],
      ['YEAR'],
    );

    expect(text).toContain('one row per category of YEAR, because variables named it');
    expect(text).toContain('MONTH separates them');
    expect(text).toContain('{"MONTH": "7"}');
    expect(text).not.toContain('YEAR separates them');
    expect(text).not.toContain('nothing in the response separates');
  });

  it('describeAmbiguousRows offers dropping a splitting dimension named in variables', () => {
    expect(describeAmbiguousRows({ EMPSZES: sizes }, cbp, ['EMPSZES'])).toBe(
      'Add the record you want to predicates, e.g. {"EMPSZES": "001"} — EMPSZES took "001" (All establishments) and "210" (Establishments with less than 5 employees) in the data. Naming EMPSZES in variables is what returned one row per category; drop it from variables to rank under the default the Census API applies instead. census_query_data returns the observed breakdown with the same scope and predicates. Use sort_by there to order categories within each geography and year.',
    );
    // The example pins a dimension named in variables to its first category, as the query
    // notice does; a record column ahead of it keeps its own example.
    const years = [
      { code: '2020', label: '2020' },
      { code: '2021', label: '2021' },
    ];
    expect(describeAmbiguousRows({ YEAR: years, MONTH: month }, charv, ['YEAR'])).toMatch(
      /^Add the record you want to predicates, e\.g\. \{"YEAR": "2020"\} — /,
    );
    expect(describeAmbiguousRows({ MONTH: month, YEAR: years }, charv, ['YEAR'])).toMatch(
      /^Add the record you want to predicates, e\.g\. \{"MONTH": "7"\} — /,
    );
    expect(
      describeAmbiguousRows({ EMPSZES: sizes, NAICS2017: sectors }, cbp, ['EMPSZES', 'NAICS2017']),
    ).toContain(
      'Naming EMPSZES and NAICS2017 in variables is what returned one row per category; drop them from variables to rank under the defaults the Census API applies instead.',
    );
  });

  it('describeAmbiguousRows offers no drop for a named dimension that took one value', () => {
    const text = describeAmbiguousRows(
      { MONTH: month, YEAR: [{ code: '2020', label: '2020' }] },
      charv,
      ['YEAR'],
    );

    expect(text).toMatch(/^Add the record you want to predicates, e\.g\. \{"MONTH": "7"\} — /);
    expect(text).not.toContain('variables');
  });
});

/** A route that answers each request itself — a hang, a rejection, or a different answer per call. */
type RouteFn = (init?: RequestInit) => Promise<Response>;

/** Rejects with the signal's reason once it aborts, as fetch does; never answers otherwise. */
const hang: RouteFn = (init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

/**
 * Serve bodies by URL path, recording each request, for the lookups that reach more than one
 * endpoint per dataset. A path with no route fails the request, so an unexpected fetch surfaces.
 */
const serve = (routes: Record<string, unknown>) => {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL, init?: RequestInit) => {
      const href = String(url);
      requestedUrls.push(href);
      const body = routes[new URL(href).pathname];
      if (body === undefined) return Promise.reject(new Error(`unrouted fetch: ${href}`));
      if (typeof body === 'function') return (body as RouteFn)(init);
      if (body instanceof Response) return Promise.resolve(body.clone());
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
};

const requestsTo = (suffix: string) => requestedUrls.filter((url) => url.endsWith(suffix));

/**
 * A slice of acs/acs5 2024. Listing order matters: the rows a query should not rank first come
 * before the ones it should, so a sort that falls back to variables.json order fails here.
 */
const acsSearchVariablesJson = {
  variables: {
    GEO_ID: {
      label: 'Geography',
      concept:
        'Poverty Status in the Past 12 Months by Sex by Age;Housing Unit Coverage Rate;Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars);Travel Time to Work',
      predicateType: 'string',
      group: 'B17001,B98011,B19013,B08303',
      attributes: 'NAME',
    },
    B22008_001E: {
      label:
        'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)--!!Total:',
      concept:
        'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars) by Receipt of Food Stamps/SNAP in the Past 12 Months',
      predicateType: 'int',
      group: 'B22008',
      attributes: 'B22008_001EA,B22008_001M,B22008_001MA',
    },
    B19013B_001E: {
      label:
        'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      concept:
        'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars) (Black or African American Alone Householder)',
      predicateType: 'int',
      group: 'B19013B',
      attributes: 'B19013B_001EA,B19013B_001M,B19013B_001MA',
    },
    B19013_001E: {
      label:
        'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      concept: 'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      predicateType: 'int',
      group: 'B19013',
      attributes: 'B19013_001EA,B19013_001M,B19013_001MA',
    },
    B19301_001E: {
      label:
        'Estimate!!Per capita income in the past 12 months (in 2024 inflation-adjusted dollars)',
      concept: 'Per Capita Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      predicateType: 'int',
      group: 'B19301',
      attributes: 'B19301_001EA,B19301_001M,B19301_001MA',
    },
    B12001_004E: {
      label: 'Estimate!!Total:!!Male:!!Now married:!!Separated',
      concept: 'Sex by Marital Status for the Population 15 Years and Over',
      predicateType: 'int',
      group: 'B12001',
      attributes: 'B12001_004EA,B12001_004M,B12001_004MA',
    },
    B98011_001E: {
      label: 'Estimate!!Total',
      concept: 'Housing Unit Coverage Rate',
      predicateType: 'int',
      group: 'B98011',
      attributes: 'B98011_001EA,B98011_001M,B98011_001MA',
    },
    B17001_002E: {
      label: 'Estimate!!Total:!!Income in the past 12 months below poverty level:',
      concept: 'Poverty Status in the Past 12 Months by Sex by Age',
      predicateType: 'int',
      group: 'B17001',
      attributes: 'B17001_002EA,B17001_002M,B17001_002MA',
    },
    B08134_001E: {
      label: 'Estimate!!Total:',
      concept: 'Means of Transportation to Work by Travel Time to Work',
      predicateType: 'int',
      group: 'B08134',
      attributes: 'B08134_001EA,B08134_001M,B08134_001MA',
    },
    B08303_002E: {
      label: 'Estimate!!Total:!!Less than 5 minutes',
      concept: 'Travel Time to Work',
      predicateType: 'int',
      group: 'B08303',
      attributes: 'B08303_002EA,B08303_002M,B08303_002MA',
    },
    B08303_001E: {
      label: 'Estimate!!Total:',
      concept: 'Travel Time to Work',
      predicateType: 'int',
      group: 'B08303',
      attributes: 'B08303_001EA,B08303_001M,B08303_001MA',
    },
    B08103_007E: {
      label: 'Estimate!!Median age --!!Total:!!Worked from home',
      concept: 'Median Age by Means of Transportation to Work',
      predicateType: 'float',
      group: 'B08103',
      attributes: 'B08103_007EA,B08103_007M,B08103_007MA',
    },
    B25077_001E: {
      label: 'Estimate!!Median value (dollars)',
      concept: 'Median Value (Dollars)',
      predicateType: 'int',
      group: 'B25077',
      attributes: 'B25077_001EA,B25077_001M,B25077_001MA',
    },
    NAME: { label: 'Geographic Area Name', predicateType: 'string', group: 'N/A' },
  },
};

const acs = (query: string, limit = 50) =>
  service.searchVariables({ query, dataset: 'acs/acs5', year: 2024, limit }, createMockContext());

const codesFor = async (query: string, limit = 50) =>
  (await acs(query, limit)).variables.map((v) => v.code);

describe('VariableCacheService.searchVariables — whole-word, all-terms ranking (#34)', () => {
  beforeEach(() => serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson }));

  it('pages ranked keywords after matching without changing totals or fallback terms', async () => {
    const expected = [
      'B19013_001E',
      'B19013_001M',
      'B19013B_001E',
      'B19013B_001M',
      'B22008_001E',
      'B22008_001M',
    ];
    for (const [offset, codes] of [
      [0, expected.slice(0, 2)],
      [2, expected.slice(2, 4)],
      [4, expected.slice(4)],
      [6, []],
      [9, []],
    ] as const) {
      const page = await service.searchVariables(
        { query: 'median household income', dataset: 'acs/acs5', year: 2024, offset, limit: 2 },
        createMockContext(),
      );
      expect(page.variables.map((v) => v.code)).toEqual(codes);
      expect(page.totalMatches).toBe(6);
      expect(page.matchedTermCount).toBe(3);
      expect(page.termCount).toBe(3);
      expect(page).not.toHaveProperty('codeMiss');
    }
  });

  it('ranks the base variable ahead of its subgroup variants and other tables', async () => {
    const result = await acs('median household income');

    expect(result.variables[0]?.code).toBe('B19013_001E');
    expect(result.variables.map((v) => v.code)).toEqual([
      'B19013_001E',
      'B19013_001M',
      'B19013B_001E',
      'B19013B_001M',
      'B22008_001E',
      'B22008_001M',
    ]);
  });

  it('counts only the variables that contain every term', async () => {
    const result = await acs('median household income');

    // B19301 carries "income" alone; the any-term scoring counted it and every other income row.
    expect(result.variables.map((v) => v.code)).not.toContain('B19301_001E');
    expect(result.totalMatches).toBe(6);
    expect(result.matchedTermCount).toBe(3);
    expect(result.termCount).toBe(3);
  });

  it('requires the subgroup term, so the base variable drops out', async () => {
    const codes = await codesFor('median household income black');

    expect(codes[0]).toBe('B19013B_001E');
    expect(codes).not.toContain('B19013_001E');
  });

  it('puts a concept that equals the query ahead of a concept that only contains it', async () => {
    const codes = await codesFor('travel time to work');

    expect(codes.slice(0, 4)).toEqual(['B08303_001E', 'B08303_001M', 'B08303_002E', 'B08303_002M']);
    expect(codes.indexOf('B08134_001E')).toBeGreaterThan(codes.indexOf('B08303_002E'));
  });

  it('matches whole words, so "rate" misses the inside of "Separated"', async () => {
    const codes = await codesFor('rate');

    expect(codes).toContain('B98011_001E');
    expect(codes).not.toContain('B12001_004E');
  });

  it('sorts a tied estimate ahead of its margin of error', async () => {
    const codes = await codesFor('coverage rate');

    expect(codes).toEqual(['B98011_001E', 'B98011_001M']);
  });

  /**
   * A margin's published label opens with "Margin of Error!!", three words its estimate's label
   * lacks. Matched on them, "median value of" gives the margin one more word than its estimate and
   * puts it alone in the first tier, the way the old "Estimate!!" label did for "estimate" queries.
   */
  it('matches a margin of error on the words its estimate matches (#58)', async () => {
    const result = await acs('median value of');

    expect(result.variables.map((v) => v.code).slice(0, 2)).toEqual(['B25077_001E', 'B25077_001M']);
    expect(result.matchedTermCount).toBe(2);
  });

  it('falls back to the variables with the most terms when none has every one', async () => {
    const result = await acs('median home value');

    expect(result.variables[0]?.code).toBe('B25077_001E');
    expect(result.matchedTermCount).toBe(2);
    expect(result.termCount).toBe(3);
    // Two-term rows only: B25077 (median, value) and B08103 (median, home), each with its MOE.
    expect(result.totalMatches).toBe(4);
    expect(result.variables.map((v) => v.code)).not.toContain('B19013_001E');
  });

  it('reads case and punctuation out of the query the way it reads them out of labels', async () => {
    expect(await codesFor('Median, Household-INCOME')).toEqual(
      await codesFor('median household income'),
    );
  });

  it('counts a repeated query word once', async () => {
    const result = await acs('income income median household');

    expect(result.termCount).toBe(3);
    expect(result.variables[0]?.code).toBe('B19013_001E');
  });

  it('returns nothing for a query with no letters or digits', async () => {
    for (const query of ['', '   ', '!!--!!']) {
      const result = await acs(query);
      expect(result).toEqual({
        variables: [],
        totalMatches: 0,
        codeMatches: 0,
        matchedTermCount: 0,
        termCount: 0,
      });
    }
  });

  it('returns nothing, with no fallback, when no variable holds any term', async () => {
    const result = await acs('xyzzy');

    expect(result.variables).toEqual([]);
    expect(result.totalMatches).toBe(0);
    expect(result.matchedTermCount).toBe(0);
    expect(result.termCount).toBe(1);
  });

  it('cuts the ranked list at the limit and still counts every match', async () => {
    const result = await acs('median household income', 1);

    expect(result.variables.map((v) => v.code)).toEqual(['B19013_001E']);
    expect(result.totalMatches).toBe(6);
  });
});

describe('VariableCacheService.searchVariables — table totals and exact rows (#34)', () => {
  it('ranks a subject-table total ahead of its breakdown rows', async () => {
    serve({
      '/data/2024/acs/acs5/subject/variables.json': {
        variables: {
          S1701_C03_002E: {
            label:
              'Estimate!!Percent below poverty level!!Population for whom poverty status is determined!!AGE!!Under 18 years',
            concept: 'Poverty Status in the Past 12 Months',
            predicateType: 'float',
            group: 'S1701',
          },
          S1701_C02_001E: {
            label:
              'Estimate!!Below poverty level!!Population for whom poverty status is determined',
            concept: 'Poverty Status in the Past 12 Months',
            predicateType: 'int',
            group: 'S1701',
          },
          S1701_C03_001E: {
            label:
              'Estimate!!Percent below poverty level!!Population for whom poverty status is determined',
            concept: 'Poverty Status in the Past 12 Months',
            predicateType: 'float',
            group: 'S1701',
          },
        },
      },
    });

    const { variables } = await service.searchVariables(
      { query: 'percent below poverty level', dataset: 'acs/acs5/subject', year: 2024, limit: 10 },
      createMockContext(),
    );

    expect(variables.map((v) => v.code).filter((c) => c.endsWith('E'))).toEqual([
      'S1701_C03_001E',
      'S1701_C03_002E',
    ]);
  });

  it('ranks the row whose last label segment is the query first', async () => {
    serve({
      '/data/2020/dec/pl/variables.json': {
        variables: {
          P2_003N: {
            label: ' !!Total:!!Not Hispanic or Latino:',
            concept: 'HISPANIC OR LATINO, AND NOT HISPANIC OR LATINO BY RACE',
            predicateType: 'int',
            group: 'P2',
          },
          P2_001N: {
            label: ' !!Total:',
            concept: 'HISPANIC OR LATINO, AND NOT HISPANIC OR LATINO BY RACE',
            predicateType: 'int',
            group: 'P2',
          },
          P2_002N: {
            label: ' !!Total:!!Hispanic or Latino',
            concept: 'HISPANIC OR LATINO, AND NOT HISPANIC OR LATINO BY RACE',
            predicateType: 'int',
            group: 'P2',
          },
        },
      },
    });

    const { variables } = await service.searchVariables(
      { query: 'hispanic or latino', dataset: 'dec/pl', year: 2020, limit: 10 },
      createMockContext(),
    );

    expect(variables.map((v) => v.code)).toEqual(['P2_002N', 'P2_003N', 'P2_001N']);
  });
});

/**
 * A slice of acs/acs5 2024 with Puerto Rico–only tables (`B05012PR`, `B06001PR`, `B07001PR`) beside
 * their national twins, and the `B99` allocation tables that count imputed answers. Labels and
 * concepts are the published ones. Every tie-break the ranking had before favours the Puerto Rico
 * and allocation rows — a shorter concept, and `B05012P…` sorting before `B05012_…` — and they are
 * listed first, so only a key that reads the table ID puts the national table ahead.
 */
const acsPuertoRicoVariablesJson = {
  variables: Object.fromEntries(
    (
      [
        ['B05012PR_001E', 'Estimate!!Total:', 'Nativity in Puerto Rico'],
        ['B05012PR_002E', 'Estimate!!Total:!!Native', 'Nativity in Puerto Rico'],
        ['B05012PR_003E', 'Estimate!!Total:!!Foreign-born', 'Nativity in Puerto Rico'],
        ['B99061_001E', 'Estimate!!Total:', 'Allocation of Place of Birth'],
        ['B99061_002E', 'Estimate!!Total:!!Allocated', 'Allocation of Place of Birth'],
        ['B99051_001E', 'Estimate!!Total:', 'Allocation of Citizenship Status'],
        ['B06001PR_001E', 'Estimate!!Total:', 'Place of Birth by Age in Puerto Rico'],
        [
          'B07001PR_001E',
          'Estimate!!Total:',
          'Geographical Mobility in the Past Year by Age for Current Residence in Puerto Rico',
        ],
        ['B05012_001E', 'Estimate!!Total:', 'Nativity in the United States'],
        ['B05012_002E', 'Estimate!!Total:!!Native', 'Nativity in the United States'],
        ['B05012_003E', 'Estimate!!Total:!!Foreign-born', 'Nativity in the United States'],
        ['B06001_001E', 'Estimate!!Total:', 'Place of Birth by Age in the United States'],
        ['B05003_001E', 'Estimate!!Total:', 'Sex by Age by Nativity and Citizenship Status'],
        [
          'B07001_001E',
          'Estimate!!Total:',
          'Geographical Mobility in the Past Year by Age for Current Residence in the United States',
        ],
      ] as const
    ).map(([code, label, concept]) => [
      code,
      { label, concept, predicateType: 'int', group: code.split('_')[0] },
    ]),
  ),
};

describe('VariableCacheService.searchVariables — Puerto Rico–only and allocation tables (#117)', () => {
  beforeEach(() => serve({ '/data/2024/acs/acs5/variables.json': acsPuertoRicoVariablesJson }));

  it('still ranks a table first when the query names it (characterization)', async () => {
    expect((await codesFor('nativity in puerto rico')).slice(0, 2)).toEqual([
      'B05012PR_001E',
      'B05012PR_001M',
    ]);
    expect((await codesFor('allocation of place of birth')).slice(0, 2)).toEqual([
      'B99061_001E',
      'B99061_001M',
    ]);

    const byCode = await acs('B05012PR');
    expect(byCode.codeMatches).toBe(6);
    expect(byCode.variables.slice(0, 2).map((v) => v.code)).toEqual([
      'B05012PR_001E',
      'B05012PR_001M',
    ]);
  });

  it('ranks the national table ahead of its Puerto Rico twin, after label depth', async () => {
    expect(await codesFor('nativity')).toEqual([
      // Depth 2: the national tables, shorter concept first, then the Puerto Rico table.
      'B05012_001E',
      'B05012_001M',
      'B05003_001E',
      'B05003_001M',
      'B05012PR_001E',
      'B05012PR_001M',
      // Depth 3 follows depth 2 whatever the table: the key sits after label depth.
      'B05012_002E',
      'B05012_002M',
      'B05012_003E',
      'B05012_003M',
      'B05012PR_002E',
      'B05012PR_002M',
      'B05012PR_003E',
      'B05012PR_003M',
    ]);
  });

  it.each([
    ['place of birth', ['B06001_001E', 'B06001_001M', 'B99061_001E', 'B99061_001M']],
    ['citizenship status', ['B05003_001E', 'B05003_001M', 'B99051_001E', 'B99051_001M']],
    ['geographical mobility', ['B07001_001E', 'B07001_001M', 'B07001PR_001E', 'B07001PR_001M']],
  ])('ranks the national table first for "%s"', async (query, top) => {
    expect((await codesFor(query)).slice(0, 4)).toEqual(top);
  });

  it('orders the Puerto Rico and allocation tables among themselves by concept length', async () => {
    expect(await codesFor('place of birth')).toEqual([
      'B06001_001E',
      'B06001_001M',
      'B99061_001E',
      'B99061_001M',
      'B06001PR_001E',
      'B06001PR_001M',
      'B99061_002E',
      'B99061_002M',
    ]);
  });

  it('reads the table ID on every ACS dataset, not just acs/acs5', async () => {
    const subjectRow = (group: string, label: string, concept: string) => ({
      label,
      concept,
      predicateType: 'int',
      group,
    });
    serve({
      '/data/2024/acs/acs5/subject/variables.json': {
        variables: {
          // S2602PR and S2602 publish the same concept; only the table ID tells them apart.
          S2602PR_C01_001E: subjectRow(
            'S2602PR',
            'Estimate!!Total population!!Total population',
            'Characteristics of the Group Quarters Population by Group Quarters Type (3 Types)',
          ),
          S0701PR_C01_001E: subjectRow(
            'S0701PR',
            'Estimate!!Total!!Population 1 year and over',
            'Geographic Mobility by Selected Characteristics in Puerto Rico',
          ),
          S0701_C01_001E: subjectRow(
            'S0701',
            'Estimate!!Total!!Population 1 year and over',
            'Geographic Mobility by Selected Characteristics in the United States',
          ),
          S2602_C01_001E: subjectRow(
            'S2602',
            'Estimate!!Total population!!Total population',
            'Characteristics of the Group Quarters Population by Group Quarters Type (3 Types)',
          ),
        },
      },
    });
    const subject = async (query: string) =>
      (
        await service.searchVariables(
          { query, dataset: 'acs/acs5/subject', year: 2024, limit: 4 },
          createMockContext(),
        )
      ).variables.map((v) => v.code);

    expect(await subject('geographic mobility')).toEqual([
      'S0701_C01_001E',
      'S0701_C01_001M',
      'S0701PR_C01_001E',
      'S0701PR_C01_001M',
    ]);
    expect(await subject('group quarters population')).toEqual([
      'S2602_C01_001E',
      'S2602_C01_001M',
      'S2602PR_C01_001E',
      'S2602PR_C01_001M',
    ]);
  });
});

/** A slice of ecnbasic 2022, where every measure is shared across the 20 sector tables. */
const ecnbasicSharedVariablesJson = {
  variables: {
    EMP: {
      label: 'Number of employees',
      concept:
        'Accommodation and Food Services: Summary Statistics for the U.S., States, and Selected Geographies: 2022;Retail Trade: Summary Statistics for the U.S., States, and Selected Geographies: 2022',
      predicateType: 'int',
      group: 'EC2272BASIC,EC2244BASIC',
      attributes: 'EMP_F',
    },
    RCPTOT: {
      label: 'Sales, value of shipments, or revenue ($1,000)',
      concept:
        'Accommodation and Food Services: Summary Statistics for the U.S., States, and Selected Geographies: 2022;Retail Trade: Summary Statistics for the U.S., States, and Selected Geographies: 2022',
      predicateType: 'int',
      group: 'EC2272BASIC,EC2244BASIC',
      attributes: 'RCPTOT_F',
    },
  },
};

describe('VariableCacheService — columns shared across tables (#33)', () => {
  it('keeps a shared column out of a search its joined concept would match', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    expect(await codesFor('poverty rate')).not.toContain('GEO_ID');
    expect(await codesFor('travel time to work')).not.toContain('GEO_ID');
  });

  it('still finds a shared column by its label', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    const result = await acs('geography');

    expect(result.variables[0]?.code).toBe('GEO_ID');
    expect(result.variables[0]?.concept).toBeUndefined();
  });

  it('finds an ecnbasic measure by label and never by its joined concept', async () => {
    serve({ '/data/2022/ecnbasic/variables.json': ecnbasicSharedVariablesJson });
    const search = (query: string) =>
      service.searchVariables(
        { query, dataset: 'ecnbasic', year: 2022, limit: 10 },
        createMockContext(),
      );

    const revenue = await search('revenue');
    expect(revenue.variables.map((v) => v.code)).toEqual(['RCPTOT']);
    expect(revenue.variables[0]?.concept).toBeUndefined();

    expect((await search('summary statistics')).variables).toEqual([]);
  });

  it('drops the concept of a shared column and keeps a single-table concept verbatim', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/groups.json': { groups: [] },
    });

    const {
      variables: [geoId, income, moe],
    } = await service.getVariablesByCode(
      ['GEO_ID', 'B19013_001E', 'B19013_001M'],
      'acs/acs5',
      2024,
      createMockContext(),
    );

    expect(geoId?.code).toBe('GEO_ID');
    expect(geoId).not.toHaveProperty('concept');
    expect(income?.concept).toBe(
      'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
    );
    expect(moe?.concept).toBe(income?.concept);
  });
});

describe('VariableCacheService — annotation and flag columns (#48)', () => {
  const acsRoutes = {
    '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
    '/data/2024/acs/acs5/groups.json': { groups: [] },
    '/data/2024/acs/acs5/variables/B19013_001EA.json': {
      name: 'B19013_001EA',
      label:
        'Annotation of Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      concept: 'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      predicateType: 'string',
      group: 'B19013',
      limit: 0,
      'attribute of': 'B19013_001E',
      'attribute type': 'ANNOTATION',
    },
    '/data/2024/acs/acs5/variables/B19013_001MA.json': {
      name: 'B19013_001MA',
      label:
        'Annotation of Margin of Error!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      concept: 'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      predicateType: 'string',
      group: 'B19013',
      limit: 0,
      'attribute of': 'B19013_001M',
      'attribute type': 'ANNOTATION',
    },
  };

  const cbpRoutes = {
    '/data/2023/cbp/variables.json': {
      variables: {
        EMP: {
          label: 'Number of employees',
          concept: 'All Sectors: County Business Patterns',
          predicateType: 'int',
          group: 'CB2300CBP',
          attributes: 'EMP_F',
        },
        NAICS2017: {
          label: '2017 NAICS code',
          concept: 'All Sectors: County Business Patterns',
          predicateType: 'string',
          group: 'CB2300CBP',
          required: 'default displayed',
          attributes: 'NAICS2017_F,NAICS2017_LABEL,NAICS2017_F',
        },
      },
    },
    '/data/2023/cbp/groups.json': {
      groups: [{ name: 'CB2300CBP', description: 'All Sectors: County Business Patterns' }],
    },
    '/data/2023/cbp/variables/EMP_F.json': {
      name: 'EMP_F',
      label: 'Flag for number of employees',
      concept: 'All Sectors: County Business Patterns',
      predicateType: 'string',
      group: 'CB2300CBP',
      limit: 0,
      'attribute of': 'EMP',
      'attribute type': 'FLAG',
    },
    '/data/2023/cbp/variables/NAICS2017_F.json': {
      name: 'NAICS2017_F',
      label: '2017 NAICS Footnote',
      concept: 'All Sectors: County Business Patterns',
      predicateType: 'string',
      group: 'CB2300CBP',
      limit: 0,
      'attribute of': 'NAICS2017_LABEL',
      'attribute type': 'FLAG',
    },
  };

  const lookup = (codes: string[], dataset = 'acs/acs5', year = 2024) =>
    service
      .getVariablesByCode(codes, dataset, year, createMockContext())
      .then((result) => result.variables);

  it('resolves an estimate annotation from the per-variable endpoint', async () => {
    serve(acsRoutes);

    const [annotation] = await lookup(['B19013_001EA']);

    expect(annotation).toMatchObject({
      code: 'B19013_001EA',
      label:
        'Annotation of Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      predicateType: 'string',
      attributeOf: 'B19013_001E',
      attributeType: 'ANNOTATION',
    });
    expect(requestsTo('/variables/B19013_001EA.json')).toHaveLength(1);
  });

  it('resolves a margin-of-error annotation to the margin of error it annotates', async () => {
    serve(acsRoutes);

    const [annotation] = await lookup(['B19013_001MA']);

    expect(annotation?.attributeOf).toBe('B19013_001M');
    expect(annotation?.attributeType).toBe('ANNOTATION');
  });

  it('resolves a cbp flag column with its own label', async () => {
    serve(cbpRoutes);

    const [flag] = await lookup(['EMP_F'], 'cbp', 2023);

    expect(flag).toMatchObject({
      label: 'Flag for number of employees',
      attributeOf: 'EMP',
      attributeType: 'FLAG',
    });
  });

  it('relays the attribute-of value the endpoint publishes, not the entry that lists it', async () => {
    serve(cbpRoutes);

    const [flag] = await lookup(['NAICS2017_F'], 'cbp', 2023);

    expect(flag?.attributeOf).toBe('NAICS2017_LABEL');
  });

  /** Serve the B19013_001EA record with `attribute type` set to `published`. */
  const serveAttributeType = (published: string) =>
    serve({
      ...acsRoutes,
      '/data/2024/acs/acs5/variables/B19013_001EA.json': {
        ...acsRoutes['/data/2024/acs/acs5/variables/B19013_001EA.json'],
        'attribute type': published,
      },
    });

  /**
   * Spellings the per-variable endpoint publishes on the 5-year ACS through 2010, the 1-year ACS
   * through 2011, and 2010 `dec/pl`, beside a padded run of whitespace and a kind no vintage
   * publishes yet.
   */
  it.each([
    ['Annotation', 'ANNOTATION'],
    ['Margin of Error', 'MARGIN_OF_ERROR'],
    ['Label', 'LABEL'],
    ['Statistical Significance', 'STATISTICAL_SIGNIFICANCE'],
    ['Errata', 'ERRATA'],
    ['  Statistical \t Significance ', 'STATISTICAL_SIGNIFICANCE'],
    ['Coverage note', 'COVERAGE_NOTE'],
  ])('normalizes a published attribute type of %j to %s (#61)', async (published, expected) => {
    serveAttributeType(published);

    const [annotation] = await lookup(['B19013_001EA']);

    expect(annotation?.attributeType).toBe(expected);
    expect(annotation?.attributeOf).toBe('B19013_001E');
  });

  it.each([
    'ANNOTATION',
    'FLAG',
    'GROUPING',
    'LABEL',
    'MARGIN_OF_ERROR',
    'STATISTICAL_SIGNIFICANCE',
  ])(
    'keeps the current-vintage attribute type %s unchanged (#61, characterization)',
    async (published) => {
      serveAttributeType(published);

      const [annotation] = await lookup(['B19013_001EA']);

      expect(annotation?.attributeType).toBe(published);
    },
  );

  it('leaves out an attribute type that is only whitespace (#61)', async () => {
    serveAttributeType('   ');

    const [annotation] = await lookup(['B19013_001EA']);

    expect(annotation).not.toHaveProperty('attributeType');
    expect(annotation?.attributeOf).toBe('B19013_001E');
  });

  it('refuses a code in neither the variable map nor the attributes index without a request', async () => {
    serve(acsRoutes);

    await expect(lookup(['B19013_001XA', 'B19013_001EA'])).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'variable_not_found', missingCodes: ['B19013_001XA'] },
    });
    // No attribute fetch from acs/acs5 itself; a sibling probe of acs/acs1 may follow the miss.
    expect(requestedUrls.filter((url) => url.includes('/acs/acs5/variables/'))).toEqual([]);
  });

  it('resolves an estimate and its synthesized margin of error without a per-variable request', async () => {
    serve(acsRoutes);

    const [estimate, moe] = await lookup(['B19013_001E', 'B19013_001M']);

    expect(estimate?.code).toBe('B19013_001E');
    expect(moe?.label).toContain('Margin of Error');
    expect(requestedUrls.filter((url) => url.includes('/variables/'))).toEqual([]);
  });

  it('caches a resolved attribute column for the variables.json TTL', async () => {
    serve(acsRoutes);

    await lookup(['B19013_001EA']);
    await lookup(['B19013_001EA']);

    expect(requestsTo('/variables/B19013_001EA.json')).toHaveLength(1);
  });

  it('surfaces a failed per-variable fetch as variables_unavailable', async () => {
    serve({
      ...acsRoutes,
      '/data/2024/acs/acs5/variables/B19013_001EA.json': new Response(TOMCAT_404, {
        status: 404,
        headers: { 'content-type': 'text/html' },
      }),
    });

    const error = await lookup(['B19013_001EA']).then(
      () => undefined,
      (err: McpError) => err,
    );

    expect(error?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error?.data).toMatchObject({ reason: 'variables_unavailable' });
    expect(JSON.stringify(error?.data)).not.toContain('HTTP Status 404');
  });

  /**
   * #128: whether a retry can succeed is the retry loop's own verdict on the failure it stopped at —
   * a refusal fails on the first request and says so, an outage is retried and stays retryable.
   * Without a verdict of its own the error took every tool contract's `retryable: true`, a 404
   * included. A retryable one carries no hint, so the contract's retry step reaches the caller.
   */
  it.each([
    [404, false, 1],
    [400, false, 1],
    [503, true, 4],
  ])(
    'marks a per-variable fetch that failed with HTTP %i retryable: %s',
    async (status, retryable, requests) => {
      serve({
        ...acsRoutes,
        '/data/2024/acs/acs5/variables/B19013_001EA.json': new Response('refused', { status }),
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = lookup(['B19013_001EA']).then(
          () => undefined,
          (err: McpError) => err,
        );
        await vi.advanceTimersByTimeAsync(300_000);
        const error = await pending;

        expect(error?.data).toMatchObject({ reason: 'variables_unavailable', status, retryable });
        expect((error?.data as { recovery?: { hint: string } } | undefined)?.recovery?.hint).toBe(
          retryable
            ? undefined
            : "The Census API refused this column's metadata record rather than failing transiently, so retrying returns the same answer. Look up any other codes without it.",
        );
        expect(requestsTo('/variables/B19013_001EA.json')).toHaveLength(requests);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('rethrows a caller cancellation during the per-variable fetch, not variables_unavailable', async () => {
    const controller = new AbortController();
    serve({
      ...acsRoutes,
      '/data/2024/acs/acs5/variables/B19013_001EA.json': ((init) => {
        queueMicrotask(() => controller.abort());
        return hang(init);
      }) satisfies RouteFn,
    });

    const error = await service
      .getVariablesByCode(
        ['B19013_001EA'],
        'acs/acs5',
        2024,
        createMockContext({ signal: controller.signal }),
      )
      .then(
        () => undefined,
        (err: McpError) => err,
      );

    expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error?.data?.reason).not.toBe('variables_unavailable');
  });

  it('rethrows a caller cancellation during the per-variable retry backoff, untouched', async () => {
    serve({
      ...acsRoutes,
      '/data/2024/acs/acs5/variables/B19013_001EA.json': new Response('Service Unavailable', {
        status: 503,
      }),
    });
    const controller = new AbortController();
    const reason = new Error('caller went away');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const settled = service
        .getVariablesByCode(
          ['B19013_001EA'],
          'acs/acs5',
          2024,
          createMockContext({ signal: controller.signal }),
        )
        .then(
          () => undefined,
          (err: unknown) => err,
        );
      await vi.advanceTimersByTimeAsync(100);
      expect(requestsTo('/variables/B19013_001EA.json')).toHaveLength(1);

      controller.abort(reason);
      await vi.advanceTimersByTimeAsync(300_000);

      expect(await settled).toBe(reason);
      expect(requestsTo('/variables/B19013_001EA.json')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves out whatever the per-variable endpoint does not publish', async () => {
    serve({
      ...cbpRoutes,
      '/data/2023/cbp/variables/EMP_F.json': {
        name: 'EMP_F',
        label: 'Flag for number of employees',
      },
    });

    const [flag] = await lookup(['EMP_F'], 'cbp', 2023);

    expect(flag).toEqual({
      code: 'EMP_F',
      label: 'Flag for number of employees',
      predicateType: 'string',
    });
  });

  it('keeps attribute columns out of search results and the predicate check', async () => {
    serve(cbpRoutes);
    const ctx = createMockContext();

    await service.getVariablesByCode(['EMP_F'], 'cbp', 2023, ctx);

    const { variables } = await service.searchVariables(
      { query: 'flag employees', dataset: 'cbp', year: 2023, limit: 10 },
      ctx,
    );
    expect(variables.map((v) => v.code)).not.toContain('EMP_F');
    const check = await service.checkPredicates(
      { dataset: 'cbp', year: 2023, supplied: ['EMP_F', 'NAICS2017'] },
      ctx,
    );
    expect(check.unknown).toEqual(['EMP_F']);
    await expect(service.findVariable('EMP_F', 'cbp', 2023, ctx)).resolves.toBeUndefined();
  });
});

describe('VariableCacheService — universe from groups.json (#53)', () => {
  it('optional universes respect the invocation budget without swallowing its expiry (#79)', async () => {
    vi.useFakeTimers();
    try {
      const ctx = censusCallContext(createMockContext());
      await vi.advanceTimersByTimeAsync(40_000);
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          if (String(url).endsWith('variables.json'))
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  variables: {
                    B19013_001E: { label: 'Income', predicateType: 'int', group: 'B19013' },
                  },
                }),
              ),
            );
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            }),
          );
        }),
      );
      const pending = service
        .getVariablesByCode(['B19013_001E'], 'acs/acs5', 2024, ctx)
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatchObject({
        data: { reason: 'variables_unavailable', callDeadlineExceeded: true },
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  const groupsJson = {
    groups: [
      {
        name: 'B19013',
        description: 'Median Household Income',
        variables: 'http://api.census.gov/data/2024/acs/acs5/groups/B19013.json',
        'universe ': 'Households',
      },
      {
        name: 'B25077',
        description: 'Median Value (Dollars)',
        variables: 'http://api.census.gov/data/2024/acs/acs5/groups/B25077.json',
      },
    ],
  };

  const lookup = (codes: string[]) =>
    service
      .getVariablesByCode(codes, 'acs/acs5', 2024, createMockContext())
      .then((result) => result.variables);

  it('joins the universe onto a variable through its group', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/groups.json': groupsJson,
    });

    const [income, moe] = await lookup(['B19013_001E', 'B19013_001M']);

    expect(income?.universe).toBe('Households');
    expect(moe?.universe).toBe('Households');
  });

  it('fetches groups.json once per dataset and year', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/groups.json': groupsJson,
    });

    await lookup(['B19013_001E']);
    await lookup(['B19013_001E']);

    expect(requestsTo('/groups.json')).toHaveLength(1);
    expect(requestsTo('/variables.json')).toHaveLength(1);
  });

  it('omits the universe for a group that publishes none', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/groups.json': groupsJson,
    });

    const [value] = await lookup(['B25077_001E']);

    expect(value).not.toHaveProperty('universe');
  });

  it('omits the universe when the dataset publishes no groups.json', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/groups.json': new Response(TOMCAT_404, {
        status: 404,
        headers: { 'content-type': 'text/html' },
      }),
    });

    const [income] = await lookup(['B19013_001E']);

    expect(income?.code).toBe('B19013_001E');
    expect(income).not.toHaveProperty('universe');
    // A 404 is an answer, not a failure: nothing is flagged and nothing is retried.
    expect(income).not.toHaveProperty('universeUnavailable');
    expect(requestsTo('/groups.json')).toHaveLength(1);
  });

  it('sends no groups.json request for columns that belong to no single table', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    const [geoId, name] = await lookup(['GEO_ID', 'NAME']);

    expect(geoId).not.toHaveProperty('universe');
    expect(name).not.toHaveProperty('universe');
    expect(requestsTo('/groups.json')).toEqual([]);
  });

  describe('when groups.json fails (#60)', () => {
    const GROUPS = '/data/2024/acs/acs5/groups.json';

    /**
     * Each way groups.json can fail short of a 404, with the requests it gets. Every one is
     * transient to the retry loop, so a fast failure is asked four times; a hang holds its first
     * attempt until the universe deadline ends the lookup.
     */
    const failures: Array<[string, unknown, number]> = [
      ['an HTTP 503', new Response('Service Unavailable', { status: 503 }), 4],
      ['an HTTP 500', new Response('Internal Server Error', { status: 500 }), 4],
      [
        'a network error',
        (() => Promise.reject(new TypeError('fetch failed'))) satisfies RouteFn,
        4,
      ],
      ['a hang', hang, 1],
      [
        'an HTML page answered 200',
        new Response('<!DOCTYPE html><html><body>Maintenance</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
        4,
      ],
      [
        'an unparseable body answered 200',
        new Response('{"groups": [trunc', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
        4,
      ],
      ['a JSON body with no groups list', { error: 'unexpected' }, 1],
    ];

    /**
     * Settle `run` with fake timers driven past every backoff and the 30-second attempt timeout,
     * so the real retry loop runs in full without the test waiting it out.
     */
    const settleWithTimers = async <T>(
      run: () => Promise<T>,
    ): Promise<{ value?: T; error?: unknown }> => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const settled = run().then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        await vi.advanceTimersByTimeAsync(300_000);
        return await settled;
      } finally {
        vi.useRealTimers();
      }
    };

    it.each(failures)(
      'returns the variables without universe after %s, flagging the single-table codes',
      async (_name, failure, requests) => {
        serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson, [GROUPS]: failure });

        const { value, error } = await settleWithTimers(() =>
          lookup(['GEO_ID', 'B19013_001E', 'B19013_001M', 'NAME']),
        );

        expect(error).toBeUndefined();
        const [geoId, income, moe, name] = value ?? [];
        expect(income).toMatchObject({ code: 'B19013_001E', universeUnavailable: true });
        expect(moe).toMatchObject({ code: 'B19013_001M', universeUnavailable: true });
        expect(income).not.toHaveProperty('universe');
        expect(moe).not.toHaveProperty('universe');
        // GEO_ID spans several tables and NAME none, so neither lost a universe.
        expect(geoId).not.toHaveProperty('universeUnavailable');
        expect(name).not.toHaveProperty('universeUnavailable');
        expect(requestsTo('/groups.json')).toHaveLength(requests);
      },
    );

    /**
     * groups.json adds one optional field, so a stalled one is given up on well inside the
     * 60-second request timeout MCP SDK clients apply by default; four 30-second attempt timeouts
     * and their backoff would answer after the client had already stopped waiting.
     */
    it('settles within 25 seconds when groups.json hangs, without universe', async () => {
      serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson, [GROUPS]: hang });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let value: Awaited<ReturnType<typeof lookup>> | undefined;
        const settled = lookup(['B19013_001E']).then((v) => {
          value = v;
        });
        await vi.advanceTimersByTimeAsync(25_000);

        expect(value?.[0]).toMatchObject({ code: 'B19013_001E', universeUnavailable: true });
        await vi.advanceTimersByTimeAsync(300_000);
        await settled;
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps an empty groups list as the answer that no table publishes a universe (characterization)', async () => {
      serve({
        '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
        [GROUPS]: { groups: [] },
      });

      const [income] = await lookup(['B19013_001E']);
      await lookup(['B19013_001E']);

      expect(income).not.toHaveProperty('universe');
      expect(income).not.toHaveProperty('universeUnavailable');
      expect(requestsTo('/groups.json')).toHaveLength(1);
    });

    it('does not cache a body with no groups list: the next lookup refetches and joins the universe', async () => {
      const routes: Record<string, unknown> = {
        '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
        [GROUPS]: { error: 'unexpected' },
      };
      serve(routes);

      const [first] = await lookup(['B19013_001E']);
      expect(first).toMatchObject({ code: 'B19013_001E', universeUnavailable: true });

      routes[GROUPS] = groupsJson;
      const [income] = await lookup(['B19013_001E']);

      expect(income?.universe).toBe('Households');
      expect(requestsTo('/groups.json')).toHaveLength(2);
    });

    it('returns the universe when a retry of groups.json succeeds (characterization)', async () => {
      let attempts = 0;
      serve({
        '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
        [GROUPS]: (() =>
          Promise.resolve(
            ++attempts < 3
              ? new Response('Service Unavailable', { status: 503 })
              : Response.json(groupsJson),
          )) satisfies RouteFn,
      });

      const { value } = await settleWithTimers(() => lookup(['B19013_001E']));

      expect(value?.[0]).toMatchObject({ universe: 'Households' });
      expect(value?.[0]).not.toHaveProperty('universeUnavailable');
      expect(requestsTo('/groups.json')).toHaveLength(3);
    });

    it('does not cache the failure: the next lookup refetches groups.json and joins the universe', async () => {
      const routes: Record<string, unknown> = {
        '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
        [GROUPS]: new Response('Service Unavailable', { status: 503 }),
      };
      serve(routes);

      const first = await settleWithTimers(() => lookup(['B19013_001E']));
      expect(first.value?.[0]).toMatchObject({ universeUnavailable: true });

      routes[GROUPS] = groupsJson;
      const [income] = await lookup(['B19013_001E']);

      expect(income?.universe).toBe('Households');
      expect(income).not.toHaveProperty('universeUnavailable');
      expect(requestsTo('/groups.json')).toHaveLength(5);
      expect(requestsTo('/variables.json')).toHaveLength(1);
    });

    it('rethrows a caller cancellation during the groups.json fetch', async () => {
      const controller = new AbortController();
      serve({
        '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
        [GROUPS]: ((init) => {
          queueMicrotask(() => controller.abort());
          return hang(init);
        }) satisfies RouteFn,
      });

      const error = await service
        .getVariablesByCode(
          ['B19013_001E'],
          'acs/acs5',
          2024,
          createMockContext({ signal: controller.signal }),
        )
        .then(
          () => undefined,
          (err: McpError) => err,
        );

      expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(error?.data?.reason).not.toBe('variables_unavailable');
      expect(requestsTo('/groups.json')).toHaveLength(1);
    });

    /**
     * An abort that lands while `withRetry` sleeps between attempts rejects with the signal's raw
     * reason, not a `RequestCancelled` — so only the signal itself can tell it apart from a failure.
     */
    it('rethrows a caller cancellation during the retry backoff, untouched', async () => {
      serve({
        '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
        [GROUPS]: new Response('Service Unavailable', { status: 503 }),
      });
      const controller = new AbortController();
      const reason = new Error('caller went away');

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const settled = service
          .getVariablesByCode(
            ['B19013_001E'],
            'acs/acs5',
            2024,
            createMockContext({ signal: controller.signal }),
          )
          .then(
            () => undefined,
            (err: unknown) => err,
          );
        await vi.advanceTimersByTimeAsync(100);
        expect(requestsTo('/groups.json')).toHaveLength(1);

        controller.abort(reason);
        await vi.advanceTimersByTimeAsync(300_000);

        // A degraded success would settle to undefined here.
        expect(await settled).toBe(reason);
        expect(requestsTo('/groups.json')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('VariableCacheService.resolveSpellings (#59)', () => {
  const resolve = (codes: string[], dataset = 'acs/acs5/cprofile') =>
    service.resolveSpellings(codes, dataset, 2024, createMockContext());

  beforeEach(() =>
    serve({
      '/data/2024/acs/acs5/cprofile/variables.json': cprofileVariablesJson,
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
    }),
  );

  it('maps every casing of a significance column to the spelling the dataset publishes', async () => {
    await expect(
      resolve([
        'cp03_2024to2019_062ss',
        'CP03_2024TO2019_062SS',
        'CP03_2024to2019_062SS',
        'cp03_2024_062e',
      ]),
    ).resolves.toEqual([
      'CP03_2024to2019_062SS',
      'CP03_2024to2019_062SS',
      'CP03_2024to2019_062SS',
      'CP03_2024_062E',
    ]);
  });

  it('uppercases a code the dataset does not list, so a rejection names it that way', async () => {
    await expect(resolve(['cp03_2024to2019_999ss', 'b19013_001x'])).resolves.toEqual([
      'CP03_2024TO2019_999SS',
      'B19013_001X',
    ]);
  });

  it('uppercases on a dataset that spells every column in uppercase', async () => {
    await expect(resolve(['b19013_001e', 'B19013_001M'], 'acs/acs5')).resolves.toEqual([
      'B19013_001E',
      'B19013_001M',
    ]);
  });

  it('reads the cached variables.json, so a repeat spends no request', async () => {
    await resolve(['cp03_2024to2019_062ss']);
    await resolve(['cp03_2024to2019_062ss']);

    expect(requestedUrls).toEqual([
      'https://api.census.gov/data/2024/acs/acs5/cprofile/variables.json',
    ]);
  });
});

describe('VariableCacheService.findSiblingDatasets (#65)', () => {
  const notHeld = () =>
    new Response(TOMCAT_404, { status: 404, headers: { 'content-type': 'text/html' } });

  /** A per-variable record as the endpoint publishes it; only its 200 is read. */
  const held = (code: string) => ({ name: code, label: `Estimate!!${code}`, predicateType: 'int' });

  const probes = () => requestedUrls.map((url) => new URL(url).pathname);

  const find = (
    codes: string[],
    dataset: string,
    year = 2024,
    ctx = createMockContext(),
    kind?: 'variables' | 'groups',
  ) => service.findSiblingDatasets(codes, dataset, year, ctx, kind);

  it('walks the chain past its first candidates: S0201_001E on acs/acs5 is in acs/acs1/spp', async () => {
    serve({
      '/data/2024/acs/acs5/subject/variables/S0201_001E.json': notHeld(),
      '/data/2024/acs/acs1/subject/variables/S0201_001E.json': notHeld(),
      '/data/2024/acs/acs1/spp/variables/S0201_001E.json': held('S0201_001E'),
    });

    await expect(find(['S0201_001E'], 'acs/acs5')).resolves.toEqual(
      new Map([['S0201_001E', 'acs/acs1/spp']]),
    );
    expect(probes()).toEqual([
      '/data/2024/acs/acs5/subject/variables/S0201_001E.json',
      '/data/2024/acs/acs1/subject/variables/S0201_001E.json',
      '/data/2024/acs/acs1/spp/variables/S0201_001E.json',
    ]);
  });

  it('tries the requested survey first: S0201_001E on acs/acs1/subject goes to acs/acs1/spp', async () => {
    serve({ '/data/2024/acs/acs1/spp/variables/S0201_001E.json': held('S0201_001E') });

    await expect(find(['S0201_001E'], 'acs/acs1/subject')).resolves.toEqual(
      new Map([['S0201_001E', 'acs/acs1/spp']]),
    );
    expect(probes()).toEqual(['/data/2024/acs/acs1/spp/variables/S0201_001E.json']);
  });

  it.each([
    ['S1701_C03_001E', 'acs/acs5', 2024, 'acs/acs5/subject'],
    ['B19013_001E', 'acs/acs5/subject', 2024, 'acs/acs5'],
    ['C27005_001E', 'acs/acs1/profile', 2024, 'acs/acs1'],
    ['DP03_0062E', 'acs/acs5', 2024, 'acs/acs5/profile'],
    ['CP03_2024_062E', 'acs/acs5', 2024, 'acs/acs5/cprofile'],
    ['K200101_001E', 'acs/acs1', 2024, 'acs/acsse'],
  ])('sends %s on %s (%i) to %s first', async (code, dataset, year, sibling) => {
    serve({ [`/data/${year}/${sibling}/variables/${code}.json`]: held(code) });

    await expect(find([code], dataset, year)).resolves.toEqual(new Map([[code, sibling]]));
    expect(probes()).toEqual([`/data/${year}/${sibling}/variables/${code}.json`]);
  });

  it('skips a candidate the year does not list: DP1_0001C on acs/acs5/profile 2020 is in dec/dp', async () => {
    serve({ '/data/2020/dec/dp/variables/DP1_0001C.json': held('DP1_0001C') });

    await expect(find(['DP1_0001C'], 'acs/acs5/profile', 2020)).resolves.toEqual(
      new Map([['DP1_0001C', 'dec/dp']]),
    );
    // acs/acs1/profile has no 2020 vintage, so it is never asked.
    expect(probes()).toEqual(['/data/2020/dec/dp/variables/DP1_0001C.json']);
  });

  it.each([
    ['P1_001N', 'dec/dpgu', 'dec/dhcgu'],
    ['PCT12_001N', 'dec/dpvi', 'dec/dhcvi'],
    ['HBG1_001N', 'dec/dpas', 'dec/dhcas'],
    ['DP3_0001C', 'dec/dhcmp', 'dec/dpmp'],
  ])(
    "sends %s on %s to the Island Area's other file alone (#210)",
    async (code, dataset, other) => {
      serve({ [`/data/2020/${other}/variables/${code}.json`]: held(code) });

      await expect(find([code], dataset, 2020)).resolves.toEqual(new Map([[code, other]]));
      expect(probes()).toEqual([`/data/2020/${other}/variables/${code}.json`]);
    },
  );

  it('never asks a dataset of the states for an Island Area code, nor the reverse (#210)', async () => {
    serve({
      '/data/2020/acs/acs5/profile/variables/DP2_0001C.json': notHeld(),
      '/data/2020/dec/dp/variables/DP2_0001C.json': notHeld(),
    });

    // dec/dp, dec/dhc and the ACS hold codes of these shapes, and no row for Guam.
    await expect(
      find(['DP1_0160C', 'B01003_001E', 'S1701_C03_001E', 'DP03_0062E'], 'dec/dpgu', 2020),
    ).resolves.toEqual(new Map());
    await expect(find(['P99_001N', 'B01003_001E'], 'dec/dhcgu', 2020)).resolves.toEqual(new Map());
    expect(requestedUrls).toEqual([]);

    // DP2 is a table of the island profiles alone, so no caller of dec/dhc is sent to one.
    await expect(find(['DP2_0001C'], 'dec/dhc', 2020)).resolves.toEqual(new Map());
    expect(probes()).toEqual([
      '/data/2020/acs/acs5/profile/variables/DP2_0001C.json',
      '/data/2020/dec/dp/variables/DP2_0001C.json',
    ]);
  });

  it('asks only the candidates listed for the year', async () => {
    serve({ '/data/2012/acs/acs1/cprofile/variables/CP03_2024_062E.json': notHeld() });

    await expect(find(['CP03_2024_062E', 'K200101_001E'], 'acs/acs5', 2012)).resolves.toEqual(
      new Map(),
    );
    // acs/acs5/cprofile starts in 2015 and acs/acsse in 2014.
    expect(probes()).toEqual(['/data/2012/acs/acs1/cprofile/variables/CP03_2024_062E.json']);
  });

  it('sends nothing for a prefix with no sibling row or one not followed by a digit', async () => {
    serve({});

    await expect(
      find(['P1_001N', 'SEX', 'STATE', 'SECTOR', 'CPOP', 'DPX_1', 'H1_001N'], 'acs/acs5'),
    ).resolves.toEqual(new Map());
    expect(requestedUrls).toEqual([]);
  });

  /** Each text opens with a prefix that has a sibling row, so only its other characters can stop it. */
  it.each([
    ['a hyphen', 'B01003-001E', 'variables'],
    ['a period inside it', 'B01003_001E.1', 'variables'],
    ['a slash', 'S1701_C03/001E', 'variables'],
    ['a pipe between two codes', 'B01003_001E|B19013_001E', 'variables'],
    ['a letter outside ASCII', 'B01003_001É', 'variables'],
    ['a digit outside ASCII', 'B01003_00١E', 'variables'],
    ['a combining mark', 'DP03_0062E\u0301', 'variables'],
    ['a space', 'B01001 X', 'groups'],
    ['a hyphen', 'S1701-X', 'groups'],
    ['a parenthesis', 'B01001)', 'groups'],
  ] as const)(
    'sends nothing for text holding %s, which no column or table ID holds: %j',
    async (_holding, text, kind) => {
      serve({});

      await expect(find([text], 'acs/acs5', 2024, createMockContext(), kind)).resolves.toEqual(
        new Map(),
      );
      expect(requestedUrls).toEqual([]);
    },
  );

  it('gives text no column holds no chain, so the codes of its table and the five-table cap go to codes', async () => {
    const S1701 = '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json';
    const DP03 = '/data/2024/acs/acs5/profile/variables/DP03_0062E.json';
    serve({ [S1701]: held('S1701_C03_001E'), [DP03]: held('DP03_0062E') });

    const found = await find(
      [
        // Its table, S1701, is the next code's.
        'S1701_C03_001E-X',
        'S1701_C03_001E',
        // Five more tables, ahead of the code of a sixth.
        'S0101-X',
        'S0601-X',
        'S0801-X',
        'S1101-X',
        'S1501-X',
        'DP03_0062E',
      ],
      'acs/acs5',
    );

    expect(found).toEqual(
      new Map([
        ['S1701_C03_001E', 'acs/acs5/subject'],
        ['DP03_0062E', 'acs/acs5/profile'],
      ]),
    );
    expect(probes().sort()).toEqual([DP03, S1701].sort());
  });

  it('probes one code per table and names only the code it confirmed', async () => {
    serve({ '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json': held('S1701_C03_001E') });

    await expect(
      find(['S1701_C03_001E', 'S1701_C03_002E', 'S1701_C01_001E'], 'acs/acs5'),
    ).resolves.toEqual(new Map([['S1701_C03_001E', 'acs/acs5/subject']]));
    expect(probes()).toEqual(['/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json']);
  });

  it('asks for a significance column in the spelling the comparison profiles publish', async () => {
    // The per-variable endpoint is case-sensitive: the uppercased spelling 404s where this 200s.
    serve({
      '/data/2024/acs/acs5/cprofile/variables/CP03_2024to2019_062SS.json':
        held('CP03_2024to2019_062SS'),
    });

    await expect(find(['CP03_2024TO2019_062SS'], 'acs/acs5')).resolves.toEqual(
      new Map([['CP03_2024TO2019_062SS', 'acs/acs5/cprofile']]),
    );
    expect(probes()).toEqual(['/data/2024/acs/acs5/cprofile/variables/CP03_2024to2019_062SS.json']);
  });

  it('looks up the first five tables only, counting only tables that have a candidate', async () => {
    const codes = [
      'P1_001N',
      'S0101_C01_001E',
      'S0601_C01_001E',
      'S0801_C01_001E',
      'S1101_C01_001E',
      'S1501_C01_001E',
      'S1701_C03_001E',
    ];
    serve(
      Object.fromEntries(
        codes.map((code) => [`/data/2024/acs/acs5/subject/variables/${code}.json`, held(code)]),
      ),
    );

    const found = await find(codes, 'acs/acs5');

    expect([...found.keys()]).toEqual(codes.slice(1, 6));
    expect(probes()).toHaveLength(5);
    expect(probes()).not.toContain('/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json');
  });

  it('ends a chain at a failed lookup without retrying it, and answers the other tables', async () => {
    serve({
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json': new Response('unavailable', {
        status: 503,
        headers: { 'content-type': 'text/plain' },
      }),
      '/data/2024/acs/acs5/profile/variables/DP03_0062E.json': held('DP03_0062E'),
    });

    await expect(
      find(['S1701_C03_001E', 'DP03_0062E', 'CP03_2024_062E'], 'acs/acs5'),
    ).resolves.toEqual(new Map([['DP03_0062E', 'acs/acs5/profile']]));
    expect(probes().sort()).toEqual(
      [
        '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json',
        '/data/2024/acs/acs5/profile/variables/DP03_0062E.json',
        // Unrouted, so the fetch rejects: a network failure ends that chain the same way.
        '/data/2024/acs/acs5/cprofile/variables/CP03_2024_062E.json',
      ].sort(),
    );
  });

  it('confirms a table ID against groups/<id>.json', async () => {
    serve({ '/data/2024/acs/acs5/subject/groups/S1701.json': { variables: {} } });

    await expect(find(['S1701'], 'acs/acs5', 2024, createMockContext(), 'groups')).resolves.toEqual(
      new Map([['S1701', 'acs/acs5/subject']]),
    );
    expect(probes()).toEqual(['/data/2024/acs/acs5/subject/groups/S1701.json']);
  });

  describe('under the shared deadline', () => {
    /** A fetch that answers `respond` after `delayMs`, or hangs until its signal aborts. */
    const scripted = (
      script: Record<string, { delayMs: number; respond: () => unknown } | 'hang'>,
    ) =>
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string | URL, init?: RequestInit) => {
          const href = String(url);
          requestedUrls.push(href);
          const step = script[new URL(href).pathname];
          return new Promise((resolve, reject) => {
            // As fetch does: an aborted signal rejects at once, a later abort mid-flight.
            if (init?.signal?.aborted) return reject(init.signal.reason);
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            if (!step) return reject(new Error(`unrouted fetch: ${href}`));
            if (step === 'hang') return;
            setTimeout(() => {
              const body = step.respond();
              resolve(
                body instanceof Response
                  ? body
                  : new Response(JSON.stringify(body), {
                      status: 200,
                      headers: { 'content-type': 'application/json' },
                    }),
              );
            }, step.delayMs);
          });
        }),
      );

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('is 2.5 s, enough for a three-candidate chain at the slowest measured lookup', () => {
      expect(SIBLING_LOOKUP_DEADLINE_MS).toBe(2_500);
    });

    it('gives up on every lookup at one deadline the whole call shares', async () => {
      scripted({
        // 404 after 2 s, then the next candidate hangs: a per-lookup deadline would wait 4.5 s.
        '/data/2024/acs/acs5/subject/variables/S0201_001E.json': {
          delayMs: 2_000,
          respond: notHeld,
        },
        '/data/2024/acs/acs1/subject/variables/S0201_001E.json': 'hang',
        '/data/2024/acs/acs5/profile/variables/DP03_0062E.json': {
          delayMs: 300,
          respond: () => held('DP03_0062E'),
        },
      });

      let settled = false;
      const pending = find(['S0201_001E', 'DP03_0062E'], 'acs/acs5').finally(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(SIBLING_LOOKUP_DEADLINE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toEqual(new Map([['DP03_0062E', 'acs/acs5/profile']]));
      // The timed-out chain never reached its third candidate.
      expect(probes()).not.toContain('/data/2024/acs/acs1/spp/variables/S0201_001E.json');
    });

    it("rethrows the caller's cancellation mid-lookup instead of answering without it", async () => {
      scripted({ '/data/2024/acs/acs5/subject/variables/S0201_001E.json': 'hang' });
      const controller = new AbortController();

      const pending = find(
        ['S0201_001E'],
        'acs/acs5',
        2024,
        createMockContext({ signal: controller.signal }),
      ).then(
        () => 'resolved',
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(probes()).toHaveLength(1);
      controller.abort();

      await expect(pending).resolves.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      // Nothing more went out once the caller left.
      await vi.advanceTimersByTimeAsync(SIBLING_LOOKUP_DEADLINE_MS);
      expect(probes()).toHaveLength(1);
    });

    it('rejects at the first candidate when the caller has already gone', async () => {
      scripted({});
      const controller = new AbortController();
      controller.abort();

      await expect(
        find(['S0201_001E'], 'acs/acs5', 2024, createMockContext({ signal: controller.signal })),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      // The one fetch carried the aborted signal; the chain's other two candidates were never asked.
      expect(probes()).toEqual(['/data/2024/acs/acs5/subject/variables/S0201_001E.json']);
    });
  });
});

describe('VariableCacheService.getVariablesByCode — sibling recovery (#65)', () => {
  const notHeld = () =>
    new Response(TOMCAT_404, { status: 404, headers: { 'content-type': 'text/html' } });

  it('names the sibling for each code it confirmed and searches for the rest', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json': { name: 'S1701_C03_001E' },
      '/data/2024/acs/acs5/subject/variables/S9999_C99_999E.json': notHeld(),
      '/data/2024/acs/acs1/subject/variables/S9999_C99_999E.json': notHeld(),
      '/data/2024/acs/acs1/spp/variables/S9999_C99_999E.json': notHeld(),
    });

    const error = await service
      .getVariablesByCode(
        ['S1701_C03_001E', 's9999_c99_999e', 'B19013_001E'],
        'acs/acs5',
        2024,
        createMockContext(),
      )
      .catch((e: unknown) => e as McpError);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'Variable codes not found in acs/acs5 (2024): S1701_C03_001E, S9999_C99_999E',
      data: {
        reason: 'variable_not_found',
        missingCodes: ['S1701_C03_001E', 'S9999_C99_999E'],
        recovery: {
          hint: 'S1701_C03_001E is in acs/acs5/subject — query that dataset instead. For S9999_C99_999E, use census_search_variables to find valid codes for this dataset and year.',
        },
      },
    });
  });

  it('points a code at the sibling its table was found in, rather than back at the dataset', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json': { name: 'S1701_C03_001E' },
    });

    const error = await service
      .getVariablesByCode(
        ['S1701_C03_001E', 'S1701_C01_001E'],
        'acs/acs5',
        2024,
        createMockContext(),
      )
      .catch((e: unknown) => e as McpError);

    expect(error).toMatchObject({
      data: {
        recovery: {
          hint: 'S1701_C03_001E is in acs/acs5/subject — query that dataset instead. S1701_C01_001E is from a table found in acs/acs5/subject; look it up there.',
        },
      },
    });
    // One probe per table: the second code rides on the first one's answer.
    expect(requestsTo('/variables/S1701_C01_001E.json')).toEqual([]);
  });

  it('keeps the search hint when no sibling holds a missing code', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    await expect(
      service.getVariablesByCode(['NOPE_1'], 'acs/acs5', 2024, createMockContext()),
    ).rejects.toMatchObject({
      message: 'Variable codes not found in acs/acs5 (2024): NOPE_1',
      data: {
        recovery: {
          hint: 'Use census_search_variables to find valid codes for this dataset and year.',
        },
      },
    });
    expect(requestedUrls).toEqual(['https://api.census.gov/data/2024/acs/acs5/variables.json']);
  });

  it('reports text no column holds as missing without a lookup', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    await expect(
      service.getVariablesByCode(
        ['B01003-001E', 'B19013_001E'],
        'acs/acs5',
        2024,
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      message: 'Variable codes not found in acs/acs5 (2024): B01003-001E',
      data: {
        missingCodes: ['B01003-001E'],
        recovery: {
          hint: 'Use census_search_variables to find valid codes for this dataset and year.',
        },
      },
    });
    expect(requestedUrls).toEqual(['https://api.census.gov/data/2024/acs/acs5/variables.json']);
  });

  it('leaves the lookup for a table to its code, and points only the code at the sibling', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json': { name: 'S1701_C03_001E' },
    });

    await expect(
      service.getVariablesByCode(
        ['S1701_C03_001E-X', 'S1701_C03_001E', 'B19013_001E'],
        'acs/acs5',
        2024,
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      data: {
        missingCodes: ['S1701_C03_001E-X', 'S1701_C03_001E'],
        recovery: {
          hint: 'S1701_C03_001E is in acs/acs5/subject — query that dataset instead. For S1701_C03_001E-X, use census_search_variables to find valid codes for this dataset and year.',
        },
      },
    });
    expect(requestedUrls.map((url) => new URL(url).pathname)).toEqual([
      '/data/2024/acs/acs5/variables.json',
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json',
    ]);
  });
});

/** pep/charv 2023 as variables.json publishes it, `values` left out. */
const PEP_ALLDATA_CONCEPT =
  'Vintage 2023 Annual Resident Population Estimates by Age, Sex, Race, and Hispanic Origin: April 1, 2020 to July 1, 2023';
const PEP_AGESEX_CONCEPT =
  'Vintage 2023 Annual Resident Population Estimates by Selected Age Groups and Sex: April 1, 2020 to July 1, 2023';
const PEP_SHARED_CONCEPT = `${PEP_ALLDATA_CONCEPT};${PEP_AGESEX_CONCEPT};Vintage 2023 Annual Resident Population Estimates by Single Year of Age and Sex: April 1, 2020 to July 1, 2023`;
const PEP_SHARED_GROUP = 'PEP_SYASEX,PEP_AGESEX,PEP_ALLDATA';
const pepCharvLiveJson = {
  variables: {
    for: { label: "Census API FIPS 'for' clause", group: 'N/A', predicateType: 'fips-for' },
    MONTH: {
      label: 'Vintage Month',
      concept: PEP_SHARED_CONCEPT,
      predicateType: 'string',
      group: PEP_SHARED_GROUP,
      attributes: 'MONTH_DESC',
    },
    SEX: {
      label: 'Sex Code',
      concept: PEP_SHARED_CONCEPT,
      predicateType: 'string',
      group: PEP_SHARED_GROUP,
      required: 'default displayed',
      attributes: 'SEX_DESC',
    },
    STATE: { label: 'State', group: 'N/A' },
    YEAR: {
      label: 'Vintage Year',
      concept: PEP_SHARED_CONCEPT,
      predicateType: 'string',
      group: PEP_SHARED_GROUP,
      required: 'default displayed',
    },
    UNIVERSE: {
      label: 'Universe',
      concept: PEP_SHARED_CONCEPT,
      predicateType: 'string',
      group: PEP_SHARED_GROUP,
      attributes: 'UNIVERSE_DESC',
    },
    AGE: {
      label: 'Age Group Code',
      concept: PEP_SHARED_CONCEPT,
      predicateType: 'string',
      group: PEP_SHARED_GROUP,
      required: 'default displayed',
      attributes: 'AGE_DESC',
    },
    MEDAGE: {
      label: 'Median Age',
      concept: PEP_AGESEX_CONCEPT,
      predicateType: 'float',
      group: 'PEP_AGESEX',
    },
    GEO_ID: {
      label: 'Geography',
      concept: PEP_SHARED_CONCEPT,
      predicateType: 'string',
      group: PEP_SHARED_GROUP,
      attributes: 'NAME',
    },
    POP: {
      label: 'Population Estimate',
      concept: PEP_SHARED_CONCEPT,
      predicateType: 'int',
      group: PEP_SHARED_GROUP,
    },
    POPGROUP: {
      label: 'Population Group',
      concept: PEP_ALLDATA_CONCEPT,
      predicateType: 'string',
      group: 'PEP_ALLDATA',
      required: 'default displayed',
      attributes: 'POPGROUP_LABEL',
    },
    HISP: {
      label: 'Hispanic Origin Code',
      concept: PEP_ALLDATA_CONCEPT,
      predicateType: 'string',
      group: 'PEP_ALLDATA',
      required: 'default displayed',
      attributes: 'HISP_DESC',
    },
  },
};

/** acs/acs5 2024 rows for the `state` and `2020` keyword baselines. */
const acsKeywordBaselineJson = {
  variables: {
    B25034_001E: {
      label: 'Estimate!!Total:',
      concept: 'Year Structure Built',
      predicateType: 'int',
      group: 'B25034',
      attributes: 'B25034_001EA,B25034_001M,B25034_001MA',
    },
    B08007_002E: {
      label: 'Estimate!!Total:!!Worked in state of residence:',
      concept: 'Sex of Workers by Place of Work--State and County Level',
      predicateType: 'int',
      group: 'B08007',
      attributes: 'B08007_002EA,B08007_002M,B08007_002MA',
    },
    B25034_002E: {
      label: 'Estimate!!Total:!!Built 2020 or later',
      concept: 'Year Structure Built',
      predicateType: 'int',
      group: 'B25034',
      attributes: 'B25034_002EA,B25034_002M,B25034_002MA',
    },
    STATE: { label: 'State', group: 'N/A' },
  },
};

/**
 * A decennial table whose concept names its own code, the way the 2010 concepts did
 * (`P1. RACE`), so the code `P1` is also a keyword of every variable in it and of one outside it.
 */
const decPlCodeInConceptJson = {
  variables: {
    P3_001N: {
      label: ' !!Total:',
      concept: 'P3. Race for the Population 18 Years and Over (P1 universe restricted)',
      predicateType: 'int',
      group: 'P3',
    },
    P1_009N: {
      label: ' !!Total:!!Population of two or more races:',
      concept: 'P1. Race',
      predicateType: 'int',
      group: 'P1',
    },
    P1_003N: {
      label: ' !!Total:!!Population of one race:!!White alone',
      concept: 'P1. Race',
      predicateType: 'int',
      group: 'P1',
    },
    P1_002N: {
      label: ' !!Total:!!Population of one race:',
      concept: 'P1. Race',
      predicateType: 'int',
      group: 'P1',
    },
    P1_001N: { label: ' !!Total:', concept: 'P1. Race', predicateType: 'int', group: 'P1' },
  },
};

/** acs/acs5/subject 2024: three S1701 estimates, each with a margin the cache synthesizes. */
const subjectS1701Json = {
  variables: {
    S1701_C03_001E: {
      label:
        'Estimate!!Percent below poverty level!!Population for whom poverty status is determined',
      concept: 'Poverty Status in the Past 12 Months',
      predicateType: 'float',
      group: 'S1701',
    },
    S1701_C02_001E: {
      label: 'Estimate!!Below poverty level!!Population for whom poverty status is determined',
      concept: 'Poverty Status in the Past 12 Months',
      predicateType: 'int',
      group: 'S1701',
    },
    S1701_C01_001E: {
      label: 'Estimate!!Total!!Population for whom poverty status is determined',
      concept: 'Poverty Status in the Past 12 Months',
      predicateType: 'int',
      group: 'S1701',
    },
    S0101_C01_001E: {
      label: 'Estimate!!Total!!Total population',
      concept: 'Age and Sex',
      predicateType: 'int',
      group: 'S0101',
    },
  },
};

describe('VariableCacheService.searchVariables — keyword results the code tier leaves alone (#63, characterization)', () => {
  const search = (query: string, dataset: string, year: number) =>
    service.searchVariables({ query, dataset, year, limit: 20 }, createMockContext());
  const summary = async (query: string, dataset: string, year: number) => {
    const result = await search(query, dataset, year);
    return { codes: result.variables.map((v) => v.code), totalMatches: result.totalMatches };
  };

  beforeEach(() =>
    serve({
      '/data/2023/pep/charv/variables.json': pepCharvLiveJson,
      '/data/2024/acs/acs5/variables.json': acsKeywordBaselineJson,
    }),
  );

  it('keeps "age" on pep/charv in keyword order, though AGE is also a column code', async () => {
    // An unguarded code tier would lift AGE above MEDAGE.
    await expect(summary('age', 'pep/charv', 2023)).resolves.toEqual({
      codes: ['MEDAGE', 'AGE', 'HISP', 'POPGROUP'],
      totalMatches: 4,
    });
    await expect(summary('AGE', 'pep/charv', 2023)).resolves.toEqual({
      codes: ['MEDAGE', 'AGE', 'HISP', 'POPGROUP'],
      totalMatches: 4,
    });
  });

  it('keeps "sex" on pep/charv in keyword order', async () => {
    await expect(summary('sex', 'pep/charv', 2023)).resolves.toEqual({
      codes: ['SEX', 'MEDAGE', 'HISP', 'POPGROUP'],
      totalMatches: 4,
    });
  });

  it('keeps "state" and "2020" on acs/acs5 in keyword order', async () => {
    await expect(summary('state', 'acs/acs5', 2024)).resolves.toEqual({
      codes: ['STATE', 'B08007_002E', 'B08007_002M'],
      totalMatches: 3,
    });
    await expect(summary('2020', 'acs/acs5', 2024)).resolves.toEqual({
      codes: ['B25034_002E', 'B25034_002M'],
      totalMatches: 2,
    });
  });

  it('sends a keyword query, matched or not, to variables.json alone', async () => {
    for (const query of ['age', 'sex', 'xyzzy']) await search(query, 'pep/charv', 2023);
    for (const query of ['state', '2020', 'xyzzy', 'POPGROUP'])
      await search(query, 'acs/acs5', 2024);

    expect(requestedUrls.map((url) => new URL(url).pathname)).toEqual([
      '/data/2023/pep/charv/variables.json',
      '/data/2024/acs/acs5/variables.json',
    ]);
  });
});

describe('VariableCacheService.searchVariables — a query that is a variable or table code (#63)', () => {
  const search = (query: string, dataset = 'acs/acs5', year = 2024, limit = 20) =>
    service.searchVariables({ query, dataset, year, limit }, createMockContext());
  const codesFor = async (query: string, dataset?: string, year?: number) =>
    (await search(query, dataset, year)).variables.map((v) => v.code);

  it('returns every variable of a table, in code order, for its table ID', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    const result = await search('B19013');

    // GEO_ID lists B19013 among its tables, but belongs to no single one of them.
    expect(result.variables.map((v) => v.code)).toEqual(['B19013_001E', 'B19013_001M']);
    expect(result.totalMatches).toBe(2);
    expect(result.matchedTermCount).toBe(result.termCount);
  });

  it('returns a variable for its code given in any case, with every query word counted', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    const result = await search('  b19013_001e ');

    expect(result.variables.map((v) => v.code)).toEqual(['B19013_001E']);
    expect(result.totalMatches).toBe(1);
    expect(result.matchedTermCount).toBe(2);
    expect(result.termCount).toBe(2);
  });

  it('puts the code tier in code order ahead of the keyword matches, counting each variable once', async () => {
    serve({ '/data/2020/dec/pl/variables.json': decPlCodeInConceptJson });

    const result = await search('P1', 'dec/pl', 2020);

    // By keyword alone: P1_001N, P3_001N, P1_002N, P1_009N, P1_003N.
    expect(result.variables.map((v) => v.code)).toEqual([
      'P1_001N',
      'P1_002N',
      'P1_003N',
      'P1_009N',
      'P3_001N',
    ]);
    expect(result.totalMatches).toBe(5);
  });

  it('drops a most-words keyword fallback once the code itself matched', async () => {
    serve({ '/data/2020/dec/pl/variables.json': decPlCodeInConceptJson });

    const result = await search('P1_001N', 'dec/pl', 2020);

    expect(result.variables.map((v) => v.code)).toEqual(['P1_001N']);
    expect(result.totalMatches).toBe(1);
    expect(result.matchedTermCount).toBe(result.termCount);
  });

  it('gives a letter-only code the code tier when no keyword match holds its column', async () => {
    serve({ '/data/2023/pep/charv/variables.json': pepCharvLiveJson });

    await expect(codesFor('POPGROUP', 'pep/charv', 2023)).resolves.toEqual(['POPGROUP']);
    await expect(codesFor('popgroup', 'pep/charv', 2023)).resolves.toEqual(['POPGROUP']);
  });

  it('matches a group only where it names a single table', async () => {
    serve({ '/data/2023/pep/charv/variables.json': pepCharvLiveJson });

    // AGE, SEX, POP, and the rest list PEP_ALLDATA among three tables.
    await expect(codesFor('PEP_ALLDATA', 'pep/charv', 2023)).resolves.toEqual(['HISP', 'POPGROUP']);
    await expect(codesFor('PEP_SYASEX,PEP_AGESEX,PEP_ALLDATA', 'pep/charv', 2023)).resolves.toEqual(
      [],
    );
  });

  it('cuts a table at the limit in code order and counts all of it', async () => {
    serve({ '/data/2024/acs/acs5/subject/variables.json': subjectS1701Json });

    const result = await search('S1701', 'acs/acs5/subject', 2024, 4);

    expect(result.variables.map((v) => v.code)).toEqual([
      'S1701_C01_001E',
      'S1701_C01_001M',
      'S1701_C02_001E',
      'S1701_C02_001M',
    ]);
    expect(result.totalMatches).toBe(6);
  });

  it('matches a whole code only, never a prefix of one', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    await expect(codesFor('B1901')).resolves.toEqual([]);
    await expect(codesFor('B19013_001')).resolves.toEqual([]);
  });
});

describe('VariableCacheService.searchVariables — why a code matched nothing (#63)', () => {
  const notHeld = () =>
    new Response(TOMCAT_404, { status: 404, headers: { 'content-type': 'text/html' } });
  const paths = () => requestedUrls.map((url) => new URL(url).pathname);
  const search = (query: string, ctx = createMockContext()) =>
    service.searchVariables({ query, dataset: 'acs/acs5', year: 2024, limit: 20 }, ctx);

  it('names the sibling that holds a variable code, after one lookup', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json': { name: 'S1701_C03_001E' },
    });

    const result = await search('s1701_c03_001e');

    expect(result.variables).toEqual([]);
    expect(result.totalMatches).toBe(0);
    expect(result.codeMiss).toEqual({
      kind: 'sibling',
      code: 'S1701_C03_001E',
      sibling: 'acs/acs5/subject',
    });
    expect(paths()).toEqual([
      '/data/2024/acs/acs5/variables.json',
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json',
    ]);
  });

  it('confirms a table ID against groups/<id>.json, walking past the candidates that lack it', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/subject/groups/S0201.json': notHeld(),
      '/data/2024/acs/acs1/subject/groups/S0201.json': notHeld(),
      '/data/2024/acs/acs1/spp/groups/S0201.json': { variables: {} },
    });

    const result = await search('S0201');

    expect(result.codeMiss).toEqual({ kind: 'sibling', code: 'S0201', sibling: 'acs/acs1/spp' });
    expect(paths()).toEqual([
      '/data/2024/acs/acs5/variables.json',
      '/data/2024/acs/acs5/subject/groups/S0201.json',
      '/data/2024/acs/acs1/subject/groups/S0201.json',
      '/data/2024/acs/acs1/spp/groups/S0201.json',
    ]);
  });

  it('names an attribute column the dataset lists without a lookup', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    const result = await search('b19013_001ea');

    expect(result.variables).toEqual([]);
    expect(result.codeMiss).toEqual({ kind: 'attribute', code: 'B19013_001EA' });
    expect(paths()).toEqual(['/data/2024/acs/acs5/variables.json']);
  });

  it('reports a code no candidate holds, after asking each', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/subject/variables/S9999_C99_999E.json': notHeld(),
      '/data/2024/acs/acs1/subject/variables/S9999_C99_999E.json': notHeld(),
      '/data/2024/acs/acs1/spp/variables/S9999_C99_999E.json': notHeld(),
    });

    const result = await search('S9999_C99_999E');

    expect(result.codeMiss).toEqual({ kind: 'absent', code: 'S9999_C99_999E' });
    expect(paths()).toHaveLength(4);
  });

  it('reports a code with no sibling row without sending a lookup', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    await expect(search('NOPE_1')).resolves.toMatchObject({
      variables: [],
      codeMiss: { kind: 'absent', code: 'NOPE_1' },
    });
    expect(paths()).toEqual(['/data/2024/acs/acs5/variables.json']);
  });

  it('reports a code-shaped query holding a letter outside ASCII without sending a lookup', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    await expect(search('B01003_001É')).resolves.toMatchObject({
      variables: [],
      codeMiss: { kind: 'absent', code: 'B01003_001É' },
    });
    expect(paths()).toEqual(['/data/2024/acs/acs5/variables.json']);
  });

  it('answers a failed lookup with the empty result, once and unretried', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/subject/groups/S1701.json': new Response('unavailable', {
        status: 503,
        headers: { 'content-type': 'text/plain' },
      }),
    });

    const result = await search('S1701');

    expect(result).toMatchObject({
      variables: [],
      totalMatches: 0,
      codeMiss: { kind: 'absent', code: 'S1701' },
    });
    expect(paths()).toEqual([
      '/data/2024/acs/acs5/variables.json',
      '/data/2024/acs/acs5/subject/groups/S1701.json',
    ]);
  });

  it('sends no lookup and reports no code for a plain word that matched nothing', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    for (const query of ['xyzzy', 'POPGROUP', 'xyzzy B19013']) {
      const result = await search(query);
      expect(result.variables).toEqual([]);
      expect(result).not.toHaveProperty('codeMiss');
    }
    expect(paths()).toEqual(['/data/2024/acs/acs5/variables.json']);
  });

  it('reports no code for a number or a hyphenated word, which no Census code is shaped like', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    for (const query of ['2020', '65', '1st', 'covid-19']) {
      const result = await search(query);
      expect(result.variables).toEqual([]);
      expect(result).not.toHaveProperty('codeMiss');
    }
    expect(paths()).toEqual(['/data/2024/acs/acs5/variables.json']);
  });

  it("rethrows the caller's cancellation mid-lookup instead of answering", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL, init?: RequestInit) => {
        const href = String(url);
        requestedUrls.push(href);
        if (new URL(href).pathname === '/data/2024/acs/acs5/variables.json') {
          return Promise.resolve(
            new Response(JSON.stringify(acsSearchVariablesJson), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        // Every lookup hangs until its signal aborts.
        return new Promise((_, reject) => {
          if (init?.signal?.aborted) return reject(init.signal.reason);
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }),
    );
    const controller = new AbortController();

    const pending = search('S1701_C03_001E', createMockContext({ signal: controller.signal })).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(paths()).toHaveLength(2));
    controller.abort();

    await expect(pending).resolves.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(paths()).toEqual([
      '/data/2024/acs/acs5/variables.json',
      '/data/2024/acs/acs5/subject/variables/S1701_C03_001E.json',
    ]);
  });

  it('names the sibling for a code whose year is also a word of some label', async () => {
    // "2024" is a word of every income label, so by keyword the code matches 1 of its 3 words.
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/cprofile/variables/CP03_2024_062E.json': { name: 'CP03_2024_062E' },
    });

    const result = await search('CP03_2024_062E');

    expect(result.variables).toEqual([]);
    expect(result.totalMatches).toBe(0);
    expect(result.codeMiss).toEqual({
      kind: 'sibling',
      code: 'CP03_2024_062E',
      sibling: 'acs/acs5/cprofile',
    });
  });

  /**
   * A comparison profile lists its significance columns only as attributes, in mixed case, so a
   * code typed in any case has to reach the attributes index in the dataset's own spelling.
   */
  it.each(['cp03_2024to2019_062ss', 'CP03_2024TO2019_062SS'])(
    'names the significance column %j in the spelling the comparison profile publishes',
    async (query) => {
      serve({ '/data/2024/acs/acs5/cprofile/variables.json': cprofileVariablesJson });

      const result = await service.searchVariables(
        { query, dataset: 'acs/acs5/cprofile', year: 2024, limit: 20 },
        createMockContext(),
      );

      expect(result.variables).toEqual([]);
      expect(result.totalMatches).toBe(0);
      expect(result.codeMiss).toEqual({ kind: 'attribute', code: 'CP03_2024to2019_062SS' });
      expect(paths()).toEqual(['/data/2024/acs/acs5/cprofile/variables.json']);
    },
  );

  it('names an attribute column whose year is also a word of some label, without a lookup', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsWithYearAttributeJson });

    // Split into words, it is b19013, 2024, and 001ea; "2024" is a word of the label beside it.
    const result = await search('B19013_2024_001EA');

    expect(result.variables).toEqual([]);
    expect(result.codeMiss).toEqual({ kind: 'attribute', code: 'B19013_2024_001EA' });
    expect(paths()).toEqual(['/data/2024/acs/acs5/variables.json']);
  });

  it('keeps the most-words keyword results for a code-shaped query no sibling holds', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
      '/data/2024/acs/acs5/cprofile/variables/CP03_2024_999E.json': notHeld(),
      '/data/2024/acs/acs1/cprofile/variables/CP03_2024_999E.json': notHeld(),
    });

    const result = await search('CP03_2024_999E');

    // The labels holding "2024", one of the query's three words.
    expect(result.variables.map((v) => v.code)).toEqual([
      'B19301_001E',
      'B19301_001M',
      'B19013_001E',
      'B19013_001M',
      'B19013B_001E',
      'B19013B_001M',
      'B22008_001E',
      'B22008_001M',
    ]);
    expect(result).toMatchObject({ totalMatches: 8, matchedTermCount: 1, termCount: 3 });
    expect(result).not.toHaveProperty('codeMiss');
    // Both comparison profiles were asked before the keyword results were kept.
    expect(paths()).toEqual([
      '/data/2024/acs/acs5/variables.json',
      '/data/2024/acs/acs5/cprofile/variables/CP03_2024_999E.json',
      '/data/2024/acs/acs1/cprofile/variables/CP03_2024_999E.json',
    ]);
  });

  it('reads a code wrapped in quotes, backticks, or trailing punctuation as the code', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson });

    for (const query of ['`B19013`', '"B19013"', 'B19013,']) {
      const result = await search(query);
      expect(result.variables.map((v) => v.code)).toEqual(['B19013_001E', 'B19013_001M']);
    }
    await expect(search('"b19013_001e".')).resolves.toMatchObject({
      variables: [expect.objectContaining({ code: 'B19013_001E' })],
    });
    expect(paths()).toEqual(['/data/2024/acs/acs5/variables.json']);
  });
});

/** acs/acs5 with an attribute column whose name holds a word ("2024") of the labels beside it. */
const acsWithYearAttributeJson = {
  variables: {
    B19013_001E: {
      label:
        'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      concept: 'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      predicateType: 'int',
      group: 'B19013',
      attributes: 'B19013_001EA,B19013_2024_001EA',
    },
  },
};

describe('VariableCacheService.searchVariables — a letter-only code leads its keyword matches only when typed as spelled (#63)', () => {
  const ecnbasicBenefitJson = {
    variables: {
      BENPEB: {
        label: "Employer's cost for employee benefit plans ($1,000)",
        predicateType: 'int',
        group: 'EC2231BASIC',
      },
      BENEFIT: {
        label: 'Total fringe benefits ($1,000)',
        predicateType: 'int',
        group: 'EC2231BASIC,EC2221BASIC',
      },
    },
  };

  /**
   * BENEFIT's label says "benefits", which "benefit" matches only through the plural (#147), and
   * BENPEB's says "benefit". Typed as the code is spelled, the column leads as a code; typed any
   * other way, BENPEB's word as typed leads the column the fold reached.
   */
  it.each([
    ['BENEFIT', ['BENEFIT', 'BENPEB'], 1],
    ['benefit', ['BENPEB', 'BENEFIT'], 0],
  ] as const)(
    'answers %j with %j, %i of them matched as a code',
    async (query, codes, codeMatches) => {
      serve({ '/data/2022/ecnbasic/variables.json': ecnbasicBenefitJson });

      const result = await service.searchVariables(
        { query, dataset: 'ecnbasic', year: 2022, limit: 20 },
        createMockContext(),
      );

      expect(result.variables.map((v) => v.code)).toEqual(codes);
      expect(result).toMatchObject({ totalMatches: 2, codeMatches });
    },
  );

  /** dec/dhc 2020 as published: STATE is labelled "Geography", so no keyword search reaches it. */
  const decDhcStateJson = {
    variables: {
      STATE: { label: 'Geography', group: 'N/A', limit: 0 },
      PCT19_008N: {
        label:
          ' !!Total:!!Male:!!Under 18 years:!!Institutionalized population (101-106, 201-203, 301, 401-405):!!Correctional facilities for adults (101-106):!!State prisons (103)',
        concept: 'GROUP QUARTERS POPULATION BY SEX BY AGE BY GROUP QUARTERS TYPE',
        predicateType: 'int',
        group: 'PCT19',
      },
      PCT19_040N: {
        label:
          ' !!Total:!!Male:!!18 to 64 years:!!Institutionalized population (101-106, 201-203, 301, 401-405):!!Correctional facilities for adults (101-106):!!State prisons (103)',
        concept: 'GROUP QUARTERS POPULATION BY SEX BY AGE BY GROUP QUARTERS TYPE',
        predicateType: 'int',
        group: 'PCT19',
      },
    },
  };
  const searchDhc = (query: string) =>
    service.searchVariables(
      { query, dataset: 'dec/dhc', year: 2020, limit: 20 },
      createMockContext(),
    );

  it.each(['state', 'State', '"state"'])(
    'answers %j with its keyword matches alone, leaving the STATE column out',
    async (query) => {
      serve({ '/data/2020/dec/dhc/variables.json': decDhcStateJson });

      const result = await searchDhc(query);

      expect(result.variables.map((v) => v.code)).toEqual(['PCT19_008N', 'PCT19_040N']);
      expect(result).toMatchObject({ totalMatches: 2, codeMatches: 0 });
    },
  );

  it.each(['STATE', '"STATE"'])(
    'puts the STATE column ahead of the keyword matches for %j, typed as the code is spelled',
    async (query) => {
      serve({ '/data/2020/dec/dhc/variables.json': decDhcStateJson });

      const result = await searchDhc(query);

      expect(result.variables.map((v) => v.code)).toEqual(['STATE', 'PCT19_008N', 'PCT19_040N']);
      expect(result).toMatchObject({ totalMatches: 3, codeMatches: 1 });
    },
  );
});

describe('VariableCacheService.searchVariables — how many results the code matched (#63)', () => {
  it('counts the code tier apart from the keyword matches', async () => {
    serve({
      '/data/2024/acs/acs5/subject/variables.json': subjectS1701Json,
      '/data/2024/acs/acs5/variables.json': acsSearchVariablesJson,
    });
    const search = (query: string, dataset: string) =>
      service.searchVariables({ query, dataset, year: 2024, limit: 4 }, createMockContext());

    await expect(search('S1701', 'acs/acs5/subject')).resolves.toMatchObject({
      totalMatches: 6,
      codeMatches: 6,
    });
    await expect(search('income', 'acs/acs5')).resolves.toMatchObject({ codeMatches: 0 });
  });
});

// ---------------------------------------------------------------------------------------------
// #147 — singular, plural, and possessive word forms
// ---------------------------------------------------------------------------------------------

/**
 * Whether every word of `query` matches a variable whose only text is `label`, as `rankVariables`
 * ranks it — a most-words fallback holding some of them does not count.
 */
const matchesLabel = (query: string, label: string) => {
  const result = rankVariables(
    new Map([['X_001E', { code: 'X_001E', label, predicateType: 'int' }]]),
    query,
    1,
  );
  return result.totalMatches === 1 && result.matchedTermCount === result.termCount;
};

describe('rankVariables — singular, plural, and possessive forms of a word match (#147)', () => {
  it.each([
    // A final s, read from the query and from the label.
    ['households', 'Limited English speaking household'],
    ['household', 'Population 5 Years and Over in Limited English Speaking Households'],
    ['houses', 'Same house 1 year ago:'],
    ['spouse', 'Both spouses worked'],
    ['rates', 'Housing Unit Coverage Rate'],
    // es after ss, x, ch, and sh, so the word keeps its own final letters.
    ['businesses', 'County Business Patterns'],
    ['real estate tax', 'Aggregate real estate taxes paid (dollars):'],
    ['sex', 'Both sexes'],
    ['church', 'Churches'],
    ['dish', 'Satellite dishes'],
    // A final ies read as y.
    ['family', 'Poverty Status in the Past 12 Months of Families'],
    ['families', 'Married-couple family:'],
    // A possessive, written with either apostrophe or none.
    ['bachelors degree', "Bachelor's degree"],
    ['bachelor’s degree', "Bachelor's degree"],
    ["master's degree", 'Masters degree'],
    ['womens', "Women's clothing retailers"],
    // children, also at the end of a word, and the whole words women and men.
    ['child', 'Number of Own Children Under 18 Years'],
    ['children', 'No own child of the householder'],
    ['grandchild', 'Grandchildren under 6 years'],
    ['grandchildren', 'Grandchild'],
    ['childrens', 'Child'],
    ['woman', 'Women who had a birth in the past 12 months:'],
    ['man', 'Men'],
    // An apostrophe after no letter or digit is not a possessive: "'s" is the word "s".
    ["'s", 'U.S. citizen by naturalization'],
  ])('matches %j to the label %j', (query, label) => {
    expect(matchesLabel(query, label)).toBe(true);
  });

  it.each([
    // Words a dropped s would turn into a different word, in each direction.
    ['mean', 'Means of Transportation to Work'],
    ['means', 'Mean usual hours--'],
    ['state', 'Place of Birth for the Foreign-Born Population in the United States'],
    ['states', 'State'],
    ['new', 'Book retailers and news dealers'],
    ['news', 'New accounts clerks'],
    ['lao', 'Laos'],
    ['laos', 'Thai, Lao, or other Tai-Kadai languages:'],
    // A word of three letters or fewer keeps its s: "us" is not the "U" of "U.S.".
    ['us', 'U.S. citizen by naturalization'],
    // Still whole words.
    ['rate', 'Separated'],
    ['men', 'Women'],
    ['child', 'Childcare'],
  ])('keeps %j from matching the label %j (characterization)', (query, label) => {
    expect(matchesLabel(query, label)).toBe(false);
  });
});

/** Published acs/acs5 2024 rows — code, label, concept — as `rankVariables` reads them. */
const publishedRows = (rows: ReadonlyArray<readonly [string, string, string]>) =>
  new Map<string, CensusVariable>(
    rows.map(([code, label, concept]) => [
      code,
      { code, label, concept, predicateType: 'int', group: code.replace(/_.*/, '') },
    ]),
  );

const rankedCodes = (rows: ReadonlyMap<string, CensusVariable>, query: string) =>
  rankVariables(rows, query, 20).variables.map((v) => v.code);

describe('rankVariables — a word as typed ranks ahead of the same word reached through its fold (#147)', () => {
  // The rows reached only through the fold are listed first, so a sort that leaves them there fails.
  const socialSecurity = [
    [
      'B19055_002E',
      'Estimate!!Total:!!With Social Security income',
      'Social Security Income in the Past 12 Months for Households',
    ],
    [
      'B19065_001E',
      'Estimate!!Aggregate Social Security income in the past 12 months (in 2024 inflation-adjusted dollars)',
      'Aggregate Social Security Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars) for Households',
    ],
  ] as const;
  const securitiesRows = publishedRows([
    ...socialSecurity,
    [
      'B24114_326E',
      'Estimate!!Total:!!Securities, commodities, and financial services sales agents',
      'Detailed Occupation for the Civilian Employed Population 16 Years and Over',
    ],
    [
      'B24134_177E',
      'Estimate!!Total!!Securities, commodities, funds, trusts, and other financial investments',
      'Detailed Industry for the Civilian Employed Population 16 Years and Over',
    ],
  ]);
  const timeRows = publishedRows([
    ['B08303_001E', 'Estimate!!Total:', 'Travel Time to Work'],
    [
      'B08013_001E',
      'Estimate!!Aggregate travel time to work (in minutes):',
      'Aggregate Travel Time to Work (in Minutes) of Workers by Sex',
    ],
    [
      'B12505_006E',
      'Estimate!!Total:!!Male:!!Ever married:!!Two times',
      'Number of Times Married by Sex by Marital Status for the Population 15 Years and Over',
    ],
  ]);

  it.each([
    ['securities', ['B24134_177E', 'B24114_326E', 'B19065_001E', 'B19055_002E'], securitiesRows],
    ['times', ['B12505_006E', 'B08013_001E', 'B08303_001E'], timeRows],
    // The other side: the singular leads with the rows that spell it (characterization).
    ['security', ['B19065_001E', 'B19055_002E', 'B24134_177E', 'B24114_326E'], securitiesRows],
    ['time', ['B08013_001E', 'B08303_001E', 'B12505_006E'], timeRows],
  ] as const)('ranks %j as %j', (query, codes, rows) => {
    expect(rankedCodes(rows, query)).toEqual(codes);
  });

  it('still finds the rows a word reaches only through its fold', () => {
    const result = rankVariables(publishedRows(socialSecurity), 'securities', 20);

    expect(result.variables.map((v) => v.code)).toEqual(['B19065_001E', 'B19055_002E']);
    expect(result).toMatchObject({ totalMatches: 2, matchedTermCount: 1, termCount: 1 });
  });

  it('places the rows holding the word as typed on their words as written', () => {
    // B29004's label says "household", its concept "Households"; B11009's label says "households".
    const rows = publishedRows([
      [
        'B29004_001E',
        'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
        'Median Household Income for Households With a Citizen, Voting-Age Householder (in 2024 Inflation-Adjusted Dollars)',
      ],
      ['B11009_002E', 'Estimate!!Total:!!Married couple households:', 'Coupled Households by Type'],
    ]);

    expect(rankedCodes(rows, 'households')).toEqual(['B11009_002E', 'B29004_001E']);
    expect(rankedCodes(rows, 'household')).toEqual(['B29004_001E', 'B11009_002E']);
  });
});

/**
 * Checks that `run` takes thread CPU time linear in the length of its input: doubling `build`'s
 * output from 5,000 to 320,000 characters, one call's time grows by no more than four times the
 * growth in length, and no call takes 100 ms. Each size is checked before the next is built. The
 * 5,000-character baseline is timed over `baseCalls` calls, since one alone is below the timer's
 * resolution, and timed again beside each run at every size; the least of five runs is kept, since a
 * pause or a slower core only ever adds time.
 */
const expectLinearCpuTime = (
  run: (text: string) => unknown,
  build: (chars: number) => string,
  baseCalls: number,
) => {
  const BASE_CHARS = 5_000;
  const MAX_CALL_MS = 100;
  /** Thread CPU time of one call, in ms, averaged over `calls` calls. */
  const cpuMs = (text: string, calls = 1) => {
    const started = process.threadCpuUsage();
    for (let call = 0; call < calls; call++) run(text);
    const { user, system } = process.threadCpuUsage(started);
    return (user + system) / 1000 / calls;
  };

  const base = build(BASE_CHARS);
  for (let chars = BASE_CHARS * 2; chars <= BASE_CHARS * 64; chars *= 2) {
    const large = build(chars);
    let leastGrowth = Number.POSITIVE_INFINITY;
    let leastMs = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 5; attempt++) {
      const baseMs = cpuMs(base, baseCalls);
      const largeMs = cpuMs(large);
      leastMs = Math.min(leastMs, largeMs);
      leastGrowth = Math.min(leastGrowth, largeMs / Math.max(baseMs, 0.001));
    }
    expect(leastMs, `${chars} characters`).toBeLessThan(MAX_CALL_MS);
    expect(leastGrowth, `${chars} characters`).toBeLessThan(4 * (chars / BASE_CHARS));
  }
};

/** Ranking takes thread CPU time linear in the length of the query: each word of it is read once. */
describe('rankVariables — time linear in the length of the query (#147)', () => {
  const variables = new Map<string, CensusVariable>(
    (
      [
        ['B16003_004E', 'Estimate!!Total:!!5 to 17 years:!!Speak Spanish'],
        ['B15003_022E', "Estimate!!Total:!!Bachelor's degree"],
        ['B10001_002E', 'Estimate!!Total:!!Grandchildren under 6 years'],
      ] as const
    ).map(([code, label]) => [code, { code, label, predicateType: 'int' }]),
  );

  it.each([
    ['one long line ending in a break', (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`],
    ['breaks throughout', (chars: number) => '  \r\n'.repeat(chars / 4)],
    ['a possessive after every letter', (chars: number) => `x${"'s".repeat(chars / 2)}`],
    ['apostrophes with no s', (chars: number) => `x${"'".repeat(chars)}s`],
    ['one word ending in children', (chars: number) => `${'a'.repeat(chars)}children`],
    [
      'one word typed in several forms over and over',
      (chars: number) => 'child children childs '.repeat(Math.ceil(chars / 22)).slice(0, chars),
    ],
    ['a digit run', (chars: number) => '1'.repeat(chars)],
    [
      'distinct plural words',
      (chars: number) =>
        Array.from({ length: chars / 10 }, (_, i) => `w${i.toString(36).padStart(4, '0')}ies `)
          .join('')
          .slice(0, chars),
    ],
  ])(
    'grows linearly on %s, doubling from 5,000 to 320,000 characters',
    (_shape, build) => {
      expectLinearCpuTime((query) => rankVariables(variables, query, 20), build, 20);
    },
    0,
  );
});

/**
 * #150: census_list_predicate_values also matches a label holding every word of its query, each word
 * read as census_search_variables reads it (#147). Labels are published cbp 2023 NAICS2017 and
 * dec/ddhca 2020 POPGROUP ones.
 */
describe('everyWordMatcher — every word of the query, in any form and any order (#150)', () => {
  it.each([
    ['company', 'Management of companies and enterprises'],
    ['bank holding company', 'Offices of Bank Holding Companies'],
    ['companies holding bank', 'Offices of Bank Holding Companies'],
    ['villages', 'Alatna Village alone'],
    ['indian tribe', 'Central Council of the Tlingit and Haida Indian Tribes alone'],
    ['mens apparel', "Men's and boys' cut and sew apparel manufacturing"],
    ['corporations', 'Aleut Corporation alone'],
    ['5', 'Establishments with less than 5 employees'],
  ])('matches %j to the label %j', (query, label) => {
    expect(everyWordMatcher(query)(label)).toBe(true);
  });

  it.each([
    // Whole words: a prefix is no word.
    ['manufactur', 'Food Manufacturing'],
    // Every word of the query.
    ['bank holding company', 'Offices of Other Holding Companies'],
    // "mens" reads as "man", which is no word of "Management".
    ['mens', 'Farm Management Services'],
    // The words #147 leaves unfolded.
    ['news', 'New Car Dealers'],
    ['states', 'Lower Sioux Indian Community in the State of Minnesota alone'],
    ['laos', 'Lao alone'],
    ['means', 'Mean income'],
  ])('keeps %j from matching the label %j', (query, label) => {
    expect(everyWordMatcher(query)(label)).toBe(false);
  });

  it.each(['', '   ', '...', '--', "'", '\u00a0\t\r\n'])(
    'reads %j as holding no word, so it matches no label',
    (query) => {
      const matches = everyWordMatcher(query);
      for (const label of ['Manufacturing', '31-33', '...', "Men's", '']) {
        expect(matches(label), label).toBe(false);
      }
    },
  );

  it("reads a lone 's as the word s, as census_search_variables does (characterization)", () => {
    const matches = everyWordMatcher("'s");

    expect(matches('U.S. Virgin Islander alone')).toBe(true);
    expect(matches("Women's, girls', and infants' cut and sew apparel manufacturing")).toBe(false);
  });

  it('agrees with census_search_variables on every pairing of these queries and labels', () => {
    const queries = [
      'households',
      'bachelors degree',
      "master's degree",
      'womens',
      'grandchildren',
      'child',
      'means',
      'states',
      'us',
      'rate',
      'men',
      "'s",
      'businesses',
      'real estate tax',
      '...',
    ];
    const labels = [
      'Limited English speaking household',
      "Bachelor's degree",
      'Masters degree',
      "Women's clothing retailers",
      'Grandchild',
      'Childcare',
      'Means of Transportation to Work',
      'State',
      'U.S. citizen by naturalization',
      'Separated',
      'Women',
      'County Business Patterns',
      'Aggregate real estate taxes paid (dollars):',
    ];
    for (const query of queries) {
      const matches = everyWordMatcher(query);
      for (const label of labels) {
        expect(matches(label), `${query} / ${label}`).toBe(matchesLabel(query, label));
      }
    }
  });
});

/** Reading a query for everyWordMatcher takes thread CPU time linear in the query's length. */
describe('everyWordMatcher — time linear in the length of the query (#150)', () => {
  const labels = [
    'Manufacturing',
    'Management of companies and enterprises',
    'Offices of Bank Holding Companies',
    "Men's and boys' cut and sew apparel manufacturing",
    'Central Council of the Tlingit and Haida Indian Tribes alone',
    'Establishments with less than 5 employees',
    'U.S. Virgin Islander alone',
    'Total for all sectors',
  ];

  it.each([
    ['one long word', (chars: number) => 'a'.repeat(chars)],
    ['one word ending in children', (chars: number) => `${'a'.repeat(chars)}children`],
    [
      'many words, each one the labels hold',
      (chars: number) => 'bank holding companies '.repeat(Math.ceil(chars / 23)).slice(0, chars),
    ],
    [
      'distinct plural words',
      (chars: number) =>
        Array.from({ length: chars / 10 }, (_, i) => `w${i.toString(36).padStart(4, '0')}ies `)
          .join('')
          .slice(0, chars),
    ],
    ['a long run of separators', (chars: number) => '-'.repeat(chars)],
    ['one long line ending in a break', (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`],
    ['breaks throughout', (chars: number) => '  \r\n'.repeat(chars / 4)],
    ['a possessive after every letter', (chars: number) => `x${"'s".repeat(chars / 2)}`],
    ['apostrophes with no s', (chars: number) => `x${"'".repeat(chars)}s`],
    ['a digit run', (chars: number) => '1'.repeat(chars)],
  ])(
    'grows linearly on %s, doubling from 5,000 to 320,000 characters',
    (_shape, build) => {
      expectLinearCpuTime((query) => labels.filter(everyWordMatcher(query)).length, build, 20);
    },
    0,
  );
});

/** The single token a query reads as, for the code tier of census_search_variables. */
describe('codeToken (characterization)', () => {
  it.each([
    ['B19013', 'B19013'],
    ['b19013_001e', 'b19013_001e'],
    ['  B19013_001E  ', 'B19013_001E'],
    ['"B19013",', 'B19013'],
    ['`B19013`', 'B19013'],
    ['"b19013_001e".', 'b19013_001e'],
    ['(B01003_001E)', 'B01003_001E'],
    ['«B01003_001E»', 'B01003_001E'],
    ['\u00a0\ufeffB19013\t\r\n', 'B19013'],
    ['"B19013 "', 'B19013'],
    // An underscore, and a letter or digit of any script, is kept at either end.
    ['_B19013_', '_B19013_'],
    ['B01003_001É.', 'B01003_001É'],
    ['²B1', '²B1'],
    ['٣B1٣', '٣B1٣'],
    // A character outside the Basic Multilingual Plane, a combining mark, or a lone surrogate at
    // either end is dropped whole.
    ['😀B1😀', 'B1'],
    ['B1\u0301', 'B1'],
    ['\ud800B1', 'B1'],
    ['B1\ud800', 'B1'],
    // What sits between the first and last letter or digit is kept as written.
    ['covid-19', 'covid-19'],
    ['B19013,B01003', 'B19013,B01003'],
    ['CP03_2024to2019_062SS', 'CP03_2024to2019_062SS'],
    ['B1\u200bx', 'B1\u200bx'],
  ])('reads %j as the token %j', (query, token) => {
    expect(codeToken(query)).toBe(token);
  });

  it.each([
    'median household income',
    'B19013 B19013',
    'x\ny',
    'a\u3000b',
    '',
    '   ',
    '---',
    '"" ',
    '\u200b',
  ])('reads %j as no single token', (query) => {
    expect(codeToken(query)).toBeUndefined();
  });
});

/** Reading a query as a code takes thread CPU time linear in the length of the query. */
describe('codeToken — time linear in the length of the query', () => {
  it.each([
    ['punctuation inside one token', (chars: number) => `a${'-'.repeat(chars - 2)}a`],
    ['spaces inside the query', (chars: number) => `a${' '.repeat(chars - 2)}a`],
    [
      'punctuation around one token',
      (chars: number) => `${'"'.repeat(chars / 2)}a${'.'.repeat(chars / 2)}`,
    ],
    [
      'characters outside the Basic Multilingual Plane around one token',
      (chars: number) => `${'😀'.repeat(chars / 4)}a${'😀'.repeat(chars / 4)}`,
    ],
    ['one long line ending in a break', (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`],
    ['breaks throughout', (chars: number) => `a${'  \r\n'.repeat(chars / 4)}x`],
    ['a long digit run', (chars: number) => `B${'1'.repeat(chars - 1)}`],
  ])(
    'grows linearly on %s, doubling from 5,000 to 320,000 characters',
    (_shape, build) => {
      expectLinearCpuTime(codeToken, build, 32);
    },
    0,
  );
});

/**
 * A slice of acs/acs5 2024 whose labels and concepts spell a word of each query in another form.
 * Labels and concepts are the published ones, and the rows a query should not rank first are
 * listed before the ones it should.
 */
const acsWordFormsJson = {
  variables: Object.fromEntries(
    (
      [
        [
          'B16003_004E',
          'Estimate!!Total:!!5 to 17 years:!!Speak Spanish',
          'Age by Language Spoken at Home for the Population 5 Years and Over in Limited English Speaking Households',
        ],
        [
          'C16002_004E',
          'Estimate!!Total:!!Spanish:!!Limited English speaking household',
          'Household Language by Household Limited English Speaking Status',
        ],
        [
          'B17023_004E',
          'Estimate!!Total:!!Income in the past 12 months below poverty level:!!Married-couple family:!!No own child of the householder',
          'Poverty Status in the Past 12 Months of Families by Household Type by Number of Own Children Under 18 Years',
        ],
        [
          'B17023_001E',
          'Estimate!!Total:',
          'Poverty Status in the Past 12 Months of Families by Household Type by Number of Own Children Under 18 Years',
        ],
        ['B25102_001E', 'Estimate!!Total:', 'Mortgage Status by Real Estate Taxes Paid'],
        [
          'B25090_001E',
          'Estimate!!Aggregate real estate taxes paid (dollars):',
          'Mortgage Status by Aggregate Real Estate Taxes Paid (Dollars)',
        ],
        [
          'C15010_001E',
          'Estimate!!Total:',
          "Field of Bachelor's Degree for First Major for the Population 25 Years and Over",
        ],
        [
          'B15003_023E',
          "Estimate!!Total:!!Master's degree",
          'Educational Attainment for the Population 25 Years and Over',
        ],
        [
          'B15003_022E',
          "Estimate!!Total:!!Bachelor's degree",
          'Educational Attainment for the Population 25 Years and Over',
        ],
        ['B25077_001E', 'Estimate!!Median value (dollars)', 'Median Value (Dollars)'],
        [
          'B25083_001E',
          'Estimate!!Median value (dollars)',
          'Median Value (Dollars) for Mobile Homes',
        ],
        [
          'B10001_002E',
          'Estimate!!Total:!!Grandchildren under 6 years',
          'Grandchildren Under 18 Years Living With a Grandparent Householder by Age of Grandchild',
        ],
        [
          'B09019_018E',
          'Estimate!!Total:!!In households:!!Grandchild',
          'Household Type (Including Living Alone) by Relationship',
        ],
      ] as const
    ).map(([code, label, concept]) => [
      code,
      { label, concept, predicateType: 'int', group: code.split('_')[0] },
    ]),
  ),
};

describe('VariableCacheService.searchVariables — singular, plural, and possessive forms (#147)', () => {
  beforeEach(() => serve({ '/data/2024/acs/acs5/variables.json': acsWordFormsJson }));

  it('returns the same variables for "households" and "household", led by the form typed', async () => {
    // C16002's label says "household", B16003's concept "Households".
    expect(await codesFor('limited English speaking household Spanish')).toEqual([
      'C16002_004E',
      'C16002_004M',
      'B16003_004E',
      'B16003_004M',
    ]);
    expect(await codesFor('limited English speaking households Spanish')).toEqual([
      'B16003_004E',
      'B16003_004M',
      'C16002_004E',
      'C16002_004M',
    ]);
  });

  it('leads "child poverty" with the row labelled "child", and "children poverty" with the table total', async () => {
    // B17023_004E's label says "child" and the table's concept "Children".
    expect(await codesFor('child poverty')).toEqual([
      'B17023_004E',
      'B17023_004M',
      'B17023_001E',
      'B17023_001M',
    ]);
    expect(await codesFor('children poverty')).toEqual([
      'B17023_001E',
      'B17023_001M',
      'B17023_004E',
      'B17023_004M',
    ]);
  });

  it('matches every word of "real estate tax", as of "real estate taxes"', async () => {
    for (const query of ['real estate tax', 'real estate taxes']) {
      const result = await acs(query);
      expect(result.variables.map((v) => v.code)).toEqual([
        'B25090_001E',
        'B25090_001M',
        'B25102_001E',
        'B25102_001M',
      ]);
      expect(result).toMatchObject({ matchedTermCount: 3, termCount: 3 });
    }
  });

  it('places "bachelors degree" and "masters degree" where their possessive forms go', async () => {
    const bachelor = ['B15003_022E', 'B15003_022M', 'C15010_001E', 'C15010_001M'];

    expect(await codesFor("bachelor's degree")).toEqual(bachelor);
    expect(await codesFor('bachelors degree')).toEqual(bachelor);
    expect(await codesFor("master's degree")).toEqual(['B15003_023E', 'B15003_023M']);
    expect(await codesFor('masters degree')).toEqual(['B15003_023E', 'B15003_023M']);
  });

  it('matches every word of "median home value" in the mobile homes table alone', async () => {
    const result = await acs('median home value');

    expect(result.variables.map((v) => v.code)).toEqual(['B25083_001E', 'B25083_001M']);
    expect(result).toMatchObject({ totalMatches: 2, matchedTermCount: 3, termCount: 3 });
  });

  it('returns the same variables for "grandchild" and "grandchildren", led by the form typed', async () => {
    // B09019_018E is labelled "Grandchild"; B10001's label and concept also say "Grandchildren".
    expect(await codesFor('grandchild')).toEqual([
      'B09019_018E',
      'B09019_018M',
      'B10001_002E',
      'B10001_002M',
    ]);
    expect(await codesFor('grandchildren')).toEqual([
      'B10001_002E',
      'B10001_002M',
      'B09019_018E',
      'B09019_018M',
    ]);
  });

  it('counts a word typed in two forms once', async () => {
    const result = await acs('grandchild grandchildren');

    expect(result).toMatchObject({ termCount: 1, matchedTermCount: 1, totalMatches: 4 });
  });
});

// ---------------------------------------------------------------------------------------------
// A dictionary that gives no variable a concept of its own
// ---------------------------------------------------------------------------------------------

/**
 * The pep/charv 2023 slice that answers "race": HISP and POPGROUP each carry their own table's
 * concept, and POP only the concept joined across its three tables, which search drops.
 */
const PEP_2023_ALLDATA =
  'Vintage 2023 Annual Resident Population Estimates by Age, Sex, Race, and Hispanic Origin: April 1, 2020 to July 1, 2023';
const pepCharv2023Json = {
  variables: {
    POP: {
      label: 'Population Estimate',
      concept: `${PEP_2023_ALLDATA};Vintage 2023 Annual Resident Population Estimates by Selected Age Groups and Sex: April 1, 2020 to July 1, 2023`,
      predicateType: 'int',
      group: 'PEP_ALLDATA,PEP_AGESEX',
    },
    POPGROUP: {
      label: 'Population Group',
      concept: PEP_2023_ALLDATA,
      predicateType: 'string',
      group: 'PEP_ALLDATA',
    },
    HISP: {
      label: 'Hispanic Origin Code',
      concept: PEP_2023_ALLDATA,
      predicateType: 'string',
      group: 'PEP_ALLDATA',
    },
  },
};

/** Concepts on shared columns only, as `ecnbasic` 2012 and `nonemp` 2012 publish them. */
const sharedConceptsOnlyJson = {
  variables: {
    RCPTOT: {
      label: 'Sales, value of shipments, or revenue ($1,000)',
      concept: 'Construction: Geographic Area Series;Manufacturing: Geographic Area Series',
      predicateType: 'int',
      group: 'EC1223A1,EC1231A1',
    },
    ESTAB: { label: 'Number of establishments', predicateType: 'int', group: 'N/A' },
  },
};

describe('VariableCacheService.searchVariables — a dictionary that gives no variable a concept of its own', () => {
  const search = (query: string, dataset: string, year: number) =>
    service.searchVariables({ query, dataset, year, limit: 20 }, createMockContext());

  it.each([
    ['pep/charv', 2025, 2023],
    ['ecnbasic', 2012, 2017],
    // The nearest vintage measured to carry concepts, on either side.
    ['nonemp', 2012, 2007],
    ['nonemp', 2016, 2024],
    ['nonemp', 2023, 2024],
  ])('marks %s %i as labels only, naming %i', async (dataset, year, conceptYear) => {
    serve({ [`/data/${year}/${dataset}/variables.json`]: pepCharv2025Json });

    expect((await search('population', dataset, year)).labelsOnly).toEqual({ conceptYear });
  });

  it('marks a dictionary whose concepts sit only on shared columns as labels only', async () => {
    serve({ '/data/2012/ecnbasic/variables.json': sharedConceptsOnlyJson });

    const result = await search('construction', 'ecnbasic', 2012);

    expect(result).toMatchObject({ totalMatches: 0, labelsOnly: { conceptYear: 2017 } });
  });

  it('names no vintage where none was measured to carry concepts', async () => {
    serve({ '/data/2023/cbp/variables.json': pepCharv2025Json });

    expect((await search('population', 'cbp', 2023)).labelsOnly).toEqual({});
  });

  it('marks a zero-match search too, reading only variables.json', async () => {
    serve({ '/data/2025/pep/charv/variables.json': pepCharv2025Json });

    const result = await search('race', 'pep/charv', 2025);

    expect(result).toMatchObject({ totalMatches: 0, labelsOnly: { conceptYear: 2023 } });
    expect(requestedUrls).toEqual(['https://api.census.gov/data/2025/pep/charv/variables.json']);
  });

  it('leaves a dictionary with a concept of its own unmarked, finding "race" through it', async () => {
    serve({ '/data/2023/pep/charv/variables.json': pepCharv2023Json });

    const result = await search('race', 'pep/charv', 2023);

    expect(result.variables.map((v) => v.code)).toEqual(['HISP', 'POPGROUP']);
    expect(result).not.toHaveProperty('labelsOnly');
  });

  it('records only vintages the dataset lists', () => {
    for (const [dataset, years] of Object.entries(CONCEPT_VINTAGES)) {
      expect(DATASET_AVAILABLE_YEARS[dataset], dataset).toEqual(expect.arrayContaining([...years]));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// #88 — a table requested whole
// ---------------------------------------------------------------------------------------------

describe('VariableCacheService.resolveGroup (#88)', () => {
  /**
   * A slice of acs/acs5 2024 variables.json in the file's own unsorted order. `GEO_ID` is filed
   * under every table, `NAME` is its attribute, and `B01001A` shares `B01001` as a prefix only.
   * The M codes are absent, as the file leaves them out; each is an attribute of its estimate.
   */
  const acsGroupsJson = {
    variables: {
      B01001_002E: {
        label: 'Estimate!!Total:!!Male:',
        concept: 'Sex by Age',
        predicateType: 'int',
        group: 'B01001',
        attributes: 'B01001_002EA,B01001_002M,B01001_002MA',
      },
      GEO_ID: {
        label: 'Geography',
        predicateType: 'string',
        group: 'B19013,B01001,B01001A',
        attributes: 'NAME',
      },
      B01001A_001E: {
        label: 'Estimate!!Total:',
        concept: 'Sex by Age (White Alone)',
        predicateType: 'int',
        group: 'B01001A',
        attributes: 'B01001A_001EA,B01001A_001M,B01001A_001MA',
      },
      B01001_001E: {
        label: 'Estimate!!Total:',
        concept: 'Sex by Age',
        predicateType: 'int',
        group: 'B01001',
        attributes: 'B01001_001EA,B01001_001M,B01001_001MA',
      },
      STATE: { label: 'Geography', predicateType: 'string', group: 'N/A' },
      for: { label: 'Census API FIPS', group: 'N/A' },
    },
  };

  const notHeld = () =>
    new Response(TOMCAT_404, { status: 404, headers: { 'content-type': 'text/html' } });

  const resolve = (id: string, dataset = 'acs/acs5', year = 2024) =>
    service.resolveGroup(id, dataset, year, createMockContext());

  it('lays the table out in line order, each column followed by its attributes', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsGroupsJson });

    await expect(resolve('B01001')).resolves.toEqual({
      id: 'B01001',
      columns: [
        'B01001_001E',
        'B01001_001EA',
        'B01001_001M',
        'B01001_001MA',
        'B01001_002E',
        'B01001_002EA',
        'B01001_002M',
        'B01001_002MA',
        'GEO_ID',
        'NAME',
      ],
    });
  });

  it('matches the ID regardless of case and space, and returns the dataset spelling', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': acsGroupsJson });

    await expect(resolve('  b01001a ')).resolves.toEqual({
      id: 'B01001A',
      columns: ['B01001A_001E', 'B01001A_001EA', 'B01001A_001M', 'B01001A_001MA', 'GEO_ID', 'NAME'],
    });
    // A second lookup reads the cached variables.json.
    await resolve('B01001');
    expect(requestedUrls).toHaveLength(1);
  });

  /** api.census.gov `group(CP03)` lays each 2019 line's significance column beside it. */
  it('places a comparison-profile significance column after the line it annotates', async () => {
    serve({
      '/data/2024/acs/acs5/cprofile/variables.json': {
        variables: {
          CP03_2024_001E: {
            label: 'Estimate!!2024',
            predicateType: 'int',
            group: 'CP03',
            attributes: 'CP03_2024_001EA',
          },
          CP03_2019_001E: {
            label: 'Estimate!!2019',
            predicateType: 'int',
            group: 'CP03',
            attributes: 'CP03_2019_001EA,CP03_2024to2019_001SS',
          },
          GEO_ID: {
            label: 'Geography',
            predicateType: 'string',
            group: 'CP03',
            attributes: 'NAME',
          },
        },
      },
    });

    await expect(resolve('cp03', 'acs/acs5/cprofile')).resolves.toEqual({
      id: 'CP03',
      columns: [
        'CP03_2019_001E',
        'CP03_2019_001EA',
        'CP03_2024to2019_001SS',
        'CP03_2024_001E',
        'CP03_2024_001EA',
        'GEO_ID',
        'NAME',
      ],
    });
  });

  it('names the sibling dataset that publishes a table the dataset does not', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsGroupsJson,
      '/data/2024/acs/acs5/subject/groups/S1701.json': { variables: {} },
    });

    const error = (await resolve('s1701').catch((e: unknown) => e)) as McpError;

    expect(error).toBeInstanceOf(McpErrorClass);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe('Table S1701 not found in acs/acs5 (2024).');
    expect(error.data).toMatchObject({
      reason: 'variable_not_found',
      group: 'S1701',
      recovery: { hint: 'S1701 is in acs/acs5/subject — query that dataset instead.' },
    });
    expect(error.literals).toEqual(['acs/acs5/subject']);
    expect(requestedUrls.map((url) => new URL(url).pathname)).toEqual([
      '/data/2024/acs/acs5/variables.json',
      '/data/2024/acs/acs5/subject/groups/S1701.json',
    ]);
  });

  it.each([
    ['an unknown table', 'B99999', ['/data/2024/acs/acs1/groups/B99999.json']],
    ['the table-less N/A', 'n/a', []],
    ['an ID holding a character no table ID holds', 'B01001-x', []],
  ])('fails %s as variable_not_found, pointing at search', async (_label, id, probes) => {
    serve({
      '/data/2024/acs/acs5/variables.json': acsGroupsJson,
      '/data/2024/acs/acs1/groups/B99999.json': notHeld(),
    });

    const error = (await resolve(id).catch((e: unknown) => e)) as McpError;

    expect(error.data).toMatchObject({
      reason: 'variable_not_found',
      group: id.toUpperCase(),
      recovery: {
        hint: "Call census_search_variables with words from the table's subject: a table ID is the part of a variable code before its underscore (B01001 for B01001_001E).",
      },
    });
    expect(requestedUrls.map((url) => new URL(url).pathname).slice(1)).toEqual(probes);
  });
});

/**
 * A code column — a geography, category, or identifier code — reads as the text the dataset writes,
 * so `pep/charv` `AGE` "0100" keeps the zero that `Number` drops. The declared type alone cannot
 * tell one apart (#29: `B25035_001E` is typed `string` and holds years), so the rule reads the type,
 * the table, and on ACS the shape of the code. Entries are the published ones.
 */
describe('isCodeColumn (#141)', () => {
  it.each([
    ['pep/charv', 'AGE', { predicateType: 'string', group: 'PEP_SYASEX,PEP_AGESEX,PEP_ALLDATA' }],
    ['pep/charv', 'YEAR', { predicateType: 'string', group: 'N/A' }],
    ['pep/charv', 'STATE', { group: 'N/A' }],
    ['cbp', 'EMPSZES', { predicateType: 'string', group: 'CB2300CBP' }],
    ['cbp', 'NAICS2017', { predicateType: 'string', group: 'CB2300CBP' }],
    ['cbp', 'GEO_ID_F', { predicateType: 'string', group: 'N/A' }],
    ['nonemp', 'NESTAB_F', { predicateType: 'string', group: 'N/A' }],
    ['nonemp', 'NAME', { group: 'N/A' }],
    ['acs/acs5', 'STATE', { group: 'N/A' }],
    ['acs/acs5', 'COUNTY', { group: 'N/A' }],
    ['acs/acs1', 'CD115', { predicateType: 'string', group: 'N/A' }],
    ['acs/acs5', 'GEO_ID', { predicateType: 'string', group: 'B01001,B19013' }],
    // A table holds it, so the table alone cannot exclude it — only its shape does.
    ['acs/acs1/spp', 'POPGROUP', { predicateType: 'string', group: 'S0201' }],
    ['geoinfo', 'STATENS', { predicateType: 'string', group: 'N/A' }],
    // Per-variable records and some fixtures write the missing type as null.
    ['geoinfo', 'ZCTA', { predicateType: null, group: 'N/A' }],
    ['dec/pl', 'VTD', { group: 'N/A' }],
    // The table-line shape is read on ACS alone; elsewhere the type and table decide.
    ['nonemp', 'NAICS2017_2', { predicateType: 'string', group: 'N/A' }],
  ])('reads %s %s as a code column', (dataset, code, entry) => {
    expect(isCodeColumn(code, entry, dataset)).toBe(true);
  });

  it.each([
    ['pep/charv', 'POP', { predicateType: 'int', group: 'N/A' }],
    ['pep/charv', 'MEDAGE', { predicateType: 'float', group: 'N/A' }],
    ['cbp', 'ESTAB', { predicateType: 'int', group: 'CB2300CBP' }],
    ['cbp', 'INDLEVEL', { predicateType: 'int', group: 'N/A' }],
    ['geoinfo', 'AREALAND_SQMI', { predicateType: 'float', group: 'GEOINFO' }],
    ['geoinfo', 'INTPTLAT', { predicateType: 'float', group: 'GEOINFO' }],
    // No published type, but a table holds it: the total population of dec/pl 2010.
    ['dec/pl', 'P001001', { group: 'P1' }],
    ['acs/acs5', 'B00001_001E', { group: 'B00001' }],
    // ACS table lines the dataset types `string` that hold numbers, in every line form.
    ['acs/acs5', 'B25035_001E', { predicateType: 'string', group: 'B25035' }],
    ['acs/acs1/spp', 'S0201_001E', { predicateType: 'string', group: 'S0201' }],
    ['acs/acs1/profile', 'DP02PR_0015PE', { predicateType: 'string', group: 'DP02PR' }],
    ['acs/acs5', 'B01001A_001E', { predicateType: 'string', group: 'B01001A' }],
    ['acs/acs5/subject', 'S0101_C01_001E', { predicateType: 'string', group: 'S0101' }],
    ['acs/acs5/cprofile', 'CP03_2024_062E', { predicateType: 'string', group: 'CP03' }],
    ['acs/acs5/cprofile', 'CP03_2024to2019_062SS', { predicateType: 'string', group: 'CP03' }],
    ['acs/acsse', 'K200101_001E', { predicateType: 'string', group: 'K200101' }],
  ])('reads %s %s as a measure', (dataset, code, entry) => {
    expect(isCodeColumn(code, entry, dataset)).toBe(false);
  });

  /**
   * The flag is set from the raw entry, so a column published with no type still reads as `string`
   * where the variable is described (census_get_variable's predicate_type), whichever way it goes.
   */
  it('marks the code columns of a dataset and leaves its predicate types as published', async () => {
    queue({
      variables: {
        AGE: {
          label: 'Age Group Code',
          required: 'default displayed',
          predicateType: 'string',
          group: 'PEP_ALLDATA',
        },
        POP: { label: 'Population Estimate', predicateType: 'int', group: 'PEP_ALLDATA' },
        STATE: { label: 'State', group: 'N/A' },
      },
    });
    const found = await service.lookupVariables(
      ['AGE', 'POP', 'STATE'],
      'pep/charv',
      2023,
      createMockContext(),
    );

    expect(found.get('AGE')?.codeColumn).toBe(true);
    expect(found.get('STATE')?.codeColumn).toBe(true);
    expect(found.get('POP')?.codeColumn).toBeUndefined();
    expect(found.get('STATE')?.predicateType).toBe('string');

    queue({
      variables: {
        P001001: { label: 'Total', concept: 'RACE', group: 'P1' },
        STATE: { label: 'State', group: 'N/A' },
      },
    });
    const pl = await service.lookupVariables(
      ['P001001', 'STATE'],
      'dec/pl',
      2010,
      createMockContext(),
    );

    expect(pl.get('P001001')?.codeColumn).toBeUndefined();
    expect(pl.get('P001001')?.predicateType).toBe('string');
    expect(pl.get('STATE')?.codeColumn).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// #148 — a share of two variables: which columns it reads, and how its parts relate
// ---------------------------------------------------------------------------------------------

describe('VariableCacheService.relateShareParts (#148)', () => {
  /** Detailed-table lines as acs/acs5 2024 labels them, in the file's own unsorted order. */
  const line = (label: string, group: string, concept = group) => ({
    label,
    concept,
    predicateType: 'int',
    group,
  });
  const detailedJson = {
    variables: {
      B28002_013E: line('Estimate!!Total:!!No Internet access', 'B28002'),
      B28002_001E: line('Estimate!!Total:', 'B28002'),
      B28002_002E: line('Estimate!!Total:!!With an Internet subscription', 'B28002'),
      B28002_004E: line(
        'Estimate!!Total:!!With an Internet subscription!!Broadband of any type',
        'B28002',
      ),
      B11001_001E: line('Estimate!!Total:', 'B11001'),
      C16002_001E: line('Estimate!!Total:', 'C16002'),
      C16002_004E: line('Estimate!!Total:!!Spanish:!!Limited English speaking household', 'C16002'),
      B25070_011E: line('Estimate!!Total:!!Not computed', 'B25070'),
      B25070_001E: line('Estimate!!Total:', 'B25070'),
      B25070_010E: line('Estimate!!Total:!!50.0 percent or more', 'B25070'),
      B25072_001E: line('Estimate!!Total:', 'B25072'),
      B25072_002E: line('Estimate!!Total:!!Householder 15 to 24 years:', 'B25072'),
      B25072_007E: line(
        'Estimate!!Total:!!Householder 15 to 24 years:!!35.0 percent or more',
        'B25072',
      ),
      B25072_008E: line('Estimate!!Total:!!Householder 15 to 24 years:!!Not computed', 'B25072'),
      B25072_015E: line('Estimate!!Total:!!Householder 25 to 34 years:!!Not computed', 'B25072'),
      B25072_009E: line('Estimate!!Total:!!Householder 25 to 34 years:', 'B25072'),
      GEO_ID: { label: 'Geography', predicateType: 'string', group: 'B28002,B25070,B25072' },
      STATE: { label: 'Geography', predicateType: 'string', group: 'N/A' },
    },
  };

  const relate = (numerator: string, denominator: string, dataset = 'acs/acs5', year = 2024) =>
    service.relateShareParts(numerator, denominator, dataset, year, createMockContext());

  beforeEach(() => {
    serve({
      '/data/2024/acs/acs5/variables.json': detailedJson,
      // An older vintage writes the same paths without the colons.
      '/data/2014/acs/acs5/variables.json': {
        variables: {
          B28002_001E: line('Estimate!!Total', 'B28002'),
          B28002_013E: line('Estimate!!Total!!No Internet access', 'B28002'),
        },
      },
      // Profile and subject paths look nested but lay out a table rather than nest its lines.
      '/data/2024/acs/acs5/subject/variables.json': {
        variables: {
          S2801_C01_001E: line('Estimate!!Total!!Total households', 'S2801'),
          S2801_C01_019E: line(
            'Estimate!!Total!!Total households!!TYPE OF INTERNET SUBSCRIPTIONS!!Without an Internet subscription',
            'S2801',
          ),
        },
      },
      '/data/2024/acs/acs5/profile/variables.json': {
        variables: {
          DP04_0001E: line('Estimate!!HOUSING OCCUPANCY!!Total housing units', 'DP04'),
          DP04_0003E: line(
            'Estimate!!HOUSING OCCUPANCY!!Total housing units!!Vacant housing units',
            'DP04',
          ),
        },
      },
    });
  });

  it.each([
    ['a line under its total', 'B28002_013E', 'B28002_001E'],
    ['a line two levels under its total', 'B28002_004E', 'B28002_001E'],
    ['a line under its parent', 'B28002_004E', 'B28002_002E'],
    ['a collapsed (C) table', 'C16002_004E', 'C16002_001E'],
    ['the same line', 'B28002_013E', 'B28002_013E'],
  ])('reads %s as nested', async (_name, numerator, denominator) => {
    await expect(relate(numerator, denominator)).resolves.toMatchObject({ nested: true });
  });

  it.each([
    ['a sibling', 'B28002_013E', 'B28002_002E'],
    ['the total over its line', 'B28002_001E', 'B28002_013E'],
    ['another table', 'B28002_013E', 'B11001_001E'],
    ['a code the dataset does not list', 'B28002_013E', 'B99999_001E'],
    ['a geography column', 'B28002_013E', 'STATE'],
  ])('reads %s as not nested', async (_name, numerator, denominator) => {
    await expect(relate(numerator, denominator)).resolves.toEqual({
      nested: false,
      notComputed: [],
    });
  });

  it('reads the colonless paths of an older vintage the same way', async () => {
    await expect(relate('B28002_013E', 'B28002_001E', 'acs/acs5', 2014)).resolves.toMatchObject({
      nested: true,
    });
  });

  it.each([
    ['acs/acs5/subject', 'S2801_C01_019E', 'S2801_C01_001E'],
    ['acs/acs5/profile', 'DP04_0003E', 'DP04_0001E'],
  ])('never nests %s lines, whose paths are layout', async (dataset, numerator, denominator) => {
    await expect(relate(numerator, denominator, dataset)).resolves.toEqual({
      nested: false,
      notComputed: [],
    });
  });

  it('names the "Not computed" line under a total', async () => {
    await expect(relate('B25070_010E', 'B25070_001E')).resolves.toEqual({
      nested: true,
      notComputed: ['B25070_011E'],
    });
  });

  it('names only the "Not computed" line under the denominator, not those beside it', async () => {
    await expect(relate('B25072_007E', 'B25072_002E')).resolves.toEqual({
      nested: true,
      notComputed: ['B25072_008E'],
    });
    await expect(relate('B25072_007E', 'B25072_001E')).resolves.toEqual({
      nested: true,
      notComputed: ['B25072_008E', 'B25072_015E'],
    });
  });

  it('names a "Not computed" line under the denominator even beside a numerator in another table', async () => {
    await expect(relate('B11001_001E', 'B25070_001E')).resolves.toEqual({
      nested: false,
      notComputed: ['B25070_011E'],
    });
  });

  it('reads the cached variables.json, sending one request for every lookup', async () => {
    await relate('B28002_013E', 'B28002_001E');
    await relate('B25070_010E', 'B25070_001E');
    expect(requestedUrls).toHaveLength(1);
  });
});

/**
 * #142: the estimates whose annotation column says whether they stand for an open-ended interval.
 * Labels and concepts as api.census.gov publishes them (2024 unless noted).
 */
describe('annotationColumnsFor (#142)', () => {
  const variable = (
    code: string,
    label: string,
    concept?: string,
    annotated = true,
  ): [string, CensusVariable] => [
    code,
    {
      code,
      label,
      predicateType: 'int',
      group: code.split('_')[0] ?? '',
      ...(concept !== undefined && { concept }),
      ...(annotated && { annotationAttribute: `${code}A` }),
    },
  ];

  it.each([
    variable('B25077_001E', 'Estimate!!Median value (dollars)', 'Median Value (Dollars)'),
    variable('B25078_001E', 'Estimate!!Upper value quartile (dollars)', 'Upper Value Quartile'),
    variable('B25035_001E', 'Estimate!!Median year structure built', 'MEDIAN YEAR STRUCTURE BUILT'),
    variable(
      'B25071_001E',
      'Estimate!!Median gross rent as a percentage of household income',
      'Median Gross Rent as a Percentage of Household Income in the Past 12 Months (Dollars)',
    ),
    variable(
      'B19013_001E',
      'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
    ),
    variable(
      'B19080_001E',
      'Estimate!!Quintile Upper Limits:!!Lowest Quintile',
      'Household Income Quintile Upper Limits',
    ),
    // A detailed table's concept names the statistic its every line is.
    variable(
      'B19080_005E',
      'Estimate!!Lower Limit of Top 5 Percent',
      'Household Income Quintile Upper Limits',
    ),
    // A housing table's percent column repeats the median on a median row (live: "4,000+").
    variable(
      'S2503_C04_024E',
      'Estimate!!Percent owner-occupied housing units!!Occupied housing units!!MONTHLY HOUSING COSTS!!Median (dollars)',
      'Financial Characteristics',
    ),
    variable(
      'S2507_C02_032E',
      'Estimate!!Percent owner-occupied housing units without a mortgage!!Owner-occupied housing units without a mortgage!!MONTHLY HOUSING COSTS!!Median (dollars)',
      'Financial Characteristics for Housing Units Without a Mortgage',
    ),
    variable(
      'CP04_2024_089E',
      '2020-2024 Estimates!!VALUE!!Owner-occupied units!!Median (dollars)',
      'Comparative Housing Characteristics',
    ),
    variable(
      'S1903_C03_001E',
      'Estimate!!Median income (dollars)!!HOUSEHOLD INCOME BY RACE AND HISPANIC OR LATINO ORIGIN OF HOUSEHOLDER!!Households',
      'Median Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
    ),
    variable(
      'S1903_C02_001E',
      'Median income (dollars)!!Estimate!!Households',
      'MEDIAN INCOME IN THE PAST 12 MONTHS (IN 2010 INFLATION-ADJUSTED DOLLARS)',
    ),
    variable(
      'DP04_0089E',
      'Estimate!!VALUE!!Owner-occupied units!!Median (dollars)',
      'Selected Housing Characteristics',
    ),
    variable(
      'CP03_2024_062E',
      '2020-2024 Estimates!!INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)',
      'Comparative Economic Characteristics',
    ),
    variable(
      'S0201_214E',
      'Estimate!!INCOME IN THE PAST 12 MONTHS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Households!!Median household income (dollars)',
      'Selected Population Profile in the United States',
    ),
    variable(
      'K201902_001E',
      'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
    ),
  ])('checks %s', (code, entry) => {
    expect(annotationColumnsFor([code], new Map([[code, entry]]))).toEqual({ [code]: `${code}A` });
  });

  it.each([
    ['a count', variable('B01003_001E', 'Estimate!!Total', 'Total Population')],
    // A subject table's concept spans its count columns.
    [
      'a subject count under a median concept',
      variable(
        'S1903_C01_001E',
        'Estimate!!Number!!HOUSEHOLD INCOME BY RACE AND HISPANIC OR LATINO ORIGIN OF HOUSEHOLDER!!Households',
        'Median Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      ),
    ],
    [
      'a profile count under a profile concept',
      variable(
        'DP03_0062E',
        'Number!!Estimate!!INCOME AND BENEFITS (IN 2009 INFLATION-ADJUSTED DOLLARS)!!Total households!!$200,000 or more',
        'Selected Economic Characteristics: 2005-2009',
      ),
    ],
    [
      'an aggregate',
      variable('B19025_001E', 'Estimate!!Aggregate household income', 'Aggregate Household Income'),
    ],
    [
      'a word that only contains "median"',
      variable('B99999_001E', 'Estimate!!Intermedianate line', 'Test'),
    ],
    [
      'a median with no annotation column published',
      variable('B25077_001E', 'Estimate!!Median value (dollars)', 'Median Value (Dollars)', false),
    ],
    // Statistics whose annotation cells are "(X)" or empty at every ZCTA (acs/acs5 2024).
    [
      'a quintile mean',
      variable(
        'B19081_001E',
        'Estimate!!Quintile Means:!!Lowest Quintile',
        'Mean Household Income of Quintiles',
      ),
    ],
    [
      'the mean of the top 5 percent',
      variable('B19081_006E', 'Estimate!!Top 5 Percent', 'Mean Household Income of Quintiles'),
    ],
    [
      'a quintile share',
      variable(
        'B19082_001E',
        'Estimate!!Quintile Share of Aggregate Income:!!Lowest Quintile',
        'Shares of Aggregate Household Income by Quintile',
      ),
    ],
    [
      "a profile median's percent column",
      variable(
        'DP03_0062PE',
        'Percent!!INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)',
        'Selected Economic Characteristics',
      ),
    ],
    [
      "a subject median's percent column",
      variable(
        'S1501_C02_059E',
        'Estimate!!Percent!!MEDIAN EARNINGS IN THE PAST 12 MONTHS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Population 25 years and over with earnings',
        'Educational Attainment',
      ),
    ],
    [
      "a subject median's percent column for a group",
      variable(
        'S2201_C04_034E',
        'Estimate!!Percent households receiving food stamps/SNAP!!Households!!HOUSEHOLD INCOME IN THE PAST 12 MONTHS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Median income (dollars)',
        'Food Stamps/Supplemental Nutrition Assistance Program (SNAP)',
      ),
    ],
    [
      'an allocation rate under a median',
      variable(
        'S2002_C01_069E',
        'Estimate!!Total!!Median earnings (dollars)!!PERCENT ALLOCATED!!Race',
        "Median Earnings in the Past 12 Months (in 2024 Inflation-Adjusted Dollars) of Workers by Sex and Women's Earnings as a Percentage of Men's Earning by Selected Characteristics",
      ),
    ],
    [
      'an imputation rate under a median, as older vintages label it',
      variable(
        'S2002_C01_069E',
        'Median earnings (dollars)!!Total!!Estimate!!PERCENT IMPUTED!!Race',
        "Median Earnings in the Past 12 Months (in 2010 Inflation-Adjusted Dollars) of Workers by Sex and Women's Earnings as a Percentage of Men's Earning by Selected Characteristics",
      ),
    ],
    [
      'a median of coefficients of variation',
      variable(
        'S9801_C05_002E',
        'Estimate!!Median coefficient of variation across tracts!!All persons',
        'Quality Standards Metrics',
      ),
    ],
  ])('leaves out %s', (_name, [code, entry]) => {
    expect(annotationColumnsFor([code], new Map([[code, entry]]))).toEqual({});
  });

  it('leaves out a code with no entry, and keeps the order given', () => {
    const metadata = new Map([
      variable('B25078_001E', 'Estimate!!Upper value quartile (dollars)'),
      variable('B25077_001E', 'Estimate!!Median value (dollars)'),
    ]);
    expect(
      Object.keys(annotationColumnsFor(['B25077_001E', 'B19013_001EA', 'B25078_001E'], metadata)),
    ).toEqual(['B25077_001E', 'B25078_001E']);
  });
});

describe('shareColumnsFor (#148)', () => {
  const variable = (
    code: string,
    extra: Partial<CensusVariable> = {},
  ): [string, CensusVariable] => [code, { code, label: code, predicateType: 'int', ...extra }];

  it("reads both parts' margins on ACS, the denominator first", () => {
    const metadata = new Map([
      variable('B28002_013E', { moeCode: 'B28002_013M' }),
      variable('B28002_001E', { moeCode: 'B28002_001M' }),
    ]);
    expect(shareColumnsFor('B28002_013E', 'B28002_001E', metadata)).toEqual([
      'B28002_001E',
      'B28002_013M',
      'B28002_001M',
    ]);
  });

  it("reads both parts' flag columns on the business datasets", () => {
    const metadata = new Map([
      variable('EMP', { flagAttribute: 'EMP_F' }),
      variable('ESTAB', { flagAttribute: 'ESTAB_F' }),
    ]);
    expect(shareColumnsFor('EMP', 'ESTAB', metadata)).toEqual(['ESTAB', 'EMP_F', 'ESTAB_F']);
  });

  it('reads the denominator alone where neither part publishes a margin or flag', () => {
    const metadata = new Map([variable('P1_003N'), variable('P1_001N')]);
    expect(shareColumnsFor('P1_003N', 'P1_001N', metadata)).toEqual(['P1_001N']);
    // A code the dataset does not list carries none either.
    expect(shareColumnsFor('B99999_001E', 'B99999_002E', new Map())).toEqual(['B99999_002E']);
  });

  it('reads one column once when both parts are the same code', () => {
    const metadata = new Map([variable('B28002_001E', { moeCode: 'B28002_001M' })]);
    expect(shareColumnsFor('B28002_001E', 'B28002_001E', metadata)).toEqual([
      'B28002_001E',
      'B28002_001M',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// #198 — compact API cache entries and local file-dataset isolation
// ---------------------------------------------------------------------------------------------

describe('VariableCacheService — compact dictionary invariants (characterization, #198)', () => {
  const mixedDictionary = {
    variables: {
      B19013_001E: {
        label: 'Estimate!!Median household income in the past 12 months',
        concept: 'Median Household Income in the Past 12 Months',
        predicateType: 'int',
        group: 'B19013',
        attributes: 'B19013_001EA,B19013_001M,B19013_001MA',
      },
      B25035_001E: {
        label: 'Estimate!!Median year structure built',
        concept: 'Median Year Structure Built',
        predicateType: 'string',
        group: 'B25035',
        attributes: 'B25035_001EA,B25035_001M,B25035_001MA',
      },
      B99191_001E: {
        label: 'Estimate!!Total:',
        concept: 'Allocation of Individuals Income',
        predicateType: 'int',
        group: 'B99191',
        attributes: 'B99191_001EA',
      },
      B01003_001E: {
        label: 'Estimate!!Total',
        concept: 'Total Population',
        predicateType: 'int',
        group: 'B01003',
        attributes: 'B01003_001EA,B01003_001M,B01003_001MA',
      },
      // Explicit M entry published alongside standard attributes must keep its own metadata once.
      B01003_001M: {
        label: 'Margin of Error!!Total (published)',
        concept: 'Total Population',
        predicateType: 'float',
        group: 'B01003',
      },
      // Non-standard attribute order must survive resolveGroup verbatim.
      B01001_001E: {
        label: 'Estimate!!Total:',
        concept: 'Sex by Age',
        predicateType: 'int',
        group: 'B01001',
        attributes: 'B01001_001M,B01001_001EA',
      },
      // Non-standard predicateType round-trips verbatim.
      CUSTOM_DT: {
        label: 'Custom timestamp',
        predicateType: 'datetime',
        group: 'N/A',
      },
      GEO_ID: {
        label: 'Geography',
        predicateType: 'string',
        group: 'B19013,B25035,B99191,B01003,B01001',
        attributes: 'NAME',
      },
    },
  };

  const notHeld = () =>
    new Response(TOMCAT_404, { status: 404, headers: { 'content-type': 'text/html' } });

  it('preserves explicit M entries without duplicating them in lookup, search, paging, or resolveGroup', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': mixedDictionary,
      '/data/2024/acs/acs5/groups.json': { groups: [] },
    });
    const ctx = createMockContext();

    const { variables: found } = await service.getVariablesByCode(
      ['B01003_001E', 'B01003_001M', 'CUSTOM_DT'],
      'acs/acs5',
      2024,
      ctx,
    );
    expect(found[0]).toMatchObject({
      code: 'B01003_001E',
      annotationAttribute: 'B01003_001EA',
      moeCode: 'B01003_001M',
    });
    expect(found[1]).toEqual({
      code: 'B01003_001M',
      label: 'Margin of Error!!Total (published)',
      concept: 'Total Population',
      group: 'B01003',
      predicateType: 'float',
      estimateCode: 'B01003_001E',
      attributeOf: 'B01003_001E',
      attributeType: 'MARGIN_OF_ERROR',
    });
    expect(found[2]).toMatchObject({ code: 'CUSTOM_DT', predicateType: 'datetime' });

    const tableSearch = await service.searchVariables(
      { query: 'B01003', dataset: 'acs/acs5', year: 2024, limit: 10 },
      ctx,
    );
    expect(tableSearch.variables.map((v) => v.code)).toEqual(['B01003_001E', 'B01003_001M']);
    expect(tableSearch.totalMatches).toBe(2);
    expect(tableSearch.codeMatches).toBe(2);

    const exactM = await service.searchVariables(
      { query: 'B01003_001M', dataset: 'acs/acs5', year: 2024, limit: 10 },
      ctx,
    );
    expect(exactM.variables.map((v) => v.code)).toEqual(['B01003_001M']);
    expect(exactM.totalMatches).toBe(1);
    expect(exactM.codeMatches).toBe(1);

    const keyword = await service.searchVariables(
      { query: 'total population', dataset: 'acs/acs5', year: 2024, limit: 10 },
      ctx,
    );
    expect(keyword.variables.map((v) => v.code)).toEqual(['B01003_001E', 'B01003_001M']);
    expect(keyword.totalMatches).toBe(2);

    const group = await service.resolveGroup('B01003', 'acs/acs5', 2024, ctx);
    expect(group.columns).toEqual([
      'B01003_001E',
      'B01003_001EA',
      'B01003_001M',
      'B01003_001MA',
      'GEO_ID',
      'NAME',
    ]);
  });

  it('matches a synthesized M code alone, pages table results cleanly past the end, and keeps string estimate margins typed int', async () => {
    serve({ '/data/2024/acs/acs5/variables.json': mixedDictionary });
    const ctx = createMockContext();

    const exactSynthM = await service.searchVariables(
      { query: 'b19013_001m', dataset: 'acs/acs5', year: 2024, limit: 10 },
      ctx,
    );
    expect(exactSynthM.variables.map((v) => v.code)).toEqual(['B19013_001M']);
    expect(exactSynthM.totalMatches).toBe(1);
    expect(exactSynthM.codeMatches).toBe(1);

    const page0 = await service.searchVariables(
      { query: 'B19013', dataset: 'acs/acs5', year: 2024, limit: 1, offset: 0 },
      ctx,
    );
    const page1 = await service.searchVariables(
      { query: 'B19013', dataset: 'acs/acs5', year: 2024, limit: 1, offset: 1 },
      ctx,
    );
    const pastEnd = await service.searchVariables(
      { query: 'B19013', dataset: 'acs/acs5', year: 2024, limit: 1, offset: 5 },
      ctx,
    );
    expect(page0.variables.map((v) => v.code)).toEqual(['B19013_001E']);
    expect(page1.variables.map((v) => v.code)).toEqual(['B19013_001M']);
    expect(pastEnd.variables).toEqual([]);
    expect([page0.totalMatches, page1.totalMatches, pastEnd.totalMatches]).toEqual([2, 2, 2]);
    expect([page0.codeMatches, page1.codeMatches, pastEnd.codeMatches]).toEqual([2, 2, 2]);

    const yearBuilt = await service.lookupVariables(
      ['B25035_001E', 'B25035_001M'],
      'acs/acs5',
      2024,
      ctx,
    );
    expect(yearBuilt.get('B25035_001E')?.predicateType).toBe('string');
    expect(yearBuilt.get('B25035_001M')).toMatchObject({
      code: 'B25035_001M',
      label: 'Margin of Error!!Median year structure built',
      predicateType: 'int',
      estimateCode: 'B25035_001E',
      attributeOf: 'B25035_001E',
      attributeType: 'MARGIN_OF_ERROR',
    });
  });

  it('recognizes standard EA/MA attributes, rejects unlisted M/MA on EA-only tables, and preserves non-standard attribute order', async () => {
    serve({
      '/data/2024/acs/acs5/variables.json': mixedDictionary,
      '/data/2024/acs/acs5/variables/B19013_001MA.json': {
        name: 'B19013_001MA',
        label: 'Annotation of Margin of Error!!Median household income',
        concept: 'Median Household Income in the Past 12 Months',
        group: 'B19013',
        predicateType: 'string',
        'attribute of': 'B19013_001M',
        'attribute type': 'Annotation',
      },
      '/data/2024/acs/acs5/groups.json': {
        groups: [{ name: 'B19013', 'universe ': 'Households' }],
      },
      '/data/2024/acs/acs1/variables/B99191_001M.json': notHeld(),
      '/data/2024/acs/acs1/variables/B99191_001MA.json': notHeld(),
    });
    const ctx = createMockContext();

    await expect(
      service.searchVariables(
        { query: 'B19013_001EA', dataset: 'acs/acs5', year: 2024, limit: 10 },
        ctx,
      ),
    ).resolves.toMatchObject({
      variables: [],
      codeMiss: { kind: 'attribute', code: 'B19013_001EA' },
    });
    await expect(
      service.searchVariables(
        { query: 'B19013_001MA', dataset: 'acs/acs5', year: 2024, limit: 10 },
        ctx,
      ),
    ).resolves.toMatchObject({
      variables: [],
      codeMiss: { kind: 'attribute', code: 'B19013_001MA' },
    });
    await expect(
      service.searchVariables(
        { query: 'B99191_001EA', dataset: 'acs/acs5', year: 2024, limit: 10 },
        ctx,
      ),
    ).resolves.toMatchObject({
      variables: [],
      codeMiss: { kind: 'attribute', code: 'B99191_001EA' },
    });
    await expect(
      service.searchVariables(
        { query: 'B99191_001M', dataset: 'acs/acs5', year: 2024, limit: 10 },
        ctx,
      ),
    ).resolves.toMatchObject({
      variables: [],
      codeMiss: { kind: 'absent', code: 'B99191_001M' },
    });
    await expect(
      service.searchVariables(
        { query: 'B99191_001MA', dataset: 'acs/acs5', year: 2024, limit: 10 },
        ctx,
      ),
    ).resolves.toMatchObject({
      variables: [],
      codeMiss: { kind: 'absent', code: 'B99191_001MA' },
    });

    const { variables: attrVars } = await service.getVariablesByCode(
      ['b19013_001ma'],
      'acs/acs5',
      2024,
      ctx,
    );
    expect(attrVars[0]).toMatchObject({
      code: 'B19013_001MA',
      attributeOf: 'B19013_001M',
      attributeType: 'ANNOTATION',
      universe: 'Households',
    });

    const nonStandardOrder = await service.resolveGroup('B01001', 'acs/acs5', 2024, ctx);
    expect(nonStandardOrder.columns).toEqual([
      'B01001_001E',
      'B01001_001M',
      'B01001_001EA',
      'GEO_ID',
      'NAME',
    ]);
  });

  it('serves all three local file datasets without upstream requests', async () => {
    const ctx = createMockContext();

    for (const year of [1980, 2001, 2024, 2026]) {
      const found = await service.lookupVariables(['UNITS', 'VALUE_1'], 'bps', year, ctx);
      expect([...found.keys()]).toEqual(['UNITS', 'VALUE_1']);
      expect(await service.supportsUcgid('bps', year, ctx)).toBe(false);
    }
    for (const year of [2010, 2020, 2025]) {
      const search = await service.searchVariables(
        { query: 'population', dataset: 'pep/subcounty', year, limit: 5 },
        ctx,
      );
      expect(search.totalMatches).toBeGreaterThan(0);
    }
    for (const year of [2025, 2026]) {
      const search = await service.searchVariables(
        { query: 'births', dataset: 'pep/components', year, limit: 5 },
        ctx,
      );
      expect(search.totalMatches).toBeGreaterThan(0);
    }
    await expect(service.resolveGroup('B01001', 'bps', 2024, ctx)).rejects.toMatchObject({
      data: { reason: 'variable_not_found' },
    });
    await expect(
      service.checkPredicates({ dataset: 'bps', year: 2024, supplied: ['UNITS'] }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'predicate_not_supported' } });
    expect(requestedUrls).toEqual([]);
  });
});

describe('VariableCacheService — #198 regression tests', () => {
  /**
   * Build an ACS-scale variables.json payload matching acs/acs1 2025 proportions (~37k raw
   * variables across ~1,250 concepts/groups, ~98.7% standard [EA,M,MA] estimates, ~1.3% [EA]-only
   * allocation lines, plus shared GEO_ID -> NAME).
   */
  function buildLargeAcsDictionary(rawCount: number, tableCount: number): RawVariablesJson {
    const variables: RawVariablesJson['variables'] = {};
    const groupNames: string[] = [];
    for (let t = 0; t < tableCount; t++) {
      const prefix = t < 20 ? 'B99' : 'B01';
      groupNames.push(`${prefix}${String(t).padStart(3, '0')}`);
    }
    const perTable = Math.ceil((rawCount - 1) / tableCount);
    let created = 0;
    for (let t = 0; t < tableCount && created < rawCount - 1; t++) {
      const group = groupNames[t] as string;
      const concept = `Median Household Income and Demographic Distribution by Characteristic Group ${String(t).padStart(4, '0')} (in 2025 Inflation-Adjusted Dollars)`;
      const isAllocation = t < 20;
      for (let line = 1; line <= perTable && created < rawCount - 1; line++) {
        const stem = `${group}_${String(line).padStart(3, '0')}`;
        const code = `${stem}E`;
        variables[code] = {
          label: `Estimate!!Total:!!Category ${t % 30}:!!Subcategory ${line} population and housing estimate`,
          concept,
          predicateType: 'int',
          group,
          attributes: isAllocation ? `${stem}EA` : `${stem}EA,${stem}M,${stem}MA`,
        };
        created++;
      }
    }
    variables.GEO_ID = {
      label: 'Geography',
      predicateType: 'string',
      group: groupNames.join(','),
      attributes: 'NAME',
    };
    return { variables };
  }

  it('never evicts downloaded API dictionaries when querying all bps, pep/subcounty, and pep/components years', async () => {
    const ctx = createMockContext();

    // Fill all 24 slots of the downloaded-dictionary LRU (acs/acs5 2024 + 23 nonemp years).
    await service.supportsUcgid('acs/acs5', 2024, ctx);
    const nonempYears = (DATASET_AVAILABLE_YEARS.nonemp ?? []).slice(0, 23);
    for (const year of nonempYears) {
      await service.supportsUcgid('nonemp', year, ctx);
    }
    expect(requestedUrls).toHaveLength(24);

    // Touch every local file-dataset year (47 bps + 3 pep/subcounty + 2 pep/components = 52 queries).
    for (const year of DATASET_AVAILABLE_YEARS.bps ?? []) {
      await service.lookupVariables(['UNITS'], 'bps', year, ctx);
    }
    for (const year of DATASET_AVAILABLE_YEARS['pep/subcounty'] ?? []) {
      await service.lookupVariables(['POPESTIMATE2020'], 'pep/subcounty', year, ctx);
    }
    for (const year of DATASET_AVAILABLE_YEARS['pep/components'] ?? []) {
      await service.lookupVariables(['BIRTHS2025'], 'pep/components', year, ctx);
    }

    // Re-read the oldest entry (acs/acs5 2024) and all 23 nonemp entries: zero refetches.
    await service.supportsUcgid('acs/acs5', 2024, ctx);
    for (const year of nonempYears) {
      await service.supportsUcgid('nonemp', year, ctx);
    }
    expect(requestedUrls).toHaveLength(24);
  });

  it('retains a full 20-vintage acs/acs1-scale history under the 512 MiB cap without refetching on repeat', async () => {
    const payload = buildLargeAcsDictionary(37_000, 1_250);
    const serialized = JSON.stringify(payload);
    const fetchesByUrl = new Map<string, number>();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        const key = String(url);
        fetchesByUrl.set(key, (fetchesByUrl.get(key) ?? 0) + 1);
        requestedUrls.push(key);
        return Promise.resolve(
          new Response(serialized, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }),
    );

    const ctx = createMockContext();
    const years = DATASET_AVAILABLE_YEARS['acs/acs1'] ?? [];
    expect(years).toHaveLength(20);

    // Call 1: loads all 20 vintages.
    for (const year of years) {
      const found = await service.lookupVariables(
        ['B01020_001E', 'B01020_001M', 'B99000_001E', 'B99000_001M'],
        'acs/acs1',
        year,
        ctx,
      );
      expect([...found.keys()]).toEqual(['B01020_001E', 'B01020_001M', 'B99000_001E']);
    }
    expect(requestedUrls).toHaveLength(20);

    // Call 2: repeating every vintage hits cache with 0 upstream requests.
    for (const year of years) {
      await service.lookupVariables(['B01020_001E', 'B01020_001M'], 'acs/acs1', year, ctx);
    }
    expect(requestedUrls).toHaveLength(20);
    expect([...fetchesByUrl.values()].every((count) => count === 1)).toBe(true);
  }, 30_000);

  it('never picks a synthesized M entry as a raw int publication probe', async () => {
    queue({
      variables: {
        B25035_001E: {
          label: 'Estimate!!Median year structure built',
          concept: 'Median Year Structure Built',
          predicateType: 'string',
          group: 'B25035',
          attributes: 'B25035_001EA,B25035_001M,B25035_001MA',
        },
      },
    });

    const probes = await service.findPublicationProbes('acs/acs5', 2024, createMockContext());
    expect(probes).toEqual([]);
  });

  it('preserves older [M, MA, EA] attribute order, PR twinColumns with mixed/explicit margins, and synthesized M in checkPredicates', async () => {
    serve({
      '/data/2010/acs/acs5/subject/variables.json': {
        variables: {
          S0804_C04_068E: {
            label: 'Estimate!!Total!!Means of transportation',
            concept: 'Means of Transportation to Work',
            predicateType: 'int',
            group: 'S0804',
            attributes: 'S0804_C04_068M,S0804_C04_068MA,S0804_C04_068EA',
          },
          GEO_ID: {
            label: 'Geography',
            predicateType: 'string',
            group: 'S0804',
            attributes: 'NAME',
          },
        },
      },
      '/data/2024/acs/acs5/variables.json': {
        variables: {
          B07201PR_022E: {
            label: 'Estimate!!Total:!!Abroad 1 year ago',
            concept: 'Mobility in Puerto Rico',
            predicateType: 'int',
            group: 'B07201PR',
            attributes: 'B07201PR_022EA,B07201PR_022M,B07201PR_022MA',
          },
          B07201_001E: {
            label: 'Estimate!!Total:',
            concept: 'Mobility in the United States',
            predicateType: 'int',
            group: 'B07201',
            attributes: 'B07201_001EA,B07201_001M,B07201_001MA',
          },
          B07201_002E: {
            label: 'Estimate!!Total:!!Explicit M line',
            concept: 'Mobility in the United States',
            predicateType: 'int',
            group: 'B07201',
            attributes: 'B07201_002EA,B07201_002M,B07201_002MA',
          },
          B07201_002M: {
            label: 'Margin of Error!!Total:!!Explicit M line',
            concept: 'Mobility in the United States',
            predicateType: 'int',
            group: 'B07201',
          },
          B07201_003E: {
            label: 'Estimate!!Total:!!No-margin line',
            concept: 'Mobility in the United States',
            predicateType: 'int',
            group: 'B07201',
            attributes: 'B07201_003EA',
          },
          GEO_ID: {
            label: 'Geography',
            predicateType: 'string',
            group: 'B07201,B07201PR',
            attributes: 'NAME',
          },
        },
      },
    });
    const ctx = createMockContext();

    // Older [M, MA, EA] attribute order stays verbatim in resolveGroup and resolves EA/MA attributes.
    const olderGroup = await service.resolveGroup('S0804', 'acs/acs5/subject', 2010, ctx);
    expect(olderGroup.columns).toEqual([
      'GEO_ID',
      'NAME',
      'S0804_C04_068E',
      'S0804_C04_068M',
      'S0804_C04_068MA',
      'S0804_C04_068EA',
    ]);
    await expect(
      service.searchVariables(
        { query: 'S0804_C04_068EA', dataset: 'acs/acs5/subject', year: 2010, limit: 5 },
        ctx,
      ),
    ).resolves.toMatchObject({ codeMiss: { kind: 'attribute', code: 'S0804_C04_068EA' } });
    await expect(
      service.searchVariables(
        { query: 'S0804_C04_068MA', dataset: 'acs/acs5/subject', year: 2010, limit: 5 },
        ctx,
      ),
    ).resolves.toMatchObject({ codeMiss: { kind: 'attribute', code: 'S0804_C04_068MA' } });

    // twinColumns counts B07201_001E + synth M (2) + B07201_002E + explicit M (2) + B07201_003E (1) = 5 (excludes GEO_ID).
    const pr = await service.describePuertoRicoCoverage(
      {
        dataset: 'acs/acs5',
        year: 2024,
        level: 'state',
        rows: [
          {
            geographyName: 'Washington',
            geographyFips: '53',
            geographyGeoid: '53',
            variables: { B07201PR_022E: { estimate: null, suppressed: false } },
          },
        ],
      },
      ctx,
    );
    expect(pr).toContain('query "B07201", dataset "acs/acs5", year 2024, limit 5.');

    // checkPredicates recognizes synthesized M (B07201_001M) and flags unlisted B07201_003M.
    const check = await service.checkPredicates(
      { dataset: 'acs/acs5', year: 2024, supplied: ['B07201_001M', 'B07201_003M'] },
      ctx,
    );
    expect(check.unknown).toEqual(['B07201_003M']);
  });
});

/** #213: the dictionary of an indicator dataset is read out of the file that holds its data. */
describe('indicator file dictionaries', () => {
  let request: ReturnType<typeof serveIndicators>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: READ_ON });
    resetIndicatorFiles();
    request = serveIndicators();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const search = (dataset: string, query: string, limit = 50) =>
    service.searchVariables({ dataset, query, limit, year: 2026 }, createMockContext());
  const codesOf = async (dataset: string, query: string) =>
    (await search(dataset, query)).variables.map(({ code }) => code);

  it.each([
    [
      'eits/resconst',
      'housing starts',
      [
        'ASTARTS_MULTI_SA',
        'ASTARTS_SINGLE_SA',
        'ASTARTS_TOTAL_SA',
        'STARTS_MULTI',
        'STARTS_SINGLE',
        'STARTS_TOTAL',
      ],
    ],
    ['eits/marts', 'retail sales', ['44X72_MPCSM', '44X72_MPCSM_SA', '44X72_SM', '44X72_SM_SA']],
    ['eits/hv', 'homeownership rate', ['RATE_HOR', 'RATE_SAHOR_SA']],
    ['eits/bfs', 'business applications', ['TOTAL_BA_BA', 'TOTAL_BA_BA_SA']],
    ['eits/ressales', 'median home price', ['SOLD_MEDIAN']],
    ['eits/marts', 'grocery stores', ['4451_MPCSM', '4451_MPCSM_SA', '4451_SM', '4451_SM_SA']],
    ['eits/marts', 'online sales', ['454_MPCSM', '454_MPCSM_SA', '454_SM', '454_SM_SA']],
    ['eits/marts', 'restaurant sales', ['722_MPCSM', '722_MPCSM_SA', '722_SM', '722_SM_SA']],
  ])('finds the figures on %s for "%s", ahead of any error', async (dataset, query, figures) => {
    const found = await codesOf(dataset, query);
    expect(found.slice(0, figures.length)).toEqual(figures);
    const isError = found.map((code) => /_E_/.test(code));
    expect(isError.slice(0, figures.length)).not.toContain(true);
  });

  it('lists every figure of a topic before its first error', async () => {
    const found = await codesOf('eits/resconst', 'housing starts');
    const firstError = found.findIndex((code) => code.includes('_E_'));
    expect(firstError).toBe(6);
    expect(found.slice(firstError).every((code) => code.includes('_E_'))).toBe(true);
  });

  it.each(['44X72_SM_SA', '44x72_sm_sa', '`44X72_SM_SA`'])(
    'finds a code that starts with a digit from %j',
    async (query) => {
      expect(await search('eits/marts', query)).toMatchObject({
        variables: [{ code: '44X72_SM_SA' }],
        codeMatches: 1,
        totalMatches: 1,
      });
    },
  );

  it('still reads a number or a digit-led word as a keyword', async () => {
    expect((await search('eits/marts', '4451')).codeMatches).toBe(0);
    expect(await codesOf('eits/marts', '4451')).toHaveLength(8);
    expect((await search('eits/bfs', '4Q')).codeMiss).toBeUndefined();
    expect((await search('eits/marts', '44X72_NOPE_SA')).codeMiss).toEqual(undefined);
    expect((await search('eits/hv', '99_NOPE')).codeMiss).toEqual({
      kind: 'absent',
      code: '99_NOPE',
    });
  });

  it('declares PERIOD as the dimension that separates rows, and no filter dimension', async () => {
    const ctx = createMockContext();
    expect(await service.getRecordDimensions('eits/hv', 2026, ctx)).toEqual([
      {
        code: 'PERIOD',
        label: 'Month (YYYY-MM) or quarter (YYYY-Qn) of the row',
        labelAttribute: 'PERIOD',
      },
    ]);
    expect(await service.getFilterDimensions('eits/hv', 2026, ctx)).toEqual([]);
    const period = await service.findVariable('PERIOD', 'eits/hv', 2026, ctx);
    expect(period && isRecordDimension(period)).toBe(true);
    expect(period?.codeColumn).toBe(true);
  });

  it('takes PERIOD as a predicate and refuses any other before a download', async () => {
    const ctx = createMockContext();
    await expect(
      service.checkPredicates({ dataset: 'eits/hv', year: 2026, supplied: ['MONTH'] }, ctx),
    ).rejects.toMatchObject({
      message: 'eits/hv accepts only PERIOD in predicates.',
      data: { reason: 'predicate_not_supported', unknownPredicates: ['MONTH'] },
    });
    expect(request).not.toHaveBeenCalled();
    expect(
      await service.checkPredicates({ dataset: 'eits/hv', year: 2026, supplied: ['PERIOD'] }, ctx),
    ).toEqual({ filterDimensions: [], unset: [], unknown: [] });
  });

  it('answers lookups in any case, reports a miss, and has no table groups', async () => {
    const ctx = createMockContext();
    const lookup = (codes: string[]) => service.getVariablesByCode(codes, 'eits/hv', 2026, ctx);
    await expect(lookup(['rate_hor', 'NOPE'])).rejects.toMatchObject({
      message: 'Variable codes not found in eits/hv (2026): NOPE',
      data: {
        reason: 'variable_not_found',
        recovery: {
          hint: 'Use census_search_variables to find valid codes for this dataset and year.',
        },
      },
    });
    expect((await lookup(['rate_hor'])).variables).toEqual([
      {
        code: 'RATE_HOR',
        label: 'Rate — Homeownership Rate (percent, not seasonally adjusted)',
        concept: 'Homeownership and vacancy rates',
        predicateType: 'float',
      },
    ]);
    await expect(service.resolveGroup('RATE', 'eits/hv', 2026, ctx)).rejects.toMatchObject({
      message: 'eits/hv has individual columns and no table groups.',
      data: { reason: 'variable_not_found' },
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('defaults to the year of the newest period, which is not yet the calendar’s in January', async () => {
    const ctx = createMockContext();
    vi.setSystemTime(new Date('2027-01-15T12:00:00Z'));
    expect(latestYearOf('eits/hv')).toBe(2027);
    expect(await defaultYearOf('eits/hv', ctx)).toBe(2026);
    expect(await defaultYearOf('acs/acs1', ctx)).toBe(2025);
    // The dictionary is the file's, so a year without data still has it.
    expect(await service.findVariable('RATE_HOR', 'eits/hv', 2027, ctx)).toBeDefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reports a failed download as one', async () => {
    request.mockResolvedValue(new Response('Not found', { status: 404 }));
    await expect(search('eits/hv', 'rate')).rejects.toMatchObject({
      data: { reason: 'upstream_error', retryable: false },
    });
  });
});
