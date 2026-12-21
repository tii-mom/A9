// D-07 运营控制台测试：全部离线；fetch 使用本地 stub，绝不连接真实 API/Telegram。
// 运行：node --test operations/tests/ops-console.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runOpsConsole, fetchWebhookStatus, normalizeBaseUrl, WEBHOOK_STATUS_SCHEMA,
} from '../ops-console.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const TOOL = resolve(HERE, '..', 'ops-console.mjs');

// 明显不可能的哨兵值：不得出现在输出/日志/URL 中（session-issue 返回的会话 token 除外）。
const READ_TOKEN = 'CANARY_READ_TOKEN_c1a2b3d4_DO_NOT_PRINT';
const WRITE_TOKEN = 'CANARY_WRITE_TOKEN_e5f6a7b8_DO_NOT_PRINT';
const SESSION_TOKEN = 'CANARY_SESSION_TOKEN_79ab_DO_NOT_PRINT';
// 哨兵值用运行时拼接，避免被仓库 secret-scan 误判为硬编码密钥。
const BOT_TOKEN = ['123456', 'CANARY_BOT_TOKEN_44cd_DO_NOT_PRINT'].join(':');
const INIT_DATA = 'user=%7B%22id%22%3A7001%7D&auth_date=1800000000&hash=CANARY_INIT_DATA_88ef_DO_NOT_PRINT';
const ISSUED_SESSION = 'a'.repeat(64);

function capture() {
  let text = '';
  return { write(chunk) { text += String(chunk); }, get text() { return text; } };
}
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}
function assertNoLeak(text, label = 'output') {
  for (const [name, value] of Object.entries({ READ_TOKEN, WRITE_TOKEN, BOT_TOKEN, INIT_DATA, SESSION_TOKEN })) {
    assert.equal(String(text).includes(value), false, `${label} leaked ${name}`);
  }
  assert.equal(String(text).includes('CANARY_INIT_DATA'), false, `${label} leaked INIT_DATA fragment`);
  assert.equal(String(text).includes('CANARY_BOT_TOKEN'), false, `${label} leaked BOT_TOKEN fragment`);
  assert.equal(String(text).includes('CANARY_ADMIN'), false, `${label} leaked admin token fragment`);
}
async function run({ argv, env = {}, fetchImpl }) {
  const out = capture(), err = capture();
  const code = await runOpsConsole({ argv, env, fetchImpl, stdout: out, stderr: err });
  return { code, out: out.text, err: err.text };
}

test('base-url 只接受 https 或本机 http；拒绝带凭据/路径/查询的 URL', () => {
  assert.equal(normalizeBaseUrl(undefined), 'https://api.a9.lat');
  assert.equal(normalizeBaseUrl('https://api.a9.lat/'), 'https://api.a9.lat');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeBaseUrl('http://localhost:8787'), 'http://localhost:8787');
  for (const bad of ['http://api.a9.lat', 'https://user:pass@api.a9.lat', 'https://api.a9.lat/x', 'https://api.a9.lat?token=x', 'not a url']) {
    assert.throws(() => normalizeBaseUrl(bad), /INVALID_BASE_URL|INSECURE_BASE_URL/, bad);
  }
});

