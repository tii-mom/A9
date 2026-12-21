#!/usr/bin/env node
// A9 D-07 — Telegram Webhook 只读计划工具（离线，只打印计划，不联网）。
//
// 设计约束（与 docs/88 一致）：
// - 不调用 fetch / http / https / net / dns，不发起任何请求；
// - 不读取或回显任何密钥值：只检查环境变量是否存在；
// - 命令一律使用环境变量引用（$A9_BOT_TOKEN 等）或占位符，默认不连接 Telegram；
// - 真正的 setWebhook / deleteWebhook 只能由业主在单独授权窗口手动执行。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEBHOOK_URL = 'https://api.a9.lat/api/telegram/webhook';
export const TELEGRAM_API = 'https://api.telegram.org';

// 只检查名称；值永远不会进入输出。
export const ENV_KEYS = Object.freeze([
  'A9_BOT_TOKEN',
  'A9_TG_WEBHOOK_SECRET',
  'A9_ADMIN_ALERT_TG_ID',
  'A9_ADMIN_OPERATORS',
  'A9_ADMIN_TOKEN',
  'A9_ADMIN_READ_TOKEN',
  'A9_OFFICIAL_CHANNEL_ID',
  'A9_PUBLIC_ORIGIN',
  'A9_TG_BOT_HANDLE',
]);

export const EXPECTED = Object.freeze({
  getWebhookInfo: {
    ok: true,
    result: {
      url: WEBHOOK_URL,
      pending_update_count: 0,
      note: 'getWebhookInfo 不会回显 secret_token；无 last_error_date/last_error_message 表示 Telegram 最近未记录投递错误。',
    },
  },
  setWebhook: { ok: true, result: true, description: 'Webhook was set' },
  deleteWebhook: { ok: true, result: true, description: 'Webhook was deleted' },
});

export const TROUBLESHOOTING = Object.freeze([
  {
    symptom: 'POST /api/telegram/webhook 返回 405 PUBLIC_READ_ONLY',
    likelyCause: '当前部署阶段为 closed（A9_PUBLIC_READ_ONLY=1），Worker 边缘层拒绝所有非 GET/HEAD 请求（含 Webhook 与管理员写操作）。',
    check: '确认 launch.stage 与部署的 A9_PUBLIC_READ_ONLY；closed 下不要设置 Webhook，也不要把 405 当作密钥问题。',
    fix: '仅在获授权的 pilot/public 阶段（read-only=0）验证 Webhook 与管理员会话。',
  },
  {
    symptom: 'POST /api/telegram/webhook 返回 503 WEBHOOK_NOT_CONFIGURED',
    likelyCause: 'Worker 运行环境没有 A9_TG_WEBHOOK_SECRET（未注入、注入到错误 Worker/环境，或仍是旧版本）。',
    check: '在受审的私有 Wrangler 目录执行 wrangler secret list（只看名称）确认 A9_TG_WEBHOOK_SECRET 存在；再核对部署版本。',
    fix: '用 wrangler secret put A9_TG_WEBHOOK_SECRET 从 stdin/提示注入；不要把值写进 [vars]、仓库或命令行参数。',
  },
  {
    symptom: 'POST /api/telegram/webhook 返回 401 UNAUTHORIZED',
    likelyCause: 'Telegram 发来的 X-Telegram-Bot-Api-Secret-Token 与 Worker 的 A9_TG_WEBHOOK_SECRET 不一致（setWebhook 的 secret_token 与 Worker secret 不同，或中间代理丢了请求头）。',
    check: '核对 setWebhook 使用的 secret_token 来源与 Worker secret 是同一份注入值；确认反代/CDN 保留该请求头。',
    fix: '授权后重新调用 setWebhook（secret_token 使用同一来源），再用 getWebhookInfo 与测试更新验证；不要回显密钥。',
  },
  {
    symptom: 'Telegram 侧更新一直重试 / pending_update_count 增长',
    likelyCause: 'Webhook URL 不可达、TLS/证书或路由问题，或 Worker 返回 5xx（例如 TELEGRAM_DELIVERY_FAILED / IN_PROGRESS）。',
    check: 'getWebhookInfo 看 last_error_date/last_error_message/pending_update_count；确认 https://api.a9.lat 路由已切换到目标 Worker 且证书有效。',
    fix: '先恢复 Worker/路由，再让 Telegram 自动重试；不要用 drop_pending_updates 掩盖未处理更新（除非明确接受丢失）。',
  },
  {
    symptom: 'Webhook 收到更新，但返回 503 TELEGRAM_DELIVERY_FAILED',
    likelyCause: '回复发送失败：A9_BOT_TOKEN 缺失（BOT_NOT_CONFIGURED）或 Telegram sendMessage/sendPhoto 失败。',
    check: '核对 Worker 的 A9_BOT_TOKEN 是否已注入（wrangler secret list 仅名称）；查看 Worker 日志中的 sendRes.reason。',
    fix: '注入/轮换 Bot Token 后重试；注意 Telegram 会对该更新重投，依赖 update_id 去重与并发租约避免重复处理。',
  },
  {
    symptom: 'Webhook 返回 503 IN_PROGRESS',
    likelyCause: '同一个 update_id 仍由上一次投递处理中（并发去重租约）。',
    check: '等待并让 Telegram 重试；不要手工重放同一 update_id 的并发请求。',
    fix: '若持续，核对 D1 中 telegram_webhook_updates 的租约是否有明确过期时间与清理逻辑。',
  },
  {
    symptom: 'setWebhook 返回 400 Bad Request: bad webhook / secret token',
    likelyCause: 'URL 不是公网 HTTPS、证书无效、端口不在 Telegram 允许范围（443/80/88/8443），或 secret_token 含不允许字符/超长。',
    check: '确认 api.a9.lat 已解析到目标 Worker 且证书有效；secret_token 使用 1–256 位 [A-Za-z0-9_-]。',
    fix: '先完成域名/证书/路由验收；用合规字母表生成/注入 A9_TG_WEBHOOK_SECRET 后再 setWebhook。',
  },
  {
    symptom: 'Bot /start 或 /help 没有回复',
    likelyCause: 'Webhook 未设置或被删除；A9_BOT_TOKEN 缺失；closed 阶段 405；或消息不是已支持的 `/start|/status|/market|/team|/profile|/rules|/help` 命令。',
    check: '先 getWebhookInfo 看 url 与 last_error_message，再确认阶段、secret 名称与 Bot Token 名称已注入；用真实账号发送 /help。',
    fix: '按上述逐项修复；验收以真实 Telegram 回复与 Worker 审计/日志为准，不能只以 setWebhook ok:true 为完成。',
  },
]);

