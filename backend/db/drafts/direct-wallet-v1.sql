-- Candidate only. Drain old writers and reviewers before installation.
ALTER TABLE presale_orders ADD COLUMN direct_entry INTEGER NOT NULL DEFAULT 0 CHECK(direct_entry IN (0,1));
-- statement
ALTER TABLE presale_orders ADD COLUMN direct_proof TEXT;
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
CREATE TRIGGER direct_wallet_guard BEFORE INSERT ON presale_orders
WHEN (NEW.direct_entry=1 AND (length(coalesce(NEW.direct_proof,''))<>64 OR EXISTS (
  SELECT 1 FROM presale_orders h WHERE h.wallet_key IS NULL OR h.wallet_address IS NOT h.wallet_key
    OR length(h.wallet_key)<>66 OR substr(h.wallet_key,1,2)<>'0:' OR substr(h.wallet_key,3) GLOB '*[^0-9a-f]*'
)))
OR ((NEW.direct_entry=1 OR EXISTS(SELECT 1 FROM presale_orders WHERE direct_entry=1))
 AND (NEW.wallet_key IS NULL OR NEW.wallet_address IS NOT NEW.wallet_key OR length(NEW.wallet_key)<>66
   OR substr(NEW.wallet_key,1,2)<>'0:' OR substr(NEW.wallet_key,3) GLOB '*[^0-9a-f]*'))
OR EXISTS (
 SELECT 1 FROM presale_orders o
 WHERE (NEW.direct_entry=1 OR o.direct_entry=1)
 AND (o.wallet_key=NEW.wallet_key OR o.wallet_key IS NULL OR o.wallet_address IS NOT o.wallet_key)
 AND NOT (
   o.status='COMPLETED' AND length(coalesce(o.inbound_tx_hash,''))>=43
   AND length(coalesce(o.payout_tx_hash,''))>=43 AND o.refund_ton_nano='0'
   AND EXISTS (SELECT 1 FROM presale_inbound_txs i WHERE i.tx_hash=o.inbound_tx_hash
     AND i.order_id=o.order_id AND i.memo=o.memo AND i.decision='CONFIRM' AND i.sender=o.wallet_key
     AND i.value_nano=json_extract(o.checkout_quote_json,'$.payTonNano')
     AND i.to_address=json_extract(o.checkout_quote_json,'$.payTo')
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
     JOIN quest_cards c ON c.card_id=d.card_id AND c.tier=d.tier AND c.source_kind='CHEST'
     WHERE d.order_id=o.order_id AND d.tier=r.tier))
   AND NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans d WHERE d.order_id=o.order_id
     AND (d.status<>'MINTED' OR d.card_id IS NULL OR d.sku_id<>o.sku_id OR d.wallet_key IS NOT o.wallet_key))
 ))
BEGIN SELECT RAISE(ABORT,'DIRECT_ORDER_UNRESOLVED'); END;
-- statement
ALTER TABLE wallet_payment_intents ADD COLUMN direct_proof TEXT;
-- statement
CREATE TRIGGER direct_review_guard BEFORE INSERT ON wallet_payment_intents
WHEN EXISTS (SELECT 1 FROM presale_orders o WHERE o.order_id=substr(NEW.intent_id,11)
  AND NEW.intent_id='web17-pay:'||o.order_id AND o.direct_entry=1
  AND (NEW.direct_proof IS NULL OR NEW.direct_proof IS NOT o.direct_proof))
BEGIN SELECT RAISE(ABORT,'DIRECT_REVIEW_REQUIRED'); END;
