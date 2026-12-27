#!/usr/bin/env node
/**
 * 生成 db/baseline.sql。
 *
 * 做法：在内存 SQLite 空库上按文件名顺序执行冻结版本 migrations/0001..0049，
 * 再从 sqlite_master 导出最终结构（表、列、索引、触发器；不含任何数据与迁移过程对象），
 * 并统一改写为 IF NOT EXISTS 形式，使新库一次建好、重复执行不破坏既有数据。
 *
 * 用法：node db/build-baseline.mjs [--check]
 *   --check  在内存校验冻结摘要，如有导出文件则逐字节核对（不写文件）
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..');
// 0050+ ship separately. Keep the frozen SQL byte-for-byte reproducible.
export const FROZEN_THROUGH = 49;

const HEADER = `-- A9 backend — fresh-install D1/SQLite baseline (generated; DO NOT EDIT BY HAND).
-- Source of truth: migrations/0001..0046. Regenerate with: node db/build-baseline.mjs
-- Scope: final schema objects only (tables, indexes, triggers). No seed rows, no migration DML.
-- All statements use IF NOT EXISTS: safe to run once on an empty database and safe to re-run
-- on an already-initialized database (existing data is untouched).
-- Seed rows historically inserted by migrations (promo_budget_ledger, quest_card_promo_quotas,
-- quest_card_batch_caps, quest_card_transparency_state) are NOT part of this baseline; see db/README.md.
`;

/** 将最终结构 SQL 统一为 IF NOT EXISTS，便于空库一次建好且重复执行幂等。 */
export function idempotentDdl(sql) {
  return String(sql)
    .replace(/^CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE TABLE IF NOT EXISTS ')
    .replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/i, (_, u = '') => `CREATE ${u || ''}INDEX IF NOT EXISTS `)
    .replace(/^CREATE\s+TRIGGER\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE TRIGGER IF NOT EXISTS ')
    .replace(/^CREATE\s+VIEW\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE VIEW IF NOT EXISTS ');
}

/** 按顺序读取 migrations/ 下的迁移文件（0001..N 连续编号校验）。 */
export function migrationFiles(rootDir = ROOT) {
  const dir = join(rootDir, 'migrations');
  const files = readdirSync(dir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
  if (!files.length) throw new Error('migrations directory is empty');
  files.forEach((name, i) => {
    if (!name.startsWith(String(i + 1).padStart(4, '0') + '_')) {
      throw new Error(`migration sequence gap: expected ${String(i + 1).padStart(4, '0')}, got ${name}`);
    }
  });
  return files;
}

/** 默认执行全部迁移。生成冻结基线时指定上限。 */
export function applyMigrations(db, rootDir = ROOT, through = Infinity) {
  const files = migrationFiles(rootDir).slice(0, through);
  for (const name of files) db.exec(readFileSync(join(rootDir, 'migrations', name), 'utf8'));
  return files;
}

/** 从 sqlite_master 按创建顺序收集最终结构对象（不含 sqlite_ 内部对象与数据）。 */
export function schemaObjectRows(db) {
  return db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND type IN ('table','index','trigger','view')
      AND name NOT LIKE 'sqlite_%'
    ORDER BY rowid`).all();
}

/** 按冻结版本生成确定性 baseline.sql 文本。 */
export function buildBaselineSql(rootDir = ROOT) {
  const db = new DatabaseSync(':memory:');
  try {
    applyMigrations(db, rootDir, FROZEN_THROUGH);
    const rows = schemaObjectRows(db);
    const body = rows.map(({ sql }) => `${idempotentDdl(sql).trim().replace(/;?$/, ';')}`).join('\n\n');
    return { sql: `${HEADER}\n${body}\n`, objects: rows.length };
  } finally {
    db.close();
  }
}

// Pin the exact reviewed 0049 export, independently of the migration inputs.
// The older production 0001 is a different artifact, verified in init-local.
const BASELINE_SHA256 = 'a9f1a9f5b307d5ffdb154d975ad014b98b369241cb0cd969ddf7a226d6c4acb0';

function reviewed(rootDir, checkExport = true) {
  const result = buildBaselineSql(rootDir);
  if (createHash('sha256').update(result.sql).digest('hex') !== BASELINE_SHA256) throw Error('FROZEN_BASELINE_DRIFT');
  const file = join(rootDir, 'db', 'baseline.sql');
  if (checkExport && existsSync(file) && !readFileSync(file).equals(Buffer.from(result.sql))) {
    throw Error('BASELINE_EXPORT_DRIFT');
  }
  return result;
}

export function reviewedBaseline(rootDir = ROOT) {
  return reviewed(rootDir).sql;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const { sql, objects } = reviewed(ROOT, check);
  if (!check) writeFileSync(join(HERE, 'baseline.sql'), sql);
  console.log(JSON.stringify({
    ok: true, written: check ? undefined : 'db/baseline.sql', objects, bytes: Buffer.byteLength(sql),
  }));
}
