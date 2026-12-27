#!/usr/bin/env node
// A9 备份：为本地 SQLite（D1 导出的同结构库）生成一致性快照 + 结构 SQL + 元数据，供 restore.mjs 校验还原。
// 只读源库；快照写入全新目录（已存在则拒绝覆盖）。
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { constants, mkdir, open, stat, unlink, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openReadOnly } from './lib/db.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
export const DEFAULT_REMOTE_BACKUP_DIR = '~/A9-release-evidence/d1-backups/<timestamp>';

export function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }

// Open the actual backup entry once. Refuse symlinks and non-regular files
// (including FIFOs) before reading user-supplied backup data.
export async function withBackupFile(path, read) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('INVALID_BACKUP_FILE');
    return await read(file);
  } finally {
    await file.close();
  }
}

// Reuse one buffer. Wait for each write before reading again so the digest
// covers exactly the bytes copied into the private restore file.
export function snapshotSha256(path, destination) {
  return withBackupFile(path, async file => {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer);
      if (!bytesRead) return hash.digest('hex');
      const chunk = buffer.subarray(0, bytesRead);
      const writing = destination?.writeFile(chunk);
      hash.update(chunk);
      if (writing) await writing;
    }
  });
}

// Verify both the stored gzip stream and the original database bytes. Never
// write more than the recorded snapshot size to the private restore file.
export function verifyGzip(path, meta, destination) {
  return withBackupFile(path, async file => {
    const packed = createHash('sha256');
    const raw = createHash('sha256');
    let bytes = 0;
    await pipeline(file.createReadStream({ autoClose: false }), async function* (source) {
      for await (const chunk of source) {
        packed.update(chunk);
        yield chunk;
      }
    }, createGunzip({ chunkSize: 128 * 1024 }), async source => {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > meta.snapshotBytes) throw new Error('BACKUP_SIZE_MISMATCH');
        raw.update(chunk);
        if (destination) await destination.writeFile(chunk);
      }
    });
    if (bytes !== meta.snapshotBytes) throw new Error('BACKUP_SIZE_MISMATCH');
    if (packed.digest('hex') !== meta.gzipSha256 || raw.digest('hex') !== meta.snapshotSha256) {
      throw new Error('BACKUP_SHA256_MISMATCH');
    }
  });
}

function schemaObjects(db) {
  return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name").all();
}

export function schemaFingerprint(db) {
  return fingerprint(schemaObjects(db));
}

function fingerprint(schema) {
  const objs = schema.map(o => `${o.type}:${o.name}:${o.sql}`);
  return { hash: sha256(objs.join('\n')), objects: objs.length };
}

export function tableCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  return Object.fromEntries(tables.map(t => [
    t, Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t.replaceAll('"', '""')}"`).get().c),
  ]));
}

export async function backup({ dbPath, outDir, gzip = false }) {
  const src = resolve(dbPath);
  const out = resolve(outDir);
  await stat(src);
  await mkdir(out, { recursive: false, mode: 0o700 });
  const snapshot = resolve(out, 'snapshot.sqlite');
  const source = openReadOnly(src);
  try {
    source.prepare('VACUUM INTO ?').run(snapshot);
  } finally {
    source.close();
  }
  // Even a single concurrent write after VACUUM can change live row counts.
  const db = openReadOnly(snapshot);
  let schema, counts;
  try {
    schema = schemaObjects(db);
    counts = tableCounts(db);
  } finally {
    db.close();
  }
  await writeFile(resolve(out, 'schema.sql'), schema.map(o => o.sql + ';').join('\n\n') + '\n');
  const meta = {
    schema: gzip ? 'a9-backup/2' : 'a9-backup/1',
    createdAt: new Date().toISOString(),
    source: src,
    snapshot: gzip ? 'snapshot.sqlite.gz' : 'snapshot.sqlite',
    snapshotSha256: await snapshotSha256(snapshot),
    schemaFingerprint: fingerprint(schema),
    counts,
  };
  if (gzip) {
    const packed = resolve(out, meta.snapshot);
    meta.snapshotBytes = (await stat(snapshot)).size;
    await withBackupFile(snapshot, file => pipeline(
      file.createReadStream({ autoClose: false }), createGzip({ level: 1 }),
      createWriteStream(packed, { flags: 'wx', mode: 0o600 }),
    ));
    meta.gzipSha256 = await snapshotSha256(packed);
    await verifyGzip(packed, meta);
  }
  await writeFile(resolve(out, 'metadata.json'), JSON.stringify(meta, null, 2) + '\n');
  // Only remove our own new intermediate after verifying a full round trip.
  if (gzip) await unlink(snapshot);
  return meta;
}

function safeTarget(value, label) {
  const text = String(value ?? '').trim();
  if (!text || /\s|["'`;|&$()]/.test(text)) throw new Error(`INVALID_${label}`);
  return text;
}

function assertOutsideRepository(outDir) {
  if (outDir === '~' || outDir.startsWith('~/')) return;
  const path = relative(REPO_ROOT, resolve(outDir));
  if (!path.startsWith('..') && path !== '..') throw new Error('REMOTE_BACKUP_OUT_INSIDE_REPOSITORY');
}

/** Remote D1 backup plan only: actually exporting requires explicit owner authorization. */
export function remoteBackupPlan({ database, env = '', outDir = DEFAULT_REMOTE_BACKUP_DIR } = {}) {
  const db = safeTarget(database, 'DATABASE');
  const environment = String(env ?? '').trim();
  const out = safeTarget(outDir, 'OUT_DIR');
  if (environment) safeTarget(environment, 'ENV');
  assertOutsideRepository(out);
  const envArg = environment ? ` --env ${environment}` : '';
  const file = (name) => `${out}/${name}`;
  return {
    authorized: false,
    note: '远端 D1 导出属于外部操作，必须由业主单独授权后人工执行；本工具只生成命令，不会调用 wrangler 或网络。',
    steps: [
      `mkdir -p ${out}`,
      `npx wrangler d1 export ${db}${envArg} --remote --output ${file('d1.sql')}`,
      `npx wrangler d1 time-travel info ${db}${envArg}  # 记录书签（若可用）`,
      `shasum -a 256 ${file('d1.sql')} > ${file('d1.sql.sha256')}`,
      `sqlite3 ${file('d1.sqlite')} < ${file('d1.sql')}  # 还原到隔离库校验结构与账目`,
      `node operations/reconcile.mjs --db ${file('d1.sqlite')}`,
    ],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; };
  if (process.argv.includes('--remote-plan')) {
    console.log(JSON.stringify(remoteBackupPlan({
      database: arg('--database') || '<D1_DATABASE_NAME>',
      env: arg('--env') || '',
      outDir: arg('--out') || DEFAULT_REMOTE_BACKUP_DIR,
    }), null, 2));
    process.exit(0);
  }
  const dbPath = arg('--db');
  const outDir = arg('--out');
  if (!dbPath || !outDir) { console.error('usage: node operations/backup.mjs --db <sqlite> --out <new backup dir> [--gzip] | --remote-plan --database <name> [--env <env>] [--out <external dir>]'); process.exit(2); }
  const meta = await backup({ dbPath, outDir, gzip: process.argv.includes('--gzip') });
  console.log(JSON.stringify(meta, null, 2));
}
