import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAdminAlertSentinel, readPayoutHealth, ADMIN_ALERT_RATE_LIMIT_SEC } from '../src/cf-worker.mjs';
import { recordRunnerHeartbeat } from '../src/payout-daemon.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { migrationFiles } from '../db/build-baseline.mjs';

const start = 1800000000;
const heartbeat = 'payout_daemon_heartbeat';
const backlog = 'payout_queue_age';

async function fixture() {
  const db = await createMigratedSqliteD1();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM d1_migrations').first()).n, migrationFiles().length);
  const env = { A9_NETWORK: 'testnet', A9_ADMIN_ALERT_TG_ID: 'offline', A9_PRESALE_OPEN: '1' };
  const messages = [];
  const broadcaster = { async sendAdminAlert({ text }) { messages.push(text); return { sent: true }; } };
  const beat = (offset, status = 'ok', runnerId = 'a', extra = {}, network = 'testnet') =>
    recordRunnerHeartbeat(db, { runnerId, network, nowSec: start + offset, meta: {
      status, executeLive: true, lastError: 'do-not-expose',
      inventory: { presale: { ok: true, gramAvailableNano: '1000000000', a9AvailableRaw: '9999999999999' } },
      queue: { oldestOpenPayoutAgeSec: 0, oldestPendingConfirmAgeSec: 0 }, ...extra,
    } });
  const inspect = async offset => {
    const report = await runAdminAlertSentinel({ db, env, broadcaster, nowSec: start + offset });
    return Object.fromEntries(report.results.map(row => [row.alertKey, row.action]));
  };
  return { db, env, messages, broadcaster, beat, inspect };
}

test('signer outage alerts once with a safe reason and a fresh healthy heartbeat recovers it', async () => {
  const { beat, inspect, messages } = await fixture();
  await beat(0, 'degraded', 'a', { signerReady: false, lastPreflightError: 'do-not-expose' });
  assert.equal((await inspect(0))[heartbeat], 'fired');
  assert.match(messages[0], /签名器自检失败/);
  assert.equal((await inspect(1))[heartbeat], 'rate_limited');
  await beat(2, 'ok', 'a', { signerReady: true });
  assert.equal((await inspect(2))[heartbeat], 'recovered');
  assert.doesNotMatch(messages.join(' '), /do-not-expose/);
});

test('a fresh degraded live tick alerts, a stale tick cannot recover it and only the next healthy tick clears it', async () => {
  const { beat, inspect, messages } = await fixture();
  await beat(0, 'degraded');
  assert.equal((await inspect(0))[heartbeat], 'fired');
  assert.match(messages[0], /降级/);
  await beat(-2);
  await beat(0);
  assert.equal((await inspect(1))[heartbeat], 'rate_limited');
  assert.equal((await inspect(121))[heartbeat], 'rate_limited');
  await beat(122);
  assert.equal((await inspect(122))[heartbeat], 'recovered');
  assert.equal((await inspect(123))[heartbeat], 'ok');
  assert.equal(messages.filter(text => text.includes('payout-daemon')).length, 2);
  assert.equal(messages.filter(text => text.includes('库存未知')).length, 1);
  assert.equal(messages.filter(text => text.includes('库存探测已恢复')).length, 1);
  assert.doesNotMatch(messages.join(' '), /do-not-expose/);
});

test('competing heartbeats prefer live results, with degraded winning a tie in either order', async () => {
  for (const order of [['ok', 'degraded'], ['degraded', 'ok']]) {
    const { beat, inspect, messages } = await fixture();
    for (const status of order) await beat(0, status, status);
    await beat(1, 'ok', 'dry', { executeLive: false });
    await beat(2, 'ok', 'outside', {}, 'mainnet');
    assert.equal((await inspect(2))[heartbeat], 'fired');
    assert.match(messages[0], /降级/);
    await beat(3, 'ok', 'another');
    assert.equal((await inspect(3))[heartbeat], 'recovered');
  }
});

test('a dry run or missing network cannot attest to a working fulfillment runner', async () => {
  const { beat, inspect } = await fixture();
  await beat(0, 'ok', 'dry', { executeLive: false });
  await beat(1, 'ok', 'unscoped', {}, '');
  assert.equal((await inspect(1))[heartbeat], 'fired');
  await beat(2);
  assert.equal((await inspect(2))[heartbeat], 'recovered');
});

