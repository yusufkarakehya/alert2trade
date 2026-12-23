/**
 * Validates Binance user data stream events under `withKeyLock(`${accountId}:${symbol}`)`,
 * finds the active position (guarding against the ENTRY_FILLED race),
 * builds `EventCtx` and routes to the appropriate event handler.
 *
 * Removed the `gateway_token` check because `INTERNAL_TOKEN` already protects
 * the internal endpoint `:8081` (Task 11).
 */
import { AppError } from '../../errors.js';
import { queryEvents } from '../common.js';
import { findPositions, type PositionRow } from '../../db/repos/positions.js';
import { syncFuturesPosition } from '../futuresPosition.js';
import { withKeyLock } from '../lock.js';
import { entryUnknown, exitLogged, findMissedSpotFills, ownsOrder, taggedPositionId } from '../ownOrders.js';
import type { ApiCreds, StreamEvent } from '../types.js';
import {
  buildEventContext,
  errText,
  parseJsonObject,
  type EventCtx,
  type EventHandlerDeps,
  type StreamEventDeps,
} from './context.js';
import { handleEntryFilled } from './entry.js';
import { handleSlFilled } from './sl.js';
import { handleTpFilled } from './tp.js';

export type { EventCtx, EventHandlerDeps, StreamEventDeps };

