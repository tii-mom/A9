#!/usr/bin/env node
/**
 * A9 backend — 结构一致性检查与 SQL 备份/还原演练工具（零外部依赖，仅 node:sqlite）。
 *
 * 用法：
 *   node db/check-schema.mjs                        # 核对冻结摘要和 0001..0049 的结构
 *   node db/check-schema.mjs --db path/to/file.sqlite  # 额外校验某个 SQLite 文件的结构是否等于基线
 *   node db/check-schema.mjs --db path/to/file.sqlite --joint-candidate  # 只读核对本地 0013 候选
 *   node db/check-schema.mjs --drill                # 额外执行一次内存库备份→还原演练并打印结果
 *
 * 可编程 API：
 *   schemaSnapshot(db)           → 规范化、排序后的结构快照（表/列/索引/触发器/视图）
 *   compareSnapshots(a, b)       → { equal, missing, unexpected, mismatched }
 *   exportDatabaseSql(db)        → { schemaSql, dataSql, sql }（CREATE 语句 + INSERT 数据）
 *   dumpDataSql(db)              → 仅 INSERT 语句（用于向已建好结构的库还原数据）
 *   restoreSql(sql)              → 在全新内存库执行 SQL 并返回 DatabaseSync
 */
import { DatabaseSync } from 'node:sqlite';
import { hash } from 'node:crypto';
import { P3 } from '../src/v175/p3-pins.mjs';
import { reviewedScripts } from './init-local.mjs';
import { directScripts } from './drafts/direct-scripts.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { applyMigrations, FROZEN_THROUGH, migrationFiles, reviewedBaseline } from './build-baseline.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStandaloneD1, isD1Metadata } from '../src/v175/database.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..');

const normSql = (sql) => String(sql || '')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/^CREATE (TABLE|UNIQUE INDEX|INDEX|TRIGGER|VIEW) IF NOT EXISTS /i, (_, kind) => `CREATE ${kind.toUpperCase()} `);

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (value instanceof Uint8Array) return `X'${Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('')}'`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * 规范化结构快照：表（列名/类型/非空/默认值/主键与规范化 DDL）、
 * 索引（规范化 DDL）、触发器（规范化 DDL）、视图（规范化 DDL）。按 `type:name` 排序。
 */
export function schemaSnapshot(db) {
  const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND type IN ('table','index','trigger','view')
      AND name NOT LIKE 'sqlite_%'
    ORDER BY type, name`).all();
  const objects = [];
  for (const row of rows) {
    const entry = { type: row.type, name: row.name, sql: normSql(row.sql) };
    if (row.type !== 'table') entry.table = row.tbl_name;
    if (row.type === 'table') {
      entry.columns = db.prepare(`PRAGMA table_info(${quoteIdent(row.name)})`).all()
        .map((c) => ({ cid: Number(c.cid), name: c.name, type: String(c.type || '').toUpperCase(), notnull: Number(c.notnull), dflt: c.dflt_value === null ? null : String(c.dflt_value), pk: Number(c.pk) }));
    }
    objects.push(entry);
  }
  return objects;
}

/** 比较两组结构快照；返回逐项差异。 */
export function compareSnapshots(expected, actual) {
  const map = (list) => new Map(list.map((o) => [`${o.type}:${o.name}`, JSON.stringify(o)]));
  const a = map(expected);
  const b = map(actual);
  const missing = [...a.keys()].filter((k) => !b.has(k));
  const unexpected = [...b.keys()].filter((k) => !a.has(k));
  const mismatched = [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k));
  return { equal: !missing.length && !unexpected.length && !mismatched.length, missing, unexpected, mismatched };
}

/** 从 sqlite_master 收集 schema DDL（按原创建顺序，保留原文）。 */
function rawSchemaRows(db) {
  return db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND type IN ('table','index','trigger','view')
      AND name NOT LIKE 'sqlite_%'
    ORDER BY rowid`).all();
}

