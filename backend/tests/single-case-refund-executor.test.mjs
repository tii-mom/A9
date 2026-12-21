import assert from 'node:assert/strict';
import test from 'node:test';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { createSingleCaseRefundExecutor } from '../src/single-case-refund-executor.mjs';
import { makeCheckoutQuote } from '../src/presale-checkout-quote.mjs';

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

async function rawPaidOrder(db, {
  orderId = 'raw-order-1',
  inboundHash = 'cd'.repeat(32),
  valueNano = '100',
  refundTonNano = '0',
  status = 'PAYMENT_CONFIRMED',
  decision = 'CONFIRM',
  sender = BUYER,
  wallet = BUYER,
  quoteUserFaultFee = null,
} = {}) {
  const quote = quoteUserFaultFee === null ? null : makeCheckoutQuote({
    orderId, walletKey: wallet, walletAddress: wallet, skuId: 'chest_bronze', openMode: 'INSTANT',
    a9AmountRaw: '0', tonNano: '100', memo: `buy:${orderId}`, createdAt: NOW, expiresAt: NOW + 1800,
  }, {
    network: 'testnet', jettonMasterAddress: null, hotWalletAddress: HOT,
    deliveryFeeNano: 0n, refundFeeNano: '0', userFaultFeeNano: quoteUserFaultFee,
  });
  await db.prepare(
    `INSERT INTO presale_orders
       (order_id, wallet_address, wallet_key, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash,
        refund_ton_nano, refund_reason, created_at, updated_at, expires_at, sku_id, open_mode, checkout_quote_json)
     VALUES (?, ?, ?, '100', '0', ?, ?, ?, ?, NULL, ?, ?, ?, 'chest_bronze', 'INSTANT', ?)`,
  ).bind(orderId, wallet, wallet, `buy:${orderId}`, status, inboundHash, refundTonNano, NOW, NOW, NOW + 1800, quote).run();
  await db.prepare(
    `INSERT INTO presale_inbound_txs
       (tx_hash, order_id, sender, value_nano, memo, decision, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'fixture', ?)`,
  ).bind(inboundHash, orderId, sender, valueNano, `buy:${orderId}`, decision, NOW).run();
  return { orderId, inboundHash, valueNano, wallet };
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
    from: HOT,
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

test('normal single-case refund: persist -> broadcast once -> exact receipt -> REFUNDED, original payer and full amount', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, payNano, inboundHash } = await paidOrder(db);
  const { executor, broadcasts, verifies } = makeExecutor(db, {
    broadcastImpl: async (instruction) => {
      const p = await payoutRow(db, instruction.payoutId);
      const o = await orderRow(db, orderId);
      assert.equal(p.status, 'BROADCASTING');
      assert.equal(p.attempts, 1);
      assert.equal(o.status, 'REFUND_PENDING');
      return { txHash: SEND };
    },
  });

  const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'APR-001' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.duplicate, false);
  assert.equal(prepared.recipient, BUYER);
  assert.equal(prepared.amount, payNano);
  assert.equal(prepared.status, 'REFUND_PENDING');
  assert.equal(prepared.memo, `refund:${prepared.queryId}`);
  assert.equal(broadcasts.length, 0, 'prepare must never broadcast');
  assert.equal(verifies.length, 0);

  let o = await orderRow(db, orderId);
  assert.equal(o.status, 'REFUND_PENDING');
  assert.equal(o.refund_ton_nano, payNano);
  assert.equal(o.refund_reason, 'system_failure');
  assert.equal(o.inbound_tx_hash, inboundHash);
  let p = await payoutRow(db, prepared.payoutId);
  assert.equal(p.kind, 'REFUND');
  assert.equal(p.status, 'PENDING');
  assert.equal(p.attempts, 0);
  assert.equal(p.recipient, BUYER);
  assert.equal(p.amount, payNano);
  assert.equal(p.query_id, prepared.queryId);
  assert.equal(p.inbound_tx_hash, inboundHash);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM presale_payouts WHERE order_id = ? AND kind = 'REFUND'").bind(orderId).first();
  assert.equal(Number(count.n), 1);

  const sent = await executor.send(orderId);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.sent, true);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].recipient, BUYER);
  assert.equal(broadcasts[0].tonNano, payNano);
  assert.equal(broadcasts[0].queryId, prepared.queryId);
  assert.equal(broadcasts[0].memo, `refund:${prepared.queryId}`);
  p = await payoutRow(db, prepared.payoutId);
  assert.equal(p.status, 'SENT');
  assert.equal(p.tx_hash, SEND);
  assert.equal(p.attempts, 1);
  assert.equal(p.ambiguous, 0);
  o = await orderRow(db, orderId);
  assert.equal(o.status, 'REFUND_SENT');

  const mid = await executor.status(orderId);
  assert.equal(mid.refund.status, 'SENT');
  assert.equal(mid.refund.sendTxHash, SEND);
  assert.equal(mid.refund.receiptTxHash, null);
  assert.equal(mid.hasPending, true);
  assert.ok(mid.pendingItems.includes('REFUND_AWAITING_RECEIPT'));

  const reconciled = await executor.reconcile(orderId);
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  assert.equal(reconciled.resolved, true);
  assert.equal(reconciled.changed, true);
  assert.equal(reconciled.refunded, true);
  assert.equal(reconciled.txHash, RECEIPT);
  assert.equal(reconciled.sendTxHash, SEND);
  assert.equal(reconciled.receiptTxHash, RECEIPT);
  assert.equal(verifies.length, 1);
  assert.equal(verifies[0].payout.recipient, BUYER);
  assert.equal(verifies[0].payout.amount, payNano);

  p = await payoutRow(db, prepared.payoutId);
  assert.equal(p.status, 'CONFIRMED');
  assert.equal(p.tx_hash, SEND, 'persisted send hash is retained');
  assert.equal(p.ambiguous, 0);
  o = await orderRow(db, orderId);
  assert.equal(o.status, 'REFUNDED');
  assert.equal(o.payout_tx_hash, RECEIPT, 'receipt hash persisted on order');
  assert.equal(o.refund_ton_nano, payNano);
  assert.equal(broadcasts.length, 1);
});

