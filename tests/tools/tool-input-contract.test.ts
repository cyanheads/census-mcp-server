/**
 * @fileoverview Pins the wire-facing input contract every tool inherits from the
 * framework: inputs are strict, that strictness is advertised to clients as
 * `additionalProperties: false`, and a rejected call comes back as the
 * `InvalidParams` error envelope a client actually receives.
 *
 * mcp-ts-core 0.12.0 made tool inputs strict. Before it, an undeclared key was
 * silently stripped and the call proceeded; now it is rejected. A caller that
 * sends a typo'd or stale argument gets a validation error instead of a result
 * computed from arguments it did not supply — so the strictness is the tool's
 * observable behavior, not an implementation detail, and regressing it would
 * change what every client sees without failing any per-tool test.
 *
 * Two layers, deliberately both: `input.safeParse` pins the schema, and
 * `runToolContract` pins what reaches the client through the production
 * rejection path — the `-32602` code, `data.reason`, and the recovery hint and
 * reason terms appended to `content[0].text`. The schema alone no longer tells
 * the whole story, because 0.13.4 added a pre-validation step that drops
 * client-added root keys before the schema ever sees them.
 *
 * Text assertions check containment, never equality: the framework owns the
 * exact wording and has moved it twice (0.13.3 appended `Recovery: …`, 0.13.5
 * appended the reason term).
 *
 * @module tests/tools/tool-input-contract.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as config from '@/config/server-config.js';
import { censusCompareGeographies } from '@/mcp-server/tools/definitions/census-compare-geographies.tool.js';
import { censusGetVariable } from '@/mcp-server/tools/definitions/census-get-variable.tool.js';
import { censusListDatasets } from '@/mcp-server/tools/definitions/census-list-datasets.tool.js';
import { censusListGeographies } from '@/mcp-server/tools/definitions/census-list-geographies.tool.js';
import { censusListPredicateValues } from '@/mcp-server/tools/definitions/census-list-predicate-values.tool.js';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { censusResolveGeography } from '@/mcp-server/tools/definitions/census-resolve-geography.tool.js';
import { censusSearchVariables } from '@/mcp-server/tools/definitions/census-search-variables.tool.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { initGeographyService } from '@/services/geography/geography-service.js';

/** JSON-RPC code for an argument rejection, as a client reads it off the wire. */
const INVALID_PARAMS = -32602;

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
  structuredContent?: { error?: { code?: number; data?: Record<string, unknown> } };
}

const errorOf = (result: unknown) => {
  const typed = result as ToolResult;
  return {
    isError: typed.isError,
    text: typed.content?.[0]?.text ?? '',
    code: typed.structuredContent?.error?.code,
    data: typed.structuredContent?.error?.data ?? {},
  };
};