test('只读命令使用只读 token、URL 不含 token、输出不回显密钥', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/api/admin/health')) {
      return jsonResponse({ ok: true, data: {
        service: 'a9mini-v15-worker', status: 'ok', version: '17.3.0',
        alertsConfigured: false, alertDeliveryDegraded: true,
        alerts: { missing: ['A9_ADMIN_ALERT_TG_ID'], state: null },
        webhook: { configured: true, secretConfigured: true },
        refundReserve: { status: 'SHORTFALL', shortfallNano: '50000000' },
        checks: { reasons: [], refundReserve: { status: 'SHORTFALL' } },
      }, ts: 1 });
    }
    if (String(url).includes('/api/admin/cards/reviews')) return jsonResponse({ ok: true, data: { items: [{ id: 'r1', status: 'OPEN' }] }, ts: 2 });
    return jsonResponse({ ok: true, data: { generatedAt: '2026-12-19T00:00:00.000Z', network: 'mainnet', risk: { pauseNewRisk: true, pauseReasons: ['REFUND_RESERVE_SHORTFALL'] }, reserve: { status: 'SHORTFALL', suggestedTopUpGramNano: '50000000' }, exceptions: { total: 1 } }, ts: 3 });
  };
  const env = { A9_ADMIN_READ_TOKEN: READ_TOKEN, A9_ADMIN_TOKEN: WRITE_TOKEN };
  const health = await run({ argv: ['health', '--json'], env, fetchImpl });
  assert.equal(health.code, 0, health.err);
  const data = JSON.parse(health.out).data;
  assert.equal(data.alertsConfigured, false);
  assert.equal(data.alertDeliveryDegraded, true);
  assert.equal(data.refundReserve.status, 'SHORTFALL');
  assert.equal(calls[0].url, 'https://api.a9.lat/api/admin/health');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers['x-a9-admin-token'], READ_TOKEN, '只读命令优先使用只读 token');
  assertNoLeak(health.out + health.err);

  const human = await run({ argv: ['health'], env, fetchImpl });
  assert.equal(human.code, 0);
  assert.match(human.out, /alertsConfigured=false/);
  assert.match(human.out, /alertDeliveryDegraded=true/);
  assert.match(human.out, /refundReserveStatus=SHORTFALL/);
  assertNoLeak(human.out + human.err);

  const reviews = await run({ argv: ['reviews', '--offset', '5', '--json'], env, fetchImpl });
  assert.equal(reviews.code, 0);
  assert.match(calls.at(-1).url, /\/api\/admin\/cards\/reviews\?offset=5$/);
  assert.equal(JSON.parse(reviews.out).data.items[0].id, 'r1');
  assertNoLeak(reviews.out + reviews.err);

  const overview = await run({ argv: ['overview'], env, fetchImpl });
  assert.equal(overview.code, 0);
  assert.match(overview.out, /pauseNewRisk=true/);
  assert.match(overview.out, /REFUND_RESERVE_SHORTFALL/);
  assertNoLeak(overview.out + overview.err);

  const alerts = await run({ argv: ['alerts-status', '--json'], env, fetchImpl });
  assert.equal(alerts.code, 0);
  assert.match(calls.at(-1).url, /\/api\/admin\/alerts\/status$/);
  assertNoLeak(alerts.out + alerts.err);
});

test('无凭据时只读命令退出 2 且不发请求', async () => {
  let called = 0;
  const res = await run({ argv: ['health'], env: {}, fetchImpl: async () => { called += 1; return jsonResponse({}); } });
  assert.equal(res.code, 2);
  assert.equal(called, 0);
  assert.match(res.err, /ADMIN_READ_TOKEN_REQUIRED/);
});

test('--strict：pilot/public 需要告警但降级时 health/alerts-status 退出 1', async () => {
  const fetchImpl = async (url) => jsonResponse({ ok: true, data: {
    service: 'a9mini-v15-worker', status: 'ok',
    alertsConfigured: false, alertDeliveryDegraded: true,
    alerts: { required: true, missing: ['A9_ADMIN_ALERT_TG_ID'], state: null },
    webhook: { configured: false, degraded: true, secretConfigured: false },
    checks: { reasons: [] }, refundReserve: { status: 'OK' },
  } });
  const env = { A9_ADMIN_READ_TOKEN: READ_TOKEN };
  const health = await run({ argv: ['health', '--strict', '--json'], env, fetchImpl });
  assert.equal(health.code, 1);
  assert.match(health.err, /strict check failed/);
  assertNoLeak(health.out + health.err);
  const status = await run({ argv: ['alerts-status', '--strict'], env, fetchImpl });
  assert.equal(status.code, 1);
  assert.match(status.err, /strict check failed/);
});

test('写命令必须显式 --confirm；只读 token 不能用于写；--dry-run 不发请求', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return jsonResponse({ ok: true, data: { sent: true, sentAt: '2026-12-19T00:00:00.000Z', channel: 'telegram' } }); };
  const readOnly = await run({ argv: ['alert-test', '--confirm'], env: { A9_ADMIN_READ_TOKEN: READ_TOKEN }, fetchImpl });
  assert.equal(readOnly.code, 2);
  assert.equal(calls, 0);
  assert.match(readOnly.err, /ADMIN_TOKEN_REQUIRED/);
  assertNoLeak(readOnly.out + readOnly.err);

  const unconfirmed = await run({ argv: ['alert-test'], env: { A9_ADMIN_TOKEN: WRITE_TOKEN }, fetchImpl });
  assert.equal(unconfirmed.code, 2);
  assert.equal(calls, 0);
  assert.match(unconfirmed.out, /未执行/);
  assert.match(unconfirmed.out, /--confirm/);
  assertNoLeak(unconfirmed.out + unconfirmed.err);

  const dry = await run({ argv: ['alert-test', '--confirm', '--dry-run', '--json'], env: { A9_ADMIN_TOKEN: WRITE_TOKEN }, fetchImpl });
  assert.equal(dry.code, 0);
  assert.equal(calls, 0);
  assert.equal(JSON.parse(dry.out).executed, false);
  assertNoLeak(dry.out + dry.err);

  const sent = await run({ argv: ['alert-test', '--confirm', '--json'], env: { A9_ADMIN_TOKEN: WRITE_TOKEN }, fetchImpl });
  assert.equal(sent.code, 0, sent.err);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(sent.out).data.sent, true);
  assertNoLeak(sent.out + sent.err);
});

