import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  schemaSnapshot, compareSnapshots, checkBaseline, runBackupRestoreDrill,
  exportDatabaseSql, restoreSql, migratedReferenceDb, dumpDataSql,
} from '../db/check-schema.mjs';
import { createHash } from 'node:crypto';
import { reviewedBaseline, migrationFiles, FROZEN_THROUGH } from '../db/build-baseline.mjs';

// 全新 D1 基线（db/baseline.sql）的契约测试：
// 1) 空库执行 baseline 与空库顺序执行 migrations/0001..0049 的结构完全一致；
// 2) baseline 采用 IF NOT EXISTS 幂等策略：空库一次建好，重复执行不破坏既有结构与数据；
// 3) 结构一致性检查脚本与 SQL 备份/还原演练（导出 → 新库还原 → 结构一致 + 抽样数据一致）。

const baselineSql = reviewedBaseline();
const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const vault = readFileSync(join(MIGRATIONS_DIR,'0051_presale_box_vault.sql'), 'utf8') +
    readFileSync(join(MIGRATIONS_DIR,'0052_presale_box_reward_id.sql'), 'utf8');
const extension = readFileSync(join(MIGRATIONS_DIR,'0050_v175_round_oracle.sql'), 'utf8');

function applySql(db, sql) {
  db.exec(sql);
}

test('baseline.sql is in sync with migrations and migrations are a contiguous 0001..0049 sequence', () => {
  assert.deepEqual(migrationFiles().slice(49), ['0050_v175_round_oracle.sql','0051_presale_box_vault.sql','0052_presale_box_reward_id.sql']);
  const files = migrationFiles().slice(0,FROZEN_THROUGH);
  assert.equal(files.length, 49);
  assert.equal(files[0], '0001_baseline_v15.sql');
  assert.equal(files.at(-1), '0049_presale_gram_and_card_a9_reserves.sql');
  assert.equal(Buffer.byteLength(baselineSql), 53475);
  assert.equal(createHash('sha256').update(baselineSql).digest('hex'), 'a9f1a9f5b307d5ffdb154d975ad014b98b369241cb0cd969ddf7a226d6c4acb0');
  assert.ok(!/^INSERT\s/im.test(baselineSql), 'baseline must contain schema DDL only, no seed/data INSERTs');
});

test('frozen export is optional, byte exact, and rejects both output and migration drift', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'a9-baseline-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const db = join(root, 'db');
  mkdirSync(db);
  const script = join(db, 'build-baseline.mjs');
  const output = join(db, 'baseline.sql');
  cpSync(new URL('../db/build-baseline.mjs', import.meta.url), script);
  cpSync(MIGRATIONS_DIR, join(root, 'migrations'), {recursive:true});
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {encoding:'utf8'});
  assert.equal(run('--check').status, 0);
  assert.equal(existsSync(output), false);
  assert.equal(run().status, 0);
  assert.equal(readFileSync(output, 'utf8'), baselineSql);
  assert.equal(run('--check').status, 0);
  appendFileSync(output, ' ');
  assert.throws(() => reviewedBaseline(root), /BASELINE_EXPORT_DRIFT/);
  assert.notEqual(run('--check').status, 0);
  appendFileSync(join(root, 'migrations', migrationFiles(root)[48]), '\nCREATE TABLE drift (id INTEGER);');
  assert.match(run().stderr, /FROZEN_BASELINE_DRIFT/);
  assert.equal(readFileSync(output, 'utf8'), baselineSql + ' ');
});

