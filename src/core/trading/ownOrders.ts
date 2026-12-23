/**
 * Spot order ownership, fees and missed fills.
 *
 * Each spot order ID identifies its position: `sb<position>-<open time>-<random>`.
 * Only cancel tagged orders and process their fills. Leave the user's own orders
 * for the same coin untouched. Opening time prevents assigning old orders to new positions
 * when a database reset restarts position numbering.
 */
import { randomUUID } from 'node:crypto';
import { BinanceError } from '../binance/client.js';
import type { EventRow } from '../db/repos/events.js';
import type { PositionRow } from '../db/repos/positions.js';
import type { ApiCreds, Market, StreamEvent } from './types.js';

export interface PosRef {
  id: number;
  opened_at: Date;
}

export type Send = (
  creds: ApiCreds,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  market: Market,
  endpoint: string,
  params?: Record<string, unknown>,
) => Promise<any>;

const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;

export function baseAssetOf(symbol: string): string {
  return symbol.replace(/USDT$|BUSD$|USDC$|BTC$/, '');
}

function stampOf(pos: PosRef): string {
  return Math.floor(new Date(pos.opened_at).getTime() / 1000).toString(36);
}

export function ownTag(pos: PosRef): string {
  return `sb${pos.id}-${stampOf(pos)}-`;
}

function newOwnId(pos: PosRef): string {
  return ownTag(pos) + randomUUID().replace(/-/g, '').slice(0, 12);
}

/** REST uses `clientOrderId`, the stream uses `c`, and cancellation events carry the original ID in `C`. */
export function clientIdOf(order: any): string {
  return String(order?.C || order?.c || order?.clientOrderId || '');
}

export function ownsOrder(order: any, pos: PosRef): boolean {
  return clientIdOf(order).startsWith(ownTag(pos));
}

/** Position number if the order carries our tag. */
export function taggedPositionId(order: any): number | null {
  const m = /^sb(\d+)-[0-9a-z]+-/.exec(clientIdOf(order));
  return m ? Number(m[1]) : null;
}

/** Only path for spot orders. Tags each order with its position. */
export function postSpotOrder(
  send: Send,
  creds: ApiCreds,
  pos: PosRef,
  params: Record<string, unknown>,
): Promise<any> {
  return send(creds, 'POST', 'SPOT', '/api/v3/order', { ...params, newClientOrderId: newOwnId(pos) });
}

export function postSpotOco(
  send: Send,
  creds: ApiCreds,
  pos: PosRef,
  params: Record<string, unknown>,
): Promise<any> {
  return send(creds, 'POST', 'SPOT', '/api/v3/order/oco', {
    ...params,
    listClientOrderId: newOwnId(pos),
    limitClientOrderId: newOwnId(pos),
    stopClientOrderId: newOwnId(pos),
  });
}

export async function openOwnOrders(send: Send, creds: ApiCreds, symbol: string, pos: PosRef): Promise<any[]> {
  const orders = await send(creds, 'GET', 'SPOT', '/api/v3/openOrders', { symbol });
  return Array.isArray(orders) ? orders.filter((o) => ownsOrder(o, pos)) : [];
}

/**
 * Cancel specified orders. Canceling either OCO leg removes both.
 * Return final states of orders filled fully or partially in the meantime. If cancellation fails,
 * still try the others and throw at the end.
 */
