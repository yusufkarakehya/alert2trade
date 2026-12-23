import { binanceErr, type FakeBinanceHandler } from './fakeBinance.js';

const SYMBOL = 'SOLUSDT';
const FEE = 0.0004;
const EPS = 1e-9;

export interface FuturesPosition {
  positionAmt: number;
  entryPrice: number;
}

const isTrue = (v: unknown): boolean => v === true || v === 'true';

const round8 = (n: number): number => {
  const r = Number(n.toFixed(8));
  return Math.abs(r) <= EPS ? 0 : r;
};

/** Small in-memory SOLUSDT USDT-M futures exchange with one-way/hedge modes, regular and algo orders, P/L and fees. */
export function createFuturesExchange(opts?: { price?: number; dual?: boolean }) {
  let seq = 1000;
  let lastTime = 0;
  const now = (): number => (lastTime = Math.max(Date.now(), lastTime + 1));

  const price = opts?.price ?? 100;
  const dual = opts?.dual ?? true;
  const orders: any[] = [];
  const algos: any[] = [];
  const trades: any[] = [];
  const positions: Record<string, FuturesPosition> = dual
    ? { LONG: { positionAmt: 0, entryPrice: 0 }, SHORT: { positionAmt: 0, entryPrice: 0 } }
    : { BOTH: { positionAmt: 0, entryPrice: 0 } };

  const ex = {
    price,
    dual,
    orders,
    algos,
    trades,
    positions,
    leverage: 20,
    marginType: 'CROSSED' as 'CROSSED' | 'ISOLATED',
  };

  const isLive = (o: any): boolean => o.status === 'NEW' || o.status === 'PARTIALLY_FILLED';
  const isLiveAlgo = (a: any): boolean => a.algoStatus === 'NEW';

  /** Returns the position for the requested side (defaults to BOTH in one-way mode). */
  function pos(side?: string): FuturesPosition {
    const key = (side ?? (ex.dual ? 'LONG' : 'BOTH')).toUpperCase();
    return positions[key];
  }

  /** Account mode, reduceOnly and hedge close quantity checks. */
  function validateOrder(p: any, algo = false): { ps: string; side: string; reduceOnly: boolean; closePosition: boolean } {
    const ps = String(p.positionSide ?? 'BOTH').toUpperCase();
    const side = String(p.side).toUpperCase();
    if (!ex.dual && ps !== 'BOTH') {
      throw binanceErr(-4061, "Order's position side does not match user's setting.");
    }
    if (ex.dual && ps !== 'LONG' && ps !== 'SHORT') {
      throw binanceErr(-4061, "Order's position side does not match user's setting.");
    }
    if (p.reduceOnly !== undefined && p.reduceOnly !== null && p.reduceOnly !== '' && (ps === 'LONG' || ps === 'SHORT')) {
      throw binanceErr(-1106, 'Parameter reduceonly sent when not required.');
    }

    const reduceOnly = isTrue(p.reduceOnly);
    const closePosition = isTrue(p.closePosition);
    const cur = positions[ps].positionAmt;
    const qty = p.quantity !== undefined ? Number(p.quantity) : 0;

    if (reduceOnly) {
      const wouldIncrease = Math.abs(cur) <= EPS || (side === 'BUY' ? cur > 0 : cur < 0);
      if (wouldIncrease || (!algo && !closePosition && qty > Math.abs(cur) + EPS)) {
        throw binanceErr(-2022, 'ReduceOnly Order is rejected.');
      }
    }

    if (ex.dual) {
      const isHedgeClose = (ps === 'LONG' && side === 'SELL') || (ps === 'SHORT' && side === 'BUY');
      if (isHedgeClose && !algo && !closePosition && qty > Math.abs(cur) + EPS) {
        throw binanceErr(-2022, 'ReduceOnly Order is rejected.');
      }
    }

    return { ps, side, reduceOnly, closePosition };
  }

  function addOrder(p: any, extra: Record<string, unknown> = {}): any {
    const ts = now();
    const type = String(p.type).toUpperCase();
    const o: any = {
      orderId: ++seq,
      symbol: String(p.symbol ?? SYMBOL).toUpperCase(),
      status: 'NEW',
      clientOrderId: p.newClientOrderId ?? 'web_x',
      price: p.price !== undefined ? String(p.price) : '0',
      avgPrice: '0',
      origQty: String(p.quantity),
      executedQty: '0',
      cumQuote: '0',
      timeInForce: p.timeInForce ?? 'GTC',
      type,
      origType: type,
      reduceOnly: isTrue(p.reduceOnly),
      closePosition: isTrue(p.closePosition),
      side: String(p.side).toUpperCase(),
      positionSide: String(p.positionSide ?? 'BOTH').toUpperCase(),
      stopPrice: p.stopPrice !== undefined ? String(p.stopPrice) : '0',
      workingType: p.workingType ?? 'CONTRACT_PRICE',
      time: ts,
      updateTime: ts,
      ...extra,
    };
    orders.push(o);
    return o;
  }

  function findOrder(p: any): any {
    if (p.orderId !== undefined) return orders.find((o) => o.orderId === Number(p.orderId));
    if (p.origClientOrderId !== undefined) return orders.find((o) => o.clientOrderId === String(p.origClientOrderId));
    return undefined;
  }

  function findAlgo(p: any): any {
    if (p.algoId !== undefined) return algos.find((a) => a.algoId === Number(p.algoId));
    if (p.clientAlgoId !== undefined) return algos.find((a) => a.clientAlgoId === String(p.clientAlgoId));
    return undefined;
  }

  /** Fills an order partially or fully and returns ORDER_TRADE_UPDATE and ACCOUNT_UPDATE messages. */
  function fill(order: any, qty?: number, px?: number) {
    const o = orders.find((x) => x.orderId === order?.orderId) ?? order;
    const fillQty = qty ?? Number(o.origQty) - Number(o.executedQty);
    const fillPx = px ?? (Number(o.price) || ex.price);
    const ts = now();
    const executed = round8(Number(o.executedQty) + fillQty);
    const cumQuote = round8(Number(o.cumQuote) + fillQty * fillPx);
    const avgPrice = executed > 0 ? round8(cumQuote / executed) : 0;
    o.executedQty = String(executed);
    o.cumQuote = String(cumQuote);
    o.avgPrice = String(avgPrice);
    o.status = executed >= Number(o.origQty) - EPS ? 'FILLED' : 'PARTIALLY_FILLED';
    o.updateTime = ts;

    // Calculate position quantity, weighted entry price and realized P/L
    const p = positions[o.positionSide];
    const prevAmt = p.positionAmt;
    const prevEntry = p.entryPrice;
    const delta = o.side === 'BUY' ? fillQty : -fillQty;
    let realizedPnl = 0;

    if (Math.abs(prevAmt) <= EPS || prevAmt * delta > 0) {
      const nextAmt = round8(prevAmt + delta);
      p.entryPrice = Math.abs(nextAmt) > EPS ? round8((Math.abs(prevAmt) * prevEntry + fillQty * fillPx) / Math.abs(nextAmt)) : 0;
      p.positionAmt = nextAmt;
    } else {
      const closeQty = Math.min(Math.abs(prevAmt), fillQty);
      realizedPnl = round8((prevAmt > 0 ? 1 : -1) * (fillPx - prevEntry) * closeQty);
      const nextAmt = round8(prevAmt + delta);
      p.positionAmt = nextAmt;
      if (nextAmt === 0) {
        p.entryPrice = 0;
      } else if (nextAmt * prevAmt < 0) {
        p.entryPrice = round8(fillPx);
      }
    }

    const commission = round8(fillQty * fillPx * FEE);
    const trade = {
      id: ++seq,
      orderId: o.orderId,
      symbol: o.symbol,
      side: o.side,
      positionSide: o.positionSide,
      price: String(fillPx),
      qty: String(fillQty),
      realizedPnl: String(realizedPnl),
      commission: String(commission),
      commissionAsset: 'USDT',
      time: ts,
    };
    trades.push(trade);

    // At zero position size the exchange drops closing limits and closePosition stops. Quantity-based stops REMAIN.
    if (p.positionAmt === 0) {
      for (const x of orders) {
        const exits = x.reduceOnly || (x.positionSide === 'LONG' ? x.side === 'SELL' : x.positionSide === 'SHORT' && x.side === 'BUY');
        if (x !== o && isLive(x) && x.positionSide === o.positionSide && exits) x.status = 'EXPIRED';
      }
      for (const a of algos) {
        if (isLiveAlgo(a) && a.closePosition && a.positionSide === o.positionSide) {
          a.algoStatus = 'EXPIRED';
          a.updateTime = ts;
        }
      }
    }

    if (o !== order && order) Object.assign(order, o);

    const orderEvent: Record<string, unknown> = {
      e: 'ORDER_TRADE_UPDATE',
      E: ts,
      T: ts,
      o: {
        s: o.symbol,
        c: o.clientOrderId,
        S: o.side,
        o: o.type,
        ot: o.origType ?? o.type,
        f: o.timeInForce,
        q: o.origQty,
        p: o.price,
        ap: o.avgPrice,
        sp: o.stopPrice,
        x: 'TRADE',
        X: o.status,
        i: o.orderId,
        l: String(fillQty),
        z: o.executedQty,
        L: String(fillPx),
        n: String(commission),
        N: 'USDT',
        T: ts,
        t: trade.id,
        R: Boolean(o.reduceOnly),
        cp: Boolean(o.closePosition),
        ps: o.positionSide,
        rp: String(realizedPnl),
        wt: o.workingType,
        ...(o.strategyType ? { st: o.strategyType } : {}),
        ...(o.strategyId !== undefined ? { si: o.strategyId } : {}),
      },
    };

    const accountEvent = {
      e: 'ACCOUNT_UPDATE',
      E: ts,
      T: ts,
      a: {
        m: 'ORDER',
        B: [],
        P: [
          {
            s: o.symbol,
            pa: String(p.positionAmt),
            ep: String(p.entryPrice),
            cr: String(realizedPnl),
            up: '0',
            mt: ex.marginType === 'ISOLATED' ? 'isolated' : 'cross',
            iw: '0',
            ps: o.positionSide,
          },
        ],
      },
    };

    return { order: orderEvent, account: accountEvent };
  }

  /** Converts an untriggered algo order into a MARKET order filled at triggerPrice. */
  function trigger(algo: any) {
    const a = algos.find((x) => x.algoId === algo?.algoId) ?? algo;
    if (!a || !isLiveAlgo(a)) {
      throw binanceErr(-2011, 'Unknown order sent.');
    }
    const p = positions[a.positionSide];
    // Observed on demo: the exchange trims oversized stops to the available position quantity.
    const qty = a.closePosition ? Math.abs(p.positionAmt) : Math.min(Number(a.quantity), Math.abs(p.positionAmt));
    if (qty <= EPS) {
      throw binanceErr(-2022, 'ReduceOnly Order is rejected.');
    }
    const px = Number(a.triggerPrice) || ex.price;
    const o = addOrder(
      {
        symbol: a.symbol,
        side: a.side,
        type: 'MARKET',
        quantity: qty,
        positionSide: a.positionSide,
        reduceOnly: a.reduceOnly,
        closePosition: a.closePosition,
        stopPrice: a.triggerPrice,
        workingType: a.workingType,
        newClientOrderId: a.clientAlgoId,
      },
      {
        origType: a.orderType,
        strategyType: 'ALGO_CONDITION',
        strategyId: a.algoId,
      },
    );
    a.algoStatus = 'FINISHED';
    a.actualOrderId = String(o.orderId);
    a.updateTime = o.updateTime;
    if (a !== algo && algo) Object.assign(algo, a);
    return fill(o, qty, px);
  }

  const routes: Record<string, FakeBinanceHandler> = {
    'GET /fapi/v1/ticker/price': () => ({ symbol: SYMBOL, price: String(ex.price), time: now() }),

    'GET /fapi/v1/exchangeInfo': () => ({
      symbols: [
        {
          symbol: SYMBOL,
          status: 'TRADING',
          pricePrecision: 2,
          quantityPrecision: 2,
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        },
      ],
    }),

    'GET /fapi/v1/positionSide/dual': () => ({ dualSidePosition: ex.dual }),

    'POST /fapi/v1/leverage': (p) => {
      ex.leverage = Number(p.leverage);
      return {
        leverage: ex.leverage,
        maxNotionalValue: '1000000',
        symbol: String(p.symbol ?? SYMBOL).toUpperCase(),
      };
    },

    'POST /fapi/v1/marginType': (p) => {
      const next = String(p.marginType).toUpperCase();
      if (next === ex.marginType) {
        throw binanceErr(-4046, 'No need to change margin type.');
      }
      ex.marginType = next as 'CROSSED' | 'ISOLATED';
      return { code: 200, msg: 'success' };
    },

    'GET /fapi/v2/positionRisk': (p) => {
      if (p.symbol && String(p.symbol).toUpperCase() !== SYMBOL) return [];
      const ts = now();
      return Object.entries(positions).map(([side, posObj]) => {
        const upnl = posObj.positionAmt ? round8((ex.price - posObj.entryPrice) * posObj.positionAmt) : 0;
        const bep = posObj.positionAmt
          ? round8(posObj.entryPrice * (1 + (posObj.positionAmt > 0 ? FEE : -FEE)))
          : 0;
        return {
          symbol: SYMBOL,
          positionSide: side,
          positionAmt: String(posObj.positionAmt),
          entryPrice: String(posObj.entryPrice),
          breakEvenPrice: String(bep),
          markPrice: String(ex.price),
          unRealizedProfit: String(upnl),
          liquidationPrice: '0',
          leverage: String(ex.leverage),
          marginType: ex.marginType === 'ISOLATED' ? 'isolated' : 'cross',
          isolatedMargin: '0',
          isolatedWallet: '0',
          notional: String(round8(posObj.positionAmt * ex.price)),
          updateTime: ts,
        };
      });
    },

    'POST /fapi/v1/order': (p) => {
      const { ps, side, reduceOnly, closePosition } = validateOrder(p);
      const o = addOrder({ ...p, positionSide: ps, side, reduceOnly, closePosition });
      const accepted = { ...o };
      // Observed on demo: when exit limits exceed position size in total, the exchange drops the farthest one.
      const exit = (x: any) => x.reduceOnly || (x.positionSide === 'LONG' ? x.side === 'SELL' : x.positionSide === 'SHORT' && x.side === 'BUY');
      if (exit(o) && o.type !== 'MARKET') {
        const same = () => orders.filter((x) => isLive(x) && exit(x) && x.positionSide === o.positionSide);
        const sum = () => same().reduce((s, x) => s + Number(x.origQty) - Number(x.executedQty), 0);
        while (sum() > Math.abs(positions[ps].positionAmt) + EPS && same().length > 1) {
          same().sort((a, b) => (side === 'SELL' ? 1 : -1) * (Number(b.price) - Number(a.price)))[0].status = 'EXPIRED';
        }
      }
      if (o.type !== 'MARKET') return accepted;
      fill(o);
      // The default ACK omits fills. Only requesting RESULT gives the definitive outcome.
      return p.newOrderRespType === 'RESULT' ? { ...o } : accepted;
    },

    'GET /fapi/v1/order': (p) => {
      const o = findOrder(p);
      if (!o) throw binanceErr(-2013, 'Order does not exist.');
      return { ...o };
    },

    'DELETE /fapi/v1/order': (p) => {
      const o = findOrder(p);
      if (!o || !isLive(o)) throw binanceErr(-2011, 'Unknown order sent.');
      o.status = 'CANCELED';
      o.updateTime = now();
      return { ...o };
    },

    'DELETE /fapi/v1/batchOrders': (p) => {
      const raw = typeof p.orderIdList === 'string' ? JSON.parse(p.orderIdList) : p.orderIdList;
      const ids: unknown[] = Array.isArray(raw) ? raw : [];
      return ids.map((id) => {
        const o = orders.find((x) => x.orderId === Number(id));
        if (!o || !isLive(o)) return { code: -2011, msg: 'Unknown order sent.' };
        o.status = 'CANCELED';
        o.updateTime = now();
        return { ...o };
      });
    },

    'DELETE /fapi/v1/allOpenOrders': (p) => {
      const sym = p.symbol ? String(p.symbol).toUpperCase() : undefined;
      const ts = now();
      for (const o of orders) {
        if (isLive(o) && (!sym || o.symbol === sym)) {
          o.status = 'CANCELED';
          o.updateTime = ts;
        }
      }
      return { code: 200, msg: 'The operation of cancel all open order is done.' };
    },

    'GET /fapi/v1/openOrders': (p) => {
      const sym = p.symbol ? String(p.symbol).toUpperCase() : undefined;
      return orders.filter((o) => isLive(o) && (!sym || o.symbol === sym)).map((o) => ({ ...o }));
    },

    'GET /fapi/v1/allOrders': (p) => {
      const sym = p.symbol ? String(p.symbol).toUpperCase() : undefined;
      const res = orders
        .filter(
          (o) =>
            (!sym || o.symbol === sym) &&
            (p.orderId === undefined || o.orderId >= Number(p.orderId)) &&
            (p.startTime === undefined || o.time >= Number(p.startTime)) &&
            (p.endTime === undefined || o.time <= Number(p.endTime)),
        )
        .map((o) => ({ ...o }));
      return p.limit !== undefined ? res.slice(0, Number(p.limit)) : res;
    },

    'GET /fapi/v1/userTrades': (p) => {
      const sym = p.symbol ? String(p.symbol).toUpperCase() : undefined;
      const res = trades
        .filter(
          (t) =>
            (!sym || t.symbol === sym) &&
            (p.orderId === undefined || t.orderId === Number(p.orderId)) &&
            (p.startTime === undefined || t.time >= Number(p.startTime)) &&
            (p.endTime === undefined || t.time <= Number(p.endTime)),
        )
        .map((t) => ({ ...t }));
      return p.limit !== undefined ? res.slice(0, Number(p.limit)) : res;
    },

    'POST /fapi/v1/algoOrder': (p) => {
      const { ps, side, reduceOnly, closePosition } = validateOrder(p, true);
      const orderType = String(p.type ?? p.orderType ?? 'STOP_MARKET').toUpperCase();
      const triggerPx = p.triggerPrice !== undefined ? Number(p.triggerPrice) : undefined;

      // Check for trigger/activation prices already crossed (-2021)
      if ((orderType === 'STOP_MARKET' || orderType === 'STOP') && triggerPx !== undefined) {
        if ((side === 'SELL' && triggerPx >= ex.price) || (side === 'BUY' && triggerPx <= ex.price)) {
          throw binanceErr(-2021, 'Order would immediately trigger.');
        }
      } else if ((orderType === 'TAKE_PROFIT_MARKET' || orderType === 'TAKE_PROFIT') && triggerPx !== undefined) {
        if ((side === 'SELL' && triggerPx <= ex.price) || (side === 'BUY' && triggerPx >= ex.price)) {
          throw binanceErr(-2021, 'Order would immediately trigger.');
        }
      } else if (orderType === 'TRAILING_STOP_MARKET' && p.activatePrice !== undefined) {
        const actPx = Number(p.activatePrice);
        if ((side === 'SELL' && actPx <= ex.price) || (side === 'BUY' && actPx >= ex.price)) {
          throw binanceErr(-2021, 'Order would immediately trigger.');
        }
      }

      const ts = now();
      const qtyStr = p.quantity !== undefined ? String(p.quantity) : '0';
      const a: any = {
        algoId: ++seq,
        clientAlgoId: p.clientAlgoId ?? 'web_x',
        algoType: String(p.algoType ?? 'CONDITIONAL').toUpperCase(),
        orderType,
        symbol: String(p.symbol ?? SYMBOL).toUpperCase(),
        side,
        positionSide: ps,
        timeInForce: p.timeInForce ?? 'GTC',
        quantity: qtyStr,
        origQty: qtyStr,
        price: p.price !== undefined ? String(p.price) : '0',
        triggerPrice: p.triggerPrice !== undefined ? String(p.triggerPrice) : '0',
        workingType: p.workingType ?? 'CONTRACT_PRICE',
        reduceOnly,
        closePosition,
        algoStatus: 'NEW',
        createTime: ts,
        updateTime: ts,
        ...(p.activatePrice !== undefined ? { activatePrice: String(p.activatePrice) } : {}),
        ...(p.callbackRate !== undefined ? { callbackRate: String(p.callbackRate) } : {}),
      };
      algos.push(a);
      return { ...a };
    },

    'GET /fapi/v1/algoOrder': (p) => {
      const a = findAlgo(p);
      if (!a) throw binanceErr(-2013, 'Order does not exist.');
      return { ...a };
    },

    'DELETE /fapi/v1/algoOrder': (p) => {
      const a = findAlgo(p);
      if (!a || !isLiveAlgo(a)) throw binanceErr(-2011, 'Unknown order sent.');
      a.algoStatus = 'CANCELED';
      a.updateTime = now();
      return { ...a };
    },

    'GET /fapi/v1/openAlgoOrders': (p) => {
      const sym = p.symbol ? String(p.symbol).toUpperCase() : undefined;
      return algos.filter((a) => isLiveAlgo(a) && (!sym || a.symbol === sym)).map((a) => ({ ...a }));
    },

    'DELETE /fapi/v1/algoOpenOrders': (p) => {
      const sym = p.symbol ? String(p.symbol).toUpperCase() : undefined;
      const ts = now();
      for (const a of algos) {
        if (isLiveAlgo(a) && (!sym || a.symbol === sym)) {
          a.algoStatus = 'CANCELED';
          a.updateTime = ts;
        }
      }
      return { code: 200, msg: 'The operation of cancel all open algo order is done.' };
    },
  };

  return Object.assign(ex, {
    routes,
    fill,
    trigger,
    live: () => orders.filter(isLive),
    liveAlgos: () => algos.filter(isLiveAlgo),
    pos,
  });
}
