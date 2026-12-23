import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OrderUnknownError } from '../../src/core/binance/client.js';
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
import { syncFuturesPosition } from '../../src/core/trading/futuresPosition.js';
import { cancelLimitClose, limitClose, moveStopToEntry, readExits, setExits } from '../../src/core/trading/manage.js';
import { createSpotEngine } from '../../src/core/trading/spot.js';
import { closePosition } from '../../src/core/trading/userActions.js';
import { protectionOf } from '../../src/main/service.js';
import { binanceErr, createFakeBinance } from '../helpers/fakeBinance.js';
import { createFuturesExchange } from '../helpers/futuresExchange.js';
import { createSpotExchange } from '../helpers/spotExchange.js';

const box = { seal: (p: string) => Buffer.from(p), open: (b: Uint8Array) => Buffer.from(b).toString() };
const TWO_TP = [{ ofs: '5', piece: '50' }, { ofs: '10', piece: '50' }];

let client: DbClient;
beforeEach(() => (client = createDb(':memory:')));
afterEach(() => client.close());

async function base(market: 'SPOT' | 'FUTURES', routes: any, config: Record<string, any>, side: string) {
  const fake = createFakeBinance(routes);
  const log = pino({ level: 'silent' });
  const raw = { db: client.db, binance: fake, log, now: () => new Date(), sleep: async () => {} };
  const common = createCommon({ ...raw, exchangeInfo: createExchangeInfo(fake, log), box });
  const deps = { ...raw, common };
  const key = await createKey(client.db, box, { user_id: 'u', label: 'k', api_key: 'a', api_secret: 'b', is_testnet: true });
  const cfg = {
    open: { enabled: true, mode: 'market', amount: '1000' }, close: { enabled: true },
    tp: { enabled: true, orders: TWO_TP }, sl: { enabled: true, ofs: '4' }, ...config,
  };
  const bot = await createBot(client.db, { user_id: 'u', name: 'b', api_key_id: key.id, market_type: market, config: cfg });
  const creds = { id: key.id, apiKey: 'a', apiSecret: 'b', isTestnet: true };
  const input: any = {
    bot, config: cfg, targetSymbol: 'SOLUSDT', rawSide: side, targetSide: side, actionType: 'open', creds,
    api_key_id: key.id, price: 0, amount: null, botMarketType: market,
  };
  const open = () => (market === 'SPOT' ? createSpotEngine(deps).processSpotSignal(input) : createFuturesEngine(deps).processFuturesSignal(input));
  const handler = createStreamEventHandler(deps);
  const stream = async (...reports: any[]) => {
    for (const report of reports)
      for (const ev of normalizeEvents(report, { accountId: key.id, market, ignoreManual: true })) await handler.handleStreamEvent(ev);
  };
  await open();
  const pos = async () => (await findPositions(client.db))[0];
  const { id } = await pos();
  const events = () => listEvents(client.db, id);
  /** Reject the route `times` times after skipping `skip` calls. */
  const reject = (route: string, times = Infinity, skip = 0) => {
    const original = routes[route];
    let n = 0;
    routes[route] = (...a: any[]) => {
      n++;
      if (n > skip && n <= skip + times) throw binanceErr(-1000, 'Rejected');
      return original(...a);
    };
    return () => (routes[route] = original);
  };
  /** Wrap the original operation with `run` on route call number `at`. */
  const wrap = (route: string, at: number, run: (go: () => any) => any) => {
    const original = routes[route];
    let n = 0;
    routes[route] = (...a: any[]) => (++n === at ? run(() => original(...a)) : original(...a));
  };
  const protection = async () => protectionOf(await pos(), await events());
  return {
    deps, id, pos, events, stream, reject, wrap, protection, open, creds,
    set: (stop: number, ...tps: [number, number][]) => setExits(deps, 'u', id, { stop, takeProfits: tps.map(([price, share]) => ({ price, share })) }),
    entry: () => moveStopToEntry(deps, 'u', id),
    limit: (price: number, share: number) => limitClose(deps, 'u', id, price, share),
    cancelLimit: (orderId: string) => cancelLimitClose(deps, 'u', id, orderId),
    read: async () => readExits(deps, await pos()),
    close: () => closePosition(deps, 'u', { signal_position_id: id }),
  };
}

