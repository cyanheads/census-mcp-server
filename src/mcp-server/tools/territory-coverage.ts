/**
 * @fileoverview Which state codes outside the 50 states and DC — the four Island Areas and Puerto
 * Rico — each registered dataset vintage publishes values for, at the state and at the levels below
 * it that differ, and the guidance a resolved Island Area and a data call naming a state its vintage
 * does not publish carry.
 * @module mcp-server/tools/territory-coverage
 */

import {
  type GeoidReading,
  geoidLayout,
  splitGeoid,
  type Vintage,
} from '@/mcp-server/tools/geoid-layout.js';
import { formatYears } from '@/services/census-api/errors.js';
import { resolveStateFips } from '@/services/geography/us-states.js';
import { isWorkforceDataset } from '@/services/variable-cache/estimate-series.js';
import { DATASET_AVAILABLE_YEARS } from '@/services/variable-cache/variable-cache-service.js';

/** The territory state codes, each with the name the Census publishes it under. */
const TERRITORIES = {
  '60': 'American Samoa',
  '66': 'Guam',
  '69': 'the Commonwealth of the Northern Mariana Islands',
  '72': 'Puerto Rico',
  '78': 'the United States Virgin Islands',
} as const;

type TerritoryCode = keyof typeof TERRITORIES;

const isTerritory = (code: string): code is TerritoryCode => Object.hasOwn(TERRITORIES, code);

/** The four Island Areas — every territory code but Puerto Rico's. */
const ISLAND_AREAS: readonly TerritoryCode[] = ['60', '66', '69', '78'];
const ALL_TERRITORIES: readonly TerritoryCode[] = [...ISLAND_AREAS, '72'];

/** What one vintage's state listing holds of the territory codes. */
interface TerritoryCoverage {
  /** The codes a `for=state:*` request returns a row for. */
  readonly listed: readonly TerritoryCode[];
  /**
   * Set where the one listed territory is all the vintage covers, with no state in it: a county of
   * the territory and a tract of that county, to show as examples.
   */
  readonly oneArea?: { readonly county: string; readonly tract: string };
  /**
   * Listed codes that carry no values: a row whose every measure is null, or no row once a
   * measure is asked for.
   */
  readonly withoutValues?: readonly TerritoryCode[];
}

const span = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, offset) => from + offset);

const PUERTO_RICO: TerritoryCoverage = { listed: ['72'] };
const NO_TERRITORY: TerritoryCoverage = { listed: [] };
const GUAM_ALONE: TerritoryCoverage = {
  listed: ['66'],
  oneArea: { county: '010 (Guam)', tract: '950100' },
};
const VIRGIN_ISLANDS_ALONE: TerritoryCoverage = {
  listed: ['78'],
  oneArea: { county: '010 (St. Croix Island)', tract: '970100' },
};
const AMERICAN_SAMOA_ALONE: TerritoryCoverage = {
  listed: ['60'],
  oneArea: { county: '010 (Eastern District)', tract: '950100' },
};
const NORTHERN_MARIANAS_ALONE: TerritoryCoverage = {
  listed: ['69'],
  oneArea: { county: '110 (Saipan Municipality)', tract: '000200' },
};

/**
 * Every registered dataset vintage, measured on 2026-12-03 with one `get=NAME&for=state:*` request
 * per vintage, pep/charv 2025 on 2026-12-16 with `POP` requested for every state, and on 2026-12-31
 * the 2020 Island Areas files with the total population, and abscs and absnesd with every measure by
 * race, requested the same way. The listed cells carrying no values were found with a measure
 * requested for each listed code: acs/acs5/subject 2011 answers the Island Areas with nulls, and
 * acs/acs1/spp answers Puerto Rico — and in 2016 and 2017 the Island Areas — with nulls (2009, 2011)
 * or no row (from 2012).
 * timeseries/qwi/sa refuses `state:*` and was measured on 2026-12-31 by naming each code. Each vintage is spelled out rather than read from the dataset registry, so
 * a vintage added there has no entry until it is measured.
 */
