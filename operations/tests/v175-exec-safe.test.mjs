// Unit tests for round-3 executor safety primitives + a two-OS-process submit race.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostname } from 'node:os';
import {
  acquireStepLock, readGuard, writeGuardFile, guardPath, atomicWriteJson,
  assertSafeArtifactPath, validateJournalStructure, journalCoversGuard, sha256Hex,
  GUARD_SCHEMA, LOCK_SCHEMA, JOURNAL_SCHEMA,
} from '../lib/v175-exec-safe.mjs';
import {
  plan, factsAt, makeChain, m1, CHAIN_NOW, NOW_MS, MAINNET_SEQNO, makeDirs,
} from './v175-exec-round3-helpers.mjs';
import { prepareStep, signRequest, authorizeSigned, readJournal } from '../v175-mainnet-exec.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXEC_URL = pathToFileURL(join(REPO, 'operations/v175-mainnet-exec.mjs')).href;
const SAFE_URL = pathToFileURL(join(REPO, 'operations/lib/v175-exec-safe.mjs')).href;

async function lockPath(guardDir, planHash, step) {
  const { guardLockPath } = await import('../lib/v175-exec-safe.mjs');
  return guardLockPath(guardDir, planHash, step);
}

test('lock: live/foreign/corrupt locks are never auto-broken; dead local pid is archived with evidence; elapsed time alone does nothing', async () => {
  const gdir = await mkdtemp(join(tmpdir(), 'a9-r3-lock-'));
  const ph = 'ab'.repeat(32);
  try {
    const lp = await lockPath(gdir, ph, 1);
    // hold a lock in this process
    const held = await acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'submit' });
    await assert.rejects(() => acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'submit' }), (e) => e.code === 'CONCURRENT_SUBMIT' && e.exitCode === 5);
    await assert.rejects(() => acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'prepare' }), (e) => e.code === 'CONCURRENT_OPERATION' && e.exitCode === 5);
    const rec = JSON.parse(await readFile(lp, 'utf8'));
    assert.equal(rec.schema, LOCK_SCHEMA);
    assert.equal(rec.pid, process.pid);
    assert.equal((await stat(lp)).mode & 0o777, 0o600);
    await held.release();
    assert.equal(await readFile(lp, 'utf8').catch(() => null), null);

    // foreign host: must never be broken regardless of age
    const foreign = { schema: LOCK_SCHEMA, pid: 12345, host: 'some-other-host', nonce: 'n1', planHash: ph, step: 1, command: 'submit', acquiredAt: '2000-01-01T00:00:00.000Z' };
    await writeFile(lp, JSON.stringify(foreign), 'utf8');
    await assert.rejects(() => acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'submit' }), (e) => e.code === 'LOCK_HELD_FOREIGN_HOST' && e.exitCode === 5);
    assert.ok(JSON.parse(await readFile(lp, 'utf8')).host === 'some-other-host');

    // corrupt locks: empty, bad JSON, malformed schema
    for (const content of ['', '{bad', JSON.stringify({ schema: LOCK_SCHEMA, pid: 0 })]) {
      await writeFile(lp, content, 'utf8');
      await assert.rejects(() => acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'submit' }), (e) => e.code === 'LOCK_CORRUPT' && e.exitCode === 5);
      assert.equal(await readFile(lp, 'utf8'), content, 'corrupt lock must be left for manual inspection');
    }

    // stale (dead PID) lock with an ancient timestamp is archived and reclaimed
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
    const deadPid = child.pid;
    const stale = { schema: LOCK_SCHEMA, pid: deadPid, host: hostname(), nonce: 'stale-nonce', planHash: ph, step: 1, command: 'submit', acquiredAt: '2000-01-01T00:00:00.000Z' };
    await writeFile(lp, JSON.stringify(stale), 'utf8');
    const reclaimed = await acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'submit' });
    const files = await readdir(gdir);
    const archived = files.filter((f) => f.startsWith(`${ph}-step-1.lock.stale-`));
    assert.equal(archived.length, 1, 'stale lock must be archived as evidence');
    assert.equal(JSON.parse(await readFile(join(gdir, archived[0]), 'utf8')).nonce, 'stale-nonce');
    await reclaimed.release();
  } finally { await rm(gdir, { recursive: true, force: true }); }
});

