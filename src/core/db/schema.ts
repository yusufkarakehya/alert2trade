import { randomBytes } from 'node:crypto';
import { customType, index, integer, blob, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** Number rounded to fixed decimal places (SQLite lacks true NUMERIC(p,s)). */
const decimal = (name: string, scale: number) =>
  customType<{ data: number; driverData: number }>({
    dataType: () => 'real',
    toDriver: (v) => Number(Number(v).toFixed(scale)),
    fromDriver: (v) => Number(v),
  })(name);

const id = () => integer('id').primaryKey({ autoIncrement: true });
const bool = (name: string) => integer(name, { mode: 'boolean' }).notNull();
const time = (name: string) => integer(name, { mode: 'timestamp_ms' });
const createdAt = (name = 'created_at') => time(name).notNull().$defaultFn(() => new Date());
const updatedAt = () =>
  time('updated_at')
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date());

export const apiKey = sqliteTable('api_key', {
  id: id(),
  user_id: text('user_id').notNull(),
  exchange: text('exchange').notNull().default('BINANCE'),
  label: text('label').notNull(),
  uid: text('uid'),
  key_hash: text('key_hash'),
  api_key: text('api_key').notNull(),
  /** Encrypted secret: Ed25519 private key (PEM) or HMAC secret. */
  api_secret_enc: blob('api_secret_enc', { mode: 'buffer' }).notNull(),
  can_trade_spot: bool('can_trade_spot').default(true),
  can_trade_futures: bool('can_trade_futures').default(false),
  is_testnet: bool('is_testnet').default(true),
  is_active: bool('is_active').default(true),
  created_at: createdAt(),
  updated_at: updatedAt(),
});

export const signalBot = sqliteTable('signal_bot', {
  id: id(),
  user_id: text('user_id').notNull(),
  name: text('name').notNull(),
  api_key_id: integer('api_key_id')
    .notNull()
    .references(() => apiKey.id, { onDelete: 'restrict' }),
  market_type: text('market_type').notNull().default('SPOT'),
  is_active: bool('is_active').default(true),
  webhook_token: text('webhook_token')
    .notNull()
    .unique()
    .$defaultFn(() => randomBytes(16).toString('hex')),
  config: text('config', { mode: 'json' })
    .$type<Record<string, unknown>>()
    .notNull()
    .$defaultFn(() => ({})),
  created_at: createdAt(),
  updated_at: updatedAt(),
});

export const signalPosition = sqliteTable(
  'signal_position',
  {
    id: id(),
    user_id: text('user_id').notNull(),
    signal_bot_id: integer('signal_bot_id').references(() => signalBot.id, { onDelete: 'set null' }),
    api_key_id: integer('api_key_id').references(() => apiKey.id, { onDelete: 'set null' }),
    market_type: text('market_type').notNull().default('FUTURES'),
    symbol: text('symbol').notNull(),
    side: text('side').notNull(),
    position_side: text('position_side').notNull().default('BOTH'),
    status: text('status').notNull().default('OPEN'),
    avg_entry_price: decimal('avg_entry_price', 8).notNull().default(0),
    avg_close_price: decimal('avg_close_price', 8).notNull().default(0),
    total_quantity: decimal('total_quantity', 8).notNull().default(0),
    total_amount_usd: decimal('total_amount_usd', 4).notNull().default(0),
    realized_pnl: decimal('realized_pnl', 4).notNull().default(0),
    realized_pnl_pct: decimal('realized_pnl_pct', 4).notNull().default(0),
    close_reason: text('close_reason'),
    config_snapshot: text('config_snapshot', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    opened_at: createdAt('opened_at'),
    updated_at: updatedAt(),
    closed_at: time('closed_at'),
  },
  (t) => [
    index('idx_position_bot_symbol_status').on(t.signal_bot_id, t.symbol, t.status),
    index('idx_position_key_status_market').on(t.api_key_id, t.status, t.market_type),
  ],
);

export const signalEventLog = sqliteTable(
  'signal_event_log',
  {
    id: id(),
    signal_position_id: integer('signal_position_id')
      .notNull()
      .references(() => signalPosition.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    event_type: text('event_type').notNull(),
    order_id: text('order_id'),
    price: decimal('price', 8),
    quantity: decimal('quantity', 8),
    message: text('message'),
    raw_payload: text('raw_payload', { mode: 'json' }).$type<unknown>(),
    created_at: createdAt(),
  },
  (t) => [index('idx_event_position_created').on(t.signal_position_id, t.created_at)],
);

/** Record every incoming signal BEFORE ordering. Unique `message_key` prevents duplicate processing. */
export const receivedSignal = sqliteTable('received_signal', {
  id: id(),
  api_key_id: integer('api_key_id'),
  message_key: text('message_key').notNull().unique(),
  signal_bot_id: integer('signal_bot_id').references(() => signalBot.id, { onDelete: 'set null' }),
  symbol: text('symbol').notNull(),
  action: text('action').notNull(),
  side: text('side').notNull().default(''),
  /** PROCESSING | DONE | REJECTED (no order sent) | FAILED | UNKNOWN (order outcome unknown) */
  status: text('status').notNull().default('PROCESSING'),
  reason: text('reason'),
  created_at: createdAt(),
});

export const appSetting = sqliteTable('app_setting', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<unknown>().notNull(),
});
