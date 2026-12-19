#!/usr/bin/env node
// A9 v17.5 — Cloudflare 清理“仅预览”工具（preview-only; never calls Wrangler/Cloudflare and never deletes).
//
// 设计取舍（与 docs/78 一致）：
// - 本 CLI 只读取本地盘点 JSON 与本地授权/备份回执文件，打印分阶段人工复核计划；不 import child_process，
//   没有任何可执行删除的 CLI 路径。传入 --execute / --apply / --delete / --force 等会立即非零退出。
// - 实际删除永远由业主/操作人按精确 ID 人工执行（见 docs/78 的删除前检查、执行与删除后复查）。
// - 为验证授权/备份门禁与精确 ID 白名单，模块导出纯函数 buildCleanupPlan / evaluateExecutionGate /
//   runAuthorizedCleanup；其中 runAuthorizedCleanup 只通过测试注入的 fake runner 行动，模块自身没有真实执行器，
//   CLI 不会调用它。这样测试可以证明“缺授权/缺备份/过期/未知/前缀/通配符全部在产生任何副作用前被拒绝”，
//   以及“合法精确 ID 白名单才会被交给 runner 且逐项 inspect → remove → verify”。
//
// 用法：
//   node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json
//   node operations/cloudflare-cleanup.mjs --inventory <file> --phase clean-first
//   node operations/cloudflare-cleanup.mjs --inventory <file> --ids d1:<uuid>,worker:<name>
//   node operations/cloudflare-cleanup.mjs --inventory <file> --ids d1:<uuid> --check-gate \
//        --authorization-file <auth.json> --backup-receipt <receipt.json>
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LATEST_INVENTORY = resolve(REPO_ROOT, 'output/cloudflare-inventory-20261219.json');
const PREVIOUS_INVENTORY = resolve(REPO_ROOT, 'output/cloudflare-inventory-20261218-v2.json');
const DEFAULT_INVENTORY = existsSync(LATEST_INVENTORY) ? LATEST_INVENTORY : PREVIOUS_INVENTORY;

export const CLEANUP_PHASES = ['clean-first', 'backup-required', 'clean-after-switch'];
export const ALL_CLASSES = ['keep', 'backup-required', 'clean-first', 'clean-after-switch', 'unknown', 'forbidden'];
export const STATE_TYPES = new Set(['d1', 'kv-namespace', 'queue', 'durable-object-namespace']);
export const PHASE_INTRO = {
  'clean-first': '旧测试/演练/暂存/空壳资源，无已知当前依赖：仅作为可先清理候选；仍须逐 ID 授权；D1 还须备份回执与删除前复查。',
  'backup-required': '旧 A9 业务/状态库：先备份 → 隔离还原 → 增量/账目对账；旧线上依赖切换稳定并另获精确 ID 删除授权后才可删。',
  'clean-after-switch': '旧线上/旧服务/旧测试网资源：新站部署、只读验收、逐域切换并稳定观察后，按精确 ID 授权清理。',
};

export class CleanupError extends Error {
  constructor(code, message, details = undefined) {
    super(`${code}: ${message}`);
    this.name = 'CleanupError';
    this.code = code;
    this.details = details;
  }
}

