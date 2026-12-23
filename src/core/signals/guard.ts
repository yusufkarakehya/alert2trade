/**
 * USDT.D guard: the market falls as USDT market share rises. With enough alerts in the configured window,
 * close bot longs at market on a rise and shorts on a fall. No separate counter needed.
 * Count logged alerts since the last close. Caller holds the account lock.
 */
import { findPositions, type PositionRow } from '../db/repos/positions.js';
import { finishSignal, recentSignals } from '../db/repos/signals.js';
import type { SignalCtx } from '../trading/types.js';
import type { PipelineDeps } from './pipeline.js';

const COUNTED = 'Counted: ';

const isLong = (p: PositionRow): boolean => (p.position_side === 'BOTH' ? p.side === 'BUY' : p.position_side === 'LONG');

export const GUARD_OFF = 'USDT.D protection is off for this bot.';
/** Rule for closing longs on a rise and shorts on a fall, or null if disabled. */
export const guardRule = (config: any, action: string) => config?.guard?.[action === 'usdtd_up' ? 'closeLongs' : 'closeShorts'] ?? null;

export async function runGuard(deps: PipelineDeps, ctx: SignalCtx, action: 'usdtd_up' | 'usdtd_down', signalId: number): Promise<any> {
  const long = action === 'usdtd_up';
  const rule = guardRule(ctx.config, action);
  if (!rule) return { status: 'error', message: GUARD_OFF };

  const since = new Date(deps.now().getTime() - rule.withinMin * 60_000);
  // Write before releasing the lock so the next alert counts with this result.
  const done = async (note: string) => {
    await finishSignal(deps.db, signalId, 'DONE', note);
    return { status: 'success', note };
  };
  let count = 1;
  for (const s of await recentSignals(deps.db, ctx.bot.id, ctx.api_key_id, action, since)) {
    // Count alerts arriving during lock wait on their own turns.
    if (s.id >= signalId) continue;
    // Last close resets count. Incomplete closes preserve it for the next alert to retry.
    if (s.status === 'DONE' && !s.reason?.startsWith(COUNTED)) break;
    if (s.status !== 'REJECTED') count++;
  }
  if (count < rule.count) return done(`${COUNTED}${count} of ${rule.count} USDT.D alerts.`);

  const open = (await findPositions(deps.db, { signalBotId: ctx.bot.id, status: 'OPEN' })).filter((p) => isLong(p) === long);
  const failed: string[] = [];
  let unknown = false;
  for (const p of open) {
    const side = long ? 'BUY' : 'SELL';
    const one: SignalCtx = { ...ctx, targetSymbol: p.symbol, targetSide: side, rawSide: side, actionType: 'close' };
    const r = await (p.market_type === 'FUTURES' ? deps.processFuturesSignal(one) : deps.processSpotSignal(one)).catch((err) => ({
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
    }));
    if (r?.status === 'success') continue;
    failed.push(`${p.symbol}: ${r?.message}`);
    unknown ||= r?.unknown === true;
  }
  if (failed.length > 0) return { status: 'error', message: `USDT.D protection could not close everything. ${failed.join(' ')}`, unknown };
  return done(`USDT.D protection closed ${open.length} positions.`);
}