describe('tool input contract', () => {
  it.each(allToolDefinitions.map((d) => [d.name, d] as const))(
    '%s rejects an undeclared input key rather than stripping it',
    (_name, definition) => {
      const result = definition.input.safeParse({ undeclaredKey: 'x' });

      expect(result.success).toBe(false);
      // Asserting on the issue, not just the throw: a tool with required fields
      // would fail this input either way, so only the unrecognized-key issue
      // distinguishes strict rejection from incidental failure.
      expect(result.error?.issues.map((i) => i.code)).toContain('unrecognized_keys');
    },
  );

  it.each(allToolDefinitions.map((d) => [d.name, d] as const))(
    '%s advertises additionalProperties: false so clients see the strictness',
    (_name, definition) => {
      const schema = definition.input.toJSONSchema() as { additionalProperties?: unknown };
      expect(schema.additionalProperties).toBe(false);
    },
  );

  it.each(allToolDefinitions.map((d) => [d.name, d] as const))(
    '%s surfaces an undeclared key as an InvalidParams envelope naming the key',
    async (_name, definition) => {
      // The handler never runs on a rejected call, so no tool reaches its upstream API here.
      const { isError, text, code, data } = errorOf(
        await runToolContract(definition, { undeclaredKey: 'x' } as never),
      );

      expect(isError).toBe(true);
      expect(code).toBe(INVALID_PARAMS);
      expect(data.reason).toBe('invalid_arguments');
      expect(data.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'unrecognized_keys' })]),
      );
      expect(text).toContain('undeclaredKey');
    },
  );

  it('appends the synthesized recovery hint and reason term to the rejection text', async () => {
    // A boolean, not a number: since mcp-ts-core 0.13.9 an integer sent for a string field is
    // repaired to its digits before validation, so only a boolean keeps the wrong-type intent.
    const { text, data } = errorOf(
      await runToolContract(censusListDatasets, { filter: true } as never),
    );

    expect(text).toContain('filter');
    expect(text).toContain('Recovery:');
    expect(text).toContain('(reason invalid_arguments');
    expect(data.recovery).toEqual(expect.objectContaining({ hint: expect.any(String) }));
  });

  it('drops an underscore-prefixed client key instead of rejecting the call', async () => {
    // No declared input starts with `_`, so the framework reads such a key as client
    // bookkeeping and strips it pre-validation — the opposite of the schema's verdict above.
    const result = (await runToolContract(censusListDatasets, {
      filter: 'acs',
      _clientCallId: 'abc',
    } as never)) as ToolResult;

    expect(result.isError).toBeFalsy();
  });

  it('carries the declared recovery hint and reason for a handler-thrown failure', async () => {
    const { isError, text, code, data } = errorOf(
      await runToolContract(censusListGeographies, { dataset: 'nope/nope' } as never),
    );

    expect(isError).toBe(true);
    expect(code).not.toBe(INVALID_PARAMS);
    expect(data.reason).toBe('dataset_not_found');
    expect(text).toContain('Call census_list_datasets to discover valid dataset codes');
    expect(text).toContain('(reason dataset_not_found');
  });

  it('fills the declared recovery hint for a bare ctx.fail throw', async () => {
    // The handler throws `ctx.fail('sort_by_not_requested', …)` with no recovery of its own; the
    // framework fills the hint from the errors[] entry. The check runs before any request.
    const { isError, text, data } = errorOf(
      await runToolContract(censusCompareGeographies, {
        variables: ['B19013_001E'],
        geography_level: 'state',
        sort_by: 'B01001_001E',
      } as never),
    );

    expect(isError).toBe(true);
    expect(data.reason).toBe('sort_by_not_requested');
    expect(data.recovery).toEqual(
      expect.objectContaining({ hint: expect.stringContaining('Set sort_by to one of the codes') }),
    );
    expect(text).toContain('Set sort_by to one of the codes');
  });
});

/**
 * Every count input is bounded below in the schema, so the bound reaches the published JSON Schema
 * a client renders and an out-of-range value never reaches a handler. A bound that lives only in
 * the describe prose lets a negative limit slice from the end of a list, 0 return an empty page,
 * and a fraction pass through. A `limit` above its tool's cap is served at the cap rather than
 * rejected (#95), so with CENSUS_CLAMP_LIMITS at its default no `limit` publishes a maximum.
 */
