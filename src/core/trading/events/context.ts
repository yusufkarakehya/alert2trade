/**
 * Context (ctx) type and constructor.
 *
 * Define the `EventCtx` structure and dependency types shared by
 * all spot stream event handlers (entry, tp, sl).
 */
import type { SymbolFilters } from '../../binance/exchangeInfo.js';
import type { BotRow } from '../../db/repos/bots.js';
import type { PositionRow } from '../../db/repos/positions.js';
import { queryBots, type Common } from '../common.js';
import type { ApiCreds, Market, StreamEvent, TradeDeps } from '../types.js';

export type EventHandlerDeps = TradeDeps & { common: Common };
export type StreamEventDeps = TradeDeps & { common: Common };

export interface EventCtx {
  targetAccountId: string;
  targetSymbol: string;
  action: string;
  streamMarket: Market;
  side: string;
  avgPrice: string | number | null;
  accumulatedQty: string | number | null;
  lastFilledQty: string | number | null;
  orderId: string | number | null;
  orderType: string | null;
  rawOrder: unknown;
  rawOrderObj: Record<string, any> | null;
  realizedPnl: number | null;
  commission: number | null;
  commissionAsset: string;
  commissionUsdt: number | null;
  netPnl: number | null;
  isManual: boolean;
  creds: ApiCreds;
  openPos: PositionRow;
  currentPosId: number;
  botConfig: any;
  activeBot: BotRow | null;
  filters: SymbolFilters;
  tickSize: string;
  stepSize: string;
}

export interface BuildEventContextInput {
  ev: StreamEvent;
  targetAccountId: string;
  targetSymbol: string;
  action: string;
  creds: ApiCreds;
  rawOrderObj: Record<string, any> | null;
  openPos: PositionRow;
}

const DEFAULT_FALLBACK_FILTERS: SymbolFilters = {
  tickSize: '0.01',
  stepSize: '0.001',
  minNotional: 5.0,
  minQty: '0.001',
  pricePrecision: 2,
  quantityPrecision: 3,
  status: 'UNKNOWN',
};

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function parseJsonObject(val: unknown): Record<string, any> | null {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'object') {
    return val as Record<string, any>;
  }
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, any>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseOptionalNumber(val: unknown): number | null {
  if (val === undefined || val === null || String(val) === '') {
    return null;
  }
  return parseFloat(String(val));
}

export async function buildEventContext(
  deps: Pick<EventHandlerDeps, 'db' | 'common'>,
  input: BuildEventContextInput,
): Promise<EventCtx> {
  const {
    ev,
    targetAccountId,
    targetSymbol,
    action,
    creds,
    rawOrderObj,
    openPos,
  } = input;

  // Find original position configuration and bot (4623:102-125)
  let activeBot: BotRow | null = null;
  let botConfig: any = openPos.config_snapshot ?? null;

  if (!botConfig && openPos.signal_bot_id) {
    const qryBot = await queryBots(deps.db, { xid: openPos.signal_bot_id });
    if (qryBot && qryBot.length > 0) {
      activeBot = qryBot[0];
      botConfig = activeBot.config ?? null;
    }
  }

  const streamMarket: Market = 'SPOT';

  // Save weight by fetching symbol filters only for order placement actions (ENTRY_FILLED and TP_FILLED)
  const filters: SymbolFilters =
    action === 'ENTRY_FILLED' || action === 'TP_FILLED'
      ? await deps.common.getSymbolFilters(streamMarket, targetSymbol, creds.isTestnet)
      : { ...DEFAULT_FALLBACK_FILTERS };
  const tickSize = filters.tickSize;
  const stepSize = filters.stepSize;

  const streamCalc =
    rawOrderObj && rawOrderObj._streamCalc ? rawOrderObj._streamCalc : null;

  const directRealizedPnl = parseOptionalNumber(ev.realizedPnl);
  const resolvedRealizedPnl =
    directRealizedPnl !== null
      ? directRealizedPnl
      : streamCalc && typeof streamCalc.realizedPnl === 'number'
        ? streamCalc.realizedPnl
        : null;

  const directCommission = parseOptionalNumber(ev.commission);
  const resolvedCommission =
    directCommission !== null
      ? directCommission
      : streamCalc && typeof streamCalc.commissionRaw === 'number'
        ? streamCalc.commissionRaw
        : null;

  const resolvedCommissionAsset =
    ev.commissionAsset !== undefined && ev.commissionAsset
      ? String(ev.commissionAsset)
      : streamCalc && streamCalc.commissionAsset
        ? String(streamCalc.commissionAsset)
        : rawOrderObj && rawOrderObj.N
          ? String(rawOrderObj.N)
          : 'USDT';

  const directCommissionUsdt = parseOptionalNumber(ev.commissionUsdt);
  const resolvedCommissionUsdt =
    directCommissionUsdt !== null
      ? directCommissionUsdt
      : streamCalc && typeof streamCalc.commissionUsdt === 'number'
        ? streamCalc.commissionUsdt
        : null;

  const resolvedIsManual =
    typeof ev.isManual !== 'undefined'
      ? ev.isManual === true || String(ev.isManual).toLowerCase() === 'true'
      : streamCalc
        ? Boolean(streamCalc.isManual)
        : false;

  const resolvedNetPnl = parseOptionalNumber(ev.netPnl);

  return {
    targetAccountId,
    targetSymbol,
    action,
    streamMarket,
    side: typeof ev.side !== 'undefined' && ev.side !== null ? String(ev.side) : '',
    avgPrice: typeof ev.avgPrice !== 'undefined' ? ev.avgPrice : null,
    accumulatedQty: typeof ev.accumulatedQty !== 'undefined' ? ev.accumulatedQty : null,
    lastFilledQty: typeof ev.lastFilledQty !== 'undefined' ? ev.lastFilledQty : null,
    orderId: typeof ev.orderId !== 'undefined' ? ev.orderId : null,
    orderType: typeof ev.orderType !== 'undefined' ? ev.orderType : null,
    rawOrder: typeof ev.rawOrder !== 'undefined' ? ev.rawOrder : null,
    rawOrderObj,
    realizedPnl: resolvedRealizedPnl,
    commission: resolvedCommission,
    commissionAsset: resolvedCommissionAsset,
    commissionUsdt: resolvedCommissionUsdt,
    netPnl: resolvedNetPnl,
    isManual: resolvedIsManual,
    creds,
    openPos,
    currentPosId: openPos.id,
    botConfig,
    activeBot,
    filters,
    tickSize,
    stepSize,
  };
}
