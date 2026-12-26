-- Candidate only. Drain old writers and reviewers before installation.
ALTER TABLE presale_orders ADD COLUMN direct_entry INTEGER NOT NULL DEFAULT 0 CHECK(direct_entry IN (0,1));
-- statement
ALTER TABLE presale_orders ADD COLUMN direct_proof TEXT;
-- statement
ALTER TABLE presale_orders ADD COLUMN direct_cancelled_at INTEGER;
-- statement
CREATE TABLE direct_authorizations(
 order_id TEXT PRIMARY KEY NOT NULL, valid_until INTEGER NOT NULL, payload_hash TEXT NOT NULL
);
-- statement
CREATE TRIGGER direct_cutoff BEFORE UPDATE OF expires_at,status ON presale_orders
WHEN OLD.direct_entry=1 AND (NEW.expires_at IS NOT OLD.expires_at OR
 (OLD.status='PENDING_PAYMENT' AND NEW.status IN ('EXPIRED','CANCELLED') AND OLD.expires_at>=unixepoch()
  AND (NEW.direct_cancelled_at IS NULL OR EXISTS (SELECT 1 FROM direct_authorizations WHERE order_id=OLD.order_id) OR EXISTS (
    SELECT 1 FROM wallet_payment_intents WHERE intent_id='web17-pay:'||OLD.order_id))))
BEGIN SELECT RAISE(ABORT,'DIRECT_REVIEW_ACTIVE'); END;
-- statement
ALTER TABLE presale_orders ADD COLUMN direct_session TEXT;
-- statement
CREATE TRIGGER direct_identity BEFORE UPDATE OF direct_entry,direct_session,direct_proof,wallet_address,wallet_key,checkout_quote_json,order_id,memo ON presale_orders
WHEN NEW.direct_entry IS NOT OLD.direct_entry OR NEW.direct_session IS NOT OLD.direct_session
 OR NEW.direct_proof IS NOT OLD.direct_proof OR NEW.checkout_quote_json IS NOT OLD.checkout_quote_json
 OR NEW.order_id IS NOT OLD.order_id OR NEW.memo IS NOT OLD.memo
 OR ((NEW.wallet_key IS NOT OLD.wallet_key OR NEW.wallet_address IS NOT OLD.wallet_address)
   AND (OLD.direct_entry=1 OR EXISTS(SELECT 1 FROM presale_orders WHERE direct_entry=1)))
BEGIN SELECT RAISE(ABORT,'DIRECT_IDENTITY_LOCKED'); END;
-- statement
CREATE INDEX direct_wallet_status ON presale_orders(wallet_key,status);
-- statement
-- Immutable fixed-2x-v1 schedule, checked against paid-chest-rewards.mjs.
CREATE VIEW direct_fixed_rewards(sku,tier,qty) AS VALUES
  ('chest_bronze','T2',3),
  ('chest_silver','T3',1),
  ('chest_silver','T2',6),
  ('chest_gold','T3',3),
  ('chest_gold','T2',5),
  ('chest_platinum','T3',7),
  ('chest_platinum','T2',4),
  ('chest_diamond','T4',3),
  ('chest_diamond','T3',9),
  ('chest_legendary','T4',20),
  ('chest_legendary','T3',5);
