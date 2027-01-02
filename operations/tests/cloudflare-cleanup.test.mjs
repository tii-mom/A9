import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CleanupError, CLEANUP_PHASES, PROTECTED_RULES, assertInventoryProtections, buildCleanupPlan,
  evaluateExecutionGate, loadInventory, renderPlanText, runAuthorizedCleanup, runCli,
} from '../cloudflare-cleanup.mjs';
import {
  buildInventoryComparison, isReadOnlyWranglerArgs,
} from '../cloudflare-inventory.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const CLEANUP_PATH = join(ROOT, 'operations/cloudflare-cleanup.mjs');
const ARCHIVE_DIR = join(ROOT, 'release-evidence/cloudflare-20261219');
const ARCHIVE_PATH = process.env.A9_ARCHIVED_INVENTORY;
const ACTUAL_INVENTORY_CANDIDATES = [
  join(ROOT, 'output/cloudflare-inventory-20261219.json'),
  join(ROOT, 'output/cloudflare-inventory-20261218-v2.json'),
];
const ACTUAL_INVENTORY_PATH = ARCHIVE_PATH ?? ACTUAL_INVENTORY_CANDIDATES.find((p) => existsSync(p));
const NOW = new Date('2026-12-18T12:00:00.000Z');
const FUTURE = '2027-01-01T00:00:00.000Z';
const PAST = '2026-12-17T00:00:00.000Z';
const EXPIRED = '2026-12-18T00:00:00.000Z';

const D1_CLEAN = { name: 'a9-fast-t31', id: 'fdb0f0b4-33a1-4d2a-93e6-1b164ca42d03' };
const D1_BACKUP = { name: 'a9-c-lab-ledger', id: '540a3d77-0e4a-400e-9a99-a65f962db99d' };
const D1_PROD = { name: 'a9-v175-prod-ledger', id: '9fecb9bb-06ae-4662-a7c7-d8f15fd019c0' };
const D1_NON_A9 = { name: 'sis', id: '5bd40f33-1f6c-4321-b8bd-00de71ff8d99' };
const WORKER_NAME = 'a9-official-web';
const PAGES_NAME = 'a9-mini-app';
const AMBIGUOUS_NAME = 'a9-readonly-20261212-62e4e24';
const QUEUE_ID = '502497af594d4c009f0a462dc316b359';
const ROUTE_ID = '488d85cd12d54e218ec8bf7255cdaaf9';
const ZONE_ID = '6409724eaee7fffa2bb897fedf7da087';

function mk(type, name, id, cls, extra = {}) {
  const deletable = ['clean-first', 'backup-required', 'clean-after-switch'].includes(cls);
  return {
    type, name, id, uuid: extra.uuid ?? (type === 'd1' ? id : null),
    created: null, modified: null, size: null, sizeBytes: null,
    class: cls, inA9Scope: extra.inA9Scope ?? true,
    cleanupId: `${type}:${id}`,
    cleanupActionable: extra.cleanupActionable ?? deletable,
    requiresBackup: extra.requiresBackup ?? ['d1', 'kv-namespace', 'queue', 'durable-object-namespace'].includes(type),
    evidence: [], notes: extra.notes ?? '',
    ...extra,
  };
}

