-- Server-owned, canonical identities. Raw token amounts are decimal strings.
CREATE TABLE IF NOT EXISTS p0_balances(
 account TEXT PRIMARY KEY NOT NULL, wallet TEXT UNIQUE NOT NULL, available TEXT NOT NULL
 CHECK(available=CAST(CAST(available AS INTEGER) AS TEXT) AND CAST(available AS INTEGER)>=0));
CREATE TABLE IF NOT EXISTS p0_receipts(
 ref TEXT PRIMARY KEY NOT NULL,account TEXT NOT NULL,wallet TEXT NOT NULL,kind TEXT NOT NULL,
 amount TEXT NOT NULL,card TEXT,round INTEGER NOT NULL,club TEXT NOT NULL,scope INTEGER NOT NULL,
 receipt TEXT NOT NULL UNIQUE,created INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS p0_once ON p0_receipts(scope,wallet) WHERE kind='starter';
CREATE UNIQUE INDEX IF NOT EXISTS p0_person ON p0_receipts(scope,account) WHERE kind='starter';
CREATE INDEX IF NOT EXISTS p0_sources ON p0_receipts(scope,kind,club);

-- Local settlement only. The seller's net and the exact fee sum to the buyer's debit.
CREATE TABLE IF NOT EXISTS p0_fills(
 ref TEXT PRIMARY KEY NOT NULL, card TEXT NOT NULL, buyer TEXT NOT NULL, seller TEXT NOT NULL,
 gross TEXT NOT NULL,fee TEXT NOT NULL, paid_at INTEGER NOT NULL,
 CHECK(buyer<>seller AND gross=CAST(CAST(gross AS INTEGER) AS TEXT) AND CAST(gross AS INTEGER)>0
 AND fee=CAST(CAST(fee AS INTEGER) AS TEXT) AND CAST(fee AS INTEGER) BETWEEN 0 AND CAST(gross AS INTEGER)));
CREATE TRIGGER IF NOT EXISTS p0_transfer AFTER INSERT ON p0_fills BEGIN
 SELECT CASE WHEN (SELECT count(*) FROM p0_balances WHERE account IN(NEW.seller,NEW.buyer)
 AND CAST(available AS INTEGER)>=100000000000)<>2 THEN RAISE(ABORT,'STARTER_MINIMUM') END;
 SELECT CASE WHEN CAST(NEW.gross AS INTEGER)>(SELECT CAST(available AS INTEGER) FROM p0_balances WHERE account=NEW.buyer)
 THEN RAISE(ABORT,'INSUFFICIENT_BALANCE') END;
 UPDATE p0_balances SET available=CAST(CAST(available AS INTEGER) - CAST(NEW.gross AS INTEGER) AS TEXT) WHERE account=NEW.buyer;
 UPDATE p0_balances SET available=CAST(CAST(available AS INTEGER) + (CAST(NEW.gross AS INTEGER) - CAST(NEW.fee AS INTEGER)) AS TEXT) WHERE account=NEW.seller;
END;
