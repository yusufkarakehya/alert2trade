import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { and, asc, eq, ne, type SQL } from 'drizzle-orm';
import type { ApiCreds } from '../../trading/types.js';
import type { Db } from '../client.js';
import { apiKey } from '../schema.js';

export interface SecretOpener {
  open(buf: Buffer): string;
}

export interface SecretSealer {
  seal(plain: string): Buffer;
}

export type SecretBox = SecretOpener & SecretSealer;

export interface ApiKeyPublicRow {
  id: number;
  user_id: string;
  exchange: string;
  label: string;
  api_key: string;
  can_trade_spot: boolean;
  can_trade_futures: boolean;
  is_testnet: boolean;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface CreateApiKeyInput {
  user_id: string;
  exchange?: string;
  label: string;
  api_key: string;
  api_secret: string;
  can_trade_spot?: boolean;
  can_trade_futures?: boolean;
  is_testnet?: boolean;
  is_active?: boolean;
}

export interface UpdateApiKeyInput {
  label?: string;
  can_trade_spot?: boolean;
  can_trade_futures?: boolean;
  is_testnet?: boolean;
  is_active?: boolean;
}

const publicColumns = {
  id: apiKey.id,
  user_id: apiKey.user_id,
  exchange: apiKey.exchange,
  label: apiKey.label,
  api_key: apiKey.api_key,
  can_trade_spot: apiKey.can_trade_spot,
  can_trade_futures: apiKey.can_trade_futures,
  is_testnet: apiKey.is_testnet,
  is_active: apiKey.is_active,
  created_at: apiKey.created_at,
  updated_at: apiKey.updated_at,
};

export async function listKeys(db: Db, userId: string): Promise<ApiKeyPublicRow[]> {
  return db
    .select(publicColumns)
    .from(apiKey)
    .where(and(eq(apiKey.user_id, userId), ne(apiKey.api_key, '')))
    .orderBy(asc(apiKey.id));
}

export async function getKey(
  db: Db,
  userId: string,
  id: number,
): Promise<ApiKeyPublicRow | null> {
  const [row] = await db
    .select(publicColumns)
    .from(apiKey)
    .where(and(eq(apiKey.id, id), eq(apiKey.user_id, userId)))
    .limit(1);

  return row ?? null;
}

export async function getCreds(
  db: Db,
  id: number,
  box: SecretOpener,
): Promise<ApiCreds | null> {
  const [row] = await db
    .select({
      id: apiKey.id,
      api_key: apiKey.api_key,
      api_secret_enc: apiKey.api_secret_enc,
      is_testnet: apiKey.is_testnet,
      is_active: apiKey.is_active,
    })
    .from(apiKey)
    .where(eq(apiKey.id, id))
    .limit(1);

  if (!row?.api_key) return null;

  return {
    id: row.id,
    apiKey: row.api_key,
    apiSecret: box.open(row.api_secret_enc),
    isTestnet: row.is_testnet,
    isActive: row.is_active,
  };
}

export async function createKey(
  db: Db,
  box: SecretSealer,
  input: CreateApiKeyInput,
): Promise<ApiKeyPublicRow> {
  const [row] = await db
    .insert(apiKey)
    .values({
      user_id: input.user_id,
      exchange: input.exchange ?? 'BINANCE',
      label: input.label,
      api_key: input.api_key,
      api_secret_enc: box.seal(input.api_secret),
      can_trade_spot: input.can_trade_spot ?? true,
      can_trade_futures: input.can_trade_futures ?? false,
      is_testnet: input.is_testnet ?? true,
      is_active: input.is_active ?? true,
    })
    .returning(publicColumns);

  return row;
}

export async function updateKey(
  db: Db,
  userId: string,
  id: number,
  patch: UpdateApiKeyInput,
): Promise<ApiKeyPublicRow | null> {
  const updates: Partial<typeof apiKey.$inferInsert> = {};
  if (patch.label !== undefined) updates.label = patch.label;
  if (patch.can_trade_spot !== undefined) updates.can_trade_spot = patch.can_trade_spot;
  if (patch.can_trade_futures !== undefined) updates.can_trade_futures = patch.can_trade_futures;
  if (patch.is_testnet !== undefined) updates.is_testnet = patch.is_testnet;
  if (patch.is_active !== undefined) updates.is_active = patch.is_active;

  if (Object.keys(updates).length === 0) {
    return getKey(db, userId, id);
  }

  const [row] = await db
    .update(apiKey)
    .set(updates)
    .where(and(eq(apiKey.id, id), eq(apiKey.user_id, userId), ne(apiKey.api_key, '')))
    .returning(publicColumns);

  return row ?? null;
}

export async function deleteKey(db: Db, userId: string, id: number): Promise<boolean> {
  const rows = await db
    .update(apiKey)
    .set({ is_active: false, api_key: '', api_secret_enc: Buffer.alloc(0) })
    .where(and(eq(apiKey.id, id), eq(apiKey.user_id, userId)))
    .returning({ id: apiKey.id });

  return rows.length > 0;
}

export function switchToKey(
  raw: DatabaseSync,
  user: string,
  mode: 'demo' | 'live',
  uid: string | null,
  key: string,
  sealed: Buffer,
  spot: boolean,
  futures: boolean,
): void {
  raw.exec('BEGIN IMMEDIATE');
  try {
    const demo = Number(mode === 'demo');
    // Without a UID, only the same key matches. Both fields are empty in the old version.
    const hash = createHash('sha256').update(key).digest('hex');
    const old = raw.prepare(`select id from api_key where user_id = ? and is_testnet = ?
      and (uid = ? or (key_hash = ? and (uid is null or ? is null)) or (uid is null and key_hash is null))
      order by uid is null, key_hash is null, is_active desc, id desc limit 1`).get(user, demo, uid, hash, uid);
    const now = Date.now();
    raw.prepare("update api_key set is_active = 0, api_key = '', api_secret_enc = X'' where user_id = ? and is_active = 1").run(user);
    const values = [uid, hash, key, sealed, Number(spot), Number(futures), now] as const;
    let id = old?.id;
    if (id != null) {
      raw.prepare(`update api_key set uid = coalesce(?, uid), key_hash = ?, api_key = ?, api_secret_enc = ?, can_trade_spot = ?,
        can_trade_futures = ?, updated_at = ?, is_active = 1 where id = ?`).run(...values, id);
    } else {
      id = raw.prepare(`insert into api_key (uid, key_hash, api_key, api_secret_enc, can_trade_spot, can_trade_futures,
        updated_at, user_id, label, is_testnet, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...values, user, mode, demo, now).lastInsertRowid;
    }
    raw.prepare('update signal_bot set api_key_id = ? where user_id = ?').run(id, user);
    raw.exec('COMMIT');
  } catch (err) {
    raw.exec('ROLLBACK');
    throw err;
  }
}

export interface ApiKeyFilter {
  id?: number;
  userId?: string;
  isActive?: boolean;
}

/** Equivalent to legacy query 18871 (no secret returned), `order by id`. */
export async function findKeys(db: Db, f: ApiKeyFilter = {}): Promise<ApiKeyPublicRow[]> {
  const conditions: SQL[] = [];
  if (f.id !== undefined) conditions.push(eq(apiKey.id, f.id));
  if (f.userId !== undefined) conditions.push(eq(apiKey.user_id, f.userId));
  if (f.isActive !== undefined) conditions.push(eq(apiKey.is_active, f.isActive));

  const query = db.select(publicColumns).from(apiKey);
  if (conditions.length > 0) {
    return query.where(and(...conditions)).orderBy(asc(apiKey.id));
  }
  return query.orderBy(asc(apiKey.id));
}

export async function listActiveKeys(db: Db): Promise<ApiKeyPublicRow[]> {
  return db
    .select(publicColumns)
    .from(apiKey)
    .where(eq(apiKey.is_active, true))
    .orderBy(asc(apiKey.id));
}
