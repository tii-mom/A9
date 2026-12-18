import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAdminAlertSentinel, ADMIN_ALERT_RATE_LIMIT_SEC } from '../src/cf-worker.mjs';
import { recordRunnerHeartbeat } from '../src/payout-daemon.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';

const start = 1800000000;
const heartbeat = 'payout_daemon_heartbeat';
const backlog = 'payout_queue_age';

async function fixture() {
  const db = await createMigratedSqliteD1();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM d1_migrations').first()).n, 46);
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
  assert.equal(messages.length, 1);
  db.exec("ALTER TABLE offline_payouts RENAME TO presale_payouts; UPDATE presale_payouts SET status='CONFIRMED'");
  const original = broadcaster.sendAdminAlert;
  broadcaster.sendAdminAlert = async () => { throw Error('offline'); };
  assert.equal((await inspect(2))[backlog], 'recovery_send_failed_rolled_back');
  broadcaster.sendAdminAlert = original;
  assert.equal((await inspect(3))[backlog], 'recovered');
  assert.equal((await inspect(4))[backlog], 'ok');
  assert.equal(messages.length, 2);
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
