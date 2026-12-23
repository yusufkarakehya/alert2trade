/**
 * Node/TS port of stream-service/stream-manager.js and index.js.
 *
 * Reads active Binance API keys directly from the DB, opens SPOT and FUTURES
 * user data streams per key, renews listenKeys every 30 minutes, normalizes
 * events and forwards them to the API in order via per-symbol queues.
 *
 * CRITICAL RULE (design §8, Shutdown)
 * NEVER call `closeListenKey` on shutdown or key removal.
 * Only close the WebSocket and stop timers.
 */
import WebSocket from 'ws';
import { BinanceError, type BinanceClient } from '../binance/client.js';
import {
  BINANCE_SPOT_WS_API_URLS,
  createListenKey as defaultCreateListenKey,
  keepAlive as defaultKeepAlive,
} from '../binance/userStream.js';
import { signPayload } from '../binance/sign.js';
import type { Db } from '../db/client.js';
import { getCreds, listActiveKeys, type SecretOpener } from '../db/repos/apiKeys.js';
import { listEvents } from '../db/repos/events.js';
import { getSettings } from '../db/repos/settings.js';
import { findPositions, updatePosition } from '../db/repos/positions.js';
import type { Logger } from '../log.js';
import { withKeyLock } from '../trading/lock.js';
import { findMissedSpotFills, spotState } from '../trading/ownOrders.js';
import type { ApiCreds, Market, StreamEvent } from '../trading/types.js';
import type { StreamEventSink } from './eventSink.js';
import { convertFeeToUsdt, DEFAULT_BNB_PRICE, spotFeeToUsdt, type BnbTracker } from './bnb.js';
import {
  isExitOrder,
  isManualOrder,
  normalizeEvents,
  type StreamCalcMeta,
} from './normalize.js';

export const BINANCE_USER_STREAM_WS_URLS = {
  mainnet: {
    FUTURES: 'wss://fstream.binance.com/private/ws',
    SPOT: 'wss://stream.binance.com:9443/ws',
  },
  testnet: {
    FUTURES: 'wss://stream.binancefuture.com/ws',
    SPOT: 'wss://demo-stream.binance.com/ws',
  },
} as const;

export const DEFAULT_KEEPALIVE_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const KEEPALIVE_RETRY_DELAY_MS = 60 * 1000;
export const DEFAULT_RECONNECT_DELAY_MS = 5000;
export const MAX_RECONNECT_DELAY_MS = 120_000;
export const DEFAULT_WATCHDOG_INTERVAL_MS = 60 * 1000;
export const DEFAULT_WATCHDOG_SILENT_LIMIT_MS = 10 * 60 * 1000;
export const DEFAULT_PARTIAL_DEBOUNCE_MS = 1500;
export const DEFAULT_ACCOUNT_UPDATE_DELAY_MS = 300;
const STATS_CLEANUP_DELAY_MS = 10_000;

const WS_READY_STATE_OPEN = 1;

export interface StreamSocket {
  readonly readyState: number;
  on(event: string, listener: (...args: any[]) => void): unknown;
  pong?(): void;
  send?(data: string): void;
  terminate(): void;
  removeAllListeners(): unknown;
}

export interface StreamStatusItem {
  key: string;
  accountId: number;
  market: Market;
  isTestnet: boolean;
  connected: boolean;
  reconnectAttempts: number;
}

export interface StreamManagerStatus {
  activeStreamsCount: number;
  activeStreams: StreamStatusItem[];
}

export interface StreamManager {
  syncKeys(): Promise<void>;
  syncAllFutures(): Promise<void>;
  syncAllSpot(): Promise<void>;
  restart(): Promise<void>;
  stopAll(): Promise<void>;
  status(): StreamManagerStatus;
}