test('lock: real concurrent OS process is excluded until it dies; its stale lock is then archived', async () => {
  const gdir = await mkdtemp(join(tmpdir(), 'a9-r3-lockproc-'));
  const ph = 'cd'.repeat(32);
  let child;
  try {
    const script = `
      import { acquireStepLock } from ${JSON.stringify(SAFE_URL)};
      const held = await acquireStepLock({ guardDir: process.argv[1], planHash: process.argv[2], step: 1, command: 'submit' });
      console.log('LOCKED');
      setInterval(() => {}, 1000);
    `;
    child = spawn(process.execPath, ['--input-type=module', '-e', script, gdir, ph], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolveReady, rejectReady) => {
      let buf = '';
      child.stdout.on('data', (d) => { buf += d.toString(); if (buf.includes('LOCKED')) resolveReady(); });
      child.on('exit', (code) => rejectReady(new Error(`child exited early ${code}`)));
      setTimeout(() => rejectReady(new Error('child did not acquire lock in time')), 15000);
    });
    await assert.rejects(() => acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'submit' }), (e) => e.code === 'CONCURRENT_SUBMIT');
    // elapsed time doesn't help: a fresh timestamp is not needed because live PID blocks
    child.kill('SIGKILL');
    await new Promise((r) => child.on('exit', r));
    const held = await acquireStepLock({ guardDir: gdir, planHash: ph, step: 1, command: 'submit' });
    const stale = (await readdir(gdir)).filter((f) => f.includes('.stale-'));
    assert.equal(stale.length, 1);
    await held.release();
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(gdir, { recursive: true, force: true });
  }
});

test('guard/journal helpers: corrupt guard fails closed; global guard coverage rejects a missing or different stateDir journal', async () => {
  const gdir = await mkdtemp(join(tmpdir(), 'a9-r3-guard-'));
  const ph = 'ef'.repeat(32);
  try {
    assert.equal(await readGuard(gdir, ph, 1), null);
    await writeFile(guardPath(gdir, ph, 1), '{not json', 'utf8');
    await assert.rejects(() => readGuard(gdir, ph, 1), (e) => e.code === 'GUARD_CORRUPT' && e.exitCode === 5);
    await writeFile(guardPath(gdir, ph, 1), '', 'utf8');
    await assert.rejects(() => readGuard(gdir, ph, 1), (e) => e.code === 'GUARD_CORRUPT');
    const badSchema = { schema: GUARD_SCHEMA, planHash: ph, step: 1, from: 'x', attempts: [{ attemptId: 1 }] };
    await writeFile(guardPath(gdir, ph, 1), JSON.stringify(badSchema), 'utf8');
    await assert.rejects(() => readGuard(gdir, ph, 1), (e) => e.code === 'GUARD_CORRUPT');
    // valid guard with one attempt
    const attempt = {
      attemptId: 1, externalMessageHashHex: '11'.repeat(32), signedPayloadHashHex: '22'.repeat(32),
      signedBocBase64: 'AAAA', bocSha256: sha256Hex(Buffer.from('AAAA', 'base64')), stateDir: '/tmp/old-state',
    };
    await writeGuardFile(gdir, ph, 1, { schema: GUARD_SCHEMA, planHash: ph, step: 1, from: 'EQx', attempts: [attempt] });
    const guard = await readGuard(gdir, ph, 1);
    assert.equal(guard.attempts.length, 1);
    assert.equal(journalCoversGuard(null, guard).ok, false);
    assert.equal(journalCoversGuard({ attemptId: 0, previousAttempts: [] }, guard).ok, false);
    assert.equal(journalCoversGuard({ attemptId: 1, externalMessageHashHex: '11'.repeat(32), previousAttempts: [] }, guard).ok, true);
    assert.equal(journalCoversGuard({ attemptId: 2, externalMessageHashHex: '33'.repeat(32), previousAttempts: [{ attemptId: 1, externalMessageHashHex: '11'.repeat(32) }] }, guard).ok, true);
    assert.equal(journalCoversGuard({ attemptId: 2, externalMessageHashHex: '33'.repeat(32), previousAttempts: [] }, guard).ok, false);
  } finally { await rm(gdir, { recursive: true, force: true }); }
});

test('journal structure/artifact path: unsafe outputs inside tracked repo are refused; atomic writes are 0600 and leave no temp files', async () => {
  assert.throws(() => assertSafeArtifactPath(REPO, join(REPO, 'docs', 'signed.json')), (e) => e.code === 'UNSAFE_ARTIFACT_PATH');
  assert.throws(() => assertSafeArtifactPath(REPO, join(REPO, 'operations', 'journal.json')), (e) => e.code === 'UNSAFE_ARTIFACT_PATH');
  assert.doesNotThrow(() => assertSafeArtifactPath(REPO, join(REPO, 'output', 'r3-artifact-test.json')));
  const ext = await mkdtemp(join(tmpdir(), 'a9-r3-art-'));
  try {
    const target = join(ext, 'x.json');
    await atomicWriteJson(target, { a: 1 }, 0o600);
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    assert.equal((await readdir(ext)).some((f) => f.includes('.tmp-')), false);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { a: 1 });
    await assert.rejects(() => atomicWriteJson(join(ext, 'no-such-dir', 'x.json'), { a: 1 }).then(() => { throw Object.assign(new Error('unexpected'), { code: 'UNEXPECTED_OK' }); }), () => true);
    // corrupt journal structure fails closed
    for (const bad of [null, {}, { schema: 'old/1' }, { schema: JOURNAL_SCHEMA, step: 1 }]) {
      assert.throws(() => validateJournalStructure(bad, { step: 1 }), (e) => e.exitCode === 5);
    }
  } finally { await rm(ext, { recursive: true, force: true }); }
});

