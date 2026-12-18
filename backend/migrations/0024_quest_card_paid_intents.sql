CREATE TABLE quest_card_paid_intents (
  intent_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('FUSE', 'OFFICIAL_CAP')),
  tier TEXT NOT NULL,
  memo TEXT NOT NULL UNIQUE,
  amount_raw TEXT NOT NULL,
  recipient TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  cancelled_at INTEGER,
  last_check_at INTEGER,
  card_ids_json TEXT NOT NULL,
  output_card_id TEXT
);
CREATE INDEX idx_quest_card_paid_intents_user ON quest_card_paid_intents(user_id, created_at DESC);
