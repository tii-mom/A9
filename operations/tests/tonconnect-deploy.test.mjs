import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { DEFAULT_PLAN } from '../v175-mainnet-exec.mjs';
import { readGuard, guardPath } from '../lib/v175-exec-safe.mjs';
import { PLAN_HASH, frozenPlan, publicPlan, requestFor, deploymentDesk, externalHashes } from '../lib/tonconnect-deploy.mjs';
import { simulate } from '../lib/tonconnect-rehearsal.mjs';
import { launchOptions, permittedRPC, start } from '../tonconnect-deploy.mjs';

const { Cell, Address } = createRequire(new URL('../../.github/ci-tools/package.json', import.meta.url))('@ton/ton');
const plan = await frozenPlan();
const tx = n => plan.steps[n - 1];
const args = n => ({ step: n, account: { address: tx(n).from, chain: '-239' }, planHash: PLAN_HASH });
async function fixture(t) {
  const guardDir = await mkdtemp(join(tmpdir(), 'a9-tc-test-'));
  t.after(() => rm(guardDir, { recursive: true, force: true }));
  const sim = simulate(plan);
  const restart = () => deploymentDesk({ plan, guardDir, ...sim });
  const desk = restart();
  const issue = async n => {
    await desk.prepare(args(n));
    const boc = sim.wallet(n);
    await desk.accept({ step: n, boc });
    return boc;
  };
  const advance = async n => {
    for (let i = 1; i <= n; i++) {
      await issue(i);
      assert.ok(await desk.check(i));
    }
  };
  return { sim, guardDir, desk, issue, advance, restart };
}

