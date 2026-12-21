// Round-3 executor acceptance tests: journal/guard/lock safety (P0-B),
// recovery semantics (P0-A), receipt identity & message chains (P1-A) and
// CLI exit codes/JSON (P1-B).  All chains/keys here are throw-away fixtures;
// nothing in this file touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat, chmod, open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  plan, factsAt, makeChain, makeSenderTx, makeTargetTx, makeFollowTx, buildSuccessTxs,
  makeDirs, m1, b64, sha256Hex, rejectsCode, okChecks, CHAIN_NOW, NOW_MS, MAINNET_SEQNO,
  normalizeTonAddress,
} from './v175-exec-round3-helpers.mjs';
import {
  prepareStep, signRequest, assertRequestMatchesPlan, assertSignedMatchesPlan, authorizeSigned,
  submitSigned, verifyReceipt, recoverStep, reconstructStep, readJournal, journalPath,
  validateSenderTransaction, findInboundTransaction, findTargetTransaction,
  expectedInternalHashForStep, evaluatePreconditions, evaluatePostconditions, completedSteps,
} from '../v175-mainnet-exec.mjs';
import { gunzipSync } from 'node:zlib';

async function readJsonFile(path) { return JSON.parse(await readFile(path, 'utf8')); }

/** prepare -> sign -> authorize -> submit broadcast accepted. Returns context. */
async function driveSubmit({ plan: p = plan, stepNumber = 1, chain, stateDir, guardDir, readFactsImpl, now = NOW_MS }) {
  const step = p.steps.find((s) => s.step === stepNumber);
  const request = await prepareStep({ plan: p, stepNumber, chain, stateDir, now, readFactsImpl, guardDir });
  const signed = await signRequest({ request, plan: p, mnemonic: m1, now });
  const authorization = await authorizeSigned({ signed, plan: p, approvedBy: 'unit-test', ttlMinutes: 30, now });
  const submitted = await submitSigned({ plan: p, signed, authorization, chain, stateDir, broadcast: true, now, readFactsImpl, guardDir });
  assert.equal(submitted.status, 'broadcast-accepted');
  assert.equal(submitted.verified, false, 'submit acceptance is never receipt verification');
  return { step, request, signed, authorization, submitted };
}

test('P0-03: signed BOC content, expiry and journal are bound to the verified plan', async () => {
  const { stateDir, guardDir, cleanup } = await makeDirs();
  const now = NOW_MS;
  const chain = makeChain();
  const readFactsImpl = async () => factsAt(0);
  try {
    const request = await prepareStep({ plan, stepNumber: 1, chain, stateDir, now, readFactsImpl, guardDir });
    assert.equal(request.planHash, plan.planHash);
    assert.equal(request.step.attachNano, plan.steps[0].attachNano);
    const jStat = await stat(journalPath(stateDir, 1));
    assert.equal(jStat.mode & 0o777, 0o600, 'journal must be 0600');
    const journal0 = await readJournal(stateDir, 1);
    assert.equal(journal0.status, 'prepared');
    assert.equal(journal0.attemptId, 0);
    assert.equal(journal0.requestHash, request.requestHash);
    const badReq = structuredClone(request); badReq.step.attachNano = '1';
    assert.throws(() => assertRequestMatchesPlan(badReq, plan), (e) => e.code === 'REQUEST_HASH_MISMATCH');

    const signed = await signRequest({ request, plan, mnemonic: m1, now });
    assert.equal(signed.timeout, Math.floor(now / 1000) + 3600);
    // A validly signed transfer for another amount with matching JSON hashes is caught by content binding.
    const alt = (await import('../lib/ton-wallet-signer.mjs')).buildSignedExternalTransfer({
      wallet: (await import('./v175-exec-round3-helpers.mjs')).wDeployer, secretKey: (await import('./v175-exec-round3-helpers.mjs')).wDeployer.secretKey,
      seqno: 0, deployed: false, to: plan.steps[0].to.raw, valueNano: '1', bodyBoc64: plan.steps[0].body.boc64,
      targetInitBoc64: plan.steps[0].stateInit.boc64, bounce: false, timeout: signed.timeout,
    });
    const swapped = { ...signed, bocBase64: alt.bocBase64, externalMessageHashHex: alt.externalMessageHashHex, transferHashHex: alt.transferHashHex };
    await assert.rejects(() => assertSignedMatchesPlan(swapped, plan), (e) => e.code === 'SIGNED_MESSAGE_CONTENT_MISMATCH');
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, seqno: 1 }, plan), (e) => e.code === 'SIGNED_SEQNO_MISMATCH');
    await assert.rejects(() => assertSignedMatchesPlan({ ...signed, walletVersion: 'v2r1' }, plan), (e) => e.code === 'UNSUPPORTED_WALLET_VERSION');
    await assert.rejects(() => authorizeSigned({ signed, plan, approvedBy: 'x', now: signed.timeout * 1000 }), (e) => e.code === 'SIGNED_EXPIRED');
    assert.equal(chain.state.sends, 0);
  } finally { await cleanup(); }
});

