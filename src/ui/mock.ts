import { LANGUAGES, type Language } from '../shared/languages.js';
import {
  DEFAULT_BOT,
  type AppState,
  type BotView,
  type Bridge,
  type Command,
  type Dashboard,
  type Outputs,
  type PositionView,
  type Result,
  type SignalView,
} from '../shared/api.js';

export type MockMode = 'empty' | 'full' | 'errors';

const SAMPLE_PUBLIC_KEY =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAmockAlert2TradeDemoPublicKey1234567890=\n-----END PUBLIC KEY-----';

export function createMockBridgeFromLocation(): Bridge {
  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const raw = params?.get('mock');
  const mode: MockMode = raw === 'empty' || raw === 'full' || raw === 'errors' ? raw : 'full';
  return createMockBridge(mode);
}

export function createMockBridge(mode: MockMode = 'full'): Bridge {
  const now = Date.now();
  const listeners = new Set<(state: AppState) => void>();

  let nextBotId = 3;
  let nextLimitOrderId = 900200;
  let secretVersion = 1;
  let generatedKey = false;

  let state: AppState = makeInitialState(mode, now);
  let bots: BotView[] = makeInitialBots(mode);
  let positions: PositionView[] = makeInitialPositions(mode, now);
  const closedPositions: PositionView[] = makeClosedPositions(mode, now);
  const signals: SignalView[] = makeSignals(mode, now);

  const emit = () => {
    const snapshot = structuredClone(state);
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const ok = <T,>(data: T): Result<T> => ({ ok: true, data });
  const fail = (error: string): Result<never> => ({ ok: false, error });

  return {
    onState(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async call<C extends Command>(command: C, input?: unknown): Promise<Result<Outputs[C]>> {
      const arg = input as Record<string, unknown> | undefined;

      switch (command) {
        case 'getState':
          return ok(structuredClone(state)) as Result<Outputs[C]>;

        case 'acceptRisk':
          state = { ...state, riskAccepted: true };
          emit();
          return ok(undefined) as Result<Outputs[C]>;

        case 'createKeyPair':
          generatedKey = true;
          return ok({ publicKey: SAMPLE_PUBLIC_KEY }) as Result<Outputs[C]>;

        case 'connectBinance': {
          if (mode === 'errors') {
            return fail('Binance rejected this API key. Check that Reading, Spot, and Futures are enabled.');
          }
          const bMode = arg?.mode === 'live' ? 'live' : 'demo';
          const apiKey = String(arg?.apiKey ?? '');
          const secret = typeof arg?.secret === 'string' && arg.secret.length > 0 ? arg.secret : undefined;
          if (bMode === 'live' && arg?.confirmLive !== true) {
            return fail('Real account confirmation is required.');
          }
          if (!secret && !generatedKey) {
            generatedKey = true;
          }
          state = {
            ...state,
            binance: {
              mode: bMode,
              kind: secret ? 'hmac' : 'keypair',
              keyEnding: apiKey.slice(-4) || '9A2F',
              spot: true,
              futures: true,
              status: 'ok',
            },
          };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'removeBinance': {
          if (positions.length > 0) {
            return fail('Close all open positions before removing your Binance account.');
          }
          state = { ...state, binance: null };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'getDashboard': {
          const dashboard: Dashboard = {
            balances:
              state.binance === null
                ? []
                : [
                    { market: 'SPOT', asset: 'USDT', total: 1420.5, available: 1180.25 },
                    { market: 'FUTURES', asset: 'USDT', total: 850.0, available: 620.0 },
                    { market: 'SPOT', asset: 'BTC', total: 0.0042, available: 0.0042 },
                  ],
            balanceError: mode === 'errors' ? 'Could not refresh Binance balances: network timeout.' : undefined,
            todayPnl: mode === 'empty' ? 0 : mode === 'errors' ? -18.4 : -1.2,
            positions: structuredClone(positions),
          };
          return ok(dashboard) as Result<Outputs[C]>;
        }

        case 'getPrices':
          return ok(
            Object.fromEntries(
              positions.map((p) => [`${p.market}:${p.symbol}`, (p.orders?.currentPrice ?? (p.entryPrice || 100)) * (1 + (Math.random() - 0.5) / 1000)]),
            ),
          ) as Result<Outputs[C]>;

        case 'getCandles': {
          if (mode === 'errors') return fail('Binance does not know this symbol.');
          const step = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14_400, '1d': 86_400, '1w': 604_800 }[String(arg?.interval)] ?? 900;
          const count = Number(arg?.limit);
          const pos = positions.find((p) => p.symbol === arg?.symbol);
          const end = pos?.orders?.currentPrice ?? 100;
          const last = Math.floor(Date.now() / 1000 / step) * step;
          const wave = (i: number) => end * (1 + 0.02 * Math.sin(i / 9) + 0.008 * Math.sin(i / 2.3));
          return ok(
            Array.from({ length: count }, (_, k) => {
              const i = count - 1 - k;
              const [open, close] = [wave(i + 1), wave(i)];
              const [high, low] = [Math.max(open, close) * 1.003, Math.min(open, close) * 0.997];
              return { time: last - i * step, open, high, low, close, volume: 1000 + 400 * Math.abs(Math.sin(i)) };
            }),
          ) as Result<Outputs[C]>;
        }

        case 'getOpenOrders':
          if (mode === 'errors') return fail('Could not read open orders.');
          return ok(
            mode === 'empty'
              ? []
              : [
                  { id: '9001', market: 'FUTURES', symbol: 'SOLUSDT', side: 'SELL', type: 'STOP_MARKET', price: null, triggerPrice: 141.2, quantity: 3, filled: 0, at: Date.now() - 600_000, own: true },
                  { id: '9002', market: 'SPOT', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', price: 88_500, triggerPrice: null, quantity: 0.002, filled: 0.0005, at: Date.now() - 86_400_000, own: false },
                ],
          ) as Result<Outputs[C]>;

        case 'openChart':
          return ok(undefined) as Result<Outputs[C]>;

        case 'closePosition': {
          if (mode === 'errors') {
            return fail('Binance returned an error while closing this position. Please check Binance.');
          }
          const posId = Number(arg?.id);
          const idx = positions.findIndex((p) => p.id === posId);
          if (idx === -1) return fail('This position is no longer open.');
          const [removed] = positions.splice(idx, 1);
          closedPositions.unshift({
            ...removed,
            status: 'CLOSED',
            closePrice: removed.orders?.currentPrice ?? removed.entryPrice * 1.005,
            otherAccount: false,
            futures: null,
            closeReason: 'MANUAL_CLOSE',
            closedAt: Date.now(),
            unrealizedPnl: 0,
            orders: null,
          });
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'setExits': {
          if (mode === 'errors') {
            return fail('The orders were not changed: Binance rejected the request.');
          }
          const posId = Number(arg?.id);
          const pos = positions.find((p) => p.id === posId);
          if (!pos) return fail('This position is no longer open.');
          if (!pos.orders) return fail('Nothing has been bought for this position yet.');
          const stop = Number(arg?.stop);
          const rawTps = Array.isArray(arg?.takeProfits)
            ? (arg.takeProfits as { price: number; share: number }[])
            : [];
          pos.orders = {
            ...pos.orders,
            stop,
            takeProfits: rawTps.map((tp) => ({
              price: tp.price,
              share: tp.share,
              quantity: Number(((pos.orders!.remaining * tp.share) / 100).toFixed(6)),
            })),
          };
          pos.protection = 'ok';
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'moveStopToEntry': {
          if (mode === 'errors') {
            return fail('The orders were not changed: Binance rejected the request.');
          }
          const posId = Number(arg?.id);
          const pos = positions.find((p) => p.id === posId);
          if (!pos) return fail('This position is no longer open.');
          if (!pos.orders) return fail('Nothing has been bought for this position yet.');
          const target =
            pos.market === 'SPOT'
              ? pos.entryPrice * 1.002
              : pos.side === 'LONG'
                ? pos.entryPrice * 1.0012
                : pos.entryPrice * 0.9988;
          const cur = pos.orders.currentPrice;
          const enough = cur !== null && (pos.side === 'LONG' ? cur > target : cur < target);
          if (!enough) {
            return fail('The position is not in enough profit yet to move the stop to the entry price.');
          }
          const decimals = pos.entryPrice >= 1000 ? 2 : pos.entryPrice >= 1 ? 4 : 6;
          pos.orders = {
            ...pos.orders,
            stop: Number(target.toFixed(decimals)),
          };
          pos.protection = 'ok';
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'limitClose': {
          if (mode === 'errors') {
            return fail('The orders were not changed: Binance rejected the request.');
          }
          const posId = Number(arg?.id);
          const pos = positions.find((p) => p.id === posId);
          if (!pos) return fail('This position is no longer open.');
          if (!pos.orders) return fail('Nothing has been bought for this position yet.');
          const limitPrice = Number(arg?.price);
          const share = Number(arg?.share);
          const qty = Number(((pos.orders.remaining * share) / 100).toFixed(6));
          if (pos.market === 'SPOT') {
            if (pos.orders.currentPrice !== null && limitPrice <= pos.orders.currentPrice) {
              return fail(
                `The limit price must be above the current price (${pos.orders.currentPrice}). To sell now, use the market price.`,
              );
            }
            const nextTps =
              share >= 100
                ? [{ price: limitPrice, quantity: qty, share: 100 }]
                : [...pos.orders.takeProfits, { price: limitPrice, quantity: qty, share }];
            pos.orders = { ...pos.orders, takeProfits: nextTps };
          } else {
            pos.orders = {
              ...pos.orders,
              limitCloses: [
                ...pos.orders.limitCloses,
                { orderId: String(nextLimitOrderId++), price: limitPrice, quantity: qty },
              ],
            };
          }
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'cancelLimitClose': {
          if (mode === 'errors') {
            return fail('The orders were not changed: Binance rejected the cancel request.');
          }
          const posId = Number(arg?.id);
          const orderId = String(arg?.orderId ?? '');
          const pos = positions.find((p) => p.id === posId);
          if (!pos) return fail('This position is no longer open.');
          if (!pos.orders) return fail('This order is no longer open.');
          const exists = pos.orders.limitCloses.some((o) => o.orderId === orderId);
          if (!exists) return fail('This order is no longer open.');
          pos.orders = {
            ...pos.orders,
            limitCloses: pos.orders.limitCloses.filter((o) => o.orderId !== orderId),
          };
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'closeAll': {
          if (mode === 'errors') {
            const first = positions[0];
            if (first) positions = positions.slice(1);
            return ok({
              closed: first ? 1 : 0,
              failed: [{ symbol: positions[0]?.symbol ?? 'ETHUSDT', reason: 'Exchange timeout while closing order.' }],
            }) as Result<Outputs[C]>;
          }
          const count = positions.length;
          for (const p of positions) {
            closedPositions.unshift({
              ...p,
              status: 'CLOSED',
              closePrice: p.orders?.currentPrice ?? p.entryPrice,
              otherAccount: false,
              futures: null,
              closeReason: 'MANUAL_CLOSE',
              closedAt: Date.now(),
              unrealizedPnl: 0,
              orders: null,
            });
          }
          positions = [];
          return ok({ closed: count, failed: [] }) as Result<Outputs[C]>;
        }

        case 'setTradingStopped': {
          if (mode === 'errors') {
            return fail('Could not update trading state right now.');
          }
          state = { ...state, tradingStopped: Boolean(arg?.stopped) };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'setFuturesEnabled': {
          const enabled = Boolean(arg?.enabled);
          const riskAccepted = Boolean(arg?.riskAccepted);
          if (enabled && !riskAccepted) {
            return fail('You must accept the Futures risk warning first.');
          }
          state = { ...state, futuresEnabled: enabled };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'installUpdate':
          return ok(undefined) as Result<Outputs[C]>;
        case 'setKeepAwake':
          state = { ...state, keepAwake: Boolean(arg?.enabled) };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        case 'setLanguage':
          state = { ...state, language: arg?.language as Language };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        case 'setLaunchAtLogin': {
          state = { ...state, launchAtLogin: Boolean(arg?.enabled) };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'listBots':
          return ok(structuredClone(bots)) as Result<Outputs[C]>;

        case 'saveBot': {
          if (mode === 'errors') {
            return fail('Could not save bot settings to the database.');
          }
          const form = arg?.form as BotView['form'];
          if (form.market === 'FUTURES' && !state.futuresEnabled) {
            return fail('Enable Futures trading first.');
          }
          const existingId = typeof arg?.id === 'number' ? arg.id : undefined;
          if (existingId !== undefined) {
            bots = bots.map((b) => (b.id === existingId ? { ...b, form: structuredClone(form) } : b));
            return ok({ id: existingId }) as Result<Outputs[C]>;
          }
          const id = nextBotId++;
          bots = [...bots, { id, active: true, form: structuredClone(form), openPositions: 0 }];
          if (state.telegram.defaultBotId === undefined) {
            state = { ...state, telegram: { ...state.telegram, defaultBotId: id } };
            emit();
          }
          return ok({ id }) as Result<Outputs[C]>;
        }

        case 'setBotActive': {
          const id = Number(arg?.id);
          bots = bots.map((b) => (b.id === id ? { ...b, active: Boolean(arg?.active) } : b));
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'deleteBot': {
          const id = Number(arg?.id);
          const bot = bots.find((b) => b.id === id);
          if (bot && bot.openPositions > 0) {
            return fail('Close this bot’s open positions before deleting it.');
          }
          bots = bots.filter((b) => b.id !== id);
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'getAlertTexts': {
          const id = Number(arg?.id);
          const bot = bots.find((b) => b.id === id);
          const isFutures = bot?.form.market === 'FUTURES';
          const secret = `ap_sec_${id}_v${secretVersion}`;
          const buy = JSON.stringify({
            secret,
            bot: bot?.form.name ?? 'bot',
            action: 'open',
            side: 'buy',
            symbol: '{{ticker}}',
            time: '{{timenow}}',
          });
          const sell = isFutures
            ? JSON.stringify({
                secret,
                bot: bot?.form.name ?? 'bot',
                action: 'open',
                side: 'sell',
                symbol: '{{ticker}}',
                time: '{{timenow}}',
              })
            : null;
          const close = JSON.stringify({
            secret,
            bot: bot?.form.name ?? 'bot',
            action: 'close',
            symbol: '{{ticker}}',
            time: '{{timenow}}',
          });
          const guard = bot?.form.usdtdGuard;
          const message = (action: string) =>
            JSON.stringify({ secret, bot: bot?.form.name, action, symbol: 'USDT.D', time: '{{timenow}}' });
          return ok({
            buy, sell, close,
            usdtdUp: guard?.closeLongs ? message('usdtd_up') : null,
            usdtdDown: isFutures && guard?.closeShorts ? message('usdtd_down') : null,
          }) as Result<Outputs[C]>;
        }

        case 'rotateBotSecret': {
          secretVersion += 1;
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'connectTradingView': {
          if (mode === 'errors') {
            return fail('ngrok rejected this authtoken. Check that you copied the full token.');
          }
          state = {
            ...state,
            tradingView: {
              status: 'ok',
              url: 'https://alert2trade-demo.ngrok-free.app/signal',
              lastSignalAt: Date.now(),
            },
          };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'disconnectTradingView': {
          state = { ...state, tradingView: { status: 'off' } };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'testTradingView': {
          if (mode === 'errors') {
            return fail('Test signal did not arrive within 5 seconds. Check your internet connection.');
          }
          return ok({ ms: 84 }) as Result<Outputs[C]>;
        }

        case 'connectTelegram': {
          if (mode === 'errors') {
            return fail('Telegram rejected this bot token. Check the token from BotFather.');
          }
          state = {
            ...state,
            telegram: {
              status: 'ok',
              botName: '@my_alert2trade_bot',
              pairingCode: 'K7M4QX2P',
              chats: [{ id: '10001', title: 'My Phone', kind: 'private' }],
              defaultBotId: bots[0]?.id,
            },
          };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'disconnectTelegram': {
          state = { ...state, telegram: { status: 'off', chats: [] } };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'newTelegramCode': {
          const code = `A2T${Math.floor(1000 + Math.random() * 9000)}`;
          state = { ...state, telegram: { ...state.telegram, pairingCode: code } };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'removeTelegramChat': {
          const chatId = String(arg?.chatId ?? '');
          state = {
            ...state,
            telegram: {
              ...state.telegram,
              chats: state.telegram.chats.filter((c) => c.id !== chatId),
            },
          };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'setTelegramDefaultBot': {
          state = {
            ...state,
            telegram: { ...state.telegram, defaultBotId: arg?.botId === null ? undefined : Number(arg?.botId) },
          };
          emit();
          return ok(undefined) as Result<Outputs[C]>;
        }

        case 'getHistory':
          return ok({
            positions: structuredClone(closedPositions),
            signals: structuredClone(signals),
          }) as Result<Outputs[C]>;

        case 'getPositionEvents': {
          const id = Number(arg?.id);
          const base = now - 3_600_000;
          return ok([
            { at: base, type: 'SIGNAL_RECEIVED', price: null, quantity: null, message: `Signal accepted for trade #${id}.` },
            { at: base + 1200, type: 'ENTRY_FILLED', price: 62150.5, quantity: 0.0024, message: 'Entry order filled on Binance.' },
            { at: base + 2500, type: 'PROTECTION_PLACED', price: 60907.5, quantity: 0.0024, message: 'Stop-loss and take-profit orders placed.' },
            { at: base + 1_800_000, type: 'TP_FILLED', price: 64015.0, quantity: 0.0024, message: 'Take-profit target hit.' },
          ]) as Result<Outputs[C]>;
        }

        case 'openLink':
          return ok(undefined) as Result<Outputs[C]>;
      }
    },
  };
}

/** `?lang=tr` opens the mock in that language. */
function mockLanguage(): Language {
  const code = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('lang');
  return LANGUAGES.find((l) => l.code === code)?.code ?? 'en';
}

function makeInitialState(mode: MockMode, now: number): AppState {
  if (mode === 'empty') {
    return {
      version: '0.1.0',
      riskAccepted: false,
      secureStorage: true,
      binance: null,
      tradingView: { status: 'off' },
      telegram: { status: 'off', chats: [] },
      tradingStopped: false,
      futuresEnabled: false,
      launchAtLogin: false,
      keepAwake: true,
      language: mockLanguage(),
      platform: 'windows',
      update: null,
      alerts: [],
    };
  }

  if (mode === 'errors') {
    return {
      version: '0.1.0',
      riskAccepted: true,
      secureStorage: true,
      binance: {
        mode: 'live',
        kind: 'keypair',
        keyEnding: '7K2D',
        spot: true,
        futures: true,
        status: 'error',
        error: 'Binance connection lost. Retrying automatically.',
      },
      tradingView: {
        status: 'error',
        url: 'https://alert2trade-live.ngrok-free.app/signal',
        error: 'ngrok monthly request limit reached.',
      },
      telegram: {
        status: 'error',
        botName: '@alert2trade_bot',
        error: 'Telegram polling failed: network unreachable.',
        chats: [{ id: '10001', title: 'My Phone', kind: 'private' }],
        defaultBotId: 1,
      },
      tradingStopped: false,
      futuresEnabled: true,
      launchAtLogin: true,
      keepAwake: true,
      language: mockLanguage(),
      platform: 'mac',
      update: { version: '0.2.0', downloading: false },
      alerts: [
        { at: now - 60_000, level: 'error', text: 'ETHUSDT position has no stop-loss protection on Binance. Close or protect it immediately.' },
        { at: now - 180_000, level: 'warning', text: 'TradingView webhook tunnel is offline. New TradingView alerts will not arrive.' },
      ],
    };
  }

  return {
    version: '0.1.0',
    riskAccepted: true,
    secureStorage: true,
    binance: {
      mode: 'demo',
      kind: 'keypair',
      keyEnding: '4F8A',
      spot: true,
      futures: true,
      status: 'ok',
    },
    tradingView: {
      status: 'ok',
      url: 'https://alert2trade-demo.ngrok-free.app/signal',
      lastSignalAt: now - 900_000,
    },
    telegram: {
      status: 'ok',
      botName: '@alert2trade_demo_bot',
      pairingCode: 'R9T3WB6H',
      chats: [{ id: '10001', title: 'My Phone', kind: 'private' }],
      defaultBotId: 1,
    },
    tradingStopped: false,
    futuresEnabled: true,
    launchAtLogin: false,
      keepAwake: true,
      language: mockLanguage(),
      platform: 'windows',
    update: null,
    alerts: [],
  };
}

function makeInitialBots(mode: MockMode): BotView[] {
  if (mode === 'empty') return [];
  return [
    {
      id: 1,
      active: true,
      openPositions: 2,
      form: {
        ...DEFAULT_BOT,
        name: 'Spot Swing',
        market: 'SPOT',
        sizeUsdt: 100,
        stopLossPct: 2,
        takeProfits: [
          { pct: 2.5, share: 50 },
          { pct: 5, share: 50 },
        ],
        breakEvenAfterFirstTp: true,
        maxDailyLossUsdt: 40,
      },
    },
    {
      id: 2,
      active: true,
      openPositions: 1,
      form: {
        ...DEFAULT_BOT,
        name: 'Futures Momentum',
        entry: {
          type: 'scaled',
          tiers: [{ offsetPct: 0, share: 50 }, { offsetPct: 1, share: 50 }],
          cancelAfterMin: 60,
        },
        maxLongPositions: 2,
        maxShortPositions: 1,
        usdtdGuard: {
          closeLongs: { count: 2, withinMin: 15 },
          closeShorts: { count: 2, withinMin: 15 },
        },
        market: 'FUTURES',
        sizeUsdt: 150,
        leverage: 3,
        marginMode: 'isolated',
        stopLossPct: 1.5,
        takeProfits: [{ pct: 3, share: 100 }],
        maxDailyLossUsdt: 50,
      },
    },
  ];
}

function makeInitialPositions(mode: MockMode, now: number): PositionView[] {
  if (mode === 'empty') return [];
  const list: PositionView[] = [
    {
      id: 101,
      botName: 'Spot Swing',
      market: 'SPOT',
      symbol: 'BTCUSDT',
      side: 'LONG',
      status: 'OPEN',
      waitingEntry: false,
      quantity: 0.0016,
      entryPrice: 62500,
      closePrice: 0,
      sizeUsdt: 100,
      realizedPnl: 1.25,
      unrealizedPnl: 3.4,
      protection: 'ok',
      orders: {
        currentPrice: 64625,
        remaining: 0.0016,
        stop: 61250,
        takeProfits: [{ price: 66000, quantity: 0.0016, share: 100 }],
        trailing: null,
        limitCloses: [],
        entries: [],
        botMayAdd: false,
      },
      otherAccount: false,
      futures: null,
      closeReason: null,
      openedAt: now - 3_200_000,
      closedAt: null,
    },
    {
      id: 102,
      botName: 'Futures Momentum',
      market: 'FUTURES',
      symbol: 'ETHUSDT',
      side: 'SHORT',
      status: 'OPEN',
      waitingEntry: false,
      quantity: 0.06,
      entryPrice: 2500,
      closePrice: 0,
      sizeUsdt: 150,
      realizedPnl: 0,
      unrealizedPnl: -2.15,
      protection: 'missing',
      orders: {
        currentPrice: 2535.83,
        remaining: 0.06,
        stop: null,
        takeProfits: [{ price: 2425, quantity: 0.06, share: 100 }],
        trailing: null,
        limitCloses: [],
        entries: [],
        botMayAdd: false,
      },
      otherAccount: false,
      futures: { leverage: 3, isolated: true, margin: 50, liquidationPrice: 3300 },
      closeReason: null,
      openedAt: now - 1_500_000,
      closedAt: null,
    },
    {
      id: 104,
      botName: 'Futures Momentum',
      market: 'FUTURES',
      symbol: 'BNBUSDT',
      side: 'LONG',
      status: 'OPEN',
      waitingEntry: false,
      quantity: 0.4,
      entryPrice: 600,
      closePrice: 0,
      sizeUsdt: 240,
      realizedPnl: 0,
      unrealizedPnl: 7.2,
      protection: 'ok',
      orders: {
        currentPrice: 618,
        remaining: 0.4,
        stop: 588,
        takeProfits: [
          { price: 630, quantity: 0.2, share: 50 },
          { price: 650, quantity: 0.2, share: 50 },
        ],
        trailing: { activatePrice: 615, callbackPct: 1 },
        limitCloses: [{ orderId: '900104', price: 625, quantity: 0.1 }],
        entries: [],
        botMayAdd: true,
      },
      otherAccount: false,
      futures: { leverage: 3, isolated: true, margin: 80, liquidationPrice: 405 },
      closeReason: null,
      openedAt: now - 900_000,
      closedAt: null,
    },
    {
      id: 103,
      botName: 'Spot Swing',
      market: 'SPOT',
      symbol: 'SOLUSDT',
      side: 'LONG',
      status: 'WAITING_ENTRY',
      waitingEntry: true,
      quantity: 0.65,
      entryPrice: 152.4,
      closePrice: 0,
      sizeUsdt: 100,
      realizedPnl: 0,
      unrealizedPnl: null,
      protection: 'waiting',
      orders: null,
      otherAccount: false,
      futures: null,
      closeReason: null,
      openedAt: now - 420_000,
      closedAt: null,
    },
    {
      id: 105,
      botName: 'Futures Momentum',
      market: 'FUTURES',
      symbol: 'AVAXUSDT',
      side: 'LONG',
      status: 'WAITING_ENTRY',
      waitingEntry: true,
      quantity: 0,
      entryPrice: 0,
      closePrice: 0,
      sizeUsdt: 150,
      realizedPnl: 0,
      unrealizedPnl: null,
      protection: 'waiting',
      orders: {
        currentPrice: 36.2,
        remaining: 0,
        stop: null,
        takeProfits: [],
        trailing: null,
        limitCloses: [],
        entries: [
          { price: 35.5, quantity: 2.1 },
          { price: 34.0, quantity: 2.2 },
        ],
        botMayAdd: true,
      },
      otherAccount: false,
      futures: null,
      closeReason: null,
      openedAt: now - 300_000,
      closedAt: null,
    },
  ];
  return mode === 'errors' ? list.slice(0, 2) : list;
}

function makeClosedPositions(mode: MockMode, now: number): PositionView[] {
  if (mode === 'empty') return [];
  const H = 3_600_000;
  const D = 86_400_000;
  const item = (
    id: number,
    botName: string,
    market: 'SPOT' | 'FUTURES',
    symbol: string,
    side: 'LONG' | 'SHORT',
    quantity: number,
    entryPrice: number,
    closePrice: number,
    sizeUsdt: number,
    realizedPnl: number,
    closeReason: string,
    openedAgo: number,
    closedAgo: number,
  ): PositionView => ({
    id,
    botName,
    market,
    symbol,
    side,
    status: 'CLOSED',
    waitingEntry: false,
    quantity,
    entryPrice,
    closePrice,
    sizeUsdt,
    realizedPnl,
    unrealizedPnl: 0,
    protection: 'ok',
    orders: null,
    otherAccount: false,
    futures: null,
    closeReason,
    openedAt: now - openedAgo,
    closedAt: now - closedAgo,
  });

  return [
    item(91, 'Futures Momentum', 'FUTURES', 'SOLUSDT', 'LONG', 1.2, 150, 155.33, 180, 6.4, 'TAKE_PROFIT', 5 * H, 2 * H),
    item(92, 'Spot Swing', 'SPOT', 'ETHUSDT', 'LONG', 0.04, 2480, 2601.25, 99.2, 4.85, 'TAKE_PROFIT', 10 * H, 6 * H),
    item(93, 'Futures Momentum', 'FUTURES', 'BNBUSDT', 'SHORT', 0.25, 580, 591.6, 145, -2.9, 'STOP_LOSS', 18 * H, 14 * H),
    item(94, 'Spot Swing', 'SPOT', 'BTCUSDT', 'LONG', 0.002, 61200, 64800, 122.4, 7.2, 'TAKE_PROFIT', 2 * D + 4 * H, 2 * D),
    item(95, 'Futures Momentum', 'FUTURES', 'AVAXUSDT', 'SHORT', 5, 31.2, 30.18, 156, 5.1, 'TRAILING_STOP', 3 * D + 6 * H, 3 * D),
    item(96, 'Spot Swing', 'SPOT', 'XRPUSDT', 'LONG', 180, 0.56, 0.548, 100.8, -2.15, 'STOP_LOSS', 5 * D + 3 * H, 5 * D),
    item(97, 'Futures Momentum', 'FUTURES', 'LINKUSDT', 'LONG', 10, 14.5, 14.5, 145, 0, 'BREAKEVEN', 6 * D + 5 * H, 6 * D),
    item(98, 'Spot Swing', 'SPOT', 'ADAUSDT', 'LONG', 220, 0.45, 0.4589, 99, 1.95, 'MANUAL_CLOSE', 9 * D + 4 * H, 9 * D),
    item(99, 'Futures Momentum', 'FUTURES', 'DOGEUSDT', 'SHORT', 1000, 0.148, 0.1437, 148, 4.3, 'TAKE_PROFIT', 12 * D + 6 * H, 12 * D),
    item(100, 'Spot Swing', 'SPOT', 'ARBUSDT', 'LONG', 100, 0.96, 0.944, 96, -1.6, 'WEBHOOK_CLOSE', 16 * D + 2 * H, 16 * D),
    item(89, 'Futures Momentum', 'FUTURES', 'NEARUSDT', 'LONG', 30, 5.1, 4.985, 153, -3.45, 'STOP_LOSS', 20 * D + 5 * H, 20 * D),
    item(88, 'Spot Swing', 'SPOT', 'SUIUSDT', 'LONG', 80, 1.25, 1.32, 100, 5.6, 'TAKE_PROFIT', 25 * D + 4 * H, 25 * D),
    item(87, 'Futures Momentum', 'FUTURES', 'OPUSDT', 'SHORT', 70, 2.15, 2.13, 150.5, 1.4, 'TIMEOUT_CLOSE', 32 * D + 8 * H, 32 * D),
    item(86, 'Spot Swing', 'SPOT', 'BTCUSDT', 'LONG', 0.0016, 62000, 60250, 99.2, -2.8, 'STOP_LOSS', 35 * D + 3 * H, 35 * D),
    item(85, 'Futures Momentum', 'FUTURES', 'INJUSDT', 'LONG', 6, 25.0, 26.375, 150, 8.25, 'TAKE_PROFIT', 39 * D + 6 * H, 39 * D),
  ];
}

function makeSignals(mode: MockMode, now: number): SignalView[] {
  if (mode === 'empty') return [];
  const H = 3_600_000;
  return [
    {
      id: 501,
      at: now - 900_000,
      botName: 'Spot Swing',
      symbol: 'BTCUSDT',
      action: 'open',
      side: 'BUY',
      status: 'DONE',
      reason: null,
    },
    {
      id: 502,
      at: now - 1_400_000,
      botName: 'Spot Swing',
      symbol: 'ETHUSDT',
      action: 'open',
      side: 'SELL',
      status: 'REJECTED',
      reason: 'Spot bot cannot open with SELL; use close to sell.',
    },
    {
      id: 503,
      at: now - 2_700_000,
      botName: 'Futures Momentum',
      symbol: 'USDT.D',
      action: 'usdtd_up',
      side: '',
      status: 'DONE',
      reason: 'Counted: 1 of 2 USDT.D alerts.',
    },
    {
      id: 504,
      at: now - 2 * H,
      botName: 'Futures Momentum',
      symbol: 'BNBUSDT',
      action: 'open',
      side: 'SELL',
      status: 'DONE',
      reason: null,
    },
    {
      id: 505,
      at: now - 4 * H,
      botName: 'Futures Momentum',
      symbol: 'USDT.D',
      action: 'usdtd_down',
      side: '',
      status: 'DONE',
      reason: 'USDT.D protection closed 1 positions.',
    },
    {
      id: 506,
      at: now - 7 * H,
      botName: null,
      symbol: 'SOLUSDT',
      action: 'open',
      side: 'BUY',
      status: 'REJECTED',
      reason: 'Signal arrived too late and was skipped (75s old).',
    },
    {
      id: 507,
      at: now - 15 * H,
      botName: 'Spot Swing',
      symbol: 'AVAXUSDT',
      action: 'close',
      side: '',
      status: 'DONE',
      reason: null,
    },
    {
      id: 508,
      at: now - 28 * H,
      botName: 'Futures Momentum',
      symbol: 'XRPUSDT',
      action: 'open',
      side: 'BUY',
      status: 'FAILED',
      reason: 'Insufficient margin on Binance Futures.',
    },
  ];
}
