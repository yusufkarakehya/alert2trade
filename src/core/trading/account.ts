/**
 * Account reads: balance, open futures orders/positions and open spot orders.
 *
 * Read directly from Binance without locking per design §5.2.
 */
import { getKey, type ApiKeyPublicRow } from '../db/repos/apiKeys.js';
import { AppError } from '../errors.js';
import type { Common } from './common.js';
import type { ApiCreds, Market, TradeDeps } from './types.js';

export interface AccountDeps extends TradeDeps {
  common: Common;
}

export interface FuturesAssetBalance {
  asset: string;
  total: number;
  available: number;
  unrealizedPnl: number;
}

export interface SpotAssetBalance {
  asset: string;
  available: number;
  locked: number;
  total: number;
}

export interface AccountBalanceResult {
  id: number;
  has_spot: boolean;
  has_futures: boolean;
  spot: SpotAssetBalance[] | Record<string, never>;
  futures: FuturesAssetBalance[] | Record<string, never>;
  errors: {
    spot?: string;
    futures?: string;
  };
}

export interface FuturesOpenOrderItem {
  category: 'NORMAL' | 'ALGO';
  orderId: string;
  symbol: string;
  status: string;
  clientOrderId: string;
  clientAlgoId?: string;
  price: number;
  avgPrice: number;
  origQty: number;
  executedQty: number;
  type: string;
  orderType: string;
  algoType?: string;
  side: string;
  positionSide: string;
  reduceOnly: unknown;
  stopPrice: number;
  triggerPrice: number;
  time: number;
}

export interface FuturesOpenPositionItem {
  id: number;
  symbol: string;
  positionSide: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  leverage: number;
  marginType: string;
  liquidationPrice: number;
  isolatedMargin: number;
  notional: number;
  marginRatio: number;
}

export interface SpotOpenOrderItem {
  category: 'OCO' | 'NORMAL';
  market: 'SPOT';
  orderId: string;
  orderListId: unknown;
  symbol: string;
  status: string;
  clientOrderId: string;
  price: number;
  avgPrice: number;
  origQty: number;
  executedQty: number;
  type: string;
  orderType: string;
  side: string;
  positionSide: 'BOTH';
  reduceOnly: false;
  stopPrice: number;
  triggerPrice: number;
  time: number;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Converts integer IDs in scientific or decimal notation to exact integer strings
 * (equivalent to legacy `new java.math.BigDecimal(s).toBigInteger().toString()`).
 */
export function toCleanOrderId(idVal: unknown): string {
  if (idVal === undefined || idVal === null) return '';
  const s = String(idVal).trim();
  if (!s) return '';

  const sciMatch = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  if (sciMatch) {
    const sign = sciMatch[1] === '-' ? '-' : '';
    const intPart = sciMatch[2];
    const fracPart = sciMatch[3] ?? '';
    const exp = parseInt(sciMatch[4], 10);
    if (Number.isFinite(exp)) {
      const digits = intPart + fracPart;
      const pointPos = intPart.length + exp;
      if (pointPos <= 0) {
        return '0';
      }
      if (pointPos >= digits.length) {
        return sign + digits + '0'.repeat(pointPos - digits.length);
      }
      return sign + digits.slice(0, pointPos);
    }
  }

  const decMatch = /^([+-]?\d+)\.\d+$/.exec(s);
  if (decMatch) {
    return decMatch[1];
  }

  return s;
}

function extractItemsArray(raw: unknown): any[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.orders)) return obj.orders;
    const items: any[] = [];
    for (const k of Object.keys(obj)) {
      if (obj[k]) items.push(obj[k]);
    }
    return items;
  }
  return [];
}

async function resolveOwnedKeyAndCreds(
  deps: AccountDeps,
  userId: string,
  apiKeyId: number,
): Promise<{ keyRow: ApiKeyPublicRow; creds: ApiCreds }> {
  const keyRow = await getKey(deps.db, userId, apiKeyId);
  if (!keyRow) {
    throw new AppError('NOT_FOUND', 'API key not found or does not belong to this user.', 404);
  }
  const creds = await deps.common.getCreds(apiKeyId);
  if (!creds) {
    throw new AppError('NOT_FOUND', 'API key not found.', 404);
  }
  return { keyRow, creds };
}

