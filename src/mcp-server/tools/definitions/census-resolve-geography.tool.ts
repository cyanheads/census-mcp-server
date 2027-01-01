/**
 * @fileoverview Tool to resolve place names and addresses to Census FIPS identifiers.
 * @module mcp-server/tools/definitions/census-resolve-geography
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { CONNECTICUT } from '@/mcp-server/tools/boundary-vintage.js';
import { renderNotice } from '@/mcp-server/tools/notice-trailer.js';
import { describeIslandArea } from '@/mcp-server/tools/territory-coverage.js';
import { readGeographyLevel } from '@/services/census-api/geography-level.js';
import { CBSA } from '@/services/census-files/permits.js';
import { getGeographyService } from '@/services/geography/geography-service.js';
import {
  type AddressAreaField,
  type AddressMatchSplit,
  type CountyPlace,
  GEOGRAPHY_TYPES,
  type NamesakeCheck,
  type ResolvedGeography,
} from '@/services/geography/types.js';
import { STATE_FIPS_TO_ABBR } from '@/services/geography/us-states.js';
import { latestYearOf } from '@/services/variable-cache/variable-cache-service.js';

/** The acs/acs5 vintage whose boundaries and districts a street address resolves on. */
const ADDRESS_VINTAGE = latestYearOf('acs/acs5');

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/** The output field each area code of a street address is returned as. */
const AREA_OUTPUT_FIELDS: Record<AddressAreaField, string> = {
  congressionalDistrictFips: 'congressional_district_fips',
  congress: 'congress',
  stateLegislativeDistrictUpperFips: 'state_legislative_district_upper_fips',
  stateLegislativeDistrictLowerFips: 'state_legislative_district_lower_fips',
  legislativeDistrictYear: 'legislative_district_year',
  schoolDistrictUnifiedFips: 'school_district_unified_fips',
  schoolDistrictElementaryFips: 'school_district_elementary_fips',
  schoolDistrictSecondaryFips: 'school_district_secondary_fips',
  zctaFips: 'zcta_fips',
  cbsaFips: 'cbsa_fips',
};

/**
 * The matched addresses of a street address whose matches share every core code, each with its own
 * value of the area codes they disagree on, which the result leaves out. Re-calling with one of them
 * resolves it alone, unless two carry the same address.
 */
function addressSplitNotice({ omitted, matches }: AddressMatchSplit): string {
  const fields = omitted.map((field) => AREA_OUTPUT_FIELDS[field]);
  const listed = matches.map(({ matchedAddress, values }) => {
    const own = omitted.map((field, at) => {
      const value = values[field];
      return value === undefined ? `no ${fields[at]}` : `${fields[at]} ${value}`;
    });
    return `"${matchedAddress}" (${own.join(', ')})`;
  });
  const addresses = matches.map((m) => m.matchedAddress);
  const recall =
    new Set(addresses).size === addresses.length
      ? '; re-call census_resolve_geography with one of these addresses to resolve it alone'
      : '';
  return `The Census Geocoder matched ${matches.length} addresses that share every code this result reports but differ in ${LIST.format(fields)}, which ${fields.length === 1 ? 'is' : 'are'} left out: ${LIST.format(listed)}. The name and coordinates are the first's${recall}.`;
}

/** A Congress by its ordinal — "119th", "121st", "122nd", "123rd", "111th". */
function congressOrdinal(congress: number): string {
  const teens = congress % 100 >= 11 && congress % 100 <= 13;
  const suffix = teens ? 'th' : (['th', 'st', 'nd', 'rd'][congress % 10] ?? 'th');
  return `${congress}${suffix}`;
}

/** The governing county subdivisions that share the input's name, or that the check did not run. */
function namesakeNotice(check: NamesakeCheck): string {
  switch (check.kind) {
    case 'unavailable':
      return 'Whether a county subdivision with its own government shares this name could not be checked, because TIGERweb did not answer; geography_type "county subdivision" resolves one directly.';
    case 'found': {
      const listed = check.subdivisions.map(
        (s) => `${s.name} (county ${s.countyFips}, county subdivision ${s.countySubdivisionFips})`,
      );
      return listed.length === 1
        ? `${listed[0]} shares this name and has its own government: resolve it with geography_type "county subdivision".`
        : `${listed.length} county subdivisions with their own governments share this name — ${listed.join(', ')}: resolve one with geography_type "county subdivision" and its county_fips.`;
    }
  }
}

/**
 * The places named alongside a county, with the codes that query them, their state's
 * included, since a place code is unique only within it. A name with no state can share its name with
 * a place in another state, so each is then listed with its own.
 */
