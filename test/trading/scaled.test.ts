/** Scaled entry: multiple limit orders, partial fills, timeout and close. */
import pino from 'pino';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { createKey } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { listEvents } from '../../src/core/db/repos/events.js';
import { findPositions } from '../../src/core/db/repos/positions.js';
import { normalizeEvents } from '../../src/core/streams/normalize.js';
import { createCommon } from '../../src/core/trading/common.js';
import { createStreamEventHandler } from '../../src/core/trading/events/dispatch.js';
import { createFuturesEngine } from '../../src/core/trading/futures.js';
import { readExits } from '../../src/core/trading/manage.js';
import { createSpotEngine } from '../../src/core/trading/spot.js';
import { createTimeoutChecker } from '../../src/core/trading/timeout.js';
import { closePosition } from '../../src/core/trading/userActions.js';
import { toConfig } from '../../src/main/botConfig.js';
import { protectionOf } from '../../src/main/service.js';
import { botFormSchema, DEFAULT_BOT, type BotForm } from '../../src/shared/api.js';
import { createFakeBinance } from '../helpers/fakeBinance.js';
import { createFuturesExchange } from '../helpers/futuresExchange.js';
import { createSpotExchange } from '../helpers/spotExchange.js';

const box = { seal: (p: string) => Buffer.from(p), open: (b: Uint8Array) => Buffer.from(b).toString() };
let client: DbClient;
beforeEach(() => (client = createDb(':memory:')));
afterEach(() => {
  vi.useRealTimers();
  return client.close();
});

const TIERS = [{ offsetPct: 0, share: 50 }, { offsetPct: 10, share: 50 }];
const form = (o: Partial<BotForm> = {}): BotForm =>
  botFormSchema.parse({
    ...DEFAULT_BOT, sizeUsdt: 1000, leverage: 2, stopLossPct: 20, takeProfits: [{ pct: 5, share: 100 }],
    entry: { type: 'scaled', tiers: TIERS, cancelAfterMin: 30 }, ...o,
  });

async function setup(market: 'SPOT' | 'FUTURES', side = 'BUY', over: Partial<BotForm> = {}) {
  const ex: any = market === 'SPOT' ? createSpotExchange() : createFuturesExchange({ dual: true });
  const fake = createFakeBinance(ex.routes);
  const log = pino({ level: 'silent' });
  const raw = { db: client.db, binance: fake, log, now: () => new Date(), sleep: async () => {} };
  const common = createCommon({ ...raw, exchangeInfo: createExchangeInfo(fake, log), box });
  const deps = { ...raw, common };
  const key = await createKey(client.db, box, { user_id: 'u', label: 'k', api_key: 'a', api_secret: 'b', is_testnet: true });
  const config: any = toConfig(form({ market, ...over }));
  const bot = await createBot(client.db, { user_id: 'u', name: 'b', api_key_id: key.id, market_type: market, config });
  const creds = { id: key.id, apiKey: 'a', apiSecret: 'b', isTestnet: true };
  const input: any = { bot, config, targetSymbol: 'SOLUSDT', rawSide: side, targetSide: side, actionType: 'open', creds, api_key_id: key.id, price: 0, amount: null, botMarketType: market };
  const result = await (market === 'SPOT' ? createSpotEngine(deps).processSpotSignal(input) : createFuturesEngine(deps).processFuturesSignal(input));
  const handler = createStreamEventHandler(deps);
  const pos = async () => (await findPositions(client.db))[0];
  const live = () => ex.orders.filter((o: any) => ['NEW', 'PARTIALLY_FILLED'].includes(o.status));
  const entries = () => live().filter((o: any) => o.side === side);
  return {
    ex, result, pos, live, entries,
    fill: async (o: any) => {
      ex.price = +o.price;
      const m = ex.fill(o);
      for (const report of market === 'SPOT' ? [m] : [m.order, m.account])
        for (const ev of normalizeEvents(report, { accountId: key.id, market, ignoreManual: true })) await handler.handleStreamEvent(ev);
    },
    timeout: async (min: number) => {
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['Date'], now: (await pos()).opened_at.getTime() + min * 60_000 });
      await createTimeoutChecker(deps as any).runCheckTimeout();
    },
    read: async () => readExits(deps, await pos()),
    protection: async () => protectionOf(await pos(), await listEvents(client.db, (await pos()).id)),
    close: async () => closePosition(deps, 'u', { signal_position_id: (await pos()).id }),
  };
}

