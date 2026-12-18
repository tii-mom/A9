-- A9 backend — production seed rows required by the migrated business rules (generated; DO NOT EDIT BY HAND).
-- Source: migrations/0001..0046. Regenerate with: node db/build-seed.mjs
-- Apply AFTER db/baseline.sql on a fresh D1/SQLite. Statements are INSERT OR IGNORE:
-- re-running on an initialized database never overwrites operator-edited rows.
-- Does not contain user orders, balances, wallet identities or any personal data.
INSERT OR IGNORE INTO "promo_budget_ledger" ("bucket_key", "cap_raw", "spent_raw", "updated_at") VALUES ('presale_promo', '48000000000000000', '0', 0);
INSERT OR IGNORE INTO "promo_budget_ledger" ("bucket_key", "cap_raw", "spent_raw", "updated_at") VALUES ('free_chest_captain', '100000000000000000', '0', 0);
INSERT OR IGNORE INTO "promo_budget_ledger" ("bucket_key", "cap_raw", "spent_raw", "updated_at") VALUES ('prediction', '100000000000000000', '0', 0);
INSERT OR IGNORE INTO "promo_budget_ledger" ("bucket_key", "cap_raw", "spent_raw", "updated_at") VALUES ('warmup', '52000000000000000', '0', 0);
INSERT OR IGNORE INTO "promo_budget_ledger" ("bucket_key", "cap_raw", "spent_raw", "updated_at") VALUES ('stake_referral', '200000000000000000', '0', 0);
INSERT OR IGNORE INTO "promo_budget_ledger" ("bucket_key", "cap_raw", "spent_raw", "updated_at") VALUES ('round_airdrop', '50000000000000000', '0', 0);
INSERT OR IGNORE INTO "quest_card_batch_caps" ("batch_id", "pool_key", "tier", "tradable", "max_supply", "minted_count", "start_round", "end_round", "updated_at") VALUES ('batch_1', 'T1_NEWBIE_BOUND', 'T1', 0, 1000000, 0, 1, 10, 0);
INSERT OR IGNORE INTO "quest_card_batch_caps" ("batch_id", "pool_key", "tier", "tradable", "max_supply", "minted_count", "start_round", "end_round", "updated_at") VALUES ('batch_1', 'T1_TRADABLE', 'T1', 1, 300000, 0, 1, 10, 0);
INSERT OR IGNORE INTO "quest_card_batch_caps" ("batch_id", "pool_key", "tier", "tradable", "max_supply", "minted_count", "start_round", "end_round", "updated_at") VALUES ('batch_1', 'T2_TRADABLE', 'T2', 1, 50000, 0, 1, 10, 0);
INSERT OR IGNORE INTO "quest_card_batch_caps" ("batch_id", "pool_key", "tier", "tradable", "max_supply", "minted_count", "start_round", "end_round", "updated_at") VALUES ('batch_1', 'T3_TRADABLE', 'T3', 1, 10000, 0, 1, 10, 0);
INSERT OR IGNORE INTO "quest_card_batch_caps" ("batch_id", "pool_key", "tier", "tradable", "max_supply", "minted_count", "start_round", "end_round", "updated_at") VALUES ('batch_1', 'T4_TRADABLE', 'T4', 1, 800, 0, 1, 10, 0);
INSERT OR IGNORE INTO "quest_card_batch_caps" ("batch_id", "pool_key", "tier", "tradable", "max_supply", "minted_count", "start_round", "end_round", "updated_at") VALUES ('batch_1', 'T5_TRADABLE', 'T5', 1, 80, 0, 1, 10, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('CHEST_REFERRAL', 'T1', 20000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('CHEST_REFERRAL', 'T2', 8000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('CHEST_REFERRAL', 'T3', 1000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('CHEST_REFERRAL', 'T4', 100, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('FREE_CHEST', 'T1', 30000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('FREE_CHEST', 'T2', 2000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('FREE_CHEST', 'T3', 100, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('CAPTAIN_FOUNDING', 'T2', 1000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('WARMUP_CHEST', 'T1', 20000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('STAKE_REFERRAL', 'T1', 30000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('STAKE_REFERRAL', 'T2', 5000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('STAKE_REFERRAL', 'T3', 500, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('ROUND_AIRDROP', 'T2', 2000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('ROUND_AIRDROP', 'T3', 200, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('ROUND_AIRDROP', 'T4', 10, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('PREDICTION', 'T1', 20000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('PREDICTION', 'T2', 1000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_promo_quotas" ("channel", "tier", "cap_count", "reserved_count", "minted_count", "updated_at") VALUES ('NEWBIE_FREE', 'T1', 1000000, 0, 0, 0);
INSERT OR IGNORE INTO "quest_card_transparency_state" ("batch_id", "ledger_seq", "cached_seq", "cached_json", "cached_at") VALUES ('batch_1', 0, -1, NULL, 0);
