import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { freshSchema } from '../db/build-fresh.mjs';

test('local empty schema export is exclusive and seed replay preserves edited counters', t => {
  const dir = mkdtempSync(join(tmpdir(), 'a9-fresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'schema.sql');
  const script = fileURLToPath(new URL('../db/build-fresh.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script, '--out', out], { encoding: 'utf8' });
  assert.equal(run().status, 0);
  assert.match(run().stderr, /EEXIST/);
  const sql = readFileSync(out, 'utf8');
  assert.equal(sql, freshSchema());
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(sql);
  db.exec("UPDATE promo_budget_ledger SET spent_raw = '123'");
  db.exec(sql);
  assert.equal(db.prepare("SELECT count(*) AS n FROM promo_budget_ledger WHERE spent_raw='123'").get().n, 6);
});