describe('futures', () => {
  async function setup(config: Record<string, any> = {}, side = 'BUY', dual = true) {
    const ex = createFuturesExchange({ dual });
    const t = await base('FUTURES', ex.routes, config, side);
    const tps = () => ex.live().map((o) => [+o.price, +o.origQty]).sort((a, b) => a[0] - b[0]);
    const stops = () => ex.liveAlgos().map((a) => [+a.triggerPrice, +a.quantity]);
    const sync = () => syncFuturesPosition(t.deps, t.creds, t.id);
    return { ...t, ex, tps, stops, sync, fill: async (o: any, qty?: number) => { const m = ex.fill(o, qty); await t.stream(m.order, m.account); } };
  }

  it('reads pending orders', async () => {
    const t = await setup({ slx: { enabled: true, trailingLag: '1', trailingProfit: '3' }, dca: { enabled: true } });
    expect(await t.read()).toEqual({
      stop: 96, remaining: 10, botMayAdd: true, limitCloses: [], entries: [],
      takeProfits: [{ price: 105, quantity: 5, share: 50 }, { price: 110, quantity: 5, share: 50 }],
      trailing: { activatePrice: 103, callbackPct: 1 },
    });
  });

  it.each([true, false])('changes stop and targets without the next reconciliation reverting them (hedge mode: %s)', async (dual) => {
    const t = await setup({}, 'BUY', dual);
    await t.set(98, [103, 20], [106, 30], [109, 50]);
    const check = () => {
      expect(t.stops()).toEqual([[98, 10]]);
      expect(t.tps()).toEqual([[103, 2], [106, 3], [109, 5]]);
    };
    check();
    await t.sync();
    check();
    expect(await t.protection()).toBe('ok');
  });

  it('also works for shorts', async () => {
    const t = await setup({}, 'SELL');
    await expect(t.set(99, [95, 100])).rejects.toThrow('must be above the current price');
    await expect(t.set(102, [101, 100])).rejects.toThrow('must be below the current price');
    await t.set(102, [95, 100]);
    expect(t.stops()).toEqual([[102, 10]]);
    expect(t.tps()).toEqual([[95, 10]]);
    t.ex.price = 90;
    await t.entry();
    expect(t.stops()).toEqual([[99.88, 10]]);
  });

  it('invalid prices leave all orders untouched', async () => {
    const t = await setup();
    const before = [t.ex.orders.length, t.ex.algos.length];
    await expect(t.set(100, [105, 100])).rejects.toThrow('must be below the current price (100)');
    await expect(t.set(95, [100, 100])).rejects.toThrow('must be above the current price (100)');
    await expect(t.set(95, [105, 99.9], [106, 0.1])).rejects.toThrow('at least 5 USDT');
    const risk = t.ex.routes['GET /fapi/v2/positionRisk'];
    t.ex.routes['GET /fapi/v2/positionRisk'] = (...a: any[]) => (risk as any)(...a).map((r: any) => ({ ...r, liquidationPrice: '70' }));
    await expect(t.set(69, [105, 100])).rejects.toThrow('liquidated first, at 70');
    expect([t.ex.orders.length, t.ex.algos.length]).toEqual(before);
    expect(t.ex.live()).toHaveLength(2);
  });

  it('removing targets does not count as missing protection and targets can be added back', async () => {
    const t = await setup();
    await t.set(97);
    await t.sync();
    expect(t.tps()).toEqual([]);
    expect(t.stops()).toEqual([[97, 10]]);
    expect(await t.protection()).toBe('ok');
    expect((await t.events()).some((e) => e.event_type === 'PROTECTION_FAILED')).toBe(false);
    await t.set(97, [107, 100]);
    await t.sync();
    expect(t.tps()).toEqual([[107, 10]]);
  });

  it.each([['hedef', 'POST /fapi/v1/order', 1], ['stop', 'POST /fapi/v1/algoOrder', 0]])('restores previous orders if placing %s fails', async (_n, route, skip) => {
    const t = await setup();
    t.reject(route as string, 1, skip as number);
    await expect(t.set(98, [103, 50], [106, 50])).rejects.toThrow('The orders were not changed: Rejected');
    expect(t.tps()).toEqual([[105, 5], [110, 5]]);
    expect(t.stops()).toEqual([[96, 10]]);
  });

  it('reports missing protection if restoration also fails and keeps the stop', async () => {
    const t = await setup();
    t.reject('POST /fapi/v1/order');
    await expect(t.set(98, [103, 100])).rejects.toThrow('could not be put back');
    expect(t.stops()).toEqual([[96, 10]]);
    expect(await t.protection()).toBe('missing');
  });

  it('accounts for a target filled during cancellation', async () => {
    const t = await setup();
    const del = t.ex.routes['DELETE /fapi/v1/order'];
    let once = true;
    t.ex.routes['DELETE /fapi/v1/order'] = (p: any, c: any) => {
      if (once) { once = false; t.ex.fill(t.ex.orders.find((o) => o.orderId === p.orderId)); }
      return (del as any)(p, c);
    };
    await t.set(98, [120, 100]);
    expect(t.tps()).toEqual([[120, 5]]);
    expect(t.stops()).toEqual([[98, 5]]);
    expect(t.ex.pos().positionAmt).toBe(5);
  });

  it('closes the correct remainder after a new target fills and automatic breakeven preserves a profitable stop', async () => {
    const t = await setup({ slx: { trailingBreakeven: '0.01' } });
    t.ex.price = 104;
    await t.set(102, [105, 50], [110, 50]);
    await t.fill(t.ex.live().find((o) => +o.price === 105));
    expect(t.stops()).toEqual([[102, 5]]);
    const m = t.ex.trigger(t.ex.liveAlgos()[0]);
    await t.stream(m.order, m.account);
    expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'TAKE_PROFIT' });
    expect(t.ex.live()).toEqual([]);
  });

  it('rejects breakeven unless profitable, then moves the stop and keeps targets', async () => {
    const t = await setup();
    await expect(t.entry()).rejects.toThrow('not in enough profit');
    t.ex.price = 103;
    await t.entry();
    await t.sync();
    expect(t.stops()).toEqual([[100.12, 10]]);
    expect(t.tps()).toEqual([[105, 5], [110, 5]]);
  });

  it('limit close stays pending, can be canceled, rejects excess size and closes its share on fill', async () => {
    const t = await setup();
    await t.limit(102, 50);
    expect((await t.read()).limitCloses).toEqual([{ orderId: expect.any(String), price: 102, quantity: 5 }]);
    await expect(t.limit(103, 60)).rejects.toThrow('already waiting');
    // Targets shrink to make room and return to their original sizes on cancellation.
    expect(t.tps()).toEqual([[102, 5], [105, 2.5], [110, 2.5]]);
    await t.sync();
    expect(t.tps()).toEqual([[102, 5], [105, 2.5], [110, 2.5]]);
    const [{ orderId }] = (await t.read()).limitCloses;
    await t.cancelLimit(orderId);
    expect(t.tps()).toEqual([[105, 5], [110, 5]]);
    await expect(t.cancelLimit(orderId)).rejects.toThrow('no longer open');
    expect((await t.read()).limitCloses).toEqual([]);
    await t.limit(102, 50);
    await t.fill(t.ex.live().find((o) => +o.price === 102));
    expect(t.ex.pos().positionAmt).toBe(5);
    expect(t.stops()).toEqual([[96, 5]]);
    expect((await t.pos()).status).toBe('OPEN');
    expect((await t.close()).success).toBe(true);
    expect(t.ex.pos().positionAmt).toBe(0);
    expect(t.ex.liveAlgos()).toEqual([]);
  });

  it('a full limit close does not count as missing protection and cancellation restores targets', async () => {
    const t = await setup();
    await t.limit(103, 100);
    await t.sync();
    expect(t.tps()).toEqual([[103, 10]]);
    expect(await t.protection()).toBe('ok');
    await expect(t.set(97, [104, 100])).rejects.toThrow('already waiting');
    await t.cancelLimit((await t.read()).limitCloses[0].orderId);
    expect(t.tps()).toEqual([[105, 5], [110, 5]]);
  });

  it.each([0, 1, 2])('restores targets if limit close is rejected at order %s', async (skip) => {
    const t = await setup();
    t.reject('POST /fapi/v1/order', 1, skip);
    await expect(t.limit(102, 50)).rejects.toThrow('were not changed: Rejected');
    expect(t.tps()).toEqual([[105, 5], [110, 5]]);
    expect(t.stops()).toEqual([[96, 10]]);
  });

  it('updates the remainder immediately on instant limit fill without waiting for the stream', async () => {
    const t = await setup();
    const post = t.ex.routes['POST /fapi/v1/order'];
    t.ex.routes['POST /fapi/v1/order'] = (p: any, c: any) => {
      const r: any = (post as any)(p, c);
      if (+p.price === 99.5) t.ex.fill(t.ex.orders.find((o) => o.orderId === r.orderId));
      return r;
    };
    await t.limit(99.5, 50);
    expect((await t.read()).remaining).toBe(5);
    expect(t.stops()).toEqual([[96, 5]]);
  });

  it('caps restored orders at the remainder if a new target fills mid-change to avoid selling user holdings', async () => {
    const t = await setup();
    (t.ex.routes['POST /fapi/v1/order'] as any)({ positionSide: 'LONG', side: 'BUY', type: 'MARKET', quantity: 10 }, {});
    t.wrap('POST /fapi/v1/order', 1, (go) => {
      const r = go();
      t.ex.fill(t.ex.orders.find((o) => o.orderId === r.orderId));
      return r;
    });
    t.reject('POST /fapi/v1/order', 1, 1);
    await expect(t.set(98, [103, 60], [106, 40])).rejects.toThrow('were not changed');
    expect(t.tps()).toEqual([[105, 4]]);
    expect(t.stops()).toEqual([[96, 4]]);
    expect(t.ex.pos().positionAmt).toBe(14);
  });

  it('reserves room in targets for a limit close on the exchange despite a lost response', async () => {
    const t = await setup();
    t.wrap('POST /fapi/v1/order', 3, (go) => { go(); throw new OrderUnknownError('SOLUSDT', 'x'); });
    await expect(t.limit(102, 50)).rejects.toThrow('Order status unknown');
    const tps = t.tps();
    expect(tps[0]).toEqual([102, 5]);
    expect(tps.reduce((s, [, q]) => s + q, 0)).toBe(10);
  });

  it('canceling a full limit close restores custom targets exactly', async () => {
    const t = await setup();
    await t.set(97, [104, 30], [108, 70]);
    await t.limit(103, 100);
    await t.set(98);
    expect(t.stops()).toEqual([[98, 10]]);
    await t.cancelLimit((await t.read()).limitCloses[0].orderId);
    expect(t.tps()).toEqual([[104, 3], [108, 7]]);
    expect((await t.pos()).config_snapshot).not.toHaveProperty('tpAside');
  });

  it('leaves no duplicate stop if the old stop cannot be removed', async () => {
    const t = await setup();
    t.reject('DELETE /fapi/v1/algoOrder', 2);
    await t.set(98, [105, 50], [110, 50]);
    expect(t.stops()).toEqual([[98, 10]]);
  });

  it('leaves user holdings and orders in the same direction untouched', async () => {
    const t = await setup();
    const own = (p: any, route = 'POST /fapi/v1/order') => (t.ex.routes[route] as any)({ positionSide: 'LONG', ...p }, {});
    own({ side: 'BUY', type: 'MARKET', quantity: 4 });
    own({ side: 'SELL', type: 'LIMIT', quantity: 4, price: 130 });
    await t.limit(102, 40);
    await t.set(97, [108, 100]);
    expect(t.tps()).toEqual([[102, 4], [108, 6], [130, 4]]);
    expect(t.stops()).toEqual([[97, 10]]);
  });
});

