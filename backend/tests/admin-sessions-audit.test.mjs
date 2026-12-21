import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { issueAdminSession, verifyAdminSession, revokeAdminSession, parseAdminOperatorAllowlist } from '../src/admin-session.mjs';
import { createSqliteD1, FRESH_SCHEMA, makeV5R1Wallet, signTonProof, tgHeaders, TEST_BOT_TOKEN } from './helpers/test-env.mjs';

const origin = 'https://app.a9.lat';
const now = 1800000000;
const ALLOWLIST = JSON.stringify({
  '111000001': { operatorId: 'ops-alice', scope: 'admin:write' },
  '111000002': { operatorId: 'ops-read', scope: 'admin:read' },
});
const env = {
  A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: origin, A9_PILOT_MODE: 'public',
  A9_ADMIN_TOKEN: 'emergency-secret', A9_BOT_TOKEN: TEST_BOT_TOKEN,
  A9_ADMIN_OPERATORS: ALLOWLIST,
};

function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const route = createApiRouter({ env, identityStore: new D1IdentityStore({ db }), socialStore: new D1SocialStore({ db }) });
  const request = (method, pathname, { body, headers = {}, at = now } = {}) =>
    route({ method, pathname, query: {}, body, nowSec: at,
      headers: { origin, ...headers } });
  return { db, request };
}

const adminHeaders = (sessionToken, ip = '203.0.113.7') => ({
  'x-a9-admin-session': sessionToken, 'cf-connecting-ip': ip,
});

