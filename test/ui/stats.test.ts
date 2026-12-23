// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Bridge, Command, Outputs, PositionView, Result, SignalView } from '../../src/shared/api.js';
import { HistoryScreen } from '../../src/ui/screens/HistoryScreen.js';
import { byBot, DAY_MS, filterPositions, filterSignals, HOUR_MS, summarize } from '../../src/ui/stats.js';

afterEach(() => {
  cleanup();
});

const NOW = 1_750_000_000_000;

function makePos(overrides: Partial<PositionView> = {}): PositionView {
  return {
    id: 1,
    botName: 'Spot Swing',
    market: 'SPOT',
    symbol: 'BTCUSDT',
    side: 'LONG',
    status: 'CLOSED',
    waitingEntry: false,
    quantity: 1,
    entryPrice: 100,
    closePrice: 105,
    sizeUsdt: 100,
    realizedPnl: 5,
    unrealizedPnl: 0,
    protection: 'ok',
    futures: null,
    orders: null,
    closeReason: 'TAKE_PROFIT',
    openedAt: NOW - 2 * HOUR_MS,
    closedAt: NOW - HOUR_MS,
    ...overrides,
  };
}

function makeSig(overrides: Partial<SignalView> = {}): SignalView {
  return {
    id: 1,
    at: NOW - HOUR_MS,
    botName: 'Spot Swing',
    symbol: 'BTCUSDT',
    action: 'open',
    side: 'BUY',
    status: 'DONE',
    reason: null,
    ...overrides,
  };
}

describe('summarize', () => {
  it('returns empty summary with null rates for empty list', () => {
    expect(summarize([])).toEqual({
      trades: 0,
      net: 0,
      wins: 0,
      losses: 0,
      winRate: null,
      profitFactor: null,
      takeProfits: 0,
      stops: 0,
    });
  });

  it('ignores non-closed positions and closed positions with zero quantity', () => {
    const list = [
      makePos({ id: 1, status: 'OPEN', realizedPnl: 20 }),
      makePos({ id: 2, status: 'FAILED', realizedPnl: -5, closeReason: 'ERROR' }),
      makePos({ id: 3, status: 'CLOSED', quantity: 0, realizedPnl: 0, closeReason: 'ORDER_CANCELED' }),
      makePos({ id: 4, status: 'WAITING_ENTRY', realizedPnl: 10 }),
    ];
    expect(summarize(list)).toEqual({
      trades: 0,
      net: 0,
      wins: 0,
      losses: 0,
      winRate: null,
      profitFactor: null,
      takeProfits: 0,
      stops: 0,
    });
  });

  it('computes net, winRate, profitFactor, and treats realizedPnl === 0 as neither win nor loss', () => {
    const list = [
      makePos({ id: 1, realizedPnl: 12, closeReason: 'TAKE_PROFIT' }),
      makePos({ id: 2, realizedPnl: 6, closeReason: 'TAKE_PROFIT' }),
      makePos({ id: 3, realizedPnl: -9, closeReason: 'STOP_LOSS' }),
      makePos({ id: 4, realizedPnl: 0, closeReason: 'BREAKEVEN' }),
    ];
    const s = summarize(list);
    expect(s.trades).toBe(4);
    expect(s.net).toBeCloseTo(9, 6);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(1);
    expect(s.winRate).toBeCloseTo((2 / 3) * 100, 6);
    expect(s.profitFactor).toBeCloseTo(2, 6);
    expect(s.takeProfits).toBe(2);
    expect(s.stops).toBe(2);
  });

  it('returns null profitFactor when there are wins and no losses', () => {
    const s = summarize([
      makePos({ id: 1, realizedPnl: 10, closeReason: 'TAKE_PROFIT' }),
      makePos({ id: 2, realizedPnl: 4, closeReason: 'MANUAL_CLOSE' }),
    ]);
    expect(s.trades).toBe(2);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(0);
    expect(s.winRate).toBe(100);
    expect(s.profitFactor).toBeNull();
  });

  it('returns 0 profitFactor when there are losses and no gains', () => {
    const s = summarize([makePos({ id: 1, realizedPnl: -5, closeReason: 'STOP_LOSS' })]);
    expect(s.winRate).toBe(0);
    expect(s.profitFactor).toBe(0);
  });

  it('returns null winRate and profitFactor when all closed trades have 0 pnl', () => {
    const s = summarize([makePos({ id: 1, realizedPnl: 0, closeReason: 'BREAKEVEN' })]);
    expect(s.trades).toBe(1);
    expect(s.wins).toBe(0);
    expect(s.losses).toBe(0);
    expect(s.winRate).toBeNull();
    expect(s.profitFactor).toBeNull();
    expect(s.stops).toBe(1);
  });

  it('classifies close reasons into takeProfits, stops, or neither', () => {
    const reasons: (string | null)[] = [
      'TAKE_PROFIT',
      'take_profit_market',
      'TP_FILLED',
      'STOP_LOSS',
      'STOP_LOSS_LIMIT',
      'SL_FILLED',
      'TRAILING_STOP',
      'TRAILING_STOP_MARKET',
      'BREAKEVEN',
      'BREAK_EVEN',
      'BREAKEVEN_TRAILING',
      'MANUAL_CLOSE',
      'WEBHOOK_CLOSE',
      'TIMEOUT',
      'TIMEOUT_CLOSE',
      'LIQUIDATED',
      null,
    ];
    const s = summarize(reasons.map((closeReason, idx) => makePos({ id: idx + 1, closeReason })));
    expect(s.takeProfits).toBe(3);
    expect(s.stops).toBe(8);
  });
});

