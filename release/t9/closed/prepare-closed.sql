-- Once, as one guarded batch, with both intake switches off. Verify two changes.
-- Existing 0013 tables. The production scope is immutable after first assignment.
UPDATE p3_scope SET domain='t9.lat',room=1
 WHERE id=1 AND enabled=0 AND domain IS NULL AND room IS NULL
 AND EXISTS(SELECT 1 FROM business_profile WHERE id=1 AND network='mainnet' AND starter_limit=0)
 AND NOT EXISTS(SELECT 1 FROM t9_starters) AND NOT EXISTS(SELECT 1 FROM p3_grants)
 AND NOT EXISTS(SELECT 1 FROM p0_receipts)
 AND NOT EXISTS(SELECT 1 FROM business_audit) AND NOT EXISTS(SELECT 1 FROM p3_audit);
UPDATE business_profile SET starter_limit=100
 WHERE id=1 AND network='mainnet' AND starter_limit=0
 AND EXISTS(SELECT 1 FROM p3_scope WHERE id=1 AND enabled=0 AND domain='t9.lat' AND room=1)
 AND NOT EXISTS(SELECT 1 FROM t9_starters) AND NOT EXISTS(SELECT 1 FROM p3_grants)
 AND NOT EXISTS(SELECT 1 FROM p0_receipts)
 AND NOT EXISTS(SELECT 1 FROM business_audit) AND NOT EXISTS(SELECT 1 FROM p3_audit);
