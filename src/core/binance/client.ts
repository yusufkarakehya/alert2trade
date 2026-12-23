import { randomUUID } from 'node:crypto';
import type { Logger } from '../log.js';
import type { ApiCreds, Market } from '../trading/types.js';
import { signPayload } from './sign.js';

const REQUEST_TIMEOUT_MS = 10_000;
/** Binance per-IP REQUEST_WEIGHT limits per minute (exchangeInfo.rateLimits). */
export const WEIGHT_LIMITS: Record<Market, number> = { FUTURES: 2400, SPOT: 6000 };
/** Log a warning at this ratio. */
const WEIGHT_WARN_RATIO = 0.8;
/** At this ratio defer expensive GETs (symbol-free lists) until minute end. Orders unaffected. */
const WEIGHT_SOFT_PAUSE_RATIO = 0.9;
const WEIGHT_WARN_LOG_EVERY_MS = 30_000;
/** Wait time for 429/418 without Retry-After. */
const RATE_LIMIT_429_PAUSE_MS = 30_000;
const IP_BAN_418_PAUSE_MS = 120_000;
const MAX_GATE_WAIT_MS = 5 * 60_000;

/** List endpoints costing 40-80 weight without a symbol or frequently queried by the dashboard. */
const HEAVY_WITHOUT_SYMBOL = new Set([
  '/fapi/v1/openOrders',
  '/fapi/v1/openAlgoOrders',
  '/api/v3/openOrders',
  '/fapi/v2/positionRisk',
]);
const ALWAYS_HEAVY = new Set(['/fapi/v2/balance']);

function isHeavyRequest(method: string, path: string, params?: Record<string, unknown>): boolean {
  if (method !== 'GET') return false;
  if (ALWAYS_HEAVY.has(path)) return true;
  return HEAVY_WITHOUT_SYMBOL.has(path) && !(params && params.symbol);
}

const PROXY_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const BINANCE_REST_URLS = {
  mainnet: {
    FUTURES: 'https://fapi.binance.com',
    SPOT: 'https://api.binance.com',
  },
  testnet: {
    FUTURES: 'https://demo-fapi.binance.com',
    SPOT: 'https://demo-api.binance.com',
  },
} as const;

export interface BinanceClientStats {
  usedWeight: { spot: number; futures: number };
  usedWeightTestnet: { spot: number; futures: number };
  limits: { spot: number; futures: number };
  count429: number;
  count418: number;
  last429At: string | null;
  last418At: string | null;
  capacityWaits: number;
  capacityWaitMs: number;
  pausedUntil: string | null;
  since: string;
}

export class BinanceError extends Error {
  code?: number;
  status: number;
  endpoint: string;
  body: string;

  constructor(
    message: string,
    opts: { status: number; endpoint: string; body: string; code?: number },
  ) {
    super(message);
    this.name = 'BinanceError';
    this.status = opts.status;
    this.endpoint = opts.endpoint;
    this.body = opts.body;
    if (opts.code !== undefined) {
      this.code = opts.code;
    }
  }
}

/** Short user-facing reason. For Binance errors, show only Binance's message. */
export function reasonOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return err instanceof BinanceError ? (/"msg":"([^"]+)"/.exec(message)?.[1] ?? message) : message;
}

/** Order receipt unknown. User should check Binance. */
export class OrderUnknownError extends Error {
  constructor(
    symbol: string,
    clientOrderId: string,
    /** Exchange does not recognize the order. Likely never arrived but may appear late. */
    readonly notFound = false,
  ) {
    super(`Order status unknown (${symbol}). Not retried; check your Binance account. Order ID: ${clientOrderId}`);
    this.name = 'OrderUnknownError';
  }
}

/** Order endpoints and the field for our generated ID. */
const ORDER_ID_FIELD: Record<string, string> = {
  '/api/v3/order': 'newClientOrderId',
  '/fapi/v1/order': 'newClientOrderId',
  '/fapi/v1/algoOrder': 'clientAlgoId',
  '/api/v3/order/oco': 'listClientOrderId',
};
const UNANSWERED_LOOKUP_DELAYS_MS = [500, 1500, 3000];

/** No response or exchange reports unknown outcome. Order may have executed. */
function isAmbiguous(err: unknown): boolean {
  if (!(err instanceof BinanceError)) return true;
  return err.status >= 500 || err.code === -1006 || err.code === -1007;
}

