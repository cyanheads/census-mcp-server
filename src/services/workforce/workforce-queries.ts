/**
 * @fileoverview Quarterly Workforce Indicators queries. The endpoint returns codes alone, refuses or
 * shortens some `*` listings, and answers an unpublished combination with nothing. This adds the
 * names and labels, lists areas from the LEHD files, and says why a query came back empty.
 * @module services/workforce/workforce-queries
 */

import type { CensusApiService } from '@/services/census-api/census-api-service.js';
import {
  type CensusRequestContext as Context,
  censusRemainingMs,
  isCensusCallDeadline,
} from '@/services/census-api/census-request.js';
import type { CensusDataRow, CensusPredicateValue } from '@/services/census-api/types.js';
import { CBSA } from '@/services/census-files/permits.js';
import { nameWithState, STATE_FIPS_TO_ABBR, US_STATES } from '@/services/geography/us-states.js';
import {
  DATASET_AVAILABLE_YEARS,
  describeNaicsSectorRange,
  latestYearOf,
} from '@/services/variable-cache/variable-cache-service.js';
import { fetchLehdLabels } from './lehd-labels.js';
import { LookupCache } from './lookup-cache.js';
import {
  DEFAULT_DIMENSIONS,
  isWorkforceDimension,
  namedCodes,
  publishesCategory,
  TIME_COLUMNS,
  totalCodeOf,
} from './workforce-dimensions.js';

/** A query as the data tools send it, its predicates in the dataset's own spelling. */
export type WorkforceQuery = Parameters<CensusApiService['queryData']>[0];

export interface WorkforceResult {
  /** Requested states with no row, in code order. Set only when other states have rows. */
  missingStates: readonly string[];
  /** What the rows leave out, each a sentence for the response notice. */
  notices: readonly string[];
  rows: CensusDataRow[];
}

/** One dimension's codes for census_list_predicate_values. */
interface WorkforceDimensionList {
  notice?: string;
  /** `lehd_label_file`, or `dataset_catalog` for the years. */
  source: 'dataset_catalog' | 'lehd_label_file';
  values: CensusPredicateValue[];
}

type Labels = ReadonlyMap<string, string>;

/** The states the dataset can answer for. Naming an Island Area fails the whole request with a 500. */
const STATES: Labels = new Map(
  US_STATES.filter(({ fips }) => !['60', '66', '69', '78'].includes(fips)).map(({ fips, name }) => [
    fips,
    name,
  ]),
);

const WORKFORCE_AREA = 'workforce investment area';

/** Digits of an area's own code, which follows the state code in the LEHD area files. */
const AREA_WIDTHS: ReadonlyMap<string, number> = new Map([
  ['county', 3],
  [CBSA, 5],
  [WORKFORCE_AREA, 6],
]);

const QUARTERS = ['1', '2', '3', '4'];

/** The status of a measure whose inputs are not all published, "Data not available to compute". */
const NOT_COMPUTED = '-1';

const AND = new Intl.ListFormat('en', { type: 'conjunction' });
const OR = new Intl.ListFormat('en', { type: 'disjunction' });

const quote = (code: string) => `"${code}"`;
const stateLabel = (code: string) => `${STATES.get(code) ?? 'state'} (${code})`;
const levelOf = (query: WorkforceQuery) => query.geographyLevel.trim().toLowerCase();
const codesOf = (query: WorkforceQuery) => [
  ...new Set(query.geographyFips.split(',').flatMap((code) => code.trim() || [])),
];

/** Dimensions a query breaks down: named in `variables`, or a predicate of `*` or several codes. */
function brokenDown({ predicates = {}, variables }: WorkforceQuery, code: string): boolean {
  const value = predicates[code];
  return value === undefined ? variables.includes(code) : value === '*' || Array.isArray(value);
}

/** A category the query asks for that has no row, and whether that alone empties the result. */
interface Unpublished {
  empties: boolean;
  text: string;
}

/**
 * Why a firm age or size category has no row, or undefined when the query meets each rule. Both are
 * published for private employers alone, one at a time, and below the state only by sector. The
 * total of either still has a row, so only a query that leaves the total out comes back empty.
 */
