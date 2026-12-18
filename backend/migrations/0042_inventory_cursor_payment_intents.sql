-- 0042 — 热钱包库存 keyset 游标与服务端口令意图（intentId）落库。
CREATE TABLE IF NOT EXISTS hot_wallet_inventory_cursors (
  scope TEXT PRIMARY KEY NOT NULL,
  last_created_at INTEGER NOT NULL DEFAULT 0,
  last_payout_id TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wallet_payment_intents (
  intent_id TEXT PRIMARY KEY NOT NULL,
  wallet_key TEXT NOT NULL,
  network TEXT NOT NULL,
  action TEXT NOT NULL,
  target_address TEXT NOT NULL,
  amount TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER,
  status TEXT NOT NULL DEFAULT 'PENDING'
);
CREATE INDEX IF NOT EXISTS idx_wallet_payment_intents_expiry
  ON wallet_payment_intents(expires_at);
CREATE INDEX IF NOT EXISTS idx_wallet_payment_intents_wallet
  ON wallet_payment_intents(wallet_key, network, created_at DESC);
