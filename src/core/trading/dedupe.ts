export interface Dedupe {
  seen(key: string, ttlMs: number): boolean;
  forget(key: string): void;
  size(): number;
}

/**
 * In-memory TTL-based idempotency set.
 * - First call for a key returns `false` and records it for `ttlMs`.
 * - Subsequent calls before expiry return `true`.
 * - Calls at or after expiry return `false` and re-record the key.
 * - Expired entries are swept on every `seen()` call.
 */
export function createDedupe(now: () => number = Date.now): Dedupe {
  const entries = new Map<string, number>();

  function sweep(current: number): void {
    for (const [k, expiresAt] of entries) {
      if (expiresAt <= current) {
        entries.delete(k);
      }
    }
  }

  return {
    seen(key: string, ttlMs: number): boolean {
      const current = now();
      sweep(current);

      if (entries.has(key)) {
        return true;
      }

      if (ttlMs > 0) {
        entries.set(key, current + ttlMs);
      }
      return false;
    },
    forget(key: string): void {
      entries.delete(key);
    },
    size(): number {
      return entries.size;
    },
  };
}