-- statement
CREATE TABLE direct_receipts (
 order_id TEXT PRIMARY KEY NOT NULL, inbound TEXT UNIQUE NOT NULL, debit TEXT UNIQUE NOT NULL,
 credit TEXT UNIQUE NOT NULL, message TEXT UNIQUE NOT NULL, query_id TEXT NOT NULL,
 recipient TEXT NOT NULL, amount TEXT NOT NULL, quote TEXT NOT NULL, legacy_binding TEXT
);
-- statement
CREATE TRIGGER direct_receipt_lock BEFORE UPDATE ON direct_receipts
BEGIN SELECT RAISE(ABORT,'DIRECT_RECEIPT_IMMUTABLE'); END;
-- statement
CREATE TABLE direct_scan_proofs(
 address TEXT NOT NULL, lt TEXT NOT NULL, hash TEXT NOT NULL,
 since_sec INTEGER NOT NULL, through_sec INTEGER NOT NULL, block_no INTEGER NOT NULL,
 prior_lt TEXT NOT NULL, prior_hash TEXT NOT NULL,
 PRIMARY KEY(address,lt,hash)
);
-- statement
CREATE TABLE direct_closures (
 order_id TEXT PRIMARY KEY NOT NULL, quote TEXT NOT NULL, state TEXT NOT NULL,
 through_sec INTEGER NOT NULL, witnesses TEXT NOT NULL
);
-- statement
CREATE TABLE direct_refunds (
 order_id TEXT PRIMARY KEY NOT NULL, inbound TEXT UNIQUE NOT NULL,
 credit TEXT UNIQUE NOT NULL, amount TEXT NOT NULL, recipient TEXT NOT NULL
);
-- statement
-- A single offline-reviewed pre-upgrade pair. No authority to write a scan
-- edge or a cursor. This table has no write template in the Runner bridge.
CREATE TABLE direct_legacy_window(
 id INTEGER PRIMARY KEY CHECK(id=1), first_id TEXT NOT NULL, second_id TEXT NOT NULL,
 from_sec INTEGER NOT NULL, to_sec INTEGER NOT NULL, anchors TEXT NOT NULL,
 CHECK(first_id<second_id AND from_sec>0 AND to_sec>from_sec AND json_valid(anchors)
   AND json_extract(anchors,'$.digest') IS 'c8b801b0b4647fe5790188bb3282949092ad5daf306f585e9b6ebecafbc86fcc'
   AND from_sec=1797815595 AND to_sec=1798294133
   AND json_extract(anchors,'$.start.seq') IS 113161117 AND json_extract(anchors,'$.finish.seq') IS 114338856
   AND json_extract(anchors,'$.start.time') IS from_sec AND json_extract(anchors,'$.finish.time') IS to_sec)
);
-- statement
CREATE TRIGGER direct_window_lock BEFORE UPDATE ON direct_legacy_window
BEGIN SELECT RAISE(ABORT,'DIRECT_WINDOW_IMMUTABLE'); END;
-- statement
CREATE VIEW direct_legacy_clear AS
SELECT o.order_id FROM presale_orders o JOIN direct_legacy_window x ON o.order_id IN (x.first_id,x.second_id)
WHERE (o.status='EXPIRED' AND o.direct_entry=0 AND o.last_error IS NULL AND o.direct_proof IS NULL)
 AND (o.wallet_key=o.wallet_address AND o.wallet_key=json_extract(o.checkout_quote_json,'$.walletKey')
   AND o.order_id=json_extract(o.checkout_quote_json,'$.orderId') AND o.memo='buy:'||o.order_id)
 AND (o.created_at=json_extract(o.checkout_quote_json,'$.createdAt') AND o.expires_at=json_extract(o.checkout_quote_json,'$.expiresAt')
   AND o.created_at>x.from_sec AND o.expires_at+3600<x.to_sec AND x.to_sec<=unixepoch())
 AND (o.sku_id=json_extract(o.checkout_quote_json,'$.skuId') AND o.ton_nano=json_extract(o.checkout_quote_json,'$.principalNano')
   AND o.open_mode=json_extract(o.checkout_quote_json,'$.openMode') AND o.a9_amount_raw=json_extract(o.checkout_quote_json,'$.baseA9Raw'))
 AND (o.inbound_tx_hash IS NULL AND o.payout_tx_hash IS NULL AND o.refund_ton_nano='0'
   AND o.bonus_a9_raw='0' AND o.direct_session IS NULL AND o.direct_cancelled_at IS NULL)
 AND NOT EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address LIKE 'v2-gap:%')
 AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)
 AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM direct_authorizations WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM wallet_payment_intents WHERE intent_id='web17-pay:'||o.order_id)
 AND NOT EXISTS (SELECT 1 FROM direct_receipts WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM direct_refunds WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM presale_order_reservations WHERE order_id=o.order_id AND status<>'RELEASED')
 AND NOT EXISTS (SELECT 1 FROM presale_gram_reservations WHERE order_id=o.order_id AND status<>'RELEASED')
 AND NOT EXISTS (SELECT 1 FROM quest_card_supply_reservations WHERE owner_type='CHEST' AND owner_ref=o.order_id AND status<>'RELEASED')
 AND NOT EXISTS (SELECT 1 FROM quest_card_chest_jobs WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM presale_referral_credits WHERE order_id=o.order_id);
