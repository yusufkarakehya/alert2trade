import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { createSecretBox } from '../helpers/secretBox.js';
import { createDb, type DbClient } from '../../src/core/db/client.js';
import { createKey, deleteKey, updateKey } from '../../src/core/db/repos/apiKeys.js';
import { BINANCE_SPOT_WS_API_URLS } from '../../src/core/binance/userStream.js';
import { AppError } from '../../src/core/errors.js';
import { createEventSink, type StreamEventSink } from '../../src/core/streams/eventSink.js';
import { createBnbTracker, DEFAULT_BNB_PRICE } from '../../src/core/streams/bnb.js';
import {
  BINANCE_USER_STREAM_WS_URLS,
  createStreamManager,
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  type StreamManager,
  type StreamSocket,
} from '../../src/core/streams/manager.js';
import type { StreamEvent } from '../../src/core/trading/types.js';
import { resetTestDb } from '../helpers/db.js';
import { createFakeBinance } from '../helpers/fakeBinance.js';

const silentLog = pino({ level: 'silent' });
const USER_ID = 'user-stream-test';

class FakeWebSocket extends EventEmitter implements StreamSocket {
  public readonly url: string;
  public readyState = 1; // OPEN
  public terminated = false;
  public pongCount = 0;

  constructor(url: string) {
    super();
    this.url = url;
  }

  public sent: string[] = [];

  public pong(): void {
    this.pongCount++;
  }

  public send(data: string): void {
    this.sent.push(data);
  }

  public terminate(): void {
    this.terminated = true;
    this.readyState = 3; // CLOSED
  }

  public simulateOpen(): void {
    this.readyState = 1;
    this.emit('open');
  }

  public simulateMessage(payload: unknown): void {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.emit('message', Buffer.from(raw, 'utf8'));
  }

  public simulateClose(code = 1006, reason = 'closed'): void {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason, 'utf8'));
  }
}

function makeFakeSink(): StreamEventSink & { streamEvents: StreamEvent[] } {
  const streamEvents: StreamEvent[] = [];
  return {
    streamEvents,
    async sendStreamEvent(ev) {
      streamEvents.push(ev);
    },
  };
}

