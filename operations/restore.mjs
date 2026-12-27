#!/usr/bin/env node
// A9 还原：仅发布已经通过快照、完整性、结构与行数校验的新文件，不覆盖现有目标。
import { link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openReadOnly } from './lib/db.mjs';
import { snapshotSha256, schemaFingerprint, tableCounts, verifyGzip, withBackupFile } from './backup.mjs';

function verify(path, target, meta) {
  const db = openReadOnly(path);
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check ?? Object.values(r)[0]);
    const schemaMatch = schemaFingerprint(db).hash === meta.schemaFingerprint.hash;
    const counts = tableCounts(db);
    const countsMatch = JSON.stringify(counts) === JSON.stringify(meta.counts);
    return {
      ok: integrity.length === 1 && integrity[0] === 'ok' && schemaMatch && countsMatch,
      target, integrity, schemaMatch, countsMatch, tables: Object.keys(counts).length,
    };
  } finally {
    db.close();
  }
}

async function requireAbsent(path) {
  try { await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('RESTORE_TARGET_EXISTS');
}

export async function restore({ backupDir, toPath }) {
  const dir = resolve(backupDir);
  const target = resolve(toPath);
  // Reject an occupied destination before allocating a second database.
  // link() below remains the authoritative no-overwrite operation.
  await requireAbsent(target);
  const meta = await withBackupFile(resolve(dir, 'metadata.json'), async file => JSON.parse(await file.readFile('utf8')));
  // Old backups may omit the filename. Never resolve an arbitrary metadata path.
  const snapshot = 'snapshot.sqlite';
  const gzip = meta?.schema === 'a9-backup/2';
  if (typeof meta?.schemaFingerprint?.hash !== 'string' || typeof meta.snapshotSha256 !== 'string' ||
      !meta.counts || typeof meta.counts !== 'object' || Array.isArray(meta.counts)) {
    throw new Error('INVALID_BACKUP_METADATA');
  }
  if (gzip ? (typeof meta.gzipSha256 !== 'string' || meta.snapshot !== 'snapshot.sqlite.gz' || !Number.isSafeInteger(meta.snapshotBytes) || meta.snapshotBytes < 0)
           : (meta?.schema !== 'a9-backup/1' || (meta.snapshot !== undefined && meta.snapshot !== snapshot))) {
    throw new Error('INVALID_BACKUP_METADATA');
  }
  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(resolve(parent, '.a9-restore-'));
  try {
    const temp = resolve(staging, snapshot);
    const file = await open(temp, 'wx', 0o600);
    try {
      if (gzip) {
        await verifyGzip(resolve(dir, meta.snapshot), meta, file);
      } else if (await snapshotSha256(resolve(dir, snapshot), file) !== meta.snapshotSha256) {
        throw new Error('BACKUP_SHA256_MISMATCH');
      }
      await file.sync();
    } finally {
      await file.close();
    }
    const result = verify(temp, target, meta);
    if (!result.ok) return result;
    // Never let a leftover journal or WAL attach to the newly published file.
    for (const suffix of ['-wal', '-shm', '-journal']) await requireAbsent(target + suffix);
    // A hard link is atomic and cannot replace a concurrent writer's file.
    try {
      await link(temp, target);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('RESTORE_TARGET_EXISTS');
      throw error;
    }
    return result;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; };
  const backupDir = arg('--backup');
  const toPath = arg('--to');
  if (!backupDir || !toPath) { console.error('usage: node operations/restore.mjs --backup <dir> --to <new sqlite path>'); process.exit(2); }
  try {
    const result = await restore({ backupDir, toPath });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exit(1);
  }
}
