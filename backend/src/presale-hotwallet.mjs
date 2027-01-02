import {POOL_SKUS} from './paid-chest-rewards.mjs';
// A9 Protocol v17.3 — Zero-contract Chest Mall hot-wallet order, payout & refund engine.
//
// Core rules: 6 fixed integer Chest Mall SKUs (0.99–500 GRAM), +0.06 GRAM single delivery gas,
// passive/anomaly refund minus 0.03 GRAM refund gas, dust <= 0.1 GRAM ignored, deterministic
// per-attempt payout queryId & refund memo for crash/snapshot-restore safety.
//
// P0-2 rewrite — recoverable, idempotent order state machine:
//   PENDING_PAYMENT -> PAYMENT_CONFIRMED -> PAYOUT_PENDING -> PAYOUT_SENT -> COMPLETED
//   failures: PAYOUT_RETRY (retryable) | NEEDS_REVIEW (manual) ; refunds: REFUND_PENDING ->
//   REFUND_SENT -> REFUNDED ; EXPIRED / CANCELLED.
//   * Every state change is persisted BEFORE the side effect it authorises (broadcast).
//   * Inbound tx hash, order id and payout id are unique; replays are no-ops.
//   * planInbound() is a pure read: dry-run never writes.
//   * Pool + per-wallet quota are reserved atomically when the order is created.
//   * Referral reward is booked only after the payout is confirmed, exactly once.
//   * Owner rule (acceptance round 1): an inbound transfer without a valid order, from the
//     wrong sender, for an order that is no longer payable, or with an amount different from
//     the order is NEVER auto-confirmed and NEVER auto-charged a fee. It is recorded as an
//     ANOMALY (payer, amount, refund destination) for an operator to resolve. A fee may only be
//     applied when the operator marks it USER fault AND a published fee rule is configured
//     (userFaultFeeNano); SYSTEM / UNKNOWN fault is always a full refund.
// Storage is behind a small repository interface: MemoryPresaleRepo here, D1PresaleRepo in
// d1-growth-store.mjs. Both are exercised by worker/tests.
import { isOpening, verifyOpening, mintOpenedCards } from './blind-vault.mjs';
import { hasRewardIds, BLIND_CHEST_VERSION, blindRewardAt, blindRewardForBonus, FIXED_CHEST_VERSION, LEGACY_CHEST_VERSION } from './paid-chest-rewards.mjs';
import { makeCheckoutQuote, readCheckoutQuote, checkoutSourceAvailable, chestRewardVersion } from './presale-checkout-quote.mjs';
import { addressKey, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { parseDecimalUnits, MoneyError } from './money.mjs';
import { randomHex } from './auth.mjs';
import { rankedPage } from './ranked-page.mjs';
import { ALL_CHEST_CATALOG, getChestCatalog, CHEST_MALL_NANO_TO_SKU, rollPaidChestBonusRaw } from './chest-engine.mjs';
import { CHEST_JOB_LIMIT, jobRewardVersion, reconcileExhaustedChestJob } from './chest-job-recovery.mjs';
import { maximumChestCardRequirements } from './chest-card-inventory.mjs';
import { GENESIS_BATCH_1_CAPS, QUEST_CARD_TIERS, CHEST_REFERRAL_CARD_REWARDS, normalizeTxHashKey } from './quest-card-engine.mjs';

// Draw a uniform basis point. Only tests inject a unit-interval sampler.
// Discard the partial final range of UInt32 instead of biasing the first rows.
function blindTicket(randomFn) {
  if (randomFn) {
    const sample = randomFn();
    if (!Number.isFinite(sample) || sample < 0 || sample >= 1) throw new RangeError('Invalid draw');
    return Math.floor(sample * 10_000);
  }
  const value = new Uint32Array(1);
  do { crypto.getRandomValues(value); } while (value[0] >= Math.floor(2 ** 32 / 10_000) * 10_000);
  return value[0] % 10_000;
}

// Live chain identities must encode exactly 32 bytes. Ignore neither whitespace
// nor extra Base64 characters, mixed alphabets or nonzero padding bits.
export function fullChainHash(value) {
  if (typeof value !== 'string') return null;
  if (/^(?:0x)?[a-f0-9]{64}$/i.test(value)) return value.slice(-64).toLowerCase();
  if (!/^(?:[A-Za-z0-9+/]{43}|[A-Za-z0-9_-]{43})=?$/.test(value)) return null;
  const standard = value.replace(/-/g, '+').replace(/_/g, '/').slice(0, 43) + '=';
  const bytes = atob(standard);
  if (bytes.length !== 32 || btoa(bytes) !== standard) return null;
  return Array.from(bytes, c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

// Compare a finalized ordinary transfer by its actual chain identities.
// These spellings are evidence, not permission to rewrite an old order.
export function ordinarySettlementIdentity({walletKey, payTo, sender, destination, recipient, refundTo,
  inbound, payout, receipt, completed, reviewedTarget = null}) {
  const raw = value => {
    if (typeof value !== 'string' || value !== value.trim()) return null;
    const parsed = parseTonAddress(value);
    return parsed?.workchain === 0 && !parsed.testOnly ? normalizeTonAddress(value) : null;
  };
  const payer = raw(walletKey), target = raw(payTo);
  const paid = fullChainHash(inbound), sent = fullChainHash(payout), received = fullChainHash(receipt);
  return Boolean(payer && payer === walletKey && target && payer === raw(sender) &&
    target === raw(destination) && payer === raw(recipient) &&
    (refundTo == null || raw(refundTo) === payer) &&
    (reviewedTarget == null || raw(reviewedTarget) === target) &&
    paid && sent && received && paid !== sent && paid !== received &&
    (completed ? sent !== received : sent === received));
}

// Keep the first observed key for order links and v1 payout IDs. Only hex
// is case insensitive. Legacy 0x values may omit leading zeroes.
export function inboundHashKeys(hash) {
  if (typeof hash !== 'string' || !/^(?:0x[a-f0-9]{1,64}|[a-f0-9]{64}|[a-z0-9+/_-]{43}=?)$/i.test(hash)) {
    return { exact: [hash], hex: [] };
  }
  const key = normalizeTxHashKey(hash);
  const hex = [key];
  for (let offset = 0; offset < key.length; offset++) {
    hex.push('0x' + key.slice(offset));
    if (key[offset] !== '0') break;
  }
  const base64 = btoa(String.fromCharCode(...key.match(/../g).map(byte => parseInt(byte, 16))));
  const url = base64.replace(/\+/g, '-').replace(/\//g, '_');
  const exact = [...new Set([base64, base64.slice(0, -1), url, url.slice(0, -1)])];
  return { exact, hex };
}

function inboundKey(hash) {
  return inboundHashKeys(hash).exact[0];
}

export const BRONZE_LAUNCH_SKU_ID = 'chest_bronze';
export const BRONZE_LAUNCH_ALLOWED_SKUS = Object.freeze([BRONZE_LAUNCH_SKU_ID]);

export const PRESALE_STATUS = Object.freeze({
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PAYMENT_CONFIRMED: 'PAYMENT_CONFIRMED',
  BOX_STORED: 'BOX_STORED',
  PAYOUT_PENDING: 'PAYOUT_PENDING',
  PAYOUT_SENT: 'PAYOUT_SENT',
  COMPLETED: 'COMPLETED',
  PAYOUT_RETRY: 'PAYOUT_RETRY',
  NEEDS_REVIEW: 'NEEDS_REVIEW',
  PAYMENT_EXCEPTION: 'PAYMENT_EXCEPTION', // paid, but not auto-confirmable: awaiting manual review
  REFUND_PENDING: 'REFUND_PENDING',
  REFUND_SENT: 'REFUND_SENT',
  REFUNDED: 'REFUNDED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
  // Legacy values that may exist in old rows (read-only, normalised on output).
  PENDING_TON: 'PENDING_TON',
  PAID_A9: 'PAID_A9',
  REFUNDED_FREE: 'REFUNDED_FREE',
  REFUNDED_MINUS_FEE: 'REFUNDED_MINUS_FEE',
  DUST_IGNORED: 'DUST_IGNORED',
});

/** Inbound transfers that cannot be auto-confirmed are recorded as anomalies (never auto-fee). */
export const ANOMALY_STATUS = Object.freeze({
  OPEN: 'OPEN',
  REFUND_QUEUED: 'REFUND_QUEUED',
  CLOSED_NO_REFUND: 'CLOSED_NO_REFUND',
});

/** Who caused the anomaly; decided by an operator, never inferred automatically. */
export const FAULT_PARTY = Object.freeze({ USER: 'USER', SYSTEM: 'SYSTEM', UNKNOWN: 'UNKNOWN' });

export const PAYOUT_STATUS = Object.freeze({
  PENDING: 'PENDING',
  BROADCASTING: 'BROADCASTING',
  RETRY: 'RETRY',
  SENT: 'SENT',
  CONFIRMED: 'CONFIRMED',
  NEEDS_REVIEW: 'NEEDS_REVIEW',
});

/** Statuses that hold pool + quota reservation (PENDING_PAYMENT only while not expired). */
export const RESERVING_STATUSES = Object.freeze([
  'BOX_STORED', 'PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'PAYOUT_RETRY', 'NEEDS_REVIEW', 'COMPLETED', 'PAID_A9',
]);

export const TON_NANO = 1_000_000_000n;
export const A9_RAW = 1_000_000_000n;
export const DUST_LIMIT_NANO = 100_000_000n;        // 0.1 GRAM
export const PASSIVE_FREE_MIN_NANO = 990_000_000n;  // 0.99 GRAM (legacy SKU minimum reference)
export const DELIVERY_GAS_FEE_NANO = 60_000_000n;   // 0.06 GRAM user-paid A9 on-chain delivery gas
export const REFUND_GAS_FEE_NANO = 30_000_000n;     // 0.03 GRAM user-paid on-chain refund gas (0 project gas)
export const USER_FAULT_FEE_NANO = 50_000_000n;     // 0.05 GRAM optional higher user-fault fee
export const REFERRAL_BPS = 6n;                      // 6% referral reward (percent, recalibrated in v16.1)
export const ORDER_TTL_SEC = 30 * 60;               // unpaid order holds its reservation for 30 min
export const MAX_UNPAID_ORDERS_PER_WALLET = 3;
export const MAX_PAYOUT_ATTEMPTS = 5;
export const PAYOUT_RETRY_BASE_SEC = 30;
export const STALE_BROADCAST_SEC = 240;
export const UNCONFIRMED_REVIEW_SEC = 3600;
export const JETTON_TRANSFER_GAS_NANO = '50000000';
export const DEFAULT_REFUND_RESERVE_BUFFER_NANO = 100_000_000n;
export const DEFAULT_MIN_GRAM_FLOOR_NANO = 100_000_000n;
// 未付款订单过期后仍保留迟到付款保护窗口（默认 1 小时），防止超时即误释放仍有迟到入账风险的准备金。
export const LATE_PAYMENT_RESERVE_GRACE_SEC = 3600;

/** Structural guard for a receipt produced by the trusted TON reader, not by any request body. */
// A positive status cannot override contradictory transport or coverage evidence.
export function conflictingScan(result) {
  return !result || Boolean(result.rpcError || result.error || result.scanIncomplete || result.truncated ||
    result.hasUnfinalized || result.reachedCursor===false || result.canAdvanceCursor===false ||
    result.scanComplete===false || result.ambiguous || result.emulated || result.trace_incomplete) ||
    ['scanComplete','scanIncomplete','truncated','hasUnfinalized','reachedCursor','canAdvanceCursor']
      .some(k=>result[k]!==undefined && typeof result[k]!=='boolean');
}

export function validA9Receipt(receipt, recipientHash, payout) {
  const hash = /^[a-f0-9]{64}$/;
  const wallet = /^0:[a-f0-9]{64}$/;
  if (!receipt || !payout || !['-3', '-239'].includes(receipt.chainId)
      || ![receipt.master, receipt.senderOwner, receipt.recipientOwner, receipt.senderWallet, receipt.recipientWallet]
        .every((value) => typeof value === 'string' && wallet.test(value))
      || ![receipt.senderTxHash, receipt.recipientTxHash, receipt.messageHash]
        .every((value) => typeof value === 'string' && hash.test(value))
      || new Set([receipt.senderTxHash, receipt.recipientTxHash, receipt.messageHash]).size !== 3
      || [receipt.senderTxHash, receipt.recipientTxHash, receipt.messageHash].includes(fullChainHash(payout.inboundTxHash))
      || receipt.recipientTxHash !== recipientHash || receipt.recipientOwner !== addressKey(payout.recipient)
      || !/^[1-9][0-9]*$/.test(receipt.amountRaw || '') || receipt.amountRaw !== String(payout.amount)
      || !/^(?:0|[1-9][0-9]{0,19})$/.test(receipt.queryId || '')) return false;
  return typeof receipt.queryId === 'string' && BigInt(receipt.queryId) < (1n << 64n);
}

export class PresaleError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// A terminal status alone does not prove late payment / refund reconciliation.
export async function isDirectClosed(order, repo) {
  return order.checkoutQuoteVersion === 3 && ['EXPIRED','CANCELLED','REFUNDED'].includes(order.status)
    && (await repo?.directClosed?.(order.orderId)) === true;
}

async function idempotentOrderId(walletKey, key) {
  if (key === null || key === undefined) return null;
  // 统一契约：长度 8–128，字符集 [A-Za-z0-9._:-]（前后端共用前端 js/data.js 的校验）。
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(String(key))) {
    throw new PresaleError('BAD_IDEMPOTENCY_KEY', 'idempotency key must be 8 to 128 characters from [A-Za-z0-9._:-]');
  }
  const bytes = new TextEncoder().encode(`a9-presale-v1\n${walletKey}\n${key}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function payoutRetryDelaySec(attempts) {
  return PAYOUT_RETRY_BASE_SEC * (2 ** Math.min(4, Math.max(0, Number(attempts || 1) - 1)));
}

export const DEFAULT_INVENTORY_MAX_STALE_SEC = 120;

/**
 * Validate fresh on-chain hot-wallet inventory snapshots before accepting new mall orders.
 * Enforces network, jettonMaster, walletAddress, freshness, and non-negative integer balance.
 */
export function validateInventorySnapshot(
  snapshot,
  {
    nowSec = Math.floor(Date.now() / 1000),
    maxStaleSec = DEFAULT_INVENTORY_MAX_STALE_SEC,
    expectedNetwork = null,
    expectedJettonMaster = null,
    expectedPresaleWallet = null,
    expectedPromoWallet = null,
    needPromo = false,
    requireGramBalance = false,
  } = {},
) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new PresaleError('INVENTORY_SNAPSHOT_UNAVAILABLE', 'fresh hot-wallet inventory snapshot is required to accept new orders');
  }
  const checkOne = (label, item, expectedWallet) => {
    if (!item || typeof item !== 'object') {
      throw new PresaleError('INVENTORY_SNAPSHOT_UNAVAILABLE', `${label} hot-wallet inventory snapshot missing`);
    }
    if (item.ok === false) {
      throw new PresaleError(
        label === 'promo' ? 'PROMO_WALLET_LOW_INVENTORY' : 'HOT_WALLET_LOW_INVENTORY',
        `${label} hot-wallet inventory unhealthy: ${item.reason || 'LOW_INVENTORY'}`,
      );
    }
    const fetchedAt = Number(item.fetchedAt ?? item.fetched_at ?? 0);
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0 || nowSec - fetchedAt > maxStaleSec || fetchedAt > nowSec + 60) {
      throw new PresaleError(
        'INVENTORY_SNAPSHOT_STALE',
        `${label} hot-wallet inventory snapshot is stale or missing timestamp`,
      );
    }
    if (expectedNetwork) {
      const snapNet = String(item.network || '').trim().toLowerCase();
      if (!snapNet || snapNet !== String(expectedNetwork).trim().toLowerCase()) {
        throw new PresaleError(
          'INVENTORY_SNAPSHOT_MISMATCH',
          `${label} hot-wallet snapshot network (${snapNet || 'missing'}) does not match ${expectedNetwork}`,
        );
      }
    }
    if (expectedJettonMaster) {
      const snapMaster = String(item.jettonMaster || '').trim();
      if (!snapMaster || addressKey(snapMaster) !== addressKey(expectedJettonMaster)) {
        throw new PresaleError(
          'INVENTORY_SNAPSHOT_MISMATCH',
          `${label} hot-wallet snapshot jettonMaster does not match expected master`,
        );
      }
    }
    if (expectedWallet) {
      const snapWallet = String(item.walletAddress || '').trim();
      if (!snapWallet || addressKey(snapWallet) !== addressKey(expectedWallet)) {
        throw new PresaleError(
          'INVENTORY_SNAPSHOT_MISMATCH',
          `${label} hot-wallet snapshot walletAddress does not match expected hot wallet`,
        );
      }
    }
    const rawStr = String(item.a9Raw ?? item.a9BalanceRaw ?? '').trim();
    if (!/^\d+$/.test(rawStr)) {
      throw new PresaleError('INVENTORY_SNAPSHOT_UNAVAILABLE', `${label} hot-wallet snapshot missing valid a9Raw balance`);
    }
    const jettonWallet = addressKey(item.jettonWallet);
    const walletLt = /^0:[0-9a-f]{64}$/.test(jettonWallet || '')
      && /^[1-9]\d{0,19}$/.test(typeof item.walletLt === 'string' ? item.walletLt : '')
      ? item.walletLt
      : null;
    // 严格区分链上总余额（gramNano）与已扣除现有责任后的净余额（gramAvailableNano），防止双重扣减。
    const rawGramTotal = item.gramNano;
    let gramNano = null;
    if (rawGramTotal !== undefined && rawGramTotal !== null && String(rawGramTotal).trim() !== '') {
      const totalStr = String(rawGramTotal).trim();
      if (!/^\d+$/.test(totalStr)) {
        throw new PresaleError('INVENTORY_SNAPSHOT_UNAVAILABLE', `${label} hot-wallet snapshot invalid gramNano balance`);
      }
      gramNano = BigInt(totalStr);
    }
    const rawGramAvail = item.gramAvailableNano;
    let gramAvailableNano = null;
    if (rawGramAvail !== undefined && rawGramAvail !== null && String(rawGramAvail).trim() !== '') {
      const gramStr = String(rawGramAvail).trim();
      if (!/^\d+$/.test(gramStr)) {
        throw new PresaleError('INVENTORY_SNAPSHOT_UNAVAILABLE', `${label} hot-wallet snapshot invalid gramAvailableNano balance`);
      }
      gramAvailableNano = BigInt(gramStr);
    }
    if (requireGramBalance && gramNano === null && gramAvailableNano === null) {
      throw new PresaleError('INVENTORY_SNAPSHOT_UNAVAILABLE', `${label} hot-wallet snapshot missing GRAM balance`);
    }
    const gramCapNano = gramNano !== null ? gramNano : gramAvailableNano;
    const gramBalanceBasis = gramNano !== null ? 'total' : (gramAvailableNano !== null ? 'net_fallback' : null);
    return {
      network: item.network ? String(item.network).trim().toLowerCase() : null,
      jettonMaster: item.jettonMaster ? String(item.jettonMaster).trim() : null,
      walletAddress: item.walletAddress ? String(item.walletAddress).trim() : null,
      fetchedAt,
      jettonWallet,
      walletLt,
      a9Raw: BigInt(rawStr),
      gramNano,
      gramAvailableNano,
      gramCapNano,
      gramBalanceBasis,
    };
  };

  const presale = checkOne('presale', snapshot.presale, expectedPresaleWallet);
  const promo = null;
  return { presale, promo };
}

/** Map legacy row statuses to the new state machine for display / logic. */
export function normalizeOrderStatus(status, payoutTxHash = null) {
  switch (status) {
    case 'PENDING_TON': return PRESALE_STATUS.PENDING_PAYMENT;
    // Old engine wrote PAID_A9 before broadcasting: with a payout hash it was at most "sent".
    case 'PAID_A9': return payoutTxHash ? PRESALE_STATUS.PAYOUT_SENT : PRESALE_STATUS.NEEDS_REVIEW;
    case 'REFUNDED_FREE':
    case 'REFUNDED_MINUS_FEE': return PRESALE_STATUS.REFUNDED;
    default: return status;
  }
}

function toUnits(v, field) {
  try {
    return parseDecimalUnits(v, 9);
  } catch (e) {
    if (e instanceof MoneyError) throw new PresaleError('BAD_CONFIG', `${field}: ${e.message}`);
    throw e;
  }
}

function newQueryId() {
  const n = BigInt(`0x${randomHex(8)}`) & 0x7fffffffffffffffn;
  return (n > 0n ? n : 1n).toString();
}

/**
 * 基于 kind、orderId、inboundTxHash 与 attempt (1..MAX_PAYOUT_ATTEMPTS) 确定性派生 63-bit 非零正整数 queryId。
 * - 同一出账的不同重试 attempt 互不相同，隔离历史失败尝试；
 * - 灾备快照回滚后无需本地状态即可复算全部候选 queryId 与 refund:<queryId> 备注，杜绝二次发币/二次退款。
 */
export async function derivePayoutQueryId({ kind = 'A9', orderId = null, inboundTxHash = null, attempt = 1 } = {}) {
  const normKind = String(kind || 'A9').trim().toUpperCase();
  const normOrder = String(orderId || '').trim();
  const normInbound = String(inboundTxHash || '').trim().toLowerCase();
  const normAttempt = Math.max(1, Math.floor(Number(attempt) || 1));
  const seed = `a9-payout-qid-v1|${normKind}|${normOrder}|${normInbound}|${normAttempt}`;
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed)));
  let acc = 0n;
  for (let i = 0; i < 8; i += 1) {
    acc = (acc << 8n) | BigInt(digest[i]);
  }
  const masked = acc & 0x7fffffffffffffffn;
  return (masked > 0n ? masked : 1n).toString();
}

export async function derivePayoutCandidateQueryIds(payout, maxAttempts = MAX_PAYOUT_ATTEMPTS) {
  const out = [];
  const attemptByQueryId = new Map();
  const push = (qid, attemptNo = 0) => {
    const clean = qid !== undefined && qid !== null ? String(qid).trim() : '';
    if (!clean) return;
    if (!attemptByQueryId.has(clean)) {
      out.push(clean);
      attemptByQueryId.set(clean, attemptNo);
    } else if (attemptNo > 0 && (attemptByQueryId.get(clean) || 0) === 0) {
      attemptByQueryId.set(clean, attemptNo);
    }
  };
  push(payout?.queryId, Number(payout?.attempts || 0));
  const hasIdentity = Boolean(
    String(payout?.orderId || '').trim() || String(payout?.inboundTxHash || '').trim(),
  );
  if (hasIdentity) {
    const cap = Math.max(1, Math.min(20, Math.floor(Number(maxAttempts) || MAX_PAYOUT_ATTEMPTS)));
    // A restore may predate the inbound row. Scan all historical v1 seeds
    // before treating a missing receipt as permission to broadcast.
    const { exact, hex } = inboundHashKeys(payout.inboundTxHash);
    const seeds = new Set([payout.inboundTxHash, ...exact, ...hex].map(h => String(h || '').toLowerCase()));
    for (const inboundTxHash of seeds) {
      for (let attempt = 1; attempt <= cap; attempt += 1) {
        push(await derivePayoutQueryId({ kind: payout.kind, orderId: payout.orderId, inboundTxHash, attempt }), attempt);
      }
    }
  }
  return { queryIds: out, attemptByQueryId };
}

export async function retryPaidChestCardJobs({ db, questCardEngine, nowSec, onlyOrderId = null, limit = 10, ownerId = null, leaseTtlSec = 120 }) {
  const workerOwner = String(ownerId || `chest_${randomHex(6)}`).trim();
  const leaseUntil = Number(nowSec) + Math.max(15, Number(leaseTtlSec || 120));
  const result = await db.prepare(
    `SELECT jobs.order_id, jobs.completed_at, jobs.attempts, orders.tg_user_id, orders.wallet_key,
            orders.wallet_address, orders.sku_id, orders.ton_nano, orders.a9_amount_raw, orders.bonus_a9_raw, orders.bonus_rolled,
            orders.open_mode, orders.memo, orders.created_at, orders.expires_at, orders.checkout_quote_json
     FROM quest_card_chest_jobs jobs LEFT JOIN presale_orders orders USING (order_id)
     WHERE jobs.status = 'PENDING' AND jobs.next_attempt_at <= ?
       AND (jobs.lease_until IS NULL OR jobs.lease_until < ?)
       AND (orders.status IN ('COMPLETED','BOX_STORED') OR jobs.attempts >= ${CHEST_JOB_LIMIT})
       ${onlyOrderId === null ? '' : 'AND jobs.order_id = ?'}
     ORDER BY jobs.next_attempt_at, jobs.order_id LIMIT ?`,
  ).bind(nowSec, nowSec, ...(onlyOrderId === null ? [] : [onlyOrderId]), Math.min(50, Math.max(1, Math.floor(Number(limit) || 10)))).all();
  for (const job of result?.results || []) {
    if (onlyOrderId !== null && job.order_id !== onlyOrderId) continue;
    if (Number(job.attempts) >= CHEST_JOB_LIMIT) {
      if (/"quantity"\s*:/.test(job.checkout_quote_json || '')) {
        // The last worker may have died after all card commits. Never generate
        // slots or mint from an exhausted job, even when one item is missing.
        let complete = false;
        try {
          if (jobRewardVersion(job) === BLIND_CHEST_VERSION) {
            await mintOpenedCards(db,null,job,nowSec,{auditOnly:true});
            complete = true;
          }
        } catch (error) {
          if (error.code !== 'CHEST_RECONCILIATION_REQUIRED') throw error;
        }
        await db.prepare(`UPDATE quest_card_chest_jobs SET status=CASE WHEN ?=1
            AND EXISTS (SELECT 1 FROM presale_box_items WHERE order_id=? AND cards_delivered_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM presale_box_items i JOIN presale_box_openings b USING(opening_id)
              WHERE i.order_id=? AND b.recipient_tx_hash IS NOT NULL AND i.cards_delivered_at IS NULL)
            THEN 'DONE' ELSE 'NEEDS_REVIEW' END,
            lease_owner=NULL,lease_until=NULL,last_error=?
          WHERE order_id=? AND status='PENDING' AND attempts=? AND next_attempt_at<=?
            AND (lease_until IS NULL OR lease_until<?)`)
          .bind(+complete,job.order_id,job.order_id,complete?null:'CHEST_RECONCILIATION_REQUIRED',
            job.order_id,job.attempts,nowSec,nowSec).run();
        continue;
      }
      await reconcileExhaustedChestJob(db, job, nowSec);
      continue;
    }
    const claimRes = await db.prepare(
      `UPDATE quest_card_chest_jobs
       SET lease_owner = ?, lease_until = ?, attempts = attempts + 1
       WHERE order_id = ? AND status = 'PENDING'
         AND NOT EXISTS (SELECT 1 FROM chain_scan_cursors WHERE wallet_address GLOB 'v2-gap:*')
         AND attempts = ? AND (lease_until IS NULL OR lease_until < ?)`,
    ).bind(workerOwner, leaseUntil, job.order_id, Number(job.attempts || 0), nowSec).run();
    if (Number(claimRes?.meta?.changes ?? claimRes?.changes ?? 0) !== 1) continue;

    const attemptNo = Number(job.attempts || 0) + 1;
    const vaultJob = /"quantity"\s*:/.test(job.checkout_quote_json || '');
    let status = 'DONE';
    let errorCode = null;
    try {
      const version = jobRewardVersion(job);
      if (!version) throw new PresaleError('CHEST_RECONCILIATION_REQUIRED', '订单赠卡凭据待核实', 409);
      let roundId = 0, inFirst6h = false;
      if (version === LEGACY_CHEST_VERSION) {
        // Only historical bonus draws depend on the round at completion.
        const round = await db.prepare(
          `SELECT round_id, stake_open_at, stake_close_at, early_window_seconds FROM rounds_cache
           WHERE stake_open_at > 0 AND stake_open_at <= ?
           ORDER BY stake_open_at DESC, round_id DESC LIMIT 1`,
        ).bind(job.completed_at).first();
        roundId = round ? Number(round.round_id) : 0;
        inFirst6h = !!round && job.completed_at < Math.min(round.stake_close_at, round.stake_open_at + round.early_window_seconds);
      }
      if (version === BLIND_CHEST_VERSION && JSON.parse(job.checkout_quote_json).quantity)
        await mintOpenedCards(db,questCardEngine,job,nowSec);
      else await questCardEngine.mintChestCards({
        userId: job.tg_user_id || job.wallet_key,
        walletAddress: job.wallet_address,
        skuId: job.sku_id,
        orderId: job.order_id,
        chestRewardVersion: version,
        bonusA9Raw: job.bonus_a9_raw,
        requireReservation: true,
        roundId,
        inFirst6h,
      }, nowSec);
    } catch (error) {
      errorCode = error?.code || 'CHEST_JOB_ERROR';
      if (['CHEST_RECONCILIATION_REQUIRED', 'UNKNOWN_SKU'].includes(errorCode)) {
        status = 'NEEDS_REVIEW';
      } else if (attemptNo >= CHEST_JOB_LIMIT) {
        status = 'DEAD_LETTER';
      } else {
        status = 'PENDING';
      }
    }
    const retryDelaySec = attemptNo <= 1 ? 60 : Math.min(960, 60 * (2 ** Math.min(4, attemptNo - 1)));
    const deadAt = status === 'DEAD_LETTER' ? nowSec : null;
    await db.prepare(
      `UPDATE quest_card_chest_jobs
       SET status = ${vaultJob && status === 'DONE' ? `CASE WHEN EXISTS(
           SELECT 1 FROM presale_box_items i JOIN presale_box_openings b USING(opening_id)
           WHERE i.order_id=quest_card_chest_jobs.order_id AND b.recipient_tx_hash IS NOT NULL
             AND i.cards_delivered_at IS NULL) THEN 'PENDING' ELSE ? END, attempts=0` : '?'},
           last_error = ?, next_attempt_at = ?, lease_owner = NULL, lease_until = NULL,
           dead_lettered_at = COALESCE(?, dead_lettered_at)
       WHERE order_id = ? AND status = 'PENDING' AND lease_owner = ? AND attempts = ? AND lease_until = ?`,
    ).bind(status, errorCode, status === 'PENDING' ? nowSec + retryDelaySec : nowSec, deadAt, job.order_id, workerOwner, attemptNo, leaseUntil).run();
  }
}

export async function retryPromoCardJobs({ questCardEngine, identityStore = null, broadcaster = null, nowSec, limit = 20 }) {
  if (!questCardEngine || typeof questCardEngine.processPendingPromoJobs !== 'function') {
    return { completed: 0, review: 0, exhausted: 0, skipped: 0 };
  }
  return questCardEngine.processPendingPromoJobs({ nowSec, limit, identityStore, broadcaster });
}

export class PresaleEngine {
  constructor({
    repo,
    hotWalletAddress,
    // Owner decision (2026-12-18): new chest-sales GRAM must be paid to
    // teamWallet. The hot wallet keeps fulfilment/refund gas duties. Explicit
    // production wiring passes teamWallet here; omitting it keeps the legacy
    // hot-wallet sales behaviour for isolated callers/tests.
    saleWalletAddress = null,
    internalTopupSenders = null,
    promoHotWalletAddress = null,
    network = null,
    jettonMasterAddress = null,
    inventoryMaxStaleSec = DEFAULT_INVENTORY_MAX_STALE_SEC,
    requireInventorySnapshot = false,
    gramReserveMode = 'strict',
    rateA9PerTon = 2002n,
    minOrderTon = 5n,
    maxOrderTon = 500n,
    defaultQuotaTon = null,
    totalCapA9Raw,
    open = false,
    bronzeLaunchOnly = false,
    chestRewardVersion: rewardVersion = FIXED_CHEST_VERSION, realmEdition,
    promoEngine = null,
    socialStore = null,
    identityStore = null,
    chestEngine = null,
    questCardEngine = null,
    getCurrentRoundMeta = null,
    enforceCardVerified = false,
    requireRunnerLease = false,
    broadcaster = null,
    budgetLedger = null,
    randomFn = null,
    orderTtlSec = ORDER_TTL_SEC,
    deliveryFeeNano = DELIVERY_GAS_FEE_NANO,
    refundFeeNano = REFUND_GAS_FEE_NANO,
    userFaultFeeNano = null, // optional higher user-fault fee in GRAM nano (minimum refund gas fee always applies)
  } = {}) {
    if (!repo) throw new PresaleError('CONFIG_MISSING', 'presale repository required');
    if (!hotWalletAddress) throw new PresaleError('CONFIG_MISSING', 'presale hotWalletAddress required');
    this.repo = repo;
    this.hotWalletAddress = hotWalletAddress;
    this._configuredSaleWalletAddress = saleWalletAddress || null;
    this.internalTopupSenders = new Set(internalTopupSenders);
    this.promoHotWalletAddress = promoHotWalletAddress || promoEngine?.hotWalletAddress || null;
    this.network = network ? String(network).trim().toLowerCase() : null;
    this.jettonMasterAddress = jettonMasterAddress ? String(jettonMasterAddress).trim() : null;
    this.inventoryMaxStaleSec = Math.max(30, Number(inventoryMaxStaleSec || DEFAULT_INVENTORY_MAX_STALE_SEC));
    if (!['strict', 'gas-only'].includes(gramReserveMode)) throw new PresaleError('BAD_RESERVE_MODE', 'Invalid GRAM reserve mode');
    this.gasOnly = gramReserveMode === 'gas-only';
    this.requireInventorySnapshot = this.gasOnly || Boolean(requireInventorySnapshot);
    this.rateA9PerTon = BigInt(rateA9PerTon);
    this.chestRewardVersion = rewardVersion;
    this.catalog = getChestCatalog(rewardVersion,realmEdition);
    this.launchSkuId = Object.keys(this.catalog)[0];
    this.minOrderNano = toUnits(minOrderTon, 'minOrderTon');
    this.maxOrderNano = toUnits(maxOrderTon, 'maxOrderTon');
    if (rewardVersion === BLIND_CHEST_VERSION) {
      const prices = Object.values(this.catalog).map(pack => BigInt(pack.priceNano));
      this.minOrderNano = prices[0];
      this.maxOrderNano = prices.at(-1) * 10n;
    }
    this.defaultQuotaNano = (defaultQuotaTon === null || defaultQuotaTon === undefined || defaultQuotaTon === '' || defaultQuotaTon === 'unlimited' || Number(defaultQuotaTon) === 0)
      ? null
      : toUnits(defaultQuotaTon, 'defaultQuotaTon');
    this.totalCapA9Raw = BigInt(totalCapA9Raw ?? (realmEdition==='f40'?370_000_000n:200_000_000n)*A9_RAW);
    this.open = Boolean(open);
    this.bronzeLaunchOnly = Boolean(bronzeLaunchOnly);
    this.promoEngine = promoEngine;
    this.socialStore = socialStore;
    this.identityStore = identityStore;
    this.chestEngine = chestEngine;
    this.questCardEngine = questCardEngine;
    this.getCurrentRoundMeta = getCurrentRoundMeta;
    this.enforceCardVerified = Boolean(enforceCardVerified);
    this.requireRunnerLease = Boolean(requireRunnerLease);
    this.instanceId = `runner_${randomHex(6)}`;
    this.mintedChestOrderIds = new Set();
    this.broadcaster = broadcaster;
    this.budgetLedger = budgetLedger;
    this.randomFn = randomFn;
    this.orderTtlSec = orderTtlSec;
    this.deliveryFeeNano = BigInt(deliveryFeeNano ?? DELIVERY_GAS_FEE_NANO);
    this.refundFeeNano = BigInt(refundFeeNano ?? REFUND_GAS_FEE_NANO);
    this.userFaultFeeNano = userFaultFeeNano === null || userFaultFeeNano === undefined || userFaultFeeNano === '' ? null : BigInt(userFaultFeeNano);
    this.userQuotaNano = new Map(); // walletKey -> bigint (ops override, memory only)
  }

  /** New-order sales recipient. Falls back to the hot wallet only for legacy callers. */
  get saleWalletAddress() {
    return this._configuredSaleWalletAddress || this.hotWalletAddress;
  }

  get saleWalletIsLegacyHotWallet() {
    return addressKey(this.saleWalletAddress) === addressKey(this.hotWalletAddress);
  }

  /** Exact total from the stored checkout quote; no evidence means no amount to request. */
  expectedPayNano(order) {
    const quote = readCheckoutQuote(order);
    return quote ? BigInt(quote.payTonNano) : null;
  }

  /** Exact A9 raw for an amount of GRAM nano at the fixed protocol rate (no randomness, no bonus). */
  quoteA9Raw(tonNano) {
    return (BigInt(tonNano) * this.rateA9PerTon * A9_RAW) / TON_NANO;
  }

  setUserQuotaTon(walletAddress, quotaTon) {
    this.userQuotaNano.set(addressKey(walletAddress), toUnits(quotaTon, 'quotaTon'));
  }

  _quotaFor(walletKey) {
    return this.userQuotaNano.get(walletKey) ?? this.defaultQuotaNano;
  }

  async getQuota(walletAddress, nowSec = Math.floor(Date.now() / 1000)) {
    const key = addressKey(walletAddress);
    const { reservedA9Raw, userReservedNano } = await this.repo.sumReserved(nowSec, key);
    const unlocked = this._quotaFor(key);
    const unlimitedQuota = unlocked === null || unlocked === undefined;
    const avail = unlimitedQuota ? null : (unlocked > userReservedNano ? unlocked - userReservedNano : 0n);
    const remPool = this.totalCapA9Raw > reservedA9Raw ? this.totalCapA9Raw - reservedA9Raw : 0n;
    return {
      walletAddress,
      pricingModel: 'CHEST_MALL_SKUS',
      open: this.open,
      soldOut: remPool === 0n,
      unlimitedQuota,
      remainingPoolA9Raw: remPool.toString(),
      unlockedQuotaNano: unlimitedQuota ? null : unlocked.toString(),
      usedQuotaNano: userReservedNano.toString(),
      availQuotaNano: unlimitedQuota ? null : avail.toString(),
      minOrderNano: this.minOrderNano.toString(),
      maxOrderNano: this.maxOrderNano.toString(),
      deliveryFeeNano: this.deliveryFeeNano.toString(),
      refundFeeNano: this.refundFeeNano.toString(),
      // Legacy integer fields kept for existing UI (whole GRAM, truncated).
      unlockedQuotaTon: unlimitedQuota ? null : Number(unlocked / TON_NANO),
      usedQuotaTon: Number(userReservedNano / TON_NANO),
      availQuotaTon: unlimitedQuota ? null : Number(avail / TON_NANO),
      minOrderTon: Number(this.minOrderNano / TON_NANO),
      maxOrderTon: Number(this.maxOrderNano / TON_NANO),
      payTo: this.saleWalletAddress,
    };
  }

  /** Create an order and atomically reserve pool, wallet quota, max bonus + 6% referral budget, and hot-wallet inventory. */
  async createOrderIntent(
    walletAddress,
    tonAmount,
    nowSec = Math.floor(Date.now() / 1000),
    { referrerId = null, tgUserId = null, skuId = null, openMode = 'INSTANT', inventorySnapshot = null, idempotencyKey = null, direct = false, directSession = null, guardOrdinary = false, quantity, poolRevision } = {},
  ) {
    if (!walletAddress) throw new PresaleError('BAD_WALLET', 'walletAddress required');
    if (!this.open) throw new PresaleError('PRESALE_CLOSED', 'presale is closed');

    const normMode = String(openMode || 'INSTANT').toUpperCase();
    if (normMode !== 'INSTANT' && normMode !== 'BOOST') {
      throw new PresaleError('BAD_OPEN_MODE', 'openMode must be INSTANT or BOOST');
    }
    const blind = this.chestRewardVersion === BLIND_CHEST_VERSION;
    if ((quantity === undefined && hasRewardIds(String(skuId).trim())) ||
        (quantity !== undefined && (!blind || !Number.isInteger(quantity) || quantity < 1 || quantity > 10)))
      throw new PresaleError('INVALID_BOX_QUANTITY', '每单可选同档 1–10 个', 400);
    const count = BigInt(quantity ?? 1);
    if (blind && normMode !== 'INSTANT') throw new PresaleError('OPEN_MODE_NOT_OPEN', '请选择普通购买模式');
    if (blind && !String(skuId || '').trim()) throw new PresaleError('SKU_REQUIRED', '请选择秘境档位');
    if (this.bronzeLaunchOnly) {
      if (normMode !== 'INSTANT') {
        throw new PresaleError('OPEN_MODE_NOT_OPEN', '青铜首发仅支持 INSTANT 模式');
      }
      const launchSkuId = skuId === null || skuId === undefined ? '' : String(skuId).trim();
      if (!launchSkuId || launchSkuId !== this.launchSkuId) {
        throw new PresaleError('SKU_NOT_OPEN', `首发仅开放 ${this.launchSkuId}`);
      }
    }

    let tonNano;
    let resolvedSkuId = skuId ? String(skuId).trim() : null;
    let resolvedPack = null;
    if (resolvedSkuId) {
      const pack = Object.hasOwn(this.catalog, resolvedSkuId) ? this.catalog[resolvedSkuId] : null;
      if (!pack) throw new PresaleError('UNKNOWN_SKU', `unknown chest SKU: ${resolvedSkuId}`);
      resolvedPack = pack;
      tonNano = BigInt(pack.priceNano) * count;
      if (tonAmount !== undefined && tonAmount !== null && tonAmount !== '') {
        let parsed;
        try {
          parsed = parseDecimalUnits(tonAmount, 9);
        } catch (e) {
          throw new PresaleError('BAD_AMOUNT', e.message);
        }
        if (parsed !== tonNano) {
          throw new PresaleError('BAD_AMOUNT', 'tonAmount does not match chest SKU price');
        }
      }
    } else {
      if (tonAmount === undefined || tonAmount === null || tonAmount === '') {
        throw new PresaleError('SKU_REQUIRED', 'skuId is required; only the 6 valid Chest Mall SKUs are accepted');
      }
      try {
        tonNano = parseDecimalUnits(tonAmount, 9);
      } catch (e) {
        throw new PresaleError('BAD_AMOUNT', e.message);
      }
      const matchedSku = CHEST_MALL_NANO_TO_SKU[tonNano.toString()] || null;
      if (!matchedSku) {
        throw new PresaleError('UNKNOWN_SKU', 'only the 6 valid Chest Mall SKUs are accepted; legacy fixed-rate orders are disabled');
      }
      resolvedSkuId = matchedSku;
      resolvedPack = this.catalog[matchedSku];
    }
    const walletKey = addressKey(walletAddress);
    const a9AmountRaw = BigInt(resolvedPack.baseA9Raw) * count;
    const cleanRef = referrerId && addressKey(referrerId) !== walletKey && String(referrerId).trim() !== String(tgUserId || '')
      ? String(referrerId).trim()
      : null;
    const reservedBonusRaw = BigInt(resolvedPack.maxBoostA9Raw || '0') * count;
    const reservedReferralRaw = 0n;
    const refCardSpecs = cleanRef ? (CHEST_REFERRAL_CARD_REWARDS[resolvedSkuId] || []) : [];
    const promoCardTier = refCardSpecs[0]?.tier || null;
    const promoCardCount = (refCardSpecs[0]?.count || 0) * Number(count);

    const stableOrderId = await idempotentOrderId(walletKey, idempotencyKey);
    if (guardOrdinary && typeof this.repo.createOrderAtomic !== 'function')
      throw new PresaleError('DIRECT_ORDER_UNRESOLVED','Atomic checkout unavailable');
    if (direct && (!stableOrderId || !this.repo.db || !this.repo.createOrderAtomic))
      throw new PresaleError('DIRECT_ORDER_UNRESOLVED','Atomic checkout unavailable');
    const existingOrder = async () => {
      if (!stableOrderId) return null;
      const existing = await this.repo.getOrder(stableOrderId, { includeCardDelivery: quantity !== undefined });
      if (!existing) return null;
      if (existing.walletKey !== walletKey || existing.skuId !== resolvedSkuId ||
          (quantity !== undefined && existing.tgUserId !== String(tgUserId)) ||
          readCheckoutQuote(existing)?.quantity !== quantity || existing.openMode !== normMode || BigInt(existing.tonNano) !== tonNano ||
          String(existing.referrerId || '') !== String(cleanRef || '')) {
        throw new PresaleError('IDEMPOTENCY_CONFLICT', 'idempotency key was already used with different order details');
      }
      const reservation = typeof this.repo.getReservation === 'function' ? await this.repo.getReservation(stableOrderId) : null;
      return this.replayOrder(existing, reservation, direct);
    };
    const prior = await existingOrder();
    if (prior) return prior;
    if (blind && (!this.budgetLedger || typeof this.repo.createOrderAtomic !== 'function' ||
        typeof this.repo.queuePayoutAtomic !== 'function')) {
      throw new PresaleError('BUDGET_LEDGER_REQUIRED', '秘境加赠预算暂不可用', 503);
    }

    let validatedSnap = null;
    if (inventorySnapshot !== null && inventorySnapshot !== undefined) {
      validatedSnap = validateInventorySnapshot(inventorySnapshot, {
        nowSec,
        maxStaleSec: this.inventoryMaxStaleSec,
        expectedNetwork: this.network,
        expectedJettonMaster: this.jettonMasterAddress,
        expectedPresaleWallet: this.hotWalletAddress,
        needPromo: false,
        requireGramBalance: this.requireInventorySnapshot,
      });
    } else if (this.requireInventorySnapshot) {
      throw new PresaleError('INVENTORY_SNAPSHOT_UNAVAILABLE', 'fresh hot-wallet inventory snapshot is required to accept new orders');
    }

    // The signing review and delivery endpoints require a 32-hex reference.
    const orderId = stableOrderId || randomHex(blind ? 16 : 6);
    const order = {
      orderId,
      walletAddress,
      walletKey,
      tgUserId: tgUserId ? String(tgUserId) : null,
      referrerId: cleanRef,
      skuId: resolvedSkuId,
      openMode: normMode,
      tonNano,
      a9AmountRaw,
      bonusA9Raw: 0n,
      bonusRolled: false,
      memo: `buy:${orderId}`,
      status: PRESALE_STATUS.PENDING_PAYMENT,
      inboundTxHash: null,
      payoutTxHash: null,
      refundTonNano: 0n,
      refundReason: null,
      lastError: null,
      expiresAt: nowSec + this.orderTtlSec,
      createdAt: nowSec,
      updatedAt: nowSec,
    };
    if (quantity !== undefined) order.quantity = quantity;
    order.direct = direct;
    if(POOL_SKUS.includes(order.skuId)){
      if(!this.repo.sealOnce||!Number.isSafeInteger(poolRevision)||poolRevision<0)
        throw new PresaleError('POOL_CHANGED','请刷新奖池后重新确认',409);
      order.poolRevision=poolRevision;
    }
    try { order.checkoutQuoteJson = makeCheckoutQuote(order, this); }
    catch { throw new PresaleError('INVALID_CHECKOUT_QUOTE', '订单报价暂不可用，请稍后重试', 503); }
    const reservation = {
      orderId,
      skuId: resolvedSkuId,
      baseA9Raw: a9AmountRaw,
      reservedBonusRaw,
      settledBonusRaw: 0n,
      releasedBonusRaw: 0n,
      reservedReferralRaw,
      referralBps: 0,
      maxBoostBps: Number(resolvedPack.maxBoostBps || 0),
      bonusStatus: reservedBonusRaw > 0n ? 'RESERVED' : 'SETTLED',
      referralStatus: 'NONE',
      promoCardTier,
      promoCardCount,
      promoCardStatus: promoCardCount > 0 ? 'RESERVED' : 'NONE',
      status: 'ACTIVE',
      legacyBackfilled: false,
      snapshotNetwork: validatedSnap?.presale?.network || null,
      snapshotJettonMaster: validatedSnap?.presale?.jettonMaster || null,
      snapshotPresaleWallet: validatedSnap?.presale?.walletAddress || null,
      snapshotPromoWallet: null,
      snapshotAt: validatedSnap?.presale?.fetchedAt || null,
      createdAt: nowSec,
      updatedAt: nowSec,
    };

    if (direct) order.directSession = directSession;
    const startProof = direct ? randomHex(32) : null;
    if (direct) {
      const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(startProof));
      order.directProof = Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
    }
    const walletQuota = this._quotaFor(walletKey);
    if (typeof this.repo.createOrderAtomic === 'function') {
      const outcome = await this.repo.createOrderAtomic(order, reservation, {
        guardOrdinary,
        requireHeartbeat: this.requireInventorySnapshot,
        capA9Raw: this.totalCapA9Raw,
        userQuotaNano: walletQuota,
        nowSec,
        budgetLedger: this.budgetLedger,
        inventorySnapshot: validatedSnap,
        gasOnly: this.gasOnly,
        questCardEngine: this.questCardEngine,
      });
      if (!outcome?.ok) {
        const replay = await existingOrder();
        if (replay) return replay;
        if (outcome?.code === 'POOL_CHANGED') throw new PresaleError(outcome.code,outcome.message,409);
        if (outcome?.code === 'PAYOUT_RUNNER_OFFLINE') throw new PresaleError(outcome.code,'秘境发货服务尚未就绪',503);
        if (outcome?.code === 'CHECKOUT_CHANNEL_CLOSED') throw new PresaleError(outcome.code,'Direct checkout unavailable');
        if (outcome?.code === 'DIRECT_ORDER_UNRESOLVED') throw new PresaleError(outcome.code,'Check previous order');
        if (outcome?.code === 'PENDING_ORDER_LIMIT') {
          throw new PresaleError('PENDING_ORDER_LIMIT', 'too many unpaid orders for this wallet');
        }
        if (outcome?.code === 'HOT_WALLET_LOW_INVENTORY') {
          throw new PresaleError('HOT_WALLET_LOW_INVENTORY', outcome.message || 'presale hot-wallet A9 inventory insufficient for concurrent orders');
        }
        if (outcome?.code === 'CARD_INVENTORY_RECONCILIATION_REQUIRED' || outcome?.code === 'CARD_SUPPLY_EXHAUSTED' || outcome?.code === 'MIGRATION_0038_REQUIRED') {
          throw new PresaleError(outcome.code, outcome.message || '冲关卡库存暂不可用');
        }
        if (outcome?.code === 'PROMO_CARD_QUOTA_EXHAUSTED') {
          throw new PresaleError('PROMO_CARD_QUOTA_EXHAUSTED', outcome.message || 'CHEST_REFERRAL promo card quota exhausted');
        }
        if (outcome?.code === 'PROMO_CARD_QUOTA_UNAVAILABLE') {
          throw new PresaleError('PROMO_CARD_QUOTA_UNAVAILABLE', outcome.message || 'quest_card_promo_quotas table unavailable');
        }
        if (outcome?.code === 'OVER_QUOTA') {
          throw new PresaleError('OVER_QUOTA', 'exceeds personal unlocked quota');
        }
        if (outcome?.code === 'SOLD_OUT') {
          throw new PresaleError('SOLD_OUT', 'presale sold out');
        }
        if (outcome?.code === 'EXCEEDS_POOL') {
          throw new PresaleError('EXCEEDS_POOL', 'exceeds remaining presale supply');
        }
        const { reservedA9Raw, userReservedNano } = await this.repo.sumReserved(nowSec, walletKey);
        if (walletQuota !== null && walletQuota !== undefined && userReservedNano + tonNano > walletQuota) {
          throw new PresaleError('OVER_QUOTA', 'exceeds personal unlocked quota');
        }
        if (reservedA9Raw >= this.totalCapA9Raw) throw new PresaleError('SOLD_OUT', 'presale sold out');
        throw new PresaleError('EXCEEDS_POOL', 'exceeds remaining presale supply');
      }
      const result = this.formatOrder(order, reservation);
      return direct ? {...result,paymentAction:'START',paymentAvailable:result.quoteState==='LOCKED',startProof} : result;
    }

    const inserted = await this.repo.insertOrderIfCapacity(order, {
      capA9Raw: this.totalCapA9Raw,
      userQuotaNano: walletQuota,
      nowSec,
    });
    if (!inserted) {
      const { reservedA9Raw, userReservedNano } = await this.repo.sumReserved(nowSec, walletKey);
      if (walletQuota !== null && walletQuota !== undefined && userReservedNano + tonNano > walletQuota) {
        throw new PresaleError('OVER_QUOTA', 'exceeds personal unlocked quota');
      }
      if (reservedA9Raw >= this.totalCapA9Raw) throw new PresaleError('SOLD_OUT', 'presale sold out');
      throw new PresaleError('EXCEEDS_POOL', 'exceeds remaining presale supply');
    }
    return this.formatOrder(order);
  }

  // Older instant orders have no quantity and retain wallet-only recovery.
  // A stored-box order belongs to the session account and network as well.
  matchesVaultOwner(order, { accountId, network = this.network }) {
    const quote = readCheckoutQuote(order);
    if (!quote?.quantity && !/"quantity"\s*:/.test(order.checkoutQuoteJson || '')) return true;
    return Boolean(quote?.quantity && accountId && order.tgUserId === String(accountId) &&
      quote.network === network && network === this.network);
  }

  async getOrder(orderId, controls = null) {
    const o = await this.repo.getOrder(orderId, { includeCardDelivery: true });
    if (o && controls && !this.matchesVaultOwner(o, controls)) return null;
    if (!o || !controls?.walletKey) return o ? this.formatOrder(o) : null;
    return (await this.orderHistory([o], controls))[0];
  }

  async replayOrder(order, reservation, direct) {
    if (!!order.direct !== direct) throw new PresaleError('DIRECT_ORDER_UNRESOLVED','Checkout entry mismatch');
    const result = this.formatOrder(order, reservation);
    return direct ? {...result,paymentAction:'RECOVER',paymentAvailable:false,
      directClosed: await isDirectClosed(result, this.repo)} : result;
  }

  async getIdempotentOrder(walletAddress, {direct = false, accountId,
    idempotencyKey, skuId, amount, quantity, openMode = 'INSTANT', referrerId = null, implicitReferral = false,
  } = {}) {
    const walletKey = addressKey(walletAddress);
    const orderId = await idempotentOrderId(walletKey, idempotencyKey);
    if (!orderId) return null;
    const order = await this.repo.getOrder(orderId, { includeCardDelivery: quantity !== undefined });
    if (!order) return null;
    let requestedAmount = null;
    try {
      if (amount !== undefined && amount !== null && amount !== '') requestedAmount = parseDecimalUnits(amount, 9);
    } catch { throw new PresaleError('IDEMPOTENCY_CONFLICT', 'idempotency key was already used with different order details'); }
    const requestedSku = skuId || (requestedAmount !== null ? CHEST_MALL_NANO_TO_SKU[requestedAmount.toString()] : null);
    // A referral bound after checkout applies to future orders only. Keep
    // explicit requests and previously attributed orders subject to the original checks.
    const laterReferral = implicitReferral && !order.referrerId;
    const ref = !laterReferral && referrerId && addressKey(referrerId) !== walletKey ? String(referrerId).trim() : null;
    if (order.walletKey !== walletKey || order.skuId !== requestedSku || readCheckoutQuote(order)?.quantity !== quantity ||
        (quantity !== undefined && order.tgUserId !== String(accountId)) ||
        order.openMode !== String(openMode || 'INSTANT').toUpperCase() ||
        (requestedAmount !== null && BigInt(order.tonNano) !== requestedAmount) ||
        String(order.referrerId || '') !== String(ref || '')) {
      throw new PresaleError('IDEMPOTENCY_CONFLICT', 'idempotency key was already used with different order details');
    }
    const reservation = typeof this.repo.getReservation === 'function' ? await this.repo.getReservation(orderId) : null;
    return this.replayOrder(order, reservation, direct);
  }

  /**
   * 用户自助取消本人尚未检测到入账的待支付订单，立即释放未付款订单名额。
   * 迟到入账按原单报价和支付时间核对。实时接口在截止秒即停，历史重放保留原有边界。
   */
  async cancelUnpaidOrder(walletAddress, orderId, nowSec = Math.floor(Date.now() / 1000), { live = false, accountId, network } = {}) {
    const walletKey = addressKey(walletAddress);
    const order = await this.repo.getOrder(orderId);
    if (!order || order.walletKey !== walletKey || (live && !this.matchesVaultOwner(order, { accountId, network })))
      throw new PresaleError('ORDER_NOT_FOUND', 'order not found');
    if (typeof this.repo.expireUnpaidOrder !== 'function') throw new PresaleError('CANCEL_UNSUPPORTED', 'order cancel unsupported');
    if ((live && order.expiresAt <= nowSec) || addressKey(order.walletAddress) !== walletKey || !readCheckoutQuote(order))
      throw new PresaleError('ORDER_NOT_CANCELLABLE', 'unverified order');
    const changed = await this.repo.expireUnpaidOrder(orderId, walletKey, nowSec, order.direct, order, live);
    if (!changed) throw new PresaleError('ORDER_NOT_CANCELLABLE', 'only unpaid pending orders can be cancelled');
    if (typeof this.releaseExpiredOrRefundedReservations === 'function') {
      // This request has no chain scan evidence for unrelated orders.
      await this.releaseExpiredOrRefundedReservations(nowSec, { onlyOrderId: orderId }).catch(() => null);
    }
    return this.formatOrder(await this.repo.getOrder(orderId, { includeCardDelivery: true }));
  }

  async listOrders(walletAddress, controls = null) {
    const rows = await this.repo.listOrdersByWallet(addressKey(walletAddress), { includeCardDelivery: true });
    return controls ? this.orderHistory(rows.filter(o => this.matchesVaultOwner(o, controls)), controls) : rows.map(o => this.formatOrder(o));
  }

  // No START proof, stored transaction or wallet session is returned here.
  // Display hints never authorize spending. Signing and cancellation repeat
  // the evidence checks atomically against the current order.
  async orderHistory(rows, { walletKey, nowSec, allowPay, bronzeOnly, allowCancel = true }) {
    const history = rows.map(o => this.formatOrder(o));
    const candidates = rows.filter((o, i) => o.status === PRESALE_STATUS.PENDING_PAYMENT &&
      o.walletKey === walletKey && addressKey(o.walletAddress) === walletKey &&
      o.expiresAt > nowSec && history[i].checkoutQuoteVersion && !o.inboundTxHash && !o.payoutTxHash);
    const unpaid = allowCancel && candidates.length && candidates.length <= MAX_UNPAID_ORDERS_PER_WALLET
      ? await this.repo.unpaidActionIds?.(candidates, walletKey, nowSec) : null;
    for (const order of history) {
      if (order.status !== PRESALE_STATUS.PENDING_PAYMENT) continue;
      const left = order.expiresAt ? order.expiresAt - nowSec : null;
      const direct = order.checkoutQuoteVersion === 3;
      const canCancel = left > 0 && unpaid?.has(order.orderId) === true;
      const pay = canCancel && !direct && order.checkoutQuoteVersion === 2 && order.paymentAvailable &&
        order.openMode === 'INSTANT' && this.open && allowPay === true &&
        (!bronzeOnly || order.skuId === this.launchSkuId) && left > 30;
      Object.assign(order, { serverNow: nowSec, canCancel, paymentAvailable: pay,
        actionReason: left === null ? 'REVIEW' : left <= 0 ? 'EXPIRED' : !canCancel ? 'CHECKING'
          : direct ? 'DIRECT' : pay ? 'READY' : left <= 30 ? 'CUTOFF' : 'REVIEW' });
    }
    return history;
  }

  /** True only when at least one order reached COMPLETED (payout confirmed). */
  async hasCompletedPurchase(walletAddress) {
    const rows = await this.repo.listOrdersByWallet(addressKey(walletAddress));
    return rows.some((o) => o.status === PRESALE_STATUS.COMPLETED);
  }

  /** True if any wallet in the provided list has at least one COMPLETED order. */
  async hasCompletedPurchaseForAny(wallets = []) {
    const seen = new Set();
    for (const w of wallets || []) {
      const clean = String(w || '').trim();
      if (!clean) continue;
      const k = addressKey(clean);
      if (seen.has(k)) continue;
      seen.add(k);
      if (await this.hasCompletedPurchase(clean)) return true;
    }
    return false;
  }

  /** Sum total COMPLETED GRAM nano volume across a deduplicated set of wallets (supports optional per-wallet minCreatedAt filter). */
  async sumCompletedVolumeNano(wallets = [], { minCreatedAtByWallet = null } = {}) {
    const seen = new Set();
    let total = 0n;
    for (const w of wallets || []) {
      const clean = String(w || '').trim();
      if (!clean) continue;
      const k = addressKey(clean);
      if (seen.has(k)) continue;
      seen.add(k);
      const minTs = minCreatedAtByWallet instanceof Map && minCreatedAtByWallet.has(k)
        ? Number(minCreatedAtByWallet.get(k) || 0)
        : 0;
      const rows = await this.repo.listOrdersByWallet(k);
      for (const o of rows) {
        if (o.status !== PRESALE_STATUS.COMPLETED) continue;
        if (minTs > 0 && Number(o.createdAt || 0) < minTs) continue;
        total += BigInt(o.tonNano || 0n);
      }
    }
    return total;
  }

  /**
   * 幂等补建已付款确认（COMPLETED）且选择 BOOST 模式的商城膨胀宝箱。
   * 当付款确认回调中创建膨胀箱发生瞬态故障时，可由查询入口或定时任务安全重跑补齐。
   */
  async ensureShopBoostChests(walletAddress = null, nowSec = Math.floor(Date.now() / 1000)) {
    if (!this.chestEngine || typeof this.chestEngine.createShopBoostChest !== 'function') return [];
    const orders = walletAddress
      ? (await this.repo.listOrdersByWallet(addressKey(walletAddress), { boostRecovery: true })).filter((o) => o.status === PRESALE_STATUS.COMPLETED)
      : (typeof this.repo.listCompletedBoostOrdersNeedingChest === 'function'
          ? await this.repo.listCompletedBoostOrdersNeedingChest({ limit: 100 })
          : await this.repo.listOrdersByStatus(PRESALE_STATUS.COMPLETED, { limit: null }));
    const createdOrExisting = [];
    for (const order of orders) {
      if (order.openMode !== 'BOOST' || order.bonusRolled) continue;
      const matchedSku = order.skuId || CHEST_MALL_NANO_TO_SKU[String(order.tonNano ?? '')] || null;
      if (!matchedSku) continue;
      const ownerUid = order.tgUserId || order.walletKey || order.walletAddress;
      const chest = await this.chestEngine.createShopBoostChest(
        { userId: ownerUid, walletAddress: order.walletAddress, skuId: matchedSku, orderId: order.orderId },
        nowSec,
      );
      if (chest) createdOrExisting.push(chest);
    }
    return createdOrExisting;
  }

  async backfillLegacyWalletKeys() {
    if (typeof this.repo.backfillLegacyWalletKeys === 'function') {
      return this.repo.backfillLegacyWalletKeys();
    }
    return 0;
  }

  _refundAmount(receivedNano, passive, quote) {
    // 零项目方 Gas 铁律：所有链上原路退款至少扣除链上退回 Gas 成本（默认 0.03 GRAM），确保热钱包 0 倒贴。
    const baseFee = BigInt(quote.refundFeeNano);
    const userFaultFee = quote.userFaultFeeNano === null ? null : BigInt(quote.userFaultFeeNano);
    const fee = !passive && userFaultFee !== null && userFaultFee > baseFee ? userFaultFee : baseFee;
    if (fee === 0n) return { refundNano: receivedNano, feeDeducted: false };
    return { refundNano: receivedNano > fee ? receivedNano - fee : 0n, feeDeducted: true };
  }

  /**
   * 识别是否属于原有推广领奖业务（claim:<id>）的合法付款，避免共用热钱包时误记为兑换异常。
   * 严格五重校验（P0-A）：
   *   1) 备注为 claim:<id> 且已挂载推广引擎并查得对应领取单；
   *   2) 收款钱包归属匹配：tx.to 必须等于该推广单收款热钱包（推广与兑换分热钱包时，打到兑换热钱包的转账绝不归为推广业务）；
   *   3) 付款人归属匹配：tx.from 按 addressKey 归一化后必须等于 claim.walletAddress；
   *   4) 金额精确匹配：receivedNano 必须严格等于 claim.feeRequiredNano（默认 0.06 GRAM），防止用合法领取单号掩盖 8 GRAM 等错额/大额入账；
   *   5) 领取单状态合法：未过期的 PENDING_FEE，或已被推广流程用同一笔 tx.txHash 消费（FEE_CONFIRMED/PAYOUT_SENT/COMPLETED），
   *      防止拿已过期或已完成的旧领取单号掩盖新的错付入账。
   * 任一条件不满足时返回 false，由兑换引擎继续按粉尘（<=0.1 GRAM）或异常入账（ANOMALY，进入人工退款队列）处理。
   */
  async _isPromoFlowTransfer(tx, memo, receivedNano, nowSec) {
    if (!memo.startsWith('claim:')) return false;
    const claimId = memo.slice(6).trim();
    if (!claimId) return false;
    if (!this.promoEngine || typeof this.promoEngine.getClaim !== 'function') return false;

    const claim = await this.promoEngine.getClaim(claimId);
    if (!claim) return false;

    const promoDest = claim.payTo || this.promoEngine.hotWalletAddress;
    if (!promoDest || addressKey(tx.to) !== addressKey(promoDest)) return false;

    if (!tx.from || !claim.walletAddress || addressKey(tx.from) !== addressKey(claim.walletAddress)) return false;

    let requiredNano;
    try {
      requiredNano = BigInt(String(claim.feeRequiredNano ?? ''));
    } catch {
      return false;
    }
    if (requiredNano <= 0n || receivedNano !== requiredNano) return false;

    if (claim.status === 'PENDING_FEE') {
      const exp = Number(claim.expiresAt || 0);
      if (exp > 0 && nowSec > exp) return false;
      return true;
    }
    const consumedStatuses = ['FEE_CONFIRMED', 'PAYOUT_SENT', 'COMPLETED'];
    if (consumedStatuses.includes(claim.status) && claim.feeTxHash && inboundKey(claim.feeTxHash) === inboundKey(tx.txHash)) {
      return true;
    }
    return false;
  }

  /**
   * Pure decision for one inbound transfer. Reads only — safe for dry-run.
   * action: REJECT | REPLAY | OTHER_FLOW | IGNORE_DUST | ANOMALY | REFUND | CONFIRM
   */
  async planInbound(tx, nowSec = Math.floor(Date.now() / 1000), { requireIndexedTime = false } = {}) {
    if (!tx?.txHash) return { action: 'REJECT', reason: 'missing_tx_hash' };
    if (requireIndexedTime && !fullChainHash(tx.txHash)) return { action: 'REJECT', reason: 'bad_tx_hash_encoding' };
    if (tx.finality !== 'finalized') return { action: 'REJECT', reason: 'not_finalized' };
    if (tx.aborted === true || tx.bounced === true) return { action: 'REJECT', reason: 'tx_not_successful' };
    // Scan results may target either the sales wallet (new orders) or the hot
    // wallet (legacy orders). Anything else is not ours. Per-order recipient
    // matching below still requires tx.to == that order's immutable quote payTo.
    const toKey = addressKey(tx.to);
    if (![this.hotWalletAddress, this.saleWalletAddress].some(a => toKey === addressKey(a))) {
      return { action: 'REJECT', reason: 'wrong_destination' };
    }
    if (await this.repo.getInbound(tx.txHash)) return { action: 'REPLAY', reason: 'already_processed' };
    const { exact, hex } = inboundHashKeys(tx.txHash);
    // A mixed alphabet or non-zero padding bits must never create an extra key.
    if (hex.length && !exact.includes(tx.txHash) && !hex.includes(tx.txHash.toLowerCase())) {
      return { action: 'REJECT', reason: 'bad_tx_hash_encoding' };
    }
    let receivedNano;
    try {
      receivedNano = BigInt(String(tx.valueNano ?? '0'));
      if (receivedNano < 0n) return { action: 'REJECT', reason: 'bad_value' };
    } catch {
      return { action: 'REJECT', reason: 'bad_value' };
    }

    const memo = String(tx.memo || '').trim();
    // Only the Runner supplies this allowlist. The scanner must independently
    // prove a native text transfer before a dedicated memo can exempt it.
    if (this.internalTopupSenders.size && tx.nativeTopup === true && receivedNano > 0n
        && /^A9:TOPUP:\d{8}:\d{3}$/.test(memo) && memo === tx.memo
        && fullChainHash(tx.txHash) && Number.isSafeInteger(tx.utime) && tx.utime > 0 && tx.utime <= nowSec
        && toKey === addressKey(this.hotWalletAddress) && this.internalTopupSenders.has(normalizeTonAddress(tx.from))
        && (this.network === 'testnet' || (this.network === 'mainnet'
          && !parseTonAddress(tx.from)?.testOnly && !parseTonAddress(tx.to)?.testOnly))) {
      return { action: 'OTHER_FLOW', reason: 'authorized_internal_topup', txHash: tx.txHash,
        sender: tx.from, receivedNano, memo, orderId: null };
    }
    if (await this._isPromoFlowTransfer(tx, memo, receivedNano, nowSec)) {
      return { action: 'OTHER_FLOW', reason: 'promo_claim', txHash: tx.txHash, sender: tx.from || null, receivedNano, memo, orderId: null };
    }
    if (receivedNano <= DUST_LIMIT_NANO) {
      return { action: 'IGNORE_DUST', reason: 'dust', txHash: tx.txHash, sender: tx.from || null, receivedNano, memo, orderId: null };
    }

    const order = memo.startsWith('buy:') ? await this.repo.getOrderByMemo(memo) : null;
    const base = { txHash: tx.txHash, sender: tx.from, receivedNano, memo, orderId: order?.orderId || null };
    const quote = readCheckoutQuote(order);
    const refund = (reason, passive, touchesOrder) => ({
      ...base,
      action: 'REFUND',
      reason,
      touchesOrder,
      ...this._refundAmount(receivedNano, passive, quote),
    });

    const anomaly = (reason, touchesOrder) => ({ ...base, action: 'ANOMALY', reason, touchesOrder, refundTo: tx.from || null });

    if (!order) return anomaly('no_matching_order', false);
    // 备注不能单独作为归属凭证：付款人必须匹配订单钱包且金额精确一致。
    if (addressKey(tx.from) !== order.walletKey) return anomaly('sender_mismatch', false);
    const normStatus = normalizeOrderStatus(order.status, order.payoutTxHash);
    const expiredUnpaid = normStatus === PRESALE_STATUS.EXPIRED && !order.inboundTxHash;
    if (!expiredUnpaid && normStatus !== PRESALE_STATUS.PENDING_PAYMENT) {
      return anomaly('order_not_payable', false);
    }
    if (!quote) return anomaly('quote_review_required', !expiredUnpaid);
    if (!checkoutSourceAvailable(quote, this)) return anomaly('quote_source_unavailable', !expiredUnpaid);
    // 支付验证的硬条件：入账必须到达该订单报价快照里的 payTo。
    // 新订单快照 payTo=销售钱包（teamWallet）→ 付到旧 hotWallet 不确认、不发货；
    // 旧订单快照 payTo=presaleHotWallet → 仍只认旧地址，付到新销售钱包同样不确认。
    // 记 ANOMALY 而不动订单状态，资金可人工核对/原路退回，订单仍可按快照正确支付。
    if (toKey !== addressKey(quote.payTo)) return anomaly('recipient_mismatch', false);
    if (receivedNano !== this.expectedPayNano(order)) return anomaly('amount_mismatch', !expiredUnpaid);

    const expiresAt = Number(order.expiresAt || 0);
    // Real scanners require the finalized receiving-wallet transaction time (TonCenter v3 now / v2 utime).
    // The no-time calling mode is only for older direct, offline engine callers, not the scanner.
    if (requireIndexedTime || tx.utime !== undefined) {
      if (!Number.isSafeInteger(tx.utime) || tx.utime <= 0 || tx.utime > nowSec
          || tx.utime < Number(order.createdAt || 0)) {
        return anomaly('payment_time_unverified', false);
      }
      if (expiredUnpaid || (expiresAt > 0 && nowSec > expiresAt)) {
        // Capacity accounting already excludes elapsed pending orders even before reservation cleanup.
        // A timely payment discovered late is linked for review, never reopened, paid out, or charged
        // an automatic late-refund fee. Only an indexed time strictly after the deadline proves lateness.
        if (expiresAt <= 0 || tx.utime <= expiresAt) return anomaly('on_time_payment_seen_after_expiry', false);
      }
    }
    if (expiredUnpaid) return refund('expired', true, true);

    // 订单有效但已关闭或已过期：执行被动原路退款（扣除 0.03 GRAM 链上退回 Gas 成本，热钱包 0 倒贴）。
    if (!this.open) return refund('closed', true, true);
    if (expiresAt > 0 && nowSec > expiresAt) return refund('expired', true, true);
    return { ...base, action: 'CONFIRM', reason: 'valid', a9AmountRaw: BigInt(order.a9AmountRaw) };
  }

  /** Plan + persist one inbound transfer. Returns the decision and whether it was applied. */
  async ingestInbound(tx, nowSec = Math.floor(Date.now() / 1000), options = {}) {
    const d = await this.planInbound(tx, nowSec, options);
    if (options.onlyConfirmOrderId != null && (d.action !== 'CONFIRM' || d.orderId !== options.onlyConfirmOrderId)) {
      throw new PresaleError('CHECKOUT_CHANGED', '验收订单已变化，停止入账', 409);
    }
    if (d.action === 'REJECT' || d.action === 'REPLAY') return { ...d, applied: false };
    const inbound = {
      txHash: tx.txHash,
      orderId: d.orderId || null,
      sender: tx.from || null,
      toAddress: tx.to || null,
      valueNano: String(d.receivedNano ?? tx.valueNano ?? '0'),
      memo: String(tx.memo || ''),
      decision: d.action,
      reason: d.reason,
      createdAt: Number.isSafeInteger(tx.utime) && tx.utime > 0 ? Math.min(tx.utime, nowSec) : nowSec,
    };
    let orderUpdate = null;
    let payout = null;
    if (d.action === 'ANOMALY') {
      inbound.anomaly = { status: ANOMALY_STATUS.OPEN, refundTo: d.refundTo };
      if (d.touchesOrder && d.orderId) {
        orderUpdate = {
          orderId: d.orderId,
          from: [PRESALE_STATUS.PENDING_PAYMENT, PRESALE_STATUS.PENDING_TON],
          patch: { status: PRESALE_STATUS.PAYMENT_EXCEPTION, inboundTxHash: tx.txHash, refundReason: d.reason, updatedAt: nowSec },
        };
      }
    } else if (d.action === 'CONFIRM') {
      orderUpdate = {
        orderId: d.orderId,
        from: [PRESALE_STATUS.PENDING_PAYMENT, PRESALE_STATUS.PENDING_TON],
        // 过期竞争守卫：避免 plan 与 commit 之间订单刚过期释放池子后仍被错误确认导致超卖。
        notExpiredAt: nowSec,
        patch: { status: PRESALE_STATUS.PAYMENT_CONFIRMED, inboundTxHash: tx.txHash, updatedAt: nowSec },
      };
    } else if (d.action === 'REFUND') {
      if (d.touchesOrder && d.orderId) {
        orderUpdate = {
          orderId: d.orderId,
          from: d.reason === 'expired'
            ? [PRESALE_STATUS.PENDING_PAYMENT, PRESALE_STATUS.PENDING_TON, PRESALE_STATUS.EXPIRED]
            : [PRESALE_STATUS.PENDING_PAYMENT, PRESALE_STATUS.PENDING_TON],
          patch: {
            status: d.refundNano > 0n ? PRESALE_STATUS.REFUND_PENDING : PRESALE_STATUS.REFUNDED,
            inboundTxHash: tx.txHash,
            refundTonNano: d.refundNano,
            refundReason: d.reason,
            updatedAt: nowSec,
          },
        };
      }
      if (d.refundNano > 0n) {
        const detOrderId = d.touchesOrder ? d.orderId : null;
        payout = {
          payoutId: `refund:${tx.txHash}`,
          orderId: detOrderId,
          inboundTxHash: tx.txHash,
          kind: 'REFUND',
          recipient: tx.from,
          amount: d.refundNano.toString(),
          queryId: await derivePayoutQueryId({ kind: 'REFUND', orderId: detOrderId, inboundTxHash: tx.txHash, attempt: 1 }),
          status: PAYOUT_STATUS.PENDING,
          attempts: 0,
          ambiguous: false,
          txHash: null,
          lastError: null,
          createdAt: inbound.createdAt,
          updatedAt: nowSec,
        };
      }
    }
    const res = await this.repo.commitInbound({ inbound, orderUpdate, payout });
    if (res === 'REPLAY') return { ...d, action: 'REPLAY', applied: false };
    if (res === 'ORDER_RACE') return { ...d, action: 'ANOMALY', reason: 'order_state_race', applied: true, orderRace: true };
    return { ...d, applied: true };
  }

  async listAnomalies(status = ANOMALY_STATUS.OPEN) {
    return this.repo.listAnomalies(status);
  }

  /**
   * 人工处理异常入账：
   * - decision: 'REFUND'（退回原付款人）| 'CLOSE_NO_REFUND'（例如已线下退款，必须写备注）。
   * - 零项目方 Gas 手续费规则：链上原路退款至少扣除链上退回 Gas 成本（refundFeeNano，默认 0.03 GRAM），
   *   若额外配置了更高的 userFaultFeeNano，仅对 USER 责任方按较高值扣除，SYSTEM / UNKNOWN 恒仅扣基础退回 Gas。
   * - 所有权隔离（P0-B）：仅当该异常入账就是订单本人的错额付款且该订单确实绑定了该 txHash（PAYMENT_EXCEPTION）时，
   *   才关联该订单并驱动其状态；其他误付/重复付款的退款 orderId = null，绝不触碰原备注引用的任何订单。
   */
  async resolveAnomaly(txHash, { decision, faultParty, operator, note = '', auditStatement = null } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    const a = await this.repo.getInbound(txHash);
    if (!a || a.decision !== 'ANOMALY') throw new PresaleError('NOT_FOUND', 'anomaly not found');
    // Resolve against the stored key, including the original refund ID and order link.
    txHash = a.txHash;
    if (a.anomalyStatus !== ANOMALY_STATUS.OPEN) throw new PresaleError('ALREADY_RESOLVED', 'anomaly already resolved');
    if (!operator) throw new PresaleError('BAD_REQUEST', 'operator is required for the audit trail');
    if (!Object.values(FAULT_PARTY).includes(faultParty)) throw new PresaleError('BAD_REQUEST', 'faultParty must be USER, SYSTEM or UNKNOWN');
    const received = BigInt(a.valueNano);
    const resolution = { faultParty, operator: String(operator), note: String(note || '').slice(0, 500), resolvedAt: nowSec };
    if (decision === 'CLOSE_NO_REFUND') {
      if (!String(note || '').trim()) throw new PresaleError('BAD_REQUEST', 'a note is required when closing without refund');
      const ok = await this.repo.resolveAnomaly(txHash, { ...resolution, status: ANOMALY_STATUS.CLOSED_NO_REFUND, feeNano: 0n }, null, null, auditStatement);
      if (!ok) throw new PresaleError('ALREADY_RESOLVED', 'anomaly already resolved');
      return { txHash, status: ANOMALY_STATUS.CLOSED_NO_REFUND };
    }
    if (decision !== 'REFUND') throw new PresaleError('BAD_REQUEST', 'decision must be REFUND or CLOSE_NO_REFUND');

    const quotedOrder = a.orderId ? await this.repo.getOrder(a.orderId) : null;
    const ownedOrder = quotedOrder && addressKey(a.sender) === quotedOrder.walletKey;
    const quote = ownedOrder ? readCheckoutQuote(quotedOrder) : null;
    if (ownedOrder && !checkoutSourceAvailable(quote, this)) {
      throw new PresaleError('QUOTE_REVIEW_REQUIRED', '无法确认原始报价或原收款钱包；此笔款项须人工核对，未自动扣费或退款', 409);
    }
    // This keeps the existing separate stray/foreign-payer policy; never quote their payment as an order payment.
    const baseGasFee = quote ? BigInt(quote.refundFeeNano) : (this.refundFeeNano > 0n ? this.refundFeeNano : 0n);
    const userFaultFee = quote
      ? (quote.userFaultFeeNano === null ? null : BigInt(quote.userFaultFeeNano))
      : this.userFaultFeeNano;
    const feeNano = faultParty === FAULT_PARTY.USER && userFaultFee !== null && userFaultFee > baseGasFee ? userFaultFee : baseGasFee;
    if (received <= feeNano) throw new PresaleError('BAD_AMOUNT', 'refund amount would be zero');
    const refundNano = received - feeNano;

    // 严格核验资金归属与订单绑定关系：绝不凭“存在 a.orderId”就自动修改无关或已完成的订单。
    let linkedOrderId = null;
    if (a.orderId && a.reason === 'amount_mismatch') {
      const o = await this.repo.getOrder(a.orderId);
      if (
        o &&
        o.inboundTxHash === txHash &&
        addressKey(a.sender) === o.walletKey &&
        o.status === PRESALE_STATUS.PAYMENT_EXCEPTION
      ) {
        linkedOrderId = o.orderId;
      }
    }

    const payout = {
      payoutId: `refund:${txHash}`,
      orderId: linkedOrderId,
      inboundTxHash: txHash,
      kind: 'REFUND',
      recipient: a.refundTo || a.sender,
      amount: refundNano.toString(),
      queryId: await derivePayoutQueryId({ kind: 'REFUND', orderId: linkedOrderId, inboundTxHash: txHash, attempt: 1 }),
      status: PAYOUT_STATUS.PENDING,
      attempts: 0,
      ambiguous: false,
      txHash: null,
      lastError: null,
      createdAt: a.createdAt || nowSec,
      updatedAt: nowSec,
    };
    const orderPatch = linkedOrderId
      ? {
          orderId: linkedOrderId,
          inboundTxHash: txHash,
          from: [PRESALE_STATUS.PAYMENT_EXCEPTION],
          patch: { status: PRESALE_STATUS.REFUND_PENDING, refundTonNano: refundNano, updatedAt: nowSec },
        }
      : null;
    const ok = await this.repo.resolveAnomaly(txHash, { ...resolution, status: ANOMALY_STATUS.REFUND_QUEUED, feeNano }, payout, orderPatch, auditStatement);
    if (!ok) throw new PresaleError('ALREADY_RESOLVED', 'anomaly already resolved');
    return { txHash, status: ANOMALY_STATUS.REFUND_QUEUED, refundNano: refundNano.toString(), feeNano: feeNano.toString(), recipient: payout.recipient };
  }

  // Keep the first ledger key for deterministic query IDs. A restored alias is
  // a conflict even if both rows decode to the same 32 bytes.
  async _payoutInbound({ inboundTxHash, orderId, kind, payoutId }) {
    if (!inboundTxHash || typeof this.repo.getInbound !== 'function') return { error: 'INBOUND_UNAVAILABLE' };
    let received;
    try {
      received = await this.repo.getInbound(inboundTxHash, { excludeOtherPayouts: true, payoutId });
    } catch (e) {
      if (e?.code === 'INBOUND_HASH_CONFLICT') return { error: e.code };
      throw e;
    }
    if (!received) return { error: 'INBOUND_MISSING' };
    if (received.txHash !== inboundTxHash) return { error: 'INBOUND_HASH_CONFLICT' };
    // A stray payment can reference someone else's memo. Its refund stays unlinked.
    if (!['A9', 'REFUND'].includes(kind) || (orderId && received.orderId !== orderId)
        || (kind === 'A9' && (!orderId || received.decision !== 'CONFIRM'))
        || (kind === 'REFUND' && !(received.decision === 'REFUND' && orderId)
          && !(received.decision === 'ANOMALY' && received.anomalyStatus === ANOMALY_STATUS.REFUND_QUEUED))) {
      return { error: 'INBOUND_ORDER_LINK_CONFLICT' };
    }
    return { received };
  }

  /** PAYMENT_CONFIRMED -> PAYOUT_PENDING with a persisted payout instruction (idempotent, bounded FIFO batch). */
  async queueConfirmedPayouts(nowSec = Math.floor(Date.now() / 1000), { limit = 50, onlyOrderId = null } = {}) {
    if (!this.repo.db) await this._deliverLocalBoxCards(nowSec,onlyOrderId);
    let queued = 0;
    const confirmedOrders = await this.repo.listOrdersByStatus(PRESALE_STATUS.PAYMENT_CONFIRMED, { limit });
    // Expose the underlying schema blocker before any transition or reservation change.
    if (confirmedOrders.length > 0 && typeof this.repo.requirePayoutQueueSchema === 'function') {
      await this.repo.requirePayoutQueueSchema();
    }
    for (const o of confirmedOrders) {
      if (onlyOrderId !== null && o.orderId !== onlyOrderId) continue;
      // Paid legacy orders still reserve funds/stock. Lack of checkout proof is not lack of payment.
      if (!checkoutSourceAvailable(readCheckoutQuote(o), this)) {
        await this.repo.patchOrder(o.orderId, { status: PRESALE_STATUS.NEEDS_REVIEW,
          lastError: 'QUOTE_REVIEW_REQUIRED', updatedAt: nowSec }, [PRESALE_STATUS.PAYMENT_CONFIRMED]);
        continue;
      }
      const { received, error } = await this._payoutInbound({ ...o, kind: 'A9' });
      if (error || addressKey(received.sender) !== o.walletKey || String(received.valueNano) !== String(this.expectedPayNano(o))) {
        await this.repo.patchOrder(o.orderId, { status: PRESALE_STATUS.NEEDS_REVIEW,
          lastError: error || 'INBOUND_PAYMENT_MISMATCH', updatedAt: nowSec }, [PRESALE_STATUS.PAYMENT_CONFIRMED]);
        continue;
      }
      // 合并直发账目隔离：o.a9AmountRaw 恒只存保底 baseA9Raw（用于第 1 期 2 亿硬顶），
      // 随机加赠 bonusA9Raw 按 orderId 幂等落库（发币重试绝不重掷），仅在 payout.amount 合并打款。
      const baseA9Raw = BigInt(o.a9AmountRaw);
      const matchedSku = o.skuId || CHEST_MALL_NANO_TO_SKU[String(o.tonNano ?? '')] || null;
      const pack = matchedSku ? ALL_CHEST_CATALOG[matchedSku] : null;
      const existingRes = typeof this.repo.getReservation === 'function'
        ? await this.repo.getReservation(o.orderId)
        : null;
      let bonusA9Raw = BigInt(o.bonusA9Raw || 0n);
      const quantity = readCheckoutQuote(o)?.quantity;
      const count = BigInt(quantity ?? 1);
      let boxRewards = null;
      let bonusRolled = Boolean(o.bonusRolled);
      let reservedBudgetRaw = 0n;
      let useAtomicReservationSettle = false;
      let unusedBonusRaw = 0n;

      if (pack?.chestRewardVersion === BLIND_CHEST_VERSION) {
        if ((hasRewardIds(matchedSku) && !quantity) || !existingRes || existingRes.skuId !== matchedSku || existingRes.status !== 'ACTIVE' ||
            existingRes.bonusStatus !== 'RESERVED' || existingRes.legacyBackfilled || bonusRolled || bonusA9Raw !== 0n ||
            BigInt(existingRes.baseA9Raw) !== BigInt(pack.baseA9Raw) * count ||
            BigInt(existingRes.reservedBonusRaw) !== BigInt(pack.maxBoostA9Raw) * count ||
            !this.budgetLedger || typeof this.repo.queuePayoutAtomic !== 'function') {
          await this.repo.patchOrder(o.orderId, { status: PRESALE_STATUS.NEEDS_REVIEW,
            lastError: 'BLIND_RESERVATION_MISMATCH', updatedAt: nowSec }, [PRESALE_STATUS.PAYMENT_CONFIRMED]);
          continue;
        }
        const generate=()=>Array.from({length:Number(count)},()=>blindRewardAt(matchedSku,blindTicket(this.randomFn)));
        const draws=quantity&&this.repo.sealOnce?await this.repo.sealOnce(o.orderId,matchedSku,generate,Number(count),this.randomFn):generate();
        if(!Array.isArray(draws)||draws.length!==Number(count)||draws.some(row=>!row))throw Error('INVENTORY_SEAL_REVIEW');
        if (quantity) boxRewards = draws;
        bonusA9Raw = draws.reduce((sum, row) => sum + BigInt(row.a9Raw), 0n) - baseA9Raw;
        unusedBonusRaw = BigInt(existingRes.reservedBonusRaw) - bonusA9Raw;
        useAtomicReservationSettle = true;
        bonusRolled = true;
      } else if (!bonusRolled && pack && BigInt(pack.maxBoostA9Raw || '0') > 0n) {
        const rolled = rollPaidChestBonusRaw(pack.maxBoostA9Raw, this.randomFn);
        bonusA9Raw = rolled.bonusRaw;
        if (existingRes && existingRes.bonusStatus === 'RESERVED' && !existingRes.legacyBackfilled) {
          // 接单时已将最高加赠预留计入 presale_promo.spent_raw：严禁付款后把加赠静默改为 0，出奖后原子释放未用差额。
          const reservedBonus = BigInt(existingRes.reservedBonusRaw || 0n);
          if (bonusA9Raw > reservedBonus) bonusA9Raw = reservedBonus;
          unusedBonusRaw = reservedBonus - bonusA9Raw;
          useAtomicReservationSettle = true;
        } else if (bonusA9Raw > 0n && this.budgetLedger && typeof this.budgetLedger.reserve === 'function') {
          // 迁移前存量订单（无接单预留或仅回填标记）：预算不足时禁止静默把加赠改 0，转人工复核保留用户权益。
          try {
            const rsv = await this.budgetLedger.reserve('presale_promo', bonusA9Raw, nowSec);
            if (!rsv?.legacySkipped) reservedBudgetRaw = bonusA9Raw;
          } catch (e) {
            if (e?.code === 'PROMO_BUDGET_EXHAUSTED') {
              await this.repo.patchOrder(
                o.orderId,
                { status: PRESALE_STATUS.NEEDS_REVIEW, lastError: 'LEGACY_ORDER_BONUS_BUDGET_EXHAUSTED', updatedAt: nowSec },
                [PRESALE_STATUS.PAYMENT_CONFIRMED],
              );
              continue;
            }
            throw e;
          }
        }
        bonusRolled = true;
      } else if (!bonusRolled && pack) {
        // 固定额度宝箱（maxBoostA9Raw === '0'）：标记已定额结算，防止旧版 /api/chests/me 重复派生历史补发箱
        bonusA9Raw = 0n;
        bonusRolled = true;
      }
      const totalPayoutRaw = baseA9Raw + bonusA9Raw;
      const payout = {
        payoutId: `a9:${o.orderId}`,
        orderId: o.orderId,
        inboundTxHash: o.inboundTxHash,
        kind: 'A9',
        recipient: o.walletAddress,
        amount: totalPayoutRaw.toString(),
        queryId: await derivePayoutQueryId({ kind: 'A9', orderId: o.orderId, inboundTxHash: o.inboundTxHash, attempt: 1 }),
        status: PAYOUT_STATUS.PENDING,
        attempts: 0,
        ambiguous: false,
        txHash: null,
        lastError: null,
        createdAt: o.createdAt || nowSec,
        updatedAt: nowSec,
      };
      const orderPatch = {
        status: quantity ? PRESALE_STATUS.BOX_STORED : PRESALE_STATUS.PAYOUT_PENDING,
        bonusA9Raw,
        bonusRolled,
        updatedAt: nowSec,
      };
      let queuedOk = false;
      try {
        if (useAtomicReservationSettle && typeof this.repo.queuePayoutAtomic === 'function') {
          queuedOk = await this.repo.queuePayoutAtomic(
            o.orderId,
            PRESALE_STATUS.PAYMENT_CONFIRMED,
            orderPatch,
            payout,
            {
              boxRewards, settledBonusRaw: bonusA9Raw,
              unusedBonusRaw,
              budgetLedger: this.budgetLedger,
              nowSec,
            },
          );
        } else {
          queuedOk = await this.repo.queuePayout(o.orderId, PRESALE_STATUS.PAYMENT_CONFIRMED, orderPatch, payout);
          if (queuedOk && existingRes && existingRes.bonusStatus === 'RESERVED' && typeof this.repo.markReservationBonusSettled === 'function') {
            await this.repo.markReservationBonusSettled(o.orderId, bonusA9Raw, 0n, nowSec);
          }
        }
      } catch (e) {
        if (reservedBudgetRaw > 0n && this.budgetLedger && typeof this.budgetLedger.release === 'function') {
          await this.budgetLedger.release('presale_promo', reservedBudgetRaw, nowSec).catch(() => {});
        }
        throw e;
      }
      if (queuedOk) {
        queued += 1;
      } else if (reservedBudgetRaw > 0n && this.budgetLedger && typeof this.budgetLedger.release === 'function') {
        await this.budgetLedger.release('presale_promo', reservedBudgetRaw, nowSec).catch(() => {});
      }
    }
    return queued;
  }

  buildInstruction(p) {
    if (p.kind === 'A9') {
      return {
        payoutId: p.payoutId,
        orderId: p.orderId,
        op: '0x0f8a7ea5',
        queryId: p.queryId,
        fromHotWallet: this.hotWalletAddress,
        recipient: p.recipient,
        jettonAmountRaw: p.amount,
        attachedTonNano: JETTON_TRANSFER_GAS_NANO,
        sendExcessesTo: this.hotWalletAddress,
      };
    }
    return {
      payoutId: p.payoutId,
      orderId: p.orderId,
      queryId: p.queryId,
      recipient: p.recipient,
      tonNano: p.amount,
      memo: `refund:${p.queryId}`,
    };
  }

  async _verifyReceipt(payout, verifier, logger, options, direct = false, opening = null) {
    const startedAt = Date.now();
    let result = await verifier(payout, options);
    // A negative lookup, bounce diagnostic or transport failure cannot
    // revoke an in-flight V3 payment. Only accept a complete bound receipt.
    const negative = ['FAILED','NOT_FOUND'].includes(result?.state);
    // A merged opening deliberately has no single inbound hash. Verify all
    // parent payments and disallow reusing any of them as transfer evidence.
    const vault = isOpening(payout.orderId);
    const payments = vault ? (opening?.parents ?? []).map(parent=>fullChainHash(parent.hash))
      : [fullChainHash(payout.inboundTxHash)];
    const invalidVault = vault && (opening?.orderId !== payout.orderId || payout.kind !== 'A9' ||
      payout.inboundTxHash != null || !payments.length || payments.includes(null) ||
      new Set(payments).size !== payments.length ||
      (result?.state==='CONFIRMED' && payments.some(hash=>
        [result.txHash,result.a9Receipt?.messageHash,result.a9Receipt?.senderTxHash].includes(hash))));
    if (invalidVault || (negative && conflictingScan(result)) ||
        (direct && (result?.scanComplete!==true || result.state==='FAILED' ||
          (result.state==='CONFIRMED' && (String(result.matchedQueryId)!==String(payout.queryId) ||
           !/^[a-f0-9]{64}$/.test(result.txHash) || payments.includes(null) || payments.includes(result.txHash)))))) {
      result={state:'PENDING',scanComplete:false,scanIncomplete:true,reason:'PAYMENT_EVIDENCE_UNCERTAIN'};
    }
    if (result?.state==='CONFIRMED' && conflictingScan(result)) {
      result={state:'PENDING',scanComplete:false,scanIncomplete:true,reason:'CONTRADICTORY_RECEIPT'};
    }
    if (payout.kind === 'REFUND' && result?.state === 'CONFIRMED'
        && (typeof result.txHash !== 'string' || !result.txHash.trim()
            || result.rpcError || result.error || result.scanIncomplete || result.scanComplete === false)) {
      result = { state: 'PENDING', scanIncomplete: true, scanComplete: false, reason: 'REFUND_RECEIPT_UNVERIFIED' };
    }
    if (payout.kind === 'A9') {
      const receipt = result?.a9Receipt;
      const candidates = result?.state === 'CONFIRMED'
        ? (await derivePayoutCandidateQueryIds(payout, MAX_PAYOUT_ATTEMPTS)).queryIds : [];
      const chainId = this.network === 'mainnet' ? '-239' : this.network === 'testnet' ? '-3' : null;
      if ((result?.state === 'CONFIRMED' && (
          !validA9Receipt(receipt, result.txHash, payout)
          || !candidates.includes(receipt.queryId) || result.matchedQueryId !== receipt.queryId
          || receipt.senderOwner !== addressKey(this.hotWalletAddress)
          || (this.jettonMasterAddress && receipt.master !== addressKey(this.jettonMasterAddress))
          || (chainId && receipt.chainId !== chainId)
          || result.rpcError || result.error || result.scanIncomplete || result.scanComplete !== true))
          || result?.state === 'FAILED'
          || (result?.state === 'NOT_FOUND' && Number(payout.attempts || 0) > 0)) {
        result = { state: 'PENDING', scanIncomplete: true, scanComplete: false, reason: 'A9_RECIPIENT_RECEIPT_UNVERIFIED' };
      }
    }
    logger?.log?.(JSON.stringify({
      event: 'payout_receipt_check', payoutId: payout.payoutId, attempt: payout.attempts,
      startedAt, finishedAt: Date.now(), preflight: options?.preflight === true,
      state: result?.state ?? 'UNKNOWN', matched: Boolean(result?.txHash),
      rpcError: Boolean(result?.rpcError), scanIncomplete: Boolean(result?.scanIncomplete),
    }));
    return result;
  }

  async _afterPaidOrder(order, nowSec) {
    // 付费好友加速：直邀好友完成任意付费宝箱订单时，自动为邀请人当前免费宝箱 +3 点助力进度
    if (order?.referrerId && addressKey(order.referrerId) !== order.walletKey) {
      try {
        const referrer = String(order.referrerId).trim();
        let ownerUserId = normalizeTonAddress(referrer);
        if (!ownerUserId && /^\d{1,20}$/.test(referrer)) {
          const legacy = await this.identityStore?.getBinding(referrer, nowSec, { promotePending: false });
          if (!legacy?.pending) ownerUserId = normalizeTonAddress(legacy?.walletAddress) || referrer;
        }
        if (ownerUserId && ownerUserId !== order.walletKey && this.chestEngine?.creditPaidReferralAssist) {
          const boostRes = await this.chestEngine.creditPaidReferralAssist(
            { ownerUserId, orderId: order.orderId, helperUserId: order.walletKey },
            nowSec,
          );
          if (boostRes?.credited && this.broadcaster && typeof this.broadcaster.notifyChestAssistProgress === 'function') {
            await this.broadcaster.notifyChestAssistProgress({ chest: boostRes.chest, paidBoost: true, addedAssists: boostRes.addedAssists, nowSec }).catch(() => {});
          }
        }
      } catch (_) {
        // 免费箱付费加速异常绝不影响链上本金确认
      }
    }
    // 大额订单按原订单号通知一次，分次开启只在最后一笔 A9 到账后触发。
    if (order && this.broadcaster && typeof this.broadcaster.broadcastWhaleExchange === 'function') {
      try {
        await this.broadcaster.broadcastWhaleExchange({ order, nowSec });
      } catch (_) {
        // 推送异常绝不影响链上资产确认状态
      }
    }
  }

  async _deliverLocalBoxCards(nowSec, onlyOrderId = null) {
    if (this.repo.db || !this.questCardEngine?.mintChestCards || !this.repo.orders?.values) return;
    for (const parent of this.repo.orders.values()) {
      if (!parent.boxItems || (onlyOrderId && parent.orderId !== onlyOrderId)) continue;
      for (const [i,item] of parent.boxItems.entries()) {
        if (!item.paid || item.cardsDelivered) continue;
        // The offline adapter reuses a stable plan if a simulated mint was interrupted.
        try {
          await this.questCardEngine.mintChestCards({userId:parent.tgUserId,walletAddress:parent.walletAddress,
            skuId:parent.skuId,orderId:parent.orderId+'_'+(i+1),chestRewardVersion:BLIND_CHEST_VERSION,
            rewardId:item.reward.rewardId, bonusA9Raw:String(BigInt(item.reward.a9Raw)-BigInt(ALL_CHEST_CATALOG[parent.skuId].baseA9Raw))},nowSec);
          item.cardsDelivered = true;
        } catch { continue; }
      }
      if (parent.boxItems.every(item=>item.cardsDelivered)) this.mintedChestOrderIds.add(parent.orderId);
    }
  }

  async _markConfirmed(p, txHash, nowSec, logger = null, lease = null, a9Receipt = null, evidence = null) {
    const lock = {};
    if (p.attempts !== undefined && p.attempts !== null) lock.expectAttempts = Number(p.attempts);
    if (p.queryId !== undefined && p.queryId !== null) lock.expectQueryId = p.queryId;
    if (lease) lock.lease = lease;
    if (p.kind === 'A9') {
      if (!validA9Receipt(a9Receipt, txHash, p)) {
        throw new PresaleError('A9_RECIPIENT_RECEIPT_REQUIRED', '商城订单缺少已核实的买家代币到账交易', 409);
      }
      lock.a9Receipt = a9Receipt;
      if (isOpening(p.orderId)) {
        lock.opening = await verifyOpening(this,p);
        if (a9Receipt.chainId !== (this.network==='mainnet' ? '-239' : '-3') ||
            a9Receipt.master !== addressKey(this.jettonMasterAddress) || a9Receipt.senderOwner !== addressKey(this.hotWalletAddress) ||
            lock.opening.parents.some(parent=>[a9Receipt.messageHash,txHash,a9Receipt.senderTxHash].includes(fullChainHash(parent.hash))))
          throw new PresaleError('PAYOUT_MISMATCH','秘境到账凭据不一致',409);
        if (!await this.repo.completeA9(p.payoutId,p.orderId,txHash,null,nowSec,lock))
          throw new PresaleError('PAYOUT_CONFLICT','秘境到账记录已变更',409);
        if (!this.repo.db) await this._deliverLocalBoxCards(nowSec);
        if (!this.repo.db || this.broadcaster || this.chestEngine?.creditPaidReferralAssist) {
          for (const {id} of lock.opening.parents) {
            const parent = await this.repo.getOrder(id).catch(()=>null);
            if (parent?.status !== PRESALE_STATUS.COMPLETED || parent.payoutTxHash !== txHash) continue;
            if (!this.repo.db && parent.referrerId && this.questCardEngine?.enqueuePromoJob) {
              const cards = CHEST_REFERRAL_CARD_REWARDS[parent.skuId].map(c=>({...c,count:c.count*parent.boxItems.length}));
              await this.questCardEngine.enqueuePromoJob({channel:'CHEST_REFERRAL',sourceRef:id,
                recipientUserId:parent.referrerId,skuId:parent.skuId,cards},nowSec);
            }
            await this._afterPaidOrder(parent,nowSec);
          }
        }
        return;
      }
      const order = await this.repo.getOrder(p.orderId);
      if (ALL_CHEST_CATALOG[order?.skuId]?.blindRewards &&
          (!order.bonusRolled || !readCheckoutQuote(order) ||
           blindRewardForBonus(order.skuId, order.bonusA9Raw)?.a9Raw !== String(p.amount))) {
        throw new PresaleError('PAYOUT_MISMATCH', '秘境到账数量与开启记录不符', 409);
      }
      // 已完成且 txHash 未变化（含测试重放无 attempts/queryId 的回调桩）时幂等返回，不误报乐观锁冲突
      if (order && order.status === PRESALE_STATUS.COMPLETED && (!txHash || !order.payoutTxHash || order.payoutTxHash === txHash)) {
        return;
      }
      // 推广体系已全切冲关卡：不再写入旧 6% 现金返佣 presale_referral_credits；
      // D1 路径由 0025 触发器在订单变 COMPLETED 同事务写入 quest_card_promo_jobs。
      const ok = await this.repo.completeA9(p.payoutId, p.orderId, txHash, null, nowSec, lock);
      if (!ok) throw new PresaleError('PAYOUT_CONFLICT', `出账 ${p.payoutId} 乐观锁冲突，停止重复推进`, 409);
      logger?.log?.(JSON.stringify({ event: 'payout_order_completed', payoutId: p.payoutId, finishedAt: Date.now() }));
      // 内存态（非 D1）补入购箱返佣持久任务
      if (order && !this.repo.db && order.referrerId && addressKey(order.referrerId) !== order.walletKey && this.questCardEngine && typeof this.questCardEngine.enqueuePromoJob === 'function') {
        const completedOrder = await this.repo.getOrder(order.orderId);
        if (completedOrder?.status === PRESALE_STATUS.COMPLETED) {
          const skuId = order.skuId || CHEST_MALL_NANO_TO_SKU[String(order.tonNano ?? '')] || null;
          const cards = skuId ? (CHEST_REFERRAL_CARD_REWARDS[skuId] || []) : [];
          await this.questCardEngine.enqueuePromoJob({
            channel: 'CHEST_REFERRAL',
            sourceRef: order.orderId,
            recipientUserId: order.referrerId,
            skuId,
            cards,
          }, nowSec).catch(() => {});
        }
      }
      // 付费宝箱订单 COMPLETED 后自动铸 Quest Card；依赖持久化掉落计划幂等，失败时允许重跑补齐。
      if (order && !this.repo.db && this.questCardEngine && typeof this.questCardEngine.mintChestCards === 'function' && !this.mintedChestOrderIds.has(order.orderId)) {
        const completedOrder = await this.repo.getOrder(order.orderId);
        if (completedOrder?.status === PRESALE_STATUS.COMPLETED) {
          try {
            const skuId = order.skuId || CHEST_MALL_NANO_TO_SKU[String(order.tonNano ?? '')] || null;
            const version = chestRewardVersion(readCheckoutQuote(completedOrder));
            if (!version) throw new PresaleError('CHEST_RECONCILIATION_REQUIRED', '订单赠卡凭据待核实', 409);
            let roundId = 0;
            let inFirst6h = false;
            if (version === LEGACY_CHEST_VERSION && typeof this.getCurrentRoundMeta === 'function') {
              const meta = await this.getCurrentRoundMeta() || {};
              roundId = meta.roundId ?? null;
              inFirst6h = Boolean(meta.inFirst6h);
            }
            if (skuId) {
              await this.questCardEngine.mintChestCards(
                {
                  userId: order.tgUserId || order.walletKey || order.walletAddress,
                  walletAddress: order.walletAddress,
                  skuId,
                  orderId: order.orderId,
                  chestRewardVersion: version,
                  bonusA9Raw: completedOrder.bonusA9Raw,
                  roundId,
                  inFirst6h,
                },
                nowSec,
              );
              this.mintedChestOrderIds.add(order.orderId);
            }
          } catch (e) {
            const msg = String(e?.message || e).slice(0, 300);
            (logger?.warn || logger?.log || console.warn).call(logger || console, `[presale] quest card auto-mint failed for ${order.orderId}: ${msg}`);
          }
        }
      }
      // 兼容旧版 BOOST 订单（未走合并直发的旧订单才补建 SHOP_BOOST 记录）
      const matchedSku = order?.skuId || CHEST_MALL_NANO_TO_SKU[String(order?.tonNano ?? '')] || null;
      if (order && order.openMode === 'BOOST' && !order.bonusRolled && matchedSku && this.chestEngine && typeof this.chestEngine.createShopBoostChest === 'function') {
        try {
          const ownerUid = order.tgUserId || order.walletKey || order.walletAddress;
          await this.chestEngine.createShopBoostChest({ userId: ownerUid, walletAddress: order.walletAddress, skuId: matchedSku, orderId: order.orderId }, nowSec);
        } catch (_) {
          // 宝箱记录补建异常绝不影响链上本金确认
        }
      }
      await this._afterPaidOrder(order, nowSec);
      return;
    }
    // 退款确认必须原子提交 payout 与真正关联该入账的订单状态（无关异常退款 orderId 为 null，绝不触碰任何订单）。
    if (typeof txHash !== 'string' || !txHash.trim()) {
      throw new PresaleError('REFUND_RECEIPT_REQUIRED', '退款缺少已核实的到账交易号', 409);
    }
    lock.directRefundVerified = evidence?.state === 'CONFIRMED' && evidence.scanComplete === true
      && evidence.txHash === txHash && !conflictingScan(evidence)
      && String(evidence.matchedQueryId) === String(p.queryId) && p.queryId != null
      && /^[a-f0-9]{64}$/.test(txHash) && Boolean(fullChainHash(p.inboundTxHash)) && txHash !== fullChainHash(p.inboundTxHash);
    const ok = await this.repo.completeRefund(p.payoutId, p.orderId, p.inboundTxHash, txHash, nowSec, lock);
    if (!ok) throw new PresaleError('PAYOUT_CONFLICT', `退款 ${p.payoutId} 乐观锁冲突，停止重复推进`, 409);
  }

  async _holdInboundConflict(p, reason, nowSec, lease) {
    // Never replace evidence of a possible send with an unsent review state.
    if (p.status === PAYOUT_STATUS.SENT || p.status === PAYOUT_STATUS.BROADCASTING || p.ambiguous || p.txHash) {
      throw new PresaleError(reason, '在途出款与入账记录不符，保留原始回执并核对', 409);
    }
    await this._needsReview(p, reason, nowSec, lease);
  }

  async _needsReview(p, reason, nowSec, lease = null) {
    const ok = await this.repo.markPayoutNeedsReview(p.payoutId, p.kind, p.orderId, p.inboundTxHash, reason, nowSec, {
      expectAttempts: Number(p.attempts || 0),
      expectQueryId: p.queryId,
      lease,
    });
    if (!ok) throw new PresaleError('PAYOUT_CONFLICT', `出账 ${p.payoutId} 乐观锁冲突，无法转人工复核`, 409);
  }

  /**
   * Drive persisted payouts forward. Never re-broadcasts a payout whose previous attempt may
   * have reached the chain without first asking the verifier.
   * verifier(payout) -> { state: 'CONFIRMED'|'PENDING'|'NOT_FOUND'|'FAILED', txHash? }
   */
  async processPayouts(nowSec = Math.floor(Date.now() / 1000), { a9Broadcaster = null, refundBroadcaster = null, verifier = null, logger = null, leaseOwnerId = null, leaseTtlSec = 120, batchLimit = 50, singleOrder = null, reconcileOnly = false, beforeRefund = null, afterCredit = null } = {}) {
    const tickStartMs = Date.now();
    const liveNowSec = () => nowSec + Math.floor(Math.max(0, Date.now() - tickStartMs) / 1000);
    const s = { broadcast: 0, confirmed: 0, retry: 0, review: 0, waiting: 0, skipped: false, errors: [] };
    const leaseKey = `presale_payout:${addressKey(this.hotWalletAddress)}`;
    const runnerPrefix = this.repo.db && await this.repo._hasTable?.('direct_authorizations') ? 'v3:' : '';
    const leaseOwner = runnerPrefix + String(leaseOwnerId || `${this.instanceId}_${randomHex(8)}`).trim();
    let leaseHeld = false;
    let lease = null;
    const confirm = async (p, evidence, at) => {
      await this._markConfirmed(p, evidence.txHash, at, logger, lease, evidence.a9Receipt, evidence);
      // The credit already committed. A card outage must never re-enter payment retry.
      if (p.kind === 'A9' && afterCredit) {
        try { await afterCredit(p.orderId, liveNowSec()); }
        catch { s.errors.push({code:'CHEST_JOB_ERR',message:'Card reconciliation pending'}); }
      }
    };
    let leaseTableAvailable = typeof this.repo.acquireRunnerLease === 'function';
    if (leaseTableAvailable) {
      try {
        leaseHeld = await this.repo.acquireRunnerLease(leaseKey, leaseOwner, leaseTtlSec, nowSec);
        if (leaseHeld && typeof this.repo.getRunnerLease === 'function') {
          const current = await this.repo.getRunnerLease(leaseKey);
          if (!current || current.owner !== leaseOwner || current.until <= nowSec) {
            leaseHeld = false;
          } else {
            lease = { key: leaseKey, owner: leaseOwner, epoch: current.epoch };
          }
        }
      } catch (e) {
        if (/no such table:\s*(?:main\.)?runner_leases\b/i.test(String(e?.message || e))) {
          if (this.requireRunnerLease) {
            throw new PresaleError('MIGRATION_0028_REQUIRED', 'runner_leases 表缺失，请先执行 0028 迁移', 503);
          }
          leaseTableAvailable = false;
        } else {
          throw e;
        }
      }
      if (leaseTableAvailable && !leaseHeld) {
        return { ...s, skipped: true };
      }
    }
    try {
      const safeBatchLimit = Math.max(1, Math.min(Number(batchLimit || 50), 500));
      for (const p of await this.repo.listOpenPayouts({ limit: safeBatchLimit, reconcileOnly })) {
        if (singleOrder && (p.kind !== 'A9' || p.orderId !== singleOrder.orderId || p.payoutId !== 'a9:' + singleOrder.orderId)) {
          throw new PresaleError('TESTNET_ORDER_QUEUE_CONFLICT', '专库中有其他任务，停止验收', 409);
        }
        try {
          if (leaseTableAvailable && leaseHeld && typeof this.repo.renewRunnerLease === 'function') {
            let renewed = false;
            try {
              renewed = Boolean(await this.repo.renewRunnerLease(leaseKey, leaseOwner, leaseTtlSec, liveNowSec(), lease?.epoch ?? null));
            } catch (leaseErr) {
              s.errors.push({ code: 'LEASE_RENEW_FAILED', message: leaseErr?.message || String(leaseErr) });
              s.skipped = true;
              break;
            }
            if (!renewed) {
              s.skipped = true;
              break;
            }
          }
          const curSec = liveNowSec();
          let opening = null;
          if (isOpening(p.orderId)) {
            try { opening = await verifyOpening(this,p); }
            catch (error) {
              if (!(error instanceof PresaleError)) throw error;
              await this._needsReview(p,'BOX_REVIEW_REQUIRED',curSec,lease);
              s.review += 1;
              continue;
            }
          }
          const { received, error } = opening ? {} : await this._payoutInbound(p);
          if (error || (p.kind === 'REFUND' && (!received.sender || addressKey(received.sender) !== addressKey(p.recipient)
              || BigInt(p.amount) <= 0n || BigInt(p.amount) > BigInt(received.valueNano)
              || (received.decision === 'ANOMALY' && (received.feeNano == null
                || BigInt(received.valueNano) - BigInt(received.feeNano) !== BigInt(p.amount)))))) {
            await this._holdInboundConflict(p, error || 'INBOUND_REFUND_MISMATCH', liveNowSec(), lease);
            s.review += 1;
            continue;
          }
          let checkoutOrderId = opening ? null : p.orderId;
          if (!checkoutOrderId && p.kind === 'REFUND') {
            if (received?.orderId) {
              const candidate = await this.repo.getOrder(received.orderId);
              if (candidate && addressKey(received.sender) === candidate.walletKey) checkoutOrderId = candidate.orderId;
            }
          }
          let checkout = opening;
          if (checkoutOrderId) {
            const order = await this.repo.getOrder(checkoutOrderId);
            if (!checkoutSourceAvailable(readCheckoutQuote(order), this)) {
              await this._needsReview(p, 'QUOTE_REVIEW_REQUIRED', curSec, lease);
              s.review += 1;
              continue;
            }
            if (p.kind === 'A9') {
              const bonus = BigInt(order.bonusA9Raw ?? 0n);
              if (addressKey(received.sender) !== order.walletKey || String(received.valueNano) !== String(this.expectedPayNano(order))
                  || addressKey(p.recipient) !== order.walletKey || addressKey(order.walletAddress) !== order.walletKey
                  || String(p.amount) !== String(BigInt(order.a9AmountRaw) + bonus)
                  || bonus < 0n || bonus > BigInt(ALL_CHEST_CATALOG[order.skuId]?.maxBoostA9Raw ?? 0n)
                  || (ALL_CHEST_CATALOG[order.skuId]?.blindRewards && (!order.bonusRolled || !blindRewardForBonus(order.skuId, bonus)))
                  || (bonus > 0n && !order.bonusRolled) || order.inboundTxHash !== p.inboundTxHash) {
                throw new PresaleError('PAYOUT_MISMATCH', '出款与原订单不一致，停止处理', 409);
              }
              checkout = order;
            } else if (p.orderId) {
              if (order.inboundTxHash !== p.inboundTxHash || order.walletKey !== addressKey(received.sender)
                  || String(order.refundTonNano) !== String(p.amount)
                  || (received.decision === 'REFUND' && (BigInt(received.valueNano) !== this.expectedPayNano(order)
                    || this._refundAmount(BigInt(received.valueNano), true, readCheckoutQuote(order)).refundNano !== BigInt(p.amount)))) {
                await this._holdInboundConflict(p, 'INBOUND_REFUND_MISMATCH', liveNowSec(), lease);
                s.review += 1;
                continue;
              }
              checkout = order;
            }
          }
          const direct = checkout?.direct === true;
          if (direct && typeof verifier!=='function') {
            s.waiting += 1;
            continue;
          }
          const lockOpts = () => ({ expectAttempts: Number(p.attempts || 0), expectQueryId: p.queryId, lease });
          const age = curSec - Number(p.updatedAt || 0);
          if (p.status === PAYOUT_STATUS.RETRY && !p.ambiguous && age < payoutRetryDelaySec(p.attempts)) {
            s.waiting += 1;
            continue;
          }
          // 1) Uncertain state: crash mid-broadcast, or a failed attempt that may have landed.
          if (p.status === PAYOUT_STATUS.RETRY && p.ambiguous && age < STALE_BROADCAST_SEC) {
            s.waiting += 1; // give a possibly-landed transfer time to appear before asking the chain
            continue;
          }
          if ((p.status === PAYOUT_STATUS.BROADCASTING && age >= STALE_BROADCAST_SEC) || (p.status === PAYOUT_STATUS.RETRY && p.ambiguous)) {
            if (typeof verifier !== 'function') {
              await this._needsReview(p, 'uncertain broadcast and no chain verifier configured', liveNowSec(), lease);
              s.review += 1;
              continue;
            }
            const v = await this._verifyReceipt(p, verifier, logger, undefined, direct, opening);
            // 核链等待可能跨越租约到期：所有资金状态写入必须用「写入点」的实时时间，
            // 否则旧 daemon 拿着核链前的 curSec 仍能通过 lease_until > nowSec 的数据库守卫。
            const verifyWriteSec = liveNowSec();
            if (v?.state === 'CONFIRMED') {
              await confirm(p, v, verifyWriteSec);
              s.confirmed += 1;
              continue;
            }
            if (v?.state !== 'FAILED') {
              // 仅当拿到了真实链上 txHash 时才推进到 SENT；若崩溃回写前丢失 txHash 且仍未查到，
              // 绝不把无 hash 记录误标成 SENT（超期后转 NEEDS_REVIEW 人工核对）。
              const resolvedHash = p.kind !== 'A9' && v?.state === 'PENDING' ? (v.txHash || p.txHash || null) : null;
              if (resolvedHash) {
                const sentOk = await this.repo.markPayoutSent(p.payoutId, p.kind, p.orderId, p.inboundTxHash, resolvedHash, verifyWriteSec, lockOpts());
                if (!sentOk) throw new PresaleError('PAYOUT_CONFLICT', `出账 ${p.payoutId} 乐观锁冲突`, 409);
                s.waiting += 1;
              } else if (age > UNCONFIRMED_REVIEW_SEC) {
                await this._needsReview(p, 'uncertain broadcast requires reconciliation; absence from index is not proof of non-delivery', verifyWriteSec, lease);
                s.review += 1;
              } else {
                s.waiting += 1;
              }
              continue;
            }
            // Only an explicit terminal failure permits an automatic retry.
            // NOT_FOUND (even after a full scan) cannot rule out indexer lag.
            const retryOk = await this.repo.markPayoutRetry(p.payoutId, p.kind, p.orderId, p.inboundTxHash, { ambiguous: false, lastError: p.lastError || null }, verifyWriteSec, lockOpts());
            if (!retryOk) throw new PresaleError('PAYOUT_CONFLICT', `出账 ${p.payoutId} 乐观锁冲突`, 409);
            p.status = PAYOUT_STATUS.RETRY;
            p.ambiguous = false;
            p.updatedAt = verifyWriteSec;
            if (checkout) {
              checkout.status = p.kind === 'REFUND' ? PRESALE_STATUS.REFUND_PENDING : PRESALE_STATUS.PAYOUT_RETRY;
              checkout.updatedAt = verifyWriteSec;
              checkout.lastError = p.lastError || null;
            }
            if (reconcileOnly) s.retry += 1;
          }
          if (p.status === PAYOUT_STATUS.BROADCASTING) {
            s.waiting += 1; // another worker is mid-broadcast
            continue;
          }

          // A failed attempt can just have moved to RETRY. Defer preflight
          // and any new send until the inbound scanner is healthy again.
          if (reconcileOnly && p.status !== PAYOUT_STATUS.SENT) continue;
          // 2) Broadcast pending / retryable payouts.
          if (p.status === PAYOUT_STATUS.PENDING || p.status === PAYOUT_STATUS.RETRY) {
            // A restored snapshot can say PENDING even though the chain already paid.
            // Preflight before claiming/broadcasting; RPC failures and unknown results never authorize a send.
            let observedFailedAttempt = 0;
            if (typeof verifier === 'function') {
              const prior = await this._verifyReceipt(p, verifier, logger, { preflight: true, nowSec: curSec }, direct, opening);
              if (prior?.reason === 'LEGACY_QUERY_ID_REQUIRES_RECONCILIATION') {
                await this._needsReview(p, prior.reason, liveNowSec(), lease);
                s.review += 1;
                continue;
              }
              if (prior?.reason === 'A9_RECIPIENT_RECEIPT_UNVERIFIED' && age > UNCONFIRMED_REVIEW_SEC) {
                await this._needsReview(p, prior.reason, liveNowSec(), lease);
                s.review += 1;
                continue;
              }
              if (prior?.rpcError || prior?.error || prior?.scanIncomplete
                  || /UNAVAILABLE|INVALID|TRUNCATED|REPEATED/i.test(String(prior?.reason || ''))) {
                s.waiting += 1;
                continue;
              }
              if (prior?.state === 'CONFIRMED' && prior.txHash) {
                await confirm(p, prior, liveNowSec());
                s.confirmed += 1;
                continue;
              }
              if (!['NOT_FOUND', 'FAILED'].includes(prior?.state) || prior?.scanComplete === false) {
                s.waiting += 1;
                continue;
              }
              if (Number.isInteger(prior?.maxFailedAttempt) && prior.maxFailedAttempt > 0) {
                observedFailedAttempt = prior.maxFailedAttempt;
              }
            }
            const broadcaster = p.kind === 'A9' ? a9Broadcaster : refundBroadcaster;
            if (typeof broadcaster !== 'function') {
              s.waiting += 1; // manual refund / payout path; state stays visible
              continue;
            }
            if (p.kind === 'REFUND' && beforeRefund && !await beforeRefund()) {
              s.waiting += 1; // Before claim: do not increment attempts or change query_id.
              continue;
            }
            const baseAttempts = Math.max(Number(p.attempts || 0), observedFailedAttempt);
            if (baseAttempts >= MAX_PAYOUT_ATTEMPTS) {
              await this._needsReview(p, 'max payout attempts reached', liveNowSec(), lease);
              s.review += 1;
              continue;
            }
            const nextAttempt = baseAttempts + 1;
            // P0-2 防双花：按 (kind, orderId, inboundTxHash, nextAttempt) 确定性派生 queryId，
            // 既与历史失败尝试隔离，又能在快照回滚后由 verifyOutboundPayout 完整复算命中。
            const hasDetIdentity = Boolean(String(p.orderId || '').trim() || String(p.inboundTxHash || '').trim());
            const nextQueryId = hasDetIdentity
              ? await derivePayoutQueryId({
                  kind: p.kind,
                  orderId: p.orderId,
                  inboundTxHash: p.inboundTxHash,
                  attempt: nextAttempt,
                })
              : (nextAttempt > 1 ? newQueryId() : p.queryId);
            const queryChanged = String(nextQueryId) !== String(p.queryId || '');
            // 领取任务本身是资金状态写入：queryId 派生与 preflight 核链都可能耗时，
            // 必须用写入点实时时间，且 updatedAt 与租约守卫 nowSec 取同一时刻。
            if (checkout && !(p.kind === 'REFUND' ? ['REFUND_PENDING'] : ['PAYOUT_PENDING', 'PAYOUT_RETRY']).includes(checkout.status)) {
              throw new PresaleError('PAYOUT_CONFLICT', '订单已不可出款', 409);
            }
            if (singleOrder) {
              if (nextAttempt !== 1 || queryChanged || !checkout || !lease) {
                throw new PresaleError('TESTNET_ORDER_RECONCILE_ONLY', '仅允许核对首笔记录', 409);
              }
              await singleOrder.beforeClaim(p);
            }
            const claimSec = liveNowSec();
            const previousAttempt = { attempts: Number(p.attempts || 0), queryId: p.queryId, txHash: p.txHash ?? null };
            const claimPatch = {
              status: PAYOUT_STATUS.BROADCASTING,
              attempts: nextAttempt,
              updatedAt: claimSec,
              queryId: nextQueryId,
              ...((nextAttempt > 1 || queryChanged) ? { txHash: null } : {}),
            };
            const claimed = await this.repo.claimPayout(p.payoutId, [p.status], claimPatch, {
              expectCheckout: { order: checkout, payout: p, received },
              expectUpdatedAt: p.updatedAt,
              expectAttempts: Number(p.attempts || 0),
              expectAmbiguous: Boolean(p.ambiguous),
              lease,
              nowSec: claimSec,
            });
            if (!claimed) {
              const conflict = opening ? {} : await this._payoutInbound(p);
              if (conflict.error) throw new PresaleError(conflict.error, '领取时入账已变化，停止出款', 409);
              if (singleOrder) throw new PresaleError('PAYOUT_CONFLICT', '验收任务已变化', 409);
              continue;
            }
            p.attempts = nextAttempt;
            p.status = PAYOUT_STATUS.BROADCASTING;
            p.updatedAt = claimSec;
            if (nextAttempt > 1 || queryChanged) {
              p.queryId = nextQueryId;
              p.txHash = null;
            }
            // 广播前再次验证租约仍有效：claim 到广播之间租约可能到期或被接管。
            // 若 getRunnerLease 可用而校验不通过，则放弃本轮广播（状态留在 BROADCASTING，
            // 由下一轮 verifier/超时路径核验链上，绝不盲目重发）。
            if (leaseTableAvailable && leaseHeld && typeof this.repo.getRunnerLease === 'function') {
              let live = null;
              try {
                live = await this.repo.getRunnerLease(leaseKey);
              } catch (leaseErr) {
                s.errors.push({ code: 'LEASE_CHECK_FAILED', message: leaseErr?.message || String(leaseErr) });
                s.skipped = true;
                break;
              }
              const broadcastSec = liveNowSec();
              if (!live || live.owner !== leaseOwner || Number(live.epoch || 0) !== Number(lease?.epoch || 0) || Number(live.until || 0) <= broadcastSec) {
                s.errors.push({ code: 'LEASE_LOST_BEFORE_BROADCAST', message: '租约在广播前失效，放弃广播' });
                s.skipped = true;
                break;
              }
            }
            const instruction = this.buildInstruction(p);
            if (singleOrder) await singleOrder.beforeSend(instruction);
            if (typeof this.repo.checkClaimedCheckout !== 'function'
                || !await this.repo.checkClaimedCheckout(checkout, p, lease, liveNowSec(), received)) {
              throw new PresaleError('PAYOUT_CONFLICT', '发送前订单、出款或租约已变化，请先核对', 409);
            }
            let justBroadcast = false;
            let renewalError = null;
            let renewalTimer = null;
            let renewalInFlight = Promise.resolve();
            let renewing = true;
            const scheduleRenewal = () => {
              if (!renewing || !leaseTableAvailable || !leaseHeld || typeof this.repo.renewRunnerLease !== 'function') return;
              const intervalMs = Math.max(1000, Math.floor(Math.max(10, Number(leaseTtlSec || 120)) * 1000 / 3));
              renewalTimer = setTimeout(() => {
                renewalInFlight = (async () => {
                  try {
                    const ok = await this.repo.renewRunnerLease(leaseKey, leaseOwner, leaseTtlSec, liveNowSec(), lease?.epoch ?? null);
                    if (!ok) renewalError = new Error('payout lease lost during broadcast');
                  } catch (error) {
                    renewalError = error;
                  }
                  if (!renewalError) scheduleRenewal();
                })();
              }, intervalMs);
            };
            let sent;
            let broadcastError;
            scheduleRenewal();
            try {
              sent = await broadcaster(instruction);
            } catch (error) {
              broadcastError = error;
            } finally {
              renewing = false;
              if (renewalTimer) clearTimeout(renewalTimer);
              await renewalInFlight;
            }
            if (renewalError) {
              s.errors.push({ payoutId: p.payoutId, code: 'LEASE_RENEW_FAILED', message: String(renewalError?.message || renewalError) });
              s.skipped = true;
              break;
            }
            try {
              if (broadcastError) throw broadcastError;
              if (!sent?.txHash) throw Object.assign(new Error('broadcaster returned no txHash'), { notSent: false });
              const txSec = liveNowSec();
              const sentOk = await this.repo.markPayoutSent(p.payoutId, p.kind, p.orderId, p.inboundTxHash, sent.txHash, txSec, lockOpts());
              if (!sentOk) throw new PresaleError('PAYOUT_CONFLICT', `出账 ${p.payoutId} 乐观锁冲突`, 409);
              p.status = PAYOUT_STATUS.SENT;
              p.txHash = sent.txHash;
              p.updatedAt = txSec;
              justBroadcast = true;
              s.broadcast += 1;
            } catch (e) {
              // Once the signer returned a hash the send may have succeeded. A failed
              // ledger acknowledgement must never turn SENT back into RETRY.
              if (sent?.txHash) throw new PresaleError('PAYOUT_CONFLICT', '发送后记账结果未知，请核对回执', 409);
              if (singleOrder || e?.code === 'PAYOUT_CONFLICT') throw e;
              const uncertain = e?.notSent === false || e?.signal || e?.killed || e?.txHash
                || /timeout|timed?\s*out|ETIMEDOUT|deadline|aborted/i.test(`${e?.code} ${e?.message || e}`);
              const failSec = liveNowSec();
              if (!uncertain && e?.code === 'ACTON_NOT_STARTED' && e.notSent === true) {
                // Undo only our own unspawned claim. Retain the previous attempt's identity
                // for the next chain preflight, including a previous failed transfer's hash.
                const restored = await this.repo.claimPayout(p.payoutId, ['BROADCASTING'], {
                  ...previousAttempt, status: 'RETRY', ambiguous: false, lastError: e.code, updatedAt: failSec,
                }, { expectCheckout: { order: checkout, payout: p, received }, expectUpdatedAt: claimSec,
                  expectAttempts: nextAttempt, expectAmbiguous: false, lease, nowSec: failSec });
                if (!restored) throw new PresaleError('PAYOUT_CONFLICT', '未启动的出账任务已变化', 409);
                s.errors.push({ payoutId: p.payoutId, code: e.code, message: e.code });
                s.retry += 1;
                reconcileOnly = true;
                continue;
              }
              const deterministic = !uncertain && e?.notSent === true;
              const msg = deterministic ? 'DETERMINISTIC_BROADCAST_FAILURE' : 'BROADCAST_UNKNOWN';
              const retryOk = await this.repo.markPayoutRetry(p.payoutId, p.kind, p.orderId, p.inboundTxHash, { ambiguous: !deterministic, lastError: msg }, failSec, lockOpts());
              if (!retryOk) throw new PresaleError('PAYOUT_CONFLICT', `出账 ${p.payoutId} 乐观锁冲突`, 409);
              s.retry += 1;
              if (deterministic || e?.code === 'ACTON_BROADCAST_UNKNOWN') {
                s.errors.push({ payoutId: p.payoutId, code: msg, message: msg });
                if (!deterministic) reconcileOnly = true;
              }
              logger?.log?.(`[presale] payout ${p.payoutId} broadcast failed: ${msg}`);
              continue;
            }
            // 刚广播完成时若立即核验：允许命中 CONFIRMED，但严禁在同一 tick 内因索引延迟被判 FAILED 触发重发
            if (justBroadcast && typeof verifier === 'function') {
              const v = await this._verifyReceipt(p, verifier, logger, undefined, direct, opening);
              if (v?.state === 'CONFIRMED') {
                await confirm(p, v, liveNowSec());
                s.confirmed += 1;
              } else {
                s.waiting += 1;
              }
              continue;
            }
          }

          // 3) Sent -> confirm on chain.
          if (p.status === PAYOUT_STATUS.SENT) {
            if (typeof verifier !== 'function') {
              s.waiting += 1;
              continue;
            }
            const v = await this._verifyReceipt(p, verifier, logger, undefined, direct, opening);
            if (v?.state === 'CONFIRMED') {
              await confirm(p, v, liveNowSec());
              s.confirmed += 1;
            } else if (v?.state === 'FAILED') {
              const retryOk = await this.repo.markPayoutRetry(p.payoutId, p.kind, p.orderId, p.inboundTxHash, { ambiguous: false, lastError: 'on-chain transfer failed' }, liveNowSec(), lockOpts());
              if (!retryOk) throw new PresaleError('PAYOUT_CONFLICT', `出账 ${p.payoutId} 乐观锁冲突`, 409);
              s.retry += 1;
            } else if (liveNowSec() - Number(p.updatedAt || 0) > UNCONFIRMED_REVIEW_SEC) {
              await this._needsReview(p, 'sent but unconfirmed for too long', liveNowSec(), lease);
              s.review += 1;
            } else {
              s.waiting += 1;
            }
          }
        } catch (e) {
          s.errors.push({ payoutId: p.payoutId, code: e?.code || 'PAYOUT_ERR', message: String(e?.message || e) });
        }
      }
    } finally {
      if (leaseTableAvailable && leaseHeld && typeof this.repo.releaseRunnerLease === 'function') {
        await this.repo.releaseRunnerLease(leaseKey, leaseOwner, lease?.epoch ?? null).catch(() => {});
      }
    }
    return s;
  }

  /** Process persistent CHEST_REFERRAL promo card jobs (replaces legacy 6% cash A9 referral). */
  async processReferralCredits(
    nowSec = Math.floor(Date.now() / 1000),
    {
      identityStore = this.identityStore,
      questCardEngine = this.questCardEngine,
      broadcaster = this.broadcaster,
      limit = 20,
    } = {},
  ) {
    const s = { credited: 0, deferred: 0, review: 0, budgetExhausted: 0, cardUnverified: 0 };
    if (!questCardEngine || typeof questCardEngine.processPendingPromoJobs !== 'function') return s;
    const jobRes = await questCardEngine.processPendingPromoJobs({
      nowSec,
      limit,
      identityStore,
      broadcaster,
      orderLookup: (orderId) => this.repo.getOrder(orderId),
      preReservedLookup: async (job) => {
        if (job.channel !== 'CHEST_REFERRAL' || typeof this.repo.getReservation !== 'function') return false;
        const r = await this.repo.getReservation(job.sourceRef);
        return r?.promoCardStatus === 'RESERVED' && Number(r?.promoCardCount || 0) > 0;
      },
    });
    s.credited = Number(jobRes?.completed || 0);
    s.review = Number(jobRes?.review || 0);
    s.budgetExhausted = Number(jobRes?.exhausted || 0);
    return s;
  }

  /**
   * Release presale_promo & CHEST_REFERRAL card quota reservations for expired unpaid orders
   * and refunded/cancelled orders that have NO active/in-flight/ambiguous A9 payout.
   */
  async releaseExpiredOrRefundedReservations(nowSec = Math.floor(Date.now() / 1000), { budgetLedger = this.budgetLedger, questCardEngine = this.questCardEngine, limit = 50, onlyOrderId = null, scanThroughSec=0 } = {}) {
    if (typeof this.repo.releaseExpiredOrRefundedReservations !== 'function') {
      return { expiredReleased: 0, refundedReleased: 0, releasedRaw: '0' };
    }
    return this.repo.releaseExpiredOrRefundedReservations(nowSec, { scanThroughSec,budgetLedger, questCardEngine, limit, onlyOrderId });
  }

  async getOrderReservation(orderId) {
    if (typeof this.repo.getReservation !== 'function') return null;
    return this.repo.getReservation(orderId);
  }

  async getReferralCredit(orderId) {
    return this.repo.getCredit(orderId);
  }

  formatOrder(o, reservation = null) {
    const status = normalizeOrderStatus(o.status, o.payoutTxHash);
    const tonNanoBig = BigInt(o.tonNano);
    const tonNanoStr = tonNanoBig.toString();
    const quote = readCheckoutQuote(o);
    const sourceAvailable = checkoutSourceAvailable(quote, this);
    const quoteState = !quote ? 'REVIEW_REQUIRED' : (sourceAvailable ? 'LOCKED' : 'SOURCE_UNAVAILABLE');
    const skuId = o.skuId || CHEST_MALL_NANO_TO_SKU[tonNanoStr] || null;
    const baseA9Big = BigInt(o.a9AmountRaw);
    const bonusA9Big = status === 'BOX_STORED' && (!quote?.quantity || o.openedCount !== quote.quantity)
      ? 0n : BigInt(o.bonusA9Raw || 0n);
    const out = {
      orderId: o.orderId,
      walletAddress: o.walletAddress,
      referrerId: o.referrerId || null,
      tonNano: tonNanoStr,
      deliveryFeeNano: quote?.deliveryFeeNano ?? null,
      payTonNano: quote?.payTonNano ?? null,
      checkoutQuoteVersion: quote?.version ?? null,
      refundPolicyVersion: quote?.policy ?? null,
      refundFeeNano: quote?.refundFeeNano ?? null,
      userFaultFeeNano: quote?.userFaultFeeNano ?? null,
      quoteState,
      // Keep the immutable quote for receipts and settlement. Only active SKUs offer a payment action.
      paymentAvailable: !o.direct && sourceAvailable && status === PRESALE_STATUS.PENDING_PAYMENT
        && (!skuId || Object.hasOwn(this.catalog, skuId)),
      a9AmountRaw: baseA9Big.toString(),
      baseA9Raw: baseA9Big.toString(),
      bonusA9Raw: bonusA9Big.toString(),
      totalA9Raw: (baseA9Big + bonusA9Big).toString(),
      bonusRolled: Boolean(o.bonusRolled),
      payTo: sourceAvailable ? quote.payTo : null,
      network: quote?.network ?? null,
      memo: o.memo,
      status,
      legacyStatus: status !== o.status ? o.status : null,
      inboundTxHash: o.inboundTxHash || null,
      payoutTxHash: o.payoutTxHash || null,
      refundTonNano: BigInt(o.refundTonNano || 0n).toString(),
      refundReason: o.refundReason || null,
      expiresAt: Number(o.expiresAt || 0) || null,
      createdAt: Number(o.createdAt),
      updatedAt: Number(o.updatedAt),
    };
    if (reservation) {
      out.reservedBonusRaw = BigInt(reservation.reservedBonusRaw || 0n).toString();
      out.reservedReferralRaw = BigInt(reservation.reservedReferralRaw || 0n).toString();
    }
    if (skuId) {
      out.skuId = skuId;
      out.chestRewardVersion = chestRewardVersion(quote);
      out.cardQuotaA9Raw = out.chestRewardVersion === FIXED_CHEST_VERSION ? String(2n * baseA9Big) : null;
      if (quote?.quantity) {
        out.quantity = quote.quantity;
        out.openedCount = status === 'COMPLETED' ? quote.quantity : (o.openedCount ?? 0);
        out.sealedCount = status === 'BOX_STORED' ? quote.quantity - out.openedCount : 0;
      } else if (out.chestRewardVersion === BLIND_CHEST_VERSION) {
        out.blindReward = o.bonusRolled ? blindRewardForBonus(skuId, bonusA9Big) : null;
        if (out.blindReward) out.cardQuotaA9Raw = String(out.blindReward.cards.reduce((sum, { tier, count }) =>
          sum + BigInt(QUEST_CARD_TIERS[tier].faceValueRaw) * BigInt(count), 0n));
      }
      out.issuedCards = o.issuedCards || [];
      out.cardDeliveryStatus = o.cardDeliveryStatus || (this.mintedChestOrderIds.has(o.orderId) ? 'DONE' : null);
      out.openMode = o.openMode || 'INSTANT';
    } else if (o.openMode === 'BOOST') {
      out.openMode = 'BOOST';
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// In-memory repository (local dev server + unit tests). Single-threaded, so each method is
// atomic as long as it does not await between read and write.
// ---------------------------------------------------------------------------
const clone = (o) => (o ? { ...o } : null);

// Keep pending queues bounded and clone only the requested records. Preserve
// the old Array.sort order for malformed timestamps (not a total ordering).
function oldestPage(records, limit, include, timestamp) {
  const compare = (a, b) => timestamp(a) - timestamp(b);
  let malformed = false;
  const page = rankedPage(records.values(), limit, compare, row => {
    if (!include(row)) return false;
    if (!Number.isFinite(timestamp(row))) malformed = true;
    return true;
  });
  if (malformed) return [...records.values()].filter(include).sort(compare).slice(0, limit).map(clone);
  return page.map(clone);
}

const orderTime = row => Number(row.createdAt || 0);

export class MemoryPresaleRepo {
  constructor() {
    this.orders = new Map();
    this.reservations = new Map();
    this.gramReservations = new Set();
    this.releasedUnpaid = new Set();
    this.memoIndex = new Map();
    this.inbound = new Map();
    this.payouts = new Map();
    this.credits = new Map();
    this.cursors = new Map();
    this.leases = new Map();
    this.createOrderQueue = Promise.resolve();
  }

  _unpaid(o, walletKey, nowSec) {
    return o && o.walletKey === walletKey && o.status === PRESALE_STATUS.PENDING_PAYMENT &&
      o.expiresAt >= nowSec && o.expiresAt > 0 && !o.inboundTxHash && !o.payoutTxHash &&
      !o.refundTonNano && !o.lastError && !o.direct &&
      ![...this.inbound.values()].some(i => i.orderId === o.orderId || i.memo === o.memo) &&
      ![...this.payouts.values()].some(p => p.orderId === o.orderId);
  }

  async unpaidActionIds(candidates, walletKey, nowSec) {
    return new Set(candidates.filter(o => this._unpaid(this.orders.get(o.orderId), walletKey, nowSec)).map(o => o.orderId));
  }

  /** 内存版自助取消未付款订单，语义与 D1 条件更新保持一致。 */
  async expireUnpaidOrder(orderId, walletKey, nowSec) {
    const o = this.orders.get(orderId);
    if (!this._unpaid(o, walletKey, nowSec)) return false;
    o.status = PRESALE_STATUS.EXPIRED;
    o.expiresAt = nowSec - 1;
    o.updatedAt = nowSec;
    return true;
  }

  _payoutMatchesLock(p, { expectAttempts = null, expectQueryId = null, lease = null, nowSec = null } = {}) {
    if (!p) return false;
    if (expectAttempts !== null && expectAttempts !== undefined && Number(p.attempts || 0) !== Number(expectAttempts)) return false;
    if (expectQueryId !== null && expectQueryId !== undefined && expectQueryId !== '' && String(p.queryId || '') !== String(expectQueryId)) return false;
    if (lease?.key && lease?.owner && lease?.epoch !== null && lease?.epoch !== undefined) {
      const cur = this.leases.get(String(lease.key));
      if (!cur || cur.ownerId !== String(lease.owner) || Number(cur.epoch || 0) !== Number(lease.epoch)) return false;
      // 与 D1 fencing 一致：租约必须仍在有效期内；否则「到期但无人接管」的旧进程仍可写入。
      if (nowSec === null || nowSec === undefined || !Number.isFinite(Number(nowSec)) || Number(cur.leaseUntil || 0) <= Number(nowSec)) return false;
    }
    return true;
  }

  async acquireRunnerLease(leaseKey, ownerId, ttlSec = 120, nowSec = Math.floor(Date.now() / 1000)) {
    const key = String(leaseKey || '').trim();
    const owner = String(ownerId || '').trim();
    const until = Number(nowSec) + Math.max(10, Number(ttlSec || 120));
    const cur = this.leases.get(key);
    if (cur && cur.leaseUntil >= nowSec && cur.ownerId !== owner) return false;
    this.leases.set(key, { ownerId: owner, leaseUntil: until, updatedAt: nowSec, epoch: Number(cur?.epoch || 0) + 1 });
    return true;
  }

  async getRunnerLease(leaseKey) {
    const cur = this.leases.get(String(leaseKey || '').trim());
    return cur ? { key: String(leaseKey).trim(), owner: cur.ownerId, until: cur.leaseUntil, epoch: Number(cur.epoch || 0) } : null;
  }

  async renewRunnerLease(leaseKey, ownerId, ttlSec = 120, nowSec = Math.floor(Date.now() / 1000), expectedEpoch = null) {
    const key = String(leaseKey || '').trim();
    const cur = this.leases.get(key);
    if (!cur || cur.ownerId !== String(ownerId || '').trim()) return false;
    if (expectedEpoch !== null && expectedEpoch !== undefined && Number(cur.epoch || 0) !== Number(expectedEpoch)) return false;
    // 已过期租约不得被旧 owner 续租复活。
    if (Number(cur.leaseUntil || 0) <= Number(nowSec)) return false;
    cur.leaseUntil = Number(nowSec) + Math.max(10, Number(ttlSec || 120));
    cur.updatedAt = nowSec;
    return true;
  }

  async releaseRunnerLease(leaseKey, ownerId, expectedEpoch = null) {
    const key = String(leaseKey || '').trim();
    const cur = this.leases.get(key);
    if (!cur || cur.ownerId !== String(ownerId || '').trim()) return false;
    if (expectedEpoch !== null && expectedEpoch !== undefined && Number(cur.epoch || 0) !== Number(expectedEpoch)) return false;
    // 软释放：保留 epoch 水位，只清空 owner 并令租约立即到期，避免重新领取从 epoch=1 回退。
    cur.ownerId = '';
    cur.leaseUntil = 0;
    cur.updatedAt = Math.floor(Date.now() / 1000);
    return true;
  }

  _reserves(o, nowSec) {
    return RESERVING_STATUSES.includes(o.status) || (o.status === 'PENDING_PAYMENT' && Number(o.expiresAt) >= nowSec);
  }

  _sumReservedSync(nowSec, walletKey) {
    let reservedA9Raw = 0n;
    let userReservedNano = 0n;
    for (const o of this.orders.values()) {
      if (!this._reserves(o, nowSec)) continue;
      reservedA9Raw += BigInt(o.a9AmountRaw);
      if (o.walletKey === walletKey) userReservedNano += BigInt(o.tonNano);
    }
    return { reservedA9Raw, userReservedNano };
  }

  async sumReserved(nowSec, walletKey) {
    return this._sumReservedSync(nowSec, walletKey);
  }

  _presaleOutstandingA9Sync(nowSec) {
    let sum = 0n;
    const payoutOrderIds = new Set();
    for (const p of this.payouts.values()) {
      if (p.kind !== 'A9') continue;
      if (['PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW', 'CONFIRMED'].includes(p.status)) {
        sum += BigInt(p.amount || '0');
        if (p.orderId) payoutOrderIds.add(p.orderId);
      }
    }
    for (const o of this.orders.values()) {
      if (payoutOrderIds.has(o.orderId)) continue;
      if (o.status === 'PENDING_PAYMENT' && (Number(o.expiresAt || 0) === 0 || Number(o.expiresAt) >= nowSec)) {
        const r = this.reservations.get(o.orderId);
        sum += BigInt(o.a9AmountRaw) + BigInt(r?.reservedBonusRaw || 0n);
      } else if (o.status === 'BOX_STORED') {
        for (const box of o.boxItems) if (!box.openingId) sum += BigInt(box.reward.a9Raw);
      } else if (o.status === 'PAYMENT_CONFIRMED' || o.status === 'NEEDS_REVIEW' || o.status === 'PAID_A9') {
        const r = this.reservations.get(o.orderId);
        const bonus = r?.bonusStatus === 'SETTLED' ? BigInt(r.settledBonusRaw || 0n) : BigInt(r?.reservedBonusRaw || o.bonusA9Raw || 0n);
        sum += BigInt(o.a9AmountRaw) + bonus;
      }
    }
    return sum;
  }

  _presaleOutstandingGramNanoSync(nowSec, gasOnly = false) {
    let sum = 0n;
    const payoutOrderIds = new Set();
    for (const p of this.payouts.values()) {
      if (!['PENDING', 'BROADCASTING', 'RETRY', 'SENT', 'NEEDS_REVIEW'].includes(p.status)) continue;
      if (p.kind === 'REFUND') {
        sum += BigInt(p.amount || 0n) + REFUND_GAS_FEE_NANO;
        if (p.orderId) payoutOrderIds.add(p.orderId);
      } else if (p.kind === 'A9') {
        sum += BigInt(JETTON_TRANSFER_GAS_NANO);
        if (p.orderId) payoutOrderIds.add(p.orderId);
      }
    }
    for (const o of this.orders.values()) {
      if (payoutOrderIds.has(o.orderId)) continue;
      const isPending = ['PENDING_PAYMENT', 'PENDING_TON', 'EXPIRED', 'CANCELLED'].includes(o.status)
        && (!o.expiresAt || Number(o.expiresAt) + LATE_PAYMENT_RESERVE_GRACE_SEC >= nowSec
          || Boolean(o.inboundTxHash) || this.gramReservations.has(o.orderId));
      const isActive = [
        'BOX_STORED', 'PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT',
        'NEEDS_REVIEW', 'PAYMENT_EXCEPTION', 'REFUND_PENDING', 'REFUND_SENT', 'PAID_A9',
      ].includes(o.status);
      if (isPending || isActive) {
        const quote = readCheckoutQuote(o);
        const payTon = BigInt(quote?.payTonNano ?? (BigInt(o.tonNano || 0n) + DELIVERY_GAS_FEE_NANO));
        const principal = gasOnly && !['NEEDS_REVIEW','PAYMENT_EXCEPTION','REFUND_PENDING','REFUND_SENT'].includes(o.status) ? 0n : payTon;
        const deliveries = o.boxItems?.filter(i=>!i.openingId).length ?? quote?.quantity ?? 1;
        sum += principal + BigInt(JETTON_TRANSFER_GAS_NANO) * BigInt(deliveries);
      }
    }
    return sum;
  }

  async createOrderAtomic(order, reservation, options) {
    const pending = this.createOrderQueue.then(() => this._createOrderAtomic(order, reservation, options));
    this.createOrderQueue = pending.catch(() => {});
    return pending;
  }

  async _createOrderAtomic(order, reservation, { guardOrdinary = false, capA9Raw, userQuotaNano, nowSec, budgetLedger = null, inventorySnapshot = null, questCardEngine = null, gasOnly = false }) {
    if (this.orders.has(order.orderId)) return { ok: false, code: 'ORDER_EXISTS' };
    const { reservedA9Raw, userReservedNano } = this._sumReservedSync(nowSec, order.walletKey);
    if (userQuotaNano !== null && userQuotaNano !== undefined && userReservedNano + BigInt(order.tonNano) > userQuotaNano) {
      return { ok: false, code: 'OVER_QUOTA' };
    }
    if (reservedA9Raw >= capA9Raw) return { ok: false, code: 'SOLD_OUT' };
    if (reservedA9Raw + BigInt(order.a9AmountRaw) > capA9Raw) return { ok: false, code: 'EXCEEDS_POOL' };
    if (guardOrdinary && [...this.orders.values()].some(other => {
      if (other.walletKey !== order.walletKey || other.skuId !== order.skuId ||
          (other.openMode || 'INSTANT') !== (order.openMode || 'INSTANT')) return false;
      if (other.boxItems && ['BOX_STORED','COMPLETED'].includes(other.status)) {
        const q = readCheckoutQuote(other);
        const receipt = this._findInbound(other.inboundTxHash);
        return !q?.quantity || q.quantity!==other.boxItems.length || other.lastError ||
          !receipt || receipt.decision!=='CONFIRM' || receipt.orderId!==other.orderId ||
          addressKey(receipt.sender)!==other.walletKey || q.payTonNano!==String(receipt.valueNano) ||
          other.boxItems.some(item=>{
            if (!item.openingId) return other.status==='COMPLETED';
            const p=this.payouts.get('a9:'+item.openingId);
            return !p || p.lastError || p.ambiguous || p.status==='NEEDS_REVIEW' ||
              (other.status==='COMPLETED' && p.status!=='CONFIRMED') || addressKey(p.recipient)!==other.walletKey;
          });
      }
      if (['COMPLETED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE'].includes(other.status)) {
        const quote = readCheckoutQuote(other);
        const intake = [...this.inbound.values()].filter(i => i.orderId === other.orderId || i.memo === other.memo);
        const payouts = [...this.payouts.values()].filter(p => p.orderId === other.orderId || p.inboundTxHash === other.inboundTxHash);
        if (quote?.network !== 'mainnet' || other.lastError || other.walletAddress !== other.walletKey ||
            intake.length !== 1 || payouts.length !== 1) return true;
        const [i] = intake, [p] = payouts;
        if (!ordinarySettlementIdentity({walletKey:other.walletKey, payTo:quote.payTo, sender:i.sender,
              destination:i.toAddress, recipient:p.recipient, refundTo:i.refundTo, inbound:i.txHash,
              payout:p.txHash, receipt:other.payoutTxHash, completed:other.status==='COMPLETED'}) ||
            i.txHash !== other.inboundTxHash || i.orderId !== other.orderId ||
            i.memo !== other.memo || i.anomalyStatus || String(i.valueNano) !== quote.payTonNano ||
            p.inboundTxHash !== i.txHash || p.orderId !== other.orderId ||
            p.status !== 'CONFIRMED' || p.ambiguous || p.lastError) return true;
        if (other.status === 'COMPLETED') {
          const bonus = BigInt(other.bonusA9Raw ?? 0n);
          return i.decision !== 'CONFIRM' || p.kind !== 'A9' || p.payoutId !== 'a9:'+other.orderId ||
            (quote.chestRewardVersion === BLIND_CHEST_VERSION
              ? (!other.bonusRolled || !blindRewardForBonus(other.skuId, bonus))
              : (bonus !== 0n && (other.openMode !== 'BOOST' || !other.bonusRolled))) ||
            String(p.amount) !== String(BigInt(other.a9AmountRaw)+bonus);
        }
        return i.decision !== 'REFUND' || p.kind !== 'REFUND' || p.payoutId !== 'refund:'+i.txHash ||
          String(p.amount) !== String(other.refundTonNano) || BigInt(p.amount) <= 0n ||
          String(p.amount) !== String(BigInt(i.valueNano)-BigInt(quote.refundFeeNano));
      }
      return !(['EXPIRED','CANCELLED'].includes(other.status) && this.releasedUnpaid.has(other.orderId)
        && !other.inboundTxHash && !other.payoutTxHash && !other.lastError);
    })) return {ok:false, code:'DIRECT_ORDER_UNRESOLVED'};
    const unpaid = [...this.orders.values()].filter((o) => o.walletKey === order.walletKey &&
      ['PENDING_PAYMENT', 'PENDING_TON'].includes(o.status) && (!o.expiresAt || Number(o.expiresAt) >= nowSec)).length;
    if (unpaid >= MAX_UNPAID_ORDERS_PER_WALLET) return { ok: false, code: 'PENDING_ORDER_LIMIT' };

    const newPresaleNeed = BigInt(order.a9AmountRaw) + BigInt(reservation.reservedBonusRaw || 0n);
    if (inventorySnapshot?.presale) {
      const used = this._presaleOutstandingA9Sync(nowSec);
      if (used + newPresaleNeed > inventorySnapshot.presale.a9Raw) {
        return { ok: false, code: 'HOT_WALLET_LOW_INVENTORY' };
      }
      // 优先使用链上总余额（gramNano），避免与心跳已扣除责任的净余额（gramAvailableNano）重复扣减。
      const gramCap = inventorySnapshot.presale.gramCapNano
        ?? inventorySnapshot.presale.gramNano
        ?? inventorySnapshot.presale.gramAvailableNano;
      if (gramCap !== null && gramCap !== undefined) {
        const usedGram = this._presaleOutstandingGramNanoSync(nowSec, gasOnly);
        const orderQuote = readCheckoutQuote(order);
        const newPayTon = BigInt(orderQuote?.payTonNano ?? (BigInt(order.tonNano || 0n) + DELIVERY_GAS_FEE_NANO));
        const newGramNeed = (gasOnly ? 0n : newPayTon) + BigInt(JETTON_TRANSFER_GAS_NANO) * BigInt(order.quantity ?? 1) + DEFAULT_REFUND_RESERVE_BUFFER_NANO + DEFAULT_MIN_GRAM_FLOOR_NANO;
        if (usedGram + newGramNeed > BigInt(gramCap)) {
          return {
            ok: false,
            code: 'HOT_WALLET_LOW_INVENTORY',
            message: 'presale hot-wallet GRAM refund/gas reserve insufficient for concurrent orders',
          };
        }
      }
    }

    // Memory-only local rehearsal. D1 uses transactionally persisted holds.
    // Include outstanding orders, and exclude slots already counted as minted.
    if (ALL_CHEST_CATALOG[order.skuId]?.blindRewards && questCardEngine?.batchMinted instanceof Map) {
      const need = maximumChestCardRequirements(order.skuId, BLIND_CHEST_VERSION, order.quantity);
      for (const [id, hold] of this.reservations) {
        if (hold.status === 'RELEASED') continue;
        const previous = this.orders.get(id);
        const quote = readCheckoutQuote(previous);
        if (!quote || !Object.hasOwn(ALL_CHEST_CATALOG, previous.skuId)) continue;
        const plan = questCardEngine.chestDropPlans?.get(id);
        if (plan) {
          for (const slot of plan) if (slot.status === 'PLANNED') need[slot.tier]++;
        } else if (previous.bonusRolled && quote.chestRewardVersion === BLIND_CHEST_VERSION) {
          if (quote.quantity) {
            for (const item of previous.boxItems) if (!item.cardsDelivered)
              for (const {tier, count} of item.reward.cards) need[tier] += count;
            continue;
          }
          const row = blindRewardForBonus(previous.skuId, previous.bonusA9Raw);
          if (!row) return { ok: false, code: 'CARD_INVENTORY_RECONCILIATION_REQUIRED' };
          for (const {tier, count} of row.cards) need[tier] += count;
        } else {
          const max = maximumChestCardRequirements(previous.skuId, chestRewardVersion(quote), quote.quantity);
          for (const tier of Object.keys(need)) need[tier] += max[tier];
        }
      }
      for (const [tier, count] of Object.entries(need)) {
        const pool = tier + '_TRADABLE';
        const held = questCardEngine.promoQuotas?.get('CHEST_REFERRAL:' + tier)?.reservedCount ?? 0;
        const left = GENESIS_BATCH_1_CAPS.pools[pool] - (questCardEngine.batchMinted.get(pool) ?? 0) - held;
        if (count > left) return { ok: false, code: 'CARD_SUPPLY_EXHAUSTED' };
        if (reservation.promoCardTier === tier && count + reservation.promoCardCount > left)
          return { ok: false, code: 'PROMO_CARD_QUOTA_EXHAUSTED' };
      }
    }
    const promoCardCount = Number(reservation.promoCardCount || 0);
    const promoCardTier = reservation.promoCardTier || null;
    let reservedCards = false;
    if (promoCardTier && promoCardCount > 0 && questCardEngine && typeof questCardEngine.reservePromoQuota === 'function') {
      try {
        await questCardEngine.reservePromoQuota({ channel: 'CHEST_REFERRAL', cards: [{ tier: promoCardTier, count: promoCardCount, tradable: true }] }, nowSec);
        reservedCards = true;
      } catch (e) {
        if (e?.code === 'PROMO_CARD_QUOTA_EXHAUSTED' || e?.code === 'PROMO_CARD_QUOTA_UNAVAILABLE') {
          return { ok: false, code: e.code, message: e.message };
        }
        throw e;
      }
    }

    const budgetNeed = BigInt(reservation.reservedBonusRaw || 0n);
    // Mutate synchronously BEFORE any await so concurrent callers cannot double-use inventory/capacity.
    this.orders.set(order.orderId, { ...order });
    this.reservations.set(order.orderId, { ...reservation });
    this.gramReservations.add(order.orderId);
    this.memoIndex.set(order.memo, order.orderId);
    if (budgetNeed > 0n && budgetLedger && typeof budgetLedger.reserve === 'function') {
      try {
        await budgetLedger.reserve('presale_promo', budgetNeed, nowSec);
      } catch (e) {
        this.orders.delete(order.orderId);
        this.reservations.delete(order.orderId);
        this.gramReservations.delete(order.orderId);
        this.memoIndex.delete(order.memo);
        if (reservedCards) {
          await questCardEngine.releasePromoQuota({ channel: 'CHEST_REFERRAL', cards: [{ tier: promoCardTier, count: promoCardCount, tradable: true }] }, nowSec).catch(() => {});
        }
        throw e;
      }
    }
    return { ok: true };
  }

  async getReservation(orderId) { return clone(this.reservations.get(orderId)); }

  async queuePayoutAtomic(orderId, fromStatus, patch, payout, { boxRewards, settledBonusRaw = 0n, unusedBonusRaw = 0n, budgetLedger = null, nowSec = Math.floor(Date.now() / 1000) } = {}) {
    const o = this.orders.get(orderId);
    const r = this.reservations.get(orderId);
    if (!o || o.status !== fromStatus || !r || r.bonusStatus !== 'RESERVED' || this._hasConflictingPayout(payout)) return false;
    const prevOrder = { ...o };
    const prevRes = { ...r };
    // Mutate synchronously BEFORE any await so concurrent callers cannot both settle the same order.
    Object.assign(o, patch);
    if (boxRewards) o.boxItems = boxRewards.map(reward => ({reward, openingId:null}));
    else this.payouts.set(payout.payoutId, { ...payout });
    Object.assign(r, {
      settledBonusRaw: BigInt(settledBonusRaw),
      releasedBonusRaw: BigInt(unusedBonusRaw),
      bonusStatus: 'SETTLED',
      status: ['NONE', 'CREDITED', 'RELEASED'].includes(r.referralStatus) ? 'COMPLETED' : 'ACTIVE',
      updatedAt: nowSec,
    });
    if (unusedBonusRaw > 0n && budgetLedger && typeof budgetLedger.release === 'function') {
      try {
        await budgetLedger.release('presale_promo', unusedBonusRaw, nowSec);
      } catch (e) {
        if (boxRewards) delete o.boxItems;
        Object.assign(o, prevOrder);
        this.payouts.delete(payout.payoutId);
        Object.assign(r, prevRes);
        throw e;
      }
    }
    return true;
  }

  async markReservationBonusSettled(orderId, settledBonusRaw, releasedBonusRaw, nowSec) {
    const r = this.reservations.get(orderId);
    if (!r || r.bonusStatus !== 'RESERVED') return false;
    Object.assign(r, {
      settledBonusRaw: BigInt(settledBonusRaw),
      releasedBonusRaw: BigInt(releasedBonusRaw),
      bonusStatus: 'SETTLED',
      status: ['NONE', 'CREDITED', 'RELEASED'].includes(r.referralStatus) ? 'COMPLETED' : 'ACTIVE',
      updatedAt: nowSec,
    });
    return true;
  }

  async markReservationReferralCredited(orderId, nowSec) {
    const r = this.reservations.get(orderId);
    if (!r || r.referralStatus !== 'RESERVED') return false;
    Object.assign(r, {
      referralStatus: 'CREDITED',
      status: ['SETTLED', 'RELEASED'].includes(r.bonusStatus) ? 'COMPLETED' : 'ACTIVE',
      updatedAt: nowSec,
    });
    return true;
  }

  async releaseExpiredGramReservations(scanThroughSec) {
    let count = 0;
    for (const id of this.gramReservations) {
      const o = this.orders.get(id);
      if (!o || !['EXPIRED','CANCELLED'].includes(o.status) || !o.memo || o.lastError || o.inboundTxHash || o.payoutTxHash
          || !(o.expiresAt > 0 && Number(o.expiresAt) + LATE_PAYMENT_RESERVE_GRACE_SEC < scanThroughSec)
          || [...this.inbound.values()].some(i => i.orderId === id || i.memo === o.memo)
          || [...this.payouts.values()].some(p => p.orderId === id) || this.credits.has(id)) continue;
      this.gramReservations.delete(id);
      this.releasedUnpaid.add(id);
      if (++count === 50) break;
    }
    return count;
  }

  async releaseExpiredOrRefundedReservations(nowSec, { budgetLedger = null, questCardEngine = null, limit = 50, onlyOrderId = null } = {}) {
    let expiredReleased = 0;
    let refundedReleased = 0;
    let releasedTotal = 0n;
    const maxCount = Math.max(1, Number(limit || 50));
    for (const r of this.reservations.values()) {
      if (expiredReleased + refundedReleased >= maxCount) break;
      if (r.status !== 'ACTIVE' || (onlyOrderId && r.orderId !== onlyOrderId)) continue;
      const o = this.orders.get(r.orderId);
      if (!o) continue;
      const hasAnyA9Payout = [...this.payouts.values()].some(
        (p) => p.orderId === o.orderId && p.kind === 'A9' && ['PENDING', 'BROADCASTING', 'SENT', 'RETRY', 'CONFIRMED', 'NEEDS_REVIEW'].includes(p.status),
      );
      const hasAnyCredit = this.credits.has(o.orderId);
      if (hasAnyA9Payout || hasAnyCredit) continue;

      const isExpiredUnpaid = ['PENDING_PAYMENT', 'PENDING_TON'].includes(o.status)
        && ![...this.inbound.values()].some(i => i.anomalyStatus === 'OPEN' && (i.orderId === o.orderId || i.memo === o.memo))
        && !o.inboundTxHash
        && Number(o.expiresAt || 0) > 0
        && Number(o.expiresAt) < nowSec;
      const isRefundedOrCancelled = ['EXPIRED', 'REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'CANCELLED'].includes(o.status);
      if (!isExpiredUnpaid && !isRefundedOrCancelled) continue;

      let delta = 0n;
      if (!r.legacyBackfilled) {
        if (r.bonusStatus === 'RESERVED') delta += BigInt(r.reservedBonusRaw || 0n);
        if (r.referralStatus === 'RESERVED') delta += BigInt(r.reservedReferralRaw || 0n);
      }
      if (isExpiredUnpaid) {
        o.status = PRESALE_STATUS.EXPIRED;
        o.updatedAt = nowSec;
        expiredReleased += 1;
      } else {
        refundedReleased += 1;
      }
      if (r.bonusStatus === 'RESERVED') {
        r.bonusStatus = 'RELEASED';
        r.releasedBonusRaw = BigInt(r.reservedBonusRaw || 0n);
      }
      if (r.referralStatus === 'RESERVED') r.referralStatus = 'RELEASED';
      if (r.promoCardStatus === 'RESERVED' && r.promoCardTier && Number(r.promoCardCount || 0) > 0) {
        r.promoCardStatus = 'RELEASED';
        if (questCardEngine && typeof questCardEngine.releasePromoQuota === 'function') {
          await questCardEngine.releasePromoQuota({ channel: 'CHEST_REFERRAL', cards: [{ tier: r.promoCardTier, count: Number(r.promoCardCount), tradable: true }] }, nowSec).catch(() => {});
        }
      }
      r.status = 'RELEASED';
      r.updatedAt = nowSec;
      if (delta > 0n && budgetLedger && typeof budgetLedger.release === 'function') {
        await budgetLedger.release('presale_promo', delta, nowSec);
        releasedTotal += delta;
      }
    }
    return { expiredReleased, refundedReleased, releasedRaw: releasedTotal.toString() };
  }

  async insertOrderIfCapacity(order, { capA9Raw, userQuotaNano, nowSec }) {
    // Check + insert with no await in between, so concurrent callers cannot both pass the check.
    const { reservedA9Raw, userReservedNano } = this._sumReservedSync(nowSec, order.walletKey);
    if (reservedA9Raw + BigInt(order.a9AmountRaw) > capA9Raw) return false;
    if (userQuotaNano !== null && userQuotaNano !== undefined && userReservedNano + BigInt(order.tonNano) > userQuotaNano) return false;
    this.orders.set(order.orderId, { ...order });
    this.memoIndex.set(order.memo, order.orderId);
    return true;
  }

  async getOrder(id) { return clone(this.orders.get(id)); }
  async getOrderByMemo(memo) { const id = this.memoIndex.get(memo); return id ? clone(this.orders.get(id)) : null; }
  async listOrdersByWallet(walletKey) {
    return [...this.orders.values()].filter((o) => o.walletKey === walletKey).sort((a, b) => b.createdAt - a.createdAt).map(clone);
  }
  async listOrdersByStatus(status, { limit = 100 } = {}) {
    const size = limit == null ? Infinity : Math.max(1, Number(limit) || 100);
    return oldestPage(this.orders, size, row => row.status === status, orderTime);
  }
  async listCompletedBoostOrdersNeedingChest({ limit = 100 } = {}) {
    const size = Math.max(1, Math.min(Number(limit) || 100, 500));
    return oldestPage(this.orders, size, row =>
      row.status === PRESALE_STATUS.COMPLETED && row.openMode === 'BOOST' && !row.bonusRolled, orderTime);
  }
  async listCompletedWalletKeys() {
    const set = new Set();
    for (const o of this.orders.values()) {
      if (o.status === PRESALE_STATUS.COMPLETED && (o.walletKey || o.walletAddress)) {
        set.add(o.walletKey || addressKey(o.walletAddress));
      }
    }
    return [...set];
  }
  _findInbound(txHash) {
    const expected = inboundKey(txHash);
    const keys = [...this.inbound.keys()].filter(key => inboundKey(key) === expected);
    if (keys.length > 1) throw new PresaleError('INBOUND_HASH_CONFLICT', '同一入账有多条历史记录，须人工核对');
    return this.inbound.get(keys[0]);
  }
  _hasOtherPayout(txHash, payoutId) {
    return [...this.payouts.values()].some(p => p.payoutId !== payoutId
      && p.inboundTxHash && inboundKey(p.inboundTxHash) === inboundKey(txHash));
  }

  async getInbound(txHash, { excludeOtherPayouts = false, payoutId } = {}) {
    const row = this._findInbound(txHash);
    if (excludeOtherPayouts && this._hasOtherPayout(txHash, payoutId)) {
      throw new PresaleError('INBOUND_HASH_CONFLICT', '同一入账有其他出款任务，须人工核对');
    }
    return clone(row);
  }

  _hasConflictingPayout(payout) {
    if (!payout) return false;
    if (this.payouts.has(payout.payoutId)) return true;
    for (const existing of this.payouts.values()) {
      if (payout.kind === 'A9' && payout.orderId && existing.kind === 'A9' && existing.orderId === payout.orderId) return true;
      if (payout.kind === 'REFUND' && payout.inboundTxHash && existing.kind === 'REFUND' && existing.inboundTxHash === payout.inboundTxHash) return true;
    }
    return false;
  }

  _patchOwnedOrderSync(kind, orderId, inboundTxHash, allowedFrom, patch) {
    if (!orderId) return false;
    const o = this.orders.get(orderId);
    if (!o || !allowedFrom.includes(o.status)) return false;
    if (kind === 'REFUND' && (!inboundTxHash || o.inboundTxHash !== inboundTxHash)) return false;
    Object.assign(o, patch);
    return true;
  }

  async commitInbound({ inbound, orderUpdate, payout }) {
    if (this._findInbound(inbound.txHash)) return 'REPLAY';
    if (this._hasConflictingPayout(payout)) return 'REPLAY';
    let race = false;
    if (orderUpdate) {
      const o = this.orders.get(orderUpdate.orderId);
      const notExpired = !orderUpdate.notExpiredAt || !o?.expiresAt || Number(o.expiresAt) >= orderUpdate.notExpiredAt;
      if (o && orderUpdate.from.includes(o.status) && notExpired) Object.assign(o, orderUpdate.patch);
      else race = true;
    }
    const row = race
      ? { ...inbound, decision: 'ANOMALY', reason: 'order_state_race', anomalyStatus: ANOMALY_STATUS.OPEN, refundTo: inbound.sender || null }
      : { ...inbound, anomalyStatus: null, refundTo: null };
    if (!race && inbound.anomaly) {
      Object.assign(row, { anomalyStatus: inbound.anomaly.status, refundTo: inbound.anomaly.refundTo });
    }
    delete row.anomaly;
    this.inbound.set(inbound.txHash, row);
    // 发生订单状态竞态时绝不插入孤儿 payout，统一转入 ANOMALY 供审核退款。
    if (payout && !race) this.payouts.set(payout.payoutId, { ...payout });
    return race ? 'ORDER_RACE' : 'OK';
  }

  async listAnomalies(status) {
    return [...this.inbound.values()].filter((r) => r.decision === 'ANOMALY' && (!status || r.anomalyStatus === status)).map(clone);
  }

  async resolveAnomaly(txHash, resolution, payout, orderPatch) {
    const r = this.inbound.get(txHash);
    if (!r || r.decision !== 'ANOMALY' || r.anomalyStatus !== 'OPEN') return false;
    if (this._hasConflictingPayout(payout)) return false;
    Object.assign(r, {
      anomalyStatus: resolution.status,
      faultParty: resolution.faultParty,
      feeNano: resolution.feeNano.toString(),
      resolvedBy: resolution.operator,
      resolvedAt: resolution.resolvedAt,
      resolutionNote: resolution.note,
    });
    if (payout) this.payouts.set(payout.payoutId, { ...payout });
    if (orderPatch) {
      const o = this.orders.get(orderPatch.orderId);
      const boundOk = !orderPatch.inboundTxHash || o?.inboundTxHash === orderPatch.inboundTxHash;
      if (o && boundOk && orderPatch.from.includes(o.status)) Object.assign(o, orderPatch.patch);
    }
    return true;
  }

  async queuePayout(orderId, fromStatus, patch, payout) {
    const o = this.orders.get(orderId);
    if (!o || o.status !== fromStatus || this._hasConflictingPayout(payout)) return false;
    Object.assign(o, patch);
    this.payouts.set(payout.payoutId, { ...payout });
    return true;
  }

  async listOpenPayouts({ limit = 50, reconcileOnly = false, excludedOrderIds = [] } = {}) {
    if (!Array.isArray(excludedOrderIds) || excludedOrderIds.some(id => typeof id !== 'string' || !id)) {
      throw new TypeError('invalid excludedOrderIds');
    }
    const excluded = new Set(excludedOrderIds);
    const size = limit == null ? Infinity : Math.max(1, Number(limit) || 50);
    return oldestPage(this.payouts, size, p => {
      if (p.orderId && excluded.has(p.orderId)) return false;
      return reconcileOnly
        ? ['BROADCASTING', 'SENT'].includes(p.status) || (p.status === 'RETRY' && p.ambiguous)
        : ['PENDING', 'BROADCASTING', 'RETRY', 'SENT'].includes(p.status);
    }, p => Number(p.createdAt));
  }

  async getQueueMetrics(nowSec = Math.floor(Date.now() / 1000)) {
    const ages = (records, include) => {
      let count = 0, oldest = 0;
      for (const row of records.values()) {
        if (!include(row)) continue;
        count++;
        if (oldest === 0 || row.createdAt < oldest) oldest = row.createdAt;
      }
      return { count, age: oldest > 0 ? Math.max(0, nowSec - oldest) : 0 };
    };
    const open = ages(this.payouts, p => ['PENDING', 'BROADCASTING', 'RETRY', 'SENT'].includes(p.status));
    const confirmed = ages(this.orders, o => o.status === 'PAYMENT_CONFIRMED');
    return {
      openPayoutCount: open.count,
      oldestOpenPayoutAgeSec: open.age,
      pendingConfirmCount: confirmed.count,
      oldestPendingConfirmAgeSec: confirmed.age,
    };
  }

  async getPayout(id) { return clone(this.payouts.get(id)); }

  _matchesCheckout({ order, payout, received }) {
    const matches = (row, snapshot) => row && snapshot && Object.keys(snapshot).every(key => row[key] === snapshot[key]);
    if (isOpening(payout.orderId)) return matches(this.payouts.get(payout.payoutId),payout) &&
      order?.items?.every(i=>this.orders.get(i.orderId)?.boxItems[i.number-1]?.openingId===payout.orderId) &&
      order.parents.every(o=>this.orders.get(o.id)?.checkoutQuoteJson===o.quote && this._findInbound(o.hash)?.decision==='CONFIRM');
    return matches(this.payouts.get(payout.payoutId), payout)
      && (!payout.orderId || matches(this.orders.get(payout.orderId), order))
      && matches(this._findInbound(payout.inboundTxHash), received)
      && !this._hasOtherPayout(payout.inboundTxHash, payout.payoutId);
  }

  async checkClaimedCheckout(order, payout, lease, nowSec, received) {
    return payout.status === 'BROADCASTING' && this._payoutMatchesLock(payout, { lease, nowSec })
      && this._matchesCheckout({ order, payout, received });
  }

  async claimPayout(id, fromStatuses, patch, { expectUpdatedAt = null, expectAttempts = null, expectAmbiguous = null, lease = null, nowSec = null, expectCheckout = null } = {}) {
    const p = this.payouts.get(id);
    if (!p || !fromStatuses.includes(p.status)) return false;
    if (expectCheckout && !this._matchesCheckout(expectCheckout)) return false;
    if (expectUpdatedAt !== null && expectUpdatedAt !== undefined && Number(p.updatedAt) !== Number(expectUpdatedAt)) return false;
    if (expectAttempts !== null && Number(p.attempts || 0) !== expectAttempts) return false;
    if (expectAmbiguous !== null && Boolean(p.ambiguous) !== expectAmbiguous) return false;
    if (lease?.key && lease?.owner && lease?.epoch !== null && lease?.epoch !== undefined) {
      const cur = this.leases.get(String(lease.key));
      if (!cur || cur.ownerId !== String(lease.owner) || Number(cur.epoch || 0) !== Number(lease.epoch)) return false;
      if (nowSec === null || nowSec === undefined || !Number.isFinite(Number(nowSec)) || Number(cur.leaseUntil || 0) <= Number(nowSec)) return false;
    }
    Object.assign(p, patch);
    return true;
  }

  async patchPayout(id, patch) { const p = this.payouts.get(id); if (p) Object.assign(p, patch); }

  async patchOrder(id, patch, expect = null) {
    const o = this.orders.get(id);
    if (!o || (expect && !expect.includes(o.status))) return false;
    Object.assign(o, patch);
    return true;
  }

  async markPayoutSent(payoutId, kind, orderId, inboundTxHash, txHash, nowSec, opts = {}) {
    const p = this.payouts.get(payoutId);
    if (!p || !['PENDING', 'BROADCASTING', 'RETRY', 'SENT'].includes(p.status) || !this._payoutMatchesLock(p, { ...opts, nowSec })) return false;
    const nextHash = txHash || p.txHash || null;
    Object.assign(p, { status: 'SENT', txHash: nextHash, ambiguous: false, lastError: null, updatedAt: nowSec });
    const o = orderId ? this.orders.get(orderId) : null;
    const orderHash = nextHash || o?.payoutTxHash || null;
    if (kind === 'A9') {
      this._patchOwnedOrderSync('A9', orderId, inboundTxHash, ['PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT'], {
        status: 'PAYOUT_SENT', payoutTxHash: orderHash, lastError: null, updatedAt: nowSec,
      });
    } else {
      this._patchOwnedOrderSync('REFUND', orderId, inboundTxHash, ['REFUND_PENDING', 'REFUND_SENT'], {
        status: 'REFUND_SENT', payoutTxHash: orderHash, lastError: null, updatedAt: nowSec,
      });
    }
    return true;
  }

  async markPayoutRetry(payoutId, kind, orderId, inboundTxHash, { ambiguous = false, lastError = null } = {}, nowSec, opts = {}) {
    const p = this.payouts.get(payoutId);
    if (!p || !['PENDING', 'BROADCASTING', 'RETRY', 'SENT'].includes(p.status) || !this._payoutMatchesLock(p, { ...opts, nowSec })) return false;
    Object.assign(p, { status: 'RETRY', ambiguous: Boolean(ambiguous), lastError, updatedAt: nowSec });
    if (kind === 'A9') {
      this._patchOwnedOrderSync('A9', orderId, inboundTxHash, ['PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT'], {
        status: 'PAYOUT_RETRY', lastError, updatedAt: nowSec,
      });
    } else {
      this._patchOwnedOrderSync('REFUND', orderId, inboundTxHash, ['REFUND_PENDING', 'REFUND_SENT'], {
        status: 'REFUND_PENDING', lastError, updatedAt: nowSec,
      });
    }
    return true;
  }

  async markPayoutNeedsReview(payoutId, kind, orderId, inboundTxHash, reason, nowSec, opts = {}) {
    const p = this.payouts.get(payoutId);
    if (!p || !['PENDING', 'BROADCASTING', 'RETRY', 'SENT'].includes(p.status) || !this._payoutMatchesLock(p, { ...opts, nowSec })) return false;
    Object.assign(p, { status: 'NEEDS_REVIEW', lastError: reason, updatedAt: nowSec });
    if (kind === 'A9') {
      this._patchOwnedOrderSync('A9', orderId, inboundTxHash, ['PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT'], {
        status: 'NEEDS_REVIEW', lastError: reason, updatedAt: nowSec,
      });
    } else {
      this._patchOwnedOrderSync('REFUND', orderId, inboundTxHash, ['REFUND_PENDING', 'REFUND_SENT'], {
        status: 'NEEDS_REVIEW', lastError: reason, updatedAt: nowSec,
      });
    }
    return true;
  }

  async completeA9(payoutId, orderId, txHash, credit, nowSec, opts = {}) {
    const p = this.payouts.get(payoutId);
    if (!p || p.kind !== 'A9' || p.orderId !== orderId || !validA9Receipt(opts.a9Receipt, txHash, p)
        || !['PENDING', 'BROADCASTING', 'RETRY', 'SENT'].includes(p.status) || !this._payoutMatchesLock(p, { ...opts, nowSec })) return false;
    if (isOpening(orderId)) {
      if (!opts.opening?.items?.length) return false;
      for (const item of opts.opening.items) {
        const o = this.orders.get(item.orderId);
        Object.assign(o.boxItems[item.number-1],{paid:true,hash:txHash});
        if (o.boxItems.every(i=>i.paid)) {
          Object.assign(o,{status:'COMPLETED',payoutTxHash:txHash,updatedAt:nowSec});
          this.gramReservations.delete(o.orderId);
        }
      }
      Object.assign(p,{status:'CONFIRMED',txHash:opts.a9Receipt.senderTxHash,ambiguous:false,lastError:null,updatedAt:nowSec});
      return true;
    }
    const completed = this._patchOwnedOrderSync('A9', orderId, p.inboundTxHash, ['PAYOUT_PENDING', 'PAYOUT_RETRY', 'PAYOUT_SENT'], {
      status: 'COMPLETED', payoutTxHash: txHash, lastError: null, updatedAt: nowSec,
    });
    if (!completed) return false;
    this.gramReservations.delete(orderId);
    Object.assign(p, { status: 'CONFIRMED', txHash: opts.a9Receipt.senderTxHash, ambiguous: false, lastError: null, updatedAt: nowSec });
    if (credit && !this.credits.has(credit.orderId)) this.credits.set(credit.orderId, { ...credit });
    return true;
  }

  async completeRefund(payoutId, orderId, inboundTxHash, txHash, nowSec, opts = {}) {
    const p = this.payouts.get(payoutId);
    if (!p || p.kind !== 'REFUND' || !['PENDING', 'BROADCASTING', 'RETRY', 'SENT'].includes(p.status) || !this._payoutMatchesLock(p, { ...opts, nowSec })) return false;
    Object.assign(p, { status: 'CONFIRMED', txHash: txHash || p.txHash, updatedAt: nowSec });
    const o = orderId ? this.orders.get(orderId) : null;
    this._patchOwnedOrderSync('REFUND', orderId, inboundTxHash, ['REFUND_PENDING', 'REFUND_SENT'], {
      status: 'REFUNDED', payoutTxHash: txHash || o?.payoutTxHash || null, updatedAt: nowSec,
    });
    return true;
  }

  async listCredits(status) { return [...this.credits.values()].filter((c) => c.status === status).map(clone); }
  async getCredit(orderId) { return clone(this.credits.get(orderId)); }
  async claimCredit(orderId, from, to, nowSec) {
    const c = this.credits.get(orderId);
    if (!c || c.status !== from) return false;
    Object.assign(c, { status: to, updatedAt: nowSec });
    return true;
  }
  async patchCredit(orderId, patch) { const c = this.credits.get(orderId); if (c) Object.assign(c, patch); }

  async countOrdersByStatus(status) {
    let n = 0;
    for (const o of this.orders.values()) if (o.status === status) n += 1;
    return n;
  }

  async getScanCursor(walletAddress) {
    const key = addressKey(walletAddress);
    const c = this.cursors.get(key);
    return c ? { ...c } : null;
  }

  async getInboundGap(address) {
    return this.getScanCursor('v2-gap:' + addressKey(address));
  }

  async beginInboundScan(address, nonce, nowSec) {
    if (await this.getInboundGap(address)) throw Error('Inbound scan already pending');
    await this.saveScanCursor('v2-gap:' + addressKey(address), { lt:'0', hash:nonce }, nowSec);
  }

  async finishEmptyScan(address, nonce) {
    const current = await this.getInboundGap(address);
    if (current?.lt !== '0' || current.hash !== nonce) throw Error('Inbound scan changed');
    this.cursors.delete('v2-gap:' + addressKey(address));
  }

  async rememberInboundGap(address, gap, nowSec, nonce = null) {
    const current = await this.getInboundGap(address);
    if (nonce && (current?.lt !== '0' || current.hash !== nonce)) throw Error('Inbound scan changed');
    await this.saveScanCursor('v2-gap:' + addressKey(address), gap, nowSec);
  }

  async saveScanCursor(walletAddress, { lt, hash }, nowSec, gap = null) {
    if (gap?.lt === '0') throw Error('Unknown history cannot commit a cursor');
    if (!lt || !hash) return;
    if (gap) this.cursors.delete('v2-gap:' + addressKey(walletAddress));
    this.cursors.set(addressKey(walletAddress), { lt: String(lt), hash: String(hash), updatedAt: Number(nowSec) });
  }

  /** Deep snapshot for tests (dry-run must leave it unchanged). */
  snapshot() {
    const ser = (m) => JSON.stringify([...m.entries()], (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    return [this.orders, this.inbound, this.payouts, this.credits, this.cursors].map(ser).join('|');
  }
}

/** Backwards-compatible in-memory engine used by server.mjs and tests. */
export class PresaleHotWalletEngine extends PresaleEngine {
  constructor(opts = {}) {
    super({ ...opts, repo: opts.repo || new MemoryPresaleRepo() });
  }
}
