import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../../src/core/db/migrations.js';
import { createDb } from '../../src/core/db/client.js';
import { createKey, getCreds, switchToKey } from '../../src/core/db/repos/apiKeys.js';
import { createBot, getBotByToken } from '../../src/core/db/repos/bots.js';
import { createPosition, findPositions, sumRealizedPnlSince, updatePosition } from '../../src/core/db/repos/positions.js';
import { getSettings, setSetting } from '../../src/core/db/repos/settings.js';

const dir = mkdtempSync(path.join(tmpdir(), 'sb-db-'));
const box = { seal: (s: string) => Buffer.from(s).reverse(), open: (b: Buffer) => Buffer.from(b).reverse().toString() };
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('records are unchanged after the file is closed and reopened', async () => {
  const file = path.join(dir, 'a', 'app.db');
  let c = createDb(file);
  expect(c.raw.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
  expect(c.raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  const key = await createKey(c.db, box, { user_id: 'u', label: 'l', api_key: 'k', api_secret: 'gizli' });
  const bot = await createBot(c.db, { user_id: 'u', name: 'b', api_key_id: key.id, config: { open: { amount: '10' } } });
  const pos = await createPosition(c.db, {
    user_id: 'u', signal_bot_id: bot.id, api_key_id: key.id, symbol: 'BTCUSDT', side: 'BUY',
    total_quantity: 0.1 + 0.2, config_snapshot: { open: { timeout: 1 } }, opened_at: new Date(Date.now() - 120_000),
  });
  await setSetting(c.db, 'tradingStopped', true);
  await c.close();

  c = createDb(file);
  expect(await getCreds(c.db, key.id, box)).toMatchObject({ apiSecret: 'gizli', isTestnet: true, isActive: true });
  expect(key.can_trade_futures).toBe(false);
  expect((await getBotByToken(c.db, bot.webhook_token))?.config).toEqual({ open: { amount: '10' } });
  expect(await getSettings(c.db)).toEqual({ tradingStopped: true, futuresEnabled: false });
  const [row] = await findPositions(c.db, { openTimeoutExceeded: true });
  expect(row).toEqual({ ...pos, total_quantity: 0.3 });

  await updatePosition(c.db, pos.id, { status: 'CLOSED', realized_pnl: -1.23456 });
  expect(await sumRealizedPnlSince(c.db, bot.id, new Date(Date.now() - 1000))).toBe(-1.2346);
  await c.close();
});

it('in an old database the first UID takes over the same row', async () => {
  const file = path.join(dir, 'old.db');
  const raw = new DatabaseSync(file);
  raw.exec(MIGRATIONS[0]);
  raw.exec("PRAGMA user_version = 1; insert into api_key(id,user_id,label,api_key,api_secret_enc,created_at,updated_at) values (7,'u','demo','old',X'01',0,0)");
  raw.close();
  const c = createDb(file);
  try {
    switchToKey(c.raw, 'u', 'demo', '123', 'new', box.seal('secret'), true, false);
    expect(c.raw.prepare('select id, uid, api_key from api_key').all()).toEqual([{ id: 7, uid: '123', api_key: 'new' }]);
  } finally {
    await c.close();
  }
});
