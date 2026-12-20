#!/usr/bin/env node
// A9 v17.5 — Cloudflare 只读盘点（Inventory only; never writes Cloudflare state).
//
// 安全边界：
// - 只调用 Wrangler 的只读子命令（whoami / list / info / status / view / execute-仅 SELECT /
//   time-travel info / secret list 仅名称 / pages deployment list）。
// - 不包含任何 deploy / delete / export / put / secret put / migration apply 调用。
// - 不导出 D1 数据行；只读取 sqlite_master 表名、d1_migrations 与聚合计数（COUNT / json_group_object）。
// - 不读取、不记录任何 secret 值或 plain_text binding 的值；secret 只保留名称，plain_text 只保留名称。
// - 不读取 wrangler 的 OAuth token 文件；账号通过 `wrangler whoami` 获取（只解析 account id）。
// - 非 A9 资源只用于识别禁删范围，不按名称前缀生成任何清理清单。
//
// 用法：node operations/cloudflare-inventory.mjs [--out <file>]
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = resolve(REPO_ROOT, 'output/cloudflare-inventory-20261219.json');
const LEGACY_INVENTORY_PATH = resolve(REPO_ROOT, 'output/cloudflare-inventory-20261218.json');
// 第三轮对比基线：上一轮最终快照 v2（若存在）；旧 v1 仍只用于 Wrangler 无法枚举的旧 routes/domains/Pages 创建时间。
const PREVIOUS_INVENTORY_PATH = resolve(REPO_ROOT, 'output/cloudflare-inventory-20261218-v2.json');
const WRANGLER_BIN = process.env.A9_WRANGLER_BIN || '/Users/yu1/.npm/_npx/c943b712072b77c4/node_modules/.bin/wrangler';

// ---------------------------------------------------------------------------
// 已知 A9 范围（来自 docs/75 与上一轮盘点 output/cloudflare-inventory-20261218.json）。
// 这是“范围快照”，不是名称前缀规则；清单之外的资源一律不进入清理候选。
// ---------------------------------------------------------------------------
const BASELINE_WORKER_NAMES = [
  'a9-account-t13-719ed5c', 'a9-bronze-testnet-gateway', 'a9-c-lab-api', 'a9-c-lab-consumer',
  'a9-c-lab-executor', 'a9-c-lab-observer', 'a9-c-lab-pulse31', 'a9-c-lab-readback',
  'a9-c-lab-receiver', 'a9-c-lab-runner', 'a9-c-lab-shop-signer', 'a9-c-lab-telemetry',
  'a9-c-lab-watch', 'a9-isolated-c3f6381', 'a9-login-7b2cb32', 'a9-official-web',
  'a9-qa-f7dcef9', 'a9-qa-pilot-mac-8d6c4b2f', 'a9-readonly-20261212-62e4e24',
  'a9-testmeta-c3f6381', 'a9-v17-testnet-candidate', 'a9-v174-c-account', 'a9-v174-c-api-prod',
  'a9-v174-c-business', 'a9-v174-c-check', 'a9-v174-c-mini', 'a9-v174-c-phone',
  'a9-v174-c-private-mini', 'a9-v174-c-private-web', 'a9-v174-c-read', 'a9-v174-c-web',
  'a9-verify-21c20bf', 'a9-verify-39f14f5', 'a9-verify-fbfeb35', 'a9mini-v15-worker-production',
];
const NEW_WORKER_CANDIDATES = ['a9-v175-prod-api', 'a9-v175-prod-web', 'a9-v175-status-20261218'];

const BASELINE_PAGES = [
  'a9-bronze-testnet-web', 'a9-pulse-mini-t16-c4d7d40', 'a9-v174-c-test', 'a9-pulse-web-t16-c4d7d40',
  'a9-testnet-t27-3e9e032', 'a9-arena-review-7f29', 'a9-readonly-20261212-62e4e24',
  'a9-verify-fbfeb35', 'a9-v17-testnet-candidate', 'a9-mini-app',
];
const NEW_PAGES_KEEP = ['a9-v175-status-20261218'];
const BASELINE_PAGES_CREATED = {
  'a9-bronze-testnet-web': '2026-12-17T13:42:42.383893Z',
  'a9-pulse-mini-t16-c4d7d40': '2026-12-12T09:59:54.77851Z',
  'a9-v174-c-test': '2026-12-13T07:14:55.178542Z',
  'a9-pulse-web-t16-c4d7d40': '2026-12-12T09:59:54.546533Z',
  'a9-testnet-t27-3e9e032': '2026-12-13T00:12:48.230444Z',
  'a9-arena-review-7f29': '2026-12-12T06:45:39.124601Z',
  'a9-readonly-20261212-62e4e24': '2026-12-12T03:07:20.462236Z',
  'a9-verify-fbfeb35': '2026-12-09T14:46:34.52982Z',
  'a9-v17-testnet-candidate': '2026-11-26T09:53:04.473252Z',
  'a9-mini-app': '2026-11-23T15:09:19.750386Z',
};

const BASELINE_D1 = [
  'a9-bronze-testnet-sessions', 'a9-bronze-testnet-main', 'a9-c-lab-alerts', 'a9-c-lab-sessions',
  'a9-c-lab-ledger', 'a9-v174-c-phone-lab-test', 'a9-v174-c-phone-auth-test', 'a9-v174-c-prod',
  'a9-v174-c-recovery-late', 'a9-v174-c-restore', 'a9-v174-c-business', 'a9-v174-c-test',
  'a9-fast-t31', 'a9-cards-t26-1585e19', 'a9-order-t21-6d398e2', 'a9-order-t15-2081e5a',
  'a9-account-t13-719ed5c', 'a9-readonly-20261212-62e4e24', 'a9-qa-silver-r5-20261211-8d6c4b2f',
  'a9-qa-f7dcef9-empty', 'a9-isolated-c3f6381', 'a9-verify-fbfeb35', 'a9mini-v17-candidate',
  'a9-v17-testnet-candidate', 'a9mini-v15-prod', 'a9-testnet-v13', 'a9-staging-app-79da8be',
  'a9-staging-79da8be', 'a9-verify-21c20bf', 'a9-verify-39f14f5', 'a9-mainnet', 'a9-testnet-v12c',
  'a9-testnet-v12b', 'a9-testnet-v12', 'a9-testnet-run6', 'a9-testnet-run5', 'a9-testnet-run2',
  'a9-testnet', 'a9-drill',
];
const NEW_PROD_D1 = 'a9-v175-prod-ledger';

// 旧业务/状态库：必须逐库备份、还原校验后才能谈删除；其中绑定旧在线服务者还须等新站稳定。
const D1_BACKUP_REQUIRED = new Set([
  'a9-bronze-testnet-sessions', 'a9-bronze-testnet-main', 'a9-c-lab-alerts', 'a9-c-lab-sessions',
  'a9-c-lab-ledger', 'a9-v174-c-phone-lab-test', 'a9-v174-c-phone-auth-test', 'a9-v174-c-prod',
  'a9-v174-c-recovery-late', 'a9-v174-c-restore', 'a9-v174-c-business', 'a9-v174-c-test',
  'a9-account-t13-719ed5c', 'a9-readonly-20261212-62e4e24', 'a9-qa-silver-r5-20261211-8d6c4b2f',
  'a9-qa-f7dcef9-empty', 'a9-isolated-c3f6381', 'a9-verify-fbfeb35', 'a9mini-v17-candidate',
  'a9-verify-21c20bf', 'a9-verify-39f14f5', 'a9mini-v15-prod', 'a9-testnet-v13',
]);
// 无已知最新版本绑定、名称属于旧测试/演练/暂存/空壳的库：仅作为“可先清理候选”，
// 仍必须逐 ID 获删除授权；任何 D1 删除都要求备份回执。
const D1_CLEAN_FIRST = new Set([
  'a9-fast-t31', 'a9-cards-t26-1585e19', 'a9-order-t21-6d398e2', 'a9-order-t15-2081e5a',
  'a9-v17-testnet-candidate', 'a9-staging-app-79da8be', 'a9-staging-79da8be', 'a9-mainnet',
  'a9-testnet-v12c', 'a9-testnet-v12b', 'a9-testnet-v12', 'a9-testnet-run6', 'a9-testnet-run5',
  'a9-testnet-run2', 'a9-testnet', 'a9-drill',
]);

const WORKER_CLEAN_FIRST = new Set(['a9-testmeta-c3f6381']);
const WORKER_UNKNOWN = new Set(['a9-login-7b2cb32']); // 绑定旧 Durable Object CHECKS/LoginCheck
const PAGES_CLEAN_FIRST = new Set([
  'a9-v174-c-test', 'a9-pulse-web-t16-c4d7d40', 'a9-testnet-t27-3e9e032',
  'a9-arena-review-7f29', 'a9-readonly-20261212-62e4e24', 'a9-verify-fbfeb35',
]);
const QUEUE_CLEAN_AFTER_SWITCH = new Set(['a9-c-lab-jobs']);
const QUEUE_UNKNOWN = new Set(['a9-c-lab-dlq']);
const KV_A9 = new Set(['a9-c-lab-shop-signer-tunnel']);
const R2_UNKNOWN = new Set(['quest-assets', 'quest-assets-dev']); // 名称可能与 A9 任务卡素材有关，归属未证实

// 上一轮通过 Cloudflare API 只读取得的基线（本轮 Wrangler 无对应只读列表命令；明确标注 unavailable）。
const LEGACY_ZONE = { id: '6409724eaee7fffa2bb897fedf7da087', name: 'a9.lat' };
const LEGACY_ROUTES = [
  { id: '488d85cd12d54e218ec8bf7255cdaaf9', pattern: 'a9.lat/*', script: 'a9-official-web' },
  { id: '6270820bee9e423f86d196e7ef2c57fb', pattern: 'www.a9.lat/*', script: 'a9-official-web' },
  { id: 'a90e9680b9f540c8ae837986588d3b64', pattern: 'test.a9.lat/a9-testnet/*', script: 'a9-c-lab-api' },
  { id: '0568adc5ff0743cb9deecf0ee9247afc', pattern: 'test.a9.lat/api/*', script: 'a9-c-lab-api' },
  { id: 'd5eccd140a484df491d7afeb3d22d778', pattern: 'bronze-testnet.a9.lat/api/*', script: 'a9-bronze-testnet-gateway' },
];
// 底层 Custom Domain 真实绑定为 fuse-protocol（旧 Demo，禁删）；生效流量由上方 Workers Routes
// a9.lat/*、www.a9.lat/* → a9-official-web 优先拦截，严禁先删路由（否则回落 fuse-protocol Demo）。
const LEGACY_DOMAINS = [
  { id: '42085c8ddd606f8bb1b3cc9cab18fb8eac7eeaa2', hostname: 'a9.lat', service: 'fuse-protocol', cert_id: 'ada667c6-337a-40a7-a258-4ba10ae3ca38' },
  { id: 'f03cb5a5d0a1a182e49324dd5c317bdb1d1ab411', hostname: 'www.a9.lat', service: 'fuse-protocol', cert_id: 'a05a00b7-89e3-4260-b403-9bac0cfccaf8' },
  { id: '9c3f0b7f67eb28ea5b3fb07f6dabc5e0f9774ab7', hostname: 'api.a9.lat', service: 'a9mini-v15-worker-production', cert_id: '090021e5-f4af-460e-985a-366d2af04fbc' },
  { id: '55e741c5805dd59ddeee7b44a5d9553b8288c543', hostname: 'bronze-testnet.a9.lat', service: 'a9-bronze-testnet-gateway', cert_id: '9f9f5138-e9d6-44b5-9a3c-d99be5dee011' },
];

// ---------------------------------------------------------------------------
// Wrangler 只读调用
// ---------------------------------------------------------------------------
const READ_ONLY_ALLOWLIST = [
  /^--version$/,
  /^whoami$/,
  /^d1 list --json$/,
  /^d1 info [A-Za-z0-9._-]+ --json$/,
  /^d1 execute [A-Za-z0-9._-]+ --remote --json --command [\s\S]+$/,
  /^d1 time-travel info [A-Za-z0-9._-]+ --json$/,
  /^deployments status --name [A-Za-z0-9._-]+ --json$/,
  /^deployments list --name [A-Za-z0-9._-]+ --json$/,
  /^versions view [0-9a-f-]+ --name [A-Za-z0-9._-]+ --json$/,
  /^secret list --name [A-Za-z0-9._-]+ --format json$/,
  /^pages project list --json$/,
  /^pages deployment list --project-name [A-Za-z0-9._-]+ --json$/,
  /^queues list$/,
  /^queues info [A-Za-z0-9._-]+$/,
  /^kv namespace list$/,
  /^r2 bucket list$/,
];

const SQL_FORBIDDEN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** Only single-statement SELECTs are allowed for `d1 execute --remote`. */
export function assertReadOnlySql(sql) {
  const text = String(sql ?? '');
  const withoutComments = text.replace(/--[^\n]*/g, ' ').trim().replace(/;\s*$/, '');
  if (!/^SELECT\b/i.test(withoutComments)) throw new Error('D1_SQL_NOT_SELECT');
  if (/;/.test(withoutComments)) throw new Error('D1_SQL_MULTIPLE_STATEMENTS');
  if (SQL_FORBIDDEN.test(withoutComments)) throw new Error('D1_SQL_WRITE_KEYWORD');
  return true;
}

