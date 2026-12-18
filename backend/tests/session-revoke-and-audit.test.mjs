#!/usr/bin/env node
// 会话吊销（单会话 / 全部会话 / 管理端吊销）与审计日志的回归测试。
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { MemoryIdentityStore } from '../src/auth.mjs';
import { WalletSessions, SESSION_COOKIE } from '../src/wallet-sessions.mjs';
import { AuditLog, sanitizeAuditDetail, AUDIT_DETAIL_ALLOWLIST } from '../src/audit-log.mjs';
import { createSqliteD1, FRESH_SCHEMA, makeV4R2Wallet, proveWalletSession, TEST_APP_ORIGIN, TEST_BOT_TOKEN } from './helpers/test-env.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const ENV = {
  A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
  A9_NETWORK: 'testnet', A9_PILOT_MODE: 'public', A9_ADMIN_TOKEN: 'adm-secret',
};

function buildRouter(extra = {}) {
  const identityStore = extra.identityStore || new MemoryIdentityStore();
  const walletSessions = extra.walletSessions || new WalletSessions(null);
  const auditLog = extra.auditLog || new AuditLog({});
  const route = createApiRouter({
    env: { ...ENV, ...(extra.env || {}) },
    stateStore: {
      getTiming: () => ({ observationSeconds: 86400 }),
      getProtocolState: () => ({ currentRoundId: 1, successCount: 0 }),
      listRounds: () => [], getRound: () => null,
    },
    identityStore, walletSessions, auditLog,
    ...(extra.router || {}),
  });
  return { route, walletSessions, auditLog };
}

const sessionCookie = (headers) => headers.cookie.split(';')[0].split('=')[1];

await test('logout-all revokes every session of the wallet and leaves other wallets intact', async () => {
  const { route, walletSessions } = buildRouter();
  const a = await makeV4R2Wallet();
  const b = await makeV4R2Wallet();
  const a1 = await proveWalletSession(route, a);
  const a2 = await proveWalletSession(route, a);
  const b1 = await proveWalletSession(route, b);

  const me = (headers) => route({ method: 'GET', pathname: '/api/me', headers, nowSec: 1000 });
  assert.equal((await me(a1)).status, 200);
  assert.equal((await me(a2)).status, 200);

  const res = await route({ method: 'POST', pathname: '/api/auth/logout-all', headers: { origin: TEST_APP_ORIGIN, cookie: a1.cookie }, nowSec: 1200 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.alreadyLoggedOut, false);
  assert.equal(res.body.data.revoked, 2);
  // 所有 Set-Cookie 都是立即过期的清除指令
  assert.ok(res.cookies.every((c) => c.includes('Max-Age=0')));
  assert.ok(res.cookies.some((c) => c.startsWith(SESSION_COOKIE)));

  assert.equal((await me(a1)).status, 401, 'current session must be dead');
  assert.equal((await me(a2)).status, 401, 'other browser session must be dead');
  assert.equal((await me(b1)).status, 200, 'unrelated wallet keeps its session');

  // 重复退出返回可理解的成功态
  const again = await route({ method: 'POST', pathname: '/api/auth/logout-all', headers: { origin: TEST_APP_ORIGIN, cookie: a1.cookie }, nowSec: 1300 });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.alreadyLoggedOut, true);
  assert.equal(again.body.data.revoked, 0);

  // 吊销只对同一链生效
  const raw = await walletSessions.revokeAll(a.address, 'other-chain', 1300);
  assert.equal(raw, 0);
});

