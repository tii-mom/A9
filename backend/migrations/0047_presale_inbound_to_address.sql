-- F-04: record actual inbound destination address on presale_inbound_txs
ALTER TABLE presale_inbound_txs ADD COLUMN to_address TEXT;