test('two real OS processes submitting the same signed message: exactly one sendBoc, one accepted process, one lock rejection', async () => {
  const dirs = await makeDirs('a9-r3-race-');
  const T0 = Math.floor(Date.now() / 1000);
  const now = T0 * 1000;
  const chain = makeChain({ chainNow: { nowSec: T0, seqno: MAINNET_SEQNO } });
  const readFactsImpl = async () => factsAt(0);
  try {
    const request = await prepareStep({ plan, stepNumber: 1, chain, stateDir: dirs.stateDir, now, readFactsImpl, guardDir: dirs.guardDir });
    const signed = await signRequest({ request, plan, mnemonic: m1, now });
    const authorization = await authorizeSigned({ signed, plan, approvedBy: 'owner-test', now });
    const files = {
      planPath: join(dirs.stateDir, 'plan.json'), signedPath: join(dirs.stateDir, 'signed.json'),
      authPath: join(dirs.stateDir, 'auth.json'), factsPath: join(dirs.stateDir, 'facts.json'),
      sendsFile: join(dirs.stateDir, 'sends.log'), stateDir: dirs.stateDir, guardDir: dirs.guardDir,
      nowSec: T0, seqno: MAINNET_SEQNO, nowMs: now,
    };
    await writeFile(files.planPath, JSON.stringify(plan));
    await writeFile(files.signedPath, JSON.stringify(signed));
    await writeFile(files.authPath, JSON.stringify(authorization));
    await writeFile(files.factsPath, JSON.stringify(factsAt(0)));
    const childScript = join(dirs.stateDir, 'race-child.mjs');
    await writeFile(childScript, `
      import { readFile, appendFile } from 'node:fs/promises';
      import { submitSigned } from ${JSON.stringify(EXEC_URL)};
      const cfg = JSON.parse(process.argv[2]);
      const plan = JSON.parse(await readFile(cfg.planPath, 'utf8'));
      const signed = JSON.parse(await readFile(cfg.signedPath, 'utf8'));
      const authorization = JSON.parse(await readFile(cfg.authPath, 'utf8'));
      const facts = JSON.parse(await readFile(cfg.factsPath, 'utf8'));
      const chain = {
        async sendBoc() { await appendFile(cfg.sendsFile, 'send\\n'); await new Promise((r) => setTimeout(r, 600)); return { ok: true, result: { hash: 'race-mock' } }; },
        async chainTime() { return { nowSec: cfg.nowSec, seqno: cfg.seqno }; },
      };
      try {
        const res = await submitSigned({ plan, signed, authorization, chain, stateDir: cfg.stateDir, broadcast: true, now: cfg.nowMs, readFactsImpl: async () => facts, guardDir: cfg.guardDir });
        console.log(JSON.stringify({ ok: true, status: res.status }));
      } catch (error) {
        console.log(JSON.stringify({ ok: false, code: error.code || 'ERROR', exitCode: error.exitCode || null }));
        process.exitCode = 1;
      }
    `, 'utf8');
    const runChild = () => new Promise((resolveRun) => {
      const child = spawn(process.execPath, [childScript, JSON.stringify(files)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { err += d.toString(); });
      child.on('exit', (code) => resolveRun({ code, out, err }));
    });
    const [a, b] = await Promise.all([runChild(), runChild()]);
    const sends = (await readFile(files.sendsFile, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
    assert.equal(sends.length, 1, `exactly one sendBoc across two OS processes; a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);
    const parsed = [a, b].map((r) => { try { return JSON.parse(r.out.trim().split('\n').pop()); } catch { return null; } });
    const accepted = parsed.filter((p) => p?.ok === true && p.status === 'broadcast-accepted');
    const rejected = parsed.filter((p) => p?.ok === false);
    assert.equal(accepted.length, 1, `one accepted: ${JSON.stringify(parsed)}`);
    assert.equal(rejected.length, 1, `one rejected: ${JSON.stringify(parsed)}`);
    assert.ok(['CONCURRENT_SUBMIT', 'DUPLICATE_BROADCAST_BLOCKED'].includes(rejected[0].code), rejected[0].code);
    const j = await readJournal(dirs.stateDir, 1);
    assert.equal(j.status, 'broadcast-accepted');
    const guard = await readGuard(dirs.guardDir, plan.planHash, 1);
    assert.equal(guard.attempts.length, 1, 'only one attempt may be recorded/sent');
  } finally { await dirs.cleanup(); }
});
