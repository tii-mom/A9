// 回归测试：验证 cf-worker.mjs 高频公开只读路由在按需构造引擎后，
// 对匿名与登录态（Cookie / Bearer）均保持完整响应契约（尤其 /api/warmup/current 的 questCardTiers 与 myWarmupChest）。
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/cf-worker.mjs';
import {
  createSqliteD1,
  FRESH_SCHEMA,
  makeV4R2Wallet,
  signTonProof,
  TEST_APP_ORIGIN,
} from './helpers/test-env.mjs';

const WORKER_ORIGIN = 'https://api.a9.example';

function makeEnv(db) {
  return {
    DB: db,
    A9_NETWORK: 'testnet',
    A9_ENVIRONMENT: 'local',
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_PRESALE_HOT_WALLET_ADDRESS: '0:1111111111111111111111111111111111111111111111111111111111111111',
    A9_PILOT_MODE: 'public',
  };
}

async function callWorker(env, method, path, { headers = {}, body = null } = {}) {
  const init = {
    method,
    headers: {
      'cf-connecting-ip': '198.51.100.77',
      ...headers,
    },
  };
  if (body !== null) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const req = new Request(`${WORKER_ORIGIN}${path}`, init);
  const res = await worker.fetch(req, env, { waitUntil() {} });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body: json, raw: text };
}

async function loginWalletViaWorker(env, wallet, { transport = 'cookie' } = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const attempt = transport === 'bearer'
    ? Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')
    : null;
  const issue = await callWorker(env, 'POST', '/api/auth/ton-proof/payload', {
    headers: { origin: TEST_APP_ORIGIN },
    body: transport === 'bearer' ? { transport: 'bearer', attempt } : null,
  });
  assert.equal(issue.status, 200, issue.raw);
  const payload = issue.body?.data?.payload;
  assert.ok(payload, 'payload should be returned');
  const setCookie = issue.headers.get('set-cookie') || '';
  const challengeCookie = setCookie.split(';')[0];
  const proof = await signTonProof(wallet, {
    payload,
    domain: new URL(TEST_APP_ORIGIN).host,
    timestamp: nowSec,
  });
  const verify = await callWorker(env, 'POST', '/api/auth/ton-proof/verify', {
    headers: {
      origin: TEST_APP_ORIGIN,
      ...(transport === 'cookie' && challengeCookie ? { cookie: challengeCookie } : {}),
    },
    body: {
      address: wallet.address,
      network: '-3',
      publicKey: wallet.pubHex,
      proof,
      ...(transport === 'bearer' ? { transport: 'bearer', attempt } : {}),
    },
  });
  assert.equal(verify.status, 200, verify.raw);
  if (transport === 'bearer') {
    const token = verify.body?.data?.bearerToken;
    assert.ok(token, 'bearerToken should be issued');
    return { authorization: `Bearer ${token}` };
  }
  const sessionCookie = (verify.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(sessionCookie.includes('a9_session='), `expected session cookie, got: ${sessionCookie}`);
  return { cookie: sessionCookie };
}

test('cf-worker GET /api/warmup/current 匿名与登录态均完整返回 questCardTiers 与 myWarmupChest', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const env = makeEnv(db);

  // 1. 匿名请求：必须携带 config.questCardTiers，且不泄露用户字段
  const anon = await callWorker(env, 'GET', '/api/warmup/current?roundId=2');
  assert.equal(anon.status, 200, anon.raw);
  assert.equal(anon.body?.ok, true);
  assert.ok(Array.isArray(anon.body.data?.config?.questCardTiers), '匿名态必须返回 config.questCardTiers');
  assert.ok(anon.body.data.config.questCardTiers.length > 0, 'questCardTiers 不可为空');
  assert.equal(anon.body.data.myReservation, null);
  assert.equal(anon.body.data.myWarmupChest, null);

  // 2. Bearer 登录态：预约后立即可在 /api/warmup/current 读回 myWarmupChest 与 questCardTiers
  const bearerWallet = await makeV4R2Wallet();
  const bearerAuth = await loginWalletViaWorker(env, bearerWallet, { transport: 'bearer' });
  const regBearer = await callWorker(env, 'POST', '/api/warmup/register', {
    headers: { origin: TEST_APP_ORIGIN, ...bearerAuth },
    body: { roundId: 2 },
  });
  assert.equal(regBearer.status, 200, regBearer.raw);
  const createdChestId = regBearer.body?.data?.warmupChest?.chestId;
  assert.ok(createdChestId, '预约应生成 warmupChest');

  const curBearer = await callWorker(env, 'GET', '/api/warmup/current?roundId=2', {
    headers: bearerAuth,
  });
  assert.equal(curBearer.status, 200, curBearer.raw);
  assert.ok(Array.isArray(curBearer.body.data?.config?.questCardTiers));
  assert.ok(curBearer.body.data.config.questCardTiers.length > 0);
  assert.ok(curBearer.body.data?.myReservation, 'Bearer 登录态应返回 myReservation');
  assert.equal(curBearer.body.data?.myWarmupChest?.chestId, createdChestId, 'Bearer 登录态必须返回已生成的 myWarmupChest');
  assert.ok(curBearer.body.data?.inviteDeepLink, 'Bearer 登录态应返回 inviteDeepLink');

  // 3. Cookie 登录态同样必须读回 myWarmupChest
  const cookieWallet = await makeV4R2Wallet();
  const cookieAuth = await loginWalletViaWorker(env, cookieWallet, { transport: 'cookie' });
  const regCookie = await callWorker(env, 'POST', '/api/warmup/register', {
    headers: { origin: TEST_APP_ORIGIN, ...cookieAuth },
    body: { roundId: 2 },
  });
  assert.equal(regCookie.status, 200, regCookie.raw);
  const cookieChestId = regCookie.body?.data?.warmupChest?.chestId;
  assert.ok(cookieChestId);

  const curCookie = await callWorker(env, 'GET', '/api/warmup/current?roundId=2', {
    headers: cookieAuth,
  });
  assert.equal(curCookie.status, 200, curCookie.raw);
  assert.equal(curCookie.body.data?.myWarmupChest?.chestId, cookieChestId, 'Cookie 登录态必须返回 myWarmupChest');
  assert.ok(Array.isArray(curCookie.body.data?.config?.questCardTiers));
});