test('wrong recipient, missing payer, conflicting refund_to and contradictory inbound are rejected', async () => {
  // Untrusted recipient/amount fields are rejected outright.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, payNano } = await paidOrder(db);
    const { executor } = makeExecutor(db);
    for (const badDecision of [
      { reason: 'system_failure', approvalRef: 'A', recipient: OTHER },
      { reason: 'system_failure', approvalRef: 'A', amount: payNano },
      { reason: 'system_failure', approvalRef: 'A', refundTo: OTHER },
    ]) {
      const res = await executor.prepare(orderId, badDecision);
      assert.equal(res.ok, false);
      assert.equal(res.code, 'UNTRUSTED_DECISION_FIELD');
    }
    assert.equal((await orderRow(db, orderId)).status, 'PAYMENT_CONFIRMED');
    assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM presale_payouts WHERE order_id=?").bind(orderId).first()).n), 0);
  }
  // Inbound payer differs from the order wallet.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, inboundHash } = await paidOrder(db);
    await db.prepare('UPDATE presale_inbound_txs SET sender = ? WHERE tx_hash = ?').bind(OTHER, inboundHash).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ORIGINAL_PAYER_MISMATCH');
  }
  // Missing original payer.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, inboundHash } = await paidOrder(db);
    await db.prepare('UPDATE presale_inbound_txs SET sender = NULL WHERE tx_hash = ?').bind(inboundHash).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MISSING_ORIGINAL_PAYER');
  }
  // Stored refund_to contradicts original payer.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, inboundHash } = await paidOrder(db);
    await db.prepare('UPDATE presale_inbound_txs SET refund_to = ? WHERE tx_hash = ?').bind(OTHER, inboundHash).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'REFUND_TO_CONFLICT');
  }
  // Two contradictory inbound payments tied to one order.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, inboundHash } = await paidOrder(db);
    const second = 'fa'.repeat(32);
    await db.prepare(
      `INSERT INTO presale_inbound_txs (tx_hash, order_id, sender, value_nano, memo, decision, reason, created_at)
       VALUES (?, ?, ?, '1', ?, 'ANOMALY', 'fixture', ?)`,
    ).bind(second, orderId, OTHER, await (async () => (await orderRow(db, orderId)).memo)(), NOW + 2).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CONTRADICTORY_INBOUND');
    assert.ok(inboundHash);
  }
  // Order without a linked original payment.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await paidOrder(db);
    await db.prepare('UPDATE presale_orders SET inbound_tx_hash = NULL WHERE order_id = ?').bind(orderId).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MISSING_ORIGINAL_PAYMENT');
  }
});

