/**
 * @fileoverview Which state codes outside the 50 states and DC — the four Island Areas and Puerto
 * Rico — each registered dataset vintage publishes values for, and the guidance a resolved Island
 * Area and a data call naming a state its vintage does not publish carry.
 * @module mcp-server/tools/territory-coverage
 */

import { type GeoidReading, splitGeoid, type Vintage } from '@/mcp-server/tools/geoid-layout.js';
import { formatYears } from '@/services/census-api/errors.js';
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
   * Listed codes that carry no values: a row whose every measure is null, or no row once a
   * measure is asked for.
   */
  readonly withoutValues?: readonly TerritoryCode[];
}

const span = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, offset) => from + offset);

const PUERTO_RICO: TerritoryCoverage = { listed: ['72'] };
const NO_TERRITORY: TerritoryCoverage = { listed: [] };

/**
 * Every registered dataset vintage, measured on 2026-12-03 with one `get=NAME&for=state:*` request
 * per vintage, and pep/charv 2025 on 2026-12-16 with `POP` requested for every state. The listed
 * cells carrying no values were found with a measure requested for each listed code:
 * acs/acs5/subject 2011 answers the Island Areas with nulls, and acs/acs1/spp answers Puerto Rico —
 * and in 2016 and 2017 the Island Areas — with nulls (2009, 2011) or no row (from 2012). Each
 * vintage is spelled out rather than read from the dataset registry, so a vintage added there has
 * no entry until it is measured.
 */
const COVERAGE: ReadonlyArray<
  readonly [dataset: string, years: readonly number[], coverage: TerritoryCoverage]
> = [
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
  // A territory can appear in office files even when no statewide total was released.
  [
    'bps',
    [...span(1980, 2003), ...span(2007, 2011), 2014, 2015, 2016, 2018, 2019, ...span(2021, 2024)],
    { listed: ['72', '78'] },
  ],
  ['bps', [2012, 2013, 2017, 2020], { listed: ['78'] }],
  ['bps', span(2004, 2006), PUERTO_RICO],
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
  ['dec/dhc', [2020], PUERTO_RICO],
  ['dec/dp', [2020], PUERTO_RICO],
  ['dec/sdhc', [2020], PUERTO_RICO],
  ['dec/ddhca', [2020], PUERTO_RICO],
  ['dec/ddhcb', [2020], PUERTO_RICO],
  ['cbp', span(2012, 2023), { listed: ALL_TERRITORIES }],
  ['ecnbasic', [2012, 2017, 2022], NO_TERRITORY],
  ['nonemp', [...span(1997, 2007), ...span(2012, 2024)], NO_TERRITORY],
  ['geoinfo', [2020, 2022], { listed: ALL_TERRITORIES }],
  ['geoinfo', [2021, 2023, 2024, 2025], PUERTO_RICO],
];

const BY_VINTAGE = new Map(
  COVERAGE.flatMap(([dataset, years, coverage]) =>
    years.map((year) => [`${dataset} ${year}`, coverage] as const),
  ),
);

/** A vintage's territory coverage; undefined for a vintage that was never measured. */
export function territoryCoverage({ dataset, year }: Vintage): TerritoryCoverage | undefined {
  return BY_VINTAGE.get(`${dataset} ${year}`);
}

const publishesValues = (coverage: TerritoryCoverage, code: TerritoryCode) =>
  coverage.listed.includes(code) && !coverage.withoutValues?.includes(code);

/** What a dataset holds, where a caller looking for population counts would not find them. */
const CONTENTS: Readonly<Record<string, string>> = {
  geoinfo: 'land and water area',
  bps: 'building permits',
};

const AND = new Intl.ListFormat('en', { type: 'conjunction' });
const OR = new Intl.ListFormat('en', { type: 'disjunction' });

/**
 * The registered datasets whose vintages do (`publish` true) or do not publish values for `code`,
 * each named whole when every vintage agrees and with its agreeing years otherwise.
 */
function datasetsWhere(code: TerritoryCode, publish: boolean): string[] {
  return Object.entries(DATASET_AVAILABLE_YEARS).flatMap(([dataset, years]) => {
    const agreeing = years.filter((year) => {
      const coverage = territoryCoverage({ dataset, year });
      return coverage !== undefined && publishesValues(coverage, code) === publish;
    });
    if (agreeing.length === 0) return [];
    const named =
      agreeing.length === years.length
        ? dataset
        : `${dataset} ${dataset === 'bps' ? formatYears(agreeing) : AND.format(agreeing.map(String))}`;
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
  /** The named codes the vintage publishes no values for, in code order. */
  readonly codes: readonly string[];
  /** One sentence per group of codes whose values sit in the same datasets. */
  readonly text: string;
}

/**
 * The territory codes among the state codes a data call named — as a state-level code, a parent,
 * or a GEOID's state — that `vintage` publishes no values for, with where their values are. Codes
 * the vintage publishes, codes of the 50 states and DC, and a vintage the table never measured
 * explain nothing, and leave the caller's other guidance to stand.
 */
export function describeTerritoryGap(
  vintage: Vintage,
  stateCodes: readonly string[],
): TerritoryGap | undefined {
  const coverage = territoryCoverage(vintage);
  if (!coverage) return;
  const codes = [...new Set(stateCodes)]
    .filter((code): code is TerritoryCode => isTerritory(code) && !publishesValues(coverage, code))
    .sort();
  if (codes.length === 0) return;
  // Codes whose values sit in the same datasets share one sentence.
  const groups = new Map<string, TerritoryCode[]>();
  for (const code of codes) {
    const where = whereValues(code);
    groups.set(where, [...(groups.get(where) ?? []), code]);
  }
  const text = [...groups]
    .map(
      ([where, group]) =>
        `${vintage.dataset} (${vintage.year}) publishes no values for ${OR.format(group.map(labelOf))}: ${where} ${group.length === 1 ? 'it' : 'them'}.`,
    )
    .join(' ');
  return { codes, text };
}

/** What the territory table says about the items a data call found nothing for. */
export interface TerritoryMisses<T> {
  /** Where the values of the unpublished territories the items name are. */
  readonly text: string;
  /**
   * The items the table does not explain — in a state the vintage publishes, or naming no state —
   * in input order; empty when it explains every one.
   */
  readonly unexplained: readonly T[];
}

/**
 * The territory gap over the items a data call found nothing for, each read for the state code it
 * names (`stateOf` answers undefined for one that names none). Undefined when the table explains
 * no item, so the caller's other guidance stands untouched.
 */
export function explainTerritoryMisses<T>(
  vintage: Vintage,
  items: readonly T[],
  stateOf: (item: T) => string | undefined,
): TerritoryMisses<T> | undefined {
  const gap = describeTerritoryGap(
    vintage,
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