describe('byBot', () => {
  it('returns empty array for empty list or no eligible closed trades', () => {
    expect(byBot([], NOW)).toEqual([]);
    expect(byBot([makePos({ status: 'OPEN' }), makePos({ status: 'CLOSED', quantity: 0 })], NOW)).toEqual([]);
  });

  it('respects exact period borders and sorts by 30-day net descending', () => {
    const list = [
      // Bot A: inside 24h border, just outside 24h border, exact 7d border, outside 30d border
      makePos({ id: 1, botName: 'Bot A', realizedPnl: 10, closedAt: NOW - 24 * HOUR_MS }),
      makePos({ id: 2, botName: 'Bot A', realizedPnl: 5, closedAt: NOW - 24 * HOUR_MS - 1 }),
      makePos({ id: 3, botName: 'Bot A', realizedPnl: -2, closedAt: NOW - 7 * DAY_MS }),
      makePos({ id: 4, botName: 'Bot A', realizedPnl: 4, closedAt: NOW - 7 * DAY_MS - 1 }),
      makePos({ id: 5, botName: 'Bot A', realizedPnl: 1, closedAt: NOW - 30 * DAY_MS }),
      makePos({ id: 6, botName: 'Bot A', realizedPnl: 100, closedAt: NOW - 30 * DAY_MS - 1 }),
      // Bot B: higher 30-day net than Bot A, lower overall net
      makePos({ id: 7, botName: 'Bot B', realizedPnl: 25, closedAt: NOW - 2 * DAY_MS }),
      // Bot C: negative 30-day net, plus a closed trade with null closedAt
      makePos({ id: 8, botName: 'Bot C', realizedPnl: -3, closedAt: NOW - HOUR_MS }),
      makePos({ id: 9, botName: 'Bot C', realizedPnl: 50, closedAt: null }),
    ];

    const rows = byBot(list, NOW);
    expect(rows.map((r) => r.botName)).toEqual(['Bot B', 'Bot A', 'Bot C']);

    const botA = rows[1];
    expect(botA['24h']).toEqual({ net: 10, trades: 1 });
    expect(botA['7d']).toEqual({ net: 13, trades: 3 });
    expect(botA['30d']).toEqual({ net: 18, trades: 5 });
    expect(botA.all).toEqual({ net: 118, trades: 6 });

    const botB = rows[0];
    expect(botB['24h']).toEqual({ net: 0, trades: 0 });
    expect(botB['7d']).toEqual({ net: 25, trades: 1 });
    expect(botB['30d']).toEqual({ net: 25, trades: 1 });
    expect(botB.all).toEqual({ net: 25, trades: 1 });

    const botC = rows[2];
    expect(botC['24h']).toEqual({ net: -3, trades: 1 });
    expect(botC['30d']).toEqual({ net: -3, trades: 1 });
    expect(botC.all).toEqual({ net: 47, trades: 2 });
  });

  it('supports custom periods', () => {
    const list = [
      makePos({ id: 1, botName: 'Scalper', realizedPnl: 3, closedAt: NOW - 500 }),
      makePos({ id: 2, botName: 'Scalper', realizedPnl: 7, closedAt: NOW - 1500 }),
    ];
    const rows = byBot(list, NOW, { '24h': 1000, '7d': 2000, '30d': 3000 });
    expect(rows[0]['24h']).toEqual({ net: 3, trades: 1 });
    expect(rows[0]['7d']).toEqual({ net: 10, trades: 2 });
  });
});