test('amount rules: over received, one nano short, zero, persisted mismatch and system full refund are enforced', async () => {
  // Persisted refund above received -> rejected.
  {
    const db = await createMigratedSqliteD1();
    await rawPaidOrder(db, { refundTonNano: '101', valueNano: '100' });
    const { executor } = makeExecutor(db);
    const res = await executor.prepare('raw-order-1', { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'AMOUNT_EXCEEDS_RECEIVED');
  }
  // One nano short persisted amount -> rejected.
  {
    const db = await createMigratedSqliteD1();
    await rawPaidOrder(db, { refundTonNano: '99', valueNano: '100' });
    const { executor } = makeExecutor(db);
    const res = await executor.prepare('raw-order-1', { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'AMOUNT_MISMATCH_PERSISTED');
  }
  // Zero received amount -> rejected.
  {
    const db = await createMigratedSqliteD1();
    await rawPaidOrder(db, { valueNano: '0' });
    const { executor } = makeExecutor(db);
    const res = await executor.prepare('raw-order-1', { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_RECEIVED_AMOUNT');
  }
  // System-caused refund must be full (no fee deduction).
  {
    const db = await createMigratedSqliteD1();
    await rawPaidOrder(db, { quoteUserFaultFee: '10' });
    const { executor } = makeExecutor(db);
    const res = await executor.prepare('raw-order-1', {
      reason: 'system_failure', approvalRef: 'A', faultParty: 'SYSTEM', approvedFeeNano: '10', feeRuleRef: 'R1',
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'SYSTEM_REFUND_MUST_BE_FULL');
    const ok = await executor.prepare('raw-order-1', { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.amount, '100');
    assert.equal(ok.feeNano, '0');
  }
  // USER fee is allowed only when explicit rule + approval match the persisted quote, and never to zero.
  {
    const db = await createMigratedSqliteD1();
    await rawPaidOrder(db, { quoteUserFaultFee: '10' });
    const { executor } = makeExecutor(db);
    const noRule = await executor.prepare('raw-order-1', {
      reason: 'user_error', approvalRef: 'A', faultParty: 'USER', approvedFeeNano: '10',
    });
    assert.equal(noRule.ok, false);
    assert.equal(noRule.code, 'FEE_RULE_NOT_APPROVED');
    const wrongRule = await executor.prepare('raw-order-1', {
      reason: 'user_error', approvalRef: 'A', faultParty: 'USER', approvedFeeNano: '9', feeRuleRef: 'R1',
    });
    assert.equal(wrongRule.ok, false);
    assert.equal(wrongRule.code, 'FEE_RULE_MISMATCH');
    const approved = await executor.prepare('raw-order-1', {
      reason: 'user_error', approvalRef: 'A', faultParty: 'USER', approvedFeeNano: '10', feeRuleRef: 'R1',
    });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    assert.equal(approved.amount, '90');
    assert.equal(approved.feeNano, '10');
  }
  {
    const db = await createMigratedSqliteD1();
    await rawPaidOrder(db, { quoteUserFaultFee: '100' });
    const { executor } = makeExecutor(db);
    const zero = await executor.prepare('raw-order-1', {
      reason: 'user_error', approvalRef: 'A', faultParty: 'USER', approvedFeeNano: '100', feeRuleRef: 'R1',
    });
    assert.equal(zero.ok, false);
    assert.equal(zero.code, 'ZERO_REFUND_AMOUNT');
  }
});

test('delivery/card/A9 payout mutex blocks refund, and refund state blocks later A9 payout', async () => {
  // Existing non-failed A9 payout blocks prepare.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await paidOrder(db);
    await db.prepare(
      `INSERT INTO presale_payouts
         (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, 'A9', ?, '1', '1', 'PENDING', 0, ?, ?)`,
    ).bind('a9:' + orderId, orderId, INBOUND, BUYER, NOW, NOW).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'A9_PAYOUT_EXISTS');
    assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM presale_payouts WHERE order_id=? AND kind='REFUND'").bind(orderId).first()).n), 0);
  }
  // Existing card job blocks prepare.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await paidOrder(db);
    await db.prepare(
      'INSERT INTO quest_card_chest_jobs (order_id, completed_at, next_attempt_at, status) VALUES (?, ?, ?, ?)',
    ).bind(orderId, NOW, NOW, 'PENDING').run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CARD_JOB_EXISTS');
  }
  // Already issued CHEST card blocks prepare.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await paidOrder(db);
    await db.prepare(
      `INSERT INTO quest_cards (card_id, owner_user_id, tier, face_value_raw, source_kind, source_ref, created_at, updated_at)
       VALUES ('card-1', ?, 'T1', '100', 'CHEST', ?, ?, ?)`,
    ).bind(BUYER, orderId, NOW, NOW).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CARD_ISSUED');
  }
  // COMPLETED order blocks prepare.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await paidOrder(db);
    await db.prepare("UPDATE presale_orders SET status = 'COMPLETED' WHERE order_id = ?").bind(orderId).run();
    const { executor } = makeExecutor(db);
    const res = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'DELIVERY_EXISTS');
  }
  // Once in refund flow, conditional A9 queue cannot create an A9 payout.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, payNano } = await paidOrder(db);
    const repo = new D1PresaleRepo({ db });
    const { executor, broadcasts } = makeExecutor(db);
    const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(prepared.ok, true);
    const a9 = {
      payoutId: 'a9:' + orderId, orderId, inboundTxHash: INBOUND, kind: 'A9', recipient: BUYER,
      amount: '1', queryId: '7', status: 'PENDING', attempts: 0, createdAt: NOW, updatedAt: NOW,
    };
    const queued = await repo.queuePayout(orderId, 'PAYMENT_CONFIRMED', {
      status: 'PAYOUT_PENDING', updatedAt: NOW,
    }, a9);
    assert.equal(queued, false);
    const a9Count = await db.prepare("SELECT COUNT(*) AS n FROM presale_payouts WHERE order_id = ? AND kind = 'A9'").bind(orderId).first();
    assert.equal(Number(a9Count.n), 0);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_PENDING');
    assert.ok(payNano);
    // If another path hostile-inserted an A9 payout after prepare, send refuses at DB boundary.
    await db.prepare(
      `INSERT INTO presale_payouts
         (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, 'A9', ?, '1', '8', 'SENT', 1, ?, ?)`,
    ).bind('a9:' + orderId, orderId, INBOUND, BUYER, NOW, NOW).run();
    const sent = await executor.send(orderId);
    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'A9_PAYOUT_EXISTS');
    assert.equal(broadcasts.length, 0);
  }
});

