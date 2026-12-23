// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { inputs } from '../../src/shared/api.js';
import type { AppState, Bridge, Command, Outputs, Result } from '../../src/shared/api.js';
import { App } from '../../src/ui/App.js';
import {
  ManagePositionDialog,
  applyQuickPriceOffset,
  breakEvenPrice,
  canMoveToBreakEven,
  defaultLimitClosePrice,
  estimateResultUsdt,
  evenShares,
  formatNumberForInput,
  nextTpPrice,
  normalizeShares,
  parseDecimalInput,
  priceDistancePct,
} from '../../src/ui/components/ManagePositionDialog.js';
import { createMockBridge } from '../../src/ui/mock.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function spyBridge(base: Bridge) {
  const calls: { command: Command; input: unknown }[] = [];
  const wrapped: Bridge = {
    onState: (listener) => base.onState(listener),
    async call(command, input) {
      calls.push({ command, input });
      return base.call(command, input);
    },
  };
  return { bridge: wrapped, calls };
}

describe('Alert2Trade UI', () => {
  it('switches bot drafts', async () => {
    render(<App bridge={createMockBridge('full')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bots' }));
    const edits = await screen.findAllByRole('button', { name: 'Edit' });
    fireEvent.click(edits[0]);
    const first = document.querySelector<HTMLInputElement>('#bot-name')!.value;
    fireEvent.click(edits[1]);
    expect(document.querySelector<HTMLInputElement>('#bot-name')!.value).not.toBe(first);
  });

  it('clears the Telegram default', async () => {
    const { bridge, calls } = spyBridge(createMockBridge('full'));
    render(<App bridge={bridge} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    const select = await screen.findByLabelText(/Default bot for short commands/);
    fireEvent.change(select, { target: { value: '' } });
    expect(calls).toContainEqual({ command: 'setTelegramDefaultBot', input: { botId: null } });
    expect(inputs.setTelegramDefaultBot.safeParse({ botId: null }).success).toBe(true);
  });

  it('ignores stale timelines', async () => {
    const base = createMockBridge('full');
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const bridge: Bridge = {
      onState: base.onState,
      async call(command, input) {
        if (command === 'getPositionEvents' && first) {
          first = false;
          await pending;
        }
        return base.call(command, input);
      },
    };
    render(<App bridge={bridge} />);
    fireEvent.click(await screen.findByRole('button', { name: 'History' }));
    fireEvent.click(await screen.findByRole('button', { name: 'SOLUSDT' }));
    fireEvent.click(screen.getByRole('button', { name: 'ETHUSDT' }));
    await screen.findByText(/Signal accepted for trade #92/);
    await act(async () => { release(); });
    expect(screen.getByText(/Signal accepted for trade #92/)).toBeTruthy();
  });

  it('loads exits when orders arrive', async () => {
    const bridge = createMockBridge('full');
    const res = await bridge.call('getDashboard');
    if (!res.ok) throw new Error(res.error);
    const position = res.data.positions.find((p) => p.symbol === 'BTCUSDT')!;
    const props = { open: true, bridge, initialTab: 'close' as const, onClose: vi.fn(), onSuccess: vi.fn() };
    const view = render(<ManagePositionDialog {...props} position={{ ...position, orders: null }} />);
    view.rerender(<ManagePositionDialog {...props} position={position} />);
    fireEvent.click(screen.getByRole('tab', { name: 'TP / SL' }));
    expect(screen.getByDisplayValue('61250')).toBeTruthy();
    expect(screen.getByDisplayValue('66000')).toBeTruthy();
  });

  it('keeps eight existing targets', async () => {
    const { bridge, calls } = spyBridge(createMockBridge('full'));
    const res = await bridge.call('getDashboard');
    if (!res.ok) throw new Error(res.error);
    const position = res.data.positions.find((p) => p.symbol === 'BTCUSDT')!;
    position.orders!.takeProfits = Array.from({ length: 8 }, (_, i) => ({
      price: 66000 + i, share: 12.5, quantity: 0.0002,
    }));
    render(<ManagePositionDialog open bridge={bridge} position={position} initialTab="exits" onClose={vi.fn()} onSuccess={vi.fn()} />);
    expect(screen.queryByText('Add take profit')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const input = calls.find((c) => c.command === 'setExits')?.input;
    expect(inputs.setExits.parse(input).takeProfits).toHaveLength(8);
  });

  it('warns with trailing only', async () => {
    const base = createMockBridge('full');
    const bridge: Bridge = {
      onState: base.onState,
      async call(command, input) {
        const res = await base.call(command, input);
        if (command === 'getDashboard' && res.ok) {
          const dash = res.data as Outputs['getDashboard'];
          dash.positions.find((p) => p.symbol === 'BNBUSDT')!.orders!.stop = null;
        }
        return res;
      },
    };
    render(<App bridge={bridge} />);
    await screen.findByText('Trailing 1% (from 615.00)');
    expect(screen.getAllByText('No stop loss')).toHaveLength(2);
  });

  it('completes the full setup wizard flow with mock bridge', async () => {
    const user = userEvent.setup();
    const { bridge, calls } = spyBridge(createMockBridge('empty'));

    render(<App bridge={bridge} />);

    // Step 1: Risk acceptance
    expect(await screen.findByText('Before you begin')).toBeTruthy();
    const acceptBtn = screen.getByRole('button', { name: 'Accept and continue' });
    expect((acceptBtn as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByLabelText('I have read and accept these risks'));
    expect((acceptBtn as HTMLButtonElement).disabled).toBe(false);
    await user.click(acceptBtn);

    // Step 2: Connect Binance (key pair generated automatically)
    expect(await screen.findByText('Connect your Binance account')).toBeTruthy();
    const pubKeyField = await screen.findByLabelText('Public key');
    expect((pubKeyField as HTMLTextAreaElement).value).toContain('BEGIN PUBLIC KEY');

    const apiKeyInput = screen.getByLabelText('Binance API Key');
    await user.type(apiKeyInput, 'demoApiKey1234567890ABCD');
    await user.click(screen.getByRole('button', { name: 'Connect Binance' }));

    // Step 3: Signals (TradingView connect + test)
    expect(await screen.findByText('Choose how to receive signals')).toBeTruthy();
    await user.type(screen.getByLabelText('ngrok authtoken'), 'ngrok_test_token_123456');
    const connectButtons = screen.getAllByRole('button', { name: 'Connect' });
    await user.click(connectButtons[0]);

    expect(await screen.findByLabelText('Your alert web address (Webhook URL)')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/Connection works \(84 ms\)/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Continue to first bot' }));

    // Step 4: Create first bot -> alert texts -> Go to dashboard
    expect(await screen.findByText('Create your first bot')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create bot' }));

    expect(await screen.findByText('Your bot is ready')).toBeTruthy();
    expect(await screen.findByLabelText('Buy (open long)')).toBeTruthy();
    expect(screen.getByLabelText('Close position')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Go to dashboard' }));
    expect(await screen.findByRole('heading', { name: 'Dashboard' })).toBeTruthy();

    expect(calls.some((c) => c.command === 'acceptRisk')).toBe(true);
    expect(calls.some((c) => c.command === 'createKeyPair')).toBe(true);
    expect(calls.some((c) => c.command === 'connectBinance')).toBe(true);
    expect(calls.some((c) => c.command === 'connectTradingView')).toBe(true);
    expect(calls.some((c) => c.command === 'saveBot')).toBe(true);
  });

  it('opens Dashboard with Finish setup box when reopened after Binance step', async () => {
    const base = createMockBridge('empty');
    await base.call('acceptRisk');
    await base.call('connectBinance', { mode: 'demo', apiKey: 'demoApiKey1234567890ABCD', confirmLive: false });

    render(<App bridge={base} />);

    expect(await screen.findByRole('heading', { name: 'Dashboard' })).toBeTruthy();
    const finishBox = await screen.findByRole('region', { name: 'Finish setup' });
    expect(within(finishBox).getByText(/Connect TradingView or Telegram/)).toBeTruthy();
    expect(within(finishBox).getByText(/Create your first bot/)).toBeTruthy();
  });

  it('prevents enabling Futures without risk confirmation in Settings and Bots', async () => {
    const user = userEvent.setup();
    const base = createMockBridge('full');
    // Start with futures disabled
    await base.call('setFuturesEnabled', { enabled: false, riskAccepted: false });
    const { bridge, calls } = spyBridge(base);

    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    // Check Bots form gate first
    await user.click(screen.getByRole('button', { name: 'Bots' }));
    await user.click(await screen.findByRole('button', { name: 'New bot' }));
    await user.selectOptions(screen.getByLabelText('Market'), 'FUTURES');

    const saveBtn = screen.getByRole('button', { name: 'Save bot' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    const enableBtn = screen.getByRole('button', { name: 'Enable Futures' }) as HTMLButtonElement;
    expect(enableBtn.disabled).toBe(true);
    expect(screen.getByText(/Don't trade the same coin and direction by hand/)).toBeTruthy();

    // Check Settings gate
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const settingsEnableBtn = (await screen.findByRole('button', { name: 'Enable Futures' })) as HTMLButtonElement;
    expect(settingsEnableBtn.disabled).toBe(true);
    expect(calls.some((c) => c.command === 'setFuturesEnabled')).toBe(false);

    // After checking risk box, enabling works with riskAccepted: true
    await user.click(screen.getByLabelText('I understand the risks of leveraged futures trading'));
    expect(settingsEnableBtn.disabled).toBe(false);
    await user.click(settingsEnableBtn);

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.command === 'setFuturesEnabled' &&
            (c.input as { enabled: boolean; riskAccepted: boolean }).enabled === true &&
            (c.input as { enabled: boolean; riskAccepted: boolean }).riskAccepted === true,
        ),
      ).toBe(true);
    });
  });

  it('refuses to save a bot when take-profit shares do not add up to 100%', async () => {
    const user = userEvent.setup();
    const { bridge, calls } = spyBridge(createMockBridge('full'));

    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    await user.click(screen.getByRole('button', { name: 'Bots' }));
    await user.click(await screen.findByRole('button', { name: 'New bot' }));

    const shareInput = screen.getByLabelText('Share (%)');
    await user.clear(shareInput);
    await user.type(shareInput, '60');

    await user.click(screen.getByRole('button', { name: 'Save bot' }));

    expect(await screen.findByText('Take profit shares must add up to 100%.')).toBeTruthy();
    expect(calls.some((c) => c.command === 'saveBot')).toBe(false);
  });

  it('displays command errors clearly on screen and never swallows them', async () => {
    const user = userEvent.setup();
    const bridge = createMockBridge('errors');

    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    // Topbar Stop new trades fails in errors mode
    await user.click(screen.getByRole('button', { name: 'Stop new trades' }));
    expect(await screen.findByText('Could not update trading state right now.')).toBeTruthy();

    // Closing a position shows its error inside the manage/close dialog
    const closeButtons = screen.getAllByRole('button', { name: 'Close' });
    await user.click(closeButtons[0]);
    await user.click(screen.getByRole('button', { name: 'Close at market price' }));
    expect(
      await screen.findByText('Binance returned an error while closing this position. Please check Binance.'),
    ).toBeTruthy();
  });

  it('shows red LIVE badge for live account and Unprotected status for missing protection', async () => {
    const user = userEvent.setup();
    const bridge = createMockBridge('errors');

    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    // LIVE badge with live class
    const liveBadge = screen.getByText('LIVE');
    expect(liveBadge.className).toContain('mode-badge-live');

    // Unprotected position badge
    expect(await screen.findByText('⚠ Unprotected')).toBeTruthy();

    // Unclosable alert banner
    expect(screen.getByText(/ETHUSDT position has no stop-loss protection/)).toBeTruthy();

    // Close all shows warning and failed list
    await user.click(screen.getByRole('button', { name: 'Close all' }));
    expect(screen.getByText(/This only closes positions opened by Alert2Trade/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Close all positions' }));
    expect(await screen.findByText(/Some positions could not be closed:/)).toBeTruthy();
    expect(screen.getByText(/Exchange timeout while closing order/)).toBeTruthy();
  });

  it('blocks saving Binance keys when secureStorage is false', async () => {
    const baseState: AppState = {
      version: '0.1.0',
      riskAccepted: true,
      secureStorage: false,
      binance: null,
      tradingView: { status: 'off' },
      telegram: { status: 'off', chats: [] },
      tradingStopped: false,
      futuresEnabled: false,
      launchAtLogin: false,
      keepAwake: true,
      language: 'en',
      platform: 'windows',
      update: null,
      alerts: [],
    };
    const bridge: Bridge = {
      onState: () => () => {},
      async call<C extends Command>(command: C): Promise<Result<Outputs[C]>> {
        if (command === 'getState') return { ok: true, data: baseState } as Result<Outputs[C]>;
        return { ok: false, error: 'Blocked' };
      },
    };

    render(<App bridge={bridge} />);
    expect(await screen.findByText('Secure key storage is not available')).toBeTruthy();
    const connectBtn = screen.getByRole('button', { name: 'Connect Binance' }) as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(true);
  });

  it('shows trade event timeline in History when a trade row is clicked', async () => {
    const user = userEvent.setup();
    const bridge = createMockBridge('full');

    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    await user.click(screen.getByRole('button', { name: 'History' }));
    const btcButton = await screen.findByRole('button', { name: 'BTCUSDT' });
    await user.click(btcButton);

    expect(await screen.findByText('Trade timeline')).toBeTruthy();
    expect(await screen.findByText(/Entry order filled on Binance/)).toBeTruthy();

    await user.click(screen.getByRole('tab', { name: 'Signals' }));
    expect(await screen.findByText(/Spot bot cannot open with SELL/)).toBeTruthy();
  });

  it('shows waiting orders, missing stop badge, current price hint, and waitingEntry behavior in Dashboard rows', async () => {
    const bridge = createMockBridge('full');
    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    // BNBUSDT (LONG futures with 2 TPs + trailing + limit close)
    expect(await screen.findByText('Stop loss 588.00')).toBeTruthy();
    expect(screen.getByText('TP1 630.00 (50%)')).toBeTruthy();
    expect(screen.getByText('TP2 650.00 (50%)')).toBeTruthy();
    expect(screen.getByText('Trailing 1% (from 615.00)')).toBeTruthy();
    expect(screen.getByText('Limit close 625.00 × 0.1')).toBeTruthy();
    expect(screen.getByText('Now 618.00')).toBeTruthy();

    // ETHUSDT (missing stop loss -> danger badge)
    const noStopBadge = screen.getByText('No stop loss');
    expect(noStopBadge.className).toContain('badge-danger');

    // SOLUSDT (waitingEntry + orders: null -> no Manage button, only Close, no orders-unavailable row)
    const solRow = screen.getByText('SOLUSDT').closest('tr')!;
    expect(within(solRow).queryByRole('button', { name: 'Manage' })).toBeNull();
    expect(within(solRow).getByRole('button', { name: 'Close' })).toBeTruthy();
    expect(screen.queryByText('Orders could not be read right now.')).toBeNull();
  });

  it('edits TP/SL, disables Save for wrong-side stop, and sends setExits', async () => {
    const user = userEvent.setup();
    const { bridge, calls } = spyBridge(createMockBridge('full'));
    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    const bnbRow = (await screen.findByText('BNBUSDT')).closest('tr')!;
    await user.click(within(bnbRow).getByRole('button', { name: 'Manage' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/If the bot adds to this position/)).toBeTruthy();
    expect(within(dialog).getByText(/trailing stop stays as it is/i)).toBeTruthy();

    const stopInput = within(dialog).getByLabelText('Stop loss price') as HTMLInputElement;
    expect(stopInput.value).toBe('588');

    const saveBtn = within(dialog).getByRole('button', { name: 'Save changes' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    // Wrong-side stop for LONG (above current price 618) disables Save
    await user.clear(stopInput);
    await user.type(stopInput, '625');
    expect(saveBtn.disabled).toBe(true);
    expect(within(dialog).getByText(/Stop loss must be below the current price/)).toBeTruthy();

    // Valid stop with comma decimal separator + updated TP1
    await user.clear(stopInput);
    await user.type(stopInput, '590,5');
    const tp1Input = within(dialog).getByLabelText('TP1 price');
    await user.clear(tp1Input);
    await user.type(tp1Input, '635,25');
    expect(saveBtn.disabled).toBe(false);

    await user.click(saveBtn);

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.command === 'setExits' &&
            JSON.stringify(c.input) ===
              JSON.stringify({
                id: 104,
                stop: 590.5,
                takeProfits: [
                  { price: 635.25, share: 50 },
                  { price: 650, share: 50 },
                ],
              }),
        ),
      ).toBe(true);
    });

    expect(await screen.findByText('Stop loss 590.50')).toBeTruthy();
  });

  it('sends limitClose with price and share, and closePosition for market close', async () => {
    const user = userEvent.setup();
    const { bridge, calls } = spyBridge(createMockBridge('full'));
    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    // Limit close on BNBUSDT (FUTURES)
    const bnbRow = (await screen.findByText('BNBUSDT')).closest('tr')!;
    await user.click(within(bnbRow).getByRole('button', { name: 'Close' }));

    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Limit price' }));

    const priceInput = within(dialog).getByLabelText('Limit price') as HTMLInputElement;
    expect(priceInput.value).toBe('618');

    await user.click(within(dialog).getByRole('button', { name: '+2%' }));
    expect(priceInput.value).toBe('630.36');

    await user.click(within(dialog).getByRole('button', { name: '50%' }));
    await user.click(within(dialog).getByRole('button', { name: 'Place limit order' }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.command === 'limitClose' &&
            JSON.stringify(c.input) === JSON.stringify({ id: 104, price: 630.36, share: 50 }),
        ),
      ).toBe(true);
    });

    // Market close on BTCUSDT
    const btcRow = (await screen.findByText('BTCUSDT')).closest('tr')!;
    await user.click(within(btcRow).getByRole('button', { name: 'Close' }));
    const closeDialog = await screen.findByRole('dialog');
    await user.click(within(closeDialog).getByRole('button', { name: 'Close at market price' }));

    await waitFor(() => {
      expect(
        calls.some((c) => c.command === 'closePosition' && (c.input as { id: number }).id === 101),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText('BTCUSDT')).toBeNull();
    });
  });

  it('disables Break-even without profit and calls moveStopToEntry when in profit', async () => {
    const user = userEvent.setup();
    const { bridge, calls } = spyBridge(createMockBridge('full'));
    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    // ETHUSDT (SHORT, entry 2500, current 2535.83 -> in loss)
    const ethRow = (await screen.findByText('ETHUSDT')).closest('tr')!;
    await user.click(within(ethRow).getByRole('button', { name: 'Manage' }));

    let dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('tab', { name: 'Break-even' }));
    expect(within(dialog).getByText('Not in enough profit yet')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Move stop to entry' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    // BTCUSDT (SPOT LONG, entry 62500, current 64625 -> in profit)
    const btcRow = (await screen.findByText('BTCUSDT')).closest('tr')!;
    await user.click(within(btcRow).getByRole('button', { name: 'Manage' }));

    dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('tab', { name: 'Break-even' }));
    const moveBtn = within(dialog).getByRole('button', { name: 'Move stop to entry' }) as HTMLButtonElement;
    expect(moveBtn.disabled).toBe(false);
    await user.click(moveBtn);

    await waitFor(() => {
      expect(
        calls.some((c) => c.command === 'moveStopToEntry' && (c.input as { id: number }).id === 101),
      ).toBe(true);
    });
  });

  it('does not reset dialog form inputs when the dashboard refreshes', async () => {
    const user = userEvent.setup();
    const base = createMockBridge('full');
    let dashboardFetches = 0;
    const bridge: Bridge = {
      onState: (listener) => base.onState(listener),
      async call<C extends Command>(command: C, input?: unknown): Promise<Result<Outputs[C]>> {
        const res = await base.call(command, input as never);
        if (command === 'getDashboard' && res.ok) {
          dashboardFetches += 1;
          const dash = res.data as Outputs['getDashboard'];
          if (dashboardFetches >= 2) {
            const bnb = dash.positions.find((p) => p.id === 104);
            if (bnb?.orders) {
              bnb.orders.currentPrice = 621.5;
            }
          }
        }
        return res;
      },
    };

    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    const bnbRow = (await screen.findByText('BNBUSDT')).closest('tr')!;
    await user.click(within(bnbRow).getByRole('button', { name: 'Manage' }));

    const dialog = await screen.findByRole('dialog');
    const stopInput = within(dialog).getByLabelText('Stop loss price') as HTMLInputElement;
    await user.clear(stopInput);
    await user.type(stopInput, '585');
    expect(stopInput.value).toBe('585');

    // Trigger a dashboard refresh while dialog stays open
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(dashboardFetches).toBeGreaterThanOrEqual(2);
    });

    // Live price updated in header, but typed input is preserved
    expect(within(dialog).getByText('621.50')).toBeTruthy();
    expect(stopInput.value).toBe('585');
  });

  it('cancels a limit close order from the Dashboard orders row', async () => {
    const user = userEvent.setup();
    const { bridge, calls } = spyBridge(createMockBridge('full'));
    render(<App bridge={bridge} />);
    await screen.findByRole('heading', { name: 'Dashboard' });

    const limitText = await screen.findByText('Limit close 625.00 × 0.1');
    const orderItem = limitText.closest('.position-order-item') as HTMLElement;
    await user.click(within(orderItem).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.command === 'cancelLimitClose' &&
            JSON.stringify(c.input) === JSON.stringify({ id: 104, orderId: '900104' }),
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText('Limit close 625.00 × 0.1')).toBeNull();
    });
  });

  it('computes SHORT direction distances, results, defaults, shares, and parsing accurately', () => {
    // SHORT profit when price < entry, loss when price > entry
    expect(priceDistancePct(95, 100, 'SHORT')).toBeCloseTo(5, 6);
    expect(priceDistancePct(104, 100, 'SHORT')).toBeCloseTo(-4, 6);
    expect(estimateResultUsdt(95, 100, 2, 'SHORT', 50)).toBeCloseTo(5, 6);
    expect(estimateResultUsdt(104, 100, 2, 'SHORT', 100)).toBeCloseTo(-8, 6);

    // SHORT TP suggestion moves downward (-2%) and quick offsets move downward
    expect(nextTpPrice([95], 98, 100, 'SHORT')).toBe(93.1);
    expect(nextTpPrice([], 98, 100, 'SHORT')).toBe(96.04);
    expect(applyQuickPriceOffset(100, 2, 'SHORT')).toBe(98);
    expect(applyQuickPriceOffset(100, 5, 'SHORT')).toBe(95);

    // Break-even for SHORT futures (entry * 0.9988) and SPOT (entry * 1.002)
    expect(breakEvenPrice(100, 'FUTURES', 'SHORT')).toBeCloseTo(99.88, 6);
    expect(breakEvenPrice(100, 'FUTURES', 'LONG')).toBeCloseTo(100.12, 6);
    expect(breakEvenPrice(100, 'SPOT', 'LONG')).toBeCloseTo(100.2, 6);
    expect(canMoveToBreakEven(99.5, 100, 'FUTURES', 'SHORT')).toBe(true);
    expect(canMoveToBreakEven(99.9, 100, 'FUTURES', 'SHORT')).toBe(false);

    // Shares normalization & even split always sum to 100
    expect(normalizeShares([33.333, 33.333, 33.333])).toEqual([33.33, 33.33, 33.34]);
    expect(evenShares(3)).toEqual([33.33, 33.33, 33.34]);
    expect(evenShares(4)).toEqual([25, 25, 25, 25]);

    // Defaults, decimal comma parsing, exact input formatting for cheap coins
    expect(defaultLimitClosePrice('SPOT', 100, 98)).toBe(101);
    expect(defaultLimitClosePrice('FUTURES', 100, 98)).toBe(100);
    expect(parseDecimalInput('95,25')).toBe(95.25);
    expect(parseDecimalInput('100.5')).toBe(100.5);
    expect(Number.isNaN(parseDecimalInput('1,200.50'))).toBe(true);
    expect(formatNumberForInput(0.00001234)).toBe('0.00001234');
  });
});
