// Some SQLite loaders discard line comments. Preserve everything inside
// literals and quoted identifiers, including whitespace and "--".
function canonicalDDL(sql) {
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|--[^\r\n]*/g,
    token => token.startsWith('--') ? '' : token);
}

// workerd adds this internal table to the live catalog but omits it from
// SQL exports. Exclude only its reviewed definition, never a name prefix.
export function isD1Metadata({type,name,sql}) {
  return type === 'table' && name === '_cf_METADATA' &&
    sql.replace(/\s+/g,' ').trim() === 'CREATE TABLE _cf_METADATA ( key INTEGER PRIMARY KEY, value BLOB )';
}

// Each fingerprint must bind the migration ledger and the DDL from one read.
export const catalogQuery = `SELECT 0 AS part,id,name,NULL AS type,NULL AS sql FROM d1_migrations
    UNION ALL SELECT 1,NULL,name,type,sql FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*'
    ORDER BY part,id,type,name`;

export async function readD1Catalog(db, options) {
  const {results} = await db.prepare(catalogQuery).all();
  return normalizeCatalog(results, options);
}

export function normalizeCatalog(results, {jointCandidate = false} = {}) {
  // _cf_KV is a remote-only internal table. Never exclude a lookalike
  // from the local joint profile. Preserve the established release behavior.
  const tracking = results.find(r => r.type === 'table' && r.name === 'd1_migrations');
  const validTracking = !jointCandidate || (tracking && /^CREATE TABLE d1_migrations *\( *id INTEGER PRIMARY KEY(?: AUTOINCREMENT)? *, *name TEXT(?: NOT NULL)? UNIQUE(?: *, *applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)? *\)$/i.test(tracking.sql.replace(/\s+/g,' ').trim()));
  return results.filter(r => !isD1Metadata(r) && !(validTracking && r === tracking) &&
    (jointCandidate || r.type !== 'table' || r.name !== '_cf_KV')).map(({part,id,name,type,sql}) =>
    ({part,id,name,type,sql: sql === null ? null : canonicalDDL(sql)}));
}

export async function catalogDigest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(digest, b => b.toString(16).padStart(2,'0')).join('');
}

// The same seed policy is used by the Worker and offline history verifier.
export const standaloneSeedQuery = `SELECT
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
    (SELECT count(*) FROM quest_card_transparency_state WHERE batch_id='batch_1') AS transparency`;
export function standaloneSeedsValid(row) {
  return row?.budgets === 6 && row.batches === 6 && row.quotas === 18 && row.transparency === 1;
}

// Historical backups also need seed verification before upgrading. This alone
// never establishes startup readiness. Additional batches and operating limits are allowed.
export async function checkStandaloneSeeds(db) {
  const row = await db.prepare(standaloneSeedQuery).first();
  return standaloneSeedsValid(row) ? [] : ['BASELINE_SEED_MISSING'];
}
