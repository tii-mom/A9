-- 0039 — Telegram Web iframe 短时 Bearer 钱包会话。
-- SameSite=Lax Cookie 在 Telegram 第三方 iframe 中不可用，故为 iframe 流程提供内存持有的短时 Bearer。
-- Token 本体绝不入库；只存 SHA-256 哈希、钱包、网络、过期/撤销时间与用途。
ALTER TABLE auth_wallet_sessions ADD COLUMN purpose TEXT NOT NULL DEFAULT 'cookie';
CREATE INDEX IF NOT EXISTS idx_auth_wallet_sessions_purpose_expiry
  ON auth_wallet_sessions(purpose, expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_wallet_sessions_wallet_network
  ON auth_wallet_sessions(wallet_key, network, expires_at);
