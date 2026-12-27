#!/usr/bin/env node
// Offline scan. --git checks the index, tracked files and non-ignored new files.
// --history also inspects every reachable object, including deleted files and commit messages.
import { readdir, readFile, lstat } from 'node:fs/promises';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_GIT_BYTES = 128 * 1024 * 1024;
const RULES = [
  ['telegram-bot-token', /\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g],
  ['mnemonic-like-words', /^[ \t]*[a-z]{3,8}(?:[ \t]+[a-z]{3,8}){11,23}[ \t]*$/gm],
  ['hardcoded-secret-assignment', /(?:BOT_TOKEN|WEBHOOK_SECRET|PRIVATE_KEY|SECRET_KEY|API_TOKEN|API_KEY|A9_ADMIN_TOKEN)\b["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9_:/+=-]{16,})/gi],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['pem-private-key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g],
];
// Allow only exact, reviewed synthetic test values. A new value in a test still fails.
const TEST_VALUES = new Set([
  'c5080c1ee982f2505eb735236242f45534dc0c2f9b4c4921f35c13bb0d9bdc4d',
  '8f5a8986280eb0692f0625d481845f3699aa2c7ee53cb4976149f455b6bdac71',
  '582076431279a8860d4ba9961721c4f52d2316744e2f68b8537c61d6d0208011',
  '42b54cf411f7664c76d3a794c9ef80ee180d87acb3ac42af0a53746f585cfbac',
  'b699f5935df36e66df8335f4ac7d444279cfdc2433846fbc861c3e5175de984e',
  'd4605bbb48cfc626465748c45f8de39b8e8c37804afb5d3052c8efe6b67d45e0',
  '8535ce8bfea3502db3baba579ea2f9db59101818bb702ba661dc60b42f1bd7fd',
  'a7f3e226b457c9005e4f7e96c4fb7e1366b0181fe1b72907e51eeec7cdde1e94',
  'ef1113562315b4cbb2cdf86aaf0b8f526ec54f04f4ac8e78dffe0d1c4e93c7ed',
  '329948bedaf76331af5f5183776cf45777654fc276b59d10262e622fcd7fd9dc',
  'b7c1473531e05995c3f8198ea765efe05942bbcc6d16f0bdef7218fd8be93029',
  'f1f218644d9fd0eb580da33b01f9970942f9b04349ca525e661ce524bc351cdc',
  'e1a0ada46a8d94119c619344ed02ce3091e7bdf88191adf0edefdf0801485c69',
  '14dce256a2d15778e073c0155363a40dabc05c4d9f0e138724518da142a9b524',
]);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'output', '.wrangler', '.acton', 'gen', 'backups', 'coverage']);

function inspect(bytes, file, findings, object = null) {
  const text = bytes.toString('utf8');
  const test = /(^|\/)(tests?|__tests__)\//.test(file) || /\.test\.m?js$/.test(file);
  for (const [rule, re] of RULES) {
    for (const match of text.matchAll(re)) {
      if (test && TEST_VALUES.has(createHash('sha256').update(match[1] ?? match[0]).digest('hex'))) continue;
      findings.push({ file, rule, ...(object && { object }) });
      break;
    }
  }
}

function git(cwd, args, input) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd, input, maxBuffer: MAX_GIT_BYTES, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
}

