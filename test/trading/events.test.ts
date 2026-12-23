import { ownTag } from '../../src/core/trading/ownOrders.js';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { createKey, type SecretBox } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { listEvents } from '../../src/core/db/repos/events.js';
import { createPosition, findPositions } from '../../src/core/db/repos/positions.js';
import { createCommon } from '../../src/core/trading/common.js';
import { createStreamEventHandler } from '../../src/core/trading/events/dispatch.js';
import type { ApiCreds, StreamEvent } from '../../src/core/trading/types.js';
import { resetTestDb } from '../helpers/db.js';
import { createFakeBinance, type FakeBinanceHandler } from '../helpers/fakeBinance.js';

const fakeBox: SecretBox = {
  seal(plain: string): Buffer {
    return Buffer.from([...plain].reverse().join(''), 'utf8');
  },
  open(buf: Buffer): string {
    return [...buf.toString('utf8')].reverse().join('');
  },
};

const NOW = new Date('2026-12-11T12:00:00Z');
const USER_ID = 'user-events-test';

function makeFuturesConfig(overrides: Record<string, any> = {}): Record<string, any> {
  const { open, tp, sl, slx, ...rest } = overrides;
  return {
    symbol: '{{ticker}}',
    side: 'buy',
    isHedgeMode: true,
    positionSide: 'both',
    open: {
      enabled: true,
      mode: 'market',
      amount: '100',
      leverage: '10',
      isolated: true,
      ...(open ?? {}),
    },
    tp: {
      enabled: true,
      orders: [
        { ofs: '2', piece: '50' },
        { ofs: '4', piece: '50' },
      ],
      ...(tp ?? {}),
    },
    sl: {
      enabled: true,
      ofs: '3',
      orderType: 'stop-market',
      virtualMode: 'mp',
      ...(sl ?? {}),
    },
    slx: {
      enabled: false,
      trailingBreakeven: '',
      trailingProfit: '',
      trailingLag: '',
      trailingStep: '',
      trailingMode: 'mp',
      ...(slx ?? {}),
    },
    ...rest,
  };
}

function defaultRoutes(
  extra: Record<string, FakeBinanceHandler> = {},
): Record<string, FakeBinanceHandler> {
  let nextOrderId = 50000;
  let nextAlgoId = 80000;
  return {
    'GET /fapi/v1/exchangeInfo': () => ({
      symbols: [
        {
          symbol: 'BTCUSDT',
          status: 'TRADING',
          pricePrecision: 2,
          quantityPrecision: 3,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.10' },
            { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        },
        {
          symbol: 'ETHUSDT',
          status: 'TRADING',
          pricePrecision: 2,
          quantityPrecision: 3,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        },
      ],
    }),
    'GET /api/v3/exchangeInfo': () => ({
      symbols: [
        {
          symbol: 'SOLUSDT',
          status: 'TRADING',
          pricePrecision: 2,
          quantityPrecision: 2,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'NOTIONAL', minNotional: '5' },
          ],
        },
      ],
    }),
    'GET /fapi/v1/ticker/price': (p) => {
      if (p.symbol === 'BTCUSDT') return { symbol: 'BTCUSDT', price: '50000' };
      if (p.symbol === 'BNBUSDT') return { symbol: 'BNBUSDT', price: '600' };
      return { symbol: p.symbol, price: '100' };
    },
    'GET /api/v3/ticker/price': (p) => {
      if (p.symbol === 'SOLUSDT') return { symbol: 'SOLUSDT', price: '105' };
      return { symbol: p.symbol, price: '100' };
    },
    'POST /fapi/v1/order': (p) => ({
      orderId: ++nextOrderId,
      symbol: p.symbol,
      side: p.side,
      type: p.type,
      price: p.price,
      origQty: p.quantity,
      status: 'NEW',
    }),
    'POST /fapi/v1/algoOrder': (p) => ({
      algoId: ++nextAlgoId,
      symbol: p.symbol,
      side: p.side,
      type: p.type,
      algoStatus: 'NEW',
    }),
    'POST /api/v3/order': (p) => ({
      orderId: ++nextOrderId,
      symbol: p.symbol,
      side: p.side,
      type: p.type,
      status: 'NEW',
    }),
    'POST /api/v3/order/oco': (p) => ({
      orderListId: ++nextOrderId,
      symbol: p.symbol,
      listOrderStatus: 'EXECUTING',
    }),
    'GET /fapi/v1/openOrders': () => [],
    'DELETE /fapi/v1/order': (p) => ({ orderId: p.orderId, status: 'CANCELED' }),
    'DELETE /fapi/v1/batchOrders': () => [],
    'DELETE /fapi/v1/allOpenOrders': () => ({ code: 200 }),
    'GET /fapi/v1/openAlgoOrders': () => ({ orders: [] }),
    'DELETE /fapi/v1/algoOrder': (p) => ({ algoId: p.algoId, status: 'CANCELED' }),
    'DELETE /fapi/v1/algoOpenOrders': () => ({ code: 200 }),
    'GET /api/v3/openOrders': () => [],
    'DELETE /api/v3/openOrders': () => [],
    'DELETE /api/v3/order': (p) => ({ orderId: p.orderId, status: 'CANCELED' }),
    'GET /fapi/v1/userTrades': () => [],
    ...extra,
  };
}