test('full five-step path: prepare -> sign -> authorize -> submit -> receipt-verified, with downstream pending then verified', async () => {
  const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-full-');
  const chain = makeChain();
  let stage = 0;
  const readFactsImpl = async () => factsAt(stage);
  try {
    for (const step of plan.steps) {
      const now = NOW_MS + step.step * 1000;
      const request = await prepareStep({ plan, stepNumber: step.step, chain, stateDir, now, readFactsImpl, guardDir });
      assert.equal(request.step.step, step.step);
      const signed = await signRequest({ request, plan, mnemonic: m1, now });
      const authorization = await authorizeSigned({ signed, plan, approvedBy: 'owner-test', ttlMinutes: 30, now });

      // read-only submit check must never write/send
      const sendsBefore = chain.state.sends;
      await rejectsCode(submitSigned({ plan, signed, authorization, chain, stateDir, broadcast: false, now, readFactsImpl, guardDir }), 'BROADCAST_NOT_AUTHORIZED');
      assert.equal(chain.state.sends, sendsBefore);

      const submitted = await submitSigned({ plan, signed, authorization, chain, stateDir, broadcast: true, now, readFactsImpl, guardDir });
      assert.equal(submitted.status, 'broadcast-accepted');
      assert.equal(submitted.verified, false);
      assert.equal(chain.state.sends, sendsBefore + 1);
      const jAccepted = await readJournal(stateDir, step.step);
      assert.equal(jAccepted.status, 'broadcast-accepted');
      assert.equal(jAccepted.attemptId, 1);
      assert.equal(jAccepted.externalMessageHashHex, signed.externalMessageHashHex);
      // duplicate submit is rejected before sendBoc
      await rejectsCode(submitSigned({ plan, signed, authorization, chain, stateDir, broadcast: true, now, readFactsImpl, guardDir }), 'DUPLICATE_BROADCAST_BLOCKED');
      assert.equal(chain.state.sends, sendsBefore + 1);
      // a new prepare is blocked while an attempt exists
      await rejectsCode(prepareStep({ plan, stepNumber: step.step, chain, stateDir, now, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED');

      const built = buildSuccessTxs(step, signed.externalMessageHashHex, { now: CHAIN_NOW + step.step });
      // 1) only sender tx visible: target pending, never verified/expired
      chain.addTxs([built.entries[0]]);
      const pending = await verifyReceipt({ plan, stepNumber: step.step, chain, stateDir, signed, now: () => now, readFactsImpl, guardDir });
      assert.equal(pending.verified, false, JSON.stringify(pending));
      assert.equal(pending.status, 'pending');
      assert.equal(pending.exitCode, 3);
      assert.equal(pending.reprepareAllowed, false);
      assert.equal((await readJournal(stateDir, step.step)).status, 'pending');
      // even at an arbitrarily late chain time, a confirmed sender tx stays pending (never expired-safe)
      const oldNow = chain.state.chainNow.nowSec;
      chain.state.chainNow.nowSec = signed.timeout + 10_000;
      const latePending = await recoverStep({ plan, stepNumber: step.step, chain, stateDir, now, readFactsImpl, guardDir });
      assert.equal(latePending.status, 'pending');
      assert.equal(latePending.reprepareAllowed, false);
      await rejectsCode(prepareStep({ plan, stepNumber: step.step, chain, stateDir, now, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED');
      chain.state.chainNow.nowSec = oldNow;
      // 2) target tx visible; for steps 2/5 downstream hops may still be pending
      chain.addTxs(built.entries.slice(1, step.step === 2 || step.step === 5 ? 2 : 3));
      if (step.step === 2 || step.step === 5) {
        const dsPending = await verifyReceipt({ plan, stepNumber: step.step, chain, stateDir, signed, now: () => now, readFactsImpl, guardDir });
        assert.equal(dsPending.verified, false, JSON.stringify(dsPending));
        assert.equal(dsPending.status, 'pending');
        assert.match(dsPending.pendingStage || '', /downstream:/);
        chain.addTxs(built.entries.slice(2));
      }
      stage = step.step;
      const receipt = await verifyReceipt({ plan, stepNumber: step.step, chain, stateDir, signed, now: () => now, readFactsImpl, guardDir });
      assert.equal(receipt.verified, true, JSON.stringify(receipt));
      assert.equal(receipt.ok, true);
      assert.equal(receipt.status, 'receipt-verified');
      assert.equal(receipt.exitCode, 0);
      assert.equal(receipt.reprepareAllowed, false);
      assert.equal(receipt.senderTx.ok, true);
      assert.equal(receipt.targetTx.ok, true);
      assert.ok(receipt.post.every((c) => c.ok));
      if (step.step === 2) assert.equal(receipt.downstream.length, 1);
      if (step.step === 5) assert.equal(receipt.downstream.length, 2);
      const j = await readJournal(stateDir, step.step);
      assert.equal(j.status, 'receipt-verified');
      assert.equal(j.receipt.verified, true);
      assert.equal(j.receipt.senderTx.txHashHex, receipt.senderTx.txHashHex);
      assert.equal(j.receipt.targetTx.txHashHex, receipt.targetTx.txHashHex);
      // idempotent: verified is terminal and is never downgraded even when RPC is down
      const rec = await recoverStep({ plan, stepNumber: step.step, chain, stateDir, now, readFactsImpl: async () => { throw new Error('rpc down'); }, guardDir });
      assert.equal(rec.verified, true);
      assert.equal(rec.status, 'receipt-verified');
      assert.equal(rec.exitCode, 0);
      assert.equal(rec.cached, true);
      const receipt2 = await verifyReceipt({ plan, stepNumber: step.step, chain, stateDir, readFactsImpl: async () => { throw new Error('rpc down'); }, guardDir, now: () => now });
      assert.equal(receipt2.verified, true);
    }
    assert.deepEqual(completedSteps(plan, factsAt(5)), [1, 2, 3, 4, 5]);
  } finally { await cleanup(); }
});

test('P0-A: sender confirmed + target pending + expired stays pending (never reprepare) then verifies when target appears late', async () => {
  const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-pending-');
  const chain = makeChain();
  const readFactsImpl = async () => factsAt(0);
  try {
    const { signed } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
    const built = buildSuccessTxs(plan.steps[0], signed.externalMessageHashHex, { now: CHAIN_NOW + 1 });
    chain.addTxs([built.entries[0]]);
    // advance chain time far beyond signed valid_until + safety margin and let chain head advance
    chain.state.chainNow = { nowSec: signed.timeout + 3600, seqno: MAINNET_SEQNO + 5 };
    const rec = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS + 10_000_000, readFactsImpl, guardDir });
    assert.equal(rec.verified, false);
    assert.equal(rec.status, 'pending');
    assert.equal(rec.reprepareAllowed, false);
    assert.doesNotMatch(JSON.stringify(rec.proof || {}), /"reprepareAllowed":true/);
    await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS + 10_000_000, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED');
    // target transaction appears late, post-state is reached: receipt verifies even though signed timeout passed
    chain.addTxs(built.entries.slice(1));
    const facts = factsAt(1);
    const receipt = await verifyReceipt({ plan, stepNumber: 1, chain, stateDir, signed, now: () => NOW_MS + 11_000_000, readFactsImpl: async () => facts, guardDir });
    assert.equal(receipt.verified, true, JSON.stringify(receipt));
    assert.equal(receipt.status, 'receipt-verified');
  } finally { await cleanup(); }
});

test('P0-A: expired-safe-to-reprepare requires chain time, complete history, unchanged wallet/preconditions and guard; then new attempt is required', async () => {
  const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-expired-');
  const chain = makeChain();
  const readFactsImpl = async () => factsAt(0);
  try {
    const { signed: signed1, authorization: auth1 } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
    // Still before expiry: no tx observed, chain head unchanged -> pending, never expired-safe.
    const early = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS + 1000, readFactsImpl, guardDir });
    assert.equal(early.status, 'pending');
    assert.equal(early.reprepareAllowed, false);
    await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS + 1000, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED');

    // Advance chain time + masterchain seqno, complete empty history, wallet state unchanged -> safe.
    const expiredNowMs = (signed1.timeout + 1000) * 1000;
    chain.state.chainNow = { nowSec: signed1.timeout + 1000, seqno: MAINNET_SEQNO + 3 };
    const safe = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: expiredNowMs, readFactsImpl, guardDir });
    assert.equal(safe.verified, false);
    assert.equal(safe.status, 'expired-safe-to-reprepare', JSON.stringify(safe));
    assert.equal(safe.reprepareAllowed, true);
    assert.equal(safe.exitCode, 6);
    assert.equal((await readJournal(stateDir, 1)).status, 'expired-safe-to-reprepare');
    // The expired old signed record must never submit again (expired and/or blocked state).
    await assert.rejects(() => submitSigned({ plan, signed: signed1, authorization: auth1, chain, stateDir, broadcast: true, now: expiredNowMs, readFactsImpl, guardDir }), (e) => ['SIGNED_EXPIRED', 'STEP_EXPIRED_SAFE_RUN_PREPARE_FIRST', 'DUPLICATE_BROADCAST_BLOCKED'].includes(e.code));
    // New prepare is allowed but old signed message can never be submitted against it.
    const request2 = await prepareStep({ plan, stepNumber: 1, chain, stateDir, now: expiredNowMs, readFactsImpl, guardDir });
    assert.notEqual(request2.requestHash, signed1.requestHash);
    const j2 = await readJournal(stateDir, 1);
    assert.equal(j2.status, 'prepared');
    assert.equal(j2.previousAttempts.length, 1);
    assert.equal(j2.previousAttempts[0].externalMessageHashHex, signed1.externalMessageHashHex);
    await rejectsCode(
      submitSigned({ plan, signed: signed1, authorization: auth1, chain, stateDir, broadcast: true, now: NOW_MS, readFactsImpl, guardDir }),
      'SIGNED_REQUEST_MISMATCH',
    );
    // Old signature cannot be replayed on the new request; must re-sign with fresh timeout.
    const signed2 = await signRequest({ request: request2, plan, mnemonic: m1, now: expiredNowMs });
    assert.notEqual(signed2.externalMessageHashHex, signed1.externalMessageHashHex);
    const auth2 = await authorizeSigned({ signed: signed2, plan, approvedBy: 'owner-test', ttlMinutes: 30, now: expiredNowMs });
    chain.state.sendBehavior = 'ok';
    const submitted2 = await submitSigned({ plan, signed: signed2, authorization: auth2, chain, stateDir, broadcast: true, now: expiredNowMs, readFactsImpl, guardDir });
    assert.equal(submitted2.status, 'broadcast-accepted');
    assert.equal(submitted2.attemptId, 2);
    assert.equal(chain.state.sends, 2);
    const guard = await (await import('../lib/v175-exec-safe.mjs')).readGuard(guardDir, plan.planHash, 1);
    assert.equal(guard.attempts.length, 2);
    assert.deepEqual(guard.attempts.map((a) => a.attemptId), [1, 2]);
  } finally { await cleanup(); }
});

