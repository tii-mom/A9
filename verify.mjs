#!/usr/bin/env node
// A9 本地一键验证入口（不触网、不部署、不签名）：
// preflight → 密钥扫描 → Pulse 构建与双端测试 → 后端测试 → v17.5 合约构建/测试/verify.sh → ops/runner/跨模块测试。
// 用法: node verify.mjs [--long] [--skip-contracts] [--skip-backend] [--json]
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const env = { ...process.env, CLOUDFLARE_CF_FETCH_ENABLED: 'false' };
env.NODE_PATH = [join(ROOT, '.github/ci-tools/node_modules'), env.NODE_PATH].filter(Boolean).join(':');
env.MINIFLARE_MODULE = env.MINIFLARE_MODULE || join(ROOT, '.github/ci-tools/node_modules/miniflare');
env.A9_PLAYWRIGHT_MODULE = env.A9_PLAYWRIGHT_MODULE || join(ROOT, '.github/ci-tools/node_modules/playwright');
if (!env.PATH.split(':').includes(join(env.HOME || '', '.acton/bin'))) env.PATH = `${env.PATH}:${join(env.HOME || '', '.acton/bin')}`;

function run(label, cmd, argv, opts = {}) {
  const started = Date.now();
  const res = spawnSync(cmd, argv, { cwd: opts.cwd || ROOT, env, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const ok = res.status === 0;
  const summaryLine = out.trim().split('\n').reverse().find(l => /passed|pass |fail |OK|A9 v17\.5|tests |preflight/i.test(l)) || '';
  const row = { label, ok, status: res.status, ms: Date.now() - started, summary: summaryLine.trim().slice(0, 160) };
  if (argv.includes('--test')) {
    const counts = Object.fromEntries([...out.matchAll(/^[ℹ#] (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)]
      .map(([, name, count]) => [name, Number(count)]));
    if (counts.tests !== undefined) {
      row.counts = counts;
      row.summary = `${counts.pass}/${counts.tests} passed, ${counts.skipped} skipped, ${counts.fail} failed`;
    }
  }
  if (!ok) { row.tail = out.split('\n').slice(-25).join('\n'); console.error(`✗ ${label} (exit ${res.status})\n${row.tail}`); }
  else console.log(`✓ ${label} (${(row.ms / 1000).toFixed(1)}s) ${row.summary}`);
  return row;
}

// Match the CI suites, including the nested transaction and container tests.
// A missing directory or an empty test suite must fail instead of letting
// node --test silently discover unrelated files.
function suite(label, ...dirs) {
  const paths = dirs.flatMap(dir => {
    const files = readdirSync(join(ROOT, dir)).filter(name => name.endsWith('.test.mjs')).sort();
    if (!files.length) throw Error('No tests in ' + dir);
    return files.map(name => join(dir, name));
  });
  return run(label, 'node', ['--test', '--test-concurrency=1', ...paths]);
}

const results = [];
results.push(run('preflight (example config, artifacts pinned)', 'node', ['operations/preflight.mjs', '--config', 'operations/config/mainnet.example.json']));
results.push(run('secret scan (tracked files, index and Git history)', 'node', ['operations/secret-scan.mjs', '--git', '--history']));
// A fresh checkout has no demo bundle. Do not overwrite a stale or partial local build.
if (!existsSync(join(ROOT, 'packages/pulse/bundle'))) {
  results.push(run('pulse demo build', 'node', ['packages/pulse/build.mjs']));
}
results.push(run('pulse build --check', 'node', ['packages/pulse/build.mjs', '--check']));
results.push(suite('pulse tests (dual-end)', 'packages/pulse', 'packages/pulse/transactions', 'packages/pulse/box-film'));
if (!args.has('--skip-backend')) results.push(suite('backend tests', 'backend/tests'));
if (!args.has('--skip-contracts')) {
  const verify = ['contracts/v17.5/verify.sh', ...(args.has('--long') ? ['--long'] : [])];
  results.push(run(`contracts v17.5 verify.sh${args.has('--long') ? ' --long' : ''}`, 'bash', verify));
}
results.push(suite('operations + runner + cross-module tests', 'operations/tests', 'runner/tests', 'tests', 'runner/containers/tests'));

const ok = results.every(r => r.ok);
const rev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
const summary = { ok, generatedAt: new Date().toISOString(), gitCommit: rev.status === 0 ? rev.stdout.trim() : null,
  long: args.has('--long'), skipped: [...args].filter(a => a.startsWith('--skip-')), node: process.version, steps: results };
await mkdir(join(ROOT, 'output'), { recursive: true });
await writeFile(join(ROOT, 'output/verify-summary.json'), JSON.stringify(summary, null, 2) + '\n');
if (args.has('--json')) console.log(JSON.stringify(summary, null, 2));
else console.log(`\n${!ok ? '存在失败步骤' : summary.skipped.length || results.some(row => row.counts?.skipped || row.counts?.todo) ? '已运行的验证通过，有跳过项' : '全部本地验证通过'}（${results.filter(r => r.ok).length}/${results.length}）；摘要 output/verify-summary.json`);
process.exit(ok ? 0 : 1);