/** Single gate for every Wrangler invocation: exact allowlist + SELECT-only for D1 execute. */
export function isReadOnlyWranglerArgs(args) {
  if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === 'string')) return false;
  const joined = args.join(' ');
  if (!READ_ONLY_ALLOWLIST.some((re) => re.test(joined))) return false;
  if (args[0] === 'd1' && args[1] === 'execute') {
    const idx = args.indexOf('--command');
    if (idx < 0 || idx + 1 >= args.length) return false;
    try { assertReadOnlySql(args[idx + 1]); } catch { return false; }
  }
  return true;
}

function stripAnsi(text) {
  return String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

function sanitizeError(result) {
  if (!result) return 'no result';
  let text = stripAnsi(result.stderr || '');
  try {
    const parsed = JSON.parse(result.stdout || '');
    if (parsed?.error) text = [parsed.error.text, ...(parsed.error.notes || []).map((n) => n.text)].filter(Boolean).join(' ');
  } catch { /* stderr fallback */ }
  text = text.replace(/\b[0-9a-f]{32}\b/gi, '<account>').replace(/\s+/g, ' ').trim();
  return text.slice(0, 300);
}

function runWrangler(args, { timeoutMs = 180000 } = {}) {
  const joined = args.join(' ');
  if (!isReadOnlyWranglerArgs(args)) {
    return Promise.reject(new Error(`WRANGLER_ARGUMENT_NOT_READ_ONLY: ${joined.slice(0, 80)}`));
  }
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    let child;
    try {
      child = spawn(WRANGLER_BIN, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' },
        timeout: timeoutMs,
        killSignal: 'SIGTERM',
      });
    } catch (error) {
      finish({ ok: false, code: null, stdout: '', stderr: String(error?.message || error) });
      return;
    }
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ ok: false, code: null, stdout, stderr: String(error?.message || error) }));
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }));
  });
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Read-only wrangler data collection
// ---------------------------------------------------------------------------
async function collectAccount() {
  const versionResult = await runWrangler(['--version']);
  const version = stripAnsi(versionResult.stdout).match(/(\d+\.\d+\.\d+)/)?.[1] || null;
  const who = await runWrangler(['whoami']);
  const text = stripAnsi(who.stdout);
  let accountId = null;
  const tableMatch = text.match(/Account\s*│\s*([0-9a-f]{32})/i);
  if (tableMatch) accountId = tableMatch[1].toLowerCase();
  if (!accountId) {
    const all = [...text.matchAll(/\b([0-9a-f]{32})\b/gi)].map((m) => m[1].toLowerCase());
    if (all.length === 1) [accountId] = all;
  }
  if (!version) throw new Error('WRANGLER_VERSION_UNAVAILABLE');
  if (!accountId) throw new Error('WRANGLER_ACCOUNT_UNAVAILABLE');
  return { wranglerVersion: version, accountId, maskedId: `${accountId.slice(0, 4)}…${accountId.slice(-3)}` };
}

async function listD1() {
  const res = await runWrangler(['d1', 'list', '--json']);
  if (!res.ok) throw new Error(`D1_LIST_FAILED: ${sanitizeError(res)}`);
  const parsed = parseJson(res.stdout);
  if (!Array.isArray(parsed)) throw new Error('D1_LIST_UNPARSEABLE');
  return parsed;
}

async function listPages() {
  const res = await runWrangler(['pages', 'project', 'list', '--json']);
  if (!res.ok) throw new Error(`PAGES_LIST_FAILED: ${sanitizeError(res)}`);
  const parsed = parseJson(res.stdout);
  if (!Array.isArray(parsed)) throw new Error('PAGES_LIST_UNPARSEABLE');
  return parsed;
}

async function listQueues() {
  const res = await runWrangler(['queues', 'list']);
  if (!res.ok) throw new Error(`QUEUES_LIST_FAILED: ${sanitizeError(res)}`);
  const rows = [];
  for (const line of stripAnsi(res.stdout).split('\n')) {
    if (!line.includes('│')) continue;
    const cells = line.split('│').slice(1, -1).map((c) => c.trim());
    if (cells.length < 6 || !/^[0-9a-f]{32}$/i.test(cells[0])) continue;
    rows.push({
      id: cells[0].toLowerCase(), name: cells[1], created: cells[2], modified: cells[3],
      producerCount: Number(cells[4]) || 0, consumerCount: Number(cells[5]) || 0,
    });
  }
  return rows;
}

async function queueInfo(name) {
  const res = await runWrangler(['queues', 'info', name]);
  if (!res.ok) return null;
  const text = stripAnsi(res.stdout);
  const field = (label) => text.match(new RegExp(`^${label}:\\s*(.*)$`, 'm'))?.[1]?.trim() ?? null;
  const names = (label) => {
    const raw = field(label);
    if (!raw) return [];
    return raw.split(',').map((s) => s.trim().replace(/^worker:/, '')).filter(Boolean);
  };
  return {
    name: field('Queue Name') || name,
    id: field('Queue ID'),
    created: field('Created On'),
    modified: field('Last Modified'),
    producerCount: Number(field('Number of Producers')) || 0,
    consumerCount: Number(field('Number of Consumers')) || 0,
    producers: names('Producers'),
    consumers: names('Consumers'),
  };
}

async function kvList() {
  const res = await runWrangler(['kv', 'namespace', 'list']);
  if (!res.ok) throw new Error(`KV_LIST_FAILED: ${sanitizeError(res)}`);
  const parsed = parseJson(res.stdout);
  if (!Array.isArray(parsed)) throw new Error('KV_LIST_UNPARSEABLE');
  return parsed;
}

async function r2List() {
  const res = await runWrangler(['r2', 'bucket', 'list']);
  if (!res.ok) throw new Error(`R2_LIST_FAILED: ${sanitizeError(res)}`);
  const buckets = [];
  let current = null;
  for (const raw of stripAnsi(res.stdout).split('\n')) {
    const nameMatch = raw.match(/^\s*name:\s+(.+?)\s*$/);
    if (nameMatch) {
      current = { name: nameMatch[1], created: null };
      buckets.push(current);
      continue;
    }
    const createdMatch = raw.match(/^\s*creation_date:\s+(.+?)\s*$/);
    if (createdMatch && current) current.created = createdMatch[1];
  }
  return buckets;
}

function sanitizeBinding(binding) {
  const out = { name: binding.name ?? null, type: binding.type ?? null };
  for (const key of ['database_id', 'namespace_id', 'class_name', 'queue_name', 'service', 'environment']) {
    if (binding[key] !== undefined && binding[key] !== null) out[key] = binding[key];
  }
  // Never copy text / value / simple / secret / token fields.
  return out;
}

async function inspectWorker(name) {
  const statusRes = await runWrangler(['deployments', 'status', '--name', name, '--json']);
  if (!statusRes.ok) {
    return { name, exists: false, error: sanitizeError(statusRes) };
  }
  const status = parseJson(statusRes.stdout);
  if (!status) return { name, exists: false, error: 'DEPLOYMENT_STATUS_UNPARSEABLE' };
  const listRes = await runWrangler(['deployments', 'list', '--name', name, '--json']);
  const list = listRes.ok ? (parseJson(listRes.stdout) || []) : [];
  const versionId = status.versions?.[0]?.version_id || null;
  let version = null;
  let versionError = null;
  if (versionId) {
    const vRes = await runWrangler(['versions', 'view', versionId, '--name', name, '--json']);
    if (vRes.ok) {
      const v = parseJson(vRes.stdout);
      if (v) {
        version = {
          versionId,
          number: v.number ?? null,
          created: v.metadata?.created_on ?? null,
          bindings: (v.resources?.bindings || []).map(sanitizeBinding),
        };
      } else versionError = 'VERSION_VIEW_UNPARSEABLE';
    } else versionError = sanitizeError(vRes);
  }
  const secretRes = await runWrangler(['secret', 'list', '--name', name, '--format', 'json']);
  let secretNames = [];
  let secretError = null;
  if (secretRes.ok) {
    const secrets = parseJson(secretRes.stdout);
    if (Array.isArray(secrets)) secretNames = secrets.map((s) => s.name).filter(Boolean).sort();
    else secretError = 'SECRET_LIST_UNPARSEABLE';
  } else secretError = sanitizeError(secretRes);
  const createdValues = list.map((d) => d.created_on).filter(Boolean).sort();
  return {
    name,
    exists: true,
    currentDeploymentId: status.id ?? null,
    currentVersionId: versionId,
    currentDeploymentCreated: status.created_on ?? null,
    currentMessage: status.annotations?.['workers/message'] ?? null,
    versionNumber: version?.number ?? null,
    latestDeploymentAt: createdValues.at(-1) ?? status.created_on ?? null,
    deploymentsObserved: list.length,
    bindings: version?.bindings ?? [],
    versionError,
    secretNames,
    secretCount: secretNames.length,
    secretError,
    listError: listRes.ok ? null : sanitizeError(listRes),
  };
}

