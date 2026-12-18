-- Wallet proof challenges, API sessions and permanent referral codes.
CREATE TABLE IF NOT EXISTS auth_wallet_proof_payloads (
  payload TEXT PRIMARY KEY NOT NULL,
  attempt_hash TEXT NOT NULL,
  expected_domain TEXT NOT NULL,
  network TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL,
  session_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_wallet_payload_expiry ON auth_wallet_proof_payloads(expires_at);

CREATE TABLE IF NOT EXISTS auth_wallet_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  wallet_address TEXT NOT NULL,
  wallet_key TEXT NOT NULL,
  network TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_wallet_session_expiry ON auth_wallet_sessions(expires_at);

CREATE TABLE IF NOT EXISTS referral_short_codes (
  code TEXT PRIMARY KEY NOT NULL CHECK(length(code) = 6),
  wallet_key TEXT NOT NULL,
  network TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(network, wallet_key)
);

CREATE TABLE IF NOT EXISTS wallet_identity_migration_audit (
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  field_name TEXT NOT NULL,
  legacy_user_id TEXT NOT NULL,
  wallet_key TEXT,
  status TEXT NOT NULL,
  PRIMARY KEY (table_name, row_key, field_name)
);

INSERT OR IGNORE INTO quest_card_promo_quotas (channel, tier, cap_count, reserved_count, minted_count, updated_at)
SELECT 'NEWBIE_FREE', 'T1', 300000, 0, COALESCE(SUM(card_count), 0), 0
FROM quest_card_newbie_claims;

-- Stage each legacy reference, then apply only verified mappings. Failed uniqueness
-- checks leave the original row intact and remain visible in the audit table.

INSERT INTO wallet_identity_migration_audit
SELECT 'quest_cards', CAST(t.rowid AS TEXT), 'owner_user_id', t.owner_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.owner_wallet_key, '') IS NOT NULL AND t.owner_wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM quest_cards t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.owner_user_id
WHERE t.owner_user_id <> '' AND t.owner_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE quest_cards AS t
SET owner_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'quest_cards' AND a.field_name = 'owner_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'quest_cards' AND a.field_name = 'owner_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'quest_cards' AND a.field_name = 'owner_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM quest_cards t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.owner_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'quest_card_newbie_claims', CAST(t.rowid AS TEXT), 'user_id', t.user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.wallet_key, '') IS NOT NULL AND t.wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM quest_card_newbie_claims t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.user_id
WHERE t.user_id <> '' AND t.user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE quest_card_newbie_claims AS t
SET user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'quest_card_newbie_claims' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'quest_card_newbie_claims' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'quest_card_newbie_claims' AND a.field_name = 'user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM quest_card_newbie_claims t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'quest_card_listings', CAST(t.rowid AS TEXT), 'seller_user_id', t.seller_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.seller_wallet_key, '') IS NOT NULL AND t.seller_wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM quest_card_listings t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.seller_user_id
WHERE t.seller_user_id <> '' AND t.seller_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE quest_card_listings AS t
SET seller_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'quest_card_listings' AND a.field_name = 'seller_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'quest_card_listings' AND a.field_name = 'seller_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'quest_card_listings' AND a.field_name = 'seller_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM quest_card_listings t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.seller_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'quest_card_listings', CAST(t.rowid AS TEXT), 'buyer_user_id', t.buyer_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.buyer_wallet_key, '') IS NOT NULL AND t.buyer_wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM quest_card_listings t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.buyer_user_id
WHERE t.buyer_user_id <> '' AND t.buyer_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE quest_card_listings AS t
SET buyer_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'quest_card_listings' AND a.field_name = 'buyer_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'quest_card_listings' AND a.field_name = 'buyer_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'quest_card_listings' AND a.field_name = 'buyer_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM quest_card_listings t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.buyer_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'quest_card_stake_intents', CAST(t.rowid AS TEXT), 'user_id', t.user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.wallet_key, '') IS NOT NULL AND t.wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM quest_card_stake_intents t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.user_id
WHERE t.user_id <> '' AND t.user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE quest_card_stake_intents AS t
SET user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'quest_card_stake_intents' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'quest_card_stake_intents' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'quest_card_stake_intents' AND a.field_name = 'user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM quest_card_stake_intents t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'quest_card_paid_intents', CAST(t.rowid AS TEXT), 'user_id', t.user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.wallet_key, '') IS NOT NULL AND t.wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM quest_card_paid_intents t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.user_id
WHERE t.user_id <> '' AND t.user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE quest_card_paid_intents AS t
SET user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'quest_card_paid_intents' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'quest_card_paid_intents' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'quest_card_paid_intents' AND a.field_name = 'user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM quest_card_paid_intents t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'user_chests', CAST(t.rowid AS TEXT), 'owner_user_id', t.owner_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.owner_wallet_key, '') IS NOT NULL AND t.owner_wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM user_chests t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.owner_user_id
WHERE t.owner_user_id <> '' AND t.owner_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE user_chests AS t
SET owner_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'user_chests' AND a.field_name = 'owner_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'user_chests' AND a.field_name = 'owner_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'user_chests' AND a.field_name = 'owner_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM user_chests t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.owner_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'chest_assists', CAST(t.rowid AS TEXT), 'owner_user_id', t.owner_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       ELSE 'KEY_CONFLICT' END
FROM chest_assists t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.owner_user_id
WHERE t.owner_user_id <> '' AND t.owner_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE chest_assists AS t
SET owner_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'chest_assists' AND a.field_name = 'owner_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'chest_assists' AND a.field_name = 'owner_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'chest_assists' AND a.field_name = 'owner_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM chest_assists t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.owner_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'chest_assists', CAST(t.rowid AS TEXT), 'helper_user_id', t.helper_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.helper_wallet_key, '') IS NOT NULL AND t.helper_wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM chest_assists t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.helper_user_id
WHERE t.helper_user_id <> '' AND t.helper_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE chest_assists AS t
SET helper_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'chest_assists' AND a.field_name = 'helper_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'chest_assists' AND a.field_name = 'helper_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'chest_assists' AND a.field_name = 'helper_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM chest_assists t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.helper_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'warmup_reservations', CAST(t.rowid AS TEXT), 'tg_user_id', t.tg_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.wallet_key, '') IS NOT NULL AND t.wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM warmup_reservations t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.tg_user_id
WHERE t.tg_user_id <> '' AND t.tg_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE warmup_reservations AS t
SET tg_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'warmup_reservations' AND a.field_name = 'tg_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'warmup_reservations' AND a.field_name = 'tg_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'warmup_reservations' AND a.field_name = 'tg_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM warmup_reservations t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.tg_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'warmup_reservations', CAST(t.rowid AS TEXT), 'referrer_tg_id', t.referrer_tg_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       ELSE 'KEY_CONFLICT' END
FROM warmup_reservations t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.referrer_tg_id
WHERE t.referrer_tg_id <> '' AND t.referrer_tg_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE warmup_reservations AS t
SET referrer_tg_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'warmup_reservations' AND a.field_name = 'referrer_tg_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'warmup_reservations' AND a.field_name = 'referrer_tg_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'warmup_reservations' AND a.field_name = 'referrer_tg_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM warmup_reservations t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.referrer_tg_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'user_progression', CAST(t.rowid AS TEXT), 'user_id', t.user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       ELSE 'KEY_CONFLICT' END
FROM user_progression t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.user_id
WHERE t.user_id <> '' AND t.user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE user_progression AS t
SET user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'user_progression' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'user_progression' AND a.field_name = 'user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'user_progression' AND a.field_name = 'user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM user_progression t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'referrals', CAST(t.rowid AS TEXT), 'subject_key', t.subject_key, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       ELSE 'KEY_CONFLICT' END
FROM referrals t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.subject_key
WHERE t.subject_key <> '' AND t.subject_key NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE referrals AS t
SET subject_key = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'referrals' AND a.field_name = 'subject_key' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'referrals' AND a.field_name = 'subject_key' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'referrals' AND a.field_name = 'subject_key' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM referrals t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.subject_key=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'referrals', CAST(t.rowid AS TEXT), 'referrer_id', t.referrer_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       ELSE 'KEY_CONFLICT' END
FROM referrals t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.referrer_id
WHERE t.referrer_id <> '' AND t.referrer_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE referrals AS t
SET referrer_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'referrals' AND a.field_name = 'referrer_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'referrals' AND a.field_name = 'referrer_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'referrals' AND a.field_name = 'referrer_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM referrals t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.referrer_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'presale_orders', CAST(t.rowid AS TEXT), 'tg_user_id', t.tg_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       WHEN NULLIF(t.wallet_key, '') IS NOT NULL AND t.wallet_key <> b.wallet_key THEN 'WALLET_CONFLICT'
       ELSE 'KEY_CONFLICT' END
