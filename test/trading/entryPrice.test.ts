import { describe, expect, it } from 'vitest';
import { resolveEntryAmount } from '../../src/core/trading/entryPrice.js';

describe('resolveEntryAmount', () => {
  it('signal amount cannot exceed the bot amount', () => {
    expect(resolveEntryAmount(500, '100')).toBe(100);
    expect(resolveEntryAmount('50', '100')).toBe(50);
  });
  it('uses the bot amount when the signal has none', () => {
    expect(resolveEntryAmount(undefined, '100')).toBe(100);
    expect(resolveEntryAmount('', 100)).toBe(100);
    expect(resolveEntryAmount(0, 100)).toBe(100);
  });
  it('uses the signal amount when the bot has none (legacy behavior)', () => {
    expect(resolveEntryAmount(70, undefined)).toBe(70);
    expect(resolveEntryAmount(70, '')).toBe(70);
  });
});