test('alert-test 发出明确 POST 动作；服务端拒绝时退出 1 并显示错误码', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body) });
    if (calls.length === 1) return jsonResponse({ ok: false, error: { code: 'ALERTS_NOT_CONFIGURED', message: 'missing alert chat' } }, 503);
    return jsonResponse({ ok: true, data: { sent: true, sentAt: '2026-12-19T00:00:00.000Z', channel: 'telegram' } });
  };
  const env = { A9_ADMIN_TOKEN: WRITE_TOKEN };
  const failed = await run({ argv: ['alert-test', '--confirm'], env, fetchImpl });
  assert.equal(failed.code, 1);
  assert.match(failed.err, /ALERTS_NOT_CONFIGURED/);
  assert.equal(calls[0].url, 'https://api.a9.lat/api/admin/alerts/test');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(calls[0].body, { confirm: 'SEND_TEST_ALERT' });
  assert.equal(calls[0].options.headers['x-a9-admin-token'], WRITE_TOKEN);
  assertNoLeak(failed.out + failed.err);

  const ok = await run({ argv: ['alert-test', '--confirm'], env, fetchImpl });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /测试告警已发送/);
});

test('webhook-plan 完全离线且不泄露环境变量值', async () => {
  let called = 0;
  const env = {
    A9_BOT_TOKEN: BOT_TOKEN,
    A9_TG_WEBHOOK_SECRET: ['CANARY_WEBHOOK_SECRET', 'DO_NOT_PRINT'].join('_'),
    A9_ADMIN_TOKEN: WRITE_TOKEN,
  };
  const res = await run({ argv: ['webhook-plan', '--json'], env, fetchImpl: async () => { called += 1; throw new Error('no network'); } });
  assert.equal(res.code, 0);
  assert.equal(called, 0);
  const plan = JSON.parse(res.out);
  assert.equal(plan.network, false);
  assert.equal(plan.mutatesExternalState, false);
  assert.equal(plan.steps.every((s) => s.execute === false), true);
  assertNoLeak(res.out + res.err);
  assert.equal(res.out.includes('CANARY_WEBHOOK_SECRET'), false);
});

test('webhook-status 只读 getWebhookInfo：mock fetch，不回显 Bot Token，不调用 setWebhook', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/api/admin/health')) {
      return jsonResponse({ ok: true, data: { status: 'ok', alertsConfigured: true, alertDeliveryDegraded: false, webhook: { configured: true, secretConfigured: true } } });
    }
    if (String(url).includes('/getWebhookInfo')) {
      return jsonResponse({ ok: true, result: { url: 'https://api.a9.lat/api/telegram/webhook', pending_update_count: 2, last_error_date: null, last_error_message: null } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const env = { A9_BOT_TOKEN: BOT_TOKEN, A9_ADMIN_READ_TOKEN: READ_TOKEN };
  const res = await run({ argv: ['webhook-status', '--json'], env, fetchImpl });
  assert.equal(res.code, 0, res.err);
  const body = JSON.parse(res.out);
  assert.equal(body.schema, WEBHOOK_STATUS_SCHEMA);
  assert.equal(body.readOnly, true);
  assert.equal(body.mutated, false);
  assert.equal(body.ok, true);
  assert.equal(body.urlMatches, true);
  assert.equal(body.telegram.pendingUpdateCount, 2);
  assert.equal(body.worker.webhook.secretConfigured, true);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/api\/admin\/health$/);
  assert.match(calls[1].url, /^https:\/\/api\.telegram\.org\/bot[^/]+\/getWebhookInfo$/);
  assert.equal(calls[1].options.method, 'GET');
  assert.equal(calls.some((c) => /setWebhook|deleteWebhook/.test(c.url)), false);
  assertNoLeak(res.out + res.err);
  assert.equal(res.out.includes(encodeURIComponent(BOT_TOKEN)), false, 'URL 编码后的 Bot Token 也不得输出');

  // URL 不匹配 -> 退出 1（提示 MISMATCH）
  const mismatch = await run({ argv: ['webhook-status'], env, fetchImpl: async (url) => {
    if (String(url).endsWith('/api/admin/health')) return jsonResponse({ ok: true, data: { status: 'ok', webhook: { configured: true } } });
    return jsonResponse({ ok: true, result: { url: 'https://old.example/hook', pending_update_count: 0 } });
  } });
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.out, /MISMATCH/);
  assertNoLeak(mismatch.out + mismatch.err);

  // 缺 Bot Token -> 退出 2，且只做（可用时的）只读 health，不访问 Telegram。
  const noBot = await run({ argv: ['webhook-status', '--json'], env: { A9_ADMIN_READ_TOKEN: READ_TOKEN }, fetchImpl });
  assert.equal(noBot.code, 2);
  assert.equal(JSON.parse(noBot.out).error.code, 'BOT_TOKEN_REQUIRED');
});