export interface CreateStreamManagerOptions {
  db: Db;
  box: SecretOpener;
  /** Ignore manual entry orders. Defaults to `true`. */
  ignoreManual?: boolean;
  binance: BinanceClient;
  sink: StreamEventSink;
  log: Logger;
  now?: () => number;
  bnb?: Pick<BnbTracker, 'price'>;
  /**
   * Use WS-API to create/renew Spot listenKeys (legacy stream-service/binance-api.js behavior).
   * Defaults to `true`.
   */
  useSpotWsApi?: boolean;
  /** Custom Spot WS-API URL for tests (otherwise selects mainnet/testnet automatically). */
  spotWsApiUrl?: string;
  /** Legacy tests only. Spot listenKeys no longer work on Binance. */
  spotListenKeyLegacy?: boolean;
  createListenKey?: (creds: ApiCreds, market: Market) => Promise<string>;
  keepAliveListenKey?: (creds: ApiCreds, market: Market, listenKey: string) => Promise<void>;
  createWebSocket?: (url: string) => StreamSocket;
  keepAliveIntervalMs?: number;
  reconnectDelayMs?: number;
  watchdogIntervalMs?: number;
  watchdogSilentLimitMs?: number;
  partialDebounceMs?: number;
  accountUpdateDelayMs?: number;
  /** Syncs the futures position against our exchange orders (called under lock). */
  syncFutures?: (creds: ApiCreds, positionId: number) => Promise<unknown>;
  /** Reconciliation found an open spot position without TP/SL on the exchange. */
  onUnprotected?: (positionId: number) => Promise<void> | void;
  /** The stop for a spot position reported as unprotected is visible on the exchange again. */
  onProtected?: (positionId: number) => Promise<void> | void;
  /** Check for missed fills and closes on connection. Defaults to `true`. */
  reconcileOnConnect?: boolean;
  /**
   * Concurrent streams per batch and delay between batches at worker startup.
   * Each stream costs 1 weight for listenKey and 5 for reconciliation. Starting hundreds
   * at once exceeds 2400/min. Default 10 streams per 2 s (upper bound ~1800 weight/min).
   */
  startBatchSize?: number;
  startBatchDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface OrderTradeStats {
  realizedPnl: number;
  commissionUsdt: number;
  commissionRaw: number;
  commissionAsset: string;
  sentRealizedPnl: number;
  sentCommissionUsdt: number;
  sentCommissionRaw: number;
}

const SPOT_SUBSCRIBE_REQ_ID = 'spot-subscribe';

/**
 * Spot user stream. Binance removed spot listenKeys (REST 410, WS-API userDataStream.start).
 * Sign `userDataStream.subscribe.signature` over WS-API. Events arrive on the same connection
 * as `{ subscriptionId, event }`. Sign alphabetically sorted `k=v&...` parameters with `signPayload`.
 */
export function buildSpotSubscribeRequest(creds: ApiCreds, timestamp: number): string {
  const params: Record<string, string | number> = { apiKey: creds.apiKey, timestamp };
  const payload = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  const signature = signPayload(creds.apiSecret, payload);
  return JSON.stringify({
    id: SPOT_SUBSCRIBE_REQ_ID,
    method: 'userDataStream.subscribe.signature',
    params: { ...params, signature },
  });
}

function spotWsApiUrl(isTestnet: boolean, override?: string): string {
  if (override) return override;
  return isTestnet ? BINANCE_SPOT_WS_API_URLS.testnet : BINANCE_SPOT_WS_API_URLS.mainnet;
}

function getWsBaseUrl(market: Market, isTestnet: boolean): string {
  const envUrls = isTestnet
    ? BINANCE_USER_STREAM_WS_URLS.testnet
    : BINANCE_USER_STREAM_WS_URLS.mainnet;
  return market === 'FUTURES' ? envUrls.FUTURES : envUrls.SPOT;
}

function isKeyDeadError(err: unknown): boolean {
  if (err instanceof BinanceError) {
    return err.status === 400 || err.status === 404 || err.code === -1125;
  }
  if (err && typeof err === 'object') {
    const e = err as {
      status?: number;
      code?: number;
      response?: { status?: number; data?: { code?: number } };
    };
    if (e.status === 400 || e.status === 404 || e.code === -1125) return true;
    if (
      e.response &&
      (e.response.status === 400 ||
        e.response.status === 404 ||
        e.response.data?.code === -1125)
    ) {
      return true;
    }
  }
  return false;
}

interface UserStreamConfig {
  creds: ApiCreds;
  market: Market;
  ignoreManual: boolean;
  log: Logger;
  now: () => number;
  getBnbPrice: () => number;
  createListenKey: (creds: ApiCreds, market: Market) => Promise<string>;
  keepAliveListenKey: (creds: ApiCreds, market: Market, listenKey: string) => Promise<void>;
  createWebSocket: (url: string) => StreamSocket;
  /** Spot WS-API subscription (uses legacy listenKey flow if omitted). */
  spotSubscribe?: { url?: string };
  onEvent: (ev: StreamEvent) => void;
  /** Called on every connection (startup and reconnect) to reconcile missed events. */
  onConnected?: (creds: ApiCreds, market: Market) => void;
  keepAliveIntervalMs: number;
  reconnectDelayMs: number;
  watchdogIntervalMs: number;
  watchdogSilentLimitMs: number;
  partialDebounceMs: number;
  accountUpdateDelayMs: number;
}

class UserStream {
  public readonly creds: ApiCreds;
  public readonly market: Market;
  public reconnectAttempts = 0;

  private readonly cfg: UserStreamConfig;
  private listenKey: string | null = null;
  private ws: StreamSocket | null = null;
  private connected = false;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivityTime: number;
  private readonly partialDebounce = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly orderTradeStats = new Map<string, OrderTradeStats>();
  private isClosing = false;

  constructor(cfg: UserStreamConfig) {
    this.cfg = cfg;
    this.creds = cfg.creds;
    this.market = cfg.market;
    this.lastActivityTime = cfg.now();
  }

