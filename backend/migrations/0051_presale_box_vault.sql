-- One opening can settle items from several paid orders. A wallet retry
-- always resolves to the same opening_id, derived from the identity + key.
CREATE TABLE presale_box_openings (
  opening_id TEXT PRIMARY KEY NOT NULL CHECK(opening_id GLOB 'box_*'),
  wallet_key TEXT NOT NULL, account_id TEXT NOT NULL, network TEXT NOT NULL,
  items_json TEXT NOT NULL CHECK(json_valid(items_json) AND json_array_length(items_json) BETWEEN 1 AND 100),
  created_at INTEGER NOT NULL, recipient_tx_hash TEXT UNIQUE,
  message_hash TEXT UNIQUE, delivered_at INTEGER
);
-- statement
CREATE TABLE presale_box_items (
  order_id TEXT NOT NULL REFERENCES presale_orders(order_id),
  box_no INTEGER NOT NULL CHECK(box_no BETWEEN 1 AND 10),
  a9_raw TEXT NOT NULL,
  opening_id TEXT REFERENCES presale_box_openings(opening_id),
  cards_delivered_at INTEGER,
  PRIMARY KEY(order_id,box_no)
);
-- statement
CREATE INDEX idx_box_opening ON presale_box_items(opening_id,order_id);
-- statement
CREATE TRIGGER lock_box_awards BEFORE UPDATE ON presale_box_items
WHEN OLD.a9_raw<>NEW.a9_raw OR OLD.order_id<>NEW.order_id OR OLD.box_no<>NEW.box_no
 OR (OLD.opening_id IS NOT NULL AND OLD.opening_id IS NOT NEW.opening_id)
 OR (OLD.cards_delivered_at IS NOT NULL AND OLD.cards_delivered_at IS NOT NEW.cards_delivered_at)
BEGIN SELECT RAISE(ABORT,'BOX_AWARD_LOCKED'); END;
-- statement
CREATE TRIGGER lock_box_opening BEFORE UPDATE ON presale_box_openings
WHEN OLD.opening_id<>NEW.opening_id OR OLD.items_json<>NEW.items_json OR OLD.wallet_key<>NEW.wallet_key
 OR OLD.network<>NEW.network OR OLD.account_id<>NEW.account_id OR OLD.created_at<>NEW.created_at
 OR OLD.recipient_tx_hash IS NOT NULL
BEGIN SELECT RAISE(ABORT,'BOX_OPENING_LOCKED'); END;
-- statement
-- A pre-vault runner could mistake a quantity of one for an old V3 draw.
-- Only a box opening may create an A9 payout for a quantity-bearing quote.
CREATE TRIGGER reject_legacy_box_payout BEFORE INSERT ON presale_payouts
WHEN NEW.kind='A9' AND EXISTS (
  SELECT 1 FROM presale_orders o WHERE o.order_id=NEW.order_id
    AND json_type(o.checkout_quote_json,'$.quantity') IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'BOX_OPENING_REQUIRED'); END;
-- statement
CREATE TRIGGER reject_legacy_box_queue BEFORE UPDATE OF status ON presale_orders
WHEN OLD.status='PAYMENT_CONFIRMED' AND NEW.status='PAYOUT_PENDING'
 AND json_type(OLD.checkout_quote_json,'$.quantity') IS NOT NULL
BEGIN SELECT RAISE(ABORT,'BOX_OPENING_REQUIRED'); END;
