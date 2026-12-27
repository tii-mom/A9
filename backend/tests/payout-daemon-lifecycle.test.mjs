// Offline lifecycle checks for the regular, unscoped payout daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  createPayoutDaemon, evaluateDaemonReadiness, recordRunnerHeartbeat, validateDaemonConfig,
} from '../src/payout-daemon.mjs';
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from '../src/readiness.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';

const now = 1700000000;
const env = {
  A9_NETWORK: 'testnet', A9_SQLITE_PATH: ':memory:', A9_RUNNER_ID: 'offline-lifecycle',
  TONCENTER_API_BASE: 'https://offline.invalid/api/v2',
  A9_PRESALE_HOT_WALLET_ADDRESS: '0:' + '1'.repeat(64),
  A9_JETTON_MASTER_ADDRESS: '0:' + '2'.repeat(64),
};

test('daemon accepts the Worker C protocol and keeps v17 defaults', () => {
  for (const value of [undefined, '', ' V17 ']) {
    assert.equal(validateDaemonConfig({ ...env, A9_PROTOCOL_VERSION: value }).protocolVersion, 'v17');
  }
  for (const value of ['v17.4', 'v17.4-c', ' V17.4-C ']) {
    const cfg = validateDaemonConfig({ ...env, A9_PROTOCOL_VERSION: value });
    assert.equal(cfg.protocolVersion, 'v17.4-c');
    assert.equal(cfg.executeLive, false);
  }
  for (const value of ['v16', '17.4', 'v17.4-b', 'v17.4-c-extra']) {
    assert.throws(() => validateDaemonConfig({ ...env, A9_PROTOCOL_VERSION: value }), /Unsupported A9_PROTOCOL_VERSION/);
  }
});

test('C protocol still requires explicit execution and separate mainnet confirmation', () => {
  const config = { ...env, A9_PROTOCOL_VERSION: 'v17.4-c', OPS_EXECUTE: '1', A9_PRESALE_HOT_WALLET_NAME: 'test-shop' };
  const execute = { executeFlag: true };
  assert.throws(() => validateDaemonConfig(config, execute), /OPS_CONFIRM=YES/);
  const confirmed = { ...config, OPS_CONFIRM: 'YES' };
  assert.equal(validateDaemonConfig(confirmed).executeLive, false);
  assert.equal(validateDaemonConfig(confirmed, execute).executeLive, true);
  assert.throws(() => validateDaemonConfig({ ...confirmed, A9_NETWORK: 'mainnet' }, execute), /OPS_CONFIRM_MAINNET/);
});

function fixture(t, inventory = false) {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const db = createSqliteD1(MIGRATIONS);
  const daemon = createPayoutDaemon({
    env: { ...env, A9_CHECK_HOT_WALLET_INVENTORY: inventory ? '1' : '0' },
    db, logger: { error() {} },
    tonCenter: {
      fetchInboundTransfersSince: async () => ({ transfers: [], scanComplete: true, reachedCursor: true }),
      fetchAccountBalanceNano: async () => 2000000000n,
      fetchHotWalletInventoryState: async () => ({
        jettonWallet: '0:' + '4'.repeat(64), walletLt: '100', a9BalanceRaw: '9000000000000',
      }),
    },
  });
  const prepare = db.prepare;
  const hooks = {};
  db.prepare = sql => {
    const stmt = prepare(sql);
    if (/INSERT INTO runner_heartbeats/i.test(sql) && hooks.write) {
      const run = stmt.run;
      stmt.run = async () => { await hooks.write(); return run(); };
    }
    if (/SELECT meta_json FROM runner_heartbeats/i.test(sql) && hooks.read) stmt.first = hooks.read;
    return stmt;
  };
  return {
    db, daemon, hooks,
    ready: at => evaluateDaemonReadiness(daemon.state, daemon.config, at).ready,
    beat: () => db.prepare('SELECT last_seen_at, meta_json FROM runner_heartbeats').first(),
  };
}

for (const value of ['NaN', 'Infinity', String(2 ** 31)]) {
  test('reject unsafe Node timer interval ' + value, () => {
    assert.throws(() => validateDaemonConfig({ ...env, A9_DAEMON_INTERVAL_MS: value }), /A9_DAEMON_INTERVAL_MS/);
  });
}

async function holdHeartbeat(f, at, checkAt = at) {
  const lastCompleted = f.daemon.state.lastTickAt;
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  f.hooks.write = () => { entered.resolve(); return pending.promise; };
  const tick = f.daemon.runOnce(at);
  try {
    await Promise.race([entered.promise, tick.then(() => assert.fail('heartbeat not reached'))]);
    assert.equal(f.ready(checkAt), false);
    assert.equal(f.daemon.state.lastTickAt, lastCompleted);
    assert.equal((await f.daemon.runOnce(checkAt + 1)).skipped, true);
    assert.equal(f.ready(checkAt + 1), false);
  } finally {
    pending.resolve();
    await tick;
  }
  assert.equal((await f.beat()).last_seen_at, at);
  assert.equal(f.ready(checkAt + 1), true);
}

