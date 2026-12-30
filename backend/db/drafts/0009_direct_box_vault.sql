-- Offline only. Preserve the 0007 checks for legacy orders. The extra branch
-- is generated from vaultOrderGuard(true) in src/vault-order-guard.mjs.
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
   ((o.status IN ('BOX_STORED','COMPLETED') AND o.last_error IS NULL AND o.refund_ton_nano='0'
    AND o.wallet_key=o.wallet_address AND o.open_mode='INSTANT' AND o.memo='buy:'||o.order_id)
    AND (o.bonus_rolled=1 AND json_type(o.checkout_quote_json,'$.quantity')='integer'
    AND json_extract(o.checkout_quote_json,'$.quantity') BETWEEN 1 AND 10
    AND json_extract(o.checkout_quote_json,'$.chestRewardVersion')='blind-box-v3'
    AND json_extract(o.checkout_quote_json,'$.network')='mainnet')
    AND (json_extract(o.checkout_quote_json,'$.orderId')=o.order_id
    AND json_extract(o.checkout_quote_json,'$.walletKey')=o.wallet_key
    AND json_extract(o.checkout_quote_json,'$.skuId')=o.sku_id
    AND json_extract(o.checkout_quote_json,'$.openMode')=o.open_mode)
    AND (json_extract(o.checkout_quote_json,'$.memo')=o.memo
    AND json_extract(o.checkout_quote_json,'$.createdAt')=o.created_at
    AND json_extract(o.checkout_quote_json,'$.expiresAt')=o.expires_at)
    AND (json_extract(o.checkout_quote_json,'$.principalNano')=o.ton_nano
    AND json_extract(o.checkout_quote_json,'$.deliveryFeeNano')='60000000'
    AND json_extract(o.checkout_quote_json,'$.payTonNano')=CAST(o.ton_nano+60000000 AS TEXT)
    AND json_extract(o.checkout_quote_json,'$.baseA9Raw')=o.a9_amount_raw)
    AND (SELECT count(*) FROM presale_inbound_txs WHERE order_id=o.order_id OR memo=o.memo)=1
    AND NOT EXISTS (SELECT 1 FROM presale_payouts WHERE order_id=o.order_id OR inbound_tx_hash=o.inbound_tx_hash)
    AND EXISTS (SELECT 1 FROM presale_inbound_txs i
      JOIN presale_order_reservations a ON a.order_id=o.order_id AND a.sku_id=o.sku_id
      JOIN direct_blind_rewards b ON b.sku=o.sku_id AND b.bonus='0'
      WHERE (i.tx_hash=o.inbound_tx_hash AND i.memo=o.memo AND i.order_id=o.order_id)
        AND (i.decision='CONFIRM' AND i.anomaly_status IS NULL AND i.refund_to IS NULL)
        AND i.value_nano=json_extract(o.checkout_quote_json,'$.payTonNano')
        AND (
      ((o.direct_entry=1 AND i.direct_reader=3 AND json_extract(o.checkout_quote_json,'$.version')=3
          AND json_extract(o.checkout_quote_json,'$.entry')='direct-v1')
        OR (o.direct_entry=0 AND json_extract(o.checkout_quote_json,'$.version')=2
          AND json_type(o.checkout_quote_json,'$.entry') IS NULL))
      AND i.sender=o.wallet_key AND i.to_address=json_extract(o.checkout_quote_json,'$.payTo')
      AND length(i.tx_hash) IN (43,44,64,66) AND i.to_address<>o.wallet_key)
        AND (o.ton_nano=CAST(b.principal*json_extract(o.checkout_quote_json,'$.quantity') AS TEXT)
        AND o.a9_amount_raw=CAST(b.base*json_extract(o.checkout_quote_json,'$.quantity') AS TEXT)
        AND a.bonus_status='SETTLED' AND a.base_a9_raw=o.a9_amount_raw)
        AND (a.reserved_bonus_raw=CAST(b.max_bonus*json_extract(o.checkout_quote_json,'$.quantity') AS TEXT)
        AND a.reserved_bonus_raw=json_extract(o.checkout_quote_json,'$.maxBoostA9Raw')
        AND a.settled_bonus_raw=o.bonus_a9_raw
        AND a.released_bonus_raw=CAST(a.reserved_bonus_raw-a.settled_bonus_raw AS TEXT))
        AND (SELECT count(*) FROM presale_box_items WHERE order_id=o.order_id)=json_extract(o.checkout_quote_json,'$.quantity')
        AND NOT EXISTS (SELECT 1 FROM presale_box_items x WHERE x.order_id=o.order_id AND
          (typeof(x.box_no)<>'integer' OR x.box_no NOT BETWEEN 1 AND json_extract(o.checkout_quote_json,'$.quantity')
            OR x.a9_raw NOT IN (SELECT CAST(base+bonus AS TEXT) FROM direct_blind_rewards WHERE sku=o.sku_id)))
        AND o.bonus_a9_raw=CAST((SELECT sum(CAST(a9_raw AS INTEGER)) FROM presale_box_items
          WHERE order_id=o.order_id)-o.a9_amount_raw AS TEXT))
    AND ((o.status='BOX_STORED' AND o.payout_tx_hash IS NULL)
      OR (o.status='COMPLETED' AND EXISTS (SELECT 1 FROM presale_box_items x
        JOIN presale_box_openings z ON z.opening_id=x.opening_id
        WHERE x.order_id=o.order_id AND z.recipient_tx_hash=o.payout_tx_hash)))
    AND NOT EXISTS (SELECT 1 FROM presale_box_items x WHERE x.order_id=o.order_id
      AND ((x.opening_id IS NULL AND (o.status='COMPLETED' OR x.cards_delivered_at IS NOT NULL))
        OR (x.opening_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM presale_box_openings z JOIN presale_payouts p ON p.order_id=z.opening_id
          WHERE (z.opening_id=x.opening_id AND z.wallet_key=o.wallet_key AND z.network='mainnet' AND z.account_id=o.tg_user_id)
            AND EXISTS (SELECT 1 FROM json_each(z.items_json) k
              WHERE json_extract(k.value,'$.orderId')=o.order_id AND json_extract(k.value,'$.number')=x.box_no)
            AND (p.payout_id='a9:'||z.opening_id AND p.kind='A9' AND p.recipient=o.wallet_key)
            AND (p.inbound_tx_hash IS NULL AND p.ambiguous=0 AND p.last_error IS NULL)
            AND p.amount=CAST((SELECT sum(CAST(a9_raw AS INTEGER)) FROM presale_box_items
              WHERE opening_id=z.opening_id) AS TEXT)
            AND ((o.status='BOX_STORED' AND z.recipient_tx_hash IS NULL
                AND p.status IN ('PENDING','BROADCASTING','SENT','RETRY'))
              OR (p.status='CONFIRMED' AND z.delivered_at IS NOT NULL
                AND length(z.recipient_tx_hash)>=43 AND length(p.tx_hash)>=43
                AND p.tx_hash<>z.recipient_tx_hash AND o.inbound_tx_hash NOT IN (p.tx_hash,z.recipient_tx_hash))))))))
   OR json_type(o.checkout_quote_json,'$.quantity') IS NULL
   AND o.status='COMPLETED' AND o.last_error IS NULL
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