describe('createStreamManager', () => {
  let client: DbClient;
  let encryptionKey: Buffer;
  let activeManagers: StreamManager[] = [];

  beforeAll(() => {
    client = createDb(':memory:');
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    encryptionKey = randomBytes(32);
    activeManagers = [];
    await resetTestDb(client);
  });

  afterEach(async () => {
    for (const mgr of activeManagers) {
      await mgr.stopAll();
    }
    activeManagers = [];
    vi.useRealTimers();
  });

  it('syncKeys opens spot and futures streams per active key (mainnet & testnet URLs)', async () => {
    const box = createSecretBox(encryptionKey);
    const mainnetKey = await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Mainnet Key',
      api_key: 'main-api-key',
      api_secret: 'main-secret',
      can_trade_spot: true,
      can_trade_futures: true,
      is_testnet: false,
      is_active: true,
    });
    const testnetKey = await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Testnet Key',
      api_key: 'test-api-key',
      api_secret: 'test-secret',
      can_trade_spot: true,
      can_trade_futures: true,
      is_testnet: true,
      is_active: true,
    });
    await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Inactive Key',
      api_key: 'inactive-api-key',
      api_secret: 'inactive-secret',
      is_active: false,
    });

    let keyCounter = 0;
    const fakeBinance = createFakeBinance({
      'POST /fapi/v1/listenKey': () => ({ listenKey: `fut_lk_${++keyCounter}` }),
      'POST /api/v3/userDataStream': () => ({ listenKey: `spot_lk_${++keyCounter}` }),
      'PUT /fapi/v1/listenKey': () => ({}),
      'PUT /api/v3/userDataStream': () => ({}),
    });

    const sockets: FakeWebSocket[] = [];
    const apiClient = makeFakeSink();

    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: apiClient,
      log: silentLog,
      useSpotWsApi: false,
      spotListenKeyLegacy: true,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();

    // 2 active keys x (FUTURES + SPOT) = 4 streams; inactive key skipped
    expect(sockets).toHaveLength(4);
    const urls = sockets.map((s) => s.url);
    expect(urls).toContain(`${BINANCE_USER_STREAM_WS_URLS.mainnet.FUTURES}/fut_lk_1`);
    expect(urls).toContain(`${BINANCE_USER_STREAM_WS_URLS.mainnet.SPOT}/spot_lk_2`);
    expect(urls).toContain(`${BINANCE_USER_STREAM_WS_URLS.testnet.FUTURES}/fut_lk_3`);
    expect(urls).toContain(`${BINANCE_USER_STREAM_WS_URLS.testnet.SPOT}/spot_lk_4`);

    const st = manager.status();
    expect(st.activeStreamsCount).toBe(4);
    expect(st.activeStreams.map((s) => s.key).sort()).toEqual([
      `FUTURES:${mainnetKey.id}`,
      `FUTURES:${testnetKey.id}`,
      `SPOT:${mainnetKey.id}`,
      `SPOT:${testnetKey.id}`,
    ]);

    // Second syncKeys with no DB changes opens no duplicate streams
    await manager.syncKeys();
    expect(sockets).toHaveLength(4);
  });

  it('removed or deactivated key stream is closed without calling closeListenKey', async () => {
    const box = createSecretBox(encryptionKey);
    const key1 = await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Key 1',
      api_key: 'k1',
      api_secret: 's1',
      can_trade_spot: true,
      can_trade_futures: true,
      is_active: true,
    });
    const key2 = await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Key 2',
      api_key: 'k2',
      api_secret: 's2',
      can_trade_spot: false,
      can_trade_futures: true,
      is_active: true,
    });

    const fakeBinance = createFakeBinance({
      'POST /fapi/v1/listenKey': () => ({ listenKey: 'lk-f' }),
      'POST /api/v3/userDataStream': () => ({ listenKey: 'lk-s' }),
    });

    const socketsByUrl = new Map<string, FakeWebSocket[]>();
    const allSockets: FakeWebSocket[] = [];
    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: makeFakeSink(),
      log: silentLog,
      useSpotWsApi: false,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        allSockets.push(ws);
        const list = socketsByUrl.get(url) ?? [];
        list.push(ws);
        socketsByUrl.set(url, list);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();
    expect(manager.status().activeStreamsCount).toBe(3); // key1: F+S, key2: F

    // Deactivate key1 and delete key2
    await updateKey(client.db, USER_ID, key1.id, { is_active: false });
    await deleteKey(client.db, USER_ID, key2.id);

    await manager.syncKeys();

    expect(manager.status().activeStreamsCount).toBe(0);
    expect(allSockets.every((ws) => ws.terminated)).toBe(true);
    // CRITICAL: zero DELETE calls to closeListenKey
    const deleteCalls = fakeBinance.calls.filter((c) => c.method === 'DELETE');
    expect(deleteCalls).toHaveLength(0);
  });

  it('stopAll terminates all WebSockets and does not call closeListenKey', async () => {
    const box = createSecretBox(encryptionKey);
    await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'StopAll Key',
      api_key: 'k-stop',
      api_secret: 's-stop',
      can_trade_spot: true,
      can_trade_futures: true,
      is_active: true,
    });

    const fakeBinance = createFakeBinance({
      'POST /fapi/v1/listenKey': () => ({ listenKey: 'lk-fut' }),
      'POST /api/v3/userDataStream': () => ({ listenKey: 'lk-spot' }),
      'DELETE /fapi/v1/listenKey': () => {
        throw new Error('closeListenKey must never be called');
      },
      'DELETE /api/v3/userDataStream': () => {
        throw new Error('closeListenKey must never be called');
      },
    });

    const sockets: FakeWebSocket[] = [];
    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: makeFakeSink(),
      log: silentLog,
      useSpotWsApi: false,
      spotListenKeyLegacy: true,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();
    expect(sockets).toHaveLength(2);

    await manager.stopAll();

    expect(sockets.every((s) => s.terminated)).toBe(true);
    expect(manager.status().activeStreamsCount).toBe(0);
    expect(fakeBinance.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });

  it('keepalive runs every 30 min (fake timers) and listenKeyExpired reconnects', async () => {
    const box = createSecretBox(encryptionKey);
    await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'KeepAlive Key',
      api_key: 'k-ka',
      api_secret: 's-ka',
      can_trade_spot: true,
      can_trade_futures: true,
      is_active: true,
    });

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });

    let lkSeq = 0;
    const keepAliveCalls: Array<{ market: string; listenKey: string }> = [];
    const fakeBinance = createFakeBinance({
      'POST /fapi/v1/listenKey': () => ({ listenKey: `fut-${++lkSeq}` }),
      'POST /api/v3/userDataStream': () => ({ listenKey: `spot-${++lkSeq}` }),
      'PUT /fapi/v1/listenKey': (p) => {
        keepAliveCalls.push({ market: 'FUTURES', listenKey: p.listenKey });
        return {};
      },
      'PUT /api/v3/userDataStream': (p) => {
        keepAliveCalls.push({ market: 'SPOT', listenKey: p.listenKey });
        return {};
      },
    });

    const sockets: FakeWebSocket[] = [];
    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: makeFakeSink(),
      log: silentLog,
      useSpotWsApi: false,
      spotListenKeyLegacy: true,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();
    expect(sockets).toHaveLength(2);
    sockets.forEach((s) => s.simulateOpen());

    // Advance 30 min in 5-min increments simulating Binance WS pings (so 10-min watchdog stays happy)
    const stepMs = 5 * 60 * 1000;
    for (let elapsed = 0; elapsed < DEFAULT_KEEPALIVE_INTERVAL_MS; elapsed += stepMs) {
      await vi.advanceTimersByTimeAsync(stepMs);
      sockets.forEach((s) => {
        if (!s.terminated) s.emit('ping');
      });
    }

    expect(keepAliveCalls).toHaveLength(2);
    expect(keepAliveCalls).toEqual(
      expect.arrayContaining([
        { market: 'FUTURES', listenKey: 'fut-1' },
        { market: 'SPOT', listenKey: 'spot-2' },
      ]),
    );
    expect(sockets[0].pongCount).toBeGreaterThan(0);

    // Advance another 30 min -> 2nd keepalive cycle
    for (let elapsed = 0; elapsed < DEFAULT_KEEPALIVE_INTERVAL_MS; elapsed += stepMs) {
      await vi.advanceTimersByTimeAsync(stepMs);
      sockets.forEach((s) => {
        if (!s.terminated) s.emit('ping');
      });
    }
    expect(keepAliveCalls).toHaveLength(4);

    // listenKeyExpired on futures socket -> tears down old socket and opens new one with fresh listenKey
    sockets[0].simulateMessage({ e: 'listenKeyExpired', E: Date.now() });
    await vi.advanceTimersByTimeAsync(0);

    expect(sockets[0].terminated).toBe(true);
    expect(sockets).toHaveLength(3);
    expect(sockets[2].url).toContain('fut-3');
  });

  it('reconnects with exponential backoff on WS close and restarts on keepalive -1125 error', async () => {
    const box = createSecretBox(encryptionKey);
    await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Reconnect Key',
      api_key: 'k-rec',
      api_secret: 's-rec',
      can_trade_spot: false,
      can_trade_futures: true,
      is_active: true,
    });

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });

    let postCount = 0;
    let failNextPost = false;
    const fakeBinance = createFakeBinance({
      'POST /fapi/v1/listenKey': () => {
        postCount++;
        if (failNextPost) {
          failNextPost = false;
          throw new Error('temporary network error');
        }
        return { listenKey: `lk-${postCount}` };
      },
      'PUT /fapi/v1/listenKey': () => {
        const err = new Error('This listenKey does not exist.') as Error & {
          code?: number;
          status?: number;
        };
        err.code = -1125;
        err.status = 400;
        throw err;
      },
    });

    const sockets: FakeWebSocket[] = [];
    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: makeFakeSink(),
      log: silentLog,
      useSpotWsApi: false,
      reconnectDelayMs: 5000,
      keepAliveIntervalMs: 1000,
      watchdogIntervalMs: 60_000,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();
    expect(sockets).toHaveLength(1);
    sockets[0].simulateOpen();

    // Unexpected close -> schedules 5s reconnect; make that attempt fail -> schedules 10s reconnect
    failNextPost = true;
    sockets[0].simulateClose(1006, 'dropped');
    await vi.advanceTimersByTimeAsync(4999);
    expect(postCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1); // 5s -> post #2 fails, schedules 10s
    expect(postCount).toBe(2);
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(9999);
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1); // 10s -> post #3 succeeds -> socket #2
    expect(postCount).toBe(3);
    expect(sockets).toHaveLength(2);
    sockets[1].simulateOpen();

    // Next keepalive (1s) returns -1125 -> immediately tears down and reconnects with post #4 -> socket #3
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets[1].terminated).toBe(true);
    expect(postCount).toBe(4);
    expect(sockets).toHaveLength(3);
    expect(sockets[2].url).toContain('lk-4');
  });

  it('debounces partial ENTRY_FILLED for 1.5s and emits immediately without duplicate on FILLED', async () => {
    const box = createSecretBox(encryptionKey);
    await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Debounce Key',
      api_key: 'k-deb',
      api_secret: 's-deb',
      can_trade_spot: false,
      can_trade_futures: true,
      is_active: true,
    });

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });

    const fakeBinance = createFakeBinance({
      'POST /fapi/v1/listenKey': () => ({ listenKey: 'lk-deb' }),
    });

    const sockets: FakeWebSocket[] = [];
    const apiClient = makeFakeSink();
    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: apiClient,
      log: silentLog,
      useSpotWsApi: false,
      partialDebounceMs: 1500,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();
    const ws = sockets[0];
    ws.simulateOpen();

    // Partial entry fill -> debounced
    ws.simulateMessage({
      e: 'ORDER_TRADE_UPDATE',
      E: Date.now(),
      o: {
        s: 'ETHUSDT',
        c: 'alert2trade_e1',
        S: 'BUY',
        o: 'LIMIT',
        ot: 'LIMIT',
        q: '1.0',
        p: '3000',
        ap: '3000',
        l: '0.4',
        z: '0.4',
        X: 'PARTIALLY_FILLED',
        x: 'TRADE',
        i: 7001,
        R: false,
        cp: false,
        ps: 'LONG',
        rp: '0',
        n: '0.5',
        N: 'USDT',
      },
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(apiClient.streamEvents).toHaveLength(0);

    // Full fill arrives at 500ms -> cancels debounce, emits once with cumulative fee (0.5 + 0.7 = 1.2)
    ws.simulateMessage({
      e: 'ORDER_TRADE_UPDATE',
      E: Date.now(),
      o: {
        s: 'ETHUSDT',
        c: 'alert2trade_e1',
        S: 'BUY',
        o: 'LIMIT',
        ot: 'LIMIT',
        q: '1.0',
        p: '3000',
        ap: '3000',
        l: '0.6',
        z: '1.0',
        X: 'FILLED',
        x: 'TRADE',
        i: 7001,
        R: false,
        cp: false,
        ps: 'LONG',
        rp: '0',
        n: '0.7',
        N: 'USDT',
      },
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(apiClient.streamEvents).toHaveLength(1);
    expect(apiClient.streamEvents[0]).toMatchObject({
      action: 'ENTRY_FILLED',
      orderId: '7001',
      commission: '1.2',
      commissionUsdt: '1.2',
    });
  });

  it('event forwarded to apiClient (including cumulative partial fill stats & ACCOUNT_UPDATE delay)', async () => {
    const box = createSecretBox(encryptionKey);
    const keyRow = await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Event Key',
      api_key: 'k-ev',
      api_secret: 's-ev',
      can_trade_spot: false,
      can_trade_futures: true,
      is_active: true,
    });

    const fakeBinance = createFakeBinance({
      'POST /fapi/v1/listenKey': () => ({ listenKey: 'lk-ev' }),
    });

    const sockets: FakeWebSocket[] = [];
    const apiClient = makeFakeSink();

    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: apiClient,
      log: silentLog,
      bnb: { price: () => 600 },
      useSpotWsApi: false,
      accountUpdateDelayMs: 20,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0];
    ws.simulateOpen();

    // 1. Entry fill -> forwarded immediately
    ws.simulateMessage({
      e: 'ORDER_TRADE_UPDATE',
      E: 1700000000000,
      o: {
        s: 'BTCUSDT',
        c: 'alert2trade_1',
        S: 'BUY',
        o: 'MARKET',
        ot: 'MARKET',
        q: '0.1',
        p: '0',
        ap: '50000',
        l: '0.1',
        z: '0.1',
        X: 'FILLED',
        x: 'TRADE',
        i: 5001,
        R: false,
        cp: false,
        ps: 'LONG',
        rp: '0',
        n: '0.005',
        N: 'BNB',
      },
    });

    // 2. Exit TP split into PARTIALLY_FILLED (ignored, stats accumulated) + FILLED (cumulative emitted)
    ws.simulateMessage({
      e: 'ORDER_TRADE_UPDATE',
      E: 1700000001000,
      o: {
        s: 'BTCUSDT',
        c: 'alert2trade_tp',
        S: 'SELL',
        o: 'LIMIT',
        ot: 'LIMIT',
        q: '0.1',
        p: '51000',
        ap: '51000',
        l: '0.04',
        z: '0.04',
        X: 'PARTIALLY_FILLED',
        x: 'TRADE',
        i: 5002,
        R: true,
        cp: false,
        ps: 'LONG',
        rp: '40',
        n: '0.01',
        N: 'BNB',
      },
    });
    ws.simulateMessage({
      e: 'ORDER_TRADE_UPDATE',
      E: 1700000002000,
      o: {
        s: 'BTCUSDT',
        c: 'alert2trade_tp',
        S: 'SELL',
        o: 'LIMIT',
        ot: 'LIMIT',
        q: '0.1',
        p: '51000',
        ap: '51000',
        l: '0.06',
        z: '0.1',
        X: 'FILLED',
        x: 'TRADE',
        i: 5002,
        R: true,
        cp: false,
        ps: 'LONG',
        rp: '60',
        n: '0.015',
        N: 'BNB',
      },
    });

    // 3. ACCOUNT_UPDATE position zero -> forwarded after short delay
    ws.simulateMessage({
      e: 'ACCOUNT_UPDATE',
      E: 1700000003000,
      a: {
        m: 'ORDER',
        P: [{ s: 'BTCUSDT', pa: '0', ep: '0', up: '0', ps: 'LONG' }],
      },
    });

    await new Promise((r) => setTimeout(r, 80));

    expect(apiClient.streamEvents).toHaveLength(3);
    expect(apiClient.streamEvents[0]).toMatchObject({
      source: 'binance_stream',
      accountId: keyRow.id,
      market: 'FUTURES',
      action: 'ENTRY_FILLED',
      symbol: 'BTCUSDT',
      commissionAsset: 'BNB',
      commissionUsdt: '3',
    });
    expect(apiClient.streamEvents[1]).toMatchObject({
      source: 'binance_stream',
      accountId: keyRow.id,
      action: 'TP_FILLED',
      orderId: '5002',
      realizedPnl: '100',
      commission: '0.025',
      commissionUsdt: '15',
      netPnl: '85',
    });
    expect((apiClient.streamEvents[1].rawOrder as any)._streamCalc).toEqual({
      realizedPnl: 100,
      commissionUsdt: 15,
      commissionRaw: 0.025,
      commissionAsset: 'BNB',
      isManual: false,
    });
    expect(apiClient.streamEvents[2]).toMatchObject({
      source: 'binance_stream',
      accountId: keyRow.id,
      action: 'POSITION_CLOSED',
      symbol: 'BTCUSDT',
      positionSide: 'LONG',
    });
  });

  it('opens the spot stream over WS-API with signed userDataStream.subscribe.signature', async () => {
    const box = createSecretBox(encryptionKey);
    const keyRow = await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Spot Sub Key',
      api_key: 'spot-sub-key',
      api_secret: 'spot-sub-secret',
      can_trade_spot: true,
      can_trade_futures: false,
      is_testnet: true,
      is_active: true,
    });
    const sockets: FakeWebSocket[] = [];
    const fakeBinance = createFakeBinance({}); // Must NOT call REST listenKey for spot
    const apiClient = makeFakeSink();
    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: fakeBinance,
      sink: apiClient,
      log: silentLog,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);

    await manager.syncKeys();
    expect(fakeBinance.calls).toHaveLength(0);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe(BINANCE_SPOT_WS_API_URLS.testnet);

    sockets[0].simulateOpen();
    expect(manager.status().activeStreams[0].connected).toBe(false); // Not connected until acknowledged
    const req = JSON.parse(sockets[0].sent[0]);
    expect(req.method).toBe('userDataStream.subscribe.signature');
    const { apiKey, timestamp, signature } = req.params;
    expect(apiKey).toBe('spot-sub-key');
    const expected = createHmac('sha256', 'spot-sub-secret').update(`apiKey=spot-sub-key&timestamp=${timestamp}`).digest('hex');
    expect(signature).toBe(expected);

    sockets[0].simulateMessage({ id: req.id, status: 200, result: { subscriptionId: 0 } });
    expect(manager.status().activeStreams[0].connected).toBe(true);
    expect(manager.status().activeStreams[0].accountId).toBe(keyRow.id);
  });

  it('terminates the socket if the spot subscription is rejected', async () => {
    const box = createSecretBox(encryptionKey);
    await createKey(client.db, box, {
      user_id: USER_ID,
      label: 'Spot Bad',
      api_key: 'bad',
      api_secret: 'bad',
      can_trade_spot: true,
      can_trade_futures: false,
      is_active: true,
    });
    const sockets: FakeWebSocket[] = [];
    const manager = createStreamManager({
      db: client.db,
      box: createSecretBox(encryptionKey),
      binance: createFakeBinance({}),
      sink: makeFakeSink(),
      log: silentLog,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    activeManagers.push(manager);
    await manager.syncKeys();
    expect(sockets[0].url).toBe(BINANCE_SPOT_WS_API_URLS.testnet);
    sockets[0].simulateOpen();
    const req = JSON.parse(sockets[0].sent[0]);
    sockets[0].simulateMessage({ id: req.id, status: 401, error: { code: -2015, msg: 'Invalid API-key' } });
    expect(sockets[0].terminated).toBe(true);
  });
});

