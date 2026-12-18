import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { PresaleEngine, REFUND_GAS_FEE_NANO, derivePayoutQueryId } from '../src/presale-hotwallet.mjs';
import { makeCheckoutQuote } from '../src/presale-checkout-quote.mjs';
import { CHEST_MALL_CATALOG } from '../src/chest-engine.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '1'.repeat(64);
const KEY = `presale_payout:${HOT}`;
const BUYER = '0:' + '2'.repeat(64);
const CHECKOUT = { hotWalletAddress: HOT, network: 'testnet', jettonMasterAddress: '0:' + 'a2'.repeat(32) };

function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const repo = new D1PresaleRepo({ db });
  const engine = new PresaleEngine({ ...CHECKOUT, repo });
  return { db, repo, engine };
}

async function seedPayout(db, { status = 'BROADCASTING', attempts = 1, queryId = '12345' } = {}) {
  // Seed the settled-order boundary using the same immutable quote format as checkout.
  const bronze = CHEST_MALL_CATALOG.chest_bronze;
  const order = { orderId: 'ord1', walletKey: BUYER, skuId: bronze.skuId, openMode: 'INSTANT',
    memo: 'buy:ord1', createdAt: 900, expiresAt: 1100,
    tonNano: BigInt(bronze.priceNano), a9AmountRaw: BigInt(bronze.baseA9Raw) };
  const quote = makeCheckoutQuote(order, { ...CHECKOUT, deliveryFeeNano: BigInt(bronze.deliveryFeeNano),
    refundFeeNano: REFUND_GAS_FEE_NANO, userFaultFeeNano: null });
  await db.prepare(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,sku_id,open_mode,ton_nano,
    a9_amount_raw,memo,status,inbound_tx_hash,expires_at,created_at,updated_at,checkout_quote_json)
    VALUES(?,?,?,?,?,?,?,?,'PAYOUT_PENDING','in1',?,?,1000,?)`)
    .bind(order.orderId, BUYER, BUYER, order.skuId, order.openMode, String(order.tonNano),
      String(order.a9AmountRaw), order.memo, order.expiresAt, order.createdAt, quote).run();
  await db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,order_id,sender,value_nano,memo,decision,reason,created_at)
    VALUES('in1','ord1',?,?,?,'CONFIRM','valid',1000)`)
    .bind(BUYER, String(order.tonNano + BigInt(bronze.deliveryFeeNano)), order.memo).run();
  await db.prepare(`INSERT INTO presale_payouts(payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,created_at,updated_at)
    VALUES('a9:ord1','ord1','in1','A9',?,?,?,?,?,1000,1000)`)
    .bind(BUYER, String(order.a9AmountRaw), queryId, status, attempts).run();
}

test('lease_epoch 单调递增：旧 owner 在过期后接管只能拿到新 epoch', async () => {
  const { repo } = fixture();
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-A', 120, 1000), true);
  const first = await repo.getRunnerLease(KEY);
  assert.deepEqual({ owner: first.owner, epoch: first.epoch }, { owner: 'daemon-A', epoch: 1 });
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-B', 120, 1000), false, '租约未过期不允许抢占');
  assert.equal(await repo.renewRunnerLease(KEY, 'daemon-A', 120, 1050, 1), true);
  assert.equal(await repo.renewRunnerLease(KEY, 'daemon-A', 120, 1050, 0), false, '旧 epoch 无权续租');
  assert.equal(await repo.releaseRunnerLease(KEY, 'daemon-A', 0), false, '旧 epoch 无权释放');
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-B', 120, 1200), true);
  const second = await repo.getRunnerLease(KEY);
  assert.equal(second.owner, 'daemon-B');
  assert.equal(second.epoch, 2);
  assert.ok(second.epoch > first.epoch);
});