function makeFixture() {
  const resources = [
    mk('cloudflare-account', 'Cloudflare 账号（邮箱已脱敏）', 'ff431aed46e94b0593b8b1ee48842c7a', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('dns-zone', 'a9.lat', ZONE_ID, 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('public-endpoint', 'https://a9.lat/', 'https://a9.lat/', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('public-endpoint', 'https://www.a9.lat/', 'https://www.a9.lat/', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('public-endpoint', 'https://app.a9.lat/', 'https://app.a9.lat/', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('public-endpoint', 'https://app.a9.lat/a9.json', 'https://app.a9.lat/a9.json', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('public-endpoint', 'https://app.a9.lat/assets/token/a9-token-2048.png', 'https://app.a9.lat/assets/token/a9-token-2048.png', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('public-endpoint', 'https://api.a9.lat/api/health', 'https://api.a9.lat/api/health', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('telegram-bot', '@A9_TonBot', '@A9_TonBot', 'keep', { cleanupActionable: false, requiresBackup: false }),
    mk('d1', D1_PROD.name, D1_PROD.id, 'keep', { cleanupActionable: false, requiresBackup: true, notes: '新生产 D1' }),
    mk('d1', D1_CLEAN.name, D1_CLEAN.id, 'clean-first', { requiresBackup: true, notes: '旧测试候选库' }),
    mk('d1', D1_BACKUP.name, D1_BACKUP.id, 'backup-required', { requiresBackup: true, blockers: ['先确认旧 Worker 绑定已解除'] }),
    mk('d1', D1_NON_A9.name, D1_NON_A9.id, 'forbidden', { inA9Scope: false, cleanupActionable: false, requiresBackup: false }),
    mk('worker', WORKER_NAME, WORKER_NAME, 'clean-after-switch', {
      requiresBackup: false, currentDeploymentId: '354d12c1-b799-45e2-be42-0f8e8839013a',
      currentVersionId: '02d3fe8b-6047-4735-afa0-2f06ce5a2708', notes: '旧线上根域 Worker',
    }),
    mk('pages-project', PAGES_NAME, PAGES_NAME, 'clean-after-switch', {
      requiresBackup: false, domains: ['a9-mini-app.pages.dev', 'app.a9.lat'],
      latestDeploymentId: '354d924d-99f5-440c-b024-31e3fa1b2ef2',
      blockers: ['先验证新站同等提供 https://app.a9.lat/a9.json 与代币图标'],
    }),
    mk('queue', 'a9-c-lab-jobs', QUEUE_ID, 'clean-after-switch', { requiresBackup: true, blockers: ['先处理 producer/consumer 并确认无积压'] }),
    mk('worker', AMBIGUOUS_NAME, AMBIGUOUS_NAME, 'clean-after-switch', { requiresBackup: false }),
    mk('pages-project', AMBIGUOUS_NAME, AMBIGUOUS_NAME, 'clean-first', { requiresBackup: false }),
    mk('r2-bucket', 'quest-assets', 'quest-assets', 'unknown', { inA9Scope: false, cleanupActionable: false, requiresBackup: false }),
    mk('worker-route', 'a9.lat/*', ROUTE_ID, 'clean-after-switch', { cleanupActionable: false, verifiedThisRun: false, requiresBackup: false }),
  ];
  return { schema: 'a9-cloudflare-readonly-inventory/2', generatedAt: '2026-12-18T14:50:00.000Z', resources };
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function validAuth(ids = [`d1:${D1_CLEAN.id}`], overrides = {}) {
  return { allowedResourceIds: ids, approvedBy: '业主（测试夹具）', expiresAt: FUTURE, ...overrides };
}

function validReceipt(id = `d1:${D1_CLEAN.id}`, overrides = {}) {
  return { receipts: { [id]: { sha256: 'a'.repeat(64), backedUpAt: PAST, restoreVerified: true, ...overrides } } };
}

function makeFakeRunner({ inspect, remove, verify } = {}) {
  const calls = [];
  return {
    calls,
    async inspect(target) { calls.push(['inspect', target.cleanupId]); return inspect ? inspect(target) : { exists: true, dependencies: [] }; },
    async remove(target) { calls.push(['remove', target.cleanupId]); return remove ? remove(target) : { ok: true }; },
    async verify(target) { calls.push(['verify', target.cleanupId]); return verify ? verify(target) : { exists: false }; },
  };
}

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'a9-cf-cleanup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeJson(dir, name, value) {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(value, null, 2));
  return path;
}

async function makeFakeWrangler(dir) {
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  const marker = join(dir, 'marker.keep');
  await writeFile(marker, '');
  await chmod(marker, 0o600);
  const script = join(bin, 'wrangler');
  await writeFile(script, `#!/bin/sh\necho "CALLED $*" >> "${marker}"\nexit 0\n`);
  await chmod(script, 0o755);
  return { binDir: bin, marker };
}

function runCleanupCli(args, { cwd = ROOT, env = process.env } = {}) {
  return spawnSync(process.execPath, [CLEANUP_PATH, ...args], { cwd, encoding: 'utf8', env });
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof CleanupError, `expected CleanupError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

async function expectRejected(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof CleanupError, `expected CleanupError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

test('默认 preview 只生成计划：不调用 Wrangler/外部命令；--execute 被拒绝且无副作用', async (t) => {
  const dir = await scratch(t);
  const invPath = await writeJson(dir, 'inventory.json', makeFixture());
  // A fake `wrangler` placed first on PATH: if the CLI ever spawned a command, the marker would be written.
  const fake = await makeFakeWrangler(dir);
  const env = { ...process.env, PATH: `${fake.binDir}:${process.env.PATH}`, A9_WRANGLER_BIN: join(fake.binDir, 'wrangler') };

  const preview = runCleanupCli(['--inventory', invPath], { env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /仅预览/);
  assert.match(preview.stdout, /不调用 Wrangler\/Cloudflare/);
  assert.match(preview.stdout, /clean-first/);
  assert.match(preview.stdout, /backup-required/);
  assert.match(preview.stdout, /clean-after-switch/);
  assert.match(preview.stdout, /wrangler d1 delete a9-fast-t31/);
  assert.match(preview.stdout, /wrangler delete a9-official-web/);
  assert.match(preview.stdout, /wrangler pages project delete a9-mini-app/);
  assert.match(preview.stdout, /wrangler queues delete a9-c-lab-jobs/);
  assert.equal(existsSync(fake.marker), true);
  assert.equal(await readFile(fake.marker, 'utf8'), '', 'preview 不应调用任何外部命令（fake wrangler 标记为空）');

  // Library plan is explicitly preview-only and never contains an execute flag/runner call.
  const plan = buildCleanupPlan({ inventory: makeFixture(), now: NOW });
  assert.equal(plan.mode, 'preview-only');
  assert.equal(plan.executed, false);
  assert.equal(plan.groups.length, CLEANUP_PHASES.length);
  assert.deepEqual(plan.targets.map((x) => x.commandKind), ['wrangler', 'wrangler', 'wrangler', 'wrangler', 'wrangler', 'wrangler', 'wrangler']);
  assert.ok(plan.targets.every((x) => x.class !== 'keep' && x.class !== 'forbidden' && x.class !== 'unknown'));

  // --execute / --apply / --force etc. are refused before reading inventory or calling anything.
  for (const flag of ['--execute', '--apply', '--delete', '--force', '--yes']) {
    const refused = runCleanupCli(['--inventory', invPath, flag], { env });
    assert.equal(refused.status, 2, `expected refusal for ${flag}`);
    assert.match(refused.stderr, /被拒绝/);
    assert.doesNotMatch(refused.stderr, /wrangler d1 delete/);
    assert.doesNotMatch(refused.stdout, /wrangler d1 delete/);
  }
  assert.equal(await readFile(fake.marker, 'utf8'), '', '任何调用都不应触发 wrangler');

  // The cleanup module must not import/contain a real command execution path.
  const source = await readFile(CLEANUP_PATH, 'utf8');
  assert.doesNotMatch(source, /from ['"]node:child_process['"]|require\(['"]child_process['"]\)|\bexecSync\b|\bspawnSync\b|\bspawn\(/);
  assert.doesNotMatch(source, /wrangler['"],\s*\[|\/bin\/sh|exec\(/);
});

test('精确 ID 白名单：只接受完整精确 ID；前缀/通配符/未知/歧义/受保护一律拒绝', () => {
  const fixture = makeFixture();
  const index = loadInventory(fixture);

  // exact canonical ID
  const one = buildCleanupPlan({ inventory: fixture, ids: `d1:${D1_CLEAN.id}` });
  assert.deepEqual(one.targets.map((x) => x.cleanupId), [`d1:${D1_CLEAN.id}`]);
  assert.equal(one.targets[0].command, 'wrangler d1 delete a9-fast-t31');
  assert.equal(one.targets[0].requiresBackup, true);
  assert.ok(one.targets[0].precheckCommands.some((c) => c.includes(D1_CLEAN.id)));

  // unambiguous bare real ID also accepted, normalized to canonical cleanupId
  const bare = buildCleanupPlan({ inventory: fixture, ids: D1_BACKUP.id });
  assert.deepEqual(bare.targets.map((x) => x.cleanupId), [`d1:${D1_BACKUP.id}`]);
  assert.equal(bare.targets[0].class, 'backup-required');

  // exact type-qualified selector for same-named worker vs Pages project
  const workerOnly = buildCleanupPlan({ inventory: fixture, ids: `worker:${AMBIGUOUS_NAME}` });
  assert.deepEqual(workerOnly.targets.map((x) => x.cleanupId), [`worker:${AMBIGUOUS_NAME}`]);
  const pagesOnly = buildCleanupPlan({ inventory: fixture, ids: `pages-project:${AMBIGUOUS_NAME}` });
  assert.deepEqual(pagesOnly.targets.map((x) => x.cleanupId), [`pages-project:${AMBIGUOUS_NAME}`]);

  for (const bad of ['a9-fast-*', 'a9-*', 'd1:fdb0*', 'a9-fast-?', 'a9-[a-z]*', 'prefix:a9-fast-', 'regex:.*']) {
    expectCode(() => buildCleanupPlan({ inventory: fixture, ids: bad }), 'WILDCARD_NOT_ALLOWED');
  }
  for (const prefix of ['a9-fast-', 'a9-', 'd1:', 'd1:fdb0', 'a9-c-lab', 'queue:502497']) {
    expectCode(() => buildCleanupPlan({ inventory: fixture, ids: prefix }), 'PREFIX_NOT_ALLOWED');
  }
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: 'd1:does-not-exist' }), 'UNKNOWN_RESOURCE_ID');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: 'worker:ghost-worker' }), 'UNKNOWN_RESOURCE_ID');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: AMBIGUOUS_NAME }), 'AMBIGUOUS_RESOURCE_ID');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: [`d1:${D1_CLEAN.id}`, `d1:${D1_PROD.id}`].join(',') }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: '' }), 'INVALID_RESOURCE_ID');

  // phase filtering + mismatch
  const cleanFirst = buildCleanupPlan({ inventory: fixture, phase: 'clean-first' });
  assert.deepEqual(new Set(cleanFirst.targets.map((x) => x.class)), new Set(['clean-first']));
  assert.ok(cleanFirst.targets.every((x) => x.class === 'clean-first'));
  assert.ok(!cleanFirst.targets.some((x) => x.cleanupId === `worker:${WORKER_NAME}`));
  expectCode(() => buildCleanupPlan({ inventory: fixture, phase: 'clean-first', ids: `d1:${D1_BACKUP.id}` }), 'PHASE_MISMATCH');
  expectCode(() => buildCleanupPlan({ inventory: fixture, phase: 'unknown' }), 'INVALID_PHASE');

  // protected / non-actionable targets are rejected, never turned into commands
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: `d1:${D1_PROD.id}` }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: D1_PROD.id }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: ZONE_ID }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: `dns-zone:${ZONE_ID}` }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: `d1:${D1_NON_A9.id}` }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: 'r2-bucket:quest-assets' }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: fixture, ids: `worker-route:${ROUTE_ID}` }), 'RESOURCE_NOT_ACTIONABLE');
  assert.ok(index.byRawId.get(D1_PROD.id).length === 1);
});

