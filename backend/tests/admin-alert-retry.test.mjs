import assert from 'node:assert/strict';
import test from 'node:test';
import { runAdminAlertSentinel } from '../src/cf-worker.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';

const start = 1800000000;
const heartbeat = 'payout_daemon_heartbeat';
const settlement = 'round_settle_due:7';

async function fixture(t, key = heartbeat) {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const db = await createMigratedSqliteD1();
  const env = { A9_NETWORK:'testnet', A9_ADMIN_ALERT_TG_ID:'offline', A9_PRESALE_OPEN:'1' };
  const messages = [];
  const broadcaster = {
    async sendAdminAlert({ text }) {
      messages.push(text);
      return { sent:true };
    },
  };
  const beat = (offset, status) => db.prepare('INSERT OR REPLACE INTO runner_heartbeats VALUES (?,?,?,?,?)')
    .bind('fixture', 'payout_daemon', 'testnet', start + offset, JSON.stringify({
      status, executeLive:true,
      inventory:{ presale:{ ok:true, gramAvailableNano:'1000000000', a9AvailableRaw:'9999999999999' } },
    })).run();
  await beat(0, key === heartbeat ? 'degraded' : 'ok');
  const inspect = async (offset, roundStatus = 1) => {
    const syncedRounds = key === settlement
      ? [{ roundId:7, round:{ status:roundStatus, stakeCloseAt:start - 50000 } }] : [];
    const result = await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds, nowSec:start + offset });
    return result.results.find(r => r.alertKey === key)?.action;
  };
  const state = () => db.prepare('SELECT status,last_sent_at,last_recovered_at FROM admin_alert_state WHERE alert_key=?')
    .bind(key).first();

  // Let the claim succeed first. Fail the write *after* the simulated transport
  // response to distinguish a lost rollback from a lost success marker.
  const outage = async (offset, sent, roundStatus = 1) => {
    const normal = broadcaster.sendAdminAlert;
    broadcaster.sendAdminAlert = async ({ text }) => {
      messages.push(text);
      db.exec(`CREATE TRIGGER outage BEFORE UPDATE ON admin_alert_state
        WHEN OLD.alert_key = '${key}' BEGIN SELECT RAISE(ABORT, 'OFFLINE_D1_WRITE'); END`);
      return { sent };
    };
    try { return await inspect(offset, roundStatus); }
    finally {
      db.exec('DROP TRIGGER IF EXISTS outage');
      broadcaster.sendAdminAlert = normal;
    }
  };
  return { beat, inspect, state, messages, outage, broadcaster };
}

