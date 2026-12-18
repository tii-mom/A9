-- Migration 0028: 付费开箱任务租约/死信状态、出账单活租约、Webhook 去重与写接口幂等持久化。
DROP TRIGGER IF EXISTS enqueue_quest_card_chest_job;
DROP INDEX IF EXISTS idx_quest_card_chest_jobs_due;

CREATE TABLE quest_card_chest_jobs_v28 (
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

INSERT INTO quest_card_chest_jobs_v28 (
  order_id, completed_at, next_attempt_at, status, last_error, attempts, lease_owner, lease_until, dead_lettered_at
)
SELECT
  order_id, completed_at, next_attempt_at, status, last_error, 0, NULL, NULL, NULL
FROM quest_card_chest_jobs;

DROP TABLE quest_card_chest_jobs;
ALTER TABLE quest_card_chest_jobs_v28 RENAME TO quest_card_chest_jobs;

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

CREATE TABLE IF NOT EXISTS runner_leases (
  lease_key TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_webhook_updates (
  update_id INTEGER PRIMARY KEY NOT NULL,
  received_at INTEGER NOT NULL
);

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