export interface BinanceClient {
  signed(
    creds: ApiCreds,
    market: Market,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    params?: Record<string, unknown>,
  ): Promise<any>;
  publicGet(
    market: Market,
    path: string,
    params?: Record<string, unknown>,
    opts?: { viaProxy?: boolean; testnet?: boolean },
  ): Promise<any>;
  userDataStream(
    creds: ApiCreds,
    market: Market,
    method: 'POST' | 'PUT' | 'DELETE',
    listenKey?: string,
  ): Promise<any>;
  /** Binance time minus local time (ms), reused for subsequent signed requests. */
  syncClock(market: Market, testnet: boolean): Promise<number>;
  /** testnet: prices differ from mainnet. Use testnet prices for testnet trades. */
  getCurrentPrice(market: Market, symbol: string, testnet?: boolean): Promise<number>;
  usedWeight(): { spot: number; futures: number };
  /**
   * For batch work (engine distribution), if this minute's weight exceeds fraction `ratio` of the limit
   * or a 429/418 wait is active, wait for the window to open. Return ms waited.
   */
  waitForCapacity(market: Market, ratio: number): Promise<number>;
  /** Counters for admin health screen. */
  stats(): BinanceClientStats;
  /**
   * Route direct engine requests to Binance (klines, exchangeInfo, fundingRate...)
   * through shared weight and 429/418 checks. Return the response unchanged without reading its body.
   */
  gatedFetch: typeof fetch;
}

export interface CreateBinanceClientOptions {
  fetch?: typeof fetch;
  proxyUrl?: string;
  proxyKey?: string;
  log: Logger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function getBaseUrl(market: Market, isTestnet: boolean): string {
  const env = isTestnet ? BINANCE_REST_URLS.testnet : BINANCE_REST_URLS.mainnet;
  return market === 'FUTURES' ? env.FUTURES : env.SPOT;
}

function parseBinanceErrorCode(body: string): number | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    if (parsed && typeof parsed === 'object' && typeof parsed.code === 'number') {
      return parsed.code;
    }
  } catch {
    // Response body is not JSON
  }
  return undefined;
}

function buildQueryParams(params?: Record<string, unknown>): string {
  if (!params) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    parts.push(`${key}=${encodeURIComponent(formatParamValue(value))}`);
  }
  return parts.join('&');
}

/** Format numbers as plain decimals accepted by Binance (1e-7 → "0.0000001"). */
export function formatParamValue(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const s = String(value);
    if (!/e/i.test(s)) return s;
    return value.toFixed(20).replace(/\.?0+$/, '');
  }
  return String(value);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Derive Binance market and environment from URL host.
 * Return null for unknown hosts or invalid URLs (skip gate).
 */
function classifyBinanceUrl(
  rawUrl: string,
): { market: Market; testnet: boolean; path: string } | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (/^fapi[a-z0-9-]*\.binance\.com$/.test(host)) {
    return { market: 'FUTURES', testnet: false, path: u.pathname };
  }
  if (host === 'demo-fapi.binance.com') {
    return { market: 'FUTURES', testnet: true, path: u.pathname };
  }
  if (/^api[1-4]?\.binance\.com$/.test(host) || host === 'data-api.binance.vision') {
    return { market: 'SPOT', testnet: false, path: u.pathname };
  }
  if (host === 'demo-api.binance.com') {
    return { market: 'SPOT', testnet: true, path: u.pathname };
  }
  return null;
}

