-- Install only in a private candidate DB after ledger.sql. No changes to cap rows.
CREATE TABLE IF NOT EXISTS p0_market(id INTEGER PRIMARY KEY CHECK(id=1), active INTEGER NOT NULL);
INSERT OR IGNORE INTO p0_market VALUES(1,1);
UPDATE quest_cards SET tradable=1 WHERE tier='T1' AND source_kind='NEWBIE_FREE' AND tradable=0;
CREATE TRIGGER IF NOT EXISTS p0_issue AFTER INSERT ON quest_cards
WHEN NEW.source_kind='NEWBIE_FREE' AND NEW.tier='T1' AND NEW.tradable=0
BEGIN UPDATE quest_cards SET tradable=1 WHERE card_id=NEW.card_id; END;
CREATE VIEW IF NOT EXISTS p0_eligible AS SELECT account,wallet FROM p0_balances WHERE CAST(available AS INTEGER)>=100000000000;
CREATE VIEW IF NOT EXISTS p0_paused AS
 SELECT l.listing_id FROM quest_card_listings l JOIN quest_cards c ON c.card_id=l.card_id
 WHERE l.status='OPEN' AND c.source_kind='NEWBIE_FREE' AND NOT EXISTS(
 SELECT 1 FROM p0_eligible b WHERE b.account=l.seller_user_id AND b.wallet=l.seller_wallet_key);
CREATE TRIGGER IF NOT EXISTS p0_listing BEFORE INSERT ON quest_card_listings
WHEN EXISTS(SELECT 1 FROM quest_cards WHERE card_id=NEW.card_id AND source_kind='NEWBIE_FREE')
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM p0_eligible b JOIN quest_cards c ON c.card_id=NEW.card_id
 WHERE b.account=NEW.seller_user_id AND b.wallet=NEW.seller_wallet_key AND c.owner_user_id=b.account
 AND (c.owner_wallet_key IS NULL OR c.owner_wallet_key=b.wallet) AND (SELECT active FROM p0_market)=1)
 THEN RAISE(ABORT,'STARTER_MINIMUM') END;
END;
-- Reconciliation can always release a lock. Cancelling never needs a balance.
CREATE TRIGGER IF NOT EXISTS p0_trade BEFORE UPDATE ON quest_card_listings
WHEN (NEW.status IN ('LOCKED','FILLED') OR NEW.ask_a9_raw<>OLD.ask_a9_raw)
 AND EXISTS(SELECT 1 FROM quest_cards WHERE card_id=NEW.card_id AND source_kind='NEWBIE_FREE')
 AND (OLD.status='OPEN' OR NEW.status='FILLED' OR (NEW.reconcile_status='PAYMENT_PREPARED_BOUNDED' AND OLD.reconcile_status IS NULL))
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM p0_eligible WHERE account=NEW.seller_user_id AND wallet=NEW.seller_wallet_key)
 OR (NEW.status IN ('LOCKED','FILLED') AND NOT EXISTS(
 SELECT 1 FROM p0_eligible WHERE account=NEW.buyer_user_id AND wallet=NEW.buyer_wallet_key))
 OR (OLD.status='OPEN' AND (SELECT active FROM p0_market)<>1)
 THEN RAISE(ABORT,'STARTER_MINIMUM') END;
END;

CREATE TRIGGER IF NOT EXISTS p0_settle AFTER UPDATE OF status ON quest_card_listings
WHEN NEW.status='FILLED' AND OLD.status='LOCKED' AND EXISTS(
 SELECT 1 FROM quest_cards WHERE card_id=NEW.card_id AND source_kind='NEWBIE_FREE')
BEGIN
 INSERT INTO p0_fills VALUES(NEW.listing_id,NEW.card_id,NEW.buyer_user_id,NEW.seller_user_id,
 NEW.ask_a9_raw,NEW.team_fee_a9_raw,NEW.updated_at);
END;