function firmRule(query: WorkforceQuery): Unpublished | undefined {
  const { predicates = {} } = query;
  const withoutTotal = (code: string) => {
    const codes = namedCodes(predicates[code]);
    return codes.length > 0 && !codes.includes(totalCodeOf(code) ?? '');
  };
  const asked = ['firmage', 'firmsize'].filter(
    (code) => brokenDown(query, code) || withoutTotal(code),
  );
  if (asked.length === 0) return;
  const { ownercode } = predicates;
  const enumerated =
    ownercode === '*' || (ownercode === undefined && query.variables.includes('ownercode'));
  if (!enumerated && !namedCodes(ownercode).includes('A05'))
    return {
      empties: asked.some(withoutTotal),
      text: `${AND.format(asked)} ${asked.length === 1 ? 'is' : 'are'} published only for private employers, so add ownercode "A05" to predicates.`,
    };
  if (asked.length === 2)
    return {
      empties: asked.every(withoutTotal),
      text: 'firmage and firmsize are published one at a time, so leave one of them unset.',
    };
  const industries = namedCodes(predicates.industry);
  const isDetailed = (code: string) => /^\d{3,}$/.test(code);
  if (levelOf(query) === 'state' || !industries.some(isDetailed)) return;
  return {
    empties: asked.every(withoutTotal) && industries.every(isDetailed),
    text: `${asked[0]} is published below the state level only for whole sectors, so use a two-digit industry or its range, or query the state.`,
  };
}

export class WorkforceQueries {
  private readonly api: Pick<CensusApiService, 'queryData'>;
  private readonly labels = new LookupCache<Labels>('census-workforce-labels');
  private readonly periods = new LookupCache<ReadonlyMap<string, readonly [string, string]>>(
    'census-workforce-periods',
  );

  constructor(api: Pick<CensusApiService, 'queryData'>) {
    this.api = api;
  }

