/**
 * All futures position management lives here.
 *
 * Exchange events only prompt a check. On every event, on every connection and periodically,
 * `syncFuturesPosition` reads our OWN orders on the exchange, recomputes the record and
 * adds missing protection. Duplicate, missed and partial fills thus converge on the same result.
 *
 * Order ID: `sb<position>-<open time>-<type><random>`. Triggered stops retain this ID
 * (verified on demo). Leave untagged orders alone.
 *
 * Stops use quantities instead of `closePosition` to spare the user's own same-side quantity. After TP,
 * a stop may exceed the remainder. The exchange caps it at the available quantity on trigger (verified on demo).
 *
 * These functions take NO locks. Callers must hold `withKeyLock`.
 */
import { randomUUID } from 'node:crypto';
import { BinanceError, OrderUnknownError, reasonOf } from '../binance/client.js';
import { listEvents, type EventRow } from '../db/repos/events.js';
import { findPositions, updatePosition, type PositionRow } from '../db/repos/positions.js';
import { AppError } from '../errors.js';
import type { Common } from './common.js';
import { QTY_EPSILON, ownTag, ownsOrder } from './ownOrders.js';
import type { ProtectionKind } from '../notify/notifier.js';
import type { ApiCreds, TradeDeps } from './types.js';

export type FuturesDeps = Pick<TradeDeps, 'db' | 'log' | 'now' | 'sleep'> & { common: Common };

/** en: entry, tp: take profit, sl: stop loss, tr: trailing stop, cl: close. */
export type OrderKind = 'en' | 'tp' | 'sl' | 'tr' | 'cl';

export const DEFAULT_LEVERAGE = 3;
const DAY_MS = 86_400_000;
/** Close the record if an entry with unknown status stays unseen on the exchange this long. */
const LOST_ENTRY_MS = 120_000;
/** Treat unexplained exchange shortfalls as lag for this long after the last entry. */
const LAG_MS = 120_000;
const PAGE = 1000;

const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isLive = (o: any): boolean => o?.status === 'NEW' || o?.status === 'PARTIALLY_FILLED';
const hasCode = (e: unknown, ...codes: number[]): boolean =>
  e instanceof BinanceError && e.code !== undefined && codes.includes(Number(e.code));

export function configOf(pos: Pick<PositionRow, 'config_snapshot'>): any {
  const snap = pos.config_snapshot as any;
  return snap?.config ?? snap ?? {};
}

export const leverageOf = (config: any): number => num(config?.open?.leverage) || DEFAULT_LEVERAGE;

const isLong = (pos: Pick<PositionRow, 'side'>): boolean => String(pos.side).toUpperCase() !== 'SELL';
const sideOf = (pos: Pick<PositionRow, 'position_side'>): string => String(pos.position_side || 'BOTH').toUpperCase();

function kindOf(order: any, pos: PositionRow): OrderKind | null {
  const id = String(order?.clientOrderId ?? order?.clientAlgoId ?? '');
  if (!id.startsWith(ownTag(pos))) return null;
  const kind = id.slice(ownTag(pos).length, ownTag(pos).length + 2);
  return ['en', 'tp', 'sl', 'tr', 'cl'].includes(kind) ? (kind as OrderKind) : null;
}

const newId = (pos: PositionRow, kind: OrderKind): string =>
  ownTag(pos) + kind + randomUUID().replace(/-/g, '').slice(0, 10);

/** The only path for futures orders. Tags each order with its position. */
export function postFuturesOrder(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  kind: OrderKind,
  params: { type: string } & Record<string, unknown>,
): Promise<any> {
  const entrySide = isLong(pos) ? 'BUY' : 'SELL';
  const exitSide = isLong(pos) ? 'SELL' : 'BUY';
  return deps.common.sendBinanceRequest(creds, 'POST', 'FUTURES', '/fapi/v1/order', {
    symbol: pos.symbol,
    side: kind === 'en' ? entrySide : exitSide,
    positionSide: sideOf(pos),
    // Hedge mode disallows `reduceOnly`. The side comes from `positionSide`.
    ...(kind !== 'en' && sideOf(pos) === 'BOTH' ? { reduceOnly: 'true' } : {}),
    // RESULT includes the final market fill in the response (the default only acknowledges receipt).
    ...(params.type === 'MARKET' ? { newOrderRespType: 'RESULT' } : {}),
    ...params,
    newClientOrderId: newId(pos, kind),
  });
}

function postStop(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  kind: 'sl' | 'tr',
  params: Record<string, unknown>,
): Promise<any> {
  return deps.common.sendBinanceRequest(creds, 'POST', 'FUTURES', '/fapi/v1/algoOrder', {
    algoType: 'CONDITIONAL',
    symbol: pos.symbol,
    side: isLong(pos) ? 'SELL' : 'BUY',
    positionSide: sideOf(pos),
    ...(sideOf(pos) === 'BOTH' ? { reduceOnly: 'true' } : {}),
    ...params,
    clientAlgoId: newId(pos, kind),
  });
}

interface OwnOpen {
  orders: any[];
  stops: any[];
}

async function openOwn(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow): Promise<OwnOpen> {
  const send = deps.common.sendBinanceRequest;
  const [orders, algo] = await Promise.all([
    send(creds, 'GET', 'FUTURES', '/fapi/v1/openOrders', { symbol: pos.symbol }),
    send(creds, 'GET', 'FUTURES', '/fapi/v1/openAlgoOrders', { symbol: pos.symbol }),
  ]);
  const algos = Array.isArray(algo) ? algo : algo?.orders;
  if (!Array.isArray(orders) || !Array.isArray(algos)) throw new Error('Could not read open orders.');
  return { orders: orders.filter((o) => kindOf(o, pos)), stops: algos.filter((o) => kindOf(o, pos)) };
}

/** Cancel the specified orders of ours. Already closed orders are fine. */
async function cancel(deps: FuturesDeps, creds: ApiCreds, symbol: string, open: Partial<OwnOpen>): Promise<void> {
  let firstError: unknown;
  const drop = async (path: string, params: Record<string, unknown>, again = true): Promise<void> => {
    try {
      await deps.common.sendBinanceRequest(creds, 'DELETE', 'FUTURES', path, { symbol, ...params });
    } catch (err) {
      if (hasCode(err, -2011, -2013)) return;
      if (again) {
        await deps.sleep(300);
        return drop(path, params, false);
      }
      firstError ??= err;
    }
  };
  for (const o of open.orders ?? []) await drop('/fapi/v1/order', { orderId: o.orderId });
  for (const s of open.stops ?? []) await drop('/fapi/v1/algoOrder', { algoId: s.algoId });
  if (firstError) throw firstError;
}

/** Cancel our pending entries except `keep` and return their final states. */
export async function cancelPendingEntries(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  keep = new Set<string>(),
): Promise<any[]> {
  const { orders } = await openOwn(deps, creds, pos);
  return cancelAndRead(deps, creds, pos, orders.filter((o) => kindOf(o, pos) === 'en' && !keep.has(String(o.orderId))));
}

/** Cancel and return final states. Orders may fill partially or fully just before cancellation. */
async function cancelAndRead(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, orders: any[]): Promise<any[]> {
  await cancel(deps, creds, pos.symbol, { orders });
  const last: any[] = [];
  for (const o of orders) {
    last.push(
      await deps.common.sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v1/order', {
        symbol: pos.symbol,
        orderId: o.orderId,
      }),
    );
  }
  return last;
}

export async function readRisk(deps: FuturesDeps, creds: ApiCreds, symbol: string): Promise<any[]> {
  const rows = await deps.common.sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v2/positionRisk', { symbol });
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`Could not read exchange position (${symbol}).`);
  return rows;
}

/** Total exchange quantity on this side, including the user's own. */
export function heldAmount(rows: any[], pos: Pick<PositionRow, 'side' | 'position_side'>): number {
  const side = sideOf(pos);
  const row = rows.find((r) => String(r.positionSide ?? 'BOTH').toUpperCase() === side);
  if (!row) throw new Error('Exchange position mode changed; could not read position.');
  const amount = num(row.positionAmt);
  return Math.max(0, side === 'SHORT' ? Math.abs(amount) : isLong(pos) ? amount : -amount);
}

/** Exchange quantity unexplained by our `owned` amount. Also detects opposite positions in one-way mode. */
export function foreignAmount(rows: any[], pos: Pick<PositionRow, 'side' | 'position_side'>, owned: number): number {
  const side = sideOf(pos);
  if (side !== 'BOTH') return Math.abs(heldAmount(rows, pos) - owned);
  const row = rows.find((r) => String(r.positionSide ?? 'BOTH').toUpperCase() === 'BOTH');
  if (!row) throw new Error('Exchange position mode changed; could not read position.');
  return Math.abs(num(row.positionAmt) - (isLong(pos) ? owned : -owned));
}

