// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountOrder, Bridge, Command, Outputs, PositionView, Result } from '../../src/shared/api.js';
import { AccountOrders } from '../../src/ui/components/AccountOrders.js';
import { useLivePrices, withLivePrice } from '../../src/ui/livePrices.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makePosition(overrides: Partial<PositionView> = {}): PositionView {
  return {
    id: 1,
    botName: 'Test bot',
    market: 'FUTURES',
    symbol: 'BTCUSDT',
    side: 'LONG',
    status: 'OPEN',
    waitingEntry: false,
    quantity: 2,
    entryPrice: 100,
    closePrice: 0,
    sizeUsdt: 200,
    realizedPnl: 0,
    unrealizedPnl: 0,
    protection: 'ok',
    futures: { leverage: 5, isolated: true, margin: 40, liquidationPrice: 82 },
    orders: {
      currentPrice: 100,
      remaining: 2,
      stop: 95,
      takeProfits: [{ price: 110, quantity: 2, share: 100 }],
      trailing: null,
      limitCloses: [],
      entries: [],
      botMayAdd: false,
    },
    closeReason: null,
    openedAt: 1_700_000_000_000,
    closedAt: null,
    ...overrides,
  };
}

describe('withLivePrice', () => {
  it('updates currentPrice and unrealizedPnl for a LONG position', () => {
    const pos = makePosition({ market: 'SPOT', symbol: 'ETHUSDT', side: 'LONG', entryPrice: 2000, quantity: 0.5 });
    pos.orders!.remaining = 0.5;

    const updated = withLivePrice(pos, { 'SPOT:ETHUSDT': 2100 });
    expect(updated.orders?.currentPrice).toBe(2100);
    expect(updated.unrealizedPnl).toBeCloseTo(50, 8);
    expect(pos.orders?.currentPrice).toBe(100);
  });

  it('updates currentPrice and unrealizedPnl for a SHORT position', () => {
    const pos = makePosition({ market: 'FUTURES', symbol: 'ETHUSDT', side: 'SHORT', entryPrice: 2500, quantity: 0.1 });
    pos.orders!.remaining = 0.1;

    const inProfit = withLivePrice(pos, { 'FUTURES:ETHUSDT': 2400 });
    expect(inProfit.orders?.currentPrice).toBe(2400);
    expect(inProfit.unrealizedPnl).toBeCloseTo(10, 8);

    const inLoss = withLivePrice(pos, { 'FUTURES:ETHUSDT': 2600 });
    expect(inLoss.orders?.currentPrice).toBe(2600);
    expect(inLoss.unrealizedPnl).toBeCloseTo(-10, 8);
  });

  it('returns the position unchanged when price is missing or market differs', () => {
    const pos = makePosition({ market: 'FUTURES', symbol: 'BTCUSDT' });
    expect(withLivePrice(pos, {})).toBe(pos);
    expect(withLivePrice(pos, { 'SPOT:BTCUSDT': 120 })).toBe(pos);
  });

  it('returns the position unchanged when orders is null', () => {
    const pos = makePosition({ orders: null, unrealizedPnl: null });
    expect(withLivePrice(pos, { 'FUTURES:BTCUSDT': 120 })).toBe(pos);
  });

  it('returns the position unchanged when waitingEntry is true', () => {
    const pos = makePosition({ waitingEntry: true, quantity: 0, entryPrice: 0, unrealizedPnl: null });
    pos.orders!.remaining = 0;
    expect(withLivePrice(pos, { 'FUTURES:BTCUSDT': 120 })).toBe(pos);
  });

  it('uses orders.remaining instead of quantity for partly closed positions', () => {
    const pos = makePosition({ side: 'LONG', entryPrice: 100, quantity: 4 });
    pos.orders!.remaining = 1.5;

    const updated = withLivePrice(pos, { 'FUTURES:BTCUSDT': 120 });
    expect(updated.orders?.currentPrice).toBe(120);
    expect(updated.unrealizedPnl).toBeCloseTo(30, 8);
  });
});

