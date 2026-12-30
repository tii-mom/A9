-- Read only. Triage the test fixture. Never initiate new payment on a ledger discrepancy.
WITH x AS (
 SELECT DISTINCT z.opening_id,z.account_id,z.wallet_key,z.recipient_tx_hash,z.message_hash
 FROM presale_box_openings z JOIN presale_box_items i USING(opening_id)
 JOIN p0_orders o ON o.order_id=i.order_id AND o.released=0 AND z.wallet_key=o.wallet AND z.account_id=o.account
 WHERE z.network='testnet' AND z.recipient_tx_hash IS NOT NULL
)
SELECT issue,count(*) AS cases FROM (
 SELECT CASE
 WHEN p.status IS NOT 'CONFIRMED' OR p.kind IS NOT 'A9' OR p.recipient IS NOT x.wallet_key OR
      p.tx_hash IS NULL OR x.message_hash IS NULL OR p.ambiguous<>0 OR
      p.amount IS NOT CAST((SELECT sum(CAST(a9_raw AS INTEGER)) FROM presale_box_items i WHERE i.opening_id=x.opening_id) AS TEXT)
   THEN 'VERIFY_SOURCE'
 WHEN b.account IS NULL THEN 'BINDING_UNKNOWN'
 WHEN c.opening_id IS NULL THEN 'LEDGER_GAP'
 WHEN c.account IS NOT x.account_id OR c.amount IS NOT p.amount OR c.receipt IS NOT x.recipient_tx_hash THEN 'MISMATCH'
 ELSE 'MATCHED' END AS issue
 FROM x LEFT JOIN presale_payouts p ON p.payout_id='a9:'||x.opening_id AND p.order_id=x.opening_id
 LEFT JOIN p0_balances b ON b.account=x.account_id AND b.wallet=x.wallet_key
 LEFT JOIN p0_box_credits c ON c.opening_id=x.opening_id
) GROUP BY issue;