-- statement
CREATE VIEW direct_closed AS
SELECT o.order_id FROM presale_orders o JOIN direct_closures x ON x.order_id=o.order_id
WHERE (x.state=o.status AND x.quote=o.checkout_quote_json AND o.last_error IS NULL
 AND x.through_sec>o.expires_at+3600 AND unixepoch()>o.expires_at+3600)
 AND (o.expires_at=json_extract(x.quote,'$.expiresAt') AND o.wallet_key=json_extract(x.quote,'$.walletKey'))
 AND (SELECT count(DISTINCT s.address) FROM json_each(x.witnesses) w
   JOIN direct_scan_proofs s ON s.address=json_extract(w.value,'$.address')
   AND s.lt=json_extract(w.value,'$.lt') AND s.hash=json_extract(w.value,'$.hash')
   WHERE s.since_sec<o.created_at AND s.through_sec>=x.through_sec AND s.block_no>0)=2
 AND NOT EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address LIKE 'v2-gap:%')
 AND NOT EXISTS (SELECT 1 FROM direct_authorizations WHERE order_id=o.order_id
   AND (valid_until>=x.through_sec OR valid_until>=unixepoch()))
 AND NOT EXISTS (SELECT 1 FROM wallet_payment_intents WHERE intent_id='web17-pay:'||o.order_id
    AND (expires_at IS NULL OR expires_at>=x.through_sec OR expires_at>=unixepoch()))
 AND (NOT EXISTS (SELECT 1 FROM quest_card_chest_jobs WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM presale_referral_credits WHERE order_id=o.order_id)
 AND NOT EXISTS (SELECT 1 FROM direct_receipts WHERE order_id=o.order_id))
 AND ((o.status IN ('EXPIRED','CANCELLED') AND o.inbound_tx_hash IS NULL AND o.payout_tx_hash IS NULL
    AND o.refund_ton_nano='0'
    AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)
    AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id=o.order_id))
 OR (o.status='REFUNDED' AND (SELECT count(*) FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)=1
    AND (SELECT count(*) FROM presale_payouts WHERE order_id=o.order_id)=1
    AND EXISTS (SELECT 1 FROM direct_refunds r JOIN presale_payouts p ON p.order_id=r.order_id
      JOIN presale_inbound_txs i ON i.tx_hash=r.inbound
      WHERE (r.order_id=o.order_id AND i.order_id=o.order_id AND i.memo=o.memo AND i.decision='REFUND')
       AND (i.sender=o.wallet_key AND i.to_address=json_extract(x.quote,'$.payTo')
       AND i.value_nano=json_extract(x.quote,'$.payTonNano') AND r.inbound=o.inbound_tx_hash)
       AND (r.credit=o.payout_tx_hash AND r.inbound<>r.credit AND r.recipient=o.wallet_key
       AND r.amount=o.refund_ton_nano AND CAST(r.amount AS INTEGER)>0)
       AND CAST(r.amount AS INTEGER)+CAST(json_extract(x.quote,'$.refundFeeNano') AS INTEGER)=CAST(i.value_nano AS INTEGER)
       AND (p.payout_id='refund:'||r.inbound AND p.kind='REFUND' AND p.status='CONFIRMED')
       AND (p.ambiguous=0 AND p.last_error IS NULL AND p.tx_hash=r.credit AND p.inbound_tx_hash=r.inbound)
       AND (p.amount=r.amount AND p.recipient=r.recipient))))
