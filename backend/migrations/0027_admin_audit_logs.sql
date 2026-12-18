-- 0027 — 管理写操作审计日志（admin_audit_logs）。
-- 目的：为管理端写操作与鉴权失败留下可追溯记录，同时避免记录任何凭证或敏感请求体。
-- 设计要点：
--   * detail_json 只由服务端按允许字段清单组装，绝不透传原始 body / header / cookie；
--   * created_at 与全站一致，使用 Unix 秒；
--   * client_ip 只写入平台可信头（cf-connecting-ip）提供的数据；
--   * 索引按时间倒序查询单列建立，不影响任何资金表。

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  path TEXT NOT NULL,
  method TEXT NOT NULL,
  actor_hint TEXT,
  client_ip TEXT,
  status_code INTEGER NOT NULL,
  detail_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created_at ON admin_audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_action ON admin_audit_logs(action, created_at DESC);
