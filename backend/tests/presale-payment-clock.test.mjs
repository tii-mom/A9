import test from 'node:test';
import assert from 'node:assert/strict';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = `0:${'11'.repeat(32)}`;
const BUYER = `0:${'22'.repeat(32)}`;
const NEXT_BUYER = `0:${'33'.repeat(32)}`;
const CREATED = 1_700_000_000;
const OPTIONS = { hotWalletAddress: HOT, open: true };

const inbound = (order, txHash, utime) => ({
  txHash: Buffer.from(txHash).toString('hex').padStart(64, '0'), utime, from: BUYER, to: HOT, valueNano: order.payTonNano,
  memo: order.memo, finality: 'finalized',
});

const prepareOrder = (engine, wallet = BUYER, now = CREATED) =>
  engine.createOrderIntent(wallet, null, now, { skuId: 'chest_bronze' });

for (const backend of ['memory', 'sqlite']) {
  const make = () => backend === 'memory'
    ? new PresaleHotWalletEngine(OPTIONS)
    : new D1PresaleStore({ ...OPTIONS, db: createSqliteD1(FRESH_SCHEMA) });

  test(`${backend}: an on-time transfer found after the deadline is reviewed, not sold or refunded again`, async () => {
    const engine = make();
    const order = await prepareOrder(engine);
    engine.totalCapA9Raw = BigInt(order.a9AmountRaw);
    const discoveredAt = order.expiresAt + 20;
    const nextOrder = await prepareOrder(engine, NEXT_BUYER, discoveredAt);
    const tx = inbound(order, 'on-time-delayed', order.expiresAt);
    const runner = new PresalePayoutRunner({
      engine, tonCenter: { fetchInboundTransfers: async () => [tx] }, execute: true,
      a9Broadcaster: async () => assert.fail('must not send A9'),
      tonRefundBroadcaster: async () => assert.fail('must not refund automatically'),
      logger: { log() {}, error() {} },
    });

    const result = await runner.tick(discoveredAt);
    assert.equal(result.anomalies, 1);
    assert.equal(result.confirmed, 0);
    assert.equal(result.refundQueued, 0);
    assert.deepEqual(result.errors, []);
    const evidence = await engine.repo.getInbound(tx.txHash);
    assert.equal(evidence.orderId, order.orderId);
    assert.equal(evidence.reason, 'on_time_payment_seen_after_expiry');
    assert.equal(evidence.anomalyStatus, 'OPEN');
    assert.equal(evidence.createdAt, order.expiresAt);
    assert.deepEqual(await engine.repo.listOpenPayouts(), []);
    assert.equal((await engine.getOrder(nextOrder.orderId)).status, 'PENDING_PAYMENT');
    assert.equal((await runner.tick(discoveredAt + 1)).ignored, 1);
    assert.equal((await engine.listAnomalies()).length, 1);
  });

  test(`${backend}: an indexed transfer at the exact deadline confirms while capacity is still held`, async () => {
    const engine = make();
    const order = await prepareOrder(engine);
    const res = await engine.ingestInbound(inbound(order, 'deadline', order.expiresAt),
      order.expiresAt, { requireIndexedTime: true });
    assert.equal(res.action, 'CONFIRM');
    assert.equal((await engine.getOrder(order.orderId)).status, 'PAYMENT_CONFIRMED');
  });

  test(`${backend}: known late payments refund normally; released orders are not reopened`, async () => {
    const engine = make();
    const order = await prepareOrder(engine);
    await engine.cancelUnpaidOrder(BUYER, order.orderId, order.expiresAt);
    assert.equal((await engine.getOrder(order.orderId)).status, 'EXPIRED');
    const onTime = await engine.ingestInbound(inbound(order, 'pre-cancel', order.expiresAt - 2),
      order.expiresAt + 20, { requireIndexedTime: true });
    assert.equal(onTime.reason, 'on_time_payment_seen_after_expiry');
    assert.equal((await engine.getOrder(order.orderId)).status, 'EXPIRED');
    const late = await engine.ingestInbound(inbound(order, 'post-cancel', order.expiresAt + 1),
      order.expiresAt + 20, { requireIndexedTime: true });
    assert.equal(late.action, 'REFUND');
    assert.equal(late.reason, 'expired');
    assert.equal((await engine.getOrder(order.orderId)).status, 'REFUND_PENDING');
    assert.equal((await engine.repo.listOpenPayouts()).length, 1);
  });
}