const COVERAGE: ReadonlyArray<
  readonly [dataset: string, years: readonly number[], coverage: TerritoryCoverage]
> = [
  // State listings only; BELOW_STATE holds the levels that differ.
  ['acs/acs5', span(2009, 2024), PUERTO_RICO],
  ['acs/acs5/profile', span(2009, 2024), PUERTO_RICO],
  ['acs/acs5/subject', [2010, ...span(2012, 2024)], PUERTO_RICO],
  ['acs/acs5/subject', [2011], { listed: ALL_TERRITORIES, withoutValues: ISLAND_AREAS }],
  ['acs/acs1', [...span(2005, 2019), ...span(2021, 2025)], PUERTO_RICO],
  ['acs/acs1/profile', [...span(2005, 2019), ...span(2021, 2025)], PUERTO_RICO],
  ['acs/acs1/subject', [...span(2010, 2019), ...span(2021, 2025)], PUERTO_RICO],
  ['acs/acs5/cprofile', span(2015, 2024), PUERTO_RICO],
  ['acs/acs1/cprofile', [...span(2010, 2019), ...span(2021, 2025)], PUERTO_RICO],
  ['acs/acsse', [...span(2014, 2019), ...span(2021, 2025)], PUERTO_RICO],
  [
    'acs/acs1/spp',
    [2009, ...span(2011, 2015), 2018, 2019, ...span(2021, 2025)],
    { listed: ['72'], withoutValues: ['72'] },
  ],
  ['acs/acs1/spp', [2016, 2017], { listed: ALL_TERRITORIES, withoutValues: ALL_TERRITORIES }],
  ['pep/charv', [2023, 2025], PUERTO_RICO],
  ['pep/subcounty', [2010, 2020, 2025], NO_TERRITORY],
  ['pep/components', [2025], NO_TERRITORY],
  ['pep/components', [2026], PUERTO_RICO],
  // Every annual state file. A territory can sit in the office files of a year whose state file has no
  // total for it (BELOW_STATE).
  ['bps', span(1980, 1997), NO_TERRITORY],
  ['bps', span(1998, 2006), PUERTO_RICO],
  [
    'bps',
    [...span(2007, 2011), 2014, 2015, 2016, 2018, 2019, ...span(2021, 2024)],
    { listed: ['72', '78'] },
  ],
  ['bps', [2012, 2013, 2017, 2020], { listed: ['78'] }],
  ['bps', [2025], { listed: ['60', '72', '78'] }],
  ['bps', [2026], NO_TERRITORY],
  ['dec/pl', [2000, 2010, 2020], PUERTO_RICO],
  ['dec/sf1', [2000, 2010], PUERTO_RICO],
  ['dec/sf3', [2000], PUERTO_RICO],
  ['timeseries/poverty/saipe', [1989, 1993, ...span(1995, 2025)], NO_TERRITORY],
  // The district series has no state level. Puerto Rico appears as unified district 00030.
  ['timeseries/poverty/saipe/schdist', [1995, 1997, ...span(2000, 2025)], PUERTO_RICO],
  ['timeseries/poverty/saipe/schdist', [1999], NO_TERRITORY],
  ['timeseries/healthins/sahie', span(2006, 2024), NO_TERRITORY],
  ['timeseries/bds', span(1978, 2023), NO_TERRITORY],
  ['timeseries/qwi/sa', span(1990, 2009), NO_TERRITORY],
  ['timeseries/qwi/sa', span(2010, 2025), PUERTO_RICO],
  ['dec/dhc', [2020], PUERTO_RICO],
  ['dec/dp', [2020], PUERTO_RICO],
  ['dec/sdhc', [2020], PUERTO_RICO],
  ['dec/ddhca', [2020], PUERTO_RICO],
  ['dec/ddhcb', [2020], PUERTO_RICO],
  ['dec/dpgu', [2020], GUAM_ALONE],
  ['dec/dhcgu', [2020], GUAM_ALONE],
  ['dec/dpvi', [2020], VIRGIN_ISLANDS_ALONE],
  ['dec/dhcvi', [2020], VIRGIN_ISLANDS_ALONE],
  ['dec/dpas', [2020], AMERICAN_SAMOA_ALONE],
  ['dec/dhcas', [2020], AMERICAN_SAMOA_ALONE],
  ['dec/dpmp', [2020], NORTHERN_MARIANAS_ALONE],
  ['dec/dhcmp', [2020], NORTHERN_MARIANAS_ALONE],
  ['cbp', span(2012, 2023), { listed: ALL_TERRITORIES }],
  ['ecnbasic', [2012, 2017, 2022], NO_TERRITORY],
  ['nonemp', [...span(1997, 2007), ...span(2012, 2024)], NO_TERRITORY],
  ['abscs', span(2017, 2024), NO_TERRITORY],
  ['absnesd', span(2018, 2024), NO_TERRITORY],
  ['geoinfo', [2020, 2022], { listed: ALL_TERRITORIES }],
  ['geoinfo', [2021, 2023, 2024, 2025], PUERTO_RICO],
];

