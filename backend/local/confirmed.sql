-- A payout stores the sender transaction. The opening stores the verified recipient transaction.
-- Project a confirmed local fixture receipt once. No credit on intent, storage, or opening alone.
CREATE TABLE IF NOT EXISTS p0_box_credits(
 opening_id TEXT PRIMARY KEY, account TEXT NOT NULL, amount TEXT NOT NULL, receipt TEXT NOT NULL UNIQUE);
CREATE TRIGGER IF NOT EXISTS p0_box_credit AFTER UPDATE OF recipient_tx_hash ON presale_box_openings
WHEN NEW.network='testnet' AND OLD.recipient_tx_hash IS NULL AND NEW.recipient_tx_hash IS NOT NULL
 AND EXISTS(SELECT 1 FROM p0_balances WHERE account=NEW.account_id AND wallet=NEW.wallet_key)
 AND EXISTS(SELECT 1 FROM presale_box_items i JOIN p0_orders o USING(order_id)
  WHERE i.opening_id=NEW.opening_id AND o.released=0 AND o.account=NEW.account_id AND o.wallet=NEW.wallet_key)
BEGIN
 INSERT INTO p0_box_credits VALUES(NEW.opening_id,NEW.account_id,(
   SELECT amount FROM presale_payouts WHERE payout_id='a9:'||NEW.opening_id AND status='CONFIRMED'
   AND kind='A9' AND tx_hash IS NOT NULL AND NEW.message_hash IS NOT NULL
   AND order_id=NEW.opening_id AND CAST(amount AS INTEGER)=(
    SELECT sum(CAST(a9_raw AS INTEGER)) FROM presale_box_items WHERE opening_id=NEW.opening_id)),NEW.recipient_tx_hash);
 UPDATE p0_balances SET available=CAST(CAST(available AS INTEGER)+
   CAST((SELECT amount FROM p0_box_credits WHERE opening_id=NEW.opening_id) AS INTEGER) AS TEXT) WHERE account=NEW.account_id;
END;

-- D1 test adapter. Persist the gap only when the receipt arrived before the
-- balance. Never infer a new payment from a balance restore or old snapshot.
CREATE TABLE IF NOT EXISTS p1_deferred_credit(
 opening_id TEXT PRIMARY KEY, account TEXT NOT NULL,wallet TEXT NOT NULL,
 receipt TEXT UNIQUE NOT NULL,posted INTEGER NOT NULL DEFAULT 0);
CREATE TRIGGER IF NOT EXISTS p1_defer AFTER UPDATE OF recipient_tx_hash ON presale_box_openings
WHEN NEW.network='testnet' AND OLD.recipient_tx_hash IS NULL AND NEW.recipient_tx_hash IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM p0_balances WHERE account=NEW.account_id AND wallet=NEW.wallet_key)
 AND EXISTS(SELECT 1 FROM presale_box_items i JOIN p0_orders o USING(order_id)
  WHERE i.opening_id=NEW.opening_id AND o.released=0 AND o.account=NEW.account_id AND o.wallet=NEW.wallet_key)
BEGIN
 INSERT INTO p1_deferred_credit VALUES(NEW.opening_id,NEW.account_id,NEW.wallet_key,NEW.recipient_tx_hash,0);
END;

CREATE VIEW IF NOT EXISTS p1_verified_deferred AS
 SELECT d.opening_id,d.account,d.wallet,p.amount,d.receipt
 FROM p1_deferred_credit d JOIN presale_box_openings b USING(opening_id)
 JOIN presale_payouts p ON p.payout_id='a9:'||b.opening_id
 WHERE d.posted=0 AND b.network='testnet' AND b.recipient_tx_hash=d.receipt
 AND b.account_id=d.account AND b.wallet_key=d.wallet AND b.message_hash IS NOT NULL
 AND p.recipient=d.wallet AND p.ambiguous=0 AND p.last_error IS NULL
 AND p.status='CONFIRMED' AND p.kind='A9' AND p.tx_hash IS NOT NULL AND p.order_id=b.opening_id
 AND EXISTS(SELECT 1 FROM presale_box_items i JOIN p0_orders o USING(order_id)
  WHERE i.opening_id=b.opening_id AND o.released=0 AND o.account=d.account AND o.wallet=d.wallet)
 AND CAST(p.amount AS INTEGER)=(SELECT sum(CAST(a9_raw AS INTEGER)) FROM presale_box_items WHERE opening_id=b.opening_id)
 AND NOT EXISTS(SELECT 1 FROM p0_box_credits x WHERE x.opening_id=d.opening_id OR x.receipt=d.receipt);
-- A nonzero restored balance has unknown coverage. Keep it pending for review.
CREATE TRIGGER IF NOT EXISTS p1_recover_zero AFTER INSERT ON p0_balances
WHEN NEW.available='0' AND EXISTS(SELECT 1 FROM p1_verified_deferred WHERE account=NEW.account AND wallet=NEW.wallet)
BEGIN
 INSERT INTO p0_box_credits SELECT opening_id,account,amount,receipt FROM p1_verified_deferred
  WHERE account=NEW.account AND wallet=NEW.wallet;
 UPDATE p0_balances SET available=CAST((SELECT sum(CAST(c.amount AS INTEGER))
  FROM p0_box_credits c JOIN p1_deferred_credit d USING(opening_id,account,receipt)
  WHERE d.account=NEW.account AND d.wallet=NEW.wallet AND d.posted=0) AS TEXT)
  WHERE account=NEW.account AND wallet=NEW.wallet;
 UPDATE p1_deferred_credit SET posted=1 WHERE account=NEW.account AND wallet=NEW.wallet AND posted=0
  AND EXISTS(SELECT 1 FROM p0_box_credits x WHERE x.opening_id=p1_deferred_credit.opening_id AND x.receipt=p1_deferred_credit.receipt);
END;
