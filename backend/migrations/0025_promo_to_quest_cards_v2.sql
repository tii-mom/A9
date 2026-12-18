-- 0025_promo_to_quest_cards_v2.sql
-- A9 推广体系全切冲关卡 + 四级阶梯合成升级 + 一人值守告警哨兵

-- 1. 渠道 × 卡档额度表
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

-- 2. 推广发卡持久任务表（按 (channel, source_ref) 唯一去重）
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

-- 订单完成时在同事务自动落盘 CHEST_REFERRAL 返佣发卡任务（独立于 0023 买家掉卡任务）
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
    TRIM(NEW.referrer_id),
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

-- 3. 管理员告警状态表（并发占位、30 分钟限频与恢复通知）
CREATE TABLE IF NOT EXISTS admin_alert_state (
  alert_key TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL DEFAULT 'OK' CHECK (status IN ('OK', 'FIRING')),
  last_sent_at INTEGER,
  last_recovered_at INTEGER,
  detail_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- 4. 合成付款单配方兼容字段 + 购箱返佣卡预留跟踪 + 存量卡 fusable 补齐
ALTER TABLE quest_card_paid_intents ADD COLUMN required_count INTEGER NOT NULL DEFAULT 11;
ALTER TABLE quest_card_paid_intents ADD COLUMN recipe_version TEXT NOT NULL DEFAULT 'v1';

ALTER TABLE presale_order_reservations ADD COLUMN promo_card_tier TEXT;
ALTER TABLE presale_order_reservations ADD COLUMN promo_card_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE presale_order_reservations ADD COLUMN promo_card_status TEXT NOT NULL DEFAULT 'NONE';

UPDATE quest_cards SET fusable = 1 WHERE tier = 'T1' AND source_kind = 'NEWBIE_FREE' AND fusable = 0;
UPDATE quest_cards SET fusable = 1 WHERE tier IN ('T3', 'T4') AND tradable = 1 AND fusable = 0;

-- 5. 通关锁仓返佣单轮每邀请人并发上限表（3×T3 = 300 T1 等值硬上限，供单事务原子扣减）
CREATE TABLE IF NOT EXISTS v17_stake_referral_caps (
  round_id INTEGER NOT NULL,
  referrer_key TEXT NOT NULL,
  used_t1_eq INTEGER NOT NULL DEFAULT 0 CHECK (used_t1_eq >= 0 AND used_t1_eq <= 300),
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (round_id, referrer_key)
);

-- 6. 存量切换前已完成（COMPLETED）且旧返佣仍为 PENDING 的订单自动回填至 quest_card_promo_jobs，防止旧返佣卡死
INSERT OR IGNORE INTO quest_card_promo_jobs (
  job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at
)
SELECT
  'qcpj_ref_' || o.order_id,
  'CHEST_REFERRAL',
  o.order_id,
  TRIM(COALESCE(NULLIF(TRIM(o.referrer_id), ''), rc.referrer)),
  COALESCE(
    o.sku_id,
    CASE CAST(o.ton_nano AS TEXT)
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
    o.sku_id,
    CASE CAST(o.ton_nano AS TEXT)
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
  CASE WHEN COALESCE(
    o.sku_id,
    CASE CAST(o.ton_nano AS TEXT)
      WHEN '990000000' THEN 'chest_bronze'
      WHEN '4990000000' THEN 'chest_silver'
      WHEN '9990000000' THEN 'chest_gold'
      WHEN '19990000000' THEN 'chest_platinum'
      WHEN '99990000000' THEN 'chest_diamond'
      WHEN '500000000000' THEN 'chest_legendary'
      ELSE NULL
    END
  ) IN ('chest_bronze', 'chest_silver', 'chest_gold', 'chest_platinum', 'chest_diamond', 'chest_legendary')
    THEN 'PENDING'
    ELSE 'NEEDS_REVIEW'
  END,
  CASE WHEN COALESCE(
    o.sku_id,
    CASE CAST(o.ton_nano AS TEXT)
      WHEN '990000000' THEN 'chest_bronze'
      WHEN '4990000000' THEN 'chest_silver'
      WHEN '9990000000' THEN 'chest_gold'
      WHEN '19990000000' THEN 'chest_platinum'
      WHEN '99990000000' THEN 'chest_diamond'
      WHEN '500000000000' THEN 'chest_legendary'
      ELSE NULL
    END
  ) IN ('chest_bronze', 'chest_silver', 'chest_gold', 'chest_platinum', 'chest_diamond', 'chest_legendary')
    THEN NULL
    ELSE 'UNKNOWN_SKU_OR_EMPTY_CARDS'
  END,
  o.updated_at,
  o.updated_at
FROM presale_orders o
LEFT JOIN presale_referral_credits rc ON rc.order_id = o.order_id
WHERE o.status = 'COMPLETED'
  AND (rc.status = 'PENDING' OR (rc.order_id IS NULL AND o.referrer_id IS NOT NULL AND TRIM(o.referrer_id) <> ''));

UPDATE presale_referral_credits
SET status = CASE
  WHEN EXISTS (
    SELECT 1 FROM quest_card_promo_jobs j
    WHERE j.channel = 'CHEST_REFERRAL' AND j.source_ref = presale_referral_credits.order_id AND j.status = 'PENDING'
  ) THEN 'MIGRATED_TO_QUEST_CARDS'
  ELSE 'NEEDS_REVIEW'
END
WHERE status = 'PENDING'
  AND EXISTS (
    SELECT 1 FROM presale_orders o WHERE o.order_id = presale_referral_credits.order_id AND o.status = 'COMPLETED'
  );