test('concurrent prepare creates one payout row; concurrent send produces exactly one broadcast', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, payNano } = await paidOrder(db);
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { executor } = makeExecutor(db, {
    broadcastImpl: async () => { calls += 1; await gate; return { txHash: SEND }; },
  });

  const prep = await Promise.all([
    executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' }),
    executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' }),
  ]);
  assert.equal(prep.every((r) => r.ok), true, JSON.stringify(prep));
  assert.equal(prep.filter((r) => r.duplicate === false).length, 1);
  assert.equal(prep.filter((r) => r.duplicate === true).length, 1);
  const rows = await db.prepare("SELECT * FROM presale_payouts WHERE order_id = ? AND kind = 'REFUND'").bind(orderId).all();
  assert.equal(rows.results.length, 1);
  assert.equal(rows.results[0].amount, payNano);

  const first = executor.send(orderId);
  const second = executor.send(orderId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1, 'only one caller may invoke broadcaster');
  release();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal([r1, r2].filter((r) => r.sent === true).length, 1);
  assert.equal([r1, r2].filter((r) => r.sent === false).length, 1);
  const p = await payoutRow(db, 'refund:' + INBOUND);
  assert.equal(p.status, 'SENT');
  assert.equal(p.attempts, 1);
});

test('a failed OS spawn preserves the original single-case approval and one usable attempt', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId } = await paidOrder(db);
  let ready = false;
  const { executor, broadcasts } = makeExecutor(db, { broadcastImpl: async () => {
    if (!ready) throw Object.assign(new Error('ACTON_NOT_STARTED'), { code: 'ACTON_NOT_STARTED', notSent: true });
    return { txHash: SEND };
  } });
  const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
  assert.equal((await executor.send(orderId)).code, 'ACTON_NOT_STARTED');
  const row = await payoutRow(db, prepared.payoutId);
  assert.equal(row.status, 'PENDING');
  assert.equal(row.attempts, 0);
  ready = true;
  assert.equal((await executor.send(orderId)).sent, true);
  await executor.send(orderId);
  assert.equal(broadcasts.length, 2);
  assert.deepEqual(broadcasts[1], broadcasts[0]);
  assert.equal((await payoutRow(db, prepared.payoutId)).attempts, 1);
});

