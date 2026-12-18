-- 0034: 为定时清理热点表补齐索引，彻底消除 100,000+ 行规模下的全表扫描。
CREATE INDEX IF NOT EXISTS idx_auth_wallet_session_revoked
  ON auth_wallet_sessions(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_auth_ton_proof_expiry
  ON auth_ton_proof_payloads(expires_at);

CREATE INDEX IF NOT EXISTS idx_tg_webhook_updates_received
  ON telegram_webhook_updates(received_at);
