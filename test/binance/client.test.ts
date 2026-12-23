import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import {
  BinanceError,
  createBinanceClient,
  formatParamValue,
} from '../../src/core/binance/client.js';
import { closeListenKey, createListenKey, keepAlive } from '../../src/core/binance/userStream.js';
import { binanceErr, createFakeBinance } from '../helpers/fakeBinance.js';
import { signPayload } from '../../src/core/binance/sign.js';
import type { ApiCreds } from '../../src/core/trading/types.js';

const silentLog = pino({ level: 'silent' });

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

describe('signPayload', () => {
  it('matches official Binance documentation test vector', () => {
    const secret =
      'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
    const query =
      'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
    expect(signPayload(secret, query)).toBe(
      'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71',
    );
  });
});

describe('createBinanceClient', () => {
  const mainnetCreds: ApiCreds = {
    id: 1,
    apiKey: 'test-api-key',
    apiSecret: 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j',
    isTestnet: false,
  };

  const testnetCreds: ApiCreds = {
    id: 2,
    apiKey: 'testnet-api-key',
    apiSecret: 'testnet-secret',
    isTestnet: true,
  };

  it('signs requests with timestamp, skips null/undefined params, and sends X-MBX-APIKEY', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ orderId: 123 }),
    );
    const client = createBinanceClient({
      fetch: mockFetch,
      log: silentLog,
      now: () => 1499827319559,
    });

    const result = await client.signed(
      mainnetCreds,
      'SPOT',
      'POST',
      '/api/v3/order',
      {
        symbol: 'LTCBTC',
        side: 'BUY',
        price: '0.1',
        ignoredNull: null,
        ignoredUndef: undefined,
        newClientOrderId: 'x1',
      },
    );

    expect(result).toEqual({ orderId: 123 });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0];
    const urlStr = String(url);
    const expectedQuery =
      'timestamp=1499827319559&symbol=LTCBTC&side=BUY&price=0.1&newClientOrderId=x1';
    const expectedSig = signPayload(mainnetCreds.apiSecret, expectedQuery);

    expect(urlStr).toBe(
      `https://api.binance.com/api/v3/order?${expectedQuery}&signature=${expectedSig}`,
    );
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.get('X-MBX-APIKEY')).toBe('test-api-key');
    expect(init?.signal).toBeDefined();
  });

  it('routes testnet futures requests to https://demo-fapi.binance.com', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ positions: [] }),
    );
    const client = createBinanceClient({
      fetch: mockFetch,
      log: silentLog,
      now: () => 1700000000000,
    });

    await client.signed(testnetCreds, 'FUTURES', 'GET', '/fapi/v2/positionRisk');

    const [url] = mockFetch.mock.calls[0];
    expect(String(url)).toMatch(
      /^https:\/\/demo-fapi\.binance\.com\/fapi\/v2\/positionRisk\?timestamp=1700000000000&signature=[0-9a-f]{64}$/,
    );
  });

  it('routes testnet spot requests to https://demo-api.binance.com', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ balances: [] }),
    );
    const client = createBinanceClient({
      fetch: mockFetch,
      log: silentLog,
      now: () => 1700000000000,
    });

    await client.signed(testnetCreds, 'SPOT', 'GET', '/api/v3/account');

    const [url] = mockFetch.mock.calls[0];
    expect(String(url)).toMatch(
      /^https:\/\/demo-api\.binance\.com\/api\/v3\/account\?/,
    );
  });

  it('routes proxied publicGet with encoded target URL and proxy headers', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse([{ symbol: 'BTCUSDT' }]),
    );
    const client = createBinanceClient({
      fetch: mockFetch,
      proxyUrl: 'https://proxy.example.com/',
      proxyKey: 'my-secret-proxy-key',
      log: silentLog,
    });

    const data = await client.publicGet(
      'FUTURES',
      '/fapi/v1/klines',
      { symbol: 'BTCUSDT', interval: '1h', limit: 10 },
      { viaProxy: true },
    );

    expect(data).toEqual([{ symbol: 'BTCUSDT' }]);
    const [url, init] = mockFetch.mock.calls[0];
    const expectedTarget =
      'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=10';
    expect(String(url)).toBe(
      `https://proxy.example.com/?url=${encodeURIComponent(expectedTarget)}`,
    );
    const headers = new Headers(init?.headers);
    expect(headers.get('x-proxy-key')).toBe('my-secret-proxy-key');
    expect(headers.get('Accept')).toBe('application/json');
    expect(headers.get('User-Agent')).toContain('Mozilla/5.0');
  });

  it('throws BinanceError with code -2011 and legacy message format on HTTP 400', async () => {
    const body = JSON.stringify({ code: -2011, msg: 'Unknown order sent.' });
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(body, { status: 400 }),
    );
    const client = createBinanceClient({
      fetch: mockFetch,
      log: silentLog,
      now: () => 1700000000000,
    });

    let caught: unknown;
    try {
      await client.signed(mainnetCreds, 'FUTURES', 'DELETE', '/fapi/v1/order', {
        symbol: 'BTCUSDT',
        orderId: 999,
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(BinanceError);
    const err = caught as BinanceError;
    expect(err.code).toBe(-2011);
    expect(err.status).toBe(400);
    expect(err.endpoint).toBe('/fapi/v1/order');
    expect(err.body).toBe(body);
    expect(err.message).toBe(
      `Binance API Error (/fapi/v1/order) HTTP 400: ${body}`,
    );
    expect(String(err)).toContain('-2011');
  });

  it('weight tracking never delays orders and above 90% defers only costly listings until minute end', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '2200' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '2210' } }))
      .mockResolvedValueOnce(jsonResponse([], { headers: { 'x-mbx-used-weight-1m': '2211' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '42' } }));
    const t0 = 1699999990000; // 10 seconds into the minute
    const client = createBinanceClient({ fetch: mockFetch, log: silentLog, sleep, now: () => t0 });

    await client.signed(mainnetCreds, 'FUTURES', 'GET', '/fapi/v2/balance');
    expect(sleep).not.toHaveBeenCalled();
    expect(client.usedWeight()).toEqual({ spot: 0, futures: 2200 });

    // Order goes through immediately
    await client.signed(mainnetCreds, 'FUTURES', 'POST', '/fapi/v1/order', { symbol: 'BTCUSDT' });
    expect(sleep).not.toHaveBeenCalled();

    // Open orders without a symbol (40 weight) wait until the minute ends
    await client.signed(mainnetCreds, 'FUTURES', 'GET', '/fapi/v1/openOrders');
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(50500);

    // Separate spot pool is unaffected
    await client.signed(mainnetCreds, 'SPOT', 'GET', '/api/v3/account');
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(client.usedWeight()).toEqual({ spot: 42, futures: 2211 });
  });

  it('429 returns an error immediately and ALL subsequent requests wait for Retry-After', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
    const body = JSON.stringify({ code: -1003, msg: 'Too many requests' });
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(body, { status: 429, headers: { 'retry-after': '12' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const client = createBinanceClient({ fetch: mockFetch, log: silentLog, sleep, now: () => 1700000000000 });

    await expect(client.signed(mainnetCreds, 'FUTURES', 'GET', '/fapi/v2/balance')).rejects.toThrow(BinanceError);
    expect(sleep).not.toHaveBeenCalled();

    await client.signed(mainnetCreds, 'FUTURES', 'POST', '/fapi/v1/order', { symbol: 'BTCUSDT' });
    expect(sleep).toHaveBeenCalledWith(12000);
  });

  it('418 (IP ban) waits 120 s without Retry-After and uses a separate testnet gate', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse('{"code":-1003}', { status: 418 }))
      .mockImplementation(async () => jsonResponse({ price: '1' }));
    const client = createBinanceClient({ fetch: mockFetch, log: silentLog, sleep, now: () => 1700000000000 });

    await expect(client.publicGet('FUTURES', '/fapi/v1/ticker/price', { symbol: 'BTCUSDT' })).rejects.toThrow(BinanceError);
    await client.publicGet('FUTURES', '/fapi/v1/ticker/price', { symbol: 'BTCUSDT' }, { testnet: true });
    expect(sleep).not.toHaveBeenCalled();
    await client.publicGet('FUTURES', '/fapi/v1/ticker/price', { symbol: 'BTCUSDT' });
    expect(sleep).toHaveBeenCalledWith(120000);
  });

  it('waitForCapacity waits until minute end if current minute weight exceeds the threshold ratio', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
    let t = 1699999990000; // 10 seconds into the minute
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '1700' } }));
    const client = createBinanceClient({ fetch: mockFetch, log: silentLog, sleep, now: () => t });

    expect(await client.waitForCapacity('FUTURES', 0.7)).toBe(0); // no data yet
    await client.signed(mainnetCreds, 'FUTURES', 'POST', '/fapi/v1/order', { symbol: 'BTCUSDT' });
    expect(await client.waitForCapacity('SPOT', 0.7)).toBe(0); // separate pool
    expect(await client.waitForCapacity('FUTURES', 0.8)).toBe(0); // 1700 < 1920
    expect(await client.waitForCapacity('FUTURES', 0.7)).toBe(50500); // 1700 >= 1680
    expect(sleep).toHaveBeenLastCalledWith(50500);
    t += 60_000; // new minute ignores the previous value
    expect(await client.waitForCapacity('FUTURES', 0.7)).toBe(0);
  });

  it('getCurrentPrice parses float price from ticker endpoint', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ symbol: 'BTCUSDT', price: '67432.55' }),
    );
    const client = createBinanceClient({
      fetch: mockFetch,
      log: silentLog,
    });

    const price = await client.getCurrentPrice('FUTURES', 'btcusdt');
    expect(price).toBe(67432.55);
    expect(String(mockFetch.mock.calls[0][0])).toBe(
      'https://fapi.binance.com/fapi/v1/ticker/price?symbol=BTCUSDT',
    );
  });

  it('userDataStream uses unsigned endpoint, X-MBX-APIKEY, and legacy error format', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ listenKey: 'lk-futures-1' }))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse('bad key', { status: 401 }));

    const client = createBinanceClient({
      fetch: mockFetch,
      log: silentLog,
    });

    const key = await createListenKey(client, mainnetCreds, 'FUTURES');
    expect(key).toBe('lk-futures-1');
    expect(String(mockFetch.mock.calls[0][0])).toBe(
      'https://fapi.binance.com/fapi/v1/listenKey',
    );
    expect(mockFetch.mock.calls[0][1]?.method).toBe('POST');

    await keepAlive(client, mainnetCreds, 'SPOT', 'lk-spot-1');
    expect(String(mockFetch.mock.calls[1][0])).toBe(
      'https://api.binance.com/api/v3/userDataStream?listenKey=lk-spot-1',
    );
    expect(mockFetch.mock.calls[1][1]?.method).toBe('PUT');

    await expect(
      closeListenKey(client, mainnetCreds, 'SPOT', 'lk-spot-1'),
    ).rejects.toThrow('Binance UserDataStream Error (HTTP 401): bad key');
  });

  it('tracks weights separately by environment with usedWeight() and stats().usedWeight for mainnet and stats().usedWeightTestnet for testnet', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '500' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '120' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '900' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { 'x-mbx-used-weight-1m': '75' } }));

    const client = createBinanceClient({ fetch: mockFetch, log: silentLog, now: () => 1700000000000 });

    await client.signed(mainnetCreds, 'FUTURES', 'GET', '/fapi/v2/balance');
    await client.signed(mainnetCreds, 'SPOT', 'GET', '/api/v3/account');
    await client.signed(testnetCreds, 'FUTURES', 'GET', '/fapi/v2/balance');
    await client.signed(testnetCreds, 'SPOT', 'GET', '/api/v3/account');

    expect(client.usedWeight()).toEqual({ spot: 120, futures: 500 });
    expect(client.stats().usedWeight).toEqual({ spot: 120, futures: 500 });
    expect(client.stats().usedWeightTestnet).toEqual({ spot: 75, futures: 900 });
  });

  describe('gatedFetch', () => {
    it('maps weight headers from fapi*, api*, data-api and testnet hosts to the correct market and environment', async () => {
      const cases: Array<{
        url: string;
        weight: string;
        expectedMain: { spot: number; futures: number };
        expectedTest: { spot: number; futures: number };
      }> = [
        {
          url: 'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT',
          weight: '110',
          expectedMain: { spot: 0, futures: 110 },
          expectedTest: { spot: 0, futures: 0 },
        },
        {
          url: 'https://fapi1.binance.com/fapi/v1/klines?symbol=ETHUSDT',
          weight: '220',
          expectedMain: { spot: 0, futures: 220 },
          expectedTest: { spot: 0, futures: 0 },
        },
        {
          url: 'https://demo-fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT',
          weight: '330',
          expectedMain: { spot: 0, futures: 220 },
          expectedTest: { spot: 0, futures: 330 },
        },
        {
          url: 'https://api.binance.com/api/v3/klines?symbol=BTCUSDT',
          weight: '440',
          expectedMain: { spot: 440, futures: 220 },
          expectedTest: { spot: 0, futures: 330 },
        },
        {
          url: 'https://api4.binance.com/api/v3/ticker/24hr',
          weight: '550',
          expectedMain: { spot: 550, futures: 220 },
          expectedTest: { spot: 0, futures: 330 },
        },
        {
          url: 'https://data-api.binance.vision/api/v3/klines?symbol=SOLUSDT',
          weight: '660',
          expectedMain: { spot: 660, futures: 220 },
          expectedTest: { spot: 0, futures: 330 },
        },
        {
          url: 'https://demo-api.binance.com/api/v3/klines?symbol=BTCUSDT',
          weight: '770',
          expectedMain: { spot: 660, futures: 220 },
          expectedTest: { spot: 770, futures: 330 },
        },
      ];

      let idx = 0;
      const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () => {
        const w = cases[idx++].weight;
        return jsonResponse([{ ok: true }], { headers: { 'x-mbx-used-weight-1m': w } });
      });

      const client = createBinanceClient({
        fetch: mockFetch,
        log: silentLog,
        now: () => 1700000000000,
      });

      for (const c of cases) {
        const res = await client.gatedFetch(c.url);
        expect(res.bodyUsed).toBe(false);
        expect(await res.json()).toEqual([{ ok: true }]);
        expect(client.usedWeight()).toEqual(c.expectedMain);
        expect(client.stats().usedWeight).toEqual(c.expectedMain);
        expect(client.stats().usedWeightTestnet).toEqual(c.expectedTest);
      }
    });

    it('returns a 429 response without reading the body, updates counters and delays publicGet on the same gate', async () => {
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
      const body = { code: -1003, msg: 'Too many requests' };
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse(body, { status: 429, headers: { 'retry-after': '15', 'x-mbx-used-weight-1m': '2450' } }),
        )
        .mockResolvedValueOnce(jsonResponse({ price: '100' }))
        .mockResolvedValueOnce(jsonResponse({ price: '101' }));

      const t0 = 1700000000000;
      const client = createBinanceClient({ fetch: mockFetch, log: silentLog, sleep, now: () => t0 });

      const res = await client.gatedFetch('https://fapi1.binance.com/fapi/v1/klines?symbol=BTCUSDT');
      expect(res.status).toBe(429);
      expect(res.bodyUsed).toBe(false);
      expect(await res.json()).toEqual(body);

      const st = client.stats();
      expect(st.count429).toBe(1);
      expect(st.last429At).toBe(new Date(t0).toISOString());
      expect(st.pausedUntil).toBe(new Date(t0 + 15_000).toISOString());
      expect(st.usedWeight.futures).toBe(2450);

      // Separate testnet futures gate allows immediate access
      await client.publicGet('FUTURES', '/fapi/v1/ticker/price', { symbol: 'BTCUSDT' }, { testnet: true });
      expect(sleep).not.toHaveBeenCalled();

      // Same mainnet futures gate waits for Retry-After (15 s)
      await client.publicGet('FUTURES', '/fapi/v1/ticker/price', { symbol: 'BTCUSDT' });
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(15_000);
    });

    it('unknown hosts bypass the gate without waiting or changing weight and 429 counters', async () => {
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse('limit', { status: 429, headers: { 'retry-after': '20' } }))
        .mockResolvedValueOnce(
          jsonResponse({ hello: 'world' }, { status: 429, headers: { 'x-mbx-used-weight-1m': '999', 'retry-after': '60' } }),
        );

      const client = createBinanceClient({ fetch: mockFetch, log: silentLog, sleep, now: () => 1700000000000 });

      // Block the mainnet futures gate with a 429
      await client.gatedFetch('https://fapi.binance.com/fapi/v1/exchangeInfo');
      expect(client.stats().count429).toBe(1);

      // Unknown host calls fetchFn directly, bypassing the gate
      const res = await client.gatedFetch('https://example.com/api/test', { method: 'GET' });
      expect(sleep).not.toHaveBeenCalled();
      expect(res.status).toBe(429);
      expect(res.bodyUsed).toBe(false);
      expect(await res.json()).toEqual({ hello: 'world' });
      expect(client.stats().count429).toBe(1);
      expect(client.usedWeight()).toEqual({ spot: 0, futures: 0 });
      expect(client.stats().usedWeightTestnet).toEqual({ spot: 0, futures: 0 });
    });
  });
});