test('broadcast exception/unknown never rebroadcasts; reconcile unknown/mismatch stays pending, exact receipt settles once', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, payNano } = await paidOrder(db);
  let verifyMode = 'unknown';
  const { executor, broadcasts, verifies } = makeExecutor(db, {
    broadcastImpl: async () => { throw new Error('synthetic timeout'); },
    verifyImpl: async (payout) => {
      if (verifyMode === 'unknown') return { state: 'UNKNOWN' };
      if (verifyMode === 'throw') throw new Error('rpc unavailable');
      if (verifyMode === 'wrong-recipient') return receiptFor(payout, { recipient: OTHER });
      if (verifyMode === 'wrong-amount') return receiptFor(payout, { amount: String(BigInt(payout.amount) - 1n) });
      if (verifyMode === 'wrong-memo') return receiptFor(payout, { memo: 'refund:wrong' });
      if (verifyMode === 'incomplete') return { state: 'CONFIRMED', txHash: RECEIPT, scanComplete: true };
      return receiptFor(payout);
    },
  });
  const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
  assert.equal(prepared.ok, true);

  const sent = await executor.send(orderId);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.sent, false);
  assert.equal(sent.attempted, true);
  assert.equal(sent.code, 'BROADCAST_UNKNOWN');
  assert.equal(broadcasts.length, 1);
  let p = await payoutRow(db, prepared.payoutId);
  assert.equal(p.status, 'BROADCASTING');
  assert.equal(p.ambiguous, 1);
  assert.equal(p.attempts, 1);
  assert.equal(p.tx_hash, null);
  assert.equal((await orderRow(db, orderId)).status, 'REFUND_PENDING');

  const pendingSummary = await executor.status(orderId);
  assert.equal(pendingSummary.hasPending, true);
  assert.ok(pendingSummary.pendingItems.includes('REFUND_BROADCAST_UNKNOWN'));
  assert.equal(pendingSummary.refund.status, 'BROADCAST_UNKNOWN');

  const repeat = await executor.send(orderId);
  assert.equal(repeat.sent, false);
  assert.equal(repeat.alreadyAttempted, true);
  assert.equal(broadcasts.length, 1, 'must not broadcast again');

  for (const mode of ['unknown', 'throw', 'wrong-recipient', 'wrong-amount', 'wrong-memo', 'incomplete']) {
    verifyMode = mode;
    const r = await executor.reconcile(orderId);
    assert.equal(r.ok, true, `${mode}: ${JSON.stringify(r)}`);
    assert.equal(r.resolved, false, mode);
    assert.equal(r.pending, true, mode);
    assert.equal(r.refunded, undefined, mode);
    assert.equal((await payoutRow(db, prepared.payoutId)).status, 'BROADCASTING', mode);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_PENDING', mode);
  }
  assert.equal((await payoutRow(db, prepared.payoutId)).tx_hash, null);
  assert.equal(broadcasts.length, 1);

  verifyMode = 'exact';
  const verifiedBefore = verifies.length;
  const done = await executor.reconcile(orderId);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.resolved, true);
  assert.equal(done.changed, true);
  assert.equal(done.refunded, true);
  assert.equal(done.state, 'REFUNDED');
  assert.equal(done.receiptTxHash, RECEIPT);
  assert.equal(done.sendTxHash, null);
  assert.equal(verifies.length, verifiedBefore + 1);
  p = await payoutRow(db, prepared.payoutId);
  assert.equal(p.status, 'CONFIRMED');
  assert.equal(p.ambiguous, 0);
  const o = await orderRow(db, orderId);
  assert.equal(o.status, 'REFUNDED');
  assert.equal(o.payout_tx_hash, RECEIPT);
  assert.equal(o.refund_ton_nano, payNano);

  // Second reconcile is a read-only terminal no-op: no extra verify, no state change, no broadcast.
  const terminalUpdatedAt = o.updated_at;
  const again = await executor.reconcile(orderId);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRefunded, true);
  assert.equal(again.changed, false);
  assert.equal(verifies.length, verifiedBefore + 1);
  assert.equal(broadcasts.length, 1);
  assert.equal((await orderRow(db, orderId)).updated_at, terminalUpdatedAt);
  assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');

  // Repeated send after terminal also does nothing.
  const sendAgain = await executor.send(orderId);
  assert.equal(sendAgain.sent, false);
  assert.equal(sendAgain.alreadyRefunded, true);
  assert.equal(broadcasts.length, 1);
});

