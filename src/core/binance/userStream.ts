import WebSocket from 'ws';
import type { ApiCreds, Market } from '../trading/types.js';
import type { BinanceClient } from './client.js';

export const BINANCE_SPOT_WS_API_URLS = {
  mainnet: 'wss://ws-api.binance.com:443/ws-api/v3',
  testnet: 'wss://demo-ws-api.binance.com/ws-api/v3',
} as const;

export interface UserStreamOptions {
  useSpotWsApi?: boolean;
  wsApiUrl?: string;
  timeoutMs?: number;
}

export function sendWsApiRequest(
  wsUrl: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const wsOptions: WebSocket.ClientOptions = {
      handshakeTimeout: timeoutMs,
    };
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      wsOptions.rejectUnauthorized = false;
    }

    try {
      ws = new WebSocket(wsUrl, wsOptions);
    } catch (e) {
      reject(e);
      return;
    }

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      try {
        if (
          ws &&
          (ws.readyState === WebSocket.OPEN ||
            ws.readyState === WebSocket.CONNECTING)
        ) {
          ws.close();
        }
      } catch {
        // ignore close errors
      }
    };

    timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `WebSocket API request timed out (${method} | ${timeoutMs}ms)`,
        ),
      );
    }, timeoutMs);

    const reqId = `req_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    ws.on('open', () => {
      ws.send(JSON.stringify({ id: reqId, method, params }));
    });

    ws.on('message', (raw) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const data = JSON.parse(text) as {
          id?: string;
          status?: number;
          result?: unknown;
          error?: { code?: number; msg?: string };
        };
        if (data.id === reqId) {
          cleanup();
          if (data.status === 200) {
            resolve(data.result);
          } else {
            const errObj = data.error ?? {};
            const err = new Error(
              errObj.msg ||
                `WS-API error (Code: ${errObj.code ?? data.status})`,
            ) as Error & { code?: number; status?: number };
            err.code = errObj.code;
            err.status = data.status;
            reject(err);
          }
        }
      } catch (e) {
        cleanup();
        reject(e);
      }
    });

    ws.on('error', (err) => {
      cleanup();
      reject(err);
    });
  });
}

function resolveSpotWsApiUrl(creds: ApiCreds, opts?: UserStreamOptions): string {
  if (opts?.wsApiUrl) return opts.wsApiUrl;
  return creds.isTestnet
    ? BINANCE_SPOT_WS_API_URLS.testnet
    : BINANCE_SPOT_WS_API_URLS.mainnet;
}

export async function createListenKey(
  client: BinanceClient,
  creds: ApiCreds,
  market: Market,
  opts?: UserStreamOptions,
): Promise<string> {
  if (market === 'SPOT' && opts?.useSpotWsApi) {
    const wsUrl = resolveSpotWsApiUrl(creds, opts);
    const result = await sendWsApiRequest(
      wsUrl,
      'userDataStream.start',
      { apiKey: creds.apiKey },
      opts.timeoutMs,
    );
    const listenKey = result?.listenKey;
    if (!listenKey || typeof listenKey !== 'string') {
      throw new Error(
        `listenKey missing in WebSocket API response: ${JSON.stringify(result)}`,
      );
    }
    return listenKey;
  }

  const res = await client.userDataStream(creds, market, 'POST');
  const listenKey = res?.listenKey;
  if (!listenKey || typeof listenKey !== 'string') {
    throw new Error(
      `Could not get listenKey (${market}). Response: ${JSON.stringify(res)}`,
    );
  }
  return listenKey;
}

export async function keepAlive(
  client: BinanceClient,
  creds: ApiCreds,
  market: Market,
  listenKey: string,
  opts?: UserStreamOptions,
): Promise<void> {
  if (market === 'SPOT' && opts?.useSpotWsApi) {
    const wsUrl = resolveSpotWsApiUrl(creds, opts);
    await sendWsApiRequest(
      wsUrl,
      'userDataStream.ping',
      { listenKey, apiKey: creds.apiKey },
      opts.timeoutMs,
    );
    return;
  }

  await client.userDataStream(creds, market, 'PUT', listenKey);
}

export async function closeListenKey(
  client: BinanceClient,
  creds: ApiCreds,
  market: Market,
  listenKey: string,
  opts?: UserStreamOptions,
): Promise<void> {
  if (market === 'SPOT' && opts?.useSpotWsApi) {
    const wsUrl = resolveSpotWsApiUrl(creds, opts);
    await sendWsApiRequest(
      wsUrl,
      'userDataStream.stop',
      { listenKey, apiKey: creds.apiKey },
      opts.timeoutMs,
    );
    return;
  }

  await client.userDataStream(creds, market, 'DELETE', listenKey);
}