// Read one batch with backpressure. Keep a partial header or one object at a
// time, even when the payload contains newlines, NULs or spans many chunks.
async function scanObjects(repo, objects, findings) {
  if (!objects.size) return 0;
  const child = spawn('git', ['--no-replace-objects', 'cat-file', '--batch'], {
    cwd: repo, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  const ids = objects.keys();
  let header = '', body, offset, id, type, scanned = 0;
  async function consume() {
    for await (const chunk of child.stdout) {
      let at = 0;
      while (at < chunk.length) {
        if (!body) {
          const end = chunk.indexOf(10, at);
          header += chunk.toString('ascii', at, end < 0 ? chunk.length : end);
          if (header.length > 128) throw new Error('invalid Git object header');
          if (end < 0) break;
          const match = /^([a-f0-9]+) (blob|tree|commit|tag) ([0-9]+)$/.exec(header);
          if (!match || match[1] !== ids.next().value) throw new Error('incomplete Git object scan');
          [, id, type] = match;
          const length = Number(match[3]);
          if (length > MAX_GIT_BYTES) throw new Error('Git object exceeds scan limit');
          body = Buffer.allocUnsafe(length);
          offset = 0;
          header = '';
          at = end + 1;
        }
        const count = chunk.copy(body, offset, at, at + body.length - offset);
        offset += count;
        at += count;
        if (at === chunk.length) break;
        if (chunk[at++] !== 10) throw new Error('invalid Git object terminator');
        if (type !== 'tree') {
          inspect(body, objects.get(id) || type, findings, id);
          scanned++;
        }
        body = null;
      }
    }
    if (header || body || !ids.next().done) throw new Error('incomplete Git object scan');
  }
  try {
    const [[code]] = await Promise.all([closed, consume(), pipeline(
      [Array.from(objects.keys()).join('\n') + '\n'], child.stdin,
    )]);
    if (code !== 0) throw new Error('Git object reader failed');
    return scanned;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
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

export async function scanForSecrets(repoDir, { useGit = false, history = false } = {}) {
  const repo = resolve(repoDir);
  const files = [], findings = [], objects = new Map();
  if (useGit || history) {
    if (git(repo, ['rev-parse', '--show-prefix']).toString().trim()) throw new Error('scan from the Git repository root');
    if (history) {
      if (git(repo, ['rev-parse', '--is-shallow-repository']).toString().trim() !== 'false') {
        throw new Error('full Git history required, shallow repository');
      }
      const rows = git(repo, ['rev-list', '--objects', '--all', 'HEAD']).toString().trimEnd().split('\n');
      for (const row of rows) {
        const [id, ...path] = row.split(' ');
        objects.set(id, path.join(' '));
      }
    }
    for (const row of git(repo, ['ls-files', '--stage', '-z']).toString().split('\0').filter(Boolean)) {
      const tab = row.indexOf('\t');
      const [mode, id, stage] = row.slice(0, tab).split(' ');
      if (!mode.startsWith('100') || stage !== '0') throw new Error('unresolved or non-regular Git entry');
      const file = row.slice(tab + 1);
      files.push(file);
      objects.set(id, file);
    }
    for (const file of git(repo, ['ls-files', '--others', '--exclude-standard', '-z']).toString().split('\0')) {
      if (file) files.push(file);
    }
  } else await walk(repo, repo, files);
  for (const file of files) {
    const path = join(repo, file);
    if (!(await lstat(path)).isFile()) throw new Error('non-regular scan target');
    inspect(await readFile(path), file, findings);
  }
  const gitObjects = await scanObjects(repo, objects, findings);
  return { ok: findings.length === 0, scanned: files.length, gitObjects, findings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dirs = args.filter(arg => !arg.startsWith('--'));
  if (dirs.length > 1 || args.some(arg => arg.startsWith('--') && !['--git', '--history'].includes(arg))) {
    throw new Error('usage: node operations/secret-scan.mjs [directory] [--git] [--history]');
  }
  const target = dirs[0] ?? resolve(import.meta.dirname, '..');
  const result = await scanForSecrets(target, { useGit: args.includes('--git'), history: args.includes('--history') });
  if (result.ok) console.log(`secret scan OK (${result.scanned} files, ${result.gitObjects} Git objects)`);
  else {
    console.log('secret scan findings:');
    for (const f of result.findings) console.log(`  ${f.file}: ${f.rule}${f.object ? ' (' + f.object + ')' : ''}`);
    process.exitCode = 1;
  }
}
