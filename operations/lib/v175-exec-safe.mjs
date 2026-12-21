// Round-3 (third independent acceptance) safety primitives for the mainnet
// five-step executor: strict journal parsing/transitions, durable atomic writes,
// crash-safe locks (never broken by elapsed time alone) and a plan/step-wide
// attempt guard that survives stateDir switching or journal deletion.
//
// This module is deliberately dependency-free (Node stdlib only) so it can be
// unit-tested and reviewed independently from the TON/TVM plumbing.
import { createHash } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, chmod, open, unlink, link, lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute, basename } from 'node:path';
import { homedir, hostname } from 'node:os';

export const JOURNAL_SCHEMA = 'a9-v175-step-journal/2';
export const GUARD_SCHEMA = 'a9-v175-step-guard/1';
export const LOCK_SCHEMA = 'a9-v175-step-lock/1';
export const EXEC_RESULT_SCHEMA = 'a9-v175-exec-cli-result/1';

// Journal statuses.  Only `receipt-verified` means the step is complete.
export const JOURNAL_STATUSES = Object.freeze([
  'prepared', 'signed', 'authorized',
  'broadcast-starting', 'broadcast-unknown', 'broadcast-accepted',
  'pending', 'unknown', 'state-only', 'invalid', 'manual-review',
  'expired-unconfirmed', 'expired-safe-to-reprepare',
  'receipt-verified',
]);
export const PRE_ATTEMPT_STATUSES = Object.freeze(['prepared', 'signed', 'authorized']);
export const BROADCAST_ATTEMPT_STATUSES = Object.freeze(['broadcast-starting', 'broadcast-unknown', 'broadcast-accepted']);
export const EVIDENCE_STATUSES = Object.freeze([
  'pending', 'unknown', 'state-only', 'invalid', 'manual-review',
  'expired-unconfirmed', 'expired-safe-to-reprepare', 'receipt-verified',
]);
export const TERMINAL_EVIDENCE_STATUSES = Object.freeze(['invalid', 'manual-review', 'receipt-verified']);
// Statuses from which prepareStep may create a new request.  Nothing that has
// any recorded/in-flight broadcast attempt is allowed (except the narrowly
// proven `expired-safe-to-reprepare` state produced by recovery).
export const PREPARE_ALLOWED_STATUSES = Object.freeze([
  'prepared', 'signed', 'authorized', 'expired-safe-to-reprepare',
  // Evidence states without a sender transaction may be retried only if the
  // evidence engine explicitly allowed reprepare; others are not listed.
]);
// Statuses that block any new prepare/sign/authorize.  Kept explicit so new
// statuses cannot silently become reprepare-eligible by omission.
export const REPREPARE_BLOCKED_STATUSES = Object.freeze([
  'broadcast-starting', 'broadcast-unknown', 'broadcast-accepted',
  'pending', 'unknown', 'state-only', 'invalid', 'manual-review',
  'expired-unconfirmed', 'receipt-verified',
]);

export const EXIT_CODES = Object.freeze({
  OK: 0,
  EXEC_ERROR: 2,
  PENDING: 3,
  UNKNOWN: 4,
  MANUAL_REVIEW: 5,
  EXPIRED_SAFE: 6,
});

/**
 * `exitCode` defaults to 2 (usage/input/execution error).  Integrity failures
 * (corrupt journal/guard/lock, tampered attempt) pass 5 so a wrapper can tell
 * "stop and inspect manually" from ordinary argument errors.
 */