UNION ALL
SELECT order_id FROM direct_legacy_clear WHERE (SELECT count(*) FROM direct_legacy_clear)=2;
-- statement
CREATE TRIGGER direct_wallet_guard BEFORE INSERT ON presale_orders
WHEN (NEW.direct_entry=1 AND (json_extract(NEW.checkout_quote_json,'$.version') IS NOT 3
 OR json_extract(NEW.checkout_quote_json,'$.entry') IS NOT 'direct-v1'
 OR json_extract(NEW.checkout_quote_json,'$.walletKey') IS NOT NEW.wallet_key
 OR length(coalesce(NEW.direct_proof,''))<>64 OR NOT EXISTS (
  SELECT 1 FROM auth_wallet_sessions WHERE token_hash=NEW.direct_session AND wallet_key=NEW.wallet_key
   AND purpose='cookie' AND network='-239' AND revoked_at IS NULL AND expires_at>unixepoch()) OR EXISTS (
  SELECT 1 FROM presale_orders h WHERE h.wallet_key IS NULL
    OR CASE WHEN json_valid(h.checkout_quote_json) THEN
      json_extract(h.checkout_quote_json,'$.walletKey') IS NOT h.wallet_key
      OR json_extract(h.checkout_quote_json,'$.orderId') IS NOT h.order_id
      OR json_extract(h.checkout_quote_json,'$.network') IS NOT 'mainnet'
      ELSE 1 END OR h.wallet_address IS NOT h.wallet_key
    OR length(h.wallet_key)<>66 OR substr(h.wallet_key,1,2)<>'0:' OR substr(h.wallet_key,3) GLOB '*[^0-9a-f]*'
)))
OR ((NEW.direct_entry=1 OR EXISTS(SELECT 1 FROM presale_orders WHERE direct_entry=1))
 AND (NEW.wallet_key IS NULL OR NEW.wallet_address IS NOT NEW.wallet_key OR length(NEW.wallet_key)<>66
   OR substr(NEW.wallet_key,1,2)<>'0:' OR substr(NEW.wallet_key,3) GLOB '*[^0-9a-f]*'))
