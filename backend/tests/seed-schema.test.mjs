// A9 新库种子校验：baseline.sql + seed.sql 与按序执行 0001..0046 的配置行完全一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from '../db/build-baseline.mjs';
import { SEED_TABLES } from '../db/build-seed.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BASELINE = readFileSync(join(ROOT, 'db/baseline.sql'), 'utf8');
const SEED = readFileSync(join(ROOT, 'db/seed.sql'), 'utf8');

function rows(db, table) {
  return db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
}

test('baseline + seed reproduces migrated configuration rows exactly', () => {
  const ref = new DatabaseSync(':memory:');
  const fresh = new DatabaseSync(':memory:');
  try {
    applyMigrations(ref);
    fresh.exec(BASELINE);
    fresh.exec(SEED);
    for (const table of SEED_TABLES) {
      assert.deepEqual(rows(fresh, table), rows(ref, table), `seed rows differ: ${table}`);
    }
    // Re-running seed is idempotent (INSERT OR IGNORE), and does not overwrite operator edits.
    fresh.exec(SEED);
    for (const table of SEED_TABLES) {
      assert.deepEqual(rows(fresh, table), rows(ref, table), `re-run seed changed ${table}`);
    }
  } finally { ref.close(); fresh.close(); }
});

test('seed file only touches the four configuration tables and carries no user data', () => {
  const tables = [...SEED.matchAll(/INSERT OR IGNORE INTO "([^"]+)"/g)].map(m => m[1]);
  assert.ok(tables.length > 0);
  assert.deepEqual([...new Set(tables)].sort(), [...SEED_TABLES].sort());
  const statements = SEED.split('\n').filter(l => l.startsWith('INSERT OR IGNORE INTO '));
  assert.ok(!/orders|wallet|balance|user_|payout|tx_hash/i.test(statements.join('\n')));
  assert.ok(!/0:[0-9a-f]{64}|UQ[A-Za-z0-9_-]{46}/i.test(statements.join('\n')));
});