/** 导出某库全部表的数据为 INSERT 语句（表按名称排序、行按 rowid 排序）。 */
export function dumpDataSql(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all();
  const lines = [];
  for (const { name } of tables) {
    const rows = db.prepare(`SELECT * FROM ${quoteIdent(name)} ORDER BY rowid`).all();
    if (!rows.length) continue;
    const cols = Object.keys(rows[0]);
    for (const row of rows) {
      lines.push(`INSERT INTO ${quoteIdent(name)} (${cols.map(quoteIdent).join(', ')}) VALUES (${cols.map((c) => sqlLiteral(row[c])).join(', ')});`);
    }
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** 导出完整备份 SQL：schema DDL + 全部数据 INSERT。 */
export function exportDatabaseSql(db) {
  const schemaRows = rawSchemaRows(db);
  const schemaSql = schemaRows.map(({ sql }) => `${sql.trim().replace(/;?$/, ';')}`).join('\n\n') + '\n';
  const dataSql = dumpDataSql(db);
  return { schemaSql, dataSql, sql: `${schemaSql}\n${dataSql}` };
}

/** 在全新内存 SQLite 执行一段 SQL（可包含多语句）。 */
export function restoreSql(sql) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(sql);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** 构建“空库顺序执行 migrations 0001..N”的参照库。 */
export function migratedReferenceDb(rootDir = ROOT, through = Infinity) {
  const db = new DatabaseSync(':memory:');
  const files = applyMigrations(db, rootDir, through);
  return { db, files };
}

/** 在空库执行已核对的基线或明确指定的 SQL 文件；返回 { db, sql }。 */
export function baselineDb(baselinePath) {
  const sql = baselinePath === undefined ? reviewedBaseline() : readFileSync(baselinePath, 'utf8');
  const db = restoreSql(sql);
  return { db, sql };
}

/** 结构一致性主检查：baseline 空库结果 vs migrations 迁移结果；并验证 baseline 重复执行幂等。 */
export function checkBaseline(rootDir = ROOT, baselinePath) {
  const baselineSql = baselinePath === undefined ? reviewedBaseline(rootDir) : readFileSync(baselinePath, 'utf8');
  const migrated = migratedReferenceDb(rootDir, FROZEN_THROUGH);
  const expected = schemaSnapshot(migrated.db);
  migrated.db.close();

  const fresh = restoreSql(baselineSql);
  const actual = schemaSnapshot(fresh);

  // 幂等：同一已初始化库上重复执行 baseline，不应报错、不应改变结构或既有数据。
  const marker = `probe-${Date.now()}`;
  fresh.exec(`INSERT INTO rate_limit_counters(bucket_key, window_start, hit_count, updated_at) VALUES ('${marker}', 1, 2, 3)`);
  let rerunError = null;
  try { fresh.exec(baselineSql); } catch (e) { rerunError = e?.message || String(e); }
  const afterRerun = schemaSnapshot(fresh);
  const probe = fresh.prepare('SELECT hit_count FROM rate_limit_counters WHERE bucket_key = ?').get(marker);
  fresh.close();

  const diff = compareSnapshots(expected, actual);
  const rerunDiff = compareSnapshots(actual, afterRerun);
  const counts = actual.reduce((acc, o) => { acc[o.type] = (acc[o.type] || 0) + 1; return acc; }, {});
  return {
    ok: diff.equal && !rerunError && rerunDiff.equal && Number(probe?.hit_count) === 2,
    referenceObjects: expected.length,
    baselineObjects: actual.length,
    counts,
    equal: diff.equal,
    diff,
    rerun: { error: rerunError, schemaStable: rerunDiff.equal, dataPreserved: Number(probe?.hit_count) === 2 },
  };
}

/** 备份 → 新库还原 → 结构一致 + 全量数据抽样一致的本地演练。 */
export function runBackupRestoreDrill(rootDir = ROOT) {
  const { db: source } = migratedReferenceDb(rootDir);
  const sample = [
    ['rate_limit_counters', `INSERT INTO rate_limit_counters(bucket_key, window_start, hit_count, updated_at) VALUES ('bucket',100,7,111),('bucket',200,1,222)`],
    ['promo_balances', `INSERT INTO promo_balances(wallet_address, claimable_raw, total_claimed_raw, updated_at) VALUES ('0:aa', '123456789', '999', 333)`],
    ['runner_leases', `INSERT INTO runner_leases(lease_key, owner_id, lease_until, updated_at, lease_epoch) VALUES ('payout', 'owner-1', 444, 555, 3)`],
    ['round_candles', `INSERT INTO round_candles(round_id, candle_index, period_start, period_end, twap_price_usd_e8, qualified) VALUES (1, 0, 10, 20, '116000', 1)`],
  ];
  for (const [, sql] of sample) source.exec(sql);
  const exported = exportDatabaseSql(source);
  const sampled = {};
  for (const [table] of sample) sampled[table] = source.prepare(`SELECT * FROM ${quoteIdent(table)} ORDER BY rowid`).all();
  const sourceSchema = schemaSnapshot(source);
  const seededCounts = {};
  for (const table of ['promo_budget_ledger', 'quest_card_promo_quotas', 'quest_card_batch_caps', 'quest_card_transparency_state']) {
    seededCounts[table] = source.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get().n;
  }
  source.close();

  // 还原路径 A：完整 SQL 备份导入全新空库。
  const restored = restoreSql(exported.sql);
  const restoredSchema = schemaSnapshot(restored);
  const dataDiff = {};
  let dataEqual = true;
  for (const [table] of sample) {
    const rows = restored.prepare(`SELECT * FROM ${quoteIdent(table)} ORDER BY rowid`).all();
    const equal = JSON.stringify(rows) === JSON.stringify(sampled[table]);
    dataDiff[table] = { rows: rows.length, equal };
    if (!equal) dataEqual = false;
  }
  const restoredSeeds = {};
  for (const table of Object.keys(seededCounts)) {
    restoredSeeds[table] = restored.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get().n;
  }
  restored.close();

  // 还原路径 B：先用 baseline 建空结构，再只导入数据 SQL。
  const baselineSql = reviewedBaseline(rootDir);
  const additions = migrationFiles(rootDir).slice(FROZEN_THROUGH)
    .map(f => readFileSync(join(rootDir,'migrations',f),'utf8')).join('\n');
  const dataOnly = restoreSql(`${baselineSql}\n${additions}\n${exported.dataSql}`);
  const dataOnlySchema = schemaSnapshot(dataOnly);
  const dataOnlyOk = compareSnapshots(sourceSchema, dataOnlySchema).equal;
  dataOnly.close();

  const diff = compareSnapshots(sourceSchema, restoredSchema);
  return {
    ok: diff.equal && dataEqual && dataOnlyOk,
    schemaEqual: diff.equal,
    dataEqual,
    dataOnlyRestoreSchemaEqual: dataOnlyOk,
    sampled: dataDiff,
    seededRowsCarriedByFullBackup: { source: seededCounts, restored: restoredSeeds },
    diff,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = process.argv.slice(2);
    const dbArgIdx = args.indexOf('--db');
    const jointCandidate = args.includes('--joint-candidate');
    if (jointCandidate && dbArgIdx < 0) throw new Error('--joint-candidate requires --db');
    const result = { ok: true, baseline: checkBaseline() };
    if (!result.baseline.ok) result.ok = false;
    if (args.includes('--drill')) {
      result.drill = runBackupRestoreDrill();
      if (!result.drill.ok) result.ok = false;
    }
    if (dbArgIdx >= 0) {
      const dbPath = args[dbArgIdx + 1];
      if (!dbPath || !existsSync(dbPath)) throw new Error('--db requires an existing SQLite file path');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        // Check the source bytes before executing SQL in the in-memory reference.
        if (jointCandidate) {
          reviewedScripts(5);
          directScripts();
          if (hash('sha256', readFileSync(join(ROOT,'db/p3',P3.name))) !== P3.sql ||
              hash('sha256', readFileSync(join(ROOT,'db/p3/statements.json'))) !== P3.batch ||
              hash('sha256', readFileSync(join(ROOT,'db/drafts/vault-order-indexes.sql'))) !==
                'e2d147cd056fed42bbddf91da975d3f556a365db93579a18a1578b5d487ae02b') throw Error('SOURCE_DRIFT');
        }
        const { db: ref, files } = migratedReferenceDb(ROOT, FROZEN_THROUGH);
        const oracle = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v175_round_price_samples'").get();
        if (oracle) ref.exec(readFileSync(join(ROOT,'db/drafts/0005_v175_round_oracle.sql'),'utf8'));
        const direct = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='direct_control'").get();
        if (direct) ref.exec(readFileSync(join(ROOT,'db/drafts/direct-wallet-v1.sql'),'utf8'));
        if (direct && db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='direct_order_rewards'").get())
          ref.exec(readFileSync(join(ROOT,'db/drafts/0007_direct_blind_box.sql'),'utf8'));
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='presale_box_items'").get()) {
          ref.exec(readFileSync(join(ROOT,'migrations/0051_presale_box_vault.sql'),'utf8'));
          const realm = db.prepare("SELECT 1 FROM pragma_table_info('presale_box_items') WHERE name='reward_id'").get();
          if (realm) ref.exec(readFileSync(join(ROOT,'migrations/0052_presale_box_reward_id.sql'),'utf8'));
          if (direct) {
            ref.exec(readFileSync(join(ROOT,'db/drafts/0009_direct_box_vault.sql'),'utf8'));
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='direct_blind_rewards' AND instr(sql,'chest_v3_singularity')>0").get())
              ref.exec(readFileSync(join(ROOT,'db/drafts/0010_direct_singularity.sql'),'utf8'));
            if (realm) ref.exec(readFileSync(join(ROOT,'db/drafts/0012_direct_realms.sql'),'utf8'));
          }
        }
        // Validate all three together. Build only the reference in memory.
        const vault = db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name GLOB 'idx_vault_*' LIMIT 1").get();
        if (vault) ref.exec(readFileSync(join(ROOT,'db/drafts/vault-order-indexes.sql'),'utf8'));
        if (jointCandidate) ref.exec(readFileSync(join(ROOT,'db/p3',P3.name),'utf8'));
        const expected = schemaSnapshot(ref);
        ref.close();
        const actual = schemaSnapshot(db);
        const tracking = actual.find(item => item.type === 'table' && item.name === 'd1_migrations');
        const diff = compareSnapshots(expected, actual.filter(item => item !== tracking && !isD1Metadata(item)));
        // Wrangler creates its own tracking table. Check its contents independently from the 207 business objects.
        const missing = !tracking ? ['MIGRATION_TRACKING_MISSING'] : await checkStandaloneD1({
          prepare(sql) {
            const stmt = db.prepare(sql);
            return { all: () => ({ results: stmt.all() }), first: () => stmt.get() };
          },
        }, {jointCandidate});
        const foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all().length;
        const counts = {};
        for (const table of ['presale_orders', 'presale_payouts', 'presale_inbound_txs', 'quest_cards', 'rate_limit_counters', 'runner_leases']) {
          const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(table);
          counts[table] = exists ? db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get().n : null;
        }
        result.file = { ...(jointCandidate ? {profile:'local-joint-candidate'} : {}), dbPath: resolve(dbPath), referenceMigrations: files.length, equal: diff.equal, diff,
          missing, foreignKeyViolations, counts };
        if (!diff.equal || missing.length || foreignKeyViolations) result.ok = false;
      } finally {
        db.close();
      }
    }
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2));
    process.exitCode = 1;
  }
}