/**
 * The levels below the state whose rows hold other territories than the state listing does, or that
 * were read beside one that does. Measured on 2026-12-31: bps from every annual county file and West
 * region office file through 2025, the rest with one listing of the level under the five codes. A
 * level with no entry was not measured and reads as its vintage's state listing.
 */
const BELOW_STATE: ReadonlyArray<
  readonly [
    dataset: string,
    levels: readonly string[],
    years: readonly number[],
    listed: readonly TerritoryCode[],
  ]
> = [
  ['bps', ['county'], [1999, 2000], ['72', '78']],
  ['bps', ['county'], [...span(1990, 1998), ...span(2001, 2025)], []],
  ['bps', ['place'], span(1980, 2002), ['72', '78']],
  ['bps', ['place'], [2003, 2022], ['78']],
  ['bps', ['place'], [...span(2004, 2021), ...span(2023, 2025)], []],
  ['cbp', ['congressional district'], [2013, 2014], []],
  ['cbp', ['congressional district'], span(2015, 2023), ['72']],
  ['geoinfo', ['county'], [2020, 2022], ALL_TERRITORIES],
  ['geoinfo', ['county subdivision', 'place', 'tract', 'block group'], [2020], ALL_TERRITORIES],
  ['geoinfo', ['county subdivision', 'place', 'tract', 'block group'], [2022], ['72']],
  [
    'geoinfo',
    [
      'congressional district',
      'state legislative district (upper chamber)',
      'state legislative district (lower chamber)',
      'school district (unified)',
      'public use microdata area',
    ],
    [2020, 2022],
    ['72'],
  ],
];

const BY_VINTAGE = new Map(
  COVERAGE.flatMap(([dataset, years, coverage]) =>
    years.map((year) => [`${dataset} ${year}`, coverage] as const),
  ),
);

/**
 * The economic indicator files, read on 2026-12-31. Each holds its whole history with the same
 * geographies throughout, and gains a year every January, so it has one entry and no year list.
 */
const EVERY_YEAR: ReadonlyMap<string, TerritoryCoverage> = new Map([
  ['eits/resconst', NO_TERRITORY],
  ['eits/ressales', NO_TERRITORY],
  ['eits/marts', NO_TERRITORY],
  ['eits/hv', NO_TERRITORY],
  ['eits/bfs', PUERTO_RICO],
]);

const BY_LEVEL = new Map<string, TerritoryCoverage>(
  BELOW_STATE.flatMap(([dataset, levels, years, listed]) =>
    years.flatMap((year) =>
      levels.map((level) => [`${dataset} ${year} ${level}`, { listed }] as const),
    ),
  ),
);

/**
 * A vintage's territory coverage at `level`, lowercase as geography.json names it: what the level
 * lists where it was measured, else what the state listing does. Undefined for a vintage that was
 * never measured.
 */