describe('bounded count inputs', () => {
  /** Each bounded input, the smallest valid call around it, its minimum, and a limit's cap. */
  const bounded = [
    {
      definition: censusSearchVariables,
      field: 'limit',
      base: { query: 'median household income' },
      minimum: 1,
      cap: 3_000,
    },
    {
      definition: censusCompareGeographies,
      field: 'limit',
      base: { variables: ['B19013_001E'], geography_level: 'state' },
      minimum: 1,
      cap: 500,
    },
    {
      definition: censusListPredicateValues,
      field: 'limit',
      base: { predicate: 'NAICS2017', dataset: 'cbp' },
      minimum: 1,
      cap: 10_000,
    },
    {
      definition: censusQueryData,
      field: 'limit',
      base: { variables: ['B19013_001E'], geography_level: 'county', geography_fips: '*' },
      minimum: 1,
      cap: 500,
    },
    {
      definition: censusQueryData,
      field: 'offset',
      base: { variables: ['B19013_001E'], geography_level: 'county', geography_fips: '*' },
      minimum: 0,
      cap: undefined,
    },
    {
      definition: censusCompareGeographies,
      field: 'offset',
      base: { variables: ['B19013_001E'], geography_level: 'county' },
      minimum: 0,
      cap: undefined,
    },
  ] as const;

  const label = (entry: (typeof bounded)[number]) => `${entry.definition.name} ${entry.field}`;

  it.each(bounded.map((entry) => [label(entry), entry] as const))(
    '%s publishes an integer with its minimum and no maximum',
    (_label, { definition, field, minimum, cap }) => {
      const schema = definition.input.toJSONSchema() as {
        properties: Record<string, { type?: string; minimum?: number; maximum?: number }>;
      };
      const property = schema.properties[field];

      expect(property?.type).toBe('integer');
      expect(property?.minimum).toBe(minimum);
      if (cap === undefined) {
        // `.int()` alone would publish Number.MAX_SAFE_INTEGER; an offset has no bound to state.
        expect(property?.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
      } else {
        expect(property).not.toHaveProperty('maximum');
      }
    },
  );

  const rejected = bounded.flatMap((entry) =>
    [entry.minimum - 1, -1, 2.5]
      .filter((value, index, all) => all.indexOf(value) === index)
      .map((value) => [label(entry), value, entry] as const),
  );

  it.each(rejected)(
    '%s rejects %s as an InvalidParams envelope naming the field',
    async (_label, value, { definition, field, base }) => {
      // The handler never runs on a rejected call, so no tool reaches its upstream API here.
      const { isError, text, code, data } = errorOf(
        await runToolContract(definition as never, { ...base, [field]: value } as never),
      );

      expect(isError).toBe(true);
      expect(code).toBe(INVALID_PARAMS);
      expect(data.reason).toBe('invalid_arguments');
      expect(data.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: [field] })]),
      );
      expect(text).toContain(field);
    },
  );

  it.each(bounded.map((entry) => [label(entry), entry] as const))(
    '%s accepts its minimum and an omitted value, and a limit its cap and anything above it',
    (_label, { definition, field, base, minimum, cap }) => {
      expect(definition.input.safeParse(base).success).toBe(true);
      expect(definition.input.safeParse({ ...base, [field]: minimum }).success).toBe(true);
      if (cap !== undefined) {
        for (const value of [cap, cap + 1, 1e20]) {
          expect(definition.input.safeParse({ ...base, [field]: value }).data).toMatchObject({
            [field]: value,
          });
        }
      }
    },
  );

  /** Each tool's own default and cap reach the limit description a client renders. */
  it.each([
    {
      definition: censusSearchVariables,
      bounds: 'Variables per page. Default 20; a larger value returns at most 3,000 and says so.',
    },
    {
      definition: censusCompareGeographies,
      bounds: 'Geographies per page. Default 50; a larger value returns at most 500 and says so.',
    },
    {
      definition: censusListPredicateValues,
      bounds: 'Codes per page. Default 50; a larger value returns at most 10,000 and says so.',
    },
    {
      definition: censusQueryData,
      bounds: 'Rows per page. Default 50; a larger value returns at most 500 and says so.',
    },
  ])('$definition.name limit describes its default and its cap', ({ definition, bounds }) => {
    const schema = definition.input.toJSONSchema() as {
      properties: Record<string, { description?: string }>;
    };

    expect(schema.properties.limit?.description).toContain(bounds);
  });
});

/**
 * Four digits represent a whole-number tract. The switch keeps the original six-digit rule
 * available, and neither variant accepts a wildcard or a dotted tract label.
 */
describe('census_query_data tract_fips', () => {
  const base = {
    variables: ['B19013_001E'],
    geography_level: 'block group',
    geography_fips: '2',
    parent_fips: '53',
    county_fips: '033',
  };

  it.each(['*', '007', '00710', '0071011', '71.01'])(
    'rejects %j as an InvalidParams envelope naming tract_fips',
    async (tract_fips) => {
      const { isError, text, code, data } = errorOf(
        await runToolContract(censusQueryData, { ...base, tract_fips } as never),
      );

      expect(isError).toBe(true);
      expect(code).toBe(INVALID_PARAMS);
      expect(data.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ['tract_fips'] })]),
      );
      expect(text).toContain('tract_fips');
    },
  );

  it('restores the six-digit rejection and hint when CENSUS_SHORT_TRACT_FIPS is off', async () => {
    const current = config.activeDiscoveryConfig();
    using mock = vi.spyOn(config, 'activeDiscoveryConfig').mockReturnValue({
      ...current,
      shortTractFips: false,
    });
    const { text, data, code } = errorOf(
      await runToolContract(censusQueryData, { ...base, tract_fips: '0071' } as never),
    );

    expect(code).toBe(INVALID_PARAMS);
    expect((data.recovery as { hint?: string } | undefined)?.hint).toContain('"007100"');
    expect(text).toContain('"007100"');
    expect(censusQueryData.input.toJSONSchema()).toMatchObject({
      properties: { tract_fips: { anyOf: [{ const: '' }, { pattern: '^\\d{6}$' }] } },
    });
    expect(mock).toHaveBeenCalled();
  });

  it('publishes the 4-or-6-digit pattern and the blank alternative by default', () => {
    const schema = censusQueryData.input.toJSONSchema() as {
      properties: Record<string, { anyOf?: Array<{ const?: string; pattern?: string }> }>;
    };
    const variants = schema.properties.tract_fips?.anyOf ?? [];

    expect(variants.map((v) => v.const ?? v.pattern)).toEqual(['', '^\\d{4}(\\d{2})?$']);
    expect(censusQueryData.input.safeParse({ ...base, tract_fips: '0071' }).success).toBe(true);
  });
});

