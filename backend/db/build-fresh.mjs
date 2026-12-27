// Local empty test databases only. Release migrations have their own history.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewedBaseline } from './build-baseline.mjs';

const SHA256 = '7861053adacd7de77a8d212b4d6c70e881fe4bc78d394561c7d49f43fc5c1307';
let cached;

export function freshSchema() {
  if (cached) return cached;
  const sql = reviewedBaseline() + '\n' + readFileSync(new URL('./seed.sql', import.meta.url), 'utf8');
  if (createHash('sha256').update(sql).digest('hex') !== SHA256) throw Error('FRESH_SCHEMA_DRIFT');
  cached = sql;
  return sql;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, out, ...rest] = process.argv.slice(2);
  if (flag !== '--out' || !out || rest.length) throw Error('Usage: node backend/db/build-fresh.mjs --out <new-file>');
  writeFileSync(out, freshSchema(), { flag: 'wx' });
}
