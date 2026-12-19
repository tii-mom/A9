// P1-B CLI exit-code / JSON tests plus subprocess checks.  No network here:
// runCli's injectable chain/facts are fake fixtures; the subprocess cases hit
// only cached journal states (verified/invalid/corrupt) and never call RPC.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  plan, factsAt, makeChain, buildSuccessTxs, makeDirs, m1, CHAIN_NOW, MAINNET_SEQNO, normalizeTonAddress,
} from './v175-exec-round3-helpers.mjs';
import {
  runCli, readJournal, prepareStep, signRequest, authorizeSigned, submitSigned, verifyReceipt,
} from '../v175-mainnet-exec.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXEC = join(REPO, 'operations/v175-mainnet-exec.mjs');

async function setupCli() {
  const dirs = await makeDirs('a9-r3-cli-');
  const planPath = join(dirs.stateDir, 'fixture-plan.json');
  await writeFile(planPath, JSON.stringify(plan));
  const T0 = Math.floor(Date.now() / 1000);
  const chain = makeChain({ chainNow: { nowSec: T0, seqno: MAINNET_SEQNO } });
  let stage = 0;
  const readFactsImpl = async () => factsAt(stage);
  const outputs = [];
  async function cli(args, { extraEnv = {}, deps = {} } = {}) {
    const out = []; const err = [];
    const result = await runCli([...args, '--plan', planPath, '--state-dir', dirs.stateDir, '--guard-dir', dirs.guardDir], {
      stdout: (line = '') => out.push(String(line)),
      stderr: (line = '') => err.push(String(line)),
      env: { ...process.env, A9_EXEC_GUARD_DIR: dirs.guardDir, A9_WALLET_MNEMONIC: m1, ...extraEnv },
      deps: { createChain: () => chain, readFactsImpl, ...deps },
    });
    const stdout = out.join('\n');
    const stderr = err.join('\n');
    outputs.push({ args, result, stdout, stderr });
    return { ...result, stdout, stderr };
  }
  return {
    ...dirs, planPath, T0, chain, cli, T0_NOW: T0,
    setStage: (s) => { stage = s; }, readFactsImpl,
    files: { request: join(dirs.stateDir, 'step-1-request.json'), signed: join(dirs.stateDir, 'step-1-signed.json'), auth: join(dirs.stateDir, 'step-1-auth.json') },
    cleanup: dirs.cleanup,
  };
}

async function prepareSignAuthorizeCli(env, { step = 1, timeout = '3600' } = {}) {
  const prep = await env.cli(['prepare', '--step', String(step), '--json', '--out', env.files.request]);
  assert.equal(prep.exitCode, 0, prep.stderr + prep.stdout);
  const prepJson = JSON.parse(prep.stdout);
  assert.equal(prepJson.status, 'prepared');
  assert.equal(prepJson.verified, false);
  const signed = await env.cli(['sign', '--request', env.files.request, '--out', env.files.signed, '--json', '--timeout-seconds', timeout]);
  assert.equal(signed.exitCode, 0, signed.stderr + signed.stdout);
  const signedJson = JSON.parse(signed.stdout);
  assert.equal(signedJson.status, 'signed');
  assert.equal(signedJson.verified, false);
  const auth = await env.cli(['authorize', '--signed', env.files.signed, '--approved-by', 'owner-test', '--ttl-minutes', '30', '--out', env.files.auth, '--json']);
  assert.equal(auth.exitCode, 0, auth.stderr + auth.stdout);
  const authJson = JSON.parse(auth.stdout);
  assert.equal(authJson.status, 'authorized');
  assert.equal(authJson.verified, false);
  return { prepJson, signedJson, authJson };
}