describe('one state per explicit scope', () => {
  it.each([
    [censusQueryData, { geography_fips: '033,051', parent_fips: '53,41' }],
    [censusCompareGeographies, { within: '53,41' }],
  ] as const)(
    '$0.name gives recovery when the state input is a list',
    async (definition, scope) => {
      const result = await runToolContract(definition, {
        variables: ['B01003_001E'],
        geography_level: 'county',
        ...scope,
      });
      const { text, code, data } = errorOf(result);
      expect(code).toBe(INVALID_PARAMS);
      expect(data).toMatchObject({
        reason: 'invalid_arguments',
        recovery: { hint: expect.stringContaining('one call per state') },
      });
      expect(text).toContain('one call per state');
    },
  );
});

/**
 * #164: `within` and `parent_fips` resolve a single state postal code or name to its 2-digit FIPS
 * via `z.preprocess()` while keeping the advertised `anyOf`/`pattern` schema, existing numeric/null
 * coercions, and invalid-input rejections intact.
 */
describe('state postal code and name preprocessing (#164)', () => {
  const compareBase = { variables: ['B01003_001E'], geography_level: 'county' };
  const queryBase = {
    variables: ['B01003_001E'],
    geography_level: 'county',
    geography_fips: '033',
  };

  it('preserves the advertised within and parent_fips JSON Schema (anyOf + pattern)', () => {
    const compareWithin = (
      censusCompareGeographies.input.toJSONSchema() as {
        properties: Record<string, unknown>;
      }
    ).properties.within;
    const queryParentFips = (
      censusQueryData.input.toJSONSchema() as {
        properties: Record<string, unknown>;
      }
    ).properties.parent_fips;

    expect(compareWithin).toEqual({
      description:
        'State FIPS to constrain results (e.g., "53" to compare counties or tracts within WA only). Omit to compare all geographies at the level nationally. Use census_resolve_geography to get state_fips. Pass "*" to span every state on the levels whose hierarchy lets "*" stand in for the state, such as county and place; tract, block group, and county subdivision need one state, as does every level below the state on timeseries/qwi/sa, metro areas included. An empty string is treated as omitted.',
      anyOf: [
        { type: 'string', const: '' },
        {
          type: 'string',
          pattern: '^(\\*|\\d{1,2})$',
          description: '1 to 2 digits, zero-padded here to the 2 the Census stores, or "*".',
        },
      ],
    });
    expect(queryParentFips).toMatchObject({
      description: expect.stringContaining('State FIPS code when querying sub-state levels'),
      anyOf: [
        { type: 'string', const: '' },
        {
          type: 'string',
          pattern: '^(\\*|\\d{1,2})$',
          description: '1 to 2 digits, zero-padded here to the 2 the Census stores, or "*".',
        },
      ],
    });
  });

  it.each([
    ['WA', '53'],
    ['wa', '53'],
    [' Wa ', '53'],
    ['Washington', '53'],
    [' North Carolina ', '37'],
    ['north   carolina', '37'],
    ['DC', '11'],
    ['District of Columbia', '11'],
    ['PR', '72'],
    ['Puerto Rico', '72'],
    ['AS', '60'],
    ['GU', '66'],
    ['MP', '69'],
    ['CM', '69'],
    ['cm', '69'],
    ['Northern Mariana Islands', '69'],
    ['VI', '78'],
    ['US Virgin Islands', '78'],
    ['U.S. Virgin Islands', '78'],
    ['Virgin Islands', '78'],
    ['Hawai\u02BBi', '15'],
    ["Hawai'i", '15'],
    ['Hawai\u2018i', '15'],
    ['Hawai\u2019i', '15'],
    ['Hawai\u02BCi', '15'],
    ['', ''],
    ['*', '*'],
    ['6', '6'],
    ['53', '53'],
  ])('parses %j to %j on both within and parent_fips', (input, expected) => {
    expect(
      censusCompareGeographies.input.safeParse({ ...compareBase, within: input }),
    ).toMatchObject({ success: true, data: { within: expected } });
    expect(censusQueryData.input.safeParse({ ...queryBase, parent_fips: input })).toMatchObject({
      success: true,
      data: { parent_fips: expected },
    });
  });

  it.each([
    '53,41',
    'WA,OR',
    '53033',
    'US',
    'XX',
    'Wash.',
    'Calif.',
    'Washington, D.C.',
    '   ',
    ' 53 ',
    'abc',
    '__proto__',
    'constructor',
  ])('rejects invalid state scope %j with updated single-state guidance', async (value) => {
    for (const [definition, base, field] of [
      [censusCompareGeographies, compareBase, 'within'],
      [censusQueryData, queryBase, 'parent_fips'],
    ] as const) {
      const { isError, text, code, data } = errorOf(
        await runToolContract(definition as never, { ...base, [field]: value } as never),
      );

      expect(isError).toBe(true);
      expect(code).toBe(INVALID_PARAMS);
      expect(data.reason).toBe('invalid_arguments');
      expect(data.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: [field] })]),
      );
      expect(text).toContain('FIPS code, postal code, or name');
      expect(text).toContain('one call per state');
    }
  });

  it.each([
    [censusCompareGeographies, compareBase, 'within', 'WA'],
    [censusCompareGeographies, compareBase, 'state_fips', 'North Carolina'],
    [censusCompareGeographies, compareBase, 'parent_fips', 'wa'],
    [censusCompareGeographies, compareBase, 'within', 53],
    [censusCompareGeographies, compareBase, 'within', 6],
    [censusCompareGeographies, compareBase, 'within', null],
    [censusQueryData, queryBase, 'parent_fips', 'WA'],
    [censusQueryData, queryBase, 'state_fips', 'North Carolina'],
    [censusQueryData, queryBase, 'within', 'wa'],
    [censusQueryData, queryBase, 'parent_fips', 53],
    [censusQueryData, queryBase, 'parent_fips', 6],
    [censusQueryData, queryBase, 'parent_fips', null],
  ] as const)(
    '%s accepts %s=%j through runToolContract (including aliases and coercions)',
    async (definition, base, field, value) => {
      // Unknown dataset fails inside the handler right after argument validation, proving the
      // scope value passed pre-validation, alias mapping, coercion, and z.preprocess without
      // hitting any upstream API.
      const { isError, code, data } = errorOf(
        await runToolContract(
          definition as never,
          { ...base, [field]: value, dataset: 'nope/nope' } as never,
        ),
      );

      expect(isError).toBe(true);
      expect(code).not.toBe(INVALID_PARAMS);
      expect(data.reason).toBe('dataset_not_found');
    },
  );
});

