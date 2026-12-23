import { ownTag } from '../../src/core/trading/ownOrders.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { DbClient } from '../../src/core/db/client.js';
import { createDb } from '../../src/core/db/client.js';
import { createKey, type SecretBox } from '../../src/core/db/repos/apiKeys.js';
import { createBot } from '../../src/core/db/repos/bots.js';
import { listEvents } from '../../src/core/db/repos/events.js';
import { createPosition, findPositions } from '../../src/core/db/repos/positions.js';
import { createExchangeInfo } from '../../src/core/binance/exchangeInfo.js';
import {
  createCommon,
  mapLegacyFilter,
  queryApiKeys,
  queryBots,
  queryEvents,
  type Common,
} from '../../src/core/trading/common.js';
import type { ApiCreds } from '../../src/core/trading/types.js';
import { binanceErr, createFakeBinance, type FakeBinanceHandler } from '../helpers/fakeBinance.js';
import { resetTestDb } from '../helpers/db.js';

const fakeBox: SecretBox = {
  seal(plain: string): Buffer {
    return Buffer.from([...plain].reverse().join(''), 'utf8');
  },
  open(buf: Buffer): string {
    return [...buf.toString('utf8')].reverse().join('');
  },
};

const NOW = new Date('2026-12-11T12:00:00Z');

const creds: ApiCreds = { id: 1, apiKey: 'k', apiSecret: 's', isTestnet: true };

function makeCommon(
  client: DbClient | null,
  routes: Record<string, FakeBinanceHandler> = {},
): {
  common: Common;
  fake: ReturnType<typeof createFakeBinance>;
  sleep: ReturnType<typeof vi.fn>;
  log: pino.Logger;
} {
  const fake = createFakeBinance(routes);
  const log = pino({ level: 'silent' });
  const sleep = vi.fn(async (_ms: number) => {});
  const common = createCommon({
    db: (client?.db ?? null) as any,
    binance: fake,
    log,
    now: () => NOW,
    sleep,
    exchangeInfo: createExchangeInfo(fake, log),
    box: fakeBox,
  });
  return { common, fake, sleep, log };
}

