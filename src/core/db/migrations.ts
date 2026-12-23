/** Apply in order. NEVER change a released step. Append new steps at the end. */
export const MIGRATIONS: string[] = [
  `
CREATE TABLE api_key (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  exchange TEXT NOT NULL DEFAULT 'BINANCE',
  label TEXT NOT NULL,
  api_key TEXT NOT NULL,
  api_secret_enc BLOB NOT NULL,
  can_trade_spot INTEGER NOT NULL DEFAULT 1,
  can_trade_futures INTEGER NOT NULL DEFAULT 0,
  is_testnet INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE signal_bot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  api_key_id INTEGER NOT NULL REFERENCES api_key(id) ON DELETE RESTRICT,
  market_type TEXT NOT NULL DEFAULT 'SPOT',
  is_active INTEGER NOT NULL DEFAULT 1,
  webhook_token TEXT NOT NULL UNIQUE,
  config TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE signal_position (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  signal_bot_id INTEGER REFERENCES signal_bot(id) ON DELETE SET NULL,
  api_key_id INTEGER REFERENCES api_key(id) ON DELETE SET NULL,
  market_type TEXT NOT NULL DEFAULT 'FUTURES',
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  position_side TEXT NOT NULL DEFAULT 'BOTH',
  status TEXT NOT NULL DEFAULT 'OPEN',
  avg_entry_price REAL NOT NULL DEFAULT 0,
  avg_close_price REAL NOT NULL DEFAULT 0,
  total_quantity REAL NOT NULL DEFAULT 0,
  total_amount_usd REAL NOT NULL DEFAULT 0,
  realized_pnl REAL NOT NULL DEFAULT 0,
  realized_pnl_pct REAL NOT NULL DEFAULT 0,
  close_reason TEXT,
  config_snapshot TEXT,
  opened_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;
CREATE INDEX idx_position_bot_symbol_status ON signal_position(signal_bot_id, symbol, status);
CREATE INDEX idx_position_key_status_market ON signal_position(api_key_id, status, market_type);
CREATE TABLE signal_event_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_position_id INTEGER NOT NULL REFERENCES signal_position(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  order_id TEXT,
  price REAL,
  quantity REAL,
  message TEXT,
  raw_payload TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_event_position_created ON signal_event_log(signal_position_id, created_at);
CREATE TABLE received_signal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_key TEXT NOT NULL UNIQUE,
  signal_bot_id INTEGER REFERENCES signal_bot(id) ON DELETE SET NULL,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PROCESSING',
  reason TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_received_bot_symbol ON received_signal(signal_bot_id, symbol, created_at);
CREATE TABLE app_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`,
  `
ALTER TABLE api_key ADD COLUMN uid TEXT;
ALTER TABLE api_key ADD COLUMN key_hash TEXT;
ALTER TABLE received_signal ADD COLUMN api_key_id INTEGER;
UPDATE api_key SET api_key = '', api_secret_enc = X'' WHERE is_active = 0;
`,
];
