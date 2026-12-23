/**
 * Equivalents of legacy platform queries (`$.query(<id>, { x... })` / `$.query2`).
 *
 * - 18878 (signal_position) → `findPositions(db, mapLegacyFilter({...}))` or `queryPositions(db, {...})`
 * - 18873 (signal_bot)      → `queryBots(db, {...})`
 * - 18871 (api_key)         → `queryApiKeys(db, {...})` (omits secret, use `common.getCreds(id)` for credentials)
 * - 18879 (signal_event_log)→ `queryEvents(db, {...})`
 *
 * Keys with values `undefined`, `null` or `''` apply no filter, as if the legacy query
 * parameter were omitted. `0` and `false` do apply filters.
 * Unknown keys throw because silently dropping a filter could broaden the query
 * and update the wrong records.
 */
import type { Db } from '../db/client.js';
import { findKeys, type ApiKeyFilter, type ApiKeyPublicRow } from '../db/repos/apiKeys.js';
import { findBots, type BotFilter, type BotRow } from '../db/repos/bots.js';
import { findEvents, type EventFilter, type EventRow } from '../db/repos/events.js';
import { findPositions, type PositionFilter, type PositionRow } from '../db/repos/positions.js';

export type LegacyQueryParams = Record<string, unknown>;

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '';
}

function toNum(key: string, v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) {
    throw new Error(`legacyQuery: ${key} must be numeric (got: ${String(v)})`);
  }
  return n;
}

function toBool(v: unknown): boolean {
  return v === true || v === 'true' || v === 1 || v === '1';
}

function unknownKey(queryId: number, key: string): never {
  throw new Error(`legacyQuery(${queryId}): unknown filter key: ${key}`);
}

/** 18878 parameters → `PositionFilter`. */
export function mapLegacyFilter(q: LegacyQueryParams = {}): PositionFilter {
  const f: PositionFilter = {};
  for (const [key, v] of Object.entries(q)) {
    if (isEmpty(v)) continue;
    switch (key) {
      case 'xid':
        f.id = toNum(key, v);
        break;
      case 'xuser_id':
        f.userId = String(v);
        break;
      case 'xapi_key_id':
        f.apiKeyId = toNum(key, v);
        break;
      case 'xsignal_bot_id':
        f.signalBotId = toNum(key, v);
        break;
      case 'xsymbol':
        f.symbol = String(v);
        break;
      case 'xstatus':
        f.status = String(v);
        break;
      case 'xmarket_type':
        f.marketType = String(v);
        break;
      case 'xposition_side':
        f.positionSide = String(v);
        break;
      case 'xtotal_quantity':
        f.totalQuantity = toNum(key, v);
        break;
      case 'xis_open_timeout_exceeded':
        if (toBool(v)) f.openTimeoutExceeded = true;
        break;
      case 'xis_close_timeout_exceeded':
        if (toBool(v)) f.closeTimeoutExceeded = true;
        break;
      default:
        unknownKey(18878, key);
    }
  }
  return f;
}

/** 18873 parameters → `BotFilter`. */
export function mapLegacyBotFilter(q: LegacyQueryParams = {}): BotFilter {
  const f: BotFilter = {};
  for (const [key, v] of Object.entries(q)) {
    if (isEmpty(v)) continue;
    switch (key) {
      case 'xid':
        f.id = toNum(key, v);
        break;
      case 'xuser_id':
        f.userId = String(v);
        break;
      case 'xwebhook_token':
        f.webhookToken = String(v);
        break;
      case 'xis_active':
        f.isActive = toBool(v);
        break;
      case 'xapi_key_id':
        f.apiKeyId = toNum(key, v);
        break;
      default:
        unknownKey(18873, key);
    }
  }
  return f;
}

/** 18871 parameters → `ApiKeyFilter`. */
export function mapLegacyApiKeyFilter(q: LegacyQueryParams = {}): ApiKeyFilter {
  const f: ApiKeyFilter = {};
  for (const [key, v] of Object.entries(q)) {
    if (isEmpty(v)) continue;
    switch (key) {
      case 'xid':
        f.id = toNum(key, v);
        break;
      case 'xuser_id':
        f.userId = String(v);
        break;
      case 'xis_active':
        f.isActive = toBool(v);
        break;
      default:
        unknownKey(18871, key);
    }
  }
  return f;
}

/** 18879 parameters → `EventFilter`. */
export function mapLegacyEventFilter(q: LegacyQueryParams = {}): EventFilter {
  const f: EventFilter = {};
  for (const [key, v] of Object.entries(q)) {
    if (isEmpty(v)) continue;
    switch (key) {
      case 'xsignal_position_id':
        f.signalPositionId = toNum(key, v);
        break;
      default:
        unknownKey(18879, key);
    }
  }
  return f;
}

/** `$.query(18878, q)` / `$.query2(18878, q)`. */
export function queryPositions(db: Db, q: LegacyQueryParams = {}): Promise<PositionRow[]> {
  return findPositions(db, mapLegacyFilter(q));
}

/** `$.query(18873, q)` / `$.query2(18873, q)`. Rows omit `payload`. Use `bot.config` for configuration. */
export function queryBots(db: Db, q: LegacyQueryParams = {}): Promise<BotRow[]> {
  return findBots(db, mapLegacyBotFilter(q));
}

/** `$.query(18871, q)` / `$.query2(18871, q)`. */
export function queryApiKeys(db: Db, q: LegacyQueryParams = {}): Promise<ApiKeyPublicRow[]> {
  return findKeys(db, mapLegacyApiKeyFilter(q));
}

/** `$.query(18879, q)` / `$.query2(18879, q)`. Ordered by `created_at, id`. */
export function queryEvents(db: Db, q: LegacyQueryParams = {}): Promise<EventRow[]> {
  return findEvents(db, mapLegacyEventFilter(q));
}