async function pagesDeployments(project) {
  const res = await runWrangler(['pages', 'deployment', 'list', '--project-name', project, '--json']);
  if (!res.ok) return { error: sanitizeError(res), deployments: [] };
  const raw = parseJson(res.stdout);
  if (!Array.isArray(raw)) return { error: 'PAGES_DEPLOYMENTS_UNPARSEABLE', deployments: [] };
  return {
    error: null,
    deployments: raw.map((d) => ({
      id: d.Id ?? null,
      environment: d.Environment ?? null,
      branch: d.Branch ?? null,
      source: d.Source || null,
      url: d.Deployment ?? null,
      statusText: d.Status ?? null,
      buildUrl: d.Build ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// D1 read-only checks. Counts only; no row export.
// ---------------------------------------------------------------------------
const Q_CURRENT_METRICS = `SELECT
 (SELECT COUNT(*) FROM presale_orders) AS orders_total,
 (SELECT COUNT(*) FROM presale_orders WHERE status='PENDING_TON') AS orders_pending_ton,
 (SELECT COUNT(*) FROM presale_orders WHERE status='PAID_A9') AS orders_paid_a9,
 (SELECT COUNT(*) FROM presale_orders WHERE status IN ('REFUNDED_FREE','REFUNDED_MINUS_FEE')) AS orders_refunded,
 (SELECT COUNT(*) FROM presale_orders WHERE status='EXPIRED') AS orders_expired,
 (SELECT COUNT(*) FROM wallet_payment_intents) AS intents_total,
 (SELECT COUNT(*) FROM wallet_payment_intents WHERE status='PENDING') AS intents_pending,
 (SELECT COUNT(*) FROM presale_payouts) AS presale_payouts_total,
 (SELECT COUNT(*) FROM presale_payouts WHERE status IN ('PENDING','BROADCASTING','RETRY')) AS presale_payouts_inflight,
 (SELECT COUNT(*) FROM presale_payouts WHERE status='NEEDS_REVIEW') AS presale_payouts_needs_review,
 (SELECT COUNT(*) FROM presale_payouts WHERE kind='REFUND') AS refund_payouts_total,
 (SELECT COUNT(*) FROM presale_payouts WHERE kind='REFUND' AND status IN ('PENDING','BROADCASTING','RETRY','NEEDS_REVIEW')) AS refund_payouts_unsettled,
 (SELECT COUNT(*) FROM promo_claims) AS promo_claims_total,
 (SELECT COUNT(*) FROM promo_claims WHERE status IN ('PENDING_FEE','FEE_CONFIRMED','PAYOUT_SENT')) AS promo_claims_unsettled,
 (SELECT COUNT(*) FROM promo_payouts) AS promo_payouts_total,
 (SELECT COUNT(*) FROM promo_payouts WHERE status IN ('PENDING','BROADCASTING','RETRY')) AS promo_payouts_inflight,
 (SELECT COUNT(*) FROM promo_payouts WHERE status='NEEDS_REVIEW') AS promo_payouts_needs_review,
 (SELECT COUNT(*) FROM pending_reward_vouchers) AS vouchers_total,
 (SELECT COUNT(*) FROM pending_reward_vouchers WHERE status='PENDING') AS vouchers_pending,
 (SELECT COUNT(*) FROM presale_inbound_txs) AS inbound_total,
 (SELECT COUNT(*) FROM presale_inbound_txs WHERE decision='REFUND') AS inbound_refund_decisions,
 (SELECT COUNT(*) FROM presale_inbound_txs WHERE decision='NEEDS_REVIEW') AS inbound_needs_review,
 (SELECT COUNT(*) FROM actuarial_reconciliation_items) AS actuarial_total,
 (SELECT COUNT(*) FROM actuarial_reconciliation_items WHERE status='OPEN') AS actuarial_open,
 (SELECT COUNT(*) FROM quest_card_paid_intents) AS paid_intents_total,
 (SELECT COUNT(*) FROM quest_card_paid_intents WHERE cancelled_at IS NULL) AS paid_intents_open,
 (SELECT COUNT(*) FROM user_chests) AS user_chests_total,
 (SELECT COUNT(*) FROM user_chests WHERE status IN ('LOCKED','ACTIVE','READY')) AS user_chests_unsettled,
 (SELECT COUNT(*) FROM quest_card_stake_intents) AS stake_intents_total,
 (SELECT COUNT(*) FROM quest_card_stake_intents WHERE status NOT IN ('EXPIRED','CANCELLED')) AS stake_intents_not_closed`;

const Q_CURRENT_STATUS = `SELECT
 (SELECT json_group_object(status, c) FROM (SELECT status, COUNT(*) c FROM presale_orders GROUP BY status)) AS orders_by_status,
 (SELECT json_group_object(k, c) FROM (SELECT kind||':'||status k, COUNT(*) c FROM presale_payouts GROUP BY kind,status)) AS payouts_by_status,
 (SELECT json_group_object(status, c) FROM (SELECT status, COUNT(*) c FROM wallet_payment_intents GROUP BY status)) AS intents_by_status,
 (SELECT json_group_object(decision, c) FROM (SELECT decision, COUNT(*) c FROM presale_inbound_txs GROUP BY decision)) AS inbound_by_decision,
 (SELECT COUNT(*) FROM presale_inbound_txs WHERE decision='OTHER_FLOW' AND reason='authorized_internal_topup'
    AND order_id IS NULL AND anomaly_status IS NULL) AS internal_topups,
 (SELECT json_group_object(status, c) FROM (SELECT status, COUNT(*) c FROM user_chests GROUP BY status)) AS chests_by_status,
 (SELECT json_group_object(status, c) FROM (SELECT status, COUNT(*) c FROM quest_card_stake_intents GROUP BY status)) AS stake_intents_by_status`;

const Q_CURRENT_GENERIC = `SELECT
 (SELECT COUNT(*) FROM promo_budget_ledger) AS promo_budget_ledger,
 (SELECT COUNT(*) FROM quest_card_batch_caps) AS quest_card_batch_caps,
 (SELECT COUNT(*) FROM quest_card_promo_quotas) AS quest_card_promo_quotas,
 (SELECT COUNT(*) FROM d1_migrations) AS d1_migrations,
 (SELECT COUNT(*) FROM admin_audit_logs) AS admin_audit_logs,
 (SELECT COUNT(*) FROM wallet_bindings) AS wallet_bindings,
 (SELECT COUNT(*) FROM user_progression) AS user_progression,
 (SELECT COUNT(*) FROM quest_cards) AS quest_cards,
 (SELECT COUNT(*) FROM rounds_cache) AS rounds_cache,
 (SELECT COUNT(*) FROM promo_balances) AS promo_balances,
 (SELECT COUNT(*) FROM referrals) AS referrals,
 (SELECT COUNT(*) FROM user_chests) AS user_chests,
 (SELECT COUNT(*) FROM admin_sessions) AS admin_sessions,
 (SELECT COUNT(*) FROM rate_limit_counters) AS rate_limit_counters`;

const Q_V13 = `SELECT
 (SELECT COUNT(*) FROM presale_purchases) AS purchases_total,
 (SELECT json_group_object(state, c) FROM (SELECT state, COUNT(*) c FROM presale_purchases GROUP BY state)) AS purchases_by_state,
 (SELECT COUNT(*) FROM presale_purchases WHERE CAST(refund_nano AS INTEGER) > 0) AS purchases_with_refund_nano,
 (SELECT COUNT(*) FROM presale_refund_receipts) AS refund_receipts,
 (SELECT COUNT(*) FROM refund_ledger) AS refund_ledger_rows,
 (SELECT json_group_object(kind, c) FROM (SELECT kind, COUNT(*) c FROM refund_ledger GROUP BY kind)) AS refund_ledger_by_kind,
 (SELECT json_group_object(status, c) FROM (SELECT status, COUNT(*) c FROM payout_lists GROUP BY status)) AS payout_lists_by_status,
 (SELECT COUNT(*) FROM claims) AS claims_rows,
 (SELECT json_group_object(kind, c) FROM (SELECT kind, COUNT(*) c FROM claims GROUP BY kind)) AS claims_by_kind,
 (SELECT COUNT(*) FROM stakes) AS stakes_rows,
 (SELECT COUNT(*) FROM users) AS users_rows`;

const Q_SQLITE_TABLES = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name";
const Q_NEW_PROD_TABLES = Q_SQLITE_TABLES;
const Q_NEW_PROD_MIGRATIONS = 'SELECT id, name, applied_at FROM d1_migrations ORDER BY id';
const Q_NEW_PROD_SEEDS = `SELECT
 (SELECT COUNT(*) FROM promo_budget_ledger) AS promo_budget_ledger,
 (SELECT COUNT(*) FROM quest_card_batch_caps) AS quest_card_batch_caps,
 (SELECT COUNT(*) FROM quest_card_promo_quotas) AS quest_card_promo_quotas,
 (SELECT COUNT(*) FROM quest_card_transparency_state) AS quest_card_transparency_state,
 (SELECT COUNT(*) FROM d1_migrations) AS d1_migrations`;

/** Build a SELECT-only row-count query from actual sqlite_master table names (legacy/special schema fallback). */
export function buildTableCountSql(tableNames) {
  const safe = [...new Set((tableNames || []).map(String))].filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  if (!safe.length) return null;
  const ident = (n) => `"${n.replace(/"/g, '""')}"`;
  const sql = `SELECT ${safe.map((n) => `(SELECT COUNT(*) FROM ${ident(n)}) AS ${ident(n)}`).join(', ')}`;
  assertReadOnlySql(sql);
  return sql;
}

// 只挑关键旧业务/状态库做少量只读聚合计数（不逐库全查）。
const PRIMARY_KEY_D1 = [
  { name: 'a9mini-v15-prod', kind: 'current', generic: true },
  { name: 'a9-v174-c-prod', kind: 'current', generic: true },
  { name: 'a9-v174-c-business', kind: 'current', generic: true },
  { name: 'a9-c-lab-ledger', kind: 'current', generic: true },
  { name: 'a9-bronze-testnet-main', kind: 'current', generic: true },
  { name: 'a9mini-v17-candidate', kind: 'current', generic: true },
  { name: 'a9-testnet-v13', kind: 'v13', generic: false },
];
// 第三轮扩展：23 个 backup-required 旧库全部做只读聚合计数（其余非关键旧库仍未计数，不做完整对账）。
const KEY_D1_CHECKS = [
  ...PRIMARY_KEY_D1,
  ...[...D1_BACKUP_REQUIRED]
    .filter((name) => !PRIMARY_KEY_D1.some((spec) => spec.name === name))
    .sort()
    .map((name) => ({ name, kind: 'current', generic: true })),
];

async function d1Select(dbName, sql) {
  assertReadOnlySql(sql);
  const transient = (message) => /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|network|try again|rate limit|429|temporarily|internal error|\b50[234]\b/i.test(String(message || ''));
  let lastError = 'UNKNOWN';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await runWrangler(['d1', 'execute', dbName, '--remote', '--json', '--command', sql]);
    if (!res.ok) {
      lastError = sanitizeError(res);
      if (attempt < 3 && transient(lastError)) { await new Promise((r) => setTimeout(r, 800 * attempt)); continue; }
      return { ok: false, error: lastError };
    }
    const parsed = parseJson(res.stdout);
    if (parsed?.error) {
      const detail = [parsed.error.text, ...(parsed.error.notes || []).map((n) => n.text)].filter(Boolean).join(' ');
      lastError = detail.replace(/\b[0-9a-f]{32}\b/gi, '<account>').replace(/\s+/g, ' ').slice(0, 300);
      // The table/column errors are deterministic; only network/5xx/rate-limit style failures are retried.
      if (attempt < 3 && transient(lastError) && !/SQLITE_ERROR|no such table|no such column/i.test(lastError)) { await new Promise((r) => setTimeout(r, 800 * attempt)); continue; }
      return { ok: false, error: lastError };
    }
    if (!Array.isArray(parsed) || !parsed[0]?.results) {
      lastError = 'D1_RESULT_UNPARSEABLE';
      if (attempt < 3) { await new Promise((r) => setTimeout(r, 800 * attempt)); continue; }
      return { ok: false, error: lastError };
    }
    const meta = parsed[0].meta || {};
    if (meta.changed_db === true || Number(meta.changes || 0) !== 0 || Number(meta.rows_written || 0) !== 0) {
      return { ok: false, error: 'D1_READ_ONLY_METADATA_VIOLATION' };
    }
    return { ok: true, rows: parsed[0].results, meta: { changes: 0, changedDb: false, rowsWritten: 0 } };
  }
  return { ok: false, error: lastError };
}

function parseJsonField(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  const parsed = parseJson(value);
  return parsed && typeof parsed === 'object' ? parsed : fallback;
}

const ORDER_TERMINAL = new Set(['COMPLETED', 'EXPIRED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'DUST_IGNORED', 'REFUNDED']);

function summarizeCurrentCounts(metrics, statusJson, generic) {
  const orders = parseJsonField(statusJson.orders_by_status);
  const payouts = parseJsonField(statusJson.payouts_by_status);
  const intents = parseJsonField(statusJson.intents_by_status);
  const inbound = parseJsonField(statusJson.inbound_by_decision);
  const chests = parseJsonField(statusJson.chests_by_status);
  const stakes = parseJsonField(statusJson.stake_intents_by_status);
  const openOrders = Object.entries(orders).filter(([k]) => !ORDER_TERMINAL.has(k));
  const openPayouts = Object.entries(payouts).filter(([k]) => !k.endsWith(':CONFIRMED'));
  // Keep the complete decision totals, exempt only explicitly recognized top-ups from review.
  const openInbound = Object.entries(inbound)
    .filter(([k]) => k !== 'CONFIRM' && k !== 'IGNORE_DUST')
    .map(([k, count]) => [k, k === 'OTHER_FLOW' ? count - Number(statusJson.internal_topups || 0) : count])
    .filter(([, count]) => count !== 0);
  const openChests = Object.entries(chests).filter(([k]) => ['LOCKED', 'ACTIVE', 'READY'].includes(k));
  const openStakes = Object.entries(stakes).filter(([k]) => !['EXPIRED', 'CANCELLED'].includes(k));
  const openIntents = Object.entries(intents).filter(([k]) => k === 'PENDING');
  const openPromoClaims = Number(metrics.promo_claims_unsettled || 0);
  const openPromoPayouts = Number(metrics.promo_payouts_inflight || 0) + Number(metrics.promo_payouts_needs_review || 0);
  const openRefundPayouts = Number(metrics.refund_payouts_unsettled || 0);
  const openActuarial = Number(metrics.actuarial_open || 0);
  const openVouchers = Number(metrics.vouchers_pending || 0);
  const flags = [];
  if (openOrders.length) flags.push(`在途/非终态订单：${openOrders.map(([k, v]) => `${k}=${v}`).join('，')}`);
  if (openPayouts.length) flags.push(`非 CONFIRMED 出账：${openPayouts.map(([k, v]) => `${k}=${v}`).join('，')}`);
  if (openRefundPayouts) flags.push(`退款出账未结：${openRefundPayouts}`);
  if (openPromoClaims) flags.push(`推广领取未结：${openPromoClaims}`);
  if (openPromoPayouts) flags.push(`推广出账未结/待复核：${openPromoPayouts}`);
  if (openVouchers) flags.push(`待激活奖励券：${openVouchers}`);
  if (openInbound.length) flags.push(`入金决策非正常终态：${openInbound.map(([k, v]) => `${k}=${v}`).join('，')}`);
  if (openActuarial) flags.push(`精算对账 OPEN：${openActuarial}`);
  if (openIntents.length) flags.push(`待处理支付意图：${openIntents.map(([k, v]) => `${k}=${v}`).join('，')}`);
  if (openChests.length) flags.push(`未结束宝箱：${openChests.map(([k, v]) => `${k}=${v}`).join('，')}`);
  if (openStakes.length) flags.push(`未关闭质押意图：${openStakes.map(([k, v]) => `${k}=${v}`).join('，')}`);
  return {
    status: 'ok',
    kind: 'current-schema-aggregate-counts',
    metrics,
    statusBreakdown: { orders_by_status: orders, payouts_by_status: payouts, intents_by_status: intents, inbound_by_decision: inbound, chests_by_status: chests, stake_intents_by_status: stakes },
    genericCounts: generic || null,
    openSummary: {
      openOrders,
      openPayouts,
      openRefundPayouts,
      openPromoClaims,
      openPromoPayouts,
      openVouchers,
      openInbound,
      openActuarial,
      openIntents,
      openChests,
      openStakes,
    },
    flags,
    note: '只读聚合计数（SELECT COUNT / json_group_object）；未读取或导出任何数据行；仅覆盖列出的表，不等于完整对账。',
  };
}

function summarizeV13(metrics) {
  const purchases = parseJsonField(metrics.purchases_by_state);
  const refunds = parseJsonField(metrics.refund_ledger_by_kind);
  const payoutLists = parseJsonField(metrics.payout_lists_by_status);
  const claims = parseJsonField(metrics.claims_by_kind);
  const notSettled = Object.entries(purchases).filter(([k]) => k !== 'settled');
  const flags = [];
  if (notSettled.length) flags.push(`presale_purchases 未 settled：${notSettled.map(([k, v]) => `${k}=${v}`).join('，')}`);
  if (Number(metrics.purchases_with_refund_nano || 0) > 0) flags.push(`含应退金额的 purchases：${metrics.purchases_with_refund_nano}；refund_receipts=${metrics.refund_receipts}`);
  if (Number(metrics.refund_ledger_rows || 0) > 0) flags.push(`refund_ledger 行数：${metrics.refund_ledger_rows}`);
  if (Object.keys(payoutLists).length) flags.push(`payout_lists 状态：${Object.entries(payoutLists).map(([k, v]) => `${k}=${v}`).join('，')}`);
  return {
    status: 'ok',
    kind: 'v13-legacy-aggregate-counts',
    metrics,
    statusBreakdown: { purchases_by_state: purchases, refund_ledger_by_kind: refunds, payout_lists_by_status: payoutLists, claims_by_kind: claims },
    openSummary: { purchasesNotSettled: notSettled, purchasesWithRefundNano: Number(metrics.purchases_with_refund_nano || 0), refundReceipts: Number(metrics.refund_receipts || 0), refundLedgerRows: Number(metrics.refund_ledger_rows || 0) },
    flags,
    note: '旧 v13 测试网库，按该库实际表结构做只读聚合；未读取或导出任何数据行；列名与当前 schema 不同。',
  };
}

async function auditD1Database(spec) {
  const checkedAt = new Date().toISOString();
  if (spec.kind === 'v13') {
    const r = await d1Select(spec.name, Q_V13);
    if (!r.ok) return { checkedAt, status: 'inaccessible/unknown', kind: 'v13-legacy-aggregate-counts', error: r.error, flags: ['只读计数失败：不得视为无在途责任'], note: '读取失败或表结构不符；未猜测任何数值。' };
    return { checkedAt, ...summarizeV13(r.rows[0] || {}) };
  }
  const [m, s] = await Promise.all([d1Select(spec.name, Q_CURRENT_METRICS), d1Select(spec.name, Q_CURRENT_STATUS)]);
  if (!m.ok || !s.ok) {
    const tables = await d1Select(spec.name, Q_SQLITE_TABLES);
    const tableNames = tables.ok ? tables.rows.map((r) => r.name) : [];
    // `_cf_KV` is D1-internal and rejected by the SQLite authorizer for direct SELECT; count only user tables.
    const countableTables = tableNames.filter((n) => !n.startsWith('_cf_'));
    const countSql = countableTables.length ? buildTableCountSql(countableTables) : null;
    const rowCounts = countSql ? await d1Select(spec.name, countSql) : { ok: false, error: 'NO_SAFE_TABLES' };
    return {
      checkedAt,
      status: rowCounts.ok ? 'legacy-schema-row-counts' : 'inaccessible/unknown',
      kind: rowCounts.ok ? 'legacy-schema-table-row-counts' : 'current-schema-aggregate-counts',
      error: m.error || s.error,
      currentSchemaMetricsAvailable: false,
      schemaProbe: tables.ok ? { tableCount: tables.rows.length, tables: tableNames } : { error: tables.error },
      tableRowCounts: rowCounts.ok ? rowCounts.rows[0] : null,
      tableRowCountsError: rowCounts.ok ? null : rowCounts.error,
      flags: [rowCounts.ok
        ? '当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对'
        : '只读计数失败：不得视为无在途责任'],
      note: rowCounts.ok
        ? '当前 schema 关键聚合查询因表结构不同不适用；仅按 sqlite_master 实际表逐一只读 COUNT(*) 行数，未读取任何数据行；关键业务状态/未结责任须按该库实际 schema 在备份窗口人工核对。'
        : '读取失败或表结构不符；未猜测任何数值；已尝试只读 sqlite_master 表名与逐表计数探测，均未成功。',
    };
  }
  let generic = null;
  if (spec.generic) {
    const g = await d1Select(spec.name, Q_CURRENT_GENERIC);
    if (!g.ok) return { checkedAt, status: 'inaccessible/unknown', kind: 'current-schema-aggregate-counts', error: g.error, flags: ['只读通用计数失败：不得视为无在途责任'], note: '读取失败；关键指标已读取但未形成完整结论。' };
    generic = g.rows[0] || {};
  }
  return { checkedAt, ...summarizeCurrentCounts(m.rows[0] || {}, s.rows[0] || {}, generic) };
}

async function verifyNewProdD1(accountId) {
  const checkedAt = new Date().toISOString();
  const [infoRes, ttRes, tablesRes, migrationsRes, seedsRes] = await Promise.all([
    runWrangler(['d1', 'info', NEW_PROD_D1, '--json']),
    runWrangler(['d1', 'time-travel', 'info', NEW_PROD_D1, '--json']),
    d1Select(NEW_PROD_D1, Q_NEW_PROD_TABLES),
    d1Select(NEW_PROD_D1, Q_NEW_PROD_MIGRATIONS),
    d1Select(NEW_PROD_D1, Q_NEW_PROD_SEEDS),
  ]);
  const info = infoRes.ok ? parseJson(infoRes.stdout) : null;
  const timeTravel = ttRes.ok ? parseJson(ttRes.stdout) : null;
  if (!info || !tablesRes.ok || !migrationsRes.ok || !seedsRes.ok) {
    return { checkedAt, status: 'verification-incomplete', info: info || null, errors: [infoRes, ttRes, tablesRes, migrationsRes, seedsRes].filter((r) => !r.ok).map(sanitizeError), note: '新生产 D1 只读核对未完整成功；不得视为已验证，更不得写入。' };
  }
  const tableNames = tablesRes.rows.map((r) => r.name);
  const systemTables = tableNames.filter((n) => n === '_cf_KV' || n === 'd1_migrations');
  return {
    checkedAt,
    status: 'ok',
    uuid: info.uuid,
    name: info.name,
    createdAt: info.created_at,
    databaseSize: info.database_size ?? null,
    numTablesReported: info.num_tables ?? null,
    sqliteMasterTableCount: tableNames.length,
    appTableCount: tableNames.length - systemTables.length,
    systemTables,
    migrations: migrationsRes.rows,
    pendingMigrationsReadOnlyNote: '未运行 migrations apply；d1_migrations 仅 1 行登记 0001_a9_v175_bootstrap.sql。',
    seedCounts: seedsRes.rows[0] || {},
    timeTravelBookmark: timeTravel?.bookmark || null,
    readOnly: { changes: 0, changedDb: false, rowsWritten: 0, queries: 5 },
    note: '只读核对 UUID、表数量（78 张业务表 + d1_migrations + _cf_KV = sqlite_master 80）、迁移登记与 4 类种子计数；未写入、未迁移、未导出。',
  };
}

// ---------------------------------------------------------------------------
// Public read-only HTTP probes (no Cloudflare mutation; no credentials).
// ---------------------------------------------------------------------------
async function probePublic() {
  const targets = [
    { key: 'a9', url: 'https://a9.lat/' },
    { key: 'www', url: 'https://www.a9.lat/' },
    { key: 'app', url: 'https://app.a9.lat/' },
    { key: 'a9json', url: 'https://app.a9.lat/a9.json' },
    { key: 'icon', url: 'https://app.a9.lat/assets/token/a9-token-2048.png' },
    { key: 'apiHealth', url: 'https://api.a9.lat/api/health' },
    { key: 'test', url: 'https://test.a9.lat/' },
    { key: 'bronze', url: 'https://bronze-testnet.a9.lat/' },
    { key: 'bronzeHealth', url: 'https://bronze-testnet.a9.lat/api/health' },
    { key: 'statusPage', url: 'https://a9-v175-status-20261218.pages.dev/' },
  ];
  const results = await Promise.all(targets.map(async ({ key, url }) => {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'a9-cloudflare-readonly-inventory/1' } });
      const bytes = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get('content-type');
      const out = {
        key, url, status: res.status, contentType, location: res.headers.get('location') || null, bytes: bytes.length,
      };
      if (bytes.length <= 300000) out.sha256 = createHash('sha256').update(bytes).digest('hex');
      const text = bytes.toString('utf8');
      out.title = text.match(/<title>([^<]*)<\/title>/i)?.[1] || null;
      if (key === 'a9json' && res.status === 200) {
        const meta = parseJson(text);
        if (meta) out.metadata = { name: meta.name, symbol: meta.symbol, decimals: meta.decimals, image: meta.image, websites: meta.websites, social: meta.social };
      }
      if (key === 'apiHealth' || key === 'bronzeHealth') {
        const body = parseJson(text);
        out.errorCode = body?.error?.code || null;
        out.missingConfigNames = Array.isArray(body?.error?.missing) ? body.error.missing : null;
      }
      return out;
    } catch (error) {
      return { key, url, error: String(error?.message || error).slice(0, 160) };
    }
  }));
  const byKey = Object.fromEntries(results.map((r) => [r.key, r]));
  return { probedAt: new Date().toISOString(), note: '由本机发起的只读 GET/HEAD 等价探测，不携带 Cloudflare 凭据；用于佐证当前公网行为；不改变任何路由或配置。', results, byKey };
}

// ---------------------------------------------------------------------------
// Classification & resource assembly
// ---------------------------------------------------------------------------
const CLASSES = ['keep', 'backup-required', 'clean-first', 'clean-after-switch', 'unknown', 'forbidden'];

function cleanupId(type, id) { return `${type}:${id}`; }

function a9D1Class(name) {
  if (name === NEW_PROD_D1) return 'keep';
  if (D1_BACKUP_REQUIRED.has(name)) return 'backup-required';
  if (D1_CLEAN_FIRST.has(name)) return 'clean-first';
  return 'unknown';
}

function baseResource({ type, name, id, uuid = null, created = null, modified = null, size = null, sizeBytes = null, cls, inA9Scope, evidence, notes, ...rest }) {
  if (!CLASSES.includes(cls)) throw new Error(`INVALID_CLASS: ${cls}`);
  return {
    type, name, id: id ?? null, uuid, created, modified,
    size: size ?? sizeBytes ?? null, sizeBytes: sizeBytes ?? size ?? null,
    class: cls, inA9Scope: Boolean(inA9Scope),
    cleanupId: cleanupId(type, id ?? name),
    evidence, notes, ...rest,
  };
}

function mergeLegacyBaseline(legacy) {
  // The previous inventory (output/cloudflare-inventory-20261218.json) is only a baseline for
  // categories Wrangler cannot enumerate; live Wrangler results always win for D1/Pages/etc.
  const pagesCreated = { ...BASELINE_PAGES_CREATED };
  if (legacy && Array.isArray(legacy.pages)) {
    for (const p of legacy.pages) if (p?.name && p.createdOn) pagesCreated[p.name] = p.createdOn;
  }
  const routes = Array.isArray(legacy?.a9Routes) && legacy.a9Routes.length ? legacy.a9Routes : LEGACY_ROUTES;
  const domains = Array.isArray(legacy?.a9Domains) && legacy.a9Domains.length ? legacy.a9Domains : LEGACY_DOMAINS;
  const zoneId = domains[0]?.zone_id || LEGACY_ZONE.id;
  return { pagesCreated, routes, domains, zoneId };
}

export async function buildResources({ account, d1List, pagesList, queuesList, queueInfoByName, kvList: kvNamespaces, r2List: r2Buckets, workerProbes, newCandidates, baseline, prodVerification, keyChecks, probes, d1Bookmarks = new Map() }) {
  const resources = [];
  const add = (r) => { resources.push(r); return r; };

  // --- Account & protected external items ---
  add(baseResource({
    type: 'cloudflare-account', name: 'Cloudflare 账号（邮箱已脱敏）', id: account.accountId, cls: 'keep', inA9Scope: true,
    evidence: ['live: wrangler whoami（只解析 Account ID；未记录邮箱/token 权限/凭据）'],
    notes: '账号本身保留；禁止登出、停止 OAuth、删除账号或更改账号级安全设置。',
    maskedId: account.maskedId, cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
  }));
  add(baseResource({
    type: 'dns-zone', name: 'a9.lat', id: baseline.zoneId, cls: 'keep', inA9Scope: true,
    evidence: ['baseline: 旧盘点 a9Domains[].zone_id（verifiedThisRun=false；Wrangler 无 DNS/zone 只读命令）'],
    notes: 'a9.lat 区域必须保留；本轮未能通过 Wrangler 复核 DNS 记录。禁止删除区域、NS 或把整域迁走。',
    verifiedThisRun: false, cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
  }));
  add(baseResource({
    type: 'telegram-bot', name: '@A9_TonBot', id: '@A9_TonBot', cls: 'keep', inA9Scope: true,
    evidence: ['baseline: a9mini-v15-worker-production 最新版本普通变量 A9_TG_BOT_HANDLE 的名称为 A9_TonBot（只记录名称）'],
    notes: 'Telegram Bot 不属于 Cloudflare 资源；本轮未调用 Bot API、未改 Webhook。Webhook 变更必须单独授权。',
    cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
  }));

  // --- Public endpoints / content that must keep serving ---
  const probe = (key) => probes.byKey[key] || null;
  const endpointDefs = [
    { key: 'a9', name: 'https://a9.lat/', cls: 'keep', notes: '主域根站；新站切换后仍必须保留该域名与 HTTPS。当前由旧 Worker a9-official-web 服务。' },
    { key: 'www', name: 'https://www.a9.lat/', cls: 'keep', notes: 'www 域保留；当前 301 到 https://a9.lat/。' },
    { key: 'app', name: 'https://app.a9.lat/', cls: 'keep', notes: 'DApp/TonConnect 入口域名，必须保留；当前由旧 Pages a9-mini-app 托管。' },
    { key: 'a9json', name: 'https://app.a9.lat/a9.json', cls: 'keep', notes: 'Jetton 元数据端点；新站必须先同等提供并由业主验收后才可退役旧 Pages。' },
    { key: 'icon', name: 'https://app.a9.lat/assets/token/a9-token-2048.png', cls: 'keep', notes: 'a9.json 指向的代币图标；当前由旧 Pages a9-mini-app 托管，必须保留/先迁移。' },
    { key: 'apiHealth', name: 'https://api.a9.lat/api/health', cls: 'keep', notes: 'API 域名与路径必须保留；当前旧 Worker 返回 503 PRODUCTION_CONFIG_INCOMPLETE（缺主网配置），不是可删除对象。' },
    { key: 'test', name: 'https://test.a9.lat/', cls: 'clean-after-switch', actionable: false, notes: '退役范围：test.a9.lat 列入退役范围；待新站切换稳定并单独授权后，先解绑/删除 test 路由与旧 Pages 域名绑定。该 URL 不是可单独删除的 Cloudflare 资源。' },
    { key: 'bronze', name: 'https://bronze-testnet.a9.lat/', cls: 'unknown', actionable: false, notes: '旧青铜测试网子域；是否随 test.a9.lat 一并退役未获业主指示；先保留，单独确认。' },
  ];
  for (const def of endpointDefs) {
    const p = probe(def.key);
    add(baseResource({
      type: 'public-endpoint', name: def.name, id: def.name, cls: def.cls, inA9Scope: true,
      evidence: [
        `live: GET ${p?.url || def.name} => ${p?.error ? `ERROR ${p.error}` : `${p.status} ${p.contentType || ''} bytes=${p.bytes}${p.title ? ` title=${p.title}` : ''}`}`,
        'baseline: docs/75 / 旧盘点公网探测',
      ],
      notes: def.notes,
      cleanupActionable: def.actionable === true, requiresAuthorization: true,
      requiresBackup: false, verifiedThisRun: Boolean(p && !p.error),
      probeStatus: p && !p.error ? p.status : null,
      probeError: p?.error || null,
      title: p?.title || null,
      sha256: p?.sha256 || null,
    }));
  }

  // --- Workers (baseline probe + new candidate probes) ---
  const workerResources = [];
  const workerByName = new Map();
  const probesByName = new Map(workerProbes.map((w) => [w.name, w]));
  const candidateByName = new Map(newCandidates.map((w) => [w.name, w]));
  // Known workers: baseline 35 + any new candidate that actually exists.
  const allKnownWorkerNames = [...BASELINE_WORKER_NAMES, ...newCandidates.filter((w) => w.exists).map((w) => w.name)];
  for (const name of allKnownWorkerNames) {
    const probeData = probesByName.get(name) || candidateByName.get(name);
    if (!probeData || !probeData.exists) continue;
    const isNew = NEW_WORKER_CANDIDATES.includes(name) && !BASELINE_WORKER_NAMES.includes(name);
    const cls = isNew ? 'keep' : WORKER_CLEAN_FIRST.has(name) ? 'clean-first' : WORKER_UNKNOWN.has(name) ? 'unknown' : 'clean-after-switch';
    const bindings = probeData.bindings || [];
    const depD1 = bindings.filter((b) => b.type === 'd1').map((b) => ({ name: b.name, databaseId: b.database_id }));
    const depKv = bindings.filter((b) => b.type === 'kv_namespace').map((b) => ({ name: b.name, namespaceId: b.namespace_id }));
    const depQueue = bindings.filter((b) => b.type === 'queue').map((b) => ({ name: b.name, queueName: b.queue_name }));
    const depServices = bindings.filter((b) => b.type === 'service').map((b) => ({ name: b.name, service: b.service, environment: b.environment || null }));
    const depDo = bindings.filter((b) => b.type === 'durable_object_namespace').map((b) => ({ name: b.name, namespaceId: b.namespace_id, className: b.class_name }));
    const dependsOn = [
      ...depD1.map((d) => cleanupId('d1', d.databaseId)),
      ...depKv.map((d) => cleanupId('kv-namespace', d.namespaceId)),
      ...depQueue.map((d) => cleanupId('queue', d.queueName)),
      ...depServices.map((d) => cleanupId('worker', d.service)),
      ...depDo.map((d) => cleanupId('durable-object-namespace', d.namespaceId)),
    ];
    const notes = [];
    if (isNew) notes.push('新 v17.5 资源；保留，不得清理。');
    if (name === 'a9-official-web') notes.push('旧线上根域/ www Worker（旧基线路由 a9.lat/*、www.a9.lat/*）；新站切换稳定前禁删。');
    if (name === 'a9mini-v15-worker-production') notes.push('旧基线 api.a9.lat 自定义域指向；当前 /api/health 返回 503；切换稳定前禁删。');
    if (name === 'a9-c-lab-api') notes.push('旧基线 test.a9.lat/a9-testnet/* 与 test.a9.lat/api/* 路由目标；随 test.a9.lat 退役。');
    if (name === 'a9-bronze-testnet-gateway') notes.push('旧青铜测试网网关（custom domain/route）；退役范围待业主确认。');
    if (name === 'a9-login-7b2cb32') notes.push('绑定 Durable Object CHECKS/LoginCheck；DO 命名空间与存储无法用 Wrangler 备份/删除，归入 unknown 待业主确认。');
    if (depDo.length) notes.push('含 Durable Object 绑定：删除 Worker 前须先处理对应 DO 命名空间（Wrangler 无删除命令），且 DO 状态无法用 Wrangler 导出。');
    if (depQueue.length || ['a9-c-lab-consumer', 'a9-c-lab-executor', 'a9-c-lab-telemetry'].includes(name)) notes.push('依赖 a9-c-lab-jobs / a9-c-lab-dlq 队列生态；清理顺序须先停/删生产者与消费者（a9-c-lab-executor、a9-c-lab-consumer、a9-c-lab-telemetry），再删队列。');
    if (depKv.length) notes.push('依赖 KV a9-c-lab-shop-signer-tunnel（SIGNER_STATE）；KV 需先备份/确认后再删。');
    const r = add(baseResource({
      type: 'worker', name, id: name, created: probeData.versionNumber ? null : null, modified: probeData.latestDeploymentAt || null,
      cls, inA9Scope: true,
      evidence: [
        `live: wrangler deployments status --name ${name} --json => currentDeployment=${probeData.currentDeploymentId || 'n/a'} version=${probeData.currentVersionId || 'n/a'}`,
        `live: wrangler deployments list --name ${name} --json => observed=${probeData.deploymentsObserved}`,
        probeData.versionError ? `versions view error: ${probeData.versionError}` : `live: wrangler versions view ${probeData.currentVersionId || 'n/a'} --name ${name} --json（仅提取 bindings 名称/类型/引用 ID；未保留任何 plain_text 值）`,
        `live: wrangler secret list --name ${name} --format json => ${probeData.secretCount} 个名称${probeData.secretError ? `（${probeData.secretError}）` : ''}`,
      ],
      notes: notes.join(' ') || (cls === 'clean-first' ? '无当前版本绑定；旧测试元数据 Worker，清理候选（仍需独立授权与重新只读核对）。' : '旧 A9 Worker；默认切换稳定后再按精确 ID 逐项授权清理。'),
      currentDeploymentId: probeData.currentDeploymentId,
      currentVersionId: probeData.currentVersionId,
      versionNumber: probeData.versionNumber,
      currentDeploymentMessage: probeData.currentMessage,
      deploymentsObserved: probeData.deploymentsObserved,
      bindsD1: depD1, bindsKv: depKv, bindsQueues: depQueue, bindsServices: depServices, bindsDurableObjects: depDo,
      dependsOn: [...new Set(dependsOn)],
      requiredBy: [],
      secretNames: probeData.secretNames || [],
      secretCount: probeData.secretCount || 0,
      bindings,
      cleanupActionable: ['clean-first', 'backup-required', 'clean-after-switch'].includes(cls),
      requiresAuthorization: true, requiresBackup: cls === 'backup-required',
    }));
    workerResources.push(r);
    workerByName.set(name, r);
  }

  // Reverse dependencies between workers (service bindings).
  for (const w of workerResources) {
    for (const s of w.bindsServices || []) {
      const target = workerByName.get(s.service);
      if (target && !target.requiredBy.includes(w.name)) target.requiredBy.push(w.name);
    }
  }

  // --- D1 (live list; baseline + new prod are A9; every other DB is out of scope) ---
  const workerByD1 = new Map();
  for (const w of workerResources) for (const d of w.bindsD1 || []) {
    const list = workerByD1.get(d.databaseId) || [];
    list.push(w.name);
    workerByD1.set(d.databaseId, list);
  }
  const keyCheckByName = new Map((keyChecks || []).map((k) => [k.name, k]));
  const d1Resources = [];
  for (const db of d1List) {
    const inScope = db.name === NEW_PROD_D1 || BASELINE_D1.includes(db.name);
    const cid = cleanupId('d1', db.uuid);
    if (!inScope) {
      add(baseResource({
        type: 'd1', name: db.name, id: db.uuid, uuid: db.uuid, created: db.created_at ?? null,
        size: db.file_size ?? null, sizeBytes: db.file_size ?? null, cls: 'forbidden', inA9Scope: false,
        evidence: ['live: wrangler d1 list --json'],
        notes: '非 A9 资源（不在基线范围与 v17.5 新资源内）；禁删，不纳入清理。',
        cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
      }));
      continue;
    }
    const cls = a9D1Class(db.name);
    const boundByWorkers = db.name === NEW_PROD_D1 ? [] : (workerByD1.get(db.uuid) || []);
    const isNew = db.name === NEW_PROD_D1;
    let notes;
    if (isNew) notes = '新 v17.5 生产库（keep）：UUID/78 张业务表/首迁移/种子已只读核对；禁止写入、重迁移、导入旧数据或删除。';
    else if (cls === 'backup-required') notes = boundByWorkers.length
      ? `旧 A9 状态库；当前最新 Worker 版本绑定：${boundByWorkers.join('、')}。必须逐库导出+隔离还原+对账；旧线上依赖切换稳定且另获删除授权后才可删。`
      : '旧 A9 状态/恢复副本库；未出现在当前最新 Worker 绑定中。删除前仍须导出+隔离还原+对账并另获删除授权。';
    else if (cls === 'clean-first') notes = '无已知最新版本绑定，属于旧测试/演练/暂存/空壳库；仅作为“可先清理候选”（仍须逐 ID 授权；D1 删除一律要求备份回执与删除前复查）。';
    else notes = '归属/依赖未确认；先保留待业主确认。';
    const check = keyCheckByName.get(db.name);
    const counts = check ? { ...check } : db.name === 'a9-mainnet'
      ? { ...(keyChecks.find((k) => k.name === 'a9-mainnet') || {}) }
      : { status: 'not-checked', note: '非关键库本轮不做计数检查；不得视为无在途订单/退款/未结责任。' };
    const inFlightFlags = Array.isArray(check?.flags) ? check.flags : [];
    const timeTravel = isNew
      ? { checkedAt: prodVerification?.checkedAt || null, bookmark: prodVerification?.timeTravelBookmark || null, source: 'newProductionVerification' }
      : (d1Bookmarks.get(db.name) || null);
    const r = add(baseResource({
      type: 'd1', name: db.name, id: db.uuid, uuid: db.uuid, created: db.created_at ?? null,
      size: db.file_size ?? null, sizeBytes: db.file_size ?? null, cls, inA9Scope: true,
      evidence: [
        'live: wrangler d1 list --json',
        ...(isNew ? ['live: wrangler d1 info a9-v175-prod-ledger --json', 'live: wrangler d1 execute a9-v175-prod-ledger --remote --json（仅 SELECT 表名/迁移/种子计数）', 'live: wrangler d1 time-travel info a9-v175-prod-ledger --json'] : []),
        ...(boundByWorkers.length ? [`live: wrangler versions view（最新版本绑定 DB => ${boundByWorkers.join(', ')}）`] : []),
        ...(check ? [`live: wrangler d1 execute ${db.name} --remote --json（仅 SELECT COUNT/json_group_object 聚合）`] : []),
        ...(db.name === 'a9-mainnet' ? ['live: wrangler d1 execute a9-mainnet --remote --json（仅 sqlite_master 表名检查）'] : []),
      ],
      notes,
      boundByWorkers,
      dependsOn: boundByWorkers.map((w) => cleanupId('worker', w)),
      deletionWindow: isNew ? null : cls === 'clean-first' ? '备份回执 + 弃用确认 + 删除授权后；可先于新站切换（候选）' : '备份回执 + 旧线上依赖切换稳定 + 删除授权后',
      cleanupActionable: !isNew && cls !== 'unknown',
      requiresAuthorization: true, requiresBackup: !isNew,
      counts,
      inFlightFlags,
      ...(inFlightFlags.length ? { blockers: inFlightFlags.map((f) => `在途/未结责任未清，删除前须人工核对并留档：${f}`) } : {}),
      timeTravel,
      ...(isNew ? { verification: prodVerification } : {}),
    }));
    d1Resources.push(r);
  }

  // Record a9-mainnet schema check as a key check result when present.
  const mainnetResource = d1Resources.find((r) => r.name === 'a9-mainnet');
  if (mainnetResource) {
    const schemaCheck = (keyChecks || []).find((k) => k.name === 'a9-mainnet');
    if (schemaCheck) mainnetResource.counts = schemaCheck;
  }

  // --- Pages projects (live list; baseline old + explicit new status page are A9; rest forbidden) ---
  const pagesResources = [];
  for (const p of pagesList) {
    const name = p['Project Name'];
    const domains = String(p['Project Domains'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const inScope = BASELINE_PAGES.includes(name) || NEW_PAGES_KEEP.includes(name);
    const cid = cleanupId('pages-project', name);
    if (!inScope) {
      add(baseResource({
        type: 'pages-project', name, id: name, modified: null, cls: 'forbidden', inA9Scope: false,
        evidence: ['live: wrangler pages project list --json'],
        notes: '非 A9 资源（不在旧基线 10 个 A9 Pages 与新 v17.5 状态页清单内）；禁删，不纳入清理。',
        cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
      }));
      continue;
    }
    const depInfo = await pagesDeployments(name);
    const isNew = NEW_PAGES_KEEP.includes(name);
    const cls = isNew ? 'keep' : PAGES_CLEAN_FIRST.has(name) ? 'clean-first' : 'clean-after-switch';
    const deployments = depInfo.deployments;
    const latest = deployments[0] || null;
    const customDomains = domains.filter((d) => !d.endsWith('.pages.dev'));
    const notes = [];
    if (isNew) notes.push('新 v17.5 只读状态页（“A9 v17.5 · 上线核验中”）；保留，不纳入清理。');
    if (name === 'a9-mini-app') notes.push('旧 app.a9.lat Pages，同时是 https://app.a9.lat/a9.json 与代币图标 /assets/token/a9-token-2048.png 的当前唯一托管；新站必须同等提供并实测 200 后才可退役此项目。');
    if (name === 'a9-pulse-mini-t16-c4d7d40') notes.push('绑定 test.a9.lat；随 test.a9.lat 退役范围，切换稳定并单独授权后清理。');
    if (name === 'a9-bronze-testnet-web') notes.push('旧青铜测试网页（gateway 的 A9_TESTNET_WEB_ORIGIN）；退役范围待业主确认。');
    if (name === 'a9-v17-testnet-candidate') notes.push('旧 v17 测试网候选页，同时是其 Worker 的 API/ton_proof 域；随旧测试环境退役。');
    if (cls === 'clean-first') notes.push('仅 pages.dev，未绑定自定义域、未出现在最新 Worker 依赖；作为旧测试页清理候选，仍需逐 ID 授权复核。');
    const r = add(baseResource({
      type: 'pages-project', name, id: name, created: baseline.pagesCreated[name] || null, modified: null,
      cls, inA9Scope: true,
      evidence: [
        'live: wrangler pages project list --json',
        `live: wrangler pages deployment list --project-name ${name} --json => count=${deployments.length}${depInfo.error ? ` error=${depInfo.error}` : ''}`,
        ...(latest ? [`latest deployment=${latest.id} env=${latest.environment} branch=${latest.branch || 'n/a'} source=${latest.source || 'n/a'} status=${latest.statusText || 'n/a'}`] : []),
      ],
      notes: notes.join(' '),
      domains, customDomains,
      modifiedText: p['Last Modified'] ?? null,
      deployments,
      deploymentCountObserved: deployments.length,
      latestDeploymentId: latest?.id || null,
      latestDeploymentUrl: latest?.url || null,
      latestDeploymentSource: latest?.source || null,
      latestDeploymentEnvironment: latest?.environment || null,
      cleanupActionable: ['clean-first', 'backup-required', 'clean-after-switch'].includes(cls),
      requiresAuthorization: true, requiresBackup: false,
      blockers: customDomains.length ? [`先切换/解绑自定义域：${customDomains.join(', ')}`, ...(name === 'a9-mini-app' ? ['先验证新站同等提供 https://app.a9.lat/a9.json 与 /assets/token/a9-token-2048.png'] : [])] : (name === 'a9-mini-app' ? ['先验证新站同等提供 https://app.a9.lat/a9.json 与 /assets/token/a9-token-2048.png'] : []),
    }));
    pagesResources.push(r);
  }

  // --- Queues ---
  const queueResources = [];
  for (const q of queuesList) {
    const info = queueInfoByName.get(q.name) || null;
    const inScope = QUEUE_CLEAN_AFTER_SWITCH.has(q.name) || QUEUE_UNKNOWN.has(q.name);
    if (!inScope) {
      add(baseResource({
        type: 'queue', name: q.name, id: q.id, created: q.created, modified: q.modified,
        cls: 'forbidden', inA9Scope: false,
        evidence: ['live: wrangler queues list'],
        notes: '非 A9 队列；禁删，不纳入清理。',
        cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
      }));
      continue;
    }
    const cls = QUEUE_UNKNOWN.has(q.name) ? 'unknown' : 'clean-after-switch';
    const producers = info?.producers ?? [];
    const consumers = info?.consumers ?? [];
    const notes = q.name === 'a9-c-lab-dlq'
      ? '死信队列，可能含失败任务消息；Wrangler 无法读取/导出消息正文或积压数量；归入 unknown，先保留待业主确认。'
      : '旧 c-lab 任务队列；Wrangler 不显示消息积压数量，删除前必须在控制台确认无积压/在途任务，并先处理生产者 a9-c-lab-executor、消费者 a9-c-lab-consumer（及读取方 a9-c-lab-telemetry）。';
    add(baseResource({
      type: 'queue', name: q.name, id: q.id, created: q.created, modified: q.modified,
      cls, inA9Scope: true,
      evidence: [
        'live: wrangler queues list',
        `live: wrangler queues info ${q.name} => producers=[${producers.join(',')}] consumers=[${consumers.join(',')}]`,
        ...(q.name === 'a9-c-lab-jobs' ? ['live: wrangler versions view（a9-c-lab-telemetry 普通变量 JOBS/DLQ 引用队列 ID；仅名称/ID，未记录变量值）'] : []),
      ],
      notes,
      producers, consumers,
      messageBacklog: 'unavailable: wrangler queues info 不返回消息数量/正文；未读取消息',
      dependsOn: [
        ...producers.map((w) => cleanupId('worker', w)),
        ...consumers.map((w) => cleanupId('worker', w)),
        ...(q.name === 'a9-c-lab-jobs' ? [cleanupId('worker', 'a9-c-lab-telemetry')] : []),
      ],
      cleanupActionable: cls !== 'unknown',
      requiresAuthorization: true, requiresBackup: cls !== 'unknown',
      blockers: q.name === 'a9-c-lab-jobs' ? [
        '先在控制台确认队列无积压/在途消息（Wrangler 无消息只读查看）',
        '先停/删生产者 worker:a9-c-lab-executor、消费者 worker:a9-c-lab-consumer，并处理读取方 worker:a9-c-lab-telemetry',
      ] : ['DLQ 内容/积压不可由 Wrangler 只读查看；需人工在控制台核对并确认是否保留'],
    }));
    queueResources.push(q);
  }

  // --- KV namespaces ---
  for (const kv of kvNamespaces) {
    const inScope = KV_A9.has(kv.title);
    if (!inScope) {
      add(baseResource({
        type: 'kv-namespace', name: kv.title, id: kv.id, cls: 'forbidden', inA9Scope: false,
        evidence: ['live: wrangler kv namespace list'],
        notes: '非 A9 KV 命名空间；禁删，不纳入清理（包括名称通用的 KV，归属按旧基线 scoped 为非 A9）。',
        cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
      }));
      continue;
    }
    const boundByWorkers = workerResources.filter((w) => (w.bindsKv || []).some((b) => b.namespaceId === kv.id)).map((w) => w.name);
    add(baseResource({
      type: 'kv-namespace', name: kv.title, id: kv.id, cls: 'clean-after-switch', inA9Scope: true,
      evidence: ['live: wrangler kv namespace list', `live: wrangler versions view（SIGNER_STATE => namespace_id=${kv.id}）`],
      notes: '旧 c-lab 签名隧道状态 KV，绑定于 a9-c-lab-shop-signer；需先确认内容是否仍需保留（Wrangler 未读取任何 KV 键值），并先停/删绑定 Worker 后才可清理。',
      boundByWorkers,
      dependsOn: boundByWorkers.map((w) => cleanupId('worker', w)),
      cleanupActionable: true, requiresAuthorization: true, requiresBackup: true,
      blockers: boundByWorkers.length ? [`先停/删绑定 Worker：${boundByWorkers.join(', ')}；删除前确认 KV 键值无需保留或已备份（本轮未读取 KV 数据）`] : [],
    }));
  }

  // --- R2 buckets ---
  for (const bucket of r2Buckets) {
    const cls = R2_UNKNOWN.has(bucket.name) ? 'unknown' : 'forbidden';
    add(baseResource({
      type: 'r2-bucket', name: bucket.name, id: bucket.name, created: bucket.created || null,
      cls, inA9Scope: false,
      evidence: ['live: wrangler r2 bucket list'],
      notes: cls === 'unknown'
        ? '名称可能与 A9 旧任务卡素材有关，但旧基线 R2（名称含 a9）为 0，归属未证实；先保留待业主确认，不纳入清理、不读取对象。'
        : '非 A9 R2 桶（旧基线确认 A9 相关 R2 为 0）；禁删，不读取对象。',
      cleanupActionable: false, requiresAuthorization: true, requiresBackup: false,
    }));
  }

  // --- Durable Objects discovered from live Worker bindings ---
  for (const w of workerResources) {
    for (const d of w.bindsDurableObjects || []) {
      add(baseResource({
        type: 'durable-object-namespace', name: `${d.className} (${w.name}/${d.name})`, id: d.namespaceId,
        cls: 'unknown', inA9Scope: true,
        evidence: [`live: wrangler versions view ${w.currentVersionId || 'n/a'} --name ${w.name} --json（durable_object_namespace：class=${d.className} namespace_id=${d.namespaceId}）`],
        notes: '从旧 Worker 最新版本绑定新发现的 A9 Durable Object 命名空间；账号级其他 DO 无法通过 Wrangler 枚举。Wrangler 无 DO 备份/删除命令，且对象存储可能含状态；先保留待业主确认，不纳入自动计划。',
        worker: w.name, bindingName: d.name, className: d.className,
        cleanupActionable: false, requiresAuthorization: true, requiresBackup: true,
        blockers: [`绑定 Worker：${w.name}；删除 Worker 前须先处理 DO 命名空间`],
      }));
    }
  }

  // --- Legacy routes & custom domains (baseline only; wrangler cannot re-list) ---
  for (const route of baseline.routes) {
    const cls = route.script === 'a9-bronze-testnet-gateway' ? 'unknown' : 'clean-after-switch';
    add(baseResource({
      type: 'worker-route', name: route.pattern, id: route.id, cls, inA9Scope: true,
      evidence: ['baseline: 旧盘点 a9Routes（Cloudflare API 只读，2026-12-18T09:49Z）；本轮 Wrangler 无 routes 只读命令，verifiedThisRun=false'],
      notes: cls === 'unknown'
        ? '旧青铜测试网路由；是否随 test.a9.lat 退役待业主确认。旧基线证据，本轮未复核，不生成自动命令。'
        : `旧 Worker 路由 → ${route.script}；域名本身保留（a9.lat/www/api 属保留项）。仅在新目标接管且稳定后，按控制台核对到的当前 route ID 解绑/删除旧路由；本轮未复核 ID。`,
      worker: route.script, verifiedThisRun: false, cleanupActionable: false,
      requiresAuthorization: true, requiresBackup: false,
    }));
  }
  for (const domain of baseline.domains) {
    const keepDomains = new Set(['a9.lat', 'www.a9.lat', 'api.a9.lat']);
    const isKeep = keepDomains.has(domain.hostname);
    const cls = isKeep ? 'keep' : (domain.hostname === 'bronze-testnet.a9.lat' ? 'unknown' : 'unknown');
    add(baseResource({
      type: 'worker-custom-domain', name: domain.hostname, id: domain.id, cls, inA9Scope: true,
      evidence: [`baseline: 旧盘点 a9Domains（service=${domain.service}, zone_id=${domain.zone_id}；cert_id=${domain.cert_id}）；本轮 Wrangler 无账户级自定义域只读列表，verifiedThisRun=false`],
      notes: isKeep
        ? `保留域名 ${domain.hostname}；旧绑定指向 ${domain.service}，仅在新站接管时改绑。域名本身禁止删除；旧绑定记录只作回退证据，不生成删除命令。`
        : '旧青铜测试网专用子域绑定；是否退役未获业主指示；先保留待确认。本轮未复核。',
      worker: domain.service, zoneId: domain.zone_id, verifiedThisRun: false, cleanupActionable: false,
      requiresAuthorization: true, requiresBackup: false,
    }));
  }

  return { resources, workerByName };
}

// ---------------------------------------------------------------------------
// Summary & invariants
// ---------------------------------------------------------------------------
export const PROTECTED_RULES = [
  { type: 'd1', name: 'a9-v175-prod-ledger', cls: 'keep' },
  { type: 'dns-zone', name: 'a9.lat', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://app.a9.lat/a9.json', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://app.a9.lat/assets/token/a9-token-2048.png', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://app.a9.lat/', cls: 'keep' },
  { type: 'telegram-bot', name: '@A9_TonBot', cls: 'keep' },
  { type: 'cloudflare-account', name: 'Cloudflare 账号（邮箱已脱敏）', cls: 'keep' },
];
const DELETABLE_CLASSES = new Set(['clean-first', 'backup-required', 'clean-after-switch']);

export function assertInventoryInvariants(inventory) {
  if (!inventory || !Array.isArray(inventory.resources)) throw new Error('INVENTORY_INVALID');
  const problems = [];
  for (const r of inventory.resources) {
    if (!CLASSES.includes(r.class)) problems.push(`${r.cleanupId || r.name}: invalid class ${r.class}`);
    if (r.inA9Scope === false && DELETABLE_CLASSES.has(r.class)) problems.push(`${r.cleanupId || r.name}: 非 A9 资源被标为可删除类 ${r.class}`);
    if (r.inA9Scope === false && r.class === 'keep') problems.push(`${r.cleanupId || r.name}: 非 A9 资源不应标为 keep（应为 forbidden/unknown）`);
  }
  for (const rule of PROTECTED_RULES) {
    const found = inventory.resources.find((r) => r.type === rule.type && r.name === rule.name);
    if (!found) problems.push(`缺少受保护资源：${rule.type}:${rule.name}`);
    else if (found.class !== rule.cls) problems.push(`受保护资源被改类：${rule.type}:${rule.name} => ${found.class}（必须 ${rule.cls}）`);
    else if (found.cleanupActionable === true) problems.push(`受保护资源被标为可执行清理：${rule.type}:${rule.name}`);
  }
  const nonA9 = inventory.resources.filter((r) => r.inA9Scope === false);
  if (!nonA9.some((r) => r.class === 'forbidden')) problems.push('缺少非 A9 forbidden 资源，无法证明禁删边界');
  if (problems.length) throw new Error(`INVENTORY_PROTECTION_VIOLATION: ${problems.join('; ')}`);
  return true;
}

export function summarizeInventory(resources, probes, account) {
  const types = [...new Set(resources.map((r) => r.type))];
  const categories = {};
  for (const type of types) {
    const rows = resources.filter((r) => r.type === type);
    const byClass = Object.fromEntries(CLASSES.map((c) => [c, rows.filter((r) => r.class === c).length]).filter(([, n]) => n > 0));
    categories[type] = {
      observed: rows.length,
      a9Scope: rows.filter((r) => r.inA9Scope).length,
      outOfScope: rows.filter((r) => !r.inA9Scope).length,
      byClass,
    };
  }
  const byClass = Object.fromEntries(CLASSES.map((c) => [c, resources.filter((r) => r.class === c).length]));
  const a9ByClass = Object.fromEntries(CLASSES.map((c) => [c, resources.filter((r) => r.class === c && r.inA9Scope).length]));
  return {
    totalResourcesRecorded: resources.length,
    a9ScopeResources: resources.filter((r) => r.inA9Scope).length,
    outOfScopeResources: resources.filter((r) => !r.inA9Scope).length,
    byClass,
    a9ByClass,
    categories,
    probes: probes.results,
    account: { id: account.accountId, maskedId: account.maskedId },
  };
}

// ---------------------------------------------------------------------------
// Comparison with previous inventory (pure; A9 details only; non-A9 counts only)
// ---------------------------------------------------------------------------
function normalizeCountsForCompare(counts) {
  if (!counts || typeof counts !== 'object') return null;
  const copy = JSON.parse(JSON.stringify(counts));
  delete copy.checkedAt;
  return copy;
}

function comparableFields(r) {
  const base = {
    class: r.class,
    inA9Scope: r.inA9Scope === true,
    cleanupActionable: r.cleanupActionable === true,
    requiresBackup: r.requiresBackup === true,
  };
  if (r.type === 'd1') {
    return {
      ...base,
      uuid: r.uuid ?? r.id ?? null,
      size: r.size ?? null,
      boundByWorkers: r.boundByWorkers ?? [],
      counts: normalizeCountsForCompare(r.counts),
    };
  }
  if (r.type === 'worker') {
    return {
      ...base,
      currentDeploymentId: r.currentDeploymentId ?? null,
      currentVersionId: r.currentVersionId ?? null,
      versionNumber: r.versionNumber ?? null,
      deploymentsObserved: r.deploymentsObserved ?? null,
      bindsD1: r.bindsD1 ?? [],
      bindsKv: r.bindsKv ?? [],
      bindsQueues: r.bindsQueues ?? [],
      bindsServices: r.bindsServices ?? [],
      bindsDurableObjects: r.bindsDurableObjects ?? [],
      dependsOn: [...(r.dependsOn ?? [])].sort(),
      requiredBy: [...(r.requiredBy ?? [])].sort(),
      secretNames: r.secretNames ?? [],
      secretCount: r.secretCount ?? 0,
    };
  }
  if (r.type === 'pages-project') {
    return {
      ...base,
      latestDeploymentId: r.latestDeploymentId ?? null,
      latestDeploymentSource: r.latestDeploymentSource ?? null,
      latestDeploymentEnvironment: r.latestDeploymentEnvironment ?? null,
      deploymentCountObserved: r.deploymentCountObserved ?? null,
      domains: r.domains ?? [],
      customDomains: r.customDomains ?? [],
    };
  }
  if (r.type === 'queue') {
    return { ...base, producers: r.producers ?? [], consumers: r.consumers ?? [], dependsOn: [...(r.dependsOn ?? [])].sort() };
  }
  if (r.type === 'kv-namespace') {
    return { ...base, boundByWorkers: r.boundByWorkers ?? [], dependsOn: [...(r.dependsOn ?? [])].sort() };
  }
  if (r.type === 'public-endpoint') {
    return { ...base, probeStatus: r.probeStatus ?? null, probeError: r.probeError ?? null, bytes: r.bytes ?? null, sha256: r.sha256 ?? null };
  }
  if (r.type === 'worker-route' || r.type === 'worker-custom-domain') {
    return { ...base, worker: r.worker ?? null };
  }
  return base;
}

function compactDiffValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') return value;
  const text = JSON.stringify(value);
  if (text.length <= 600) return value;
  return { truncatedJson: text.slice(0, 520), jsonLength: text.length };
}

function compareResourceFields(previous, current) {
  const prevFields = comparableFields(previous);
  const currFields = comparableFields(current);
  const changes = [];
  for (const key of Object.keys(currFields)) {
    // Newly added evidence fields absent from the previous snapshot are not resource state changes.
    if (!(key in prevFields)) continue;
    if (JSON.stringify(prevFields[key]) !== JSON.stringify(currFields[key])) {
      changes.push({ field: key, from: compactDiffValue(prevFields[key]), to: compactDiffValue(currFields[key]) });
    }
  }
  return changes;
}

function classDelta(prevByClass = {}, currByClass = {}) {
  const delta = {};
  for (const cls of CLASSES) {
    const diff = (currByClass[cls] || 0) - (prevByClass[cls] || 0);
    if (diff !== 0) delta[cls] = diff;
  }
  return delta;
}

/**
 * Deterministic diff keyed by exact cleanupId. Non-A9 resources are counted only (never named/ID'd here).
 * Time-of-run probes/evidence strings are excluded by design; only stable resource metadata is compared.
 */
export function buildInventoryComparison(previous, current, { baselinePath = null } = {}) {
  if (!previous || !Array.isArray(previous.resources) || !current || !Array.isArray(current.resources)) {
    throw new Error('INVENTORY_COMPARISON_INVALID');
  }
  const prevBy = new Map(previous.resources.map((r) => [r.cleanupId, r]));
  const currBy = new Map(current.resources.map((r) => [r.cleanupId, r]));
  const ref = (r) => ({ cleanupId: r.cleanupId, type: r.type, name: r.name, id: r.id ?? null, class: r.class, inA9Scope: true });
  const added = [];
  const removed = [];
  const changed = [];
  const nonA9 = { addedCount: 0, removedCount: 0, changedCount: 0 };
  for (const [id, r] of currBy) {
    const p = prevBy.get(id);
    if (!p) {
      if (r.inA9Scope !== false) added.push(ref(r)); else nonA9.addedCount += 1;
      continue;
    }
    const anyA9 = r.inA9Scope !== false || p.inA9Scope !== false;
    const fields = compareResourceFields(p, r);
    if (!fields.length) continue;
    if (anyA9) changed.push({ ...ref(r), changes: fields }); else nonA9.changedCount += 1;
  }
  for (const [id, p] of prevBy) {
    if (currBy.has(id)) continue;
    if (p.inA9Scope !== false) removed.push(ref(p)); else nonA9.removedCount += 1;
  }
  added.sort((a, b) => a.cleanupId.localeCompare(b.cleanupId));
  removed.sort((a, b) => a.cleanupId.localeCompare(b.cleanupId));
  changed.sort((a, b) => a.cleanupId.localeCompare(b.cleanupId));

  const focus = {};
  const prevProd = previous.newProductionVerification || {};
  const currProd = current.newProductionVerification || {};
  const prodFields = ['status', 'uuid', 'name', 'createdAt', 'databaseSize', 'appTableCount', 'sqliteMasterTableCount', 'migrations', 'seedCounts'];
  const prodChanged = [];
  for (const field of prodFields) {
    if (prevProd[field] !== undefined && JSON.stringify(prevProd[field]) !== JSON.stringify(currProd[field])) {
      prodChanged.push({ field, from: compactDiffValue(prevProd[field]), to: compactDiffValue(currProd[field]) });
    }
  }
  focus.newProduction = {
    dataPlaneFieldsChanged: prodChanged,
    timeTravelBookmark: { from: prevProd.timeTravelBookmark ?? null, to: currProd.timeTravelBookmark ?? null, changed: (prevProd.timeTravelBookmark ?? null) !== (currProd.timeTravelBookmark ?? null) },
  };
  const oldD1 = current.resources.filter((r) => r.type === 'd1' && r.name !== NEW_PROD_D1 && r.inA9Scope !== false);
  focus.oldD1Bookmarks = {
    recorded: oldD1.filter((r) => r.timeTravel?.bookmark).length,
    unavailable: oldD1.filter((r) => !r.timeTravel?.bookmark).map((r) => ({ name: r.name, uuid: r.uuid, error: r.timeTravel?.error || 'NOT_RECORDED' })),
  };

  const prevSummary = previous.summary || {};
  const currSummary = current.summary || {};
  const delta = {
    totalResourcesRecorded: (currSummary.totalResourcesRecorded || 0) - (prevSummary.totalResourcesRecorded || 0),
    a9ScopeResources: (currSummary.a9ScopeResources || 0) - (prevSummary.a9ScopeResources || 0),
    outOfScopeResources: (currSummary.outOfScopeResources || 0) - (prevSummary.outOfScopeResources || 0),
    byClass: classDelta(prevSummary.byClass, currSummary.byClass),
    a9ByClass: classDelta(prevSummary.a9ByClass, currSummary.a9ByClass),
  };

  return {
    schema: 'a9-cloudflare-inventory-diff/1',
    baselinePath,
    baselineGeneratedAt: previous.generatedAt ?? null,
    currentGeneratedAt: current.generatedAt ?? null,
    method: '按 cleanupId（type:id/uuid）精确对比；只比较稳定资源元数据，忽略探测时间/相对时间文案/evidence 文本/checkedAt。非 A9 仅计数不列名。',
    totals: {
      previous: previous.resources.length,
      current: current.resources.length,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged: [...currBy.keys()].filter((id) => prevBy.has(id)).length - changed.length - nonA9.changedCount,
      nonA9,
    },
    summaryDelta: delta,
    added,
    removed,
    changed,
    focus,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export async function runInventory({ outPath = DEFAULT_OUT, baselinePath = null, now = () => new Date(), fetchProbes = true } = {}) {
  const startedAt = now().toISOString();
  const account = await collectAccount();
  const legacy = existsSync(LEGACY_INVENTORY_PATH) ? parseJson(await readFile(LEGACY_INVENTORY_PATH, 'utf8')) : null;
  const baseline = mergeLegacyBaseline(legacy);
  const resolvedBaselinePath = baselinePath
    ? resolve(REPO_ROOT, baselinePath)
    : (existsSync(PREVIOUS_INVENTORY_PATH) ? PREVIOUS_INVENTORY_PATH : (existsSync(LEGACY_INVENTORY_PATH) ? LEGACY_INVENTORY_PATH : null));
  const previousInventory = resolvedBaselinePath && existsSync(resolvedBaselinePath)
    ? parseJson(await readFile(resolvedBaselinePath, 'utf8'))
    : null;
  const baselineDisplayPath = resolvedBaselinePath ? (relative(REPO_ROOT, resolvedBaselinePath) || resolvedBaselinePath) : null;

  const [d1List, pagesList, queuesList, kvNamespaces, r2Buckets] = await Promise.all([
    listD1(), listPages(), listQueues(), kvList(), r2List(),
  ]);
  const queuesA9 = queuesList.filter((q) => QUEUE_CLEAN_AFTER_SWITCH.has(q.name) || QUEUE_UNKNOWN.has(q.name));
  const queueInfoList = await mapLimit(queuesA9, 2, (q) => queueInfo(q.name));
  const queueInfoByName = new Map(queueInfoList.filter(Boolean).map((q) => [q.name, q]));

  // Probe baseline workers + new candidate names (read-only per-name queries only).
  const probes = await mapLimit([...BASELINE_WORKER_NAMES, ...NEW_WORKER_CANDIDATES], 5, (name) => inspectWorker(name));
  // inspectWorker returns {name, exists:false,error} for absent names; guard the candidate list shape.
  const normalizedProbes = probes.map((p) => p || { name: 'unknown', exists: false, error: 'PROBE_FAILED' });
  const workerProbes = normalizedProbes.filter((p) => BASELINE_WORKER_NAMES.includes(p.name));
  const candidateProbes = normalizedProbes.filter((p) => NEW_WORKER_CANDIDATES.includes(p.name));

  // New production D1 read-only verification.
  const prodVerification = await verifyNewProdD1(account.accountId);

  // Old A9 D1 Time Travel bookmarks (read-only; evidence for backup window reference only).
  const d1Bookmarks = new Map();
  {
    const oldD1Targets = d1List.filter((db) => BASELINE_D1.includes(db.name));
    await mapLimit(oldD1Targets, 4, async (db) => {
      const res = await runWrangler(['d1', 'time-travel', 'info', db.name, '--json']);
      const checkedAt = now().toISOString();
      if (res.ok) {
        const parsed = parseJson(res.stdout);
        d1Bookmarks.set(db.name, { checkedAt, bookmark: parsed?.bookmark || null, error: parsed?.bookmark ? null : 'BOOKMARK_UNAVAILABLE' });
      } else {
        d1Bookmarks.set(db.name, { checkedAt, bookmark: null, error: sanitizeError(res) });
      }
    });
  }

  // Old D1 aggregate counts (read-only; all 23 backup-required DBs + table list for a9-mainnet).
  const keyChecks = await mapLimit(KEY_D1_CHECKS, 2, async (spec) => ({ name: spec.name, ...(await auditD1Database(spec)) }));
  // Schema-only check for a9-mainnet (tiny skeleton; not in key counts).
  {
    const r = await d1Select('a9-mainnet', Q_SQLITE_TABLES);
    keyChecks.push({
      name: 'a9-mainnet',
      checkedAt: now().toISOString(),
      status: r.ok ? 'ok' : 'inaccessible/unknown',
      kind: 'table-list-only',
      tables: r.ok ? r.rows.map((x) => x.name) : null,
      appTableCount: r.ok ? r.rows.filter((x) => x.name !== '_cf_KV' && x.name !== 'd1_migrations').length : null,
      flags: r.ok ? [] : ['表名读取失败：不得视为空库或可安全删除'],
      error: r.ok ? undefined : r.error,
      note: '仅做 sqlite_master 表名检查（a9-mainnet 不在关键计数库集合）；若只有 _cf_KV 则无业务表，但仍需授权与复查。',
    });
  }

  const publicProbes = fetchProbes ? await probePublic() : { probedAt: null, results: [], byKey: {} };

  const { resources } = await buildResources({
    account, d1List, pagesList, queuesList, queueInfoByName, kvList: kvNamespaces, r2List: r2Buckets,
    workerProbes, newCandidates: candidateProbes, baseline, prodVerification, keyChecks, probes: publicProbes, d1Bookmarks,
  });

  const backupCount = [...D1_BACKUP_REQUIRED].length;
  const cleanFirstD1Count = [...D1_CLEAN_FIRST].length;
  const limitations = {
    scopeDefinition: 'A9 范围来自 docs/75、上一轮 output/cloudflare-inventory-20261218.json 基线以及显式已知的新 v17.5 资源；不使用名称前缀/正则匹配生成清理范围。',
    accountWideWorkerEnumeration: 'unavailable：wrangler 4.174.0 没有列出账号全部 Worker 的只读子命令；只逐名复核旧基线 35 个 Worker，并探测 a9-v175-prod-api / a9-v175-prod-web / a9-v175-status-20261218 三个候选名。账号内非 A9 Worker 未枚举；如另有新建 Worker 未在候选清单中，本清单不会发现。',
    pendingNewWorkers: { a9_v175_prod_api: candidateProbes.find((p) => p.name === 'a9-v175-prod-api')?.exists || false, a9_v175_prod_web: candidateProbes.find((p) => p.name === 'a9-v175-prod-web')?.exists || false, note: '探测不存在即未部署；新 Worker 的部署不在本轮范围。' },
    routes: 'unavailable：wrangler 无 Worker routes 只读列表子命令；保留旧基线 5 条路由（verifiedThisRun=false），未在控制台复核当前是否仍存在。',
    customDomains: 'unavailable：wrangler 无账户级 Workers 自定义域只读列表命令；保留旧基线 4 条记录（verifiedThisRun=false）。',
    dns: 'unavailable：wrangler 无 DNS 记录读取命令；旧基线也没有 DNS 记录明细。仅保留 a9.lat 区域 ID（旧基线）与公网 HTTP 探测；未列 DNS 记录数。',
    cronTriggers: 'unavailable：wrangler 无 Cron/triggers 只读列表子命令；本轮未列出任何 Cron 触发器，不代表不存在。清理旧 Worker 前必须在控制台核对并停用 Cron。新环境计划中的 */1 * * * * 尚未部署。',
    durableObjects: 'partial：wrangler 无 DO 命名空间列表命令；仅从 Worker 最新版本绑定发现 a9-login-7b2cb32 的 CHECKS/LoginCheck 命名空间（05039a3c…）；账号级其他 DO 未枚举，DO 备份/删除命令不可用。',
    webhooks: 'unavailable/outside：Telegram Webhook 由 Bot API 管理，本轮未访问、未改动；Cloudflare 账号级 Webhook/通知未枚举。',
    workersBindings: '绑定以各 Worker 最新版本（wrangler versions view resources.bindings）为准；历史版本、已删除版本或外部服务可能仍有引用。service 名称依赖按绑定字面值记录。',
    plainTextBindings: 'plain_text 绑定只保留名称与类型；未记录任何值。secret_text 只保留名称。',
    d1Counts: `第三轮只读聚合检查了全部 ${backupCount} 个 backup-required 旧库（含 7 个重点在途库与其余恢复/会话/告警/测试库；旧 v13 按其实际 schema 口径），另检查 a9-mainnet 表名（仅 _cf_KV、0 业务表）；${cleanFirstD1Count} 个 clean-first 旧测试/演练/暂存库未做聚合计数，不得视为无在途责任。若 schema 不匹配则记录 inaccessible/unknown 并附只读表名探测，不按 0 处理。未导出任何 D1 行。`,
    d1Bookmarks: '旧 A9 D1 的 Time Travel 书签为读取时点只读证据（见各 D1 资源 timeTravel），不可用时逐库记录 error，不代表有备份；备份窗口必须重新逐库获取并记录。新生产库书签见 newProductionVerification.timeTravelBookmark。',
    d1InactiveOrMissingTables: '若计数查询失败或表不存在，记录为 inaccessible/unknown，不按 0 处理。',
    queueBacklog: 'unavailable：wrangler queues info 不返回积压消息数量或正文；未读取队列消息。',
    kvValues: '未读取任何 KV 键/值；KV 备份与内容核对需要单独授权。',
    r2Ownership: 'R2 仅按旧基线确认 A9 相关为 0；quest-assets 与 quest-assets-dev 名称可能与 A9 任务卡素材有关，归入 unknown；未读取对象。',
    probes: '公网探测为本机只读 GET，可能受本机网络/代理影响；仅作当前行为佐证，不替代 Cloudflare 控制台状态。',
    noCloudflareMutation: '本脚本只读：未部署、未删除、未改域/路由/DNS、未注入密钥、未迁移、未导出 D1、未改任何业务开关。',
    comparison: 'comparison 与上一轮 output/cloudflare-inventory-20261218-v2.json 按 cleanupId 精确对比；非 A9 仅计数不列名；探测时间/相对时间文案/evidence 文本/checkedAt 不参与比较。',
  };

  const summary = summarizeInventory(resources, publicProbes, account);
  const generatedAt = now().toISOString();
  const comparison = previousInventory
    ? buildInventoryComparison(previousInventory, { resources, summary, newProductionVerification: prodVerification, generatedAt }, { baselinePath: baselineDisplayPath })
    : null;
  const inventory = {
    schema: 'a9-cloudflare-readonly-inventory/2',
    generatedAt,
    startedAt,
    method: 'Wrangler read-only subcommands (existing OAuth) + public unauthenticated HTTP probes; no Cloudflare mutation, no D1 export, no credential values',
    wranglerVersion: account.wranglerVersion,
    account: { id: account.accountId, maskedId: account.maskedId },
    readOnly: true,
    destructiveActionsExecuted: [],
    classLegend: {
      keep: '必须保留（禁删）',
      'backup-required': '旧业务/状态资源：必须先备份、隔离还原、对账；在线依赖切换稳定并另获删除授权后才可清理',
      'clean-first': '仅候选：无已知当前依赖的旧测试/演练/元数据资源；仍需逐 ID 授权（D1 还须备份回执与复查）',
      'clean-after-switch': '旧线上/旧服务资源：新站部署、只读验收、逐域切换并稳定后，按精确 ID 授权清理',
      unknown: '归属/退役范围/依赖未确认（含无法导出备份的 DO、DLQ、归属不明 R2）：先保留待业主确认',
      forbidden: '非 A9 资源：禁删，不纳入清理，不生成命令',
    },
    summary,
    comparison,
    newProductionVerification: prodVerification,
    keyOldD1Checks: keyChecks,
    publicProbes,
    limitations,
    baselineSource: existsSync(LEGACY_INVENTORY_PATH) ? 'output/cloudflare-inventory-20261218.json（历史只读基线；仅用于 Wrangler 无法枚举的 routes/domains/zone 与旧 Pages 创建时间）' : '内嵌基线常量（旧盘点文件不在本机）',
    resources,
  };
  assertInventoryInvariants(inventory);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(inventory, null, 2) + '\n', { mode: 0o600 });
  return { inventory, outPath };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseCli(argv) {
  const out = { out: DEFAULT_OUT, baseline: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--out requires a path');
      out.out = resolve(REPO_ROOT, value);
      i += 1;
      continue;
    }
    if (arg === '--baseline') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--baseline requires a path');
      out.baseline = resolve(REPO_ROOT, value);
      i += 1;
      continue;
    }
    throw new Error(`UNKNOWN_ARGUMENT: ${arg}`);
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const main = async () => {
    let args;
    try { args = parseCli(process.argv.slice(2)); } catch (error) { console.error(`✘ ${error.message}`); process.exit(2); }
    if (args.help) {
      console.log('用法：node operations/cloudflare-inventory.mjs [--out output/cloudflare-inventory-20261219.json] [--baseline output/cloudflare-inventory-20261218-v2.json]');
      console.log('只读盘点；不执行任何 Cloudflare 写操作，不导出 D1 数据，不记录任何 secret/plain_text 值。');
      console.log('默认与上一轮 v2 快照按 cleanupId 精确对比；D1 仅 SELECT 聚合计数与只读 Time Travel 书签。');
      return;
    }
    const { inventory, outPath } = await runInventory({ outPath: args.out, baselinePath: args.baseline });
    const s = inventory.summary;
    console.log(`✔ Cloudflare 只读盘点完成（未改动任何云端资源）`);
    console.log(`  Wrangler ${inventory.wranglerVersion}；账号 ${inventory.account.maskedId}；用时 ${Math.round((Date.parse(inventory.generatedAt) - Date.parse(inventory.startedAt)) / 1000)}s`);
    console.log(`  输出：${outPath.replace(`${REPO_ROOT}/`, '')}（权限 600；仅元数据）`);
    console.log(`  记录资源 ${s.totalResourcesRecorded} 项：A9 范围 ${s.a9ScopeResources}，范围外 ${s.outOfScopeResources}`);
    console.log(`  分类：${Object.entries(s.byClass).map(([k, v]) => `${k}=${v}`).join('  ')}`);
    console.log(`  A9 范围分类：${Object.entries(s.a9ByClass).map(([k, v]) => `${k}=${v}`).join('  ')}`);
    if (inventory.comparison) {
      const c = inventory.comparison;
      console.log(`  与上一轮 ${c.baselinePath || '(baseline)'} 对比：A9 新增=${c.added.length} 消失=${c.removed.length} 变化=${c.changed.length}；非 A9 仅计数 新增=${c.totals.nonA9.addedCount} 消失=${c.totals.nonA9.removedCount} 变化=${c.totals.nonA9.changedCount}`);
      console.log(`  新生产 D1 对比：数据面字段变化=${c.focus.newProduction.dataPlaneFieldsChanged.length}；书签 ${c.focus.newProduction.timeTravelBookmark.from || 'n/a'} → ${c.focus.newProduction.timeTravelBookmark.to || 'n/a'}`);
      console.log(`  旧 D1 Time Travel 书签：已读取=${c.focus.oldD1Bookmarks.recorded}，不可用=${c.focus.oldD1Bookmarks.unavailable.length}`);
    }
    console.log(`  新生产 D1：${inventory.newProductionVerification.status}；appTableCount=${inventory.newProductionVerification.appTableCount ?? 'n/a'}；uuid=${inventory.newProductionVerification.uuid ?? 'n/a'}`);
    console.log(`  关键旧库计数：${inventory.keyOldD1Checks.map((k) => `${k.name}=${k.status}${k.flags?.length ? `[${k.flags.length}项提示]` : ''}`).join('；')}`);
  };
  main().catch((error) => {
    console.error(`✘ 盘点失败：${String(error?.message || error).slice(0, 500)}`);
    process.exit(1);
  });
}
