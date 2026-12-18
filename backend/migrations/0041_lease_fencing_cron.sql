-- 0041 — 热钱包租约 fencing 单调递增 epoch 与 Cron 阶段租约/执行记录。
ALTER TABLE runner_leases ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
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
