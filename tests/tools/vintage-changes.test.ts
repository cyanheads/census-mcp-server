/**
 * @fileoverview Label, title and dollar-year changes across vintages, over labels and titles copied
 * from the published variables.json of each vintage.
 * @module tests/tools/vintage-changes.test
 */
import { describe, expect, it } from 'vitest';
import {
  describeVintageChanges as changesForDataset,
  dollarYearOf,
  type VintageMetadata,
} from '@/mcp-server/tools/vintage-changes.js';

const describeVintageChanges = (vintages: VintageMetadata[]) =>
  changesForDataset(vintages, 'acs/acs5');

const LABELS_TAIL =
  ' Check variable_labels_by_year before comparing estimates. A label change alone does not establish a change in meaning.';
const TITLES_TAIL =
  ' Check variable_concepts_by_year before comparing estimates. A title difference alone does not establish a change in meaning.';

/** Vintages of a query that names `codes`; a code with no entry for a year is not published in it. */
const query = (
  codes: Record<string, Record<number, { label?: string; title?: string }>>,
): VintageMetadata[] => {
  const years = new Set(Object.values(codes).flatMap((entries) => Object.keys(entries)));
  return [...years].sort().map((year) => {
    const vintage = {
      year: Number(year),
      labels: {} as Record<string, string>,
      concepts: {} as Record<string, string>,
      variables: [] as string[],
    };
    for (const [code, entries] of Object.entries(codes)) {
      const entry = entries[Number(year)];
      if (!entry) continue;
      vintage.variables.push(code);
      if (entry.label) vintage.labels[code] = entry.label;
      if (entry.title) vintage.concepts[code] = entry.title;
    }
    return vintage;
  });
};
const perYear = <T>(years: number[], of: (year: number) => T) =>
  Object.fromEntries(years.map((year) => [year, of(year)]));

const medianIncome = (year: number) => ({
  label: `Estimate!!Median household income in the past 12 months (in ${year} ${year === 2014 ? 'Inflation' : 'inflation'}-adjusted dollars)`,
  title:
    year === 2024
      ? 'Median Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)'
      : `MEDIAN HOUSEHOLD INCOME IN THE PAST 12 MONTHS (IN ${year} INFLATION-ADJUSTED DOLLARS)`,
});
const s1901 = (year: number) =>
  year === 2024
    ? 'Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)'
    : `INCOME IN THE PAST 12 MONTHS (IN ${year} INFLATION-ADJUSTED DOLLARS)`;
const dollarSentence = (codes: string) =>
  `Dollar amounts and brackets are in each year's own dollars for ${codes}, so changes between years include inflation.`;