test('check both live D1 queues independently of old green metrics, deduplicate concurrent runs and recover only once', async () => {
  const { db, beat, inspect, messages } = await fixture();
  db.exec(`INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES('order-private','synthetic','1','1','fixture','PAYMENT_CONFIRMED',${start - 600},${start - 600});
    INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,created_at,updated_at)
    VALUES('payout-private','A9','synthetic','1','42','SENT',${start - 600},${start - 600});`);
  await beat(0);
  assert.equal((await inspect(0))[backlog], 'ok');
  const pair = await Promise.all([inspect(1), inspect(1)]);
  assert.equal(pair.filter(out => out[backlog] === 'fired').length, 1);
  db.exec("UPDATE presale_payouts SET status='CONFIRMED'");
  assert.equal((await inspect(10))[backlog], 'rate_limited');
  await beat(ADMIN_ALERT_RATE_LIMIT_SEC + 1);
  assert.equal((await inspect(ADMIN_ALERT_RATE_LIMIT_SEC + 1))[backlog], 'fired');
  db.exec("UPDATE presale_orders SET status='PAYOUT_PENDING'");
  assert.equal((await inspect(ADMIN_ALERT_RATE_LIMIT_SEC + 2))[backlog], 'recovered');
  assert.equal((await inspect(ADMIN_ALERT_RATE_LIMIT_SEC + 3))[backlog], 'ok');
  assert.equal(messages.length, 3);
  assert.doesNotMatch(messages.join(' '), /private|synthetic/);
});

test('failed queue reads never report recovery, and a thrown notification retries on the next poll', async () => {
  const { db, beat, inspect, messages, broadcaster } = await fixture();
  await beat(0);
  db.exec('DROP TABLE presale_payouts');
  const original = broadcaster.sendAdminAlert;
  broadcaster.sendAdminAlert = async () => { throw Error('offline'); };
  assert.equal((await inspect(0))[backlog], 'send_failed_rolled_back');
  broadcaster.sendAdminAlert = original;
  assert.equal((await inspect(1))[backlog], 'fired');
  assert.match(messages[0], /积压未知/);
  assert.equal((await inspect(2))[backlog], 'rate_limited');
});

test('unavailable queue data never clears an existing delay, and a failed recovery is retried', async () => {
  const { db, env, beat, inspect, broadcaster, messages } = await fixture();
  env.A9_UPTIME_MAX_QUEUE_AGE_SEC = '30';
  db.exec(`INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,created_at,updated_at)
    VALUES('delayed','REFUND','local','1','41','RETRY',${start - 31},${start});`);
  await beat(0);
  assert.equal((await inspect(0))[backlog], 'fired');
  db.exec('ALTER TABLE presale_payouts RENAME TO offline_payouts');
  assert.equal((await inspect(1))[backlog], 'rate_limited');
  assert.equal(messages.length, 2);
  assert.equal(messages.filter(m => m.includes('PAYOUT_RETRY')).length, 1);
  db.exec("ALTER TABLE offline_payouts RENAME TO presale_payouts; UPDATE presale_payouts SET status='CONFIRMED'");
  const original = broadcaster.sendAdminAlert;
  broadcaster.sendAdminAlert = async () => { throw Error('offline'); };
  assert.equal((await inspect(2))[backlog], 'recovery_send_failed_rolled_back');
  broadcaster.sendAdminAlert = original;
  assert.equal((await inspect(3))[backlog], 'recovered');
  assert.equal((await inspect(4))[backlog], 'ok');
  assert.equal(messages.length, 4);
  assert.equal(messages.filter(m => m.includes('出账异常已解除')).length, 1);
});

test('an uncertain payout alerts immediately even with fresh heartbeat and no age alarm, clears only on reliable recovery', async () => {
  const { db, env, beat, inspect, messages } = await fixture();
  const alarm = 'payout_delivery_failure';
  env.A9_UPTIME_MAX_QUEUE_AGE_SEC = '0';
  await beat(0);
  db.exec(`INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,created_at,updated_at)
    VALUES('private-id','A9','private-address','1','42','PENDING',${start},${start})`);
  assert.deepEqual(await readPayoutHealth(db), {degraded:false,pending:1,failed:0,ambiguous:0,reason:null});
  assert.equal((await inspect(0))[alarm], 'ok');
  db.exec("UPDATE presale_payouts SET status='RETRY', ambiguous=1,last_error='BROADCAST_UNKNOWN'");
  assert.deepEqual(await readPayoutHealth(db), {degraded:true,pending:1,failed:1,ambiguous:1,reason:'BROADCAST_UNKNOWN'});
  const pair = await Promise.all([inspect(1), inspect(1)]);
  assert.equal(pair.filter(r => r[alarm] === 'fired').length, 1);
  assert.match(messages[0], /BROADCAST_UNKNOWN/);
  db.exec('ALTER TABLE presale_payouts RENAME TO unavailable');
  assert.equal((await readPayoutHealth(db)).reason, 'PAYOUT_DATA_UNAVAILABLE');
  assert.equal((await inspect(2))[alarm], 'rate_limited');
  db.exec("ALTER TABLE unavailable RENAME TO presale_payouts; UPDATE presale_payouts SET status='NEEDS_REVIEW', ambiguous=0,last_error='private'");
  assert.equal((await readPayoutHealth(db)).reason, 'PAYOUT_NEEDS_REVIEW');
  assert.equal((await inspect(3))[alarm], 'rate_limited');
  db.exec("UPDATE presale_payouts SET status='CONFIRMED',last_error=NULL");
  assert.equal((await inspect(4))[alarm], 'recovered');
  assert.equal((await inspect(5))[alarm], 'ok');
  // Dropping the table can independently fire and recover the ledger availability alarm.
  assert.equal(messages.filter(m => m.includes('BROADCAST_UNKNOWN')).length, 1);
  assert.equal(messages.filter(m => m.includes('出账异常已解除')).length, 1);
  assert.doesNotMatch(messages.join(' '), /private/);
});

