import { useEffect, useState } from 'react';
import type { Bridge, PositionView } from '../shared/api.js';
import { callBridge } from './bridge.js';

const POLL_MS = 2_000;

export function withLivePrice(p: PositionView, prices: Record<string, number>): PositionView {
  if (p.waitingEntry || p.orders === null) return p;
  const price = prices[`${p.market}:${p.symbol}`];
  if (price === undefined || !Number.isFinite(price)) return p;
  const dir = p.side === 'LONG' ? 1 : -1;
  const unrealizedPnl = (price - p.entryPrice) * p.orders.remaining * dir;
  return {
    ...p,
    unrealizedPnl,
    orders: {
      ...p.orders,
      currentPrice: price,
    },
  };
}

export function useLivePrices(bridge: Bridge, active: boolean): Record<string, number> {
  const [prices, setPrices] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!active) {
      setPrices((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }

    let mounted = true;
    let inFlight = false;
    let timer: number | undefined;

    const poll = async () => {
      if (!mounted || document.hidden || inFlight) return;
      inFlight = true;
      try {
        const res = await callBridge(bridge, 'getPrices');
        if (mounted && res.ok) {
          setPrices(res.data);
        }
      } finally {
        inFlight = false;
      }
    };

    const start = () => {
      if (timer !== undefined) window.clearInterval(timer);
      if (document.hidden) return;
      timer = window.setInterval(() => void poll(), POLL_MS);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
      } else {
        start();
      }
    };

    start();
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      mounted = false;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [bridge, active]);

  return prices;
}