describe('createEventSink', () => {
  const ev = { source: 'binance_stream', accountId: 1, market: 'SPOT', action: 'SL_FILLED', symbol: 'BTCUSDT' };

  it('retries transient errors 3 times (500, 1000, 2000 ms)', async () => {
    const delays: number[] = [];
    const handle = vi.fn().mockRejectedValue(new Error('db'));
    await createEventSink(handle, silentLog, async (ms) => void delays.push(ms)).sendStreamEvent(ev);
    expect(handle).toHaveBeenCalledTimes(4);
    expect(delays).toEqual([500, 1000, 2000]);
  });

  it('does not retry rejected events', async () => {
    const handle = vi.fn().mockRejectedValue(new AppError('TRADE', 'yok', 400));
    await createEventSink(handle, silentLog, async () => {}).sendStreamEvent(ev);
    expect(handle).toHaveBeenCalledTimes(1);
  });
});

describe('createBnbTracker', () => {
  it('updates BNBUSDT price and keeps fallback on error', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ symbol: 'BNBUSDT', price: '712.50' }), { status: 200 }),
      )
      .mockRejectedValueOnce(new Error('network timeout'));

    const tracker = createBnbTracker(silentLog, { fetch: fetchMock });
    expect(tracker.price()).toBe(DEFAULT_BNB_PRICE);

    await tracker.updatePrice();
    expect(tracker.price()).toBe(712.5);
    expect(tracker.convertToUsdt('0.01', 'BNB')).toBeCloseTo(7.125);
    expect(tracker.convertToUsdt('2.5', 'USDT')).toBe(2.5);

    // Failed refresh keeps last known price
    await tracker.updatePrice();
    expect(tracker.price()).toBe(712.5);
    tracker.stop();
  });
});