function placeNotice(
  [first, ...others]: [CountyPlace, ...CountyPlace[]],
  countyState: string | undefined,
  relation: 'alias' | 'prefix',
): string {
  const { placeFips, stateFips } = first;
  const listed = LIST.format(
    [first, ...others].map((place) =>
      place.stateFips
        ? `${place.name}, ${STATE_FIPS_TO_ABBR[place.stateFips]} (place ${place.placeFips}, state ${place.stateFips})`
        : `${place.name} (place ${place.placeFips})`,
    ),
  );
  if (others.length > 0) {
    const verb = relation === 'alias' ? 'also go by' : 'start with';
    return `${listed} ${verb} this name. Use one of these place codes as geography_fips${stateFips ? ', with its state as parent_fips,' : ` and ${countyState} as parent_fips`} at geography_level "place".`;
  }
  const verb = relation === 'alias' ? 'also goes by' : 'starts with';
  return `${listed} ${verb} this name. Use ${placeFips} as geography_fips and ${stateFips ?? countyState} as parent_fips at geography_level "place".`;
}

/**
 * The vintages a resolved tract is published in. TIGERweb's current tract layer and the Census
 * Geocoder both return 2020 tracts, which ACS 5-year 2009–2019 and the 2000 and 2010 Census files
 * predate; in Connecticut the tract also carries the planning region it sits in, which vintages
 * through 2021 do not publish, though the tract code itself is the same there.
 */
function tractNotice({ tractFips, stateFips, countyFips }: ResolvedGeography): string {
  const tract = `Tract ${tractFips} is a 2020 census tract: ACS 5-year vintages from 2020 and the 2020 Census files publish it and its block groups, while earlier vintages publish earlier tracts — 2010 tracts, or 2000 tracts on acs/acs5 2009 and the 2000 dec/pl, dec/sf1 and dec/sf3 files — where this code can be missing.`;
  if (stateFips !== CONNECTICUT) return tract;
  return `${tract} In Connecticut it sits under its planning region, county ${countyFips}, which vintages from 2022 publish; vintages through 2021, the 2020 Census included, publish the same tract code under one of the eight counties from before 2022 (001–015) — census_query_data at the tract level with geography_fips "*", county_fips "*", and parent_fips "09" lists each under its county there.`;
}

/** A failed spelling check leaves the weaker match in place. */
const RESPELLING_GUIDANCE = {
  deadline: 'The lookup ran out of time. Retry with the full name.',
  transient: 'Retry later or enter the full name.',
  refused: 'TIGERweb refused the lookup. Use the full name or specify another geography_type.',
  incomplete:
    'TIGERweb returned incomplete data. Use the full name or specify another geography_type.',
  unknown: 'It is unclear whether trying again will help. Use the full name.',
} satisfies Record<NonNullable<ResolvedGeography['respellingUnavailable']>, string>;

/**
 * Every note a resolved geography carries beyond its fields, in the order they read: a name search
 * left incomplete, or a name that matches only part of the one answered, since both question the
 * answer itself; a level's lookup that could not run, the codes a street address's matches disagree on, a
 * borough mapped to its county, the same-named subdivision check, the places a county shares its
 * name with, a Connecticut county from before 2022, then the datasets that publish it. The ACS and
 * 2020 Census tract guidance does not apply in an Island Area.
 */
function noticesFor(resolved: ResolvedGeography): string[] {
  const notices: string[] = [];
  if (resolved.respellingUnavailable) {
    notices.push(
      `This match starts inside a word and may refer to a different place. The TIGERweb search was incomplete, so another spelling may match better. ${RESPELLING_GUIDANCE[resolved.respellingUnavailable]}`,
    );
  }
  if (resolved.partialName) {
    notices.push(
      `"${resolved.partialName}" matches only part of the name ${resolved.name}. Confirm this is the place you meant.`,
    );
  }
  const unchecked = resolved.nameLookupUnavailable;
  if (unchecked) {
    const { level, retryable } = unchecked;
    notices.push(
      retryable === undefined
        ? `TIGERweb returned no usable feature list for the ${level} lookup. This is the Census Geocoder's match for the street address. It is unclear whether trying again will help.`
        : retryable
          ? `The ${level} lookup of the name as given could not reach TIGERweb, so this is the Census Geocoder's match of the name read as a street address; retrying checks the name at the ${level} level.`
          : `TIGERweb refused the ${level} lookup of the name as given, so this is the Census Geocoder's match of the name read as a street address; the name was not checked at the ${level} level.`,
    );
  }
  if (resolved.addressMatches) notices.push(addressSplitNotice(resolved.addressMatches));
  if (resolved.borough) {
    notices.push(
      `"${resolved.borough}" is the New York City borough coextensive with ${resolved.name}.`,
    );
  }
  if (resolved.namesakes) notices.push(namesakeNotice(resolved.namesakes));
  if (resolved.sameNamePlaces)
    notices.push(placeNotice(resolved.sameNamePlaces, resolved.stateFips, 'alias'));
  if (resolved.longerPlaceNames)
    notices.push(placeNotice(resolved.longerPlaceNames, resolved.stateFips, 'prefix'));
  if (resolved.regionHint) notices.push(resolved.regionHint);
  if (resolved.legacyCounty) {
    notices.push(
      `${resolved.name} (county ${resolved.countyFips}) is one of Connecticut's eight counties before 2022: vintages through 2021, the 2020 Census included, publish it, and vintages from 2022 publish the nine planning regions (counties 110–190) in its place. Three datasets differ: bps publishes it through 2022, and timeseries/bds and timeseries/qwi/sa use planning regions in every year.`,
    );
  }
  const islandArea = describeIslandArea(resolved.stateFips);
  if (islandArea) notices.push(islandArea);
  else if (resolved.tractFips) notices.push(tractNotice(resolved));
  return notices;
}

