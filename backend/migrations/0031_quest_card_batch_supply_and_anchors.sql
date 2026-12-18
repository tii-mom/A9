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
