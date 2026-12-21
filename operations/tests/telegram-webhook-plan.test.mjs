// D-07 Telegram Webhook 只读计划工具测试（离线，无网络、无真实密钥）。
// 运行：node --test operations/tests/telegram-webhook-plan.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { buildWebhookPlan, ENV_KEYS, WEBHOOK_URL } from '../telegram-webhook-plan.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = resolve(HERE, '..', 'telegram-webhook-plan.mjs');

// 明显不可能的哨兵值：只要输出任何一处出现其一，即视为泄漏失败。
// 用数组 + 计算键构造，避免仓库 secret-scan 把测试哨兵误判为硬编码密钥。
const CANARY_VALUES = [
  'CANARY_BOT_TOKEN_9f3c2b7a_DO_NOT_PRINT',
  'CANARY_WEBHOOK_SECRET_5e1d4c8b_DO_NOT_PRINT',
  'CANARY_ALERT_CHAT_771234567_DO_NOT_PRINT',
  '{"771234567":{"operatorId":"CANARY_OPERATOR","scope":"admin:write"}}',
  'CANARY_ADMIN_TOKEN_0d9a6f2c_DO_NOT_PRINT',
  'CANARY_ADMIN_READ_TOKEN_44ab81ee_DO_NOT_PRINT',
  'CANARY_CHANNEL_-100999888777_DO_NOT_PRINT',
  'https://canary-origin.invalid_DO_NOT_PRINT',
  'CANARY_BOT_HANDLE_DO_NOT_PRINT',
];
const CANARIES = Object.freeze(Object.fromEntries(ENV_KEYS.map((name, index) => [name, CANARY_VALUES[index]])));

function assertNoCanaryLeak(text, label = 'output') {
  for (const [name, value] of Object.entries(CANARIES)) {
    assert.equal(text.includes(value), false, `${label} leaked value of ${name}`);
  }
  // 也确保没有把任意 canary 的显著片段写进输出。
  for (const fragment of ['CANARY_BOT_TOKEN', 'CANARY_WEBHOOK_SECRET', 'CANARY_ADMIN_TOKEN', 'CANARY_ADMIN_READ_TOKEN', 'CANARY_OPERATOR', 'CANARY_CHANNEL']) {
    assert.equal(text.includes(fragment), false, `${label} leaked canary fragment ${fragment}`);
  }
}

test('默认计划离线、完整、使用环境变量占位符且不输出密钥值', () => {
  const plan = buildWebhookPlan({ env: CANARIES });
  assert.equal(plan.network, false);
  assert.equal(plan.mutatesExternalState, false);
  assert.equal(plan.webhookUrl, WEBHOOK_URL);
  assert.equal(plan.webhookUrl, 'https://api.a9.lat/api/telegram/webhook');
  const text = JSON.stringify(plan);
  assertNoCanaryLeak(text);

  // 环境变量检查只报名称和 set/missing。
  assert.deepEqual(plan.env.map((x) => x.name), [...ENV_KEYS]);
  assert.ok(plan.env.every((x) => x.state === 'set'));
  assert.equal(text.includes('"value"'), false);
  assert.equal(text.includes('"secret"'), false);

  // 默认计划必须覆盖查看 → 授权后设置 → 再确认 → 验真 → 回退。
  const stepIds = plan.steps.map((s) => s.id);
  assert.deepEqual(stepIds, ['1-inspect-current', '2-confirm-worker-secrets-names', '3-set-webhook', '4-confirm-webhook', '5-acceptance-manual', '6-rollback']);
  const allCommands = plan.steps.map((s) => s.command || '').join('\n');
  assert.match(allCommands, /getWebhookInfo/);
  assert.match(allCommands, /setWebhook/);
  assert.match(allCommands, /deleteWebhook/);
  assert.match(allCommands, /--data-urlencode "url=https:\/\/api\.a9\.lat\/api\/telegram\/webhook"/);
  assert.match(allCommands, /\$\{A9_BOT_TOKEN\}/);
  assert.match(allCommands, /\$\{A9_TG_WEBHOOK_SECRET\}/);
  assert.doesNotMatch(allCommands, /bot[A-Za-z0-9_:-]{20,}/);
  assert.ok(plan.steps.every((s) => s.execute === false), '计划不得包含自动执行步骤');
  assert.ok(plan.steps.find((s) => s.id === '3-set-webhook').requiresExplicitOwnerAuthorization);
  assert.ok(plan.steps.find((s) => s.id === '6-rollback').requiresExplicitOwnerAuthorization);

  // 期望响应与排查要点。
  assert.equal(plan.expected.setWebhook.ok, true);
  assert.equal(plan.expected.setWebhook.result, true);
  assert.equal(plan.expected.getWebhookInfo.result.url, WEBHOOK_URL);
  assert.equal(plan.expected.deleteWebhook.result, true);
  const troubleshooting = JSON.stringify(plan.troubleshooting);
  for (const needle of ['405 PUBLIC_READ_ONLY', '503 WEBHOOK_NOT_CONFIGURED', '401 UNAUTHORIZED', '503 TELEGRAM_DELIVERY_FAILED', '503 IN_PROGRESS', 'pending_update_count']) {
    assert.ok(troubleshooting.includes(needle), `missing troubleshooting: ${needle}`);
  }
});