test('P0-A: expired attempt is NOT reprepare-eligible without complete proof (seqno, history, anchor, state, RPC, guard)', async () => {
  async function scenario(name, mutate, expectStatuses) {
    const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-neg-');
    const chain = makeChain();
    const readFactsImpl = async () => factsAt(0);
    try {
      const { signed } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
      const expiredNowMs = (signed.timeout + 1000) * 1000;
      chain.state.chainNow = { nowSec: signed.timeout + 1000, seqno: MAINNET_SEQNO + 3 };
      await mutate({ chain, stateDir, guardDir, signed, readFactsImpl });
      const rec = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: expiredNowMs, readFactsImpl, guardDir });
      assert.equal(rec.verified, false, name);
      assert.ok(expectStatuses.includes(rec.status), `${name}: got ${rec.status} (${JSON.stringify(rec.reasons)}) expected ${expectStatuses.join('|')}`);
      assert.equal(rec.reprepareAllowed, false, name);
      assert.notEqual(rec.exitCode, 0, name);
      await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir, now: expiredNowMs, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED', name);
    } finally { await cleanup(); }
  }
  // masterchain head did not advance past broadcast seqno
  await scenario('head-not-advanced', ({ chain }) => { chain.state.chainNow.seqno = MAINNET_SEQNO; }, ['expired-unconfirmed']);
  // incomplete sender history
  await scenario('history-incomplete', ({ chain, signed }) => { chain.state.incompleteAccounts.add(normalizeTonAddress(plan.steps[0].from)); }, ['unknown']);
  // chain time RPC fails
  await scenario('chain-time-rpc-failure', ({ chain }) => { chain.state.failChainTime = true; }, ['unknown']);
  // sender history RPC fails
  await scenario('sender-rpc-failure', ({ chain }) => { chain.state.failAccounts.add(normalizeTonAddress(plan.steps[0].from)); }, ['unknown']);
  // no broadcast anchor was recorded (chainTime unavailable at submit)
  {
    const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-noanchor-');
    const chain = makeChain();
    const readFactsImpl = async () => factsAt(0);
    try {
      chain.state.failChainTime = true;
      const { signed } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
      assert.equal((await readJournal(stateDir, 1)).broadcastChainTimeSec, null);
      chain.state.failChainTime = false;
      chain.state.chainNow = { nowSec: signed.timeout + 1000, seqno: MAINNET_SEQNO + 3 };
      const rec = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: (signed.timeout + 1000) * 1000, readFactsImpl, guardDir });
      assert.equal(rec.status, 'expired-unconfirmed', JSON.stringify(rec));
      assert.equal(rec.reprepareAllowed, false);
      await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED');
    } finally { await cleanup(); }
  }
});

