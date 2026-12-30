-- Only applied to isolated local SQLite/D1 fixtures. Keep the 10-round genesis rules intact.
CREATE TABLE IF NOT EXISTS p0_season(id INTEGER PRIMARY KEY CHECK(id=1),rev INTEGER NOT NULL, accepting INTEGER NOT NULL CHECK(accepting IN(0,1)));
INSERT OR IGNORE INTO p0_season VALUES(1,0,1);
CREATE TABLE IF NOT EXISTS p0_orders(
 order_id TEXT PRIMARY KEY REFERENCES presale_orders(order_id),wallet TEXT NOT NULL,account TEXT,round INTEGER CHECK(round BETWEEN 1 AND 53),
 quantity INTEGER CHECK(quantity BETWEEN 1 AND 10), first_buy INTEGER NOT NULL,version TEXT NOT NULL,
 base INTEGER NOT NULL,risk INTEGER NOT NULL,cards TEXT NOT NULL,awards TEXT NOT NULL,
 released INTEGER NOT NULL DEFAULT 0,expected INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS p0_owner ON p0_orders(wallet,released);
CREATE INDEX IF NOT EXISTS p0_identity ON p0_orders(account,released);
CREATE TRIGGER IF NOT EXISTS p0_cas BEFORE INSERT ON p0_orders BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM p0_season WHERE accepting=1 AND rev=NEW.expected)
  OR NOT EXISTS(SELECT 1 FROM presale_orders o WHERE o.order_id=NEW.order_id AND o.wallet_key=NEW.wallet
   AND json_extract(o.checkout_quote_json,'$.network')='testnet'
   AND json_extract(o.checkout_quote_json,'$.quantity')=NEW.quantity
   AND NEW.round=coalesce((SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=o.created_at),1))
 THEN RAISE(ABORT,'SEASON_CHANGED') END;
END;
CREATE TRIGGER IF NOT EXISTS p0_accept AFTER INSERT ON p0_orders BEGIN
 UPDATE p0_season SET rev=rev+1;
END;
CREATE TRIGGER IF NOT EXISTS p0_release AFTER UPDATE OF status ON presale_order_reservations
WHEN NEW.status='RELEASED' AND OLD.status<>'RELEASED' BEGIN
 UPDATE p0_orders SET released=1 WHERE order_id=NEW.order_id;
 UPDATE p0_season SET rev=rev+1;
END;
CREATE TABLE IF NOT EXISTS p0_opened(order_id TEXT NOT NULL REFERENCES p0_orders(order_id),box_no INTEGER NOT NULL,
 actual TEXT NOT NULL CHECK(json_valid(actual)),PRIMARY KEY(order_id,box_no));
CREATE TRIGGER IF NOT EXISTS p0_unseal AFTER UPDATE OF opening_id ON presale_box_items
WHEN OLD.opening_id IS NULL AND NEW.opening_id IS NOT NULL AND EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id)
BEGIN
 INSERT INTO p0_opened SELECT NEW.order_id,NEW.box_no,json_extract(awards,'$."'||NEW.a9_raw||'-'||coalesce(NEW.reward_id,0)||'"')
 FROM p0_orders WHERE order_id=NEW.order_id;
 UPDATE p0_season SET rev=rev+1;
END;
-- Physical supply still uses the original cap and the existing reservation/consume/refund statements.
-- This second book is conservative while an award assigned at payment is still sealed.
CREATE VIEW IF NOT EXISTS p0_usage AS
 SELECT base*quantity AS principal,risk*quantity AS bonus,quantity AS units,cards FROM p0_orders WHERE released=0
 UNION ALL SELECT 0,json_extract(actual,'$.bonus')-o.risk,-1,o.cards FROM p0_opened x JOIN p0_orders o USING(order_id) WHERE released=0
 UNION ALL SELECT 0,0,1,json_extract(actual,'$.cards') FROM p0_opened x JOIN p0_orders o USING(order_id) WHERE released=0;