test('P1-B: CLI prepare/sign/authorize/submit/receipt/recover/reconstruct emit JSON and distinct exit codes (happy path)', async () => {
  const env = await setupCli();
  try {
    // status --json is read-only and structured
    const status = await env.cli(['status', '--json']);
    assert.equal(status.exitCode, 0);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(statusJson.command, 'status');
    assert.equal(statusJson.completedSteps.length, 0);
    assert.equal(statusJson.steps[0].journalStatus, 'none');

    const { signedJson } = await prepareSignAuthorizeCli(env);
    const signed = JSON.parse(await readFile(env.files.signed, 'utf8'));
    assert.equal((await readJournal(env.stateDir, 1)).status, 'authorized');

    // submit without --broadcast is a usage error (non-zero, machine-readable with --json)
    const noBroadcast = await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--json']);
    assert.equal(noBroadcast.exitCode, 2);
    assert.equal(JSON.parse(noBroadcast.stdout).error.code, 'INVALID_ARGS');
    assert.equal(env.chain.state.sends, 0);

    // submit --broadcast: pure JSON stdout, exit 0 for its own operation, verified=false
    const submitted = await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--broadcast']);
    assert.equal(submitted.exitCode, 0, submitted.stderr + submitted.stdout);
    assert.ok(submitted.stdout.trim().startsWith('{'), 'submit stdout must be pure JSON (no plan banner)');
    const subJson = JSON.parse(submitted.stdout);
    assert.equal(subJson.status, 'broadcast-accepted');
    assert.equal(subJson.verified, false, 'broadcast accepted is NOT on-chain acceptance');
    assert.equal(subJson.command, 'submit');
    assert.equal(env.chain.state.sends, 1);

    // receipt before transactions: pending -> exit 3, never "ok"
    const pending = await env.cli(['receipt', '--step', '1', '--json']);
    assert.equal(pending.exitCode, 3, pending.stderr + pending.stdout);
    const pendingJson = JSON.parse(pending.stdout);
    assert.equal(pendingJson.verified, false);
    assert.equal(pendingJson.status, 'pending');
    assert.equal(pendingJson.command, 'receipt');

    // sender tx visible, target not yet: still pending exit 3
    const built = buildSuccessTxs(plan.steps[0], signed.externalMessageHashHex, { now: env.T0 + 1 });
    env.chain.addTxs([built.entries[0]]);
    const pending2 = await env.cli(['receipt', '--step', '1', '--json']);
    assert.equal(pending2.exitCode, 3);
    assert.equal(JSON.parse(pending2.stdout).status, 'pending');

    // target visible + post-state: verified -> exit 0, verified true
    env.chain.addTxs(built.entries.slice(1));
    env.setStage(1);
    const verified = await env.cli(['receipt', '--step', '1', '--json']);
    assert.equal(verified.exitCode, 0, verified.stderr + verified.stdout);
    const verifiedJson = JSON.parse(verified.stdout);
    assert.equal(verifiedJson.verified, true);
    assert.equal(verifiedJson.status, 'receipt-verified');
    assert.equal(verifiedJson.ok, true);
    assert.ok(verifiedJson.senderTx && verifiedJson.targetTx);

    // recover without --json still emits pure JSON; cached verified -> exit 0
    const rec = await env.cli(['recover', '--step', '1']);
    assert.equal(rec.exitCode, 0, rec.stderr + rec.stdout);
    assert.ok(rec.stdout.trim().startsWith('{'));
    const recJson = JSON.parse(rec.stdout);
    assert.equal(recJson.verified, true);
    assert.equal(recJson.status, 'receipt-verified');
    assert.equal(recJson.cached, true);
    assert.equal(recJson.exitCode, 0);

    // reconstruct always JSON and read-only; exit 0 (diagnostic, not verification)
    const recon = await env.cli(['reconstruct', '--step', '1']);
    assert.equal(recon.exitCode, 0, recon.stderr + recon.stdout);
    const reconJson = JSON.parse(recon.stdout);
    assert.equal(reconJson.readOnly, true);
    assert.equal(reconJson.journal.status, 'receipt-verified');
    assert.equal(reconJson.assessment.reprepareAllowed, false);

    const status2 = await env.cli(['status', '--json']);
    assert.equal(status2.exitCode, 0);
    assert.equal(JSON.parse(status2.stdout).steps[0].journalStatus, 'receipt-verified');
  } finally { await env.cleanup(); }
});

