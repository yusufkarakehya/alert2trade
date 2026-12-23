import { describe, expect, it } from 'vitest';
import { createAccountCache } from '../../src/core/trading/accountCache.js';
import { createRetryBackoff } from '../../src/core/trading/timeout.js';

describe('createRetryBackoff', () => {
  it('waits 1, 2, 4 minutes up to 30 minutes and resets on success', () => {
    let t = 0;
    const b = createRetryBackoff(() => t);
    expect(b.skip('p')).toBe(false);
    expect(b.fail('p', new Error('x'))).toBe(60_000);
    t = 56_000;
    expect(b.skip('p')).toBe(false); // retry next minute
    expect(b.fail('p', new Error('x'))).toBe(120_000);
    t += 60_000;
    expect(b.skip('p')).toBe(true);
    for (let i = 0; i < 10; i++) b.fail('p', new Error('x'));
    expect(b.fail('p', new Error('x'))).toBe(30 * 60_000);
    b.ok('p');
    expect(b.skip('p')).toBe(false);
  });
  it('waits 60 minutes on invalid key error', () => {
    const b = createRetryBackoff(() => 0);
    expect(b.fail('p', Object.assign(new Error('Invalid API-key'), { code: -2015 }))).toBe(60 * 60_000);
  });
});

describe('createAccountCache', () => {
  it('shares one call for identical queries in quick succession, bypassing cache on fresh and invalidation', async () => {
    let t = 0;
    const c = createAccountCache(() => t, 3000);
    let calls = 0;
    const load = async () => ++calls;
    expect(await c.get('u', 'k', false, load)).toBe(1);
    expect(await c.get('u', 'k', false, load)).toBe(1);
    expect(await c.get('u2', 'k', false, load)).toBe(2); // separate for another user
    expect(await c.get('u', 'k', true, load)).toBe(3); // fresh
    t = 2000;
    expect(await c.get('u', 'k', false, load)).toBe(3);
    t = 6000;
    expect(await c.get('u', 'k', false, load)).toBe(4); // expired
    c.invalidateUser('u');
    expect(await c.get('u', 'k', false, load)).toBe(5);
  });
  it('does not cache errors', async () => {
    const c = createAccountCache(() => 0);
    await expect(c.get('u', 'k', false, async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await c.get('u', 'k', false, async () => 7)).toBe(7);
  });
});