test('旧 daemon 的 lease epoch 无法回写 payout 与订单状态', async () => {
  const { db, repo } = fixture();
  await seedPayout(db);
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-old', 120, 1000), true);
  const oldLease = { key: KEY, owner: 'daemon-old', epoch: 1 };
  // 新 owner 接管（epoch=2）之后，旧 daemon 的所有状态写入必须被拒绝。
  await db.prepare('UPDATE runner_leases SET owner_id=?,lease_epoch=2,lease_until=? WHERE lease_key=?')
    .bind('daemon-new', 1300, KEY).run();
  const ok = await repo.markPayoutSent('a9:ord1', 'A9', 'ord1', 'in1', 'hash-from-old', 1100, { lease: oldLease });
  assert.equal(ok, false);
  const payout = await repo.getPayout('a9:ord1');
  assert.equal(payout.status, 'BROADCASTING');
  assert.equal(payout.txHash, null);
  const order = await repo.getOrder('ord1');
  assert.equal(order.status, 'PAYOUT_PENDING');
  assert.equal(order.payoutTxHash, null);
  // 新 epoch 可以正常推进
  const newLease = { key: KEY, owner: 'daemon-new', epoch: 2 };
  assert.equal(await repo.markPayoutSent('a9:ord1', 'A9', 'ord1', 'in1', 'hash-from-new', 1101, { lease: newLease }), true);
  assert.equal((await repo.getPayout('a9:ord1')).status, 'SENT');
  assert.equal((await repo.getOrder('ord1')).status, 'PAYOUT_SENT');
});

test('claimPayout 带租约 fencing，无法覆盖新 daemon 已领取的 BROADCASTING', async () => {
  const { db, repo } = fixture();
  await seedPayout(db, { status: 'PENDING', attempts: 0, queryId: '1' });
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-old', 120, 1000), true);
  const claimed = await repo.claimPayout('a9:ord1', ['PENDING'], { status: 'BROADCASTING', attempts: 1, queryId: '999', updatedAt: 1001 },
    { expectAttempts: 0, lease: { key: KEY, owner: 'daemon-old', epoch: 1 }, nowSec: 1001 });
  assert.equal(claimed, true);
  assert.equal((await repo.getPayout('a9:ord1')).queryId, '999');
  assert.equal(await repo.claimPayout('a9:ord1', ['PENDING'], { status: 'BROADCASTING', attempts: 1, queryId: '999', updatedAt: 1002 },
    { expectAttempts: 0, lease: { key: KEY, owner: 'daemon-old', epoch: 1 }, nowSec: 1002 }), false);
});

test('缺失 runner_leases 列时资金路径 fail-closed（不静默放行）', async () => {
  const { db, repo } = fixture();
  const noEpoch = createSqliteD1(FRESH_SCHEMA);
  noEpoch.exec('CREATE TABLE legacy_leases AS SELECT lease_key,owner_id,lease_until,updated_at FROM runner_leases');
  noEpoch.exec('DROP TABLE runner_leases');
  noEpoch.exec('ALTER TABLE legacy_leases RENAME TO runner_leases');
  const legacyRepo = new D1PresaleRepo({ db: noEpoch });
  await assert.rejects(() => legacyRepo.acquireRunnerLease(KEY, 'daemon', 120, 1000));
  assert.ok(repo, '对照仓库仍然可用');
});

test('租约到期但无人接管时，旧进程不得回写资金状态（lease_until 必须参与 fencing）', async () => {
  const { db, repo } = fixture();
  await seedPayout(db, { status: 'BROADCASTING', attempts: 1, queryId: '12345' });
  // A 在 t=1000 领取 30s 租约（until=1030），此后无人接管。
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-A', 30, 1000), true);
  const staleLease = { key: KEY, owner: 'daemon-A', epoch: 1 };
  // t=2000：租约已过期且无人接管。仅校验 owner+epoch 会误放行，校验 lease_until 才拒绝。
  assert.equal(await repo.markPayoutSent('a9:ord1', 'A9', 'ord1', 'in1', 'hash-from-expired', 2000, {
    lease: staleLease, nowSec: 2000,
  }), false, '过期租约不得回写 payout');
  const proof = confirmedA9Fixture(await repo.getPayout('a9:ord1'), HOT);
  assert.equal(await repo.completeA9('a9:ord1', 'ord1', proof.txHash, null, 2000, {
    lease: staleLease, nowSec: 2000, a9Receipt: proof.a9Receipt,
  }), false, '过期租约不得确认订单');
  const payout = await repo.getPayout('a9:ord1');
  assert.equal(payout.status, 'BROADCASTING');
  assert.equal(payout.txHash, null);
  assert.equal((await repo.getOrder('ord1')).status, 'PAYOUT_PENDING');
  // 缺少 nowSec 时 fail-closed，绝不静默放行。
  assert.equal(await repo.markPayoutRetry('a9:ord1', 'A9', 'ord1', 'in1', {}, 2000, { lease: staleLease }), false);
});