describe('filterPositions', () => {
  const positions = [
    makePos({ id: 1, botName: 'Spot Swing', market: 'SPOT', status: 'CLOSED', symbol: 'BTCUSDT', closedAt: NOW - 2 * HOUR_MS }),
    makePos({ id: 2, botName: 'Futures Momentum', market: 'FUTURES', status: 'CLOSED', symbol: 'ETHUSDT', closedAt: NOW - 10 * DAY_MS }),
    makePos({
      id: 3,
      botName: 'Spot Swing',
      market: 'SPOT',
      status: 'OPEN',
      symbol: 'SOLUSDT',
      openedAt: NOW - 24 * HOUR_MS,
      closedAt: null,
    }),
    makePos({
      id: 4,
      botName: 'Futures Momentum',
      market: 'FUTURES',
      status: 'FAILED',
      symbol: 'XRPUSDT',
      openedAt: NOW - 35 * DAY_MS,
      closedAt: null,
    }),
  ];

  it('returns all positions when filters are empty', () => {
    expect(filterPositions(positions, { bot: '', market: '', status: '', search: '' })).toHaveLength(4);
    expect(filterPositions([], { bot: '', market: '', status: '', search: '' })).toEqual([]);
  });

  it('filters by bot, market, status, and trimmed case-insensitive symbol search', () => {
    expect(
      filterPositions(positions, { bot: 'Spot Swing', market: 'SPOT', status: 'CLOSED', search: '  btc ' }).map((p) => p.id),
    ).toEqual([1]);
    expect(filterPositions(positions, { bot: '', market: 'FUTURES', status: '', search: '' }).map((p) => p.id)).toEqual([2, 4]);
    expect(filterPositions(positions, { bot: '', market: '', status: 'FAILED', search: '' }).map((p) => p.id)).toEqual([4]);
    expect(filterPositions(positions, { bot: '', market: '', status: '', search: 'DOGE' })).toEqual([]);
  });

  it('filters by period using closedAt for closed positions and openedAt for open positions', () => {
    expect(
      filterPositions(positions, { bot: '', market: '', status: '', search: '', period: '24h', now: NOW }).map((p) => p.id),
    ).toEqual([1, 3]);
    expect(
      filterPositions(positions, { bot: '', market: '', status: '', search: '', period: '30d', now: NOW }).map((p) => p.id),
    ).toEqual([1, 2, 3]);
    expect(
      filterPositions(positions, { bot: '', market: '', status: '', search: '', period: 'all', now: NOW }).map((p) => p.id),
    ).toEqual([1, 2, 3, 4]);
  });
});

describe('filterSignals', () => {
  const signals = [
    makeSig({ id: 1, botName: 'Spot Swing', symbol: 'BTCUSDT', status: 'DONE' }),
    makeSig({ id: 2, botName: 'Futures Momentum', symbol: 'USDT.D', action: 'usdtd_up', side: '', status: 'DONE', reason: 'Counted: 1 of 2 USDT.D alerts.' }),
    makeSig({ id: 3, botName: null, symbol: 'SOLUSDT', status: 'REJECTED' }),
    makeSig({ id: 4, botName: 'Futures Momentum', symbol: 'ETHUSDT', status: 'FAILED' }),
  ];

  it('returns all signals when filters are empty', () => {
    expect(filterSignals(signals, { bot: '', status: '', search: '' })).toHaveLength(4);
    expect(filterSignals([], { bot: '', status: '', search: '' })).toEqual([]);
  });

  it('filters by bot, status, and trimmed case-insensitive symbol search', () => {
    expect(filterSignals(signals, { bot: 'Futures Momentum', status: '', search: '' }).map((s) => s.id)).toEqual([2, 4]);
    expect(filterSignals(signals, { bot: '', status: 'DONE', search: ' usdt.d ' }).map((s) => s.id)).toEqual([2]);
    expect(filterSignals(signals, { bot: '', status: 'REJECTED', search: 'sol' }).map((s) => s.id)).toEqual([3]);
    expect(filterSignals(signals, { bot: 'Spot Swing', status: 'FAILED', search: '' })).toEqual([]);
  });
});

