import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { createKey } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { listEvents } from '../../src/core/db/repos/events.js';
import { createPosition, findPositions, updatePosition } from '../../src/core/db/repos/positions.js';
import { normalizeEvents } from '../../src/core/streams/normalize.js';
import { createCommon } from '../../src/core/trading/common.js';
import { createStreamEventHandler } from '../../src/core/trading/events/dispatch.js';
import { createFuturesEngine } from '../../src/core/trading/futures.js';
import { OrderUnknownError } from '../../src/core/binance/client.js';
import { ownTag } from '../../src/core/trading/ownOrders.js';
import { syncFuturesPosition } from '../../src/core/trading/futuresPosition.js';
import { createTimeoutChecker } from '../../src/core/trading/timeout.js';
import { closePosition } from '../../src/core/trading/userActions.js';
import { runFuturesTimeouts } from '../../src/core/trading/futuresTimeout.js';
import { binanceErr, createFakeBinance } from '../helpers/fakeBinance.js';
import { createFuturesExchange } from '../helpers/futuresExchange.js';

const fakeBox = {
  seal: (p: string) => Buffer.from(p, 'utf8'),
  open: (b: Uint8Array) => Buffer.from(b).toString('utf8'),
};
const SYMBOL = 'SOLUSDT';
const TWO_TP = [
  { ofs: '5', piece: '50' },
  { ofs: '10', piece: '50' },
];
const LIMIT = { open: { enabled: true, mode: 'limit', price: '1', amount: '990' } };

