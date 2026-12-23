/**
 * User terminal / position management actions:
 * - closePosition (4626-CloseSignalPosition.js): market close
 * - cancelSpotOrder (4630-CancelSpotOrder.js): cancel single or multiple spot orders
 *
 * All mutations take `withKeyLock(`${apiKeyId}:${symbol}`)` at the outermost entry point
 * (or `withKeysLock(`${apiKeyId}:`)` for bulk cancellation without a symbol) (PORT_RULES 13).
 */
import { getKey } from '../db/repos/apiKeys.js';
import { findPositions, type PositionRow } from '../db/repos/positions.js';
import { AppError } from '../errors.js';
import { toCleanOrderId } from './account.js';
import type { Common } from './common.js';
import { closeFuturesPosition } from './futuresPosition.js';
import { withKeyLock, withKeysLock } from './lock.js';
import { closeSpotPosition, type SpotCloseResult } from './spotClose.js';
import type { Market, TradeDeps } from './types.js';

export interface UserActionDeps extends TradeDeps {
  common: Common;
}

export interface ClosePositionBody {
  signal_position_id?: number | string | null;
  api_key_id?: number | string | null;
  symbol?: string | null;
  position_side?: string | null;
  action?: string | null;
  close_type?: string | null;
  limit_price?: number | string | null;
  quantity_pct?: number | string | null;
}

