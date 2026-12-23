import pino from 'pino';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { OrderUnknownError } from '../../src/core/binance/client.js';
import { createDb } from '../../src/core/db/client.js';
import { createKey, updateKey } from '../../src/core/db/repos/apiKeys.js';
import { createBot, findBots, updateBot } from '../../src/core/db/repos/bots.js';
import { setSetting } from '../../src/core/db/repos/settings.js';
import { listSignals, markInterrupted } from '../../src/core/db/repos/signals.js';
import { noopNotifier } from '../../src/core/notify/notifier.js';
import { createSignalPipeline } from '../../src/core/signals/pipeline.js';
import { withKeysLock } from '../../src/core/trading/lock.js';
import { resetTestDb } from '../helpers/db.js';

const client = createDb(':memory:');
const { db } = client;
const T0 = Date.parse('2026-12-22T10:00:00Z');
let now = T0;
const run = vi.fn();
const signalFailed = vi.fn();
let secret = '';
let futuresSecret = '';
let keyId = 0;

const make = () =>
  createSignalPipeline({
    db,
    log: pino({ level: 'silent' }),
    now: () => new Date(now),
    sleep: async () => {},
    binance: {} as any,
    common: {
      getCreds: async () => ({ id: keyId, apiKey: 'k', apiSecret: 's', isTestnet: true, isActive: true }),
      notifier: { ...noopNotifier, signalFailed },
    } as any,
    processSpotSignal: run,
    processFuturesSignal: run,
  });
const msg = (o: Record<string, unknown> = {}) =>
  JSON.stringify({ secret, symbol: 'BTCUSDT', side: 'buy', action: 'open', time: new Date(now).toISOString(), ...o });

beforeEach(async () => {
  await resetTestDb(client);
  now = T0;
  signalFailed.mockReset();
  run.mockReset().mockResolvedValue({ status: 'success', positionId: 7 });
  const key = await createKey(db, { seal: (s) => Buffer.from(s), open: String } as any, { user_id: 'u', label: 'l', api_key: 'k', api_secret: 's' });
  keyId = key.id;
  secret = (await createBot(db, { user_id: 'u', name: 'spot', api_key_id: keyId })).webhook_token;
  futuresSecret = (await createBot(db, { user_id: 'u', name: 'fut', api_key_id: keyId, market_type: 'FUTURES' })).webhook_token;
});
afterAll(() => client.close());

it('processes a valid signal once and skips concurrent and later duplicates', async () => {
  const p = make();
  const results = await Promise.all([p.receive(msg()), p.receive(msg()), p.receive(msg())]);
  expect(results.map((r) => r.status).sort()).toEqual(['done', 'duplicate', 'duplicate']);
  now += 30_000; // different time, same content
  expect((await p.receive(msg())).status).toBe('duplicate');
  now += 31_000;
  expect((await p.receive(msg())).status).toBe('done');
  expect(run).toHaveBeenCalledTimes(2);
});

it('skips repeated source ID even after time passes', async () => {
  await make().receive(msg(), 'tg:5');
  now += 3_600_000;
  expect((await make().receive(msg(), 'tg:5')).status).toBe('duplicate');
});

it('persists before ordering so a crash during processing cannot duplicate the order', async () => {
  let statusDuringOrder = '';
  let crashed!: () => void;
  const reached = new Promise<void>((r) => (crashed = r));
  let release!: () => void;
  const hang = new Promise<void>((r) => (release = r));
  run.mockImplementation(async () => {
    statusDuringOrder = (await listSignals(db))[0].status;
    crashed();
    await hang; // crash before response
  });
  const text = msg();
  const first = make().receive(text);
  await reached;
  expect(statusDuringOrder).toBe('PROCESSING');
  expect(await markInterrupted(db)).toHaveLength(1);
  expect((await make().receive(text)).status).toBe('duplicate');
  expect((await listSignals(db))[0].status).toBe('UNKNOWN');
  expect(run).toHaveBeenCalledTimes(1);
  release();
  await first;
});

