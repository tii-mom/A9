CREATE INDEX IF NOT EXISTS idx_quest_card_listings_filled_history
  ON quest_card_listings(tier, updated_at DESC, listing_id DESC) WHERE status = 'FILLED';
