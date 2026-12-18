CREATE INDEX IF NOT EXISTS idx_stake_queue_review
  ON quest_card_stake_intents(updated_at, intent_id)
  WHERE status = 'REVIEW' AND signing_prepared_at IS NOT NULL;
