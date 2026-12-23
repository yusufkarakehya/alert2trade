/**
 * All legacy `this.X(...)` helpers retain their camelCase names and parameter order
 * on `Common`. `creds: ApiCreds` replaces `(apiKey, apiSecret)` pairs.
 * Synchronous calls are now async (`await common.x(...)`).
 */
import { QTY_EPSILON, cancelOrders, openOwnOrders, postSpotOco, postSpotOrder, spotOrderFee, type PosRef } from './ownOrders.js';
import { noopNotifier, type Notifier } from '../notify/notifier.js';
import type { SymbolFilters, ExchangeInfoService } from '../binance/exchangeInfo.js';
import {
  precisionFloor as numericPrecisionFloor,
  precisionRound as numericPrecisionRound,
} from '../binance/exchangeInfo.js';
import { getCreds as repoGetCreds, type SecretOpener } from '../db/repos/apiKeys.js';
import { insertEvent, type NewEventInput } from '../db/repos/events.js';
import { signalEventLog } from '../db/schema.js';
import {
  createPosition,
  findPositions,
  positionUpdate,
  updatePosition,
  type NewPositionInput,
  type PositionPatch,
  type PositionRow,
} from '../db/repos/positions.js';
import { mapLegacyFilter, type LegacyQueryParams } from './legacyQuery.js';
import type { ApiCreds, Market, TradeDeps } from './types.js';

export {
  mapLegacyFilter,
  mapLegacyBotFilter,
  mapLegacyApiKeyFilter,
  mapLegacyEventFilter,
  queryPositions,
  queryBots,
  queryApiKeys,
  queryEvents,
} from './legacyQuery.js';
export type { LegacyQueryParams } from './legacyQuery.js';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface Common {
  /** Telegram notifications (no-op when disabled). */
  readonly notifier: Notifier;
  sendBinanceRequest(
    creds: ApiCreds,
    method: string,
    market: Market,
    endpoint: string,
    params?: Record<string, unknown>,
  ): Promise<any>;
  getCurrentPrice(market: Market, symbol: string, testnet?: boolean): Promise<number>;
  /** For missing symbols, return the legacy placeholder (`status: "UNKNOWN"`) and log a warning. */
  /** testnet: pass true for testnet keys because symbol rules vary by environment. */
  getSymbolFilters(market: Market, symbol: string, testnet?: boolean): Promise<SymbolFilters>;
  getFuturesSymbolFilters(symbol: string, testnet?: boolean): Promise<SymbolFilters>;
  getSpotSymbolFilters(symbol: string, testnet?: boolean): Promise<SymbolFilters>;
  /** Returns a STRING as before (`toFixed(precision)`). */
  precisionRound(n: number, step: string | number): string;
  /** Round quantities down to stepSize. */
  quantityRound(n: number, step: string | number): string;
  createSignalPosition(params: any): Promise<number | null>;
  updateSignalPosition(posId: number, fields: any): Promise<boolean>;
  /** Returns `false` on write failure. */
  insertSignalEventLog(params: any): Promise<boolean>;
  /** Writes quantity and fill record atomically in one transaction. Returns `false` on failure. */
  saveFill(posId: number, fields: any, event: any): Promise<boolean>;
  getOpenSignalPosition(queryParam: any): Promise<PositionRow | null>;
  logBinanceError(
    signalPositionId: number | null,
    source: string,
    actionName: string,
    err: unknown,
    params?: any,
  ): Promise<void>;
  /** Sends a spot order with the position tag (see ownOrders.ts). */
  postSpotOrder(creds: ApiCreds, pos: PosRef, params: Record<string, unknown>): Promise<any>;
  postSpotOco(creds: ApiCreds, pos: PosRef, params: Record<string, unknown>): Promise<any>;
  /** Cancels open spot orders for this position that match `only`. */
  cancelOwnSpotOrders(
    creds: ApiCreds,
    symbol: string,
    pos: PosRef,
    only?: (order: any) => boolean,
  ): Promise<any[]>;
  convertFeeToUsdt(amount: number, asset: string, cachedBnbPrice?: number): Promise<number>;
  parseTimestampMs(v: unknown): number;
  extractOrderFeeUsdt(ctx: any, rawOrderObj: any): Promise<number>;
  extractOrderGrossPnl(ctx: any, rawOrderObj: any): number;
  rowToJson<T>(row: T): T;
  /** Equivalent to `$.getTableJSON("api_key", id)` + `$.decrypt(api_secret)`. Returns `null` if missing. */
  getCreds(apiKeyId: number): Promise<ApiCreds | null>;
}

