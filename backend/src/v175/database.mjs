// New standalone D1 starts from the frozen 0001 baseline and applies only the reviewed
// incremental release migrations in order. Never invent the legacy 0001–0046 history.
export const BASELINE_MIGRATION = '0001_a9_v175_bootstrap.sql';
export const STANDALONE_RELEASE_MIGRATIONS = Object.freeze([
  BASELINE_MIGRATION,
  '0002_presale_inbound_to_address.sql',
  '0003_auth_session_tg_user_id.sql',
  '0004_presale_gram_and_card_a9_reserves.sql',
]);
// The draft is intentionally outside Wrangler's release directory.
export const ORACLE_MIGRATION = '0005_v175_round_oracle.sql';
export const RELEASE_HASHES = Object.freeze([
  'b66a2d70f6beaccc4f5bb64a556c67c698bcb1ef384f05615fa49fdac705a586',
  '025dd2e5971bfa62f73492686fdcd2924618365ffd9ca55b2491d75a09401a07',
  '4588f14776211fb1841a920f51e9f2d1f69371dd94cc5bd162aaa2971f2b4dcc',
  '96fe644f625c4e8347ee8a26e107862d24914c2f28a50a8c5a4f610c050f2257',
  '58f6b12370878da9c998e86f4c40362d6652d86d2c75351a7259385b06bff865',
]);
// Candidate only, never append to the Wrangler release list.
export const DIRECT_MIGRATION='0006_direct_v3.sql';
export const DIRECT_HASH='40039bbd548ca4fc3dda00f04a4e5a56f08fe07414f3e9ea956c1dd5e71087d4';
const directFingerprints=new Map([
  [4,'56be04ef0825b3952405394f9da8fa9815229c1a18cdf75c590233011c562f0d'],
  [5,'358b1cd78cab0a0298fb3c307d576b25a0123a23f95442c97a1372f59b87a7de'],
]);
const names = [...STANDALONE_RELEASE_MIGRATIONS, ORACLE_MIGRATION];
const fingerprints = new Map([
  [4, '96693b4ec91efde4fe3593813b2ae7ff7be428214ab3afca405fc5ff033baa9b'],
  [5, '8f28b1c19f8e3eb826f9590adb7a70099694a897d6ddbce7cf0e139b8f1fb4c8'],
]);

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

// Standard D1 records names, not original SQL bytes. Check bytes BEFORE applying
// (db/init-local.mjs), and bind the actual DDL to that manifest at runtime.
// One statement avoids a mixed ledger/catalog snapshot during the cutover.
export async function checkStandaloneD1(db) {
  const {results} = await db.prepare(`SELECT 0 AS part,id,name,NULL AS type,NULL AS sql FROM d1_migrations
    UNION ALL SELECT 1,NULL,name,type,sql FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*' AND NOT (type='table' AND name IN ('d1_migrations','_cf_KV'))
    ORDER BY part,id,type,name`).all();
  const rows = results.filter(row => row.part === 0);
  const missing = [];
  if (rows[0]?.name !== BASELINE_MIGRATION) missing.push('MIGRATION_BASELINE_MISSING');
  const direct=rows.at(-1)?.name===DIRECT_MIGRATION;
  const prefix=rows.length-Number(direct);
  const expected=(direct?directFingerprints:fingerprints).get(prefix);
  if (!expected || rows.some((r,i) => r.id !== i+1 || r.name !== (i===prefix?DIRECT_MIGRATION:names[i]))) {
    return [...missing, 'MIGRATION_LATEST_MISMATCH'];
  }
  const manifest = rows.map(({name},i) => [name, i===prefix?DIRECT_HASH:RELEASE_HASHES[i]]);
  const catalog = results.filter(r => r.part === 1 && !isD1Metadata(r)).map(({type,name,sql}) => [type,name,canonicalDDL(sql)]);
  const bytes = new TextEncoder().encode(JSON.stringify([manifest,catalog]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const hash = Array.from(digest, b => b.toString(16).padStart(2,'0')).join('');
  if (hash !== expected) return ['MIGRATION_SCHEMA_MISMATCH'];
  return checkStandaloneSeeds(db);
}

// Historical backups also need seed verification before upgrading. This alone
// never establishes startup readiness.
export async function checkStandaloneSeeds(db) {
  const missing = [];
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
