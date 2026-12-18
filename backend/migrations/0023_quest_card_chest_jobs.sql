CREATE TABLE quest_card_chest_jobs (
  order_id TEXT NOT NULL PRIMARY KEY REFERENCES presale_orders(order_id),
  completed_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE', 'NEEDS_REVIEW')),
  last_error TEXT
);

CREATE INDEX idx_quest_card_chest_jobs_due
  ON quest_card_chest_jobs(status, next_attempt_at, order_id);

-- Capture only new paid completions. Older orders require separate reconciliation.
CREATE TRIGGER enqueue_quest_card_chest_job
AFTER UPDATE OF status ON presale_orders
WHEN NEW.status = 'COMPLETED' AND OLD.status <> 'COMPLETED'
BEGIN
  INSERT INTO quest_card_chest_jobs(order_id, completed_at, next_attempt_at)
  VALUES (NEW.order_id, NEW.updated_at, NEW.updated_at)
  ON CONFLICT(order_id) DO NOTHING; END;