test('门禁：缺授权、缺备份、授权过期、白名单缺项/通配符均在 runner 任何调用前拒绝', async () => {
  const fixture = makeFixture();
  const target = `d1:${D1_CLEAN.id}`;

  const cases = [
    ['missing authorization', { authorization: undefined, backupReceipt: validReceipt() }, 'AUTHORIZATION_REQUIRED'],
    ['missing authorization file object fields', { authorization: {}, backupReceipt: validReceipt() }, 'AUTHORIZATION_INVALID'],
    ['missing approvedBy', { authorization: validAuth([target], { approvedBy: '   ' }), backupReceipt: validReceipt() }, 'AUTHORIZATION_INVALID'],
    ['missing expiresAt', { authorization: validAuth([target], { expiresAt: undefined }), backupReceipt: validReceipt() }, 'AUTHORIZATION_INVALID'],
    ['expired authorization', { authorization: validAuth([target], { expiresAt: EXPIRED }), backupReceipt: validReceipt() }, 'AUTHORIZATION_EXPIRED'],
    ['allowlist missing target', { authorization: validAuth([`d1:${D1_BACKUP.id}`]), backupReceipt: validReceipt() }, 'RESOURCE_NOT_AUTHORIZED'],
    ['allowlist wildcard', { authorization: validAuth(['d1:fdb0*']), backupReceipt: validReceipt() }, 'AUTHORIZATION_INVALID'],
    ['allowlist prefix', { authorization: validAuth(['d1:fdb0']), backupReceipt: validReceipt() }, 'AUTHORIZATION_INVALID'],
    ['allowlist includes protected', { authorization: validAuth([target, `d1:${D1_PROD.id}`]), backupReceipt: validReceipt() }, 'AUTHORIZATION_INVALID'],
    ['allowlist unknown', { authorization: validAuth([target, 'd1:no-such-id']), backupReceipt: validReceipt() }, 'AUTHORIZATION_INVALID'],
    ['missing backup receipt object', { authorization: validAuth([target]), backupReceipt: undefined }, 'BACKUP_RECEIPT_REQUIRED'],
    ['missing receipt for target', { authorization: validAuth([target]), backupReceipt: { receipts: {} } }, 'BACKUP_RECEIPT_REQUIRED'],
    ['invalid sha256', { authorization: validAuth([target]), backupReceipt: validReceipt(target, { sha256: 'not-a-sha' }) }, 'BACKUP_RECEIPT_INVALID'],
    ['missing backedUpAt', { authorization: validAuth([target]), backupReceipt: validReceipt(target, { backedUpAt: '' }) }, 'BACKUP_RECEIPT_INVALID'],
    ['future backedUpAt', { authorization: validAuth([target]), backupReceipt: validReceipt(target, { backedUpAt: '2026-12-21T00:00:00Z' }) }, 'BACKUP_RECEIPT_INVALID'],
    ['restoreVerified not true', { authorization: validAuth([target]), backupReceipt: validReceipt(target, { restoreVerified: false }) }, 'BACKUP_RECEIPT_INVALID'],
    ['expired backup receipt (optional expiresAt)', { authorization: validAuth([target]), backupReceipt: validReceipt(target, { expiresAt: EXPIRED }) }, 'BACKUP_RECEIPT_EXPIRED'],
  ];
  for (const [label, inputs, code] of cases) {
    const runner = makeFakeRunner();
    // eslint-disable-next-line no-await-in-loop
    await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: target, runner, now: NOW, ...inputs }), code).catch((error) => {
      throw new Error(`${label}: ${error.message}`);
    });
    assert.deepEqual(runner.calls, [], `${label}: runner must not be called`);
  }

  // Sanity: gate does not call runner either; valid inputs pass and produce normalized values.
  const gate = evaluateExecutionGate({ inventory: fixture, ids: target, authorization: validAuth([target]), backupReceipt: validReceipt(), now: NOW });
  assert.deepEqual(gate.plan.targets.map((x) => x.cleanupId), [target]);
  assert.equal(gate.authorization.approvedBy, '业主（测试夹具）');
  assert.equal(gate.authorization.expiresAt, FUTURE);
  assert.equal(gate.backups[target].restoreVerified, true);
  assert.equal(gate.backups[target].sha256, 'a'.repeat(64));
});

