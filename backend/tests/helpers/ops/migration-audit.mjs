#!/usr/bin/env node
/**
 * 只读迁移审计：检查远端/备份 D1 的迁移记录、必需表、必需列与保护触发器，并与全量迁移清单比对。
 * 严禁执行任何 DDL / DML / wrangler d1 migrations apply。
 *
 * 用法：
 *   node ops/scripts/migration-audit.mjs --db /path/to/backup.sqlite   # 只读本地备份副本
 *   node ops/scripts/migration-audit.mjs --remote                      # 只读 Cloudflare D1 HTTP 查询
 */
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createD1HttpClient } from '../../../src/d1-http-client.mjs';
import { stakeQueueIndexes, matchesStakeIndex } from '../../../src/stake-queue-schema.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export const LATEST_MIGRATION = '0052_presale_box_reward_id.sql';
export const CHECKOUT_QUOTE_TRIGGER = 'presale_orders_checkout_quote_immutable';
const EXPECTED_CHECKOUT_QUOTE_TRIGGER = `
  CREATE TRIGGER presale_orders_checkout_quote_immutable
  BEFORE UPDATE OF checkout_quote_json ON presale_orders
  FOR EACH ROW WHEN OLD.checkout_quote_json IS NOT NEW.checkout_quote_json
  BEGIN
    SELECT RAISE(ABORT, 'PRESALE_CHECKOUT_QUOTE_IMMUTABLE');
  END
`;

export const MARKET_FEE_WALLET_TRIGGER = 'trg_quest_card_market_fee_wallet_immutable';
const EXPECTED_MARKET_FEE_WALLET_TRIGGER = `
  CREATE TRIGGER trg_quest_card_market_fee_wallet_immutable
  BEFORE UPDATE OF team_fee_wallet_address ON quest_card_listings
  WHEN OLD.status <> 'OPEN'
    AND NEW.team_fee_wallet_address IS NOT OLD.team_fee_wallet_address
    AND NOT (OLD.status = 'LOCKED' AND NEW.status = 'OPEN' AND NEW.team_fee_wallet_address IS NULL)
  BEGIN SELECT RAISE(ABORT, 'MARKET_FEE_WALLET_SNAPSHOT_IMMUTABLE'); END
`;

function normalizeTriggerSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim()
    .replace(/^CREATE TRIGGER IF NOT EXISTS /i, 'CREATE TRIGGER ')
    .replace(/;$/, '');
}

export function hasCheckoutQuoteGuard(row) {
  return row?.tbl_name === 'presale_orders'
    && normalizeTriggerSql(row.sql) === normalizeTriggerSql(EXPECTED_CHECKOUT_QUOTE_TRIGGER);
}
export function hasMarketFeeWalletGuard(row) {
  return row?.tbl_name === 'quest_card_listings'
    && normalizeTriggerSql(row.sql) === normalizeTriggerSql(EXPECTED_MARKET_FEE_WALLET_TRIGGER);
}

export const REQUIRED_TRIGGERS = Object.freeze([
  [CHECKOUT_QUOTE_TRIGGER, hasCheckoutQuoteGuard],
  [MARKET_FEE_WALLET_TRIGGER, hasMarketFeeWalletGuard],
]);

export const REQUIRED_TABLES = [
  'auth_wallet_sessions', 'admin_sessions', 'admin_auth_failures', 'admin_audit_logs',
  'runner_leases', 'cron_stage_leases', 'cron_stage_runs',
  'hot_wallet_inventory_cursors', 'wallet_payment_intents', 'rate_limit_counters',
  'quest_card_supply_reservations', 'presale_orders', 'quest_card_listings',
  'presale_gram_reservations', 'card_a9_liability_reservations', 'd1_migrations',
  'presale_box_openings','presale_box_items',
  'v175_round_price_samples', 'v175_round_settlement_evidence',
];
export const REQUIRED_COLUMNS = [
  ['auth_wallet_sessions', 'purpose'],
  ['auth_wallet_sessions', 'tg_user_id'],
  ['runner_leases', 'lease_epoch'],
  ['admin_audit_logs', 'operator_id'],
  ['admin_audit_logs', 'jti'],
  ['presale_orders', 'checkout_quote_json'],
  ['presale_inbound_txs', 'to_address'],
  ['quest_card_listings', 'team_fee_wallet_address'],
];

export function migrationFiles() {
  const files = readdirSync(join(ROOT, 'migrations'))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
  if (files.length !== Number(LATEST_MIGRATION.slice(0, 4)) || files.at(-1) !== LATEST_MIGRATION ||
      files.some((file, i) => !file.startsWith(String(i + 1).padStart(4, '0') + '_'))) {
    throw new Error('Expected a contiguous migration sequence through ' + LATEST_MIGRATION);
  }
  return files;
}

function localDb(dbPath) {
  if (!dbPath || !existsSync(dbPath)) throw new Error(`backup SQLite not found: ${dbPath}`);
  return new DatabaseSync(dbPath, { readOnly: true });
}

function remoteDb(env) {
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_D1_DATABASE_ID: databaseId, CLOUDFLARE_API_TOKEN: apiToken } = env;
  if (!accountId || !databaseId || !apiToken) throw new Error('CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN are required for --remote');
  const client = createD1HttpClient({ accountId, databaseId, apiToken });
  return {
    async all(sql, ...args) { return (await client.prepare(sql).bind(...args).all()).results || []; },
    close() {},
  };
}

