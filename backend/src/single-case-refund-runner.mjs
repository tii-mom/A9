// A9 — 单案退款 Runner：审批落库 + 确定性 tick（prepare → send → reconcile） + 新旧路径互斥。
//
// 审批持久化复用既有 `admin_audit_logs`（迁移 0027，避免新增 0047 迁移破坏 46 份迁移基线）：
//   * action = 'single_case_refund_approval'（初始审批）
//   * action = 'single_case_refund_approval_event'（状态推进事件，只追加）
//   * detail_json 含 orderId / reason / approvalRef / faultParty / approvedFeeNano / feeRuleRef /
//     approvedAt / status / decisionAmount / payoutId / queryId / recipient / sendTxHash / receiptTxHash。
// 只处理已持久化审批且未终结的单案；所有发送/终结仍由执行器的数据库条件更新保证唯一。
import { createSingleCaseRefundExecutor } from './single-case-refund-executor.mjs';
import { D1PresaleRepo } from './d1-presale-repo.mjs';

export const SINGLE_CASE_REFUND_APPROVAL_ACTION = 'single_case_refund_approval';
export const SINGLE_CASE_REFUND_EVENT_ACTION = 'single_case_refund_approval_event';
export const TERMINAL_APPROVAL_STATUSES = Object.freeze(['REFUNDED', 'REJECTED', 'CANCELLED', 'CLOSED']);
const TERMINAL_SET = new Set(TERMINAL_APPROVAL_STATUSES);
const ORDER_ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
const ALLOWED_FAULT_PARTIES = new Set(['SYSTEM', 'USER', 'UNKNOWN']);
const ALLOWED_APPROVAL_KEYS = new Set([
  'orderId', 'reason', 'approvalRef', 'faultParty', 'approvedFeeNano', 'feeRuleRef', 'actor', 'nowSec',
]);
const EVENT_EXTRA_KEYS = new Set([
  'amount', 'payoutId', 'queryId', 'recipient', 'sendTxHash', 'receiptTxHash', 'code',
  'orderStatus', 'payoutStatus', 'reconcileState',
]);

const changesOf = (result) => Number(result?.meta?.changes ?? result?.changes ?? 0);
const isMissingAuditTable = (e) => /no such table:\s*(?:main\.)?admin_audit_logs/i.test(String(e?.message || e));

function fail(code, extra = {}) {
  return { ok: false, code, ...extra };
}

function resolveNow(nowSec, clock) {
  const raw = nowSec !== null && nowSec !== undefined
    ? nowSec
    : (typeof clock === 'function' ? clock() : Math.floor(Date.now() / 1000));
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('nowSec must be a non-negative integer epoch second');
  return n;
}

function normalizeApprovalInput(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail('INVALID_APPROVAL', 'approval must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_APPROVAL_KEYS.has(key)) return fail('UNTRUSTED_APPROVAL_FIELD', `approval field not allowed: ${key}`);
  }
  const orderId = typeof input.orderId === 'string' ? input.orderId.trim() : '';
  if (!ORDER_ID_RE.test(orderId)) return fail('INVALID_ORDER_ID', 'orderId required');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 300) return fail('INVALID_REASON', 'reason required (<=300 chars)');
  const approvalRef = typeof input.approvalRef === 'string' ? input.approvalRef.trim() : '';
  if (!approvalRef || approvalRef.length > 200) return fail('INVALID_APPROVAL_REF', 'approvalRef required (<=200 chars)');
  const faultParty = input.faultParty === undefined ? 'SYSTEM' : String(input.faultParty);
  if (!ALLOWED_FAULT_PARTIES.has(faultParty)) {
    return fail('INVALID_FAULT_PARTY', 'faultParty must be SYSTEM, USER or UNKNOWN');
  }
  let approvedFeeNano = null;
  if (input.approvedFeeNano !== undefined && input.approvedFeeNano !== null && input.approvedFeeNano !== '') {
    if (typeof input.approvedFeeNano !== 'string' || !/^(0|[1-9][0-9]*)$/.test(input.approvedFeeNano)) {
      return fail('INVALID_FEE_AMOUNT', 'approvedFeeNano must be a non-negative integer string');
    }
    approvedFeeNano = input.approvedFeeNano;
  }
  let feeRuleRef = '';
  if (input.feeRuleRef !== undefined && input.feeRuleRef !== null) {
    if (typeof input.feeRuleRef !== 'string' || input.feeRuleRef.trim().length > 200) {
      return fail('INVALID_FEE_RULE_REF', 'feeRuleRef must be a string (<=200 chars)');
    }
    feeRuleRef = input.feeRuleRef.trim();
    if (approvedFeeNano === null && feeRuleRef) {
      return fail('FEE_RULE_MISMATCH', 'feeRuleRef requires an approved fee amount');
    }
  }
  const actor = typeof input.actor === 'string' && input.actor.trim() ? input.actor.trim().slice(0, 80) : 'internal';
  return {
    ok: true,
    approval: { orderId, reason, approvalRef, faultParty, approvedFeeNano, feeRuleRef, actor },
  };
}

