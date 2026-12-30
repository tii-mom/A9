-- Offline Direct candidate only. Keep all prior orders, receipts, epochs and reservations.
-- Immutable blind-box-v3 joint awards, including the zero-bonus outcome.
CREATE VIEW direct_blind_rewards(sku,principal,base,max_bonus,bonus,cards) AS VALUES
  ('chest_v3_bronze','1990000000','2000000000000','10500000000000','0','{"T2":2}'),
  ('chest_v3_bronze','1990000000','2000000000000','10500000000000','500000000000','{"T2":3}'),
  ('chest_v3_bronze','1990000000','2000000000000','10500000000000','1000000000000','{"T2":3,"T1":5}'),
  ('chest_v3_bronze','1990000000','2000000000000','10500000000000','2000000000000','{"T2":5}'),
  ('chest_v3_bronze','1990000000','2000000000000','10500000000000','10500000000000','{"T3":1}'),
  ('chest_v3_diamond','9990000000','11000000000000','49000000000000','0','{"T3":1,"T2":1}'),
  ('chest_v3_diamond','9990000000','11000000000000','49000000000000','1000000000000','{"T3":1,"T2":3}'),
  ('chest_v3_diamond','9990000000','11000000000000','49000000000000','9000000000000','{"T3":2,"T2":1}'),
  ('chest_v3_diamond','9990000000','11000000000000','49000000000000','19000000000000','{"T3":2,"T2":10}'),
  ('chest_v3_diamond','9990000000','11000000000000','49000000000000','49000000000000','{"T3":4,"T2":10}'),
  ('chest_v3_gold','49990000000','70000000000000','430000000000000','0','{"T3":4,"T2":10}'),
  ('chest_v3_gold','49990000000','70000000000000','430000000000000','5000000000000','{"T3":5,"T2":20}'),
  ('chest_v3_gold','49990000000','70000000000000','430000000000000','30000000000000','{"T4":1}'),
  ('chest_v3_gold','49990000000','70000000000000','430000000000000','40000000000000','{"T4":1,"T3":1}'),
  ('chest_v3_gold','49990000000','70000000000000','430000000000000','80000000000000','{"T4":1,"T3":5}'),
  ('chest_v3_gold','49990000000','70000000000000','430000000000000','430000000000000','{"T4":1,"T3":10}'),
  ('chest_v3_legendary','99990000000','150000000000000','950000000000000','0','{"T4":1,"T3":2,"T2":10}'),
  ('chest_v3_legendary','99990000000','150000000000000','950000000000000','5000000000000','{"T4":1,"T3":4,"T2":10}'),
  ('chest_v3_legendary','99990000000','150000000000000','950000000000000','15000000000000','{"T4":1,"T3":7,"T2":10}'),
  ('chest_v3_legendary','99990000000','150000000000000','950000000000000','55000000000000','{"T4":1,"T3":9,"T2":10}'),
  ('chest_v3_legendary','99990000000','150000000000000','950000000000000','200000000000000','{"T4":2,"T3":5,"T2":10}'),
  ('chest_v3_legendary','99990000000','150000000000000','950000000000000','950000000000000','{"T4":2,"T3":20,"T2":10}');
-- statement
CREATE VIEW direct_order_rewards(order_id,tier,qty,amount) AS
 SELECT o.order_id,f.tier,f.qty,o.a9_amount_raw
 FROM presale_orders o JOIN direct_fixed_rewards f ON f.sku=o.sku_id
 WHERE json_extract(o.checkout_quote_json,'$.chestRewardVersion')='fixed-2x-v1'
   AND o.bonus_a9_raw='0'
 UNION ALL
 SELECT o.order_id,c.key,c.value,CAST(b.base+b.bonus AS TEXT)
 FROM presale_orders o JOIN direct_blind_rewards b ON b.sku=o.sku_id
 JOIN presale_order_reservations a ON a.order_id=o.order_id AND a.sku_id=o.sku_id
 JOIN json_each(b.cards) c
 WHERE json_extract(o.checkout_quote_json,'$.chestRewardVersion')='blind-box-v3'
   AND json_extract(o.checkout_quote_json,'$.skuId')=o.sku_id
   AND json_extract(o.checkout_quote_json,'$.principalNano')=b.principal AND o.ton_nano=b.principal
   AND json_extract(o.checkout_quote_json,'$.baseA9Raw')=b.base AND o.a9_amount_raw=b.base
   AND json_extract(o.checkout_quote_json,'$.maxBoostA9Raw')=b.max_bonus
   AND o.bonus_rolled=1 AND o.bonus_a9_raw=b.bonus
   AND a.bonus_status='SETTLED' AND a.base_a9_raw=b.base AND a.settled_bonus_raw=b.bonus
   AND a.reserved_bonus_raw=b.max_bonus AND a.released_bonus_raw=CAST(b.max_bonus-b.bonus AS TEXT);
-- statement
DROP TRIGGER direct_wallet_guard;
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
       AND o.open_mode='INSTANT'
       AND i.sender=upper(o.wallet_key) AND i.refund_to IS NULL AND i.anomaly_status IS NULL
       AND EXISTS (SELECT 1 FROM wallet_payment_intents w WHERE w.intent_id='web17-pay:'||o.order_id
         AND w.wallet_key=o.wallet_key AND w.network='-239' AND w.action='presale' AND w.status='VERIFIED'
         AND w.direct_proof IS NULL AND w.consumed_at IS NULL AND w.amount=i.value_nano
         AND i.to_address=upper(w.target_address)
         AND json_extract(r.legacy_binding,'$.review')=json_array(i.sender,i.to_address,i.created_at,w.target_address,
           w.payload_hash,w.created_at,w.expires_at,o.created_at,o.expires_at,o.ton_nano,o.sku_id,o.memo))
     END)
   AND EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id AND p.kind='A9'
     AND p.status='CONFIRMED' AND p.ambiguous=0 AND p.recipient=o.wallet_key
     AND EXISTS (SELECT 1 FROM direct_order_rewards a WHERE a.order_id=o.order_id AND a.amount=p.amount)
     AND length(coalesce(p.tx_hash,''))>=43)
   AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id AND p.kind='REFUND')
   AND EXISTS (SELECT 1 FROM quest_card_chest_jobs j WHERE j.order_id=o.order_id AND j.status='DONE')
   AND (SELECT COUNT(*) FROM quest_card_chest_drop_plans WHERE order_id=o.order_id)
       =(SELECT SUM(qty) FROM direct_order_rewards a WHERE a.order_id=o.order_id)
   AND NOT EXISTS (SELECT 1 FROM direct_order_rewards r WHERE r.order_id=o.order_id AND r.qty<>(
     SELECT COUNT(DISTINCT d.card_id) FROM quest_card_chest_drop_plans d
     JOIN quest_cards c ON c.card_id=d.card_id AND c.tier=d.tier AND c.source_kind='CHEST' AND c.source_ref=o.order_id
     WHERE d.order_id=o.order_id AND d.tier=r.tier))
   AND NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans d WHERE d.order_id=o.order_id
     AND (d.status<>'MINTED' OR d.card_id IS NULL OR d.sku_id<>o.sku_id OR d.wallet_key IS NOT o.wallet_key))
 ),0))
BEGIN SELECT RAISE(ABORT,'DIRECT_ORDER_UNRESOLVED'); END;
