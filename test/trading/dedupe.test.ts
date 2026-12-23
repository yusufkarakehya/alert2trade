import { describe, expect, it } from 'vitest';
import { createDedupe } from '../../src/core/trading/dedupe.js';

describe('trading dedupe', () => {
  it('dedupe first call false then true', () => {
    let now = 1_000;
    const dedupe = createDedupe(() => now);

    expect(dedupe.seen('W:1:BTCUSDT:BUY:OPEN', 60_000)).toBe(false);
    expect(dedupe.size()).toBe(1);

    now += 10_000;
    expect(dedupe.seen('W:1:BTCUSDT:BUY:OPEN', 60_000)).toBe(true);
    expect(dedupe.size()).toBe(1);

    // Different key is not affected
    expect(dedupe.seen('W:1:ETHUSDT:BUY:OPEN', 60_000)).toBe(false);
    expect(dedupe.size()).toBe(2);
  });

  it('dedupe expires after ttl', () => {
    let now = 10_000;
    const dedupe = createDedupe(() => now);

    expect(dedupe.seen('E:bot:BTCUSDT:1700000000:OPEN', 5_000)).toBe(false);
    expect(dedupe.size()).toBe(1);

    now += 4_999;
    expect(dedupe.seen('E:bot:BTCUSDT:1700000000:OPEN', 5_000)).toBe(true);

    // Exactly at TTL boundary: expired, returns false and re-records
    now += 1;
    expect(dedupe.seen('E:bot:BTCUSDT:1700000000:OPEN', 5_000)).toBe(false);
    expect(dedupe.size()).toBe(1);

    // Within new TTL window: returns true again
    now += 2_000;
    expect(dedupe.seen('E:bot:BTCUSDT:1700000000:OPEN', 5_000)).toBe(true);
  });

  it('cleans expired entries on every seen call', () => {
    let now = 1_000;
    const dedupe = createDedupe(() => now);

    expect(dedupe.seen('short-1', 100)).toBe(false);
    expect(dedupe.seen('short-2', 200)).toBe(false);
    expect(dedupe.seen('long-1', 10_000)).toBe(false);
    expect(dedupe.size()).toBe(3);

    now += 150;
    // Checking long-1 sweeps short-1
    expect(dedupe.seen('long-1', 10_000)).toBe(true);
    expect(dedupe.size()).toBe(2);

    now += 100;
    // Adding a new key sweeps short-2
    expect(dedupe.seen('fresh', 5_000)).toBe(false);
    expect(dedupe.size()).toBe(2);
  });
  it('forget removes a key so it can be processed again', () => {
    const dedupe = createDedupe(() => 0);
    expect(dedupe.seen('k', 60_000)).toBe(false);
    dedupe.forget('k');
    expect(dedupe.seen('k', 60_000)).toBe(false);
    expect(dedupe.seen('k', 60_000)).toBe(true);
  });
});