// 与 cloudflare-inventory.mjs 的 assertInventoryInvariants 独立实现（纵深防御；不依赖盘点脚本）。
export const PROTECTED_RULES = [
  { type: 'd1', name: 'a9-v175-prod-ledger', cls: 'keep' },
  { type: 'dns-zone', name: 'a9.lat', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://a9.lat/', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://www.a9.lat/', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://app.a9.lat/', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://app.a9.lat/a9.json', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://app.a9.lat/assets/token/a9-token-2048.png', cls: 'keep' },
  { type: 'public-endpoint', name: 'https://api.a9.lat/api/health', cls: 'keep' },
  { type: 'telegram-bot', name: '@A9_TonBot', cls: 'keep' },
  { type: 'cloudflare-account', name: 'Cloudflare 账号（邮箱已脱敏）', cls: 'keep' },
];
const DELETABLE = new Set(CLEANUP_PHASES);

export function assertInventoryProtections(inventory) {
  if (!inventory || typeof inventory !== 'object' || !Array.isArray(inventory.resources)) {
    throw new CleanupError('INVENTORY_INVALID', '盘点 JSON 缺少 resources 数组');
  }
  const problems = [];
  const seenCleanupIds = new Set();
  for (const r of inventory.resources) {
    if (!r || typeof r !== 'object') { problems.push('存在非对象资源'); continue; }
    if (!ALL_CLASSES.includes(r.class)) problems.push(`${r.cleanupId || r.name || '?'}: 非法 class=${r.class}`);
    const cid = r.cleanupId || `${r.type}:${r.id ?? r.name}`;
    if (seenCleanupIds.has(cid)) problems.push(`重复 cleanupId=${cid}`);
    seenCleanupIds.add(cid);
    if (r.inA9Scope === false) {
      if (r.class !== 'forbidden' && r.class !== 'unknown') problems.push(`${cid}: 非 A9 资源被标为 ${r.class}（只允许 forbidden/unknown）`);
      if (r.cleanupActionable === true) problems.push(`${cid}: 非 A9 资源被标为可执行清理`);
    }
    if (!DELETABLE.has(r.class) && r.cleanupActionable === true) problems.push(`${cid}: ${r.class} 资源被标为可执行清理`);
  }
  for (const rule of PROTECTED_RULES) {
    const found = inventory.resources.find((r) => r && r.type === rule.type && r.name === rule.name);
    if (!found) problems.push(`缺少受保护资源：${rule.type}:${rule.name}`);
    else {
      if (found.class !== rule.cls) problems.push(`受保护资源被改类：${rule.type}:${rule.name} => ${found.class}（必须 ${rule.cls}）`);
      if (found.cleanupActionable === true) problems.push(`受保护资源被标为 cleanupActionable=true：${rule.type}:${rule.name}`);
      if (rule.type === 'd1' && found.inA9Scope !== true) problems.push('新生产 D1 必须 inA9Scope=true');
    }
  }
  if (!inventory.resources.some((r) => r && r.inA9Scope === false && r.class === 'forbidden')) {
    problems.push('缺少非 A9 forbidden 资源，无法证明禁删边界');
  }
  if (problems.length) throw new CleanupError('INVENTORY_PROTECTION_VIOLATION', problems.join('; '), { problems });
  return true;
}

export function loadInventory(input) {
  let inventory = input;
  if (typeof input === 'string') {
    try { inventory = JSON.parse(input); } catch (error) { throw new CleanupError('INVENTORY_UNPARSEABLE', `盘点内容不是合法 JSON：${String(error?.message || error).slice(0, 120)}`); }
  }
  assertInventoryProtections(inventory);
  const byCleanupId = new Map();
  const byRawId = new Map();
  for (const r of inventory.resources) {
    const cid = r.cleanupId || `${r.type}:${r.id ?? r.name}`;
    if (byCleanupId.has(cid)) throw new CleanupError('INVENTORY_DUPLICATE_ID', cid);
    byCleanupId.set(cid, r);
    if (r.id !== undefined && r.id !== null) {
      const list = byRawId.get(String(r.id)) || [];
      list.push(r);
      byRawId.set(String(r.id), list);
    }
  }
  return { inventory, byCleanupId, byRawId };
}

export async function readInventoryFile(path) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) { throw new CleanupError('INVENTORY_UNREADABLE', `无法读取盘点文件 ${path}：${String(error?.message || error).slice(0, 120)}`); }
  return loadInventory(text);
}

function looksLikePattern(token) {
  return /[*?\[\]{}()|^$\\]/.test(token) || /(^|:)(prefix|regex|glob|all|any)\b/i.test(token) || /\s/.test(token);
}

/** Resolve an exact cleanup ID (type:id) or an unambiguous bare real ID. Never accepts prefixes/wildcards. */
export function resolveExactToken(token, index, { allowUnknownCode = 'UNKNOWN_RESOURCE_ID' } = {}) {
  if (typeof token !== 'string' || token.length < 2) throw new CleanupError('INVALID_RESOURCE_ID', `无效资源 ID：${JSON.stringify(token)}`);
  if (looksLikePattern(token)) throw new CleanupError('WILDCARD_NOT_ALLOWED', `禁止通配符/正则/前缀/空白：${JSON.stringify(token)}；必须逐个完整精确 ID`);
  if (index.byCleanupId.has(token)) return index.byCleanupId.get(token);
  const rawMatches = index.byRawId.get(token) || [];
  if (rawMatches.length === 1) return rawMatches[0];
  if (rawMatches.length > 1) {
    throw new CleanupError('AMBIGUOUS_RESOURCE_ID', `裸 ID ${token} 同时匹配 ${rawMatches.map((r) => r.cleanupId).join('、')}；请使用带类型的 cleanupId`);
  }
  const prefixMatches = [...index.byCleanupId.keys()].filter((id) => id.startsWith(token));
  const rawPrefixMatches = [...index.byRawId.keys()].filter((id) => id.startsWith(token));
  const namePrefixMatches = [...index.byCleanupId.values()].filter((r) => typeof r.name === 'string' && r.name.startsWith(token));
  if (prefixMatches.length || rawPrefixMatches.length || namePrefixMatches.length) {
    throw new CleanupError('PREFIX_NOT_ALLOWED', `${token} 只是前缀，不是完整精确 ID；禁止按名称前缀/前缀批量选择`);
  }
  throw new CleanupError(allowUnknownCode, `盘点中不存在资源 ID：${token}`);
}

export function splitIdList(value) {
  if (value === undefined || value === null) return null;
  const raw = Array.isArray(value) ? value.flatMap((v) => String(v).split(',')) : String(value).split(',');
  const tokens = raw.map((s) => s.trim()).filter(Boolean);
  if (!tokens.length) throw new CleanupError('INVALID_RESOURCE_ID', '--ids 不能为空');
  return tokens;
}

function safeShellAtom(value) {
  const text = String(value ?? '');
  if (!/^[A-Za-z0-9._@:-]+$/.test(text)) throw new CleanupError('UNSAFE_COMMAND_ARGUMENT', `资源名含不安全字符，拒绝生成命令文本：${text.slice(0, 80)}`);
  return text;
}