test('pinned plan rejects reserialized content before serving any step', async t => {
  const { guardDir } = await fixture(t);
  const path = join(guardDir, 'altered.json');
  await writeFile(path, (await readFile(DEFAULT_PLAN, 'utf8')).replace('500000000', '500000001'));
  await assert.rejects(frozenPlan(path), { code: 'FILE_MISMATCH' });
  assert.throws(() => { plan.steps[0].attachNano = '1'; });
  assert.equal(plan.steps[1].body.fields.jettonAmountRaw, '10000000000000000000');
  assert.equal(plan.steps[4].body.fields.jettonAmountRaw, '8200000000000000000');
  assert.equal(plan.steps[4].body.fields.transferRecipient, plan.addresses.roundController.raw);
});
for (const [i, n] of [1, 2, 3, 4, 5].entries()) test('wallet request and cell hashes, step ' + n, () => {
  const s = tx(n), user = args(n).account;
  const request = requestFor(plan, n, user, 1234567890);
  const deploy = n === 1 || n === 4;
  assert.equal(request.from, plan.roles[deploy ? 'deployer' : 'treasury']);
  assert.equal(request.network, '-239');
  assert.equal(request.validUntil, 1234567890);
  assert.equal(request.messages.length, 1);
  const [m] = request.messages;
  assert.equal(m.amount, ['500000000', '500000000', '50000000', '1500000000', '400000000'][i]);
  const address = Address.parseFriendly(m.address);
  assert.equal(address.isTestOnly, false);
  assert.equal(address.isBounceable, !deploy);
  assert.equal(address.address.toRawString(), plan.addresses[n === 4 ? 'roundController' :
    n === 5 ? 'treasuryJettonWallet' : 'jettonMaster'].raw);
  assert.equal(Cell.fromBase64(m.payload).hash().toString('hex'), s.body.cellHash);
  assert.equal(Object.hasOwn(m, 'stateInit'), deploy);
  if (deploy) assert.ok(Cell.fromBase64(m.stateInit).hash().equals(address.address.hash));
  assert.deepEqual(publicPlan(plan).steps[i].message, m);
  assert.throws(() => requestFor(plan, n, { ...user, chain: '-3' }, 0), { code: 'WRONG_NETWORK' });
  assert.throws(() => requestFor(plan, n, { ...user, address: plan.roles.teamWallet }, 0), { code: 'WRONG_SENDER' });
});
test('five individual approvals, all 13 txs confirmed, no resubmission on restart', async t => {
  const { desk, advance, restart } = await fixture(t);
  await advance(5);
  const status = await restart().status();
  assert.equal(status.next, 6);
  assert.deepEqual(status.rows.map(r => r.txs.length), [2, 3, 2, 2, 4]);
  assert.equal(new Set(status.rows.flatMap(r => r.txs)).size, 13);
  await assert.rejects(desk.prepare(args(5)), { code: 'STEP_LOCKED' });
});
test('wrong plan, skipped step, stale balance, network and clock cannot consume a guard', async t => {
  const { desk, sim, restart } = await fixture(t);
  await assert.rejects(desk.prepare({ ...args(1), planHash: '0'.repeat(64) }), { code: 'PLAN_MISMATCH' });
  await assert.rejects(desk.prepare(args(2)), { code: 'STEP_LOCKED' });
  const facts = sim.facts;
  for (const fn of [data => data.senders.deployer.balanceNano = '599999999', data => data.globalId = -3]) {
    sim.facts = () => { const f = facts(); fn(f); return f; };
    await assert.rejects(restart().prepare(args(1)), { code: 'PRECONDITION_FAILED' });
  }
  sim.facts = facts;
  sim.chain.chainTime = async () => ({ nowSec: 1 });
  await assert.rejects(restart().prepare(args(1)), { code: 'CLOCK_MISMATCH' });
  assert.equal((await desk.status()).rows[0].state, 'idle');
});
test('concurrent prepare, disconnect, CLI collision and damaged guard all fail closed', async t => {
  const { desk, restart, guardDir } = await fixture(t);
  const r = await Promise.allSettled([desk.prepare(args(1)), restart().prepare(args(1))]);
  assert.equal(r.filter(v => v.status === 'fulfilled').length, 1);
  await assert.rejects(restart().prepare(args(1)), { code: 'STEP_LOCKED' });
  await assert.rejects(readGuard(guardDir, PLAN_HASH, 1), { code: 'TONCONNECT_ATTEMPT_EXISTS' });
  await assert.rejects(desk.accept({ step: 1, boc: '' }), { code: 'BAD_BOC' });
  assert.equal((await restart().status()).rows[0].state, 'wallet-pending');
  await writeFile(guardPath(guardDir, PLAN_HASH, 1), '{}');
  await assert.rejects(restart().prepare(args(1)), { code: 'GUARD_CONFLICT' });
});
test('existing CLI guard prevents a second wallet flow', async t => {
  const { guardDir, desk } = await fixture(t);
  await writeFile(guardPath(guardDir, PLAN_HASH, 1), '{"schema":"a9-v175-step-guard/1"}');
  await assert.rejects(desk.prepare(args(1)), { code: 'GUARD_CONFLICT' });
});
test('receipt replays rejected, wallet bytes never recorded, normalized external hash works', async t => {
  const { desk, sim, issue, guardDir } = await fixture(t);
  const boc = await issue(1);
  assert.throws(() => externalHashes(boc, plan.roles.treasury), { code: 'EXTERNAL_SENDER_MISMATCH' });
  const row = await readFile(guardPath(guardDir, PLAN_HASH, 1), 'utf8');
  assert.equal(row.includes(boc), false);
  await assert.rejects(desk.accept({step:1, boc}), { code: 'STEP_LOCKED' });
  sim.rows[0].in_msg.hash = null;
  sim.rows[0].in_msg.hash_norm = Buffer.from(JSON.parse(row).normalized, 'hex').toString('base64');
  assert.ok(await desk.check(1));
  const earlier = await issue(2);
  await desk.check(2);
  await desk.prepare(args(3));
  await assert.rejects(desk.accept({step:3,boc:earlier}), { code: 'REPLAY' });
});
for (const [label, mutate] of [
  ['value', a => a[0].out_msgs[0].value = '1'],
  ['recipient', a => a[0].out_msgs[0].destination = plan.roles.treasury],
  ['body', a => a[0].out_msgs[0].message_content.hash = 'bad'],
  ['deploy init', a => a[0].out_msgs[0].init_state = null],
  ['target aborted', a => a[1].description.aborted = true],
  ['second transfer', a => a[0].out_msgs.push(a[0].out_msgs[0])],
  ['ambiguous', a => a.push(a[0])],
]) test('never advances on invalid evidence: ' + label, async t => {
  const { desk, sim, issue } = await fixture(t);
  await issue(1);
  mutate(sim.rows);
  await assert.rejects(desk.check(1));
  await assert.rejects(desk.prepare(args(2)), { code: 'STEP_LOCKED' });
});
test('missing evidence stays pending across restart, cannot advance from balances alone', async t => {
  const { sim, desk, restart, issue } = await fixture(t);
  await issue(1);
  const target = sim.rows.pop();
  assert.equal(await desk.check(1), null);
  await assert.rejects(restart().prepare(args(1)), { code: 'STEP_LOCKED' });
  sim.rows.push(target);
  assert.ok(await restart().check(1));
});
for (const step of [2, 5]) test('step ' + step + ' checks complete downstream proof and post-state', async t => {
  const { sim, issue, advance, restart, desk } = await fixture(t);
  await advance(step - 1);
  await issue(step);
  const hop = sim.rows.pop();
  assert.equal(await desk.check(step), null);
  sim.rows.push(hop);
  const real = sim.facts;
  sim.facts = () => {
    const f = real();
    f.treasuryWallet.balanceRaw = '0';
    return f;
  };
  assert.equal(await restart().check(step), null);
  hop.description.compute_ph.exit_code = 1;
  await assert.rejects(desk.check(step), { code: 'DOWNSTREAM_INVALID' });
});
test('network allowlist excludes broadcast and simulation is the default', () => {
  assert.equal(launchOptions([]).rehearsal, true);
  assert.throws(() => launchOptions(['--live']));
  assert.throws(() => launchOptions(['--authorize-step=1','--plan-hash='+PLAN_HASH,'--manifest=http://localhost/']));
  for (const [url, method, ok] of [
    ['https://toncenter.com/api/v2/sendBoc','POST',false],
    ['https://testnet.toncenter.com/api/v3/transactions','GET',false],
    ['https://toncenter.com/api/v3/transactions','GET',true],
    ['https://toncenter.com/api/v2/runGetMethod','POST',true],
  ]) assert.equal(permittedRPC(url, method), ok);
});
test('local server rejects untrusted POST, hides SDK, old logs and guard files, simulates 5 steps', async t => {
  const server = await start([], 0);
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, source=origin) => fetch(origin+route, {method:'POST', body:JSON.stringify(body),
    headers:{origin:source,'x-a9-desk':'1','content-type':'application/json'}});
  for (const path of ['/server.log','/serve.mjs','/tonconnect-ui.min.js','/anything']) assert.equal((await fetch(origin+path)).status,404);
  assert.equal((await post('/prepare',args(1),'https://example.invalid')).status,403);
  const view = await (await fetch(origin+'/plan.json')).json();
  assert.equal(view.rehearsal,true);
  assert.equal(view.planHash,PLAN_HASH);
  assert.equal(createHash('sha256').update(await readFile(DEFAULT_PLAN)).digest('hex'),view.planFileSha256);
  for (let step=1;step<=5;step++) {
    const res = await post('/prepare',args(step));
    assert.equal(res.status,200);
    assert.deepEqual((await res.json()).messages,[view.steps[step-1].message]);
    assert.equal((await post('/receipt',{step})).status,200);
    assert.equal((await (await post('/check',{step})).json()).verified,true);
  }
  assert.equal((await (await fetch(origin+'/status')).json()).next,6);
});