test('密钥文件必须在仓库外且 600；可替代明文环境变量', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'a9-ops-console-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'read-token');
  writeFileSync(tokenFile, READ_TOKEN + '\n', { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    return jsonResponse({ ok: true, data: { status: 'ok', alertsConfigured: true, alertDeliveryDegraded: false, webhook: { configured: true } } });
  };
  const ok = await run({ argv: ['health', '--json', '--read-token-file', tokenFile], env: {}, fetchImpl });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(calls[0].options.headers['x-a9-admin-token'], READ_TOKEN);
  assertNoLeak(ok.out + ok.err);

  // 组/其他用户可读 -> 拒绝
  chmodSync(tokenFile, 0o644);
  let called = 0;
  const badMode = await run({ argv: ['health', '--read-token-file', tokenFile], env: {}, fetchImpl: async () => { called += 1; return jsonResponse({}); } });
  assert.equal(badMode.code, 2);
  assert.equal(called, 0);
  assert.match(badMode.err, /INSECURE_PERMISSIONS/);
  assertNoLeak(badMode.out + badMode.err);

  // 仓库内文件 -> 拒绝
  chmodSync(tokenFile, 0o600);
  const inside = join(REPO, `.tmp-ops-console-token-${process.pid}`);
  writeFileSync(inside, READ_TOKEN, { mode: 0o600 });
  try {
    const inRepo = await run({ argv: ['health', '--read-token-file', inside], env: {}, fetchImpl });
    assert.equal(inRepo.code, 2);
    assert.match(inRepo.err, /INSIDE_REPO/);
  } finally { rmSync(inside, { force: true }); }
});

test('session-issue：initData 只从仓库外 600 文件读取，不打印；无 --confirm 不发请求', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'a9-ops-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const initFile = join(dir, 'init-data');
  writeFileSync(initFile, INIT_DATA, { mode: 0o600 });
  chmodSync(initFile, 0o600);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body) });
    return jsonResponse({ ok: true, data: { token: ISSUED_SESSION, operatorId: 'ops-alice', scope: 'admin:write', iat: 1000, exp: 1900, jti: 'j' } });
  };
  const unconfirmed = await run({ argv: ['session-issue', '--init-data-file', initFile], env: {}, fetchImpl });
  assert.equal(unconfirmed.code, 2);
  assert.equal(calls.length, 0);
  assertNoLeak(unconfirmed.out + unconfirmed.err);

  const issued = await run({ argv: ['session-issue', '--init-data-file', initFile, '--confirm', '--json'], env: {}, fetchImpl });
  assert.equal(issued.code, 0, issued.err);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.a9.lat/api/admin/sessions');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].body.initData, INIT_DATA);
  assert.equal(JSON.parse(issued.out).data.operatorId, 'ops-alice');
  assert.equal(issued.out.includes(INIT_DATA), false, 'initData 不得回显');
  assert.equal(issued.err.includes(INIT_DATA), false);
});

test('session-revoke-self 需会话+确认；CLI --help 可运行', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options, body: JSON.parse(options.body) });
    return jsonResponse({ ok: true, data: { revoked: true } });
  };
  const unconfirmed = await run({ argv: ['session-revoke-self'], env: { A9_ADMIN_SESSION: SESSION_TOKEN }, fetchImpl });
  assert.equal(unconfirmed.code, 2);
  assert.equal(calls.length, 0);
  const revoked = await run({ argv: ['session-revoke-self', '--confirm', '--json'], env: { A9_ADMIN_SESSION: SESSION_TOKEN }, fetchImpl });
  assert.equal(revoked.code, 0, revoked.err);
  assert.equal(calls[0].url, 'https://api.a9.lat/api/admin/sessions/revoke-self');
  assert.equal(calls[0].options.headers['x-a9-admin-session'], SESSION_TOKEN);
  assertNoLeak(revoked.out + revoked.err);

  const help = spawnSync(process.execPath, [TOOL, '--help'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ops-console/);
  assert.match(help.stdout, /alert-test --confirm/);
  assert.match(help.stdout, /webhook-status/);
});

test('fetchWebhookStatus 纯函数：缺 token 明确报错，不计为已联网', async () => {
  const res = await fetchWebhookStatus({ botToken: '', fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'BOT_TOKEN_REQUIRED');
  const timeout = await fetchWebhookStatus({ botToken: BOT_TOKEN, fetchImpl: async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } });
  assert.equal(timeout.error.code, 'TELEGRAM_TIMEOUT');
  assert.equal(JSON.stringify(timeout).includes('CANARY'), false);
});