/**
 * Set leverage and margin type. If verification fails, throw and send no order.
 * Both sides of the symbol share these settings. Leave them unchanged while a position is open.
 */
export async function ensureFuturesSettings(
  deps: FuturesDeps,
  creds: ApiCreds,
  symbol: string,
  config: any,
  rows: any[],
): Promise<void> {
  const send = deps.common.sendBinanceRequest;
  const leverage = leverageOf(config);
  const marginType = config?.open?.isolated === false || config?.open?.isolated === 'false' ? 'CROSSED' : 'ISOLATED';
  const wanted = marginType === 'ISOLATED' ? 'isolated' : 'cross';
  const sameLeverage = rows.every((r) => num(r.leverage) === leverage);
  const sameMargin = rows.every((r) => String(r.marginType).toLowerCase() === wanted);
  if (sameLeverage && sameMargin) return;
  if (rows.some((r) => num(r.positionAmt) !== 0)) {
    throw new AppError(
      'TRADE',
      `Trade rejected: ${symbol} has an open position with different leverage/margin settings; changing them would affect that position.`,
      400,
    );
  }
  try {
    if (!sameMargin) {
      await send(creds, 'POST', 'FUTURES', '/fapi/v1/marginType', { symbol, marginType }).catch((err) => {
        // -4046: already set to this type
        if (!hasCode(err, -4046)) throw err;
      });
    }
    if (!sameLeverage) {
      const res = await send(creds, 'POST', 'FUTURES', '/fapi/v1/leverage', { symbol, leverage });
      if (num(res?.leverage) !== leverage) throw new Error(`exchange reported ${res?.leverage}x`);
    }
  } catch (err) {
    throw new AppError(
      'TRADE',
      `Trade rejected: Could not set ${symbol} leverage to ${leverage}x ${marginType} (${text(err)}). Order not sent.`,
      400,
    );
  }
}

/** All orders we placed since the position opened, including closed orders. */
async function readOwnOrders(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  events: EventRow[],
): Promise<any[]> {
  const own = await readRecentOrders(deps, creds, pos);
  if (deps.now().getTime() - new Date(pos.opened_at).getTime() < 6 * DAY_MS) return own;
  // The list covers seven days by placement time. Query older orders individually.
  const listed = new Set(own.map((o) => String(o.orderId)));
  const logged = loggedFills(events);
  const ids = new Set(events.filter((e) => ORDER_EVENTS.has(e.event_type) && e.order_id).map((e) => e.order_id!));
  for (const id of ids) {
    if (listed.has(id) || (logged.has(id) && logged.get(id)!.kind !== 'en')) continue;
    const order = await readOrder(deps, creds, pos, id);
    if (order) own.push(order);
  }
  return own;
}

const ORDER_EVENTS = new Set(['ENTRY_SUBMITTED', 'DCA_SUBMITTED', 'TIMEOUT_MARKET_ENTRY', 'TP_PLACED', 'LIMIT_CLOSE_PLACED']);

/** Read one order. Return null if absent from the exchange or not ours. */
async function readOrder(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, id: unknown): Promise<any | null> {
  try {
    const order = await deps.common.sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v1/order', {
      symbol: pos.symbol,
      orderId: Number(id),
    });
    return ownsOrder(order, pos) ? order : null;
  } catch (err) {
    if (hasCode(err, -2013)) return null;
    throw err;
  }
}

async function readRecentOrders(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow): Promise<any[]> {
  const oldest = deps.now().getTime() - 7 * DAY_MS + 60_000;
  let page: Record<string, unknown> = {
    startTime: Math.max(oldest, new Date(pos.opened_at).getTime() - 300_000),
  };
  const own: any[] = [];
  for (let i = 0; i < 10; i++) {
    const rows = await deps.common.sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v1/allOrders', {
      symbol: pos.symbol,
      limit: PAGE,
      ...page,
    });
    if (!Array.isArray(rows)) throw new Error('Could not read order history.');
    own.push(...rows.filter((o) => ownsOrder(o, pos)));
    if (rows.length < PAGE) return own;
    page = { orderId: Number(rows[rows.length - 1].orderId) + 1 };
  }
  throw new Error('Order history is too long to read.');
}

interface Fill {
  id: string;
  kind: OrderKind;
  qty: number;
  price: number;
  fee: number;
  live: boolean;
  /** Last fill time (ms). */
  at: number;
  /** Individual trades: [time, quantity, price]. One order may fill both before and after another. */
  parts?: [number, number, number][];
  /** Commission unavailable. Saved an estimate and will retry on the next sync. */
  estimated?: boolean;
  /** Outside order from a user sale or liquidation. */
  outside?: boolean;
  /** Not yet logged at this quantity. */
  fresh: boolean;
  raw?: any;
}

const EVENT_OF: Record<OrderKind, string> = {
  en: 'ENTRY_FILLED',
  tp: 'TP_FILLED',
  sl: 'SL_FILLED',
  tr: 'SL_FILLED',
  cl: 'MANUAL_CLOSE',
};
const KIND_OF: Record<string, OrderKind> = {
  ENTRY_FILLED: 'en',
  TP_FILLED: 'tp',
  SL_FILLED: 'sl',
  MANUAL_CLOSE: 'cl',
};

function loggedFills(events: EventRow[]): Map<string, Fill> {
  const fills = new Map<string, Fill>();
  for (const e of events) {
    const kind = KIND_OF[e.event_type];
    if (!kind || !e.order_id || num(e.quantity) <= (fills.get(e.order_id)?.qty ?? 0)) continue;
    const raw = e.raw_payload as any;
    fills.set(e.order_id, {
      id: e.order_id,
      kind: (raw?.kind as OrderKind) ?? kind,
      qty: num(e.quantity),
      price: num(e.price),
      fee: num(raw?.fee),
      estimated: raw?.estimated === true,
      outside: raw?.outside === true,
      parts: Array.isArray(raw?.parts) ? raw.parts : undefined,
      at: num(raw?.at ?? raw?.updateTime ?? raw?.time) || new Date(e.created_at).getTime(),
      live: false,
      fresh: false,
    });
  }
  return fills;
}

async function tradesFee(deps: FuturesDeps, trades: any[]): Promise<number> {
  let fee = 0;
  for (const t of trades) fee += await deps.common.convertFeeToUsdt(num(t.commission), String(t.commissionAsset || 'USDT'));
  return fee;
}

async function toFill(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, order: any): Promise<Fill> {
  const qty = num(order.executedQty);
  const price = num(order.avgPrice) || num(order.cumQuote) / qty;
  // Highest standard exchange rate, used only if the trade list is unavailable.
  let fee = qty * price * 0.0005;
  let estimated = true;
  let at = num(order.updateTime ?? order.time);
  let parts: Fill['parts'];
  try {
    const trades = await deps.common.sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v1/userTrades', {
      symbol: pos.symbol,
      orderId: order.orderId,
    });
    const listed = Array.isArray(trades) ? trades.reduce((s, t) => s + num(t.qty), 0) : 0;
    if (listed > 0) {
      fee = (await tradesFee(deps, trades)) * (qty / listed);
      estimated = false;
      // Cancellation also changes `updateTime`. Closing sequence requires the last fill time.
      at = Math.max(...trades.map((t: any) => num(t.time))) || at;
      if (Math.abs(listed - qty) <= QTY_EPSILON) parts = trades.map((t: any) => [num(t.time), num(t.qty), num(t.price)]);
    }
  } catch (err) {
    deps.log.warn(`[Futures] Could not read fee for ${pos.symbol}, using estimate: ${text(err)}`);
  }
  return {
    id: String(order.orderId),
    kind: kindOf(order, pos) ?? 'cl',
    qty,
    price,
    fee,
    live: isLive(order),
    at,
    parts,
    estimated,
    fresh: true,
    raw: order,
  };
}

/**
 * The exchange holds less than our remainder and our exits cannot explain it. The user closed some or all
 * manually, or liquidation occurred. Find the shortfall in the latest exit trades after `since`.
 */