  public isConnected(): boolean {
    return this.connected;
  }

  private tag(): string {
    return `[${this.market}:${this.creds.id}]`;
  }

  public async start(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.isClosing = false;
    this.cfg.log.info(
      { market: this.market, accountId: this.creds.id, isTestnet: this.creds.isTestnet },
      `[StreamManager] ${this.tag()} Starting stream...`,
    );

    if (this.usesSpotSubscribe()) {
      this.connectWebSocket();
      this.startWatchdog();
      return;
    }

    try {
      const generatedKey = await this.cfg.createListenKey(this.creds, this.market);

      // Avoid an orphan socket if stop() ran while awaiting createListenKey.
      // Design §8 forbids calling closeListenKey.
      if (this.isClosing) {
        this.cfg.log.info(
          { market: this.market, accountId: this.creds.id },
          `[StreamManager] ${this.tag()} Stop requested during startup, socket not opened (listenKey not closed).`,
        );
        return;
      }

      this.listenKey = generatedKey;
      this.cfg.log.info(
        { market: this.market, accountId: this.creds.id },
        `[StreamManager] ${this.tag()} ListenKey active: ${this.listenKey.substring(0, 12)}...`,
      );

      this.connectWebSocket();
      this.startKeepAlive();
      this.startWatchdog();
    } catch (err) {
      if (this.isClosing) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.cfg.log.error(
        { market: this.market, accountId: this.creds.id, err },
        `[StreamManager] ${this.tag()} Startup error: ${msg}`,
      );
      this.scheduleReconnect();
    }
  }

  private usesSpotSubscribe(): boolean {
    return this.market === 'SPOT' && !!this.cfg.spotSubscribe;
  }

  private markConnected(): void {
    this.connected = true;
    this.reconnectAttempts = 0;
    this.lastActivityTime = this.cfg.now();
    this.cfg.log.info(
      { market: this.market, accountId: this.creds.id },
      `[StreamWS] ${this.tag()} WebSocket connected`,
    );
    this.cfg.onConnected?.(this.creds, this.market);
  }

  private connectWebSocket(): void {
    const spotApi = this.usesSpotSubscribe();
    let wsUrl: string;
    if (spotApi) {
      wsUrl = spotWsApiUrl(this.creds.isTestnet, this.cfg.spotSubscribe?.url);
      this.cfg.log.info(
        { market: this.market, accountId: this.creds.id, baseUrl: wsUrl },
        `[StreamWS] ${this.tag()} Connecting to WS-API (signed subscription) -> ${wsUrl}`,
      );
    } else {
      const baseWsUrl = getWsBaseUrl(this.market, this.creds.isTestnet);
      const cleanBase = baseWsUrl.endsWith('/') ? baseWsUrl.slice(0, -1) : baseWsUrl;
      wsUrl = `${cleanBase}/${this.listenKey}`;
      this.cfg.log.info(
        { market: this.market, accountId: this.creds.id, baseUrl: cleanBase },
        `[StreamWS] ${this.tag()} Connecting WebSocket -> ${cleanBase}/${(this.listenKey ?? '').substring(0, 8)}...`,
      );
    }

    const ws = this.cfg.createWebSocket(wsUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.lastActivityTime = this.cfg.now();
      if (spotApi) {
        // Mark connected only after subscription confirmation
        ws.send?.(buildSpotSubscribeRequest(this.creds, this.cfg.now()));
        return;
      }
      this.markConnected();
    });

    ws.on('ping', () => {
      this.lastActivityTime = this.cfg.now();
      if (this.ws && this.ws.readyState === WS_READY_STATE_OPEN && typeof this.ws.pong === 'function') {
        this.ws.pong();
      }
    });

    ws.on('message', (raw: WebSocket.RawData | string | Buffer) => {
      this.lastActivityTime = this.cfg.now();
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const data = JSON.parse(text);
        if (spotApi) {
          if (data && data.id === SPOT_SUBSCRIBE_REQ_ID) {
            if (data.status === 200) {
              this.markConnected();
            } else {
              const e = data.error ?? {};
              this.cfg.log.error(
                { market: this.market, accountId: this.creds.id, code: e.code, status: data.status },
                `[StreamWS] ${this.tag()} Spot subscription rejected: ${e.msg ?? data.status}`,
              );
              ws.terminate();
            }
            return;
          }
          if (data && data.event) this.handleMessage(data.event);
          return;
        }
        this.handleMessage(data);
      } catch (err) {
        this.cfg.log.error(
          { market: this.market, accountId: this.creds.id, err },
          `[StreamWS] ${this.tag()} Message parse error`,
        );
      }
    });