test('empty DB + baseline equals empty DB + migrations 0001..0049 (tables, columns, indexes, triggers, views)', () => {
  const fromBaseline = new DatabaseSync(':memory:');
  applySql(fromBaseline, baselineSql);

  const { db: fromMigrations, files } = migratedReferenceDb(undefined,FROZEN_THROUGH);
  assert.equal(files.length, 49);

  const expected = schemaSnapshot(fromMigrations);
  const actual = schemaSnapshot(fromBaseline);
  const diff = compareSnapshots(expected, actual);
  assert.deepEqual(diff, { equal: true, missing: [], unexpected: [], mismatched: [] }, JSON.stringify(diff));
  assert.deepEqual(actual, expected);

  const counts = actual.reduce((acc, o) => { acc[o.type] = (acc[o.type] || 0) + 1; return acc; }, {});
  assert.deepEqual(counts, { table: 80, index: 118, trigger: 14 });
  assert.equal(actual.length, 212);

  // 列级抽查：ALTER TABLE 迁移追加的列（0020/0031/0042 等）必须存在于 baseline 定义中。
  const columnsOf = (db, table) => db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
  for (const [table, column] of [
    ['presale_orders', 'checkout_quote_json'], ['presale_orders', 'sku_id'], ['presale_orders', 'open_mode'],
    ['quest_card_listings', 'team_fee_wallet_address'], ['quest_card_stake_intents', 'signing_prepared_at'],
    ['quest_card_stake_intents', 'baseline_stake_raw'], ['quest_card_chest_jobs', 'lease_owner'],
    ['rounds_cache', 'unlock_model'], ['quest_card_promo_quotas', 'reserved_count'],
  ]) {
    assert.ok(columnsOf(fromBaseline, table).includes(column), `${table}.${column} missing from baseline`);
    assert.deepEqual(columnsOf(fromBaseline, table), columnsOf(fromMigrations, table));
  }

  // 触发器语义随表结构一起迁移，不能只剩表。
  const triggerNames = actual.filter((o) => o.type === 'trigger').map((o) => o.name).sort();
  assert.ok(triggerNames.includes('presale_orders_checkout_quote_immutable'));
  assert.ok(triggerNames.includes('trg_quest_card_market_fee_wallet_immutable'));
  assert.ok(triggerNames.includes('trg_qc_transparency_cards_ins'));

  const { db: latest } = migratedReferenceDb();
  fromBaseline.exec(extension);
  fromBaseline.exec(extension);
  fromBaseline.exec(vault);
  assert.deepEqual(schemaSnapshot(fromBaseline),schemaSnapshot(latest));
  latest.close();

  fromBaseline.close();
  fromMigrations.close();
});

test('baseline is idempotent: first run on empty DB succeeds, re-run preserves schema and existing data', () => {
  const db = new DatabaseSync(':memory:');
  applySql(db, baselineSql);
  const afterFirst = schemaSnapshot(db);

  // baseline 不含数据：迁移中带种子的表在新库里为空。
  for (const table of ['promo_budget_ledger', 'quest_card_promo_quotas', 'quest_card_batch_caps', 'quest_card_transparency_state']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n, 0, `${table} must be empty after baseline`);
  }

  applySql(db, `INSERT INTO rate_limit_counters(bucket_key, window_start, hit_count, updated_at) VALUES ('b1', 100, 5, 111)`);
  applySql(db, `INSERT INTO promo_balances(wallet_address, claimable_raw, total_claimed_raw, updated_at) VALUES ('0:aa', '10', '20', 333)`);
  const beforeRerun = schemaSnapshot(db);

  // 重复执行（模拟重复启动/部署脚本）不报错、不破坏数据、不改结构。
  assert.doesNotThrow(() => applySql(db, baselineSql));
  assert.doesNotThrow(() => applySql(db, baselineSql));
  assert.deepEqual(schemaSnapshot(db), beforeRerun);
  assert.equal(db.prepare("SELECT hit_count FROM rate_limit_counters WHERE bucket_key='b1'").get().hit_count, 5);
  assert.equal(db.prepare("SELECT total_claimed_raw FROM promo_balances WHERE wallet_address='0:aa'").get().total_claimed_raw, '20');
  db.close();

  // 已由迁移初始化的库（含种子数据）再次执行 baseline 同样不得清除或覆盖已有数据。
  const { db: migrated } = migratedReferenceDb();
  const seedBefore = migrated.prepare('SELECT COUNT(*) AS n FROM quest_card_promo_quotas').get().n;
  assert.ok(seedBefore > 0);
  migrated.exec("INSERT INTO promo_balances(wallet_address, claimable_raw, total_claimed_raw, updated_at) VALUES ('0:bb', '7', '9', 1)");
  const migratedBefore = schemaSnapshot(migrated);
  assert.doesNotThrow(() => migrated.exec(baselineSql));
  assert.deepEqual(schemaSnapshot(migrated), migratedBefore);
  assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM quest_card_promo_quotas').get().n, seedBefore);
  assert.equal(migrated.prepare("SELECT claimable_raw FROM promo_balances WHERE wallet_address='0:bb'").get().claimable_raw, '7');
  migrated.close();

  // check-schema 脚本的总闸同样返回 ok（结构一致 + 重复执行稳定 + 数据保留）。
  const result = checkBaseline();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.equal, true);
  assert.equal(result.rerun.error, null);
  assert.equal(result.rerun.schemaStable, true);
  assert.equal(result.rerun.dataPreserved, true);
});

