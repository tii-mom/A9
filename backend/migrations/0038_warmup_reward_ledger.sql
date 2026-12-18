ALTER TABLE warmup_reservations ADD COLUMN reward_reservation_epoch INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER warmup_reward_reservation_epoch_update
AFTER UPDATE OF status, wallet_key, wallet_active, referrer_tg_id ON warmup_reservations
WHEN OLD.status IS NOT NEW.status OR OLD.wallet_key IS NOT NEW.wallet_key
  OR OLD.wallet_active IS NOT NEW.wallet_active OR OLD.referrer_tg_id IS NOT NEW.referrer_tg_id
BEGIN
  UPDATE warmup_reservations SET reward_reservation_epoch = reward_reservation_epoch + 1
  WHERE round_id = NEW.round_id AND tg_user_id = NEW.tg_user_id; END;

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
CREATE TRIGGER card_supply_reservation_insert AFTER INSERT ON quest_card_supply_reservations
BEGIN UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id=NEW.batch_id; END;
CREATE TRIGGER card_supply_reservation_update AFTER UPDATE ON quest_card_supply_reservations
BEGIN UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id=NEW.batch_id; END;
CREATE TRIGGER card_supply_reservation_delete AFTER DELETE ON quest_card_supply_reservations
BEGIN UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id=OLD.batch_id; END;

-- 渠道硬上限：宝箱买家掉落的批次预算（由发行上限存证激活时写入，未写入前保持原有行为）。
CREATE TABLE quest_card_supply_budgets (
  batch_id TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK(owner_type IN ('CHEST')),
  pool_key TEXT NOT NULL,
  max_count INTEGER NOT NULL CHECK(max_count >= 0),
  PRIMARY KEY(batch_id, owner_type, pool_key),
  FOREIGN KEY(batch_id, pool_key) REFERENCES quest_card_batch_caps(batch_id, pool_key)
);
CREATE INDEX idx_quest_cards_source_tier ON quest_cards(source_kind, tier);
