import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import { createSecretBox } from '../helpers/secretBox.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { createKey } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { createPosition, findPositions } from '../../src/core/db/repos/positions.js';
import { createCommon } from '../../src/core/trading/common.js';
import {
  cancelSpotOrder,
  closePosition,
} from '../../src/core/trading/userActions.js';
import { resetTestDb } from '../helpers/db.js';
import {
  createFakeBinance,
  type FakeBinanceHandler,
} from '../helpers/fakeBinance.js';

const USER_A = 'user-actions-alice';
const TEST_ENC_KEY = Buffer.alloc(32, 0x42);

function exchangeInfoRoutes(): Record<string, FakeBinanceHandler> {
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
          symbol: 'NEARUSDT',
          status: 'TRADING',
          pricePrecision: 3,
          quantityPrecision: 2,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.001' },
            { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1' },
            { filterType: 'NOTIONAL', minNotional: '5' },
          ],
        },
      ],
    }),
  };
}

describe('trading/userActions (4626, 4629, 4630)', () => {
  let client: DbClient;
  const box = createSecretBox(TEST_ENC_KEY);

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

  function makeDeps(routes: Record<string, FakeBinanceHandler>) {
    const fake = createFakeBinance({
      ...exchangeInfoRoutes(),
      ...routes,
    });
    const log = pino({ level: 'silent' });
    const now = () => new Date('2026-12-11T12:00:00Z');
    const sleep = vi.fn(async (_ms: number) => {});
    const common = createCommon({
      db: client.db,
      binance: fake,
      log,
      now,
      sleep,
      exchangeInfo: createExchangeInfo(fake, log),
      box,
    });
    return {
      fake,
      deps: {
        db: client.db,
        binance: fake,
        log,
        now,
        sleep,
        common,
      },
    };
  }

  async function seedKeyAndBot(
    userId: string,
    opts?: { marketType?: 'FUTURES' | 'SPOT'; canSpot?: boolean; canFutures?: boolean },
  ) {
    const key = await createKey(client.db, box, {
      user_id: userId,
      label: `Key-${userId}`,
      api_key: 'test-public-key-1234567890',
      api_secret: 'test-secret-key-0987654321',
      can_trade_spot: opts?.canSpot ?? true,
      can_trade_futures: opts?.canFutures ?? true,
      is_testnet: true,
    });
    const bot = await createBot(client.db, {
      user_id: userId,
      name: `Bot-${userId}`,
      api_key_id: key.id,
      market_type: opts?.marketType ?? 'FUTURES',
      config: {
        open: { leverage: '10', mode: 'market' },
        slx: { enabled: true, trailingLag: '1.5', trailingProfit: '3' },
      },
    });
    return { key, bot };
  }

  it('close market for SPOT cancels open orders first, reads free balance, sells and closes position', async () => {
    const { key, bot } = await seedKeyAndBot(USER_A, { marketType: 'SPOT' });
    const pos = await createPosition(client.db, {
      user_id: USER_A,
      signal_bot_id: bot.id,
      api_key_id: key.id,
      market_type: 'SPOT',
      symbol: 'NEARUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      status: 'OPEN',
      avg_entry_price: 5.0,
      total_quantity: 10,
      total_amount_usd: 50,
    });

    const { fake, deps } = makeDeps({
      'GET /api/v3/openOrders': () => [],
      'GET /api/v3/allOrders': () => [],
      'GET /api/v3/account': () => ({
        balances: [
          { asset: 'USDT', free: '100', locked: '0' },
          { asset: 'NEAR', free: '10.04', locked: '0' },
        ],
      }),
      'POST /api/v3/order': (p) => ({
        orderId: 88001,
        symbol: p.symbol,
        side: p.side,
        type: p.type,
        fills: [{ price: '5.500', qty: '10.0' }],
      }),
    });

    const res = await closePosition(deps, USER_A, {
      signal_position_id: pos.id,
    });

    expect(res).toEqual({
      success: true,
      symbol: 'NEARUSDT',
      closePrice: 5.5,
    });

    const relevant = fake.calls.filter((c) => c.path !== '/api/v3/exchangeInfo');
    expect(relevant.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v3/openOrders',
      'GET /api/v3/allOrders',
      'GET /api/v3/account',
      'POST /api/v3/order',
    ]);
    expect(relevant[3].params).toEqual({
      symbol: 'NEARUSDT',
      side: 'SELL',
      type: 'MARKET',
      quantity: '10.0',
    });

    const [updated] = await findPositions(client.db, { id: pos.id });
    expect(updated.status).toBe('CLOSED');
    expect(updated.close_reason).toBe('MANUAL_CLOSE');
    expect(updated.realized_pnl).toBeCloseTo(5.0, 4);
  });

  it('cancel spot order by id', async () => {
    const { key } = await seedKeyAndBot(USER_A, { marketType: 'SPOT' });

    const { fake, deps } = makeDeps({
      'DELETE /api/v3/order': (p) => ({ status: 'CANCELED', ...p }),
      'GET /api/v3/openOrders': () => [
        { symbol: 'NEARUSDT', orderId: 10 },
        { symbol: 'ETHUSDT', orderId: 11 },
      ],
      'DELETE /api/v3/openOrders': (p) => [{ symbol: p.symbol, status: 'CANCELED' }],
    });

    // Single cancellation
    const singleRes = await cancelSpotOrder(deps, USER_A, key.id, {
      symbol: 'nearusdt',
      order_id: 987654,
      client_order_id: 'cli-spot-1',
    });

    expect(singleRes).toEqual({
      success: true,
      data: {
        status: 'CANCELED',
        symbol: 'NEARUSDT',
        orderId: '987654',
        origClientOrderId: 'cli-spot-1',
      },
    });

    // Cancel all spot orders without a symbol (cancel_all)
    const allRes = await cancelSpotOrder(deps, USER_A, key.id, {
      cancel_all: true,
    });
    expect(allRes).toEqual({
      success: true,
      cancelledSymbols: ['NEARUSDT', 'ETHUSDT'],
      message: 'All open spot orders have been canceled.',
    });

    expect(fake.calls.map((c) => `${c.market} ${c.method} ${c.path}`)).toEqual([
      'SPOT DELETE /api/v3/order',
      'SPOT GET /api/v3/openOrders',
      'SPOT DELETE /api/v3/openOrders',
      'SPOT DELETE /api/v3/openOrders',
    ]);
  });
});
