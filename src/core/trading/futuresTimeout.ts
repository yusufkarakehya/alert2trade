/** Futures timeout: cancel unfilled entries (or enter at market) and close expired positions. */
import { OrderUnknownError } from '../binance/client.js';
import { listEvents, type EventRow } from '../db/repos/events.js';
import { findPositions, type PositionRow } from '../db/repos/positions.js';
import {
  cancelPendingEntries,
  closeFuturesPosition,
  configOf,
  ensureFuturesSettings,
  foreignAmount,
  postFuturesOrder,
  readRisk,
  syncFuturesPosition,
  type FuturesDeps,
} from './futuresPosition.js';
import { withKeyLock } from './lock.js';
import { QTY_EPSILON } from './ownOrders.js';
import type { ApiCreds } from './types.js';

const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Enter at market instead of canceling an unfilled limit entry? Limit mode only. */
function entersAtMarket(config: any): boolean {
  return (
    String(config.open?.mode ?? '').toLowerCase() === 'limit' &&
    String(config.open?.timeoutFallback ?? '').toLowerCase() === 'market'
  );
}

/** Have all initial entry orders filled? If so, the entry timeout no longer matters. */
function fullyEntered(events: EventRow[]): boolean {
  const filled = filledEntries(events);
  const sent = events.filter((e) => e.event_type === 'ENTRY_SUBMITTED');
  return sent.length > 0 && sent.every((e) => (filled.get(String(e.order_id)) ?? 0) >= num(e.quantity) - QTY_EPSILON);
}

function filledEntries(events: EventRow[]): Map<string, number> {
  const filled = new Map<string, number>();
  for (const e of events) {
    if (e.event_type === 'ENTRY_FILLED') filled.set(String(e.order_id), Math.max(filled.get(String(e.order_id)) ?? 0, num(e.quantity)));
  }
  return filled;
}

/** Retry reads after cancellation so a transient network error cannot prevent market entry. */
async function retried<T>(deps: FuturesDeps, read: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (err) {
      if (i === 2) throw err;
      await deps.sleep(1000);
    }
  }
}

async function entryTimeout(deps: FuturesDeps, creds: ApiCreds, pos: PositionRow): Promise<void> {
  const { common, log } = deps;
  const { symbol } = pos;
  const config = configOf(pos);
  const note = (event_type: string, message: string, extra: Record<string, unknown> = {}) =>
    common.insertSignalEventLog({ signal_position_id: pos.id, source: 'JOB', event_type, message, ...extra });

  // Enter at market only for the canceled portion. Earlier fills are already in the position.
  // The initial entry timeout does not apply to later DCA orders.
  const events = await listEvents(deps.db, pos.id);
  const dca = new Set(events.filter((e) => e.event_type === 'DCA_SUBMITTED').map((e) => String(e.order_id)));
  const canceled = await cancelPendingEntries(deps, creds, pos, dca);
  const budget = canceled
    .filter((o) => o.status === 'CANCELED')
    .reduce((s, o) => s + (num(o.origQty) - num(o.executedQty)) * num(o.price), 0);

  let seen: { orderId: unknown; qty: unknown } | undefined;
  if (budget > 0 && entersAtMarket(config)) {
    try {
      const risk = await retried(deps, () => readRisk(deps, creds, symbol));
      const filters = await retried(deps, () => common.getFuturesSymbolFilters(symbol, creds.isTestnet));
      const filled = filledEntries(events);
      for (const o of canceled) filled.set(String(o.orderId), num(o.executedQty));
      const owned = [...filled.values()].reduce((s, q) => s + q, 0);
      if (foreignAmount(risk, pos, owned) >= num(filters.stepSize) / 2) {
        throw new Error('account already has a position not opened by this bot');
      }
      await ensureFuturesSettings(deps, creds, symbol, config, risk);
      const price = await retried(deps, () => common.getCurrentPrice('FUTURES', symbol, creds.isTestnet));
      const quantity = common.quantityRound(budget / price, filters.stepSize);
      if (num(quantity) * price >= (filters.minNotional || 5)) {
        const order = await postFuturesOrder(deps, creds, pos, 'en', { type: 'MARKET', quantity });
        seen = { orderId: order.orderId, qty: order.executedQty };
        await note('TIMEOUT_MARKET_ENTRY', `Limit entry did not fill; entered at market price for the remaining ${budget.toFixed(2)} USDT.`, {
          order_id: order.orderId,
          price,
          quantity,
        });
      }
    } catch (err) {
      log.warn(`[Timeout] Failed to enter ${symbol} at market price: ${text(err)}`);
      await common.logBinanceError(pos.id, 'JOB', 'Timeout Market Entry (FUTURES)', err);
      // The order may have reached the exchange. Keep the record open for reconciliation. Do not resend.
      if (err instanceof OrderUnknownError) {
        await note('TIMEOUT_MARKET_ENTRY', 'Market entry status unknown; check your Binance account.');
        common.notifier.protectionFailed(pos.id, 'SL', text(err));
        return;
      }
    }
  }

  const state = await syncFuturesPosition(deps, creds, pos.id, { source: 'JOB', seen, closeReason: 'TIMEOUT' });
  if (!seen) {
    await (state.open && state.remaining > 0
      ? note('TIMEOUT_PARTIAL', `Entry timeout reached; unfilled order canceled, ${state.remaining} remains open.`)
      : note('TIMEOUT', 'Entry timeout reached; unfilled order canceled.'));
  }
}

/** Process expired futures positions and return the count processed. */
export async function runFuturesTimeouts(
  deps: FuturesDeps,
  backoff: { skip(key: string): boolean; ok(key: string): void },
  failLater: (key: string, err: unknown, label: string) => void,
): Promise<number> {
  const { db, common, log } = deps;
  const base = { status: 'OPEN', marketType: 'FUTURES' } as const;
  let processed = 0;

  const handle = async (row: PositionRow, kind: 'open' | 'close'): Promise<void> => {
    const key = `${kind}:${row.id}`;
    if (backoff.skip(key)) return;
    try {
      await withKeyLock(`${row.api_key_id}:${row.symbol}`, async () => {
        const [pos] = await findPositions(db, { id: row.id, status: 'OPEN' });
        if (!pos) return;
        const creds = pos.api_key_id ? await common.getCreds(pos.api_key_id) : null;
        if (!creds) throw new Error('API key not found; the position may still be open on the exchange.');
        if (kind === 'close') await closeFuturesPosition(deps, creds, pos, 'JOB', 'TIMEOUT_CLOSE');
        else await entryTimeout(deps, creds, pos);
        processed++;
      });
      backoff.ok(key);
    } catch (err) {
      log.error(`[Timeout] Failed to process ${row.symbol} #${row.id}: ${text(err)}`);
      await common.logBinanceError(row.id, 'JOB', 'Timeout (FUTURES)', err);
      failLater(key, err, `Position #${row.id}`);
    }
  };

  for (const row of await findPositions(db, { ...base, openTimeoutExceeded: true })) {
    const events = await listEvents(db, row.id);
    const done = events.some((e) => e.event_type.startsWith('TIMEOUT'));
    if (!done && !fullyEntered(events)) await handle(row, 'open');
  }
  for (const row of await findPositions(db, { ...base, closeTimeoutExceeded: true })) await handle(row, 'close');
  return processed;
}