test('P1-B: submit-unknown exit 4; pending exit 3; proven expired exit 6; unknown RPC exit 4; state-only/invalid/manual-review exit 5', async () => {
  // (1) unknown broadcast -> receipt pending -> expired-safe-to-reprepare (exit 6) -> new prepare allowed
  {
    const env = await setupCli();
    try {
      env.chain.state.sendBehavior = 'throw';
      await prepareSignAuthorizeCli(env);
      const submitted = await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--broadcast']);
      assert.equal(submitted.exitCode, 4, submitted.stderr + submitted.stdout);
      const subJson = JSON.parse(submitted.stdout);
      assert.equal(subJson.status, 'broadcast-unknown');
      assert.equal(subJson.verified, false);
      assert.equal(subJson.command, 'submit');
      assert.equal(env.chain.state.sends, 1);
      const signed = JSON.parse(await readFile(env.files.signed, 'utf8'));

      const pending = await env.cli(['recover', '--step', '1', '--json']);
      assert.equal(pending.exitCode, 3);
      assert.equal(JSON.parse(pending.stdout).status, 'pending');

      env.chain.state.chainNow = { nowSec: signed.timeout + 1000, seqno: MAINNET_SEQNO + 3 };
      const safe = await env.cli(['recover', '--step', '1', '--json']);
      assert.equal(safe.exitCode, 6, safe.stderr + safe.stdout);
      const safeJson = JSON.parse(safe.stdout);
      assert.equal(safeJson.status, 'expired-safe-to-reprepare');
      assert.equal(safeJson.reprepareAllowed, true);
      assert.equal(safeJson.verified, false);

      const rePrep = await env.cli(['prepare', '--step', '1', '--json', '--out', env.files.request]);
      assert.equal(rePrep.exitCode, 0, rePrep.stderr + rePrep.stdout);
      const newReq = JSON.parse(rePrep.stdout);
      assert.notEqual(newReq.requestHash, signed.requestHash);
      assert.equal((await readJournal(env.stateDir, 1)).previousAttempts.length, 1);
    } finally { await env.cleanup(); }
  }
  // (2) unknown RPC -> exit 4, never ok
  {
    const env = await setupCli();
    try {
      await prepareSignAuthorizeCli(env);
      const sub = await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--broadcast']);
      assert.equal(sub.exitCode, 0);
      env.chain.state.failAccounts.add(normalizeTonAddress(plan.steps[0].from));
      const rec = await env.cli(['recover', '--step', '1', '--json']);
      assert.equal(rec.exitCode, 4, rec.stderr + rec.stdout);
      const recJson = JSON.parse(rec.stdout);
      assert.equal(recJson.status, 'unknown');
      assert.equal(recJson.verified, false);
      assert.equal(recJson.reprepareAllowed, false);
      const receipt = await env.cli(['receipt', '--step', '1', '--json']);
      assert.equal(receipt.exitCode, 4);
      assert.equal(JSON.parse(receipt.stdout).verified, false);
    } finally { await env.cleanup(); }
  }
  // (3) state-only evidence -> exit 5
  {
    const env = await setupCli();
    try {
      await prepareSignAuthorizeCli(env);
      await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--broadcast']);
      env.setStage(1); // postconditions pass, no tx evidence
      const rec = await env.cli(['recover', '--step', '1', '--json']);
      assert.equal(rec.exitCode, 5, rec.stderr + rec.stdout);
      const j = JSON.parse(rec.stdout);
      assert.equal(j.status, 'state-only');
      assert.equal(j.verified, false);
      const receipt = await env.cli(['receipt', '--step', '1', '--json']);
      assert.equal(receipt.exitCode, 5);
      assert.equal(JSON.parse(receipt.stdout).status, 'state-only');
    } finally { await env.cleanup(); }
  }
  // (4) invalid target execution -> exit 5
  {
    const env = await setupCli();
    try {
      await prepareSignAuthorizeCli(env);
      await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--broadcast']);
      const signed = JSON.parse(await readFile(env.files.signed, 'utf8'));
      const built = buildSuccessTxs(plan.steps[0], signed.externalMessageHashHex, { now: env.T0 + 1 });
      built.entries[1].tx.description.compute_ph.success = false;
      built.entries[1].tx.description.compute_ph.exit_code = 9;
      env.chain.addTxs(built.entries);
      env.setStage(1);
      const rec = await env.cli(['recover', '--step', '1', '--json']);
      assert.equal(rec.exitCode, 5, rec.stderr + rec.stdout);
      const j = JSON.parse(rec.stdout);
      assert.equal(j.status, 'invalid');
      assert.equal(j.verified, false);
      assert.equal(j.reprepareAllowed, false);
    } finally { await env.cleanup(); }
  }
  // (5) postcondition mismatch -> manual-review exit 5
  {
    const env = await setupCli();
    try {
      await prepareSignAuthorizeCli(env);
      await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--broadcast']);
      const signed = JSON.parse(await readFile(env.files.signed, 'utf8'));
      const built = buildSuccessTxs(plan.steps[0], signed.externalMessageHashHex, { now: env.T0 + 1 });
      env.chain.addTxs(built.entries);
      // post-state is reached but metadata differs from the plan: executed tx, unexpected postconditions
      const wrong = factsAt(1); wrong.master.metadataCellHash = '00'.repeat(32);
      env.setStage(1);
      const out = await runCli(['recover', '--step', '1', '--json', '--plan', env.planPath, '--state-dir', env.stateDir, '--guard-dir', env.guardDir], {
        stdout: () => {}, stderr: () => {},
        env: { ...process.env, A9_EXEC_GUARD_DIR: env.guardDir },
        deps: { createChain: () => env.chain, readFactsImpl: async () => wrong },
      });
      assert.equal(out.exitCode, 5, JSON.stringify(out));
      assert.equal(out.result.status, 'manual-review');
      assert.equal(out.result.verified, false);
      assert.equal(out.result.reprepareAllowed, false);
    } finally { await env.cleanup(); }
  }
});

