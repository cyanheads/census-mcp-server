/**
 * @fileoverview Tests for census_list_datasets tool.
 * @module tests/tools/census-list-datasets.tool.test
 */

import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { censusListDatasets } from '@/mcp-server/tools/definitions/census-list-datasets.tool.js';
import { readNotice } from '../helpers/markdown-readback.js';

describe('censusListDatasets', () => {
  it('returns all datasets when no filter provided', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({});
    const result = await censusListDatasets.handler(input, ctx);
    expect(result.datasets.length).toBeGreaterThan(0);
    expect(getEnrichment(ctx).totalCount).toBe(result.datasets.length);
    expect(result.datasets[0]).toHaveProperty('dataset_id');
    expect(result.datasets[0]).toHaveProperty('name');
    expect(result.datasets[0]).toHaveProperty('description');
    expect(result.datasets[0]).toHaveProperty('available_years');
  });

  it('includes acs/acs5 in the unfiltered list', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({});
    const result = await censusListDatasets.handler(input, ctx);
    const acs5 = result.datasets.find((d) => d.dataset_id === 'acs/acs5');
    expect(acs5).toBeDefined();
    expect(acs5?.available_years.length).toBeGreaterThan(0);
  });

  it.each([
    ['cbp', 2023, 'NAICS2017'],
    ['ecnbasic', 2022, 'NAICS2022'],
    ['nonemp', 2024, 'NAICS2022'],
    ['abscs', 2024, 'NAICS2022'],
    ['absnesd', 2024, 'NAICS2022'],
    ['timeseries/bds', 2023, 'NAICS'],
  ])(
    'catalogs %s with its latest year and required industry predicate',
    async (id, latestYear, naics) => {
      const ctx = createMockContext();
      const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);
      const entry = result.datasets.find((d) => d.dataset_id === id);

      expect(entry).toBeDefined();
      expect(Math.max(...(entry?.available_years ?? []))).toBe(latestYear);
      expect(entry?.description).toContain(naics);
    },
  );

  /**
   * #101: the business datasets publish manufacturing, retail trade, and transportation and
   * warehousing only as ranges, so a two-digit code inside one returns no row.
   */
  it.each(['cbp', 'ecnbasic', 'nonemp', 'abscs', 'absnesd', 'timeseries/bds'])(
    'tells a caller %s publishes three NAICS sectors only as ranges',
    async (id) => {
      const ctx = createMockContext();
      const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);
      const description = result.datasets.find((d) => d.dataset_id === id)?.description ?? '';

      for (const range of ['31-33', '44-45', '48-49']) expect(description).toContain(range);
      expect(description).toMatch(/a two-digit code inside one[^.]*returns no row/);
    },
  );

  /**
   * These datasets publish levels census_resolve_geography cannot resolve a name to — zip code,
   * congressional district, region, metropolitan division — so the catalog has to name the gap.
   * `us` is a level of all three and resolves from no name at all, so even nonemp, whose named
   * levels all resolve, cannot claim blanket coverage.
   */
  it.each([
    ['cbp', ['congressional district', 'zip code']],
    ['ecnbasic', ['region', 'metropolitan division']],
    ['nonemp', []],
    ['abscs', ['congressional district', 'metropolitan division']],
    ['absnesd', ['metropolitan division']],
  ] as const)(
    'tells a caller which %s geography levels census_resolve_geography cannot reach',
    async (id, unreachable) => {
      const ctx = createMockContext();
      const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);
      const entry = result.datasets.find((d) => d.dataset_id === id);
      const description = entry?.description ?? '';

      expect(description).toContain('census_resolve_geography');

      const gap = description.slice(description.indexOf('census_resolve_geography'));
      expect(gap).toContain('literal value 1');
      for (const level of unreachable) {
        expect(gap).toContain(level);
      }
      if (unreachable.length === 0) {
        expect(gap).not.toContain('another source');
      }
    },
  );

  const descriptionOf = async (id: string) => {
    const result = await censusListDatasets.handler(
      censusListDatasets.input.parse({}),
      createMockContext(),
    );
    return result.datasets.find((d) => d.dataset_id === id)?.description ?? '';
  };

  it('distinguishes early nonemp discovery and the 2002 industry split (#135)', async () => {
    const description = await descriptionOf('nonemp');
    expect(description).toContain('geography_level: "state"');
    expect(description).toContain('record.NAICS2002');
    expect(description).toContain('{"NAICS2002": "00"}');
  });

  it('says what the owner datasets hold, where counties are published, and what _S is (#211)', async () => {
    const employers = await descriptionOf('abscs');
    const all = await descriptionOf('absnesd');
    expect(employers).toContain('County is in 2017 and 2022–2024');
    expect(all).toContain('County starts in 2021');
    for (const description of [employers, all]) {
      expect(description).toContain('{"SEX": "002"}');
      expect(description).toContain(
        'Covers the 50 states and DC, not Puerto Rico or any other territory.',
      );
      expect(description).toContain('relative standard error in percent, not a margin of error');
    }
    const result = await censusListDatasets.handler(
      censusListDatasets.input.parse({ filter: 'women-owned business' }),
      createMockContext(),
    );
    expect(result.datasets.map((d) => [d.dataset_id, d.available_years])).toEqual([
      ['abscs', [2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024]],
      ['absnesd', [2018, 2019, 2020, 2021, 2022, 2023, 2024]],
    ]);
  });

  it('names economic place among the ecnbasic levels a name resolves to', async () => {
    const description = await descriptionOf('ecnbasic');
    const resolvable = description.slice(
      description.indexOf('census_resolve_geography'),
      description.indexOf('census_resolve_geography') + 250,
    );

    expect(resolvable).toContain('economic place');
    // 2017 and 2012 publish place, keyed by the plain 5-digit code, instead of economic place.
    expect(description).toContain('2017 and 2012');
    expect(description).toContain('5-digit');
  });

  it('gives the four region codes and says ecnbasic publishes regions for Construction only', async () => {
    const description = await descriptionOf('ecnbasic');

    for (const code of ['1 Northeast', '2 Midwest', '3 South', '4 West']) {
      expect(description).toContain(code);
    }
    expect(description).toMatch(/region[^.]*Construction sector only/);
  });

  it('says how a cbp congressional district and zip code are coded', async () => {
    const description = await descriptionOf('cbp');

    expect(description).toContain('zero-padded district number');
    expect(description).toContain('"00"');
    expect(description).toContain('"98"');
    expect(description).toMatch(/zip code is the 5-digit ZIP itself/);
  });

  /**
   * Every query sends NAME in get=, and the older business vintages reject it with a 400 — cbp
   * before 2012, nonemp 2008 through 2011. Advertising them sends a caller at a guaranteed error.
   */
  it.each([
    ['cbp', [2004, 2008, 2011]],
    ['nonemp', [2008, 2009, 2010, 2011]],
  ])(
    'leaves the %s vintages that reject the NAME column out of the catalog',
    async (id, rejected) => {
      const ctx = createMockContext();
      const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);
      const years = result.datasets.find((d) => d.dataset_id === id)?.available_years ?? [];

      for (const year of rejected) expect(years).not.toContain(year);
      expect(years).toContain(2012);
    },
  );

  /**
   * The Census API publishes two pep/charv vintages, 2023 and 2025, and no 2024. The estimate years
   * in between are values of each vintage's own YEAR dimension, so advertising them as vintages sent
   * a caller at a variables.json path that 404s (#28). A later vintage revises the whole series back
   * to 2020, so the description says not to read two vintages as one trend (#146).
   */
  it('advertises the pep/charv vintages the API publishes', async () => {
    const ctx = createMockContext();
    const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);
    const pep = result.datasets.find((d) => d.dataset_id === 'pep/charv');

    expect(pep?.available_years).toEqual([2023, 2025]);
    // The years that are gone from the list have to be reachable some other way.
    expect(pep?.description).toContain('YEAR');
    expect(pep?.description).toContain('2020 through 2025');
    expect(pep?.description).toContain('replaces');
    expect(pep?.description).toContain('not as a trend');
  });

  it('advertises exactly the years the query path serves', async () => {
    const { DATASET_AVAILABLE_YEARS } = await import(
      '@/services/variable-cache/variable-cache-service.js'
    );
    const ctx = createMockContext();
    const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);

    for (const dataset of result.datasets) {
      expect(dataset.available_years).toEqual(DATASET_AVAILABLE_YEARS[dataset.dataset_id]);
    }
  });

  it('keeps the catalog in step with the dataset codes the tools accept', async () => {
    const { KNOWN_DATASETS } = await import('@/services/variable-cache/variable-cache-service.js');
    const ctx = createMockContext();
    const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);

    expect(new Set(result.datasets.map((d) => d.dataset_id))).toEqual(KNOWN_DATASETS);
  });

  it('filters by keyword matching name or description', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({ filter: 'Decennial' });
    const result = await censusListDatasets.handler(input, ctx);
    expect(result.datasets.length).toBeGreaterThan(0);
    const filterLower = 'decennial';
    expect(
      result.datasets.every(
        (d) =>
          d.name.toLowerCase().includes(filterLower) ||
          d.description.toLowerCase().includes(filterLower) ||
          d.dataset_id.toLowerCase().includes(filterLower),
      ),
    ).toBe(true);
  });

  it('filters by dataset_id substring', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({ filter: 'acs1' });
    const result = await censusListDatasets.handler(input, ctx);
    expect(result.datasets.length).toBeGreaterThan(0);
    expect(result.datasets.every((d) => d.dataset_id.includes('acs1'))).toBe(true);
  });

  it('returns empty list for non-matching filter', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({ filter: 'NONEXISTENT_DATASET_XYZ' });
    const result = await censusListDatasets.handler(input, ctx);
    expect(getEnrichment(ctx).totalCount).toBe(0);
    expect(result.datasets).toHaveLength(0);
  });

  it('sets filterApplied enrichment when filter is provided', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({ filter: 'acs' });
    await censusListDatasets.handler(input, ctx);
    expect(getEnrichment(ctx).filterApplied).toBe('acs');
  });

  it('does not set filterApplied enrichment when no filter', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({});
    await censusListDatasets.handler(input, ctx);
    expect(getEnrichment(ctx).filterApplied).toBeUndefined();
  });

  it('sets notice enrichment when filter yields no matches', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({ filter: 'NONEXISTENT_XYZ' });
    await censusListDatasets.handler(input, ctx);
    expect(getEnrichment(ctx).notice).toContain('NONEXISTENT_XYZ');
  });

  it('quotes a Markdown-active filter literally in content[] and raw in structuredContent (#72)', async () => {
    const result = await runToolContract(censusListDatasets, { filter: '*nope* [a](b) `c`' });

    const notice = (result.structuredContent as { notice?: string }).notice as string;
    expect(notice).toContain('No datasets matched "*nope* [a](b) `c`".');
    expect(readNotice(result)).toBe(notice);
  });

  it('treats whitespace-only filter as no filter (empty trim = no results)', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({ filter: '   ' });
    const result = await censusListDatasets.handler(input, ctx);
    // Trimmed to empty string — no filter applied, returns all
    expect(result.datasets.length).toBeGreaterThan(0);
  });

  it('filter matching is case-insensitive', async () => {
    const ctxUpper = createMockContext();
    const ctxLower = createMockContext();
    const upper = await censusListDatasets.handler(
      censusListDatasets.input.parse({ filter: 'ACS' }),
      ctxUpper,
    );
    const lower = await censusListDatasets.handler(
      censusListDatasets.input.parse({ filter: 'acs' }),
      ctxLower,
    );
    expect(upper.datasets.length).toBe(lower.datasets.length);
    expect(upper.datasets.map((d) => d.dataset_id)).toEqual(
      lower.datasets.map((d) => d.dataset_id),
    );
  });

  describe('filter matches word forms, as census_search_variables reads words', () => {
    const idsOnBothSurfaces = async (filter: string) => {
      const result = await runToolContract(censusListDatasets, { filter });
      const structured = (result.structuredContent as { datasets: { dataset_id: string }[] })
        .datasets;
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      const listed = [...text.matchAll(/\*\*ID:\*\* `([^`]+)`/g)].map((m) => m[1]);
      expect(listed).toEqual(structured.map((d) => d.dataset_id));
      return structured.map((d) => d.dataset_id);
    };

    it.each([
      [
        // "estimate" in the comparison profiles; dec/sdhc says "estimated", another word
        'estimates',
        [
          'acs/acs5',
          'acs/acs1',
          'acs/acs5/cprofile',
          'acs/acs1/cprofile',
          'acs/acsse',
          'acs/acs1/spp',
          'pep/charv',
          'pep/subcounty',
          'pep/components',
          'eits/marts',
          'timeseries/poverty/saipe',
          'timeseries/poverty/saipe/schdist',
          'timeseries/healthins/sahie',
          'dec/sf3',
          'dec/ddhcb',
        ],
      ],
      [
        // dec/dp says "profile"
        'profiles',
        [
          'acs/acs5/profile',
          'acs/acs1/profile',
          'acs/acs5/cprofile',
          'acs/acs1/cprofile',
          'acs/acs1/spp',
          'dec/dp',
          'dec/dpgu',
          'dec/dpvi',
          'dec/dpas',
          'dec/dpmp',
        ],
      ],
      // the area as a caller names it, and the whole program (#210)
      ['Guam', ['dec/dpgu', 'dec/dhcgu']],
      ['Virgin Islands', ['dec/dpvi', 'dec/dhcvi']],
      ['American Samoa', ['dec/dpas', 'dec/dhcas']],
      ['Northern Mariana Islands', ['dec/dpmp', 'dec/dhcmp']],
      ['St. Croix', ['dec/dpvi', 'dec/dhcvi']],
      ['Saipan', ['dec/dpmp', 'dec/dhcmp']],
      // the program behind the workforce indicators, and what callers call its measures (#212)
      ['LEHD', ['timeseries/qwi/sa']],
      ['hiring', ['timeseries/qwi/sa']],
      ['job turnover', ['timeseries/qwi/sa']],
      ['startups', ['eits/bfs']],
      [
        'Island Areas',
        [
          'dec/dpgu',
          'dec/dhcgu',
          'dec/dpvi',
          'dec/dhcvi',
          'dec/dpas',
          'dec/dhcas',
          'dec/dpmp',
          'dec/dhcmp',
        ],
      ],
      // every word, in any order, across name and description
      ['patterns business county', ['cbp', 'nonemp']],
    ])(
      '"%s" finds every dataset whose text holds its words in another form or order',
      async (filter, expected) => {
        expect(await idsOnBothSurfaces(filter)).toEqual(expected);
      },
    );

    it.each([
      // a prefix and a code still match as typed
      ['estimat', 16],
      ['acs1', 5],
      ['dec/', 17],
    ])('"%s" still matches as typed (%i datasets)', async (filter, count) => {
      expect(await idsOnBothSurfaces(filter)).toHaveLength(count);
    });

    it('matches nothing on a filter with no letter or digit', async () => {
      expect(await idsOnBothSurfaces('--')).toEqual([]);
    });

    it('states the word reading in the filter description', () => {
      const description = censusListDatasets.input.shape.filter.description ?? '';
      expect(description).toContain('every word');
      expect(description).toContain('singular, plural, or possessive');
    });
  });

  it.each([
    ['dec/dhc', [2020]],
    ['dec/dp', [2020]],
    ['dec/sdhc', [2020]],
    [
      'acs/acs1/subject',
      [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025],
    ],
    ['acs/acs5/cprofile', [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024]],
    [
      'acs/acs1/cprofile',
      [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025],
    ],
    ['acs/acsse', [2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025]],
    [
      'acs/acs1/spp',
      [2009, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2021, 2022, 2023, 2024, 2025],
    ],
    ['geoinfo', [2020, 2021, 2022, 2023, 2024, 2025]],
  ])('lists %s with the vintages it serves, on both surfaces (#43, #52)', async (id, years) => {
    const result = await censusListDatasets.handler(
      censusListDatasets.input.parse({}),
      createMockContext(),
    );
    const entry = result.datasets.find((d) => d.dataset_id === id);

    expect(entry?.available_years).toEqual(years);
    const text = (censusListDatasets.format!(result)[0] as { text: string }).text;
    expect(text).toContain(`**ID:** \`${id}\``);
    expect(text).toContain(`**Years:** ${years.join(', ')}`);
  });

  /** The dec/ddhca entry used to carry dec/dhc's title, so the two read as the same product. */
  it('names dec/dhc and dec/ddhca as two different files (#43)', async () => {
    const result = await censusListDatasets.handler(
      censusListDatasets.input.parse({}),
      createMockContext(),
    );
    const name = (id: string) => result.datasets.find((d) => d.dataset_id === id)?.name;

    expect(name('dec/ddhca')).toBe(
      'Detailed Demographic and Housing Characteristics File A (DDHC-A)',
    );
    expect(name('dec/dhc')).toContain('Demographic and Housing Characteristics');
    expect(name('dec/dhc')).not.toBe(name('dec/ddhca'));
    expect(new Set(result.datasets.map((d) => d.name)).size).toBe(result.datasets.length);
  });

  /**
   * dec/ddhcb publishes each group in only one household-type table and one tenure table per
   * geography, has no all-groups code, and defaults an unset POPGROUP to 1002 — the catalog is
   * where a caller learns all three before the first query.
   */
  it('catalogs dec/ddhcb with its table split, on both surfaces (#54)', async () => {
    const result = await censusListDatasets.handler(
      censusListDatasets.input.parse({}),
      createMockContext(),
    );
    const entry = result.datasets.find((d) => d.dataset_id === 'dec/ddhcb');

    expect(entry?.name).toBe('Detailed Demographic and Housing Characteristics File B (DDHC-B)');
    expect(entry?.available_years).toEqual([2020]);
    for (const fact of ['T03001', 'T03004', 'T04001', 'T04002', '1002', 'European alone']) {
      expect(entry?.description).toContain(fact);
    }
    expect(entry?.description).toMatch(/only one/);
    expect(entry?.description).toMatch(/no code for all groups/);
    expect(entry?.description).toMatch(/separate estimates/);
    const text = (censusListDatasets.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**ID:** `dec/ddhcb`');
    expect(text).toContain(entry?.description as string);
  });

  it('sends a caller to the Island Areas file itself for codes, on both surfaces (#210)', async () => {
    const result = await runToolContract(censusListDatasets, { filter: 'Island Areas' });
    const { datasets } = result.structuredContent as {
      datasets: { dataset_id: string; description: string; available_years: number[] }[];
    };
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(datasets).toHaveLength(8);
    for (const { dataset_id: id, description, available_years: years } of datasets) {
      expect(years).toEqual([2020]);
      expect(description).toContain('Look codes up in this dataset');
      if (id.startsWith('dec/dhc'))
        expect(description).toContain('Population is not published at the block');
      expect(text).toContain(description);
    }
  });

  it('says bps carries Puerto Rico as one row for the island, not Adjuntas (#199)', async () => {
    const description = await descriptionOf('bps');
    expect(description).toContain('row covers all of Puerto Rico');
    expect(description).toContain('county code 001 there is not Adjuntas');
  });

  it('says on dec/ddhca that the sex-by-age tables split the groups (#68)', async () => {
    const description = await descriptionOf('dec/ddhca');

    expect(description).toContain('T02001');
    expect(description).toContain('T01001');
  });

  it('says the comparison profiles carry no margins of error (#52)', async () => {
    for (const id of ['acs/acs5/cprofile', 'acs/acs1/cprofile']) {
      expect(await descriptionOf(id)).toMatch(/no margins? of error/i);
    }
  });

  /**
   * The 2021–2024 acs/acs1/cprofile vintages carry 2020 columns that read not applicable; the 2025
   * vintage covers 2021–2025 and publishes no 2020 column at all.
   */
  it('scopes the not-applicable 2020 columns to the acs/acs1/cprofile vintages that carry them (#91)', async () => {
    const description = await descriptionOf('acs/acs1/cprofile');

    expect(description).toContain('2021 through 2024 vintages');
    expect(description).toContain('not applicable');
    expect(description).toContain('later vintages have no 2020 columns');
  });

  describe('geoinfo (#92)', () => {
    it('is listed under its code and found by a density search, with the land-area measures', async () => {
      for (const filter of ['geoinfo', 'density', 'land area']) {
        const ctx = createMockContext();
        const result = await censusListDatasets.handler(
          censusListDatasets.input.parse({ filter }),
          ctx,
        );
        expect(result.datasets.map((d) => d.dataset_id)).toContain('geoinfo');
      }

      const description = await descriptionOf('geoinfo');
      for (const code of [
        'AREALAND_SQMI',
        'AREAWATR_SQMI',
        'AREALAND',
        'AREAWATR',
        'INTPTLAT',
        'INTPTLON',
      ]) {
        expect(description).toContain(code);
      }
      expect(description).toContain('square meters');
      expect(description).toContain('square miles');
    });

    it('gives the density recipe: same level, codes, and an explicit year on both calls', async () => {
      const description = await descriptionOf('geoinfo');

      expect(description).toMatch(/same geography level and codes/);
      expect(description).toMatch(/same year to both calls/);
      expect(description).toMatch(/then divide/);
      // Areas start at 2020, on that decade's tracts; older tract codes partly survive, so a join
      // half-works rather than failing visibly.
      expect(description).toMatch(/tract count from 2019 or earlier is on 2010 tracts/);
      expect(description).toMatch(/drops every tract the 2020 Census redrew/);
      expect(description).toMatch(/water-only tract has an AREALAND_SQMI of 0/);
    });

    it('names the 2020 delineations GEO_ID tells apart and the 2021–2022 ZCTA coverage', async () => {
      const description = await descriptionOf('geoinfo');

      for (const fact of ['8600000US98101', '860Z200US98101', 'GEO_ID', '32,923', '33,774']) {
        expect(description).toContain(fact);
      }
      expect(description).toMatch(/once per delineation/);
    });

    it('carries the entry and its vintages on both surfaces', async () => {
      const result = await censusListDatasets.handler(
        censusListDatasets.input.parse({ filter: 'geoinfo' }),
        createMockContext(),
      );
      const entry = result.datasets.find((d) => d.dataset_id === 'geoinfo');
      const text = (censusListDatasets.format!(result)[0] as { text: string }).text;

      expect(entry?.available_years).toEqual([2020, 2021, 2022, 2023, 2024, 2025]);
      expect(text).toContain('**ID:** `geoinfo`');
      expect(text).toContain(`### ${entry?.name}`);
      expect(text).toContain(entry?.description as string);
      expect(text).toContain('**Years:** 2020, 2021, 2022, 2023, 2024, 2025');
    });

    it('is named in the tool description among the dataset families', () => {
      expect(censusListDatasets.description).toContain('geoinfo');
    });
  });

  it('names the acs/acs1/spp default, the group lookup, and the vintages left out (#52)', async () => {
    const description = await descriptionOf('acs/acs1/spp');

    expect(description).toContain('POPGROUP');
    expect(description).toContain('Total population');
    expect(description).toContain('census_list_predicate_values');
    expect(description).toContain('2008');
    expect(description).toContain('2010');
  });

  it('says acs/acsse reaches smaller geographies than the 1-year estimates (#52)', async () => {
    expect(await descriptionOf('acs/acsse')).toContain('20,000');
  });

  it('carries the 65,000 population restriction and missing 2020 on acs/acs1/subject (#43)', async () => {
    const description = await descriptionOf('acs/acs1/subject');

    expect(description).toContain('65,000');
    expect(description).toContain('2020');
  });

  it('includes dec/pl dataset with correct years', async () => {
    const ctx = createMockContext();
    const result = await censusListDatasets.handler(censusListDatasets.input.parse({}), ctx);
    const decPl = result.datasets.find((d) => d.dataset_id === 'dec/pl');
    expect(decPl).toBeDefined();
    expect(decPl?.available_years).toContain(2020);
  });

  it('format shows count and all dataset details including years', () => {
    const output = {
      datasets: [
        {
          dataset_id: 'acs/acs5',
          name: 'American Community Survey 5-Year Estimates',
          description: 'ACS 5-year estimates.',
          available_years: [2022, 2023, 2024],
        },
        {
          dataset_id: 'dec/pl',
          name: 'Decennial Census Redistricting Data',
          description: 'Redistricting data.',
          available_years: [2000, 2010, 2020],
        },
      ],
    };
    const blocks = censusListDatasets.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).toContain('acs/acs5');
    expect(text).toContain('American Community Survey');
    expect(text).toContain('2024');
    expect(text).toContain('dec/pl');
    expect(text).toContain('Decennial');
  });

  it('format output does not contain secrets or API keys', () => {
    const output = {
      datasets: [
        {
          dataset_id: 'acs/acs5',
          name: 'ACS 5-Year',
          description: 'ACS.',
          available_years: [2024],
        },
      ],
    };
    const blocks = censusListDatasets.format!(output);
    const text = (blocks[0] as { type: string; text: string }).text;
    expect(text).not.toMatch(/api.key/i);
    expect(text).not.toMatch(/CENSUS_API_KEY/);
    expect(text).not.toMatch(/secret/i);
  });

  it('injection attempt in filter does not crash or leak', async () => {
    const ctx = createMockContext();
    const input = censusListDatasets.input.parse({
      filter: "'; DROP TABLE datasets; --",
    });
    const result = await censusListDatasets.handler(input, ctx);
    // In-memory filter — should return empty safely, no throw
    expect(result.datasets).toHaveLength(0);
  });
});
