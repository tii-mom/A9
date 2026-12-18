import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { BEARER_TTL } from '../src/wallet-sessions.mjs';
import { createSqliteD1, FRESH_SCHEMA, makeV5R1Wallet, signTonProof } from './helpers/test-env.mjs';

const origin = 'https://app.a9.lat';
const now = 1800000000;
const env = { A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: origin, A9_PILOT_MODE: 'public', A9_ADMIN_TOKEN: 'emergency-backdoor' };

function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const cards = new D1QuestCardEngine({ db });
  const route = createApiRouter({ env, identityStore: new D1IdentityStore({ db }),
    socialStore: new D1SocialStore({ db }), questCardEngine: cards,
    chestEngine: new D1ChestEngine({ db, questCardEngine: cards }) });
  const request = (method, pathname, { body, bearer, cookie, adminToken, at = now, requestOrigin = origin } = {}) =>
    route({ method, pathname, query: {}, body, nowSec: at,
      headers: {
        origin: requestOrigin,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(adminToken ? { 'x-a9-admin-token': adminToken } : {}),
        ...(cookie ? { cookie } : {}),
      } });
  return { db, request };
}

function newAttempt() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function iframeLogin(request, wallet, { at = now, requestOrigin = origin, attempt = newAttempt() } = {}) {
  const start = await request('POST', '/api/auth/ton-proof/payload', { body: { transport: 'bearer', attempt }, at, requestOrigin });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.data.transport, 'bearer');
  assert.equal(start.body.data.attemptToken, attempt);
  assert.deepEqual(start.cookies ?? [], [], 'iframe 流程绝不能写 Cookie');
  const payload = start.body.data.payload;
  const proof = await signTonProof(wallet, { payload, domain: 'app.a9.lat', timestamp: at });
  const verify = await request('POST', '/api/auth/ton-proof/verify', {
    body: { transport: 'bearer', attempt, address: wallet.address, network: '-3', publicKey: wallet.pubHex, proof },
    at, requestOrigin,
  });
  return { verify, attempt, payload, proof };
}

test('iframe 无 Cookie 登录：Bearer 只存哈希，/api/me 可用，Cookie 顶层流程兼容', async () => {
  const wallet = await makeV5R1Wallet();
  const { request, db } = fixture();
  const { verify } = await iframeLogin(request, wallet);
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  assert.equal(verify.body.data.transport, 'bearer');
  assert.equal(verify.body.data.expiresAt - now, BEARER_TTL);
  assert.match(verify.body.data.bearerToken, /^[a-f0-9]{64}$/);
  assert.deepEqual(verify.cookies ?? [], []);
  const token = verify.body.data.bearerToken;
  const rows = (await db.prepare('SELECT purpose,wallet_key,network,token_hash FROM auth_wallet_sessions').all()).results;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].purpose, 'bearer');
  assert.equal(rows[0].wallet_key, wallet.address);
  assert.equal(rows[0].network, '-3');
  assert.notEqual(rows[0].token_hash, token, '明文令牌绝不入库');
  assert.match(rows[0].token_hash, /^[a-f0-9]{64}$/);
  const me = await request('GET', '/api/me', { bearer: token });
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.data.walletKey, wallet.address);
  const probe = await request('GET', '/api/auth/session', { bearer: token });
  assert.equal(probe.body.data.authenticated, true);
  assert.equal(probe.body.data.transport, 'bearer');

  const legacy = fixture();
  const issued = await legacy.request('POST', '/api/auth/ton-proof/payload');
  assert.ok(issued.cookies[0].startsWith('__Host-a9_attempt='));
  const proof = await signTonProof(wallet, { payload: issued.body.data.payload, domain: 'app.a9.lat', timestamp: now });
  const cookieLogin = await legacy.request('POST', '/api/auth/ton-proof/verify', {
    body: { address: wallet.address, network: '-3', publicKey: wallet.pubHex, proof },
    cookie: issued.cookies[0].split(';')[0],
  });
  assert.equal(cookieLogin.status, 200);
  assert.ok(cookieLogin.cookies[0].startsWith('__Host-a9_session='));
  const cookie = cookieLogin.cookies[0].split(';')[0].slice('__Host-a9_session='.length);
  assert.equal((await legacy.request('GET', '/api/me', { cookie: `__Host-a9_session=${cookie}` })).status, 200);
  assert.equal((await legacy.request('GET', '/api/me', { bearer: token })).status, 401, 'Bearer 与 Cookie 不混用');
});

test('Bearer 过期、撤销、跨钱包、重放与错误 Origin 全部拒绝', async () => {
  const wallet = await makeV5R1Wallet();
  const other = await makeV5R1Wallet();
  const { request, db } = fixture();
  const { verify, attempt, payload, proof } = await iframeLogin(request, wallet);
  const token = verify.body.data.bearerToken;
  const { createRequestAuth } = await import('../src/auth.mjs');
  const { WalletSessions } = await import('../src/wallet-sessions.mjs');
  const sessions = new WalletSessions(db);
  const auth = createRequestAuth({ env, headers: { authorization: `Bearer ${token}` }, walletSessions: sessions, nowSec: now });
  await assert.rejects(() => auth.wallet(other.address), (e) => e?.code === 'FORBIDDEN');
  assert.equal((await auth.wallet(wallet.address)).walletKey, wallet.address);
  const badOrigin = await request('POST', '/api/auth/ton-proof/payload', {
    body: { transport: 'bearer', attempt: newAttempt() }, requestOrigin: 'https://evil.invalid',
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.body.error.code, 'ORIGIN_FORBIDDEN');
  const replay = await request('POST', '/api/auth/ton-proof/verify', {
    body: { transport: 'bearer', attempt, address: wallet.address, network: '-3', publicKey: wallet.pubHex, proof },
  });
  assert.equal(replay.status, 400, '同一 ton_proof 挑战不可重放');
  assert.equal(payload.length, 64);
  assert.equal((await request('POST', '/api/auth/logout', { bearer: token, body: { transport: 'bearer' } })).status, 200);
  assert.equal((await request('GET', '/api/me', { bearer: token })).status, 401);
  const { verify: fresh } = await iframeLogin(request, wallet);
  const freshToken = fresh.body.data.bearerToken;
  assert.equal((await request('GET', '/api/me', { bearer: freshToken, at: now + BEARER_TTL + 1 })).status, 401);
  assert.equal((await request('GET', '/api/me', { bearer: freshToken, at: now + 1 })).status, 200);
});

test('Bearer 钱包凭证绝不能访问 /api/admin/*，静态紧急后门仍可用', async () => {
  const wallet = await makeV5R1Wallet();
  const { request } = fixture();
  const { verify } = await iframeLogin(request, wallet);
  const admin = await request('GET', '/api/admin/health', { bearer: verify.body.data.bearerToken });
  assert.equal(admin.status, 403);
  assert.equal(admin.body.error.code, 'ADMIN_BEARER_FORBIDDEN');
  const backdoor = await request('GET', '/api/admin/health', { adminToken: 'emergency-backdoor' });
  assert.equal(backdoor.status, 200, JSON.stringify(backdoor.body));
});
