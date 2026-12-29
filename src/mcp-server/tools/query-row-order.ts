/**
 * @fileoverview Stable Census query paging within a single vintage or annual series.
 * @module mcp-server/tools/query-row-order
 */
import type { CensusDataRow } from '@/services/census-api/types.js';

/**
 * Sort the complete result before slicing. The API can return the same geography's categories in
 * different orders across requests, so ties need the full record key even on a one-row page.
 */
export function pageOrder(
  rows: CensusDataRow[],
  sortBy: string | undefined,
  direction: 'asc' | 'desc',
  uncheckedFlags: readonly string[],
) {
  const unchecked = sortBy !== undefined && uncheckedFlags.includes(sortBy);
  const keyed = rows.map((row) => ({
    row,
    year: sortBy ? (row.record?.YEAR?.code ?? '') : '',
    value: sortBy && !unchecked ? (row.variables[sortBy]?.estimate ?? null) : null,
    codes: Object.keys(row.record ?? {})
      .sort()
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
      notice:
        'Each geography has one row per year, so there are no categories to order. Use census_compare_geographies to rank geographies.',
    };
  if (unchecked)
    return {
      ordered,
      notice: `Categories remain in code order because the column limit prevented checking the flag for ${sortBy}. Request fewer variables to sort safely.`,
    };
  if (!numeric)
    return {
      ordered,
      notice: `Categories remain in code order because ${sortBy} has no numeric estimates in the breakdowns.`,
    };
  return {
    ordered,
    notice: `Categories are ordered by ${sortBy} ${direction === 'asc' ? 'ascending' : 'descending'} within each geography and year, with ties in record code order and nonnumeric values last.`,
  };
}
