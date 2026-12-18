#!/usr/bin/env node
// A9 secret scan: scans tracked repository files (or a directory) for credentials that must never be committed.
// Exit 1 when anything suspicious is found. Read-only. Test fixtures under tests/ are exempt for
// token-shaped rules (they deliberately contain fake bot tokens); real configs/src/docs are never exempt.
import { readdir, readFile, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const isTestPath = (rel) => /(^|\/)(tests?|__tests__)\//.test(rel) || /\.test\.(?:m?js)$/.test(rel);

const RULES = [
  { name: 'telegram-bot-token', re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/, skipTests: true },
  // A line made only of 12-24 lowercase words is the shape of a BIP-39 mnemonic slip.
  { name: 'mnemonic-like-words', re: /^[ \t]*[a-z]{3,8}(?:[ \t]+[a-z]{3,8}){11,23}[ \t]*$/m, skipTests: true },
  { name: 'hardcoded-secret-assignment', re: /(?:A9_BOT_TOKEN|BOT_TOKEN|TELEGRAM_BOT_TOKEN|WEBHOOK_SECRET|PRIVATE_KEY|SECRET_KEY|API_TOKEN)\s*[:=]\s*["'][A-Za-z0-9_:/+=-]{16,}["']/, skipTests: true },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'pem-private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];
// Files that intentionally contain detector patterns as rules or test fixtures.
const SKIP = new Set(['operations/secret-scan.mjs', 'operations/tests/operations.test.mjs']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'output', '.wrangler', '.acton', 'gen', 'backups', 'coverage']);

function listTracked(repo) {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

async function walk(dir, base, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, base, out);
    else if (entry.isFile()) out.push(relative(base, full));
  }
  return out;
}

export async function scanForSecrets(repoDir, { useGit = false } = {}) {
  const repo = resolve(repoDir);
  let files = useGit ? listTracked(repo) : null;
  if (!files) files = await walk(repo, repo);
  const findings = [];
  for (const rel of files) {
    if (SKIP.has(rel) || [...SKIP].some(p => 'operations/' + rel === p)) continue;
    if (SKIP_DIRS.has(rel.split('/')[0])) continue;
    let info;
    try { info = await stat(join(repo, rel)); } catch { continue; }
    if (!info.isFile() || info.size > 2 * 1024 * 1024) continue;
    if (/\.(?:png|jpe?g|webp|avif|gif|ico|woff2?|ttf|pdf|zip|boc|sqlite|db)$/i.test(rel)) continue;
    let text;
    try { text = await readFile(join(repo, rel), 'utf8'); } catch { continue; }
    for (const rule of RULES) {
      if (rule.skipTests && isTestPath(rel)) continue;
      rule.re.lastIndex = 0;
      if (rule.re.test(text)) findings.push({ file: rel, rule: rule.name });
    }
  }
  return { ok: findings.length === 0, scanned: files.length, findings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ? resolve(process.argv[2]) : resolve(import.meta.dirname, '..');
  const result = await scanForSecrets(target, { useGit: process.argv.includes('--git') });
  if (result.ok) console.log(`secret scan OK (${result.scanned} files)`);
  else {
    console.log('secret scan findings:');
    for (const f of result.findings) console.log(`  ${f.file}: ${f.rule}`);
  }
  process.exit(result.ok ? 0 : 1);
}
