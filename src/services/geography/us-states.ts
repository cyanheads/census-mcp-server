/**
 * @fileoverview Single source of truth for U.S. states, DC, Puerto Rico, and Island Areas:
 * postal abbreviations, 2-digit FIPS codes, legal names, everyday aliases, and single-state input
 * resolution shared by `GeographyService` and the data tools (`within` and `parent_fips`).
 * @module services/geography/us-states
 */

/** States, DC, and territories — the single source for the FIPS/abbreviation/name lookups below. */
export const US_STATES: ReadonlyArray<{ abbr: string; fips: string; name: string }> = [
  { abbr: 'AL', fips: '01', name: 'Alabama' },
  { abbr: 'AK', fips: '02', name: 'Alaska' },
  { abbr: 'AZ', fips: '04', name: 'Arizona' },
  { abbr: 'AR', fips: '05', name: 'Arkansas' },
  { abbr: 'CA', fips: '06', name: 'California' },
  { abbr: 'CO', fips: '08', name: 'Colorado' },
  { abbr: 'CT', fips: '09', name: 'Connecticut' },
  { abbr: 'DE', fips: '10', name: 'Delaware' },
  { abbr: 'DC', fips: '11', name: 'District of Columbia' },
  { abbr: 'FL', fips: '12', name: 'Florida' },
  { abbr: 'GA', fips: '13', name: 'Georgia' },
  { abbr: 'HI', fips: '15', name: 'Hawaii' },
  { abbr: 'ID', fips: '16', name: 'Idaho' },
  { abbr: 'IL', fips: '17', name: 'Illinois' },
  { abbr: 'IN', fips: '18', name: 'Indiana' },
  { abbr: 'IA', fips: '19', name: 'Iowa' },
  { abbr: 'KS', fips: '20', name: 'Kansas' },
  { abbr: 'KY', fips: '21', name: 'Kentucky' },
  { abbr: 'LA', fips: '22', name: 'Louisiana' },
  { abbr: 'ME', fips: '23', name: 'Maine' },
  { abbr: 'MD', fips: '24', name: 'Maryland' },
  { abbr: 'MA', fips: '25', name: 'Massachusetts' },
  { abbr: 'MI', fips: '26', name: 'Michigan' },
  { abbr: 'MN', fips: '27', name: 'Minnesota' },
  { abbr: 'MS', fips: '28', name: 'Mississippi' },
  { abbr: 'MO', fips: '29', name: 'Missouri' },
  { abbr: 'MT', fips: '30', name: 'Montana' },
  { abbr: 'NE', fips: '31', name: 'Nebraska' },
  { abbr: 'NV', fips: '32', name: 'Nevada' },
  { abbr: 'NH', fips: '33', name: 'New Hampshire' },
  { abbr: 'NJ', fips: '34', name: 'New Jersey' },
  { abbr: 'NM', fips: '35', name: 'New Mexico' },
  { abbr: 'NY', fips: '36', name: 'New York' },
  { abbr: 'NC', fips: '37', name: 'North Carolina' },
  { abbr: 'ND', fips: '38', name: 'North Dakota' },
  { abbr: 'OH', fips: '39', name: 'Ohio' },
  { abbr: 'OK', fips: '40', name: 'Oklahoma' },
  { abbr: 'OR', fips: '41', name: 'Oregon' },
  { abbr: 'PA', fips: '42', name: 'Pennsylvania' },
  { abbr: 'RI', fips: '44', name: 'Rhode Island' },
  { abbr: 'SC', fips: '45', name: 'South Carolina' },
  { abbr: 'SD', fips: '46', name: 'South Dakota' },
  { abbr: 'TN', fips: '47', name: 'Tennessee' },
  { abbr: 'TX', fips: '48', name: 'Texas' },
  { abbr: 'UT', fips: '49', name: 'Utah' },
  { abbr: 'VT', fips: '50', name: 'Vermont' },
  { abbr: 'VA', fips: '51', name: 'Virginia' },
  { abbr: 'WA', fips: '53', name: 'Washington' },
  { abbr: 'WV', fips: '54', name: 'West Virginia' },
  { abbr: 'WI', fips: '55', name: 'Wisconsin' },
  { abbr: 'WY', fips: '56', name: 'Wyoming' },
  { abbr: 'AS', fips: '60', name: 'American Samoa' },
  { abbr: 'GU', fips: '66', name: 'Guam' },
  { abbr: 'MP', fips: '69', name: 'Commonwealth of the Northern Mariana Islands' },
  { abbr: 'PR', fips: '72', name: 'Puerto Rico' },
  { abbr: 'VI', fips: '78', name: 'United States Virgin Islands' },
];