test('future and stale timestamps cannot produce a recovery or clear an inventory alert', async () => {
  const { beat, inspect, messages } = await fixture();
  await beat(100);
  const future = await inspect(0);
  assert.equal(future[heartbeat], 'fired');
  assert.equal(future.presale_hot_wallet_unknown, 'fired');
  const stale = await inspect(221);
  assert.equal(stale[heartbeat], 'rate_limited');
  assert.equal(stale.presale_hot_wallet_unknown, 'rate_limited');
  assert.equal(messages.length, 2);
  await beat(222);
  const recovered = await inspect(222);
  assert.equal(recovered[heartbeat], 'recovered');
  assert.equal(recovered.presale_hot_wallet_unknown, 'recovered');
});

test('gas-only 0.30 threshold uses gross GRAM and refund alert fires on first observation then recovers', async()=>{
  const {env,db,beat,inspect,messages,broadcaster}=await fixture();
  Object.assign(env,{DB:db,A9_NETWORK:'mainnet',A9_ENVIRONMENT:'production',A9_GRAM_RESERVE_MODE:'gas-only',
    A9_HOT_WALLET_ALERT_GRAM_NANO:'300000000',A9_TEAM_WALLET_ADDRESS:'reviewed-sales'});
  const tick=(offset,gram,short=false)=>beat(offset,short?'degraded':'ok','a9-v175-prod-runner',{
    inventory:{presale:{ok:!short,gramNano:gram,gramAvailableNano:'0',a9AvailableRaw:offset<2?'100':'99999999999999999',
      refundReserveStatus:short?'SHORTFALL':'OK',refundReserveOk:!short,refundReserveShortfallNano:short?'100':'0',
      reserve:{pendingRefundCount:short?1:0}}}},'mainnet');
  await tick(0,'300000000');
  const initial=await inspect(0);
  assert.equal(initial.presale_hot_wallet_inventory,'fired');
  assert.equal(initial.presale_hot_wallet_gram,'ok');
  await tick(1,'299999999');
  const low=await inspect(1);
  assert.equal(low.presale_hot_wallet_inventory,'rate_limited');
  assert.equal(low.presale_hot_wallet_gram,'fired');
  assert.ok(messages.some(x=>x.includes('reviewed-sales') && x.includes('A9:TOPUP:YYYYMMDD:NNN')));
  await tick(2,'1000000000',true);
  const {checkPendingRefundFunding}=await import('../src/cf-worker.mjs');
  assert.equal((await checkPendingRefundFunding(env,start+2,broadcaster)).action,'fired');
  assert.equal((await inspect(2)).refund_funding_required,'rate_limited');
  assert.equal(messages.filter(x=>x.includes('人工原路退回')).length,1);
  await tick(3,'2000000000');
  assert.equal((await inspect(3)).refund_funding_required,'recovered');
});

test('private refund check uses the committed mainnet heartbeat and verifies a mocked Telegram receipt', async t=>{
  const {checkPendingRefundFunding}=await import('../src/cf-worker.mjs');
  const {env, db, beat}=await fixture();
  let sends=0;
  const sent=[];
  t.mock.method(globalThis,'fetch',async (_input,init)=>{
    sends++;
    sent.push(JSON.parse(init.body).text);
    return Response.json({ok:true,result:{message_id:1,chat:{id:123}}});
  });
  await checkPendingRefundFunding({},start);
  Object.assign(env,{DB:db,A9_NETWORK:'mainnet',A9_ENVIRONMENT:'production',A9_GRAM_RESERVE_MODE:'gas-only',
    A9_ADMIN_ALERT_TG_ID:'123',A9_BOT_TOKEN:'fixture',A9_TEAM_WALLET_ADDRESS:'reviewed-sales'});
  await checkPendingRefundFunding(env,start);
  assert.equal(sends,0);
  await beat(1,'degraded','a9-v175-prod-runner',{inventory:{presale:{ok:false,refundReserveOk:false,
    refundReserveStatus:'SHORTFALL',refundReserveShortfallNano:'123456',reserve:{pendingRefundCount:1}}}},'mainnet');
  assert.equal((await checkPendingRefundFunding(env,start+1)).action,'fired');
  assert.equal((await checkPendingRefundFunding(env,start+2)).action,'rate_limited');
  assert.equal(sends,1);
  assert.match(sent[0],/123456.*reviewed-sales.*A9:TOPUP:YYYYMMDD:NNN/);
  assert.doesNotMatch(sent[0],/do-not-expose/);
});
