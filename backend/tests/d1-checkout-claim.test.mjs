import assert from 'node:assert/strict';
import test from 'node:test';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '1'.repeat(64);
const BUYER = '0:' + '2'.repeat(64);
const NOW = 1700000000;
const CLAIM_SEC = NOW + 5;
const patch = { status: 'BROADCASTING', queryId: '999', attempts: 1, updatedAt: CLAIM_SEC };

async function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const store = new D1PresaleStore({ db, hotWalletAddress: HOT, network: 'testnet', open: true });
  const { repo } = store;
  const intent = await store.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
  await store.ingestInbound({ txHash: 'aa'.repeat(32), utime: NOW + 1, finality: 'finalized',
    from: BUYER, to: HOT, valueNano: intent.payTonNano, memo: intent.memo }, NOW + 1);
  assert.equal(await store.queueConfirmedPayouts(NOW + 1), 1);
  const order = await repo.getOrder(intent.orderId);
  const payout = await repo.getPayout('a9:' + intent.orderId);
  const key = 'presale_payout:' + HOT;
  await repo.acquireRunnerLease(key, 'test', 120, NOW);
  const lease = await repo.getRunnerLease(key);
  const claim = () => repo.claimPayout(payout.payoutId, ['PENDING'], patch,
    { expectCheckout: { order, payout }, nowSec: CLAIM_SEC, lease });
  return { db, repo, order, payout, lease, claim };
}

const changes = [
  "UPDATE presale_orders SET status='NEEDS_REVIEW'",
  "UPDATE presale_orders SET inbound_tx_hash=NULL",
  "UPDATE presale_orders SET a9_amount_raw='1'",
  "UPDATE presale_orders SET ton_nano='1'",
  "UPDATE presale_orders SET bonus_a9_raw='10'",
  "UPDATE presale_orders SET wallet_address='other'",
  "UPDATE presale_orders SET memo='other'",
  "UPDATE presale_payouts SET kind='REFUND'",
  "UPDATE presale_payouts SET order_id='other'",
  "UPDATE presale_payouts SET recipient='other'",
  "UPDATE presale_payouts SET amount='9'",
  "UPDATE presale_payouts SET query_id='1'",
  "UPDATE presale_payouts SET inbound_tx_hash='other'",
  "UPDATE presale_payouts SET tx_hash='unknown'",
];

test('领取原子校验会拒绝同一秒内的订单和出款变更，旧报价也不能匹配', async () => {
  const { db, claim, order } = await fixture();
  for (const sql of changes) {
    db.exec('SAVEPOINT change');
    db.exec(sql);
    assert.equal(await claim(), false, sql);
    assert.equal((await db.prepare('SELECT status FROM presale_payouts').first()).status, 'PENDING');
    db.exec('ROLLBACK TO change; RELEASE change');
  }
  order.checkoutQuoteJson += ' ';
  assert.equal(await claim(), false);
});

test('签名前复验领取后的出款、原订单和未过期租约，使用新 query_id', async () => {
  const { db, repo, order, payout, lease, claim } = await fixture();
  assert.equal(await claim(), true);
  const claimed = { ...payout, ...patch };
  const verify = () => repo.checkClaimedCheckout(order, claimed, lease, CLAIM_SEC);
  assert.equal(await verify(), true);
  assert.equal(await repo.checkClaimedCheckout(order, payout, lease, CLAIM_SEC), false);
  assert.equal(await repo.checkClaimedCheckout(order, claimed, lease, lease.until), false);
  assert.equal(await repo.checkClaimedCheckout(order, claimed, { ...lease, epoch: lease.epoch + 1 }, CLAIM_SEC), false);
  for (const sql of [...changes, "UPDATE presale_payouts SET status='SENT'", 'UPDATE presale_payouts SET attempts=2']) {
    db.exec('SAVEPOINT change');
    db.exec(sql);
    assert.equal(await verify(), false, sql);
    db.exec('ROLLBACK TO change; RELEASE change');
  }
  assert.equal(await verify(), true);
});

test('发送后订单转人工核对则返回冲突，保留已发送哈希，不能覆盖订单状态', async () => {
  const { db, repo, payout, order, lease, claim } = await fixture();
  assert.equal(await claim(), true);
  db.exec("UPDATE presale_orders SET status='NEEDS_REVIEW'");
  assert.equal(await repo.markPayoutSent(payout.payoutId, 'A9', order.orderId, payout.inboundTxHash,
    'known-hash', CLAIM_SEC + 1, { lease, expectAttempts: 1, expectQueryId: patch.queryId }), false);
  const sent = await repo.getPayout(payout.payoutId);
  assert.equal(sent.status, 'SENT');
  assert.equal(sent.txHash, 'known-hash');
  assert.equal((await repo.getOrder(order.orderId)).status, 'NEEDS_REVIEW');
});