test('first tick stays unready until its heartbeat commits, even on reentry', async t => {
  const f = fixture(t);
  assert.equal(f.ready(now), false);
  await holdHeartbeat(f, now);
});

test('a failed write immediately revokes readiness until the next heartbeat commits', async t => {
  const f = fixture(t);
  await f.daemon.runOnce(now);
  assert.equal(f.ready(now), true);
  f.hooks.write = async () => { throw Error('OFFLINE_HEARTBEAT_WRITE'); };
  await assert.rejects(f.daemon.runOnce(now + 10), /OFFLINE_HEARTBEAT_WRITE/);
  assert.equal(f.ready(now + 10), false);
  assert.equal(f.daemon.state.lastTickAt, now);
  assert.equal((await f.beat()).last_seen_at, now);
  await holdHeartbeat(f, now + 20);
});

test('inventory read exception invalidates a recent success and the next tick recovers', async t => {
  const f = fixture(t, true);
  await f.daemon.runOnce(now);
  assert.equal(f.ready(now), true);
  f.hooks.read = async () => { throw Error('OFFLINE_HEARTBEAT_READ'); };
  await assert.rejects(f.daemon.runOnce(now + 10), /OFFLINE_HEARTBEAT_READ/);
  assert.equal(f.ready(now + 10), false);
  assert.equal(f.daemon.state.lastTickAt, now);
  delete f.hooks.read;
  await f.daemon.runOnce(now + 20);
  assert.equal(f.ready(now + 20), true);
});

test('an absent heartbeat table cannot pass even with inventory disabled', async t => {
  const f = fixture(t);
  f.db.exec('DROP TABLE runner_heartbeats');
  await assert.rejects(f.daemon.runOnce(now), /runner_heartbeats|HEARTBEAT/i);
  assert.equal(f.ready(now), false);
});

test('a stuck refresh must not extend the age of the last completed tick', async t => {
  const f = fixture(t);
  await f.daemon.runOnce(now);
  assert.equal(f.ready(now), true);
  await holdHeartbeat(f, now + 10, now + resolveRunnerHeartbeatMaxAgeSec(env) + 1);
});

test('a clock rollback cannot turn a future heartbeat into a fresh one', async t => {
  const f = fixture(t);
  await f.daemon.runOnce(now);
  assert.equal(f.ready(now), true);
  assert.equal(f.ready(now - 1), false);
  await f.daemon.runOnce(now + 1);
  assert.equal(f.ready(now + 1), true);
});

for (const offset of [0, -1]) {
  test('a rejected ' + (offset ? 'older' : 'same-second') + ' heartbeat cannot override a failed peer', async t => {
    const f = fixture(t);
    await f.daemon.runOnce(now);
    const snapshot = f.daemon.state.lastSummary;
    await recordRunnerHeartbeat(f.db, {
      runnerId: env.A9_RUNNER_ID, network: env.A9_NETWORK, nowSec: now + 10,
      meta: { status: 'degraded', executeLive: false },
    });
    const failed = await f.beat();
    assert.equal(JSON.parse(failed.meta_json).status, 'degraded');
    const rejected = await f.daemon.runOnce(now + 10 + offset);
    assert.ok(rejected.errors.includes('RUNNER_HEARTBEAT_NOT_APPLIED'));
    assert.equal(f.daemon.state.lastError, 'RUNNER_HEARTBEAT_NOT_APPLIED');
    assert.equal(f.ready(now + 10), false);
    assert.deepEqual(await f.beat(), failed);
    assert.equal(f.daemon.state.ticks, 1);
    assert.equal(f.daemon.state.lastTickAt, now);
    assert.equal(f.daemon.state.lastSummary, snapshot);
    await f.daemon.runOnce(now + 11);
    assert.equal(f.ready(now + 11), true);
    assert.equal(f.daemon.state.lastError, null);
    assert.equal(JSON.parse((await f.beat()).meta_json).status, 'ok');
  });
}

test('a skipped presale round leaves the committed tick untouched until a full refresh', async t => {
  const f = fixture(t);
  await f.daemon.runOnce(now);
  const first = await f.beat();
  const snapshot = f.daemon.state.lastSummary;
  const runner = t.mock.method(f.daemon.presaleRunner, 'tick', async () => ({ skipped: true, errors: [] }));
  await f.daemon.runOnce(now + 10);
  assert.equal(f.ready(now + 10), false);
  assert.equal(f.daemon.state.lastTickAt, now);
  assert.equal(f.daemon.state.ticks, 1);
  assert.equal(f.daemon.state.lastSummary, snapshot);
  assert.deepEqual(await f.beat(), first);
  runner.mock.restore();
  await f.daemon.runOnce(now + 20);
  assert.equal(f.ready(now + 20), true);
  assert.equal(f.daemon.state.ticks, 2);
  assert.equal((await f.beat()).last_seen_at, now + 20);
});

