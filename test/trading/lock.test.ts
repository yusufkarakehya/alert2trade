import { describe, expect, it } from 'vitest';
import {
  createLockManager,
  withKeyLock,
  withKeysLock,
} from '../../src/core/trading/lock.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('trading lock', () => {
  it('lock serializes same key', async () => {
    const locks = createLockManager();
    const order: string[] = [];
    const times: Record<string, number> = {};

    const p1 = locks.withKeyLock('12:BTCUSDT', async () => {
      order.push('start-1');
      times.start1 = performance.now();
      await delay(30);
      times.end1 = performance.now();
      order.push('end-1');
      return 'first';
    });

    const p2 = locks.withKeyLock('12:BTCUSDT', async () => {
      order.push('start-2');
      times.start2 = performance.now();
      await delay(15);
      times.end2 = performance.now();
      order.push('end-2');
      return 'second';
    });

    const p3 = locks.withKeyLock('12:BTCUSDT', async () => {
      order.push('start-3');
      times.start3 = performance.now();
      order.push('end-3');
      return 'third';
    });

    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual(['first', 'second', 'third']);
    expect(order).toEqual([
      'start-1',
      'end-1',
      'start-2',
      'end-2',
      'start-3',
      'end-3',
    ]);
    expect(times.start2).toBeGreaterThanOrEqual(times.end1);
    expect(times.start3).toBeGreaterThanOrEqual(times.end2);
  });

  it('different keys run in parallel', async () => {
    const locks = createLockManager();
    const gateA = deferred();
    const gateB = deferred();
    let startedA = false;
    let startedB = false;

    const pA = locks.withKeyLock('12:BTCUSDT', async () => {
      startedA = true;
      await gateA.promise;
      return 'A';
    });

    const pB = locks.withKeyLock('12:ETHUSDT', async () => {
      startedB = true;
      await gateB.promise;
      return 'B';
    });

    // Yield microtasks so both can enter their callbacks
    await Promise.resolve();
    expect(startedA).toBe(true);
    expect(startedB).toBe(true);

    gateB.resolve();
    gateA.resolve();
    expect(await Promise.all([pA, pB])).toEqual(['A', 'B']);
  });

  it('prefix lock waits for running symbol job', async () => {
    const locks = createLockManager();
    const order: string[] = [];
    const gateBtc = deferred();
    const gateEth = deferred();
    let prefixStarted = false;

    const pBtc = locks.withKeyLock('12:BTCUSDT', async () => {
      order.push('btc-start');
      await gateBtc.promise;
      order.push('btc-end');
    });

    const pEth = locks.withKeyLock('12:ETHUSDT', async () => {
      order.push('eth-start');
      await gateEth.promise;
      order.push('eth-end');
    });

    const pPrefix = locks.withKeysLock('12:', async () => {
      prefixStarted = true;
      order.push('prefix-start');
      await delay(10);
      order.push('prefix-end');
      return 'shield-done';
    });

    await delay(10);
    expect(prefixStarted).toBe(false);

    gateBtc.resolve();
    await delay(10);
    // Still waiting for ETH job under the same prefix
    expect(prefixStarted).toBe(false);

    gateEth.resolve();
    const res = await pPrefix;
    await Promise.all([pBtc, pEth]);

    expect(res).toBe('shield-done');
    expect(order.indexOf('prefix-start')).toBeGreaterThan(order.indexOf('btc-end'));
    expect(order.indexOf('prefix-start')).toBeGreaterThan(order.indexOf('eth-end'));
  });

  it('symbol job waits for prefix lock', async () => {
    const locks = createLockManager();
    const order: string[] = [];
    const prefixGate = deferred();
    let symbolStarted = false;
    let otherPrefixStarted = false;

    const pPrefix = locks.withKeysLock('12:', async () => {
      order.push('prefix-start');
      await prefixGate.promise;
      order.push('prefix-end');
    });

    const pSymbol = locks.withKeyLock('12:BTCUSDT', async () => {
      symbolStarted = true;
      order.push('symbol-start');
      order.push('symbol-end');
    });

    // Different api key prefix must not be blocked
    const pOther = locks.withKeyLock('99:BTCUSDT', async () => {
      otherPrefixStarted = true;
      return 'other';
    });

    await delay(10);
    expect(symbolStarted).toBe(false);
    expect(otherPrefixStarted).toBe(true);
    expect(await pOther).toBe('other');

    prefixGate.resolve();
    await Promise.all([pPrefix, pSymbol]);

    expect(order).toEqual([
      'prefix-start',
      'prefix-end',
      'symbol-start',
      'symbol-end',
    ]);
  });

  it('prefix locks run FIFO and block new symbol jobs while waiting', async () => {
    const locks = createLockManager();
    const order: string[] = [];
    const firstGate = deferred();

    const pFirst = locks.withKeyLock('12:BTCUSDT', async () => {
      order.push('first-start');
      await firstGate.promise;
      order.push('first-end');
    });

    const pPrefix1 = locks.withKeysLock('12:', async () => {
      order.push('prefix1-start');
      await delay(15);
      order.push('prefix1-end');
    });

    const pPrefix2 = locks.withKeysLock('12:', async () => {
      order.push('prefix2-start');
      await delay(10);
      order.push('prefix2-end');
    });

    // Arrives while first is running and prefixes are queued — must wait behind both prefixes
    const pAfter = locks.withKeyLock('12:ETHUSDT', async () => {
      order.push('after-start');
      order.push('after-end');
    });

    firstGate.resolve();
    await Promise.all([pFirst, pPrefix1, pPrefix2, pAfter]);

    expect(order).toEqual([
      'first-start',
      'first-end',
      'prefix1-start',
      'prefix1-end',
      'prefix2-start',
      'prefix2-end',
      'after-start',
      'after-end',
    ]);
  });

  it('error does not block queue', async () => {
    const locks = createLockManager();
    const order: string[] = [];

    const pFailKey = locks.withKeyLock('12:BTCUSDT', async () => {
      order.push('fail-key');
      throw new Error('key-boom');
    });

    const pNextKey = locks.withKeyLock('12:BTCUSDT', async () => {
      order.push('next-key');
      return 'recovered-key';
    });

    await expect(pFailKey).rejects.toThrow('key-boom');
    expect(await pNextKey).toBe('recovered-key');

    const pFailPrefix = locks.withKeysLock('12:', async () => {
      order.push('fail-prefix');
      throw new Error('prefix-boom');
    });

    const pAfterPrefix = locks.withKeyLock('12:ETHUSDT', async () => {
      order.push('after-prefix');
      return 'recovered-after-prefix';
    });

    await expect(pFailPrefix).rejects.toThrow('prefix-boom');
    expect(await pAfterPrefix).toBe('recovered-after-prefix');

    expect(order).toEqual([
      'fail-key',
      'next-key',
      'fail-prefix',
      'after-prefix',
    ]);
  });

  it('map is cleaned after jobs finish', async () => {
    const locks = createLockManager();
    expect(locks.size()).toBe(0);

    const gate = deferred();
    const p1 = locks.withKeyLock('12:BTCUSDT', async () => {
      await gate.promise;
    });
    const p2 = locks.withKeyLock('12:BTCUSDT', async () => 'second');
    const p3 = locks.withKeyLock('12:ETHUSDT', async () => 'eth');
    const p4 = locks.withKeysLock('12:', async () => 'prefix');

    expect(locks.size()).toBeGreaterThan(0);

    gate.resolve();
    await Promise.all([p1, p2, p3, p4]);
    expect(locks.size()).toBe(0);

    // Also cleaned after errors
    await expect(
      locks.withKeyLock('12:SOLUSDT', async () => {
        throw new Error('fail');
      }),
    ).rejects.toThrow('fail');
    await expect(
      locks.withKeysLock('12:', async () => {
        throw new Error('fail-prefix');
      }),
    ).rejects.toThrow('fail-prefix');

    expect(locks.size()).toBe(0);
  });

  it('module-level helpers serialize same key and prefix', async () => {
    const order: string[] = [];

    const p1 = withKeyLock('77:BTCUSDT', async () => {
      order.push('k1-start');
      await delay(15);
      order.push('k1-end');
    });

    const p2 = withKeysLock('77:', async () => {
      order.push('p-start');
      order.push('p-end');
    });

    await Promise.all([p1, p2]);
    expect(order).toEqual(['k1-start', 'k1-end', 'p-start', 'p-end']);
  });
});
