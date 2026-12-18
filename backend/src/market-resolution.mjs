// Administrative resolution of existing market obligations. This module only reads chain
// evidence and commits ledger state; it never signs, transfers, or recovers anyone's funds.
import { QuestCardError } from './quest-card-engine.mjs';
import { addressKey, normalizeTonAddress } from './ton-address.mjs';
import { createVerifiedAuditStatement } from './audit-log.mjs';
import { TonCenterClient } from './toncenter.mjs';

const reject = (code, message, status = 409) => { throw new QuestCardError(code, message, status); };
const hash = (value) => {
  const text = String(value || '').trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(text)) reject('INVALID_TX_HASH', '必须提交完整的真实链上交易哈希', 400);
  return text;
};
// Chain responses and older ledger events can contain base64 rather than the admin API's hex format.
const chainHash = (value) => hash(TonCenterClient.normalizeTxHashHex(value));
async function digest(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (x) => x.toString(16).padStart(2, '0')).join('');
}

export function requireMarketWalletSnapshot(row, { strict = true } = {}) {
  const wallets = { buyer: row.buyer_wallet_address, seller: row.seller_wallet_address, team: row.team_fee_wallet_address };
  if (!normalizeTonAddress(wallets.team) || !wallets.buyer || !wallets.seller
      || (strict && !(normalizeTonAddress(wallets.buyer) && normalizeTonAddress(wallets.seller)))) {
    reject('MARKET_PAYMENT_CONTEXT_REVIEW', '原单支付地址未能核实，请人工核对，不要重新付款');
  }
  return wallets;
}

export function marketPaymentStart(row) {
  const timestamp = Number(row.locked_at ?? row.created_at);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    reject('PAYMENT_STATE_UNRESOLVED', '订单付款核验起始时间缺失');
  }
  return timestamp;
}

// A listing may be locked again after a genuinely empty order. Scope observations
// to its original server-issued memo even when an administrator filters by hash.
export const marketEvidenceId = row => 'market_evidence:' + row.listing_id + ':' + row.order_memo;

