/**
 * @fileoverview Small upstream tables read beside a data request, such as names and labels.
 * @module services/workforce/lookup-cache
 */

import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import { getDiscoveryConfig } from '@/config/server-config.js';
import type { CensusRequestContext as Context } from '@/services/census-api/census-request.js';

const LOOKUP_MS = 10_000;
const optionalDeadlines = new WeakMap<Context, number>();

/** All uncached optional reads share one window, leaving time to return the primary answer. */
function optionalDeadline(ctx: Context): number {
  const existing = optionalDeadlines.get(ctx);
  if (existing !== undefined) return existing;
  const until = Math.min(
    Date.now() + LOOKUP_MS,
    ctx.censusBudget ? ctx.censusBudget.expiresAtMs - 1_000 : Number.POSITIVE_INFINITY,
  );
  optionalDeadlines.set(ctx, until);
  return until;
}

/**
 * Keeps each table for the discovery lifetime, and asks upstream for one at most once per tool
 * call. A call that loads 31 years shares one lookup across them, and one that fails is not waited
 * out again for each year. The next call tries it again.
 */
export class LookupCache<V extends object> {
  private readonly tables: BoundedCache<V>;
  private readonly calls = new WeakMap<Context, Map<string, Promise<V>>>();

  constructor(name: string) {
    this.tables = new BoundedCache<V>({
      name,
      maxEntries: 256,
      maxBytes: 8 * 1024 * 1024,
      ttlMs: () => Math.max(0, getDiscoveryConfig().variableCacheTtlHours * 3_600_000),
    });
  }

  /** The table under `key`, loaded through `load` when neither the cache nor this call has it. */
  read(
    key: string,
    ctx: Context,
    kind: 'required' | 'optional',
    load: (deadlineMs: number) => Promise<V>,
  ): Promise<V> {
    const kept = this.tables.get(key);
    if (kept !== undefined) return Promise.resolve(kept);
    const lookups = this.calls.get(ctx) ?? new Map<string, Promise<V>>();
    this.calls.set(ctx, lookups);
    const started = lookups.get(key);
    if (started) return started;
    const until = kind === 'optional' ? optionalDeadline(ctx) : undefined;
    const remainingMs = until === undefined ? LOOKUP_MS : until - Date.now();
    if (remainingMs <= 0)
      return Promise.reject(new DOMException('Lookup window expired', 'TimeoutError'));
    const lookup = load(remainingMs).then((table) => {
      ctx.signal.throwIfAborted();
      if (until !== undefined && Date.now() >= until)
        throw new DOMException('Lookup window expired', 'TimeoutError');
      this.tables.set(key, table);
      return table;
    });
    lookups.set(key, lookup);
    return lookup;
  }
}