export function createStreamEventHandler(deps: StreamEventDeps): {
  handleStreamEvent(ev: StreamEvent): Promise<any>;
} {
  const { log, common } = deps;

  /** Futures events only identify the position to check. Read the rest from the exchange. */
  async function handleFuturesEvent(
    creds: ApiCreds,
    symbol: string,
    action: string,
    ev: StreamEvent,
    rawOrder: any,
  ): Promise<any> {
    const open = await findPositions(deps.db, { apiKeyId: creds.id, symbol, status: 'OPEN', marketType: 'FUTURES' });
    const isAccountEvent = action === 'POSITION_CLOSED' || action === 'SYNC';
    const side = String(ev.positionSide || 'BOTH').toUpperCase();
    // A user sale on this side may have reduced our share. Check now before later additions obscure it.
    const outsideExit = taggedPositionId(rawOrder) === null && ['TP_FILLED', 'SL_FILLED', 'MANUAL_CLOSE'].includes(action);
    const target = open.find((p) => (isAccountEvent || outsideExit ? p.position_side === side : ownsOrder(rawOrder, p)));
    if (!target) return { status: 'ignored', action };
    await syncFuturesPosition(
      deps,
      creds,
      target.id,
      ownsOrder(rawOrder, target) ? { seen: { orderId: ev.orderId, qty: ev.accumulatedQty } } : {},
    );
    return { status: 'success', action };
  }

  /** Is there a buy filled on the exchange but unrecorded, or one with an unknown outcome? */
  async function entryPending(creds: ApiCreds, pos: PositionRow): Promise<boolean> {
    const events = await queryEvents(deps.db, { xsignal_position_id: pos.id });
    if (entryUnknown(pos, events, deps.now().getTime())) return true;
    const { missed } = await findMissedSpotFills(common.sendBinanceRequest, common.convertFeeToUsdt, creds, pos, events);
    return missed.some((e) => e.action === 'ENTRY_FILLED');
  }

  async function handleStreamEvent(ev: StreamEvent): Promise<any> {
    if (!ev || ev.source !== 'binance_stream') {
      throw new AppError(
        'TRADE',
        'Invalid request source. Only binance_stream is accepted.',
        400,
      );
    }

    const targetAccountId =
      ev.accountId !== undefined &&
      ev.accountId !== null &&
      Boolean(ev.accountId) &&
      String(ev.accountId).trim() !== ''
        ? String(ev.accountId).trim()
        : '';
    if (!targetAccountId) {
      throw new AppError('TRADE', 'Missing parameter: accountId is required.', 400);
    }

    const targetSymbol = ev.symbol ? String(ev.symbol).trim().toUpperCase() : '';
    if (!targetSymbol) {
      throw new AppError('TRADE', 'Missing parameter: symbol is required.', 400);
    }

    const action = ev.action ? String(ev.action) : '';
    if (!action) {
      throw new AppError('TRADE', 'Missing parameter: action is required.', 400);
    }

    return withKeyLock(`${targetAccountId}:${targetSymbol}`, async () => {
      const creds = await common.getCreds(Number(targetAccountId));
      if (!creds) {
        throw new AppError(
          'TRADE',
          `API key not found (AccountId: ${targetAccountId})`,
          400,
        );
      }

      const rawOrderObj = parseJsonObject(ev.rawOrder);

      if (String(ev.market ?? '').trim().toUpperCase() === 'FUTURES') {
        return handleFuturesEvent(creds, targetSymbol, action, ev, rawOrderObj);
      }

      // ========================================================
      // 1. ACTIVE POSITION LOOKUP & RACE CONDITION GUARD (4623:60-100)
      // ========================================================
      // A spot symbol alone is ambiguous because users can trade the same coin manually.
      // Apply only orders with our tag to the position they identify.
      const taggedId = taggedPositionId(rawOrderObj);
      if (taggedId === null) return { status: 'ignored', action };
      const queryParamPos: Record<string, unknown> = {
        xapi_key_id: targetAccountId,
        xsymbol: targetSymbol,
        xmarket_type: 'SPOT',
        xid: taggedId,
      };
      let openPos = await common.getOpenSignalPosition(queryParamPos);

      // Instant fill race guard:
      // If the order filled immediately, retry 4 times at 300ms intervals to let the webhook transaction commit
      if (!openPos && action === 'ENTRY_FILLED') {
        for (let r = 0; r < 4; r++) {
          try {
            await deps.sleep(300);
          } catch {
            // eSleep
          }

          openPos = await common.getOpenSignalPosition({ ...queryParamPos });
          if (openPos) {
            log.info(
              `[Stream] Race condition shield activated: open position found on attempt ${r + 1} (after ${(r + 1) * 300}ms) (${targetAccountId} - ${targetSymbol}).`,
            );
            break;
          }
        }
      }

      // Avoid claiming manual trades or trades from third-party bots
      if (!openPos) {
        log.info(
          `[Stream] No open position belonging to the app found (${targetAccountId} - ${targetSymbol}). External/manual trade ignored.`,
        );
        return { status: 'ignored', action };
      }

      if (!ownsOrder(rawOrderObj, openPos)) return { status: 'ignored', action };
      if (action === 'TP_FILLED' || action === 'SL_FILLED' || action === 'MANUAL_CLOSE') {
        const past = await queryEvents(deps.db, { xsignal_position_id: openPos.id });
        if (exitLogged(past, ev.orderId)) return { status: 'skipped', action };
      }

      // ========================================================
      // 2. CONTEXT SETUP (4623:102-190)
      // ========================================================
      const ctx = await buildEventContext(deps, {
        ev,
        targetAccountId,
        targetSymbol,
        action,
        creds,
        rawOrderObj,
        openPos,
      });

      // ========================================================
      // 3. EVENT ROUTING & DISPATCHING (4623:193-268)
      // ========================================================

      // A. SCALED TP HIT (Realize Profit, Cancel Entries & Move to Breakeven)
      if (action === 'TP_FILLED') {
        return handleTpFilled(deps, ctx);
      }

      // B. STOP LOSS OR MANUAL EXIT (Close Position & Log)
      if (action === 'SL_FILLED' || action === 'MANUAL_CLOSE') {
        return handleSlFilled(deps, ctx);
      }

      // C. ENTRY OR DCA FILL (Rebuild TP Levels & Update SL)
      if (action === 'ENTRY_FILLED') {
        return handleEntryFilled(deps, ctx);
      }

      // D. MANUAL CANCELLATION / USER INTERVENTION
      if (action === 'ORDER_CANCELED') {
        const orderIdLabel =
          ctx.orderId !== null && ctx.orderId !== undefined ? ctx.orderId : '-';
        log.info(
          `[Stream] Order canceled: ${targetSymbol} | OrderID: ${orderIdLabel}`,
        );
        if (ctx.currentPosId) {
          await common.insertSignalEventLog({
            signal_position_id: ctx.currentPosId,
            source: 'WEBSOCKET',
            event_type: 'ORDER_CANCELED',
            order_id: ctx.orderId,
            message: `Order canceled (${ctx.streamMarket}): ${targetSymbol} | OrderID: ${orderIdLabel}`,
            raw_payload: ctx.rawOrder,
          });

          // Close the position if it has no filled quantity and no pending orders
          const hasFilledQty = Boolean(
            ctx.openPos &&
              ctx.openPos.total_quantity &&
              parseFloat(String(ctx.openPos.total_quantity)) > 0,
          );
          if (!hasFilledQty) {
            try {
              const remainingOrders = await common.sendBinanceRequest(
                creds,
                'GET',
                'SPOT',
                '/api/v3/openOrders',
                { symbol: targetSymbol },
              );
              const ownRemaining = Array.isArray(remainingOrders)
                ? remainingOrders.filter((ro) => ownsOrder(ro, ctx.openPos))
                : [];
              // Keep the record open for reconciliation if a buy response was lost or a buy event was missed.
              if (ownRemaining.length === 0 && !(await entryPending(creds, ctx.openPos))) {
                await common.updateSignalPosition(ctx.currentPosId, {
                  status: 'CLOSED',
                  close_reason: 'ORDER_CANCELED',
                });
                await common.insertSignalEventLog({
                  signal_position_id: ctx.currentPosId,
                  source: 'WEBSOCKET',
                  event_type: 'POSITION_CLOSED',
                  message: `Position closed because entry orders were canceled (${ctx.streamMarket} - ${targetSymbol}).`,
                });
              }
            } catch (eOrderCheck) {
              log.warn(`[Stream] Remaining orders check warning: ${errText(eOrderCheck)}`);
            }
          }
        }
        return { status: 'success', action: 'ORDER_CANCELED' };
      }

      log.info(`[Stream] Unknown or unhandled action: ${action}`);
      return { status: 'ignored', action };
    });
  }

  return { handleStreamEvent };
}
