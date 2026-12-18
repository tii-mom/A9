// 单案退款 Runner：审批落库、确定性 tick、新旧路径互斥、并发防重与异常恢复。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMigratedSqliteD1 } from './helpers/test-env.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1PresaleRepo } from '../src/d1-presale-repo.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import {
  runSingleCaseRefundTick,
  recordSingleCaseRefundApproval,
  listSingleCaseRefundApprovals,
  getSingleCaseRefundApproval,
  updateSingleCaseRefundApprovalStatus,
  createSingleCaseGuardedRefundBroadcaster,
  isSingleCaseRefundApprovedOrder,
  SINGLE_CASE_REFUND_APPROVAL_ACTION,
  SINGLE_CASE_REFUND_EVENT_ACTION,
} from '../src/single-case-refund-runner.mjs';

const addr = (d) => '0:' + d.repeat(64);
const HOT = addr('1');
const BUYER = addr('2');
const OTHER = addr('3');
const INBOUND = 'ab'.repeat(32);
const SEND = 'cd'.repeat(32);
const RECEIPT = 'ef'.repeat(32);
const NOW = 1_800_000_000;

async function paidOrder(db, { orderId = null, inboundHash = INBOUND } = {}) {
  const engine = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true });
  const intent = await engine.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze', orderId });
  const at = NOW + 1;
  const res = await engine.ingestInbound({
    txHash: inboundHash, finality: 'finalized', from: BUYER, to: HOT,
    valueNano: intent.payTonNano, memo: intent.memo, utime: at,
  }, at);
  assert.equal(res.action, 'CONFIRM', `${res.action}/${res.reason}`);
  return { engine, orderId: intent.orderId, payNano: String(intent.payTonNano), inboundHash, at };
}

