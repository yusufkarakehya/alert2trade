import type { Logger } from '../log.js';
import type { Market } from '../trading/types.js';
import type { BinanceClient } from './client.js';

export interface SymbolFilters {
  tickSize: string;
  stepSize: string;
  minNotional: number;
  minQty: string;
  pricePrecision: number;
  quantityPrecision: number;
  status: string;
}

export interface MarketExchangeInfoRefreshResult {
  success: true;
  market: Market;
  count: number;
  lastUpdated: number;
}

export interface ExchangeInfoService {
  /**
   * testnet: symbol rules can differ from mainnet (e.g. BTCUSDT futures quantity step
   * 0.0001 on testnet, 0.001 on mainnet). Trades using testnet keys must use testnet rules.
   */
  getSymbolFilters(market: Market, symbol: string, testnet?: boolean): Promise<SymbolFilters | null>;
  getFuturesSymbolFilters(symbol: string, testnet?: boolean): Promise<SymbolFilters | null>;
  getSpotSymbolFilters(symbol: string, testnet?: boolean): Promise<SymbolFilters | null>;
  refreshAll(): Promise<{
    futures: MarketExchangeInfoRefreshResult;
    spot: MarketExchangeInfoRefreshResult;
  }>;
}

interface RawBinanceFilter {
  filterType?: string;
  tickSize?: string;
  stepSize?: string;
  minQty?: string;
  notional?: string;
  minNotional?: string;
}

interface RawBinanceSymbol {
  symbol: string;
  status?: string;
  pricePrecision?: number;
  quantityPrecision?: number;
  filters?: RawBinanceFilter[];
}

function getPrecisionFromStep(stepStr: string | number | undefined): number {
  if (stepStr === undefined || stepStr === null || stepStr === '') return 0;
  const str = String(stepStr).trim().toLowerCase();
  const expIdx = str.indexOf('e-');
  if (expIdx !== -1) {
    const mantissa = str.slice(0, expIdx);
    const exp = parseInt(str.slice(expIdx + 2), 10);
    const dot = mantissa.indexOf('.');
    const mantissaDecimals =
      dot === -1 ? 0 : mantissa.slice(dot + 1).replace(/0+$/, '').length;
    return (Number.isNaN(exp) ? 0 : exp) + mantissaDecimals;
  }
  const dot = str.indexOf('.');
  if (dot === -1) return 0;
  const decimals = str.slice(dot + 1).replace(/0+$/, '');
  return decimals.length;
}