describe('Futures position management', () => {
  let client: DbClient;
  beforeEach(() => {
    client = createDb(':memory:');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    client.close();
  });

  async function setup(config: Record<string, any> = {}, dual = true, side = 'BUY') {
    const ex = createFuturesExchange({ dual });
    const fake = createFakeBinance(ex.routes);
    const log = pino({ level: 'silent' });
    const deps = { db: client.db, binance: fake, log, now: () => new Date(), sleep: async () => {} };
    const common = createCommon({ ...deps, exchangeInfo: createExchangeInfo(fake, log), box: fakeBox });
    const futures = createFuturesEngine({ ...deps, common });
    const handler = createStreamEventHandler({ ...deps, common, engines: { ...futures } as any });
    const key = await createKey(client.db, fakeBox, {
      user_id: 'u',
      label: 'k',
      api_key: 'a',
      api_secret: 'b',
      is_testnet: true,
    });
    const cfg = {
      open: { enabled: true, mode: 'market', amount: '1000' },
      close: { enabled: true },
      tp: { enabled: true, orders: TWO_TP },
      sl: { enabled: true, ofs: '4' },
      ...config,
    };
    const bot = await createBot(client.db, {
      user_id: 'u',
      name: 'b',
      api_key_id: key.id,
      market_type: 'FUTURES',
      config: cfg,
    });
    const creds = { id: key.id, apiKey: 'a', apiSecret: 'b', isTestnet: true };
    const signal = (actionType: 'open' | 'close' = 'open', owner = bot, extra: Record<string, unknown> = {}) =>
      futures.processFuturesSignal({
        bot: owner,
        config: cfg,
        targetSymbol: SYMBOL,
        rawSide: side,
        targetSide: side,
        actionType,
        creds,
        api_key_id: key.id,
        price: 0,
        amount: null,
        botMarketType: 'FUTURES',
        ...extra,
      } as any);
    const stream = async (messages: ReturnType<typeof ex.fill>) => {
      for (const report of [messages.order, messages.account]) {
        for (const ev of normalizeEvents(report, { accountId: key.id, market: 'FUTURES', ignoreManual: true })) {
          await handler.handleStreamEvent(ev);
        }
      }
    };
    const pos = async () => (await findPositions(client.db))[0];
    const events = async () => (await listEvents(client.db, (await pos()).id)).map(e => e.event_type);
    const sync = async () => syncFuturesPosition({ ...deps, common }, creds, (await pos()).id);
    const timeouts = () => runFuturesTimeouts(
      { ...deps, common }, { skip: () => false, ok: () => {} }, (_, err) => { throw err; },
    );
    const manual = (quantity: number, type = 'MARKET', price = 80) =>
      ex.routes['POST /fapi/v1/order']({
        positionSide: dual ? 'LONG' : 'BOTH', side: quantity > 0 ? 'BUY' : 'SELL',
        quantity: Math.abs(quantity), type, price: type === 'LIMIT' ? price : undefined,
      }, { method: 'POST', market: 'FUTURES' });
    const reject = (route: string, code = -1000) => {
      const original = ex.routes[route];
      ex.routes[route] = () => { throw binanceErr(code, 'Reddedildi'); };
      return () => { ex.routes[route] = original; };
    };
    async function protectedPosition(qty: number, entry = 100) {
      expect(await pos()).toMatchObject({ status: 'OPEN', total_quantity: qty, avg_entry_price: entry });
      expect(ex.pos().positionAmt).toBe(qty);
      expect(ex.live().map(o => [o.side, +o.origQty, +o.price])).toEqual([
        ['SELL', qty / 2, entry * 105 / 100], ['SELL', qty / 2, entry * 110 / 100],
      ]);
      expect(ex.liveAlgos().map(a => [a.side, +a.quantity, +a.triggerPrice])).toEqual([
        ['SELL', qty, entry * 96 / 100],
      ]);
    }
    async function checkPnl() {
      const net = ex.trades.reduce((sum, t) => sum + Number(t.realizedPnl) - Number(t.commission), 0);
      expect((await pos()).realized_pnl).toBeCloseTo(net, 8);
    }
    return { ex, deps: { ...deps, common }, bot, signal, pos, events, stream, sync, manual, reject, protectedPosition, checkPnl,
      timeouts, common, key, cfg };
  }

  const stopRoute = 'POST /fapi/v1/algoOrder';

  it('protects a market entry with 3x isolated leverage and two targets before stream events arrive', async () => {
    const t = await setup();
    await t.signal();
    expect(t.ex).toMatchObject({ leverage: 3, marginType: 'ISOLATED' });
    await t.protectedPosition(10);
  });

  it.each(['leverage', 'marginType'])('creates no order or open record if %s is rejected', async setting => {
    const t = await setup();
    t.reject('POST /fapi/v1/' + setting);
    await expect(t.signal()).rejects.toThrow(/leverage/);
    expect(t.ex.orders).toHaveLength(0);
    expect(await findPositions(client.db, { status: 'OPEN' })).toHaveLength(0);
  });

  it.each([true, false])('preserves the manual position (dual side: %s)', async dual => {
    const t = await setup({}, dual);
    t.ex.leverage = 3;
    t.ex.marginType = 'ISOLATED';
    const qty = dual ? 2 : -2;
    await t.manual(qty);
    await expect(t.signal()).rejects.toThrow(/position/);
    expect(t.ex.pos()).toEqual({ positionAmt: qty, entryPrice: 100 });
    expect(t.ex.orders).toHaveLength(1);
    expect(await t.pos()).toBeUndefined();
  });

  for (const ours of [false, true]) {
    it(ours ? 'closes only the bot quantity and leaves manual orders' : 'leaves manual trades untouched without a bot position', async () => {
      const t = await setup();
      if (ours) await t.signal();
      await t.manual(2);
      const limit = await t.manual(1, 'LIMIT');
      const stop = await t.ex.routes[stopRoute]({
        side: 'SELL', positionSide: 'LONG', type: 'STOP_MARKET', quantity: 2, triggerPrice: 85,
      }, { method: 'POST', market: 'FUTURES' });
      expect((await t.signal('close')).status).toBe(ours ? 'success' : 'error');
      expect(t.ex.pos().positionAmt).toBe(2);
      expect(t.ex.live()).toEqual([limit]);
      expect(t.ex.liveAlgos()).toEqual([stop]);
      expect((await t.pos())?.status).toBe(ours ? 'CLOSED' : undefined);
    });
  }

  it('records net profit at the first target only once despite duplicate messages', async () => {
    const t = await setup();
    await t.signal();
    const msg = t.ex.fill(t.ex.live()[0]);
    await t.stream(msg);
    const first = await t.pos();
    expect(first.status).toBe('OPEN');
    expect(t.ex.pos().positionAmt).toBe(5);
    await t.checkPnl();
    await t.stream(msg);
    await t.stream(msg);
    // Only the record update time may change.
    expect(await t.pos()).toEqual({ ...first, updated_at: expect.any(Date) });
    expect((await t.events()).filter(e => e === 'TP_FILLED')).toHaveLength(1);
  });

  it('closes in profit at the second target and cancels the stop', async () => {
    const t = await setup();
    await t.signal();
    for (const order of t.ex.live()) await t.stream(t.ex.fill(order));
    expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'TAKE_PROFIT' });
    expect(t.ex.algos[0].algoStatus).toBe('CANCELED');
    expect(t.ex.liveAlgos()).toEqual([]);
    await t.checkPnl();
  });

  it('deducts all fees when stopped out after the first target', async () => {
    const t = await setup();
    await t.signal();
    await t.stream(t.ex.fill(t.ex.live()[0]));
    await t.stream(t.ex.trigger(t.ex.liveAlgos()[0]));
    expect(t.ex.pos().positionAmt).toBe(0);
    expect((await t.pos()).status).toBe('CLOSED');
    await t.checkPnl();
  });

  it('protects the filled quantity when a partially filled limit entry is canceled', async () => {
    const t = await setup(LIMIT);
    await t.signal();
    const entry = t.ex.live()[0];
    await t.stream(t.ex.fill(entry, 4));
    await t.ex.routes['DELETE /fapi/v1/order'](entry, { method: 'DELETE', market: 'FUTURES' });
    await t.sync();
    await t.protectedPosition(4, 99);
  });

  it('protects a missed limit entry in one sync', async () => {
    const t = await setup(LIMIT);
    await t.signal();
    t.ex.fill(t.ex.live()[0]);
    await t.sync();
    await t.protectedPosition(10, 99);
  });

  it.each(['TP', 'SL'])('processes a missed %s fill in one sync', async kind => {
    const t = await setup();
    await t.signal();
    if (kind === 'TP') t.ex.fill(t.ex.live()[0]);
    else t.ex.trigger(t.ex.liveAlgos()[0]);
    const state = await t.sync();
    expect(state.held).toBe(kind === 'TP' ? 5 : 0);
    expect((await t.pos()).status).toBe(kind === 'TP' ? 'OPEN' : 'CLOSED');
    expect(await t.events()).toContain(kind + '_FILLED');
    await t.checkPnl();
  });

  it('records manual close price and net profit and removes the stop', async () => {
    const t = await setup();
    await t.signal();
    const order = await t.manual(-10, 'LIMIT', 108);
    await t.stream(t.ex.fill(order));
    expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'MANUAL_CLOSE', avg_close_price: 108 });
    expect(t.ex.liveAlgos()).toEqual([]);
    await t.checkPnl();
  });

  it('sells only the remainder after a manual reduction', async () => {
    const t = await setup();
    await t.signal();
    await t.manual(-3);
    expect(await t.sync()).toMatchObject({ open: true, held: 7 });
    expect((await t.pos()).status).toBe('OPEN');
    await t.signal('close');
    expect(+t.ex.trades.at(-1).qty).toBe(7);
    expect(t.ex.pos().positionAmt).toBe(0);
    expect((await t.pos()).status).toBe('CLOSED');
  });

  for (const rejected of [false, true]) {
    it(rejected ? 'keeps the old stop if breakeven is rejected' : 'moves the stop to entry at the first target and keeps the second target', async () => {
      const t = await setup({ slx: { trailingBreakeven: 1 } });
      await t.signal();
      const [first, second] = t.ex.live();
      const [old] = t.ex.liveAlgos();
      t.ex.price = 105;
      if (rejected) t.reject(stopRoute);
      await t.stream(t.ex.fill(first));
      expect(t.ex.live()).toEqual([second]);
      expect(old.algoStatus).toBe(rejected ? 'NEW' : 'CANCELED');
      expect(t.ex.liveAlgos().map(a => [+a.triggerPrice, +a.quantity])).toEqual(rejected ? [[96, 10]] : [[100, 5]]);
      expect((await t.events()).includes('BREAKEVEN_TRIGGERED')).toBe(!rejected);
    });
  }

  it('records and reports stop rejection', async () => {
    const t = await setup();
    const notify = vi.spyOn(t.common.notifier, 'protectionFailed');
    t.reject(stopRoute);
    await t.signal();
    expect(t.ex.liveAlgos()).toEqual([]);
    expect(await t.events()).toContain('PROTECTION_FAILED');
    expect(notify).toHaveBeenCalledWith((await t.pos()).id, 'SL', expect.any(String));
  });

  it('closes at market if the stop level has been crossed', async () => {
    const t = await setup();
    t.reject(stopRoute, -2021);
    await t.signal();
    expect(t.ex.orders.at(-1)).toMatchObject({ type: 'MARKET', side: 'SELL', status: 'FILLED' });
    expect(t.ex.pos().positionAmt).toBe(0);
    expect((await t.pos()).status).toBe('CLOSED');
  });

  it.each([true, false])('never repeats an entry after losing the response (filled: %s)', async filled => {
    const t = await setup();
    const route = 'POST /fapi/v1/order';
    const post = t.ex.routes[route];
    t.ex.routes[route] = async (p, ctx) => {
      t.ex.routes[route] = post;
      if (filled) await post(p, ctx);
      throw new OrderUnknownError(SYMBOL, p.newClientOrderId);
    };
    expect(await t.signal()).toMatchObject({ unknown: true });
    expect((await t.pos()).status).toBe('OPEN');
    await t.sync();
    expect(t.ex.orders.filter(o => o.side === 'BUY')).toHaveLength(filled ? 1 : 0);
    if (filled) await t.protectedPosition(10);
    else expect((await t.pos()).status).toBe('OPEN');
  });

  it('updates the average and all protection after DCA', async () => {
    const t = await setup({ dca: { enabled: true, amount: '960' } });
    await t.signal();
    t.ex.price = 96;
    await t.signal();
    await t.protectedPosition(20, 98);
  });

  it('closes the record on the next sync if the stop cannot be canceled', async () => {
    const t = await setup();
    await t.signal();
    const restore = t.reject('DELETE /fapi/v1/algoOrder');
    await t.signal('close');
    expect(t.ex.pos().positionAmt).toBe(0);
    expect(t.ex.liveAlgos()).toHaveLength(1);
    expect((await t.pos()).status).toBe('OPEN');
    restore();
    await t.sync();
    expect(t.ex.liveAlgos()).toEqual([]);
    expect((await t.pos()).status).toBe('CLOSED');
  });

  it('rejects a second bot on the same key and side', async () => {
    const t = await setup({ dca: { enabled: true } });
    await t.signal();
    const other = await createBot(client.db, {
      user_id: 'u', name: 'ikinci', api_key_id: t.key.id, market_type: 'FUTURES', config: t.cfg,
    });
    await expect(t.signal('open', other)).rejects.toThrow(/position/);
    expect(await findPositions(client.db)).toHaveLength(1);
    await t.protectedPosition(10);
  });

  async function timed(kind: 'open' | 'close' | 'fallback') {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = await setup(kind === 'close'
      ? { close: { enabled: true, timeout: 1 } }
      : { open: { ...LIMIT.open, timeout: 1, timeoutFallback: kind === 'fallback' ? 'market' : 'cancel' } });
    await t.signal();
    const limit = await t.manual(1, 'LIMIT');
    vi.setSystemTime(Date.now() + 120_000);
    return { ...t, limit };
  }

  it('cancels an expired unfilled entry and keeps the manual limit', async () => {
    const t = await timed('open');
    await t.timeouts();
    expect(t.ex.orders[0].status).toBe('CANCELED');
    expect(t.ex.live()).toEqual([t.limit]);
    expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'TIMEOUT' });
  });

  it('enters at market once with the remaining budget on timeout', async () => {
    const t = await timed('fallback');
    t.ex.fill(t.ex.orders[0], 4);
    t.ex.price = 99;
    expect(await t.timeouts()).toBe(1);
    const before = structuredClone([t.ex.orders, t.ex.algos]);
    expect(await t.timeouts()).toBe(0);
    expect([t.ex.orders, t.ex.algos]).toEqual(before);
    expect(t.ex.orders.filter(o => o.type === 'MARKET').map(o => +o.executedQty)).toEqual([6]);
    expect(t.ex.live()).toContainEqual(t.limit);
    expect(t.ex.live().filter(o => o.side === 'SELL').map(o => +o.origQty)).toEqual([5, 5]);
    expect(t.ex.liveAlgos().map(a => +a.quantity)).toEqual([10]);
    expect(await t.pos()).toMatchObject({ status: 'OPEN', total_quantity: 10 });
  });

  it('closes the position on close timeout and keeps the manual limit', async () => {
    const t = await timed('close');
    await t.timeouts();
    expect(t.ex.pos().positionAmt).toBe(0);
    expect(t.ex.live()).toEqual([t.limit]);
    expect(t.ex.liveAlgos()).toEqual([]);
    expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'TIMEOUT_CLOSE' });
  });

  it('profits at lower targets on a short position with the stop above', async () => {
    const t = await setup({}, true, 'SELL');
    await t.signal();
    expect(t.ex.live().map(o => +o.price)).toEqual([95, 90]);
    expect(t.ex.liveAlgos().map(a => +a.triggerPrice)).toEqual([104]);
    await t.stream(t.ex.fill(t.ex.live()[0]));
    expect(t.ex.pos('SHORT').positionAmt).toBe(-5);
    expect((await t.pos()).realized_pnl).toBeGreaterThan(0);
    await t.checkPnl();
  });

  describe('audit findings', () => {
    const wrap = (t: any, route: string, before: (p: any) => void) => {
      const original = t.ex.routes[route];
      t.ex.routes[route] = (p: any, c: any) => {
        before(p);
        return original(p, c);
      };
    };

    it('leaves the opposite user position open on timeout in one-way mode', async () => {
      const t = await setup({ open: { ...LIMIT.open, timeout: '1', timeoutFallback: 'market' } }, false);
      await t.signal();
      await t.manual(-2);
      await updatePosition(client.db, (await t.pos()).id, { opened_at: new Date(Date.now() - 300_000) } as any);
      await t.timeouts();
      expect(t.ex.pos().positionAmt).toBe(-2);
      expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'TIMEOUT' });
    });

    it('reduces stop quantity to the remainder after TP fills and leaves later manual additions open', async () => {
      const t = await setup();
      await t.signal();
      await t.stream(t.ex.fill(t.ex.live()[0]));
      expect(t.ex.liveAlgos().map((a) => +a.quantity)).toEqual([5]);
      await t.manual(3);
      await t.stream(t.ex.trigger(t.ex.liveAlgos()[0]));
      expect(t.ex.pos().positionAmt).toBe(3);
      expect((await t.pos()).status).toBe('CLOSED');
    });

    it('avoids selling the user quantity if TP fills during close', async () => {
      const t = await setup();
      await t.signal();
      await t.manual(5);
      let done = false;
      wrap(t, 'DELETE /fapi/v1/order', () => {
        if (!done) t.ex.fill(t.ex.live()[0]);
        done = true;
      });
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.pos().positionAmt).toBe(5);
    });

    it('keeps track of a pending entry that fills during close', async () => {
      const t = await setup({
        open: { enabled: true, mode: 'scaled', amount: '1000', scaled: { orders: [{ ofs: 1, piece: 50 }, { ofs: 2, piece: 50 }] } },
      });
      await t.signal();
      await t.stream(t.ex.fill(t.ex.live()[0]));
      const second = t.ex.live().find((o) => o.side === 'BUY');
      const msg = t.ex.trigger(t.ex.liveAlgos()[0]);
      let done = false;
      wrap(t, 'DELETE /fapi/v1/order', () => {
        if (!done) t.ex.fill(second);
        done = true;
      });
      await t.stream(msg);
      expect((await t.pos()).status).toBe('OPEN');
      expect(t.ex.liveAlgos().reduce((n, a) => n + +a.quantity, 0)).toBeCloseTo(t.ex.pos().positionAmt, 6);
    });

    it('queries the order directly and protects the position if the fill never appears in the list', async () => {
      const t = await setup();
      t.ex.routes['GET /fapi/v1/allOrders'] = () => [];
      await t.signal();
      await t.protectedPosition(10);
    });

    it('keeps pending entries open and processes filled TP orders older than 7 days', async () => {
      const age = async (t: any) => {
        for (const o of t.ex.orders) o.time -= 8 * 86_400_000;
        await updatePosition(client.db, (await t.pos()).id, { opened_at: new Date(Date.now() - 8 * 86_400_000 - 1000) } as any);
      };
      const t = await setup(LIMIT);
      await t.signal();
      // The tag includes the opening time. Refresh order IDs too to simulate an old position.
      await age(t);
      const pos = await t.pos();
      for (const o of t.ex.orders) o.clientOrderId = ownTag(pos) + o.clientOrderId.split('-')[2];
      await t.sync();
      expect((await t.pos()).status).toBe('OPEN');
      t.ex.fill(t.ex.live()[0]);
      await t.sync();
      expect(await t.pos()).toMatchObject({ status: 'OPEN', total_quantity: 10 });
      expect(t.ex.liveAlgos()).toHaveLength(1);
    });

    it('reports missing SL despite an active trailing stop and a previous TP error', async () => {
      const t = await setup({ slx: { enabled: true, trailingLag: '1', trailingProfit: '3' } });
      const failed = vi.spyOn(t.common.notifier, 'protectionFailed');
      const original = t.ex.routes['POST /fapi/v1/order'];
      t.ex.routes['POST /fapi/v1/order'] = (p: any, c: any) => {
        if (p.type === 'LIMIT') throw binanceErr(-1000, 'TP reddedildi');
        return original(p, c);
      };
      await t.signal();
      expect(failed.mock.calls.map((c) => c[1])).toEqual(['TP']);
      t.ex.liveAlgos().find((a) => a.orderType === 'STOP_MARKET').algoStatus = 'CANCELED';
      await t.sync();
      await t.sync();
      expect(failed.mock.calls.map((c) => c[1])).toEqual(['TP', 'SL']);
    });

    it('counts DCA amount toward the total budget limit', async () => {
      const t = await setup({
        open: { enabled: true, mode: 'market', amount: '100', maxPosSum: '300' },
        dca: { enabled: true, amount: '250' },
      });
      await t.signal();
      await expect(t.signal()).rejects.toThrow(/budget/);
      expect(t.ex.pos().positionAmt).toBe(1);
    });

    it('counts limit DCA toward the order count limit', async () => {
      const t = await setup({ dca: { enabled: true, amount: '100', orderType: 'limit', maxType: 'qty', maxValue: 1 } });
      await t.signal();
      await t.signal();
      await expect(t.signal()).rejects.toThrow(/order count/);
    });

    it('corrects an unreadable fee on the next sync', async () => {
      const t = await setup();
      const restore = t.reject('GET /fapi/v1/userTrades');
      await t.signal();
      restore();
      await t.sync();
      await t.checkPnl();
      expect((await t.events()).filter((e) => e === 'ENTRY_FILLED')).toHaveLength(1);
    });
  });

  describe('entry limits', () => {
    it('signal amount cannot exceed the bot amount', async () => {
      const t = await setup();
      await t.signal('open', t.bot, { amount: 100_000 });
      expect(t.ex.pos().positionAmt).toBe(10);
    });

    it('rejects a signal price far from the live price', async () => {
      const t = await setup();
      await expect(t.signal('open', t.bot, { price: 0.0001 })).rejects.toThrow(/live price/);
      expect(t.ex.orders).toHaveLength(0);
    });

    it('rejects a second signal when DCA is disabled', async () => {
      const t = await setup();
      await t.signal();
      await expect(t.signal()).rejects.toThrow(/DCA is not enabled/);
      expect(t.ex.pos().positionAmt).toBe(10);
    });

    it('caps DCA at the total budget and rejects it when exhausted', async () => {
      const t = await setup({ dca: { enabled: true, amount: '1000', maxType: 'sum', maxValue: '1500' } });
      await t.signal();
      await t.signal();
      expect(t.ex.pos().positionAmt).toBe(15);
      await expect(t.signal()).rejects.toThrow(/DCA budget/);
    });

    it.each([
      [{ maxLongQty: '1' }, /LONG position limit/],
      [{ maxPosQty: '1' }, /position limit/],
      [{ maxPosSum: '1050' }, /budget limit/],
    ])('open position limit %j', async (limit, message) => {
      const t = await setup({ open: { enabled: true, mode: 'market', amount: '1000', ...limit } });
      await createPosition(client.db, {
        user_id: 'u', signal_bot_id: t.bot.id, api_key_id: t.key.id, market_type: 'FUTURES', symbol: 'ETHUSDT',
        side: 'BUY', position_side: 'LONG', status: 'OPEN', total_amount_usd: 80, config_snapshot: t.cfg,
      } as any);
      await expect(t.signal()).rejects.toThrow(message);
      expect(t.ex.orders).toHaveLength(0);
    });

    it('marks the record FAILED if the exchange rejects the order', async () => {
      const t = await setup();
      t.reject('POST /fapi/v1/order', -2019);
      expect((await t.signal()).status).toBe('error');
      expect(await t.pos()).toMatchObject({ status: 'FAILED', close_reason: 'ERROR' });
      expect(await t.events()).toContain('BINANCE_ERROR');
    });
  });

  describe('timeout checks', () => {
    const expired = async (t: any) =>
      updatePosition(client.db, (await t.pos()).id, { opened_at: new Date(Date.now() - 300_000) } as any);

    it('waits for the previous run to finish before starting another', async () => {
      const t = await setup({ close: { enabled: true, timeout: '1' } });
      await t.signal();
      await expired(t);
      const checker = createTimeoutChecker(t.deps);
      const first = checker.runCheckTimeout();
      expect(await checker.runCheckTimeout()).toEqual({ skipped: true });
      expect(await first).toEqual({ processed: 1 });
      expect(t.ex.pos().positionAmt).toBe(0);
      expect(await checker.runCheckTimeout()).toEqual({ processed: 0 });
    });

    it('an error in one position does not stop another', async () => {
      const t = await setup({ close: { enabled: true, timeout: '1' } });
      const failing = await createPosition(client.db, {
        user_id: 'u', signal_bot_id: t.bot.id, api_key_id: t.key.id, market_type: 'FUTURES', symbol: 'ETHUSDT',
        side: 'BUY', position_side: 'LONG', status: 'OPEN', total_quantity: 1, avg_entry_price: 100,
        config_snapshot: t.cfg, opened_at: new Date(Date.now() - 300_000),
      } as any);
      await t.signal();
      const mine = (await findPositions(client.db)).find((p) => p.symbol === SYMBOL)!;
      await updatePosition(client.db, mine.id, { opened_at: new Date(Date.now() - 300_000) } as any);
      const original = t.ex.routes['GET /fapi/v1/allOrders'];
      t.ex.routes['GET /fapi/v1/allOrders'] = (p: any, c: any) => {
        if (p.symbol === 'ETHUSDT') throw binanceErr(-1000, 'geçici');
        return original(p, c);
      };
      await createTimeoutChecker(t.deps).runCheckTimeout();
      const status = async (id: number) => (await findPositions(client.db, { id }))[0].status;
      expect(await status(mine.id)).toBe('CLOSED');
      expect(await status(failing.id)).toBe('OPEN');
    });
  });

  describe('closing from the UI', () => {
    it('closes the full position without overselling on a simultaneous second request', async () => {
      const t = await setup();
      await t.signal();
      await t.manual(3);
      const id = (await t.pos()).id;
      const results = await Promise.allSettled([
        closePosition(t.deps, 'u', { signal_position_id: id }),
        closePosition(t.deps, 'u', { signal_position_id: id }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(t.ex.pos().positionAmt).toBe(3);
      expect(await t.pos()).toMatchObject({ status: 'CLOSED', close_reason: 'MANUAL_CLOSE' });
    });

    it.each([{ quantity_pct: 50 }, { close_type: 'LIMIT', limit_price: 120 }, { action: 'breakeven' }])(
      'unsupported request changes nothing: %j',
      async (body) => {
        const t = await setup();
        await t.signal();
        const res = await closePosition(t.deps, 'u', { signal_position_id: (await t.pos()).id, ...body });
        expect(res.success).toBe(false);
        await t.protectedPosition(10);
      },
    );
  });
});