function commandFor(r) {
  const name = safeShellAtom(r.name);
  if (r.type === 'd1') {
    return {
      kind: 'wrangler',
      command: `wrangler d1 delete ${name}`,
      precheck: [
        `wrangler d1 info ${name} --json  # 复核 uuid 必须等于 ${r.uuid || r.id}`,
        `wrangler d1 time-travel info ${name} --json  # 记录当前恢复书签（若可用）`,
        `# 先复核绑定已解除/旧线上依赖已切换稳定；删除前确认备份回执里的 sha256 与导出一致`,
      ],
    };
  }
  if (r.type === 'worker') {
    return {
      kind: 'wrangler',
      command: `wrangler delete ${name}`,
      precheck: [
        `wrangler deployments status --name ${name} --json  # 复核 currentDeploymentId=${r.currentDeploymentId || 'n/a'} / currentVersionId=${r.currentVersionId || 'n/a'}`,
        `wrangler versions view ${r.currentVersionId || '<version-id>'} --name ${name} --json  # 只看绑定名称复核依赖；输出可能含普通变量，勿外传`,
        `wrangler secret list --name ${name} --format json  # 只看名称；确认没有未迁移的密钥`,
      ],
    };
  }
  if (r.type === 'pages-project') {
    return {
      kind: 'wrangler',
      command: `wrangler pages project delete ${name}`,
      precheck: [
        `wrangler pages deployment list --project-name ${name} --json  # 复核最新部署=${r.latestDeploymentId || 'n/a'}；旧部署记录先归档`,
        `# 确认自定义域已切换/解绑并保留旧目标作为回退：${(r.domains || []).filter((d) => !d.endsWith('.pages.dev')).join(', ') || '无'}`,
      ],
    };
  }
  if (r.type === 'queue') {
    return {
      kind: 'wrangler',
      command: `wrangler queues delete ${name}`,
      precheck: [
        `wrangler queues info ${name}  # 复核 Queue ID=${r.id}，producers/consumers 已清空`,
        `# 在 Cloudflare 控制台确认队列无积压/在途消息（Wrangler 只读命令不显示消息）`,
      ],
    };
  }
  if (r.type === 'kv-namespace') {
    return {
      kind: 'wrangler',
      command: `wrangler kv namespace delete --namespace-id ${safeShellAtom(r.id)}`,
      precheck: [
        `wrangler kv namespace list  # 复核 namespace id=${r.id} 与标题 ${name}；本轮未读取任何键值`,
      ],
    };
  }
  if (r.type === 'r2-bucket') {
    return {
      kind: 'wrangler',
      command: `wrangler r2 bucket delete ${name}`,
      precheck: [`# 确认桶为空且归属明确；A9 旧基线 R2 为 0，本工具不会规划删除任何 R2`],
    };
  }
  return {
    kind: 'manual',
    command: `# 无 Wrangler 删除命令：请在 Cloudflare 控制台/API 按精确 ID ${r.id} 操作，并先备份/记录`,
    precheck: [],
  };
}

function requiresBackupFor(r) {
  return r.requiresBackup === true || r.class === 'backup-required' || STATE_TYPES.has(r.type);
}

function orderTargets(targets) {
  const typeOrder = ['worker', 'pages-project', 'queue', 'durable-object-namespace', 'kv-namespace', 'd1', 'r2-bucket', 'worker-route', 'worker-custom-domain'];
  const phaseOrder = Object.fromEntries(CLEANUP_PHASES.map((p, i) => [p, i]));
  return targets.slice().sort((a, b) => (phaseOrder[a.class] - phaseOrder[b.class])
    || (typeOrder.indexOf(a.type) - typeOrder.indexOf(b.type))
    || String(a.name).localeCompare(String(b.name)));
}

/**
 * Build a human-review deletion plan. Pure read of the inventory object; no external calls.
 * `--ids` selects exact resources only. Protected/unknown/non-actionable resources are rejected before any command is emitted.
 */
