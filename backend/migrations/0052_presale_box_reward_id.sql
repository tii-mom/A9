-- New SKUs can have two different rewards for the same token amount.
-- Historical rows keep a NULL reward_id and their original SKU semantics.
ALTER TABLE presale_box_items ADD COLUMN reward_id INTEGER
  CHECK(reward_id IS NULL OR (typeof(reward_id)='integer' AND reward_id BETWEEN 1 AND 7));
-- statement
CREATE TRIGGER lock_box_reward_id BEFORE UPDATE OF reward_id ON presale_box_items
WHEN NEW.reward_id IS NOT OLD.reward_id
BEGIN SELECT RAISE(ABORT,'BOX_REWARD_IMMUTABLE'); END;
-- statement
CREATE TRIGGER require_box_quantity BEFORE INSERT ON presale_orders
WHEN NEW.sku_id IN ('chest_v3_resonance','chest_v3_shift','chest_v3_prism')
 AND (json_type(NEW.checkout_quote_json,'$.quantity') IS NOT 'integer'
 OR json_extract(NEW.checkout_quote_json,'$.quantity') NOT BETWEEN 1 AND 10)
BEGIN SELECT RAISE(ABORT,'BOX_QUANTITY_REQUIRED'); END;
-- statement
CREATE TRIGGER validate_box_reward BEFORE INSERT ON presale_box_items
WHEN EXISTS (SELECT 1 FROM presale_box_items WHERE order_id=NEW.order_id AND box_no=NEW.box_no)
 OR NOT EXISTS (
  WITH rewards(sku,id,amount) AS (VALUES
  ('chest_v3_resonance',1,'11000000000000'),
  ('chest_v3_resonance',2,'12000000000000'),
  ('chest_v3_resonance',3,'20000000000000'),
  ('chest_v3_resonance',4,'30000000000000'),
  ('chest_v3_resonance',5,'60000000000000'),
  ('chest_v3_resonance',6,'60000000000000'),
  ('chest_v3_shift',1,'70000000000000'),
  ('chest_v3_shift',2,'75000000000000'),
  ('chest_v3_shift',3,'100000000000000'),
  ('chest_v3_shift',4,'110000000000000'),
  ('chest_v3_shift',5,'150000000000000'),
  ('chest_v3_shift',6,'500000000000000'),
  ('chest_v3_shift',7,'500000000000000'),
  ('chest_v3_prism',1,'150000000000000'),
  ('chest_v3_prism',2,'155000000000000'),
  ('chest_v3_prism',3,'165000000000000'),
  ('chest_v3_prism',4,'205000000000000'),
  ('chest_v3_prism',5,'350000000000000'),
  ('chest_v3_prism',6,'350000000000000'),
  ('chest_v3_prism',7,'1100000000000000'))
  SELECT 1 FROM presale_orders o WHERE o.order_id=NEW.order_id AND
    ((o.sku_id NOT IN ('chest_v3_resonance','chest_v3_shift','chest_v3_prism') AND NEW.reward_id IS NULL)
    OR EXISTS (SELECT 1 FROM rewards r WHERE r.sku=o.sku_id
        AND r.id=NEW.reward_id AND r.amount=NEW.a9_raw)))
BEGIN SELECT RAISE(ABORT,'BOX_REWARD_INVALID'); END;
