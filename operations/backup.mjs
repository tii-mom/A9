#!/usr/bin/env node
// A9 备份：为本地 SQLite（D1 导出的同结构库）生成一致性快照 + 结构 SQL + 元数据，供 restore.mjs 校验还原。
// 只读源库；快照写入全新目录（已存在则拒绝覆盖）。
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openReadOnly } from './lib/db.mjs';

export function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }

function schemaObjects(db) {
  return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name").all();
}

export function schemaFingerprint(db) {
  const objs = schemaObjects(db).map(o => `${o.type}:${o.name}:${o.sql}`);
  return { hash: sha256(objs.join('\n')), objects: objs.length };
}

export function tableCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  const counts = {};
  for (const t of tables) counts[t] = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t.replaceAll('"', '""')}"`).get().c);
  return counts;
}

export async function backup({ dbPath, outDir }) {
  const src = resolve(dbPath);
  const out = resolve(outDir);
  await stat(src);
  await mkdir(out, { recursive: false, mode: 0o700 }); // fails if exists: never overwrite a backup
  const snapshot = resolve(out, 'snapshot.sqlite');
  const source = openReadOnly(src);
  try {
    // VACUUM INTO creates a consistent, compacted copy of the live database.
    source.prepare('VACUUM INTO ?').run(snapshot);
  } finally {
    source.close();
  }
  // Even a single concurrent write after VACUUM can change live row counts.
  const db = openReadOnly(snapshot);
  try {
    const schema = schemaObjects(db);
    const counts = tableCounts(db);
    const fingerprint = schemaFingerprint(db);
    await writeFile(resolve(out, 'schema.sql'), schema.map(o => o.sql + ';').join('\n\n') + '\n');
    const bytes = await readFile(snapshot);
    const meta = {
      schema: 'a9-backup/1',
      createdAt: new Date().toISOString(),
      source: src,
      snapshot: 'snapshot.sqlite',
      snapshotSha256: sha256(bytes),
      schemaFingerprint: fingerprint,
      counts,
    };
    await writeFile(resolve(out, 'metadata.json'), JSON.stringify(meta, null, 2) + '\n');
    return meta;
  } finally {
    db.close();
  }
}

/** Remote D1 backup plan only: actually exporting requires explicit owner authorization. */
export function remoteBackupPlan({ database, env = 'production' } = {}) {
  return {
    authorized: false,
    note: '远端 D1 导出属于外部操作，必须由业主单独授权后人工执行；本工具只生成命令，不会调用 wrangler 或网络。',
    steps: [
      `mkdir -p backups/<timestamp>`,
      `npx wrangler d1 export ${database} --env ${env} --remote --output backups/<timestamp>/d1.sql`,
      `npx wrangler d1 time-travel info ${database} --env ${env}  # 记录书签（若可用）`,
      `shasum -a 256 backups/<timestamp>/d1.sql > backups/<timestamp>/d1.sql.sha256`,
      `sqlite3 backups/<timestamp>/d1.sqlite < backups/<timestamp>/d1.sql  # 还原到隔离库校验结构与账目`,
      `node operations/reconcile.mjs --db backups/<timestamp>/d1.sqlite`,
    ],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; };
  if (process.argv.includes('--remote-plan')) {
    console.log(JSON.stringify(remoteBackupPlan({ database: arg('--database') || '<D1_DATABASE_NAME>' }), null, 2));
    process.exit(0);
  }
  const dbPath = arg('--db');
  const outDir = arg('--out');
  if (!dbPath || !outDir) { console.error('usage: node operations/backup.mjs --db <sqlite> --out <new backup dir> | --remote-plan --database <name>'); process.exit(2); }
  const meta = await backup({ dbPath, outDir });
  console.log(JSON.stringify(meta, null, 2));
}
