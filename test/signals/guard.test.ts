import pino from 'pino';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { createDb } from '../../src/core/db/client.js';
import { createKey } from '../../src/core/db/repos/apiKeys.js';
import { createBot, updateBot } from '../../src/core/db/repos/bots.js';
import { createPosition, updatePosition } from '../../src/core/db/repos/positions.js';
import { listSignals } from '../../src/core/db/repos/signals.js';
import { noopNotifier } from '../../src/core/notify/notifier.js';
import { createSignalPipeline } from '../../src/core/signals/pipeline.js';
import { withKeysLock } from '../../src/core/trading/lock.js';
import { toConfig } from '../../src/main/botConfig.js';
import { DEFAULT_BOT } from '../../src/shared/api.js';
import { resetTestDb } from '../helpers/db.js';

const client = createDb(':memory:');
const { db } = client;
const close = vi.fn();
const T0 = Date.parse('2026-12-22T10:00:00Z');
let now = T0;
let keyId = 0;

const signals = createSignalPipeline({
  db,
  log: pino({ level: 'silent' }),
  now: () => new Date(now),
  sleep: async () => {},
  binance: {} as any,
  common: { getCreds: async () => ({ id: keyId, isActive: true }), notifier: noopNotifier } as any,
  processSpotSignal: close,
  processFuturesSignal: close,
});

async function bot(guard: any, market: 'SPOT' | 'FUTURES' = 'FUTURES') {
  const config = toConfig({ ...DEFAULT_BOT, market, usdtdGuard: { closeLongs: null, closeShorts: null, ...guard } });
  return createBot(db, { user_id: 'u', name: 'b', api_key_id: keyId, market_type: market, config });
}
const open = (botId: number, symbol: string, side: string, position_side = 'BOTH', market_type = 'FUTURES') =>
  createPosition(db, { user_id: 'u', signal_bot_id: botId, api_key_id: keyId, market_type, symbol, side, position_side, total_quantity: 1, avg_entry_price: 100 });
/** One alert at the start of the minute. */
const alert = async (b: { webhook_token: string }, minute: number, action = 'usdtd_up') => {
  now = T0 + minute * 60_000;
  return signals.receive(JSON.stringify({ secret: b.webhook_token, symbol: 'USDT.D', action, time: new Date(now).toISOString() }));
};
const closed = () => close.mock.calls.map(([c]) => c.targetSymbol).sort();

beforeEach(async () => {
  await resetTestDb(client);
  close.mockReset().mockImplementation(async (ctx: any) => {
    const { findPositions } = await import('../../src/core/db/repos/positions.js');
    for (const p of await findPositions(db, { signalBotId: ctx.bot.id, symbol: ctx.targetSymbol, status: 'OPEN' })) await updatePosition(db, p.id, { status: 'CLOSED' });
    return { status: 'success' };
  });
  keyId = (await createKey(db, { seal: (s: string) => Buffer.from(s), open: String } as any, { user_id: 'u', label: 'l', api_key: 'k', api_secret: 's' })).id;
});
afterAll(() => client.close());

it('enough alerts close only this bot’s long positions and reset the counter', async () => {
  const b = await bot({ closeLongs: { count: 2, withinMin: 15 } });
  const other = await bot({});
  await open(b.id, 'BTCUSDT', 'BUY');
  await open(b.id, 'ETHUSDT', 'BUY', 'LONG');
  await open(b.id, 'SOLUSDT', 'SELL');
  await open(b.id, 'XRPUSDT', 'SELL', 'SHORT');
  await open(other.id, 'ADAUSDT', 'BUY');
  expect(await alert(b, 0)).toMatchObject({ status: 'done' });
  expect(close).not.toHaveBeenCalled();
  expect((await listSignals(db))[0].reason).toBe('Counted: 1 of 2 USDT.D alerts.');
  await alert(b, 5);
  expect(closed()).toEqual(['BTCUSDT', 'ETHUSDT']);
  expect(close.mock.calls[0][0]).toMatchObject({ actionType: 'close', targetSide: 'BUY' });
  expect((await listSignals(db))[0].reason).toBe('USDT.D protection closed 2 positions.');

  await open(b.id, 'BNBUSDT', 'BUY');
  await alert(b, 7);
  expect(closed()).not.toContain('BNBUSDT');
  await alert(b, 9);
  expect(closed()).toContain('BNBUSDT');
});