function LivePriceProbe({ bridge, active }: { bridge: Bridge; active: boolean }) {
  const prices = useLivePrices(bridge, active);
  return createElement('div', { 'data-testid': 'prices' }, JSON.stringify(prices));
}

describe('useLivePrices', () => {
  it('polls every 2s when active, avoids overlapping calls, keeps old values on error, and pauses when hidden', async () => {
    vi.useFakeTimers();

    let hidden = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });

    const resolvers: ((res: Result<Record<string, number>>) => void)[] = [];
    const callSpy = vi.fn(
      () =>
        new Promise<Result<Record<string, number>>>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const bridge: Bridge = {
      onState: () => () => {},
      call<C extends Command>(command: C): Promise<Result<Outputs[C]>> {
        if (command === 'getPrices') return callSpy() as Promise<Result<Outputs[C]>>;
        return Promise.resolve({ ok: false, error: 'unexpected' });
      },
    };

    const { rerender } = render(createElement(LivePriceProbe, { bridge, active: true }));
    expect(callSpy).toHaveBeenCalledTimes(0);

    // First 2s tick starts a call; next tick while still in flight must NOT start a second call.
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(callSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(callSpy).toHaveBeenCalledTimes(1);

    // Resolve first call -> updates state
    await act(async () => {
      resolvers.shift()!({ ok: true, data: { 'FUTURES:BTCUSDT': 65_000 } });
    });
    expect(screen.getByTestId('prices').textContent).toBe(JSON.stringify({ 'FUTURES:BTCUSDT': 65_000 }));

    // Next tick fails -> keeps previous price
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(callSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvers.shift()!({ ok: false, error: 'network error' });
    });
    expect(screen.getByTestId('prices').textContent).toBe(JSON.stringify({ 'FUTURES:BTCUSDT': 65_000 }));

    // Hide document -> stops polling
    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(6_000);
    });
    expect(callSpy).toHaveBeenCalledTimes(2);

    // Becoming inactive clears prices and stops polling
    hidden = false;
    rerender(createElement(LivePriceProbe, { bridge, active: false }));
    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('prices').textContent).toBe('{}');
  });
});

describe('AccountOrders', () => {
  it('loads getOpenOrders only when opened or refreshed, and formats known and unknown types', async () => {
    const user = userEvent.setup();
    const sampleOrders: AccountOrder[] = [
      {
        id: '1',
        market: 'FUTURES',
        symbol: 'SOLUSDT',
        side: 'SELL',
        type: 'STOP_MARKET',
        price: null,
        triggerPrice: 141.2,
        quantity: 3,
        filled: 0,
        at: 1_700_000_000_000,
        own: true,
      },
      {
        id: '2',
        market: 'SPOT',
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'CUSTOM_ALGO',
        price: 88_500,
        triggerPrice: null,
        quantity: 0.002,
        filled: 0.0005,
        at: 1_700_000_000_000,
        own: false,
      },
    ];

    const callSpy = vi.fn(async () => ({ ok: true as const, data: sampleOrders }));
    const bridge: Bridge = {
      onState: () => () => {},
      call<C extends Command>(command: C): Promise<Result<Outputs[C]>> {
        if (command === 'getOpenOrders') return callSpy() as unknown as Promise<Result<Outputs[C]>>;
        return Promise.resolve({ ok: false, error: 'unexpected' });
      },
    };

    render(createElement(AccountOrders, { bridge }));
    expect(callSpy).toHaveBeenCalledTimes(0);

    await user.click(screen.getByRole('button', { name: 'Show orders' }));
    await waitFor(() => expect(callSpy).toHaveBeenCalledTimes(1));

    expect(await screen.findByText('Stop market')).toBeTruthy();
    expect(screen.getByText('CUSTOM_ALGO')).toBeTruthy();
    expect(screen.getByText('Alert2Trade')).toBeTruthy();
    expect(screen.getByText('0.0005 / 0.002')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(callSpy).toHaveBeenCalledTimes(2));
  });
});
