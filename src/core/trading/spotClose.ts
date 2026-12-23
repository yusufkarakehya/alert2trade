/** Single path for closing spot positions at market (signal, timeout or user). */
import { queryEvents, type Common } from './common.js';
import {
  QTY_EPSILON,
  baseAssetOf,
  cancelOrders,
  closedQty,
  entryLogged,
  entryUnknown,
  findMissedSpotFills,
  isAddedBuy,
  openOwnOrders,
  spotOrderFee,
  unloggedFills,
} from './ownOrders.js';
import type { PositionRow } from '../db/repos/positions.js';
import type { ApiCreds, StreamEvent, TradeDeps } from './types.js';

export interface SpotCloseResult {
  /** Quantity sold in this close, or 0 if nothing remained to sell. */
  qty: number;
  /** Average sale price across the entire position, or 0 if no sales. */
  avgPrice: number;
  /** Net result including previous partial sales and all fees. */
  realizedPnl: number;
  order: any;
}

const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;

export async function closeSpotPosition(
  deps: Pick<TradeDeps, 'db' | 'log'> & { common: Common },
  creds: ApiCreds,
  pos: PositionRow,
  source: string,
): Promise<SpotCloseResult> {
  const { db, log, common } = deps;
  const send = common.sendBinanceRequest;
  const symbol = pos.symbol;
  const events = await queryEvents(db, { xsignal_position_id: pos.id });

  let soldQty = closedQty(events);
  let soldQuote = soldQty * num(pos.avg_close_price);
  let pnl = num(pos.realized_pnl);
  let total = num(pos.total_quantity);
  let entry = num(pos.avg_entry_price);

  // Open TP/SL orders lock coins. Remove our orders first.
  const orders = await openOwnOrders(send, creds, symbol, pos);
  // Missing fills with unprocessed events would cause us to sell the user's coins. Read orders before
  // cancellation so the cancellation step reports any fills after the read.
  let missed: StreamEvent[] = [];
  let own: any[] = [];
  try {
    ({ missed, own } = await findMissedSpotFills(send, common.convertFeeToUsdt, creds, pos, events));
  } catch (err) {
    if (total <= 0) throw err;
    log.warn(`[SpotClose] Could not read order history (${symbol}): ${err instanceof Error ? err.message : String(err)}`);
  }
  let sent = false;
  let incomplete = false;
  try {
    const filled = await cancelOrders(send, creds, symbol, orders);
    const late = await unloggedFills(send, common.convertFeeToUsdt, creds, pos, events, filled, true);
    missed = [...missed.filter((m) => !late.some((l) => l.orderId === m.orderId)), ...late];
    if (total <= 0) {
      if (missed.some((e) => e.action === 'ENTRY_FILLED')) throw new Error('Entry order just partially filled; try closing again once the position updates.');
      // An order still invisible on the exchange may have filled. Closing the record would leave its coins untracked.
      if (own.length === 0 && entryUnknown(pos, events, Date.now())) {
        throw new Error('The result of the buy order is not known yet; try closing again in a few minutes.');
      }
    }

    /** Adds a sale to the total with its price and fee. */
    const addSale = async (order: any, fallbackQty: number): Promise<{ qty: number; price: number }> => {
      const qty = order?.executedQty == null ? fallbackQty : num(order.executedQty);
      const fills: any[] = Array.isArray(order?.fills) ? order.fills : [];
      const fillQty = fills.reduce((s, f) => s + num(f.qty), 0);
      const price =
        fillQty > 0
          ? fills.reduce((s, f) => s + num(f.qty) * num(f.price), 0) / fillQty
          : num(order?.cummulativeQuoteQty) > 0 && qty > 0
            ? num(order.cummulativeQuoteQty) / qty
            : 0;
      let fee = 0;
      try {
        fee = (await spotOrderFee(send, common.convertFeeToUsdt, creds, symbol, order)).usdt;
      } catch (err) {
        log.warn(`[SpotClose] Could not read fee (${symbol}): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (price > 0 && entry > 0) pnl += (price - entry) * qty;
      pnl -= fee;
      soldQty += qty;
      soldQuote += qty * price;
      return { qty, price };
    };

    /** Records buys and sales so far to keep the record accurate if interrupted. */
    const save = async (event: Record<string, unknown>) => {
      const fields = {
        total_quantity: total,
        avg_entry_price: entry,
        total_amount_usd: spent,
        realized_pnl: pnl,
        ...(soldQty > 0 ? { avg_close_price: soldQuote / soldQty } : {}),
      };
      if (!(await common.saveFill(pos.id, fields, { signal_position_id: pos.id, source, ...event }))) throw new Error('Could not record a fill found while closing');
      Object.assign(pos, fields);
    };
    let spent = num(pos.total_amount_usd);

    // Process before events arrive to avoid selling twice or leaving newly bought coins behind.
    for (const m of missed) {
      const filledQty = num(m.accumulatedQty);
      const price = num(m.avgPrice);
      const fee = num(m.commissionUsdt);
      let type: string = m.action;
      if (m.action === 'ENTRY_FILLED') {
        if (isAddedBuy(pos, total, events, m.orderId, (m.rawOrder as any)?.time)) type = 'DCA_FILLED';
        const before = entryLogged(events, m.orderId);
        const added = filledQty - before.qty;
        const net = added - num(m.commission);
        const cost = ((filledQty * price - before.quote) / added) * net;
        const held = Math.max(0, total - soldQty);
        entry = (entry * held + cost) / (held + net);
        total += net;
        spent += cost;
        pnl -= fee;
      } else {
        pnl += (price - entry) * filledQty - fee;
        soldQty += filledQty;
        soldQuote += filledQty * price;
      }
      await save({
        event_type: type,
        order_id: m.orderId,
        price,
        quantity: filledQty,
        message: `Order filled during close: ${symbol} @ ${price}`,
        raw_payload: m.rawOrder,
      });
    }

    let qty = 0;
    let order: any = null;
    let wanted = 0;
    let left = 0;
    // If buyers run out, Binance only partially fills the market order. Sell the remainder again.
    for (let i = 0; i < 3 && total - soldQty > QTY_EPSILON; i++) {
      const account = await send(creds, 'GET', 'SPOT', '/api/v3/account');
      const base = baseAssetOf(symbol);
      const free = num(account?.balances?.find?.((b: any) => b.asset === base)?.free);
      const filters = await common.getSpotSymbolFilters(symbol, creds.isTestnet);
      const quantity = common.quantityRound(Math.min(free, total - soldQty) + QTY_EPSILON, filters.stepSize);
      if (num(quantity) <= 0) break;
      wanted ||= num(quantity);
      order = await common.postSpotOrder(creds, pos, { symbol, side: 'SELL', type: 'MARKET', quantity });
      sent = true;
      const sale = await addSale(order, num(quantity));
      qty = sale.qty;
      wanted -= sale.qty;
      left = num(common.quantityRound(Math.max(0, wanted) + QTY_EPSILON, filters.stepSize));
      incomplete = left > 0 && left * (sale.price || entry) >= (filters.minNotional || 5);
      if (!incomplete) break;
      if (sale.qty > 0) {
        await save({
          event_type: 'MANUAL_CLOSE',
          order_id: order.orderId,
          price: sale.price,
          quantity: sale.qty,
          message: `Market sell partly filled: ${sale.qty} @ ${sale.price}`,
          raw_payload: order,
        });
      }
    }
    if (incomplete) throw new Error(`${left} could not be sold`);
    return { qty, avgPrice: soldQty > 0 ? soldQuote / soldQty : 0, realizedPnl: pnl, order };
  } catch (err) {
    if ((!sent || incomplete) && total > 0 && orders.some((o) => o.side === 'SELL')) {
      const reason = `TP/SL canceled, but the sell did not complete: ${err instanceof Error ? err.message : String(err)}`;
      log.error(`[SpotClose] ${symbol}: ${reason}`);
      await common.insertSignalEventLog({
        signal_position_id: pos.id,
        source,
        event_type: 'PROTECTION_FAILED',
        message: `[SPOT] ${reason}`,
      });
      common.notifier.protectionFailed(pos.id, 'OCO', reason);
    }
    throw err;
  }
}