test('P1-B: real CLI subprocess exit codes and pure-JSON output for cached/invalid/corrupt/reconstruct/usage', async () => {
  // Seed a verified journal + guard with the library/fake chain (no network).
  const T0 = Math.floor(Date.now() / 1000);
  const dirs = await makeDirs('a9-r3-sub-');
  const chain = makeChain({ chainNow: { nowSec: T0, seqno: MAINNET_SEQNO } });
  let stage = 0;
  const readFactsImpl = async () => factsAt(stage);
  const planPath = join(dirs.stateDir, 'fixture-plan.json');
  await writeFile(planPath, JSON.stringify(plan));
  try {
    const now = T0 * 1000;
    const request = await prepareStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now, readFactsImpl, guardDir: dirs.guardDir });
    const signed = await signRequest({ request, plan, mnemonic: m1, now });
    const auth = await authorizeSigned({ signed, plan, approvedBy: 'owner-test', now });
    const sub = await submitSigned({ plan, signed, authorization: auth, chain, stateDir: dirs.stateDir, broadcast: true, now, readFactsImpl, guardDir: dirs.guardDir });
    assert.equal(sub.status, 'broadcast-accepted');
    const built = buildSuccessTxs(plan.steps[0], signed.externalMessageHashHex, { now: T0 + 1 });
    chain.addTxs(built.entries);
    stage = 1;
    const receipt = await verifyReceipt({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, signed, readFactsImpl, guardDir: dirs.guardDir, now: () => now });
    assert.equal(receipt.verified, true);

    const baseArgs = ['--plan', planPath, '--state-dir', dirs.stateDir, '--guard-dir', dirs.guardDir];
    const spawnCli = (args, envExtra = {}) => spawnSync(process.execPath, [EXEC, ...args], {
      cwd: REPO, encoding: 'utf8', env: { ...process.env, A9_EXEC_GUARD_DIR: dirs.guardDir, ...envExtra }, timeout: 30000,
    });
    // verified cached recover -> exit 0, pure JSON, no RPC
    let r = spawnCli(['recover', '--step', '1', '--json', ...baseArgs]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(r.stderr, '');
    let j = JSON.parse(r.stdout);
    assert.equal(j.verified, true);
    assert.equal(j.cached, true);
    assert.equal(j.exitCode, 0);
    // without --json still pure JSON for recover
    r = spawnCli(['recover', '--step', '1', ...baseArgs]);
    assert.equal(r.status, 0);
    assert.ok(r.stdout.trim().startsWith('{'));
    assert.equal(JSON.parse(r.stdout).verified, true);
    // reconstruct -> exit 0, readOnly true
    r = spawnCli(['reconstruct', '--step', '1', ...baseArgs]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(JSON.parse(r.stdout).readOnly, true);
    assert.equal(JSON.parse(r.stdout).assessment.reprepareAllowed, false);

    // terminal invalid cached journal -> exit 5, verified false
    const invalidDir = await mkdtemp(join(tmpdir(), 'a9-r3-sub-invalid-'));
    try {
      const original = JSON.parse(await readFile(join(dirs.stateDir, 'step-1.journal.json'), 'utf8'));
      const inv = { ...original, status: 'invalid', classification: 'invalid-test', evidence: { reasons: ['unit-test invalid'] } };
      delete inv.receipt;
      await writeFile(join(invalidDir, 'step-1.journal.json'), JSON.stringify(inv), 'utf8');
      r = spawnCli(['recover', '--step', '1', '--json', '--plan', planPath, '--state-dir', invalidDir, '--guard-dir', dirs.guardDir]);
      assert.equal(r.status, 5, r.stderr + r.stdout);
      j = JSON.parse(r.stdout);
      assert.equal(j.status, 'invalid');
      assert.equal(j.verified, false);
      assert.equal(j.exitCode, 5);
    } finally { await rm(invalidDir, { recursive: true, force: true }); }

    // corrupt journal -> explicit JSON error, exit 5 (not treated as no journal/first run)
    const corruptDir = await mkdtemp(join(tmpdir(), 'a9-r3-sub-corrupt-'));
    try {
      await writeFile(join(corruptDir, 'step-1.journal.json'), '{truncated', 'utf8');
      r = spawnCli(['recover', '--step', '1', '--json', '--plan', planPath, '--state-dir', corruptDir, '--guard-dir', dirs.guardDir]);
      assert.equal(r.status, 5, r.stderr + r.stdout);
      j = JSON.parse(r.stdout);
      assert.equal(j.ok, false);
      assert.equal(j.verified, false);
      assert.equal(j.error.code, 'JOURNAL_CORRUPT');
      assert.equal(j.exitCode, 5);
    } finally { await rm(corruptDir, { recursive: true, force: true }); }

    // invalid args / unknown command -> exit 2 with JSON error when --json
    r = spawnCli(['recover', '--step', '9', '--json', ...baseArgs]);
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.equal(JSON.parse(r.stdout).error.code, 'INVALID_ARGS');
    r = spawnCli(['nonsense', '--json', ...baseArgs]);
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.equal(JSON.parse(r.stdout).error.code, 'UNKNOWN_COMMAND');
    // help exits 0
    r = spawnCli(['help']);
    assert.equal(r.status, 0);
  } finally { await dirs.cleanup(); }
});

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

