/**
 * Pure event normalization from stream-service/stream-manager.js:7-35 and :141-440.
 *
 * Converts raw Binance user data stream JSON (FUTURES `ORDER_TRADE_UPDATE`,
 * `ACCOUNT_UPDATE`, SPOT `executionReport`) to the `StreamEvent` format
 * expected by the API.
 */
import { taggedPositionId } from '../trading/ownOrders.js';
import type { Market, StreamEvent } from '../trading/types.js';
import { convertFeeToUsdt, DEFAULT_BNB_PRICE, spotFeeToUsdt } from './bnb.js';

export interface NormalizeContext {
  accountId: number;
  market: Market;
  ignoreManual: boolean;
  bnbPrice?: number;
}

export interface StreamCalcMeta {
  realizedPnl: number;
  commissionUsdt: number;
  commissionRaw: number;
  commissionAsset: string;
  isManual: boolean;
}

/**
 * Detect orders placed manually on Binance web or mobile
 * (exact match for stream-service/stream-manager.js:8-16).
 */
export function isManualOrder(clientOrderId: unknown): boolean {
  if (!clientOrderId || typeof clientOrderId !== 'string') return false;
  const lower = clientOrderId.toLowerCase();
  return (
    lower.startsWith('web_') ||
    lower.startsWith('android_') ||
    lower.startsWith('ios_') ||
    lower.startsWith('app_') ||
    lower.startsWith('electron_')
  );
}

/**
 * Detect close/exit orders in Hedge Mode and One-Way Mode
 * (exact match for stream-service/stream-manager.js:19-35).
 */
export function isExitOrder(
  market: Market,
  posSide: string,
  side: string,
  isReduceOnly: boolean,
  isClosePosition: boolean,
  rawRp: number,
  strategyType?: string,
): boolean {
  if (market === 'SPOT') {
    return side === 'SELL';
  }
  if (posSide === 'LONG') {
    return side === 'SELL';
  }
  if (posSide === 'SHORT') {
    return side === 'BUY';
  }
  return (
    isReduceOnly ||
    isClosePosition ||
    strategyType === 'ALGO_CONDITION' ||
    Math.abs(rawRp || 0) > 0
  );
}

function toOptString(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  return String(val);
}

/**
 * One Binance stream packet produces zero, one or multiple `StreamEvent` objects
 * (multiple when ACCOUNT_UPDATE resets several positions to zero).
 */
