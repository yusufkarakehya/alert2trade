import type { PositionView, SignalView } from '../shared/api.js';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const PERIOD_MS = {
  '24h': 24 * HOUR_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
} as const;

export type StatsPeriod = keyof typeof PERIOD_MS;
export type HistoryPeriod = StatsPeriod | 'all';

export interface TradeSummary {
  trades: number;
  net: number;
  wins: number;
  losses: number;
  winRate: number | null;
  profitFactor: number | null;
  takeProfits: number;
  stops: number;
}

export interface BotPeriodBucket {
  net: number;
  trades: number;
}

export interface BotStatsRow {
  botName: string;
  '24h': BotPeriodBucket;
  '7d': BotPeriodBucket;
  '30d': BotPeriodBucket;
  all: BotPeriodBucket;
}

export interface PositionFilter {
  bot: string;
  market: string;
  status: string;
  search: string;
  period?: HistoryPeriod;
  now?: number;
}

export interface SignalFilter {
  bot: string;
  status: string;
  search: string;
}

function isClosedTrade(pos: PositionView): boolean {
  return pos.status === 'CLOSED' && pos.quantity > 0 && !pos.otherAccount;
}

function classifyCloseReason(reason: string | null): 'tp' | 'sl' | null {
  if (!reason) return null;
  const r = reason.trim().toUpperCase();
  if (!r) return null;
  if (r === 'TAKE_PROFIT' || r.startsWith('TAKE_PROFIT_') || r === 'TP' || r.startsWith('TP_')) {
    return 'tp';
  }
  if (
    r === 'STOP_LOSS' ||
    r.startsWith('STOP_LOSS_') ||
    r === 'SL' ||
    r.startsWith('SL_') ||
    r.includes('TRAILING') ||
    r.includes('BREAKEVEN') ||
    r.includes('BREAK_EVEN')
  ) {
    return 'sl';
  }
  return null;
}

export function summarize(positions: readonly PositionView[]): TradeSummary {
  let trades = 0;
  let net = 0;
  let wins = 0;
  let losses = 0;
  let gains = 0;
  let lossSum = 0;
  let takeProfits = 0;
  let stops = 0;

  for (const pos of positions) {
    if (!isClosedTrade(pos)) continue;
    trades += 1;
    net += pos.realizedPnl;
    if (pos.realizedPnl > 0) {
      wins += 1;
      gains += pos.realizedPnl;
    } else if (pos.realizedPnl < 0) {
      losses += 1;
      lossSum += Math.abs(pos.realizedPnl);
    }
    const kind = classifyCloseReason(pos.closeReason);
    if (kind === 'tp') takeProfits += 1;
    else if (kind === 'sl') stops += 1;
  }

  const decided = wins + losses;
  const winRate = decided > 0 ? (wins / decided) * 100 : null;
  const profitFactor = trades > 0 && lossSum > 0 ? gains / lossSum : null;

  return { trades, net, wins, losses, winRate, profitFactor, takeProfits, stops };
}

export function byBot(
  positions: readonly PositionView[],
  now: number = Date.now(),
  periods: Readonly<Record<StatsPeriod, number>> = PERIOD_MS,
): BotStatsRow[] {
  const map = new Map<string, BotStatsRow>();

  for (const pos of positions) {
    if (!isClosedTrade(pos)) continue;
    let row = map.get(pos.botName);
    if (!row) {
      row = {
        botName: pos.botName,
        '24h': { net: 0, trades: 0 },
        '7d': { net: 0, trades: 0 },
        '30d': { net: 0, trades: 0 },
        all: { net: 0, trades: 0 },
      };
      map.set(pos.botName, row);
    }

    row.all.net += pos.realizedPnl;
    row.all.trades += 1;

    if (pos.closedAt !== null) {
      if (pos.closedAt >= now - periods['24h']) {
        row['24h'].net += pos.realizedPnl;
        row['24h'].trades += 1;
      }
      if (pos.closedAt >= now - periods['7d']) {
        row['7d'].net += pos.realizedPnl;
        row['7d'].trades += 1;
      }
      if (pos.closedAt >= now - periods['30d']) {
        row['30d'].net += pos.realizedPnl;
        row['30d'].trades += 1;
      }
    }
  }

  return [...map.values()].sort((a, b) => {
    const diff30 = b['30d'].net - a['30d'].net;
    if (diff30 !== 0) return diff30;
    const diffAll = b.all.net - a.all.net;
    if (diffAll !== 0) return diffAll;
    return a.botName.localeCompare(b.botName);
  });
}

export function filterPositions(positions: readonly PositionView[], filter: PositionFilter): PositionView[] {
  const search = filter.search.trim().toUpperCase();
  const status = filter.status.toUpperCase();
  const period = filter.period;
  const cutoff = period && period !== 'all' ? (filter.now ?? Date.now()) - PERIOD_MS[period] : null;

  return positions.filter((pos) => {
    if (filter.bot && pos.botName !== filter.bot) return false;
    if (filter.market && pos.market !== filter.market) return false;
    if (status && pos.status.toUpperCase() !== status) return false;
    if (search && !pos.symbol.toUpperCase().includes(search)) return false;
    if (cutoff !== null) {
      const ts = pos.status === 'OPEN' || pos.status === 'WAITING_ENTRY' || pos.closedAt === null ? pos.openedAt : pos.closedAt;
      if (ts < cutoff) return false;
    }
    return true;
  });
}

export function filterSignals(signals: readonly SignalView[], filter: SignalFilter): SignalView[] {
  const search = filter.search.trim().toUpperCase();
  return signals.filter((sig) => {
    if (filter.bot && sig.botName !== filter.bot) return false;
    if (filter.status && sig.status !== filter.status) return false;
    if (search && !sig.symbol.toUpperCase().includes(search)) return false;
    return true;
  });
}