/** Port of 18875-GetBalance.js */
export async function getBalance(
  deps: AccountDeps,
  userId: string,
  apiKeyId: number,
): Promise<AccountBalanceResult> {
  const { keyRow, creds } = await resolveOwnedKeyAndCreds(deps, userId, apiKeyId);

  const hasFutures = Boolean(keyRow.can_trade_futures);
  const hasSpot = Boolean(keyRow.can_trade_spot);

  if (!hasSpot && !hasFutures) {
    throw new AppError(
      'TRADE',
      'Neither Spot nor Futures permissions have been defined for this API key.',
      400,
    );
  }

  async function fetchMarketBalance(marketType: Market): Promise<any[]> {
    const isFuturesMarket = marketType === 'FUTURES';
    const endpoint = isFuturesMarket ? '/fapi/v2/balance' : '/api/v3/account';
    const jsonResult = await deps.common.sendBinanceRequest(creds, 'GET', marketType, endpoint, {
      recvWindow: 5000,
    });

    if (isFuturesMarket) {
      const balances: FuturesAssetBalance[] = [];
      const list = Array.isArray(jsonResult) ? jsonResult : [];
      for (let f = 0; f < list.length; f++) {
        const fItem = list[f];
        const walletBal = parseFloat(String(fItem.balance || '0'));
        if (walletBal > 0) {
          balances.push({
            asset: fItem.asset,
            total: walletBal,
            available: parseFloat(String(fItem.availableBalance || '0')),
            unrealizedPnl: parseFloat(String(fItem.crossUnPnl || '0')),
          });
        }
      }
      return balances;
    }

    const balances: SpotAssetBalance[] = [];
    const rawBalances = Array.isArray(jsonResult?.balances) ? jsonResult.balances : [];
    for (let s = 0; s < rawBalances.length; s++) {
      const sItem = rawBalances[s];
      const free = parseFloat(String(sItem.free || '0'));
      const locked = parseFloat(String(sItem.locked || '0'));
      if (free + locked > 0) {
        balances.push({
          asset: sItem.asset,
          available: free,
          locked: locked,
          total: free + locked,
        });
      }
    }
    return balances;
  }

  const resultItem: AccountBalanceResult = {
    id: apiKeyId,
    has_spot: hasSpot,
    has_futures: hasFutures,
    spot: {},
    futures: {},
    errors: {},
  };

  if (hasSpot) {
    try {
      resultItem.spot = (await fetchMarketBalance('SPOT')) as SpotAssetBalance[];
    } catch (errSpot) {
      resultItem.errors.spot = errText(errSpot);
    }
  }

  if (hasFutures) {
    try {
      resultItem.futures = (await fetchMarketBalance('FUTURES')) as FuturesAssetBalance[];
    } catch (errFutures) {
      resultItem.errors.futures = errText(errFutures);
    }
  }

  if (hasSpot && !hasFutures && resultItem.errors.spot) {
    throw new AppError('BINANCE', resultItem.errors.spot, 502);
  }
  if (hasFutures && !hasSpot && resultItem.errors.futures) {
    throw new AppError('BINANCE', resultItem.errors.futures, 502);
  }
  if (resultItem.errors.spot && resultItem.errors.futures) {
    throw new AppError(
      'BINANCE',
      `Balance could not be retrieved.. Spot: ${resultItem.errors.spot} | Futures: ${resultItem.errors.futures}`,
      502,
    );
  }

  return resultItem;
}

