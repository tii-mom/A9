-- 0040 — 管理端短时会话、失败锁定与已验证操作人审计。
-- A9_ADMIN_TOKEN 仅保留为受控紧急后门；正常写操作使用带 scope/iat/exp/jti 的短时会话。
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
ALTER TABLE admin_audit_logs ADD COLUMN operator_id TEXT;
ALTER TABLE admin_audit_logs ADD COLUMN jti TEXT;
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_operator
  ON admin_audit_logs(operator_id, created_at DESC);
