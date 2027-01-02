/**
 * @fileoverview Small upstream tables read beside a data request, such as names and labels.
 * @module services/workforce/lookup-cache
 */

import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import { getDiscoveryConfig } from '@/config/server-config.js';
import type { CensusRequestContext as Context } from '@/services/census-api/census-request.js';

const LOOKUP_MS = 10_000;

interface OptionalBudget {
  activeSinceMs: number | undefined;
  inFlight: number;
  spentMs: number;
}

const optionalBudgets = new WeakMap<Context, OptionalBudget>();

/** Elapsed optional-lookup wall time for `ctx`, ticking only while an uncached lookup runs. */
function activeElapsedMs(budget: OptionalBudget, now: number): number {
  return (
    budget.spentMs +
    (budget.activeSinceMs === undefined ? 0 : Math.max(0, now - budget.activeSinceMs))
  );
}

/**
 * Reserve a slot in `ctx`'s shared optional-lookup window, leaving at least one second of the call
 * budget to return the primary answer. Returns `undefined` once the 10 s active budget or call
 * reserve is spent.
 */
function acquireOptionalWindow(
  ctx: Context,
):
  | { readonly remainingMs: number; readonly until: number; readonly release: () => void }
  | undefined {
  let budget = optionalBudgets.get(ctx);
  if (!budget) {
    budget = { spentMs: 0, activeSinceMs: undefined, inFlight: 0 };
    optionalBudgets.set(ctx, budget);
  }
  const now = Date.now();
  const optionalRemainingMs = LOOKUP_MS - activeElapsedMs(budget, now);
  const callRemainingMs = ctx.censusBudget
    ? ctx.censusBudget.expiresAtMs - 1_000 - now
    : Number.POSITIVE_INFINITY;
  const remainingMs = Math.min(optionalRemainingMs, callRemainingMs);
  if (remainingMs <= 0) return;

  if (budget.inFlight === 0) budget.activeSinceMs = now;
  budget.inFlight += 1;

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    budget.inFlight -= 1;
    if (budget.inFlight === 0 && budget.activeSinceMs !== undefined) {
      budget.spentMs += Math.max(0, Date.now() - budget.activeSinceMs);
      budget.activeSinceMs = undefined;
    }
  };
  return { remainingMs, until: now + remainingMs, release };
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
    const window = kind === 'optional' ? acquireOptionalWindow(ctx) : undefined;
    if (kind === 'optional' && !window)
      return Promise.reject(new DOMException('Lookup window expired', 'TimeoutError'));
    const lookup = (async () => {
      try {
        const table = await load(window?.remainingMs ?? LOOKUP_MS);
        ctx.signal.throwIfAborted();
        if (window && Date.now() >= window.until)
          throw new DOMException('Lookup window expired', 'TimeoutError');
        this.tables.set(key, table);
        return table;
      } finally {
        window?.release();
      }
    })();
    lookups.set(key, lookup);
    return lookup;
  }
}
