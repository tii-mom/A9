// A9 — 单案退款执行器（受信任服务端单案调用；非公网接口）。
//
// 设计约束（与 R39 离线策略/验收结论一致）：
//   * 只接受订单 ID + 受信任决策元数据（reason / approvalRef / 可选显式手续费批准），
//     绝不接受收款地址或金额参数；收款人与金额只从已持久化的原始入账/报价/订单推导。
//   * 收款人必须是该订单已确认入账的原付款钱包（inbound sender，且 refund_to 若存在必须一致）。
//   * 与发货/发卡互斥：存在任何非失败 A9 出款、发卡任务/计划、已发卡、已交付或 COMPLETED 时拒绝；
//     准备退款后订单进入 REFUND_PENDING，后续 A9/发卡路径的条件更新也无法通过。
//   * 广播前持久化：单事务写入唯一 refund payout 行 + 订单 REFUND_PENDING + 确定性 queryId/备注；
//     发送权由单条条件 UPDATE 领取（PENDING, attempts=0 -> BROADCASTING, attempts=1），并发只有一个赢家。
//   * 未知回执只核对不重发：broadcaster 抛错/超时/返回非法哈希时保持 BROADCASTING + ambiguous=1；
//     reconcile 只读链，且仅接受精确匹配（对端、金额、queryId/备注、有效 tx hash）的回执才终结。
//   * 列语义：本次执行器将 presale_payouts.tx_hash 保留为“广播发送哈希”，
//     将 presale_orders.payout_tx_hash 写为“精确回执哈希”（REFUNDED 时），从而同时保留两者。
import { normalizeTonAddress, addressKey } from './ton-address.mjs';
import { derivePayoutQueryId, inboundHashKeys } from './presale-hotwallet.mjs';
import { readCheckoutQuote } from './presale-checkout-quote.mjs';

const ALLOWED_DECISION_KEYS = new Set(['reason', 'approvalRef', 'faultParty', 'approvedFeeNano', 'feeRuleRef']);
const ALLOWED_FAULT_PARTIES = new Set(['SYSTEM', 'USER', 'UNKNOWN']);
const REFUNDABLE_ORDER_STATUSES = new Set([
  'PAYMENT_CONFIRMED', 'PAYMENT_EXCEPTION', 'NEEDS_REVIEW', 'EXPIRED', 'CANCELLED', 'REFUND_PENDING',
]);
const DELIVERED_ORDER_STATUSES = new Set(['COMPLETED', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'PAID_A9']);
const RECONCILE_CONFIRMABLE_PAYOUT_STATUSES = ['BROADCASTING', 'SENT', 'RETRY', 'NEEDS_REVIEW'];
const TX_HASH_RE = /^[0-9a-f]{64}$/i;
const ORDER_ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;

const fail = (code, message = code, extra = {}) => ({ ok: false, code, message, ...extra });

function changesOf(result) {
  return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

function isUniqueOrConstraint(error) {
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|SQLITE_CONSTRAINT_PRIMARYKEY|NOT NULL constraint failed/i
    .test(String(error?.message || error));
}

function plainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const out = Object.create(null);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(descriptor, 'value')) return null;
    out[key] = descriptor.value;
  }
  return out;
}

function normalizeDecision(input) {
  const data = plainRecord(input);
  if (!data) return { ok: false, code: 'INVALID_DECISION', message: 'decision must be a plain object' };
  for (const key of Object.keys(data)) {
    if (!ALLOWED_DECISION_KEYS.has(key)) {
      return {
        ok: false,
        code: 'UNTRUSTED_DECISION_FIELD',
        message: `decision field not allowed: ${key}`,
      };
    }
  }
  const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
  if (!reason || reason.length > 300) return { ok: false, code: 'INVALID_REASON', message: 'reason required (<=300 chars)' };
  const approvalRef = typeof data.approvalRef === 'string' ? data.approvalRef.trim() : '';
  if (!approvalRef || approvalRef.length > 200) {
    return { ok: false, code: 'INVALID_APPROVAL_REF', message: 'approvalRef required (<=200 chars)' };
  }
  const faultParty = data.faultParty === undefined ? 'SYSTEM' : String(data.faultParty);
  if (!ALLOWED_FAULT_PARTIES.has(faultParty)) {
    return { ok: false, code: 'INVALID_FAULT_PARTY', message: 'faultParty must be SYSTEM, USER or UNKNOWN' };
  }
  let approvedFeeNano = null;
  if (data.approvedFeeNano !== undefined && data.approvedFeeNano !== null && data.approvedFeeNano !== '') {
    if (typeof data.approvedFeeNano !== 'string' || !/^(0|[1-9][0-9]*)$/.test(data.approvedFeeNano)) {
      return { ok: false, code: 'INVALID_FEE_AMOUNT', message: 'approvedFeeNano must be a non-negative integer string' };
    }
    approvedFeeNano = BigInt(data.approvedFeeNano);
  }
  let feeRuleRef = '';
  if (data.feeRuleRef !== undefined && data.feeRuleRef !== null) {
    if (typeof data.feeRuleRef !== 'string' || data.feeRuleRef.trim().length > 200) {
      return { ok: false, code: 'INVALID_FEE_RULE_REF', message: 'feeRuleRef must be a string (<=200 chars)' };
    }
    feeRuleRef = data.feeRuleRef.trim();
  }
  return { ok: true, decision: { reason, approvalRef, faultParty, approvedFeeNano, feeRuleRef } };
}

function canonicalAddress(input) {
  const normalized = normalizeTonAddress(input);
  return normalized && /^-?\d:[0-9a-f]{64}$/.test(normalized) ? normalized : null;
}

function parseUint(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  return BigInt(value);
}

function resolveClock(clock) {
  const raw = typeof clock === 'function' ? clock() : (clock ?? Math.floor(Date.now() / 1000));
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('clock must return a non-negative epoch second');
  return n;
}

function deliveryGuardSql() {
  return `AND NOT EXISTS (SELECT 1 FROM presale_payouts x WHERE x.order_id = ? AND x.kind = 'A9' AND COALESCE(x.status, '') <> 'FAILED')
    AND NOT EXISTS (SELECT 1 FROM quest_card_chest_jobs j WHERE j.order_id = ?)
    AND NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans dp WHERE dp.order_id = ?)
    AND NOT EXISTS (SELECT 1 FROM quest_cards c WHERE c.source_kind = 'CHEST' AND c.source_ref = ?)
    AND NOT EXISTS (SELECT 1 FROM presale_referral_credits rc WHERE rc.order_id = ?)
    AND NOT EXISTS (SELECT 1 FROM quest_card_promo_jobs pj WHERE pj.channel = 'CHEST_REFERRAL' AND pj.source_ref = ?)`;
}

async function readDeliveryBlockers(db, orderId, order) {
  const blockers = [];
  if (order && DELIVERED_ORDER_STATUSES.has(order.status)) blockers.push(`ORDER_${order.status}`);
  if (order?.payout_tx_hash && order.status === 'COMPLETED') blockers.push('ORDER_DELIVERED');
  const a9 = await db.prepare(
    "SELECT status FROM presale_payouts WHERE order_id = ? AND kind = 'A9' AND COALESCE(status, '') <> 'FAILED' LIMIT 1",
  ).bind(orderId).first();
  if (a9) blockers.push('A9_PAYOUT_EXISTS');
  const job = await db.prepare('SELECT status FROM quest_card_chest_jobs WHERE order_id = ? LIMIT 1').bind(orderId).first();
  if (job) blockers.push('CARD_JOB_EXISTS');
  const plan = await db.prepare('SELECT 1 AS found FROM quest_card_chest_drop_plans WHERE order_id = ? LIMIT 1').bind(orderId).first();
  if (plan) blockers.push('CARD_PLAN_EXISTS');
  const card = await db.prepare(
    "SELECT 1 AS found FROM quest_cards WHERE source_kind = 'CHEST' AND source_ref = ? LIMIT 1",
  ).bind(orderId).first();
  if (card) blockers.push('CARD_ISSUED');
  const credit = await db.prepare('SELECT 1 AS found FROM presale_referral_credits WHERE order_id = ? LIMIT 1').bind(orderId).first();
  if (credit) blockers.push('REFERRAL_COMMITMENT_EXISTS');
  const promoJob = await db.prepare(
    "SELECT 1 AS found FROM quest_card_promo_jobs WHERE channel = 'CHEST_REFERRAL' AND source_ref = ? LIMIT 1",
  ).bind(orderId).first();
  if (promoJob) blockers.push('PROMO_JOB_EXISTS');
  return blockers;
}

