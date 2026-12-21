-- A9 Protocol v15 — Complete Minimalist D1 / SQLite Schema (fresh install).
-- Existing databases: apply worker/migrations/*.sql in order instead.
-- Covers: v15 round cache, 0-contract promo hot wallet, 0-contract presale hot wallet, warmup & team social.

CREATE TABLE IF NOT EXISTS rounds_cache (
  round_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL,
  target_price_usd_e8 TEXT NOT NULL,
  twap_24h_usd_e8 TEXT NOT NULL,
  stake_open_at INTEGER NOT NULL,
  stake_close_at INTEGER NOT NULL,
  settled_at INTEGER NOT NULL DEFAULT 0,
  total_stake_raw TEXT NOT NULL DEFAULT '0',
  total_weight_raw TEXT NOT NULL DEFAULT '0',
  reward_budget_raw TEXT NOT NULL DEFAULT '0',
  qualified_candles INTEGER NOT NULL DEFAULT 0,
  candle_hash TEXT NOT NULL DEFAULT '0x0',
  immediate_bps INTEGER NOT NULL DEFAULT 0,
  locked_slices INTEGER NOT NULL DEFAULT 0,
  unlocked_slices INTEGER NOT NULL DEFAULT 0,
  burned_slices INTEGER NOT NULL DEFAULT 0,
  locked_total_raw TEXT NOT NULL DEFAULT '0',
  stake_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  early_stake_raw TEXT NOT NULL DEFAULT '0',
  early_window_seconds INTEGER NOT NULL DEFAULT 21600,
  vesting_seconds INTEGER NOT NULL DEFAULT 1209600,
  unlock_model TEXT NOT NULL DEFAULT 'LINEAR_14D',
  fail_early_burn_bps INTEGER NOT NULL DEFAULT 500,
  fail_late_burn_bps INTEGER NOT NULL DEFAULT 1000,
  early_exit_burn_bps INTEGER NOT NULL DEFAULT 1500,
  instant_discount_bps INTEGER NOT NULL DEFAULT 3000
);

CREATE TABLE IF NOT EXISTS round_candles (
  round_id INTEGER NOT NULL,
  candle_index INTEGER NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  twap_price_usd_e8 TEXT NOT NULL,
  qualified INTEGER NOT NULL,
  PRIMARY KEY (round_id, candle_index)
);

CREATE TABLE IF NOT EXISTS promo_balances (
  wallet_address TEXT PRIMARY KEY,
  claimable_raw TEXT NOT NULL DEFAULT '0',
  total_claimed_raw TEXT NOT NULL DEFAULT '0',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS promo_claims (
  claim_id TEXT PRIMARY KEY,
  wallet_address TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  fee_required_nano TEXT NOT NULL,
  memo TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, -- PENDING_FEE | FEE_CONFIRMED | PAYOUT_SENT | COMPLETED | EXPIRED | FAILED
  fee_tx_hash TEXT UNIQUE,
  payout_tx_hash TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS presale_orders (
  order_id TEXT PRIMARY KEY,
  wallet_address TEXT NOT NULL,
  referrer_id TEXT,
  ton_nano TEXT NOT NULL,
  a9_amount_raw TEXT NOT NULL,
  memo TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, -- PENDING_PAYMENT | PAYMENT_CONFIRMED | PAYOUT_PENDING | PAYOUT_SENT | COMPLETED | PAYOUT_RETRY | NEEDS_REVIEW | REFUND_PENDING | REFUND_SENT | REFUNDED | EXPIRED | CANCELLED (legacy: PENDING_TON | PAID_A9 | REFUNDED_FREE | REFUNDED_MINUS_FEE)
  inbound_tx_hash TEXT UNIQUE,
  payout_tx_hash TEXT,
  refund_ton_nano TEXT NOT NULL DEFAULT '0',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  wallet_key TEXT,
  tg_user_id TEXT,
  refund_reason TEXT,
  last_error TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0,
  sku_id TEXT,
  open_mode TEXT NOT NULL DEFAULT 'INSTANT',
  bonus_a9_raw TEXT NOT NULL DEFAULT '0',
  bonus_rolled INTEGER NOT NULL DEFAULT 0,
  checkout_quote_json TEXT CHECK (checkout_quote_json IS NULL OR json_valid(checkout_quote_json))
);

CREATE TRIGGER IF NOT EXISTS presale_orders_checkout_quote_immutable
BEFORE UPDATE OF checkout_quote_json ON presale_orders
FOR EACH ROW WHEN OLD.checkout_quote_json IS NOT NEW.checkout_quote_json
BEGIN SELECT RAISE(ABORT, 'PRESALE_CHECKOUT_QUOTE_IMMUTABLE'); END;


CREATE TABLE IF NOT EXISTS warmup_registrations (
  round_id INTEGER NOT NULL,
  wallet_address TEXT NOT NULL,
  referrer_wallet TEXT,
  valid_invites INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE', -- ACTIVE | CANCELLED
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (round_id, wallet_address)
);

CREATE TABLE IF NOT EXISTS team_groups (
  team_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  captain_wallet TEXT NOT NULL,
  tg_group_handle TEXT,
  tg_chat_id TEXT,
  bind_status TEXT NOT NULL DEFAULT 'unbound', -- unbound | verifying | bound | expired
  member_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  tg_member_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS team_members (
  wallet_address TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  joined_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS referrals (
  subject_key TEXT PRIMARY KEY,
  referrer_id TEXT NOT NULL,
  bound_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS prediction_rounds (
  round_id INTEGER PRIMARY KEY,
  winning_side TEXT NOT NULL, -- PASS | BURN
  actual_qualified INTEGER NOT NULL,
  settled_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS prediction_bets (
  round_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  side TEXT NOT NULL, -- PASS | BURN
  guess_slots INTEGER,
  referrer_id TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | WON_PENDING_ACTIVATION | LOST
  reward_raw TEXT NOT NULL DEFAULT '0',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (round_id, user_id)
);

CREATE TABLE IF NOT EXISTS prediction_rewards (
  user_id TEXT PRIMARY KEY,
  pending_activation_raw TEXT NOT NULL DEFAULT '0',
  activated_raw TEXT NOT NULL DEFAULT '0',
  pending_expires_at INTEGER, -- epoch ms (2 rounds / 48h TTL)
  total_settled INTEGER NOT NULL DEFAULT 0,
  total_won INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_promo_claims_wallet ON promo_claims(wallet_address, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_presale_orders_wallet ON presale_orders(wallet_address, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_warmup_rank ON warmup_registrations(round_id, valid_invites DESC);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id, bound_at DESC);
CREATE INDEX IF NOT EXISTS idx_prediction_round ON prediction_bets(round_id, side);
CREATE INDEX IF NOT EXISTS idx_prediction_referrer ON prediction_bets(round_id, referrer_id);

CREATE INDEX IF NOT EXISTS idx_presale_orders_wallet_key ON presale_orders(wallet_key, created_at DESC);

-- ---------------------------------------------------------------------------
-- P0 (gamification v1, phase 1): server-side identity + recoverable presale state machine.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auth_ton_proof_payloads (
  payload TEXT PRIMARY KEY,
  tg_user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_ton_proof_expiry ON auth_ton_proof_payloads(expires_at);

CREATE TABLE IF NOT EXISTS wallet_bindings (
  tg_user_id TEXT PRIMARY KEY,
  wallet_address TEXT NOT NULL,
  wallet_key TEXT NOT NULL UNIQUE, -- canonical raw "wc:hex"
  bound_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pending_wallet_address TEXT,
  pending_wallet_key TEXT,
  pending_effective_at INTEGER
);

CREATE TABLE IF NOT EXISTS presale_inbound_txs (
  tx_hash TEXT PRIMARY KEY,
  order_id TEXT,
  sender TEXT,
  value_nano TEXT NOT NULL,
  memo TEXT,
  decision TEXT NOT NULL, -- CONFIRM | REFUND | IGNORE_DUST | OTHER_FLOW | ANOMALY | NEEDS_REVIEW
  reason TEXT,
  created_at INTEGER NOT NULL,
  anomaly_status TEXT, -- OPEN | REFUND_QUEUED | CLOSED_NO_REFUND
  refund_to TEXT,
  fault_party TEXT, -- USER | SYSTEM | UNKNOWN (operator decision)
  fee_nano TEXT,
  resolved_by TEXT,
  resolved_at INTEGER,
  resolution_note TEXT,
  to_address TEXT
);
CREATE INDEX IF NOT EXISTS idx_presale_inbound_anomaly ON presale_inbound_txs(decision, anomaly_status, created_at);

CREATE TABLE IF NOT EXISTS presale_payouts (
  payout_id TEXT PRIMARY KEY, -- a9:<orderId> | refund:<inboundTxHash>
  order_id TEXT,
  inbound_tx_hash TEXT,
  kind TEXT NOT NULL, -- A9 | REFUND
  recipient TEXT NOT NULL,
  amount TEXT NOT NULL, -- A9 raw or GRAM nano
  query_id TEXT NOT NULL,
  status TEXT NOT NULL, -- PENDING | BROADCASTING | RETRY | SENT | CONFIRMED | NEEDS_REVIEW
  attempts INTEGER NOT NULL DEFAULT 0,
  ambiguous INTEGER NOT NULL DEFAULT 0,
  tx_hash TEXT UNIQUE,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS presale_referral_credits (
  order_id TEXT PRIMARY KEY, -- one referral reward per completed order
  referrer TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  status TEXT NOT NULL, -- PENDING | CREDITING | CREDITED | NEEDS_REVIEW
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_presale_orders_status ON presale_orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_presale_payouts_status ON presale_payouts(status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_presale_payouts_a9_order
  ON presale_payouts(order_id) WHERE kind = 'A9' AND order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_presale_payouts_refund_inbound
  ON presale_payouts(inbound_tx_hash) WHERE kind = 'REFUND' AND inbound_tx_hash IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Phase 3: Handbook Stamp & Non-Financial Progression System
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_progression (
  user_id TEXT PRIMARY KEY,
  exp INTEGER NOT NULL DEFAULT 0,
  level INTEGER NOT NULL DEFAULT 1,
  checkin_streak INTEGER NOT NULL DEFAULT 0,
  last_checkin_day TEXT, -- UTC 'YYYY-MM-DD'
  total_stamps INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_task_claims (
  user_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  period_key TEXT NOT NULL, -- UTC 'YYYY-MM-DD' for daily stamps, 'ONCE' for achievements
  exp_awarded INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, task_key, period_key)
);

CREATE INDEX IF NOT EXISTS idx_user_task_claims_user_period
  ON user_task_claims(user_id, period_key);

-- ---------------------------------------------------------------------------
-- Telegram Group Broadcast Deduplication (Cloudflare Worker stateless safety)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tg_broadcast_events (
  event_key TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  sent_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tg_broadcast_events_created
  ON tg_broadcast_events(created_at DESC);

-- ---------------------------------------------------------------------------
-- Batch 1: Atomic prediction activation ledger (migration 0008)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS prediction_activations (
  activation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  amount_raw TEXT NOT NULL CHECK (amount_raw != '0'),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_prediction_activations_user
  ON prediction_activations(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prediction_activations_wallet
  ON prediction_activations(wallet_key, created_at DESC);

-- ---------------------------------------------------------------------------
-- Chest Mall & Viral Social Assist System (migration 0009)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_chests (
  chest_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  owner_wallet_key TEXT,
  source TEXT NOT NULL,
  tier TEXT NOT NULL,
  slot_index INTEGER NOT NULL DEFAULT 1,
  order_id TEXT UNIQUE,
  base_a9_raw TEXT NOT NULL DEFAULT '0',
  boost_a9_raw TEXT NOT NULL DEFAULT '0',
  max_boost_a9_raw TEXT NOT NULL DEFAULT '0',
  required_assists INTEGER NOT NULL DEFAULT 2,
  current_assists INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'LOCKED',
  expires_at INTEGER,
  opened_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_chests_owner
  ON user_chests(owner_user_id, source, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_chests_free_slot
  ON user_chests(owner_user_id, tier, slot_index) WHERE source = 'FREE_TIER';

CREATE TABLE IF NOT EXISTS chest_assists (
  chest_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  helper_user_id TEXT NOT NULL,
  helper_wallet_key TEXT NOT NULL,
  assist_day TEXT NOT NULL,
  boost_delta_raw TEXT NOT NULL DEFAULT '0',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chest_id, helper_wallet_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chest_assists_chest_user
  ON chest_assists(chest_id, helper_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chest_assists_owner_helper_wallet
  ON chest_assists(owner_user_id, helper_wallet_key);
CREATE INDEX IF NOT EXISTS idx_chest_assists_helper_day
  ON chest_assists(helper_wallet_key, assist_day);

CREATE TABLE IF NOT EXISTS captain_founding_bonuses (
  team_id TEXT PRIMARY KEY,
  captain_user_id TEXT NOT NULL,
  captain_wallet_key TEXT NOT NULL,
  tg_member_count INTEGER NOT NULL,
  amount_raw TEXT NOT NULL,
  grant_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'CREDITED_PENDING',
  created_at INTEGER NOT NULL,
  tg_chat_id TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_captain_bonus_tg_chat
  ON captain_founding_bonuses(tg_chat_id)
  WHERE tg_chat_id IS NOT NULL AND tg_chat_id != '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_captain_bonus_user
  ON captain_founding_bonuses(captain_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_captain_bonus_wallet
  ON captain_founding_bonuses(captain_wallet_key);

CREATE TABLE IF NOT EXISTS promo_budget_ledger (
  bucket_key TEXT PRIMARY KEY,
  cap_raw TEXT NOT NULL,
  spent_raw TEXT NOT NULL DEFAULT '0',
  updated_at INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO promo_budget_ledger (bucket_key, cap_raw, spent_raw, updated_at) VALUES
  ('presale_promo', '48000000000000000', '0', 0),
  ('free_chest_captain', '100000000000000000', '0', 0),
  ('prediction', '100000000000000000', '0', 0),
  ('warmup', '52000000000000000', '0', 0),
  ('stake_referral', '200000000000000000', '0', 0),
  ('round_airdrop', '50000000000000000', '0', 0);

CREATE TABLE IF NOT EXISTS chest_open_credits (
  chest_id TEXT PRIMARY KEY,
  recipient_key TEXT NOT NULL,
  destination TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  open_token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- W2: Persistent chain scan cursors, idempotent promo payouts & runner heartbeats (migration 0010)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chain_scan_cursors (
  wallet_address TEXT PRIMARY KEY,
  last_lt TEXT NOT NULL,
  last_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS promo_payouts (
  payout_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL UNIQUE,
  wallet_address TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  query_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  ambiguous INTEGER NOT NULL DEFAULT 0,
  tx_hash TEXT UNIQUE,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_promo_payouts_status
  ON promo_payouts(status, created_at);

CREATE TABLE IF NOT EXISTS runner_heartbeats (
  runner_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  network TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  meta_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_runner_heartbeats_role
  ON runner_heartbeats(role, last_seen_at DESC);

-- ---------------------------------------------------------------------------
-- Pre-Round Warm-Up Reservations, Intent Stats & Round Chests (migration 0011)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS warmup_rounds (
  round_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | PAUSED | CLOSED
  planned_open_at INTEGER,
  target_users INTEGER NOT NULL DEFAULT 500,
  chest_base_a9_raw TEXT NOT NULL DEFAULT '300000000000',
  chest_step_a9_raw TEXT NOT NULL DEFAULT '200000000000',
  chest_min_invites INTEGER NOT NULL DEFAULT 2,
  chest_max_invites INTEGER NOT NULL DEFAULT 5,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS warmup_reservations (
  round_id INTEGER NOT NULL,
  tg_user_id TEXT NOT NULL,
  wallet_address TEXT,
  wallet_key TEXT,
  wallet_active INTEGER NOT NULL DEFAULT 0,
  referrer_tg_id TEXT,
  intent_tier TEXT, -- 1000 | 5000 | 20000_plus | watching
  remind_enabled INTEGER NOT NULL DEFAULT 1,
  reminded_at INTEGER,
  raw_invites INTEGER NOT NULL DEFAULT 0,
  valid_invites INTEGER NOT NULL DEFAULT 0,
  counted_for_referrer INTEGER NOT NULL DEFAULT 0,
  valid_counted_for_referrer INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE', -- ACTIVE | CANCELLED
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reward_reservation_epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (round_id, tg_user_id)
);

CREATE TRIGGER warmup_reward_reservation_epoch_update
AFTER UPDATE OF status, wallet_key, wallet_active, referrer_tg_id ON warmup_reservations
WHEN OLD.status IS NOT NEW.status OR OLD.wallet_key IS NOT NEW.wallet_key
  OR OLD.wallet_active IS NOT NEW.wallet_active OR OLD.referrer_tg_id IS NOT NEW.referrer_tg_id
BEGIN
  UPDATE warmup_reservations SET reward_reservation_epoch = reward_reservation_epoch + 1
  WHERE round_id = NEW.round_id AND tg_user_id = NEW.tg_user_id; END;

CREATE UNIQUE INDEX IF NOT EXISTS idx_warmup_res_round_wallet_active
  ON warmup_reservations(round_id, wallet_key)
  WHERE wallet_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_warmup_res_round_rank
  ON warmup_reservations(round_id, status, valid_invites DESC, raw_invites DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_warmup_res_referrer
  ON warmup_reservations(round_id, referrer_tg_id);

CREATE INDEX IF NOT EXISTS idx_warmup_res_remind
  ON warmup_reservations(round_id, status, remind_enabled, reminded_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_chests_warmup_round
  ON user_chests(owner_user_id, slot_index)
  WHERE source = 'WARMUP_ROUND';

-- ---------------------------------------------------------------------------
-- Wave 3: Persistent per-user Telegram DM notification preferences (migration 0013)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_notification_prefs (
  tg_user_id TEXT PRIMARY KEY,
  settlement_push INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_notification_prefs_settlement
  ON user_notification_prefs(settlement_push, updated_at DESC);

-- ---------------------------------------------------------------------------
-- v17.0: 好友通关 8% 返佣账本与每轮等权空投抽奖公示 (migration 0014)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stake_referral_credits (
  credit_id TEXT PRIMARY KEY,
  round_id INTEGER NOT NULL,
  referrer_wallet TEXT NOT NULL,
  referee_wallet TEXT NOT NULL,
  referee_reward_raw TEXT NOT NULL,
  commission_raw TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | CREDITED
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stake_referral_credits_referrer
  ON stake_referral_credits(referrer_wallet, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_stake_referral_credits_round
  ON stake_referral_credits(round_id, status);

CREATE TABLE IF NOT EXISTS round_jackpot_draws (
  round_id INTEGER PRIMARY KEY,
  seed_hash TEXT NOT NULL,
  winner_wallet TEXT NOT NULL,
  prize_raw TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | CREDITED
  created_at INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- v17.0: 返佣与空投链上终局证据快照 (migration 0016)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS v17_round_finality_snapshots (
  round_id INTEGER PRIMARY KEY,
  network TEXT NOT NULL,
  round_controller TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  settled_at INTEGER NOT NULL,
  settlement_tx_hash TEXT NOT NULL,
  candle_hash TEXT NOT NULL,
  total_stake_raw TEXT NOT NULL,
  reward_budget_raw TEXT NOT NULL,
  participant_count INTEGER NOT NULL,
  airdrop_seed_hash TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v17_finality_snapshots_net_rc
  ON v17_round_finality_snapshots(network, round_controller, round_id DESC);

-- ---------------------------------------------------------------------------
-- v17 Actuarial Hardening: Order-level reservations, 48H pending reward vouchers & reconciliation (migration 0017)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS presale_order_reservations (
  order_id TEXT PRIMARY KEY,
  sku_id TEXT,
  base_a9_raw TEXT NOT NULL,
  reserved_bonus_raw TEXT NOT NULL DEFAULT '0',
  settled_bonus_raw TEXT NOT NULL DEFAULT '0',
  released_bonus_raw TEXT NOT NULL DEFAULT '0',
  reserved_referral_raw TEXT NOT NULL DEFAULT '0',
  referral_bps INTEGER NOT NULL DEFAULT 6,
  max_boost_bps INTEGER NOT NULL DEFAULT 0,
  bonus_status TEXT NOT NULL DEFAULT 'RESERVED',
  referral_status TEXT NOT NULL DEFAULT 'NONE',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  legacy_backfilled INTEGER NOT NULL DEFAULT 0,
  snapshot_network TEXT,
  snapshot_jetton_master TEXT,
  snapshot_presale_wallet TEXT,
  snapshot_promo_wallet TEXT,
  snapshot_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  promo_card_tier TEXT,
  promo_card_count INTEGER NOT NULL DEFAULT 0,
  promo_card_status TEXT NOT NULL DEFAULT 'NONE'
);

CREATE INDEX IF NOT EXISTS idx_presale_res_status
  ON presale_order_reservations(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_presale_res_referral_status
  ON presale_order_reservations(referral_status, updated_at);

CREATE TABLE IF NOT EXISTS pending_reward_vouchers (
  voucher_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source_bucket TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  activation_id TEXT,
  legacy_backfilled INTEGER NOT NULL DEFAULT 0,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_vouchers_user_status
  ON pending_reward_vouchers(user_id, status, expires_at_ms);

CREATE INDEX IF NOT EXISTS idx_pending_vouchers_expire
  ON pending_reward_vouchers(status, expires_at_ms);

CREATE TABLE IF NOT EXISTS actuarial_reconciliation_items (
  item_id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  recorded_raw TEXT NOT NULL,
  evidenced_raw TEXT NOT NULL DEFAULT '0',
  unexplained_raw TEXT NOT NULL DEFAULT '0',
  detail_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_actuarial_recon_cat_status
  ON actuarial_reconciliation_items(category, status, created_at);

-- Cache confirmed sender-side debit evidence by chain and JettonWallet.
CREATE TABLE IF NOT EXISTS hot_wallet_payout_debits (
  network TEXT NOT NULL,
  jetton_master TEXT NOT NULL,
  jetton_wallet TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  debit_lt TEXT NOT NULL,
  PRIMARY KEY (network, jetton_master, jetton_wallet, tx_hash)
);

-- 0019..0024: Quest Cards, Market, Stake Signing, Paid Chest Jobs & Durable Paid Intents
CREATE TABLE IF NOT EXISTS quest_cards (
  card_id TEXT PRIMARY KEY,
  serial_no INTEGER,
  owner_user_id TEXT NOT NULL,
  owner_wallet_key TEXT,
  tier TEXT NOT NULL,
  face_value_raw TEXT NOT NULL,
  tradable INTEGER NOT NULL DEFAULT 1,
  fusable INTEGER NOT NULL DEFAULT 1,
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'OWNED',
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
  fee_bps INTEGER NOT NULL DEFAULT 400,
  status TEXT NOT NULL DEFAULT 'OPEN',
  buyer_user_id TEXT,
  buyer_wallet_key TEXT,
  buyer_wallet_address TEXT,
  order_memo TEXT,
  lock_until INTEGER,
  buy_tx_hash TEXT,
  seller_net_a9_raw TEXT,
  team_fee_a9_raw TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  applied_voucher_id TEXT,
  locked_round_id INTEGER,
  locked_at INTEGER,
  fee_tx_hash TEXT,
  payment_submitted INTEGER NOT NULL DEFAULT 0,
  reconcile_status TEXT,
  team_fee_wallet_address TEXT
);

CREATE TRIGGER IF NOT EXISTS trg_quest_card_market_fee_wallet_immutable
BEFORE UPDATE OF team_fee_wallet_address ON quest_card_listings
WHEN OLD.status <> 'OPEN'
  AND NEW.team_fee_wallet_address IS NOT OLD.team_fee_wallet_address
  AND NOT (OLD.status = 'LOCKED' AND NEW.status = 'OPEN' AND NEW.team_fee_wallet_address IS NULL)
BEGIN SELECT RAISE(ABORT, 'MARKET_FEE_WALLET_SNAPSHOT_IMMUTABLE'); END;

CREATE UNIQUE INDEX IF NOT EXISTS idx_quest_card_listings_active_card
  ON quest_card_listings(card_id)
  WHERE status IN ('OPEN', 'LOCKED');

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_market
  ON quest_card_listings(status, tier, created_at);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_filled_history
  ON quest_card_listings(tier, updated_at DESC, listing_id DESC) WHERE status = 'FILLED';

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_lock
  ON quest_card_listings(status, lock_until);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_seller_status
  ON quest_card_listings(seller_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_buyer_status
  ON quest_card_listings(buyer_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_open_exact_price
  ON quest_card_listings(LENGTH(ask_a9_raw), ask_a9_raw, created_at, listing_id)
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_quest_card_open_tier_exact_price
  ON quest_card_listings(tier, LENGTH(ask_a9_raw), ask_a9_raw, created_at, listing_id)
  WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS quest_card_stake_intents (
  intent_id TEXT PRIMARY KEY,
  round_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  card_ids_json TEXT NOT NULL,
  card_count INTEGER NOT NULL,
  free_card_count INTEGER NOT NULL DEFAULT 0,
  highest_tier TEXT NOT NULL,
  total_face_raw TEXT NOT NULL,
  stake_tx_hash TEXT,
  card_verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  baseline_stake_raw TEXT NOT NULL DEFAULT '0',
  signing_prepared_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_quest_stake_intents_user_round
  ON quest_card_stake_intents(user_id, round_id, status);

CREATE INDEX IF NOT EXISTS idx_quest_stake_intents_wallet_round
  ON quest_card_stake_intents(wallet_key, round_id, status);

CREATE INDEX IF NOT EXISTS idx_quest_card_stake_intents_active
  ON quest_card_stake_intents(round_id, status, user_id, wallet_key);

CREATE INDEX IF NOT EXISTS idx_quest_card_stake_reconcile
  ON quest_card_stake_intents(updated_at, intent_id)
  WHERE status = 'PENDING' AND signing_prepared_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stake_queue_review
  ON quest_card_stake_intents(updated_at, intent_id)
  WHERE status = 'REVIEW' AND signing_prepared_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS quest_card_discount_vouchers (
  voucher_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  valid_round_id INTEGER NOT NULL,
  fee_bps INTEGER NOT NULL DEFAULT 200,
  status TEXT NOT NULL DEFAULT 'AVAILABLE',
  used_listing_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_quest_discount_user_round
  ON quest_card_discount_vouchers(user_id, valid_round_id);

CREATE TABLE IF NOT EXISTS round_card_supply_caps (
  round_id INTEGER NOT NULL,
  tier TEXT NOT NULL,
  max_supply INTEGER NOT NULL,
  minted_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (round_id, tier)
);

CREATE TABLE IF NOT EXISTS quest_card_events (
  event_id TEXT PRIMARY KEY,
  card_id TEXT,
  event_type TEXT NOT NULL,
  actor_user_id TEXT,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quest_card_events_card
  ON quest_card_events(card_id, created_at);

CREATE INDEX IF NOT EXISTS idx_quest_card_events_type
  ON quest_card_events(event_type, created_at);

CREATE TABLE IF NOT EXISTS quest_card_used_tx_hashes (
  tx_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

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
  status TEXT NOT NULL DEFAULT 'PLANNED',
  card_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, slot_index)
);

CREATE INDEX IF NOT EXISTS idx_quest_card_drop_plans_order_status
  ON quest_card_chest_drop_plans(order_id, status);

CREATE TABLE IF NOT EXISTS quest_card_chest_jobs (
  order_id TEXT NOT NULL PRIMARY KEY REFERENCES presale_orders(order_id),
  completed_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE', 'NEEDS_REVIEW', 'DEAD_LETTER')),
  last_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  dead_lettered_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_quest_card_chest_jobs_due
  ON quest_card_chest_jobs(status, next_attempt_at, order_id);

CREATE INDEX IF NOT EXISTS idx_quest_card_chest_jobs_lease
  ON quest_card_chest_jobs(status, lease_until, order_id);

CREATE TRIGGER IF NOT EXISTS enqueue_quest_card_chest_job
AFTER UPDATE OF status ON presale_orders
WHEN NEW.status = 'COMPLETED' AND OLD.status <> 'COMPLETED'
BEGIN
  INSERT INTO quest_card_chest_jobs(order_id, completed_at, next_attempt_at)
  VALUES (NEW.order_id, NEW.updated_at, NEW.updated_at)
  ON CONFLICT(order_id) DO NOTHING; END;

CREATE TABLE IF NOT EXISTS quest_card_paid_intents (
  intent_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('FUSE', 'OFFICIAL_CAP')),
  tier TEXT NOT NULL,
  memo TEXT NOT NULL UNIQUE,
  amount_raw TEXT NOT NULL,
  recipient TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  cancelled_at INTEGER,
  last_check_at INTEGER,
  card_ids_json TEXT NOT NULL,
  output_card_id TEXT,
  required_count INTEGER NOT NULL DEFAULT 11,
  recipe_version TEXT NOT NULL DEFAULT 'v1'
);

CREATE INDEX IF NOT EXISTS idx_quest_card_paid_intents_user
  ON quest_card_paid_intents(user_id, created_at DESC);

-- 0025: Promo-to-Quest-Cards v2 quotas, persistent jobs, referral cap & admin alert sentinel
CREATE TABLE IF NOT EXISTS quest_card_promo_quotas (
  channel TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('T1', 'T2', 'T3', 'T4', 'T5')),
  cap_count INTEGER NOT NULL CHECK (cap_count >= 0),
  reserved_count INTEGER NOT NULL DEFAULT 0 CHECK (reserved_count >= 0),
  minted_count INTEGER NOT NULL DEFAULT 0 CHECK (minted_count >= 0),
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel, tier)
);

INSERT OR IGNORE INTO quest_card_promo_quotas (channel, tier, cap_count, reserved_count, minted_count, updated_at) VALUES
  ('CHEST_REFERRAL',   'T1', 200000, 0, 0, 0),
  ('CHEST_REFERRAL',   'T2',  80000, 0, 0, 0),
  ('CHEST_REFERRAL',   'T3',  10000, 0, 0, 0),
  ('CHEST_REFERRAL',   'T4',   1000, 0, 0, 0),
  ('FREE_CHEST',       'T1', 300000, 0, 0, 0),
  ('FREE_CHEST',       'T2',  20000, 0, 0, 0),
  ('FREE_CHEST',       'T3',   1000, 0, 0, 0),
  ('CAPTAIN_FOUNDING', 'T2',  10000, 0, 0, 0),
  ('WARMUP_CHEST',     'T1', 200000, 0, 0, 0),
  ('STAKE_REFERRAL',   'T1', 300000, 0, 0, 0),
  ('STAKE_REFERRAL',   'T2',  50000, 0, 0, 0),
  ('STAKE_REFERRAL',   'T3',   5000, 0, 0, 0),
  ('ROUND_AIRDROP',    'T2',  20000, 0, 0, 0),
  ('ROUND_AIRDROP',    'T3',   2000, 0, 0, 0),
  ('ROUND_AIRDROP',    'T4',    100, 0, 0, 0),
  ('PREDICTION',       'T1', 200000, 0, 0, 0),
  ('PREDICTION',       'T2',  10000, 0, 0, 0);

CREATE TABLE IF NOT EXISTS quest_card_promo_jobs (
  job_id TEXT PRIMARY KEY NOT NULL,
  channel TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  sku_id TEXT,
  cards_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'NEEDS_REVIEW', 'EXHAUSTED')),
  error_detail TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(channel, source_ref)
);

CREATE INDEX IF NOT EXISTS idx_quest_card_promo_jobs_status
  ON quest_card_promo_jobs(status, updated_at, job_id);

CREATE TRIGGER IF NOT EXISTS enqueue_quest_card_promo_referral_job
AFTER UPDATE OF status ON presale_orders
WHEN NEW.status = 'COMPLETED'
  AND OLD.status <> 'COMPLETED'
  AND NEW.referrer_id IS NOT NULL
  AND TRIM(NEW.referrer_id) <> ''
BEGIN
  INSERT INTO quest_card_promo_jobs (
    job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at
  ) VALUES (
    'qcpj_ref_' || NEW.order_id,
    'CHEST_REFERRAL',
    NEW.order_id,
    COALESCE(
      (SELECT wallet_key FROM wallet_bindings
       WHERE tg_user_id = TRIM(NEW.referrer_id) AND pending_wallet_key IS NULL
         AND length(wallet_key) = 66 AND wallet_key GLOB '0:*'
         AND substr(wallet_key, 3) NOT GLOB '*[^0-9a-f]*'),
      TRIM(NEW.referrer_id)
    ),
    COALESCE(
      NEW.sku_id,
      CASE CAST(NEW.ton_nano AS TEXT)
        WHEN '990000000' THEN 'chest_bronze'
        WHEN '4990000000' THEN 'chest_silver'
        WHEN '9990000000' THEN 'chest_gold'
        WHEN '19990000000' THEN 'chest_platinum'
        WHEN '99990000000' THEN 'chest_diamond'
        WHEN '500000000000' THEN 'chest_legendary'
        ELSE NULL
      END
    ),
    CASE COALESCE(
      NEW.sku_id,
      CASE CAST(NEW.ton_nano AS TEXT)
        WHEN '990000000' THEN 'chest_bronze'
        WHEN '4990000000' THEN 'chest_silver'
        WHEN '9990000000' THEN 'chest_gold'
        WHEN '19990000000' THEN 'chest_platinum'
        WHEN '99990000000' THEN 'chest_diamond'
        WHEN '500000000000' THEN 'chest_legendary'
        ELSE ''
      END
    )
      WHEN 'chest_bronze'    THEN '[{"tier":"T1","count":2,"tradable":true,"fusable":true}]'
      WHEN 'chest_silver'    THEN '[{"tier":"T2","count":1,"tradable":true,"fusable":true}]'
      WHEN 'chest_gold'      THEN '[{"tier":"T2","count":2,"tradable":true,"fusable":true}]'
      WHEN 'chest_platinum'  THEN '[{"tier":"T2","count":4,"tradable":true,"fusable":true}]'
      WHEN 'chest_diamond'   THEN '[{"tier":"T3","count":2,"tradable":true,"fusable":true}]'
      WHEN 'chest_legendary' THEN '[{"tier":"T4","count":1,"tradable":true,"fusable":true}]'
      ELSE '[]'
    END,
    'PENDING',
    NULL,
    NEW.updated_at,
    NEW.updated_at
  )
  ON CONFLICT(channel, source_ref) DO NOTHING; END;

CREATE TABLE IF NOT EXISTS admin_alert_state (
  alert_key TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL DEFAULT 'OK' CHECK (status IN ('OK', 'FIRING')),
  last_sent_at INTEGER,
  last_recovered_at INTEGER,
  detail_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS v17_stake_referral_caps (
  round_id INTEGER NOT NULL,
  referrer_key TEXT NOT NULL,
  used_t1_eq INTEGER NOT NULL DEFAULT 0 CHECK (used_t1_eq >= 0 AND used_t1_eq <= 300),
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (round_id, referrer_key)
);

-- Wallet proof challenges, API sessions and permanent referral codes.
CREATE TABLE IF NOT EXISTS auth_wallet_proof_payloads (
  payload TEXT PRIMARY KEY NOT NULL,
  attempt_hash TEXT NOT NULL,
  expected_domain TEXT NOT NULL,
  network TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL,
  session_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_wallet_payload_expiry ON auth_wallet_proof_payloads(expires_at);

CREATE TABLE IF NOT EXISTS auth_wallet_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  wallet_address TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  network TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  purpose TEXT NOT NULL DEFAULT 'cookie',
  tg_user_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_wallet_session_expiry ON auth_wallet_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_wallet_session_revoked ON auth_wallet_sessions(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS referral_short_codes (
  code TEXT PRIMARY KEY NOT NULL CHECK(length(code) = 6),
  wallet_key TEXT NOT NULL,
  network TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(network, wallet_key)
);

CREATE TABLE IF NOT EXISTS wallet_identity_migration_audit (
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  field_name TEXT NOT NULL,
  legacy_user_id TEXT NOT NULL,
  wallet_key TEXT,
  status TEXT NOT NULL,
  PRIMARY KEY (table_name, row_key, field_name)
);

INSERT OR IGNORE INTO quest_card_promo_quotas (channel, tier, cap_count, reserved_count, minted_count, updated_at)
SELECT 'NEWBIE_FREE', 'T1', 300000, 0, COALESCE(SUM(card_count), 0), 0
FROM quest_card_newbie_claims;

-- Admin write-operation audit trail (migration 0027).
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  path TEXT NOT NULL,
  method TEXT NOT NULL,
  actor_hint TEXT,
  client_ip TEXT,
  status_code INTEGER NOT NULL,
  detail_json TEXT,
  created_at INTEGER NOT NULL,
  operator_id TEXT,
  jti TEXT
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created_at ON admin_audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_action ON admin_audit_logs(action, created_at DESC);

-- 付费开箱与出账单活租约、Telegram Webhook 去重与写接口幂等键（迁移 0028）。
CREATE TABLE IF NOT EXISTS runner_leases (
  lease_key TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  lease_epoch INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS telegram_webhook_updates (
  update_id INTEGER PRIMARY KEY NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tg_webhook_updates_received ON telegram_webhook_updates(received_at);

CREATE TABLE IF NOT EXISTS api_idempotency_keys (
  scope TEXT NOT NULL,
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scope, user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_api_idempotency_expiry
  ON api_idempotency_keys(expires_at);

-- 阶段二查询性能复合索引（迁移 0029）。
CREATE INDEX IF NOT EXISTS idx_presale_orders_wallet_status_expires
  ON presale_orders(wallet_key, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_presale_payouts_kind_status_updated
  ON presale_payouts(kind, status, updated_at);

CREATE INDEX IF NOT EXISTS idx_hot_wallet_payout_debits_tx
  ON hot_wallet_payout_debits(tx_hash);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_status_lock_reconcile
  ON quest_card_listings(status, lock_until, payment_submitted, reconcile_status);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_seller_updated
  ON quest_card_listings(seller_user_id, updated_at DESC, listing_id DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_buyer_updated
  ON quest_card_listings(buyer_user_id, updated_at DESC, listing_id DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_seller_created
  ON quest_card_listings(seller_user_id, created_at DESC, listing_id DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_buyer_created
  ON quest_card_listings(buyer_user_id, created_at DESC, listing_id DESC);

CREATE INDEX IF NOT EXISTS idx_auth_wallet_sessions_wallet_net_active
  ON auth_wallet_sessions(wallet_key, network, revoked_at, expires_at);

CREATE INDEX IF NOT EXISTS idx_quest_cards_source_ref
  ON quest_cards(source_kind, source_ref, created_at);

CREATE TABLE warmup_reward_campaigns (
  campaign_id TEXT PRIMARY KEY,
  network TEXT NOT NULL CHECK(network IN ('mainnet','testnet')),
  status TEXT NOT NULL CHECK(status IN ('CLOSED','OPEN')),
  capacity INTEGER NOT NULL CHECK(capacity > 0),
  UNIQUE(campaign_id, network)
);

CREATE TABLE warmup_reward_inventory (
  campaign_id TEXT NOT NULL REFERENCES warmup_reward_campaigns(campaign_id),
  tier TEXT NOT NULL CHECK(tier IN ('T1','T2','T3','T4')),
  initial_count INTEGER NOT NULL CHECK(initial_count >= 0),
  allocated_count INTEGER NOT NULL DEFAULT 0 CHECK(allocated_count BETWEEN 0 AND initial_count),
  PRIMARY KEY(campaign_id, tier)
);

CREATE TABLE warmup_reward_eligibilities (
  eligibility_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  network TEXT NOT NULL,
  round_id INTEGER NOT NULL CHECK(round_id > 0),
  inviter_key TEXT NOT NULL,
  invitee_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('PENDING','CONFIRMED','CANCELLED')),
  prize_tier TEXT CHECK(prize_tier IN ('T1','T2','T3','T4')),
  reservation_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  confirm_after INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(campaign_id, network) REFERENCES warmup_reward_campaigns(campaign_id, network),
  CHECK(inviter_key <> invitee_key),
  CHECK((status = 'CONFIRMED') = (prize_tier IS NOT NULL))
);

CREATE UNIQUE INDEX idx_warmup_reward_invitee_active
  ON warmup_reward_eligibilities(campaign_id, network, invitee_key)
  WHERE status IN ('PENDING','CONFIRMED');
CREATE INDEX idx_warmup_reward_inviter
  ON warmup_reward_eligibilities(campaign_id, network, inviter_key, status, round_id);
CREATE INDEX idx_warmup_reward_pending
  ON warmup_reward_eligibilities(campaign_id, status, confirm_after);
CREATE INDEX idx_warmup_reward_retry
  ON warmup_reward_eligibilities(campaign_id, status, next_attempt_at, updated_at, eligibility_id);

CREATE TABLE quest_card_batch_caps (
  batch_id TEXT NOT NULL,
  pool_key TEXT NOT NULL,
  tier TEXT NOT NULL,
  tradable INTEGER NOT NULL CHECK(tradable IN (0,1)),
  max_supply INTEGER NOT NULL CHECK(max_supply >= 0),
  minted_count INTEGER NOT NULL DEFAULT 0 CONSTRAINT BATCH_SUPPLY_CAP_REACHED CHECK(minted_count BETWEEN 0 AND max_supply),
  start_round INTEGER NOT NULL,
  end_round INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(batch_id, pool_key)
);

INSERT INTO quest_card_batch_caps(batch_id,pool_key,tier,tradable,max_supply,start_round,end_round) VALUES
 ('batch_1','T1_NEWBIE_BOUND','T1',0,1000000,1,10),
 ('batch_1','T1_TRADABLE','T1',1,300000,1,10),
 ('batch_1','T2_TRADABLE','T2',1,50000,1,10),
 ('batch_1','T3_TRADABLE','T3',1,10000,1,10),
 ('batch_1','T4_TRADABLE','T4',1,800,1,10),
 ('batch_1','T5_TRADABLE','T5',1,80,1,10);

-- Include legacy originals in the cap even when they have already been consumed.
UPDATE quest_card_batch_caps SET minted_count = (
 SELECT COUNT(*) FROM quest_cards c WHERE c.source_kind <> 'FUSION'
 AND (CASE WHEN c.tradable=1 THEN c.tier || '_TRADABLE'
           WHEN c.tier='T1' AND c.source_kind='NEWBIE_FREE' THEN 'T1_NEWBIE_BOUND'
           ELSE NULL END)=pool_key
);

CREATE TABLE quest_card_supply_reservations (
  batch_id TEXT NOT NULL,
  pool_key TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK(owner_type IN ('CHEST','WARMUP','WARMUP_POOL')),
  owner_ref TEXT NOT NULL,
  batch_round_id INTEGER NOT NULL CHECK(batch_round_id > 0),
  initial_count INTEGER NOT NULL CHECK(initial_count > 0),
  reserved_count INTEGER NOT NULL CHECK(reserved_count BETWEEN 0 AND initial_count),
  status TEXT NOT NULL CHECK(status IN ('RESERVED','CONSUMED','RELEASED')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK((status = 'RESERVED') = (reserved_count > 0)),
  PRIMARY KEY(batch_id, pool_key, owner_type, owner_ref),
  FOREIGN KEY(batch_id, pool_key) REFERENCES quest_card_batch_caps(batch_id, pool_key)
);
CREATE INDEX idx_card_supply_reservations_active
  ON quest_card_supply_reservations(batch_id, pool_key, status);
CREATE TABLE quest_card_supply_cap_revisions (
  batch_id TEXT PRIMARY KEY,
  network TEXT NOT NULL CHECK(network IN ('mainnet','testnet')),
  payload_json TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL UNIQUE,
  previous_genesis_sha256 TEXT NOT NULL,
  chain_tx_hash TEXT NOT NULL UNIQUE,
  signer_address TEXT NOT NULL,
  anchored_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE quest_card_supply_budgets (
  batch_id TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK(owner_type IN ('CHEST')),
  pool_key TEXT NOT NULL,
  max_count INTEGER NOT NULL CHECK(max_count >= 0),
  PRIMARY KEY(batch_id, owner_type, pool_key),
  FOREIGN KEY(batch_id, pool_key) REFERENCES quest_card_batch_caps(batch_id, pool_key)
);
CREATE INDEX idx_quest_cards_source_tier ON quest_cards(source_kind, tier);
CREATE TRIGGER card_supply_reservation_insert AFTER INSERT ON quest_card_supply_reservations
BEGIN UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id=NEW.batch_id; END;
CREATE TRIGGER card_supply_reservation_update AFTER UPDATE ON quest_card_supply_reservations
BEGIN UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id=NEW.batch_id; END;
CREATE TRIGGER card_supply_reservation_delete AFTER DELETE ON quest_card_supply_reservations
BEGIN UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id=OLD.batch_id; END;

CREATE TABLE quest_card_supply_anchors (
 anchor_id TEXT PRIMARY KEY NOT NULL,
 batch_id TEXT NOT NULL,
 anchor_kind TEXT NOT NULL CHECK(anchor_kind IN ('GENESIS_CAP_COMMITMENT','SUPPLY_SNAPSHOT')),
 snapshot_seq INTEGER NOT NULL CHECK(snapshot_seq >= 0),
 round_id INTEGER,
 payload_json TEXT NOT NULL,
 payload_sha256 TEXT NOT NULL,
 merkle_root TEXT NOT NULL,
 chain_tx_hash TEXT,
 anchor_address TEXT NOT NULL,
 anchored_at INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 UNIQUE(batch_id,snapshot_seq)
);
CREATE INDEX idx_card_supply_anchors_recent ON quest_card_supply_anchors(batch_id,created_at DESC);
CREATE UNIQUE INDEX idx_card_supply_anchor_tx ON quest_card_supply_anchors(chain_tx_hash) WHERE chain_tx_hash IS NOT NULL;

UPDATE quest_card_promo_quotas SET cap_count = 1000000 WHERE channel = 'NEWBIE_FREE' AND tier = 'T1' AND cap_count = 300000;
UPDATE quest_card_promo_quotas SET cap_count = 20000 WHERE channel = 'CHEST_REFERRAL' AND tier = 'T1' AND cap_count = 200000;
UPDATE quest_card_promo_quotas SET cap_count = 8000 WHERE channel = 'CHEST_REFERRAL' AND tier = 'T2' AND cap_count = 80000;
UPDATE quest_card_promo_quotas SET cap_count = 1000 WHERE channel = 'CHEST_REFERRAL' AND tier = 'T3' AND cap_count = 10000;
UPDATE quest_card_promo_quotas SET cap_count = 100 WHERE channel = 'CHEST_REFERRAL' AND tier = 'T4' AND cap_count = 1000;
UPDATE quest_card_promo_quotas SET cap_count = 30000 WHERE channel = 'FREE_CHEST' AND tier = 'T1' AND cap_count = 300000;
UPDATE quest_card_promo_quotas SET cap_count = 2000 WHERE channel = 'FREE_CHEST' AND tier = 'T2' AND cap_count = 20000;
UPDATE quest_card_promo_quotas SET cap_count = 100 WHERE channel = 'FREE_CHEST' AND tier = 'T3' AND cap_count = 1000;
UPDATE quest_card_promo_quotas SET cap_count = 1000 WHERE channel = 'CAPTAIN_FOUNDING' AND tier = 'T2' AND cap_count = 10000;
UPDATE quest_card_promo_quotas SET cap_count = 20000 WHERE channel = 'WARMUP_CHEST' AND tier = 'T1' AND cap_count = 200000;
UPDATE quest_card_promo_quotas SET cap_count = 30000 WHERE channel = 'STAKE_REFERRAL' AND tier = 'T1' AND cap_count = 300000;
UPDATE quest_card_promo_quotas SET cap_count = 5000 WHERE channel = 'STAKE_REFERRAL' AND tier = 'T2' AND cap_count = 50000;
UPDATE quest_card_promo_quotas SET cap_count = 500 WHERE channel = 'STAKE_REFERRAL' AND tier = 'T3' AND cap_count = 5000;
UPDATE quest_card_promo_quotas SET cap_count = 2000 WHERE channel = 'ROUND_AIRDROP' AND tier = 'T2' AND cap_count = 20000;
UPDATE quest_card_promo_quotas SET cap_count = 200 WHERE channel = 'ROUND_AIRDROP' AND tier = 'T3' AND cap_count = 2000;
UPDATE quest_card_promo_quotas SET cap_count = 10 WHERE channel = 'ROUND_AIRDROP' AND tier = 'T4' AND cap_count = 100;
UPDATE quest_card_promo_quotas SET cap_count = 20000 WHERE channel = 'PREDICTION' AND tier = 'T1' AND cap_count = 200000;
UPDATE quest_card_promo_quotas SET cap_count = 1000 WHERE channel = 'PREDICTION' AND tier = 'T2' AND cap_count = 10000;

-- 0035: 第三阶段高频热点与去全表扫描索引
CREATE INDEX IF NOT EXISTS idx_presale_payouts_open_created
  ON presale_payouts(created_at ASC)
  WHERE status IN ('PENDING', 'BROADCASTING', 'RETRY', 'SENT');
CREATE INDEX IF NOT EXISTS idx_presale_orders_completed_boost_unrolled
  ON presale_orders(created_at ASC)
  WHERE status = 'COMPLETED' AND open_mode = 'BOOST' AND bonus_rolled = 0;
CREATE INDEX IF NOT EXISTS idx_presale_orders_completed_wallet
  ON presale_orders(wallet_key)
  WHERE status = 'COMPLETED' AND wallet_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_presale_referral_credits_status_created
  ON presale_referral_credits(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_team_members_team_joined
  ON team_members(team_id, joined_at, wallet_address);
CREATE INDEX IF NOT EXISTS idx_team_groups_bound_chat
  ON team_groups(tg_chat_id, team_id)
  WHERE bind_status = 'bound';
CREATE INDEX IF NOT EXISTS idx_team_groups_bound_created
  ON team_groups(created_at ASC)
  WHERE bind_status = 'bound' AND tg_chat_id IS NOT NULL AND tg_chat_id != '';
CREATE INDEX IF NOT EXISTS idx_api_idempotency_tg_delivery_pending
  ON api_idempotency_keys(idempotency_key, created_at)
  WHERE scope = 'tg_delivery' AND status_code = 0;
CREATE INDEX IF NOT EXISTS idx_quest_card_paid_intents_open_expiry
  ON quest_card_paid_intents(expires_at, last_check_at, intent_id)
  WHERE output_card_id IS NULL AND cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_wallet_bindings_pending_key
  ON wallet_bindings(pending_wallet_key, pending_effective_at)
  WHERE pending_wallet_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quest_card_listings_filled_recent
  ON quest_card_listings(status, updated_at DESC, listing_id DESC)
  WHERE status = 'FILLED';
CREATE INDEX IF NOT EXISTS idx_quest_card_listings_open_exact_price_v2
  ON quest_card_listings(status, LENGTH(ask_a9_raw), ask_a9_raw, created_at, listing_id)
  WHERE status = 'OPEN';

-- 0036: 冲关卡发行公示覆盖索引与强一致版本化快照缓存
CREATE INDEX IF NOT EXISTS idx_quest_cards_transparency_cover
  ON quest_cards(owner_wallet_key, tier, tradable, source_kind, status);
CREATE TABLE IF NOT EXISTS quest_card_transparency_state (
  batch_id TEXT PRIMARY KEY NOT NULL,
  ledger_seq INTEGER NOT NULL DEFAULT 0,
  cached_seq INTEGER NOT NULL DEFAULT -1,
  cached_json TEXT,
  cached_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO quest_card_transparency_state(batch_id, ledger_seq, cached_seq, cached_json, cached_at)
VALUES ('batch_1', 0, -1, NULL, 0);
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_cards_ins AFTER INSERT ON quest_cards BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_cards_upd AFTER UPDATE ON quest_cards BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_cards_del AFTER DELETE ON quest_cards BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_caps_upd AFTER UPDATE ON quest_card_batch_caps BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_anchors_ins AFTER INSERT ON quest_card_supply_anchors BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;
CREATE TRIGGER IF NOT EXISTS trg_qc_transparency_anchors_upd AFTER UPDATE ON quest_card_supply_anchors BEGIN UPDATE quest_card_transparency_state SET ledger_seq = ledger_seq + 1 WHERE batch_id = 'batch_1'; END;

-- 0037: 金库交互记录中心热点查询索引
CREATE INDEX IF NOT EXISTS idx_chest_assists_helper_time
  ON chest_assists(helper_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quest_card_used_tx_ref_purpose
  ON quest_card_used_tx_hashes(ref_id, purpose, created_at);
CREATE INDEX IF NOT EXISTS idx_quest_card_paid_intents_output_kind
  ON quest_card_paid_intents(output_card_id, kind);
CREATE INDEX IF NOT EXISTS idx_quest_card_events_actor_type_time
  ON quest_card_events(actor_user_id, event_type, created_at DESC);

-- 0039: Telegram iframe 短时 Bearer 钱包会话（仅存哈希与用途）。
CREATE INDEX IF NOT EXISTS idx_auth_wallet_sessions_purpose_expiry
  ON auth_wallet_sessions(purpose, expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_wallet_sessions_wallet_network
  ON auth_wallet_sessions(wallet_key, network, expires_at);

-- 0040: 管理端短时会话、失败锁定与已验证操作人审计。
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  operator_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  jti TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expiry ON admin_sessions(expires_at);
CREATE TABLE IF NOT EXISTS admin_auth_failures (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_operator
  ON admin_audit_logs(operator_id, created_at DESC);

-- 0041: 租约 fencing epoch 与 Cron 阶段协调。
CREATE TABLE IF NOT EXISTS cron_stage_leases (
  stage TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cron_stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stage TEXT NOT NULL,
  owner_id TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  status TEXT NOT NULL,
  backlog INTEGER,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_stage_runs_stage_time
  ON cron_stage_runs(stage, started_at DESC);

-- 0042: 热钱包库存游标与服务端支付意图。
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

-- 0043: 生产共享限流计数器（D1，跨实例共享额度）。
CREATE TABLE IF NOT EXISTS rate_limit_counters (
  bucket_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bucket_key, window_start)
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_window
  ON rate_limit_counters(window_start);

-- 0049: F-02 订单级 GRAM 退款准备金预留表 & F-03 卡类 A9 责任并发预留/托管隔离表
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
