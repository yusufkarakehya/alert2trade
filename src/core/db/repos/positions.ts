import { and, asc, desc, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../client.js';
import { signalBot, signalPosition } from '../schema.js';

export type PositionRow = typeof signalPosition.$inferSelect;

export interface NewPositionInput {
  user_id: string;
  signal_bot_id: number;
  api_key_id: number;
  market_type?: string;
  symbol: string;
  side: string;
  position_side?: string;
  status?: string;
  avg_entry_price?: number;
  avg_close_price?: number;
  total_quantity?: number;
  total_amount_usd?: number;
  realized_pnl?: number;
  realized_pnl_pct?: number;
  close_reason?: string | null;
  config_snapshot?: Record<string, unknown> | null;
  opened_at?: Date;
  closed_at?: Date | null;
}

export interface PositionPatch {
  status?: string;
  avg_entry_price?: number;
  avg_close_price?: number;
  total_quantity?: number;
  total_amount_usd?: number;
  realized_pnl?: number;
  realized_pnl_pct?: number;
  close_reason?: string | null;
  config_snapshot?: Record<string, unknown> | null;
  closed_at?: Date | null;
}

export interface PositionFilter {
  id?: number;
  userId?: string;
  apiKeyId?: number;
  signalBotId?: number;
  symbol?: string;
  status?: string;
  marketType?: string;
  positionSide?: string;
  totalQuantity?: number;
  openTimeoutExceeded?: true;
  closeTimeoutExceeded?: true;
}

/**
 * Open/close timeout in config_snapshot (minutes). Avoid casting user input directly
 * to `::numeric` because one bad value ("abc", 1e20) used to abort the timeout scan
 * for all users. Treat invalid or excessive values as NULL (no timeout).
 */
/** Start of the local day on this computer. */
export function localDayStart(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/**
 * Total realized P/L (USDT) for bot positions closed since `since`.
 * Count only the currently linked account so demo profits cannot relax the live account limit.
 */
export async function sumRealizedPnlSince(db: Db, botId: number, since: Date): Promise<number> {
  const [row] = await db
    .select({ total: sql<number | null>`sum(${signalPosition.realized_pnl})` })
    .from(signalPosition)
    .where(
      and(
        eq(signalPosition.signal_bot_id, botId),
        inArray(
          signalPosition.api_key_id,
          db.select({ id: signalBot.api_key_id }).from(signalBot).where(eq(signalBot.id, botId)),
        ),
        eq(signalPosition.status, 'CLOSED'),
        gte(signalPosition.closed_at, since),
      ),
    );
  return row?.total ? Number(row.total) : 0;
}

/** Account result today, including trades by deleted bots. */
export async function sumAccountPnlSince(db: Db, apiKeyId: number, since: Date): Promise<number> {
  const [row] = await db
    .select({ total: sql<number | null>`sum(${signalPosition.realized_pnl})` })
    .from(signalPosition)
    .where(
      and(eq(signalPosition.api_key_id, apiKeyId), eq(signalPosition.status, 'CLOSED'), gte(signalPosition.closed_at, since)),
    );
  return row?.total ? Number(row.total) : 0;
}

/**
 * Daily loss cap. Return an error message if the limit (`maxDailyLoss`, positive USDT) is reached, otherwise null.
 * Count only realized losses from positions closed today.
 */
export async function dailyLossBlock(
  db: Db,
  botId: number,
  maxDailyLoss: unknown,
  now: Date = new Date(),
): Promise<string | null> {
  const limit = maxDailyLoss === undefined || maxDailyLoss === null || String(maxDailyLoss).trim() === ''
    ? 0
    : parseFloat(String(maxDailyLoss));
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const pnl = await sumRealizedPnlSince(db, botId, localDayStart(now));
  if (pnl > -limit) return null;
  return `Trade rejected: Daily loss limit reached (Today's loss: ${Math.abs(pnl).toFixed(2)} USDT, Limit: ${limit} USDT). New positions can be opened tomorrow.`;
}

export function timeoutMinutes(row: Pick<PositionRow, 'config_snapshot'>, kind: 'open' | 'close'): number | null {
  const snap = row.config_snapshot as any;
  const raw = String(snap?.[kind]?.timeout ?? snap?.config?.[kind]?.timeout ?? '').trim();
  return /^[0-9]{1,6}([.][0-9]{1,4})?$/.test(raw) ? Number(raw) : null;
}

function timeoutExceeded(row: PositionRow, kind: 'open' | 'close', now: number): boolean {
  const min = timeoutMinutes(row, kind);
  return min !== null && min > 0 && row.opened_at.getTime() + min * 60_000 <= now;
}

/** Latest positions for the history screen. */
export async function listPositions(db: Db, limit: number): Promise<PositionRow[]> {
  return db.select().from(signalPosition).orderBy(desc(signalPosition.id)).limit(limit);
}

export async function findPositions(db: Db, f: PositionFilter = {}): Promise<PositionRow[]> {
  const conditions: SQL[] = [];

  if (f.id !== undefined) {
    conditions.push(eq(signalPosition.id, f.id));
  }
  if (f.userId !== undefined) {
    conditions.push(eq(signalPosition.user_id, f.userId));
  }
  if (f.apiKeyId !== undefined) {
    conditions.push(eq(signalPosition.api_key_id, f.apiKeyId));
  }
  if (f.signalBotId !== undefined) {
    conditions.push(eq(signalPosition.signal_bot_id, f.signalBotId));
  }
  if (f.symbol !== undefined) {
    conditions.push(eq(signalPosition.symbol, f.symbol));
  }
  if (f.status !== undefined) {
    conditions.push(eq(signalPosition.status, f.status));
  }
  if (f.marketType !== undefined) {
    conditions.push(eq(signalPosition.market_type, f.marketType));
  }
  if (f.positionSide !== undefined) {
    conditions.push(eq(signalPosition.position_side, f.positionSide));
  }
  if (f.totalQuantity !== undefined) {
    conditions.push(eq(signalPosition.total_quantity, f.totalQuantity));
  }
  const rows = await db
    .select()
    .from(signalPosition)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(signalPosition.id));
  const now = Date.now();
  return rows.filter(
    (r) =>
      (!f.openTimeoutExceeded || timeoutExceeded(r, 'open', now)) &&
      (!f.closeTimeoutExceeded || (r.total_quantity > 0 && timeoutExceeded(r, 'close', now))),
  );
}

export async function createPosition(db: Db, p: NewPositionInput): Promise<PositionRow> {
  const [row] = await db.insert(signalPosition).values(p).returning();
  return row;
}

export function positionUpdate(db: Db, id: number, patch: PositionPatch) {
  const values: PositionPatch = { ...patch };

  if (patch.status?.toUpperCase() === 'CLOSED' && patch.closed_at === undefined) {
    values.closed_at = new Date();
  }

  return db.update(signalPosition).set(values).where(eq(signalPosition.id, id));
}

export async function updatePosition(db: Db, id: number, patch: PositionPatch): Promise<void> {
  await positionUpdate(db, id, patch);
}

export async function getOpenPosition(
  db: Db,
  botId: number,
  symbol: string,
): Promise<PositionRow | null> {
  const [row] = await db
    .select()
    .from(signalPosition)
    .where(
      and(
        eq(signalPosition.signal_bot_id, botId),
        eq(signalPosition.symbol, symbol),
        eq(signalPosition.status, 'OPEN'),
      ),
    )
    .orderBy(asc(signalPosition.id))
    .limit(1);

  return row ?? null;
}
