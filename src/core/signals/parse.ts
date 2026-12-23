import { z } from 'zod';
import { AppError } from '../errors.js';

export const MAX_BODY_BYTES = 4096;

const numeric = z.union([z.number(), z.string()]).nullish();

const schema = z.object({
  secret: z.string().trim().min(1),
  symbol: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{5,20}(\.P)?$|^USDT\.D$/),
  action: z.string().trim().toLowerCase().pipe(z.enum(['open', 'close', 'usdtd_up', 'usdtd_down'])).default('open'),
  side: z.string().trim().toLowerCase().pipe(z.enum(['buy', 'sell', 'long', 'short'])).optional(),
  price: numeric,
  amount: numeric,
  /** TradingView `{{timenow}}`. */
  time: z.iso.datetime({ offset: true }),
});

export interface ParsedSignal {
  secret: string;
  symbol: string;
  /** `usdtd_*` alerts on the USDT.D chart check all bot positions regardless of coin. */
  action: 'open' | 'close' | 'usdtd_up' | 'usdtd_down';
  side: '' | 'BUY' | 'SELL';
  price: number | null;
  amount: number | null;
  time: Date;
}

/** Empty/0 means absent. Otherwise require a finite positive value so "abc" or negatives cannot bypass limits. */
function positiveOrNull(v: unknown, field: string): number | null {
  if (v === undefined || v === null || String(v).trim() === '' || Number(v) === 0) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new AppError('BAD_SIGNAL', `Invalid ${field}.`);
  return n;
}

/** Parses signal text. Errors never echo input because it may contain a secret code. */
export function parseSignal(text: string): ParsedSignal {
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new AppError('BAD_SIGNAL', 'Signal payload is too large.', 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AppError('BAD_SIGNAL', 'Signal is not valid JSON.');
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    const fields = [...new Set(r.error.issues.map((i) => i.path.join('.') || 'body'))].join(', ');
    throw new AppError('BAD_SIGNAL', `Missing or invalid signal field: ${fields}.`);
  }
  const s = r.data;
  const side = s.side === undefined ? '' : s.side === 'buy' || s.side === 'long' ? 'BUY' : 'SELL';
  if ((s.symbol === 'USDT.D') !== s.action.startsWith('usdtd_')) throw new AppError('BAD_SIGNAL', `Missing or invalid signal field: ${'symbol'}.`);
  if (s.action === 'open' && !side) throw new AppError('BAD_SIGNAL', 'Side is required for open signals.');
  return {
    secret: s.secret,
    // TradingView writes futures symbols as "BTCUSDT.P".
    symbol: s.symbol.replace(/\.P$/, ''),
    action: s.action,
    side,
    price: positiveOrNull(s.price, 'price'),
    amount: positiveOrNull(s.amount, 'amount'),
    time: new Date(s.time),
  };
}
