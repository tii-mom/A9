// D-07：管理入口/健康可见性、告警哨兵新增状态（退款准备金/账本异常/未配置不再静默）、
// 手动测试告警端点（仅 mock broadcaster，不联网、不发真实 Telegram）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { runAdminAlertSentinel } from '../src/cf-worker.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import {
  buildOperationsReadiness, buildReadiness, evaluateRefundReserveState, summarizeAdminAlertState,
} from '../src/readiness.mjs';
import {
  createSqliteD1, createMigratedSqliteD1, FRESH_SCHEMA, TEST_BOT_TOKEN,
} from './helpers/test-env.mjs';

const ORIGIN = 'https://app.a9.lat';
const NOW = 1800000000;
const READ_TOKEN = 'read-token-fixture';
const WRITE_TOKEN = 'write-token-fixture';
const ALLOWLIST = JSON.stringify({ '111000001': { operatorId: 'ops-alice', scope: 'admin:write' } });

function baseEnv(extra = {}) {
  return {
    A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: ORIGIN, A9_PILOT_MODE: 'public',
    A9_PUBLIC_READ_ONLY: '0', A9_PRESALE_OPEN: '1',
    A9_ADMIN_TOKEN: WRITE_TOKEN, A9_ADMIN_READ_TOKEN: READ_TOKEN, A9_ADMIN_OPERATORS: ALLOWLIST,
    A9_BOT_TOKEN: TEST_BOT_TOKEN, ...extra,
  };
}

function adminFixture({ env = baseEnv(), broadcaster = null, healthChecker = null } = {}) {
  const db = createSqliteD1(FRESH_SCHEMA);
  const route = createApiRouter({
    env,
    identityStore: new D1IdentityStore({ db }),
    socialStore: new D1SocialStore({ db }),
    broadcaster,
    ...(healthChecker ? { healthChecker } : {}),
  });
  const request = (method, pathname, { headers = {}, body = null } = {}) => route({
    method, pathname, query: {}, body, nowSec: NOW, origin: ORIGIN,
    headers: { 'cf-connecting-ip': '203.0.113.9', ...headers },
  });
  return { db, env, request };
}

test('Operations readiness: pilot/public 缺告警配置显式降级；closed 不要求；不泄露值', () => {
  const pilotMissing = buildOperationsReadiness({ A9_LIVE_FUNDS_ENABLED: '1', A9_LAUNCH_STAGE: 'pilot', A9_PUBLIC_READ_ONLY: '0' });
  assert.equal(pilotMissing.required, true);
  assert.equal(pilotMissing.alertsConfigured, false);
  assert.equal(pilotMissing.alertDeliveryDegraded, true);
  assert.deepEqual(pilotMissing.alerts.missing, ['A9_ADMIN_ALERT_TG_ID', 'A9_BOT_TOKEN']);
  assert.equal(pilotMissing.webhook.configured, false);
  assert.deepEqual(pilotMissing.webhook.missing, ['A9_TG_WEBHOOK_SECRET', 'A9_BOT_TOKEN']);

  const pilotReady = buildOperationsReadiness({
    A9_LIVE_FUNDS_ENABLED: '1', A9_LAUNCH_STAGE: 'pilot',
    A9_ADMIN_ALERT_TG_ID: '12345', A9_BOT_TOKEN: 'bot', A9_TG_WEBHOOK_SECRET: 'whsec',
  });
  assert.equal(pilotReady.alertsConfigured, true);
  assert.equal(pilotReady.alertDeliveryDegraded, false);
  assert.equal(pilotReady.webhook.configured, true);
  assert.equal(pilotReady.webhook.degraded, false);

  const closed = buildOperationsReadiness({ A9_LIVE_FUNDS_ENABLED: '0', A9_LAUNCH_STAGE: 'closed', A9_PUBLIC_READ_ONLY: '1' });
  assert.equal(closed.required, false);
  assert.equal(closed.alertsConfigured, false);
  assert.equal(closed.alertDeliveryDegraded, false, 'closed 阶段不要求告警，不报告降级');
});

