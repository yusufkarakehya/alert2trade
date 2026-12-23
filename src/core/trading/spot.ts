/**
 * Spot signal engine:
 * - Close positions (MARKET SELL + open order cleanup)
 * - Open positions & DCA (scaled / limit [standard + grid] / market)
 * - After a market buy: TP+SL ? OCO, TP only ? LIMIT SELL (including grid sells),
 *   SL only ? STOP_LOSS_LIMIT
 *
 * NOTE: The lock is not reentrant. This engine takes NO lock internally
 * (handleSignal calls it under `withKeyLock`).
 */
import { OrderUnknownError } from '../binance/client.js';
import { AppError } from '../errors.js';
import { checkTiers, resolveEntryAmount, resolveEntryPrices } from './entryPrice.js';
import { dailyLossBlock, findPositions } from '../db/repos/positions.js';
import { QTY_EPSILON, closedQty, dcaCount, entryUnknown, findMissedSpotFills, spotOrderFee, unloggedSold } from './ownOrders.js';
import { closeSpotPosition } from './spotClose.js';
import { queryEvents, queryPositions, type Common } from './common.js';
import type { ProtectionKind } from '../notify/notifier.js';
import type { SignalCtx, TradeDeps } from './types.js';

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** If we cannot tell whether the order reached the exchange, mark the signal "unknown" instead of "failed". */
function unknownFlag(err: unknown): { unknown?: true } {
  return err instanceof OrderUnknownError ? { unknown: true } : {};
}