describe('createFakeBinance', () => {
  const creds: ApiCreds = {
    id: 1,
    apiKey: 'k',
    apiSecret: 's',
    isTestnet: true,
  };

  it('records calls, routes publicGet/getCurrentPrice, and throws on unmatched routes', async () => {
    const fake = createFakeBinance({
      'POST /fapi/v1/order': (params) => ({ orderId: 77, symbol: params.symbol }),
      'GET /fapi/v1/ticker/price': () => ({ symbol: 'ETHUSDT', price: '3100.25' }),
      'DELETE /fapi/v1/order': () => {
        throw binanceErr(-2011, 'Unknown order sent.', 400, '/fapi/v1/order');
      },
    });

    const res = await fake.signed(creds, 'FUTURES', 'POST', '/fapi/v1/order', {
      symbol: 'ETHUSDT',
    });
    expect(res).toEqual({ orderId: 77, symbol: 'ETHUSDT' });

    const px = await fake.getCurrentPrice('FUTURES', 'ethusdt');
    expect(px).toBe(3100.25);

    await expect(
      fake.signed(creds, 'FUTURES', 'DELETE', '/fapi/v1/order', { orderId: 1 }),
    ).rejects.toMatchObject({ code: -2011, status: 400 });

    await expect(
      fake.publicGet('SPOT', '/api/v3/missing'),
    ).rejects.toThrow('fakeBinance: no route: GET /api/v3/missing');

    expect(fake.calls).toHaveLength(4);
    expect(fake.calls[0]).toEqual({
      market: 'FUTURES',
      method: 'POST',
      path: '/fapi/v1/order',
      params: { symbol: 'ETHUSDT' },
    });
  });
});

describe('formatParamValue', () => {
  it('never emits exponent notation for numbers', () => {
    expect(formatParamValue(1e-7)).toBe('0.0000001');
    expect(formatParamValue(0.123)).toBe('0.123');
    expect(formatParamValue('0.10000000')).toBe('0.10000000');
  });
});