test('Refund reserve / alert state summarizers never treat legacy heartbeat fields as healthy', () => {
  assert.deepEqual(evaluateRefundReserveState(null), { status: 'UNKNOWN', observed: false, ok: null, shortfallNano: null, coverage: 'UNKNOWN' });
  assert.equal(evaluateRefundReserveState({ ok: true, gramAvailableNano: '1', a9AvailableRaw: '1' }).status, 'UNKNOWN',
    '旧心跳没有 refundReserve* 字段 -> UNKNOWN，绝不当成健康');
  const shortfall = evaluateRefundReserveState({
    ok: false, refundReserveOk: false, refundReserveStatus: 'SHORTFALL', refundReserveShortfallNano: '50000000',
  });
  assert.equal(shortfall.status, 'SHORTFALL');
  assert.equal(shortfall.ok, false);
  assert.equal(shortfall.shortfallNano, '50000000');
  const gasFloor = evaluateRefundReserveState({ refundReserveStatus: 'GAS_FLOOR_LOW', refundReserveShortfallNano: '0' });
  assert.equal(gasFloor.status, 'GAS_FLOOR_LOW');
  assert.equal(gasFloor.ok, false);
  const healthy = evaluateRefundReserveState({
    refundReserveOk: true, refundReserveStatus: 'OK', refundReserveShortfallNano: '0', refundReserveCoverage: 'COVERED',
  });
  assert.equal(healthy.status, 'OK');
  assert.equal(healthy.ok, true);

  const summary = summarizeAdminAlertState([
    { status: 'FIRING', last_sent_at: 100, detail_json: '{"deliveryClaim":"x","until":50}' },
    { status: 'OK', last_sent_at: 200, detail_json: '{"deliveryClaim":"y","until":999}' },
    { status: 'OK', last_sent_at: 50, detail_json: null },
  ], 100);
  assert.deepEqual(summary, { firing: 1, lastSentAt: 200, stuckClaims: 1 });
});

test('buildReadiness exposes alerts/webhook/refundReserve without changing ready semantics', () => {
  const heartbeats = [{
    role: 'payout_daemon', network: 'testnet', lastSeenAt: NOW - 5,
    meta: { status: 'ok', executeLive: true, inventory: { presale: {
      ok: false, reason: 'LOW_REFUND_RESERVE', refundReserveOk: false,
      refundReserveStatus: 'SHORTFALL', refundReserveShortfallNano: '1',
    } } },
  }];
  const checks = buildReadiness({
    env: { A9_NETWORK: 'testnet', A9_PROTOCOL_VERSION: 'v17', A9_PRESALE_OPEN: '1' },
    ps: { dataAvailable: true, currentRoundId: 1, syncedAt: NOW * 1000 },
    dbOk: true, dbBound: true, heartbeats, nowSec: NOW,
  });
  assert.equal(checks.refundReserve.status, 'SHORTFALL');
  assert.equal(checks.alertsConfigured, false);
  assert.equal(checks.alertDeliveryDegraded, true);
  assert.equal(checks.webhook.configured, false);
  assert.equal(checks.ready, false); // due to runner requirements in phase funds, not alerts
  assert.ok(!checks.reasons.includes('ALERTS_NOT_CONFIGURED'), '告警未配置不进入 ready reasons（避免锁死恢复）');
});

