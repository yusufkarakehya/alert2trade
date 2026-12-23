/** User changes to open positions: lock, current record and market selection. Closing lives in `userActions.ts`. */
import { findPositions, type PositionRow } from '../db/repos/positions.js';
import { AppError } from '../errors.js';
import { queryEvents, type Common } from './common.js';
import {
  cancelFuturesLimitClose,
  configOf,
  moveFuturesStopToEntry,
  placeFuturesLimitClose,
  readFuturesExits,
  setFuturesExits,
  type ExitPlan,
} from './futuresPosition.js';
import { withKeyLock } from './lock.js';
import { closedQty } from './ownOrders.js';
import { moveSpotStopToEntry, placeSpotLimitClose, readSpotExits, setSpotExits } from './spotExits.js';
import type { ApiCreds, TradeDeps } from './types.js';

export type ManageDeps = TradeDeps & { common: Common };

const SOURCE = 'USER';
const isFutures = (pos: PositionRow) => pos.market_type === 'FUTURES';

async function credsOf(deps: ManageDeps, pos: PositionRow): Promise<ApiCreds> {
  const creds = pos.api_key_id ? await deps.common.getCreds(pos.api_key_id) : null;
  if (!creds) throw new AppError('USER', 'Connect your Binance account first.');
  return creds;
}

async function withOpen(
  deps: ManageDeps,
  userId: string,
  id: number,
  action: string,
  run: (creds: ApiCreds, pos: PositionRow) => Promise<void>,
): Promise<void> {
  const [found] = await findPositions(deps.db, { id, userId });
  if (!found) throw new AppError('USER', 'This position is no longer open.');
  await withKeyLock(`${found.api_key_id}:${found.symbol}`, async () => {
    const [pos] = await findPositions(deps.db, { id, userId, status: 'OPEN' });
    if (!pos) throw new AppError('USER', 'This position is no longer open.');
    const creds = await credsOf(deps, pos);
    try {
      await run(creds, pos);
    } catch (err) {
      deps.log.error(`[Manage] ${pos.symbol} ${action}: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  });
}

export const setExits = (deps: ManageDeps, userId: string, id: number, plan: ExitPlan) =>
  withOpen(deps, userId, id, 'set exits', (creds, pos) =>
    isFutures(pos) ? setFuturesExits(deps, creds, pos, plan, SOURCE) : setSpotExits(deps, creds, pos, plan, SOURCE),
  );

export const moveStopToEntry = (deps: ManageDeps, userId: string, id: number) =>
  withOpen(deps, userId, id, 'break-even', (creds, pos) =>
    isFutures(pos) ? moveFuturesStopToEntry(deps, creds, pos, SOURCE) : moveSpotStopToEntry(deps, creds, pos, SOURCE),
  );

export const limitClose = (deps: ManageDeps, userId: string, id: number, price: number, share: number) =>
  withOpen(deps, userId, id, 'limit close', (creds, pos) =>
    isFutures(pos) ? placeFuturesLimitClose(deps, creds, pos, price, share, SOURCE) : placeSpotLimitClose(deps, creds, pos, price, share, SOURCE),
  );

export const cancelLimitClose = (deps: ManageDeps, userId: string, id: number, orderId: string) =>
  withOpen(deps, userId, id, 'cancel limit close', async (creds, pos) => {
    if (!isFutures(pos)) throw new AppError('USER', 'This order is no longer open.');
    await cancelFuturesLimitClose(deps, creds, pos, orderId, SOURCE);
  });

/** Pending orders for display. Read only without locking. */
export async function readExits(deps: ManageDeps, pos: PositionRow) {
  const creds = await credsOf(deps, pos);
  const exits = isFutures(pos) ? await readFuturesExits(deps, creds, pos) : await readSpotExits(deps, creds, pos);
  const remaining = Math.max(0, pos.total_quantity - closedQty(await queryEvents(deps.db, { xsignal_position_id: pos.id })));
  const long = pos.side !== 'SELL';
  return {
    ...exits,
    remaining,
    takeProfits: exits.takeProfits
      .sort((a, b) => (long ? 1 : -1) * (a.price - b.price))
      .map((t) => ({ ...t, share: remaining > 0 ? (t.quantity / remaining) * 100 : 0 })),
    botMayAdd: configOf(pos).dca?.enabled === true || exits.entries.length > 0,
  };
}
