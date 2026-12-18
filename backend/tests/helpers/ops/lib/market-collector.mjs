// Read-only HTTP collection; local archive writes only. No signing/deployment/database access.
import { mkdirSync, openSync, closeSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { MarketSampleArchive, fetchRealProviderSamples, createRecentPoll, sha256Hex } from './market-oracle.mjs';

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function acquireCollectorLock(lockPath, { staleMs = 300_000, nowMs = Date.now() } = {}) {
  const token = randomBytes(8).toString('hex');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: nowMs, token }));
      return { fd, token };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (attempt === 0) {
        let canRecover = false;
        try {
          const meta = JSON.parse(readFileSync(lockPath, 'utf8'));
          const pid = Number(meta?.pid);
          const startedAt = Number(meta?.startedAt || 0);
          const expired = startedAt > 0 && nowMs - startedAt > staleMs;
          const dead = pid > 0 && !isProcessAlive(pid);
          canRecover = dead || expired;
        } catch {
          canRecover = false;
        }
        if (canRecover) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      }
      throw new Error('COLLECTOR_LOCKED: do not run concurrent archive writers');
    }
  }
  throw new Error('COLLECTOR_LOCKED: do not run concurrent archive writers');
}

export async function collectMarketOnce({ archivePath, binding, start, settlementLagSeconds = 60, lockStaleMs = 300_000, ...fetchOptions }) {
  if (!archivePath) throw new Error('archivePath required');
  if (!Number.isInteger(settlementLagSeconds) || settlementLagSeconds < 0) throw new Error('invalid settlement lag');
  mkdirSync(dirname(archivePath), { recursive: true });
  const lock = `${archivePath}.collect.lock`;
  const { fd, token } = acquireCollectorLock(lock, { staleMs: lockStaleMs });
  try {
    const archive = new MarketSampleArchive(archivePath, binding);
    const before = archive.load();
    const result = await fetchRealProviderSamples({binding, ...fetchOptions});
    const captureFile = `${archivePath}.capture-${sha256Hex(result.rawPayload).slice(2,18)}.json`;
    writeFileSync(captureFile, JSON.stringify(result,null,2), {mode:0o600});
    const end = result.observedUntil - settlementLagSeconds;
    const previousEnd = Math.max(0, ...before.coverageSegments.map(s => s.end));
    const from = start ?? (previousEnd ? previousEnd - 1 : end - 60);
    if (!Number.isInteger(from) || from <= 0 || end <= from || end - from > 3600) {
      throw new Error('COLLECTION_INTERVAL_UNPROVEN: interval must be positive and <= 1 hour; backfill required');
    }
    let poll;
    try { poll = createRecentPoll(result, {start:from, end}); } catch(e) {
      // Retain the real failure evidence without extending accepted coverage.
      writeFileSync(`${archivePath}.rejected-${sha256Hex(result.rawPayload).slice(2,18)}.json`, JSON.stringify({reason:e.message,result},null,2), {mode:0o600});
      throw e;
    }
    const after = archive.appendPoll(poll);
    return {ok:true,broadcasted:false,start:from,end,rawSha256:sha256Hex(result.rawPayload),
      samples:after.samples.length,segments:after.coverageSegments.length,
      captureFile, scope:'provider-observed recent feed; not chain-finality or A9 mainnet acceptance'};
  } finally {
    try { closeSync(fd); } catch {}
    try {
      const cur = JSON.parse(readFileSync(lock, 'utf8'));
      if (cur?.token === token) unlinkSync(lock);
    } catch {}
  }
}
