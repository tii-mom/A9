// 青铜首发服务端白名单门禁（A9_BRONZE_LAUNCH_ONLY）回归测试：Memory + D1 SQLite 双后端。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApiRouter } from '../src/api.mjs';
import worker from '../src/cf-worker.mjs';
import { MemoryIdentityStore } from '../src/auth.mjs';
import { ChestEngine, CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';
import { PresaleError, PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import {
  createSqliteD1,
  FRESH_SCHEMA,
  TEST_APP_ORIGIN,
  TEST_BOT_TOKEN,
  makeV4R2Wallet,
  proveWalletSession,
} from './helpers/test-env.mjs';

const HOT = '0:' + '11'.repeat(32);
const NOW = 1_700_000_000;
const NON_BRONZE_SKUS = Object.keys(CHEST_MALL_CATALOG).filter((id) => id !== 'chest_bronze');
const ALL_SKUS = Object.keys(CHEST_MALL_CATALOG);

const wallet = (hex2) => '0:' + String(hex2).padStart(2, '0').repeat(32);

const BACKENDS = [
  ['memory', (opts = {}) => new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true, ...opts })],
  ['d1-sqlite', (opts = {}) => new D1PresaleStore({
    db: createSqliteD1(FRESH_SCHEMA), hotWalletAddress: HOT, open: true, ...opts,
  })],
];

const emptyStateStore = {
  getProtocolState: () => ({ currentRoundId: 1 }),
  listRounds: () => [],
  getRound: () => null,
  getTiming: () => ({ observationSeconds: 43200 }),
};

function routeEnv(overrides = {}) {
  return {
    A9_BOT_TOKEN: TEST_BOT_TOKEN,
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_NETWORK: 'testnet',
    A9_PILOT_MODE: 'public',
    A9_REQUIRE_RUNNER_HEARTBEAT: '0',
    ...overrides,
  };
}

async function makeRoute({ envOverrides = {}, engineOptions = {}, chestEngine = null } = {}) {
  const identityStore = new MemoryIdentityStore();
  const presaleEngine = new PresaleHotWalletEngine({
    hotWalletAddress: HOT,
    open: true,
    ...engineOptions,
  });
  const route = createApiRouter({
    env: routeEnv(envOverrides),
    stateStore: emptyStateStore,
    identityStore,
    presaleEngine,
    chestEngine,
  });
  return { route, presaleEngine, identityStore };
}

async function newSession(route) {
  return proveWalletSession(route, await makeV4R2Wallet(), { nowSec: NOW });
}

