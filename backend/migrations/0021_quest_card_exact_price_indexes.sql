CREATE INDEX IF NOT EXISTS idx_quest_card_open_exact_price
  ON quest_card_listings(LENGTH(ask_a9_raw), ask_a9_raw, created_at, listing_id)
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_quest_card_open_tier_exact_price
  ON quest_card_listings(tier, LENGTH(ask_a9_raw), ask_a9_raw, created_at, listing_id)
  WHERE status = 'OPEN';
