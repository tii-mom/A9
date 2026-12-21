// New standalone D1 starts from the frozen 0001 baseline and applies only the reviewed
// incremental release migrations in order. Never invent the legacy 0001–0046 history.
export const BASELINE_MIGRATION = '0001_a9_v175_bootstrap.sql';
export const STANDALONE_RELEASE_MIGRATIONS = Object.freeze([
  BASELINE_MIGRATION,
  '0002_presale_inbound_to_address.sql',
  '0003_auth_session_tg_user_id.sql',
  '0004_presale_gram_and_card_a9_reserves.sql',
]);
export async function checkStandaloneD1(db) {
  const missing = [];
  const versions = await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
  const applied = versions.results?.map(row => row.name);
  if (applied?.[0] !== BASELINE_MIGRATION) missing.push('MIGRATION_BASELINE_MISSING');
  // Only an ordered, duplicate-free, contiguous prefix of the reviewed release sequence is valid.
  const validPrefix = Array.isArray(applied)
    && applied.length >= 1
    && applied.length <= STANDALONE_RELEASE_MIGRATIONS.length
    && applied.every((name, i) => name === STANDALONE_RELEASE_MIGRATIONS[i]);
  if (!validPrefix) missing.push('MIGRATION_LATEST_MISMATCH');
  // Check immutable seed identities. Additional batches and modified operating limits are allowed.
  const rows = await db.prepare(`SELECT
    (SELECT count(*) FROM promo_budget_ledger WHERE bucket_key IN
      ('presale_promo','free_chest_captain','prediction','warmup','stake_referral','round_airdrop')) AS budgets,
    (SELECT count(*) FROM quest_card_batch_caps WHERE batch_id='batch_1' AND (pool_key,tier,tradable) IN (VALUES
      ('T1_NEWBIE_BOUND','T1',0),('T1_TRADABLE','T1',1),('T2_TRADABLE','T2',1),
      ('T3_TRADABLE','T3',1),('T4_TRADABLE','T4',1),('T5_TRADABLE','T5',1))) AS batches,
    (SELECT count(*) FROM quest_card_promo_quotas WHERE (channel,tier) IN (VALUES
      ('CHEST_REFERRAL','T1'),('CHEST_REFERRAL','T2'),('CHEST_REFERRAL','T3'),('CHEST_REFERRAL','T4'),
      ('FREE_CHEST','T1'),('FREE_CHEST','T2'),('FREE_CHEST','T3'),('CAPTAIN_FOUNDING','T2'),('WARMUP_CHEST','T1'),
      ('STAKE_REFERRAL','T1'),('STAKE_REFERRAL','T2'),('STAKE_REFERRAL','T3'),
      ('ROUND_AIRDROP','T2'),('ROUND_AIRDROP','T3'),('ROUND_AIRDROP','T4'),
      ('PREDICTION','T1'),('PREDICTION','T2'),('NEWBIE_FREE','T1'))) AS quotas,
    (SELECT count(*) FROM quest_card_transparency_state WHERE batch_id='batch_1') AS transparency`).first();
  if (!(rows?.budgets === 6 && rows.batches === 6 && rows.quotas === 18 && rows.transparency === 1)) {
    missing.push('BASELINE_SEED_MISSING');
  }
  return missing;
}
