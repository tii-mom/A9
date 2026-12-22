import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewedScripts } from '../db/init-local.mjs';
import { checkStandaloneD1, RELEASE_HASHES } from '../src/v175/database.mjs';
import { verifyLedger } from '../../runner/containers/mainnet-guard.mjs';
import { DATABASE_ID } from '../../runner/containers/production.mjs';
import { RELEASE_MIGRATIONS } from '../../operations/lib/production-env.mjs';
import { createHash } from 'node:crypto';

const scripts = reviewedScripts(5);
function apply(db, script) {
  db.exec('BEGIN IMMEDIATE');
  db.exec(script.sql);
  db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').run(script.name);
  db.exec('COMMIT');
}
function create(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT)');
  for (const script of scripts.slice(0,4)) apply(db,script);
  return db;
}
const d1 = db => ({prepare(sql) {
  const stmt = db.prepare(sql);
  return {all:()=>({results:stmt.all()}), first:()=>stmt.get(), bind:(...args)=>({first:()=>stmt.get(...args)})};
}});
async function checkBoth(db, expected) {
  const DB = d1(db);
  assert.equal((await checkStandaloneD1(DB)).length === 0,expected);
  const runner = verifyLedger({DB,A9_NETWORK:'mainnet',LEDGER_ID:DATABASE_ID});
  if (expected) await runner;
  else await assert.rejects(runner,/MAINNET_MIGRATIONS_REQUIRED/);
}

test('reviewed 0001..4 and draft 0005 match pinned bytes and local 0050',()=>{
  assert.deepEqual(RELEASE_MIGRATIONS.map(m=>[m.name,m.sha256]),scripts.slice(0,4).map((s,i)=>[s.name,RELEASE_HASHES[i]]));
  assert.equal(scripts[4].sql,readFileSync(new URL('../migrations/0050_v175_round_oracle.sql',import.meta.url),'utf8'));
  for (const [i,{sql}] of scripts.entries()) {
    const digest = s=>createHash('sha256').update(s).digest('hex');
    assert.equal(digest(sql),RELEASE_HASHES[i]);
    assert.notEqual(digest(sql+'\n-- drift'),RELEASE_HASHES[i]);
  }
});

test('A/4 B/4 → backup → B/5 C/5 → restored B/4, A/5 and C/4 incompatible', async t=>{
  const dir = mkdtempSync(join(tmpdir(),'transition-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db = create(t);
  const path = join(dir,'before.sqlite');
  const verify = async (db,version)=>{
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    const names = db.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map(r=>r.name);
    // Simulate old Runner A and future strict C. B exercises both real guards.
    const exact = n => names.length===n && names.every((name,i)=>name===scripts[i].name);
    assert.equal(exact(4),version===4);
    assert.equal(exact(5),version===5);
    await checkBoth(db,true);
  };
  await verify(db,4);
  await backup(db,path);
  apply(db,scripts[4]);
  await verify(db,5);
  const restored = new DatabaseSync(path,{readOnly:true});
  try { await verify(restored,4); } finally { restored.close(); }
});

test('B rejects partial, swapped, duplicate, extra, missing, drifted or untracked schema on both paths', async t=>{
  const db = create(t);
  const rejects = async sql=>{
    db.exec('SAVEPOINT bad');
    db.exec(sql);
    await checkBoth(db,false);
    db.exec('ROLLBACK TO bad; RELEASE bad');
  };
  for (const n of [0,1,2,3]) await rejects('DELETE FROM d1_migrations WHERE id>'+n);
  await rejects(scripts[4].sql);
  await rejects("INSERT INTO d1_migrations(name) VALUES ('"+scripts[4].name+"')");
  await rejects('DROP TABLE runner_heartbeats');
  await rejects('DELETE FROM quest_card_promo_quotas');
  await rejects("ALTER TABLE d1_migrations RENAME TO hidden; CREATE VIEW d1_migrations AS SELECT * FROM hidden");
  apply(db,scripts[4]);
  await rejects("INSERT INTO d1_migrations(name) VALUES ('0006_unreviewed.sql')");
  await rejects('UPDATE d1_migrations SET id=9 WHERE id=5');
  await rejects("UPDATE d1_migrations SET name=(SELECT name FROM d1_migrations WHERE id=1) WHERE id=2");
  await rejects('UPDATE d1_migrations SET id=-id WHERE id IN (2,3); UPDATE d1_migrations SET id=5+id WHERE id<0');
  await rejects('DROP TABLE v175_round_price_samples');
  await rejects('DROP TABLE v175_round_settlement_evidence; CREATE TABLE v175_round_settlement_evidence(id TEXT)');
  await rejects('DROP TABLE v175_round_price_samples; '+scripts[4].sql.replace('round_id > 0','round_id >= 0'));
});

test('loaders stripping SQL line comments still yield the reviewed catalog', async t=>{
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT)');
  for (const [i,script] of scripts.entries()) {
    apply(db,{...script,sql:script.sql.replace(/--[^\n]*/g,'')});
    if (i >= 3) await checkBoth(db,true);
  }
});

test('workerd metadata must have the reviewed DDL, other _cf_ objects are rejected',async t=>{
  const db=create(t);
  db.exec('CREATE TABLE _cf_METADATA ( key INTEGER PRIMARY KEY, value BLOB )');
  await checkBoth(db,true);
  apply(db,scripts[4]);
  await checkBoth(db,true);
  db.exec('ALTER TABLE _cf_METADATA ADD COLUMN unexpected TEXT');
  await checkBoth(db,false);
  db.exec('DROP TABLE _cf_METADATA; CREATE TABLE _cf_other (key TEXT)');
  await checkBoth(db,false);
});
