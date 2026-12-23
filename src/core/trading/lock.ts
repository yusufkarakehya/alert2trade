export interface LockManager {
  withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  withKeysLock<T>(prefix: string, fn: () => Promise<T>): Promise<T>;
  size(): number;
}

/**
 * Creates an isolated in-memory lock manager.
 *
 * Arrival-ordered DAG queueing:
 * - Same-key jobs run strictly FIFO; different keys run in parallel.
 * - `withKeysLock(prefix)` waits for all currently running/queued jobs whose
 *   key starts with `prefix` and any overlapping prefix lock; any new matching
 *   key or overlapping prefix lock queued afterwards waits for this prefix lock.
 * - Because every task only waits on tasks enqueued strictly before it, deadlocks
 *   cannot occur.
 * - Completed keys and prefixes are deleted from internal maps once they are
 *   no longer the tail of their queue.
 */
export function createLockManager(): LockManager {
  const keyTails = new Map<string, Promise<void>>();
  const prefixTails = new Map<string, Promise<void>>();

  function withKeyLockImpl<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const deps: Promise<void>[] = [];

    const existingKey = keyTails.get(key);
    if (existingKey) {
      deps.push(existingKey);
    }

    for (const [prefix, tail] of prefixTails) {
      if (key.startsWith(prefix)) {
        deps.push(tail);
      }
    }

    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    keyTails.set(key, done);

    const run = async (): Promise<T> => {
      if (deps.length > 0) {
        await Promise.all(deps);
      }
      try {
        return await fn();
      } finally {
        if (keyTails.get(key) === done) {
          keyTails.delete(key);
        }
        release();
      }
    };

    return run();
  }

  function withKeysLockImpl<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    const deps: Promise<void>[] = [];

    for (const [key, tail] of keyTails) {
      if (key.startsWith(prefix)) {
        deps.push(tail);
      }
    }

    for (const [otherPrefix, tail] of prefixTails) {
      if (otherPrefix.startsWith(prefix) || prefix.startsWith(otherPrefix)) {
        deps.push(tail);
      }
    }

    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    prefixTails.set(prefix, done);

    const run = async (): Promise<T> => {
      if (deps.length > 0) {
        await Promise.all(deps);
      }
      try {
        return await fn();
      } finally {
        if (prefixTails.get(prefix) === done) {
          prefixTails.delete(prefix);
        }
        release();
      }
    };

    return run();
  }

  return {
    withKeyLock: withKeyLockImpl,
    withKeysLock: withKeysLockImpl,
    size(): number {
      return keyTails.size + prefixTails.size;
    },
  };
}

const defaultManager = createLockManager();

export function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return defaultManager.withKeyLock(key, fn);
}

export function withKeysLock<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
  return defaultManager.withKeysLock(prefix, fn);
}
