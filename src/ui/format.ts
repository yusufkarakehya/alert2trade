import { language, text } from './text.js';

export function formatUsdt(value: number): string {
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatSignedUsdt(value: number): string {
  const abs = formatUsdt(Math.abs(value));
  if (value > 0) return `+$${abs}`;
  if (value < 0) return `-$${abs}`;
  return `$${abs}`;
}

export function formatPrice(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '—';
  const abs = Math.abs(value);
  const maxFrac = abs >= 1000 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 6 : 8;
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: maxFrac });
}

export function formatPct(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Number(value.toFixed(2)));
}

export function formatSignedPct(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const rounded = Number(value.toFixed(2));
  if (rounded > 0) return `+${rounded}%`;
  return `${rounded}%`;
}

export function formatQty(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

export function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString(language === 'en' ? 'en-US' : language, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

export function formatCloseReason(reason: string | null): string {
  if (!reason) return '—';
  const key = reason.toUpperCase();
  return text.history.closeReasons[key] ?? reason;
}