it('ignores expired alerts and counts falling alerts separately from rising ones to close shorts', async () => {
  const b = await bot({ closeLongs: { count: 2, withinMin: 10 }, closeShorts: { count: 2, withinMin: 10 } });
  await open(b.id, 'BTCUSDT', 'BUY');
  await open(b.id, 'SOLUSDT', 'SELL');
  await alert(b, 0);
  await alert(b, 11);
  await alert(b, 12, 'usdtd_down');
  expect(close).not.toHaveBeenCalled();
  await alert(b, 13, 'usdtd_down');
  expect(closed()).toEqual(['SOLUSDT']);
});

it('logs a failed position close and retries on the next alert', async () => {
  const b = await bot({ closeLongs: { count: 2, withinMin: 15 } }, 'SPOT');
  await open(b.id, 'BTCUSDT', 'BUY', 'BOTH', 'SPOT');
  await open(b.id, 'ETHUSDT', 'BUY', 'BOTH', 'SPOT');
  await alert(b, 0);
  close.mockResolvedValueOnce({ status: 'error', message: 'Rejected' });
  expect(await alert(b, 1)).toMatchObject({ status: 'failed', reason: expect.stringMatching(/could not close everything\. \w+USDT: Rejected/) });
  expect(close).toHaveBeenCalledTimes(2);
  expect(await alert(b, 2)).toMatchObject({ status: 'done' });
  expect(close).toHaveBeenCalledTimes(3);
});

it('counts alerts accumulated while waiting for the lock once', async () => {
  const b = await bot({ closeLongs: { count: 2, withinMin: 15 } });
  await open(b.id, 'BTCUSDT', 'BUY');
  let release!: () => void;
  const held = withKeysLock(`${keyId}:`, () => new Promise<void>((r) => (release = r)));
  const waiting = [];
  for (const minute of [0, 1, 2]) {
    waiting.push(alert(b, minute));
    await vi.waitFor(async () => expect(await listSignals(db)).toHaveLength(minute + 1));
  }
  release();
  await held;
  await Promise.all(waiting);
  expect((await listSignals(db)).map((s) => s.reason)).toEqual(['Counted: 1 of 2 USDT.D alerts.', 'USDT.D protection closed 1 positions.', 'Counted: 1 of 2 USDT.D alerts.']);
});

it('excludes alerts received before protection was enabled', async () => {
  const b = await bot({});
  await alert(b, 0);
  await updateBot(db, 'u', b.id, { config: toConfig({ ...DEFAULT_BOT, usdtdGuard: { closeLongs: { count: 2, withinMin: 15 }, closeShorts: null } }) });
  await alert(b, 1);
  expect((await listSignals(db))[0].reason).toBe('Counted: 1 of 2 USDT.D alerts.');
});

it('closes nothing when protection is disabled or the symbol and action do not match', async () => {
  const b = await bot({});
  await open(b.id, 'BTCUSDT', 'BUY');
  expect(await alert(b, 0)).toMatchObject({ status: 'rejected', reason: 'USDT.D protection is off for this bot.' });
  const bad = (o: object) => signals.receive(JSON.stringify({ secret: b.webhook_token, time: new Date(now).toISOString(), ...o }));
  await expect(bad({ symbol: 'USDT.D', action: 'close' })).rejects.toThrow('symbol');
  await expect(bad({ symbol: 'BTCUSDT', action: 'usdtd_up' })).rejects.toThrow('symbol');
  expect(close).not.toHaveBeenCalled();
});

it('ignores alerts from the previous account', async () => {
  const b = await bot({ closeLongs: { count: 2, withinMin: 15 } });
  await alert(b, 0);
  keyId = (await createKey(db, { seal: Buffer.from }, { user_id: 'u', label: 'l', api_key: 'k2', api_secret: 's' })).id;
  await updateBot(db, 'u', b.id, { api_key_id: keyId });
  await open(b.id, 'BTCUSDT', 'BUY');
  await alert(b, 1);
  expect(close).not.toHaveBeenCalled();
});

it('counts four alerts 15 seconds apart without double counting', async () => {
  const b = await bot({ closeLongs: { count: 4, withinMin: 1 } });
  await open(b.id, 'BTCUSDT', 'BUY');
  expect(await alert(b, 0)).toMatchObject({ note: 'Counted: 1 of 4 USDT.D alerts.' });
  expect(await alert(b, 0)).toMatchObject({ status: 'duplicate' });
  await alert(b, 0.25);
  await alert(b, 0.5);
  expect(close).not.toHaveBeenCalled();
  await alert(b, 0.75);
  expect(closed()).toEqual(['BTCUSDT']);
});
