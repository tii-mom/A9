-- 0043 — 生产共享限流计数器（D1 作为跨 isolate / 跨实例的共享额度存储）。
-- 每行是一个 (窗口起点, 分桶 key) 的固定窗口计数；两个 Worker 实例绑定同一 D1 即共享同一额度。
CREATE TABLE IF NOT EXISTS rate_limit_counters (
  bucket_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bucket_key, window_start)
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_window
  ON rate_limit_counters(window_start);