/** Port of 18876-GetFuturesOpenOrders.js */
export async function getFuturesOpenOrders(
  deps: AccountDeps,
  userId: string,
  apiKeyId: number,
): Promise<FuturesOpenOrderItem[]> {
  const { keyRow, creds } = await resolveOwnedKeyAndCreds(deps, userId, apiKeyId);

  if (!keyRow.can_trade_futures) {
    throw new AppError('TRADE', 'Futures permission has not been defined for this API key.', 400);
  }

  let openOrdersRaw: unknown;
  try {
    openOrdersRaw = await deps.common.sendBinanceRequest(
      creds,
      'GET',
      'FUTURES',
      '/fapi/v1/openOrders',
    );
  } catch (err) {
    throw new AppError('BINANCE', `Open orders request failed: ${errText(err)}`, 502);
  }

  let openAlgoOrdersRaw: unknown;
  try {
    openAlgoOrdersRaw = await deps.common.sendBinanceRequest(
      creds,
      'GET',
      'FUTURES',
      '/fapi/v1/openAlgoOrders',
    );
  } catch (err) {
    throw new AppError('BINANCE', `Open algo orders request failed: ${errText(err)}`, 502);
  }

  const result: FuturesOpenOrderItem[] = [];

  const normalItems = extractItemsArray(openOrdersRaw);
  for (let k = 0; k < normalItems.length; k++) {
    const ord = normalItems[k];
    const resolvedType = ord.origType || ord.type || 'LIMIT';
    const cleanOrdId = toCleanOrderId(ord.orderId);

    result.push({
      category: 'NORMAL',
      orderId: cleanOrdId,
      symbol: ord.symbol,
      status: ord.status,
      clientOrderId: ord.clientOrderId || '',
      price: parseFloat(String(ord.price || 0)),
      avgPrice: parseFloat(String(ord.avgPrice || 0)),
      origQty: parseFloat(String(ord.origQty || 0)),
      executedQty: parseFloat(String(ord.executedQty || 0)),
      type: resolvedType,
      orderType: resolvedType,
      side: ord.side,
      positionSide: ord.positionSide,
      reduceOnly: ord.reduceOnly,
      stopPrice: parseFloat(String(ord.stopPrice || 0)),
      triggerPrice: parseFloat(String(ord.stopPrice || 0)),
      time: ord.time,
    });
  }

  const algoItems = extractItemsArray(openAlgoOrdersRaw);
  for (let j = 0; j < algoItems.length; j++) {
    const algo = algoItems[j];
    const resolvedAlgoType = algo.orderType || algo.algoType || algo.type || 'STOP_MARKET';
    const cleanAlgoId = toCleanOrderId(algo.algoId);
    const cleanClientAlgoId = algo.clientAlgoId || algo.clientOrderId || '';

    result.push({
      category: 'ALGO',
      orderId: cleanAlgoId,
      symbol: algo.symbol,
      status: algo.algoStatus || algo.status,
      clientOrderId: cleanClientAlgoId,
      clientAlgoId: cleanClientAlgoId,
      price: parseFloat(String(algo.price || 0)),
      avgPrice: parseFloat(String(algo.avgPrice || 0)),
      origQty: parseFloat(String(algo.totalQty || algo.origQty || 0)),
      executedQty: parseFloat(String(algo.executedQty || 0)),
      type: resolvedAlgoType,
      orderType: resolvedAlgoType,
      algoType: algo.algoType || resolvedAlgoType,
      side: algo.side,
      positionSide: algo.positionSide,
      reduceOnly: algo.reduceOnly,
      stopPrice: parseFloat(String(algo.triggerPrice || algo.stopPrice || 0)),
      triggerPrice: parseFloat(String(algo.triggerPrice || algo.stopPrice || 0)),
      time: algo.updateTime || algo.createTime,
    });
  }

  result.sort((a, b) => (b.time || 0) - (a.time || 0));
  return result;
}

/** Port of 18877-GetFuturesOpenPositions.js */
export async function getFuturesOpenPositions(
  deps: AccountDeps,
  userId: string,
  apiKeyId: number,
): Promise<FuturesOpenPositionItem[]> {
  const { keyRow, creds } = await resolveOwnedKeyAndCreds(deps, userId, apiKeyId);

  if (!keyRow.can_trade_futures) {
    throw new AppError('TRADE', 'Futures permission has not been defined for this API key.', 400);
  }

  let positions: any[];
  try {
    const raw = await deps.common.sendBinanceRequest(
      creds,
      'GET',
      'FUTURES',
      '/fapi/v2/positionRisk',
    );
    positions = Array.isArray(raw) ? raw : [];
  } catch (err) {
    throw new AppError('BINANCE', `Position request failed: ${errText(err)}`, 502);
  }

  const result: FuturesOpenPositionItem[] = [];

  for (let j = 0; j < positions.length; j++) {
    const pos = positions[j];
    const amt = parseFloat(String(pos.positionAmt || 0));
    if (amt !== 0) {
      const entryPrice = parseFloat(String(pos.entryPrice || 0));
      const markPrice = parseFloat(String(pos.markPrice || 0));
      const liqPrice = parseFloat(String(pos.liquidationPrice || 0));
      const unRealizedProfit = parseFloat(String(pos.unRealizedProfit || 0));
      const leverage = parseInt(String(pos.leverage), 10) || 10;

      // Binance positionRisk "isolatedMargin" = deposited margin + unrealized P/L.
      // We only need deposited margin (same as WS ACCOUNT_UPDATE "iw").
      const isIsolated = String(pos.marginType || '').toLowerCase() === 'isolated';
      let isoMargin = 0;
      if (isIsolated) {
        isoMargin =
          parseFloat(String(pos.isolatedWallet || 0)) ||
          parseFloat(String(pos.isolatedMargin || 0)) - unRealizedProfit;
      }
      let notionalVal = parseFloat(String(pos.notional || 0));
      if (notionalVal === 0 && entryPrice > 0) {
        notionalVal = Math.abs(amt) * entryPrice;
      }
      if (isoMargin === 0 && entryPrice > 0 && leverage > 0) {
        isoMargin = notionalVal / leverage;
      }

      // Margin ratio calculation
      let marginRatio = 0;
      if (liqPrice > 0 && Math.abs(amt) > 0) {
        const priceDiffToLiq = Math.abs(entryPrice - liqPrice);
        let maintMargin = isoMargin - priceDiffToLiq * Math.abs(amt);
        if (maintMargin <= 0 || maintMargin >= isoMargin) {
          maintMargin = notionalVal * 0.008; // Standard Tier 1 MMR
        }
        const currentMargin = isoMargin + unRealizedProfit;
        if (currentMargin <= maintMargin) {
          marginRatio = 100.0;
        } else if (currentMargin > 0) {
          marginRatio = Math.min(100.0, Math.max(0.1, (maintMargin / currentMargin) * 100));
        }
      }

      result.push({
        id: j + 1,
        symbol: pos.symbol,
        positionSide: pos.positionSide || 'BOTH',
        positionAmt: amt,
        entryPrice,
        markPrice,
        unRealizedProfit,
        leverage,
        marginType: pos.marginType,
        liquidationPrice: liqPrice,
        isolatedMargin: isoMargin,
        notional: notionalVal,
        marginRatio: parseFloat(marginRatio.toFixed(2)),
      });
    }
  }

  return result;
}

