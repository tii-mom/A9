// New standalone D1 has one real baseline migration. Never invent the legacy 0001–0046 history.
export const BASELINE_MIGRATION = '0001_a9_v175_bootstrap.sql';
export async function checkStandaloneD1(db) {
  const missing = [];
  const versions = await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
  const applied = versions.results?.map(row => row.name);
  if (applied?.[0] !== BASELINE_MIGRATION) missing.push('MIGRATION_BASELINE_MISSING');
  if (applied?.length !== 1) missing.push('MIGRATION_LATEST_MISMATCH');
  const rows = await db.prepare(`SELECT
    (SELECT count(*) FROM promo_budget_ledger) AS budgets,
    (SELECT count(*) FROM quest_card_batch_caps) AS batches,
    (SELECT count(*) FROM quest_card_promo_quotas) AS quotas,
    (SELECT count(*) FROM quest_card_transparency_state) AS transparency`).first();
  if (!(rows?.budgets >= 6 && rows.batches >= 6 && rows.quotas >= 18 && rows.transparency >= 1)) {
    missing.push('BASELINE_SEED_MISSING');
  }
  return missing;
}