export async function resolvePartialMarketPayment(engine, args, nowSec) {
  const { db } = engine;
  if (!engine.requireOnchainVerification || !engine.onchainTransferVerifier)
    reject('ONCHAIN_VERIFIER_UNAVAILABLE', '管理处置必须配置严格链上核验', 503);
  if (args.audit?.scope !== 'admin:write' || !args.audit?.operatorId) reject('FORBIDDEN', '管理写权限必需', 403);
  const decision = args.decision;
  if (!['COMPLETE', 'PREPARE_REFUND', 'REFUND'].includes(decision)) reject('BAD_REQUEST', '未知的市场处置动作', 400);
  const agreementRef = String(args.agreementRef || '').trim();
  if (!agreementRef || agreementRef.length > 160 || /[\r\n\0]/.test(agreementRef))
    reject('AGREEMENT_REQUIRED', '请登记双方协商记录编号（不含凭证或私密原文）', 400);
  if (!Array.isArray(args.paymentTxHashes) || args.paymentTxHashes.length > 2
      || (decision !== 'REFUND' && !args.paymentTxHashes.length))
    reject('PAYMENT_EVIDENCE_REQUIRED', '请提交本单实际付款的交易哈希', 400);
  const payments = [...new Set(args.paymentTxHashes.map(hash))].sort();
  const refunds = (Array.isArray(args.refunds) ? args.refunds : []).map((x) => ({
    paymentTxHash: hash(x.paymentTxHash), refundTxHash: hash(x.refundTxHash),
  })).sort((a, b) => a.paymentTxHash.localeCompare(b.paymentTxHash));
  if (refunds.length > 2 || new Set(refunds.map((x) => x.paymentTxHash)).size !== refunds.length
      || new Set(refunds.map((x) => x.refundTxHash)).size !== refunds.length) reject('BAD_REQUEST', '退款凭据不可重复', 400);
  const row = await db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ?').bind(args.listingId).first();
  if (!row) reject('LISTING_NOT_FOUND', '未找到对应挂单', 404);
  const key = await digest(`${row.listing_id}:${row.order_memo}`);
  const resolutionId = `qmr_${key}`;
  const prepareId = `qmr_prepare_${key}`;
  const requestHash = await digest(JSON.stringify([decision, agreementRef, payments, refunds]));
  const resolved = await db.prepare('SELECT detail_json FROM quest_card_events WHERE event_id = ?').bind(resolutionId).first();
  if (resolved) {
    const prior = JSON.parse(resolved.detail_json);
    if (prior.requestHash !== requestHash) reject('RESOLUTION_CONFLICT', '本单已按另一份处置证据完成');
    return { listingId: row.listing_id, decision, alreadyResolved: true, audit: 'recorded' };
  }
  if (row.status !== 'LOCKED' || !['PARTIAL_PAYMENT', 'REFUND_REVIEW'].includes(row.reconcile_status))
    reject('NOT_PARTIAL_PAYMENT', '只允许处置仍锁定的部分到账订单');
  const wallets = requireMarketWalletSnapshot(row);
  const evidenceId = marketEvidenceId(row);
  const expected = [
    { destination: wallets.seller, minAmountRaw: row.seller_net_a9_raw, memo: row.order_memo },
    { destination: wallets.team, minAmountRaw: row.team_fee_a9_raw, memo: row.order_memo },
  ];
  const auditStmt = (eventId) => createVerifiedAuditStatement(db, {
    action: 'admin.market.resolve_partial', path: args.audit.path, method: 'POST', actorHint: args.audit.actorHint,
    operatorId: args.audit.operatorId, jti: args.audit.jti,
    clientIp: args.audit.clientIp, statusCode: 200, createdAt: nowSec,
    detail: { listingId: row.listing_id, decision, agreementRef, resolutionEventId: eventId },
  });
  // Use a deterministic event ID as the idempotent resolution receipt.
  const receiptStmt = (detail) => db.prepare(`INSERT INTO quest_card_events
    (event_id,card_id,event_type,actor_user_id,detail_json,created_at) VALUES(?,?,'MARKET_PARTIAL_RESOLVED','admin',?,?)`)
    .bind(resolutionId, row.card_id, JSON.stringify(detail), nowSec);

  if (decision === 'REFUND' && payments.length === 0) {
    if (row.reconcile_status !== 'REFUND_REVIEW' || !engine.noPaymentVerifier) reject('REFUND_PREPARATION_REQUIRED', '需要服务器链上无付款核验', 409);
    const priorPayment = await db.prepare(`SELECT 1 AS present FROM quest_card_events
      WHERE card_id = ? AND event_type = 'PARTIAL_PAYMENT_RECONCILE'
        AND json_extract(detail_json, '$.listingId') = ? LIMIT 1`).bind(row.card_id, row.listing_id).first();
    const priorPreparation = await db.prepare('SELECT 1 AS present FROM quest_card_events WHERE event_id = ?').bind(prepareId).first();
    if (priorPayment || priorPreparation) reject('PAYMENT_EVIDENCE_MISMATCH', '订单已有付款或退款记录，不能按零付款释放');
    try {
      await engine._requireOnchainTransfers({ senderAddress: wallets.buyer, evidenceId,
        expectedTransfers: expected, minUtime: marketPaymentStart(row) });
      reject('PAYMENT_EVIDENCE_MISMATCH', '已发现付款，不能按零付款释放');
    } catch (error) {
      if (error?.code !== 'ONCHAIN_TX_PENDING') throw error;
      if (!error.emptyScan) reject('PAYMENT_STATE_UNRESOLVED', '已发现付款记录，不能按零付款释放');
    }
    const proof = await engine.noPaymentVerifier({ orderId: row.listing_id, senderAddress: wallets.buyer, minUtime: marketPaymentStart(row), expiresAt: Number(row.lock_until),
      paymentRecipients: [wallets.seller, wallets.team], paymentMemo: row.order_memo });
    if (proof?.state !== 'FINAL_NO_PAYMENT' || !Number.isSafeInteger(proof.coveredThrough) || proof.coveredThrough <= Number(row.lock_until)) {
      reject('PAYMENT_STATE_UNRESOLVED', '链上付款状态仍无法确认，不能释放挂单', 409);
    }
    const statements = [
      db.prepare(`UPDATE quest_card_listings SET status = 'CANCELLED', reconcile_status = NULL, updated_at = ?
        WHERE listing_id = ? AND status = 'LOCKED' AND reconcile_status = 'REFUND_REVIEW' AND order_memo = ? AND team_fee_wallet_address = ?
          AND EXISTS(SELECT 1 FROM quest_cards WHERE card_id = ? AND owner_user_id = ? AND status = 'LISTED')
          AND NOT EXISTS(SELECT 1 FROM quest_card_events WHERE event_id IN (?,?))
          AND NOT EXISTS(SELECT 1 FROM quest_card_events WHERE card_id = ? AND event_type = 'PARTIAL_PAYMENT_RECONCILE'
            AND json_extract(detail_json, '$.listingId') = ?)`)
        .bind(nowSec, row.listing_id, row.order_memo, wallets.team, row.card_id, row.seller_user_id, prepareId, evidenceId, row.card_id, row.listing_id),
      db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
        VALUES(?,?,CASE WHEN changes() = 1 THEN 'MARKET_ZERO_PAYMENT_RELEASED' ELSE NULL END,'admin',?,?)`)
        .bind(`qmr_zero_release_${key}`, row.card_id, JSON.stringify({ listingId: row.listing_id, proof }), nowSec),
      db.prepare(`UPDATE quest_cards SET status = 'OWNED', updated_at = ? WHERE card_id = ? AND owner_user_id = ? AND status = 'LISTED'`)
        .bind(nowSec, row.card_id, row.seller_user_id),
      receiptStmt({ requestHash, decision, agreementRef, payments: [], proof }),
      auditStmt(resolutionId),
    ];
    if (row.applied_voucher_id) statements.push(db.prepare("UPDATE quest_card_discount_vouchers SET status = 'AVAILABLE', used_listing_id = NULL, updated_at = ? WHERE voucher_id = ? AND status = 'LOCKED' AND used_listing_id = ?")
      .bind(nowSec, row.applied_voucher_id, row.listing_id));
    try { await db.batch(statements); }
    catch (error) {
      if (/UNIQUE|NOT NULL constraint/i.test(String(error?.message))) reject('RESOLUTION_CONFLICT', '订单或付款证据已变化，已完整回滚');
      throw error;
    }
    return { listingId: row.listing_id, decision, status: 'CANCELLED', audit: 'recorded', proof: 'FINAL_NO_PAYMENT' };
  }

  if (decision === 'COMPLETE') {
    if (await db.prepare('SELECT 1 FROM quest_card_events WHERE event_id = ?').bind(prepareId).first())
      reject('MARKET_REFUND_REVIEW', '协商退款核对中，禁止改为成交');
    if (payments.length !== 2) reject('PAYMENT_EVIDENCE_REQUIRED', '成交必须提供卖家款和团队费两笔哈希', 400);
    const proof = await engine._requireOnchainTransfers({ senderAddress: wallets.buyer, evidenceId,
      expectedTransfers: expected.map((x) => ({ ...x, txHashes: payments })), minUtime: marketPaymentStart(row) });
    if (proof.matchedTransfers.length !== 2 || !proof.matchedTransfers.every((x) => payments.includes(chainHash(x.txHash))))
      reject('PAYMENT_EVIDENCE_MISMATCH', '核验结果与提交的付款哈希不一致');
    await engine._commitListingTrade(row, proof, nowSec, [
      receiptStmt({ requestHash, decision, agreementRef, payments: proof.matchedTransfers }), auditStmt(resolutionId),
    ], { refundPreparationEventId: prepareId });
    return { listingId: row.listing_id, decision, status: 'FILLED', audit: 'recorded' };
  }

  if (!(Number(row.lock_until) > 0) || nowSec <= Number(row.lock_until) + 60)
    reject('PAYMENT_WINDOW_ACTIVE', '付款窗口及宽限期结束后才能准备协商退款');
  let actual;
  try {
    actual = (await engine._requireOnchainTransfers({ senderAddress: wallets.buyer, evidenceId,
      expectedTransfers: expected, minUtime: marketPaymentStart(row) })).matchedTransfers;
  } catch (error) {
    if (error?.code !== 'PARTIAL_PAYMENT_DETECTED') throw error;
    actual = error.matchedTransfers;
  }
  if (!actual?.length || actual.some((x) => !payments.includes(chainHash(x.txHash))) || actual.length !== payments.length)
    reject('PAYMENT_EVIDENCE_MISMATCH', '必须登记当前核验到的全部实际付款');
  const evidence = await db.prepare('SELECT detail_json FROM quest_card_events WHERE event_id = ?').bind(evidenceId).first();
  if (evidence && Object.keys(JSON.parse(evidence.detail_json)).some(tx => !payments.includes(tx)))
    reject('PAYMENT_EVIDENCE_MISMATCH', '已有转出记录仍待收款确认，暂不可释放');
  // Never forget a previously observed payment just because an indexer temporarily omits it.
  const earlier = await db.prepare(`SELECT detail_json FROM quest_card_events WHERE card_id = ?
    AND event_type = 'PARTIAL_PAYMENT_RECONCILE' AND json_extract(detail_json, '$.listingId') = ?`)
    .bind(row.card_id, row.listing_id).all();
  if ((earlier.results || []).some((event) => (JSON.parse(event.detail_json).matchedTransfers || [])
    .some((x) => !payments.includes(chainHash(x.txHash)))))
    reject('PAYMENT_EVIDENCE_MISMATCH', '先前已确认的付款缺失，暂不可释放');
  const plan = actual.map((x) => ({ paymentTxHash: chainHash(x.txHash), senderAddress: x.destination,
    recipient: wallets.buyer, amountRaw: String(x.amountRaw),
    memo: `refund:${row.listing_id}:${chainHash(x.txHash)}` }));
  const prepared = await db.prepare('SELECT detail_json FROM quest_card_events WHERE event_id = ?').bind(prepareId).first();
  if (prepared && JSON.parse(prepared.detail_json).plan.some((x) => !payments.includes(x.paymentTxHash)))
    reject('PAYMENT_EVIDENCE_MISMATCH', '退款准备记录中的已确认付款缺失，暂不可释放');

  if (decision === 'PREPARE_REFUND') {
    const detail = JSON.stringify({ requestHash, agreementRef, plan });
    try { await db.batch([
      db.prepare(`UPDATE quest_card_listings SET reconcile_status = 'REFUND_REVIEW', updated_at = ?
        WHERE listing_id = ? AND status = 'LOCKED' AND order_memo = ? AND team_fee_wallet_address = ? AND reconcile_status IN ('PARTIAL_PAYMENT','REFUND_REVIEW')
          AND (SELECT detail_json FROM quest_card_events WHERE event_id = ?) IS ?
          AND NOT EXISTS(SELECT 1 FROM quest_card_events WHERE event_id = ? AND detail_json != ?)`)
        .bind(nowSec, row.listing_id, row.order_memo, wallets.team, evidenceId, evidence?.detail_json ?? null, prepareId, prepared?.detail_json || ''),
      db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
        VALUES(?,?,CASE WHEN changes() = 1 THEN 'MARKET_REFUND_PREPARED' ELSE NULL END,'admin',?,?)
        ON CONFLICT(event_id) DO UPDATE SET detail_json = excluded.detail_json, created_at = excluded.created_at`)
        .bind(prepareId, row.card_id, detail, nowSec), auditStmt(prepareId),
    ]); } catch (error) {
      if (/UNIQUE|NOT NULL constraint/i.test(String(error?.message)))
        reject('RESOLUTION_CONFLICT', '退款准备记录已被并发修改，已完整回滚');
      throw error;
    }
    return { listingId: row.listing_id, decision, status: 'REFUND_REVIEW', refundPlan: plan, audit: 'recorded' };
  }

  if (row.reconcile_status !== 'REFUND_REVIEW' || !prepared || JSON.parse(prepared.detail_json).agreementRef !== agreementRef)
    reject('REFUND_PREPARATION_REQUIRED', '先登记协商记录并准备退款，再提交实际退款凭据');
  if (refunds.length !== plan.length) reject('REFUND_EVIDENCE_REQUIRED', '每笔已到账付款均需要对应退款凭据', 400);
  const refundProofs = [];
  for (const payment of plan) {
    const submitted = refunds.find((x) => x.paymentTxHash === payment.paymentTxHash);
    if (!submitted) reject('REFUND_EVIDENCE_REQUIRED', '退款凭据缺少对应原付款', 400);
    const proof = await engine._requireOnchainTransfers({ senderAddress: payment.senderAddress,
      expectedTransfers: [{ destination: payment.recipient, minAmountRaw: payment.amountRaw, exactAmountRaw: payment.amountRaw,
        memo: payment.memo, txHash: submitted.refundTxHash }], minUtime: marketPaymentStart(row) });
    if (proof.matchedTransfers.length !== 1 || chainHash(proof.txHash) !== submitted.refundTxHash
        || addressKey(proof.matchedTransfers[0].destination) !== addressKey(payment.recipient)
        || proof.matchedTransfers[0].amountRaw !== payment.amountRaw) reject('REFUND_EVIDENCE_MISMATCH', '退款核验结果不一致');
    refundProofs.push(...proof.txHashes);
  }
  const statements = [
    ...engine._claimTxHashStmts([...actual.map((x) => x.txHash), ...refundProofs], 'MARKET_REFUND', row.listing_id, nowSec),
    db.prepare(`UPDATE quest_card_listings SET status = 'CANCELLED', reconcile_status = NULL, updated_at = ?
      WHERE listing_id = ? AND status = 'LOCKED' AND reconcile_status = 'REFUND_REVIEW' AND order_memo = ? AND team_fee_wallet_address = ?
        AND (SELECT detail_json FROM quest_card_events WHERE event_id = ?) IS ?
        AND EXISTS(SELECT 1 FROM quest_card_events WHERE event_id = ? AND detail_json = ?)
        AND EXISTS(SELECT 1 FROM quest_cards WHERE card_id = ? AND owner_user_id = ? AND status = 'LISTED')`)
      .bind(nowSec, row.listing_id, row.order_memo, wallets.team, evidenceId, evidence?.detail_json ?? null, prepareId, prepared.detail_json, row.card_id, row.seller_user_id),
    db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
      VALUES(?,?,CASE WHEN changes() = 1 THEN 'MARKET_REFUND_RELEASED' ELSE NULL END,'admin','{}',?)`)
      .bind(`qmr_release_${key}`, row.card_id, nowSec),
    db.prepare("UPDATE quest_cards SET status = 'OWNED', updated_at = ? WHERE card_id = ? AND owner_user_id = ? AND status = 'LISTED'")
      .bind(nowSec, row.card_id, row.seller_user_id),
  ];
  if (row.applied_voucher_id) statements.push(db.prepare("UPDATE quest_card_discount_vouchers SET status = 'AVAILABLE', used_listing_id = NULL, updated_at = ? WHERE voucher_id = ? AND status = 'LOCKED' AND used_listing_id = ?")
    .bind(nowSec, row.applied_voucher_id, row.listing_id));
  statements.push(receiptStmt({ requestHash, decision, agreementRef, payments: actual, refunds }), auditStmt(resolutionId));
  try { await db.batch(statements); }
  catch (error) {
    if (/UNIQUE|NOT NULL constraint/i.test(String(error?.message))) reject('RESOLUTION_CONFLICT', '处置状态并发变更或交易凭据已被使用，已完整回滚');
    throw error;
  }
  return { listingId: row.listing_id, decision, status: 'CANCELLED', audit: 'recorded' };
}