/** Port of 18883-GetSpotOpenOrders.js */
export async function getSpotOpenOrders(
  deps: AccountDeps,
  userId: string,
  apiKeyId: number,
): Promise<SpotOpenOrderItem[]> {
  const { keyRow, creds } = await resolveOwnedKeyAndCreds(deps, userId, apiKeyId);

  if (!keyRow.can_trade_spot) {
    throw new AppError('TRADE', 'Spot permission has not been defined for this API key.', 400);
  }

  let openSpotOrdersRaw: unknown;
  try {
    openSpotOrdersRaw = await deps.common.sendBinanceRequest(
      creds,
      'GET',
      'SPOT',
      '/api/v3/openOrders',
    );
  } catch (err) {
    throw new AppError('BINANCE', `Open spot orders request failed: ${errText(err)}`, 502);
  }

  const spotItems = extractItemsArray(openSpotOrdersRaw);
  const result: SpotOpenOrderItem[] = [];

  for (let m = 0; m < spotItems.length; m++) {
    const spOrd = spotItems[m];
    const resolvedSpotType = String(
      spOrd.type || spOrd.orderType || spOrd.origType || 'LIMIT',
    ).toUpperCase();
    const cleanSpotOrdId = toCleanOrderId(spOrd.orderId);
    const isOco =
      spOrd.orderListId !== undefined &&
      spOrd.orderListId !== null &&
      Number(spOrd.orderListId) !== -1;

    let rawPrice =
      spOrd.price !== undefined && spOrd.price !== null && String(spOrd.price).trim() !== ''
        ? parseFloat(String(spOrd.price))
        : 0;
    if (Number.isNaN(rawPrice) || rawPrice <= 0) {
      if (spOrd.origPrice !== undefined && spOrd.origPrice !== null) {
        rawPrice = parseFloat(String(spOrd.origPrice));
      } else if (spOrd.orderPrice !== undefined && spOrd.orderPrice !== null) {
        rawPrice = parseFloat(String(spOrd.orderPrice));
      }
    }
    if (Number.isNaN(rawPrice)) rawPrice = 0;

    let rawStopPrice =
      spOrd.stopPrice !== undefined &&
      spOrd.stopPrice !== null &&
      String(spOrd.stopPrice).trim() !== ''
        ? parseFloat(String(spOrd.stopPrice))
        : 0;
    if (Number.isNaN(rawStopPrice) || rawStopPrice <= 0) {
      if (spOrd.triggerPrice !== undefined && spOrd.triggerPrice !== null) {
        rawStopPrice = parseFloat(String(spOrd.triggerPrice));
      }
    }
    if (Number.isNaN(rawStopPrice)) rawStopPrice = 0;

    const execQtyNum = parseFloat(String(spOrd.executedQty || 0));
    const quoteQtyNum = parseFloat(String(spOrd.cummulativeQuoteQty || 0));
    const avgPriceNum = execQtyNum > 0 && quoteQtyNum > 0 ? quoteQtyNum / execQtyNum : 0;

    result.push({
      category: isOco ? 'OCO' : 'NORMAL',
      market: 'SPOT',
      orderId: cleanSpotOrdId,
      orderListId: spOrd.orderListId,
      symbol: spOrd.symbol,
      status: spOrd.status,
      clientOrderId: spOrd.clientOrderId || '',
      price: rawPrice,
      avgPrice: avgPriceNum,
      origQty: parseFloat(String(spOrd.origQty || 0)),
      executedQty: execQtyNum,
      type: resolvedSpotType,
      orderType: resolvedSpotType,
      side: spOrd.side,
      positionSide: 'BOTH',
      reduceOnly: false,
      stopPrice: rawStopPrice,
      triggerPrice: rawStopPrice,
      time: spOrd.time || spOrd.updateTime,
    });
  }

  result.sort((a, b) => (b.time || 0) - (a.time || 0));
  return result;
}
