-- Read-only lookup by registration ref. Never a payment instruction.
-- Repeat reads must check the owner register and recipient receipt before any decision.
SELECT t.ref,t.round,t.receipt,t.wallet AS recipient,r.amount AS amount_raw,
 'T9:'||t.ref AS required_memo,'starter-final:'||t.receipt AS receipt_lookup,
 t.created AS registered_at
 FROM t9_starters t JOIN p0_receipts r ON t.ref=r.ref AND t.receipt=r.receipt
 JOIN p3_scope s ON s.id=1 AND s.room=t.room AND s.domain=t.domain
 JOIN business_profile b ON b.id=1 AND b.network='mainnet' AND b.starter_limit=100
 WHERE t.ref=?1 AND length(t.ref)=32 AND t.ref NOT GLOB '*[^0-9a-f]*'
 AND t.domain='t9.lat' AND t.room=1 AND t.round BETWEEN 1 AND 53
 AND r.wallet=t.wallet AND r.account=t.wallet AND r.amount='100000000000'
 AND r.kind='starter' AND r.card IS NULL AND r.scope=t.room AND r.club=t.club AND r.round=t.round
 AND NOT EXISTS(SELECT 1 FROM business_audit) AND NOT EXISTS(SELECT 1 FROM p3_audit)
 AND (SELECT count(*) FROM t9_starters)<=100
 AND (SELECT count(*) FROM t9_starters WHERE club=t.club)<=50
 AND (SELECT count(*) FROM t9_starters WHERE round<=t.round)<=20+((t.round-1)*80/52);