FROM presale_orders t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.tg_user_id
WHERE t.tg_user_id <> '' AND t.tg_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE presale_orders AS t
SET tg_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'presale_orders' AND a.field_name = 'tg_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'presale_orders' AND a.field_name = 'tg_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'presale_orders' AND a.field_name = 'tg_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM presale_orders t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.tg_user_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'presale_orders', CAST(t.rowid AS TEXT), 'referrer_id', t.referrer_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       ELSE 'KEY_CONFLICT' END
FROM presale_orders t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.referrer_id
WHERE t.referrer_id <> '' AND t.referrer_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE presale_orders AS t
SET referrer_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'presale_orders' AND a.field_name = 'referrer_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'presale_orders' AND a.field_name = 'referrer_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'presale_orders' AND a.field_name = 'referrer_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM presale_orders t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.referrer_id=a.wallet_key);

INSERT INTO wallet_identity_migration_audit
SELECT 'quest_card_promo_jobs', CAST(t.rowid AS TEXT), 'recipient_user_id', t.recipient_user_id, b.wallet_key,
  CASE WHEN b.pending_wallet_key IS NOT NULL THEN 'PENDING_REBIND'
       WHEN b.wallet_key IS NULL OR length(b.wallet_key) <> 66 OR b.wallet_key NOT GLOB '0:*' OR substr(b.wallet_key, 3) GLOB '*[^0-9a-f]*' THEN 'UNBOUND'
       ELSE 'KEY_CONFLICT' END
