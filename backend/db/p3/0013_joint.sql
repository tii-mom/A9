CREATE TABLE IF NOT EXISTS p0_season(id INTEGER PRIMARY KEY CHECK(id=1),rev INTEGER NOT NULL, accepting INTEGER NOT NULL CHECK(accepting IN(0,1)));
INSERT OR IGNORE INTO p0_season VALUES(1,0,1);
CREATE TABLE IF NOT EXISTS p0_orders(
 order_id TEXT PRIMARY KEY REFERENCES presale_orders(order_id),wallet TEXT NOT NULL,account TEXT,round INTEGER CHECK(round BETWEEN 1 AND 53),
 quantity INTEGER CHECK(quantity BETWEEN 1 AND 10), first_buy INTEGER NOT NULL,version TEXT NOT NULL,
 base INTEGER NOT NULL,risk INTEGER NOT NULL,cards TEXT NOT NULL,awards TEXT NOT NULL,
 released INTEGER NOT NULL DEFAULT 0,expected INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS p0_owner ON p0_orders(wallet,released);
CREATE INDEX IF NOT EXISTS p0_identity ON p0_orders(account,released);
CREATE TABLE IF NOT EXISTS p0_opened(order_id TEXT NOT NULL REFERENCES p0_orders(order_id),box_no INTEGER NOT NULL,
 actual TEXT NOT NULL CHECK(json_valid(actual)),PRIMARY KEY(order_id,box_no));

CREATE TABLE p3_guard(v INTEGER NOT NULL CHECK(v=1));

CREATE TABLE p3_archive(order_id TEXT PRIMARY KEY NOT NULL,quote TEXT NOT NULL);
INSERT INTO p3_archive SELECT o.order_id,o.checkout_quote_json FROM presale_orders o
 JOIN presale_order_reservations r USING(order_id)
 WHERE o.sku_id IN('chest_v3_bronze','chest_v3_diamond','chest_v3_gold','chest_v3_legendary','chest_v3_singularity')
 AND json_extract(o.checkout_quote_json,'$.chestRewardVersion')='blind-box-v3'
 AND json_extract(o.checkout_quote_json,'$.version')=2
 AND json_extract(o.checkout_quote_json,'$.orderId')=o.order_id
 AND json_extract(o.checkout_quote_json,'$.walletKey')=o.wallet_key
 AND json_extract(o.checkout_quote_json,'$.skuId')=o.sku_id
 AND json_type(o.checkout_quote_json,'$.quantity') IS NULL
 AND (json_extract(o.checkout_quote_json,'$.network') IS NULL OR json_extract(o.checkout_quote_json,'$.network')='testnet')
 AND NOT EXISTS(SELECT 1 FROM presale_box_items i WHERE i.order_id=o.order_id);
CREATE TABLE p3_legacy(order_id TEXT PRIMARY KEY NOT NULL,quote TEXT NOT NULL,phase TEXT NOT NULL);
INSERT INTO p3_legacy SELECT o.order_id,o.checkout_quote_json,r.status FROM presale_orders o
 LEFT JOIN presale_order_reservations r USING(order_id)
 WHERE (json_extract(o.checkout_quote_json,'$.chestRewardVersion')='blind-box-v3'
 OR o.sku_id GLOB 'chest_v3_*') AND NOT EXISTS(SELECT 1 FROM p3_archive a WHERE a.order_id=o.order_id);
INSERT INTO p3_guard SELECT NOT EXISTS(
 SELECT 1 FROM p3_legacy l JOIN presale_orders o USING(order_id)
 JOIN presale_order_reservations r USING(order_id)
 WHERE l.phase NOT IN('ACTIVE','RELEASED','COMPLETED')
 OR json_extract(l.quote,'$.chestRewardVersion') IS NOT 'blind-box-v3'
 OR json_extract(l.quote,'$.skuId') IS NOT o.sku_id OR json_extract(l.quote,'$.walletKey') IS NOT o.wallet_key
 OR json_extract(l.quote,'$.orderId') IS NOT o.order_id OR o.wallet_key IS NULL
 OR json_extract(l.quote,'$.network') IS NOT 'testnet'
 OR json_type(l.quote,'$.quantity') IS NOT 'integer' OR json_extract(l.quote,'$.quantity') NOT BETWEEN 1 AND 10
 OR json_extract(l.quote,'$.baseA9Raw') IS NOT r.base_a9_raw OR json_extract(l.quote,'$.maxBoostA9Raw') IS NOT r.reserved_bonus_raw
 OR (l.phase='COMPLETED' AND (SELECT COUNT(*) FROM presale_box_items i WHERE i.order_id=o.order_id)<>json_extract(l.quote,'$.quantity'))
 OR (l.phase='RELEASED' AND EXISTS(SELECT 1 FROM presale_box_items i WHERE i.order_id=o.order_id)));
INSERT INTO p0_orders(order_id,wallet,account,round,quantity,first_buy,version,base,risk,cards,awards,released,expected)
 SELECT o.order_id,o.wallet_key,o.tg_user_id,COALESCE((SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=o.created_at),1),
 json_extract(l.quote,'$.quantity'),0,'S53-legacy',json_extract(j.value,'$.base'),json_extract(j.value,'$.risk'),
 json_extract(j.value,'$.cards'),json_extract(j.value,'$.awards'),l.phase='RELEASED',0
 FROM p3_legacy l JOIN presale_orders o USING(order_id)
 JOIN json_each('{"chest_v3_bronze":{"base":2000,"risk":10500,"cards":[0,5,5,1,0,0],"awards":{"2000000000000-0":{"bonus":0,"cards":[0,0,2,0,0,0]},"2500000000000-0":{"bonus":500,"cards":[0,0,3,0,0,0]},"3000000000000-0":{"bonus":1000,"cards":[0,5,3,0,0,0]},"4000000000000-0":{"bonus":2000,"cards":[0,0,5,0,0,0]},"12500000000000-0":{"bonus":10500,"cards":[0,0,0,1,0,0]}}},"chest_v3_diamond":{"base":11000,"risk":49000,"cards":[0,0,10,4,0,0],"awards":{"11000000000000-0":{"bonus":0,"cards":[0,0,1,1,0,0]},"12000000000000-0":{"bonus":1000,"cards":[0,0,3,1,0,0]},"20000000000000-0":{"bonus":9000,"cards":[0,0,1,2,0,0]},"30000000000000-0":{"bonus":19000,"cards":[0,0,10,2,0,0]},"60000000000000-0":{"bonus":49000,"cards":[0,0,10,4,0,0]}}},"chest_v3_gold":{"base":70000,"risk":430000,"cards":[0,0,20,10,1,0],"awards":{"70000000000000-0":{"bonus":0,"cards":[0,0,10,4,0,0]},"75000000000000-0":{"bonus":5000,"cards":[0,0,20,5,0,0]},"100000000000000-0":{"bonus":30000,"cards":[0,0,0,0,1,0]},"110000000000000-0":{"bonus":40000,"cards":[0,0,0,1,1,0]},"150000000000000-0":{"bonus":80000,"cards":[0,0,0,5,1,0]},"500000000000000-0":{"bonus":430000,"cards":[0,0,0,10,1,0]}}},"chest_v3_legendary":{"base":150000,"risk":950000,"cards":[0,0,10,20,2,0],"awards":{"150000000000000-0":{"bonus":0,"cards":[0,0,10,2,1,0]},"155000000000000-0":{"bonus":5000,"cards":[0,0,10,4,1,0]},"165000000000000-0":{"bonus":15000,"cards":[0,0,10,7,1,0]},"205000000000000-0":{"bonus":55000,"cards":[0,0,10,9,1,0]},"350000000000000-0":{"bonus":200000,"cards":[0,0,10,5,2,0]},"1100000000000000-0":{"bonus":950000,"cards":[0,0,10,20,2,0]}}},"chest_v3_singularity":{"base":150000,"risk":950000,"cards":[0,0,10,20,2,1],"awards":{"150000000000000-0":{"bonus":0,"cards":[0,0,10,2,1,0]},"155000000000000-0":{"bonus":5000,"cards":[0,0,10,4,1,0]},"165000000000000-0":{"bonus":15000,"cards":[0,0,10,7,1,0]},"205000000000000-0":{"bonus":55000,"cards":[0,0,10,9,1,0]},"350000000000000-0":{"bonus":200000,"cards":[0,0,10,5,2,0]},"1100000000000000-0":{"bonus":950000,"cards":[0,0,10,20,2,1]}}},"chest_v3_resonance":{"base":11000,"risk":49000,"cards":[0,0,10,4,0,1],"awards":{"11000000000000-1":{"bonus":0,"cards":[0,0,1,1,0,0]},"12000000000000-2":{"bonus":1000,"cards":[0,0,3,1,0,0]},"20000000000000-3":{"bonus":9000,"cards":[0,0,1,2,0,0]},"30000000000000-4":{"bonus":19000,"cards":[0,0,10,2,0,0]},"60000000000000-5":{"bonus":49000,"cards":[0,0,10,4,0,0]},"60000000000000-6":{"bonus":49000,"cards":[0,0,10,4,0,1]}}},"chest_v3_shift":{"base":70000,"risk":430000,"cards":[0,0,20,10,1,1],"awards":{"70000000000000-1":{"bonus":0,"cards":[0,0,10,4,0,0]},"75000000000000-2":{"bonus":5000,"cards":[0,0,20,5,0,0]},"100000000000000-3":{"bonus":30000,"cards":[0,0,0,0,1,0]},"110000000000000-4":{"bonus":40000,"cards":[0,0,0,1,1,0]},"150000000000000-5":{"bonus":80000,"cards":[0,0,0,5,1,0]},"500000000000000-6":{"bonus":430000,"cards":[0,0,0,10,1,0]},"500000000000000-7":{"bonus":430000,"cards":[0,0,0,10,1,1]}}},"chest_v3_prism":{"base":150000,"risk":950000,"cards":[0,0,10,20,2,1],"awards":{"150000000000000-1":{"bonus":0,"cards":[0,0,10,2,1,0]},"155000000000000-2":{"bonus":5000,"cards":[0,0,10,4,1,0]},"165000000000000-3":{"bonus":15000,"cards":[0,0,10,7,1,0]},"205000000000000-4":{"bonus":55000,"cards":[0,0,10,9,1,0]},"350000000000000-5":{"bonus":200000,"cards":[0,0,10,5,2,0]},"350000000000000-6":{"bonus":200000,"cards":[0,0,10,5,2,1]},"1100000000000000-7":{"bonus":950000,"cards":[0,0,10,20,2,1]}}}}') j ON j.key=o.sku_id;
INSERT INTO p3_guard SELECT (SELECT count(*) FROM p3_legacy)=(SELECT count(*) FROM p0_orders);
INSERT INTO p3_guard SELECT NOT EXISTS(
 SELECT 1 FROM p0_orders o JOIN presale_order_reservations r USING(order_id)
 WHERE o.base*o.quantity*1000000000<>CAST(r.base_a9_raw AS INTEGER)
 OR o.risk*o.quantity*1000000000<>CAST(r.reserved_bonus_raw AS INTEGER));
INSERT INTO p3_guard SELECT NOT EXISTS(
 SELECT 1 FROM p0_orders o JOIN presale_order_reservations r USING(order_id)
 WHERE r.status='COMPLETED' AND (r.bonus_status<>'SETTLED'
 OR CAST(r.reserved_bonus_raw AS INTEGER)<>CAST(r.released_bonus_raw AS INTEGER)+CAST(r.settled_bonus_raw AS INTEGER)
 OR CAST(r.base_a9_raw AS INTEGER)+CAST(r.settled_bonus_raw AS INTEGER) IS NOT
 (SELECT sum(CAST(a9_raw AS INTEGER)) FROM presale_box_items i WHERE i.order_id=o.order_id)));
INSERT INTO p3_guard SELECT NOT EXISTS(
 SELECT 1 FROM presale_box_openings b LEFT JOIN presale_payouts p ON p.payout_id='a9:'||b.opening_id
 WHERE b.network<>'testnet' OR p.recipient IS NOT b.wallet_key OR p.order_id IS NOT b.opening_id OR p.kind IS NOT 'A9'
 OR json_array_length(b.items_json)<>(SELECT count(*) FROM presale_box_items i WHERE i.opening_id=b.opening_id)
 OR CAST(p.amount AS INTEGER) IS NOT (SELECT SUM(CAST(a9_raw AS INTEGER)) FROM presale_box_items i WHERE i.opening_id=b.opening_id)
 OR (b.recipient_tx_hash IS NOT NULL AND (p.status IS NOT 'CONFIRMED' OR p.tx_hash IS NULL OR b.message_hash IS NULL OR p.ambiguous<>0 OR p.last_error IS NOT NULL))
 OR (b.recipient_tx_hash IS NULL AND p.status='CONFIRMED')
 OR EXISTS(SELECT 1 FROM presale_box_items i JOIN p0_orders o USING(order_id) WHERE i.opening_id=b.opening_id AND
 (o.wallet IS NOT b.wallet_key OR o.account IS NOT b.account_id OR NOT EXISTS(
 SELECT 1 FROM json_each(b.items_json) v WHERE json_extract(v.value,'$.orderId')=i.order_id AND json_extract(v.value,'$.number')=i.box_no))));
INSERT INTO p3_guard SELECT NOT EXISTS(
 SELECT 1 FROM presale_box_items i LEFT JOIN p0_orders o USING(order_id)
 WHERE i.box_no>o.quantity OR o.order_id IS NULL OR
 json_extract(o.awards,'$."'||i.a9_raw||'-'||coalesce(i.reward_id,0)||'"') IS NULL);
INSERT INTO p0_opened SELECT i.order_id,i.box_no,json_extract(o.awards,'$."'||i.a9_raw||'-'||coalesce(i.reward_id,0)||'"')
 FROM presale_box_items i JOIN p0_orders o USING(order_id) WHERE i.opening_id IS NOT NULL;
CREATE TABLE p3_prior_receipts(opening_id TEXT PRIMARY KEY NOT NULL,receipt TEXT NOT NULL UNIQUE);
INSERT INTO p3_prior_receipts SELECT opening_id,recipient_tx_hash FROM presale_box_openings WHERE recipient_tx_hash IS NOT NULL;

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
CREATE TRIGGER IF NOT EXISTS p0_unseal AFTER UPDATE OF opening_id ON presale_box_items
WHEN OLD.opening_id IS NULL AND NEW.opening_id IS NOT NULL AND EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id)
BEGIN
 INSERT INTO p0_opened SELECT NEW.order_id,NEW.box_no,json_extract(awards,'$."'||NEW.a9_raw||'-'||coalesce(NEW.reward_id,0)||'"')
 FROM p0_orders WHERE order_id=NEW.order_id;
 UPDATE p0_season SET rev=rev+1;