for (const [name, make] of BACKENDS) {
  test(`[${name}] launchOnly allows chest_bronze + INSTANT and persists order + reservation`, async () => {
    const engine = make({ bronzeLaunchOnly: true });
    assert.equal(engine.bronzeLaunchOnly, true);
    const W = wallet('33');
    const order = await engine.createOrderIntent(W, null, NOW, {
      skuId: 'chest_bronze', openMode: 'INSTANT', idempotencyKey: 'bronze-ok-0001',
    });
    assert.equal(order.skuId, 'chest_bronze');
    assert.equal(order.openMode, 'INSTANT');
    assert.equal(order.status, 'PENDING_PAYMENT');
    assert.equal(order.a9AmountRaw, CHEST_MALL_CATALOG.chest_bronze.baseA9Raw);
    assert.equal((await engine.listOrders(W)).length, 1);
    const reservation = await engine.repo.getReservation(order.orderId);
    assert.ok(reservation, 'reservation must be persisted');
    assert.equal(reservation.status, 'ACTIVE');
    assert.equal(String(reservation.baseA9Raw), CHEST_MALL_CATALOG.chest_bronze.baseA9Raw);
  });

  test(`[${name}] launchOnly rejects the other 5 SKUs with SKU_NOT_OPEN and no side effects`, async () => {
    const engine = make({ bronzeLaunchOnly: true });
    const W = wallet('34');
    for (const skuId of NON_BRONZE_SKUS) {
      await assert.rejects(
        engine.createOrderIntent(W, null, NOW, { skuId, idempotencyKey: `bad-${skuId}-0001` }),
        (e) => e instanceof PresaleError && e.code === 'SKU_NOT_OPEN',
        skuId,
      );
    }
    assert.equal((await engine.listOrders(W)).length, 0);
    const quota = await engine.getQuota(W, NOW);
    assert.equal(quota.usedQuotaNano, '0');
    assert.equal(quota.remainingPoolA9Raw, engine.totalCapA9Raw.toString());
  });

  test(`[${name}] launchOnly rejects amount-only legacy path with SKU_NOT_OPEN`, async () => {
    const engine = make({ bronzeLaunchOnly: true });
    const W = wallet('35');
    await assert.rejects(
      engine.createOrderIntent(W, '4.99', NOW, {}),
      (e) => e instanceof PresaleError && e.code === 'SKU_NOT_OPEN',
    );
    await assert.rejects(
      engine.createOrderIntent(W, '9.99', NOW, { openMode: 'INSTANT' }),
      (e) => e instanceof PresaleError && e.code === 'SKU_NOT_OPEN',
    );
    assert.equal((await engine.listOrders(W)).length, 0);
  });

  test(`[${name}] launchOnly rejects BOOST even for chest_bronze`, async () => {
    const engine = make({ bronzeLaunchOnly: true });
    const W = wallet('36');
    await assert.rejects(
      engine.createOrderIntent(W, null, NOW, { skuId: 'chest_bronze', openMode: 'BOOST' }),
      (e) => e instanceof PresaleError && e.code === 'OPEN_MODE_NOT_OPEN',
    );
    assert.equal((await engine.listOrders(W)).length, 0);
  });

  test(`[${name}] launchOnly still respects closed presale flag`, async () => {
    const engine = make({ open: false, bronzeLaunchOnly: true });
    await assert.rejects(
      engine.createOrderIntent(wallet('37'), null, NOW, { skuId: 'chest_bronze', openMode: 'INSTANT' }),
      (e) => e instanceof PresaleError && e.code === 'PRESALE_CLOSED',
    );
  });

  test(`[${name}] launchOnly idempotency replay returns one order and never bypasses whitelist`, async () => {
    const engine = make({ bronzeLaunchOnly: true });
    const W = wallet('38');
    const opts = { skuId: 'chest_bronze', openMode: 'INSTANT', idempotencyKey: 'bronze-replay-01' };
    const first = await engine.createOrderIntent(W, null, NOW, opts);
    const replay = await engine.createOrderIntent(W, null, NOW + 2, opts);
    assert.equal(replay.orderId, first.orderId);
    await assert.rejects(
      engine.createOrderIntent(W, null, NOW + 3, { ...opts, skuId: 'chest_silver' }),
      (e) => e instanceof PresaleError && e.code === 'SKU_NOT_OPEN',
    );
    await assert.rejects(
      engine.createOrderIntent(W, null, NOW + 4, { ...opts, openMode: 'BOOST' }),
      (e) => e instanceof PresaleError && e.code === 'OPEN_MODE_NOT_OPEN',
    );
    assert.equal((await engine.listOrders(W)).length, 1);
  });

  test(`[${name}] launchOnly=false keeps legacy 6-SKU/BOOST/amount behavior unchanged`, async () => {
    const engine = make();
    assert.equal(engine.bronzeLaunchOnly, false);
    let index = 0;
    for (const skuId of ALL_SKUS) {
      const order = await engine.createOrderIntent(wallet((0x40 + index++).toString(16)), null, NOW, {
        skuId, openMode: 'INSTANT',
      });
      assert.equal(order.skuId, skuId);
    }
    const boost = await engine.createOrderIntent(wallet('51'), null, NOW, {
      skuId: 'chest_silver', openMode: 'BOOST',
    });
    assert.equal(boost.openMode, 'BOOST');
    const legacyAmount = await engine.createOrderIntent(wallet('52'), '4.99', NOW, {});
    assert.equal(legacyAmount.skuId, 'chest_silver');
  });
}

test('route /api/presale/intent fast-rejects non-bronze, amount-only and BOOST before heartbeat/engine', async () => {
  const { route, presaleEngine } = await makeRoute({
    envOverrides: { A9_BRONZE_LAUNCH_ONLY: '1', A9_PRESALE_OPEN: '1', A9_REQUIRE_RUNNER_HEARTBEAT: '1' },
    engineOptions: { bronzeLaunchOnly: true },
  });
  const session = await newSession(route);
  for (const skuId of NON_BRONZE_SKUS) {
    const res = await route({
      method: 'POST', pathname: '/api/presale/intent', headers: session, body: { skuId }, nowSec: NOW,
    });
    assert.equal(res.status, 403, skuId);
    assert.equal(res.body.error.code, 'SKU_NOT_OPEN', skuId);
  }
  const amountOnly = await route({
    method: 'POST', pathname: '/api/presale/intent', headers: session, body: { gramAmount: '4.99' }, nowSec: NOW,
  });
  assert.equal(amountOnly.status, 403);
  assert.equal(amountOnly.body.error.code, 'SKU_NOT_OPEN');
  const boost = await route({
    method: 'POST', pathname: '/api/presale/intent', headers: session,
    body: { skuId: 'chest_bronze', openMode: 'BOOST' }, nowSec: NOW,
  });
  assert.equal(boost.status, 403);
  assert.equal(boost.body.error.code, 'OPEN_MODE_NOT_OPEN');
  assert.equal(presaleEngine.repo.orders.size, 0);
});

