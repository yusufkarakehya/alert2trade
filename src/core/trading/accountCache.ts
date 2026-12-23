/**
 * Short-lived cache for dashboard account queries (balance, open orders, positions).
 * Concurrent queries from multiple tabs/devices of the same user send one Binance request.
 * - Concurrent requests share one Binance call.
 * - `fresh` bypasses the cache after events/actions but still caches the result.
 * - User actions (cancel order, close position) clear that user's entries.
 */
export const ACCOUNT_CACHE_TTL_MS = 3000;

export interface AccountCache {
  get<T>(userId: string, key: string, fresh: boolean, load: () => Promise<T>): Promise<T>;
  invalidateUser(userId: string): void;
}

export function createAccountCache(now: () => number = Date.now, ttlMs = ACCOUNT_CACHE_TTL_MS): AccountCache {
  const entries = new Map<string, { at: number; value: Promise<unknown> }>();

  function sweep(t: number) {
    if (entries.size < 500) return;
    for (const [k, e] of entries) if (t - e.at > ttlMs) entries.delete(k);
  }

  return {
    async get<T>(userId: string, key: string, fresh: boolean, load: () => Promise<T>): Promise<T> {
      const k = `${userId}\u0000${key}`;
      const t = now();
      sweep(t);
      const hit = entries.get(k);
      if (!fresh && hit && t - hit.at <= ttlMs) return hit.value as Promise<T>;
      const value = load();
      entries.set(k, { at: t, value });
      // Do not cache errors
      value.catch(() => {
        if (entries.get(k)?.value === value) entries.delete(k);
      });
      return value;
    },
    invalidateUser(userId: string) {
      const prefix = `${userId}\u0000`;
      for (const k of entries.keys()) if (k.startsWith(prefix)) entries.delete(k);
    },
  };
}
