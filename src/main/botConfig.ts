/** Convert between the UI bot form and engine settings. Store the form in the settings. */
import { botFormSchema, DEFAULT_BOT, type BotForm } from '../shared/api.js';

export function toConfig(form: BotForm): Record<string, unknown> {
  const limit = form.entry.type === 'limit' ? form.entry : null;
  const futures = form.market === 'FUTURES';
  return {
    form,
    open: {
      enabled: true,
      mode: form.entry.type,
      orderType: 'limit',
      amount: String(form.sizeUsdt),
      leverage: String(form.leverage),
      isolated: form.marginMode === 'isolated',
      maxPosQty: String(form.maxOpenPositions),
      maxDailyLoss: String(form.maxDailyLossUsdt),
      price: String(limit?.offsetPct ?? 0),
      ...(form.entry.type === 'scaled'
        ? { scaled: { orders: form.entry.tiers.map((t) => ({ ofs: String(t.offsetPct), piece: String(t.share) })) } }
        : {}),
      ...(futures ? { maxLongQty: String(form.maxLongPositions ?? ''), maxShortQty: String(form.maxShortPositions ?? '') } : {}),
      timeout: form.entry.type === 'market' ? 0 : form.entry.cancelAfterMin,
      timeoutFallback: 'cancel',
    },
    close: { enabled: true, timeout: form.closeAfterMin ?? 0 },
    tp: { enabled: form.takeProfits.length > 0, orders: form.takeProfits.map((t) => ({ ofs: String(t.pct), piece: String(t.share) })) },
    sl: { enabled: true, ofs: String(form.stopLossPct), virtualMode: 'mark' },
    slx: {
      enabled: form.trailingStop !== null,
      trailingMode: 'mark',
      trailingProfit: String(form.trailingStop?.activatePct ?? ''),
      trailingLag: String(form.trailingStop?.callbackPct ?? ''),
      // Move the stop to entry regardless of the profit at the first TP fill.
      trailingBreakeven: form.breakEvenAfterFirstTp ? '0.01' : '',
    },
    dca: form.addToPosition
      ? { enabled: true, orderType: 'market', amount: String(form.addToPosition.sizeUsdt), maxType: 'qty', maxValue: String(form.addToPosition.maxTimes) }
      : { enabled: false },
    guard: form.usdtdGuard,
  };
}

export function toForm(row: { name: string; market_type: string; config: Record<string, unknown> }): BotForm {
  const parsed = botFormSchema.safeParse(row.config.form);
  if (parsed.success) return parsed.data;
  return { ...DEFAULT_BOT, name: row.name, market: row.market_type === 'FUTURES' ? 'FUTURES' : 'SPOT' };
}