export async function cancelOrders(send: Send, creds: ApiCreds, symbol: string, orders: any[]): Promise<any[]> {
  const groups = new Map<string, any[]>();
  for (const o of orders) {
    const listId = Number(o.orderListId ?? -1);
    const key = listId >= 0 ? `L${listId}` : `O${o.orderId}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const filled: any[] = [];
  let firstError: unknown;
  for (const group of groups.values()) {
    try {
      let recheck = group.some((o) => num(o.executedQty) > 0);
      try {
        const res = await send(creds, 'DELETE', 'SPOT', '/api/v3/order', { symbol, orderId: group[0].orderId });
        // May have partially filled since reading the list.
        const reports: any[] = Array.isArray(res?.orderReports) ? res.orderReports : [res];
        recheck ||= reports.some((r) => num(r?.executedQty) > 0);
      } catch (err) {
        // -2011: order no longer open (just filled or canceled)
        if (!(err instanceof BinanceError) || err.code !== -2011) throw err;
        recheck = true;
      }
      if (!recheck) continue;
      for (const o of group) {
        const read = () => send(creds, 'GET', 'SPOT', '/api/v3/order', { symbol, orderId: o.orderId });
        let last = await read();
        // Partial TP fill drops the stop leg but leaves TP open. Cancel it too.
        if (last?.status === 'NEW' || last?.status === 'PARTIALLY_FILLED') {
          try {
            await send(creds, 'DELETE', 'SPOT', '/api/v3/order', { symbol, orderId: o.orderId });
          } catch (err) {
            if (!(err instanceof BinanceError) || err.code !== -2011) throw err;
          }
          last = await read();
        }
        if (num(last?.executedQty) > 0) filled.push(last);
      }
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError) throw firstError;
  return filled;
}

export interface OrderFee {
  usdt: number;
  /** Amount deducted from the purchased coin, reducing holdings by this much. */
  base: number;
  asset: string;
}

/** Order fee from response `fills`, falling back to `myTrades`. */
export async function spotOrderFee(
  send: Send,
  toUsdt: (amount: number, asset: string) => Promise<number> | number,
  creds: ApiCreds,
  symbol: string,
  order: any,
): Promise<OrderFee> {
  let fills: any[] = Array.isArray(order?.fills) ? order.fills : [];
  if (!Array.isArray(order?.fills) && order?.orderId) {
    const trades = await send(creds, 'GET', 'SPOT', '/api/v3/myTrades', { symbol, orderId: order.orderId });
    if (Array.isArray(trades)) fills = trades;
  }
  const base = baseAssetOf(symbol);
  const fee: OrderFee = { usdt: 0, base: 0, asset: 'USDT' };
  for (const f of fills) {
    const amount = num(f.commission);
    if (amount <= 0) continue;
    fee.asset = String(f.commissionAsset || 'USDT').toUpperCase();
    if (fee.asset === base) {
      fee.base += amount;
      fee.usdt += amount * num(f.price);
    } else {
      fee.usdt += await toUsdt(amount, fee.asset);
    }
  }
  return fee;
}

const EXIT_EVENTS = new Set(['TP_FILLED', 'SL_FILLED', 'LIMIT_CLOSE', 'MANUAL_CLOSE']);
const ENTRY_EVENTS = new Set(['ENTRY_FILLED', 'DCA_FILLED']);

type FillEvent = Pick<EventRow, 'event_type' | 'order_id' | 'price' | 'quantity'>;

/** Quantity sold so far (sales leave `total_quantity` unchanged). */
export function closedQty(events: FillEvent[]): number {
  return events.reduce((sum, e) => (EXIT_EVENTS.has(e.event_type) ? sum + num(e.quantity) : sum), 0);
}

export function exitLogged(events: FillEvent[], orderId: unknown): boolean {
  return events.some((e) => EXIT_EVENTS.has(e.event_type) && e.order_id === String(orderId));
}

/** Portion of this entry already processed (partial fills are cumulative). */
export function entryLogged(events: FillEvent[], orderId: unknown): { qty: number; quote: number } {
  let qty = 0;
  let quote = 0;
  for (const e of events) {
    if (!ENTRY_EVENTS.has(e.event_type) || e.order_id !== String(orderId)) continue;
    if (num(e.quantity) > qty) {
      qty = num(e.quantity);
      quote = qty * num(e.price);
    }
  }
  return { qty, quote };
}

/** Above column rounding error and at most the smallest step of any coin. */
export const QTY_EPSILON = 1e-9;

const MAX_ORDER_PAGES = 5;

const LIVE = new Set(['NEW', 'PARTIALLY_FILLED', 'PENDING_NEW']);

/**
 * Compare our exchange orders with the record. For offline fills, produce the same events
 * as the regular stream. `own` includes all exchange orders for this position.
 */
export async function findMissedSpotFills(
  send: Send,
  toUsdt: (amount: number, asset: string) => Promise<number> | number,
  creds: ApiCreds,
  pos: PosRef & { symbol: string; total_quantity: number },
  events: FillEvent[],
): Promise<{ missed: StreamEvent[]; own: any[] }> {
  const entryIds = events
    .filter((e) => e.event_type.startsWith('ENTRY_') || e.event_type.startsWith('DCA_'))
    .map((e) => Number(e.order_id))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  const params: Record<string, unknown> = { symbol: pos.symbol, limit: 1000 };
  if (entryIds.length > 0) params.orderId = Math.min(...entryIds);
  // Unknown buy outcome lacks an order ID. Search from opening to avoid missing it on busy accounts.
  else params.startTime = new Date(pos.opened_at).getTime() - 60_000;
  const all: any[] = [];
  for (let page = 0; ; page++) {
    // Avoid decisions on partial lists. Filled buys may appear absent and live stops missing.
    if (page === MAX_ORDER_PAGES) throw new Error(`${pos.symbol} order history is too long; could not compare.`);
    const list = await send(creds, 'GET', 'SPOT', '/api/v3/allOrders', params);
    // Empty or malformed responses do not mean "no orders".
    if (!Array.isArray(list)) throw new Error(`${pos.symbol} order history could not be read.`);
    all.push(...list);
    if (list.length < 1000) break;
    delete params.startTime;
    params.orderId = Math.max(...list.map((o) => Number(o.orderId))) + 1;
  }
  const own = all.filter((o) => ownsOrder(o, pos));

  return { missed: await unloggedFills(send, toUsdt, creds, pos, events, own), own };
}

/** Unrecorded fills for the supplied orders of ours in stream event format. */
export async function unloggedFills(
  send: Send,
  toUsdt: (amount: number, asset: string) => Promise<number> | number,
  creds: ApiCreds,
  pos: PosRef & { symbol: string; total_quantity: number },
  events: FillEvent[],
  orders: any[],
  /** Assume 0.1% if fees are unavailable so closing can finish after orders were canceled. */
  guessFee = false,
): Promise<StreamEvent[]> {
  const missed: StreamEvent[] = [];
  for (const o of [...orders].sort((a, b) => num(a.updateTime) - num(b.updateTime))) {
    const executed = num(o.executedQty);
    if (executed <= 0) continue;
    const isBuy = o.side === 'BUY';
    // Quantity saved without a fill record. Unknown which buy counted, so avoid adding twice.
    if (isBuy && num(pos.total_quantity) > 0 && !events.some((e) => ENTRY_EVENTS.has(e.event_type))) continue;
    if (isBuy ? executed - entryLogged(events, o.orderId).qty <= QTY_EPSILON : LIVE.has(o.status) || exitLogged(events, o.orderId)) {
      continue;
    }
    const type = String(o.type);
    const fee = await spotOrderFee(send, toUsdt, creds, pos.symbol, o).catch((err) => {
      if (!guessFee) throw err;
      return { usdt: num(o.cummulativeQuoteQty) * 0.001, base: isBuy ? executed * 0.001 : 0, asset: isBuy ? baseAssetOf(pos.symbol) : 'USDT' };
    });
    // Fees for the processed portion of a buy were already deducted.
    const share = isBuy ? (executed - entryLogged(events, o.orderId).qty) / executed : 1;
    missed.push({
      source: 'binance_stream',
      accountId: creds.id,
      market: 'SPOT',
      action: isBuy
        ? 'ENTRY_FILLED'
        : type.startsWith('STOP_LOSS')
          ? 'SL_FILLED'
          : type === 'MARKET'
            ? 'MANUAL_CLOSE'
            : 'TP_FILLED',
      symbol: pos.symbol,
      side: o.side,
      avgPrice: String(num(o.cummulativeQuoteQty) / executed),
      accumulatedQty: String(executed),
      lastFilledQty: String(executed),
      orderId: String(o.orderId),
      // Also process market buys completed before recording. The stream MARKET skip does not apply here.
      orderType: isBuy ? 'LIMIT' : type,
      positionSide: 'BOTH',
      commission: String(fee.asset === baseAssetOf(pos.symbol) ? fee.base * share : 0),
      commissionAsset: fee.asset,
      commissionUsdt: String(fee.usdt * share),
      isManual: false,
      rawOrder: { ...o, reconciled: true },
    });
  }
  return missed;
}

/** Whether a buy filled during cancellation and remains unrecorded. */
export function hasNewBuy(orders: any[], events: FillEvent[]): boolean {
  return orders.some((o) => o.side === 'BUY' && num(o.executedQty) - entryLogged(events, o.orderId).qty > QTY_EPSILON);
}

/** Additional buy after initial entry? Include those found after lost responses in the add limit. */
export function isAddedBuy(pos: Pick<PosRef, 'opened_at'>, held: number, events: FillEvent[], orderId: unknown, at: unknown): boolean {
  return (
    held > 0 &&
    !events.some((e) => e.order_id === String(orderId) && e.event_type.startsWith('ENTRY_')) &&
    !isFirstEntry(pos, Number(at) || Date.now())
  );
}

/** Filled sales with unprocessed events. This quantity is already gone. */
export function unloggedSold(orders: any[], events: FillEvent[]): number {
  return orders.reduce((s, o) => (o.side === 'SELL' && !exitLogged(events, o.orderId) ? s + num(o.executedQty) : s), 0);
}

/** Additional buys (DCA) made. Count submission, partial fills and all tiers together once. */
export function dcaCount(events: (FillEvent & Pick<EventRow, 'message'>)[]): number {
  const dca = events.filter((e) => e.event_type === 'DCA_SUBMITTED' || e.event_type === 'DCA_FILLED');
  const tiers = new Set(dca.filter((e) => /Tier (?!1 )\d+ /.test(e.message ?? '')).map((e) => e.order_id));
  return new Set(dca.map((e) => e.order_id).filter((id) => !tiers.has(id))).size;
}

/** Binance spot rejects smaller orders. Such dust cannot be protected and is excluded from unprotected counts. */
const MIN_SPOT_NOTIONAL = 5;
const GHOST_AGE_MS = 10 * 60_000;
/** Report missing stop if a partially filled TP waits this long. */
const PARTIAL_MS = 5 * 60_000;

type TimedEvent = FillEvent & Pick<EventRow, 'created_at'>;

/** Initial entries go out back-to-back at opening. Later buys are DCA. */
const FIRST_ENTRY_MS = 2 * 60_000;

export function isFirstEntry(pos: Pick<PosRef, 'opened_at'>, at: unknown): boolean {
  return new Date(at as string | number | Date).getTime() <= new Date(pos.opened_at).getTime() + FIRST_ENTRY_MS;
}

/** Could part of the initial entry still be pending? Skip positions whose timeout was handled. */
export function hasUnfilledEntry(events: FillEvent[]): boolean {
  if (events.some((e) => e.event_type === 'TIMEOUT_PARTIAL')) return false;
  return events.some(
    (e) =>
      e.event_type === 'ENTRY_UNKNOWN' ||
      (e.event_type === 'ENTRY_SUBMITTED' && num(e.quantity) - entryLogged(events, e.order_id).qty > QTY_EPSILON),
  );
}

/** No buy submission or fill recorded (lost response or app closed at the time). */
function noEntryLogged(pos: Pick<PositionRow, 'total_quantity'>, events: FillEvent[]): boolean {
  const known = (e: FillEvent) => /^(ENTRY|DCA)_/.test(e.event_type) && e.event_type !== 'ENTRY_UNKNOWN';
  return num(pos.total_quantity) <= 0 && !events.some(known);
}

/** Buy outcome still unknown after lost response. It may have filled, so send no replacement. */
export function entryUnknown(pos: Pick<PositionRow, 'total_quantity'>, events: TimedEvent[], now: number): boolean {
  const recent = events.some(
    (e) => e.event_type === 'ENTRY_UNKNOWN' && now - new Date(e.created_at).getTime() < GHOST_AGE_MS,
  );
  return recent || noEntryLogged(pos, events);
}

/**
 * State of an open position with no missed fills.
 * `unprotected`: exchange stops (sales if SL disabled) fail to cover holdings.
 * `ghost`: buy with unknown outcome confirmed never received by exchange or ended unfilled.
 */
export function spotState(
  pos: Pick<PositionRow, 'total_quantity' | 'avg_entry_price' | 'opened_at' | 'config_snapshot'>,
  events: TimedEvent[],
  own: any[],
  now: number,
): 'none' | 'protected' | 'unprotected' | 'ghost' {
  const cfg = pos.config_snapshot as any;
  const total = num(pos.total_quantity);
  if (total <= 0) {
    const lost = events.filter((e) => e.event_type === 'ENTRY_UNKNOWN').map((e) => new Date(e.created_at).getTime());
    const old = now - Math.max(new Date(pos.opened_at).getTime(), ...lost) >= GHOST_AGE_MS;
    const nothing = own.every((o) => !LIVE.has(o.status) && num(o.executedQty) <= 0);
    return (lost.length > 0 || noEntryLogged(pos, events)) && nothing && old ? 'ghost' : 'none';
  }
  if (!cfg?.tp?.enabled && !cfg?.sl?.enabled) return 'none';
  // A filling sale handles its own quantity. Its OCO peer drops immediately. Long delays leave the remainder without a stop.
  const covers = (o: any) =>
    o.side === 'SELL' &&
    LIVE.has(o.status) &&
    (!cfg?.sl?.enabled || String(o.type).startsWith('STOP_LOSS') || (o.status === 'PARTIALLY_FILLED' && now - num(o.updateTime) < PARTIAL_MS));
  const covered = own.filter(covers).reduce((s, o) => s + num(o.origQty), 0);
  const left = total - closedQty(events) - covered;
  return left * num(pos.avg_entry_price) < MIN_SPOT_NOTIONAL ? 'protected' : 'unprotected';
}
