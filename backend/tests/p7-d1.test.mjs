import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createSqliteD1} from './helpers/test-env.mjs';
import {reviewedScripts} from '../db/init-local.mjs';
import {directScripts} from '../db/drafts/direct-scripts.mjs';
import {migrate} from '../db/p3/migrate.mjs';
import {checkStandaloneD1, VAULT_MIGRATION, REALM_MIGRATION} from '../src/v175/database.mjs';
import {checkP3} from '../src/v175/p3-readiness.mjs';
import {validateCandidateEnv} from '../src/cf-worker.mjs';
import {verifyLedger} from '../../runner/containers/mainnet-guard.mjs';
import {DATABASE_ID} from '../../runner/containers/production.mjs';

const joint = db => checkStandaloneD1(db, {jointCandidate:true});
const latest = ['MIGRATION_LATEST_MISMATCH'];
const schema = ['MIGRATION_SCHEMA_MISMATCH'];

function base(t) {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  raw.exec('PRAGMA foreign_keys=ON; CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT UNIQUE)');
  const {vault,realm} = directScripts();
  for (const {name,sql} of [...reviewedScripts(4),{name:VAULT_MIGRATION,sql:vault},{name:REALM_MIGRATION,sql:realm}]) {
    raw.exec(sql);
    raw.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(name);
  }
  return createSqliteD1([], raw);
}

test('0013 requires explicit rehearsal, the exact base, and the normal migration sequence', async t => {
  const db = base(t);
  assert.deepEqual(await checkStandaloneD1(db), []);
  assert.deepEqual(await joint(db), latest);
  db.exec("INSERT INTO d1_migrations(name) VALUES('0013_joint.sql')");
  assert.deepEqual(await joint(db), schema);
  db.exec("DELETE FROM d1_migrations WHERE name='0013_joint.sql'");
  await assert.rejects(migrate(db, {cut:2}), /constraint/i);
  assert.deepEqual(await checkStandaloneD1(db), []);
  assert.equal(await migrate(db), true);
  assert.equal(await migrate(db), false);
  const before = db.dump();
  assert.deepEqual(await checkP3(db), []);
  assert.deepEqual(await joint(db), []);
  assert.deepEqual(await checkStandaloneD1(db), ['JOINT_CANDIDATE_ONLY']);
  assert.deepEqual(await checkStandaloneD1(db, {jointCandidate:'true'}), ['JOINT_CANDIDATE_ONLY']);
  await assert.rejects(verifyLedger({DB:db,LEDGER_ID:DATABASE_ID,A9_NETWORK:'mainnet'}), /MAINNET_MIGRATIONS_REQUIRED/);
  assert.equal(db.dump(),before);
});

test('joint D1 rejects mismatched ledger, DDL, seed, scope, switches, leases and foreign data', async t => {
  const db = base(t);
  await migrate(db);
  const before = db.dump();
  const stopped = ['JOINT_WRITERS_ACTIVE'];
  for (const [sql,reason] of [
    ["INSERT INTO d1_migrations(name) VALUES('0014_unknown.sql')",latest],
    ["UPDATE d1_migrations SET id=8 WHERE id=7",latest],
    ["UPDATE d1_migrations SET id=-id WHERE id IN (5,6); UPDATE d1_migrations SET id=11+id WHERE id<0",latest],
    ["UPDATE d1_migrations SET name='0013_future.sql' WHERE id=7",latest],
    ["DELETE FROM d1_migrations WHERE id=3",latest],
    ["DELETE FROM d1_migrations WHERE id=7",latest],
    ["ALTER TABLE d1_migrations ADD COLUMN shadow TEXT",schema],
    ["CREATE TABLE _cf_KV(user_data TEXT)",schema],
    ["CREATE TABLE _cf_METADATA(k INT, v TEXT)",schema],
    ["DROP TRIGGER p3_scope_lock",schema],
    ["ALTER TABLE p3_supply ADD COLUMN extra INTEGER",schema],
    ["DELETE FROM promo_budget_ledger WHERE bucket_key='warmup'",['BASELINE_SEED_MISSING']],
    ["DELETE FROM p3_supply WHERE tier='T1'",['P3_SEED_OR_LEDGER']],
    ["INSERT INTO p3_supply VALUES('T4',10,0)",['P3_SEED_OR_LEDGER']],
    ["DELETE FROM p3_scope",['P3_SEED_OR_LEDGER','JOINT_WRITERS_ACTIVE']],
    ["DELETE FROM p0_market",['P3_SEED_OR_LEDGER','JOINT_WRITERS_ACTIVE']],
    ["DELETE FROM p0_season",['P3_SEED_OR_LEDGER','JOINT_WRITERS_ACTIVE']],
    ["UPDATE p0_season SET accepting=1",stopped],
    ["UPDATE p0_market SET active=1",stopped],
    ["UPDATE p3_scope SET domain='offline',room=7,enabled=1",stopped],
    ["INSERT INTO runner_leases VALUES('test','offline',unixepoch()+60,1,1)",stopped],
    ["INSERT INTO cron_stage_leases VALUES('test','offline',1,unixepoch()+60,1)",stopped],
    ["INSERT INTO runner_heartbeats VALUES('test','offline','mainnet',1,NULL)",['JOINT_NETWORK_MISMATCH']],
  ]) {
    db.exec('SAVEPOINT drift;'+sql);
    try { assert.deepEqual(await joint(db), reason, sql); }
    finally { db.exec('ROLLBACK TO drift; RELEASE drift'); }
  }
  assert.deepEqual(await joint(db), []);
  assert.equal(db.dump(),before);
});

test('rehearsal is restricted to a closed, read-only, local Worker', () => {
  const env = {
    DB:{}, A9_D1_JOINT_REHEARSAL:'1', A9_ENVIRONMENT:'local', A9_NETWORK:'testnet',
    A9_PROTOCOL_VERSION:'v17.5', A9_LAUNCH_STAGE:'closed', A9_PUBLIC_READ_ONLY:'1', A9_LIVE_FUNDS_ENABLED:'0',
    A9_PUBLIC_ORIGIN:'https://local.invalid', A9_ALLOWED_ORIGINS:'https://local.invalid',
    A9_TON_PROOF_DOMAINS:'local.invalid', A9_JETTON_MASTER_ADDRESS:'0:'+'ab'.repeat(32),
    A9_PRESALE_HOT_WALLET_ADDRESS:'0:'+'bc'.repeat(32), A9_ROUND_CONTROLLER_ADDRESS:'0:'+'ac'.repeat(32)
  };
  assert.equal(validateCandidateEnv(env).ok,true);
  for (const changes of [
    {A9_ENVIRONMENT:'production',A9_NETWORK:'mainnet'},
    {A9_ENVIRONMENT:'candidate'}, {A9_ENVIRONMENT:undefined},
    {A9_PROTOCOL_VERSION:'v17'}, {A9_LAUNCH_STAGE:'pilot'}, {A9_LIVE_FUNDS_ENABLED:'1'},
    {A9_PUBLIC_READ_ONLY:'0'}, {A9_PRESALE_OPEN:'1'}, {A9_CARD_MARKET_ENABLED:'1'},
  ]) assert.equal(validateCandidateEnv({...env,...changes}).ok,false,JSON.stringify(changes));
});