describe('common (no DB required)', () => {
  it('parseTimestampMs', () => {
    const { common } = makeCommon(null);
    expect(common.parseTimestampMs(null)).toBe(0);
    expect(common.parseTimestampMs('')).toBe(0);
    expect(common.parseTimestampMs('   ')).toBe(0);
    expect(common.parseTimestampMs(0)).toBe(0);
    expect(common.parseTimestampMs(-5)).toBe(0);
    expect(common.parseTimestampMs(1700000000000)).toBe(1700000000000);
    expect(common.parseTimestampMs(new Date('2026-12-11T09:00:00Z'))).toBe(
      Date.parse('2026-12-11T09:00:00Z'),
    );
    expect(common.parseTimestampMs('2026-12-11T09:00:00Z')).toBe(
      Date.parse('2026-12-11T09:00:00Z'),
    );
    expect(common.parseTimestampMs('geçersiz tarih')).toBe(0);
  });

  it('precisionRound', () => {
    const { common } = makeCommon(null);
    // Legacy: rigged.toFixed(full length of fractional part) ? STRING
    expect(common.precisionRound(0.123456, '0.001')).toBe('0.123');
    expect(common.precisionRound(1234.5678, '0.00010000')).toBe('1234.56780000');
    expect(common.precisionRound(1234.5678, '1')).toBe('1235');
    expect(common.precisionRound(1.26, '0.10')).toBe('1.30');
    // Scientific notation (Task 4 fix): legacy code assumed zero precision and returned "0".
    expect(common.precisionRound(0.1234567, '1e-5')).toBe('0.12346');
    expect(typeof common.precisionRound(5, '0.01')).toBe('string');
  });

  it('convertFeeToUsdt BNB', async () => {
    let bnbCalls = 0;
    const { common, fake } = makeCommon(null, {
      'GET /fapi/v1/ticker/price': (p) => {
        bnbCalls++;
        if (p.symbol === 'BNBUSDT') return { price: '600' };
        if (p.symbol === 'ETHUSDT') return { price: '3000' };
        throw new Error('bilinmeyen');
      },
    });

    // Convert at the supplied BNB price without a request.
    expect(await common.convertFeeToUsdt(0.001, 'BNB', 600)).toBeCloseTo(0.6, 10);
    expect(fake.calls).toHaveLength(0);
    // USDT and stablecoins retain their absolute value.
    expect(await common.convertFeeToUsdt(0.5, 'USDT')).toBe(0.5);
    expect(await common.convertFeeToUsdt(-0.2, 'usdc')).toBe(0.2);
    expect(await common.convertFeeToUsdt(0, 'BNB')).toBe(0);
    expect(fake.calls).toHaveLength(0);

    // If no price is supplied, fetch it from the ticker and cache it for 5 min.
    expect(await common.convertFeeToUsdt(0.002, 'BNB')).toBeCloseTo(1.2, 10);
    expect(await common.convertFeeToUsdt(0.001, 'BNB')).toBeCloseTo(0.6, 10);
    expect(bnbCalls).toBe(1);
    expect(fake.calls[0]).toMatchObject({
      market: 'FUTURES',
      method: 'GET',
      path: '/fapi/v1/ticker/price',
      params: { symbol: 'BNBUSDT' },
    });

    // Other assets: use the <ASSET>USDT price or keep the quantity unchanged if unavailable.
    expect(await common.convertFeeToUsdt(0.001, 'ETH')).toBeCloseTo(3, 10);
    expect(await common.convertFeeToUsdt(0.7, 'XYZ')).toBe(0.7);
  });

  it('convertFeeToUsdt defaults to 650 if the BNB price is unavailable', async () => {
    const { common } = makeCommon(null, {
      'GET /fapi/v1/ticker/price': () => {
        throw new Error('network error');
      },
    });
    expect(await common.convertFeeToUsdt(0.01, 'BNB')).toBeCloseTo(6.5, 10);
  });

  it('extractOrderFeeUsdt / extractOrderGrossPnl', async () => {
    const { common } = makeCommon(null, {
      'GET /fapi/v1/ticker/price': () => ({ price: '600' }),
    });
    expect(await common.extractOrderFeeUsdt({ commissionUsdt: 0.3 }, { n: '1', N: 'USDT' })).toBe(0.3);
    expect(await common.extractOrderFeeUsdt({}, { _streamCalc: { commissionUsdt: 0.2 } })).toBe(0.2);
    expect(await common.extractOrderFeeUsdt({}, { n: '0.0001', N: 'BNB' })).toBeCloseTo(0.06, 10);
    expect(await common.extractOrderFeeUsdt({ commissionAsset: 'USDT' }, { n: '0.15' })).toBe(0.15);
    expect(await common.extractOrderFeeUsdt(null, { n: '0' })).toBe(0);

    expect(common.extractOrderGrossPnl({ realizedPnl: 1.5 }, { rp: '9' })).toBe(1.5);
    expect(common.extractOrderGrossPnl({ realizedPnl: 0 }, { _streamCalc: { realizedPnl: -2 } })).toBe(-2);
    expect(common.extractOrderGrossPnl(null, { rp: '3.25' })).toBe(3.25);
    expect(common.extractOrderGrossPnl(null, { rp: '0' })).toBe(0);
  });

  it('cancelOwnSpotOrders', async () => {
    // Spot: cancel only the order tagged for the position. Keep the user's order.
    const pos = { id: 7, opened_at: new Date('2026-01-01T00:00:00Z') };
    const spot = makeCommon(null, {
      'GET /api/v3/openOrders': () => [
        { orderId: 1, orderListId: -1, clientOrderId: 'web_abc' },
        { orderId: 2, orderListId: -1, clientOrderId: `${ownTag(pos)}aa` },
        { orderId: 3, orderListId: -1, clientOrderId: `${ownTag({ ...pos, id: 71 })}bb` },
      ],
      'DELETE /api/v3/order': () => ({}),
    });
    await spot.common.cancelOwnSpotOrders(creds, 'BTCUSDT', pos);
    expect(spot.fake.calls.filter((c) => c.method === 'DELETE').map((c) => c.params)).toEqual([
      { symbol: 'BTCUSDT', orderId: 2 },
    ]);
  });

  it('getSymbolFilters uses legacy defaults and warns for a missing symbol', async () => {
    const { common, log } = makeCommon(null, {
      'GET /fapi/v1/exchangeInfo': () => ({
        symbols: [
          {
            symbol: 'BTCUSDT',
            status: 'TRADING',
            pricePrecision: 1,
            quantityPrecision: 3,
            filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.10' }],
          },
        ],
      }),
    });
    const warn = vi.spyOn(log, 'warn');
    expect((await common.getFuturesSymbolFilters('btcusdt')).tickSize).toBe('0.10');
    expect(await common.getSymbolFilters('FUTURES', 'NOPEUSDT')).toEqual({
      tickSize: '0.01',
      stepSize: '0.001',
      minNotional: 5.0,
      minQty: '0.001',
      pricePrecision: 2,
      quantityPrecision: 3,
      status: 'UNKNOWN',
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('mapLegacyFilter', () => {
    expect(
      mapLegacyFilter({
        xid: '5',
        xuser_id: 'u1',
        xapi_key_id: 2,
        xsignal_bot_id: 3,
        xsymbol: 'BTCUSDT',
        xstatus: 'OPEN',
        xmarket_type: 'FUTURES',
        xposition_side: 'LONG',
        xtotal_quantity: 0,
        xis_open_timeout_exceeded: '1',
        xis_close_timeout_exceeded: '1',
      }),
    ).toEqual({
      id: 5,
      userId: 'u1',
      apiKeyId: 2,
      signalBotId: 3,
      symbol: 'BTCUSDT',
      status: 'OPEN',
      marketType: 'FUTURES',
      positionSide: 'LONG',
      totalQuantity: 0,
      openTimeoutExceeded: true,
      closeTimeoutExceeded: true,
    });
    expect(mapLegacyFilter({ xid: undefined, xsymbol: null, xstatus: '' })).toEqual({});
    expect(() => mapLegacyFilter({ xfoo: 1 })).toThrow(/unknown/);
  });
});

describe('common (DB)', () => {
  let client: DbClient;
  let apiKeyId: number;
  let botId: number;

  beforeAll(() => {
    client = createDb(':memory:');
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await resetTestDb(client);
    const key = await createKey(client.db, fakeBox, {
      user_id: 'user-1',
      label: 'Testnet Futures',
      api_key: 'pub-key-1',
      api_secret: 'sec-key-1',
      is_testnet: true,
    });
    apiKeyId = key.id;
    const bot = await createBot(client.db, {
      user_id: 'user-1',
      name: 'Futures Bot',
      api_key_id: apiKeyId,
      market_type: 'FUTURES',
      config: { open: { timeout: '5' } },
    });
    botId = bot.id;
  });

  function basePos(extra: Record<string, unknown> = {}) {
    return {
      user_id: 'user-1',
      signal_bot_id: botId,
      api_key_id: apiKeyId,
      symbol: 'BTCUSDT',
      side: 'BUY',
      ...extra,
    };
  }

  it('getOpenSignalPosition returns oldest open', async () => {
    const { common } = makeCommon(client);
    await createPosition(client.db, basePos({ status: 'CLOSED' }));
    const firstOpen = await createPosition(client.db, basePos({ position_side: 'LONG' }));
    const secondOpen = await createPosition(client.db, basePos({ position_side: 'SHORT', side: 'SELL' }));
    await createPosition(client.db, basePos({ symbol: 'ETHUSDT' }));

    const q = { xsignal_bot_id: botId, xsymbol: 'BTCUSDT' };
    const open = await common.getOpenSignalPosition(q);
    expect(open?.id).toBe(firstOpen.id);
    // Leave the caller's object unchanged.
    expect(q).toEqual({ xsignal_bot_id: botId, xsymbol: 'BTCUSDT' });

    const shortPos = await common.getOpenSignalPosition({
      xapi_key_id: apiKeyId,
      xsymbol: 'BTCUSDT',
      xposition_side: 'SHORT',
    });
    expect(shortPos?.id).toBe(secondOpen.id);

    // Force OPEN even if xstatus is supplied.
    const forced = await common.getOpenSignalPosition({ xsymbol: 'BTCUSDT', xstatus: 'CLOSED' });
    expect(forced?.id).toBe(firstOpen.id);

    expect(await common.getOpenSignalPosition({ xsymbol: 'DOGEUSDT' })).toBeNull();
    expect((await common.getOpenSignalPosition(null))?.id).toBe(firstOpen.id);
  });

  it('create/update/insert legacy params roundtrip', async () => {
    const { common } = makeCommon(client);

    const posId = await common.createSignalPosition({
      user_id: 'user-1',
      signal_bot_id: String(botId),
      api_key_id: apiKeyId,
      market_type: 'futures',
      symbol: 'btcusdt',
      side: 'buy',
      position_side: 'long',
      status: 'open',
      total_amount_usd: '150.5',
      avg_entry_price: 'abc',
      close_reason: "it's",
      config_snapshot: { open: { timeout: '5', note: "O'Neil" } },
    });
    expect(posId).toEqual(expect.any(Number));

    let [row] = await findPositions(client.db, { id: posId! });
    expect(row).toMatchObject({
      user_id: 'user-1',
      signal_bot_id: botId,
      api_key_id: apiKeyId,
      market_type: 'FUTURES',
      symbol: 'BTCUSDT',
      side: 'BUY',
      position_side: 'LONG',
      status: 'OPEN',
      total_amount_usd: 150.5,
      avg_entry_price: 0,
      avg_close_price: 0,
      total_quantity: 0,
      close_reason: "it's",
      config_snapshot: { open: { timeout: '5', note: "O'Neil" } },
    });
    expect(row.opened_at).toBeInstanceOf(Date);

    // Opening a SHORT alongside an open LONG for the same bot and symbol returns the new record ID (legacy fix).
    const shortId = await common.createSignalPosition({
      user_id: 'user-1',
      signal_bot_id: botId,
      api_key_id: apiKeyId,
      symbol: 'BTCUSDT',
      side: 'SELL',
      position_side: 'SHORT',
      config_snapshot: '{"close":{"timeout":"3"}}',
    });
    expect(shortId).not.toBe(posId);
    const [shortRow] = await findPositions(client.db, { id: shortId! });
    expect(shortRow.position_side).toBe('SHORT');
    expect(shortRow.market_type).toBe('FUTURES');
    expect(shortRow.status).toBe('OPEN');
    expect(shortRow.config_snapshot).toEqual({ close: { timeout: '3' } });

    // Invalid data (FK) ? null
    expect(await common.createSignalPosition({ user_id: 'user-1', signal_bot_id: 0, symbol: 'X' })).toBeNull();

    // Update only supplied fields
    await common.updateSignalPosition(posId!, {
      avg_entry_price: '101.25',
      total_quantity: 0.5,
    });
    [row] = await findPositions(client.db, { id: posId! });
    expect(row.avg_entry_price).toBe(101.25);
    expect(row.total_quantity).toBe(0.5);
    expect(row.status).toBe('OPEN');
    expect(row.close_reason).toBe("it's");
    expect(row.total_amount_usd).toBe(150.5);

    await common.updateSignalPosition(posId!, {
      status: 'closed',
      avg_close_price: '105.5',
      realized_pnl: 2.1,
      realized_pnl_pct: '1.4',
      close_reason: '',
    });
    [row] = await findPositions(client.db, { id: posId! });
    expect(row.status).toBe('CLOSED');
    expect(row.avg_close_price).toBe(105.5);
    expect(row.realized_pnl).toBe(2.1);
    expect(row.realized_pnl_pct).toBe(1.4);
    expect(row.close_reason).toBeNull();
    expect(row.closed_at).toBeInstanceOf(Date);

    // Do nothing without posId/fields
    await common.updateSignalPosition(0, { status: 'FAILED' });
    await common.updateSignalPosition(posId!, null);

    // Insert an event
    await common.insertSignalEventLog({
      signal_position_id: String(posId),
      source: 'WEBSOCKET',
      event_type: 'TP_FILLED',
      order_id: 123456789,
      price: '105.5',
      quantity: 0.25,
      message: "TP doldu 'test'",
      raw_payload: '{"o":{"i":123456789}}',
    });
    await common.insertSignalEventLog({
      signal_position_id: posId,
      order_id: '',
      price: null,
      message: '',
    });
    await common.insertSignalEventLog({
      signal_position_id: posId,
      event_type: 'NOTE',
      price: 'abc',
      raw_payload: 'not json',
    });
    // Skip if signal_position_id is missing
    await common.insertSignalEventLog({ event_type: 'X' });
    await common.insertSignalEventLog(null);

    const events = await listEvents(client.db, posId!);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      signal_position_id: posId,
      source: 'WEBSOCKET',
      event_type: 'TP_FILLED',
      order_id: '123456789',
      price: 105.5,
      quantity: 0.25,
      message: "TP doldu 'test'",
      raw_payload: { o: { i: 123456789 } },
    });
    expect(events[1]).toMatchObject({
      source: 'SYSTEM',
      event_type: 'INFO',
      order_id: null,
      price: null,
      quantity: null,
      message: '',
      raw_payload: {},
    });
    expect(events[2]).toMatchObject({
      event_type: 'NOTE',
      price: null,
      raw_payload: 'not json',
    });

    // queryEvents (18879)
    const viaLegacy = await queryEvents(client.db, { xsignal_position_id: posId });
    expect(viaLegacy.map((e) => e.id)).toEqual(events.map((e) => e.id));
  });

  it('logBinanceError writes ERROR event', async () => {
    const { common } = makeCommon(client);
    const pos = await createPosition(client.db, basePos());

    const err = binanceErr(-2022, 'ReduceOnly Order is rejected.', 400, '/fapi/v1/order');
    const params = { symbol: 'BTCUSDT', side: 'SELL', stopPrice: '95.5', quantity: '0.5' };
    await common.logBinanceError(pos.id, 'WEBSOCKET', 'SL_ORDER', err, params);
    await common.logBinanceError(pos.id, '', 'TP_ORDER', 'Connection timed out');
    await common.logBinanceError(null, 'WEBHOOK', 'X', err);

    const events = await listEvents(client.db, pos.id);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      source: 'WEBSOCKET',
      event_type: 'BINANCE_ERROR',
      order_id: null,
      price: 95.5,
      quantity: 0.5,
      message: 'Binance error [SL_ORDER]: -2022 - ReduceOnly Order is rejected.',
      raw_payload: {
        action: 'SL_ORDER',
        code: -2022,
        msg: 'ReduceOnly Order is rejected.',
        error:
          'Binance API Error (/fapi/v1/order) HTTP 400: {"code":-2022,"msg":"ReduceOnly Order is rejected."}',
        params,
      },
    });
    expect(events[1]).toMatchObject({
      source: 'SYSTEM',
      event_type: 'BINANCE_ERROR',
      price: null,
      quantity: null,
      message: 'Binance error [TP_ORDER]: Connection timed out',
      raw_payload: {
        action: 'TP_ORDER',
        code: null,
        msg: null,
        error: 'Connection timed out',
        params: null,
      },
    });
  });

  it('getCreds, queryBots, queryApiKeys', async () => {
    const { common } = makeCommon(client);
    expect(await common.getCreds(apiKeyId)).toEqual({
      id: apiKeyId,
      apiKey: 'pub-key-1',
      apiSecret: 'sec-key-1',
      isTestnet: true,
      isActive: true,
    });
    expect(await common.getCreds(999999)).toBeNull();

    const bots = await queryBots(client.db, { xid: botId, xis_active: true });
    expect(bots.map((b) => b.id)).toEqual([botId]);
    const [bot] = bots;
    expect(await queryBots(client.db, { xwebhook_token: bot.webhook_token, xis_active: 'true' })).toHaveLength(1);
    expect(await queryBots(client.db, { xuser_id: 'user-1', xapi_key_id: apiKeyId })).toHaveLength(1);
    expect(await queryBots(client.db, { xid: botId, xis_active: false })).toHaveLength(0);

    const keys = await queryApiKeys(client.db, { xuser_id: 'user-1', xis_active: true });
    expect(keys.map((k) => k.id)).toEqual([apiKeyId]);
    expect(keys[0]).not.toHaveProperty('api_secret_enc');
    expect(await queryApiKeys(client.db, { xid: apiKeyId, xuser_id: 'other' })).toHaveLength(0);
  });

  it('rowToJson', () => {
    const { common } = makeCommon(client);
    const src = { id: 1, config_snapshot: { a: 1 } };
    const copy = common.rowToJson(src);
    expect(copy).toEqual(src);
    expect(copy).not.toBe(src);
    expect(common.rowToJson(null)).toBeNull();
  });
});
