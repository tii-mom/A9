// 独立审查回归：缺少 scanComplete / 发送方等完整回执证据时绝不终结订单。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { createSingleCaseRefundExecutor } from '../src/single-case-refund-executor.mjs';

const addr = (d) => '0:' + d.repeat(64);
const HOT = addr('1');
const BUYER = addr('2');
const OTHER = addr('3');
const INBOUND = 'ab'.repeat(32);
const SEND = 'cd'.repeat(32);
const RECEIPT = 'ef'.repeat(32);
const NOW = 1_800_000_000;

async function paidOrder(db, { inboundHash = INBOUND, orderId = null } = {}) {
  const store = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true });
  const intent = await store.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze', orderId });
  const at = NOW + 1;
  const res = await store.ingestInbound({
    txHash: inboundHash, finality: 'finalized', from: BUYER, to: HOT,
    valueNano: intent.payTonNano, memo: intent.memo, utime: at,
  }, at);
  assert.equal(res.action, 'CONFIRM', `${res.action}/${res.reason}`);
  return { store, orderId: intent.orderId, payNano: String(intent.payTonNano), inboundHash, at };
}

function receiptFor(payout, overrides = {}) {
  return {
    state: 'CONFIRMED',
    txHash: RECEIPT,
    scanComplete: true,
    recipient: payout.recipient,
    amount: payout.amount,
    queryId: payout.queryId,
    memo: `refund:${payout.queryId}`,
    sender: HOT,
    ...overrides,
  };
}

function makeExecutor(db, {
  broadcastImpl = null,
  verifyImpl = null,
  clock = () => NOW + 100,
  hotWalletAddress = HOT,
} = {}) {
  const broadcasts = [];
  const verifies = [];
  const executor = createSingleCaseRefundExecutor({
    repo: new D1PresaleRepo({ db }),
    clock,
    hotWalletAddress,
    broadcaster: async (instruction) => {
      broadcasts.push(instruction);
      return broadcastImpl ? broadcastImpl(instruction) : { txHash: SEND };
    },
    verifier: async (payout, context) => {
      verifies.push({ payout, context });
      return verifyImpl ? verifyImpl(payout, context) : receiptFor(payout);
    },
  });
  return { executor, broadcasts, verifies };
}

const payoutRow = (db, payoutId) => db.prepare('SELECT * FROM presale_payouts WHERE payout_id = ?').bind(payoutId).first();
const orderRow = (db, orderId) => db.prepare('SELECT * FROM presale_orders WHERE order_id = ?').bind(orderId).first();

async function sentRefund(db, { broadcastImpl = null } = {}) {
  const { orderId, payNano } = await paidOrder(db);
  const made = makeExecutor(db, { broadcastImpl });
  const prepared = await made.executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'offline-review' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const sent = await made.executor.send(orderId);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  return { ...made, orderId, payNano, prepared, sent };
}

test('independent review: incomplete receipt must not settle', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId } = await paidOrder(db);
  const { executor } = makeExecutor(db, {
    verifyImpl: async (p) => ({ state: 'CONFIRMED', txHash: RECEIPT, recipient: p.recipient, amount: p.amount, queryId: p.queryId }),
  });
  const prep = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'offline-review' });
  assert.equal(prep.ok, true);
  await executor.send(orderId);
  const r = await executor.reconcile(orderId);
  const state = (await orderRow(db, orderId)).status;
  assert.notEqual(state, 'REFUNDED');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.resolved, false);
  assert.equal(r.pending, true);
  assert.equal(r.code, 'RECEIPT_SCAN_INCOMPLETE');
  assert.equal(state, 'REFUND_SENT');
  assert.equal((await payoutRow(db, prep.payoutId)).status, 'SENT');
  assert.equal((await payoutRow(db, prep.payoutId)).ambiguous, 1);
  assert.equal((await payoutRow(db, prep.payoutId)).last_error, 'RECEIPT_SCAN_INCOMPLETE');
});