test('exact receipt settles exactly once and repeated send does not broadcast again', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId } = await paidOrder(db);
  let clockNow = NOW + 100;
  const { executor, broadcasts, verifies } = makeExecutor(db, {
    clock: () => clockNow,
    broadcastImpl: async () => ({ txHash: SEND }),
  });
  const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
  assert.equal(prepared.ok, true);
  const sent = await executor.send(orderId);
  assert.equal(sent.sent, true);
  assert.equal(broadcasts.length, 1);

  const againBeforeReceipt = await executor.send(orderId);
  assert.equal(againBeforeReceipt.sent, false);
  assert.equal(broadcasts.length, 1);

  clockNow = NOW + 200;
  const done = await executor.reconcile(orderId);
  assert.equal(done.resolved, true);
  assert.equal(done.changed, true);
  assert.equal(verifies.length, 1);
  const settledAt = (await orderRow(db, orderId)).updated_at;
  assert.equal(settledAt, NOW + 200);

  clockNow = NOW + 300;
  const second = await executor.reconcile(orderId);
  assert.equal(second.resolved, false);
  assert.equal(second.changed, false);
  assert.equal(second.alreadyRefunded, true);
  assert.equal(verifies.length, 1, 'terminal refund is not re-verified or re-terminated');
  assert.equal((await orderRow(db, orderId)).updated_at, settledAt);
  assert.equal((await payoutRow(db, prepared.payoutId)).attempts, 1);
  assert.equal(broadcasts.length, 1);
});

test('restart on the same SQLite DB reuses persisted state and never broadcasts twice', async () => {
  // Restart after successful send: new instance send is a no-op, reconcile completes.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, payNano } = await paidOrder(db);
    const first = makeExecutor(db);
    const prepared = await first.executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    assert.equal(prepared.ok, true);
    const sent = await first.executor.send(orderId);
    assert.equal(sent.sent, true);
    assert.equal(first.broadcasts.length, 1);

    const second = makeExecutor(db);
    const resend = await second.executor.send(orderId);
    assert.equal(resend.sent, false);
    assert.equal(resend.alreadyAttempted, true);
    assert.equal(second.broadcasts.length, 0);

    const done = await second.executor.reconcile(orderId);
    assert.equal(done.resolved, true);
    assert.equal(done.receiptTxHash, RECEIPT);
    assert.equal(second.broadcasts.length, 0);
    assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
    assert.equal((await payoutRow(db, prepared.payoutId)).amount, payNano);
  }
  // Restart after unknown broadcast: new instance must not resend even when reconciling.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await paidOrder(db);
    const first = makeExecutor(db, {
      broadcastImpl: async () => { throw new Error('timeout'); },
    });
    const prepared = await first.executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
    const unknown = await first.executor.send(orderId);
    assert.equal(unknown.code, 'BROADCAST_UNKNOWN');
    assert.equal(first.broadcasts.length, 1);

    const second = makeExecutor(db);
    const resend = await second.executor.send(orderId);
    assert.equal(resend.sent, false);
    assert.equal(resend.alreadyAttempted, true);
    assert.equal(second.broadcasts.length, 0);
    const done = await second.executor.reconcile(orderId);
    assert.equal(done.resolved, true);
    assert.equal(second.broadcasts.length, 0);
    assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
    assert.equal((await payoutRow(db, prepared.payoutId)).status, 'CONFIRMED');
  }
});

