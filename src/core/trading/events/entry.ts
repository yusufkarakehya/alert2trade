/**
 * WebSocket stream: rebuild TPs and update SL/SLX after entry or DCA fills.
 */
import { queryEvents } from '../common.js';
import { QTY_EPSILON, baseAssetOf, closedQty, entryLogged, isAddedBuy, openOwnOrders, unloggedSold } from '../ownOrders.js';
import { errText, type EventCtx, type EventHandlerDeps } from './context.js';

export async function handleEntryFilled(
  deps: EventHandlerDeps,
  ctx: EventCtx,
): Promise<{ status: string; action?: string; message?: string }> {
  const { log, common } = deps;
  const {
    openPos,
    currentPosId,
    targetSymbol,
    streamMarket,
    creds,
    avgPrice,
    accumulatedQty,
    side,
    orderId,
    rawOrder,
    rawOrderObj,
    botConfig,
    filters,
    tickSize,
    stepSize,
  } = ctx;

  log.info(
    `[Stream] Entry order filled (${streamMarket}): ${targetSymbol} ${side} | Price: ${avgPrice} | Quantity: ${accumulatedQty}`,
  );

  // Skip positions no longer open in the database (e.g. an old orphaned entry after a stop)
  if (!currentPosId || !openPos || openPos.status !== 'OPEN') {
    log.info(
      `[Stream] ENTRY_FILLED skipped: no active OPEN position found for ${targetSymbol} or it just closed. Orphan orders will not be placed.`,
    );
    return { status: 'skipped', message: 'No active OPEN position found.' };
  }

  // The webhook (spot.ts) processes spot MARKET buys synchronously, recording quantity
  // and placing TP/SL. Processing the same fill here doubled the quantity.
  if (String(ctx.orderType || '').toUpperCase() === 'MARKET') {
    log.info(
      `[Stream] ENTRY_FILLED skipped: Spot market buy already handled on webhook (${targetSymbol}).`,
    );
    return { status: 'skipped', message: 'Spot market buy already handled on webhook.' };
  }

  if (botConfig) {
    const prevPosQty =
      openPos && openPos.total_quantity ? parseFloat(String(openPos.total_quantity)) : 0;
    const isDcaOrScaledAddition = prevPosQty > 0;

    // Spot fills may repeat (partial fills, startup reconciliation). Subtract the processed portion.
    const spotAcc = parseFloat(String(accumulatedQty ?? 0)) || 0;
    const past = await queryEvents(deps.db, { xsignal_position_id: currentPosId });
    const spotLogged = entryLogged(past, orderId);
    const spotClosed = closedQty(past);
    if (spotAcc - spotLogged.qty <= QTY_EPSILON) {
      return { status: 'skipped', message: 'This fill was already processed.' };
    }

    let addedCost = 0;
    let posEntryPrice = avgPrice !== null && avgPrice !== undefined ? parseFloat(String(avgPrice)) || 0 : 0;
    let totalPositionQty =
      accumulatedQty !== null && accumulatedQty !== undefined
        ? parseFloat(String(accumulatedQty)) || 0
        : 0;

    try {
      // SPOT: previous quantity plus the unprocessed portion of this order (partial fills accumulate),
      // less fees deducted in coin. Use weighted average price.
      const newQty = spotAcc - spotLogged.qty;
      const newQuote = spotAcc * posEntryPrice - spotLogged.quote;
      const prevAvg = parseFloat(String(openPos.avg_entry_price)) || 0;
      const base = baseAssetOf(targetSymbol);
      const baseFee = ctx.commissionAsset === base ? ctx.commission || 0 : 0;
      const netQty = newQty - baseFee;
      totalPositionQty = prevPosQty + netQty;
      // Exclude sold quantity from the average. Use only remaining cost.
      const left = Math.max(0, prevPosQty - spotClosed);
      posEntryPrice = (prevAvg * left + (newQuote / newQty) * netQty) / (left + netQty);
      addedCost = (newQuote / newQty) * netQty;

      // Cap at wallet holdings if lower (user may have sold).
      // Skip the deduction if our partially filled TP explains the decrease. Its sale counts separately.
      const ownOpen = await openOwnOrders(common.sendBinanceRequest, creds, targetSymbol, openPos).catch((err) => {
        // Continue so the wallet cap still applies.
        log.warn(`[Stream] Could not read open orders (${targetSymbol}): ${errText(err)}`);
        return [];
      });
      const selling = unloggedSold(ownOpen, past);
      const acc = await common.sendBinanceRequest(creds, 'GET', 'SPOT', '/api/v3/account');
      const bal = Array.isArray(acc?.balances) ? acc.balances.find((b: any) => b.asset === base) : null;
      if (bal) {
        const held = (parseFloat(String(bal.free)) || 0) + (parseFloat(String(bal.locked)) || 0);
        totalPositionQty = Math.min(totalPositionQty, held + spotClosed + selling);
      }
    } catch (ePos) {
      log.warn(`[Stream] Position info lookup warning: ${errText(ePos)}`);
    }

    if (totalPositionQty <= 0 && accumulatedQty !== null && accumulatedQty !== undefined) {
      totalPositionQty = parseFloat(String(accumulatedQty)) || 0;
    }
    if (posEntryPrice <= 0 && avgPrice !== null && avgPrice !== undefined) {
      posEntryPrice = parseFloat(String(avgPrice)) || 0;
    }

    const isAddition = isAddedBuy(openPos, prevPosQty, past, orderId, rawOrderObj?.time ?? rawOrderObj?.O);

    if (currentPosId) {
      const entryFeeUsdt = await common.extractOrderFeeUsdt(ctx, rawOrderObj);
      const prevPnlEntry =
        openPos && openPos.realized_pnl ? parseFloat(String(openPos.realized_pnl)) : 0;
      const newPnlEntry = prevPnlEntry - entryFeeUsdt;

      const updateEntryFields: Record<string, unknown> = {
        avg_entry_price: posEntryPrice,
        total_quantity: totalPositionQty,
        total_amount_usd: posEntryPrice * totalPositionQty,
      };
      if (entryFeeUsdt > 0) {
        updateEntryFields.realized_pnl = newPnlEntry;
        openPos.realized_pnl = newPnlEntry;
      }
      // After partial sales, average only the remainder. Track total invested separately.
      if (spotClosed > 0 && prevPosQty > 0) {
        updateEntryFields.total_amount_usd = (parseFloat(String(openPos.total_amount_usd)) || 0) + addedCost;
      }
      const saved = await common.updateSignalPosition(currentPosId, updateEntryFields);
      // If saving quantity fails, leave the fill unprocessed and retry the event.
      if (saved === false) throw new Error(`Could not save the fill: ${targetSymbol}`);
      openPos.avg_entry_price = posEntryPrice;
      openPos.total_quantity = totalPositionQty;
      openPos.total_amount_usd = Number(updateEntryFields.total_amount_usd);

      const feeLabel =
        entryFeeUsdt > 0
          ? ` | Entry Fee: ${entryFeeUsdt.toFixed(4)} USDT${ctx.commissionAsset ? ` [${ctx.commissionAsset}]` : ''}`
          : '';
      await common.insertSignalEventLog({
        signal_position_id: currentPosId,
        source: 'WEBSOCKET',
        event_type: isAddition ? 'DCA_FILLED' : 'ENTRY_FILLED',
        order_id: orderId !== undefined ? orderId : null,
        price:
          avgPrice !== null && avgPrice !== undefined
            ? parseFloat(String(avgPrice))
            : posEntryPrice,
        quantity:
          accumulatedQty !== null && accumulatedQty !== undefined
            ? parseFloat(String(accumulatedQty))
            : totalPositionQty,
        message: `Entry order filled (${streamMarket}): ${targetSymbol} | Current Avg: ${posEntryPrice} | Total Qty: ${totalPositionQty}${feeLabel}`,
        raw_payload: rawOrder !== undefined ? rawOrder : null,
      });
    }

    // TP/SL from here on. Sold portions of scaled TP are gone.
    totalPositionQty -= spotClosed;

    const effectiveEntrySide =
      side && String(side)
        ? String(side).toUpperCase()
        : openPos && openPos.side
          ? String(openPos.side).toUpperCase()
          : 'BUY';
    const closeSide = effectiveEntrySide === 'BUY' ? 'SELL' : 'BUY';

    // ----------------------------------------------------
    // A. PLACE / REVISE SCALED TAKE PROFIT (TP) ORDERS
    // (After a scaled tier or DCA fills, clear old TPs and adjust to new quantity and average)
    // ----------------------------------------------------
    const isSpotBothTpSl = Boolean(
      botConfig.tp &&
        botConfig.tp.enabled &&
        botConfig.tp.orders &&
        botConfig.tp.orders.length > 0 &&
        botConfig.sl &&
        botConfig.sl.enabled &&
        botConfig.sl.ofs,
    );

    if (
      botConfig.tp &&
      botConfig.tp.enabled &&
      botConfig.tp.orders &&
      botConfig.tp.orders.length > 0 &&
      totalPositionQty > 0
    ) {
      try {
        const canceled = await common.cancelOwnSpotOrders(creds, targetSymbol, openPos, (o) => o.side === 'SELL');
        totalPositionQty -= unloggedSold(canceled, past);
        log.info(`[Stream] Cleared old open Spot orders: ${targetSymbol}`);
      } catch (eCancelTP) {
        log.warn(`[Stream] Failed to cancel old TP: ${errText(eCancelTP)}`);
      }

      const tpOrders = botConfig.tp.orders;
      let allocatedQty = 0;

      // SPOT + BOTH TP AND SL ACTIVE -> OCO (One-Cancels-the-Other) ORDERS
      if (isSpotBothTpSl) {
        const slOfsSpot = parseFloat(String(botConfig.sl.ofs)) / 100;
        const slTargetPriceSpot = posEntryPrice * (1 - slOfsSpot);
        const slStopPriceSpot = common.precisionRound(slTargetPriceSpot, tickSize);
        const slLimitPriceSpot = common.precisionRound(slTargetPriceSpot * 0.995, tickSize);
        const spotMinNotional = filters.minNotional || 5.0;

        const safeTotalQty = common.quantityRound(totalPositionQty, stepSize);
        const safeTotalQtyNum = parseFloat(safeTotalQty);

        for (let t = 0; t < tpOrders.length; t++) {
          const tpStep = tpOrders[t];
          const tpOffsetPercent = parseFloat(String(tpStep.ofs)) / 100;
          const tpPiecePercent = parseFloat(String(tpStep.piece)) / 100;
          const tpTargetPrice = posEntryPrice * (1 + tpOffsetPercent);
          let isLastStep = t === tpOrders.length - 1;
          let tpRawQty = isLastStep
            ? safeTotalQtyNum - allocatedQty
            : safeTotalQtyNum * tpPiecePercent;
          if (tpRawQty <= 0) tpRawQty = safeTotalQtyNum * tpPiecePercent;

          const tpFinalPrice = common.precisionRound(tpTargetPrice, tickSize);
          let tpFinalQty = common.quantityRound(tpRawQty, stepSize);

          // Merge remaining tiers into this one if together below minimum value to avoid leaving them without a stop.
          const rest = safeTotalQtyNum - allocatedQty - parseFloat(tpFinalQty);
          if (!isLastStep && rest * parseFloat(slLimitPriceSpot) < spotMinNotional) {
            tpFinalQty = common.quantityRound(safeTotalQtyNum - allocatedQty + QTY_EPSILON, stepSize);
            isLastStep = true;
          }

          const tpNotional = parseFloat(tpFinalPrice) * parseFloat(tpFinalQty);
          const slNotional = parseFloat(slLimitPriceSpot) * parseFloat(tpFinalQty);

          if (tpNotional < spotMinNotional || slNotional < spotMinNotional) {
            const totalSlNotional = parseFloat(slLimitPriceSpot) * safeTotalQtyNum;
            const totalTpNotional = parseFloat(tpFinalPrice) * safeTotalQtyNum;

            if (
              allocatedQty === 0 &&
              totalSlNotional >= spotMinNotional &&
              totalTpNotional >= spotMinNotional
            ) {
              log.info(
                `[Stream] Spot OCO: Tier notional (${tpNotional.toFixed(2)} USDT / SL: ${slNotional.toFixed(2)} USDT) is below minNotional (${spotMinNotional} USDT). Combining full position (${safeTotalQty}) into a single OCO order.`,
              );
              tpFinalQty = safeTotalQty;
              isLastStep = true;
            } else {
              log.warn(
                `[Stream] Spot OCO Warning: Tier ${t + 1} is below minNotional (TP: ${tpNotional.toFixed(2)} USDT, SL: ${slNotional.toFixed(2)} USDT < ${spotMinNotional} USDT).`,
              );
              if (totalSlNotional < spotMinNotional) {
                log.warn(
                  `[Stream] Spot OCO Error: Total position at Stop Loss drops below 5 USDT (${totalSlNotional.toFixed(2)} USDT < ${spotMinNotional} USDT). Binance Spot will reject OCO.`,
                );
                if (totalTpNotional >= spotMinNotional && allocatedQty === 0) {
                  try {
                    await common.postSpotOrder(creds, openPos, {
                      symbol: targetSymbol,
                      side: 'SELL',
                      type: 'LIMIT',
                      timeInForce: 'GTC',
                      quantity: safeTotalQty,
                      price: tpFinalPrice,
                    });
                    log.info(
                      `[Stream] Placed fallback Take Profit (LIMIT SELL) instead of Spot OCO -> Price: ${tpFinalPrice}, Quantity: ${safeTotalQty}`,
                    );
                  } catch (eFallback) {
                    log.warn(`[Stream] Spot fallback TP error: ${errText(eFallback)}`);
                  }
                }
                break;
              }
              continue;
            }
          }

          if (parseFloat(tpFinalQty) > 0) {
            allocatedQty += parseFloat(tpFinalQty);
            const ocoParamsWS = {
              symbol: targetSymbol,
              side: 'SELL',
              quantity: tpFinalQty,
              price: tpFinalPrice,
              stopPrice: slStopPriceSpot,
              stopLimitPrice: slLimitPriceSpot,
              stopLimitTimeInForce: 'GTC',
            };
            try {
              const ocoResWS = await common.postSpotOco(creds, openPos, ocoParamsWS);
              const ocoListIdWS = ocoResWS
                ? ocoResWS.orderListId || ocoResWS.listClientOrderId
                : null;
              log.info(
                `[Stream] Spot OCO tier ${t + 1} placed -> TP: ${tpFinalPrice}, SL Stop: ${slStopPriceSpot}, ListID: ${ocoListIdWS}`,
              );

              if (currentPosId) {
                await common.insertSignalEventLog({
                  signal_position_id: currentPosId,
                  source: 'WEBSOCKET',
                  event_type: 'OCO_PLACED',
                  order_id: ocoListIdWS,
                  price: tpFinalPrice,
                  quantity: tpFinalQty,
                  message: `[SPOT OCO] Tier ${t + 1} placed/updated (TP: ${tpFinalPrice} | SL Stop: ${slStopPriceSpot})`,
                  raw_payload: ocoResWS,
                });
              }
            } catch (eOcoWS) {
              log.error(`[Stream] Spot OCO error: ${errText(eOcoWS)}`);
              if (currentPosId) common.notifier.protectionFailed(currentPosId, 'OCO', errText(eOcoWS));
            }

            if (isLastStep) {
              break;
            }
          }
        }
      } else {
        // TP-ONLY SPOT TRADE
        for (let t = 0; t < tpOrders.length; t++) {
          const tpStep = tpOrders[t];
          const tpOffsetPercent = parseFloat(String(tpStep.ofs)) / 100;
          const tpPiecePercent = parseFloat(String(tpStep.piece)) / 100;

          const tpTargetPrice =
            effectiveEntrySide === 'BUY'
              ? posEntryPrice * (1 + tpOffsetPercent)
              : posEntryPrice * (1 - tpOffsetPercent);

          const isLastStep = t === tpOrders.length - 1;
          let tpRawQty = isLastStep
            ? totalPositionQty - allocatedQty
            : totalPositionQty * tpPiecePercent;
          if (tpRawQty <= 0) tpRawQty = totalPositionQty * tpPiecePercent;

          const tpFinalPrice = common.precisionRound(tpTargetPrice, tickSize);
          const tpFinalQty = common.quantityRound(tpRawQty, stepSize);

          if (parseFloat(tpFinalQty) > 0) {
            allocatedQty += parseFloat(tpFinalQty);

            const tpParams: Record<string, unknown> = {
              symbol: targetSymbol,
              side: closeSide,
              type: 'LIMIT',
              timeInForce: 'GTC',
              price: tpFinalPrice,
              quantity: tpFinalQty,
            };

            try {
              const tpRes = await common.postSpotOrder(creds, openPos, tpParams);
              log.info(
                `[Stream] TP tier ${t + 1} placed (${streamMarket}) -> Price: ${tpFinalPrice}, Quantity: ${tpFinalQty}, ID: ${tpRes.orderId}`,
              );

              if (currentPosId) {
                await common.insertSignalEventLog({
                  signal_position_id: currentPosId,
                  source: 'WEBSOCKET',
                  event_type: 'TP_PLACED',
                  order_id: tpRes.orderId,
                  price: tpFinalPrice,
                  quantity: tpFinalQty,
                  message: `TP tier ${t + 1} placed/updated (Price: ${tpFinalPrice}, Quantity: ${tpFinalQty})`,
                  raw_payload: tpRes,
                });
              }
            } catch (tpErr) {
              log.error(`[Stream] TP tier ${t + 1} error: ${errText(tpErr)}`);
              if (currentPosId) common.notifier.protectionFailed(currentPosId, 'TP', errText(tpErr));
            }
          }
        }
      }
    }

    // ----------------------------------------------------
    // B. PLACE STOP LOSS (SL) / UPDATE FOR NEW AVERAGE
    // ----------------------------------------------------
    if (
      botConfig.sl &&
      botConfig.sl.enabled &&
      botConfig.sl.ofs &&
      posEntryPrice > 0 &&
      !isSpotBothTpSl
    ) {
      try {
        if (isDcaOrScaledAddition) {
          await common.cancelOwnSpotOrders(creds, targetSymbol, openPos, (o) =>
            String(o.type).startsWith('STOP_LOSS'),
          );
        }

        // Calculate and send Stop Loss using the new average
        const slOfs = parseFloat(String(botConfig.sl.ofs)) / 100;
        const newSlPrice =
          effectiveEntrySide === 'BUY'
            ? posEntryPrice * (1 - slOfs)
            : posEntryPrice * (1 + slOfs);
        const finalSlPrice = common.precisionRound(newSlPrice, tickSize);
        const finalSlPriceNum = parseFloat(finalSlPrice);

        await common.postSpotOrder(creds, openPos, {
          symbol: targetSymbol,
          side: 'SELL',
          type: 'STOP_LOSS_LIMIT',
          timeInForce: 'GTC',
          stopPrice: finalSlPrice,
          price: common.precisionRound(finalSlPriceNum * 0.995, tickSize),
          quantity: common.quantityRound(totalPositionQty, stepSize),
        });
        log.info(
          `[Stream] Stop Loss placed/updated (SPOT): ${finalSlPrice}`,
        );

        if (currentPosId) {
          await common.insertSignalEventLog({
            signal_position_id: currentPosId,
            source: 'WEBSOCKET',
            event_type: 'SL_PLACED',
            price: finalSlPrice,
            quantity: totalPositionQty,
            message: `Stop Loss placed/updated for new average entry (SPOT - Stop: ${finalSlPrice})`,
            raw_payload: null,
          });
        }
      } catch (eSLUpdate) {
        log.error(`[Stream] Stop Loss error: ${errText(eSLUpdate)}`);
        if (currentPosId) common.notifier.protectionFailed(currentPosId, 'SL', errText(eSLUpdate));
      }
    }
  }
  return { status: 'success', action: 'ENTRY_FILLED' };
}
