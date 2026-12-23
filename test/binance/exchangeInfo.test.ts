import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { createBinanceClient } from '../../src/core/binance/client.js';
import {
  createExchangeInfo,
  precisionFloor,
  precisionRound,
} from '../../src/core/binance/exchangeInfo.js';

const silentLog = pino({ level: 'silent' });

const sampleFuturesExchangeInfo = {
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
        { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
        { filterType: 'MIN_NOTIONAL', minNotional: '20' },
      ],
    },
  ],
};

const sampleSpotExchangeInfo = {
  symbols: [
    {
      symbol: 'SOLUSDT',
      status: 'TRADING',
      filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.01000000' },
        { filterType: 'LOT_SIZE', stepSize: '0.01000000', minQty: '0.01000000' },
        { filterType: 'NOTIONAL', minNotional: '5.00000000' },
      ],
    },
  ],
};

describe('precisionRound', () => {
  it('rounds to 0.001 step', () => {
    expect(precisionRound(0.123456, '0.001')).toBe(0.123);
  });

  it('rounds to integer step "1"', () => {
    expect(precisionRound(12.7, '1')).toBe(13);
    expect(precisionRound(12.2, '1')).toBe(12);
  });

  it('rounds to padded step "0.00010000" and numeric steps', () => {
    expect(precisionRound(0.123456, '0.00010000')).toBe(0.1235);
    expect(precisionRound(1.23, '0.05')).toBe(1.25);
    expect(precisionRound(0.000123456, '1e-5')).toBe(0.00012);
  });
});

describe('createExchangeInfo', () => {
  it('fetches once for an uncached symbol and serves subsequent calls from cache', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(sampleFuturesExchangeInfo), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const client = createBinanceClient({
      fetch: mockFetch,
      log: silentLog,
    });
    const exchangeInfo = createExchangeInfo(client, silentLog);

    const first = await exchangeInfo.getFuturesSymbolFilters('btcusdt');
    expect(first).toEqual({
      tickSize: '0.10',
      stepSize: '0.001',
      minNotional: 5,
      minQty: '0.001',
      pricePrecision: 2,
      quantityPrecision: 3,
      status: 'TRADING',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0][0])).toBe(
      'https://fapi.binance.com/fapi/v1/exchangeInfo',
    );

    const second = await exchangeInfo.getSymbolFilters('FUTURES', 'BTCUSDT');
    expect(second).toEqual(first);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const eth = await exchangeInfo.getFuturesSymbolFilters('ETHUSDT');
    expect(eth?.minNotional).toBe(20);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('fetches testnet rules from testnet and caches separately', async () => {
    const testnetInfo = {
      symbols: [
        {
          symbol: 'BTCUSDT',
          status: 'TRADING',
          pricePrecision: 2,
          quantityPrecision: 4,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.10' },
            { filterType: 'LOT_SIZE', stepSize: '0.0001', minQty: '0.0001' },
          ],
        },
      ],
    };
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const body = String(input).includes('demo-fapi') ? testnetInfo : sampleFuturesExchangeInfo;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const client = createBinanceClient({ fetch: mockFetch, log: silentLog });
    const exchangeInfo = createExchangeInfo(client, silentLog);

    expect((await exchangeInfo.getFuturesSymbolFilters('BTCUSDT'))?.stepSize).toBe('0.001');
    expect((await exchangeInfo.getFuturesSymbolFilters('BTCUSDT', true))?.stepSize).toBe('0.0001');
    expect((await exchangeInfo.getSymbolFilters('FUTURES', 'BTCUSDT', true))?.stepSize).toBe('0.0001');
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[1][0])).toContain('demo-fapi');

    // refreshAll also refreshes previously used testnet cache
    mockFetch.mockClear();
    await exchangeInfo.refreshAll();
    expect(mockFetch.mock.calls.map((c) => String(c[0]).includes('demo-fapi'))).toContain(true);
  });

  it('returns null for unknown symbol after refreshing once without repeated fetches', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(JSON.stringify(sampleFuturesExchangeInfo), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const client = createBinanceClient({ fetch: mockFetch, log: silentLog });
    const exchangeInfo = createExchangeInfo(client, silentLog);

    const miss1 = await exchangeInfo.getFuturesSymbolFilters('NOPEUSDT');
    expect(miss1).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const miss2 = await exchangeInfo.getFuturesSymbolFilters('NOPEUSDT');
    expect(miss2).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('refreshAll refreshes both futures and spot caches and derives spot precision from step', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return new Response(JSON.stringify(sampleFuturesExchangeInfo), {
          status: 200,
        });
      }
      if (url.includes('/api/v3/exchangeInfo')) {
        return new Response(JSON.stringify(sampleSpotExchangeInfo), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    });

    const client = createBinanceClient({ fetch: mockFetch, log: silentLog });
    const exchangeInfo = createExchangeInfo(client, silentLog);

    const summary = await exchangeInfo.refreshAll();
    expect(summary.futures.success).toBe(true);
    expect(summary.futures.market).toBe('FUTURES');
    expect(summary.futures.count).toBe(2);
    expect(typeof summary.futures.lastUpdated).toBe('number');

    expect(summary.spot.success).toBe(true);
    expect(summary.spot.market).toBe('SPOT');
    expect(summary.spot.count).toBe(1);

    const sol = await exchangeInfo.getSpotSymbolFilters('SOLUSDT');
    expect(sol).toEqual({
      tickSize: '0.01000000',
      stepSize: '0.01000000',
      minNotional: 5,
      minQty: '0.01000000',
      pricePrecision: 2,
      quantityPrecision: 2,
      status: 'TRADING',
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('precisionFloor (round quantity down)', () => {
  it('stays within balance: 9.99 / step 0.1 -> 9.9 (precisionRound would give 10)', () => {
    expect(precisionRound(9.99, '0.1')).toBe(10);
    expect(precisionFloor(9.99, '0.1')).toBe(9.9);
  });
  it('avoids losing a step to floating-point error', () => {
    expect(precisionFloor(0.3, '0.1')).toBe(0.3);
    expect(precisionFloor(0.512820512, '0.001')).toBe(0.512);
    expect(precisionFloor(5, '1')).toBe(5);
  });
});