test('P0-A: sender state changed without tx evidence is never expired-safe; postconditions already met is state-only', async () => {
  const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-statechange-');
  const chain = makeChain();
  let facts = factsAt(0);
  const readFactsImpl = async () => facts;
  try {
    const { signed } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
    const expiredNowMs = (signed.timeout + 1000) * 1000;
    chain.state.chainNow = { nowSec: signed.timeout + 1000, seqno: MAINNET_SEQNO + 3 };
    // sender became active/seqno=1 but no matching tx in fetched history, post-state not reached
    facts = structuredClone(factsAt(0));
    facts.senders.deployer.state = 'active';
    facts.senders.deployer.seqno = 1;
    facts.senders.deployer.codeCellHash = 'aa'.repeat(32);
    const rec = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: expiredNowMs, readFactsImpl, guardDir });
    assert.equal(rec.status, 'expired-unconfirmed', JSON.stringify(rec));
    assert.equal(rec.reprepareAllowed, false);
    // postconditions all pass but there is no transaction evidence: state-only (blocked)
    facts = factsAt(1);
    const stateOnly = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: expiredNowMs, readFactsImpl, guardDir });
    assert.equal(stateOnly.verified, false);
    assert.equal(stateOnly.status, 'state-only');
    assert.equal(stateOnly.reprepareAllowed, false);
    assert.equal(stateOnly.exitCode, 5);
    await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir, now: expiredNowMs, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED');
  } finally { await cleanup(); }
});

test('P0-A/P1-A: invalid target execution, postcondition mismatch, bounce and failed downstream are never verified or reprepare-eligible', async () => {
  async function runCase(label, mutateBuilt, facts, expectedStatus) {
    const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-bad-');
    const chain = makeChain();
    const readFactsImpl = async () => factsAt(0);
    try {
      const { signed } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
      const built = buildSuccessTxs(plan.steps[0], signed.externalMessageHashHex, { now: CHAIN_NOW + 1 });
      mutateBuilt(built, signed);
      chain.addTxs(built.entries);
      const rec = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl: async () => (typeof facts === 'function' ? facts() : facts), guardDir });
      assert.equal(rec.verified, false, label);
      assert.equal(rec.reprepareAllowed, false, label);
      assert.equal(rec.status, expectedStatus, `${label}: ${rec.status}/${rec.classification} ${JSON.stringify(rec.reasons)}`);
      assert.notEqual(rec.exitCode, 0, label);
      await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir }), 'STEP_ALREADY_ATTEMPTED', label);
    } finally { await cleanup(); }
  }
  await runCase('target compute failed', (b) => { b.entries[1].tx.description.compute_ph.success = false; b.entries[1].tx.description.compute_ph.exit_code = 9; }, factsAt(1), 'invalid');
  await runCase('target action failed', (b) => { b.entries[1].tx.description.action.success = false; }, factsAt(1), 'invalid');
  await runCase('target aborted', (b) => { b.entries[1].tx.description.aborted = true; }, factsAt(1), 'invalid');
  await runCase('target wrong end status', (b) => { b.entries[1].tx.end_status = 'uninit'; }, factsAt(1), 'invalid');
  await runCase('target wrong body', (b) => { b.entries[1].tx.in_msg.message_content.hash = b64('00'.repeat(32)); }, factsAt(1), 'invalid');
  await runCase('target wrong destination', (b) => { b.entries[1].tx.in_msg.destination = plan.addresses.roundController.raw; }, factsAt(1), 'invalid');
  await runCase('target wrong value', (b) => { b.entries[1].tx.in_msg.value = '1'; }, factsAt(1), 'invalid');
  await runCase('target wrong source', (b) => { b.entries[1].tx.in_msg.source = plan.roles.treasury; }, factsAt(1), 'invalid');
  await runCase('postconditions mismatch', () => {}, (() => { const f = factsAt(1); f.master.metadataCellHash = '00'.repeat(32); return f; })(), 'manual-review');
  await runCase('sender out message value wrong', (b) => { b.entries[0].tx.out_msgs[0].value = '1'; }, factsAt(1), 'invalid');
  await runCase('sender compute failed', (b) => { b.entries[0].tx.description.compute_ph.exit_code = 1; }, factsAt(1), 'invalid');
  // bounced transaction observed from target after anchor, no target success
  await runCase('bounced back to sender', (b, signed) => {
    b.entries.length = 1; // only sender + bounce
    const senderTx = b.entries[0].tx;
    // keep sender tx valid, append a separate bounced inbound tx from target account
    const bounceTx = {
      account: plan.steps[0].from, hash: b64('cd'.repeat(32)), lt: '999999999999', now: CHAIN_NOW + 2, end_status: 'active',
      in_msg: { hash: b64('ee'.repeat(32)), source: plan.steps[0].to.raw, destination: plan.steps[0].from, value: '490000000', bounced: true },
      out_msgs: [],
      description: { type: 'ord', aborted: false, bounced: true, compute_ph: { success: true, exit_code: 0 }, action: { success: true, valid: true, result_code: 0, tot_actions: 0, msgs_created: 0 } },
    };
    b.entries.push({ account: plan.steps[0].from, tx: bounceTx });
  }, factsAt(0), 'invalid');
});