export function territoryCoverage(
  { dataset, year }: Vintage,
  level = 'state',
): TerritoryCoverage | undefined {
  return (
    BY_LEVEL.get(`${dataset} ${year} ${level}`) ??
    BY_VINTAGE.get(`${dataset} ${year}`) ??
    EVERY_YEAR.get(dataset)
  );
}

const publishesValues = (coverage: TerritoryCoverage, code: TerritoryCode) =>
  coverage.listed.includes(code) && !coverage.withoutValues?.includes(code);

/** The levels of a vintage measured to carry `code`: the state first, then those below it. */
function levelsCarrying({ dataset, year }: Vintage, code: TerritoryCode): string[] {
  const atState = territoryCoverage({ dataset, year });
  return [
    ...(atState && publishesValues(atState, code) ? ['state'] : []),
    ...BELOW_STATE.flatMap(([name, levels, years, listed]) =>
      name === dataset && years.includes(year) && listed.includes(code) ? levels : [],
    ),
  ];
}

const PROFILE = '2020 population and housing profile';
const TABLES = '2020 population and housing tables';

/**
 * What a dataset holds, where its code does not say or a caller looking for population counts would
 * not find them.
 */
const CONTENTS: Readonly<Record<string, string>> = {
  geoinfo: 'land and water area',
  bps: 'building permits',
  'dec/dpgu': PROFILE,
  'dec/dhcgu': TABLES,
  'dec/dpvi': PROFILE,
  'dec/dhcvi': TABLES,
  'dec/dpas': PROFILE,
  'dec/dhcas': TABLES,
  'dec/dpmp': PROFILE,
  'dec/dhcmp': TABLES,
};

const AND = new Intl.ListFormat('en', { type: 'conjunction' });
const OR = new Intl.ListFormat('en', { type: 'disjunction' });

/**
 * The registered datasets whose vintages do (`publish` true) or do not publish values for `code`,
 * each named whole when every vintage agrees and with its agreeing years otherwise. A dataset of one
 * other area is in neither list, since nobody would look for `code` in it.
 */
function datasetsWhere(code: TerritoryCode, publish: boolean): string[] {
  return Object.entries(DATASET_AVAILABLE_YEARS).flatMap(([dataset, years]) => {
    const agreeing = years.filter((year) => {
      const coverage = territoryCoverage({ dataset, year });
      if (!coverage || (coverage.oneArea && !coverage.listed.includes(code))) return false;
      return levelsCarrying({ dataset, year }, code).length > 0 === publish;
    });
    if (agreeing.length === 0) return [];
    const named =
      agreeing.length === years.length
        ? dataset
        : `${dataset} ${dataset === 'bps' || isWorkforceDataset(dataset) ? formatYears(agreeing) : AND.format(agreeing.map(String))}`;
    const contents = CONTENTS[dataset];
    return [contents ? `${named} (${contents})` : named];
  });
}

/**
 * Where `code`'s values are, as a clause the territory's pronoun completes: the few datasets that
 * publish them, or every dataset but the few that do not — whichever list is shorter.
 */
function whereValues(code: TerritoryCode): string {
  const publishing = datasetsWhere(code, true);
  const missing = datasetsWhere(code, false);
  return publishing.length <= missing.length
    ? `of the datasets here, only ${AND.format(publishing)} ${publishing.length === 1 ? 'publishes' : 'publish'} values for`
    : `every dataset here but ${AND.format(missing)} publishes values for`;
}

const labelOf = (code: TerritoryCode) => `${TERRITORIES[code]} (state ${code})`;

/**
 * The note a resolved geography in an Island Area carries — the area itself or a place in it —
 * naming the few datasets with values there. Puerto Rico, the 50 states, and DC carry none.
 */
export function describeIslandArea(stateFips: string | undefined): string | undefined {
  if (stateFips === undefined || !isTerritory(stateFips) || !ISLAND_AREAS.includes(stateFips)) {
    return;
  }
  const label = labelOf(stateFips);
  return `${label.charAt(0).toUpperCase()}${label.slice(1)} is an Island Area: ${whereValues(stateFips)} it.`;
}