export function buildCleanupPlan({ inventory, phase = 'all', ids = null, now = new Date() }) {
  const index = loadInventory(inventory);
  if (phase !== 'all' && !CLEANUP_PHASES.includes(phase)) {
    throw new CleanupError('INVALID_PHASE', `--phase 仅支持 all 或 ${CLEANUP_PHASES.join(' / ')}；收到 ${JSON.stringify(phase)}`);
  }
  const generatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  let targets;
  const tokens = splitIdList(ids);
  if (tokens) {
    targets = [];
    const seen = new Set();
    for (const token of tokens) {
      const r = resolveExactToken(token, index);
      if (!DELETABLE.has(r.class)) {
        throw new CleanupError('RESOURCE_NOT_DELETABLE', `${r.cleanupId} 属于 ${r.class}（受保护/禁删/归属待确认），不生成删除命令`);
      }
      if (r.cleanupActionable === false) {
        throw new CleanupError('RESOURCE_NOT_ACTIONABLE', `${r.cleanupId} 不能由批量/自动计划处理（仅旧基线证据或需人工控制台核对），不生成命令`);
      }
      if (phase !== 'all' && r.class !== phase) {
        throw new CleanupError('PHASE_MISMATCH', `${r.cleanupId} 的 class=${r.class} 与 --phase ${phase} 不一致`);
      }
      if (r.inA9Scope === false) throw new CleanupError('RESOURCE_NOT_DELETABLE', `${r.cleanupId} 为非 A9 资源，禁删`);
      if (!seen.has(r.cleanupId)) { seen.add(r.cleanupId); targets.push(r); }
    }
  } else {
    targets = index.inventory.resources.filter((r) => (phase === 'all' ? DELETABLE.has(r.class) : r.class === phase) && r.cleanupActionable !== false);
  }
  targets = orderTargets(targets);

  const planned = targets.map((r) => {
    const cmd = commandFor(r);
    const inFlightFlags = Array.isArray(r.inFlightFlags) ? r.inFlightFlags : (Array.isArray(r.counts?.flags) ? r.counts.flags : []);
    const baseBlockers = Array.isArray(r.blockers) ? r.blockers : [];
    const blockers = [
      ...baseBlockers,
      ...inFlightFlags.filter((f) => !baseBlockers.some((b) => String(b).includes(f))).map((f) => `在途/未结责任未清，删除前须人工核对并留档：${f}`),
    ];
    return {
      cleanupId: r.cleanupId,
      type: r.type,
      name: r.name,
      id: r.id,
      uuid: r.uuid ?? null,
      class: r.class,
      phase: r.class,
      requiresAuthorization: true,
      requiresBackup: requiresBackupFor(r),
      cleanupActionable: true,
      verifiedThisRun: r.verifiedThisRun !== false,
      blockers,
      inFlightFlags,
      countsStatus: r.counts?.status ?? null,
      timeTravelBookmark: r.timeTravel?.bookmark ?? r.verification?.timeTravelBookmark ?? null,
      notes: r.notes || '',
      command: cmd.command,
      commandKind: cmd.kind,
      precheckCommands: cmd.precheck,
    };
  });

  const groups = CLEANUP_PHASES
    .filter((p) => phase === 'all' || p === phase)
    .map((p) => ({ phase: p, intro: PHASE_INTRO[p], targets: planned.filter((t) => t.class === p) }));

  const all = index.inventory.resources;
  const count = (cls) => all.filter((r) => r.class === cls).length;
  const deferred = all
    .filter((r) => r.inA9Scope !== false && DELETABLE.has(r.class) && r.cleanupActionable === false)
    .map((r) => ({ cleanupId: r.cleanupId, type: r.type, name: r.name, class: r.class, reason: r.verifiedThisRun === false ? '仅旧基线证据（本轮 Wrangler 不可复核）；须先在控制台按真实 ID 核对，不生成自动命令' : '不可直接删除的虚拟/保留端点；随其托管/路由资源处理' }));
  const unknownItems = all.filter((r) => r.class === 'unknown').map((r) => ({ cleanupId: r.cleanupId, type: r.type, name: r.name, notes: r.notes || '' }));
  const forbiddenCount = all.filter((r) => r.class === 'forbidden').length;

  return {
    schema: 'a9-cloudflare-cleanup-plan/1',
    mode: 'preview-only',
    executed: false,
    generatedAt,
    inventoryGeneratedAt: index.inventory.generatedAt ?? null,
    phase,
    phases: groups.map((g) => g.phase),
    warnings: [
      '仅生成人工复核计划；本工具不调用 Wrangler/Cloudflare，不执行任何删除。',
      '备份授权 ≠ 删除授权；删除必须另行取得按精确 ID 的明确授权，并通过备份回执门禁与删除前只读复查。',
      '禁止按名称前缀、正则或通配符批删；真实删除由人工按精确 ID 逐项执行并记录删除后复查。',
      '真实删除不可撤销（除非已有备份与重建方案）；旧线上资源必须等新站验证切换稳定后再删。',
    ],
    groups,
    targets: planned,
    deferred,
    unknownItems,
    summary: {
      plannedTargets: planned.length,
      plannedRequiringBackup: planned.filter((t) => t.requiresBackup).length,
      deferredNotActionable: deferred.length,
      unknownCount: unknownItems.length,
      keepCount: count('keep'),
      forbiddenCount,
      backupRequiredCount: count('backup-required'),
      cleanFirstCount: count('clean-first'),
      cleanAfterSwitchCount: count('clean-after-switch'),
      targetsWithInFlightFlags: planned.filter((t) => t.inFlightFlags.length > 0).length,
    },
  };
}

function normalizeExpiry(value, label) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new CleanupError('AUTHORIZATION_INVALID', `${label} 不是合法 ISO-8601 时间：${JSON.stringify(value)}`);
  return ms;
}