  /**
   * Rows with their names, labels and filter defaults. A name or label that cannot be read leaves
   * the code in its place and a notice, while a `*` that cannot be expanded fails the call.
   */
  async query(query: WorkforceQuery, ctx: Context): Promise<WorkforceResult> {
    const level = levelOf(query);
    const { dataset, year, predicates = {} } = query;
    const codes = await this.targets(query, ctx);
    if (codes.length === 0) return { rows: [], notices: [], missingStates: [] };

    const defaulted = DEFAULT_DIMENSIONS.filter(
      (code) => predicates[code] === undefined && !brokenDown(query, code),
    );
    const labelled = [
      'quarter',
      ...defaulted,
      ...(query.wildcardColumns ?? []).map(({ code }) => code).filter(isWorkforceDimension),
    ];
    const [rows, names, tables] = await Promise.all([
      this.api.queryData({ ...query, geographyFips: codes.join(',') }, ctx),
      this.optional(this.names(query, ctx), ctx, query),
      Promise.all(
        labelled.map(
          async (code) => [code, await this.optionalDimension(code, query, ctx)] as const,
        ),
      ),
    ]);
    ctx.signal.throwIfAborted();
    censusRemainingMs(ctx, query);
    if (rows.length === 0) return { rows, notices: [], missingStates: [] };

    const labels = new Map(tables);
    const appliedFilters = Object.fromEntries(
      defaulted.map((code) => {
        const total = totalCodeOf(code) ?? '';
        return [code, labels.get(code)?.get(total) ?? total];
      }),
    );
    const unnamed = new Set<string>();
    const described = rows.map((row): CensusDataRow => {
      const name = names?.get(row.geographyGeoid);
      if (name === undefined) unnamed.add(row.geographyGeoid);
      const record = Object.entries(row.record ?? {}).map(([code, value]) => [
        code,
        { code: value.code, label: labels.get(code)?.get(value.code) ?? value.label },
      ]);
      return {
        ...row,
        geographyName: name ?? row.geographyGeoid,
        ...(defaulted.length > 0 && { appliedFilters }),
        record: Object.fromEntries(record),
      };
    });

    const returned = new Set(rows.map((row) => row.geographyFips));
    const missingStates =
      level === 'state' ? codes.filter((code) => !returned.has(code)).sort() : [];
    const unread = tables.flatMap(([code, table]) => (table ? [] : [code]));
    const stamp = `${dataset} (${year})`;
    const hasRow = (code: string, value: string) =>
      rows.some((row) => row.record?.[code]?.code === value);
    const missingQuarters =
      predicates.quarter === undefined ? QUARTERS.filter((code) => !hasRow('quarter', code)) : [];
    // A measure drawn from the quarters around it: TurnOvrS lacks the newest quarter and the one before.
    const uncomputed = query.variables.filter((code) =>
      rows.every((row) => row.variables[code]?.flag?.code === NOT_COMPUTED),
    );
    // A listed category with no row is explained as an empty result is.
    const dropped = Object.entries(predicates).some(
      ([code, value]) =>
        isWorkforceDimension(code) &&
        Array.isArray(value) &&
        value.some((category) => !hasRow(code, category)),
    );
    const unpublished = dropped
      ? await this.unpublishedCategories(query, ctx)
      : [firmRule(query) ?? []].flat();
    return {
      rows: described,
      missingStates,
      notices: [
        ...(missingStates.length > 0
          ? [
              `${stamp} returned no row for ${AND.format(missingStates.map(stateLabel))}. States start and stop publishing at different quarters, and a category can be unpublished in one state. Query one of them alone to see the quarters it covers.`,
            ]
          : []),
        ...(names === undefined
          ? [
              `The names of these geographies could not be read for ${stamp}, so geography_name holds each full GEOID.`,
            ]
          : unnamed.size > 0
            ? [
                `No name is published for ${AND.format([...unnamed].sort())}, so geography_name holds the full GEOID.`,
              ]
            : []),
        ...(unread.length > 0
          ? [
              `The labels of ${AND.format(unread)} could not be read for ${stamp}, so record and applied_filters show codes for ${unread.length === 1 ? 'it' : 'them'}.`,
            ]
          : []),
        ...(missingQuarters.length > 0
          ? [
              `${stamp} returned no row for ${missingQuarters.length === 1 ? 'quarter' : 'quarters'} ${AND.format(missingQuarters)}, which can be outside the range the state publishes.`,
            ]
          : []),
        ...(uncomputed.length > 0
          ? [
              `${AND.format(uncomputed)} ${uncomputed.length === 1 ? 'has' : 'have'} no value on any row, because the data to compute ${uncomputed.length === 1 ? 'it is' : 'them is'} not available. A measure drawn from the quarters before or after is missing at the start and end of a state's published range, so try an earlier or later quarter.`,
            ]
          : []),
        ...unpublished.map(({ text }) => text),
      ],
    };
  }

