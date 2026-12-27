// Build the standalone first migration for Wrangler or apply it to a NEW local SQLite file.
// No network access, credentials, historical migration records, or writes to an existing DB.
import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { reviewedBaseline } from './build-baseline.mjs';
import { BASELINE_MIGRATION, STANDALONE_RELEASE_MIGRATIONS, ORACLE_MIGRATION, RELEASE_HASHES } from '../src/v175/database.mjs';

const root = dirname(fileURLToPath(import.meta.url));
export function bootstrapSql() {
  return reviewedBaseline() + '\n' + readFileSync(join(root, 'seed.sql'), 'utf8');
}

export function initLocal(file) {
  mkdirSync(dirname(file), { recursive: true });
  closeSync(openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
    const scripts = reviewedScripts(4);
    db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
    for (const {name,sql} of scripts) {
      db.exec(sql);
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
    }
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Foreign key check failed');
    db.exec('COMMIT');
  } finally { db.close(); }
}

export const RELEASE_INCREMENTAL_MIGRATIONS = Object.freeze([
  ['0002_presale_inbound_to_address.sql', '0047_presale_inbound_to_address.sql'],
  ['0003_auth_session_tg_user_id.sql', '0048_auth_session_tg_user_id.sql'],
  ['0004_presale_gram_and_card_a9_reserves.sql', '0049_presale_gram_and_card_a9_reserves.sql'],
]);

// Current baseline.sql already contains 0002..0004. Never relabel it as 0001.
// In a clean checkout recover the exact original bytes from local Git only.
function frozenBootstrap() {
  try { return readFileSync(join(root,'release',BASELINE_MIGRATION)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const rev = '0729b7ee7c39aeeeba50eece0b197906b99c4559';
  const get = file => execFileSync('git',['--no-replace-objects','show',rev+':backend/db/'+file],
    {cwd:root,env:{...process.env,GIT_NO_LAZY_FETCH:'1'}});
  return Buffer.concat([get('baseline.sql'),Buffer.from('\n'),get('seed.sql')]);
}

export function reviewedScripts(version) {
  if (version !== 4 && version !== 5) throw Error('INVALID_RELEASE');
  const names = [...STANDALONE_RELEASE_MIGRATIONS,ORACLE_MIGRATION];
  let entries;
  try { entries = readdirSync(join(root,'release')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  if (entries.some(file => /\.sql$/i.test(file) && !names.slice(0,version).includes(file))) {
    throw Error('UNREVIEWED_RELEASE_FILE');
  }
  return names.slice(0,version).map((name,i) => {
    const bytes = i === 0 ? frozenBootstrap() : readFileSync(i === 4
      ? join(root,'drafts',name) : join(root,'..','migrations',RELEASE_INCREMENTAL_MIGRATIONS[i-1][1]));
    if (createHash('sha256').update(bytes).digest('hex') !== RELEASE_HASHES[i]) throw Error('RELEASE_DIGEST:'+name);
    if (i === 4 && !bytes.equals(readFileSync(join(root,'..','migrations','0050_v175_round_oracle.sql')))) {
      throw Error('ORACLE_SOURCE_DRIFT');
    }
    const target = join(root,'release',name);
    try {
      if (!bytes.equals(readFileSync(target))) throw Error('RELEASE_DRIFT:'+name);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return {name,sql:bytes.toString('utf8')};
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, destination, ...extra] = process.argv.slice(2);
  if (mode === '--out' && destination && !extra.length) {
    initLocal(resolve(destination));
  } else if (mode === '--prepare' && !destination) {
    const dir = join(root, 'release');
    mkdirSync(dir, { recursive: true });
    for (const {name,sql} of reviewedScripts(4)) {
      try { writeFileSync(join(dir,name),sql,{flag:'wx'}); }
      catch (error) {
        if (error.code !== 'EEXIST' || readFileSync(join(dir,name),'utf8') !== sql) throw error;
      }
    }
    console.log(join(dir,BASELINE_MIGRATION));
  } else throw new Error('Expected --out <new sqlite file> or --prepare');
}
