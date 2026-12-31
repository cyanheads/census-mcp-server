/**
 * @fileoverview Domain types for the Census variable cache service.
 * @module services/variable-cache/types
 */

/** A single variable entry from Census variables.json. */
export interface CensusVariable {
  /**
   * Annotation column published beside this ACS estimate (e.g. "B25077_001EA"), as its
   * variables.json `attributes` lists it. Beside a median, quartile, or quintile upper limit it
   * writes the open-ended interval the estimate stands for ("2,000,000+", "1939-"). ACS estimates
   * only.
   */
  annotationAttribute?: string;
  /**
   * Column this attribute column annotates or flags, as the per-variable endpoint publishes it
   * (e.g. "B19013_001E" for `B19013_001EA`). Present on attribute columns and ACS margins of
   * error only.
   */
  attributeOf?: string;
  /**
   * Kind of attribute column in upper-snake case (e.g. "ANNOTATION", "FLAG", "MARGIN_OF_ERROR"),
   * whatever the vintage publishes: the 5-year ACS through 2010, the 1-year ACS through 2011, and
   * 2010 `dec/pl` write `Annotation`, `Margin of Error`, `Errata`, and so on.
   */
  attributeType?: string;
  /** Variable code (e.g., "B19013_001E"). */
  code: string;
  /**
   * True for a column of codes rather than measures (`isCodeColumn`): a geography code (`STATE`
   * "01"), a category code (`pep/charv` `AGE` "0100", `cbp` `NAICS2017` "722511"), or an
   * identifier (`GEO_ID`, `geoinfo` `STATENS` "01779804"). The data tools return its cells as the
   * text the dataset writes, leading zeros included, so a code passes back as a predicate.
   */
  codeColumn?: true;
  /**
   * Concept of the table the variable belongs to (e.g., "Median Household Income in the Past 12
   * Months"). Absent on a column shared across tables (`GEO_ID`, the `ecnbasic` measures): its
   * `group` lists every table and its concept joins every one of theirs — 99,266 bytes for
   * `GEO_ID` on `acs/acs5` 2024 — so it names none of them and matches almost any query. Also
   * absent when the dataset publishes no concept for the column (the ACS `STATE` column).
   */
  concept?: string;
  /** Corresponding estimate variable code when this is a MOE variable. */
  estimateCode?: string;
  /**
   * Flag column published beside this measure (e.g. "RCPTOT_F"), on the business datasets. A
   * withheld value holds `0` (null on some vintages) in the measure and a symbol in this column, so
   * the column has to be read for the number to mean anything. Present on numeric measures only.
   */
  flagAttribute?: string;
  /**
   * Table the variable belongs to, as variables.json names it (e.g. "T01001" on `dec/ddhca`,
   * "CB2300CBP" on `cbp`), or `"N/A"` for a column in no table: the geography and metadata
   * columns, and on dictionaries that file every column that way (`pep/charv` 2025, `nonemp`
   * 1997–2007) the measures too. Which table a query reads decides how many of a dimension's codes
   * come back, so this is what picks the probe variables in `findPublicationProbes`.
   */
  group?: string;
  /** Human-readable label (e.g., "Estimate!!Median household income in the past 12 months"). */
  label: string;
  /**
   * Label column for a filter or record dimension, usually an attribute such as
   * "POPGROUP_LABEL". Requesting it echoes the label for the row's code.
   */
  labelAttribute?: string;
  /** Corresponding MOE variable code when this is an estimate variable that publishes one. */
  moeCode?: string;
  /** Predicate type (e.g., "int", "string", "float"). */
  predicateType: string;
  /**
   * True when variables.json marks the variable `required` — a filter dimension the Census
   * API applies its own default to when a query omits it, rather than rejecting the query.
   */
  required?: boolean;
  /**
   * Universe of the variable's table (e.g., "Households"). The Census publishes it per table in
   * groups.json rather than per variable, so it is set only by `getVariablesByCode`, and only
   * when the variable's table publishes one.
   */
  universe?: string;
  /**
   * True when the variable belongs to a single table but `universe` could not be read, because
   * groups.json failed with something other than a 404. Its table may publish one; the failure is
   * not cached, so a later lookup tries again. Set only by `getVariablesByCode`.
   */
  universeUnavailable?: true;
  /**
   * Codes mapped to labels in this vintage's dictionary. Without a map the dimension
   * must be enumerated against the data endpoint.
   */
  values?: Record<string, string>;
}

