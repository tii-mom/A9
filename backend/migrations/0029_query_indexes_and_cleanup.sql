-- A9 Protocol v17.3 — 阶段二查询性能复合索引与冗余旧索引清理。
DROP INDEX IF EXISTS idx_quest_card_listings_open_tier_price;

CREATE INDEX IF NOT EXISTS idx_presale_orders_wallet_status_expires
  ON presale_orders(wallet_key, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_presale_payouts_kind_status_updated
  ON presale_payouts(kind, status, updated_at);

CREATE INDEX IF NOT EXISTS idx_hot_wallet_payout_debits_tx
  ON hot_wallet_payout_debits(tx_hash);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_status_lock_reconcile
  ON quest_card_listings(status, lock_until, payment_submitted, reconcile_status);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_seller_updated
  ON quest_card_listings(seller_user_id, updated_at DESC, listing_id DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_buyer_updated
  ON quest_card_listings(buyer_user_id, updated_at DESC, listing_id DESC);

CREATE INDEX IF NOT EXISTS idx_auth_wallet_sessions_wallet_net_active
  ON auth_wallet_sessions(wallet_key, network, revoked_at, expires_at);

CREATE INDEX IF NOT EXISTS idx_quest_cards_source_ref
  ON quest_cards(source_kind, source_ref, created_at);
