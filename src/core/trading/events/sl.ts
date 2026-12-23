/**
 * WebSocket stream: Stop Loss / Breakeven / Trailing Stop execution and closure.
 */
import { queryEvents } from '../common.js';
import { closedQty, hasNewBuy } from '../ownOrders.js';
import { errText, type EventCtx, type EventHandlerDeps } from './context.js';

export async function handleSlFilled(
  deps: EventHandlerDeps,
  ctx: EventCtx,
): Promise<{ status: string; action: string }> {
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
  } = ctx;

  log.info(
    `[Stream] Stop / Exit order filled (${streamMarket}): ${targetSymbol} | Price: ${avgPrice}`,
  );

  // Each scaled spot TP tier has its own SL. Preserve other orders when one fills.
  if (ctx.action === 'SL_FILLED') {
    const past = await queryEvents(deps.db, { xsignal_position_id: currentPosId });
    const qty = parseFloat(String(accumulatedQty ?? 0)) || 0;
    const price = parseFloat(String(avgPrice ?? 0)) || 0;
    const closedBefore = closedQty(past);
    const left = (parseFloat(String(openPos.total_quantity)) || 0) - closedBefore - qty;
    const filters = await common.getSpotSymbolFilters(targetSymbol, creds.isTestnet);
    let stays = parseFloat(common.quantityRound(left, filters.stepSize)) > 0;
    // Cancel pending buys before closing the record. Retry event on failure. Keep position open if a buy fills meanwhile.
    if (!stays) stays = hasNewBuy(await common.cancelOwnSpotOrders(creds, targetSymbol, openPos), past);
    if (qty > 0 && stays) {
      const fee = await common.extractOrderFeeUsdt(ctx, rawOrderObj);
      const entry = parseFloat(String(openPos.avg_entry_price)) || 0;
      const pnl = (parseFloat(String(openPos.realized_pnl)) || 0) + (price - entry) * qty - fee;
      const cost = parseFloat(String(openPos.total_amount_usd)) || 1;
      const prevClose = parseFloat(String(openPos.avg_close_price)) || 0;
      await common.updateSignalPosition(currentPosId, {
        realized_pnl: pnl,
        realized_pnl_pct: (pnl / cost) * 100,
        avg_close_price: (prevClose * closedBefore + price * qty) / (closedBefore + qty),
      });
      await common.insertSignalEventLog({
        signal_position_id: currentPosId,
        source: 'WEBSOCKET',
        event_type: 'SL_FILLED',
        order_id: orderId,
        price,
        quantity: qty,
        message: `Stop Loss tier filled (SPOT): ${targetSymbol} @ ${price} | Remaining: ${left}`,
        raw_payload: rawOrder,
      });
      return { status: 'success', action: 'SL_FILLED' };
    }
  }

  try {
    await common.cancelOwnSpotOrders(creds, targetSymbol, openPos);
    log.info(
      `[Stream] Cleared orphan orders after stop (${streamMarket}): ${targetSymbol}`,
    );
  } catch (errClean) {
    log.warn(`[Stream] Failed to clear orphan orders after SL: ${errText(errClean)}`);
  }

  if (currentPosId) {
    let slClosePx =
      avgPrice !== null && avgPrice !== undefined && avgPrice !== ''
        ? parseFloat(String(avgPrice))
        : 0;
    if (slClosePx <= 0) {
      try {
        slClosePx = await common.getCurrentPrice(streamMarket, targetSymbol, creds.isTestnet);
      } catch {
        // ePxSL: skip silently
      }
    }
    let entryPx =
      openPos && openPos.avg_entry_price
        ? parseFloat(String(openPos.avg_entry_price))
        : 0;
    let totalQty =
      openPos && openPos.total_quantity ? parseFloat(String(openPos.total_quantity)) : 0;
    const slQty =
      accumulatedQty !== null && accumulatedQty !== undefined && accumulatedQty !== ''
        ? parseFloat(String(accumulatedQty))
        : totalQty;
    const posSideSL =
      openPos && openPos.position_side && openPos.position_side !== 'BOTH'
        ? String(openPos.position_side).toUpperCase()
        : openPos && openPos.side
          ? String(openPos.side).toUpperCase()
          : side === 'SELL'
            ? 'BUY'
            : 'SELL';
    const isLongPosSL = posSideSL === 'BUY' || posSideSL === 'LONG';

    // 1. Gross profit / loss for this order
    let slGrossPnl = common.extractOrderGrossPnl(ctx, rawOrderObj);
    if (slGrossPnl === 0 && slClosePx > 0 && entryPx > 0 && slQty > 0) {
      slGrossPnl = isLongPosSL
        ? (slClosePx - entryPx) * slQty
        : (entryPx - slClosePx) * slQty;
    }

    // 2. Order fee in USDT including BNB conversion
    const slFeeUsdt = await common.extractOrderFeeUsdt(ctx, rawOrderObj);

    // 3. Order net profit / loss = gross PnL - fee
    const slNetPnl = slGrossPnl - slFeeUsdt;

    const prevRealizedPnlSL =
      openPos && openPos.realized_pnl ? parseFloat(String(openPos.realized_pnl)) : 0;
    const prevClosePxSL =
      openPos && openPos.avg_close_price
        ? parseFloat(String(openPos.avg_close_price))
        : 0;
    const totalRealizedPnl = prevRealizedPnlSL + slNetPnl;

    // Weighted average closing price (combine earlier TP fills with SL price by weight)
    let finalAvgClosePx = slClosePx;
    if (totalQty > 0 && slQty > 0 && totalQty > slQty && prevClosePxSL > 0) {
      const prevTpQty = totalQty - slQty;
      finalAvgClosePx = (prevClosePxSL * prevTpQty + slClosePx * slQty) / totalQty;
    }

    let totalAmountUsdSL =
      !(Number(openPos?.total_amount_usd) > 0) && entryPx > 0 && totalQty > 0
        ? entryPx * totalQty
        : openPos &&
            openPos.total_amount_usd &&
            parseFloat(String(openPos.total_amount_usd)) > 0
          ? parseFloat(String(openPos.total_amount_usd))
          : 1;
    if (totalAmountUsdSL <= 0) totalAmountUsdSL = 1;

    const realizedPnlPct = (totalRealizedPnl / totalAmountUsdSL) * 100;

    // Close reason: Manual close, Breakeven / Trailing Stop or Stop Loss
    let closeReasonSL = 'STOP_LOSS';

    if (ctx.isManual === true || ctx.action === 'MANUAL_CLOSE') {
      closeReasonSL = 'MANUAL_CLOSE';
    } else if (entryPx > 0 && slClosePx > 0) {
      const diffFromEntryPct = Math.abs(slClosePx - entryPx) / entryPx;
      if (diffFromEntryPct <= 0.003 || totalRealizedPnl >= 0) {
        closeReasonSL = 'BREAKEVEN_TRAILING';
      }
    }

    const dbCloseReason =
      closeReasonSL === 'BREAKEVEN_TRAILING'
        ? prevClosePxSL > 0 && totalRealizedPnl > 0
          ? 'TAKE_PROFIT'
          : 'BREAKEVEN'
        : closeReasonSL;
    const reasonName =
      closeReasonSL === 'MANUAL_CLOSE'
        ? 'Manual Close'
        : closeReasonSL === 'BREAKEVEN_TRAILING'
          ? 'Breakeven / Trailing Stop'
          : 'Stop Loss';

    if (openPos) {
      openPos.status = 'CLOSED';
      openPos.close_reason = dbCloseReason;
      openPos.avg_entry_price = entryPx;
      openPos.avg_close_price = finalAvgClosePx;
      openPos.total_quantity = totalQty;
      openPos.total_amount_usd = totalAmountUsdSL;
      openPos.realized_pnl = totalRealizedPnl;
      openPos.realized_pnl_pct = realizedPnlPct;
    }

    await common.updateSignalPosition(currentPosId, {
      status: 'CLOSED',
      close_reason: dbCloseReason,
      avg_entry_price: entryPx,
      avg_close_price: finalAvgClosePx,
      total_quantity: totalQty,
      total_amount_usd: totalAmountUsdSL,
      realized_pnl: totalRealizedPnl,
      realized_pnl_pct: realizedPnlPct,
    });

    const feeAssetLabel = ctx.commissionAsset ? ` [${ctx.commissionAsset}]` : '';
    await common.insertSignalEventLog({
      signal_position_id: currentPosId,
      source: 'WEBSOCKET',
      event_type: closeReasonSL === 'MANUAL_CLOSE' ? 'MANUAL_CLOSE' : 'SL_FILLED',
      order_id: orderId !== undefined ? orderId : null,
      price: slClosePx > 0 ? slClosePx : null,
      quantity: slQty > 0 ? slQty : null,
      message:
        `${reasonName} filled (${streamMarket}): ${targetSymbol} @ ${slClosePx}` +
        ` (Net PnL: ${slNetPnl >= 0 ? '+' : ''}${slNetPnl.toFixed(4)} USDT | Gross: ${slGrossPnl >= 0 ? '+' : ''}${slGrossPnl.toFixed(4)}` +
        ` USDT | Fee: ${slFeeUsdt.toFixed(4)} USDT${feeAssetLabel}` +
        ` | Cumulative Net: ${totalRealizedPnl >= 0 ? '+' : ''}${totalRealizedPnl.toFixed(4)} USDT / ${realizedPnlPct.toFixed(2)}%)`,
      raw_payload: rawOrder !== undefined ? rawOrder : null,
    });
  }

  return { status: 'success', action: 'SL_FILLED' };
}