test('P0-A: RPC failures, incomplete history and ambiguous candidates block recovery (no false expiry/verification)', async () => {
  async function setupCase() {
    const dirs = await makeDirs('a9-r3-rpc-');
    const chain = makeChain();
    const readFactsImpl = async () => factsAt(0);
    const ctx = await driveSubmit({ chain, stateDir: dirs.stateDir, guardDir: dirs.guardDir, readFactsImpl });
    return { ...dirs, chain, readFactsImpl, ...ctx };
  }
  // sender history RPC failure
  {
    const c = await setupCase();
    try {
      c.chain.state.failAccounts.add(normalizeTonAddress(plan.steps[0].from));
      const rec = await recoverStep({ plan, stepNumber: 1, chain: c.chain, stateDir: c.stateDir, now: NOW_MS, readFactsImpl: c.readFactsImpl, guardDir: c.guardDir });
      assert.equal(rec.status, 'unknown');
      assert.equal(rec.exitCode, 4);
      assert.equal(rec.verified, false);
      await rejectsCode(prepareStep({ plan, stepNumber: 1, chain: c.chain, stateDir: c.stateDir, now: NOW_MS, readFactsImpl: c.readFactsImpl, guardDir: c.guardDir }), 'STEP_ALREADY_ATTEMPTED');
    } finally { await c.cleanup(); }
  }
  // chain time RPC failure while expired/no tx
  {
    const c = await setupCase();
    try {
      c.chain.state.failChainTime = true;
      const rec = await recoverStep({ plan, stepNumber: 1, chain: c.chain, stateDir: c.stateDir, now: NOW_MS + 10_000_000, readFactsImpl: c.readFactsImpl, guardDir: c.guardDir });
      assert.equal(rec.status, 'unknown');
      assert.equal(rec.exitCode, 4);
      assert.equal(rec.reprepareAllowed, false);
    } finally { await c.cleanup(); }
  }
  // facts RPC failure
  {
    const c = await setupCase();
    try {
      const rec = await recoverStep({ plan, stepNumber: 1, chain: c.chain, stateDir: c.stateDir, now: NOW_MS, readFactsImpl: async () => { throw new Error('facts unavailable'); }, guardDir: c.guardDir });
      assert.equal(rec.status, 'unknown');
      assert.equal(rec.exitCode, 4);
    } finally { await c.cleanup(); }
  }
  // multiple field-fingerprint candidates after anchor -> manual-review
  {
    const c = await setupCase();
    try {
      const ext = c.signed.externalMessageHashHex;
      const a = makeSenderTx(plan.steps[0], ext, { inMsgHashB64: b64('aa'.repeat(32)), outHashHex: sha256Hex('cand-a'), txHashSeed: 'a' });
      const b = makeSenderTx(plan.steps[0], ext, { inMsgHashB64: b64('bb'.repeat(32)), outHashHex: sha256Hex('cand-b'), txHashSeed: 'b' });
      c.chain.addTxs([{ account: plan.steps[0].from, tx: a.tx }, { account: plan.steps[0].from, tx: b.tx }]);
      const rec = await recoverStep({ plan, stepNumber: 1, chain: c.chain, stateDir: c.stateDir, now: NOW_MS, readFactsImpl: c.readFactsImpl, guardDir: c.guardDir });
      assert.equal(rec.status, 'manual-review', JSON.stringify(rec));
      assert.equal(rec.reprepareAllowed, false);
      assert.equal(rec.exitCode, 5);
    } finally { await c.cleanup(); }
  }
  // multiple exact external-hash matches (duplicated index entries) -> manual-review
  {
    const c = await setupCase();
    try {
      const ext = c.signed.externalMessageHashHex;
      const a = makeSenderTx(plan.steps[0], ext, { txHashSeed: 'x' });
      const b = makeSenderTx(plan.steps[0], ext, { txHashSeed: 'y' });
      c.chain.addTxs([{ account: plan.steps[0].from, tx: a.tx }, { account: plan.steps[0].from, tx: b.tx }]);
      const rec = await recoverStep({ plan, stepNumber: 1, chain: c.chain, stateDir: c.stateDir, now: NOW_MS, readFactsImpl: c.readFactsImpl, guardDir: c.guardDir });
      assert.equal(rec.status, 'manual-review');
      assert.equal(rec.reprepareAllowed, false);
    } finally { await c.cleanup(); }
  }
  // multiple target candidates -> manual-review
  {
    const c = await setupCase();
    try {
      const built = buildSuccessTxs(plan.steps[0], c.signed.externalMessageHashHex, { now: CHAIN_NOW + 1 });
      const target2 = structuredClone(built.entries[1].tx); target2.hash = b64('dd'.repeat(32)); target2.lt = '999999999999';
      c.chain.addTxs([...built.entries, { account: built.entries[1].account, tx: target2 }]);
      const rec = await recoverStep({ plan, stepNumber: 1, chain: c.chain, stateDir: c.stateDir, now: NOW_MS, readFactsImpl: async () => factsAt(1), guardDir: c.guardDir });
      assert.equal(rec.status, 'manual-review', JSON.stringify(rec));
      assert.equal(rec.reprepareAllowed, false);
    } finally { await c.cleanup(); }
  }
});

test('P0-B: corrupt/truncated/old/tampered journals stop every operation with explicit errors', async () => {
  const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-corrupt-');
  const chain = makeChain();
  const readFactsImpl = async () => factsAt(0);
  const path = journalPath(stateDir, 1);
  try {
    // prepare a real attempt then tamper with different corruptions one by one
    const { signed, authorization } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
    const good = await readFile(path, 'utf8');
    const sendsBefore = chain.state.sends;
    const corruptions = [
      ['empty', ''],
      ['truncated', good.slice(0, Math.floor(good.length / 2))],
      ['bad-json', '{not json'],
      ['non-object', '[]'],
      ['old-schema', JSON.stringify({ ...JSON.parse(good), schema: 'a9-v175-step-journal/1' })],
      ['wrong-step', JSON.stringify({ ...JSON.parse(good), step: 2 })],
      ['wrong-plan', JSON.stringify({ ...JSON.parse(good), planHash: 'ab'.repeat(32) })],
      ['wrong-sender', JSON.stringify({ ...JSON.parse(good), from: plan.roles.treasury })],
      ['missing-history', JSON.stringify({ ...JSON.parse(good), history: null })],
      ['bad-status', JSON.stringify({ ...JSON.parse(good), status: 'looks-good' })],
      ['missing-attempt-field', JSON.stringify({ ...JSON.parse(good), publicKeyHex: undefined })],
      ['tampered-boc', JSON.stringify({ ...JSON.parse(good), signedBocBase64: Buffer.from('tampered').toString('base64') })],
      ['tampered-ext-hash', JSON.stringify({ ...JSON.parse(good), externalMessageHashHex: 'cd'.repeat(32) })],
    ];
    const structuralOnly = new Set(['wrong-plan', 'wrong-sender', 'missing-attempt-field', 'tampered-boc', 'tampered-ext-hash']);
    for (const [label, content] of corruptions) {
      await writeFile(path, content, 'utf8');
      if (!structuralOnly.has(label)) {
        await assert.rejects(() => readJournal(stateDir, 1), (e) => e instanceof Error && e.exitCode === 5, `${label}: readJournal must throw`);
      } else {
        // structurally parseable JSON may still be rejected by the plan/attempt-aware layers below
        await readJournal(stateDir, 1).catch(() => {});
      }
      await assert.rejects(() => prepareStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir }), (e) => e.exitCode === 5, `${label}: prepare must stop`);
      await assert.rejects(() => recoverStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir }), (e) => e.exitCode === 5, `${label}: recover must stop`);
      await assert.rejects(() => submitSigned({ plan, signed, authorization, chain, stateDir, broadcast: true, now: NOW_MS, readFactsImpl, guardDir }), (e) => e.exitCode === 5, `${label}: submit must stop`);
    }
    assert.equal(chain.state.sends, sendsBefore, 'no sendBoc while the journal is corrupt');
    // journal path unreadable (directory instead of file -> EISDIR)
    await writeFile(path, good, 'utf8').catch(() => {});
    await import('node:fs/promises').then((fs) => fs.rm(path, { force: true }));
    await mkdir(path);
    await assert.rejects(() => readJournal(stateDir, 1), (e) => ['JOURNAL_UNREADABLE', 'JOURNAL_CORRUPT'].includes(e.code));
    await assert.rejects(() => prepareStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir }), (e) => e.exitCode === 5);
    // restore a valid journal before cleanup (directory removed by rm recursive)
  } finally { await cleanup(); }
});

