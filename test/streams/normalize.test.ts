import { describe, expect, it } from 'vitest';
import { DEFAULT_BNB_PRICE } from '../../src/core/streams/bnb.js';
import {
  isExitOrder,
  isManualOrder,
  normalizeEvent,
  normalizeEvents,
  type NormalizeContext,
} from '../../src/core/streams/normalize.js';

function makeFuturesOrderUpdate(orderOverrides: Record<string, unknown> = {}) {
  return {
    e: 'ORDER_TRADE_UPDATE',
    E: 1700000000100,
    T: 1700000000090,
    o: {
      s: 'BTCUSDT',
      c: 'alert2trade_bot_1',
      S: 'BUY',
      o: 'MARKET',
      ot: 'MARKET',
      f: 'GTC',
      q: '0.100',
      p: '0',
      ap: '50000.00',
      sp: '0',
      x: 'TRADE',
      X: 'FILLED',
      i: 100001,
      l: '0.100',
      z: '0.100',
      L: '50000.00',
      N: 'USDT',
      n: '2.00',
      T: 1700000000090,
      t: 555001,
      R: false,
      cp: false,
      ps: 'LONG',
      rp: '0',
      ...orderOverrides,
    },
  };
}

function makeSpotExecutionReport(overrides: Record<string, unknown> = {}) {
  return {
    e: 'executionReport',
    E: 1700000000200,
    s: 'SOLUSDT',
    c: 'alert2trade_spot_1',
    S: 'BUY',
    o: 'LIMIT',
    f: 'GTC',
    q: '10.00',
    p: '100.00',
    P: '0.00',
    F: '0.00',
    g: -1,
    x: 'TRADE',
    X: 'FILLED',
    r: 'NONE',
    i: 200001,
    l: '10.00',
    z: '10.00',
    L: '100.00',
    n: '0.50',
    N: 'USDT',
    T: 1700000000190,
    t: 666001,
    ...overrides,
  };
}

const futuresCtx: NormalizeContext = {
  accountId: 42,
  market: 'FUTURES',
  ignoreManual: true,
  bnbPrice: 600,
};

const spotCtx: NormalizeContext = {
  accountId: 42,
  market: 'SPOT',
  ignoreManual: true,
  bnbPrice: 600,
};