async function outsideExits(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  fills: Map<string, Fill>,
  missing: number,
  since: number,
): Promise<{ found: Fill[]; left: number }> {
  const oldest = deps.now().getTime() - 7 * DAY_MS + 60_000;
  const trades = await deps.common.sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v1/userTrades', {
    symbol: pos.symbol,
    startTime: Math.max(oldest, since),
    limit: PAGE,
  });
  const exitSide = isLong(pos) ? 'SELL' : 'BUY';
  const found = new Map<string, Fill>();
  let left = missing;
  const list: any[] = Array.isArray(trades) ? trades : [];
  // Count later fills of the same order without recounting the recorded portion.
  const unused = (id: string): number =>
    list.filter((t) => String(t.orderId) === id).reduce((s, t) => s + num(t.qty), 0) -
    (fills.get(id)?.qty ?? 0) -
    (found.get(id)?.qty ?? 0);
  for (const t of [...list].reverse()) {
    if (left <= QTY_EPSILON) break;
    const id = String(t.orderId);
    // Exits before our first entry belong to earlier positions.
    if (num(t.time) < since) break;
    if (t.side !== exitSide || String(t.positionSide ?? 'BOTH').toUpperCase() !== sideOf(pos)) continue;
    if (fills.has(id) && !fills.get(id)!.outside) continue;
    const qty = Math.min(left, num(t.qty), unused(id));
    if (qty <= QTY_EPSILON) continue;
    const fee = (await tradesFee(deps, [t])) * (qty / num(t.qty));
    const old = found.get(id);
    const total = (old?.qty ?? 0) + qty;
    found.set(id, {
      id,
      kind: 'cl',
      qty: total,
      price: ((old?.price ?? 0) * (old?.qty ?? 0) + num(t.price) * qty) / total,
      fee: (old?.fee ?? 0) + fee,
      live: false,
      outside: true,
      at: Math.max(old?.at ?? 0, num(t.time)),
      parts: [...(old?.parts ?? []), [num(t.time), qty, num(t.price)]],
      fresh: true,
      raw: { outside: true, orderId: t.orderId, time: t.time },
    });
    left -= qty;
  }
  return { found: [...found.values()], left };
}

/** Process fills in order for average cost of the remainder and gross exit profit against the average at each exit. */
function runningCost(fills: Fill[], long: boolean): { avg: number; gross: number } {
  let qty = 0;
  let avg = 0;
  let gross = 0;
  const steps = fills.flatMap((f) =>
    (f.parts ?? [[f.at, f.qty, f.price]]).map(([at, q, price]) => ({ at, q, price, entry: f.kind === 'en' })),
  );
  for (const s of steps.sort((a, b) => a.at - b.at || Number(b.entry) - Number(a.entry))) {
    if (s.entry) {
      avg = (avg * qty + s.price * s.q) / (qty + s.q);
      qty += s.q;
    } else {
      gross += (long ? 1 : -1) * (s.price - avg) * s.q;
      qty = Math.max(0, qty - s.q);
    }
  }
  return { avg, gross };
}

export interface FuturesSync {
  open: boolean;
  /** Quantity we can close now, capped at the lesser of our remainder and the exchange quantity. */
  held: number;
  /** Quantity opened by our orders and still open. */
  remaining: number;
  /** Average cost of the remainder. */
  entry?: number;
}

export interface SyncOptions {
  source?: string;
  /** Fill known from the stream or order response. Wait until the exchange lists it. */
  seen?: { orderId: unknown; qty: unknown };
  /** Reason to record if we closed the position. */
  closeReason?: string;
  /** Close in progress. Skip protection checks. */
  closing?: boolean;
  /** Close failed. Restore the TP we canceled. */
  restoreTp?: boolean;
  /** Orders just queried individually. Prefer these over a stale list. */
  known?: any[];
}

const CLOSED: FuturesSync = { open: false, held: 0, remaining: 0 };

