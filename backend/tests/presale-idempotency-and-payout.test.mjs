#!/usr/bin/env node
// 商城下单幂等 / 原子限额 / 出账退避 的回归测试（Memory 与 D1-SQLite 双后端）。
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { MemoryIdentityStore } from '../src/auth.mjs';
import {
  PresaleHotWalletEngine, PresaleError, MAX_UNPAID_ORDERS_PER_WALLET, PAYOUT_STATUS,
  MAX_PAYOUT_ATTEMPTS, payoutRetryDelaySec, ORDER_TTL_SEC, STALE_BROADCAST_SEC,
} from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { formatTonAddress, parseTonAddress } from '../src/ton-address.mjs';
import {
  createSqliteD1, FRESH_SCHEMA, MIGRATIONS, makeV4R2Wallet, proveWalletSession, TEST_APP_ORIGIN, TEST_BOT_TOKEN,
} from './helpers/test-env.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const HOT = '0:' + '11'.repeat(32);
const NOW = 1_700_000_000;

const BACKENDS = [
  ['memory', () => new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true })],
  ['d1-sqlite', () => new D1PresaleStore({ db: createSqliteD1(FRESH_SCHEMA), hotWalletAddress: HOT, open: true })],
];

function friendly(raw) {
  const parsed = parseTonAddress(raw);
  return formatTonAddress(parsed.workchain, parsed.hash, { bounceable: true });
}

await test('idempotency key contract: 8-128 chars from [A-Za-z0-9._:-]', async () => {
  const engine = BACKENDS[0][1]();
  let index = 0;
  const wallet = () => friendly(`0:${String(++index).padStart(3, '0').repeat(32).slice(0, 64)}`);
  for (const key of ['abcdefgh', 'A1._:-bcd', 'k'.repeat(128), ' order.key:1 ']) {
    const order = await engine.createOrderIntent(wallet(), null, NOW, { skuId: 'chest_bronze', idempotencyKey: key.trim() });
    assert.ok(order.orderId, key);
  }
  for (const key of ['short', 'k'.repeat(129), 'has space', 'has/slash', 'emoji🚀key', '']) {
    await assert.rejects(engine.createOrderIntent(wallet(), null, NOW, { skuId: 'chest_bronze', idempotencyKey: key }),
      (e) => e instanceof PresaleError && ['BAD_IDEMPOTENCY_KEY', 'IDEMPOTENCY_CONFLICT'].includes(e.code), key);
  }
});