// Use the same checks for the synchronous SQLite drill, read-only D1 audit and local workerd.
const catalogSql = `SELECT type, name, tbl_name, CASE WHEN type != 'table' THEN sql END AS sql
  FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`;
const columnsSql = [...new Set(REQUIRED_COLUMNS.map(([table]) => table))]
  .map(table => [table, `PRAGMA table_info(${table})`]);
const ledgerSql = 'SELECT id, name FROM d1_migrations ORDER BY id ASC';

function checkSchema(catalog, columns, trackingTable = 'd1_migrations') {
  const missingTables = [];
  const present = new Set(catalog.filter(r => r.type === 'table').map(r => r.name));
  for (const required of REQUIRED_TABLES) {
    const table = required === 'd1_migrations' ? trackingTable : required;
    if (!present.has(table)) missingTables.push(table);
  }
  const missingColumns = [];
  for (const [table, column] of REQUIRED_COLUMNS) {
    if (!present.has(table)) continue;
    const rows = columns.get(table);
    if (!rows.some((r) => String(r.name) === column)) missingColumns.push(`${table}.${column}`);
  }
  const missingIndexes = [];
  const mismatchedIndexes = [];
  for (const [name, status] of stakeQueueIndexes) {
    const row = catalog.find(r => r.type === 'index' && r.name === name);
    if (!row) missingIndexes.push(name);
    else if (!matchesStakeIndex(row, name, status)) mismatchedIndexes.push(name);
  }
  const missingTriggers = [];
  const mismatchedTriggers = [];
  for (const [name, matchesGuard] of REQUIRED_TRIGGERS) {
    const trigger = catalog.find(r => r.type === 'trigger' && r.name === name);
    if (!trigger) missingTriggers.push(name);
    else if (!matchesGuard(trigger)) mismatchedTriggers.push(name);
  }
  return {
    ok: !missingIndexes.length && !mismatchedIndexes.length && !missingTables.length && !missingColumns.length && !missingTriggers.length && !mismatchedTriggers.length,
    missingTables, missingColumns, missingTriggers, mismatchedTriggers, missingIndexes, mismatchedIndexes,
  };
}

export async function inspectMigrationSchema(db, trackingTable = 'd1_migrations') {
  const catalog = await db.all(catalogSql);
  const columns = new Map();
  for (const [table, sql] of columnsSql) columns.set(table, await db.all(sql));
  return checkSchema(catalog, columns, trackingTable);
}

function migrationReport(schema, rows, mode, nameOnly = false) {
  const expected = migrationFiles();
  const applied = rows.map(row => String(row.name));
  const appliedSet = new Set(applied);
  const expectedSet = new Set(expected);
  const missingRecords = expected.filter(name => !appliedSet.has(name));
  const unexpectedRecords = applied.filter(name => !expectedSet.has(name));
  // Keep latestMigration as the highest filename. Sorting before checking IDs
  // would hide out-of-order applications that happen to have the same names.
  const latest = applied.toSorted().at(-1) || null;
  const ordered = rows.every(({ id, name }, i) => name === expected[i]
    && (nameOnly || (Number.isSafeInteger(id) && id > (rows[i - 1]?.id ?? 0))));
  return {
    ...schema,
    ok: schema.ok && ordered && !missingRecords.length && !unexpectedRecords.length
      && applied.length === expected.length && latest === LATEST_MIGRATION,
    mode,
    migrationOrder: !ordered ? 'mismatch' : (nameOnly || !rows.length) ? 'unverified' : 'verified',
    expectedMigrationCount: expected.length,
    latestMigration: latest,
    expectedLatestMigration: LATEST_MIGRATION,
    missingRecords, unexpectedRecords,
    note: '只读审计；不执行任何迁移或写操作',
  };
}

export function inspectSqliteMigrationState(db) {
  const columns = new Map(columnsSql.map(([table, sql]) => [table, db.prepare(sql).all()]));
  const schema = checkSchema(db.prepare(catalogSql).all(), columns);
  // Local rehearsals also use a name-only ledger. Its rowid can reveal an
  // inconsistent fixture but cannot attest to D1 execution IDs.
  const ledger = db.prepare('PRAGMA table_info(d1_migrations)').all();
  const nameOnly = ledger.length === 1 && ledger[0].name === 'name';
  const sql = nameOnly ? 'SELECT name FROM d1_migrations ORDER BY rowid' : ledgerSql;
  const records = schema.missingTables.includes('d1_migrations') ? [] : db.prepare(sql).all();
  return migrationReport(schema, records, 'backup_readonly', nameOnly);
}

/** 只读审计：任何写操作都不在本脚本的能力范围内。 */
export async function auditMigrationState({ dbPath = null, remote = false, env = process.env } = {}) {
  const db = remote ? remoteDb(env) : localDb(dbPath);
  try {
    if (!remote) return inspectSqliteMigrationState(db);
    const schema = await inspectMigrationSchema(db);
    const records = schema.missingTables.includes('d1_migrations') ? [] : await db.all(ledgerSql);
    return migrationReport(schema, records, 'remote_readonly');
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const dbArg = process.argv.find((a) => a.startsWith('--db='))
    || (process.argv.includes('--db') ? `--db=${process.argv[process.argv.indexOf('--db') + 1]}` : null);
  try {
    const result = await auditMigrationState({
      remote: args.has('--remote'),
      dbPath: dbArg ? dbArg.slice('--db='.length) : null,
    });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (e) {
    console.error(JSON.stringify({ ok: false, error: e?.message || String(e) }));
    process.exitCode = 1;
  }
}
