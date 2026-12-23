/** UI commands. Independent of Electron. `ServiceDeps` supplies external dependencies. */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import type { z } from 'zod';
import type { Core } from '../core/app.js';
import { BinanceError, reasonOf } from '../core/binance/client.js';
import { deleteKey, listActiveKeys, switchToKey, type ApiKeyPublicRow, type SecretBox } from '../core/db/repos/apiKeys.js';
import { createBot, deleteBot, findBots, rotateToken, updateBot, type BotRow } from '../core/db/repos/bots.js';
import { listEvents, type EventRow } from '../core/db/repos/events.js';
import { findPositions, listPositions, localDayStart, sumAccountPnlSince, type PositionRow } from '../core/db/repos/positions.js';
import { getSettings, setSetting } from '../core/db/repos/settings.js';
import { listSignals, unknownSignals } from '../core/db/repos/signals.js';
import { AppError } from '../core/errors.js';
import type { Notifier } from '../core/notify/notifier.js';
import { getBalance } from '../core/trading/account.js';
import { withKeysLock } from '../core/trading/lock.js';
import { taggedPositionId } from '../core/trading/ownOrders.js';
import { cancelLimitClose, limitClose, moveStopToEntry, readExits, setExits } from '../core/trading/manage.js';
import type { ApiCreds, Market } from '../core/trading/types.js';
import { closePosition } from '../core/trading/userActions.js';
import {
  inputs,
  type AccountOrder,
  type AppState,
  type BotForm,
  type Command,
  type Dashboard,
  type LinkState,
  type Outputs,
  type Platform,
  type PositionOrders,
  type PositionView,
  type Result,
} from '../shared/api.js';
import type { Language } from '../shared/languages.js';
import { localize } from '../shared/messages/index.js';
import { toConfig, toForm } from './botConfig.js';
import type { SignalServer } from './signalServer.js';
import type { Store } from './store.js';
import type { Telegram, TelegramSignal } from './telegram.js';
import type { Updates } from './updates.js';
import type { Tunnel } from './tunnel.js';

export const USER = 'local';
const DAY_MS = 86_400_000;
const BALANCE_CACHE_MS = 15_000;
const PRICE_CACHE_MS = 5_000;
const ORDERS_CACHE_MS = 8_000;
const LIVE_PRICE_MS = 2_000;
/** Above this coin count, fetch the entire list in one request instead of querying each coin. */
const MAX_SINGLE_PRICES = 5;

export const LINKS: Record<Exclude<z.infer<(typeof inputs)['openLink']>['link'], 'sleepSettings'>, string> = {
  binanceDemoKeys: 'https://demo.binance.com/en/my/settings/api-management',
  binanceKeys: 'https://www.binance.com/en/my/settings/api-management',
  ngrokToken: 'https://dashboard.ngrok.com/get-started/your-authtoken',
  botFather: 'https://t.me/BotFather',
  tradingViewAlerts: 'https://www.tradingview.com/chart/',
};

/** System sleep settings page. Omitted on Linux because it varies by desktop. */
const SLEEP_SETTINGS: Partial<Record<Platform, string>> = {
  windows: 'ms-settings:powersleep',
  mac: 'x-apple.systempreferences:com.apple.Battery-Settings.extension',
};

export const DOWNLOAD_PAGE = 'https://github.com/yusufkarakehya/alert2trade/releases/latest';

export interface ServiceDeps {
  core: Core;
  box: SecretBox;
  store: Store;
  version: string;
  platform: Platform;
  fetch: typeof fetch;
  tunnel: Tunnel;
  telegram: Telegram;
  server: SignalServer;
  /** Can the OS protect secrets? */
  secureStorage(): boolean;
  /** Verifies that the encryption key was written to disk and throws on failure. */
  confirmStorage(): Promise<void>;
  openExternal(url: string): Promise<void>;
  launchAtLogin: { get(): boolean; set(on: boolean): void };
  updates: Pick<Updates, 'status' | 'install'>;
  onState(state: AppState): void;
  /** OS notification. */
  notify(title: string, body: string): void;
}

const fail = (message: string): never => {
  throw new AppError('USER', message);
};
const text = (err: unknown): string => {
  if (!(err instanceof BinanceError)) return err instanceof Error ? err.message : String(err);
  if ([-2014, -2015, -1022].includes(err.code ?? 0)) return 'Binance does not recognise this key. Check that you copied it fully and chose the right account type.';
  return reasonOf(err);
};

/**
 * A protection error persists until that protection is restored. One spot level is insufficient.
 * Only PROTECTION_SET recorded after counting exchange orders clears the error.
 */
export function protectionOf(pos: PositionRow, events: EventRow[]): PositionView['protection'] {
  if (!(pos.total_quantity > 0)) return 'waiting';
  const last = (...types: string[]) => events.findLastIndex((e) => types.includes(e.event_type));
  if (last('PROTECTION_SET', 'OCO_PLACED', 'SL_PLACED') < 0) return 'missing';
  if (pos.market_type !== 'FUTURES') return last('PROTECTION_FAILED') > last('PROTECTION_SET') ? 'missing' : 'ok';
  for (const what of ['SL', 'SLX', 'TP']) {
    // The user removed the take-profit orders manually.
    if (what === 'TP' && (pos.config_snapshot as any)?.tp?.enabled === false) continue;
    const failed = events.findLastIndex((e) => e.event_type === 'PROTECTION_FAILED' && e.message?.startsWith(`[FUTURES] ${what}:`));
    if (failed > last(`${what}_PLACED`, ...(what === 'SL' ? ['BREAKEVEN_TRIGGERED'] : []))) return 'missing';
  }
  return 'ok';
}