  /**
   * Why `query` returned no row, and what to change: a category this dataset does not publish at the
   * level, a code it does not list, or a period outside the state's published quarters. Reads the
   * published quarters only when no category or code accounts for the whole result. Says nothing
   * about a state the territory table covers.
   */
  async explainEmpty(query: WorkforceQuery, ctx: Context): Promise<string> {
    const level = levelOf(query);
    const unpublished = await this.unpublishedCategories(query, ctx);
    const reasons = unpublished.map(({ text }) => text);
    if (unpublished.some(({ empties }) => empties)) return reasons.join(' ');

    const codes = codesOf(query);
    const named = level === 'state' ? codes : [query.parentFips ?? ''];
    const states = named.filter((code) => STATES.has(code));
    if (states.length === 0) {
      const unknown = named.filter((code) => code !== '*' && !(code in STATE_FIPS_TO_ABBR));
      if (unknown.length > 0)
        reasons.push(
          `${OR.format(unknown.map(quote))} is not a state code. Use a two-digit state FIPS code, such as "06".`,
        );
      return reasons.join(' ');
    }
    const unlisted = await this.unlistedAreas(query, codes, ctx);
    if (unlisted) reasons.push(unlisted.text);
    if (unlisted?.empties) return reasons.join(' ');

    const periods = await this.optional(this.publishedPeriods(states, query, ctx), ctx, query);
    const advice =
      'A valid category can also be unpublished for this geography or beside the other predicates, so try fewer predicates.';
    if (!periods)
      return [
        ...reasons,
        `Each state starts and stops publishing at its own quarter, and the quarters for ${AND.format(states.map(stateLabel))} could not be read.`,
        advice,
      ].join(' ');
    const quarters = namedCodes(query.predicates?.quarter);
    const asked = (quarters.length > 0 ? quarters : QUARTERS).map(
      (quarter) => `${query.year}-Q${quarter}`,
    );
    const outside = states.filter((state) => {
      const period = periods.get(state);
      return !period || asked.every((quarter) => quarter < period[0] || quarter > period[1]);
    });
    const spans = states.map((state) => {
      const period = periods.get(state);
      return period
        ? `${stateLabel(state)} is published from ${period[0]} through ${period[1]}.`
        : `No published quarter was found for ${stateLabel(state)}.`;
    });
    return [
      ...reasons,
      ...spans,
      ...(outside.some((state) => periods.has(state))
        ? [`Choose a quarter in ${states.length === 1 ? 'that range' : 'those ranges'}.`]
        : []),
      ...(outside.length < states.length ? [advice] : []),
    ].join(' ');
  }

  /**
   * The codes of a dimension, or undefined when `code` is not one. Years come from the catalog and
   * every other list from LEHD's label file, less the codes this dataset never publishes.
   */
  async listDimension(
    code: string,
    scope: { dataset: string; year: number },
    ctx: Context,
  ): Promise<WorkforceDimensionList | undefined> {
    if (code === 'year')
      return {
        source: 'dataset_catalog',
        values: (DATASET_AVAILABLE_YEARS[scope.dataset] ?? []).map((year) => ({
          code: `${year}`,
          label: `${year}`,
        })),
        notice:
          'States start and stop publishing at different quarters, so a state can lack some of these years.',
      };
    if (!TIME_COLUMNS.has(code) && !isWorkforceDimension(code)) return;
    const labels = await this.dimension(code, scope, ctx, 'required');
    const values = [...labels]
      .filter(([value]) => TIME_COLUMNS.has(code) || publishesCategory(code, value))
      .map(([value, label]) => ({ code: value, label }))
      .sort((a, b) => a.code.localeCompare(b.code));
    const notice =
      values.length === 1
        ? `${scope.dataset} publishes ${code} at this one value.`
        : DIMENSION_NOTICES.get(code);
    return { source: 'lehd_label_file', values, ...(notice && { notice }) };
  }

  /** The codes to send. A `*` is expanded where the endpoint refuses it or drops areas from it. */
  private async targets(query: WorkforceQuery, ctx: Context): Promise<string[]> {
    const level = levelOf(query);
    const codes = codesOf(query);
    const every = codes.includes('*');
    if (level === 'state')
      return every ? [...STATES.keys()] : codes.filter((code) => STATES.has(code));
    const { parentFips = '' } = query;
    if (!STATES.has(parentFips)) return [];
    if (!every) return codes;
    if (level === 'county') return ['*'];
    return this.areaCodes(await this.areas(parentFips, query, ctx, 'required'), level);
  }

  /** The level codes in a state's area file, told apart by the width of the full code. */
  private areaCodes(areas: Labels, level: string): string[] {
    const width = 2 + (AREA_WIDTHS.get(level) ?? 0);
    return [...areas.keys()]
      .filter((geoid) => geoid.length === width)
      .map((geoid) => geoid.slice(2));
  }

