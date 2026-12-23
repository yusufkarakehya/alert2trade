import { binanceErr, type FakeBinanceHandler } from './fakeBinance.js';

const FEE = 0.001;

/** Small in-memory SOLUSDT spot exchange with orders, OCO, balance locks and coin/USDT fees. */
export function createSpotExchange(price = 100) {
  let seq = 1000;
  const orders: any[] = [];
  const trades: any[] = [];
  const wallet = { free: 0 };
  const ex = { price, orders, trades, wallet };
  const live = (o: any) => o.status === 'NEW' || o.status === 'PARTIALLY_FILLED';

  /** Quantity locked by open sales. Count both OCO legs together once. */
  function locked(): number {
    const lists = new Set<number>();
    let sum = 0;
    for (const o of orders) {
      if (o.side !== 'SELL' || !live(o)) continue;
      if (o.orderListId >= 0) {
        if (lists.has(o.orderListId)) continue;
        lists.add(o.orderListId);
      }
      sum += Number(o.origQty) - Number(o.executedQty);
    }
    return sum;
  }

  function add(p: any, extra: any): any {
    const o = {
      orderId: ++seq,
      orderListId: -1,
      clientOrderId: p.newClientOrderId ?? 'web_x',
      symbol: p.symbol,
      side: p.side,
      type: p.type,
      price: p.price ?? '0',
      stopPrice: p.stopPrice,
      origQty: String(p.quantity),
      executedQty: '0',
      cummulativeQuoteQty: '0',
      status: 'NEW',
      time: Date.now(),
      updateTime: seq,
      ...extra,
    };
    orders.push(o);
    return o;
  }

  /** Fill order and return the executionReport the stream would send. */
  function fill(o: any, qty = Number(o.origQty) - Number(o.executedQty), px = Number(o.price) || ex.price): any {
    const executed = Number((Number(o.executedQty) + qty).toFixed(8));
    const buy = o.side === 'BUY';
    const commission = (buy ? qty : qty * px) * FEE;
    const commissionAsset = buy ? 'SOL' : 'USDT';
    o.executedQty = String(executed);
    o.cummulativeQuoteQty = String(Number(o.cummulativeQuoteQty) + qty * px);
    o.status = executed >= Number(o.origQty) - 1e-9 ? 'FILLED' : 'PARTIALLY_FILLED';
    o.updateTime = ++seq;
    wallet.free += buy ? qty - commission : -qty;
    trades.push({
      orderId: o.orderId,
      price: String(px),
      qty: String(qty),
      commission: String(commission),
      commissionAsset,
    });
    for (const other of orders) {
      if (o.orderListId >= 0 && other !== o && other.orderListId === o.orderListId) other.status = 'EXPIRED';
    }
    return {
      e: 'executionReport',
      s: o.symbol,
      S: o.side,
      o: o.type,
      x: 'TRADE',
      X: o.status,
      i: o.orderId,
      c: o.clientOrderId,
      C: '',
      l: String(qty),
      L: String(px),
      z: o.executedQty,
      Z: o.cummulativeQuoteQty,
      n: String(commission),
      N: commissionAsset,
    };
  }

  function need(qty: number): void {
    if (qty > wallet.free - locked() + 1e-9) throw binanceErr(-2010, 'Account has insufficient balance');
  }

  const routes: Record<string, FakeBinanceHandler> = {
    'GET /api/v3/ticker/price': () => ({ price: String(ex.price) }),
    'GET /api/v3/exchangeInfo': () => ({
      symbols: [
        {
          symbol: 'SOLUSDT',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'NOTIONAL', minNotional: '5' },
          ],
        },
      ],
    }),
    'GET /api/v3/account': () => ({
      balances: [{ asset: 'SOL', free: String(wallet.free - locked()), locked: String(locked()) }],
    }),
    'GET /api/v3/openOrders': () => orders.filter(live).map((o) => ({ ...o })),
    'GET /api/v3/allOrders': (p) =>
      orders.filter((o) => !p.orderId || o.orderId >= p.orderId).map((o) => ({ ...o })),
    'GET /api/v3/myTrades': (p) => trades.filter((t) => t.orderId === Number(p.orderId)),
    'GET /api/v3/order': (p) => ({ ...orders.find((o) => o.orderId === p.orderId) }),
    'DELETE /api/v3/order': (p) => {
      const o = orders.find((x) => x.orderId === p.orderId);
      if (!o || !live(o)) throw binanceErr(-2011, 'Unknown order sent.');
      for (const x of orders) {
        if (x === o || (o.orderListId >= 0 && x.orderListId === o.orderListId)) x.status = 'CANCELED';
      }
      return o.orderListId >= 0
        ? { orderReports: orders.filter((x) => x.orderListId === o.orderListId).map((x) => ({ ...x })) }
        : { ...o };
    },
    'POST /api/v3/order': (p) => {
      if (p.side === 'SELL') need(Number(p.quantity));
      if (p.type === 'STOP_LOSS_LIMIT' && Number(p.stopPrice) >= ex.price) {
        throw binanceErr(-2010, 'Stop price would trigger immediately.');
      }
      const o = add(p, {});
      if (p.type !== 'MARKET') return { ...o };
      fill(o);
      return { ...o, fills: trades.filter((t) => t.orderId === o.orderId) };
    },
    'POST /api/v3/order/oco': (p) => {
      need(Number(p.quantity));
      if (Number(p.price) <= ex.price || Number(p.stopPrice) >= ex.price) {
        throw binanceErr(-2010, 'The relationship of the prices for the orders is not correct.');
      }
      const orderListId = ++seq;
      add(
        { ...p, newClientOrderId: p.stopClientOrderId, type: 'STOP_LOSS_LIMIT', price: p.stopLimitPrice },
        { orderListId },
      );
      add({ ...p, newClientOrderId: p.limitClientOrderId, type: 'LIMIT_MAKER', stopPrice: undefined }, { orderListId });
      return { orderListId, orderReports: orders.filter((x) => x.orderListId === orderListId).map((x) => ({ ...x })) };
    },
  };

  return Object.assign(ex, { routes, fill, live: () => orders.filter(live) });
}
