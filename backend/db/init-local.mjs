// Build the standalone first migration for Wrangler or apply it to a NEW local SQLite file.
// No network access, credentials, historical migration records, or writes to an existing DB.
import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE_MIGRATION } from '../src/v175/database.mjs';

const root = dirname(fileURLToPath(import.meta.url));
export function bootstrapSql() {
  return ['baseline.sql', 'seed.sql'].map(f => readFileSync(join(root, f), 'utf8')).join('\n');
}

export function initLocal(file) {
  mkdirSync(dirname(file), { recursive: true });
  closeSync(openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
    db.exec(bootstrapSql());
    db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(BASELINE_MIGRATION);
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Foreign key check failed');
    db.exec('COMMIT');
  } finally { db.close(); }
}

export const RELEASE_INCREMENTAL_MIGRATIONS = Object.freeze([
  ['0002_presale_inbound_to_address.sql', '0047_presale_inbound_to_address.sql'],
  ['0003_auth_session_tg_user_id.sql', '0048_auth_session_tg_user_id.sql'],
  ['0004_presale_gram_and_card_a9_reserves.sql', '0049_presale_gram_and_card_a9_reserves.sql'],
]);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, destination, ...extra] = process.argv.slice(2);
  if (mode === '--out' && destination && !extra.length) {
    initLocal(resolve(destination));
  } else if (mode === '--prepare' && !destination) {
    const dir = join(root, 'release');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, BASELINE_MIGRATION);
    try { writeFileSync(path, bootstrapSql(), { flag: 'wx' }); }
    catch (e) {
      // 已冻结发布的 0001_a9_v175_bootstrap.sql 不得因后续增量迁移更新 baseline.sql 而被重写或报错阻断；
      // 后续结构变更统一走 db/release/0002..N 增量迁移。
      if (e.code !== 'EEXIST') throw e;
    }
    for (const [releaseName, sourceName] of RELEASE_INCREMENTAL_MIGRATIONS) {
      const target = join(dir, releaseName);
      const source = readFileSync(join(root, '..', 'migrations', sourceName), 'utf8');
      try { writeFileSync(target, source, { flag: 'wx' }); }
      catch (e) {
        if (e.code !== 'EEXIST' || readFileSync(target, 'utf8') !== source) throw e;
      }
    }
    console.log(path);
  } else throw new Error('Expected --out <new sqlite file> or --prepare');
}
