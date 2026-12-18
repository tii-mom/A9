#!/usr/bin/env node
/** 生成 db/seed.sql：从迁移 0001..0046 中提取业务必需的初始配额/预算配置行。
 *  这些不是用户业务数据，而是生产初始化所需的固定额度种子。
 *  用法：node db/build-seed.mjs [--check]
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from './build-baseline.mjs';
import { dumpDataSql } from './check-schema.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'seed.sql');
export const SEED_TABLES = ['promo_budget_ledger', 'quest_card_promo_quotas', 'quest_card_batch_caps', 'quest_card_transparency_state'];
const HEADER = `-- A9 backend — production seed rows required by the migrated business rules (generated; DO NOT EDIT BY HAND).
-- Source: migrations/0001..0046. Regenerate with: node db/build-seed.mjs
-- Apply AFTER db/baseline.sql on a fresh D1/SQLite. Statements are INSERT OR IGNORE:
-- re-running on an initialized database never overwrites operator-edited rows.
-- Does not contain user orders, balances, wallet identities or any personal data.
`;

export function buildSeedSql() {
  const db = new DatabaseSync(':memory:');
  try {
    applyMigrations(db);
    const lines = dumpDataSql(db).split('\n').filter(Boolean);
    const selected = lines.filter(line => SEED_TABLES.some(t => line.startsWith(`INSERT INTO "${t}" `)));
    if (selected.length === 0) throw new Error('NO_SEED_ROWS_FOUND');
    const body = selected.map(l => l.replace(/^INSERT INTO /, 'INSERT OR IGNORE INTO ')).join('\n');
    return HEADER + body + '\n';
  } finally { db.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url).endsWith(process.argv[1].split('/').pop())) {
  const sql = buildSeedSql();
  if (process.argv.includes('--check')) {
    const current = readFileSync(OUT, 'utf8');
    if (current !== sql) { console.error('seed.sql is stale; run node db/build-seed.mjs'); process.exit(1); }
    console.log('seed.sql up to date');
  } else {
    writeFileSync(OUT, sql);
    console.log(`wrote ${OUT} (${sql.split('\n').length} lines)`);
  }
}
