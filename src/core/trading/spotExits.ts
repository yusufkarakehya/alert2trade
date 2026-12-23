/**
 * User changes to spot positions: stop, take profit and limit close.
 *
 * Spot sells lock coins and OCO links TP and SL. Changing either requires replacing all sell orders.
 * Run all checks first and restore the old orders if setup fails midway.
 *
 * These functions take NO lock. The caller must hold `withKeyLock`.
 */
import { OrderUnknownError, reasonOf } from '../binance/client.js';
import type { PositionRow } from '../db/repos/positions.js';
import { AppError } from '../errors.js';
import { queryEvents, type Common } from './common.js';
import type { ExitPlan } from './futuresPosition.js';
import { QTY_EPSILON, baseAssetOf, cancelOrders, closedQty, findMissedSpotFills, openOwnOrders } from './ownOrders.js';
import type { ApiCreds, TradeDeps } from './types.js';

export type SpotDeps = Pick<TradeDeps, 'db' | 'log'> & { common: Common };

const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;

/** Linked sell orders: both OCO legs or a single order. */
interface Group {
  orders: any[];
  stop?: any;
  limit?: any;
  quantity: number;
}

/** `price` null: stop only. */
interface Exit {
  price: number | null;
  quantity: number;
}

async function readGroups(deps: SpotDeps, creds: ApiCreds, pos: PositionRow): Promise<Group[]> {
  return groupsOf(await openOwnOrders(deps.common.sendBinanceRequest, creds, pos.symbol, pos));
}

function groupsOf(orders: any[]): Group[] {
  const map = new Map<string, any[]>();
  for (const o of orders) {
    if (o.side !== 'SELL') continue;
    const list = Number(o.orderListId ?? -1);
    const key = list >= 0 ? `L${list}` : `O${o.orderId}`;
    map.set(key, [...(map.get(key) ?? []), o]);
  }
  return [...map.values()].map((orders) => {
    const stop = orders.find((o) => String(o.type).startsWith('STOP_LOSS'));
    return { orders, stop, limit: orders.find((o) => o !== stop), quantity: Math.max(...orders.map((o) => num(o.origQty) - num(o.executedQty))) };
  });
}

interface Ready {
  groups: Group[];
  quantity: number;
  price: number;
  tickSize: string | number;
  stepSize: string | number;
  minNotional: number;
}

/** Before touching orders, check that the position is known and whether any fills are in progress. */
async function prepare(deps: SpotDeps, creds: ApiCreds, pos: PositionRow): Promise<Ready> {
  const { common } = deps;
  const send = common.sendBinanceRequest;
  if (!(num(pos.total_quantity) > 0)) throw new AppError('USER', 'Nothing has been bought for this position yet.');
  const events = await queryEvents(deps.db, { xsignal_position_id: pos.id });
  // Read open orders before fills to catch intervening fills. Cancellation catches later fills.
  const groups = await readGroups(deps, creds, pos);
  const { missed } = await findMissedSpotFills(send, common.convertFeeToUsdt, creds, pos, events);
  if (missed.length > 0) throw new AppError('USER', 'The position changed just now. Check it and try again.');
  if (groups.some((g) => g.orders.some((o) => num(o.executedQty) > 0)))
    throw new AppError('USER', 'An order of this position is being filled right now. Try again in a moment.');
  const { tickSize, stepSize, minNotional } = await common.getSpotSymbolFilters(pos.symbol, creds.isTestnet);
  const account = await send(creds, 'GET', 'SPOT', '/api/v3/account');
  const free = num(account?.balances?.find?.((b: any) => b.asset === baseAssetOf(pos.symbol))?.free);
  const locked = groups.reduce((s, g) => s + g.quantity, 0);
  const remaining = num(pos.total_quantity) - closedQty(events);
  const quantity = num(common.quantityRound(Math.min(remaining, free + locked) + QTY_EPSILON, stepSize));
  if (quantity <= 0) throw new AppError('USER', 'This position is no longer open.');
  const price = await common.getCurrentPrice('SPOT', pos.symbol, creds.isTestnet);
  return { groups, quantity, price, tickSize, stepSize, minNotional: minNotional || 5 };
}