END;


CREATE VIEW IF NOT EXISTS p0_usage AS
 SELECT base*quantity AS principal,risk*quantity AS bonus,quantity AS units,cards FROM p0_orders WHERE released=0
 UNION ALL SELECT 0,json_extract(actual,'$.bonus')-o.risk,-1,o.cards FROM p0_opened x JOIN p0_orders o USING(order_id) WHERE released=0
 UNION ALL SELECT 0,0,1,json_extract(actual,'$.cards') FROM p0_opened x JOIN p0_orders o USING(order_id) WHERE released=0;


CREATE TABLE IF NOT EXISTS p0_balances(
 account TEXT PRIMARY KEY NOT NULL, wallet TEXT UNIQUE NOT NULL, available TEXT NOT NULL
 CHECK(available=CAST(CAST(available AS INTEGER) AS TEXT) AND CAST(available AS INTEGER)>=0));
CREATE TABLE IF NOT EXISTS p0_receipts(
 ref TEXT PRIMARY KEY NOT NULL,account TEXT NOT NULL,wallet TEXT NOT NULL,kind TEXT NOT NULL,
 amount TEXT NOT NULL,card TEXT,round INTEGER NOT NULL,club TEXT NOT NULL,scope INTEGER NOT NULL,
 receipt TEXT NOT NULL UNIQUE,created INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS p0_once ON p0_receipts(scope,wallet) WHERE kind='starter';
CREATE UNIQUE INDEX IF NOT EXISTS p0_person ON p0_receipts(scope,account) WHERE kind='starter';
CREATE INDEX IF NOT EXISTS p0_sources ON p0_receipts(scope,kind,club);


CREATE TABLE IF NOT EXISTS p0_fills(
 ref TEXT PRIMARY KEY NOT NULL, card TEXT NOT NULL, buyer TEXT NOT NULL, seller TEXT NOT NULL,
 gross TEXT NOT NULL,fee TEXT NOT NULL, paid_at INTEGER NOT NULL,
 CHECK(buyer<>seller AND gross=CAST(CAST(gross AS INTEGER) AS TEXT) AND CAST(gross AS INTEGER)>0
 AND fee=CAST(CAST(fee AS INTEGER) AS TEXT) AND CAST(fee AS INTEGER) BETWEEN 0 AND CAST(gross AS INTEGER)));
CREATE TRIGGER IF NOT EXISTS p0_transfer AFTER INSERT ON p0_fills BEGIN
 SELECT CASE WHEN (SELECT count(*) FROM p0_balances WHERE account IN(NEW.seller,NEW.buyer)
 AND CAST(available AS INTEGER)>=100000000000)<>2 THEN RAISE(ABORT,'STARTER_MINIMUM') END;
 SELECT CASE WHEN CAST(NEW.gross AS INTEGER)>(SELECT CAST(available AS INTEGER) FROM p0_balances WHERE account=NEW.buyer)
 THEN RAISE(ABORT,'INSUFFICIENT_BALANCE') END;
 UPDATE p0_balances SET available=CAST(CAST(available AS INTEGER) - CAST(NEW.gross AS INTEGER) AS TEXT) WHERE account=NEW.buyer;
 UPDATE p0_balances SET available=CAST(CAST(available AS INTEGER) + (CAST(NEW.gross AS INTEGER) - CAST(NEW.fee AS INTEGER)) AS TEXT) WHERE account=NEW.seller;
END;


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


CREATE TRIGGER p3_check_batch BEFORE UPDATE OF recipient_tx_hash ON presale_box_openings
 WHEN OLD.recipient_tx_hash IS NULL AND NEW.recipient_tx_hash IS NOT NULL AND EXISTS(
 SELECT 1 FROM presale_box_items i JOIN p0_orders s USING(order_id) WHERE i.opening_id=NEW.opening_id)
BEGIN
 SELECT CASE WHEN NEW.network<>'testnet' OR NEW.message_hash IS NULL OR NOT EXISTS(
  SELECT 1 FROM presale_payouts p WHERE p.payout_id='a9:'||NEW.opening_id AND p.order_id=NEW.opening_id AND p.kind='A9'
  AND p.status='CONFIRMED' AND p.tx_hash IS NOT NULL AND p.recipient=NEW.wallet_key AND p.ambiguous=0 AND p.last_error IS NULL
  AND CAST(p.amount AS INTEGER)=(SELECT SUM(CAST(a9_raw AS INTEGER)) FROM presale_box_items WHERE opening_id=NEW.opening_id))
 OR (SELECT count(*) FROM presale_box_items WHERE opening_id=NEW.opening_id)<>json_array_length(NEW.items_json)
 OR EXISTS(SELECT 1 FROM presale_box_items i LEFT JOIN p0_orders o USING(order_id) WHERE i.opening_id=NEW.opening_id
 AND (o.wallet IS NOT NEW.wallet_key OR o.account IS NOT NEW.account_id OR o.released IS NOT 0 OR NOT EXISTS(
 SELECT 1 FROM json_each(NEW.items_json) v WHERE json_extract(v.value,'$.orderId')=i.order_id AND json_extract(v.value,'$.number')=i.box_no)))
 THEN RAISE(ABORT,'OPENING_MISMATCH') END;
END;
UPDATE p0_season SET accepting=0,rev=rev+1;
UPDATE p0_market SET active=0;


CREATE TABLE p3_scope(
 id INTEGER PRIMARY KEY CHECK(id=1),domain TEXT UNIQUE,room INTEGER,enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
 CHECK(enabled=0 OR (length(domain)>0 AND domain IS NOT NULL AND room>0 AND room IS NOT NULL)));
INSERT INTO p3_scope(id) VALUES(1);
CREATE TRIGGER p3_scope_lock BEFORE UPDATE ON p3_scope WHEN OLD.domain IS NOT NULL
 AND (OLD.domain IS NOT NEW.domain OR OLD.room IS NOT NEW.room) BEGIN SELECT RAISE(ABORT,'SCOPE_IMMUTABLE'); END;
CREATE TABLE p3_supply(tier TEXT PRIMARY KEY NOT NULL,quota INTEGER NOT NULL,minted INTEGER NOT NULL DEFAULT 0 CHECK(minted BETWEEN 0 AND quota));
INSERT INTO p3_supply(tier,quota) VALUES ('T1',9000),('T2',800),('T3',50);
CREATE TABLE p3_grants(
 ref TEXT PRIMARY KEY NOT NULL,request_id TEXT UNIQUE NOT NULL,domain TEXT NOT NULL,room INTEGER NOT NULL,
 subject TEXT NOT NULL,account TEXT NOT NULL,wallet TEXT NOT NULL,club TEXT NOT NULL,round INTEGER NOT NULL CHECK(round BETWEEN 1 AND 53),
 amount TEXT NOT NULL,card TEXT,card_id TEXT UNIQUE,receipt TEXT UNIQUE NOT NULL,at INTEGER NOT NULL,
 CHECK((card IS NULL AND card_id IS NULL AND amount IN('20000','1000000','11000000')) OR
 (card IS NOT NULL AND card IN ('T1','T2','T3') AND card_id IS NOT NULL AND amount='1000000')),
 CHECK(wallet=account),CHECK(length(ref)=32 AND ref NOT GLOB '*[^0-9a-f]*'));
CREATE UNIQUE INDEX p3_source ON quest_cards(source_ref) WHERE source_kind='T9';
CREATE INDEX p3_team ON p3_grants(club,card);
CREATE TRIGGER p3_fixed BEFORE UPDATE ON p3_grants BEGIN SELECT RAISE(ABORT,'IMMUTABLE_GRANT'); END;
CREATE TRIGGER p3_retain BEFORE DELETE ON p3_grants BEGIN SELECT RAISE(ABORT,'IMMUTABLE_GRANT'); END;
CREATE TABLE p3_spend(id INTEGER PRIMARY KEY CHECK(id=1),spent INTEGER NOT NULL DEFAULT 0 CHECK(spent BETWEEN 0 AND 93600000000));
INSERT INTO p3_spend(id) VALUES(1);
CREATE TRIGGER p3_deliver AFTER INSERT ON p3_grants BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM p3_scope WHERE enabled=1 AND domain=NEW.domain AND room=NEW.room)
  OR NOT EXISTS(SELECT 1 FROM p0_balances WHERE wallet=NEW.wallet AND account=NEW.account)
  OR NOT EXISTS(SELECT 1 FROM p3_spend WHERE id=1)
  THEN RAISE(ABORT,'NOT_READY') END;
 UPDATE p3_spend SET spent=spent+CAST(NEW.amount AS INTEGER) WHERE id=1;
 INSERT INTO p0_receipts VALUES(NEW.ref,NEW.account,NEW.wallet,'envelope',NEW.amount,NEW.card,NEW.round,NEW.club,NEW.room,NEW.receipt,NEW.at);
 UPDATE p0_balances SET available=CAST(CAST(available AS INTEGER)+CAST(NEW.amount AS INTEGER) AS TEXT) WHERE account=NEW.account;
 SELECT CASE WHEN NEW.card IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM p3_supply WHERE tier=NEW.card AND minted<quota AND
  (SELECT COUNT(*) FROM p3_grants WHERE club=NEW.club AND card=NEW.card)<=quota/2)
  THEN RAISE(ABORT,'T9_SUPPLY') END;
 UPDATE p3_supply SET minted=minted+1 WHERE tier=NEW.card;
 UPDATE quest_card_batch_caps SET minted_count=minted_count+1,updated_at=NEW.at
  WHERE batch_id='batch_1' AND pool_key=NEW.card||'_TRADABLE' AND tier=NEW.card
  AND minted_count+1+COALESCE((SELECT SUM(reserved_count) FROM quest_card_supply_reservations r
   WHERE r.batch_id='batch_1' AND r.pool_key=NEW.card||'_TRADABLE' AND r.status='RESERVED'),0)<=max_supply;
 SELECT CASE WHEN NEW.card IS NOT NULL AND changes()<>1 THEN RAISE(ABORT,'BATCH_SUPPLY') END;
 INSERT INTO quest_cards(card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,tradable,fusable,source_kind,source_ref,status,created_at,updated_at)
 SELECT NEW.card_id,NEW.account,NEW.wallet,NEW.card,CASE NEW.card WHEN 'T1' THEN '100000000000' WHEN 'T2' THEN '1000000000000' ELSE '10000000000000' END,
 0,0,'T9',NEW.ref,'OWNED',NEW.at,NEW.at WHERE NEW.card IS NOT NULL;
 INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
 SELECT 't9:'||NEW.ref,NEW.card_id,'MINT',NEW.account,json_object('source','T9','ref',NEW.ref,'tier',NEW.card,'receipt',NEW.receipt),NEW.at WHERE NEW.card IS NOT NULL;