test('cf-worker 其余高频公开只读路由在按需构造下保持完整契约', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const env = makeEnv(db);
  const wallet = await makeV4R2Wallet();
  const auth = await loginWalletViaWorker(env, wallet, { transport: 'bearer' });

  const cfg = await callWorker(env, 'GET', '/api/config');
  assert.equal(cfg.status, 200, cfg.raw);
  assert.equal(cfg.body.data?.chestMall?.enabled, true);
  assert.equal(cfg.body.data?.questCards?.enabled, true);
  assert.equal(cfg.body.data?.presaleHotWallet?.enabled, true);
  assert.ok(Array.isArray(cfg.body.data?.chestMall?.freeTiers));
  assert.ok(cfg.body.data.chestMall.freeTiers.some((tier) => Array.isArray(tier.rewardCards)));

  const rounds = await callWorker(env, 'GET', '/api/rounds');
  assert.equal(rounds.status, 503, rounds.raw);
  assert.equal(rounds.body?.error?.code, 'CHAIN_UNAVAILABLE');

  const sessAnon = await callWorker(env, 'GET', '/api/auth/session');
  assert.equal(sessAnon.status, 200, sessAnon.raw);
  assert.equal(sessAnon.body.data?.authenticated, false);

  const sessAuth = await callWorker(env, 'GET', '/api/auth/session', { headers: auth });
  assert.equal(sessAuth.status, 200, sessAuth.raw);
  assert.equal(sessAuth.body.data?.authenticated, true);
  assert.equal(sessAuth.body.data?.transport, 'bearer');

  const leaderboard = await callWorker(env, 'GET', '/api/warmup/leaderboard?roundId=2');
  assert.equal(leaderboard.status, 200, leaderboard.raw);
  assert.ok(Array.isArray(leaderboard.body.data));

  const listings = await callWorker(env, 'GET', '/api/market/listings');
  assert.equal(listings.status, 200, listings.raw);
  assert.ok(Array.isArray(listings.body.data?.items || listings.body.data));

  const trades = await callWorker(env, 'GET', '/api/market/trades?tier=T1');
  assert.equal(trades.status, 200, trades.raw);
  assert.ok(trades.body?.ok);

  const transparency = await callWorker(env, 'GET', '/api/cards/supply-transparency');
  assert.equal(transparency.status, 200, transparency.raw);
  assert.ok(transparency.body?.ok);
});

test('public listing views return only requested data and reject ambiguous selectors', async () => {
  const env = makeEnv(createSqliteD1(FRESH_SCHEMA));
  const list = query => callWorker(env, 'GET', '/api/market/listings?' + query);
  const page = await list('view=page');
  assert.deepEqual(page.body.data, { items:[], limit:50, offset:0, nextOffset:null, nextCursor:null });
  const prices = await list('view=floors');
  assert.deepEqual(Object.keys(prices.body.data), ['floorByTier']);
  assert.deepEqual(prices.body.data.floorByTier.T1, { floorA9Raw:null });
  for (const query of ['view=other', 'view=', 'view=floors&view=page', 'view=page&view=page']) {
    const bad = await list(query);
    assert.equal(bad.status, 400, bad.raw);
    assert.equal(bad.body.error.code, 'BAD_REQUEST');
  }
});