function envStatus(env = {}) {
  // 只输出名称与“已设置/未设置”，绝不输出值、长度或前缀。
  return ENV_KEYS.map((name) => ({
    name,
    state: String(env?.[name] === undefined || env?.[name] === null ? '' : env[name]).trim() ? 'set' : 'missing',
  }));
}

/**
 * 生成离线计划。纯函数：不读文件、不读网络、不读取 process.env（由调用方传入）。
 * 返回值与命令中只含环境变量名/占位符，不含任何密钥值。
 */
export function buildWebhookPlan({ env = {}, webhookUrl = WEBHOOK_URL, nowIso = null } = {}) {
  const url = String(webhookUrl || WEBHOOK_URL);
  const plan = {
    schema: 'a9-telegram-webhook-plan/1',
    generatedAt: nowIso,
    network: false,
    mutatesExternalState: false,
    note: '本计划只打印步骤与命令，不调用任何网络接口、不修改 Telegram Webhook。setWebhook/deleteWebhook 必须由业主另行授权后手动执行。',
    webhookUrl: url,
    env: envStatus(env),
    envNotes: [
      'A9_BOT_TOKEN 与 A9_TG_WEBHOOK_SECRET 是 Worker 密钥（wrangler secret put），不得写入 Wrangler [vars]、仓库或本工具输出。',
      'A9_ADMIN_ALERT_TG_ID / A9_ADMIN_OPERATORS / A9_ADMIN_TOKEN / A9_ADMIN_READ_TOKEN 同样只从受控注入读取；本工具仅检查本机环境是否存在，不代表 Cloudflare 已注入。',
      'A9_PUBLIC_ORIGIN / A9_TG_BOT_HANDLE 是 Wrangler 模板中的非密钥变量，不属于 Cloudflare secret。',
    ],
    preconditions: [
      '已获得业主对“生产密钥注入 + setWebhook / 验收操作”的单独授权，并记录授权编号与时间窗口。',
      '已按 docs/88 §2 核对密钥名称清单；实际注入由业主在 Cloudflare 侧完成，本工具不接触密钥值。',
      'Worker 处于已授权的 pilot/public 阶段（A9_PUBLIC_READ_ONLY=0）；closed 阶段所有非 GET 请求（含 /api/telegram/webhook 与管理员写操作）会被边缘层以 405 PUBLIC_READ_ONLY 拒绝。',
      'api.a9.lat 已解析到目标 Worker，HTTPS 证书有效，/api/health 可达；预检与部署回执已留存。',
      '已记录当前 Webhook 状态（下方第 1 步），以便回退。',
    ],
    steps: [
      {
        id: '1-inspect-current',
        title: '只读查看当前 Webhook（不改状态）',
        execute: false,
        command: `curl -sS "${TELEGRAM_API}/bot\${A9_BOT_TOKEN}/getWebhookInfo"`,
        expected: 'HTTP 200，JSON ok=true；记录 result.url、pending_update_count、last_error_date/last_error_message（若有）。若 url 非空，先记下用于回退。',
        says: 'secret_token 不会在 getWebhookInfo 中回显；不要尝试从响应读取它。',
      },
      {
        id: '2-confirm-worker-secrets-names',
        title: '在受审私有 Wrangler 目录只读核对密钥名称（不读值）',
        execute: false,
        command: 'npx wrangler secret list --env production',
        expected: '名称列表包含 A9_BOT_TOKEN、A9_TG_WEBHOOK_SECRET、A9_ADMIN_OPERATORS、A9_ADMIN_TOKEN、A9_ADMIN_ALERT_TG_ID（pilot/public 必需）；按需包含 TONCENTER_API_KEY、A9_OFFICIAL_CHANNEL_ID、A9_ADMIN_READ_TOKEN。',
        says: '只允许在业主授权窗口查看名称；不要把完整输出（可能含其他项目密钥名称）贴到公开频道。',
      },
      {
        id: '3-set-webhook',
        title: '设置 Webhook（仅在授权窗口、且上述检查通过后手动执行）',
        execute: false,
        requiresExplicitOwnerAuthorization: true,
        command: `curl -sS -X POST "${TELEGRAM_API}/bot\${A9_BOT_TOKEN}/setWebhook" --data-urlencode "url=${url}" --data-urlencode "secret_token=\${A9_TG_WEBHOOK_SECRET}"`,
        notes: [
          'A9_BOT_TOKEN 与 A9_TG_WEBHOOK_SECRET 由执行者从受控 secret 文件/密码管理器载入本机环境变量；不要把值写进命令行参数、脚本、文档或聊天。',
          'secret_token 必须与 Worker 的 A9_TG_WEBHOOK_SECRET 完全一致；Telegram 只接受 1–256 位 [A-Za-z0-9_-]。',
          '不要传 drop_pending_updates=true，除非业主明确接受丢失待处理更新。',
          'allowed_updates 可省略（默认投递所有类型；处理端只处理 message/edited_message）。若显式限制，需要与处理端能力一致并在回执中记录。',
        ],
        expected: 'HTTP 200，{"ok":true,"result":true,"description":"Webhook was set"}。任何 4xx/5xx 或 ok=false 都视为失败并停止后续步骤。',
      },
      {
        id: '4-confirm-webhook',
        title: '再次只读确认 Webhook',
        execute: false,
        command: `curl -sS "${TELEGRAM_API}/bot\${A9_BOT_TOKEN}/getWebhookInfo"`,
        expected: 'ok=true；result.url 精确等于本计划 webhookUrl；pending_update_count 不持续增长；无新增 last_error_message。',
      },
      {
        id: '5-acceptance-manual',
        title: '真实 Telegram 验收（手动；不由本工具执行）',
        execute: false,
        requiresExplicitOwnerAuthorization: true,
        actions: [
          '用业主/受控测试账号向 Bot 发送 /start（或 /help），确认收到菜单/帮助回复；记录发送时间与结果。',
          '在 Worker 日志/审计中核对 update 被处理且回复发送成功（无 401/503）；不要记录 Bot Token 或 secret。',
          '验证负向：向 /api/telegram/webhook 发送缺失或错误 secret 头的请求应返回 401；未部署 secret 时返回 503（在隔离环境或授权窗口验证，避免污染生产去重表）。',
          '可选：在 pilot 白名单内验证 Bot 菜单按钮打开 Mini App、/start 邀请绑定；这些需真实 Telegram 客户端与真机验证。',
        ],
        recordAs: '执行人、时间、getWebhookInfo 返回摘要（脱敏）、真实回复截图/文字、结论（通过/失败）。',
      },
      {
        id: '6-rollback',
        title: '回退（失败或结束时按需）',
        execute: false,
        requiresExplicitOwnerAuthorization: true,
        command: `curl -sS -X POST "${TELEGRAM_API}/bot\${A9_BOT_TOKEN}/deleteWebhook"`,
        alternative: '若第 1 步记录了旧 url 且业主需要恢复旧接收端，可在授权后用同一 setWebhook 命令把 url 改回旧值；不要删除或轮换 Worker secret，除非同时评估管理员/Bot 功能影响。',
        expected: '{"ok":true,"result":true,"description":"Webhook was deleted"}；随后 getWebhookInfo 的 url 为空。',
      },
    ],
    expected: EXPECTED,
    troubleshooting: TROUBLESHOOTING,
    references: [
      'backend/src/api.mjs:968-977（A9_TG_WEBHOOK_SECRET 缺失 503、X-Telegram-Bot-Api-Secret-Token 校验 401）',
      'backend/src/cf-worker.mjs:931-937（closed 只读模式拒绝非 GET/HEAD：405 PUBLIC_READ_ONLY）',
      'backend/src/api.mjs:968-1240（/api/telegram/webhook 处理、回复发送与 503 TELEGRAM_DELIVERY_FAILED）',
      'backend/src/cf-worker.mjs:116-123（routeNeedsChainState 对 webhook secret 的校验）',
      'operations/lib/config.mjs:40-47（launch.requiredSecrets 必需/可选名称）',
      'docs/83-D01-分阶段开放预检.md §7（密钥名称清单与注入边界）',
      'docs/88-D07-运营配置与Telegram执行单.md',
    ],
  };
  return plan;
}

