/**
 * WebSocket stream: TP fills, cancellation of unfilled entries and breakeven protection.
 */
import { queryEvents } from '../common.js';
import { hasNewBuy, ownsOrder } from '../ownOrders.js';
import { moveSpotStopsToEntry } from '../spotBreakeven.js';
import { errText, type EventCtx, type EventHandlerDeps } from './context.js';

export async function handleTpFilled(
  deps: EventHandlerDeps,
  ctx: EventCtx,
): Promise<{ status: string; action: string }> {
  const { db, log, common } = deps;
  const {
    openPos,
    currentPosId,
    targetSymbol,
    streamMarket,
    creds,
    avgPrice,
    accumulatedQty,
    lastFilledQty,
    side,
    orderId,
    rawOrder,
    rawOrderObj,
    botConfig,
    stepSize,
  } = ctx;

  log.info(
    `[Stream] TP order filled (${streamMarket}): ${targetSymbol} | Price: ${avgPrice}`,
  );

  let currentEntryPx =
    openPos && openPos.avg_entry_price
      ? parseFloat(String(openPos.avg_entry_price))
      : 0;
  let totalPosQty =
    openPos && openPos.total_quantity ? parseFloat(String(openPos.total_quantity)) : 0;
  const tpFillPx =
    avgPrice !== null && avgPrice !== undefined && avgPrice !== ''
      ? parseFloat(String(avgPrice))
      : 0;

  // Use the actual filled quantity (accumulatedQty is the total filled for this order, fallback lastFilledQty)
  let tpFillQty = 0;
  if (
    accumulatedQty !== null &&
    accumulatedQty !== undefined &&
    parseFloat(String(accumulatedQty)) > 0
  ) {
    tpFillQty = parseFloat(String(accumulatedQty));
  } else if (
    lastFilledQty !== null &&
    lastFilledQty !== undefined &&
    parseFloat(String(lastFilledQty)) > 0
  ) {
    tpFillQty = parseFloat(String(lastFilledQty));
  }

  const posSide =
    openPos && openPos.position_side && openPos.position_side !== 'BOTH'
      ? String(openPos.position_side).toUpperCase()
      : openPos && openPos.side
        ? String(openPos.side).toUpperCase()
        : side === 'SELL'
          ? 'BUY'
          : 'SELL';
  const isLongPos = posSide === 'BUY' || posSide === 'LONG';

  // 1. Gross profit calculation
  let tpGrossPnl = common.extractOrderGrossPnl(ctx, rawOrderObj);
  if (tpGrossPnl === 0 && tpFillPx > 0 && currentEntryPx > 0 && tpFillQty > 0) {
    tpGrossPnl = isLongPos
      ? (tpFillPx - currentEntryPx) * tpFillQty
      : (currentEntryPx - tpFillPx) * tpFillQty;
  }

  // 2. Fee calculation (USDT equivalent including BNB conversion)
  const orderFeeUsdt = await common.extractOrderFeeUsdt(ctx, rawOrderObj);

  // 3. Net profit = gross profit - fees
  const tpNetPnl = tpGrossPnl - orderFeeUsdt;

  // Fetch previously closed TP quantity and breakeven status from logs in one query
  let prevTpClosedQty = 0;
  let hasBreakevenAlready = false;
  let past: Awaited<ReturnType<typeof queryEvents>> = [];
  if (currentPosId) {
    try {
      const pastTpLogs = await queryEvents(db, { xsignal_position_id: currentPosId });
      past = pastTpLogs ?? [];
      if (pastTpLogs && pastTpLogs.length > 0) {
        for (let tli = 0; tli < pastTpLogs.length; tli++) {
          const tlEv = String(pastTpLogs[tli].event_type || '');
          if (
            tlEv === 'TP_FILLED' ||
            tlEv === 'SL_FILLED' ||
            tlEv === 'LIMIT_CLOSE' ||
            tlEv === 'MANUAL_CLOSE'
          ) {
            prevTpClosedQty += parseFloat(String(pastTpLogs[tli].quantity ?? 0)) || 0;
          } else if (tlEv === 'BREAKEVEN_TRIGGERED') {
            hasBreakevenAlready = true;
          }
        }
      }
    } catch {
      // eTpLogs: ignore silently
    }
  }

  const totalClosedAfterThisTp = prevTpClosedQty + tpFillQty;
  let isFinalTpClose =
    totalPosQty > 0 &&
    tpFillQty > 0 &&
    (totalClosedAfterThisTp >= totalPosQty * 0.995 ||
      // Spot buy fees come out of the purchased coin. A remainder below one step cannot be sold.
      parseFloat(common.quantityRound(totalPosQty - totalClosedAfterThisTp, stepSize)) <= 0);

  // Cancel pending buys before closing the record. Retry the event if cancellation fails. If a buy fills during
  // cancellation, keep the position open or the unrecorded coins would be untracked and have no stop.
  if (isFinalTpClose && currentPosId) {
    const canceled = await common.cancelOwnSpotOrders(creds, targetSymbol, openPos);
    if (hasNewBuy(canceled, past)) isFinalTpClose = false;
  }

  if (currentPosId) {
    const prevRealizedPnl =
      openPos && openPos.realized_pnl ? parseFloat(String(openPos.realized_pnl)) : 0;
    const newRealizedPnl = prevRealizedPnl + tpNetPnl;

    const prevAvgCloseTP =
      openPos && openPos.avg_close_price
        ? parseFloat(String(openPos.avg_close_price))
        : 0;
    const weightedTpClosePx =
      prevAvgCloseTP > 0 && prevTpClosedQty > 0 && tpFillQty > 0
        ? (prevAvgCloseTP * prevTpClosedQty + tpFillPx * tpFillQty) /
          (prevTpClosedQty + tpFillQty)
        : tpFillPx;

    // Clean up orphan orders if this TP level closed the entire position
    if (isFinalTpClose) {
      try {
        await common.cancelOwnSpotOrders(creds, targetSymbol, openPos);
      } catch {
        // eCleanFinalTp: ignore silently
      }
    }

    let totalAmountUsd =
      !(Number(openPos?.total_amount_usd) > 0) && currentEntryPx > 0 && totalPosQty > 0
        ? currentEntryPx * totalPosQty
        : openPos &&
            openPos.total_amount_usd &&
            parseFloat(String(openPos.total_amount_usd)) > 0
          ? parseFloat(String(openPos.total_amount_usd))
          : 1;
    if (totalAmountUsd <= 0) totalAmountUsd = 1;

    const newRealizedPnlPct = (newRealizedPnl / totalAmountUsd) * 100;

    openPos.realized_pnl = newRealizedPnl;
    openPos.realized_pnl_pct = newRealizedPnlPct;
    if (weightedTpClosePx > 0) {
      openPos.avg_close_price = weightedTpClosePx;
    }

    const updateTpFields: Record<string, unknown> = {
      realized_pnl: newRealizedPnl,
      realized_pnl_pct: newRealizedPnlPct,
    };
    if (weightedTpClosePx > 0) {
      updateTpFields.avg_close_price = weightedTpClosePx;
    }
    if (isFinalTpClose) {
      updateTpFields.status = 'CLOSED';
      updateTpFields.close_reason = 'TAKE_PROFIT';
      updateTpFields.avg_entry_price = currentEntryPx;
      updateTpFields.total_quantity = totalPosQty;
      updateTpFields.total_amount_usd = totalAmountUsd;
      openPos.status = 'CLOSED';
      openPos.close_reason = 'TAKE_PROFIT';
    }
    await common.updateSignalPosition(currentPosId, updateTpFields);

    const feeAssetLabel = ctx.commissionAsset ? ` [${ctx.commissionAsset}]` : '';
    await common.insertSignalEventLog({
      signal_position_id: currentPosId,
      source: 'WEBSOCKET',
      event_type: 'TP_FILLED',
      order_id: orderId !== undefined ? orderId : null,
      price: tpFillPx,
      quantity: tpFillQty,
      message:
        `Take Profit filled (${streamMarket}): ${targetSymbol} @ ${tpFillPx}` +
        ` (Net Profit: ${tpNetPnl >= 0 ? '+' : ''}${tpNetPnl.toFixed(4)} USDT | Gross: ${tpGrossPnl >= 0 ? '+' : ''}${tpGrossPnl.toFixed(4)}` +
        ` USDT | Fee: ${orderFeeUsdt.toFixed(4)} USDT${feeAssetLabel}` +
        ` | Cumulative Net: ${newRealizedPnl >= 0 ? '+' : ''}${newRealizedPnl.toFixed(4)} USDT / ${newRealizedPnlPct.toFixed(2)}%)`,
      raw_payload: rawOrder !== undefined ? rawOrder : null,
    });

    // If the final TP closed the position, skip breakeven and open entry checks to save weight
    if (isFinalTpClose) {
      log.info(
        `[Stream] Final TP tier filled, position fully closed (#${currentPosId} - ${targetSymbol}).`,
      );
      return { status: 'success', action: 'TP_FILLED_AND_CLOSED' };
    }
  }

  // ----------------------------------------------------
  // On the first TP hit (prevTpClosedQty <= 0) in scaled entry mode,
  // cancel unfilled limit entry orders still on the book.
  // (Avoid wasting openOrders weight on market entries or the second/third TP)
  // ----------------------------------------------------
  const isScaledEntryMode = Boolean(
    botConfig && botConfig.open && botConfig.open.mode === 'scaled',
  );
  if (prevTpClosedQty <= 0 && isScaledEntryMode) {
    try {
      const curOpenOrders = await common.sendBinanceRequest(
        creds,
        'GET',
        'SPOT',
        '/api/v3/openOrders',
        { symbol: targetSymbol },
      );
      if (Array.isArray(curOpenOrders) && curOpenOrders.length > 0) {
        for (let uo = 0; uo < curOpenOrders.length; uo++) {
          const candOrder = curOpenOrders[uo];
          const isUnfilledEntry =
            candOrder.side === 'BUY' && candOrder.type === 'LIMIT' && ownsOrder(candOrder, openPos);

          if (isUnfilledEntry) {
            try {
              await common.sendBinanceRequest(
                creds,
                'DELETE',
                'SPOT',
                '/api/v3/order',
                {
                  symbol: targetSymbol,
                  orderId: candOrder.orderId,
                },
              );
              log.info(
                `[Stream] Canceled unfilled pending entry tier because TP filled: #${candOrder.orderId} (${candOrder.side} ${candOrder.origQty} @ ${candOrder.price})`,
              );
              if (currentPosId) {
                await common.insertSignalEventLog({
                  signal_position_id: currentPosId,
                  source: 'WEBSOCKET',
                  event_type: 'UNFILLED_ENTRY_CANCELLED',
                  order_id: candOrder.orderId,
                  price: parseFloat(String(candOrder.price)) || null,
                  quantity: parseFloat(String(candOrder.origQty)) || null,
                  message: `Take profit started: canceled unfilled pending entry order (ID: #${candOrder.orderId} - Price: ${candOrder.price})`,
                  raw_payload: candOrder,
                });
              }
            } catch (eDelEntry) {
              log.warn(`[Stream] Failed to cancel entry tier: ${errText(eDelEntry)}`);
            }
          }
        }
      }
    } catch (eScanEntries) {
      log.warn(
        `[Stream] Failed to scan unfilled entry orders: ${errText(eScanEntries)}`,
      );
    }
  }

  // ----------------------------------------------------
  // Breakeven protection: move SL to entry when profit exceeds the percentage threshold
  // (If already at breakeven, save weight by skipping cancellation and replacement)
  // ----------------------------------------------------
  if (
    !hasBreakevenAlready &&
    botConfig &&
    botConfig.slx &&
    botConfig.slx.trailingBreakeven &&
    parseFloat(String(botConfig.slx.trailingBreakeven)) > 0
  ) {
    const breakevenThresholdPct =
      parseFloat(String(botConfig.slx.trailingBreakeven)) / 100;
    let currentProfitPct = 0;
    if (currentEntryPx > 0 && tpFillPx > 0) {
      currentProfitPct = isLongPos
        ? (tpFillPx - currentEntryPx) / currentEntryPx
        : (currentEntryPx - tpFillPx) / currentEntryPx;
    }

    if (currentProfitPct < breakevenThresholdPct) {
      log.info(
        `[Stream] Breakeven threshold not reached yet (Profit: ${(currentProfitPct * 100).toFixed(2)}% < Threshold: ${(breakevenThresholdPct * 100).toFixed(2)}%). Skipping breakeven.`,
      );
    } else {
      try {
        await moveSpotStopsToEntry(deps, creds, openPos, totalPosQty - totalClosedAfterThisTp, orderId);
      } catch (errBe) {
        log.error(`[Stream] Failed to set spot breakeven (${targetSymbol}): ${errText(errBe)}`);
      }
    }
  }

  return { status: 'success', action: 'TP_FILLED' };
}
