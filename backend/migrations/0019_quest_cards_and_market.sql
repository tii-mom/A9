-- Migration 0019: A9 Quest Cards (5-Tier Non-Principal Entry Pass), 11-to-1 Fusion,
-- 3-Slot Stake Intents (card_verified), Round T4/T5 Supply Caps & A9-Priced Secondary Market.
-- Strictly additive: does not alter 0001..0018 or locked v17 contracts.

CREATE TABLE IF NOT EXISTS quest_cards (
  card_id TEXT PRIMARY KEY,
  serial_no INTEGER,                                 -- Global unique serial for T4 / T5 (NULL for T1-T3)
  owner_user_id TEXT NOT NULL,
  owner_wallet_key TEXT,
  tier TEXT NOT NULL,                                -- T1 | T2 | T3 | T4 | T5
  face_value_raw TEXT NOT NULL,                      -- BigInt nano A9 (100 / 1,000 / 10,000 / 100,000 / 1,000,000 A9)
  tradable INTEGER NOT NULL DEFAULT 1,               -- 0 = bound/non-tradable (newbie free / official cap), 1 = tradable
  fusable INTEGER NOT NULL DEFAULT 1,                -- 0 = non-fusable (newbie free / T3 / T4 / T5), 1 = fusable
  source_kind TEXT NOT NULL,                         -- NEWBIE_FREE | CHEST | FUSION | OFFICIAL_CAP | EVENT
  source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'OWNED',              -- OWNED | LISTED | LOCKED_IN_ROUND | CONSUMED | FUSED_BURNED
  locked_round_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quest_cards_owner_status
  ON quest_cards(owner_user_id, status, tier);

CREATE INDEX IF NOT EXISTS idx_quest_cards_wallet_status
  ON quest_cards(owner_wallet_key, status, tier);

CREATE UNIQUE INDEX IF NOT EXISTS idx_quest_cards_tier_serial
  ON quest_cards(tier, serial_no)
  WHERE serial_no IS NOT NULL;

CREATE TABLE IF NOT EXISTS quest_card_newbie_claims (
  user_id TEXT PRIMARY KEY,
  wallet_key TEXT,
  card_count INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quest_card_listings (
  listing_id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  seller_user_id TEXT NOT NULL,
  seller_wallet_key TEXT NOT NULL,
  seller_wallet_address TEXT NOT NULL,
  tier TEXT NOT NULL,
  face_value_raw TEXT NOT NULL,
  ask_a9_raw TEXT NOT NULL,
  fee_bps INTEGER NOT NULL DEFAULT 400,              -- 400 = 4% to teamWallet; 200 = 2% with 3-slot discount voucher
  status TEXT NOT NULL DEFAULT 'OPEN',               -- OPEN | LOCKED | FILLED | CANCELLED
  buyer_user_id TEXT,
  buyer_wallet_key TEXT,
  buyer_wallet_address TEXT,
  order_memo TEXT,
  lock_until INTEGER,
  buy_tx_hash TEXT,
  seller_net_a9_raw TEXT,
  team_fee_a9_raw TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_quest_card_listings_active_card
  ON quest_card_listings(card_id)
  WHERE status IN ('OPEN', 'LOCKED');

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_market
  ON quest_card_listings(status, tier, created_at);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_lock
  ON quest_card_listings(status, lock_until);

CREATE TABLE IF NOT EXISTS quest_card_stake_intents (
  intent_id TEXT PRIMARY KEY,
  round_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  card_ids_json TEXT NOT NULL,                       -- JSON array of 1..3 card_ids
  card_count INTEGER NOT NULL,
  free_card_count INTEGER NOT NULL DEFAULT 0,
  highest_tier TEXT NOT NULL,
  total_face_raw TEXT NOT NULL,
  stake_tx_hash TEXT,
  card_verified INTEGER NOT NULL DEFAULT 0,          -- 1 once on-chain StakeTicket/tx matched
  status TEXT NOT NULL DEFAULT 'PENDING',            -- PENDING | VERIFIED | EXPIRED | CANCELLED
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quest_stake_intents_user_round
  ON quest_card_stake_intents(user_id, round_id, status);

CREATE INDEX IF NOT EXISTS idx_quest_stake_intents_wallet_round
  ON quest_card_stake_intents(wallet_key, round_id, status);

CREATE TABLE IF NOT EXISTS quest_card_discount_vouchers (
  voucher_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  valid_round_id INTEGER NOT NULL,
  fee_bps INTEGER NOT NULL DEFAULT 200,              -- 200 = 2% half-price market fee
  status TEXT NOT NULL DEFAULT 'AVAILABLE',          -- AVAILABLE | USED | EXPIRED
  used_listing_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_quest_discount_user_round
  ON quest_card_discount_vouchers(user_id, valid_round_id);

CREATE TABLE IF NOT EXISTS round_card_supply_caps (
  round_id INTEGER NOT NULL,
  tier TEXT NOT NULL,                                -- T4 | T5
  max_supply INTEGER NOT NULL,
  minted_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (round_id, tier)
);

CREATE TABLE IF NOT EXISTS quest_card_events (
  event_id TEXT PRIMARY KEY,
  card_id TEXT,
  event_type TEXT NOT NULL,                          -- MINT | NEWBIE_CLAIM | FUSE | LIST | CANCEL | LOCK | FILL | STAKE_INTENT | STAKE_VERIFIED | OFFICIAL_CAP | REFUND_QUEUE
  actor_user_id TEXT,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quest_card_events_card
  ON quest_card_events(card_id, created_at);

CREATE INDEX IF NOT EXISTS idx_quest_card_events_type
  ON quest_card_events(event_type, created_at);