/** Validate an explicit, exact, unexpired authorization whitelist. Pure; no I/O. */
export function validateAuthorization({ authorization, targets, index, now = new Date() }) {
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) {
    throw new CleanupError('AUTHORIZATION_REQUIRED', '缺少 --authorization-file / authorization；未执行任何动作');
  }
  const allowedRaw = authorization.allowedResourceIds;
  if (!Array.isArray(allowedRaw) || allowedRaw.length === 0) {
    throw new CleanupError('AUTHORIZATION_INVALID', 'authorization.allowedResourceIds 必须是非空的精确资源 ID 数组');
  }
  const approvedBy = typeof authorization.approvedBy === 'string' ? authorization.approvedBy.trim() : '';
  if (!approvedBy) throw new CleanupError('AUTHORIZATION_INVALID', 'authorization.approvedBy 必填（审批人/业主标识）');
  if (authorization.expiresAt === undefined || authorization.expiresAt === null || authorization.expiresAt === '') {
    throw new CleanupError('AUTHORIZATION_INVALID', 'authorization.expiresAt 必填（ISO-8601）');
  }
  const expiresMs = normalizeExpiry(authorization.expiresAt, 'authorization.expiresAt');
  if (expiresMs <= nowMs) {
    throw new CleanupError('AUTHORIZATION_EXPIRED', `授权已于 ${new Date(expiresMs).toISOString()} 过期；需重新取得明确授权`);
  }
  const allowed = new Set();
  for (const token of allowedRaw) {
    let r;
    try {
      r = resolveExactToken(token, index, { allowUnknownCode: 'AUTHORIZATION_INVALID' });
    } catch (error) {
      if (error instanceof CleanupError && error.code === 'WILDCARD_NOT_ALLOWED') {
        throw new CleanupError('AUTHORIZATION_INVALID', `authorization.allowedResourceIds 禁止通配符/前缀/正则：${JSON.stringify(token)}`);
      }
      if (error instanceof CleanupError) throw new CleanupError('AUTHORIZATION_INVALID', `authorization.allowedResourceIds 含无效/未知 ID：${JSON.stringify(token)}`);
      throw error;
    }
    if (!DELETABLE.has(r.class) || r.cleanupActionable === false || r.inA9Scope === false) {
      throw new CleanupError('AUTHORIZATION_INVALID', `authorization.allowedResourceIds 含保护/不可执行资源：${r.cleanupId}（${r.class}）`);
    }
    allowed.add(r.cleanupId);
  }
  for (const t of targets) {
    if (!allowed.has(t.cleanupId)) {
      throw new CleanupError('RESOURCE_NOT_AUTHORIZED', `${t.cleanupId} 不在精确白名单 allowedResourceIds 中；整单拒绝，未执行任何动作`);
    }
  }
  return { allowedResourceIds: [...allowed], approvedBy, expiresAt: new Date(expiresMs).toISOString() };
}

function normalizeReceiptMap(backupReceipt) {
  const map = new Map();
  if (!backupReceipt || typeof backupReceipt !== 'object' || Array.isArray(backupReceipt)) {
    throw new CleanupError('BACKUP_RECEIPT_REQUIRED', '缺少 --backup-receipt / backupReceipt；未执行任何动作');
  }
  const receipts = backupReceipt.receipts;
  if (Array.isArray(receipts)) {
    for (const entry of receipts) {
      if (!entry || typeof entry !== 'object') continue;
      const key = entry.cleanupId || entry.resourceId || entry.id;
      if (key) map.set(String(key), entry);
    }
  } else if (receipts && typeof receipts === 'object') {
    for (const [key, entry] of Object.entries(receipts)) map.set(String(key), entry);
  } else {
    throw new CleanupError('BACKUP_RECEIPT_REQUIRED', '备份回执缺少 receipts（对象按 cleanupId 键，或数组含 cleanupId/resourceId）');
  }
  return map;
}

function lookupReceipt(map, target, index) {
  if (map.has(target.cleanupId)) return map.get(target.cleanupId);
  if (target.id !== undefined && target.id !== null && map.has(String(target.id))) return map.get(String(target.id));
  // bare id may collide across types; only accept if it resolves uniquely to the target
  const raw = target.id !== undefined && target.id !== null ? index.byRawId.get(String(target.id)) || [] : [];
  if (raw.length === 1 && raw[0].cleanupId === target.cleanupId && map.has(String(target.id))) return map.get(String(target.id));
  return null;
}