export interface CancelSpotOrderBody {
  symbol?: string | null;
  order_id?: number | string | null;
  order_category?: string | null;
  cancel_all?: boolean | string | number | null;
  client_order_id?: string | null;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function findMatchingOpenPosition(
  deps: UserActionDeps,
  userId: string,
  apiKeyId: number,
  symbol: string,
  posSideStr: string,
  marketType: Market,
): Promise<PositionRow | null> {
  // LEGACY FIX: Filter by market type so a futures close cannot close a spot record.
  const openPosRows = await findPositions(deps.db, {
    userId,
    apiKeyId,
    symbol,
    status: 'OPEN',
    marketType,
  });
  for (let op = 0; op < openPosRows.length; op++) {
    const checkPos = openPosRows[op];
    const checkSide = checkPos.position_side ? checkPos.position_side.toUpperCase() : 'BOTH';
    if (posSideStr === 'BOTH' || checkSide === posSideStr || checkSide === 'BOTH') {
      return checkPos;
    }
  }
  return null;
}

/** Port of 4626-CloseSignalPosition.js (market close) */
export async function closePosition(
  deps: UserActionDeps,
  userId: string,
  body: ClosePositionBody,
): Promise<any> {
  const { common, log } = deps;

  const actionLower =
    body.action !== undefined && body.action !== null
      ? String(body.action).trim().toLowerCase()
      : '';
  const closeTypeUpper =
    body.close_type !== undefined && body.close_type !== null
      ? String(body.close_type).trim().toUpperCase()
      : '';
  const isBreakevenAction = actionLower === 'breakeven';
  const isLimitCloseAction = actionLower === 'limit_close' || closeTypeUpper === 'LIMIT';
  const hasQuantityPct =
    body.quantity_pct !== undefined &&
    body.quantity_pct !== null &&
    String(body.quantity_pct).trim() !== '';
  const parsedPct = hasQuantityPct ? parseFloat(String(body.quantity_pct)) : 100;
  const isPartialPct = hasQuantityPct && (Number.isNaN(parsedPct) || parsedPct !== 100);
  const isUnsupportedFuturesAction =
    isBreakevenAction ||
    isLimitCloseAction ||
    isPartialPct ||
    (actionLower !== '' && actionLower !== 'close' && actionLower !== 'market_close' && actionLower !== 'market') ||
    (closeTypeUpper !== '' && closeTypeUpper !== 'MARKET');

  let pos: PositionRow | null = null;
  let explicitPosId: number | null = null;
  let apiKeyId: number | null = null;
  let marketType: Market = 'FUTURES';
  let symbol = '';
  let posSideStr = 'BOTH';

  if (body.signal_position_id !== undefined && body.signal_position_id !== null && String(body.signal_position_id).trim() !== '') {
    const posId = parseInt(String(body.signal_position_id), 10);
    const posRows =
      Number.isInteger(posId) && posId > 0
        ? await findPositions(deps.db, { id: posId, userId })
        : [];
    if (posRows.length > 0) {
      pos = posRows[0];
      explicitPosId = pos.id;
      if (pos.status !== 'OPEN') {
        throw new AppError(
          'TRADE',
          `This position is no longer open (Current status: ${pos.status}).`,
          400,
        );
      }
      apiKeyId = pos.api_key_id;
      marketType = (pos.market_type || 'FUTURES').toUpperCase() as Market;
      symbol = String(pos.symbol).toUpperCase();
      posSideStr = pos.position_side ? pos.position_side.toUpperCase() : 'BOTH';
    } else if (body.api_key_id && body.symbol) {
      // Fallback: Use api_key_id and symbol if the terminal supplied a fake/mock ID.
      apiKeyId = parseInt(String(body.api_key_id), 10);
      symbol = String(body.symbol).trim().toUpperCase();
      marketType = 'FUTURES';
      posSideStr = body.position_side ? String(body.position_side).toUpperCase() : 'BOTH';
    } else {
      throw new AppError('NOT_FOUND', 'Position not found or does not belong to this user.', 404);
    }
  } else if (body.api_key_id && body.symbol) {
    apiKeyId = parseInt(String(body.api_key_id), 10);
    symbol = String(body.symbol).trim().toUpperCase();
    marketType = 'FUTURES';
    posSideStr = body.position_side ? String(body.position_side).toUpperCase() : 'BOTH';
  } else {
    throw new AppError('TRADE', 'signal_position_id or (api_key_id and symbol) is required', 400);
  }

  if (!apiKeyId || !Number.isInteger(apiKeyId) || apiKeyId <= 0 || !symbol) {
    throw new AppError('NOT_FOUND', 'Associated API key not found.', 404);
  }

  const apiKeyItem = await getKey(deps.db, userId, apiKeyId);
  if (!apiKeyItem) {
    throw new AppError('NOT_FOUND', 'Associated API key not found.', 404);
  }

  const creds = await common.getCreds(apiKeyId);
  if (!creds) {
    throw new AppError('NOT_FOUND', 'Associated API key not found.', 404);
  }

  const resolvedApiKeyId = apiKeyId;

  return withKeyLock(`${resolvedApiKeyId}:${symbol}`, async () => {
    // Refresh the position under lock to guard against concurrent closes.
    if (explicitPosId !== null) {
      const freshRows = await findPositions(deps.db, { id: explicitPosId, userId });
      if (freshRows.length === 0) {
        throw new AppError('NOT_FOUND', 'Position not found or does not belong to this user.', 404);
      }
      pos = freshRows[0];
      if (pos.status !== 'OPEN') {
        throw new AppError(
          'TRADE',
          `This position is no longer open (Current status: ${pos.status}).`,
          400,
        );
      }
    } else {
      pos = await findMatchingOpenPosition(deps, userId, resolvedApiKeyId, symbol, posSideStr, marketType);
    }

    let closePrice = 0;
    let spotClose: SpotCloseResult | null = null;

    try {
      if (marketType === 'FUTURES') {
        if (isUnsupportedFuturesAction) {
          return { success: false, error: 'Only full close is supported for Futures.' };
        }
        if (!pos) {
          throw new Error(`No open futures position opened by the app for ${symbol}.`);
        }
        const closed = await closeFuturesPosition(deps, creds, pos, 'USER', 'MANUAL_CLOSE');
        return { success: true, symbol, closePrice: closed?.avg_close_price ?? 0 };
      }

      if (isBreakevenAction) {
        throw new Error(
          'Breakeven is currently only supported for Futures positions.',
        );
      }

      // ============================================================
      // FULL CLOSE AT MARKET (SPOT MARKET CLOSE)
      // ============================================================
      // Close only the app's position. Leave the user's other coins untouched.
      if (!pos) throw new Error(`No open spot position opened by the app for ${symbol}.`);
      spotClose = await closeSpotPosition(deps, creds, pos, 'FRONTEND');
      closePrice = spotClose.avgPrice;
      const finalQuantity = String(spotClose.qty);

      // 2. Update the database (if applicable)
      if (pos && pos.id) {
        const entryPx = parseFloat(String(pos.avg_entry_price)) || 0;
        const parsedFinalQty = parseFloat(finalQuantity) || 0;
        const qty =
          parsedFinalQty > 0
            ? parsedFinalQty
            : parseFloat(String(pos.total_quantity)) || 0;

        const totalRealizedPnlMC = spotClose.realizedPnl;

        let totalAmountUsdMC = parseFloat(String(pos.total_amount_usd)) || 0;
        if (totalAmountUsdMC === 0 && entryPx > 0) {
          totalAmountUsdMC = entryPx * (parseFloat(String(pos.total_quantity)) || qty || 1);
        }
        if (totalAmountUsdMC <= 0) totalAmountUsdMC = 1;

        const realizedPnlPctMC = (totalRealizedPnlMC / totalAmountUsdMC) * 100;

        const updateFields: Record<string, unknown> = {
          status: 'CLOSED',
          close_reason: 'MANUAL_CLOSE',
          realized_pnl: totalRealizedPnlMC,
          realized_pnl_pct: realizedPnlPctMC,
        };
        if (closePrice > 0) {
          updateFields.avg_close_price = closePrice;
        }
        await common.updateSignalPosition(pos.id, updateFields);

        // 3. Add to the event log
        await common.insertSignalEventLog({
          signal_position_id: pos.id,
          source: 'FRONTEND',
          event_type: 'MANUAL_CLOSE',
          price: closePrice > 0 ? closePrice : null,
          quantity: qty > 0 ? qty : null,
          message: `Position manually closed at market price from the UI. Realized PnL: ${totalRealizedPnlMC.toFixed(4)} USDT (${realizedPnlPctMC.toFixed(2)}%)`,
          raw_payload: {
            symbol,
            market: marketType,
            closePrice,
            pnl: totalRealizedPnlMC,
            pnlPct: realizedPnlPctMC,
          },
        });
      }

      return { success: true, symbol, closePrice };
    } catch (errClose) {
      log.error(`[ClosePosition] Error: ${errText(errClose)}`);
      if (pos && pos.id) {
        await common.logBinanceError(pos.id, 'FRONTEND', `Manual Close (${marketType})`, errClose);
      }
      return { success: false, error: errText(errClose) };
    }
  });
}

/** Port of 4630-CancelSpotOrder.js */
export async function cancelSpotOrder(
  deps: UserActionDeps,
  userId: string,
  apiKeyId: number,
  body: CancelSpotOrderBody,
): Promise<any> {
  const { common, log } = deps;

  const apiKeyItem = await getKey(deps.db, userId, apiKeyId);
  if (!apiKeyItem) {
    throw new AppError('NOT_FOUND', 'API key not found or does not belong to this user.', 404);
  }
  if (!apiKeyItem.can_trade_spot) {
    throw new AppError('TRADE', 'Spot permission has not been defined for this API key.', 400);
  }

  const creds = await common.getCreds(apiKeyId);
  if (!creds) {
    throw new AppError('NOT_FOUND', 'API key not found.', 404);
  }

  const isCancelAll =
    body.cancel_all === true ||
    body.cancel_all === 'true' ||
    body.cancel_all === 1 ||
    body.cancel_all === '1';
  const cleanSymbol = body.symbol ? String(body.symbol).trim().toUpperCase() : '';

  const runCancel = async (): Promise<any> => {
    try {
      if (isCancelAll) {
        if (cleanSymbol) {
          await common.sendBinanceRequest(creds, 'DELETE', 'SPOT', '/api/v3/openOrders', {
            symbol: cleanSymbol,
          });
          return {
            success: true,
            message: `All open spot orders for ${cleanSymbol} have been canceled.`,
          };
        }

        const spotOrders = await common.sendBinanceRequest(
          creds,
          'GET',
          'SPOT',
          '/api/v3/openOrders',
        );
        const cancelledSymbols: string[] = [];
        const spotSymMap: Record<string, true> = {};
        if (Array.isArray(spotOrders)) {
          for (let si = 0; si < spotOrders.length; si++) {
            if (spotOrders[si]?.symbol) spotSymMap[String(spotOrders[si].symbol)] = true;
          }
        }
        for (const symK of Object.keys(spotSymMap)) {
          try {
            await common.sendBinanceRequest(creds, 'DELETE', 'SPOT', '/api/v3/openOrders', {
              symbol: symK,
            });
            cancelledSymbols.push(symK);
          } catch {
            // eCan: ignore silently
          }
        }
        return {
          success: true,
          cancelledSymbols,
          message: 'All open spot orders have been canceled.',
        };
      }

      if (!cleanSymbol) {
        throw new Error('Symbol is required');
      }

      const cleanOrderId = toCleanOrderId(body.order_id);
      const cleanClientId =
        body.client_order_id !== undefined && body.client_order_id !== null
          ? String(body.client_order_id).trim()
          : '';

      if (!cleanOrderId && !cleanClientId) {
        throw new Error('order_id or client_order_id is required');
      }

      const params: Record<string, unknown> = { symbol: cleanSymbol };
      if (cleanOrderId) params.orderId = cleanOrderId;
      if (cleanClientId) params.origClientOrderId = cleanClientId;

      const cancelRes = await common.sendBinanceRequest(
        creds,
        'DELETE',
        'SPOT',
        '/api/v3/order',
        params,
      );
      return { success: true, data: cancelRes };
    } catch (e) {
      log.error(`[CancelSpotOrder] Error: ${errText(e)}`);
      return { success: false, error: errText(e) };
    }
  };

  if (cleanSymbol) {
    return withKeyLock(`${apiKeyId}:${cleanSymbol}`, runCancel);
  }
  if (isCancelAll) {
    return withKeysLock(`${apiKeyId}:`, runCancel);
  }
  return runCancel();
}