test('real scanner wiring reads v3 transaction now; an absent index timestamp cannot default to scan time', async () => {
  const engine = new PresaleHotWalletEngine(OPTIONS);
  const order = await prepareOrder(engine);
  const tx = { hash: '13'.repeat(32), lt: '1', mc_block_seqno: 6, account:HOT,description:{aborted:false,compute_ph:{success:true},action:{success:true}},
    in_msg: { bounced:false,source: BUYER, destination: HOT, value: order.payTonNano, comment: order.memo } };
  const tonCenter = new TonCenterClient({
    apiBase: 'https://fixture.invalid/api/v2', preferV3Inbound: true, minIntervalMs: 0,
    fetchImpl: async () => Response.json({ transactions: [tx] }),
  });
  const runner = new PresalePayoutRunner({
    engine, tonCenter, execute: false, logger: { log() {} },
  });
  tonCenter._verifiedPaymentHead = async () => 10;
  const scanAt = order.expiresAt - 1;
  const missing = await runner.tick(scanAt);
  assert.equal(missing.reconcileOnly,true);
  assert.equal(missing.plans.length,0);
  assert.match(missing.errors[0].message,/UNVERIFIED_DELIVERY_PAYMENT/);
  assert.equal(await engine.repo.getInbound(tx.hash), null, 'dry-run must not store an anomaly');
  tx.now = scanAt;
  const verified = await runner.tick(scanAt);
  assert.equal(verified.plans[0].action, 'CONFIRM');
});

test('a transaction finalized during the scan is not mistaken for a future timestamp', async () => {
  const engine = new PresaleHotWalletEngine(OPTIONS);
  const order = await prepareOrder(engine);
  let clockMs = 5_000;
  const runner = new PresalePayoutRunner({
    engine, clockMs: () => clockMs, execute: false, logger: { log() {} },
    tonCenter: { fetchInboundTransfers: async () => {
      clockMs += 4_000;
      return [inbound(order, 'finalized-during-scan', CREATED + 2)];
    } },
  });
  const result = await runner.tick(CREATED + 1);
  assert.equal(result.plans[0].action, 'CONFIRM');
});

test('missing or inconsistent times are retained for review without weakening address, amount, or memo checks', async () => {
  const engine = new PresaleHotWalletEngine(OPTIONS);
  const order = await prepareOrder(engine);
  const now = CREATED + 20;
  const options = { requireIndexedTime: true };
  for (const [idx, time] of [undefined, 0, NaN, CREATED - 1, now + 1].entries()) {
    const tx = inbound(order, `uncertain:${idx}`, time);
    const decision = await engine.ingestInbound(tx, now, options);
    assert.equal(decision.reason, 'payment_time_unverified');
    assert.equal((await engine.repo.getInbound(tx.txHash)).orderId, order.orderId);
  }
  const tx = inbound(order, 'guard-check', now);
  assert.equal((await engine.planInbound({ ...tx, from: NEXT_BUYER }, now, options)).reason, 'sender_mismatch');
  assert.equal((await engine.planInbound({ ...tx, to: NEXT_BUYER }, now, options)).reason, 'wrong_destination');
  assert.equal((await engine.planInbound({ ...tx, valueNano: '2000000000' }, now, options)).reason, 'amount_mismatch');
  assert.equal((await engine.planInbound({ ...tx, memo: 'buy:unknown' }, now, options)).reason, 'no_matching_order');
  assert.equal((await engine.getOrder(order.orderId)).status, 'PENDING_PAYMENT');
  assert.deepEqual(await engine.repo.listOpenPayouts(), []);
});