/**
 * Everyday spellings of the territories, whose TIGERweb `NAME` is the long legal form, and Hawaii
 * as written with its ʻokina, or an apostrophe for it ("Hawaiʻi", "Hawai'i"; a curly one reads as
 * straight).
 */
export const STATE_NAME_ALIASES: Record<string, string> = {
  'northern mariana islands': 'MP',
  'us virgin islands': 'VI',
  'u.s. virgin islands': 'VI',
  'virgin islands': 'VI',
  hawaiʻi: 'HI',
  "hawai'i": 'HI',
};

/** Build a null-prototype lookup record so Object.prototype keys never match. */
function nullProtoRecord(
  entries: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const record: Record<string, string> = Object.create(null);
  for (const [key, value] of entries) record[key] = value;
  return record;
}

/** Two-letter postal abbreviation → 2-digit state FIPS, for WHERE clauses and scope lookup. */
const STATE_ABBR_TO_FIPS_MAP: ReadonlyMap<string, string> = new Map(
  US_STATES.map((s) => [s.abbr, s.fips]),
);

/** Two-letter postal abbreviation → 2-digit state FIPS, prototype-safe for indexed lookups. */
export const STATE_ABBR_TO_FIPS: Record<string, string> = nullProtoRecord(
  US_STATES.map((s) => [s.abbr, s.fips]),
);

/**
 * Retired postal codes still read as the state they named: CM, the Northern Mariana Islands' code
 * until MP replaced it.
 */
export const POSTAL_CODE_ALIASES: ReadonlyMap<string, string> = new Map([['CM', 'MP']]);

/** The current postal code an uppercase two-letter code reads as — itself, or the code it was retired for. */
export const currentPostalCode = (code: string) => POSTAL_CODE_ALIASES.get(code) ?? code;

/** 2-digit state FIPS → postal abbreviation, for naming the state on layers without `STUSAB`. */
export const STATE_FIPS_TO_ABBR: Record<string, string> = nullProtoRecord(
  US_STATES.map((s) => [s.fips, s.abbr]),
);

const stateByFips = new Map(US_STATES.map((state) => [state.fips, state]));

/** Qualify local display names without changing an existing postal suffix or a raw data cell. */
export function nameWithState(name: string, geoid: string): string {
  const state = stateByFips.get(geoid.slice(0, 2));
  if (!name || !state || name.endsWith(` ${state.abbr}`) || name.endsWith(`, ${state.name}`))
    return name;
  return `${name}, ${state.name}`;
}

/**
 * Lowercased full state name → postal abbreviation, for detecting spelled-out state inputs. A
 * `Map`, since the key is the caller's text: on an object, "constructor" and "__proto__" would
 * read as states.
 */
export const STATE_NAME_TO_ABBR = new Map<string, string>([
  ...US_STATES.map((s): [string, string] => [s.name.toLowerCase(), s.abbr]),
  ...Object.entries(STATE_NAME_ALIASES),
]);

/**
 * The postal code a whole name reads as a state by — an uppercase two-letter code as given, or a
 * legal name or territory alias in any case — which auto-detects the state level and which the
 * state layer is then searched by.
 */
export const statePostalCode = (trimmed: string): string | undefined =>
  /^[A-Z]{2}$/.test(trimmed)
    ? currentPostalCode(trimmed)
    : STATE_NAME_TO_ABBR.get(trimmed.toLowerCase());

/** Curly/typographic apostrophes folded to straight ASCII for state-name lookup ("Hawai’i"). */
const CURLY_APOSTROPHE = /[\u2018\u2019\u02BC]/g;

/**
 * Look up a single state's 2-digit FIPS code from a two-letter postal code or full state/territory
 * name (any case, trimmed, internal whitespace collapsed, curly apostrophes normalized). Returns
 * `undefined` for FIPS digits, `"*"`, blanks, lists, AP abbreviations, and unrecognized strings.
 */
export function resolveStateFips(value: string): string | undefined {
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (normalized.length === 0) return undefined;
  if (/^[A-Za-z]{2}$/.test(normalized)) {
    return STATE_ABBR_TO_FIPS_MAP.get(currentPostalCode(normalized.toUpperCase()));
  }
  const abbr = STATE_NAME_TO_ABBR.get(normalized.replace(CURLY_APOSTROPHE, "'").toLowerCase());
  return abbr ? STATE_ABBR_TO_FIPS_MAP.get(abbr) : undefined;
}

/**
 * Zod `z.preprocess()` adapter for single-state scope inputs (`within`, `parent_fips`): resolves a
 * recognized state postal code or name to its 2-digit FIPS code while passing every other value
 * through untouched so digits, `"*"`, `""`, framework coercions, and invalid-input errors keep
 * their existing paths and advertised JSON Schema.
 */
export function preprocessStateScope(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return resolveStateFips(value) ?? value;
}
