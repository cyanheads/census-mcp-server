/**
 * @fileoverview Rebuild the index of extra 2020 state files needed for 2010 tracts.
 * Run bun scripts/tract-border-files.ts and replace the generated map with stdout.
 * @module scripts/tract-border-files
 */
const response = await fetch(
  'https://www2.census.gov/geo/docs/maps-data/data/rel2020/tract/tab20_tract20_tract10_natl.txt',
  { signal: AbortSignal.timeout(60_000) },
);
if (!response.ok) throw new Error(`National relationship file returned HTTP ${response.status}`);
const [header, ...lines] = (await response.text()).trim().split(/\r?\n/);
const columns = header?.split('|') ?? [];
const index = new Map<string, Set<string>>();
for (const line of lines) {
  const fields = line.split('|');
  const newer = fields[columns.indexOf('GEOID_TRACT_20')];
  const older = fields[columns.indexOf('GEOID_TRACT_10')];
  if (!newer || !older || !/^\d{11}$/.test(newer) || !/^\d{11}$/.test(older))
    throw new Error('Invalid relationship');
  const state = newer.slice(0, 2);
  if (older.startsWith(state)) continue;
  const extra = index.get(older) ?? new Set<string>();
  extra.add(state);
  index.set(older, extra);
}
if (!index.size) throw new Error('No interstate relationships found');
for (const [tract, states] of [...index].sort(([a], [b]) => a.localeCompare(b))) {
  process.stdout.write(
    `  ['${tract}', [${[...states]
      .sort()
      .map((state) => `'${state}'`)
      .join(', ')}]],\n`,
  );
}

export {};
