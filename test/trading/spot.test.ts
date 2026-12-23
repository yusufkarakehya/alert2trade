import { ownTag } from '../../src/core/trading/ownOrders.js';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { createKey, type SecretBox } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { insertEvent, listEvents } from '../../src/core/db/repos/events.js';
import { createPosition, findPositions } from '../../src/core/db/repos/positions.js';
import { AppError } from '../../src/core/errors.js';
import { createCommon } from '../../src/core/trading/common.js';
import { createSpotEngine } from '../../src/core/trading/spot.js';
import type { ApiCreds, SignalCtx } from '../../src/core/trading/types.js';
import { resetTestDb } from '../helpers/db.js';
import {
  binanceErr,
  createFakeBinance,
  type FakeBinanceHandler,
} from '../helpers/fakeBinance.js';

const fakeBox: SecretBox = {
  seal(plain: string): Buffer {
    return Buffer.from([...plain].reverse().join(''), 'utf8');
  },
  open(buf: Buffer): string {
    return [...buf.toString('utf8')].reverse().join('');
  },
};

const NOW = new Date('2026-12-11T12:00:00Z');
const USER_ID = 'user-spot-test';

/** Matches the web/js/signals/signal-templates.js spot / grid template. */
function makeSpotConfig(overrides: Record<string, any> = {}): Record<string, any> {
  const { open, close, dca, tp, sl, grid, ...rest } = overrides;
  return {
    symbol: 'NEARUSDT',
    side: 'buy',
    positionSide: '',
    market_type: 'SPOT',
    open: {
      enabled: true,
      amountType: 'sumUsd',
      amount: '100',
      mode: 'market',
      orderType: 'limit',
      price: '2.0',
      timeoutMode: 'min',
      timeout: 0,
      maxPosQty: '5',
      maxPosSum: '',
      maxLongQty: '',
      scaled: {
        qty: 2,
        orders: [
          { ofs: '1.0', piece: '50.0' },
          { ofs: '2.5', piece: '50.0' },
        ],
      },
      ...(open ?? {}),
    },
    close: {
      enabled: false,
      action: 'close',
      timeout: 0,
      timeoutUnit: 'hour',
      ...(close ?? {}),
    },
    dca: {
      enabled: false,
      amountType: 'amount',
      amount: '50',
      orderType: 'market',
      maxType: 'none',
      maxValue: '',
      ...(dca ?? {}),
    },
    tp: {
      enabled: false,
      orders: [{ ofs: '5', piece: '100.0' }],
      ...(tp ?? {}),
    },
    sl: {
      enabled: false,
      ofsMode: 'pos',
      ofs: '4',
      orderType: 'stop-limit',
      ...(sl ?? {}),
    },
    ...(grid !== undefined ? { grid } : {}),
    ...rest,
  };
}

function defaultSpotRoutes(
  extra: Record<string, FakeBinanceHandler> = {},
): Record<string, FakeBinanceHandler> {
  let seq = 70000;
  let ocoSeq = 90000;
  return {
    'GET /api/v3/ticker/price': (p) => {
      if (p.symbol === 'NEARUSDT') return { symbol: 'NEARUSDT', price: '5.00' };
      if (p.symbol === 'ETHUSDT') return { symbol: 'ETHUSDT', price: '2000.00' };
      return { symbol: p.symbol, price: '100.00' };
    },
    'GET /api/v3/exchangeInfo': () => ({
      symbols: [
        {
          symbol: 'NEARUSDT',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.001' },
            { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1' },
            { filterType: 'NOTIONAL', minNotional: '5' },
          ],
        },
        {
          symbol: 'ETHUSDT',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
            { filterType: 'MIN_NOTIONAL', minNotional: '5' },
          ],
        },
        {
          symbol: 'SOLUSDT',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'NOTIONAL', minNotional: '5' },
          ],
        },
      ],
    }),
    'POST /api/v3/order': (p) => ({
      orderId: ++seq,
      symbol: p.symbol,
      side: p.side,
      type: p.type,
      status: p.type === 'MARKET' ? 'FILLED' : 'NEW',
      executedQty: p.type === 'MARKET' ? p.quantity : '0',
      cummulativeQuoteQty:
        p.type === 'MARKET' ? String(parseFloat(p.quantity) * 5.0) : '0',
      fills: [],
    }),
    'POST /api/v3/order/oco': (p) => ({
      orderListId: ++ocoSeq,
      symbol: p.symbol,
      listOrderStatus: 'EXECUTING',
    }),
    'GET /api/v3/openOrders': () => [],
    'GET /api/v3/allOrders': () => [],
    'GET /api/v3/myTrades': () => [],
    ...extra,
  };
}