it.each([
  ['61 sn eski', { time: new Date(T0 - 61_000).toISOString() }, 'arrived too late'],
  ['eski kapatma', { action: 'close', time: new Date(T0 - 61_000).toISOString() }, 'arrived too late'],
  ['gelecekten', { time: new Date(T0 + 61_000).toISOString() }, 'in the future'],
  ['spot SELL', { side: 'sell' }, 'SELL'],
])('sends no order for %s signal and records the reason', async (_n, over, reason) => {
  expect(await make().receive(msg(over))).toMatchObject({ status: 'rejected', reason: expect.stringContaining(reason) });
  expect((await listSignals(db))[0]).toMatchObject({ status: 'REJECTED', reason: expect.stringContaining(reason) });
  expect(run).not.toHaveBeenCalled();
});

it.each([
  ['bozuk JSON', () => 'BUY BTCUSDT'],
  ['wrong secret', () => msg({ secret: 'not-the-secret' })],
  ['no time', () => msg({ time: undefined })],
  ['unfilled template', () => msg({ symbol: '{{ticker}}' })],
  ['open without side', () => msg({ side: undefined })],
  ['negatif tutar', () => msg({ amount: '-5' })],
  ['çok uzun', () => msg({ x: 'a'.repeat(5000) })],
])('rejects %s without leaking the secret in the error', async (_n, text) => {
  const err = await make().receive(text()).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.message).not.toContain(secret);
  expect(err.message).not.toContain('not-the-secret');
  expect(run).not.toHaveBeenCalled();
});

it('blocks opens but allows closes while trading is stopped', async () => {
  await setSetting(db, 'tradingStopped', true);
  expect((await make().receive(msg())).status).toBe('rejected');
  expect((await make().receive(msg({ action: 'close' }))).status).toBe('done');
});

it('disables futures by default and allows them once enabled in settings', async () => {
  expect(await make().receive(msg({ secret: futuresSecret }))).toMatchObject({ status: 'rejected' });
  await setSetting(db, 'futuresEnabled', true);
  now += 1000;
  expect((await make().receive(msg({ secret: futuresSecret, symbol: 'BTCUSDT.P' }))).status).toBe('done');
  expect(run.mock.calls[0][0].targetSymbol).toBe('BTCUSDT');
});

it('reports retryable errors but never retries orders with unknown outcomes', async () => {
  run.mockResolvedValueOnce({ status: 'error', message: 'bakiye' });
  expect(await make().receive(msg())).toMatchObject({ status: 'failed', reason: 'bakiye' });
  now += 1000;
  run.mockRejectedValueOnce(new OrderUnknownError('BTCUSDT', 'sb-1'));
  expect((await make().receive(msg())).status).toBe('unknown');
  now += 1000;
  expect((await make().receive(msg())).status).toBe('duplicate');
  expect(signalFailed).toHaveBeenCalledTimes(2);
});

it('sends no order if account changes or trading stops while waiting for account lock', async () => {
  const p = make();
  const other = await createKey(db, { seal: (s) => Buffer.from(s), open: String } as any, { user_id: 'u', label: 'l2', api_key: 'k2', api_secret: 's' });
  let job!: Promise<any>;
  await withKeysLock(`${keyId}:`, async () => {
    job = p.receive(msg());
    await new Promise((r) => setTimeout(r, 20));
    const [bot] = await findBots(db, {});
    await updateBot(db, 'u', bot.id, { api_key_id: other.id });
  });
  expect(await job).toMatchObject({ status: 'failed' });
  await withKeysLock(`${other.id}:`, async () => {
    job = p.receive(msg({ symbol: 'ETHUSDT' }));
    await new Promise((r) => setTimeout(r, 20));
    await setSetting(db, 'tradingStopped', true);
  });
  expect(await job).toMatchObject({ status: 'failed', reason: 'New trades are paused.' });
  expect(run).not.toHaveBeenCalled();
});

it('avoids duplicate order for same source ID even if routed to another bot', async () => {
  const p = make();
  await setSetting(db, 'futuresEnabled', true);
  expect((await p.receive(msg(), 'tg:1:2:3')).status).toBe('done');
  expect((await p.receive(msg({ secret: futuresSecret }), 'tg:1:2:3')).status).toBe('duplicate');
});