export function createService(deps: ServiceDeps) {
  const { core, store, box } = deps;
  const { db } = core;
  let badSignal: { at: number; text: string } | null = null;
  let lastSignalAt: number | undefined;
  let balance: { at: number; keyId: number; value: Pick<Dashboard, 'balances' | 'balanceError'> } | null = null;
  const prices = new Map<string, { at: number; price: number | null }>();
  let risk: { at: number; keyId: number; rows: any[] } | null = null;
  const waitingOrders = new Map<number, { at: number; events: number; value: Omit<PositionOrders, 'currentPrice'> | null }>();

  let language: Language = 'en';
  const say = (message: string) => localize(language, message);

  const activeKey = async (): Promise<ApiKeyPublicRow | null> => (await listActiveKeys(db)).at(-1) ?? null;
  const openPositions = () => findPositions(db, { status: 'OPEN' });
  const requireKey = async (): Promise<ApiKeyPublicRow> => (await activeKey()) ?? fail('Connect your Binance account first.');
  const requireBot = async (id: number): Promise<BotRow> => (await findBots(db, { id }))[0] ?? fail('This bot no longer exists.');

  function binanceStatus(key: ApiKeyPublicRow): { status: LinkState; error?: string } {
    const mine = core.streams.status().activeStreams.filter((s) => s.accountId === key.id);
    if (mine.length > 0 && mine.every((s) => s.connected)) return { status: 'ok' };
    if (mine.some((s) => s.reconnectAttempts >= 3)) return { status: 'error', error: 'Connection to Binance is down. Trying again.' };
    return { status: 'connecting' };
  }

  async function state(): Promise<AppState> {
    language = (await store.get('language')) ?? 'en';
    const key = await activeKey();
    const settings = await getSettings(db);
    const tunnel = deps.tunnel.status();
    const alerts: AppState['alerts'] = [];
    for (const p of await openPositions()) {
      const events = await listEvents(db, p.id);
      if (protectionOf(p, events) !== 'missing') continue;
      const why = events.findLast((e) => e.event_type === 'PROTECTION_FAILED');
      alerts.push({
        at: (why?.created_at ?? p.opened_at).getTime(),
        level: 'error',
        text: `${p.symbol} is not fully protected${why?.message ? `: ${why.message}` : '.'} Check it on Binance.`,
      });
    }
    for (const s of await unknownSignals(db, new Date(Date.now() - DAY_MS))) {
      alerts.push({ at: s.created_at.getTime(), level: 'error', text: `${s.symbol} ${s.action}: result unknown. Check your orders on Binance.` });
    }
    if (badSignal && Date.now() - badSignal.at < DAY_MS) alerts.push({ at: badSignal.at, level: 'warning', text: badSignal.text });
    const tg = deps.telegram.status();
    const translated = <T extends { error?: string }>(s: T): T => (s.error ? { ...s, error: say(s.error) } : s);
    return {
      version: deps.version,
      riskAccepted: (await store.get('riskAcceptedAt')) !== undefined,
      secureStorage: deps.secureStorage(),
      binance: key && {
        mode: key.is_testnet ? 'demo' : 'live',
        kind: (await store.get('accountKind')) ?? 'keypair',
        keyEnding: key.api_key.slice(-4),
        spot: key.can_trade_spot,
        futures: key.can_trade_futures,
        ...translated(binanceStatus(key)),
      },
      tradingView: { ...translated(tunnel), ...(lastSignalAt ? { lastSignalAt } : {}) },
      telegram: {
        ...translated(tg),
        chats: (await store.get('telegramChats')) ?? [],
        defaultBotId: await store.get('telegramDefaultBot'),
      },
      tradingStopped: settings.tradingStopped,
      futuresEnabled: settings.futuresEnabled,
      launchAtLogin: deps.launchAtLogin.get(),
      keepAwake: (await store.get('keepAwake')) ?? true,
      language,
      platform: deps.platform,
      update: deps.updates.status(),
      alerts: alerts.sort((a, b) => b.at - a.at).map((a) => ({ ...a, text: say(a.text) })),
    };
  }

  let last = '';
  let pushing: Promise<void> = Promise.resolve();
  /** Sends state changes to the UI. */
  function push(): Promise<void> {
    pushing = pushing
      .then(async () => {
        const s = await state();
        const json = JSON.stringify(s);
        if (json === last) return;
        last = json;
        deps.onState(s);
      })
      .catch(() => {});
    return pushing;
  }

  // ---------------------------------------------------------------- Binance

  async function pendingKey(): Promise<string> {
    const saved = await store.getSecret('pendingPrivateKey');
    if (saved) return saved;
    if (!deps.secureStorage()) fail('This computer cannot store keys safely, so no key was created.');
    const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    await store.setSecret('pendingPrivateKey', pem);
    await deps.confirmStorage();
    return pem;
  }

  /** Tests the key on Binance and returns the markets it can trade on. */
  async function checkKey(creds: ApiCreds): Promise<{ spot: boolean; futures: boolean; uid: string | null }> {
    const call = (market: Market, path: string) => core.binance.signed(creds, market, 'GET', path);
    if (!creds.isTestnet) {
      let r: any;
      try {
        r = await call('SPOT', '/sapi/v1/account/apiRestrictions');
      } catch (err) {
        return fail(`Binance did not accept this key: ${text(err)}`);
      }
      if (r?.enableWithdrawals !== false) fail('This key can withdraw money. Turn off withdrawals for it on Binance, then try again.');
      const result = { spot: r.enableSpotAndMarginTrading === true, futures: r.enableFutures === true };
      if (!result.spot && !result.futures) fail('This key cannot trade. Turn on spot or futures trading for it on Binance, then try again.');
      if (r.uid != null) return { ...result, uid: String(r.uid) };
      const account = await call('SPOT', '/api/v3/account').catch((err) => {
        if (result.spot) throw err;
        return null;
      });
      return { ...result, uid: account?.uid == null ? null : String(account.uid) };
    }
    const tries = await Promise.allSettled([call('SPOT', '/api/v3/account'), call('FUTURES', '/fapi/v2/account')]);
    const [spot, futures] = tries.map((t) => t.status === 'fulfilled' && t.value?.canTrade !== false);
    if (!spot && !futures) {
      const bad = tries.find((t) => t.status === 'rejected');
      fail(bad ? `Binance did not accept this key: ${text(bad.reason)}` : 'This key cannot trade.');
    }
    const uid = tries.map((t) => t.status === 'fulfilled' ? t.value?.uid : null).find((id) => id != null);
    return { spot, futures, uid: uid == null ? null : String(uid) };
  }

  async function connectBinance(i: { mode: 'demo' | 'live'; apiKey: string; secret?: string; confirmLive: boolean }): Promise<void> {
    if (i.mode === 'live' && !i.confirmLive) fail('Confirm that you want to trade with real money.');
    if (!deps.secureStorage()) fail('This computer cannot store keys safely, so the key was not saved.');
    if ((await store.get('riskAcceptedAt')) === undefined) fail('Accept the risk notice first.');
    const secret = i.secret ?? (await store.getSecret('pendingPrivateKey')) ?? fail('Create a key first.');
    const isTestnet = i.mode === 'demo';
    const can = await checkKey({ id: 0, apiKey: i.apiKey, apiSecret: secret, isTestnet });

    // Take all locks so active signals finish and new ones wait and see the account change.
    await withKeysLock('', async () => {
      if ((await openPositions()).length > 0) fail('Close the open positions first, then change the account.');
      const sealed = box.seal(secret);
      await deps.confirmStorage();
      switchToKey(core.raw, USER, i.mode, can.uid, i.apiKey, sealed, can.spot, can.futures);
    });
    if (!can.futures) await setSetting(db, 'futuresEnabled', false);
    await store.set('accountKind', i.secret ? 'hmac' : 'keypair');
    await store.deleteSecret('pendingPrivateKey');
    core.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    balance = null;
    prices.clear();
    await core.streams.syncKeys();
  }

  /** Keep the key row because bots reference it, but delete the secret. */
  async function removeBinance(): Promise<void> {
    await withKeysLock('', async () => {
      const key = await requireKey();
      if ((await openPositions()).length > 0) fail('Close the open positions first, then remove the account.');
      await deleteKey(db, USER, key.id);
      core.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    });
    balance = null;
    await core.streams.syncKeys();
  }

  // ---------------------------------------------------------------- Positions

  async function priceOf(market: Market, symbol: string, testnet: boolean, maxAge = PRICE_CACHE_MS): Promise<number | null> {
    const id = `${market}:${symbol}`;
    const hit = prices.get(id);
    if (hit && Date.now() - hit.at < maxAge) return hit.price;
    const price = await core.binance.getCurrentPrice(market, symbol, testnet).catch(() => null);
    prices.set(id, { at: Date.now(), price });
    return price;
  }

  /** Latest prices for open positions. The UI polls every few seconds. */
  async function livePrices(): Promise<Record<string, number>> {
    const key = await activeKey();
    const out: Record<string, number> = {};
    if (!key) return out;
    const open = await openPositions();
    await Promise.all(
      (['SPOT', 'FUTURES'] as const).map(async (market) => {
        const symbols = [...new Set(open.filter((p) => (p.market_type === 'FUTURES') === (market === 'FUTURES')).map((p) => p.symbol))];
        const old = symbols.filter((s) => !(Date.now() - (prices.get(`${market}:${s}`)?.at ?? 0) < LIVE_PRICE_MS));
        if (old.length > MAX_SINGLE_PRICES) {
          const path = market === 'FUTURES' ? '/fapi/v1/ticker/price' : '/api/v3/ticker/price';
          const list = await core.binance.publicGet(market, path, {}, { testnet: key.is_testnet }).catch(() => null);
          for (const t of Array.isArray(list) ? list : [])
            if (old.includes(t.symbol)) prices.set(`${market}:${t.symbol}`, { at: Date.now(), price: Number(t.price) || null });
        } else {
          await Promise.all(old.map((s) => priceOf(market, s, key.is_testnet, LIVE_PRICE_MS)));
        }
        for (const s of symbols) {
          const hit = prices.get(`${market}:${s}`);
          // Never show stale prices as live after a disconnect.
          if (hit?.price && Date.now() - hit.at < PRICE_CACHE_MS) out[`${market}:${s}`] = hit.price;
        }
      }),
    );
    return out;
  }

  /** Futures leverage and liquidation details. Empty if unavailable. */
  async function riskRows(key: ApiKeyPublicRow): Promise<any[]> {
    if (risk && risk.keyId === key.id && Date.now() - risk.at < ORDERS_CACHE_MS) return risk.rows;
    const rows = await core.deps.common
      .getCreds(key.id)
      .then((creds) => (creds ? core.binance.signed(creds, 'FUTURES', 'GET', '/fapi/v2/positionRisk') : []))
      .catch(() => []);
    risk = { at: Date.now(), keyId: key.id, rows: Array.isArray(rows) ? rows : [] };
    return risk.rows;
  }

  async function candles(i: z.infer<(typeof inputs)['getCandles']>): Promise<Outputs['getCandles']> {
    const testnet = (await activeKey())?.is_testnet ?? false;
    const { market, ...params } = i;
    const rows = await core.binance
      .publicGet(market, market === 'FUTURES' ? '/fapi/v1/klines' : '/api/v3/klines', params, { testnet })
      .catch((err) => (err instanceof BinanceError && err.code === -1121 ? fail('Binance does not know this symbol.') : Promise.reject(err)));
    return (Array.isArray(rows) ? rows : []).map((r: any[]) => ({
      time: Math.floor(Number(r[0]) / 1000), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]),
    }));
  }

  async function accountOrders(): Promise<AccountOrder[]> {
    const key = await requireKey();
    const creds = (await core.deps.common.getCreds(key.id)) ?? fail('Connect your Binance account first.');
    const read = async (market: Market, path: string): Promise<AccountOrder[]> => {
      const res = await core.binance.signed(creds, market, 'GET', path);
      const rows = Array.isArray(res) ? res : res?.orders;
      if (!Array.isArray(rows)) return fail('Could not read open orders.');
      return rows.map((o: any) => ({
        id: String(o.orderId ?? o.algoId),
        market,
        symbol: String(o.symbol),
        side: o.side === 'SELL' ? 'SELL' : 'BUY',
        type: String(o.type ?? o.orderType),
        price: Number(o.price) || null,
        triggerPrice: Number(o.triggerPrice ?? o.stopPrice) || null,
        quantity: Number(o.origQty ?? o.quantity) || 0,
        filled: Number(o.executedQty) || 0,
        at: Number(o.time ?? o.createTime ?? o.updateTime) || 0,
        own: taggedPositionId({ clientOrderId: o.clientOrderId ?? o.clientAlgoId }) !== null,
      }));
    };
    const lists = await Promise.all([
      ...(key.can_trade_spot ? [read('SPOT', '/api/v3/openOrders')] : []),
      ...(key.can_trade_futures ? [read('FUTURES', '/fapi/v1/openOrders'), read('FUTURES', '/fapi/v1/openAlgoOrders')] : []),
    ]);
    return lists.flat().sort((a, b) => b.at - a.at);
  }

  /** Pending orders. Return null on read failure so the UI reports it. */
  async function ordersOf(p: PositionRow, events: number, currentPrice: number | null): Promise<PositionOrders | null> {
    let hit = waitingOrders.get(p.id);
    // A new event (fill or cancellation) changed the orders.
    if (!hit || hit.events !== events || Date.now() - hit.at >= ORDERS_CACHE_MS) {
      const value = await readExits(core.deps, p).catch((err) => {
        core.deps.log?.warn({ err, positionId: p.id }, '[Dashboard] Could not read waiting orders');
        return null;
      });
      hit = { at: Date.now(), events, value };
      waitingOrders.set(p.id, hit);
    }
    return hit.value && { ...hit.value, currentPrice };
  }

  async function view(p: PositionRow, names: Map<number, string>, testnet: boolean | null, risks: any[] = [], keyId: number | null = null): Promise<PositionView> {
    const long = p.position_side === 'BOTH' ? p.side === 'BUY' : p.position_side === 'LONG';
    const market: Market = p.market_type === 'FUTURES' ? 'FUTURES' : 'SPOT';
    const open = p.status === 'OPEN';
    // Closed positions have no protection. Skip reading events to load history quickly.
    const events = open ? await listEvents(db, p.id) : [];
    let futures: PositionView['futures'] = null;
    let unrealized: number | null = null;
    let orders: PositionOrders | null = null;
    if (open && testnet !== null && p.total_quantity > 0) {
      const price = await priceOf(market, p.symbol, testnet);
      const sold = events.filter((e) => ['TP_FILLED', 'SL_FILLED', 'MANUAL_CLOSE'].includes(e.event_type)).reduce((s, e) => s + (e.quantity ?? 0), 0);
      const left = Math.max(0, p.total_quantity - sold);
      if (price) unrealized = (price - p.avg_entry_price) * left * (long ? 1 : -1);
      orders = await ordersOf(p, events.length, price);
      const row = risks.find((r) => r.symbol === p.symbol && String(r.positionSide ?? 'BOTH') === p.position_side);
      const leverage = Number(row?.leverage);
      if (market === 'FUTURES' && leverage > 0) {
        futures = {
          leverage,
          isolated: row.marginType === 'isolated',
          margin: (p.avg_entry_price * left) / leverage,
          liquidationPrice: Number(row.liquidationPrice) || null,
        };
      }
    } else if (open && testnet !== null) {
      orders = await ordersOf(p, events.length, await priceOf(market, p.symbol, testnet));
    }
    return {
      id: p.id,
      botName: (p.signal_bot_id && names.get(p.signal_bot_id)) || '—',
      market,
      symbol: p.symbol,
      side: long ? 'LONG' : 'SHORT',
      status: p.status,
      waitingEntry: open && !(p.total_quantity > 0),
      quantity: p.total_quantity,
      entryPrice: p.avg_entry_price,
      closePrice: p.avg_close_price,
      sizeUsdt: p.total_amount_usd,
      realizedPnl: p.realized_pnl,
      unrealizedPnl: unrealized,
      protection: open ? protectionOf(p, events) : 'ok',
      futures,
      orders,
      closeReason: p.close_reason,
      otherAccount: keyId !== null && p.api_key_id !== keyId,
      openedAt: p.opened_at.getTime(),
      closedAt: p.closed_at?.getTime() ?? null,
    };
  }

  const botNames = async () => new Map((await findBots(db)).map((b) => [b.id, b.name]));

  async function readBalance(key: ApiKeyPublicRow): Promise<Pick<Dashboard, 'balances' | 'balanceError'>> {
    if (balance && balance.keyId === key.id && Date.now() - balance.at < BALANCE_CACHE_MS) return balance.value;
    let value: Pick<Dashboard, 'balances' | 'balanceError'>;
    try {
      const b = await getBalance(core.deps, USER, key.id);
      const rows = (market: Market, list: unknown) =>
        (Array.isArray(list) ? list : []).map((x: any) => ({ market, asset: x.asset, total: x.total, available: x.available }));
      const errors = [b.errors.spot, b.errors.futures].filter(Boolean).join(' ');
      value = { balances: [...rows('SPOT', b.spot), ...rows('FUTURES', b.futures)], ...(errors ? { balanceError: say(errors) } : {}) };
    } catch (err) {
      value = { balances: [], balanceError: say(text(err)) };
    }
    balance = { at: Date.now(), keyId: key.id, value };
    return value;
  }

  async function dashboard(): Promise<Dashboard> {
    const key = await activeKey();
    const names = await botNames();
    const todayPnl = key ? await sumAccountPnlSince(db, key.id, localDayStart(core.now())) : 0;
    const open = await openPositions();
    const risks = key && open.some((p) => p.market_type === 'FUTURES' && p.total_quantity > 0) ? await riskRows(key) : [];
    const positions = await Promise.all(open.map((p) => view(p, names, key?.is_testnet ?? null, risks)));
    return { ...(key ? await readBalance(key) : { balances: [] }), todayPnl, positions };
  }

  /** Order changes refresh the UI with the latest exchange state even on failure. */
  async function change(id: number, work: Promise<void>): Promise<void> {
    try {
      await work;
    } finally {
      waitingOrders.delete(id);
      prices.clear();
      balance = null;
      risk = null;
    }
  }

  async function closeOne(id: number): Promise<void> {
    const r = await closePosition(core.deps, USER, { signal_position_id: id });
    waitingOrders.delete(id);
    balance = null;
    if (!r?.success) fail(r?.error ?? 'The position could not be closed.');
  }

  // ---------------------------------------------------------------- Bots

  const saveBot = (id: number | undefined, form: BotForm) => withKeysLock('', () => saveBotLocked(id, form));

  async function saveBotLocked(id: number | undefined, form: BotForm): Promise<{ id: number }> {
    const key = await requireKey();
    if (form.market === 'FUTURES') {
      if (!(await getSettings(db)).futuresEnabled) fail('Turn on futures first.');
      if (!key.can_trade_futures) fail('Your Binance key is not allowed to trade futures.');
    } else if (!key.can_trade_spot) fail('Your Binance key is not allowed to trade spot.');
    const fields = { name: form.name, market_type: form.market, config: toConfig(form) };
    if (id === undefined) {
      const bot = await createBot(db, { user_id: USER, api_key_id: key.id, ...fields });
      if ((await store.get('telegramDefaultBot')) === undefined) await store.set('telegramDefaultBot', bot.id);
      return { id: bot.id };
    }
    const bot = await requireBot(id);
    if (bot.market_type !== form.market && (await findPositions(db, { signalBotId: id, status: 'OPEN' })).length > 0)
      fail('This bot has an open position. Close it before changing the market.');
    await updateBot(db, USER, id, fields);
    return { id };
  }

  function alertTexts(bot: BotRow): Outputs['getAlertTexts'] {
    const make = (action: 'open' | 'close', side?: 'buy' | 'sell') =>
      JSON.stringify({ secret: bot.webhook_token, symbol: '{{ticker}}', action, ...(side ? { side } : {}), time: '{{timenow}}' });
    const guard = (bot.config as any)?.guard;
    const usdtd = (action: 'usdtd_up' | 'usdtd_down') => JSON.stringify({ secret: bot.webhook_token, symbol: 'USDT.D', action, time: '{{timenow}}' });
    return { buy: make('open', 'buy'), sell: bot.market_type === 'FUTURES' ? make('open', 'sell') : null, close: make('close'), usdtdUp: guard?.closeLongs ? usdtd('usdtd_up') : null, usdtdDown: guard?.closeShorts ? usdtd('usdtd_down') : null };
  }

  // ---------------------------------------------------------------- Signals

  /** TradingView text. No reply is expected. Results appear in history and notifications. */
  async function onWebhook(body: string): Promise<void> {
    const arrived = Date.now();
    try {
      await core.signals.receive(body);
      lastSignalAt = Math.max(lastSignalAt ?? 0, arrived);
      badSignal = null;
    } catch (err) {
      badSignal = { at: Date.now(), text: `A TradingView alert arrived but could not be used: ${text(err)} Copy the alert message again from the bot.` };
    }
    await push();
  }

  /** "BUY ETH", "BUY ETHUSDT", "BUY ETH My Bot". All trailing text names the bot. No matching bot means no trade. */
  const SHORT_FORM = /^(BUY|SELL|CLOSE)\s+([A-Z0-9]{2,20}(?:\.P)?)(?:\s+(.+))?$/i;
  /** "ETH" -> "ETHUSDT". Keep any existing dollar quote asset. */
  const fullSymbol = (s: string) => {
    const symbol = s.toUpperCase().replace(/\.P$/, '');
    return /.(USDT|USDC|FDUSD)$/.test(symbol) ? symbol : `${symbol}USDT`;
  };

  async function onTelegram(s: TelegramSignal): Promise<string> {
    let name: string | undefined;
    let fields: { symbol: unknown; action: unknown; side?: unknown };
    const short = SHORT_FORM.exec(s.text);
    if (short) {
      const word = short[1].toLowerCase();
      const symbol = fullSymbol(short[2]);
      fields = word === 'close' ? { symbol, action: 'close' } : { symbol, action: 'open', side: word };
      name = short[3]?.trim();
    } else {
      let raw: any;
      try {
        raw = JSON.parse(s.text);
      } catch {
        return 'Not understood. Send for example: BUY ETH or CLOSE ETH';
      }
      if (raw === null || typeof raw !== 'object' || typeof raw.bot !== 'string') return 'Not understood: "bot" with the bot name is missing.';
      name = raw.bot.trim();
      fields = { symbol: raw.symbol, action: raw.action, side: raw.side };
    }
    const bots = await findBots(db);
    const defaultId = await store.get('telegramDefaultBot');
    const matches = name !== undefined ? bots.filter((b) => b.name.toLowerCase() === name.toLowerCase()) : bots.filter((b) => b.id === defaultId);
    if (matches.length !== 1)
      return name === undefined ? 'No default bot is chosen. Choose one in Settings.' : `There ${matches.length ? 'is more than one bot' : 'is no bot'} named "${name.slice(0, 40)}".`;
    const [bot] = matches;
    if (!bot.is_active) return `${bot.name} is switched off.`;
    try {
      const r = await core.signals.receive(
        JSON.stringify({ ...fields, secret: bot.webhook_token, time: s.time.toISOString() }),
        `tg:${s.source}:${s.chatId}:${s.messageId}`,
      );
      await push();
      if (r.status === 'done') {
        if (r.note && String(fields.action).toLowerCase().startsWith('usdtd_')) return r.note;
        const word = String(fields.action).toLowerCase() === 'close' ? 'CLOSE' : String(fields.side).toUpperCase();
        return `Done: ${word} ${String(fields.symbol).toUpperCase()} with ${bot.name}`;
      }
      if (r.status === 'duplicate') return 'Skipped: the same signal was already handled.';
      return `${r.status === 'unknown' ? 'Result unknown, check Binance' : 'Not done'}: ${r.reason}`;
    } catch (err) {
      return `Not done: ${text(err)}`;
    }
  }

  // ---------------------------------------------------------------- Commands

  type Handlers = { [C in Command]: (input: z.infer<(typeof inputs)[C]>) => Promise<Outputs[C]> };
  const handlers: Handlers = {
    getState: state,
    acceptRisk: () => store.set('riskAcceptedAt', Date.now()),
    async createKeyPair() {
      const pem = createPublicKey(createPrivateKey(await pendingKey())).export({ type: 'spki', format: 'pem' });
      return { publicKey: pem.toString().trim() };
    },
    connectBinance,
    removeBinance,
    getDashboard: dashboard,
    getPrices: livePrices,
    getCandles: candles,
    getOpenOrders: accountOrders,
    openChart: ({ market, symbol }) => deps.openExternal(`https://www.tradingview.com/chart/?symbol=BINANCE:${symbol}${market === 'FUTURES' ? '.P' : ''}`),
    closePosition: ({ id }) => closeOne(id),
    setExits: ({ id, ...plan }) => change(id, setExits(core.deps, USER, id, plan)),
    moveStopToEntry: ({ id }) => change(id, moveStopToEntry(core.deps, USER, id)),
    limitClose: ({ id, price, share }) => change(id, limitClose(core.deps, USER, id, price, share)),
    cancelLimitClose: ({ id, orderId }) => change(id, cancelLimitClose(core.deps, USER, id, orderId)),
    async closeAll() {
      const failed: { symbol: string; reason: string }[] = [];
      let closed = 0;
      for (const p of await openPositions()) {
        try {
          await closeOne(p.id);
          closed++;
        } catch (err) {
          const [fresh] = await findPositions(db, { id: p.id });
          if (fresh?.status !== 'OPEN') closed++;
          else failed.push({ symbol: p.symbol, reason: say(text(err)) });
        }
      }
      return { closed, failed };
    },
    setTradingStopped: ({ stopped }) => setSetting(db, 'tradingStopped', stopped),
    async setFuturesEnabled({ enabled, riskAccepted }) {
      if (enabled && !riskAccepted) fail('Accept the futures risk notice first.');
      if (enabled && !(await requireKey()).can_trade_futures) fail('Your Binance key is not allowed to trade futures. Turn on futures for it on Binance and connect again.');
      await setSetting(db, 'futuresEnabled', enabled);
      await core.streams.syncKeys();
    },
    async setLaunchAtLogin({ enabled }) {
      deps.launchAtLogin.set(enabled);
      if (deps.launchAtLogin.get() !== enabled) fail('This setting is not available on this computer.');
    },
    setKeepAwake: ({ enabled }) => store.set('keepAwake', enabled),
    setLanguage: ({ language: chosen }) => store.set('language', chosen),
    installUpdate: () => deps.updates.install(),
    async listBots() {
      const open = await openPositions();
      return (await findBots(db)).map((b) => ({
        id: b.id,
        active: b.is_active,
        form: toForm(b),
        openPositions: open.filter((p) => p.signal_bot_id === b.id).length,
      }));
    },
    saveBot: ({ id, form }) => saveBot(id, form),
    async setBotActive({ id, active }) {
      await requireBot(id);
      await updateBot(db, USER, id, { is_active: active });
    },
    async deleteBot({ id }) {
      const bot = await requireBot(id);
      await withKeysLock(`${bot.api_key_id}:`, async () => {
        if ((await findPositions(db, { signalBotId: id, status: 'OPEN' })).length > 0) fail('This bot has an open position. Close it first.');
        await deleteBot(db, USER, id);
      });
    },
    getAlertTexts: async ({ id }) => alertTexts(await requireBot(id)),
    async rotateBotSecret({ id }) {
      await requireBot(id);
      await rotateToken(db, USER, id);
    },
    async connectTradingView({ token }) {
      if (!deps.secureStorage()) fail('This computer cannot store keys safely, so the code was not saved.');
      const s = await deps.tunnel.start(token, deps.server.port);
      if (s.status !== 'ok') {
        await deps.tunnel.stop();
        fail(s.error ?? 'Could not connect to ngrok.');
      }
      await store.setSecret('ngrokToken', token);
      await deps.confirmStorage();
    },
    async disconnectTradingView() {
      await deps.tunnel.stop();
      await store.deleteSecret('ngrokToken');
    },
    async testTradingView() {
      const { url } = deps.tunnel.status();
      if (!url) return fail('TradingView is not connected yet.');
      try {
        return { ms: await deps.server.ping(url, deps.fetch) };
      } catch (err) {
        return fail(`The test did not arrive: ${text(err)}`);
      }
    },
    connectTelegram({ token }) {
      return serializeTelegram(async () => {
        if (!deps.secureStorage()) fail('This computer cannot store keys safely, so the token was not saved.');
        if (!/^\d{5,15}:[\w-]{30,60}$/.test(token)) fail('This does not look like a BotFather token.');
        // Clear old pairings first so an interrupted switch cannot let the new bot accept signals from old chats.
        await deps.telegram.connect(token, async () => {
          await store.set('telegramChats', []);
          await store.setSecret('telegramToken', token);
          await deps.confirmStorage();
        });
        deps.telegram.newPairingCode();
      });
    },
    disconnectTelegram() {
      return serializeTelegram(async () => {
        await deps.telegram.stop();
        await store.deleteSecret('telegramToken');
        await store.set('telegramChats', []);
      });
    },
    async newTelegramCode() {
      if (deps.telegram.status().status === 'off') fail('Connect Telegram first.');
      deps.telegram.newPairingCode();
    },
    async removeTelegramChat({ chatId }) {
      await store.set('telegramChats', ((await store.get('telegramChats')) ?? []).filter((c) => c.id !== chatId));
    },
    async setTelegramDefaultBot({ botId }) {
      if (botId === null) return store.delete('telegramDefaultBot');
      await requireBot(botId);
      await store.set('telegramDefaultBot', botId);
    },
    async getHistory() {
      const names = await botNames();
      const keyId = (await activeKey())?.id ?? null;
      const positions: PositionView[] = [];
      for (const p of await listPositions(db, 1000)) positions.push(await view(p, names, null, [], keyId));
      const signals = (await listSignals(db, 200)).map((s) => ({
        id: s.id,
        at: s.created_at.getTime(),
        botName: s.signal_bot_id ? (names.get(s.signal_bot_id) ?? null) : null,
        symbol: s.symbol,
        action: s.action,
        side: s.side,
        status: s.status as Outputs['getHistory']['signals'][number]['status'],
        reason: s.reason && say(s.reason),
      }));
      return { positions, signals };
    },
    getPositionEvents: async ({ id }) =>
      (await listEvents(db, id)).map((e) => ({ at: e.created_at.getTime(), type: e.event_type, price: e.price, quantity: e.quantity, message: e.message && say(e.message) })),
    openLink: ({ link }) => deps.openExternal(link === 'sleepSettings' ? (SLEEP_SETTINGS[deps.platform] ?? fail('This setting is not available on this computer.')) : LINKS[link]),
  };

  // Track ongoing work to prevent shutdown between entry and protection orders.
  let telegramQueue = Promise.resolve();
  function serializeTelegram(job: () => Promise<void>) {
    const next = telegramQueue.then(job);
    telegramQueue = next.catch(() => {});
    return next;
  }

  const running = new Set<Promise<unknown>>();
  let closing = false;
  function track<T>(job: Promise<T>): Promise<T> {
    running.add(job);
    const done = () => void running.delete(job);
    job.then(done, done);
    return job;
  }

  /** Stops accepting new work and waits for ongoing work. */
  async function shutdown(): Promise<void> {
    closing = true;
    // Wait for ongoing orders even if receivers stall.
    const receivers = Promise.allSettled([serializeTelegram(() => deps.telegram.stop()), deps.tunnel.stop(), deps.server.close()]);
    await Promise.race([receivers, new Promise((r) => setTimeout(r, 5_000))]);
    while (running.size > 0) await Promise.allSettled([...running]);
  }

  /** Reject unknown commands and invalid input on every UI call. */
  async function call(command: unknown, input: unknown): Promise<Result<unknown>> {
    const r = await run(command, input);
    return r.ok ? r : { ok: false, error: say(r.error) };
  }

  async function run(command: unknown, input: unknown): Promise<Result<unknown>> {
    if (typeof command !== 'string' || !Object.hasOwn(inputs, command)) return { ok: false, error: 'Unknown command.' };
    const parsed = inputs[command as Command].safeParse(input);
    if (closing) return { ok: false, error: 'Alert2Trade is closing.' };
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input.' };
    try {
      const data = await (handlers[command as Command] as (i: unknown) => Promise<unknown>)(parsed.data);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: text(err) };
    } finally {
      if (!command.startsWith('get') && command !== 'listBots' && command !== 'openChart') await push();
    }
  }

  async function describe(id: number): Promise<string> {
    const [p] = await findPositions(db, { id });
    return p?.symbol ?? 'A position';
  }
  const tell = (title: string, body: string) => {
    deps.notify(say(title), say(body));
    void deps.telegram.notify(`${say(title)}\n${say(body)}`);
    void push();
  };

  const notifier: Notifier = {
    enabled: true,
    // Telegram signal results already go to the chat. Send only a desktop notification here.
    signalFailed(i) {
      deps.notify(say('Signal not done'), `${i.symbol ?? ''} ${i.action}: ${say(i.reason)}`.trim());
      void push();
    },
    signalOpened() {},
    protectionFailed(id, kind, reason) {
      void describe(id).then((symbol) => tell(`${symbol} is not protected`, `${kind}: ${reason} Check it on Binance now.`));
    },
    positionClosed(id) {
      void findPositions(db, { id }).then(([p]) => {
        if (p) tell(`${p.symbol} closed`, `Result: ${p.realized_pnl.toFixed(2)} USDT`);
      });
    },
    async sendTest() {
      return false;
    },
    async flush() {},
  };

  /** Start saved connections at startup. */
  async function resume(): Promise<void> {
    const ngrok = await store.getSecret('ngrokToken').catch(() => null);
    if (ngrok) void deps.tunnel.start(ngrok, deps.server.port);
    await serializeTelegram(async () => {
      if (closing || deps.telegram.status().status !== 'off') return;
      const tg = await store.getSecret('telegramToken').catch(() => null);
      if (tg) deps.telegram.listen(tg);
    });
    await push();
  }

  return {
    call: (command: unknown, input: unknown) => track(call(command, input)),
    onWebhook: async (body: string) => {
      if (!closing) await track(onWebhook(body));
    },
    onTelegram: async (s: TelegramSignal) => say(closing ? 'Alert2Trade is closing.' : await track(onTelegram(s))),
    say,
    state,
    push,
    notifier,
    resume,
    shutdown,
    async prepareQuit() {
      closing = true;
      while (running.size > 0) await Promise.allSettled([...running]);
      return openPositions();
    },
    cancelQuit() {
      closing = false;
    },
    openPositions,
  };
}

export type Service = ReturnType<typeof createService>;