OR EXISTS (
 SELECT 1 FROM presale_orders o
 WHERE (NEW.direct_entry=1 OR o.direct_entry=1)
 AND (o.wallet_key=NEW.wallet_key OR o.wallet_key IS NULL OR o.wallet_address IS NOT o.wallet_key)
 AND NOT EXISTS (SELECT 1 FROM direct_closed WHERE order_id=o.order_id)
 AND NOT coalesce((
   o.status='COMPLETED' AND o.last_error IS NULL
   AND (SELECT count(*) FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)=1
   AND (SELECT count(*) FROM presale_payouts WHERE order_id=o.order_id)=1
   AND EXISTS (SELECT 1 FROM direct_receipts r JOIN presale_payouts p ON p.order_id=r.order_id
     WHERE r.order_id=o.order_id AND r.inbound=o.inbound_tx_hash AND r.debit=p.tx_hash
       AND r.credit=o.payout_tx_hash AND r.quote=o.checkout_quote_json AND r.recipient=o.wallet_key
       AND r.amount=p.amount AND r.query_id=CAST(p.query_id AS TEXT) AND p.inbound_tx_hash=r.inbound
       AND (r.legacy_binding IS NULL OR (p.payout_id='a9:'||o.order_id
         AND p.payout_id=json_extract(r.legacy_binding,'$.payout')))
       AND p.last_error IS NULL AND r.debit<>r.credit AND r.inbound NOT IN (r.debit,r.credit))
    AND length(coalesce(o.inbound_tx_hash,''))>=43
   AND length(coalesce(o.payout_tx_hash,''))>=43 AND o.refund_ton_nano='0'
   AND EXISTS (SELECT 1 FROM presale_inbound_txs i JOIN direct_receipts r ON r.order_id=i.order_id
     WHERE i.tx_hash=o.inbound_tx_hash AND i.order_id=o.order_id AND i.memo=o.memo AND i.decision='CONFIRM'
     AND i.value_nano=json_extract(o.checkout_quote_json,'$.payTonNano')
     AND (r.legacy_binding IS NULL OR (i.created_at=json_extract(r.legacy_binding,'$.paidAt')
       AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs other WHERE other.tx_hash IS NOT r.inbound
         AND (other.tx_hash IN (SELECT value FROM json_each(r.legacy_binding,'$.exact'))
           OR lower(other.tx_hash) IN (SELECT value FROM json_each(r.legacy_binding,'$.hex'))))
       AND NOT EXISTS (SELECT 1 FROM presale_payouts other WHERE other.payout_id IS NOT 'a9:'||o.order_id
         AND (other.inbound_tx_hash IN (SELECT value FROM json_each(r.legacy_binding,'$.exact'))
           OR lower(other.inbound_tx_hash) IN (SELECT value FROM json_each(r.legacy_binding,'$.hex'))))))
     AND CASE WHEN r.legacy_binding IS NULL OR json_type(r.legacy_binding,'$.review')='null' THEN
       i.sender=o.wallet_key AND i.to_address=json_extract(o.checkout_quote_json,'$.payTo')
     ELSE o.direct_entry=0 AND i.direct_reader=0 AND json_extract(o.checkout_quote_json,'$.version')=2
       AND o.open_mode='INSTANT' AND o.bonus_a9_raw='0'
       AND i.sender=upper(o.wallet_key) AND i.refund_to IS NULL AND i.anomaly_status IS NULL
       AND EXISTS (SELECT 1 FROM wallet_payment_intents w WHERE w.intent_id='web17-pay:'||o.order_id
         AND w.wallet_key=o.wallet_key AND w.network='-239' AND w.action='presale' AND w.status='VERIFIED'
         AND w.direct_proof IS NULL AND w.consumed_at IS NULL AND w.amount=i.value_nano
         AND i.to_address=upper(w.target_address)
         AND json_extract(r.legacy_binding,'$.review')=json_array(i.sender,i.to_address,i.created_at,w.target_address,
           w.payload_hash,w.created_at,w.expires_at,o.created_at,o.expires_at,o.ton_nano,o.sku_id,o.memo))
     END
     AND json_extract(o.checkout_quote_json,'$.chestRewardVersion')='fixed-2x-v1')
   AND EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id AND p.kind='A9'
     AND p.status='CONFIRMED' AND p.ambiguous=0 AND p.recipient=o.wallet_key AND p.amount=o.a9_amount_raw
     AND length(coalesce(p.tx_hash,''))>=43)
   AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id AND p.kind='REFUND')
   AND EXISTS (SELECT 1 FROM quest_card_chest_jobs j WHERE j.order_id=o.order_id AND j.status='DONE')
   AND EXISTS (SELECT 1 FROM direct_fixed_rewards WHERE sku=o.sku_id)
   AND (SELECT COUNT(*) FROM quest_card_chest_drop_plans WHERE order_id=o.order_id)
       =(SELECT SUM(qty) FROM direct_fixed_rewards WHERE sku=o.sku_id)
   AND NOT EXISTS (SELECT 1 FROM direct_fixed_rewards r WHERE r.sku=o.sku_id AND r.qty<>(
     SELECT COUNT(DISTINCT d.card_id) FROM quest_card_chest_drop_plans d
     JOIN quest_cards c ON c.card_id=d.card_id AND c.tier=d.tier AND c.source_kind='CHEST' AND c.source_ref=o.order_id
     WHERE d.order_id=o.order_id AND d.tier=r.tier))
   AND NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans d WHERE d.order_id=o.order_id
     AND (d.status<>'MINTED' OR d.card_id IS NULL OR d.sku_id<>o.sku_id OR d.wallet_key IS NOT o.wallet_key))
 ),0))
BEGIN SELECT RAISE(ABORT,'DIRECT_ORDER_UNRESOLVED'); END;
-- statement
ALTER TABLE wallet_payment_intents ADD COLUMN direct_proof TEXT;
-- statement
CREATE TABLE direct_control(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),epoch INTEGER NOT NULL CHECK(typeof(epoch)='integer' AND epoch>=0));
-- statement
CREATE TABLE direct_order_epoch(order_id TEXT PRIMARY KEY NOT NULL,epoch INTEGER NOT NULL);
-- statement
CREATE TRIGGER direct_stamp AFTER INSERT ON presale_orders WHEN NEW.direct_entry=1
BEGIN
 INSERT INTO direct_order_epoch(order_id,epoch) VALUES(NEW.order_id,(SELECT epoch FROM direct_control WHERE id=1 AND enabled=1));
END;
-- statement
CREATE VIEW direct_active_orders AS SELECT e.order_id FROM direct_order_epoch e JOIN direct_control c
 ON c.id=1 AND c.enabled=1 AND c.epoch=e.epoch;