/** Sync record and protection with our own exchange orders. Safe to repeat. */
export async function syncFuturesPosition(
  deps: FuturesDeps,
  creds: ApiCreds,
  positionId: number,
  opts: SyncOptions = {},
): Promise<FuturesSync> {
  const { db, log, common } = deps;
  const source = opts.source ?? 'WEBSOCKET';
  const [pos] = await findPositions(db, { id: positionId, status: 'OPEN', marketType: 'FUTURES' });
  if (!pos) return CLOSED;
  const { symbol } = pos;
  const long = isLong(pos);
  const config = configOf(pos);
  const events = await listEvents(db, pos.id);
  const { stepSize } = await common.getFuturesSymbolFilters(symbol, creds.isTestnet);
  const tradable = (q: number): boolean => num(common.quantityRound(q + QTY_EPSILON, stepSize)) > 0;

  // 1. Our fills
  let orders = await readOwnOrders(deps, creds, pos, events);
  for (const k of opts.known ?? []) {
    const listed = orders.find((o) => String(o.orderId) === String(k.orderId));
    if (!listed || num(listed.executedQty) <= num(k.executedQty)) orders = [...orders.filter((o) => o !== listed), k];
  }
  const seenQty = num(opts.seen?.qty);
  for (let i = 0; seenQty > 0; i++) {
    const seenId = String(opts.seen?.orderId);
    if (num(orders.find((o) => String(o.orderId) === seenId)?.executedQty) >= seenQty - QTY_EPSILON) break;
    // The list may lag. Query directly and wait for the known fill before proceeding.
    const order = await readOrder(deps, creds, pos, seenId);
    if (order) orders = [...orders.filter((o) => String(o.orderId) !== seenId), order];
    if (num(order?.executedQty) >= seenQty - QTY_EPSILON) break;
    if (i >= 5) throw new Error(`Filled order not visible on exchange (${symbol} #${seenId}).`);
    await deps.sleep(400);
  }
  const fills = loggedFills(events);
  for (const o of orders) {
    const known = fills.get(String(o.orderId));
    if (num(o.executedQty) <= (known?.qty ?? 0) + QTY_EPSILON) {
      if (known) {
        known.live = isLive(o);
        if (known.estimated && num(o.executedQty) >= known.qty - QTY_EPSILON) Object.assign(known, await toFill(deps, creds, pos, o), { fresh: false });
      }
      continue;
    }
    fills.set(String(o.orderId), await toFill(deps, creds, pos, o));
  }

  const entries = [...fills.values()].filter((f) => f.kind === 'en');
  const entryQty = entries.reduce((s, f) => s + f.qty, 0);
  // Pending entry budget counts toward bot limits (DCA and total amount).
  const pendingCost = orders
    .filter((o) => isLive(o) && kindOf(o, pos) === 'en')
    .reduce((s, o) => s + (num(o.origQty) - num(o.executedQty)) * num(o.price), 0);
  if (entryQty <= 0) {
    // An unlisted order may reflect exchange lag. Avoid closing immediately.
    const lost = orders.length === 0 && deps.now().getTime() - new Date(pos.opened_at).getTime() < LOST_ENTRY_MS;
    if (lost || orders.some(isLive) || (await openOwn(deps, creds, pos)).orders.length > 0) {
      if (pendingCost > 0) await common.updateSignalPosition(pos.id, { total_amount_usd: pendingCost });
      return { open: true, held: 0, remaining: 0 };
    }
    await common.updateSignalPosition(pos.id, { status: 'CLOSED', close_reason: opts.closeReason ?? 'ORDER_CANCELED' });
    await common.insertSignalEventLog({
      signal_position_id: pos.id,
      source,
      event_type: 'POSITION_CLOSED',
      message: `Closed before entry order filled (${symbol}).`,
    });
    return CLOSED;
  }
  const entryPrice = entries.reduce((s, f) => s + f.qty * f.price, 0) / entryQty;

  const exitQty = (): number => [...fills.values()].reduce((s, f) => (f.kind === 'en' ? s : s + f.qty), 0);
  let remaining = Math.max(0, entryQty - exitQty());
  let onExchange = heldAmount(await readRisk(deps, creds, symbol), pos);

  // 2. Exchange quantity falls short of our remainder and our exits cannot explain it
  if (tradable(remaining - onExchange)) {
    const times = orders.filter((o) => kindOf(o, pos) === 'en' && num(o.time) > 0).map((o) => num(o.time));
    const since = times.length > 0 ? Math.min(...times) : new Date(pos.opened_at).getTime() - 60_000;
    let outside = await outsideExits(deps, creds, pos, fills, remaining - onExchange, since);
    for (let i = 0; i < 2 && tradable(outside.left); i++) {
      await deps.sleep(500);
      onExchange = heldAmount(await readRisk(deps, creds, symbol), pos);
      if (!tradable(remaining - onExchange)) break;
      outside = await outsideExits(deps, creds, pos, fills, remaining - onExchange, since);
    }
    const recent = deps.now().getTime() - Math.max(...entries.map((f) => f.at)) < LAG_MS;
    if (recent && tradable(remaining - onExchange) && tradable(outside.left)) {
      // Just entered with no sale explaining the gap. The exchange response lags. Protect based on our fill.
      log.warn(`[Futures] ${symbol}: exchange reports ${onExchange}, filled ${remaining}; using filled quantity.`);
      onExchange = remaining;
    }
    // While a position remains, process only shortfalls fully explained by sales.
    if (tradable(remaining - onExchange) && (!tradable(onExchange) || !tradable(outside.left))) {
      for (const f of outside.found) {
        const before = fills.get(f.id);
        if (before) {
          const qty = before.qty + f.qty;
          const parts = [...(before.parts ?? [[before.at, before.qty, before.price]]), ...(f.parts ?? [])] as Fill['parts'];
          fills.set(f.id, { ...f, qty, parts, fee: before.fee + f.fee, price: (before.price * before.qty + f.price * f.qty) / qty });
          continue;
        }
        // This could be our own order appearing late.
        const order = await common
          .sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v1/order', { symbol, orderId: Number(f.id) })
          .catch(() => null);
        fills.set(f.id, order && ownsOrder(order, pos) ? { ...f, outside: false, kind: kindOf(order, pos) ?? 'cl', raw: order } : f);
      }
      if (tradable(outside.left)) {
        log.error(`[Futures] ${symbol}: position is gone on exchange but closing trade not found; using current price.`);
        const price = await common.getCurrentPrice('FUTURES', symbol, creds.isTestnet);
        fills.set('unknown', { id: 'unknown', kind: 'cl', qty: outside.left, price, fee: 0, live: false, at: deps.now().getTime(), fresh: true });
      }
      remaining = tradable(onExchange) ? Math.max(0, entryQty - exitQty()) : 0;
    }
  }

  // 3. Record
  const exits = [...fills.values()].filter((f) => f.kind !== 'en').sort((a, b) => a.at - b.at);
  const closedQty = exits.reduce((s, f) => s + f.qty, 0);
  const closedQuote = exits.reduce((s, f) => s + f.qty * f.price, 0);
  const fees = [...fills.values()].reduce((s, f) => s + f.fee, 0);
  // Once closed, the total buy/sell difference is final. While open, value each exit at the average then.
  const live = runningCost([...fills.values()], long);
  const basis = tradable(remaining) && live.avg > 0 ? live.avg : entryPrice;
  const gross = tradable(remaining) ? live.gross : (long ? 1 : -1) * (closedQuote - entryPrice * closedQty);
  const pnl = gross - fees;
  const cost = entryPrice * entryQty;
  const record: Record<string, unknown> = {
    avg_entry_price: basis,
    total_quantity: entryQty,
    total_amount_usd: cost + pendingCost,
    realized_pnl: pnl,
    realized_pnl_pct: (pnl / (cost / leverageOf(config))) * 100,
    ...(closedQty > 0 ? { avg_close_price: closedQuote / closedQty } : {}),
  };
  await common.updateSignalPosition(pos.id, record);

  let entryLogged = false;
  for (const f of fills.values()) {
    // Log exits once on completion and entries on each new fill.
    if (!f.fresh || (f.kind !== 'en' && f.live)) continue;
    entryLogged ||= f.kind === 'en';
    await common.insertSignalEventLog({
      signal_position_id: pos.id,
      source,
      event_type: EVENT_OF[f.kind],
      order_id: f.id,
      price: f.price,
      quantity: f.qty,
      message: `${symbol} ${EVENT_OF[f.kind]}: ${f.qty} @ ${f.price} (fee ${f.fee.toFixed(4)} USDT)`,
      raw_payload: { ...f.raw, kind: f.kind, fee: f.fee, estimated: f.estimated, at: f.at, parts: f.parts },
    });
  }

  // 4. Closed?
  if (!tradable(remaining)) {
    // A pending entry may have filled during the check. Cancel first, then reread all fills.
    const left = await openOwn(deps, creds, pos);
    const settled = new Set((opts.known ?? []).filter((o) => !isLive(o)).map((o) => String(o.orderId)));
    const pending = new Map(
      [...orders.filter(isLive), ...left.orders]
        .filter((o) => kindOf(o, pos) === 'en' && !settled.has(String(o.orderId)))
        .map((o) => [String(o.orderId), o]),
    );
    if (pending.size > 0) {
      const last = await cancelAndRead(deps, creds, pos, [...pending.values()]);
      if (last.some(isLive)) throw new Error(`Could not cancel pending entry order for ${symbol}.`);
      return syncFuturesPosition(deps, creds, pos.id, { ...opts, known: [...(opts.known ?? []), ...last] });
    }
    // A leftover stop could close a future user position. If cancellation fails, keep the record open and retry.
    await cancel(deps, creds, symbol, left);
    const last = exits[exits.length - 1]?.kind;
    const reason =
      last === 'cl'
        ? (opts.closeReason ?? 'MANUAL_CLOSE')
        : last === 'tp' || pnl > 0
          ? 'TAKE_PROFIT'
          : events.some((e) => e.event_type === 'BREAKEVEN_TRIGGERED')
            ? 'BREAKEVEN'
            : 'STOP_LOSS';
    await common.updateSignalPosition(pos.id, { ...record, status: 'CLOSED', close_reason: reason });
    log.info(`[Futures] ${symbol} closed (#${pos.id}, ${reason}): net ${pnl.toFixed(4)} USDT`);
    return CLOSED;
  }

  // 5. Protection
  const held = Math.min(remaining, onExchange);
  const state: FuturesSync = { open: true, held, remaining, entry: basis };
  if (!tradable(held) || opts.closing) return state;
  let open = await openOwn(deps, creds, pos);
  const tpFills = exits.filter((f) => f.kind === 'tp');
  if (tpFills.length > 0) {
    const pending = open.orders.filter((o) => kindOf(o, pos) === 'en');
    await cancel(deps, creds, symbol, { orders: pending });
  }

  const lastIndex = (type: string): number => events.map((e) => e.event_type).lastIndexOf(type);
  const set = lastIndex('PROTECTION_SET');
  /** Fill during check. Restart with the orders just read. */
  const again = (known: any[]): Promise<FuturesSync> =>
    syncFuturesPosition(deps, creds, pos.id, { ...opts, known: [...(opts.known ?? []), ...known] });
  const shared = tradable(onExchange - remaining);
  /** TP plus pending limit close must fit our share. The exchange drops excess TP automatically (seen on demo). */
  const tpBudget = (): number => {
    const waiting = open.orders.filter((o) => kindOf(o, pos) === 'cl').reduce((s, o) => s + num(o.origQty) - num(o.executedQty), 0);
    return Math.max(0, held - waiting);
  };
  /** Fill accounted for in this sync. */
  const counted = (o: any): number => fills.get(String(o.orderId))?.qty ?? 0;
  // Price already crossed the stop level. A new stop would trigger immediately.
  const stopNow = async (): Promise<FuturesSync> => {
    const res = await postFuturesOrder(deps, creds, pos, 'sl', {
      type: 'MARKET',
      quantity: common.quantityRound(held + QTY_EPSILON, stepSize),
    });
    return syncFuturesPosition(deps, creds, pos.id, { source, seen: { orderId: res.orderId, qty: res.executedQty } });
  };
  if (entryLogged || lastIndex('ENTRY_FILLED') > set) {
    const result = await setProtection(deps, creds, pos, config, basis, held, tpBudget(), open, source, counted);
    if (result === 'passed') return stopNow();
    if (result !== 'set') return again(result);
  } else {
    const has = (kind: OrderKind) => [...open.stops, ...open.orders].some((o) => kindOf(o, pos) === kind);
    // Retry failed placements. Only report user cancellations without replacing them.
    const failed = (what: ProtectionKind) => setupFailure(events, what) !== null;
    const retry: ProtectionKind[] = [];
    // An existing stop covers only the smaller pre-add quantity. Keep trying until the new stop is in place.
    if (config.sl?.enabled && failed('SL')) retry.push('SL');
    if (config.slx?.enabled && failed('SLX')) retry.push('SLX');
    if (config.tp?.enabled && tpFills.length === 0 && (failed('TP') || opts.restoreTp)) retry.push('TP');
    if (retry.length > 0) {
      const result = await setProtection(deps, creds, pos, config, basis, held, tpBudget(), open, source, counted, retry, events);
      if (result === 'passed') return stopNow();
      if (result !== 'set') return again(result);
      open = await openOwn(deps, creds, pos);
    }
    if (config.tp?.enabled && tpFills.length === 0 && !has('tp') && !retry.includes('TP')) {
      // TP may have just filled before the list updated. Query directly before warning.
      const id = events.filter((e) => e.event_type === 'TP_PLACED').at(-1)?.order_id;
      const order = id ? await readOrder(deps, creds, pos, id) : null;
      if (order && num(order.executedQty) > counted(order) + QTY_EPSILON) return again([order]);
    }
    const wanted: [ProtectionKind, boolean][] = [
      ['SL', Boolean(config.sl?.enabled) && !has('sl')],
      ['SLX', Boolean(config.slx?.enabled) && !has('tr')],
      // A full limit close leaves no room for TP.
      ['TP', Boolean(config.tp?.enabled) && tpFills.length === 0 && !has('tp') && !has('cl')],
    ];
    for (const [what, missing] of wanted) {
      const told = events
        .slice(set + 1)
        .some((e) => e.event_type === 'PROTECTION_FAILED' && e.message?.startsWith(`[FUTURES] ${what}:`));
      if (missing && !told && !retry.includes(what)) await protectionFailed(deps, pos, source, what, NOT_ON_EXCHANGE);
    }
    open.stops = await dropExtraStops(deps, creds, pos, open.stops);
    const changed = await trimExits(deps, creds, pos, open.orders, remaining, source, counted);
    if (changed) return again(changed);
    await resizeStops(deps, creds, pos, open.stops, held, shared);
  }

  const threshold = num(config.slx?.trailingBreakeven) / 100;
  const reached = tpFills.some((f) => ((long ? 1 : -1) * (f.price - basis)) / basis >= threshold);
  // Preserve a stop the user moved past entry in their favor.
  const better = open.stops.some((s) => kindOf(s, pos) === 'sl' && (long ? 1 : -1) * (num(s.triggerPrice) - basis) >= 0);
  if (threshold > 0 && reached && !better && lastIndex('BREAKEVEN_TRIGGERED') < 0) {
    await moveStopToEntry(deps, creds, pos, basis, held, source);
  }
  return state;
}

