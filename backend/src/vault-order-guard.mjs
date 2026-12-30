// A confirmed payment stores 1–10 immutable awards. Opening them is a
// separate operation and may pay several orders together. Never accept a
// status alone, or let a vault row take the old one-payout-per-order path.
// The same predicate runs inside the ordinary INSERT and the Direct trigger.
// All SQL fragments are static. Ordinary binds a single catalog row and a
// second parameter containing the independently verified payer tuples.
export const vaultIdentity = `json_array(o.order_id,o.status,o.wallet_key,
  json_extract(o.checkout_quote_json,'$.payTo'),i.tx_hash,i.sender,i.to_address,i.refund_to,
  o.payout_tx_hash,(SELECT target_address FROM wallet_payment_intents
    WHERE intent_id='web17-pay:'||o.order_id))`;

// Keep related AND terms grouped. D1 caps the full SQLite expression
// tree at depth 100, including the surrounding INSERT and nested views.
export function vaultOrderGuard(direct = false, identified = false) {
  const quantity = "json_extract(o.checkout_quote_json,'$.quantity')";
  const source = direct ? "direct_blind_rewards" : `(
    SELECT json_extract(value,'$.sku') sku,json_extract(value,'$.principal') principal,
      json_extract(value,'$.base') base,json_extract(value,'$.maximum') max_bonus,
      json_extract(value,'$.awards') awards FROM json_each(?))`;
  const identity = direct ? `
      ((o.direct_entry=1 AND i.direct_reader=3 AND json_extract(o.checkout_quote_json,'$.version')=3
          AND json_extract(o.checkout_quote_json,'$.entry')='direct-v1')
        OR (o.direct_entry=0 AND json_extract(o.checkout_quote_json,'$.version')=2
          AND json_type(o.checkout_quote_json,'$.entry') IS NULL))
      AND i.sender=o.wallet_key AND i.to_address=json_extract(o.checkout_quote_json,'$.payTo')
      AND length(i.tx_hash) IN (43,44,64,66) AND i.to_address<>o.wallet_key` :
    `EXISTS (SELECT 1 FROM json_each(?) seen WHERE seen.value=${vaultIdentity})`;
  const validReward = direct ?
    'SELECT CAST(base+bonus AS TEXT) FROM direct_blind_rewards WHERE sku=o.sku_id' :
    identified ? "SELECT json_extract(value,'$.a9Raw') FROM json_each(b.awards) WHERE json_extract(value,'$.rewardId')=x.reward_id" :
    'SELECT value FROM json_each(b.awards)';
  return `(o.status IN ('BOX_STORED','COMPLETED') AND o.last_error IS NULL AND o.refund_ton_nano='0'
    AND o.wallet_key=o.wallet_address AND o.open_mode='INSTANT' AND o.memo='buy:'||o.order_id)
    AND (o.bonus_rolled=1 AND json_type(o.checkout_quote_json,'$.quantity')='integer'
    AND ${quantity} BETWEEN 1 AND 10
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
      JOIN ${source} b ON b.sku=o.sku_id${direct ? " AND b.bonus='0'" : ''}
      WHERE (i.tx_hash=o.inbound_tx_hash AND i.memo=o.memo AND i.order_id=o.order_id)
        AND (i.decision='CONFIRM' AND i.anomaly_status IS NULL AND i.refund_to IS NULL)
        AND i.value_nano=json_extract(o.checkout_quote_json,'$.payTonNano')
        AND (${identity})
        AND (o.ton_nano=CAST(b.principal*${quantity} AS TEXT)
        AND o.a9_amount_raw=CAST(b.base*${quantity} AS TEXT)
        AND a.bonus_status='SETTLED' AND a.base_a9_raw=o.a9_amount_raw)
        AND (a.reserved_bonus_raw=CAST(b.max_bonus*${quantity} AS TEXT)
        AND a.reserved_bonus_raw=json_extract(o.checkout_quote_json,'$.maxBoostA9Raw')
        AND a.settled_bonus_raw=o.bonus_a9_raw
        AND a.released_bonus_raw=CAST(a.reserved_bonus_raw-a.settled_bonus_raw AS TEXT))
        AND (SELECT count(*) FROM presale_box_items WHERE order_id=o.order_id)=${quantity}
        AND NOT EXISTS (SELECT 1 FROM presale_box_items x WHERE x.order_id=o.order_id AND
          (typeof(x.box_no)<>'integer' OR x.box_no NOT BETWEEN 1 AND ${quantity}
            OR x.a9_raw NOT IN (${validReward})))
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
                AND p.tx_hash<>z.recipient_tx_hash AND o.inbound_tx_hash NOT IN (p.tx_hash,z.recipient_tx_hash)))))))`;
}