for (const [name, make] of BACKENDS) {
  await test(`[${name}] same key + same params reuse one order; changed params conflict`, async () => {
    const engine = make();
    const W = friendly('0:' + 'bc'.repeat(32));
    const opts = { skuId: 'chest_silver', idempotencyKey: 'intent-0001' };
    const first = await engine.createOrderIntent(W, null, NOW, opts);
    const replay = await engine.createOrderIntent(W, null, NOW + 5, opts);
    assert.equal(replay.orderId, first.orderId);
    assert.equal(replay.status, first.status);
    assert.equal((await engine.listOrders(W)).length, 1);
    for (const changed of [{ ...opts, skuId: 'chest_bronze' }, { ...opts, openMode: 'BOOST' },
      { ...opts, referrerId: '0:' + 'ee'.repeat(32) }]) {
      await assert.rejects(engine.createOrderIntent(W, null, NOW, changed), { code: 'IDEMPOTENCY_CONFLICT' });
    }
    assert.equal((await engine.listOrders(W)).length, 1, 'a conflict must not create a second order');
  });

  await test(`[${name}] raw / friendly / non-bounceable spellings of one wallet share the same order`, async () => {
    const engine = make();
    const raw = '0:' + 'cd'.repeat(32);
    const parsed = parseTonAddress(raw);
    const aliases = [
      raw,
      formatTonAddress(parsed.workchain, parsed.hash, { bounceable: true }),
      formatTonAddress(parsed.workchain, parsed.hash, { bounceable: false }),
      formatTonAddress(parsed.workchain, parsed.hash, { testOnly: true }),
    ];
    const opts = { skuId: 'chest_bronze', idempotencyKey: 'alias-key-01' };
    const orders = [];
    for (const address of aliases) orders.push(await engine.createOrderIntent(address, null, NOW, opts));
    assert.equal(new Set(orders.map((o) => o.orderId)).size, 1);
    assert.equal((await engine.listOrders(raw)).length, 1);
  });

  await test(`[${name}] unpaid limit is ${MAX_UNPAID_ORDERS_PER_WALLET}, replay still readable at full capacity`, async () => {
    const engine = make();
    const W = friendly('0:' + 'de'.repeat(32));
    const keys = ['cap-key-001', 'cap-key-002', 'cap-key-003', 'cap-key-004'];
    const created = [];
    for (const key of keys.slice(0, MAX_UNPAID_ORDERS_PER_WALLET)) {
      created.push(await engine.createOrderIntent(W, null, NOW, { skuId: 'chest_bronze', idempotencyKey: key }));
    }
    await assert.rejects(engine.createOrderIntent(W, null, NOW, { skuId: 'chest_bronze', idempotencyKey: keys[3] }),
      { code: 'PENDING_ORDER_LIMIT' });
    // 满额时仍必须能读回原订单（先判幂等，再判上限）
    const replay = await engine.createOrderIntent(W, null, NOW + 1, { skuId: 'chest_bronze', idempotencyKey: keys[0] });
    assert.equal(replay.orderId, created[0].orderId);
    assert.equal((await engine.listOrders(W)).length, MAX_UNPAID_ORDERS_PER_WALLET);
    // 过期后释放额度
    const later = NOW + ORDER_TTL_SEC + 5;
    const fresh = await engine.createOrderIntent(W, null, later, { skuId: 'chest_bronze', idempotencyKey: keys[3] });
    assert.ok(fresh.orderId);
    assert.equal((await engine.listOrders(W)).length, MAX_UNPAID_ORDERS_PER_WALLET + 1);
  });

  await test(`[${name}] concurrent distinct keys never exceed the cap`, async () => {
    const engine = make();
    const W = friendly('0:' + 'ef'.repeat(32));
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
      engine.createOrderIntent(W, null, NOW, { skuId: 'chest_bronze', idempotencyKey: `concurrent-${i}` })));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, MAX_UNPAID_ORDERS_PER_WALLET);
    assert.ok(rejected.every((r) => r.reason.code === 'PENDING_ORDER_LIMIT'));
    assert.equal((await engine.listOrders(W)).length, MAX_UNPAID_ORDERS_PER_WALLET);
  });

  await test(`[${name}] payout claim is version-locked so a stale runner cannot double-broadcast`, async () => {
    const engine = make();
    const W = friendly('0:' + 'a1'.repeat(32));
    const order = await engine.createOrderIntent(W, null, NOW, { skuId: 'chest_bronze' });
    await engine.ingestInbound({
      txHash: 'in-claim', finality: 'finalized', from: W, to: HOT, valueNano: order.payTonNano, memo: order.memo,
    }, NOW + 1);
    await engine.queueConfirmedPayouts(NOW + 2);
    const [p] = await engine.repo.listOpenPayouts();
    assert.ok(p, 'payout expected');
    let broadcasts = 0;
    const broadcaster = async () => { broadcasts += 1; return { txHash: `out-${broadcasts}` }; };
    await engine.processPayouts(NOW + 3, { a9Broadcaster: broadcaster });
    assert.equal(broadcasts, 1);
    // 陈旧快照（attempts/updatedAt 仍是广播前）不得再次领取
    const claimedStale = await engine.repo.claimPayout(p.payoutId, [PAYOUT_STATUS.PENDING, PAYOUT_STATUS.RETRY],
      { status: PAYOUT_STATUS.BROADCASTING }, { expectUpdatedAt: p.updatedAt });
    assert.equal(claimedStale, false);
    await engine.processPayouts(NOW + 4, { a9Broadcaster: broadcaster, verifier: async () => ({ state: 'PENDING', txHash: 'out-1' }) });
    assert.equal(broadcasts, 1, 'no second broadcast inside the cooldown/verification window');
  });

  await test(`[${name}] retry cooldown grows with attempts and caps at max attempts`, async () => {
    const engine = make();
    const W = friendly('0:' + 'a2'.repeat(32));
    const order = await engine.createOrderIntent(W, null, NOW, { skuId: 'chest_bronze' });
    await engine.ingestInbound({
      txHash: 'in-retry', finality: 'finalized', from: W, to: HOT, valueNano: order.payTonNano, memo: order.memo,
    }, NOW + 1);
    await engine.queueConfirmedPayouts(NOW + 2);
    const [p] = await engine.repo.listOpenPayouts();
    // 确定性失败 -> RETRY，非模糊
    let attempts = 0;
    const failing = async () => { attempts += 1; throw Object.assign(new Error('insufficient hot wallet balance'), { deterministic: true }); };
    await engine.processPayouts(NOW + 3, { a9Broadcaster: failing });
    let row = await engine.repo.getPayout(p.payoutId);
    assert.equal(row.status, PAYOUT_STATUS.RETRY);
    assert.equal(row.ambiguous, false);
    const delay = payoutRetryDelaySec(row.attempts);
    assert.ok(delay > 0);
    // 冷却期内不再尝试
    await engine.processPayouts(NOW + 3 + Math.max(1, delay - 1), { a9Broadcaster: failing });
    assert.equal(attempts, 1, 'cooldown must suppress the retry');
    // 到期后重试，直到达到最大尝试次数并转人工
    let clock = NOW + 3 + delay;
    for (let i = 1; i < MAX_PAYOUT_ATTEMPTS + 2; i += 1) {
      await engine.processPayouts(clock, { a9Broadcaster: failing });
      row = await engine.repo.getPayout(p.payoutId);
      clock += Math.max(1, payoutRetryDelaySec(row.attempts || 1)) + 1;
    }
    row = await engine.repo.getPayout(p.payoutId);
    assert.equal(row.status, PAYOUT_STATUS.NEEDS_REVIEW);
    assert.ok(attempts <= MAX_PAYOUT_ATTEMPTS);
  });
}