describe('normalizeEvent', () => {
  it('futures ORDER_TRADE_UPDATE entry fill -> ENTRY_FILLED', () => {
    const raw = makeFuturesOrderUpdate({
      S: 'BUY',
      ps: 'LONG',
      ot: 'MARKET',
      X: 'FILLED',
      x: 'TRADE',
      ap: '50100.50',
      l: '0.200',
      z: '0.200',
      i: 123456,
      n: '4.00',
      N: 'USDT',
      rp: '0',
    });

    const ev = normalizeEvent(raw, futuresCtx);
    expect(ev).not.toBeNull();
    expect(ev).toMatchObject({
      source: 'binance_stream',
      accountId: 42,
      market: 'FUTURES',
      action: 'ENTRY_FILLED',
      symbol: 'BTCUSDT',
      side: 'BUY',
      avgPrice: '50100.50',
      accumulatedQty: '0.200',
      lastFilledQty: '0.200',
      orderId: '123456',
      orderType: 'MARKET',
      positionSide: 'LONG',
      realizedPnl: '0',
      commission: '4',
      commissionAsset: 'USDT',
      commissionUsdt: '4',
      netPnl: '-4',
      isManual: false,
    });
    expect((ev!.rawOrder as any)._streamCalc).toEqual({
      realizedPnl: 0,
      commissionUsdt: 4,
      commissionRaw: 4,
      commissionAsset: 'USDT',
      isManual: false,
    });
  });

  it('futures TP fill -> TP_FILLED', () => {
    const raw = makeFuturesOrderUpdate({
      S: 'SELL',
      ps: 'LONG',
      o: 'LIMIT',
      ot: 'LIMIT',
      X: 'FILLED',
      x: 'TRADE',
      R: true,
      ap: '51500.00',
      l: '0.050',
      z: '0.050',
      i: 123457,
      rp: '75.00',
      n: '1.03',
      N: 'USDT',
    });

    const ev = normalizeEvent(raw, futuresCtx);
    expect(ev).not.toBeNull();
    expect(ev).toMatchObject({
      source: 'binance_stream',
      accountId: 42,
      market: 'FUTURES',
      action: 'TP_FILLED',
      symbol: 'BTCUSDT',
      side: 'SELL',
      orderType: 'LIMIT',
      positionSide: 'LONG',
      realizedPnl: '75',
      commissionUsdt: '1.03',
      netPnl: String(75 - 1.03),
      isManual: false,
    });
    expect((ev!.rawOrder as any)._streamCalc).toEqual({
      realizedPnl: 75,
      commissionUsdt: 1.03,
      commissionRaw: 1.03,
      commissionAsset: 'USDT',
      isManual: false,
    });
  });

  it('futures stop fill -> SL_FILLED (STOP_MARKET, ALGO_CONDITION, closePosition, TRAILING_STOP_MARKET)', () => {
    const stopMarket = makeFuturesOrderUpdate({
      S: 'SELL',
      ps: 'LONG',
      o: 'MARKET',
      ot: 'STOP_MARKET',
      X: 'FILLED',
      x: 'TRADE',
      cp: true,
      ap: '48500.00',
      rp: '-150.00',
      n: '1.94',
      N: 'USDT',
    });
    const ev1 = normalizeEvent(stopMarket, futuresCtx);
    expect(ev1?.action).toBe('SL_FILLED');
    expect(ev1?.realizedPnl).toBe('-150');

    const algoCondition = makeFuturesOrderUpdate({
      S: 'SELL',
      ps: 'BOTH',
      o: 'MARKET',
      ot: 'MARKET',
      st: 'ALGO_CONDITION',
      si: 888999,
      R: false,
      cp: false,
      X: 'FILLED',
      x: 'TRADE',
      rp: '12.50',
      n: '0.50',
      N: 'USDT',
    });
    const ev2 = normalizeEvent(algoCondition, futuresCtx);
    expect(ev2?.action).toBe('SL_FILLED');
    expect((ev2?.rawOrder as any).st).toBe('ALGO_CONDITION');
    expect((ev2?.rawOrder as any).si).toBe(888999);

    const trailing = makeFuturesOrderUpdate({
      S: 'BUY',
      ps: 'SHORT',
      o: 'MARKET',
      ot: 'TRAILING_STOP_MARKET',
      X: 'FILLED',
      x: 'TRADE',
      rp: '40.00',
    });
    const ev3 = normalizeEvent(trailing, futuresCtx);
    expect(ev3?.action).toBe('SL_FILLED');

    // Manual market exit -> MANUAL_CLOSE (allowed even with ignoreManual=true)
    const manualClose = makeFuturesOrderUpdate({
      c: 'web_close_777',
      S: 'SELL',
      ps: 'LONG',
      o: 'MARKET',
      ot: 'MARKET',
      cp: false,
      R: true,
      X: 'FILLED',
      x: 'TRADE',
      rp: '20.00',
    });
    const ev4 = normalizeEvent(manualClose, futuresCtx);
    expect(ev4?.action).toBe('MANUAL_CLOSE');
    expect(ev4?.isManual).toBe(true);
    expect((ev4?.rawOrder as any)._streamCalc.isManual).toBe(true);

    // Non-manual market exit -> SL_FILLED
    const botMarketClose = makeFuturesOrderUpdate({
      c: 'alert2trade_close_777',
      S: 'SELL',
      ps: 'LONG',
      o: 'MARKET',
      ot: 'MARKET',
      cp: false,
      R: true,
      X: 'FILLED',
      x: 'TRADE',
      rp: '20.00',
    });
    const ev5 = normalizeEvent(botMarketClose, futuresCtx);
    expect(ev5?.action).toBe('SL_FILLED');
    expect(ev5?.isManual).toBe(false);
  });

  it('spot executionReport OCO leg fill -> TP_FILLED / SL_FILLED', () => {
    // OCO TP leg (LIMIT_MAKER)
    const ocoTpLeg = makeSpotExecutionReport({
      s: 'SOLUSDT',
      c: 'oco_tp_leg_1',
      S: 'SELL',
      o: 'LIMIT_MAKER',
      g: 777001,
      X: 'FILLED',
      x: 'TRADE',
      p: '115.00',
      L: '115.00',
      l: '10.00',
      z: '10.00',
      i: 300001,
      n: '1.15',
      N: 'USDT',
    });
    const tpEv = normalizeEvent(ocoTpLeg, spotCtx);
    expect(tpEv).toMatchObject({
      source: 'binance_stream',
      accountId: 42,
      market: 'SPOT',
      action: 'TP_FILLED',
      symbol: 'SOLUSDT',
      side: 'SELL',
      orderType: 'LIMIT_MAKER',
      avgPrice: '115.00',
      positionSide: 'BOTH',
      commission: '1.15',
      commissionAsset: 'USDT',
      commissionUsdt: '1.15',
    });
    expect(tpEv?.realizedPnl).toBeUndefined();
    expect((tpEv?.rawOrder as any)._streamCalc).toEqual({
      realizedPnl: 0,
      commissionUsdt: 1.15,
      commissionRaw: 1.15,
      commissionAsset: 'USDT',
      isManual: false,
    });

    // OCO SL leg (STOP_LOSS_LIMIT)
    const ocoSlLeg = makeSpotExecutionReport({
      s: 'SOLUSDT',
      c: 'oco_sl_leg_1',
      S: 'SELL',
      o: 'STOP_LOSS_LIMIT',
      g: 777001,
      X: 'FILLED',
      x: 'TRADE',
      p: '94.50',
      P: '95.00',
      L: '94.80',
      l: '10.00',
      z: '10.00',
      i: 300002,
      n: '0.948',
      N: 'USDT',
    });
    const slEv = normalizeEvent(ocoSlLeg, spotCtx);
    expect(slEv).toMatchObject({
      source: 'binance_stream',
      accountId: 42,
      market: 'SPOT',
      action: 'SL_FILLED',
      symbol: 'SOLUSDT',
      side: 'SELL',
      orderType: 'STOP_LOSS_LIMIT',
      avgPrice: '94.80',
      positionSide: 'BOTH',
    });

    // Spot BUY entry -> ENTRY_FILLED
    const spotBuy = makeSpotExecutionReport({ S: 'BUY', X: 'FILLED' });
    const buyEv = normalizeEvent(spotBuy, spotCtx);
    expect(buyEv?.action).toBe('ENTRY_FILLED');
    expect(buyEv?.market).toBe('SPOT');
  });

  it('ACCOUNT_UPDATE position zero -> POSITION_CLOSED (ignores config updates & non-zero)', () => {
    const zeroPayload = {
      e: 'ACCOUNT_UPDATE',
      E: 1700000000300,
      T: 1700000000295,
      a: {
        m: 'ORDER',
        B: [{ a: 'USDT', wb: '1000', cw: '1000' }],
        P: [
          { s: 'ETHUSDT', pa: '0.500', ep: '3000', up: '10.0', ps: 'LONG' },
          { s: 'BTCUSDT', pa: '0.000', ep: '0.0', up: '0.0', ps: 'LONG' },
          { s: 'SOLUSDT', pa: '0', ep: '0.0', up: '0.0', ps: 'SHORT' },
        ],
      },
    };

    const single = normalizeEvent(zeroPayload, futuresCtx);
    expect(single).toEqual({
      source: 'binance_stream',
      accountId: 42,
      market: 'FUTURES',
      action: 'POSITION_CLOSED',
      symbol: 'BTCUSDT',
      positionSide: 'LONG',
      rawPosition: { s: 'BTCUSDT', pa: '0.000', ep: '0.0', up: '0.0', ps: 'LONG' },
    });

    // normalizeEvents returns ALL zeroed positions in the same packet
    const all = normalizeEvents(zeroPayload, futuresCtx);
    expect(all).toHaveLength(2);
    expect(all[0].symbol).toBe('BTCUSDT');
    expect(all[1].symbol).toBe('SOLUSDT');
    expect(all[1].positionSide).toBe('SHORT');

    // MARGIN_TYPE_CHANGE and LEVERAGE are ignored even when pa === 0
    for (const reason of ['MARGIN_TYPE_CHANGE', 'LEVERAGE']) {
      const cfgUpdate = {
        e: 'ACCOUNT_UPDATE',
        E: 1700000000301,
        a: {
          m: reason,
          P: [{ s: 'BTCUSDT', pa: '0', ep: '0', up: '0', ps: 'BOTH' }],
        },
      };
      expect(normalizeEvent(cfgUpdate, futuresCtx)).toBeNull();
    }

    // Non-zero position only -> null
    const openOnly = {
      e: 'ACCOUNT_UPDATE',
      E: 1700000000302,
      a: {
        m: 'ORDER',
        P: [{ s: 'BTCUSDT', pa: '0.1', ep: '50000', up: '5', ps: 'LONG' }],
      },
    };
    expect(normalizeEvent(openOnly, futuresCtx)).toBeNull();
  });

  it('canceled order -> ORDER_CANCELED (futures and spot)', () => {
    const futuresCanceled = makeFuturesOrderUpdate({
      S: 'BUY',
      ps: 'LONG',
      ot: 'LIMIT',
      o: 'LIMIT',
      X: 'CANCELED',
      x: 'CANCELED',
      l: '0',
      z: '0',
      n: '0',
      rp: '0',
      i: 99001,
    });
    const evF = normalizeEvent(futuresCanceled, futuresCtx);
    expect(evF?.action).toBe('ORDER_CANCELED');
    expect(evF?.orderId).toBe('99001');
    expect(evF?.market).toBe('FUTURES');

    const spotCanceled = makeSpotExecutionReport({
      S: 'SELL',
      o: 'LIMIT_MAKER',
      X: 'CANCELED',
      x: 'CANCELED',
      l: '0',
      z: '0',
      n: '0',
      i: 99002,
    });
    const evS = normalizeEvent(spotCanceled, spotCtx);
    expect(evS?.action).toBe('ORDER_CANCELED');
    expect(evS?.orderId).toBe('99002');
    expect(evS?.market).toBe('SPOT');
  });

  it('web_ prefixed BUY with ignoreManual -> null (and other manual prefixes)', () => {
    const prefixes = ['web_abc', 'WEB_ABC', 'android_123', 'ios_xyz', 'app_1', 'electron_9'];
    for (const c of prefixes) {
      expect(isManualOrder(c)).toBe(true);

      const fBuy = makeFuturesOrderUpdate({ c, S: 'BUY', ps: 'LONG', X: 'FILLED' });
      expect(normalizeEvent(fBuy, { ...futuresCtx, ignoreManual: true })).toBeNull();

      const sBuy = makeSpotExecutionReport({ c, S: 'BUY', X: 'FILLED' });
      expect(normalizeEvent(sBuy, { ...spotCtx, ignoreManual: true })).toBeNull();
    }

    // With ignoreManual: false, web_ BUY IS emitted with isManual: true
    const fBuyAllowed = makeFuturesOrderUpdate({
      c: 'web_manual_1',
      S: 'BUY',
      ps: 'LONG',
      X: 'FILLED',
    });
    const evF = normalizeEvent(fBuyAllowed, { ...futuresCtx, ignoreManual: false });
    expect(evF?.action).toBe('ENTRY_FILLED');
    expect(evF?.isManual).toBe(true);

    const sBuyAllowed = makeSpotExecutionReport({
      c: 'web_manual_2',
      S: 'BUY',
      X: 'FILLED',
    });
    const evS = normalizeEvent(sBuyAllowed, { ...spotCtx, ignoreManual: false });
    expect(evS?.action).toBe('ENTRY_FILLED');
    expect(evS?.isManual).toBe(true);

    // Spot manual SELL (exit) is NOT filtered even when ignoreManual=true
    const sManualSell = makeSpotExecutionReport({
      c: 'web_manual_sell',
      S: 'SELL',
      o: 'MARKET',
      X: 'FILLED',
    });
    const evSell = normalizeEvent(sManualSell, { ...spotCtx, ignoreManual: true });
    expect(evSell?.action).toBe('TP_FILLED');
    expect(evSell?.isManual).toBe(true);
  });

  it('commission in BNB converted to USDT (with explicit bnbPrice and default 650 fallback)', () => {
    const raw = makeFuturesOrderUpdate({
      S: 'SELL',
      ps: 'LONG',
      ot: 'LIMIT',
      o: 'LIMIT',
      X: 'FILLED',
      rp: '100.00',
      n: '0.01',
      N: 'BNB',
    });

    const ev = normalizeEvent(raw, { ...futuresCtx, bnbPrice: 600 });
    expect(ev).not.toBeNull();
    expect(ev!.commission).toBe('0.01');
    expect(ev!.commissionAsset).toBe('BNB');
    expect(ev!.commissionUsdt).toBe('6');
    expect(ev!.netPnl).toBe('94');
    expect((ev!.rawOrder as any)._streamCalc).toEqual({
      realizedPnl: 100,
      commissionUsdt: 6,
      commissionRaw: 0.01,
      commissionAsset: 'BNB',
      isManual: false,
    });

    // Without bnbPrice, uses DEFAULT_BNB_PRICE (650)
    const evDefault = normalizeEvent(raw, {
      accountId: 42,
      market: 'FUTURES',
      ignoreManual: true,
    });
    expect(evDefault!.commissionUsdt).toBe(String(0.01 * DEFAULT_BNB_PRICE));

    // Spot BNB fee conversion
    const spotRaw = makeSpotExecutionReport({
      S: 'BUY',
      X: 'FILLED',
      n: '0.002',
      N: 'BNB',
    });
    const spotEv = normalizeEvent(spotRaw, { ...spotCtx, bnbPrice: 700 });
    expect(spotEv!.commission).toBe('0.002');
    expect(spotEv!.commissionAsset).toBe('BNB');
    expect(spotEv!.commissionUsdt).toBe(String(0.002 * 700));
  });

  it('ignores partial fills as in legacy code (exit PARTIALLY_FILLED -> null; entry PARTIALLY_FILLED -> ENTRY_FILLED)', () => {
    // Futures exit PARTIALLY_FILLED -> ignored (null), matching stream-manager.js:215
    const futuresPartialTp = makeFuturesOrderUpdate({
      S: 'SELL',
      ps: 'LONG',
      ot: 'LIMIT',
      o: 'LIMIT',
      X: 'PARTIALLY_FILLED',
      x: 'TRADE',
      l: '0.03',
      z: '0.03',
      rp: '15.0',
    });
    expect(normalizeEvent(futuresPartialTp, futuresCtx)).toBeNull();

    // Spot SELL PARTIALLY_FILLED -> ignored (null), matching stream-manager.js:334
    const spotPartialSell = makeSpotExecutionReport({
      S: 'SELL',
      o: 'LIMIT',
      X: 'PARTIALLY_FILLED',
      x: 'TRADE',
      l: '4.00',
      z: '4.00',
    });
    expect(normalizeEvent(spotPartialSell, spotCtx)).toBeNull();

    // NEW and EXPIRED -> ignored (null)
    expect(
      normalizeEvent(makeFuturesOrderUpdate({ X: 'NEW', x: 'NEW' }), futuresCtx),
    ).toBeNull();
    expect(
      normalizeEvent(makeSpotExecutionReport({ X: 'EXPIRED', x: 'EXPIRED', z: '0' }), spotCtx),
    ).toBeNull();

    // Preserve the filled portion when a spot order ends partially filled
    const endedBuy = makeSpotExecutionReport({ S: 'BUY', X: 'CANCELED', x: 'CANCELED', z: '4.00' });
    expect(normalizeEvent(endedBuy, spotCtx)?.action).toBe('ENTRY_FILLED');
    const endedSell = makeSpotExecutionReport({ S: 'SELL', o: 'LIMIT', X: 'CANCELED', x: 'CANCELED', z: '4.00' });
    expect(normalizeEvent(endedSell, spotCtx)?.action).toBe('TP_FILLED');

    // Entry PARTIALLY_FILLED -> ENTRY_FILLED (debounced 1.5s in manager, matching stream-manager.js:212,331)
    const futuresPartialEntry = makeFuturesOrderUpdate({
      S: 'BUY',
      ps: 'LONG',
      ot: 'LIMIT',
      o: 'LIMIT',
      X: 'PARTIALLY_FILLED',
      x: 'TRADE',
      l: '0.04',
      z: '0.04',
    });
    expect(normalizeEvent(futuresPartialEntry, futuresCtx)?.action).toBe('ENTRY_FILLED');

    const spotPartialBuy = makeSpotExecutionReport({
      S: 'BUY',
      o: 'LIMIT',
      X: 'PARTIALLY_FILLED',
      x: 'TRADE',
      l: '3.00',
      z: '3.00',
    });
    expect(normalizeEvent(spotPartialBuy, spotCtx)?.action).toBe('ENTRY_FILLED');

    // listenKeyExpired and unknown events -> null
    expect(normalizeEvent({ e: 'listenKeyExpired', E: 1700000000999 }, futuresCtx)).toBeNull();
    expect(normalizeEvent({ e: 'listStatus', E: 1700000000999 }, spotCtx)).toBeNull();
    expect(normalizeEvent(null, futuresCtx)).toBeNull();
  });

  it('isExitOrder handles One-Way (BOTH) and Hedge (LONG/SHORT) and SPOT modes', () => {
    expect(isExitOrder('SPOT', 'BOTH', 'SELL', false, false, 0)).toBe(true);
    expect(isExitOrder('SPOT', 'BOTH', 'BUY', false, false, 0)).toBe(false);
    expect(isExitOrder('FUTURES', 'LONG', 'SELL', false, false, 0)).toBe(true);
    expect(isExitOrder('FUTURES', 'LONG', 'BUY', false, false, 0)).toBe(false);
    expect(isExitOrder('FUTURES', 'SHORT', 'BUY', false, false, 0)).toBe(true);
    expect(isExitOrder('FUTURES', 'SHORT', 'SELL', false, false, 0)).toBe(false);
    expect(isExitOrder('FUTURES', 'BOTH', 'SELL', true, false, 0)).toBe(true);
    expect(isExitOrder('FUTURES', 'BOTH', 'SELL', false, true, 0)).toBe(true);
    expect(isExitOrder('FUTURES', 'BOTH', 'SELL', false, false, 0, 'ALGO_CONDITION')).toBe(true);
    expect(isExitOrder('FUTURES', 'BOTH', 'SELL', false, false, -5.2)).toBe(true);
    expect(isExitOrder('FUTURES', 'BOTH', 'BUY', false, false, 0)).toBe(false);
  });
});