test('route /api/presale/intent with launchOnly sells bronze INSTANT, replays once, and respects closure', async () => {
  const { route, presaleEngine } = await makeRoute({
    envOverrides: { A9_BRONZE_LAUNCH_ONLY: '1', A9_PRESALE_OPEN: '1' },
    engineOptions: { bronzeLaunchOnly: true },
  });
  const session = await newSession(route);
  const buy = (body, key) => route({
    method: 'POST', pathname: '/api/presale/intent',
    headers: { ...session, ...(key ? { 'x-idempotency-key': key } : {}) },
    body, nowSec: NOW,
  });

  const first = await buy({ skuId: 'chest_bronze' }, 'bronze-route-0001');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.skuId, 'chest_bronze');
  assert.equal(first.body.data.openMode, 'INSTANT');
  const orderWallet = first.body.data.walletAddress;
  assert.ok(orderWallet);
  assert.equal((await presaleEngine.listOrders(orderWallet)).length, 1);

  const replay = await buy({ skuId: 'chest_bronze' }, 'bronze-route-0001');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.orderId, first.body.data.orderId);

  const forbiddenReplay = await buy({ skuId: 'chest_silver' }, 'bronze-route-0001');
  assert.equal(forbiddenReplay.status, 403);
  assert.equal(forbiddenReplay.body.error.code, 'SKU_NOT_OPEN');

  const boostReplay = await buy({ skuId: 'chest_bronze', openMode: 'BOOST' }, 'bronze-route-0001');
  assert.equal(boostReplay.status, 403);
  assert.equal(boostReplay.body.error.code, 'OPEN_MODE_NOT_OPEN');

  const distinctForbidden = await buy({ skuId: 'chest_gold' }, 'bronze-route-0002');
  assert.equal(distinctForbidden.status, 403);
  assert.equal(distinctForbidden.body.error.code, 'SKU_NOT_OPEN');
  assert.equal((await presaleEngine.listOrders(orderWallet)).length, 1, 'only the single bronze order may exist');

  const closed = await makeRoute({
    envOverrides: { A9_BRONZE_LAUNCH_ONLY: '1', A9_PRESALE_OPEN: '0' },
    engineOptions: { bronzeLaunchOnly: true, open: false },
  });
  const closedSession = await newSession(closed.route);
  const denied = await closed.route({
    method: 'POST', pathname: '/api/presale/intent', headers: closedSession,
    body: { skuId: 'chest_bronze' }, nowSec: NOW,
  });
  assert.equal(denied.status, 400);
  assert.equal(denied.body.error.code, 'PRESALE_CLOSED');
});

test('launchOnly disabled keeps route behavior for all SKUs, BOOST and amount-only orders', async () => {
  const { route } = await makeRoute({
    envOverrides: { A9_PRESALE_OPEN: '1', A9_BRONZE_LAUNCH_ONLY: '0' },
    engineOptions: { bronzeLaunchOnly: false },
  });
  const cases = [
    { skuId: 'chest_silver' },
    { skuId: 'chest_silver', openMode: 'BOOST' },
    { gramAmount: '4.99' },
  ];
  for (const body of cases) {
    const session = await newSession(route);
    const res = await route({ method: 'POST', pathname: '/api/presale/intent', headers: session, body, nowSec: NOW });
    assert.equal(res.status, 200, JSON.stringify({ body, res: res.body }));
    assert.equal(res.body.data.skuId, 'chest_silver');
  }
});

test('/api/config exposes launchOnly/allowedSkus/bronzeOnly and forces chestMall.openEnabled off when enabled', async () => {
  const chestEngine = new ChestEngine();
  const { route: enabled } = await makeRoute({
    envOverrides: { A9_BRONZE_LAUNCH_ONLY: '1', A9_PRESALE_OPEN: '1', A9_CHEST_OPEN_ENABLED: '1' },
    engineOptions: { bronzeLaunchOnly: true },
    chestEngine,
  });
  const enabledCfg = await enabled({ method: 'GET', pathname: '/api/config', nowSec: NOW });
  assert.equal(enabledCfg.status, 200);
  const data = enabledCfg.body.data;
  assert.equal(data.presaleHotWallet.launchOnly, true);
  assert.equal(data.presaleHotWallet.open, true, 'open must still reflect A9_PRESALE_OPEN');
  assert.deepEqual(data.presaleHotWallet.allowedSkus, ['chest_bronze']);
  assert.equal(data.chestMall.openEnabled, false);
  assert.equal(data.chestMall.bronzeOnly, true);
  assert.equal(data.chestMall.skus.length, 6);

  const { route: disabled } = await makeRoute({
    envOverrides: { A9_BRONZE_LAUNCH_ONLY: '0', A9_PRESALE_OPEN: '1', A9_CHEST_OPEN_ENABLED: '1' },
    engineOptions: { bronzeLaunchOnly: false },
    chestEngine,
  });
  const disabledCfg = await disabled({ method: 'GET', pathname: '/api/config', nowSec: NOW });
  assert.equal(disabledCfg.status, 200);
  const d = disabledCfg.body.data;
  assert.equal(d.presaleHotWallet.launchOnly, false);
  assert.equal(d.presaleHotWallet.open, true);
  assert.deepEqual(d.presaleHotWallet.allowedSkus, ALL_SKUS);
  assert.equal(d.chestMall.openEnabled, true);
  assert.equal(d.chestMall.bronzeOnly, false);

  const { route: closed } = await makeRoute({
    envOverrides: { A9_BRONZE_LAUNCH_ONLY: '1', A9_PRESALE_OPEN: '0', A9_CHEST_OPEN_ENABLED: '1' },
    engineOptions: { bronzeLaunchOnly: true, open: false },
    chestEngine,
  });
  const closedCfg = await closed({ method: 'GET', pathname: '/api/config', nowSec: NOW });
  assert.equal(closedCfg.body.data.presaleHotWallet.open, false);
  assert.equal(closedCfg.body.data.presaleHotWallet.launchOnly, true);
  assert.deepEqual(closedCfg.body.data.presaleHotWallet.allowedSkus, ['chest_bronze']);
  assert.equal(closedCfg.body.data.chestMall.openEnabled, false);
});