test('read-only reconciliation summary exposes integer-string amounts, issued/refund fields and pending state', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, payNano } = await paidOrder(db);
  const { executor } = makeExecutor(db);

  const fresh = await executor.status(orderId);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.orderStatus, 'PAYMENT_CONFIRMED');
  assert.equal(fresh.received.amountNano, payNano);
  assert.equal(fresh.received.inboundTxHash, INBOUND);
  assert.equal(fresh.received.sender, BUYER);
  assert.equal(fresh.received.payerMatchesOrder, true);
  assert.equal(fresh.issued.a9Raw, '0');
  assert.equal(fresh.issued.cards, 0);
  assert.equal(fresh.issued.delivered, false);
  assert.equal(fresh.refund.prepared, false);
  assert.equal(fresh.refund.status, 'NONE');
  assert.equal(fresh.hasPending, false);
  assert.deepEqual(fresh.pendingItems, []);
  assert.equal(typeof fresh.received.amountNano, 'string');
  assert.equal(typeof fresh.issued.a9Raw, 'string');
  assert.equal(typeof fresh.refund.amountNano, 'string');

  const prepared = await executor.prepare(orderId, { reason: 'system_failure', approvalRef: 'A' });
  assert.equal(prepared.ok, true);
  const preparedSummary = await executor.status(orderId);
  assert.equal(preparedSummary.refund.prepared, true);
  assert.equal(preparedSummary.refund.status, 'PREPARED');
  assert.equal(preparedSummary.refund.amountNano, payNano);
  assert.equal(preparedSummary.refund.recipient, BUYER);
  assert.equal(preparedSummary.refund.sendTxHash, null);
  assert.equal(preparedSummary.refund.receiptTxHash, null);
  assert.equal(preparedSummary.hasPending, true);
  assert.deepEqual(preparedSummary.pendingItems, ['REFUND_NOT_SENT']);

  const sent = await executor.send(orderId);
  assert.equal(sent.sent, true);
  await executor.reconcile(orderId);

  const beforeDump = db.dump();
  const summary = await executor.status(orderId);
  assert.equal(db.dump(), beforeDump, 'status() must be strictly read-only');
  assert.equal(summary.ok, true);
  assert.equal(summary.orderStatus, 'REFUNDED');
  assert.equal(summary.received.amountNano, payNano);
  assert.equal(summary.issued.a9Raw, '0');
  assert.equal(summary.issued.a9PayoutCount, 0);
  assert.equal(summary.issued.cards, 0);
  assert.equal(summary.issued.delivered, false);
  assert.equal(summary.refund.prepared, true);
  assert.equal(summary.refund.status, 'REFUNDED');
  assert.equal(summary.refund.payoutStatus, 'CONFIRMED');
  assert.equal(summary.refund.amountNano, payNano);
  assert.equal(summary.refund.feeNano, '0');
  assert.equal(summary.refund.recipient, BUYER);
  assert.equal(summary.refund.inboundTxHash, INBOUND);
  assert.equal(summary.refund.queryId, prepared.queryId);
  assert.equal(summary.refund.memo, `refund:${prepared.queryId}`);
  assert.equal(summary.refund.sendTxHash, SEND);
  assert.equal(summary.refund.receiptTxHash, RECEIPT);
  assert.equal(summary.refund.attempts, 1);
  assert.equal(summary.refund.ambiguous, false);
  assert.equal(summary.refund.reason, 'system_failure');
  assert.equal(summary.hasPending, false);
  assert.deepEqual(summary.pendingItems, []);
  assert.equal(typeof summary.received.amountNano, 'string');
  assert.equal(typeof summary.issued.a9Raw, 'string');
  assert.equal(typeof summary.refund.amountNano, 'string');
  assert.equal(typeof summary.refund.feeNano, 'string');
});