test('P0-B: unreadable state/guard paths fail loudly (never treated as first run); recover after re-prepare sees only the archived attempt', async () => {
  const dirs = await makeDirs('a9-r3-io-');
  const chain = makeChain();
  const readFactsImpl = async () => factsAt(0);
  try {
    // stateDir is a regular file: journal path is ENOTDIR -> JOURNAL_UNREADABLE, not "missing".
    const fileAsDir = join(dirs.stateDir, 'not-a-dir');
    await writeFile(fileAsDir, 'x', 'utf8');
    await assert.rejects(() => prepareStep({ plan, stepNumber: 1, chain, stateDir: fileAsDir, now: NOW_MS, readFactsImpl, guardDir: dirs.guardDir }), (e) => ['JOURNAL_UNREADABLE', 'JOURNAL_CORRUPT'].includes(e.code) && e.exitCode === 5);
    await assert.rejects(() => recoverStep({ plan, stepNumber: 1, chain, stateDir: fileAsDir, now: NOW_MS, readFactsImpl, guardDir: dirs.guardDir }), (e) => ['JOURNAL_UNREADABLE', 'JOURNAL_CORRUPT'].includes(e.code) && e.exitCode === 5);
    // guardDir is a regular file: guard read path is ENOTDIR -> GUARD_UNREADABLE; no first-run fallback.
    const guardAsFile = join(dirs.guardDir, 'guard-file');
    await writeFile(guardAsFile, 'x', 'utf8');
    await assert.rejects(() => prepareStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now: NOW_MS, readFactsImpl, guardDir: guardAsFile }), (e) => e.exitCode === 5);
    assert.equal(chain.state.sends, 0);

    // After expired-safe re-prepare (new request, no new broadcast), recover must report not-attempted,
    // not throw about the archived attempt and never claim verified.
    const { signed: firstSigned } = await driveSubmit({ chain, stateDir: dirs.stateDir, guardDir: dirs.guardDir, readFactsImpl });
    chain.state.chainNow = { nowSec: firstSigned.timeout + 1000, seqno: MAINNET_SEQNO + 3 };
    const expiredNow = (firstSigned.timeout + 1000) * 1000;
    const safe = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now: expiredNow, readFactsImpl, guardDir: dirs.guardDir });
    assert.equal(safe.status, 'expired-safe-to-reprepare');
    await prepareStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now: expiredNow, readFactsImpl, guardDir: dirs.guardDir });
    const afterPrep = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now: expiredNow, readFactsImpl, guardDir: dirs.guardDir });
    assert.equal(afterPrep.verified, false);
    assert.equal(afterPrep.status, 'not-attempted');
    assert.equal(afterPrep.reprepareAllowed, false);
    assert.equal(afterPrep.exitCode, 3);
    // signing the new request is still allowed, and recover remains not-attempted until submit.
    const req2 = JSON.parse(await readFile(join(dirs.stateDir, 'step-1.journal.json'), 'utf8')).requestHash;
    const signed2 = await signRequest({ request: await prepareStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now: expiredNow, readFactsImpl, guardDir: dirs.guardDir }), plan, mnemonic: m1, now: expiredNow });
    assert.ok(signed2);
    const recAfterRePrep = await recoverStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now: expiredNow, readFactsImpl, guardDir: dirs.guardDir });
    assert.equal(recAfterRePrep.status, 'not-attempted');
  } finally { await dirs.cleanup(); }
});

test('P0-B: journal loss or stateDir switch cannot become a first run; guard preserves attempt and reconstruct is read-only', async () => {
  const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-switch-');
  const other = await makeDirs('a9-r3-other-');
  const chain = makeChain();
  const readFactsImpl = async () => factsAt(0);
  try {
    const { signed, authorization } = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl });
    const guard = await (await import('../lib/v175-exec-safe.mjs')).readGuard(guardDir, plan.planHash, 1);
    assert.equal(guard.attempts.length, 1);
    assert.equal(guard.attempts[0].externalMessageHashHex, signed.externalMessageHashHex);
    // Delete local journal: guard still blocks first-run prepare even in the SAME stateDir.
    const jpath = journalPath(stateDir, 1);
    await import('node:fs/promises').then((fs) => fs.rm(jpath));
    await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir }), 'EXTERNAL_ATTEMPT_RECORD_EXISTS');
    const recMissing = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir });
    assert.equal(recMissing.status, 'manual-review');
    assert.equal(recMissing.reprepareAllowed, false);
    assert.equal(recMissing.journalMissing, true);
    assert.equal(await readJournal(stateDir, 1), null, 'recover must not recreate a missing journal');
    // switch to a fresh stateDir: guard is global, prepare must still be blocked.
    await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir: other.stateDir, now: NOW_MS, readFactsImpl, guardDir }), 'EXTERNAL_ATTEMPT_RECORD_EXISTS');
    const recOther = await recoverStep({ plan, stepNumber: 1, chain, stateDir: other.stateDir, now: NOW_MS, readFactsImpl, guardDir });
    assert.equal(recOther.status, 'manual-review');
    // reconstruct is read-only: reports guard/missing journal/candidates, never writes
    const recon = await reconstructStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl, guardDir });
    assert.equal(recon.readOnly, true);
    assert.equal(recon.journal.exists, false);
    assert.equal(recon.guard.exists, true);
    assert.equal(recon.guard.attempts.length, 1);
    assert.equal(recon.assessment.status, 'manual-review');
    assert.equal(await readJournal(stateDir, 1), null);
    assert.equal(await readJournal(other.stateDir, 1), null);
    // Copy the original journal to a new stateDir: guard stateDir mismatch blocks prepare/recovery.
    const original = JSON.parse(await readFile(journalPath(other.stateDir, 1), 'utf8').catch(() => 'null')) || null;
    assert.equal(original, null);
    const backupJournal = { ...(await (async () => {
      // rebuild a valid accepted journal snapshot from the guard attempt to emulate a copied journal
      const g = guard.attempts[0];
      return {
        schema: 'a9-v175-step-journal/2', planHash: plan.planHash, step: 1, id: plan.steps[0].id, from: plan.steps[0].from,
        status: 'broadcast-accepted', attemptId: 1, history: [{ at: new Date().toISOString(), status: 'broadcast-accepted' }], previousAttempts: [],
        requestHash: g.requestHash, externalMessageHashHex: g.externalMessageHashHex, signedPayloadHashHex: g.signedPayloadHashHex,
        signedBocBase64: g.signedBocBase64, bocSha256: g.bocSha256, walletVersion: g.walletVersion, publicKeyHex: g.publicKeyHex,
        seqno: g.seqno, deployed: g.deployed, transferHashHex: g.transferHashHex, bodyHashHex: g.bodyHashHex,
        signedTimeout: g.signedTimeout, signedAt: g.signedAt, approvedBy: g.approvedBy, authorizationExpiresAt: g.authorizationExpiresAt,
        broadcastRequestedAt: g.broadcastRequestedAt, broadcastChainTimeSec: g.broadcastChainTimeSec, broadcastChainSeqno: g.broadcastChainSeqno,
        updatedAt: new Date().toISOString(),
      };
    })()) };
    await writeFile(journalPath(other.stateDir, 1), JSON.stringify(backupJournal), 'utf8');
    await rejectsCode(prepareStep({ plan, stepNumber: 1, chain, stateDir: other.stateDir, now: NOW_MS, readFactsImpl, guardDir }), 'GUARD_STATEDIR_MISMATCH');
    const recCopy = await recoverStep({ plan, stepNumber: 1, chain, stateDir: other.stateDir, now: NOW_MS, readFactsImpl, guardDir });
    assert.equal(recCopy.status, 'manual-review');
    assert.equal(recCopy.reprepareAllowed, false);
    // old stateDir with original guard still unusable without journal; never sends
    assert.equal(chain.state.sends, 1);
  } finally { await cleanup(); await other.cleanup(); }
});

