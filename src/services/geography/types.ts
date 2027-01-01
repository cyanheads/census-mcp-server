/**
 * @fileoverview Domain types for the Census geography resolution service.
 * @module services/geography/types
 */

/**
 * Census geography levels a name can resolve to.
 *
 * Each value is the level's own Census API name, so a resolved `geographyType` is also the
 * `geography_level` census_query_data takes. Statistical areas are the verbose ones because
 * that is what the Census API calls them.
 */
export const GEOGRAPHY_TYPES = [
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
] as const;

/** Census geography level a name can resolve to — one or more TIGERweb layers each. */
export type GeographyType = (typeof GEOGRAPHY_TYPES)[number];

/** A county subdivision with its own government (TIGERweb `FUNCSTAT` `A`) named exactly as asked. */
export interface NamesakeSubdivision {
  /** 3-digit county FIPS code the subdivision lies in. */
  countyFips: string;
  /** 5-digit county subdivision FIPS code. */
  countySubdivisionFips: string;
  /** TIGERweb name — "Plymouth town", "Lake charter township". */
  name: string;
}

/**
 * What the check for a same-named governing county subdivision found, beside a county or CDP
 * answer: the subdivisions, or that TIGERweb could not answer the check.
 */
export type NamesakeCheck =
  { kind: 'found'; subdivisions: NamesakeSubdivision[] } | { kind: 'unavailable' };

/** A place listed beside a county answer, with the codes needed to query it. */
export interface CountyPlace {
  /** TIGERweb name — "Macon-Bibb County", "Evans CDP". */
  name: string;
  /** 5-digit place FIPS code, unique within its state. */
  placeFips: string;
  /**
   * 2-digit code of the place's state, when the name gave none: the place can then sit in another
   * state than the county. Absent when the name's state scoped both.
   */
  stateFips?: string;
}

/**
 * The codes of the areas a street address sits in beside its core geographies (state, county,
 * county subdivision, tract, block group, place): its districts, ZIP Code Tabulation Area, and metro
 * area, with the congress and plan year that qualify the districts, in the order the tool returns
 * them. District and ZCTA lines are drawn from blocks, not block groups, so two addresses in one
 * block group can sit in different ones.
 */
export const ADDRESS_AREA_FIELDS = [
  'congressionalDistrictFips',
  'congress',
  'stateLegislativeDistrictUpperFips',
  'stateLegislativeDistrictLowerFips',
  'legislativeDistrictYear',
  'schoolDistrictUnifiedFips',
  'schoolDistrictElementaryFips',
  'schoolDistrictSecondaryFips',
  'zctaFips',
  'cbsaFips',
] as const satisfies readonly (keyof ResolvedGeography)[];

/** One of a street address's area codes — see {@link ADDRESS_AREA_FIELDS}. */
export type AddressAreaField = (typeof ADDRESS_AREA_FIELDS)[number];

/**
 * The area codes several geocoder matches of one street address disagree on, when the matches share
 * every core code: the fields left out of the answer, and each match's own value of them.
 */
export interface AddressMatchSplit {
  /** Each match in the geocoder's order: its address and its value of every omitted field it has. */
  matches: Array<{
    matchedAddress: string;
    values: Partial<Record<AddressAreaField, string | number>>;
  }>;
  /** The fields left out because the matches disagree on them, in {@link ADDRESS_AREA_FIELDS} order. */
  omitted: AddressAreaField[];
}