/** Place a level as an OCO if it has a target, otherwise as a stop only. */
async function place(deps: SpotDeps, creds: ApiCreds, pos: PositionRow, exit: { tp: string | null; quantity: string; stop: string; stopLimit: string }) {
  const base = { symbol: pos.symbol, side: 'SELL', quantity: exit.quantity };
  return exit.tp === null
    ? deps.common.postSpotOrder(creds, pos, { ...base, type: 'STOP_LOSS_LIMIT', timeInForce: 'GTC', stopPrice: exit.stop, price: exit.stopLimit })
    : deps.common.postSpotOco(creds, pos, {
        ...base, price: exit.tp, stopPrice: exit.stop, stopLimitPrice: exit.stopLimit, stopLimitTimeInForce: 'GTC',
      });
}

async function replaceExits(
  deps: SpotDeps,
  creds: ApiCreds,
  pos: PositionRow,
  ready: Ready,
  stopPrice: number,
  exits: Exit[],
  source: string,
): Promise<string> {
  const { common } = deps;
  const { symbol } = pos;
  const { groups, price, tickSize, stepSize, minNotional } = ready;
  const stop = common.precisionRound(stopPrice, tickSize);
  const stopLimit = common.precisionRound(num(stop) * 0.995, tickSize);
  if (!(num(stopLimit) > 0) || num(stop) >= price) throw new AppError('USER', `The stop loss must be below the current price (${price}).`);
  const orders = exits.map((e) => ({
    tp: e.price === null ? null : common.precisionRound(e.price, tickSize),
    quantity: common.quantityRound(e.quantity + QTY_EPSILON, stepSize),
    stop,
    stopLimit,
  }));
  if (orders.some((o) => o.tp !== null && num(o.tp) <= price)) throw new AppError('USER', `Take profits must be above the current price (${price}).`);
  if (orders.some((o) => num(o.quantity) * num(stopLimit) < minNotional))
    throw new AppError('USER', `Each part must be worth at least ${minNotional} USDT. Use fewer or bigger parts.`);

  const log = (event_type: string, message: string, extra: Record<string, unknown> = {}) =>
    common.insertSignalEventLog({ signal_position_id: pos.id, source, event_type, message, ...extra });
  const placed: any[] = [];
  try {
    const filled = await cancelOrders(common.sendBinanceRequest, creds, symbol, groups.flatMap((g) => g.orders));
    if (filled.length > 0) throw new AppError('USER', 'The position changed just now. Check it and try again.');
    for (const o of orders) placed.push(await place(deps, creds, pos, o));
  } catch (err) {
    await restore(deps, creds, pos, ready, placed, source, reasonOf(err));
    if (err instanceof AppError) throw err;
    // Do not report "unchanged" for an unknown order outcome.
    throw new AppError('USER', err instanceof OrderUnknownError ? err.message : `The orders were not changed: ${reasonOf(err)}`);
  }
  for (const o of orders) {
    if (o.tp !== null) await log('OCO_PLACED', `Take profit set by you: ${o.tp} for ${o.quantity}.`, { price: o.tp, quantity: o.quantity });
  }
  await log('SL_PLACED', `Stop loss set by you: ${stop}.`, { price: stop, quantity: ready.quantity });
  await log('PROTECTION_SET', 'Stop orders for this position were verified on the exchange.');
  return stop;
}

/**
 * Roll back an incomplete change by removing new orders (`placed`) and restoring canceled ones.
 * If new orders filled, cap sells at the remaining quantity to avoid selling the user's own coins.
 */
