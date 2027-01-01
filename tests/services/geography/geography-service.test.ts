/**
 * @fileoverview Tests for GeographyService — TIGERweb layer selection, the
 * place-then-county fallback chain, exact-name preference, and the state
 * abbreviation carried on ambiguous-match candidates — plus census_resolve_geography
 * run through this real service, where its result shape depends on what the service sets.
 * @module tests/services/geography/geography-service.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { censusQueryData } from '@/mcp-server/tools/definitions/census-query-data.tool.js';
import { censusResolveGeography } from '@/mcp-server/tools/definitions/census-resolve-geography.tool.js';
import {
  getGeographyService,
  initGeographyService,
} from '@/services/geography/geography-service.js';
import type { GeographyType } from '@/services/geography/types.js';
import { latestYearOf } from '@/services/variable-cache/variable-cache-service.js';
import { readNotice, readParagraphs } from '../../helpers/markdown-readback.js';

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((c) => c.text ?? '').join('\n');

/** One TIGERweb feature. */
const feature = (attributes: Record<string, string>) => ({ attributes });

/** TIGERweb responses handed out in call order; a query past the end sees zero rows. */
let responses: unknown[] = [];
/** Every URL the service requested, in order. */
let requestedUrls: string[] = [];
/** The form parameters of every POST, in order — a spatial query sends its polygon as a POST. */
let postBodies: URLSearchParams[] = [];

const queue = (...bodies: unknown[]) => {
  responses = bodies;
};

/**
 * Answers keyed by layer and WHERE clause instead of call order — for lookups that make a
 * varying number of retry calls before the one under test. Anything unkeyed sees zero rows.
 */
let routes: Map<string, unknown> | undefined;
const route = (layerPath: string, where: string, body: unknown) => {
  routes ??= new Map();
  routes.set(`${layerPath} ${where}`, body);
};

/**
 * Rows per layer that a fake TIGERweb answers from, evaluating each WHERE clause the way TIGERweb
 * does — for lookups whose requests depend on the spelling under test, so a test states the rows a
 * layer holds rather than the patterns sent. Takes precedence over `routes` and `queue`.
 */
let tables: Map<string, Array<Record<string, string>>> | undefined;
const table = (layerPath: string, ...rows: Array<Record<string, string>>) => {
  tables ??= new Map();
  tables.set(layerPath, [...(tables.get(layerPath) ?? []), ...rows]);
};

/**
 * A SQL `LIKE` pattern as TIGERweb reads it, measured on 2026-12-16: `%` is any run and `_` any one
 * character, and every other character is literal — brackets and backslashes included.
 */
const likeRegExp = (pattern: string) =>
  new RegExp(
    `^${[...pattern]
      .map((char) =>
        char === '%' ? '.*' : char === '_' ? '.' : char.replace(/[\\^$.*+?()[\]{}|/]/, '\\$&'),
      )
      .join('')}$`,
    'su',
  );

/**
 * The rows of a layer a WHERE clause selects: any of its `UPPER(NAME) LIKE` patterns, quotes
 * doubled, against the uppercased NAME, and every `FIELD='value'` and `FIELD<>'value'` test.
 */
const selectRows = (layerPath: string, where: string) => {
  const likes = [...where.matchAll(/UPPER\(NAME\) LIKE '((?:[^']|'')*)'/g)].map(([, pattern]) =>
    likeRegExp((pattern ?? '').replace(/''/g, "'")),
  );
  const equal = [...where.matchAll(/\b([A-Z0-9]+)='([^']*)'/g)];
  const unequal = [...where.matchAll(/\b([A-Z0-9]+)<>'([^']*)'/g)];
  return {
    features: (tables?.get(layerPath) ?? [])
      .filter(
        (row) =>
          (likes.length === 0 || likes.some((like) => like.test((row.NAME ?? '').toUpperCase()))) &&
          equal.every(([, field = '', value]) => row[field] === value) &&
          unequal.every(([, field = '', value]) => row[field] !== value),
      )
      .map((attributes) => ({ attributes })),
  };
};

const resolve = (name: string, geographyType?: GeographyType, countyFips?: string) =>
  getGeographyService().resolveGeography(
    { name, ...(geographyType && { geographyType }), ...(countyFips && { countyFips }) },
    createMockContext(),
  );

/** Every WHERE clause the service sent, decoded. */
const whereClauses = () =>
  requestedUrls.map((url) => decodeURIComponent(url.match(/where=([^&]*)/)?.[1] ?? ''));

/**
 * The WHERE clause of a wildcard retry: its patterns, then each character TIGERweb writes that a
 * pattern does not stand in for — É and Č, the ʻokina, the apostrophe (doubled in the SQL), and the
 * dot above that "Utqiaġvik" stores as a character of its own (U+0307) — OR'd together, then the
 * request's scope.
 */
const wildcardWhere = (patterns: readonly string[], scope = '') =>
  `(${[...patterns, '\u00c9', '\u010c', 'ʻ', "''", '\u0307'].map((body) => `UPPER(NAME) LIKE '%${body}%'`).join(' OR ')})${scope}`;

/**
 * Checks that `run` takes thread CPU time linear in the length of the name `build` makes: doubling
 * it from 5,000 to 320,000 characters, one call's time grows by no more than four times the growth
 * in length, and no call takes `maxCallMs`. The 5,000-character baseline is timed again beside each
 * run at every size, and the least of five runs is kept: a pause or a slower core only ever adds
 * time.
 */
const expectLinearCpuTime = async (
  run: (name: string) => Promise<unknown>,
  build: (chars: number) => string,
  maxCallMs: number,
) => {
  const BASE_CHARS = 5_000;
  const cpuMs = async (name: string) => {
    const started = process.threadCpuUsage();
    await run(name).catch(() => undefined);
    const { user, system } = process.threadCpuUsage(started);
    return (user + system) / 1000;
  };
  const base = build(BASE_CHARS);
  for (let chars = BASE_CHARS * 2; chars <= BASE_CHARS * 64; chars *= 2) {
    const large = build(chars);
    let leastGrowth = Number.POSITIVE_INFINITY;
    let leastMs = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 5; attempt++) {
      const baseMs = await cpuMs(base);
      const largeMs = await cpuMs(large);
      leastMs = Math.min(leastMs, largeMs);
      leastGrowth = Math.min(leastGrowth, largeMs / Math.max(baseMs, 0.001));
    }
    expect(leastMs, `${chars} characters`).toBeLessThan(maxCallMs);
    expect(leastGrowth, `${chars} characters`).toBeLessThan(4 * (chars / BASE_CHARS));
  }
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A TIGERweb answer as TIGERweb serves it: each row carries only the attributes its request's
 * `outFields` names, so a field the service reads but never asks for never reaches it.
 */
const servedFields = (body: unknown, outFields: string[]): unknown => {
  if (!isPlainRecord(body) || !Array.isArray(body.features)) return body;
  return {
    ...body,
    features: body.features.map((f) => {
      if (!isPlainRecord(f) || !isPlainRecord(f.attributes)) return f;
      return {
        ...f,
        attributes: Object.fromEntries(
          Object.entries(f.attributes).filter(([field]) => outFields.includes(field)),
        ),
      };
    }),
  };
};

beforeEach(() => {
  responses = [];
  requestedUrls = [];
  postBodies = [];
  routes = undefined;
  tables = undefined;
  initGeographyService();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL, init?: RequestInit) => {
      requestedUrls.push(String(url));
      const href = String(url);
      const form = init?.body ? new URLSearchParams(String(init.body)) : undefined;
      if (form) postBodies.push(form);
      // Layers under the TIGERweb folder are keyed without it; other folders (Econ) keep theirs.
      const layerPath = href.match(/services\/(?:TIGERweb\/)?([^?]+)\/query/)?.[1] ?? '';
      const where = form
        ? (form.get('where') ?? '')
        : decodeURIComponent(href.match(/where=([^&]*)/)?.[1] ?? '');
      const fixture = tables
        ? selectRows(layerPath, where)
        : routes
          ? (routes.get(`${layerPath} ${where}`) ?? { features: [] })
          : (responses.shift() ?? { features: [] });
      // The geocoder takes no outFields and answers its layers whole.
      const outFields = form ? form.get('outFields') : new URL(href).searchParams.get('outFields');
      const body = outFields ? servedFields(fixture, outFields.split(',')) : fixture;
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

describe('GeographyService.resolveGeography — layer detection', () => {
  it('routes "Seattle, WA" to the place layer and returns the place FIPS', async () => {
    queue({
      features: [
        feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
      ],
    });

    const result = await resolve('Seattle, WA');

    expect(result).toMatchObject({
      name: 'Seattle city',
      geographyType: 'place',
      stateFips: '53',
      placeFips: '63000',
      fipsSummary: '63000',
    });
    expect(requestedUrls[0]).toContain('Places_CouSub_ConCity_SubMCD/MapServer/4');
    expect(decodeURIComponent(requestedUrls[0] ?? '')).toContain(
      "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'",
    );
  });

  it('routes a spelled-out state name to the state layer', async () => {
    queue({
      features: [
        feature({ NAME: 'California', BASENAME: 'California', STATE: '06', STUSAB: 'CA' }),
      ],
    });

    const result = await resolve('California');

    expect(result).toMatchObject({ geographyType: 'state', stateFips: '06', fipsSummary: '06' });
    expect(requestedUrls[0]).toContain('State_County/MapServer/0');
    expect(requestedUrls).toHaveLength(1);
  });

  it('resolves "Texas" to the state, not Texas County, Oklahoma', async () => {
    queue({ features: [feature({ NAME: 'Texas', BASENAME: 'Texas', STATE: '48', STUSAB: 'TX' })] });

    const result = await resolve('Texas');

    expect(result).toMatchObject({ name: 'Texas', geographyType: 'state', stateFips: '48' });
    expect(result).not.toHaveProperty('countyFips');
  });

  it('resolves "New York" to the state — the city needs an explicit geography_type', async () => {
    queue({
      features: [feature({ NAME: 'New York', BASENAME: 'New York', STATE: '36', STUSAB: 'NY' })],
    });

    const asState = await resolve('New York');
    expect(asState).toMatchObject({ geographyType: 'state', stateFips: '36', fipsSummary: '36' });

    queue({
      features: [
        feature({
          NAME: 'West New York town',
          BASENAME: 'West New York',
          STATE: '34',
          PLACE: '79610',
        }),
        feature({
          NAME: 'New York Mills village',
          BASENAME: 'New York Mills',
          STATE: '36',
          PLACE: '51011',
        }),
        feature({ NAME: 'New York city', BASENAME: 'New York', STATE: '36', PLACE: '51000' }),
      ],
    });

    const asPlace = await resolve('New York', 'place');
    expect(asPlace).toMatchObject({ geographyType: 'place', placeFips: '51000' });
  });

  it('matches full state names exactly — "West Virginia University" is not a state', async () => {
    queue({ features: [] }, { features: [] });

    await expect(resolve('West Virginia University')).rejects.toMatchObject({
      data: { reason: 'no_match', attemptedTypes: ['place', 'county'] },
    });
    expect(requestedUrls[0]).toContain('Places_CouSub_ConCity_SubMCD');
  });

  it('keeps county keywords on the county layer', async () => {
    queue({
      features: [feature({ NAME: 'King County', BASENAME: 'King', STATE: '53', COUNTY: '033' })],
    });

    const result = await resolve('King County, WA');

    expect(result).toMatchObject({ geographyType: 'county', stateFips: '53', countyFips: '033' });
    expect(requestedUrls[0]).toContain('State_County/MapServer/1');
  });

  it.each([
    ['Marlborough, MA', '4', '25', 'Marlborough city'],
    ['Parishville, NY', '5', '36', 'Parishville CDP'],
  ])(
    'tries "%s" as a place — a keyword inside a word is not a keyword',
    async (name, layer, state, rowName) => {
      const basename = rowName.split(' ')[0] ?? '';
      route(
        `Places_CouSub_ConCity_SubMCD/MapServer/${layer}`,
        `UPPER(NAME) LIKE '%${basename.toUpperCase()}%' AND STATE='${state}'`,
        {
          features: [feature({ NAME: rowName, BASENAME: basename, STATE: state, PLACE: '38715' })],
        },
      );

      const result = await resolve(name);

      expect(result).toMatchObject({ name: rowName, geographyType: 'place', placeFips: '38715' });
      expect(requestedUrls[0]).toContain('Places_CouSub_ConCity_SubMCD/MapServer/4');
    },
  );

  it('tries a borough as a county first, then as a place', async () => {
    route(
      'Places_CouSub_ConCity_SubMCD/MapServer/4',
      "UPPER(NAME) LIKE '%STATE COLLEGE BOROUGH%' AND STATE='42'",
      {
        features: [
          feature({
            NAME: 'State College borough',
            BASENAME: 'State College',
            STATE: '42',
            PLACE: '73808',
          }),
        ],
      },
    );

    const result = await resolve('State College borough, PA');

    expect(result).toMatchObject({ geographyType: 'place', stateFips: '42', placeFips: '73808' });
    expect(requestedUrls[0]).toContain('State_County/MapServer/1');
  });

  it('keeps a county-equivalent borough on the county layer', async () => {
    queue({
      features: [
        feature({
          NAME: 'Kenai Peninsula Borough',
          BASENAME: 'Kenai Peninsula',
          STATE: '02',
          COUNTY: '122',
        }),
      ],
    });

    const result = await resolve('Kenai Peninsula Borough, AK');

    expect(result).toMatchObject({ geographyType: 'county', stateFips: '02', countyFips: '122' });
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('State_County/MapServer/1');
  });

  it('matches a bare two-letter abbreviation on STUSAB', async () => {
    queue({
      features: [
        feature({ NAME: 'Washington', BASENAME: 'Washington', STATE: '53', STUSAB: 'WA' }),
      ],
    });

    const result = await resolve('WA');

    expect(result).toMatchObject({ name: 'Washington', geographyType: 'state', stateFips: '53' });
    expect(decodeURIComponent(requestedUrls[0] ?? '')).toContain("STUSAB='WA'");
  });

  /**
   * #121: every name the resolver reads as a state — the 56 legal names and the four territory
   * aliases — with the postal code, FIPS code, and TIGERweb NAME the Census publishes for it. An
   * alias is no substring of the legal name ("U.S. Virgin Islands" of "United States Virgin
   * Islands"), so a NAME search cannot find it; the postal code does.
   */
  describe('a name from the state-name table resolves on STUSAB', () => {
    const STATE_NAMES: ReadonlyArray<[name: string, abbr: string, fips: string, legal: string]> = [
      ['Alabama', 'AL', '01', 'Alabama'],
      ['Alaska', 'AK', '02', 'Alaska'],
      ['Arizona', 'AZ', '04', 'Arizona'],
      ['Arkansas', 'AR', '05', 'Arkansas'],
      ['California', 'CA', '06', 'California'],
      ['Colorado', 'CO', '08', 'Colorado'],
      ['Connecticut', 'CT', '09', 'Connecticut'],
      ['Delaware', 'DE', '10', 'Delaware'],
      ['District of Columbia', 'DC', '11', 'District of Columbia'],
      ['Florida', 'FL', '12', 'Florida'],
      ['Georgia', 'GA', '13', 'Georgia'],
      ['Hawaii', 'HI', '15', 'Hawaii'],
      ['Idaho', 'ID', '16', 'Idaho'],
      ['Illinois', 'IL', '17', 'Illinois'],
      ['Indiana', 'IN', '18', 'Indiana'],
      ['Iowa', 'IA', '19', 'Iowa'],
      ['Kansas', 'KS', '20', 'Kansas'],
      ['Kentucky', 'KY', '21', 'Kentucky'],
      ['Louisiana', 'LA', '22', 'Louisiana'],
      ['Maine', 'ME', '23', 'Maine'],
      ['Maryland', 'MD', '24', 'Maryland'],
      ['Massachusetts', 'MA', '25', 'Massachusetts'],
      ['Michigan', 'MI', '26', 'Michigan'],
      ['Minnesota', 'MN', '27', 'Minnesota'],
      ['Mississippi', 'MS', '28', 'Mississippi'],
      ['Missouri', 'MO', '29', 'Missouri'],
      ['Montana', 'MT', '30', 'Montana'],
      ['Nebraska', 'NE', '31', 'Nebraska'],
      ['Nevada', 'NV', '32', 'Nevada'],
      ['New Hampshire', 'NH', '33', 'New Hampshire'],
      ['New Jersey', 'NJ', '34', 'New Jersey'],
      ['New Mexico', 'NM', '35', 'New Mexico'],
      ['New York', 'NY', '36', 'New York'],
      ['North Carolina', 'NC', '37', 'North Carolina'],
      ['North Dakota', 'ND', '38', 'North Dakota'],
      ['Ohio', 'OH', '39', 'Ohio'],
      ['Oklahoma', 'OK', '40', 'Oklahoma'],
      ['Oregon', 'OR', '41', 'Oregon'],
      ['Pennsylvania', 'PA', '42', 'Pennsylvania'],
      ['Rhode Island', 'RI', '44', 'Rhode Island'],
      ['South Carolina', 'SC', '45', 'South Carolina'],
      ['South Dakota', 'SD', '46', 'South Dakota'],
      ['Tennessee', 'TN', '47', 'Tennessee'],
      ['Texas', 'TX', '48', 'Texas'],
      ['Utah', 'UT', '49', 'Utah'],
      ['Vermont', 'VT', '50', 'Vermont'],
      ['Virginia', 'VA', '51', 'Virginia'],
      ['Washington', 'WA', '53', 'Washington'],
      ['West Virginia', 'WV', '54', 'West Virginia'],
      ['Wisconsin', 'WI', '55', 'Wisconsin'],
      ['Wyoming', 'WY', '56', 'Wyoming'],
      ['American Samoa', 'AS', '60', 'American Samoa'],
      ['Guam', 'GU', '66', 'Guam'],
      [
        'Commonwealth of the Northern Mariana Islands',
        'MP',
        '69',
        'Commonwealth of the Northern Mariana Islands',
      ],
      ['Puerto Rico', 'PR', '72', 'Puerto Rico'],
      ['United States Virgin Islands', 'VI', '78', 'United States Virgin Islands'],
      ['Northern Mariana Islands', 'MP', '69', 'Commonwealth of the Northern Mariana Islands'],
      ['US Virgin Islands', 'VI', '78', 'United States Virgin Islands'],
      ['U.S. Virgin Islands', 'VI', '78', 'United States Virgin Islands'],
      ['Virgin Islands', 'VI', '78', 'United States Virgin Islands'],
    ];

    /** The state layer answers its postal code with the state's row; any other query, no row. */
    const routeState = (abbr: string, fips: string, legal: string) =>
      route('State_County/MapServer/0', `STUSAB='${abbr}'`, {
        features: [feature({ NAME: legal, BASENAME: legal, STATE: fips, STUSAB: abbr })],
      });

    it.each(STATE_NAMES)(
      'auto-detects "%s" and resolves it by STUSAB %s to state %s',
      async (name, abbr, fips, legal) => {
        routeState(abbr, fips, legal);

        const result = await resolve(name);

        expect(result).toMatchObject({
          name: legal,
          geographyType: 'state',
          stateFips: fips,
          fipsSummary: fips,
        });
        expect(requestedUrls).toHaveLength(1);
        expect(requestedUrls[0]).toContain('State_County/MapServer/0');
        expect(whereClauses()).toEqual([`STUSAB='${abbr}'`]);
      },
    );

    it.each([
      ['U.S. Virgin Islands', 'VI', '78', 'United States Virgin Islands'],
      ['us virgin islands', 'VI', '78', 'United States Virgin Islands'],
      ['Virgin Islands', 'VI', '78', 'United States Virgin Islands'],
      ['US Virgin Islands', 'VI', '78', 'United States Virgin Islands'],
      ['Northern Mariana Islands', 'MP', '69', 'Commonwealth of the Northern Mariana Islands'],
      ['guam', 'GU', '66', 'Guam'],
    ])(
      'resolves "%s" at geography_type "state" by STUSAB %s to state %s',
      async (name, abbr, fips, legal) => {
        routeState(abbr, fips, legal);

        await expect(resolve(name, 'state')).resolves.toMatchObject({
          name: legal,
          geographyType: 'state',
          stateFips: fips,
        });
        expect(whereClauses()).toEqual([`STUSAB='${abbr}'`]);
      },
    );

    it('answers an alias exactly as its postal code', async () => {
      routeState('VI', '78', 'United States Virgin Islands');

      const byCode = await resolve('VI');
      const byAlias = await resolve('U.S. Virgin Islands');

      expect(byAlias).toEqual(byCode);
      expect(byAlias).toMatchObject({ stateFips: '78', fipsSummary: '78' });
    });

    it('keeps the NAME search for a name outside the table — "West Virginia University" at the state level is no state', async () => {
      const err = await resolve('West Virginia University', 'state').catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: ['state'] } });
      expect(whereClauses()).toEqual(["UPPER(NAME) LIKE '%WEST VIRGINIA UNIVERSITY%'"]);
    });

    it('keeps the NAME search and its ambiguous_name for "Carolina" at the state level', async () => {
      route('State_County/MapServer/0', "UPPER(NAME) LIKE '%CAROLINA%'", {
        features: [
          feature({
            NAME: 'North Carolina',
            BASENAME: 'North Carolina',
            STATE: '37',
            STUSAB: 'NC',
          }),
          feature({
            NAME: 'South Carolina',
            BASENAME: 'South Carolina',
            STATE: '45',
            STUSAB: 'SC',
          }),
        ],
      });

      const err = await resolve('Carolina', 'state').catch((e: unknown) => e);

      expect(err).toMatchObject({
        data: {
          reason: 'ambiguous_name',
          candidates: [
            { name: 'North Carolina', fipsSummary: '37' },
            { name: 'South Carolina', fipsSummary: '45' },
          ],
        },
      });
      expect(whereClauses()).toEqual(["UPPER(NAME) LIKE '%CAROLINA%'"]);
    });
  });

  it('requests BASENAME without geometry, and never STUSAB off the state layer', async () => {
    queue({
      features: [feature({ NAME: 'King County', BASENAME: 'King', STATE: '53', COUNTY: '033' })],
    });

    await resolve('King County, WA');

    const url = requestedUrls[0] ?? '';
    expect(url).toContain('outFields=NAME,BASENAME,STATE,COUNTY');
    expect(url).toContain('returnGeometry=false');
    expect(url).not.toContain('STUSAB');
  });
});

describe('GeographyService.resolveGeography — place-then-county fallback', () => {
  it('falls through to the county layer when the place layer has no rows', async () => {
    queue(
      { features: [] },
      { features: [] },
      {
        features: [
          feature({ NAME: 'Doña Ana County', BASENAME: 'Doña Ana', STATE: '35', COUNTY: '013' }),
        ],
      },
    );

    const result = await resolve('Doña Ana, NM');

    expect(result).toMatchObject({ geographyType: 'county', stateFips: '35', countyFips: '013' });
    expect(requestedUrls).toHaveLength(3);
    expect(requestedUrls[0]).toContain('Places_CouSub_ConCity_SubMCD/MapServer/4');
    expect(requestedUrls[1]).toContain('Places_CouSub_ConCity_SubMCD/MapServer/5');
    expect(requestedUrls[2]).toContain('State_County/MapServer/1');
  });

  it('does not fall back when the caller pinned geography_type', async () => {
    queue({ features: [] });

    await expect(resolve('Nowhere', 'place')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match', attemptedTypes: ['place'] },
    });
    // Name-variant retries stay on the pinned level's two layers; the county layer is never
    // reached.
    expect(requestedUrls.length).toBeGreaterThan(0);
    for (const url of requestedUrls) {
      expect(url).toMatch(/Places_CouSub_ConCity_SubMCD\/MapServer\/[45]\//);
    }
  });

  it('no_match names the state instead of asking for an abbreviation already supplied', async () => {
    queue({ features: [] }, { features: [] });

    const err = await resolve('Nonexistent Place XYZ, WA').catch((e: unknown) => e);
    const { message, data } = err as { message: string; data: { recovery: { hint: string } } };

    // #62: the parsed place and state are the diagnosis, so the message carries them once.
    expect(message).toBe('No place or county named "Nonexistent Place XYZ" exists in WA.');
    expect(data.recovery.hint).toContain('geography_type');
    expect(data.recovery.hint).not.toContain('WA');
    expect(data.recovery.hint).not.toContain('Nonexistent');
    expect(data.recovery.hint).not.toContain('Add the state abbreviation');
  });

  /** #62's reproduction: the hint used to open by restating the miss the message had stated. */
  it('states a county miss once, in the message, and keeps only the steps in the hint', async () => {
    const err = await resolve('Chatham County, WA', 'county').catch((e: unknown) => e);
    const { message, data } = err as { message: string; data: { recovery: { hint: string } } };

    expect(message).toBe('No county named "Chatham County" exists in WA.');
    // The level just tried is the miss, so county is not among the levels offered.
    expect(data.recovery.hint).toBe(
      'Check the spelling, set geography_type to search a different level (state, county subdivision, place, tract, metropolitan statistical area/micropolitan statistical area, combined statistical area, consolidated city, zip code tabulation area, economic place), or pass a full street address.',
    );
  });

  it('no_match asks for a state abbreviation when the name has none', async () => {
    queue({ features: [] }, { features: [] });

    const err = await resolve('Nonexistent Place XYZ').catch((e: unknown) => e);
    const hint = (err as { data: { recovery: { hint: string } } }).data.recovery.hint;

    expect(hint).toContain('Add the state abbreviation');
  });

  it.each([
    ['Northeast', '1'],
    ['Midwest Region', '2'],
    ['south region', '3'],
    ['West Region', '4'],
  ])('no_match gives the code of the Census region "%s"', async (name, code) => {
    queue(...Array.from({ length: 8 }, () => ({ features: [] })));

    await expect(resolve(name)).rejects.toMatchObject({
      data: {
        reason: 'no_match',
        recovery: {
          hint: `Census regions have no name lookup. Query this one at geography_level "region" with geography_fips "${code}". census_list_geographies shows whether a dataset publishes regions.`,
        },
      },
    });
  });

  /**
   * A name searched at the state level is itself the state, so a state abbreviation added after a
   * comma only scopes the same search to a state again — the hint has to name a step that changes
   * the request.
   */
  describe('a state-level no_match never asks for the state abbreviation', () => {
    const OTHER_LEVELS =
      'county, county subdivision, place, tract, metropolitan statistical area/micropolitan statistical area, combined statistical area, consolidated city, zip code tabulation area, economic place';
    const failureOf = async (name: string, type?: GeographyType) => {
      const err = await resolve(name, type).catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_match', attemptedTypes: ['state'] },
      });
      const { message, data } = err as { message: string; data: { recovery: { hint: string } } };
      return { message, hint: data.recovery.hint };
    };

    it.each([
      ['XX', undefined],
      ['Wshington', 'state' as const],
    ])(
      'asks "%s" for the full state name or postal abbreviation',
      async (name, type: GeographyType | undefined) => {
        const { message, hint } = await failureOf(name, type);

        expect(message).toBe(`No state matched "${name}".`);
        expect(hint).not.toContain('Add the state abbreviation');
        expect(hint).toBe(
          `Check the spelling, or pass the full state name or its two-letter postal abbreviation (e.g., "Washington" or "WA"), set geography_type to search a different level (${OTHER_LEVELS}), or pass a full street address.`,
        );
      },
    );

    it.each([
      ['U.S. Virgin Islands', 'VI', '78'],
      ['Guam', 'GU', '66'],
      ['WA', 'WA', '53'],
    ])(
      'gives the FIPS code of "%s" when TIGERweb has no row for postal code %s',
      async (name, abbr, fips) => {
        // TIGERweb answers every query, STUSAB='<abbr>' included, with no row.
        const { message, hint } = await failureOf(name);

        expect(whereClauses()).toEqual([`STUSAB='${abbr}'`]);
        expect(message).toBe(
          `No state matched "${name}": TIGERweb returned no row for postal code ${abbr}.`,
        );
        expect(hint).not.toContain('Add the state abbreviation');
        expect(hint).toBe(
          `${abbr} is state FIPS "${fips}", which census_query_data and census_compare_geographies take with no resolution — as geography_fips at geography_level "state", or as parent_fips or within — or retry the resolution later.`,
        );
      },
    );
  });
});

/**
 * #149: congressional, state legislative, and school districts, urban areas, and American Indian,
 * Alaska Native, and Hawaiian home land areas have no TIGERweb name lookup here, so an auto-detected
 * miss names the census_query_data listing that reaches them.
 */
describe('GeographyService.resolveGeography — no_match routes to the levels with no name lookup (#149)', () => {
  const failureOf = async (name: string, type?: GeographyType, countyFips?: string) => {
    const err = await resolve(name, type, countyFips).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'no_match' } });
    const { message, data } = err as { message: string; data: { recovery: { hint: string } } };
    return { message, hint: data.recovery.hint };
  };
  const levelsBut = (...tried: string[]) =>
    [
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
    ]
      .filter((level) => !tried.includes(level))
      .join(', ');
  const PLACE_CHAIN_OTHERS = levelsBut('place', 'county');

  /** The hints the issue lists as unchanged, and the misses on the other side of each new rule. */
  describe('unchanged', () => {
    it('keeps the hint of a ZIP with no ZCTA', async () => {
      expect(await failureOf('98111')).toEqual({
        message:
          'No ZIP Code Tabulation Area (ZCTA) has the code "98111" — it was checked only as a ZCTA, not as a ZIP.',
        hint: 'cbp publishes ZIP-level data by the ZIP itself: pass the ZIP as geography_fips with geography_level "zip code" — it needs no resolution.',
      });
    });

    it('keeps the hint of a New York City borough ruled out by its county scope', async () => {
      const { hint } = await failureOf('Brooklyn, NY', undefined, '061');

      expect(hint).toBe(
        'It is the New York City borough coextensive with Kings County (county 047), so drop county_fips or change it to 047.',
      );
    });

    it('keeps the hint of a statistical area', async () => {
      const { hint } = await failureOf(
        'Nowhere-Else, CO',
        'metropolitan statistical area/micropolitan statistical area',
      );

      expect(hint).toBe(
        'Check the spelling, or name the area by a single city it contains, as in "Seattle, WA" for the Seattle-Tacoma-Bellevue metro area.',
      );
    });

    it('keeps the hint of an economic place', async () => {
      const { hint } = await failureOf('Krupp, WA', 'economic place');

      expect(hint).toBe(
        'Economic places are the incorporated places, census-designated places, and county subdivisions with 2,500 or more residents or jobs, plus each county\'s remainder ("Balance of Adams County"), which holds the establishments of every smaller place in it. Check the spelling, or resolve "Balance of <county> County" for a smaller place.',
      );
    });

    it.each(['Vancouver, BC', 'Seattle School District, BC', 'WA-07, BC'])(
      'keeps the hint of a suffix that names no state on "%s"',
      async (name) => {
        const { hint } = await failureOf(name);

        expect(hint).toBe(
          `Census geographies cover only the 50 states, DC, and the five territories (AS, GU, MP, PR, VI), so a place outside them has none. For a US geography, replace the suffix with its state's postal code (e.g., "Portland, OR"), set geography_type to search a different level (${PLACE_CHAIN_OTHERS}), or pass a full street address.`,
        );
      },
    );

    it('keeps the hint of a name searched only at the state level', async () => {
      const { hint } = await failureOf('XX');

      expect(hint).toBe(
        `Check the spelling, or pass the full state name or its two-letter postal abbreviation (e.g., "Washington" or "WA"), set geography_type to search a different level (${levelsBut('state')}), or pass a full street address.`,
      );
    });

    it.each([
      ['Seattle School District, WA', 'place'],
      ['Navajo Nation Reservation', 'county'],
      ['Seattle urban area, WA', 'county subdivision'],
    ] as const)('keeps the hint of "%s" at an explicit %s level', async (name, level) => {
      const { hint } = await failureOf(name, level);

      expect(hint).toBe(
        `${name.includes(',') ? 'Check the spelling' : 'Add the state abbreviation (e.g., "Springfield, IL")'}, set geography_type to search a different level (${levelsBut(level)}), or pass a full street address.`,
      );
    });

    it('keeps the hint of "WA-07" at an explicit level', async () => {
      const { hint } = await failureOf('WA-07', 'place');

      expect(hint).toBe(
        `Add the state abbreviation (e.g., "Springfield, IL"), set geography_type to search a different level (${levelsBut('place')}), or pass a full street address.`,
      );
    });

    it.each([
      ['Nowhere County, WA', ['county', 'place']],
      ['Census Tract 9999, WA', ['tract']],
      ['Nowhere Borough, AK', ['county', 'place']],
    ])(
      'keeps the hint of an auto-detected miss of "%s" that shows no level, off the place chain',
      async (name, tried) => {
        const { hint } = await failureOf(name);

        expect(hint).toBe(
          `Check the spelling, set geography_type to search a different level (${levelsBut(...tried)}), or pass a full street address.`,
        );
      },
    );
  });

  /** Every level the tool cannot name, each with the parent census_query_data takes it under. */
  const everyLevel = (parent: string) =>
    `Congressional, state legislative, and school districts, urban areas, and American Indian, Alaska Native, and Hawaiian home land areas have no name lookup: census_query_data lists each one's name and code with variables GEO_ID, geography_fips "*", and limit 500, paged with offset until the name appears, at geography_level "congressional district", "state legislative district (upper chamber)", "state legislative district (lower chamber)", "school district (unified)", "school district (elementary)", or "school district (secondary)" with ${parent}, or "urban area" or "american indian area/alaska native area/hawaiian home land" with no parent_fips.`;
  const ANY_STATE = "parent_fips set to the state's two-digit FIPS code";

  describe('a name that shows no level, missed on the place chain', () => {
    it('names every level with the listing that reaches it for "Navajo Nation"', async () => {
      expect(await failureOf('Navajo Nation')).toEqual({
        message: 'No place or county matched "Navajo Nation".',
        hint: `Add the state abbreviation (e.g., "Springfield, IL"), set geography_type to search a different level (${PLACE_CHAIN_OTHERS}), or pass a full street address. ${everyLevel(ANY_STATE)}`,
      });
    });

    it.each([
      ['Navajo Nation, AZ', '04', ['place', 'county']],
      ['Nowhere Special, CT', '09', ['place', 'county', 'county subdivision']],
      ['District 7, MD', '24', ['place', 'county']],
    ])('gives "%s" the state FIPS %s as the parent', async (name, fips, tried) => {
      const { hint } = await failureOf(name);

      expect(hint).toBe(
        `Check the spelling, set geography_type to search a different level (${levelsBut(...tried)}), or pass a full street address. ${everyLevel(`parent_fips "${fips}"`)}`,
      );
    });

    it.each([
      'Urbana',
      'Schoolcraft',
      'Senate Hall',
      'Assembly Point',
      'House Springs',
      'District Heights',
      'Congress',
      'Pueblo of Acoma',
      'Los Angeles Unified',
      'Rancher Estates',
      'Reservoir Hill',
    ])('reads no level into "%s", a name a level word only touches', async (name) => {
      const { hint } = await failureOf(name);

      expect(hint).toMatch(/^Add the state abbreviation/);
      expect(hint.endsWith(everyLevel(ANY_STATE))).toBe(true);
    });
  });

  /** The route a name that shows its level gets, then the steps every other miss gets. */
  const thenGeneric = (route: string, name: string, tried: string[]) =>
    `${route} Otherwise, ${name.includes(',') ? 'check the spelling' : 'add the state abbreviation (e.g., "Springfield, IL")'}, set geography_type to search a different level (${levelsBut(...tried)}), or pass a full street address.`;

  describe('a name that shows its level', () => {
    const urban =
      'Urban areas have no name lookup: census_query_data at geography_level "urban area" with variables GEO_ID, geography_fips "*", limit 500, and no parent_fips lists each one\'s name and code — page with offset until the name appears.';
    const tribal =
      'American Indian, Alaska Native, and Hawaiian home land areas have no name lookup: census_query_data at geography_level "american indian area/alaska native area/hawaiian home land" with variables GEO_ID, geography_fips "*", limit 500, and no parent_fips lists each one\'s name and code — page with offset until the name appears.';
    const school = (parent: string) =>
      `School districts have no name lookup: census_query_data at geography_level "school district (unified)", "school district (elementary)", or "school district (secondary)" with variables GEO_ID, ${parent}, geography_fips "*", and limit 500 lists each one's name and code — page with offset until the name appears. A street address inside the district resolves to its code.`;
    const congressional = (parent: string) =>
      `Congressional districts have no name lookup: census_query_data at geography_level "congressional district" with variables GEO_ID, ${parent}, geography_fips "*", and limit 500 lists each one's name and code — page with offset until the name appears. A numbered district's code is its number in two digits ("07" for District 7). A street address inside the district resolves to its code.`;
    const legislative = (chambers: string, parent: string) =>
      `State legislative districts have no name lookup: census_query_data at geography_level ${chambers} with variables GEO_ID, ${parent}, geography_fips "*", and limit 500 lists each one's name and code — page with offset until the name appears. A street address inside the district resolves to its code.`;
    const UPPER = '"state legislative district (upper chamber)"';
    const LOWER = '"state legislative district (lower chamber)"';
    const WA = 'parent_fips "53"';

    it('points "Seattle urban area" at the urban area level, with no parent', async () => {
      expect(await failureOf('Seattle urban area')).toEqual({
        message: 'No place or county matched "Seattle urban area".',
        hint: thenGeneric(urban, 'Seattle urban area', ['place', 'county']),
      });
    });

    it('points "Seattle School District, WA" at the school district levels under state 53', async () => {
      expect(await failureOf('Seattle School District, WA')).toEqual({
        message: 'No place or county named "Seattle School District" exists in WA.',
        hint: thenGeneric(school(WA), 'Seattle School District, WA', ['place', 'county']),
      });
    });

    it.each([
      // Congressional districts, as the Census names them and as a caller writes them.
      ['Congressional District 7 (119th Congress), Washington', congressional(WA)],
      ['congressional districts, wa', congressional(WA)],
      ['CONGRESSIONAL DISTRICT 7', congressional(ANY_STATE)],
      ['U.S. House District 7, WA', congressional(WA)],
      ['US House District 7, WA', congressional(WA)],
      // State legislative districts: both chambers, or the one the name gives.
      ['Legislative District 36, WA', legislative(`${UPPER} or ${LOWER}`, WA)],
      [
        'State Legislative District 3 (2024); Maryland',
        legislative(`${UPPER} or ${LOWER}`, ANY_STATE),
      ],
      ['State Senate District 1, Nebraska', legislative(UPPER, 'parent_fips "31"')],
      ['senate districts', legislative(UPPER, ANY_STATE)],
      ['Assembly District 1 (2024), California', legislative(LOWER, 'parent_fips "06"')],
      ['State House District 12, NH', legislative(LOWER, 'parent_fips "33"')],
      ['House District 12', legislative(LOWER, ANY_STATE)],
      // School districts, in every form the three levels name them.
      ['Seattle Public Schools, WA', school(WA)],
      ['Geyser K-12 Schools, MT', school('parent_fips "30"')],
      ['School District of Philadelphia, PA', school('parent_fips "42"')],
      ['Seattle School Dist. No. 1, WA', school(WA)],
      ['Clarkdale-Jerome Elementary District, AZ', school('parent_fips "04"')],
      ['Phoenix Union High School District', school(ANY_STATE)],
      ['Austin ISD, TX', school('parent_fips "48"')],
      ['Wichita USD 259', school(ANY_STATE)],
      ['seattle school districts', school(ANY_STATE)],
      // Urban areas, by the 2020 name and the earlier urbanized areas and urban clusters.
      ['Abbeville, LA Urban Area (2020)', urban],
      ['Seattle Urbanized Area', urban],
      ['Ellensburg urban cluster', urban],
      ['URBAN AREAS', urban],
      // American Indian, Alaska Native, and Hawaiian home land areas.
      ['Fort Peck Reservation, MT', tribal],
      ['Agua Caliente Indian Reservation and Off-Reservation Trust Land, CA', tribal],
      ['Alturas Rancheria', tribal],
      ['Anahola Hawaiian Home Lands, HI', tribal],
      ['Akiak ANVSA, AK', tribal],
      ['Cherokee OTSA', tribal],
      ['Lumbee SDTSA', tribal],
      ['Mowa Choctaw TDSA', tribal],
      ['Indian reservations', tribal],
    ])('points "%s" at its level', async (name, route) => {
      const { hint } = await failureOf(name);

      expect(hint.startsWith(`${route} Otherwise, `)).toBe(true);
    });

    it.each([
      ['Pima County School District, AZ', ['county'], school('parent_fips "04"')],
      [
        'Kodiak Island Borough School District, AK',
        ['county', 'place'],
        school('parent_fips "02"'),
      ],
      ['Lummi Reservation, WA', ['place', 'county'], tribal],
    ])('points "%s" at its level off the place chain too', async (name, tried, route) => {
      const { hint } = await failureOf(name);

      expect(hint).toBe(thenGeneric(route, name, tried));
    });

    it('keeps the county scope among the steps after the route', async () => {
      const { message, hint } = await failureOf('Seattle School District, WA', undefined, '033');

      expect(message).toBe('No county named "Seattle School District" has code 033 in WA.');
      expect(hint).toBe(
        `${school(WA)} Otherwise, check the spelling, drop county_fips, set geography_type to search a different level (${levelsBut('county')}), or pass a full street address.`,
      );
    });
  });

  describe('a congressional district written as its state and number', () => {
    const direct = (fips: string, district: string) =>
      `It reads as a congressional district: census_query_data at geography_level "congressional district" with parent_fips "${fips}" and geography_fips "${district}" queries it directly.`;

    it('gives "WA-07" the direct call', async () => {
      expect(await failureOf('WA-07')).toEqual({
        message: 'No place or county matched "WA-07".',
        hint: direct('53', '07'),
      });
    });

    it.each([
      ['WA-7', '53', '07'],
      ['wa-07', '53', '07'],
      ['WA - 07', '53', '07'],
      ['WA–07', '53', '07'],
      ['WA-07.', '53', '07'],
      ['TX-37', '48', '37'],
      ['AK-00', '02', '00'],
      ['CM-01', '69', '01'],
    ])('reads "%s" as state %s, district %s', async (name, fips, district) => {
      const { hint } = await failureOf(name);

      expect(hint).toBe(direct(fips, district));
    });

    it.each([
      ['AK-AL', '02'],
      ['wy-al', '56'],
    ])('lists the districts of state %s for the at-large "%s"', async (name, fips) => {
      const { hint } = await failureOf(name);

      expect(hint).toBe(
        `It reads as an at-large congressional district: census_query_data at geography_level "congressional district" with parent_fips "${fips}" and geography_fips "*" returns the state's districts — a state with an at-large seat has only that one.`,
      );
    });

    it.each(['XX-07', 'WA-123', 'WA-', 'WA07', '07-WA', 'WAS-07', 'WA-07 Seattle', 'W-07'])(
      'reads no district into "%s"',
      async (name) => {
        const { hint } = await failureOf(name);

        expect(hint).not.toContain('It reads as');
        expect(hint.endsWith(everyLevel(ANY_STATE))).toBe(true);
      },
    );
  });

  /**
   * The level words and the "WA-07" form are read off the caller's name, which no schema bounds, on
   * every auto-detected miss. Each measurement is one resolution down the whole place chain — its
   * TIGERweb requests answered with no rows — so the scan is timed where it runs.
   */
  describe('time linear in the length of the name', () => {
    const BASE_CHARS = 5_000;
    const MAX_CALL_MS = 400;

    const cpuMs = async (name: string) => {
      const started = process.threadCpuUsage();
      await resolve(name).catch(() => undefined);
      const { user, system } = process.threadCpuUsage(started);
      return (user + system) / 1000;
    };

    it.each([
      // Every word opens a phrase of the table and none completes it.
      [
        'words that open a level phrase',
        (chars: number) => `${'school congressional u s '.repeat(chars / 25)}x`,
      ],
      ['a plural cut short', (chars: number) => `${'urban areax '.repeat(chars / 12)}x`],
      ['a long digit run after a state', (chars: number) => `WA-${'7'.repeat(chars)}`],
      ['repeated state-and-number openers', (chars: number) => `${'WA - 0'.repeat(chars / 6)}x`],
      ['breaks throughout', (chars: number) => `a${'  \r\n'.repeat(chars / 4)}x`],
      ['one long line ending in a break', (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`],
    ])(
      'grows linearly on %s, doubling from 5,000 to 320,000 characters',
      async (_shape, build) => {
        const base = build(BASE_CHARS);
        for (let chars = BASE_CHARS * 2; chars <= BASE_CHARS * 64; chars *= 2) {
          const large = build(chars);
          // The baseline is timed again beside each run, and the least of the runs is kept: a pause
          // or a slower core only ever adds time.
          let leastGrowth = Number.POSITIVE_INFINITY;
          let leastMs = Number.POSITIVE_INFINITY;
          for (let run = 0; run < 5; run++) {
            const baseMs = await cpuMs(base);
            const largeMs = await cpuMs(large);
            leastMs = Math.min(leastMs, largeMs);
            leastGrowth = Math.min(leastGrowth, largeMs / Math.max(baseMs, 0.001));
          }
          expect(leastMs, `${chars} characters`).toBeLessThan(MAX_CALL_MS);
          expect(leastGrowth, `${chars} characters`).toBeLessThan(4 * (chars / BASE_CHARS));
        }
      },
      0,
    );
  });

  describe('over census_resolve_geography', () => {
    const errorOf = (result: {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean | undefined;
      structuredContent?: unknown;
    }) => {
      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: {
          code: number;
          message: string;
          data: { reason: string; recovery: { hint: string } };
        };
      };
      return { error, text: result.content.map((c) => c.text ?? '').join('\n') };
    };

    it('renders the listing step on both surfaces, its "*" as code in content[]', async () => {
      const { error, text } = errorOf(
        await runToolContract(censusResolveGeography, { name: 'Navajo Nation' }),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: 'No place or county matched "Navajo Nation".',
        data: { reason: 'no_match' },
      });
      expect(error.data.recovery.hint.endsWith(everyLevel(ANY_STATE))).toBe(true);
      // A CommonMark parse of content[] reads back the hint, with each "*" a code span to copy.
      expect(readParagraphs(text)).toContain(
        `Recovery: ${error.data.recovery.hint.replaceAll('"*"', '"«code_inline:*»"')}`,
      );
    });

    it('renders the direct call of "WA-07" on both surfaces', async () => {
      const { error, text } = errorOf(
        await runToolContract(censusResolveGeography, { name: 'WA-07' }),
      );

      const hint =
        'It reads as a congressional district: census_query_data at geography_level "congressional district" with parent_fips "53" and geography_fips "07" queries it directly.';
      expect(error.data.recovery.hint).toBe(hint);
      expect(readParagraphs(text)).toContain(`Recovery: ${hint}`);
    });

    it('asks for no more rows a page than census_query_data serves', async () => {
      const { hint } = await failureOf('Navajo Nation');
      const limit = hint.match(/limit (\d+)/)?.[1];
      const { description } = (censusQueryData.input.toJSONSchema().properties?.limit ?? {}) as {
        description?: string;
      };

      expect(limit).toBeDefined();
      expect(description).toContain(`a larger value returns at most ${limit} `);
    });
  });

  it('answers a name with a level word that TIGERweb holds, never reaching the hint', async () => {
    table('Places_CouSub_ConCity_SubMCD/MapServer/1', {
      NAME: 'Onondaga Nation Reservation',
      BASENAME: 'Onondaga Nation Reservation',
      STATE: '36',
      COUNTY: '067',
      COUSUB: '54452',
      FUNCSTAT: 'F',
    });
    table('Places_CouSub_ConCity_SubMCD/MapServer/5', {
      NAME: 'Starr School CDP',
      BASENAME: 'Starr School',
      STATE: '30',
      PLACE: '70900',
    });
    table('Places_CouSub_ConCity_SubMCD/MapServer/4', {
      NAME: 'District Heights city',
      BASENAME: 'District Heights',
      STATE: '24',
      PLACE: '23400',
    });

    await expect(resolve('Onondaga Nation Reservation, NY')).resolves.toMatchObject({
      geographyType: 'county subdivision',
      countySubdivisionFips: '54452',
    });
    await expect(resolve('Starr School, MT')).resolves.toMatchObject({ placeFips: '70900' });
    await expect(resolve('District Heights, MD')).resolves.toMatchObject({ placeFips: '23400' });
  });
});

describe('GeographyService.resolveGeography — census-designated places', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDP = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const COUNTIES = 'State_County/MapServer/1';
  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) =>
    feature({ NAME, BASENAME, STATE, PLACE });

  it('searches incorporated places and CDPs together and flags the CDP', async () => {
    const where = "UPPER(NAME) LIKE '%BETHESDA%' AND STATE='24'";
    route(CDP, where, {
      features: [
        place('Bethesda CDP', 'Bethesda', '24', '07125'),
        place('North Bethesda CDP', 'North Bethesda', '24', '56337'),
      ],
    });

    const result = await resolve('Bethesda, MD');

    expect(result).toEqual({
      name: 'Bethesda CDP',
      geographyType: 'place',
      stateFips: '24',
      placeFips: '07125',
      fipsSummary: '07125',
      censusDesignatedPlace: true,
    });
    expect(requestedUrls.filter((u) => u.includes(INCORPORATED))).toHaveLength(1);
    expect(requestedUrls.filter((u) => u.includes(CDP))).toHaveLength(1);
  });

  it('never flags an incorporated place as a CDP', async () => {
    route(INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
      features: [place('Seattle city', 'Seattle', '53', '63000')],
    });

    const result = await resolve('Seattle, WA');

    expect(result).toMatchObject({ placeFips: '63000' });
    expect(result).not.toHaveProperty('censusDesignatedPlace');
  });

  /**
   * The place level is the incorporated places and CDPs together, but a CDP is a statistical
   * area, so an incorporated place named exactly the term is the answer over any same-named CDP:
   * without that, every city sharing its name with a CDP anywhere ("Tacoma", "Mountain View,
   * CA") stops resolving.
   */
  it('prefers an incorporated place over a same-named CDP in the same state', async () => {
    const where = "UPPER(NAME) LIKE '%PARADISE%' AND STATE='06'";
    route(INCORPORATED, where, { features: [place('Paradise town', 'Paradise', '06', '55520')] });
    route(CDP, where, { features: [place('Paradise CDP', 'Paradise', '06', '55528')] });

    const result = await resolve('Paradise, CA');

    expect(result).toMatchObject({ name: 'Paradise town', placeFips: '55520' });
    expect(result).not.toHaveProperty('censusDesignatedPlace');
  });

  it('prefers an incorporated place over same-named CDPs in other states for a bare name', async () => {
    const where = "UPPER(NAME) LIKE '%BETHESDA%'";
    route(INCORPORATED, where, {
      features: [place('Bethesda village', 'Bethesda', '39', '06138')],
    });
    route(CDP, where, {
      features: [
        place('Bethesda CDP', 'Bethesda', '05', '05770'),
        place('Bethesda CDP', 'Bethesda', '24', '07125'),
        place('North Bethesda CDP', 'North Bethesda', '24', '56337'),
      ],
    });

    await expect(resolve('Bethesda')).resolves.toMatchObject({
      name: 'Bethesda village',
      stateFips: '39',
      placeFips: '06138',
    });
  });

  it('reports a bare name only CDPs share as ambiguous_name', async () => {
    route(CDP, "UPPER(NAME) LIKE '%CALVERTON%'", {
      features: [
        place('Calverton CDP', 'Calverton', '24', '12350'),
        place('Calverton CDP', 'Calverton', '36', '11781'),
      ],
    });

    const err = await resolve('Calverton').catch((e: unknown) => e);
    const { data } = err as {
      data: { reason: string; candidates: Array<{ fipsSummary: string; stateAbbr: string }> };
    };

    expect(data.reason).toBe('ambiguous_name');
    expect(data.candidates.map((c) => `${c.stateAbbr} ${c.fipsSummary}`)).toEqual([
      'MD 12350',
      'NY 11781',
    ]);
  });

  it('lets an exactly-named county outrank an exactly-named CDP', async () => {
    const where = "UPPER(NAME) LIKE '%ARLINGTON%' AND STATE='51'";
    route(CDP, where, { features: [place('Arlington CDP', 'Arlington', '51', '03000')] });
    route(COUNTIES, where, {
      features: [
        feature({ NAME: 'Arlington County', BASENAME: 'Arlington', STATE: '51', COUNTY: '013' }),
      ],
    });

    const result = await resolve('Arlington, VA');

    expect(result).toMatchObject({
      geographyType: 'county',
      countyFips: '013',
      fipsSummary: '013',
    });
    expect(result).not.toHaveProperty('censusDesignatedPlace');
  });

  it('keeps an exactly-named CDP over a county that only contains the name', async () => {
    const where = "UPPER(NAME) LIKE '%CHESTER%' AND STATE='51'";
    route(CDP, where, { features: [place('Chester CDP', 'Chester', '51', '16096')] });
    route(COUNTIES, where, {
      features: [
        feature({
          NAME: 'Chesterfield County',
          BASENAME: 'Chesterfield',
          STATE: '51',
          COUNTY: '041',
        }),
      ],
    });

    await expect(resolve('Chester, VA')).resolves.toMatchObject({
      geographyType: 'place',
      placeFips: '16096',
      censusDesignatedPlace: true,
    });
  });

  it('still answers with the CDP when place is the only level asked for', async () => {
    route(CDP, "UPPER(NAME) LIKE '%ARLINGTON%' AND STATE='51'", {
      features: [place('Arlington CDP', 'Arlington', '51', '03000')],
    });

    await expect(resolve('Arlington, VA', 'place')).resolves.toMatchObject({
      placeFips: '03000',
      censusDesignatedPlace: true,
    });
    expect(requestedUrls.some((u) => u.includes(COUNTIES))).toBe(false);
  });

  it('ranks a respelled county over a respelled CDP the same way', async () => {
    const accented = wildcardWhere(['D_______'], " AND STATE='35'");
    route(CDP, accented, { features: [place('Doña Ana CDP', 'Doña Ana', '35', '21240')] });
    route(COUNTIES, accented, {
      features: [
        feature({ NAME: 'Doña Ana County', BASENAME: 'Doña Ana', STATE: '35', COUNTY: '013' }),
      ],
    });

    await expect(resolve('Dona Ana, NM')).resolves.toMatchObject({
      geographyType: 'county',
      countyFips: '013',
    });
  });

  it('scopes both layers by the state, so a CDP elsewhere never displaces the city', async () => {
    route(INCORPORATED, "UPPER(NAME) LIKE '%BETHESDA%' AND STATE='39'", {
      features: [place('Bethesda village', 'Bethesda', '39', '05858')],
    });
    // Answered only unscoped — reached solely if the CDP query dropped the state scope.
    route(CDP, "UPPER(NAME) LIKE '%BETHESDA%'", {
      features: [place('Bethesda CDP', 'Bethesda', '24', '07125')],
    });

    const result = await resolve('Bethesda, OH');

    expect(result).toMatchObject({ name: 'Bethesda village', placeFips: '05858' });
    expect(whereClauses()).toEqual([
      "UPPER(NAME) LIKE '%BETHESDA%' AND STATE='39'",
      "UPPER(NAME) LIKE '%BETHESDA%' AND STATE='39'",
    ]);
  });

  /**
   * A CDP whose name only contains the term ("Kingston CDP" for "King") is a weaker match than a
   * county named exactly that, so it must not stop the chain the way an exact place does.
   */
  it('lets an exactly-named county outrank a CDP that only contains the name', async () => {
    const where = "UPPER(NAME) LIKE '%KING%' AND STATE='53'";
    route(CDP, where, { features: [place('Kingston CDP', 'Kingston', '53', '35870')] });
    route(COUNTIES, where, {
      features: [feature({ NAME: 'King County', BASENAME: 'King', STATE: '53', COUNTY: '033' })],
    });

    await expect(resolve('King, WA')).resolves.toMatchObject({
      geographyType: 'county',
      countyFips: '033',
    });
  });

  it('lets an exactly-named county outrank several CDPs that only contain the name', async () => {
    const where = "UPPER(NAME) LIKE '%HONOLULU%' AND STATE='15'";
    route(CDP, where, {
      features: [
        place('East Honolulu CDP', 'East Honolulu', '15', '17985'),
        place('Urban Honolulu CDP', 'Urban Honolulu', '15', '71550'),
      ],
    });
    route(COUNTIES, where, {
      features: [
        feature({ NAME: 'Honolulu County', BASENAME: 'Honolulu', STATE: '15', COUNTY: '003' }),
      ],
    });

    await expect(resolve('Honolulu, HI')).resolves.toMatchObject({
      geographyType: 'county',
      countyFips: '003',
    });
  });

  it('keeps a place that only contains the name when no county matches exactly', async () => {
    route(INCORPORATED, "UPPER(NAME) LIKE '%WINSTON%' AND STATE='37'", {
      features: [place('Winston-Salem city', 'Winston-Salem', '37', '75000')],
    });

    await expect(resolve('Winston, NC')).resolves.toMatchObject({
      geographyType: 'place',
      placeFips: '75000',
    });
  });

  it('keeps an ambiguous partial place match when no county matches exactly', async () => {
    const where = "UPPER(NAME) LIKE '%LOUDOUN%' AND STATE='51'";
    route(CDP, where, {
      features: [
        place('One Loudoun CDP', 'One Loudoun', '51', '59475'),
        place('Loudoun Valley Estates CDP', 'Loudoun Valley Estates', '51', '47225'),
      ],
    });

    await expect(resolve('Loudoun, VA')).rejects.toMatchObject({
      data: { reason: 'ambiguous_name' },
    });
  });
});

describe('GeographyService.resolveGeography — exact-name preference', () => {
  it('prefers the exactly-named place over a longer LIKE match', async () => {
    queue({
      features: [
        feature({
          NAME: 'North Kansas City city',
          BASENAME: 'North Kansas City',
          STATE: '29',
          PLACE: '53102',
        }),
        feature({ NAME: 'Kansas City city', BASENAME: 'Kansas City', STATE: '29', PLACE: '38000' }),
      ],
    });

    const result = await resolve('Kansas City, MO');

    expect(result).toMatchObject({ name: 'Kansas City city', placeFips: '38000' });
  });

  it('resolves a bare city name that would otherwise be ambiguous', async () => {
    queue({
      features: [
        feature({ NAME: 'New Chicago town', BASENAME: 'New Chicago', STATE: '18', PLACE: '52776' }),
        feature({
          NAME: 'Chicago Ridge village',
          BASENAME: 'Chicago Ridge',
          STATE: '17',
          PLACE: '14065',
        }),
        feature({
          NAME: 'North Chicago city',
          BASENAME: 'North Chicago',
          STATE: '17',
          PLACE: '53559',
        }),
        feature({
          NAME: 'West Chicago city',
          BASENAME: 'West Chicago',
          STATE: '17',
          PLACE: '80060',
        }),
        feature({ NAME: 'Chicago city', BASENAME: 'Chicago', STATE: '17', PLACE: '14000' }),
      ],
    });

    const result = await resolve('Chicago');

    expect(result).toMatchObject({ name: 'Chicago city', stateFips: '17', placeFips: '14000' });
  });

  it('reports every exactly-named match instead of taking the first of a handful', async () => {
    queue({
      features: [
        feature({ NAME: 'Boston town', BASENAME: 'Boston', STATE: '18', PLACE: '06652' }),
        feature({ NAME: 'Boston city', BASENAME: 'Boston', STATE: '13', PLACE: '09656' }),
        feature({ NAME: 'Boston city', BASENAME: 'Boston', STATE: '25', PLACE: '07000' }),
      ],
    });

    const err = await resolve('Boston').catch((e: unknown) => e);
    const { code, data } = err as {
      code: number;
      data: {
        reason: string;
        candidates: Array<{ stateAbbr: string }>;
        recovery: { hint: string };
      };
    };

    expect(code).toBe(JsonRpcErrorCode.ValidationError);
    expect(data.reason).toBe('ambiguous_name');
    expect(data.candidates.map((c) => c.stateAbbr)).toEqual(['IN', 'GA', 'MA']);
    expect(data.recovery.hint).toContain('"Boston city, MA"');
  });
});

/** The 30 states carrying a "Washington County", as TIGERweb returns them. */
const WASHINGTON_COUNTY_FIPS = [
  '51',
  '55',
  '40',
  '47',
  '37',
  '41',
  '31',
  '21',
  '18',
  '39',
  '19',
  '28',
  '05',
  '01',
  '12',
  '13',
  '16',
  '17',
  '20',
  '22',
  '23',
  '24',
  '25',
  '27',
  '29',
  '36',
  '38',
  '42',
  '44',
  '45',
];

describe('GeographyService.resolveGeography — ambiguous candidates', () => {
  const ambiguousCounties = {
    features: WASHINGTON_COUNTY_FIPS.map((state, i) =>
      feature({
        NAME: 'Washington County',
        BASENAME: 'Washington',
        STATE: state,
        COUNTY: String(100 + i),
      }),
    ),
  };

  it('names each candidate state in the hint and the structured candidates', async () => {
    queue(ambiguousCounties);

    const err = await resolve('Washington County').catch((e: unknown) => e);
    const { code, data } = err as {
      code: number;
      data: {
        candidates: Array<{ stateAbbr: string; stateFips: string }>;
        recovery: { hint: string };
      };
    };

    expect(code).toBe(JsonRpcErrorCode.ValidationError);
    expect(data.recovery.hint).toContain('"Washington County, VA"');
    expect(data.recovery.hint).toContain('"Washington County, OK"');
    expect(data.recovery.hint).toContain('20 more');

    // Every listed candidate ends in a real state — none render as `"Washington County, "`.
    const entries = data.recovery.hint.match(/"[^"]+"/g) ?? [];
    expect(entries).toHaveLength(10);
    for (const entry of entries) {
      expect(entry).toMatch(/, [A-Z]{2}"$/);
    }

    expect(data.candidates).toHaveLength(10);
    for (const candidate of data.candidates) {
      expect(candidate.stateAbbr).toMatch(/^[A-Z]{2}$/);
    }
  });

  it('resolves single-digit state FIPS even when TIGERweb omits the leading zero', async () => {
    queue({
      features: [
        feature({ NAME: 'Washington County', BASENAME: 'Washington', STATE: '5', COUNTY: '143' }),
        feature({ NAME: 'Washington County', BASENAME: 'Washington', STATE: '1', COUNTY: '129' }),
        feature({ NAME: 'Washington County', BASENAME: 'Washington', STATE: '6', COUNTY: '001' }),
        feature({ NAME: 'Washington County', BASENAME: 'Washington', STATE: '9', COUNTY: '002' }),
      ],
    });

    const err = await resolve('Washington County').catch((e: unknown) => e);
    const { data } = err as {
      data: {
        candidates: Array<{ stateAbbr: string; stateFips: string }>;
        recovery: { hint: string };
      };
    };

    expect(data.candidates.map((c) => c.stateAbbr)).toEqual(['AR', 'AL', 'CA', 'CT']);
    expect(data.candidates[0]?.stateFips).toBe('05');
    expect(data.recovery.hint).toContain('"Washington County, AR"');
  });

  it('carries state abbreviations on place-layer candidates too', async () => {
    queue({
      features: ['01', '05', '17', '29'].map((state, i) =>
        feature({
          NAME: 'Springfield city',
          BASENAME: 'Springfield',
          STATE: state,
          PLACE: String(70000 + i),
        }),
      ),
    });

    const err = await resolve('Springfield').catch((e: unknown) => e);
    const { data } = err as { data: { recovery: { hint: string } } };

    expect(data.recovery.hint).toContain('"Springfield city, AL"');
    expect(data.recovery.hint).toContain('"Springfield city, MO"');
  });

  it('distinguishes tract candidates by county and hands over the FIPS pair', async () => {
    queue({
      features: ['051', '143', '125', '119'].map((county) =>
        feature({
          NAME: 'Census Tract 104.01',
          BASENAME: '104.01',
          STATE: '05',
          COUNTY: county,
          TRACT: '010401',
        }),
      ),
    });

    const err = await resolve('Census Tract 104.01').catch((e: unknown) => e);
    const { data } = err as {
      data: {
        candidates: Array<{ countyFips?: string; tractFips?: string }>;
        recovery: { hint: string };
      };
    };

    expect(requestedUrls[0]).toContain('Tracts_Blocks');
    expect(data.recovery.hint).toContain('"Census Tract 104.01, AR" (county 051)');
    expect(data.recovery.hint).toContain('(county 143)');
    // Every candidate shares a name and state, so re-querying by name cannot pick one.
    expect(data.recovery.hint).toContain(
      're-call census_resolve_geography with county_fips set to the county',
    );
    expect(data.recovery.hint).toMatch(/the county of the one you want\.$/);
    expect(data.candidates[0]).toMatchObject({ countyFips: '051', tractFips: '010401' });
  });

  it('reports a two-county tract match rather than resolving the first county', async () => {
    queue({
      features: [
        feature({
          NAME: 'Census Tract 104.01',
          BASENAME: '104.01',
          STATE: '05',
          COUNTY: '143',
          TRACT: '010401',
        }),
        feature({
          NAME: 'Census Tract 104.01',
          BASENAME: '104.01',
          STATE: '05',
          COUNTY: '051',
          TRACT: '010401',
        }),
      ],
    });

    const err = await resolve('Census Tract 104.01, AR').catch((e: unknown) => e);
    const { data } = err as {
      data: { reason: string; candidates: Array<{ countyFips?: string }> };
    };

    expect(data.reason).toBe('ambiguous_name');
    expect(data.candidates.map((c) => c.countyFips)).toEqual(['143', '051']);
  });
});

describe('GeographyService.resolveGeography — county scoping', () => {
  const tract = (county: string) =>
    feature({
      NAME: 'Census Tract 104.01',
      BASENAME: '104.01',
      STATE: '05',
      COUNTY: county,
      TRACT: '010401',
    });

  it('narrows a two-county tract match to the county asked for', async () => {
    queue({ features: [tract('143'), tract('051')] });

    await expect(resolve('Census Tract 104.01, AR')).rejects.toMatchObject({
      data: { reason: 'ambiguous_name' },
    });

    queue({ features: [tract('143')] });

    const result = await resolve('Census Tract 104.01, AR', 'tract', '143');

    expect(result).toMatchObject({
      geographyType: 'tract',
      stateFips: '05',
      countyFips: '143',
      tractFips: '010401',
      fipsSummary: '010401',
    });
    expect(whereClauses()[1]).toBe(
      "UPPER(NAME) LIKE '%CENSUS TRACT 104.01%' AND STATE='05' AND COUNTY='143'",
    );
  });

  it('zero-pads a short county code — TIGERweb stores COUNTY padded', async () => {
    queue({ features: [tract('051')] });

    await resolve('Census Tract 104.01, AR', 'tract', '51');

    expect(whereClauses()[0]).toContain("COUNTY='051'");
  });

  it('scopes the county layer too', async () => {
    queue({
      features: [feature({ NAME: 'King County', BASENAME: 'King', STATE: '53', COUNTY: '033' })],
    });

    await resolve('King County, WA', 'county', '033');

    expect(whereClauses()[0]).toContain("COUNTY='033'");
  });

  it('rejects county_fips on a level that does not sit within a county', async () => {
    await expect(resolve('Seattle, WA', 'place', '033')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'county_scope_unsupported', geographyType: 'place' },
    });
    expect(requestedUrls).toHaveLength(0);
  });

  it('narrows auto-detection to the levels that can apply the scope', async () => {
    queue({
      features: [
        feature({ NAME: 'Doña Ana County', BASENAME: 'Doña Ana', STATE: '35', COUNTY: '013' }),
      ],
    });

    const result = await resolve('Doña Ana, NM', undefined, '013');

    expect(result).toMatchObject({ geographyType: 'county', countyFips: '013' });
    // The place layer carries no COUNTY, so it is dropped from the chain rather than queried
    // unscoped — one request, and it is the county layer.
    expect(requestedUrls).toHaveLength(1);
    expect(whereClauses()[0]).toContain("COUNTY='013'");
  });

  /**
   * "Springfield, IL" auto-detects to place-then-county and is a real place, so a chain that
   * still reached the place layer would answer from it — returning a place FIPS with
   * county_fips discarded, and nothing telling the caller their scope was dropped.
   */
  it('never answers a county-scoped lookup from a layer that cannot apply the scope', async () => {
    queue({ features: [] });

    await expect(resolve('Springfield, IL', undefined, '999')).rejects.toMatchObject({
      data: { reason: 'no_match', attemptedTypes: ['county'], countyFips: '999' },
    });
    // The name-variant retry is county-scoped too — no request ever leaves the county layer.
    expect(requestedUrls.length).toBeGreaterThan(0);
    for (const [i, url] of requestedUrls.entries()) {
      expect(url).toContain('State_County/MapServer/1');
      expect(whereClauses()[i]).toContain("COUNTY='999'");
    }
  });

  it('rejects county_fips on a name that auto-detects to a level without a county', async () => {
    await expect(resolve('California', undefined, '001')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'county_scope_unsupported', attemptedTypes: ['state'] },
    });
    expect(requestedUrls).toHaveLength(0);
  });

  it('rejects county_fips on a street address before spending the geocoder call', async () => {
    await expect(
      resolve('1600 Pennsylvania Ave NW, Washington, DC 20500', undefined, '001'),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'county_scope_unsupported' },
    });
    expect(requestedUrls).toHaveLength(0);
  });

  /** #132: the explicit level is the subject, even for a name that starts with a number. */
  it('names an explicit level outside a county for a name that starts with a number, before any request', async () => {
    const err = await resolve('15025 UT, MN', 'place', '061').catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'county_scope_unsupported', geographyType: 'place' },
    });
    expect((err as { message: string }).message).toBe(
      'county_fips does not apply to the place level — only county, county subdivision, and tract sit within a county.',
    );
    expect(requestedUrls).toHaveLength(0);
  });

  /**
   * #132: a street address at an explicit county level is looked up there by name, in the county;
   * a miss would be a street address, which takes no county scope, so the geocoder is never asked.
   */
  it('rejects a street address its explicit county level has no row for in the county, with no geocoder request', async () => {
    const err = await resolve('400 Broad St, Seattle, WA 98109', 'county', '033').catch(
      (e: unknown) => e,
    );

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'county_scope_unsupported',
        geographyType: 'county',
        attemptedTypes: ['county'],
        countyFips: '033',
        recovery: {
          hint: 'Check the name and county_fips, or drop county_fips to resolve it as a street address.',
        },
      },
    });
    // #144: the lookup by name reads the name without the ZIP after its state, scoped to that state.
    expect((err as { message: string }).message).toBe(
      'No county named "400 Broad St, Seattle" in WA has code 033, and county_fips does not apply to a street address, which already resolves to one county on its own.',
    );
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('TIGERweb/State_County/MapServer/1/query');
    expect(whereClauses()).toEqual([
      "UPPER(NAME) LIKE '%400 BROAD ST, SEATTLE%' AND STATE='53' AND COUNTY='033'",
    ]);
  });

  /** Every tract is named "Census Tract <number>", so a name that starts with a number is no tract's. */
  it('rejects a street address at an explicit tract level in a county before any request', async () => {
    const err = await resolve('400 Broad St, Seattle, WA 98109', 'tract', '033').catch(
      (e: unknown) => e,
    );

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'county_scope_unsupported',
        geographyType: 'tract',
        countyFips: '033',
        recovery: { hint: 'Drop county_fips to resolve it as a street address.' },
      },
    });
    expect((err as { data: object }).data).not.toHaveProperty('attemptedTypes');
    expect((err as { message: string }).message).toBe(
      'Every tract is named "Census Tract <number>", so "400 Broad St, Seattle, WA 98109" reads as a street address, and county_fips does not apply to a street address, which already resolves to one county on its own.',
    );
    expect(requestedUrls).toHaveLength(0);
  });

  it('places a scoped miss of a numbered name in the state its suffix names', async () => {
    const err = await resolve('99999 UT, MN', 'county subdivision', '061').catch((e: unknown) => e);

    expect((err as { message: string }).message).toBe(
      'No county subdivision named "99999 UT" in MN lies in county 061, and county_fips does not apply to a street address, which already resolves to one county on its own.',
    );
  });

  it('names the county scope in the no_match hint so it is not re-run unchanged', async () => {
    queue({ features: [] });

    const err = await resolve('Nowhere County, WA', 'county', '033').catch((e: unknown) => e);
    const { message, data } = err as { message: string; data: { recovery: { hint: string } } };

    expect(message).toBe('No county named "Nowhere County" has code 033 in WA.');
    expect(data.recovery.hint).toContain('drop county_fips');
    expect(data.recovery.hint).not.toContain('033');
  });

  it('places a scoped miss on a level below the county inside that county', async () => {
    queue({ features: [] }, { features: [] });

    const err = await resolve('Nowhere Census Tract, WA', 'tract', '033').catch((e: unknown) => e);

    expect((err as { message: string }).message).toBe(
      'No tract named "Nowhere Census Tract" exists in county 033 of WA.',
    );
  });
});

describe('GeographyService.resolveGeography — statistical areas and consolidated cities', () => {
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';

  it('queries both the metropolitan and micropolitan layers for a CBSA', async () => {
    queue(
      {
        features: [
          feature({
            NAME: 'Seattle-Tacoma-Bellevue, WA Metro Area',
            BASENAME: 'Seattle-Tacoma-Bellevue, WA',
            GEOID: '42660',
            CBSA: '42660',
          }),
        ],
      },
      { features: [] },
    );

    const result = await resolve('Seattle-Tacoma-Bellevue, WA', CBSA);

    expect(result).toMatchObject({
      name: 'Seattle-Tacoma-Bellevue, WA Metro Area',
      geographyType: CBSA,
      fipsSummary: '42660',
    });
    // A CBSA spans whatever states it spans — it has no single one to report.
    expect(result).not.toHaveProperty('stateFips');
    expect(requestedUrls.some((u) => u.includes('CBSA/MapServer/3'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('CBSA/MapServer/4'))).toBe(true);
  });

  it('never scopes a CBSA query by state — the layer has no STATE field to filter on', async () => {
    queue(
      {
        features: [
          feature({
            NAME: 'Seattle-Tacoma-Bellevue, WA Metro Area',
            BASENAME: 'Seattle-Tacoma-Bellevue, WA',
            GEOID: '42660',
            CBSA: '42660',
          }),
        ],
      },
      { features: [] },
    );

    await resolve('Seattle-Tacoma-Bellevue, WA', CBSA);

    for (const where of whereClauses()) {
      expect(where).not.toContain('STATE');
    }
    expect(requestedUrls[0]).not.toContain('STATE');
  });

  it('reports CBSA candidates across both layers with the code each resolves to', async () => {
    queue(
      {
        features: [
          feature({ NAME: 'Columbus, OH Metro Area', BASENAME: 'Columbus, OH', GEOID: '18140' }),
          feature({ NAME: 'Columbus, IN Metro Area', BASENAME: 'Columbus, IN', GEOID: '18020' }),
        ],
      },
      {
        features: [
          feature({ NAME: 'Columbus, NE Micro Area', BASENAME: 'Columbus, NE', GEOID: '18100' }),
        ],
      },
    );

    const err = await resolve('Columbus', CBSA).catch((e: unknown) => e);
    const { data } = err as {
      data: {
        reason: string;
        candidates: Array<{ name: string; fipsSummary: string; stateAbbr?: string }>;
      };
    };

    expect(data.reason).toBe('ambiguous_name');
    expect(data.candidates.map((c) => c.fipsSummary).sort()).toEqual(['18020', '18100', '18140']);
    // No state to name, so the code is what makes a candidate actionable.
    for (const candidate of data.candidates) {
      expect(candidate).not.toHaveProperty('stateAbbr');
    }
  });

  /**
   * The CBSA layers carry no STATE to put in a WHERE clause, so a state suffix has to be
   * matched against the row names instead. Discarding it answers "Aberdeen, WA" with the
   * South Dakota micro area alongside the Washington one.
   */
  it('pins a CBSA name to the state the caller named', async () => {
    const aberdeen = [
      feature({ NAME: 'Aberdeen, SD Micro Area', BASENAME: 'Aberdeen, SD', GEOID: '10100' }),
      feature({ NAME: 'Aberdeen, WA Micro Area', BASENAME: 'Aberdeen, WA', GEOID: '10140' }),
    ];
    queue({ features: [] }, { features: aberdeen });

    const result = await resolve('Aberdeen, WA', CBSA);

    expect(result).toMatchObject({ name: 'Aberdeen, WA Micro Area', fipsSummary: '10140' });
    // The scope is applied to the rows, never to the query — the layer would 400 on STATE.
    for (const where of whereClauses()) {
      expect(where).not.toContain('STATE');
    }
  });

  it('matches a state anywhere in a multi-state CBSA name, not just the first', async () => {
    const kansasCity = feature({
      NAME: 'Kansas City, MO-KS Metro Area',
      BASENAME: 'Kansas City, MO-KS',
      GEOID: '28140',
    });
    queue({ features: [kansasCity] }, { features: [] });

    await expect(resolve('Kansas City, KS', CBSA)).resolves.toMatchObject({
      fipsSummary: '28140',
    });

    queue({ features: [kansasCity] }, { features: [] });

    await expect(resolve('Kansas City, MO', CBSA)).resolves.toMatchObject({
      fipsSummary: '28140',
    });
  });

  it('reports no match when no area covering that state carries the name', async () => {
    queue(
      { features: [] },
      {
        features: [
          feature({ NAME: 'Aberdeen, SD Micro Area', BASENAME: 'Aberdeen, SD', GEOID: '10100' }),
          feature({ NAME: 'Aberdeen, WA Micro Area', BASENAME: 'Aberdeen, WA', GEOID: '10140' }),
        ],
      },
    );

    await expect(resolve('Aberdeen, MD', CBSA)).rejects.toMatchObject({
      data: { reason: 'no_match' },
    });
  });

  it('scopes a CSA by the state in its name too', async () => {
    queue({
      features: [
        feature({
          NAME: 'New York-Newark, NY-NJ-CT-PA CSA',
          BASENAME: 'New York-Newark, NY-NJ-CT-PA',
          GEOID: '408',
          CSA: '408',
        }),
        feature({
          NAME: 'Newark-Granville, OH CSA',
          BASENAME: 'Newark-Granville, OH',
          GEOID: '535',
          CSA: '535',
        }),
      ],
    });

    await expect(resolve('Newark, CT', 'combined statistical area')).resolves.toMatchObject({
      fipsSummary: '408',
    });
  });

  it('resolves a CSA off layer 0 to its 3-digit code', async () => {
    queue({
      features: [
        feature({
          NAME: 'Seattle-Tacoma, WA CSA',
          BASENAME: 'Seattle-Tacoma, WA',
          GEOID: '500',
          CSA: '500',
        }),
      ],
    });

    const result = await resolve('Seattle-Tacoma, WA', 'combined statistical area');

    expect(result).toMatchObject({
      geographyType: 'combined statistical area',
      fipsSummary: '500',
    });
    expect(result).not.toHaveProperty('stateFips');
    expect(requestedUrls[0]).toContain('CBSA/MapServer/0');
  });

  it('resolves a consolidated city to its code and keeps the state scope', async () => {
    queue({
      features: [
        feature({
          NAME: 'Nashville-Davidson metropolitan government',
          BASENAME: 'Nashville-Davidson',
          STATE: '47',
          CONCITY: '52004',
        }),
      ],
    });

    const result = await resolve('Nashville-Davidson, TN', 'consolidated city');

    expect(result).toMatchObject({
      geographyType: 'consolidated city',
      stateFips: '47',
      fipsSummary: '52004',
    });
    expect(requestedUrls[0]).toContain('Places_CouSub_ConCity_SubMCD/MapServer/3');
    expect(whereClauses()[0]).toContain("STATE='47'");
  });

  it('names the new levels in the no_match hint', async () => {
    queue({ features: [] }, { features: [] });

    const err = await resolve('Nowhere At All').catch((e: unknown) => e);
    const hint = (err as { data: { recovery: { hint: string } } }).data.recovery.hint;

    expect(hint).toContain('metropolitan statistical area/micropolitan statistical area');
    expect(hint).toContain('combined statistical area');
    expect(hint).toContain('consolidated city');
  });
});

describe('GeographyService.resolveGeography — state suffix forms', () => {
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';
  const hintOf = (err: unknown) =>
    (err as { data: { recovery: { hint: string } } }).data.recovery.hint;

  it('splits a spelled-out state and scopes the query by its FIPS', async () => {
    queue({
      features: [
        feature({ NAME: 'Chatham County', BASENAME: 'Chatham', STATE: '13', COUNTY: '051' }),
      ],
    });

    const result = await resolve('Chatham County, Georgia');

    expect(result).toMatchObject({ geographyType: 'county', stateFips: '13', countyFips: '051' });
    expect(whereClauses()[0]).toMatch(/LIKE '%Chatham County%' AND STATE='13'$/i);
  });

  it.each(['constructor', '__proto__'])(
    'reads "Nowhere, %s", a key every object carries, as no state',
    async (suffix) => {
      const err = await resolve(`Nowhere, ${suffix}`).catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'no_match' } });
      expect((err as { message: string }).message).toBe(
        `No place or county matched "Nowhere, ${suffix}".`,
      );
    },
  );

  it('matches the whole final segment, so "West Virginia" is never read as Virginia', async () => {
    queue({
      features: [
        feature({ NAME: 'McDowell County', BASENAME: 'McDowell', STATE: '54', COUNTY: '047' }),
      ],
    });

    const result = await resolve('McDowell County, West Virginia');

    expect(result).toMatchObject({ stateFips: '54', countyFips: '047' });
    expect(whereClauses()[0]).toMatch(/LIKE '%McDowell County%' AND STATE='54'$/i);
  });

  it.each([
    ['Washington, District of Columbia', 'Washington', '11'],
    ['Kansas City, Kansas', 'Kansas City', '20'],
    ['Seattle, wa', 'Seattle', '53'],
    ['San Juan, Puerto Rico', 'San Juan', '72'],
    ['Charlotte Amalie, US Virgin Islands', 'Charlotte Amalie', '78'],
    ['Kansas City, MO-KS', 'Kansas City', '29'],
    ['Kansas City MO - KS', 'Kansas City', '29'],
    ['Kansas City, ks- mo', 'Kansas City', '20'],
    ['Winston-Salem, NC -SC', 'Winston-Salem', '37'],
    ['Seattle XX\t-\nYY - WA-OR', 'Seattle', '53'],
  ])('splits "%s" into the place "%s" in state %s', async (input, placeName, stateFips) => {
    await resolve(input, 'place').catch(() => undefined);

    expect(whereClauses()[0]).toMatch(
      new RegExp(`LIKE '%${placeName}%' AND STATE='${stateFips}'$`, 'i'),
    );
  });

  it.each(['Kansas City mo - KS', 'Kansas City MO - ks', 'Kansas City, mo - KSS'])(
    'does not peel a state off an invalid list in "%s"',
    async (name) => {
      await expect(resolve(name, 'place')).rejects.toMatchObject({ data: { reason: 'no_match' } });
      expect(whereClauses()[0]).toBe(likeClause(name.toUpperCase()));
    },
  );

  it('keeps the county name when only the final segment names a state', async () => {
    queue({
      features: [
        feature({ NAME: 'Washington County', BASENAME: 'Washington', STATE: '41', COUNTY: '067' }),
      ],
    });

    const result = await resolve('Washington County, Oregon');

    expect(result).toMatchObject({ stateFips: '41', countyFips: '067' });
    expect(whereClauses()[0]).toMatch(/LIKE '%Washington County%' AND STATE='41'$/i);
  });

  it('resolves a spelled-out state on a consolidated city', async () => {
    queue({
      features: [
        feature({
          NAME: 'Nashville-Davidson metropolitan government (balance)',
          BASENAME: 'Nashville-Davidson',
          STATE: '47',
          CONCITY: '52004',
        }),
      ],
    });

    const result = await resolve('Nashville-Davidson, Tennessee', 'consolidated city');

    expect(result).toMatchObject({ stateFips: '47', fipsSummary: '52004' });
    expect(whereClauses()[0]).toMatch(/LIKE '%Nashville-Davidson%' AND STATE='47'$/i);
  });

  it('answers a spelled-out tract suffix with the same ambiguity as the abbreviation', async () => {
    const tract = (county: string) =>
      feature({
        NAME: 'Census Tract 104.01',
        BASENAME: '104.01',
        STATE: '05',
        COUNTY: county,
        TRACT: '010401',
      });
    queue({ features: [tract('143'), tract('051')] });

    await expect(resolve('Census Tract 104.01, Arkansas')).rejects.toMatchObject({
      data: {
        reason: 'ambiguous_name',
        candidates: [{ countyFips: '143' }, { countyFips: '051' }],
      },
    });
    expect(whereClauses()[0]).toMatch(/LIKE '%Census Tract 104.01%' AND STATE='05'$/i);
  });

  it('scopes a CBSA by a spelled-out state through the row names', async () => {
    queue(
      {
        features: [
          feature({
            NAME: 'Denver-Aurora-Centennial, CO Metro Area',
            BASENAME: 'Denver-Aurora-Centennial, CO',
            GEOID: '19740',
          }),
        ],
      },
      { features: [] },
    );

    await expect(resolve('Denver, Colorado', CBSA)).resolves.toMatchObject({
      fipsSummary: '19740',
    });
    expect(whereClauses()[0]).toMatch(/LIKE '%Denver%'$/i);
  });

  it('matches a spelled-out state anywhere in a multi-state CBSA name', async () => {
    queue(
      {
        features: [
          feature({
            NAME: 'Kansas City, MO-KS Metro Area',
            BASENAME: 'Kansas City, MO-KS',
            GEOID: '28140',
          }),
        ],
      },
      { features: [] },
    );

    await expect(resolve('Kansas City, Missouri', CBSA)).resolves.toMatchObject({
      fipsSummary: '28140',
    });
  });

  it('scopes a CSA by a spelled-out state', async () => {
    queue({
      features: [
        feature({ NAME: 'Seattle-Tacoma, WA CSA', BASENAME: 'Seattle-Tacoma, WA', GEOID: '500' }),
      ],
    });

    await expect(
      resolve('Seattle-Tacoma, Washington', 'combined statistical area'),
    ).resolves.toMatchObject({ fipsSummary: '500' });
    expect(whereClauses()[0]).toMatch(/LIKE '%Seattle-Tacoma%'$/i);
  });

  it('splits a hyphenated state list and scopes CBSA rows by its first state', async () => {
    queue(
      {
        features: [
          feature({
            NAME: 'Omaha-Council Bluffs, NE-IA Metro Area',
            BASENAME: 'Omaha-Council Bluffs, NE-IA',
            GEOID: '36540',
          }),
          feature({
            NAME: 'Council Bluffs-Omaha-Council Bluffs, IA Micro Area',
            BASENAME: 'Council Bluffs-Omaha-Council Bluffs, IA',
            GEOID: '99999',
          }),
        ],
      },
      { features: [] },
    );

    await expect(resolve('Omaha-Council Bluffs, NE-IA', CBSA)).resolves.toMatchObject({
      fipsSummary: '36540',
    });
    expect(whereClauses()[0]).toMatch(/LIKE '%Omaha-Council Bluffs%'$/i);
  });

  /** #62: the split place and state moved from the hint into the message, which names them once. */
  it('builds the no_match message from the split place and state', async () => {
    const err = await resolve('Chatham County, Georgia').catch((e: unknown) => e);
    const { message } = err as { message: string };

    expect(err).toMatchObject({ data: { reason: 'no_match' } });
    expect(message).toContain('named "Chatham County" exists in GA.');
    expect(message).not.toContain('Georgia');
    expect(hintOf(err)).not.toContain('Chatham');
    expect(hintOf(err)).not.toContain('GA');
    expect(hintOf(err)).not.toContain('Add the state abbreviation');
  });

  it.each([
    ['Seattle, wa', 'Seattle', 'WA'],
    ['Omaha-Council Bluffs, NE-IA', 'Omaha-Council Bluffs', 'NE-IA'],
    ['San Juan, Puerto Rico', 'San Juan', 'PR'],
  ])(
    'never appends a second state to "%s" in the no_match message',
    async (input, placeName, state) => {
      const err = await resolve(input, 'place').catch((e: unknown) => e);
      const { message } = err as { message: string };

      expect(message).toBe(`No place named "${placeName}" exists in ${state}.`);
      expect(hintOf(err)).not.toContain(placeName);
      expect(hintOf(err)).not.toContain('Add the state abbreviation');
    },
  );

  it('still resolves a bare spelled-out state at the state layer', async () => {
    queue({
      features: [feature({ NAME: 'Georgia', BASENAME: 'Georgia', STATE: '13', STUSAB: 'GA' })],
    });

    const result = await resolve('Georgia');

    expect(result).toMatchObject({ geographyType: 'state', stateFips: '13' });
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('State_County/MapServer/0');
    // #121: a name from the state-name table is searched by its postal code, with no suffix scope.
    expect(whereClauses()).toEqual(["STUSAB='GA'"]);
  });

  /**
   * #126: a suffix shaped like a list of postal codes scopes the lookup by its first member that is
   * a state or territory code. One with no such member scopes nothing, so it stays in the name,
   * searched whole in every state, and the miss names it — the lookup never drops it and answers
   * from whichever state has the rest of the name.
   */
  describe('a suffix that names no state or territory', () => {
    const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
    const PLACE_LEVEL_OTHERS =
      'state, county subdivision, tract, metropolitan statistical area/micropolitan statistical area, combined statistical area, consolidated city, zip code tabulation area, economic place';
    const OUTSIDE =
      'Census geographies cover only the 50 states, DC, and the five territories (AS, GU, MP, PR, VI), so a place outside them has none.';

    /** The names with their suffix dropped, answered as a lookup that dropped the suffix would get them. */
    const serveStripped = () => {
      route(INCORPORATED, "UPPER(NAME) LIKE '%VANCOUVER%'", {
        features: [
          feature({ NAME: 'Vancouver city', BASENAME: 'Vancouver', STATE: '53', PLACE: '74060' }),
        ],
      });
      route(INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%'", {
        features: [
          feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
        ],
      });
      route(INCORPORATED, "UPPER(NAME) LIKE '%PORTLAND%'", {
        features: [
          feature({ NAME: 'Portland city', BASENAME: 'Portland', STATE: '41', PLACE: '59000' }),
          feature({ NAME: 'Portland city', BASENAME: 'Portland', STATE: '23', PLACE: '60545' }),
        ],
      });
      route(INCORPORATED, "UPPER(NAME) LIKE '%TORONTO%'", {
        features: [
          feature({ NAME: 'Toronto city', BASENAME: 'Toronto', STATE: '39', PLACE: '77112' }),
        ],
      });
    };

    it.each([
      ['Vancouver, BC', 'BC'],
      ['Vancouver, bc', 'bc'],
      ['Seattle, XX', 'XX'],
      ['Seattle XX', 'XX'],
      ['Portland, UK', 'UK'],
      ['Toronto ON', 'ON'],
      ['Seattle, XX-YY', 'XX-YY'],
      ['Seattle, xx-yy-zz', 'xx-yy-zz'],
      ['Toronto ON-QC', 'ON-QC'],
    ])('misses "%s" in every state, naming the suffix %s as given', async (name, suffix) => {
      serveStripped();

      const err = await resolve(name).catch((e: unknown) => e);

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_match', attemptedTypes: ['place', 'county'] },
      });
      expect((err as { message: string }).message).toBe(
        `No place or county matched "${name}": "${suffix}" is not the postal code of a US state, DC, or territory.`,
      );
      expect(hintOf(err)).toBe(
        `${OUTSIDE} For a US geography, replace the suffix with its state's postal code (e.g., "Portland, OR"), set geography_type to search a different level (${PLACE_LEVEL_OTHERS}), or pass a full street address.`,
      );
      expect(hintOf(err)).not.toContain('Add the state abbreviation');
      // The whole name, suffix included, is what every level searched — in no one state.
      expect(whereClauses()[0]).toBe(`UPPER(NAME) LIKE '%${name.toUpperCase()}%'`);
      for (const where of whereClauses()) expect(where).not.toContain('STATE=');
    });

    it('names the county scope beside the suffix, and says to drop it', async () => {
      const err = await resolve('Springfield, XX', undefined, '001').catch((e: unknown) => e);

      expect((err as { message: string }).message).toBe(
        'No county matched "Springfield, XX" with code 001: "XX" is not the postal code of a US state, DC, or territory.',
      );
      expect(hintOf(err)).toContain('(e.g., "Portland, OR"), drop county_fips, set geography_type');
    });

    it.each([
      [CBSA, 'Seattle-Tacoma, XX', 'XX', 'SEATTLE'],
      ['combined statistical area', 'Seattle-Tacoma, XX', 'XX', 'SEATTLE'],
      [CBSA, 'Omaha-Council Bluffs, XX-YY', 'XX-YY', 'OMAHA'],
      [CBSA, 'Omaha-Council Bluffs, xx - yy', 'xx - yy', 'OMAHA'],
      ['combined statistical area', 'Seattle-Tacoma, XX - YY', 'XX - YY', 'SEATTLE'],
      ['combined statistical area', 'Seattle-Tacoma XX - YY', 'XX - YY', 'SEATTLE'],
    ] as const)(
      'misses a %s named "%s" with no leading-city query',
      async (level, name, suffix, leading) => {
        const err = await resolve(name, level).catch((e: unknown) => e);

        expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: [level] } });
        expect((err as { message: string }).message).toBe(
          `No ${level} matched "${name}": "${suffix}" is not the postal code of a US state, DC, or territory.`,
        );
        expect(hintOf(err)).toBe(
          `${OUTSIDE} For a US area, replace the suffix with the postal code of a state it spans (e.g., "Seattle-Tacoma, WA"), or name the area by a single city it contains.`,
        );
        expect(whereClauses()[0]).toBe(`UPPER(NAME) LIKE '%${name.toUpperCase()}%'`);
        expect(whereClauses()).not.toContain(`UPPER(NAME) LIKE '%${leading}%'`);
      },
    );

    it.each([
      ['Seattle, WA-XX'],
      ['Seattle, XX-WA'],
      ['Seattle, XX-YY-WA'],
      ['seattle, xx-wa'],
      ['Seattle XX-WA'],
      ['Seattle XX - WA'],
      ['Seattle, WA - XX'],
    ])('scopes "%s" by its first member that names a state', async (name) => {
      route(INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
        features: [
          feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
        ],
      });

      await expect(resolve(name)).resolves.toMatchObject({ stateFips: '53', placeFips: '63000' });
      expect(whereClauses()[0]).toMatch(/^UPPER\(NAME\) LIKE '%SEATTLE%' AND STATE='53'$/i);
    });

    it.each([
      ['Omaha-Council Bluffs, NE-XX'],
      ['Omaha-Council Bluffs, XX-NE'],
      ['Omaha-Council Bluffs, NE-IA'],
      ['Omaha-Council Bluffs, NE - IA'],
    ])('scopes the CBSA "%s" through the state it names', async (name) => {
      route('CBSA/MapServer/3', "UPPER(NAME) LIKE '%OMAHA-COUNCIL BLUFFS%'", {
        features: [
          feature({
            NAME: 'Omaha-Council Bluffs, NE-IA Metro Area',
            BASENAME: 'Omaha-Council Bluffs, NE-IA',
            GEOID: '36540',
          }),
        ],
      });

      await expect(resolve(name, CBSA)).resolves.toMatchObject({ fipsSummary: '36540' });
      expect(whereClauses()).toHaveLength(2);
    });

    it('applies the spaced state list when retrying the leading city', async () => {
      route('CBSA/MapServer/3', likeClause('OMAHA'), {
        features: [
          feature({ NAME: 'Omaha, NE-IA Metro Area', BASENAME: 'Omaha, NE-IA', GEOID: '36540' }),
        ],
      });
      await expect(resolve('Omaha-Council Bluffs, WA - OR', CBSA)).rejects.toMatchObject({
        data: { reason: 'no_match' },
        message: expect.stringContaining('WA - OR'),
      });
      expect(whereClauses()).toContain(likeClause('OMAHA'));
    });

    it.each(['Saipan, CM', 'Saipan, cm', 'Saipan CM', 'Saipan, MP'])(
      'reads "%s" in the Northern Mariana Islands, CM being its postal code before MP',
      async (name) => {
        route('State_County/MapServer/1', "UPPER(NAME) LIKE '%SAIPAN%' AND STATE='69'", {
          features: [
            feature({
              NAME: 'Saipan Municipality',
              BASENAME: 'Saipan',
              STATE: '69',
              COUNTY: '110',
            }),
          ],
        });

        await expect(resolve(name)).resolves.toMatchObject({
          geographyType: 'county',
          stateFips: '69',
          countyFips: '110',
        });
      },
    );

    it('reads a bare "CM" as the Northern Mariana Islands at the state level', async () => {
      route('State_County/MapServer/0', "STUSAB='MP'", {
        features: [
          feature({
            NAME: 'Commonwealth of the Northern Mariana Islands',
            BASENAME: 'Commonwealth of the Northern Mariana Islands',
            STATE: '69',
            STUSAB: 'MP',
          }),
        ],
      });

      await expect(resolve('CM')).resolves.toMatchObject({
        geographyType: 'state',
        stateFips: '69',
      });
      expect(whereClauses()).toEqual(["STUSAB='MP'"]);
    });

    /**
     * Every postal code TIGERweb's state layer holds (all 56 rows, checked 2026-12-09), plus CM,
     * with the FIPS code its lookup is scoped by.
     */
    const POSTAL_CODES = (
      'AL01 AK02 AZ04 AR05 CA06 CO08 CT09 DE10 DC11 FL12 GA13 HI15 ID16 IL17 IN18 IA19 KS20 KY21 ' +
      'LA22 ME23 MD24 MA25 MI26 MN27 MS28 MO29 MT30 NE31 NV32 NH33 NJ34 NM35 NY36 NC37 ND38 OH39 ' +
      'OK40 OR41 PA42 RI44 SC45 SD46 TN47 TX48 UT49 VT50 VA51 WA53 WV54 WI55 WY56 AS60 GU66 MP69 ' +
      'PR72 VI78 CM69'
    )
      .split(' ')
      .map((code) => [code.slice(0, 2), code.slice(2)] as const);

    it.each(POSTAL_CODES)(
      'scopes by %s (state %s) after a comma in either case and bare, alone or in a list',
      async (abbr, fips) => {
        for (const form of [
          `Somewhere, ${abbr}`,
          `Somewhere, ${abbr.toLowerCase()}`,
          `Somewhere ${abbr}`,
          `Somewhere, XX-${abbr}`,
          `Somewhere, ${abbr.toLowerCase()}-xx`,
          `Somewhere XX-YY-${abbr}`,
        ]) {
          requestedUrls = [];
          await resolve(form, 'place').catch(() => undefined);
          expect(whereClauses()[0], form).toBe(
            `UPPER(NAME) LIKE '%SOMEWHERE%' AND STATE='${fips}'`,
          );
        }
      },
    );
  });
});

/**
 * #152: a state written the AP Stylebook's way ("Wash.", "Calif.", "W.Va.") reads as that state —
 * after a comma as the whole final segment, in any case, with or without its periods; without a
 * comma only with a period, since a bare last word can be the name's own ("Lee Mont" is a Virginia
 * CDP, "Maybell-Powder Wash" a Colorado county subdivision). An abbreviation alone is no state.
 */
describe('GeographyService.resolveGeography — AP Stylebook state abbreviations (#152)', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const SUBDIVISIONS = 'Places_CouSub_ConCity_SubMCD/MapServer/1';

  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) => ({
    NAME,
    BASENAME,
    STATE,
    PLACE,
  });

  const SEATTLE = { geographyType: 'place', stateFips: '53', placeFips: '63000' };
  const CHARLESTON_WV = { geographyType: 'place', stateFips: '54', placeFips: '14600' };
  const LEE_MONT = { geographyType: 'place', stateFips: '51', placeFips: '44952' };
  const COLO = { geographyType: 'place', stateFips: '19', placeFips: '15240' };
  const MAYBELL_POWDER_WASH = {
    geographyType: 'county subdivision',
    stateFips: '08',
    countyFips: '081',
    countySubdivisionFips: '92432',
  };

  /**
   * Every form the AP Stylebook gives (Purdue OWL's reproduction of its list), with the FIPS code
   * of the state it abbreviates. AP spells out Alaska, Hawaii, Idaho, Iowa, Maine, Ohio, Texas, and
   * Utah. Eight forms are postal codes with a period ("Ga.") and nine are two initials ("N.Y."),
   * which read as states before #152; the other 24 and "W.Va." did not.
   */
  const AP_FORMS = [
    ['Ala.', '01'],
    ['Ariz.', '04'],
    ['Ark.', '05'],
    ['Calif.', '06'],
    ['Colo.', '08'],
    ['Conn.', '09'],
    ['Del.', '10'],
    ['Fla.', '12'],
    ['Ga.', '13'],
    ['Ill.', '17'],
    ['Ind.', '18'],
    ['Kan.', '20'],
    ['Ky.', '21'],
    ['La.', '22'],
    ['Md.', '24'],
    ['Mass.', '25'],
    ['Mich.', '26'],
    ['Minn.', '27'],
    ['Miss.', '28'],
    ['Mo.', '29'],
    ['Mont.', '30'],
    ['Neb.', '31'],
    ['Nev.', '32'],
    ['N.H.', '33'],
    ['N.J.', '34'],
    ['N.M.', '35'],
    ['N.Y.', '36'],
    ['N.C.', '37'],
    ['N.D.', '38'],
    ['Okla.', '40'],
    ['Ore.', '41'],
    ['Pa.', '42'],
    ['R.I.', '44'],
    ['S.C.', '45'],
    ['S.D.', '46'],
    ['Tenn.', '47'],
    ['Vt.', '50'],
    ['Va.', '51'],
    ['Wash.', '53'],
    ['W.Va.', '54'],
    ['Wis.', '55'],
    ['Wyo.', '56'],
  ] as const;

  /** The forms written as one word with a period, plus "W.Va." — every form but two initials. */
  const WORD_FORMS = AP_FORMS.filter(([form]) => !/^[A-Z]\.[A-Z]\.$/.test(form));

  beforeEach(() => {
    table(
      INCORPORATED,
      place('Seattle city', 'Seattle', '53', '63000'),
      place('Pasadena city', 'Pasadena', '06', '56000'),
      place('Pasadena city', 'Pasadena', '48', '56000'),
      place('Worcester city', 'Worcester', '25', '82000'),
      place('Charleston city', 'Charleston', '54', '14600'),
      place('Charleston city', 'Charleston', '45', '13330'),
      place('Pittsburgh city', 'Pittsburgh', '42', '61000'),
      place('Albany city', 'Albany', '36', '01000'),
      place('Albany city', 'Albany', '13', '01052'),
      place('Colo city', 'Colo', '19', '15240'),
      place('Austin city', 'Austin', '48', '05000'),
    );
    table(CDPS, place('Lee Mont CDP', 'Lee Mont', '51', '44952'));
    table(SUBDIVISIONS, {
      NAME: 'Maybell-Powder Wash CCD',
      BASENAME: 'Maybell-Powder Wash',
      STATE: '08',
      COUNTY: '081',
      COUSUB: '92432',
      FUNCSTAT: 'S',
    });
  });

  it.each([
    ['Seattle, Wash.', SEATTLE],
    ['Pasadena, Calif.', { stateFips: '06', placeFips: '56000' }],
    ['Worcester, Mass.', { stateFips: '25', placeFips: '82000' }],
    ['Charleston, W.Va.', CHARLESTON_WV],
    ['Seattle Wash.', SEATTLE],
    ['Seattle, Wash. 98101', SEATTLE],
    ['Seattle, Wash., USA', SEATTLE],
  ])('resolves %j', async (name, expected) => {
    await expect(resolve(name)).resolves.toMatchObject(expected);
  });

  it.each(AP_FORMS)(
    'scopes by %s (state %s) after a comma in every case and without its period, and without a comma with it',
    async (form, fips) => {
      const bare = form.replace(/\.$/, '');
      for (const name of [
        `Somewhere, ${form}`,
        `Somewhere, ${bare}`,
        `Somewhere, ${form.toLowerCase()}`,
        `Somewhere, ${form.toUpperCase()}`,
        `Somewhere,${form}`,
        `Somewhere ${form}`,
        `somewhere ${form.toLowerCase()}`,
        `SOMEWHERE ${form.toUpperCase()}`,
        `Somewhere, ${form} 98101`,
        `Somewhere, ${form}, USA`,
        `Somewhere ${form} 98101`,
        `Somewhere ${form}, USA`,
      ]) {
        requestedUrls = [];
        await resolve(name, 'place').catch(() => undefined);
        expect(whereClauses()[0], name).toBe(`UPPER(NAME) LIKE '%SOMEWHERE%' AND STATE='${fips}'`);
      }
    },
  );

  it.each([
    'Charleston, W. Va.',
    'Charleston, W. Va',
    'Charleston, W Va',
    'Charleston, w va',
    'Charleston, WVa',
    'Charleston,W.Va',
    'Charleston W.Va.',
    'Charleston W. Va.',
    'Charleston W.Va',
    'Charleston W. Va',
    'Charleston W Va.',
    'Charleston W. VA.',
    'Charleston W.VA',
  ])('reads %j as West Virginia', async (name) => {
    await expect(resolve(name)).resolves.toMatchObject(CHARLESTON_WV);
  });

  it('reads "Lee Mont.", with a period and no comma, as Montana', async () => {
    await resolve('Lee Mont.').catch(() => undefined);

    expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%LEE%' AND STATE='30'");
  });

  it('resolves "Maybell-Powder Wash, Colo." at county subdivision', async () => {
    await expect(
      resolve('Maybell-Powder Wash, Colo.', 'county subdivision'),
    ).resolves.toMatchObject(MAYBELL_POWDER_WASH);
  });

  it('builds the no_match message from the state an AP abbreviation names', async () => {
    const err = await resolve('Nowhere, Wash.').catch((e: unknown) => e);
    const { message, data } = err as { message: string; data: { recovery: { hint: string } } };

    expect(err).toMatchObject({ data: { reason: 'no_match' } });
    expect(message).toBe('No place or county named "Nowhere" exists in WA.');
    expect(data.recovery.hint).toMatch(/^Check the spelling, /);
  });

  it.each(['Nowhere, Conn.', 'Nowhere Mass.'])(
    'adds the county subdivision level for "%s", a state whose towns govern',
    async (name) => {
      await expect(resolve(name)).rejects.toMatchObject({
        data: { reason: 'no_match', attemptedTypes: ['place', 'county', 'county subdivision'] },
      });
    },
  );

  describe('unchanged', () => {
    it.each([
      ['Seattle, WA', SEATTLE],
      ['Seattle, Washington', SEATTLE],
      ['Seattle WA.', SEATTLE],
      ['Lee Mont', LEE_MONT],
      ['Lee Mont, VA', LEE_MONT],
      ['Colo', COLO],
      ['Colo, Iowa', COLO],
      ['Pittsburgh, Pa.', { stateFips: '42', placeFips: '61000' }],
      ['Albany, N.Y.', { stateFips: '36', placeFips: '01000' }],
    ])('resolves %j as before', async (name, expected) => {
      await expect(resolve(name)).resolves.toMatchObject(expected);
    });

    it('resolves "Maybell-Powder Wash" at county subdivision', async () => {
      await expect(resolve('Maybell-Powder Wash', 'county subdivision')).resolves.toMatchObject(
        MAYBELL_POWDER_WASH,
      );
    });

    it.each(WORD_FORMS)(
      'reads %s without its periods and with no comma as part of the name',
      async (form) => {
        const name = `Somewhere ${form.replace(/\.$/, '').replace('.', ' ')}`;

        await resolve(name, 'place').catch(() => undefined);

        expect(whereClauses()[0]).toBe(`UPPER(NAME) LIKE '%${name.toUpperCase()}%'`);
      },
    );

    it.each(['Seattle Wash', 'Charleston W Va'])('misses %j, searched whole', async (name) => {
      await expect(resolve(name)).rejects.toMatchObject({ data: { reason: 'no_match' } });

      expect(whereClauses()[0]).toBe(`UPPER(NAME) LIKE '%${name.toUpperCase()}%'`);
      for (const where of whereClauses()) expect(where).not.toContain('STATE=');
    });

    it.each(WORD_FORMS)('reads %s alone as a name, not a state', async (form) => {
      await resolve(form).catch(() => undefined);

      expect(whereClauses()[0]).toBe(
        `UPPER(NAME) LIKE '%${form.replace(/\.$/, '').toUpperCase()}%'`,
      );
      for (const where of whereClauses()) expect(where).not.toMatch(/STATE=|STUSAB=/);
    });

    it('keeps an uppercase postal code with a period a bare code a subdivision name can end in', async () => {
      await resolve('Somewhere PA.', 'county subdivision').catch(() => undefined);

      expect(whereClauses()[0]).toBe(
        "UPPER(NAME) LIKE '%SOMEWHERE%' AND STATE='42' AND COUSUB<>'00000'",
      );
      expect(whereClauses().at(-1)).toBe("UPPER(NAME) LIKE '%SOMEWHERE PA%' AND COUSUB<>'00000'");
    });
  });

  /**
   * A state read only from an AP abbreviation's period, with no comma, stands only when its lookup
   * ends in a row the name starts a word of. Otherwise the name is read whole, its period dropped
   * and no state split off, as it was read before AP abbreviations were.
   */
  describe('a state read only from a period, with no comma', () => {
    const ATLANTA = { geographyType: 'place', stateFips: '13', placeFips: '04000' };

    /** The requests of the whole-name reading: the only ones that carry no state. */
    const wholeNameClauses = () => whereClauses().filter((where) => !where.includes('STATE='));

    beforeEach(() => {
      table(
        INCORPORATED,
        place('Atlanta city', 'Atlanta', '13', '04000'),
        place('DeKalb city', 'DeKalb', '17', '19161'),
      );
      table(
        CDPS,
        // Montana rows that hold "Lee" only inside a word.
        place('Arlee CDP', 'Arlee', '30', '02575'),
        place('Sand Coulee CDP', 'Sand Coulee', '30', '65425'),
        // Montana rows that "Pine" starts a word of.
        place('Pine Creek CDP', 'Pine Creek', '30', '58225'),
        place('Pine Hills CDP', 'Pine Hills', '30', '58300'),
        // Washington rows that hold "Lee" only inside a word, and no row named "Lee Wash".
        place('Kinlee CDP', 'Kinlee', '53', '35870'),
        place('Marlee CDP', 'Marlee', '53', '43120'),
      );
    });

    it.each([
      ['Lee Mont.', undefined, LEE_MONT],
      ['Maybell-Powder Wash.', 'county subdivision', MAYBELL_POWDER_WASH],
    ] as const)(
      'reads %j whole when the state finds no row the name starts a word of',
      async (name, type, expected) => {
        await expect(resolve(name, type)).resolves.toMatchObject(expected);

        expect(whereClauses()[0]).toContain('STATE=');
        expect(wholeNameClauses()[0]).toBe(
          `UPPER(NAME) LIKE '%${name.slice(0, -1).toUpperCase()}%'${type ? " AND COUSUB<>'00000'" : ''}`,
        );
      },
    );

    it.each([
      ['Seattle Wash.', undefined, SEATTLE, 2],
      ['Charleston W. Va.', undefined, CHARLESTON_WV, 2],
      ['Atlanta Ga.', undefined, ATLANTA, 2],
      ['Seattle, Wash.', undefined, SEATTLE, 2],
      ['Lee Mont', undefined, LEE_MONT, 3],
      ['Lee Mont, VA', undefined, LEE_MONT, 3],
      ['Maybell-Powder Wash', 'county subdivision', MAYBELL_POWDER_WASH, 1],
    ] as const)(
      'resolves %j as before, with the same requests',
      async (name, type, expected, requests) => {
        await expect(resolve(name, type)).resolves.toMatchObject(expected);

        expect(requestedUrls).toHaveLength(requests);
      },
    );

    it('keeps an ambiguous_name among rows the name starts a word of, never reading it whole', async () => {
      const err = await resolve('Pine Mont.').catch((e: unknown) => e);

      expect(err).toMatchObject({
        data: {
          reason: 'ambiguous_name',
          candidates: [
            expect.objectContaining({ name: 'Pine Creek CDP' }),
            expect.objectContaining({ name: 'Pine Hills CDP' }),
          ],
        },
      });
      expect(wholeNameClauses()).toEqual([]);
    });

    it('keeps a row the respellings find past rows that hold the name inside a word', async () => {
      table(CDPS, place('New Hartford Center CDP', 'New Hartford Center', '09', '51420'));
      table(SUBDIVISIONS, {
        NAME: 'West Hartford town',
        BASENAME: 'West Hartford',
        STATE: '09',
        COUNTY: '110',
        COUSUB: '82590',
        FUNCSTAT: 'A',
      });

      await expect(resolve('W Hartford Conn.')).resolves.toMatchObject({
        name: 'West Hartford town',
        stateFips: '09',
        countySubdivisionFips: '82590',
      });
      expect(wholeNameClauses()).toEqual([]);
    });

    it('keeps the answer rows that hold the name inside a word give when the whole name finds nothing', async () => {
      await expect(resolve('Kalb Ill.')).resolves.toMatchObject({
        name: 'DeKalb city',
        stateFips: '17',
        placeFips: '19161',
      });
      expect(wholeNameClauses()[0]).toBe("UPPER(NAME) LIKE '%KALB ILL%'");
    });

    it('lists the rows that hold the name inside a word when the whole name finds nothing', async () => {
      const err = await resolve('Lee Wash.').catch((e: unknown) => e);

      expect(err).toMatchObject({
        data: {
          reason: 'no_match',
          candidates: [
            expect.objectContaining({ name: 'Kinlee CDP' }),
            expect.objectContaining({ name: 'Marlee CDP' }),
          ],
        },
      });
      expect(wholeNameClauses()[0]).toBe("UPPER(NAME) LIKE '%LEE WASH%'");
    });

    it('answers with an ambiguous_name the whole name meets', async () => {
      table(CDPS, place('Lee Mont CDP', 'Lee Mont', '29', '41870'));

      const err = await resolve('Lee Mont.').catch((e: unknown) => e);

      expect(err).toMatchObject({
        data: {
          reason: 'ambiguous_name',
          candidates: [
            expect.objectContaining({ stateFips: '51' }),
            expect.objectContaining({ stateFips: '29' }),
          ],
        },
      });
    });

    it('keeps the state in the no_match when the whole name finds nothing either', async () => {
      const err = await resolve('Nowhere Wash.').catch((e: unknown) => e);
      const { message, data } = err as { message: string; data: { recovery: { hint: string } } };

      expect(err).toMatchObject({ data: { reason: 'no_match' } });
      expect(message).toBe('No place or county named "Nowhere" exists in WA.');
      expect(data.recovery.hint).toMatch(/^Check the spelling, /);
      expect(wholeNameClauses()[0]).toBe("UPPER(NAME) LIKE '%NOWHERE WASH%'");
    });

    it.each([
      ['081', { ...MAYBELL_POWDER_WASH }],
      [
        '045',
        {
          message: 'No county subdivision named "Maybell-Powder" exists in county 045 of WA.',
          data: { reason: 'no_match', countyFips: '045' },
        },
      ],
    ] as const)('reads the whole name inside county_fips %s', async (countyFips, outcome) => {
      const result = await resolve('Maybell-Powder Wash.', 'county subdivision', countyFips).catch(
        (e: unknown) => e,
      );

      expect(result).toMatchObject(outcome);
      expect(wholeNameClauses()[0]).toBe(
        `UPPER(NAME) LIKE '%MAYBELL-POWDER WASH%' AND COUNTY='${countyFips}' AND COUSUB<>'00000'`,
      );
      for (const where of wholeNameClauses()) expect(where).toContain(`COUNTY='${countyFips}'`);
    });
  });

  /**
   * A comma segment the lookup did not read as a state is the miss — never a reason to ask for a
   * state the caller already tried to give.
   */
  describe('a no_match whose last comma segment was not read as a state', () => {
    const PLACE_CHAIN_OTHERS =
      'state, county subdivision, tract, metropolitan statistical area/micropolitan statistical area, combined statistical area, consolidated city, zip code tabulation area, economic place';
    const COUNTY_OTHERS =
      'state, county subdivision, place, tract, metropolitan statistical area/micropolitan statistical area, combined statistical area, consolidated city, zip code tabulation area, economic place';
    const FORMS =
      'write the state as its postal code, AP abbreviation, or full name ("Springfield, IL", "Springfield, Ill.", or "Springfield, Illinois")';

    const failureOf = async (name: string, type?: GeographyType, countyFips?: string) => {
      const err = await resolve(name, type, countyFips).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'no_match' } });
      const { message, data } = err as { message: string; data: { recovery: { hint: string } } };
      return { message, hint: data.recovery.hint };
    };

    /** The listing of the levels with no name lookup that a place-chain miss ends with (#149). */
    const listing = async () => {
      const { hint } = await failureOf('Navajo Nation');
      const steps = `set geography_type to search a different level (${PLACE_CHAIN_OTHERS}), or pass a full street address. `;
      expect(hint).toContain(steps);
      return hint.slice(hint.indexOf(steps) + steps.length);
    };

    it.each([
      ['Austin, Tex.', 'Tex'],
      ['Kansas City, Mo.-Kan.', 'Mo.-Kan'],
      ['Boise, Ida.', 'Ida'],
      ['Paris, France', 'France'],
    ])('says "%s" ends in %j, which was not read as a state', async (name, segment) => {
      const { message, hint } = await failureOf(name);

      expect(message).toBe(`No place or county matched "${name}".`);
      expect(hint).toBe(
        `"${segment}" after the last comma was not read as a state: ${FORMS}, set geography_type to search a different level (${PLACE_CHAIN_OTHERS}), or pass a full street address. ${await listing()}`,
      );
      expect(hint).not.toContain('Add the state abbreviation');
    });

    it('says so at an explicit level, and with a county scope says to drop it', async () => {
      expect((await failureOf('Austin, Tex.', 'county')).hint).toBe(
        `"Tex" after the last comma was not read as a state: ${FORMS}, set geography_type to search a different level (${COUNTY_OTHERS}), or pass a full street address.`,
      );
      expect((await failureOf('Austin, Tex.', undefined, '453')).hint).toBe(
        `"Tex" after the last comma was not read as a state: ${FORMS}, drop county_fips, set geography_type to search a different level (${COUNTY_OTHERS}), or pass a full street address.`,
      );
    });

    it('still asks for the state when the name has no comma', async () => {
      const { hint } = await failureOf('Austin Tex.', 'county');

      expect(hint).toBe(
        `Add the state abbreviation (e.g., "Springfield, IL"), set geography_type to search a different level (${COUNTY_OTHERS}), or pass a full street address.`,
      );
    });

    it.each(['Nowhere, TX', 'Nowhere, Texas', 'Nowhere, Wash.'])(
      'still says to check the spelling when "%s" ends in a state it read',
      async (name) => {
        const { hint } = await failureOf(name, 'county');

        expect(hint).toBe(
          `Check the spelling, set geography_type to search a different level (${COUNTY_OTHERS}), or pass a full street address.`,
        );
      },
    );

    it('renders the hint on both surfaces over census_resolve_geography', async () => {
      const result = await runToolContract(censusResolveGeography, { name: 'Austin, Tex.' });
      const { error } = result.structuredContent as {
        error: { message: string; data: { reason: string; recovery: { hint: string } } };
      };
      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');

      expect(result.isError).toBe(true);
      expect(error.data.reason).toBe('no_match');
      expect(error.data.recovery.hint).toMatch(
        /^"Tex" after the last comma was not read as a state: write the state as its postal code/,
      );
      expect(readParagraphs(text)).toContain(
        `Recovery: ${error.data.recovery.hint.replaceAll('"*"', '"«code_inline:*»"')}`,
      );
    });

    /**
     * The hint reads the segment after the last comma once, so a miss takes thread CPU time linear in
     * the name's length: from 5,000 to 320,000 characters, the county level's two requests and the
     * hint together grow by no more than four times the growth in length.
     */
    it.each([
      ['a long segment', (chars: number) => `a, ${'xb'.repeat(chars / 2)}`],
      ['a long place before the comma', (chars: number) => `${'xb'.repeat(chars / 2)}, Tex`],
      ['breaks throughout', (chars: number) => `a, ${'x \r\n'.repeat(chars / 4)}y`],
      ['one long line ending in a break', (chars: number) => `a, ${'§1 x'.repeat(chars / 4)}\ny`],
    ])(
      'builds the hint for %s in linear time, doubling from 5,000 to 320,000 characters',
      async (_shape, build) => {
        await expectLinearCpuTime((name) => resolve(name, 'county'), build, 400);
      },
      0,
    );
  });
});

/**
 * Resolving a name takes thread CPU time linear in its length: from 5,000 to 320,000 characters,
 * a call's time grows by no more than four times the growth in length, and no call takes 100 ms.
 */
describe('GeographyService.resolveGeography — time linear in the length of the name', () => {
  const MAX_CALL_MS = 100;

  it.each([
    ['a single line', (chars: number) => `a${' '.repeat(chars)}x`],
    ['a bare list', (chars: number) => `a ${'XX - '.repeat(chars / 5)}WA`],
    ['a comma list', (chars: number) => `a, ${'xx - '.repeat(chars / 5)}wa`],
    ['an invalid bare list', (chars: number) => `a ${'XX - '.repeat(chars / 5)}X`],
    ['an invalid comma list', (chars: number) => `a, ${'xx - '.repeat(chars / 5)}x`],
    ['breaks throughout', (chars: number) => `a${'  \r\n'.repeat(chars / 4)}x`],
    ['one long line ending in a break', (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`],
    // #144: each step of the spelling the lookups read, on the input that runs it longest.
    ['trailing punctuation', (chars: number) => `a${' .,;:'.repeat(chars / 5)}`],
    ['a run of initials', (chars: number) => `a${' b.'.repeat(chars / 4)} `],
    ['dashes, quotes, and wildcards', (chars: number) => `a${'—’“%'.repeat(chars / 4)}x`],
    ['ZIP codes after a state', (chars: number) => `a, WA${' 98109'.repeat(chars / 6)}`],
    ['a country-shaped segment', (chars: number) => `a, ${'U.S.'.repeat(chars / 4)}`],
    ['invisible characters', (chars: number) => `a${'\u200b\u00ad'.repeat(chars / 2)}x`],
    // #152: an AP abbreviation read after a comma, and one its period marks without a comma.
    ['periods after an AP abbreviation', (chars: number) => `a Wash${'.'.repeat(chars)}`],
    ['AP abbreviations with no comma', (chars: number) => `a${' Wash.'.repeat(chars / 6)}`],
    ['spaced West Virginia forms', (chars: number) => `a${' W. Va.'.repeat(chars / 7)}`],
    ['a comma segment of letters', (chars: number) => `a, ${'Wash'.repeat(chars / 4)}`],
    ['a comma segment of letters and a mark', (chars: number) => `a, ${'Wash'.repeat(chars / 4)}!`],
  ])(
    'grows linearly on %s, doubling from 5,000 to 320,000 characters',
    async (_shape, build) => {
      // A ZCTA is looked up by code, so a resolution sends no request.
      await expectLinearCpuTime(
        (name) => resolve(name, 'zip code tabulation area'),
        build,
        MAX_CALL_MS,
      );
    },
    0,
  );

  /**
   * A county lookup folds the name's accents away for the exact-name preference and the accent
   * retry, and the fold stays linear in the name's length. One resolution makes two requests and
   * sends the name in both URLs; each measurement is one call.
   */
  it.each([
    ['marks of alternating classes', (chars: number) => `D${'\u0301\u0316'.repeat(chars / 2)}ona`],
    [
      'marks out of class order',
      (chars: number) => `D${'\u0301'.repeat(chars / 2)}${'\u0316'.repeat(chars / 2)}ona`,
    ],
    ['breaks throughout', (chars: number) => `D${'  \r\n'.repeat(chars / 4)}ona`],
    ['one long line ending in a break', (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`],
    // #151: the ʻokina and apostrophe the retry drops, alone and between separators.
    ['ʻokina and apostrophes', (chars: number) => `D${"ʻ'".repeat(chars / 2)}ona`],
    ['marks between spaces and hyphens', (chars: number) => `D${" ʻ -'".repeat(chars / 5)}ona`],
  ])(
    'folds %s at the county level in linear time, doubling from 5,000 to 320,000 characters',
    async (_shape, build) => {
      await expectLinearCpuTime(
        (name) => resolve(`${name} County, NM`, 'county'),
        build,
        4 * MAX_CALL_MS,
      );
    },
    0,
  );
});

describe('GeographyService.resolveGeography — case-insensitive matching', () => {
  it('matches a lowercase place name through UPPER(NAME)', async () => {
    queue({
      features: [
        feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
      ],
    });

    await expect(resolve('seattle, WA')).resolves.toMatchObject({ placeFips: '63000' });
    expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'");
  });

  it('matches a lowercase county name', async () => {
    queue({
      features: [feature({ NAME: 'King County', BASENAME: 'King', STATE: '53', COUNTY: '033' })],
    });

    await expect(resolve('king county, WA')).resolves.toMatchObject({ countyFips: '033' });
    expect(requestedUrls[0]).toContain('State_County/MapServer/1');
    expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%KING COUNTY%' AND STATE='53'");
  });

  /**
   * Case-insensitively, "Jersey City" equals both Jersey City's BASENAME and the NAME "Jersey
   * city" of Jersey, GA — the place the caller named is the one whose own name it is.
   */
  it('ranks a BASENAME match above a NAME that only differs by case', async () => {
    queue({
      features: [
        feature({ NAME: 'Jersey city', BASENAME: 'Jersey', STATE: '13', PLACE: '41932' }),
        feature({
          NAME: 'Jersey City city',
          BASENAME: 'Jersey City',
          STATE: '34',
          PLACE: '36000',
        }),
      ],
    });

    await expect(resolve('Jersey City')).resolves.toMatchObject({
      stateFips: '34',
      placeFips: '36000',
    });
  });

  it('still matches a full NAME when no BASENAME equals the term', async () => {
    queue({
      features: [
        feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
        feature({
          NAME: 'Seattle Hill CDP',
          BASENAME: 'Seattle Hill',
          STATE: '53',
          PLACE: '63025',
        }),
      ],
    });

    await expect(resolve('seattle city, WA', 'place')).resolves.toMatchObject({
      placeFips: '63000',
    });
  });

  it('still escapes a quote in the uppercased term', async () => {
    await resolve("O'Fallon, MO", 'place').catch(() => undefined);

    expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%O''FALLON%' AND STATE='29'");
  });
});

describe('GeographyService.resolveGeography — ZIP codes', () => {
  const ZCTA = 'zip code tabulation area';
  const zcta98109 = {
    features: [feature({ NAME: 'ZCTA5 98109', BASENAME: '98109', GEOID: '98109', ZCTA5: '98109' })],
  };
  const hintOf = (err: unknown) =>
    (err as { data: { recovery: { hint: string } } }).data.recovery.hint;

  it('auto-detects a bare 5-digit ZIP as a ZCTA and matches it by GEOID', async () => {
    queue(zcta98109);

    const result = await resolve('98109');

    expect(result).toEqual({ name: 'ZCTA5 98109', geographyType: ZCTA, fipsSummary: '98109' });
    // The ZCTA layer has no STATE, so no parent is reported.
    expect(result).not.toHaveProperty('stateFips');
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1');
    expect(whereClauses()[0]).toBe("GEOID='98109'");
  });

  it('resolves a ZIP+4 by its first five digits', async () => {
    queue(zcta98109);

    await expect(resolve('98109-1234')).resolves.toMatchObject({ fipsSummary: '98109' });
    expect(whereClauses()[0]).toBe("GEOID='98109'");
  });

  it('resolves a ZIP when the ZCTA level is set explicitly', async () => {
    queue(zcta98109);

    await expect(resolve('98109', ZCTA)).resolves.toMatchObject({ geographyType: ZCTA });
  });

  it('says a ZIP with no ZCTA was checked only as one, and points cbp at the ZIP itself', async () => {
    const err = await resolve('98111').catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match', attemptedTypes: [ZCTA] },
    });
    const hint = hintOf(err);
    // #62: what was checked is the diagnosis; the cbp route is the step.
    expect((err as { message: string }).message).toBe(
      'No ZIP Code Tabulation Area (ZCTA) has the code "98111" — it was checked only as a ZCTA, not as a ZIP.',
    );
    expect(hint).toContain('cbp');
    expect(hint).toContain('geography_fips');
    expect(hint).toContain('"zip code"');
    expect(hint).not.toContain('98111');
    expect(hint).not.toContain('only as a ZIP Code Tabulation Area');
    expect(hint).not.toContain(', WA');
    expect(hint).not.toContain('Add the state abbreviation');
    // A ZCTA lookup is an exact code match — there is no spelling variant to retry.
    expect(requestedUrls).toHaveLength(1);
  });

  it('never queries the ZCTA layer for a name that is not a ZIP', async () => {
    const err = await resolve('Seattle', ZCTA).catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'no_match' } });
    expect(hintOf(err)).toContain('5-digit');
    expect(requestedUrls).toHaveLength(0);
  });

  it('rejects county_fips on a ZIP before any request', async () => {
    await expect(resolve('98109', undefined, '033')).rejects.toMatchObject({
      data: { reason: 'county_scope_unsupported', attemptedTypes: [ZCTA] },
    });
    expect(requestedUrls).toHaveLength(0);
  });

  it('leaves a 5-digit name on the place layer when place is set explicitly', async () => {
    await resolve('12420', 'place').catch(() => undefined);

    expect(requestedUrls[0]).toContain('Places_CouSub_ConCity_SubMCD/MapServer/4');
  });
});

describe('GeographyService.resolveGeography — Saint and accent retries', () => {
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';
  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) =>
    feature({ NAME, BASENAME, STATE, PLACE });

  it('retries "Saint" as "St." and prefers the exactly-named row', async () => {
    queue(
      { features: [] },
      { features: [] },
      { features: [] },
      {
        features: [
          place('Lake St. Louis city', 'Lake St. Louis', '29', '40096'),
          place('St. Louis city', 'St. Louis', '29', '65000'),
        ],
      },
    );

    await expect(resolve('Saint Louis, MO')).resolves.toMatchObject({
      name: 'St. Louis city',
      placeFips: '65000',
    });
    // Both levels' primary queries — the place level's two layers, then the county — run
    // before any retry.
    expect(whereClauses()).toEqual([
      "UPPER(NAME) LIKE '%SAINT LOUIS%' AND STATE='29'",
      "UPPER(NAME) LIKE '%SAINT LOUIS%' AND STATE='29'",
      "UPPER(NAME) LIKE '%SAINT LOUIS%' AND STATE='29'",
      "UPPER(NAME) LIKE '%ST. LOUIS%' AND STATE='29'",
      "UPPER(NAME) LIKE '%ST. LOUIS%' AND STATE='29'",
    ]);
    expect(requestedUrls[2]).toContain('State_County/MapServer/1');
    expect(requestedUrls[3]).toContain('Places_CouSub_ConCity_SubMCD/MapServer/4');
  });

  it('retries a county name with "Saint" rewritten', async () => {
    queue(
      { features: [] },
      {
        features: [
          feature({ NAME: 'St. Louis County', BASENAME: 'St. Louis', STATE: '29', COUNTY: '189' }),
        ],
      },
    );

    await expect(resolve('Saint Louis County, MO')).resolves.toMatchObject({ countyFips: '189' });
    expect(whereClauses()[1]).toBe("UPPER(NAME) LIKE '%ST. LOUIS COUNTY%' AND STATE='29'");
  });

  it('retries a bare "St" with its period', async () => {
    // Minnesota's chain ends at the county subdivision level, so four primary queries come first.
    queue(
      { features: [] },
      { features: [] },
      { features: [] },
      { features: [] },
      {
        features: [
          place('North St. Paul city', 'North St. Paul', '27', '46924'),
          place('West St. Paul city', 'West St. Paul', '27', '69700'),
          place('South St. Paul city', 'South St. Paul', '27', '61492'),
          place('St. Paul Park city', 'St. Paul Park', '27', '58036'),
          place('St. Paul city', 'St. Paul', '27', '58000'),
        ],
      },
    );

    await expect(resolve('St Paul, MN')).resolves.toMatchObject({ placeFips: '58000' });
    expect(whereClauses()[3]).toBe(
      "UPPER(NAME) LIKE '%ST PAUL%' AND STATE='27' AND COUSUB<>'00000'",
    );
    expect(whereClauses()[4]).toBe("UPPER(NAME) LIKE '%ST. PAUL%' AND STATE='27'");
  });

  it('retries "St." as "Saint" for the places spelled out in full', async () => {
    queue(
      { features: [] },
      { features: [] },
      { features: [] },
      { features: [place('Saint Jo city', 'Saint Jo', '48', '64184')] },
    );

    await expect(resolve('St. Jo, TX')).resolves.toMatchObject({ placeFips: '64184' });
    expect(whereClauses()[3]).toBe("UPPER(NAME) LIKE '%SAINT JO%' AND STATE='48'");
  });

  it('retries "Ste" as "Ste."', async () => {
    queue(
      { features: [] },
      {
        features: [
          feature({
            NAME: 'Ste. Genevieve County',
            BASENAME: 'Ste. Genevieve',
            STATE: '29',
            COUNTY: '186',
          }),
        ],
      },
    );

    await expect(resolve('Ste Genevieve County, MO')).resolves.toMatchObject({ countyFips: '186' });
    expect(whereClauses()[1]).toBe("UPPER(NAME) LIKE '%STE. GENEVIEVE COUNTY%' AND STATE='29'");
  });

  it('wildcards the letters that carry accents and keeps rows that fold to the term', async () => {
    queue(
      { features: [] },
      {
        features: [
          feature({ NAME: 'Doña Ana County', BASENAME: 'Doña Ana', STATE: '35', COUNTY: '013' }),
          // Matches the wildcard pattern but not the name once accents are folded away.
          feature({ NAME: 'Dina Ina County', BASENAME: 'Dina Ina', STATE: '35', COUNTY: '999' }),
        ],
      },
    );

    await expect(resolve('Dona Ana County, NM')).resolves.toMatchObject({
      name: 'Doña Ana County',
      countyFips: '013',
    });
    expect(whereClauses()[1]).toBe(wildcardWhere(['D________C___TY'], " AND STATE='35'"));
  });

  it('resolves an unaccented place name', async () => {
    queue(
      { features: [] },
      { features: [] },
      { features: [] },
      { features: [place('Española city', 'Española', '35', '25170')] },
    );

    await expect(resolve('Espanola, NM')).resolves.toMatchObject({ placeFips: '25170' });
    expect(whereClauses()[3]).toBe(wildcardWhere(['ESP___L_'], " AND STATE='35'"));
  });

  it('resolves an unaccented statistical-area name, scoped through the row names', async () => {
    queue(
      { features: [] },
      { features: [] },
      {
        features: [
          feature({
            NAME: 'Mayagüez, PR Metro Area',
            BASENAME: 'Mayagüez, PR',
            GEOID: '32420',
          }),
        ],
      },
      { features: [] },
    );

    await expect(resolve('Mayaguez, PR', CBSA)).resolves.toMatchObject({ fipsSummary: '32420' });
    expect(whereClauses()[2]).toBe(wildcardWhere(['M_Y_G_EZ']));
  });

  it('never retries after a primary hit', async () => {
    queue({ features: [place('St. Louis city', 'St. Louis', '29', '65000')] });

    await expect(resolve('St. Louis, MO')).resolves.toMatchObject({ placeFips: '65000' });
    // The place level's two layers, and nothing after them.
    expect(requestedUrls).toHaveLength(2);
  });

  it('reports a retry that matches two rows as ambiguous_name rather than picking one', async () => {
    queue(
      { features: [] },
      { features: [] },
      { features: [] },
      { features: [] },
      {
        features: [
          place('North St. Paul city', 'North St. Paul', '27', '46924'),
          place('West St. Paul city', 'West St. Paul', '27', '69700'),
        ],
      },
    );

    await expect(resolve('Saint Paul, MN')).rejects.toMatchObject({
      data: {
        reason: 'ambiguous_name',
        candidates: [{ fipsSummary: '46924' }, { fipsSummary: '69700' }],
      },
    });
  });

  it('retries only the accent spelling when the name has no Saint token', async () => {
    await resolve('Nowhere, WA').catch(() => undefined);

    expect(whereClauses()).toEqual([
      "UPPER(NAME) LIKE '%NOWHERE%' AND STATE='53'",
      "UPPER(NAME) LIKE '%NOWHERE%' AND STATE='53'",
      "UPPER(NAME) LIKE '%NOWHERE%' AND STATE='53'",
      wildcardWhere(['__WHERE'], " AND STATE='53'"),
      wildcardWhere(['__WHERE'], " AND STATE='53'"),
      wildcardWhere(['__WHERE'], " AND STATE='53'"),
    ]);
  });

  it('never retries a tract name, whose layer holds no Saint or accented names', async () => {
    await resolve('Census Tract 9999, WA').catch(() => undefined);

    expect(requestedUrls).toHaveLength(1);
  });
});

/**
 * TIGERweb writes accented A, C, E, I, N, O, and U on the layers the accent retry searches
 * (measured on 2026-12-17). The retry wildcards A, I, N, O, and U; E and C are common in names and
 * accented in only 18, so their letters stay in the pattern and the rows holding É or Č are matched
 * on their own in the same request, as is the dot above that "Utqiaġvik" stores as a character of
 * its own (U+0307). TIGERweb is faked from the rows each layer holds (live rows, 2026-12-17).
 */
describe('GeographyService.resolveGeography — every accented letter TIGERweb writes', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const COUNTIES = 'State_County/MapServer/1';
  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) => ({
    NAME,
    BASENAME,
    STATE,
    PLACE,
  });

  beforeEach(() => {
    // TIGERweb stores the ġ of "Utqiaġvik" as g and a combining dot above.
    table(INCORPORATED, place('Utqiag\u0307vik city', 'Utqiag\u0307vik', '02', '81920'));
    table(
      CDPS,
      place('César Chávez CDP', 'César Chávez', '48', '14038'),
      // Holds É, which the retry matches on its own, but is no spelling of the names below.
      place('Héroes CDP', 'Héroes', '48', '99901'),
      place('Sčilíp CDP', 'Sčilíp', '30', '66910'),
      place('San José comunidad', 'San José', '72', '76683'),
      place('Hacienda San José comunidad', 'Hacienda San José', '72', '33184'),
    );
    table(COUNTIES, {
      NAME: 'Pointe Coupée Parish',
      BASENAME: 'Pointe Coupée',
      STATE: '22',
      COUNTY: '077',
    });
  });

  it.each([
    ['Cesar Chavez, TX', { stateFips: '48', placeFips: '14038' }],
    ['Scilip, MT', { stateFips: '30', placeFips: '66910' }],
    ['San Jose, PR', { stateFips: '72', placeFips: '76683' }],
    ['Pointe Coupee Parish, LA', { stateFips: '22', countyFips: '077' }],
    ['Utqiagvik, AK', { stateFips: '02', placeFips: '81920' }],
    // ġ typed as one character (U+0121), which TIGERweb's g and dot above are not.
    ['Utqia\u0121vik, AK', { stateFips: '02', placeFips: '81920' }],
  ])('resolves %j, whose accented letter TIGERweb writes', async (name, expected) => {
    await expect(resolve(name)).resolves.toMatchObject(expected);
  });

  it('keeps E and C in the pattern and matches É and Č in the accent retry, after the name as typed', async () => {
    await expect(resolve('Cesar Chavez, TX')).resolves.toMatchObject({ placeFips: '14038' });

    expect(whereClauses()).toEqual([
      "UPPER(NAME) LIKE '%CESAR CHAVEZ%' AND STATE='48'",
      "UPPER(NAME) LIKE '%CESAR CHAVEZ%' AND STATE='48'",
      "UPPER(NAME) LIKE '%CESAR CHAVEZ%' AND STATE='48'",
      wildcardWhere(['CES_R_CH_VEZ'], " AND STATE='48'"),
      wildcardWhere(['CES_R_CH_VEZ'], " AND STATE='48'"),
      wildcardWhere(['CES_R_CH_VEZ'], " AND STATE='48'"),
    ]);
  });

  /** A `_` for each E and C would send "Ace" as `___`: every row in the state. */
  it('never wildcards the E and C of a short name', async () => {
    await expect(resolve('Ace, TX')).rejects.toMatchObject({ data: { reason: 'no_match' } });
    expect(whereClauses().at(-1)).toBe(wildcardWhere(['_CE'], " AND STATE='48'"));

    requestedUrls = [];
    await expect(resolve('Cee, TX')).rejects.toMatchObject({ data: { reason: 'no_match' } });
    // Nothing to wildcard, so no accent retry.
    expect(whereClauses()).toEqual(Array(3).fill("UPPER(NAME) LIKE '%CEE%' AND STATE='48'"));
  });

  it('matches the dot above in the accent retry request it already sends', async () => {
    await expect(resolve('Utqiagvik, AK')).resolves.toMatchObject({ placeFips: '81920' });

    expect(whereClauses()).toEqual([
      "UPPER(NAME) LIKE '%UTQIAGVIK%' AND STATE='02'",
      "UPPER(NAME) LIKE '%UTQIAGVIK%' AND STATE='02'",
      "UPPER(NAME) LIKE '%UTQIAGVIK%' AND STATE='02'",
      wildcardWhere(['_TQ__GV_K'], " AND STATE='02'"),
      wildcardWhere(['_TQ__GV_K'], " AND STATE='02'"),
    ]);
  });

  it('keeps out a row holding É that does not fold to the name', async () => {
    await expect(resolve('Cesar Chavez, TX')).resolves.toMatchObject({ name: 'César Chávez CDP' });
    await expect(resolve('Ossar Chavez, TX')).rejects.toMatchObject({
      data: { reason: 'no_match' },
    });
  });

  it('answers a name found as typed with no retry', async () => {
    await expect(resolve('César Chávez, TX')).resolves.toMatchObject({ placeFips: '14038' });

    expect(whereClauses().join(' ')).not.toContain('_');
  });
});

/**
 * #144: names written the way documents and word processors write them — curly apostrophes, any
 * dash, extra or no-break spaces, a trailing period, a dotted state, a country or ZIP after the
 * state, an abbreviated first word — resolve like their plain spelling, and `%` and `_` are no
 * wildcards. TIGERweb is faked from the rows each layer holds (live rows, 2026-12-16), so every
 * request the service builds is answered as TIGERweb would answer it.
 */
describe('GeographyService.resolveGeography — spellings documents write (#144)', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const CONSOLIDATED = 'Places_CouSub_ConCity_SubMCD/MapServer/3';
  const COUNTIES = 'State_County/MapServer/1';
  const STATES = 'State_County/MapServer/0';
  const METROS = 'CBSA/MapServer/3';
  const ZCTAS = 'PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1';
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';

  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) => ({
    NAME,
    BASENAME,
    STATE,
    PLACE,
  });
  const county = (NAME: string, BASENAME: string, STATE: string, COUNTY: string) => ({
    NAME,
    BASENAME,
    STATE,
    COUNTY,
  });

  const SEATTLE = { stateFips: '53', placeFips: '63000', fipsSummary: '63000' };
  const WASHINGTON_DC = { stateFips: '11', placeFips: '50000', fipsSummary: '50000' };
  const KING_COUNTY = { stateFips: '53', countyFips: '033', fipsSummary: '033' };
  const PRINCE_GEORGES = { stateFips: '24', countyFips: '033', fipsSummary: '033' };
  const WINSTON_SALEM = { stateFips: '37', placeFips: '75000', fipsSummary: '75000' };

  beforeEach(() => {
    table(
      INCORPORATED,
      place('Seattle city', 'Seattle', '53', '63000'),
      place('Winston-Salem city', 'Winston-Salem', '37', '75000'),
      place('Washington city', 'Washington', '11', '50000'),
      place('Washington city', 'Washington', '37', '71220'),
      place('Fort Worth city', 'Fort Worth', '48', '27000'),
      place('Mount Vernon city', 'Mount Vernon', '53', '47560'),
      place('Mount Vernon city', 'Mount Vernon', '29', '50672'),
      place('Point Pleasant city', 'Point Pleasant', '54', '64708'),
      place('Las Vegas city', 'Las Vegas', '32', '40000'),
      place('North Las Vegas city', 'North Las Vegas', '32', '51800'),
      place('South Houston city', 'South Houston', '48', '69020'),
      place('East St. Louis city', 'East St. Louis', '17', '22255'),
      place('West Palm Beach city', 'West Palm Beach', '12', '76600'),
      place('St. Louis city', 'St. Louis', '29', '65000'),
      place('Saint Jo city', 'Saint Jo', '48', '64184'),
      place('S.N.P.J. borough', 'S.N.P.J.', '42', '71620'),
      place("Coeur d'Alene city", "Coeur d'Alene", '16', '16750'),
      place('Wilkes-Barre city', 'Wilkes-Barre', '42', '85152'),
      place('Charlotte Amalie town', 'Charlotte Amalie', '78', '16300'),
    );
    table(
      CDPS,
      place('Mt. Bullion CDP', 'Mt. Bullion', '06', '49726'),
      place('E. Lopez CDP', 'E. Lopez', '48', '23398'),
    );
    table(
      CONSOLIDATED,
      {
        NAME: 'Athens-Clarke County unified government',
        BASENAME: 'Athens-Clarke County',
        STATE: '13',
        CONCITY: '03436',
      },
      {
        NAME: 'Nashville-Davidson metropolitan government',
        BASENAME: 'Nashville-Davidson',
        STATE: '47',
        CONCITY: '52004',
      },
    );
    table(
      COUNTIES,
      county('King County', 'King', '53', '033'),
      county("Prince George's County", "Prince George's", '24', '033'),
      county('Miami-Dade County', 'Miami-Dade', '12', '086'),
      county('District of Columbia', 'District of Columbia', '11', '001'),
      county('Hawaiʻi County', 'Hawaiʻi', '15', '001'),
      county('Kauaʻi County', 'Kauaʻi', '15', '007'),
    );
    table(
      STATES,
      { NAME: 'Washington', BASENAME: 'Washington', STATE: '53', STUSAB: 'WA' },
      { NAME: 'District of Columbia', BASENAME: 'District of Columbia', STATE: '11', STUSAB: 'DC' },
      {
        NAME: 'United States Virgin Islands',
        BASENAME: 'United States Virgin Islands',
        STATE: '78',
        STUSAB: 'VI',
      },
    );
    table(METROS, {
      NAME: 'Seattle-Tacoma-Bellevue, WA Metro Area',
      BASENAME: 'Seattle-Tacoma-Bellevue, WA',
      GEOID: '42660',
      CBSA: '42660',
    });
    table(ZCTAS, { NAME: 'ZCTA5 98109', BASENAME: '98109', GEOID: '98109', ZCTA5: '98109' });
  });

  /** The names a run sent that missed the codes expected, for one assertion over a whole set. */
  const misses = async (names: string[], expected: object, geographyType?: GeographyType) => {
    const missed: string[] = [];
    for (const name of names) {
      const result = await resolve(name, geographyType).catch((e: unknown) => e);
      if (!expect.objectContaining(expected).asymmetricMatch(result)) missed.push(name);
    }
    return missed;
  };

  /** Every code point of a Unicode property, as the strings a name could carry. */
  const everyCodePoint = (property: RegExp) => {
    const chars: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      if (property.test(char)) chars.push(char);
    }
    return chars;
  };
  const hex = (char: string) => `U+${char.codePointAt(0)?.toString(16).toUpperCase()}`;

  describe('unchanged', () => {
    it.each([
      ['St. Louis, MO', { stateFips: '29', placeFips: '65000' }],
      ['Saint Jo, TX', { stateFips: '48', placeFips: '64184' }],
      ['U.S. Virgin Islands', { geographyType: 'state', fipsSummary: '78' }],
      ['Charlotte Amalie, U.S. Virgin Islands', { stateFips: '78', placeFips: '16300' }],
      ['King_County, WA', KING_COUNTY],
      ['S.N.P.J., PA', { stateFips: '42', placeFips: '71620' }],
      ['S.N.P.J.', { stateFips: '42', placeFips: '71620' }],
      ["Coeur d'Alene, ID", { stateFips: '16', placeFips: '16750' }],
      ['Wilkes-Barre, PA', { stateFips: '42', placeFips: '85152' }],
      ['98109', { geographyType: 'zip code tabulation area', fipsSummary: '98109' }],
    ])('resolves %j as before', async (name, expected) => {
      await expect(resolve(name)).resolves.toMatchObject(expected);
    });

    it.each([
      ['Mt. Bullion, CA', { stateFips: '06', placeFips: '49726', censusDesignatedPlace: true }],
      ['E. Lopez, TX', { stateFips: '48', placeFips: '23398', censusDesignatedPlace: true }],
    ])('resolves %j as written, before any respelling', async (name, expected) => {
      await expect(resolve(name)).resolves.toMatchObject(expected);
      expect(whereClauses().join(' ')).not.toMatch(/MOUNT|EAST/);
    });

    it('sends a street address to the geocoder as typed', async () => {
      const address = '1600 Pennsylvania Ave. NW, Washington, D.C. 20500, USA';

      await expect(resolve(address)).rejects.toMatchObject({ data: { reason: 'no_match' } });
      expect(requestedUrls).toHaveLength(1);
      expect(new URL(requestedUrls[0] ?? '').searchParams.get('address')).toBe(address);
    });

    it('keeps the period that closes an initialism', async () => {
      await resolve('S.N.P.J.');

      expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%S.N.P.J.%'");
    });

    it('keeps a dotted suffix that names no state or territory', async () => {
      await resolve('Seattle, X.Y.').catch(() => undefined);

      expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%SEATTLE, X.Y.%'");
    });
  });

  describe('each name the issue lists', () => {
    it.each([
      ['Prince George’s County, MD', PRINCE_GEORGES],
      ['Winston–Salem, NC', WINSTON_SALEM],
      ['Winston Salem, NC', WINSTON_SALEM],
      ['King  County, WA', KING_COUNTY],
      ['King\u00a0County, WA', KING_COUNTY],
      ['Washington, D.C.', WASHINGTON_DC],
      ['Seattle, WA.', SEATTLE],
      ['Seattle, WA, USA', SEATTLE],
      ['Seattle, WA 98109', SEATTLE],
      ['Ft. Worth, TX', { stateFips: '48', placeFips: '27000' }],
      ['Mt. Vernon, WA', { stateFips: '53', placeFips: '47560' }],
      ['D.C.', { geographyType: 'state', fipsSummary: '11' }],
      ['Washington D.C.', WASHINGTON_DC],
      ['Miami Dade County, FL', { stateFips: '12', countyFips: '086' }],
      ['N. Las Vegas, NV', { stateFips: '32', placeFips: '51800' }],
    ])('resolves %j like its plain spelling', async (name, expected) => {
      await expect(resolve(name)).resolves.toMatchObject(expected);
    });

    it.each([
      'Seattle–Tacoma–Bellevue, WA',
      'Seattle Tacoma Bellevue, WA',
      'Seattle-Tacoma-Bellevue, WA.',
      'Seattle-Tacoma-Bellevue, WA, USA',
      'Seattle-Tacoma-Bellevue, WA 98101',
      'Seattle-Tacoma-Bellevue\u202fWA',
    ])('resolves %j at the metropolitan level', async (name) => {
      await expect(resolve(name, CBSA)).resolves.toMatchObject({ fipsSummary: '42660' });
    });

    it.each([
      '%',
      '_',
      '%_%',
      '—',
      '’',
      '...',
      '"',
      '\u200b',
      '-, USA',
      ', USA',
      ',US',
      ' , United States',
      '   ',
      '',
    ])(
      'refuses %j, which has no letter or digit, as name_required without a request',
      async (name) => {
        await expect(resolve(name)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'name_required' },
        });
        expect(requestedUrls).toEqual([]);
      },
    );
  });

  describe('every form of each spelling', () => {
    it('reads every dash and the minus sign as a hyphen', async () => {
      const dashes = [...everyCodePoint(/\p{Pd}/u), '\u2212'];

      expect(dashes.length).toBeGreaterThan(20);
      expect(
        (
          await misses(
            dashes.map((dash) => `Winston${dash}Salem, NC`),
            WINSTON_SALEM,
          )
        ).map((name) => hex(name.charAt(7))),
      ).toEqual([]);
    });

    it('reads a run of spaces and dashes as one separator in the wildcard retry', async () => {
      expect(await misses(['Winston – Salem, NC', 'Winston -Salem, NC'], WINSTON_SALEM)).toEqual(
        [],
      );
      expect(await misses(['Miami - Dade County, FL'], { countyFips: '086' })).toEqual([]);
      // The name as written goes first, spaces kept.
      expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%WINSTON - SALEM%' AND STATE='37'");
    });

    it('reads every kind of whitespace, and % and _, as a space', async () => {
      // The byte-order mark is whitespace to a regex but has no width, so it goes with the format characters.
      const spaces = [...everyCodePoint(/(?!\p{Cf})\s/u), '%', '_'];

      expect(spaces).toEqual(expect.arrayContaining(['\u00a0', '\u202f', '\u2007', '\u3000']));
      expect(
        (
          await misses(
            spaces.map((space) => `King${space}County, WA`),
            KING_COUNTY,
          )
        ).map((name) => hex(name.charAt(4))),
      ).toEqual([]);
      expect(await misses(['King \t\n County, WA', ' King County, WA '], KING_COUNTY)).toEqual([]);
    });

    it('drops every invisible format character', async () => {
      const invisible = everyCodePoint(/\p{Cf}/u);

      expect(invisible).toEqual(expect.arrayContaining(['\u00ad', '\u200b', '\ufeff', '\u2060']));
      expect(
        (
          await misses(
            invisible.map((char) => `Sea${char}ttle, WA`),
            SEATTLE,
          )
        ).map((name) => hex(String.fromCodePoint(name.codePointAt(3) ?? 0))),
      ).toEqual([]);
    });

    it('reads every curly, reversed, modifier, fullwidth, and typewriter apostrophe as straight', async () => {
      const apostrophes = ['‘', '’', '‚', '‛', 'ʼ', '＇', '`', '´'];

      expect(
        await misses(
          apostrophes.map((mark) => `Prince George${mark}s County, MD`),
          PRINCE_GEORGES,
        ),
      ).toEqual([]);
    });

    it('drops every double quotation mark', async () => {
      const quotes = [
        ['"', '"'],
        ['“', '”'],
        ['„', '“'],
        ['‟', '”'],
        ['＂', '＂'],
        ['«', '»'],
        ['‹', '›'],
        ['″', '″'],
      ];

      expect(
        await misses(
          quotes.map(([open, close]) => `${open}Seattle${close}, WA`),
          SEATTLE,
        ),
      ).toEqual([]);
    });

    it('drops the United States written any way after the last comma', async () => {
      const countries = [
        'USA',
        'U.S.A.',
        'U.S.A',
        'US',
        'U.S.',
        'U. S. A.',
        'usa',
        'u.s.',
        'United States',
        'united states of america',
        'United States of America.',
        'USA.',
      ];

      expect(
        await misses(
          countries.flatMap((country) => [
            `Seattle, WA, ${country}`,
            `Seattle, Washington,${country}`,
          ]),
          SEATTLE,
        ),
      ).toEqual([]);
    });

    it('drops a ZIP code or ZIP+4 after the state', async () => {
      expect(
        await misses(
          [
            'Seattle, WA 98109',
            'Seattle, WA 98109-1234',
            'Seattle, WA, 98109',
            'Seattle, WA 98109.',
            'Seattle, WA 98109, USA',
            'Seattle, WA 98109 USA',
            'Seattle, WA 98109-1234 United States',
            'Seattle, Washington 98109',
            'Seattle WA 98109',
          ],
          SEATTLE,
        ),
      ).toEqual([]);
      expect(
        await misses(
          ['Washington, D.C. 20500', 'Washington DC 20001', 'Washington, DC 20500-0003'],
          WASHINGTON_DC,
        ),
      ).toEqual([]);
    });

    it('drops the sentence punctuation after the name', async () => {
      expect(
        await misses(
          [
            'Seattle, WA.',
            'Seattle, WA,',
            'Seattle, WA;',
            'Seattle, WA:',
            'Seattle, WA. ',
            'Seattle.',
          ],
          SEATTLE,
        ),
      ).toEqual([]);
    });

    it('reads a state or territory code written with periods as the code', async () => {
      expect(
        await misses(
          [
            'Washington, D.C.',
            'Washington, D.C',
            'Washington, D. C.',
            'Washington, d.c.',
            'Washington D.C.',
            'Washington,D.C.',
          ],
          WASHINGTON_DC,
        ),
      ).toEqual([]);
      expect(
        await misses(['D.C.', 'd.c.', 'D. C.'], { geographyType: 'state', fipsSummary: '11' }),
      ).toEqual([]);
      expect(await misses(['Seattle, W.A.'], SEATTLE)).toEqual([]);
    });

    it.each([
      [['Ft. Worth, TX', 'Ft Worth, TX', 'FT. WORTH, TX', 'ft. worth, tx'], '27000'],
      [['Mt. Vernon, WA', 'Mt Vernon, WA'], '47560'],
      [['Pt. Pleasant, WV', 'Pt Pleasant, WV'], '64708'],
      [['N. Las Vegas, NV', 'N Las Vegas, NV'], '51800'],
      [['S. Houston, TX', 'S Houston, TX'], '69020'],
      [['E. St. Louis, IL', 'E Saint Louis, IL'], '22255'],
      [['W. Palm Beach, FL', 'W Palm Beach, FL'], '76600'],
    ])('spells out the first word of %j', async (names, placeFips) => {
      expect(await misses(names, { placeFips })).toEqual([]);
    });

    it.each([
      ['Athens Clarke County, GA', '03436'],
      ['Nashville Davidson, TN', '52004'],
      ['Nashville–Davidson, TN', '52004'],
    ])('resolves %j at the consolidated city level', async (name, fipsSummary) => {
      await expect(resolve(name, 'consolidated city')).resolves.toMatchObject({ fipsSummary });
    });

    it.each([
      ['Hawai‘i County, HI', '001'],
      ["Hawai'i County, HI", '001'],
      ['Hawaiʻi County, HI', '001'],
      ['Kaua’i County, HI', '007'],
    ])('resolves %j, whose ʻokina an apostrophe stands in for', async (name, countyFips) => {
      await expect(resolve(name)).resolves.toMatchObject({ stateFips: '15', countyFips });
    });
  });

  describe('the other side of each rule', () => {
    it('keeps a ZIP that follows no state, since nothing marks it as an address', async () => {
      await resolve('Seattle 98109').catch(() => undefined);
      await resolve('WA 98109').catch(() => undefined);

      expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%SEATTLE 98109%'");
      expect(whereClauses()).toContain("UPPER(NAME) LIKE '%WA 98109%'");
    });

    it('keeps a country that follows no comma', async () => {
      await resolve('Seattle USA').catch(() => undefined);

      expect(whereClauses()[0]).toBe("UPPER(NAME) LIKE '%SEATTLE USA%'");
    });

    it('spells out only a listed first word followed by a space', async () => {
      await resolve('N.Las Vegas, NV').catch(() => undefined);
      await resolve('NE Portland, OR').catch(() => undefined);

      expect(whereClauses().join(' ')).not.toMatch(/NORTH/);
    });

    it('sends no respelling for a name found as written', async () => {
      await expect(resolve('Wilkes-Barre, PA')).resolves.toMatchObject({ placeFips: '85152' });

      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%WILKES-BARRE%' AND STATE='42'",
        "UPPER(NAME) LIKE '%WILKES-BARRE%' AND STATE='42'",
      ]);
    });
  });

  describe('a space or hyphen in the accent retry', () => {
    it("is wildcarded inside the accent retry's request, not a retry of its own", async () => {
      await expect(resolve('Winston Salem, NC')).resolves.toMatchObject(WINSTON_SALEM);

      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%WINSTON SALEM%' AND STATE='37'",
        "UPPER(NAME) LIKE '%WINSTON SALEM%' AND STATE='37'",
        "UPPER(NAME) LIKE '%WINSTON SALEM%' AND STATE='37'",
        wildcardWhere(['W__ST___S_LEM'], " AND STATE='37'"),
        wildcardWhere(['W__ST___S_LEM'], " AND STATE='37'"),
      ]);
    });

    it('costs a miss no request beyond the accent retry it already made', async () => {
      await expect(resolve('Winston Salam, NC')).rejects.toMatchObject({
        data: { reason: 'no_match' },
      });

      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%WINSTON SALAM%' AND STATE='37'",
        "UPPER(NAME) LIKE '%WINSTON SALAM%' AND STATE='37'",
        "UPPER(NAME) LIKE '%WINSTON SALAM%' AND STATE='37'",
        wildcardWhere(['W__ST___S_L_M'], " AND STATE='37'"),
        wildcardWhere(['W__ST___S_L_M'], " AND STATE='37'"),
        wildcardWhere(['W__ST___S_L_M'], " AND STATE='37'"),
      ]);
    });

    it('keeps only rows that read as the name, a hyphen and a space alike', async () => {
      // Matches the wildcard pattern, but is no spelling of the name.
      table(INCORPORATED, place('Winstonasalem city', 'Winstonasalem', '37', '99998'));

      await expect(resolve('Winston Salem, NC')).resolves.toMatchObject(WINSTON_SALEM);
    });

    it('answers a row named exactly the name, a hyphen and a space alike', async () => {
      table(COUNTIES, county('Miami-Dade County Park', 'Miami-Dade County Park', '12', '998'));

      await expect(resolve('Miami Dade County, FL')).resolves.toMatchObject({
        countyFips: '086',
      });
    });
  });
});

/**
 * #151: TIGERweb writes the ʻokina into "Hawaiʻi County" and "Kauaʻi County" and leaves it out of
 * every other Hawaii name, and writes a straight apostrophe into about a hundred names, so a caller
 * can type a mark TIGERweb leaves out or leave out one it writes. The accent retry's one request
 * also matches the name with its marks dropped and every row that carries a mark, and reads rows
 * back with both marks dropped; "Hawaiʻi" and "Hawai'i" are the state. TIGERweb is faked from the
 * rows each layer holds (live rows, 2026-12-17).
 */
describe('GeographyService.resolveGeography — an ʻokina or apostrophe typed or left out (#151)', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const COUNTIES = 'State_County/MapServer/1';
  const STATES = 'State_County/MapServer/0';

  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) => ({
    NAME,
    BASENAME,
    STATE,
    PLACE,
  });
  const county = (NAME: string, BASENAME: string, STATE: string, COUNTY: string) => ({
    NAME,
    BASENAME,
    STATE,
    COUNTY,
  });

  const HAWAII_COUNTY = { geographyType: 'county', stateFips: '15', countyFips: '001' };
  const KAUAI_COUNTY = { geographyType: 'county', stateFips: '15', countyFips: '007' };
  const HAWAIIAN_CDPS = [
    'Hawaiian Acres CDP',
    'Hawaiian Beaches CDP',
    'Hawaiian Ocean View CDP',
    'Hawaiian Paradise Park CDP',
    'Royal Hawaiian Estates CDP',
  ];

  beforeEach(() => {
    table(
      INCORPORATED,
      place("Coeur d'Alene city", "Coeur d'Alene", '16', '16750'),
      place("O'Fallon city", "O'Fallon", '29', '54074'),
      place("Faga'alu village", "Faga'alu", '60', '22500'),
    );
    table(
      CDPS,
      place('Kapaa CDP', 'Kapaa', '15', '28850'),
      place('Kapaau CDP', 'Kapaau', '15', '29000'),
      place('Kaneohe CDP', 'Kaneohe', '15', '28250'),
      place('Kaneohe Base CDP', 'Kaneohe Base', '15', '28287'),
      place('Ewa Beach CDP', 'Ewa Beach', '15', '07450'),
      place('Ewa Gentry CDP', 'Ewa Gentry', '15', '07470'),
      place('Lanai City CDP', 'Lanai City', '15', '43700'),
      place('Hilo CDP', 'Hilo', '15', '14650'),
      place('Urban Honolulu CDP', 'Urban Honolulu', '15', '71550'),
      place('Hawaiian Acres CDP', 'Hawaiian Acres', '15', '12450'),
      place('Hawaiian Beaches CDP', 'Hawaiian Beaches', '15', '12500'),
      place('Hawaiian Ocean View CDP', 'Hawaiian Ocean View', '15', '12530'),
      place('Hawaiian Paradise Park CDP', 'Hawaiian Paradise Park', '15', '12600'),
      place('Royal Hawaiian Estates CDP', 'Royal Hawaiian Estates', '15', '68807'),
    );
    table(
      COUNTIES,
      county('Hawaiʻi County', 'Hawaiʻi', '15', '001'),
      county('Honolulu County', 'Honolulu', '15', '003'),
      county('Kauaʻi County', 'Kauaʻi', '15', '007'),
      county('Maui County', 'Maui', '15', '009'),
      county("Prince George's County", "Prince George's", '24', '033'),
      county("Queen Anne's County", "Queen Anne's", '24', '035'),
      county("St. Mary's County", "St. Mary's", '24', '037'),
    );
    table(STATES, { NAME: 'Hawaii', BASENAME: 'Hawaii', STATE: '15', STUSAB: 'HI' });
  });

  describe('unchanged', () => {
    it('answers a name spelled as TIGERweb writes it with the requests it made before', async () => {
      await expect(resolve('Hawaiʻi County, HI')).resolves.toMatchObject(HAWAII_COUNTY);
      expect(whereClauses()).toEqual(["UPPER(NAME) LIKE '%HAWAIʻI COUNTY%' AND STATE='15'"]);

      requestedUrls = [];
      await expect(resolve('Kapaa, HI')).resolves.toMatchObject({ placeFips: '28850' });
      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%KAPAA%' AND STATE='15'",
        "UPPER(NAME) LIKE '%KAPAA%' AND STATE='15'",
        "UPPER(NAME) LIKE '%KAPAA%' AND STATE='15'",
      ]);

      requestedUrls = [];
      await expect(resolve("Hawai'i County, HI")).resolves.toMatchObject(HAWAII_COUNTY);
      expect(requestedUrls).toHaveLength(2);
    });

    it('keeps "Hawaii, HI" ambiguous among the Hawaiian CDPs, with no retry', async () => {
      const err = await resolve('Hawaii, HI').catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'ambiguous_name' } });
      const { candidates } = (err as { data: { candidates: Array<{ name: string }> } }).data;
      expect(candidates.map((c) => c.name).sort()).toEqual(HAWAIIAN_CDPS);
      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%HAWAII%' AND STATE='15'",
        "UPPER(NAME) LIKE '%HAWAII%' AND STATE='15'",
        "UPPER(NAME) LIKE '%HAWAII%' AND STATE='15'",
      ]);
    });

    it('reads "Kauaʻi" alone as its county, which is no state', async () => {
      await expect(resolve('Kauaʻi')).resolves.toMatchObject(KAUAI_COUNTY);
    });

    it('never reads every row back for a name its marks are all of', async () => {
      const err = await resolve('ʻ, HI').catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'no_match' } });
      const { candidates } = (err as { data: { candidates: Array<{ name: string }> } }).data;
      expect(candidates.map((c) => c.name).sort()).toEqual(['Hawaiʻi County', 'Kauaʻi County']);
    });
  });

  describe('each name the issue lists', () => {
    it.each([
      ['Hawaii County, HI', HAWAII_COUNTY],
      ['Hawaii County', HAWAII_COUNTY],
      ['Kauai County, HI', KAUAI_COUNTY],
      ['Kauai, HI', KAUAI_COUNTY],
    ])('resolves %j to the county TIGERweb writes with an ʻokina', async (name, expected) => {
      await expect(resolve(name)).resolves.toMatchObject(expected);
    });

    it.each([
      ['Kapaʻa, HI', '28850'],
      ['Kapa‘a, HI', '28850'],
      ["Kapa'a, HI", '28850'],
      ['Kāneʻohe, HI', '28250'],
      ['ʻEwa Beach, HI', '07450'],
      ['Lānaʻi City, HI', '43700'],
    ])('resolves %j to the place TIGERweb writes without one', async (name, placeFips) => {
      await expect(resolve(name)).resolves.toMatchObject({ stateFips: '15', placeFips });
    });

    it.each([
      ['Honolulu, Hawaiʻi', { geographyType: 'county', countyFips: '003' }],
      ['Hilo, Hawai‘i', { geographyType: 'place', placeFips: '14650' }],
      ["Hilo, Hawai'i", { geographyType: 'place', placeFips: '14650' }],
      ['Hilo, HAWAIʻI', { geographyType: 'place', placeFips: '14650' }],
    ])('scopes %j to Hawaii', async (name, expected) => {
      await expect(resolve(name)).resolves.toMatchObject({ stateFips: '15', ...expected });
      expect(whereClauses().every((where) => where.endsWith(" AND STATE='15'"))).toBe(true);
    });

    it.each(['Hawaiʻi', "Hawai'i", 'Hawai‘i', 'HAWAIʻI'])(
      'reads %j alone as the state',
      async (name) => {
        await expect(resolve(name)).resolves.toMatchObject({
          geographyType: 'state',
          fipsSummary: '15',
        });
        expect(whereClauses()).toEqual(["STUSAB='HI'"]);
      },
    );

    it.each([
      ['Prince Georges County, MD', { stateFips: '24', countyFips: '033' }],
      ['Queen Annes County, MD', { stateFips: '24', countyFips: '035' }],
      ['Coeur dAlene, ID', { stateFips: '16', placeFips: '16750' }],
      ['OFallon, MO', { stateFips: '29', placeFips: '54074' }],
      ['Fagaalu, AS', { stateFips: '60', placeFips: '22500' }],
      ['Fagaʻalu, AS', { stateFips: '60', placeFips: '22500' }],
    ])('resolves %j, whose apostrophe TIGERweb writes', async (name, expected) => {
      await expect(resolve(name)).resolves.toMatchObject(expected);
    });
  });

  describe('the request', () => {
    it('adds the name with its marks dropped, and each mark, to the retry it already sends', async () => {
      await expect(resolve('Kapaʻa, HI')).resolves.toMatchObject({ placeFips: '28850' });

      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%KAPAʻA%' AND STATE='15'",
        "UPPER(NAME) LIKE '%KAPAʻA%' AND STATE='15'",
        "UPPER(NAME) LIKE '%KAPAʻA%' AND STATE='15'",
        wildcardWhere(['K_P___', 'K_P__'], " AND STATE='15'"),
        wildcardWhere(['K_P___', 'K_P__'], " AND STATE='15'"),
        wildcardWhere(['K_P___', 'K_P__'], " AND STATE='15'"),
      ]);
    });

    it('adds no marks-dropped term for a name that has no mark', async () => {
      await expect(resolve('Hawaii County, HI')).resolves.toMatchObject(HAWAII_COUNTY);

      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%HAWAII COUNTY%' AND STATE='15'",
        wildcardWhere(['H_W____C___TY'], " AND STATE='15'"),
      ]);
    });

    it('answers no row a mark brings back unless its name, marks dropped, holds the name', async () => {
      await expect(resolve('Princes County, MD')).rejects.toMatchObject({
        data: { reason: 'no_match' },
      });
      // The county level, then the place level, whose two layers each get the same request.
      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%PRINCES COUNTY%' AND STATE='24'",
        wildcardWhere(['PR__CES_C___TY'], " AND STATE='24'"),
        ...Array(2).fill("UPPER(NAME) LIKE '%PRINCES COUNTY%' AND STATE='24'"),
        ...Array(2).fill(wildcardWhere(['PR__CES_C___TY'], " AND STATE='24'")),
      ]);
    });
  });

  describe('over census_resolve_geography', () => {
    it.each([
      ['Kapaʻa, HI', 'Kapaa CDP', '28850'],
      ['Hawaii County, HI', 'Hawaiʻi County', '001'],
    ])('carries the answer for %j on both surfaces', async (name, rowName, fipsSummary) => {
      const result = await runToolContract(censusResolveGeography, { name });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ name: rowName, fips_summary: fipsSummary });
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain(`## Resolved: ${rowName}`);
      expect(text).toContain(`\`${fipsSummary}\``);
    });
  });
});

describe('GeographyService.resolveGeography — a name matches where it starts a word (#153)', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const SUBDIVISIONS = 'Places_CouSub_ConCity_SubMCD/MapServer/1';
  const CONSOLIDATED = 'Places_CouSub_ConCity_SubMCD/MapServer/3';
  const COUNTIES = 'State_County/MapServer/1';
  const METROS = 'CBSA/MapServer/3';
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';

  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) => ({
    NAME,
    BASENAME,
    STATE,
    PLACE,
  });
  const county = (BASENAME: string, STATE: string, COUNTY: string) => ({
    NAME: `${BASENAME} County`,
    BASENAME,
    STATE,
    COUNTY,
  });
  const subdivision = (
    NAME: string,
    BASENAME: string,
    STATE: string,
    COUNTY: string,
    COUSUB: string,
  ) => ({ NAME, BASENAME, STATE, COUNTY, COUSUB, FUNCSTAT: 'A' });

  beforeEach(() => {
    table(
      INCORPORATED,
      place('Hartford city', 'Hartford', '09', '37000'),
      place('New Haven city', 'New Haven', '09', '52000'),
      place('West Haven city', 'West Haven', '09', '82800'),
      place("Wilson's Mills town", "Wilson's Mills", '37', '74580'),
      place('Winston-Salem city', 'Winston-Salem', '37', '75000'),
      place("Morgan's Point city", "Morgan's Point", '48', '49488'),
      place("Morgan's Point Resort city", "Morgan's Point Resort", '48', '49490'),
      place('Wills Point city', 'Wills Point', '48', '79072'),
      place("O'Fallon city", "O'Fallon", '29', '54074'),
      place("Coeur d'Alene city", "Coeur d'Alene", '16', '16750'),
      place('Wilkes-Barre city', 'Wilkes-Barre', '42', '85152'),
      place('DeKalb city', 'DeKalb', '17', '19161'),
      place('McMinnville city', 'McMinnville', '41', '45000'),
      place('Ottertail city', 'Ottertail', '27', '49174'),
      place('New Castle city', 'New Castle', '18', '53244'),
      place('Greencastle city', 'Greencastle', '18', '29358'),
      place('Park Ridge city', 'Park Ridge', '17', '57875'),
      place('Ridge Farm village', 'Ridge Farm', '17', '64018'),
      place('Woodridge village', 'Woodridge', '17', '83245'),
      place('Cañon City city', 'Cañon City', '08', '11810'),
    );
    table(
      CDPS,
      place('West Hartford CDP', 'West Hartford', '09', '82660'),
      place('New Hartford Center CDP', 'New Hartford Center', '09', '51420'),
      place('Lake Los Angeles CDP', 'Lake Los Angeles', '06', '39612'),
      place('East Los Angeles CDP', 'East Los Angeles', '06', '20802'),
      place('South Point CDP', 'South Point', '48', '69194'),
      place('South Mills CDP', 'South Mills', '37', '63340'),
      place('Kingston CDP', 'Kingston', '53', '35940'),
      place('Lacañon CDP', 'Lacañon', '08', '42915'),
    );
    table(
      SUBDIVISIONS,
      subdivision('West Hartford town', 'West Hartford', '09', '110', '82590'),
      subdivision('New Hartford town', 'New Hartford', '09', '160', '51350'),
      subdivision('Mount Ida town', 'Mount Ida', '55', '043', '54775'),
    );
    table(
      COUNTIES,
      county('King', '53', '033'),
      county('Oneida', '55', '085'),
      county('Otter Tail', '27', '111'),
      county('DeKalb', '17', '037'),
    );
    table(CONSOLIDATED, {
      NAME: 'Louisville/Jefferson County metro government (balance)',
      BASENAME: 'Louisville/Jefferson County',
      STATE: '21',
      CONCITY: '48003',
    });
    table(METROS, {
      NAME: 'Seattle-Tacoma-Bellevue, WA Metro Area',
      BASENAME: 'Seattle-Tacoma-Bellevue, WA',
      GEOID: '42660',
      CBSA: '42660',
    });
  });

  describe('each name the issue lists', () => {
    it.each([
      [
        'W Hartford, CT',
        { geographyType: 'county subdivision', stateFips: '09', countyFips: '110' },
        '82590',
      ],
      [
        'W. Hartford, CT',
        { geographyType: 'county subdivision', stateFips: '09', countyFips: '110' },
        '82590',
      ],
      ['W Haven, CT', { geographyType: 'place', stateFips: '09' }, '82800'],
      ['E Los Angeles, CA', { geographyType: 'place', stateFips: '06' }, '20802'],
      ['S Point, TX', { geographyType: 'place', stateFips: '48' }, '69194'],
      ['S Mills, NC', { geographyType: 'place', stateFips: '37' }, '63340'],
      [
        'Ida, WI',
        { geographyType: 'county subdivision', stateFips: '55', countyFips: '043' },
        '54775',
      ],
      ['Tail, MN', { geographyType: 'county', stateFips: '27' }, '111'],
    ])('resolves %j to the geography it starts a word of', async (name, expected, fipsSummary) => {
      await expect(resolve(name)).resolves.toMatchObject({ ...expected, fipsSummary });
    });

    it('sends the abbreviation retry once "W Hartford" matches only inside "New Hartford"', async () => {
      await expect(resolve('W Hartford, CT')).resolves.toMatchObject({
        name: 'West Hartford town',
      });

      expect(whereClauses()).toEqual([
        "UPPER(NAME) LIKE '%W HARTFORD%' AND STATE='09'",
        "UPPER(NAME) LIKE '%W HARTFORD%' AND STATE='09'",
        "UPPER(NAME) LIKE '%W HARTFORD%' AND STATE='09'",
        "UPPER(NAME) LIKE '%W HARTFORD%' AND STATE='09' AND COUSUB<>'00000'",
        "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'",
        "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'",
        "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'",
        wildcardWhere(['WEST_H_RTF_RD'], " AND STATE='09'"),
        "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09' AND COUSUB<>'00000'",
      ]);
    });

    it.each([
      ['Winston, NC', { stateFips: '37', fipsSummary: '75000' }, 3],
      ['Fallon, MO', { stateFips: '29', fipsSummary: '54074' }, 3],
      ['King, WA', { geographyType: 'county', stateFips: '53', fipsSummary: '033' }, 3],
      ["Coeur d'Alene, ID", { stateFips: '16', fipsSummary: '16750' }, 2],
      ['Wilkes-Barre, PA', { stateFips: '42', fipsSummary: '85152' }, 2],
    ] as const)(
      'resolves %j as before, with the same requests',
      async (name, expected, requests) => {
        await expect(resolve(name)).resolves.toMatchObject(expected);
        expect(requestedUrls).toHaveLength(requests);
      },
    );

    it('resolves "Tacoma, WA" at the metropolitan level as before', async () => {
      await expect(resolve('Tacoma, WA', CBSA)).resolves.toMatchObject({ fipsSummary: '42660' });
      expect(requestedUrls).toHaveLength(2);
    });

    it('resolves "Jefferson County" at the consolidated city level as before', async () => {
      await expect(resolve('Jefferson County', 'consolidated city')).resolves.toMatchObject({
        stateFips: '21',
        fipsSummary: '48003',
      });
      expect(requestedUrls).toHaveLength(1);
    });

    it.each([
      ['Kalb, IL', '17', '19161', 'DeKalb city', 'Kalb', ['KALB', 'K_LB'] as const],
      [
        'Minnville, OR',
        '41',
        '45000',
        'McMinnville city',
        'Minnville',
        ['MINNVILLE', 'M___V_LLE'] as const,
      ],
    ])(
      'answers %j, which matches only inside a word and which no respelling finds, as before',
      async (name, stateFips, placeFips, rowName, partialName, [typed, wildcard]) => {
        await expect(resolve(name)).resolves.toEqual({
          name: rowName,
          geographyType: 'place',
          stateFips,
          placeFips,
          fipsSummary: placeFips,
          partialName,
        });
        // The name as typed at the place and county levels, then the wildcard retry at both.
        expect(whereClauses()).toEqual([
          ...Array(3).fill(`UPPER(NAME) LIKE '%${typed}%' AND STATE='${stateFips}'`),
          ...Array(3).fill(wildcardWhere([wildcard], ` AND STATE='${stateFips}'`)),
        ]);
      },
    );
  });

  describe('what starts a word', () => {
    /**
     * The place row under test, beside a county whose longer name the term starts a word of: the
     * place level answers when the term starts a word of its row, and the county level otherwise.
     */
    it.each([
      ['Hartford', 'West Hartford city', 'a space'],
      ['Salem', 'Winston-Salem city', 'a hyphen'],
      ['Jefferson', 'Louisville/Jefferson city', 'a slash'],
      ['Paso Robles', 'El Paso de Robles (Paso Robles) city', 'an opening parenthesis'],
      ['Louis', 'St.Louis city', 'a period'],
      ['Fallon', "O'Fallon city", 'an elided apostrophe'],
      ['Samu', "Ka'Samu village", 'an apostrophe whose S opens a longer word'],
      ['King', 'Kingston city', 'nothing, where the term opens a longer word'],
    ])('reads %j as starting a word of %j, after %s', async (term, rowName) => {
      table(INCORPORATED, place(rowName, rowName, '04', '99901'));
      table(COUNTIES, county(`${term} Hills`, '04', '901'));

      await expect(resolve(`${term}, AZ`)).resolves.toMatchObject({
        geographyType: 'place',
        name: rowName,
      });
    });

    it.each([
      ['S Point', "Morgan's Point city", "the apostrophe of a possessive 's"],
      ['Kalb', 'DeKalb city', 'a letter'],
      ['66', 'Route 166 city', 'a digit'],
      ['ana', 'Pen\u0303ana city', 'a combining mark'],
    ])('reads %j as inside a word of %j, after %s', async (term, rowName) => {
      table(INCORPORATED, place(rowName, rowName, '04', '99901'));
      table(COUNTIES, county(`${term} Hills`, '04', '901'));

      await expect(resolve(`${term}, AZ`)).resolves.toMatchObject({
        geographyType: 'county',
        name: `${term} Hills County`,
      });
    });

    it('reads the wildcard retry the way it matched, accents and all', async () => {
      // "Lacañon" holds CANON inside a word once folded, so Cañon City is the one row left.
      await expect(resolve('Canon, CO')).resolves.toMatchObject({
        stateFips: '08',
        fipsSummary: '11810',
      });
      expect(whereClauses().at(-1)).toBe(wildcardWhere(['C____'], " AND STATE='08'"));
    });
  });

  describe('an ambiguous_name list', () => {
    it('loses only the rows the name sits inside a word of', async () => {
      await expect(resolve('Ridge, IL')).rejects.toMatchObject({
        data: {
          reason: 'ambiguous_name',
          candidates: [
            expect.objectContaining({ name: 'Park Ridge city', fipsSummary: '57875' }),
            expect.objectContaining({ name: 'Ridge Farm village', fipsSummary: '64018' }),
          ],
        },
      });
    });

    it('settles on its one row the name starts a word of', async () => {
      await expect(resolve('Castle, IN')).resolves.toMatchObject({
        name: 'New Castle city',
        fipsSummary: '53244',
      });
    });
  });

  describe('over census_resolve_geography', () => {
    it.each([
      ['W Hartford, CT', 'West Hartford town', '82590'],
      ['Kalb, IL', 'DeKalb city', '19161'],
    ])('carries the answer for %j on both surfaces', async (name, rowName, fipsSummary) => {
      const result = await runToolContract(censusResolveGeography, { name });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ name: rowName, fips_summary: fipsSummary });
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain(`## Resolved: ${rowName}`);
      expect(text).toContain(`\`${fipsSummary}\``);
    });
  });
});

/** Rows as TIGERweb's place, county, and subdivision layers publish them, captured on 2026-12-31. */
describe('GeographyService.resolveGeography — how much of a word a name matches', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const SUBDIVISIONS = 'Places_CouSub_ConCity_SubMCD/MapServer/1';
  const COUNTIES = 'State_County/MapServer/1';
  const STATES = 'State_County/MapServer/0';
  const METROS = 'CBSA/MapServer/3';
  const METRO = 'metropolitan statistical area/micropolitan statistical area';
  const AUGUSTA = 'Augusta-Richmond County consolidated government (balance)';

  const place = (NAME: string, BASENAME: string, STATE: string, PLACE: string) => ({
    NAME,
    BASENAME,
    STATE,
    PLACE,
  });
  const county = (BASENAME: string, STATE: string, COUNTY: string) => ({
    NAME: `${BASENAME} County`,
    BASENAME,
    STATE,
    COUNTY,
  });
  const township = (BASENAME: string, STATE: string, COUNTY: string, COUSUB: string) => ({
    NAME: `${BASENAME} township`,
    BASENAME,
    STATE,
    COUNTY,
    COUSUB,
    FUNCSTAT: 'A',
  });

  beforeEach(() => {
    table(
      INCORPORATED,
      place('Onycha town', 'Onycha', '01', '57024'),
      place('Bokchito town', 'Bokchito', '40', '07350'),
      place('Nolanville city', 'Nolanville', '48', '51708'),
      place('Cedar Rapids city', 'Cedar Rapids', '19', '12000'),
      place('Manorhaven village', 'Manorhaven', '36', '45106'),
      place('Muncy borough', 'Muncy', '42', '52264'),
      place('McMinnville city', 'McMinnville', '41', '45000'),
      place('McMinnville city', 'McMinnville', '47', '45100'),
      place('Winston-Salem city', 'Winston-Salem', '37', '75000'),
      place('West Hollywood city', 'West Hollywood', '06', '84410'),
      place('The Dalles city', 'The Dalles', '41', '72950'),
      place('Macon-Bibb County', 'Macon-Bibb County', '13', '49008'),
      place(AUGUSTA, AUGUSTA, '13', '04204'),
      place('County Line town', 'County Line', '01', '17968'),
      place('Parish village', 'Parish', '36', '56341'),
    );
    table(CDPS, place('Wellston CDP', 'Wellston', '26', '85300'));
    table(
      COUNTIES,
      county('Tuscola', '26', '157'),
      county('Gila', '04', '007'),
      county('Osceola', '12', '097'),
      county('McLennan', '48', '309'),
      county('Trigg', '21', '221'),
      county("O'Brien", '19', '141'),
      county('Macon', '13', '193'),
    );
    table(
      SUBDIVISIONS,
      township('Stonycreek', '42', '111', '74440'),
      township('Stonycreek', '42', '021', '74432'),
      township('Wells', '26', '041', '85240'),
    );
    table(
      STATES,
      { NAME: 'Pennsylvania', BASENAME: 'Pennsylvania', STATE: '42', STUSAB: 'PA' },
      { NAME: 'Ohio', BASENAME: 'Ohio', STATE: '39', STUSAB: 'OH' },
    );
    table(METROS, {
      NAME: 'Tyler, TX Metro Area',
      BASENAME: 'Tyler, TX',
      GEOID: '46340',
      CBSA: '46340',
    });
    table('CBSA/MapServer/4');
  });

  const call = (name: string, geography_type?: GeographyType) =>
    runToolContract(censusResolveGeography, { name, ...(geography_type && { geography_type }) });
  const partly = (typed: string, rowName: string) =>
    `"${typed}" matches only part of the name ${rowName}. Confirm this is the place you meant.`;

  describe('letters inside a longer word', () => {
    it.each([
      ['NYC', undefined, ['Onycha town'], '"Onycha town, AL"', 'No place or county matched "NYC"'],
      ['NYC', 'place', ['Onycha town'], '"Onycha town, AL"', 'No place matched "NYC"'],
      [
        'NYC',
        'county subdivision',
        ['Stonycreek township', 'Stonycreek township'],
        '"Stonycreek township, PA" (county 111), "Stonycreek township, PA" (county 021)',
        'No county subdivision matched "NYC"',
      ],
      [
        'OKC',
        undefined,
        ['Bokchito town'],
        '"Bokchito town, OK"',
        'No place or county matched "OKC"',
      ],
      // A state narrows the rows, and leaves the letters no more a name than they were.
      [
        'OKC, OK',
        undefined,
        ['Bokchito town'],
        '"Bokchito town, OK"',
        'No place or county named "OKC" exists in OK',
      ],
      [
        'OKC Okla.',
        undefined,
        ['Bokchito town'],
        '"Bokchito town, OK"',
        'No place or county named "OKC" exists in OK',
      ],
      [
        'LA County',
        undefined,
        ['Tuscola County', 'Gila County', 'Osceola County'],
        '"Tuscola County, MI", "Gila County, AZ", "Osceola County, FL"',
        'No county matched "LA County"',
      ],
    ] as const)(
      'answers %j at %s with no_match and the names that contain them',
      async (name, level, held, listed, message) => {
        const err = (await resolve(name, level).catch((e: unknown) => e)) as {
          code: number;
          data: { candidates: { name: string }[]; reason: string; recovery: { hint: string } };
          message: string;
        };

        expect(err.data?.reason).toBe('no_match');
        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect(err.message).toBe(`${message}: these letters appear only inside longer words.`);
        expect(err.data.candidates.map((candidate) => candidate.name)).toEqual(held);
        // The full name comes first: a state alone sends "OKC" to "OKC, OK", the same miss.
        expect(err.data.recovery.hint).toContain(
          `Spell the name out in full first. Names that contain these letters: ${listed}. `,
        );
        expect(err.data.recovery.hint.startsWith('Spell the name out in full')).toBe(true);
      },
    );

    it('carries the listed names on both surfaces of the tool', async () => {
      const result = await call('NYC');

      expect(result.isError).toBe(true);
      expect(result.content.map((c) => ('text' in c ? c.text : '')).join('\n')).toContain(
        'Names that contain these letters: "Onycha town, AL".',
      );
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'no_match',
            candidates: [{ name: 'Onycha town', fipsSummary: '57024', stateAbbr: 'AL' }],
          },
        },
      });
    });

    it('sends the requests it did, and no place request for "LA County"', async () => {
      await expect(resolve('NYC')).rejects.toMatchObject({ data: { reason: 'no_match' } });
      expect(requestedUrls).toHaveLength(6);
      requestedUrls = [];
      await expect(resolve('LA County')).rejects.toMatchObject({
        data: { reason: 'no_match', attemptedTypes: ['county'] },
      });
      expect(requestedUrls).toHaveLength(2);
    });

    it.each([
      ['Lennan County', undefined, 'McLennan County'],
      ['anorhaven village', undefined, 'Manorhaven village'],
      ['anorhaven', undefined, 'Manorhaven village'],
      ['rigg County', undefined, 'Trigg County'],
      ['ennsylvania', 'state', 'Pennsylvania'],
      // Under five letters, only the whole name without its first letter reads as one cut short.
      ['uncy', undefined, 'Muncy borough'],
      ['hio', 'state', 'Ohio'],
      ['yler', METRO, 'Tyler, TX Metro Area'],
    ] as const)(
      'still answers %j at %s, which reads as a name cut short, with a notice',
      async (name, level, rowName) => {
        const result = await call(name, level);

        expect(result.structuredContent).toMatchObject({
          name: rowName,
          notice: partly(name, rowName),
        });
        expect(readNotice(result)).toBe(partly(name, rowName));
      },
    );

    it('keeps "Minnville" ambiguous_name among the names whose joined prefix it leaves out', async () => {
      await expect(resolve('Minnville')).rejects.toMatchObject({
        data: {
          reason: 'ambiguous_name',
          candidates: [
            expect.objectContaining({ name: 'McMinnville city', stateAbbr: 'OR' }),
            expect.objectContaining({ name: 'McMinnville city', stateAbbr: 'TN' }),
          ],
        },
      });
    });
  });

  describe('a one-row answer', () => {
    it.each([
      ['NOLA', 'NOLA', 'Nolanville city'],
      ['NOLA, TX', 'NOLA', 'Nolanville city'],
      ['uncy, PA', 'uncy', 'Muncy borough'],
      ['haven village, NY', 'haven village', 'Manorhaven village'],
      // Whole words, but not the name's first: Hollywood is part of Los Angeles.
      ['Hollywood, CA', 'Hollywood', 'West Hollywood city'],
      ['hollywood city, CA', 'hollywood city', 'West Hollywood city'],
      ['Cedar Rapid, IA', 'Cedar Rapid', 'Cedar Rapids city'],
      ['Minnville, OR', 'Minnville', 'McMinnville city'],
      ['Minnville Ore.', 'Minnville', 'McMinnville city'],
    ])('for %j says which part of the name matched', async (name, typed, rowName) => {
      const result = await call(name);

      expect(result.structuredContent).toMatchObject({
        name: rowName,
        notice: partly(typed, rowName),
      });
      expect(readNotice(result)).toBe(partly(typed, rowName));
    });

    it.each([
      ['Winston, NC', 'Winston-Salem city'],
      ['Salem, NC', 'Winston-Salem city'],
      ['West Hollywood, CA', 'West Hollywood city'],
      ['Dalles, OR', 'The Dalles city'],
      ['Brien County, IA', "O'Brien County"],
      ['Macon County, GA', 'Macon County'],
    ])('for %j, whose words match whole, carries no notice', async (name, rowName) => {
      const result = await call(name);

      expect(result.structuredContent).toMatchObject({ name: rowName });
      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it('puts the part-of-a-word notice ahead of the same-named subdivision', async () => {
      const result = await call('Wells, MI', 'place');

      expect(result.structuredContent).toMatchObject({
        name: 'Wellston CDP',
        notice: `${partly('Wells', 'Wellston CDP')} Wells township (county 041, county subdivision 85240) shares this name and has its own government: resolve it with geography_type "county subdivision".`,
      });
    });
  });

  describe('a name starting with a number, at a level set', () => {
    beforeEach(() => {
      table(SUBDIVISIONS, {
        NAME: '15025 UT',
        BASENAME: '15025',
        STATE: '27',
        COUNTY: '031',
        COUSUB: '00097',
        FUNCSTAT: 'S',
      });
    });

    it.each(['5025 ut', '5025 UT, MN'])(
      'sends %j, the end of another number, on to the geocoder as any other miss',
      async (name) => {
        await resolve(name, 'county subdivision').catch(() => undefined);

        expect(requestedUrls.at(-1)).toContain('geocoding.geo.census.gov');
      },
    );
  });

  describe('a name holding "County" or "Parish" that no county has', () => {
    it.each([
      ['Macon-Bibb County, GA', '49008', 4],
      ['Macon-Bibb County', '49008', 4],
      ['Macon Bibb County, GA', '49008', 6],
      ['Parish, NY', '56341', 4],
      ['Augusta-Richmond County consolidated government (balance), GA', '04204', 4],
      ['County Line, AL', '17968', 4],
    ])('resolves %j to the place of that name', async (name, placeFips, requests) => {
      await expect(resolve(name)).resolves.toMatchObject({ geographyType: 'place', placeFips });
      expect(requestedUrls).toHaveLength(requests);
    });

    it('asks no place level for a name a county has', async () => {
      await expect(resolve('Macon County, GA')).resolves.toMatchObject({ countyFips: '193' });
      expect(requestedUrls).toHaveLength(1);
    });

    it.each([
      ['Macon-Bibb County, GA', 'county', undefined, ['county'], 2],
      ['Macon-Bibb County, GA', undefined, '021', ['county'], 2],
    ] as const)(
      'keeps %j at %s in county %s off the place level',
      async (name, level, countyFips, attemptedTypes, requests) => {
        await expect(resolve(name, level, countyFips)).rejects.toMatchObject({
          data: { reason: 'no_match', attemptedTypes },
        });
        expect(requestedUrls).toHaveLength(requests);
      },
    );

    it('names both levels when neither has it', async () => {
      await expect(resolve('LA County, CA')).rejects.toMatchObject({
        message: 'No county or place named "LA County" exists in CA.',
        data: { reason: 'no_match', attemptedTypes: ['county', 'place'] },
      });
      await expect(resolve('Nowhere County Fairgrounds, GA')).rejects.toMatchObject({
        data: { reason: 'no_match', attemptedTypes: ['county', 'place'] },
      });
    });
  });
});

/** Rows as TIGERweb's place and county layers publish them, captured on 2026-12-31. */
describe('GeographyService.resolveGeography — the places a county shares its name with', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const SUBDIVISIONS = 'Places_CouSub_ConCity_SubMCD/MapServer/1';
  const COUNTIES = 'State_County/MapServer/1';

  const row = (NAME: string, BASENAME: string, STATE: string, PLACE: string) => ({
    NAME,
    BASENAME,
    STATE,
    PLACE,
  });
  const county = (BASENAME: string, STATE: string, COUNTY: string) => ({
    NAME: `${BASENAME} County`,
    BASENAME,
    STATE,
    COUNTY,
  });
  const AUGUSTA = 'Augusta-Richmond County consolidated government (balance)';
  const LOUISVILLE = 'Louisville/Jefferson County metro government (balance)';

  beforeEach(() => {
    table(
      INCORPORATED,
      row('Macon-Bibb County', 'Macon-Bibb County', '13', '49008'),
      row('San Buenaventura (Ventura) city', 'San Buenaventura (Ventura)', '06', '65042'),
      row(AUGUSTA, AUGUSTA, '13', '04204'),
      row('Richmond Hill city', 'Richmond Hill', '13', '65044'),
      row(LOUISVILLE, LOUISVILLE, '21', '48006'),
      row('Lexington-Fayette urban county', 'Lexington-Fayette', '21', '46027'),
      row(
        'Lynchburg, Moore County metropolitan government',
        'Lynchburg, Moore County',
        '47',
        '44382',
      ),
      row('Mentor-on-the-Lake city', 'Mentor-on-the-Lake', '39', '49098'),
    );
    table(
      CDPS,
      row('Evans CDP', 'Evans', '13', '28044'),
      row('North Ventura Avenue CDP', 'North Ventura Avenue', '06', '52390'),
      row('Urban Honolulu CDP', 'Urban Honolulu', '15', '71550'),
      row('East Honolulu CDP', 'East Honolulu', '15', '06290'),
      row('Clinton CDP', 'Clinton', '42', '14296'),
      row('Clinton CDP', 'Clinton', '42', '14312'),
      row('Doña Ana CDP', 'Doña Ana', '35', '21110'),
      row('Merrick CDP', 'Merrick', '36', '46668'),
      row('Dixie CDP', 'Dixie', '53', '17985'),
      row('Dixie CDP', 'Dixie', '54', '21772'),
      row('Candler-McAfee CDP', 'Candler-McAfee', '13', '12834'),
    );
    table(
      COUNTIES,
      county('Macon', '13', '193'),
      county('Evans', '13', '109'),
      county('Ventura', '06', '111'),
      county('Honolulu', '15', '003'),
      county('Richmond', '13', '245'),
      county('Jefferson', '21', '111'),
      county('Fayette', '21', '067'),
      county('Moore', '47', '127'),
      county('Clinton', '42', '035'),
      county('Doña Ana', '35', '013'),
      county('Merrick', '31', '121'),
      county('Dixie', '12', '029'),
      county('Lake', '39', '085'),
      county('Candler', '13', '043'),
      county('Queens', '36', '081'),
    );
    table(SUBDIVISIONS, {
      NAME: 'Clinton township',
      BASENAME: 'Clinton',
      STATE: '42',
      COUNTY: '081',
      COUSUB: '14336',
      FUNCSTAT: 'A',
    });
  });

  it.each([
    ['La Due, MO', '39638'],
    ['Ladue, MO', '39656'],
    ['La Porte, IN', '42246'],
    ['LaPorte, IN', '091'],
  ])('preserves the literal spelling of %s before trying a prefix variant', async (name, code) => {
    table(
      INCORPORATED,
      row('La Due village', 'La Due', '29', '39638'),
      row('Ladue city', 'Ladue', '29', '39656'),
      row('La Porte city', 'La Porte', '18', '42246'),
    );
    table(COUNTIES, county('LaPorte', '18', '091'));
    await expect(resolve(name)).resolves.toMatchObject({ fipsSummary: code });
  });

  it.each([
    ['Harding Gill Tract', 'TX', '48', '32246'],
    ['Patterson Tract', 'CA', '06', '56120'],
    ['Monterey Park Tract', 'CA', '06', '48916'],
    ['McClenney Tract', 'CA', '06', '44770'],
  ])('finds %s as a place after a tract miss', async (base, abbr, state, place) => {
    table(CDPS, row(`${base} CDP`, base, state, place));
    for (const spelling of new Set([base, `${base} CDP`, base.replace(/^Mc/, 'Mc ')])) {
      const result = await runToolContract(censusResolveGeography, {
        name: `${spelling}, ${abbr}`,
      });
      expect(result.structuredContent).toMatchObject({
        geography_type: 'place',
        place_fips: place,
        census_designated_place: true,
      });
      expect(textOf(result)).toContain(place);
    }
  });

  it('keeps the address reading of an identifier-first name', async () => {
    await expect(resolve('001200 Tract, CA', 'tract')).rejects.toMatchObject({
      data: { reason: 'no_match', address: '001200 Tract, CA' },
    });
    expect(requestedUrls).toHaveLength(1);
  });

  it.each([
    ['Census Tract 12, CA', undefined, undefined],
    ['12.01 Tract, CA', undefined, undefined],
    ['Census Tract, CA', undefined, undefined],
    ['Patterson Tract, CA', 'tract', undefined],
    ['Patterson Tract, CA', undefined, '001'],
  ] as const)('keeps the tract scope of %s with %s and %s', async (name, type, code) => {
    table(CDPS, row('Patterson Tract CDP', 'Patterson Tract', '06', '56120'));
    await expect(resolve(name, type, code)).rejects.toMatchObject({
      data: { reason: 'no_match', attemptedTypes: ['tract'] },
    });
    expect(requestedUrls).toHaveLength(1);
  });

  describe('prefix variants', () => {
    beforeEach(() => {
      table(
        INCORPORATED,
        row('LaSalle city', 'LaSalle', '17', '42184'),
        row('DeSoto city', 'DeSoto', '48', '20092'),
        row('McAllen city', 'McAllen', '48', '45384'),
        row('Le Sueur city', 'Le Sueur', '27', '36746'),
        row('La Crosse city', 'La Crosse', '55', '40775'),
        row('Port Arthur city', 'Port Arthur', '48', '58820'),
        row('Point Hope city', 'Point Hope', '02', '61630'),
        row('Port Hope village', 'Port Hope', '26', '65800'),
        row('Port St. Lucie city', 'Port St. Lucie', '12', '58715'),
        row('Port Isabel city', 'Port Isabel', '48', '58892'),
        row('SeaTac city', 'SeaTac', '53', '62288'),
        row('DuPont city', 'DuPont', '53', '18965'),
        row('WaKeeney city', 'WaKeeney', '20', '74450'),
        row('Denver city', 'Denver', '08', '20000'),
        row('La Cañada Flintridge city', 'La Cañada Flintridge', '06', '39003'),
      );
      table(
        CDPS,
        row('Point Isabel CDP', 'Point Isabel', '18', '60894'),
        row('MacArthur CDP', 'MacArthur', '54', '49564'),
        row("Port O'Connor CDP", "Port O'Connor", '48', '58952'),
        row('Port Hadlock-Irondale CDP', 'Port Hadlock-Irondale', '53', '55620'),
      );
      table(
        COUNTIES,
        county('LaPorte', '18', '091'),
        county('DeKalb', '13', '089'),
        county('Le Sueur', '27', '079'),
      );
    });

    it.each([
      ['La Salle, IL', '42184'],
      ['La Salle city, IL', '42184'],
      ['De Soto, TX', '20092'],
      ['Mc Allen, TX', '45384'],
      ['La Porte County, IN', '091'],
      ['De Kalb County, GA', '089'],
      ['LeSueur, MN', '36746'],
      ['lacrosse, WI', '40775'],
      ['Pt Arthur, TX', '58820'],
      ['Pt. Hope, MI', '65800'],
      ['Pt Hope, AK', '61630'],
      ['PT ST LUCIE, FL', '58715'],
      ['Pt. Saint Lucie, FL', '58715'],
      ['Sea Tac, WA', '62288'],
      ['Du Pont, WA', '18965'],
      ['Wa Keeney, KS', '74450'],
      ['Mac Arthur, WV', '49564'],
      ['LaCanada Flintridge, Calif.', '39003'],
      ['Pt OConnor, TX', '58952'],
      ['Pt Hadlock Irondale, WA', '55620'],
    ])('finds the full name for %s on both surfaces', async (name, code) => {
      const result = await runToolContract(censusResolveGeography, { name });
      expect(result.structuredContent).toMatchObject({ fips_summary: code });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(textOf(result)).toContain(code);
    });

    it.each(['De Nver, CO', 'La Sall, IL', 'Pt Arthu, TX'])(
      'does not invent a boundary or accept part of a new spelling for %s',
      async (name) => {
        await expect(resolve(name)).rejects.toMatchObject({ data: { reason: 'no_match' } });
      },
    );

    it('honors an explicit level when the place and county both use a space', async () => {
      await expect(resolve('LeSueur, MN', 'county')).resolves.toMatchObject({ countyFips: '079' });
    });

    it.each([
      ['Pt Hope', 'Point Hope city', 'Port Hope village'],
      ['Pt. Isabel', 'Point Isabel CDP', 'Port Isabel city'],
    ])('retains both expansions of %s in the ambiguity', async (name, point, port) => {
      const result = await runToolContract(censusResolveGeography, { name });
      const text = textOf(result);
      for (const candidate of [point, port]) {
        expect(result.structuredContent).toMatchObject({
          error: {
            data: {
              reason: 'ambiguous_name',
              candidates: expect.arrayContaining([expect.objectContaining({ name: candidate })]),
              recovery: { hint: expect.stringContaining(candidate) },
            },
          },
        });
        expect(text).toContain(candidate);
      }
    });
  });

  it.each([
    ['Boise', 'ID', '16', '015', 'Boise City city', '08830'],
    ['Salt Lake', 'UT', '49', '035', 'Salt Lake City city', '67000'],
    ['Oklahoma', 'OK', '40', '109', 'Oklahoma City city', '55000'],
    ['Atlantic', 'NJ', '34', '001', 'Atlantic City city', '02080'],
    ['Grant', 'WV', '54', '023', 'Grant Town town', '32908'],
  ])('names the longer place alongside %s County', async (base, abbr, state, code, name, place) => {
    table(COUNTIES, county(base, state, code));
    table(INCORPORATED, row(name, name.slice(0, -5), state, place));
    const result = await runToolContract(censusResolveGeography, { name: `${base}, ${abbr}` });
    const notice = `${name} (place ${place}) starts with this name. Use ${place} as geography_fips and ${state} as parent_fips at geography_level "place".`;
    expect(result.structuredContent).toMatchObject({ county_fips: code, notice });
    expect(readNotice(result)).toBe(notice);
    expect(requestedUrls).toHaveLength(abbr === 'NJ' ? 4 : 3);
  });

  it('keeps only the same-state longer names even with no state in the input', async () => {
    table(COUNTIES, county('Sierra', '06', '091'));
    table(
      CDPS,
      row('Sierra City CDP', 'Sierra City', '06', '71778'),
      row('Sierra Village CDP', 'Sierra Village', '06', '71834'),
      row('Sierra Town CDP', 'Sierra Town', '12', '11111'),
      row('Sierra City East CDP', 'Sierra City East', '06', '11112'),
    );
    const result = await runToolContract(censusResolveGeography, { name: 'Sierra' });
    expect(readNotice(result)).toBe(
      'Sierra City CDP (place 71778) and Sierra Village CDP (place 71834) start with this name. Use one of these place codes as geography_fips and 06 as parent_fips at geography_level "place".',
    );
  });

  it('keeps subdivision, alias and prefix advice together without another request', async () => {
    table(COUNTIES, county('Union', '34', '039'));
    table(INCORPORATED, row('Union City city', 'Union City', '34', '74630'));
    table(CDPS, row('Union CDP', 'Union', '34', '74478'));
    table(SUBDIVISIONS, {
      NAME: 'Union township',
      BASENAME: 'Union',
      STATE: '34',
      COUNTY: '039',
      COUSUB: '74480',
      FUNCSTAT: 'A',
    });
    const result = await runToolContract(censusResolveGeography, { name: 'Union, NJ' });
    const notice = readNotice(result);
    expect(notice).toContain('Union township');
    expect(notice).toContain('Union CDP (place 74478) also goes by this name.');
    expect(notice).toContain('Union City city (place 74630) starts with this name.');
    expect(result.structuredContent).toMatchObject({ notice });
    expect(requestedUrls).toHaveLength(4);
  });

  it('lists an established Town alias only once', async () => {
    table(COUNTIES, county('Franklin', '25', '011'));
    table(INCORPORATED, row('Franklin Town city', 'Franklin Town', '25', '25172'));
    const result = await runToolContract(censusResolveGeography, { name: 'Franklin, MA' });
    expect(readNotice(result)).toBe(one('Franklin Town city', '25172', '25'));
  });

  it.each(['Midwest', 'mIDWeST.'])(
    'preserves the place for %s with a region alternative',
    async (name) => {
      table(INCORPORATED, row('Midwest town', 'Midwest', '56', '52445'));
      const result = await runToolContract(censusResolveGeography, { name });
      expect(result.structuredContent).toMatchObject({
        name: 'Midwest town',
        notice: expect.stringContaining('geography_level "region" with geography_fips "2"'),
      });
      expect(result.structuredContent).toMatchObject({ notice: readNotice(result) });
      expect(requestedUrls).toHaveLength(2);
    },
  );

  it.each([
    ['Midwest, WY', undefined],
    ['Northwest', undefined],
    ['Midwest', 'place'],
  ] as const)('adds no region advice to %s at %s', async (name, type) => {
    table(
      INCORPORATED,
      row('Midwest town', 'Midwest', '56', '52445'),
      row('Northwest city', 'Northwest', '37', '11111'),
    );
    await expect(resolve(name, type)).resolves.not.toHaveProperty('regionHint');
  });

  it.each([
    ['Northeast', '1'],
    ['South', '3'],
    ['West', '4'],
  ])('keeps candidates and adds the region code for %s', async (name, code) => {
    table(
      INCORPORATED,
      row(`${name} city`, name, '48', '77332'),
      row(`${name} town`, name, '28', '78680'),
    );
    const result = await runToolContract(censusResolveGeography, { name });
    const hint = `geography_level "region" with geography_fips "${code}"`;
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'ambiguous_name',
          candidates: [{ name: `${name} city` }, { name: `${name} town` }],
          recovery: { hint: expect.stringContaining(hint) },
        },
      },
    });
    expect(textOf(result)).toContain(hint);
    expect(requestedUrls).toHaveLength(2);
  });

  const one = (name: string, code: string, state: string) =>
    `${name} (place ${code}) also goes by this name. Use ${code} as geography_fips and ${state} as parent_fips at geography_level "place".`;

  it.each([
    ['Macon, GA', '193', one('Macon-Bibb County', '49008', '13'), 3],
    ['Evans, GA', '109', one('Evans CDP', '28044', '13'), 3],
    ['Ventura, CA', '111', one('San Buenaventura (Ventura) city', '65042', '06'), 3],
    ['Honolulu, HI', '003', one('Urban Honolulu CDP', '71550', '15'), 3],
    ['Richmond, GA', '245', one(AUGUSTA, '04204', '13'), 3],
    ['Jefferson, KY', '111', one(LOUISVILLE, '48006', '21'), 3],
    ['Fayette, KY', '067', one('Lexington-Fayette urban county', '46027', '21'), 3],
    ['Moore, TN', '127', one('Lynchburg, Moore County metropolitan government', '44382', '47'), 3],
    // Found by the accent respelling, whose rows are read back the same way.
    ['Dona Ana, NM', '013', one('Doña Ana CDP', '21110', '35'), 6],
    [
      'Merrick',
      '121',
      'Merrick CDP, NY (place 46668, state 36) also goes by this name. Use 46668 as geography_fips and 36 as parent_fips at geography_level "place".',
      3,
    ],
    [
      'Dixie',
      '029',
      'Dixie CDP, WA (place 17985, state 53) and Dixie CDP, WV (place 21772, state 54) also go by this name. Use one of these place codes as geography_fips, with its state as parent_fips, at geography_level "place".',
      3,
    ],
  ])(
    'keeps %j on county %s and names the place on both surfaces, with no further request',
    async (name, countyFips, notice, requests) => {
      const result = await runToolContract(censusResolveGeography, { name });

      expect(result.structuredContent).toMatchObject({
        geography_type: 'county',
        county_fips: countyFips,
        notice,
      });
      expect(readNotice(result)).toBe(notice);
      expect(requestedUrls).toHaveLength(requests);
    },
  );

  it('names every place of the name after the same-named subdivision', async () => {
    const result = await runToolContract(censusResolveGeography, { name: 'Clinton, PA' });

    expect(result.structuredContent).toMatchObject({
      county_fips: '035',
      notice:
        'Clinton township (county 081, county subdivision 14336) shares this name and has its own government: resolve it with geography_type "county subdivision". Clinton CDP (place 14296) and Clinton CDP (place 14312) also go by this name. Use one of these place codes as geography_fips and 42 as parent_fips at geography_level "place".',
    });
  });

  it.each([
    // One side of an ordinary hyphenated name is no name of the place.
    ['Lake, OH', undefined, undefined],
    ['Candler, GA', undefined, undefined],
    ['Queens, NY', undefined, undefined],
    ['Macon County, GA', undefined, undefined],
    ['Macon, GA', 'county', undefined],
    ['Macon, GA', undefined, '193'],
  ] as const)('names no place for %j at %s in county %s', async (name, level, countyFips) => {
    const result = await resolve(name, level, countyFips);

    expect(result.geographyType).toBe('county');
    expect(result).not.toHaveProperty('sameNamePlaces');
  });
});

describe('GeographyService.resolveGeography — prior statistical-area names', () => {
  const CBSA = 'metropolitan statistical area/micropolitan statistical area';
  const CSA = 'combined statistical area';
  const METRO = 'CBSA/MapServer/3';
  const MICRO = 'CBSA/MapServer/4';
  const area = (NAME: string, BASENAME: string, GEOID: string) =>
    feature({ NAME, BASENAME, GEOID });
  const hintOf = (err: unknown) =>
    (err as { data: { recovery: { hint: string } } }).data.recovery.hint;

  it.each([
    ['Denver-Aurora-Lakewood, CO', 'DENVER', 'Denver-Aurora-Centennial, CO', '19740'],
    ['Austin-Round Rock-Georgetown, TX', 'AUSTIN', 'Austin-Round Rock-San Marcos, TX', '12420'],
    [
      'San Francisco-Oakland-Berkeley, CA',
      'SAN FRANCISCO',
      'San Francisco-Oakland-Fremont, CA',
      '41860',
    ],
    [
      'Miami-Fort Lauderdale-Pompano Beach, FL',
      'MIAMI',
      'Miami-Fort Lauderdale-West Palm Beach, FL',
      '33100',
    ],
    ['Denver-Aurora-Lakewood, Colorado', 'DENVER', 'Denver-Aurora-Centennial, CO', '19740'],
  ])(
    'resolves the renamed CBSA "%s" through its leading city',
    async (input, leading, current, code) => {
      route(METRO, `UPPER(NAME) LIKE '%${leading}%'`, {
        features: [area(`${current} Metro Area`, current, code)],
      });

      await expect(resolve(input, CBSA)).resolves.toMatchObject({
        name: `${current} Metro Area`,
        fipsSummary: code,
      });
      // The full name was tried as given first.
      expect(whereClauses()[0]).not.toBe(`UPPER(NAME) LIKE '%${leading}%'`);
    },
  );

  it('scopes the leading-city retry by the first state of a multi-state list', async () => {
    route(METRO, "UPPER(NAME) LIKE '%OMAHA%'", {
      features: [area('Omaha, NE-IA Metro Area', 'Omaha, NE-IA', '36540')],
    });
    route(MICRO, "UPPER(NAME) LIKE '%OMAHA%'", {
      features: [area('Omaha, IA Micro Area', 'Omaha, IA', '99999')],
    });

    await expect(resolve('Omaha-Council Bluffs, NE-IA', CBSA)).resolves.toMatchObject({
      fipsSummary: '36540',
    });
  });

  it('resolves a prior name that is still a substring of the current one on the first query', async () => {
    route(METRO, "UPPER(NAME) LIKE '%NEW YORK-NEWARK-JERSEY CITY%'", {
      features: [
        area(
          'New York-Newark-Jersey City, NY-NJ Metro Area',
          'New York-Newark-Jersey City, NY-NJ',
          '35620',
        ),
      ],
    });

    await expect(resolve('New York-Newark-Jersey City, NY-NJ-PA', CBSA)).resolves.toMatchObject({
      fipsSummary: '35620',
    });
    expect(requestedUrls).toHaveLength(2);
  });

  it('resolves a merged CSA to the area its leading city now sits in', async () => {
    route('CBSA/MapServer/0', "UPPER(NAME) LIKE '%KERRVILLE%'", {
      features: [
        area(
          'San Antonio-New Braunfels-Kerrville, TX CSA',
          'San Antonio-New Braunfels-Kerrville, TX',
          '484',
        ),
      ],
    });

    await expect(resolve('Kerrville-Fredericksburg, TX', CSA)).resolves.toMatchObject({
      fipsSummary: '484',
    });
  });

  it.each([
    [
      'Bend, OR',
      [area('Bend, OR Metro Area', 'Bend, OR', '13460')],
      [area('Coos Bay-North Bend, OR Micro Area', 'Coos Bay-North Bend, OR', '18300')],
      '13460',
    ],
    [
      'Ashland, OH',
      [area('Huntington-Ashland, WV-KY-OH Metro Area', 'Huntington-Ashland, WV-KY-OH', '26580')],
      [area('Ashland, OH Micro Area', 'Ashland, OH', '11740')],
      '11740',
    ],
  ])(
    'prefers the exact current name "%s" over an area that merely contains it',
    async (input, metro, micro, code) => {
      queue({ features: metro }, { features: micro });

      await expect(resolve(input, CBSA)).resolves.toMatchObject({ fipsSummary: code });
      expect(requestedUrls).toHaveLength(2);
    },
  );

  it('never retries a full current name that resolves on the first query', async () => {
    route(METRO, "UPPER(NAME) LIKE '%SEATTLE-TACOMA-BELLEVUE%'", {
      features: [
        area('Seattle-Tacoma-Bellevue, WA Metro Area', 'Seattle-Tacoma-Bellevue, WA', '42660'),
      ],
    });

    await expect(resolve('Seattle-Tacoma-Bellevue, WA', CBSA)).resolves.toMatchObject({
      fipsSummary: '42660',
    });
    expect(requestedUrls).toHaveLength(2);
  });

  it('reports a leading city several areas share as ambiguous_name', async () => {
    route(METRO, "UPPER(NAME) LIKE '%COLUMBUS%'", {
      features: [
        area('Columbus, OH Metro Area', 'Columbus, OH', '18140'),
        area('Columbus, GA-AL Metro Area', 'Columbus, GA-AL', '17980'),
      ],
    });

    await expect(resolve('Columbus-Auburn-Opelika', CBSA)).rejects.toMatchObject({
      data: { reason: 'ambiguous_name' },
    });
  });

  it('suggests a single city when no statistical area matched', async () => {
    const err = await resolve('Nowhere-Else, CO', CBSA).catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: [CBSA] } });
    const hint = hintOf(err);
    expect((err as { message: string }).message).toBe(
      `No ${CBSA} named "Nowhere-Else" covers CO, and none contains its leading city "Nowhere".`,
    );
    expect(hint).not.toContain('Nowhere');
    expect(hint).toContain('single city');
    expect(hint).not.toContain('street address');
    expect(hint).not.toContain('geography_type');
    expect(whereClauses()).toContain("UPPER(NAME) LIKE '%NOWHERE%'");
  });

  it('never takes a leading city on a level whose names are not statistical areas', async () => {
    await resolve('Winston-Salem, NC', 'place').catch(() => undefined);

    expect(whereClauses()).not.toContain("UPPER(NAME) LIKE '%WINSTON%' AND STATE='37'");
  });
});

describe('GeographyService.resolveGeography — addresses', () => {
  it('sends a street address to the geocoder and resolves to tract level', async () => {
    queue({
      result: {
        addressMatches: [
          {
            matchedAddress: '1600 PENNSYLVANIA AVE NW, WASHINGTON, DC, 20500',
            geographies: {
              'Census Tracts': [{ STATE: '11', COUNTY: '001', TRACT: '006202' }],
            },
          },
        ],
      },
    });

    const result = await resolve('1600 Pennsylvania Ave NW, Washington, DC 20500');

    expect(result).toMatchObject({
      geographyType: 'tract',
      stateFips: '11',
      countyFips: '001',
      tractFips: '006202',
      fipsSummary: '006202',
    });
    expect(requestedUrls[0]).toContain('geocoding.geo.census.gov');
  });

  /** The layers the geocoder answers for "400 Broad St, Seattle, WA 98109", trimmed. */
  const broadSt = (withPlace: boolean) => ({
    result: {
      addressMatches: [
        {
          matchedAddress: '400 BROAD ST, SEATTLE, WA, 98109',
          geographies: {
            'Census Tracts': [{ STATE: '53', COUNTY: '033', TRACT: '007101' }],
            'Census Block Groups': [{ STATE: '53', COUNTY: '033', TRACT: '007101', BLKGRP: '2' }],
            ...(withPlace && {
              'Incorporated Places': [{ STATE: '53', PLACE: '63000', NAME: 'Seattle city' }],
            }),
          },
        },
      ],
    },
  });

  it('carries the block group and incorporated place, and stays at the tract', async () => {
    queue(broadSt(true));

    const result = await resolve('400 Broad St, Seattle, WA 98109');

    expect(result).toEqual({
      name: '400 BROAD ST, SEATTLE, WA, 98109',
      geographyType: 'tract',
      stateFips: '53',
      countyFips: '033',
      tractFips: '007101',
      blockGroupFips: '2',
      placeFips: '63000',
      fipsSummary: '007101',
    });
    // Both come from layers the geocoder already answers — no second request.
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('layers=all');
  });

  /**
   * #132: at an explicit level the name is looked up there first, as given and never respelled —
   * the place level would otherwise retry it with its accent-bearing letters wildcarded — and only
   * a level with no row for it sends it to the geocoder.
   */
  it.each([
    [
      'place',
      ['Places_CouSub_ConCity_SubMCD/MapServer/4', 'Places_CouSub_ConCity_SubMCD/MapServer/5'],
    ],
    ['county', ['State_County/MapServer/1']],
  ] as const)(
    'looks a street address up once by name at an explicit %s level, then resolves it through the geocoder',
    async (level, layers) => {
      // The geocoder's URL carries no layer path or WHERE clause.
      route('', '', broadSt(true));

      const result = await resolve('400 Broad St, Seattle, WA 98109', level);

      expect(result).toMatchObject({
        geographyType: 'tract',
        tractFips: '007101',
        fipsSummary: '007101',
      });
      // TIGERweb answered, so there is no fallback to disclose.
      expect(result).not.toHaveProperty('nameLookupUnavailable');
      const tigerweb = requestedUrls.slice(0, -1);
      expect(tigerweb.map((url) => url.match(/TIGERweb\/([^?]+)\/query/)?.[1])).toEqual(layers);
      // #144: read without the ZIP after its state, and scoped to that state.
      expect(whereClauses().slice(0, -1)).toEqual(
        layers.map(() => "UPPER(NAME) LIKE '%400 BROAD ST, SEATTLE%' AND STATE='53'"),
      );
      expect(requestedUrls.at(-1)).toContain('geocoding.geo.census.gov');
    },
  );

  /**
   * A tract is named "Census Tract <number>" and a ZCTA "ZCTA5 <code>", so no name on either level
   * starts with a number: a street address there goes straight to the geocoder, as auto-detected.
   */
  it.each(['tract', 'zip code tabulation area'] as const)(
    'sends a street address at an explicit %s level straight to the geocoder, with no TIGERweb request',
    async (level) => {
      route('', '', broadSt(true));

      const result = await resolve('400 Broad St, Seattle, WA 98109', level);

      expect(result).toMatchObject({ geographyType: 'tract', tractFips: '007101' });
      expect(result).not.toHaveProperty('nameLookupUnavailable');
      expect(requestedUrls).toHaveLength(1);
      expect(requestedUrls[0]).toContain('geocoding.geo.census.gov');
    },
  );

  it.each([
    [
      '820 Mercer St, Cherry Hill, NJ 08002',
      { STATE: '34', COUNTY: '007', TRACT: '603301' },
      { COUSUB: '12280', STATE: '34', COUNTY: '007', NAME: 'Cherry Hill township' },
      '12280',
    ],
    [
      '400 Broad St, Seattle, WA 98109',
      { STATE: '53', COUNTY: '033', TRACT: '007101' },
      { COUSUB: '92928', STATE: '53', COUNTY: '033', NAME: 'Seattle CCD' },
      '92928',
    ],
    // A code sent without its leading zero comes back padded to the five digits FIPS keys on.
    [
      '5583 Main St, Williamsville, NY 14221',
      { STATE: '36', COUNTY: '029', TRACT: '009102' },
      { COUSUB: '2000', STATE: '36', COUNTY: '029', NAME: 'Amherst town' },
      '02000',
    ],
  ])(
    'carries the county subdivision "%s" sits in, from the geocoder County Subdivisions layer',
    async (address, tract, subdivision, code) => {
      queue({
        result: {
          addressMatches: [
            {
              matchedAddress: address.toUpperCase(),
              geographies: { 'Census Tracts': [tract], 'County Subdivisions': [subdivision] },
            },
          ],
        },
      });

      const result = await resolve(address);

      expect(result).toMatchObject({
        geographyType: 'tract',
        tractFips: tract.TRACT,
        fipsSummary: tract.TRACT,
        countySubdivisionFips: code,
      });
      expect(requestedUrls).toHaveLength(1);
      expect(requestedUrls[0]).toContain('layers=all');
    },
  );

  it('omits the county subdivision when the geocoder returns none', async () => {
    queue(broadSt(true));

    const result = await resolve('400 Broad St, Seattle, WA 98109');

    expect(result).not.toHaveProperty('countySubdivisionFips');
  });

  it('omits place_fips for an address outside any incorporated place', async () => {
    queue(broadSt(false));

    const result = await resolve('400 Broad St, Seattle, WA 98109');

    expect(result).toMatchObject({ tractFips: '007101', blockGroupFips: '2' });
    expect(result).not.toHaveProperty('placeFips');
  });

  // The geocoder can answer a census-designated place beside the incorporated one, and an
  // address's place is the incorporated place alone.
  it('never reports a census-designated place as an address place', async () => {
    queue({
      result: {
        addressMatches: [
          {
            matchedAddress: '100 MAIN ST, SPRINGFIELD, VT, 05156',
            geographies: {
              'Census Tracts': [{ STATE: '50', COUNTY: '027', TRACT: '966700' }],
              'Census Designated Places': [
                { STATE: '50', PLACE: '69475', NAME: 'Springfield CDP' },
              ],
            },
          },
        ],
      },
    });

    const result = await resolve('100 Main St, Springfield, VT 05156');

    expect(result).toMatchObject({ tractFips: '966700', fipsSummary: '966700' });
    expect(result).not.toHaveProperty('placeFips');
  });

  it('omits the block group when the geocoder returns no block', async () => {
    queue({
      result: {
        addressMatches: [
          {
            matchedAddress: '1600 PENNSYLVANIA AVE NW, WASHINGTON, DC, 20500',
            geographies: { 'Census Tracts': [{ STATE: '11', COUNTY: '001', TRACT: '006202' }] },
          },
        ],
      },
    });

    const result = await resolve('1600 Pennsylvania Ave NW, Washington, DC 20500');

    expect(result).not.toHaveProperty('blockGroupFips');
    expect(result).not.toHaveProperty('placeFips');
  });

  /**
   * #62: the message said to include a ZIP code and the hint said it again — to a caller whose
   * address already carried one. The message now states the miss alone, and the hint asks for a
   * ZIP only when the address has none.
   */
  it.each([
    ['99999 Nonexistent Boulevard, Faketown, WA 98999', /^Check the house number and street name/],
    ['99999 Nonexistent Boulevard, Faketown, WA', /^Add the ZIP code/],
  ])(
    'states an unmatched address in the message and the step in the hint: %s',
    async (address, step) => {
      queue({ result: { addressMatches: [] } });

      const err = await resolve(address).catch((e: unknown) => e);
      const { message, data } = err as {
        message: string;
        data: { reason: string; recovery: { hint: string } };
      };

      expect(data.reason).toBe('no_match');
      expect(message).toBe(`Address "${address}" could not be geocoded.`);
      expect(data.recovery.hint).toMatch(step);
      expect(data.recovery.hint).not.toContain(address);
    },
  );
});

describe("GeographyService.resolveGeography — an address's districts, ZCTA, metro area, and point", () => {
  /** A geocoder answer holding one match. */
  const oneMatch = (
    matchedAddress: string,
    geographies: Record<string, unknown[]>,
    coordinates?: { x: number; y: number },
  ) => ({
    result: {
      addressMatches: [{ matchedAddress, ...(coordinates && { coordinates }), geographies }],
    },
  });

  /**
   * The layers the geocoder answers for "400 Broad St, Seattle, WA 98109" under the ACS 2024
   * vintage, trimmed to a few fields each. The district layers carry the vintage's congress and
   * plan year in their names.
   */
  const broadStLayers = {
    'Census Tracts': [{ GEOID: '53033007101', STATE: '53', COUNTY: '033', TRACT: '007101' }],
    'Census Block Groups': [
      { GEOID: '530330071012', STATE: '53', COUNTY: '033', TRACT: '007101', BLKGRP: '2' },
    ],
    Counties: [{ GEOID: '53033', STATE: '53', COUNTY: '033', NAME: 'King County' }],
    States: [{ GEOID: '53', STATE: '53', STUSAB: 'WA', NAME: 'Washington' }],
    'County Subdivisions': [
      { GEOID: '5303392928', STATE: '53', COUNTY: '033', COUSUB: '92928', NAME: 'Seattle CCD' },
    ],
    'Incorporated Places': [
      { GEOID: '5363000', STATE: '53', PLACE: '63000', NAME: 'Seattle city' },
    ],
    '119th Congressional Districts': [{ GEOID: '5307', STATE: '53', CD119: '07', CDSESSN: '119' }],
    '2024 State Legislative Districts - Upper': [
      { GEOID: '53036', STATE: '53', SLDU: '036', LSY: '2024' },
    ],
    '2024 State Legislative Districts - Lower': [
      { GEOID: '53036', STATE: '53', SLDL: '036', LSY: '2024' },
    ],
    'Unified School Districts': [{ GEOID: '5307710', STATE: '53', SDUNI: '07710' }],
    '2020 Census ZIP Code Tabulation Areas': [{ GEOID: '98109', ZCTA5: '98109' }],
    'Metropolitan Statistical Areas': [{ GEOID: '42660', CBSA: '42660' }],
    // Neither is the metro area: a division sits inside one, and a combined area spans several.
    'Metropolitan Divisions': [{ GEOID: '4266042644', CBSA: '42660', METDIV: '42644' }],
    'Combined Statistical Areas': [{ GEOID: '500', CSA: '500' }],
  };
  const broadStPoint = { x: -122.348868336565, y: 47.619822816651 };

  it("asks for every layer of the ACS vintage that acs/acs5's latest year tabulates", async () => {
    queue(oneMatch('400 BROAD ST, SEATTLE, WA, 98109', broadStLayers, broadStPoint));

    await resolve('400 Broad St, Seattle, WA 98109');

    expect(requestedUrls).toHaveLength(1);
    const url = new URL(requestedUrls[0] ?? '');
    expect(url.hostname).toBe('geocoding.geo.census.gov');
    expect(url.searchParams.get('benchmark')).toBe('4');
    expect(url.searchParams.get('vintage')).toBe(`ACS${latestYearOf('acs/acs5')}_Current`);
    expect(url.searchParams.get('layers')).toBe('all');
  });

  it('returns every district, the ZCTA, the metro area, and the point beside the codes it always had', async () => {
    queue(oneMatch('400 BROAD ST, SEATTLE, WA, 98109', broadStLayers, broadStPoint));

    const result = await resolve('400 Broad St, Seattle, WA 98109');

    expect(result).toEqual({
      name: '400 BROAD ST, SEATTLE, WA, 98109',
      geographyType: 'tract',
      fipsSummary: '007101',
      stateFips: '53',
      countyFips: '033',
      countySubdivisionFips: '92928',
      tractFips: '007101',
      blockGroupFips: '2',
      placeFips: '63000',
      congressionalDistrictFips: '07',
      congress: 119,
      stateLegislativeDistrictUpperFips: '036',
      stateLegislativeDistrictLowerFips: '036',
      legislativeDistrictYear: 2024,
      schoolDistrictUnifiedFips: '07710',
      zctaFips: '98109',
      cbsaFips: '42660',
      latitude: 47.619822816651,
      longitude: -122.348868336565,
    });
  });

  it('reads the elementary and secondary districts where no unified district covers the address', async () => {
    queue(
      oneMatch('200 W WASHINGTON ST, PHOENIX, AZ, 85003', {
        'Census Tracts': [{ STATE: '04', COUNTY: '013', TRACT: '114100' }],
        'Elementary School Districts': [{ GEOID: '0406300', STATE: '04', SDELM: '06300' }],
        'Secondary School Districts': [{ GEOID: '0406330', STATE: '04', SDSEC: '06330' }],
      }),
    );

    const result = await resolve('200 W Washington St, Phoenix, AZ 85003');

    expect(result).toMatchObject({
      schoolDistrictElementaryFips: '06300',
      schoolDistrictSecondaryFips: '06330',
    });
    expect(result).not.toHaveProperty('schoolDistrictUnifiedFips');
  });

  it('reads a micropolitan area as the metro area code', async () => {
    queue(
      oneMatch('400 N PEARL ST, ELLENSBURG, WA, 98926', {
        'Census Tracts': [{ STATE: '53', COUNTY: '037', TRACT: '975600' }],
        'Micropolitan Statistical Areas': [{ GEOID: '21260', CBSA: '21260' }],
      }),
    );

    const result = await resolve('400 N Pearl St, Ellensburg, WA');

    expect(result).toMatchObject({ cbsaFips: '21260' });
  });

  it('takes neither a metropolitan division nor a combined area for the metro area', async () => {
    queue(
      oneMatch('400 BROAD ST, SEATTLE, WA, 98109', {
        'Census Tracts': [{ STATE: '53', COUNTY: '033', TRACT: '007101' }],
        'Metropolitan Divisions': broadStLayers['Metropolitan Divisions'],
        'Combined Statistical Areas': broadStLayers['Combined Statistical Areas'],
      }),
    );

    const result = await resolve('400 Broad St, Seattle, WA 98109');

    expect(result).not.toHaveProperty('cbsaFips');
  });

  it('omits every field whose layer the geocoder did not answer, never defaulting one', async () => {
    queue(
      oneMatch('100 MAIN ST, SPRINGFIELD, CO, 81073', {
        'Census Tracts': [{ STATE: '08', COUNTY: '009', TRACT: '964700' }],
      }),
    );

    const result = await resolve('100 Main St, Springfield, CO 81073');

    expect(result).toEqual({
      name: '100 MAIN ST, SPRINGFIELD, CO, 81073',
      geographyType: 'tract',
      fipsSummary: '964700',
      stateFips: '08',
      countyFips: '009',
      tractFips: '964700',
    });
  });

  it('carries the upper chamber and its plan year where a state has no lower chamber', async () => {
    queue(
      oneMatch('100 MAIN ST, SPRINGFIELD, NE, 68059', {
        'Census Tracts': [{ STATE: '31', COUNTY: '153', TRACT: '010702' }],
        '2024 State Legislative Districts - Upper': [
          { GEOID: '31036', STATE: '31', SLDU: '036', LSY: '2024' },
        ],
      }),
    );

    const result = await resolve('100 Main St, Springfield, NE 68059');

    expect(result).toMatchObject({
      stateLegislativeDistrictUpperFips: '036',
      legislativeDistrictYear: 2024,
    });
    expect(result).not.toHaveProperty('stateLegislativeDistrictLowerFips');
  });

  it('picks a layer by name, whatever congress, plan year, or code field the vintage gives it', async () => {
    queue(
      oneMatch('1100 CONGRESS AVE, AUSTIN, TX, 78701', {
        'Census Tracts': [{ STATE: '48', COUNTY: '453', TRACT: '000700' }],
        '120th Congressional Districts': [
          { GEOID: '4810', STATE: '48', CD120: '10', CDSESSN: '120' },
        ],
        '2026 State Legislative Districts - Lower': [
          { GEOID: '48049', STATE: '48', SLDL: '049', LSY: '2026' },
        ],
      }),
    );

    const result = await resolve('1100 Congress Ave, Austin, TX');

    expect(result).toMatchObject({
      congressionalDistrictFips: '10',
      congress: 120,
      stateLegislativeDistrictLowerFips: '049',
      legislativeDistrictYear: 2026,
    });
    expect(result).not.toHaveProperty('stateLegislativeDistrictUpperFips');
  });

  it('keeps a district code that holds letters whole, and an at-large district as 00', async () => {
    queue(
      oneMatch('100 MAIN ST, SPRINGFIELD, VT, 05156', {
        'Census Tracts': [{ STATE: '50', COUNTY: '027', TRACT: '966700' }],
        '119th Congressional Districts': [{ GEOID: '5000', STATE: '50', CDSESSN: '119' }],
        '2024 State Legislative Districts - Upper': [
          { GEOID: '50WSR', STATE: '50', SLDU: 'WSR', LSY: '2024' },
        ],
        '2024 State Legislative Districts - Lower': [
          { GEOID: '50Y-3', STATE: '50', SLDL: 'Y-3', LSY: '2024' },
        ],
      }),
    );

    const result = await resolve('100 Main St, Springfield, VT 05156');

    expect(result).toMatchObject({
      congressionalDistrictFips: '00',
      stateLegislativeDistrictUpperFips: 'WSR',
      stateLegislativeDistrictLowerFips: 'Y-3',
    });
  });
});

describe('GeographyService.resolveGeography — an address the geocoder matches more than once', () => {
  /** One geocoder match: its address, the tract it sits in, and any other layer given. */
  const matchAt = (
    matchedAddress: string,
    [STATE, COUNTY, TRACT]: [string, string, string],
    layers: Record<string, unknown[]> = {},
    coordinates = { x: -72.5, y: 42.1 },
  ) => ({
    matchedAddress,
    coordinates,
    geographies: { 'Census Tracts': [{ STATE, COUNTY, TRACT }], ...layers },
  });
  const answer = (...addressMatches: unknown[]) => ({ result: { addressMatches } });

  type Ambiguity = {
    code: number;
    message: string;
    data: {
      reason: string;
      candidates: Array<Record<string, string>>;
      recovery: { hint: string };
    };
  };
  const ambiguity = (address: string) =>
    resolve(address).then(
      () => {
        throw new Error(`"${address}" resolved instead of failing as ambiguous_name`);
      },
      (err: unknown) => err as Ambiguity,
    );

  /** What the geocoder answers for "1 Main St, Springfield, MA": three ZIPs, three tracts. */
  const springfieldMa = answer(
    matchAt('1 MAIN ST, SPRINGFIELD, MA, 01151', ['25', '013', '800202']),
    matchAt('1 MAIN ST, SPRINGFIELD, MA, 01105', ['25', '013', '801901']),
    matchAt('1 MAIN ST, SPRINGFIELD, MA, 01107', ['25', '013', '800800']),
  );

  it('fails as ambiguous_name when the matches sit in different tracts, each a matched address', async () => {
    queue(springfieldMa);

    const err = await ambiguity('1 Main St, Springfield, MA');

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.message).toBe(
      '"1 Main St, Springfield, MA" matched 3 addresses in different geographies.',
    );
    expect(err.data.reason).toBe('ambiguous_name');
    expect(err.data.candidates).toEqual([
      {
        name: '1 MAIN ST, SPRINGFIELD, MA, 01151',
        geographyType: 'tract',
        fipsSummary: '800202',
        stateFips: '25',
        stateAbbr: 'MA',
        countyFips: '013',
        tractFips: '800202',
      },
      {
        name: '1 MAIN ST, SPRINGFIELD, MA, 01105',
        geographyType: 'tract',
        fipsSummary: '801901',
        stateFips: '25',
        stateAbbr: 'MA',
        countyFips: '013',
        tractFips: '801901',
      },
      {
        name: '1 MAIN ST, SPRINGFIELD, MA, 01107',
        geographyType: 'tract',
        fipsSummary: '800800',
        stateFips: '25',
        stateAbbr: 'MA',
        countyFips: '013',
        tractFips: '800800',
      },
    ]);
    expect(err.data.recovery.hint).toBe(
      'Re-call census_resolve_geography with the matched address you mean — "1 MAIN ST, SPRINGFIELD, MA, 01151" (county 013, tract 800202), "1 MAIN ST, SPRINGFIELD, MA, 01105" (county 013, tract 801901), "1 MAIN ST, SPRINGFIELD, MA, 01107" (county 013, tract 800800) — or add the ZIP code to the address.',
    );
    // An address takes no county scope, so a hint pointing there would only fail again.
    expect(err.data.recovery.hint).not.toContain('county_fips');
  });

  it('lists the matches across states with each state named', async () => {
    queue(
      answer(
        matchAt('100 MAIN ST, SPRINGFIELD, CO, 81073', ['08', '009', '964700']),
        matchAt('100 MAIN ST, SPRINGFIELD, MA, 01151', ['25', '013', '800102']),
        matchAt('100 MAIN ST, SPRINGFIELD, MA, 01105', ['25', '013', '801901']),
        matchAt('100 MAIN ST, SPRINGFIELD, NE, 68059', ['31', '153', '010702']),
        matchAt('100 MAIN ST, SPRINGFIELD, OH, 45502', ['39', '023', '003200']),
        matchAt('100 MAIN ST, SPRINGFIELD, OR, 97477', ['41', '039', '003202']),
        matchAt('100 MAIN ST, SPRINGFIELD, VT, 05156', ['50', '027', '966700']),
      ),
    );

    const err = await ambiguity('100 Main St, Springfield');

    expect(err.data.candidates).toHaveLength(7);
    expect([...new Set(err.data.candidates.map((c) => c.stateAbbr))]).toEqual([
      'CO',
      'MA',
      'NE',
      'OH',
      'OR',
      'VT',
    ]);
    expect(err.data.recovery.hint).not.toContain('more');
    // The state is a code the candidates differ in, so each lists it beside its county and tract.
    expect(err.data.recovery.hint).toContain(
      '"100 MAIN ST, SPRINGFIELD, CO, 81073" (state 08, county 009, tract 964700), "100 MAIN ST, SPRINGFIELD, MA, 01151" (state 25, county 013, tract 800102)',
    );
  });

  it('lists the first ten of more than ten matches and says how many more', async () => {
    queue(
      answer(
        ...Array.from({ length: 12 }, (_, i) =>
          matchAt(`${i + 1} MAIN ST, SPRINGFIELD, MA, 01151`, ['25', '013', String(800100 + i)]),
        ),
      ),
    );

    const err = await ambiguity('1 Main St, Springfield, MA');

    expect(err.message).toBe(
      '"1 Main St, Springfield, MA" matched 12 addresses in different geographies.',
    );
    expect(err.data.candidates).toHaveLength(10);
    expect(err.data.candidates.at(-1)?.name).toBe('10 MAIN ST, SPRINGFIELD, MA, 01151');
    // Every match carries ZIP 01151, so adding it to the address would separate none of them.
    expect(err.data.recovery.hint).toMatch(
      /"10 MAIN ST, SPRINGFIELD, MA, 01151" \(county 013, tract 800109\), and 2 more\.$/,
    );
    expect(err.data.recovery.hint).not.toContain('11 MAIN ST');
  });

  it('resolves matches whose codes are all identical to the first, with no error', async () => {
    queue(
      answer(
        matchAt(
          '1 MAIN ST, SPRINGFIELD, MA, 01151',
          ['25', '013', '800202'],
          {},
          { x: -72.51, y: 42.16 },
        ),
        matchAt(
          '1 MAIN ST, SPRINGFIELD, MA, 01151',
          ['25', '013', '800202'],
          {},
          { x: -72.52, y: 42.17 },
        ),
      ),
    );

    const result = await resolve('1 Main St, Springfield, MA 01151');

    expect(result).toEqual({
      name: '1 MAIN ST, SPRINGFIELD, MA, 01151',
      geographyType: 'tract',
      fipsSummary: '800202',
      stateFips: '25',
      countyFips: '013',
      tractFips: '800202',
      latitude: 42.16,
      longitude: -72.51,
    });
  });

  it('resolves matches that differ only in a district, leaving the district out and naming each match’s', async () => {
    const lower = (district: string) => ({
      '2024 State Legislative Districts - Lower': [
        { GEOID: `25${district}`, STATE: '25', LSY: '2024' },
      ],
    });
    queue(
      answer(
        matchAt('1 MAIN ST, SPRINGFIELD, MA, 01151', ['25', '013', '800202'], lower('052'), {
          x: -72.51,
          y: 42.16,
        }),
        matchAt('1 MAIN STREET, SPRINGFIELD, MA, 01151', ['25', '013', '800202'], lower('053'), {
          x: -72.52,
          y: 42.17,
        }),
      ),
    );

    const result = await resolve('1 Main St, Springfield, MA');

    // The plan year qualifies a chamber code, and no chamber code is left for it to qualify.
    expect(result).toEqual({
      name: '1 MAIN ST, SPRINGFIELD, MA, 01151',
      geographyType: 'tract',
      fipsSummary: '800202',
      stateFips: '25',
      countyFips: '013',
      tractFips: '800202',
      latitude: 42.16,
      longitude: -72.51,
      addressMatches: {
        omitted: ['stateLegislativeDistrictLowerFips'],
        matches: [
          {
            matchedAddress: '1 MAIN ST, SPRINGFIELD, MA, 01151',
            values: { stateLegislativeDistrictLowerFips: '052' },
          },
          {
            matchedAddress: '1 MAIN STREET, SPRINGFIELD, MA, 01151',
            values: { stateLegislativeDistrictLowerFips: '053' },
          },
        ],
      },
    });
  });

  /**
   * What the geocoder answers for "100 State St, Chicago, IL" under the ACS 2024 vintage: N and S
   * State St, in one block group and every district, on either side of a ZCTA line.
   */
  const chicagoLayers = (zcta: string) => ({
    'Census Block Groups': [{ STATE: '17', COUNTY: '031', TRACT: '839100', BLKGRP: '1' }],
    'County Subdivisions': [{ STATE: '17', COUNTY: '031', COUSUB: '14000' }],
    'Incorporated Places': [{ STATE: '17', PLACE: '14000' }],
    '119th Congressional Districts': [{ GEOID: '1707', STATE: '17', CDSESSN: '119' }],
    '2024 State Legislative Districts - Upper': [{ GEOID: '17003', STATE: '17', LSY: '2024' }],
    '2024 State Legislative Districts - Lower': [{ GEOID: '17005', STATE: '17', LSY: '2024' }],
    'Unified School Districts': [{ GEOID: '1709930', STATE: '17' }],
    '2020 Census ZIP Code Tabulation Areas': [{ GEOID: zcta }],
    'Metropolitan Statistical Areas': [{ GEOID: '16980' }],
  });
  const stateStChicago = answer(
    matchAt('100 N STATE ST, CHICAGO, IL, 60602', ['17', '031', '839100'], chicagoLayers('60601'), {
      x: -87.627948576019,
      y: 41.883274090181,
    }),
    matchAt('100 S STATE ST, CHICAGO, IL, 60603', ['17', '031', '839100'], chicagoLayers('60603'), {
      x: -87.627807585256,
      y: 41.880688534874,
    }),
  );

  it('resolves matches that share every core code, leaving out the ZCTA they split on, on both surfaces', async () => {
    queue(stateStChicago);

    const result = await runToolContract(censusResolveGeography, {
      name: '100 State St, Chicago, IL',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      name: '100 N STATE ST, CHICAGO, IL, 60602',
      geography_type: 'tract',
      fips_summary: '839100',
      state_fips: '17',
      county_fips: '031',
      county_subdivision_fips: '14000',
      tract_fips: '839100',
      block_group_fips: '1',
      place_fips: '14000',
      congressional_district_fips: '07',
      congress: 119,
      state_legislative_district_upper_fips: '003',
      state_legislative_district_lower_fips: '005',
      legislative_district_year: 2024,
      school_district_unified_fips: '09930',
      cbsa_fips: '16980',
      latitude: 41.883274090181,
      longitude: -87.627948576019,
    });
    expect(structured).not.toHaveProperty('zcta_fips');
    const split =
      'The Census Geocoder matched 2 addresses that share every code this result reports but differ in zcta_fips, which is left out: "100 N STATE ST, CHICAGO, IL, 60602" (zcta_fips 60601) and "100 S STATE ST, CHICAGO, IL, 60603" (zcta_fips 60603). The name and coordinates are the first\'s; re-call census_resolve_geography with one of these addresses to resolve it alone.';
    expect(structured.notice).toEqual(expect.stringContaining(split));
    expect(readNotice(result)).toContain(split);
    const text = result.content.map((c) => (c as { text?: string }).text ?? '').join('\n');
    expect(text).not.toContain('ZCTA FIPS');
  });

  /** "100 Elm St, Springfield, MA": Elm St and E Elm St in West Springfield, one block group apart. */
  const elmStLayers = (blockGroup: string) => ({
    'Census Block Groups': [{ STATE: '25', COUNTY: '013', TRACT: '812201', BLKGRP: blockGroup }],
    'County Subdivisions': [{ STATE: '25', COUNTY: '013', COUSUB: '77890' }],
    'Incorporated Places': [{ STATE: '25', PLACE: '77890' }],
    '2020 Census ZIP Code Tabulation Areas': [{ GEOID: '01089' }],
  });
  const elmStSpringfield = answer(
    matchAt('100 ELM ST, W SPRINGFIELD, MA, 01089', ['25', '013', '812201'], elmStLayers('2')),
    matchAt('100 E ELM ST, W SPRINGFIELD, MA, 01089', ['25', '013', '812201'], elmStLayers('3')),
  );

  it('lists matches a block group apart by their block groups, and asks for no ZIP they share', async () => {
    queue(elmStSpringfield);

    const err = await ambiguity('100 Elm St, Springfield, MA');

    expect(err.message).toBe(
      '"100 Elm St, Springfield, MA" matched 2 addresses in different geographies.',
    );
    const shared = {
      geographyType: 'tract',
      fipsSummary: '812201',
      stateFips: '25',
      stateAbbr: 'MA',
      countyFips: '013',
      countySubdivisionFips: '77890',
      tractFips: '812201',
      placeFips: '77890',
    };
    expect(err.data.candidates).toEqual([
      { name: '100 ELM ST, W SPRINGFIELD, MA, 01089', ...shared, blockGroupFips: '2' },
      { name: '100 E ELM ST, W SPRINGFIELD, MA, 01089', ...shared, blockGroupFips: '3' },
    ]);
    expect(err.data.recovery.hint).toBe(
      'Re-call census_resolve_geography with the matched address you mean — "100 ELM ST, W SPRINGFIELD, MA, 01089" (county 013, tract 812201, block group 2), "100 E ELM ST, W SPRINGFIELD, MA, 01089" (county 013, tract 812201, block group 3).',
    );

    queue(elmStSpringfield);
    const result = await runToolContract(censusResolveGeography, {
      name: '100 Elm St, Springfield, MA',
    });
    const text = result.content.map((c) => (c as { text?: string }).text ?? '').join('\n');
    expect(result.isError).toBe(true);
    expect(text).toContain(
      '"100 E ELM ST, W SPRINGFIELD, MA, 01089" (county 013, tract 812201, block group 3)',
    );
    expect(text).not.toContain('ZIP');
  });

  it('names a candidate outside every incorporated place when the candidates differ in place', async () => {
    queue(
      answer(
        matchAt('1 RIVER RD, AGAWAM, MA, 01001', ['25', '013', '811900'], {
          'Census Block Groups': [{ STATE: '25', COUNTY: '013', TRACT: '811900', BLKGRP: '1' }],
          'Incorporated Places': [{ STATE: '25', PLACE: '00840' }],
        }),
        matchAt('1 RIVER RD, AGAWAM, MA, 01030', ['25', '013', '811900'], {
          'Census Block Groups': [{ STATE: '25', COUNTY: '013', TRACT: '811900', BLKGRP: '2' }],
        }),
      ),
    );

    const err = await ambiguity('1 River Rd, Agawam, MA');

    expect(err.data.recovery.hint).toBe(
      'Re-call census_resolve_geography with the matched address you mean — "1 RIVER RD, AGAWAM, MA, 01001" (county 013, tract 811900, block group 1, place 00840), "1 RIVER RD, AGAWAM, MA, 01030" (county 013, tract 811900, block group 2, no incorporated place) — or add the ZIP code to the address.',
    );
    expect(err.data.candidates[1]).not.toHaveProperty('placeFips');
  });

  it('keeps a congress and plan year only beside a district code the matches agree on', async () => {
    const districts = (cd: string, upper: string, zcta?: string) => ({
      '119th Congressional Districts': [{ GEOID: `25${cd}`, STATE: '25', CDSESSN: '119' }],
      '2024 State Legislative Districts - Upper': [
        { GEOID: `25${upper}`, STATE: '25', LSY: '2024' },
      ],
      '2024 State Legislative Districts - Lower': [{ GEOID: '25049', STATE: '25', LSY: '2024' }],
      ...(zcta && { '2020 Census ZIP Code Tabulation Areas': [{ GEOID: zcta }] }),
    });
    queue(
      answer(
        matchAt(
          '1 MAIN ST, SPRINGFIELD, MA, 01151',
          ['25', '013', '800202'],
          districts('01', 'D02', '01151'),
        ),
        matchAt(
          '1 MAIN ST, SPRINGFIELD, MA, 01105',
          ['25', '013', '800202'],
          districts('02', 'D03'),
        ),
      ),
    );

    const result = await resolve('1 Main St, Springfield, MA');

    expect(result).toMatchObject({
      stateLegislativeDistrictLowerFips: '049',
      legislativeDistrictYear: 2024,
      addressMatches: {
        omitted: ['congressionalDistrictFips', 'stateLegislativeDistrictUpperFips', 'zctaFips'],
        matches: [
          {
            matchedAddress: '1 MAIN ST, SPRINGFIELD, MA, 01151',
            values: {
              congressionalDistrictFips: '01',
              stateLegislativeDistrictUpperFips: 'D02',
              zctaFips: '01151',
            },
          },
          {
            matchedAddress: '1 MAIN ST, SPRINGFIELD, MA, 01105',
            values: { congressionalDistrictFips: '02', stateLegislativeDistrictUpperFips: 'D03' },
          },
        ],
      },
    });
    for (const field of [
      'congressionalDistrictFips',
      'congress',
      'stateLegislativeDistrictUpperFips',
      'zctaFips',
    ]) {
      expect(result).not.toHaveProperty(field);
    }
  });

  it('lists each geography once when several matches share it, under the first of them', async () => {
    queue(
      answer(
        matchAt('1 MAIN ST, SPRINGFIELD, MA, 01151', ['25', '013', '800202']),
        matchAt('1 MAIN STREET, SPRINGFIELD, MA, 01151', ['25', '013', '800202']),
        matchAt('1 MAIN ST, SPRINGFIELD, MA, 01105', ['25', '013', '801901']),
      ),
    );

    const err = await ambiguity('1 Main St, Springfield, MA');

    expect(err.message).toBe(
      '"1 Main St, Springfield, MA" matched 2 addresses in different geographies.',
    );
    expect(err.data.candidates.map((c) => c.name)).toEqual([
      '1 MAIN ST, SPRINGFIELD, MA, 01151',
      '1 MAIN ST, SPRINGFIELD, MA, 01105',
    ]);
  });

  it('asks for no ZIP the address already ends in', async () => {
    queue(springfieldMa);

    const err = await ambiguity('1 Main St, Springfield, MA 01151');

    expect(err.data.recovery.hint).toMatch(/\(county 013, tract 800800\)\.$/);
    expect(err.data.recovery.hint).not.toContain('ZIP');
  });

  it('returns the error and its candidates on both client surfaces', async () => {
    queue(springfieldMa);

    const result = await runToolContract(censusResolveGeography, {
      name: '1 Main St, Springfield, MA',
    });

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: {
        code: number;
        message: string;
        data: { reason: string; candidates: unknown[]; recovery: { hint: string } };
      };
    };
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('ambiguous_name');
    expect(error.data.candidates).toHaveLength(3);
    const text = result.content.map((c) => (c as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(error.message);
    expect(text).toContain('"1 MAIN ST, SPRINGFIELD, MA, 01107" (county 013, tract 800800)');
    expect(text).toContain('reason ambiguous_name');
  });
});

describe('GeographyService.resolveGeography — economic places', () => {
  const ECON = 'economic place' as GeographyType;
  const ECON_INCORPORATED = 'Econ/EconPlaces/MapServer/2';
  const ECON_CDP = 'Econ/EconPlaces/MapServer/3';
  const ECON_BALANCE = 'Econ/EconPlaces/MapServer/4';
  const PLACES_2022 = 'tigerWMS_ACS2022/MapServer/24';
  const CDPS_2022 = 'tigerWMS_ACS2022/MapServer/26';
  const COUSUBS_2022 = 'tigerWMS_ACS2022/MapServer/18';
  const COUNTIES_2022 = 'tigerWMS_ACS2022/MapServer/78';
  const econPlace = (NAME: string, BASENAME: string, STATE: string, PLACE: string) =>
    feature({ NAME, BASENAME, STATE, PLACE });
  const polygon = (id: number) => ({
    spatialReference: { wkid: 102100, latestWkid: 3857 },
    features: [
      {
        attributes: { NAME: 'boundary' },
        geometry: {
          rings: [
            [
              [id, 0],
              [id, 1],
              [id + 1, 0],
              [id, 0],
            ],
          ],
        },
      },
    ],
  });
  const counties = (...codes: string[]) => ({
    features: codes.map((COUNTY) => feature({ NAME: `County ${COUNTY}`, STATE: '53', COUNTY })),
  });
  const hintOf = (err: unknown) =>
    (err as { data: { recovery: { hint: string } } }).data.recovery.hint;

  it('prefixes the place code with the one county the place lies in', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
      features: [econPlace('Seattle city', 'Seattle', '53', '63000')],
    });
    route(PLACES_2022, "STATE='53' AND PLACE='63000'", polygon(1));
    route(COUNTIES_2022, "STATE='53'", counties('033'));

    const result = await resolve('Seattle, WA', ECON);

    expect(result).toEqual({
      name: 'Seattle city',
      geographyType: 'economic place',
      stateFips: '53',
      placeFips: '63000',
      fipsSummary: '03363000',
    });
    // The name is searched across all three 2022 layers.
    for (const layer of [ECON_INCORPORATED, ECON_CDP, ECON_BALANCE]) {
      expect(requestedUrls.some((u) => u.includes(`/services/${layer}/query`))).toBe(true);
    }
    // The polygon goes to the counties layer as a DE-9IM interior intersection.
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]?.get('spatialRel')).toBe('esriSpatialRelRelation');
    expect(postBodies[0]?.get('relationParam')).toBe('T********');
    expect(postBodies[0]?.get('inSR')).toBe('102100');
    expect(JSON.parse(postBodies[0]?.get('geometry') ?? '{}')).toEqual(
      polygon(1).features[0]?.geometry,
    );
    expect(requestedUrls.find((u) => u.includes(PLACES_2022))).toContain('returnGeometry=true');
  });

  it('prefixes 000 for a place that spans counties', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%AUBURN%' AND STATE='53'", {
      features: [econPlace('Auburn city', 'Auburn', '53', '03180')],
    });
    route(PLACES_2022, "STATE='53' AND PLACE='03180'", polygon(2));
    route(COUNTIES_2022, "STATE='53'", counties('033', '053'));

    await expect(resolve('Auburn, WA', ECON)).resolves.toMatchObject({
      fipsSummary: '00003180',
      placeFips: '03180',
    });
  });

  it('reads a CDP boundary off the CDP layer and flags the CDP', async () => {
    route(ECON_CDP, "UPPER(NAME) LIKE '%SUNNYSLOPE%' AND STATE='53'", {
      features: [econPlace('Sunnyslope CDP', 'Sunnyslope', '53', '68785')],
    });
    route(CDPS_2022, "STATE='53' AND PLACE='68785'", polygon(3));
    route(COUNTIES_2022, "STATE='53'", counties('007'));

    await expect(resolve('Sunnyslope, WA', ECON)).resolves.toMatchObject({
      fipsSummary: '00768785',
      censusDesignatedPlace: true,
    });
    expect(requestedUrls.some((u) => u.includes(PLACES_2022))).toBe(false);
  });

  it('takes a balance of county straight from its 98xxx code, with no spatial query', async () => {
    route(ECON_BALANCE, "UPPER(NAME) LIKE '%BALANCE OF ADAMS COUNTY%' AND STATE='53'", {
      features: [econPlace('Balance of Adams County', 'Balance of Adams', '53', '98001')],
    });

    await expect(resolve('Balance of Adams County, WA', ECON)).resolves.toMatchObject({
      fipsSummary: '00198001',
      placeFips: '98001',
    });
    expect(requestedUrls.some((u) => u.includes('tigerWMS_ACS2022'))).toBe(false);
    expect(postBodies).toHaveLength(0);
  });

  it('reads a minor civil division county off the county subdivisions layer', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%EDISON%' AND STATE='34'", {
      features: [econPlace('Edison township', 'Edison', '34', '20230')],
    });
    route(COUSUBS_2022, "STATE='34' AND COUSUB='20230'", {
      features: [feature({ NAME: 'Edison township', STATE: '34', COUNTY: '023', COUSUB: '20230' })],
    });

    await expect(resolve('Edison, NJ', ECON)).resolves.toMatchObject({ fipsSummary: '02320230' });
    // No place polygon exists for a township, and a county subdivision nests in one county.
    expect(postBodies).toHaveLength(0);
  });

  it('answers a place with no economic place record as no_match, naming what qualifies', async () => {
    const err = await resolve('Krupp, WA', ECON).catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match', attemptedTypes: ['economic place'] },
    });
    expect((err as { message: string }).message).toBe(
      'No 2022 economic place named "Krupp" exists in WA.',
    );
    expect(hintOf(err)).toContain('2,500');
    expect(hintOf(err)).toContain('Balance of');
    expect(hintOf(err)).not.toContain('Krupp');
    expect(requestedUrls.some((u) => u.includes('tigerWMS_ACS2022'))).toBe(false);
  });

  it('uses the subdivision county even when the place boundary omits its feature list', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%EDISON%' AND STATE='34'", {
      features: [econPlace('Edison township', 'Edison', '34', '20230')],
    });
    route(PLACES_2022, "STATE='34' AND PLACE='20230'", {});
    route(COUSUBS_2022, "STATE='34' AND COUSUB='20230'", {
      features: [feature({ NAME: 'Edison township', STATE: '34', COUNTY: '023', COUSUB: '20230' })],
    });
    await expect(resolve('Edison, NJ', ECON)).resolves.toMatchObject({ fipsSummary: '02320230' });
  });

  it('reports an incomplete county lookup if the boundary omits its feature list', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%GONE%' AND STATE='53'", {
      features: [econPlace('Gone city', 'Gone', '53', '99990')],
    });
    route(PLACES_2022, "STATE='53' AND PLACE='99990'", {});
    await expect(resolve('Gone, WA', ECON)).rejects.toMatchObject({
      data: { reason: 'resolution_unavailable' },
    });
  });

  it('fails as no_match rather than guessing a county when the 2022 boundary is missing', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%GONE%' AND STATE='53'", {
      features: [econPlace('Gone city', 'Gone', '53', '99990')],
    });

    const err = await resolve('Gone, WA', ECON).catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'no_match' } });
    // #62: the place code is stated once, in the message; the hint refers back to it.
    expect((err as { message: string }).message).toContain('(place code 99990)');
    expect(hintOf(err)).not.toContain('99990');
    expect(hintOf(err)).toContain('take the row whose code ends in the place code');
  });

  it('fails as resolution_unavailable, never a guessed code, when the county test errors', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
      features: [econPlace('Seattle city', 'Seattle', '53', '63000')],
    });
    route(PLACES_2022, "STATE='53' AND PLACE='63000'", polygon(1));
    route(COUNTIES_2022, "STATE='53'", { error: { message: 'Unable to complete operation.' } });

    await expect(resolve('Seattle, WA', ECON)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'resolution_unavailable' },
    });
  });

  it('fails as resolution_unavailable when the county test places a polygon in no county', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
      features: [econPlace('Seattle city', 'Seattle', '53', '63000')],
    });
    route(PLACES_2022, "STATE='53' AND PLACE='63000'", polygon(1));
    route(COUNTIES_2022, "STATE='53'", counties());

    await expect(resolve('Seattle, WA', ECON)).rejects.toMatchObject({
      data: { reason: 'resolution_unavailable' },
    });
  });

  it('answers a CDP with no 2022 boundary as no_match, with no county subdivision lookup', async () => {
    route(ECON_CDP, "UPPER(NAME) LIKE '%SUNNYSLOPE%' AND STATE='53'", {
      features: [econPlace('Sunnyslope CDP', 'Sunnyslope', '53', '68785')],
    });

    const err = await resolve('Sunnyslope, WA', ECON).catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: ['economic place'] } });
    // #62: the place code is stated once, in the message.
    expect((err as { message: string }).message).toContain('(place code 68785)');
    expect(hintOf(err)).not.toContain('68785');
    expect(requestedUrls.some((u) => u.includes(CDPS_2022))).toBe(true);
    expect(requestedUrls.some((u) => u.includes(COUSUBS_2022))).toBe(false);
  });

  it('reports a CDP boundary without a feature list as unavailable', async () => {
    route(ECON_CDP, "UPPER(NAME) LIKE '%SUNNYSLOPE%' AND STATE='53'", {
      features: [econPlace('Sunnyslope CDP', 'Sunnyslope', '53', '68785')],
    });
    route(CDPS_2022, "STATE='53' AND PLACE='68785'", {});
    await expect(resolve('Sunnyslope, WA', ECON)).rejects.toMatchObject({
      data: { reason: 'resolution_unavailable' },
    });
  });

  it('lists ambiguous candidates with their place code, never a county it did not look up', async () => {
    route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%SPRINGFIELD%'", {
      features: [
        econPlace('Springfield city', 'Springfield', '17', '72000'),
        econPlace('Springfield city', 'Springfield', '29', '70000'),
      ],
    });

    const err = await resolve('Springfield', ECON).catch((e: unknown) => e);
    const { data } = err as {
      data: { reason: string; candidates: Array<Record<string, string>> };
    };

    expect(data.reason).toBe('ambiguous_name');
    expect(data.candidates.map((c) => c.placeFips)).toEqual(['72000', '70000']);
    expect(data.candidates.every((c) => !('fipsSummary' in c))).toBe(true);
    expect(hintOf(err)).toContain('re-call');
    expect(postBodies).toHaveLength(0);
  });

  it('is never auto-detected', async () => {
    await resolve('Seattle, WA').catch(() => undefined);

    expect(requestedUrls.some((u) => u.includes('Econ/EconPlaces'))).toBe(false);
  });

  it('rejects county_fips, since the layers carry no county', async () => {
    await expect(resolve('Seattle, WA', ECON, '033')).rejects.toMatchObject({
      data: { reason: 'county_scope_unsupported' },
    });
    expect(requestedUrls).toHaveLength(0);
  });
});

describe('GeographyService.resolveGeography — New York City boroughs', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const COUNTIES = 'State_County/MapServer/1';

  const hintOf = (err: unknown) =>
    (err as { data: { recovery: { hint: string } } }).data.recovery.hint;

  /** `UPPER(NAME) LIKE` clause the service sends for a term, scoped to a state FIPS. */
  const like = (term: string, stateFips?: string) =>
    `UPPER(NAME) LIKE '%${term}%'${stateFips ? ` AND STATE='${stateFips}'` : ''}`;

  /** TIGERweb county rows, as the State_County layer returns them for New York State. */
  const nyCounty = (basename: string, county: string) =>
    feature({ NAME: `${basename} County`, BASENAME: basename, STATE: '36', COUNTY: county });
  const nyPlace = (name: string, basename: string, place: string) =>
    feature({ NAME: name, BASENAME: basename, STATE: '36', PLACE: place });

  /**
   * The rows TIGERweb holds for these terms in New York State: each borough's county by its legal
   * name, and the places that only contain one of the names. No place row contains BROOKLYN,
   * MANHATTAN, STATEN ISLAND, or QUEENS.
   */
  const serveNewYork = () => {
    route(COUNTIES, like('KINGS', '36'), { features: [nyCounty('Kings', '047')] });
    route(COUNTIES, like('NEW YORK', '36'), { features: [nyCounty('New York', '061')] });
    route(COUNTIES, like('RICHMOND', '36'), { features: [nyCounty('Richmond', '085')] });
    route(COUNTIES, like('BRONX', '36'), { features: [nyCounty('Bronx', '005')] });
    route(COUNTIES, like('QUEENS', '36'), { features: [nyCounty('Queens', '081')] });
    route(COUNTIES, like('KINGS COUNTY', '36'), { features: [nyCounty('Kings', '047')] });
    route(INCORPORATED, like('NEW YORK', '36'), {
      features: [
        nyPlace('New York Mills village', 'New York Mills', '51011'),
        nyPlace('New York city', 'New York', '51000'),
      ],
    });
    route(INCORPORATED, like('BRONX', '36'), {
      features: [nyPlace('Bronxville village', 'Bronxville', '08532')],
    });
    route(INCORPORATED, like('RICHMOND', '36'), {
      features: [nyPlace('Richmondville village', 'Richmondville', '61588')],
    });
  };

  /** The places the bare and out-of-state borough names match, as TIGERweb returns them. */
  const serveOtherStates = () => {
    const place = (name: string, basename: string, state: string, code: string) =>
      feature({ NAME: name, BASENAME: basename, STATE: state, PLACE: code });
    route(INCORPORATED, like('BROOKLYN'), {
      features: [
        place('Brooklyn village', 'Brooklyn', '17', '08667'),
        place('Brooklyn town', 'Brooklyn', '18', '08038'),
        place('Brooklyn village', 'Brooklyn', '26', '11000'),
        place('Brooklyn village', 'Brooklyn', '55', '10075'),
        place('Brooklyn city', 'Brooklyn', '19', '08695'),
        place('Brooklyn city', 'Brooklyn', '39', '09246'),
      ],
    });
    route(INCORPORATED, like('MANHATTAN'), {
      features: [
        place('Manhattan town', 'Manhattan', '30', '47575'),
        place('Manhattan village', 'Manhattan', '17', '46357'),
        place('Manhattan city', 'Manhattan', '20', '44250'),
      ],
    });
    route(INCORPORATED, like('MANHATTAN', '20'), {
      features: [place('Manhattan city', 'Manhattan', '20', '44250')],
    });
    route(INCORPORATED, like('BROOKLYN PARK', '27'), {
      features: [place('Brooklyn Park city', 'Brooklyn Park', '27', '07966')],
    });
    route(INCORPORATED, like('BROOKLYN', '39'), {
      features: [place('Brooklyn city', 'Brooklyn', '39', '09246')],
    });
  };

  it.each([
    ['Queens, NY', 'QUEENS', '081'],
    ['Bronx, NY', 'BRONX', '005'],
    ['Richmond, NY', 'RICHMOND', '085'],
  ])(
    'resolves "%s", already its county name, with the requests any other name sends',
    async (name, term, county) => {
      serveNewYork();

      const result = await resolve(name);

      expect(result).toMatchObject({
        geographyType: 'county',
        stateFips: '36',
        fipsSummary: county,
      });
      expect(result).not.toHaveProperty('borough');
      // Place, county, then the check for a governing subdivision a New York county answer gets.
      expect(whereClauses()).toEqual([
        like(term, '36'),
        like(term, '36'),
        like(term, '36'),
        subdivisionClause(term, '36'),
      ]);
      expect(requestedUrls[2]).toContain(COUNTIES);
    },
  );

  it('resolves "Kings County, NY" on the county layer alone, with no borough', async () => {
    serveNewYork();

    const result = await resolve('Kings County, NY');

    expect(result).toMatchObject({ name: 'Kings County', fipsSummary: '047' });
    expect(result).not.toHaveProperty('borough');
    expect(whereClauses()).toEqual([like('KINGS COUNTY', '36')]);
  });

  it('keeps "New York, NY" on New York city, never querying the county layer', async () => {
    serveNewYork();

    const result = await resolve('New York, NY');

    expect(result).toMatchObject({ geographyType: 'place', placeFips: '51000' });
    expect(result).not.toHaveProperty('borough');
    expect(requestedUrls.some((u) => u.includes(COUNTIES))).toBe(false);
  });

  it.each([
    ['Manhattan, KS', 'MANHATTAN', '20', '44250'],
    ['Brooklyn Park, MN', 'BROOKLYN PARK', '27', '07966'],
    ['Brooklyn, OH', 'BROOKLYN', '39', '09246'],
  ])('leaves "%s" outside New York untouched', async (name, term, stateFips, place) => {
    serveOtherStates();

    const result = await resolve(name);

    expect(result).toMatchObject({ geographyType: 'place', stateFips, placeFips: place });
    expect(result).not.toHaveProperty('borough');
    expect(whereClauses()).toEqual([like(term, stateFips), like(term, stateFips)]);
  });

  it.each([
    ['Brooklyn', 6],
    ['Manhattan', 3],
  ])('keeps a bare "%s" ambiguous among places, with no county query', async (name, count) => {
    serveOtherStates();

    const err = await resolve(name).catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'ambiguous_name' } });
    expect((err as { data: { candidates: unknown[] } }).data.candidates).toHaveLength(count);
    expect(whereClauses()).toEqual([like(name.toUpperCase()), like(name.toUpperCase())]);
  });

  it.each(['Brooklyn, NY', 'Manhattan, NY'])(
    'never maps "%s" at the place level, so it never reaches New York city',
    async (name) => {
      serveNewYork();

      const err = await resolve(name, 'place').catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: ['place'] } });
      expect(requestedUrls.every((u) => !u.includes(COUNTIES))).toBe(true);
      expect(whereClauses().some((w) => w.includes('NEW YORK') || w.includes('KINGS'))).toBe(false);
    },
  );

  it.each([
    ['Brooklyn, NY', undefined],
    ['Brooklyn, New York', undefined],
    ['brooklyn, ny', undefined],
    ['Brooklyn, NY', 'county'],
    ['Brooklyn, New York', 'county'],
    ['brooklyn, ny', 'county'],
  ] as const)(
    'resolves "%s" (geography_type %s) to Kings County through its own query term',
    async (name, type) => {
      serveNewYork();

      const result = await resolve(name, type);

      expect(result).toEqual({
        name: 'Kings County',
        geographyType: 'county',
        stateFips: '36',
        countyFips: '047',
        fipsSummary: '047',
        borough: 'Brooklyn',
      });
      // The county level asks for KINGS in place of BROOKLYN; no respelling retry runs.
      const county = whereClauses().filter((_, i) => requestedUrls[i]?.includes(COUNTIES));
      expect(county).toEqual([like('KINGS', '36')]);
      expect(whereClauses().filter((w) => w.includes('_'))).toEqual([]);
    },
  );

  it.each([
    ['Manhattan, NY', 'NEW YORK', 'New York County', '061', 'Manhattan'],
    ['Staten Island, NY', 'RICHMOND', 'Richmond County', '085', 'Staten Island'],
    ['The Bronx, NY', 'BRONX', 'Bronx County', '005', 'The Bronx'],
    ['Queens borough, NY', 'QUEENS', 'Queens County', '081', 'Queens'],
    ['Staten Island borough, NY', 'RICHMOND', 'Richmond County', '085', 'Staten Island'],
    ['Staten  Island, NY', 'RICHMOND', 'Richmond County', '085', 'Staten Island'],
  ])('resolves "%s" to its county (%s)', async (name, term, countyName, county, borough) => {
    serveNewYork();

    const result = await resolve(name);

    expect(result).toMatchObject({
      name: countyName,
      geographyType: 'county',
      stateFips: '36',
      fipsSummary: county,
      borough,
    });
    expect(whereClauses().filter((_, i) => requestedUrls[i]?.includes(COUNTIES))).toEqual([
      like(term, '36'),
    ]);
  });

  it('answers "Queens borough, NY" from the county layer before the place layer is asked', async () => {
    serveNewYork();

    await resolve('Queens borough, NY');

    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain(COUNTIES);
  });

  it('resolves "Manhattan, NY" to New York County, never the New York city place', async () => {
    serveNewYork();

    const result = await resolve('Manhattan, NY');

    expect(result).toMatchObject({ geographyType: 'county', fipsSummary: '061' });
    expect(result).not.toHaveProperty('placeFips');
    const placeClauses = whereClauses().filter((_, i) => requestedUrls[i]?.includes('Places_'));
    expect(placeClauses.some((w) => w.includes('NEW YORK'))).toBe(false);
  });

  it('keeps the county answer when a place row only contains the borough name', async () => {
    serveNewYork();
    route('Places_CouSub_ConCity_SubMCD/MapServer/5', like('BROOKLYN', '36'), {
      features: [nyPlace('Brooklyn Heights CDP', 'Brooklyn Heights', '10044')],
    });

    const result = await resolve('Brooklyn, NY');

    expect(result).toMatchObject({ name: 'Kings County', fipsSummary: '047', borough: 'Brooklyn' });
  });

  it('applies county_fips to the substituted term', async () => {
    serveNewYork();
    route(COUNTIES, `${like('KINGS', '36')} AND COUNTY='047'`, {
      features: [nyCounty('Kings', '047')],
    });

    const result = await resolve('Brooklyn, NY', undefined, '47');

    expect(result).toMatchObject({ fipsSummary: '047', borough: 'Brooklyn' });
    expect(whereClauses()).toEqual([`${like('KINGS', '36')} AND COUNTY='047'`]);
  });

  it('names the county a borough is when a county scope rules it out, after the retries', async () => {
    serveNewYork();

    const err = await resolve('Brooklyn, NY', undefined, '061').catch((e: unknown) => e);

    // A county scope keeps the county and county subdivision levels of New York's chain.
    expect(err).toMatchObject({
      data: { reason: 'no_match', attemptedTypes: ['county', 'county subdivision'] },
    });
    // The substituted term first, then the respelling retry of the name as given.
    expect(whereClauses()).toEqual([
      `${like('KINGS', '36')} AND COUNTY='061'`,
      subdivisionClause('BROOKLYN', '36', '061'),
      wildcardWhere(['BR__KLY_'], " AND STATE='36' AND COUNTY='061'"),
      wildcardWhere(['BR__KLY_'], " AND STATE='36' AND COUNTY='061' AND COUSUB<>'00000'"),
    ]);
    expect(hintOf(err)).toContain('Kings County (county 047)');
    // #62: the miss is the message's; the hint opens on the borough and the step.
    expect((err as { message: string }).message).toBe(
      'No county or county subdivision named "Brooklyn" exists in county 061 of NY.',
    );
    expect(hintOf(err)).toBe(
      'It is the New York City borough coextensive with Kings County (county 047), so drop county_fips or change it to 047.',
    );
  });

  it.each([
    ['Brooklyn, NY', 'Kings County (county 047)'],
    ['Manhattan, NY', 'New York County (county 061)'],
    ['Staten Island, NY', 'Richmond County (county 085)'],
  ])('names the county in the place-level no_match hint for "%s"', async (name, county) => {
    serveNewYork();

    const err = await resolve(name, 'place').catch((e: unknown) => e);

    expect(hintOf(err)).toContain(county);
    expect(hintOf(err)).toContain('geography_type "county"');
    expect(hintOf(err)).toMatch(/^It is the New York City borough coextensive with /);
    expect((err as { message: string }).message).toBe(
      `No place named "${name.replace(', NY', '')}" exists in NY.`,
    );
  });

  it.each(['Constructor, NY', '__proto__, NY'])(
    'reads "%s", a key every object carries, as no borough',
    async (name) => {
      const err = await resolve(name).catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'no_match' } });
      expect(hintOf(err)).not.toContain('borough');
    },
  );

  it('keeps the place-level no_match hint unchanged outside New York', async () => {
    const err = await resolve('Staten Island, VT', 'place').catch((e: unknown) => e);

    expect(hintOf(err)).not.toContain('borough');
    expect(hintOf(err)).not.toContain('Richmond');
  });

  it.each([
    ['Bronx, NY', like('BRONX', '36')],
    ['The Bronx, NY', like('THE BRONX', '36')],
  ])(
    'never settles "%s" at the place level on a place that only contains it',
    async (name, primary) => {
      serveNewYork();
      // The respelling retry finds Bronxville too, so the rule has to hold past the first query.
      route(INCORPORATED, wildcardWhere(['BR__X'], " AND STATE='36'"), {
        features: [nyPlace('Bronxville village', 'Bronxville', '08532')],
      });

      const err = await resolve(name, 'place').catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: ['place'] } });
      expect(hintOf(err)).toContain('Bronx County (county 005)');
      expect(whereClauses()[0]).toBe(primary);
      if (name === 'Bronx, NY') {
        expect(whereClauses()).toContain(wildcardWhere(['BR__X'], " AND STATE='36'"));
      }
    },
  );

  it('still answers a borough name at the place level from a place named exactly that', async () => {
    serveNewYork();
    route(INCORPORATED, like('BRONX', '36'), {
      features: [
        nyPlace('Bronxville village', 'Bronxville', '08532'),
        nyPlace('Bronx village', 'Bronx', '08500'),
      ],
    });

    const result = await resolve('Bronx, NY', 'place');

    expect(result).toMatchObject({ name: 'Bronx village', placeFips: '08500' });
  });

  it('resolves "Bronxville, NY" at the place level to Bronxville village', async () => {
    route(INCORPORATED, like('BRONXVILLE', '36'), {
      features: [nyPlace('Bronxville village', 'Bronxville', '08532')],
    });

    const result = await resolve('Bronxville, NY', 'place');

    expect(result).toMatchObject({ geographyType: 'place', placeFips: '08532' });
  });

  it('keeps a contains-only place answer for a New York name that is not a borough', async () => {
    serveNewYork();

    const result = await resolve('Richmond, NY', 'place');

    expect(result).toMatchObject({ name: 'Richmondville village', placeFips: '61588' });
    expect(whereClauses()).toEqual([like('RICHMOND', '36'), like('RICHMOND', '36')]);
  });

  it.each([
    ['Queens, NY', 'QUEENS', 'Queens County (county 081)'],
    ['Bronx, NY', 'BRONX', 'Bronx County (county 005)'],
  ])(
    'never settles "%s" at the economic place level on a place that only contains it',
    async (name, term, county) => {
      // Queensbury town (Warren County) and Bronxville village are 2022 economic places.
      route('Econ/EconPlaces/MapServer/2', like(term, '36'), {
        features: [
          term === 'QUEENS'
            ? feature({
                NAME: 'Queensbury town',
                BASENAME: 'Queensbury',
                STATE: '36',
                PLACE: '60356',
              })
            : feature({
                NAME: 'Bronxville village',
                BASENAME: 'Bronxville',
                STATE: '36',
                PLACE: '08532',
              }),
        ],
      });
      route('tigerWMS_ACS2022/MapServer/18', "STATE='36' AND COUSUB='60356'", {
        features: [feature({ COUNTY: '113' })],
      });

      const err = await resolve(name, 'economic place').catch((e: unknown) => e);

      expect(err).toMatchObject({
        data: { reason: 'no_match', attemptedTypes: ['economic place'] },
      });
      expect(hintOf(err)).toContain(county);
    },
  );

  it('points a place-level borough miss at New York city on the place level', async () => {
    serveNewYork();

    const err = await resolve('Brooklyn, NY', 'place').catch((e: unknown) => e);

    expect(hintOf(err)).toBe(
      'It is the New York City borough coextensive with Kings County (county 047): set geography_type "county", or omit it, to resolve the borough as its county; New York City as a whole is "New York, NY" at geography_type "place".',
    );
  });

  it('points an economic-place borough miss at New York city on the economic place level', async () => {
    // ecnbasic 2022 answers only at the economic place level, keyed by its 8-digit code, so the
    // 5-digit code the place level returns for New York city matches no row there.
    const err = await resolve('Brooklyn, NY', 'economic place').catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: ['economic place'] } });
    expect(hintOf(err)).toContain('Kings County (county 047)');
    expect(hintOf(err)).toMatch(
      /New York City as a whole is "New York, NY" at geography_type "economic place"\.$/,
    );
  });

  it('sends a tract-level borough miss in its own county to the county level, keeping the scope', async () => {
    const err = await resolve('Brooklyn, NY', 'tract', '047').catch((e: unknown) => e);

    expect(err).toMatchObject({ data: { reason: 'no_match', attemptedTypes: ['tract'] } });
    expect(hintOf(err)).toContain('set geography_type "county"');
    expect(hintOf(err)).not.toContain('county_fips');
  });

  it('sends a tract-level borough miss in another county to the county level, rescoped', async () => {
    const err = await resolve('Brooklyn, NY', 'tract', '061').catch((e: unknown) => e);

    expect(hintOf(err)).toContain('set geography_type "county"');
    expect(hintOf(err)).toContain('county_fips dropped or set to 047');
  });
});

/** Layers and WHERE clauses shared by the county subdivision and Connecticut county suites. */
const INCORPORATED_LAYER = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
const CDP_LAYER = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
const COUNTY_LAYER = 'State_County/MapServer/1';
const SUBDIVISION_LAYER = 'Places_CouSub_ConCity_SubMCD/MapServer/1';

/** `UPPER(NAME) LIKE` clause the service sends for a term, scoped to a state FIPS. */
const likeClause = (term: string, stateFips?: string) =>
  `UPPER(NAME) LIKE '%${term}%'${stateFips ? ` AND STATE='${stateFips}'` : ''}`;

/**
 * The county subdivision level's WHERE clause: the name, its scope, and the "County subdivisions
 * not defined" placeholder rows (code 00000) left out. A trailing TOWNSHIP also asks for the
 * charter township of that name.
 */
const subdivisionClause = (term: string, stateFips?: string, countyFips?: string) => {
  const name = term.endsWith(' TOWNSHIP')
    ? `(${likeClause(term)} OR ${likeClause(term.replace(/ TOWNSHIP$/, ' CHARTER TOWNSHIP'))})`
    : likeClause(term);
  return `${name}${stateFips ? ` AND STATE='${stateFips}'` : ''}${countyFips ? ` AND COUNTY='${countyFips}'` : ''} AND COUSUB<>'00000'`;
};

/** One TIGERweb county subdivision row. FUNCSTAT `A` is an active general-purpose government. */
const subdivisionRow = (
  name: string,
  basename: string,
  state: string,
  county: string,
  code: string,
  funcstat = 'A',
) =>
  feature({
    NAME: name,
    BASENAME: basename,
    STATE: state,
    COUNTY: county,
    COUSUB: code,
    FUNCSTAT: funcstat,
  });

const placeRow = (name: string, basename: string, state: string, code: string) =>
  feature({ NAME: name, BASENAME: basename, STATE: state, PLACE: code });

const countyRow = (basename: string, state: string, code: string) =>
  feature({ NAME: `${basename} County`, BASENAME: basename, STATE: state, COUNTY: code });

/** The TIGERweb layer each request went to, in order. */
const requestedLayers = () =>
  requestedUrls.map((url) => url.match(/services\/(?:TIGERweb\/)?([^?]+)\/query/)?.[1] ?? url);

describe('GeographyService.resolveGeography — county subdivisions', () => {
  it('keeps even a partial Utah match ahead of a subdivision named Dale UT', async () => {
    queue({
      features: [
        subdivisionRow(
          'Castle Dale-Huntington CCD',
          'Castle Dale-Huntington',
          '49',
          '015',
          '90301',
          'S',
        ),
      ],
    });
    await expect(resolve('Dale UT', 'county subdivision')).resolves.toMatchObject({
      name: 'Castle Dale-Huntington CCD',
    });
    expect(whereClauses()).toEqual([subdivisionClause('DALE', '49')]);
  });

  it.each(['Elmwood, UT', 'Elmwood, Utah', 'Elmwood UT-ND', 'Elmwood, UT-ND'])(
    'keeps every subdivision query for "%s" in Utah',
    async (name) => {
      await expect(resolve(name, 'county subdivision')).rejects.toMatchObject({
        data: { reason: 'no_match' },
      });
      expect(whereClauses().every((where) => where.includes("STATE='49'"))).toBe(true);
    },
  );

  it('stops on a failed scoped subdivision lookup', async () => {
    queue({ error: { message: 'Service unavailable' } });
    await expect(resolve('Elmwood UT', 'county subdivision')).rejects.toMatchObject({
      data: { reason: 'resolution_unavailable' },
    });
    expect(whereClauses()).toEqual([subdivisionClause('ELMWOOD', '49')]);
  });

  it('keeps the auto-detected subdivision lookup in the named state', async () => {
    await expect(resolve('Nowhere MN')).rejects.toMatchObject({ data: { reason: 'no_match' } });
    expect(requestedLayers()).toContain(SUBDIVISION_LAYER);
    expect(whereClauses().every((where) => where.includes("STATE='27'"))).toBe(true);
  });

  /** Cottonwood CCD holds WOOD inside a word, so it leaves the candidates (#153). */
  it('keeps the lookup of Wood UT in Utah, on the one row the name starts a word of', async () => {
    queue({
      features: [
        subdivisionRow('Randolph-Woodruff CCD', 'Randolph-Woodruff', '49', '033', '92752', 'S'),
        subdivisionRow('Cottonwood CCD', 'Cottonwood', '49', '035', '90473', 'S'),
      ],
    });
    await expect(resolve('Wood UT', 'county subdivision')).resolves.toMatchObject({
      name: 'Randolph-Woodruff CCD',
      stateFips: '49',
      countySubdivisionFips: '92752',
    });
    expect(whereClauses()).toEqual([subdivisionClause('WOOD', '49')]);
  });

  it('keeps the ambiguity of Wood UT in Utah', async () => {
    queue({
      features: [
        subdivisionRow('Randolph-Woodruff CCD', 'Randolph-Woodruff', '49', '033', '92752', 'S'),
        subdivisionRow('Woodland Hills CCD', 'Woodland Hills', '49', '049', '93876', 'S'),
        subdivisionRow('Cottonwood CCD', 'Cottonwood', '49', '035', '90473', 'S'),
      ],
    });
    await expect(resolve('Wood UT', 'county subdivision')).rejects.toMatchObject({
      data: {
        reason: 'ambiguous_name',
        candidates: [
          expect.objectContaining({ name: 'Randolph-Woodruff CCD' }),
          expect.objectContaining({ name: 'Woodland Hills CCD' }),
        ],
      },
    });
    expect(whereClauses()).toEqual([subdivisionClause('WOOD', '49')]);
  });

  it.each([
    ['Elmwood UT', 'Elmwood UT', 'Elmwood', '38', '033', '23860', undefined],
    ['Richland VI', 'Richland VI precinct', 'Richland VI', '31', '153', '92737', undefined],
    ['Grandview UT', 'Grandview UT', 'Grandview', '46', '015', '25300', '15'],
    ['15025 UT', '15025 UT', '15025', '27', '061', '00097', undefined],
    ['15025 UT', '15025 UT', '15025', '27', '061', '00097', '061'],
    ['14925 UT', '14925 UT', '14925', '27', '061', '00095', undefined],
  ] as const)(
    'retries the exact subdivision "%s" after a scoped miss',
    async (name, full, base, state, county, code, scope) => {
      const whole = subdivisionClause(name.toUpperCase(), undefined, scope && county);
      route(SUBDIVISION_LAYER, whole, {
        features: [subdivisionRow(full, base, state, county, code)],
      });
      await expect(resolve(name, 'county subdivision', scope)).resolves.toMatchObject({
        name: full,
        stateFips: state,
        countyFips: county,
        countySubdivisionFips: code,
      });
      expect(whereClauses().at(-1)).toBe(whole);
      expect(whereClauses()[0]).toContain(name.endsWith('VI') ? "STATE='78'" : "STATE='49'");
      expect(whereClauses().filter((where) => !where.includes('STATE='))).toEqual([whole]);
    },
  );

  it('rejects a partial match on the whole subdivision name', async () => {
    const whole = subdivisionClause('VIEW UT');
    route(SUBDIVISION_LAYER, whole, {
      features: [subdivisionRow('Grandview UT', 'Grandview', '46', '015', '25300')],
    });
    await expect(resolve('View UT', 'county subdivision')).rejects.toMatchObject({
      data: { reason: 'no_match' },
      message: expect.stringContaining('in UT'),
    });
    expect(whereClauses().at(-1)).toBe(whole);
  });

  it('keeps the whole numbered name when the scoped query omits its feature list', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('15025', '49'), {});
    route(SUBDIVISION_LAYER, subdivisionClause('15025 UT'), {
      features: [subdivisionRow('15025 UT', '15025', '27', '061', '00097')],
    });
    await expect(resolve('15025 UT', 'county subdivision')).resolves.toMatchObject({
      stateFips: '27',
      countySubdivisionFips: '00097',
    });
  });

  it('resolves "Cherry Hill, NJ" to Cherry Hill township, past a CDP that only contains the name', async () => {
    route(CDP_LAYER, likeClause('CHERRY HILL', '34'), {
      features: [placeRow('Cherry Hill Mall CDP', 'Cherry Hill Mall', '34', '12385')],
    });
    route(SUBDIVISION_LAYER, subdivisionClause('CHERRY HILL', '34'), {
      features: [subdivisionRow('Cherry Hill township', 'Cherry Hill', '34', '007', '12280')],
    });

    const result = await resolve('Cherry Hill, NJ');

    expect(result).toEqual({
      name: 'Cherry Hill township',
      geographyType: 'county subdivision',
      stateFips: '34',
      countyFips: '007',
      countySubdivisionFips: '12280',
      fipsSummary: '12280',
    });
    // Place and county first, the subdivision level last — and nothing after the answer.
    expect(requestedLayers()).toEqual([
      INCORPORATED_LAYER,
      CDP_LAYER,
      COUNTY_LAYER,
      SUBDIVISION_LAYER,
    ]);
  });

  it.each([
    ['Edison, NJ', 'EDISON', '34', 'Edison township', 'Edison', '023', '20230'],
    ['Upper Darby, PA', 'UPPER DARBY', '42', 'Upper Darby township', 'Upper Darby', '045', '79000'],
    ['Amherst, NY', 'AMHERST', '36', 'Amherst town', 'Amherst', '029', '02000'],
  ])(
    'resolves "%s", which no place or county has, to its subdivision',
    async (name, term, state, rowName, basename, county, code) => {
      route(SUBDIVISION_LAYER, subdivisionClause(term, state), {
        features: [subdivisionRow(rowName, basename, state, county, code)],
      });

      const result = await resolve(name);

      expect(result).toMatchObject({
        geographyType: 'county subdivision',
        stateFips: state,
        countyFips: county,
        countySubdivisionFips: code,
        fipsSummary: code,
      });
    },
  );

  it('resolves "Greenwich, CT" to Greenwich town over the Greenwich CDP of the same name', async () => {
    route(CDP_LAYER, likeClause('GREENWICH', '09'), {
      features: [placeRow('Greenwich CDP', 'Greenwich', '09', '33690')],
    });
    route(SUBDIVISION_LAYER, subdivisionClause('GREENWICH', '09'), {
      features: [subdivisionRow('Greenwich town', 'Greenwich', '09', '190', '33620')],
    });

    const result = await resolve('Greenwich, CT');

    expect(result).toMatchObject({
      name: 'Greenwich town',
      geographyType: 'county subdivision',
      countyFips: '190',
      fipsSummary: '33620',
    });
    expect(result).not.toHaveProperty('censusDesignatedPlace');
  });

  it('resolves "Bedford, MA" to Bedford town, not New Bedford city, which only contains the name', async () => {
    route(INCORPORATED_LAYER, likeClause('BEDFORD', '25'), {
      features: [placeRow('New Bedford city', 'New Bedford', '25', '45000')],
    });
    route(SUBDIVISION_LAYER, subdivisionClause('BEDFORD', '25'), {
      features: [
        subdivisionRow('New Bedford city', 'New Bedford', '25', '005', '45000', 'F'),
        subdivisionRow('Bedford town', 'Bedford', '25', '017', '04615'),
      ],
    });

    const result = await resolve('Bedford, MA');

    expect(result).toMatchObject({ name: 'Bedford town', countyFips: '017', fipsSummary: '04615' });
  });

  /** The three Clinton townships of Michigan, as TIGERweb names them. */
  const clintonTownships = (countyFips?: string) => ({
    features: [
      subdivisionRow('Clinton township', 'Clinton', '26', '091', '16500'),
      subdivisionRow('Clinton charter township', 'Clinton', '26', '099', '16520'),
      subdivisionRow('Clinton township', 'Clinton', '26', '135', '16540'),
    ].filter((row) => !countyFips || row.attributes.COUNTY === countyFips),
  });

  it('reaches a charter township through a trailing "Township", listing every Clinton township by county', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('CLINTON TOWNSHIP', '26'), clintonTownships());

    const err = await resolve('Clinton Township, MI').catch((e: unknown) => e);
    const { message, data } = err as {
      message: string;
      data: {
        reason: string;
        candidates: Array<{ countyFips: string; fipsSummary: string; name: string }>;
        recovery: { hint: string };
      };
    };

    expect(data.reason).toBe('ambiguous_name');
    expect(message).toBe('"Clinton Township, MI" matched 3 geographies.');
    expect(data.candidates.map((c) => [c.name, c.countyFips, c.fipsSummary])).toEqual([
      ['Clinton township', '091', '16500'],
      ['Clinton charter township', '099', '16520'],
      ['Clinton township', '135', '16540'],
    ]);
    expect(data.recovery.hint).toContain('"Clinton charter township, MI" (county 099)');
    expect(data.recovery.hint).toContain('"Clinton township, MI" (county 135)');
    expect(data.recovery.hint).toContain('county_fips set to the county');
  });

  it('narrows "Clinton Township, MI" to the charter township with its county_fips', async () => {
    route(
      SUBDIVISION_LAYER,
      subdivisionClause('CLINTON TOWNSHIP', '26', '099'),
      clintonTownships('099'),
    );

    const result = await resolve('Clinton Township, MI', undefined, '99');

    expect(result).toMatchObject({
      name: 'Clinton charter township',
      geographyType: 'county subdivision',
      countyFips: '099',
      fipsSummary: '16520',
    });
    // The place level carries no COUNTY, so a county scope drops it from the chain.
    expect(requestedLayers()).toEqual([COUNTY_LAYER, SUBDIVISION_LAYER]);
  });

  it('lists every same-named township in "Springfield, PA" with its county', async () => {
    const counties = ['045', '051', '061', '049', '085', '091', '017', '133', '015'];
    route(SUBDIVISION_LAYER, subdivisionClause('SPRINGFIELD', '42'), {
      features: counties.map((county, i) =>
        subdivisionRow('Springfield township', 'Springfield', '42', county, String(73000 + i)),
      ),
    });

    const err = await resolve('Springfield, PA').catch((e: unknown) => e);
    const { data } = err as {
      data: {
        reason: string;
        candidates: Array<{ countyFips: string }>;
        recovery: { hint: string };
      };
    };

    expect(data.reason).toBe('ambiguous_name');
    expect(data.candidates.map((c) => c.countyFips)).toEqual(counties);
    for (const county of counties) {
      expect(data.recovery.hint).toContain(`"Springfield township, PA" (county ${county})`);
    }
    expect(data.recovery.hint).not.toContain('more');
  });

  it('tells two same-named subdivisions of one county apart by their full names', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('RANGELEY', '23'), {
      features: [
        subdivisionRow('Rangeley plantation', 'Rangeley', '23', '007', '61875'),
        subdivisionRow('Rangeley town', 'Rangeley', '23', '007', '61840'),
      ],
    });

    const err = await resolve('Rangeley, ME').catch((e: unknown) => e);
    const { data } = err as { data: { reason: string; recovery: { hint: string } } };

    expect(data.reason).toBe('ambiguous_name');
    expect(data.recovery.hint).toContain('"Rangeley town, ME" (county 007)');
    expect(data.recovery.hint).toContain(
      'and with its full name as listed where two share a county',
    );
  });

  it.each([
    [undefined, [COUNTY_LAYER, SUBDIVISION_LAYER]],
    ['county subdivision', [SUBDIVISION_LAYER]],
  ] as const)(
    'resolves "Edison, NJ" inside county_fips 023 (geography_type %s)',
    async (type, layers) => {
      route(SUBDIVISION_LAYER, subdivisionClause('EDISON', '34', '023'), {
        features: [subdivisionRow('Edison township', 'Edison', '34', '023', '20230')],
      });

      const result = await resolve('Edison, NJ', type, '023');

      expect(result).toMatchObject({ geographyType: 'county subdivision', fipsSummary: '20230' });
      expect(requestedLayers()).toEqual(layers);
    },
  );

  it('resolves a county subdivision outside the twelve states when the level is set', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('SEATTLE', '53'), {
      features: [
        subdivisionRow('Seattle East CCD', 'Seattle East', '53', '033', '92931', 'S'),
        subdivisionRow('Seattle CCD', 'Seattle', '53', '033', '92928', 'S'),
      ],
    });

    const result = await resolve('Seattle, WA', 'county subdivision');

    expect(result).toEqual({
      name: 'Seattle CCD',
      geographyType: 'county subdivision',
      stateFips: '53',
      countyFips: '033',
      countySubdivisionFips: '92928',
      fipsSummary: '92928',
    });
  });

  /** #126: "II" is no state, so it stays in the name — the subdivision is "District II". */
  it('searches "District II" whole and lists both West Virginia subdivisions of that name', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('DISTRICT II'), {
      features: [
        subdivisionRow('District II', 'II', '54', '087', '90918', 'S'),
        subdivisionRow('District II', 'II', '54', '055', '90912', 'S'),
        subdivisionRow('District III', 'III', '54', '087', '90930', 'S'),
      ],
    });
    // What a lookup that dropped "II" would find.
    route(SUBDIVISION_LAYER, subdivisionClause('DISTRICT'), {
      features: [subdivisionRow('District township', 'District', '42', '011', '19312', 'A')],
    });

    const err = await resolve('District II', 'county subdivision').catch((e: unknown) => e);

    expect(err).toMatchObject({
      data: {
        reason: 'ambiguous_name',
        candidates: [
          { stateFips: '54', countyFips: '087', fipsSummary: '90918' },
          { stateFips: '54', countyFips: '055', fipsSummary: '90912' },
        ],
      },
    });
    expect(whereClauses()).toEqual([subdivisionClause('DISTRICT II')]);
  });

  /**
   * #132: a name that starts with a number is a street address only to auto-detection. At an
   * explicit level it is that level's name first — Minnesota's unorganized territories "15025 UT"
   * and "14925 UT" in Itasca County are county subdivisions.
   */
  it.each([
    ['15025 UT, MN', undefined, '15025 UT', '00097'],
    ['15025 UT, MN', '061', '15025 UT', '00097'],
    ['14925 UT, MN', undefined, '14925 UT', '00095'],
  ])(
    'resolves "%s" (county_fips %s) at an explicit level from one TIGERweb request, with no geocoder request',
    async (name, county, term, code) => {
      route(SUBDIVISION_LAYER, subdivisionClause(term, '27', county), {
        features: [subdivisionRow(term, term.split(' ')[0] ?? '', '27', '061', code, 'F')],
      });

      const result = await resolve(name, 'county subdivision', county);

      expect(result).toEqual({
        name: term,
        geographyType: 'county subdivision',
        stateFips: '27',
        countyFips: '061',
        countySubdivisionFips: code,
        fipsSummary: code,
      });
      expect(requestedLayers()).toEqual([SUBDIVISION_LAYER]);
      expect(whereClauses()).toEqual([subdivisionClause(term, '27', county)]);
    },
  );

  it('names county subdivision among the levels county_fips applies to', async () => {
    const err = await resolve('Seattle, WA', 'place', '033').catch((e: unknown) => e);
    const { message, data } = err as { message: string; data: { recovery: { hint: string } } };

    expect(message).toBe(
      'county_fips does not apply to the place level — only county, county subdivision, and tract sit within a county.',
    );
    expect(data.recovery.hint).toBe(
      'Drop county_fips, or set geography_type to "county", "county subdivision", or "tract" to use it.',
    );
  });

  /** The twelve states whose towns and townships govern (Census geography glossary). */
  it.each(['CT', 'ME', 'MA', 'MI', 'MN', 'NH', 'NJ', 'NY', 'PA', 'RI', 'VT', 'WI'])(
    'states a twelve-state miss in %s across all three levels it tried',
    async (state) => {
      const err = await resolve(`Nowhere Special, ${state}`).catch((e: unknown) => e);
      const { message, data } = err as {
        message: string;
        data: { attemptedTypes: string[]; recovery: { hint: string } };
      };

      expect(data.attemptedTypes).toEqual(['place', 'county', 'county subdivision']);
      expect(message).toBe(
        `No place, county, or county subdivision named "Nowhere Special" exists in ${state}.`,
      );
      expect(data.recovery.hint).not.toContain('county subdivision');
    },
  );

  describe('outside the twelve states, and without a state suffix, nothing changes', () => {
    it('keeps "Winston, NC" on Winston-Salem, never querying the subdivision level', async () => {
      route(INCORPORATED_LAYER, likeClause('WINSTON', '37'), {
        features: [placeRow('Winston-Salem city', 'Winston-Salem', '37', '75000')],
      });

      const result = await resolve('Winston, NC');

      expect(result).toMatchObject({ geographyType: 'place', placeFips: '75000' });
      expect(requestedLayers()).not.toContain(SUBDIVISION_LAYER);
    });

    it('keeps "Choccolocco, AL" on its CDP rather than the Choccolocco CCD', async () => {
      route(CDP_LAYER, likeClause('CHOCCOLOCCO', '01'), {
        features: [placeRow('Choccolocco CDP', 'Choccolocco', '01', '14728')],
      });

      const result = await resolve('Choccolocco, AL');

      expect(result).toMatchObject({ geographyType: 'place', placeFips: '14728' });
      expect(requestedLayers()).not.toContain(SUBDIVISION_LAYER);
    });

    it('keeps "Hartford, CT" on Hartford city', async () => {
      route(INCORPORATED_LAYER, likeClause('HARTFORD', '09'), {
        features: [
          placeRow('Hartford city', 'Hartford', '09', '37000'),
          placeRow('West Hartford CDP', 'West Hartford', '09', '82660'),
        ],
      });

      const result = await resolve('Hartford, CT');

      expect(result).toMatchObject({ geographyType: 'place', placeFips: '37000' });
      expect(requestedLayers()).toEqual([INCORPORATED_LAYER, CDP_LAYER]);
    });

    it.each(['Cherry Hill', 'Edison', 'Greenwich'])(
      'never gives bare "%s" the subdivision level',
      async (name) => {
        await resolve(name).catch(() => undefined);

        expect(requestedLayers().length).toBeGreaterThan(0);
        expect(requestedLayers()).not.toContain(SUBDIVISION_LAYER);
      },
    );
  });

  describe('active subdivisions named exactly the input, beside a county or CDP answer', () => {
    it('keeps "Plymouth, MA" on Plymouth County and names Plymouth town', async () => {
      route(CDP_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [
          placeRow('North Plymouth CDP', 'North Plymouth', '25', '48780'),
          placeRow('Plymouth CDP', 'Plymouth', '25', '54275'),
        ],
      });
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      route(SUBDIVISION_LAYER, subdivisionClause('PLYMOUTH', '25'), {
        features: [subdivisionRow('Plymouth town', 'Plymouth', '25', '023', '54310')],
      });

      const result = await resolve('Plymouth, MA');

      expect(result).toEqual({
        name: 'Plymouth County',
        geographyType: 'county',
        stateFips: '25',
        countyFips: '023',
        fipsSummary: '023',
        namesakes: {
          kind: 'found',
          subdivisions: [
            { name: 'Plymouth town', countyFips: '023', countySubdivisionFips: '54310' },
          ],
        },
        sameNamePlaces: [{ name: 'Plymouth CDP', placeFips: '54275' }],
      });
      // One request past the county answer: the check for an active subdivision of that name.
      expect(requestedLayers()).toEqual([
        INCORPORATED_LAYER,
        CDP_LAYER,
        COUNTY_LAYER,
        SUBDIVISION_LAYER,
      ]);
    });

    it('names every active "Lake" subdivision of Michigan beside Lake County, charter township included', async () => {
      route(COUNTY_LAYER, likeClause('LAKE', '26'), {
        features: [countyRow('Lake', '26', '085'), countyRow('Clear Lake', '26', '999')],
      });
      const lakes: Array<[string, string, string]> = [
        ['Lake township', '109', '44360'],
        ['Lake charter township', '021', '44260'],
        ['Lake township', '085', '44320'],
        ['Lake township', '063', '44300'],
        ['Lake township', '143', '44400'],
        ['Lake township', '019', '44240'],
        ['Lake township', '113', '44380'],
      ];
      route(SUBDIVISION_LAYER, subdivisionClause('LAKE', '26'), {
        features: [
          subdivisionRow('Clear Lake township', 'Clear Lake', '26', '001', '16000'),
          ...lakes.map(([name, county, code]) => subdivisionRow(name, 'Lake', '26', county, code)),
        ],
      });

      const result = await resolve('Lake, MI');

      expect(result).toMatchObject({ geographyType: 'county', fipsSummary: '085' });
      expect(result.namesakes).toEqual({
        kind: 'found',
        subdivisions: lakes.map(([name, countyFips, countySubdivisionFips]) => ({
          name,
          countyFips,
          countySubdivisionFips,
        })),
      });
    });

    it('names both Union townships beside Union County, NJ', async () => {
      route(COUNTY_LAYER, likeClause('UNION', '34'), {
        features: [countyRow('Union', '34', '039')],
      });
      route(SUBDIVISION_LAYER, subdivisionClause('UNION', '34'), {
        features: [
          subdivisionRow('Union township', 'Union', '34', '019', '74420'),
          subdivisionRow('Union township', 'Union', '34', '039', '74480'),
          subdivisionRow('Union City city', 'Union City', '34', '017', '74630'),
        ],
      });

      const result = await resolve('Union, NJ');

      expect(result).toMatchObject({ geographyType: 'county', fipsSummary: '039' });
      expect(result.namesakes).toEqual({
        kind: 'found',
        subdivisions: [
          { name: 'Union township', countyFips: '019', countySubdivisionFips: '74420' },
          { name: 'Union township', countyFips: '039', countySubdivisionFips: '74480' },
        ],
      });
    });

    it.each([
      ['Queens, NY', 'QUEENS', 'Queens', '081', 'Queens borough', '60323'],
      ['Bronx, NY', 'BRONX', 'Bronx', '005', 'Bronx borough', '08510'],
    ])(
      'leaves "%s" its county with no subdivision named — the borough has no government of its own',
      async (name, term, basename, county, borough, code) => {
        route(COUNTY_LAYER, likeClause(term, '36'), {
          features: [countyRow(basename, '36', county)],
        });
        route(SUBDIVISION_LAYER, subdivisionClause(term, '36'), {
          features: [subdivisionRow(borough, basename, '36', county, code, 'G')],
        });

        const result = await resolve(name);

        expect(result).toMatchObject({ geographyType: 'county', fipsSummary: county });
        expect(result).not.toHaveProperty('namesakes');
      },
    );

    it('names nothing when the only same-named subdivision only contains the name', async () => {
      route(COUNTY_LAYER, likeClause('ESSEX', '25'), {
        features: [countyRow('Essex', '25', '009')],
      });
      route(SUBDIVISION_LAYER, subdivisionClause('ESSEX', '25'), {
        features: [subdivisionRow('Essex Junction town', 'Essex Junction', '25', '009', '21850')],
      });

      const result = await resolve('Essex, MA');

      expect(result).not.toHaveProperty('namesakes');
    });

    it.each([
      ['Cherry Hill, NJ', 'CHERRY HILL', '34', 'Cherry Hill Mall CDP', 'Cherry Hill Mall', '12385'],
      ['Greenwich, CT', 'GREENWICH', '09', 'Greenwich CDP', 'Greenwich', '33690'],
    ])(
      'answers "%s" at geography_type "place" with its CDP and names the town or township',
      async (name, term, state, cdpName, cdpBase, cdpCode) => {
        const [townName, county, code] =
          state === '34'
            ? ['Cherry Hill township', '007', '12280']
            : ['Greenwich town', '190', '33620'];
        route(CDP_LAYER, likeClause(term, state), {
          features: [placeRow(cdpName, cdpBase, state, cdpCode)],
        });
        route(SUBDIVISION_LAYER, subdivisionClause(term, state), {
          features: [subdivisionRow(townName, name.split(',')[0] ?? '', state, county, code)],
        });

        const result = await resolve(name, 'place');

        expect(result).toMatchObject({
          name: cdpName,
          geographyType: 'place',
          placeFips: cdpCode,
          censusDesignatedPlace: true,
          namesakes: {
            kind: 'found',
            subdivisions: [{ name: townName, countyFips: county, countySubdivisionFips: code }],
          },
        });
      },
    );

    it.each([
      ['an incorporated place at "place"', 'Hartford, CT', 'place' as const],
      ['a CDP outside the twelve states', 'Choccolocco, AL', 'place' as const],
      ['a county asked for by level', 'Plymouth, MA', 'county' as const],
      ['a name that says "County"', 'Plymouth County, MA', undefined],
    ])('does not check for a subdivision on %s', async (_label, name, type) => {
      route(INCORPORATED_LAYER, likeClause('HARTFORD', '09'), {
        features: [placeRow('Hartford city', 'Hartford', '09', '37000')],
      });
      route(CDP_LAYER, likeClause('CHOCCOLOCCO', '01'), {
        features: [placeRow('Choccolocco CDP', 'Choccolocco', '01', '14728')],
      });
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      route(COUNTY_LAYER, likeClause('PLYMOUTH COUNTY', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });

      const result = await resolve(name, type);

      expect(result).not.toHaveProperty('namesakes');
      expect(requestedLayers()).not.toContain(SUBDIVISION_LAYER);
    });

    it('applies county_fips to the subdivision check', async () => {
      route(COUNTY_LAYER, `${likeClause('PLYMOUTH', '25')} AND COUNTY='023'`, {
        features: [countyRow('Plymouth', '25', '023')],
      });
      route(SUBDIVISION_LAYER, subdivisionClause('PLYMOUTH', '25', '023'), {
        features: [subdivisionRow('Plymouth town', 'Plymouth', '25', '023', '54310')],
      });

      const result = await resolve('Plymouth, MA', undefined, '023');

      expect(result.namesakes).toEqual({
        kind: 'found',
        subdivisions: [
          { name: 'Plymouth town', countyFips: '023', countySubdivisionFips: '54310' },
        ],
      });
      expect(whereClauses()).toEqual([
        `${likeClause('PLYMOUTH', '25')} AND COUNTY='023'`,
        subdivisionClause('PLYMOUTH', '25', '023'),
      ]);
    });

    it('returns the county with the check marked unavailable when TIGERweb fails it', async () => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      route(SUBDIVISION_LAYER, subdivisionClause('PLYMOUTH', '25'), {
        error: { message: 'Unable to complete operation.' },
      });

      const result = await resolve('Plymouth, MA');

      expect(result).toMatchObject({
        geographyType: 'county',
        fipsSummary: '023',
        namesakes: { kind: 'unavailable' },
      });
    });

    it('keeps an absent feature list in the namesake check separate from respelling', async () => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      route(SUBDIVISION_LAYER, subdivisionClause('PLYMOUTH', '25'), {});
      const result = await resolve('Plymouth, MA');
      expect(result).toMatchObject({ fipsSummary: '023', namesakes: { kind: 'unavailable' } });
      expect(result).not.toHaveProperty('respellingUnavailable');
    });

    it('makes the check one attempt — an unreadable answer is not retried', async () => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        if (!String(url).includes(SUBDIVISION_LAYER)) return answer!(url, init);
        requestedUrls.push(String(url));
        // A proxy page in place of JSON — the kind of answer a retry exists for.
        return Promise.resolve(
          new Response('<!DOCTYPE html><html><body>Service unavailable</body></html>', {
            status: 200,
          }),
        );
      });

      const result = await resolve('Plymouth, MA');

      expect(result.namesakes).toEqual({ kind: 'unavailable' });
      expect(requestedLayers().filter((layer) => layer === SUBDIVISION_LAYER)).toHaveLength(1);
    });

    it('lets a cancellation during the check fail the call rather than mark it unavailable', async () => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      const controller = new AbortController();
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      // The caller cancels while the check's request is in flight; the request dies with it.
      fetchStub.mockImplementation((url, init) => {
        if (!String(url).includes(SUBDIVISION_LAYER)) return answer!(url, init);
        requestedUrls.push(String(url));
        controller.abort();
        return Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
      });

      const error = await getGeographyService()
        .resolveGeography(
          { name: 'Plymouth, MA' },
          createMockContext({ signal: controller.signal }),
        )
        .then(
          () => undefined,
          (err: unknown) => err,
        );

      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(error).not.toMatchObject({ data: { reason: 'resolution_unavailable' } });
    });
  });
});

describe('GeographyService.resolveGeography — Connecticut counties before 2022', () => {
  it.each([
    ['Fairfield County, CT', 'Fairfield County', '001'],
    ['Hartford County, CT', 'Hartford County', '003'],
    ['Litchfield County, CT', 'Litchfield County', '005'],
    ['Middlesex County, CT', 'Middlesex County', '007'],
    ['New Haven County, CT', 'New Haven County', '009'],
    ['New London County, CT', 'New London County', '011'],
    ['Tolland County, CT', 'Tolland County', '013'],
    ['Windham County, CT', 'Windham County', '015'],
    ['fairfield county, connecticut', 'Fairfield County', '001'],
    ['New  Haven County, Connecticut', 'New Haven County', '009'],
  ])('resolves "%s" from the fixed table, with no TIGERweb request', async (name, county, code) => {
    const result = await resolve(name);

    expect(result).toEqual({
      name: county,
      geographyType: 'county',
      stateFips: '09',
      countyFips: code,
      fipsSummary: code,
      legacyCounty: true,
    });
    expect(requestedUrls).toHaveLength(0);
  });

  it('resolves "Fairfield, CT" at geography_type "county" from the table', async () => {
    const result = await resolve('Fairfield, CT', 'county');

    expect(result).toMatchObject({ countyFips: '001', fipsSummary: '001', legacyCounty: true });
    expect(requestedUrls).toHaveLength(0);
  });

  it.each([
    ['1', '001'],
    ['001', '001'],
  ])('resolves "Fairfield County, CT" inside county_fips %s', async (countyFips, code) => {
    const result = await resolve('Fairfield County, CT', undefined, countyFips);

    expect(result).toMatchObject({ fipsSummary: code, legacyCounty: true });
  });

  it.each(['Constructor County, CT', '__proto__ County, CT'])(
    'reads "%s", a key every object carries, as no Connecticut county',
    async (name) => {
      const err = await resolve(name).catch((e: unknown) => e);

      expect(err).toMatchObject({
        data: { reason: 'no_match', attemptedTypes: ['county', 'place'] },
      });
      expect(requestedUrls.length).toBeGreaterThan(0);
    },
  );

  it('is no_match when county_fips names a different county', async () => {
    const err = await resolve('Fairfield County, CT', undefined, '190').catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match', countyFips: '190' },
    });
  });

  it('never answers a bare "Fairfield, CT" with the pre-2022 county', async () => {
    route(CDP_LAYER, likeClause('FAIRFIELD', '09'), {
      features: [placeRow('Fairfield University CDP', 'Fairfield University', '09', '26698')],
    });
    route(SUBDIVISION_LAYER, subdivisionClause('FAIRFIELD', '09'), {
      features: [
        subdivisionRow('New Fairfield town', 'New Fairfield', '09', '190', '50860'),
        subdivisionRow('Fairfield town', 'Fairfield', '09', '120', '26620'),
      ],
    });

    const result = await resolve('Fairfield, CT');

    expect(result).toMatchObject({
      name: 'Fairfield town',
      geographyType: 'county subdivision',
      countyFips: '120',
      fipsSummary: '26620',
    });
    expect(result).not.toHaveProperty('legacyCounty');
  });

  it.each([
    [
      'Western Connecticut Planning Region, CT',
      'WESTERN CONNECTICUT PLANNING REGION',
      'Western Connecticut Planning Region',
      '190',
    ],
    ['Capitol, CT', 'CAPITOL', 'Capitol Planning Region', '110'],
  ])(
    'keeps "%s" on its planning region, as TIGERweb has it',
    async (name, term, regionName, code) => {
      route(COUNTY_LAYER, likeClause(term, '09'), {
        features: [
          feature({
            NAME: regionName,
            BASENAME: regionName.replace(/ Planning Region$/, ''),
            STATE: '09',
            COUNTY: code,
          }),
        ],
      });

      const result = await resolve(name);

      expect(result).toMatchObject({
        name: regionName,
        geographyType: 'county',
        fipsSummary: code,
      });
      expect(result).not.toHaveProperty('legacyCounty');
      expect(result).not.toHaveProperty('namesakes');
    },
  );

  it('leaves a Fairfield County outside Connecticut to TIGERweb', async () => {
    route(COUNTY_LAYER, likeClause('FAIRFIELD COUNTY', '39'), {
      features: [countyRow('Fairfield', '39', '045')],
    });

    const result = await resolve('Fairfield County, OH');

    expect(result).toEqual({
      name: 'Fairfield County',
      geographyType: 'county',
      stateFips: '39',
      countyFips: '045',
      fipsSummary: '045',
    });
    expect(whereClauses()).toEqual([likeClause('FAIRFIELD COUNTY', '39')]);
  });
});

describe('census_resolve_geography over the real GeographyService', () => {
  const COUNTIES = 'State_County/MapServer/1';

  beforeEach(() => {
    route(COUNTIES, "UPPER(NAME) LIKE '%KINGS%' AND STATE='36'", {
      features: [feature({ NAME: 'Kings County', BASENAME: 'Kings', STATE: '36', COUNTY: '047' })],
    });
    route(COUNTIES, "UPPER(NAME) LIKE '%QUEENS%' AND STATE='36'", {
      features: [
        feature({ NAME: 'Queens County', BASENAME: 'Queens', STATE: '36', COUNTY: '081' }),
      ],
    });
    route(COUNTIES, "UPPER(NAME) LIKE '%KINGS COUNTY%' AND STATE='36'", {
      features: [feature({ NAME: 'Kings County', BASENAME: 'Kings', STATE: '36', COUNTY: '047' })],
    });
    route(
      'Places_CouSub_ConCity_SubMCD/MapServer/4',
      "UPPER(NAME) LIKE '%BROOKLYN%' AND STATE='39'",
      {
        features: [
          feature({ NAME: 'Brooklyn city', BASENAME: 'Brooklyn', STATE: '39', PLACE: '09246' }),
        ],
      },
    );
  });

  it('discloses the borough mapping as a notice on both surfaces', async () => {
    const result = await runToolContract(censusResolveGeography, { name: 'Brooklyn, NY' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      name: 'Kings County',
      geography_type: 'county',
      state_fips: '36',
      county_fips: '047',
      fips_summary: '047',
      notice: '"Brooklyn" is the New York City borough coextensive with Kings County.',
    });
    const text = textOf(result);
    expect(text).toContain('## Resolved: Kings County');
    expect(text).toContain(
      '"Brooklyn" is the New York City borough coextensive with Kings County.',
    );
  });

  it.each([
    [{ name: 'Queens, NY' }, 'Queens County'],
    [{ name: 'Kings County, NY' }, 'Kings County'],
    [{ name: 'Brooklyn, OH' }, 'Brooklyn city'],
  ])('carries no notice for %j', async (args, resolved) => {
    const result = await runToolContract(censusResolveGeography, args);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ name: resolved });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(textOf(result)).not.toContain('borough');
  });

  it('returns the place-level miss with the county named, as an error on both surfaces', async () => {
    const result = await runToolContract(censusResolveGeography, {
      name: 'Brooklyn, NY',
      geography_type: 'place',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_match' } },
    });
    expect(textOf(result)).toContain('Kings County (county 047)');
  });

  it('names the economic place level for New York city on an economic-place borough miss', async () => {
    const result = await runToolContract(censusResolveGeography, {
      name: 'Brooklyn, NY',
      geography_type: 'economic place',
    });

    const hint = 'New York City as a whole is "New York, NY" at geography_type "economic place".';
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_match', recovery: { hint: expect.stringContaining(hint) } },
      },
    });
    expect(textOf(result)).toContain(hint);
    expect(textOf(result)).toContain('Kings County (county 047)');
  });

  it('misses "Bronx, NY" at the place level rather than answering with Bronxville', async () => {
    route('Places_CouSub_ConCity_SubMCD/MapServer/4', "UPPER(NAME) LIKE '%BRONX%' AND STATE='36'", {
      features: [
        feature({
          NAME: 'Bronxville village',
          BASENAME: 'Bronxville',
          STATE: '36',
          PLACE: '08532',
        }),
      ],
    });

    const result = await runToolContract(censusResolveGeography, {
      name: 'Bronx, NY',
      geography_type: 'place',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_match' } },
    });
    expect(textOf(result)).toContain('Bronx County (county 005)');
    expect(textOf(result)).not.toContain('08532');
  });

  /**
   * #62: the message says a name is missing, and the hint what to send. #144: a name with no letter
   * or digit — `%`, punctuation alone — is refused the same way, before any request.
   */
  it.each([
    ['', 'Place name is required.'],
    ['   ', 'Place name is required.'],
    ['%', 'Place name is required: the name given has no letter or digit.'],
    ['“—”', 'Place name is required: the name given has no letter or digit.'],
  ])('refuses %j as name_required on both surfaces, with no request', async (name, message) => {
    const result = await runToolContract(censusResolveGeography, { name });
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data: { recovery: { hint: string } } };
      }
    ).error;
    const hint =
      'Provide a city, county, state, or street address, such as "King County, WA" or "Washington".';

    expect(result.isError).toBe(true);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message,
      data: { reason: 'name_required', recovery: { hint } },
    });
    const text = textOf(result);
    expect(text).toContain(`Error: ${message}`);
    expect(text).toContain('reason name_required');
    expect(text).toContain(`Recovery: ${hint}`);
    expect(requestedUrls).toEqual([]);
  });
});

describe('census_resolve_geography over the real GeographyService — subdivisions and Connecticut counties', () => {
  const servePlymouth = () => {
    route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
      features: [countyRow('Plymouth', '25', '023')],
    });
    route(SUBDIVISION_LAYER, subdivisionClause('PLYMOUTH', '25'), {
      features: [subdivisionRow('Plymouth town', 'Plymouth', '25', '023', '54310')],
    });
  };

  it('returns a county subdivision with its code on both surfaces', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('CHERRY HILL', '34'), {
      features: [subdivisionRow('Cherry Hill township', 'Cherry Hill', '34', '007', '12280')],
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Cherry Hill, NJ' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      name: 'Cherry Hill township',
      geography_type: 'county subdivision',
      state_fips: '34',
      county_fips: '007',
      county_subdivision_fips: '12280',
      fips_summary: '12280',
    });
    const text = textOf(result);
    expect(text).toContain('**Type:** county subdivision');
    expect(text).toContain('**County subdivision FIPS:** `12280`');
    expect(text).toContain(
      '**County FIPS:** `007` — also use as `county_fips` in census_query_data for county subdivision queries',
    );
  });

  it('returns the full subdivision name and code on both surfaces', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('ELMWOOD UT'), {
      features: [subdivisionRow('Elmwood UT', 'Elmwood', '38', '033', '23860')],
    });
    const result = await runToolContract(censusResolveGeography, {
      name: 'Elmwood UT',
      geography_type: 'county subdivision',
    });
    expect(result.structuredContent).toMatchObject({
      name: 'Elmwood UT',
      state_fips: '38',
      county_fips: '033',
      county_subdivision_fips: '23860',
    });
    expect(textOf(result)).toContain('## Resolved: Elmwood UT');
    expect(textOf(result)).toContain('23860');
  });

  it('lists both counties for Grandview UT on both surfaces', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('GRANDVIEW UT'), {
      features: [
        subdivisionRow('Grandview UT', 'Grandview', '46', '015', '25300'),
        subdivisionRow('Grandview UT', 'Grandview', '46', '075', '25500'),
      ],
    });
    const result = await runToolContract(censusResolveGeography, {
      name: 'Grandview UT',
      geography_type: 'county subdivision',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'ambiguous_name',
          candidates: [{ countyFips: '015' }, { countyFips: '075' }],
        },
      },
    });
    expect(textOf(result)).toContain('015');
    expect(textOf(result)).toContain('075');
  });

  it('returns the first state in a spaced list on both surfaces', async () => {
    route(INCORPORATED_LAYER, likeClause('KANSAS CITY', '29'), {
      features: [placeRow('Kansas City city', 'Kansas City', '29', '38000')],
    });
    const result = await runToolContract(censusResolveGeography, { name: 'Kansas City, MO - KS' });
    expect(result.structuredContent).toMatchObject({ state_fips: '29', place_fips: '38000' });
    expect(textOf(result)).toContain('38000');
  });

  /** #132 */
  it('returns a county subdivision named with a leading number on both surfaces', async () => {
    route(SUBDIVISION_LAYER, subdivisionClause('15025 UT', '27'), {
      features: [subdivisionRow('15025 UT', '15025', '27', '061', '00097', 'F')],
    });

    const result = await runToolContract(censusResolveGeography, {
      name: '15025 UT, MN',
      geography_type: 'county subdivision',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      name: '15025 UT',
      geography_type: 'county subdivision',
      state_fips: '27',
      county_fips: '061',
      county_subdivision_fips: '00097',
      fips_summary: '00097',
    });
    const text = textOf(result);
    expect(text).toContain('## Resolved: 15025 UT');
    expect(text).toContain('**County subdivision FIPS:** `00097`');
  });

  /** #126 */
  it('returns the miss of a suffix that names no state, with its hint, on both surfaces', async () => {
    const result = await runToolContract(censusResolveGeography, { name: 'Vancouver, BC' });

    const message =
      'No place or county matched "Vancouver, BC": "BC" is not the postal code of a US state, DC, or territory.';
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        message,
        data: {
          reason: 'no_match',
          recovery: { hint: expect.stringContaining('replace the suffix') },
        },
      },
    });
    const { hint } = (
      result.structuredContent as { error: { data: { recovery: { hint: string } } } }
    ).error.data.recovery;
    expect(textOf(result)).toContain(message);
    expect(textOf(result)).toContain(hint);
  });

  it('names the town beside a county answer, as a notice on both surfaces', async () => {
    servePlymouth();

    const result = await runToolContract(censusResolveGeography, { name: 'Plymouth, MA' });

    const notice =
      'Plymouth town (county 023, county subdivision 54310) shares this name and has its own government: resolve it with geography_type "county subdivision".';
    expect(result.structuredContent).toEqual({
      name: 'Plymouth County',
      geography_type: 'county',
      state_fips: '25',
      county_fips: '023',
      fips_summary: '023',
      notice,
    });
    expect(textOf(result)).toContain(notice);
  });

  it('says on both surfaces when the subdivision check could not run', async () => {
    route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
      features: [countyRow('Plymouth', '25', '023')],
    });
    route(SUBDIVISION_LAYER, subdivisionClause('PLYMOUTH', '25'), {
      error: { message: 'Unable to complete operation.' },
    });

    const result = await runToolContract(censusResolveGeography, { name: 'Plymouth, MA' });

    const notice =
      'Whether a county subdivision with its own government shares this name could not be checked, because TIGERweb did not answer; geography_type "county subdivision" resolves one directly.';
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ fips_summary: '023', notice });
    expect(textOf(result)).toContain(notice);
  });

  it('discloses a pre-2022 Connecticut county as a notice on both surfaces', async () => {
    const result = await runToolContract(censusResolveGeography, { name: 'Fairfield County, CT' });

    const notice =
      "Fairfield County (county 001) is one of Connecticut's eight counties before 2022: vintages through 2021, the 2020 Census included, publish it, and vintages from 2022 publish the nine planning regions (counties 110–190) in its place. Three datasets differ: bps publishes it through 2022, and timeseries/bds and timeseries/qwi/sa use planning regions in every year.";
    expect(result.structuredContent).toEqual({
      name: 'Fairfield County',
      geography_type: 'county',
      state_fips: '09',
      county_fips: '001',
      fips_summary: '001',
      notice,
    });
    expect(textOf(result)).toContain(notice);
  });

  it('hands over the county subdivision an address sits in, on both surfaces', async () => {
    queue({
      result: {
        addressMatches: [
          {
            matchedAddress: '820 MERCER ST, CHERRY HILL, NJ, 08002',
            geographies: {
              'Census Tracts': [{ STATE: '34', COUNTY: '007', TRACT: '603301' }],
              'County Subdivisions': [
                { COUSUB: '12280', STATE: '34', COUNTY: '007', NAME: 'Cherry Hill township' },
              ],
            },
          },
        ],
      },
    });

    const result = await runToolContract(censusResolveGeography, {
      name: '820 Mercer St, Cherry Hill, NJ 08002',
    });

    expect(result.structuredContent).toEqual({
      name: '820 MERCER ST, CHERRY HILL, NJ, 08002',
      geography_type: 'tract',
      state_fips: '34',
      county_fips: '007',
      tract_fips: '603301',
      county_subdivision_fips: '12280',
      fips_summary: '603301',
      notice:
        'Tract 603301 is a 2020 census tract: ACS 5-year vintages from 2020 and the 2020 Census files publish it and its block groups, while earlier vintages publish earlier tracts — 2010 tracts, or 2000 tracts on acs/acs5 2009 and the 2000 dec/pl, dec/sf1 and dec/sf3 files — where this code can be missing.',
    });
    expect(textOf(result)).toContain(
      '**County subdivision FIPS:** `12280` — use as `geography_fips` at `geography_level` "county subdivision" in census_query_data, with the state and county',
    );
  });

  it("hands over an address's districts, ZCTA, metro area, and point, on both surfaces", async () => {
    queue({
      result: {
        addressMatches: [
          {
            matchedAddress: '200 W WASHINGTON ST, PHOENIX, AZ, 85003',
            coordinates: { x: -112.076397995695, y: 33.448302410199 },
            geographies: {
              'Census Tracts': [{ STATE: '04', COUNTY: '013', TRACT: '114100' }],
              'Census Block Groups': [{ STATE: '04', COUNTY: '013', TRACT: '114100', BLKGRP: '1' }],
              '119th Congressional Districts': [{ GEOID: '0403', STATE: '04', CDSESSN: '119' }],
              '2024 State Legislative Districts - Upper': [
                { GEOID: '04011', STATE: '04', LSY: '2024' },
              ],
              '2024 State Legislative Districts - Lower': [
                { GEOID: '04011', STATE: '04', LSY: '2024' },
              ],
              'Elementary School Districts': [{ GEOID: '0406300', STATE: '04' }],
              'Secondary School Districts': [{ GEOID: '0406330', STATE: '04' }],
              '2020 Census ZIP Code Tabulation Areas': [{ GEOID: '85003' }],
              'Metropolitan Statistical Areas': [{ GEOID: '38060' }],
            },
          },
        ],
      },
    });

    const result = await runToolContract(censusResolveGeography, {
      name: '200 W Washington St, Phoenix, AZ 85003',
    });

    expect(result.structuredContent).toMatchObject({
      geography_type: 'tract',
      fips_summary: '114100',
      block_group_fips: '1',
      congressional_district_fips: '03',
      congress: 119,
      state_legislative_district_upper_fips: '011',
      state_legislative_district_lower_fips: '011',
      legislative_district_year: 2024,
      school_district_elementary_fips: '06300',
      school_district_secondary_fips: '06330',
      zcta_fips: '85003',
      cbsa_fips: '38060',
      latitude: 33.448302410199,
      longitude: -112.076397995695,
    });
    expect(result.structuredContent).not.toHaveProperty('school_district_unified_fips');
    const text = textOf(result);
    expect(text).toContain('**Congressional district FIPS:** `03` (119th Congress)');
    expect(text).toContain('**School district (elementary) FIPS:** `06300`');
    expect(text).toContain('**School district (secondary) FIPS:** `06330`');
    expect(text).not.toContain('School district (unified)');
    expect(text).toContain(
      '**Coordinates:** latitude `33.448302410199`, longitude `-112.076397995695`',
    );
  });
});

describe('GeographyService — an upstream that fails every attempt is resolution_unavailable', () => {
  const TIGERWEB_HOST = 'tigerweb.geo.census.gov';
  const GEOCODER_HOST = 'geocoding.geo.census.gov';

  /** A request the upstream accepts and never answers; it settles only when its signal aborts. */
  const hang = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      if (init?.signal?.aborted) reject(init.signal.reason);
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });

  type Failure =
    | '400'
    | '403'
    | '404'
    | '429'
    | '500'
    | '503'
    | '504'
    | 'network error'
    | 'timeout'
    | 'an HTML page'
    | 'a body that is not JSON'
    | 'a missing feature list'
    | 'a malformed feature list'
    | 'an ArcGIS error';
  const fail = (failure: Failure, init?: RequestInit): Promise<Response> => {
    switch (failure) {
      case '400':
      case '403':
      case '404':
      case '429':
      case '500':
      case '503':
      case '504':
        return Promise.resolve(
          new Response('<html><body>Upstream failure</body></html>', {
            status: Number(failure),
            headers: { 'content-type': 'text/html' },
          }),
        );
      case 'network error':
        return Promise.reject(new TypeError('fetch failed'));
      case 'timeout':
        return hang(init);
      // A proxy or gateway page in place of the JSON asked for, with a 200.
      case 'an HTML page':
        return Promise.resolve(
          new Response('<!DOCTYPE html><html><body>Service unavailable</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        );
      case 'a body that is not JSON':
        return Promise.resolve(
          new Response('Service temporarily unavailable', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        );
      case 'a missing feature list':
        return Promise.resolve(Response.json({}));
      case 'a malformed feature list':
        return Promise.resolve(Response.json({ features: null }));
      // ArcGIS answers a query it cannot run with a 200 carrying an error in place of features.
      case 'an ArcGIS error':
        return Promise.resolve(
          Response.json({ error: { code: 400, message: 'Unable to complete operation.' } }),
        );
    }
  };

  /** Fail every request `matches` selects; answer the rest from the suite's routes. */
  const failWhere = (matches: (url: string) => boolean, failure: Failure) => {
    const fetchStub = vi.mocked(globalThis.fetch);
    const answer = fetchStub.getMockImplementation();
    fetchStub.mockImplementation((url, init) => {
      if (!matches(String(url))) return answer!(url, init);
      requestedUrls.push(String(url));
      return fail(failure, init);
    });
  };

  /** Fail every request to `host`; answer the rest from the suite's routes. */
  const failHost = (host: string, failure: Failure) =>
    failWhere((url) => new URL(url).hostname === host, failure);

  /** How many times each distinct URL at `host` was requested — a place name asks two layers. */
  const attemptsAt = (host: string) => {
    const counts = new Map<string, number>();
    for (const url of requestedUrls.filter((u) => new URL(u).hostname === host)) {
      counts.set(url, (counts.get(url) ?? 0) + 1);
    }
    return [...new Set(counts.values())];
  };

  /** Run with retry backoffs and per-attempt timeouts on fake timers, past every one of them. */
  const settle = async <T>(pending: Promise<T>) => {
    const outcome = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(300_000);
    return outcome;
  };

  beforeEach(() => {
    // Date moves with the timers: a resolution's upstream budget is measured against it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const cases = [
    ['TIGERweb', TIGERWEB_HOST, 'Seattle, WA'],
    ['the Census Geocoder', GEOCODER_HOST, '400 Broad St, Seattle, WA 98109'],
  ] as const;
  const failures: Failure[] = ['500', '503', 'network error', 'timeout'];

  it.each(
    cases.flatMap(([source, host, name]) =>
      failures.map((failure) => [source, failure, host, name] as const),
    ),
  )(
    '%s failing with a %s on every attempt carries the declared reason and its recovery',
    async (_source, failure, host, name) => {
      failHost(host, failure);

      const outcome = await settle(resolve(name));

      expect(outcome).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'resolution_unavailable',
            retryable: true,
            recovery: { hint: expect.stringMatching(/^Retry the request/) },
          },
        },
      });
      /**
       * Every request gets one attempt and three retries, except a hung Census Geocoder: its fourth
       * 15-second attempt cannot start inside the call's 50-second budget.
       */
      expect(attemptsAt(host)).toEqual([host === GEOCODER_HOST && failure === 'timeout' ? 3 : 4]);
    },
  );

  /** A street address the geocoder locates, and the geocoder's answer for it. */
  const ADDRESS = '400 Broad St, Seattle, WA 98109';
  const ADDRESS_LOCATED = {
    result: {
      addressMatches: [
        {
          matchedAddress: '400 BROAD ST, SEATTLE, WA, 98109',
          geographies: { 'Census Tracts': [{ STATE: '53', COUNTY: '033', TRACT: '007101' }] },
        },
      ],
    },
  };

  /**
   * #132: the lookup by name an explicit level adds for a name that starts with a number is one
   * attempt, and its failure leaves a street address to the geocoder — the answer the call gave
   * before the lookup existed.
   */
  describe('the lookup by name an explicit level adds before the geocoder', () => {
    it('propagates cancellation during a whole-name retry without geocoding', async () => {
      const controller = new AbortController();
      vi.mocked(globalThis.fetch).mockImplementation((url, init) => {
        requestedUrls.push(String(url));
        if (requestedUrls.length === 1) return Promise.resolve(Response.json({ features: [] }));
        controller.abort();
        return hang(init);
      });
      const outcome = await settle(
        getGeographyService().resolveGeography(
          { name: '15025 UT', geographyType: 'county subdivision' },
          createMockContext({ signal: controller.signal }),
        ),
      );
      expect(outcome).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
      expect(whereClauses()).toEqual([
        subdivisionClause('15025', '49'),
        subdivisionClause('15025 UT'),
      ]);
    });

    /** A refusal (a 4xx other than 408, 425, and 429) answers a retry the same way. */
    it.each([
      ['500', true],
      ['503', true],
      ['404', false],
      ['403', false],
      ['network error', true],
      ['timeout', true],
      ['an HTML page', true],
      ['a body that is not JSON', true],
    ] as const)(
      'falls through to the geocoder after one attempt when TIGERweb fails with a %s, and says whether a retry can check the name',
      async (failure, retryable) => {
        route('', '', ADDRESS_LOCATED);
        failHost(TIGERWEB_HOST, failure);

        const outcome = await settle(resolve(ADDRESS, 'county'));

        expect(outcome).toMatchObject({
          value: {
            geographyType: 'tract',
            tractFips: '007101',
            nameLookupUnavailable: { level: 'county', retryable },
          },
        });
        expect(attemptsAt(TIGERWEB_HOST)).toEqual([1]);
        expect(attemptsAt(GEOCODER_HOST)).toEqual([1]);
      },
    );

    it('keeps the TIGERweb failure when the geocoder matches no address either', async () => {
      route('', '', { result: { addressMatches: [] } });
      failHost(TIGERWEB_HOST, '503');

      const outcome = await settle(resolve('15025 UT, MN', 'county subdivision'));

      expect(outcome).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'TIGERweb answered HTTP 503.',
          data: {
            reason: 'resolution_unavailable',
            status: 503,
            retryable: true,
            recovery: { hint: expect.stringMatching(/^Retry the request/) },
          },
        },
      });
      expect(attemptsAt(TIGERWEB_HOST)).toEqual([1]);
      expect(attemptsAt(GEOCODER_HOST)).toEqual([1]);
    });

    it('leaves retryability unknown when the name lookup has no feature list', async () => {
      route('', '', ADDRESS_LOCATED);
      failHost(TIGERWEB_HOST, 'a missing feature list');
      const result = await runToolContract(censusResolveGeography, {
        name: ADDRESS,
        geography_type: 'county',
      });
      const notice = readNotice(result);
      expect(result.structuredContent).toMatchObject({ notice, tract_fips: '007101' });
      expect(notice).toContain('feature list');
      expect(notice).toContain('street address');
      expect(notice).not.toMatch(/refused|retrying checks/);
    });

    it('keeps every retry when county_fips leaves no geocoder to fall through to', async () => {
      failHost(TIGERWEB_HOST, '503');

      const outcome = await settle(resolve('15025 UT, MN', 'county subdivision', '061'));

      expect(outcome).toMatchObject({
        error: { data: { reason: 'resolution_unavailable', retryAttempts: 4 } },
      });
      expect(attemptsAt(TIGERWEB_HOST)).toEqual([4]);
      expect(attemptsAt(GEOCODER_HOST)).toEqual([]);
    });

    it('keeps a cancellation during the lookup a cancellation, with no geocoder request', async () => {
      const controller = new AbortController();
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        if (new URL(String(url)).hostname !== TIGERWEB_HOST) return answer!(url, init);
        requestedUrls.push(String(url));
        controller.abort();
        return hang(init);
      });

      const outcome = await settle(
        getGeographyService().resolveGeography(
          { name: ADDRESS, geographyType: 'county' },
          createMockContext({ signal: controller.signal }),
        ),
      );

      expect(outcome).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
      expect(attemptsAt(TIGERWEB_HOST)).toEqual([1]);
      expect(attemptsAt(GEOCODER_HOST)).toEqual([]);
    });

    /**
     * 6.4: the fallback is disclosed on both client surfaces, ahead of the result's other notes.
     * Only a transient failure promises that a retry checks the name; a refusal would answer the
     * retry the same way.
     */
    it.each([
      [
        '503',
        "The county lookup of the name as given could not reach TIGERweb, so this is the Census Geocoder's match of the name read as a street address; retrying checks the name at the county level.",
      ],
      [
        '404',
        "TIGERweb refused the county lookup of the name as given, so this is the Census Geocoder's match of the name read as a street address; the name was not checked at the county level.",
      ],
    ] as const)(
      'discloses the fallback after a TIGERweb %s as a notice on both surfaces',
      async (failure, fallback) => {
        route('', '', ADDRESS_LOCATED);
        failHost(TIGERWEB_HOST, failure);

        const outcome = await settle(
          runToolContract(censusResolveGeography, { name: ADDRESS, geography_type: 'county' }),
        );

        const result = (
          outcome as {
            value: {
              isError?: boolean;
              structuredContent: { notice?: string };
              content: Array<{ text?: string }>;
            };
          }
        ).value;
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ tract_fips: '007101' });
        expect(result.structuredContent.notice?.startsWith(`${fallback} Tract 007101`)).toBe(true);
        expect(result.content.map((c) => c.text ?? '').join('\n')).toContain(fallback);
      },
    );

    it('adds no fallback notice when TIGERweb answers the lookup and the geocoder resolves the address', async () => {
      route('', '', ADDRESS_LOCATED);

      const outcome = await settle(
        runToolContract(censusResolveGeography, { name: ADDRESS, geography_type: 'county' }),
      );

      const result = (
        outcome as {
          value: { structuredContent: { notice?: string }; content: Array<{ text?: string }> };
        }
      ).value;
      expect(result.structuredContent).toMatchObject({ tract_fips: '007101' });
      expect(result.structuredContent.notice).toMatch(/^Tract 007101 is a 2020 census tract/);
      expect(result.content.map((c) => c.text ?? '').join('\n')).not.toContain('TIGERweb');
    });
  });

  /**
   * #153: rows that hold the name only inside a word ("Kalb" in "DeKalb city") answer only after the
   * respellings find no row the name starts a word of, so every request those respellings add fails
   * into the answer the rows give — never into an error the name as typed did not meet.
   */
  describe('the respellings tried past rows that hold the name inside a word', () => {
    const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
    const COUNTIES = 'State_County/MapServer/1';
    const ECON_INCORPORATED = 'Econ/EconPlaces/MapServer/2';
    const DEKALB = {
      name: 'DeKalb city',
      geographyType: 'place',
      stateFips: '17',
      placeFips: '19161',
      fipsSummary: '19161',
    };
    /** The WHERE body of the wildcard respelling "Kalb" is retried in. */
    const RESPELLING = '%K_LB%';

    beforeEach(() => {
      table(INCORPORATED, { NAME: 'DeKalb city', BASENAME: 'DeKalb', STATE: '17', PLACE: '19161' });
      table(COUNTIES, { NAME: 'DeKalb County', BASENAME: 'DeKalb', STATE: '17', COUNTY: '037' });
    });

    const isRespelling = (url: string, respelling: string) =>
      (new URL(url).searchParams.get('where') ?? '').includes(respelling);

    /** Fail every request of the respelling with `failure`; answer every other from the tables. */
    const failRespelling = (failure: Failure, respelling = RESPELLING) =>
      failWhere((url) => isRespelling(url, respelling), failure);
    const respellingRequests = (respelling = RESPELLING) =>
      requestedUrls.filter((url) => isRespelling(url, respelling)).length;

    it('says how much of the name a completed mid-word search matched, not that it was incomplete', async () => {
      const result = await runToolContract(censusResolveGeography, { name: 'Kalb, IL' });
      expect(result.structuredContent).toMatchObject({
        name: 'DeKalb city',
        place_fips: '19161',
        notice:
          '"Kalb" matches only part of the name DeKalb city. Confirm this is the place you meant.',
      });
      expect(respellingRequests()).toBeGreaterThan(0);
    });

    it('keeps searching after a missing feature list and lets a better spelling win', async () => {
      table(
        INCORPORATED,
        { NAME: 'New Haven city', BASENAME: 'New Haven', STATE: '09', PLACE: '52000' },
        { NAME: 'West Haven city', BASENAME: 'West Haven', STATE: '09', PLACE: '82800' },
      );
      failRespelling('a missing feature list', 'WEST HAVEN');
      const result = await resolve('W Haven, CT', 'place');
      expect(respellingRequests('WEST HAVEN')).toBeGreaterThan(0);
      expect(result.placeFips).toBe('82800');
      expect(result).not.toHaveProperty('respellingUnavailable');
    });

    it('reports an incomplete lookup when no spelling found an answer', async () => {
      failRespelling('a missing feature list', 'MISSINGTOWN');
      expect(await settle(resolve('Missingtown, IL', 'place'))).toMatchObject({
        error: { data: { reason: 'resolution_unavailable' } },
      });
    });

    it('keeps a winning whole name free of warnings from a failed state respelling', async () => {
      table(
        INCORPORATED,
        { NAME: 'DeKalb city', BASENAME: 'DeKalb', STATE: '30', PLACE: '10000' },
        { NAME: 'Kalb Mont city', BASENAME: 'Kalb Mont', STATE: '51', PLACE: '20000' },
      );
      failRespelling('403');
      const result = await runToolContract(censusResolveGeography, { name: 'Kalb Mont.' });
      expect(result.structuredContent).toMatchObject({
        name: 'Kalb Mont city',
        place_fips: '20000',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(respellingRequests()).toBeGreaterThan(0);
    });

    it('warns on both surfaces when the expansion of W Hartford fails', async () => {
      table('Places_CouSub_ConCity_SubMCD/MapServer/5', {
        NAME: 'New Hartford Center CDP',
        BASENAME: 'New Hartford Center',
        STATE: '09',
        PLACE: '51420',
      });
      failRespelling('503', 'WEST HARTFORD');
      const outcome = await settle(
        runToolContract(censusResolveGeography, { name: 'W Hartford, CT' }),
      );
      if ('error' in outcome) throw outcome.error;
      const result = outcome.value;
      expect(result.structuredContent).toMatchObject({
        name: 'New Hartford Center CDP',
        state_fips: '09',
        place_fips: '51420',
        notice: expect.stringContaining('inside a word'),
      });
      expect(result.structuredContent).toMatchObject({ notice: readNotice(result) });
      expect(readNotice(result)).toContain('Retry');
    });

    it('keeps the warning when the whole name finds nothing', async () => {
      failRespelling('403');
      expect(await settle(resolve('Kalb Ill.'))).toEqual({
        value: { ...DEKALB, respellingUnavailable: 'refused' },
      });
    });

    // A search that finished would end both in no_match, which one that failed cannot claim.
    it('leaves a name with no state its answer when a respelling fails, not a no_match', async () => {
      table(INCORPORATED, { NAME: 'Onycha town', BASENAME: 'Onycha', STATE: '01', PLACE: '57024' });
      table(
        COUNTIES,
        { NAME: 'Tuscola County', BASENAME: 'Tuscola', STATE: '26', COUNTY: '157' },
        { NAME: 'Osceola County', BASENAME: 'Osceola', STATE: '12', COUNTY: '097' },
      );

      failRespelling('403', '%_YC%');
      expect(await settle(resolve('NYC'))).toEqual({
        value: {
          name: 'Onycha town',
          geographyType: 'place',
          stateFips: '01',
          placeFips: '57024',
          fipsSummary: '57024',
          respellingUnavailable: 'refused',
        },
      });

      failRespelling('403', '%L__C___TY%');
      expect(await settle(resolve('LA County'))).toMatchObject({
        error: { data: { reason: 'ambiguous_name' } },
      });
    });

    it('fails a name ending in "County" when its respelling at the county level does', async () => {
      failRespelling('403', '%M_C___B_BB_C___TY%');
      expect(await settle(resolve('Macon-Bibb County, GA'))).toMatchObject({
        error: { data: { reason: 'resolution_unavailable' } },
      });
    });

    it('distinguishes a missing code on the respelled row from a refusal', async () => {
      table(
        INCORPORATED,
        { NAME: 'New Haven city', BASENAME: 'New Haven', STATE: '09', PLACE: '52000' },
        { NAME: 'West Haven city', BASENAME: 'West Haven', STATE: '09' },
      );
      expect(await settle(resolve('W Haven, CT', 'place'))).toMatchObject({
        value: { placeFips: '52000', respellingUnavailable: 'incomplete' },
      });
    });

    it.each([
      ['400', 'refused'],
      ['403', 'refused'],
      ['404', 'refused'],
      ['429', 'transient'],
      ['500', 'transient'],
      ['503', 'transient'],
      ['504', 'transient'],
      ['network error', 'transient'],
      ['timeout', 'transient'],
      ['an HTML page', 'unknown'],
      ['a body that is not JSON', 'unknown'],
      ['a missing feature list', 'unknown'],
      ['a malformed feature list', 'unknown'],
      ['an ArcGIS error', 'unknown'],
    ] as const)(
      'answers with those rows when the respelling meets %s',
      async (failure, respellingUnavailable) => {
        failRespelling(failure);

        const outcome = await settle(resolve('Kalb, IL'));

        expect(outcome).toEqual({ value: { ...DEKALB, respellingUnavailable } });
        expect(respellingRequests()).toBeGreaterThan(0);
      },
    );

    it('answers with those rows when the budget is spent before the respelling starts', async () => {
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        // The name as typed is answered at the county level just as the budget runs out.
        if (String(url).includes(COUNTIES)) vi.setSystemTime(Date.now() + 50_000);
        return answer!(url, init);
      });

      const outcome = await settle(resolve('Kalb, IL'));

      expect(outcome).toEqual({ value: { ...DEKALB, respellingUnavailable: 'deadline' } });
      expect(respellingRequests()).toBe(0);
    });

    it('answers with those rows when the budget runs out partway through the respelling', async () => {
      /**
       * Each lookup of the name as typed answers on its second attempt, about 11 s, so the
       * respelling starts near 22 s and is still retrying a hung TIGERweb when the budget ends.
       */
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      const attempts = new Map<string, number>();
      fetchStub.mockImplementation((url, init) => {
        const attempt = (attempts.get(String(url)) ?? 0) + 1;
        attempts.set(String(url), attempt);
        if (!isRespelling(String(url), RESPELLING) && attempt > 1) return answer!(url, init);
        requestedUrls.push(String(url));
        return hang(init);
      });
      const startedAt = Date.now();
      let settledAt = Number.NaN;

      const outcome = await settle(
        resolve('Kalb, IL').finally(() => {
          settledAt = Date.now();
        }),
      );

      expect(outcome).toEqual({ value: { ...DEKALB, respellingUnavailable: 'deadline' } });
      expect(respellingRequests()).toBeGreaterThan(0);
      expect(settledAt - startedAt).toBeLessThanOrEqual(50_000);
      expect(settledAt - startedAt).toBeGreaterThan(40_000);
    });

    it('keeps a cancellation during the respelling a cancellation', async () => {
      const controller = new AbortController();
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        if (!isRespelling(String(url), RESPELLING)) return answer!(url, init);
        requestedUrls.push(String(url));
        controller.abort();
        return hang(init);
      });

      const outcome = await settle(
        getGeographyService().resolveGeography(
          { name: 'Kalb, IL' },
          createMockContext({ signal: controller.signal }),
        ),
      );

      expect(outcome).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
      expect(respellingRequests()).toBeGreaterThan(0);
    });

    it('keeps an ambiguous_name list of those rows when the respelling fails', async () => {
      table(
        INCORPORATED,
        { NAME: "Morgan's Point city", BASENAME: "Morgan's Point", STATE: '48', PLACE: '49488' },
        { NAME: 'Wills Point city', BASENAME: 'Wills Point', STATE: '48', PLACE: '79072' },
      );
      failRespelling('503', 'SOUTH POINT');

      const outcome = await settle(resolve('S Point, TX'));

      expect(outcome).toMatchObject({
        error: {
          data: {
            reason: 'ambiguous_name',
            candidates: [
              expect.objectContaining({ name: "Morgan's Point city" }),
              expect.objectContaining({ name: 'Wills Point city' }),
            ],
          },
        },
      });
      expect(respellingRequests('SOUTH POINT')).toBeGreaterThan(0);
    });

    describe('at the economic place level, whose answer takes a county test', () => {
      const BOUNDARY = 'tigerWMS_ACS2022/MapServer/24';
      const COUNTIES_2022 = 'tigerWMS_ACS2022/MapServer/78';
      const polygon = {
        spatialReference: { wkid: 102100 },
        features: [
          {
            attributes: { PLACE: '19161' },
            geometry: {
              rings: [
                [
                  [0, 0],
                  [0, 1],
                  [1, 0],
                  [0, 0],
                ],
              ],
            },
          },
        ],
      };

      beforeEach(() => {
        table(ECON_INCORPORATED, {
          NAME: 'DeKalb city',
          BASENAME: 'DeKalb',
          STATE: '17',
          PLACE: '19161',
        });
      });

      /**
       * Answer the 2022 boundary and county intersection as `county` says, hang every request of
       * the respelling, and answer the rest from the tables on their second attempt.
       */
      const stub = (county: () => Promise<Response>) => {
        const fetchStub = vi.mocked(globalThis.fetch);
        const answer = fetchStub.getMockImplementation();
        const attempts = new Map<string, number>();
        fetchStub.mockImplementation((url, init) => {
          const href = String(url);
          if (href.includes(BOUNDARY)) {
            requestedUrls.push(href);
            return Promise.resolve(Response.json(polygon));
          }
          if (href.includes(COUNTIES_2022)) {
            requestedUrls.push(href);
            return county();
          }
          const attempt = (attempts.get(href) ?? 0) + 1;
          attempts.set(href, attempt);
          if (!isRespelling(href, RESPELLING) && attempt > 1) return answer!(url, init);
          requestedUrls.push(href);
          return hang(init);
        });
      };

      it('tests the county before the respelling, so the budget running out leaves the answer', async () => {
        stub(() =>
          Promise.resolve(Response.json({ features: [{ attributes: { COUNTY: '037' } }] })),
        );

        const outcome = await settle(resolve('Kalb, IL', 'economic place'));

        expect(outcome).toEqual({
          value: {
            name: 'DeKalb city',
            geographyType: 'economic place',
            stateFips: '17',
            placeFips: '19161',
            fipsSummary: '03719161',
            respellingUnavailable: 'deadline',
          },
        });
        const firstRespelling = requestedUrls.findIndex((url) => isRespelling(url, RESPELLING));
        const countyTest = requestedUrls.findIndex((url) => url.includes(COUNTIES_2022));
        expect(firstRespelling).toBeGreaterThan(countyTest);
        expect(countyTest).toBeGreaterThan(-1);
      });

      it('fails as the name as typed would have when its own county test fails', async () => {
        stub(() => Promise.resolve(new Response('<html>Upstream failure</html>', { status: 503 })));

        const outcome = await settle(resolve('Kalb, IL', 'economic place'));

        expect(outcome).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            message: 'TIGERweb answered HTTP 503 on all 4 attempts.',
            data: { reason: 'resolution_unavailable', status: 503 },
          },
        });
        expect(respellingRequests()).toBeGreaterThan(0);
      });
    });
  });

  /**
   * #152: a state read only from an AP abbreviation's period, with no comma, gives way to the name
   * read whole when its lookup ends in no row the name starts a word of. A request of that reading
   * that fails leaves the call `resolution_unavailable`, as the whole name was the call's only
   * reading before, never with the rows the state holds the name inside.
   */
  describe('the whole-name reading tried after a state read only from a period', () => {
    const CDPS = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
    const SUBDIVISIONS = 'Places_CouSub_ConCity_SubMCD/MapServer/1';

    beforeEach(() => {
      table(
        CDPS,
        { NAME: 'Lee Mont CDP', BASENAME: 'Lee Mont', STATE: '51', PLACE: '44952' },
        { NAME: 'Arlee CDP', BASENAME: 'Arlee', STATE: '30', PLACE: '02575' },
        { NAME: 'Sand Coulee CDP', BASENAME: 'Sand Coulee', STATE: '30', PLACE: '65425' },
      );
      table(SUBDIVISIONS, {
        NAME: 'Maybell-Powder Wash CCD',
        BASENAME: 'Maybell-Powder Wash',
        STATE: '08',
        COUNTY: '081',
        COUSUB: '92432',
        FUNCSTAT: 'S',
      });
    });

    /**
     * Each name and its level. The state each one names holds it only inside a word ("Lee Mont.":
     * Arlee CDP, Sand Coulee CDP) or not at all ("Maybell-Powder Wash."), so the whole name is read.
     */
    const MARKED_NAMES = [
      ['Lee Mont.', undefined],
      ['Maybell-Powder Wash.', 'county subdivision'],
    ] as const;

    /** A request of the whole-name reading — the only lookups that carry no state. */
    const isWholeName = (url: string) => {
      const where = new URL(url).searchParams.get('where');
      return where !== null && !where.includes('STATE=');
    };
    const wholeNameRequests = () => requestedUrls.filter(isWholeName).length;

    const failWholeName = (failure: Failure) => failWhere(isWholeName, failure);

    const failures = ['404', '429', '503', 'timeout', 'a body that is not JSON'] as const;

    /**
     * The state's outcome holds the name only inside a word, or not at all, so it never answers for
     * a whole-name reading that could not run: the call fails as `resolution_unavailable`, as it did
     * when the name read whole was its only reading.
     */
    const UNAVAILABLE = { error: { data: { reason: 'resolution_unavailable' } } } as const;

    it.each(
      MARKED_NAMES.flatMap(([name, type]) =>
        failures.map((failure) => [name, failure, type] as const),
      ),
    )(
      'fails %j as resolution_unavailable when the whole name fails with %s',
      async (name, failure, type) => {
        failWholeName(failure);

        expect(await settle(resolve(name, type))).toMatchObject(UNAVAILABLE);
        expect(wholeNameRequests()).toBeGreaterThan(0);
      },
    );

    it.each(MARKED_NAMES)(
      'fails %j as resolution_unavailable inside the call budget when every request of the whole name hangs',
      async (name, type) => {
        failWholeName('timeout');
        const startedAt = Date.now();
        let settledAt = Number.NaN;

        const result = await settle(
          resolve(name, type).finally(() => {
            settledAt = Date.now();
          }),
        );

        expect(result).toMatchObject(UNAVAILABLE);
        expect(settledAt - startedAt).toBeLessThanOrEqual(50_000);
        expect(settledAt - startedAt).toBeGreaterThan(40_000);
      },
    );

    it.each(MARKED_NAMES)(
      'fails %j as resolution_unavailable when the budget is spent before the whole name is read',
      async (name, type) => {
        // A first run counts the state's requests, which all come before the whole name's.
        await settle(resolve(name, type));
        const stateRequests = requestedUrls.filter((url) => !isWholeName(url)).length;
        expect(wholeNameRequests()).toBeGreaterThan(0);
        requestedUrls = [];

        const fetchStub = vi.mocked(globalThis.fetch);
        const answer = fetchStub.getMockImplementation();
        let calls = 0;
        fetchStub.mockImplementation((url, init) => {
          // The state's last request is answered just as the budget runs out.
          calls += 1;
          if (calls === stateRequests) vi.setSystemTime(Date.now() + 50_000);
          return answer!(url, init);
        });

        expect(await settle(resolve(name, type))).toMatchObject(UNAVAILABLE);
        expect(requestedUrls).toHaveLength(stateRequests);
        expect(wholeNameRequests()).toBe(0);
      },
    );

    /**
     * The state's lookup is the reading the period adds: the name read whole is the reading made
     * before AP abbreviations were, so a state's lookup that fails gives way to it rather than
     * failing a name the whole reading answers.
     */
    const isStateScoped = (url: string) =>
      new URL(url).searchParams.get('where')?.includes('STATE=') ?? false;

    it.each([
      ['Lee Mont.', undefined, { geographyType: 'place', stateFips: '51', placeFips: '44952' }],
      [
        'Maybell-Powder Wash.',
        'county subdivision',
        { geographyType: 'county subdivision', stateFips: '08', countySubdivisionFips: '92432' },
      ],
    ] as const)(
      'answers %j with the name read whole when the state lookup fails',
      async (name, type, answer) => {
        failWhere(isStateScoped, '503');

        expect(await settle(resolve(name, type))).toMatchObject({ value: answer });
        expect(wholeNameRequests()).toBeGreaterThan(0);
      },
    );

    it('keeps the state lookup failure when the name read whole finds nothing', async () => {
      failWhere(isStateScoped, '503');

      expect(await settle(resolve('Nowhere Wash.'))).toMatchObject({
        error: { data: { reason: 'resolution_unavailable', status: 503 } },
      });
      expect(wholeNameRequests()).toBeGreaterThan(0);
    });

    it.each(MARKED_NAMES)(
      'keeps a cancellation during the whole-name reading of %j a cancellation',
      async (name, type) => {
        const controller = new AbortController();
        const fetchStub = vi.mocked(globalThis.fetch);
        const answer = fetchStub.getMockImplementation();
        fetchStub.mockImplementation((url, init) => {
          if (!isWholeName(String(url))) return answer!(url, init);
          requestedUrls.push(String(url));
          controller.abort();
          return hang(init);
        });

        const outcome = await settle(
          getGeographyService().resolveGeography(
            { name, ...(type && { geographyType: type }) },
            createMockContext({ signal: controller.signal }),
          ),
        );

        expect(outcome).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
        expect(wholeNameRequests()).toBeGreaterThan(0);
      },
    );
  });

  it('names the upstream status as a field, never the upstream body', async () => {
    failHost(TIGERWEB_HOST, '503');

    const outcome = await settle(resolve('Seattle, WA'));

    const error = (outcome as { error: { message: string; data: Record<string, unknown> } }).error;
    expect(error.data).toMatchObject({ status: 503, retryAttempts: 4 });
    expect(error.message).toBe('TIGERweb answered HTTP 503 on all 4 attempts.');
    expect(JSON.stringify(error.data)).not.toContain('Upstream failure');
  });

  it.each([
    ['network error', 'TIGERweb could not be reached on all 4 attempts.'],
    ['timeout', 'TIGERweb did not answer within 10 s on all 4 attempts.'],
  ] as const)('says what a TIGERweb %s on every attempt was', async (failure, message) => {
    failHost(TIGERWEB_HOST, failure);

    const outcome = await settle(resolve('Seattle, WA'));

    expect(outcome).toMatchObject({ error: { message, data: { retryAttempts: 4 } } });
  });

  /** A 4xx refuses the request as sent, which a retry only repeats. */
  it.each([
    ['TIGERweb', '404', TIGERWEB_HOST, 'Seattle, WA', 'TIGERweb answered HTTP 404.'],
    [
      'the Census Geocoder',
      '403',
      GEOCODER_HOST,
      '400 Broad St, Seattle, WA 98109',
      'The Census Geocoder answered HTTP 403.',
    ],
  ] as const)(
    '%s refusing a request with a %s is neither retried nor retryable',
    async (_source, failure, host, name, message) => {
      failHost(host, failure);

      const outcome = await settle(resolve(name));

      expect(outcome).toMatchObject({
        error: {
          message,
          data: {
            reason: 'resolution_unavailable',
            status: Number(failure),
            retryable: false,
            recovery: {
              hint: 'The request was refused rather than failing transiently, so retrying it unchanged gets the same status. Resolve the geography by another name or level, or pass FIPS codes already in hand straight to the data tools.',
            },
          },
        },
      });
      expect(attemptsAt(host)).toEqual([1]);
    },
  );

  it('keeps a TIGERweb 429 transient: retried, and retryable once its attempts run out', async () => {
    failHost(TIGERWEB_HOST, '429');

    const outcome = await settle(resolve('Seattle, WA'));

    expect(outcome).toMatchObject({
      error: {
        message: 'TIGERweb answered HTTP 429 on all 4 attempts.',
        data: {
          reason: 'resolution_unavailable',
          status: 429,
          retryable: true,
          recovery: {
            hint: 'Retry the request; if it keeps failing, TIGERweb is temporarily unavailable.',
          },
        },
      },
    });
    expect(attemptsAt(TIGERWEB_HOST)).toEqual([4]);
  });

  /** Answer every request to `host` with `status` and a Retry-After of `wait`, and `body`. */
  const answerWithWait = (host: string, status: number, wait: string, body: string) => {
    const fetchStub = vi.mocked(globalThis.fetch);
    const answer = fetchStub.getMockImplementation();
    fetchStub.mockImplementation((url, init) => {
      if (new URL(String(url)).hostname !== host) return answer!(url, init);
      requestedUrls.push(String(url));
      return Promise.resolve(
        new Response(body, {
          status,
          headers: { 'content-type': 'text/html', 'retry-after': wait },
        }),
      );
    });
  };

  /**
   * The wait an upstream asks for in its Retry-After reaches the caller as `data.retryAfter` and the
   * `retry after` term, whether the retry loop failed fast on a wait past its cap or honored a short
   * one on every attempt.
   */
  it.each([
    ['TIGERweb', 429, '120', TIGERWEB_HOST, 'Seattle, WA', 'TIGERweb answered HTTP 429.', 1],
    [
      'TIGERweb',
      503,
      '2',
      TIGERWEB_HOST,
      'Seattle, WA',
      'TIGERweb answered HTTP 503 on all 4 attempts.',
      4,
    ],
    [
      'the Census Geocoder',
      503,
      '120',
      GEOCODER_HOST,
      '400 Broad St, Seattle, WA 98109',
      'The Census Geocoder answered HTTP 503.',
      1,
    ],
  ] as const)(
    '%s answering HTTP %i with Retry-After %s carries the wait to both surfaces',
    async (_source, status, wait, host, name, message, attempts) => {
      answerWithWait(host, status, wait, '<html><body>Upstream failure</body></html>');

      const outcome = await settle(runToolContract(censusResolveGeography, { name }));
      const result = (
        outcome as {
          value: {
            isError?: boolean;
            structuredContent?: unknown;
            content: Array<{ text?: string }>;
          };
        }
      ).value;

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message,
          data: {
            reason: 'resolution_unavailable',
            status,
            retryable: true,
            retryAfter: Number(wait),
          },
        },
      });
      const text = result.content.map((c) => c.text ?? '').join('\n');
      expect(text).toContain(`(reason resolution_unavailable · retryable · retry after ${wait} s`);
      expect(attemptsAt(host)).toEqual([attempts]);
    },
  );

  /** The geocoder's 400 is its own path, and carries a Retry-After the same way when it has one. */
  it.each([
    [
      'Address cannot be empty and cannot exceed 100 characters',
      JsonRpcErrorCode.ValidationError,
      '(reason address_rejected · retry after 120 s',
    ],
    [
      'Invalid vintage in request',
      JsonRpcErrorCode.ServiceUnavailable,
      '(reason resolution_unavailable · not retryable · retry after 120 s',
    ],
  ] as const)(
    'carries the Retry-After of a geocoder 400 stating "%s" to both surfaces',
    async (stated, code, terms) => {
      answerWithWait(
        GEOCODER_HOST,
        400,
        '120',
        JSON.stringify({ errors: [stated], status: '400' }),
      );

      const outcome = await settle(
        runToolContract(censusResolveGeography, { name: '400 Broad St, Seattle, WA 98109' }),
      );
      const result = (
        outcome as {
          value: {
            isError?: boolean;
            structuredContent?: unknown;
            content: Array<{ text?: string }>;
          };
        }
      ).value;

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code, data: { status: 400, upstreamMessage: stated, retryAfter: 120 } },
      });
      expect(result.content.map((c) => c.text ?? '').join('\n')).toContain(terms);
      expect(attemptsAt(GEOCODER_HOST)).toEqual([1]);
    },
  );

  /**
   * Every status the fetch layer turns into an error, by the code it maps to: retryable exactly when
   * the retry loop retried it — Timeout (408, 425, 504), RateLimited (429), and ServiceUnavailable
   * (5xx) but 501, which declares the method absent — and every other status a refusal, sent once.
   */
  it.each([
    [300, false],
    [302, false],
    [304, false],
    [400, false],
    [401, false],
    [402, false],
    [403, false],
    [404, false],
    [405, false],
    [406, false],
    [407, false],
    [408, true],
    [409, false],
    [410, false],
    [411, false],
    [412, false],
    [413, false],
    [414, false],
    [415, false],
    [416, false],
    [417, false],
    [418, false],
    [421, false],
    [422, false],
    [423, false],
    [424, false],
    [425, true],
    [426, false],
    [428, false],
    [429, true],
    [431, false],
    [451, false],
    [499, false],
    [500, true],
    [501, false],
    [502, true],
    [503, true],
    [504, true],
    [505, true],
    [507, true],
    [511, true],
    [599, true],
  ] as const)(
    'reads a TIGERweb HTTP %i as retryable %s, exactly as the retry loop treated it',
    async (status, retryable) => {
      const fetchStub = vi.mocked(globalThis.fetch);
      fetchStub.mockImplementation((url) => {
        requestedUrls.push(String(url));
        return Promise.resolve(
          new Response(status === 304 ? null : '<html><body>Upstream failure</body></html>', {
            status,
            headers: { 'content-type': 'text/html' },
          }),
        );
      });

      const outcome = await settle(resolve('Seattle, WA'));

      expect(outcome).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: `TIGERweb answered HTTP ${status}${retryable ? ' on all 4 attempts' : ''}.`,
          data: {
            reason: 'resolution_unavailable',
            status,
            retryable,
            recovery: {
              hint: retryable
                ? 'Retry the request; if it keeps failing, TIGERweb is temporarily unavailable.'
                : 'The request was refused rather than failing transiently, so retrying it unchanged gets the same status. Resolve the geography by another name or level, or pass FIPS codes already in hand straight to the data tools.',
            },
          },
        },
      });
      expect(attemptsAt(TIGERWEB_HOST)).toEqual([retryable ? 4 : 1]);
    },
  );

  it.each([
    [
      'TIGERweb',
      'an HTML page',
      TIGERWEB_HOST,
      'Seattle, WA',
      'TIGERweb returned HTML instead of JSON.',
    ],
    [
      'TIGERweb',
      'a body that is not JSON',
      TIGERWEB_HOST,
      'Seattle, WA',
      'TIGERweb response could not be parsed.',
    ],
    [
      'the Census Geocoder',
      'an HTML page',
      GEOCODER_HOST,
      '400 Broad St, Seattle, WA 98109',
      'The Census Geocoder returned HTML instead of JSON.',
    ],
    [
      'the Census Geocoder',
      'a body that is not JSON',
      GEOCODER_HOST,
      '400 Broad St, Seattle, WA 98109',
      'The Census Geocoder response could not be parsed.',
    ],
  ] as const)(
    '%s answering %s on every attempt is resolution_unavailable',
    async (_source, failure, host, name, said) => {
      failHost(host, failure);

      const outcome = await settle(resolve(name));

      expect(outcome).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining(said),
          data: { reason: 'resolution_unavailable' },
        },
      });
      expect(attemptsAt(host)).toEqual([4]);
    },
  );

  it('reaches both client surfaces with its recovery through census_resolve_geography', async () => {
    failHost(GEOCODER_HOST, 'network error');

    const outcome = await settle(
      runToolContract(censusResolveGeography, { name: '400 Broad St, Seattle, WA 98109' }),
    );
    const result = (
      outcome as {
        value: {
          isError?: boolean;
          structuredContent?: unknown;
          content: Array<{ type: string; text?: string }>;
        };
      }
    ).value;

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: { message: string; data: { reason: string; recovery: { hint: string } } };
    };
    expect(error.data.reason).toBe('resolution_unavailable');
    const text = result.content.map((c) => c.text ?? '').join('\n');
    expect(text).toContain(error.message);
    expect(text).toContain(`Recovery: ${error.data.recovery.hint}`);
  });

  /**
   * A row TIGERweb answers with but the answer cannot be built from is the state of its data, which
   * a retry reads again unchanged: each is not retryable, and its hint names another way in.
   */
  describe('a TIGERweb row the answer cannot be built from', () => {
    const ECON_INCORPORATED = 'Econ/EconPlaces/MapServer/2';
    const PLACES_2022 = 'tigerWMS_ACS2022/MapServer/24';
    const COUNTIES_2022 = 'tigerWMS_ACS2022/MapServer/78';
    const seattlePolygon = {
      spatialReference: { wkid: 102100 },
      features: [
        {
          attributes: { PLACE: '63000' },
          geometry: {
            rings: [
              [
                [0, 0],
                [0, 1],
                [1, 0],
                [0, 0],
              ],
            ],
          },
        },
      ],
    };

    it.each([
      {
        row: 'a place row without its place code',
        args: { name: 'Seattle, WA' },
        routes: () => {
          route(INCORPORATED_LAYER, likeClause('SEATTLE', '53'), {
            features: [feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53' })],
          });
        },
        message: 'TIGERweb returned a place row without its PLACE code.',
        shown: 'TIGERweb returned a place row without its PLACE code.',
        hint: 'Resolve the name spelled another way or at another geography_type, or pass FIPS codes already in hand straight to the data tools.',
      },
      {
        row: 'an economic place row without its state code',
        args: { name: 'Springfield', geography_type: 'economic place' as const },
        routes: () => {
          route(ECON_INCORPORATED, likeClause('SPRINGFIELD'), {
            features: [
              feature({ NAME: 'Springfield city', BASENAME: 'Springfield', PLACE: '72000' }),
            ],
          });
        },
        message:
          'TIGERweb returned an economic place row (place code 72000) without its STATE code.',
        shown: 'TIGERweb returned an economic place row (place code 72000) without its STATE code.',
        hint: 'Query ecnbasic 2022 at geography_level "economic place" with geography_fips "*", parent_fips set to the state it lies in, and an industry predicate, and take the row whose code ends in the place code.',
      },
      {
        row: 'an economic place the county test places in no county',
        args: { name: 'Seattle, WA', geography_type: 'economic place' as const },
        routes: () => {
          route(ECON_INCORPORATED, likeClause('SEATTLE', '53'), {
            features: [
              feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
            ],
          });
          route(PLACES_2022, "STATE='53' AND PLACE='63000'", seattlePolygon);
          route(COUNTIES_2022, "STATE='53'", { features: [] });
        },
        message: 'TIGERweb placed place 63000 of state 53 in no county.',
        // The state code is one of the values the hint sends back, so it renders as a code span.
        shown: 'TIGERweb placed place 63000 of state `53` in no county.',
        hint: 'Query ecnbasic 2022 at geography_level "economic place" with geography_fips "*", parent_fips "53", and an industry predicate, and take the row whose code ends in the place code.',
      },
    ])(
      'answers $row as not retryable, on both surfaces, after one request each',
      async ({ args, routes: answer, message, shown, hint }) => {
        answer();

        const outcome = await settle(runToolContract(censusResolveGeography, args));
        const result = (
          outcome as {
            value: {
              isError?: boolean;
              structuredContent?: unknown;
              content: Array<{ text?: string }>;
            };
          }
        ).value;

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            message,
            data: { reason: 'resolution_unavailable', retryable: false, recovery: { hint } },
          },
        });
        const text = result.content.map((c) => c.text ?? '').join('\n');
        expect(text).toContain(`Error: ${shown}\n\nRecovery: `);
        expect(text).toContain('(reason resolution_unavailable · not retryable');
        expect(attemptsAt(TIGERWEB_HOST)).toEqual([1]);
      },
    );
  });

  it('keeps a caller cancellation a cancellation, not an unavailable upstream', async () => {
    const controller = new AbortController();
    const fetchStub = vi.mocked(globalThis.fetch);
    fetchStub.mockImplementation((url, init) => {
      requestedUrls.push(String(url));
      controller.abort();
      return hang(init);
    });

    const outcome = await settle(
      getGeographyService().resolveGeography(
        { name: 'Seattle, WA' },
        createMockContext({ signal: controller.signal }),
      ),
    );

    expect(outcome).toHaveProperty('error');
    const error = (outcome as { error: { code: number; data?: Record<string, unknown> } }).error;
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.data?.reason).toBeUndefined();
    expect(attemptsAt(TIGERWEB_HOST)).toEqual([1]);
  });

  // A gateway timeout (504) answers a status, where a hang answers none.
  it.each(['503', '504', 'timeout'] as const)(
    'leaves the one-attempt subdivision check reporting a %s as unavailable',
    async (failure) => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        if (!String(url).includes(SUBDIVISION_LAYER)) return answer!(url, init);
        requestedUrls.push(String(url));
        return fail(failure, init);
      });

      const outcome = await settle(resolve('Plymouth, MA'));

      expect(outcome).toMatchObject({
        value: { geographyType: 'county', fipsSummary: '023', namesakes: { kind: 'unavailable' } },
      });
      expect(requestedLayers().filter((layer) => layer === SUBDIVISION_LAYER)).toHaveLength(1);
    },
  );

  // The check is advisory: the county is already the answer, so even a refusal only leaves the
  // notice unchecked rather than failing a resolution that needs no subdivision request.
  it.each(['403', '404', '429'] as const)(
    'keeps the answer when TIGERweb refuses the subdivision check with a %s',
    async (failure) => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        if (!String(url).includes(SUBDIVISION_LAYER)) return answer!(url, init);
        requestedUrls.push(String(url));
        return fail(failure, init);
      });

      const outcome = await settle(resolve('Plymouth, MA'));

      expect(outcome).toMatchObject({
        value: { geographyType: 'county', fipsSummary: '023', namesakes: { kind: 'unavailable' } },
      });
      expect(requestedLayers().filter((layer) => layer === SUBDIVISION_LAYER)).toHaveLength(1);
    },
  );

  it('answers an address the Census Geocoder rejects as too long with its stated reason, unretried', async () => {
    const fetchStub = vi.mocked(globalThis.fetch);
    fetchStub.mockImplementation((url) => {
      requestedUrls.push(String(url));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            errors: ['Address cannot be empty and cannot exceed 100 characters'],
            status: '400',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      );
    });
    const address = `1 ${'Long '.repeat(25)}St, Seattle, WA 98109`;

    const outcome = await settle(resolve(address));

    expect(outcome).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'address_rejected',
          status: 400,
          upstreamMessage: 'Address cannot be empty and cannot exceed 100 characters',
          recovery: { hint: expect.stringContaining('shorter') },
        },
      },
    });
    expect(attemptsAt(GEOCODER_HOST)).toEqual([1]);
  });

  /**
   * The geocoder answers a vintage or benchmark it does not serve with the same HTTP 400 it gives a
   * rejected address, but those are parameters this server sets: no change to the address gets
   * past them.
   */
  it.each(['Invalid vintage in request', 'Invalid benchmark in request'])(
    'reports the geocoder refusing the request this server built ("%s") as unavailable, never address_rejected',
    async (stated) => {
      const fetchStub = vi.mocked(globalThis.fetch);
      fetchStub.mockImplementation((url) => {
        requestedUrls.push(String(url));
        return Promise.resolve(
          new Response(JSON.stringify({ errors: [stated], status: '400' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        );
      });

      const outcome = await settle(
        runToolContract(censusResolveGeography, { name: '400 Broad St, Seattle, WA 98109' }),
      );
      const result = (
        outcome as {
          value: {
            isError?: boolean;
            structuredContent?: unknown;
            content: Array<{ text?: string }>;
          };
        }
      ).value;

      const message = `The Census Geocoder refused the request this server sent: ${stated}.`;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message,
          data: {
            reason: 'resolution_unavailable',
            status: 400,
            retryable: false,
            upstreamMessage: stated,
            recovery: { hint: expect.stringContaining('resolve the city or county by name') },
          },
        },
      });
      const text = result.content.map((c) => c.text ?? '').join('\n');
      expect(text).toContain(message);
      expect(text).not.toContain('address_rejected');
      expect(attemptsAt(GEOCODER_HOST)).toEqual([1]);
    },
  );

  // Only the geocoder's own statements about the request name a vintage or benchmark: an address
  // whose words do ("1 Vintage Ave") is still the caller's to correct.
  it.each([
    'Address "1 Vintage Ave" could not be parsed',
    'Address "12 Benchmark Rd" could not be parsed',
    'Invalid vintage in request for address 1 Main St',
  ])(
    'keeps a 400 whose statement only mentions a vintage or benchmark ("%s") as address_rejected',
    async (stated) => {
      const fetchStub = vi.mocked(globalThis.fetch);
      fetchStub.mockImplementation((url) => {
        requestedUrls.push(String(url));
        return Promise.resolve(
          new Response(JSON.stringify({ errors: [stated], status: '400' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        );
      });

      const outcome = await settle(
        runToolContract(censusResolveGeography, { name: '1 Vintage Ave, Seattle, WA' }),
      );
      const result = (
        outcome as {
          value: {
            isError?: boolean;
            structuredContent?: unknown;
            content: Array<{ text?: string }>;
          };
        }
      ).value;

      const message = `The Census Geocoder rejected the address: ${stated}.`;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message,
          data: {
            reason: 'address_rejected',
            status: 400,
            upstreamMessage: stated,
            recovery: { hint: expect.stringContaining('shorter or corrected address') },
          },
        },
      });
      const text = result.content.map((c) => c.text ?? '').join('\n');
      expect(text).toContain(message);
      expect(text).toContain('reason address_rejected');
      expect(text).not.toContain('Every street address fails');
      expect(attemptsAt(GEOCODER_HOST)).toEqual([1]);
    },
  );

  // resolution_unavailable is declared under ServiceUnavailable: a TIGERweb 404 is an unavailable
  // service, never the NotFound that no_match carries.
  it.each([
    ['403', TIGERWEB_HOST, 'Seattle, WA'],
    ['404', TIGERWEB_HOST, 'Seattle, WA'],
    ['429', TIGERWEB_HOST, 'Seattle, WA'],
    ['404', GEOCODER_HOST, '400 Broad St, Seattle, WA 98109'],
  ] as const)(
    'carries the declared ServiceUnavailable code for a %s from %s',
    async (failure, host, name) => {
      failHost(host, failure);

      const outcome = await settle(resolve(name));

      expect(outcome).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'resolution_unavailable', status: Number(failure) },
        },
      });
    },
  );

  describe('one 50-second budget across every request a resolution chains', () => {
    const BUDGET_MS = 50_000;

    beforeEach(() => {
      // Backoffs without jitter — 1 s, 2 s, 4 s — so a scripted chain lands where it is placed.
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.mocked(Math.random).mockRestore();
    });

    /**
     * Advance fake time by `ms` and report how `pending` settled within it — `undefined` while it
     * is still running.
     */
    const within = async <T>(ms: number, pending: Promise<T>) => {
      let outcome: { value: T } | { error: unknown } | undefined;
      pending.then(
        (value) => {
          outcome = { value };
        },
        (error: unknown) => {
          outcome = { error };
        },
      );
      await vi.advanceTimersByTimeAsync(ms);
      return outcome;
    };

    /** An answer whose body never ends: its stream errors only when the request's signal aborts. */
    const stalledBody = (init?: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
                once: true,
              });
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    /**
     * Stall the first `hung(url)` attempts of each request — before its headers, or partway
     * through its body — so each settles only when its signal aborts, and answer every later
     * attempt from the suite's routes.
     */
    const hangFirstAttempts = (
      hung: (url: string) => number,
      stage: 'headers' | 'body' = 'headers',
    ) => {
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      const attempts = new Map<string, number>();
      fetchStub.mockImplementation((url, init) => {
        const attempt = (attempts.get(String(url)) ?? 0) + 1;
        attempts.set(String(url), attempt);
        if (attempt > hung(String(url))) return answer!(url, init);
        requestedUrls.push(String(url));
        return stage === 'headers' ? hang(init) : stalledBody(init);
      });
    };

    it.each(['headers', 'body'] as const)(
      'ends a TIGERweb answering only on its last retry, mid-chain, as resolution_unavailable — attempts stalled in their %s',
      async (stage) => {
        /**
         * Place → county → county subdivision: each level answers after three stalled attempts,
         * about 37 s, so the place level answers and the county level is still retrying when the
         * budget runs out.
         */
        hangFirstAttempts(() => 3, stage);

        const outcome = await within(BUDGET_MS, resolve('Nowhere, MA'));

        expect(outcome).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            message: "TIGERweb did not finish answering within the call's 50 s upstream budget.",
            data: {
              reason: 'resolution_unavailable',
              retryable: true,
              deadlineMs: BUDGET_MS,
              callDeadlineExceeded: true,
              recovery: {
                hint: 'Retry the request; if it keeps failing, TIGERweb is temporarily unavailable.',
              },
            },
          },
        });
        expect(new Set(requestedLayers())).toEqual(
          new Set([INCORPORATED_LAYER, CDP_LAYER, COUNTY_LAYER]),
        );
        // Nothing the call started outlives it: no attempt still in flight, no backoff still armed.
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('ends a hung Census Geocoder as resolution_unavailable inside the budget, on both client surfaces', async () => {
      failHost(GEOCODER_HOST, 'timeout');

      const outcome = await within(
        BUDGET_MS,
        runToolContract(censusResolveGeography, { name: '400 Broad St, Seattle, WA 98109' }),
      );

      expect(outcome).toMatchObject({ value: { isError: true } });
      const result = (
        outcome as {
          value: { structuredContent?: unknown; content: Array<{ type: string; text?: string }> };
        }
      ).value;
      const { error } = result.structuredContent as {
        error: { message: string; data: { recovery: { hint: string } } };
      };
      expect(error).toMatchObject({
        message:
          "The Census Geocoder did not finish answering within the call's 50 s upstream budget.",
        data: {
          reason: 'resolution_unavailable',
          retryable: true,
          callDeadlineExceeded: true,
          recovery: {
            hint: 'Retry the request; if it keeps failing, the Census Geocoder is temporarily unavailable.',
          },
        },
      });
      const text = result.content.map((c) => c.text ?? '').join('\n');
      expect(text).toContain(error.message);
      expect(text).toContain(`Recovery: ${error.data.recovery.hint}`);
      // Three 15-second attempts and their backoffs fit; a fourth could not finish inside it.
      expect(attemptsAt(GEOCODER_HOST)).toEqual([3]);
      expect(vi.getTimerCount()).toBe(0);
    });

    /** #132: the lookup is one attempt, so a hung TIGERweb costs it 10 s of the budget, not 47. */
    it('spends one 10-second attempt of a hung TIGERweb on the lookup an explicit level adds, and the geocoder still answers', async () => {
      route('', '', ADDRESS_LOCATED);
      failHost(TIGERWEB_HOST, 'timeout');
      const startedAt = Date.now();
      let settledAt = Number.NaN;

      const outcome = await within(
        BUDGET_MS,
        resolve(ADDRESS, 'county').finally(() => {
          settledAt = Date.now();
        }),
      );

      expect(outcome).toMatchObject({ value: { geographyType: 'tract', tractFips: '007101' } });
      expect(settledAt - startedAt).toBeLessThanOrEqual(10_000);
      expect(attemptsAt(TIGERWEB_HOST)).toEqual([1]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('shares the budget across a scoped miss, a stalled whole-name retry and geocoding', async () => {
      hangFirstAttempts((url) =>
        new URL(url).searchParams.get('where') === subdivisionClause('15025', '49') ? 0 : Infinity,
      );

      const outcome = await within(BUDGET_MS, resolve('15025 UT', 'county subdivision'));
      expect(outcome).toMatchObject({
        error: { data: { reason: 'resolution_unavailable', callDeadlineExceeded: true } },
      });
      expect(whereClauses()).toEqual([
        subdivisionClause('15025', '49'),
        subdivisionClause('15025 UT'),
        '',
        '',
        '',
      ]);
      expect(attemptsAt(GEOCODER_HOST)).toEqual([3]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('settles inside the budget when TIGERweb and the geocoder both hang', async () => {
      failHost(TIGERWEB_HOST, 'timeout');
      failHost(GEOCODER_HOST, 'timeout');

      const outcome = await within(BUDGET_MS, resolve(ADDRESS, 'county'));

      expect(outcome).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message:
            "The Census Geocoder did not finish answering within the call's 50 s upstream budget.",
          data: { reason: 'resolution_unavailable', callDeadlineExceeded: true },
        },
      });
      expect(attemptsAt(TIGERWEB_HOST)).toEqual([1]);
      // The 40 s TIGERweb left fit two 15-second attempts and their backoff, and part of a third.
      expect(attemptsAt(GEOCODER_HOST)).toEqual([3]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('answers with the county and the check unavailable when the namesake check meets the end of the budget', async () => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      /**
       * The place level answers after three hung attempts (37 s) and the county level after one
       * (48 s), leaving the check 2 s of a request that never answers.
       */
      hangFirstAttempts((url) =>
        url.includes(SUBDIVISION_LAYER)
          ? Number.POSITIVE_INFINITY
          : url.includes(COUNTY_LAYER)
            ? 1
            : 3,
      );

      const outcome = await within(BUDGET_MS, resolve('Plymouth, MA'));

      expect(outcome).toMatchObject({
        value: { geographyType: 'county', fipsSummary: '023', namesakes: { kind: 'unavailable' } },
      });
      expect(requestedLayers().filter((layer) => layer === SUBDIVISION_LAYER)).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('sends no namesake request once the budget is spent, and still answers with the county', async () => {
      route(COUNTY_LAYER, likeClause('PLYMOUTH', '25'), {
        features: [countyRow('Plymouth', '25', '023')],
      });
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        // The county answer arrives just as the budget runs out.
        if (String(url).includes(COUNTY_LAYER)) vi.setSystemTime(Date.now() + BUDGET_MS);
        return answer!(url, init);
      });

      const outcome = await within(0, resolve('Plymouth, MA'));

      expect(outcome).toMatchObject({
        value: { geographyType: 'county', fipsSummary: '023', namesakes: { kind: 'unavailable' } },
      });
      expect(requestedLayers()).not.toContain(SUBDIVISION_LAYER);
    });

    it('keeps a cancellation that lands as the budget runs out a cancellation', async () => {
      const controller = new AbortController();
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        // A request sent on a cancelled signal fails, as fetch fails it.
        if (init?.signal?.aborted) return Promise.reject(init.signal.reason);
        // The county level answers just as the budget runs out, and the caller cancels with it.
        if (String(url).includes(COUNTY_LAYER)) {
          vi.setSystemTime(Date.now() + BUDGET_MS);
          controller.abort();
        }
        return answer!(url, init);
      });

      const outcome = await within(
        0,
        getGeographyService().resolveGeography(
          { name: 'Nowhere, MA' },
          createMockContext({ signal: controller.signal }),
        ),
      );

      expect(outcome).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
      expect(
        (outcome as { error: { data?: Record<string, unknown> } }).error.data?.reason,
      ).toBeUndefined();
    });

    it('keeps a cancellation mid-chain a cancellation, with no later level asked and no budget waited out', async () => {
      const controller = new AbortController();
      const fetchStub = vi.mocked(globalThis.fetch);
      const answer = fetchStub.getMockImplementation();
      fetchStub.mockImplementation((url, init) => {
        if (!String(url).includes(COUNTY_LAYER)) return answer!(url, init);
        requestedUrls.push(String(url));
        controller.abort();
        return hang(init);
      });

      const outcome = await within(
        0,
        getGeographyService().resolveGeography(
          { name: 'Nowhere, MA' },
          createMockContext({ signal: controller.signal }),
        ),
      );

      expect(outcome).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
      expect(
        (outcome as { error: { data?: Record<string, unknown> } }).error.data?.reason,
      ).toBeUndefined();
      expect(requestedLayers()).toEqual([INCORPORATED_LAYER, CDP_LAYER, COUNTY_LAYER]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

/**
 * #161: TIGERweb feature elements without a plain-object `attributes` record (`{}`, `null`,
 * primitives, arrays, `attributes: null`, `attributes: []`) and `findMatches` rows lacking both a
 * non-empty `NAME` and `spec.codeField` (`attributes: {}`) must degrade cleanly as
 * `resolution_unavailable` / incomplete layer searches rather than crashing with `-32603`,
 * misreporting `no_match`, or emitting empty-string `ambiguous_name` candidates.
 */
describe('GeographyService — malformed TIGERweb feature rows (#161)', () => {
  const INCORPORATED = 'Places_CouSub_ConCity_SubMCD/MapServer/4';
  const CDP = 'Places_CouSub_ConCity_SubMCD/MapServer/5';
  const SUBDIVISION = 'Places_CouSub_ConCity_SubMCD/MapServer/1';
  const COUNTY = 'State_County/MapServer/1';
  const CBSA_METRO = 'CBSA/MapServer/3';
  const ZCTA_LAYER = 'PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1';
  const ECON_INCORPORATED = 'Econ/EconPlaces/MapServer/2';
  const ECON_CDP = 'Econ/EconPlaces/MapServer/3';
  const PLACES_2022 = 'tigerWMS_ACS2022/MapServer/24';
  const CDPS_2022 = 'tigerWMS_ACS2022/MapServer/26';
  const COUSUBS_2022 = 'tigerWMS_ACS2022/MapServer/18';
  const COUNTIES_2022 = 'tigerWMS_ACS2022/MapServer/78';

  const NEW_HARTFORD_CDP = {
    attributes: {
      NAME: 'New Hartford Center CDP',
      BASENAME: 'New Hartford Center',
      STATE: '09',
      PLACE: '51420',
    },
  };
  const NEW_HARTFORD_TOWN = {
    attributes: {
      NAME: 'New Hartford town',
      BASENAME: 'New Hartford',
      STATE: '09',
      COUNTY: '160',
      COUSUB: '51350',
      FUNCSTAT: 'A',
    },
  };
  const WEST_HARTFORD_CDP = {
    attributes: {
      NAME: 'West Hartford CDP',
      BASENAME: 'West Hartford',
      STATE: '09',
      PLACE: '82660',
    },
  };
  const WEST_HARTFORD_TOWN = {
    attributes: {
      NAME: 'West Hartford town',
      BASENAME: 'West Hartford',
      STATE: '09',
      COUNTY: '110',
      COUSUB: '82590',
      FUNCSTAT: 'A',
    },
  };
  const BROAD_ST_ADDRESS = '400 Broad St, Seattle, WA 98109';
  const BROAD_ST_GEOCODED = {
    result: {
      addressMatches: [
        {
          matchedAddress: '400 BROAD ST, SEATTLE, WA, 98109',
          geographies: { 'Census Tracts': [{ STATE: '53', COUNTY: '033', TRACT: '007101' }] },
        },
      ],
    },
  };
  const SEATTLE_POLYGON = {
    spatialReference: { wkid: 102100 },
    features: [
      {
        attributes: { PLACE: '63000' },
        geometry: {
          rings: [
            [
              [0, 0],
              [0, 1],
              [1, 0],
              [0, 0],
            ],
          ],
        },
      },
    ],
  };

  /** Live-captured Stage 0 routes for "W Hartford, CT". */
  const routeWHartfordStage0 = () => {
    route(CDP, "UPPER(NAME) LIKE '%W HARTFORD%' AND STATE='09'", {
      features: [NEW_HARTFORD_CDP],
    });
    route(SUBDIVISION, "UPPER(NAME) LIKE '%W HARTFORD%' AND STATE='09' AND COUSUB<>'00000'", {
      features: [NEW_HARTFORD_TOWN],
    });
  };

  const routeWHartfordWildcardWin = () => {
    route(
      SUBDIVISION,
      `${wildcardWhere(['WEST_H_RTF_RD'], " AND STATE='09'")} AND COUSUB<>'00000'`,
      { features: [WEST_HARTFORD_TOWN] },
    );
  };

  const MALFORMED_ELEMENTS: ReadonlyArray<[label: string, body: unknown]> = [
    ['an empty feature object ({})', { features: [{}] }],
    ['a null feature element', { features: [null] }],
    ['a numeric feature element', { features: [42] }],
    ['a string feature element', { features: ['x'] }],
    ['an array feature element', { features: [[]] }],
    ['null attributes', { features: [{ attributes: null }] }],
    ['array attributes', { features: [{ attributes: [] }] }],
    ['primitive attributes', { features: [{ attributes: 'bad' }] }],
    ['a valid row mixed with null', { features: [WEST_HARTFORD_TOWN, null] }],
  ];

  describe('characterization — valid rows and empty responses stay intact', () => {
    it('replays the live-captured 9-request W Hartford, CT trace cleanly without warning', async () => {
      routeWHartfordStage0();
      route(CDP, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", {
        features: [WEST_HARTFORD_CDP],
      });
      route(SUBDIVISION, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09' AND COUSUB<>'00000'", {
        features: [WEST_HARTFORD_TOWN],
      });

      const result = await runToolContract(censusResolveGeography, { name: 'W Hartford, CT' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        name: 'West Hartford town',
        geography_type: 'county subdivision',
        state_fips: '09',
        county_fips: '110',
        county_subdivision_fips: '82590',
        fips_summary: '82590',
      });
      expect(textOf(result)).toContain('West Hartford town');
      expect(textOf(result)).toContain('`82590`');
      expect(requestedUrls).toHaveLength(9);
    });

    it('accepts valid rows carrying extra attributes', async () => {
      const fetchStub = vi.mocked(globalThis.fetch);
      fetchStub.mockImplementation((url) => {
        requestedUrls.push(String(url));
        const href = String(url);
        return Promise.resolve(
          Response.json({
            features: href.includes(INCORPORATED)
              ? [
                  {
                    attributes: {
                      NAME: 'Seattle city',
                      BASENAME: 'Seattle',
                      STATE: '53',
                      PLACE: '63000',
                      OBJECTID: 123,
                      EXTRA_NOTE: 'extra',
                      EMPTY_META: null,
                    },
                  },
                ]
              : [],
          }),
        );
      });

      const result = await runToolContract(censusResolveGeography, { name: 'Seattle, WA' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        name: 'Seattle city',
        geography_type: 'place',
        state_fips: '53',
        place_fips: '63000',
        fips_summary: '63000',
      });
      expect(requestedUrls).toHaveLength(2);
    });

    it('preserves rows with codeField only (missing NAME) via attrs.NAME ?? name', async () => {
      route(ZCTA_LAYER, "GEOID='98109'", {
        features: [{ attributes: { GEOID: '98109' } }],
      });

      const zcta = await resolve('98109');
      expect(zcta).toEqual({
        name: '98109',
        geographyType: 'zip code tabulation area',
        fipsSummary: '98109',
      });

      route(INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
        features: [{ attributes: { STATE: '53', PLACE: '63000' } }],
      });

      const place = await resolve('Seattle, WA', 'place');
      expect(place).toMatchObject({
        name: 'Seattle, WA',
        geographyType: 'place',
        stateFips: '53',
        placeFips: '63000',
        fipsSummary: '63000',
      });
      expect(place).not.toHaveProperty('respellingUnavailable');
    });

    it('preserves rows with numeric codeField only and zero-pads them', async () => {
      route(COUNTY, "UPPER(NAME) LIKE '%WASHINGTON%' AND STATE='05'", {
        features: [{ attributes: { STATE: 5, COUNTY: 143 } }],
      });

      const county = await resolve('Washington, AR', 'county');
      expect(county).toMatchObject({
        name: 'Washington, AR',
        geographyType: 'county',
        stateFips: '05',
        countyFips: '143',
        fipsSummary: '143',
      });
    });

    it('preserves rows with NAME only (missing codeField) as non-retryable missing-code errors', async () => {
      route(INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
        features: [{ attributes: { NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53' } }],
      });

      await expect(resolve('Seattle, WA', 'place')).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'TIGERweb returned a place row without its PLACE code.',
        data: { reason: 'resolution_unavailable', retryable: false },
      });
    });

    it('keeps {"features":[]} as a completed empty search with no warning', async () => {
      routeWHartfordStage0();
      routeWHartfordWildcardWin();

      const result = await runToolContract(censusResolveGeography, { name: 'W Hartford, CT' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        name: 'West Hartford town',
        county_subdivision_fips: '82590',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      await expect(resolve('Nonexistentville, WA', 'place')).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_match' },
      });
    });

    it('keeps valid multi-county economicPlaceCounty boundary and intersection rows unchanged', async () => {
      route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%AUBURN%' AND STATE='53'", {
        features: [
          feature({ NAME: 'Auburn city', BASENAME: 'Auburn', STATE: '53', PLACE: '03180' }),
        ],
      });
      route(PLACES_2022, "STATE='53' AND PLACE='03180'", {
        spatialReference: { wkid: 102100 },
        features: [
          {
            attributes: { PLACE: '03180' },
            geometry: SEATTLE_POLYGON.features[0]?.geometry,
          },
        ],
      });
      route(COUNTIES_2022, "STATE='53'", {
        features: [feature({ COUNTY: '033' }), feature({ COUNTY: '053' })],
      });

      const result = await resolve('Auburn, WA', 'economic place');
      expect(result).toEqual({
        name: 'Auburn city',
        geographyType: 'economic place',
        stateFips: '53',
        placeFips: '03180',
        fipsSummary: '00003180',
      });
      expect(requestedUrls).toHaveLength(5);
    });
  });

  describe('malformed feature elements in layerFeatures', () => {
    it.each(MALFORMED_ELEMENTS)(
      'clears the warning on W Hartford, CT when WEST HARTFORD returns %s and a later spelling wins',
      async (_label, malformed) => {
        routeWHartfordStage0();
        route(INCORPORATED, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", malformed);
        route(CDP, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", malformed);
        route(COUNTY, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", malformed);
        route(
          SUBDIVISION,
          "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09' AND COUSUB<>'00000'",
          malformed,
        );
        routeWHartfordWildcardWin();

        const result = await runToolContract(censusResolveGeography, { name: 'W Hartford, CT' });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          name: 'West Hartford town',
          geography_type: 'county subdivision',
          state_fips: '09',
          county_fips: '110',
          county_subdivision_fips: '82590',
          fips_summary: '82590',
        });
        expect(result.structuredContent).not.toHaveProperty('notice');
        expect(textOf(result)).not.toContain('incomplete');
      },
    );

    it.each(MALFORMED_ELEMENTS)(
      'keeps New Hartford Center CDP with an incomplete-search warning on both surfaces when WEST HARTFORD returns %s and no later spelling wins',
      async (_label, malformed) => {
        routeWHartfordStage0();
        route(INCORPORATED, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", malformed);
        route(CDP, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", malformed);
        route(COUNTY, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", malformed);
        route(
          SUBDIVISION,
          "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09' AND COUSUB<>'00000'",
          malformed,
        );

        const result = await runToolContract(censusResolveGeography, { name: 'W Hartford, CT' });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          name: 'New Hartford Center CDP',
          geography_type: 'place',
          state_fips: '09',
          place_fips: '51420',
          fips_summary: '51420',
          notice: expect.stringContaining('inside a word'),
        });
        const notice = (result.structuredContent as { notice: string }).notice;
        expect(notice).toContain('TIGERweb search was incomplete');
        expect(readNotice(result)).toBe(notice);
      },
    );

    it.each(MALFORMED_ELEMENTS)(
      'returns resolution_unavailable on primary place lookup when TIGERweb returns %s',
      async (_label, malformed) => {
        route(INCORPORATED, "UPPER(NAME) LIKE '%NONEXISTENTVILLE%' AND STATE='53'", malformed);
        route(CDP, "UPPER(NAME) LIKE '%NONEXISTENTVILLE%' AND STATE='53'", malformed);

        const result = await runToolContract(censusResolveGeography, {
          name: 'Nonexistentville, WA',
          geography_type: 'place',
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'resolution_unavailable' },
          },
        });
        expect(textOf(result)).toContain('reason resolution_unavailable');
      },
    );

    it.each([
      ['{}', { features: [{}] }],
      ['null', { features: [null] }],
      ['attributes: null', { features: [{ attributes: null }] }],
      ['attributes: []', { features: [{ attributes: [] }] }],
    ] as const)(
      'returns resolution_unavailable on CBSA lookup (filterByStateInName) when TIGERweb returns %s',
      async (_label, malformed) => {
        route(CBSA_METRO, "UPPER(NAME) LIKE '%SEATTLE%'", malformed);

        await expect(
          resolve('Seattle, WA', 'metropolitan statistical area/micropolitan statistical area'),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'resolution_unavailable' },
        });
      },
    );

    it.each([
      ['{}', { features: [{}] }],
      ['null', { features: [null] }],
      ['attributes: []', { features: [{ attributes: [] }] }],
      ['attributes: {}', { features: [{ attributes: {} }] }],
    ] as const)(
      'falls back to the geocoder with nameLookupUnavailable when a numbered-name lookup returns %s',
      async (_label, malformed) => {
        route('', '', BROAD_ST_GEOCODED);
        route(INCORPORATED, "UPPER(NAME) LIKE '%400 BROAD ST, SEATTLE%' AND STATE='53'", malformed);
        route(CDP, "UPPER(NAME) LIKE '%400 BROAD ST, SEATTLE%' AND STATE='53'", malformed);

        const result = await runToolContract(censusResolveGeography, {
          name: BROAD_ST_ADDRESS,
          geography_type: 'place',
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          geography_type: 'tract',
          state_fips: '53',
          county_fips: '033',
          tract_fips: '007101',
        });
        const notice = readNotice(result);
        expect(result.structuredContent).toMatchObject({ notice });
        expect(notice).toContain('no usable feature list');
        expect(notice).toContain('street address');
      },
    );

    it.each([
      ['{}', { features: [{}] }],
      ['null', { features: [null] }],
      ['attributes: null', { features: [{ attributes: null }] }],
      ['attributes: []', { features: [{ attributes: [] }] }],
      ['attributes: {}', { features: [{ attributes: {} }] }],
    ] as const)(
      'degrades namesakeSubdivisions to unavailable on both surfaces when the subdivision layer returns %s',
      async (_label, malformed) => {
        route(COUNTY, "UPPER(NAME) LIKE '%PLYMOUTH%' AND STATE='25'", {
          features: [
            feature({ NAME: 'Plymouth County', BASENAME: 'Plymouth', STATE: '25', COUNTY: '023' }),
          ],
        });
        route(
          SUBDIVISION,
          "UPPER(NAME) LIKE '%PLYMOUTH%' AND STATE='25' AND COUSUB<>'00000'",
          malformed,
        );

        const result = await runToolContract(censusResolveGeography, { name: 'Plymouth, MA' });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          name: 'Plymouth County',
          geography_type: 'county',
          state_fips: '25',
          county_fips: '023',
          fips_summary: '023',
        });
        const notice = readNotice(result);
        expect(result.structuredContent).toMatchObject({ notice });
        expect(notice).toContain('Whether a county subdivision with its own government');
        expect(notice).not.toContain('inside a word');
      },
    );
  });

  describe('economicPlaceCounty malformed and incomplete rows', () => {
    it.each([
      ['{}', { features: [{}] }],
      ['null', { features: [null] }],
      ['attributes: null', { features: [{ attributes: null }] }],
      ['attributes: []', { features: [{ attributes: [] }] }],
      ['valid county mixed with null', { features: [feature({ COUNTY: '033' }), null] }],
      [
        'valid county mixed with empty attributes',
        { features: [feature({ COUNTY: '033' }), { attributes: {} }] },
      ],
    ] as const)(
      'throws resolution_unavailable when county intersection returns %s',
      async (_label, malformed) => {
        route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
          features: [
            feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
          ],
        });
        route(PLACES_2022, "STATE='53' AND PLACE='63000'", SEATTLE_POLYGON);
        route(COUNTIES_2022, "STATE='53'", malformed);

        await expect(resolve('Seattle, WA', 'economic place')).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'resolution_unavailable' },
        });
      },
    );

    it.each([
      ['{}', { features: [{}] }],
      ['null', { features: [null] }],
      ['attributes: []', { features: [{ attributes: [] }] }],
      ['attributes: {} (missing COUNTY)', { features: [{ attributes: {} }] }],
    ] as const)(
      'throws resolution_unavailable (never no_match) when subdivision fallback returns %s',
      async (_label, malformed) => {
        route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%EDISON%' AND STATE='34'", {
          features: [
            feature({ NAME: 'Edison township', BASENAME: 'Edison', STATE: '34', PLACE: '20230' }),
          ],
        });
        route(COUSUBS_2022, "STATE='34' AND COUSUB='20230'", malformed);

        await expect(resolve('Edison, NJ', 'economic place')).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'resolution_unavailable' },
        });
      },
    );

    it.each([
      ['null', { features: [null] }],
      ['{}', { features: [{}] }],
      ['attributes: null', { features: [{ attributes: null }] }],
      ['attributes: {} without geometry', { features: [{ attributes: {} }] }],
    ] as const)(
      'throws resolution_unavailable (never no_match) when CDP boundary returns %s',
      async (_label, malformed) => {
        route(ECON_CDP, "UPPER(NAME) LIKE '%SUNNYSLOPE%' AND STATE='53'", {
          features: [
            feature({
              NAME: 'Sunnyslope CDP',
              BASENAME: 'Sunnyslope',
              STATE: '53',
              PLACE: '68785',
            }),
          ],
        });
        route(CDPS_2022, "STATE='53' AND PLACE='68785'", malformed);

        await expect(resolve('Sunnyslope, WA', 'economic place')).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'resolution_unavailable' },
        });
      },
    );

    it('falls back to subdivision county when incorporated boundary has a malformed row, and fails unavailable if subdivision is empty', async () => {
      route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%EDISON%' AND STATE='34'", {
        features: [
          feature({ NAME: 'Edison township', BASENAME: 'Edison', STATE: '34', PLACE: '20230' }),
        ],
      });
      route(PLACES_2022, "STATE='34' AND PLACE='20230'", { features: [null] });
      route(COUSUBS_2022, "STATE='34' AND COUSUB='20230'", {
        features: [feature({ COUNTY: '023' })],
      });

      await expect(resolve('Edison, NJ', 'economic place')).resolves.toMatchObject({
        fipsSummary: '02320230',
      });

      route(ECON_INCORPORATED, "UPPER(NAME) LIKE '%GONE%' AND STATE='53'", {
        features: [feature({ NAME: 'Gone city', BASENAME: 'Gone', STATE: '53', PLACE: '99990' })],
      });
      route(PLACES_2022, "STATE='53' AND PLACE='99990'", { features: [{}] });

      await expect(resolve('Gone, WA', 'economic place')).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'resolution_unavailable' },
      });
    });
  });

  describe('Finding 161-A — findMatches rejects rows lacking both NAME and codeField', () => {
    it('does not short-circuit retryTerms on W Hartford, CT when WEST HARTFORD returns empty attributes', async () => {
      routeWHartfordStage0();
      route(INCORPORATED, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", {
        features: [{ attributes: {} }],
      });
      route(CDP, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", {
        features: [{ attributes: {} }],
      });
      route(COUNTY, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", {
        features: [{ attributes: {} }],
      });
      route(SUBDIVISION, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09' AND COUSUB<>'00000'", {
        features: [{ attributes: {} }],
      });
      routeWHartfordWildcardWin();

      const result = await runToolContract(censusResolveGeography, { name: 'W Hartford, CT' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        name: 'West Hartford town',
        geography_type: 'county subdivision',
        state_fips: '09',
        county_fips: '110',
        county_subdivision_fips: '82590',
        fips_summary: '82590',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it('warns on both surfaces when WEST HARTFORD returns empty attributes and no later spelling wins', async () => {
      routeWHartfordStage0();
      route(INCORPORATED, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", {
        features: [{ attributes: {} }],
      });
      route(CDP, "UPPER(NAME) LIKE '%WEST HARTFORD%' AND STATE='09'", {
        features: [{ attributes: {} }],
      });

      const result = await runToolContract(censusResolveGeography, { name: 'W Hartford, CT' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        name: 'New Hartford Center CDP',
        state_fips: '09',
        place_fips: '51420',
        notice: expect.stringContaining('inside a word'),
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('TIGERweb search was incomplete');
      expect(readNotice(result)).toBe(notice);
    });

    it.each([
      ['empty attributes {}', { features: [{ attributes: {} }] }],
      ['blank NAME and PLACE', { features: [{ attributes: { NAME: '   ', PLACE: '' } }] }],
      [
        'BASENAME only without NAME or PLACE',
        { features: [{ attributes: { BASENAME: 'Foo', STATE: '53' } }] },
      ],
    ] as const)(
      'returns resolution_unavailable instead of empty-string ambiguous_name candidates for multi-layer %s',
      async (_label, malformed) => {
        route(INCORPORATED, "UPPER(NAME) LIKE '%NONEXISTENTVILLE%' AND STATE='53'", malformed);
        route(CDP, "UPPER(NAME) LIKE '%NONEXISTENTVILLE%' AND STATE='53'", malformed);

        const result = await runToolContract(censusResolveGeography, {
          name: 'Nonexistentville, WA',
          geography_type: 'place',
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'resolution_unavailable' },
          },
        });
        expect(textOf(result)).not.toContain('ambiguous_name');
      },
    );

    it('lets a valid sibling layer win when the other layer of a multi-layer level returns a malformed row', async () => {
      route(INCORPORATED, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
        features: [
          feature({ NAME: 'Seattle city', BASENAME: 'Seattle', STATE: '53', PLACE: '63000' }),
        ],
      });
      route(CDP, "UPPER(NAME) LIKE '%SEATTLE%' AND STATE='53'", {
        features: [{ attributes: {} }],
      });

      const result = await runToolContract(censusResolveGeography, {
        name: 'Seattle, WA',
        geography_type: 'place',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        name: 'Seattle city',
        geography_type: 'place',
        state_fips: '53',
        place_fips: '63000',
        fips_summary: '63000',
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
    });
  });
});