for (const delivered of [false, true]) {
  const fault = delivered ? 'receipt write failure' : 'delivery and rollback failure';

  test('alert ' + fault + ' permits exactly one retry when the claim expires', async t => {
    const f = await fixture(t);
    assert.equal(await f.outage(0, delivered), delivered ? 'receipt_pending' : 'send_failed_pending');
    assert.equal((await f.state()).last_sent_at, 0);
    await f.inspect(29);
    assert.equal(f.messages.length, 1);
    const actions = await Promise.all([f.inspect(30), f.inspect(30)]);
    assert.equal(actions.filter(a => a === 'fired').length, 1);
    assert.equal((await f.state()).last_sent_at, start + 30);
    assert.equal(await f.inspect(31), 'rate_limited');
    assert.equal(f.messages.length, 2);
    assert.ok(f.messages.every(text => text.includes('降级')));
  });

  test('recovery ' + fault + ' is retried before the old alert can be cleared', async t => {
    const f = await fixture(t);
    assert.equal(await f.inspect(0), 'fired');
    await f.beat(1, 'ok');
    assert.equal(await f.outage(1, delivered), delivered ? 'receipt_pending' : 'recovery_send_failed_pending');
    assert.equal((await f.state()).last_recovered_at, 0);
    await f.inspect(30);
    assert.equal(f.messages.length, 2);
    const actions = await Promise.all([f.inspect(31), f.inspect(31)]);
    assert.equal(actions.filter(a => a === 'recovered').length, 1);
    assert.equal(await f.inspect(32), 'ok');
    assert.deepEqual(await f.state(), { status:'OK', last_sent_at:start, last_recovered_at:start + 31 });
    assert.equal(f.messages.length, 3);
    assert.ok(f.messages.slice(1).every(text => text.includes('心跳已恢复')));
  });

  test('settlement ' + fault + ' retries once before permanent per-round deduplication', async t => {
    const f = await fixture(t, settlement);
    assert.equal(await f.outage(0, delivered), delivered ? 'receipt_pending' : 'send_failed_pending');
    await f.inspect(29);
    assert.equal(f.messages.length, 1);
    const actions = await Promise.all([f.inspect(30), f.inspect(30)]);
    assert.equal(actions.filter(a => a === 'fired').length, 1);
    await f.beat(1831, 'ok');
    assert.equal(await f.inspect(1831), 'deduped');
    assert.equal(f.messages.length, 2);
    assert.ok(f.messages.every(text => text.includes('#7')));
    assert.equal(await f.outage(1832, delivered, 2), delivered ? 'receipt_pending' : 'recovery_send_failed_pending');
    await f.inspect(1861, 2);
    assert.equal(f.messages.length, 3);
    assert.equal(await f.inspect(1862, 2), 'recovered');
    await f.inspect(1863, 2);
    assert.equal(f.messages.length, 4);
    assert.ok(f.messages.slice(2).every(text => text.includes('已完成结算')));
  });
}

test('a successful rollback allows immediate retry without occupying the 30-second claim', async t => {
  const f = await fixture(t);
  const normal = f.broadcaster.sendAdminAlert;
  const unavailable = async () => { throw Error('OFFLINE_TRANSPORT'); };
  f.broadcaster.sendAdminAlert = unavailable;
  assert.equal(await f.inspect(0), 'send_failed_rolled_back');
  f.broadcaster.sendAdminAlert = normal;
  assert.equal(await f.inspect(1), 'fired');
  await f.beat(2, 'ok');
  f.broadcaster.sendAdminAlert = unavailable;
  assert.equal(await f.inspect(2), 'recovery_send_failed_rolled_back');
  f.broadcaster.sendAdminAlert = normal;
  assert.equal(await f.inspect(3), 'recovered');
  assert.equal(f.messages.length, 2);
});

test('a stale sender cannot undo a newer receipt or release the current claim', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const normal = f.broadcaster.sendAdminAlert;
  f.broadcaster.sendAdminAlert = async ({ text }) => {
    f.messages.push(text);
    entered.resolve();
    return release.promise;
  };
  const delayed = f.inspect(0);
  try {
    await Promise.race([entered.promise, delayed.then(() => assert.fail('expected initial claim'))]);
    f.broadcaster.sendAdminAlert = normal;
    await f.inspect(29);
    assert.equal(f.messages.length, 1);
    assert.equal(await f.inspect(30), 'fired');
  } finally {
    release.resolve({ sent:false });
    await delayed;
  }
  assert.deepEqual(await f.state(), { status:'FIRING', last_sent_at:start + 30, last_recovered_at:0 });
  assert.equal(await f.inspect(31), 'rate_limited');
  assert.equal(f.messages.length, 2);
});

test('an undelivered alert that clears while its rollback is pending never announces a false recovery', async t => {
  const f = await fixture(t);
  assert.equal(await f.outage(0, false), 'send_failed_pending');
  await f.beat(1, 'ok');
  await f.inspect(1);
  await f.inspect(30);
  assert.equal(f.messages.length, 1);
  await f.beat(31, 'degraded');
  assert.equal(await f.inspect(31), 'fired');
  assert.equal(f.messages.length, 2);
  assert.ok(f.messages.every(text => text.includes('降级')));
});