/**
 * Read `geography_type` with the aliases and plurals the data tools take for a level. Case and outer
 * spaces are read here too, since the framework's option repair does not reach an enum behind a
 * `z.preprocess`. Text naming no type passes through to the enum's own error.
 */
function readGeographyType(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const { level } = readGeographyLevel(value, GEOGRAPHY_TYPES);
  return GEOGRAPHY_TYPES.some((type) => type === level) ? level : value;
}

export const censusResolveGeography = tool('census_resolve_geography', {
  title: 'Resolve Census Geography',
  description: `Resolve a place name, ZIP code, or street address to Census FIPS identifiers. Converts names like "King County, WA", "Seattle, WA", or "Seattle-Tacoma-Bellevue, WA", and ZIPs like "98109", to the codes required by census_query_data and census_compare_geographies. Use before querying when you have a place name rather than raw FIPS codes — state_fips maps to parent_fips and fips_summary maps to geography_fips in downstream tools, and geography_type is itself the geography_level to query at. A street address resolves to its census tract, and also returns the block group, county subdivision, incorporated place, congressional district, state legislative districts, school districts, ZIP Code Tabulation Area, and metropolitan or micropolitan area it sits in, with its coordinates — all on the boundaries acs/acs5 ${ADDRESS_VINTAGE} tabulates, so each code is queryable at its own level there. It resolves no name of a congressional, state legislative, or school district, an urban area, or an American Indian, Alaska Native, or Hawaiian home land area: census_query_data with geography_fips "*" at that geography_level lists each one's name and code, and with geography_type omitted the no_match hint for such a name gives the level, its parent, and the paging — or, for a congressional district written as its state and number ("WA-07"), the direct call.`,
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: z.object({
    name: z
      .string()
      .describe(
        'Place name (e.g., "King County, WA", "Seattle, WA", "California"), 5-digit ZIP code (e.g., "98109", resolved to its ZIP Code Tabulation Area), or street address of at most 100 characters (e.g., "1600 Pennsylvania Ave NW, Washington, DC 20500"). A street address the Census Geocoder matches at several addresses in different states, counties, county subdivisions, tracts, block groups, or places — "1 Main St, Springfield, MA" sits in three tracts — is ambiguous_name, listing each matched address with the codes that tell them apart; re-call with the one you mean. Matches that share all of those resolve with the codes they agree on: a district, ZCTA, or metro area code they disagree on is left out, and the notice names each matched address with its own value ("100 State St, Chicago, IL" straddles two ZCTAs). Include the state after a comma — its postal code, AP abbreviation ("Wash.", "W.Va."), or full name, as in "Chatham County, Georgia" — to disambiguate places with common names; an AP abbreviation also reads without the comma when it keeps its period ("Seattle Wash."). It narrows a statistical area as well, matching any state the area spans, so "Kansas City, MO" and "Kansas City, KS" both reach the MO-KS metro area. A bare Census region name also gives its region code in the notice or ambiguity hint. Matching ignores case, retries joined or separated prefixes ("La Salle, IL", "LeSueur, MN"), reads "Saint" and "St." as the same word, and accepts unaccented spellings ("Dona Ana County, NM"), a space for a hyphen ("Winston Salem, NC"), an ʻokina or apostrophe typed for the other or left out ("Hawaii County, HI", "Kapaʻa, HI", "Prince Georges County, MD", "Hilo, Hawaiʻi"), and "Ft.", "Mt.", "Pt.", "N.", "S.", "E.", or "W." for Fort, Mount, Point or Port, North, South, East, or West opening a name ("Ft. Worth, TX", "N. Las Vegas, NV"); a name the Census itself abbreviates ("Mt. Bullion, CA") still resolves as written. Curly apostrophes, every dash, and runs of spaces read as their plain forms, % and _ as spaces rather than wildcards, and "D.C." as DC; a trailing period (other than the one that marks an AP abbreviation without a comma), a country after the state ("Seattle, WA, USA"), and a ZIP code after it ("Seattle, WA 98109") are ignored. Nicknames and initials are not expanded, so give the full name: letters found only inside a longer word ("NYC" in Onycha town, AL) are no_match, with a state or without, and the names that contain them are listed. A name that matches one geography by only part of a word ("Cedar Rapid, IA") or without its first word ("Hollywood, CA" for West Hollywood) resolves with a notice to confirm it. For a statistical area a leading city is enough ("Denver, CO" for the Denver-Aurora-Centennial metro area), and an older full name resolves through its leading city ("Denver-Aurora-Lakewood, CO"). A New York City borough with a New York suffix resolves to the county it is coextensive with when geography_type is "county" or omitted — "Brooklyn, NY" is Kings County, "Manhattan, NY" New York County, "Staten Island, NY" Richmond County. At county subdivision it is the borough\'s own subdivision; at any other level it is no_match, and at place, economic place, state, tract, or consolidated city the hint names the county. In the twelve states whose towns and townships govern like incorporated places, a town or township resolves to its county subdivision ("Cherry Hill, NJ", "Greenwich, CT"), and a trailing "Township" also reaches a Michigan charter township ("Clinton Township, MI"). "Fairfield County, CT" — or "Fairfield, CT" at geography_type "county" — resolves to Connecticut\'s county 001 from before 2022, which every vintage through 2021 publishes; the other seven of those eight counties resolve the same way.',
      ),
    geography_type: z
      .preprocess(readGeographyType, z.enum(GEOGRAPHY_TYPES))
      .optional()
      .describe(
        'Geography level to resolve to, named exactly as census_query_data\'s geography_level and census_list_geographies name it. The congressional, state legislative, and school district levels, urban area, and american indian area/alaska native area/hawaiian home land are not among them: no name lookup reaches those levels. Auto-detection covers only state, county, county subdivision, place, tract, and zip code tabulation area: zip code tabulation area for a 5-digit ZIP or ZIP+4 — the ACS\'s ZIP-shaped area, not cbp\'s "zip code" level, which takes the ZIP itself with no resolution — state for a two-letter abbreviation or a spelled-out state name, county when the name contains the word "County" or "Parish" (then place, when no county matches it and it names no level that has no name lookup, such as a school district: "Macon-Bibb County, GA", "County Line, AL"), county then place for the word "Borough" (an Alaska borough is a county, a PA or NJ borough a place), tract for the word "Tract" (then place after a miss for names ending in "Tract" or "Tract CDP" without digits, the word "Census", or a county_fips filter), otherwise place (incorporated places and census-designated places together) with a fallback to county, where a census-designated place answers only when no incorporated place or county has the exact name — "Arlington, VA" is Arlington County, and the notice names the Arlington CDP with its code. When the state suffix is one of the twelve states whose towns and townships govern like incorporated places (CT, ME, MA, MI, MN, NH, NJ, NY, PA, RI, VT, WI), county subdivision follows county in that chain: a town or township named exactly the input outranks a CDP of that name and a place with a longer name ("Cherry Hill, NJ" is Cherry Hill township, not Cherry Hill Mall CDP), while a county named exactly it still answers ("Plymouth, MA" is Plymouth County, and the notice names Plymouth town). Elsewhere a county subdivision is a statistical census county division or a township without a place\'s powers — some, as in Ohio and Illinois, have a government of their own — and is never auto-detected; set "county subdivision" to resolve one in any state. The other four are never auto-detected and must be set explicitly, because their names overlap city names — "metropolitan statistical area/micropolitan statistical area" covers both metro and micro areas and yields a 5-digit code, "combined statistical area" yields a 3-digit code, "consolidated city" covers the eight merged city-county governments (Nashville-Davidson, Louisville/Jefferson County, Indianapolis, Athens-Clarke County, Augusta-Richmond County, Butte-Silver Bow, Milford CT, Greeley County KS), and "economic place" yields the 8-digit code ecnbasic, abscs and absnesd publish a place under from 2022: the 3-digit county it lies in (000 when it spans counties) followed by its 5-digit place code. Economic places are the incorporated places, census-designated places, and county subdivisions the 2022 Economic Census tabulates, plus each county\'s remainder ("Balance of Adams County, WA"). Setting it explicitly also overrides auto-detection — "New York" auto-detects as the state, so New York City needs "place" — and an explicit level is searched first for a name that starts with a number, which auto-detection reads as a street address: "15025 UT, MN" at "county subdivision" is a Minnesota unorganized territory. A street address that level has no row for still resolves through the Census Geocoder, or with county_fips set is county_scope_unsupported. Tract and zip code tabulation area names are generated from their codes ("Census Tract 71.01"), so at those levels such a name goes straight to the geocoder.',
      ),
    county_fips: z
      .string()
      .regex(/^\d{1,3}$/)
      .optional()
      .describe(
        "County FIPS code to resolve within — 1 to 3 digits, zero-padded here to the 3 the Census stores. A tract name is unique only inside its county, and a town or township name can repeat across a state's counties, so a name matching two counties comes back as ambiguous_name until this is set: take the countyFips of the candidate you want from that error and re-call. Only county, county subdivision, and tract sit within a county, so this restricts resolution to those three levels — pairing it with any other geography_type, or with a street address, is a county_scope_unsupported error rather than a scope quietly dropped. census_query_data takes the same code as its own county_fips.",
      ),
  }),
  // Common names for the place or address being resolved, and the data tools' name for the level.
  inputAliases: {
    place_name: 'name',
    place: 'name',
    query: 'name',
    address: 'name',
    geography_level: 'geography_type',
  },
  output: z.object({
    name: z.string().describe('Canonical name of the resolved geography.'),
    geography_type: z
      .string()
      .describe(
        'Resolved geography level. Pass this straight through as geography_level in census_query_data and census_compare_geographies.',
      ),
    state_fips: z
      .string()
      .optional()
      .describe(
        '2-digit state FIPS code. Use as parent_fips in census_query_data for sub-state queries. Absent for a metropolitan/micropolitan or combined statistical area, which can span several states and needs no parent_fips (except on timeseries/qwi/sa, which takes one state a metro area sits in), and for a zip code tabulation area, whose source layer carries no state.',
      ),
    county_fips: z
      .string()
      .optional()
      .describe(
        '3-digit county FIPS code when the resolved geography is a county or sub-county level.',
      ),
    county_subdivision_fips: z
      .string()
      .optional()
      .describe(
        '5-digit county subdivision FIPS code: the resolved town, township, or other county subdivision (the same code as fips_summary), or for a street address the county subdivision the address sits in — query it at geography_level "county subdivision" with this as geography_fips, state_fips as parent_fips, and county_fips. A Connecticut subdivision carries its planning-region county (110–190), the one vintages from 2022 publish it under; vintages through 2021 publish it under the county from before 2022.',
      ),
    tract_fips: z
      .string()
      .optional()
      .describe(
        '6-digit census tract FIPS code when the resolved geography is a tract — from a street address, or from a tract name. It is a 2020 census tract, which ACS 5-year vintages from 2020 and the 2020 Census files publish; earlier vintages publish earlier tracts, where the code can be missing, and the notice says so.',
      ),
    block_group_fips: z
      .string()
      .optional()
      .describe(
        '1-digit block group within tract_fips, for a street address only. Query it as geography_level "block group" with this as geography_fips, alongside parent_fips, county_fips, and tract_fips. geography_type and fips_summary stay at the tract.',
      ),
    place_fips: z
      .string()
      .optional()
      .describe(
        '5-digit place FIPS code when the resolved geography is a place — incorporated or census-designated. For an economic place, the place part of its 8-digit code, which is also the place code ecnbasic 2017 and 2012 and abscs 2017 take. For a street address, the incorporated place the address sits in (query it at the place level with state_fips as parent_fips); absent when the address is outside every incorporated place, and a census-designated place is never reported for an address.',
      ),
    census_designated_place: z
      .literal(true)
      .optional()
      .describe(
        "Present (true) when the resolved place or economic place is a census-designated place (CDP): an unincorporated community the Census delineates for statistics, with no municipal government. Its code is queried like an incorporated place's. Absent for an incorporated place and every other level.",
      ),
    congressional_district_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the congressional district it sits in, within state_fips — "00" for a state with a single at-large seat. Query it at geography_level "congressional district" with this as geography_fips and state_fips as parent_fips. Absent for every other input.',
      ),
    congress: z
      .number()
      .optional()
      .describe(
        `The Congress whose districts congressional_district_fips is drawn from (119 for the 119th): the one acs/acs5 ${ADDRESS_VINTAGE} tabulates, which can trail the districts in force today where a state has redrawn them.`,
      ),
    state_legislative_district_upper_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the state legislative district of the upper chamber (state senate) it sits in, within state_fips — three characters, letters in some states ("D03" in Massachusetts). Query it at geography_level "state legislative district (upper chamber)" with this as geography_fips and state_fips as parent_fips.',
      ),
    state_legislative_district_lower_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the state legislative district of the lower chamber (state house) it sits in, within state_fips — three characters, letters in some states ("Y-3" in Vermont). Query it at geography_level "state legislative district (lower chamber)" with this as geography_fips and state_fips as parent_fips. Absent in Nebraska, whose legislature has one chamber.',
      ),
    legislative_district_year: z
      .number()
      .optional()
      .describe(
        `The year of the state legislative district plan the chamber codes this result carries come from — upper, lower, or both: the one acs/acs5 ${ADDRESS_VINTAGE} tabulates.`,
      ),
    school_district_unified_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the 5-digit unified (K-12) school district it sits in, within state_fips. Query it at geography_level "school district (unified)" with this as geography_fips and state_fips as parent_fips. Absent where separate elementary and secondary districts serve the address instead.',
      ),
    school_district_elementary_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the 5-digit elementary school district it sits in, within state_fips, where elementary and secondary districts are separate. Query it at geography_level "school district (elementary)" with this as geography_fips and state_fips as parent_fips.',
      ),
    school_district_secondary_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the 5-digit secondary school district it sits in, within state_fips, where elementary and secondary districts are separate. Query it at geography_level "school district (secondary)" with this as geography_fips and state_fips as parent_fips.',
      ),
    zcta_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the 5-digit ZIP Code Tabulation Area its point sits in, which can differ from the ZIP code in its address. Query it at geography_level "zip code tabulation area" with this as geography_fips, with no parent_fips on acs/acs5 from 2020.',
      ),
    cbsa_fips: z
      .string()
      .optional()
      .describe(
        'For a street address, the 5-digit metropolitan or micropolitan statistical area it sits in; absent outside every one. Query it at geography_level "metropolitan statistical area/micropolitan statistical area" with this as geography_fips and no parent_fips, except on timeseries/qwi/sa, which takes one state the area sits in as parent_fips.',
      ),
    latitude: z
      .number()
      .optional()
      .describe(
        'For a street address, the latitude of its matched point in decimal degrees, as the Census Geocoder returns it.',
      ),
    longitude: z
      .number()
      .optional()
      .describe(
        'For a street address, the longitude of its matched point in decimal degrees, as the Census Geocoder returns it.',
      ),
    fips_summary: z
      .string()
      .describe(
        'Pre-formatted FIPS value ready to use as geography_fips in census_query_data (e.g., "033" for King County with state_fips "53" as parent_fips, "42660" for the Seattle-Tacoma-Bellevue metro area with no parent on acs/acs5 2024 or with parent_fips "53" on timeseries/qwi/sa, "03363000" for Seattle as an ecnbasic 2022 economic place).',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the result needs context its fields cannot carry: a match inside a word when the name search was incomplete, with guidance on what to try next; a name that matches only part of a word of the geography it resolved to ("Kalb, IL" for DeKalb city) or leaves out its first word; the lookup of a name starting with a number at the level set could not reach TIGERweb, was refused by it, or received no usable feature list, so the answer is the Census Geocoder\'s match of it as a street address; the matched addresses of a street address the Census Geocoder matched several times in the same state, county, county subdivision, tract, block group, and place, each with its own value of the district, ZCTA, or metro area codes they disagree on, which the result leaves out; a New York City borough ("Brooklyn", "The Bronx", "Queens borough") resolved to the county it is coextensive with; a county subdivision with its own government named exactly the input — beside a county auto-detected in one of the twelve town-and-township states, or a census-designated place resolved at geography_type "place" there — named with its county and code, or a statement that the check could not run; each place that goes by the name an auto-detected county answered, with its place code — a census-designated place of that name, a merged city-county government named for the county ("Macon, GA" and Macon-Bibb County), or a place whose name holds it in parentheses or after "Urban"; a place in the same state whose name adds City, Town or Village; the Census region code for an unscoped region name; a Connecticut county from before 2022, which vintages through 2021 publish in place of the planning regions; a geography in an Island Area (state 60, 66, 69, or 78), naming the few datasets that publish values for it, with no tract note there; or a census tract, which is a 2020 tract that earlier vintages, drawn on earlier tracts, can lack — and in Connecticut sits under its planning region, where vintages through 2021 publish the same code under an earlier county.',
      ),
  },
  // The notice quotes place names and the "*" a tract listing takes.
  enrichmentTrailer: { notice: { render: renderNotice } },

  errors: [
    {
      reason: 'name_required',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The place name has no letter or digit once a country after its last comma is set aside — it is empty, or holds only spaces, punctuation, and the % and _ read as spaces. Checked before any request.',
      thrownBy: 'service',
      recovery:
        'Provide a city, county, state, or street address, such as "King County, WA" or "Washington".',
    },
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'Place name not recognized at any geography level tried for it, or found only as letters inside longer words ("NYC" in Onycha town, AL), whose names the error lists as candidates. No name lookup covers congressional, state legislative, or school districts, urban areas, or American Indian, Alaska Native, and Hawaiian home land areas, so their names miss unless a level searched holds a geography of the same name.',
      thrownBy: 'service',
      recovery:
        'Spell the name out in full and check the spelling, set geography_type to search a different level, or pass a full street address. For a district, urban area, or American Indian, Alaska Native, or Hawaiian home land area, census_query_data at its geography_level with geography_fips "*" lists the names and codes, paged with limit and offset.',
    },
    {
      reason: 'ambiguous_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Name matched more than one geography, or the Census Geocoder matched a street address at several addresses that differ in state, county, county subdivision, tract, block group, or place.',
      thrownBy: 'service',
      recovery:
        "Take fips_summary from the candidate you want in the error, or re-call with the candidate name — tract and county subdivision candidates need county_fips instead, since they can share a name. For a street address, re-call with the matched address of the candidate you want, or add the ZIP code to the address when the candidates' ZIP codes differ.",
    },
    {
      reason: 'county_scope_unsupported',
      code: JsonRpcErrorCode.ValidationError,
      when: 'county_fips was combined with a street address, or with a geography_type — set or auto-detected — that does not sit within a county.',
      thrownBy: 'service',
      recovery:
        'Drop county_fips, or set geography_type to "county", "county subdivision", or "tract" to use it.',
    },
    {
      reason: 'address_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: "The Census Geocoder rejected the street address as sent — one longer than 100 characters, for one — and the error carries the geocoder's own statement of why.",
      thrownBy: 'service',
      recovery:
        'Send a shorter or corrected address — house number, street, city, state, and ZIP code are enough — or resolve the city or county by name instead.',
    },
    {
      reason: 'resolution_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "TIGERweb or the Census Geocoder failed with an HTTP error, could not be reached, or did not answer in time on every attempt or within the call's 50-second upstream budget, or answered with a page or an error in place of data, or with a row missing a code the answer is built from. A request either service refused outright, rather than failing transiently, is marked not retryable, as is a row missing its code.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the request; if it keeps failing, the Census geography service is temporarily unavailable.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Resolving geography', {
      name: input.name,
      geographyType: input.geography_type,
      countyFips: input.county_fips,
    });

    const service = getGeographyService();
    const resolved = await service.resolveGeography(
      {
        name: input.name,
        ...(input.geography_type !== undefined && { geographyType: input.geography_type }),
        ...(input.county_fips !== undefined && { countyFips: input.county_fips }),
      },
      ctx,
    );

    // The notice field holds one string, so every note the result carries is joined into it.
    const notices = noticesFor(resolved);
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      name: resolved.name,
      geography_type: resolved.geographyType,
      ...(resolved.stateFips && { state_fips: resolved.stateFips }),
      ...(resolved.countyFips && { county_fips: resolved.countyFips }),
      ...(resolved.countySubdivisionFips && {
        county_subdivision_fips: resolved.countySubdivisionFips,
      }),
      ...(resolved.tractFips && { tract_fips: resolved.tractFips }),
      ...(resolved.blockGroupFips && { block_group_fips: resolved.blockGroupFips }),
      ...(resolved.placeFips && { place_fips: resolved.placeFips }),
      ...(resolved.censusDesignatedPlace && { census_designated_place: true as const }),
      ...(resolved.congressionalDistrictFips && {
        congressional_district_fips: resolved.congressionalDistrictFips,
      }),
      ...(resolved.congress !== undefined && { congress: resolved.congress }),
      ...(resolved.stateLegislativeDistrictUpperFips && {
        state_legislative_district_upper_fips: resolved.stateLegislativeDistrictUpperFips,
      }),
      ...(resolved.stateLegislativeDistrictLowerFips && {
        state_legislative_district_lower_fips: resolved.stateLegislativeDistrictLowerFips,
      }),
      ...(resolved.legislativeDistrictYear !== undefined && {
        legislative_district_year: resolved.legislativeDistrictYear,
      }),
      ...(resolved.schoolDistrictUnifiedFips && {
        school_district_unified_fips: resolved.schoolDistrictUnifiedFips,
      }),
      ...(resolved.schoolDistrictElementaryFips && {
        school_district_elementary_fips: resolved.schoolDistrictElementaryFips,
      }),
      ...(resolved.schoolDistrictSecondaryFips && {
        school_district_secondary_fips: resolved.schoolDistrictSecondaryFips,
      }),
      ...(resolved.zctaFips && { zcta_fips: resolved.zctaFips }),
      ...(resolved.cbsaFips && { cbsa_fips: resolved.cbsaFips }),
      ...(resolved.latitude !== undefined && { latitude: resolved.latitude }),
      ...(resolved.longitude !== undefined && { longitude: resolved.longitude }),
      fips_summary: resolved.fipsSummary,
    };
  },

  format: (result) => {
    const isTractLevel = result.geography_type === 'tract';
    const metroParent =
      'with no `parent_fips` except on timeseries/qwi/sa, which takes one state the area sits in as `parent_fips`';
    const lines: string[] = [
      `## Resolved: ${result.name}`,
      `**Type:** ${result.geography_type} — use as \`geography_level\` in census_query_data`,
    ];

    if (result.state_fips) {
      lines.push(
        result.geography_type === 'state'
          ? `**State FIPS:** \`${result.state_fips}\` — use as \`geography_fips\` for the state itself, or \`parent_fips\` for levels within it`
          : `**State FIPS:** \`${result.state_fips}\` — use as \`parent_fips\` in census_query_data`,
      );
    } else if (result.geography_type === 'zip code tabulation area') {
      lines.push(
        "**Parent:** none on acs/acs5 and acs/acs5/profile from 2020, or acs/acs5/subject from 2019. Earlier ACS 5-year vintages (2011 on) need `parent_fips` set to the ZCTA's state, which this result does not carry. A ZCTA is not cbp's `zip code` level — cbp takes the ZIP itself.",
      );
    } else if (result.geography_type === CBSA) {
      lines.push(`**Parent:** query ${metroParent}`);
    } else {
      lines.push('**Parent:** none — this level is queried without `parent_fips`');
    }

    lines.push(
      `**Geography FIPS:** \`${result.fips_summary}\` — use as \`geography_fips\` in census_query_data`,
    );

    if (result.geography_type === 'economic place') {
      const county = result.fips_summary.slice(0, 3);
      const countyPart =
        county === '000'
          ? 'county `000` (the place spans more than one county)'
          : `county \`${county}\``;
      lines.push(
        `**Economic place code:** ${countyPart} + place \`${result.fips_summary.slice(3)}\` — for ecnbasic 2022, abscs 2022 and 2024, and absnesd from 2022; abscs 2017 takes \`place_fips\` at this level, and ecnbasic 2017 and 2012 publish \`place\` instead, keyed by \`place_fips\``,
      );
    }

    const isSubdivisionLevel = result.geography_type === 'county subdivision';
    if (result.county_fips) {
      const countyNote = isTractLevel
        ? ` — also use as \`county_fips\` in census_query_data for tract-level queries`
        : isSubdivisionLevel
          ? ` — also use as \`county_fips\` in census_query_data for county subdivision queries`
          : '';
      lines.push(`**County FIPS:** \`${result.county_fips}\`${countyNote}`);
    }
    if (result.county_subdivision_fips) {
      // A resolved subdivision is queried by fips_summary already; an address's is a second level.
      const usage = isSubdivisionLevel
        ? ''
        : ' — use as `geography_fips` at `geography_level` "county subdivision" in census_query_data, with the state and county';
      lines.push(`**County subdivision FIPS:** \`${result.county_subdivision_fips}\`${usage}`);
    }
    if (result.tract_fips) lines.push(`**Tract FIPS:** \`${result.tract_fips}\``);
    if (result.block_group_fips) {
      lines.push(
        `**Block group FIPS:** \`${result.block_group_fips}\` — use as \`geography_fips\` at \`geography_level\` "block group" in census_query_data, with \`tract_fips\` \`${result.tract_fips}\` alongside the state and county`,
      );
    }
    if (result.place_fips) lines.push(`**Place FIPS:** \`${result.place_fips}\``);
    if (result.census_designated_place) {
      lines.push(
        "**Place kind:** census-designated place (CDP) — an unincorporated community delineated for statistics, with no municipal government; its code is queried like an incorporated place's",
      );
    }

    // The other geographies a street address sits in, each queried at its own level.
    const queryAt = (level: string, parent: string) =>
      ` — use as \`geography_fips\` at \`geography_level\` "${level}"${parent}`;
    const inState = ' with `state_fips` as `parent_fips`';
    if (result.congressional_district_fips) {
      const congress =
        result.congress === undefined ? '' : ` (${congressOrdinal(result.congress)} Congress)`;
      lines.push(
        `**Congressional district FIPS:** \`${result.congressional_district_fips}\`${congress}${queryAt('congressional district', inState)}`,
      );
    }
    for (const [chamber, code] of [
      ['upper', result.state_legislative_district_upper_fips],
      ['lower', result.state_legislative_district_lower_fips],
    ] as const) {
      if (!code) continue;
      lines.push(
        `**State legislative district (${chamber} chamber) FIPS:** \`${code}\`${queryAt(`state legislative district (${chamber} chamber)`, inState)}`,
      );
    }
    if (result.legislative_district_year !== undefined) {
      lines.push(
        `**Legislative district year:** \`${result.legislative_district_year}\` — the plan year of the state legislative district codes above`,
      );
    }
    for (const [kind, code] of [
      ['unified', result.school_district_unified_fips],
      ['elementary', result.school_district_elementary_fips],
      ['secondary', result.school_district_secondary_fips],
    ] as const) {
      if (!code) continue;
      lines.push(
        `**School district (${kind}) FIPS:** \`${code}\`${queryAt(`school district (${kind})`, inState)}`,
      );
    }
    if (result.zcta_fips) {
      lines.push(
        `**ZCTA FIPS:** \`${result.zcta_fips}\`${queryAt('zip code tabulation area', ', with no `parent_fips` on acs/acs5 from 2020')}`,
      );
    }
    if (result.cbsa_fips) {
      lines.push(
        `**Metro/micro area FIPS:** \`${result.cbsa_fips}\`${queryAt(CBSA, `, ${metroParent}`)}`,
      );
    }
    const point = [
      result.latitude !== undefined && `latitude \`${result.latitude}\``,
      result.longitude !== undefined && `longitude \`${result.longitude}\``,
    ].filter(Boolean);
    if (point.length > 0) lines.push(`**Coordinates:** ${point.join(', ')}`);

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