function deliveryBlockCode(blockers) {
  if (!blockers.length) return null;
  if (blockers.includes('CARD_ISSUED')) return 'CARD_ISSUED';
  if (blockers.includes('CARD_JOB_EXISTS')) return 'CARD_JOB_EXISTS';
  if (blockers.includes('CARD_PLAN_EXISTS')) return 'CARD_PLAN_EXISTS';
  if (blockers.includes('REFERRAL_COMMITMENT_EXISTS')) return 'REFERRAL_COMMITMENT_EXISTS';
  if (blockers.includes('PROMO_JOB_EXISTS')) return 'PROMO_JOB_EXISTS';
  if (blockers.includes('A9_PAYOUT_EXISTS')) return 'A9_PAYOUT_EXISTS';
  return 'DELIVERY_EXISTS';
}

function normalizeInboundRow(row) {
  if (!row) return null;
  return {
    txHash: row.tx_hash ?? row.txHash ?? null,
    orderId: row.order_id ?? row.orderId ?? null,
    sender: row.sender ?? null,
    valueNano: String(row.value_nano ?? row.valueNano ?? '0'),
    memo: row.memo ?? '',
    decision: row.decision ?? null,
    reason: row.reason ?? null,
    anomalyStatus: row.anomaly_status ?? row.anomalyStatus ?? null,
    refundTo: row.refund_to ?? row.refundTo ?? null,
    createdAt: Number(row.created_at ?? row.createdAt ?? 0),
  };
}

async function getLinkedInbound(repo, db, hash) {
  if (!hash) return { error: 'MISSING_ORIGINAL_PAYMENT' };
  if (repo && typeof repo.getInbound === 'function') {
    try {
      return { inbound: normalizeInboundRow(await repo.getInbound(hash)) };
    } catch (e) {
      if (e?.code === 'INBOUND_HASH_CONFLICT') return { error: 'CONTRADICTORY_INBOUND' };
      throw e;
    }
  }
  const keys = new Set([hash, ...inboundHashKeys(hash).exact, ...inboundHashKeys(hash).hex]);
  for (const key of keys) {
    const row = await db.prepare('SELECT * FROM presale_inbound_txs WHERE tx_hash = ? LIMIT 1').bind(key).first();
    if (row) return { inbound: normalizeInboundRow(row) };
  }
  return { inbound: null };
}

/**
 * 读取并与订单严格绑定的原始入账：
 * - 订单必须已绑定 inbound_tx_hash；
 * - 该订单不能存在多条互相矛盾的入账记录；
 * - 入账的 order_id 必须就是本订单。
 */
async function loadOriginalInbound(db, repo, order) {
  const orderId = order?.orderId ?? order?.order_id ?? null;
  const linkedHash = order?.inboundTxHash ?? order?.inbound_tx_hash ?? null;
  if (!linkedHash) return { error: 'MISSING_ORIGINAL_PAYMENT' };
  const linkedRes = await getLinkedInbound(repo, db, linkedHash);
  if (linkedRes.error) return { error: linkedRes.error };
  const linked = linkedRes.inbound;
  if (!linked) return { error: 'MISSING_ORIGINAL_PAYMENT' };
  const rows = await db.prepare('SELECT * FROM presale_inbound_txs WHERE order_id = ? ORDER BY created_at, tx_hash').bind(orderId).all();
  const list = (rows?.results || []).map(normalizeInboundRow);
  if (list.length > 1) return { error: 'CONTRADICTORY_INBOUND' };
  if (list.length === 1 && list[0].txHash !== linked.txHash) return { error: 'CONTRADICTORY_INBOUND' };
  if (linked.orderId !== orderId) return { error: 'INBOUND_ORDER_MISMATCH' };
  return { inbound: linked, rows: list };
}

async function listRefundPayouts(db, orderId) {
  const res = await db.prepare(
    "SELECT * FROM presale_payouts WHERE order_id = ? AND kind = 'REFUND' ORDER BY created_at, payout_id",
  ).bind(orderId).all();
  return res?.results || [];
}

