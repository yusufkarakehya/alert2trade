import {
  CandlestickSeries,
  ColorType,
  LineStyle,
  TickMarkType,
  createChart,
  type AutoscaleInfo,
  type CandlestickData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { useEffect, useRef, useState } from 'react';
import type { Bridge, Candle, PositionView } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { formatPct, formatPrice, formatQty, formatSignedPct, formatSignedUsdt } from '../format.js';
import { language, text } from '../text.js';
import { Dialog } from './Dialog.js';

const CHART_INTERVALS = ['5m', '15m', '1h', '4h', '1d'] as const;
type ChartInterval = (typeof CHART_INTERVALS)[number];

const CANDLE_LIMIT = 500;
const UPDATE_POLL_MS = 5_000;

interface ChartDialogProps {
  open: boolean;
  position: PositionView | null;
  livePrice: number | null;
  bridge: Bridge;
  onClose: () => void;
}

interface ChartTheme {
  bg: string;
  text: string;
  muted: string;
  border: string;
  borderStrong: string;
  primary: string;
  success: string;
  danger: string;
  warning: string;
}

function readChartTheme(): ChartTheme {
  const styles = getComputedStyle(document.documentElement);
  const css = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  return {
    bg: css('--surface', '#ffffff'),
    text: css('--text', '#151922'),
    muted: css('--text-muted', '#525d6f'),
    border: css('--border', '#d8dde6'),
    borderStrong: css('--border-strong', '#b9c2d0'),
    primary: css('--primary', '#1d5bd6'),
    success: css('--success', '#16794c'),
    danger: css('--danger', '#c62828'),
    warning: css('--warning', '#9a5b00'),
  };
}

function priceFormatFor(price: number): { type: 'price'; precision: number; minMove: number } {
  const abs = Math.abs(price);
  let precision = 2;
  if (Number.isFinite(abs) && abs > 0) {
    if (abs >= 100) precision = 2;
    else if (abs >= 1) precision = 4;
    else if (abs >= 0.01) precision = 6;
    else {
      const leadingZeros = Math.max(0, Math.floor(-Math.log10(abs)));
      precision = Math.min(10, Math.max(8, leadingZeros + 4));
    }
  }
  return {
    type: 'price',
    precision,
    minMove: Number(Math.pow(10, -precision).toFixed(precision)),
  };
}

function toBar(c: Candle): CandlestickData<UTCTimestamp> {
  return {
    time: c.time as UTCTimestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
  };
}

function formatLocalTime(time: Time, locale: string): string {
  if (typeof time !== 'number') return String(time);
  const d = new Date(time * 1000);
  return d.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatLocalTick(time: Time, tickMarkType: TickMarkType, locale: string): string | null {
  if (typeof time !== 'number') return null;
  const d = new Date(time * 1000);
  switch (tickMarkType) {
    case TickMarkType.Year:
      return String(d.getFullYear());
    case TickMarkType.Month:
      return d.toLocaleDateString(locale, { month: 'short' });
    case TickMarkType.DayOfMonth:
      return d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
    case TickMarkType.Time:
      return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
    case TickMarkType.TimeWithSeconds:
      return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    default:
      return null;
  }
}

export function ChartDialog({ open, position, livePrice, bridge, onClose }: ChartDialogProps) {
  const [interval, setIntervalState] = useState<ChartInterval>('15m');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [themeTick, setThemeTick] = useState(0);
  const [tvError, setTvError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const lastCandleRef = useRef<CandlestickData<UTCTimestamp> | null>(null);
  const reqIdRef = useRef(0);
  const positionRef = useRef<PositionView | null>(position);
  positionRef.current = position;

  const market = position?.market ?? null;
  const symbol = position?.symbol ?? null;

  // Reset interval when closing so next open always starts on 15m.
  useEffect(() => {
    if (!open) {
      setIntervalState('15m');
      setTvError(null);
    }
  }, [open]);

  // Create and tear down the chart instance.
  useEffect(() => {
    if (!open || !market || !symbol) return;
    const container = containerRef.current;
    if (!container) return;

    const locale = language === 'en' ? 'en-US' : language;
    const theme = readChartTheme();

    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: theme.bg },
        textColor: theme.muted,
        attributionLogo: true,
      },
      grid: {
        vertLines: { color: theme.border },
        horzLines: { color: theme.border },
      },
      rightPriceScale: {
        borderColor: theme.border,
      },
      timeScale: {
        borderColor: theme.border,
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) => formatLocalTick(time, tickMarkType, locale),
      },
      localization: {
        locale,
        timeFormatter: (time: Time) => formatLocalTime(time, locale),
      },
      crosshair: {
        vertLine: { color: theme.borderStrong },
        horzLine: { color: theme.borderStrong },
      },
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: theme.success,
      downColor: theme.danger,
      borderUpColor: theme.success,
      borderDownColor: theme.danger,
      wickUpColor: theme.success,
      wickDownColor: theme.danger,
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const res = original();
        if (!res || !res.priceRange) return res;
        const pos = positionRef.current;
        if (!pos) return res;
        let { minValue, maxValue } = res.priceRange;
        const include = (p: number | null | undefined) => {
          if (typeof p === 'number' && Number.isFinite(p) && p > 0) {
            if (p < minValue) minValue = p;
            if (p > maxValue) maxValue = p;
          }
        };
        if (!pos.waitingEntry) include(pos.entryPrice);
        include(pos.orders?.stop);
        const tps = pos.orders?.takeProfits ?? [];
        if (tps.length > 0) {
          const ref = pos.orders?.currentPrice ?? pos.entryPrice;
          let nearest = tps[0].price;
          let bestDist = Math.abs(nearest - ref);
          for (let i = 1; i < tps.length; i++) {
            const d = Math.abs(tps[i].price - ref);
            if (d < bestDist) {
              bestDist = d;
              nearest = tps[i].price;
            }
          }
          include(nearest);
        }
        return { ...res, priceRange: { minValue, maxValue } };
      },
    });

    chartRef.current = chart;
    seriesRef.current = series;
    priceLinesRef.current = [];
    lastCandleRef.current = null;

    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const onThemeChange = () => {
      const next = readChartTheme();
      chart.applyOptions({
        layout: {
          background: { type: ColorType.Solid, color: next.bg },
          textColor: next.muted,
        },
        grid: {
          vertLines: { color: next.border },
          horzLines: { color: next.border },
        },
        rightPriceScale: { borderColor: next.border },
        timeScale: { borderColor: next.border },
        crosshair: {
          vertLine: { color: next.borderStrong },
          horzLine: { color: next.borderStrong },
        },
      });
      series.applyOptions({
        upColor: next.success,
        downColor: next.danger,
        borderUpColor: next.success,
        borderDownColor: next.danger,
        wickUpColor: next.success,
        wickDownColor: next.danger,
      });
      setThemeTick((n) => n + 1);
    };
    media?.addEventListener('change', onThemeChange);

    return () => {
      media?.removeEventListener('change', onThemeChange);
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      priceLinesRef.current = [];
      lastCandleRef.current = null;
    };
  }, [open, market, symbol]);

  // Load candles and refresh the last 2 candles every 5 seconds.
  useEffect(() => {
    if (!open || !market || !symbol || !seriesRef.current || !chartRef.current) return;

    const reqId = ++reqIdRef.current;
    let active = true;
    let pollInFlight = false;
    let pollTimer: number | undefined;

    setLoading(true);
    setError(null);
    setEmpty(false);
    lastCandleRef.current = null;

    const load = async () => {
      const res = await callBridge(bridge, 'getCandles', {
        market,
        symbol,
        interval,
        limit: CANDLE_LIMIT,
      });
      if (!active || reqId !== reqIdRef.current) return;

      if (!res.ok) {
        setError(res.error);
        setLoading(false);
        return;
      }

      const series = seriesRef.current;
      const chart = chartRef.current;
      if (!series || !chart) return;

      const bars = res.data.map(toBar);
      if (bars.length === 0) {
        series.setData([]);
        setEmpty(true);
        setLoading(false);
        return;
      }

      const refPrice =
        bars[bars.length - 1].close ||
        positionRef.current?.orders?.currentPrice ||
        positionRef.current?.entryPrice ||
        1;
      series.applyOptions({ priceFormat: priceFormatFor(refPrice) });
      series.setData(bars);
      lastCandleRef.current = { ...bars[bars.length - 1] };

      if (bars.length > 120) {
        chart.timeScale().setVisibleLogicalRange({ from: bars.length - 120, to: bars.length + 5 });
      } else {
        chart.timeScale().fitContent();
      }

      setLoading(false);

      pollTimer = window.setInterval(async () => {
        if (!active || reqId !== reqIdRef.current || document.hidden || pollInFlight) return;
        pollInFlight = true;
        try {
          const updateRes = await callBridge(bridge, 'getCandles', {
            market,
            symbol,
            interval,
            limit: 2,
          });
          if (!active || reqId !== reqIdRef.current || !updateRes.ok || !seriesRef.current) return;
          for (const c of updateRes.data) {
            const bar = toBar(c);
            const last = lastCandleRef.current;
            if (last && (bar.time as number) < (last.time as number)) continue;
            seriesRef.current.update(bar);
            lastCandleRef.current = bar;
          }
        } finally {
          pollInFlight = false;
        }
      }, UPDATE_POLL_MS);
    };

    void load();

    return () => {
      active = false;
      if (pollTimer !== undefined) window.clearInterval(pollTimer);
    };
  }, [open, bridge, market, symbol, interval, retryTick]);

  // Move the last candle's close with the live price.
  useEffect(() => {
    if (!open || livePrice === null || !Number.isFinite(livePrice)) return;
    const series = seriesRef.current;
    const last = lastCandleRef.current;
    if (!series || !last) return;
    const updated: CandlestickData<UTCTimestamp> = {
      ...last,
      close: livePrice,
      high: Math.max(last.high, livePrice),
      low: Math.min(last.low, livePrice),
    };
    lastCandleRef.current = updated;
    series.update(updated);
  }, [open, livePrice]);

  // Keep price lines in sync when position levels or theme change.
  const linesKey = position
    ? JSON.stringify({
        w: position.waitingEntry,
        e: position.entryPrice,
        s: position.orders?.stop ?? null,
        tp: position.orders?.takeProfits ?? [],
        tr: position.orders?.trailing ?? null,
        lc: position.orders?.limitCloses ?? [],
        en: position.orders?.entries ?? [],
        liq: position.futures?.liquidationPrice ?? null,
      })
    : '';

  useEffect(() => {
    const pos = positionRef.current;
    if (!open || !pos || !seriesRef.current) return;
    const series = seriesRef.current;
    const tc = text.dashboard.chart;
    const theme = readChartTheme();

    for (const line of priceLinesRef.current) {
      series.removePriceLine(line);
    }
    const nextLines: IPriceLine[] = [];

    const addLine = (price: number, color: string, lineStyle: LineStyle, title: string, lineWidth: 1 | 2 = 1) => {
      if (!Number.isFinite(price) || price <= 0) return;
      nextLines.push(
        series.createPriceLine({
          price,
          color,
          lineWidth,
          lineStyle,
          axisLabelVisible: true,
          title,
        }),
      );
    };

    if (!pos.waitingEntry && pos.entryPrice > 0) {
      addLine(pos.entryPrice, theme.text, LineStyle.Solid, tc.lineEntry);
    }

    const orders = pos.orders;
    if (orders) {
      if (orders.stop !== null) {
        addLine(orders.stop, theme.danger, LineStyle.Solid, tc.lineStop, 2);
      }
      orders.takeProfits.forEach((tp, idx) => {
        addLine(tp.price, theme.success, LineStyle.Dashed, tc.lineTp(idx + 1, formatPct(tp.share)));
      });
      if (orders.trailing?.activatePrice !== null && orders.trailing?.activatePrice !== undefined) {
        addLine(
          orders.trailing.activatePrice,
          theme.primary,
          LineStyle.Dashed,
          tc.lineTrailing(formatPct(orders.trailing.callbackPct)),
        );
      }
      orders.limitCloses.forEach((lc) => {
        addLine(lc.price, theme.success, LineStyle.Dotted, tc.lineLimitClose(formatQty(lc.quantity)));
      });
      orders.entries.forEach((entry) => {
        addLine(entry.price, theme.primary, LineStyle.Dashed, tc.lineEntryOrder(formatQty(entry.quantity)));
      });
    }

    if (pos.futures?.liquidationPrice !== null && pos.futures?.liquidationPrice !== undefined) {
      addLine(pos.futures.liquidationPrice, theme.warning, LineStyle.Dotted, tc.lineLiquidation);
    }

    priceLinesRef.current = nextLines;
  }, [open, market, symbol, linesKey, themeTick]);

  if (!open || !position) return null;

  const t = text.dashboard;
  const tc = t.chart;
  const displayPrice = livePrice ?? position.orders?.currentPrice ?? null;
  const totalPnl = position.realizedPnl + (position.unrealizedPnl ?? 0);
  const pnlClass = totalPnl > 0 ? 'pnl-positive' : totalPnl < 0 ? 'pnl-negative' : '';
  const roePct =
    position.futures !== null && position.futures.margin > 0 && position.unrealizedPnl !== null
      ? (position.unrealizedPnl / position.futures.margin) * 100
      : null;

  async function handleOpenTradingView() {
    if (!position) return;
    setTvError(null);
    const res = await callBridge(bridge, 'openChart', {
      market: position.market,
      symbol: position.symbol,
    });
    if (!res.ok) setTvError(res.error);
  }

  return (
    <Dialog open={open} title={tc.title(position.symbol)} onClose={onClose}>
      <div className="chart-dialog">
        <div className="chart-toolbar">
          <div className="chart-meta">
            <span className="badge badge-neutral">
              {position.market === 'SPOT' ? t.spotLabel : t.futuresLabel}
            </span>
            <span className="badge badge-neutral">
              {position.side === 'SHORT' ? t.sideShort : t.sideLong}
            </span>
            <span className="chart-meta-pair">
              <span className="text-muted">{tc.priceLabel}:</span>
              <strong>{displayPrice !== null ? formatPrice(displayPrice) : '—'}</strong>
            </span>
            <span className="chart-meta-pair">
              <span className="text-muted">{tc.pnlLabel}:</span>
              <span className={pnlClass}>
                {position.unrealizedPnl !== null ? formatSignedUsdt(totalPnl) : '—'}
              </span>
              {roePct !== null && (
                <span className={`futures-roe ${roePct > 0 ? 'pnl-positive' : roePct < 0 ? 'pnl-negative' : 'text-muted'}`}>
                  ({t.live.roe(formatSignedPct(roePct))})
                </span>
              )}
            </span>
          </div>

          <div className="chart-actions">
            <div className="segmented" role="group" aria-label={tc.intervalsLabel}>
              {CHART_INTERVALS.map((iv) => (
                <button
                  key={iv}
                  type="button"
                  className="segmented-btn"
                  aria-pressed={interval === iv}
                  onClick={() => setIntervalState(iv)}
                >
                  {iv}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void handleOpenTradingView()}>
              {tc.openTradingView}
            </button>
          </div>
        </div>

        {tvError && (
          <div className="inline-error" role="alert" style={{ marginTop: 0 }}>
            {tvError}
          </div>
        )}

        <div className="chart-canvas-wrap">
          <div ref={containerRef} className="chart-canvas" />
          {loading && (
            <div className="chart-overlay">
              <span className="text-muted">{text.common.loading}</span>
            </div>
          )}
          {!loading && error && (
            <div className="chart-overlay" role="alert">
              <span className="inline-error" style={{ marginTop: 0 }}>
                {error}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setRetryTick((n) => n + 1)}
              >
                {text.common.retry}
              </button>
            </div>
          )}
          {!loading && !error && empty && (
            <div className="chart-overlay">
              <span className="text-muted">{tc.noCandles}</span>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
