/**
 * @fileoverview The indicator CSV read whole or refused whole.
 * @module tests/services/census-files/indicator-file.test
 */
import { describe, expect, it } from 'vitest';
import { INDICATOR_DATASETS, indicatorCsv, indicatorFile } from '../../helpers/indicator-files.js';

const resconst = indicatorCsv('eits/resconst');
/** `text` with `from` replaced once, so a case that no longer applies fails as itself. */
function edit(text: string, from: string | RegExp, to: string): string {
  const edited = text.replace(from, () => to);
  if (edited === text) throw new Error(`Nothing to replace: ${from}`);
  return edited;
}
const withRow = (row: string) => `${resconst}${row}\r\n`;

describe('parseIndicatorFile', () => {
  it.each([
    ['eits/resconst', 'month', '1959-01', '2026-11', '2026-12-23', 5],
    ['eits/ressales', 'month', '1963-01', '2026-11', '2026-12-23', 5],
    ['eits/marts', 'month', '1992-01', '2026-11', '2026-12-16', 1],
    ['eits/hv', 'quarter', '1956-Q1', '2026-Q3', '2026-10-28', 5],
    ['eits/bfs', 'month', '2004-07', '2026-11', '2026-12-11', 57],
  ] as const)('reads %s', (dataset, frequency, oldest, newest, updated, places) => {
    const file = indicatorFile(dataset);
    expect(file).toMatchObject({
      dataset,
      frequency,
      oldest: { code: oldest },
      newest: { code: newest },
      updated,
      unnamed: [],
    });
    expect(file.geographies).toHaveLength(places);
    // Each file lists the rest of its year, which holds nothing yet.
    expect(file.periods.at(-1)?.code).toBe(frequency === 'month' ? '2026-12' : '2026-Q4');
  });

  it('reads places by name, since NE is the Northeast in one file and Nebraska in another', () => {
    expect(resconst).toContain('2,NO,"Northeast"');
    expect(indicatorCsv('eits/hv')).toContain('2,NE,"Northeast"');
    expect(indicatorCsv('eits/bfs')).toContain('33,NE,"Nebraska"');
    expect(indicatorFile('eits/hv').geographies).toEqual([
      { level: 'us', fips: '1', name: 'United States' },
      { level: 'region', fips: '1', name: 'Northeast Region' },
      { level: 'region', fips: '2', name: 'Midwest Region' },
      { level: 'region', fips: '3', name: 'South Region' },
      { level: 'region', fips: '4', name: 'West Region' },
    ]);
    const { geographies } = indicatorFile('eits/bfs');
    expect(geographies).toContainEqual({ level: 'state', fips: '31', name: 'Nebraska' });
    expect(geographies.at(-1)).toEqual({ level: 'state', fips: '72', name: 'Puerto Rico' });
    expect(geographies.filter(({ level }) => level === 'us')).toEqual([
      { level: 'us', fips: '1', name: 'United States' },
    ]);
  });

  it('pairs each annual rate with the count of the same thing', () => {
    expect([...indicatorFile('eits/resconst').annualRates]).toEqual(
      expect.arrayContaining([
        ['APERMITS_TOTAL_SA', 'PERMITS_TOTAL'],
        ['ASTARTS_TOTAL_SA', 'STARTS_TOTAL'],
        ['ACOMPLETIONS_MULTI_SA', 'COMPLETIONS_MULTI'],
      ]),
    );
    expect(indicatorFile('eits/ressales').annualRates.get('ASOLD_TOTAL_SA')).toBe('SOLD_TOTAL');
    // The error of a rate is a percent, not a rate.
    expect(indicatorFile('eits/resconst').annualRates.has('ASTARTS_E_TOTAL_SA')).toBe(false);
    for (const dataset of ['eits/marts', 'eits/hv', 'eits/bfs'] as const)
      expect(indicatorFile(dataset).annualRates.size).toBe(0);
  });

  it('leaves out a place it has no code for and keeps the rest', () => {
    const file = indicatorFile('eits/resconst', edit(resconst, '"Midwest"', '"North Central"'));
    expect(file.unnamed).toEqual(['North Central']);
    expect(file.geographies.map(({ name }) => name)).toEqual([
      'United States',
      'Northeast Region',
      'South Region',
      'West Region',
    ]);
    expect(file.series.size).toBe(48);
  });

  it('takes a new category and a new measure without an edit here', () => {
    const csv = edit(
      edit(resconst, '\r\n\n\nDATA TYPES', '\r\n9,RENOVATED,"Units Renovated",0\r\n\n\nDATA TYPES'),
      '\r\n\n\nERROR TYPES',
      '\r\n4,DUPLEX,"Duplexes",K\r\n\n\nERROR TYPES',
    );
    const file = indicatorFile('eits/resconst', `${csv}815,9,4,0,1,0,12.5\r\n`);
    expect(file.series.size).toBe(49);
    expect(file.variables.at(-1)).toEqual({
      code: 'RENOVATED_DUPLEX',
      label: 'Units Renovated — Duplexes (thousands, not seasonally adjusted)',
      concept: 'New Residential Construction',
      predicateType: 'float',
    });
  });

  it('reads a period name with or without its hyphen', () => {
    const csv = edit(resconst, '\r\n815,Nov-2026\r\n', '\r\n815,Nov2026\r\n');
    expect(indicatorFile('eits/resconst', csv).newest.code).toBe('2026-11');
  });

  it('holds a cell with nothing in it as unpublished', () => {
    const file = indicatorFile('eits/resconst', withRow('816,4,1,0,1,1,'));
    expect(file.newest.code).toBe('2026-11');
    expect(file.symbols).toEqual([]);
  });

  it('keeps an unknown text as text, and padded or long numbers as numbers', () => {
    const file = indicatorFile(
      'eits/resconst',
      `${withRow('816,4,1,0,1,1,n.a.')}816,5,1,0,1,0, 90.6 \r\n816,2,1,0,1,0,12345678901234567\r\n`,
    );
    const at = file.periods.length - 1;
    expect(file.symbols).toEqual(['n.a.']);
    expect(file.series.get('ASTARTS_TOTAL_SA')?.[0]?.states[at]).toBe(2);
    expect(file.series.get('STARTS_TOTAL')?.[0]?.values[at]).toBe(90.6);
    expect(file.series.get('PERMITS_TOTAL')?.[0]?.values[at]).toBe(Number('12345678901234567'));
  });

  it.each([
    ['no CATEGORIES', edit(resconst, 'CATEGORIES\r\n', 'GROUPS\r\n')],
    ['no DATA TYPES', edit(resconst, '\nDATA TYPES\r\n', '\nTYPES\r\n')],
    ['no GEO LEVELS', edit(resconst, '\nGEO LEVELS\r\n', '\nPLACES\r\n')],
    ['no TIME PERIODS', edit(resconst, '\nTIME PERIODS\r\n', '\nPERIODS\r\n')],
    ['no NOTES', edit(resconst, '\nNOTES\r\n', '\nREMARKS\r\n')],
    ['no DATA UPDATED ON', edit(resconst, '\nDATA UPDATED ON\r\n', '\nUPDATED\r\n')],
    ['no DATA', edit(resconst, '\nDATA\r\n', '\nROWS\r\n')],
    ['ERROR TYPES gone while rows still have them', edit(resconst, '\nERROR TYPES\r\n', '\nE\r\n')],
    ['a changed table header', edit(resconst, 'cat_code,cat_desc', 'cat_desc,cat_code')],
    ['a changed data header', edit(resconst, 'is_adj,val', 'is_adj,value')],
    ['a table row of another width', edit(resconst, '1,TOTAL,"Total Units",K', '1,TOTAL,K')],
    ['two table rows with one index', edit(resconst, '2,SINGLE,', '1,SINGLE,')],
    ['an unclosed quote', edit(resconst, '"Total Units",K', '"Total Units,K')],
    ['a code with other characters', edit(resconst, ',PERMITS,', ',PER-MITS,')],
    ['a lowercase code', edit(resconst, ',PERMITS,', ',permits,')],
    ['two categories with one code', edit(resconst, ',COMPLETIONS,', ',STARTS,')],
    ['an unreadable period', edit(resconst, ',Nov-2026', ',11/2026')],
    ['one period twice', edit(resconst, ',Dec-2026', ',Nov-2026')],
    ['months beside quarters', edit(resconst, ',Dec-2026', ',Q4-2026')],
    ['one place twice', edit(resconst, '"Midwest"', '"South"')],
    ['an unreadable update date', edit(resconst, '23-Dec-26', 'December 23')],
    ['an impossible update date', edit(resconst, '23-Dec-26', '45-Dec-26')],
    ['a period no table lists', withRow('900,4,1,0,1,1,5')],
    ['a category no table lists', withRow('816,20,1,0,1,1,5')],
    ['a measure no table lists', withRow('816,4,9,0,1,1,5')],
    ['an error no table lists', withRow('816,4,0,9,1,1,5')],
    ['a place no table lists', withRow('816,4,1,0,9,1,5')],
    ['an error row that names a measure', withRow('816,4,1,1,1,1,5')],
    ['an adjustment other than 0 and 1', withRow('816,4,1,0,1,2,5')],
    ['a row of another width', withRow('816,4,1,0,1,1')],
    ['a number with a thousands comma', withRow('816,4,1,0,1,1,1,191')],
    ['one cell twice', withRow('815,4,1,0,1,1,1191')],
    ['no national rows', edit(resconst, '"United States"', '"Canada"')],
    ['no rows', resconst.slice(0, resconst.indexOf('is_adj,val\r\n') + 'is_adj,val\r\n'.length)],
    ['nothing', ''],
  ])('refuses a file with %s', (_, csv) => {
    let error: { data?: Record<string, unknown> } | undefined;
    try {
      indicatorFile('eits/resconst', csv);
    } catch (thrown) {
      error = thrown as typeof error;
    }
    expect(error?.data).toMatchObject({
      reason: 'upstream_error',
      retryable: false,
      recovery: { hint: expect.stringContaining('has changed layout') },
    });
  });

  it('refuses more cells than it has room for, without allocating them', () => {
    const periods = Array.from(
      { length: 9_000 },
      (_, i) => `${i + 1},Q${(i % 4) + 1}-${1000 + Math.floor(i / 4)}`,
    );
    const categories = Array.from({ length: 500 }, (_, i) => `${i + 1},C${i},"Category ${i}",0`);
    const csv = [
      'CATEGORIES',
      'cat_idx,cat_code,cat_desc,cat_indent',
      ...categories,
      'DATA TYPES',
      'dt_idx,dt_code,dt_desc,dt_unit',
      '1,T,"Total",K',
      'GEO LEVELS',
      'geo_idx,geo_code,geo_desc',
      '1,US,"United States"',
      'TIME PERIODS',
      'per_idx,per_name',
      ...periods,
      'NOTES',
      'DATA UPDATED ON',
      'Friday, 11-Dec-26 09:05:02 EST',
      'DATA',
      'per_idx,cat_idx,dt_idx,geo_idx,is_adj,val',
      ...categories.map((_, i) => `1,${i + 1},1,1,0,5`),
      '',
    ].join('\r\n');
    expect(() => indicatorFile('eits/hv', csv)).toThrow('does not match the layout');
    const fits = edit(csv, /(?:\r\n1,\d+,1,1,0,5){100}\r\n$/, '\r\n');
    expect(indicatorFile('eits/hv', fits).series.size).toBe(400);
  });

  it('reads every published cell of each fixture', () => {
    for (const dataset of INDICATOR_DATASETS) {
      const csv = indicatorCsv(dataset);
      const rows = csv.slice(csv.indexOf('is_adj,val\r\n')).split('\r\n').slice(1).filter(Boolean);
      let cells = 0;
      for (const column of indicatorFile(dataset).series.values())
        for (const series of column) cells += series?.states.filter(Boolean).length ?? 0;
      expect(cells).toBe(rows.length);
    }
  });
});