function parseDetail(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function detailMatchesApproval(detail, approval) {
  return detail?.orderId === approval.orderId
    && detail?.approvalRef === approval.approvalRef
    && detail?.reason === approval.reason
    && (detail?.faultParty || 'SYSTEM') === approval.faultParty
    && (detail?.approvedFeeNano ?? null) === (approval.approvedFeeNano ?? null)
    && String(detail?.feeRuleRef || '') === String(approval.feeRuleRef || '');
}

async function readApprovalRows(db) {
  try {
    const res = await db.prepare(
      `SELECT id, action, detail_json, created_at FROM admin_audit_logs
        WHERE action IN (?, ?) ORDER BY id ASC`,
    ).bind(SINGLE_CASE_REFUND_APPROVAL_ACTION, SINGLE_CASE_REFUND_EVENT_ACTION).all();
    return { ok: true, rows: res?.results || [] };
  } catch (e) {
    if (isMissingAuditTable(e)) return { ok: false, code: 'APPROVAL_STORAGE_UNAVAILABLE' };
    throw e;
  }
}

/** 读取已持久化审批（每个订单返回最新状态；只含审计表中真实存在的记录）。 */
export async function listSingleCaseRefundApprovals(db, { includeTerminal = true } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new Error('db binding is required');
  const read = await readApprovalRows(db);
  if (!read.ok) return [];
  const byOrder = new Map();
  for (const row of read.rows) {
    const detail = parseDetail(row.detail_json);
    if (!detail || typeof detail.orderId !== 'string' || !ORDER_ID_RE.test(detail.orderId)) continue;
    if (row.action === SINGLE_CASE_REFUND_APPROVAL_ACTION) {
      if (typeof detail.approvalRef !== 'string' || !detail.approvalRef
          || typeof detail.reason !== 'string' || !detail.reason) continue;
      byOrder.set(detail.orderId, {
        orderId: detail.orderId,
        reason: detail.reason,
        approvalRef: detail.approvalRef,
        faultParty: detail.faultParty || 'SYSTEM',
        approvedFeeNano: detail.approvedFeeNano ?? null,
        feeRuleRef: detail.feeRuleRef || '',
        approvedAt: Number(detail.approvedAt ?? row.created_at ?? 0),
        status: detail.status || 'APPROVED',
        historyCount: 1,
      });
      continue;
    }
    const current = byOrder.get(detail.orderId);
    if (!current) continue;
    if (current.approvalRef !== detail.approvalRef) continue;
    const next = { ...current };
    next.status = typeof detail.status === 'string' && detail.status ? detail.status : current.status;
    for (const key of EVENT_EXTRA_KEYS) {
      if (detail[key] !== undefined) next[key] = detail[key];
    }
    if (detail.code !== undefined) next.code = detail.code; else delete next.code;
    next.updatedAt = Number(detail.updatedAt ?? row.created_at ?? 0);
    next.historyCount = Number(current.historyCount || 0) + 1;
    byOrder.set(detail.orderId, next);
  }
  const list = [...byOrder.values()].sort((a, b) => (a.approvedAt - b.approvedAt) || a.orderId.localeCompare(b.orderId));
  return includeTerminal ? list : list.filter((a) => !TERMINAL_SET.has(a.status));
}

export async function getSingleCaseRefundApproval(db, orderId) {
  if (!db || typeof db.prepare !== 'function') return null;
  if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) return null;
  const list = await listSingleCaseRefundApprovals(db);
  return list.find((a) => a.orderId === orderId) || null;
}

/** 旧路径互斥：存在非拒绝/取消的单案审批记录即视为单案订单。 */
export async function isSingleCaseRefundApprovedOrder(db, orderId) {
  const approval = await getSingleCaseRefundApproval(db, orderId);
  if (!approval) return false;
  return !['REJECTED', 'CANCELLED'].includes(String(approval.status || ''));
}