test('过期租约不得被旧 owner 续租复活', async () => {
  const { repo } = fixture();
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-A', 30, 1000), true); // until=1030
  assert.equal(await repo.renewRunnerLease(KEY, 'daemon-A', 120, 2000, 1), false, '过期后不得续租');
  assert.equal((await repo.getRunnerLease(KEY)).epoch, 1, '失败的续租不得推进 epoch');
});

test('正常释放后重新领取，epoch 不回退到 1（软释放保留水位）', async () => {
  const { repo } = fixture();
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-A', 120, 1000), true);
  assert.equal((await repo.getRunnerLease(KEY)).epoch, 1);
  assert.equal(await repo.releaseRunnerLease(KEY, 'daemon-A', 1), true, '正常释放');
  const released = await repo.getRunnerLease(KEY);
  assert.equal(released.epoch, 1, '释放后 epoch 水位必须保留');
  assert.equal(released.until, 0, '释放后租约立即到期');
  // 重新领取必须 epoch=2，绝不能回到 1，否则旧 daemon 的 epoch=1 快照又可匹配。
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-B', 120, 1100), true);
  const reacquired = await repo.getRunnerLease(KEY);
  assert.equal(reacquired.owner, 'daemon-B');
  assert.equal(reacquired.epoch, 2, 'epoch 单调递增，不回退');
  const staleA = { key: KEY, owner: 'daemon-A', epoch: 1 };
  assert.equal(await repo.renewRunnerLease(KEY, 'daemon-A', 120, 1100, 1), false, '旧 owner 无法续租');
  assert.equal(reacquired.epoch, 2);
  assert.ok(staleA.epoch < reacquired.epoch);
});

test('核链等待跨过租约到期且无人接管：写入点实时时间阻止旧任务改出账/订单（正常入口）', async () => {
  const { db, repo } = fixture();
  const T = 2000;
  // BROADCASTING 且 updatedAt 足够旧，进入 verifier 核链路径。
  const qid = await derivePayoutQueryId({ kind: 'A9', orderId: 'ord1', inboundTxHash: 'in1', attempt: 1 });
  await seedPayout(db, { status: 'BROADCASTING', attempts: 1, queryId: qid });
  await db.prepare('UPDATE presale_payouts SET updated_at = ? WHERE payout_id = ?').bind(T - 300, 'a9:ord1').run();
  assert.equal(await repo.acquireRunnerLease(KEY, 'daemon-old', 30, T), true);

  let broadcasts = 0;
  let verifications = 0;
  const engine = new PresaleEngine({ ...CHECKOUT, repo });
  const result = await engine.processPayouts(T, {
    leaseOwnerId: 'daemon-old',
    a9Broadcaster: async () => { broadcasts += 1; return { txHash: `late-${broadcasts}` }; },
    // 核链期间：把租约置为 T+1（仍晚于 curSec=T），并真实等待 >1s 让 liveNowSec() 达到 T+1。
    // 旧实现用 curSec=T 会通过 lease_until>T 守卫；写入点实时时间 T+1 必须拒绝。
    verifier: async (p) => {
      verifications += 1;
      await db.prepare('UPDATE runner_leases SET lease_until = ? WHERE lease_key = ?').bind(T + 1, KEY).run();
      await new Promise((r) => setTimeout(r, 1100));
      return confirmedA9Fixture(p, HOT);
    },
  });

  // 旧任务不得修改 payout 与关联订单。
  const payout = await repo.getPayout('a9:ord1');
  assert.equal(payout.status, 'BROADCASTING', '核链后租约已到期，不得确认出账');
  assert.equal(payout.txHash, null);
  assert.equal((await repo.getOrder('ord1')).status, 'PAYOUT_PENDING', '关联订单不得被旧任务改写');
  assert.equal(broadcasts, 0, '不得重复广播');
  assert.equal(verifications, 1, '有效报价和回执必须到达核链路径');
  assert.equal(result.confirmed, 0, '不得确认出账');
});

