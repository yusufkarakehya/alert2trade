import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AppState, Bridge, Dashboard, PositionView } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { AccountOrders } from '../components/AccountOrders.js';
import { ChartDialog } from '../components/ChartDialog.js';
import { Dialog } from '../components/Dialog.js';
import { ManagePositionDialog, type ManageTab } from '../components/ManagePositionDialog.js';
import { formatPct, formatPrice, formatQty, formatSignedPct, formatSignedUsdt, formatUsdt } from '../format.js';
import { useLivePrices, withLivePrice } from '../livePrices.js';
import { text } from '../text.js';
import '../dashboard.css';

export type NavTab = 'dashboard' | 'bots' | 'history' | 'settings' | 'help';

interface DashboardScreenProps {
  bridge: Bridge;
  state: AppState;
  onNavigate: (tab: NavTab) => void;
}

const POLL_MS = 10_000;

export function DashboardScreen({ bridge, state, onNavigate }: DashboardScreenProps) {
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [botCount, setBotCount] = useState<number | null>(null);

  // Position manage / close dialog
  const [manageTarget, setManageTarget] = useState<{
    positionId: number;
    snapshot: PositionView;
    initialTab: ManageTab;
  } | null>(null);

  // Position chart dialog
  const [chartTarget, setChartTarget] = useState<{
    positionId: number;
    snapshot: PositionView;
  } | null>(null);

  // Per-order cancel limit close state
  const [cancelingKey, setCancelingKey] = useState<string | null>(null);
  const [cancelErrors, setCancelErrors] = useState<Record<number, string>>({});

  // Close all dialog & result
  const [closeAllOpen, setCloseAllOpen] = useState(false);
  const [closeAllBusy, setCloseAllBusy] = useState(false);
  const [closeAllError, setCloseAllError] = useState<string | null>(null);
  const [closeAllResult, setCloseAllResult] = useState<{
    closed: number;
    failed: { symbol: string; reason: string }[];
  } | null>(null);

  const t = text.dashboard;

  const fetchDashboard = useCallback(async () => {
    const res = await callBridge(bridge, 'getDashboard');
    setLoading(false);
    if (res.ok) {
      setDashboard(res.data);
      setLoadError(null);
    } else {
      setLoadError(res.error);
    }
  }, [bridge]);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;

    const loadIfVisible = () => {
      if (!active) return;
      if (document.visibilityState === 'hidden') return;
      void fetchDashboard();
    };

    const startPolling = () => {
      if (timer !== undefined) window.clearInterval(timer);
      if (document.visibilityState === 'hidden') return;
      timer = window.setInterval(loadIfVisible, POLL_MS);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
      } else {
        loadIfVisible();
        startPolling();
      }
    };

    loadIfVisible();
    startPolling();
    document.addEventListener('visibilitychange', onVisibility);

    void callBridge(bridge, 'listBots').then((res) => {
      if (active && res.ok) {
        setBotCount(res.data.length);
      }
    });

    return () => {
      active = false;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [bridge, fetchDashboard]);

  async function handleCancelLimitClose(posId: number, orderId: string) {
    const key = `${posId}:${orderId}`;
    setCancelingKey(key);
    setCancelErrors((prev) => {
      if (!(posId in prev)) return prev;
      const next = { ...prev };
      delete next[posId];
      return next;
    });
    const res = await callBridge(bridge, 'cancelLimitClose', { id: posId, orderId });
    setCancelingKey(null);
    if (!res.ok) {
      setCancelErrors((prev) => ({ ...prev, [posId]: res.error }));
      return;
    }
    await fetchDashboard();
  }

  async function handleConfirmCloseAll() {
    setCloseAllBusy(true);
    setCloseAllError(null);
    const res = await callBridge(bridge, 'closeAll');
    setCloseAllBusy(false);
    if (!res.ok) {
      setCloseAllError(res.error);
      return;
    }
    setCloseAllOpen(false);
    setCloseAllResult(res.data);
    await fetchDashboard();
  }

  const missingSignals =
    state.tradingView.status !== 'ok' &&
    !state.tradingView.url &&
    state.telegram.status !== 'ok' &&
    state.telegram.chats.length === 0;
  const missingBots = botCount === 0;
  const showFinishSetup = missingSignals || missingBots;

  const balances = dashboard?.balances ?? [];
  const usdtBalances = balances.filter((b) => b.asset.toUpperCase() === 'USDT');
  const otherBalances = balances.filter((b) => b.asset.toUpperCase() !== 'USDT' && b.total > 0);
  const totalUsdt = usdtBalances.reduce((sum, b) => sum + b.total, 0);
  const rawPositions = dashboard?.positions ?? [];
  const livePrices = useLivePrices(bridge, rawPositions.length > 0);
  const positions = useMemo(
    () => rawPositions.map((p) => withLivePrice(p, livePrices)),
    [rawPositions, livePrices],
  );
  const managedPosition = manageTarget
    ? (positions.find((p) => p.id === manageTarget.positionId) ?? manageTarget.snapshot)
    : null;
  const chartPosition = chartTarget
    ? (positions.find((p) => p.id === chartTarget.positionId) ?? chartTarget.snapshot)
    : null;
  const chartLivePrice = chartPosition
    ? (livePrices[`${chartPosition.market}:${chartPosition.symbol}`] ?? chartPosition.orders?.currentPrice ?? null)
    : null;

  function buildOrderItems(pos: PositionView): ReactNode[] {
    const orders = pos.orders;
    if (!orders) return [];
    const items: ReactNode[] = [];

    if (orders.stop !== null) {
      items.push(<span key="stop">{t.ordersStopLoss(formatPrice(orders.stop))}</span>);
    } else if (!pos.waitingEntry) {
      items.push(
        <span key="no-stop" className="badge badge-danger">
          {t.ordersNoStopLoss}
        </span>,
      );
    }

    orders.takeProfits.forEach((tp, idx) => {
      items.push(
        <span key={`tp-${idx}`}>
          {t.ordersTp(idx + 1, formatPrice(tp.price), formatPct(tp.share))}
        </span>,
      );
    });

    if (orders.trailing !== null) {
      const pct = formatPct(orders.trailing.callbackPct);
      const label =
        orders.trailing.activatePrice !== null
          ? t.ordersTrailingFrom(pct, formatPrice(orders.trailing.activatePrice))
          : t.ordersTrailing(pct);
      items.push(<span key="trailing">{label}</span>);
    }

    orders.limitCloses.forEach((lc) => {
      const orderKey = `${pos.id}:${lc.orderId}`;
      const isBusy = cancelingKey === orderKey;
      items.push(
        <span key={`lc-${lc.orderId}`} className="position-order-item">
          <span>{t.ordersLimitClose(formatPrice(lc.price), formatQty(lc.quantity))}</span>
          <button
            type="button"
            className="btn btn-xs"
            disabled={cancelingKey !== null}
            onClick={() => void handleCancelLimitClose(pos.id, lc.orderId)}
          >
            {isBusy ? text.common.working : text.common.cancel}
          </button>
        </span>,
      );
    });

    orders.entries.forEach((entry, idx) => {
      items.push(
        <span key={`entry-${idx}`}>
          {t.live.ordersEntry(formatPrice(entry.price), formatQty(entry.quantity))}
        </span>,
      );
    });

    return items;
  }

  function renderOrderItems(items: ReactNode[]): ReactNode {
    return items.map((item, idx) => (
      <Fragment key={idx}>
        {idx > 0 && (
          <span className="position-order-sep" aria-hidden="true">
            ·
          </span>
        )}
        {item}
      </Fragment>
    ));
  }

  return (
    <section>
      <div className="page-header">
        <h1 className="page-title">{t.title}</h1>
        <button type="button" className="btn btn-sm" onClick={() => void fetchDashboard()}>
          {text.common.refresh}
        </button>
      </div>

      {showFinishSetup && (
        <div className="card card-warning" role="region" aria-label={t.finishSetupTitle}>
          <h2 className="card-title">{t.finishSetupTitle}</h2>
          <p style={{ marginBottom: 10 }}>{t.finishSetupIntro}</p>
          <ul className="plain-list" style={{ marginBottom: 12 }}>
            {missingSignals && <li>{t.missingSignals}</li>}
            {missingBots && <li>{t.missingBots}</li>}
          </ul>
          <div className="btn-row">
            {missingSignals && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => onNavigate('settings')}>
                {t.goToSignals}
              </button>
            )}
            {missingBots && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => onNavigate('bots')}>
                {t.goToBots}
              </button>
            )}
          </div>
        </div>
      )}

      {loadError && (
        <div className="notice notice-error" role="alert">
          <span>{loadError}</span>{' '}
          <button type="button" className="btn btn-sm" onClick={() => void fetchDashboard()}>
            {text.common.retry}
          </button>
        </div>
      )}

      {loading && !dashboard ? (
        <p className="text-muted">{text.common.loading}</p>
      ) : (
        <>
          <div className="stats-row">
            {/* Balance Card */}
            <div className="card" style={{ marginBottom: 0 }}>
              <h2 className="card-title">{t.balanceTitle}</h2>
              {dashboard?.balanceError && (
                <div className="notice notice-error" role="alert">
                  {dashboard.balanceError}
                </div>
              )}
              {usdtBalances.length > 0 ? (
                <>
                  <div className="metric-large">
                    {formatUsdt(totalUsdt)} <span style={{ fontSize: 16, fontWeight: 600 }}>{t.usdtLabel}</span>
                  </div>
                  <div className="bot-meta" style={{ marginTop: 8, marginBottom: otherBalances.length > 0 ? 10 : 0 }}>
                    {usdtBalances.map((b) => (
                      <span key={`${b.market}-${b.asset}`}>
                        <strong>{b.market === 'SPOT' ? t.spotLabel : t.futuresLabel}:</strong> {formatUsdt(b.total)}{' '}
                        {t.usdtLabel} ({t.availableLabel}: {formatUsdt(b.available)})
                      </span>
                    ))}
                  </div>
                </>
              ) : (
                <p className="text-muted" style={{ marginBottom: 0 }}>
                  {t.noBalances}
                </p>
              )}

              {otherBalances.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 13 }}>
                  <span className="text-muted">{t.otherAssetsLabel}: </span>
                  {otherBalances.map((b) => `${formatQty(b.total)} ${b.asset} (${b.market})`).join(', ')}
                </div>
              )}
            </div>

            {/* Today P/L Card */}
            <div className="card" style={{ marginBottom: 0 }}>
              <h2 className="card-title">{t.todayPnlTitle}</h2>
              <div
                className={`metric-large ${
                  (dashboard?.todayPnl ?? 0) > 0
                    ? 'pnl-positive'
                    : (dashboard?.todayPnl ?? 0) < 0
                      ? 'pnl-negative'
                      : ''
                }`}
              >
                {formatSignedUsdt(dashboard?.todayPnl ?? 0)}
              </div>
            </div>
          </div>

          {/* Open Positions */}
          <div className="card">
            <div className="bot-card-header">
              <h2 className="card-title" style={{ marginBottom: 0 }}>
                {t.positionsTitle}
              </h2>
              {positions.length > 0 && (
                <button
                  type="button"
                  className="btn btn-danger-outline btn-sm"
                  disabled={closeAllBusy}
                  onClick={() => {
                    setCloseAllError(null);
                    setCloseAllOpen(true);
                  }}
                >
                  {t.closeAllButton}
                </button>
              )}
            </div>

            {closeAllResult && (
              <div
                className={`notice ${closeAllResult.failed.length > 0 ? 'notice-error' : 'notice-success'}`}
                role="status"
              >
                <div>{t.closeAllSummary(closeAllResult.closed)}</div>
                {closeAllResult.failed.length > 0 && (
                  <div style={{ marginTop: 8 }}>
                    <strong>{t.closeAllFailedHeading}</strong>
                    <ul className="plain-list" style={{ marginTop: 4, marginBottom: 0 }}>
                      {closeAllResult.failed.map((f, idx) => (
                        <li key={`${f.symbol}-${idx}`}>
                          <strong>{f.symbol}:</strong> {f.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {positions.length === 0 ? (
              <p className="text-muted" style={{ marginBottom: 0 }}>
                {t.noPositions}
              </p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t.columns.symbol}</th>
                      <th className="side-column">{t.columns.side}</th>
                      <th>{t.columns.size}</th>
                      <th>{t.columns.entry}</th>
                      <th>{t.columns.pnl}</th>
                      <th>{t.columns.protection}</th>
                      <th>{t.columns.action}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {positions.map((pos) => {
                      const totalPnl = pos.realizedPnl + (pos.unrealizedPnl ?? 0);
                      const pnlClass = totalPnl > 0 ? 'pnl-positive' : totalPnl < 0 ? 'pnl-negative' : '';
                      const roePct =
                        pos.futures !== null && pos.futures.margin > 0 && pos.unrealizedPnl !== null
                          ? (pos.unrealizedPnl / pos.futures.margin) * 100
                          : null;
                      const roeClass =
                        roePct !== null
                          ? roePct > 0
                            ? 'pnl-positive'
                            : roePct < 0
                              ? 'pnl-negative'
                              : 'text-muted'
                          : '';
                      const canManage = pos.orders !== null && !pos.waitingEntry;
                      const orderItems = buildOrderItems(pos);
                      const showOrdersRow = pos.orders !== null ? orderItems.length > 0 : !pos.waitingEntry;
                      const cancelErr = cancelErrors[pos.id];

                      return (
                        <Fragment key={pos.id}>
                          <tr className={showOrdersRow ? 'has-orders-row' : undefined}>
                            <td>
                              <strong>{pos.symbol}</strong>
                              <div className="field-hint" style={{ marginTop: 2 }}>
                                <span className="side-inline">{pos.side === 'SHORT' ? t.sideShort : t.sideLong} · </span>
                                {pos.market} · {pos.botName}
                              </div>
                            </td>
                            <td className="side-column">
                              <span className="badge badge-neutral">
                                {pos.side === 'SHORT' ? t.sideShort : t.sideLong}
                              </span>
                            </td>
                            <td>
                              ${formatUsdt(pos.sizeUsdt)}
                              <div className="field-hint" style={{ marginTop: 2 }}>
                                {formatQty(pos.quantity)}
                              </div>
                              {pos.futures !== null && (
                                <div className="field-hint futures-meta">
                                  {t.live.leverageMode(
                                    pos.futures.leverage,
                                    pos.futures.isolated ? t.live.isolated : t.live.cross,
                                  )}
                                </div>
                              )}
                            </td>
                            <td>
                              {formatPrice(pos.entryPrice)}
                              {pos.orders?.currentPrice !== null && pos.orders?.currentPrice !== undefined && (
                                <div className="field-hint" style={{ marginTop: 2 }}>
                                  {t.nowPrice(formatPrice(pos.orders.currentPrice))}
                                </div>
                              )}
                              {pos.futures !== null && (
                                <div className="field-hint futures-meta">
                                  <span className="futures-liq" title={t.live.liquidationHint}>
                                    {t.live.liquidation(
                                      pos.futures.liquidationPrice !== null
                                        ? formatPrice(pos.futures.liquidationPrice)
                                        : '—',
                                    )}
                                  </span>
                                </div>
                              )}
                            </td>
                            <td>
                              <div className="pnl-cell">
                                <span className={pnlClass}>{pos.waitingEntry ? '—' : formatSignedUsdt(totalPnl)}</span>
                                {roePct !== null && (
                                  <span className={`futures-roe ${roeClass}`}>
                                    {t.live.roe(formatSignedPct(roePct))}
                                  </span>
                                )}
                              </div>
                              {pos.unrealizedPnl === null && !pos.waitingEntry && (
                                <div className="field-hint" style={{ marginTop: 2 }}>
                                  {t.priceUnavailable}
                                </div>
                              )}
                            </td>
                            <td>
                              {pos.protection === 'ok' && (
                                <span className="badge badge-ok">{t.protection.ok}</span>
                              )}
                              {pos.protection === 'missing' && (
                                <span className="badge badge-danger">{t.protection.missing}</span>
                              )}
                              {pos.protection === 'waiting' && (
                                <span className="badge badge-warning">{t.protection.waiting}</span>
                              )}
                            </td>
                            <td className="position-actions">
                              <div className="btn-row" style={{ gap: 6 }}>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => setChartTarget({ positionId: pos.id, snapshot: pos })}
                                >
                                  {t.chart.button}
                                </button>
                                {canManage && (
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    onClick={() =>
                                      setManageTarget({
                                        positionId: pos.id,
                                        snapshot: pos,
                                        initialTab: 'exits',
                                      })
                                    }
                                  >
                                    {t.manageButton}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() =>
                                    setManageTarget({
                                      positionId: pos.id,
                                      snapshot: pos,
                                      initialTab: 'close',
                                    })
                                  }
                                >
                                  {t.closeButton}
                                </button>
                              </div>
                            </td>
                          </tr>
                          {showOrdersRow && (
                            <tr className="position-orders-row">
                              <td colSpan={7}>
                                {pos.orders !== null ? (
                                  <div className="position-orders-list">{renderOrderItems(orderItems)}</div>
                                ) : (
                                  <span className="text-muted">{t.ordersUnavailable}</span>
                                )}
                                {cancelErr && (
                                  <div className="inline-error" role="alert">
                                    {cancelErr}
                                  </div>
                                )}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {state.binance !== null && <AccountOrders bridge={bridge} />}
        </>
      )}

      {/* Position chart */}
      <ChartDialog
        open={chartTarget !== null}
        position={chartPosition}
        livePrice={chartLivePrice}
        bridge={bridge}
        onClose={() => setChartTarget(null)}
      />

      {/* Manage / close single position */}
      <ManagePositionDialog
        open={manageTarget !== null}
        position={managedPosition}
        initialTab={manageTarget?.initialTab ?? 'exits'}
        bridge={bridge}
        onClose={() => setManageTarget(null)}
        onSuccess={async () => {
          setManageTarget(null);
          await fetchDashboard();
        }}
      />

      {/* Confirm close all */}
      <Dialog
        open={closeAllOpen}
        title={t.closeAllDialogTitle}
        onClose={() => !closeAllBusy && setCloseAllOpen(false)}
      >
        <p>{t.closeAllDialogBody}</p>
        {closeAllError && (
          <div className="inline-error" role="alert">
            {closeAllError}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="btn" disabled={closeAllBusy} onClick={() => setCloseAllOpen(false)}>
            {text.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={closeAllBusy}
            onClick={() => void handleConfirmCloseAll()}
          >
            {closeAllBusy ? text.common.working : t.closeAllDialogConfirm}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