export function createSpotEngine(deps: TradeDeps & { common: Common }): {
  processSpotSignal(ctx: SignalCtx): Promise<any>;
} {
  const { db, log, common } = deps;

  /** Always report an unprotected position in the log, trade history and a notification. */
  async function protectionFailed(posId: number | null, kind: ProtectionKind, reason: string): Promise<void> {
    log.error(`[SPOT] Protection setup failed (${kind}): ${reason}`);
    if (!posId) return;
    await common.insertSignalEventLog({
      signal_position_id: posId,
      source: 'WEBHOOK',
      event_type: 'PROTECTION_FAILED',
      message: `[SPOT] ${kind} setup failed: ${reason}`,
    });
    common.notifier.protectionFailed(posId, kind, reason);
  }

  async function processSpotSignal(ctx: SignalCtx): Promise<any> {
    const signalItem = ctx.bot;
    const config = ctx.config || {};
    const targetSymbol = ctx.targetSymbol;
    const actionType = ctx.actionType;
    const creds = ctx.creds;
    const api_key_id = ctx.api_key_id;
    const price = ctx.price;
    const amount = ctx.amount;

    // ========================================================
    // 1. CLOSE SPOT POSITION
    // ========================================================
    if (actionType === 'close' && config.close && config.close.enabled) {
      const openPos = await common.getOpenSignalPosition({
        xsignal_bot_id: signalItem.id,
        xsymbol: targetSymbol,
      });

      // Leave user orders alone if the position is not ours.
      if (!openPos) {
        return { status: 'error', action: 'close', message: `No open position to close (${targetSymbol}).` };
      }

      try {
        const closed = await closeSpotPosition(deps, creds, openPos, 'WEBHOOK');
        const costUsd =
          Number(openPos.total_amount_usd) || Number(openPos.avg_entry_price) * Number(openPos.total_quantity) || 1;
        const pnlPct = (closed.realizedPnl / costUsd) * 100;
        const fields: Record<string, unknown> = {
          status: 'CLOSED',
          close_reason: 'WEBHOOK_CLOSE',
          realized_pnl: closed.realizedPnl,
          realized_pnl_pct: pnlPct,
        };
        if (closed.avgPrice > 0) fields.avg_close_price = closed.avgPrice;
        await common.updateSignalPosition(openPos.id, fields);
        await common.insertSignalEventLog({
          signal_position_id: openPos.id,
          source: 'WEBHOOK',
          event_type: 'MANUAL_CLOSE',
          order_id: closed.order ? closed.order.orderId : null,
          price: closed.avgPrice > 0 ? closed.avgPrice : null,
          quantity: closed.qty > 0 ? closed.qty : null,
          message:
            closed.qty > 0
              ? `SPOT position closed by signal. Realized PnL: ${closed.realizedPnl.toFixed(4)} USDT (${pnlPct.toFixed(2)}%)`
              : 'No coins left to sell; position record closed only.',
          raw_payload: closed.order,
        });
        return { status: 'success', action: 'close', message: 'SPOT position closed successfully.' };
      } catch (spotCloseErr) {
        const msg = errText(spotCloseErr);
        log.error(`[SPOT Close Error]: ${msg}`);
        await common.logBinanceError(openPos.id, 'WEBHOOK', 'Close Position (SPOT)', spotCloseErr);
        return { status: 'error', action: 'close', message: msg, ...unknownFlag(spotCloseErr) };
      }
    }
    // ========================================================
    // 2. OPEN SPOT POSITION / DCA
    // ========================================================
    else if (actionType === 'open') {
      const openConfig = config.open || {};
      // Size market orders at the live price. The signal price may differ by at most 20%.
      const { basePrice, marketPrice } = resolveEntryPrices(
        price,
        await common.getCurrentPrice('SPOT', targetSymbol, creds.isTestnet),
      );
      // The signal amount cannot exceed the bot's trade amount.
      let totalAmount = resolveEntryAmount(amount, openConfig.amount);

      const maxPosQty = openConfig.maxPosQty ? parseInt(String(openConfig.maxPosQty), 10) : 0;
      const maxPosSum = openConfig.maxPosSum ? parseFloat(String(openConfig.maxPosSum)) : 0;
      const hasMaxLong =
        typeof openConfig.maxLongQty !== 'undefined' &&
        openConfig.maxLongQty !== null &&
        String(openConfig.maxLongQty).trim() !== '';
      const maxLongQty = hasMaxLong ? parseInt(String(openConfig.maxLongQty), 10) : -1;

      const openPos = await common.getOpenSignalPosition({
        xsignal_bot_id: signalItem.id,
        xsymbol: targetSymbol,
      });
      let currentPosId: number | null = openPos ? openPos.id : null;

      // Reject if a spot position is already open for this symbol and DCA is disabled.
      if (openPos && (!config.dca || !config.dca.enabled)) {
        throw new AppError(
          'TRADE',
          `Trade rejected: An open SPOT position already exists for this symbol (${targetSymbol}) and DCA is not enabled.`,
          400,
        );
      }

      // Bot daily loss limit: block entries if losses on positions closed today exceed the limit.
      const dailyLossMsg = await dailyLossBlock(db, signalItem.id, openConfig.maxDailyLoss);
      if (dailyLossMsg) throw new AppError('TRADE', dailyLossMsg, 400);

      if (maxPosQty > 0 || maxPosSum > 0 || hasMaxLong) {
        const openSpotPositions = await queryPositions(db, {
          xapi_key_id: api_key_id,
          xstatus: 'OPEN',
          xmarket_type: 'SPOT',
        });
        const spotCount = openSpotPositions ? openSpotPositions.length : 0;
        let spotTotalUsd = 0;
        if (openSpotPositions && openSpotPositions.length > 0) {
          for (let sp = 0; sp < openSpotPositions.length; sp++) {
            spotTotalUsd += parseFloat(String(openSpotPositions[sp].total_amount_usd || 0));
          }
        }
        if (maxPosQty > 0 && spotCount >= maxPosQty && !openPos) {
          throw new AppError(
            'TRADE',
            `Trade rejected: Maximum active SPOT position limit reached (Current: ${spotCount}, Limit: ${maxPosQty}).`,
            400,
          );
        }
        if (hasMaxLong && spotCount >= maxLongQty && !openPos) {
          throw new AppError(
            'TRADE',
            `Trade rejected: Maximum active SPOT (LONG) position limit reached (Current: ${spotCount}, Limit: ${maxLongQty}).`,
            400,
          );
        }
        if (maxPosSum > 0 && spotTotalUsd + totalAmount > maxPosSum) {
          throw new AppError(
            'TRADE',
            `Trade rejected: Exceeds maximum total SPOT budget limit (Current: ${spotTotalUsd.toFixed(2)} USDT, Added: ${totalAmount} USDT, Limit: ${maxPosSum} USDT).`,
            400,
          );
        }
      }

      const filters = await common.getSpotSymbolFilters(targetSymbol, creds.isTestnet);
      const tickSize = filters.tickSize;
      const stepSize = filters.stepSize;

      if (!currentPosId) {
        currentPosId = await common.createSignalPosition({
          user_id: signalItem.user_id,
          signal_bot_id: signalItem.id,
          api_key_id: api_key_id,
          market_type: 'SPOT',
          symbol: targetSymbol,
          side: 'BUY',
          position_side: 'BOTH',
          status: 'OPEN',
          total_amount_usd: totalAmount,
          config_snapshot: config,
        });
      } else if (openPos && config.dca && config.dca.enabled) {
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
          if (existingTotal + dcaAmount > dcaMaxValue) {
            dcaAmount = dcaMaxValue - existingTotal;
            log.info(`DCA budget capped to limit: ${dcaAmount.toFixed(2)} USDT`);
          }
        } else if (dcaMaxType === 'qty' && dcaMaxValue > 0) {
          const count = dcaCount(await queryEvents(db, { xsignal_position_id: currentPosId }));
          if (count >= dcaMaxValue) {
            throw new AppError(
              'TRADE',
              `DCA rejected: Maximum DCA order count reached (Current: ${count}, Limit: ${dcaMaxValue}).`,
              400,
            );
          }
        }

        totalAmount = dcaAmount;
        log.info(`[SPOT] DCA entry detected -> Budget: ${totalAmount} USDT`);
      } else {
        throw new AppError(
          'TRADE',
          `Trade rejected: An open SPOT position already exists for this symbol (${targetSymbol}) and DCA is not enabled.`,
          400,
        );
      }

      // A buy with a lost response may have filled. Wait for its outcome before buying again, including DCA.
      if (openPos && entryUnknown(openPos, await queryEvents(db, { xsignal_position_id: openPos.id }), deps.now().getTime())) {
        throw new AppError('TRADE', `Trade rejected: the result of the previous buy order for ${targetSymbol} is not known yet.`, 400);
      }

      // A closing TP/SL may have filled before its event was processed, leaving any extra coins unmanaged.
      if (openPos) {
        const past = await queryEvents(db, { xsignal_position_id: openPos.id });
        const { missed } = await findMissedSpotFills(common.sendBinanceRequest, common.convertFeeToUsdt, creds, openPos, past);
        if (missed.length > 0) {
          throw new AppError('TRADE', `Trade rejected: an order of the ${targetSymbol} position was just filled and is still being recorded.`, 400);
        }
      }

      // Do not send an order if we cannot record the position for tracking and protection.
      if (!currentPosId) throw new AppError('INTERNAL', 'Could not create position record; order not sent.', 500);
      const posRef = openPos ?? (await findPositions(db, { id: currentPosId }))[0];
      if (!posRef) throw new AppError('INTERNAL', 'Could not load position record; order not sent.', 500);

      const isSpotDcaMode = !!(openPos && config.dca && config.dca.enabled);
      const spotExecMode = isSpotDcaMode ? config.dca.orderType || 'market' : openConfig.mode;

      let entryOrdersPlaced = 0;
      try {
        // 1. SCALED BUY
        if (spotExecMode === 'scaled' && openConfig.scaled && openConfig.scaled.orders) {
          const scaledOrders = openConfig.scaled.orders;
          checkTiers(scaledOrders, totalAmount, true, basePrice, Number(stepSize), filters.minNotional || 5);

          for (let i = 0; i < scaledOrders.length; i++) {
            const step = scaledOrders[i];
            const offsetPercentage = parseFloat(String(step.ofs)) / 100;
            const piecePercentage = parseFloat(String(step.piece)) / 100;

            const targetPrice = basePrice * (1 - offsetPercentage);
            const stepBudget = totalAmount * piecePercentage;
            const rawQuantity = stepBudget / targetPrice;

            const finalPrice = common.precisionRound(targetPrice, tickSize);
            const finalQuantity = common.quantityRound(rawQuantity, stepSize);

            const orderParams = {
              symbol: targetSymbol,
              side: 'BUY',
              type: 'LIMIT',
              timeInForce: 'GTC',
              price: finalPrice,
              quantity: finalQuantity,
            };

            log.info(
              `[SPOT] Submitting tier ${i + 1} -> Price: ${orderParams.price}, Quantity: ${orderParams.quantity}`,
            );
            const orderResponse = await common.postSpotOrder(creds, posRef, orderParams);
            entryOrdersPlaced++;

            await common.insertSignalEventLog({
              signal_position_id: currentPosId,
              source: 'WEBHOOK',
              event_type: isSpotDcaMode ? 'DCA_SUBMITTED' : 'ENTRY_SUBMITTED',
              order_id: orderResponse ? orderResponse.orderId : null,
              price: orderParams.price,
              quantity: orderParams.quantity,
              message: `[SPOT] Tier ${i + 1} entry order submitted (Price: ${orderParams.price}, Quantity: ${orderParams.quantity})`,
              raw_payload: orderResponse,
            });
          }
        }
        // 2. LIMIT BUY (STANDARD OR SPOT GRID)
        else if (spotExecMode === 'limit') {
          const isGridBot = !!(config.grid && config.grid.enabled);
          let targetPrice = 0;
          if (isGridBot && config.grid.buyPrice && parseFloat(String(config.grid.buyPrice)) > 0) {
            targetPrice = parseFloat(String(config.grid.buyPrice));
          } else {
            const offsetPercentage =
              openConfig.price && parseFloat(String(openConfig.price))
                ? parseFloat(String(openConfig.price)) / 100
                : 0;
            targetPrice = basePrice * (1 - offsetPercentage);
          }
          const rawQuantity = totalAmount / targetPrice;

          const finalPrice = common.precisionRound(targetPrice, tickSize);
          const finalQuantity = common.quantityRound(rawQuantity, stepSize);

          const orderParams = {
            symbol: targetSymbol,
            side: 'BUY',
            type: 'LIMIT',
            timeInForce: 'GTC',
            price: finalPrice,
            quantity: finalQuantity,
          };

          log.info(
            `[SPOT] Submitting limit buy -> Price: ${orderParams.price}, Quantity: ${orderParams.quantity}`,
          );
          const orderResponse = await common.postSpotOrder(creds, posRef, orderParams);
          entryOrdersPlaced++;

          await common.insertSignalEventLog({
            signal_position_id: currentPosId,
            source: 'WEBHOOK',
            event_type: isSpotDcaMode ? 'DCA_SUBMITTED' : 'ENTRY_SUBMITTED',
            order_id: orderResponse ? orderResponse.orderId : null,
            price: orderParams.price,
            quantity: orderParams.quantity,
            message: `[SPOT] Limit buy order submitted (Price: ${orderParams.price}, Quantity: ${orderParams.quantity})`,
            raw_payload: orderResponse,
          });
        }
        // 3. MARKET BUY
        else if (spotExecMode === 'market' || !spotExecMode) {
          const rawQuantity = totalAmount / marketPrice;
          const finalQuantity = common.quantityRound(rawQuantity, stepSize);

          const orderParams = {
            symbol: targetSymbol,
            side: 'BUY',
            type: 'MARKET',
            quantity: finalQuantity,
          };

          log.info(`[SPOT] Submitting market buy -> Quantity: ${orderParams.quantity}`);
          const orderResponse = await common.postSpotOrder(creds, posRef, orderParams);
          entryOrdersPlaced++;
          log.info(
            `[SPOT] Market buy succeeded. OrderID: ${orderResponse.orderId}, Status: ${orderResponse.status}`,
          );

          const actualExecutedQty =
            orderResponse.executedQty && parseFloat(String(orderResponse.executedQty)) > 0
              ? parseFloat(String(orderResponse.executedQty))
              : parseFloat(finalQuantity);

          const actualEntryPrice =
            orderResponse.cummulativeQuoteQty &&
            parseFloat(String(orderResponse.cummulativeQuoteQty)) > 0 &&
            actualExecutedQty > 0
              ? parseFloat(String(orderResponse.cummulativeQuoteQty)) / actualExecutedQty
              : marketPrice;

          const isSpotMarketDca = !!(openPos && parseFloat(String(openPos.total_quantity || 0)) > 0);
          let fee = { usdt: 0, base: 0, asset: 'USDT' };
          try {
            fee = await spotOrderFee(common.sendBinanceRequest, common.convertFeeToUsdt, creds, targetSymbol, orderResponse);
          } catch (eFee) {
            log.warn(`[SPOT] Could not read fee: ${errText(eFee)}`);
          }
          // Fees deducted from the purchased coin reduce holdings. Binance rejects TP/SL orders above that balance.
          const netQty = actualExecutedQty - fee.base;
          let newSpotTotalQty = netQty;
          let newSpotTotalUsd = actualEntryPrice * netQty;
          let newSpotAvgPrice = actualEntryPrice;

          let soldNow = 0;
          if (isSpotMarketDca && openPos) {
            const past = await queryEvents(db, { xsignal_position_id: openPos.id });
            const oldSpotQty = parseFloat(String(openPos.total_quantity || 0));
            const oldSpotUsd = parseFloat(String(openPos.total_amount_usd || 0));
            newSpotTotalQty = oldSpotQty + netQty;
            newSpotTotalUsd = oldSpotUsd + actualEntryPrice * netQty;
            // Exclude sold quantities from the average. Use only the cost of remaining holdings.
            const held = Math.max(0, oldSpotQty - closedQty(past));
            newSpotAvgPrice =
              held + netQty > 0
                ? ((parseFloat(String(openPos.avg_entry_price)) || 0) * held + actualEntryPrice * netQty) / (held + netQty)
                : actualEntryPrice;

            // Clear old TP orders
            try {
              soldNow = unloggedSold(await common.cancelOwnSpotOrders(creds, targetSymbol, posRef, (o) => o.side === 'SELL'), past);
            } catch (eOld) {
              log.warn(`[SPOT] Warning while canceling old TP/SL: ${errText(eOld)}`);
            }
          }

          if (currentPosId) {
            await common.updateSignalPosition(currentPosId, {
              avg_entry_price: newSpotAvgPrice,
              total_quantity: newSpotTotalQty,
              total_amount_usd: newSpotTotalUsd,
              realized_pnl: (openPos ? Number(openPos.realized_pnl) || 0 : 0) - fee.usdt,
            });
          }

          await common.insertSignalEventLog({
            signal_position_id: currentPosId,
            source: 'WEBHOOK',
            event_type: isSpotMarketDca ? 'DCA_FILLED' : 'ENTRY_FILLED',
            order_id: orderResponse.orderId,
            price: actualEntryPrice,
            quantity: actualExecutedQty,
            message: `${isSpotMarketDca ? '[SPOT] DCA buy filled' : '[SPOT] Market buy filled'} (Avg Price: ${actualEntryPrice}, Quantity: ${actualExecutedQty}, New Position: ${newSpotTotalQty} @ ${newSpotAvgPrice.toFixed(4)})`,
            raw_payload: orderResponse,
          });

          // LEGACY FIX: DCA cancels the old TP/SL, so the replacement covers the whole position
          // (total quantity and average price). Previously only the last buy was protected.
          // Scaled TP fills are already sold. Protect only the remaining quantity.
          const heldQty = openPos
            ? newSpotTotalQty - soldNow - closedQty(await queryEvents(db, { xsignal_position_id: openPos.id }))
            : newSpotTotalQty;
          const hasSpotTP = !!(
            config.tp &&
            config.tp.enabled &&
            config.tp.orders &&
            config.tp.orders.length > 0
          );
          const hasSpotSL = !!(config.sl && config.sl.enabled && config.sl.ofs);

          // CASE 1: BOTH TP AND SL ENABLED -> BINANCE SPOT OCO ORDERS (One-Cancels-the-Other)
          if (hasSpotTP && hasSpotSL) {
            const slOffsetPercent = parseFloat(String(config.sl.ofs)) / 100;
            const slTargetPrice = newSpotAvgPrice * (1 - slOffsetPercent);
            const slStopPrice = common.precisionRound(slTargetPrice, tickSize);
            const slLimitPrice = common.precisionRound(slTargetPrice * 0.995, tickSize);
            const spotMinNotional = filters.minNotional || 5.0;

            const tpOrders = config.tp.orders;
            let allocatedQty = 0;
            const safeTotalQty = common.quantityRound(heldQty, stepSize);
            const safeTotalQtyNum = parseFloat(safeTotalQty);

            for (let t = 0; t < tpOrders.length; t++) {
              const tpStep = tpOrders[t];
              const tpOffsetPercent = parseFloat(String(tpStep.ofs)) / 100;
              const tpPiecePercent = parseFloat(String(tpStep.piece)) / 100;

              const tpTargetPrice = newSpotAvgPrice * (1 + tpOffsetPercent);
              let isLastStep = t === tpOrders.length - 1;
              let tpRawQty = isLastStep
                ? safeTotalQtyNum - allocatedQty
                : safeTotalQtyNum * tpPiecePercent;
              if (tpRawQty <= 0) tpRawQty = safeTotalQtyNum * tpPiecePercent;

              const tpFinalPrice = common.precisionRound(tpTargetPrice, tickSize);
              let tpFinalQty = common.quantityRound(tpRawQty, stepSize);

              // Merge remaining levels into this one if their combined value falls below the minimum, or they would lack a stop.
              const rest = safeTotalQtyNum - allocatedQty - parseFloat(tpFinalQty);
              if (!isLastStep && rest * parseFloat(slLimitPrice) < spotMinNotional) {
                tpFinalQty = common.quantityRound(safeTotalQtyNum - allocatedQty + QTY_EPSILON, stepSize);
                isLastStep = true;
              }

              const tpNotional = parseFloat(tpFinalPrice) * parseFloat(tpFinalQty);
              const slNotional = parseFloat(slLimitPrice) * parseFloat(tpFinalQty);

              if (tpNotional < spotMinNotional || slNotional < spotMinNotional) {
                const totalSlNotional = parseFloat(slLimitPrice) * safeTotalQtyNum;
                const totalTpNotional = parseFloat(tpFinalPrice) * safeTotalQtyNum;

                if (
                  allocatedQty === 0 &&
                  totalSlNotional >= spotMinNotional &&
                  totalTpNotional >= spotMinNotional
                ) {
                  log.warn(
                    `[SPOT OCO] Tier notional (${tpNotional.toFixed(2)} USDT / SL: ${slNotional.toFixed(2)} USDT) is below minNotional (${spotMinNotional} USDT). Combining full position (${safeTotalQty}) into a single OCO order.`,
                  );
                  tpFinalQty = safeTotalQty;
                  isLastStep = true;
                } else {
                  log.warn(
                    `[SPOT OCO] Tier ${t + 1} is below minNotional (TP: ${tpNotional.toFixed(2)} USDT, SL: ${slNotional.toFixed(2)} USDT < ${spotMinNotional} USDT).`,
                  );
                  if (totalSlNotional < spotMinNotional) {
                    log.error(
                      `[SPOT OCO] Error: Total position at Stop Loss drops below 5 USDT (${totalSlNotional.toFixed(2)} USDT < ${spotMinNotional} USDT). Binance Spot will reject OCO.`,
                    );
                    if (totalTpNotional >= spotMinNotional && allocatedQty === 0) {
                      try {
                        await common.postSpotOrder(creds, posRef, {
                          symbol: targetSymbol,
                          side: 'SELL',
                          type: 'LIMIT',
                          timeInForce: 'GTC',
                          quantity: safeTotalQty,
                          price: tpFinalPrice,
                        });
                        log.info(
                          `[SPOT OCO] Placed fallback Take Profit (LIMIT SELL) order -> Price: ${tpFinalPrice}, Quantity: ${safeTotalQty}`,
                        );
                      } catch (eFallback) {
                        log.error(`[SPOT OCO] Fallback TP error: ${errText(eFallback)}`);
                      }
                    }
                    await protectionFailed(currentPosId, 'SL', `Amount is too small for SL (${totalSlNotional.toFixed(2)} USDT, minimum ${spotMinNotional} USDT).`);
                    break;
                  }
                  await protectionFailed(currentPosId, 'OCO', `Tier ${t + 1} amount must be at least ${spotMinNotional} USDT.`);
                  continue;
                }
              }

              if (parseFloat(tpFinalQty) > 0) {
                allocatedQty += parseFloat(tpFinalQty);
                const ocoParams = {
                  symbol: targetSymbol,
                  side: 'SELL',
                  quantity: tpFinalQty,
                  price: tpFinalPrice,
                  stopPrice: slStopPrice,
                  stopLimitPrice: slLimitPrice,
                  stopLimitTimeInForce: 'GTC',
                };

                try {
                  log.info(
                    `[SPOT OCO] Submitting tier ${t + 1} -> TP: ${ocoParams.price}, SL Stop: ${ocoParams.stopPrice}, SL Limit: ${ocoParams.stopLimitPrice}, Quantity: ${ocoParams.quantity}`,
                  );
                  const ocoRes = await common.postSpotOco(creds, posRef, ocoParams);
                  const listId = ocoRes ? ocoRes.orderListId || ocoRes.listClientOrderId : null;
                  log.info(`[SPOT OCO] Tier ${t + 1} placed. ListId: ${listId}`);

                  await common.insertSignalEventLog({
                    signal_position_id: currentPosId,
                    source: 'WEBHOOK',
                    event_type: 'OCO_PLACED',
                    order_id: listId,
                    price: tpFinalPrice,
                    quantity: tpFinalQty,
                    message: `[SPOT OCO] Tier ${t + 1} placed (TP Limit: ${tpFinalPrice} | SL Stop: ${slStopPrice}, Quantity: ${tpFinalQty})`,
                    raw_payload: ocoRes,
                  });
                } catch (ocoErr) {
                  await protectionFailed(currentPosId, 'OCO', errText(ocoErr));
                }

                if (isLastStep) {
                  break;
                }
              }
            }
          }
          // CASE 2: TP ONLY (NO SL) -> STANDARD LIMIT SELL (OR SPOT GRID SELL)
          else if (hasSpotTP) {
            const isGridBot = !!(config.grid && config.grid.enabled);
            const tpOrders = config.tp.orders;
            let allocatedQty = 0;
            for (let t = 0; t < tpOrders.length; t++) {
              const tpStep = tpOrders[t];
              const tpPiecePercent = parseFloat(String(tpStep.piece)) / 100;
              let tpTargetPrice = 0;

              if (
                isGridBot &&
                config.grid.mode === 'range' &&
                config.grid.sellPrice &&
                parseFloat(String(config.grid.sellPrice)) > 0
              ) {
                tpTargetPrice = parseFloat(String(config.grid.sellPrice));
              } else if (
                isGridBot &&
                config.grid.mode === 'percent' &&
                config.grid.targetProfitPct &&
                parseFloat(String(config.grid.targetProfitPct)) > 0
              ) {
                tpTargetPrice =
                  newSpotAvgPrice * (1 + parseFloat(String(config.grid.targetProfitPct)) / 100);
              } else {
                const tpOffsetPercent = parseFloat(String(tpStep.ofs)) / 100;
                tpTargetPrice = newSpotAvgPrice * (1 + tpOffsetPercent);
              }

              const isLastStep = t === tpOrders.length - 1;
              let tpRawQty = isLastStep
                ? heldQty - allocatedQty
                : heldQty * tpPiecePercent;
              if (tpRawQty <= 0) tpRawQty = heldQty * tpPiecePercent;

              const tpFinalPrice = common.precisionRound(tpTargetPrice, tickSize);
              const tpFinalQty = common.quantityRound(tpRawQty, stepSize);

              if (parseFloat(tpFinalQty) > 0) {
                allocatedQty += parseFloat(tpFinalQty);
                const tpParams = {
                  symbol: targetSymbol,
                  side: 'SELL',
                  type: 'LIMIT',
                  timeInForce: 'GTC',
                  price: tpFinalPrice,
                  quantity: tpFinalQty,
                };

                try {
                  log.info(
                    `[SPOT] Submitting TP tier ${t + 1} -> Price: ${tpParams.price}, Quantity: ${tpParams.quantity}`,
                  );
                  const tpRes = await common.postSpotOrder(creds, posRef, tpParams);
                  log.info(`[SPOT] TP tier ${t + 1} placed. OrderID: ${tpRes.orderId}`);

                  await common.insertSignalEventLog({
                    signal_position_id: currentPosId,
                    source: 'WEBHOOK',
                    event_type: 'TP_PLACED',
                    order_id: tpRes.orderId,
                    price: tpFinalPrice,
                    quantity: tpFinalQty,
                    message: `[SPOT] TP tier ${t + 1} submitted (Price: ${tpFinalPrice}, Quantity: ${tpFinalQty})`,
                    raw_payload: tpRes,
                  });
                } catch (tpErr) {
                  await protectionFailed(currentPosId, 'TP', errText(tpErr));
                }
              }
            }
          }
          // CASE 3: SL ONLY (NO TP) -> STANDARD STOP_LOSS_LIMIT
          else if (hasSpotSL) {
            const slOffsetPercent = parseFloat(String(config.sl.ofs)) / 100;
            const slTargetPrice = newSpotAvgPrice * (1 - slOffsetPercent);
            const slStopPrice = common.precisionRound(slTargetPrice, tickSize);
            const slLimitPrice = common.precisionRound(slTargetPrice * 0.995, tickSize);

            const slParams = {
              symbol: targetSymbol,
              side: 'SELL',
              type: 'STOP_LOSS_LIMIT',
              timeInForce: 'GTC',
              stopPrice: slStopPrice,
              price: slLimitPrice,
              quantity: common.quantityRound(heldQty, stepSize),
            };

            try {
              log.info(
                `[SPOT] Submitting Stop Loss -> Stop: ${slParams.stopPrice}, Limit: ${slParams.price}`,
              );
              const slRes = await common.postSpotOrder(creds, posRef, slParams);
              log.info(`[SPOT] Stop Loss placed. OrderID: ${slRes.orderId}`);

              await common.insertSignalEventLog({
                signal_position_id: currentPosId,
                source: 'WEBHOOK',
                event_type: 'SL_PLACED',
                order_id: slRes.orderId,
                price: slStopPrice,
                quantity: slParams.quantity,
                message: `[SPOT] Stop Loss submitted (Stop: ${slStopPrice}, Limit: ${slLimitPrice})`,
                raw_payload: slRes,
              });
            } catch (slErr) {
              await protectionFailed(currentPosId, 'SL', errText(slErr));
            }
          }
        }
        return { status: 'success', action: 'open', positionId: currentPosId };
      } catch (spotOpenErr) {
        const msg = errText(spotOpenErr);
        log.error(`[SPOT Error] Failed to submit order: ${msg}`);
        if (currentPosId) {
          // LEGACY FIX: Never mark the position FAILED on DCA or once a buy order has been sent.
          // An order with an unknown outcome may have filled. Keep the record open for reconciliation with the exchange.
          if (!openPos && entryOrdersPlaced === 0 && !(spotOpenErr instanceof OrderUnknownError)) {
            await common.updateSignalPosition(currentPosId, {
              status: 'FAILED',
              close_reason: 'ERROR',
            });
          }
          if (spotOpenErr instanceof OrderUnknownError) {
            await common.insertSignalEventLog({
              signal_position_id: currentPosId,
              source: 'WEBHOOK',
              event_type: 'ENTRY_UNKNOWN',
              message: '[SPOT] No answer for the buy order; its result is being tracked on the exchange.',
            });
          }
          await common.logBinanceError(
            currentPosId,
            'WEBHOOK',
            'Entry Order (SPOT)',
            spotOpenErr,
          );
        }
        return { status: 'error', action: 'open', message: msg, ...unknownFlag(spotOpenErr) };
      }
    }
  }

  return { processSpotSignal };
}
