import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAdminAlertSentinel } from '../src/cf-worker.mjs';
import { TelegramBroadcaster } from '../src/tg-broadcaster.mjs';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';

const start = 1800000000;
const alertKey = 'payout_daemon_heartbeat';
const accepted = () => Response.json({ ok: true, result: { message_id: 7, chat: { id: 12345 } } });

async function fixture(t) {
  const db = await createMigratedSqliteD1();
  const env = { A9_NETWORK: 'testnet', A9_ADMIN_ALERT_TG_ID: '12345', A9_PRESALE_OPEN: '1' };
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('not an offline test'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const requests = [], logs = [];
  const transport = { respond: accepted };
  const broadcaster = new TelegramBroadcaster({
    enabled: false, botToken: 'offline-only',
    logger: { error: (...args) => logs.push(args) },
    fetchImpl: async (_url, opts) => {
      requests.push(JSON.parse(opts.body));
      return transport.respond(opts.signal);
    },
  });
  const beat = (offset, status) => db.prepare(`INSERT OR REPLACE INTO runner_heartbeats
    VALUES ('offline','payout_daemon','testnet',?,?)`).bind(start + offset, JSON.stringify({
    status, executeLive: true,
    inventory: { presale: { ok: true, gramAvailableNano: '1000000000', a9AvailableRaw: '9999999999999' } },
  })).run();
  await beat(0, 'degraded');
  const inspect = async offset => {
    const report = await runAdminAlertSentinel({ db, env, broadcaster, nowSec: start + offset });
    return report.results.find(item => item.alertKey === alertKey);
  };
  const state = () => db.prepare('SELECT status,last_sent_at,last_recovered_at FROM admin_alert_state WHERE alert_key=?')
    .bind(alertKey).first();
  return { db, transport, beat, inspect, state, requests, logs };
}

test('only a positive Telegram message receipt can consume a private alert window', async t => {
  const f = await fixture(t);
  const malformed = [
    { ok: true }, { ok: true, result: {} }, { ok: 'false', result: { message_id: 8 } },
    ...[0, -2, '7', 2.5, null].map(message_id => ({ ok: true, result: { message_id } })),
    { ok: true, result: { message_id: 9 } },
    ...[null, {}, { id: '12345' }, { id: [12345] }, { id: 67890 }].map(chat =>
      ({ ok: true, result: { message_id: 9, chat } })),
  ];
  for (const body of malformed) {
    f.transport.respond = () => Response.json(body);
    assert.equal((await f.inspect(0)).action, 'send_failed_rolled_back');
    assert.deepEqual(await f.state(), { status: 'OK', last_sent_at: 0, last_recovered_at: 0 });
  }
  f.transport.respond = accepted;
  assert.equal((await f.inspect(1)).action, 'fired');
  assert.equal((await f.inspect(2)).action, 'rate_limited');
  assert.equal(f.requests.length, malformed.length + 1);
});

test('API rejection, invalid JSON and server errors retry without exposing transport details', async t => {
  const f = await fixture(t);
  for (const respond of [
    () => Response.json({ ok: false, description: 'private-detail' }),
    () => Response.json({ ok: false, description: 'private-detail' }, { status: 503 }),
    () => Response.json({ ok: false, description: 'private-detail' }, { status: 429 }),
    () => new Response('private-detail'),
    () => { throw Error('private-detail'); },
  ]) {
    f.transport.respond = respond;
    const out = await f.inspect(0);
    assert.equal(out.action, 'send_failed_rolled_back');
    assert.doesNotMatch(JSON.stringify([f.logs, out]), /private-detail|12345/);
  }
  f.transport.respond = accepted;
  assert.equal((await f.inspect(1)).action, 'fired');
});

test('independent private alerts deduplicate concurrent polls and retry an unacknowledged recovery once', async t => {
  const f = await fixture(t);
  const first = await Promise.all([f.inspect(0), f.inspect(0)]);
  assert.equal(first.filter(r => r.action === 'fired').length, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].chat_id, '12345');
  assert.match(f.requests[0].text, /降级/);
  await f.beat(10, 'ok');
  f.transport.respond = () => Response.json({ ok: true, result: false });
  assert.equal((await f.inspect(10)).action, 'recovery_send_failed_rolled_back');
  assert.deepEqual(await f.state(), { status: 'FIRING', last_sent_at: start, last_recovered_at: 0 });
  f.transport.respond = accepted;
  assert.equal((await f.inspect(11)).action, 'recovered');
  assert.equal((await f.inspect(12)).action, 'ok');
  assert.equal(f.requests.length, 3);
  assert.match(f.requests[2].text, /心跳已恢复/);
  await f.beat(13, 'degraded');
  assert.equal((await f.inspect(13)).action, 'rate_limited');
});

test('the delivery deadline covers both an unresponsive transport and a stalled response body', async t => {
  const f = await fixture(t);
  const controllers = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 8000);
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  });
  for (const stage of ['request', 'body']) {
    const entered = Promise.withResolvers();
    const stuck = Promise.withResolvers();
    const wait = () => { entered.resolve(); return stuck.promise; };
    f.transport.respond = stage === 'request' ? wait : () => ({ ok: true, status: 200, json: wait });
    const pending = f.inspect(0);
    await entered.promise;
    controllers.at(-1).abort(new DOMException('Timed out', 'TimeoutError'));
    let timer;
    try {
      const out = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve({ action: 'hung' }), 100); })]);
      assert.equal(out.action, 'send_failed_rolled_back');
    } finally {
      clearTimeout(timer);
      stuck.resolve(stage === 'request' ? accepted() : { ok: true, result: { message_id: 7 } });
      await pending;
    }
    assert.equal((await f.state()).last_sent_at, 0);
  }
  f.transport.respond = accepted;
  assert.equal((await f.inspect(1)).action, 'fired');
});

test('one failed receipt does not suppress another alert, and only the failed one is retried', async t => {
  const f = await fixture(t);
  f.db.exec(`INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,created_at,updated_at)
    VALUES('fixture','A9','local','1','42','SENT',${start - 700},${start});`);
  f.transport.respond = () => f.requests.length === 1 ? Response.json({ ok: false }, { status: 503 }) : accepted();
  assert.equal((await f.inspect(0)).action, 'send_failed_rolled_back');
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].text, /发货等待/);
  assert.equal((await f.inspect(1)).action, 'fired');
  assert.equal(f.requests.length, 3);
  assert.match(f.requests[2].text, /降级/);
});