/** A table a data query can request whole, with `group(<ID>)` in its `get=` list. */
export interface CensusGroup {
  /**
   * Every column `group(<ID>)` returns, in line order: the table's columns sorted by code, each
   * followed by its variables.json `attributes` in the order listed — `B01001_001E`,
   * `B01001_001EA`, `B01001_001M`, `B01001_001MA`, `B01001_002E`, … — with the `GEO_ID` and `NAME`
   * every table carries at their own sorted place. The same set the Census API returns; current
   * vintages also return it in this order, while older ones (acs/acs5 2010, dec/pl 2010) place
   * annotations elsewhere.
   */
  columns: string[];
  /** Table ID in the dataset's spelling (e.g. "B01001"). */
  id: string;
}

/** A filter dimension the dataset declares required and the query did not set. */
export interface UnsetPredicate {
  code: string;
  label: string;
  /** Attribute column that echoes back the label of the default the API applied, when published. */
  labelAttribute?: string;
}

/**
 * A column that separates several records for one geography. Unlike a filter dimension the
 * dataset marks required, the Census API neither defaults it nor rejects a query that omits it:
 * it simply returns every record. `pep/charv` publishes one record per reference date, so a
 * query that pins no date gets an April estimates-base row and a July estimate row for the same
 * geography, carrying different numbers and nothing else to tell them apart.
 *
 * The variable is not marked required and carries a label column, usually a `_LABEL` or `_DESC`
 * attribute. For `nonemp` 2002, `NAICS_TTL` labels `NAICS2002` as a standalone variable.
 * Requesting the pair echoes each row's own value without changing which rows come back.
 * `isRecordDimension` is that rule, read by the data tools and census_list_predicate_values alike.
 */
export interface RecordDimension {
  code: string;
  label: string;
  /** Attribute column carrying the human-readable value for this row (e.g. "MONTH_DESC"). */
  labelAttribute: string;
}

/** Outcome of checking a caller's predicate map against a dataset's own variables.json. */
export interface PredicateCheck {
  /**
   * Every filter dimension the dataset declares, set or not, sorted. Empty on a dataset whose only
   * required variable is `GEOCOMP` (`geoinfo`, the ACS tables), where no predicate picks a record.
   */
  filterDimensions: string[];
  /** Supplied predicate codes that are not variables in this dataset+year. */
  unknown: string[];
  /**
   * Required predicates the caller left unset. The Census API substitutes its own default for
   * each, without an error — an all-categories total for some dimensions (`cbp` `NAICS2017`),
   * one fixed category for others (`pep/charv` `YEAR`).
   */
  unset: UnsetPredicate[];
}

/** Raw variables.json structure from Census API. */
export interface RawVariablesJson {
  variables: Record<string, RawVariableEntry>;
}

/** A single raw entry from variables.json. */
export interface RawVariableEntry {
  /** Comma-separated attribute column names (e.g. "NAICS2017_F,NAICS2017_LABEL"). */
  attributes?: string;
  concept?: string;
  group?: string;
  label: string;
  limit?: number;
  /** Absent, or null, on the geography columns and some table columns (`dec/pl` 2010 `P001001`). */
  predicateType?: string | null;
  /** Present (as "default displayed") when the API defaults this dimension instead of erroring. */
  required?: string;
  /** Published code→label map, on the few dimensions that carry one. */
  values?: { item?: Record<string, string> };
}

/**
 * One column's entry from the per-variable endpoint (`…/variables/<CODE>.json`). Attribute
 * columns have no variables.json entry of their own, so this is the only place their label and
 * the column they belong to are published. A column that is no attribute (`STATE`) carries
 * `null` in the attribute and type fields.
 */
export interface RawVariableRecord {
  'attribute of'?: string | null;
  'attribute type'?: string | null;
  concept?: string;
  group?: string;
  label?: string;
  name?: string;
  predicateType?: string | null;
}

/**
 * groups.json, one entry per table. The universe key is spelled with a trailing space
 * (`"universe "`), and tables that publish no universe omit it.
 */
export interface RawGroupsJson {
  groups?: Array<{ name?: string; 'universe '?: string; universe?: string }>;
}
