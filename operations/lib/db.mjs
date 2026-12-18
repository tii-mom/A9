// A9 operations — tiny SQLite helper on top of node:sqlite (Node 22+), read-mostly.
import { DatabaseSync } from 'node:sqlite';

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function openReadOnly(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function hasTable(db, name) {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name);
  return Boolean(row?.ok);
}

export function all(db, sql, params = []) {
  return db.prepare(sql).all(...params);
}

export function tableCounts(db, tables) {
  const out = {};
  for (const t of tables) {
    if (!hasTable(db, t)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${t.replaceAll('"', '""')}"`).get();
    out[t] = Number(row?.c ?? 0);
  }
  return out;
}
