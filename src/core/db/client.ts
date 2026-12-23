import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { drizzle, type SqliteRemoteDatabase } from 'drizzle-orm/sqlite-proxy';
import { MIGRATIONS } from './migrations.js';
import * as schema from './schema.js';

export type Db = SqliteRemoteDatabase<typeof schema>;

export interface DbClient {
  db: Db;
  raw: DatabaseSync;
  close(): Promise<void>;
}

function migrate(raw: DatabaseSync): void {
  const { user_version: current } = raw.prepare('PRAGMA user_version').get() as { user_version: number };
  if (current > MIGRATIONS.length) {
    throw new Error('Database is newer than this app version; update the app.');
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    raw.exec('BEGIN IMMEDIATE');
    try {
      raw.exec(MIGRATIONS[v]);
      raw.exec(`PRAGMA user_version = ${v + 1}`);
      raw.exec('COMMIT');
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    }
  }
}

/** `file` is a file path or ':memory:' for tests. */
export function createDb(file: string): DbClient {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  // synchronous=FULL: committed writes must survive power loss for duplicate order protection to work.
  raw.exec('PRAGMA secure_delete = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(raw);

  const cache = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let st = cache.get(sql);
    if (!st) {
      st = raw.prepare(sql);
      st.setReturnArrays(true);
      cache.set(sql, st);
    }
    return st;
  };

  const run = (sql: string, params: unknown[], method: string): { rows: any[] } => {
    const st = prepare(sql);
    const args = params as SQLInputValue[];
    if (method === 'run') {
      st.run(...args);
      return { rows: [] };
    }
    if (method === 'get') return { rows: st.get(...args) as unknown as any[] };
    return { rows: st.all(...args) as unknown as any[] };
  };

  const db = drizzle(
    async (sql, params, method) => run(sql, params, method),
    // One transaction with no waits prevents interleaved writes.
    async (queries) => {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const out = queries.map((q) => run(q.sql, q.params, q.method));
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    { schema },
  );

  return {
    db,
    raw,
    async close() {
      cache.clear();
      raw.close();
    },
  };
}
