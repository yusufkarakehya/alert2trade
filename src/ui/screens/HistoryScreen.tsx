import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Bridge, Outputs, PositionView, SignalView } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { HistoryStats } from '../components/HistoryStats.js';
import {
  formatCloseReason,
  formatDateTime,
  formatPrice,
  formatQty,
  formatSignedUsdt,
} from '../format.js';
import '../history.css';
import {
  byBot,
  filterPositions,
  filterSignals,
  summarize,
  type HistoryPeriod,
} from '../stats.js';
import { text } from '../text.js';

interface HistoryScreenProps {
  bridge: Bridge;
}

type HistoryTab = 'trades' | 'signals';

const PAGE_SIZE = 50;
const PERIODS: readonly HistoryPeriod[] = ['24h', '7d', '30d', 'all'];
const SIGNAL_STATUSES: readonly SignalView['status'][] = ['DONE', 'REJECTED', 'FAILED', 'PROCESSING', 'UNKNOWN'];

function uniqueBots(names: Iterable<string | null>): string[] {
  const set = new Set<string>();
  for (const name of names) {
    if (name) set.add(name);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function formatSignalAction(sig: SignalView): string {
  const mapped = text.history.signalActions[sig.action.toLowerCase()];
  if (mapped) return mapped;
  return [sig.action, sig.side].filter(Boolean).join(' ');
}

export function HistoryScreen({ bridge }: HistoryScreenProps) {
  const [tab, setTab] = useState<HistoryTab>('trades');
  const [positions, setPositions] = useState<PositionView[]>([]);
  const [signals, setSignals] = useState<SignalView[]>([]);
  const [loadedAt, setLoadedAt] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [tradeSearch, setTradeSearch] = useState('');
  const [tradeBot, setTradeBot] = useState('');
  const [tradeMarket, setTradeMarket] = useState('');
  const [tradeStatus, setTradeStatus] = useState('');
  const [period, setPeriod] = useState<HistoryPeriod>('30d');
  const [tradeLimit, setTradeLimit] = useState(PAGE_SIZE);

  const [signalSearch, setSignalSearch] = useState('');
  const [signalBot, setSignalBot] = useState('');
  const [signalStatus, setSignalStatus] = useState('');
  const [signalLimit, setSignalLimit] = useState(PAGE_SIZE);

  const eventsRequest = useRef(0);
  const [selectedTradeId, setSelectedTradeId] = useState<number | null>(null);
  const [events, setEvents] = useState<Outputs['getPositionEvents']>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const t = text.history;

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await callBridge(bridge, 'getHistory');
    setLoading(false);
    if (res.ok) {
      setPositions(res.data.positions);
      setSignals(res.data.signals);
      setLoadedAt(Date.now());
    } else {
      setLoadError(res.error);
    }
  }, [bridge]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const tradeBots = useMemo(() => uniqueBots(positions.map((p) => p.botName)), [positions]);
  const signalBots = useMemo(() => uniqueBots(signals.map((s) => s.botName)), [signals]);

  const filteredPositions = useMemo(
    () =>
      filterPositions(positions, {
        bot: tradeBot,
        market: tradeMarket,
        status: tradeStatus,
        search: tradeSearch,
        period,
        now: loadedAt,
      }),
    [positions, tradeBot, tradeMarket, tradeStatus, tradeSearch, period, loadedAt],
  );

  const tradeSummary = useMemo(() => summarize(filteredPositions), [filteredPositions]);
  const botRows = useMemo(() => byBot(positions, loadedAt), [positions, loadedAt]);

  const filteredSignals = useMemo(
    () =>
      filterSignals(signals, {
        bot: signalBot,
        status: signalStatus,
        search: signalSearch,
      }),
    [signals, signalBot, signalStatus, signalSearch],
  );

  function clearTradeFilters() {
    setTradeSearch('');
    setTradeBot('');
    setTradeMarket('');
    setTradeStatus('');
    setPeriod('all');
    setTradeLimit(PAGE_SIZE);
  }

  function clearSignalFilters() {
    setSignalSearch('');
    setSignalBot('');
    setSignalStatus('');
    setSignalLimit(PAGE_SIZE);
  }

  async function handleSelectTrade(id: number) {
    const request = ++eventsRequest.current;
    if (selectedTradeId === id) {
      setSelectedTradeId(null);
      return;
    }
    setSelectedTradeId(id);
    setEventsLoading(true);
    setEventsError(null);
    setEvents([]);
    const res = await callBridge(bridge, 'getPositionEvents', { id });
    if (request !== eventsRequest.current) return;
    setEventsLoading(false);
    if (res.ok) {
      setEvents(res.data);
    } else {
      setEventsError(res.error);
    }
  }

  function signalStatusBadgeClass(status: SignalView['status']): string {
    switch (status) {
      case 'DONE':
        return 'badge badge-ok';
      case 'FAILED':
        return 'badge badge-danger';
      case 'REJECTED':
        return 'badge badge-warning';
      default:
        return 'badge badge-neutral';
    }
  }

  const visiblePositions = filteredPositions.slice(0, tradeLimit);
  const visibleSignals = filteredSignals.slice(0, signalLimit);

  return (
    <section>
      <div className="page-header">
        <h1 className="page-title">{t.title}</h1>
        <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void loadHistory()}>
          {loading ? text.common.loading : text.common.refresh}
        </button>
      </div>

      {loadError && (
        <div className="notice notice-error" role="alert">
          <span>{loadError}</span>{' '}
          <button type="button" className="btn btn-sm" onClick={() => void loadHistory()}>
            {text.common.retry}
          </button>
        </div>
      )}

      <div className="tabs" role="tablist" aria-label={t.tabsLabel}>
        <button
          type="button"
          role="tab"
          className="tab-btn"
          aria-selected={tab === 'trades'}
          onClick={() => setTab('trades')}
        >
          {t.tradesTab}
        </button>
        <button
          type="button"
          role="tab"
          className="tab-btn"
          aria-selected={tab === 'signals'}
          onClick={() => setTab('signals')}
        >
          {t.signalsTab}
        </button>
      </div>

      {loading && positions.length === 0 && signals.length === 0 ? (
        <p className="text-muted">{text.common.loading}</p>
      ) : tab === 'trades' ? (
        positions.length === 0 ? (
          <div className="card">
            <p className="text-muted" style={{ marginBottom: 0 }}>
              {t.noTrades}
            </p>
          </div>
        ) : (
          <>
            <div className="history-filters">
              <input
                type="search"
                className="input history-search"
                aria-label={t.filters.searchLabel}
                placeholder={t.filters.searchPlaceholder}
                value={tradeSearch}
                onChange={(e) => {
                  setTradeSearch(e.target.value);
                  setTradeLimit(PAGE_SIZE);
                }}
              />
              <select
                className="select history-select"
                aria-label={t.filters.botLabel}
                value={tradeBot}
                onChange={(e) => {
                  setTradeBot(e.target.value);
                  setTradeLimit(PAGE_SIZE);
                }}
              >
                <option value="">{t.filters.allBots}</option>
                {tradeBots.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              <select
                className="select history-select"
                aria-label={t.filters.marketLabel}
                value={tradeMarket}
                onChange={(e) => {
                  setTradeMarket(e.target.value);
                  setTradeLimit(PAGE_SIZE);
                }}
              >
                <option value="">{t.filters.allMarkets}</option>
                <option value="SPOT">{t.filters.marketSpot}</option>
                <option value="FUTURES">{t.filters.marketFutures}</option>
              </select>
              <select
                className="select history-select"
                aria-label={t.filters.statusLabel}
                value={tradeStatus}
                onChange={(e) => {
                  setTradeStatus(e.target.value);
                  setTradeLimit(PAGE_SIZE);
                }}
              >
                <option value="">{t.filters.allStatuses}</option>
                <option value="OPEN">{t.filters.statusOpen}</option>
                <option value="CLOSED">{t.filters.statusClosed}</option>
                <option value="FAILED">{t.filters.statusFailed}</option>
              </select>
              <div className="segmented history-period" role="group" aria-label={t.filters.periodLabel}>
                {PERIODS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="segmented-btn"
                    aria-pressed={period === p}
                    onClick={() => {
                      setPeriod(p);
                      setTradeLimit(PAGE_SIZE);
                    }}
                  >
                    {t.periods[p]}
                  </button>
                ))}
              </div>
            </div>

            <HistoryStats summary={tradeSummary} botRows={botRows} />

            <div className="card">
              {filteredPositions.length === 0 ? (
                <div className="history-empty-filter">
                  <p className="text-muted">{t.noMatchingTrades}</p>
                  <button type="button" className="btn btn-sm" onClick={clearTradeFilters}>
                    {t.filters.clearButton}
                  </button>
                </div>
              ) : (
                <>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>{t.tradeColumns.time}</th>
                          <th>{t.tradeColumns.symbol}</th>
                          <th>{t.tradeColumns.bot}</th>
                          <th>{t.tradeColumns.side}</th>
                          <th>{t.tradeColumns.entry}</th>
                          <th>{t.tradeColumns.close}</th>
                          <th>{t.tradeColumns.pnl}</th>
                          <th>{t.tradeColumns.reason}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visiblePositions.map((pos) => {
                          const isSelected = selectedTradeId === pos.id;
                          const pnlClass =
                            pos.realizedPnl > 0 ? 'pnl-positive' : pos.realizedPnl < 0 ? 'pnl-negative' : '';

                          return (
                            <Fragment key={pos.id}>
                              <tr
                                className="table-row-clickable"
                                onClick={() => void handleSelectTrade(pos.id)}
                              >
                                <td>{formatDateTime(pos.openedAt)}</td>
                                <td>
                                  <button
                                    type="button"
                                    className="btn-link"
                                    aria-expanded={isSelected}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleSelectTrade(pos.id);
                                    }}
                                  >
                                    <strong>{pos.symbol}</strong>
                                  </button>
                                  <div className="field-hint" style={{ marginTop: 2 }}>
                                    {pos.market}
                                    {pos.otherAccount && ` · ${t.otherAccount}`}
                                  </div>
                                </td>
                                <td>{pos.botName}</td>
                                <td>
                                  <span className="badge badge-neutral">{pos.side}</span>
                                </td>
                                <td>{formatPrice(pos.entryPrice)}</td>
                                <td>{formatPrice(pos.closePrice)}</td>
                                <td className={pnlClass}>{formatSignedUsdt(pos.realizedPnl)}</td>
                                <td>
                                  {pos.status === 'OPEN' || pos.status === 'WAITING_ENTRY'
                                    ? t.openNow
                                    : formatCloseReason(pos.closeReason)}
                                </td>
                              </tr>
                              {isSelected && (
                                <tr>
                                  <td colSpan={8} style={{ background: 'var(--surface-subtle)' }}>
                                    <strong>{t.timelineTitle}</strong>
                                    {eventsLoading ? (
                                      <p className="text-muted" style={{ marginTop: 6, marginBottom: 0 }}>
                                        {t.timelineLoading}
                                      </p>
                                    ) : eventsError ? (
                                      <div className="inline-error" role="alert">
                                        {eventsError}
                                      </div>
                                    ) : events.length === 0 ? (
                                      <p className="text-muted" style={{ marginTop: 6, marginBottom: 0 }}>
                                        {t.timelineEmpty}
                                      </p>
                                    ) : (
                                      <ul className="timeline">
                                        {events.map((ev, idx) => (
                                          <li key={`${ev.at}-${idx}`} className="timeline-item">
                                            <div>
                                              <strong>{ev.type.replaceAll('_', ' ')}</strong>{' '}
                                              <span className="text-muted">· {formatDateTime(ev.at)}</span>
                                            </div>
                                            {ev.message && <div>{ev.message}</div>}
                                            {(ev.price !== null || ev.quantity !== null) && (
                                              <div className="field-hint">
                                                {ev.price !== null ? `${t.eventPriceLabel}: ${formatPrice(ev.price)}` : ''}
                                                {ev.price !== null && ev.quantity !== null ? ' · ' : ''}
                                                {ev.quantity !== null ? `${t.eventQtyLabel}: ${formatQty(ev.quantity)}` : ''}
                                              </div>
                                            )}
                                          </li>
                                        ))}
                                      </ul>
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
                  {filteredPositions.length > tradeLimit && (
                    <div className="history-more">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setTradeLimit((n) => n + PAGE_SIZE)}
                      >
                        {t.showMore}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )
      ) : signals.length === 0 ? (
        <div className="card">
          <p className="text-muted" style={{ marginBottom: 0 }}>
            {t.noSignals}
          </p>
        </div>
      ) : (
        <>
          <div className="history-filters">
            <input
              type="search"
              className="input history-search"
              aria-label={t.filters.searchLabel}
              placeholder={t.filters.searchPlaceholder}
              value={signalSearch}
              onChange={(e) => {
                setSignalSearch(e.target.value);
                setSignalLimit(PAGE_SIZE);
              }}
            />
            <select
              className="select history-select"
              aria-label={t.filters.botLabel}
              value={signalBot}
              onChange={(e) => {
                setSignalBot(e.target.value);
                setSignalLimit(PAGE_SIZE);
              }}
            >
              <option value="">{t.filters.allBots}</option>
              {signalBots.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <select
              className="select history-select"
              aria-label={t.filters.statusLabel}
              value={signalStatus}
              onChange={(e) => {
                setSignalStatus(e.target.value);
                setSignalLimit(PAGE_SIZE);
              }}
            >
              <option value="">{t.filters.allStatuses}</option>
              {SIGNAL_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {t.signalStatus[st]}
                </option>
              ))}
            </select>
          </div>

          <div className="card">
            {filteredSignals.length === 0 ? (
              <div className="history-empty-filter">
                <p className="text-muted">{t.noMatchingSignals}</p>
                <button type="button" className="btn btn-sm" onClick={clearSignalFilters}>
                  {t.filters.clearButton}
                </button>
              </div>
            ) : (
              <>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{t.signalColumns.time}</th>
                        <th>{t.signalColumns.symbol}</th>
                        <th>{t.signalColumns.action}</th>
                        <th>{t.signalColumns.bot}</th>
                        <th>{t.signalColumns.status}</th>
                        <th>{t.signalColumns.reason}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleSignals.map((sig) => (
                        <tr key={sig.id}>
                          <td>{formatDateTime(sig.at)}</td>
                          <td>
                            <strong>{sig.symbol}</strong>
                          </td>
                          <td>{formatSignalAction(sig)}</td>
                          <td>{sig.botName ?? text.common.none}</td>
                          <td>
                            <span className={signalStatusBadgeClass(sig.status)}>
                              {t.signalStatus[sig.status]}
                            </span>
                          </td>
                          <td>
                            {!sig.reason ? (
                              <span className="text-muted">—</span>
                            ) : sig.status === 'DONE' ? (
                              <span className="signal-note">{sig.reason}</span>
                            ) : sig.status === 'FAILED' ? (
                              <span className="signal-error">{sig.reason}</span>
                            ) : (
                              sig.reason
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {filteredSignals.length > signalLimit && (
                  <div className="history-more">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setSignalLimit((n) => n + PAGE_SIZE)}
                    >
                      {t.showMore}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
