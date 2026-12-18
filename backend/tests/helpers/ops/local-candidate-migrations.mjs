// Only for the isolated Miniflare database created by local-v17-candidate.mjs.
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { LATEST_MIGRATION, inspectMigrationSchema } from './migration-audit.mjs';

const source = new URL('../../../migrations/', import.meta.url);

// SQLite itself identifies each SQL statement, including multiline triggers,
// quoted semicolons and comments. Prepare against a disposable schema in order,
// so validation completes before touching the persisted local candidate.
export async function candidateMigrationPlan() {
  const files = (await readdir(source)).filter(f => f.endsWith('.sql')).sort();
  if (files.length !== Number(LATEST_MIGRATION.slice(0, 4)) || files.at(-1) !== LATEST_MIGRATION ||
      files.some((name, i) => !name.startsWith(String(i + 1).padStart(4, '0') + '_'))) {
    throw new Error('Local candidate expected a contiguous migration sequence through ' + LATEST_MIGRATION);
  }
  const scratch = new DatabaseSync(':memory:');
  try {
    const plan = [];
    for (const name of files) {
      const sql = await readFile(new URL(name, source), 'utf8');
      const sha256 = createHash('sha256').update(sql).digest('hex');
      const statements = [];
      let rest = sql;
      while (rest) {
        rest = rest.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
        if (!rest) break;
        const statement = scratch.prepare(rest);
        const text = statement.sourceSQL;
        if (!text || !rest.startsWith(text)) throw new Error('Cannot split local migration ' + name);
        statement.run();
        statements.push(text);
        rest = rest.slice(text.length);
      }
      if (!statements.length) throw new Error('Empty migration ' + name);
      plan.push({name, sha256, statements});
    }
    return plan;
  } finally {
    scratch.close();
  }
}

function verifyPrefix(records, plan) {
  for (const [i, row] of records.entries()) {
    if (row.name !== plan[i]?.name || row.sha256 !== plan[i].sha256) {
      throw new Error('Local migration history is not an exact prefix of the checkout');
    }
  }
}

export async function migrateLocalCandidate(db) {
  const plan = await candidateMigrationPlan();
  await db.prepare('CREATE TABLE IF NOT EXISTS a9_local_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)').run();
  const history = async () => (await db.prepare('SELECT name,sha256 FROM a9_local_migrations ORDER BY name').all()).results;
  const prior = await history();
  verifyPrefix(prior, plan);
  for (const {name, sha256, statements} of plan.slice(prior.length)) {
    // D1 batches are atomic. A failed SQL statement cannot leave an applied marker.
    try {
      await db.batch([
        ...statements.map(sql => db.prepare(sql)),
        db.prepare('INSERT INTO a9_local_migrations(name,sha256) VALUES(?,?)').bind(name, sha256),
      ]);
    } catch (cause) {
      throw new Error('Local migration failed: ' + name, { cause });
    }
  }
  const applied = await history();
  verifyPrefix(applied, plan);
  if (applied.length !== plan.length) throw new Error('Incomplete local migration history');
  const schema = await inspectMigrationSchema({
    all: async sql => (await db.prepare(sql).all()).results,
    first: (sql, name) => db.prepare(sql).bind(name).first(),
  }, 'a9_local_migrations');
  if (!schema.ok) throw new Error('Local candidate schema does not match the required tables, columns, indexes and triggers');
  return { migrations: applied.map(r => r.name), appliedNow: applied.length - prior.length, schemaVerified: true };
}
