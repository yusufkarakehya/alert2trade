import tls from 'node:tls';
import WebSocket from 'ws';
import { createBinanceClient } from './binance/client.js';
import { createExchangeInfo } from './binance/exchangeInfo.js';
import { createDb } from './db/client.js';
import type { SecretBox } from './db/repos/apiKeys.js';
import { markInterrupted, type SignalRow } from './db/repos/signals.js';
import { logger, type Logger } from './log.js';
import { noopNotifier, type Notifier } from './notify/notifier.js';
import { createSignalPipeline } from './signals/pipeline.js';
import { createEventSink } from './streams/eventSink.js';
import { createStreamManager } from './streams/manager.js';
import { createCommon } from './trading/common.js';
import { createStreamEventHandler } from './trading/events/dispatch.js';
import { createFuturesEngine } from './trading/futures.js';
import { syncFuturesPosition } from './trading/futuresPosition.js';
import { createSpotEngine } from './trading/spot.js';
import { createTimeoutChecker } from './trading/timeout.js';

const TIMEOUT_CHECK_MS = 60_000;
const FUTURES_SYNC_MS = 5 * 60_000;

export interface CoreOptions {
  dbFile: string;
  box: SecretBox;
  /** Electron `net.fetch` uses Windows certificates and proxy settings. */
  fetch?: typeof fetch;
  notifier?: Notifier;
  log?: Logger;
  /** Show the user any signals left unfinished at shutdown. */
  onInterrupted?: (rows: SignalRow[]) => void;
}

/** `ws` does not automatically use OS certificates (corporate networks, antivirus). */
function trustedCerts(): string[] {
  return [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])];
}

/** Wire up everything except signal receivers and the UI. */
export function createCore(opts: CoreOptions) {
  const log = opts.log ?? logger;
  const notifier = opts.notifier ?? noopNotifier;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const client = createDb(opts.dbFile);
  const { db } = client;

  const binance = createBinanceClient({ fetch: opts.fetch, log });
  // Use Binance time for signal age and records because the computer clock may drift.
  let clockOffset = 0;
  const now = () => new Date(Date.now() + clockOffset);

  const base = { db, binance, log, now, sleep };
  const common = createCommon({ ...base, exchangeInfo: createExchangeInfo(binance, log), box: opts.box, notifier });
  const deps = { ...base, common };
  const spot = createSpotEngine(deps);
  const futures = createFuturesEngine(deps);
  const signals = createSignalPipeline({ ...deps, ...spot, ...futures });
  const events = createStreamEventHandler(deps);
  const ca = trustedCerts();
  const streams = createStreamManager({
    db,
    box: opts.box,
    binance,
    log,
    sink: createEventSink((ev) => events.handleStreamEvent(ev), log, sleep),
    createWebSocket: (url) => new WebSocket(url, { ca }),
    syncFutures: (creds, positionId) => syncFuturesPosition(deps, creds, positionId, { source: 'SYSTEM' }),
    onUnprotected: async (positionId) => {
      const reason = 'Stop loss orders on the exchange do not cover this position.';
      await common.insertSignalEventLog({
        signal_position_id: positionId,
        source: 'SYSTEM',
        event_type: 'PROTECTION_FAILED',
        message: reason,
      });
      notifier.protectionFailed(positionId, 'OCO', reason);
    },
    onProtected: async (positionId) => {
      await common.insertSignalEventLog({
        signal_position_id: positionId,
        source: 'SYSTEM',
        event_type: 'PROTECTION_SET',
        message: 'Stop orders for this position were verified on the exchange.',
      });
    },
  });
  const timeouts = createTimeoutChecker(deps);
  // Shutdown waits for ongoing background work (e.g. protection canceled but position not yet sold).
  const jobs = new Set<Promise<void>>();
  let stopping = false;
  function background(name: string, work: () => Promise<unknown>): void {
    if (stopping) return;
    const job = work().then(
      () => {},
      (err) => log.warn({ err }, `[Core] ${name} failed`),
    );
    jobs.add(job);
    void job.finally(() => jobs.delete(job));
  }
  let timer: NodeJS.Timeout | undefined;
  let syncTimer: NodeJS.Timeout | undefined;

  const syncClock = async () => {
    try {
      clockOffset = await binance.syncClock('SPOT', true);
    } catch (err) {
      log.warn({ err }, '[Core] Failed to sync Binance clock');
    }
  };

  return {
    db,
    raw: client.raw,
    binance,
    now,
    deps,
    common,
    signals,
    streams,
    async start(): Promise<void> {
      const interrupted = await markInterrupted(db);
      if (interrupted.length > 0) {
        log.error({ ids: interrupted.map((r) => r.id) }, '[Core] Interrupted signals found');
        opts.onInterrupted?.(interrupted);
      }
      await syncClock();
      await streams.syncKeys();
      timer = setInterval(() => {
        background('Timeout check', () => timeouts.runCheckTimeout());
        // Adapt streams to changes in futures settings or keys.
        background('Stream refresh', () => streams.syncKeys());
        background('Spot sync', () => streams.syncAllSpot());
      }, TIMEOUT_CHECK_MS);
      syncTimer = setInterval(
        () => background('Futures sync', () => streams.syncAllFutures()),
        FUTURES_SYNC_MS,
      );
    },
    /** On wake, refresh time and connections and reconcile missed events. */
    wake(): void {
      background('Reconnect after sleep', async () => {
        await syncClock();
        await streams.restart();
        await timeouts.runCheckTimeout();
      });
    },
    async stop(): Promise<void> {
      clearInterval(timer);
      clearInterval(syncTimer);
      stopping = true;
      await Promise.allSettled([...jobs]);
      await streams.stopAll();
      await client.close();
    },
  };
}

export type Core = ReturnType<typeof createCore>;