function payoutDto(row) {
  if (!row) return null;
  return {
    payoutId: row.payout_id,
    orderId: row.order_id || null,
    inboundTxHash: row.inbound_tx_hash || null,
    kind: row.kind,
    recipient: row.recipient,
    amount: String(row.amount),
    queryId: String(row.query_id),
    status: row.status,
    attempts: Number(row.attempts || 0),
    ambiguous: Number(row.ambiguous || 0) === 1,
    txHash: row.tx_hash || null,
    lastError: row.last_error || null,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function orderDto(row) {
  if (!row) return null;
  return {
    orderId: row.order_id,
    walletAddress: row.wallet_address,
    walletKey: row.wallet_key || addressKey(row.wallet_address),
    skuId: row.sku_id || null,
    openMode: row.open_mode || 'INSTANT',
    tonNano: String(row.ton_nano ?? '0'),
    a9AmountRaw: String(row.a9_amount_raw ?? '0'),
    memo: row.memo,
    status: row.status,
    inboundTxHash: row.inbound_tx_hash || null,
    payoutTxHash: row.payout_tx_hash || null,
    refundTonNano: String(row.refund_ton_nano ?? '0'),
    refundReason: row.refund_reason || null,
    lastError: row.last_error || null,
    checkoutQuoteJson: row.checkout_quote_json ?? null,
    expiresAt: Number(row.expires_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

async function readOrderRaw(db, orderId) {
  return db.prepare('SELECT * FROM presale_orders WHERE order_id = ?').bind(orderId).first();
}

function sameHash(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a === b) return true;
  const ka = new Set([a, ...inboundHashKeys(a).exact, ...inboundHashKeys(a).hex]);
  return ka.has(b);
}

function validateReceipt(result, payout, { hotWalletAddress = null } = {}) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, code: 'RECEIPT_UNKNOWN' };
  }
  if (result.rpcError || result.error || result.scanIncomplete || result.verified === false
      || result.bounced === true || result.aborted === true || result.emulated === true) {
    return { ok: false, code: 'RECEIPT_UNKNOWN' };
  }
  if (result.state !== 'CONFIRMED') {
    return { ok: false, code: 'RECEIPT_NOT_CONFIRMED', state: String(result.state || 'UNKNOWN') };
  }
  // A confirmed receipt is only evidence of delivery when the scan that produced it
  // is explicitly complete. Missing/false/non-boolean scanComplete stays pending.
  if (result.scanComplete !== true) {
    return { ok: false, code: 'RECEIPT_SCAN_INCOMPLETE' };
  }
  if (typeof result.txHash !== 'string' || !TX_HASH_RE.test(result.txHash) || /^0+$/.test(result.txHash)) {
    return { ok: false, code: 'RECEIPT_TX_HASH_INVALID' };
  }
  if (result.payoutId !== undefined && result.payoutId !== null && String(result.payoutId) !== payout.payoutId) {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  if (result.orderId !== undefined && result.orderId !== null && String(result.orderId) !== payout.orderId) {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  if (result.inboundTxHash !== undefined && result.inboundTxHash !== null
      && !sameHash(String(result.inboundTxHash), String(payout.inboundTxHash))) {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  if (result.kind !== undefined && result.kind !== null && String(result.kind).toUpperCase() !== 'REFUND') {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  const recipient = result.recipient ?? result.destination ?? result.to;
  if (recipient === undefined || recipient === null || recipient === '') {
    return { ok: false, code: 'RECEIPT_INCOMPLETE' };
  }
  const recipientKey = canonicalAddress(recipient);
  if (!recipientKey || recipientKey !== canonicalAddress(payout.recipient)) {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  const amountRaw = result.amount ?? result.valueNano ?? result.value;
  if (amountRaw === undefined || amountRaw === null || amountRaw === '') {
    return { ok: false, code: 'RECEIPT_INCOMPLETE' };
  }
  const amountParsed = parseUint(amountRaw);
  if (amountParsed === null || amountParsed.toString() !== String(payout.amount)) {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  const queryIdRaw = result.queryId ?? result.matchedQueryId;
  if (queryIdRaw === undefined || queryIdRaw === null || queryIdRaw === '') {
    return { ok: false, code: 'RECEIPT_INCOMPLETE' };
  }
  if (typeof queryIdRaw !== 'string' && typeof queryIdRaw !== 'bigint') {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  if (String(queryIdRaw) !== String(payout.queryId)) {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  const memoRaw = result.memo ?? result.comment;
  if (memoRaw === undefined || memoRaw === null || memoRaw === '') {
    return { ok: false, code: 'RECEIPT_INCOMPLETE' };
  }
  if (typeof memoRaw !== 'string' || memoRaw !== `refund:${payout.queryId}`) {
    return { ok: false, code: 'RECEIPT_MISMATCH' };
  }
  // Explicit sending-party evidence: the refund must have left the configured hot wallet.
  const senderRaw = result.sender ?? result.from ?? result.source;
  if (senderRaw === undefined || senderRaw === null || senderRaw === '') {
    return { ok: false, code: 'RECEIPT_SENDER_REQUIRED' };
  }
  const senderKey = canonicalAddress(senderRaw);
  if (!senderKey) return { ok: false, code: 'RECEIPT_SENDER_MISMATCH' };
  const hotKey = canonicalAddress(hotWalletAddress);
  if (!hotKey) return { ok: false, code: 'RECEIPT_SENDER_UNVERIFIABLE' };
  if (senderKey !== hotKey) return { ok: false, code: 'RECEIPT_SENDER_MISMATCH' };
  if (result.senderTxHash !== undefined && result.senderTxHash !== null && result.senderTxHash !== '') {
    if (typeof result.senderTxHash !== 'string' || !TX_HASH_RE.test(result.senderTxHash)
        || /^0+$/.test(result.senderTxHash)) {
      return { ok: false, code: 'RECEIPT_SENDER_MISMATCH' };
    }
    if (payout.txHash && result.senderTxHash.toLowerCase() !== String(payout.txHash).toLowerCase()) {
      return { ok: false, code: 'RECEIPT_SENDER_MISMATCH' };
    }
  }
  return { ok: true, receiptTxHash: result.txHash.toLowerCase(), matchedQueryId: payout.queryId };
}

function refundStatusOf(order, payouts) {
  if (!payouts.length) {
    if (order && ['REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE'].includes(order.status)) return 'REFUNDED';
    return 'NONE';
  }
  const p = payouts[0];
  if (p.status === 'CONFIRMED' && order && order.status === 'REFUNDED') return 'REFUNDED';
  if (p.status === 'CONFIRMED' && order && order.status !== 'REFUNDED') return 'INCONSISTENT';
  if (p.status === 'PENDING') return 'PREPARED';
  if (p.status === 'BROADCASTING') return 'BROADCAST_UNKNOWN';
  if (p.status === 'SENT') return 'SENT';
  if (p.status === 'RETRY' || p.status === 'NEEDS_REVIEW') return p.status;
  return String(p.status || 'UNKNOWN');
}

export function createSingleCaseRefundExecutor({
  repo = null,
  engine = null,
  db: providedDb = null,
  broadcaster = null,
  verifier = null,
  clock = () => Math.floor(Date.now() / 1000),
  hotWalletAddress = null,
} = {}) {
  const db = providedDb || repo?.db || engine?.repo?.db || engine?.db || null;
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
    throw new Error('createSingleCaseRefundExecutor requires a D1/SQLite db binding (repo.db, engine.repo.db or db)');
  }
  const boundRepo = repo || engine?.repo || null;

  function validateOrderId(orderId) {
    return typeof orderId === 'string' && ORDER_ID_RE.test(orderId);
  }

  /** Idempotent view of an already-prepared refund row, or conflict rejection. */
  function existingRefundResult(order, payoutRow, expected, decision) {
    const payout = payoutDto(payoutRow);
    if (payout.inboundTxHash !== expected.inboundTxHash
        || canonicalAddress(payout.recipient) !== expected.recipient
        || payout.amount !== expected.amount
        || payout.queryId !== expected.queryId
        || payout.payoutId !== expected.payoutId) {
      return fail('REFUND_CONFLICT', 'existing refund payout contradicts this single-case binding');
    }
    if (order.refund_reason && order.refund_reason !== decision.reason) {
      return fail('DECISION_CONFLICT', 'existing refund reason differs from this decision');
    }
    return {
      ok: true,
      duplicate: true,
      alreadyPrepared: true,
      orderId: order.order_id,
      payoutId: payout.payoutId,
      inboundTxHash: payout.inboundTxHash,
      recipient: payout.recipient,
      amount: payout.amount,
      queryId: payout.queryId,
      memo: `refund:${payout.queryId}`,
      status: order.status,
      payoutStatus: payout.status,
    };
  }

  /**
   * 准备单案退款：只持久化意图，不广播。
   * 输入仅为明确 orderId 与受信任 decision（reason/approvalRef，可选 USER 显式批准的 quote 手续费规则）。
   */
  async function prepare(orderId, decisionInput) {
    if (!validateOrderId(orderId)) return fail('INVALID_ORDER_ID');
    const parsedDecision = normalizeDecision(decisionInput);
    if (!parsedDecision.ok) return fail(parsedDecision.code, parsedDecision.message);
    const decision = parsedDecision.decision;
    const now = resolveClock(clock);

    const orderRow = await readOrderRaw(db, orderId);
    if (!orderRow) return fail('ORDER_NOT_FOUND');
    const order = orderDto(orderRow);

    if (DELIVERED_ORDER_STATUSES.has(order.status)) {
      return fail('DELIVERY_EXISTS', `order status ${order.status} already delivered/paid out`);
    }
    if (!REFUNDABLE_ORDER_STATUSES.has(order.status)) {
      return fail('ORDER_NOT_REFUNDABLE', `order status ${order.status} cannot enter refund flow`);
    }
    if (order.status === 'REFUND_SENT' || order.status === 'REFUNDED') {
      return fail('ALREADY_REFUNDED', 'order already left pending refund');
    }
    if (!order.inboundTxHash) return fail('MISSING_ORIGINAL_PAYMENT', 'order has no confirmed inbound payment');

    const inboundRes = await loadOriginalInbound(db, boundRepo, order);
    if (inboundRes.error) return fail(inboundRes.error);
    const inbound = inboundRes.inbound;

    if (!inbound.txHash || !sameHash(order.inboundTxHash, inbound.txHash)) {
      return fail('MISSING_ORIGINAL_PAYMENT', 'order inbound hash mismatch');
    }
    if (!['CONFIRM', 'REFUND', 'ANOMALY'].includes(inbound.decision)) {
      return fail('NO_CONFIRMED_PAYMENT', `inbound decision ${inbound.decision} is not a received payment`);
    }

    const originalWallet = canonicalAddress(order.walletKey) || canonicalAddress(order.walletAddress);
    if (!originalWallet) return fail('INVALID_ORDER_PAYER', 'order wallet is not a valid TON address');
    if (!inbound.sender) return fail('MISSING_ORIGINAL_PAYER', 'inbound sender is missing');
    const payer = canonicalAddress(inbound.sender);
    if (!payer) return fail('MISSING_ORIGINAL_PAYER', 'inbound sender is not a usable TON address');
    if (payer !== originalWallet) {
      return fail('ORIGINAL_PAYER_MISMATCH', 'inbound payer is not the order wallet');
    }
    if (inbound.refundTo !== null && inbound.refundTo !== undefined && String(inbound.refundTo).trim() !== '') {
      const boundRefundTo = canonicalAddress(inbound.refundTo);
      if (!boundRefundTo || boundRefundTo !== payer) {
        return fail('REFUND_TO_CONFLICT', 'stored refund_to does not match the original payer');
      }
    }
    const recipient = payer;

    const received = parseUint(inbound.valueNano);
    if (received === null || received <= 0n) return fail('INVALID_RECEIVED_AMOUNT', 'received amount must be a positive integer');
    const quote = readCheckoutQuote(order);
    if (quote && inbound.decision === 'CONFIRM' && order.status === 'PAYMENT_CONFIRMED') {
      if (received !== BigInt(quote.payTonNano)) {
        return fail('PAYMENT_AMOUNT_MISMATCH', 'confirmed inbound differs from stored quote payTonNano');
      }
    }

    let feeNano = 0n;
    if (decision.faultParty === 'SYSTEM') {
      if ((decision.approvedFeeNano !== null && decision.approvedFeeNano !== 0n) || decision.feeRuleRef) {
        return fail('SYSTEM_REFUND_MUST_BE_FULL', 'system-caused refund must be full and fee-free');
      }
    } else if (decision.approvedFeeNano !== null && decision.approvedFeeNano > 0n) {
      if (decision.faultParty !== 'USER') {
        return fail('FEE_NOT_APPLICABLE', 'only USER fault may apply an approved fee rule');
      }
      if (!decision.feeRuleRef) return fail('FEE_RULE_NOT_APPROVED', 'explicit feeRuleRef required');
      if (!quote || quote.userFaultFeeNano === null) {
        return fail('FEE_RULE_NOT_APPROVED', 'order quote has no explicit user fault fee rule');
      }
      if (BigInt(quote.userFaultFeeNano) !== decision.approvedFeeNano) {
        return fail('FEE_RULE_MISMATCH', 'approved fee differs from the stored quote fee rule');
      }
      feeNano = decision.approvedFeeNano;
    } else if (decision.feeRuleRef) {
      return fail('FEE_RULE_MISMATCH', 'feeRuleRef provided without an approved fee amount');
    }

    if (feeNano >= received) return fail('ZERO_REFUND_AMOUNT', 'refund amount would be zero');
    const amount = received - feeNano;
    if (amount <= 0n) return fail('ZERO_REFUND_AMOUNT', 'refund amount must be positive');
    if (amount > received) return fail('AMOUNT_EXCEEDS_RECEIVED', 'refund exceeds received amount');
    const persistedRefund = parseUint(order.refundTonNano);
    if (persistedRefund === null) return fail('AMOUNT_MISMATCH_PERSISTED', 'stored refund_ton_nano is invalid');
    if (persistedRefund > received) return fail('AMOUNT_EXCEEDS_RECEIVED', 'stored refund exceeds received amount');
    if (persistedRefund !== 0n && persistedRefund !== amount) {
      return fail('AMOUNT_MISMATCH_PERSISTED', 'refund amount differs from persisted refund_ton_nano');
    }

    const blockers = await readDeliveryBlockers(db, orderId, order);
    if (blockers.length) return fail(deliveryBlockCode(blockers), `delivery/card state blocks refund: ${blockers.join(',')}`, { blockers });

    const oldRefunds = await listRefundPayouts(db, orderId);
    if (oldRefunds.length > 1) return fail('MULTIPLE_REFUND_PAYOUTS', 'multiple refund payouts exist for order');
    if (oldRefunds.length === 1) {
      const expectedQueryId = await derivePayoutQueryId({
        kind: 'REFUND', orderId, inboundTxHash: inbound.txHash, attempt: 1,
      });
      return existingRefundResult(order, oldRefunds[0], {
        payoutId: `refund:${inbound.txHash}`,
        inboundTxHash: inbound.txHash,
        recipient,
        amount: amount.toString(),
        queryId: expectedQueryId,
      }, decision);
    }

    const payoutId = `refund:${inbound.txHash}`;
    const queryId = await derivePayoutQueryId({
      kind: 'REFUND', orderId, inboundTxHash: inbound.txHash, attempt: 1,
    });
    const amountStr = amount.toString();
    const guard = deliveryGuardSql();
    const guardArgs = [orderId, orderId, orderId, orderId, orderId, orderId];

    const orderUpdate = db.prepare(
      `UPDATE presale_orders SET status = 'REFUND_PENDING', refund_ton_nano = ?, refund_reason = ?, last_error = NULL, updated_at = ?
       WHERE order_id = ? AND inbound_tx_hash = ? AND payout_tx_hash IS NULL
         AND status IN ('PAYMENT_CONFIRMED', 'PAYMENT_EXCEPTION', 'NEEDS_REVIEW', 'EXPIRED', 'CANCELLED', 'REFUND_PENDING')
         AND (refund_ton_nano = '0' OR refund_ton_nano = ?)
         AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id = ? AND p.kind = 'REFUND')
         ${guard}`,
    ).bind(amountStr, decision.reason, now, orderId, inbound.txHash, amountStr, orderId, ...guardArgs);

    const payoutInsert = db.prepare(
      `INSERT INTO presale_payouts
         (payout_id, order_id, inbound_tx_hash, kind, recipient, amount, query_id, status, attempts, ambiguous, tx_hash, last_error, created_at, updated_at)
       SELECT ?, ?, ?, 'REFUND', ?, ?, ?, 'PENDING', 0, 0, NULL, NULL, ?, ?
       WHERE EXISTS (
               SELECT 1 FROM presale_orders o
               WHERE o.order_id = ? AND o.status = 'REFUND_PENDING' AND o.inbound_tx_hash = ?
                 AND o.refund_ton_nano = ? AND o.refund_reason = ? AND o.payout_tx_hash IS NULL
             )
         AND NOT EXISTS (
               SELECT 1 FROM presale_payouts p
               WHERE p.payout_id = ? OR (p.kind = 'REFUND' AND (p.inbound_tx_hash = ? OR p.order_id = ?))
             )
         ${guard}`,
    ).bind(
      payoutId, orderId, inbound.txHash, recipient, amountStr, queryId, now, now,
      orderId, inbound.txHash, amountStr, decision.reason,
      payoutId, inbound.txHash, orderId,
      ...guardArgs,
    );

    let out;
    try {
      out = await db.batch([orderUpdate, payoutInsert]);
    } catch (e) {
      if (!isUniqueOrConstraint(e)) throw e;
      out = null;
    }

    const orderChanged = out ? changesOf(out[0]) === 1 : false;
    const payoutChanged = out ? changesOf(out[1]) === 1 : false;
    if (!orderChanged || !payoutChanged) {
      const afterRow = await readOrderRaw(db, orderId);
      const after = orderDto(afterRow);
      if (!after) return fail('ORDER_NOT_FOUND');
      const currentRefunds = await listRefundPayouts(db, orderId);
      if (currentRefunds.length === 1) {
        return existingRefundResult(after, currentRefunds[0], {
          payoutId, inboundTxHash: inbound.txHash, recipient, amount: amountStr, queryId,
        }, decision);
      }
      if (currentRefunds.length > 1) return fail('MULTIPLE_REFUND_PAYOUTS');
      const afterBlockers = await readDeliveryBlockers(db, orderId, after);
      if (afterBlockers.length) return fail(deliveryBlockCode(afterBlockers), undefined, { blockers: afterBlockers });
      return fail('PREPARE_CONFLICT', `order state changed during prepare (status=${after.status})`);
    }

    return {
      ok: true,
      duplicate: false,
      orderId,
      payoutId,
      inboundTxHash: inbound.txHash,
      recipient,
      amount: amountStr,
      feeNano: feeNano.toString(),
      queryId,
      memo: `refund:${queryId}`,
      status: 'REFUND_PENDING',
      payoutStatus: 'PENDING',
      reason: decision.reason,
      approvalRef: decision.approvalRef,
    };
  }

  /**
   * 领取并执行唯一一次广播。重复调用/并发调用/重启后调用都不会再次广播。
   */
  async function send(orderId) {
    if (!validateOrderId(orderId)) return fail('INVALID_ORDER_ID');
    const now = resolveClock(clock);
    const orderRow = await readOrderRaw(db, orderId);
    if (!orderRow) return fail('ORDER_NOT_FOUND');
    const order = orderDto(orderRow);
    const refunds = await listRefundPayouts(db, orderId);
    if (refunds.length === 0) return fail('REFUND_NOT_PREPARED');
    if (refunds.length > 1) return fail('MULTIPLE_REFUND_PAYOUTS');
    const payoutRow = refunds[0];
    const payout = payoutDto(payoutRow);

    if (payout.status === 'CONFIRMED' || order.status === 'REFUNDED') {
      return {
        ok: true, sent: false, broadcast: false, alreadyRefunded: true,
        orderId, payoutId: payout.payoutId, status: 'REFUNDED', payoutStatus: payout.status,
      };
    }
    if (payout.status !== 'PENDING' || payout.attempts > 0 || payout.txHash) {
      return {
        ok: true, sent: false, broadcast: false, alreadyAttempted: true, needsReconcile: true,
        code: payout.status === 'BROADCASTING' ? 'SEND_IN_PROGRESS_OR_UNKNOWN' : 'SEND_ALREADY_ATTEMPTED',
        orderId, payoutId: payout.payoutId, orderStatus: order.status, payoutStatus: payout.status,
      };
    }
    if (order.status !== 'REFUND_PENDING') {
      return fail('REFUND_BINDING_CHANGED', `order status ${order.status} is not REFUND_PENDING`, { orderStatus: order.status });
    }

    const inboundRes = await loadOriginalInbound(db, boundRepo, order);
    if (inboundRes.error) return fail(inboundRes.error);
    const inbound = inboundRes.inbound;
    const blockers = await readDeliveryBlockers(db, orderId, order);
    if (blockers.length) return fail(deliveryBlockCode(blockers), undefined, { blockers });
    if (!inbound.sender || canonicalAddress(inbound.sender) !== canonicalAddress(payout.recipient)
        || canonicalAddress(payout.recipient) !== canonicalAddress(order.walletKey)) {
      return fail('REFUND_BINDING_CHANGED', 'refund recipient no longer matches original payer');
    }
    if (inbound.refundTo && canonicalAddress(inbound.refundTo) !== canonicalAddress(inbound.sender)) {
      return fail('REFUND_TO_CONFLICT');
    }
    const received = parseUint(inbound.valueNano);
    const amount = parseUint(payout.amount);
    if (received === null || amount === null || amount <= 0n || amount > received) {
      return fail('AMOUNT_MISMATCH_PERSISTED', 'refund payout amount invalid against inbound');
    }
    if (order.refundTonNano !== payout.amount || !sameHash(order.inboundTxHash, payout.inboundTxHash)) {
      return fail('REFUND_BINDING_CHANGED', 'order persisted refund binding mismatch');
    }
    if (!sameHash(inbound.txHash, payout.inboundTxHash) || inbound.orderId !== orderId) {
      return fail('REFUND_BINDING_CHANGED', 'inbound no longer matches refund payout');
    }

    if (typeof broadcaster !== 'function') {
      return { ...fail('BROADCASTER_UNAVAILABLE', 'no broadcaster configured', { needsReconcile: false }), payoutId: payout.payoutId };
    }

    const guard = deliveryGuardSql();
    const guardArgs = [orderId, orderId, orderId, orderId, orderId, orderId];
    const claim = db.prepare(
      `UPDATE presale_payouts
          SET status = 'BROADCASTING', attempts = 1, ambiguous = 1, last_error = 'BROADCAST_IN_FLIGHT', updated_at = ?
        WHERE payout_id = ? AND kind = 'REFUND' AND status = 'PENDING' AND attempts = 0 AND tx_hash IS NULL
          AND order_id IS ? AND inbound_tx_hash = ? AND recipient = ? AND amount = ? AND query_id = ?
          AND EXISTS (
            SELECT 1 FROM presale_orders o
            WHERE o.order_id = presale_payouts.order_id AND o.status = 'REFUND_PENDING'
              AND o.inbound_tx_hash = presale_payouts.inbound_tx_hash
              AND o.refund_ton_nano = presale_payouts.amount AND o.payout_tx_hash IS NULL
          )
          AND EXISTS (
            SELECT 1 FROM presale_inbound_txs i
            WHERE i.tx_hash = ? AND i.order_id = ? AND i.sender IS ? AND i.value_nano = ? AND i.decision = ?
              AND COALESCE(i.refund_to, '') = ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM presale_payouts other
            WHERE other.order_id = presale_payouts.order_id AND other.kind = 'REFUND'
              AND other.payout_id <> presale_payouts.payout_id
          )
          ${guard}`,
    ).bind(
      now, payout.payoutId, orderId, payout.inboundTxHash, payout.recipient, payout.amount, payout.queryId,
      inbound.txHash, orderId, inbound.sender, inbound.valueNano, inbound.decision, inbound.refundTo || '',
      ...guardArgs,
    );

    let claimed = false;
    try {
      const claimRes = await claim.run();
      claimed = changesOf(claimRes) === 1;
    } catch (e) {
      if (!isUniqueOrConstraint(e)) throw e;
      claimed = false;
    }
    if (!claimed) {
      const after = payoutDto((await listRefundPayouts(db, orderId))[0] || null);
      const afterOrder = orderDto(await readOrderRaw(db, orderId));
      if (after?.status === 'CONFIRMED' || afterOrder?.status === 'REFUNDED') {
        return { ok: true, sent: false, broadcast: false, alreadyRefunded: true, orderId, payoutId: payout.payoutId, status: 'REFUNDED' };
      }
      if (after && (after.status !== 'PENDING' || after.attempts > 0)) {
        return {
          ok: true, sent: false, broadcast: false, alreadyAttempted: true, needsReconcile: true,
          code: 'SEND_ALREADY_CLAMED', orderId, payoutId: payout.payoutId,
          orderStatus: afterOrder?.status || null, payoutStatus: after.status,
        };
      }
      const afterBlockers = await readDeliveryBlockers(db, orderId, afterOrder);
      if (afterBlockers.length) return fail(deliveryBlockCode(afterBlockers), undefined, { blockers: afterBlockers });
      return fail('SEND_CLAIM_REJECTED', 'conditional claim did not match persisted state');
    }

    const instruction = {
      payoutId: payout.payoutId,
      orderId,
      kind: 'REFUND',
      queryId: payout.queryId,
      recipient: payout.recipient,
      tonNano: payout.amount,
      memo: `refund:${payout.queryId}`,
    };

    let broadcastResult = null;
    let broadcastError = null;
    try {
      broadcastResult = await broadcaster(instruction);
    } catch (e) {
      broadcastError = e;
    }
    if (broadcastError?.code === 'ACTON_NOT_STARTED' && broadcastError.notSent === true
        && !broadcastError.txHash && !broadcastError.signal && !broadcastError.killed) {
      // A failed OS spawn did not consume the single approval. Never reset a send
      // whose claim, identity or receipt has changed while the signer was starting.
      const restored = await db.prepare(
        `UPDATE presale_payouts SET status='PENDING', attempts=0, ambiguous=0,
           last_error='ACTON_NOT_STARTED', updated_at=?
         WHERE payout_id=? AND kind='REFUND' AND order_id=? AND inbound_tx_hash=?
           AND query_id=? AND recipient=? AND amount=? AND updated_at=?
           AND status='BROADCASTING' AND attempts=1 AND ambiguous=1 AND tx_hash IS NULL
           AND last_error='BROADCAST_IN_FLIGHT'
           AND EXISTS (SELECT 1 FROM presale_orders WHERE order_id=? AND status='REFUND_PENDING'
                       AND inbound_tx_hash=? AND payout_tx_hash IS NULL)`,
      ).bind(resolveClock(clock), payout.payoutId, orderId, payout.inboundTxHash, payout.queryId,
        payout.recipient, payout.amount, now, orderId, payout.inboundTxHash).run();
      return fail(changesOf(restored) === 1 ? 'ACTON_NOT_STARTED' : 'REFUND_CLAIM_CHANGED');
    }
    const resultObj = broadcastResult !== null && typeof broadcastResult === 'object' && !Array.isArray(broadcastResult)
      ? broadcastResult : null;
    const broadcastState = resultObj?.state === undefined || resultObj?.state === null
      ? null : String(resultObj.state).toUpperCase();
    const broadcastStateOk = broadcastState === null
      || ['SENT', 'ACCEPTED', 'SUBMITTED', 'BROADCASTED', 'BROADCAST_ACCEPTED'].includes(broadcastState);
    const broadcastFieldMismatch = Boolean(resultObj) && (
      (resultObj.recipient !== undefined && resultObj.recipient !== null
        && canonicalAddress(resultObj.recipient) !== canonicalAddress(payout.recipient))
      || (resultObj.amount !== undefined && resultObj.amount !== null
        && (parseUint(resultObj.amount) === null || parseUint(resultObj.amount).toString() !== String(payout.amount)))
      || (resultObj.queryId !== undefined && resultObj.queryId !== null
        && String(resultObj.queryId) !== String(payout.queryId))
      || (resultObj.memo !== undefined && resultObj.memo !== null
        && String(resultObj.memo) !== instruction.memo)
    );
    const broadcastRejected = Boolean(resultObj) && (
      resultObj.error || resultObj.rpcError || resultObj.ok === false || resultObj.ambiguous === true
      || resultObj.scanIncomplete === true || resultObj.verified === false || !broadcastStateOk
      || broadcastFieldMismatch
    );
    const returnedHash = resultObj && typeof resultObj.txHash === 'string'
      && TX_HASH_RE.test(resultObj.txHash) && !/^0+$/.test(resultObj.txHash)
      ? resultObj.txHash.toLowerCase() : null;
    const broadcastAccepted = !broadcastError && !broadcastRejected && Boolean(returnedHash);

    if (broadcastAccepted) {
      const sentNow = resolveClock(clock);
      const out = await db.batch([
        db.prepare(
          `UPDATE presale_payouts
              SET status = CASE WHEN status = 'CONFIRMED' THEN 'CONFIRMED' ELSE 'SENT' END,
                  tx_hash = ?, ambiguous = 0, last_error = NULL, updated_at = ?
            WHERE payout_id = ? AND attempts = 1 AND status IN ('BROADCASTING', 'CONFIRMED')
              AND tx_hash IS NULL`,
        ).bind(returnedHash, sentNow, payout.payoutId),
        db.prepare(
          `UPDATE presale_orders SET status = 'REFUND_SENT', last_error = NULL, updated_at = ?
           WHERE order_id = ? AND status = 'REFUND_PENDING' AND inbound_tx_hash = ? AND refund_ton_nano = ?`,
        ).bind(sentNow, orderId, payout.inboundTxHash, payout.amount),
      ]);
      const recorded = changesOf(out[0]) === 1 && changesOf(out[1]) === 1;
      return {
        ok: true,
        sent: true,
        broadcast: true,
        recorded,
        code: 'BROADCAST_ACCEPTED',
        orderId,
        payoutId: payout.payoutId,
        recipient: payout.recipient,
        amount: payout.amount,
        queryId: payout.queryId,
        memo: instruction.memo,
        txHash: returnedHash,
        orderStatus: 'REFUND_SENT',
        payoutStatus: 'SENT',
      };
    }

    const errorText = 'BROADCAST_UNKNOWN';
    const unknownNow = resolveClock(clock);
    await db.batch([
      db.prepare(
        `UPDATE presale_payouts SET last_error = ?, updated_at = ?
         WHERE payout_id = ? AND status = 'BROADCASTING' AND attempts = 1`,
      ).bind(errorText, unknownNow, payout.payoutId),
      db.prepare(
        `UPDATE presale_orders SET last_error = ?, updated_at = ?
         WHERE order_id = ? AND status = 'REFUND_PENDING'`,
      ).bind(errorText, unknownNow, orderId),
    ]);
    return {
      ok: true,
      sent: false,
      broadcast: false,
      attempted: true,
      needsReconcile: true,
      code: 'BROADCAST_UNKNOWN',
      message: errorText,
      orderId,
      payoutId: payout.payoutId,
      recipient: payout.recipient,
      amount: payout.amount,
      queryId: payout.queryId,
      memo: instruction.memo,
      orderStatus: 'REFUND_PENDING',
      payoutStatus: 'BROADCASTING',
    };
  }

  /**
   * 只读链核对。仅在精确匹配回执时原子推进为 REFUNDED/CONFIRMED；
   * 未知或不匹配保持未决并记录原因，绝不广播。
   */
  async function reconcile(orderId) {
    if (!validateOrderId(orderId)) return fail('INVALID_ORDER_ID');
    const now = resolveClock(clock);
    const orderRow = await readOrderRaw(db, orderId);
    if (!orderRow) return fail('ORDER_NOT_FOUND');
    const order = orderDto(orderRow);
    const refunds = await listRefundPayouts(db, orderId);
    if (refunds.length === 0) return fail('REFUND_NOT_PREPARED');
    if (refunds.length > 1) return fail('MULTIPLE_REFUND_PAYOUTS');
    const payout = payoutDto(refunds[0]);

    if (payout.status === 'CONFIRMED' && order.status === 'REFUNDED') {
      return {
        ok: true, resolved: false, changed: false, alreadyRefunded: true, refunded: true,
        state: 'REFUNDED', orderId, payoutId: payout.payoutId,
        txHash: order.payoutTxHash || null, sendTxHash: payout.txHash || null,
        recipient: payout.recipient, amount: payout.amount, queryId: payout.queryId,
      };
    }
    if (payout.status === 'PENDING' && payout.attempts === 0 && !payout.txHash) {
      return { ...fail('NOT_BROADCAST', 'refund has not been sent yet', { pending: true, resolved: false, changed: false }), orderId, payoutId: payout.payoutId };
    }
    if (payout.status === 'CONFIRMED' && order.status !== 'REFUNDED') {
      return fail('REFUND_TERMINAL_INCONSISTENT', 'payout confirmed but order is not REFUNDED', { pending: true, resolved: false, changed: false });
    }
    if (order.status === 'REFUNDED' && payout.status !== 'CONFIRMED') {
      return fail('REFUND_TERMINAL_INCONSISTENT', 'order REFUNDED but payout is not CONFIRMED', { pending: true, resolved: false, changed: false, orderId, payoutId: payout.payoutId });
    }
    // Re-derive the original payer binding before trusting any receipt. A hostile or
    // drifted payout row must never be finalized to a recipient other than the original payer.
    if (!['REFUND_PENDING', 'REFUND_SENT'].includes(order.status)) {
      return fail('REFUND_BINDING_CHANGED', `order status ${order.status} is not pending refund`, {
        pending: true, resolved: false, changed: false, orderId, payoutId: payout.payoutId,
      });
    }
    if (order.payoutTxHash) {
      return fail('REFUND_TERMINAL_INCONSISTENT', 'order already has payout_tx_hash while refund is unconfirmed', {
        pending: true, resolved: false, changed: false, orderId, payoutId: payout.payoutId,
      });
    }
    if (String(order.refundTonNano) !== String(payout.amount)
        || !sameHash(order.inboundTxHash, payout.inboundTxHash)) {
      return fail('REFUND_BINDING_CHANGED', 'parsed order refund binding differs from payout', {
        pending: true, resolved: false, changed: false, orderId, payoutId: payout.payoutId,
      });
    }
    {
      const inboundRes = await loadOriginalInbound(db, boundRepo, order);
      if (inboundRes.error) {
        return fail(inboundRes.error, 'original inbound binding could not be verified', {
          pending: true, resolved: false, changed: false, orderId, payoutId: payout.payoutId,
        });
      }
      const inbound = inboundRes.inbound;
      const payer = canonicalAddress(inbound?.sender);
      const orderWallet = canonicalAddress(order.walletKey) || canonicalAddress(order.walletAddress);
      const payoutRecipient = canonicalAddress(payout.recipient);
      if (!payer || !orderWallet || !payoutRecipient || payer !== payoutRecipient || payer !== orderWallet
          || inbound.orderId !== orderId || !sameHash(inbound.txHash, payout.inboundTxHash)) {
        return fail('REFUND_BINDING_CHANGED', 'refund recipient no longer matches original payer', {
          pending: true, resolved: false, changed: false, orderId, payoutId: payout.payoutId,
        });
      }
    }
    if (typeof verifier !== 'function') {
      await db.prepare(
        `UPDATE presale_payouts SET ambiguous = 1, last_error = 'VERIFIER_REQUIRED', updated_at = ?
         WHERE payout_id = ? AND status IN ('BROADCASTING', 'SENT', 'RETRY', 'NEEDS_REVIEW')`,
      ).bind(now, payout.payoutId).run();
      return { ...fail('VERIFIER_REQUIRED', 'no chain verifier configured', { pending: true, resolved: false, changed: false }), orderId, payoutId: payout.payoutId };
    }

    let result;
    try {
      result = await verifier({
        payoutId: payout.payoutId,
        orderId,
        inboundTxHash: payout.inboundTxHash,
        kind: 'REFUND',
        recipient: payout.recipient,
        amount: payout.amount,
        queryId: payout.queryId,
        txHash: payout.txHash,
        status: payout.status,
      }, { nowSec: now, expected: { recipient: payout.recipient, amount: payout.amount, queryId: payout.queryId, memo: `refund:${payout.queryId}` } });
    } catch (e) {
      result = { state: 'UNKNOWN', error: String(e?.message || e) };
    }

    const check = validateReceipt(result, payout, { hotWalletAddress });
    if (!check.ok) {
      const errorNow = resolveClock(clock);
      await db.batch([
        db.prepare(
          `UPDATE presale_payouts SET ambiguous = 1, last_error = ?, updated_at = ?
           WHERE payout_id = ? AND status IN ('BROADCASTING', 'SENT', 'RETRY', 'NEEDS_REVIEW')`,
        ).bind(check.code, errorNow, payout.payoutId),
        db.prepare(
          `UPDATE presale_orders SET last_error = ?, updated_at = ?
           WHERE order_id = ? AND status IN ('REFUND_PENDING', 'REFUND_SENT')`,
        ).bind(check.code, errorNow, orderId),
      ]);
      return {
        ok: true,
        resolved: false,
        changed: false,
        pending: true,
        code: check.code,
        state: check.state || String(result?.state || 'UNKNOWN'),
        orderId,
        payoutId: payout.payoutId,
        orderStatus: order.status,
        payoutStatus: payout.status,
        recipient: payout.recipient,
        amount: payout.amount,
        queryId: payout.queryId,
        sendTxHash: payout.txHash || null,
        receiptTxHash: null,
      };
    }

    const receiptHash = check.receiptTxHash;
    const completeNow = resolveClock(clock);
    let out;
    try {
      out = await db.batch([
        db.prepare(
          `UPDATE presale_payouts
              SET status = 'CONFIRMED', ambiguous = 0, last_error = NULL, updated_at = ?
            WHERE payout_id = ? AND kind = 'REFUND' AND order_id IS ? AND inbound_tx_hash = ?
              AND recipient = ? AND amount = ? AND query_id = ?
              AND status IN (${RECONCILE_CONFIRMABLE_PAYOUT_STATUSES.map(() => '?').join(', ')})
              AND EXISTS (
                SELECT 1 FROM presale_orders o
                WHERE o.order_id = presale_payouts.order_id AND o.inbound_tx_hash = presale_payouts.inbound_tx_hash
                  AND o.refund_ton_nano = presale_payouts.amount AND o.status IN ('REFUND_PENDING', 'REFUND_SENT')
              )`,
        ).bind(
          completeNow, payout.payoutId, orderId, payout.inboundTxHash,
          payout.recipient, payout.amount, payout.queryId, ...RECONCILE_CONFIRMABLE_PAYOUT_STATUSES,
        ),
        db.prepare(
          `UPDATE presale_orders
              SET status = 'REFUNDED', payout_tx_hash = ?, last_error = NULL, updated_at = ?
            WHERE order_id = ? AND inbound_tx_hash = ? AND refund_ton_nano = ?
              AND status IN ('REFUND_PENDING', 'REFUND_SENT') AND payout_tx_hash IS NULL
              AND changes() = 1`,
        ).bind(receiptHash, completeNow, orderId, payout.inboundTxHash, payout.amount),
        // 订单更新 0 行时通过 NOT NULL 约束回滚 payout 的 CONFIRMED，防止半终结。
        db.prepare(
          `UPDATE presale_payouts SET status = NULL
            WHERE payout_id = ? AND status = 'CONFIRMED' AND updated_at = ? AND changes() = 0
              AND NOT EXISTS (
                SELECT 1 FROM presale_orders
                WHERE order_id = ? AND inbound_tx_hash = ? AND status = 'REFUNDED' AND payout_tx_hash = ?
              )`,
        ).bind(payout.payoutId, completeNow, orderId, payout.inboundTxHash, receiptHash),
      ]);
    } catch (e) {
      if (!isUniqueOrConstraint(e)) throw e;
      out = null;
    }

    const payoutChanged = out ? changesOf(out[0]) === 1 : false;
    const orderChanged = out ? changesOf(out[1]) === 1 : false;
    if (!payoutChanged || !orderChanged) {
      const afterOrder = orderDto(await readOrderRaw(db, orderId));
      const afterPayout = payoutDto((await listRefundPayouts(db, orderId))[0] || null);
      if (afterPayout?.status === 'CONFIRMED' && afterOrder?.status === 'REFUNDED') {
        return {
          ok: true, resolved: false, changed: false, alreadyRefunded: true, refunded: true,
          state: 'REFUNDED', orderId, payoutId: payout.payoutId,
          txHash: afterOrder.payoutTxHash || null, sendTxHash: afterPayout.txHash || null,
          recipient: payout.recipient, amount: payout.amount, queryId: payout.queryId,
        };
      }
      return { ...fail('RECONCILE_CONFLICT', 'receipt matched but atomic completion did not apply', { pending: true, resolved: false, changed: false }), orderId, payoutId: payout.payoutId };
    }

    return {
      ok: true,
      resolved: true,
      changed: true,
      refunded: true,
      state: 'REFUNDED',
      orderId,
      payoutId: payout.payoutId,
      recipient: payout.recipient,
      amount: payout.amount,
      queryId: payout.queryId,
      memo: `refund:${payout.queryId}`,
      txHash: receiptHash,
      sendTxHash: payout.txHash || null,
      receiptTxHash: receiptHash,
      orderStatus: 'REFUNDED',
      payoutStatus: 'CONFIRMED',
    };
  }

  /** send 后按需 reconcile 的幂等编排；不在已尝试发送时重发。 */
  async function run(orderId) {
    const sendResult = await send(orderId);
    if (!sendResult.ok) return { ok: false, send: sendResult, reconcile: null, code: sendResult.code };
    if (sendResult.alreadyRefunded) return { ok: true, send: sendResult, reconcile: null, status: 'REFUNDED' };
    const reconcileResult = await reconcile(orderId);
    return { ok: reconcileResult.ok, send: sendResult, reconcile: reconcileResult, status: reconcileResult.state || sendResult.payoutStatus };
  }

  /** 只读对账摘要；金额一律为整数字符串，不写入任何数据。 */
  async function status(orderId) {
    if (!validateOrderId(orderId)) return fail('INVALID_ORDER_ID');
    const orderRow = await readOrderRaw(db, orderId);
    if (!orderRow) return fail('ORDER_NOT_FOUND');
    const order = orderDto(orderRow);

    // 入账汇总
    const inboundRows = await db.prepare(
      'SELECT * FROM presale_inbound_txs WHERE order_id = ? ORDER BY created_at, tx_hash',
    ).bind(orderId).all();
    const inboundMap = new Map();
    for (const raw of inboundRows?.results || []) {
      const row = normalizeInboundRow(raw);
      if (row.txHash) inboundMap.set(row.txHash, row);
    }
    let linked = null;
    let inboundConflict = false;
    if (order.inboundTxHash) {
      const linkedRes = await getLinkedInbound(boundRepo, db, order.inboundTxHash);
      if (linkedRes.error) inboundConflict = true;
      else linked = linkedRes.inbound;
      if (linked?.txHash && !inboundMap.has(linked.txHash)) inboundMap.set(linked.txHash, linked);
    }
    const inboundList = [...inboundMap.values()];
    let receivedNano = 0n;
    for (const row of inboundList) {
      if (!['CONFIRM', 'REFUND', 'ANOMALY'].includes(row.decision)) continue;
      const v = parseUint(row.valueNano);
      if (v !== null && v > 0n) receivedNano += v;
    }
    const orderWallet = canonicalAddress(order.walletKey) || canonicalAddress(order.walletAddress);
    const primaryInbound = linked || inboundList[0] || null;
    const contradictoryInbound = inboundConflict || inboundList.length > 1
      || (primaryInbound && primaryInbound.orderId !== null && primaryInbound.orderId !== orderId);

    // 出款/发卡汇总
    const payoutRows = await db.prepare(
      'SELECT * FROM presale_payouts WHERE order_id = ? ORDER BY created_at, payout_id',
    ).bind(orderId).all();
    const allPayouts = (payoutRows?.results || []).map(payoutDto);
    const a9Payouts = allPayouts.filter((p) => p.kind === 'A9');
    const refundPayouts = allPayouts.filter((p) => p.kind === 'REFUND');
    let a9Raw = 0n;
    let a9Open = false;
    for (const p of a9Payouts) {
      if (p.status === 'FAILED') continue;
      const v = parseUint(p.amount);
      if (v !== null) a9Raw += v;
      if (['PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW'].includes(p.status)) a9Open = true;
    }
    const cardRows = await db.prepare(
      "SELECT COUNT(*) AS n FROM quest_cards WHERE source_kind = 'CHEST' AND source_ref = ?",
    ).bind(orderId).first();
    const cards = Number(cardRows?.n || 0);
    const planRows = await db.prepare(
      'SELECT COUNT(*) AS n FROM quest_card_chest_drop_plans WHERE order_id = ?',
    ).bind(orderId).first();
    const cardPlans = Number(planRows?.n || 0);
    const jobRows = await db.prepare(
      'SELECT status FROM quest_card_chest_jobs WHERE order_id = ?',
    ).bind(orderId).all();
    const cardJobs = (jobRows?.results || []).map((r) => r.status);
    const creditRow = await db.prepare(
      'SELECT 1 AS found FROM presale_referral_credits WHERE order_id = ? LIMIT 1',
    ).bind(orderId).first();
    const promoRow = await db.prepare(
      "SELECT 1 AS found FROM quest_card_promo_jobs WHERE channel = 'CHEST_REFERRAL' AND source_ref = ? LIMIT 1",
    ).bind(orderId).first();
    const delivered = order.status === 'COMPLETED' || cards > 0
      || cardJobs.includes('DONE') || a9Payouts.some((p) => ['SENT', 'CONFIRMED'].includes(p.status));

    const refundRow = refundPayouts[0] || null;
    const refundStatus = refundStatusOf(order, refundPayouts);
    const receiptTxHash = refundRow?.status === 'CONFIRMED'
      || ['REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE'].includes(order.status)
      ? (order.payoutTxHash || null)
      : null;
    const sendTxHash = refundRow?.txHash || null;
    const refundAmount = refundRow ? refundRow.amount : String(order.refundTonNano || '0');

    const pendingItems = [];
    if (contradictoryInbound) pendingItems.push('CONTRADICTORY_INBOUND');
    if (refundPayouts.length > 1) pendingItems.push('MULTIPLE_REFUND_PAYOUTS');
    if (refundRow) {
      if (refundRow.status === 'PENDING') pendingItems.push('REFUND_NOT_SENT');
      else if (refundRow.status === 'BROADCASTING') pendingItems.push('REFUND_BROADCAST_UNKNOWN');
      else if (refundRow.status === 'SENT') pendingItems.push('REFUND_AWAITING_RECEIPT');
      else if (refundRow.status === 'RETRY' || refundRow.status === 'NEEDS_REVIEW') pendingItems.push('REFUND_NEEDS_REVIEW');
      else if (refundRow.status === 'CONFIRMED' && order.status !== 'REFUNDED') pendingItems.push('REFUND_TERMINAL_INCONSISTENT');
    } else if (['REFUND_PENDING', 'REFUND_SENT'].includes(order.status)) {
      pendingItems.push('REFUND_STATE_INCONSISTENT');
    }
    if (a9Open && refundRow) pendingItems.push('CONFLICTING_A9_PAYOUT_OPEN');
    if (cardJobs.includes('PENDING') && refundRow) pendingItems.push('CONFLICTING_CARD_JOB_PENDING');

    return {
      ok: true,
      orderId,
      orderStatus: order.status,
      received: {
        amountNano: receivedNano.toString(),
        inboundTxHash: primaryInbound?.txHash || order.inboundTxHash || null,
        sender: primaryInbound?.sender || null,
        payerWallet: canonicalAddress(primaryInbound?.sender),
        payerMatchesOrder: Boolean(orderWallet && canonicalAddress(primaryInbound?.sender) === orderWallet),
        inboundCount: inboundList.length,
        contradictoryInbound: Boolean(contradictoryInbound),
      },
      issued: {
        a9Raw: a9Raw.toString(),
        a9PayoutCount: a9Payouts.length,
        a9Statuses: a9Payouts.map((p) => p.status),
        cards,
        cardPlans,
        cardJobs,
        referralCommitted: Boolean(creditRow),
        promoJobCommitted: Boolean(promoRow),
        delivered: Boolean(delivered),
      },
      refund: {
        prepared: Boolean(refundRow),
        status: refundStatus,
        payoutStatus: refundRow?.status || null,
        payoutId: refundRow?.payoutId || null,
        inboundTxHash: refundRow?.inboundTxHash || null,
        recipient: refundRow?.recipient || null,
        amountNano: String(refundAmount),
        feeNano: refundRow && receivedNano >= BigInt(refundAmount)
          ? (receivedNano - BigInt(refundAmount)).toString()
          : '0',
        queryId: refundRow?.queryId || null,
        memo: refundRow ? `refund:${refundRow.queryId}` : null,
        sendTxHash,
        receiptTxHash,
        attempts: refundRow?.attempts || 0,
        ambiguous: Boolean(refundRow?.ambiguous),
        reason: order.refundReason || null,
        lastError: refundRow?.lastError || order.lastError || null,
        payoutCount: refundPayouts.length,
      },
      pendingItems,
      hasPending: pendingItems.length > 0,
    };
  }

  return {
    prepare,
    queue: prepare,
    send,
    reconcile,
    run,
    status,
    // 供测试/调用方读取的只读依赖引用（不暴露可变广播配置）。
    db,
  };
}

export default createSingleCaseRefundExecutor;
