import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { candidateMigrationPlan, migrateLocalCandidate } from './helpers/ops/local-candidate-migrations.mjs';
import { queueBacklog } from '../src/queue-observability.mjs';

test('0045 to 0046 preserves prepared, unsigned and settled intents after interruption and retry', async t => {
  const db = createSqliteFileD1(':memory:');
  t.after(() => db.close());
  const plan = await candidateMigrationPlan();
  db.exec('CREATE TABLE a9_local_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)');
  for (const item of plan.slice(0, 45)) {
    db.exec(item.statements.join('\n'));
    await db.prepare('INSERT INTO a9_local_migrations VALUES (?,?)').bind(item.name, item.sha256).run();
  }
  for (const [id, state, time] of [['a','PENDING',1],['b','REVIEW',1],['c','REVIEW',null],['d','VERIFIED',1]]) {
    await db.prepare(`INSERT INTO quest_card_stake_intents(intent_id,round_id,user_id,wallet_key,wallet_address,
      card_ids_json,card_count,highest_tier,total_face_raw,status,created_at,updated_at,signing_prepared_at)
      VALUES (?,1,'user','wallet','address','["card"]',1,'T1','1',?,1,10,?)`).bind(id,state,time).run();
  }
  const intents = () => db.prepare('SELECT * FROM quest_card_stake_intents ORDER BY intent_id').all();
  const original = await intents();
  const index = () => db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_stake_queue_review'").first();
  assert.equal(await queueBacklog(db, 'market_reconcile', 100), 2);
  db.exec(`CREATE TEMP TRIGGER stop_upgrade BEFORE INSERT ON a9_local_migrations
    WHEN NEW.name='0046_stake_review_queue.sql' BEGIN SELECT RAISE(ABORT,'INTERRUPT'); END`);
  await assert.rejects(migrateLocalCandidate(db), /Local migration failed: 0046/);
  assert.equal(await index(), null);
  assert.deepEqual(await intents(), original);
  db.exec('DROP TRIGGER stop_upgrade');
  const retry = await migrateLocalCandidate(db);
  assert.equal(retry.appliedNow, plan.length - 45);
  assert.deepEqual(retry.migrations.slice(45), plan.slice(45).map(item => item.name));
  assert.equal(retry.migrations[45], '0046_stake_review_queue.sql');
  assert.equal((await index()).name, 'idx_stake_queue_review');
  assert.equal((await migrateLocalCandidate(db)).appliedNow, 0);
  assert.equal(await queueBacklog(db, 'market_reconcile', 100), 2);
  assert.deepEqual(await intents(), original);
  assert.equal((await db.prepare('PRAGMA integrity_check').first()).integrity_check, 'ok');
});