const NOT_ON_EXCHANGE = 'No order found on the exchange for this position.';

/** Reason the last protection attempt failed, or null if placed (even if later canceled). */
function setupFailure(events: EventRow[], what: ProtectionKind): string | null {
  const prefix = `[FUTURES] ${what}: `;
  for (const e of [...events].reverse()) {
    if (e.event_type === `${what}_PLACED` || (what === 'SL' && e.event_type === 'BREAKEVEN_TRIGGERED')) return null;
    if (e.event_type !== 'PROTECTION_FAILED' || !e.message?.startsWith(prefix)) continue;
    const reason = e.message.slice(prefix.length);
    if (reason !== NOT_ON_EXCHANGE) return reason;
  }
  return null;
}

/** If canceling the old stop failed and two of the same type remain, keep only the newest. */
async function dropExtraStops(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, stops: any[]): Promise<any[]> {
  const newest = (s: any) => stops.every((o) => kindOf(o, pos) !== kindOf(s, pos) || num(o.algoId) <= num(s.algoId));
  const extra = stops.filter((s) => !newest(s));
  if (extra.length === 0) return stops;
  await cancel(deps, creds, pos.symbol, { stops: extra }).catch((err) =>
    deps.log.warn(`[Futures] Could not remove extra stop for ${pos.symbol}: ${text(err)}`),
  );
  return stops.filter(newest);
}

/**
 * Cap total limit exits at our remainder after a limit close or manual sale. Excess would sell the user's
 * same-side quantity. Start with the farthest TP. TP and limit close share quantity. Return queried orders if a fill occurs during cancellation.
 */
async function trimExits(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  orders: any[],
  remaining: number,
  source: string,
  counted: (order: any) => number,
): Promise<any[] | null> {
  const { common } = deps;
  const { stepSize, minNotional } = await common.getFuturesSymbolFilters(pos.symbol, creds.isTestnet);
  const rest = (o: any): number => num(o.origQty) - num(o.executedQty);
  const dir = isLong(pos) ? 1 : -1;
  const ofKind = (kind: OrderKind) => orders.filter((o) => kindOf(o, pos) === kind).sort((a, b) => dir * (num(a.price) - num(b.price)));
  const plan: { order: any; kind: 'tp' | 'cl'; quantity: string }[] = [];
  const fit = (kind: 'tp' | 'cl', budget: number): number => {
    let left = budget;
    for (const order of ofKind(kind)) {
      if (rest(order) > left + QTY_EPSILON) plan.push({ order, kind, quantity: common.quantityRound(left + QTY_EPSILON, stepSize) });
      left = Math.max(0, left - rest(order));
    }
    return left;
  };
  fit('tp', fit('cl', remaining));
  for (const { order, kind, quantity } of plan) {
    const [last] = await cancelAndRead(deps, creds, pos, [order]);
    if (num(last.executedQty) > counted(last) + QTY_EPSILON) return [last];
    if (num(quantity) * num(order.price) < (minNotional || 5)) continue;
    const res = await postFuturesOrder(deps, creds, pos, kind, { type: 'LIMIT', timeInForce: 'GTC', price: order.price, quantity });
    await common.insertSignalEventLog({
      signal_position_id: pos.id,
      source,
      event_type: kind === 'tp' ? 'TP_PLACED' : 'LIMIT_CLOSE_PLACED',
      order_id: res.orderId,
      price: order.price,
      quantity,
      message: `${pos.symbol} exit order resized to remaining quantity: ${quantity} @ ${order.price}`,
    });
  }
  return null;
}

async function protectionFailed(deps: FuturesDeps, pos: PositionRow, source: string, what: ProtectionKind, reason: string, notify = true) {
  deps.log.error(`[Futures] ${pos.symbol} ${what}: ${reason}`);
  await deps.common.insertSignalEventLog({
    signal_position_id: pos.id,
    source,
    event_type: 'PROTECTION_FAILED',
    message: `[FUTURES] ${what}: ${reason}`,
  });
  if (notify) deps.common.notifier.protectionFailed(pos.id, what, reason);
}

/**
 * Set TP, SL and trailing stop for current holdings and remove old orders. Keep the old stop
 * until the new one is in place. Return `passed` if price already crossed the stop level. If the old TP
 * filled during cancellation, return the queried orders (quantity changed, restart sync).
 * With `retry`, retry only those protections. Avoid reporting the same error twice.
 */
async function setProtection(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  config: any,
  entry: number,
  held: number,
  tpHeld: number,
  old: OwnOpen,
  source: string,
  counted: (order: any) => number,
  retry?: ProtectionKind[],
  events: EventRow[] = [],
): Promise<'set' | 'passed' | any[]> {
  const { common, log } = deps;
  const { symbol } = pos;
  const { tickSize, stepSize, minNotional } = await common.getFuturesSymbolFilters(symbol, creds.isTestnet);
  const dir = isLong(pos) ? 1 : -1;
  const priceAt = (pct: unknown, sign: number): string =>
    common.precisionRound(entry * (1 + (dir * sign * num(pct)) / 100), tickSize);
  const round = (q: number): string => common.quantityRound(q + QTY_EPSILON, stepSize);
  const quantity = round(held);
  const working = (mode: unknown): string => (mode === 'mp' || mode === 'mark' ? 'MARK_PRICE' : 'CONTRACT_PRICE');
  const failures: { what: ProtectionKind; reason: string }[] = [];
  const wants = (what: ProtectionKind): boolean => !retry || retry.includes(what);
  const placed = (event_type: string, order_id: unknown, price: unknown, qty: unknown) =>
    common.insertSignalEventLog({
      signal_position_id: pos.id,
      source,
      event_type,
      order_id,
      price,
      quantity: qty,
      message: `${symbol} ${event_type}: ${qty} @ ${price}`,
    });

  if (wants('SL') && config.sl?.enabled && num(config.sl.ofs) > 0) {
    const trigger = priceAt(config.sl.ofs, -1);
    const limit = config.sl.orderType === 'stop-limit';
    const params = {
      type: limit ? 'STOP' : 'STOP_MARKET',
      triggerPrice: trigger,
      quantity,
      workingType: working(config.sl.virtualMode),
      ...(limit ? { timeInForce: 'GTC', price: common.precisionRound(num(trigger) * (1 - dir * 0.005), tickSize) } : {}),
    };
    try {
      const res = await postStop(deps, creds, pos, 'sl', params).catch(async (err) => {
        // Retry once immediately to maintain stop coverage. Never resend an order with unknown status.
        if (hasCode(err, -2021) || (err instanceof OrderUnknownError && !err.notFound)) throw err;
        await deps.sleep(500);
        return postStop(deps, creds, pos, 'sl', params);
      });
      await placed('SL_PLACED', res.algoId, trigger, quantity);
    } catch (err) {
      if (hasCode(err, -2021)) return 'passed';
      failures.push({ what: 'SL', reason: text(err) });
    }
  }

  if (wants('SLX') && config.slx?.enabled) {
    const rate = Math.min(5, Math.max(0.1, num(config.slx.trailingLag) || num(config.slx.trailingStep) || 1));
    const activate = num(config.slx.trailingProfit) > 0 ? priceAt(config.slx.trailingProfit, 1) : null;
    const params = {
      type: 'TRAILING_STOP_MARKET',
      callbackRate: rate.toFixed(1),
      quantity,
      workingType: working(config.slx.trailingMode),
    };
    try {
      const res = await postStop(deps, creds, pos, 'tr', activate ? { ...params, activatePrice: activate } : params).catch(
        (err) => {
          // Activation price already crossed. Start trailing immediately.
          if (!activate || !hasCode(err, -2021)) throw err;
          return postStop(deps, creds, pos, 'tr', params);
        },
      );
      await placed('SLX_PLACED', res.algoId, activate ?? entry, quantity);
    } catch (err) {
      failures.push({ what: 'SLX', reason: text(err) });
    }
  }

  // Keep the old stop if placement fails.
  const replaced = (what: ProtectionKind): boolean => wants(what) && !failures.some((f) => f.what === what);
  const stale = old.stops.filter((s) => replaced(kindOf(s, pos) === 'tr' ? 'SLX' : 'SL'));
  await cancel(deps, creds, symbol, { stops: stale }).catch((err) =>
    log.warn(`[Futures] Could not remove old stop for ${symbol}: ${text(err)}`),
  );

  const tiers: any[] = wants('TP') && num(round(tpHeld)) > 0 && config.tp?.enabled && Array.isArray(config.tp.orders) ? config.tp.orders : [];
  let given = 0;
  if (tiers.length > 0) {
    try {
      const oldTps = old.orders.filter((o) => kindOf(o, pos) === 'tp');
      const last = await cancelAndRead(deps, creds, pos, oldTps);
      if (last.some((o) => num(o.executedQty) > counted(o) + QTY_EPSILON)) return last;
      for (const [i, tier] of tiers.entries()) {
        const left = tpHeld - given;
        const last = i === tiers.length - 1;
        const price = priceAt(tier.ofs, 1);
        let qty = round(last ? left : Math.min(left, (tpHeld * num(tier.piece)) / 100));
        const min = minNotional || 5;
        if (num(qty) * num(price) < min) {
          // Carry small tiers forward. If none fit, put everything in the first tier.
          if (given > 0 || tpHeld * num(price) < min) {
            if (last && num(qty) > 0) log.warn(`[Futures] ${symbol}: last TP tier is below minimum notional, skipped.`);
            continue;
          }
          qty = round(tpHeld);
        }
        if (num(qty) <= 0) continue;
        const res = await postFuturesOrder(deps, creds, pos, 'tp', {
          type: 'LIMIT',
          timeInForce: 'GTC',
          price,
          quantity: qty,
        });
        given += num(qty);
        await placed('TP_PLACED', res.orderId, price, qty);
      }
      if (given <= 0) failures.push({ what: 'TP', reason: 'Position is too small for a TP order.' });
    } catch (err) {
      failures.push({ what: 'TP', reason: text(err) });
    }
  }

  if (!retry) {
    await common.insertSignalEventLog({
      signal_position_id: pos.id,
      source,
      event_type: 'PROTECTION_SET',
      price: entry,
      quantity,
      message: failures.length > 0 ? `${symbol} protection partially set.` : `${symbol} protection set for ${quantity}.`,
    });
  }
  for (const f of failures) {
    const known = Boolean(retry) && setupFailure(events, f.what) === f.reason;
    // Log the error again after partial TP placement or the last `TP_PLACED` would imply completion.
    if (!known || (f.what === 'TP' && given > 0)) await protectionFailed(deps, pos, source, f.what, f.reason, !known);
  }
  return 'set';
}