function formatHuman(plan) {
  const lines = [];
  lines.push('A9 Telegram Webhook 只读计划（离线；不发起任何网络请求、不修改任何状态）');
  if (plan.generatedAt) lines.push(`生成时间: ${plan.generatedAt}`);
  lines.push(`目标 URL: ${plan.webhookUrl}`);
  lines.push('');
  lines.push('[本机环境变量检查：仅名称与 set/missing，不显示值]');
  for (const item of plan.env) lines.push(`  ${item.name}: ${item.state}`);
  lines.push('  （注意：本机环境存在不代表 Cloudflare Worker 已注入；Worker 侧以 wrangler secret list 的名称核对为准。）');
  lines.push('');
  lines.push('[前置条件]');
  for (const item of plan.preconditions) lines.push(`  - ${item}`);
  lines.push('');
  for (const step of plan.steps) {
    lines.push(`[${step.id}] ${step.title}${step.execute ? '' : '（不执行）'}`);
    if (step.requiresExplicitOwnerAuthorization) lines.push('  需要业主单独授权后才可手动执行');
    if (step.command) lines.push(`  命令（环境变量引用/占位符）: ${step.command}`);
    if (step.expected) lines.push(`  期望: ${step.expected}`);
    for (const note of step.notes || []) lines.push(`  注意: ${note}`);
    for (const action of step.actions || []) lines.push(`  - ${action}`);
    if (step.alternative) lines.push(`  替代: ${step.alternative}`);
    if (step.recordAs) lines.push(`  记录: ${step.recordAs}`);
    lines.push('');
  }
  lines.push('[期望响应摘要]');
  lines.push(`  getWebhookInfo -> ${JSON.stringify(plan.expected.getWebhookInfo)}`);
  lines.push(`  setWebhook     -> ${JSON.stringify(plan.expected.setWebhook)}`);
  lines.push(`  deleteWebhook  -> ${JSON.stringify(plan.expected.deleteWebhook)}`);
  lines.push('');
  lines.push('[排查]');
  for (const item of plan.troubleshooting) {
    lines.push(`  - ${item.symptom}`);
    lines.push(`    原因: ${item.likelyCause}`);
    lines.push(`    核对: ${item.check}`);
    lines.push(`    处理: ${item.fix}`);
  }
  lines.push('');
  lines.push('[参考]');
  for (const ref of plan.references) lines.push(`  - ${ref}`);
  lines.push('');
  lines.push('本工具未联网、未调用 Telegram、未执行 setWebhook/deleteWebhook、未读取或输出任何密钥值。');
  return lines.join('\n');
}

function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write([
      'Usage: node operations/telegram-webhook-plan.mjs [--json] [--help]',
      '',
      '默认打印 D-07 Telegram Webhook 的离线执行计划（getWebhookInfo / 授权后 setWebhook / 期望响应 / 排查 / 回退）。',
      '--json  输出机器可读计划（同样不联网、不回显密钥值）。',
      '本工具永远不发起网络请求；setWebhook/deleteWebhook 由业主在单独授权窗口手动执行。',
      '',
    ].join('\n'));
    return 0;
  }
  const plan = buildWebhookPlan({ env, nowIso: new Date().toISOString() });
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
  else process.stdout.write(formatHuman(plan) + '\n');
  return 0;
}

const invokedDirectly = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = main();
}