test('scanComplete must be the strict boolean true; missing/false/non-boolean never finalizes', async () => {
  for (const scanComplete of [undefined, false, null, 'true', 1, 0, {}]) {
    const db = await createMigratedSqliteD1();
    const { executor, orderId, prepared } = await sentRefund(db);
    const { executor: reconciler } = makeExecutor(db, {
      verifyImpl: async (p) => {
        const r = receiptFor(p);
        if (scanComplete === undefined) delete r.scanComplete;
        else r.scanComplete = scanComplete;
        return r;
      },
    });
    const r = await reconciler.reconcile(orderId);
    assert.equal(r.code, 'RECEIPT_SCAN_INCOMPLETE', String(scanComplete));
    assert.equal(r.resolved, false);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT');
    assert.equal((await payoutRow(db, prepared.payoutId)).status, 'SENT');
    assert.equal((await payoutRow(db, prepared.payoutId)).ambiguous, 1);
    assert.ok(executor);
  }
});

test('explicit refund sender is required and must equal the configured hot wallet', async () => {
  for (const [label, override, code] of [
    ['missing sender/from/source', { sender: undefined, from: undefined, source: undefined }, 'RECEIPT_SENDER_REQUIRED'],
    ['wrong sender', { sender: OTHER }, 'RECEIPT_SENDER_MISMATCH'],
    ['invalid sender', { sender: 'not-an-address' }, 'RECEIPT_SENDER_MISMATCH'],
    ['zero sender', { sender: '0:' + '0'.repeat(64) }, 'RECEIPT_SENDER_MISMATCH'],
  ]) {
    const db = await createMigratedSqliteD1();
    const { orderId, prepared } = await sentRefund(db);
    const { executor } = makeExecutor(db, {
      verifyImpl: async (p) => {
        const r = receiptFor(p);
        if (override.sender === undefined) delete r.sender;
        else r.sender = override.sender;
        if (override.from === undefined) delete r.from;
        if (override.source !== undefined) r.source = override.source;
        return r;
      },
    });
    const r = await executor.reconcile(orderId);
    assert.equal(r.ok, true, label);
    assert.equal(r.resolved, false, label);
    assert.equal(r.code, code, label);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT', label);
    assert.equal((await payoutRow(db, prepared.payoutId)).status, 'SENT', label);
  }
  // Unconfigured hot wallet address cannot verify sender evidence -> never finalize.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await sentRefund(db);
    const { executor } = makeExecutor(db, { hotWalletAddress: null });
    const r = await executor.reconcile(orderId);
    assert.equal(r.ok, true);
    assert.equal(r.resolved, false);
    assert.equal(r.code, 'RECEIPT_SENDER_UNVERIFIABLE');
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT');
  }
  // senderTxHash, when provided, must be a valid non-zero 64-hex matching the persisted send hash.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await sentRefund(db);
    for (const senderTxHash of ['zz'.repeat(32), '0'.repeat(64), 'ef'.repeat(32)]) {
      const { executor } = makeExecutor(db, {
        verifyImpl: async (p) => receiptFor(p, { senderTxHash }),
      });
      const r = await executor.reconcile(orderId);
      assert.equal(r.resolved, false);
      assert.equal(r.code, 'RECEIPT_SENDER_MISMATCH');
    }
    const { executor } = makeExecutor(db, { verifyImpl: async (p) => receiptFor(p, { senderTxHash: SEND }) });
    const ok = await executor.reconcile(orderId);
    assert.equal(ok.resolved, true);
    assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
  }
});

