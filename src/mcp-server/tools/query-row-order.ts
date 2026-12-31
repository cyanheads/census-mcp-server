/**
 * @fileoverview Stable Census query paging within a single vintage or annual series.
 * @module mcp-server/tools/query-row-order
 */
import type { CensusDataRow } from '@/services/census-api/types.js';

/**
 * Sort the complete result before slicing. The API can return the same geography's categories in
 * different orders across requests, so ties need the full record key even on a one-row page. The
 * notice calls the rows of one geography and year `kind`.
 */
export function pageOrder(
  rows: CensusDataRow[],
  sortBy: string | undefined,
  direction: 'asc' | 'desc',
  uncheckedFlags: readonly string[],
  kind = 'Categories',
) {
  const unchecked = sortBy !== undefined && uncheckedFlags.includes(sortBy);
  const keyed = rows.map((row) => ({
    row,
    year: sortBy ? (row.record?.YEAR?.code ?? '') : '',
    value: sortBy && !unchecked ? (row.variables[sortBy]?.estimate ?? null) : null,
    // A workforce row's quarter comes ahead of its categories, whose names would sort around it.
    codes: Object.keys(row.record ?? {})
      .sort((a, b) => (a === 'quarter' ? -1 : b === 'quarter' ? 1 : a < b ? -1 : a > b ? 1 : 0))
      .map((column) => row.record?.[column]?.code ?? ''),
  }));
  keyed.sort((a, b) => {
    const x = a.row.geographyGeoid;
    const y = b.row.geographyGeoid;
    if (x !== y) return x < y ? -1 : 1;
    if (a.year !== b.year) return a.year < b.year ? -1 : 1;
    if (a.value !== b.value) {
      if (a.value === null) return 1;
      if (b.value === null) return -1;
      return direction === 'asc' ? a.value - b.value : b.value - a.value;
    }
    for (let i = 0; i < Math.max(a.codes.length, b.codes.length); i++) {
      const left = a.codes[i] ?? '';
      const right = b.codes[i] ?? '';
      if (left !== right) return left < right ? -1 : 1;
    }
    return 0;
  });

  let multiple = false;
  let numeric = false;
  const ordered = keyed.map(({ row, year, value }, index) => {
    const previous = keyed[index - 1];
    if (sortBy && previous?.row.geographyGeoid === row.geographyGeoid && previous.year === year) {
      multiple = true;
      numeric ||= value !== null || previous.value !== null;
    }
    return row;
  });
  if (!sortBy) return { ordered };
  if (!multiple)
    return {
      ordered,
      notice: `Each geography has one row per year, so there are no ${kind.toLowerCase()} to order. Use census_compare_geographies to rank geographies.`,
    };
  if (unchecked)
    return {
      ordered,
      notice: `${kind} remain in code order because the column limit prevented checking the flag for ${sortBy}. Request fewer variables to sort safely.`,
    };
  if (!numeric)
    return {
      ordered,
      notice: `${kind} remain in code order because ${sortBy} has no numeric estimates in the breakdowns.`,
    };
  const quarters = new Set(rows.map((row) => row.record?.quarter?.code)).size;
  return {
    ordered,
    notice: `${kind} are ordered by ${sortBy} ${direction === 'asc' ? 'ascending' : 'descending'} within each geography and year, with ties in record code order and nonnumeric values last.${quarters > 1 ? ' The quarters are ordered together, so set one in predicates to compare categories within it.' : ''}`,
  };
}