async function issue(request, { tgUserId = 111000001, forged = {} } = {}) {
  const tg = await tgHeaders(tgUserId, { nowSec: now });
  const res = await request('POST', '/api/admin/sessions', {
    body: forged, headers: { ...tg, 'cf-connecting-ip': '203.0.113.7' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
}

test('allowlist 解析：仅接受已配置 tgUserId，非法条目被跳过', () => {
  const list = parseAdminOperatorAllowlist({ A9_ADMIN_OPERATORS: ALLOWLIST });
  assert.equal(list.get('111000001').operatorId, 'ops-alice');
  assert.equal(list.get('111000001').scope, 'admin:write');
  assert.equal(list.get('111000002').scope, 'admin:read');
  assert.equal(list.get('999'), undefined);
  assert.equal(parseAdminOperatorAllowlist({}), null);
  assert.equal(parseAdminOperatorAllowlist({ A9_ADMIN_OPERATORS: 'not json' }), null);
});

test('会话签发来自已验证 Telegram 身份 + allowlist；body.operatorId/scope 伪造无效', async () => {
  const { db, request } = fixture();
  const session = await issue(request, { forged: { operatorId: 'mallory', scope: 'admin:write' } });
  assert.match(session.token, /^[a-f0-9]{64}$/);
  assert.equal(session.operatorId, 'ops-alice', 'operatorId 必须来自 allowlist，不能由 body 指定');
  assert.equal(session.scope, 'admin:write');
  assert.equal(session.exp - session.iat, 900);
  assert.match(session.jti, /^[a-f0-9]{32}$/);
  const row = await db.prepare('SELECT * FROM admin_sessions WHERE token_hash = ?').bind(session.token).first();
  assert.equal(row, null, '管理员 Token 明文绝不入库');
  const verified = await verifyAdminSession(db, session.token, { nowSec: now });
  assert.equal(verified.operatorId, 'ops-alice');
  const audit = (await db.prepare("SELECT * FROM admin_audit_logs WHERE action = 'admin.session.issue'").all()).results;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].operator_id, 'ops-alice', '签发审计须用已验证身份，而非 emergency-backdoor');
});

test('静态 emergency token 不能再签发会话；无验证身份/非 allowlist 身份均被拒绝', async () => {
  const { request } = fixture();
  // 静态 token 不再能换取会话
  const staticOnly = await request('POST', '/api/admin/sessions', {
    body: {}, headers: { 'x-a9-admin-token': 'emergency-secret', 'cf-connecting-ip': '203.0.113.7' },
  });
  assert.equal(staticOnly.status, 401);
  // 未签名的 initData 被拒
  const noIdentity = await request('POST', '/api/admin/sessions', { body: {}, headers: { 'cf-connecting-ip': '203.0.113.7' } });
  assert.equal(noIdentity.status, 401);
  // 已验证但不在 allowlist 的 Telegram 身份被拒
  const tg = await tgHeaders(999999999, { nowSec: now });
  const notAllowed = await request('POST', '/api/admin/sessions', {
    body: {}, headers: { ...tg, 'cf-connecting-ip': '203.0.113.7' },
  });
  assert.equal(notAllowed.status, 403);
});

test('scope、过期、撤销与锁定均拒绝；伪造 body.operator 无效', async () => {
  const { db, request } = fixture();
  const readOnly = await issue(request, { tgUserId: 111000002 });
  assert.equal(readOnly.scope, 'admin:read');
  assert.equal((await request('POST', '/api/admin/cards/supply-anchors', {
    headers: adminHeaders(readOnly.token), body: { scope: 'admin:write' },
  })).status, 401);
  assert.equal((await request('POST', '/api/admin/prediction/settle', {
    body: { roundId: 1, passed: true, actualQualified: 10 }, headers: adminHeaders(readOnly.token),
  })).status, 401, '只读 scope 不得管理写');
  const write = await issue(request);
  assert.equal(await revokeAdminSession(db, write.token, now), true);
  assert.equal((await request('POST', '/api/admin/prediction/settle', {
    body: { roundId: 1, passed: true, actualQualified: 10, operator: 'mallory' }, headers: adminHeaders(write.token),
  })).status, 401);
  const expired = await issueAdminSession(db, { operatorId: 'ops-expired', scope: 'admin:write', nowSec: now - 1000 });
  assert.equal(await verifyAdminSession(db, expired.token, { nowSec: now + 1 }), null);
  // 会话签发失败连续达到阈值后短时锁定
  for (let i = 0; i < 5; i += 1) {
    await request('POST', '/api/admin/sessions', { body: {}, headers: { 'cf-connecting-ip': '198.51.100.9' } });
  }
  const tg = await tgHeaders(111000001, { nowSec: now });
  const locked = await request('POST', '/api/admin/sessions', {
    body: {}, headers: { ...tg, 'cf-connecting-ip': '198.51.100.9' },
  });
  assert.equal(locked.status, 429, '签发失败次数达到阈值后短时锁定');
});

test('read-only administrator can revoke their own session', async () => {
  const { db, request } = fixture();
  const session = await issue(request, { tgUserId: 111000002 });
  const result = await request('POST', '/api/admin/sessions/revoke-self', { headers: adminHeaders(session.token) });
  assert.equal(result.status, 200);
  assert.equal(await verifyAdminSession(db, session.token, { nowSec: now, requiredScope: 'admin:read' }), null);
});

test('admin requests report a locked authentication bucket as HTTP 429', async () => {
  const { request } = fixture();
  const headers = { 'cf-connecting-ip': '198.51.100.31', 'x-a9-admin-token': 'invalid' };
  for (let i = 0; i < 5; i++) {
    assert.equal((await request('POST', '/api/admin/market/listings/example/resolve-partial', { headers })).status, 401);
  }
  const locked = await request('POST', '/api/admin/market/listings/example/resolve-partial', { headers });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error.code, 'ADMIN_LOCKED');
});

test('管理写操作与审计原子提交：审计表缺失时会话吊销回滚', async () => {
  const { db, request } = fixture();
  const wallet = await makeV5R1Wallet();
  const issued = await request('POST', '/api/auth/ton-proof/payload');
  const cookie = issued.cookies[0].split(';')[0];
  const proof = await signTonProof(wallet, { payload: issued.body.data.payload, domain: 'app.a9.lat', timestamp: now });
  const login = await request('POST', '/api/auth/ton-proof/verify', {
    body: { address: wallet.address, network: '-3', publicKey: wallet.pubHex, proof },
    headers: { cookie },
  });
  assert.equal(login.status, 200);
  const session = await issue(request);
  db.exec('DROP TABLE admin_audit_logs');
  const res = await request('POST', '/api/admin/sessions/revoke', {
    body: { walletAddress: wallet.address }, headers: adminHeaders(session.token),
  });
  assert.equal(res.status, 500, JSON.stringify(res.body));
  const still = await db.prepare('SELECT COUNT(*) AS n FROM auth_wallet_sessions WHERE revoked_at IS NULL').first();
  assert.equal(Number(still.n), 1, '审计写失败必须回滚业务写');
});

