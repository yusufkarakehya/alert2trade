import { generateKeyPairSync, verify } from 'node:crypto';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { createBinanceClient, OrderUnknownError } from '../../src/core/binance/client.js';

const log = pino({ level: 'silent' });
const creds = { id: 1, apiKey: 'k', apiSecret: 's', isTestnet: true };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const buy = { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1' };

function setup(handler: (method: string, url: URL) => Response) {
  const calls: { method: string; url: URL }[] = [];
  const fetch = vi.fn(async (u: any, init: any) => {
    const url = new URL(String(u));
    calls.push({ method: init.method, url });
    return handler(init.method, url);
  });
  return { calls, client: createBinanceClient({ fetch: fetch as any, log, sleep: async () => {} }) };
}
const posts = (c: { method: string }[]) => c.filter((x) => x.method === 'POST').length;

it('Ed25519 signature verifies with the public key and goes only to the demo address', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { calls, client } = setup(() => json({}));
  const c = { ...creds, apiSecret: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
  for (let i = 0; i < 20; i++) await client.signed(c, 'SPOT', 'GET', '/api/v3/account', { i });
  for (const { url } of calls) {
    expect(url.host).toBe('demo-api.binance.com');
    const [query] = url.search.slice(1).split('&signature=');
    expect(verify(null, Buffer.from(query), publicKey, Buffer.from(url.searchParams.get('signature')!, 'base64'))).toBe(true);
  }
});

it('an unanswered order is not resent; if found on the exchange it returns with its fee', async () => {
  const { calls, client } = setup((m, url) => {
    if (m === 'POST') throw new TypeError('fetch failed');
    if (url.pathname.endsWith('myTrades')) return json([{ commission: '0.001', commissionAsset: 'BTC' }]);
    return json({ orderId: 5, executedQty: '1', status: 'FILLED' });
  });
  const r = await client.signed(creds, 'SPOT', 'POST', '/api/v3/order', buy);
  expect(r).toMatchObject({ orderId: 5, fills: [{ commission: '0.001' }] });
  expect(posts(calls)).toBe(1);
  expect(calls[1].url.searchParams.get('origClientOrderId')).toBe(calls[0].url.searchParams.get('newClientOrderId'));
});

it('an order unknown to the exchange is still not final: returns "status unknown"', async () => {
  const missing = setup((m) => (m === 'POST' ? json({ code: -1007 }, 504) : json({ code: -2013 }, 400)));
  await expect(missing.client.signed(creds, 'SPOT', 'POST', '/api/v3/order', buy)).rejects.toMatchObject({ name: 'OrderUnknownError', notFound: true });
  const offline = setup(() => {
    throw new TypeError('fetch failed');
  });
  await expect(offline.client.signed(creds, 'SPOT', 'POST', '/api/v3/order', buy)).rejects.toBeInstanceOf(OrderUnknownError);
  expect(posts(missing.calls) + posts(offline.calls)).toBe(2);
});

it('a definite rejection is not queried; on a clock error the clock is fixed and the order is sent once more', async () => {
  const rejected = setup(() => json({ code: -2010 }, 400));
  await expect(rejected.client.signed(creds, 'SPOT', 'POST', '/api/v3/order', buy)).rejects.toMatchObject({ code: -2010 });
  expect(rejected.calls).toHaveLength(1);

  let n = 0;
  const skewed = setup((m) => (m === 'GET' ? json({ serverTime: Date.now() + 90_000 }) : n++ ? json({ orderId: 1 }) : json({ code: -1021 }, 400)));
  await skewed.client.signed(creds, 'SPOT', 'POST', '/api/v3/order', buy);
  const ts = Number(skewed.calls[2].url.searchParams.get('timestamp'));
  expect(ts - Date.now()).toBeGreaterThan(80_000);
});

it('an unanswered OCO is not resent; it is looked up by its list id', async () => {
  const t = setup((m) => {
    if (m === 'POST') throw new TypeError('fetch failed');
    return json({ orderListId: 7 });
  });
  const oco = { symbol: 'BTCUSDT', side: 'SELL', quantity: '1', listClientOrderId: 'sb1-a-l1' };
  expect(await t.client.signed(creds, 'SPOT', 'POST', '/api/v3/order/oco', oco)).toEqual({ orderListId: 7 });
  expect(t.calls.map((c) => [c.method, c.url.pathname])).toEqual([['POST', '/api/v3/order/oco'], ['GET', '/api/v3/orderList']]);
  expect(t.calls[1].url.searchParams.get('origClientOrderId')).toBe('sb1-a-l1');
});