export class ExecError extends Error {
  constructor(code, message, exitCode = EXIT_CODES.EXEC_ERROR) {
    super(message);
    this.name = 'ExecError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function fail(code, message, exitCode = EXIT_CODES.EXEC_ERROR) {
  throw new ExecError(code, message, exitCode);
}

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
export const isHex64 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
export const isIsoTimestamp = (value) => typeof value === 'string' && value.length >= 10 && !Number.isNaN(Date.parse(value));

export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Durable atomic JSON write: unique temp file, fsync file data, chmod, rename
 * over target, fsync parent directory (best effort).  Directory mode 0700 and
 * file mode 0600 by default — signed BOCs and journals are secret-equivalent
 * until expiry.
 */
export async function atomicWriteJson(path, value, mode = 0o600) {
  const abs = resolve(path);
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      fail('UNSAFE_ARTIFACT_PATH', `refusing to overwrite symbolic link target: ${abs}`, EXIT_CODES.EXEC_ERROR);
    }
  } catch (error) {
    if (error instanceof ExecError) throw error;
    if (error.code !== 'ENOENT') throw error;
  }
  const dir = dirname(abs);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { await chmod(dir, 0o700); } catch { /* parent dirs outside our control may be read-only */ }
  const tmp = `${abs}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  let handle = null;
  try {
    handle = await open(tmp, 'wx', mode);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(tmp, mode);
    await rename(tmp, resolve(path));
    try {
      const dirHandle = await open(dir, 'r');
      try { await dirHandle.sync(); } finally { await dirHandle.close(); }
    } catch { /* directory fsync not supported everywhere; file fsync+rename is the critical part */ }
  } catch (error) {
    if (handle) { try { await handle.close(); } catch { /* ignore */ } }
    try { await unlink(tmp); } catch { /* ignore */ }
    throw error;
  }
}

/** Refuse to write signed material/authorization into a git-tracked working tree. */
export function assertSafeArtifactPath(repoRoot, target, { allowStateDir = null } = {}) {
  const abs = resolve(target);
  const repo = resolve(repoRoot);
  if (!isInside(repo, abs)) return;
  const rel = relative(repo, abs).split('\\').join('/');
  // Only the git-ignored `output/` tree is acceptable inside the repository.
  if (rel === 'output' || rel.startsWith('output/')) return;
  if (allowStateDir && isInside(allowStateDir, abs)) {
    // stateDir itself must be outside tracked tree or under output; checked by caller
    const srel = relative(repo, resolve(allowStateDir)).split('\\').join('/');
    if (srel === 'output' || srel.startsWith('output/')) return;
  }
  fail('UNSAFE_ARTIFACT_PATH', `refusing to write signed/authorization material inside tracked repository path: ${abs}; use output/ (gitignored) or a path outside the repository`, EXIT_CODES.EXEC_ERROR);
}

/** Resolve a path canonically even when the leaf (or trailing directories) do not yet exist. */
async function canonicalPath(target) {
  const abs = resolve(target);
  let current = abs;
  const tail = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return abs;
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Guard `--out` for prepare/sign/authorize against overwriting critical evidence,
 * journals, guards, locks, symlinks, input files, or another step's artifact.
 */
export async function assertSafeStepOutputPath(repoRoot, target, {
  stateDir = null, guardDir = null, step = null, kind = null, forbidPaths = [],
} = {}) {
  const abs = resolve(target);
  assertSafeArtifactPath(repoRoot, abs, { allowStateDir: stateDir });
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      fail('UNSAFE_ARTIFACT_PATH', `refusing to write output to symbolic link: ${abs}`, EXIT_CODES.EXEC_ERROR);
    }
    if (st.isDirectory()) {
      fail('UNSAFE_ARTIFACT_PATH', `output path is a directory, not a file: ${abs}`, EXIT_CODES.EXEC_ERROR);
    }
  } catch (error) {
    if (error instanceof ExecError) throw error;
    if (error.code !== 'ENOENT') {
      fail('UNSAFE_ARTIFACT_PATH', `cannot inspect output path ${abs}: ${error.code || error.message}`, EXIT_CODES.EXEC_ERROR);
    }
  }
  const canon = await canonicalPath(abs);
  const canonRepo = await canonicalPath(repoRoot);
  assertSafeArtifactPath(canonRepo, canon, { allowStateDir: stateDir ? await canonicalPath(stateDir) : null });
  const base = basename(canon);
  if (/\.journal\.json$/i.test(base) || /\.guard\.json$/i.test(base) || /\.lock(\.stale-.*)?$/i.test(base)) {
    fail('UNSAFE_ARTIFACT_PATH', `refusing to overwrite journal/guard/lock file: ${abs}`, EXIT_CODES.EXEC_ERROR);
  }
  if (guardDir) {
    const canonGuard = await canonicalPath(guardDir);
    if (isInside(resolveGuardDir(guardDir), abs) || isInside(canonGuard, canon)) {
      fail('UNSAFE_ARTIFACT_PATH', `refusing to write artifact inside guard directory: ${abs}`, EXIT_CODES.EXEC_ERROR);
    }
  }
  for (const forbidden of forbidPaths) {
    if (!forbidden) continue;
    const fAbs = resolve(forbidden);
    const fCanon = await canonicalPath(fAbs);
    if (abs === fAbs || canon === fCanon) {
      fail('UNSAFE_ARTIFACT_PATH', `refusing to overwrite input/plan file: ${abs}`, EXIT_CODES.EXEC_ERROR);
    }
  }
  if (stateDir) {
    const canonState = await canonicalPath(stateDir);
    if (isInside(canonState, canon)) {
      const match = /^step-([1-5])-(request|signed|authorization|auth)\.json$/i.exec(base);
      if (match) {
        const fileStep = Number(match[1]);
        const fileKind = match[2].toLowerCase() === 'auth' ? 'authorization' : match[2].toLowerCase();
        if (step !== null && fileStep !== Number(step)) {
          fail('UNSAFE_ARTIFACT_PATH', `refusing to overwrite step ${fileStep} artifact while running step ${step}: ${abs}`, EXIT_CODES.EXEC_ERROR);
        }
        if (kind && fileKind !== kind) {
          fail('UNSAFE_ARTIFACT_PATH', `refusing to overwrite ${fileKind} artifact with ${kind} output: ${abs}`, EXIT_CODES.EXEC_ERROR);
        }
      }
    }
  }
  return canon;
}

export function journalPath(stateDir, step) { return join(resolve(stateDir), `step-${step}.journal.json`); }

/** Resolve the global guard directory (persistent across stateDirs). */
export function resolveGuardDir(guardDir = null) {
  return resolve(guardDir || process.env.A9_EXEC_GUARD_DIR || join(homedir(), '.config', 'a9', 'v175-mainnet-exec-guard'));
}
export function guardPath(guardDir, planHash, step) {
  return join(resolveGuardDir(guardDir), `${planHash}-step-${step}.guard.json`);
}
export function guardLockPath(guardDir, planHash, step) {
  return join(resolveGuardDir(guardDir), `${planHash}-step-${step}.lock`);
}

function validateHistory(history, label) {
  if (!Array.isArray(history)) fail('JOURNAL_FIELD_INVALID', `${label}.history must be an array`, EXIT_CODES.MANUAL_REVIEW);
  for (const entry of history) {
    if (!entry || typeof entry !== 'object' || typeof entry.status !== 'string' || !JOURNAL_STATUSES.includes(entry.status)
        || typeof entry.at !== 'string') {
      fail('JOURNAL_FIELD_INVALID', `${label}.history contains an invalid entry`, EXIT_CODES.MANUAL_REVIEW);
    }
  }
}

/**
 * Structural validation of a journal (independent of plan).  Throws
 * ExecError(MANUAL_REVIEW) for corrupt/unsupported content; never returns null
 * for unreadable/corrupt files.
 */
export function validateJournalStructure(journal, { step = null, label = 'journal' } = {}) {
  if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
    fail('JOURNAL_CORRUPT', `${label}: root must be a JSON object`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (journal.schema !== JOURNAL_SCHEMA) {
    fail('JOURNAL_SCHEMA_UNSUPPORTED', `${label}: schema ${String(journal.schema)} is not ${JOURNAL_SCHEMA}; old/unknown journals are never auto-migrated (run reconstruct for read-only chain evidence)`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (!Number.isInteger(journal.step) || journal.step < 1 || journal.step > 5) {
    fail('JOURNAL_FIELD_INVALID', `${label}: step must be an integer 1..5`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (step !== null && journal.step !== step) {
    fail('JOURNAL_STEP_MISMATCH', `${label}: file is for step ${journal.step}, expected step ${step}`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (!isHex64(journal.planHash)) fail('JOURNAL_FIELD_INVALID', `${label}: planHash must be 64 hex chars`, EXIT_CODES.MANUAL_REVIEW);
  if (typeof journal.id !== 'string' || !journal.id) fail('JOURNAL_FIELD_INVALID', `${label}: id missing`, EXIT_CODES.MANUAL_REVIEW);
  if (typeof journal.from !== 'string' || !journal.from) fail('JOURNAL_FIELD_INVALID', `${label}: from address missing`, EXIT_CODES.MANUAL_REVIEW);
  if (!JOURNAL_STATUSES.includes(journal.status)) {
    fail('JOURNAL_STATE_INVALID', `${label}: unknown status ${String(journal.status)}`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (!Number.isInteger(journal.attemptId) || journal.attemptId < 0) {
    fail('JOURNAL_FIELD_INVALID', `${label}: attemptId must be a non-negative integer`, EXIT_CODES.MANUAL_REVIEW);
  }
  validateHistory(journal.history, label);
  if (journal.previousAttempts !== undefined) {
    if (!Array.isArray(journal.previousAttempts)) fail('JOURNAL_FIELD_INVALID', `${label}: previousAttempts must be an array`, EXIT_CODES.MANUAL_REVIEW);
    for (const prior of journal.previousAttempts) {
      if (!prior || typeof prior !== 'object' || !Number.isInteger(prior.attemptId) || prior.attemptId < 1
          || !isHex64(prior.externalMessageHashHex) || !isHex64(prior.signedPayloadHashHex)
          || typeof prior.signedBocBase64 !== 'string' || !prior.signedBocBase64) {
        fail('JOURNAL_FIELD_INVALID', `${label}: previousAttempts contains a malformed archived attempt`, EXIT_CODES.MANUAL_REVIEW);
      }
    }
  }
  // Attempt-level field integrity (BOC, hashes, seqno, timeout) and receipt
  // completeness are enforced by attemptFromJournal and evaluateReceiptCore.
  return journal;
}

/** Read a journal strictly: ENOENT -> null; everything else throws. */
export async function readJournalStrict(stateDir, step) {
  const path = journalPath(stateDir, step);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('JOURNAL_UNREADABLE', `cannot read journal ${path}: ${error.code || error.message}`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (!text || !text.trim()) fail('JOURNAL_CORRUPT', `journal ${path} is empty`, EXIT_CODES.MANUAL_REVIEW);
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) {
    fail('JOURNAL_CORRUPT', `journal ${path} is not valid JSON (${error.message})`, EXIT_CODES.MANUAL_REVIEW);
  }
  return validateJournalStructure(parsed, { step, label: `step-${step}.journal.json` });
}

/** Plan-aware journal validation.  Old planHash / wrong step / wrong sender must stop. */
export function validateJournalForPlan(journal, plan, step) {
  validateJournalStructure(journal, { step: step.step });
  if (journal.planHash !== plan.planHash) {
    fail('JOURNAL_PLAN_MISMATCH', `journal planHash ${journal.planHash} does not match current plan ${plan.planHash}; old plans/journals cannot be executed`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (journal.id !== step.id) fail('JOURNAL_STEP_MISMATCH', `journal id ${journal.id} != plan step id ${step.id}`, EXIT_CODES.MANUAL_REVIEW);
  if (journal.from !== step.from) fail('JOURNAL_SENDER_MISMATCH', `journal from ${journal.from} != plan sender ${step.from}`, EXIT_CODES.MANUAL_REVIEW);
  return journal;
}

/** Low-level atomic journal write; callers must hold the step lock and validate transitions. */
export async function writeJournalFile(stateDir, step, journal) {
  validateJournalStructure(journal, { step });
  await atomicWriteJson(journalPath(stateDir, step), journal, 0o600);
}

/** Read-only guard/attempt registry (global, survives stateDir switches). */
export async function readGuard(guardDir, planHash, step) {
  const path = guardPath(guardDir, planHash, step);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('GUARD_UNREADABLE', `cannot read attempt guard ${path}: ${error.code || error.message}`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (!text || !text.trim()) fail('GUARD_CORRUPT', `attempt guard ${path} is empty`, EXIT_CODES.MANUAL_REVIEW);
  let guard;
  try { guard = JSON.parse(text); } catch (error) {
    fail('GUARD_CORRUPT', `attempt guard ${path} is not valid JSON (${error.message})`, EXIT_CODES.MANUAL_REVIEW);
  }
  // TonConnect wallets broadcast on approval. The desktop executor must never
  // replace an outstanding (or completed) wallet attempt with a second send.
  if (guard?.schema === 'a9-tonconnect-attempt/1') {
    fail('TONCONNECT_ATTEMPT_EXISTS', 'Use the TonConnect receipt check. Do not resubmit.', EXIT_CODES.MANUAL_REVIEW);
  }
  if (!guard || typeof guard !== 'object' || guard.schema !== GUARD_SCHEMA || guard.planHash !== planHash
      || guard.step !== step || !Array.isArray(guard.attempts)) {
    fail('GUARD_CORRUPT', `attempt guard ${path} has invalid schema/content`, EXIT_CODES.MANUAL_REVIEW);
  }
  const ids = new Set();
  for (const attempt of guard.attempts) {
    if (!attempt || typeof attempt !== 'object' || !Number.isInteger(attempt.attemptId) || attempt.attemptId < 1
        || !isHex64(attempt.externalMessageHashHex) || !isHex64(attempt.signedPayloadHashHex)
        || typeof attempt.signedBocBase64 !== 'string' || !attempt.signedBocBase64
        || typeof attempt.bocSha256 !== 'string' || typeof attempt.stateDir !== 'string' || !attempt.stateDir) {
      fail('GUARD_CORRUPT', `attempt guard ${path} contains a malformed attempt`, EXIT_CODES.MANUAL_REVIEW);
    }
    if (ids.has(attempt.attemptId)) fail('GUARD_CORRUPT', `attempt guard ${path} has duplicate attemptId ${attempt.attemptId}`, EXIT_CODES.MANUAL_REVIEW);
    ids.add(attempt.attemptId);
  }
  return guard;
}

export async function writeGuardFile(guardDir, planHash, step, guard) {
  await atomicWriteJson(guardPath(guardDir, planHash, step), guard, 0o600);
  return guard;
}

/**
 * Check that a journal's recorded attempts cover every attempt in the global
 * guard.  Returns {ok, reason}.  Missing journal with guard attempts => not ok.
 */
export function journalCoversGuard(journal, guard) {
  if (!guard || guard.attempts.length === 0) return { ok: true };
  if (!journal) return { ok: false, reason: 'journal-missing-but-guard-attempts-exist' };
  const known = new Map();
  if (journal.attemptId > 0 && isHex64(journal.externalMessageHashHex)) {
    known.set(journal.attemptId, journal.externalMessageHashHex);
  }
  for (const prior of journal.previousAttempts || []) known.set(prior.attemptId, prior.externalMessageHashHex);
  for (const attempt of guard.attempts) {
    if (known.get(attempt.attemptId) !== attempt.externalMessageHashHex) {
      return { ok: false, reason: `guard attempt ${attempt.attemptId} is not recorded in this stateDir journal` };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Lock (crash-safe; elapsed time alone never invalidates an owner)
// ---------------------------------------------------------------------------

async function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown => assume alive (fail closed)
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    return true; // EPERM etc: process exists/unknown => alive
  }
}

export async function readLock(lockPath) {
  let text;
  try { text = await readFile(lockPath, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('LOCK_UNREADABLE', `cannot read lock ${lockPath}: ${error.code || error.message}`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (!text || !text.trim()) fail('LOCK_CORRUPT', `lock ${lockPath} is empty; inspect and remove manually only after confirming no executor is running`, EXIT_CODES.MANUAL_REVIEW);
  let rec;
  try { rec = JSON.parse(text); } catch (error) {
    fail('LOCK_CORRUPT', `lock ${lockPath} is not valid JSON (${error.message}); inspect manually`, EXIT_CODES.MANUAL_REVIEW);
  }
  if (!rec || typeof rec !== 'object' || rec.schema !== LOCK_SCHEMA || !Number.isInteger(rec.pid) || rec.pid <= 0
      || typeof rec.host !== 'string' || typeof rec.nonce !== 'string' || !rec.nonce
      || typeof rec.command !== 'string' || !isIsoTimestamp(rec.acquiredAt)) {
    fail('LOCK_CORRUPT', `lock ${lockPath} has invalid fields; inspect manually`, EXIT_CODES.MANUAL_REVIEW);
  }
  return rec;
}

/**
 * Acquire the global per-plan/step lock.  A lock owned by a dead local PID is
 * archived to `<lock>.stale-<ts>-<pid>` (evidence preserved) and the lock is
 * taken over.  A lock owned by a live PID, a foreign host, or corrupt content is
 * never broken automatically; the caller gets a non-zero failure.
 */
export async function acquireStepLock({ guardDir = null, planHash, step, command = 'operation' }) {
  const dir = resolveGuardDir(guardDir);
  try { await mkdir(dir, { recursive: true, mode: 0o700 }); } catch (error) {
    fail('LOCK_DIR_UNAVAILABLE', `cannot create/use lock directory ${dir}: ${error.code || error.message}`, EXIT_CODES.MANUAL_REVIEW);
  }
  try { await chmod(dir, 0o700); } catch { /* ignore */ }
  const lockPath = guardLockPath(guardDir, planHash, step);
  const conflictCode = command === 'submit' ? 'CONCURRENT_SUBMIT' : 'CONCURRENT_OPERATION';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const nonce = randomBytes(12).toString('hex');
    const rec = { schema: LOCK_SCHEMA, pid: process.pid, host: hostname(), nonce, planHash, step, command, acquiredAt: new Date().toISOString() };
    // Build the complete lock file under a unique temp name and atomically publish
    // it with link(2).  A contending process can therefore never observe a lock
    // file that exists but is still empty/partially written (no false LOCK_CORRUPT).
    const tmpPath = `${lockPath}.creating-${process.pid}-${nonce}`;
    let linked = false; let lockCreateError = null;
    try {
      const handle = await open(tmpPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(rec)}\n`, 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      try { await link(tmpPath, lockPath); linked = true; } catch (error) {
        if (error.code !== 'EEXIST') lockCreateError = error;
      }
    } catch (error) {
      lockCreateError = error;
    } finally {
      try { await unlink(tmpPath); } catch { /* ignore cleanup */ }
    }
    if (lockCreateError) fail('LOCK_ACQUIRE_FAILED', `cannot create lock ${lockPath}: ${lockCreateError.code || lockCreateError.message}`, EXIT_CODES.MANUAL_REVIEW);
    if (linked) {
      return {
        lockPath, nonce, record: rec,
        release: async () => {
          try {
            const current = await readLock(lockPath);
            if (current && current.nonce === nonce) await unlink(lockPath);
          } catch { /* never fail cleanup over a lock we no longer own */ }
        },
      };
    }
    const recExisting = await readLock(lockPath);
    if (!recExisting) continue; // lock was released between link EEXIST and read; retry
    const sameHost = recExisting.host === hostname();
    if (!sameHost) {
      fail('LOCK_HELD_FOREIGN_HOST', `step ${step} is locked by host ${recExisting.host} pid ${recExisting.pid} command ${recExisting.command} since ${recExisting.acquiredAt}; do not break a remote lock automatically`, EXIT_CODES.MANUAL_REVIEW);
    }
    const alive = recExisting.pid === process.pid ? true : await pidAlive(recExisting.pid);
    if (alive) {
      fail(conflictCode, `step ${step} is already locked by pid ${recExisting.pid} (${recExisting.command}) since ${recExisting.acquiredAt}; wait for it or check its result — never run concurrently`, EXIT_CODES.MANUAL_REVIEW);
    }
    // Owner PID is provably gone on this host: archive the stale lock and retry.
    const stalePath = `${lockPath}.stale-${Date.now()}-${recExisting.pid}`;
    try { await rename(lockPath, stalePath); } catch (error) {
      if (error.code === 'ENOENT') continue;
      fail('LOCK_ACQUIRE_FAILED', `cannot archive stale lock ${lockPath}: ${error.code || error.message}`, EXIT_CODES.MANUAL_REVIEW);
    }
    // Loop to create a fresh lock.  max 3 attempts.
  }
  fail(conflictCode, `could not acquire lock for step ${step} after reclaiming stale locks`, EXIT_CODES.MANUAL_REVIEW);
}

export function exitCodeForEvidenceStatus(status) {
  switch (status) {
    case 'receipt-verified': return EXIT_CODES.OK;
    case 'pending':
    case 'not-attempted':
    case 'prepared':
    case 'signed':
    case 'authorized': return EXIT_CODES.PENDING;
    case 'unknown': return EXIT_CODES.UNKNOWN;
    case 'expired-safe-to-reprepare': return EXIT_CODES.EXPIRED_SAFE;
    case 'state-only':
    case 'invalid':
    case 'manual-review':
    case 'expired-unconfirmed':
    case 'broadcast-starting':
    case 'broadcast-unknown':
    case 'broadcast-accepted': return EXIT_CODES.MANUAL_REVIEW;
    default: return EXIT_CODES.MANUAL_REVIEW;
  }
}
