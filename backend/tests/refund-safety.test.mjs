// D-03 safety: duplicate refunds must never pay twice, and an unknown refund
// broadcast must never be automatically re-signed/re-paid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '11'.repeat(32);
const BUYER = '0:' + '22'.repeat(32);
const NOW = 1_700_000_000;
const quiet = { log() {}, error() {} };
const txHash = (ch) => ch.repeat(64);

async function expiredRefundEngine(backend = 'memory') {
  const engine = backend === 'memory'
    ? new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true })
    : new D1PresaleStore({ db: createSqliteD1(FRESH_SCHEMA), hotWalletAddress: HOT, open: true });
  const order = await engine.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
  const clock = NOW + 1900; // order TTL (30 min) has elapsed
  const ingest = (at) => engine.ingestInbound({
    txHash: 'refund-inbound', finality: 'finalized', from: BUYER, to: HOT,
    valueNano: order.payTonNano, memo: order.memo,
  }, at);
  await ingest(clock + 1);
  await engine.queueConfirmedPayouts(clock + 2);
  return { engine, order, clock, ingest };
}

for (const backend of ['memory', 'sqlite']) {
  test(`${backend}: a refund is sent once; replaying the inbound/queue/tick never creates a second payment`, async () => {
    const { engine, order, clock, ingest } = await expiredRefundEngine(backend);
    let refunds = 0;
    const send = async () => { refunds += 1; return { txHash: txHash('c') }; };
    const first = await engine.processPayouts(clock + 3, {
      refundBroadcaster: send, a9Broadcaster: async () => { throw new Error('A9 broadcaster must not be used for an expired order'); }, logger: quiet,
    });
    assert.equal(refunds, 1, 'one refund broadcast');
    assert.equal(first.broadcast, 1);
    let open = (await engine.repo.listOpenPayouts()).filter(p => p.kind === 'REFUND');
    assert.equal(open.length, 1);
    const payoutId = open[0].payoutId;
    assert.equal(open[0].amount, String(BigInt(order.payTonNano) - 30_000_000n), 'refund = paid - 0.03 GRAM refund fee');

    // Replay the exact same inbound + queue + several ticks.
    const replay = await ingest(clock + 10);
    assert.ok(['REPLAY', 'ANOMALY'].includes(replay.action), JSON.stringify(replay));
    await engine.queueConfirmedPayouts(clock + 11);
    for (let i = 0; i < 4; i += 1) {
      await engine.processPayouts(clock + 12 + i, {
        refundBroadcaster: send, a9Broadcaster: async () => { throw new Error('unexpected A9 broadcast'); },
        verifier: async () => ({ state: 'PENDING' }), logger: quiet,
      });
    }
    assert.equal(refunds, 1, 'duplicate ticks/replays must not re-pay the refund');
    open = (await engine.repo.listOpenPayouts()).filter(p => p.kind === 'REFUND');
    assert.equal(open.length, 1, 'exactly one refund payout row remains');
    assert.equal(open[0].status, 'SENT');
    const orderRow = await engine.getOrder(order.orderId);
    assert.ok(['REFUND_PENDING', 'REFUND_SENT'].includes(orderRow.status), orderRow.status);
  });

  test(`${backend}: unknown refund broadcast stays reserved as ambiguous and is never auto-re-sent, even after NOT_FOUND`, async () => {
    const { engine, clock } = await expiredRefundEngine(backend);
    let refunds = 0;
    const maybeLanded = async () => { refunds += 1; throw new Error('timeout: broadcast may have landed, response lost'); };
    await engine.processPayouts(clock + 3, {
      refundBroadcaster: maybeLanded, a9Broadcaster: async () => { throw new Error('unexpected A9 broadcast'); }, logger: quiet,
    });
    let open = (await engine.repo.listOpenPayouts()).filter(p => p.kind === 'REFUND');
    assert.equal(open.length, 1);
    const payoutId = open[0].payoutId;
    assert.equal(refunds, 1, 'one uncertain attempt');
    assert.equal(open[0].status, 'RETRY');
    assert.equal(open[0].ambiguous, true, 'unknown broadcast must be persisted as ambiguous, never treated as 0');

    // Before the stale window: must wait without sending.
    await engine.processPayouts(clock + 100, {
      refundBroadcaster: maybeLanded, a9Broadcaster: async () => { throw new Error('unexpected'); }, logger: quiet,
    });
    assert.equal(refunds, 1);

    // After stale: chain says NOT_FOUND repeatedly — absence is not proof of
    // failure, so never automatically re-pay. It must eventually go to review.
    // The last tick is after UNCONFIRMED_REVIEW_SEC (3600s): even then the
    // payout moves to NEEDS_REVIEW instead of being resent.
    for (const [i, at] of [clock + 600, clock + 700, clock + 900, clock + 4000].entries()) {
      await engine.processPayouts(at, {
        refundBroadcaster: maybeLanded, a9Broadcaster: async () => { throw new Error('unexpected'); },
        verifier: async () => ({ state: 'NOT_FOUND', scanComplete: true, reason: i === 0 ? 'V2_EMPTY' : 'STILL_ABSENT' }), logger: quiet,
      });
      const row = await engine.repo.getPayout(payoutId);
      assert.ok(['RETRY', 'NEEDS_REVIEW'].includes(row.status), row.status);
      if (row.status === 'RETRY') assert.equal(row.ambiguous, true);
    }
    assert.equal(refunds, 1, 'NOT_FOUND never authorizes an automatic resend');
    const reviewed = await engine.repo.getPayout(payoutId);
    assert.equal(reviewed.status, 'NEEDS_REVIEW', 'unknown refund ends in manual review, not re-broadcast');
    assert.equal(refunds, 1);

    // Even after manual review, a processPayouts tick cannot auto-send it.
    await engine.processPayouts(clock + 6000, {
      refundBroadcaster: maybeLanded, a9Broadcaster: async () => { throw new Error('unexpected'); },
      verifier: async () => ({ state: 'NOT_FOUND' }), logger: quiet,
    });
    assert.equal(refunds, 1);
  });
}
