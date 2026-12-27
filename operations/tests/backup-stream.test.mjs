import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { backup } from '../backup.mjs';
import { restore } from '../restore.mjs';

async function fixture(t, size = 37, gzip = false) {
  const root = await mkdtemp(join(tmpdir(), 'a9-backup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ledger(payload BLOB)');
  if (gzip) db.exec('CREATE TABLE "__proto__"(id); INSERT INTO "__proto__" VALUES (1)');
  db.prepare('INSERT INTO ledger VALUES (randomblob(?))').run(size);
  db.close();
  const backupDir = join(root, 'backup');
  const toPath = join(root, 'copy.sqlite');
  const meta = await backup({ dbPath, outDir: backupDir, gzip });
  const metadata = join(backupDir, 'metadata.json');
  const snapshot = join(backupDir, meta.snapshot);
  const recover = () => restore({ backupDir, toPath });
  const clean = async () => assert.deepEqual((await readdir(root)).sort(), ['backup','ledger.sqlite']);
  return { root, meta, metadata, snapshot, toPath, recover, clean };
}

test('multi-block backup preserves SHA-256, a short last block and the legacy default filename', async t => {
  const { meta, metadata, snapshot, toPath, recover } = await fixture(t, 3 * 1024 * 1024 + 123);
  const bytes = await readFile(snapshot);
  assert.equal(meta.snapshotSha256, createHash('sha256').update(bytes).digest('hex'));
  delete meta.snapshot;
  await writeFile(metadata, JSON.stringify(meta));
  assert.equal((await recover()).ok, true);
  assert.ok(bytes.equals(await readFile(toPath)));
  assert.equal((await stat(toPath)).mode & 0o777, 0o600);
});

test('rejected hash, schema, counts or SQL integrity never leave a target or staging files', async t => {
  const { meta, metadata, snapshot, recover, clean } = await fixture(t);
  for (const change of [{counts:{ledger:0}}, {schemaFingerprint:{hash:'wrong'}}]) {
    await writeFile(metadata, JSON.stringify({...meta,...change}));
    assert.equal((await recover()).ok, false);
    await clean();
  }
  await writeFile(metadata, JSON.stringify(meta));
  await writeFile(snapshot, 'invalid SQLite content');
  await assert.rejects(recover, /BACKUP_SHA256_MISMATCH/);
  await clean();
  meta.snapshotSha256 = createHash('sha256').update(await readFile(snapshot)).digest('hex');
  await writeFile(metadata, JSON.stringify(meta));
  await assert.rejects(recover, /not a database/i);
  await clean();
});

test('metadata cannot redirect snapshot reads by path or symlink', async t => {
  const { root, meta, metadata, snapshot, recover, clean } = await fixture(t);
  for (const path of ['../ledger.sqlite', join(root,'ledger.sqlite')]) {
    await writeFile(metadata, JSON.stringify({...meta,snapshot:path}));
    await assert.rejects(recover, /INVALID_BACKUP_METADATA/);
  }
  await writeFile(metadata, JSON.stringify(meta));
  for (const path of [snapshot, metadata]) {
    await unlink(path);
    await symlink(join(root,'ledger.sqlite'), path);
    await assert.rejects(recover, {code:'ELOOP'});
    await clean();
  }
});

test('stale sidecars and concurrent restores cannot overwrite existing state', async t => {
  const { root, snapshot, toPath, recover } = await fixture(t);
  for (const suffix of ['-wal','-shm','-journal']) {
    await writeFile(toPath + suffix, 'existing');
    await assert.rejects(recover, /RESTORE_TARGET_EXISTS/);
    assert.equal(await readFile(toPath + suffix, 'utf8'), 'existing');
    await unlink(toPath + suffix);
  }
  const outcomes = await Promise.allSettled([recover(),recover()]);
  assert.equal(outcomes.filter(r => r.value?.ok).length, 1);
  assert.equal(outcomes.filter(r => r.reason?.message === 'RESTORE_TARGET_EXISTS').length, 1);
  assert.ok((await readFile(snapshot)).equals(await readFile(toPath)));
  assert.deepEqual((await readdir(root)).sort(), ['backup','copy.sqlite','ledger.sqlite']);
});

test('an occupied output fails before reading the snapshot', async t => {
  const { snapshot, toPath, recover } = await fixture(t);
  await writeFile(toPath, 'untouched');
  await unlink(snapshot);
  await assert.rejects(recover, /RESTORE_TARGET_EXISTS/);
  assert.equal(await readFile(toPath, 'utf8'), 'untouched');
});

test('gzip archive restores exact bytes, counts special table names and removes only the temporary snapshot', async t => {
  const {root, meta, snapshot, toPath, recover} = await fixture(t, 1048579, true);
  assert.equal(meta.schema, 'a9-backup/2');
  assert.equal(meta.snapshot, 'snapshot.sqlite.gz');
  assert.deepEqual((await readdir(join(root,'backup'))).sort(), ['metadata.json','schema.sql','snapshot.sqlite.gz']);
  assert.equal(meta.counts.__proto__, 1);
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
  assert.ok((await recover()).ok);
  const db = await readFile(toPath);
  assert.equal(db.length, meta.snapshotBytes);
  assert.equal(createHash('sha256').update(db).digest('hex'), meta.snapshotSha256);
  await assert.rejects(recover(), /RESTORE_TARGET_EXISTS/);
});

test('gzip restore rejects path changes, oversized/truncated content and digest drift without publishing', async t => {
  const { root, meta, metadata, snapshot, recover, clean } = await fixture(t, 900001, true);
  for (const [patch, error] of [
    [{snapshot:'../ledger.sqlite'}, /INVALID_BACKUP_METADATA/],
    [{schemaFingerprint:null}, /INVALID_BACKUP_METADATA/],
    [{snapshotBytes:-1}, /INVALID_BACKUP_METADATA/],
    [{snapshotBytes:17}, /BACKUP_SIZE_MISMATCH/],
    [{snapshotBytes:meta.snapshotBytes+1}, /BACKUP_SIZE_MISMATCH/],
    [{snapshotSha256:'bad'}, /BACKUP_SHA256_MISMATCH/],
    [{gzipSha256:'bad'}, /BACKUP_SHA256_MISMATCH/],
  ]) {
    await writeFile(metadata, JSON.stringify({...meta,...patch}));
    await assert.rejects(recover(), error);
    await clean();
  }
  await writeFile(metadata, JSON.stringify(meta));
  await writeFile(snapshot, (await readFile(snapshot)).subarray(0, 1537));
  await assert.rejects(recover(), {code:'Z_BUF_ERROR'});
  await clean();
  await unlink(snapshot);
  await symlink(join(root, 'ledger.sqlite'), snapshot);
  await assert.rejects(recover(), {code:'ELOOP'});
  await clean();
});