/** Validate that every D1/stateful target has sha256 + backedUpAt + restoreVerified:true. Pure; no I/O. */
export function validateBackupReceipt({ backupReceipt, targets, index, now = new Date() }) {
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const map = normalizeReceiptMap(backupReceipt);
  const normalized = {};
  for (const t of targets) {
    if (!requiresBackupFor(t)) continue;
    const receipt = lookupReceipt(map, t, index);
    if (!receipt || typeof receipt !== 'object') {
      throw new CleanupError('BACKUP_RECEIPT_REQUIRED', `${t.cleanupId}（${t.type}）缺少备份回执；D1/状态资源在备份回执齐全前不得删除；未执行任何动作`);
    }
    if (receipt.resourceId && receipt.resourceId !== t.cleanupId && receipt.resourceId !== t.id) {
      throw new CleanupError('BACKUP_RECEIPT_INVALID', `${t.cleanupId} 的备份回执 resourceId 不匹配：${receipt.resourceId}`);
    }
    const sha = typeof receipt.sha256 === 'string' ? receipt.sha256.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(sha)) {
      throw new CleanupError('BACKUP_RECEIPT_INVALID', `${t.cleanupId} 的备份回执缺少合法 sha256（64 位十六进制）`);
    }
    if (receipt.backedUpAt === undefined || receipt.backedUpAt === null || receipt.backedUpAt === '') {
      throw new CleanupError('BACKUP_RECEIPT_INVALID', `${t.cleanupId} 的备份回执缺少 backedUpAt`);
    }
    const backedUpMs = Date.parse(receipt.backedUpAt);
    if (!Number.isFinite(backedUpMs)) throw new CleanupError('BACKUP_RECEIPT_INVALID', `${t.cleanupId} 的 backedUpAt 不是合法时间`);
    if (backedUpMs > nowMs + 5 * 60 * 1000) throw new CleanupError('BACKUP_RECEIPT_INVALID', `${t.cleanupId} 的 backedUpAt 晚于当前时间，回执不可信`);
    if (receipt.expiresAt !== undefined && receipt.expiresAt !== null) {
      const exp = Date.parse(receipt.expiresAt);
      if (!Number.isFinite(exp)) throw new CleanupError('BACKUP_RECEIPT_INVALID', `${t.cleanupId} 的备份回执 expiresAt 非法`);
      if (exp <= nowMs) throw new CleanupError('BACKUP_RECEIPT_EXPIRED', `${t.cleanupId} 的备份回执已过期`);
    }
    if (receipt.restoreVerified !== true) {
      throw new CleanupError('BACKUP_RECEIPT_INVALID', `${t.cleanupId} 的备份回执 restoreVerified 必须为 true（需隔离还原、完整性检查、对账通过）`);
    }
    normalized[t.cleanupId] = { sha256: sha, backedUpAt: new Date(backedUpMs).toISOString(), restoreVerified: true };
  }
  return normalized;
}

/**
 * Validate the full execution gate atomically, before any runner/action:
 * exact target resolution → authorization whitelist + expiry → backup receipts for D1/stateful targets.
 */
export function evaluateExecutionGate({ inventory, phase = 'all', ids = null, authorization, backupReceipt, now = new Date() }) {
  const index = loadInventory(inventory);
  const plan = buildCleanupPlan({ inventory, phase, ids, now });
  if (!plan.targets.length) throw new CleanupError('NO_TARGETS', '没有可清理目标；拒绝空计划执行');
  const unresolved = plan.targets.filter((t) => Array.isArray(t.inFlightFlags) && t.inFlightFlags.length > 0);
  if (unresolved.length) {
    throw new CleanupError('IN_FLIGHT_UNRESOLVED', `${unresolved.map((t) => `${t.cleanupId}（${t.inFlightFlags.join('；')}）`).join('、')} 仍有在途/未结责任或计数不可用；须先人工核对清零并重新盘点，禁止执行；未调用任何删除动作`);
  }
  const normalizedAuthorization = validateAuthorization({ authorization, targets: plan.targets, index, now });
  const normalizedBackups = validateBackupReceipt({ backupReceipt, targets: plan.targets, index, now });
  return { plan, authorization: normalizedAuthorization, backups: normalizedBackups };
}

function assertRunner(runner) {
  if (!runner || typeof runner !== 'object'
    || typeof runner.inspect !== 'function' || typeof runner.remove !== 'function' || typeof runner.verify !== 'function') {
    throw new CleanupError('RUNNER_REQUIRED', '缺少注入 runner（inspect/remove/verify）；本模块不包含真实执行器');
  }
}

/**
 * Test-only reference executor. The CLI NEVER calls this and the module has no real runner or child_process.
 * Gate is evaluated for ALL targets before the first runner call; any missing/expired/invalid auth or backup
 * rejects with zero side effects. For each target: inspect (exists + no dependencies) → remove → verify (gone).
 */
export async function runAuthorizedCleanup({ inventory, phase = 'all', ids = null, authorization, backupReceipt, runner, now = new Date() }) {
  assertRunner(runner);
  const gate = evaluateExecutionGate({ inventory, phase, ids, authorization, backupReceipt, now });
  const results = [];
  for (const target of gate.plan.targets) {
    let inspection;
    try { inspection = await runner.inspect(target); } catch (error) { throw new CleanupError('PREFLIGHT_FAILED', `${target.cleanupId} 删除前只读检查失败：${String(error?.message || error).slice(0, 160)}`); }
    if (!inspection || inspection.exists !== true) {
      throw new CleanupError('PREFLIGHT_NOT_FOUND', `${target.cleanupId} 删除前复查未找到（或无法确认存在）；停止，不删除后续目标`);
    }
    const deps = inspection.dependencies;
    if (inspection.dependenciesClear === false || (Array.isArray(deps) && deps.length > 0)) {
      throw new CleanupError('PREFLIGHT_DEPENDENCIES_PRESENT', `${target.cleanupId} 删除前仍有依赖：${Array.isArray(deps) ? deps.join('、') : '未清空'}`);
    }
    let removed;
    try { removed = await runner.remove(target); } catch (error) { throw new CleanupError('REMOVE_FAILED', `${target.cleanupId} 删除调用失败：${String(error?.message || error).slice(0, 160)}`); }
    if (!(removed === true || removed?.ok === true)) {
      throw new CleanupError('REMOVE_FAILED', `${target.cleanupId} 删除返回失败`);
    }
    let post;
    try { post = await runner.verify(target); } catch (error) { throw new CleanupError('POSTCHECK_FAILED', `${target.cleanupId} 删除后复查失败：${String(error?.message || error).slice(0, 160)}`); }
    if (!post || post.exists !== false) {
      throw new CleanupError('POSTCHECK_FAILED', `${target.cleanupId} 删除后复查仍存在或无法确认已删除`);
    }
    results.push({ cleanupId: target.cleanupId, type: target.type, name: target.name, removed: true, postcheckExists: false });
  }
  return {
    mode: 'injected-fake-runner-test-only',
    executed: true,
    executedCount: results.length,
    targets: gate.plan.targets.map((t) => t.cleanupId),
    authorization: gate.authorization,
    backups: gate.backups,
    results,
  };
}

