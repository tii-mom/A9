// A cancellation may shorten expires_at. Retain the original deadline and
// require a clean, continuous scan beyond it. Recheck inside the release batch.
function predicate(direct){
 return `EXISTS(SELECT 1 FROM presale_orders o LEFT JOIN inv_admissions a USING(order_id)
 WHERE o.order_id=? AND o.memo<>'' AND o.last_error IS NULL
 AND NOT EXISTS(SELECT 1 FROM chain_scan_cursors WHERE wallet_address LIKE 'v2-gap:%')
 ${direct?"AND (o.direct_entry=0 OR EXISTS(SELECT 1 FROM direct_closed d WHERE d.order_id=o.order_id))":""}
 AND ((o.status IN ('PENDING_PAYMENT','PENDING_TON','EXPIRED','CANCELLED')
 AND o.expires_at>0 AND max(o.expires_at,coalesce(a.deadline,json_extract(o.checkout_quote_json,'$.expiresAt'),o.expires_at))<?
 AND o.inbound_tx_hash IS NULL AND o.payout_tx_hash IS NULL
 AND NOT EXISTS(SELECT 1 FROM presale_inbound_txs i WHERE i.order_id=o.order_id OR i.memo=o.memo)
 AND NOT EXISTS(SELECT 1 FROM presale_payouts p WHERE p.order_id=o.order_id)
 AND NOT EXISTS(SELECT 1 FROM presale_referral_credits c WHERE c.order_id=o.order_id))
 OR (o.status IN ('REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')
 AND (SELECT count(*) FROM presale_inbound_txs i WHERE i.order_id=o.order_id OR i.memo=o.memo)=1
 AND EXISTS(SELECT 1 FROM presale_payouts p JOIN presale_inbound_txs i ON i.tx_hash=p.inbound_tx_hash
 WHERE p.order_id=o.order_id AND p.kind='REFUND' AND p.status='CONFIRMED' AND p.ambiguous=0
 AND p.last_error IS NULL AND p.inbound_tx_hash=o.inbound_tx_hash AND p.tx_hash=o.payout_tx_hash
 AND p.tx_hash<>p.inbound_tx_hash AND i.order_id=o.order_id AND i.memo=o.memo AND i.decision='REFUND'
 AND p.amount=o.refund_ton_nano AND CAST(p.amount AS INTEGER)>0 AND p.recipient=o.wallet_key))))`;
}
export const inventoryScans=[false,true].map(direct=>['SELECT '+predicate(direct)+' ok','INSERT INTO inv_clearances(order_id,cutoff,verified) SELECT ?1,?2,'+
 predicate(direct).replace('order_id=?','order_id=?1').replace(')<?',')<?2')]);
