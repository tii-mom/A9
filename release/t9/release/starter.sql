-- Closed preparation only, after migration and before first activation.
-- Require exactly one changed row. No credit, wallet, room or intake writes.
UPDATE business_profile SET starter_limit=100
WHERE id=1 AND network='mainnet' AND starter_limit=0
  AND EXISTS(SELECT 1 FROM p3_scope WHERE id=1 AND enabled=0)
  AND NOT EXISTS(SELECT 1 FROM t9_starters);