  /** Requested area codes the state does not list, worded with what to send instead. */
  private async unlistedAreas(
    query: WorkforceQuery,
    codes: readonly string[],
    ctx: Context,
  ): Promise<Unpublished | undefined> {
    const level = levelOf(query);
    const { parentFips = '' } = query;
    const width = AREA_WIDTHS.get(level);
    if (width === undefined || codes.includes('*')) return;
    const areas = await this.optional(this.areas(parentFips, query, ctx, 'optional'), ctx, query);
    if (!areas) return;
    const listed = new Set(this.areaCodes(areas, level));
    const unlisted = codes.filter((code) => !listed.has(code));
    if (unlisted.length === 0) return;
    const [first = ''] = unlisted;
    const own = first.startsWith(parentFips) ? first.slice(2) : '';
    const step = listed.has(own)
      ? `Send ${quote(own)}, without the state code.`
      : `Codes at this level have ${width} digits, such as ${quote([...listed][0] ?? '')}, and "*" lists them all.`;
    return {
      empties: unlisted.length === codes.length,
      text: `${stateLabel(parentFips)} has no ${level} coded ${OR.format(unlisted.map(quote))}. ${step}`,
    };
  }

  /** Each reason a predicate's category cannot return a row at the level, worded with the fix. */
  private async unpublishedCategories(query: WorkforceQuery, ctx: Context): Promise<Unpublished[]> {
    const { dataset, year, predicates = {} } = query;
    const found: Unpublished[] = [];
    for (const [dimension, value] of Object.entries(predicates)) {
      if (!isWorkforceDimension(dimension)) continue;
      const codes = namedCodes(value);
      const known = await this.optionalDimension(dimension, query, ctx);
      const reasons: string[] = [];
      const unknown = codes.filter((code) => known !== undefined && !known.has(code));
      const ranges = unknown.map((code) =>
        dimension === 'industry' ? describeNaicsSectorRange(dataset, year, dimension, code) : '',
      );
      reasons.push(...ranges.filter(Boolean));
      const unexplained = unknown.filter((_, index) => !ranges[index]);
      if (unexplained.length > 0) {
        const comma = unexplained.some((code) => code.includes(','))
          ? ' A comma is read as part of one code.'
          : '';
        reasons.push(
          `${dimension} has no code ${OR.format(unexplained.map(quote))}.${comma} census_list_predicate_values lists its codes.`,
        );
      }
      const rest = codes.filter((code) => !unknown.includes(code));
      const withheld = rest.filter((code) => !publishesCategory(dimension, code));
      if (withheld.length > 0)
        reasons.push(
          `${dataset} does not publish ${dimension} ${OR.format(withheld.map(quote))}. Leave ${dimension} unset, or pick a code from census_list_predicate_values.`,
        );
      const statesOnly = dimension === 'industry' && levelOf(query) !== 'state';
      const detailed = rest.filter(
        (code) => statesOnly && /^\d{5,6}$/.test(code) && !withheld.includes(code),
      );
      if (detailed.length > 0) {
        const parents = new Set(detailed.map((code) => code.slice(0, 4)));
        const alternative =
          known && [...parents].every((code) => known.has(code))
            ? OR.format([...parents].map(quote))
            : 'a published industry with at most four digits';
        reasons.push(
          `Five- and six-digit industries are published for states only. Use ${alternative}, or query the state.`,
        );
      }
      if (reasons.length > 0)
        found.push({
          empties: unknown.length + withheld.length + detailed.length === codes.length,
          text: reasons.join(' '),
        });
    }
    const firm = firmRule(query);
    return firm ? [...found, firm] : found;
  }

  /** The first and last quarter with end-of-quarter employment, per state. */
  private publishedPeriods(
    states: readonly string[],
    scope: { dataset: string; year: number },
    ctx: Context,
  ): Promise<ReadonlyMap<string, readonly [string, string]>> {
    const { dataset } = scope;
    const years = DATASET_AVAILABLE_YEARS[dataset] ?? [];
    const [first] = years;
    const last = latestYearOf(dataset);
    return this.periods.read(states.join(','), ctx, 'optional', async (deadlineMs) => {
      const rows = await this.api.queryData(
        {
          dataset,
          year: last,
          time: `from ${first} to ${last}`,
          geographyLevel: 'state',
          geographyFips: states.join(','),
          variables: ['EmpEnd'],
          deadlineMs,
          siblingLookup: false,
        },
        ctx,
      );
      const periods = new Map<string, readonly [string, string]>();
      const requested = new Set(states);
      for (const { geographyFips, record, variables } of rows) {
        if (
          !requested.has(geographyFips) ||
          variables.EmpEnd?.estimate == null ||
          !record?.year ||
          !record.quarter ||
          !years.includes(Number(record.year.code))
        )
          continue;
        const quarter = `${record.year.code}-Q${record.quarter.code}`;
        const [from, to] = periods.get(geographyFips) ?? [quarter, quarter];
        periods.set(geographyFips, [quarter < from ? quarter : from, quarter > to ? quarter : to]);
      }
      if (!periods.size) throw new Error('No usable state publication history');
      return periods;
    });
  }

