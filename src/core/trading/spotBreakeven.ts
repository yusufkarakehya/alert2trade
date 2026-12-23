/**
 * Spot breakeven: move stops on remaining sell orders to entry and keep TP prices.
 * Spot OCO links TP and SL. To change SL, cancel and recreate the level.
 */
import type { PositionRow } from '../db/repos/positions.js';
import { OrderUnknownError } from '../binance/client.js';
import type { Common } from './common.js';
import { QTY_EPSILON, baseAssetOf, cancelOrders, openOwnOrders } from './ownOrders.js';
import type { ApiCreds, TradeDeps } from './types.js';

const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;
const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `remaining`: unsold position quantity. `filledOrderId`: TP order that triggered this event. */
export async function moveSpotStopsToEntry(
  deps: Pick<TradeDeps, 'log'> & { common: Common },
  creds: ApiCreds,
  pos: PositionRow,
  remaining: number,
  filledOrderId: unknown,
): Promise<void> {
  const { log, common } = deps;
  const send = common.sendBinanceRequest;
  const { symbol } = pos;
  const { tickSize, stepSize } = await common.getSpotSymbolFilters(symbol, creds.isTestnet);
  const entry = common.precisionRound(num(pos.avg_entry_price), tickSize);
  const entryLimit = common.precisionRound(num(entry) * 0.995, tickSize);
  if (num(entry) <= 0 || remaining <= QTY_EPSILON) return;

  const sell = { symbol, side: 'SELL' };
  const postStop = (quantity: string, stopPrice: string, price: string) =>
    common.postSpotOrder(creds, pos, { ...sell, type: 'STOP_LOSS_LIMIT', timeInForce: 'GTC', quantity, stopPrice, price });
  const postPair = (quantity: string, tp: string, stopPrice: string, stopLimitPrice: string) =>
    common.postSpotOco(creds, pos, {
      ...sell, quantity, price: tp, stopPrice, stopLimitPrice, stopLimitTimeInForce: 'GTC',
    });

  const groups = new Map<string, any[]>();
  for (const o of await openOwnOrders(send, creds, symbol, pos)) {
    if (o.side !== 'SELL') continue;
    const listId = Number(o.orderListId ?? -1);
    const key = listId >= 0 ? `L${listId}` : `O${o.orderId}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }

  /** Quantity covered by orders, including open amounts and fills awaiting stream events. */
  let covered = 0;
  let moved = 0;
  let keptTps = 0;
  const failures: string[] = [];

  for (const group of groups.values()) {
    const open = Math.max(...group.map((o) => num(o.origQty) - num(o.executedQty)));
    covered += open;
    const stop = group.find((o) => String(o.type).startsWith('STOP_LOSS'));
    const limit = group.find((o) => o !== stop);
    // Keep a better stop set by the user.
    if (stop && num(stop.stopPrice) >= num(entry)) continue;
    // Leave a TP alone while it is filling.
    if (limit && (num(limit.executedQty) > 0 || String(limit.orderId) === String(filledOrderId))) continue;

    let filled: any[];
    try {
      filled = await cancelOrders(send, creds, symbol, group);
    } catch (err) {
      log.warn(`[Breakeven] ${symbol}: could not cancel tier, keeping existing protection: ${text(err)}`);
      continue;
    }
    // Fills during cancellation will be handled by their own fill events.
    const soldNow = filled.reduce((s, o) => s + num(o.executedQty), 0) - group.reduce((s, o) => s + num(o.executedQty), 0);
    const quantity = common.quantityRound(open - Math.max(0, soldNow), stepSize);
    if (num(quantity) <= 0) continue;

    const tp = limit ? String(limit.price) : '';
    // Try the stop at entry, then the old order, then just the stop at entry.
    const attempts: { run: () => Promise<any>; atEntry: boolean; tp: boolean }[] = [
      {
        run: () => (tp ? postPair(quantity, tp, entry, entryLimit) : postStop(quantity, entry, entryLimit)),
        atEntry: true,
        tp: Boolean(tp),
      },
      {
        run: () =>
          !stop
            ? common.postSpotOrder(creds, pos, { ...sell, type: 'LIMIT', timeInForce: 'GTC', quantity, price: tp })
            : tp
              ? postPair(quantity, tp, String(stop.stopPrice), String(stop.price))
              : postStop(quantity, String(stop.stopPrice), String(stop.price)),
        atEntry: false,
        tp: Boolean(tp),
      },
    ];
    if (tp) attempts.push({ run: () => postStop(quantity, entry, entryLimit), atEntry: true, tp: false });

    let done = false;
    let reason = '';
    for (const a of attempts) {
      try {
        await a.run();
        done = true;
        if (a.atEntry) moved += num(quantity);
        if (a.tp) keptTps++;
        break;
      } catch (err) {
        reason ||= text(err);
        // The order may have reached the exchange. A second order could sell the user's own coins.
        if (err instanceof OrderUnknownError && !err.notFound) break;
        log.warn(`[Breakeven] ${symbol}: could not place order for ${quantity}: ${text(err)}`);
      }
    }
    if (!done) failures.push(`${quantity}: ${reason}`);
  }

  // Also set a stop at entry for any uncovered remainder (e.g. a level rejected during setup).
  if (num(common.quantityRound(remaining - covered, stepSize)) > 0) {
    let quantity = '0';
    try {
      const account = await send(creds, 'GET', 'SPOT', '/api/v3/account');
      const free = num(account?.balances?.find?.((b: any) => b.asset === baseAssetOf(symbol))?.free);
      quantity = common.quantityRound(Math.min(free, remaining - covered), stepSize);
      if (num(quantity) > 0) {
        await postStop(quantity, entry, entryLimit);
        moved += num(quantity);
      }
    } catch (err) {
      failures.push(`${quantity}: ${text(err)}`);
    }
  }

  if (moved > 0) {
    log.info(`[Breakeven] ${symbol}: stop moved to entry (${entry}), kept TP tiers: ${keptTps}`);
    await common.insertSignalEventLog({
      signal_position_id: pos.id,
      source: 'WEBSOCKET',
      event_type: 'BREAKEVEN_TRIGGERED',
      price: entry,
      quantity: moved,
      message: `Breakeven activated: Stop moved to entry (${entry})${keptTps ? `, ${keptTps} TP tier(s) kept` : ''}.`,
      raw_payload: null,
    });
  }
  if (failures.length > 0) {
    const reason = `Failed to replace order(s) while setting breakeven (${failures.join('; ')})`;
    log.error(`[Breakeven] ${symbol}: ${reason}`);
    await common.insertSignalEventLog({
      signal_position_id: pos.id,
      source: 'WEBSOCKET',
      event_type: 'PROTECTION_FAILED',
      message: `[SPOT] ${reason}`,
    });
    common.notifier.protectionFailed(pos.id, 'SL', reason);
  }
}
