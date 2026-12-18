-- New locks only. Never infer the original wallet for a historical order.
ALTER TABLE quest_card_listings ADD COLUMN team_fee_wallet_address TEXT;

CREATE TRIGGER IF NOT EXISTS trg_quest_card_market_fee_wallet_immutable
BEFORE UPDATE OF team_fee_wallet_address ON quest_card_listings
WHEN OLD.status <> 'OPEN'
  AND NEW.team_fee_wallet_address IS NOT OLD.team_fee_wallet_address
  AND NOT (OLD.status = 'LOCKED' AND NEW.status = 'OPEN' AND NEW.team_fee_wallet_address IS NULL)
BEGIN SELECT RAISE(ABORT, 'MARKET_FEE_WALLET_SNAPSHOT_IMMUTABLE'); END;
