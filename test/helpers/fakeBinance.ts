import {
  BinanceError,
  type BinanceClient,
} from '../../src/core/binance/client.js';
import type { ApiCreds, Market } from '../../src/core/trading/types.js';

export interface FakeBinanceCall {
  market: Market;
  method: string;
  path: string;
  params: any;
  /** IDs we generate for spot orders (include a random component and are omitted from `params`). */
  ids?: Record<string, string>;
}

export type FakeBinanceHandler = (
  params: any,
  ctx: { market: Market; method: string },
) => any;

export function binanceErr(
  code: number,
  msg: string,
  status = 400,
  path = '',
): BinanceError {
  const body = JSON.stringify({ code, msg });
  return new BinanceError(
    `Binance API Error (${path}) HTTP ${status}: ${body}`,
    {
      status,
      endpoint: path,
      body,
      code,
    },
  );
}

export function createFakeBinance(
  routes: Record<string, FakeBinanceHandler>,
): BinanceClient & { calls: FakeBinanceCall[] } {
  const calls: FakeBinanceCall[] = [];

  async function dispatch(
    market: Market,
    method: string,
    path: string,
    params?: Record<string, unknown>,
  ): Promise<any> {
    const recordedParams = params ?? {};
    const { newClientOrderId, listClientOrderId, limitClientOrderId, stopClientOrderId, ...rest } =
      recordedParams as Record<string, any>;
    const ids = { newClientOrderId, listClientOrderId, limitClientOrderId, stopClientOrderId };
    const tagged = market === 'SPOT' && Object.values(ids).some(Boolean);
    calls.push(tagged ? { market, method, path, params: rest, ids } : { market, method, path, params: recordedParams });

    const key = `${method} ${path}`;
    const handler = routes[key];
    if (!handler) {
      throw new Error(`fakeBinance: no route: ${key}`);
    }
    return await handler(recordedParams, { market, method });
  }

  return {
    calls,

    signed(
      _creds: ApiCreds,
      market: Market,
      method: 'GET' | 'POST' | 'PUT' | 'DELETE',
      path: string,
      params?: Record<string, unknown>,
    ): Promise<any> {
      return dispatch(market, method, path, params);
    },

    publicGet(
      market: Market,
      path: string,
      params?: Record<string, unknown>,
    ): Promise<any> {
      return dispatch(market, 'GET', path, params);
    },

    userDataStream(
      _creds: ApiCreds,
      market: Market,
      method: 'POST' | 'PUT' | 'DELETE',
      listenKey?: string,
    ): Promise<any> {
      const path =
        market === 'FUTURES' ? '/fapi/v1/listenKey' : '/api/v3/userDataStream';
      const params = listenKey !== undefined ? { listenKey } : {};
      return dispatch(market, method, path, params);
    },

    async getCurrentPrice(market: Market, symbol: string): Promise<number> {
      const path =
        market === 'FUTURES' ? '/fapi/v1/ticker/price' : '/api/v3/ticker/price';
      const res = await dispatch(market, 'GET', path, {
        symbol: symbol.toUpperCase(),
      });
      if (typeof res === 'number') return res;
      return parseFloat(String(res?.price));
    },

    usedWeight(): { spot: number; futures: number } {
      return { spot: 0, futures: 0 };
    },
  };
}
