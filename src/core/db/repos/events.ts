import { and, asc, eq, type SQL } from 'drizzle-orm';
import type { Db } from '../client.js';
import { signalEventLog } from '../schema.js';

export type EventRow = typeof signalEventLog.$inferSelect;

export interface NewEventInput {
  signal_position_id: number;
  source: string;
  event_type: string;
  order_id?: string | null;
  price?: number | null;
  quantity?: number | null;
  message?: string | null;
  raw_payload?: unknown;
  created_at?: Date;
}

export async function insertEvent(db: Db, e: NewEventInput): Promise<EventRow> {
  const [row] = await db.insert(signalEventLog).values(e).returning();
  return row;
}

export interface EventFilter {
  signalPositionId?: number;
}

/** Equivalent to legacy query 18879 with the same ordering as listEvents (`created_at, id`). */
export async function findEvents(db: Db, f: EventFilter = {}): Promise<EventRow[]> {
  const conditions: SQL[] = [];
  if (f.signalPositionId !== undefined) {
    conditions.push(eq(signalEventLog.signal_position_id, f.signalPositionId));
  }
  return db
    .select()
    .from(signalEventLog)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(signalEventLog.created_at), asc(signalEventLog.id));
}

export async function listEvents(db: Db, positionId: number): Promise<EventRow[]> {
  return db
    .select()
    .from(signalEventLog)
    .where(eq(signalEventLog.signal_position_id, positionId))
    .orderBy(asc(signalEventLog.created_at), asc(signalEventLog.id));
}
