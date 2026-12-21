-- F-09: bind verified Telegram user id to each wallet auth session token
ALTER TABLE auth_wallet_sessions ADD COLUMN tg_user_id TEXT;