export interface CommonDeps extends TradeDeps {
  exchangeInfo: ExchangeInfoService;
  box: SecretOpener;
  /** Telegram notifications. Disabled if omitted. */
  notifier?: Notifier;
}

/** Reproduces legacy `"text" + e` concatenation (legacy error string for BinanceError). */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Corrected precision calculation from exchangeInfo.ts (including scientific notation). */
function precisionFromStep(stepStr: string): number {
  const str = stepStr.trim().toLowerCase();
  const expIdx = str.indexOf('e-');
  if (expIdx !== -1) {
    const mantissa = str.slice(0, expIdx);
    const exp = parseInt(str.slice(expIdx + 2), 10);
    const dot = mantissa.indexOf('.');
    const mantissaDecimals = dot === -1 ? 0 : mantissa.slice(dot + 1).replace(/0+$/, '').length;
    return (Number.isNaN(exp) ? 0 : exp) + mantissaDecimals;
  }
  const dot = str.indexOf('.');
  if (dot === -1) return 0;
  return str.slice(dot + 1).replace(/0+$/, '').length;
}

/** 4614:343-350: full fractional length with corrected handling of scientific notation. */
function legacyPrecision(stepSizeStr: string): number {
  if (/e/i.test(stepSizeStr)) {
    return precisionFromStep(stepSizeStr);
  }
  let precision = 0;
  const parts = stepSizeStr.split('.');
  if (parts.length > 1) {
    precision = parts[1].replace(/0*$/, '').length;
    if (parts[1].length > precision) {
      precision = parts[1].length;
    }
  }
  return precision;
}

function toFloatOrZero(v: unknown): number {
  const n = parseFloat(String(v));
  return Number.isNaN(n) ? 0 : n || 0;
}

function toIntOrZero(v: unknown): number {
  const n = parseInt(String(v), 10);
  return Number.isNaN(n) ? 0 : n || 0;
}

