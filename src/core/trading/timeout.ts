/**
 * Runs futures timeouts via `runFuturesTimeouts` and spot timeouts in two stages:
 * 1. Entry timeout (SPOT, total_quantity = 0):
 *    - If no fills were missed, cancel open orders and close the position with `TIMEOUT`.
 * 2. Close timeout (SPOT, `config.close.timeout`, total_quantity > 0):
 *    - Close the spot position at market, clear open orders,
 *      calculate PnL and close the record with `TIMEOUT_CLOSE`.
 *
 * The in-process `running` flag prevents overlapping runs.
 * Process each position under `withKeyLock(`${api_key_id}:${symbol}`)`.
 * A failure on one position does not stop the others.
 */
import { findPositions, type PositionRow } from '../db/repos/positions.js';
import { queryEvents, queryPositions, type Common } from './common.js';
import { runFuturesTimeouts } from './futuresTimeout.js';
import { withKeyLock } from './lock.js';
import { findMissedSpotFills, hasUnfilledEntry } from './ownOrders.js';
import { closeSpotPosition } from './spotClose.js';
import type { TradeDeps } from './types.js';

export type TimeoutCheckerDeps = TradeDeps & { common: Common };

export type CheckTimeoutResult = { processed: number } | { skipped: true };

export interface TimeoutChecker {
  runCheckTimeout(): Promise<CheckTimeoutResult>;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Returns the position's bot settings snapshot (config), either direct or wrapped in `.config`. */
function getPosConfig(p: PositionRow | null | undefined): any {
  let c: any = null;
  if (p && p.config_snapshot) {
    c = p.config_snapshot;
  }
  if (c && typeof c === 'object' && c.config) {
    c = c.config;
  }
  return c;
}

/** Binance codes for invalid keys, missing permissions or invalid signatures require user action. */
const AUTH_ERROR_CODES = new Set([-2014, -2015, -2008, -1022, -1002]);
const RETRY_MAX_MS = 30 * 60 * 1000;
const RETRY_AUTH_MS = 60 * 60 * 1000;

/**
 * Back off instead of retrying failed positions every minute: 1, 2, 4, 8... minutes
 * (up to 30 min). Wait 60 min for invalid keys. Reset on success.
 */
export function createRetryBackoff(nowMs: () => number) {
  const state = new Map<string, { fails: number; until: number }>();
  return {
    skip(key: string): boolean {
      const st = state.get(key);
      return !!st && nowMs() < st.until;
    },
    fail(key: string, err: unknown): number {
      const fails = (state.get(key)?.fails ?? 0) + 1;
      const code = (err as { code?: number } | null)?.code;
      const waitMs =
        code !== undefined && AUTH_ERROR_CODES.has(Number(code))
          ? RETRY_AUTH_MS
          : Math.min(RETRY_MAX_MS, 60_000 * 2 ** (fails - 1));
      // Cron runs every minute. Allow a few seconds of slack at the end of the wait.
      state.set(key, { fails, until: nowMs() + waitMs - 5_000 });
      return waitMs;
    },
    ok(key: string): void {
      state.delete(key);
    },
  };
}

export function createTimeoutChecker(deps: TimeoutCheckerDeps): TimeoutChecker {
  const { db, log, common } = deps;
  let running = false;
  const backoff = createRetryBackoff(() => (deps.now ? deps.now().getTime() : Date.now()));
  const failLater = (key: string, err: unknown, label: string) => {
    const waitMs = backoff.fail(key, err);
    log.warn(`[TimeoutJob] ${label}: retrying in ${Math.round(waitMs / 60_000)} min.`);
  };

  async function runCheckTimeout(): Promise<CheckTimeoutResult> {
    if (running) {
      return { skipped: true };
    }
    running = true;
    let processed = 0;

    try {
      try {
        processed += await runFuturesTimeouts(deps, backoff, failLater);
      } catch (eFutures) {
        log.error(`[Timeout] Futures: ${errText(eFutures)}`);
      }

      // ============================================================================
      // 1. ENTRY TIMEOUT (SPOT, total_quantity = 0)
      // ============================================================================
      try {
        const qrySignalPosition = await queryPositions(db, {
          xstatus: 'OPEN',
          xtotal_quantity: 0,
          xis_open_timeout_exceeded: '1',
        });

        if (qrySignalPosition && qrySignalPosition.length > 0) {
          log.info(
            `[TimeoutJob] Found ${qrySignalPosition.length} timed-out position(s).`,
          );

          for (let i = 0; i < qrySignalPosition.length; i++) {
            const pos = qrySignalPosition[i];
            const posId = pos.id;
            const symbol = String(pos.symbol || '').toUpperCase();
            const apiKeyId = pos.api_key_id;
            const marketType = (pos.market_type || 'FUTURES').toUpperCase();

            if (marketType === 'FUTURES') continue;

            if (backoff.skip(`open:${posId}`)) continue;
            try {
              let didProcess = false;

              await withKeyLock(`${apiKeyId}:${symbol}`, async () => {
                const [fresh] = await findPositions(db, { id: posId });
                if (!fresh || fresh.status !== 'OPEN' || Number(fresh.total_quantity) !== 0) {
                  return;
                }
                const curPos = fresh;

                log.info(
                  `[TimeoutJob] Processing -> ID: ${posId} | Symbol: ${symbol} | Market: ${marketType}`,
                );

                // 1. Fetch the API key
                const creds = apiKeyId ? await common.getCreds(apiKeyId) : null;
                if (!creds) {
                  log.warn(
                    `[TimeoutJob] Warning: API key not found (KeyID: ${apiKeyId}, PosID: ${posId})`,
                  );
                  await common.updateSignalPosition(posId, {
                    status: 'CLOSED',
                    close_reason: 'TIMEOUT',
                  });
                  await common.insertSignalEventLog({
                    signal_position_id: posId,
                    source: 'JOB',
                    event_type: 'TIMEOUT',
                    message:
                      'Entry timeout reached; position closed in records because the API key was not found.',
                  });
                  didProcess = true;
                  return;
                }

                // 2. Leave entries filled during a stream outage open. Reconciliation will set TP/SL.
                try {
                  const { missed } = await findMissedSpotFills(
                    common.sendBinanceRequest,
                    common.convertFeeToUsdt,
                    creds,
                    curPos,
                    await queryEvents(db, { xsignal_position_id: posId }),
                  );
                  if (missed.length > 0) {
                    throw new Error('Filled entry order not yet recorded; waiting for reconciliation.');
                  }
                } catch (eRisk) {
                  // LEGACY FIX: On query failure, defer until the next minute instead of assuming no fill
                  // and closing the position (previously an open position could close with TIMEOUT).
                  log.warn(
                    `[TimeoutJob] Binance position lookup error (ID: ${posId}): ${errText(eRisk)}`,
                  );
                  failLater(`open:${posId}`, eRisk, `Position #${posId}`);
                  return;
                }

                // No position on the exchange (no levels filled before timeout).
                log.info(
                  `[TimeoutJob] Position never opened on exchange. Canceling all open orders and closing position: ${symbol}`,
                );

                // Keep the record open if a buy cannot be canceled or fills during cancellation, or coins would be unmanaged.
                const filled = await common.cancelOwnSpotOrders(creds, symbol, curPos);
                if (filled.length > 0) throw new Error('The entry order filled while it was being canceled; waiting for the fill to be recorded.');
                log.info(`[TimeoutJob] Open orders canceled: ${symbol}`);

                await common.updateSignalPosition(posId, {
                  status: 'CLOSED',
                  close_reason: 'TIMEOUT',
                });

                await common.insertSignalEventLog({
                  signal_position_id: posId,
                  source: 'JOB',
                  event_type: 'TIMEOUT',
                  message: `Entry timeout reached; pending entry orders were canceled and the position was closed (${marketType} - ${symbol}).`,
                });

                didProcess = true;
              });

              if (didProcess) {
                processed++;
                backoff.ok(`open:${posId}`);
              }
            } catch (ePos) {
              log.error(`[TimeoutJob] Error (ID: ${posId}, ${symbol}): ${errText(ePos)}`);
              failLater(`open:${posId}`, ePos, `Position #${posId}`);
            }
          }
        }
      } catch (eJob) {
        log.error(`[TimeoutJob] General error: ${errText(eJob)}`);
      }

      // At timeout, cancel unfilled portions of partially filled entries too, as in futures.
      for (const row of await findPositions(db, { status: 'OPEN', marketType: 'SPOT', openTimeoutExceeded: true })) {
        const key = `rest:${row.id}`;
        if (!(Number(row.total_quantity) > 0) || backoff.skip(key)) continue;
        try {
          await withKeyLock(`${row.api_key_id}:${row.symbol}`, async () => {
            const events = await queryEvents(db, { xsignal_position_id: row.id });
            if (!hasUnfilledEntry(events)) return;
            const creds = row.api_key_id ? await common.getCreds(row.api_key_id) : null;
            if (!creds) return;
            await common.cancelOwnSpotOrders(creds, row.symbol, row, (o) => o.side === 'BUY');
            await common.insertSignalEventLog({
              signal_position_id: row.id,
              source: 'JOB',
              event_type: 'TIMEOUT_PARTIAL',
              message: 'Entry timeout reached; unfilled order canceled.',
            });
            processed++;
          });
          backoff.ok(key);
        } catch (err) {
          log.error(`[TimeoutJob] ${row.symbol} #${row.id}: ${errText(err)}`);
          failLater(key, err, `Position #${row.id}`);
        }
      }

      // ============================================================================
      // 3. POSITION CLOSE TIMEOUT (config.close.timeout, minutes)
      // Close filled open positions (total_quantity > 0) at market when the timeout measured from
      // signal arrival (opened_at) expires, and cancel pending TP / SL orders.
      // ============================================================================
      try {
        const qryCloseTimeout = await queryPositions(db, {
          xstatus: 'OPEN',
          xis_close_timeout_exceeded: '1',
        });

        if (qryCloseTimeout && qryCloseTimeout.length > 0) {
          log.info(
            `[CloseTimeoutJob] Found ${qryCloseTimeout.length} close-timeout position(s).`,
          );

          for (let ct = 0; ct < qryCloseTimeout.length; ct++) {
            const cPos = qryCloseTimeout[ct];
            const cPosId = cPos.id;
            const cSymbol = String(cPos.symbol || '').toUpperCase();
            const cMarket = (cPos.market_type || 'FUTURES').toUpperCase();
            const cApiKeyId = cPos.api_key_id;

            if (cMarket === 'FUTURES') continue;
            if (backoff.skip(`close:${cPosId}`)) continue;
            try {
              let didProcess = false;

              await withKeyLock(`${cApiKeyId}:${cSymbol}`, async () => {
                const [fresh] = await findPositions(db, { id: cPosId });
                if (!fresh || fresh.status !== 'OPEN') {
                  return;
                }
                const curPos = fresh;

                // Bot settings snapshot for the timeout
                const cCfg = getPosConfig(curPos);
                const cTimeoutMin =
                  cCfg && cCfg.close ? parseInt(String(cCfg.close.timeout), 10) || 0 : 0;

                log.info(
                  `[CloseTimeoutJob] Processing -> ID: ${cPosId} | ${cSymbol} | ${cMarket} | Timeout: ${cTimeoutMin} min`,
                );

                const cCreds = curPos.api_key_id ? await common.getCreds(curPos.api_key_id) : null;
                if (!cCreds) {
                  log.warn(
                    `[CloseTimeoutJob] Warning: API key not found (KeyID: ${curPos.api_key_id}, PosID: ${cPosId})`,
                  );
                  await common.updateSignalPosition(cPosId, {
                    status: 'CLOSED',
                    close_reason: 'TIMEOUT_CLOSE',
                  });
                  await common.insertSignalEventLog({
                    signal_position_id: cPosId,
                    source: 'JOB',
                    event_type: 'TIMEOUT_CLOSE',
                    message:
                      'Close timeout reached; position closed in records only because the API key was not found.',
                  });
                  didProcess = true;
                  return;
                }

                const cSpot = await closeSpotPosition(deps, cCreds, curPos, 'JOB');
                const cCloseRes = cSpot.order;
                const cClosePrice = cSpot.avgPrice;
                const cExecQty = cSpot.qty;
                if (cExecQty <= 0) {
                  log.info(
                    `[CloseTimeoutJob] No spot balance left to sell (${cSymbol}), closing record only.`,
                  );
                }

                // 4. Calculate PnL and close the record
                const cEntryPx = parseFloat(String(curPos.avg_entry_price)) || 0;
                const cQtyPnl =
                  cExecQty > 0 ? cExecQty : parseFloat(String(curPos.total_quantity)) || 0;
                const cTotalPnl = cSpot.realizedPnl;

                let cAmountUsd = parseFloat(String(curPos.total_amount_usd)) || 0;
                if (cAmountUsd === 0 && cEntryPx > 0) {
                  cAmountUsd =
                    cEntryPx * (parseFloat(String(curPos.total_quantity)) || cQtyPnl || 1);
                }
                if (cAmountUsd <= 0) cAmountUsd = 1;

                const cPnlPct = (cTotalPnl / cAmountUsd) * 100;
                const cUpdate: Record<string, unknown> = {
                  status: 'CLOSED',
                  close_reason: 'TIMEOUT_CLOSE',
                  realized_pnl: cTotalPnl,
                  realized_pnl_pct: cPnlPct,
                };
                if (cClosePrice > 0) cUpdate.avg_close_price = cClosePrice;
                await common.updateSignalPosition(cPosId, cUpdate);

                await common.insertSignalEventLog({
                  signal_position_id: cPosId,
                  source: 'JOB',
                  event_type: 'TIMEOUT_CLOSE',
                  order_id: cCloseRes ? cCloseRes.orderId : null,
                  price: cClosePrice > 0 ? cClosePrice : null,
                  quantity: cExecQty > 0 ? cExecQty : null,
                  message: `Close timeout (${cTimeoutMin} min) reached; position closed at market price (${cMarket} - ${cSymbol}). Realized PnL: ${cTotalPnl.toFixed(4)} USDT (${cPnlPct.toFixed(2)}%)`,
                  raw_payload: cCloseRes,
                });
                log.info(
                  `[CloseTimeoutJob] Closed -> ID: ${cPosId} | ${cSymbol} @ ${cClosePrice} | PnL: ${cTotalPnl.toFixed(4)}`,
                );

                didProcess = true;
              });

              if (didProcess) {
                processed++;
                backoff.ok(`close:${cPosId}`);
              }
            } catch (eCT) {
              // On error, keep the record OPEN and retry at increasing intervals.
              failLater(`close:${cPosId}`, eCT, `Position #${cPosId}`);
              log.error(
                `[CloseTimeoutJob] Close error (ID: ${cPosId}, ${cSymbol}): ${errText(eCT)}`,
              );
              await common.logBinanceError(
                cPosId,
                'JOB',
                `Timeout Close (${cMarket})`,
                eCT,
              );
            }
          }
        }
      } catch (eCloseJob) {
        log.error(`[CloseTimeoutJob] General error: ${errText(eCloseJob)}`);
      }

      return { processed };
    } finally {
      running = false;
    }
  }

  return { runCheckTimeout };
}