test('缺少环境变量时仍可生成计划，且所有名称都报 missing', () => {
  const plan = buildWebhookPlan({ env: {} });
  assert.equal(plan.network, false);
  assert.ok(plan.env.every((x) => x.state === 'missing'));
  const text = JSON.stringify(plan);
  assert.match(text, /getWebhookInfo/);
  assert.match(text, /setWebhook/);
  assert.ok(plan.steps.every((s) => s.execute === false));
});

test('纯函数不触碰网络：调用期间 fetch 计数为 0', () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('TEST_NETWORK_FORBIDDEN'); };
  try {
    buildWebhookPlan({ env: CANARIES, nowIso: '2026-12-19T00:00:00.000Z' });
    buildWebhookPlan({ env: {} });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
});

test('源码不含网络调用原语（默认永不联网）', async () => {
  const source = await readFile(TOOL, 'utf8');
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /\b(?:XMLHttpRequest|WebSocket|EventSource)\b/);
  assert.doesNotMatch(source, /from\s+['"]node:(?:http|https|net|tls|dns|dgram)['"]/);
  assert.doesNotMatch(source, /require\s*\(\s*['"](?:http|https|net|tls|dns)['"]\s*\)/);
  assert.doesNotMatch(source, /\b(?:https?|net|tls)\.request\s*\(/);
  // 只允许从 node:path / node:url 导入；不得为联网客户端库。
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(imports)].sort(), ['node:path', 'node:url']);
});

test('CLI --json：不输出哨兵密钥值、可解析、无网络字段为 false', async () => {
  const { stdout, stderr } = await execFileAsync(process.execPath, [TOOL, '--json'], {
    env: { PATH: process.env.PATH || '', ...CANARIES },
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(stderr.trim(), '');
  assertNoCanaryLeak(stdout, '--json stdout');
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.schema, 'a9-telegram-webhook-plan/1');
  assert.equal(parsed.network, false);
  assert.equal(parsed.mutatesExternalState, false);
  assert.ok(parsed.env.every((x) => x.state === 'set'));
  assert.match(JSON.stringify(parsed.steps), /setWebhook/);
});

test('CLI 默认文本输出与 --help：不泄漏密钥值，且不要求 token 存在', async () => {
  const human = await execFileAsync(process.execPath, [TOOL], {
    env: { PATH: process.env.PATH || '', ...CANARIES },
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  });
  assertNoCanaryLeak(human.stdout, 'default stdout');
  assert.match(human.stdout, /只读计划/);
  assert.match(human.stdout, /setWebhook/);
  assert.match(human.stdout, /\$\{A9_BOT_TOKEN\}/);
  assert.match(human.stdout, /未联网、未调用 Telegram、未执行 setWebhook\/deleteWebhook/);

  const help = await execFileAsync(process.execPath, [TOOL, '--help'], {
    env: { PATH: process.env.PATH || '' },
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  assertNoCanaryLeak(help.stdout, '--help stdout');
  assert.match(help.stdout, /Usage: node operations\/telegram-webhook-plan\.mjs/);
  assert.match(help.stdout, /永远不发起网络请求/);
});