// ---------------------------------------------------------------------------
// Text rendering & CLI (preview / gate check only; no destruction path)
// ---------------------------------------------------------------------------
export function renderPlanText(plan, { inventoryPath = null } = {}) {
  const lines = [];
  lines.push('A9 Cloudflare 清理计划（仅预览；不执行任何命令）');
  lines.push(`盘点文件：${inventoryPath || '(调用方已加载 inventory 对象)'}`);
  lines.push(`盘点生成时间：${plan.inventoryGeneratedAt || 'n/a'}；计划生成时间：${plan.generatedAt}`);
  lines.push('⚠ 本工具只生成供人工复核的命令文本，不调用 Wrangler/Cloudflare、不删除任何资源、不改 DNS/路由。');
  lines.push('⚠ 备份授权 ≠ 删除授权；真实删除须另行取得精确 ID 授权并通过备份回执门禁，由人工逐项执行、逐项复查并记录。');
  lines.push('');
  lines.push(`计划范围：${plan.phase}；待人工复核目标 ${plan.summary.plannedTargets} 项（其中需备份回执 ${plan.summary.plannedRequiringBackup} 项）。`);
  if (plan.summary.targetsWithInFlightFlags > 0) {
    lines.push(`⚠ 其中 ${plan.summary.targetsWithInFlightFlags} 项目前仍有在途/未结或计数不可用提示：仅作备份/核对清单，清零并重新盘点前不得删除（门禁会拒绝）。`);
  }
  for (const group of plan.groups) {
    lines.push('');
    lines.push(`== 阶段 ${group.phase}（${group.targets.length} 项）==`);
    lines.push(group.intro);
    if (!group.targets.length) { lines.push('  （无）'); continue; }
    for (const target of group.targets) {
      lines.push('');
      lines.push(`- [${target.type}] ${target.name}`);
      lines.push(`    清理 ID：${target.cleanupId}${target.uuid ? `（uuid=${target.uuid}）` : ''}`);
      lines.push(`    class=${target.class}；需授权=是；需备份回执=${target.requiresBackup ? '是' : '否'}；本轮已验证=${target.verifiedThisRun ? '是' : '否（仅旧基线）'}`);
      if (target.blockers.length) for (const b of target.blockers) lines.push(`    ⚠ 前置：${b}`);
      if (target.timeTravelBookmark) lines.push(`    当前 Time Travel 书签（读取时点参考，备份窗口须重取）：${target.timeTravelBookmark}`);
      if (target.notes) lines.push(`    说明：${target.notes}`);
      if (target.precheckCommands?.length) {
        lines.push('    人工删除前复核（只读）：');
        for (const c of target.precheckCommands) lines.push(`      ${c}`);
      }
      lines.push('    人工删除命令（本工具不会执行；确认授权+备份回执+复查通过后由人工运行）：');
      lines.push(`      ${target.command}`);
    }
  }
  lines.push('');
  lines.push('== 不生成删除命令（必须保留/先确认）==');
  lines.push(`  keep=${plan.summary.keepCount}；forbidden（非 A9/禁删，仅计数，不在计划中列名/ID）=${plan.summary.forbiddenCount}；unknown（待业主确认）=${plan.summary.unknownCount}；仅旧基线/不可直接删除=${plan.summary.deferredNotActionable}`);
  if (plan.unknownItems.length) {
    lines.push('  unknown 待确认项（先保留，不生成命令）：');
    for (const u of plan.unknownItems) lines.push(`    - [${u.type}] ${u.cleanupId} — ${u.notes}`);
  }
  if (plan.deferred.length) {
    lines.push('  仅旧基线证据/不可由 Wrangler 直接删除（须先在控制台按真实 ID 核对；本轮未复核）：');
    for (const d of plan.deferred) lines.push(`    - [${d.type}] ${d.cleanupId} — ${d.reason}`);
  }
  lines.push('');
  lines.push('提示：本工具为 preview-only；传入 --execute 会被直接拒绝。删除后须复查（D1/Worker/Pages/队列/KV 按精确 ID 只读确认不存在）并记录操作人、时间、备份引用。');
  return lines.join('\n') + '\n';
}