test('注入 fake runner：合法精确 ID 白名单通过，且逐项 inspect → remove → verify；任何前置失败即停', async () => {
  const fixture = makeFixture();
  const d1Target = `d1:${D1_CLEAN.id}`;
  const workerTarget = `worker:${WORKER_NAME}`;
  const allowed = [d1Target, workerTarget];
  const authorization = validAuth(allowed);
  const backupReceipt = validReceipt(d1Target); // worker does not require backup receipt

  const runner = makeFakeRunner();
  const result = await runAuthorizedCleanup({ inventory: fixture, ids: allowed.join(','), authorization, backupReceipt, runner, now: NOW });
  assert.equal(result.executed, true);
  assert.equal(result.executedCount, 2);
  assert.deepEqual(result.targets, [d1Target, workerTarget]);
  assert.deepEqual(runner.calls, [
    ['inspect', d1Target], ['remove', d1Target], ['verify', d1Target],
    ['inspect', workerTarget], ['remove', workerTarget], ['verify', workerTarget],
  ]);
  assert.deepEqual(result.results.map((x) => [x.cleanupId, x.removed, x.postcheckExists]), [
    [d1Target, true, false], [workerTarget, true, false],
  ]);

  // Worker-only target does not require a backup receipt (no state), while allowlist is still exact.
  const workerOnly = makeFakeRunner();
  const workerResult = await runAuthorizedCleanup({ inventory: fixture, ids: workerTarget, authorization: validAuth([workerTarget]), backupReceipt: { receipts: {} }, runner: workerOnly, now: NOW });
  assert.equal(workerResult.executedCount, 1);

  // inspect says target is gone → stop, no remove
  const gone = makeFakeRunner({ inspect: () => ({ exists: false, dependencies: [] }) });
  await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: d1Target, authorization, backupReceipt, runner: gone, now: NOW }), 'PREFLIGHT_NOT_FOUND');
  assert.deepEqual(gone.calls, [['inspect', d1Target]]);

  // inspect finds dependencies → stop, no remove
  const dependent = makeFakeRunner({ inspect: () => ({ exists: true, dependencies: ['worker:a9-c-lab-api'] }) });
  await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: d1Target, authorization, backupReceipt, runner: dependent, now: NOW }), 'PREFLIGHT_DEPENDENCIES_PRESENT');
  assert.deepEqual(dependent.calls, [['inspect', d1Target]]);

  // dependenciesClear false also blocks
  const dependent2 = makeFakeRunner({ inspect: () => ({ exists: true, dependenciesClear: false }) });
  await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: d1Target, authorization, backupReceipt, runner: dependent2, now: NOW }), 'PREFLIGHT_DEPENDENCIES_PRESENT');
  assert.deepEqual(dependent2.calls, [['inspect', d1Target]]);

  // postcheck still exists → POSTCHECK_FAILED after remove, no further targets removed
  const stubborn = makeFakeRunner({ verify: () => ({ exists: true }) });
  await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: allowed.join(','), authorization, backupReceipt, runner: stubborn, now: NOW }), 'POSTCHECK_FAILED');
  assert.deepEqual(stubborn.calls, [['inspect', d1Target], ['remove', d1Target], ['verify', d1Target]]);

  // remove returns failure → stop, no verify
  const failedRemove = makeFakeRunner({ remove: () => ({ ok: false }) });
  await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: d1Target, authorization, backupReceipt, runner: failedRemove, now: NOW }), 'REMOVE_FAILED');
  assert.deepEqual(failedRemove.calls, [['inspect', d1Target], ['remove', d1Target]]);

  // missing runner / incomplete runner is rejected before gate
  await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: d1Target, authorization, backupReceipt, runner: null, now: NOW }), 'RUNNER_REQUIRED');

  // A second target being unauthorized makes the WHOLE run reject before touching the first target.
  const partialRunner = makeFakeRunner();
  await expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: allowed.join(','), authorization: validAuth([d1Target]), backupReceipt, runner: partialRunner, now: NOW }), 'RESOURCE_NOT_AUTHORIZED');
  assert.deepEqual(partialRunner.calls, []);
});

