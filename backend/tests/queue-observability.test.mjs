import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker, { runAdminAlertSentinel } from '../src/cf-worker.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { queueBacklog } from '../src/queue-observability.mjs';

const nowSec = 1780000000;
async function sentinel() {
  const db = await createMigratedSqliteD1();
  const env = {A9_NETWORK:'testnet', A9_ADMIN_ALERT_TG_ID:'test-only'};
  const messages = [];
  const broadcaster = {sendAdminAlert:async ({text}) => { messages.push(text); return {sent:true}; }};
  const inspect = time => runAdminAlertSentinel({db, env, broadcaster, nowSec:time});
  return { db, inspect, messages };
}

test('Buyer review and exhausted retries both alert, partial recovery cannot clear the queue', async () => {
  const {db,inspect,messages} = await sentinel();
  db.exec(`INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES ('a','local','1','1','a','PAYOUT_SENT',1,2),('b','local','1','1','b','PAYOUT_SENT',1,2);
    UPDATE presale_orders SET status='COMPLETED';
    UPDATE quest_card_chest_jobs SET status=CASE order_id WHEN 'a' THEN 'NEEDS_REVIEW' ELSE 'DEAD_LETTER' END;`);
  await inspect(nowSec);
  assert.ok(messages.some(m=>m.includes('a (NEEDS_REVIEW)') && m.includes('b (DEAD_LETTER)')));
  assert.equal(await queueBacklog(db,'card_rebroadcast'),2);
  db.exec("UPDATE quest_card_chest_jobs SET status='DONE' WHERE order_id='b'");
  await inspect(nowSec+60);
  assert.equal(messages.filter(m=>m.includes('队列已全部清零')).length,0);
  db.exec("UPDATE quest_card_chest_jobs SET status='DONE'");
  await inspect(nowSec+120);
  await inspect(nowSec+180);
  assert.equal(messages.filter(m=>m.includes('队列已全部清零')).length,1);
});

test('No synthetic all-clear when a review queue is unavailable', async () => {
  const {db,inspect,messages} = await sentinel();
  db.exec('DROP TABLE quest_card_chest_jobs');
  await inspect(nowSec);
  assert.ok(messages.some(m=>m.includes('积压未知')));
  assert.ok(!messages.some(m=>m.includes('全部清零')));
});

test('A 150 second gap raises the same stale warning as readiness', async () => {
  const {db,inspect} = await sentinel();
  await db.prepare("INSERT INTO runner_heartbeats VALUES('local','payout_daemon','testnet',?,?)")
    .bind(nowSec,JSON.stringify({status:'ok',executeLive:true})).run();
  for(const [delta,action] of [[120,'ok'], [150,'fired']]) {
    const report = await inspect(nowSec+delta);
    assert.equal(report.results.find(r=>r.alertKey==='payout_daemon_heartbeat').action,action);
  }
});

test('Cleanup counts the 201 expired rows left over after its 500 row batch', async () => {
  const db = await createMigratedSqliteD1();
  db.exec(`WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM n WHERE k<701)
    INSERT INTO rate_limit_counters(bucket_key,window_start,hit_count,updated_at) SELECT 'test'||k,1,1,1 FROM n`);
  for (const expected of [201,0]) {
    const pending = [];
    await worker.scheduled(null,{DB:db,A9_NETWORK:'testnet'},{waitUntil:p=>pending.push(p)});
    await Promise.all(pending);
    const record = await db.prepare("SELECT status,backlog FROM cron_stage_runs WHERE stage='cleanup' ORDER BY id DESC LIMIT 1").first();
    assert.deepEqual(record,{status:'OK',backlog:expected});
  }
});
