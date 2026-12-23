import type { Db } from '../db/client.js';
import type { BotRow } from '../db/repos/bots.js';

import type { BinanceClient } from '../binance/client.js';
export type { BinanceClient };

import type { Logger } from '../log.js';
export type { Logger };

export type Market = 'FUTURES' | 'SPOT';

export interface ApiCreds {
  id: number;
  apiKey: string;
  apiSecret: string;
  isTestnet: boolean;
  /** false blocks opening trades but allows closing. Omitted means active for legacy calls. */
  isActive?: boolean;
}

export interface TradeDeps {
  db: Db;
  binance: BinanceClient;
  log: Logger;
  now: () => Date;
  /** Equivalent to `java.lang.Thread.sleep(n)`. Returns immediately in tests. */
  sleep: (ms: number) => Promise<void>;
}

export interface SignalInput {
  secret?: string;
  botId?: number;
  symbol?: string;
  side?: string;
  action?: string;
  price?: string | number | null;
  amount?: string | number | null;
  source: 'WEBHOOK' | 'ENGINE';
  barTime?: number;
  engine?: string;
  /** Webhook source IP for bot allowlist. */
  clientIp?: string;
}

export interface StreamEvent {
  source: string;
  accountId: number;
  market: string;
  action: string;
  symbol: string;
  side?: string;
  avgPrice?: string;
  accumulatedQty?: string;
  lastFilledQty?: string;
  orderId?: string;
  orderType?: string;
  positionSide?: string;
  realizedPnl?: string;
  commission?: string;
  commissionAsset?: string;
  commissionUsdt?: string;
  netPnl?: string;
  isManual?: boolean;
  rawOrder?: unknown;
  rawPosition?: unknown;
}

export interface SignalCtx {
  bot: BotRow;
  config: any;
  targetSymbol: string;
  rawSide: string;
  targetSide: '' | 'BUY' | 'SELL';
  actionType: string;
  creds: ApiCreds;
  api_key_id: number;
  botMarketType: string;
  price: string | number | null;
  amount: string | number | null;
}