test('管理员 scope 缺失、空值或拼写错误一律不授予写权限', async () => {
  const badRaw = JSON.stringify({
    '111000010': { operatorId: 'ops-missing' },
    '111000011': { operatorId: 'ops-empty', scope: '' },
    '111000012': { operatorId: 'ops-typo', scope: 'admin:writ' },
    '111000013': { operatorId: 'ops-good', scope: 'admin:read' },
  });
  const list = parseAdminOperatorAllowlist({ A9_ADMIN_OPERATORS: badRaw });
  assert.equal(list.get('111000010'), undefined, 'scope 缺失的条目不得进入 allowlist');
  assert.equal(list.get('111000011'), undefined, 'scope 空值的条目不得进入 allowlist');
  assert.equal(list.get('111000012'), undefined, 'scope 拼写错误的条目不得进入 allowlist');
  assert.equal(list.get('111000013').scope, 'admin:read');

  const db = createSqliteD1(FRESH_SCHEMA);
  for (const badScope of [undefined, '', 'admin:writ', 'ADMIN:WRITE', 'admin:write ']) {
    await assert.rejects(
      () => issueAdminSession(db, { operatorId: 'mallory', scope: badScope, nowSec: now }),
      /scope must be explicitly/,
      `直接签发不得接受非法 scope: ${String(badScope)}`,
    );
  }

  const badEnv = { ...env, A9_ADMIN_OPERATORS: badRaw };
  const route = createApiRouter({ env: badEnv,
    identityStore: new D1IdentityStore({ db }), socialStore: new D1SocialStore({ db }) });
  const request = (method, pathname, opts = {}) => route({ method, pathname, query: {},
    body: opts.body, nowSec: opts.at ?? now, headers: { origin, ...opts.headers } });

  const typoIdentity = await tgHeaders(111000012, { nowSec: now });
  const denied = await request('POST', '/api/admin/sessions', {
    body: {}, headers: { ...typoIdentity, 'cf-connecting-ip': '203.0.113.44' },
  });
  assert.equal(denied.status, 403, 'scope 拼错不得签发写会话');

  const readonlyIdentity = await tgHeaders(111000013, { nowSec: now });
  const ro = await request('POST', '/api/admin/sessions', {
    body: {}, headers: { ...readonlyIdentity, 'cf-connecting-ip': '203.0.113.45' },
  });
  assert.equal(ro.status, 200, JSON.stringify(ro.body));
  assert.equal(ro.body.data.scope, 'admin:read');
  const writeAttempt = await request('POST', '/api/admin/prediction/settle', {
    body: { roundId: 1, passed: true, actualQualified: 10 },
    headers: adminHeaders(ro.body.data.token),
  });
  assert.equal(writeAttempt.status, 401, '合法只读账号仍不能执行管理写');
});

test('verifyAdminSession 拒绝非法 requiredScope 与异常库内 scope', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const valid = await issueAdminSession(db, { operatorId: 'ops-a', scope: 'admin:read', nowSec: now });
  assert.equal(await verifyAdminSession(db, valid.token, { nowSec: now, requiredScope: 'admin:super' }), null);
  assert.equal(await verifyAdminSession(db, valid.token, { nowSec: now, requiredScope: 'admin:write' }), null);
  await db.prepare('UPDATE admin_sessions SET scope = ?').bind('admin:super').run();
  assert.equal(await verifyAdminSession(db, valid.token, { nowSec: now, requiredScope: 'admin:write' }), null);
  assert.equal(await verifyAdminSession(db, valid.token, { nowSec: now, requiredScope: 'admin:read' }), null);
});