describe('dollarYearOf', () => {
  const income = 'INCOME AND BENEFITS (IN 2024 INFLATION-ADJUSTED DOLLARS)';
  const profile = 'Selected Economic Characteristics';
  it.each([
    ['B19013_001E', medianIncome(2024).label, medianIncome(2024).title],
    [
      'DP03_0062E',
      `Estimate!!${income}!!Total households!!Median household income (dollars)`,
      profile,
    ],
    ['DP03_0052E', `Estimate!!${income}!!Total households!!Less than $10,000`, profile],
    ['S1901_C01_012E', 'Estimate!!Households!!Median income (dollars)', s1901(2024)],
    ['S1901_C01_002E', 'Estimate!!Households!!Total!!Less than $10,000', s1901(2024)],
    [
      'B19001_002M',
      'Margin of Error!!Total:!!Less than $10,000',
      'Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
    ],
    [
      'B24081_002E',
      'Estimate!!Total:!!Private for-profit wage and salary workers:',
      'Class of Worker by Median Earnings in the Past 12 Months (in 2024 Inflation-Adjusted Dollars) for the Civilian Employed Population 16 Years and Over',
    ],
    [
      'S1811_C01_052E',
      'Estimate!!Total Civilian Noninstitutionalized Population!!EARNINGS IN PAST 12 MONTHS (IN 2024 INFLATION ADJUSTED DOLLARS)!!Population Age 16 and over with earnings!!Median Earnings',
      'Selected Economic Characteristics for the Civilian Noninstitutionalized Population by Disability Status',
    ],
  ])('%s is stated in dollars', (code, label, title) => {
    expect(dollarYearOf(code, label, title)).toBe('2024');
  });

  it.each([
    ['a count under the heading', 'DP03_0051E', `Estimate!!${income}!!Total households`, profile],
    [
      'a percentage under the heading',
      'DP03_0066PE',
      `Percent!!${income}!!Total households!!With Social Security`,
      profile,
    ],
    ['a count under the title', 'S1901_C01_001E', 'Estimate!!Households!!Total', s1901(2024)],
    [
      'people with earnings',
      'S0501_C01_079E',
      'Estimate!!Total!!EARNINGS IN THE PAST 12 MONTHS (IN 2024 INFLATION-ADJUSTED DOLLARS) FOR FULL-TIME, YEAR-ROUND WORKERS!!Population 16 years and over with earnings',
      'Selected Characteristics of the Native and Foreign-Born Populations',
    ],
    [
      'a ratio of two medians',
      'S2411_C04_001E',
      "Estimate!!Women's earnings as a percentage of men's median earnings (dollars)!!Civilian employed population 16 years and over with earnings",
      'Occupation by Sex and Median Earnings in the Past 12 Months (in 2024 Inflation-Adjusted Dollars) for the Civilian Employed Population 16 Years and Over',
    ],
    ['a population', 'B01003_001E', 'Estimate!!Total', 'Total Population'],
    // Rents are dollars, but neither text says which year's.
    ['a rent', 'B25064_001E', 'Estimate!!Median gross rent', 'Median Gross Rent (Dollars)'],
  ])('%s is not', (_kind, code, label, title) => {
    expect(dollarYearOf(code, label, title)).toBeUndefined();
  });

  it('reads labels in time linear in their length', () => {
    const shapes: Array<[string, (n: number) => string]> = [
      ['phrases left open', (n) => 'in 2024 inflation-'.repeat(n / 18)],
      ['digits', (n) => `in ${'2'.repeat(n)}`],
      ['dollar signs', (n) => '$'.repeat(n)],
      ['opened parentheses', (n) => '(dollars'.repeat(n / 8)],
      ['percentages left open', (n) => 'percentage o'.repeat(n / 12)],
      ['measures run together', (n) => 'per capit median'.repeat(n / 16)],
      ['one line ending in a break', (n) => `${'median$ '.repeat(n / 8)}\ny`],
      ['breaks throughout', (n) => 'in 2024\r\n'.repeat(n / 9)],
    ];
    const measureUs = (fn: () => void, reps: number) => {
      const before = process.threadCpuUsage();
      for (let i = 0; i < reps; i++) fn();
      const { user, system } = process.threadCpuUsage(before);
      return (user + system) / reps;
    };
    // The dollar year in the title sends every label through each test.
    const title = 'Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)';
    const read = (label: string) =>
      describeVintageChanges(
        query({ S1901_C01_001E: perYear([2019, 2024], () => ({ label, title })) }),
      );
    for (const [name, make] of shapes) {
      const small = make(5_000);
      for (let i = 0; i < 50; i++) read(small);
      let slowestBase = 1;
      for (const size of [10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
        const big = make(size);
        let leastUs = Number.POSITIVE_INFINITY;
        for (let trial = 0; trial < 5; trial++) {
          slowestBase = Math.max(
            slowestBase,
            measureUs(() => read(small), 10),
          );
          leastUs = Math.min(
            leastUs,
            measureUs(() => read(big), size >= 160_000 ? 1 : 3),
          );
        }
        expect(leastUs / slowestBase, `${name} at ${size}`).toBeLessThan((4 * size) / 5_000);
      }
    }
  }, 0);
});

describe('dollar years (#202)', () => {
  it('names a code whose label states each year, and lists every label', () => {
    const years = [2014, 2019, 2024];
    const changes = describeVintageChanges(query({ B19013_001E: perYear(years, medianIncome) }));
    expect(changes.notices).toEqual([dollarSentence('B19013_001E (2014, 2019, 2024)')]);
    expect(changes.labels).toEqual({
      B19013_001E: {
        2014: 'Estimate!!Median household income in the past 12 months (in 2014 Inflation-adjusted dollars)',
        2019: 'Estimate!!Median household income in the past 12 months (in 2019 inflation-adjusted dollars)',
        2024: 'Estimate!!Median household income in the past 12 months (in 2024 inflation-adjusted dollars)',
      },
    });
    // The labels already say it, so the titles that say it too are left out.
    expect(changes.concepts).toBeUndefined();
  });

  it("lists each year's title when only the title states the year", () => {
    const changes = describeVintageChanges(
      query({
        S1901_C01_012E: {
          2015: { label: 'Households!!Estimate!!Median income (dollars)', title: s1901(2015) },
          2024: { label: 'Estimate!!Households!!Median income (dollars)', title: s1901(2024) },
        },
        S1901_C01_001E: {
          2015: { label: 'Households!!Estimate!!Total', title: s1901(2015) },
          2024: { label: 'Estimate!!Households!!Total', title: s1901(2024) },
        },
      }),
    );
    expect(changes.notices).toEqual([dollarSentence('S1901_C01_012E (2015, 2024)')]);
    expect(changes.labels).toBeUndefined();
    expect(changes.concepts).toEqual({
      S1901_C01_012E: {
        2015: 'INCOME IN THE PAST 12 MONTHS (IN 2015 INFLATION-ADJUSTED DOLLARS)',
        2024: 'Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)',
      },
    });
  });

  it('puts a code that also changed its wording in both sentences, each with its own years', () => {
    const unstated = 'Total Civilian Noninstitutionalized Population!!Estimate!!Median Earnings';
    const stated = (year: number) =>
      `Estimate!!Total Civilian Noninstitutionalized Population!!EARNINGS IN PAST 12 MONTHS (IN ${year} INFLATION ADJUSTED DOLLARS)!!Population Age 16 and over with earnings!!Median Earnings`;
    const changes = describeVintageChanges(
      query({
        S1811_C01_052E: {
          2014: { label: unstated },
          2015: { label: unstated },
          ...perYear([2017, 2019, 2024], (year) => ({ label: stated(year) })),
        },
      }),
    );
    expect(changes.notices).toEqual([
      dollarSentence('S1811_C01_052E (2017, 2019, 2024)'),
      `Labels differ by year for S1811_C01_052E (2014, 2017). Each holds until the next year listed.${LABELS_TAIL}`,
    ]);
    expect(changes.labels).toEqual({
      S1811_C01_052E: {
        2014: unstated,
        2017: stated(2017),
        2019: stated(2019),
        2024: stated(2024),
      },
    });
    const alike = query({
      S1811_C01_052E: perYear([2019, 2024], (year) => ({ label: stated(year) })),
    });
    expect(describeVintageChanges(alike).notices).toEqual([
      dollarSentence('S1811_C01_052E (2019, 2024)'),
    ]);
  });

  it('skips codes seen once and warns about rents without inventing label changes', () => {
    const cprofile = (estimates: string) => (year: number) => ({
      label: `${estimates} Estimates!!INCOME AND BENEFITS (IN ${year} INFLATION-ADJUSTED DOLLARS)!!Total households!!Median household income (dollars)`,
    });
    const changes = describeVintageChanges(
      query({
        CP03_2019_062E: perYear([2019, 2024], cprofile('2015-2019')),
        CP03_2024_062E: perYear([2024], cprofile('2020-2024')),
      }),
    );
    expect(changes.notices).toEqual([dollarSentence('CP03_2019_062E (2019, 2024)')]);
    const plain = describeVintageChanges(
      query({
        B01003_001E: {
          2019: { label: 'Estimate!!Total', title: 'TOTAL POPULATION' },
          2024: { label: 'Estimate!!Total', title: 'Total Population' },
        },
        B25064_001E: {
          2019: { label: 'Estimate!!Median gross rent', title: 'MEDIAN GROSS RENT (DOLLARS)' },
          2024: { label: 'Estimate!!Median gross rent', title: 'Median Gross Rent (Dollars)' },
        },
      }),
    );
    expect(plain).toEqual({
      notices: [dollarSentence('B25064_001E (2019, 2024)')],
      labels: undefined,
      concepts: undefined,
    });
  });

  const alike = (label: string, title: string) => perYear([2019, 2024], () => ({ label, title }));

  it.each([
    ['B25064_001M', 'Margin of Error!!Median gross rent', 'Median Gross Rent (Dollars)'],
    [
      'B19080_005E',
      'Estimate!!Lower Limit of Top 5 Percent',
      'Household Income Quintile Upper Limits',
    ],
    ['B19081_006M', 'Margin of Error!!Top 5 Percent', 'Mean Household Income of Quintiles'],
    ['B25077_001E', 'Estimate!!Median value (dollars)', 'Median Value (Dollars)'],
    [
      'B25088_001E',
      'Estimate!!Median selected monthly owner costs (dollars) --!!Total:',
      'Median Selected Monthly Owner Costs (Dollars) by Mortgage Status',
    ],
    [
      'B25031_002E',
      'Estimate!!Median gross rent --!!Total:!!No bedroom',
      'Median Gross Rent by Bedrooms',
    ],
    ['B25107_001E', 'Estimate!!Median value --!!Total:', 'Median Value by Year Structure Built'],
    [
      'B19081_001E',
      'Estimate!!Quintile Means:!!Lowest Quintile',
      'Mean Household Income of Quintiles',
    ],
    [
      'B26118_001E',
      'Estimate!!Total:',
      'Aggregate Earnings in the Past 12 Months by Group Quarters Type (3 Types) by Sex',
    ],
    [
      'DP04_0134E',
      'Estimate!!GROSS RENT!!Occupied units paying rent!!Median (dollars)',
      'Selected Housing Characteristics',
    ],
    [
      'DP04_0096PE',
      'Percent!!SELECTED MONTHLY OWNER COSTS (SMOC)!!Housing units with a mortgage!!$1,000 to $1,499',
      'Selected Housing Characteristics',
    ],
    [
      'CP04_2019_134E',
      '2015-2019 Estimates!!GROSS RENT!!Occupied units paying rent!!Median (dollars)',
      'Comparative Housing Characteristics',
    ],
    [
      'S2503_C04_040E',
      'Estimate!!Percent owner-occupied housing units!!Occupied housing units!!MONTHLY HOUSING COSTS AS A PERCENTAGE OF HOUSEHOLD INCOME IN THE PAST 12 MONTHS!!$50,000 to $74,999!!30 percent or more',
      'Financial Characteristics',
    ],
    [
      'S0102_C01_106E',
      'Estimate!!Total!!Renter-occupied housing units!!GROSS RENT!!Median gross rent (dollars)',
      'Population 60 Years and Over in the United States',
    ],
    ['K202511_001E', 'Estimate!!Median gross rent', 'Median Gross Rent (Dollars)'],
  ])('reads the unit of %s without a dollar year', (code, label, title) => {
    const changes = describeVintageChanges(query({ [code]: alike(label, title) }));
    expect(changes.notices).toEqual([dollarSentence(`${code} (2019, 2024)`)]);
  });
  it('counts only brackets in a whole rent table and skips an amount seen once', () => {
    const vintages = [2019, 2024].map((year) => ({
      year,
      variables: year === 2024 ? ['CP04_2024_134E'] : [],
      group: { id: 'B25063', columns: ['B25063_001E', 'B25063_010E'] },
      concepts: { B25063: 'Gross Rent' },
      labels: {
        B25063_001E: 'Estimate!!Total:',
        B25063_010E: 'Estimate!!Total:!!With cash rent:!!$400 to $449',
        ...(year === 2024 && {
          CP04_2024_134E:
            '2020-2024 Estimates!!GROSS RENT!!Occupied units paying rent!!Median (dollars)',
        }),
      },
    }));
    expect(describeVintageChanges(vintages).notices).toEqual([
      dollarSentence('B25063_010E (2019, 2024)'),
    ]);
  });
  it.each([
    ['a rent', 'B25064_001E', 'Estimate!!Median gross rent', 'Median Gross Rent (Dollars)'],
    [
      'a rent bracket',
      'B25063_010E',
      'Estimate!!Total:!!With cash rent:!!$400 to $449',
      'Gross Rent',
    ],
    [
      'an amount with no dollar word',
      'B19080_001E',
      'Estimate!!Quintile Upper Limits:!!Lowest Quintile',
      'Household Income Quintile Upper Limits',
    ],
  ])('says %s beside a dated code is in different dollars too', (_kind, code, label, title) => {
    const changes = describeVintageChanges(
      query({ B19013_001E: perYear([2019, 2024], medianIncome), [code]: alike(label, title) }),
    );
    expect(changes.notices).toEqual([
      dollarSentence(`B19013_001E (2019, 2024); ${code} (2019, 2024)`),
    ]);
    expect(Object.keys(changes.labels ?? {})).toEqual(['B19013_001E']);
  });

  it('reads the housing median repeated in the subject table’s percent column', () => {
    const data = query({
      S2503_C02_024E: alike(
        'Estimate!!Percent occupied housing units!!Occupied housing units!!MONTHLY HOUSING COSTS!!Median (dollars)',
        'Financial Characteristics',
      ),
    });
    expect(changesForDataset(data, 'acs/acs5/subject').notices).toEqual([
      dollarSentence('S2503_C02_024E (2019, 2024)'),
    ]);
    expect(changesForDataset(data, 'cbp').notices).toEqual([]);
  });

  it('adds nothing about other amounts beside a count, a poverty rate or a rent burden', () => {
    const changes = describeVintageChanges(
      query({
        B19013_001E: perYear([2019, 2024], medianIncome),
        B01003_001E: alike('Estimate!!Total', 'Total Population'),
        B25063_001E: alike('Estimate!!Total:', 'Gross Rent'),
        B25063_002E: alike('Estimate!!Total:!!With cash rent:', 'Gross Rent'),
        B25063_027E: alike('Estimate!!Total:!!No cash rent', 'Gross Rent'),
        B19082_006E: alike(
          'Estimate!!Top 5 Percent',
          'Shares of Aggregate Household Income by Quintile',
        ),
        B19082_001E: alike(
          'Estimate!!Quintile Share of Aggregate Income:!!Lowest Quintile',
          'Shares of Aggregate Household Income by Quintile',
        ),
        DP04_0134PE: alike(
          'Percent!!GROSS RENT!!Occupied units paying rent!!Median (dollars)',
          'Selected Housing Characteristics',
        ),
        S1701_C03_058E: alike(
          'Estimate!!Percent below poverty level!!UNRELATED INDIVIDUALS FOR WHOM POVERTY STATUS IS DETERMINED!!Mean income deficit for unrelated individuals (dollars)',
          'Poverty Status in the Past 12 Months',
        ),
        S9801_C05_014E: alike(
          'Estimate!!Median coefficient of variation across tracts!!All persons!!CHARACTERISTIC!!Income and Benefits: Household Income $15,000 to $24,999',
          'Quality Standards Metrics',
        ),
        DP03_0119PE: alike(
          'Percent!!PERCENTAGE OF FAMILIES AND PEOPLE WHOSE INCOME IN THE PAST 12 MONTHS IS BELOW THE POVERTY LEVEL!!All families',
          'Selected Economic Characteristics',
        ),
        B25071_001E: alike(
          'Estimate!!Median gross rent as a percentage of household income',
          'Median Gross Rent as a Percentage of Household Income in the Past 12 Months (Dollars)',
        ),
        S1901_C01_001E: perYear([2019, 2024], (year) => ({
          label: 'Estimate!!Households!!Total',
          title: s1901(year),
        })),
      }),
    );
    expect(changes.notices).toEqual([dollarSentence('B19013_001E (2019, 2024)')]);
  });
});

describe('changes that hold (#208)', () => {
  const county = (year: number) =>
    year === 2017
      ? 'All Sectors: County Business Patterns  by Legal Form of Organization and Employment Size Class for U.S., States, and Selected Geographies: 2017'
      : `All Sectors: County Business Patterns, including ZIP Code Business Patterns, by Legal Form of Organization and Employment Size Class for the U.S., States, and Selected Geographies: ${year}`;
  const years = [2017, 2018, 2019, 2020, 2021, 2022, 2023];
  // The 2018 dictionary files these columns under two tables, so the server has no title for them.
  const cbp = (label: string) =>
    perYear(years, (year) => ({ label, ...(year !== 2018 && { title: county(year) }) }));

  it('lists the first year and each change, naming the year that has no single title', () => {
    const changes = describeVintageChanges(
      query({ ESTAB: cbp('Number of establishments'), EMP: cbp('Number of employees') }),
    );
    expect(changes.notices).toEqual([
      `Table titles differ by year for ESTAB (2017, 2019); EMP (2017, 2019). Each holds until the next year listed, except in 2018, which has no single table title.${TITLES_TAIL}`,
    ]);
    const titles = { 2017: county(2017), 2019: county(2019) };
    expect(changes.concepts).toEqual({ ESTAB: titles, EMP: titles });
    expect(changes.labels).toBeUndefined();
  });

  it('names the code an exception applies to when another code has its title that year', () => {
    const changes = describeVintageChanges(
      query({
        ESTAB: cbp('Number of establishments'),
        PAYANN: perYear(years, (year) => ({ label: 'Annual payroll', title: county(year) })),
      }),
    );
    expect(changes.notices[0]).toContain(
      'ESTAB (2017, 2019); PAYANN (2017, 2018). Each holds until the next year listed, except for ESTAB in 2018, which has no single table title.',
    );
  });

  it('lists a change back', () => {
    const label = (start: string) => ({
      label: `${start}!!YEAR STRUCTURE BUILT!!Total housing units`,
    });
    const changes = describeVintageChanges(
      query({
        DP04_0016PE: {
          2014: label('Percent'),
          2018: label('Percent Estimate'),
          2019: label('Percent'),
          2024: label('Percent'),
        },
      }),
    );
    expect(Object.keys(changes.labels?.DP04_0016PE ?? {})).toEqual(['2014', '2018', '2019']);
    expect(changes.notices[0]).toContain(
      'DP04_0016PE (2014, 2018, 2019). Each holds until the next year listed. Check',
    );
  });

  it('adds nothing when every returned year is listed', () => {
    const insured = 'Percent Insured by  Coverage Type!!Estimate!!Total civilian population';
    const uninsured = 'Estimate!!Percent Uninsured!!Civilian noninstitutionalized population';
    const changes = describeVintageChanges(
      query({ S2701_C05_001E: { 2014: { label: insured }, 2024: { label: uninsured } } }),
    );
    expect(changes.notices).toEqual([
      `Labels differ by year for S2701_C05_001E (2014, 2024).${LABELS_TAIL}`,
    ]);
    // 2012 returned rows without the code, so it is neither listed nor an exception.
    const beside = describeVintageChanges(
      query({
        B: perYear([2012, 2014, 2024], () => ({ label: 'Same' })),
        S2701_C05_001E: { 2014: { label: insured }, 2024: { label: uninsured } },
      }),
    );
    expect(beside).toEqual(changes);
  });

  it('reads the years as numbers, whatever order they arrive in', () => {
    const [first, second, third] = query({
      A: { 2012: { label: 'a' }, 2014: { label: 'b' }, 2015: { label: 'b' } },
    }) as [VintageMetadata, VintageMetadata, VintageMetadata];
    expect(describeVintageChanges([third, first, second]).labels).toEqual({
      A: { 2012: 'a', 2014: 'b' },
    });
  });
});

describe('a whole table', () => {
  /** `count` income lines of DP03 and as many lines whose wording changes in 2019. */
  const dp03 = (count: number, years: number[], requested: string[] = []): VintageMetadata[] =>
    years.map((year) => {
      const labels: Record<string, string> = {};
      for (let line = 1; line <= count; line++) {
        labels[`DP03_${line}E`] =
          `Estimate!!INCOME AND BENEFITS (IN ${year} INFLATION-ADJUSTED DOLLARS)!!Total households!!Bracket ${line} $10,000`;
        labels[`DP03_9${line}E`] = `${year < 2019 ? 'Number' : 'Estimate'}!!Commuting ${line}`;
      }
      const columns = Object.keys(labels);
      return {
        year,
        labels,
        concepts: { DP03: 'Selected Economic Characteristics' },
        group: { id: 'DP03', columns },
        variables: requested,
      };
    });

  it('counts its dollar columns past ten, and leaves them out of the label map', () => {
    const changes = describeVintageChanges(dp03(11, [2014, 2019, 2024]));
    expect(changes.notices[0]).toBe(dollarSentence('11 columns of DP03 (2014, 2019, 2024)'));
    expect(changes.notices[1]).toContain(
      'Labels differ by year for 11 columns of DP03 (2014, 2019). Each holds until the next year listed. Check',
    );
    expect(Object.keys(changes.labels ?? {})).toHaveLength(11);
    expect(changes.labels).not.toHaveProperty('DP03_1E');
  });

  it('names ten or fewer, and a column the query also asked for', () => {
    const few = describeVintageChanges(dp03(2, [2019, 2024]));
    expect(few.notices).toEqual([dollarSentence('DP03_1E (2019, 2024); DP03_2E (2019, 2024)')]);
    expect(few.labels).toBeUndefined();

    const beside = describeVintageChanges(dp03(11, [2019, 2024], ['DP03_3E']));
    expect(beside.notices).toEqual([
      dollarSentence('DP03_3E (2019, 2024); 11 columns of DP03 (2019, 2024)'),
    ]);
    expect(Object.keys(beside.labels ?? {})).toEqual(['DP03_3E']);
  });

  it('lists its title for each year when that is where the dollar year is', () => {
    const title = (year: number) =>
      `HOUSEHOLD INCOME IN THE PAST 12 MONTHS (IN ${year} INFLATION-ADJUSTED DOLLARS)`;
    const vintage = (year: number): VintageMetadata => ({
      year,
      labels: {
        B19001_001E: 'Estimate!!Total:',
        B19001_002E: 'Estimate!!Total:!!Less than $10,000',
      },
      concepts: { B19001: title(year) },
      group: { id: 'B19001', columns: ['B19001_001E', 'B19001_002E'] },
      variables: [],
    });
    const changes = describeVintageChanges([vintage(2014), vintage(2019)]);
    expect(changes.notices).toEqual([dollarSentence('B19001_002E (2014, 2019)')]);
    expect(changes.concepts).toEqual({ B19001: { 2014: title(2014), 2019: title(2019) } });
    expect(changes.labels).toBeUndefined();
  });

  it('counts a table once, however its columns differ in when they changed', () => {
    const years = [2010, 2012, 2014, 2015];
    const vintages = years.map((year): VintageMetadata => {
      const labels = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `S0501_${i}E`,
          // Each column changes in one of three years.
          year >= (years[1 + (i % 3)] ?? 0) ? `New ${i}` : `Old ${i}`,
        ]),
      );
      return {
        year,
        labels,
        concepts: {},
        group: { id: 'S0501', columns: Object.keys(labels) },
        variables: [],
      };
    });
    expect(describeVintageChanges(vintages).notices[0]).toContain(
      'for 12 columns of S0501 (2010, 2012, 2014, 2015). Each holds until the next year listed. Check',
    );
  });
});
