import assert from 'node:assert/strict';
import test from 'node:test';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { STALE_BROADCAST_SEC, UNCONFIRMED_REVIEW_SEC } from '../src/presale-hotwallet.mjs';

const addr = digit => '0:' + digit.repeat(64);
const hot = addr('1'), buyer = addr('2');
const inbound = 'ab'.repeat(32), sent = 'cd'.repeat(32), received = 'ef'.repeat(32);
const confirmed = { state: 'CONFIRMED', txHash: received, scanComplete: true };

async function fixture(t) {
  const db = await createMigratedSqliteD1();
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const store = () => new D1PresaleStore({ db, hotWalletAddress: hot, open: true, questCardEngine: new D1QuestCardEngine({ db }) });
  const order = await store().createOrderIntent(buyer, null, 1800000000, { skuId: 'chest_bronze' });
  const at = order.expiresAt + 1;
  const tx = { txHash: inbound, from: buyer, to: hot, valueNano: order.payTonNano, memo: order.memo, utime: at, finality: 'finalized' };
  const f = {
    db, order, tx, at, sends: [], sales: 0, scanDown: false, timeout: false,
    proof: { state: 'PENDING' },
    payout: () => db.prepare("SELECT * FROM presale_payouts WHERE kind='REFUND'").first(),
    checkout: () => db.prepare('SELECT * FROM presale_orders WHERE order_id=?').bind(order.orderId).first(),
    restart: () => new PresalePayoutRunner({
      engine: store(), execute: true, clockMs: () => 0, logger: {},
      tonCenter: { async fetchInboundTransfersSince() {
        if (f.scanDown) throw Error('synthetic scan unavailable');
        return { transfers: [tx], scanComplete: true };
      } },
      a9Broadcaster: async () => { f.sales++; throw Error('unexpected sale'); },
      tonRefundBroadcaster: async instruction => {
        f.sends.push(instruction);
        if (f.timeout) throw Error('synthetic timeout');
        return { txHash: sent };
      },
      payoutVerifier: async (p, opts) => opts?.preflight ? { state: 'NOT_FOUND', scanComplete: true }
        : { ...f.proof, matchedQueryId: p.queryId },
    }),
    tick: delta => f.restart().tick(at + delta),
    async verifyFinal() {
      const row = await f.payout(), linked = await f.checkout();
      assert.equal(f.sends.length, 1);
      assert.equal(f.sends[0].recipient, buyer);
      assert.equal(f.sends[0].tonNano, String(BigInt(order.payTonNano) - 30000000n));
      assert.equal(f.sends[0].queryId, row.query_id);
      assert.equal(row.attempts, 1);
      assert.equal(row.status, 'CONFIRMED');
      assert.equal(row.tx_hash, received);
      assert.equal(linked.status, 'REFUNDED');
      assert.equal(linked.payout_tx_hash, received);
      assert.equal(row.ambiguous, 0);
      assert.equal(row.last_error, null);
      assert.equal(linked.last_error, null);
      assert.equal(f.sales, 0);
      for (const [table, n] of [['presale_inbound_txs', 1], ['presale_payouts', 1], ['quest_card_chest_jobs', 0],
        ['quest_card_promo_jobs', 0], ['quest_cards', 0], ['presale_referral_credits', 0]]) {
        assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM ' + table).first()).n, n, table);
      }
    },
  };
  return f;
}

test('timeout then delayed refund receipt clears ambiguity exactly once, including during inbound outage', async t => {
  const f = await fixture(t);
  f.timeout = true;
  const first = await f.tick(0);
  assert.equal(first.refundQueued, 1);
  assert.equal((await f.payout()).ambiguous, 1);
  f.scanDown = true;
  let delta = STALE_BROADCAST_SEC;
  for (const proof of [{ state: 'NOT_FOUND' }, { state: 'UNKNOWN' }, { ...confirmed, rpcError: true },
    { ...confirmed, scanComplete: false }, { state: 'CONFIRMED' }]) {
    f.proof = proof;
    assert.equal((await f.tick(++delta)).refunded, 0);
    assert.equal((await f.payout()).status, 'RETRY');
  }
  f.proof = confirmed;
  assert.equal((await f.tick(++delta)).refunded, 1);
  f.scanDown = false;
  assert.equal((await f.tick(++delta)).refunded, 0);
  await f.verifyFinal();
});