-- statement
CREATE TRIGGER direct_review_guard BEFORE INSERT ON wallet_payment_intents
WHEN EXISTS (SELECT 1 FROM presale_orders o WHERE o.order_id=substr(NEW.intent_id,11)
  AND NEW.intent_id='web17-pay:'||o.order_id AND o.direct_entry=1
  AND (NOT EXISTS(SELECT 1 FROM direct_active_orders WHERE order_id=o.order_id) OR o.status<>'PENDING_PAYMENT' OR o.direct_cancelled_at IS NOT NULL
    OR o.wallet_key IS NOT NEW.wallet_key OR o.expires_at<=unixepoch()+30
    OR NOT EXISTS (SELECT 1 FROM auth_wallet_sessions WHERE token_hash=o.direct_session
      AND wallet_key=o.wallet_key AND revoked_at IS NULL AND expires_at>unixepoch() AND purpose='cookie')
    OR NEW.direct_proof IS NULL OR NEW.direct_proof IS NOT o.direct_proof))
BEGIN SELECT RAISE(ABORT,'DIRECT_REVIEW_REQUIRED'); END;
-- statement
CREATE TRIGGER direct_consume AFTER INSERT ON wallet_payment_intents
WHEN EXISTS (SELECT 1 FROM presale_orders WHERE direct_entry=1 AND NEW.intent_id='web17-pay:'||order_id)
BEGIN
 INSERT INTO direct_authorizations(order_id,valid_until,payload_hash)
 VALUES(substr(NEW.intent_id,11),NEW.expires_at,NEW.payload_hash);
END;
-- statement
CREATE TRIGGER direct_review_immutable BEFORE UPDATE OF intent_id,expires_at,direct_proof,payload_hash,wallet_key ON wallet_payment_intents
WHEN EXISTS (SELECT 1 FROM direct_authorizations WHERE OLD.intent_id='web17-pay:'||order_id)
BEGIN SELECT RAISE(ABORT,'DIRECT_REVIEW_IMMUTABLE'); END;
-- statement
CREATE VIEW direct_dispatch_ready AS
SELECT h.runner_id AS runner_id,json_extract(h.meta_json,'$.directSale') AS sale,
       json_extract(h.meta_json,'$.directMaster') AS master
 FROM runner_heartbeats h
 JOIN runner_leases l ON l.lease_key='container:'||h.runner_id
 AND length(trim(h.runner_id))>0 AND typeof(l.owner_id)='text' AND length(trim(l.owner_id))>0
 AND typeof(l.lease_until)='integer' AND l.lease_until>unixepoch() AND typeof(l.lease_epoch)='integer'
 AND l.lease_epoch>0 AND json_type(h.meta_json,'$.checkoutLeaseEpoch')='integer'
 AND l.lease_epoch=json_extract(h.meta_json,'$.checkoutLeaseEpoch')
 AND json_extract(h.meta_json,'$.checkoutRunnerVersion')='a9-v175-r4-lease-v1'
 AND NOT EXISTS (SELECT 1 FROM runner_leases other WHERE other.lease_key GLOB 'container:*'
   AND other.lease_key<>l.lease_key AND other.lease_until>=unixepoch())
WHERE h.network='mainnet' AND h.role='payout_daemon'
 AND h.last_seen_at BETWEEN unixepoch()-120 AND unixepoch()
 AND json_extract(h.meta_json,'$.status')='ok' AND json_type(h.meta_json,'$.executeLive')='true'
 AND json_type(h.meta_json,'$.directV3')='true'
 AND json_type(h.meta_json,'$.signerReady')='true'
 AND json_type(h.meta_json,'$.walletMatched')='true'
 AND json_type(h.meta_json,'$.broadcastEnabled')='true'
 AND json_extract(h.meta_json,'$.directHot')=json_extract(h.meta_json,'$.inventory.presale.walletAddress')
 AND json_extract(h.meta_json,'$.directHot')<>json_extract(h.meta_json,'$.directSale')
 AND json_extract(h.meta_json,'$.directMaster')=json_extract(h.meta_json,'$.inventory.presale.jettonMaster')
 AND NOT EXISTS (SELECT 1 FROM runner_heartbeats r WHERE r.network=h.network AND r.role=h.role
   AND r.last_seen_at>=h.last_seen_at AND (r.last_seen_at>h.last_seen_at OR
     json_extract(r.meta_json,'$.status') IS NOT 'ok' OR json_type(r.meta_json,'$.executeLive') IS NOT 'true'
     OR json_type(r.meta_json,'$.directV3') IS NOT 'true'
     OR json_extract(r.meta_json,'$.directSale') IS NOT json_extract(h.meta_json,'$.directSale')
     OR json_extract(r.meta_json,'$.directHot') IS NOT json_extract(h.meta_json,'$.directHot')
     OR json_extract(r.meta_json,'$.directMaster') IS NOT json_extract(h.meta_json,'$.directMaster')));