test('inventory 分类保护：新生产 D1、a9.lat 区域、受保护端点与非 A9 资源不可被标为可删除', async (t) => {
  const fixture = makeFixture();
  assert.equal(assertInventoryProtections(clone(fixture)), true);

  const mutations = [
    ['new prod D1 recolored', (inv) => { const r = inv.resources.find((x) => x.type === 'd1' && x.name === D1_PROD.name); r.class = 'clean-first'; r.cleanupActionable = true; }],
    ['new prod D1 made actionable only', (inv) => { inv.resources.find((x) => x.type === 'd1' && x.name === D1_PROD.name).cleanupActionable = true; }],
    ['a9.lat zone recolored', (inv) => { inv.resources.find((x) => x.type === 'dns-zone').class = 'clean-after-switch'; }],
    ['a9.json endpoint recolored', (inv) => { inv.resources.find((x) => x.name === 'https://app.a9.lat/a9.json').class = 'clean-after-switch'; }],
    ['token icon endpoint recolored', (inv) => { inv.resources.find((x) => x.name === 'https://app.a9.lat/assets/token/a9-token-2048.png').class = 'clean-first'; }],
    ['non-A9 D1 recolored clean-first', (inv) => { const r = inv.resources.find((x) => x.type === 'd1' && x.name === D1_NON_A9.name); r.class = 'clean-first'; r.cleanupActionable = true; }],
    ['non-A9 D1 made actionable', (inv) => { inv.resources.find((x) => x.type === 'd1' && x.name === D1_NON_A9.name).cleanupActionable = true; }],
    ['unknown R2 made actionable', (inv) => { inv.resources.find((x) => x.cleanupId === 'r2-bucket:quest-assets').cleanupActionable = true; }],
    ['unknown class recolored clean-after-switch', (inv) => { const r = inv.resources.find((x) => x.cleanupId === 'r2-bucket:quest-assets'); r.class = 'clean-after-switch'; }],
    ['@A9_TonBot recolored', (inv) => { inv.resources.find((x) => x.type === 'telegram-bot').class = 'clean-first'; }],
  ];
  for (const [label, mutate] of mutations) {
    const bad = clone(fixture);
    mutate(bad);
    expectCode(() => assertInventoryProtections(bad), 'INVENTORY_PROTECTION_VIOLATION');
    expectCode(() => buildCleanupPlan({ inventory: bad }), 'INVENTORY_PROTECTION_VIOLATION');
  }

  // Rendered plan never names forbidden non-A9 resources; it only counts them; protected resources are not listed as targets.
  const plan = buildCleanupPlan({ inventory: fixture, now: NOW });
  const text = renderPlanText(plan, { inventoryPath: 'fixture.json' });
  assert.match(text, /forbidden（非 A9\/禁删，仅计数/);
  assert.ok(!/\bsis\b/.test(text), 'non-A9 resource name must not be printed in the plan');
  assert.ok(!plan.targets.some((x) => x.name === D1_PROD.name || x.name === 'a9.lat' || x.name === 'sis' || x.name === 'quest-assets'));
  assert.equal(plan.summary.forbiddenCount, 1);
  assert.equal(plan.summary.keepCount, 10);
  assert.equal(plan.deferred.length, 1);
  assert.match(plan.deferred[0].reason, /旧基线/);
  assert.ok(plan.unknownItems.some((x) => x.cleanupId === 'r2-bucket:quest-assets'));

  // CLI rejects protected/forbidden ids with non-zero exit and no command text.
  const dir = await scratch(t);
  const invPath = await writeJson(dir, 'inventory.json', fixture);
  for (const id of [`d1:${D1_PROD.id}`, D1_NON_A9.id, 'r2-bucket:quest-assets', `worker-route:${ROUTE_ID}`, 'a9-fast-*', 'a9-fast-', 'd1:no-such']) {
    const res = runCleanupCli(['--inventory', invPath, '--ids', id]);
    assert.equal(res.status, 3, `${id} should exit 3, got ${res.status}: ${res.stderr}`);
    assert.doesNotMatch(res.stdout, /wrangler d1 delete|wrangler delete|wrangler pages project delete/);
  }
});

test('CLI --check-gate 只校验不执行：合法授权/回执通过；缺/过期拒绝；--ids 精确筛选', async (t) => {
  const dir = await scratch(t);
  const invPath = await writeJson(dir, 'inventory.json', makeFixture());
  const target = `d1:${D1_CLEAN.id}`;
  // This subprocess uses the wall clock. The unit tests above use their own fixed clock.
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const authPath = await writeJson(dir, 'auth.json', validAuth([target], { expiresAt }));
  const receiptPath = await writeJson(dir, 'receipt.json', validReceipt(target));
  const fake = await makeFakeWrangler(dir);
  const env = { ...process.env, PATH: `${fake.binDir}:${process.env.PATH}`, A9_WRANGLER_BIN: join(fake.binDir, 'wrangler') };

  const ok = runCleanupCli(['--inventory', invPath, '--ids', target, '--check-gate', '--authorization-file', authPath, '--backup-receipt', receiptPath], { env });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /门禁检查通过（仅检查，不执行任何命令）/);
  assert.match(ok.stdout, /目标 1 项/);
  assert.equal(await readFile(fake.marker, 'utf8'), '');

  const noBackup = runCleanupCli(['--inventory', invPath, '--ids', target, '--check-gate', '--authorization-file', authPath], { env });
  assert.equal(noBackup.status, 2);
  assert.match(noBackup.stderr, /AUTHORIZATION_REQUIRED|必须同时提供/);

  const expiredAuthPath = await writeJson(dir, 'auth-expired.json', validAuth([target], { expiresAt: EXPIRED }));
  const expired = runCleanupCli(['--inventory', invPath, '--ids', target, '--check-gate', '--authorization-file', expiredAuthPath, '--backup-receipt', receiptPath], { env });
  assert.equal(expired.status, 3);
  assert.match(expired.stderr, /AUTHORIZATION_EXPIRED/);
  assert.doesNotMatch(expired.stdout, /wrangler d1 delete/);

  const emptyReceiptPath = await writeJson(dir, 'receipt-empty.json', { receipts: {} });
  const noReceipt = runCleanupCli(['--inventory', invPath, '--ids', target, '--check-gate', '--authorization-file', authPath, '--backup-receipt', emptyReceiptPath], { env });
  assert.equal(noReceipt.status, 3);
  assert.match(noReceipt.stderr, /BACKUP_RECEIPT_REQUIRED/);

  const prefixTarget = runCleanupCli(['--inventory', invPath, '--ids', 'a9-fast-', '--check-gate', '--authorization-file', authPath, '--backup-receipt', receiptPath], { env });
  assert.equal(prefixTarget.status, 3);
  assert.match(prefixTarget.stderr, /PREFIX_NOT_ALLOWED/);

  // --check-gate/phases without --execute never call a runner; runner stays injected-test-only.
  const result = await runCli(['--inventory', invPath, '--ids', target, '--json'], { stdout: { write() {} }, stderr: { write() {} } });
  assert.equal(result, 0);
  assert.equal(await readFile(fake.marker, 'utf8'), '');
});

