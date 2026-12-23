import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { createKey, type SecretBox } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { createPosition, findPositions } from '../../src/core/db/repos/positions.js';
import { createCommon } from '../../src/core/trading/common.js';
import { createTimeoutChecker } from '../../src/core/trading/timeout.js';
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

const USER_ID = 'user-timeout-test';

function defaultExchangeInfo(): Record<string, FakeBinanceHandler> {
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
  };
}

describe('CheckTimeout (4627)', () => {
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

  async function setupFixture(routes: Record<string, FakeBinanceHandler>) {
    const fake = createFakeBinance({
      ...defaultExchangeInfo(),
      ...routes,
    });
    const log = pino({ level: 'silent' });
    const sleep = vi.fn(async (_ms: number) => {});
    const now = () => new Date();

    const common = createCommon({
      db: client.db,
      binance: fake,
      log,
      now,
      sleep,
      exchangeInfo: createExchangeInfo(fake, log),
      box: fakeBox,
    });

    const checker = createTimeoutChecker({
      db: client.db,
      binance: fake,
      log,
      now,
      sleep,
      common,
    });

    const key = await createKey(client.db, fakeBox, {
      user_id: USER_ID,
      label: 'Timeout Test Key',
      api_key: 'pub-key-timeout',
      api_secret: 'sec-key-timeout',
      is_testnet: true,
    });

    const bot = await createBot(client.db, {
      user_id: USER_ID,
      name: 'Timeout Futures Bot',
      api_key_id: key.id,
      market_type: 'FUTURES',
      config: { open: { timeout: '5', mode: 'limit' } },
    });

    return { fake, checker, key, bot, sleep, common };
  }

  it('close timeout spot cancels open orders before selling limited to position qty', async () => {
    const { fake, checker, key, bot } = await setupFixture({
      'GET /api/v3/openOrders': () => [],
      'GET /api/v3/allOrders': () => [],
      'GET /api/v3/account': () => ({
        // Sell only position quantity (2.5) even if user holds another 10 SOL outside the bot
        balances: [{ asset: 'SOL', free: '10.0', locked: '0' }],
      }),
      'POST /api/v3/order': (p) => ({
        orderId: 9101,
        symbol: p.symbol,
        side: p.side,
        type: p.type,
        executedQty: p.quantity,
        fills: [{ price: '110', qty: p.quantity }],
      }),
    });

    const seventyMinAgo = new Date(Date.now() - 70 * 60 * 1000);
    const pos = await createPosition(client.db, {
      user_id: USER_ID,
      signal_bot_id: bot.id,
      api_key_id: key.id,
      market_type: 'SPOT',
      symbol: 'SOLUSDT',
      side: 'BUY',
      position_side: 'BOTH',
      total_quantity: 2.5,
      avg_entry_price: 100,
      total_amount_usd: 250,
      config_snapshot: { close: { timeout: '60' } },
      opened_at: seventyMinAgo,
    });

    const res = await checker.runCheckTimeout();
    expect(res).toEqual({ processed: 1 });

    // Clear openOrders first, then read account, then send SELL MARKET
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v3/openOrders',
      'GET /api/v3/allOrders',
      'GET /api/v3/account',
      'GET /api/v3/exchangeInfo',
      'POST /api/v3/order',
    ]);
    expect(fake.calls[4].params).toEqual({
      symbol: 'SOLUSDT',
      side: 'SELL',
      type: 'MARKET',
      quantity: '2.50',
    });

    const [updated] = await findPositions(client.db, { id: pos.id });
    expect(updated.status).toBe('CLOSED');
    expect(updated.close_reason).toBe('TIMEOUT_CLOSE');
    expect(updated.avg_close_price).toBeCloseTo(110, 4);
    expect(updated.realized_pnl).toBeCloseTo(25, 4);
    expect(updated.realized_pnl_pct).toBeCloseTo(10, 4);
  });
});
