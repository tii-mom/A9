-- A9 F02: historical orders have no signed price/fee/wallet snapshot. Do not backfill.
ALTER TABLE presale_orders ADD COLUMN checkout_quote_json TEXT
  CHECK (checkout_quote_json IS NULL OR json_valid(checkout_quote_json));

-- Shipping a different quote requires a different order; not even NULL is repriced.
CREATE TRIGGER presale_orders_checkout_quote_immutable
BEFORE UPDATE OF checkout_quote_json ON presale_orders
FOR EACH ROW WHEN OLD.checkout_quote_json IS NOT NEW.checkout_quote_json
BEGIN SELECT RAISE(ABORT, 'PRESALE_CHECKOUT_QUOTE_IMMUTABLE'); END;