test('脱敏盘点缺少非 A9 原始记录，保护校验和清理计划都必须拒绝', async () => {
  const inventory = JSON.parse(await readFile(join(ARCHIVE_DIR, 'inventory-a9-redacted.json'), 'utf8'));
  assert.ok(inventory.resources.length < inventory.comparison.totals.current);
  assert.ok(inventory.resources.every((r) => r.inA9Scope === true));
  expectCode(() => assertInventoryProtections(inventory), 'INVENTORY_PROTECTION_VIOLATION');
  expectCode(() => buildCleanupPlan({ inventory }), 'INVENTORY_PROTECTION_VIOLATION');
});

test('真实盘点文件（已生成或指定完整归档）：保护项与生成计划一致，非 A9 不进入清理目标', {
  skip: ACTUAL_INVENTORY_PATH === undefined && '缺少完整快照，请通过 A9_ARCHIVED_INVENTORY 指定原始归档',
}, async () => {
  // An explicit archive must be the reviewed full snapshot. Never fall back
  // on a missing path or parse unverified bytes as inventory evidence.
  const raw = await readFile(ACTUAL_INVENTORY_PATH);
  if (ARCHIVE_PATH !== undefined) {
    const { hashes } = JSON.parse(await readFile(join(ARCHIVE_DIR, 'inventory-summary.json'), 'utf8'));
    assert.ok(createHash('sha256').update(raw).digest('hex') === hashes.rawInventorySha256, 'ARCHIVED_INVENTORY_SHA256_MISMATCH');
  }
  const actual = JSON.parse(raw.toString('utf8'));
  if (ARCHIVE_PATH !== undefined) assert.ok(actual.comparison, '完整归档缺少第三轮对比');
  assert.equal(assertInventoryProtections(actual), true);
  const index = loadInventory(actual);
  const prod = actual.resources.find((r) => r.type === 'd1' && r.name === 'a9-v175-prod-ledger');
  assert.ok(prod, 'new prod D1 must exist');
  assert.equal(prod.class, 'keep');
  assert.equal(prod.cleanupActionable, false);
  assert.equal(prod.id, '9fecb9bb-06ae-4662-a7c7-d8f15fd019c0');
  const zone = actual.resources.find((r) => r.type === 'dns-zone' && r.name === 'a9.lat');
  assert.equal(zone.class, 'keep');
  const nonA9 = actual.resources.filter((r) => r.inA9Scope === false);
  assert.ok(nonA9.length > 0);
  assert.ok(nonA9.every((r) => r.class === 'forbidden' || r.class === 'unknown'));
  assert.ok(nonA9.every((r) => r.cleanupActionable !== true));

  const plan = buildCleanupPlan({ inventory: actual });
  const ids = new Set(plan.targets.map((t) => t.cleanupId));
  assert.ok(plan.targets.length > 0);
  assert.ok(!ids.has(prod.cleanupId));
  assert.ok(!ids.has(zone.cleanupId));
  assert.ok(!plan.targets.some((t) => nonA9.some((n) => n.cleanupId === t.cleanupId)));
  for (const p of plan.targets) {
    const r = index.byCleanupId.get(p.cleanupId);
    assert.ok(['clean-first', 'backup-required', 'clean-after-switch'].includes(r.class));
    assert.equal(r.inA9Scope, true);
  }
  expectCode(() => buildCleanupPlan({ inventory: actual, ids: prod.id }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: actual, ids: `dns-zone:${zone.id}` }), 'RESOURCE_NOT_DELETABLE');
  expectCode(() => buildCleanupPlan({ inventory: actual, ids: 'r2-bucket:quest-assets' }), 'RESOURCE_NOT_DELETABLE');

  // actual new prod D1 read-only verification must be present and consistent
  assert.equal(actual.newProductionVerification.status, 'ok');
  assert.equal(actual.newProductionVerification.uuid, prod.id);
  assert.equal(actual.newProductionVerification.appTableCount, 78);
  assert.equal(actual.newProductionVerification.seedCounts.promo_budget_ledger, 6);
  assert.equal(actual.newProductionVerification.seedCounts.quest_card_batch_caps, 6);
  assert.equal(actual.newProductionVerification.seedCounts.quest_card_promo_quotas, 18);
  assert.equal(actual.newProductionVerification.seedCounts.quest_card_transparency_state, 1);

  // protected rule names must all exist in the real inventory (e.g. a9.json & icon are pure keep)
  for (const rule of PROTECTED_RULES) {
    const r = actual.resources.find((x) => x.type === rule.type && x.name === rule.name);
    assert.ok(r, `missing protected rule resource ${rule.type}:${rule.name}`);
    assert.equal(r.class, 'keep');
  }

  // 第三轮快照（若已生成）：对比、全量 backup-required 计数、在途标记与书签只读证据必须齐全。
  if (actual.comparison) {
    assert.equal(actual.comparison.schema, 'a9-cloudflare-inventory-diff/1');
    assert.equal(actual.comparison.totals.current, actual.resources.length);
    assert.ok(Array.isArray(actual.comparison.added));
    assert.ok(Array.isArray(actual.comparison.removed));
    assert.ok(Array.isArray(actual.comparison.changed));
    assert.ok(actual.comparison.added.every((r) => r.inA9Scope === true && r.cleanupId && r.type));
    assert.equal(actual.comparison.focus.newProduction.timeTravelBookmark.to, actual.newProductionVerification.timeTravelBookmark);
    assert.deepEqual(actual.comparison.focus.newProduction.dataPlaneFieldsChanged, []);

    const backupD1 = actual.resources.filter((r) => r.type === 'd1' && r.class === 'backup-required');
    assert.equal(backupD1.length, 23);
    assert.ok(backupD1.every((r) => r.counts && r.counts.status !== 'not-checked'), '23 个 backup-required 旧库均应完成只读计数或明确记录不可用原因');
    assert.ok(backupD1.every((r) => r.timeTravel && typeof r.timeTravel === 'object'), '旧库应附只读书签或不可用原因');

    const flagged = backupD1.filter((r) => r.inFlightFlags.length > 0);
    assert.ok(flagged.length >= 4, '应保留 bronze/v17-candidate/v13/c-lab-ledger 的在途提示');
    const flagNames = new Set(flagged.map((r) => r.name));
    for (const n of ['a9-bronze-testnet-main', 'a9mini-v17-candidate', 'a9-testnet-v13', 'a9-c-lab-ledger']) {
      assert.ok(flagNames.has(n), `${n} 应有在途/未结 flags`);
    }
    const plan = buildCleanupPlan({ inventory: actual });
    assert.ok(plan.summary.targetsWithInFlightFlags >= 4);
    const bronze = plan.targets.find((t) => t.cleanupId === 'd1:1d84e595-f13d-4fef-9e66-67981566cea2');
    assert.ok(bronze, 'bronze D1 应仍在 backup-required 计划中');
    assert.ok(bronze.inFlightFlags.some((f) => f.includes('PENDING_PAYMENT')));
    assert.ok(bronze.blockers.some((b) => b.includes('PENDING_PAYMENT')));
    assert.match(renderPlanText(plan, { inventoryPath: 'actual.json' }), /在途\/未结（删除前必须人工核清）|在途\/未结责任未清/);

    // 即使授权与回执表面齐全，存在未结责任的库也必须在任何执行动作前被门禁拒绝。
    const targetId = 'd1:1d84e595-f13d-4fef-9e66-67981566cea2';
    const auth = { allowedResourceIds: [targetId], approvedBy: '测试夹具（非真实授权）', expiresAt: '2027-01-01T00:00:00Z' };
    const receipt = { receipts: { [targetId]: { sha256: 'a'.repeat(64), backedUpAt: '2026-12-18T00:00:00.000Z', restoreVerified: true } } };
    expectCode(() => evaluateExecutionGate({ inventory: actual, ids: targetId, authorization: auth, backupReceipt: receipt, now: new Date('2026-12-19T00:00:00.000Z') }), 'IN_FLIGHT_UNRESOLVED');
  }
});

