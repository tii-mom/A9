-- Local candidate only. Review/approve before adding to any deployed DB.
-- No order, funds, approval, or transaction data is changed.
CREATE INDEX IF NOT EXISTS idx_vault_inbound_order ON presale_inbound_txs(order_id);
CREATE INDEX IF NOT EXISTS idx_vault_inbound_memo ON presale_inbound_txs(memo);
CREATE INDEX IF NOT EXISTS idx_vault_payout_order ON presale_payouts(order_id);