export async function listSingleCaseRefundApprovedOrderIds(db) {
  const list = await listSingleCaseRefundApprovals(db);
  return new Set(list
    .filter((a) => !['REJECTED', 'CANCELLED'].includes(String(a.status || '')))
    .map((a) => a.orderId));
}

/**
 * 持久化单案退款审批（幂等；同一订单不同审批人或不同决策拒绝冲突）。
 * 返回 { ok, duplicate?, approval }。
 */
export async function recordSingleCaseRefundApproval(input = {}) {
  const { db, nowSec: inputNowSec, ...approvalInput } = input && typeof input === 'object' ? input : {};
  if (!db || typeof db.prepare !== 'function') return fail('DB_REQUIRED', { message: 'db binding is required' });
  const parsed = normalizeApprovalInput(approvalInput);
  if (!parsed.ok) return parsed;
  const approval = parsed.approval;
  let nowSec;
  try {
    nowSec = resolveNow(inputNowSec ?? null, () => Math.floor(Date.now() / 1000));
  } catch (e) {
    return fail('INVALID_NOW', { message: e.message });
  }
  const existing = await getSingleCaseRefundApproval(db, approval.orderId);
  if (existing) {
    if (detailMatchesApproval(existing, approval)) {
      return { ok: true, duplicate: true, approval: existing };
    }
    return fail('APPROVAL_CONFLICT', { message: 'order already has a different persisted approval', approval: existing });
  }
  const detail = {
    kind: SINGLE_CASE_REFUND_APPROVAL_ACTION,
    orderId: approval.orderId,
    reason: approval.reason,
    approvalRef: approval.approvalRef,
    faultParty: approval.faultParty,
    approvedFeeNano: approval.approvedFeeNano,
    feeRuleRef: approval.feeRuleRef,
    approvedAt: nowSec,
    status: 'APPROVED',
    updatedAt: nowSec,
  };
  const token = `"orderId":"${approval.orderId}"`;
  try {
    const res = await db.prepare(
      `INSERT INTO admin_audit_logs(action, path, method, actor_hint, client_ip, status_code, detail_json, created_at)
       SELECT ?, '/internal/single-case-refund', 'INTERNAL', ?, NULL, 200, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM admin_audit_logs
           WHERE action IN (?, ?) AND instr(detail_json, ?) > 0
        )`,
    ).bind(
      SINGLE_CASE_REFUND_APPROVAL_ACTION, approval.actor, JSON.stringify(detail), nowSec,
      SINGLE_CASE_REFUND_APPROVAL_ACTION, SINGLE_CASE_REFUND_EVENT_ACTION, token,
    ).run();
    if (changesOf(res) === 1) {
      return { ok: true, duplicate: false, approval: { ...detail, orderId: approval.orderId } };
    }
  } catch (e) {
    if (isMissingAuditTable(e)) return fail('APPROVAL_STORAGE_UNAVAILABLE');
    throw e;
  }
  const raced = await getSingleCaseRefundApproval(db, approval.orderId);
  if (raced && detailMatchesApproval(raced, approval)) return { ok: true, duplicate: true, approval: raced };
  return fail('APPROVAL_CONFLICT', { message: 'concurrent approval conflict', approval: raced || null });
}