/**
 * #99: a caller copying a name another tool emits — census_list_datasets' dataset_id,
 * census_resolve_geography's state_fips, fips_summary, and geography_type — or a sibling tool's
 * spelling of the same input reaches the declared key instead of failing as an unrecognized one.
 * Each case proves the rewrite by what the value then causes at the target, so none reaches an
 * upstream API: a handler failure where one precedes the first request, otherwise the target's
 * own schema rejection, which names the target's path and reports the rewrite.
 */
describe('input aliases (#99)', () => {
  beforeAll(() => {
    initGeographyService();
  });

  const queryBase = { variables: ['B01003_001E'], geography_level: 'state', geography_fips: '53' };
  const compareBase = { variables: ['B01003_001E'], geography_level: 'state' };

  /** A handler-level rejection proves the repaired input reached the handler without a network call. */
  it.each(
    (
      [
        [censusResolveGeography, { name: ' ' }, 'geography_type', 'name_required'],
        [censusResolveGeography, { name: ' ' }, 'geography_level', 'name_required'],
        [censusResolveGeography, { name: ' ' }, 'county_fips', 'name_required'],
        [censusQueryData, { ...queryBase, dataset: 'nope/nope' }, 'ucgid', 'dataset_not_found'],
        [
          censusCompareGeographies,
          { ...compareBase, dataset: 'nope/nope' },
          'ucgid',
          'dataset_not_found',
        ],
        [
          censusCompareGeographies,
          { ...compareBase, dataset: 'nope/nope' },
          'sort_dir',
          'dataset_not_found',
        ],
      ] as const
    ).map(([tool, base, field, reason]) => [tool.name, field, tool, base, reason] as const),
  )('%s treats a blank %s as omitted (#145)', async (_tool, field, definition, base, reason) => {
    const call = async (fields: Record<string, string>) =>
      errorOf(await runToolContract(definition as never, { ...base, ...fields } as never));
    const blank = await call({ [field]: '' });
    expect(blank.data.reason).toBe(reason);
    expect(blank.code).toBe((await call({})).code);
    expect(blank.text).toContain(`(reason ${reason}`);
    const invalid = await call({ [field]: 'invalid-value' });
    expect(invalid.code).toBe(INVALID_PARAMS);
    expect(invalid.data.reason).toBe('invalid_arguments');
    expect(invalid.text).toContain(field === 'geography_level' ? 'geography_type' : field);
  });

  it.each(
    (
      [
        [censusQueryData, queryBase],
        [censusCompareGeographies, compareBase],
        [censusListGeographies, {}],
        [censusGetVariable, { variables: ['B01003_001E'] }],
        [censusSearchVariables, { query: 'poverty' }],
        [censusListPredicateValues, { predicate: 'NAICS2017' }],
      ] as const
    ).map(([definition, base]) => [definition.name, definition, base] as const),
  )('%s reads dataset_id as dataset', async (_name, definition, base) => {
    const { isError, text, code, data } = errorOf(
      await runToolContract(definition as never, { ...base, dataset_id: 'nope/nope' } as never),
    );

    expect(isError).toBe(true);
    expect(code).not.toBe(INVALID_PARAMS);
    expect(data.reason).toBe('dataset_not_found');
    expect(text).toContain('Unknown dataset: "nope/nope"');
  });

  it.each(['place_name', 'place', 'query', 'address', 'Address'])(
    'census_resolve_geography reads %s as name',
    async (alias) => {
      const { isError, text, code, data } = errorOf(
        await runToolContract(censusResolveGeography, { [alias]: ' ' } as never),
      );

      expect(isError).toBe(true);
      expect(code).not.toBe(INVALID_PARAMS);
      expect(data.reason).toBe('name_required');
      expect(text).toContain('Place name is required.');
    },
  );

  it('census_resolve_geography rejects address beside name or a sibling alias (#163)', async () => {
    const besideTarget = errorOf(
      await runToolContract(censusResolveGeography, {
        address: '400 Broad St, Seattle, WA 98109',
        name: 'Seattle, WA',
      } as never),
    );
    expect(besideTarget.code).toBe(INVALID_PARAMS);
    expect(besideTarget.text).toContain('address is an alias of name; send one of them, not both.');

    const besideSibling = errorOf(
      await runToolContract(censusResolveGeography, {
        address: '400 Broad St, Seattle, WA 98109',
        place: 'Seattle, WA',
      } as never),
    );
    expect(besideSibling.code).toBe(INVALID_PARAMS);
    expect(besideSibling.text).toContain('address and place are aliases of name');
  });

  it.each([
    ['variable_codes', ['B19013_001E']],
    ['Variable_Codes', ['B19013_001E']],
    ['Variable_Code', ['B19013_001E']],
    ['variable_code', ['B19013_001E']],
    ['variable_code', 'B19013_001E'],
    ['variable_codes', 'B19013_001E'],
  ] as const)('census_get_variable reads %s=%j as variables (#163)', async (alias, value) => {
    // Unknown dataset fails inside the handler after alias rewrite + framework string_as_array
    // coercion, proving valid variable_codes/variable_code inputs pass validation cleanly.
    const { isError, code, data } = errorOf(
      await runToolContract(censusGetVariable, {
        [alias]: value,
        dataset: 'nope/nope',
      } as never),
    );

    expect(isError).toBe(true);
    expect(code).not.toBe(INVALID_PARAMS);
    expect(data.reason).toBe('dataset_not_found');
  });

  it.each(['B19013_001E, B19013_001M', '', '   '])(
    'census_get_variable rejects comma-separated or blank scalar variable_code %j (#163)',
    async (value) => {
      const { isError, code, data, text } = errorOf(
        await runToolContract(censusGetVariable, { variable_code: value } as never),
      );

      expect(isError).toBe(true);
      expect(code).toBe(INVALID_PARAMS);
      expect(data.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ['variables'] })]),
      );
      expect(text).toContain('Validated variable_code as variables.');
    },
  );

  it('census_get_variable rejects variable_codes/variable_code collisions (#163)', async () => {
    const pluralBesideTarget = errorOf(
      await runToolContract(censusGetVariable, {
        variable_codes: ['B19013_001E'],
        variables: ['B19013_001E'],
      } as never),
    );
    expect(pluralBesideTarget.code).toBe(INVALID_PARAMS);
    expect(pluralBesideTarget.text).toContain(
      'variable_codes is an alias of variables; send one of them, not both.',
    );

    const singularBesideTarget = errorOf(
      await runToolContract(censusGetVariable, {
        variable_code: 'B19013_001E',
        variables: ['B19013_001E'],
      } as never),
    );
    expect(singularBesideTarget.code).toBe(INVALID_PARAMS);
    expect(singularBesideTarget.text).toContain(
      'variable_code is an alias of variables; send one of them, not both.',
    );

    const siblingCollision = errorOf(
      await runToolContract(censusGetVariable, {
        variable_code: 'B19013_001E',
        variable_codes: ['B19013_001E'],
      } as never),
    );
    expect(siblingCollision.code).toBe(INVALID_PARAMS);
    expect(siblingCollision.text).toContain(
      'variable_code and variable_codes are aliases of variables',
    );
  });

  it('census_resolve_geography reads geography_level as geography_type', async () => {
    // An explicit place level leaves county_fips nothing to scope, refused before any request;
    // auto-detection would have tried county too.
    const { isError, data } = errorOf(
      await runToolContract(censusResolveGeography, {
        name: 'Seattle, WA',
        geography_level: 'place',
        county_fips: '033',
      } as never),
    );

    expect(isError).toBe(true);
    expect(data.reason).toBe('county_scope_unsupported');
    expect(data.geographyType).toBe('place');
  });

  it.each([
    ['zcta', 'zip code tabulation area'],
    [' ZCTAs ', 'zip code tabulation area'],
    ['msa', 'metropolitan statistical area/micropolitan statistical area'],
    ['csa', 'combined statistical area'],
    ['consolidated cities', 'consolidated city'],
    ['economic_place', 'economic place'],
    // Read by the framework's option repair before the enum sat behind a preprocess.
    [' Place ', 'place'],
    ['PLACE', 'place'],
  ])('census_resolve_geography reads geography_type %j as %j (#206)', async (sent, type) => {
    // None of these levels takes a county_fips, so the call is refused with the type it was read as.
    for (const key of ['geography_type', 'geography_level']) {
      const { data } = errorOf(
        await runToolContract(censusResolveGeography, {
          name: 'Seattle',
          [key]: sent,
          county_fips: '033',
        } as never),
      );
      expect(data).toMatchObject({ reason: 'county_scope_unsupported', geographyType: type });
    }
  });

  it.each(['zip', 'zip code', 'nation', 'city', 'school districts (unified)', true])(
    'census_resolve_geography still refuses geography_type %j with the types it takes (#206)',
    async (geography_type) => {
      const { code, text } = errorOf(
        await runToolContract(censusResolveGeography, { name: '98101', geography_type } as never),
      );
      expect(code).toBe(INVALID_PARAMS);
      expect(text).toContain('"zip code tabulation area"');
      expect(text).toContain('"economic place"');
    },
  );

  it('advertises geography_type as the same closed list, aliases left out (#206)', () => {
    const schema = censusResolveGeography.input.toJSONSchema() as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
    const { description: _description, ...shape } = schema.properties.geography_type ?? {};
    expect(shape).toEqual({
      type: 'string',
      enum: [
        'state',
        'county',
        'county subdivision',
        'place',
        'tract',
        'metropolitan statistical area/micropolitan statistical area',
        'combined statistical area',
        'consolidated city',
        'zip code tabulation area',
        'economic place',
      ],
    });
    expect(schema.required).toEqual(['name']);
  });

  it.each(
    (
      [
        [censusQueryData, queryBase, 'geography_type', 'geography_level', true],
        [censusQueryData, queryBase, 'fips_summary', 'geography_fips', true],
        [censusQueryData, queryBase, 'state_fips', 'parent_fips', 'abc'],
        [censusQueryData, queryBase, 'within', 'parent_fips', 'abc'],
        [censusQueryData, queryBase, 'within_county', 'county_fips', 'abcd'],
        [censusCompareGeographies, compareBase, 'geography_type', 'geography_level', true],
        [censusCompareGeographies, compareBase, 'state_fips', 'within', 'abc'],
        [censusCompareGeographies, compareBase, 'parent_fips', 'within', 'abc'],
        [censusCompareGeographies, compareBase, 'county_fips', 'within_county', 'abcd'],
        [censusSearchVariables, { query: 'poverty' }, 'keyword', 'query', true],
        [
          censusListPredicateValues,
          { predicate: 'NAICS2017', dataset: 'cbp' },
          'keyword',
          'query',
          true,
        ],
      ] as const
    ).map(
      ([definition, base, alias, target, value]) =>
        [definition.name, alias, target, { definition, base, value }] as const,
    ),
  )('%s validates %s as %s', async (_name, alias, target, { definition, base, value }) => {
    // The target is dropped from the base call, so the alias is the only key naming it.
    const call: Record<string, unknown> = { ...base, [alias]: value };
    delete call[target];
    const { isError, text, code, data } = errorOf(
      await runToolContract(definition as never, call as never),
    );

    expect(isError).toBe(true);
    expect(code).toBe(INVALID_PARAMS);
    expect(data.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: [target] })]),
    );
    expect(data.input).toMatchObject({ aliased: [{ alias, target }] });
    expect(text).toContain(`Validated ${alias} as ${target}.`);
  });

  it('rejects an alias sent beside its target, naming it as an alias', async () => {
    const { isError, text, code } = errorOf(
      await runToolContract(censusQueryData, {
        ...queryBase,
        dataset: 'acs/acs5',
        dataset_id: 'acs/acs5',
      } as never),
    );

    expect(isError).toBe(true);
    expect(code).toBe(INVALID_PARAMS);
    expect(text).toContain('dataset_id is an alias of dataset; send one of them, not both.');
  });

  it('rejects two aliases of one target, naming both as aliases', async () => {
    const { isError, text, code } = errorOf(
      await runToolContract(censusQueryData, {
        variables: ['B01003_001E'],
        geography_level: 'county',
        geography_fips: '119',
        state_fips: '37',
        within: '37',
      } as never),
    );

    expect(isError).toBe(true);
    expect(code).toBe(INVALID_PARAMS);
    expect(text).toContain('state_fips and within are aliases of parent_fips');
  });

  it('matches Keyword as query but still rejects a misspelled alias', async () => {
    const matched = errorOf(
      await runToolContract(censusSearchVariables, {
        Keyword: 'poverty',
        dataset: 'nope/nope',
      } as never),
    );
    expect(matched.data.reason).toBe('dataset_not_found');

    const { isError, code, data, text } = errorOf(
      await runToolContract(censusSearchVariables, { Keywrod: 'poverty' } as never),
    );

    expect(isError).toBe(true);
    expect(code).toBe(INVALID_PARAMS);
    expect(data.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'unrecognized_keys' })]),
    );
    expect(text).toContain('Keywrod');
  });

  /** Aliases are accepted, never advertised: the canonical key stays the one a client is told. */
  it.each(allToolDefinitions.map((d) => [d.name, d] as const))(
    '%s advertises its targets and none of its aliases',
    (_name, definition) => {
      const schema = definition.input.toJSONSchema() as { properties: Record<string, unknown> };
      const aliases = Object.entries(definition.inputAliases ?? {});

      for (const [alias, target] of aliases) {
        expect(schema.properties).toHaveProperty(target);
        expect(schema.properties).not.toHaveProperty(alias);
      }
      expect(aliases.length > 0).toBe(definition !== censusListDatasets);
    },
  );
});