test('双 daemon 并发：只有一个持有租约，另一个必须跳过本轮出账', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await seedPayout(db, { status: 'PENDING', attempts: 0, queryId: '42' });
  const engineA = new PresaleEngine({ ...CHECKOUT, repo: new D1PresaleRepo({ db }), requireRunnerLease: true });
  const engineB = new PresaleEngine({ ...CHECKOUT, repo: new D1PresaleRepo({ db }), requireRunnerLease: true });
  let broadcasts = 0;
  const broadcaster = async () => { broadcasts += 1; return { txHash: `hash-${broadcasts}` }; };
  const [a, b] = await Promise.all([
    engineA.processPayouts(1000, { a9Broadcaster: broadcaster, batchLimit: 1 }),
    engineB.processPayouts(1000, { a9Broadcaster: broadcaster, batchLimit: 1 }),
  ]);
  assert.equal([a.skipped, b.skipped].filter(Boolean).length, 1, '两个 daemon 必须恰好一个被租约挡下');
  assert.equal(broadcasts, 1, '同一 payout 不得被两个实例重复广播');
});

test('slow broadcast renews its lease and keeps another daemon out', async () => {
  const { db, repo, engine } = fixture();
  await seedPayout(db, { status: 'PENDING', attempts: 0, queryId: '42' });
  let broadcasts = 0;
  const result = await engine.processPayouts(1000, {
    leaseOwnerId: 'slow-daemon', leaseTtlSec: 10,
    a9Broadcaster: async () => {
      broadcasts++;
      await new Promise(resolve => setTimeout(resolve, 3800));
      assert.equal(await repo.acquireRunnerLease(KEY, 'other-daemon', 10, 1011), false);
      return { txHash: 'slow-success' };
    },
  });
  assert.equal(result.broadcast, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(broadcasts, 1);
  assert.equal((await repo.getPayout('a9:ord1')).status, 'SENT');
});

test('lease renewal failure during broadcast leaves the payout for chain reconciliation', async () => {
  const { db, repo, engine } = fixture();
  await seedPayout(db, { status: 'PENDING', attempts: 0, queryId: '42' });
  const renew = repo.renewRunnerLease.bind(repo);
  let renewals = 0;
  repo.renewRunnerLease = async (...args) => ++renewals === 2 ? false : renew(...args);
  let broadcasts = 0;
  const result = await engine.processPayouts(1000, {
    leaseOwnerId: 'slow-daemon', leaseTtlSec: 10,
    a9Broadcaster: async () => {
      broadcasts++;
      await new Promise(resolve => setTimeout(resolve, 3800));
      return { txHash: 'possibly-sent' };
    },
  });
  assert.equal(result.skipped, true);
  assert.equal(result.errors[0].code, 'LEASE_RENEW_FAILED');
  assert.equal((await repo.getPayout('a9:ord1')).status, 'BROADCASTING');
  const recovered = await engine.processPayouts(1300, {
    a9Broadcaster: async () => { broadcasts++; return { txHash: 'duplicate' }; },
    verifier: async (p) => confirmedA9Fixture(p, HOT),
  });
  assert.equal(recovered.confirmed, 1);
  assert.equal(broadcasts, 1);
  assert.equal((await repo.getPayout('a9:ord1')).status, 'CONFIRMED');
});