test('restart after broadcast but before recording SENT checks the receipt without another send', async t => {
  const f = await fixture(t);
  const runner = f.restart();
  const repo = runner.engine.repo;
  t.mock.method(repo, 'markPayoutSent', async () => { throw Error('interrupted write'); });
  t.mock.method(repo, 'markPayoutRetry', async () => { throw Error('process stopped'); });
  await runner.tick(f.at);
  assert.equal((await f.payout()).status, 'BROADCASTING');
  assert.equal(f.sends.length, 1);
  f.proof = { state: 'NOT_FOUND', scanComplete: true };
  await f.tick(STALE_BROADCAST_SEC + 1);
  assert.equal(f.sends.length, 1);
  f.proof = confirmed;
  assert.equal((await f.tick(STALE_BROADCAST_SEC + 2)).refunded, 1);
  await f.verifyFinal();
});

for (const [label, change] of [
  ['review', "UPDATE presale_orders SET status='NEEDS_REVIEW'"],
  ['different amount', "UPDATE presale_orders SET refund_ton_nano='1'"],
  ['different recipient', "UPDATE presale_payouts SET recipient='unrelated'"],
  ['changed inbound', "UPDATE presale_orders SET inbound_tx_hash='unrelated'"],
  ['ignored second write', "CREATE TRIGGER offline_skip BEFORE UPDATE OF status ON presale_orders WHEN NEW.status='REFUNDED' BEGIN SELECT RAISE(IGNORE); END"],
]) {
  test('no partial refund confirmation after ' + label, async t => {
    const f = await fixture(t);
    await f.tick(0);
    assert.equal((await f.checkout()).status, 'REFUND_SENT');
    f.db.exec(change);
    const prior = await f.checkout();
    f.proof = confirmed;
    const result = await f.tick(5);
    assert.equal((await f.payout()).status, 'SENT');
    assert.equal((await f.payout()).tx_hash, sent);
    assert.deepEqual(await f.checkout(), prior);
    assert.equal(result.errors.length, 1);
    assert.equal(f.sends.length, 1);
    if (label === 'ignored second write') {
      f.db.exec('DROP TRIGGER offline_skip');
      assert.equal((await f.tick(6)).refunded, 1);
      await f.verifyFinal();
    }
  });
}

test('a long unknown refund enters review and never causes another transfer or delivery', async t => {
  const f = await fixture(t);
  await f.tick(0);
  f.proof = { state: 'UNKNOWN' };
  assert.equal((await f.tick(UNCONFIRMED_REVIEW_SEC + 1)).review, 1);
  f.proof = confirmed;
  await f.tick(UNCONFIRMED_REVIEW_SEC + 10);
  assert.equal((await f.checkout()).status, 'NEEDS_REVIEW');
  assert.equal((await f.payout()).status, 'NEEDS_REVIEW');
  assert.equal(f.sends.length, 1);
  assert.equal(f.sales, 0);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM quest_cards').first()).n, 0);
});

test('already queued standalone anomaly refund settles without updating an unrelated order', async t => {
  const f = await fixture(t);
  const payer = addr('4');
  const runner = f.restart();
  const tx = { ...f.tx, from: payer, utime: f.at - 10 };
  const issue = await runner.engine.ingestInbound(tx, tx.utime, { requireIndexedTime: true });
  assert.equal(issue.reason, 'sender_mismatch');
  const before = await f.checkout();
  // Seed a previously reviewed anomaly. No administrative action runs in this test.
  await f.db.prepare("UPDATE presale_inbound_txs SET anomaly_status='REFUND_QUEUED',fee_nano='30000000' WHERE tx_hash=?")
    .bind(inbound).run();
  await f.db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,created_at,updated_at)
    VALUES(?,NULL,?,'REFUND',?,?,'42','SENT',1,?,?)`)
    .bind('refund:' + inbound, inbound, payer, String(BigInt(tx.valueNano) - 30000000n), f.at, f.at).run();
  f.proof = confirmed;
  f.scanDown = true;
  await f.tick(1);
  assert.equal((await f.payout()).status, 'CONFIRMED');
  assert.equal((await f.payout()).tx_hash, received);
  assert.deepEqual(await f.checkout(), before);
  assert.equal(f.sends.length, 0);
});

test('an explicit terminal failure during scan outage only queues a retry, never an immediate resend', async t => {
  const f = await fixture(t);
  await f.tick(0);
  f.proof = { state: 'FAILED', scanComplete: true };
  f.scanDown = true;
  assert.equal((await f.tick(5)).retry, 1);
  assert.equal((await f.payout()).status, 'RETRY');
  assert.equal((await f.payout()).ambiguous, 0);
  assert.equal((await f.checkout()).status, 'REFUND_PENDING');
  await f.tick(300);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sales, 0);
});