/** 追加审批状态事件（只在状态/错误码变化时写入；终态不可回退；不抛异常）。 */
export async function updateSingleCaseRefundApprovalStatus({
  db, orderId, status, nowSec = null, actor = 'single-case-refund-runner', extra = {},
} = {}) {
  if (!db || typeof db.prepare !== 'function') return fail('DB_REQUIRED');
  if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) return fail('INVALID_ORDER_ID');
  if (typeof status !== 'string' || !status.trim()) return fail('INVALID_STATUS');
  const cleanStatus = status.trim().slice(0, 64);
  const current = await getSingleCaseRefundApproval(db, orderId);
  if (!current) return fail('APPROVAL_NOT_FOUND');
  if (TERMINAL_SET.has(current.status) && current.status !== cleanStatus) {
    return { ok: true, changed: false, terminal: true, approval: current };
  }
  const safeExtra = {};
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const key of EVENT_EXTRA_KEYS) {
      const value = extra[key];
      if (value === undefined || value === null) continue;
      if (typeof value === 'object') continue;
      safeExtra[key] = String(value).slice(0, 300);
    }
  }
  if (current.status === cleanStatus
      && String(current.code || '') === String(safeExtra.code || '')
      && String(current.sendTxHash || '') === String(safeExtra.sendTxHash || '')
      && String(current.receiptTxHash || '') === String(safeExtra.receiptTxHash || '')) {
    return { ok: true, changed: false, approval: current };
  }
  let updatedAt;
  try {
    updatedAt = resolveNow(nowSec, () => Math.floor(Date.now() / 1000));
  } catch (e) {
    return fail('INVALID_NOW', { message: e.message });
  }
  const detail = {
    kind: SINGLE_CASE_REFUND_EVENT_ACTION,
    orderId,
    reason: current.reason,
    approvalRef: current.approvalRef,
    faultParty: current.faultParty,
    approvedFeeNano: current.approvedFeeNano ?? null,
    feeRuleRef: current.feeRuleRef || '',
    approvedAt: current.approvedAt,
    status: cleanStatus,
    updatedAt,
    ...safeExtra,
  };
  try {
    await db.prepare(
      `INSERT INTO admin_audit_logs(action, path, method, actor_hint, client_ip, status_code, detail_json, created_at)
       VALUES (?, '/internal/single-case-refund', 'INTERNAL', ?, NULL, 200, ?, ?)`,
    ).bind(
      SINGLE_CASE_REFUND_EVENT_ACTION, String(actor || 'single-case-refund-runner').slice(0, 80),
      JSON.stringify(detail), updatedAt,
    ).run();
  } catch (e) {
    if (isMissingAuditTable(e)) return fail('APPROVAL_STORAGE_UNAVAILABLE');
    throw e;
  }
  const latest = await getSingleCaseRefundApproval(db, orderId);
  return { ok: true, changed: true, approval: latest || { ...current, ...detail } };
}

/**
 * 旧路径退款广播守卫：单案审批订单一律拒绝旧 refundBroadcaster。
 * 非单案历史订单原样透传。
 */
export function createSingleCaseGuardedRefundBroadcaster({ db = null, broadcaster = null } = {}) {
  if (typeof broadcaster !== 'function') return broadcaster;
  return async (instruction) => {
    const orderId = instruction?.orderId;
    if (db && typeof db.prepare === 'function' && typeof orderId === 'string' && ORDER_ID_RE.test(orderId)) {
      let approved = false;
      try {
        approved = await isSingleCaseRefundApprovedOrder(db, orderId);
      } catch {
        // Fail closed for orders that look approved only; DB errors must not silently bypass the guard.
        try {
          const list = await listSingleCaseRefundApprovedOrderIds(db);
          approved = list.has(orderId);
        } catch {
          const err = new Error('SINGLE_CASE_REFUND_GUARD_UNAVAILABLE');
          err.code = 'SINGLE_CASE_REFUND_GUARD_UNAVAILABLE';
          throw err;
        }
      }
      if (approved) {
        const err = new Error('SINGLE_CASE_REFUND_PATH_EXCLUSIVE');
        err.code = 'SINGLE_CASE_REFUND_PATH_EXCLUSIVE';
        throw err;
      }
    }
    return broadcaster(instruction);
  };
}

/**
 * 旧 processPayouts 的只读 engine 视图：listOpenPayouts 过滤掉单案审批订单的 payout。
 * 其他方法委托真实 engine/repo；不修改持久化状态。
 */
