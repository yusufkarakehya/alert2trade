import { randomBytes } from 'node:crypto';
import { and, asc, eq, type SQL } from 'drizzle-orm';
import type { Db } from '../client.js';
import { apiKey, signalBot } from '../schema.js';

export type BotRow = typeof signalBot.$inferSelect;

export interface BotWithKeyLabel extends BotRow {
  api_key_label: string;
}

export interface CreateBotInput {
  user_id: string;
  name: string;
  api_key_id: number;
  market_type?: string;
  is_active?: boolean;
  webhook_token?: string;
  config?: Record<string, unknown>;
}

export interface UpdateBotInput {
  name?: string;
  api_key_id?: number;
  market_type?: string;
  is_active?: boolean;
  config?: Record<string, unknown>;
}

const botWithLabelColumns = {
  id: signalBot.id,
  user_id: signalBot.user_id,
  name: signalBot.name,
  api_key_id: signalBot.api_key_id,
  api_key_label: apiKey.label,
  market_type: signalBot.market_type,
  is_active: signalBot.is_active,
  webhook_token: signalBot.webhook_token,
  config: signalBot.config,
  created_at: signalBot.created_at,
  updated_at: signalBot.updated_at,
};

export async function listBots(
  db: Db,
  userId: string,
  apiKeyId?: number,
): Promise<BotWithKeyLabel[]> {
  const whereClause =
    apiKeyId !== undefined
      ? and(eq(signalBot.user_id, userId), eq(signalBot.api_key_id, apiKeyId))
      : eq(signalBot.user_id, userId);

  return db
    .select(botWithLabelColumns)
    .from(signalBot)
    .innerJoin(apiKey, eq(signalBot.api_key_id, apiKey.id))
    .where(whereClause)
    .orderBy(asc(signalBot.id));
}

export async function getBot(
  db: Db,
  userId: string,
  id: number,
): Promise<BotWithKeyLabel | null> {
  const [row] = await db
    .select(botWithLabelColumns)
    .from(signalBot)
    .innerJoin(apiKey, eq(signalBot.api_key_id, apiKey.id))
    .where(and(eq(signalBot.id, id), eq(signalBot.user_id, userId)))
    .limit(1);

  return row ?? null;
}

export interface BotFilter {
  id?: number;
  userId?: string;
  webhookToken?: string;
  isActive?: boolean;
  apiKeyId?: number;
}

/** Equivalent to legacy query 18873: bot rows matching the supplied filters, `order by id`. */
export async function findBots(db: Db, f: BotFilter = {}): Promise<BotRow[]> {
  const conditions: SQL[] = [];
  if (f.id !== undefined) conditions.push(eq(signalBot.id, f.id));
  if (f.userId !== undefined) conditions.push(eq(signalBot.user_id, f.userId));
  if (f.webhookToken !== undefined) conditions.push(eq(signalBot.webhook_token, f.webhookToken));
  if (f.isActive !== undefined) conditions.push(eq(signalBot.is_active, f.isActive));
  if (f.apiKeyId !== undefined) conditions.push(eq(signalBot.api_key_id, f.apiKeyId));

  const query = db.select().from(signalBot);
  if (conditions.length > 0) {
    return query.where(and(...conditions)).orderBy(asc(signalBot.id));
  }
  return query.orderBy(asc(signalBot.id));
}

export async function getBotByToken(db: Db, token: string): Promise<BotRow | null> {
  const [row] = await db
    .select()
    .from(signalBot)
    .where(and(eq(signalBot.webhook_token, token), eq(signalBot.is_active, true)))
    .limit(1);

  return row ?? null;
}

export async function createBot(db: Db, input: CreateBotInput): Promise<BotRow> {
  const values: typeof signalBot.$inferInsert = {
    user_id: input.user_id,
    name: input.name,
    api_key_id: input.api_key_id,
    market_type: input.market_type ?? 'SPOT',
    is_active: input.is_active ?? true,
    config: input.config ?? {},
  };
  if (input.webhook_token !== undefined) {
    values.webhook_token = input.webhook_token;
  }

  const [row] = await db.insert(signalBot).values(values).returning();
  return row;
}

export async function updateBot(
  db: Db,
  userId: string,
  id: number,
  patch: UpdateBotInput,
): Promise<BotRow | null> {
  const updates: Partial<typeof signalBot.$inferInsert> = {};
  if (patch.name !== undefined) updates.name = patch.name;
  if (patch.api_key_id !== undefined) updates.api_key_id = patch.api_key_id;
  if (patch.market_type !== undefined) updates.market_type = patch.market_type;
  if (patch.is_active !== undefined) updates.is_active = patch.is_active;
  if (patch.config !== undefined) updates.config = patch.config;

  if (Object.keys(updates).length === 0) {
    const [existing] = await db
      .select()
      .from(signalBot)
      .where(and(eq(signalBot.id, id), eq(signalBot.user_id, userId)))
      .limit(1);
    return existing ?? null;
  }

  const [row] = await db
    .update(signalBot)
    .set(updates)
    .where(and(eq(signalBot.id, id), eq(signalBot.user_id, userId)))
    .returning();

  return row ?? null;
}

export async function deleteBot(db: Db, userId: string, id: number): Promise<boolean> {
  const rows = await db
    .delete(signalBot)
    .where(and(eq(signalBot.id, id), eq(signalBot.user_id, userId)))
    .returning({ id: signalBot.id });

  return rows.length > 0;
}

export async function rotateToken(
  db: Db,
  userId: string,
  id: number,
): Promise<string | null> {
  const [row] = await db
    .update(signalBot)
    .set({ webhook_token: randomBytes(16).toString('hex') })
    .where(and(eq(signalBot.id, id), eq(signalBot.user_id, userId)))
    .returning({ webhook_token: signalBot.webhook_token });

  return row?.webhook_token ?? null;
}