  /** Full GEOID to name. County names come from geoinfo, as LEHD's repeat (two `Fairfax, VA`). */
  private async names(query: WorkforceQuery, ctx: Context): Promise<Labels> {
    const level = levelOf(query);
    const { parentFips = '' } = query;
    if (level === 'state') return STATES;
    if (level !== 'county') {
      const areas = await this.areas(parentFips, query, ctx, 'optional');
      return level === WORKFORCE_AREA
        ? new Map([...areas].map(([geoid, name]) => [geoid, nameWithState(name, geoid)]))
        : areas;
    }
    return this.labels.read(`county|${parentFips}`, ctx, 'optional', async (deadlineMs) => {
      const counties = await this.api.queryData(
        {
          dataset: 'geoinfo',
          year: latestYearOf('geoinfo'),
          geographyLevel: 'county',
          geographyFips: '*',
          parentFips,
          variables: [],
          deadlineMs,
          siblingLookup: false,
        },
        ctx,
      );
      const names = new Map<string, string>();
      for (const { geographyGeoid, geographyName } of counties) {
        if (
          geographyGeoid.startsWith(parentFips) &&
          /^\d{5}$/.test(geographyGeoid) &&
          geographyName.trim()
        )
          names.set(geographyGeoid, geographyName);
      }
      if (!names.size) throw new Error('No usable county directory');
      return names;
    });
  }

  private areas(
    state: string,
    scope: { dataset: string; year: number },
    ctx: Context,
    kind: 'required' | 'optional',
  ): Promise<Labels> {
    return this.labels.read(`areas|${state}`, ctx, kind, (deadlineMs) =>
      fetchLehdLabels({ stateAbbr: STATE_FIPS_TO_ABBR[state] ?? state }, scope, ctx, deadlineMs),
    );
  }

  private dimension(
    code: string,
    scope: { dataset: string; year: number },
    ctx: Context,
    kind: 'required' | 'optional',
  ): Promise<Labels> {
    return this.labels.read(`dimension|${code}`, ctx, kind, (deadlineMs) =>
      fetchLehdLabels({ dimension: code }, scope, ctx, deadlineMs),
    );
  }

  private optionalDimension(code: string, query: WorkforceQuery, ctx: Context) {
    return this.optional(this.dimension(code, query, ctx, 'optional'), ctx, query);
  }

  /** A lookup the numbers stand without. The caller's cancellation and the call budget still end it. */
  private async optional<T>(
    lookup: Promise<T>,
    ctx: Context,
    scope: WorkforceQuery,
  ): Promise<T | undefined> {
    try {
      return await lookup;
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (isCensusCallDeadline(error)) throw error;
      censusRemainingMs(ctx, scope);
      return;
    }
  }
}

/** What a dimension's codes leave unsaid. */
const DIMENSION_NOTICES: ReadonlyMap<string, string> = new Map([
  [
    'industry',
    'Five- and six-digit industries are published for states only. Counties, metro areas and workforce areas stop at four digits. A geography can lack an industry listed here.',
  ],
  [
    'ownercode',
    'A00 leaves out federal jobs. A05 is private employers alone, and firmage and firmsize need it.',
  ],
  [
    'firmage',
    'Firm age needs ownercode "A05" and firmsize unset. Below the state level it is published only for whole sectors.',
  ],
  [
    'firmsize',
    'Firm size needs ownercode "A05" and firmage unset. Below the state level it is published only for whole sectors.',
  ],
]);