describe('stream event handlers (4623 + 4637 + 4635 + 4636 + 4634)', () => {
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

  async function setup(options: {
    marketType?: 'FUTURES' | 'SPOT';
    config?: Record<string, any>;
    routes?: Record<string, FakeBinanceHandler>;
  } = {}) {
    const marketType = options.marketType ?? 'FUTURES';
    const config = options.config ?? makeFuturesConfig();

    const keyRow = await createKey(client.db, fakeBox, {
      user_id: USER_ID,
      label: 'Stream Test Key',
      api_key: 'pub-key',
      api_secret: 'sec-key',
      is_testnet: true,
    });
    const bot = await createBot(client.db, {
      user_id: USER_ID,
      name: `${marketType} Stream Bot`,
      api_key_id: keyRow.id,
      market_type: marketType,
      config,
    });
    const creds: ApiCreds = {
      id: keyRow.id,
      apiKey: 'pub-key',
      apiSecret: 'sec-key',
      isTestnet: true,
    };

    const fake = createFakeBinance(defaultRoutes(options.routes));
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

    const deps = {
      db: client.db,
      binance: fake,
      log,
      now: () => NOW,
      sleep,
      common,
    };
    const handler = createStreamEventHandler(deps);

    function makeEvent(partial: Partial<StreamEvent>): StreamEvent {
      return {
        source: 'binance_stream',
        accountId: keyRow.id,
        market: marketType,
        action: 'ENTRY_FILLED',
        symbol: marketType === 'FUTURES' ? 'BTCUSDT' : 'SOLUSDT',
        ...partial,
      };
    }

    return {
      keyRow,
      bot,
      config,
      creds,
      fake,
      sleep,
      common,
      deps,
      handler,
      makeEvent,
    };
  }

  it('spot entry filled with tp and sl places OCO orders', async () => {
    const spotConfig = {
      open: { enabled: true, mode: 'market', amount: '200' },
      tp: {
        enabled: true,
        orders: [
          { ofs: '5', piece: '50' },
          { ofs: '10', piece: '50' },
        ],
      },
      sl: { enabled: true, ofs: '4' },
    };

    const { bot, keyRow, fake, handler, makeEvent } = await setup({
      marketType: 'SPOT',
      config: spotConfig,
      routes: {
        'GET /api/v3/account': () => ({
          balances: [{ asset: 'SOL', free: '2.00', locked: '0' }],
        }),
      },
    });

    const pos = await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: bot.id,
      api_key_id: keyRow.id,
      market_type: 'SPOT',
      symbol: 'SOLUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      total_quantity: 0,
      total_amount_usd: 200,
      config_snapshot: spotConfig,
    });

    const res = await handler.handleStreamEvent(
      makeEvent({
        market: 'SPOT',
        action: 'ENTRY_FILLED',
        symbol: 'SOLUSDT',
        side: 'BUY',
        avgPrice: '100',
        accumulatedQty: '2.00',
        orderId: '61001',
        rawOrder: { c: `${ownTag(pos)}a` },
      }),
    );

    expect(res).toEqual({ status: 'success', action: 'ENTRY_FILLED' });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v3/exchangeInfo',
      'GET /api/v3/openOrders',
      'GET /api/v3/account',
      'GET /api/v3/openOrders',
      'POST /api/v3/order/oco',
      'POST /api/v3/order/oco',
    ]);

    // SL: 96.00, stopLimit: 96 * 0.995 = 95.52; TP1: 105.00 (1.00), TP2: 110.00 (1.00)
    expect(fake.calls[4].params).toEqual({
      symbol: 'SOLUSDT',
      side: 'SELL',
      quantity: '1.00',
      price: '105.00',
      stopPrice: '96.00',
      stopLimitPrice: '95.52',
      stopLimitTimeInForce: 'GTC',
    });
    expect(fake.calls[5].params).toEqual({
      symbol: 'SOLUSDT',
      side: 'SELL',
      quantity: '1.00',
      price: '110.00',
      stopPrice: '96.00',
      stopLimitPrice: '95.52',
      stopLimitTimeInForce: 'GTC',
    });

    const [updated] = await findPositions(client.db, { id: pos.id });
    expect(updated.status).toBe('OPEN');
    expect(updated.avg_entry_price).toBeCloseTo(100, 6);
    expect(updated.total_quantity).toBeCloseTo(2, 6);

    const events = await listEvents(client.db, pos.id);
    expect(events.map((e) => [e.event_type, e.source])).toEqual([
      ['ENTRY_FILLED', 'WEBSOCKET'],
      ['OCO_PLACED', 'WEBSOCKET'],
      ['OCO_PLACED', 'WEBSOCKET'],
    ]);
  });
});
