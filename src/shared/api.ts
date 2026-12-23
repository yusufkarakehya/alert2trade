/** Contract between the window (UI) and the main process. The UI only knows this file. */
import { z } from 'zod';
import { LANGUAGES, type Language } from './languages.js';

const pct = (min: number, max: number) => z.number().min(min).max(max);
const usdt = z.number().min(5).max(1_000_000);

const guard = z.object({ count: z.number().int().min(1).max(20), withinMin: z.number().int().min(1).max(1440) }).nullable();

export const botFormSchema = z
  .object({
    name: z.string().trim().min(1).max(40),
    market: z.enum(['SPOT', 'FUTURES']),
    /** Position size in USDT (not margin). */
    sizeUsdt: usdt,
    leverage: z.number().int().min(1).max(20),
    marginMode: z.enum(['isolated', 'cross']),
    entry: z.discriminatedUnion('type', [
      z.object({ type: z.literal('market') }),
      z.object({ type: z.literal('limit'), offsetPct: pct(0, 20), cancelAfterMin: z.number().int().min(1).max(10_080) }),
      /** Several limit orders. `offsetPct`: how much better than the signal price. Shares must add up to 100. */
      z.object({
        type: z.literal('scaled'),
        tiers: z.array(z.object({ offsetPct: pct(0, 50), share: pct(1, 100) })).min(2).max(5),
        cancelAfterMin: z.number().int().min(1).max(10_080),
      }),
    ]),
    /** Shares must add up to 100. Empty: no take profit. */
    takeProfits: z.array(z.object({ pct: pct(0.1, 500), share: pct(1, 100) })).max(4),
    /** Mandatory: this is the loss limit of a single trade. */
    stopLossPct: pct(0.1, 50),
    breakEvenAfterFirstTp: z.boolean(),
    /** Futures only. */
    trailingStop: z.object({ activatePct: pct(0.1, 100), callbackPct: pct(0.1, 5) }).nullable(),
    addToPosition: z.object({ sizeUsdt: usdt, maxTimes: z.number().int().min(1).max(10) }).nullable(),
    maxOpenPositions: z.number().int().min(1).max(50),
    /** Futures only. null: no separate limit, 0: never open in this direction. */
    maxLongPositions: z.number().int().min(0).max(50).nullable().default(null),
    maxShortPositions: z.number().int().min(0).max(50).nullable().default(null),
    /** Closes the bot's positions when `count` USDT.D alerts arrive within `withinMin` minutes: rising closes longs, falling closes shorts. */
    usdtdGuard: z.object({ closeLongs: guard, closeShorts: guard }).default({ closeLongs: null, closeShorts: null }),
    /** Mandatory: no new trades today after losing this much. */
    maxDailyLossUsdt: z.number().min(1).max(1_000_000),
    closeAfterMin: z.number().int().min(1).max(43_200).nullable(),
  })
  .superRefine((b, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    const shares = b.takeProfits.reduce((s, t) => s + t.share, 0);
    if (b.takeProfits.length > 0 && Math.abs(shares - 100) > 0.01) issue('takeProfits', 'Take profit shares must add up to 100%.');
    if (b.breakEvenAfterFirstTp && b.takeProfits.length < 2) issue('breakEvenAfterFirstTp', 'Break-even needs at least two take profits.');
    if (b.market === 'SPOT' && b.trailingStop) issue('trailingStop', 'Trailing stop is available for futures only.');
    if (b.market === 'FUTURES') {
      if (b.takeProfits.some((t) => t.pct >= 100)) issue('takeProfits', 'Futures take profit and trailing activation must be below 100%.');
      if (b.trailingStop && b.trailingStop.activatePct >= 100) issue('trailingStop', 'Futures take profit and trailing activation must be below 100%.');
    }
    if (b.entry.type === 'scaled') {
      if (Math.abs(b.entry.tiers.reduce((s, t) => s + t.share, 0) - 100) > 0.01) issue('entry', 'Entry shares must add up to 100%.');
      // Each purchased portion must stay above Binance's 5 USDT minimum even at the stop price or it cannot be protected.
      const smallest = Math.min(...b.entry.tiers.map((t) => t.share));
      const need = Math.ceil((5.1 / (1 - b.stopLossPct / 100)) * 10) / 10;
      if ((b.sizeUsdt * smallest) / 100 < need) issue('entry', `Each part must be worth at least ${need} USDT. Use fewer or bigger parts.`);
    }
    if (b.market === 'SPOT' && b.usdtdGuard.closeShorts) issue('usdtdGuard', 'Short positions are available for futures only.');
    // Isolated margin is gone before a stop this far away can trigger.
    if (b.market === 'FUTURES' && b.stopLossPct * b.leverage >= 80)
      issue('stopLossPct', 'This stop is too far for the chosen leverage: the position could be liquidated first.');
  });