// ---- HTTP 语义：409 冲突 / 429 超限 ----
const BASE_ENV = { A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet', A9_PILOT_MODE: 'public' };

await test('router maps idempotency conflicts to 409 and unpaid limit to 429', async () => {
  const identityStore = new MemoryIdentityStore();
  const presaleEngine = new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true });
  const route = createApiRouter({
    env: BASE_ENV,
    stateStore: {
      getTiming: () => ({ observationSeconds: 86400 }),
      getProtocolState: () => ({ currentRoundId: 1, successCount: 0 }),
      listRounds: () => [], getRound: () => null,
    },
    identityStore,
    presaleEngine,
  });
  const account = await makeV4R2Wallet();
  const headers = await proveWalletSession(route, account);
  const buy = (skuId, key) => route({
    method: 'POST', pathname: '/api/presale/intent', headers: { ...headers, ...(key ? { 'x-idempotency-key': key } : {}) },
    body: { skuId }, nowSec: 1000,
  });

  const first = await buy('chest_bronze', 'router-key-001');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const replay = await buy('chest_bronze', 'router-key-001');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.orderId, first.body.data.orderId);

  const conflict = await buy('chest_silver', 'router-key-001');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');

  // 填满额度后，第 4 张新单返回 429
  for (let i = 2; i <= MAX_UNPAID_ORDERS_PER_WALLET; i += 1) {
    const res = await buy('chest_bronze', `router-key-00${i}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  const limited = await buy('chest_bronze', 'router-key-999');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'PENDING_ORDER_LIMIT');
  // 满额时原订单仍可读取
  const stillThere = await buy('chest_bronze', 'router-key-001');
  assert.equal(stillThere.status, 200);
  assert.equal(stillThere.body.data.orderId, first.body.data.orderId);

  // 自助取消本人未付款订单立即释放额度，允许继续下单；重复取消返回 409
  const cancelRes = await route({
    method: 'POST', pathname: `/api/presale/orders/${first.body.data.orderId}/cancel`,
    headers, body: {}, nowSec: 1005,
  });
  assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));
  assert.equal(cancelRes.body.data.status, 'EXPIRED');
  const cancelAgain = await route({
    method: 'POST', pathname: `/api/presale/orders/${first.body.data.orderId}/cancel`,
    headers, body: {}, nowSec: 1006,
  });
  assert.equal(cancelAgain.status, 409);
  assert.equal(cancelAgain.body.error.code, 'ORDER_NOT_CANCELLABLE');
  const afterCancel = await buy('chest_bronze', 'router-key-999');
  assert.equal(afterCancel.status, 200, JSON.stringify(afterCancel.body));
});

for (const [name, make] of BACKENDS) {
  await test(`[${name}] cancelUnpaidOrder frees slot and late exact payment refunds automatically`, async () => {
    const engine = make();
    const W = friendly('0:' + 'ef'.repeat(32));
    const OTHER = friendly('0:' + 'fe'.repeat(32));
    const order = await engine.createOrderIntent(W, null, NOW, { skuId: 'chest_bronze', idempotencyKey: 'cancel-test-01' });
    await assert.rejects(engine.cancelUnpaidOrder(OTHER, order.orderId, NOW + 5), { code: 'ORDER_NOT_FOUND' });
    const cancelled = await engine.cancelUnpaidOrder(W, order.orderId, NOW + 5);
    assert.equal(cancelled.status, 'EXPIRED');
    await assert.rejects(engine.cancelUnpaidOrder(W, order.orderId, NOW + 6), { code: 'ORDER_NOT_CANCELLABLE' });
    // 取消后若延迟收到该订单精确付款，按既定过期规则自动走被动原路退款（扣 0.03 GRAM Gas）
    const late = await engine.ingestInbound({
      txHash: 'late-tx-' + name,
      finality: 'finalized',
      from: W,
      to: HOT,
      valueNano: order.payTonNano,
      memo: order.memo,
      utime: NOW + 10,
    }, NOW + 10);
    assert.equal(late.action, 'REFUND');
    assert.equal(late.reason, 'expired');
  });
}

await test('payout retry clock is deterministic and does not need a persisted next_retry_at', () => {
  // 现有实现以 updated_at + attempts 推导下次可重试时刻，无需新增列；
  // 该断言锁住行为，防止未来改成浮动/随机调度。
  assert.equal(payoutRetryDelaySec(1), 30);
  assert.equal(payoutRetryDelaySec(2), 60);
  assert.equal(payoutRetryDelaySec(3), 120);
  assert.equal(payoutRetryDelaySec(4), 240);
  assert.equal(payoutRetryDelaySec(5), 480);
  assert.equal(payoutRetryDelaySec(9), 480);
  assert.ok(STALE_BROADCAST_SEC > 0);
});

console.log(`\n${passed} tests passed`);
