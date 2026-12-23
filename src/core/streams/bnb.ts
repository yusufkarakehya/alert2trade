import { BINANCE_REST_URLS, type BinanceClient } from '../binance/client.js';
import type { Logger } from '../log.js';

export const DEFAULT_BNB_PRICE = 650.0;
const DEFAULT_UPDATE_INTERVAL_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;

export interface BnbTracker {
  start(): void;
  stop(): void;
  price(): number;
  convertToUsdt(amount: unknown, asset?: unknown): number;
  updatePrice(): Promise<void>;
}

export interface CreateBnbTrackerOptions {
  fetch?: typeof fetch;
  binance?: Pick<BinanceClient, 'getCurrentPrice'>;
  restBaseUrl?: string;
  intervalMs?: number;
  now?: () => number;
  initialPrice?: number;
}

/**
 * Converts fees to USDT (matches stream-service/bnb-tracker.js:42-49 exactly).
 */
export function convertFeeToUsdt(
  amount: unknown,
  asset: unknown,
  bnbPrice = DEFAULT_BNB_PRICE,
): number {
  const val = Math.abs(parseFloat(String(amount ?? 0)) || 0);
  const upperAsset = String(asset || 'USDT').toUpperCase();
  if (upperAsset === 'BNB') {
    const px = Number.isFinite(bnbPrice) && bnbPrice > 0 ? bnbPrice : DEFAULT_BNB_PRICE;
    return val * px;
  }
  return val;
}

/** Spot fill fee. Convert at the trade price if deducted from the purchased coin. */
export function spotFeeToUsdt(report: any, bnbPrice: number): number {
  const asset = String(report.N || 'USDT').toUpperCase();
  const fee = convertFeeToUsdt(report.n, asset, bnbPrice);
  const isBase = asset !== 'BNB' && String(report.s ?? '').startsWith(asset);
  return isBase ? fee * (parseFloat(String(report.L ?? 0)) || 0) : fee;
}

export function createBnbTracker(
  log: Logger,
  opts: CreateBnbTrackerOptions = {},
): BnbTracker {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const binance = opts.binance;
  const restBaseUrl = (opts.restBaseUrl ?? BINANCE_REST_URLS.mainnet.FUTURES).replace(/\/+$/, '');
  const intervalMs = opts.intervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
  const now = opts.now ?? Date.now;

  let currentPrice = opts.initialPrice ?? DEFAULT_BNB_PRICE;
  let lastUpdated = 0;
  let started = false;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function updatePrice(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    try {
      let nextPrice: number;
      if (binance) {
        nextPrice = await binance.getCurrentPrice('FUTURES', 'BNBUSDT');
      } else {
        const url = `${restBaseUrl}/fapi/v1/ticker/price?symbol=BNBUSDT`;
        const res = await fetchFn(url, {
          method: 'GET',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as { price?: string | number };
        nextPrice = parseFloat(String(data?.price ?? ''));
      }

      if (Number.isFinite(nextPrice) && nextPrice > 0) {
        currentPrice = nextPrice;
        lastUpdated = now();
        log.info({ price: currentPrice }, `[BnbTracker] BNBUSDT price updated: ${currentPrice} USDT`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(
        { price: currentPrice, err },
        `[BnbTracker] Failed to update BNB price, using last known price (${currentPrice}): ${msg}`,
      );
    } finally {
      inFlight = false;
    }
  }

  function start(): void {
    if (started) return;
    started = true;
    void updatePrice();
    timer = setInterval(() => {
      if (!started) return;
      void updatePrice();
    }, intervalMs);
  }

  function stop(): void {
    started = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function price(): number {
    if (started && !inFlight && now() - lastUpdated > intervalMs) {
      void updatePrice();
    }
    return currentPrice;
  }

  function convertToUsdt(amount: unknown, asset?: unknown): number {
    return convertFeeToUsdt(amount, asset, price());
  }

  return {
    start,
    stop,
    price,
    convertToUsdt,
    updatePrice,
  };
}
