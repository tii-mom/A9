-- A9 Protocol — Migration 0020: Quest Card & Secondary Market Hardening
-- Strictly additive migration (0001..0019 remain untouched):
--   1. quest_card_used_tx_hashes: PK-enforced replay protection across market trades (both legs), fusion, official cap & stake verification.
--   2. quest_card_listings columns: bound discount voucher, locked round/timestamp, fee tx hash, payment_submitted guard & reconcile_status.
--   3. quest_card_stake_intents columns: TTL expiry (expires_at) & on-chain baseline_stake_raw for delta verification.
--   4. quest_card_chest_drop_plans: persistent per-(order_id, slot_index) drop plan for half-minted chest card recovery without re-rolling rare drops.
--   5. Market query & active-obligation indexes for SQL pagination and floor-price aggregation.

CREATE TABLE IF NOT EXISTS quest_card_used_tx_hashes (
  tx_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL, -- MARKET_FILL | FUSE | OFFICIAL_CAP | STAKE_VERIFY
  ref_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

ALTER TABLE quest_card_listings ADD COLUMN applied_voucher_id TEXT;
ALTER TABLE quest_card_listings ADD COLUMN locked_round_id INTEGER;
ALTER TABLE quest_card_listings ADD COLUMN locked_at INTEGER;
ALTER TABLE quest_card_listings ADD COLUMN fee_tx_hash TEXT;
ALTER TABLE quest_card_listings ADD COLUMN payment_submitted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quest_card_listings ADD COLUMN reconcile_status TEXT;

ALTER TABLE quest_card_stake_intents ADD COLUMN expires_at INTEGER;
ALTER TABLE quest_card_stake_intents ADD COLUMN baseline_stake_raw TEXT NOT NULL DEFAULT '0';

CREATE TABLE IF NOT EXISTS quest_card_chest_drop_plans (
  order_id TEXT NOT NULL,
  slot_index INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  wallet_key TEXT,
  sku_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  is_bonus INTEGER NOT NULL DEFAULT 0,
  round_id INTEGER,
  enforce_supply_cap INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PLANNED', -- PLANNED | MINTED | SKIPPED_CAP
  card_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, slot_index)
);

CREATE INDEX IF NOT EXISTS idx_quest_card_drop_plans_order_status
  ON quest_card_chest_drop_plans(order_id, status);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_open_tier_price
  ON quest_card_listings(status, tier, CAST(ask_a9_raw AS INTEGER), created_at);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_seller_status
  ON quest_card_listings(seller_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_buyer_status
  ON quest_card_listings(buyer_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_stake_intents_active
  ON quest_card_stake_intents(round_id, status, user_id, wallet_key);