// Run the actual CLI entry point with process-local time, storage, HTTP and indexer
// doubles. This subprocess has only the synthetic variables passed below.
async function runCliScenario() {
  const { default: assert } = await import('node:assert/strict');
  const { default: http } = await import('node:http');
  const { DatabaseSync } = await import('node:sqlite');
  const { fileURLToPath } = await import('node:url');
  const entry = new URL(process.argv[1]);
  const { freshSchema } = await import(new URL('../db/build-fresh.mjs', entry));
  const schema = freshSchema();
  process.argv[1] = fileURLToPath(entry);
  let clock = 1700000000000;
  Date.now = () => clock;
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  let round = 1;
  const attempts = [];
  globalThis.fetch = async url => {
    assert.equal(new URL(url).origin, 'https://offline.invalid');
    const path = new URL(url).pathname;
    if (path === '/api/v2/getMasterchainInfo') return Response.json({ok:true,result:{
      init:{workchain:-1,root_hash:'gj+B8wb/AmlPk1z1AhVI484rhrUpgSr2oSFIh56VoSg='},last:{workchain:-1,seqno:10}}});
    if (path === '/api/v3/masterchainInfo') return Response.json({last:{workchain:-1,seqno:10,global_id:-3}});
    assert.equal(path, '/api/v3/transactions');
    attempts.push(round);
    if (round === 1) { started.resolve(); await held.promise; }
    if (round === 2) throw Error('OFFLINE_SCAN');
    return { ok: true, json: async () => ({ transactions: [] }) };
  };
  const prepare = DatabaseSync.prototype.prepare;
  let initialized = false;
  DatabaseSync.prototype.prepare = function (sql) {
    if (!initialized) {
      this.exec(schema);
      initialized = true;
    }
    if (round === 4 && /INSERT INTO runner_heartbeats/i.test(sql)) throw Error('OFFLINE_HEARTBEAT');
    return prepare.call(this, sql);
  };

  let handler;
  http.createServer = fn => ({
    listen(port, host) {
      assert.equal(host, '127.0.0.1');
      assert.equal(port, 12345);
      handler = fn;
    },
  });
  function expectHealth(ready) {
    for (const url of ['/livez', '/readyz', '/health']) {
      const ok = url === '/livez' || ready;
      let status, body;
      handler({ url }, {
        writeHead(code) { status = code; },
        end(data) { body = JSON.parse(data); },
      });
      assert.equal(status, ok ? 200 : 503, url);
      assert.equal(body.alive, true);
      assert.equal(body.ok, ok);
      if (url !== '/livez') assert.equal(body.ready, ready);
    }
  }
  const timers = [];
  globalThis.setTimeout = (fn, delay) => {
    // Indexer request throttling and bounded retries elapse on our clock.
    if (delay < 4567) {
      clock += delay;
      return queueMicrotask(fn);
    }
    timers.push({ fn, delay });
  };
  const cli = import(entry);
  await started.promise;
  expectHealth(false);
  assert.equal(timers.length, 0);
  held.resolve();
  await cli;
  expectHealth(true);
  for (const ready of [false, true, false, true]) {
    assert.equal(timers.length, 1);
    const { fn, delay } = timers.shift();
    assert.equal(delay, 4567);
    clock += delay;
    round++;
    await fn();
    expectHealth(ready);
  }
  assert.deepEqual(attempts, [1, 2, 2, 2, 2, 3, 4, 5]);
  assert.equal(timers.length, 1);
  clock += 181000;
  expectHealth(false);
}

