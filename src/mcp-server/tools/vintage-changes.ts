/**
 * @fileoverview Compare the labels and table titles the vintages of a multi-year query publish: which
 * changed and in which years, and which codes each year states in its own dollars.
 * @module mcp-server/tools/vintage-changes
 */
import { formatYears } from '@/services/census-api/errors.js';
import type { CensusGroup } from '@/services/variable-cache/types.js';

/** What one vintage's dictionary says about the columns its rows key. */
export interface VintageMetadata {
  /** Published table title of each code in `variables`, and of `group` under its table ID. */
  concepts: Readonly<Record<string, string>>;
  /** Table the query requested whole. */
  group?: CensusGroup | undefined;
  /** Published label of every column the rows key. */
  labels: Readonly<Record<string, string>>;
  /** Codes the query named one by one, in the dataset's spelling. */
  variables: readonly string[];
  year: number;
}

/** Text per year, keyed by code or table ID. */
type ByYear = Record<string, Record<string, string>>;
type History = Map<string, Record<string, string>>;

interface Table {
  columns: ReadonlySet<string>;
  id: string;
  /** Its columns the query also named one by one. */
  requested: ReadonlySet<string>;
}

/**
 * The dollar year a label or title states, in any letter case. Subject tables S1811, S2701 and S2702
 * write "inflation adjusted". In every ACS dictionary read it is the vintage's own year.
 */
const DOLLAR_YEAR = /\bin (\d{4}) inflation[- ]adjusted dollars\b/i;

/** Normalize a label for comparison across vintages, its dollar year aside. */
function labelKey(label: string) {
  const parts = label
    .toLowerCase()
    .replace(/\b\d{4}(?= inflation[- ]adjusted dollars\b)/g, 'YEAR')
    .split('!!')
    .map((part) => part.trim().replace(/:$/, ''));
  return JSON.stringify(parts.sort());
}