for (const market of ['SPOT', 'FUTURES'] as const) {
  it(`${market}: each level has a separate limit order and protection covers the total quantity after every fill`, async () => {
    const t = await setup(market);
    expect(t.result.status).toBe('success');
    expect(t.entries().map((o: any) => [+o.price, +o.origQty])).toEqual([[100, 5], [90, 5.55]]);
    expect((await t.read()).entries).toEqual([{ price: 100, quantity: 5 }, { price: 90, quantity: 5.55 }]);
    await t.fill(t.entries()[0]);
    expect(await t.protection()).toBe('ok');
    const first = await t.read();
    expect(first).toMatchObject({ botMayAdd: true, entries: [{ price: 90 }] });
    expect(first.stop).toBeCloseTo(80, 1);
    await t.fill(t.entries()[0]);
    const both = await t.read();
    expect((await t.pos()).avg_entry_price).toBeCloseTo(94.74, 1);
    expect(both.entries).toEqual([]);
    expect(both.stop).toBeCloseTo(94.74 * 0.8, 1);
    expect(both.takeProfits[0].quantity).toBeGreaterThan(10.5);
    expect(await t.protection()).toBe('ok');
  });

  it(`${market}: first TP or manual close cancels pending entries`, async () => {
    const t = await setup(market, 'BUY', { takeProfits: [{ pct: 5, share: 50 }, { pct: 10, share: 50 }] });
    await t.fill(t.entries()[0]);
    t.ex.price = 105;
    await t.fill(t.live().filter((o: any) => o.side === 'SELL' && +o.price > 0 && !String(o.type).startsWith('STOP')).sort((a: any, b: any) => a.price - b.price)[0]);
    expect(t.entries()).toEqual([]);
    expect((await t.pos()).status).toBe('OPEN');
  });

  it(`${market}: manual close leaves no entry orders on the exchange`, async () => {
    const t = await setup(market);
    await t.fill(t.entries()[0]);
    await t.close();
    expect(t.live()).toEqual([]);
    expect((await t.pos()).status).toBe('CLOSED');
  });

  it(`${market}: timeout cancels the unfilled portion and keeps the filled portion protected`, async () => {
    const t = await setup(market);
    await t.fill(t.entries()[0]);
    await t.timeout(20);
    expect(t.entries()).toHaveLength(1);
    await t.timeout(31);
    expect(t.entries()).toEqual([]);
    expect(await t.pos()).toMatchObject({ status: 'OPEN' });
    expect((await t.pos()).total_quantity).toBeCloseTo(5, 1);
    expect(await t.protection()).toBe('ok');
    const count = (await listEvents(client.db, (await t.pos()).id)).length;
    await t.timeout(32);
    expect(await listEvents(client.db, (await t.pos()).id)).toHaveLength(count);
  });

  it(`${market}: timeout logs no cancellation if all levels filled`, async () => {
    const t = await setup(market);
    for (const o of t.entries()) await t.fill(o);
    await t.timeout(31);
    const events = await listEvents(client.db, (await t.pos()).id);
    expect(events.filter((e) => e.event_type === 'TIMEOUT_PARTIAL')).toEqual([]);
    expect(await t.protection()).toBe('ok');
  });

  it(`${market}: timeout closes the position if nothing filled`, async () => {
    const t = await setup(market);
    await t.timeout(31);
    expect(t.live()).toEqual([]);
    expect((await t.pos()).status).toBe('CLOSED');
  });

  it(`${market}: sends no orders if any level falls below the exchange minimum`, async () => {
    const t = await setup(market);
    const { checkTiers } = await import('../../src/core/trading/entryPrice.js');
    expect(() => checkTiers([{ ofs: 0, piece: 99 }, { ofs: 1, piece: 1 }], 100, true, 100, 0.01, 5)).toThrow('at least 5 USDT');
    expect(() => checkTiers([{ ofs: 0, piece: 50 }, { ofs: 1, piece: 50 }], 100, false, 100, 0.01, 5)).not.toThrow();
    expect(t.result.status).toBe('success');
  });
}

it('places short levels above the price', async () => {
  const t = await setup('FUTURES', 'SELL');
  expect(t.entries().map((o: any) => +o.price)).toEqual([100, 110]);
});

it('long and short limits apply separately and 0 disables that direction', async () => {
  await expect(setup('FUTURES', 'SELL', { maxShortPositions: 0, maxLongPositions: 1 })).rejects.toThrow('Maximum active SHORT');
  expect(await findPositions(client.db)).toEqual([]);
  const t = await setup('FUTURES', 'BUY', { maxShortPositions: 0, maxLongPositions: 1 });
  expect(t.entries()).toHaveLength(2);
});

it('form requires shares totaling 100, a minimum size per level and no short protection on spot', () => {
  const bad = (o: any) => botFormSchema.safeParse({ ...form(), ...o }).error?.issues[0].message;
  expect(bad({ entry: { type: 'scaled', tiers: [{ offsetPct: 0, share: 50 }, { offsetPct: 1, share: 40 }], cancelAfterMin: 5 } })).toContain('100%');
  expect(bad({ sizeUsdt: 12 })).toContain('at least');
  expect(bad({ market: 'SPOT', usdtdGuard: { closeLongs: null, closeShorts: { count: 1, withinMin: 5 } } })).toContain('futures only');
  const { maxLongPositions: _a, maxShortPositions: _b, usdtdGuard: _c, ...old } = DEFAULT_BOT;
  expect(botFormSchema.parse(old)).toEqual(DEFAULT_BOT);
});