test('launchOnly rejects all free/assist chest write routes even if other gates are mis-enabled', async () => {
  const chestEngine = new ChestEngine();
  const { route } = await makeRoute({
    envOverrides: {
      A9_BRONZE_LAUNCH_ONLY: '1',
      A9_PRESALE_OPEN: '1',
      A9_CHEST_OPEN_ENABLED: '1',
      A9_CARD_MARKET_ENABLED: '1',
      A9_CARD_STAKE_ENABLED: '1',
    },
    engineOptions: { bronzeLaunchOnly: true },
    chestEngine,
  });
  const session = await newSession(route);
  for (const pathname of [
    '/api/chests/starter',
    '/api/chests/open-all',
    '/api/chests/ord_fixture/open',
    '/api/chests/chest_fixture/assist',
  ]) {
    const res = await route({
      method: 'POST', pathname, headers: session, body: {}, nowSec: NOW,
    });
    assert.equal(res.status, 403, pathname);
    assert.equal(res.body.error.code, 'CHEST_WRITE_DISABLED', pathname);
  }
  assert.equal(chestEngine.chests.size, 0, 'blocked write routes must not create or open any chest');
});

test('cf-worker /api/config surfaces launchOnly gate from env', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const env = {
    DB: db,
    A9_NETWORK: 'testnet',
    A9_ENVIRONMENT: 'local',
    A9_ALLOWED_ORIGINS: TEST_APP_ORIGIN,
    A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
    A9_PRESALE_HOT_WALLET_ADDRESS: HOT,
    A9_PILOT_MODE: 'public',
    A9_PRESALE_OPEN: '1',
    A9_CHEST_OPEN_ENABLED: '1',
    A9_BRONZE_LAUNCH_ONLY: '1',
  };
  const res = await worker.fetch(
    new Request('https://api.a9.example/api/config', { headers: { 'cf-connecting-ip': '198.51.100.88' } }),
    env,
    { waitUntil() {} },
  );
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.data.presaleHotWallet.launchOnly, true);
  assert.equal(body.data.presaleHotWallet.open, true);
  assert.deepEqual(body.data.presaleHotWallet.allowedSkus, ['chest_bronze']);
  assert.equal(body.data.chestMall.openEnabled, false);
  assert.equal(body.data.chestMall.bronzeOnly, true);
});

test('wrangler production/candidate default A9_BRONZE_LAUNCH_ONLY=0 without opening other gates', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const prodStart = toml.indexOf('[env.production.vars]');
  const candStart = toml.indexOf('[env.candidate.vars]');
  assert.ok(prodStart >= 0 && candStart > prodStart);
  const nextEnv = toml.indexOf('\n[env.', candStart + 1);
  const prod = toml.slice(prodStart, candStart);
  const cand = toml.slice(candStart, nextEnv === -1 ? undefined : nextEnv);
  for (const section of [prod, cand]) {
    assert.match(section, /^A9_BRONZE_LAUNCH_ONLY = "0"$/m);
    for (const key of [
      'A9_PRESALE_OPEN', 'A9_CHEST_OPEN_ENABLED', 'A9_BROADCAST_ENABLED',
      'A9_CARD_MARKET_ENABLED', 'A9_CARD_FUSE_ENABLED', 'A9_CARD_OFFICIAL_CAP_ENABLED', 'A9_CARD_STAKE_ENABLED',
    ]) {
      assert.match(section, new RegExp(`^${key} = "0"$`, 'm'), key);
    }
  }
});
