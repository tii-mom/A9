-- A9 Protocol v17.3 — 补齐用户市场订单按 created_at DESC 排序的组合索引。
CREATE INDEX IF NOT EXISTS idx_quest_card_listings_seller_created
  ON quest_card_listings(seller_user_id, created_at DESC, listing_id DESC);

CREATE INDEX IF NOT EXISTS idx_quest_card_listings_buyer_created
  ON quest_card_listings(buyer_user_id, created_at DESC, listing_id DESC);