test('backup and restore drill: export SQL -> restore into new DB -> same schema and sampled data', () => {
  // 直接走可复用脚本的演练路径。
  const drill = runBackupRestoreDrill();
  assert.equal(drill.ok, true, JSON.stringify(drill));
  assert.equal(drill.schemaEqual, true);
  assert.equal(drill.dataEqual, true);
  assert.equal(drill.dataOnlyRestoreSchemaEqual, true);
  assert.deepEqual(drill.sampled, {
    rate_limit_counters: { rows: 2, equal: true },
    promo_balances: { rows: 1, equal: true },
    runner_leases: { rows: 1, equal: true },
    round_candles: { rows: 1, equal: true },
  });
  // 迁移自带种子数据随全量备份完整还原（数据保留，不是只还原结构）。
  assert.deepEqual(drill.seededRowsCarriedByFullBackup.source, { promo_budget_ledger: 6, quest_card_promo_quotas: 18, quest_card_batch_caps: 6, quest_card_transparency_state: 1 });
  assert.deepEqual(drill.seededRowsCarriedByFullBackup.restored, drill.seededRowsCarriedByFullBackup.source);

  // 手工再走一遍核心路径，锁定导出/还原 API 本身的行为。
  const { db: source } = migratedReferenceDb();
  source.exec("INSERT INTO runner_leases(lease_key, owner_id, lease_until, updated_at, lease_epoch) VALUES ('k''1', 'owner', 10, 20, 1)");
  source.exec("INSERT INTO rate_limit_counters(bucket_key, window_start, hit_count, updated_at) VALUES ('x', 1, 2, 3),('x', 2, 4, 5)");
  const sampleBefore = {
    runner_leases: source.prepare('SELECT * FROM runner_leases ORDER BY rowid').all(),
    rate_limit_counters: source.prepare('SELECT * FROM rate_limit_counters ORDER BY rowid').all(),
  };
  const exported = exportDatabaseSql(source);
  assert.match(exported.schemaSql, /CREATE TABLE/);
  assert.match(exported.dataSql, /INSERT INTO "runner_leases"/);
  assert.equal(dumpDataSql(source), exported.dataSql);
  const sourceSnapshot = schemaSnapshot(source);
  source.close();

  const restored = restoreSql(exported.sql);
  assert.deepEqual(compareSnapshots(sourceSnapshot, schemaSnapshot(restored)), { equal: true, missing: [], unexpected: [], mismatched: [] });
  assert.deepEqual(restored.prepare('SELECT * FROM runner_leases ORDER BY rowid').all(), sampleBefore.runner_leases);
  assert.deepEqual(restored.prepare('SELECT * FROM rate_limit_counters ORDER BY rowid').all(), sampleBefore.rate_limit_counters);
  restored.close();

  // 新库先执行 baseline，再只灌入数据 SQL：结构仍一致、抽样数据一致。
  const rebuilt = restoreSql(`${baselineSql}\n${extension}\n${vault}\n${exported.dataSql}`);
  assert.deepEqual(compareSnapshots(sourceSnapshot, schemaSnapshot(rebuilt)), { equal: true, missing: [], unexpected: [], mismatched: [] });
  assert.deepEqual(rebuilt.prepare('SELECT * FROM rate_limit_counters ORDER BY rowid').all(), sampleBefore.rate_limit_counters);
  rebuilt.close();
});