test('F-01: re-sign and re-authorize check journal/guard/lock BEFORE signing or writing --out', async () => {
  const env = await setupCli();
  try {
    await prepareSignAuthorizeCli(env);
    const originalSignedBytes = await readFile(env.files.signed);
    const originalSignedHash = sha256(originalSignedBytes);
    const originalAuthBytes = await readFile(env.files.auth);
    const originalAuthHash = sha256(originalAuthBytes);

    // Already authorized: re-sign must reject (exit 5), never call signer, never overwrite file
    let signerCalls = 0;
    const resignAuth = await env.cli(
      ['sign', '--request', env.files.request, '--out', env.files.signed, '--json'],
      { deps: { signRequestImpl: async () => { signerCalls += 1; throw new Error('must not be called'); } } },
    );
    assert.equal(resignAuth.exitCode, 5, resignAuth.stderr + resignAuth.stdout);
    assert.equal(JSON.parse(resignAuth.stdout).error.code, 'STEP_ALREADY_AUTHORIZED');
    assert.equal(signerCalls, 0);
    assert.equal(sha256(await readFile(env.files.signed)), originalSignedHash);

    // Already authorized: re-authorize must reject (exit 5), never call authorizer, never overwrite file
    let authorizerCalls = 0;
    const reauth = await env.cli(
      ['authorize', '--signed', env.files.signed, '--approved-by', 'owner-2', '--out', env.files.auth, '--json'],
      { deps: { authorizeSignedImpl: async () => { authorizerCalls += 1; throw new Error('must not be called'); } } },
    );
    assert.equal(reauth.exitCode, 5, reauth.stderr + reauth.stdout);
    assert.equal(JSON.parse(reauth.stdout).error.code, 'STEP_ALREADY_AUTHORIZED');
    assert.equal(authorizerCalls, 0);
    assert.equal(sha256(await readFile(env.files.auth)), originalAuthHash);

    // Broadcast the step
    const submitted = await env.cli(['submit', '--signed', env.files.signed, '--authorization', env.files.auth, '--broadcast']);
    assert.equal(submitted.exitCode, 0, submitted.stderr + submitted.stdout);

    // After broadcast: re-sign rejected (exit 5), 0 signer calls, signed file SHA-256 unchanged
    const resignAfter = await env.cli(
      ['sign', '--request', env.files.request, '--out', env.files.signed, '--json'],
      { deps: { signRequestImpl: async () => { signerCalls += 1; throw new Error('must not be called'); } } },
    );
    assert.equal(resignAfter.exitCode, 5, resignAfter.stderr + resignAfter.stdout);
    assert.equal(JSON.parse(resignAfter.stdout).error.code, 'STEP_ALREADY_ATTEMPTED');
    assert.equal(signerCalls, 0);
    assert.equal(sha256(await readFile(env.files.signed)), originalSignedHash);

    // After broadcast: re-authorize rejected (exit 5), 0 authorizer calls, auth file SHA-256 unchanged
    const reauthAfter = await env.cli(
      ['authorize', '--signed', env.files.signed, '--approved-by', 'owner-2', '--out', env.files.auth, '--json'],
      { deps: { authorizeSignedImpl: async () => { authorizerCalls += 1; throw new Error('must not be called'); } } },
    );
    assert.equal(reauthAfter.exitCode, 5, reauthAfter.stderr + reauthAfter.stdout);
    assert.equal(JSON.parse(reauthAfter.stdout).error.code, 'JOURNAL_NOT_SIGNED');
    assert.equal(authorizerCalls, 0);
    assert.equal(sha256(await readFile(env.files.auth)), originalAuthHash);

    // Real CLI subprocess: re-sign after broadcast returns exit 5 and leaves signed file untouched
    const sub = spawnSync(
      process.execPath,
      [EXEC, 'sign', '--request', env.files.request, '--out', env.files.signed, '--json',
        '--plan', env.planPath, '--state-dir', env.stateDir, '--guard-dir', env.guardDir],
      { cwd: REPO, encoding: 'utf8', env: { ...process.env, A9_EXEC_GUARD_DIR: env.guardDir, A9_WALLET_MNEMONIC: m1 }, timeout: 30000 },
    );
    assert.equal(sub.status, 5, sub.stderr + sub.stdout);
    assert.equal(JSON.parse(sub.stdout).error.code, 'STEP_ALREADY_ATTEMPTED');
    assert.equal(sha256(await readFile(env.files.signed)), originalSignedHash);
  } finally { await env.cleanup(); }
});