async function restore(deps: SpotDeps, creds: ApiCreds, pos: PositionRow, ready: Ready, placed: any[], source: string, why: string): Promise<void> {
  const { common, log } = deps;
  const send = common.sendBinanceRequest;
  const { groups, stepSize, minNotional } = ready;
  let failed = false;
  try {
    const executed = async (orderId: unknown) =>
      num((await send(creds, 'GET', 'SPOT', '/api/v3/order', { symbol: pos.symbol, orderId }))?.executedQty);
    const old = new Set(groups.flatMap((g) => g.orders.map((o) => String(o.orderId))));
    const now = (await readGroups(deps, creds, pos)).flatMap((g) => g.orders);
    // A lost response may leave a new order out of `placed`. Check open orders too.
    const fresh = now.filter((o) => !old.has(String(o.orderId)));
    await cancelOrders(send, creds, pos.symbol, fresh);
    const ids = new Set([...fresh, ...placed.flatMap((p) => p?.orderReports ?? p?.orders ?? [p])].map((o) => o?.orderId).filter(Boolean));
    let budget = ready.quantity;
    for (const id of ids) budget -= await executed(id);
    const live = new Set(now.map((o) => String(o.orderId)));
    const back: { g: Group; quantity: number }[] = [];
    for (const g of groups) {
      let sold = 0;
      for (const o of g.orders) sold += await executed(o.orderId);
      budget -= sold;
      const quantity = g.quantity - sold;
      if (g.orders.some((o) => live.has(String(o.orderId)))) budget -= quantity;
      else back.push({ g, quantity });
    }
    for (const b of back) {
      b.quantity = num(common.quantityRound(Math.max(0, Math.min(b.quantity, budget)) + QTY_EPSILON, stepSize));
      budget -= b.quantity;
    }
    // Add any remainder too small for a separate order to the largest portion.
    const small = (b: { g: Group; quantity: number }) => b.quantity * num(b.g.stop?.price ?? b.g.limit?.price) < minNotional;
    const largest = [...back].sort((x, y) => y.quantity - x.quantity)[0];
    for (const b of back) {
      if (b === largest || b.quantity <= 0 || !small(b)) continue;
      largest.quantity += b.quantity;
      b.quantity = 0;
    }
    for (const { g, quantity: left } of back) {
      const quantity = common.quantityRound(left + QTY_EPSILON, stepSize);
      if (num(quantity) <= 0) continue;
      try {
        if (!g.stop) {
          await common.postSpotOrder(creds, pos, {
            symbol: pos.symbol, side: 'SELL', type: 'LIMIT', timeInForce: 'GTC', quantity, price: String(g.limit.price),
          });
          continue;
        }
        const exit = { tp: g.limit ? String(g.limit.price) : null, quantity, stop: String(g.stop.stopPrice), stopLimit: String(g.stop.price) };
        await place(deps, creds, pos, exit).catch((err) => {
          // Do not place another order while the OCO outcome is unknown.
          if (exit.tp === null || err instanceof OrderUnknownError) throw err;
          // Price may have passed the target by now. Set at least a stop.
          return place(deps, creds, pos, { ...exit, tp: null });
        });
      } catch (err) {
        failed = true;
        log.error(`[SpotExits] ${pos.symbol}: could not put back ${quantity}: ${reasonOf(err)}`);
      }
    }
  } catch (err) {
    failed = true;
    log.error(`[SpotExits] ${pos.symbol}: could not restore orders: ${reasonOf(err)}`);
  }
  if (!failed) return;
  const reason = `The orders could not be changed and the old ones could not be put back: ${why}`;
  await common.insertSignalEventLog({ signal_position_id: pos.id, source, event_type: 'PROTECTION_FAILED', message: `[SPOT] ${reason}` });
  common.notifier.protectionFailed(pos.id, 'OCO', reason);
  throw new AppError('USER', `The orders could not be changed and the old ones could not be put back: ${why} Check it on Binance now.`);
}

/** Scale current levels to `quantity`. Any portion without a target keeps only a stop. */
function currentExits(ready: Ready, round: (q: number) => number, quantity: number): Exit[] {
  const covered = ready.groups.reduce((s, g) => s + g.quantity, 0);
  const tiers: Exit[] = ready.groups.map((g) => ({ price: g.limit ? num(g.limit.price) : null, quantity: g.quantity }));
  if (round(ready.quantity - covered) > 0) tiers.push({ price: null, quantity: ready.quantity - covered });
  const total = tiers.reduce((s, t) => s + t.quantity, 0);
  let given = 0;
  let scaled = tiers.map((t, i) => {
    const q = i === tiers.length - 1 ? quantity - given : round((quantity * t.quantity) / total);
    given += q;
    return { ...t, quantity: q };
  });
  // Merge a remaining level too small for a separate order into the adjacent level.
  const small = (t: Exit) => t.quantity * ready.price * 0.9 < ready.minNotional;
  for (let i = scaled.findIndex(small); i >= 0 && scaled.length > 1; i = scaled.findIndex(small)) {
    const into = i === 0 ? 1 : i - 1;
    scaled = scaled.map((t, k) => (k === into ? { ...t, quantity: t.quantity + scaled[i].quantity } : t)).filter((_, k) => k !== i);
  }
  return scaled;
}