export function precisionRound(value: number, step: string | number): number {
  const stepStr = String(step);
  const stepNum = parseFloat(stepStr);
  if (!Number.isFinite(stepNum) || stepNum <= 0) {
    return value;
  }

  const precision = Math.min(Math.max(getPrecisionFromStep(stepStr), 0), 20);
  const rigged = Math.round(value / stepNum) * stepNum;
  const rounded = Number(rigged.toFixed(precision));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Round quantity DOWN to step size to keep sales within balance (-2010).
 * Small floating-point tolerance: 0.3/0.1 = 2.9999999 -> 3.
 */
export function precisionFloor(value: number, step: string | number): number {
  const stepStr = String(step);
  const stepNum = parseFloat(stepStr);
  if (!Number.isFinite(stepNum) || stepNum <= 0) {
    return value;
  }
  const precision = Math.min(Math.max(getPrecisionFromStep(stepStr), 0), 20);
  const floored = Math.floor(value / stepNum + 1e-9) * stepNum;
  const rounded = Number(floored.toFixed(precision));
  return Object.is(rounded, -0) ? 0 : rounded;
}

const UNKNOWN_SYMBOL_REFRESH_COOLDOWN_MS = 60_000;
const MAX_MISSING_SYMBOLS = 5_000;

export function createExchangeInfo(
  client: BinanceClient,
  log: Logger,
): ExchangeInfoService {
  // Environment key: "FUTURES", "SPOT" (mainnet) or "FUTURES:testnet", "SPOT:testnet".
  // Populate testnet cache only when a testnet trade needs it.
  type EnvKey = string;
  const envKey = (market: Market, testnet: boolean): EnvKey => (testnet ? `${market}:testnet` : market);
  const cache: Record<EnvKey, Record<string, SymbolFilters>> = {};
  const lastUpdated: Record<EnvKey, number> = {};
  const missingSymbols: Record<EnvKey, Set<string>> = {};
  const inFlight: Record<EnvKey, Promise<MarketExchangeInfoRefreshResult> | null> = {};

  async function refreshMarket(
    market: Market,
    testnet = false,
  ): Promise<MarketExchangeInfoRefreshResult> {
    const env = envKey(market, testnet);
    if (inFlight[env]) {
      return inFlight[env]!;
    }

    const promise = (async (): Promise<MarketExchangeInfoRefreshResult> => {
      const path =
        market === 'FUTURES' ? '/fapi/v1/exchangeInfo' : '/api/v3/exchangeInfo';
      const info = (await client.publicGet(market, path, undefined, { testnet })) as {
        symbols?: RawBinanceSymbol[];
      };

      const newCache: Record<string, SymbolFilters> = {};

      if (info && Array.isArray(info.symbols)) {
        for (const s of info.symbols) {
          let tickSize = '0.01';
          let stepSize = '0.001';
          let minNotional = 5.0;
          let minQty = '0.001';

          if (Array.isArray(s.filters)) {
            for (const f of s.filters) {
              if (f.filterType === 'PRICE_FILTER') {
                if (f.tickSize) tickSize = f.tickSize;
              } else if (f.filterType === 'LOT_SIZE') {
                if (f.stepSize) stepSize = f.stepSize;
                if (f.minQty) minQty = f.minQty;
              } else if (f.filterType === 'MIN_NOTIONAL') {
                if (f.notional) minNotional = parseFloat(f.notional);
                else if (f.minNotional) minNotional = parseFloat(f.minNotional);
              } else if (f.filterType === 'NOTIONAL') {
                if (f.minNotional) minNotional = parseFloat(f.minNotional);
              }
            }
          }

          const pricePrecision =
            typeof s.pricePrecision === 'number'
              ? s.pricePrecision
              : getPrecisionFromStep(tickSize) || 2;
          const quantityPrecision =
            typeof s.quantityPrecision === 'number'
              ? s.quantityPrecision
              : getPrecisionFromStep(stepSize) || 3;

          newCache[s.symbol] = {
            tickSize,
            stepSize,
            minNotional,
            minQty,
            pricePrecision,
            quantityPrecision,
            status: s.status || 'TRADING',
          };
        }
      }

      cache[env] = newCache;
      lastUpdated[env] = Date.now();
      missingSymbols[env] = new Set<string>();

      const result: MarketExchangeInfoRefreshResult = {
        success: true,
        market,
        count: Object.keys(newCache).length,
        lastUpdated: lastUpdated[env],
      };

      log.info(
        { market, testnet, count: result.count },
        `ExchangeInfo cache refreshed for ${env}`,
      );

      return result;
    })();

    inFlight[env] = promise;
    try {
      return await promise;
    } finally {
      inFlight[env] = null;
    }
  }

  async function getSymbolFilters(
    market: Market,
    symbol: string,
    testnet = false,
  ): Promise<SymbolFilters | null> {
    const normalizedSymbol = (symbol || '').toUpperCase();
    if (!normalizedSymbol) return null;
    const env = envKey(market, testnet);
    const missing = (missingSymbols[env] ??= new Set<string>());

    const existing = cache[env]?.[normalizedSymbol];
    if (existing) {
      return existing;
    }

    if (missing.has(normalizedSymbol)) {
      return null;
    }

    // Unknown symbols fetch full exchangeInfo (spot weight 20). To prevent random symbols
    // from exhausting shared IP weight, skip refresh within 60 seconds of the last one.
    if (lastUpdated[env] && Date.now() - lastUpdated[env] < UNKNOWN_SYMBOL_REFRESH_COOLDOWN_MS) {
      if (missing.size < MAX_MISSING_SYMBOLS) missing.add(normalizedSymbol);
      return null;
    }

    await refreshMarket(market, testnet);

    const refreshed = cache[env]?.[normalizedSymbol];
    if (refreshed) {
      return refreshed;
    }

    const missingNow = (missingSymbols[env] ??= new Set<string>());
    if (missingNow.size < MAX_MISSING_SYMBOLS) missingNow.add(normalizedSymbol);
    return null;
  }

  async function getFuturesSymbolFilters(
    symbol: string,
    testnet = false,
  ): Promise<SymbolFilters | null> {
    return getSymbolFilters('FUTURES', symbol, testnet);
  }

  async function getSpotSymbolFilters(
    symbol: string,
    testnet = false,
  ): Promise<SymbolFilters | null> {
    return getSymbolFilters('SPOT', symbol, testnet);
  }

  async function refreshAll(): Promise<{
    futures: MarketExchangeInfoRefreshResult;
    spot: MarketExchangeInfoRefreshResult;
  }> {
    const futures = await refreshMarket('FUTURES');
    const spot = await refreshMarket('SPOT');
    // Refresh previously used testnet caches too. Isolate failures from mainnet refresh.
    for (const market of ['FUTURES', 'SPOT'] as const) {
      if (lastUpdated[envKey(market, true)]) {
        await refreshMarket(market, true).catch((err) =>
          log.warn({ err, market }, 'Testnet exchangeInfo refresh failed'),
        );
      }
    }
    return { futures, spot };
  }

  return {
    getSymbolFilters,
    getFuturesSymbolFilters,
    getSpotSymbolFilters,
    refreshAll,
  };
}
