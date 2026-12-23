import { and, eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderUnknownError } from '../../src/core/binance/client.js';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { signalEventLog } from '../../src/core/db/schema.js';
import { createKey } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { listEvents } from '../../src/core/db/repos/events.js';
import { findPositions, updatePosition } from '../../src/core/db/repos/positions.js';
import { createStreamManager } from '../../src/core/streams/manager.js';
import { normalizeEvents } from '../../src/core/streams/normalize.js';
import { createCommon } from '../../src/core/trading/common.js';
import { createStreamEventHandler } from '../../src/core/trading/events/dispatch.js';
import { createSpotEngine } from '../../src/core/trading/spot.js';
import { createTimeoutChecker } from '../../src/core/trading/timeout.js';
import { createFakeBinance } from '../helpers/fakeBinance.js';
import { createSpotExchange } from '../helpers/spotExchange.js';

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

describe('spot: our orders, fees and missed fills', () => {
  let client: DbClient;
  beforeEach(() => {
    client = createDb(':memory:');
  });
  afterEach(() => client.close());

  async function setup(config: Record<string, any> = {}) {
    let clock = Date.now;
    const ex = createSpotExchange();
    const fake = createFakeBinance(ex.routes);
    const log = pino({ level: 'silent' });
    const deps = { db: client.db, binance: fake, log, now: () => new Date(clock()), sleep: async () => {} };
    const common = createCommon({ ...deps, exchangeInfo: createExchangeInfo(fake, log), box: fakeBox });
    const spot = createSpotEngine({ ...deps, common });
    const handler = createStreamEventHandler({ ...deps, common });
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
      tp: { enabled: true, orders: [{ ofs: '5', piece: '100' }] },
      sl: { enabled: true, ofs: '4' },
      ...config,
    };
    const bot = await createBot(client.db, {
      user_id: 'u',
      name: 'b',
      api_key_id: key.id,
      market_type: 'SPOT',
      config: cfg,
    });
    const creds = { id: key.id, apiKey: 'a', apiSecret: 'b', isTestnet: true };
    const signal = (actionType: 'open' | 'close') =>
      spot.processSpotSignal({
        bot,
        config: cfg,
        targetSymbol: SYMBOL,
        rawSide: 'BUY',
        targetSide: 'BUY',
        actionType,
        creds,
        api_key_id: key.id,
        price: 0,
        amount: null,
        botMarketType: 'SPOT',
      } as any);
    const stream = async (report: any) => {
      const [ev] = normalizeEvents(report, { accountId: key.id, market: 'SPOT', ignoreManual: true });
      return ev ? handler.handleStreamEvent(ev) : null;
    };
    const pos = async () => (await findPositions(client.db))[0];
    const unprotected = vi.fn();
    const warned = vi.spyOn(common.notifier, 'protectionFailed');
    warned.mockClear();
    const timeouts = createTimeoutChecker({ ...deps, common } as any);

    /** Simulate restart by connecting the stream, reconciling and processing events. */
    const makeManager = () =>
      createStreamManager({
        now: () => clock(),
        db: client.db,
        box: fakeBox,
        binance: fake,
        log,
        spotListenKeyLegacy: true,
        onUnprotected: unprotected,
        sink: { sendStreamEvent: (ev: any) => handler.handleStreamEvent(ev) } as any,
        createListenKey: async () => 'lk',
        keepAliveListenKey: async () => {},
        createWebSocket: () =>
          ({
            readyState: 1,
            terminate() {},
            removeAllListeners() {},
            on(event: string, fn: () => void) {
              if (event === 'open') setTimeout(fn, 0);
            },
          }) as any,
      });
    async function reconnect(): Promise<void> {
      const before = fake.calls.length;
      const manager = makeManager();
      await manager.syncKeys();
      await vi.waitFor(() =>
        expect(fake.calls.slice(before).some((c) => c.path === '/api/v3/allOrders')).toBe(true),
      );
      await new Promise((r) => setTimeout(r, 60));
      await manager.stopAll();
    }

    /** Periodic comparison after `min` minutes without disconnecting. */
    async function tick(min = 5): Promise<void> {
      clock = () => Date.now() + min * 60_000;
      const manager = makeManager();
      await manager.syncAllSpot();
      await new Promise((r) => setTimeout(r, 40));
      await manager.stopAll();
    }

    const manual = (o: any) =>
      ex.routes['POST /api/v3/order']({ symbol: SYMBOL, type: 'LIMIT', ...o }, {} as any);
    return { warned, timeouts, ex, signal, stream, pos, reconnect, tick, unprotected, manual };
  }

  it('closing leaves manual orders and user coins untouched', async () => {
    const t = await setup();
    t.ex.wallet.free = 50;
    t.manual({ side: 'SELL', quantity: '3', price: '150' });
    t.manual({ side: 'BUY', quantity: '2', price: '80' });
    await t.signal('open');
    expect((await t.signal('close')).status).toBe('success');
    expect(t.ex.live().map((o) => o.clientOrderId)).toEqual(['web_x', 'web_x']);
    expect(t.ex.wallet.free).toBeCloseTo(50, 6);
  });

  it('keeps record open if cancellation of an unfilled entry fails or it fills during cancellation', async () => {
    const t = await setup({ open: { ...LIMIT.open, timeout: '0.0001' } });
    await t.signal('open');
    const del = t.ex.routes['DELETE /api/v3/order'];
    t.ex.routes['DELETE /api/v3/order'] = () => {
      throw new Error('fetch failed');
    };
    await new Promise((r) => setTimeout(r, 20));
    await t.timeouts.runCheckTimeout();
    expect((await t.pos()).status).toBe('OPEN');
    t.ex.routes['DELETE /api/v3/order'] = del;
  });

  describe('simultaneous fills and incomplete sales', () => {
    const HALF = { open: { enabled: true, mode: 'scaled', amount: '1000', scaled: { orders: [{ ofs: '1', piece: '50' }, { ofs: '2', piece: '50' }] } } };
    const tp = (t: any) => t.ex.live().find((o: any) => o.type === 'LIMIT_MAKER');
    const types = async (id: number) => (await listEvents(client.db, id)).map((e) => e.event_type);

    it('avoids reselling a TP sale with a missing event on close', async () => {
      const t = await setup({ tp: { enabled: true, orders: TWO_TP } });
      t.ex.wallet.free = 50;
      await t.signal('open');
      t.ex.fill(tp(t)); // event lost
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.wallet.free).toBeCloseTo(50, 6);
      const p = await t.pos();
      expect(p.status).toBe('CLOSED');
      expect(await types(p.id)).toContain('TP_FILLED');
    });

    it('also sells a pending buy filled during close', async () => {
      const t = await setup(HALF);
      t.ex.wallet.free = 50;
      await t.signal('open');
      const [first, second] = t.ex.live();
      await t.stream(t.ex.fill(first));
      t.ex.fill(second, 2);
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.wallet.free).toBeCloseTo(50, 1);
      expect(t.ex.live()).toHaveLength(0);
      expect((await t.pos()).status).toBe('CLOSED');
    });

    /** Fill only `part` of the market sale. */
    const partial = (t: any, part: number, times = 99) => {
      const post = t.ex.routes['POST /api/v3/order'];
      t.ex.routes['POST /api/v3/order'] = (p: any, c: any) => {
        if (p.type !== 'MARKET' || p.side !== 'SELL' || times-- <= 0) return post(p, c);
        const done = post({ ...p, quantity: (Math.floor(Number(p.quantity) * part * 100) / 100).toFixed(2) }, c);
        return { ...done, status: 'EXPIRED', origQty: p.quantity };
      };
    };

    it('also sells the remainder of a partially filled market sale', async () => {
      const t = await setup();
      t.ex.wallet.free = 50;
      await t.signal('open');
      partial(t, 0.5, 1);
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.wallet.free).toBeCloseTo(50, 6);
      const p = await t.pos();
      expect(p.status).toBe('CLOSED');
      expect(p.realized_pnl).toBeCloseTo(9.99 * 100 * 0.999 - 1000, 2);
    });

    it('keeps position open on incomplete sale, records sold portion and closes remainder later', async () => {
      const t = await setup();
      t.ex.wallet.free = 50;
      await t.signal('open');
      const post = t.ex.routes['POST /api/v3/order'];
      partial(t, 0.5);
      expect((await t.signal('close')).status).toBe('error');
      expect((await t.pos()).status).toBe('OPEN');
      expect(t.warned).toHaveBeenCalled();
      t.ex.routes['POST /api/v3/order'] = post;
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.wallet.free).toBeCloseTo(50, 6);
      expect((await t.pos()).realized_pnl).toBeCloseTo(9.99 * 100 * 0.999 - 1000, 2);
    });

    it.each(['LIMIT_MAKER', 'STOP_LOSS_LIMIT'])('cancels pending buy on final %s fill and keeps record open if cancellation fails', async (type) => {
      const t = await setup(HALF);
      await t.signal('open');
      const [first, second] = t.ex.live();
      await t.stream(t.ex.fill(first));
      const report = t.ex.fill(t.ex.live().find((o) => o.type === type));
      const del = t.ex.routes['DELETE /api/v3/order'];
      t.ex.routes['DELETE /api/v3/order'] = () => {
        throw new Error('fetch failed');
      };
      await t.stream(report).catch(() => undefined);
      expect((await t.pos()).status).toBe('OPEN');
      t.ex.routes['DELETE /api/v3/order'] = del;
      await t.stream(report);
      expect((await t.pos()).status).toBe('CLOSED');
      expect(second.status).toBe('CANCELED');
    });

    it('keeps position open and protects a pending buy filled alongside final TP', async () => {
      const t = await setup(HALF);
      t.ex.wallet.free = 50;
      await t.signal('open');
      const [first, second] = t.ex.live();
      await t.stream(t.ex.fill(first));
      const report = t.ex.fill(tp(t));
      const buy = t.ex.fill(second, 2);
      await t.stream(report);
      expect((await t.pos()).status).toBe('OPEN');
      await t.stream(buy);
      expect(t.ex.live().map((o) => [o.side, o.origQty])).toEqual([['SELL', '2.00'], ['SELL', '2.00']]);
    });

    it('protects all holdings if an additional buy fills during a partial TP fill', async () => {
      const t = await setup({ dca: { enabled: true, orderType: 'limit', amount: '100' } });
      await t.signal('open');
      await t.signal('open');
      t.ex.fill(tp(t), 3);
      await t.stream(t.ex.fill(t.ex.live().find((o) => o.side === 'BUY')));
      const stop = t.ex.live().find((o) => o.type === 'STOP_LOSS_LIMIT');
      expect(Number(stop.origQty)).toBeGreaterThan(t.ex.wallet.free - 0.011);
    });

    it('sells the exact quantity on retry if recording a buy found during close failed', async () => {
      const t = await setup(HALF);
      t.ex.wallet.free = 50;
      await t.signal('open');
      const [first, second] = t.ex.live();
      await t.stream(t.ex.fill(first));
      t.ex.fill(second, 2);
      client.raw.exec(`create trigger red before insert on signal_event_log when new.event_type = 'ENTRY_FILLED' begin select raise(abort, 'dolu'); end`);
      expect((await t.signal('close')).status).toBe('error');
      client.raw.exec('drop trigger red');
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.wallet.free).toBeCloseTo(50, 1);
      expect(t.ex.wallet.free).toBeGreaterThanOrEqual(50 - 1e-9);
      expect((await t.pos()).status).toBe('CLOSED');
    });

    it('completes close even if fees for a TP filled during cancellation are unavailable', async () => {
      const t = await setup();
      t.ex.wallet.free = 50;
      await t.signal('open');
      const del = t.ex.routes['DELETE /api/v3/order'];
      t.ex.routes['DELETE /api/v3/order'] = (p, c) => {
        const o = tp(t);
        if (o) t.ex.fill(o, 3);
        return del(p, c);
      };
      t.ex.routes['GET /api/v3/myTrades'] = () => {
        throw new Error('fetch failed');
      };
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.wallet.free).toBeCloseTo(50, 6);
    });

    it('caps at wallet holdings even if open orders cannot be read during fill processing', async () => {
      const t = await setup(HALF);
      await t.signal('open');
      const [first, second] = t.ex.live();
      await t.stream(t.ex.fill(first));
      t.ex.wallet.free -= 3; // user sold manually
      const open = t.ex.routes['GET /api/v3/openOrders'];
      let failed = false;
      t.ex.routes['GET /api/v3/openOrders'] = (p, c) => {
        if (failed) return open(p, c);
        failed = true;
        throw new Error('fetch failed');
      };
      await t.stream(t.ex.fill(second));
      expect(failed).toBe(true);
      expect((await t.pos()).total_quantity).toBeCloseTo(t.ex.wallet.free, 6);
    });

    it('merges final TP tier below minimum value into previous tier', async () => {
      const t = await setup({
        open: { enabled: true, mode: 'market', amount: '400' },
        tp: { enabled: true, orders: [{ ofs: '5', piece: '99' }, { ofs: '10', piece: '1' }] },
      });
      await t.signal('open');
      expect(t.ex.live().map((o) => o.origQty)).toEqual(['3.99', '3.99']);
      expect(t.warned).not.toHaveBeenCalled();
    });

    it('averages only current holdings on an additional buy after TP1', async () => {
      const t = await setup({ tp: { enabled: true, orders: TWO_TP }, dca: { enabled: true, amount: '500' } });
      await t.signal('open');
      await t.stream(t.ex.fill(tp(t)));
      const held = t.ex.wallet.free;
      t.ex.price = 90;
      await t.signal('open');
      const added = t.ex.wallet.free - held;
      const p = await t.pos();
      expect(p.avg_entry_price).toBeCloseTo((held * 100 + added * 90) / (held + added), 1);
      expect(p.total_quantity).toBeCloseTo(9.99 + added, 4);
    });

    it('counts limit orders once toward additional buy limit', async () => {
      const t = await setup({ dca: { enabled: true, orderType: 'limit', amount: '100', maxType: 'qty', maxValue: '2' } });
      await t.signal('open');
      const buys = () => t.ex.live().filter((o) => o.side === 'BUY');
      expect((await t.signal('open')).status).toBe('success');
      await t.stream(t.ex.fill(buys()[0]));
      expect((await t.signal('open')).status).toBe('success');
      const res: any = await t.signal('open').catch((err) => ({ status: 'error', message: err.message }));
      expect(res.status).toBe('error');
      expect(buys()).toHaveLength(1);
    });

    it('skips additional buys while a filled TP awaits processing', async () => {
      const t = await setup({ dca: { enabled: true, amount: '100' } });
      await t.signal('open');
      const n = t.ex.orders.length;
      t.ex.fill(tp(t));
      const res: any = await t.signal('open').catch(() => ({ status: 'error' }));
      expect(res.status).toBe('error');
      expect(t.ex.orders).toHaveLength(n);
    });
  });

  it('manual sale leaves position unchanged', async () => {
    const t = await setup();
    t.ex.wallet.free = 50;
    await t.signal('open');
    const sale = t.manual({ side: 'SELL', quantity: '10', price: '105' });
    const res = await t.stream(t.ex.fill(t.ex.orders.find((o) => o.orderId === sale.orderId)));
    expect(res.status).toBe('ignored');
    expect((await t.pos()).status).toBe('OPEN');
    expect(t.ex.live()).toHaveLength(2);
  });

  it('deducts fees from PnL to match actual result', async () => {
    const t = await setup();
    await t.signal('open'); // 10 SOL @100, fee 0.01 SOL = 1 USDT
    expect((await t.pos()).realized_pnl).toBeCloseTo(-1, 4);
    t.ex.price = 102;
    await t.signal('close');
    const p = await t.pos();
    expect(p.status).toBe('CLOSED');
    expect(p.realized_pnl).toBeCloseTo(9.99 * 102 * 0.999 - 1000, 3);
  });

  it('closes position on TP fill even with dust left', async () => {
    const t = await setup({ open: { enabled: true, mode: 'market', amount: '50' } });
    await t.signal('open'); // 0.5 bought, 0.4995 left, TP 0.49
    await t.stream(t.ex.fill(t.ex.live().find((o) => o.type === 'LIMIT_MAKER')));
    const p = await t.pos();
    expect([p.status, p.close_reason]).toEqual(['CLOSED', 'TAKE_PROFIT']);
  });

  it('scaled SL: first tier fill preserves protection for the other tier', async () => {
    const t = await setup({ tp: { enabled: true, orders: TWO_TP } });
    await t.signal('open');
    const [sl1, sl2] = t.ex.live().filter((o) => o.type === 'STOP_LOSS_LIMIT');
    await t.stream(t.ex.fill(sl1));
    expect((await t.pos()).status).toBe('OPEN');
    expect(t.ex.live()).toContain(sl2);
    await t.stream(t.ex.fill(sl2));
    const p = await t.pos();
    expect([p.status, p.close_reason]).toEqual(['CLOSED', 'STOP_LOSS']);
    expect(p.realized_pnl).toBeCloseTo(9.99 * 95.52 * 0.999 - 1000, 2);
  });

  it('sells only the remainder on close after TP1', async () => {
    const t = await setup({ tp: { enabled: true, orders: TWO_TP } });
    t.ex.wallet.free = 50;
    await t.signal('open');
    await t.stream(t.ex.fill(t.ex.live().find((o) => o.type === 'LIMIT_MAKER')));
    await t.signal('close');
    expect((await t.pos()).status).toBe('CLOSED');
    expect(t.ex.wallet.free).toBeCloseTo(50, 6);
  });

  it('spares user coins if TP just filled at close', async () => {
    const t = await setup();
    t.ex.wallet.free = 50;
    await t.signal('open');
    const list = t.ex.routes['GET /api/v3/openOrders'];
    t.ex.routes['GET /api/v3/openOrders'] = (p, c) => {
      const before = list(p, c);
      t.ex.fill(t.ex.live().find((o) => o.type === 'LIMIT_MAKER')); // filled just after reading the list
      return before;
    };
    expect((await t.signal('close')).status).toBe('success');
    expect(t.ex.wallet.free).toBeCloseTo(50, 6);
    expect((await t.pos()).realized_pnl).toBeCloseTo(9.99 * 105 * 0.999 - 1000, 2);
  });

  it('processes offline TP fill once at startup', async () => {
    const t = await setup();
    await t.signal('open');
    const report = t.ex.fill(t.ex.live().find((o) => o.type === 'LIMIT_MAKER'));
    await t.reconnect();
    const p = await t.pos();
    expect([p.status, p.close_reason]).toEqual(['CLOSED', 'TAKE_PROFIT']);
    expect(p.realized_pnl).toBeCloseTo(9.99 * 105 * 0.999 - 1000, 2);
    expect((await t.stream(report)).status).toBe('ignored'); // late live event
    const tps = (await listEvents(client.db, p.id)).filter((e) => e.event_type === 'TP_FILLED');
    expect(tps).toHaveLength(1);
  });

  it('places TP/SL at startup for limit buy filled offline', async () => {
    const t = await setup(LIMIT);
    await t.signal('open');
    t.ex.fill(t.ex.live()[0], 4);
    t.ex.fill(t.ex.live()[0]);
    await t.reconnect();
    const p = await t.pos();
    expect(p.total_quantity).toBeCloseTo(9.99, 6);
    expect(p.avg_entry_price).toBeCloseTo(99, 6);
    expect(t.ex.live().map((o) => [o.type, o.origQty])).toEqual([
      ['STOP_LOSS_LIMIT', '9.99'],
      ['LIMIT_MAKER', '9.99'],
    ]);
  });

  it('avoids double counting incremental buy fills', async () => {
    const t = await setup(LIMIT);
    t.ex.wallet.free = 50;
    await t.signal('open');
    const order = t.ex.live()[0];
    await t.stream(t.ex.fill(order, 4));
    const last = t.ex.fill(order);
    await t.stream(last);
    expect((await t.stream(last)).status).toBe('skipped');
    expect((await t.pos()).total_quantity).toBeCloseTo(9.99, 6);
    expect(t.ex.live().map((o) => o.origQty)).toEqual(['9.99', '9.99']);
  });

  it('preserves pending buy tier when another fills', async () => {
    const orders = [
      { ofs: '1', piece: '50' },
      { ofs: '2', piece: '50' },
    ];
    const t = await setup({ open: { enabled: true, mode: 'scaled', amount: '1000', scaled: { orders } } });
    await t.signal('open');
    const [first, second] = t.ex.live();
    await t.stream(t.ex.fill(first));
    expect(t.ex.live()).toContain(second);
    await t.stream(t.ex.fill(second));
    const [q1, q2] = [Number(first.origQty), Number(second.origQty)];
    expect((await t.pos()).avg_entry_price).toBeCloseTo((q1 * 99 + q2 * 98) / (q1 + q2), 4);
    expect(t.ex.live()).toHaveLength(2);
  });

  it('reports missing exchange TP/SL at startup', async () => {
    const t = await setup();
    await t.signal('open');
    for (const o of t.ex.live()) o.status = 'CANCELED';
    await t.reconnect();
    expect(t.unprotected).toHaveBeenCalledOnce();
  });

  it('reports an unprotected tier or TP alone but stays silent when both are in place', async () => {
    const t = await setup({ tp: { enabled: true, orders: TWO_TP } });
    await t.signal('open');
    await t.reconnect();
    expect(t.unprotected).not.toHaveBeenCalled();
    t.ex.live().find((o) => o.type === 'STOP_LOSS_LIMIT').status = 'CANCELED';
    await t.reconnect();
    expect(t.unprotected).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown buy open and protects it once fill appears', async () => {
    const t = await setup();
    const post = t.ex.routes['POST /api/v3/order'];
    t.ex.routes['POST /api/v3/order'] = (p, c) => {
      post(p, c); // filled on exchange but response and query lost
      throw new OrderUnknownError(SYMBOL, 'x', false);
    };
    expect(await t.signal('open')).toMatchObject({ status: 'error', unknown: true });
    expect((await t.pos()).status).toBe('OPEN');
    t.ex.routes['POST /api/v3/order'] = post;
    await t.reconnect();
    expect((await t.pos()).total_quantity).toBeCloseTo(9.99, 6);
    expect(t.ex.live().map((o) => o.type)).toEqual(['STOP_LOSS_LIMIT', 'LIMIT_MAKER']);
  });

  describe('lost buy responses and missed buys', () => {
    it('treats a filling TP and a position with first tier sold as protected', async () => {
      const t = await setup({ tp: { enabled: true, orders: TWO_TP } });
      await t.signal('open');
      const [tp1, tp2] = t.ex.live().filter((o) => o.type === 'LIMIT_MAKER');
      await t.stream(t.ex.fill(tp1));
      t.ex.fill(tp2, 1);
      tp2.updateTime = Date.now() + 4 * 60_000; // compare at minute 5
      await t.tick();
      expect(t.unprotected).not.toHaveBeenCalled();
      await t.tick(15); // still incomplete, remainder has no stop
      expect(t.unprotected).toHaveBeenCalledOnce();
    });

    /** Order may reach exchange (`arrives`) or not. Response and queries are lost. */
    async function lost(arrives: boolean, config = {}) {
      const t = await setup(config);
      const post = t.ex.routes['POST /api/v3/order'];
      t.ex.routes['POST /api/v3/order'] = (p, c) => {
        if (arrives) post(p, c);
        throw new OrderUnknownError(SYMBOL, 'x', false);
      };
      expect((await t.signal('open')).status).toBe('error');
      t.ex.routes['POST /api/v3/order'] = post;
      expect((await t.pos()).status).toBe('OPEN');
      return t;
    }

    it('completes record and protects a previously unknown buy found filled', async () => {
      const t = await lost(true);
      await expect(t.signal('open')).rejects.toThrow(/already exists|not known yet/); // no second buy
      await t.tick(2);
      expect((await t.pos()).total_quantity).toBeCloseTo(9.99, 6);
      expect(t.ex.live().map((o) => o.type)).toEqual(['STOP_LOSS_LIMIT', 'LIMIT_MAKER']);
      await t.tick(8);
      expect(t.ex.orders.filter((o) => o.side === 'BUY')).toHaveLength(1);
      expect((await t.pos()).total_quantity).toBeCloseTo(9.99, 6);
    });

    it('blocks second buy after unknown outcome even with DCA enabled', async () => {
      const t = await lost(true, { dca: { enabled: true, orderType: 'market', amount: '500', maxType: 'qty', maxValue: '3' } });
      await expect(t.signal('open')).rejects.toThrow('not known yet');
      expect(t.ex.orders.filter((o) => o.side === 'BUY')).toHaveLength(1);
    });

    it('blocks third buy after lost DCA response on open position and adds fill later', async () => {
      const t = await setup({ dca: { enabled: true, orderType: 'market', amount: '500', maxType: 'qty', maxValue: '3' } });
      await t.signal('open');
      const post = t.ex.routes['POST /api/v3/order'];
      t.ex.routes['POST /api/v3/order'] = (p, c) => {
        post(p, c);
        throw new OrderUnknownError(SYMBOL, 'x', false);
      };
      expect((await t.signal('open')).status).toBe('error');
      t.ex.routes['POST /api/v3/order'] = post;
      await expect(t.signal('open')).rejects.toThrow('not known yet');
      await t.tick(2);
      expect(t.ex.orders.filter((o) => o.side === 'BUY')).toHaveLength(2);
      expect((await t.pos()).total_quantity).toBeCloseTo(9.99 + 4.995, 2);
      await t.tick(3);
      expect(t.unprotected).not.toHaveBeenCalled();
    });

    it('keeps record open after pending entry cancellation when another tier fill was missed', async () => {
      const t = await setup(LIMIT);
      await t.signal('open');
      const first = t.ex.live()[0];
      const second = { ...first, orderId: first.orderId + 1 };
      t.ex.orders.push(second);
      t.ex.fill(second);
      first.status = 'CANCELED';
      await t.stream({
        e: 'executionReport', s: SYMBOL, S: 'BUY', o: 'LIMIT', x: 'CANCELED', X: 'CANCELED',
        i: first.orderId, c: 'x', C: first.clientOrderId, l: '0', L: '0', z: '0', Z: '0', n: '0', N: null,
      });
      expect((await t.pos()).status).toBe('OPEN');
      await t.tick();
      expect((await t.pos()).total_quantity).toBeGreaterThan(0);
    });

    it('deducts fees once for the missed portion after a partial fill', async () => {
      const t = await setup({ ...LIMIT, open: { ...LIMIT.open } });
      await t.signal('open');
      const buy = t.ex.live()[0];
      const total = Number(buy.origQty);
      await t.stream(t.ex.fill(buy, total / 2));
      t.ex.fill(buy);
      await t.tick();
      expect((await t.pos()).total_quantity).toBeCloseTo(total * 0.999, 4);
    });

    it('blocks closing record for a buy still invisible on exchange', async () => {
      const t = await lost(false);
      await t.signal('close').catch(() => {});
      expect((await t.pos()).status).toBe('OPEN');
    });

    it('avoids adding buy twice if quantity saved but fill record failed', async () => {
      const t = await setup();
      t.ex.wallet.free = 50;
      await t.signal('open');
      const { id, total_quantity } = await t.pos();
      await client.db.delete(signalEventLog).where(and(eq(signalEventLog.signal_position_id, id), eq(signalEventLog.event_type, 'ENTRY_FILLED')));
      await t.tick();
      expect((await t.pos()).total_quantity).toBe(total_quantity);
    });

    it('finds buy on next page of history exceeding 1000 orders', async () => {
      const t = await lost(true);
      const all = t.ex.routes['GET /api/v3/allOrders'];
      const other = Array.from({ length: 1000 }, (_, i) => ({ orderId: i + 1, side: 'BUY', status: 'CANCELED', clientOrderId: 'web_x' }));
      t.ex.routes['GET /api/v3/allOrders'] = (p, c) => (p.orderId ? all(p, c) : other);
      await t.tick(11);
      expect((await t.pos()).total_quantity).toBeCloseTo(9.99, 6);
    });

    it('avoids assuming buy absent on empty exchange history response', async () => {
      const t = await lost(true);
      const all = t.ex.routes['GET /api/v3/allOrders'];
      t.ex.routes['GET /api/v3/allOrders'] = () => ({});
      await t.tick(11);
      expect((await t.pos()).status).toBe('OPEN');
      t.ex.routes['GET /api/v3/allOrders'] = all;
      await t.tick(11);
      expect((await t.pos()).total_quantity).toBeCloseTo(9.99, 6);
    });

    it('closes record for limit buy canceled unfilled after lost response', async () => {
      const t = await lost(true, LIMIT);
      t.ex.live()[0].status = 'CANCELED';
      await t.tick(11);
      expect((await t.pos()).status).toBe('FAILED');
    });

    it('requires processing unknown buy before closing record to retain coin ownership', async () => {
      const t = await lost(true);
      await t.signal('close').catch(() => {});
      expect((await t.pos()).status).toBe('OPEN');
      await t.tick(2);
      expect((await t.signal('close')).status).toBe('success');
      expect(t.ex.wallet.free).toBeCloseTo(0, 6);
    });

    it('closes record only after 10 minutes for buy never received by exchange', async () => {
      const t = await lost(false);
      await t.tick(5);
      expect((await t.pos()).status).toBe('OPEN');
      await t.tick(11);
      expect((await t.pos()).status).toBe('FAILED');
    });
  });

  describe('breakeven', () => {
    const BE = { tp: { enabled: true, orders: TWO_TP }, slx: { enabled: true, trailingBreakeven: '3' } };
    const shape = (t: any) =>
      t.ex.live().map((o: any) => [o.type, Number(o.stopPrice ?? 0), Number(o.price), Number(o.origQty)]);
    const tpOf = (t: any, price: number) =>
      t.ex.live().find((o: any) => o.type.startsWith('LIMIT') && Number(o.price) === price);
    const eventsOf = async () => (await listEvents(client.db, 1)).map((e) => e.event_type);

    it('moves stop to entry on TP1 fill, keeps TP2 and closes position when it fills', async () => {
      const t = await setup(BE);
      t.ex.wallet.free = 50;
      t.manual({ side: 'SELL', quantity: '3', price: '150' });
      await t.signal('open');
      t.ex.price = 105;
      await t.stream(t.ex.fill(tpOf(t, 105)));
      expect(shape(t)).toEqual([
        ['LIMIT', 0, 150, 3],
        ['STOP_LOSS_LIMIT', 100, 99.5, 5],
        ['LIMIT_MAKER', 0, 110, 5],
      ]);
      expect(await eventsOf()).toContain('BREAKEVEN_TRIGGERED');
      await t.stream(t.ex.fill(tpOf(t, 110)));
      const p = await t.pos();
      expect([p.status, p.close_reason]).toEqual(['CLOSED', 'TAKE_PROFIT']);
      expect(t.ex.live()).toHaveLength(1);
      expect(t.ex.wallet.free).toBeCloseTo(50, 6);
    });

    it('protects both remaining tiers of three and closes remainder when stop at entry fills', async () => {
      const orders = [...[5, 10, 15].map((o, i) => ({ ofs: String(o), piece: i === 2 ? '34' : '33' }))];
      const t = await setup({ ...BE, tp: { enabled: true, orders } });
      await t.signal('open');
      t.ex.price = 105;
      await t.stream(t.ex.fill(tpOf(t, 105)));
      expect(shape(t).map((o: any) => o[2])).toEqual([99.5, 110, 99.5, 115]);
      for (const o of t.ex.live().filter((x) => x.type === 'STOP_LOSS_LIMIT')) {
        expect((await t.pos()).status).toBe('OPEN');
        await t.stream(t.ex.fill(o));
      }
      expect((await t.pos()).status).toBe('CLOSED');
      expect(t.ex.live()).toHaveLength(0);
    });

    it("adds stop at entry to remaining TP for bot without SL", async () => {
      const t = await setup({ ...BE, sl: { enabled: false } });
      await t.signal('open');
      t.ex.price = 105;
      await t.stream(t.ex.fill(tpOf(t, 105)));
      expect(shape(t).map((o: any) => [o[0], o[1]])).toEqual([['STOP_LOSS_LIMIT', 100], ['LIMIT_MAKER', 0]]);
    });

    it('restores old stop if price fell back below entry', async () => {
      const t = await setup(BE);
      await t.signal('open');
      const before = shape(t).slice(2);
      t.ex.price = 99;
      await t.stream(t.ex.fill(tpOf(t, 105)));
      expect(shape(t)).toEqual(before);
      expect(await eventsOf()).not.toContain('BREAKEVEN_TRIGGERED');
    });

    it('reports missing protection if no order can be placed', async () => {
      const t = await setup(BE);
      await t.signal('open');
      const report = t.ex.fill(tpOf(t, 105));
      const refuse = () => {
        throw new Error('maintenance');
      };
      t.ex.routes['POST /api/v3/order'] = refuse;
      t.ex.routes['POST /api/v3/order/oco'] = refuse;
      await t.stream(report);
      expect(await eventsOf()).toContain('PROTECTION_FAILED');
    });

    it('skips replacing TP2 filled during cancellation', async () => {
      const t = await setup(BE);
      t.ex.wallet.free = 50;
      await t.signal('open');
      const report = t.ex.fill(tpOf(t, 105));
      t.ex.price = 105;
      const list = t.ex.routes['GET /api/v3/openOrders'];
      let second: any;
      t.ex.routes['GET /api/v3/openOrders'] = (p, c) => {
        const before = list(p, c);
        const tp2 = tpOf(t, 110);
        if (tp2) second = t.ex.fill(tp2);
        return before;
      };
      await t.stream(report);
      expect(t.ex.live()).toHaveLength(0);
      await t.stream(second);
      expect((await t.pos()).status).toBe('CLOSED');
      expect(t.ex.wallet.free).toBeCloseTo(50, 6);
    });

    it('replaces only remainder if TP2 partially filled just before cancellation', async () => {
      const t = await setup(BE);
      t.ex.wallet.free = 50;
      await t.signal('open');
      const report = t.ex.fill(tpOf(t, 105));
      t.ex.price = 105;
      const del = t.ex.routes['DELETE /api/v3/order'];
      let once = true;
      t.ex.routes['DELETE /api/v3/order'] = (p, c) => {
        if (once) t.ex.fill(tpOf(t, 110), 2);
        once = false;
        return del(p, c);
      };
      await t.stream(report);
      expect(shape(t).map((o: any) => o[3])).toEqual([3, 3]);
    });
  });

  it('keeps old orders separate after database reset reuses position number', async () => {
    const t = await setup();
    await t.signal('open');
    const p = await t.pos();
    t.ex.fill(t.ex.live()[0]);
    await updatePosition(client.db, p.id, { opened_at: new Date(p.opened_at.getTime() + 60_000) } as any);
    await t.reconnect();
    expect((await t.pos()).status).toBe('OPEN');
  });
});