test('missing or mismatched recipient/amount/queryId/memo/txHash/identity never finalizes', async () => {
  for (const [label, override, code] of [
    ['missing recipient', { recipient: undefined }, 'RECEIPT_INCOMPLETE'],
    ['wrong recipient', { recipient: OTHER }, 'RECEIPT_MISMATCH'],
    ['invalid recipient', { recipient: 'bad' }, 'RECEIPT_MISMATCH'],
    ['missing amount', { amount: undefined }, 'RECEIPT_INCOMPLETE'],
    ['one nano short', { amount: null }, 'RECEIPT_MISMATCH'],
    ['amount overflow', { amount: '999999999999999999999' }, 'RECEIPT_MISMATCH'],
    ['missing queryId', { queryId: undefined }, 'RECEIPT_INCOMPLETE'],
    ['wrong queryId', { queryId: '1' }, 'RECEIPT_MISMATCH'],
    ['numeric queryId', { queryId: 1 }, 'RECEIPT_MISMATCH'],
    ['missing memo', { memo: undefined }, 'RECEIPT_INCOMPLETE'],
    ['wrong memo', { memo: 'refund:wrong' }, 'RECEIPT_MISMATCH'],
    ['missing txHash', { txHash: undefined }, 'RECEIPT_TX_HASH_INVALID'],
    ['zero txHash', { txHash: '0'.repeat(64) }, 'RECEIPT_TX_HASH_INVALID'],
    ['short txHash', { txHash: 'ab'.repeat(31) }, 'RECEIPT_TX_HASH_INVALID'],
    ['non-hex txHash', { txHash: 'zz'.repeat(32) }, 'RECEIPT_TX_HASH_INVALID'],
    ['wrong payoutId', { payoutId: 'refund:other' }, 'RECEIPT_MISMATCH'],
    ['wrong orderId', { orderId: 'other-order' }, 'RECEIPT_MISMATCH'],
    ['wrong inboundTxHash', { inboundTxHash: 'ff'.repeat(32) }, 'RECEIPT_MISMATCH'],
    ['wrong kind', { kind: 'A9' }, 'RECEIPT_MISMATCH'],
    ['bounced flag', { bounced: true }, 'RECEIPT_UNKNOWN'],
    ['emulated flag', { emulated: true }, 'RECEIPT_UNKNOWN'],
    ['rpcError flag', { rpcError: true }, 'RECEIPT_UNKNOWN'],
  ]) {
    const db = await createMigratedSqliteD1();
    const { orderId, prepared, payNano } = await sentRefund(db);
    const { executor } = makeExecutor(db, {
      verifyImpl: async (p) => {
        const r = receiptFor(p);
        for (const [k, v] of Object.entries(override)) {
          if (v === undefined) delete r[k];
          else if (v === null) r[k] = String(BigInt(p.amount) - 1n);
          else r[k] = v;
        }
        return r;
      },
    });
    const r = await executor.reconcile(orderId);
    assert.equal(r.ok, true, label);
    assert.equal(r.resolved, false, label);
    assert.equal(r.code, code, `${label}: ${JSON.stringify(r)}`);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT', label);
    assert.equal((await payoutRow(db, prepared.payoutId)).status, 'SENT', label);
    assert.equal((await payoutRow(db, prepared.payoutId)).last_error, code, label);
    assert.ok(payNano);
  }
});

test('complete receipt evidence finalizes exactly once and repeated reconcile is idempotent', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, payNano, prepared, broadcasts } = await sentRefund(db);
  const { executor, verifies } = makeExecutor(db);
  const r = await executor.reconcile(orderId);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.resolved, true);
  assert.equal(r.changed, true);
  assert.equal(r.refunded, true);
  assert.equal(r.state, 'REFUNDED');
  assert.equal(r.receiptTxHash, RECEIPT);
  assert.equal(r.sendTxHash, SEND);
  assert.equal(r.recipient, BUYER);
  assert.equal(r.amount, payNano);
  assert.equal(r.txHash, RECEIPT);
  assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
  assert.equal((await orderRow(db, orderId)).payout_tx_hash, RECEIPT);
  assert.equal((await payoutRow(db, prepared.payoutId)).status, 'CONFIRMED');
  assert.equal((await payoutRow(db, prepared.payoutId)).ambiguous, 0);
  assert.equal(verifies.length, 1);
  assert.equal(broadcasts.length, 1);

  const again = await executor.reconcile(orderId);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRefunded, true);
  assert.equal(again.changed, false);
  assert.equal(verifies.length, 1);
  assert.equal(broadcasts.length, 1);
  assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
});

test('hostile payout binding drift before reconcile never finalizes to a wrong recipient', async () => {
  {
    const db = await createMigratedSqliteD1();
    const { orderId, prepared } = await sentRefund(db);
    await db.prepare('UPDATE presale_payouts SET recipient = ? WHERE payout_id = ?').bind(OTHER, prepared.payoutId).run();
    const { executor, verifies } = makeExecutor(db);
    const r = await executor.reconcile(orderId);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'REFUND_BINDING_CHANGED');
    assert.equal(verifies.length, 0, 'unbound payout must not even be verified');
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT');
    assert.equal((await payoutRow(db, prepared.payoutId)).status, 'SENT');
  }
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await sentRefund(db);
    await db.prepare("UPDATE presale_orders SET status = 'NEEDS_REVIEW' WHERE order_id = ?").bind(orderId).run();
    const { executor, verifies } = makeExecutor(db);
    const r = await executor.reconcile(orderId);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'REFUND_BINDING_CHANGED');
    assert.equal(verifies.length, 0);
    assert.equal((await orderRow(db, orderId)).status, 'NEEDS_REVIEW');
  }
});