END;
CREATE VIEW p3_audit AS SELECT g.ref FROM p3_grants g
 LEFT JOIN p0_receipts r ON r.ref=g.ref
 LEFT JOIN quest_cards c ON c.source_kind='T9' AND c.source_ref=g.ref
 LEFT JOIN quest_card_events e ON e.event_id='t9:'||g.ref
 WHERE NOT EXISTS(SELECT 1 FROM p0_balances b WHERE b.account=g.account AND b.wallet=g.wallet) OR r.receipt IS NOT g.receipt OR r.account IS NOT g.account OR r.wallet IS NOT g.wallet OR r.amount IS NOT g.amount OR r.card IS NOT g.card
 OR r.scope IS NOT g.room OR r.club IS NOT g.club OR r.round IS NOT g.round OR r.kind IS NOT 'envelope'
 OR c.card_id IS NOT g.card_id OR e.card_id IS NOT g.card_id OR (g.card IS NOT NULL AND (
 c.face_value_raw IS NOT (CASE g.card WHEN 'T1' THEN '100000000000' WHEN 'T2' THEN '1000000000000' ELSE '10000000000000' END)
 OR json_extract(e.detail_json,'$.source') IS NOT 'T9' OR c.owner_user_id IS NOT g.account OR c.owner_wallet_key IS NOT g.wallet OR c.tier IS NOT g.card OR c.tradable<>0 OR c.fusable<>0
 OR c.status NOT IN ('OWNED','LOCKED_IN_ROUND','CONSUMED') OR e.actor_user_id IS NOT g.account OR e.event_type IS NOT 'MINT'
 OR json_extract(e.detail_json,'$.receipt') IS NOT g.receipt OR json_extract(e.detail_json,'$.tier') IS NOT g.card OR json_extract(e.detail_json,'$.ref') IS NOT g.ref))
 UNION ALL SELECT 'quota' WHERE (SELECT COUNT(*) FROM p3_supply WHERE (tier,quota) IN (VALUES('T1',9000),('T2',800),('T3',50)))<>3
 UNION ALL SELECT s.tier FROM p3_supply s WHERE minted<>(SELECT COUNT(*) FROM p3_grants WHERE card=s.tier)
 UNION ALL SELECT 'spend' WHERE (SELECT spent FROM p3_spend WHERE id=1) IS NOT (SELECT COALESCE(SUM(CAST(amount AS INTEGER)),0) FROM p3_grants)
 UNION ALL SELECT c.card_id FROM quest_cards c WHERE c.source_kind='T9' AND NOT EXISTS(SELECT 1 FROM p3_grants WHERE ref=c.source_ref);