/** The state codes a data call named that its vintage publishes no values for, and why. */
interface TerritoryGap {
  /** The named codes the vintage publishes no values for at the level, in code order. */
  readonly codes: readonly string[];
  /** Where the values of those codes are, or that the vintage covers another area. */
  readonly text: string;
}

/** What a level's rows are called: a bps place is a permit office. */
const rowsAt = (dataset: string, level: string) =>
  dataset === 'bps' && level === 'place' ? 'permit office' : level;

/**
 * The levels of a vintage that carry a territory with no row at `level`, and the dataset's other
 * years that carry the level. No years are given for bps. Its early rows for Puerto Rico are one row
 * for the whole island and the Virgin Islands' are mostly unreported, so neither adds to the state
 * total.
 */
function otherwiseCarried(vintage: Vintage, level: string, code: TerritoryCode) {
  const { dataset } = vintage;
  const years = BELOW_STATE.flatMap(([name, below, listedIn, listed]) =>
    name === dataset && listed.includes(code) && below.includes(level) ? listedIn : [],
  );
  return { levels: levelsCarrying(vintage, code), years: dataset === 'bps' ? [] : years };
}

/**
 * The gap of codes the vintage publishes at another level and not at `level`, one sentence per group
 * carried at the same levels and years.
 */
function describeLevelGap(vintage: Vintage, level: string, codes: readonly TerritoryCode[]) {
  const { dataset, year } = vintage;
  const missing = level === 'state' ? 'state total' : `${rowsAt(dataset, level)} rows`;
  const carried = Map.groupBy(codes, (code) =>
    JSON.stringify(otherwiseCarried(vintage, level, code)),
  );
  return [...carried.values()].map((group) => {
    const { levels, years } = otherwiseCarried(vintage, level, group[0] as TerritoryCode);
    const published =
      levels.length === 1 && levels[0] === 'state'
        ? 'a state total'
        : `${AND.format(levels.map((name) => rowsAt(dataset, name)))} rows`;
    const otherYears = years.length
      ? `, or ${years.length === 1 ? 'year' : 'years'} ${formatYears(years)} for ${missing}`
      : '';
    return `${dataset} (${year}) publishes ${published} but no ${missing} for ${AND.format(group.map(labelOf))}: use geography_level ${OR.format(levels.map((name) => `"${name}"`))}${otherYears}.`;
  });
}

/**
 * The state codes a data call named — as a state-level code, a parent, or a GEOID's state — that
 * `vintage` publishes no values for at `level`, with where their values are: the other datasets for
 * a territory the vintage leaves out altogether, and the vintage's other levels for one it carries
 * there. On a vintage covering one area, any other state is named as outside it. Everywhere
 * else codes of the 50 states and DC explain nothing, as do codes the level publishes and a vintage
 * the table never measured, and leave the caller's other guidance to stand.
 */
export function describeTerritoryGap(
  vintage: Vintage,
  level: string,
  stateCodes: readonly string[],
): TerritoryGap | undefined {
  const coverage = territoryCoverage(vintage, level);
  const atState = territoryCoverage(vintage);
  if (!coverage || !atState) return;
  const named = [...new Set(stateCodes)].sort();
  const territories = named.filter(isTerritory).filter((code) => !publishesValues(coverage, code));
  // Two digits, since a code of another width is a mistyped one rather than another state's.
  const outside = atState.oneArea
    ? named.filter((code) => /^\d{2}$/.test(code) && !isTerritory(code))
    : [];
  if (territories.length + outside.length === 0) return;

  const lead = `${vintage.dataset} (${vintage.year})`;
  const [absent, elsewhere] = [
    territories.filter((code) => levelsCarrying(vintage, code).length === 0),
    territories.filter((code) => levelsCarrying(vintage, code).length > 0),
  ];
  const text = [
    ...(outside.length > 0
      ? [
          `${lead} covers only ${AND.format(atState.listed.map(labelOf))}, so it has no rows for ${outside.length === 1 ? 'state' : 'states'} ${OR.format(outside)}. census_list_datasets lists the datasets that cover the states.`,
        ]
      : []),
    ...absent.map(
      (code) => `${lead} publishes no values for ${labelOf(code)}: ${whereValues(code)} it.`,
    ),
    ...describeLevelGap(vintage, level, elsewhere),
  ].join(' ');
  return { codes: [...outside, ...territories].sort(), text };
}

