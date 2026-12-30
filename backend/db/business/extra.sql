CREATE TABLE business_profile(
 id INTEGER PRIMARY KEY CHECK(id=1),network TEXT NOT NULL CHECK(network IN ('testnet','mainnet')),
 starter_limit INTEGER NOT NULL DEFAULT 0 CHECK(starter_limit BETWEEN 0 AND 100)
);
CREATE TRIGGER business_network BEFORE UPDATE OF network ON business_profile
 BEGIN SELECT RAISE(ABORT,'NETWORK_FIXED'); END;
CREATE TABLE t9_starters(
 ref TEXT PRIMARY KEY NOT NULL,subject TEXT NOT NULL UNIQUE,user_id TEXT NOT NULL UNIQUE,
 wallet TEXT NOT NULL UNIQUE,club TEXT NOT NULL,round INTEGER NOT NULL CHECK(round BETWEEN 1 AND 53),
 room INTEGER NOT NULL,domain TEXT NOT NULL,receipt TEXT UNIQUE NOT NULL,created INTEGER NOT NULL
);
CREATE TRIGGER t9_starter_post AFTER INSERT ON t9_starters BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM p3_scope WHERE id=1 AND enabled=1 AND room=NEW.room AND domain=NEW.domain)
 OR NOT EXISTS(SELECT 1 FROM p0_balances WHERE account=NEW.wallet AND wallet=NEW.wallet AND CAST(available AS INTEGER)<100000000000)
 OR NOT EXISTS(SELECT 1 FROM business_profile WHERE id=1 AND starter_limit>=(SELECT COUNT(*) FROM t9_starters))
 OR NEW.round IS NOT (SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=NEW.created)
 OR (SELECT COUNT(*) FROM t9_starters)>20+((NEW.round-1)*80/52)
 OR (SELECT COUNT(*) FROM t9_starters WHERE club=NEW.club)>50
 THEN RAISE(ABORT,'STARTER_LIMIT') END;
 INSERT INTO p0_receipts VALUES(NEW.ref,NEW.wallet,NEW.wallet,'starter','100000000000',NULL,NEW.round,NEW.club,NEW.room,NEW.receipt,NEW.created);
 UPDATE p0_balances SET available=CAST(CAST(available AS INTEGER)+100000000000 AS TEXT) WHERE account=NEW.wallet;
END;
CREATE TRIGGER t9_starter_retain BEFORE DELETE ON t9_starters BEGIN SELECT RAISE(ABORT,'FIXED'); END;
CREATE TRIGGER t9_starter_fixed BEFORE UPDATE ON t9_starters BEGIN SELECT RAISE(ABORT,'FIXED'); END;
CREATE VIEW business_audit AS SELECT g.ref FROM t9_starters g LEFT JOIN p0_receipts r USING(ref)
 WHERE r.receipt IS NOT g.receipt OR r.kind IS NOT 'starter' OR r.amount IS NOT '100000000000'
 OR r.wallet IS NOT g.wallet OR r.account IS NOT g.wallet OR r.scope IS NOT g.room OR r.club IS NOT g.club
 OR r.round IS NOT g.round OR r.card IS NOT NULL
 UNION ALL SELECT ref FROM p0_receipts r WHERE kind='starter' AND NOT EXISTS(SELECT 1 FROM t9_starters g WHERE g.ref=r.ref);
CREATE TABLE balance_checkpoint(
 wallet TEXT PRIMARY KEY NOT NULL,revision INTEGER NOT NULL DEFAULT 0,
 source_seq INTEGER NOT NULL DEFAULT -1,as_of INTEGER NOT NULL DEFAULT 0,
 source_amount TEXT,source_receipt TEXT
);
CREATE TRIGGER balance_first AFTER INSERT ON p0_balances BEGIN
 INSERT INTO balance_checkpoint(wallet,revision) VALUES(NEW.wallet,1);
END;
CREATE TRIGGER balance_next AFTER UPDATE OF available ON p0_balances BEGIN
 UPDATE balance_checkpoint SET revision=revision+1 WHERE wallet=NEW.wallet;
END;
CREATE TRIGGER balance_reconcile BEFORE UPDATE OF source_seq ON balance_checkpoint BEGIN
 SELECT CASE WHEN NEW.source_seq<=OLD.source_seq OR NEW.as_of<OLD.as_of OR NEW.source_amount IS NULL
 OR NEW.source_receipt IS NULL THEN RAISE(ABORT,'STALE_BALANCE') END;
 UPDATE p0_balances SET available=NEW.source_amount WHERE wallet=NEW.wallet AND account=NEW.wallet;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'ACCOUNT_MISSING') END;
END;
