-- Independent of legacy round_candles (which has no network/controller key).
-- Allow a contradictory quote to be recorded, never overwrite the first quote.
CREATE TABLE IF NOT EXISTS v175_round_price_samples (
  network TEXT NOT NULL CHECK (network IN ('mainnet','testnet')),
  round_controller TEXT NOT NULL,
  round_id INTEGER NOT NULL CHECK (round_id > 0),
  source_id TEXT NOT NULL,
  end_sec INTEGER NOT NULL,
  price_usd_e8 TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  config_digest TEXT NOT NULL,
  response_digest TEXT NOT NULL,
  PRIMARY KEY (network,round_controller,round_id,source_id,end_sec,price_usd_e8)
);

CREATE TABLE IF NOT EXISTS v175_round_settlement_evidence (
  network TEXT NOT NULL CHECK (network IN ('mainnet','testnet')),
  round_controller TEXT NOT NULL,
  round_id INTEGER NOT NULL CHECK (round_id > 0),
  status TEXT NOT NULL CHECK(status IN ('COLLECTING','INCOMPLETE','DISPUTED','BLOCKED','READY','VERIFIED')),
  reason TEXT,
  evidence_json TEXT NOT NULL,
  evidence_digest TEXT NOT NULL,
  qualified_candles INTEGER,
  candle_hash TEXT,
  settlement_tx_hash TEXT,
  receipt_json TEXT,
  verified_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (network,round_controller,round_id),
  UNIQUE (network,round_controller,settlement_tx_hash),
  CHECK ((status IN ('READY','VERIFIED') AND qualified_candles BETWEEN 0 AND 12
           AND qualified_candles IS NOT NULL AND length(candle_hash)=66 AND candle_hash IS NOT NULL)
      OR (status NOT IN ('READY','VERIFIED') AND qualified_candles IS NULL AND candle_hash IS NULL)),
  CHECK ((status='VERIFIED' AND verified_at IS NOT NULL AND receipt_json IS NOT NULL
          AND settlement_tx_hash IS NOT NULL AND length(settlement_tx_hash)=64)
      OR (status!='VERIFIED' AND verified_at IS NULL AND receipt_json IS NULL AND settlement_tx_hash IS NULL))
);