    ws.on('close', (code: number, reason: Buffer | string) => {
      const reasonStr =
        reason && reason.toString('utf8') ? reason.toString('utf8') : 'No reason provided';
      this.cfg.log.warn(
        { market: this.market, accountId: this.creds.id, code, reason: reasonStr },
        `[StreamWS] ${this.tag()} WebSocket closed | Code: ${code}, Reason: ${reasonStr}`,
      );
      this.connected = false;
      this.cleanup();
      if (!this.isClosing) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', (err: Error) => {
      this.cfg.log.error(
        { market: this.market, accountId: this.creds.id, err },
        `[StreamWS] ${this.tag()} WebSocket socket error: ${err.message}`,
      );
      if (this.ws) {
        try {
          this.ws.terminate();
        } catch {
          // ignore
        }
      }
    });
  }

  private scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      this.pendingTimers.delete(t);
      fn();
    }, ms);
    this.pendingTimers.add(t);
    return t;
  }

  private updateOrderStats(data: any, bnbPrice: number): void {
    const eventType = String(data.e);

    if (eventType === 'ORDER_TRADE_UPDATE' && data.o && typeof data.o === 'object') {
      const o = data.o;
      const side = String(o.S ?? '');
      const posSide = String(o.ps || 'BOTH');
      const isReduceOnly =
        o.R === true || o.R === 'true' || o.cp === true || o.cp === 'true';
      const isClosePosition = o.cp === true || o.cp === 'true';
      const rawRp = parseFloat(String(o.rp || 0)) || 0;
      const isExit = isExitOrder(
        'FUTURES',
        posSide,
        side,
        isReduceOnly,
        isClosePosition,
        rawRp,
        o.st,
      );
      const isManual = isManualOrder(o.c || '');

      // Keep orders excluded by the manual entry filter out of the in-memory map
      if (this.cfg.ignoreManual && isManual && !isExit) {
        return;
      }

      const orderId = o.i !== undefined && o.i !== null ? String(o.i) : '';
      if (!orderId) return;

      const execType = String(o.x ?? '');
      const rawFee = Math.abs(parseFloat(String(o.n || 0)) || 0);
      if (execType !== 'TRADE' && rawRp === 0 && rawFee === 0) {
        return;
      }

      const feeAsset = String(o.N || 'USDT').toUpperCase();
      const feeUsdt = convertFeeToUsdt(rawFee, feeAsset, bnbPrice);

      let stats = this.orderTradeStats.get(orderId);
      if (!stats) {
        stats = {
          realizedPnl: 0,
          commissionUsdt: 0,
          commissionRaw: 0,
          commissionAsset: feeAsset,
          sentRealizedPnl: 0,
          sentCommissionUsdt: 0,
          sentCommissionRaw: 0,
        };
        this.orderTradeStats.set(orderId, stats);
      }

      stats.realizedPnl += rawRp;
      stats.commissionUsdt += feeUsdt;
      stats.commissionRaw += rawFee;
      stats.commissionAsset = feeAsset;
      return;
    }

    if (eventType === 'executionReport') {
      const side = String(data.S ?? '');
      const isManual = isManualOrder(data.c || '');
      if (this.cfg.ignoreManual && isManual && side === 'BUY') {
        return;
      }

      const orderId = data.i !== undefined && data.i !== null ? String(data.i) : '';
      if (!orderId) return;

      const execType = String(data.x ?? '');
      const rawFee = Math.abs(parseFloat(String(data.n || 0)) || 0);
      if (execType !== 'TRADE' && rawFee === 0) {
        return;
      }

      const feeAsset = String(data.N || 'USDT').toUpperCase();
      const feeUsdt = spotFeeToUsdt(data, bnbPrice);

      let stats = this.orderTradeStats.get(orderId);
      if (!stats) {
        stats = {
          realizedPnl: 0,
          commissionUsdt: 0,
          commissionRaw: 0,
          commissionAsset: feeAsset,
          sentRealizedPnl: 0,
          sentCommissionUsdt: 0,
          sentCommissionRaw: 0,
        };
        this.orderTradeStats.set(orderId, stats);
      }

      stats.commissionUsdt += feeUsdt;
      stats.commissionRaw += rawFee;
      stats.commissionAsset = feeAsset;
    }
  }

  private handleMessage(data: any): void {
    if (!data || typeof data !== 'object' || !data.e) return;

    const eventType = String(data.e);

    if (eventType === 'listenKeyExpired' || eventType === 'eventStreamTerminated') {
      this.cfg.log.warn(
        { market: this.market, accountId: this.creds.id },
        `[StreamWS] ${this.tag()} Received listenKeyExpired notification! Restarting...`,
      );
      this.cleanup();
      if (!this.isClosing) {
        void this.start();
      }
      return;
    }

    const bnbPrice = this.cfg.getBnbPrice();
    this.updateOrderStats(data, bnbPrice);

    const events = normalizeEvents(data, {
      accountId: this.creds.id,
      market: this.market,
      ignoreManual: this.cfg.ignoreManual,
      bnbPrice,
    });

    if (events.length === 0) return;

    for (const ev of events) {
      if (ev.action === 'POSITION_CLOSED') {
        this.scheduleTimer(() => {
          if (this.isClosing) return;
          this.cfg.onEvent(ev);
        }, this.cfg.accountUpdateDelayMs);
        continue;
      }

      const status =
        eventType === 'ORDER_TRADE_UPDATE'
          ? String(data.o?.X ?? '')
          : String(data.X ?? '');
      const orderId = ev.orderId ?? '';

      if (orderId && (status === 'FILLED' || status === 'CANCELED')) {
        this.scheduleTimer(() => {
          this.orderTradeStats.delete(orderId);
        }, STATS_CLEANUP_DELAY_MS);
      }

      if ((ev.action === 'ENTRY_FILLED' || ev.action === 'SYNC') && status === 'PARTIALLY_FILLED') {
        this.dispatchOrDebounce(orderId, true, ev);
      } else if (ev.action === 'ENTRY_FILLED' && status === 'FILLED') {
        this.dispatchOrDebounce(orderId, false, ev);
      } else {
        this.emitOrderPayload(orderId, ev);
      }
    }
  }

  private emitOrderPayload(orderId: string, ev: StreamEvent): void {
    const stats = orderId ? this.orderTradeStats.get(orderId) : undefined;
    if (stats) {
      const deltaRp = stats.realizedPnl - stats.sentRealizedPnl;
      const deltaFeeUsdt = stats.commissionUsdt - stats.sentCommissionUsdt;
      const deltaFeeRaw = stats.commissionRaw - stats.sentCommissionRaw;

      stats.sentRealizedPnl = stats.realizedPnl;
      stats.sentCommissionUsdt = stats.commissionUsdt;
      stats.sentCommissionRaw = stats.commissionRaw;

      ev.commission = String(deltaFeeRaw);
      ev.commissionUsdt = String(deltaFeeUsdt);
      ev.commissionAsset = stats.commissionAsset || ev.commissionAsset;
      if (ev.market === 'FUTURES') {
        ev.realizedPnl = String(deltaRp);
        ev.netPnl = String(deltaRp - deltaFeeUsdt);
      }

      if (ev.rawOrder && typeof ev.rawOrder === 'object') {
        const calc: StreamCalcMeta = {
          realizedPnl: deltaRp,
          commissionUsdt: deltaFeeUsdt,
          commissionRaw: deltaFeeRaw,
          commissionAsset: ev.commissionAsset || '',
          isManual: Boolean(ev.isManual),
        };
        (ev.rawOrder as Record<string, unknown>)._streamCalc = calc;
      }
    }

    this.cfg.onEvent(ev);
  }

  private dispatchOrDebounce(orderId: string, isPartial: boolean, ev: StreamEvent): void {
    const existing = this.partialDebounce.get(orderId);
    if (existing) {
      clearTimeout(existing);
      this.partialDebounce.delete(orderId);
    }

    if (isPartial) {
      const timer = setTimeout(() => {
        this.partialDebounce.delete(orderId);
        if (this.isClosing) return;
        this.emitOrderPayload(orderId, ev);
      }, this.cfg.partialDebounceMs);
      this.partialDebounce.set(orderId, timer);
    } else {
      this.emitOrderPayload(orderId, ev);
    }
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    let consecutiveFailures = 0;

    const tick = (): void => {
      if (this.isClosing || !this.listenKey) return;
      const activeKey = this.listenKey;
      void (async () => {
        try {
          this.cfg.log.info(
            { market: this.market, accountId: this.creds.id },
            `[KeepAlive] ${this.tag()} Refreshing ListenKey...`,
          );
          await this.cfg.keepAliveListenKey(this.creds, this.market, activeKey);
          consecutiveFailures = 0;
        } catch (err) {
          // If we reconnected meanwhile, an old key error must not drop the new stream.
          if (this.isClosing || this.listenKey !== activeKey) return;
          consecutiveFailures++;
          const msg = err instanceof Error ? err.message : String(err);
          this.cfg.log.error(
            { market: this.market, accountId: this.creds.id, consecutiveFailures, err },
            `[KeepAlive] ${this.tag()} ListenKey keep-alive failed (${consecutiveFailures}): ${msg}`,
          );

          if (consecutiveFailures >= 2 || isKeyDeadError(err)) {
            this.cfg.log.warn(
              { market: this.market, accountId: this.creds.id },
              `[KeepAlive] ${this.tag()} ListenKey invalidated, restarting with a fresh key...`,
            );
            this.cleanup();
            if (!this.isClosing) {
              void this.start();
            }
          } else {
            // On transient errors retry in 1 minute instead of waiting 30 (key expires in 60).
            const retry = setTimeout(() => {
              this.pendingTimers.delete(retry);
              tick();
            }, KEEPALIVE_RETRY_DELAY_MS);
            this.pendingTimers.add(retry);
          }
        }
      })();
    };

    this.refreshTimer = setInterval(tick, this.cfg.keepAliveIntervalMs);
  }

  private stopKeepAlive(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.lastActivityTime = this.cfg.now();

    this.watchdogTimer = setInterval(() => {
      if (this.isClosing) return;
      const silentDuration = this.cfg.now() - this.lastActivityTime;
      if (silentDuration > this.cfg.watchdogSilentLimitMs) {
        const silentMinutes = Math.round(silentDuration / 60_000);
        this.cfg.log.warn(
          { market: this.market, accountId: this.creds.id, silentMinutes },
          `[Watchdog] ${this.tag()} No ping/message received for ${silentMinutes} min! Terminating socket...`,
        );
        if (this.ws) {
          try {
            this.ws.terminate();
          } catch {
            // ignore
          }
        }
      }
    }, this.cfg.watchdogIntervalMs);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.isClosing) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectAttempts++;
    const delay = Math.min(
      this.cfg.reconnectDelayMs * Math.pow(2, this.reconnectAttempts - 1),
      MAX_RECONNECT_DELAY_MS,
    );
    this.cfg.log.warn(
      {
        market: this.market,
        accountId: this.creds.id,
        attempt: this.reconnectAttempts,
        delayMs: delay,
      },
      `[Reconnect] ${this.tag()} Reconnecting in ${delay / 1000}s (Attempt: ${this.reconnectAttempts})...`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.isClosing) return;
      void this.start();
    }, delay);
  }

  private cleanup(): void {
    this.stopKeepAlive();
    this.stopWatchdog();
    for (const timer of this.partialDebounce.values()) {
      clearTimeout(timer);
    }
    this.partialDebounce.clear();
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.connected = false;
    if (this.ws) {
      this.ws.removeAllListeners();
      // While CONNECTING, terminate() emits 'error' on the next tick.
      // Without a listener this causes an uncaughtException.
      this.ws.on('error', () => {});
      try {
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  /**
   * Stops the stream. Design §8 forbids calling `closeListenKey`.
   */
  public async stop(): Promise<void> {
    this.isClosing = true;
    this.cleanup();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.orderTradeStats.clear();
    this.cfg.log.info(
      { market: this.market, accountId: this.creds.id },
      `[StreamManager] ${this.tag()} Stream stopped (listenKey not closed).`,
    );
  }
}


export function createStreamManager(opts: CreateStreamManagerOptions): StreamManager {
  const { db, box, binance, sink, log } = opts;
  const now = opts.now ?? Date.now;
  const getBnbPrice = () => opts.bnb?.price() ?? DEFAULT_BNB_PRICE;
  const useSpotWsApi = opts.useSpotWsApi ?? true;
  // Binance removed spot listenKeys. Use signed subscriptions unless a test explicitly supplies the listenKey flow.
  const spotSubscribe = opts.spotListenKeyLegacy ? undefined : { url: opts.spotWsApiUrl };
  const spotWsApiUrl = opts.spotWsApiUrl;

  const createListenKeyFn =
    opts.createListenKey ??
    ((creds: ApiCreds, market: Market) =>
      defaultCreateListenKey(binance, creds, market, {
        useSpotWsApi,
        wsApiUrl: spotWsApiUrl,
      }));

  const keepAliveFn =
    opts.keepAliveListenKey ??
    ((creds: ApiCreds, market: Market, listenKey: string) =>
      defaultKeepAlive(binance, creds, market, listenKey, {
        useSpotWsApi,
        wsApiUrl: spotWsApiUrl,
      }));

  const createWebSocketFn =
    opts.createWebSocket ??
    ((url: string): StreamSocket => new WebSocket(url));

  const keepAliveIntervalMs = opts.keepAliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
  const reconnectDelayMs = opts.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const watchdogIntervalMs = opts.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
  const watchdogSilentLimitMs =
    opts.watchdogSilentLimitMs ?? DEFAULT_WATCHDOG_SILENT_LIMIT_MS;
  const partialDebounceMs = opts.partialDebounceMs ?? DEFAULT_PARTIAL_DEBOUNCE_MS;
  const accountUpdateDelayMs = opts.accountUpdateDelayMs ?? DEFAULT_ACCOUNT_UPDATE_DELAY_MS;

  const streams = new Map<string, UserStream>();
  const eventQueues = new Map<string, Promise<void>>();

  let stopped = false;
  let activeSyncPromise: Promise<void> | null = null;
  let pendingResync = false;

  function enqueueEvent(ev: StreamEvent): void {
    const queueKey = `${ev.accountId}:${ev.symbol || 'ALL'}:${ev.positionSide || 'BOTH'}`;
    const current = eventQueues.get(queueKey) ?? Promise.resolve();

    const next = current
      .then(() => sink.sendStreamEvent(ev))
      .catch((err) => {
        log.error(
          { queueKey, err },
          `[StreamQueue] Queue processing error [${queueKey}]: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        if (eventQueues.get(queueKey) === next) {
          eventQueues.delete(queueKey);
        }
      });

    eventQueues.set(queueKey, next);
  }

  const reconcileOnConnect = opts.reconcileOnConnect ?? true;
  const startBatchSize = Math.max(1, opts.startBatchSize ?? 10);
  const startBatchDelayMs = opts.startBatchDelayMs ?? 2000;
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const reconciling = new Set<number>();
  const reconcilingSpot = new Set<number>();
  const reconcileJobs = new Set<Promise<void>>();

  async function reconcileFutures(creds: ApiCreds): Promise<void> {
    if (reconciling.has(creds.id)) return;
    reconciling.add(creds.id);
    try {
      const positions = await findPositions(db, {
        apiKeyId: creds.id,
        status: 'OPEN',
        marketType: 'FUTURES',
      });
      for (const { id, symbol } of positions) {
        if (stopped) return;
        try {
          await withKeyLock(`${creds.id}:${symbol}`, async () => opts.syncFutures?.(creds, id));
        } catch (err) {
          log.warn(
            { accountId: creds.id, positionId: id, err },
            `[Reconcile] Failed to sync ${symbol} futures position: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      log.warn(
        { accountId: creds.id, err },
        `[Reconcile] Futures reconciliation failed (#${creds.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      reconciling.delete(creds.id);
    }
  }

  /** Finds our spot orders filled while offline and processes them as normal events. */
  async function reconcileSpot(creds: ApiCreds): Promise<void> {
    if (reconcilingSpot.has(creds.id)) return;
    reconcilingSpot.add(creds.id);
    try {
      const open = await findPositions(db, { apiKeyId: creds.id, status: 'OPEN', marketType: 'SPOT' });
      for (const { id, symbol } of open) {
        if (stopped) return;
        try {
          // Lock to avoid mistaking a partially recorded signal in progress for a missed fill.
          await withKeyLock(`${creds.id}:${symbol}`, async () => {
            const [pos] = await findPositions(db, { id, status: 'OPEN' });
            if (!pos) return;
            const events = await listEvents(db, id);
            const { missed, own } = await findMissedSpotFills(
              (c, method, market, path, params) => binance.signed(c, market, method, path, params),
              (amount, asset) => convertFeeToUsdt(amount, asset, getBnbPrice()),
              creds,
              pos,
              events,
            );
            for (const ev of missed) {
              log.warn({ positionId: id, orderId: ev.orderId }, `[Reconcile] ${symbol}: processing missed fill (${ev.action})`);
              enqueueEvent(ev);
            }
            if (missed.length > 0) return;
            const state = spotState(pos, events, own, now());
            if (state === 'ghost') {
              log.warn({ positionId: id }, `[Reconcile] ${symbol}: entry order not found on the exchange, record closed`);
              await updatePosition(db, id, { status: 'FAILED', close_reason: 'ERROR' });
              return;
            }
            const last = (type: string) => events.map((e) => e.event_type).lastIndexOf(type);
            const reported = last('PROTECTION_FAILED') > last('PROTECTION_SET');
            if (state === 'unprotected' && !reported) await opts.onUnprotected?.(id);
            if (state === 'protected' && reported) await opts.onProtected?.(id);
          });
        } catch (err) {
          log.warn(
            { accountId: creds.id, positionId: id, err },
            `[Reconcile] Spot reconciliation failed (${symbol}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      log.warn(
        { accountId: creds.id, err },
        `[Reconcile] Spot reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      reconcilingSpot.delete(creds.id);
    }
  }

  function makeStream(creds: ApiCreds, market: Market): UserStream {
    return new UserStream({
      creds,
      market,
      ignoreManual: opts.ignoreManual ?? true,
      log,
      now,
      getBnbPrice,
      createListenKey: createListenKeyFn,
      keepAliveListenKey: keepAliveFn,
      createWebSocket: createWebSocketFn,
      spotSubscribe,
      onEvent: enqueueEvent,
      onConnected: (c, m) => {
        if (!reconcileOnConnect || stopped) return;
        const job = m === 'FUTURES' ? reconcileFutures(c) : reconcileSpot(c);
        reconcileJobs.add(job);
        void job.finally(() => reconcileJobs.delete(job));
      },
      keepAliveIntervalMs,
      reconnectDelayMs,
      watchdogIntervalMs,
      watchdogSilentLimitMs,
      partialDebounceMs,
      accountUpdateDelayMs,
    });
  }

  async function runSyncOnce(): Promise<void> {
    if (stopped) return;

    const activeRows = await listActiveKeys(db);
    const { futuresEnabled } = await getSettings(db);
    if (stopped) return;

    const desiredKeys = new Set<string>();
    const startPromises: Promise<void>[] = [];

    for (const row of activeRows) {
      if (!row.id || !row.api_key) continue;

      let creds: ApiCreds | null = null;
      try {
        creds = await getCreds(db, row.id, box);
      } catch (err) {
        log.error(
          { accountId: row.id, err },
          `[StreamManager] Failed to decrypt API secret, skipping key (#${row.id})`,
        );
        continue;
      }
      if (!creds) continue;

      const markets: Market[] = [];
      // The stream must run whenever trading is allowed or a position is open.
      const hasFutures = async () =>
        (await findPositions(db, { apiKeyId: row.id, status: 'OPEN', marketType: 'FUTURES' })).length > 0;
      if (row.can_trade_futures || futuresEnabled || (await hasFutures())) {
        markets.push('FUTURES');
      }
      if (row.can_trade_spot === true) {
        markets.push('SPOT');
      }

      for (const market of markets) {
        const key = `${market}:${row.id}`;
        desiredKeys.add(key);

        const existing = streams.get(key);
        if (existing) {
          const changed =
            existing.creds.apiKey !== creds.apiKey ||
            existing.creds.isTestnet !== creds.isTestnet;
          if (!changed) continue;

          log.info(
            { key },
            `[StreamManager] Key settings changed, restarting stream: ${key}`,
          );
          await existing.stop();
          streams.delete(key);
        }

        if (stopped) return;

        const stream = makeStream(creds, market);
        streams.set(key, stream);
        // Batch large startups to avoid weight spikes
        if (startPromises.length > 0 && startPromises.length % startBatchSize === 0) {
          await Promise.allSettled(startPromises);
          if (stopped) return;
          await sleepFn(startBatchDelayMs);
          if (stopped) return;
        }
        startPromises.push(stream.start());
      }
    }

    // Close streams for inactive or removed keys (keep the listenKey)
    for (const [key, stream] of Array.from(streams.entries())) {
      if (!desiredKeys.has(key)) {
        log.warn(
          { key },
          `[StreamManager] Stopping disabled or deleted stream: ${key}`,
        );
        await stream.stop();
        streams.delete(key);
      }
    }

    if (startPromises.length > 0) {
      await Promise.allSettled(startPromises);
    }
  }

  async function syncKeys(): Promise<void> {
    if (stopped) return;

    if (activeSyncPromise) {
      pendingResync = true;
      await activeSyncPromise;
      return;
    }

    activeSyncPromise = (async () => {
      do {
        pendingResync = false;
        await runSyncOnce();
      } while (pendingResync && !stopped);
    })();

    try {
      await activeSyncPromise;
    } finally {
      activeSyncPromise = null;
    }
  }

  /** Detect missed fills and subsequent protection cancellations even without a disconnect. */
  async function syncAllSpot(): Promise<void> {
    for (const key of await listActiveKeys(db)) {
      const creds = await getCreds(db, key.id, box).catch(() => null);
      if (creds) await reconcileSpot(creds);
    }
  }

  /** On wake, immediately reconnect dead sockets that still appear open. */
  async function restart(): Promise<void> {
    if (activeSyncPromise) await activeSyncPromise.catch(() => {});
    if (stopped) return;
    const active = Array.from(streams.values());
    streams.clear();
    await Promise.allSettled(active.map((s) => s.stop()));
    await syncKeys();
  }

  async function stopAll(): Promise<void> {
    stopped = true;
    pendingResync = false;

    if (activeSyncPromise) {
      await activeSyncPromise.catch(() => {});
    }

    const active = Array.from(streams.values());
    streams.clear();
    await Promise.allSettled(active.map((s) => s.stop()));

    await Promise.allSettled([...reconcileJobs]);
    // Wait for in-flight event deliveries
    if (eventQueues.size > 0) {
      await Promise.allSettled(Array.from(eventQueues.values()));
    }
  }

  function status(): StreamManagerStatus {
    const activeStreams: StreamStatusItem[] = [];
    for (const [key, stream] of streams.entries()) {
      activeStreams.push({
        key,
        accountId: stream.creds.id,
        market: stream.market,
        isTestnet: stream.creds.isTestnet,
        connected: stream.isConnected(),
        reconnectAttempts: stream.reconnectAttempts,
      });
    }
    return {
      activeStreamsCount: activeStreams.length,
      activeStreams,
    };
  }

  /** Sync all futures positions to catch missed events even when the connection looks healthy. */
  async function syncAllFutures(): Promise<void> {
    for (const key of await listActiveKeys(db)) {
      const creds = await getCreds(db, key.id, box).catch(() => null);
      if (creds) await reconcileFutures(creds);
    }
  }

  return {
    syncKeys,
    syncAllFutures,
    syncAllSpot,
    restart,
    stopAll,
    status,
  };
}