describe('spot engine (4633)', () => {
  let client: DbClient;

  beforeAll(async () => {
    client = createDb(':memory:');
    await resetTestDb(client);
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await resetTestDb(client);
  });

  async function setup(
    configOverrides: Record<string, any> = {},
    routes: Record<string, FakeBinanceHandler> = {},
  ) {
    const keyRow = await createKey(client.db, fakeBox, {
      user_id: USER_ID,
      label: 'Test Spot Key',
      api_key: 'pub-spot-key',
      api_secret: 'sec-spot-key',
      is_testnet: true,
    });
    const config = makeSpotConfig(configOverrides);
    const bot = await createBot(client.db, {
      user_id: USER_ID,
      name: 'Spot Test Bot',
      api_key_id: keyRow.id,
      market_type: 'SPOT',
      config,
    });
    const creds: ApiCreds = {
      id: keyRow.id,
      apiKey: 'pub-spot-key',
      apiSecret: 'sec-spot-key',
      isTestnet: true,
    };

    const fake = createFakeBinance(defaultSpotRoutes(routes));
    const log = pino({ level: 'silent' });
    const sleep = vi.fn(async (_ms: number) => {});
    const common = createCommon({
      db: client.db,
      binance: fake,
      log,
      now: () => NOW,
      sleep,
      exchangeInfo: createExchangeInfo(fake, log),
      box: fakeBox,
    });
    const engine = createSpotEngine({
      db: client.db,
      binance: fake,
      log,
      now: () => NOW,
      sleep,
      common,
    });

    function makeCtx(partial: Partial<SignalCtx> = {}): SignalCtx {
      return {
        bot,
        config,
        targetSymbol: 'NEARUSDT',
        rawSide: 'BUY',
        targetSide: 'BUY',
        actionType: 'open',
        creds,
        api_key_id: keyRow.id,
        botMarketType: 'SPOT',
        price: null,
        amount: null,
        ...partial,
      };
    }

    return { keyRow, bot, config, creds, fake, common, engine, makeCtx };
  }

  it('spot scaled buy', async () => {
    const { bot, fake, engine, makeCtx } = await setup({
      open: {
        mode: 'scaled',
        amount: '1000',
        scaled: {
          qty: 2,
          orders: [
            { ofs: '1.0', piece: '50.0' },
            { ofs: '2.5', piece: '50.0' },
          ],
        },
      },
    });

    // SOLUSDT basePrice=100:
    // step1: price=99.00, budget=500 -> qty=500/99 = 5.0505 -> '5.05'
    // step2: price=97.50, budget=500 -> qty=500/97.5 = 5.1282 -> round down to '5.12'
    const res = await engine.processSpotSignal(
      makeCtx({ targetSymbol: 'SOLUSDT', price: 100 }),
    );
    expect(res).toEqual({ status: 'success', action: 'open', positionId: expect.any(Number) });

    expect(fake.calls.map((c) => `${c.market} ${c.method} ${c.path}`)).toEqual([
      'SPOT GET /api/v3/ticker/price',
      'SPOT GET /api/v3/exchangeInfo',
      'SPOT POST /api/v3/order',
      'SPOT POST /api/v3/order',
    ]);

    expect(fake.calls[2].params).toEqual({
      symbol: 'SOLUSDT',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '99.00',
      quantity: '5.05',
    });
    expect(fake.calls[3].params).toEqual({
      symbol: 'SOLUSDT',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '97.50',
      quantity: '5.12',
    });

    const positions = await findPositions(client.db, { signalBotId: bot.id });
    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({
      id: res.positionId,
      market_type: 'SPOT',
      symbol: 'SOLUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      total_amount_usd: 1000,
    });

    const events = await listEvents(client.db, res.positionId);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      source: 'WEBHOOK',
      event_type: 'ENTRY_SUBMITTED',
      order_id: '70001',
      price: 99,
      quantity: 5.05,
    });
    expect(events[1]).toMatchObject({
      source: 'WEBHOOK',
      event_type: 'ENTRY_SUBMITTED',
      order_id: '70002',
      price: 97.5,
      quantity: 5.12,
    });
  });

  it('spot limit buy', async () => {
    // 1. Standard limit buy (2% offset)
    const std = await setup({
      open: { mode: 'limit', amount: '98', price: '2.0' },
    });

    // basePrice = 5.00, offset %2 -> targetPrice = 4.900, qty = 98 / 4.9 = 20.0
    const res1 = await std.engine.processSpotSignal(std.makeCtx());
    expect(res1).toEqual({ status: 'success', action: 'open', positionId: expect.any(Number) });

    expect(std.fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v3/ticker/price',
      'GET /api/v3/exchangeInfo',
      'POST /api/v3/order',
    ]);
    expect(std.fake.calls[2].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '4.900',
      quantity: '20.0',
    });

    const stdEvents = await listEvents(client.db, res1.positionId);
    expect(stdEvents).toHaveLength(1);
    expect(stdEvents[0]).toMatchObject({
      source: 'WEBHOOK',
      event_type: 'ENTRY_SUBMITTED',
      price: 4.9,
      quantity: 20,
    });
    expect(stdEvents[0].message).toContain('[SPOT] Limit buy order submitted');

    // 2. Spot Grid limit buy (uses grid.buyPrice instead of offset)
    const gridSetup = await setup({
      grid: { enabled: true, mode: 'range', buyPrice: '4.8000', sellPrice: '5.2000' },
      open: { mode: 'limit', amount: '48', price: '2.0' },
    });

    // grid.buyPrice = 4.800 -> qty = 48 / 4.8 = 10.0
    const res2 = await gridSetup.engine.processSpotSignal(gridSetup.makeCtx({ price: 5.0 }));
    expect(res2.status).toBe('success');

    const gridOrder = gridSetup.fake.calls.find((c) => c.path === '/api/v3/order');
    expect(gridOrder?.params).toEqual({
      symbol: 'NEARUSDT',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '4.800',
      quantity: '10.0',
    });
  });

  it('spot market buy', async () => {
    const { bot, fake, engine, makeCtx } = await setup(
      {
        open: { mode: 'market', amount: '100' },
        tp: { enabled: false },
        sl: { enabled: false },
      },
      {
        'POST /api/v3/order': (p) => ({
          orderId: 71001,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: 'FILLED',
          executedQty: '20.0',
          cummulativeQuoteQty: '101.00', // actualEntryPrice = 5.05
          fills: [],
        }),
      },
    );

    const res = await engine.processSpotSignal(makeCtx());
    expect(res).toEqual({ status: 'success', action: 'open', positionId: expect.any(Number) });

    expect(fake.calls.map((c) => `${c.market} ${c.method} ${c.path}`)).toEqual([
      'SPOT GET /api/v3/ticker/price',
      'SPOT GET /api/v3/exchangeInfo',
      'SPOT POST /api/v3/order',
    ]);
    expect(fake.calls[2].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: '20.0',
    });

    const [pos] = await findPositions(client.db, { signalBotId: bot.id });
    expect(pos).toMatchObject({
      id: res.positionId,
      status: 'OPEN',
      market_type: 'SPOT',
      side: 'BUY',
      position_side: 'BOTH',
    });
    expect(pos.avg_entry_price).toBeCloseTo(5.05, 6);
    expect(pos.total_quantity).toBeCloseTo(20, 6);
    expect(pos.total_amount_usd).toBeCloseTo(101, 4);

    const events = await listEvents(client.db, res.positionId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: 'WEBHOOK',
      event_type: 'ENTRY_FILLED',
      order_id: '71001',
      price: 5.05,
      quantity: 20,
    });
  });

  it('spot tp+sl uses OCO', async () => {
    const { fake, engine, makeCtx } = await setup(
      {
        open: { mode: 'market', amount: '200' },
        tp: {
          enabled: true,
          orders: [
            { ofs: '5', piece: '50' },
            { ofs: '10', piece: '50' },
          ],
        },
        sl: { enabled: true, ofs: '4' },
      },
      {
        'POST /api/v3/order': (p) => ({
          orderId: 72001,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: 'FILLED',
          executedQty: '40.0',
          cummulativeQuoteQty: '200.0', // entry = 5.000
          fills: [],
        }),
      },
    );

    // entry = 5.000, qty = 40.0
    // SL: target = 5 * 0.96 = 4.800 -> stopPrice = '4.800', stopLimitPrice = 4.8 * 0.995 = 4.776 -> '4.776'
    // TP1: 5 * 1.05 = '5.250', qty = 20.0
    // TP2: 5 * 1.10 = '5.500', qty = 40.0 - 20.0 = 20.0
    const res = await engine.processSpotSignal(makeCtx({ price: 5.0 }));
    expect(res).toEqual({ status: 'success', action: 'open', positionId: expect.any(Number) });

    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v3/ticker/price',
      'GET /api/v3/exchangeInfo',
      'POST /api/v3/order',
      'POST /api/v3/order/oco',
      'POST /api/v3/order/oco',
    ]);

    expect(fake.calls[3].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      quantity: '20.0',
      price: '5.250',
      stopPrice: '4.800',
      stopLimitPrice: '4.776',
      stopLimitTimeInForce: 'GTC',
    });
    expect(fake.calls[4].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      quantity: '20.0',
      price: '5.500',
      stopPrice: '4.800',
      stopLimitPrice: '4.776',
      stopLimitTimeInForce: 'GTC',
    });

    const events = await listEvents(client.db, res.positionId);
    expect(events.map((e) => e.event_type)).toEqual([
      'ENTRY_FILLED',
      'OCO_PLACED',
      'OCO_PLACED',
    ]);
    expect(events[1]).toMatchObject({
      order_id: '90001',
      price: 5.25,
      quantity: 20,
    });
    expect(events[2]).toMatchObject({
      order_id: '90002',
      price: 5.5,
      quantity: 20,
    });
  });

  it('spot tp only places limit sell', async () => {
    // 1. Standard multi-level TP
    const std = await setup(
      {
        open: { mode: 'market', amount: '100' },
        tp: {
          enabled: true,
          orders: [
            { ofs: '4', piece: '60' },
            { ofs: '10', piece: '40' },
          ],
        },
        sl: { enabled: false },
      },
      {
        'POST /api/v3/order': (p) => ({
          orderId: p.type === 'MARKET' ? 73001 : 73002,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: p.type === 'MARKET' ? 'FILLED' : 'NEW',
          executedQty: p.type === 'MARKET' ? '20.0' : '0',
          cummulativeQuoteQty: p.type === 'MARKET' ? '100.0' : '0',
          fills: [],
        }),
      },
    );

    const res = await std.engine.processSpotSignal(std.makeCtx({ price: 5.0 }));
    expect(res.status).toBe('success');

    expect(std.fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v3/ticker/price',
      'GET /api/v3/exchangeInfo',
      'POST /api/v3/order',
      'POST /api/v3/order',
      'POST /api/v3/order',
    ]);
    // TP1: 5 * 1.04 = '5.200', qty = 12.0; TP2: 5 * 1.10 = '5.500', qty = 8.0
    expect(std.fake.calls[3].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '5.200',
      quantity: '12.0',
    });
    expect(std.fake.calls[4].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '5.500',
      quantity: '8.0',
    });

    const events = await listEvents(client.db, res.positionId);
    expect(events.map((e) => e.event_type)).toEqual(['ENTRY_FILLED', 'TP_PLACED', 'TP_PLACED']);

    // 2. Spot Grid range sell (grid.sellPrice)
    const gridRange = await setup({
      grid: { enabled: true, mode: 'range', sellPrice: '5.600' },
      open: { mode: 'market', amount: '50' },
      tp: { enabled: true, orders: [{ ofs: '2', piece: '100' }] },
      sl: { enabled: false },
    });
    const resRange = await gridRange.engine.processSpotSignal(gridRange.makeCtx({ price: 5.0 }));
    expect(resRange.status).toBe('success');
    const rangeOrders = gridRange.fake.calls.filter((c) => c.path === '/api/v3/order');
    expect(rangeOrders).toHaveLength(2);
    expect(rangeOrders[1].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '5.600',
      quantity: '10.0',
    });

    // 3. Spot Grid percentage sell (grid.targetProfitPct)
    const gridPct = await setup({
      grid: { enabled: true, mode: 'percent', targetProfitPct: '3.0' },
      open: { mode: 'market', amount: '50' },
      tp: { enabled: true, orders: [{ ofs: '2', piece: '100' }] },
      sl: { enabled: false },
    });
    const resPct = await gridPct.engine.processSpotSignal(gridPct.makeCtx({ price: 5.0 }));
    expect(resPct.status).toBe('success');
    const pctOrders = gridPct.fake.calls.filter((c) => c.path === '/api/v3/order');
    expect(pctOrders[1].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'LIMIT',
      timeInForce: 'GTC',
      price: '5.150', // 5.0 * 1.03
      quantity: '10.0',
    });
  });

  it('spot sl only places stop loss limit', async () => {
    const { fake, engine, makeCtx } = await setup(
      {
        open: { mode: 'market', amount: '100' },
        tp: { enabled: false },
        sl: { enabled: true, ofs: '5' },
      },
      {
        'POST /api/v3/order': (p) => ({
          orderId: p.type === 'MARKET' ? 74001 : 74002,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: p.type === 'MARKET' ? 'FILLED' : 'NEW',
          executedQty: p.type === 'MARKET' ? '20.0' : '0',
          cummulativeQuoteQty: p.type === 'MARKET' ? '100.0' : '0',
          fills: [],
        }),
      },
    );

    // entry = 5.000, SL ofs %5 -> slTarget = 4.750, slStop = '4.750', slLimit = 4.75 * 0.995 = 4.72625 -> '4.726'
    const res = await engine.processSpotSignal(makeCtx({ price: 5.0 }));
    expect(res).toEqual({ status: 'success', action: 'open', positionId: expect.any(Number) });

    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v3/ticker/price',
      'GET /api/v3/exchangeInfo',
      'POST /api/v3/order',
      'POST /api/v3/order',
    ]);

    expect(fake.calls[3].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'STOP_LOSS_LIMIT',
      timeInForce: 'GTC',
      stopPrice: '4.750',
      price: '4.726',
      quantity: '20.0',
    });

    const events = await listEvents(client.db, res.positionId);
    expect(events.map((e) => e.event_type)).toEqual(['ENTRY_FILLED', 'SL_PLACED']);
    expect(events[1]).toMatchObject({
      source: 'WEBHOOK',
      event_type: 'SL_PLACED',
      order_id: '74002',
      price: 4.75,
      quantity: 20,
    });
  });

  it('spot close cancels open orders and market sells', async () => {
    const { bot, keyRow, config, fake, engine, makeCtx } = await setup(
      { close: { enabled: true } },
      {
        'GET /api/v3/account': () => ({
          balances: [
            { asset: 'USDT', free: '500.00', locked: '0' },
            { asset: 'NEAR', free: '20.04', locked: '0' },
          ],
        }),
        'POST /api/v3/order': (p) => ({
          orderId: 75001,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: 'FILLED',
          executedQty: p.quantity,
          fills: [
            { price: '5.40', qty: '10.0' },
            { price: '5.60', qty: '10.0' },
          ], // weighted average = 5.50
        }),
      },
    );

    const openPos = await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: bot.id,
      api_key_id: keyRow.id,
      market_type: 'SPOT',
      symbol: 'NEARUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      avg_entry_price: 5.0,
      total_quantity: 20.0,
      total_amount_usd: 100.0,
      config_snapshot: config,
    });

    const res = await engine.processSpotSignal(
      makeCtx({ actionType: 'close', targetSymbol: 'NEARUSDT' }),
    );
    expect(res).toEqual({
      status: 'success',
      action: 'close',
      message: 'SPOT position closed successfully.',
    });

    // Exact call order from 4633: account -> exchangeInfo -> MARKET SELL -> openOrders cleanup
    expect(fake.calls.map((c) => `${c.market} ${c.method} ${c.path}`)).toEqual([
      'SPOT GET /api/v3/openOrders', // our open orders first
      'SPOT GET /api/v3/allOrders', // check for filled but unprocessed orders
      'SPOT GET /api/v3/account',
      'SPOT GET /api/v3/exchangeInfo',
      'SPOT POST /api/v3/order',
    ]);

    expect(fake.calls[0].params).toEqual({ symbol: 'NEARUSDT' });
    expect(fake.calls[4].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'MARKET',
      quantity: '20.0',
    });

    // PnL = (5.50 - 5.00) * 20 = +10.00 USDT; ROI = (10 / 100) * 100 = 10%
    const [closedPos] = await findPositions(client.db, { id: openPos.id });
    expect(closedPos.status).toBe('CLOSED');
    expect(closedPos.close_reason).toBe('WEBHOOK_CLOSE');
    expect(closedPos.avg_close_price).toBeCloseTo(5.5, 6);
    expect(closedPos.realized_pnl).toBeCloseTo(10, 4);
    expect(closedPos.realized_pnl_pct).toBeCloseTo(10, 4);
    expect(closedPos.closed_at).not.toBeNull();

    const events = await listEvents(client.db, openPos.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: 'WEBHOOK',
      event_type: 'MANUAL_CLOSE',
      order_id: '75001',
      price: 5.5,
      quantity: 20,
    });
    expect(events[0].message).toContain('10.0000 USDT (10.00%)');
  });

  it('spot open rejected when open and dca off', async () => {
    const { bot, keyRow, config, fake, engine, makeCtx } = await setup({
      open: { mode: 'market', amount: '100' },
      dca: { enabled: false },
    });

    await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: bot.id,
      api_key_id: keyRow.id,
      market_type: 'SPOT',
      symbol: 'NEARUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      total_amount_usd: 100,
      config_snapshot: config,
    });

    await expect(engine.processSpotSignal(makeCtx({ price: 5.0 }))).rejects.toThrowError(
      new AppError(
        'TRADE',
        'Trade rejected: An open SPOT position already exists for this symbol (NEARUSDT) and DCA is not enabled.',
        400,
      ),
    );
    expect(fake.calls.map((c) => c.path)).toEqual(['/api/v3/ticker/price']);
  });

  it('spot oco consolidates below minNotional and falls back to limit TP when SL notional < minNotional', async () => {
    // 1. Each level < 5 USDT but total >= 5 USDT -> combine into one OCO order
    const mergeSetup = await setup(
      {
        open: { mode: 'market', amount: '6' },
        tp: {
          enabled: true,
          orders: [
            { ofs: '5', piece: '50' },
            { ofs: '10', piece: '50' },
          ],
        },
        sl: { enabled: true, ofs: '5' },
      },
      {
        'POST /api/v3/order': (p) => ({
          orderId: 76001,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: 'FILLED',
          executedQty: '1.2',
          cummulativeQuoteQty: '6.0', // entry=5.0, SL limit=4.726 -> totalSl=5.67 >= 5, halfSl=2.84 < 5
          fills: [],
        }),
      },
    );

    const r1 = await mergeSetup.engine.processSpotSignal(mergeSetup.makeCtx({ price: 5.0 }));
    expect(r1.status).toBe('success');
    const ocoCalls = mergeSetup.fake.calls.filter((c) => c.path === '/api/v3/order/oco');
    expect(ocoCalls).toHaveLength(1);
    expect(ocoCalls[0].params).toMatchObject({
      symbol: 'NEARUSDT',
      side: 'SELL',
      quantity: '1.2',
      price: '5.250',
      stopPrice: '4.750',
      stopLimitPrice: '4.726',
    });

    // 2. Total SL notional < 5 USDT but total TP notional >= 5 USDT -> one LIMIT SELL instead of OCO
    const fallbackSetup = await setup(
      {
        open: { mode: 'market', amount: '5' },
        tp: { enabled: true, orders: [{ ofs: '10', piece: '100' }] },
        sl: { enabled: true, ofs: '10' },
      },
      {
        'POST /api/v3/order': (p) => ({
          orderId: 76101,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: p.type === 'MARKET' ? 'FILLED' : 'NEW',
          executedQty: p.type === 'MARKET' ? '1.0' : '0',
          cummulativeQuoteQty: p.type === 'MARKET' ? '5.0' : '0', // entry=5.0, SL=4.478 < 5, TP=5.5 >= 5
          fills: [],
        }),
      },
    );

    const r2 = await fallbackSetup.engine.processSpotSignal(fallbackSetup.makeCtx({ price: 5.0 }));
    expect(r2.status).toBe('success');
    expect(fallbackSetup.fake.calls.filter((c) => c.path === '/api/v3/order/oco')).toHaveLength(0);
    const fbOrders = fallbackSetup.fake.calls.filter((c) => c.path === '/api/v3/order');
    expect(fbOrders).toHaveLength(2);
    expect(fbOrders[1].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'LIMIT',
      timeInForce: 'GTC',
      quantity: '1.0',
      price: '5.500',
    });
  });

  it('spot dca trims budget, cancels old orders, averages position, and enforces limits', async () => {
    const { bot, keyRow, config, fake, engine, makeCtx } = await setup(
      {
        open: { mode: 'market', amount: '100' },
        dca: {
          enabled: true,
          amount: '150',
          orderType: 'market',
          maxType: 'sum',
          maxValue: '200',
        },
        tp: { enabled: false },
        sl: { enabled: false },
      },
      {
        'POST /api/v3/order': (p) => ({
          orderId: 77001,
          symbol: p.symbol,
          side: p.side,
          type: p.type,
          status: 'FILLED',
          executedQty: '25.0',
          cummulativeQuoteQty: '100.0', // entry=4.0
          fills: [],
        }),
      },
    );

    // Current position: 20 units @ 5.0 = 100 USD. DCA maxValue=200 -> trim 150 to 100 USD.
    const existing = await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: bot.id,
      api_key_id: keyRow.id,
      market_type: 'SPOT',
      symbol: 'NEARUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      avg_entry_price: 5.0,
      total_quantity: 20.0,
      total_amount_usd: 100.0,
      config_snapshot: config,
    });

    const res = await engine.processSpotSignal(makeCtx({ price: 4.0 }));
    expect(res).toEqual({ status: 'success', action: 'open', positionId: existing.id });

    // Checked for our old TP/SL (spotOwnership.test.ts tests cancellation)
    expect(
      fake.calls.some((c) => c.method === 'GET' && c.path === '/api/v3/openOrders'),
    ).toBe(true);
    // Trimmed budget 100 / live price 5.00 = 20.0 (quantity uses live price, not signal price)
    const buyCall = fake.calls.find((c) => c.path === '/api/v3/order');
    expect(buyCall?.params).toEqual({
      symbol: 'NEARUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: '20.0',
    });

    // New average: (100 + 100) / (20 + 25) = 200 / 45 = 4.4444...
    const [updated] = await findPositions(client.db, { id: existing.id });
    expect(updated.total_quantity).toBeCloseTo(45, 6);
    expect(updated.total_amount_usd).toBeCloseTo(200, 4);
    expect(updated.avg_entry_price).toBeCloseTo(200 / 45, 6);

    const events = await listEvents(client.db, existing.id);
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe('DCA_FILLED');

    // Limit reached (200 / 200) -> reject second DCA
    await expect(engine.processSpotSignal(makeCtx({ price: 4.0 }))).rejects.toThrowError(
      'DCA rejected: Maximum total DCA budget reached (200.00 / 200 USDT).',
    );
  });

  it('spot enforces maxPosQty, maxLongQty, maxPosSum and marks FAILED on order error', async () => {
    const { bot, keyRow, config, engine, makeCtx } = await setup({
      open: { mode: 'market', amount: '100', maxPosQty: '1', maxLongQty: '1', maxPosSum: '150' },
    });

    await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: bot.id,
      api_key_id: keyRow.id,
      market_type: 'SPOT',
      symbol: 'ETHUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      total_amount_usd: 100,
      config_snapshot: config,
    });

    await expect(
      engine.processSpotSignal(makeCtx({ targetSymbol: 'NEARUSDT', price: 5.0 })),
    ).rejects.toThrowError(
      'Trade rejected: Maximum active SPOT position limit reached (Current: 1, Limit: 1).',
    );

    // maxLongQty limit
    const longLimSetup = await setup({
      open: { mode: 'market', amount: '50', maxPosQty: '', maxLongQty: '1', maxPosSum: '' },
    });
    await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: longLimSetup.bot.id,
      api_key_id: longLimSetup.keyRow.id,
      market_type: 'SPOT',
      symbol: 'ETHUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      total_amount_usd: 50,
      config_snapshot: longLimSetup.config,
    });
    await expect(
      longLimSetup.engine.processSpotSignal(
        longLimSetup.makeCtx({ targetSymbol: 'NEARUSDT', price: 5.0 }),
      ),
    ).rejects.toThrowError(
      'Trade rejected: Maximum active SPOT (LONG) position limit reached (Current: 1, Limit: 1).',
    );

    // maxPosSum limit
    const sumLimSetup = await setup({
      open: { mode: 'market', amount: '100', maxPosQty: '', maxLongQty: '', maxPosSum: '150' },
    });
    await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: sumLimSetup.bot.id,
      api_key_id: sumLimSetup.keyRow.id,
      market_type: 'SPOT',
      symbol: 'ETHUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      total_amount_usd: 100,
      config_snapshot: sumLimSetup.config,
    });
    await expect(
      sumLimSetup.engine.processSpotSignal(
        sumLimSetup.makeCtx({ targetSymbol: 'NEARUSDT', price: 5.0 }),
      ),
    ).rejects.toThrowError(
      'Trade rejected: Exceeds maximum total SPOT budget limit (Current: 100.00 USDT, Added: 100 USDT, Limit: 150 USDT).',
    );

    // Order error -> FAILED + BINANCE_ERROR
    const errSetup = await setup(
      { open: { mode: 'market', amount: '100' } },
      {
        'POST /api/v3/order': () => {
          throw binanceErr(-2010, 'Account has insufficient balance', 400, '/api/v3/order');
        },
      },
    );
    const errRes = await errSetup.engine.processSpotSignal(errSetup.makeCtx({ price: 5.0 }));
    expect(errRes.status).toBe('error');
    expect(errRes.action).toBe('open');

    const [failedPos] = await findPositions(client.db, { signalBotId: errSetup.bot.id });
    expect(failedPos.status).toBe('FAILED');
    expect(failedPos.close_reason).toBe('ERROR');
    const errEvents = await listEvents(client.db, failedPos.id);
    expect(errEvents).toHaveLength(1);
    expect(errEvents[0].event_type).toBe('BINANCE_ERROR');

    // DCA qty limit test
    const qtySetup = await setup({
      open: { mode: 'market', amount: '100' },
      dca: { enabled: true, amount: '50', orderType: 'market', maxType: 'qty', maxValue: '1' },
    });
    const pos = await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: qtySetup.bot.id,
      api_key_id: qtySetup.keyRow.id,
      market_type: 'SPOT',
      symbol: 'NEARUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      total_amount_usd: 100,
      config_snapshot: qtySetup.config,
    });
    await insertEvent(client.db, {
      signal_position_id: pos.id,
      source: 'WEBHOOK',
      event_type: 'DCA_FILLED',
      message: 'Önceki DCA',
    });
    await expect(qtySetup.engine.processSpotSignal(qtySetup.makeCtx({ price: 5.0 }))).rejects.toThrowError(
      'DCA rejected: Maximum DCA order count reached (Current: 1, Limit: 1).',
    );
  });

  it('spot close sells only position qty, not the whole wallet balance', async () => {
    const { bot, keyRow, config, fake, engine, makeCtx } = await setup(
      { close: { enabled: true } },
      {
        'GET /api/v3/account': () => ({
          balances: [
            { asset: 'USDT', free: '500.00', locked: '0' },
            { asset: 'NEAR', free: '150.00', locked: '0' }, // 130 NEAR belongs to the user
          ],
        }),
        'POST /api/v3/order': (p) => ({
          orderId: 75002,
          status: 'FILLED',
          executedQty: p.quantity,
          fills: [{ price: '5.50', qty: String(p.quantity) }],
        }),
      },
    );
    await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: bot.id,
      api_key_id: keyRow.id,
      market_type: 'SPOT',
      symbol: 'NEARUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      avg_entry_price: 5.0,
      total_quantity: 20.0,
      total_amount_usd: 100.0,
      config_snapshot: config,
    });
    await engine.processSpotSignal(makeCtx({ actionType: 'close', targetSymbol: 'NEARUSDT' }));
    const sell = fake.calls.find((c) => c.method === 'POST' && c.path === '/api/v3/order');
    expect(sell?.params.quantity).toBe('20.0');
  });

  it('spot close without tracked position sells nothing', async () => {
    const { fake, engine, makeCtx } = await setup(
      { close: { enabled: true } },
      {
        'GET /api/v3/account': () => ({
          balances: [{ asset: 'NEAR', free: '150.00', locked: '0' }],
        }),
      },
    );
    await engine.processSpotSignal(makeCtx({ actionType: 'close', targetSymbol: 'NEARUSDT' }));
    expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/api/v3/order')).toBe(false);
  });

  const TP_SL = { tp: { enabled: true, orders: [{ ofs: '5', piece: '100' }] }, sl: { enabled: true, ofs: '4' } };

  it('sets TP/SL for the remaining quantity when fees are deducted in the purchased coin', async () => {
    const { fake, engine, makeCtx } = await setup(TP_SL, {
      'POST /api/v3/order': (p) => ({
        orderId: 1,
        status: 'FILLED',
        executedQty: p.quantity,
        cummulativeQuoteQty: String(Number(p.quantity) * 5),
        fills: [{ price: '5', qty: p.quantity, commission: '0.02', commissionAsset: 'NEAR' }],
      }),
    });
    const res = await engine.processSpotSignal(makeCtx());
    expect(fake.calls.find((c) => c.path === '/api/v3/order/oco')?.params.quantity).toBe('19.9'); // 20 - 0.02
    const [pos] = await findPositions(client.db, { id: res.positionId });
    expect(pos.total_quantity).toBe(19.98);
  });

  it('keeps the position open, records TP/SL rejection in history and sends a notification', async () => {
    const { common, engine, makeCtx } = await setup(TP_SL, {
      'POST /api/v3/order/oco': () => {
        throw binanceErr(-2010, 'Account has insufficient balance');
      },
    });
    const notify = vi.spyOn(common.notifier, 'protectionFailed');
    const res = await engine.processSpotSignal(makeCtx());
    expect(notify).toHaveBeenCalledWith(res.positionId, 'OCO', expect.stringContaining('-2010'));
    const events = await listEvents(client.db, res.positionId);
    expect(events.map((e) => e.event_type)).toContain('PROTECTION_FAILED');
    notify.mockRestore();
  });

  it('reports lost protection if the sale fails after TP/SL cancellation', async () => {
    let own: any[] = [];
    const { bot, keyRow, common, engine, makeCtx } = await setup({ close: { enabled: true } }, {
      'GET /api/v3/openOrders': () => own,
      'DELETE /api/v3/order': () => ({}),
      'GET /api/v3/account': () => ({ balances: [{ asset: 'NEAR', free: '10' }] }),
      'POST /api/v3/order': () => {
        throw binanceErr(-1013, 'Market is closed');
      },
    });
    const pos = await createPosition(client.db, {
      user_id: USER_ID, signal_bot_id: bot.id, api_key_id: keyRow.id, market_type: 'SPOT',
      symbol: 'NEARUSDT', side: 'BUY', total_quantity: 10, avg_entry_price: 5,
    });
    own = [{ orderId: 5, orderListId: -1, side: 'SELL', type: 'LIMIT', clientOrderId: `${ownTag(pos)}x` }];
    const notify = vi.spyOn(common.notifier, 'protectionFailed');
    const res = await engine.processSpotSignal(makeCtx({ actionType: 'close' }));
    expect(res.status).toBe('error');
    expect(notify).toHaveBeenCalledWith(pos.id, 'OCO', expect.stringContaining('the sell did not complete'));
    notify.mockRestore();
  });
});