export function createBinanceClient(
  opts: CreateBinanceClientOptions,
): BinanceClient {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const { log, proxyUrl, proxyKey } = opts;

  const weights = {
    main: { spot: 0, futures: 0 },
    test: { spot: 0, futures: 0 },
  };
  const counters = {
    count429: 0,
    count418: 0,
    last429At: 0,
    last418At: 0,
    capacityWaits: 0,
    capacityWaitMs: 0,
    since: now(),
  };

  /**
   * Shared gate per market and mainnet/testnet. On 429/418 ALL requests wait
   * as long as Binance specifies (persistent requests extend the IP ban). Above 90% weight,
   * defer only expensive list GETs until minute end. Orders proceed immediately.
   */
  const clockOffset = new Map<string, number>();
  const gates = new Map<string, { hardUntil: number; softUntil: number; weight: number; minute: number }>();
  let lastWarnAt = 0;
  const gateKey = (market: Market, testnet: boolean) => `${market}:${testnet ? 'test' : 'main'}`;
  const gateOf = (key: string) => {
    let g = gates.get(key);
    if (!g) {
      g = { hardUntil: 0, softUntil: 0, weight: 0, minute: 0 };
      gates.set(key, g);
    }
    return g;
  };

  async function waitGate(key: string, heavy: boolean): Promise<void> {
    const g = gates.get(key);
    if (!g) return;
    const until = Math.max(g.hardUntil, heavy ? g.softUntil : 0);
    const waitMs = Math.min(until - now(), MAX_GATE_WAIT_MS);
    if (waitMs > 0) await sleep(waitMs);
  }

  function recordWeight(market: Market, path: string, headers: Headers, key: string): void {
    const usedWeightHeader = headers.get('x-mbx-used-weight-1m');
    if (!usedWeightHeader) return;

    const currentWeight = parseInt(usedWeightHeader, 10);
    if (Number.isNaN(currentWeight)) return;

    const bucket = key.endsWith(':test') ? weights.test : weights.main;
    if (market === 'FUTURES') {
      bucket.futures = currentWeight;
    } else {
      bucket.spot = currentWeight;
    }

    const limit = WEIGHT_LIMITS[market];
    const gate = gateOf(key);
    gate.weight = currentWeight;
    gate.minute = Math.floor(now() / 60_000);
    if (currentWeight >= limit * WEIGHT_SOFT_PAUSE_RATIO) {
      // Weight window resets at the start of each minute
      gateOf(key).softUntil = (Math.floor(now() / 60_000) + 1) * 60_000 + 500;
    }
    if (currentWeight >= limit * WEIGHT_WARN_RATIO && now() - lastWarnAt >= WEIGHT_WARN_LOG_EVERY_MS) {
      lastWarnAt = now();
      log.warn(
        { market, path, usedWeight: currentWeight, limit },
        `[Binance RateLimit WARNING] High 1m weight: ${currentWeight} / ${limit} (${path})`,
      );
    }
  }

  function retryAfterMs(headers: Headers, fallbackMs: number): number {
    const sec = Number(headers.get('retry-after'));
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : fallbackMs;
  }

  /** Update shared gate wait and counters on 429/418 without reading the body. */
  function recordRateLimit(market: Market, path: string, res: Response, key: string): void {
    if (res.status !== 429 && res.status !== 418) return;
    const banned = res.status === 418;
    if (banned) {
      counters.count418++;
      counters.last418At = now();
    } else {
      counters.count429++;
      counters.last429At = now();
    }
    const pauseMs = retryAfterMs(res.headers, banned ? IP_BAN_418_PAUSE_MS : RATE_LIMIT_429_PAUSE_MS);
    const g = gateOf(key);
    g.hardUntil = Math.max(g.hardUntil, now() + pauseMs);
    log.error(
      { market, path, status: res.status, pauseMs },
      banned
        ? `[Binance RateLimit 418] IP temporarily banned! All ${market} requests paused for ${Math.round(pauseMs / 1000)}s.`
        : `[Binance RateLimit 429] Rate limit exceeded! All ${market} requests paused for ${Math.round(pauseMs / 1000)}s.`,
    );
  }

  async function handleStandardResponse(
    market: Market,
    path: string,
    res: Response,
    key: string,
  ): Promise<any> {
    const body = await res.text();
    recordWeight(market, path, res.headers, key);
    recordRateLimit(market, path, res, key);

    if (res.status < 200 || res.status >= 300) {
      throw new BinanceError(
        `Binance API Error (${path}) HTTP ${res.status}: ${body}`,
        {
          status: res.status,
          endpoint: path,
          body,
          code: parseBinanceErrorCode(body),
        },
      );
    }

    return body ? JSON.parse(body) : {};
  }

  const gatedFetch: typeof fetch = async (input, init) => {
    const target = classifyBinanceUrl(extractRequestUrl(input));
    if (!target) {
      return fetchFn(input, init);
    }
    const key = gateKey(target.market, target.testnet);
    await waitGate(key, false);
    const res = await fetchFn(input, init);
    recordWeight(target.market, target.path, res.headers, key);
    recordRateLimit(target.market, target.path, res, key);
    return res;
  };

  async function signedOnce(
    creds: ApiCreds,
    market: Market,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    params?: Record<string, unknown>,
  ): Promise<any> {
    // Wait at the gate before signing to avoid exceeding recvWindow
    const key = gateKey(market, creds.isTestnet);
    await waitGate(key, isHeavyRequest(method, path, params));
    const timestamp = now() + (clockOffset.get(key) ?? 0);
    const extraQuery = buildQueryParams(params);
    const queryString = extraQuery
      ? `timestamp=${timestamp}&${extraQuery}`
      : `timestamp=${timestamp}`;

    const signature = encodeURIComponent(signPayload(creds.apiSecret, queryString));
    const baseUrl = getBaseUrl(market, creds.isTestnet);
    const fullUrl = `${baseUrl}${path}?${queryString}&signature=${signature}`;

    const res = await fetchFn(fullUrl, {
      method,
      headers: {
        'X-MBX-APIKEY': creds.apiKey,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    return handleStandardResponse(market, path, res, key);
  }

  /** Binance clock offset (ms), measured at startup and on -1021 for signed requests. */
  async function syncClock(market: Market, testnet: boolean): Promise<number> {
    const before = now();
    const res = await publicGet(market, market === 'FUTURES' ? '/fapi/v1/time' : '/api/v3/time', undefined, { testnet });
    const offset = Math.round(Number(res.serverTime) - (before + now()) / 2);
    if (!Number.isFinite(offset)) throw new Error('Could not read Binance server time.');
    clockOffset.set(gateKey(market, testnet), offset);
    return offset;
  }

  async function signed(
    creds: ApiCreds,
    market: Market,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    params?: Record<string, unknown>,
  ): Promise<any> {
    const idField = method === 'POST' ? ORDER_ID_FIELD[path] : undefined;
    const sent = idField && !params?.[idField] ? { ...params, [idField]: `sb-${randomUUID().slice(0, 30)}` } : params;
    try {
      return await signedOnce(creds, market, method, path, sent);
    } catch (err) {
      if (err instanceof BinanceError && err.code === -1021) {
        // Clock skew means definite rejection. Safe to correct and resend once.
        await syncClock(market, creds.isTestnet);
        return signedOnce(creds, market, method, path, sent);
      }
      if (!idField || !isAmbiguous(err)) throw err;
      return findUnansweredOrder(creds, market, path, sent as Record<string, unknown>, idField);
    }
  }

  /** NEVER RESEND an unanswered order. Query Binance with its original ID. */
  async function findUnansweredOrder(
    creds: ApiCreds,
    market: Market,
    path: string,
    params: Record<string, unknown>,
    idField: string,
  ): Promise<any> {
    const id = String(params[idField]);
    const symbol = params.symbol;
    const isList = idField === 'listClientOrderId';
    let missing = 0;
    for (const wait of UNANSWERED_LOOKUP_DELAYS_MS) {
      await sleep(wait);
      try {
        const order = await signedOnce(creds, market, 'GET', isList ? '/api/v3/orderList' : path, {
          ...(isList ? {} : { symbol }),
          [idField === 'clientAlgoId' ? 'clientAlgoId' : 'origClientOrderId']: id,
        });
        log.warn({ path, symbol, id }, '[Binance] Unanswered order found on exchange.');
        if (market === 'SPOT' && !isList && Number(order?.executedQty) > 0) {
          // Query response lacks fees needed for TP/SL quantity.
          const trades = await signedOnce(creds, 'SPOT', 'GET', '/api/v3/myTrades', { symbol, orderId: order.orderId }).catch(() => null);
          if (Array.isArray(trades) && trades.length > 0) order.fills = trades;
        }
        return order;
      } catch (err) {
        if (err instanceof BinanceError && err.code === -2013) missing++;
      }
    }
    // "Order missing" is inconclusive because orders can appear late. Reconciliation determines the outcome.
    throw new OrderUnknownError(String(symbol), id, missing === UNANSWERED_LOOKUP_DELAYS_MS.length);
  }

  async function publicGet(
    market: Market,
    path: string,
    params?: Record<string, unknown>,
    reqOpts?: { viaProxy?: boolean; testnet?: boolean },
  ): Promise<any> {
    const key = gateKey(market, Boolean(reqOpts?.testnet));
    await waitGate(key, false);
    const baseUrl = getBaseUrl(market, Boolean(reqOpts?.testnet));
    const qs = buildQueryParams(params);
    const sep = path.includes('?') ? '&' : '?';
    const targetUrl = qs ? `${baseUrl}${path}${sep}${qs}` : `${baseUrl}${path}`;

    let requestUrl = targetUrl;
    const headers: Record<string, string> = {};

    if (reqOpts?.viaProxy && proxyUrl) {
      const proxySep = proxyUrl.includes('?') ? '&' : '?';
      requestUrl = `${proxyUrl}${proxySep}url=${encodeURIComponent(targetUrl)}`;
      headers['User-Agent'] = PROXY_USER_AGENT;
      headers['Accept'] = 'application/json';
      if (proxyKey) {
        headers['x-proxy-key'] = proxyKey;
      }
    }

    const res = await fetchFn(requestUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    return handleStandardResponse(market, path, res, key);
  }

  async function userDataStream(
    creds: ApiCreds,
    market: Market,
    method: 'POST' | 'PUT' | 'DELETE',
    listenKey?: string,
  ): Promise<any> {
    const key = gateKey(market, creds.isTestnet);
    await waitGate(key, false);
    const baseUrl = getBaseUrl(market, creds.isTestnet);
    const path =
      market === 'FUTURES' ? '/fapi/v1/listenKey' : '/api/v3/userDataStream';
    let fullUrl = `${baseUrl}${path}`;

    if ((method === 'PUT' || method === 'DELETE') && listenKey) {
      fullUrl += `?listenKey=${encodeURIComponent(listenKey)}`;
    }

    const res = await fetchFn(fullUrl, {
      method,
      headers: {
        'X-MBX-APIKEY': creds.apiKey,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const body = await res.text();
    recordWeight(market, path, res.headers, key);

    if (res.status < 200 || res.status >= 300) {
      throw new BinanceError(
        `Binance UserDataStream Error (HTTP ${res.status}): ${body}`,
        {
          status: res.status,
          endpoint: path,
          body,
          code: parseBinanceErrorCode(body),
        },
      );
    }

    return body ? JSON.parse(body) : {};
  }

  async function getCurrentPrice(
    market: Market,
    symbol: string,
    testnet = false,
  ): Promise<number> {
    const path =
      market === 'FUTURES' ? '/fapi/v1/ticker/price' : '/api/v3/ticker/price';
    const data = await publicGet(
      market,
      path,
      { symbol: symbol.toUpperCase() },
      { testnet },
    );
    return parseFloat(String(data.price));
  }

  async function waitForCapacity(market: Market, ratio: number): Promise<number> {
    const t = now();
    const minute = Math.floor(t / 60_000);
    let until = 0;
    for (const [key, g] of gates) {
      if (!key.startsWith(`${market}:`)) continue;
      if (g.hardUntil > t) until = Math.max(until, g.hardUntil);
      // Weight resets each minute. Ignore the previous minute's value
      if (g.minute === minute && g.weight >= WEIGHT_LIMITS[market] * ratio) {
        until = Math.max(until, (minute + 1) * 60_000 + 500);
      }
    }
    const waitMs = Math.min(until - t, MAX_GATE_WAIT_MS);
    if (waitMs <= 0) return 0;
    counters.capacityWaits++;
    counters.capacityWaitMs += waitMs;
    await sleep(waitMs);
    return waitMs;
  }

  function stats(): BinanceClientStats {
    const t = now();
    let paused = 0;
    for (const g of gates.values()) if (g.hardUntil > t) paused = Math.max(paused, g.hardUntil);
    const iso = (ms: number) => (ms > 0 ? new Date(ms).toISOString() : null);
    return {
      usedWeight: { spot: weights.main.spot, futures: weights.main.futures },
      usedWeightTestnet: { spot: weights.test.spot, futures: weights.test.futures },
      limits: { spot: WEIGHT_LIMITS.SPOT, futures: WEIGHT_LIMITS.FUTURES },
      count429: counters.count429,
      count418: counters.count418,
      last429At: iso(counters.last429At),
      last418At: iso(counters.last418At),
      capacityWaits: counters.capacityWaits,
      capacityWaitMs: counters.capacityWaitMs,
      pausedUntil: iso(paused),
      since: new Date(counters.since).toISOString(),
    };
  }

  function usedWeight(): { spot: number; futures: number } {
    return { spot: weights.main.spot, futures: weights.main.futures };
  }

  return {
    signed,
    publicGet,
    syncClock,
    userDataStream,
    getCurrentPrice,
    usedWeight,
    waitForCapacity,
    stats,
    gatedFetch,
  };
}