CREATE VIEW p3_order_audit AS
WITH slots AS (
 SELECT s.order_id,s.quantity,s.cards,s.awards,r.status phase,k.key tier_id,
        'T'||k.key pool,k.value*s.quantity expected
 FROM p0_orders s
 JOIN presale_order_reservations r USING(order_id)
 JOIN json_each(s.cards) k
 WHERE k.key BETWEEN 1 AND 5 AND k.value>0
),
hold AS (
 SELECT z.order_id,z.pool,z.expected,z.phase,
 CASE z.phase WHEN 'ACTIVE' THEN z.expected WHEN 'RELEASED' THEN 0 ELSE COALESCE((
  SELECT SUM(json_extract(z.awards,'$."'||i.a9_raw||'-'||coalesce(i.reward_id,0)||'".cards['||z.tier_id||']'))
  FROM presale_box_items i WHERE i.order_id=z.order_id),0) END total,
 (SELECT COUNT(*) FROM quest_card_chest_drop_plans p WHERE p.order_id=z.order_id AND p.tier=z.pool AND p.status='MINTED') minted
 FROM slots z
)
SELECT 'drift' AS issue WHERE
 EXISTS(SELECT 'old_origin' issue FROM p3_legacy l
 LEFT JOIN p0_orders s USING(order_id) LEFT JOIN presale_orders o USING(order_id)
 WHERE s.version IS NOT 'S53-legacy' OR o.checkout_quote_json IS NOT l.quote)
 OR  EXISTS(SELECT 'archive' FROM p3_archive a LEFT JOIN presale_orders o USING(order_id)
 WHERE o.checkout_quote_json IS NOT a.quote OR EXISTS(SELECT 1 FROM p0_orders s WHERE s.order_id=a.order_id))
 OR  EXISTS(SELECT 'missing' FROM presale_orders o
 WHERE o.sku_id GLOB 'chest_v3_*' AND NOT EXISTS(SELECT 1 FROM p0_orders s WHERE s.order_id=o.order_id)
 AND NOT EXISTS(SELECT 1 FROM p3_archive a WHERE a.order_id=o.order_id))
 OR  EXISTS(SELECT 'season' FROM p0_orders s
 LEFT JOIN p3_legacy l USING(order_id)
 LEFT JOIN presale_orders o USING(order_id)
 LEFT JOIN presale_order_reservations r USING(order_id)
 WHERE o.order_id IS NULL OR r.order_id IS NULL
 OR (s.version='S53-legacy')<>(l.order_id IS NOT NULL)
 OR s.account IS NOT o.tg_user_id OR s.wallet IS NOT o.wallet_key OR o.sku_id IS NOT r.sku_id
 OR s.quantity IS NOT json_extract(o.checkout_quote_json,'$.quantity')
 OR s.released IS NOT (r.status='RELEASED') OR r.status NOT IN('ACTIVE','RELEASED','COMPLETED')
 OR r.base_a9_raw IS NOT o.a9_amount_raw OR r.base_a9_raw IS NOT CAST(s.base*s.quantity*1000000000 AS TEXT)
 OR r.reserved_bonus_raw IS NOT CAST(s.risk*s.quantity*1000000000 AS TEXT)
 OR (r.status='ACTIVE' AND (r.bonus_status IS NOT 'RESERVED' OR r.released_bonus_raw<>'0' OR r.settled_bonus_raw<>'0'))
 OR (r.status='RELEASED' AND (r.bonus_status IS NOT 'RELEASED' OR r.released_bonus_raw<>r.reserved_bonus_raw OR r.settled_bonus_raw<>'0'))
 OR (r.status='COMPLETED' AND (r.bonus_status IS NOT 'SETTLED' OR o.bonus_a9_raw IS NOT r.settled_bonus_raw
    OR CAST(r.reserved_bonus_raw AS INTEGER)<>CAST(r.released_bonus_raw AS INTEGER)+CAST(r.settled_bonus_raw AS INTEGER)
    OR CAST(r.base_a9_raw AS INTEGER)+CAST(r.settled_bonus_raw AS INTEGER) IS NOT
        (SELECT sum(CAST(a9_raw AS INTEGER)) FROM presale_box_items i WHERE i.order_id=o.order_id)))
 OR (SELECT count(*) FROM presale_box_items i WHERE i.order_id=s.order_id)<>CASE WHEN r.status='COMPLETED' THEN s.quantity ELSE 0 END)
 OR  EXISTS(SELECT 'bonus' WHERE NOT EXISTS(
 SELECT 1 FROM promo_budget_ledger b WHERE b.bucket_key='presale_promo'
 AND CAST(b.spent_raw AS INTEGER)<=CAST(b.cap_raw AS INTEGER)
 AND CAST(b.spent_raw AS INTEGER)>=COALESCE((
   SELECT sum(CASE r.status WHEN 'ACTIVE' THEN CAST(r.reserved_bonus_raw AS INTEGER)
      WHEN 'COMPLETED' THEN CAST(r.settled_bonus_raw AS INTEGER) ELSE 0 END)
   FROM presale_order_reservations r JOIN p0_orders s USING(order_id)),0)))
 OR  EXISTS(SELECT 'supply' FROM hold h
 LEFT JOIN quest_card_supply_reservations z ON z.batch_id='batch_1' AND z.owner_type='CHEST'
  AND z.owner_ref=h.order_id AND z.pool_key=h.pool||'_TRADABLE'
 WHERE z.initial_count IS NOT h.expected OR z.reserved_count+h.minted<>h.total OR
 z.status IS NOT CASE WHEN z.reserved_count>0 THEN 'RESERVED' WHEN h.minted>0 THEN 'CONSUMED' ELSE 'RELEASED' END)
 OR  EXISTS(SELECT 'draw' FROM presale_box_items i
 LEFT JOIN p0_orders s USING(order_id)
 LEFT JOIN p0_opened x ON x.order_id=i.order_id AND x.box_no=i.box_no
 LEFT JOIN presale_box_openings b ON b.opening_id=i.opening_id
 WHERE s.order_id IS NULL OR i.box_no NOT BETWEEN 1 AND s.quantity
 OR json_extract(s.awards,'$."'||i.a9_raw||'-'||coalesce(i.reward_id,0)||'"') IS NULL
 OR (i.opening_id IS NULL)<>(x.order_id IS NULL)
 OR (i.opening_id IS NOT NULL AND (b.opening_id IS NULL OR b.account_id IS NOT s.account OR b.wallet_key IS NOT s.wallet
   OR x.actual IS NOT json_extract(s.awards,'$."'||i.a9_raw||'-'||coalesce(i.reward_id,0)||'"'))))
 OR  EXISTS(SELECT 'extra_opening' FROM p0_opened x
 LEFT JOIN presale_box_items i ON i.order_id=x.order_id AND i.box_no=x.box_no
 WHERE i.opening_id IS NULL)
 OR  EXISTS(SELECT 'prior_receipt' FROM p3_prior_receipts t LEFT JOIN presale_box_openings b USING(opening_id)
 WHERE b.recipient_tx_hash IS NOT t.receipt OR EXISTS(SELECT 1 FROM p0_box_credits c WHERE c.opening_id=t.opening_id)
 OR EXISTS(SELECT 1 FROM p1_deferred_credit d WHERE d.opening_id=t.opening_id))
 OR  EXISTS(SELECT 'credit' FROM presale_box_openings b
 LEFT JOIN presale_payouts p ON p.payout_id='a9:'||b.opening_id
 LEFT JOIN p3_prior_receipts t USING(opening_id)
 LEFT JOIN p0_box_credits c USING(opening_id)
 LEFT JOIN p1_deferred_credit d USING(opening_id)
 WHERE p.order_id IS NOT b.opening_id OR p.recipient IS NOT b.wallet_key OR p.kind IS NOT 'A9'
 OR (p.status='CONFIRMED') IS NOT (b.recipient_tx_hash IS NOT NULL)
 OR (c.opening_id IS NOT NULL AND (c.receipt IS NOT b.recipient_tx_hash OR c.account IS NOT b.account_id OR c.amount IS NOT p.amount))
 OR (d.opening_id IS NOT NULL AND (d.receipt IS NOT b.recipient_tx_hash OR d.wallet IS NOT b.wallet_key OR d.account IS NOT b.account_id OR d.posted IS NOT (c.opening_id IS NOT NULL)))
 OR (b.recipient_tx_hash IS NOT NULL AND t.opening_id IS NULL AND c.opening_id IS NULL AND d.opening_id IS NULL));

INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM p3_order_audit);