export function normalizeEvents(raw: any, ctx: NormalizeContext): StreamEvent[] {
  if (!raw || typeof raw !== 'object' || !raw.e) {
    return [];
  }

  const eventType = String(raw.e);
  if (eventType === 'listenKeyExpired') {
    return [];
  }

  const bnbPrice = ctx.bnbPrice ?? DEFAULT_BNB_PRICE;

  // ========================================================
  // 1. FUTURES: ORDER_TRADE_UPDATE (stream-manager.js:153-277)
  // ========================================================
  if (eventType === 'ORDER_TRADE_UPDATE') {
    const o = raw.o;
    if (!o || typeof o !== 'object') return [];

    const sym = String(o.s ?? '');
    const side = String(o.S ?? '');
    const orderType = String(o.ot || o.o || '');
    const status = String(o.X ?? '');
    const lastQty = toOptString(o.l);
    const accQty = toOptString(o.z);
    const avgPrice = toOptString(o.ap || o.L || o.p);
    const isReduceOnly =
      o.R === true || o.R === 'true' || o.cp === true || o.cp === 'true';
    const isClosePosition = o.cp === true || o.cp === 'true';
    const posSide = String(o.ps || 'BOTH');
    const orderId = toOptString(o.i);
    const clientOrderId = o.c || '';

    const rawRp = parseFloat(String(o.rp || 0)) || 0;
    const rawFee = Math.abs(parseFloat(String(o.n || 0)) || 0);
    const feeAsset = String(o.N || 'USDT').toUpperCase();
    const feeUsdt = convertFeeToUsdt(rawFee, feeAsset, bnbPrice);

    const isExit = isExitOrder(
      'FUTURES',
      posSide,
      side,
      isReduceOnly,
      isClosePosition,
      rawRp,
      o.st,
    );
    const isManual = isManualOrder(clientOrderId);

    // Filter out manual entries but allow manual closes of open positions.
    if (ctx.ignoreManual && isManual && !isExit) {
      return [];
    }

    let action: string | null = null;
    if (!isExit && (status === 'FILLED' || status === 'PARTIALLY_FILLED')) {
      action = 'ENTRY_FILLED';
    } else if (isExit && status === 'PARTIALLY_FILLED' && taggedPositionId(o) !== null) {
      action = 'SYNC';
    } else if (isExit && status === 'FILLED') {
      if (orderType === 'LIMIT') {
        action = 'TP_FILLED';
      } else if (
        isClosePosition ||
        o.st === 'ALGO_CONDITION' ||
        orderType === 'STOP_MARKET' ||
        orderType === 'STOP' ||
        orderType === 'TRAILING_STOP_MARKET' ||
        orderType === 'STOP_LOSS_LIMIT' ||
        orderType === 'STOP_LOSS'
      ) {
        action = 'SL_FILLED';
      } else {
        action = isManual ? 'MANUAL_CLOSE' : 'SL_FILLED';
      }
    } else if (status === 'CANCELED') {
      action = 'ORDER_CANCELED';
    }

    if (!action) {
      return [];
    }

    const netPnl = rawRp - feeUsdt;
    const streamCalc: StreamCalcMeta = {
      realizedPnl: rawRp,
      commissionUsdt: feeUsdt,
      commissionRaw: rawFee,
      commissionAsset: feeAsset,
      isManual,
    };

    return [
      {
        source: 'binance_stream',
        accountId: ctx.accountId,
        market: 'FUTURES',
        action,
        symbol: sym,
        side,
        avgPrice,
        accumulatedQty: accQty,
        lastFilledQty: lastQty,
        orderId,
        orderType,
        positionSide: posSide,
        realizedPnl: String(rawRp),
        commission: String(rawFee),
        commissionAsset: feeAsset,
        commissionUsdt: String(feeUsdt),
        netPnl: String(netPnl),
        isManual,
        rawOrder: { ...o, _streamCalc: streamCalc },
      },
    ];
  }

  // ========================================================
  // 2. SPOT: executionReport (stream-manager.js:282-389)
  // ========================================================
  if (eventType === 'executionReport') {
    const status = String(raw.X ?? '');
    const orderType = String(raw.o ?? '');
    const side = String(raw.S ?? '');
    const sym = String(raw.s ?? '');
    const orderId = toOptString(raw.i);
    const clientOrderId = raw.c || '';
    const lastQty = toOptString(raw.l);
    const accQty = toOptString(raw.z);
    // An order can fill in parts. Use the order average price, not the last fill price.
    const filledQty = parseFloat(String(raw.z || 0)) || 0;
    const filledQuote = parseFloat(String(raw.Z || 0)) || 0;
    const avgPrice =
      filledQty > 0 && filledQuote > 0 ? String(filledQuote / filledQty) : toOptString(raw.L || raw.p);

    const rawFee = Math.abs(parseFloat(String(raw.n || 0)) || 0);
    const feeAsset = String(raw.N || 'USDT').toUpperCase();
    const feeUsdt = spotFeeToUsdt(raw, bnbPrice);

    const isManual = isManualOrder(clientOrderId);
    if (ctx.ignoreManual && isManual && side === 'BUY') {
      return [];
    }

    // Process partial fills even if the order is later canceled or expires.
    const endedPartial = filledQty > 0 && (status === 'CANCELED' || status.startsWith('EXPIRED'));

    let action: string | null = null;
    if ((status === 'FILLED' || status === 'PARTIALLY_FILLED' || endedPartial) && side === 'BUY') {
      action = 'ENTRY_FILLED';
    } else if ((status === 'FILLED' || endedPartial) && side === 'SELL') {
      if (orderType === 'STOP_LOSS_LIMIT' || orderType === 'STOP_LOSS') {
        action = 'SL_FILLED';
      } else {
        action = 'TP_FILLED';
      }
    } else if (status === 'CANCELED') {
      action = 'ORDER_CANCELED';
    }

    if (!action) {
      return [];
    }

    const streamCalc: StreamCalcMeta = {
      realizedPnl: 0,
      commissionUsdt: feeUsdt,
      commissionRaw: rawFee,
      commissionAsset: feeAsset,
      isManual,
    };

    return [
      {
        source: 'binance_stream',
        accountId: ctx.accountId,
        market: 'SPOT',
        action,
        symbol: sym,
        side,
        avgPrice,
        accumulatedQty: accQty,
        lastFilledQty: lastQty,
        orderId,
        orderType,
        positionSide: 'BOTH',
        commission: String(rawFee),
        commissionAsset: feeAsset,
        commissionUsdt: String(feeUsdt),
        isManual,
        rawOrder: { ...raw, _streamCalc: streamCalc },
      },
    ];
  }

  // ========================================================
  // 3. FUTURES: ACCOUNT_UPDATE (stream-manager.js:394-435)
  // ========================================================
  if (eventType === 'ACCOUNT_UPDATE') {
    const positions = raw.a && Array.isArray(raw.a.P) ? raw.a.P : [];
    const reasonCode = raw.a && raw.a.m ? String(raw.a.m) : 'ORDER';

    // On configuration-only updates, posAmt=0 does not mean the position closed.
    if (reasonCode === 'MARGIN_TYPE_CHANGE' || reasonCode === 'LEVERAGE') {
      return [];
    }

    const events: StreamEvent[] = [];
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      if (!p || typeof p !== 'object') continue;
      const posAmt = parseFloat(String(p.pa));

      if (posAmt === 0) {
        events.push({
          source: 'binance_stream',
          accountId: ctx.accountId,
          market: 'FUTURES',
          action: 'POSITION_CLOSED',
          symbol: String(p.s ?? ''),
          positionSide: String(p.ps || 'BOTH'),
          rawPosition: { ...p },
        });
      }
    }
    return events;
  }

  return [];
}

export function normalizeEvent(raw: any, ctx: NormalizeContext): StreamEvent | null {
  const events = normalizeEvents(raw, ctx);
  return events.length > 0 ? events[0] : null;
}
