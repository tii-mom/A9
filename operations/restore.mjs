#!/usr/bin/env node
// A9 还原：校验备份元数据与快照哈希后，恢复到全新文件；只读备份，不覆盖既有目标。
import { copyFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, openReadOnly } from './lib/db.mjs';
import { sha256, schemaFingerprint, tableCounts } from './backup.mjs';

export async function restore({ backupDir, toPath }) {
  const dir = resolve(backupDir);
  const target = resolve(toPath);
  const meta = JSON.parse(await readFile(resolve(dir, 'metadata.json'), 'utf8'));
  const snapPath = resolve(dir, meta.snapshot || 'snapshot.sqlite');
  const bytes = await readFile(snapPath);
  if (sha256(bytes) !== meta.snapshotSha256) throw new Error('BACKUP_SHA256_MISMATCH');
  // Copy to a new location (mkdir recursive + COPYFILE_EXCL semantics: refuse existing file).
  await mkdir(dirname(target), { recursive: true });
  try { await writeFile(target, bytes, { flag: 'wx' }); } catch (error) {
    if (error.code === 'EEXIST') throw new Error('RESTORE_TARGET_EXISTS');
    throw error;
  }
  const check = openDb(target);
  let integrity;
  try {
    integrity = check.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check ?? Object.values(r)[0]);
    const fp = schemaFingerprint(check);
    const counts = tableCounts(check);
    const result = {
      ok: integrity.length === 1 && integrity[0] === 'ok' && fp.hash === meta.schemaFingerprint.hash &&
          JSON.stringify(counts) === JSON.stringify(meta.counts),
      target,
      integrity,
      schemaMatch: fp.hash === meta.schemaFingerprint.hash,
      countsMatch: JSON.stringify(counts) === JSON.stringify(meta.counts),
      tables: Object.keys(counts).length,
    };
    return result;
  } finally {
    check.close();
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