describe('spot', () => {
  async function setup(config: Record<string, any> = {}) {
    const ex = createSpotExchange();
    const t = await base('SPOT', ex.routes, config, 'BUY');
    const sells = () => ex.live().filter((o) => o.side === 'SELL');
    const tps = () => sells().filter((o) => o.type === 'LIMIT_MAKER').map((o) => [+o.price, +o.origQty]).sort((a, b) => a[0] - b[0]);
    const stops = () => sells().filter((o) => o.type === 'STOP_LOSS_LIMIT').map((o) => [+o.stopPrice, +o.origQty]);
    return { ...t, ex, tps, stops };
  }
  const total = (list: number[][]) => +list.reduce((s, [, q]) => s + q, 0).toFixed(2);

  it('reads and changes pending orders and protects the full quantity with stops', async () => {
    const t = await setup();
    expect(await t.read()).toMatchObject({ stop: 96, takeProfits: [{ price: 105 }, { price: 110 }], limitCloses: [], trailing: null });
    await t.set(98, [103, 25], [109, 75]);
    expect(t.tps()).toEqual([[103, 2.49], [109, 7.5]]);
    expect(t.stops().every(([p]) => p === 98)).toBe(true);
    expect(total(t.stops())).toBe(9.99);
    expect(await t.protection()).toBe('ok');
    await t.set(97);
    expect(t.tps()).toEqual([]);
    expect(t.stops()).toEqual([[97, 9.99]]);
  });

  it('invalid requests leave all orders untouched', async () => {
    const t = await setup();
    const n = t.ex.orders.length;
    await expect(t.set(101, [105, 100])).rejects.toThrow('must be below');
    await expect(t.set(95, [99, 100])).rejects.toThrow('must be above');
    await expect(t.set(95, [105, 99.8], [106, 0.2])).rejects.toThrow('at least 5 USDT');
    await expect(t.limit(99, 50)).rejects.toThrow('use the market price');
    await expect(t.entry()).rejects.toThrow('not in enough profit');
    expect(t.ex.orders).toHaveLength(n);
    expect(t.ex.live()).toHaveLength(4);
  });

  it.each([0, 1])('restores previous orders if setup is rejected after %s orders', async (skip) => {
    const t = await setup();
    const before = [t.tps(), t.stops()];
    t.reject('POST /api/v3/order/oco', 1, skip);
    await expect(t.set(98, [103, 50], [109, 50])).rejects.toThrow('The orders were not changed: Rejected');
    expect([t.tps(), t.stops()]).toEqual(before);
  });

  it('reports missing protection if restoration also fails', async () => {
    const t = await setup();
    t.reject('POST /api/v3/order/oco');
    t.reject('POST /api/v3/order');
    await expect(t.set(98, [103, 100])).rejects.toThrow('could not be put back');
    expect(await t.protection()).toBe('missing');
  });

  it('places at least a stop if OCO placement fails', async () => {
    const t = await setup();
    t.reject('POST /api/v3/order/oco');
    await expect(t.set(98, [103, 100])).rejects.toThrow('were not changed');
    expect(total(t.stops())).toBe(9.99);
    expect(t.stops().every(([p]) => p === 96)).toBe(true);
  });

  it('turns the limit close share into a target and keeps remaining targets and full stop coverage', async () => {
    const t = await setup();
    await t.limit(102, 50);
    expect(t.tps().map(([p]) => p)).toEqual([102, 105, 110]);
    expect(t.tps()[0][1]).toBe(4.99);
    expect(total(t.stops())).toBe(9.99);
    await t.stream(t.ex.fill(t.ex.live().find((o) => o.type === 'LIMIT_MAKER' && +o.price === 102)));
    expect((await t.pos()).status).toBe('OPEN');
    expect(total(t.stops())).toBe(5);
    await t.set(99, [104, 100]);
    expect(t.tps()).toEqual([[104, 5]]);
    await t.stream(t.ex.fill(t.ex.live().find((o) => o.type === 'LIMIT_MAKER')));
    expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'TAKE_PROFIT' });
  });

  it('breakeven moves the stop to entry including fees and later preserves a better stop', async () => {
    const t = await setup({ slx: { trailingBreakeven: '0.01' } });
    t.ex.price = 104;
    await t.entry();
    expect(t.stops().every(([p]) => p === 100.2)).toBe(true);
    expect(t.tps().map(([p]) => p)).toEqual([105, 110]);
    const u = await t.pos();
    expect(u.status).toBe('OPEN');
    await t.set(102, [105, 50], [110, 50]);
    await t.stream(t.ex.fill(t.ex.live().find((o) => o.type === 'LIMIT_MAKER' && +o.price === 105)));
    expect(t.stops().map(([p]) => p)).toEqual([102]);
  });

  it('rejects changes while a sell is filling or has not been recorded', async () => {
    const t = await setup();
    const tp = t.ex.live().find((o) => o.type === 'LIMIT_MAKER' && +o.price === 105)!;
    t.ex.fill(tp, 1);
    await expect(t.set(98, [104, 100])).rejects.toThrow('being filled right now');
    t.ex.fill(tp);
    await expect(t.set(98, [104, 100])).rejects.toThrow('changed just now');
  });

  const tp = (t: any, price: number) => t.ex.live().find((o: any) => o.type === 'LIMIT_MAKER' && +o.price === price);

  it('detects a target filled while reading orders', async () => {
    const t = await setup();
    t.ex.wallet.free += 10;
    t.wrap('GET /api/v3/openOrders', 1, (go) => { t.ex.fill(tp(t, 105)); return go(); });
    await expect(t.set(98, [104, 100])).rejects.toThrow('changed just now');
    expect(t.tps().map(([p]) => p)).toEqual([110]);
  });

  it('caps restored orders at the remainder if a new target fills mid-change to avoid selling user coins', async () => {
    const t = await setup();
    t.ex.wallet.free += 10;
    t.wrap('POST /api/v3/order/oco', 1, (go) => { const r = go(); t.ex.fill(tp(t, 103)); return r; });
    t.reject('POST /api/v3/order/oco', 1, 1);
    await expect(t.set(98, [103, 60], [109, 40])).rejects.toThrow('were not changed');
    expect(total(t.stops())).toBe(4);
    expect(total(t.tps())).toBe(4);
  });

  it('places no second stop for an OCO with a lost response during rollback', async () => {
    const t = await setup();
    t.ex.wallet.free += 20;
    t.reject('POST /api/v3/order/oco', 1);
    t.wrap('POST /api/v3/order/oco', 2, (go) => { go(); throw new OrderUnknownError('SOLUSDT', 'x'); });
    await expect(t.set(98, [103, 100])).rejects.toThrow('could not be put back');
    expect(total(t.stops())).toBe(9.99);
  });

  it('keeps a stop on the small remainder of a target partially filled during cancellation', async () => {
    const t = await setup();
    t.wrap('DELETE /api/v3/order', 1, (go) => { t.ex.fill(tp(t, 105), 4.97); return go(); });
    await expect(t.set(98, [103, 100])).rejects.toThrow('changed just now');
    expect(total(t.stops())).toBe(5.02);
  });

  it('leaves user coins and orders untouched', async () => {
    const t = await setup();
    t.ex.wallet.free += 5;
    (t.ex.routes['POST /api/v3/order'] as any)({ symbol: 'SOLUSDT', side: 'SELL', type: 'LIMIT', quantity: '3', price: '150' }, {});
    await t.set(98, [104, 100]);
    expect(t.tps()).toEqual([[104, 9.99]]);
    expect(t.ex.live().filter((o) => o.clientOrderId === 'web_x')).toHaveLength(1);
  });
});