/** Normalize a table title for comparison across vintages (linear in input length). */
export function conceptKey(concept: string) {
  return concept
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ ?\[\d+\]$/, '')
    .replace(/\b\d{4}(?= inflation[- ]adjusted dollars\b)/g, 'year')
    .replace(/: ?\d{4}(?:-\d{4})?$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The same key with the dollar year kept, so text that differs only there reads as changed. */
const dated = (keyOf: (text: string) => string) => (text: string) =>
  `${DOLLAR_YEAR.exec(text)?.[1] ?? ''} ${keyOf(text)}`;

const DOLLAR_MEASURE = /\b(?:median|mean|aggregate|per capita)\b/i;

/**
 * The dollar year of a column that is a dollar amount, or a count or percentage within a dollar
 * bracket, and undefined for one that only sits under a heading naming that year ("INCOME AND
 * BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)!!Total households!!With Social Security").
 *
 * The label settles it, except on a detailed (`B` or `C`) table, where every line is one measure and
 * the title can name it: `B24121` labels each line with an occupation alone.
 */
export function dollarYearOf(code: string, label: string, title: string): string | undefined {
  const year = (DOLLAR_YEAR.exec(label) ?? DOLLAR_YEAR.exec(title))?.[1];
  if (year === undefined || /percentage of/i.test(label)) return;
  const inDollars =
    /\(dollars\)|\$\d/i.test(label) ||
    DOLLAR_MEASURE.test(label) ||
    (/^[BC]\d/.test(code) && DOLLAR_MEASURE.test(title));
  return inDollars ? year : undefined;
}

/**
 * A dollar bracket changes meaning across ACS vintages even when the cell counts households or
 * reports their share. The housing subject tables repeat the median itself under "Percent",
 * whereas a profile's corresponding PE cell is unavailable. Rent burden (B25071) is a rate
 * even though its title ends in "(Dollars)".
 */
function undatedAmount(code: string, label: string, title: string): boolean {
  if (!/[EM]$/.test(code) || DOLLAR_YEAR.test(label) || DOLLAR_YEAR.test(title)) return false;
  if (/\$\d/.test(label)) return !/quality standards metrics/i.test(title);
  if (/^S250[367]_/.test(code) && /!!Median \(dollars\)$/i.test(label)) return true;
  // “Top 5 Percent” identifies households in these two tables. The measure is still income.
  if (
    /^(?:household income quintile upper limits|mean household income of quintiles)$/i.test(title)
  )
    return true;
  if (/P[EM]$/.test(code) || /\bpercent(?:age)?\b/i.test(label)) return false;
  if (/\(dollars\)/i.test(label)) return true;
  if (!/^[BCK]\d/.test(code) || /\b(?:percentage|shares?)\b/i.test(title)) return false;
  return (
    /\(dollars\b/i.test(title) ||
    /\b(?:median (?:gross rent|value|family (?:household )?income)|(?:aggregate|median) earnings|aggregate income)\b/i.test(
      title,
    )
  );
}

/** The first year of each run of alike entries, or undefined when all of them are alike. */
function changesIn(entries: Readonly<Record<string, string>>, keyOf: (text: string) => string) {
  let previous: string | undefined;
  const runs: Array<[year: string, text: string]> = [];
  for (const [year, text] of Object.entries(entries)) {
    const key = keyOf(text);
    if (key !== previous) runs.push([year, text]);
    previous = key;
  }
  return runs.length > 1 ? Object.fromEntries(runs) : undefined;
}

/** The changes of each code in `history` that `keyFor` gives a key for, in the history's order. */
function collectChanges(
  history: History,
  keyFor: (code: string) => ((text: string) => string) | undefined,
): ByYear | undefined {
  const changed: ByYear = Object.create(null);
  for (const [code, entries] of history) {
    const keyOf = keyFor(code);
    const changes = keyOf && changesIn(entries, keyOf);
    if (changes) changed[code] = changes;
  }
  return Object.keys(changed).length > 0 ? changed : undefined;
}

/** Most columns of a requested table a notice names; past it they are counted. */
const NAMED_COLUMNS = 10;

/**
 * Name each code with its years. Once `table` has more than `NAMED_COLUMNS` columns among them, name
 * only the ones the query requested, then count the table's columns under every year any of them
 * lists.
 */
function listByYear(byYear: ByYear, table?: Table): string {
  const named = ([code, entries]: [string, Record<string, string>]) =>
    `${code} (${Object.keys(entries).join(', ')})`;
  const all = Object.entries(byYear);
  const inTable = all.filter(([code]) => table?.columns.has(code));
  if (!table || inTable.length <= NAMED_COLUMNS) return all.map(named).join('; ');
  const years = [...new Set(inTable.flatMap(([, entries]) => Object.keys(entries)))].sort();
  return [
    ...all.filter(([code]) => table.requested.has(code)).map(named),
    `${inTable.length.toLocaleString('en-US')} columns of ${table.id} (${years.join(', ')})`,
  ].join('; ');
}

/**
 * How to read lists that leave out a year whose rows have the code, or `''` when they leave out
 * none. An entry holds until the next one listed, except where that year's dictionary has no text of
 * its own to compare: `cbp` 2018 files `ESTAB` under two tables, so its title is neither neighbor's.
 */
function describeRuns(
  changed: ByYear,
  history: History,
  returned: ReadonlyMap<string, ReadonlySet<number>>,
  missing: string,
): string {
  const codes = Object.keys(changed);
  const yearsOf = (code: string) => [...(returned.get(code) ?? [])];
  if (codes.every((code) => yearsOf(code).every((year) => changed[code]?.[year] !== undefined)))
    return '';
  const untold = new Map<number, string[]>();
  for (const code of codes)
    for (const year of yearsOf(code))
      if (history.get(code)?.[year] === undefined)
        untold.set(year, [...(untold.get(year) ?? []), code]);
  if (untold.size === 0) return ' Each holds until the next year listed.';
  // The codes are named only when another listed code does have its text that year.
  const groups = Map.groupBy(untold, ([year, without]) =>
    without.length === codes.filter((code) => returned.get(code)?.has(year)).length
      ? ''
      : `for ${without.join(', ')} `,
  );
  const exceptions = [...groups].map(
    ([who, years]) => `${who}in ${formatYears(years.map(([year]) => year))}`,
  );
  return ` Each holds until the next year listed, except ${exceptions.join(' and ')}, which ${untold.size === 1 ? 'has' : 'have'} no ${missing}.`;
}

/**
 * The label and title changes across the vintages that returned rows, those outside the requested
 * page included, with the notice sentences that name them.
 *
 * Two comparisons run over one history. Wording ignores the dollar year and drives the "differ by
 * year" sentences. The dollar year drives a sentence of its own, and lists every year's text for a
 * code the query named. A column of a requested table whose only change is that year is counted in
 * the sentence and left out of the maps, since a table can hold hundreds.
 */
export function describeVintageChanges(
  vintages: readonly VintageMetadata[],
  dataset: string,
): {
  concepts: ByYear | undefined;
  labels: ByYear | undefined;
  notices: string[];
} {
  const labels: History = new Map();
  const titles: History = new Map();
  const returned = new Map<string, Set<number>>();
  const columns = new Set<string>();
  const requested = new Set<string>();
  let tableId: string | undefined;
  const record = (history: History, year: number, texts: Readonly<Record<string, string>>) => {
    for (const [code, text] of Object.entries(texts)) {
      const entries: Record<string, string> = history.get(code) ?? Object.create(null);
      entries[year] = text;
      history.set(code, entries);
    }
  };
  for (const { year, concepts, group, labels: texts, variables } of vintages) {
    record(labels, year, texts);
    record(titles, year, concepts);
    if (group) tableId = group.id;
    for (const code of group?.columns ?? []) columns.add(code);
    for (const code of variables) requested.add(code);
    for (const code of [...variables, ...(group ? [...group.columns, group.id] : [])]) {
      const years = returned.get(code) ?? new Set();
      returned.set(code, years.add(year));
    }
  }
  const table = tableId === undefined ? undefined : { columns, id: tableId, requested };

  const dollars: ByYear = Object.create(null);
  /** Dollar codes whose own label names the year; for the rest only the title does. */
  const labelled = new Set<string>();
  const acs = dataset.startsWith('acs/');
  for (const [code, entries] of labels) {
    const inTable = columns.has(code) && tableId !== undefined ? titles.get(tableId) : undefined;
    const years: Record<string, string> = Object.create(null);
    for (const [year, label] of Object.entries(entries)) {
      const title = titles.get(code)?.[year] ?? inTable?.[year] ?? '';
      const dollarYear = dollarYearOf(code, label, title);
      if (dollarYear) years[year] = dollarYear;
      else if (acs && undatedAmount(code, label, title)) years[year] = year;
    }
    if (new Set(Object.values(years)).size < 2) continue;
    dollars[code] = years;
    if (Object.values(entries).some((label) => DOLLAR_YEAR.test(label))) labelled.add(code);
  }
  const dollarCodes = Object.keys(dollars);
  const titleNamesYear = (code: string) =>
    code === tableId
      ? dollarCodes.some((column) => columns.has(column) && !labelled.has(column))
      : dollars[code] !== undefined && !labelled.has(code);

  const relabelled = collectChanges(labels, () => labelKey);
  const retitled = collectChanges(titles, () => conceptKey);
  const notices: string[] = [];
  if (dollarCodes.length > 0)
    notices.push(
      `Dollar amounts and brackets are in each year's own dollars for ${listByYear(dollars, table)}, so changes between years include inflation.`,
    );
  if (relabelled)
    notices.push(
      `Labels differ by year for ${listByYear(relabelled, table)}.${describeRuns(relabelled, labels, returned, 'published label')} Check variable_labels_by_year before comparing estimates. A label change alone does not establish a change in meaning.`,
    );
  if (retitled)
    notices.push(
      `Table titles differ by year for ${listByYear(retitled)}.${describeRuns(retitled, titles, returned, 'single table title')} Check variable_concepts_by_year before comparing estimates. A title difference alone does not establish a change in meaning.`,
    );
  return {
    notices,
    labels: collectChanges(labels, (code) =>
      labelled.has(code) && requested.has(code) ? dated(labelKey) : labelKey,
    ),
    concepts: collectChanges(titles, (code) =>
      titleNamesYear(code) ? dated(conceptKey) : conceptKey,
    ),
  };
}