test('GET /api/admin/health 与 /api/admin/alerts/status 显式暴露告警/Webhook/准备金状态', async () => {
  const broadcaster = { sendAdminAlert: async () => ({ sent: true }) };
  const healthChecker = async () => ({
    ok: true, ready: true, reasons: [], alertsConfigured: false, alertDeliveryDegraded: true,
    alerts: { missing: ['A9_ADMIN_ALERT_TG_ID', 'A9_BOT_TOKEN'] },
    webhook: { configured: false, secretConfigured: false, botTokenConfigured: true, missing: ['A9_TG_WEBHOOK_SECRET'], path: '/api/telegram/webhook' },
    refundReserve: { status: 'SHORTFALL', observed: true, ok: false, shortfallNano: '123' },
  });
  const { db, request } = adminFixture({ broadcaster, healthChecker });
  const auth = { 'x-a9-admin-token': READ_TOKEN };
  const health = await request('GET', '/api/admin/health', { headers: auth });
  assert.equal(health.status, 200);
  assert.equal(health.body.data.alertsConfigured, false);
  assert.equal(health.body.data.alertDeliveryDegraded, true);
  assert.equal(health.body.data.webhook.secretConfigured, false);
  assert.equal(health.body.data.refundReserve.status, 'SHORTFALL');
  assert.equal(health.body.data.refundReserve.shortfallNano, '123');
  assert.equal(health.body.data.checks.refundReserve.status, 'SHORTFALL');

  const status = await request('GET', '/api/admin/alerts/status', { headers: auth });
  assert.equal(status.status, 200);
  assert.equal(status.body.data.alertsConfigured, false);
  assert.equal(status.body.data.alertDeliveryDegraded, true);
  assert.deepEqual(status.body.data.alerts.missing, ['A9_ADMIN_ALERT_TG_ID']);
  assert.equal(status.body.data.webhook.secretConfigured, false);

  // 过期 deliveryClaim（发送卡住/未落盘）也视为投递降级。
  await db.prepare(`INSERT INTO admin_alert_state(alert_key,status,last_sent_at,last_recovered_at,detail_json,updated_at)
    VALUES('stuck','FIRING',0,0,?,?)`).bind(JSON.stringify({ deliveryClaim: 'x', until: NOW - 5 }), NOW).run();
  const degraded = await request('GET', '/api/admin/alerts/status', { headers: auth });
  assert.equal(degraded.body.data.alertDeliveryDegraded, true);
  assert.equal(degraded.body.data.alerts.state.stuckClaims, 1);
  assert.equal(degraded.body.data.alerts.state.firing, 1);

  const unauth = await request('GET', '/api/admin/health');
  assert.equal(unauth.status, 401);
});

test('closed 阶段 alerts/status 显示 required=false 且不误报降级', async () => {
  const { request } = adminFixture({ env: baseEnv({ A9_PRESALE_OPEN: '0', A9_PUBLIC_READ_ONLY: '1', A9_LIVE_FUNDS_ENABLED: '0', A9_LAUNCH_STAGE: 'closed' }) });
  const res = await request('GET', '/api/admin/alerts/status', { headers: { 'x-a9-admin-token': READ_TOKEN } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.alerts.required, false);
  assert.equal(res.body.data.alertsConfigured, false);
  assert.equal(res.body.data.alertDeliveryDegraded, false);
  assert.equal(res.body.data.webhook.degraded, false);
});

test('POST /api/admin/alerts/test：需写权限+显式确认+配置；失败不消费状态；成功只发一条测试告警', async () => {
  const calls = [];
  let response = { sent: true };
  const broadcaster = { sendAdminAlert: async (payload) => { calls.push(payload); return response; } };
  const { db, request } = adminFixture({ env: baseEnv({ A9_ADMIN_ALERT_TG_ID: '12345' }), broadcaster });
  const write = { 'x-a9-admin-token': WRITE_TOKEN };
  const read = { 'x-a9-admin-token': READ_TOKEN };
  const confirmBody = { confirm: 'SEND_TEST_ALERT' };

  assert.equal((await request('POST', '/api/admin/alerts/test', { body: confirmBody })).status, 401);
  assert.equal((await request('POST', '/api/admin/alerts/test', { body: confirmBody, headers: read })).status, 401,
    '只读 token 不能发送测试告警');
  const noConfirm = await request('POST', '/api/admin/alerts/test', { body: {}, headers: write });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(calls.length, 0);

  // 未配置 chat id 的环境：显式 503，不静默成功。
  const missing = adminFixture({ env: baseEnv(), broadcaster });
  const notConfigured = await missing.request('POST', '/api/admin/alerts/test', { body: confirmBody, headers: write });
  assert.equal(notConfigured.status, 503);
  assert.equal(notConfigured.body.error.code, 'ALERTS_NOT_CONFIGURED');

  // 发送失败：502，不写入/消费任何告警状态。
  response = { sent: false, reason: 'SEND_FAILED' };
  const failed = await request('POST', '/api/admin/alerts/test', { body: confirmBody, headers: write });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error.code, 'ALERT_DELIVERY_FAILED');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM admin_alert_state').first()).n, 0);
  assert.equal(calls.length, 1);

  response = { sent: true };
  const okRes = await request('POST', '/api/admin/alerts/test', { body: confirmBody, headers: write });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.data.sent, true);
  assert.equal(okRes.body.data.channel, 'telegram');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].chatId, '12345');
  assert.match(calls[1].text, /测试告警/);
  assert.match(calls[1].text, /emergency-backdoor/, '静态写后门操作者应被审计/标注');
  assert.doesNotMatch(calls[1].text, new RegExp(WRITE_TOKEN));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM admin_alert_state').first()).n, 0);
  const audit = await db.prepare("SELECT * FROM admin_audit_logs WHERE path = '/api/admin/alerts/test' AND status_code = 200").all();
  assert.ok(audit.results.length >= 1, '手动测试告警需落管理审计');
});

