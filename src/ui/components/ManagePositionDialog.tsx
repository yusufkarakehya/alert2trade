import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Bridge, PositionView } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { formatPct, formatPrice, formatQty, formatSignedPct, formatSignedUsdt } from '../format.js';
import { text } from '../text.js';
import { Dialog } from './Dialog.js';

export type ManageTab = 'exits' | 'close' | 'breakeven';

const MAX_PRICE = 100_000_000;
const QUICK_OFFSETS = [1, 2, 5] as const;
const LIMIT_SHARES = [25, 50, 75, 100] as const;
const ALL_TABS: readonly ManageTab[] = ['exits', 'close', 'breakeven'];

interface TpRowDraft {
  id: number;
  price: string;
  share: string;
}

/** Parses a decimal number string, accepting either '.' or ',' as decimal separator. */
export function parseDecimalInput(raw: string): number {
  const normalized = raw.trim().replace(',', '.');
  if (!normalized || !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(normalized)) {
    return Number.NaN;
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : Number.NaN;
}

/** Formats an exact number for an input field without thousands separators or scientific notation. */
export function formatNumberForInput(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  const str = String(value);
  if (!/[eE]/.test(str)) return str;
  return value.toFixed(10).replace(/\.?0+$/, '');
}

/** Rounds a derived/default price to sensible precision based on its scale. */
export function roundPrice(value: number, referencePrice?: number): number {
  if (!Number.isFinite(value)) return Number.NaN;
  const ref = Math.abs(referencePrice ?? value);
  const decimals = ref >= 1000 ? 2 : ref >= 1 ? 4 : ref >= 0.01 ? 6 : 8;
  return Number(value.toFixed(decimals));
}

/** Signed percent distance from entry in profit direction (LONG: price - entry, SHORT: entry - price). */
export function priceDistancePct(price: number, entryPrice: number, side: 'LONG' | 'SHORT'): number {
  if (!Number.isFinite(price) || !Number.isFinite(entryPrice) || entryPrice <= 0) {
    return Number.NaN;
  }
  const diff = side === 'LONG' ? price - entryPrice : entryPrice - price;
  return (diff / entryPrice) * 100;
}

/** Estimated USDT result for closing `sharePct`% of `quantity` at `price`. */
export function estimateResultUsdt(
  price: number,
  entryPrice: number,
  quantity: number,
  side: 'LONG' | 'SHORT',
  sharePct = 100,
): number {
  if (
    !Number.isFinite(price) ||
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(quantity) ||
    !Number.isFinite(sharePct)
  ) {
    return Number.NaN;
  }
  const partQty = quantity * (sharePct / 100);
  const diff = side === 'LONG' ? price - entryPrice : entryPrice - price;
  return diff * partQty;
}

/** Rounds shares to at most 2 decimals so they add up to exactly 100; the last takes the rest. */
export function normalizeShares(rawShares: number[]): number[] {
  const n = rawShares.length;
  if (n === 0) return [];
  if (n === 1) return [100];
  const total = rawShares.reduce((acc, s) => acc + (Number.isFinite(s) && s > 0 ? s : 0), 0);
  const scaled = total > 0 ? rawShares.map((s) => (Math.max(0, s) / total) * 100) : rawShares.map(() => 100 / n);
  const result: number[] = [];
  let used = 0;
  for (let i = 0; i < n - 1; i++) {
    const rounded = Math.round(scaled[i] * 100) / 100;
    result.push(rounded);
    used += rounded;
  }
  const last = Math.round((100 - used) * 100) / 100;
  result.push(last);
  return result;
}

/** Splits 100% evenly across `count` take-profit rows (at most 2 decimals, sum === 100). */
export function evenShares(count: number): number[] {
  if (count <= 0) return [];
  return normalizeShares(Array.from({ length: count }, () => 100 / count));
}

/** Suggests a new TP price 2% beyond the last valid TP in the profit direction (or from current price). */
export function nextTpPrice(
  existingPrices: number[],
  currentPrice: number | null,
  entryPrice: number,
  side: 'LONG' | 'SHORT',
): number {
  let base = currentPrice !== null && Number.isFinite(currentPrice) && currentPrice > 0 ? currentPrice : entryPrice;
  for (let i = existingPrices.length - 1; i >= 0; i--) {
    const p = existingPrices[i];
    if (Number.isFinite(p) && p > 0) {
      base = p;
      break;
    }
  }
  const next = side === 'LONG' ? base * 1.02 : base * 0.98;
  return roundPrice(next, base);
}

/** Default limit-close price: current price for FUTURES, 1% above current price for SPOT. */
export function defaultLimitClosePrice(
  market: 'SPOT' | 'FUTURES',
  currentPrice: number | null,
  entryPrice: number,
): number {
  const base = currentPrice !== null && Number.isFinite(currentPrice) && currentPrice > 0 ? currentPrice : entryPrice;
  if (market === 'SPOT') {
    return roundPrice(base * 1.01, base);
  }
  return base;
}

/** Computes a quick offset price (+pct for LONG, -pct for SHORT) from `basePrice`. */
export function applyQuickPriceOffset(basePrice: number, pct: number, side: 'LONG' | 'SHORT'): number {
  const factor = side === 'LONG' ? 1 + pct / 100 : 1 - pct / 100;
  return roundPrice(basePrice * factor, basePrice);
}

/** Approximate break-even stop price (entry price plus fees). */
export function breakEvenPrice(entryPrice: number, market: 'SPOT' | 'FUTURES', side: 'LONG' | 'SHORT'): number {
  if (market === 'SPOT') return entryPrice * 1.002;
  return side === 'LONG' ? entryPrice * 1.0012 : entryPrice * 0.9988;
}

/** True when currentPrice has passed the break-even level in the profit direction. */
export function canMoveToBreakEven(
  currentPrice: number | null,
  entryPrice: number,
  market: 'SPOT' | 'FUTURES',
  side: 'LONG' | 'SHORT',
): boolean {
  if (currentPrice === null || !Number.isFinite(currentPrice) || currentPrice <= 0) return false;
  const target = breakEvenPrice(entryPrice, market, side);
  return side === 'LONG' ? currentPrice > target : currentPrice < target;
}

interface ManagePositionDialogProps {
  open: boolean;
  position: PositionView | null;
  initialTab: ManageTab;
  bridge: Bridge;
  onClose: () => void;
  onSuccess: () => Promise<void> | void;
}

function buildInitialTpRows(position: PositionView, nextId: () => number): TpRowDraft[] {
  const tps = position.orders?.takeProfits ?? [];
  if (tps.length === 0) return [];
  const shares = normalizeShares(tps.map((tp) => tp.share));
  return tps.map((tp, idx) => ({
    id: nextId(),
    price: formatNumberForInput(tp.price),
    share: String(shares[idx]),
  }));
}

export function ManagePositionDialog({
  open,
  position,
  initialTab,
  bridge,
  onClose,
  onSuccess,
}: ManagePositionDialogProps) {
  const rowIdRef = useRef(1);
  const nextRowId = () => rowIdRef.current++;

  const positionRef = useRef(position);
  positionRef.current = position;

  const canManage = position !== null && position.orders !== null && !position.waitingEntry;

  const [tab, setTab] = useState<ManageTab>(() => (canManage ? initialTab : 'close'));
  const [stopInput, setStopInput] = useState(() =>
    position?.orders?.stop !== null && position?.orders?.stop !== undefined
      ? formatNumberForInput(position.orders.stop)
      : '',
  );
  const [tpRows, setTpRows] = useState<TpRowDraft[]>(() => (position ? buildInitialTpRows(position, nextRowId) : []));
  const [closeMode, setCloseMode] = useState<'market' | 'limit'>('market');
  const [limitPriceInput, setLimitPriceInput] = useState(() =>
    position ? formatNumberForInput(defaultLimitClosePrice(position.market, position.orders?.currentPrice ?? null, position.entryPrice)) : '',
  );
  const [limitShare, setLimitShare] = useState<number>(100);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const tabRefs = useRef<Partial<Record<ManageTab, HTMLButtonElement | null>>>({});

  // Preserve user edits on routine refresh.
  const positionId = position?.id ?? null;
  const wasManageableRef = useRef(canManage);
  const wasOpenRef = useRef(open);
  const lastPositionIdRef = useRef(positionId);
  const lastInitialTabRef = useRef(initialTab);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const positionChanged = open && positionId !== lastPositionIdRef.current;
    const initialTabChanged = open && initialTab !== lastInitialTabRef.current;

    const becameManageable = canManage && !wasManageableRef.current;
    wasManageableRef.current = canManage;
    wasOpenRef.current = open;
    lastPositionIdRef.current = positionId;
    lastInitialTabRef.current = initialTab;

    const reset = justOpened || positionChanged || initialTabChanged;
    if (!open || (!reset && !becameManageable)) return;

    const pos = positionRef.current;
    if (!pos) return;
    setStopInput(pos.orders?.stop !== null && pos.orders?.stop !== undefined ? formatNumberForInput(pos.orders.stop) : '');
    setTpRows(buildInitialTpRows(pos, nextRowId));
    setLimitPriceInput(
      formatNumberForInput(defaultLimitClosePrice(pos.market, pos.orders?.currentPrice ?? null, pos.entryPrice)),
    );
    if (!reset) return;
    setTab(canManage ? initialTab : 'close');
    setCloseMode('market');
    setLimitShare(100);
    setBusy(false);
    setSubmitError(null);
  }, [open, positionId, initialTab, canManage]);

  if (!open || !position) return null;

  const t = text.manage;
  const td = text.dashboard;
  const currentPrice = position.orders?.currentPrice ?? null;
  const remaining = position.orders?.remaining ?? position.quantity;
  const activeTab: ManageTab = canManage ? tab : 'close';

  // --- Exits (TP / SL) calculations & validation ---
  const parsedStop = parseDecimalInput(stopInput);
  let stopError: string | null = null;
  if (!Number.isFinite(parsedStop) || parsedStop <= 0 || parsedStop > MAX_PRICE) {
    stopError = t.exits.invalidPrice;
  } else if (currentPrice !== null) {
    if (position.side === 'LONG' && parsedStop >= currentPrice) {
      stopError = t.exits.stopMustBeBelow(formatPrice(currentPrice));
    } else if (position.side === 'SHORT' && parsedStop <= currentPrice) {
      stopError = t.exits.stopMustBeAbove(formatPrice(currentPrice));
    }
  }

  const stopDistPct = Number.isFinite(parsedStop) && parsedStop > 0 ? priceDistancePct(parsedStop, position.entryPrice, position.side) : null;
  const stopEstUsdt =
    Number.isFinite(parsedStop) && parsedStop > 0
      ? estimateResultUsdt(parsedStop, position.entryPrice, remaining, position.side, 100)
      : null;

  const parsedTps = tpRows.map((row) => {
    const price = parseDecimalInput(row.price);
    const share = parseDecimalInput(row.share);
    let priceError: string | null = null;
    if (!Number.isFinite(price) || price <= 0 || price > MAX_PRICE) {
      priceError = t.exits.invalidPrice;
    } else if (currentPrice !== null) {
      if (position.side === 'LONG' && price <= currentPrice) {
        priceError = t.exits.tpMustBeAbove(formatPrice(currentPrice));
      } else if (position.side === 'SHORT' && price >= currentPrice) {
        priceError = t.exits.tpMustBeBelow(formatPrice(currentPrice));
      }
    }
    const shareError = !Number.isFinite(share) || share < 1 || share > 100 ? t.exits.invalidShare : null;
    const distPct = Number.isFinite(price) && price > 0 ? priceDistancePct(price, position.entryPrice, position.side) : null;
    const estUsdt =
      Number.isFinite(price) && price > 0 && Number.isFinite(share) && share > 0
        ? estimateResultUsdt(price, position.entryPrice, remaining, position.side, share)
        : null;
    return { price, share, priceError, shareError, distPct, estUsdt };
  });

  const tpShareSum = parsedTps.reduce((acc, r) => acc + (Number.isFinite(r.share) ? r.share : 0), 0);
  const shareSumInvalid = tpRows.length > 0 && Math.abs(tpShareSum - 100) > 0.01;
  const exitsInvalid =
    Boolean(stopError) || parsedTps.some((r) => Boolean(r.priceError || r.shareError)) || shareSumInvalid;

  // --- Close calculations & validation ---
  const marketEstUsdt =
    position.unrealizedPnl !== null
      ? position.unrealizedPnl
      : currentPrice !== null
        ? estimateResultUsdt(currentPrice, position.entryPrice, remaining, position.side, 100)
        : null;

  const parsedLimitPrice = parseDecimalInput(limitPriceInput);
  let limitPriceError: string | null = null;
  if (!Number.isFinite(parsedLimitPrice) || parsedLimitPrice <= 0 || parsedLimitPrice > MAX_PRICE) {
    limitPriceError = t.exits.invalidPrice;
  } else if (position.market === 'SPOT' && currentPrice !== null && parsedLimitPrice <= currentPrice) {
    limitPriceError = t.close.spotLimitAboveError(formatPrice(currentPrice));
  }
  const limitQty = remaining * (limitShare / 100);
  const limitDistPct =
    Number.isFinite(parsedLimitPrice) && parsedLimitPrice > 0
      ? priceDistancePct(parsedLimitPrice, position.entryPrice, position.side)
      : null;
  const limitEstUsdt =
    Number.isFinite(parsedLimitPrice) && parsedLimitPrice > 0
      ? estimateResultUsdt(parsedLimitPrice, position.entryPrice, remaining, position.side, limitShare)
      : null;

  // --- Break-even calculations ---
  const bePrice = breakEvenPrice(position.entryPrice, position.market, position.side);
  const beReady = canMoveToBreakEven(currentPrice, position.entryPrice, position.market, position.side);

  function selectTab(next: ManageTab) {
    if (busy) return;
    setTab(next);
    setSubmitError(null);
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, current: ManageTab) {
    if (busy) return;
    const idx = ALL_TABS.indexOf(current);
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % ALL_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + ALL_TABS.length) % ALL_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = ALL_TABS.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextTab = ALL_TABS[nextIdx];
    selectTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

  function handleAddTpRow() {
    if (tpRows.length >= 4) return;
    const existingPrices = tpRows.map((r) => parseDecimalInput(r.price));
    const suggested = nextTpPrice(existingPrices, currentPrice, position!.entryPrice, position!.side);
    const shares = evenShares(tpRows.length + 1);
    setTpRows((prev) => [
      ...prev.map((row, idx) => ({ ...row, share: String(shares[idx]) })),
      { id: nextRowId(), price: formatNumberForInput(suggested), share: String(shares[shares.length - 1]) },
    ]);
    setSubmitError(null);
  }

  function handleRemoveTpRow(rowId: number) {
    setTpRows((prev) => prev.filter((r) => r.id !== rowId));
    setSubmitError(null);
  }

  async function runCommand(fn: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    setBusy(true);
    setSubmitError(null);
    const res = await fn();
    setBusy(false);
    if (!res.ok) {
      setSubmitError(res.error);
      return;
    }
    await onSuccess();
  }

  const pnlClass =
    position.unrealizedPnl !== null
      ? position.unrealizedPnl > 0
        ? 'pnl-positive'
        : position.unrealizedPnl < 0
          ? 'pnl-negative'
          : ''
      : '';

  const dialogTitle = canManage ? t.dialogTitle(position.symbol) : t.closeOnlyTitle(position.symbol);

  return (
    <Dialog open={open} title={dialogTitle} closeDisabled={busy} onClose={() => !busy && onClose()}>
      {/* Header key/value summary */}
      <div className="pos-summary">
        <div className="pos-summary-item">
          <span className="pos-summary-label">{t.summary.symbol}</span>
          <span className="pos-summary-value">
            {position.symbol} · {position.market}
          </span>
        </div>
        <div className="pos-summary-item">
          <span className="pos-summary-label">{t.summary.side}</span>
          <span className="pos-summary-value">{position.side === 'SHORT' ? td.sideShort : td.sideLong}</span>
        </div>
        <div className="pos-summary-item">
          <span className="pos-summary-label">{t.summary.remaining}</span>
          <span className="pos-summary-value">{formatQty(remaining)}</span>
        </div>
        <div className="pos-summary-item">
          <span className="pos-summary-label">{t.summary.entry}</span>
          <span className="pos-summary-value">{formatPrice(position.entryPrice)}</span>
        </div>
        <div className="pos-summary-item">
          <span className="pos-summary-label">{t.summary.currentPrice}</span>
          <span className="pos-summary-value">{currentPrice !== null ? formatPrice(currentPrice) : '—'}</span>
        </div>
        <div className="pos-summary-item">
          <span className="pos-summary-label">{t.summary.unrealizedPnl}</span>
          <span className={`pos-summary-value ${pnlClass}`}>
            {position.unrealizedPnl !== null ? formatSignedUsdt(position.unrealizedPnl) : '—'}
          </span>
        </div>
      </div>

      {/* Tabs */}
      {canManage && (
        <div className="tabs" role="tablist" aria-label={t.tabsLabel}>
          {ALL_TABS.map((tabId) => {
            const label =
              tabId === 'exits' ? t.tabs.exits : tabId === 'close' ? t.tabs.close : t.tabs.breakEven;
            return (
              <button
                key={tabId}
                ref={(el) => {
                  tabRefs.current[tabId] = el;
                }}
                id={`manage-tab-${tabId}`}
                type="button"
                role="tab"
                className="tab-btn"
                aria-selected={activeTab === tabId}
                aria-controls={`manage-panel-${tabId}`}
                tabIndex={activeTab === tabId ? 0 : -1}
                disabled={busy}
                onClick={() => selectTab(tabId)}
                onKeyDown={(e) => handleTabKeyDown(e, tabId)}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}

      {/* Tab 1: TP / SL */}
      {activeTab === 'exits' && canManage && (
        <div role="tabpanel" id="manage-panel-exits" aria-labelledby="manage-tab-exits">
          <div className="field">
            <label htmlFor="manage-stop-price">{t.exits.stopLabel}</label>
            <input
              id="manage-stop-price"
              type="text"
              inputMode="decimal"
              className="input"
              placeholder={t.exits.stopPlaceholder}
              disabled={busy}
              value={stopInput}
              onChange={(e) => {
                setStopInput(e.target.value);
                setSubmitError(null);
              }}
            />
            {stopDistPct !== null && stopEstUsdt !== null && (
              <div
                className={`price-calc ${stopEstUsdt > 0 ? 'pnl-positive' : stopEstUsdt < 0 ? 'pnl-negative' : 'text-muted'}`}
              >
                {formatSignedPct(stopDistPct)} · {formatSignedUsdt(stopEstUsdt)}
              </div>
            )}
            {stopError && (
              <div className="inline-error" role="alert">
                {stopError}
              </div>
            )}
          </div>

          <div className="field">
            <label>{t.exits.takeProfitsLabel}</label>
            {tpRows.map((row, idx) => {
              const info = parsedTps[idx];
              const tpNum = idx + 1;
              return (
                <div className="manage-tp-block" key={row.id}>
                  <div className="manage-tp-row">
                    <div>
                      <label htmlFor={`manage-tp-price-${row.id}`}>{t.exits.tpPriceLabel(tpNum)}</label>
                      <input
                        id={`manage-tp-price-${row.id}`}
                        type="text"
                        inputMode="decimal"
                        className="input"
                        disabled={busy}
                        value={row.price}
                        onChange={(e) => {
                          const val = e.target.value;
                          setTpRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, price: val } : r)));
                          setSubmitError(null);
                        }}
                      />
                    </div>
                    <div>
                      <label htmlFor={`manage-tp-share-${row.id}`}>{t.exits.tpShareLabel(tpNum)}</label>
                      <input
                        id={`manage-tp-share-${row.id}`}
                        type="text"
                        inputMode="decimal"
                        className="input"
                        disabled={busy}
                        value={row.share}
                        onChange={(e) => {
                          const val = e.target.value;
                          setTpRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, share: val } : r)));
                          setSubmitError(null);
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => handleRemoveTpRow(row.id)}
                    >
                      {t.exits.removeTpButton}
                    </button>
                  </div>
                  {info.distPct !== null && info.estUsdt !== null && (
                    <div
                      className={`price-calc ${info.estUsdt > 0 ? 'pnl-positive' : info.estUsdt < 0 ? 'pnl-negative' : 'text-muted'}`}
                    >
                      {formatSignedPct(info.distPct)} · {formatSignedUsdt(info.estUsdt)}
                    </div>
                  )}
                  {info.priceError && (
                    <div className="inline-error" role="alert">
                      {info.priceError}
                    </div>
                  )}
                  {info.shareError && (
                    <div className="inline-error" role="alert">
                      {info.shareError}
                    </div>
                  )}
                </div>
              );
            })}

            {tpRows.length < 4 && (
              <div className="btn-row" style={{ marginTop: 6 }}>
                <button type="button" className="btn btn-sm" disabled={busy} onClick={handleAddTpRow}>
                  {t.exits.addTpButton}
                </button>
              </div>
            )}

            {shareSumInvalid && (
              <div className="inline-error" role="alert">
                {t.exits.shareTotalError(formatPct(tpShareSum))}
              </div>
            )}

            {tpRows.length === 0 && <div className="field-hint">{t.exits.noTpHint}</div>}
          </div>

          {position.orders?.botMayAdd && <div className="notice">{t.exits.botMayAddHint}</div>}
          {position.orders?.trailing !== null && <div className="field-hint" style={{ marginBottom: 10 }}>{t.exits.trailingStaysHint}</div>}

          {submitError && (
            <div className="inline-error" role="alert">
              {submitError}
            </div>
          )}

          <div className="modal-actions">
            <button type="button" className="btn" disabled={busy} onClick={onClose}>
              {text.common.cancel}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || exitsInvalid}
              onClick={() =>
                void runCommand(() =>
                  callBridge(bridge, 'setExits', {
                    id: position.id,
                    stop: parsedStop,
                    takeProfits: parsedTps.map((r) => ({ price: r.price, share: r.share })),
                  }),
                )
              }
            >
              {busy ? text.common.saving : t.exits.saveButton}
            </button>
          </div>
        </div>
      )}

      {/* Tab 2: Close */}
      {activeTab === 'close' && (
        <div role="tabpanel" id="manage-panel-close" aria-labelledby={canManage ? 'manage-tab-close' : undefined}>
          {canManage && (
            <div className="segmented" role="group" aria-label={t.close.modeLabel}>
              <button
                type="button"
                className="segmented-btn"
                aria-pressed={closeMode === 'market'}
                disabled={busy}
                onClick={() => {
                  setCloseMode('market');
                  setSubmitError(null);
                }}
              >
                {t.close.marketOption}
              </button>
              <button
                type="button"
                className="segmented-btn"
                aria-pressed={closeMode === 'limit'}
                disabled={busy}
                onClick={() => {
                  setCloseMode('limit');
                  setSubmitError(null);
                }}
              >
                {t.close.limitOption}
              </button>
            </div>
          )}

          {(!canManage || closeMode === 'market') ? (
            <>
              <p style={{ marginBottom: 10 }}>{t.close.marketExplain}</p>
              {marketEstUsdt !== null && (
                <p
                  className={marketEstUsdt > 0 ? 'pnl-positive' : marketEstUsdt < 0 ? 'pnl-negative' : ''}
                  style={{ marginBottom: 10 }}
                >
                  {t.close.estimatedResult(formatSignedUsdt(marketEstUsdt))}
                </p>
              )}
              {submitError && (
                <div className="inline-error" role="alert">
                  {submitError}
                </div>
              )}
              <div className="modal-actions">
                <button type="button" className="btn" disabled={busy} onClick={onClose}>
                  {text.common.cancel}
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy}
                  onClick={() =>
                    void runCommand(() => callBridge(bridge, 'closePosition', { id: position.id }))
                  }
                >
                  {busy ? text.common.working : t.close.marketButton}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="field">
                <label htmlFor="manage-limit-price">{t.close.limitPriceLabel}</label>
                <input
                  id="manage-limit-price"
                  type="text"
                  inputMode="decimal"
                  className="input"
                  disabled={busy}
                  value={limitPriceInput}
                  onChange={(e) => {
                    setLimitPriceInput(e.target.value);
                    setSubmitError(null);
                  }}
                />
                <div className="chip-row">
                  <button
                    type="button"
                    className="chip-btn"
                    disabled={busy || currentPrice === null}
                    onClick={() => {
                      if (currentPrice !== null) {
                        setLimitPriceInput(formatNumberForInput(currentPrice));
                        setSubmitError(null);
                      }
                    }}
                  >
                    {t.close.quickNow}
                  </button>
                  <button
                    type="button"
                    className="chip-btn"
                    disabled={busy}
                    onClick={() => {
                      setLimitPriceInput(formatNumberForInput(position.entryPrice));
                      setSubmitError(null);
                    }}
                  >
                    {t.close.quickEntry}
                  </button>
                  {QUICK_OFFSETS.map((pct) => {
                    const sign = position.side === 'SHORT' ? '-' : '+';
                    return (
                      <button
                        key={pct}
                        type="button"
                        className="chip-btn"
                        disabled={busy}
                        onClick={() => {
                          const base = currentPrice ?? position.entryPrice;
                          setLimitPriceInput(
                            formatNumberForInput(applyQuickPriceOffset(base, pct, position.side)),
                          );
                          setSubmitError(null);
                        }}
                      >
                        {`${sign}${pct}%`}
                      </button>
                    );
                  })}
                </div>
                {limitPriceError && (
                  <div className="inline-error" role="alert">
                    {limitPriceError}
                  </div>
                )}
              </div>

              <div className="field">
                <label>{t.close.shareLabel}</label>
                <div className="chip-row" style={{ marginTop: 0 }}>
                  {LIMIT_SHARES.map((share) => (
                    <button
                      key={share}
                      type="button"
                      className="chip-btn"
                      aria-pressed={limitShare === share}
                      disabled={busy}
                      onClick={() => {
                        setLimitShare(share);
                        setSubmitError(null);
                      }}
                    >
                      {`${share}%`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-hint" style={{ marginBottom: 10 }}>
                <div>{t.close.quantityPreview(formatQty(limitQty))}</div>
                {limitDistPct !== null && limitEstUsdt !== null && (
                  <div
                    className={
                      limitEstUsdt > 0 ? 'pnl-positive' : limitEstUsdt < 0 ? 'pnl-negative' : 'text-muted'
                    }
                  >
                    {t.close.estimatedResult(`${formatSignedUsdt(limitEstUsdt)} (${formatSignedPct(limitDistPct)})`)}
                  </div>
                )}
              </div>

              <div className="notice">
                {position.market === 'FUTURES' ? t.close.futuresLimitHint : t.close.spotLimitHint}
              </div>

              {submitError && (
                <div className="inline-error" role="alert">
                  {submitError}
                </div>
              )}

              <div className="modal-actions">
                <button type="button" className="btn" disabled={busy} onClick={onClose}>
                  {text.common.cancel}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || Boolean(limitPriceError)}
                  onClick={() =>
                    void runCommand(() =>
                      callBridge(bridge, 'limitClose', {
                        id: position.id,
                        price: parsedLimitPrice,
                        share: limitShare,
                      }),
                    )
                  }
                >
                  {busy ? text.common.working : t.close.placeLimitButton}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Tab 3: Break-even */}
      {activeTab === 'breakeven' && canManage && (
        <div role="tabpanel" id="manage-panel-breakeven" aria-labelledby="manage-tab-breakeven">
          <p style={{ marginBottom: 12 }}>{t.breakEven.explain(formatPrice(bePrice))}</p>

          {!beReady && (
            <div className="notice notice-warning" role="status">
              {t.breakEven.notEnoughProfit}
            </div>
          )}

          {submitError && (
            <div className="inline-error" role="alert">
              {submitError}
            </div>
          )}

          <div className="modal-actions">
            <button type="button" className="btn" disabled={busy} onClick={onClose}>
              {text.common.cancel}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !beReady}
              onClick={() =>
                void runCommand(() => callBridge(bridge, 'moveStopToEntry', { id: position.id }))
              }
            >
              {busy ? text.common.working : t.breakEven.moveButton}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