const rounder = (deps: SpotDeps, ready: Ready) => (q: number) => num(deps.common.quantityRound(q + QTY_EPSILON, ready.stepSize));

export async function setSpotExits(deps: SpotDeps, creds: ApiCreds, pos: PositionRow, plan: ExitPlan, source: string): Promise<void> {
  const ready = await prepare(deps, creds, pos);
  const round = rounder(deps, ready);
  let given = 0;
  const exits: Exit[] = plan.takeProfits.map((t, i) => {
    const quantity = i === plan.takeProfits.length - 1 ? ready.quantity - given : round((ready.quantity * t.share) / 100);
    given += quantity;
    return { price: t.price, quantity };
  });
  await replaceExits(deps, creds, pos, ready, plan.stop, exits.length > 0 ? exits : [{ price: null, quantity: ready.quantity }], source);
}

/** User-requested breakeven: move the stop to entry including buy and sell fees, keeping targets. */
export async function moveSpotStopToEntry(deps: SpotDeps, creds: ApiCreds, pos: PositionRow, source: string): Promise<void> {
  const ready = await prepare(deps, creds, pos);
  const target = num(pos.avg_entry_price) * 1.002;
  if (ready.price <= target) throw new AppError('USER', 'The position is not in enough profit yet to move the stop to the entry price.');
  const stop = await replaceExits(deps, creds, pos, ready, target, currentExits(ready, rounder(deps, ready), ready.quantity), source);
  await deps.common.insertSignalEventLog({
    signal_position_id: pos.id,
    source,
    event_type: 'BREAKEVEN_TRIGGERED',
    price: stop,
    quantity: ready.quantity,
    message: `Stop moved to breakeven (${stop}).`,
  });
}

/** Limit close: set this share's target to `price`, keeping other targets and the full stop. */
export async function placeSpotLimitClose(
  deps: SpotDeps,
  creds: ApiCreds,
  pos: PositionRow,
  price: number,
  share: number,
  source: string,
): Promise<void> {
  const ready = await prepare(deps, creds, pos);
  if (price <= ready.price)
    throw new AppError('USER', `The limit price must be above the current price (${ready.price}). To sell now, use the market price.`);
  const stops = ready.groups.filter((g) => g.stop).map((g) => num(g.stop.stopPrice));
  if (stops.length === 0) throw new AppError('USER', 'There is no stop loss on Binance for this position. Set it first.');
  const round = rounder(deps, ready);
  const part = share >= 100 ? ready.quantity : round((ready.quantity * share) / 100);
  const rest = ready.quantity - part;
  const exits = [{ price, quantity: part }, ...(round(rest) > 0 ? currentExits(ready, round, rest) : [])];
  await replaceExits(deps, creds, pos, ready, Math.max(...stops), exits, source);
}

/** Our pending sell orders on the exchange. */
export async function readSpotExits(deps: SpotDeps, creds: ApiCreds, pos: PositionRow) {
  const orders = await openOwnOrders(deps.common.sendBinanceRequest, creds, pos.symbol, pos);
  const groups = groupsOf(orders);
  const stops = groups.filter((g) => g.stop).map((g) => num(g.stop.stopPrice));
  return {
    stop: stops.length > 0 ? Math.max(...stops) : null,
    takeProfits: groups.filter((g) => g.limit).map((g) => ({ price: num(g.limit.price), quantity: g.quantity })),
    trailing: null,
    limitCloses: [],
    entries: orders.filter((o) => o.side === 'BUY').map((o) => ({ price: num(o.price), quantity: num(o.origQty) - num(o.executedQty) })),
  };
}