function parseCli(argv) {
  const forbidden = new Set(['--execute', '--apply', '--delete', '--remove', '--purge', '--force', '--yes', '-y', '--commit', '--run']);
  for (const arg of argv) {
    if (forbidden.has(arg)) {
      throw new CleanupError('EXECUTION_FORBIDDEN', `${arg} 被拒绝：本工具只生成人工复核计划，绝不执行破坏性动作；真实删除由人工按精确 ID 执行`);
    }
  }
  const out = { inventoryPath: DEFAULT_INVENTORY, phase: 'all', ids: [], json: false, checkGate: false, authorizationFile: null, backupReceiptFile: null, help: false };
  const valueFlags = new Set(['--inventory', '--phase', '--ids', '--authorization-file', '--backup-receipt']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--json') { out.json = true; continue; }
    if (arg === '--check-gate') { out.checkGate = true; continue; }
    if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new CleanupError('INVALID_ARGUMENT', `${arg} 需要参数值`);
      i += 1;
      if (arg === '--inventory') out.inventoryPath = resolve(REPO_ROOT, value);
      else if (arg === '--phase') out.phase = value;
      else if (arg === '--ids') out.ids.push(value);
      else if (arg === '--authorization-file') out.authorizationFile = resolve(REPO_ROOT, value);
      else if (arg === '--backup-receipt') out.backupReceiptFile = resolve(REPO_ROOT, value);
      continue;
    }
    throw new CleanupError('INVALID_ARGUMENT', `未知参数：${arg}（仅支持 --inventory/--phase/--ids/--json/--check-gate/--authorization-file/--backup-receipt/--help）`);
  }
  if ((out.authorizationFile || out.backupReceiptFile) && !out.checkGate) {
    throw new CleanupError('INVALID_ARGUMENT', '--authorization-file/--backup-receipt 只能与 --check-gate 一起使用；本工具没有执行路径');
  }
  if (out.checkGate && (!out.authorizationFile || !out.backupReceiptFile)) {
    throw new CleanupError('AUTHORIZATION_REQUIRED', '--check-gate 必须同时提供 --authorization-file 与 --backup-receipt（只做门禁校验，不执行）');
  }
  out.ids = out.ids.length ? out.ids : null;
  return out;
}

async function readJsonFile(path, code, label) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) { throw new CleanupError(code, `无法读取${label} ${path}：${String(error?.message || error).slice(0, 120)}`); }
  try { return JSON.parse(text); } catch (error) { throw new CleanupError(code, `${label} 不是合法 JSON：${String(error?.message || error).slice(0, 120)}`); }
}

export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let args;
  try { args = parseCli(argv); } catch (error) {
    if (error instanceof CleanupError) { stderr.write(`✘ ${error.message}\n`); return 2; }
    throw error;
  }
  if (args.help) {
    stdout.write([
      'A9 Cloudflare 清理计划（仅预览、不执行）',
      '用法：node operations/cloudflare-cleanup.mjs [--inventory <盘点JSON>] [--phase all|clean-first|backup-required|clean-after-switch] [--ids <精确ID,...>] [--json]',
      '门禁自检（不执行）：加 --check-gate --authorization-file <auth.json> --backup-receipt <receipt.json>',
      '',
      '精确定位：--ids 接受 cleanupId（如 d1:<uuid>、worker:<name>、pages-project:<name>、queue:<queue-id>）',
      '或全局唯一的裸真实 ID；拒绝前缀、通配符、正则、未知名、受保护/非 A9/unknown 资源。',
      '授权文件 JSON：{ "allowedResourceIds": ["d1:<uuid>"], "approvedBy": "<业主/操作人>", "expiresAt": "<ISO-8601>" }',
      '备份回执 JSON：{ "receipts": { "d1:<uuid>": { "sha256": "<64 hex>", "backedUpAt": "<ISO-8601>", "restoreVerified": true } } }',
      '真实删除由人工按精确 ID 执行；本工具没有 --execute 路径（传入会被拒绝）。',
      '',
    ].join('\n'));
    return 0;
  }
  try {
    if (!existsSync(args.inventoryPath)) throw new CleanupError('INVENTORY_UNREADABLE', `盘点文件不存在：${args.inventoryPath}`);
    const index = await readInventoryFile(args.inventoryPath);
    const inventory = index.inventory;
    if (args.checkGate) {
      const authorization = await readJsonFile(args.authorizationFile, 'AUTHORIZATION_INVALID', '授权文件');
      const backupReceipt = await readJsonFile(args.backupReceiptFile, 'BACKUP_RECEIPT_REQUIRED', '备份回执文件');
      const gate = evaluateExecutionGate({ inventory, phase: args.phase, ids: args.ids, authorization, backupReceipt });
      stdout.write(`✔ 门禁检查通过（仅检查，不执行任何命令）：目标 ${gate.plan.targets.length} 项；审批人=${gate.authorization.approvedBy}；授权到期=${gate.authorization.expiresAt}；需备份回执 ${Object.keys(gate.backups).length} 项。\n`);
      stdout.write('  本工具仍不执行删除；请按计划由人工逐项复查、执行、删除后复查并记录。\n');
      return 0;
    }
    const plan = buildCleanupPlan({ inventory, phase: args.phase, ids: args.ids });
    if (args.json) stdout.write(JSON.stringify(plan, null, 2) + '\n');
    else stdout.write(renderPlanText(plan, { inventoryPath: args.inventoryPath }));
    return 0;
  } catch (error) {
    if (error instanceof CleanupError) {
      stderr.write(`✘ ${error.message}\n`);
      return 3;
    }
    stderr.write(`✘ 未预期错误：${String(error?.message || error).slice(0, 300)}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
