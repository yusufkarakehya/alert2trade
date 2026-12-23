import { and, desc, eq, gt, gte, inArray } from 'drizzle-orm';
import type { Db } from '../client.js';
import { receivedSignal } from '../schema.js';

export type SignalRow = typeof receivedSignal.$inferSelect;
export type SignalStatus = 'PROCESSING' | 'DONE' | 'REJECTED' | 'FAILED' | 'UNKNOWN';

export interface NewSignal {
  api_key_id?: number;
  message_key: string;
  signal_bot_id: number;
  symbol: string;
  action: string;
  side: string;
  created_at: Date;
}

/** Writes the signal to disk and returns null if the key was already recorded. */
export async function claimSignal(db: Db, s: NewSignal): Promise<number | null> {
  const rows = await db
    .insert(receivedSignal)
    .values(s)
    .onConflictDoNothing({ target: receivedSignal.message_key })
    .returning({ id: receivedSignal.id });
  return rows[0]?.id ?? null;
}

/** Has an identical signal been processed or had an unknown outcome since `since`? */
export async function hasRecentSame(db: Db, s: NewSignal, since: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: receivedSignal.id })
    .from(receivedSignal)
    .where(
      and(
        eq(receivedSignal.signal_bot_id, s.signal_bot_id),
        eq(receivedSignal.symbol, s.symbol),
        eq(receivedSignal.action, s.action),
        eq(receivedSignal.side, s.side),
        inArray(receivedSignal.status, ['PROCESSING', 'DONE', 'UNKNOWN']),
        gte(receivedSignal.created_at, since),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function finishSignal(db: Db, id: number, status: SignalStatus, reason?: string): Promise<void> {
  await db.update(receivedSignal).set({ status, reason: reason ?? null }).where(eq(receivedSignal.id, id));
}

/** On startup, NEVER reprocess interrupted signals. Mark their outcome as unknown. */
export async function markInterrupted(db: Db): Promise<SignalRow[]> {
  return db
    .update(receivedSignal)
    .set({ status: 'UNKNOWN', reason: 'The app closed during processing; check your Binance account.' })
    .where(eq(receivedSignal.status, 'PROCESSING'))
    .returning();
}

/** Signals of the same type received by the bot since `since`, newest first. */
export async function recentSignals(db: Db, botId: number, keyId: number, action: string, since: Date): Promise<SignalRow[]> {
  return db
    .select()
    .from(receivedSignal)
    .where(and(eq(receivedSignal.api_key_id, keyId), eq(receivedSignal.signal_bot_id, botId), eq(receivedSignal.action, action), gte(receivedSignal.created_at, since)))
    .orderBy(desc(receivedSignal.id));
}

export async function unknownSignals(db: Db, since: Date): Promise<SignalRow[]> {
  return db.select().from(receivedSignal)
    .where(and(eq(receivedSignal.status, 'UNKNOWN'), gt(receivedSignal.created_at, since)))
    .orderBy(desc(receivedSignal.id));
}

export async function listSignals(db: Db, limit = 100): Promise<SignalRow[]> {
  return db.select().from(receivedSignal).orderBy(desc(receivedSignal.id)).limit(limit);
}