-- statement
CREATE TRIGGER direct_ordinary_review BEFORE INSERT ON wallet_payment_intents
WHEN NEW.action='presale' AND EXISTS(SELECT 1 FROM presale_orders WHERE direct_entry=1)
 AND EXISTS(SELECT 1 FROM presale_orders o WHERE o.order_id=substr(NEW.intent_id,11)
   AND NEW.intent_id='web17-pay:'||o.order_id AND o.direct_entry=0
   AND NOT EXISTS(SELECT 1 FROM direct_dispatch_ready d JOIN runner_heartbeats h ON h.runner_id=d.runner_id
     WHERE (d.sale=json_extract(o.checkout_quote_json,'$.payTo') OR
       json_extract(h.meta_json,'$.directHot')=json_extract(o.checkout_quote_json,'$.payTo') OR
       (json_extract(h.meta_json,'$.directHot')=json_extract(h.meta_json,'$.directHotAliases[0]') AND
        json_extract(o.checkout_quote_json,'$.payTo') IN (SELECT value FROM json_each(h.meta_json,'$.directHotAliases'))) OR
       (d.sale=json_extract(h.meta_json,'$.directSaleAliases[0]') AND
        json_extract(o.checkout_quote_json,'$.payTo') IN (SELECT value FROM json_each(h.meta_json,'$.directSaleAliases'))))
       AND (d.master=json_extract(o.checkout_quote_json,'$.jettonMasterAddress') OR
       (d.master=json_extract(h.meta_json,'$.directMasterAliases[0]') AND
        json_extract(o.checkout_quote_json,'$.jettonMasterAddress') IN (SELECT value FROM json_each(h.meta_json,'$.directMasterAliases'))))))
BEGIN SELECT RAISE(ABORT,'DIRECT_RUNNER_REQUIRED'); END;
-- statement
CREATE VIEW direct_runner_ready AS
SELECT d.sale,d.master FROM direct_dispatch_ready d JOIN runner_heartbeats h
 ON h.runner_id=d.runner_id AND h.network='mainnet' AND h.role='payout_daemon'
 AND json_extract(h.meta_json,'$.directSale')=d.sale AND json_extract(h.meta_json,'$.directMaster')=d.master
WHERE EXISTS(SELECT 1 FROM direct_control WHERE id=1 AND enabled=1)
 AND NOT EXISTS (SELECT 1 FROM runner_heartbeats r WHERE r.network=h.network AND r.role=h.role
    AND r.last_seen_at>=unixepoch()-180 AND (r.last_seen_at>h.last_seen_at OR
      json_extract(r.meta_json,'$.directSale') IS NOT json_extract(h.meta_json,'$.directSale') OR
      json_extract(r.meta_json,'$.directMaster') IS NOT json_extract(h.meta_json,'$.directMaster') OR
      json_extract(r.meta_json,'$.directHot') IS NOT json_extract(h.meta_json,'$.directHot') OR
      json_type(r.meta_json,'$.directV3') IS NOT 'true' OR json_extract(r.meta_json,'$.status') IS NOT 'ok'));