test('send hardening: malformed or contradictory broadcaster results never record SENT or enable rebroadcast', async () => {
  const badResults = [
    ['primitive string', 'txhash'],
    ['null', null],
    ['missing hash', {}],
    ['zero hash', { txHash: '0'.repeat(64) }],
    ['short hash', { txHash: 'ab'.repeat(31) }],
    ['non-hex hash', { txHash: 'zz'.repeat(32) }],
    ['error field', { txHash: SEND, error: 'boom' }],
    ['ok false', { txHash: SEND, ok: false }],
    ['ambiguous', { txHash: SEND, ambiguous: true }],
    ['state unknown', { txHash: SEND, state: 'UNKNOWN' }],
    ['wrong recipient', { txHash: SEND, recipient: OTHER }],
    ['wrong amount', { txHash: SEND, amount: '1' }],
    ['wrong queryId', { txHash: SEND, queryId: '1' }],
    ['wrong memo', { txHash: SEND, memo: 'refund:wrong' }],
  ];
  for (const [label, bad] of badResults) {
    const db = await createMigratedSqliteD1();
    const { orderId, payNano } = await paidOrder(db);
    const { executor, broadcasts } = makeExecutor(db, { broadcastImpl: async () => bad });
    const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(prepared.ok, true, label);
    const sent = await executor.send(orderId);
    assert.equal(sent.ok, true, label);
    assert.equal(sent.sent, false, label);
    assert.equal(sent.attempted, true, label);
    assert.equal(sent.code, 'BROADCAST_UNKNOWN', label);
    assert.equal(broadcasts.length, 1, label);
    const p = await payoutRow(db, prepared.payoutId);
    assert.equal(p.status, 'BROADCASTING', label);
    assert.equal(p.tx_hash, null, label);
    assert.equal(p.attempts, 1, label);
    assert.equal(p.ambiguous, 1, label);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_PENDING', label);
    // Never rebroadcast; a complete receipt can still settle the ambiguous attempt.
    const again = await executor.send(orderId);
    assert.equal(again.sent, false, label);
    assert.equal(broadcasts.length, 1, label);
    const done = await executor.reconcile(orderId);
    assert.equal(done.resolved, true, label);
    assert.equal((await orderRow(db, orderId)).status, 'REFUNDED', label);
    assert.equal((await orderRow(db, orderId)).refund_ton_nano, payNano, label);
    assert.equal(broadcasts.length, 1, label);
  }
  // Accepted result with explicit SENT state and matching fields is recorded.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, payNano } = await paidOrder(db);
    const { executor } = makeExecutor(db, {
      broadcastImpl: async (instruction) => ({
        txHash: SEND, state: 'SENT', recipient: instruction.recipient, amount: instruction.tonNano,
        queryId: instruction.queryId, memo: instruction.memo,
      }),
    });
    const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    const sent = await executor.send(orderId);
    assert.equal(sent.sent, true);
    assert.equal(sent.txHash, SEND);
    assert.equal((await payoutRow(db, prepared.payoutId)).status, 'SENT');
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT');
    assert.equal((await orderRow(db, orderId)).refund_ton_nano, payNano);
  }
});

test('concurrent reconcile with complete receipt terminates exactly once', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, prepared } = await sentRefund(db);
  const { executor, verifies } = makeExecutor(db);
  const results = await Promise.all([executor.reconcile(orderId), executor.reconcile(orderId)]);
  assert.equal(results.every((r) => r.ok), true, JSON.stringify(results));
  assert.equal(results.filter((r) => r.resolved === true).length, 1, JSON.stringify(results));
  assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
  assert.equal((await payoutRow(db, prepared.payoutId)).status, 'CONFIRMED');
  assert.equal((await payoutRow(db, prepared.payoutId)).tx_hash, SEND);
  assert.equal((await orderRow(db, orderId)).payout_tx_hash, RECEIPT);
  assert.ok(verifies.length >= 1 && verifies.length <= 2);
});
