import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlist, launchctlCommands, shouldApply, runnerStatus, recoverPlan, LABEL } from '../a9-runner.mjs';

test('plist uses label and env file reference without embedding secrets', () => {
  const plist = buildPlist({ nodePath: '/opt/node', daemonEntry: '/repo/backend/src/payout-daemon.mjs', repoDir: '/repo', envFile: '/Users/me/.config/a9/a9-runner.env', logDir: '/tmp/logs' });
  assert.ok(plist.includes(`<string>${LABEL}</string>`));
  assert.ok(plist.includes('/Users/me/.config/a9/a9-runner.env'));
  assert.ok(plist.includes('/repo/backend/src/payout-daemon.mjs'));
  assert.ok(!/PRIVATE_KEY|BOT_TOKEN|SECRET=/.test(plist));
  assert.ok(plist.includes('<key>RunAtLoad</key><true/>'));
});

test('launchctl commands are generated for each lifecycle action', () => {
  const start = launchctlCommands('start', { uid: 501, plist: '/tmp/x.plist' });
  assert.deepEqual(start[0], ['launchctl', ['bootstrap', 'gui/501', '/tmp/x.plist']]);
  assert.equal(start.length, 1, 'RunAtLoad must not immediately be killed after bootstrap');
  assert.deepEqual(launchctlCommands('stop', { uid: 501 }), [['launchctl', ['bootout', 'gui/501/lat.a9.runner']]]);
  assert.deepEqual(launchctlCommands('restart', { uid: 501 }), [['launchctl', ['kickstart', '-k', 'gui/501/lat.a9.runner']]]);
  assert.deepEqual(launchctlCommands('status', { uid: 501 }), [['launchctl', ['print', 'gui/501/lat.a9.runner']]]);
});

test('apply requires both --apply flag and A9_RUNNER_APPLY=YES', () => {
  const prev = process.env.A9_RUNNER_APPLY;
  try {
    delete process.env.A9_RUNNER_APPLY;
    assert.equal(shouldApply(['--apply']), false);
    process.env.A9_RUNNER_APPLY = 'YES';
    assert.equal(shouldApply(['--apply']), true);
    assert.throws(() => shouldApply(['--plan', '--apply']), /Choose/);
    assert.equal(shouldApply([]), false);
  } finally {
    if (prev === undefined) delete process.env.A9_RUNNER_APPLY; else process.env.A9_RUNNER_APPLY = prev;
  }
});

test('status uses injected exec and reports loaded state', async () => {
  const calls = [];
  const fakeExec = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stdout: 'gui/501/lat.a9.runner = { state = running }' }; };
  const st = await runnerStatus({ exec: fakeExec, uid: 501 });
  assert.equal(st.loaded, true);
  assert.equal(st.probes[0].status, 0);
  assert.deepEqual(st.configCheck, {
    requested: false, performed: false, ok: null,
    note: '未执行；可另加 --check-config 做离线配置检查',
  });
  assert.equal(calls[0][0], 'launchctl');
  assert.equal(calls.length, 1);
  const missing = await runnerStatus({ exec: () => ({ status: 113, stderr: 'Could not find service' }), uid: 501 });
  assert.equal(missing.loaded, false);
  assert.equal(missing.configCheck.performed, false);
});

test('recover plan reads snapshot from a local ledger database', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'a9-runner-'));
  const dbPath = join(dir, 'local.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE runner_heartbeats (runner_id TEXT PRIMARY KEY, role TEXT, network TEXT, last_seen_at INTEGER, meta_json TEXT);
           CREATE TABLE presale_payouts (payout_id TEXT PRIMARY KEY, order_id TEXT, inbound_tx_hash TEXT, kind TEXT, recipient TEXT, amount TEXT, query_id TEXT, status TEXT, attempts INTEGER, ambiguous INTEGER, tx_hash TEXT, created_at INTEGER, updated_at INTEGER);`);
  db.exec(`INSERT INTO runner_heartbeats VALUES ('r1','payout','mainnet',1799999900,NULL);
           INSERT INTO presale_payouts VALUES ('p1','o1','in1','A9','w','100','q1','BROADCASTING',1,1,NULL,1,1);
           INSERT INTO presale_payouts VALUES ('p2','o2','in2','REFUND','w','50','q2','SENT',1,0,'tx2',1,1);`);
  db.close();
  const plan = await recoverPlan({ dbPath });
  assert.equal(plan.snapshot.payoutsByStatus.BROADCASTING, 1);
  assert.equal(plan.snapshot.payoutsByStatus.SENT, 1);
  assert.equal(plan.snapshot.heartbeats.length, 1);
  assert.ok(plan.steps.some(s => s.includes('禁止直接重发')));
  await rm(dir, { recursive: true, force: true });
});