test('CLI liveness survives scan and ledger failures, readiness and polling recover', () => {
  const entry = new URL('../src/payout-daemon.mjs', import.meta.url).href;
  const cli = spawnSync(process.execPath, [
    '--input-type=module', '--eval', 'await (' + runCliScenario.toString() + ')()', entry,
  ], {
    env: { ...env, A9_PRESALE_SCAN_START_UTIME: '1', A9_DAEMON_HEALTH_PORT: '12345',
      A9_DAEMON_INTERVAL_MS: '4567' },
    encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(cli.error);
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
});

test('a stopped daemon expires locally at the same time as the order gate, regardless of poll interval', () => {
  const state = { ticks: 1, lastTickAt: now };
  const row = { role: 'payout_daemon', network: 'testnet', lastSeenAt: now, meta: { executeLive: true, status: 'ok' } };
  for (const [interval, stale] of [['10000', undefined], ['10000', '45'], ['60000', '60'], ['10000', '999']]) {
    const config = { ...env, A9_DAEMON_INTERVAL_MS: interval, A9_RUNNER_HEARTBEAT_MAX_STALE_SEC: stale };
    const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec(config);
    const cfg = validateDaemonConfig(config);
    for (const age of [maxAgeSec, maxAgeSec + 1, 86400]) {
      const nowSec = now + age;
      const local = evaluateDaemonReadiness(state, cfg, nowSec);
      assert.equal(local.ready, evaluateRunnerHeartbeat(row, { nowSec, maxAgeSec }).ok);
      assert.equal(local.maxStaleSec, maxAgeSec);
    }
  }
});

for (const restartDelay of [0, 1, 86400]) {
  test('a dry restart after ' + restartDelay + 's revokes the previous execution heartbeat until a later live tick', async t => {
    const f = fixture(t);
    const write = at => recordRunnerHeartbeat(f.db, {
      runnerId: env.A9_RUNNER_ID, network: env.A9_NETWORK, nowSec: at,
      meta: { status: 'ok', executeLive: true },
    });
    const allowed = async at => evaluateRunnerHeartbeat(
      await f.db.prepare('SELECT * FROM runner_heartbeats').first(),
      { nowSec: at, expectedNetwork: env.A9_NETWORK },
    ).ok;
    await write(now);
    assert.equal(await allowed(now), true);
    const restart = now + restartDelay;
    assert.equal(f.ready(restart), false);
    if (restartDelay > 120) assert.equal(await allowed(restart), false);
    await f.daemon.runOnce(restart);
    assert.equal(await allowed(restart), false);
    assert.equal((await f.beat()).last_seen_at, restart);
    assert.equal(f.ready(restart), true);
    await write(restart);
    assert.equal(await allowed(restart), false);
    await write(restart + 10);
    assert.equal(await allowed(restart + 10), true);
  });
}

test('restarting over a stale ledger requires a fresh committed heartbeat and retries a failed first write', async t => {
  const f = fixture(t);
  await f.daemon.runOnce(now);
  const stopped = await f.beat();
  const restarted = createPayoutDaemon({
    db: f.db, env, logger: { error() {} },
    tonCenter: { fetchInboundTransfersSince: async () => ({ transfers: [], scanComplete: true }) },
  });
  const at = now + 86400;
  const ready = time => evaluateDaemonReadiness(restarted.state, restarted.config, time).ready;
  assert.equal(ready(at), false);
  assert.equal(restarted.state.ticks, 0);
  f.hooks.write = async () => { throw Error('OFFLINE_RESTART_WRITE'); };
  await assert.rejects(restarted.runOnce(at), /OFFLINE_RESTART_WRITE/);
  assert.deepEqual(await f.beat(), stopped);
  assert.equal(ready(at), false);
  delete f.hooks.write;
  await restarted.runOnce(at + 10);
  assert.equal(ready(at + 10), true);
  assert.equal(restarted.state.ticks, 1);
  assert.equal((await f.beat()).last_seen_at, at + 10);
  assert.equal(JSON.parse((await f.beat()).meta_json).executeLive, false);
});

test('unassigned receipts stay reserved and cannot pay gas for new sales', async t => {
  const f = fixture(t, true);
  const hash = 'ab'.repeat(32);
  await f.db.prepare(`INSERT INTO presale_inbound_txs(tx_hash, value_nano, decision, anomaly_status, created_at)
    VALUES (?,'2000000000','ANOMALY','OPEN',?)`).bind(hash,now).run();
  await f.daemon.runOnce(now);
  const info = JSON.parse((await f.beat()).meta_json).inventory.presale;
  // D-03 round 3: 2,000,000,000 refund principal + 30,000,000 refund gas
  // + 100,000,000 safety buffer = total required reserve. The 2 GRAM hot
  // balance cannot cover it, so the gate stays closed.
  assert.equal(info.reservedGramNano, '2130000000');
  assert.equal(info.gramAvailableNano, '0');
  assert.equal(info.ok, false);
  assert.equal(info.reason, 'LOW_REFUND_RESERVE');
  assert.equal(info.refundReserveOk, false);
  // Suggested top-up = required 2,130,000,000 + minimum gas floor 100,000,000
  // - hot balance 2,000,000,000 = 230,000,000 nanoGRAM (restores ok=true).
  assert.equal(info.refundReserveShortfallNano, '230000000');
  assert.equal(info.reserve.refundPrincipalNano, '2000000000');
  assert.equal(info.reserve.refundGasReserveNano, '30000000');
  assert.equal(info.reserve.safetyBufferNano, '100000000');
  assert.equal(info.reserve.requiredTotalGramNano, '2130000000');
});
