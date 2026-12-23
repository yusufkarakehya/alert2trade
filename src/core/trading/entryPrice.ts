import { AppError } from "../errors.js";

/** Maximum signal price deviation from live price (20%). */
export const MAX_SIGNAL_PRICE_DEVIATION = 0.2;

/**
 * Entry prices. Always size market orders at live price.
 * Signal price is only the base for limit/scaled orders and must stay within 20%
 * of live price. Otherwise a leaked webhook token could trigger a huge order via `price: 0.0001`.
 */
export function resolveEntryPrices(
  signalPrice: unknown,
  livePrice: number,
): { basePrice: number; marketPrice: number } {
  if (!Number.isFinite(livePrice) || livePrice <= 0) {
    throw new AppError(
      "TRADE",
      "Could not fetch live price: trade not opened.",
      502,
    );
  }
  const given =
    signalPrice !== undefined &&
    signalPrice !== null &&
    signalPrice !== "" &&
    signalPrice !== 0
      ? parseFloat(String(signalPrice))
      : NaN;
  if (!Number.isFinite(given) || given <= 0) {
    return { basePrice: livePrice, marketPrice: livePrice };
  }
  if (Math.abs(given / livePrice - 1) > MAX_SIGNAL_PRICE_DEVIATION) {
    throw new AppError(
      "TRADE",
      `Signal price (${given}) differs from live price (${livePrice}) by more than ${MAX_SIGNAL_PRICE_DEVIATION * 100}%: trade not opened.`,
      400,
    );
  }
  return { basePrice: given, marketPrice: livePrice };
}

/**
 * Entry amount (USDT). Use signal amount if provided, capped at the bot's trade amount
 * so even a leaked webhook token cannot exceed the user's limit.
 * Without a bot amount setting, use signal amount unchanged (legacy behavior).
 */
export function resolveEntryAmount(signalAmount: unknown, configAmount: unknown): number {
  const cfg = parseFloat(String(configAmount));
  const sig =
    signalAmount !== undefined && signalAmount !== null && signalAmount !== '' && signalAmount !== 0
      ? parseFloat(String(signalAmount))
      : NaN;
  if (!Number.isFinite(sig) || sig <= 0) return cfg;
  if (Number.isFinite(cfg) && cfg > 0) return Math.min(sig, cfg);
  return sig;
}

/** Send no scaled entries if any tier falls below exchange minimum to avoid incomplete entry. */
export function checkTiers(orders: { ofs: unknown; piece: unknown }[], totalUsdt: number, long: boolean, basePrice: number, stepSize: number, minNotional: number): void {
  for (const o of orders) {
    const price = basePrice * (1 + (long ? -1 : 1) * (Number(o.ofs) / 100));
    const quantity = Math.floor((totalUsdt * Number(o.piece)) / 100 / price / stepSize + 1e-9) * stepSize;
    if (quantity * price < minNotional) throw new AppError('TRADE', `Each part must be worth at least ${minNotional} USDT. Use fewer or bigger parts.`, 400);
  }
}