/**
 * Match stop quantity to the remainder. Increase undersized stops after exchange reporting delays to cover
 * the gap. Reduce after TP fills too. The exchange already caps stops in isolation, but this protects
 * later same-side additions by the user. Replacing a trailing stop loses its tracked peak, so renew it
 * only when such an addition actually exists.
 */
async function resizeStops(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  stops: any[],
  held: number,
  shared: boolean,
): Promise<void> {
  const { common, log } = deps;
  const { stepSize } = await common.getFuturesSymbolFilters(pos.symbol, creds.isTestnet);
  const quantity = common.quantityRound(held + QTY_EPSILON, stepSize);
  for (const s of stops) {
    const kind = kindOf(s, pos);
    const diff = num(s.quantity) - num(quantity);
    if ((kind !== 'sl' && kind !== 'tr') || Math.abs(diff) <= QTY_EPSILON || (diff > 0 && kind === 'tr' && !shared)) continue;
    const callback = s.callbackRate ?? configOf(pos).slx?.trailingLag;
    try {
      await postStop(deps, creds, pos, kind, {
        type: s.orderType,
        quantity,
        workingType: s.workingType,
        ...(kind === 'tr' ? { callbackRate: String(num(callback) || 1) } : { triggerPrice: s.triggerPrice }),
        ...(kind === 'tr' && num(s.activatePrice) > 0 && !s.isActivated ? { activatePrice: s.activatePrice } : {}),
        ...(s.orderType === 'STOP' ? { price: s.price, timeInForce: 'GTC' } : {}),
      });
      await cancel(deps, creds, pos.symbol, { stops: [s] });
    } catch (err) {
      // Old stop still protects the position. Retry next sync.
      log.warn(`[Futures] Could not resize stop for ${pos.symbol}: ${text(err)}`);
    }
  }
}

/** Place the new stop at `price`, then remove the old one. Keep TP and trailing stop. */
async function replaceStop(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  price: number,
  held: number,
  source: string,
  event: 'BREAKEVEN_TRIGGERED' | 'SL_PLACED' = 'BREAKEVEN_TRIGGERED',
): Promise<string> {
  const { common, log } = deps;
  const { tickSize, stepSize } = await common.getFuturesSymbolFilters(pos.symbol, creds.isTestnet);
  const old = (await openOwn(deps, creds, pos)).stops.filter((s) => kindOf(s, pos) === 'sl');
  const trigger = common.precisionRound(price, tickSize);
  const res = await postStop(deps, creds, pos, 'sl', {
    type: 'STOP_MARKET',
    triggerPrice: trigger,
    quantity: common.quantityRound(held + QTY_EPSILON, stepSize),
    workingType: 'MARK_PRICE',
  });
  await common.insertSignalEventLog({
    signal_position_id: pos.id,
    source,
    event_type: event,
    order_id: res.algoId,
    price: trigger,
    quantity: held,
    message: event === 'SL_PLACED' ? `Stop loss set by you: ${trigger}.` : `Stop moved to breakeven (${trigger}).`,
  });
  await cancel(deps, creds, pos.symbol, { stops: old }).catch((err) =>
    log.warn(`[Futures] Could not remove old stop for ${pos.symbol}: ${text(err)}`),
  );
  return trigger;
}

/** Automatic breakeven after TP moves the stop to entry. */
async function moveStopToEntry(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  entry: number,
  held: number,
  source: string,
): Promise<void> {
  try {
    await replaceStop(deps, creds, pos, entry, held, source);
  } catch (err) {
    // Old stop still in place. Retry next sync.
    deps.log.warn(`[Futures] Could not set breakeven for ${pos.symbol}, keeping old stop: ${text(err)}`);
  }
}

// ---------------------------------------------------------------- User actions

export interface ExitPlan {
  stop: number;
  /** Empty leaves only the stop. Percentage shares total 100. */
  takeProfits: { price: number; share: number }[];
}

const CHANGED = 'The position changed just now. Check it and try again.';

/** Read current state and throw if no quantity remains to manage. */
async function openState(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, source: string, known?: any[]) {
  const state = await syncFuturesPosition(deps, creds, pos.id, { source, known });
  if (!state.open) throw new AppError('USER', 'This position is no longer open.');
  if (state.held <= 0 || !state.entry) throw new AppError('USER', 'Nothing has been bought for this position yet.');
  return { ...state, entry: state.entry };
}