export type BotForm = z.infer<typeof botFormSchema>;

export const DEFAULT_BOT: BotForm = {
  name: 'My bot',
  market: 'SPOT',
  sizeUsdt: 50,
  leverage: 3,
  marginMode: 'isolated',
  entry: { type: 'market' },
  takeProfits: [{ pct: 3, share: 100 }],
  stopLossPct: 2,
  breakEvenAfterFirstTp: false,
  trailingStop: null,
  addToPosition: null,
  maxOpenPositions: 3,
  maxLongPositions: null,
  maxShortPositions: null,
  usdtdGuard: { closeLongs: null, closeShorts: null },
  maxDailyLossUsdt: 25,
  closeAfterMin: null,
};

const id = z.number().int().positive();
const mode = z.enum(['demo', 'live']);
const token = z.string().trim().min(10).max(300);
const none = z.undefined();
const market = z.enum(['SPOT', 'FUTURES']);
const symbol = z.string().regex(/^[A-Z0-9]{5,20}$/);
export const CANDLE_INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'] as const;
const price = z.number().positive().max(100_000_000);

/** Input of every command; the main process rejects anything else. */
export const inputs = {
  getState: none,
  acceptRisk: none,
  /** Returns the public key to paste into Binance. Calling again returns the same key until it is used. */
  createKeyPair: none,
  /** `secret` only for a classic HMAC key; without it the key pair created above is used. */
  connectBinance: z.object({ mode, apiKey: z.string().trim().min(16).max(200), secret: z.string().trim().min(16).max(200).optional(), confirmLive: z.boolean() }),
  removeBinance: none,
  getDashboard: none,
  /** Latest prices of the open positions; cheap enough to ask every few seconds. */
  getPrices: none,
  /** Oldest first; the last candle is still forming. */
  getCandles: z.object({ market, symbol, interval: z.enum(CANDLE_INTERVALS), limit: z.number().int().min(1).max(1000) }),
  /** Every open order of the account, also those not placed by the app. Expensive for Binance: only when the user asks. */
  getOpenOrders: none,
  /** Opens the symbol on TradingView in the browser. */
  openChart: z.object({ market, symbol }),
  /** Closes everything at the market price. */
  closePosition: z.object({ id }),
  /** Replaces the stop loss and all take profits of an open position. No take profits: only the stop stays. */
  setExits: z
    .object({ id, stop: price, takeProfits: z.array(z.object({ price, share: pct(1, 100) })).max(8) })
    .superRefine((v, ctx) => {
      const shares = v.takeProfits.reduce((s, t) => s + t.share, 0);
      if (v.takeProfits.length > 0 && Math.abs(shares - 100) > 0.01)
        ctx.addIssue({ code: 'custom', path: ['takeProfits'], message: 'Take profit shares must add up to 100%.' });
    }),
  /** Moves the stop to the entry price plus fees. */
  moveStopToEntry: z.object({ id }),
  /** Closes `share` percent at the given price or better. */
  limitClose: z.object({ id, price, share: pct(1, 100) }),
  cancelLimitClose: z.object({ id, orderId: z.string().regex(/^\d{1,20}$/) }),
  closeAll: none,
  setTradingStopped: z.object({ stopped: z.boolean() }),
  setFuturesEnabled: z.object({ enabled: z.boolean(), riskAccepted: z.boolean() }),
  setLaunchAtLogin: z.object({ enabled: z.boolean() }),
  /** Stops the computer from going to sleep on its own while the app is running. */
  setKeepAwake: z.object({ enabled: z.boolean() }),
  setLanguage: z.object({ language: z.enum(LANGUAGES.map((l) => l.code)) }),
  listBots: none,
  saveBot: z.object({ id: id.optional(), form: botFormSchema }),
  setBotActive: z.object({ id, active: z.boolean() }),
  deleteBot: z.object({ id }),
  /** Ready-to-paste TradingView alert messages. */
  getAlertTexts: z.object({ id }),
  /** New secret for the bot; old alerts stop working. */
  rotateBotSecret: z.object({ id }),
  connectTradingView: z.object({ token }),
  disconnectTradingView: none,
  /** Sends a harmless signal through the public address and checks that it arrives. */
  testTradingView: none,
  connectTelegram: z.object({ token }),
  disconnectTelegram: none,
  newTelegramCode: none,
  removeTelegramChat: z.object({ chatId: z.string().max(40) }),
  setTelegramDefaultBot: z.object({ botId: id.nullable() }),
  installUpdate: none,
  getHistory: none,
  getPositionEvents: z.object({ id }),
  openLink: z.object({ link: z.enum(['binanceDemoKeys', 'binanceKeys', 'ngrokToken', 'botFather', 'tradingViewAlerts', 'sleepSettings']) }),
} satisfies Record<string, z.ZodType>;

