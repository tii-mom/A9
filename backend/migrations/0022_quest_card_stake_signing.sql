ALTER TABLE quest_card_stake_intents ADD COLUMN signing_prepared_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_quest_card_stake_reconcile
  ON quest_card_stake_intents(updated_at, intent_id)
  WHERE status = 'PENDING' AND signing_prepared_at IS NOT NULL;