/**
 * Example codes by geography level on a vintage that covers one area, for census_list_geographies.
 * Undefined where the vintage covers the states, whose usual examples hold.
 */
export function oneAreaExamples(vintage: Vintage): ReadonlyMap<string, string> | undefined {
  const { listed = [], oneArea } = territoryCoverage(vintage) ?? {};
  const [code] = listed;
  if (!oneArea || !code) return;
  return new Map([
    ['state', `${code} (${TERRITORIES[code].replace(/^the /, '')})`],
    ...Object.entries(oneArea),
  ]);
}

/** What the territory table says about the items a data call found nothing for. */
export interface TerritoryMisses<T> {
  /** Where the values of the unpublished territories the items name are. */
  readonly text: string;
  /**
   * The items the table does not explain — in a state the level publishes, or naming no state — in
   * input order; empty when it explains every one.
   */
  readonly unexplained: readonly T[];
}

/**
 * The territory gap over the items a data call found nothing for at `level`, each read for the state
 * code it names (`stateOf` answers undefined for one that names none). Undefined when the table
 * explains no item, so the caller's other guidance stands untouched.
 */
export function explainTerritoryMisses<T>(
  vintage: Vintage,
  level: string,
  items: readonly T[],
  stateOf: (item: T) => string | undefined,
): TerritoryMisses<T> | undefined {
  const gap = describeTerritoryGap(
    vintage,
    level,
    items.flatMap((item) => stateOf(item) ?? []),
  );
  if (!gap) return;
  const explained = (item: T) => gap.codes.includes(stateOf(item) ?? '');
  return { text: gap.text, unexplained: items.filter((item) => !explained(item)) };
}

/**
 * The state codes a `geography_fips` reading names: each code at the state level; below it, the
 * concrete state the call is scoped by — given, or read from its GEOIDs — and the state of each
 * full GEOID member (whether conflicting with the scope or spanning states). `level` is lowercase,
 * as geography.json names it.
 */
export function statesNamedBy(
  level: string,
  reading: GeoidReading,
  vintage: Vintage = { dataset: '', year: 0 },
): string[] {
  if (level === 'state') return reading.members.map((member) => member.sent);
  return [
    ...new Set(
      [
        reading.scope.state,
        ...reading.members.map(
          (member) =>
            member.conflict?.geoid.parents.state ??
            splitGeoid(level, member.given, vintage)?.parents.state,
        ),
      ].filter((code): code is string => code !== undefined && code !== '*'),
    ),
  ];
}

/**
 * The state code a comparison's `geographies` entry names: the entry itself at the state level, by
 * code or name; at a level inside a state, its GEOID's state or the one its name ends in after a
 * comma or semicolon ("Ponce Municipio, PR"). A bare final word is no state, since "District VI"
 * would read as the Virgin Islands. Undefined for a bare level code and at any other level.
 */
export function stateNamedByEntry(
  level: string,
  entry: string,
  vintage: Vintage,
): string | undefined {
  if (level === 'state') return resolveStateFips(entry) ?? entry;
  if (geoidLayout(level)?.parents[0] !== 'state') return;
  const separator = Math.max(entry.lastIndexOf(','), entry.lastIndexOf(';'));
  return (
    splitGeoid(level, entry, vintage)?.parents.state ??
    (separator < 0 ? undefined : resolveStateFips(entry.slice(separator + 1)))
  );
}