function completeReceipt(payout, overrides = {}) {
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

function makeIo() {
  const broadcasts = [];
  const verifies = [];
  let receiptMode = 'complete';
  let broadcastMode = 'ok';
  const broadcaster = async (instruction) => {
    broadcasts.push(instruction);
    if (broadcastMode === 'throw') throw new Error('synthetic timeout');
    if (broadcastMode === 'unknown') return { state: 'UNKNOWN' };
    return { txHash: SEND };
  };
  const verifier = async (payout, context) => {
    verifies.push({ payout, context });
    if (receiptMode === 'missing-sender') return completeReceipt(payout, { sender: undefined, from: undefined, source: undefined });
    if (receiptMode === 'missing-scan') { const r = completeReceipt(payout); delete r.scanComplete; return r; }
    if (receiptMode === 'unknown') return { state: 'PENDING' };
    if (receiptMode === 'throw') throw new Error('rpc down');
    return completeReceipt(payout);
  };
  return {
    broadcasts, verifies, broadcaster, verifier,
    setReceiptMode(mode) { receiptMode = mode; },
    setBroadcastMode(mode) { broadcastMode = mode; },
  };
}

const orderRow = (db, orderId) => db.prepare('SELECT * FROM presale_orders WHERE order_id = ?').bind(orderId).first();
const payoutRows = async (db, orderId) => (await db.prepare(
  "SELECT * FROM presale_payouts WHERE order_id = ? AND kind = 'REFUND' ORDER BY created_at, payout_id",
).bind(orderId).all()).results;
const auditRows = async (db) => (await db.prepare(
  'SELECT * FROM admin_audit_logs WHERE action IN (?, ?) ORDER BY id ASC',
).bind(SINGLE_CASE_REFUND_APPROVAL_ACTION, SINGLE_CASE_REFUND_EVENT_ACTION).all()).results;

test('approval is persisted in admin_audit_logs with required fields, idempotent and conflict-checked', async () => {
  const db = await createMigratedSqliteD1();
  const created = await recordSingleCaseRefundApproval({
    db, orderId: 'order-approval-1', reason: 'system_failure', approvalRef: 'APR-001',
    faultParty: 'SYSTEM', approvedFeeNano: null, feeRuleRef: '', actor: 'ops-1', nowSec: NOW + 5,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.duplicate, false);
  const rows = await auditRows(db);
  assert.equal(rows.length, 1);
  const detail = JSON.parse(rows[0].detail_json);
  assert.equal(rows[0].action, SINGLE_CASE_REFUND_APPROVAL_ACTION);
  assert.equal(detail.orderId, 'order-approval-1');
  assert.equal(detail.reason, 'system_failure');
  assert.equal(detail.approvalRef, 'APR-001');
  assert.equal(detail.faultParty, 'SYSTEM');
  assert.equal(detail.approvedFeeNano, null);
  assert.equal(detail.feeRuleRef, '');
  assert.equal(detail.approvedAt, NOW + 5);
  assert.equal(detail.status, 'APPROVED');
  assert.equal(Number(rows[0].created_at), NOW + 5);

  const replay = await recordSingleCaseRefundApproval({
    db, orderId: 'order-approval-1', reason: 'system_failure', approvalRef: 'APR-001', nowSec: NOW + 9,
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal((await auditRows(db)).length, 1, 'idempotent replay must not duplicate approval');

  const conflict = await recordSingleCaseRefundApproval({
    db, orderId: 'order-approval-1', reason: 'system_failure', approvalRef: 'APR-002', nowSec: NOW + 10,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'APPROVAL_CONFLICT');

  const untrusted = await recordSingleCaseRefundApproval({
    db, orderId: 'order-approval-2', reason: 'r', approvalRef: 'A', recipient: OTHER, nowSec: NOW,
  });
  assert.equal(untrusted.ok, false);
  assert.equal(untrusted.code, 'UNTRUSTED_APPROVAL_FIELD');

  const listed = await listSingleCaseRefundApprovals(db);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].orderId, 'order-approval-1');
  assert.equal((await getSingleCaseRefundApproval(db, 'order-approval-1')).status, 'APPROVED');
  assert.equal(await isSingleCaseRefundApprovedOrder(db, 'order-approval-1'), true);
  assert.equal(await isSingleCaseRefundApprovedOrder(db, 'unknown-order'), false);

  // Terminal status cannot regress; repeated same status is a no-op.
  const refunded = await updateSingleCaseRefundApprovalStatus({
    db, orderId: 'order-approval-1', status: 'REFUNDED', nowSec: NOW + 20,
    extra: { receiptTxHash: RECEIPT, amount: '100' },
  });
  assert.equal(refunded.ok, true);
  assert.equal(refunded.approval.status, 'REFUNDED');
  const again = await updateSingleCaseRefundApprovalStatus({
    db, orderId: 'order-approval-1', status: 'REFUNDED', nowSec: NOW + 21,
    extra: { receiptTxHash: RECEIPT, amount: '100' },
  });
  assert.equal(again.changed, false);
  const downgrade = await updateSingleCaseRefundApprovalStatus({
    db, orderId: 'order-approval-1', status: 'SENT', nowSec: NOW + 22,
  });
  assert.equal(downgrade.changed, false);
  assert.equal(downgrade.terminal, true);
  assert.equal((await getSingleCaseRefundApproval(db, 'order-approval-1')).status, 'REFUNDED');
});

test('deterministic tick drives only persisted approved order: prepare -> send -> reconcile -> REFUNDED', async () => {
  const db = await createMigratedSqliteD1();
  const approved = await paidOrder(db);
  const unapproved = await paidOrder(db, { orderId: null, inboundHash: '12'.repeat(32) });
  // Unapproved paid order with an explicit approval object kept only in memory must never be touched.
  const recorded = await recordSingleCaseRefundApproval({
    db, orderId: approved.orderId, reason: 'system_failure', approvalRef: 'APR-TICK-1', nowSec: NOW + 2,
  });
  assert.equal(recorded.ok, true);
  const io = makeIo();
  const repo = new D1PresaleRepo({ db });
  const summary = await runSingleCaseRefundTick({
    db, repo, nowSec: NOW + 10, verifier: io.verifier, broadcaster: io.broadcaster,
    hotWalletAddress: HOT, approvals: null,
  });
  assert.equal(summary.ok, true, JSON.stringify(summary));
  assert.equal(summary.refunded, 1, JSON.stringify(summary));
  assert.equal(io.broadcasts.length, 1);
  assert.equal(io.verifies.length, 1);
  assert.equal(io.verifies[0].payout.recipient, BUYER);
  assert.equal(io.verifies[0].payout.amount, approved.payNano);
  assert.equal(io.broadcasts[0].recipient, BUYER);
  assert.equal(io.broadcasts[0].tonNano, approved.payNano);
  const o = await orderRow(db, approved.orderId);
  assert.equal(o.status, 'REFUNDED');
  assert.equal(o.payout_tx_hash, RECEIPT);
  assert.equal(o.refund_ton_nano, approved.payNano);
  const p = await payoutRows(db, approved.orderId);
  assert.equal(p.length, 1);
  assert.equal(p[0].status, 'CONFIRMED');
  assert.equal(p[0].tx_hash, SEND);
  // Unapproved order untouched: no refund payout and still PAYMENT_CONFIRMED.
  assert.equal((await orderRow(db, unapproved.orderId)).status, 'PAYMENT_CONFIRMED');
  assert.equal((await payoutRows(db, unapproved.orderId)).length, 0);
  // Approval status history persisted with decision amount.
  const approval = await getSingleCaseRefundApproval(db, approved.orderId);
  assert.equal(approval.status, 'REFUNDED');
  assert.equal(approval.amount, approved.payNano);
  assert.equal(approval.receiptTxHash, RECEIPT);
  assert.equal(approval.sendTxHash, SEND);
  const events = (await auditRows(db)).map((r) => JSON.parse(r.detail_json));
  assert.deepEqual(events.map((e) => e.status), ['APPROVED', 'PREPARED', 'SENT', 'REFUNDED']);
  assert.equal(events[1].amount, approved.payNano);
  assert.equal(events[1].recipient, BUYER);
  // Terminal tick is a no-op.
  const second = await runSingleCaseRefundTick({
    db, repo, nowSec: NOW + 20, verifier: io.verifier, broadcaster: io.broadcaster, hotWalletAddress: HOT,
  });
  assert.equal(second.processed, 0);
  assert.equal(second.refunded, 0);
  assert.equal(io.broadcasts.length, 1);
  assert.equal(io.verifies.length, 1);
  assert.equal((await auditRows(db)).length, 4);
});

test('tick accepts approval requests only after persisting them; unpersisted string order ids are rejected', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId } = await paidOrder(db);
  const io = makeIo();
  const rejected = await runSingleCaseRefundTick({
    db, nowSec: NOW + 5, verifier: io.verifier, broadcaster: io.broadcaster, hotWalletAddress: HOT,
    approvals: [orderId],
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.errors.some((e) => e.code === 'APPROVAL_NOT_PERSISTED'), true);
  assert.equal((await payoutRows(db, orderId)).length, 0);
  assert.equal(io.broadcasts.length, 0);

  const driven = await runSingleCaseRefundTick({
    db, nowSec: NOW + 6, verifier: io.verifier, broadcaster: io.broadcaster, hotWalletAddress: HOT,
    approvals: [{ orderId, reason: 'system_failure', approvalRef: 'APR-ARRAY-1' }],
  });
  assert.equal(driven.ok, true, JSON.stringify(driven));
  assert.equal(driven.refunded, 1, JSON.stringify(driven));
  assert.equal((await auditRows(db)).length >= 4, true);
  assert.equal((await getSingleCaseRefundApproval(db, orderId)).approvalRef, 'APR-ARRAY-1');
});

test('incomplete/unknown receipt keeps approval pending across ticks without rebroadcast; complete receipt settles once', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, payNano } = await paidOrder(db);
  assert.equal((await recordSingleCaseRefundApproval({
    db, orderId, reason: 'system_failure', approvalRef: 'APR-PENDING', nowSec: NOW + 2,
  })).ok, true);
  const io = makeIo();
  for (const mode of ['missing-sender', 'missing-scan', 'unknown', 'throw']) {
    io.setReceiptMode(mode);
    const summary = await runSingleCaseRefundTick({
      db, nowSec: NOW + 10, verifier: io.verifier, broadcaster: io.broadcaster, hotWalletAddress: HOT,
    });
    assert.equal(summary.ok, true, mode);
    const approval = await getSingleCaseRefundApproval(db, orderId);
    assert.equal(approval.status, 'AWAITING_RECEIPT', `${mode}: ${JSON.stringify(approval)}`);
    assert.ok(approval.code, mode);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT', mode);
    const p = await payoutRows(db, orderId);
    assert.equal(p.length, 1, mode);
    assert.equal(p[0].status, 'SENT', mode);
    assert.equal(p[0].ambiguous, 1, mode);
    assert.equal(io.broadcasts.length, 1, mode);
    assert.equal((await orderRow(db, orderId)).refund_ton_nano, payNano, mode);
  }
  io.setReceiptMode('complete');
  const beforeVerify = io.verifies.length;
  const done = await runSingleCaseRefundTick({
    db, nowSec: NOW + 30, verifier: io.verifier, broadcaster: io.broadcaster, hotWalletAddress: HOT,
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.refunded, 1, JSON.stringify(done));
  assert.equal(io.broadcasts.length, 1, 'no rebroadcast after missing/unknown receipts');
  assert.equal(io.verifies.length, beforeVerify + 1);
  assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
  assert.equal((await payoutRows(db, orderId))[0].status, 'CONFIRMED');
  assert.equal((await getSingleCaseRefundApproval(db, orderId)).status, 'REFUNDED');
  // Further ticks are terminal no-ops.
  const after = await runSingleCaseRefundTick({
    db, nowSec: NOW + 40, verifier: io.verifier, broadcaster: io.broadcaster, hotWalletAddress: HOT,
  });
  assert.equal(after.processed, 0);
  assert.equal(io.broadcasts.length, 1);
  assert.equal(io.verifies.length, beforeVerify + 1);
});

test('crash after broadcast/unknown never rebroadcasts on a fresh runner; reconcile-only tick settles receipt', async () => {
  // Unknown broadcast (exception) -> BROADCASTING + ambiguous; fresh tick reconcile-only.
  {
    const db = await createMigratedSqliteD1();
    const { orderId, payNano } = await paidOrder(db);
    assert.equal((await recordSingleCaseRefundApproval({
      db, orderId, reason: 'system_failure', approvalRef: 'APR-CRASH', nowSec: NOW + 2,
    })).ok, true);
    const first = makeIo();
    first.setBroadcastMode('throw');
    first.setReceiptMode('unknown');
    const r1 = await runSingleCaseRefundTick({
      db, nowSec: NOW + 10, verifier: first.verifier, broadcaster: first.broadcaster, hotWalletAddress: HOT,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.broadcastUnknown, 1, JSON.stringify(r1));
    assert.equal(first.broadcasts.length, 1);
    assert.equal(['SEND_UNKNOWN', 'AWAITING_RECEIPT'].includes((await getSingleCaseRefundApproval(db, orderId)).status), true);
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_PENDING');
    const p1 = await payoutRows(db, orderId);
    assert.equal(p1.length, 1);
    assert.equal(p1[0].status, 'BROADCASTING');
    assert.equal(p1[0].ambiguous, 1);
    assert.equal(p1[0].attempts, 1);
    assert.equal(p1[0].tx_hash, null);

    // Fresh instance, chain scan unavailable => reconcileOnly: must only verify, never send/prepare.
    const second = makeIo();
    const r2 = await runSingleCaseRefundTick({
      db, nowSec: NOW + 20, verifier: second.verifier, broadcaster: second.broadcaster,
      hotWalletAddress: HOT, reconcileOnly: true,
    });
    assert.equal(r2.ok, true);
    assert.equal(second.broadcasts.length, 0);
    assert.equal(r2.refunded, 1, JSON.stringify(r2));
    assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
    assert.equal((await orderRow(db, orderId)).payout_tx_hash, RECEIPT);
    assert.equal((await orderRow(db, orderId)).refund_ton_nano, payNano);
    assert.equal((await payoutRows(db, orderId))[0].status, 'CONFIRMED');
    assert.equal((await getSingleCaseRefundApproval(db, orderId)).status, 'REFUNDED');
  }
  // Crash after SENT recorded: next tick has payout SENT and only reconciles.
  {
    const db = await createMigratedSqliteD1();
    const { orderId } = await paidOrder(db);
    assert.equal((await recordSingleCaseRefundApproval({
      db, orderId, reason: 'system_failure', approvalRef: 'APR-SENT', nowSec: NOW + 2,
    })).ok, true);
    const first = makeIo();
    first.setReceiptMode('unknown');
    const r1 = await runSingleCaseRefundTick({
      db, nowSec: NOW + 10, verifier: first.verifier, broadcaster: first.broadcaster, hotWalletAddress: HOT,
    });
    assert.equal(r1.sent, 1, JSON.stringify(r1));
    assert.equal((await orderRow(db, orderId)).status, 'REFUND_SENT');
    assert.equal(first.broadcasts.length, 1);

    const second = makeIo();
    const r2 = await runSingleCaseRefundTick({
      db, nowSec: NOW + 20, verifier: second.verifier, broadcaster: second.broadcaster, hotWalletAddress: HOT,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.prepared, 0);
    assert.equal(second.broadcasts.length, 0, 'recorded SENT payout must not be rebound/broadcast');
    assert.equal(r2.refunded, 1, JSON.stringify(r2));
    assert.equal((await orderRow(db, orderId)).status, 'REFUNDED');
    assert.equal((await payoutRows(db, orderId))[0].attempts, 1);
  }
});

test('concurrent ticks on the same approval produce one payout row and exactly one broadcast/confirmation', async () => {
  const db = await createMigratedSqliteD1();
  const { orderId, payNano } = await paidOrder(db);
  assert.equal((await recordSingleCaseRefundApproval({
    db, orderId, reason: 'system_failure', approvalRef: 'APR-CONC', nowSec: NOW + 2,
  })).ok, true);
  let broadcasts = 0;
  let verifies = 0;
  const broadcaster = async () => {
    broadcasts += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { txHash: SEND };
  };
  const verifier = async (payout) => {
    verifies += 1;
    return completeReceipt(payout);
  };
  const repo = new D1PresaleRepo({ db });
  const results = await Promise.all([
    runSingleCaseRefundTick({ db, repo, nowSec: NOW + 10, verifier, broadcaster, hotWalletAddress: HOT }),
    runSingleCaseRefundTick({ db, repo, nowSec: NOW + 10, verifier, broadcaster, hotWalletAddress: HOT }),
    runSingleCaseRefundTick({ db, repo, nowSec: NOW + 10, verifier, broadcaster, hotWalletAddress: HOT }),
  ]);
  assert.equal(results.every((r) => r.ok), true, JSON.stringify(results));
  assert.equal(broadcasts, 1, 'exactly one broadcast across concurrent ticks');
  assert.equal(verifies >= 1 && verifies <= 3, true);
  const payouts = await payoutRows(db, orderId);
  assert.equal(payouts.length, 1);
  assert.equal(payouts[0].status, 'CONFIRMED');
  assert.equal(payouts[0].attempts, 1);
  assert.equal(payouts[0].tx_hash, SEND);
  assert.equal(payouts[0].amount, payNano);
  const o = await orderRow(db, orderId);
  assert.equal(o.status, 'REFUNDED');
  assert.equal(o.payout_tx_hash, RECEIPT);
  assert.equal((await getSingleCaseRefundApproval(db, orderId)).status, 'REFUNDED');
  // Confirmed once: only the winning tick reports refunded.
  assert.equal(results.reduce((n, r) => n + r.refunded, 0), 1, JSON.stringify(results));
});

test('old path excludes approved single-case orders and old refundBroadcaster refuses them', async () => {
  const db = await createMigratedSqliteD1();
  const { engine, orderId, payNano } = await paidOrder(db);
  assert.equal((await recordSingleCaseRefundApproval({
    db, orderId, reason: 'system_failure', approvalRef: 'APR-EXCL', nowSec: NOW + 2,
  })).ok, true);
  const repo = new D1PresaleRepo({ db });
  // Prepare single-case refund payout (PENDING) via normal tick with receipt unavailable? Use executor directly.
  const prepared = await runSingleCaseRefundTick({
    db, repo, nowSec: NOW + 3,
    verifier: async (p) => completeReceipt(p),
    broadcaster: async () => ({ txHash: SEND }),
    hotWalletAddress: HOT, reconcileOnly: true,
  });
  assert.equal(prepared.processed, 1);
  assert.equal((await payoutRows(db, orderId)).length, 0, 'reconcileOnly without payout must not prepare');

  // Persist a single-case refund payout row in PENDING without broadcasting (equivalent to prepare).
  const { createSingleCaseRefundExecutor } = await import('../src/single-case-refund-executor.mjs');
  const preparedExec = createSingleCaseRefundExecutor({
    repo, db, clock: () => NOW + 4, hotWalletAddress: HOT,
    broadcaster: async () => ({ txHash: SEND }), verifier: async (p) => completeReceipt(p),
  });
  const prep = await preparedExec.prepare(orderId, { reason: 'system_failure', approvalRef: 'APR-EXCL' });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.equal((await orderRow(db, orderId)).status, 'REFUND_PENDING');
  assert.equal((await payoutRows(db, orderId))[0].status, 'PENDING');

  // Old PresalePayoutRunner must not claim or broadcast the approved order's refund payout.
  let legacySends = 0;
  const legacyRunner = new PresalePayoutRunner({
    engine,
    tonCenter: { async fetchInboundTransfersSince() { return { transfers: [], scanComplete: true }; } },
    a9Broadcaster: async () => ({ txHash: SEND }),
    tonRefundBroadcaster: async () => { legacySends += 1; return { txHash: SEND }; },
    payoutVerifier: async (p) => completeReceipt(p),
    execute: true,
    clockMs: () => 0,
    logger: { log() {}, error() {} },
    singleCaseRefund: false,
  });
  await legacyRunner.tick(NOW + 5);
  assert.equal(legacySends, 0, 'old path must not broadcast single-case refund');
  const p = await payoutRows(db, orderId);
  assert.equal(p.length, 1);
  assert.equal(p[0].status, 'PENDING');
  assert.equal(p[0].attempts, 0);
  assert.equal((await orderRow(db, orderId)).status, 'REFUND_PENDING');
  assert.equal(p[0].amount, payNano);

  // Guarded old refundBroadcaster refuses approved order and passes non-approved instructions through.
  const guardedSends = [];
  const guarded = createSingleCaseGuardedRefundBroadcaster({
    db, broadcaster: async (instruction) => { guardedSends.push(instruction); return { txHash: SEND }; },
  });
  await assert.rejects(
    guarded({ orderId, payoutId: 'refund:' + INBOUND, kind: 'REFUND', recipient: BUYER, tonNano: payNano, memo: 'refund:1' }),
    (e) => e?.code === 'SINGLE_CASE_REFUND_PATH_EXCLUSIVE',
  );
  assert.equal(guardedSends.length, 0);
  const pass = await guarded({ orderId: 'legacy-unapproved-order', payoutId: 'refund:legacy', kind: 'REFUND', recipient: OTHER, tonNano: '1', memo: 'refund:1' });
  assert.equal(pass.txHash, SEND);
  assert.equal(guardedSends.length, 1);
});

test('PresalePayoutRunner wiring auto-drives approved single-case refund end to end', async () => {
  const db = await createMigratedSqliteD1();
  const { engine, orderId, payNano } = await paidOrder(db);
  assert.equal((await recordSingleCaseRefundApproval({
    db, orderId, reason: 'system_failure', approvalRef: 'APR-WIRE', nowSec: NOW + 2,
  })).ok, true);
  let singleSends = 0;
  let legacySends = 0;
  const singleBroadcasts = [];
  const runner = new PresalePayoutRunner({
    engine,
    tonCenter: { async fetchInboundTransfersSince() { return { transfers: [], scanComplete: true }; } },
    a9Broadcaster: async () => ({ txHash: SEND }),
    tonRefundBroadcaster: async () => { legacySends += 1; return { txHash: SEND }; },
    payoutVerifier: async (p) => completeReceipt(p),
    execute: true,
    clockMs: () => 0,
    logger: { log() {}, error() {} },
    singleCaseRefund: {
      broadcaster: async (instruction) => { singleSends += 1; singleBroadcasts.push(instruction); return { txHash: SEND }; },
      verifier: async (p) => completeReceipt(p),
    },
  });
  const summary = await runner.tick(NOW + 10);
  assert.equal(summary.singleCaseRefund?.ok, true, JSON.stringify(summary));
  assert.equal(summary.singleCaseRefund.refunded, 1, JSON.stringify(summary));
  assert.equal(singleSends, 1);
  assert.equal(legacySends, 0);
  assert.equal(singleBroadcasts[0].recipient, BUYER);
  assert.equal(singleBroadcasts[0].tonNano, payNano);
  const o = await orderRow(db, orderId);
  assert.equal(o.status, 'REFUNDED');
  assert.equal(o.payout_tx_hash, RECEIPT);
  const p = await payoutRows(db, orderId);
  assert.equal(p.length, 1);
  assert.equal(p[0].status, 'CONFIRMED');
  assert.equal(p[0].tx_hash, SEND);
  assert.equal((await getSingleCaseRefundApproval(db, orderId)).status, 'REFUNDED');
  // Second tick is a no-op; old path never broadcasts the settled refund.
  const again = await runner.tick(NOW + 20);
  assert.equal(again.singleCaseRefund.processed, 0);
  assert.equal(singleSends, 1);
  assert.equal(legacySends, 0);
  assert.equal((await payoutRows(db, orderId)).length, 1);
});
