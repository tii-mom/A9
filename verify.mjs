#!/usr/bin/env node
// A9 本地一键验证入口（不触网、不部署、不签名）：
// preflight → 密钥扫描 → Pulse 构建与双端测试 → 后端测试 → v17.5 合约构建/测试/verify.sh → ops/runner/跨模块测试。
// 用法: node verify.mjs [--long] [--skip-contracts] [--skip-backend] [--json]
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const env = { ...process.env };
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
  if (!ok) { row.tail = out.split('\n').slice(-25).join('\n'); console.error(`✗ ${label} (exit ${res.status})\n${row.tail}`); }
  else console.log(`✓ ${label} (${(row.ms / 1000).toFixed(1)}s) ${row.summary}`);
  return row;
}

const results = [];
results.push(run('preflight (example config, artifacts pinned)', 'node', ['operations/preflight.mjs', '--config', 'operations/config/mainnet.example.json']));
results.push(run('secret scan (tracked files, index and Git history)', 'node', ['operations/secret-scan.mjs', '--git', '--history']));
results.push(run('pulse build --check', 'node', ['packages/pulse/build.mjs', '--check']));
results.push(run('pulse tests (dual-end)', 'node', ['--test', '--test-concurrency=1', ...(await import('node:fs')).readdirSync(join(ROOT, 'packages/pulse')).filter(f => f.endsWith('.test.mjs')).map(f => 'packages/pulse/' + f)]));
if (!args.has('--skip-backend')) {
  const tests = (await import('node:fs')).readdirSync(join(ROOT, 'backend/tests')).filter(f => f.endsWith('.test.mjs')).sort().map(f => 'backend/tests/' + f);
  results.push(run('backend tests', 'node', ['--test', '--test-concurrency=1', ...tests]));
}
if (!args.has('--skip-contracts')) {
  const verify = ['contracts/v17.5/verify.sh', ...(args.has('--long') ? ['--long'] : [])];
  results.push(run(`contracts v17.5 verify.sh${args.has('--long') ? ' --long' : ''}`, 'bash', verify));
}
const misc = [...(await import('node:fs')).readdirSync(join(ROOT, 'operations/tests')).filter(f => f.endsWith('.test.mjs')).map(f => 'operations/tests/' + f),
  ...(await import('node:fs')).readdirSync(join(ROOT, 'runner/tests')).filter(f => f.endsWith('.test.mjs')).map(f => 'runner/tests/' + f),
  ...(await import('node:fs')).readdirSync(join(ROOT, 'tests')).filter(f => f.endsWith('.test.mjs')).map(f => 'tests/' + f)];
results.push(run('operations + runner + cross-module tests', 'node', ['--test', '--test-concurrency=1', ...misc]));

const ok = results.every(r => r.ok);
const rev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
const summary = { ok, generatedAt: new Date().toISOString(), gitCommit: rev.status === 0 ? rev.stdout.trim() : null,
  long: args.has('--long'), skipped: [...args].filter(a => a.startsWith('--skip-')), node: process.version, steps: results };
await mkdir(join(ROOT, 'output'), { recursive: true });
await writeFile(join(ROOT, 'output/verify-summary.json'), JSON.stringify(summary, null, 2) + '\n');
if (args.has('--json')) console.log(JSON.stringify(summary, null, 2));
else console.log(`\n${ok ? '全部本地验证通过' : '存在失败步骤'}（${results.filter(r => r.ok).length}/${results.length}）；摘要 output/verify-summary.json`);
process.exit(ok ? 0 : 1);