test('P1-A: external hash exact match vs unique anchored field match; historical same-content tx never mistaken for current', async () => {
  const run = async (label, { txMutator, chainMutate, facts = factsAt(1), expected }) => {
    const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-p1a-');
    const chain = makeChain();
    try {
      const ctx = await driveSubmit({ chain, stateDir, guardDir, readFactsImpl: async () => factsAt(0) });
      const built = buildSuccessTxs(plan.steps[0], ctx.signed.externalMessageHashHex, { now: CHAIN_NOW + 1 });
      if (txMutator) txMutator(built);
      chain.addTxs(built.entries);
      if (chainMutate) chainMutate(chain, ctx);
      const rec = await recoverStep({ plan, stepNumber: 1, chain, stateDir, now: NOW_MS, readFactsImpl: async () => facts, guardDir });
      assert.equal(rec.status, expected, `${label}: ${rec.status}/${rec.classification} ${JSON.stringify(rec.reasons)}`);
      assert.equal(rec.verified, expected === 'receipt-verified', label);
      return { rec, ctx, chain, stateDir, guardDir };
    } finally { await cleanup(); }
  };
  await run('exact external hash + target + postconditions', { expected: 'receipt-verified' });
  await run('external hash normalization differs, unique anchored field match', {
    txMutator: (b) => { b.entries[0].tx.in_msg.hash = b64('ab'.repeat(32)); },
    expected: 'receipt-verified',
  });
  await run('external hash differs + a second tx after anchor (ambiguity)', {
    txMutator: (b) => {
      b.entries[0].tx.in_msg.hash = b64('ab'.repeat(32));
      const extra = structuredClone(b.entries[0].tx);
      extra.hash = b64('ac'.repeat(32)); extra.lt = '999999999999'; extra.now = CHAIN_NOW + 5;
      extra.out_msgs[0].hash = b64('ad'.repeat(32)); // different out -> not a field match, but post-anchor activity
      b.entries.push({ account: plan.steps[0].from, tx: extra });
    },
    expected: 'manual-review',
  });
  await run('historical same-content tx only (no current tx) is not current evidence', {
    txMutator: (b) => {
      // old same-field tx from before the anchor; no current tx exists and post-state is not reached
      b.entries[0].tx.in_msg.hash = b64('ab'.repeat(32));
      b.entries[0].tx.now = CHAIN_NOW - 7200; // well before anchor - skew
      b.entries[0].tx.lt = '500000000000';
    },
    facts: factsAt(0),
    expected: 'pending',
  });
  // historical old tx plus current field-match: current unique after anchor still verifies
  await run('old same-content tx before anchor does not block unique current tx', {
    txMutator: (b) => {
      const old = structuredClone(b.entries[0].tx);
      old.hash = b64('af'.repeat(32)); old.lt = '400000000000'; old.now = CHAIN_NOW - 7200;
      old.in_msg.hash = b64('ab'.repeat(32));
      b.entries.push({ account: plan.steps[0].from, tx: old });
      b.entries[0].tx.in_msg.hash = b64('ab'.repeat(32)); // current also normalization-different
    },
    expected: 'receipt-verified',
  });
});

test('P1-A: sender/target field integrity and direct helper semantics', async () => {
  const step = plan.steps[0];
  const intHash = expectedInternalHashForStep(step);
  const ext = '11'.repeat(32);
  const good = makeSenderTx(step, ext).tx;
  assert.equal(validateSenderTransaction(good, step, intHash).ok, true);
  const reject = (mutate, label) => {
    const tx = structuredClone(good); mutate(tx);
    const res = validateSenderTransaction(tx, step, intHash);
    assert.equal(res.ok, false, `${label} must be rejected`);
    assert.ok(res.reasons.length > 0, label);
  };
  reject((t) => { t.account = plan.roles.treasury; }, 'wrong account');
  reject((t) => { t.in_msg.destination = plan.roles.treasury; }, 'wrong in_msg destination');
  reject((t) => { t.description.type = 'int'; }, 'non-ord');
  reject((t) => { t.description.aborted = true; }, 'aborted');
  reject((t) => { t.description.compute_ph.exit_code = 1; }, 'exit code');
  reject((t) => { t.description.action.valid = false; }, 'action invalid');
  reject((t) => { t.description.action.result_code = 1; }, 'action result');
  reject((t) => { t.out_msgs[0].destination = plan.steps[3].to.raw; }, 'wrong out destination');
  reject((t) => { t.out_msgs[0].value = '1'; }, 'wrong out value');
  reject((t) => { t.out_msgs[0].bounce = !step.bounce; }, 'wrong bounce');
  reject((t) => { t.out_msgs[0].message_content.hash = b64('00'.repeat(32)); }, 'wrong body');
  reject((t) => { t.out_msgs[0].init_state = null; }, 'missing init');
  reject((t) => { t.out_msgs.push({ ...t.out_msgs[0], hash: b64('99'.repeat(32)) }); }, 'extra out');
  reject((t) => { t.description.action.success = false; }, 'action unsuccessful');
  // findInboundTransaction: exact wins; field-only requires explicit anchor and is refused without it
  const chainStub = { async transactionsV3({ account }) { return account === step.from ? [good] : []; } };
  const byExt = await findInboundTransaction(chainStub, step.from, ext, intHash, step);
  assert.equal(byExt.ok, true);
  assert.equal(byExt.matchedByExternal, true);
  const fieldOnly = await findInboundTransaction(chainStub, step.from, '33'.repeat(32), intHash, step);
  assert.equal(fieldOnly.ok, false);
  assert.equal(fieldOnly.ambiguous, true);
  const anchored = await findInboundTransaction(chainStub, step.from, '33'.repeat(32), intHash, step, { anchorSec: CHAIN_NOW });
  assert.equal(anchored.ok, true);
  assert.equal(anchored.matchedByOutMessageFields, true);
  assert.equal(anchored.matchedByExternal, false);
  // target: direct helper
  const target = makeTargetTx(step, '44'.repeat(32));
  const targetChain = { async transactionsV3({ account }) { return account === step.to.raw ? [target] : []; } };
  const tFound = await findTargetTransaction(targetChain, plan, step, b64('44'.repeat(32)));
  assert.equal(tFound.ok, true);
  target.description.compute_ph.exit_code = 2;
  assert.equal((await findTargetTransaction(targetChain, plan, step, b64('44'.repeat(32)))).ok, false);
});

