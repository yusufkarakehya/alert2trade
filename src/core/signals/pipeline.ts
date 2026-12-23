import { createHash } from 'node:crypto';
import { OrderUnknownError } from '../binance/client.js';
import { getBotByToken, type BotRow } from '../db/repos/bots.js';
import { getSettings } from '../db/repos/settings.js';
import { claimSignal, finishSignal, hasRecentSame, type NewSignal } from '../db/repos/signals.js';
import { AppError } from '../errors.js';
import type { Common } from '../trading/common.js';
import { withKeyLock, withKeysLock } from '../trading/lock.js';
import type { SignalCtx, TradeDeps } from '../trading/types.js';
import { GUARD_OFF, guardRule, runGuard } from './guard.js';
import { parseSignal, type ParsedSignal } from './parse.js';

export const MAX_SIGNAL_AGE_MS = 60_000;
const SAME_CONTENT_WINDOW_MS = 60_000;
/** USDT.D alerts are counted, so keep alerts that arrive a minute apart. */
const SAME_GUARD_WINDOW_MS = 30_000;

export type SignalOutcome =
  | { status: 'done'; signalId: number; note?: string; positionId?: number }
  | { status: 'duplicate' }
  | { status: 'rejected' | 'failed' | 'unknown'; signalId: number; reason: string };

export interface PipelineDeps extends TradeDeps {
  common: Common;
  processSpotSignal(ctx: SignalCtx): Promise<any>;
  processFuturesSignal(ctx: SignalCtx): Promise<any>;
}

export interface SignalPipeline {
  /**
   * Malformed text or an incorrect secret throws AppError without creating a record.
   * `messageId`: source ID (Telegram), otherwise generated from content and time.
   */
  receive(text: string, messageId?: string): Promise<SignalOutcome>;
}

export function createSignalPipeline(deps: PipelineDeps): SignalPipeline {
  const { db, common, log } = deps;

  /** Pre-order checks return the rejection reason as text. */
  async function rejectReason(bot: BotRow, s: ParsedSignal): Promise<string | null> {
    const age = deps.now().getTime() - s.time.getTime();
    if (age > MAX_SIGNAL_AGE_MS) return `Signal arrived too late and was skipped (${Math.round(age / 1000)}s old).`;
    if (age < -MAX_SIGNAL_AGE_MS) return 'Signal timestamp is in the future; check your computer clock.';
    if (s.action.startsWith('usdtd_')) return guardRule(bot.config, s.action) ? null : GUARD_OFF;
    if (s.action !== 'open') return null;

    const settings = await getSettings(db);
    if (settings.tradingStopped) return 'New trades are paused.';
    if (bot.market_type === 'FUTURES' && !settings.futuresEnabled) return 'Futures trading is disabled; enable it in settings.';
    if (bot.market_type === 'SPOT' && s.side !== 'BUY') return 'Spot bot cannot open with SELL; use close to sell.';
    return null;
  }

  async function execute(bot: BotRow, s: ParsedSignal, signalId: number): Promise<any> {
    const run = async () => {
      // Reread everything under lock. While waiting, the account may change, the bot may be disabled or the signal may expire.
      const now = await getBotByToken(db, s.secret);
      if (!now || now.api_key_id !== bot.api_key_id) throw new AppError('CHANGED', 'The bot or its Binance account was changed; signal skipped.');
      const reject = s.action === 'open' ? await rejectReason(now, s) : null;
      if (reject) throw new AppError('REJECTED', reject);
      const creds = await common.getCreds(now.api_key_id);
      if (!creds) throw new AppError('NO_KEY', 'Bot API key not found.');
      if (creds.isActive === false) throw new AppError('KEY_INACTIVE', 'API key is inactive.');

      const ctx: SignalCtx = {
        bot: now,
        config: now.config ?? {},
        targetSymbol: s.symbol,
        rawSide: s.side,
        targetSide: s.side,
        actionType: s.action === 'open' ? 'open' : 'close',
        creds,
        api_key_id: now.api_key_id,
        botMarketType: now.market_type,
        price: s.price,
        amount: s.amount,
      };
      if (s.action === 'usdtd_up' || s.action === 'usdtd_down') return runGuard(deps, ctx, s.action, signalId);
      return now.market_type === 'FUTURES' ? deps.processFuturesSignal(ctx) : deps.processSpotSignal(ctx);
    };
    // Position limits apply account-wide and USDT.D protection checks multiple coins. Serialize both under the account lock.
    return s.action !== 'close'
      ? withKeysLock(`${bot.api_key_id}:`, run)
      : withKeyLock(`${bot.api_key_id}:${s.symbol}`, run);
  }

  /** Write to disk BEFORE ordering so a crash cannot turn the same signal into a second order. */
  async function claim(row: NewSignal, timedGuard: boolean): Promise<number | null> {
    return withKeyLock(`signal:${row.signal_bot_id}`, async () => {
      const windowMs = row.action.startsWith('usdtd_') ? SAME_GUARD_WINDOW_MS : SAME_CONTENT_WINDOW_MS;
      if (!timedGuard && await hasRecentSame(db, row, new Date(row.created_at.getTime() - windowMs))) return null;
      return claimSignal(db, row);
    });
  }

  async function receive(text: string, messageId?: string): Promise<SignalOutcome> {
    const s = parseSignal(text);
    const bot = await getBotByToken(db, s.secret);
    if (!bot) throw new AppError('NOT_FOUND', 'Bot not found or disabled.', 404);

    const guard = s.action.startsWith('usdtd_');
    const timedGuard = guard && Number.isFinite(s.time.getTime());
    const time = guard && !timedGuard ? deps.now() : s.time;
    const content = [bot.id, s.symbol, s.action, s.side, time.toISOString()].join('|');
    const signalId = await claim({
      // The source ID is independent of the bot. Changing the default bot cannot trigger another order for the same message.
      message_key: messageId ?? createHash('sha256').update(content).digest('hex'),
      api_key_id: bot.api_key_id,
      signal_bot_id: bot.id,
      symbol: s.symbol,
      action: s.action,
      side: s.side,
      created_at: deps.now(),
    }, timedGuard);
    if (signalId === null) {
      log.info({ botId: bot.id, symbol: s.symbol, action: s.action }, '[Signal] Duplicate, skipped');
      return { status: 'duplicate' };
    }

    const reject = await rejectReason(bot, s);
    if (reject) {
      await finishSignal(db, signalId, 'REJECTED', reject);
      return { status: 'rejected', signalId, reason: reject };
    }

    let reason: string;
    let unknown = false;
    try {
      const r = await execute(bot, s, signalId);
      if (r?.status === 'success') {
        await finishSignal(db, signalId, 'DONE', r.note);
        return { status: 'done', signalId, ...(r.note ? { note: r.note } : {}), ...(r.positionId ? { positionId: Number(r.positionId) } : {}) };
      }
      reason = r?.message ?? 'This action is disabled in bot settings.';
      unknown = r?.unknown === true;
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
      unknown = err instanceof OrderUnknownError;
    }
    await finishSignal(db, signalId, unknown ? 'UNKNOWN' : 'FAILED', reason);
    log.error({ botId: bot.id, symbol: s.symbol, action: s.action, reason }, '[Signal] Processing failed');
    common.notifier.signalFailed({
      userId: bot.user_id,
      botId: bot.id,
      botName: bot.name,
      source: 'WEBHOOK',
      symbol: s.symbol,
      side: s.side || undefined,
      action: s.action,
      reason,
    });
    return { status: unknown ? 'unknown' : 'failed', signalId, reason };
  }

  return { receive };
}
