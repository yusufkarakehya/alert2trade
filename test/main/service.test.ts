import { localize } from '../../src/shared/messages/index.js';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { getCreds, listKeys } from '../../src/core/db/repos/apiKeys.js';
import { findBots } from '../../src/core/db/repos/bots.js';
import { insertEvent, listEvents } from '../../src/core/db/repos/events.js';
import { createPosition, dailyLossBlock, updatePosition } from '../../src/core/db/repos/positions.js';
import { getSettings } from '../../src/core/db/repos/settings.js';
import { appSetting } from '../../src/core/db/schema.js';
import { toConfig, toForm } from '../../src/main/botConfig.js';
import { createService, protectionOf, USER } from '../../src/main/service.js';
import { createStore } from '../../src/main/store.js';
import { botFormSchema, DEFAULT_BOT, type BotForm, type Command } from '../../src/shared/api.js';

const API = 'A'.repeat(20) + 'WXYZ';
// Simple box whose ciphertext contains no plaintext.
const box = { seal: (s: string) => Buffer.from([...Buffer.from(s)].map((b) => b ^ 0x5a)), open: (b: Buffer) => Buffer.from([...b].map((x) => x ^ 0x5a)).toString() };
let client: DbClient;

function make(over: Record<string, unknown> = {}) {
  const { db } = client;
  const signed = vi.fn(async (_c: any, _m: string, _x: string, path: string): Promise<any> =>
    path.includes('apiRestrictions') ? { enableWithdrawals: false, enableFutures: true, enableSpotAndMarginTrading: true } : { uid: 123, canTrade: true, balances: [] },
  );
  const receive = vi.fn(async (): Promise<any> => ({ status: 'done', signalId: 1 }));
  const core: any = {
    db,
    raw: client.raw,
    now: () => new Date(),
    binance: { signed, getCurrentPrice: async () => 110 },
    deps: {},
    signals: { receive },
    streams: { syncKeys: vi.fn(async () => {}), status: () => ({ activeStreamsCount: 0, activeStreams: [] }) },
  };
  const tunnel = { status: () => ({ status: 'off' as const }), start: vi.fn(), stop: vi.fn(async () => {}) };
  const telegram = { status: () => ({ status: 'off' as const }), connect: vi.fn(), listen: vi.fn(), newPairingCode: vi.fn(), notify: vi.fn(async () => {}), stop: vi.fn() };
  const states: any[] = [];
  const openExternal = vi.fn(async () => {});
  const service = createService({
    core, box, store: createStore(db, box), version: '1', platform: 'windows', fetch, tunnel: tunnel as any, telegram: telegram as any,
    server: { port: 1, ping: vi.fn(), close: vi.fn() } as any,
    secureStorage: () => true, confirmStorage: async () => {}, openExternal,
    launchAtLogin: { get: () => false, set: () => {} }, updates: { status: () => null, install: async () => {} }, onState: (s) => states.push(s), notify: vi.fn(), ...over,
  });
  const ok = async (c: Command, i?: unknown): Promise<any> => {
    const r: any = await service.call(c, i);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  const err = async (c: string, i?: unknown): Promise<string> => {
    const r: any = await service.call(c, i);
    if (r.ok) throw new Error(`${c} succeeded unexpectedly`);
    return r.error;
  };
  return { core, openExternal, service, ok, err, signed, receive, states, telegram, tunnel };
}
async function connected(over = {}) {
  const w = make(over);
  await w.ok('acceptRisk');
  await w.ok('createKeyPair');
  await w.ok('connectBinance', { mode: 'demo', apiKey: API, confirmLive: false });
  return w;
}
const form = (o: Partial<BotForm> = {}): BotForm => ({ ...DEFAULT_BOT, ...o });
const openPos = async (botId: number, o = {}) => {
  const [bot] = await findBots(client.db, { id: botId });
  return createPosition(client.db, { user_id: USER, signal_bot_id: botId, api_key_id: bot.api_key_id, market_type: 'SPOT', symbol: 'BTCUSDT', side: 'BUY', total_quantity: 1, avg_entry_price: 100, ...o });
};

beforeEach(() => (client = createDb(':memory:')));
afterEach(() => client.close());

it('returns only the same public key on repeated calls and never writes the private key in plaintext', async () => {
  const w = make();
  const a = await w.ok('createKeyPair');
  expect(a.publicKey).toMatch(/^-----BEGIN PUBLIC KEY-----/);
  expect(await w.ok('createKeyPair')).toEqual(a);
  expect(JSON.stringify(await client.db.select().from(appSetting))).not.toContain('PRIVATE');
});

it('keeps secrets out of UI state on connection and saves nothing without secure storage', async () => {
  const w = await connected();
  const json = JSON.stringify([w.states, await w.ok('getState'), await w.ok('listBots')]);
  expect(json).not.toContain(API);
  expect(json).not.toContain('PRIVATE');
  expect((await w.ok('getState')).binance).toMatchObject({ mode: 'demo', kind: 'keypair', keyEnding: 'WXYZ', spot: true, futures: true });
  const [key] = await listKeys(client.db, USER);
  expect((await getCreds(client.db, key.id, box))!.apiSecret).toContain('PRIVATE KEY');

  await client.close();
  client = createDb(':memory:');
  const x = make({ secureStorage: () => false });
  await x.ok('acceptRisk');
  expect(await x.err('createKeyPair')).toContain('cannot store keys');
  expect(await x.err('connectBinance', { mode: 'demo', apiKey: API, secret: 's'.repeat(20), confirmLive: false })).toContain('cannot store keys');
  expect(await listKeys(client.db, USER)).toEqual([]);
});

it('requires separate live account confirmation and rejects keys with withdrawal access or unreadable permissions', async () => {
  const w = make();
  await w.ok('acceptRisk');
  await w.ok('createKeyPair');
  const live = { mode: 'live', apiKey: API, confirmLive: true };
  expect(await w.err('connectBinance', { ...live, confirmLive: false })).toContain('real money');
  expect(w.signed).not.toHaveBeenCalled();
  w.signed.mockResolvedValueOnce({ enableWithdrawals: true, enableFutures: true });
  expect(await w.err('connectBinance', live)).toContain('withdraw');
  w.signed.mockResolvedValueOnce({});
  expect(await w.err('connectBinance', live)).toContain('withdraw');
  w.signed.mockRejectedValueOnce(new Error('nope'));
  expect(await w.err('connectBinance', live)).toContain('nope');
  expect(await listKeys(client.db, USER)).toEqual([]);
  await w.ok('connectBinance', live);
  expect((await w.ok('getState')).binance.mode).toBe('live');
});

it('switches bots to the new key and deletes the old secret on account change but blocks switching with open positions', async () => {
  const w = await connected();
  const { id } = await w.ok('saveBot', { form: form() });
  const [old] = await listKeys(client.db, USER);
  const pos = await openPos(id);
  const next = { mode: 'live', apiKey: 'B'.repeat(20), secret: 's'.repeat(20), confirmLive: true };
  expect(await w.err('connectBinance', next)).toContain('Close the open positions');
  expect(await w.err('removeBinance')).toContain('Close the open positions');
  await updatePosition(client.db, pos.id, { status: 'CLOSED', realized_pnl: -500 });
  await w.ok('connectBinance', next);
  const keys = await listKeys(client.db, USER);
  expect(keys).toHaveLength(1);
  expect(keys[0].id).not.toBe(old.id);
  expect((await findBots(client.db))[0].api_key_id).toBe(keys[0].id);
  expect((await w.ok('getHistory')).positions).toMatchObject([{ realizedPnl: -500, otherAccount: true }]);
  // Demo P/L does not affect the live account daily limit.
  expect(await dailyLossBlock(client.db, id, 25)).toBeNull();

  await w.ok('removeBinance');
  expect((await w.ok('getState')).binance).toBeNull();
  expect(await getCreds(client.db, keys[0].id, box)).toBeNull();
  expect(client.raw.prepare("select api_key, length(api_secret_enc) as bytes from api_key where id = ?").get(keys[0].id))
    .toEqual({ api_key: '', bytes: 0 });
  expect(await w.err('saveBot', { form: form() })).toContain('Connect your Binance');
  expect(await w.ok('listBots')).toHaveLength(1);
  await w.ok('connectBinance', next);
  expect((await findBots(client.db))[0].api_key_id).toBe((await listKeys(client.db, USER))[0].id);
});

it('rotating keys for the same account type preserves daily loss and two concurrent connections leave one key', async () => {
  const w = await connected();
  const { id } = await w.ok('saveBot', { form: form() });
  await updatePosition(client.db, (await openPos(id)).id, { status: 'CLOSED', realized_pnl: -30 });
  const again = (c: string) => w.ok('connectBinance', { mode: 'demo', apiKey: c.repeat(20), secret: 's'.repeat(20), confirmLive: false });
  await Promise.all([again('C'), again('D')]);
  const keys = await listKeys(client.db, USER);
  expect(keys).toHaveLength(1);
  expect(keys[0].is_active).toBe(true);
  expect((await findBots(client.db))[0].api_key_id).toBe(keys[0].id);
  expect(await dailyLossBlock(client.db, id, 25)).toContain('25');
});

it('shutdown waits for the active signal and accepts no new ones', async () => {
  const w = await connected();
  let finish!: (v: unknown) => void;
  w.receive.mockReturnValueOnce(new Promise((r) => (finish = r)));
  void w.service.onWebhook('{}');
  let closed = false;
  const closing = w.service.shutdown().then(() => (closed = true));
  await new Promise((r) => setTimeout(r, 30));
  expect(closed).toBe(false);
  await w.service.onWebhook('{}');
  expect(await w.err('closeAll')).toContain('closing');
  finish({ status: 'done' });
  await closing;
  expect(w.receive).toHaveBeenCalledTimes(1);
});

it('daily loss limit counts losses today for this account', async () => {
  const w = await connected();
  const { id } = await w.ok('saveBot', { form: form() });
  await updatePosition(client.db, (await openPos(id)).id, { status: 'CLOSED', realized_pnl: -25 });
  expect(await dailyLossBlock(client.db, id, 25)).toContain('25');
  expect((await w.ok('getDashboard')).todayPnl).toBe(-25);
  // Trades by deleted bots still count toward today's result.
  await w.ok('deleteBot', { id });
  expect((await w.ok('getDashboard')).todayPnl).toBe(-25);
});

it('rejects bots missing a loss limit, with incorrect TP shares or with a stop beyond liquidation', async () => {
  const w = await connected();
  await w.ok('setFuturesEnabled', { enabled: true, riskAccepted: true });
  const bad: unknown[] = [
    { ...form(), stopLossPct: undefined },
    { ...form(), maxDailyLossUsdt: 0 },
    form({ takeProfits: [{ pct: 1, share: 50 }] }),
    form({ market: 'FUTURES', leverage: 20, stopLossPct: 5 }),
    form({ trailingStop: { activatePct: 1, callbackPct: 1 } }),
    { ...form(), sizeUsdt: Number.NaN },
  ];
  for (const f of bad) await w.err('saveBot', { form: f });
  expect(await w.ok('listBots')).toEqual([]);
  expect(await w.err('deleteEverything')).toBe('Unknown command.');
  expect(await w.err('toString')).toBe('Unknown command.');
});

it('requires confirmation to enable futures and blocks saving futures bots while disabled', async () => {
  const w = await connected();
  expect(await w.err('saveBot', { form: form({ market: 'FUTURES' }) })).toContain('Turn on futures');
  await w.err('setFuturesEnabled', { enabled: true, riskAccepted: false });
  expect((await getSettings(client.db)).futuresEnabled).toBe(false);
  await w.ok('setFuturesEnabled', { enabled: true, riskAccepted: true });
  const { id } = await w.ok('saveBot', { form: form({ market: 'FUTURES' }) });
  expect((await w.ok('getAlertTexts', { id })).sell).toContain('"sell"');
});

it('prevents deleting a bot with an open position or changing its market', async () => {
  const w = await connected();
  await w.ok('setFuturesEnabled', { enabled: true, riskAccepted: true });
  const { id } = await w.ok('saveBot', { form: form() });
  await openPos(id);
  expect(await w.err('deleteBot', { id })).toContain('open position');
  expect(await w.err('saveBot', { id, form: form({ market: 'FUTURES' }) })).toContain('open position');
  await w.ok('saveBot', { id, form: form({ sizeUsdt: 70 }) });
  expect((await w.ok('listBots'))[0]).toMatchObject({ openPositions: 1, form: { sizeUsdt: 70 } });
});

it('converts the form to engine settings and reads it back unchanged', () => {
  const f = form({ market: 'FUTURES', breakEvenAfterFirstTp: true, takeProfits: [{ pct: 1, share: 50 }, { pct: 2, share: 50 }], addToPosition: { sizeUsdt: 20, maxTimes: 2 }, trailingStop: { activatePct: 1.5, callbackPct: 0.5 }, entry: { type: 'limit', offsetPct: 1, cancelAfterMin: 30 }, closeAfterMin: 60 });
  const c: any = toConfig(f);
  expect(c.open).toMatchObject({ amount: '50', leverage: '3', isolated: true, maxDailyLoss: '25', maxPosQty: '3', mode: 'limit', price: '1', timeout: 30 });
  expect(c.tp.orders).toEqual([{ ofs: '1', piece: '50' }, { ofs: '2', piece: '50' }]);
  expect(c.sl).toMatchObject({ enabled: true, ofs: '2' });
  expect(c.slx).toMatchObject({ enabled: true, trailingProfit: '1.5', trailingLag: '0.5', trailingBreakeven: '0.01' });
  expect(c.dca).toMatchObject({ enabled: true, amount: '20', maxType: 'qty', maxValue: '2' });
  expect(c.close).toEqual({ enabled: true, timeout: 60 });
  expect(toForm({ name: 'x', market_type: 'FUTURES', config: JSON.parse(JSON.stringify(c)) })).toEqual(f);
});

it('shows an unprotected position and warns until protection is set', async () => {
  const w = await connected();
  const { id } = await w.ok('saveBot', { form: form() });
  const pos = await openPos(id);
  const log = (event_type: string) => insertEvent(client.db, { signal_position_id: pos.id, source: 'T', event_type, message: 'm' });
  expect(protectionOf({ ...pos, total_quantity: 0 }, [])).toBe('waiting');
  await log('SL_PLACED');
  await log('PROTECTION_FAILED');
  expect(protectionOf(pos, await listEvents(client.db, pos.id))).toBe('missing');
  expect((await w.ok('getState')).alerts[0].text).toContain('BTCUSDT is not fully protected');
  await log('OCO_PLACED'); // one level alone does not count as full protection
  expect(protectionOf(pos, await listEvents(client.db, pos.id))).toBe('missing');
  await log('PROTECTION_SET');
  expect((await w.ok('getState')).alerts).toEqual([]);
  expect((await w.ok('getDashboard')).positions[0]).toMatchObject({ protection: 'ok', unrealizedPnl: 10, side: 'LONG' });
});

it('routes Telegram messages to the default or named bot and opens no trade for unrecognized input', async () => {
  const w = await connected();
  const { id } = await w.ok('saveBot', { form: form({ name: 'One' }) });
  await w.ok('saveBot', { form: form({ name: 'Two' }) });
  const [one, two] = await findBots(client.db);
  const send = (text: string, messageId = 1) => w.service.onTelegram({ source: '77', chatId: '8', messageId, text, time: new Date('2026-12-22T10:00:00Z') });
  const lastCall = () => { const [body, key] = w.receive.mock.lastCall as any; return [JSON.parse(body), key]; };

  expect(await send('buy btcusdt')).toBe('Done: BUY BTCUSDT with One');
  expect(lastCall()).toEqual([{ symbol: 'BTCUSDT', action: 'open', side: 'buy', secret: one.webhook_token, time: '2026-12-22T10:00:00.000Z' }, 'tg:77:8:1']);
  await send('CLOSE BTCUSDT', 2);
  expect(lastCall()[0]).toMatchObject({ action: 'close' });
  await send('{"bot":"two","action":"open","side":"buy","symbol":"ETHUSDT","secret":"x"}', 3);
  expect(lastCall()[0].secret).toBe(two.webhook_token);
  // Expand the coin shorthand and select the bot by the trailing name.
  for (const [text, symbol] of [['BUY ETH', 'ETHUSDT'], ['sell eth.p', 'ETHUSDT'], ['BUY SOLUSDC', 'SOLUSDC'], ['BUY USDC', 'USDCUSDT'], ['CLOSE 1000PEPE', '1000PEPEUSDT']]) {
    await send(text, 3);
    expect(lastCall()[0]).toMatchObject({ symbol, secret: one.webhook_token });
  }
  expect(await send('buy eth  two ', 3)).toBe('Done: BUY ETHUSDT with Two');
  expect(lastCall()[0]).toMatchObject({ symbol: 'ETHUSDT', secret: two.webhook_token });
  expect(await send('CLOSE ETH Two', 3)).toBe('Done: CLOSE ETHUSDT with Two');
  const before = w.receive.mock.calls.length;
  expect(await send('BUY ETH Three', 4)).toContain('no bot named "Three"');
  for (const bad of ['hello', 'BUY', 'BUY BTCUSDT now', 'BUY ETH 2500', 'BUY ETH\nBUY BTC', 'please BUY ETH', '{"action":"open"}', '{"bot":"nobody"}', 'null']) await send(bad, 4);
  await w.ok('setBotActive', { id, active: false });
  expect(await send('BUY BTCUSDT', 5)).toContain('switched off');
  expect(w.receive).toHaveBeenCalledTimes(before);
});

it('saves language and keep-awake settings and returns errors and replies in the selected language', async () => {
  const w = await connected();
  expect(await w.ok('getState')).toMatchObject({ language: 'en', keepAwake: true, platform: 'windows' });
  expect(await w.err('newTelegramCode')).toBe('Connect Telegram first.');
  await w.ok('setLanguage', { language: 'tr' });
  await w.ok('setKeepAwake', { enabled: false });
  expect(await w.ok('getState')).toMatchObject({ language: 'tr', keepAwake: false });
  expect(await w.err('newTelegramCode')).toBe(localize('tr', 'Connect Telegram first.'));
  const reply = await w.service.onTelegram({ source: '77', chatId: '8', messageId: 1, text: 'hello', time: new Date() });
  expect(reply).toBe(localize('tr', 'Not understood. Send for example: BUY ETH or CLOSE ETH'));
  expect(await w.err('setLanguage', { language: 'xx' })).toBeTruthy();
});

it('price, candle and order commands query only the account environment and flag our orders', async () => {
  const w = await connected();
  const publicGet = vi.fn(async (_m: string, path: string): Promise<any> =>
    path.includes('klines') ? [[1_700_000_000_000, '1', '3', '0.5', '2', '9']] : [{ symbol: 'BTCUSDT', price: '111' }, { symbol: 'XUSDT', price: '1' }],
  );
  (w.core.binance as any).publicGet = publicGet;
  (w.core.deps as any).common = { getCreds: async () => ({ id: 1, isTestnet: true }) };
  expect(await w.ok('getCandles', { market: 'FUTURES', symbol: 'BTCUSDT', interval: '1h', limit: 5 })).toEqual([{ time: 1_700_000_000, open: 1, high: 3, low: 0.5, close: 2, volume: 9 }]);
  expect(publicGet).toHaveBeenCalledWith('FUTURES', '/fapi/v1/klines', { symbol: 'BTCUSDT', interval: '1h', limit: 5 }, { testnet: true });
  await w.err('getCandles', { market: 'SPOT', symbol: '../x', interval: '1h', limit: 5 });
  await w.err('openChart', { market: 'SPOT', symbol: 'BTC&x=1' });
  await w.ok('openChart', { market: 'FUTURES', symbol: 'BTCUSDT' });
  expect(w.openExternal).toHaveBeenCalledWith('https://www.tradingview.com/chart/?symbol=BINANCE:BTCUSDT.P');

  const { id } = await w.ok('saveBot', { form: form() });
  await openPos(id);
  await openPos(id, { symbol: 'ETHUSDT' });
  expect(await w.ok('getPrices')).toEqual({ 'SPOT:BTCUSDT': 110, 'SPOT:ETHUSDT': 110 });
  for (const s of ['A', 'B', 'C', 'D', 'E', 'F']) await openPos(id, { symbol: `${s}AAUSDT` });
  publicGet.mockClear();
  await w.ok('getPrices');
  expect(publicGet).toHaveBeenCalledTimes(1);
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  publicGet.mockRejectedValueOnce(new Error('offline'));
  expect(await w.ok('getPrices')).toEqual({});
  vi.useRealTimers();

  w.signed.mockImplementation(async (_c: any, _m: string, _x: string, path: string): Promise<any> =>
    path === '/api/v3/openOrders'
      ? [{ orderId: 5, symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', price: '90', stopPrice: '0', origQty: '2', executedQty: '1', time: 7, clientOrderId: 'web_x' }]
      : path.includes('Algo')
        ? [{ algoId: 6, symbol: 'SOLUSDT', side: 'SELL', orderType: 'STOP_MARKET', price: '0', triggerPrice: '80', quantity: '3', createTime: 9, clientAlgoId: 'sb12-abc-sl1' }]
        : [],
  );
  expect(await w.ok('getOpenOrders')).toEqual([
    { id: '6', market: 'FUTURES', symbol: 'SOLUSDT', side: 'SELL', type: 'STOP_MARKET', price: null, triggerPrice: 80, quantity: 3, filled: 0, at: 9, own: true },
    { id: '5', market: 'SPOT', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', price: 90, triggerPrice: null, quantity: 2, filled: 1, at: 7, own: false },
  ]);
});

it('reads futures leverage, margin and liquidation from the correct side row', async () => {
  const w = await connected();
  await w.ok('setFuturesEnabled', { enabled: true, riskAccepted: true });
  const { id } = await w.ok('saveBot', { form: form({ market: 'FUTURES', usdtdGuard: { closeLongs: { count: 2, withinMin: 15 }, closeShorts: null } }) });
  const texts = await w.ok('getAlertTexts', { id });
  expect(JSON.parse(texts.usdtdUp)).toMatchObject({ symbol: 'USDT.D', action: 'usdtd_up', time: '{{timenow}}' });
  expect(texts.usdtdDown).toBeNull();
  await openPos(id, { market_type: 'FUTURES', position_side: 'SHORT', side: 'SELL' });
  const creds = { id: 1, isTestnet: true };
  (w.core.deps as any).common = { getCreds: async () => creds };
  w.signed.mockImplementation(async (_c: any, _m: string, _x: string, path: string): Promise<any> =>
    path.includes('positionRisk')
      ? [
          { symbol: 'BTCUSDT', positionSide: 'LONG', leverage: '3', marginType: 'cross', liquidationPrice: '1' },
          { symbol: 'BTCUSDT', positionSide: 'SHORT', leverage: '5', marginType: 'isolated', liquidationPrice: '118.5' },
        ]
      : [],
  );
  const [p] = (await w.ok('getDashboard')).positions;
  expect(p).toMatchObject({ unrealizedPnl: -10, futures: { leverage: 5, isolated: true, margin: 20, liquidationPrice: 118.5 } });
});

it('separates daily loss by UID and environment and finds the same account on return', async () => {
  const w = make();
  await w.ok('acceptRisk');
  const connect = async (uid: number, mode = 'live') => {
    if (mode === 'live') w.signed.mockResolvedValueOnce({ enableWithdrawals: false, enableSpotAndMarginTrading: true });
    w.signed.mockResolvedValue({ uid, canTrade: true });
    await w.ok('connectBinance', { mode, apiKey: API, secret: 's'.repeat(20), confirmLive: true });
    return (await listKeys(client.db, USER))[0].id;
  };
  const first = await connect(1);
  const { id } = await w.ok('saveBot', { form: form() });
  await updatePosition(client.db, (await openPos(id)).id, { status: 'CLOSED', realized_pnl: -30 });
  expect(await connect(1, 'demo')).not.toBe(first);
  expect(await getCreds(client.db, first, box)).toBeNull();
  expect(await connect(1)).toBe(first);
  expect(await dailyLossBlock(client.db, id, 25)).toContain('25');
  expect(await connect(2)).not.toBe(first);
  expect(await dailyLossBlock(client.db, id, 25)).toBeNull();
  expect((await w.ok('getHistory')).positions[0].otherAccount).toBe(true);
});

it('keeps the old account if storage verification fails', async () => {
  const confirmStorage = vi.fn(async () => {});
  const w = await connected({ confirmStorage });
  confirmStorage.mockRejectedValueOnce(new Error('storage'));
  expect(await w.err('connectBinance', { mode: 'live', apiKey: API, secret: 's'.repeat(20), confirmLive: true })).toContain('storage');
  expect((await w.service.state()).binance?.mode).toBe('demo');
  expect(client.raw.prepare('select count(*) as n from api_key').get()).toEqual({ n: 1 });
});

it('exit check waits for the ongoing order and accepts signals after cancellation', async () => {
  const w = await connected();
  const { id } = await w.ok('saveBot', { form: form() });
  let finish!: () => void;
  w.receive.mockReturnValueOnce(new Promise<void>((r) => (finish = r)).then(() => openPos(id)));
  void w.service.onWebhook('{}');
  const check = w.service.prepareQuit();
  await w.service.onWebhook('{}');
  expect(w.receive).toHaveBeenCalledTimes(1);
  finish();
  expect(await check).toHaveLength(1);
  w.service.cancelQuit();
  await w.service.onWebhook('{}');
  expect(w.receive).toHaveBeenCalledTimes(2);
});

it('disallows 100% futures TP and trailing stop', () => {
  const takeProfits = [{ pct: 100, share: 100 }];
  expect(botFormSchema.safeParse(form({ takeProfits })).success).toBe(true);
  expect(botFormSchema.safeParse(form({ market: 'FUTURES', takeProfits })).success).toBe(false);
  expect(botFormSchema.safeParse(form({ market: 'FUTURES', trailingStop: { activatePct: 100, callbackPct: 1 } })).success).toBe(false);
});

it('switches Telegram connections sequentially and clears the default bot', async () => {
  const w = await connected();
  await w.ok('saveBot', { form: form() });
  await w.ok('setTelegramDefaultBot', { botId: null });
  expect((await w.service.state()).telegram.defaultBotId).toBeUndefined();
  const calls: string[] = [];
  w.telegram.connect.mockImplementation(async () => {
    calls.push('start');
    await new Promise((r) => setTimeout(r, 5));
    calls.push('end');
  });
  await Promise.all(['a', 'b'].map((c) => w.ok('connectTelegram', { token: '123456:' + c.repeat(35) })));
  expect(calls).toEqual(['start', 'end', 'start', 'end']);
});

it('Telegram shows the protection result', async () => {
  const w = await connected();
  await w.ok('saveBot', { form: form({ name: 'One' }) });
  const note = 'Counted: 1 of 2 USDT.D alerts.';
  w.receive.mockResolvedValueOnce({ status: 'done', note });
  expect(await w.service.onTelegram({ source: '77', chatId: '8', messageId: 1, time: new Date(),
    text: '{"bot":"One","symbol":"USDT.D","action":"usdtd_up"}' })).toBe(note);
});

it('50 new signals do not hide the uncertain order warning', async () => {
  const w = make();
  const insert = client.raw.prepare("insert into received_signal(message_key,symbol,action,status,created_at) values (?,'BTCUSDT','open',?,?)");
  for (let i = 0; i <= 50; i++) insert.run(String(i), i ? 'REJECTED' : 'UNKNOWN', Date.now());
  expect(JSON.stringify((await w.service.state()).alerts)).toContain('result unknown');
});

it('invalid requests leave the last signal time unchanged', async () => {
  const w = make();
  w.receive.mockRejectedValueOnce(new Error('invalid'));
  await w.service.onWebhook('bad');
  expect((await w.service.state()).tradingView.lastSignalAt).toBeUndefined();
  await w.service.onWebhook('ok');
  expect((await w.service.state()).tradingView.lastSignalAt).toBeDefined();
});

it('matches only the same key for a futures account without a UID', async () => {
  const w = make();
  await w.ok('acceptRisk');
  const connect = async (apiKey: string) => {
    w.signed.mockResolvedValueOnce({ enableWithdrawals: false, enableFutures: true }).mockRejectedValueOnce(new Error('no spot'));
    await w.ok('connectBinance', { mode: 'live', apiKey, secret: 's'.repeat(20), confirmLive: true });
    return (await listKeys(client.db, USER))[0].id;
  };
  const first = await connect(API);
  expect(await connect('B'.repeat(20))).not.toBe(first);
  expect(await connect(API)).toBe(first);
});