test('F-01: unsafe --out targets are rejected before signing, authorizing, or writing', async () => {
  const env = await setupCli();
  try {
    const prep = await env.cli(['prepare', '--step', '1', '--json', '--out', env.files.request]);
    assert.equal(prep.exitCode, 0, prep.stderr + prep.stdout);

    const linkTarget = join(env.stateDir, 'real-target.json');
    const linkPath = join(env.stateDir, 'link-signed.json');
    await writeFile(linkTarget, '{"keep":true}\n', 'utf8');
    await symlink(linkTarget, linkPath);

    const unsafeSignTargets = [
      linkPath,
      join(env.stateDir, 'step-1.journal.json'),
      join(env.stateDir, 'step-1.guard.json'),
      join(env.stateDir, 'step-1.lock'),
      join(env.guardDir, 'inside-guard-signed.json'),
      join(env.stateDir, 'step-2-signed.json'),
      join(env.stateDir, 'step-1-auth.json'),
      env.files.request,
      env.planPath,
    ];

    let signerCalls = 0;
    for (const target of unsafeSignTargets) {
      const r = await env.cli(
        ['sign', '--request', env.files.request, '--out', target, '--json'],
        { deps: { signRequestImpl: async () => { signerCalls += 1; throw new Error('must not be called'); } } },
      );
      assert.equal(r.exitCode, 2, `expected exit 2 for ${target}, got ${r.exitCode}: ${r.stderr}${r.stdout}`);
      assert.equal(JSON.parse(r.stdout).error.code, 'UNSAFE_ARTIFACT_PATH', target);
    }
    assert.equal(signerCalls, 0);
    assert.equal(await readFile(linkTarget, 'utf8'), '{"keep":true}\n');
  } finally { await env.cleanup(); }
});