/** Move stop and take profits to user prices. Restore old orders on failure. */
export async function setFuturesExits(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  plan: ExitPlan,
  source: string,
): Promise<void> {
  const { common } = deps;
  const { symbol } = pos;
  const dir = isLong(pos) ? 1 : -1;
  let { held } = await openState(deps, creds, pos, source);
  const { tickSize, stepSize, minNotional } = await common.getFuturesSymbolFilters(symbol, creds.isTestnet);
  const round = (q: number): string => common.quantityRound(q + QTY_EPSILON, stepSize);
  const stop = common.precisionRound(plan.stop, tickSize);
  const tiers = plan.takeProfits.map((t) => ({ price: common.precisionRound(t.price, tickSize), share: t.share }));

  // 1. Run all checks before touching any order
  const rows = await readRisk(deps, creds, symbol);
  const row = rows.find((r) => String(r.positionSide ?? 'BOTH').toUpperCase() === sideOf(pos));
  const last = await common.getCurrentPrice('FUTURES', symbol, creds.isTestnet);
  const mark = num(row?.markPrice) || last;
  if (!(num(stop) > 0) || dir * (mark - num(stop)) <= 0)
    throw new AppError('USER', dir > 0 ? `The stop loss must be below the current price (${mark}).` : `The stop loss must be above the current price (${mark}).`);
  const liquidation = num(row?.liquidationPrice);
  if (liquidation > 0 && dir * (num(stop) - liquidation) <= 0)
    throw new AppError('USER', `This stop is too far: the position would be liquidated first, at ${liquidation}.`);
  if (tiers.some((t) => dir * (num(t.price) - last) <= 0))
    throw new AppError('USER', dir > 0 ? `Take profits must be above the current price (${last}).` : `Take profits must be below the current price (${last}).`);

  const old = await openOwn(deps, creds, pos);
  const oldTps = old.orders.filter((o) => kindOf(o, pos) === 'tp');
  const waiting = old.orders.filter((o) => kindOf(o, pos) === 'cl').reduce((s, o) => s + num(o.origQty) - num(o.executedQty), 0);
  const split = (): { price: string; quantity: string }[] => {
    const total = num(round(Math.max(0, held - waiting)));
    if (tiers.length > 0 && total <= 0)
      throw new AppError('USER', 'Limit close orders are already waiting for more than the position has left. Cancel them first.');
    let given = 0;
    return tiers.map((t, i) => {
      const quantity = round(i === tiers.length - 1 ? total - given : (total * t.share) / 100);
      given += num(quantity);
      if (num(quantity) * num(t.price) < (minNotional || 5))
        throw new AppError('USER', `Each part must be worth at least ${minNotional || 5} USDT. Use fewer or bigger parts.`);
      return { price: t.price, quantity };
    });
  };
  let orders = split();

  // 2. Take profits first, then stop. Keep the old stop until the new one is in place.
  const rest = (o: any): number => num(o.origQty) - num(o.executedQty);
  const key = (list: { price: unknown; quantity: unknown }[]): string => list.map((o) => `${num(o.price)}x${num(o.quantity)}`).sort().join();
  const placed: any[] = [];
  const sameTps = key(oldTps.map((o) => ({ price: o.price, quantity: rest(o) }))) === key(orders);
  try {
    if (!sameTps) {
      const canceled = await cancelAndRead(deps, creds, pos, oldTps);
      if (canceled.some((o) => num(o.executedQty) > 0)) {
        // Possible fill during cancellation. Recompute quantity from scratch.
        ({ held } = await openState(deps, creds, pos, source, canceled));
        orders = split();
      }
      for (const o of orders) {
        const res = await postFuturesOrder(deps, creds, pos, 'tp', { type: 'LIMIT', timeInForce: 'GTC', ...o });
        placed.push(res);
        await common.insertSignalEventLog({
          signal_position_id: pos.id,
          source,
          event_type: 'TP_PLACED',
          order_id: res.orderId,
          price: o.price,
          quantity: o.quantity,
          message: `Take profit set by you: ${o.price} for ${o.quantity}.`,
        });
      }
    }
    const stops = old.stops.filter((s) => kindOf(s, pos) === 'sl');
    const sameStop = stops.length === 1 && num(stops[0].triggerPrice) === num(stop) && num(stops[0].quantity) === num(round(held));
    if (!sameStop) await replaceStop(deps, creds, pos, num(stop), held, source, 'SL_PLACED');
  } catch (err) {
    const [fresh] = await findPositions(deps.db, { id: pos.id });
    if (fresh?.status !== 'OPEN') throw err;
    if (!sameTps) await restoreTakeProfits(deps, creds, pos, oldTps, placed, source, reasonOf(err));
    throw notChanged(err);
  }

  // User-removed TP does not count as missing protection.
  const config = configOf(pos);
  const enabled = tiers.length > 0 && Array.isArray(config.tp?.orders) && config.tp.orders.length > 0;
  const { tpAside, ...kept } = config;
  // Remember targets if a limit close displaced TPs and the user changed only the stop.
  const keepAside = tiers.length === 0 && oldTps.length === 0 && tpAside?.length > 0;
  if (!keepAside && (tpAside || Boolean(config.tp?.enabled) !== enabled)) {
    await updatePosition(deps.db, pos.id, { config_snapshot: { ...kept, tp: { ...config.tp, enabled } } });
  }
  if (tiers.length === 0 && oldTps.length > 0) {
    await common.insertSignalEventLog({ signal_position_id: pos.id, source, event_type: 'TP_REMOVED', message: 'Take profits removed by you.' });
  }
  await settle(deps, creds, pos, source);
}

/** Handle immediate fills and lingering old stops now. The stream handles them if reads fail. */
async function settle(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, source: string): Promise<void> {
  await syncFuturesPosition(deps, creds, pos.id, { source }).catch((err) =>
    deps.log.warn(`[Futures] ${pos.symbol}: could not sync after the change: ${text(err)}`),
  );
}

/** Avoid reporting "unchanged" for an unknown order outcome. */
function notChanged(err: unknown): AppError {
  if (err instanceof AppError) return err;
  return new AppError('USER', err instanceof OrderUnknownError ? err.message : `The orders were not changed: ${reasonOf(err)}`);
}

/**
 * Roll back partial changes by removing new TPs (`placed`) and restoring canceled ones.
 * If new orders filled, cap at the remainder to avoid selling the user's same-side quantity.
 */
async function restoreTakeProfits(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  old: any[],
  placed: any[],
  source: string,
  why: string,
): Promise<void> {
  try {
    const same = (a: any, b: any) => String(a.orderId) === String(b.orderId);
    const tps = (orders: any[]) => orders.filter((o) => kindOf(o, pos) === 'tp');
    // A lost response may leave a new order out of `placed`. Check open orders too.
    const fresh = tps((await openOwn(deps, creds, pos)).orders).filter((o) => !old.some((x) => same(x, o)));
    const known = await cancelAndRead(deps, creds, pos, [...placed.filter((o) => !fresh.some((x) => same(x, o))), ...fresh]);
    for (const o of old) known.push((await readOrder(deps, creds, pos, o.orderId)) ?? o);
    const state = await syncFuturesPosition(deps, creds, pos.id, { source, known, closing: true });
    if (!state.open) return;
    const { stepSize, minNotional } = await deps.common.getFuturesSymbolFilters(pos.symbol, creds.isTestnet);
    const live = (await openOwn(deps, creds, pos)).orders.filter((o) => kindOf(o, pos) !== 'en');
    let budget = state.held - live.reduce((s, o) => s + num(o.origQty) - num(o.executedQty), 0);
    const dir = isLong(pos) ? 1 : -1;
    for (const o of [...old].sort((a, b) => dir * (num(a.price) - num(b.price)))) {
      if (live.some((x) => same(x, o))) continue;
      const left = num(o.origQty) - num(known.find((k) => same(k, o))?.executedQty);
      const quantity = deps.common.quantityRound(Math.max(0, Math.min(left, budget)) + QTY_EPSILON, stepSize);
      if (num(quantity) <= 0 || (num(quantity) < num(o.origQty) && num(quantity) * num(o.price) < (minNotional || 5))) continue;
      budget -= num(quantity);
      const res = await postFuturesOrder(deps, creds, pos, 'tp', { type: 'LIMIT', timeInForce: 'GTC', price: o.price, quantity });
      await deps.common.insertSignalEventLog({
        signal_position_id: pos.id,
        source,
        event_type: 'TP_PLACED',
        order_id: res.orderId,
        price: o.price,
        quantity,
        message: `${pos.symbol} TP_PLACED: ${quantity} @ ${o.price}`,
      });
    }
    await settle(deps, creds, pos, source);
  } catch (err) {
    const reason = `The orders could not be changed and the old ones could not be put back: ${why}`;
    deps.log.error(`[Futures] ${pos.symbol}: could not restore take profits: ${text(err)}`);
    await protectionFailed(deps, pos, source, 'TP', reason);
    throw new AppError('USER', `The orders could not be changed and the old ones could not be put back: ${why} Check it on Binance now.`);
  }
}

/** User-requested breakeven moves the stop to entry including fees. */
export async function moveFuturesStopToEntry(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, source: string): Promise<void> {
  const { held, entry } = await openState(deps, creds, pos, source);
  const dir = isLong(pos) ? 1 : -1;
  const target = entry * (1 + dir * 0.0012);
  const row = (await readRisk(deps, creds, pos.symbol)).find((r) => String(r.positionSide ?? 'BOTH').toUpperCase() === sideOf(pos));
  const mark = num(row?.markPrice) || (await deps.common.getCurrentPrice('FUTURES', pos.symbol, creds.isTestnet));
  if (dir * (mark - target) <= 0) throw new AppError('USER', 'The position is not in enough profit yet to move the stop to the entry price.');
  try {
    await replaceStop(deps, creds, pos, target, held, source);
  } catch (err) {
    throw notChanged(err);
  }
  await settle(deps, creds, pos, source);
}