/** Legacy SQL `'...'::jsonb` keeps objects as is and parses strings as JSON. */
function toJsonValue(v: unknown): unknown {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

function defaultSymbolFilters(): SymbolFilters {
  return {
    tickSize: '0.01',
    stepSize: '0.001',
    minNotional: 5.0,
    minQty: '0.001',
    pricePrecision: 2,
    quantityPrecision: 3,
    status: 'UNKNOWN',
  };
}

export function createCommon(deps: CommonDeps): Common {
  const { db, binance, log, exchangeInfo } = deps;
  const notifier = deps.notifier ?? noopNotifier;

  // 4614:685-693 `this._cachedBnbPrice` / `this._cachedBnbPriceTime`
  let cachedBnbPriceValue = 0;
  let cachedBnbPriceTime = 0;

  async function sendBinanceRequest(
    creds: ApiCreds,
    method: string,
    market: Market,
    endpoint: string,
    params?: Record<string, unknown>,
  ): Promise<any> {
    return binance.signed(creds, market, method as HttpMethod, endpoint, params);
  }

  async function getCurrentPrice(market: Market, symbol: string, testnet = false): Promise<number> {
    return binance.getCurrentPrice(market, symbol, testnet);
  }

  async function getSymbolFilters(market: Market, symbol: string, testnet = false): Promise<SymbolFilters> {
    const m = String(market || 'FUTURES').toUpperCase() as Market;
    const s = String(symbol || '').toUpperCase();
    const filters = await exchangeInfo.getSymbolFilters(m, s, testnet);
    if (filters) return filters;
    log.warn(
      { market: m, symbol: s, testnet },
      `[ExchangeInfo] Symbol filter not found, using default filter: ${m} - ${s}`,
    );
    return defaultSymbolFilters();
  }

  async function getFuturesSymbolFilters(symbol: string, testnet = false): Promise<SymbolFilters> {
    return getSymbolFilters('FUTURES', symbol, testnet);
  }

  async function getSpotSymbolFilters(symbol: string, testnet = false): Promise<SymbolFilters> {
    return getSymbolFilters('SPOT', symbol, testnet);
  }

  function precisionRound(n: number, step: string | number): string {
    const stepSizeStr = String(step);
    const precision = Math.min(legacyPrecision(stepSizeStr), 100);
    return numericPrecisionRound(n, stepSizeStr).toFixed(precision);
  }

  // LEGACY FIX: round quantities down instead of to nearest. Rounding the spot balance
  // after fees (9.99) up to 10.0 caused sell orders to fail with -2010.
  function quantityRound(n: number, step: string | number): string {
    const stepSizeStr = String(step);
    const precision = Math.min(legacyPrecision(stepSizeStr), 100);
    return numericPrecisionFloor(n, stepSizeStr).toFixed(precision);
  }

  async function createSignalPosition(params: any): Promise<number | null> {
    try {
      const p = params || {};
      let configSnapshot: Record<string, unknown>;
      if (typeof p.config_snapshot === 'object' && p.config_snapshot !== null) {
        configSnapshot = p.config_snapshot;
      } else if (p.config_snapshot) {
        // Legacy code wrote text via `'...'::jsonb`. Invalid JSON caused a SQL error and returned null.
        configSnapshot = JSON.parse(String(p.config_snapshot));
      } else {
        configSnapshot = {};
      }

      const posData: NewPositionInput = {
        user_id: p.user_id ? String(p.user_id) : '',
        signal_bot_id: toIntOrZero(p.signal_bot_id),
        api_key_id: toIntOrZero(p.api_key_id),
        market_type: p.market_type ? String(p.market_type).toUpperCase() : 'FUTURES',
        symbol: p.symbol ? String(p.symbol).toUpperCase() : '',
        side: p.side ? String(p.side).toUpperCase() : 'BUY',
        position_side: p.position_side ? String(p.position_side).toUpperCase() : 'BOTH',
        status: p.status ? String(p.status).toUpperCase() : 'OPEN',
        avg_entry_price: toFloatOrZero(p.avg_entry_price),
        avg_close_price: toFloatOrZero(p.avg_close_price),
        total_quantity: toFloatOrZero(p.total_quantity),
        total_amount_usd: toFloatOrZero(p.total_amount_usd),
        realized_pnl: toFloatOrZero(p.realized_pnl),
        realized_pnl_pct: toFloatOrZero(p.realized_pnl_pct),
        close_reason: p.close_reason ? String(p.close_reason) : null,
        config_snapshot: configSnapshot,
      };

      const row = await createPosition(db, posData);
      return row ? row.id : null;
    } catch (ePosCreate) {
      log.error(`[DB] CreateSignalPosition error: ${errText(ePosCreate)}`);
      return null;
    }
  }

  function positionPatch(fields: any): PositionPatch {
    const patch: PositionPatch = {};

    if (typeof fields.status !== 'undefined') {
      patch.status = String(fields.status).toUpperCase();
    }
    if (typeof fields.avg_entry_price !== 'undefined') {
      patch.avg_entry_price = toFloatOrZero(fields.avg_entry_price);
    }
    if (typeof fields.avg_close_price !== 'undefined') {
      patch.avg_close_price = toFloatOrZero(fields.avg_close_price);
    }
    if (typeof fields.total_quantity !== 'undefined') {
      patch.total_quantity = toFloatOrZero(fields.total_quantity);
    }
    if (typeof fields.total_amount_usd !== 'undefined') {
      patch.total_amount_usd = toFloatOrZero(fields.total_amount_usd);
    }
    if (typeof fields.realized_pnl !== 'undefined') {
      patch.realized_pnl = toFloatOrZero(fields.realized_pnl);
    }
    if (typeof fields.realized_pnl_pct !== 'undefined') {
      patch.realized_pnl_pct = toFloatOrZero(fields.realized_pnl_pct);
    }
    if (typeof fields.close_reason !== 'undefined') {
      patch.close_reason = fields.close_reason ? String(fields.close_reason) : null;
    }
    return patch;
  }

  async function updateSignalPosition(posId: number, fields: any): Promise<boolean> {
    if (!posId || !fields) return false;
    try {
      const patch = positionPatch(fields);
      // version_dttm → updated_at: updatePosition writes it on every call.

      await updatePosition(db, toIntOrZero(posId), patch);
      if (patch.status === 'CLOSED') notifier.positionClosed(toIntOrZero(posId));
      return true;
    } catch (ePosUpdate) {
      log.error(`[DB] UpdateSignalPosition error: ${errText(ePosUpdate)}`);
      return false;
    }
  }

  function eventRow(params: any): NewEventInput {
    const hasPrice = typeof params.price !== 'undefined' && params.price !== null;
    const hasQty = typeof params.quantity !== 'undefined' && params.quantity !== null;
    const price = hasPrice ? parseFloat(String(params.price)) : null;
    const quantity = hasQty ? parseFloat(String(params.quantity)) : null;
    const orderId =
      typeof params.order_id !== 'undefined' && params.order_id !== null
        ? String(params.order_id)
        : '';

    return {
      signal_position_id: toIntOrZero(params.signal_position_id),
      source: params.source ? String(params.source) : 'SYSTEM',
      event_type: params.event_type ? String(params.event_type) : 'INFO',
      order_id: orderId ? orderId : null,
      price: price !== null && !Number.isNaN(price) ? price : null,
      quantity: quantity !== null && !Number.isNaN(quantity) ? quantity : null,
      message: params.message ? String(params.message) : '',
      raw_payload: params.raw_payload ? toJsonValue(params.raw_payload) : {},
    };
  }

  async function insertSignalEventLog(params: any): Promise<boolean> {
    if (!params || !params.signal_position_id) {
      log.warn(
        `[DB Warning] Skipped event log because signal_position_id is missing: ${params ? params.event_type : ''}`,
      );
      return false;
    }
    try {
      await insertEvent(db, eventRow(params));
      return true;
    } catch (eLogInsert) {
      log.error(`[DB] InsertSignalEventLog error: ${errText(eLogInsert)}`);
      return false;
    }
  }

  async function saveFill(posId: number, fields: any, event: any): Promise<boolean> {
    try {
      await db.batch([positionUpdate(db, toIntOrZero(posId), positionPatch(fields)), db.insert(signalEventLog).values(eventRow(event))]);
      return true;
    } catch (err) {
      log.error(`[DB] SaveFill error: ${errText(err)}`);
      return false;
    }
  }

  async function getOpenSignalPosition(queryParam: any): Promise<PositionRow | null> {
    const q: LegacyQueryParams = { ...(queryParam || {}), xstatus: 'OPEN' };
    const list = await findPositions(db, mapLegacyFilter(q));
    if (list && list.length > 0) {
      return list[0];
    }
    return null;
  }

  async function logBinanceError(
    signalPositionId: number | null,
    source: string,
    actionName: string,
    err: unknown,
    params?: any,
  ): Promise<void> {
    if (!signalPositionId) return;
    try {
      const errStr = err instanceof Error ? err.message : String(err || '');
      let binanceCode: unknown = null;
      let binanceMsg: unknown = null;

      // Extract the JSON error body (e.g. {"code":-1106,"msg":"Parameter 'reduceOnly' sent when not required"})
      const jsonStart = errStr.indexOf('{');
      const jsonEnd = errStr.lastIndexOf('}');
      if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd > jsonStart) {
        try {
          const parsed = JSON.parse(errStr.substring(jsonStart, jsonEnd + 1));
          if (parsed && typeof parsed.code !== 'undefined') {
            binanceCode = parsed.code;
            binanceMsg = parsed.msg || parsed.message || '';
          }
        } catch {
          // ignore
        }
      }

      let displayMsg = '';
      if (binanceCode !== null) {
        displayMsg = `Binance error [${actionName}]: ${binanceCode} - ${binanceMsg}`;
      } else {
        displayMsg = `Binance error [${actionName}]: ${errStr}`;
      }

      const priceVal =
        params && (params.price || params.stopPrice)
          ? parseFloat(String(params.price || params.stopPrice))
          : null;
      const qtyVal = params && params.quantity ? parseFloat(String(params.quantity)) : null;

      await insertSignalEventLog({
        signal_position_id: signalPositionId,
        source: source || 'SYSTEM',
        event_type: 'BINANCE_ERROR',
        price: priceVal,
        quantity: qtyVal,
        message: displayMsg,
        raw_payload: {
          action: actionName,
          code: binanceCode,
          msg: binanceMsg,
          error: errStr,
          params: params || null,
        },
      });
    } catch (eLog) {
      log.error(`[LogBinanceError] Failed to write error log: ${errText(eLog)}`);
    }
  }

  async function cancelOwnSpotOrders(
    creds: ApiCreds,
    symbol: string,
    pos: PosRef,
    only: (order: any) => boolean = () => true,
  ): Promise<any[]> {
    const orders = (await openOwnOrders(sendBinanceRequest, creds, symbol, pos)).filter(only);
    return cancelOrders(sendBinanceRequest, creds, symbol, orders);
  }

  async function convertFeeToUsdt(
    amount: number,
    asset: string,
    cachedBnbPrice?: number,
  ): Promise<number> {
    const val = Math.abs(parseFloat(String(amount)) || 0);
    if (val <= 0) return 0;
    const upper = String(asset || 'USDT').toUpperCase();
    if (upper === 'USDT' || upper === 'USDC' || upper === 'BUSD' || upper === 'FDUSD') {
      return val;
    }
    if (upper === 'BNB') {
      const nowBnbMs = deps.now().getTime();
      let bnbPx = cachedBnbPrice && cachedBnbPrice > 0 ? cachedBnbPrice : 0;
      if (
        bnbPx <= 0 &&
        cachedBnbPriceValue > 0 &&
        cachedBnbPriceTime &&
        nowBnbMs - cachedBnbPriceTime < 300000
      ) {
        bnbPx = cachedBnbPriceValue;
      }
      if (bnbPx <= 0) {
        try {
          bnbPx = await getCurrentPrice('FUTURES', 'BNBUSDT');
          if (bnbPx > 0) {
            cachedBnbPriceValue = bnbPx;
            cachedBnbPriceTime = nowBnbMs;
          }
        } catch {
          bnbPx = cachedBnbPriceValue > 0 ? cachedBnbPriceValue : 650.0;
        }
      }
      return val * bnbPx;
    }
    try {
      const assetPx = await getCurrentPrice('FUTURES', `${upper}USDT`);
      if (assetPx > 0) return val * assetPx;
    } catch {
      // eAsset: ignore silently
    }
    return val;
  }

  function parseTimestampMs(dateVal: unknown): number {
    if (!dateVal) return 0;
    if (typeof dateVal === 'number') return dateVal > 0 ? dateVal : 0;
    try {
      const maybeDate = dateVal as { getTime?: unknown };
      if (typeof maybeDate.getTime === 'function') {
        return Number((maybeDate as { getTime(): number }).getTime());
      }
    } catch {
      // eJavaDate
    }
    const str = String(dateVal).trim();
    if (!str) return 0;
    let parsed = Date.parse(str);
    if (Number.isNaN(parsed)) {
      parsed = Date.parse(str.replace(' ', 'T'));
    }
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  async function extractOrderFeeUsdt(ctx: any, rawOrderObj: any): Promise<number> {
    // For a sell with multiple fills, the last stream event carries only the final fill fee.
    if (
      ctx?.streamMarket === 'SPOT' &&
      ctx.side === 'SELL' &&
      ctx.orderId &&
      toFloatOrZero(ctx.lastFilledQty) < toFloatOrZero(ctx.accumulatedQty) - QTY_EPSILON
    ) {
      try {
        const fee = await spotOrderFee(sendBinanceRequest, convertFeeToUsdt, ctx.creds, ctx.targetSymbol, { orderId: ctx.orderId });
        if (fee.usdt > 0) return fee.usdt;
      } catch (err) {
        log.warn(`[SPOT] Could not read fee: ${errText(err)}`);
      }
    }
    if (
      ctx &&
      typeof ctx.commissionUsdt === 'number' &&
      !Number.isNaN(ctx.commissionUsdt) &&
      ctx.commissionUsdt > 0
    ) {
      return ctx.commissionUsdt;
    }
    const calcObj = rawOrderObj && rawOrderObj._streamCalc ? rawOrderObj._streamCalc : null;
    if (
      calcObj &&
      typeof calcObj.commissionUsdt === 'number' &&
      !Number.isNaN(calcObj.commissionUsdt) &&
      calcObj.commissionUsdt > 0
    ) {
      return calcObj.commissionUsdt;
    }
    if (
      rawOrderObj &&
      typeof rawOrderObj.n !== 'undefined' &&
      parseFloat(String(rawOrderObj.n)) !== 0
    ) {
      const feeAsset = rawOrderObj.N
        ? String(rawOrderObj.N)
        : ctx && ctx.commissionAsset
          ? ctx.commissionAsset
          : 'USDT';
      return convertFeeToUsdt(rawOrderObj.n, feeAsset);
    }
    return 0;
  }

  function extractOrderGrossPnl(ctx: any, rawOrderObj: any): number {
    if (
      ctx &&
      typeof ctx.realizedPnl === 'number' &&
      !Number.isNaN(ctx.realizedPnl) &&
      ctx.realizedPnl !== 0
    ) {
      return ctx.realizedPnl;
    }
    const calcObj = rawOrderObj && rawOrderObj._streamCalc ? rawOrderObj._streamCalc : null;
    if (
      calcObj &&
      typeof calcObj.realizedPnl === 'number' &&
      !Number.isNaN(calcObj.realizedPnl) &&
      calcObj.realizedPnl !== 0
    ) {
      return calcObj.realizedPnl;
    }
    if (
      rawOrderObj &&
      typeof rawOrderObj.rp !== 'undefined' &&
      parseFloat(String(rawOrderObj.rp)) !== 0
    ) {
      return parseFloat(String(rawOrderObj.rp));
    }
    return 0;
  }

  function rowToJson<T>(row: T): T {
    if (row === null || row === undefined || typeof row !== 'object' || Array.isArray(row)) {
      return row;
    }
    return { ...(row as Record<string, unknown>) } as T;
  }

  async function getCreds(apiKeyId: number): Promise<ApiCreds | null> {
    const id = Number(apiKeyId);
    if (!Number.isFinite(id) || id <= 0) return null;
    return repoGetCreds(db, id, deps.box);
  }

  return {
    notifier,
    sendBinanceRequest,
    getCurrentPrice,
    getSymbolFilters,
    getFuturesSymbolFilters,
    getSpotSymbolFilters,
    precisionRound,
    quantityRound,
    createSignalPosition,
    updateSignalPosition,
    insertSignalEventLog,
    saveFill,
    getOpenSignalPosition,
    logBinanceError,
    cancelOwnSpotOrders,
    postSpotOrder: (creds, pos, params) => postSpotOrder(sendBinanceRequest, creds, pos, params),
    postSpotOco: (creds, pos, params) => postSpotOco(sendBinanceRequest, creds, pos, params),
    convertFeeToUsdt,
    parseTimestampMs,
    extractOrderFeeUsdt,
    extractOrderGrossPnl,
    rowToJson,
    getCreds,
  };
}
