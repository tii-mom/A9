-- F-02 & F-03: 订单级 GRAM 退款准备金并发预留表 与 卡类 A9 责任并发预留/托管隔离表
-- 说明：仅包含幂等 CREATE TABLE / CREATE INDEX IF NOT EXISTS，可安全应用于新库及已有生产库升级。

CREATE TABLE IF NOT EXISTS presale_gram_reservations (
  order_id TEXT PRIMARY KEY,
  principal_nano TEXT NOT NULL,
  delivery_gas_nano TEXT NOT NULL,
  refund_gas_nano TEXT NOT NULL,
  total_reserved_nano TEXT NOT NULL,
  status TEXT NOT NULL, -- RESERVED | PAID_ACTIVE | FULFILLED | REFUND_PENDING | REFUNDED | RELEASED
  snapshot_gram_nano TEXT,
  snapshot_basis TEXT, -- total | net_fallback
  snapshot_at INTEGER,
  release_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_presale_gram_resv_status
  ON presale_gram_reservations(status, updated_at);

CREATE TABLE IF NOT EXISTS card_a9_liability_reservations (
  reservation_id TEXT PRIMARY KEY,
  category TEXT NOT NULL, -- MARKET | FUSE | OFFICIAL_CAP | STAKE
  owner_ref TEXT NOT NULL UNIQUE,
  source_wallet TEXT NOT NULL,
  recipient_wallet TEXT,
  amount_a9_raw TEXT NOT NULL,
  escrowed INTEGER NOT NULL DEFAULT 0, -- 1 = 已由合约托管，不重复占用钱包余额
  status TEXT NOT NULL, -- RESERVED | CONFIRMED | REFUND_PENDING | RELEASED | CANCELLED | ESCROWED
  tx_hash TEXT,
  escrow_ref TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_card_a9_liab_wallet_status
  ON card_a9_liability_reservations(source_wallet, status, escrowed);

CREATE INDEX IF NOT EXISTS idx_card_a9_liab_category_status
  ON card_a9_liability_reservations(category, status);