/** Resolved geography with FIPS identifiers. */
export interface ResolvedGeography {
  /**
   * For a street address the geocoder matched several times in the same core geographies, the area
   * codes those matches disagree on, which the result leaves out. Absent otherwise.
   */
  addressMatches?: AddressMatchSplit;
  /** 1-digit block group within the tract — from a street address only. */
  blockGroupFips?: string;
  /**
   * The New York City borough the name gave, when the county level was queried through it
   * ("Brooklyn" for Kings County, "Queens borough" for Queens County). Absent whenever the name
   * was already the county's own ("Queens", "Bronx").
   */
  borough?: string;
  /** 5-digit metropolitan or micropolitan statistical area a street address sits in. */
  cbsaFips?: string;
  /**
   * The place is a census-designated place — an unincorporated community the Census delineates
   * for statistics — rather than an incorporated one. Absent for every other geography.
   */
  censusDesignatedPlace?: true;
  /** The Congress whose districts `congressionalDistrictFips` comes from — `119` for the 119th. */
  congress?: number;
  /** Congressional district a street address sits in, within its state — `00` for an at-large seat. */
  congressionalDistrictFips?: string;
  /** 3-digit county FIPS code (when applicable). */
  countyFips?: string;
  /**
   * 5-digit county subdivision FIPS code — the resolved subdivision itself, or for a street address
   * the subdivision it sits in.
   */
  countySubdivisionFips?: string;
  /** Pre-formatted FIPS value ready to pass as geography_fips to census_query_data. */
  fipsSummary: string;
  /** Geography level the name resolved to. */
  geographyType: GeographyType;
  /** Latitude of a street address's matched point, in decimal degrees as the geocoder returns it. */
  latitude?: number;
  /**
   * The county is one of Connecticut's eight counties before 2022 (001–015), answered from a fixed
   * table — current TIGERweb holds only the planning regions that replaced them.
   */
  legacyCounty?: true;
  /** Year of the state legislative district plan the chamber codes of a street address come from. */
  legislativeDistrictYear?: number;
  /** Same-state places whose names extend the county name by City, Town or Village. */
  longerPlaceNames?: [CountyPlace, ...CountyPlace[]];
  /** Longitude of a street address's matched point, in decimal degrees as the geocoder returns it. */
  longitude?: number;
  /** Canonical name of the resolved geography. */
  name: string;
  /**
   * The explicit level a name starting with a number was to be looked up at by name, when that
   * lookup failed at TIGERweb and the Census Geocoder answered the name as a street address, and
   * whether the failure was transient — a refusal answers a retry the same way, so only a transient
   * one means retrying checks the name at that level. An absent feature list leaves it unknown.
   */
  nameLookupUnavailable?: { level: GeographyType; retryable: boolean | undefined };
  /**
   * Governing county subdivisions named exactly the input, checked beside a county answer
   * auto-detected in one of the twelve states where they are governments, or a CDP answer at the
   * place level there. Absent when the check did not run or found none.
   */
  namesakes?: NamesakeCheck;
  /**
   * The name searched, without its state, when it matches only part of `name`: inside a word ("Kalb"
   * for DeKalb city), the start of one ("Cedar Rapid" for Cedar Rapids city), or all but the first
   * word ("Hollywood" for West Hollywood city). Absent when `respellingUnavailable` is set, which says
   * the search did not finish.
   */
  partialName?: string;
  /**
   * 5-digit place FIPS code — the resolved place itself, or for a street address the
   * incorporated place it sits in.
   */
  placeFips?: string;
  /** How to query the Census region also named by an unscoped lookup. */
  regionHint?: string;
  /** A later spelling could not be resolved, leaving a match only inside a word. */
  respellingUnavailable?: 'deadline' | 'transient' | 'refused' | 'incomplete' | 'unknown';
  /** Places that go by the same name as the auto-detected county, among the rows already fetched. */
  sameNamePlaces?: [CountyPlace, ...CountyPlace[]];
  /** 5-digit elementary school district a street address sits in, within its state. */
  schoolDistrictElementaryFips?: string;
  /** 5-digit secondary school district a street address sits in, within its state. */
  schoolDistrictSecondaryFips?: string;
  /** 5-digit unified school district a street address sits in, within its state. */
  schoolDistrictUnifiedFips?: string;
  /**
   * 2-digit state FIPS code. Absent for levels that sit outside the state hierarchy —
   * a metropolitan or combined statistical area can span several states, and the ZCTA layer
   * carries no state at all.
   */
  stateFips?: string;
  /** Lower-chamber state legislative district a street address sits in — letters in some states. */
  stateLegislativeDistrictLowerFips?: string;
  /** Upper-chamber state legislative district a street address sits in — letters in some states. */
  stateLegislativeDistrictUpperFips?: string;
  /** 6-digit tract FIPS code (when applicable). */
  tractFips?: string;
  /** 5-digit ZIP Code Tabulation Area a street address sits in, which can differ from its ZIP. */
  zctaFips?: string;
}

/** TIGERweb MapServer query response shape. */
export interface TigerwebFeature {
  attributes: {
    NAME: string;
    /** Unqualified name — "Seattle" for NAME "Seattle city", "King" for "King County". */
    BASENAME?: string;
    /** Absent on the CBSA and CSA layers, which carry no state at all. */
    STATE?: string;
    COUNTY?: string;
    PLACE?: string;
    TRACT?: string;
    /** Consolidated city code — 5 digits, scoped to its state. */
    CONCITY?: string;
    /** County subdivision code — 5 digits, scoped to its state. */
    COUSUB?: string;
    /** Functional status — `A` is an active general-purpose government, `G` a subordinate one. */
    FUNCSTAT?: string;
    /** Nationally unique code on the CBSA and CSA layers — 5 digits for a CBSA, 3 for a CSA. */
    GEOID?: string;
    [key: string]: string | number | undefined;
  };
  /** The row's shape, present only when a query asked for geometry — an ArcGIS polygon here. */
  geometry?: unknown;
}

export interface TigerwebResponse {
  error?: { message: string };
  features?: TigerwebFeature[];
  /** Coordinate system of any geometry in the response. */
  spatialReference?: { wkid?: number };
}

/** Census Geocoder response shape. */
export interface GeocoderResult {
  input?: { address?: { address: string } };
  result?: {
    addressMatches?: GeocoderMatch[];
  };
}

/** One geocoder layer row — the attributes of a geography the matched point sits in. */
export type GeocoderRow = Record<string, string | number | undefined>;

export interface GeocoderMatch {
  /** The matched point: `x` is its longitude and `y` its latitude, in decimal degrees. */
  coordinates?: { x: number; y: number };
  /**
   * Every layer of the requested vintage that contains the point, keyed by layer name ("Census
   * Tracts", "119th Congressional Districts"); a layer with nothing at the point is absent. Layer
   * names carry the vintage's congress and plan year, and some code fields change with it (`CD119`,
   * `CD120`), so rows are read by layer name and their `GEOID`.
   */
  geographies?: Record<string, GeocoderRow[]>;
  matchedAddress: string;
}
