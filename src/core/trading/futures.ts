/**
 * Futures signal engine for opening, adding (DCA) and closing positions.
 * TP/SL, recording and closure live in `futuresPosition.ts`.
 *
 * NOTE: Lock is non-reentrant. This engine takes NO internal lock
 * (the signal pipeline calls it under `withKeyLock`).
 */
import { dcaCount } from './ownOrders.js';
import { OrderUnknownError } from '../binance/client.js';
import { AppError } from '../errors.js';
import { checkTiers, resolveEntryAmount, resolveEntryPrices } from './entryPrice.js';
import { dailyLossBlock, findPositions, type PositionRow } from '../db/repos/positions.js';
import { queryEvents, queryPositions, type Common } from './common.js';
import {
  closeFuturesPosition,
  ensureFuturesSettings,
  foreignAmount,
  postFuturesOrder,
  readRisk,
  syncFuturesPosition,
} from './futuresPosition.js';
import type { SignalCtx, TradeDeps } from './types.js';

const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function createFuturesEngine(deps: TradeDeps & { common: Common }): {
  processFuturesSignal(ctx: SignalCtx): Promise<any>;
} {
  const { db, log, common } = deps;

  async function processFuturesSignal(ctx: SignalCtx): Promise<any> {
    const signalItem = ctx.bot;
    const config = ctx.config || {};
    const targetSymbol = ctx.targetSymbol;
    const targetSide = ctx.targetSide;
    const actionType = ctx.actionType;
    const creds = ctx.creds;
    const api_key_id = ctx.api_key_id;
    const price = ctx.price;
    const amount = ctx.amount;

    // ========================================================
    // 1. CLOSE FUTURES POSITION (CLOSE)
    // ========================================================
    if (actionType === 'close' && config.close && config.close.enabled) {
      // One-way mode has one position per symbol. Ignore signal direction.
      const mine = (await findPositions(db, { signalBotId: signalItem.id, symbol: targetSymbol, status: 'OPEN' })).filter(
        (p) => p.market_type === 'FUTURES' && (!targetSide || p.position_side === 'BOTH' || p.side === targetSide),
      );
      // Leave the user's position alone if we do not own it.
      if (mine.length === 0) {
        return { status: 'error', action: 'close', message: `No open position to close (${targetSymbol}).` };
      }
      for (const pos of mine) {
        try {
          await closeFuturesPosition(deps, creds, pos, 'WEBHOOK', 'WEBHOOK_CLOSE');
        } catch (closeErr) {
          const msg = errText(closeErr);
          log.error(`[FUTURES Close Error]: ${msg}`);
          await common.logBinanceError(pos.id, 'WEBHOOK', 'Close Position (FUTURES)', closeErr);
          return {
            status: 'error',
            action: 'close',
            message: msg,
            ...(closeErr instanceof OrderUnknownError ? { unknown: true } : {}),
          };
        }
      }
      return { status: 'success', action: 'close', message: 'FUTURES position closed successfully.' };
    }
    // ========================================================
    // 2. OPEN FUTURES POSITION / DCA (OPEN)
    // ========================================================
    else if (actionType === 'open') {
      const openConfig = config.open || {};
      if (targetSide !== 'BUY' && targetSide !== 'SELL') {
        throw new AppError('TRADE', 'Trade rejected: signal is missing side (BUY or SELL).', 400);
      }
      // Read position mode from the account, independent of bot settings.
      const mode = await common.sendBinanceRequest(creds, 'GET', 'FUTURES', '/fapi/v1/positionSide/dual', {});
      if (typeof mode?.dualSidePosition !== 'boolean') throw new AppError('TRADE', 'Could not read account position mode.', 400);
      const orderPositionSide = !mode.dualSidePosition ? 'BOTH' : targetSide === 'BUY' ? 'LONG' : 'SHORT';
      // Size market orders at live price. Signal price may deviate by at most 20%.
      const { basePrice, marketPrice } = resolveEntryPrices(
        price,
        await common.getCurrentPrice('FUTURES', targetSymbol, creds.isTestnet),
      );
      // Signal amount cannot exceed the bot's trade amount.
      let totalAmount = resolveEntryAmount(amount, openConfig.amount);

      const maxPosQty = openConfig.maxPosQty ? parseInt(String(openConfig.maxPosQty), 10) : 0;
      const maxPosSum = openConfig.maxPosSum ? parseFloat(String(openConfig.maxPosSum)) : 0;

      const hasMaxLong =
        typeof openConfig.maxLongQty !== 'undefined' &&
        openConfig.maxLongQty !== null &&
        String(openConfig.maxLongQty).trim() !== '';
      const maxLongQty = hasMaxLong ? parseInt(String(openConfig.maxLongQty), 10) : -1;

      const hasMaxShort =
        typeof openConfig.maxShortQty !== 'undefined' &&
        openConfig.maxShortQty !== null &&
        String(openConfig.maxShortQty).trim() !== '';
      const maxShortQty = hasMaxShort ? parseInt(String(openConfig.maxShortQty), 10) : -1;

      const sameSide = (
        await findPositions(db, { apiKeyId: api_key_id, symbol: targetSymbol, status: 'OPEN', marketType: 'FUTURES' })
      ).filter((p) => p.position_side === orderPositionSide || orderPositionSide === 'BOTH' || p.position_side === 'BOTH');
      // Binance merges same-side quantities into one position. Two bots cannot share it.
      const conflict = sameSide.find(
        (p) => p.signal_bot_id !== signalItem.id || p.position_side !== orderPositionSide || p.side !== targetSide,
      );
      if (conflict) {
        throw new AppError(
          'TRADE',
          `Trade rejected: Another open position exists for ${targetSymbol} (#${conflict.id} ${conflict.side}); close it first.`,
          400,
        );
      }
      let openPos: PositionRow | null = sameSide[0] ?? null;

      // Reject an existing open position on this symbol if DCA is OFF
      if (openPos && (!config.dca || !config.dca.enabled)) {
        throw new AppError(
          'TRADE',
          `Trade rejected: An open position already exists for this symbol (${targetSymbol} ${orderPositionSide}) and DCA is not enabled.`,
          400,
        );
      }

      // Check limits against current fills and pending entries.
      const synced = openPos ? await syncFuturesPosition(deps, creds, openPos.id) : null;
      if (openPos && synced) {
        if (!synced.open) {
          throw new AppError('TRADE', `Trade rejected: ${targetSymbol} position just closed; entry skipped.`, 400);
        }
        [openPos] = await findPositions(db, { id: openPos.id });
      }

      if (openPos) {
        // ========================================================
        // DCA MODE: A position is already open for this symbol.
        // Use dca.amount instead of open.amount and check DCA limits.
        // ========================================================
        let dcaAmount = parseFloat(String(config.dca.amount)) || totalAmount;
        const dcaMaxType = config.dca.maxType || 'none';
        const dcaMaxValue = parseFloat(String(config.dca.maxValue)) || 0;

        if (dcaMaxType === 'sum' && dcaMaxValue > 0) {
          const existingTotal = parseFloat(String(openPos.total_amount_usd || 0));
          if (existingTotal >= dcaMaxValue) {
            throw new AppError(
              'TRADE',
              `DCA rejected: Maximum total DCA budget reached (${existingTotal.toFixed(2)} / ${dcaMaxValue} USDT).`,
              400,
            );
          }
          // Trim budget to fit the limit
          if (existingTotal + dcaAmount > dcaMaxValue) {
            dcaAmount = dcaMaxValue - existingTotal;
            log.info(`DCA budget capped to limit: ${dcaAmount.toFixed(2)} USDT`);
          }
        } else if (dcaMaxType === 'qty' && dcaMaxValue > 0) {
          const count = dcaCount(await queryEvents(db, { xsignal_position_id: openPos.id }));
          if (count >= dcaMaxValue) {
            throw new AppError(
              'TRADE',
              `DCA rejected: Maximum DCA order count reached (Current: ${count}, Limit: ${dcaMaxValue}).`,
              400,
            );
          }
        }

        totalAmount = dcaAmount;
        log.info(`[FUTURES] DCA entry detected -> Budget: ${totalAmount} USDT`);
      }

      // Daily loss cap (bot setting): block entries if losses on positions closed today exceed the limit
      const dailyLossMsg = await dailyLossBlock(db, signalItem.id, openConfig.maxDailyLoss);
      if (dailyLossMsg) throw new AppError('TRADE', dailyLossMsg, 400);

      if (maxPosQty > 0 || maxPosSum > 0 || hasMaxLong || hasMaxShort) {
        // Check ONLY active API-opened futures positions (manual trades leave limits unaffected)
        const openDbPositions = await queryPositions(db, {
          xapi_key_id: api_key_id,
          xstatus: 'OPEN',
          xmarket_type: 'FUTURES',
        });
        const activeApiPositionsCount = openDbPositions ? openDbPositions.length : 0;
        let activeLongPositionsCount = 0;
        let activeShortPositionsCount = 0;
        let currentTotalNotional = 0;

        if (openDbPositions && openDbPositions.length > 0) {
          for (let p = 0; p < openDbPositions.length; p++) {
            const dbP = openDbPositions[p];
            let posAmountUsd = parseFloat(String(dbP.total_amount_usd || 0));
            if (posAmountUsd <= 0 && dbP.avg_entry_price && dbP.total_quantity) {
              posAmountUsd =
                parseFloat(String(dbP.avg_entry_price)) * parseFloat(String(dbP.total_quantity));
            }
            currentTotalNotional += posAmountUsd;

            // Legacy fix (4632:212-217): read side ("BUY"/"SELL") when position_side === "BOTH"
            const dbPosSide = (dbP.position_side || '').toUpperCase();
            const dbSide = (dbP.side || '').toUpperCase();
            if (
              dbPosSide === 'LONG' ||
              ((!dbPosSide || dbPosSide === 'BOTH') && (dbSide === 'BUY' || dbSide === 'LONG'))
            ) {
              activeLongPositionsCount++;
            } else if (
              dbPosSide === 'SHORT' ||
              ((!dbPosSide || dbPosSide === 'BOTH') && (dbSide === 'SELL' || dbSide === 'SHORT'))
            ) {
              activeShortPositionsCount++;
            }
          }
        }

        const isNewPosition = !openPos;

        if (isNewPosition && maxPosQty > 0 && activeApiPositionsCount >= maxPosQty) {
          throw new AppError(
            'TRADE',
            `Trade rejected: Maximum active API position limit reached (Current Open API: ${activeApiPositionsCount}, Limit: ${maxPosQty}).`,
            400,
          );
        }

        const isLongOrder = targetSide === 'BUY' || orderPositionSide === 'LONG';
        const isShortOrder = targetSide === 'SELL' || orderPositionSide === 'SHORT';

        if (isNewPosition && isLongOrder && hasMaxLong && activeLongPositionsCount >= maxLongQty) {
          throw new AppError(
            'TRADE',
            `Trade rejected: Maximum active LONG position limit reached (Current Open LONG: ${activeLongPositionsCount}, Limit: ${maxLongQty}).`,
            400,
          );
        }

        if (
          isNewPosition &&
          isShortOrder &&
          hasMaxShort &&
          activeShortPositionsCount >= maxShortQty
        ) {
          throw new AppError(
            'TRADE',
            `Trade rejected: Maximum active SHORT position limit reached (Current Open SHORT: ${activeShortPositionsCount}, Limit: ${maxShortQty}).`,
            400,
          );
        }

        if (maxPosSum > 0 && currentTotalNotional + totalAmount > maxPosSum) {
          throw new AppError(
            'TRADE',
            `Trade rejected: Exceeds maximum total API budget limit (Current: ${currentTotalNotional.toFixed(2)} USDT, Added: ${totalAmount} USDT, Limit: ${maxPosSum} USDT).`,
            400,
          );
        }
      }

      // Skip if the user's same-side position would merge. Verify settings before sending any order.
      const owned = synced?.remaining ?? 0;
      const risk = await readRisk(deps, creds, targetSymbol);
      const foreign = foreignAmount(risk, { side: targetSide, position_side: orderPositionSide }, owned);
      const filters = await common.getFuturesSymbolFilters(targetSymbol, creds.isTestnet);
      const tickSize = filters.tickSize;
      const stepSize = filters.stepSize;
      if (foreign >= num(stepSize) / 2) {
        throw new AppError(
          'TRADE',
          `Trade rejected: Account already has a position for ${targetSymbol} not opened by this bot (${foreign}).`,
          400,
        );
      }
      await ensureFuturesSettings(deps, creds, targetSymbol, config, risk);

      let currentPosId: number;
      if (!openPos) {
        const createdId = await common.createSignalPosition({
          user_id: signalItem.user_id,
          signal_bot_id: signalItem.id,
          api_key_id: api_key_id,
          market_type: 'FUTURES',
          symbol: targetSymbol,
          side: targetSide,
          position_side: orderPositionSide,
          status: 'OPEN',
          total_amount_usd: totalAmount,
          config_snapshot: config,
        });
        if (!createdId) throw new AppError('TRADE', 'Could not create position record; order not sent.', 500);
        currentPosId = createdId;
      } else {
        currentPosId = openPos.id;
      }
      const [position] = await findPositions(db, { id: currentPosId });
      if (!position) throw new AppError('TRADE', 'Could not load position record; order not sent.', 500);

      const isFuturesDca = !!(openPos && config.dca && config.dca.enabled);
      const futuresExecMode = isFuturesDca ? config.dca.orderType || 'market' : openConfig.mode;

      let entryOrdersPlaced = 0;
      let filled: { orderId: unknown; qty: unknown } | undefined;
      try {
        // OPEN / DCA
        if (futuresExecMode === 'scaled' && openConfig.scaled && openConfig.scaled.orders) {
          const scaledOrders = openConfig.scaled.orders;
          checkTiers(scaledOrders, totalAmount, targetSide === 'BUY', basePrice, Number(stepSize), filters.minNotional || 5);
          const orderTypeStr = String(openConfig.orderType || 'LIMIT')
            .toUpperCase()
            .replace('-', '_');

          for (let i = 0; i < scaledOrders.length; i++) {
            const step = scaledOrders[i];
            const offsetPercentage = parseFloat(String(step.ofs)) / 100;
            const piecePercentage = parseFloat(String(step.piece)) / 100;

            const targetPrice =
              targetSide === 'BUY'
                ? basePrice * (1 - offsetPercentage)
                : basePrice * (1 + offsetPercentage);

            const stepBudget = totalAmount * piecePercentage;
            const rawQuantity = stepBudget / targetPrice;

            const finalPrice = common.precisionRound(targetPrice, tickSize);
            const finalQuantity = common.quantityRound(rawQuantity, stepSize);

            const orderParams = {
              type: orderTypeStr,
              price: finalPrice,
              quantity: finalQuantity,
              timeInForce: 'GTC',
            };

            log.info(
              `Submitting tier ${i + 1} -> Price: ${orderParams.price}, Quantity: ${orderParams.quantity}`,
            );
            const orderResponse = await postFuturesOrder(deps, creds, position, 'en', orderParams);
            entryOrdersPlaced++;
            log.info(`Tier ${i + 1} submitted. OrderID: ${orderResponse.orderId}`);

            await common.insertSignalEventLog({
              signal_position_id: currentPosId,
              source: 'WEBHOOK',
              event_type: isFuturesDca ? 'DCA_SUBMITTED' : 'ENTRY_SUBMITTED',
              order_id: orderResponse.orderId,
              price: orderParams.price,
              quantity: orderParams.quantity,
              message: `Tier ${i + 1} entry order submitted (Price: ${orderParams.price}, Quantity: ${orderParams.quantity})`,
              raw_payload: orderResponse,
            });
          }
        } else if (futuresExecMode === 'limit') {
          const offsetPercentage =
            openConfig.price && parseFloat(String(openConfig.price))
              ? parseFloat(String(openConfig.price)) / 100
              : 0;

          const targetPrice =
            targetSide === 'BUY'
              ? basePrice * (1 - offsetPercentage)
              : basePrice * (1 + offsetPercentage);

          const rawQuantity = totalAmount / targetPrice;

          const finalPrice = common.precisionRound(targetPrice, tickSize);
          const finalQuantity = common.quantityRound(rawQuantity, stepSize);

          const orderParams = {
            type: String(openConfig.orderType || 'LIMIT')
              .toUpperCase()
              .replace('-', '_'),
            price: finalPrice,
            quantity: finalQuantity,
            timeInForce: 'GTC',
          };

          log.info(
            `Submitting limit order -> Price: ${orderParams.price}, Quantity: ${orderParams.quantity}`,
          );
          const orderResponse = await postFuturesOrder(deps, creds, position, 'en', orderParams);
          entryOrdersPlaced++;
          log.info(`Limit order submitted. OrderID: ${orderResponse.orderId}`);

          await common.insertSignalEventLog({
            signal_position_id: currentPosId,
            source: 'WEBHOOK',
            event_type: isFuturesDca ? 'DCA_SUBMITTED' : 'ENTRY_SUBMITTED',
            order_id: orderResponse.orderId,
            price: orderParams.price,
            quantity: orderParams.quantity,
            message: `Limit entry order submitted (Price: ${orderParams.price}, Quantity: ${orderParams.quantity})`,
            raw_payload: orderResponse,
          });
        } else if (futuresExecMode === 'market' || !futuresExecMode) {
          const rawQuantity = totalAmount / marketPrice;
          const finalQuantity = common.quantityRound(rawQuantity, stepSize);

          const orderParams = {
            type: 'MARKET',
            quantity: finalQuantity,
          };

          log.info(`Submitting market order -> Quantity: ${orderParams.quantity}`);
          const orderResponse = await postFuturesOrder(deps, creds, position, 'en', orderParams);
          entryOrdersPlaced++;
          filled = { orderId: orderResponse.orderId, qty: orderResponse.executedQty };
          log.info(
            `Market order submitted. OrderID: ${orderResponse.orderId}, Status: ${orderResponse.status}`,
          );

          await common.insertSignalEventLog({
            signal_position_id: currentPosId,
            source: 'WEBHOOK',
            event_type: isFuturesDca ? 'DCA_SUBMITTED' : 'ENTRY_SUBMITTED',
            order_id: orderResponse.orderId,
            price: marketPrice,
            quantity: finalQuantity,
            message: `${isFuturesDca ? 'DCA market entry order submitted' : 'Market entry order submitted'} (Quantity: ${finalQuantity}).`,
            raw_payload: orderResponse,
          });
        }
        // Protect fills known from the response immediately, even with the stream disconnected.
        await syncFuturesPosition(deps, creds, currentPosId, { source: 'WEBHOOK', seen: filled }).catch(async (syncErr) => {
          const reason = `Order sent, but TP/SL setup could not be verified: ${errText(syncErr)}`;
          log.error(`[FUTURES] ${targetSymbol}: ${reason}`);
          await common.logBinanceError(currentPosId, 'WEBHOOK', 'TP/SL Setup (FUTURES)', syncErr);
          common.notifier.protectionFailed(currentPosId, 'SL', reason);
        });
        return { status: 'success', action: 'open', positionId: currentPosId };
      } catch (openErr) {
        const msg = errText(openErr);
        log.error(`[FUTURES Error] Failed to submit order: ${msg}`);
        const unknown = openErr instanceof OrderUnknownError;
        // Unknown order status may mean a fill. Keep the record open for sync to resolve.
        if (!openPos && entryOrdersPlaced === 0 && !unknown) {
          await common.updateSignalPosition(currentPosId, { status: 'FAILED', close_reason: 'ERROR' });
        } else if (!unknown || entryOrdersPlaced > 0) {
          // Earlier tiers may have filled. Protect them without delay.
          await syncFuturesPosition(deps, creds, currentPosId, { source: 'WEBHOOK' }).catch((err) =>
            log.warn(`[FUTURES] Failed to sync ${targetSymbol}: ${errText(err)}`),
          );
        }
        await common.logBinanceError(currentPosId, 'WEBHOOK', 'Entry Order (FUTURES)', openErr);
        return { status: 'error', action: 'open', message: msg, ...(unknown ? { unknown: true } : {}) };
      }
    }
  }

  return { processFuturesSignal };
}