export type Command = keyof typeof inputs;

export type LinkState = 'off' | 'connecting' | 'ok' | 'error';

export type Platform = 'windows' | 'mac' | 'linux';

export interface AppState {
  version: string;
  riskAccepted: boolean;
  /** false: the operating system cannot protect keys, so none can be saved. */
  secureStorage: boolean;
  binance: null | {
    mode: 'demo' | 'live';
    kind: 'keypair' | 'hmac';
    keyEnding: string;
    spot: boolean;
    futures: boolean;
    status: LinkState;
    error?: string;
  };
  tradingView: { status: LinkState; url?: string; error?: string; lastSignalAt?: number };
  telegram: {
    status: LinkState;
    botName?: string;
    error?: string;
    /** One-time code the user sends to their bot. */
    pairingCode?: string;
    chats: { id: string; title: string; kind: 'private' | 'channel' }[];
    defaultBotId?: number;
  };
  tradingStopped: boolean;
  futuresEnabled: boolean;
  launchAtLogin: boolean;
  keepAwake: boolean;
  language: Language;
  platform: Platform;
  /** A newer version exists. */
  update: null | { version: string; downloading: boolean };
  /** Things the user must see until dismissed by the cause going away. Newest first. */
  alerts: { at: number; level: 'error' | 'warning'; text: string }[];
}

/** What waits on Binance for one open position. */
export interface PositionOrders {
  /** null: price not known right now. */
  currentPrice: number | null;
  /** Quantity that is still open. */
  remaining: number;
  /** null: no stop on Binance. */
  stop: number | null;
  /** `share`: percent of the remaining quantity. */
  takeProfits: { price: number; quantity: number; share: number }[];
  /** Futures only. */
  trailing: { activatePrice: number | null; callbackPct: number } | null;
  /** Futures only; on spot a limit close is one of the take profits. */
  limitCloses: { orderId: string; price: number; quantity: number }[];
  /** Entry orders that are not filled yet. */
  entries: { price: number; quantity: number }[];
  /** The bot may add to this position (or an entry order is still waiting); it then sets the stop and take profits again from its own settings. */
  botMayAdd: boolean;
}