-- statement
CREATE TRIGGER direct_new_runner BEFORE INSERT ON presale_orders
WHEN NEW.direct_entry=1 AND (NOT EXISTS (SELECT 1 FROM direct_runner_ready
 WHERE sale=json_extract(NEW.checkout_quote_json,'$.payTo') AND master=json_extract(NEW.checkout_quote_json,'$.jettonMasterAddress'))
 OR EXISTS (SELECT 1 FROM runner_leases WHERE lease_key LIKE 'presale_payout:%'
   AND lease_until>=unixepoch() AND owner_id NOT LIKE 'v3:%'))
BEGIN SELECT RAISE(ABORT,'DIRECT_RUNNER_REQUIRED'); END;
-- statement
ALTER TABLE presale_inbound_txs ADD COLUMN direct_reader INTEGER NOT NULL DEFAULT 0;
-- statement
CREATE TRIGGER direct_inbound_reader BEFORE INSERT ON presale_inbound_txs
WHEN NEW.direct_reader<>3 AND EXISTS(SELECT 1 FROM presale_orders o WHERE o.direct_entry=1
 AND (o.order_id=NEW.order_id OR o.memo=NEW.memo))
BEGIN SELECT RAISE(ABORT,'DIRECT_RUNNER_REQUIRED'); END;
-- statement
ALTER TABLE chain_scan_cursors ADD COLUMN direct_reader INTEGER NOT NULL DEFAULT 0;
-- statement
CREATE TRIGGER direct_cursor_reader BEFORE INSERT ON chain_scan_cursors
WHEN NEW.direct_reader<>3 AND EXISTS(SELECT 1 FROM presale_orders WHERE direct_entry=1)
BEGIN SELECT RAISE(ABORT,'DIRECT_RUNNER_REQUIRED'); END;
-- statement
CREATE TRIGGER direct_runner_lease BEFORE INSERT ON runner_leases
WHEN NEW.lease_key LIKE 'presale_payout:%' AND NEW.owner_id NOT LIKE 'v3:%'
 AND EXISTS(SELECT 1 FROM presale_orders WHERE direct_entry=1)
BEGIN SELECT RAISE(ABORT,'DIRECT_RUNNER_REQUIRED'); END;
-- statement
CREATE TRIGGER direct_queue_reader BEFORE UPDATE OF status ON presale_orders
WHEN OLD.direct_entry=1 AND OLD.status='PAYMENT_CONFIRMED'
 AND NEW.status='NEEDS_REVIEW' AND NEW.last_error='QUOTE_REVIEW_REQUIRED'
BEGIN SELECT RAISE(ABORT,'DIRECT_QUOTE_RECHECK_REQUIRED'); END;
-- statement
ALTER TABLE chain_scan_cursors ADD COLUMN direct_prior_lt TEXT;
-- statement
ALTER TABLE chain_scan_cursors ADD COLUMN direct_prior_hash TEXT;
-- statement
ALTER TABLE chain_scan_cursors ADD COLUMN direct_prior_time INTEGER;
-- statement
CREATE TRIGGER direct_cursor_monotone BEFORE UPDATE ON chain_scan_cursors
WHEN OLD.wallet_address LIKE '0:%' AND (
 NEW.wallet_address IS NOT OLD.wallet_address OR NEW.last_lt IS NULL OR NEW.last_lt GLOB '*[^0-9]*'
 OR substr(NEW.last_lt,1,1)='0' OR length(NEW.last_lt)<length(OLD.last_lt)
 OR (length(NEW.last_lt)=length(OLD.last_lt) AND CAST(NEW.last_lt AS TEXT)<CAST(OLD.last_lt AS TEXT))
 OR (NEW.last_lt=OLD.last_lt AND NEW.last_hash IS NOT OLD.last_hash))
BEGIN SELECT RAISE(ABORT,'DIRECT_CURSOR_CONFLICT'); END;
-- statement
-- An assertion statement in a D1 batch inserts no rows on success. A stale
-- snapshot fails the constraint and rolls back all preceding alias updates.
CREATE TABLE direct_history_assert(verified INTEGER NOT NULL CHECK(verified=1));
-- statement
CREATE INDEX direct_entry_lookup ON presale_orders(direct_entry,order_id);
-- statement
CREATE TABLE direct_history_check(order_id TEXT PRIMARY KEY NOT NULL,pass_id TEXT NOT NULL,evidence TEXT NOT NULL);