test('P1-A: steps 2/5 require full downstream message chain; missing or invalid hop is pending/invalid, never verified', async () => {
  for (const stepNumber of [2, 5]) {
    const { stateDir, guardDir, cleanup } = await makeDirs(`a9-r3-ds${stepNumber}-`);
    const chain = makeChain();
    try {
      // drive to stepNumber by bypassing only receipt verification? build facts + pre-state directly is
      // complex; instead run the real flow up to stepNumber using the same fake per-step builder.
      let stage = 0;
      const readFactsImpl = async () => factsAt(stage);
      let ctx = null;
      for (let s = 1; s <= stepNumber; s += 1) {
        ctx = await driveSubmit({ stepNumber: s, chain, stateDir, guardDir, readFactsImpl, now: NOW_MS + s * 1000 });
        const built = buildSuccessTxs(plan.steps[s - 1], ctx.signed.externalMessageHashHex, { now: CHAIN_NOW + s });
        if (s < stepNumber) {
          chain.addTxs(built.entries);
          stage = s;
          const r = await verifyReceipt({ plan, stepNumber: s, chain, stateDir, signed: ctx.signed, now: () => NOW_MS + s * 1000, readFactsImpl, guardDir });
          assert.equal(r.verified, true, `setup step ${s}: ${JSON.stringify(r)}`);
        }
      }
      const step = plan.steps[stepNumber - 1];
      const built = buildSuccessTxs(step, ctx.signed.externalMessageHashHex, { now: CHAIN_NOW + stepNumber });
      // sender only: pending target
      chain.addTxs([built.entries[0]]);
      let rec = await recoverStep({ plan, stepNumber, chain, stateDir, now: NOW_MS + stepNumber * 1000, readFactsImpl, guardDir });
      assert.equal(rec.status, 'pending', `step ${stepNumber} sender only: ${JSON.stringify(rec)}`);
      // add target + first downstream hop (if any); for step5 second hop still missing -> pending downstream
      if (stepNumber === 2) {
        chain.addTxs([built.entries[1]]); // target master, no hop1 tx
        rec = await recoverStep({ plan, stepNumber, chain, stateDir, now: NOW_MS + stepNumber * 1000, readFactsImpl, guardDir });
        assert.equal(rec.status, 'pending', JSON.stringify(rec));
        assert.match(rec.pendingStage || '', /downstream:/);
        chain.addTxs([built.entries[2]]);
      } else {
        chain.addTxs([built.entries[1], built.entries[2]]); // target + ctrlWallet, no controller tx
        rec = await recoverStep({ plan, stepNumber, chain, stateDir, now: NOW_MS + stepNumber * 1000, readFactsImpl, guardDir });
        assert.equal(rec.status, 'pending', JSON.stringify(rec));
        assert.match(rec.pendingStage || '', /downstream:/);
        chain.addTxs([built.entries[3]]);
      }
      stage = stepNumber;
      const good = await recoverStep({ plan, stepNumber, chain, stateDir, now: NOW_MS + stepNumber * 1000, readFactsImpl, guardDir });
      assert.equal(good.status, 'receipt-verified', `step ${stepNumber}: ${JSON.stringify(good)}`);
      // invalid downstream execution: mutate the last hop for a fresh stateDir scenario is omitted here;
      // instead verify corrupting a hop in-place on a second attempt is rejected via direct validation below.
    } finally { await cleanup(); }
  }
  // Corrupted downstream hop (controllerWallet tx failed) for step5 must be invalid, not verified.
  {
    const { stateDir, guardDir, cleanup } = await makeDirs('a9-r3-dsbad-');
    const chain = makeChain();
    let stage = 0;
    const readFactsImpl = async () => factsAt(stage);
    try {
      for (let s = 1; s <= 5; s += 1) {
        const ctx = await driveSubmit({ stepNumber: s, chain, stateDir, guardDir, readFactsImpl, now: NOW_MS + s * 1000 });
        const built = buildSuccessTxs(plan.steps[s - 1], ctx.signed.externalMessageHashHex, { now: CHAIN_NOW + s });
        if (s < 5) {
          chain.addTxs(built.entries); stage = s;
          const r = await verifyReceipt({ plan, stepNumber: s, chain, stateDir, signed: ctx.signed, now: () => NOW_MS + s * 1000, readFactsImpl, guardDir });
          assert.equal(r.verified, true, `setup step ${s}: ${JSON.stringify(r)}`);
        } else {
          built.entries[2].tx.description.action.success = false; // controllerWallet hop invalid
          chain.addTxs(built.entries);
          const rec = await recoverStep({ plan, stepNumber: 5, chain, stateDir, now: NOW_MS + 5000, readFactsImpl, guardDir });
          assert.equal(rec.status, 'invalid', JSON.stringify(rec));
          assert.equal(rec.reprepareAllowed, false);
          assert.equal(rec.verified, false);
          const prep = prepareStep({ plan, stepNumber: 5, chain, stateDir, now: NOW_MS + 5000, readFactsImpl, guardDir });
          await rejectsCode(prep, 'STEP_ALREADY_ATTEMPTED');
        }
      }
    } finally { await cleanup(); }
  }
});
