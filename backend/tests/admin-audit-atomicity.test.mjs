import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { issueAdminSession, parseAdminOperatorAllowlist } from '../src/admin-session.mjs';
import { createSqliteD1, FRESH_SCHEMA, TEST_BOT_TOKEN, TEST_APP_ORIGIN } from './helpers/test-env.mjs';

const HOT = 'EQ_HOT_AUDIT';
const now = 1800005000;
const env = {
  A9_PILOT_MODE: 'public', A9_BOT_TOKEN: TEST_BOT_TOKEN,
  A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet',
  A9_ADMIN_TOKEN: 'emergency-secret',
  A9_ADMIN_OPERATORS: JSON.stringify({ '222000001': { operatorId: 'ops-refund', scope: 'admin:write' } }),
};
const stateStore = { getTiming: () => ({ observationSeconds: 86400 }), getProtocolState: () => ({ currentRoundId: 1 }), listRounds: () => [], getRound: () => null };

function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const presaleEngine = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true });
  const route = createApiRouter({ env, stateStore, presaleEngine,
    identityStore: new D1IdentityStore({ db }), socialStore: new D1SocialStore({ db }) });
  const request = (method, pathname, { body, headers = {}, at = now } = {}) =>
    route({ method, pathname, query: {}, body, nowSec: at, headers: { origin: TEST_APP_ORIGIN, ...headers } });
  return { db, presaleEngine, request };
}

async function adminSession(db, request) {
  const session = await issueAdminSession(db, { operatorId: 'ops-refund', scope: 'admin:write', nowSec: now });
  // 通过 route 的静态后门也能直接授权，但这里用短时会话以覆盖 operatorId 传递。
  assert.equal(parseAdminOperatorAllowlist(env).get('222000001').operatorId, 'ops-refund');
  return session;
}

async function seedAnomaly(presaleEngine) {
  await presaleEngine.ingestInbound({ txHash: 'anom-audit-1', finality: 'finalized', to: HOT, from: 'EQ_PAYER_AUDIT', valueNano: '7000000000', memo: 'buy:nope' }, now - 10);
  const [row] = await presaleEngine.listAnomalies('OPEN');
  assert.equal(row.txHash, 'anom-audit-1');
}

test('异常退款：审计写失败时退款 payout 与订单/异常状态全部回滚', async () => {
  const { db, presaleEngine, request } = fixture();
  await seedAnomaly(presaleEngine);
  const session = await adminSession(db, request);
  // 模拟审计表/列缺失，使 createVerifiedAuditStatement 在 batch 中失败。
  db.exec('DROP TABLE admin_audit_logs');
  const res = await request('POST', '/api/admin/presale/anomalies/anom-audit-1/resolve', {
    body: { decision: 'REFUND', faultParty: 'SYSTEM', note: 'audit rollback probe' },
    headers: { 'x-a9-admin-session': session.token, 'cf-connecting-ip': '203.0.113.7' },
  });
  assert.notEqual(res.status, 200, '审计写失败必须导致整个处置失败');
  const [row] = await presaleEngine.listAnomalies(null);
  assert.equal(row.anomalyStatus, 'OPEN', '异常记录必须保持 OPEN');
  assert.equal(row.resolvedBy, null, '不得留下已解决标记');
  const payout = await presaleEngine.repo.getPayout('refund:anom-audit-1');
  assert.equal(payout, null, '退款 payout 不得入队');
});

test('异常关单：审计写失败同样回滚（CLOSE_NO_REFUND 路径）', async () => {
  const { db, presaleEngine, request } = fixture();
  await seedAnomaly(presaleEngine);
  const session = await adminSession(db, request);
  db.exec('DROP TABLE admin_audit_logs');
  const res = await request('POST', '/api/admin/presale/anomalies/anom-audit-1/resolve', {
    body: { decision: 'CLOSE_NO_REFUND', faultParty: 'USER', note: 'spam deposit' },
    headers: { 'x-a9-admin-session': session.token, 'cf-connecting-ip': '203.0.113.7' },
  });
  assert.notEqual(res.status, 200);
  const [row] = await presaleEngine.listAnomalies(null);
  assert.equal(row.anomalyStatus, 'OPEN');
});

test('正常处置：审计与业务一并落盘，operatorId 来自已验证会话', async () => {
  const { db, presaleEngine, request } = fixture();
  await seedAnomaly(presaleEngine);
  const session = await adminSession(db, request);
  const res = await request('POST', '/api/admin/presale/anomalies/anom-audit-1/resolve', {
    body: { decision: 'REFUND', faultParty: 'SYSTEM', operator: 'mallory', note: 'legit refund' },
    headers: { 'x-a9-admin-session': session.token, 'cf-connecting-ip': '203.0.113.7' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(Object.hasOwn(res.body.data, '__atomicAudit'), false);
  const [row] = await presaleEngine.listAnomalies(null);
  assert.equal(row.anomalyStatus, 'REFUND_QUEUED');
  assert.equal(row.resolvedBy, 'ops-refund', 'body.operator=mallory 不得被信任');
  const audits = (await db.prepare("SELECT * FROM admin_audit_logs WHERE action = 'admin.presale.anomaly.resolve'").all()).results;
  assert.equal(audits.length, 1, '异常处置须原子落一条审计');
  assert.equal(audits[0].operator_id, 'ops-refund');
});
