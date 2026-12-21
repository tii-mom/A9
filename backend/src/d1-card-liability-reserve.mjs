// F-03: 卡类 A9 资金责任数据库级并发预留、托管隔离、状态流转与独立对账模块。
//
// 核心原则：
// 1. A9 与 GRAM 严格分离，绝不并入统一 GRAM 退款准备金（reserveIncluded = false）。
// 2. 同一份 source_wallet 的可用 A9 余额通过单条 SQL 条件写入（按 10^9 拆分避免 INT64 溢出）
//    原子扣减预留，多个并发请求/多个 Worker 实例绝不能重复占用同一份 A9。
// 3. escrowed = 1 的合约托管资金独立记账为 ESCROWED，绝不重复扣减钱包可用 A9。
// 4. 所有金额使用整数最小单位（raw，1 A9 = 10^9 raw）。
// 5. 本模块不自动发起链上转账或退款；仅提供原子预留、状态审计与独立对账拦截。
import { addressKey } from './ton-address.mjs';
import { randomHex } from './auth.mjs';

const DEC9 = 1_000_000_000n;
const hiExpr = (col) => `CASE WHEN length(${col}) > 9 THEN CAST(substr(${col}, 1, length(${col}) - 9) AS INTEGER) ELSE 0 END`;
const loExpr = (col) => `CAST(CASE WHEN length(${col}) > 9 THEN substr(${col}, length(${col}) - 8) ELSE ${col} END AS INTEGER)`;
const split9 = (val) => {
  const n = BigInt(val);
  return { hi: (n / DEC9).toString(), lo: (n % DEC9).toString() };
};

export const CARD_A9_CATEGORIES = Object.freeze(['MARKET', 'FUSE', 'OFFICIAL_CAP', 'STAKE']);
export const CARD_A9_ACTIVE_STATUSES = Object.freeze(['RESERVED', 'CONFIRMED', 'REFUND_PENDING']);
export const CARD_A9_ALL_STATUSES = Object.freeze(['RESERVED', 'CONFIRMED', 'REFUND_PENDING', 'RELEASED', 'CANCELLED', 'ESCROWED']);