test('第三轮只读白名单：Wrangler 仅允许既有只读子命令；导出/删除/部署/secret 写入/SQL 写语句一律拒绝', () => {
  const allowed = [
    ['--version'], ['whoami'], ['d1', 'list', '--json'], ['d1', 'info', 'a9-fast-t31', '--json'],
    ['d1', 'time-travel', 'info', 'a9-fast-t31', '--json'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table'"],
    ['deployments', 'status', '--name', 'a9-official-web', '--json'],
    ['deployments', 'list', '--name', 'a9-official-web', '--json'],
    ['versions', 'view', '02d3fe8b-6047-4735-afa0-2f06ce5a2708', '--name', 'a9-official-web', '--json'],
    ['secret', 'list', '--name', 'a9-official-web', '--format', 'json'],
    ['pages', 'project', 'list', '--json'], ['pages', 'deployment', 'list', '--project-name', 'a9-mini-app', '--json'],
    ['queues', 'list'], ['queues', 'info', 'a9-c-lab-jobs'], ['kv', 'namespace', 'list'], ['r2', 'bucket', 'list'],
  ];
  for (const args of allowed) assert.equal(isReadOnlyWranglerArgs(args), true, `应允许只读命令：${args.join(' ')}`);

  const rejected = [
    ['deploy'], ['delete', 'a9-official-web'], ['d1', 'delete', 'a9-fast-t31'],
    ['d1', 'export', 'a9-fast-t31', '--remote', '--output', '/tmp/x.sql'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', 'DELETE FROM presale_orders'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', 'UPDATE presale_orders SET status=1'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', 'INSERT INTO x VALUES (1)'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', 'PRAGMA writable_schema=ON'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', 'SELECT 1; DELETE FROM presale_orders'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', 'WITH x AS (SELECT 1) DELETE FROM presale_orders'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json', '--command', 'SELECT 1 -- harmless comment\n; DELETE FROM presale_orders'],
    ['d1', 'execute', 'a9-fast-t31', '--remote', '--json'], // missing --command
    ['d1', 'migrate', 'a9-fast-t31', '--remote'], ['d1', 'backup', 'a9-fast-t31'],
    ['secret', 'put', 'A9_BOT_TOKEN', '--name', 'x'], ['pages', 'deploy', 'dist'], ['pages', 'project', 'delete', 'a9-mini-app'],
    ['queues', 'create', 'x'], ['queues', 'delete', 'a9-c-lab-jobs'], ['kv', 'key', 'put', '--namespace-id', 'x', 'k', '--value', 'v'],
    ['kv', 'namespace', 'delete', '--namespace-id', 'x'], ['r2', 'bucket', 'delete', 'x'], ['r2', 'object', 'put', 'x/k', '--file', 'f'],
    ['tail', 'a9-official-web', '--format', 'pretty'], ['rollback', 'x'], ['triggers', 'deploy', 'x'],
    ['d1', 'list', '--json', 'extra'], ['whoami; rm -rf /'],
  ];
  for (const args of rejected) assert.equal(isReadOnlyWranglerArgs(args), false, `应拒绝非只读命令：${args.join(' ')}`);
});

test('第三轮快照对比：按 cleanupId 精确记录新增/消失/变化；非 A9 仅计数不列名', () => {
  const prev = {
    generatedAt: '2026-12-18T15:07:47.727Z',
    newProductionVerification: { status: 'ok', uuid: D1_PROD.id, appTableCount: 78, timeTravelBookmark: 'old-bookmark' },
    summary: { totalResourcesRecorded: 5, a9ScopeResources: 4, outOfScopeResources: 1, byClass: { keep: 2, 'clean-first': 1, 'clean-after-switch': 1, forbidden: 1 }, a9ByClass: { keep: 2, 'clean-first': 1, 'clean-after-switch': 1 } },
    resources: [
      mk('d1', D1_PROD.name, D1_PROD.id, 'keep', { cleanupActionable: false, requiresBackup: true }),
      mk('d1', D1_CLEAN.name, D1_CLEAN.id, 'clean-first', { size: 1000, counts: { status: 'not-checked', checkedAt: 't1' } }),
      mk('worker', WORKER_NAME, WORKER_NAME, 'clean-after-switch', { currentDeploymentId: 'd-old' }),
      mk('dns-zone', 'a9.lat', ZONE_ID, 'keep', { cleanupActionable: false, requiresBackup: false }),
      mk('d1', 'non-a9-secret-name', '11111111-1111-4111-8111-111111111111', 'forbidden', { inA9Scope: false, cleanupActionable: false, requiresBackup: false }),
    ],
  };
  const curr = {
    generatedAt: '2026-12-19T01:05:58.000Z',
    newProductionVerification: { status: 'ok', uuid: D1_PROD.id, appTableCount: 78, timeTravelBookmark: 'new-bookmark' },
    summary: { totalResourcesRecorded: 7, a9ScopeResources: 5, outOfScopeResources: 2, byClass: { keep: 2, 'clean-first': 2, 'clean-after-switch': 1, forbidden: 2 }, a9ByClass: { keep: 2, 'clean-first': 2, 'clean-after-switch': 1 } },
    resources: [
      mk('d1', D1_PROD.name, D1_PROD.id, 'keep', { cleanupActionable: false, requiresBackup: true }),
      // 大小/计数变化（checkedAt 变化不应单独算变化）
      mk('d1', D1_CLEAN.name, D1_CLEAN.id, 'clean-first', { size: 2000, counts: { status: 'ok', metrics: { orders_total: 1 }, checkedAt: 't2' } }),
      mk('worker', WORKER_NAME, WORKER_NAME, 'clean-after-switch', { currentDeploymentId: 'd-new' }),
      mk('dns-zone', 'a9.lat', ZONE_ID, 'keep', { cleanupActionable: false, requiresBackup: false }),
      // 新增 A9 资源 + 新增/变化非 A9（仅计数）
      mk('d1', 'a9-new-test-db', '22222222-2222-4222-8222-222222222222', 'clean-first', { size: 10 }),
      mk('d1', 'non-a9-new-name', '33333333-3333-4333-8333-333333333333', 'forbidden', { inA9Scope: false, cleanupActionable: false, requiresBackup: false }),
      mk('d1', 'non-a9-secret-name', '11111111-1111-4111-8111-111111111111', 'forbidden', { inA9Scope: false, cleanupActionable: false, requiresBackup: false, size: 999 }),
    ],
  };
  const diff = buildInventoryComparison(prev, curr, { baselinePath: 'output/cloudflare-inventory-20261218-v2.json' });
  assert.equal(diff.schema, 'a9-cloudflare-inventory-diff/1');
  assert.equal(diff.totals.added, 1);
  assert.equal(diff.totals.removed, 0);
  assert.equal(diff.totals.changed, 2);
  assert.deepEqual(diff.added.map((r) => r.cleanupId), ['d1:22222222-2222-4222-8222-222222222222']);
  assert.deepEqual(diff.totals.nonA9, { addedCount: 1, removedCount: 0, changedCount: 1 });
  assert.deepEqual(diff.focus.newProduction.timeTravelBookmark, { from: 'old-bookmark', to: 'new-bookmark', changed: true });
  assert.deepEqual(diff.focus.newProduction.dataPlaneFieldsChanged, []);
  assert.deepEqual(diff.summaryDelta.byClass, { 'clean-first': 1, forbidden: 1 });
  assert.deepEqual(diff.summaryDelta.a9ByClass, { 'clean-first': 1 });
  const d1Change = diff.changed.find((c) => c.cleanupId === `d1:${D1_CLEAN.id}`);
  assert.ok(d1Change.changes.some((c) => c.field === 'size' && c.from === 1000 && c.to === 2000));
  assert.ok(d1Change.changes.some((c) => c.field === 'counts'));
  assert.ok(diff.changed.find((c) => c.cleanupId === `worker:${WORKER_NAME}`).changes.some((c) => c.field === 'currentDeploymentId'));
  // 非 A9 的名称/ID 不得出现在对比结果中。
  const serialized = JSON.stringify(diff);
  assert.ok(!serialized.includes('non-a9-secret-name'));
  assert.ok(!serialized.includes('non-a9-new-name'));
  assert.ok(!serialized.includes('11111111-1111-4111-8111-111111111111'));
  assert.ok(!serialized.includes('33333333-3333-4333-8333-333333333333'));
});

test('第三轮清理门禁：在途/未结或计数不可用（in-flight flags）的 D1 在任何执行前被拒绝，其他候选不受影响', () => {
  const fixture = makeFixture();
  const flagged = mk('d1', 'a9-flagged-inflight', '44444444-4444-4444-8444-444444444444', 'backup-required', {
    inFlightFlags: ['在途/未终态订单：PENDING_PAYMENT=1'],
    blockers: ['在途/未结责任未清，删除前须人工核对并留档：在途/未终态订单：PENDING_PAYMENT=1'],
  });
  fixture.resources.push(flagged);
  const id = `d1:${flagged.id}`;
  const auth = validAuth([id]);
  const receipt = validReceipt(id);
  const plan = buildCleanupPlan({ inventory: fixture, ids: id, now: NOW });
  assert.deepEqual(plan.targets[0].inFlightFlags, ['在途/未终态订单：PENDING_PAYMENT=1']);
  assert.equal(plan.summary.targetsWithInFlightFlags, 1);
  expectCode(() => evaluateExecutionGate({ inventory: fixture, ids: id, authorization: auth, backupReceipt: receipt, now: NOW }), 'IN_FLIGHT_UNRESOLVED');
  const runner = makeFakeRunner();
  // runAuthorizedCleanup 的 gate 在任何 runner 调用前拒绝。
  return expectRejected(runAuthorizedCleanup({ inventory: fixture, ids: id, authorization: auth, backupReceipt: receipt, runner, now: NOW }), 'IN_FLIGHT_UNRESOLVED').then(() => {
    assert.deepEqual(runner.calls, []);
    // 无 flags 的其他精确目标在同一门禁下仍可校验（证明不是全量禁用门禁）。
    const cleanId = `d1:${D1_CLEAN.id}`;
    const ok = evaluateExecutionGate({ inventory: fixture, ids: cleanId, authorization: validAuth([cleanId]), backupReceipt: validReceipt(cleanId), now: NOW });
    assert.equal(ok.plan.targets.length, 1);
    assert.deepEqual(ok.plan.targets[0].inFlightFlags, []);
  });
});