FROM quest_card_promo_jobs t LEFT JOIN wallet_bindings b ON b.tg_user_id = t.recipient_user_id
WHERE t.recipient_user_id <> '' AND t.recipient_user_id NOT GLOB '*[^0-9]*';
UPDATE OR IGNORE quest_card_promo_jobs AS t
SET recipient_user_id = (SELECT a.wallet_key FROM wallet_identity_migration_audit a
                WHERE a.table_name = 'quest_card_promo_jobs' AND a.field_name = 'recipient_user_id' AND a.row_key = CAST(t.rowid AS TEXT))
WHERE EXISTS (SELECT 1 FROM wallet_identity_migration_audit a
              WHERE a.table_name = 'quest_card_promo_jobs' AND a.field_name = 'recipient_user_id' AND a.row_key = CAST(t.rowid AS TEXT)
                AND a.status = 'KEY_CONFLICT');
UPDATE wallet_identity_migration_audit AS a SET status = 'MIGRATED'
WHERE a.table_name = 'quest_card_promo_jobs' AND a.field_name = 'recipient_user_id' AND a.status = 'KEY_CONFLICT'
  AND EXISTS (SELECT 1 FROM quest_card_promo_jobs t WHERE CAST(t.rowid AS TEXT)=a.row_key AND t.recipient_user_id=a.wallet_key);

-- Keep old orders deliverable while queueing new wallet referrals directly.
DROP TRIGGER IF EXISTS enqueue_quest_card_promo_referral_job;
CREATE TRIGGER IF NOT EXISTS enqueue_quest_card_promo_referral_job
AFTER UPDATE OF status ON presale_orders
WHEN NEW.status = 'COMPLETED'
  AND OLD.status <> 'COMPLETED'
  AND NEW.referrer_id IS NOT NULL
  AND TRIM(NEW.referrer_id) <> ''
BEGIN
  INSERT INTO quest_card_promo_jobs (
    job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at
  ) VALUES (
    'qcpj_ref_' || NEW.order_id,
    'CHEST_REFERRAL',
    NEW.order_id,
    COALESCE(
      (SELECT wallet_key FROM wallet_bindings
       WHERE tg_user_id = TRIM(NEW.referrer_id) AND pending_wallet_key IS NULL
         AND length(wallet_key) = 66 AND wallet_key GLOB '0:*'
         AND substr(wallet_key, 3) NOT GLOB '*[^0-9a-f]*'),
      TRIM(NEW.referrer_id)
    ),
    COALESCE(
      NEW.sku_id,
      CASE CAST(NEW.ton_nano AS TEXT)
        WHEN '990000000' THEN 'chest_bronze'
        WHEN '4990000000' THEN 'chest_silver'
        WHEN '9990000000' THEN 'chest_gold'
        WHEN '19990000000' THEN 'chest_platinum'
        WHEN '99990000000' THEN 'chest_diamond'
        WHEN '500000000000' THEN 'chest_legendary'
        ELSE NULL
      END
    ),
    CASE COALESCE(
      NEW.sku_id,
      CASE CAST(NEW.ton_nano AS TEXT)
        WHEN '990000000' THEN 'chest_bronze'
        WHEN '4990000000' THEN 'chest_silver'
        WHEN '9990000000' THEN 'chest_gold'
        WHEN '19990000000' THEN 'chest_platinum'
        WHEN '99990000000' THEN 'chest_diamond'
        WHEN '500000000000' THEN 'chest_legendary'
        ELSE ''
      END
    )
      WHEN 'chest_bronze'    THEN '[{"tier":"T1","count":2,"tradable":true,"fusable":true}]'
      WHEN 'chest_silver'    THEN '[{"tier":"T2","count":1,"tradable":true,"fusable":true}]'
      WHEN 'chest_gold'      THEN '[{"tier":"T2","count":2,"tradable":true,"fusable":true}]'
      WHEN 'chest_platinum'  THEN '[{"tier":"T2","count":4,"tradable":true,"fusable":true}]'
      WHEN 'chest_diamond'   THEN '[{"tier":"T3","count":2,"tradable":true,"fusable":true}]'
      WHEN 'chest_legendary' THEN '[{"tier":"T4","count":1,"tradable":true,"fusable":true}]'
      ELSE '[]'
    END,
    'PENDING',
    NULL,
    NEW.updated_at,
    NEW.updated_at
  )
  ON CONFLICT(channel, source_ref) DO NOTHING; END;