export function createOldPathEngineView(engine, excludedOrderIds) {
  if (!engine || !excludedOrderIds || excludedOrderIds.size === 0) return engine;
  const repo = engine.repo;
  const repoProxy = new Proxy(repo, {
    get(target, prop) {
      if (prop === 'listOpenPayouts' && typeof target.listOpenPayouts === 'function') {
        return async (opts) => {
          const rows = await target.listOpenPayouts({ ...opts, excludedOrderIds: [...excludedOrderIds] });
          return (rows || []).filter((p) => !(p?.orderId && excludedOrderIds.has(p.orderId)));
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'repo') return repoProxy;
      return Reflect.get(target, prop, target);
    },
  });
}

function decisionFromApproval(approval) {
  const decision = {
    reason: approval.reason,
    approvalRef: approval.approvalRef,
    faultParty: approval.faultParty || 'SYSTEM',
  };
  if (approval.approvedFeeNano !== undefined && approval.approvedFeeNano !== null && approval.approvedFeeNano !== '') {
    decision.approvedFeeNano = String(approval.approvedFeeNano);
  }
  if (approval.feeRuleRef) decision.feeRuleRef = approval.feeRuleRef;
  return decision;
}

async function readOrder(db, orderId) {
  return db.prepare('SELECT * FROM presale_orders WHERE order_id = ?').bind(orderId).first();
}

async function listRefundPayoutRows(db, orderId) {
  const res = await db.prepare(
    "SELECT * FROM presale_payouts WHERE order_id = ? AND kind = 'REFUND' ORDER BY created_at, payout_id",
  ).bind(orderId).all();
  return res?.results || [];
}

const DELIVERED_STATUSES = new Set([
  'COMPLETED', 'PAID_A9', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE',
]);
const SENDABLE_PAYOUT_STATUSES = new Set(['PENDING']);
const RECONCILE_PAYOUT_STATUSES = new Set(['BROADCASTING', 'SENT', 'RETRY', 'NEEDS_REVIEW']);

/**
 * 确定性单案退款 tick：只驱动已持久化审批且未终结的单案。
 * 每单按持久化状态推进 prepare → send → reconcile；不重发已广播退款。
 */
export async function runSingleCaseRefundTick({
  db = null,
  repo = null,
  executor = null,
  approvals = null,
  nowSec = null,
  clock = null,
  limit = 25,
  reconcileOnly = false,
  beforeRefund = null,
  verifier = null,
  broadcaster = null,
  hotWalletAddress = null,
  actor = 'single-case-refund-runner',
  logger = null,
} = {}) {
  const resolvedDb = db || repo?.db || executor?.db || null;
  if (!resolvedDb || typeof resolvedDb.prepare !== 'function') {
    return fail('DB_REQUIRED', { processed: 0, results: [], errors: [] });
  }
  let baseNow;
  try {
    baseNow = resolveNow(nowSec, clock || (() => Math.floor(Date.now() / 1000)));
  } catch (e) {
    return fail('INVALID_NOW', { message: e.message, processed: 0, results: [], errors: [] });
  }
  const summary = {
    ok: true, nowSec: baseNow, processed: 0, prepared: 0, duplicate: 0, sent: 0, broadcastUnknown: 0,
    reconciled: 0, refunded: 0, pending: 0, blocked: 0, skipped: 0, results: [], errors: [],
  };

  // 1) 可选：先把传入的审批申请持久化（对象数组）；字符串仅作为已持久化 orderId 过滤器。
  let selectedOrderIds = null;
  if (Array.isArray(approvals)) {
    selectedOrderIds = new Set();
    for (const item of approvals) {
      if (typeof item === 'string') {
        if (!ORDER_ID_RE.test(item)) {
          summary.errors.push({ code: 'INVALID_ORDER_ID', orderId: item });
          continue;
        }
        const persisted = await getSingleCaseRefundApproval(resolvedDb, item);
        if (!persisted) {
          summary.errors.push({ code: 'APPROVAL_NOT_PERSISTED', orderId: item });
          continue;
        }
        selectedOrderIds.add(item);
        continue;
      }
      const recorded = await recordSingleCaseRefundApproval({ ...item, db: resolvedDb, nowSec: baseNow, actor: item?.actor || actor });
      if (!recorded.ok) {
        summary.errors.push({ code: recorded.code, orderId: item?.orderId || null, message: recorded.message });
        continue;
      }
      selectedOrderIds.add(recorded.approval.orderId);
    }
  }

  let approvalList;
  try {
    approvalList = await listSingleCaseRefundApprovals(resolvedDb, { includeTerminal: false });
  } catch (e) {
    return { ...summary, ok: false, code: 'APPROVAL_LOAD_FAILED', message: e?.message || String(e) };
  }
  // Distinguish missing table from empty list.
  try {
    const probe = await resolvedDb.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='admin_audit_logs'").first();
    if (!probe?.found) {
      return { ...summary, ok: false, code: 'APPROVAL_STORAGE_UNAVAILABLE', message: 'admin_audit_logs table missing' };
    }
  } catch (e) {
    return { ...summary, ok: false, code: 'APPROVAL_STORAGE_UNAVAILABLE', message: e?.message || String(e) };
  }
  if (selectedOrderIds) approvalList = approvalList.filter((a) => selectedOrderIds.has(a.orderId));
  const cap = Math.max(1, Math.min(Number(limit) || 25, 200));
  approvalList = approvalList.slice(0, cap);

  let activeExecutor = executor;
  if (!activeExecutor) {
    const activeRepo = repo || new D1PresaleRepo({ db: resolvedDb });
    activeExecutor = createSingleCaseRefundExecutor({
      repo: activeRepo,
      db: resolvedDb,
      clock: () => baseNow,
      hotWalletAddress,
      broadcaster,
      verifier,
    });
  }

  for (const approval of approvalList) {
    const orderId = approval.orderId;
    const result = { orderId, approvalRef: approval.approvalRef, actions: [], status: approval.status };
    try {
      summary.processed += 1;
      const orderRow = await readOrder(resolvedDb, orderId);
      if (!orderRow) {
        summary.skipped += 1;
        await updateSingleCaseRefundApprovalStatus({
          db: resolvedDb, orderId, status: 'CLOSED', nowSec: baseNow, actor, extra: { code: 'ORDER_NOT_FOUND' },
        });
        result.actions.push('ORDER_NOT_FOUND');
        result.status = 'CLOSED';
        summary.results.push(result);
        continue;
      }
      const payouts = await listRefundPayoutRows(resolvedDb, orderId);
      if (payouts.length > 1) {
        summary.blocked += 1;
        const upd = await updateSingleCaseRefundApprovalStatus({
          db: resolvedDb, orderId, status: 'BLOCKED', nowSec: baseNow, actor,
          extra: { code: 'MULTIPLE_REFUND_PAYOUTS', orderStatus: orderRow.status },
        });
        result.actions.push('MULTIPLE_REFUND_PAYOUTS');
        result.status = upd.approval?.status || 'BLOCKED';
        result.code = 'MULTIPLE_REFUND_PAYOUTS';
        summary.results.push(result);
        continue;
      }
      let payout = payouts[0] || null;

      if (!payout) {
        if (DELIVERED_STATUSES.has(orderRow.status)) {
          summary.skipped += 1;
          const code = orderRow.status === 'REFUNDED' ? 'ORDER_ALREADY_REFUNDED' : 'DELIVERY_EXISTS';
          const upd = await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'CLOSED', nowSec: baseNow, actor,
            extra: { code, orderStatus: orderRow.status },
          });
          result.actions.push(code);
          result.status = upd.approval?.status || 'CLOSED';
          result.code = code;
          summary.results.push(result);
          continue;
        }
        if (reconcileOnly) {
          summary.skipped += 1;
          result.actions.push('RECONCILE_ONLY_NO_PAYOUT');
          summary.results.push(result);
          continue;
        }
        const prepared = await activeExecutor.prepare(orderId, decisionFromApproval(approval));
        if (!prepared.ok) {
          summary.blocked += 1;
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'PREPARE_BLOCKED', nowSec: baseNow, actor,
            extra: { code: prepared.code, orderStatus: orderRow.status },
          });
          result.actions.push(`PREPARE_REJECTED:${prepared.code}`);
          result.code = prepared.code;
          result.status = 'PREPARE_BLOCKED';
          summary.results.push(result);
          continue;
        }
        summary.prepared += 1;
        if (prepared.duplicate) summary.duplicate += 1;
        const upd = await updateSingleCaseRefundApprovalStatus({
          db: resolvedDb, orderId, status: 'PREPARED', nowSec: baseNow, actor,
          extra: {
            amount: prepared.amount, payoutId: prepared.payoutId, queryId: prepared.queryId,
            recipient: prepared.recipient, orderStatus: 'REFUND_PENDING', payoutStatus: 'PENDING',
          },
        });
        result.actions.push(prepared.duplicate ? 'PREPARED_DUPLICATE' : 'PREPARED');
        result.status = upd.approval?.status || 'PREPARED';
        result.payoutId = prepared.payoutId;
        payout = (await listRefundPayoutRows(resolvedDb, orderId))[0] || null;
        if (!payout) {
          summary.results.push(result);
          continue;
        }
      }

      // Reload order because prepare may have moved it to REFUND_PENDING.
      const currentOrder = await readOrder(resolvedDb, orderId);
      const payoutStatus = String(payout.status || '');

      if (payoutStatus === 'CONFIRMED') {
        if (currentOrder?.status === 'REFUNDED') {
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'REFUNDED', nowSec: baseNow, actor,
            extra: {
              payoutId: payout.payout_id, amount: String(payout.amount),
              receiptTxHash: currentOrder.payout_tx_hash || null,
              sendTxHash: payout.tx_hash || null, orderStatus: 'REFUNDED', payoutStatus: 'CONFIRMED',
            },
          });
          result.actions.push('ALREADY_REFUNDED');
          result.status = 'REFUNDED';
          summary.results.push(result);
          continue;
        }
        summary.blocked += 1;
        await updateSingleCaseRefundApprovalStatus({
          db: resolvedDb, orderId, status: 'BLOCKED', nowSec: baseNow, actor,
          extra: { code: 'REFUND_TERMINAL_INCONSISTENT', payoutId: payout.payout_id, orderStatus: currentOrder?.status },
        });
        result.actions.push('REFUND_TERMINAL_INCONSISTENT');
        result.code = 'REFUND_TERMINAL_INCONSISTENT';
        result.status = 'BLOCKED';
        summary.results.push(result);
        continue;
      }

      if (SENDABLE_PAYOUT_STATUSES.has(payoutStatus) && Number(payout.attempts || 0) === 0 && !payout.tx_hash) {
        // Preparation may have created a new liability since the tick's inventory snapshot.
        if (reconcileOnly || (beforeRefund && !await beforeRefund())) {
          summary.skipped += 1;
          result.actions.push('RECONCILE_ONLY_PENDING_SEND');
          summary.results.push(result);
          continue;
        }
        const sent = await activeExecutor.send(orderId);
        if (!sent.ok) {
          if (sent.code === 'ACTON_NOT_STARTED' || sent.code === 'REFUND_CLAIM_CHANGED') {
            reconcileOnly = true;
            summary.errors.push({ orderId, code: sent.code, message: sent.code });
          }
          summary.blocked += 1;
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'SEND_BLOCKED', nowSec: baseNow, actor,
            extra: { code: sent.code, payoutId: payout.payout_id, orderStatus: currentOrder?.status, payoutStatus },
          });
          result.actions.push(`SEND_REJECTED:${sent.code}`);
          result.code = sent.code;
          result.status = 'SEND_BLOCKED';
          summary.results.push(result);
          continue;
        }
        if (sent.alreadyRefunded) {
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'REFUNDED', nowSec: baseNow, actor,
            extra: { payoutId: payout.payout_id, receiptTxHash: sent.txHash || null, orderStatus: 'REFUNDED' },
          });
          result.actions.push('SEND_ALREADY_REFUNDED');
          result.status = 'REFUNDED';
          summary.results.push(result);
          continue;
        }
        if (sent.sent === true) {
          summary.sent += 1;
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'SENT', nowSec: baseNow, actor,
            extra: {
              payoutId: payout.payout_id, sendTxHash: sent.txHash, amount: sent.amount,
              queryId: sent.queryId, recipient: sent.recipient, orderStatus: 'REFUND_SENT', payoutStatus: 'SENT',
            },
          });
          result.actions.push('SENT');
          result.status = 'SENT';
        } else if (sent.attempted === true || sent.alreadyAttempted === true) {
          summary.broadcastUnknown += 1;
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'SEND_UNKNOWN', nowSec: baseNow, actor,
            extra: {
              payoutId: payout.payout_id, code: sent.code || 'BROADCAST_UNKNOWN',
              orderStatus: sent.orderStatus || currentOrder?.status, payoutStatus: sent.payoutStatus || payoutStatus,
            },
          });
          result.actions.push(sent.code || 'SEND_UNKNOWN');
          result.status = 'SEND_UNKNOWN';
          result.code = sent.code || 'BROADCAST_UNKNOWN';
          if (sent.code !== 'SEND_IN_PROGRESS_OR_UNKNOWN' && sent.code !== 'SEND_ALREADY_CLAIMED') {
            summary.results.push(result);
            // continue to reconcile in the same tick: unknown broadcast never resends
          }
        } else {
          summary.blocked += 1;
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'SEND_BLOCKED', nowSec: baseNow, actor,
            extra: { code: sent.code || 'SEND_NOT_ACCEPTED', payoutId: payout.payout_id },
          });
          result.actions.push(sent.code || 'SEND_NOT_ACCEPTED');
          result.code = sent.code || 'SEND_NOT_ACCEPTED';
          result.status = 'SEND_BLOCKED';
          summary.results.push(result);
          continue;
        }
        payout = (await listRefundPayoutRows(resolvedDb, orderId))[0] || payout;
        if (String(payout?.status || '') === 'CONFIRMED') {
          const settledOrder = await readOrder(resolvedDb, orderId);
          if (settledOrder?.status === 'REFUNDED') {
            await updateSingleCaseRefundApprovalStatus({
              db: resolvedDb, orderId, status: 'REFUNDED', nowSec: baseNow, actor,
              extra: {
                payoutId: payout.payout_id, amount: String(payout.amount),
                receiptTxHash: settledOrder.payout_tx_hash || null,
                sendTxHash: payout.tx_hash || sent.txHash || null,
                orderStatus: 'REFUNDED', payoutStatus: 'CONFIRMED',
              },
            });
            result.actions.push('REFUNDED_CONCURRENT');
            result.status = 'REFUNDED';
            result.receiptTxHash = settledOrder.payout_tx_hash || null;
            summary.results.push(result);
            continue;
          }
        }
      }

      const latestPayoutStatus = String(payout?.status || '');
      if (RECONCILE_PAYOUT_STATUSES.has(latestPayoutStatus) || SENDABLE_PAYOUT_STATUSES.has(latestPayoutStatus)) {
        const rec = await activeExecutor.reconcile(orderId);
        if (!rec.ok) {
          summary.blocked += 1;
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'RECONCILE_BLOCKED', nowSec: baseNow, actor,
            extra: { code: rec.code, payoutId: payout?.payout_id || null, orderStatus: currentOrder?.status, payoutStatus: latestPayoutStatus },
          });
          result.actions.push(`RECONCILE_REJECTED:${rec.code}`);
          result.code = rec.code;
          result.status = 'RECONCILE_BLOCKED';
          summary.results.push(result);
          continue;
        }
        if (rec.refunded === true || rec.alreadyRefunded === true || rec.state === 'REFUNDED') {
          if (rec.resolved === true) summary.refunded += 1;
          await updateSingleCaseRefundApprovalStatus({
            db: resolvedDb, orderId, status: 'REFUNDED', nowSec: baseNow, actor,
            extra: {
              payoutId: payout?.payout_id || rec.payoutId, amount: rec.amount, queryId: rec.queryId,
              recipient: rec.recipient, receiptTxHash: rec.receiptTxHash || rec.txHash || null,
              sendTxHash: rec.sendTxHash || payout?.tx_hash || null,
              orderStatus: 'REFUNDED', payoutStatus: 'CONFIRMED',
            },
          });
          result.actions.push(rec.resolved === true ? 'REFUNDED' : 'ALREADY_REFUNDED');
          result.status = 'REFUNDED';
          result.receiptTxHash = rec.receiptTxHash || rec.txHash || null;
          summary.results.push(result);
          continue;
        }
        summary.reconciled += 1;
        summary.pending += 1;
        const pendingCode = rec.code || 'RECEIPT_UNKNOWN';
        await updateSingleCaseRefundApprovalStatus({
          db: resolvedDb, orderId, status: 'AWAITING_RECEIPT', nowSec: baseNow, actor,
          extra: {
            code: pendingCode, payoutId: payout?.payout_id || null,
            orderStatus: rec.orderStatus || currentOrder?.status, payoutStatus: rec.payoutStatus || latestPayoutStatus,
            reconcileState: rec.state || 'PENDING',
          },
        });
        result.actions.push(`RECONCILE_PENDING:${pendingCode}`);
        result.code = pendingCode;
        result.status = 'AWAITING_RECEIPT';
        summary.results.push(result);
        continue;
      }

      summary.blocked += 1;
      await updateSingleCaseRefundApprovalStatus({
        db: resolvedDb, orderId, status: 'BLOCKED', nowSec: baseNow, actor,
        extra: { code: 'PAYOUT_STATE_UNSUPPORTED', payoutId: payout?.payout_id || null, payoutStatus: latestPayoutStatus },
      });
      result.actions.push(`PAYOUT_STATE_UNSUPPORTED:${latestPayoutStatus}`);
      result.code = 'PAYOUT_STATE_UNSUPPORTED';
      result.status = 'BLOCKED';
      summary.results.push(result);
    } catch (e) {
      summary.errors.push({ orderId, code: e?.code || 'SINGLE_CASE_REFUND_TICK_ERROR', message: e?.message || String(e) });
      logger?.error?.(`[single-case-refund] ${orderId}: ${e?.message || e}`);
    }
  }
  return summary;
}

export default runSingleCaseRefundTick;