export interface PositionView {
  id: number;
  botName: string;
  market: 'SPOT' | 'FUTURES';
  symbol: string;
  side: 'LONG' | 'SHORT';
  status: string;
  /** Entry order placed, nothing bought yet. */
  waitingEntry: boolean;
  quantity: number;
  entryPrice: number;
  closePrice: number;
  sizeUsdt: number;
  /** Closed positions: realized. Open positions: realized part so far. */
  realizedPnl: number;
  /** null: price not known right now. */
  unrealizedPnl: number | null;
  /** Protection according to the last check. */
  protection: 'ok' | 'missing' | 'waiting';
  /** Futures only; null: closed, nothing bought yet, or not known right now. */
  futures: { leverage: number; isolated: boolean; /** USDT set aside for the open quantity. */ margin: number; liquidationPrice: number | null } | null;
  /** null: closed, or the orders could not be read right now. While waiting for the entry only `entries` is filled. */
  orders: PositionOrders | null;
  closeReason: string | null;
  /** Made with an earlier Binance account (e.g. the demo one): not counted in the statistics. */
  otherAccount: boolean;
  openedAt: number;
  closedAt: number | null;
}

export interface Dashboard {
  balances: { market: 'SPOT' | 'FUTURES'; asset: string; total: number; available: number }[];
  balanceError?: string;
  todayPnl: number;
  positions: PositionView[];
}

export interface BotView {
  id: number;
  active: boolean;
  form: BotForm;
  openPositions: number;
}

export interface SignalView {
  id: number;
  at: number;
  botName: string | null;
  symbol: string;
  action: string;
  side: string;
  status: 'PROCESSING' | 'DONE' | 'REJECTED' | 'FAILED' | 'UNKNOWN';
  reason: string | null;
}

export interface Candle {
  /** Seconds since 1970. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface AccountOrder {
  id: string;
  market: 'SPOT' | 'FUTURES';
  symbol: string;
  side: 'BUY' | 'SELL';
  /** Binance's own name, like LIMIT or STOP_MARKET. */
  type: string;
  /** null: a market order after the trigger. */
  price: number | null;
  triggerPrice: number | null;
  quantity: number;
  filled: number;
  at: number;
  /** Placed by Alert2Trade. */
  own: boolean;
}

export interface Outputs {
  getState: AppState;
  acceptRisk: void;
  createKeyPair: { publicKey: string };
  connectBinance: void;
  removeBinance: void;
  getDashboard: Dashboard;
  /** Key: market:symbol, like FUTURES:BTCUSDT. */
  getPrices: Record<string, number>;
  getCandles: Candle[];
  getOpenOrders: AccountOrder[];
  openChart: void;
  closePosition: void;
  setExits: void;
  moveStopToEntry: void;
  limitClose: void;
  cancelLimitClose: void;
  closeAll: { closed: number; failed: { symbol: string; reason: string }[] };
  setTradingStopped: void;
  setFuturesEnabled: void;
  setLaunchAtLogin: void;
  setKeepAwake: void;
  setLanguage: void;
  listBots: BotView[];
  saveBot: { id: number };
  setBotActive: void;
  deleteBot: void;
  getAlertTexts: { buy: string; sell: string | null; close: string; /** USDT.D alerts; null: the bot does not use them. */ usdtdUp: string | null; usdtdDown: string | null };
  rotateBotSecret: void;
  connectTradingView: void;
  disconnectTradingView: void;
  testTradingView: { ms: number };
  connectTelegram: void;
  disconnectTelegram: void;
  newTelegramCode: void;
  removeTelegramChat: void;
  setTelegramDefaultBot: void;
  installUpdate: void;
  getHistory: { positions: PositionView[]; signals: SignalView[] };
  getPositionEvents: { at: number; type: string; price: number | null; quantity: number | null; message: string | null }[];
  openLink: void;
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: string };

/** What the preload script exposes as `window.alert2trade`. */
export interface Bridge {
  call<C extends Command>(command: C, input?: z.infer<(typeof inputs)[C]>): Promise<Result<Outputs[C]>>;
  /** Called whenever anything in AppState changes. Returns the unsubscribe function. */
  onState(listener: (state: AppState) => void): () => void;
}