function makeHistoryBridge(positions: PositionView[], signals: SignalView[]): Bridge {
  return {
    onState: () => () => {},
    async call<C extends Command>(command: C): Promise<Result<Outputs[C]>> {
      if (command === 'getHistory') {
        return { ok: true, data: { positions, signals } } as Result<Outputs[C]>;
      }
      if (command === 'getPositionEvents') {
        return { ok: true, data: [] } as Result<Outputs[C]>;
      }
      return { ok: false, error: 'Unsupported' };
    },
  };
}

describe('HistoryScreen', () => {
  it('filters trades, keeps By bot unaffected by period, shows infinity PF for gains without losses, and clears filters', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    const positions = [
      makePos({ id: 1, botName: 'Alpha', symbol: 'BTCUSDT', realizedPnl: 12, closeReason: 'TAKE_PROFIT', closedAt: now - 2 * HOUR_MS }),
      makePos({ id: 2, botName: 'Beta', symbol: 'ETHUSDT', realizedPnl: -4, closeReason: 'STOP_LOSS', closedAt: now - 10 * DAY_MS }),
      makePos({ id: 3, botName: 'Alpha', symbol: 'SOLUSDT', realizedPnl: 8, closeReason: 'TAKE_PROFIT', closedAt: now - 35 * DAY_MS }),
    ];

    render(createElement(HistoryScreen, { bridge: makeHistoryBridge(positions, []) }));

    // Default 30d period includes id 1 & 2, excludes id 3 (35d ago)
    expect(await screen.findByRole('button', { name: 'BTCUSDT' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'ETHUSDT' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'SOLUSDT' })).toBeNull();

    // Switching to 24h leaves only winning BTCUSDT -> PF becomes ∞, while By bot still shows Beta
    await user.click(screen.getByRole('button', { name: '24 hours' }));
    expect(screen.queryByRole('button', { name: 'ETHUSDT' })).toBeNull();
    expect(screen.getByText('∞')).toBeTruthy();
    const byBotHeading = screen.getByRole('heading', { name: 'By bot' });
    const byBotCard = byBotHeading.closest('.card') as HTMLElement;
    expect(within(byBotCard).getByText('Beta')).toBeTruthy();

    // Search with no matches shows empty-filter message and Clear filters restores all trades
    await user.type(screen.getByLabelText('Search coin'), 'NOMATCH');
    expect(screen.getByText('No trades match the current filters.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('button', { name: 'SOLUSDT' })).toBeTruthy();
  });

  it('pages trades and signals at 50 rows and renders USDT.D actions and neutral DONE notes', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    const positions = Array.from({ length: 55 }, (_, i) =>
      makePos({
        id: i + 1,
        symbol: `COIN${i + 1}USDT`,
        closedAt: now - (i + 1) * 60_000,
      }),
    );
    const signals: SignalView[] = [
      makeSig({
        id: 1,
        botName: 'Futures Momentum',
        symbol: 'USDT.D',
        action: 'usdtd_up',
        side: '',
        status: 'DONE',
        reason: 'Counted: 1 of 2 USDT.D alerts.',
      }),
      makeSig({
        id: 2,
        botName: 'Futures Momentum',
        symbol: 'USDT.D',
        action: 'usdtd_down',
        side: '',
        status: 'DONE',
        reason: null,
      }),
    ];

    render(createElement(HistoryScreen, { bridge: makeHistoryBridge(positions, signals) }));

    expect(await screen.findByRole('button', { name: 'COIN1USDT' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'COIN55USDT' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getByRole('button', { name: 'COIN55USDT' })).toBeTruthy();

    await user.click(screen.getByRole('tab', { name: 'Signals' }));
    expect(screen.getByText('USDT.D up')).toBeTruthy();
    expect(screen.getByText('USDT.D down')).toBeTruthy();
    const note = screen.getByText('Counted: 1 of 2 USDT.D alerts.');
    expect(note.className).toContain('signal-note');
    expect(note.className).not.toContain('error');
  });
});