test('告警哨兵：退款准备金不足/恢复；旧心跳缺字段不误报；账本异常/清零', async () => {
  const db = await createMigratedSqliteD1();
  const env = { A9_NETWORK: 'testnet', A9_ADMIN_ALERT_TG_ID: 'offline', A9_PRESALE_OPEN: '1' };
  const messages = [];
  const broadcaster = { sendAdminAlert: async ({ text }) => { messages.push(text); return { sent: true }; } };
  const beat = (offset, payload) => db.prepare(`INSERT OR REPLACE INTO runner_heartbeats VALUES ('fixture','payout_daemon','testnet',?,?)`)
    .bind(NOW + offset, JSON.stringify({ status: 'ok', executeLive: true, inventory: { presale: payload } })).run();
  const inspect = async (offset) => {
    const report = await runAdminAlertSentinel({ db, env, broadcaster, nowSec: NOW + offset });
    return Object.fromEntries(report.results.map((r) => [r.alertKey, r.action]));
  };
  const healthyBase = { gramAvailableNano: '9000000000', a9AvailableRaw: '999999999999999' };

  // 新版心跳报告准备金不足 -> refund_reserve fired
  await beat(0, {
    ...healthyBase, ok: false, reason: 'LOW_REFUND_RESERVE',
    refundReserveOk: false, refundReserveStatus: 'SHORTFALL', refundReserveCoverage: 'SHORTFALL',
    refundReserveShortfallNano: '50000000', refundReserveRequiredNano: '1500000000',
  });
  let result = await inspect(0);
  assert.equal(result.refund_reserve, 'fired');
  assert.ok(messages.some((m) => m.includes('退款准备金不足') && m.includes('50000000')));
  assert.equal(result.ledger_anomaly, 'ok');

  // 准备金恢复 -> recovered
  await beat(60, {
    ...healthyBase, ok: true, refundReserveOk: true, refundReserveStatus: 'OK',
    refundReserveCoverage: 'COVERED', refundReserveShortfallNano: '0',
  });
  result = await inspect(60);
  assert.equal(result.refund_reserve, 'recovered');
  assert.ok(messages.some((m) => m.includes('退款准备金已恢复充足')));

  // 旧心跳（无 refundReserve* 字段）：不得出现 refund_reserve 判定（视为未知，不误报健康/故障）
  await beat(120, { ...healthyBase, ok: true });
  result = await inspect(120);
  assert.equal(result.refund_reserve, undefined);

  // 账本异常：未处置入账异常见 ledger_anomaly fired；清零后 recovered
  await db.prepare("INSERT INTO presale_inbound_txs(tx_hash,value_nano,decision,created_at) VALUES('anom-d07','1','ANOMALY',?)").bind(NOW).run();
  result = await inspect(180);
  assert.equal(result.ledger_anomaly, 'fired');
  assert.ok(messages.some((m) => m.includes('账本存在未处置异常') && m.includes('入账异常 1 笔')));
  await db.prepare("UPDATE presale_inbound_txs SET anomaly_status = 'CLOSED_NO_REFUND' WHERE tx_hash = 'anom-d07'").run();
  result = await inspect(240);
  assert.equal(result.ledger_anomaly, 'recovered');
  assert.ok(messages.some((m) => m.includes('未处置账本异常已清零')));
});