function parseNonNegativeRaw(value, field) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${field} must be non-negative`);
    return value;
  }
  const s = String(value ?? '').trim();
  if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new Error(`${field} must be a non-negative integer raw string`);
  return BigInt(s);
}

function normalizeWallet(addr, field) {
  const k = addressKey(addr);
  if (!k) throw new Error(`${field} must be a valid TON address`);
  return k;
}

function changes(res) {
  return Number(res?.meta?.changes ?? res?.changes ?? 0);
}

/**
 * 原子预留卡类 A9 责任：
 * - 若 escrowed=true，记录为 ESCROWED（escrowed=1），不重复占用 source_wallet 可用余额。
 * - 若 escrowed=false，在单条 SQL INSERT ... SELECT ... WHERE 中检查：
 *   当前未结非托管责任总额 + amountA9Raw <= availableA9Raw。
 * - 同一 ownerRef 幂等：已存在且金额/钱包/类别一致时直接返回 existing；冲突则拒绝。
 */
export async function reserveCardA9LiabilityAtomic(db, {
  category,
  ownerRef,
  sourceWallet,
  recipientWallet = null,
  amountA9Raw,
  availableA9Raw,
  escrowed = false,
  txHash = null,
  escrowRef = null,
  reason = null,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  if (!db) return { ok: false, code: 'DB_MISSING', message: 'database binding required' };
  const normCategory = String(category || '').trim().toUpperCase();
  if (!CARD_A9_CATEGORIES.includes(normCategory)) {
    return { ok: false, code: 'INVALID_CATEGORY', message: `invalid card liability category: ${normCategory}` };
  }
  const cleanOwnerRef = String(ownerRef || '').trim();
  if (!cleanOwnerRef) return { ok: false, code: 'INVALID_OWNER_REF', message: 'ownerRef required' };

  let sourceKey;
  let recipientKey = null;
  let amount;
  let available = null;
  try {
    sourceKey = normalizeWallet(sourceWallet, 'sourceWallet');
    if (recipientWallet) recipientKey = normalizeWallet(recipientWallet, 'recipientWallet');
    amount = parseNonNegativeRaw(amountA9Raw, 'amountA9Raw');
    if (!escrowed) {
      if (availableA9Raw === null || availableA9Raw === undefined || String(availableA9Raw).trim() === '') {
        return {
          ok: false,
          code: 'CARD_A9_BALANCE_UNAVAILABLE',
          message: 'source wallet A9 balance snapshot is required to reserve liability',
          reserveIncluded: false,
        };
      }
      available = parseNonNegativeRaw(availableA9Raw, 'availableA9Raw');
    }
  } catch (err) {
    return { ok: false, code: 'INVALID_INPUT', message: err?.message || String(err), reserveIncluded: false };
  }

  // 幂等检查：相同 ownerRef 不重复占用资金
  const existing = await db.prepare(
    'SELECT * FROM card_a9_liability_reservations WHERE owner_ref = ?',
  ).bind(cleanOwnerRef).first();
  if (existing) {
    const match = existing.category === normCategory
      && existing.source_wallet === sourceKey
      && existing.amount_a9_raw === amount.toString()
      && Number(existing.escrowed) === (escrowed ? 1 : 0);
    if (!match) {
      return {
        ok: false,
        code: 'CARD_A9_RESERVE_CONFLICT',
        message: `ownerRef ${cleanOwnerRef} already reserved with different terms`,
        reserveIncluded: false,
      };
    }
    return { ok: true, idempotent: true, reservation: rowToCardReservation(existing), reserveIncluded: false };
  }

  const reservationId = `ca9_${randomHex(8)}`;
  const status = escrowed ? 'ESCROWED' : 'RESERVED';
  let res;
  if (escrowed) {
    res = await db.prepare(
      `INSERT OR IGNORE INTO card_a9_liability_reservations
         (reservation_id, category, owner_ref, source_wallet, recipient_wallet, amount_a9_raw,
          escrowed, status, tx_hash, escrow_ref, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'ESCROWED', ?, ?, ?, ?, ?)`,
    ).bind(
      reservationId, normCategory, cleanOwnerRef, sourceKey, recipientKey, amount.toString(),
      txHash || null, escrowRef || null, reason || null, nowSec, nowSec,
    ).run();
  } else {
    const add = split9(amount);
    const cap = split9(available);
    // 单语句原子条件写入：SQLite/D1 序列化执行，并发两笔请求绝不可超占同一 source_wallet 可用 A9。
    res = await db.prepare(
      `INSERT OR IGNORE INTO card_a9_liability_reservations
         (reservation_id, category, owner_ref, source_wallet, recipient_wallet, amount_a9_raw,
          escrowed, status, tx_hash, escrow_ref, reason, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, 0, 'RESERVED', ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM (
           SELECT
             (COALESCE(SUM(${hiExpr('amount_a9_raw')}), 0) + CAST(? AS INTEGER)
               + (COALESCE(SUM(${loExpr('amount_a9_raw')}), 0) + CAST(? AS INTEGER)) / 1000000000) AS tot_hi,
             ((COALESCE(SUM(${loExpr('amount_a9_raw')}), 0) + CAST(? AS INTEGER)) % 1000000000) AS tot_lo
           FROM card_a9_liability_reservations
           WHERE source_wallet = ?
             AND escrowed = 0
             AND status IN ('RESERVED', 'CONFIRMED', 'REFUND_PENDING')
         )
         WHERE tot_hi < CAST(? AS INTEGER) OR (tot_hi = CAST(? AS INTEGER) AND tot_lo <= CAST(? AS INTEGER))
       )`,
    ).bind(
      reservationId, normCategory, cleanOwnerRef, sourceKey, recipientKey, amount.toString(),
      txHash || null, escrowRef || null, reason || null, nowSec, nowSec,
      add.hi, add.lo, add.lo, sourceKey, cap.hi, cap.hi, cap.lo,
    ).run();
  }

  if (changes(res) === 1) {
    const created = await db.prepare('SELECT * FROM card_a9_liability_reservations WHERE owner_ref = ?').bind(cleanOwnerRef).first();
    return { ok: true, idempotent: false, reservation: rowToCardReservation(created), reserveIncluded: false };
  }

  // 插入 0 行：可能是并发同 ownerRef 幂等成功，也可能是可用 A9 不足。
  const after = await db.prepare('SELECT * FROM card_a9_liability_reservations WHERE owner_ref = ?').bind(cleanOwnerRef).first();
  if (after) {
    const match = after.category === normCategory
      && after.source_wallet === sourceKey
      && after.amount_a9_raw === amount.toString()
      && Number(after.escrowed) === (escrowed ? 1 : 0);
    if (match) return { ok: true, idempotent: true, reservation: rowToCardReservation(after), reserveIncluded: false };
    return { ok: false, code: 'CARD_A9_RESERVE_CONFLICT', message: `ownerRef ${cleanOwnerRef} conflict`, reserveIncluded: false };
  }

  return {
    ok: false,
    code: 'CARD_A9_RESERVE_INSUFFICIENT',
    message: `source wallet ${sourceKey} A9 available balance insufficient for concurrent card liability`,
    reserveIncluded: false,
    reservePolicy: 'NOT_IN_UNIFIED_GRAM_RESERVE',
  };
}

/**
 * CAS 状态流转：仅当当前状态位于 fromStatuses 中才允许更新，保留原始交易与原因可审计。
 */
export async function transitionCardA9Liability(db, {
  ownerRef,
  fromStatuses,
  toStatus,
  txHash = undefined,
  reason = undefined,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const cleanOwnerRef = String(ownerRef || '').trim();
  const nextStatus = String(toStatus || '').trim().toUpperCase();
  const allowedFrom = Array.isArray(fromStatuses) ? fromStatuses.map((s) => String(s).trim().toUpperCase()) : [];
  if (!cleanOwnerRef || !CARD_A9_ALL_STATUSES.includes(nextStatus) || !allowedFrom.length) {
    return { ok: false, code: 'INVALID_TRANSITION' };
  }
  const sets = ['status = ?', 'updated_at = ?'];
  const args = [nextStatus, nowSec];
  if (txHash !== undefined) {
    sets.push('tx_hash = COALESCE(?, tx_hash)');
    args.push(txHash || null);
  }
  if (reason !== undefined) {
    sets.push('reason = ?');
    args.push(reason || null);
  }
  const placeholders = allowedFrom.map(() => '?').join(', ');
  const res = await db.prepare(
    `UPDATE card_a9_liability_reservations
     SET ${sets.join(', ')}
     WHERE owner_ref = ? AND status IN (${placeholders})`,
  ).bind(...args, cleanOwnerRef, ...allowedFrom).run();
  if (changes(res) !== 1) return { ok: false, code: 'CARD_A9_TRANSITION_REJECTED' };
  const row = await db.prepare('SELECT * FROM card_a9_liability_reservations WHERE owner_ref = ?').bind(cleanOwnerRef).first();
  return { ok: true, reservation: rowToCardReservation(row) };
}

/**
 * 独立对账：比较某钱包链上 A9 余额与账本未结非托管卡类 A9 责任。
 * 托管记录（escrowed=1）单独统计，不重复扣减该钱包可用余额。
 */
export async function reconcileCardA9Reserve(db, { sourceWallet, onChainA9Raw = null } = {}) {
  const sourceKey = normalizeWallet(sourceWallet, 'sourceWallet');
  const rowsRes = await db.prepare(
    `SELECT * FROM card_a9_liability_reservations
     WHERE source_wallet = ?
     ORDER BY created_at ASC`,
  ).bind(sourceKey).all();
  const rows = rowsRes?.results || [];

  let activeReservedRaw = 0n;
  let refundPendingRaw = 0n;
  let escrowedRaw = 0n;
  let releasedRaw = 0n;
  let activeCount = 0;
  let escrowedCount = 0;
  for (const r of rows) {
    const amt = BigInt(r.amount_a9_raw || '0');
    if (Number(r.escrowed) === 1 || r.status === 'ESCROWED') {
      if (['ESCROWED', 'RESERVED', 'CONFIRMED', 'REFUND_PENDING'].includes(r.status)) {
        escrowedRaw += amt;
        escrowedCount += 1;
      }
      continue;
    }
    if (CARD_A9_ACTIVE_STATUSES.includes(r.status)) {
      activeReservedRaw += amt;
      activeCount += 1;
      if (r.status === 'REFUND_PENDING') refundPendingRaw += amt;
    } else {
      releasedRaw += amt;
    }
  }

  const onChain = onChainA9Raw === null || onChainA9Raw === undefined ? null : parseNonNegativeRaw(onChainA9Raw, 'onChainA9Raw');
  const availableRaw = onChain === null ? null : (onChain > activeReservedRaw ? onChain - activeReservedRaw : 0n);
  const shortfallRaw = onChain === null ? null : (activeReservedRaw > onChain ? activeReservedRaw - onChain : 0n);
  const status = onChain === null
    ? 'UNKNOWN'
    : shortfallRaw > 0n
      ? 'SHORTFALL'
      : 'OK';

  return {
    schema: 'a9-card-a9-reserve-reconcile/1',
    reserveIncluded: false,
    reservePolicy: 'NOT_IN_UNIFIED_GRAM_RESERVE',
    sourceWallet: sourceKey,
    status,
    allowNewRisk: status === 'OK',
    onChainA9Raw: onChain === null ? null : onChain.toString(),
    activeReservedA9Raw: activeReservedRaw.toString(),
    refundPendingA9Raw: refundPendingRaw.toString(),
    escrowedA9Raw: escrowedRaw.toString(),
    releasedA9Raw: releasedRaw.toString(),
    availableA9Raw: availableRaw === null ? null : availableRaw.toString(),
    shortfallA9Raw: shortfallRaw === null ? null : shortfallRaw.toString(),
    activeCount,
    escrowedCount,
  };
}

function rowToCardReservation(r) {
  if (!r) return null;
  return {
    reservationId: r.reservation_id,
    category: r.category,
    ownerRef: r.owner_ref,
    sourceWallet: r.source_wallet,
    recipientWallet: r.recipient_wallet || null,
    amountA9Raw: String(r.amount_a9_raw),
    escrowed: Number(r.escrowed || 0) === 1,
    status: r.status,
    txHash: r.tx_hash || null,
    escrowRef: r.escrow_ref || null,
    reason: r.reason || null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