await test('admin session revoke requires the admin token and audits both outcomes', async () => {
  const { route, auditLog } = buildRouter();
  const victim = await makeV4R2Wallet();
  const attacker = await makeV4R2Wallet();
  const victimSession = await proveWalletSession(route, victim);
  const attackerSession = await proveWalletSession(route, attacker);

  // 普通用户会话不能调用
  const asUser = await route({
    method: 'POST', pathname: '/api/admin/sessions/revoke',
    headers: { ...attackerSession }, body: { walletAddress: victim.address }, nowSec: 1000,
  });
  assert.equal(asUser.status, 401);

  const badToken = await route({
    method: 'POST', pathname: '/api/admin/sessions/revoke',
    headers: { 'x-a9-admin-token': 'wrong' }, body: { walletAddress: victim.address }, nowSec: 1001,
  });
  assert.equal(badToken.status, 401);

  const badWallet = await route({
    method: 'POST', pathname: '/api/admin/sessions/revoke',
    headers: { 'x-a9-admin-token': 'adm-secret' }, body: { walletAddress: 'not-a-wallet' }, nowSec: 1002,
  });
  assert.equal(badWallet.status, 400);

  const mismatch = await route({
    method: 'POST', pathname: '/api/admin/sessions/revoke',
    headers: { 'x-a9-admin-token': 'adm-secret' }, body: { walletAddress: victim.address, network: 'mainnet' }, nowSec: 1003,
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.error.code, 'NETWORK_MISMATCH');

  const okRes = await route({
    method: 'POST', pathname: '/api/admin/sessions/revoke',
    headers: { 'x-a9-admin-token': 'adm-secret', 'cf-connecting-ip': '203.0.113.9' },
    body: { walletAddress: victim.address }, nowSec: 1004,
  });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
  assert.equal(okRes.body.data.revoked, 1);
  assert.equal(okRes.body.data.audit, 'recorded');

  const rows = await auditLog.listRecent({ action: 'admin.sessions.revoke' });
  assert.deepEqual(rows.map((r) => r.statusCode), [200, 409, 400, 401, 401]);
  assert.equal(rows[0].clientIp, '203.0.113.9');
  assert.equal(rows[0].detail.walletKey, victim.address);
  // 审计里绝不能出现 token / cookie / 证明
  const dumped = JSON.stringify(rows);
  assert.equal(/adm-secret|x-a9-admin-token|__Host-a9_session/i.test(dumped), false);

  const me = (headers) => route({ method: 'GET', pathname: '/api/me', headers, nowSec: 1100 });
  assert.equal((await me(victimSession)).status, 401);
  assert.equal((await me(attackerSession)).status, 200);
});

await test('audit detail uses an allowlist and refuses credential-shaped keys', () => {
  const detail = sanitizeAuditDetail({
    walletKey: '0:abc', network: '-3', revokedCount: 2,
    token: 'secret', authorization: 'Bearer x', cookie: 'v', proof: {}, unknownField: 'x',
    reason: 'y'.repeat(500),
  });
  assert.deepEqual(Object.keys(detail).sort(), ['network', 'reason', 'revokedCount', 'walletKey']);
  assert.equal(detail.reason.length, 201);
  assert.ok(AUDIT_DETAIL_ALLOWLIST.includes('walletKey'));
  assert.equal(sanitizeAuditDetail({ token: 'x' }), null);
  assert.equal(sanitizeAuditDetail(null), null);
});

await test('a missing audit table never turns a successful revoke into a failure', async () => {
  const brokenDb = createSqliteD1([]); // 空库：没有 admin_audit_logs
  const { route } = buildRouter({ auditLog: new AuditLog({ db: brokenDb }) });
  const account = await makeV4R2Wallet();
  const session = await proveWalletSession(route, account);

  const res = await route({
    method: 'POST', pathname: '/api/admin/sessions/revoke',
    headers: { 'x-a9-admin-token': 'adm-secret' }, body: { walletAddress: account.address }, nowSec: 1000,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.revoked, 1);
  assert.equal(res.body.data.audit, 'AUDIT_TABLE_MISSING');
  // 业务已成功：会话必须真的失效，客户端不应因为审计失败而重试
  assert.equal((await route({ method: 'GET', pathname: '/api/me', headers: session, nowSec: 1001 })).status, 401);
});

await test('D1 audit log persists rows that match the schema columns', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const log = new AuditLog({ db, now: () => 1700000000 });
  const res = await log.record({
    action: 'admin.sessions.revoke', path: '/api/admin/sessions/revoke', method: 'POST',
    actorHint: 'admin', clientIp: '198.51.100.7', statusCode: 200,
    detail: { walletKey: '0:' + 'ab'.repeat(32), network: '-3', revokedCount: 3 },
  });
  assert.deepEqual(res, { ok: true });
  const rows = await log.listRecent({ limit: 5 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'admin.sessions.revoke');
  assert.equal(rows[0].createdAt, 1700000000);
  assert.equal(rows[0].statusCode, 200);
  assert.deepEqual(JSON.parse(rows[0].detailJson), { walletKey: '0:' + 'ab'.repeat(32), network: '-3', revokedCount: '3' });
});

await test('session revoke is immediate for the very next request on every backend', async () => {
  const { route } = buildRouter();
  const account = await makeV4R2Wallet();
  const session = await proveWalletSession(route, account);
  assert.equal((await route({ method: 'GET', pathname: '/api/me', headers: session, nowSec: 1000 })).status, 200);
  const out = await route({ method: 'POST', pathname: '/api/auth/logout', headers: { origin: TEST_APP_ORIGIN, cookie: session.cookie }, nowSec: 1001 });
  assert.equal(out.status, 200);
  assert.equal((await route({ method: 'GET', pathname: '/api/me', headers: session, nowSec: 1002 })).status, 401);
});

await test('session probe answers 200 for guests and verified wallets alike', async () => {
  const { route } = buildRouter();
  const account = await makeV4R2Wallet();
  const anon = await route({ method: 'GET', pathname: '/api/auth/session', headers: {}, nowSec: 1000 });
  assert.equal(anon.status, 200);
  assert.deepEqual(anon.body.data, { authenticated: false });
  assert.equal(anon.body.ok, true);

  const session = await proveWalletSession(route, account);
  const authed = await route({ method: 'GET', pathname: '/api/auth/session', headers: session, nowSec: 1001 });
  assert.equal(authed.status, 200);
  assert.equal(authed.body.data.authenticated, true);
  assert.equal(authed.body.data.walletAddress, account.address);

  await route({ method: 'POST', pathname: '/api/auth/logout', headers: { origin: TEST_APP_ORIGIN, cookie: session.cookie }, nowSec: 1002 });
  const after = await route({ method: 'GET', pathname: '/api/auth/session', headers: session, nowSec: 1003 });
  assert.equal(after.status, 200);
  assert.equal(after.body.data.authenticated, false);
});

console.log(`\n${passed} tests passed`);