test('告警哨兵：缺 A9_ADMIN_ALERT_TG_ID 不再静默，返回 ADMIN_ALERT_NOT_CONFIGURED 与缺失名称', async () => {
  const db = await createMigratedSqliteD1();
  const messages = [];
  const broadcaster = { sendAdminAlert: async ({ text }) => { messages.push(text); return { sent: true }; } };
  const report = await runAdminAlertSentinel({ db, env: { A9_NETWORK: 'testnet', A9_PRESALE_OPEN: '1' }, broadcaster, nowSec: NOW });
  assert.equal(report.skipped, true);
  assert.equal(report.reason, 'ADMIN_ALERT_NOT_CONFIGURED');
  assert.deepEqual(report.missing, ['A9_ADMIN_ALERT_TG_ID', 'A9_BOT_TOKEN']);
  assert.equal(messages.length, 0);
  assert.equal(JSON.stringify(report).includes('offline'), false);
});

test('新增退款准备金告警发送失败时回滚、不消费状态，下一次 tick 可重试', async () => {
  const db = await createMigratedSqliteD1();
  const env = { A9_NETWORK: 'testnet', A9_ADMIN_ALERT_TG_ID: 'offline', A9_PRESALE_OPEN: '1' };
  await db.prepare(`INSERT INTO runner_heartbeats VALUES ('fixture','payout_daemon','testnet',?,?)`).bind(NOW, JSON.stringify({
    status: 'ok', executeLive: true, inventory: { presale: {
      gramAvailableNano: '9000000000', a9AvailableRaw: '999999999999999', ok: false, reason: 'LOW_REFUND_RESERVE',
      refundReserveOk: false, refundReserveStatus: 'SHORTFALL', refundReserveShortfallNano: '50000000',
    } },
  })).run();
  let fail = true;
  const sent = [];
  const broadcaster = { sendAdminAlert: async ({ text }) => { if (fail) throw Error('offline-transport'); sent.push(text); return { sent: true }; } };
  const first = await runAdminAlertSentinel({ db, env, broadcaster, nowSec: NOW });
  assert.equal(first.results.find((r) => r.alertKey === 'refund_reserve')?.action, 'send_failed_rolled_back');
  const row = await db.prepare("SELECT status,last_sent_at FROM admin_alert_state WHERE alert_key='refund_reserve'").first();
  assert.deepEqual({ status: row.status, lastSentAt: Number(row.last_sent_at) }, { status: 'OK', lastSentAt: 0 },
    '发送失败不得消费告警窗口');
  fail = false;
  const second = await runAdminAlertSentinel({ db, env, broadcaster, nowSec: NOW + 1 });
  assert.equal(second.results.find((r) => r.alertKey === 'refund_reserve')?.action, 'fired');
  assert.ok(sent.some((m) => m.includes('退款准备金不足')));
  const row2 = await db.prepare("SELECT status,last_sent_at FROM admin_alert_state WHERE alert_key='refund_reserve'").first();
  assert.equal(row2.status, 'FIRING');
  assert.equal(Number(row2.last_sent_at), NOW + 1);
});

test('both health surfaces agree on runtime versions and separate recovery from stuck delivery',async()=>{
  for(const stuckClaims of [0,1]){
    const state={stuckClaims};
    const healthChecker=async()=>({ok:true,ready:true,protocolVersion:'v17.5',publicReady:true,
      alertsConfigured:true,alertDeliveryDegraded:false,alerts:{state}});
    const {request}=adminFixture({healthChecker});
    const pub=(await request('GET','/api/health')).body.data;
    const adm=(await request('GET','/api/admin/health',{headers:{'x-a9-admin-token':READ_TOKEN}})).body.data;
    for(const data of [pub,adm]){
      assert.equal(data.ready,true);
      assert.equal(data.version,'17.5.0');
      for(const row of [data,data.checks]){
        assert.equal(row.protocolVersion,'v17.5');
        assert.equal(row.serviceVersion,'17.5.0');
        assert.equal(row.alertDeliveryDegraded,!!stuckClaims);
        assert.equal(row.operationalDegraded,!!stuckClaims);
        assert.equal(row.publicReady,!stuckClaims);
      }
    }
    assert.ok(!JSON.stringify(pub).includes('stuckClaims'));
  }
  const checks=buildReadiness({env:baseEnv(),dbBound:true,dbOk:true,nowSec:NOW,alertState:{stuckClaims:1}});
  assert.ok(checks.publicBlockers.includes('ALERT_DELIVERY_DEGRADED'));
  assert.equal(checks.publicReady,false);
});