/** Limit close leaves `share` percent pending for sale at the given price and keeps the stop. */
export async function placeFuturesLimitClose(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  limitPrice: number,
  share: number,
  source: string,
): Promise<void> {
  const { common } = deps;
  const { held } = await openState(deps, creds, pos, source);
  const { tickSize, stepSize, minNotional } = await common.getFuturesSymbolFilters(pos.symbol, creds.isTestnet);
  const quantity = common.quantityRound((held * share) / 100 + QTY_EPSILON, stepSize);
  const price = common.precisionRound(limitPrice, tickSize);
  if (num(quantity) * num(price) < (minNotional || 5))
    throw new AppError('USER', `Each part must be worth at least ${minNotional || 5} USDT. Use fewer or bigger parts.`);
  const open = (await openOwn(deps, creds, pos)).orders;
  const rest = (o: any): number => num(o.origQty) - num(o.executedQty);
  const waiting = open.filter((o) => kindOf(o, pos) === 'cl').reduce((s, o) => s + rest(o), 0);
  if (num(quantity) + waiting > held + QTY_EPSILON)
    throw new AppError('USER', 'Limit close orders are already waiting for more than the position has left. Cancel them first.');
  // Shrink TPs to make room or the exchange will cancel the farthest TP.
  const tps = open.filter((o) => kindOf(o, pos) === 'tp');
  const budget = held - waiting - num(quantity);
  const shrink = tps.reduce((s, o) => s + rest(o), 0) > budget + QTY_EPSILON;
  const placed: any[] = [];
  let order: any;
  try {
    if (shrink) await scaleTakeProfits(deps, creds, pos, tps, budget, placed, source);
    order = await postFuturesOrder(deps, creds, pos, 'cl', { type: 'LIMIT', timeInForce: 'GTC', price, quantity });
  } catch (err) {
    if (shrink) await restoreTakeProfits(deps, creds, pos, tps, placed, source, reasonOf(err));
    throw notChanged(err);
  }
  if (shrink && placed.length === 0) {
    // No room for TPs. Preserve targets for restoration if the order is canceled.
    const tpAside = tps.map((o) => ({ price: o.price, origQty: rest(o) }));
    await updatePosition(deps.db, pos.id, { config_snapshot: { ...configOf(pos), tpAside } });
  }
  await common.insertSignalEventLog({
    signal_position_id: pos.id,
    source,
    event_type: 'LIMIT_CLOSE_PLACED',
    order_id: order.orderId,
    price,
    quantity,
    message: `Limit close order placed: ${price} for ${quantity}.`,
  });
  await settle(deps, creds, pos, source);
}

/**
 * Scale TPs to total `budget` at unchanged prices. Merge tiers too small to place alone
 * into the previous tier. Track orders in `placed`. Throw on partial failure for the caller to roll back.
 */
async function scaleTakeProfits(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  tps: any[],
  budget: number,
  placed: any[],
  source: string,
): Promise<void> {
  const { common } = deps;
  const { stepSize, minNotional } = await common.getFuturesSymbolFilters(pos.symbol, creds.isTestnet);
  const round = (q: number): number => num(common.quantityRound(q + QTY_EPSILON, stepSize));
  const rest = (o: any): number => num(o.origQty) - num(o.executedQty);
  const dir = isLong(pos) ? 1 : -1;
  const sorted = [...tps].sort((a, b) => dir * (num(a.price) - num(b.price)));
  const total = sorted.reduce((s, o) => s + rest(o), 0);
  const plan: { price: unknown; quantity: number }[] = [];
  let given = 0;
  sorted.forEach((o, i) => {
    const quantity = i === sorted.length - 1 ? round(budget - given) : round((budget * rest(o)) / total);
    given += quantity;
    const last = plan[plan.length - 1];
    if (last && (quantity * num(o.price) < (minNotional || 5) || last.quantity * num(last.price) < (minNotional || 5)))
      last.quantity = round(last.quantity + quantity);
    else if (quantity > 0) plan.push({ price: o.price, quantity });
  });
  // Set-aside targets have no exchange orders.
  const live = tps.filter((o) => o.orderId !== undefined);
  const canceled = await cancelAndRead(deps, creds, pos, live);
  if (canceled.some((o, i) => num(o.executedQty) > num(live[i].executedQty) + QTY_EPSILON)) throw new AppError('USER', CHANGED);
  for (const p of plan) {
    if (p.quantity * num(p.price) < (minNotional || 5)) continue;
    const quantity = common.quantityRound(p.quantity + QTY_EPSILON, stepSize);
    const res = await postFuturesOrder(deps, creds, pos, 'tp', { type: 'LIMIT', timeInForce: 'GTC', price: p.price, quantity });
    placed.push(res);
    await common.insertSignalEventLog({
      signal_position_id: pos.id,
      source,
      event_type: 'TP_PLACED',
      order_id: res.orderId,
      price: p.price,
      quantity,
      message: `${pos.symbol} exit order resized to remaining quantity: ${quantity} @ ${p.price}`,
    });
  }
}

export async function cancelFuturesLimitClose(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow, orderId: string, source: string): Promise<void> {
  const order = (await openOwn(deps, creds, pos)).orders.find((o) => kindOf(o, pos) === 'cl' && String(o.orderId) === orderId);
  if (!order) throw new AppError('USER', 'This order is no longer open.');
  const known = await cancelAndRead(deps, creds, pos, [order]);
  await deps.common.insertSignalEventLog({
    signal_position_id: pos.id,
    source,
    event_type: 'ORDER_CANCELED',
    order_id: orderId,
    price: order.price,
    message: `Limit close order canceled: ${order.price}.`,
  });
  const { open, held } = await syncFuturesPosition(deps, creds, pos.id, { source, known });
  if (!open || held <= 0) return;
  // Restore quantity taken from TPs to make room for the order.
  const orders = (await openOwn(deps, creds, pos)).orders;
  const rest = (o: any): number => num(o.origQty) - num(o.executedQty);
  const tps = orders.filter((o) => kindOf(o, pos) === 'tp');
  const waiting = orders.filter((o) => kindOf(o, pos) === 'cl').reduce((s, o) => s + rest(o), 0);
  const { tpAside, ...config } = configOf(pos);
  if (tpAside) await updatePosition(deps.db, pos.id, { config_snapshot: config });
  const covered = tps.reduce((s, o) => s + rest(o), 0);
  const aside = tps.length === 0 && tpAside?.length > 0;
  if (tps.length === 0 && !aside) return;
  const budget = aside ? held - waiting : Math.min(held - waiting, covered + rest(known[0]));
  if (budget <= covered + QTY_EPSILON) return;
  const placed: any[] = [];
  try {
    await scaleTakeProfits(deps, creds, pos, aside ? tpAside : tps, budget, placed, source);
    await settle(deps, creds, pos, source);
  } catch (err) {
    // Limit order canceled. TPs remain reduced.
    await restoreTakeProfits(deps, creds, pos, tps, placed, source, reasonOf(err));
    deps.log.warn(`[Futures] ${pos.symbol}: could not enlarge take profits: ${text(err)}`);
  }
}

/** Our pending exchange exit orders. */
export async function readFuturesExits(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow) {
  const { orders, stops } = await openOwn(deps, creds, pos);
  const rest = (o: any): number => num(o.origQty) - num(o.executedQty);
  const trailing = stops.find((s) => kindOf(s, pos) === 'tr');
  const stop = stops.find((s) => kindOf(s, pos) === 'sl');
  return {
    stop: stop ? num(stop.triggerPrice) : null,
    takeProfits: orders.filter((o) => kindOf(o, pos) === 'tp').map((o) => ({ price: num(o.price), quantity: rest(o) })),
    trailing: trailing
      ? { activatePrice: num(trailing.activatePrice) || null, callbackPct: num(trailing.callbackRate ?? configOf(pos).slx?.trailingLag) }
      : null,
    entries: orders.filter((o) => kindOf(o, pos) === 'en').map((o) => ({ price: num(o.price), quantity: rest(o) })),
    limitCloses: orders.filter((o) => kindOf(o, pos) === 'cl').map((o) => ({ orderId: String(o.orderId), price: num(o.price), quantity: rest(o) })),
  };
}

/** Only path to close at market. Keep the stop until the exchange confirms closure. */
export async function closeFuturesPosition(
  deps: FuturesDeps,
  creds: ApiCreds,
  pos: PositionRow,
  source: string,
  closeReason: string,
): Promise<PositionRow> {
  const { common } = deps;
  // Prevent late entry fills and simultaneous TP fills that could oversell. Keep the stop.
  await cancel(deps, creds, pos.symbol, { orders: (await openOwn(deps, creds, pos)).orders });
  let state: FuturesSync;
  try {
    state = await syncFuturesPosition(deps, creds, pos.id, { source, closeReason, closing: true });
    if (state.open) {
      if (state.held <= 0) throw new Error('Entry order status is still unknown; try again shortly.');
      const { stepSize } = await common.getFuturesSymbolFilters(pos.symbol, creds.isTestnet);
      const order = await postFuturesOrder(deps, creds, pos, 'cl', {
        type: 'MARKET',
        quantity: common.quantityRound(state.held + QTY_EPSILON, stepSize),
      });
      state = await syncFuturesPosition(deps, creds, pos.id, {
        source,
        closeReason,
        closing: true,
        seen: { orderId: order.orderId, qty: order.executedQty },
      });
      if (state.open) throw new Error(`Position did not fully close (remaining ${state.remaining}).`);
    }
  } catch (err) {
    // TP canceled but position may remain open. Restore TP.
    await syncFuturesPosition(deps, creds, pos.id, { source, closeReason, restoreTp: true }).catch(() => undefined);
    throw err;
  }
  const [closed] = await findPositions(deps.db, { id: pos.id });
  return closed;
}
