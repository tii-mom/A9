import {directPromos,selectPromoLot,promoGuard} from './inventory-promo.mjs';
import {hasInventory,hasAllocatedOrder} from './inventory.mjs';
// A9 Protocol — Cloudflare D1 / SQLite Atomic Store for Quest Cards and Secondary Market.
// Guarantees single-batch SQLite/D1 atomicity (all-or-nothing rollback via NOT NULL guard assertions),
// PK-enforced txHash replay prevention, voucher freeze on lock, payment-submitted protection,
// persistent chest drop plans, stake intent TTL/cancel, and SQL-indexed market pagination.

import { starterGuard } from './starter-balance.mjs';
import { bindSql } from './d1-statement.mjs';
import { sealedReward, BLIND_CHEST_VERSION, blindChestSpec, FIXED_CHEST_VERSION } from './paid-chest-rewards.mjs';
import { maximumChestCardRequirements } from './chest-card-inventory.mjs';
import { jobRewardVersion } from './chest-job-recovery.mjs';
import { confirmedBlindPayoutSql } from './chest-job-recovery-statements.mjs';
import { matchesWallet, walletForms, storedWallets, walletLookup } from './wallet-lookup.mjs';
import { addressKey, normalizeTonAddress } from './ton-address.mjs';
import { D1V17RewardEngine } from './v17-rewards.mjs';
import { randomHex } from './auth.mjs';
import { marketEvidenceId, marketPaymentStart, requireMarketWalletSnapshot, resolvePartialMarketPayment } from './market-resolution.mjs';
import { createVerifiedAuditStatement } from './audit-log.mjs';
import { buildSupplyConsumeStatements } from './d1-card-supply-reservations.mjs';
import {
  QUEST_CARD_TIERS,
  TIER_ORDER,
  supplyPoolKey,
  DEFAULT_ROUND_SUPPLY_CAPS,
  NEWBIE_FREE_CARD_COUNT,
  newbieIdentity,
  NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR,
  buildNewbieQuotaView,
  MAX_SLOTS_PER_ROUND,
  MAX_NEWBIE_FREE_SLOTS_PER_ROUND,
  FUSION_MEMO_REGEX,
  MARKET_DEFAULT_FEE_BPS,
  MARKET_DISCOUNT_FEE_BPS,
  MARKET_LOCK_TTL_SEC,
  MARKET_MAX_BUYER_LOCKS,
  MARKET_FRONTEND_COUNTDOWN_SEC,
  STAKE_INTENT_TTL_SEC,
  MIN_LISTING_PRICE_RAW,
  QuestCardError,
  normalizeTier,
  normalizeTxHashKey,
  legacyTxHashKeys,
  normalizePromoCardSpecs,
  parsePositiveBigInt,
  computeMarketSplit,
  buildChestDropPlanSlots,
  chestPlanShapes,
  formatCardRecord,
  summarizeCardsByTier,
  formatListingRecord,
  requireOnchainTransfers,
  clampPagination,
  marketPage,
  marketFloors,
  decodeMarketCursor,
  marketTradeQuery,
  marketTradePage,
} from './quest-card-engine.mjs';

export const MARKET_REVIEW_ESCALATION_SEC = 24 * 60 * 60;

async function readBatch(db, statements) {
  const rows = await db.batch(statements);
  if (!Array.isArray(rows) || rows.length !== statements.length ||
      statements.some((_,i) => rows[i]?.success === false || !Array.isArray(rows[i]?.results))) {
    throw new QuestCardError('CARD_READ_UNAVAILABLE', '冲关卡数据暂不可用', 503);
  }
  return rows;
}

// Only the exact canonical TEXT amount can be reconstructed from a published tier.
const CARD_FACE_SQL = TIER_ORDER.map(t => `WHEN '${t}' THEN '${QUEST_CARD_TIERS[t].faceValueRaw}'`).join(' ');

// SQLite INTEGER affinity can still contain a wide integer, REAL, or legacy
// TEXT. Keep the public JSON value; carry a lossless sort key only when needed.
// hex(TEXT) compares as UTF-8 bytes (SQLite BINARY), above all numbers.
const CARD_CREATED_SQL = `CASE WHEN typeof(created_at) = 'integer'
    AND created_at BETWEEN -9007199254740991 AND 9007199254740991 THEN created_at
  ELSE json_array(created_at, typeof(created_at), CASE typeof(created_at)
    WHEN 'integer' THEN CAST(created_at AS TEXT)
    WHEN 'real' THEN printf('%!.26g',created_at)
    ELSE hex(created_at) END) END`;

function compareCardTimes(a, b) {
  const textA = typeof a === 'string', textB = typeof b === 'string';
  if (textA !== textB) return textA ? -1 : 1;
  return a > b ? -1 : a < b ? 1 : 0;
}

// One seek per published tier in the same snapshot. Preserve the exact
// decimal TEXT ordering of the full market response, including large asks.
const OPEN_TIER = "FROM quest_card_listings INDEXED BY idx_quest_card_open_tier_exact_price WHERE status = 'OPEN' AND tier =";
const PRICE_FIELDS = 'ask_a9_raw, created_at, listing_id';
const PRICE_ORDER = `LENGTH(ask_a9_raw), ${PRICE_FIELDS}`;
const FLOOR_SQL = 'SELECT ' + TIER_ORDER.map(tier =>
  `(SELECT ask_a9_raw ${OPEN_TIER} '${tier}' ORDER BY ${PRICE_ORDER} LIMIT 1) AS ${tier}`).join(', ');

const NEWBIE_QUOTA_SQL = `SELECT c.max_supply, c.minted_count, p.cap_count, p.minted_count AS promo_minted,
    p.reserved_count AS promo_reserved,
    COALESCE((SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
      WHERE r.batch_id = c.batch_id AND r.pool_key = c.pool_key AND r.status = 'RESERVED'), 0) AS reserved_count
  FROM quest_card_batch_caps c JOIN quest_card_promo_quotas p ON p.channel = 'NEWBIE_FREE' AND p.tier = 'T1'
  WHERE c.batch_id = 'batch_1' AND c.pool_key = 'T1_NEWBIE_BOUND'`;

function quotaView(supply) {
  if (supply?.max_supply == null) return null;
  return buildNewbieQuotaView({
    promoCap: supply.cap_count,
    promoMinted: supply.promo_minted,
    promoReserved: supply.promo_reserved,
    supplyCap: supply.max_supply,
    supplyMinted: supply.minted_count,
    supplyReserved: supply.reserved_count,
  });
}

function mapCardRow(r) {
  if (!r) return null;
  return formatCardRecord({
    cardId: r.card_id,
    serialNo: r.serial_no,
    ownerUserId: r.owner_user_id,
    ownerWalletKey: r.owner_wallet_key,
    tier: r.tier,
    faceValueRaw: r.face_value_raw,
    tradable: Number(r.tradable) === 1,
    fusable: Number(r.fusable) === 1,
    sourceKind: r.source_kind,
    sourceRef: r.source_ref,
    status: r.status,
    lockedRoundId: r.locked_round_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
}

function mapListingRow(r) {
  if (!r) return null;
  return formatListingRecord({
    starter: r.starter === 1,
    listingId: r.listing_id,
    cardId: r.card_id,
    sellerUserId: r.seller_user_id,
    sellerWalletKey: r.seller_wallet_key,
    sellerWalletAddress: r.seller_wallet_address,
    tier: r.tier,
    faceValueRaw: r.face_value_raw,
    askA9Raw: r.ask_a9_raw,
    feeBps: r.fee_bps,
    status: r.status,
    buyerUserId: r.buyer_user_id,
    buyerWalletKey: r.buyer_wallet_key,
    buyerWalletAddress: r.buyer_wallet_address,
    orderMemo: r.order_memo,
    lockUntil: r.lock_until,
    buyTxHash: r.buy_tx_hash,
    feeTxHash: r.fee_tx_hash,
    appliedVoucherId: r.applied_voucher_id,
    lockedRoundId: r.locked_round_id,
    lockedAt: r.locked_at,
    paymentSubmitted: Number(r.payment_submitted || 0) === 1,
    reconcileStatus: r.reconcile_status,
    sellerNetA9Raw: r.seller_net_a9_raw,
    teamFeeA9Raw: r.team_fee_a9_raw,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
}

function mapPromoJob(row) {
  if (!row) return null;
  return {
    jobId: row.job_id,
    channel: row.channel,
    sourceRef: row.source_ref,
    recipientUserId: row.recipient_user_id,
    skuId: row.sku_id || null,
    cardsJson: row.cards_json,
    status: row.status,
    errorDetail: row.error_detail || null,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function mapTradeRow(row) {
  return {
    listingId: row.listing_id,
    tier: row.tier,
    askA9Raw: String(row.ask_a9_raw),
    filledAt: Number(row.updated_at),
  };
}

function isUniqueConstraintError(err) {
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(String(err?.message || err));
}

function isNotNullAbortError(err) {
  return /NOT NULL constraint failed/i.test(String(err?.message || err));
}

export class D1QuestCardEngine {
  constructor({ db, starterFunds = null, teamWalletAddress = null, onchainTransferVerifier = null, noPaymentVerifier = null, stakeDepositVerifier = null, requireOnchainVerification = false } = {}) {
    if (!db) throw new Error('D1QuestCardEngine requires db');
    this.db = db;
    this.starterFunds = starterFunds;
    this.teamWalletAddress = teamWalletAddress ? String(teamWalletAddress).trim() : null;
    this.teamWalletKey = this.teamWalletAddress ? addressKey(this.teamWalletAddress) : null;
    this.onchainTransferVerifier = onchainTransferVerifier;
    this.noPaymentVerifier = noPaymentVerifier;
    this.requireOnchainVerification = Boolean(requireOnchainVerification);
    this.stakeDepositVerifier = stakeDepositVerifier;
  }

  async _starterChecks(cardId, seller, buyer, ask) {
    if (!this.starterFunds) return [];
    const checks = await this.starterFunds(this.db, cardId, seller, buyer, ask);
    return checks.map(({wallet, receipt}) => this.db.prepare(
      'INSERT INTO p3_guard SELECT 0 WHERE NOT ' + starterGuard()).bind(wallet, receipt));
  }

  _requireTeamWallet() {
    if (!this.teamWalletAddress) {
      throw new QuestCardError('TEAM_WALLET_NOT_CONFIGURED', '团队收款钱包未配置，拒绝执行资金操作', 503);
    }
    return this.teamWalletAddress;
  }

  async _requireOnchainTransfers({ senderAddress, expectedTransfers, minUtime = 0, evidenceId = null }) {
    // Persist continuation in the existing event ledger, so each new Worker/Cron instance
    // advances the same scan without adding a migration or trusting a client-supplied cursor.
    const bytes = new TextEncoder().encode(JSON.stringify([addressKey(senderAddress), expectedTransfers, minUtime]));
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (x) => x.toString(16).padStart(2, '0')).join('');
    const eventId = `qscan_${hash}`;
    const previous = this.requireOnchainVerification
      ? await this.db.prepare("SELECT detail_json FROM quest_card_events WHERE event_id = ? AND event_type = 'PAYMENT_SCAN_PROGRESS'").bind(eventId).first()
      : null;
    let cursor = null;
    try { cursor = JSON.parse(previous?.detail_json || 'null'); } catch { /* restart invalid progress safely */ }
    // Scan cursors can be cleared. Payment observations are permanent, independent of pagination,
    // admin hash filters, Worker restarts and disagreements between the two chain endpoints.
    const recorded = new Set();
    const remember = async hashes => {
      if (!evidenceId) return;
      const keys = hashes.map(normalizeTxHashKey).filter(key => /^[a-f0-9]{64}$/.test(key));
      if (!keys.length) keys.push('unknown');
      if (keys.every(key => recorded.has(key))) return;
      const detail = JSON.stringify(Object.fromEntries(keys.map(key => [key, true])));
      await this.db.prepare(`INSERT INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
        VALUES(?,'PAYMENT_EVIDENCE','system',?,?)
        ON CONFLICT(event_id) DO UPDATE SET detail_json = json_patch(quest_card_events.detail_json, excluded.detail_json)`)
        .bind(evidenceId, detail, Math.floor(Date.now() / 1000)).run();
      keys.forEach(key => recorded.add(key));
    };
    return requireOnchainTransfers({
      verifier: typeof this.onchainTransferVerifier === 'function' ? async (args) => {
        const result = await this.onchainTransferVerifier({ ...args, scanCursor: cursor,
          ...(evidenceId && { onCandidate: tx => remember([tx]) }) });
        if (evidenceId) {
          const seen = [result?.txHash, ...(result?.txHashes || []), ...(result?.candidateTxHashes || []),
            ...(result?.matchedTransfers || []).map(x => x.txHash)].filter(Boolean);
          if (seen.length || result?.verified || result?.partialMatch || result?.matchedCount || result?.conflict
              || result?.rejected || ['A9_RECIPIENT_RECEIPT_UNVERIFIED', 'A9_DELIVERY_INDEX_UNAVAILABLE'].includes(result?.reason)) {
            await remember(seen);
          }
        }
        if (!result?.rpcError) {
          const next = result?.scanIncomplete ? JSON.stringify(result.nextCursor) : null;
          if (next && previous) {
            await this.db.prepare('UPDATE quest_card_events SET detail_json = ? WHERE event_id = ? AND detail_json = ?')
              .bind(next, eventId, previous.detail_json).run();
          } else if (next) {
            await this.db.prepare("INSERT OR IGNORE INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at) VALUES(?,'PAYMENT_SCAN_PROGRESS',?,?,?)")
              .bind(eventId, addressKey(senderAddress), next, Math.floor(Date.now() / 1000)).run();
          } else if (previous) {
            await this.db.prepare('DELETE FROM quest_card_events WHERE event_id = ? AND detail_json = ?')
              .bind(eventId, previous.detail_json).run();
          }
        }
        if (evidenceId && result?.verified === false && (recorded.size ||
            await bindSql(this.db, 'SELECT 1 FROM quest_card_events WHERE event_id = ?', evidenceId).first())) {
          return { ...result, hasPaymentEvidence: true };
        }
        return result;
      } : null,
      required: this.requireOnchainVerification,
      senderAddress,
      expectedTransfers,
      minUtime,
    });
  }

  /** 预检 txHash 是否已占用（仅用于快速拒绝；最终原子唯一性由 quest_card_used_tx_hashes 主键在 db.batch() 内强制保证）。 */
  async _assertTxHashesUnusedD1(hashes) {
    const clean = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).map(normalizeTxHashKey).filter(Boolean))];
    if (!clean.length) return;
    for (const key of clean) {
      const aliases = legacyTxHashKeys(key);
      const dup = await this.db.prepare(`SELECT tx_hash FROM quest_card_used_tx_hashes
        WHERE tx_hash IN (${aliases.map(() => '?').join(',')}) LIMIT 1`).bind(...aliases).first();
      if (dup) throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
    }
  }

  _claimTxHashStmts(hashes, purpose, refId, nowSec) {
    const keys = new Set((Array.isArray(hashes) ? hashes : [hashes]).map(normalizeTxHashKey).filter(Boolean));
    return [...keys].map((key) => {
      const aliases = legacyTxHashKeys(key);
      // Selecting an existing alias deliberately triggers the primary-key guard in this batch.
      return this.db.prepare(`INSERT INTO quest_card_used_tx_hashes(tx_hash, purpose, ref_id, created_at)
        VALUES (COALESCE((SELECT tx_hash FROM quest_card_used_tx_hashes
          WHERE tx_hash IN (${aliases.map(() => '?').join(',')}) LIMIT 1), ?), ?, ?, ?)`)
        .bind(...aliases, key, purpose, String(refId), nowSec);
    });
  }

  _eventStmt(eventType, cardId, actorUserId, detail, nowSec, eventId = null) {
    return this.db
      .prepare(
        `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(eventId || `qce_${randomHex(6)}`, cardId || null, eventType, actorUserId ? String(actorUserId) : null, JSON.stringify(detail || {}), nowSec);
  }

  async _releaseExpiredLocks(nowSec, { checkStakes = false } = {}) {
    // 仅释放未提交付款且不处于对账状态的超时锁单，并同步解冻关联的折扣券
    const release = [
      bindSql(this.db,
        `UPDATE quest_card_discount_vouchers
           SET status = 'AVAILABLE', used_listing_id = NULL, updated_at = ?
           WHERE status = 'LOCKED'
             AND voucher_id IN (
               SELECT applied_voucher_id FROM quest_card_listings
               WHERE status = 'LOCKED' AND applied_voucher_id IS NOT NULL
                 AND lock_until IS NOT NULL AND lock_until <= ?
                 AND team_fee_wallet_address IS NOT NULL AND COALESCE(payment_submitted, 0) = 0 AND reconcile_status IS NULL
                 AND NOT EXISTS(SELECT 1 FROM quest_card_events WHERE event_id = 'market_evidence:' || listing_id || ':' || order_memo)
             )`,
        nowSec, nowSec),
      bindSql(this.db,
        `UPDATE quest_card_listings
           SET status = 'OPEN', buyer_user_id = NULL, buyer_wallet_key = NULL, buyer_wallet_address = NULL,
               order_memo = NULL, lock_until = NULL, applied_voucher_id = NULL, locked_round_id = NULL,
               locked_at = NULL, fee_bps = ?, seller_net_a9_raw = NULL, team_fee_a9_raw = NULL,
               team_fee_wallet_address = NULL, updated_at = ?
           WHERE status = 'LOCKED' AND lock_until IS NOT NULL AND lock_until <= ?
             AND team_fee_wallet_address IS NOT NULL AND COALESCE(payment_submitted, 0) = 0 AND reconcile_status IS NULL
             AND NOT EXISTS(SELECT 1 FROM quest_card_events WHERE event_id = 'market_evidence:' || listing_id || ':' || order_memo)`,
        MARKET_DEFAULT_FEE_BPS, nowSec, nowSec),
    ];
    // Inventory needs these candidates immediately after the two market
    // updates. Keep that order in one D1 call. Market-only reads stop at two.
    if (checkStakes) release.push(this._expiredStakeQuery(nowSec));
    const rows = await this.db.batch(release);
    if (!checkStakes) return;
    if (!Array.isArray(rows) || rows.length !== 3 || release.some((_, i) =>
        rows[i]?.success !== true || rows[i].error != null) || !Array.isArray(rows[2].results)) {
      throw new QuestCardError('CARD_READ_UNAVAILABLE', '冲关卡数据暂不可用', 503);
    }
    return rows[2].results;
  }

  _expiredStakeQuery(nowSec) {
    return bindSql(this.db,
      "SELECT intent_id, card_ids_json FROM quest_card_stake_intents WHERE status = 'PENDING' AND signing_prepared_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
      nowSec);
  }

  async _releaseExpiredInventory(nowSec) {
    const candidates = await this._releaseExpiredLocks(nowSec, { checkStakes: true });
    await this._releaseExpiredStakeIntents(nowSec, candidates);
  }

  async _releaseExpiredStakeIntents(nowSec, expired = null) {
    if (expired === null) {
      const result = await this._expiredStakeQuery(nowSec).all();
      if (result?.success === false || !Array.isArray(result?.results)) {
        throw new QuestCardError('CARD_READ_UNAVAILABLE', '冲关卡数据暂不可用', 503);
      }
      expired = result.results;
    }
    if (!expired.length) return;
    const stmts = [];
    for (const row of expired) {
      stmts.push(
        bindSql(this.db,
          "UPDATE quest_card_stake_intents SET status = 'EXPIRED', updated_at = ? WHERE intent_id = ? AND status = 'PENDING' AND signing_prepared_at IS NULL",
          nowSec, row.intent_id),
      );
      let cids = [];
      try { cids = JSON.parse(row.card_ids_json || '[]'); } catch { cids = []; }
      for (const cid of cids) {
        stmts.push(
          bindSql(this.db,
            `UPDATE quest_cards SET status = 'OWNED', locked_round_id = NULL, updated_at = ?
               WHERE card_id = ? AND status = 'LOCKED_IN_ROUND'
                 AND EXISTS (SELECT 1 FROM quest_card_stake_intents WHERE intent_id = ? AND status = 'EXPIRED')`,
            nowSec, cid, row.intent_id),
        );
      }
    }
    await this.db.batch(stmts);
  }

  async hasActiveObligations({ userId, walletAddress = null }, nowSec = Math.floor(Date.now() / 1000)) {
    await this._releaseExpiredInventory(nowSec);
    const uid = String(userId || '').trim();
    const wKey = walletAddress ? addressKey(walletAddress) : null;
    const reasons = [];

    const lRes = wKey
      ? await bindSql(this.db,
        `SELECT listing_id, status, reconcile_status FROM quest_card_listings
             WHERE (seller_user_id = ? OR buyer_user_id = ? OR seller_wallet_key = ? OR buyer_wallet_key = ?)
               AND (status IN ('OPEN', 'LOCKED') OR reconcile_status IS NOT NULL)
             LIMIT 10`,
        uid, uid, wKey, wKey).all()
      : await bindSql(this.db,
        `SELECT listing_id, status, reconcile_status FROM quest_card_listings
             WHERE (seller_user_id = ? OR buyer_user_id = ?)
               AND (status IN ('OPEN', 'LOCKED') OR reconcile_status IS NOT NULL)
             LIMIT 10`,
        uid, uid).all();
    for (const r of (lRes?.results || [])) {
      reasons.push(`listing:${r.listing_id}:${r.reconcile_status || r.status}`);
    }

    const sRes = wKey
      ? await bindSql(this.db,
        "SELECT intent_id, status FROM quest_card_stake_intents WHERE status IN ('PENDING','REVIEW') AND (user_id = ? OR wallet_key = ?) LIMIT 10",
        uid, wKey).all()
      : await bindSql(this.db,
        "SELECT intent_id, status FROM quest_card_stake_intents WHERE status IN ('PENDING','REVIEW') AND user_id = ? LIMIT 10",
        uid).all();
    for (const r of (sRes?.results || [])) {
      reasons.push(`stake_intent:${r.intent_id}:${r.status}`);
    }
    const paid = await bindSql(this.db,
      'SELECT intent_id FROM quest_card_paid_intents WHERE user_id = ? AND output_card_id IS NULL AND cancelled_at IS NULL LIMIT 10',
      uid).all();
    for (const row of paid?.results || []) reasons.push(`paid_card:${row.intent_id}:PENDING`);
    return { active: reasons.length > 0, reasons };
  }

  async _nextSerial(tier) {
    if (!QUEST_CARD_TIERS[tier]?.serialTracked) return null;
    const row = await bindSql(this.db, 'SELECT COALESCE(MAX(serial_no), 0) AS max_sn FROM quest_cards WHERE tier = ?', tier).first();
    return Number(row?.max_sn || 0) + 1;
  }

  _roundCapsQuery(roundId) {
    return this.db.prepare("SELECT tier, max_supply, minted_count FROM round_card_supply_caps WHERE round_id = ? AND tier IN ('T4','T5')")
      .bind(Number(roundId));
  }

  async getRoundSupplyStatus(roundId) {
    return this._roundCaps(roundId, await this._roundCapsQuery(roundId).all());
  }

  _roundCaps(roundId, result) {
    const rId = Number(roundId);
    const out = {};
    for (const tier of ['T4', 'T5']) {
      const row = result.results.find(r => r.tier === tier);
      const maxSupply = row ? Number(row.max_supply) : DEFAULT_ROUND_SUPPLY_CAPS[tier];
      const mintedCount = row ? Number(row.minted_count) : 0;
      out[tier] = { roundId: rId, tier, maxSupply, mintedCount, remaining: Math.max(0, maxSupply - mintedCount) };
    }
    return out;
  }

  async setRoundSupplyCap({ roundId, tier, maxSupply }, nowSec = Math.floor(Date.now() / 1000)) {
    const t = normalizeTier(tier);
    if (t !== 'T4' && t !== 'T5') throw new QuestCardError('BAD_REQUEST', 'supply cap only applies to T4/T5', 400);
    const rId = Number(roundId);
    const cap = Math.max(0, Math.floor(Number(maxSupply)));
    await bindSql(this.db,
      `INSERT INTO round_card_supply_caps (round_id, tier, max_supply, minted_count, updated_at)
         VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(round_id, tier) DO UPDATE SET max_supply = excluded.max_supply, updated_at = excluded.updated_at`,
      rId, t, cap, nowSec).run();
    const status = await this.getRoundSupplyStatus(rId);
    return status[t];
  }

  _batchDebit(tier, tradable, count, nowSec, roundId = null, sourceKind = null, paidHold = null) {
    const key = supplyPoolKey(tier, tradable, sourceKind);
    if (!key) return [];
    const boundRound = (roundId !== null && roundId !== undefined && roundId !== '')
      ? Math.max(1, Number(roundId))
      : null;
    // D-12：T1_NEWBIE_BOUND 是新人长期活动池，不读取 rounds_cache、不校验 batch_1 的
    // start_round..end_round（1–10 轮窗口只约束按轮直发的 T1_TRADABLE..T5_TRADABLE 与预留）。
    // 仍走同一张批次上限行，保留 max_supply=1,000,000 全局封顶、RESERVED 预留扣减与
    // 透明度/锚定/对账口径；不改 GENESIS_BATCH_1_CAPS 或 0001 库中的锚定参数。
    const newbieLifetimePool = key === 'T1_NEWBIE_BOUND';
    // SupplyConsume in the same batch must already have succeeded for this exact hold.
    const season = paidHold?.ownerType==='CHEST' && boundRound>10;
    const roundGuard = season
      ? "AND EXISTS(SELECT 1 FROM p0_orders z WHERE z.order_id=? AND z.round=? AND z.released=0 AND z.version='S53-v1')"
      : newbieLifetimePool
      ? ''
      : `AND COALESCE(?, (SELECT MAX(round_id) FROM rounds_cache), 1) BETWEEN start_round AND end_round`;
    const binds = season ? [count,nowSec,key,count,paidHold.ownerRef.replace(/:ref$/, ''),boundRound] : newbieLifetimePool ? [count, nowSec, key, count] : [count, nowSec, key, count, boundRound];
    return [
      this.db.prepare(`UPDATE quest_card_batch_caps SET minted_count=minted_count+?, updated_at=?
        WHERE batch_id='batch_1' AND pool_key=? AND minted_count+?+COALESCE((
          SELECT SUM(r.reserved_count) FROM quest_card_supply_reservations r
          WHERE r.batch_id=quest_card_batch_caps.batch_id AND r.pool_key=quest_card_batch_caps.pool_key
            AND r.status='RESERVED'
        ),0)<=max_supply ${roundGuard}`)
        .bind(...binds),
      // A named CHECK constraint aborts the entire D1 transaction when the CAS misses.
      this.db.prepare(`INSERT INTO quest_card_batch_caps(batch_id,pool_key,tier,tradable,max_supply,minted_count,start_round,end_round)
        SELECT 'batch_1',?,?,?,0,-1,1,10 WHERE changes()=0
        ON CONFLICT(batch_id,pool_key) DO UPDATE SET minted_count=-1`).bind(key, tier, Number(tradable)),
    ];
  }

  _checkSupplyError(error) {
    const message = String(error?.message) + ' ' + String(error?.cause);
    if (/no such table: .*quest_card_supply_reservations/i.test(message)) {
      throw new QuestCardError('MIGRATION_0038_REQUIRED', '须先应用迁移 0038', 503);
    }
    if (/no such table: .*quest_card_(batch_caps|supply_anchors)/i.test(message)) {
      throw new QuestCardError('MIGRATION_0031_REQUIRED', '须先应用迁移 0031', 503);
    }
    if (message.includes('BATCH_SUPPLY_CAP_REACHED')) {
      throw new QuestCardError('BATCH_SUPPLY_CAP_REACHED', '本批直发额度已用完或已结束', 409);
    }
  }

  async mintCard(
    { userId, walletAddress = null, tier, tradable = true, fusable = null, sourceKind = 'EVENT', sourceRef = null, roundId = null, enforceSupplyCap = false, chestSlotIndex = null, supplyReservation = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const uid = String(userId || '').trim();
    if (!uid) throw new QuestCardError('BAD_REQUEST', 'userId required', 400);
    const t = normalizeTier(tier);
    const spec = QUEST_CARD_TIERS[t];
    const hasRound = roundId !== null && roundId !== undefined && roundId !== '';
    const rId = hasRound ? Number(roundId) : null;
    const useCap = Boolean(enforceSupplyCap && rId && rId > 0 && (t === 'T4' || t === 'T5'));
    const canFuse = (fusable !== null ? Boolean(fusable) : Boolean(tradable && spec.fusableTo !== null)) && spec.fusableTo !== null;
    const wKey = walletAddress ? addressKey(walletAddress) : null;
    if (supplyReservation && (!tradable || !sourceRef || supplyReservation.ownerRef !== sourceRef ||
        !['CHEST', 'WARMUP'].includes(supplyReservation.ownerType))) {
      throw new QuestCardError('BAD_REQUEST', 'invalid card supply reservation', 400);
    }

    const bySlot=supplyReservation?.ownerType==='CHEST'&&chestSlotIndex!==null&&await hasAllocatedOrder(this.db,sourceRef);
    // 原子配额扣减 + 唯一编号铸造（遇 serial_no 并发冲突自动重试，绝不提前扣减配额）
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const cardId = `qc_${randomHex(6)}`;
      const serialNo = await this._nextSerial(t);
      const stmts = supplyReservation&&!bySlot
        ? buildSupplyConsumeStatements(this.db, { ...supplyReservation, tier: t, count: 1, nowSec })
        : [];
      if(!bySlot)stmts.push(...this._batchDebit(t, tradable, 1, nowSec, supplyReservation?.batchRoundId ?? rId, sourceKind, supplyReservation));
      if (useCap) {
        const defCap = DEFAULT_ROUND_SUPPLY_CAPS[t];
        stmts.push(
          bindSql(this.db,
            `INSERT OR IGNORE INTO round_card_supply_caps (round_id, tier, max_supply, minted_count, updated_at)
               VALUES (?, ?, ?, 0, ?)`,
            rId, t, defCap, nowSec),
          bindSql(this.db,
            `UPDATE round_card_supply_caps
               SET minted_count = minted_count + 1, updated_at = ?
               WHERE round_id = ? AND tier = ? AND minted_count < max_supply`,
            nowSec, rId, t),
          // 原子守卫：若配额已满（changes() = 0），触发 NOT NULL 回滚整批并返回 null
          this.db
            .prepare(
              `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
               VALUES (?, ?, CASE WHEN (SELECT changes()) > 0 THEN 'MINT' ELSE NULL END, ?, ?, ?)`,
            )
            .bind(`qce_${randomHex(6)}`, cardId, uid, JSON.stringify({ tier: t, tradable: Boolean(tradable), fusable: canFuse, sourceKind, sourceRef }), nowSec),
        );
      } else {
        stmts.push(this._eventStmt('MINT', cardId, uid, { tier: t, tradable: Boolean(tradable), fusable: canFuse, sourceKind, sourceRef }, nowSec));
      }
      stmts.push(
        bindSql(this.db,
          `INSERT INTO quest_cards (
               card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw,
               tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OWNED', NULL, ?, ?)`,
          cardId,
            serialNo,
            uid,
            wKey,
            t,
            spec.faceValueRaw,
            tradable ? 1 : 0,
            canFuse ? 1 : 0,
            String(sourceKind || 'EVENT'),
            sourceRef ? String(sourceRef) : null,
            nowSec,
            nowSec),
      );
      if (chestSlotIndex !== null) {
        stmts.push(
          bindSql(this.db,
            `UPDATE quest_card_chest_drop_plans SET status = 'MINTED', card_id = ?, updated_at = ?
             WHERE order_id = ? AND slot_index = ? AND status = 'PLANNED' AND tier = ?
               AND user_id = ? AND wallet_key IS ? AND enforce_supply_cap = ?`,
            cardId, nowSec, sourceRef, chestSlotIndex, t, uid, wKey, enforceSupplyCap ? 1 : 0),
          this.db.prepare(
            `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
             VALUES (?, ?, CASE WHEN changes() = 1 THEN 'CHEST_SLOT_MINTED' ELSE NULL END, ?, '{}', ?)`,
          ).bind(`qce_${randomHex(6)}`, cardId, uid, nowSec),
        );
      }
      try {
        await this.db.batch(stmts);
        const row = await bindSql(this.db, 'SELECT * FROM quest_cards WHERE card_id = ?', cardId).first();
        return mapCardRow(row);
      } catch (e) {
      this._checkSupplyError(e);
        if (chestSlotIndex !== null && isNotNullAbortError(e)) {
          const slot = await bindSql(this.db,
            'SELECT status FROM quest_card_chest_drop_plans WHERE order_id = ? AND slot_index = ?',
            sourceRef, chestSlotIndex).first();
          if (slot?.status !== 'PLANNED') return null;
        }
        if (supplyReservation && isNotNullAbortError(e)) {
          const reservation = await this.db.prepare(`SELECT status,reserved_count FROM quest_card_supply_reservations
            WHERE batch_id='batch_1' AND pool_key=? AND owner_type=? AND owner_ref=?`)
            .bind(`${t}_TRADABLE`, supplyReservation.ownerType, supplyReservation.ownerRef).first();
          if (!reservation || reservation.status !== 'RESERVED' || Number(reservation.reserved_count) < 1) {
            throw new QuestCardError('SUPPLY_RESERVATION_UNAVAILABLE', '卡片预留待核验，请稍后重试', 409);
          }
        }
        if (useCap && isNotNullAbortError(e)) return null;
        if (isUniqueConstraintError(e) && attempt < 4) continue; // Serial collision retry
        throw e;
      }
    }
    throw new QuestCardError('SERIAL_ALLOCATION_CONFLICT', '稀缺卡编号并发冲突，请重试', 409);
  }

  // D-12：新人名额只读视图（与 buildNewbieQuotaView 同口径）。缺表时返回 null，不影响发卡主流程。
  async getNewbieQuota() {
    try {
      return quotaView(await this.db.prepare(NEWBIE_QUOTA_SQL).first());
    } catch (error) {
      if (/no such table/i.test(String(error?.message || error))) return null;
      throw error;
    }
  }

  async claimNewbieCards({ userId, walletAddress = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const { uid, wKey } = newbieIdentity(userId, walletAddress);
    // The old schema only makes user_id unique. Check wallet ownership
    // again inside the debit transaction. A failed NOT NULL guard rolls
    // back the supply debit, all 20 cards and the claim together.
    const previous = `SELECT 1 FROM quest_card_newbie_claims WHERE user_id = ?
      OR ${matchesWallet('wallet_key')} OR user_id IN (${storedWallets('quest_card_newbie_claims', 'user_id')})`;
    const keys = [uid, walletForms(wKey), walletLookup(wKey)];
    const claimed = () => bindSql(this.db, previous, ...keys).first();
    const loadClaimedCards = async () => {
      const existing = await bindSql(this.db,
        "SELECT * FROM quest_cards WHERE owner_user_id = ? AND source_kind = 'NEWBIE_FREE' ORDER BY created_at ASC",
        uid).all();
      return (existing?.results || []).map(mapCardRow);
    };
    const alreadyClaimedResult = async () => {
      const cards = await loadClaimedCards();
      return { claimed: false, alreadyClaimed: true, count: cards.length, cards, newbieQuota: await this.getNewbieQuota() };
    };

    if (await claimed()) return alreadyClaimedResult();
    const spec = QUEST_CARD_TIERS.T1;
    const stmts = [
      ...this._batchDebit('T1', false, NEWBIE_FREE_CARD_COUNT, nowSec, null, 'NEWBIE_FREE'),
      bindSql(this.db,
        `INSERT INTO quest_card_newbie_claims (user_id, wallet_key, card_count, claimed_at)
         VALUES (?, ?, CASE WHEN NOT EXISTS (${previous}) THEN ? END, ?)`,
        uid, wKey, ...keys, NEWBIE_FREE_CARD_COUNT, nowSec),
      bindSql(this.db,
        `UPDATE quest_card_promo_quotas SET minted_count = minted_count + ?, updated_at = ?
         WHERE channel = 'NEWBIE_FREE' AND tier = 'T1' AND reserved_count + minted_count + ? <= cap_count`,
        NEWBIE_FREE_CARD_COUNT, nowSec, NEWBIE_FREE_CARD_COUNT),
      this.db.prepare(
        `INSERT INTO quest_card_events(event_id, card_id, event_type, actor_user_id, detail_json, created_at)
         VALUES (?, NULL, CASE WHEN changes() = 1 THEN 'PROMO_QUOTA_DEBIT' END, ?, ?, ?)`,
      ).bind(`qce_${randomHex(6)}`, uid, JSON.stringify({ channel: 'NEWBIE_FREE', count: NEWBIE_FREE_CARD_COUNT }), nowSec),
    ];
    for (let i = 0; i < NEWBIE_FREE_CARD_COUNT; i += 1) {
      const cid = `qc_${randomHex(6)}`;
      stmts.push(
        bindSql(this.db,
          `INSERT INTO quest_cards (
               card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw,
               tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at
             ) VALUES (?, NULL, ?, ?, 'T1', ?, 0, 1, 'NEWBIE_FREE', ?, 'OWNED', NULL, ?, ?)`,
          cid, uid, wKey, spec.faceValueRaw, `newbie:${uid}:${i + 1}`, nowSec, nowSec),
      );
    }
    stmts.push(this._eventStmt('NEWBIE_CLAIM', null, uid, { count: NEWBIE_FREE_CARD_COUNT }, nowSec));
    try {
      await this.db.batch(stmts);
    } catch (e) {
      const batchCapReached = String(e?.message || '').includes('BATCH_SUPPLY_CAP_REACHED');
      // 并发下同一用户的两笔领取：赢家已提交后，输家可能先撞配额 CHECK/NOT NULL 守卫。
      // 若领取记录已存在则按幂等返回原卡，不误报“名额耗尽”。（整批已回滚，无任何扣减。）
      if (batchCapReached || isNotNullAbortError(e)) {
        if (await claimed()) return alreadyClaimedResult();
      }
      // D-12：新人池 CAS 未命中（全局 1,000,000 张用尽或池行/预留不足）由命名 CHECK 触发。
      // 统一为精确的新人名额耗尽错误码，不再暴露易误解的 BATCH_SUPPLY_CAP_REACHED（“本批已结束”）。
      if (batchCapReached) {
        throw new QuestCardError(NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR.code, NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR.message, NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR.status);
      }
      this._checkSupplyError(e);
      if (isUniqueConstraintError(e)) return alreadyClaimedResult();
      // 渠道配额行（NEWBIE_FREE:T1）不足时，PROMO_QUOTA_DEBIT 守卫以 NOT NULL 中止整批。
      if (isNotNullAbortError(e)) throw new QuestCardError('PROMO_CARD_QUOTA_EXHAUSTED', '新人冲关卡渠道额度已用完', 503);
      throw e;
    }

    const cards = await loadClaimedCards();
    return { claimed: true, alreadyClaimed: false, count: cards.length, cards, newbieQuota: await this.getNewbieQuota() };
  }

  async mintChestCards(
    { userId, walletAddress = null, skuId, orderId, chestRewardVersion = FIXED_CHEST_VERSION, bonusA9Raw, requireReservation = false, roundId = null, inFirst6h = false, randomFn = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const uid = String(userId || '').trim();
    const oid = String(orderId || '').trim();
    if (!uid || !oid) throw new QuestCardError('BAD_REQUEST', 'userId and orderId required', 400);
    const wKey = walletAddress ? addressKey(walletAddress) : null;

    const reconcile = () => new QuestCardError('CHEST_RECONCILIATION_REQUIRED', '订单、预留或发卡计划不匹配', 409);
    const blind = chestRewardVersion === BLIND_CHEST_VERSION;
    const shapes = chestPlanShapes(skuId, chestRewardVersion, bonusA9Raw);
    if (blind) {
      const paid = await this.db.prepare(`SELECT o.* FROM presale_orders o
        WHERE o.order_id=? AND o.status='COMPLETED' AND o.sku_id=? AND o.wallet_key=?
          AND COALESCE(NULLIF(o.tg_user_id,''),o.wallet_key)=? AND o.bonus_a9_raw=?
          AND ${confirmedBlindPayoutSql}`).bind(oid, skuId, wKey, uid, String(bonusA9Raw)).first();
      if (!paid || jobRewardVersion(paid) !== BLIND_CHEST_VERSION) throw reconcile();
    }

    // Initial counts are the pre-draw maxima. On V3 only the winning row
    // remains reserved. Read consumed slots in the same snapshot as the stock.
    const { results: reservations } = await this.db.prepare(`SELECT r.pool_key, r.batch_round_id, r.initial_count,
      r.reserved_count, r.status ${blind ? `, (SELECT COUNT(*) FROM quest_card_chest_drop_plans p
        WHERE p.order_id=r.owner_ref AND p.tier||'_TRADABLE'=r.pool_key AND p.status='MINTED') AS minted` : ''}
      FROM quest_card_supply_reservations r WHERE r.batch_id='batch_1' AND r.owner_type='CHEST' AND r.owner_ref=?`).bind(oid).all();
    const reservedSupply = reservations[0];
    const hasReservedSupply = Boolean(reservedSupply);
    if (hasReservedSupply || requireReservation || blind) {
      const expected = Object.entries(maximumChestCardRequirements(skuId, chestRewardVersion)).filter(([, n]) => n);
      if (expected.length !== reservations.length || expected.some(([tier, count]) =>
        !reservations.some(r => r.pool_key === tier + '_TRADABLE' && r.initial_count === count
          && r.batch_round_id === reservedSupply.batch_round_id))) throw reconcile();
      if (blind) {
        for (const r of reservations) {
          const selected = shapes[0].filter(([tier]) => tier + '_TRADABLE' === r.pool_key).length;
          const remaining = selected - r.minted;
          if (remaining < 0 || r.reserved_count !== remaining
              || r.status !== (remaining > 0 ? 'RESERVED' : selected ? 'CONSUMED' : 'RELEASED')) throw reconcile();
        }
      }
    }
    let planRes = await bindSql(this.db,
      'SELECT * FROM quest_card_chest_drop_plans WHERE order_id = ? ORDER BY slot_index ASC', oid).all();
    let planRows = planRes?.results || [];
    if (!planRows.length) {
      const legacyCard = await bindSql(this.db,
        "SELECT card_id FROM quest_cards WHERE source_kind = 'CHEST' AND source_ref = ? LIMIT 1", oid).first();
      if (legacyCard) {
        planRes = await bindSql(this.db,
          'SELECT * FROM quest_card_chest_drop_plans WHERE order_id = ? ORDER BY slot_index ASC', oid).all();
        planRows = planRes?.results || [];
        if (!planRows.length) {
          throw new QuestCardError('CHEST_RECONCILIATION_REQUIRED', '历史订单已有发卡记录，请核对原始掉落后补发', 409);
        }
      }
    }
    if (!planRows.length) {
      const slots = buildChestDropPlanSlots({ skuId, chestRewardVersion, bonusA9Raw, inFirst6h, roundId: blind ? 0 : roundId, randomFn });
      try {
        await this.db.prepare(`
          INSERT INTO quest_card_chest_drop_plans (
            order_id, slot_index, user_id, wallet_key, sku_id, tier, is_bonus,
            round_id, enforce_supply_cap, status, card_id, created_at, updated_at
          )
          SELECT ?, json_extract(value, '$.slotIndex'), ?, ?, ?, json_extract(value, '$.tier'),
                 json_extract(value, '$.isBonus'), json_extract(value, '$.roundId'),
                 json_extract(value, '$.enforceSupplyCap'), 'PLANNED', NULL, ?, ?
          FROM json_each(?)
          WHERE NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans WHERE order_id = ?)
        `).bind(oid, uid, wKey, String(skuId), nowSec, nowSec, JSON.stringify(slots), oid).run();
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        const existing = await bindSql(this.db, 'SELECT 1 FROM quest_card_chest_drop_plans WHERE order_id = ? LIMIT 1', oid).first();
        if (!existing) throw error;
      }
      planRes = await bindSql(this.db,
        'SELECT * FROM quest_card_chest_drop_plans WHERE order_id = ? ORDER BY slot_index ASC', oid).all();
      planRows = planRes?.results || [];
    }

    // A partial or cross-version plan is evidence for review, never a shorter entitlement.
    const matches = shapes.some(shape =>
      shape.length === planRows.length && planRows.every((row, i) =>
        row.slot_index === i && row.user_id === uid && row.wallet_key === wKey && row.sku_id === skuId
        && row.tier === shape[i][0] && row.is_bonus === shape[i][1] && row.enforce_supply_cap === row.is_bonus
        && row.round_id === (blind ? 0 : planRows[0].round_id)
        && (row.status === 'MINTED' ? !!row.card_id : row.card_id === null && (row.status === 'PLANNED'
          || (row.status === 'SKIPPED_CAP' && row.is_bonus && ['T4','T5'].includes(row.tier))))));
    if (!matches) throw reconcile();

    // 只补原计划中仍为 PLANNED 的卡。
    let newlyMinted = 0;
    for (const slot of planRows) {
      if (slot.status !== 'PLANNED') continue;
      const card = await this.mintCard(
        {
          userId: slot.user_id,
          walletAddress,
          tier: slot.tier,
          tradable: true,
          sourceKind: 'CHEST',
          sourceRef: oid,
          roundId: slot.round_id,
          enforceSupplyCap: Number(slot.enforce_supply_cap) === 1,
          chestSlotIndex: Number(slot.slot_index),
          supplyReservation: hasReservedSupply ? { ownerType: 'CHEST', ownerRef: oid, batchRoundId: Number(reservedSupply.batch_round_id) } : null,
        },
        nowSec,
      );
      if (card) {
        newlyMinted += 1;
      } else if (slot.is_bonus && ['T4', 'T5'].includes(slot.tier)) {
        await bindSql(this.db,
          "UPDATE quest_card_chest_drop_plans SET status = 'SKIPPED_CAP', updated_at = ? WHERE order_id = ? AND slot_index = ? AND status = 'PLANNED'",
          nowSec, oid, slot.slot_index).run();
      }
    }

    if (hasReservedSupply && !blind) {
      await this.db.prepare(`UPDATE quest_card_supply_reservations SET status='RELEASED', reserved_count=0, updated_at=?
        WHERE batch_id='batch_1' AND owner_type='CHEST' AND owner_ref=? AND status='RESERVED'
          AND NOT EXISTS (SELECT 1 FROM quest_card_chest_drop_plans WHERE order_id=? AND status='PLANNED')`)
        .bind(nowSec, oid, oid).run();
    }

    const { results: issued } = await this.db.prepare(`SELECT c.*, p.slot_index, p.is_bonus, p.tier AS planned_tier
      FROM quest_cards c LEFT JOIN quest_card_chest_drop_plans p
        ON p.order_id=c.source_ref AND p.card_id=c.card_id AND p.status='MINTED'
      WHERE c.source_kind='CHEST' AND c.source_ref=? ORDER BY p.slot_index`).bind(oid).all();
    const skipped = blind ? [] : (await this.db.prepare(`SELECT p.slot_index FROM quest_card_chest_drop_plans p
      JOIN round_card_supply_caps cap ON cap.round_id=p.round_id AND cap.tier=p.tier
      WHERE p.order_id=? AND p.status='SKIPPED_CAP' AND p.card_id IS NULL AND p.is_bonus=1
        AND p.tier IN ('T4','T5') AND p.round_id>0 AND cap.minted_count=cap.max_supply`).bind(oid).all()).results;
    if ((blind && (issued.length !== planRows.length || issued.some(row => row.tradable !== 1 || row.fusable !== Number(row.tier !== 'T5'))))
        || new Set(issued.map(row => row.card_id)).size !== issued.length ||
        issued.some(row => row.tier !== row.planned_tier || row.face_value_raw !== QUEST_CARD_TIERS[row.tier]?.faceValueRaw)
        || planRows.some(slot => !issued.some(row => row.slot_index === slot.slot_index)
          && !skipped.some(row => row.slot_index === slot.slot_index))) {
      throw reconcile();
    }
    return {
      minted: newlyMinted > 0,
      newlyMintedCount: newlyMinted,
      cards: issued.map(mapCardRow),
      rareDropped: issued.some(row => (blind || row.is_bonus) && ['T4', 'T5'].includes(row.tier)),
    };
  }

  async listUserCards(userId, { status = null, tier = null, reconcileExpired = true } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    if (reconcileExpired) await this._releaseExpiredInventory(nowSec);
    const uid = String(userId || '').trim();
    // Omit only provable defaults from unchanged, wallet-owned cards. Keep one bounded row per card.
    const args = [uid];
    const fields = `card_id, serial_no, tier, tradable, fusable, source_kind, source_ref, ${CARD_CREATED_SQL}`;
    let sql = `SELECT CASE WHEN owner_wallet_key = owner_user_id AND status = 'OWNED'
        AND locked_round_id IS NULL AND created_at = updated_at
        AND face_value_raw = CASE tier ${CARD_FACE_SQL} END
      THEN json_array(${fields}, 0)
      ELSE json_array(${fields}, face_value_raw, CASE WHEN owner_wallet_key = owner_user_id THEN 1 ELSE owner_wallet_key END,
        status, locked_round_id, updated_at) END AS card
      FROM quest_cards WHERE owner_user_id = ? AND status != 'FUSED_BURNED'`;
    if (status) {
      sql += ' AND status = ?';
      args.push(typeof status === 'string' ? status : null);
    }
    const tierKey = tier && String(tier).trim().toUpperCase();
    // Previously tier validation ran only if a card survived the status filter.
    // Preserve that empty-result case without loading an entire inventory.
    const invalidTier = tier && !TIER_ORDER.includes(tierKey);
    if (tier && !invalidTier) {
      sql += ' AND tier = ?';
      args.push(tierKey);
    }
    // Stream in owner-index order. This API returns every matching card,
    // so a stable JS sort avoids a second D1 read of each row in a temp tree.
    sql += invalidTier ? ' LIMIT 1' : ' ORDER BY status, tier, rowid';
    const claim = 'SELECT EXISTS(SELECT 1 FROM quest_card_newbie_claims WHERE user_id = ?) AS claimed';
    const read = (claimSql) => readBatch(this.db, [
      this.db.prepare(sql).bind(...args),
      bindSql(this.db, claimSql, uid),
      bindSql(this.db, "SELECT * FROM quest_card_discount_vouchers WHERE user_id = ? AND status = 'AVAILABLE'", uid),
      this.db.prepare("SELECT * FROM quest_card_stake_intents WHERE user_id = ? AND status IN ('PENDING','REVIEW') ORDER BY created_at DESC").bind(uid),
    ]);
    // Always return the claim, even without quota rows. Retry this read-only
    // batch only on older databases missing one of the optional tables.
    let rows;
    try {
      rows = await read(`SELECT c.claimed, q.* FROM (${claim}) c LEFT JOIN (${NEWBIE_QUOTA_SQL}) q ON 1`);
    } catch (error) {
      if (!/no such table:\s*(?:main\.)?quest_card_(?:batch_caps|promo_quotas|supply_reservations)\b/i.test(String(error?.message || error))) throw error;
      rows = await read(claim);
    }
    const [res, claims, vRes, siRes] = rows;
    const newbie = claims.results[0];
    if (![0, 1].includes(newbie?.claimed)) throw new QuestCardError('CARD_READ_UNAVAILABLE', '冲关卡数据暂不可用', 503);
    if (invalidTier && res.results.length) normalizeTier(tier);
    let specialTimes;
    let ordered = true;
    // Decode the SQL tuple by index. Reuse one input per request, never D1's
    // rows. formatCardRecord copies every field into a new public record.
    const input = { ownerUserId: uid };
    const items = res.results.map((row, i) => {
      const data = JSON.parse(row.card);
      // A short tuple must end in numeric 0. A truncated long tuple has a TEXT amount here.
      const compact = Array.isArray(data) && data.length === 9 && data[8] === 0 &&
        typeof data[2] === 'string' && Object.hasOwn(QUEST_CARD_TIERS, data[2]);
      if (!compact && (!Array.isArray(data) || data.length !== 13 || typeof data[8] !== 'string')) {
        throw new QuestCardError('CARD_READ_UNAVAILABLE', '冲关卡数据暂不可用', 503);
      }
      const stamp = data[7];
      input.cardId = data[0];
      input.serialNo = data[1];
      input.tier = data[2];
      input.tradable = Number(data[3]) === 1;
      input.fusable = Number(data[4]) === 1;
      input.sourceKind = data[5];
      input.sourceRef = data[6];
      const createdAt = Array.isArray(stamp) ? stamp[0] : stamp;
      if (ordered && i > 0 && input.createdAt < createdAt) ordered = false;
      input.createdAt = createdAt;
      input.faceValueRaw = compact ? QUEST_CARD_TIERS[input.tier].faceValueRaw : data[8];
      input.ownerWalletKey = compact || data[9] === 1 ? uid : data[9];
      input.status = compact ? 'OWNED' : data[10];
      input.lockedRoundId = compact ? null : data[11];
      input.updatedAt = compact ? input.createdAt : data[12];
      const card = formatCardRecord(input);
      if (Array.isArray(stamp)) {
        const value = stamp[0], type = stamp[1], key = stamp[2];
        const time = type === 'integer' ? BigInt(key)
          : type === 'real' ? (Number.isFinite(value) ? Number(key) : value) : key;
        (specialTimes ??= new Map()).set(card, time);
      }
      return card;
    });
    // Skip the sort buffer for already chronological batches, including
    // same-second grants. Legacy timestamps always use the lossless keys.
    if (specialTimes) {
      const time = card => specialTimes.get(card) ?? card.createdAt;
      items.sort((a, b) => compareCardTimes(time(a), time(b)));
    } else if (!ordered) items.sort((a, b) => b.createdAt - a.createdAt);
    const discountVouchers = (vRes?.results || []).map((v) => ({
      voucherId: v.voucher_id,
      userId: v.user_id,
      validRoundId: Number(v.valid_round_id),
      feeBps: Number(v.fee_bps),
      status: v.status,
      usedListingId: v.used_listing_id || null,
      createdAt: Number(v.created_at),
      updatedAt: Number(v.updated_at),
    }));
    const pendingStakeIntents = (siRes?.results || []).map((it) => ({
      intentId: it.intent_id,
      roundId: Number(it.round_id),
      userId: it.user_id,
      walletKey: it.wallet_key,
      walletAddress: it.wallet_address,
      cardIds: JSON.parse(it.card_ids_json || '[]'),
      cardCount: Number(it.card_count),
      freeCardCount: Number(it.free_card_count),
      highestTier: it.highest_tier,
      totalFaceRaw: it.total_face_raw,
      baselineStakeRaw: it.baseline_stake_raw || '0',
      expiresAt: it.expires_at ? Number(it.expires_at) : null,
      // Existing clients render all unresolved stake intents under PENDING.
      status: 'PENDING',
      reconciliationStatus: it.status,
      createdAt: Number(it.created_at),
      updatedAt: Number(it.updated_at),
    }));
    return {
      cards: items,
      summaryByTier: summarizeCardsByTier(items),
      newbieClaimed: Boolean(newbie.claimed),
      newbieQuota: quotaView(newbie),
      discountVouchers,
      pendingStakeIntents,
    };
  }

  async createPaidCardIntent({ userId, walletAddress, kind, tier, cardIds }, nowSec) {
    const recipient = this._requireTeamWallet();
    const expiresAt = nowSec + 300;
    const ids = [...new Set(Array.isArray(cardIds) ? cardIds.map(String) : [])];
    let requiredCount = 1;
    let fuseTradableFlag = 1;
    let fuseBoundNewbieOnly = false;
    if (kind === 'FUSE') {
      if (!ids.length) throw new QuestCardError('FUSION_COUNT_INVALID', '请选择同档位冲关卡参与合成', 400);
      const marks = ids.map(() => '?').join(',');
      const { results } = await this.db.prepare(
        `SELECT card_id, tier, tradable, fusable, source_kind FROM quest_cards WHERE card_id IN (${marks}) AND owner_user_id = ? AND status = 'OWNED'`,
      ).bind(...ids, userId).all();
      if (results?.length !== ids.length) {
        throw new QuestCardError('CARD_NOT_AVAILABLE', '部分冲关卡无法参与合成', 409);
      }
      tier = results[0].tier;
      const spec = QUEST_CARD_TIERS[tier];
      if (!spec?.fusableTo) throw new QuestCardError('FUSION_TIER_FORBIDDEN', `${tier} 为最高档位，不可再向上合成`, 400);
      requiredCount = Number(spec.fusionInputCount);
      if (ids.length !== requiredCount) {
        throw new QuestCardError('FUSION_COUNT_INVALID', `${tier} → ${spec.fusableTo} 合成需要正好 ${requiredCount} 张同档位冲关卡`, 400);
      }
      if (results.some((row) => row.tier !== tier)) {
        throw new QuestCardError('FUSION_TIER_MISMATCH', `合成的 ${requiredCount} 张卡必须为同一档位`, 400);
      }
      if (results.some(c=>c.source_kind==='NEWBIE_FREE') && !results.every(c=>c.source_kind==='NEWBIE_FREE'))
        throw new QuestCardError('FUSION_MIXED_TRADABILITY','新人卡需单独合成',400);
      const hasTradable = results.some((row) => Number(row.tradable) === 1);
      const hasBound = results.some((row) => Number(row.tradable) !== 1);
      if (hasTradable && hasBound) {
        throw new QuestCardError('FUSION_MIXED_TRADABILITY', '严禁混用可交易卡与绑定卡进行合成', 400);
      }
      for (const row of results) {
        if (Number(row.fusable) !== 1) throw new QuestCardError('CARD_NOT_FUSABLE', '该绑定卡不可参与合成', 400);
        if (Number(row.tradable) !== 1 && (tier !== 'T1' || row.source_kind !== 'NEWBIE_FREE')) {
          throw new QuestCardError('CARD_NOT_FUSABLE', '仅新人免费 T1 绑定卡可合成绑定 T2，其他绑定卡不可合成', 400);
        }
      }
      fuseTradableFlag = hasTradable ? 1 : 0;
      fuseBoundNewbieOnly = !hasTradable;
    } else if (kind !== 'OFFICIAL_CAP') {
      throw new QuestCardError('BAD_REQUEST', '未知的冲关卡付款类型', 400);
    }
    const amountRaw = kind === 'FUSE' ? QUEST_CARD_TIERS[tier]?.fusionFeeA9Raw : QUEST_CARD_TIERS[tier]?.officialCapPriceRaw;
    if (!amountRaw) throw new QuestCardError('BAD_REQUEST', '该冲关卡不可付款', 400);
    const key = randomHex(12);
    const intentId = `qpi_${key}`;
    const memo = `${kind === 'FUSE' ? 'fuse' : 'cap'}:${tier}:${BigInt(`0x${key}`)}`;
    const statements = [bindSql(this.db,
      `INSERT INTO quest_card_paid_intents
         (intent_id, user_id, wallet_key, wallet_address, kind, tier, memo, amount_raw, recipient, created_at, expires_at, card_ids_json, required_count, recipe_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'v3')`,
      intentId, userId, addressKey(walletAddress), walletAddress, kind, tier, memo, amountRaw, recipient, nowSec, expiresAt, JSON.stringify(ids), requiredCount)];
    if (kind === 'FUSE') {
      const marks = ids.map(() => '?').join(',');
      const extraClause = fuseBoundNewbieOnly ? " AND source_kind = 'NEWBIE_FREE'" : '';
      statements.push(
        this.db.prepare(`UPDATE quest_cards SET status = 'LOCKED_FOR_FUSION', updated_at = ?
          WHERE card_id IN (${marks}) AND owner_user_id = ? AND tier = ? AND status = 'OWNED' AND tradable = ? AND fusable = 1${extraClause}`)
          .bind(nowSec, ...ids, userId, tier, fuseTradableFlag),
        this.db.prepare(`INSERT INTO quest_card_events (event_id, event_type, actor_user_id, detail_json, created_at)
          VALUES (?, CASE WHEN changes() = ? THEN 'FUSION_PAYMENT_READY' ELSE NULL END, ?, ?, ?)`)
          .bind(`qce_${randomHex(6)}`, ids.length, userId, JSON.stringify({ intentId, requiredCount, recipeVersion: 'v3' }), nowSec),
      );
    }
    try {
      await this.db.batch(statements);
    } catch (error) {
      if (isNotNullAbortError(error)) throw new QuestCardError('CARD_NOT_AVAILABLE', '部分冲关卡无法参与合成', 409);
      throw error;
    }
    return { intentId, kind, tier, requiredCount, recipeVersion: 'v3', amountRaw, recipient, memo, expiresAt };
  }

  async listPaidCardIntents(userId) {
    const { results } = await bindSql(this.db,
      `SELECT intent_id AS intentId, kind, tier, amount_raw AS amountRaw, created_at AS createdAt,
              CASE WHEN EXISTS (SELECT 1 FROM quest_card_events WHERE event_id = 'paid-review:' || intent_id)
                   THEN 'REVIEW' ELSE 'PENDING' END AS status
       FROM quest_card_paid_intents WHERE user_id = ? AND output_card_id IS NULL AND cancelled_at IS NULL ORDER BY created_at DESC LIMIT 50`,
      userId).all();
    return { items: results || [] };
  }

  async confirmPaidCardIntent({ intentId, userId, walletAddress }, nowSec, audit = null) {
    const row = await bindSql(this.db,
      'SELECT * FROM quest_card_paid_intents WHERE intent_id = ? AND user_id = ?', intentId, userId).first();
    if (!row || row.wallet_key !== addressKey(walletAddress)) throw new QuestCardError('INTENT_NOT_FOUND', '付款单不存在', 404);
    if (row.cancelled_at !== null) throw new QuestCardError('PAYMENT_EXPIRED', '付款单未支付，已关闭', 409);
    const existing = async () => {
      const linked = await bindSql(this.db, 'SELECT output_card_id FROM quest_card_paid_intents WHERE intent_id = ?', intentId).first();
      if (!linked?.output_card_id) return null;
      const card = mapCardRow(await bindSql(this.db, 'SELECT * FROM quest_cards WHERE card_id = ?', linked.output_card_id).first());
      return row.kind === 'FUSE' ? { outputCard: card, alreadyCompleted: true } : { card, alreadyCompleted: true };
    };
    const completed = await existing();
    if (completed) return completed;
    if (!this.requireOnchainVerification || !this.onchainTransferVerifier) {
      throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上支付核验未配置', 503);
    }
    row.resolutionAudit = audit;
    try {
      if (row.kind === 'FUSE') {
        return await this.fuseCards({ userId, walletAddress, cardIds: JSON.parse(row.card_ids_json), fusionFeeMemo: row.memo, minUtime: row.created_at, paymentIntent: row }, nowSec);
      }
      return await this.buyOfficialCapCard({ userId, walletAddress, tier: row.tier, memo: row.memo, minUtime: row.created_at, paymentIntent: row }, nowSec);
    } catch (error) {
      const fulfilled = await existing();
      if (fulfilled) return fulfilled;
      throw error;
    }
  }

  _completePaidCardIntentStmt(paymentIntent, cardId, nowSec) {
    return [
      this.db.prepare('UPDATE quest_card_paid_intents SET output_card_id = ? WHERE intent_id = ? AND output_card_id IS NULL AND cancelled_at IS NULL')
        .bind(cardId, paymentIntent.intent_id),
      this.db.prepare(`INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
        VALUES (?, ?, CASE WHEN changes() = 1 THEN 'PAID_CARD_FULFILLED' ELSE NULL END, ?, '{}', ?)`)
        .bind(`qce_${randomHex(6)}`, cardId, paymentIntent.user_id, nowSec),
      ...this._paidIntentAudit(paymentIntent, paymentIntent.resolutionAudit, 'FULFILLED', nowSec),
    ];
  }


  _paidIntentAudit(row, audit, result, nowSec) {
    if (!audit) return [];
    return [createVerifiedAuditStatement(this.db, {
      action: 'admin.cards.paid_intent.reconcile', method: 'POST', statusCode: 200, createdAt: nowSec,
      path: audit.path, operatorId: audit.operatorId, actorHint: audit.actorHint, jti: audit.jti, clientIp: audit.clientIp,
      detail: { intentId: row.intent_id, verificationResult: result },
    })];
  }

  async _reconcilePaidIntent(row, nowSec, verifyNoPayment, audit = null) {
    try {
      const fulfilled = await this.confirmPaidCardIntent({
        intentId: row.intent_id, userId: row.user_id, walletAddress: row.wallet_address,
      }, nowSec, audit);
      return { intentId: row.intent_id, status: 'FULFILLED', card: fulfilled.outputCard || fulfilled.card };
    } catch (error) {
      if (error?.code !== 'ONCHAIN_TX_PENDING') throw error;
      if (!error.emptyScan) throw new QuestCardError('PAID_INTENT_UNRESOLVED', '付款记录仍待核验，请保留原单', 409);
    }
    const proof = await verifyNoPayment({
      orderId: row.intent_id, senderAddress: row.wallet_address, minUtime: row.created_at, expiresAt: row.expires_at,
      paymentRecipients: [row.recipient], paymentMemo: row.memo,
    });
    if (proof?.state !== 'FINAL_NO_PAYMENT' || !Number.isSafeInteger(proof.coveredThrough) || proof.coveredThrough <= row.expires_at) {
      throw new QuestCardError('PAID_INTENT_UNRESOLVED', '链上付款仍待核验，请保留原单', 409);
    }
    const ids = JSON.parse(row.card_ids_json);
    const statements = [
      this.db.prepare(`UPDATE quest_card_paid_intents SET cancelled_at = ?
        WHERE intent_id = ? AND output_card_id IS NULL AND cancelled_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM quest_card_events WHERE event_id = 'paid_evidence:' || intent_id)`).bind(nowSec, row.intent_id),
      this.db.prepare(`INSERT INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
        VALUES (?,CASE WHEN changes() = 1 THEN 'PAID_CARD_NO_PAYMENT' ELSE NULL END,?,?,?)`)
        .bind('paid-release:' + row.intent_id, row.user_id, JSON.stringify({ intentId: row.intent_id, coveredThrough: proof.coveredThrough }), nowSec),
    ];
    if (row.kind === 'FUSE') statements.push(
      this.db.prepare(`UPDATE quest_cards SET status = 'OWNED', updated_at = ?
        WHERE status = 'LOCKED_FOR_FUSION' AND owner_user_id = ? AND card_id IN (${ids.map(() => '?').join(',')})`)
        .bind(nowSec, row.user_id, ...ids),
      this.db.prepare(`INSERT INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
        VALUES (?,CASE WHEN changes() = ? THEN 'FUSION_INPUTS_RELEASED' ELSE NULL END,?,?,?)`)
        .bind('paid-inputs:' + row.intent_id, ids.length, row.user_id, JSON.stringify({ intentId: row.intent_id }), nowSec),
    );
    try {
      await this.db.batch([...statements, ...this._paidIntentAudit(row, audit, 'FINAL_NO_PAYMENT', nowSec)]);
    } catch (error) {
      if (isNotNullAbortError(error) && await bindSql(this.db,
        'SELECT 1 FROM quest_card_events WHERE event_id = ?', 'paid_evidence:' + row.intent_id).first()) {
        throw new QuestCardError('PAID_INTENT_UNRESOLVED', '付款记录已更新，请重新核验原单', 409);
      }
      throw error;
    }
    return { intentId: row.intent_id, status: 'CANCELLED' };
  }

  async resolvePaidCardIntent({ intentId, audit, nowSec }) {
    if (audit?.scope !== 'admin:write' || !audit.operatorId) throw new QuestCardError('FORBIDDEN', '管理写权限必需', 403);
    const lookup = () => bindSql(this.db, 'SELECT * FROM quest_card_paid_intents WHERE intent_id = ?', intentId).first();
    const row = await lookup();
    if (!row) throw new QuestCardError('INTENT_NOT_FOUND', '付款单不存在', 404);
    const terminal = (r) => r?.cancelled_at != null ? 'CANCELLED' : r?.output_card_id ? 'FULFILLED' : null;
    if (terminal(row)) return { intentId, status: terminal(row) };
    if (nowSec < row.expires_at + 86400) throw new QuestCardError('PAID_REVIEW_TOO_EARLY', '付款单尚未到人工复核时间', 409);
    if (!this.noPaymentVerifier) throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上付款复核未配置', 503);
    try {
      return await this._reconcilePaidIntent(row, nowSec, this.noPaymentVerifier, audit);
    } catch (error) {
      const status = terminal(await lookup());
      if (status) return { intentId, status };
      throw error;
    }
  }

  async reconcileExpiredPaidCardIntents(nowSec, verifyNoPayment) {
    const { results } = await bindSql(this.db,
      `SELECT * FROM quest_card_paid_intents
       WHERE output_card_id IS NULL AND cancelled_at IS NULL AND expires_at <= ?
       ORDER BY last_check_at, expires_at, intent_id LIMIT 20`,
      nowSec).all();
    const failures = [];
    for (const row of results || []) {
      try {
        await this._reconcilePaidIntent(row, nowSec, verifyNoPayment);
      } catch (error) {
        if (nowSec >= row.expires_at + 86400 && (error?.code === 'PAID_INTENT_UNRESOLVED' || error?.hasPaymentEvidence)) {
          await this.db.prepare(`INSERT OR IGNORE INTO quest_card_events(event_id,event_type,actor_user_id,detail_json,created_at)
            SELECT ?, 'PAID_CARD_REVIEW', user_id, ?, ? FROM quest_card_paid_intents
            WHERE intent_id = ? AND output_card_id IS NULL AND cancelled_at IS NULL`)
            .bind('paid-review:' + row.intent_id, JSON.stringify({ intentId: row.intent_id }), nowSec, row.intent_id).run();
        } else if (!['PAID_INTENT_UNRESOLVED', 'ONCHAIN_SCAN_INCOMPLETE'].includes(error?.code)) {
          failures.push(error);
        }
      } finally {
        await bindSql(this.db, 'UPDATE quest_card_paid_intents SET last_check_at = ? WHERE intent_id = ?', nowSec, row.intent_id).run();
      }
    }
    if (failures.length) throw failures[0];
  }

  async fuseCards(
    { userId, walletAddress, cardIds, fusionFeeTxHash = null, fusionFeeMemo = null, minUtime = 0, paymentIntent = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const teamWallet = paymentIntent?.recipient || this._requireTeamWallet();
    const inputStatus = paymentIntent ? 'LOCKED_FOR_FUSION' : 'OWNED';
    const uid = String(userId || '').trim();
    if (!uid || !walletAddress) throw new QuestCardError('BAD_REQUEST', 'userId and walletAddress required', 400);
    if (this.requireOnchainVerification && (!fusionFeeMemo || (!paymentIntent && !FUSION_MEMO_REGEX.test(String(fusionFeeMemo))))) {
      throw new QuestCardError('FUSION_MEMO_INVALID', '合成费 memo 缺失或格式错误（须为 fuse:T1..T4:<ts>）', 400);
    }
    const ids = [...new Set((Array.isArray(cardIds) ? cardIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (!ids.length) {
      throw new QuestCardError('FUSION_COUNT_INVALID', '请选择同档位冲关卡参与合成', 400);
    }

    const placeholders = ids.map(() => '?').join(',');
    const rowsRes = await this.db.prepare(`SELECT * FROM quest_cards WHERE card_id IN (${placeholders})`).bind(...ids).all();
    const rows = rowsRes?.results || [];
    if (rows.length !== ids.length) throw new QuestCardError('CARD_NOT_FOUND', '部分冲关卡不存在', 404);

    const baseTier = rows[0].tier;
    const spec = QUEST_CARD_TIERS[baseTier];
    if (!spec?.fusableTo) {
      throw new QuestCardError('FUSION_TIER_FORBIDDEN', `${baseTier} 为最高档位，不可再向上合成`, 400);
    }
    const requiredCount = paymentIntent?.required_count != null ? Number(paymentIntent.required_count) : Number(spec.fusionInputCount);
    if (ids.length !== requiredCount) {
      throw new QuestCardError('FUSION_COUNT_INVALID', `${baseTier} → ${spec.fusableTo} 合成需要正好 ${requiredCount} 张同档位冲关卡`, 400);
    }
    const expectedFeeRaw = paymentIntent?.amount_raw || spec.fusionFeeA9Raw;

    let hasTradable = false;
    let hasBound = false;
    for (const r of rows) {
      if (r.owner_user_id !== uid) throw new QuestCardError('FORBIDDEN', '只能合成自己持有的冲关卡', 403);
      if (r.tier !== baseTier) throw new QuestCardError('FUSION_TIER_MISMATCH', `合成的 ${requiredCount} 张卡必须为同一档位`, 400);
      if (r.status !== inputStatus) throw new QuestCardError('CARD_NOT_AVAILABLE', '挂单中或已锁定的冲关卡不可合成', 409);
      if (Number(r.tradable) === 1) hasTradable = true;
      else hasBound = true;
    }
    if (hasTradable && hasBound) {
      throw new QuestCardError('FUSION_MIXED_TRADABILITY', '严禁混用可交易卡与绑定卡进行合成', 400);
    }
    for (const r of rows) {
      if (Number(r.fusable) !== 1) throw new QuestCardError('CARD_NOT_FUSABLE', '该绑定卡不可参与合成', 400);
      if (Number(r.tradable) !== 1 && (baseTier !== 'T1' || r.source_kind !== 'NEWBIE_FREE')) {
        throw new QuestCardError('CARD_NOT_FUSABLE', '仅新人免费 T1 绑定卡可合成绑定 T2，其他绑定卡不可合成', 400);
      }
    }

    let txHashesToClaim = [];
    let verifiedFusionTxHash = null;
    if (this.requireOnchainVerification) {
      const proof = await this._requireOnchainTransfers({
        senderAddress: walletAddress,
        evidenceId: paymentIntent && 'paid_evidence:' + paymentIntent.intent_id,
        expectedTransfers: [{ destination: teamWallet, minAmountRaw: expectedFeeRaw, memo: fusionFeeMemo }],
        minUtime,
      });
      verifiedFusionTxHash = proof.txHash;
      txHashesToClaim = proof.txHashes;
      await this._assertTxHashesUnusedD1(txHashesToClaim);
    } else if (fusionFeeTxHash) {
      txHashesToClaim = [String(fusionFeeTxHash).trim()];
      await this._assertTxHashesUnusedD1(txHashesToClaim);
    }

    const outSpec = QUEST_CARD_TIERS[spec.fusableTo];
    const wKey = addressKey(walletAddress);
    const newbieInputs = rows.filter(c=>c.source_kind==='NEWBIE_FREE').length;
    if (newbieInputs && newbieInputs!==rows.length) throw new QuestCardError('FUSION_MIXED_TRADABILITY','新人卡需单独合成',400);
    const outTradable = hasTradable && !newbieInputs ? 1 : 0;
    const outFusable = (outTradable && outSpec.fusableTo !== null) ? 1 : 0;
    const inputTradableFlag = hasTradable ? 1 : 0;
    const boundExtraClause = hasTradable ? '' : " AND source_kind = 'NEWBIE_FREE'";
    const effectiveTxHash = verifiedFusionTxHash || fusionFeeTxHash || null;

    // 单批原子事务（含 T4/T5 编号分配冲突重试）：占用 txHash + 烧毁输入卡 + 校验 changes() = requiredCount + 铸造新卡 + 核销付款单
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const outId = `qc_${randomHex(6)}`;
      const serialNo = await this._nextSerial(spec.fusableTo);
      const stmts = [
        ...this._claimTxHashStmts(txHashesToClaim, 'FUSE', outId, nowSec),
        this.db
          .prepare(
            `UPDATE quest_cards
             SET status = 'FUSED_BURNED', updated_at = ?
             WHERE card_id IN (${placeholders}) AND owner_user_id = ? AND tier = ? AND status = ? AND tradable = ? AND fusable = 1${boundExtraClause}`,
          )
          .bind(nowSec, ...ids, uid, baseTier, inputStatus, inputTradableFlag),
        this.db
          .prepare(
            `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
             VALUES (?, ?, CASE WHEN (SELECT changes()) = ? THEN 'FUSE' ELSE NULL END, ?, ?, ?)`,
          )
          .bind(
            `qce_${randomHex(6)}`,
            outId,
            requiredCount,
            uid,
            JSON.stringify({
              fromTier: baseTier,
              toTier: spec.fusableTo,
              requiredCount,
              recipeVersion: paymentIntent?.recipe_version || 'v3',
              outputTradable: Boolean(outTradable),
              burnedCardIds: ids,
              fusionFeeA9Raw: expectedFeeRaw,
              teamWalletAddress: teamWallet,
              fusionFeeTxHash: effectiveTxHash,
            }),
            nowSec,
          ),
        bindSql(this.db,
          `INSERT INTO quest_cards (
               card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw,
               tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'FUSION', ?, 'OWNED', NULL, ?, ?)`,
          outId, serialNo, uid, wKey, spec.fusableTo, outSpec.faceValueRaw, outTradable, outFusable, effectiveTxHash || ids[0], nowSec, nowSec),
      ];

      if (paymentIntent) stmts.push(...this._completePaidCardIntentStmt(paymentIntent, outId, nowSec));
      try {
        await this.db.batch(stmts);
        const outRow = await bindSql(this.db, 'SELECT * FROM quest_cards WHERE card_id = ?', outId).first();
        return {
          outputCard: mapCardRow(outRow),
          burnedCount: requiredCount,
          fusionFeeA9Raw: expectedFeeRaw,
          teamWalletAddress: teamWallet,
        };
      } catch (e) {
        if (isUniqueConstraintError(e)) {
          if (/quest_card_used_tx_hashes/i.test(String(e?.message || e))) {
            throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
          }
          if (outSpec.serialTracked && attempt < 4) continue;
          throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
        }
        if (isNotNullAbortError(e)) throw new QuestCardError('CARD_NOT_AVAILABLE', '并发冲突：部分冲关卡状态已变更，已完整回滚', 409);
        throw e;
      }
    }
    throw new QuestCardError('SERIAL_ALLOCATION_CONFLICT', '稀缺卡编号并发冲突，请重试', 409);
  }

  async getPromoQuota(channel, tier) {
    const ch = String(channel || '').trim().toUpperCase();
    const t = normalizeTier(tier);
    const row = await bindSql(this.db,
      'SELECT channel, tier, cap_count, reserved_count, minted_count, updated_at FROM quest_card_promo_quotas WHERE channel = ? AND tier = ?',
      ch, t).first();
    if (!row) return null;
    return {
      channel: row.channel,
      tier: row.tier,
      capCount: Number(row.cap_count),
      reservedCount: Number(row.reserved_count),
      mintedCount: Number(row.minted_count),
      remaining: Math.max(0, Number(row.cap_count) - Number(row.reserved_count) - Number(row.minted_count)),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  async setPromoQuotaCap({ channel, tier, capCount }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const t = normalizeTier(tier);
    const cap = Math.max(0, Math.floor(Number(capCount)));
    await bindSql(this.db,
      `INSERT INTO quest_card_promo_quotas (channel, tier, cap_count, reserved_count, minted_count, updated_at)
         VALUES (?, ?, ?, 0, 0, ?)
         ON CONFLICT(channel, tier) DO UPDATE SET cap_count = excluded.cap_count, updated_at = excluded.updated_at`,
      ch, t, cap, nowSec).run();
    return this.getPromoQuota(ch, t);
  }

  async reservePromoQuota({ channel, cards }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const specs = normalizePromoCardSpecs(cards);
    if (!specs.length) return { reserved: true, specs: [] };
    const agg = new Map();
    for (const s of specs) agg.set(s.tier, (agg.get(s.tier) || 0) + s.count);
    const stmts = [];
    for (const [tier, cnt] of agg.entries()) {
      stmts.push(
        bindSql(this.db,
          `UPDATE quest_card_promo_quotas
             SET reserved_count = reserved_count + ?, updated_at = ?
             WHERE channel = ? AND tier = ? AND (reserved_count + minted_count + ?) <= cap_count`,
          cnt, nowSec, ch, tier, cnt),
        this.db
          .prepare(
            `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
             VALUES (?, NULL, CASE WHEN (SELECT changes()) = 1 THEN 'PROMO_QUOTA_RESERVE' ELSE NULL END, NULL, ?, ?)`,
          )
          .bind(`qce_${randomHex(6)}`, JSON.stringify({ channel: ch, tier, count: cnt }), nowSec),
      );
    }
    try {
      await this.db.batch(stmts);
      return { reserved: true, specs };
    } catch (e) {
      if (/no such table/i.test(String(e?.message || e))) {
        throw new QuestCardError('PROMO_CARD_QUOTA_UNAVAILABLE', '推广发卡额度表未初始化（需执行 0025 迁移）', 503);
      }
      if (isNotNullAbortError(e)) {
        throw new QuestCardError('PROMO_CARD_QUOTA_EXHAUSTED', `推广发卡渠道 ${ch} 额度不足或未配置`, 503);
      }
      throw e;
    }
  }

  async releasePromoQuota({ channel, cards }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const specs = normalizePromoCardSpecs(cards);
    if (!specs.length) return { released: true };
    const agg = new Map();
    for (const s of specs) agg.set(s.tier, (agg.get(s.tier) || 0) + s.count);
    const stmts = [];
    for (const [tier, cnt] of agg.entries()) {
      stmts.push(
        bindSql(this.db,
          `UPDATE quest_card_promo_quotas
             SET reserved_count = MAX(0, reserved_count - ?), updated_at = ?
             WHERE channel = ? AND tier = ?`,
          cnt, nowSec, ch, tier),
      );
    }
    try {
      await this.db.batch(stmts);
    } catch (e) {
      if (!/no such table/i.test(String(e?.message || e))) throw e;
    }
    return { released: true };
  }

  async getPromoJob(channel, sourceRef) {
    const row = await this.db
      .prepare('SELECT * FROM quest_card_promo_jobs WHERE channel = ? AND source_ref = ? LIMIT 1')
      .bind(String(channel || '').trim().toUpperCase(), String(sourceRef || '').trim())
      .first();
    return mapPromoJob(row);
  }

  async listPromoJobs({ status = null, channel = null, limit = 50 } = {}) {
    const conds = [];
    const binds = [];
    if (status) { conds.push('status = ?'); binds.push(String(status)); }
    if (channel) { conds.push('channel = ?'); binds.push(String(channel).toUpperCase()); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const res = await this.db
      .prepare(`SELECT * FROM quest_card_promo_jobs ${where} ORDER BY created_at DESC LIMIT ?`)
      .bind(...binds, Math.max(1, Math.min(200, Number(limit) || 50)))
      .all();
    return (res?.results || []).map(mapPromoJob);
  }

  async enqueuePromoJob({ channel, sourceRef, recipientUserId, skuId = null, cards = [] }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const ref = String(sourceRef || '').trim();
    const jobId = `qcpj_${randomHex(6)}`;
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO quest_card_promo_jobs
           (job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', NULL, ?, ?)`,
      )
      .bind(jobId, ch, ref, String(recipientUserId || '').trim(), skuId ? String(skuId) : null, JSON.stringify(Array.isArray(cards) ? cards : []), nowSec, nowSec)
      .run();
    const job = await this.getPromoJob(ch, ref);
    return { enqueued: Number(res?.meta?.changes || 0) === 1, job };
  }

  async _resolvePromoJobRoundId(channel, sourceRef) {
    const ch = String(channel || '').trim().toUpperCase();
    const ref = String(sourceRef || '').trim();
    if (!ref) return null;
    const airMatch = ch === 'ROUND_AIRDROP' ? /^airdrop:(\d+)$/.exec(ref) : null;
    if (airMatch) return Number(airMatch[1]);
    const srMatch = ch === 'STAKE_REFERRAL' ? /^(?:stake_ref|v17_sr):(\d+):/.exec(ref) : null;
    if (srMatch) return Number(srMatch[1]);
    const winMatch = ch === 'PREDICTION' ? /^win:(\d+):/.exec(ref) : null;
    if (winMatch) return Number(winMatch[1]);
    if (ch === 'STAKE_REFERRAL') {
      try {
        const row = await bindSql(this.db, 'SELECT round_id FROM stake_referral_credits WHERE credit_id = ? LIMIT 1', ref).first();
        if (row?.round_id != null) return Number(row.round_id);
      } catch {}
    }
    if (ch === 'ROUND_AIRDROP') {
      try {
        const row = await bindSql(this.db, 'SELECT round_id FROM round_jackpot_draws WHERE round_id = ? LIMIT 1', Number(ref)).first();
        if (row?.round_id != null) return Number(row.round_id);
      } catch {}
    }
    if (ch === 'CHEST_REFERRAL') {
      let eventSec = 0;
      try {
        const row = await bindSql(this.db,
          `SELECT COALESCE(j.completed_at, o.updated_at, o.created_at) AS event_at
           FROM presale_orders o LEFT JOIN quest_card_chest_jobs j USING (order_id)
           WHERE o.order_id = ? LIMIT 1`,
          ref).first();
        eventSec = Number(row?.event_at || 0);
      } catch {
        try {
          const row = await this.db.prepare('SELECT COALESCE(updated_at, created_at) AS event_at FROM presale_orders WHERE order_id = ? LIMIT 1').bind(ref).first();
          eventSec = Number(row?.event_at || 0);
        } catch {}
      }
      if (eventSec > 0) {
        try {
          const r = await bindSql(this.db,
            `SELECT round_id FROM rounds_cache
             WHERE stake_open_at > 0 AND stake_open_at <= ?
             ORDER BY stake_open_at DESC, round_id DESC LIMIT 1`,
            eventSec).first();
          return r ? Number(r.round_id) : 0;
        } catch {
          return 0;
        }
      }
    }
    if (ch === 'WARMUP_CHEST') {
      try {
        const row = await this.db.prepare("SELECT slot_index AS warmup_round_id FROM user_chests WHERE chest_id = ? AND source = 'WARMUP_ROUND' LIMIT 1").bind(ref).first();
        if (row?.warmup_round_id != null && Number(row.warmup_round_id) > 0) return Number(row.warmup_round_id);
      } catch {}
    }
    return null;
  }

  async issuePromoCards(
    {
      channel,
      sourceRef,
      recipientUserId,
      walletAddress = null,
      skuId = null,
      cards,
      preReserved = false,
      sourceKind = null,
      roundId = null,
      markReservationOrderId = null,
      supplyReservation = null,
      extraPreStatements = [],
      extraPostStatements = [],
    },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const ch = String(channel || '').trim().toUpperCase();
    const ref = String(sourceRef || '').trim();
    const uid = String(recipientUserId || '').trim();
    const cardSourceKind = String(sourceKind || ch);
    if (!ch || !ref || !uid) throw new QuestCardError('BAD_REQUEST', 'channel, sourceRef, recipientUserId required', 400);

    let existingJob = null;
    try {
      existingJob = await this.getPromoJob(ch, ref);
    } catch (e) {
        this._checkSupplyError(e);
      if (/no such table/i.test(String(e?.message || e))) {
        throw new QuestCardError('PROMO_CARD_QUOTA_UNAVAILABLE', '推广发卡任务表未初始化（需执行 0025 迁移）', 503);
      }
      throw e;
    }
    if (existingJob?.status === 'COMPLETED') {
      const res = await bindSql(this.db,
        'SELECT * FROM quest_cards WHERE source_kind = ? AND source_ref = ? ORDER BY created_at ASC',
        cardSourceKind, ref).all();
      return { minted: false, alreadyCompleted: true, job: existingJob, cards: (res?.results || []).map(mapCardRow) };
    }

    const specs = normalizePromoCardSpecs(cards);
    if (!specs.length) throw new QuestCardError('BAD_REQUEST', 'at least one valid card spec required', 400);
    const effectiveRoundId = (roundId !== null && roundId !== undefined && roundId !== '')
      ? Number(roundId)
      : await this._resolvePromoJobRoundId(ch, ref);
    const agg = new Map();
    for (const s of specs) agg.set(s.tier, (agg.get(s.tier) || 0) + s.count);
    const wKey = walletAddress ? addressKey(walletAddress) : null;
    const cardsJson = JSON.stringify(specs);
    const preStmts = Array.isArray(extraPreStatements) ? extraPreStatements : [];
    const postStmts = Array.isArray(extraPostStatements) ? extraPostStatements : [];

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const stmts = [];
      const jobId = existingJob?.jobId || `qcpj_${randomHex(6)}`;
      if (existingJob) {
        stmts.push(
          bindSql(this.db,
            `UPDATE quest_card_promo_jobs
               SET status = 'COMPLETED', recipient_user_id = ?, cards_json = ?, error_detail = NULL, updated_at = ?
               WHERE channel = ? AND source_ref = ? AND status IN ('PENDING', 'EXHAUSTED', 'NEEDS_REVIEW')`,
            uid, cardsJson, nowSec, ch, ref),
          this.db
            .prepare(
              `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
               VALUES (?, NULL, CASE WHEN (SELECT changes()) = 1 THEN 'PROMO_JOB_CLAIM' ELSE NULL END, ?, ?, ?)`,
            )
            .bind(`qce_${randomHex(6)}`, uid, JSON.stringify({ channel: ch, sourceRef: ref }), nowSec),
        );
      } else {
        stmts.push(
          bindSql(this.db,
            `INSERT INTO quest_card_promo_jobs
                 (job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED', NULL, ?, ?)`,
            jobId, ch, ref, uid, skuId ? String(skuId) : null, cardsJson, nowSec, nowSec),
        );
      }

      if (preStmts.length) stmts.push(...preStmts);

      for (const [tier, cnt] of agg.entries()) {
        if (preReserved) {
          stmts.push(
            bindSql(this.db,
              `UPDATE quest_card_promo_quotas
                 SET reserved_count = reserved_count - ?, minted_count = minted_count + ?, updated_at = ?
                 WHERE channel = ? AND tier = ? AND reserved_count >= ?
                   AND EXISTS (
                     SELECT 1 FROM presale_order_reservations
                     WHERE order_id = ? AND promo_card_status = 'RESERVED' AND promo_card_tier = ? AND promo_card_count = ?
                   )`,
              cnt, cnt, nowSec, ch, tier, cnt, markReservationOrderId, tier, cnt),
          );
        } else {
          stmts.push(
            bindSql(this.db,
              `UPDATE quest_card_promo_quotas
                 SET minted_count = minted_count + ?, updated_at = ?
                 WHERE channel = ? AND tier = ? AND (reserved_count + minted_count + ?) <= cap_count`,
              cnt, nowSec, ch, tier, cnt),
          );
        }
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
               VALUES (?, NULL, CASE WHEN (SELECT changes()) = 1 THEN 'PROMO_QUOTA_DEBIT' ELSE NULL END, ?, ?, ?)`,
            )
            .bind(`qce_${randomHex(6)}`, uid, JSON.stringify({ channel: ch, tier, count: cnt, preReserved }), nowSec),
        );
      }

      const splitInvite=ch==='CHEST_REFERRAL'&&supplyReservation&&await hasAllocatedOrder(this.db,ref);
      const pooled=!supplyReservation&&ch===cardSourceKind&&directPromos.includes(ch)&&specs.some(s=>s.tradable)&&await hasInventory(this.db);
      if(pooled)stmts.push(this.db.prepare(selectPromoLot).bind(effectiveRoundId,nowSec,ch,ref),
        this.db.prepare(promoGuard).bind(`qce_${randomHex(6)}`,JSON.stringify({channel:ch,ref}),nowSec));
      for (const spec of specs) {
        if(splitInvite||(pooled&&spec.tradable))continue;
        if (supplyReservation) {
          // 已在下单时预留全局库存：先核销预留再扣批次计数，预留缺失则整批回滚（失败即关闭）
          stmts.push(...buildSupplyConsumeStatements(this.db, { ...supplyReservation, tier: spec.tier, count: spec.count, nowSec }));
        }
        stmts.push(...this._batchDebit(spec.tier, spec.tradable, spec.count, nowSec, supplyReservation?.batchRoundId ?? effectiveRoundId, cardSourceKind, supplyReservation));
      }
      const nextSerials = {};
      for (const s of specs) {
        if (QUEST_CARD_TIERS[s.tier]?.serialTracked && nextSerials[s.tier] === undefined) {
          nextSerials[s.tier] = await this._nextSerial(s.tier);
        }
      }
      const newCardIds = [];
      for (const s of specs) {
        const tSpec = QUEST_CARD_TIERS[s.tier];
        for (let i = 0; i < s.count; i += 1) {
          const cid = `qc_${randomHex(6)}`;
          const sn = tSpec.serialTracked ? nextSerials[s.tier]++ : null;
          newCardIds.push(cid);
          stmts.push(
            bindSql(this.db,
              `INSERT INTO quest_cards (
                   card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw,
                   tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OWNED', NULL, ?, ?)`,
              cid, sn, uid, wKey, s.tier, tSpec.faceValueRaw, s.tradable ? 1 : 0, s.fusable ? 1 : 0, cardSourceKind, ref, nowSec, nowSec),
          );
        }
      }
      if (markReservationOrderId) {
        stmts.push(
          bindSql(this.db,
            "UPDATE presale_order_reservations SET promo_card_status = 'MINTED', updated_at = ? WHERE order_id = ? AND promo_card_status = 'RESERVED'",
            nowSec, markReservationOrderId),
        );
      }
      if (postStmts.length) stmts.push(...postStmts);
      stmts.push(this._eventStmt('PROMO_MINT', newCardIds[0] || null, uid, { channel: ch, sourceRef: ref, cards: specs, cardIds: newCardIds }, nowSec));

      try {
        await this.db.batch(stmts);
        const cardsRes = await bindSql(this.db,
          'SELECT * FROM quest_cards WHERE source_kind = ? AND source_ref = ? ORDER BY created_at ASC',
          cardSourceKind, ref).all();
        const job = await this.getPromoJob(ch, ref);
        return { minted: true, alreadyCompleted: false, job, cards: (cardsRes?.results || []).map(mapCardRow) };
      } catch (e) {
        this._checkSupplyError(e);
        const msg = String(e?.message || e);
        if (/no such table/i.test(msg)) {
          throw new QuestCardError('PROMO_CARD_QUOTA_UNAVAILABLE', '推广发卡额度表未初始化（需执行 0025 迁移）', 503);
        }
        if (/CHECK constraint failed/i.test(msg)) {
          throw e;
        }
        if (isUniqueConstraintError(e)) {
          if (/captain_founding_bonuses|v17_stake_referral_caps|stake_referral_credits|round_jackpot_draws/i.test(msg)) {
            throw e;
          }
          if (/quest_card_promo_jobs/i.test(msg)) {
            const cur = await this.getPromoJob(ch, ref);
            if (cur?.status === 'COMPLETED') {
              const res = await bindSql(this.db,
                'SELECT * FROM quest_cards WHERE source_kind = ? AND source_ref = ? ORDER BY created_at ASC',
                cardSourceKind, ref).all();
              return { minted: false, alreadyCompleted: true, job: cur, cards: (res?.results || []).map(mapCardRow) };
            }
          }
          if (attempt < 4) continue;
          throw e;
        }
        if (isNotNullAbortError(e)) {
          const cur = await this.getPromoJob(ch, ref);
          if (cur?.status === 'COMPLETED') {
            const res = await bindSql(this.db,
              'SELECT * FROM quest_cards WHERE source_kind = ? AND source_ref = ? ORDER BY created_at ASC',
              cardSourceKind, ref).all();
            return { minted: false, alreadyCompleted: true, job: cur, cards: (res?.results || []).map(mapCardRow) };
          }
          if (preStmts.length > 0) {
            let quotaOk = true;
            for (const [tier, cnt] of agg.entries()) {
              const q = await this.getPromoQuota(ch, tier).catch(() => null);
              if (!q || (preReserved ? q.reservedCount < cnt : q.remaining < cnt)) {
                quotaOk = false;
                break;
              }
            }
            if (quotaOk) {
              throw new QuestCardError('PRE_GUARD_CONFLICT', '前置条件并发冲突，请重试', 409);
            }
          }
          // Record EXHAUSTED job for auditability
          await this.db
            .prepare(
              `INSERT INTO quest_card_promo_jobs
                 (job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'EXHAUSTED', 'PROMO_CARD_QUOTA_EXHAUSTED', ?, ?)
               ON CONFLICT(channel, source_ref) DO UPDATE SET status = 'EXHAUSTED', error_detail = 'PROMO_CARD_QUOTA_EXHAUSTED', updated_at = excluded.updated_at
               WHERE quest_card_promo_jobs.status != 'COMPLETED'`,
            )
            .bind(`qcpj_${randomHex(6)}`, ch, ref, uid, skuId ? String(skuId) : null, cardsJson, nowSec, nowSec)
            .run()
            .catch(() => {});
          throw new QuestCardError('PROMO_CARD_QUOTA_EXHAUSTED', `推广发卡渠道 ${ch} 额度已耗尽`, 503);
        }
        throw e;
      }
    }
    throw new QuestCardError('SERIAL_ALLOCATION_CONFLICT', '稀缺卡编号并发冲突，请重试', 409);
  }

  async _chestReferralReservation(orderId, specs, skuId) {
    const legacyCredit = await bindSql(this.db,
      "SELECT 1 FROM presale_referral_credits WHERE order_id = ? AND status IN ('CREDITED', 'CREDITING', 'NEEDS_REVIEW')",
      orderId).first();
    if (legacyCredit) {
      throw new QuestCardError('HISTORICAL_DUPLICATE_CONFLICT', '历史返佣需人工核对', 409);
    }
    const reservation = await bindSql(this.db,
      'SELECT sku_id, promo_card_status, promo_card_tier, promo_card_count FROM presale_order_reservations WHERE order_id = ?',
      orderId).first();
    const blind = blindChestSpec(reservation?.sku_id) || blindChestSpec(skuId);
    let expected;
    if (blind) {
      const paid = await this.db.prepare(`SELECT o.* FROM presale_orders o WHERE o.order_id=? AND o.status='COMPLETED'
        AND o.sku_id=? AND (json_type(o.checkout_quote_json,'$.quantity')='integer' OR ${confirmedBlindPayoutSql})`)
        .bind(orderId, blind.skuId).first();
      const count = paid && JSON.parse(paid.checkout_quote_json).quantity;
      expected = {...blind.referralCards[0],count:blind.referralCards[0].count*(count ?? 1)};
      if (count) {
        const {results} = await this.db.prepare(`SELECT i.*,b.wallet_key,b.account_id,p.recipient
          FROM presale_box_items i JOIN presale_box_openings b USING(opening_id)
          JOIN presale_payouts p ON p.payout_id='a9:'||b.opening_id AND p.order_id=b.opening_id
          WHERE i.order_id=? AND b.recipient_tx_hash IS NOT NULL AND p.kind='A9'
            AND p.status='CONFIRMED' AND p.tx_hash IS NOT NULL`).bind(orderId).all();
        if (results.length!==count || results.some(r=>r.wallet_key!==paid.wallet_key || r.account_id!==paid.tg_user_id ||
            addressKey(r.recipient)!==paid.wallet_key || !sealedReward(blind.skuId,r.a9_raw,r.reward_id)) ||
            results.reduce((s,r)=>s+BigInt(r.a9_raw),0n)!==BigInt(paid.a9_amount_raw)+BigInt(paid.bonus_a9_raw))
          throw new QuestCardError('HISTORICAL_DUPLICATE_CONFLICT','秘境邀请奖励需人工核对',409);
      }
      if (reservation?.sku_id !== skuId || !paid || jobRewardVersion(paid) !== BLIND_CHEST_VERSION ||
          specs.length !== 1 || specs[0].tier !== expected.tier || specs[0].count !== expected.count ||
          !specs[0].tradable || !specs[0].fusable || reservation.promo_card_status === 'NONE') {
        throw new QuestCardError('HISTORICAL_DUPLICATE_CONFLICT', '秘境邀请奖励需人工核对', 409);
      }
    }
    if (!reservation || reservation.promo_card_status === 'NONE') return {};
    if (reservation.promo_card_status === 'MINTED') {
      // An overlapping worker may have completed the job after this caller selected it.
      if ((await this.getPromoJob('CHEST_REFERRAL', orderId))?.status === 'COMPLETED') return {};
    }
    if (reservation.promo_card_status !== 'RESERVED' || specs.length !== 1 ||
        specs[0].tier !== reservation.promo_card_tier || specs[0].count !== Number(reservation.promo_card_count)) {
      throw new QuestCardError('HISTORICAL_DUPLICATE_CONFLICT', '商城返佣预留需人工核对', 409);
    }
    const supplyReservation = await this._chestReferralSupplyReservation(orderId, expected);
    return { preReserved: true, markReservationOrderId: orderId, supplyReservation };
  }

  /** 邀请奖励的全局库存预留（owner_ref = orderId:ref）；旧订单无该预留时保持原有行为。 */
  async _chestReferralSupplyReservation(orderId, expected) {
    let row;
    try {
      row = await this.db.prepare(`SELECT CASE WHEN min(status='RESERVED')=1 THEN 'RESERVED' ELSE 'INVALID' END status, pool_key,
        sum(initial_count) initial_count,sum(reserved_count) reserved_count,batch_round_id FROM quest_card_supply_reservations
        WHERE owner_type='CHEST' AND owner_ref=? GROUP BY pool_key,batch_round_id LIMIT 1`).bind(`${orderId}:ref`).first();
    } catch (error) {
      if (!expected && /no such table/i.test(String(error?.message || error))) return null;
      throw error;
    }
    if (!row && !expected) return null;
    if (row?.status !== 'RESERVED' || (expected && (row.pool_key !== expected.tier + '_TRADABLE'
        || row.initial_count !== expected.count || row.reserved_count !== expected.count))) {
      throw new QuestCardError('HISTORICAL_DUPLICATE_CONFLICT', '商城返佣库存预留需人工核对', 409);
    }
    return { ownerType: 'CHEST', ownerRef: `${orderId}:ref`, batchRoundId: row.batch_round_id };
  }

  async claimPendingWalletPromoJobs({ userId, walletAddress, broadcaster = null, nowSec = Math.floor(Date.now() / 1000) } = {}) {
    const uid = String(userId || '').trim();
    const wAddr = String(walletAddress || '').trim();
    if (!uid || !wAddr) return { claimed: 0, jobs: [] };
    let rows;
    try {
      const res = await this.db
        .prepare(
          `SELECT j.job_id, j.channel, j.source_ref, j.sku_id, j.cards_json, j.created_at,
                  s.round_id, s.referrer_wallet, s.referee_wallet, s.referee_reward_raw, s.status AS credit_status,
                  j.status = 'EXHAUSTED' AS quota_exhausted, j.updated_at
           FROM quest_card_promo_jobs j
           LEFT JOIN stake_referral_credits s ON j.channel = 'STAKE_REFERRAL' AND s.credit_id = j.source_ref
           WHERE j.channel IN ('STAKE_REFERRAL', 'ROUND_AIRDROP', 'CHEST_REFERRAL')
             AND ((j.status = 'NEEDS_REVIEW' AND j.error_detail = 'UNRESOLVABLE_RECIPIENT')
               OR (j.status = 'EXHAUSTED' AND j.error_detail = 'PROMO_CARD_QUOTA_EXHAUSTED'))
             AND ${matchesWallet('j.recipient_user_id')}
           UNION ALL
           SELECT NULL, 'STAKE_REFERRAL', s.credit_id, NULL, '[]', s.created_at,
                  s.round_id, s.referrer_wallet, s.referee_wallet, s.referee_reward_raw, s.status, 0, s.created_at
           FROM stake_referral_credits s
           WHERE s.status = 'PENDING_BIND' AND s.referrer_wallet IN (${storedWallets('stake_referral_credits', 'referrer_wallet')})
             AND NOT EXISTS (
               SELECT 1 FROM quest_card_promo_jobs j WHERE j.channel = 'STAKE_REFERRAL' AND j.source_ref = s.credit_id
             )
           ORDER BY quota_exhausted ASC, updated_at ASC, created_at ASC, source_ref ASC LIMIT 20`,
        )
        .bind(walletForms(wAddr), walletLookup(wAddr))
        .all();
      rows = res?.results || [];
    } catch (e) {
      if (/no such table/i.test(String(e?.message || e))) return { claimed: 0, jobs: [] };
      throw e;
    }
    const claimedJobs = [];
    const rewards = new D1V17RewardEngine({ db: this.db });
    for (const row of rows) {
      try {
        if (row.channel === 'STAKE_REFERRAL') {
          if (row.credit_status !== 'PENDING_BIND' || addressKey(row.referrer_wallet) !== addressKey(wAddr)) continue;
          const out = await rewards.settleStakeReferral({
            roundId: row.round_id,
            referrerWallet: row.referrer_wallet,
            refereeWallet: row.referee_wallet,
            stakeRaw: row.referee_reward_raw,
            questCardEngine: this,
            recipientUserId: uid,
          }, nowSec);
          if (!out.duplicate && out.mintedCards?.length) {
            claimedJobs.push({ jobId: row.job_id, channel: row.channel, sourceRef: row.source_ref, cardCount: out.mintedCards.length });
          }
          continue;
        }
        const specs = normalizePromoCardSpecs(JSON.parse(row.cards_json || '[]'));
        if (!specs.length) continue;
        const reservation = row.channel === 'CHEST_REFERRAL'
          ? await this._chestReferralReservation(row.source_ref, specs, row.sku_id)
          : {};
        const extraPostStatements = row.channel === 'ROUND_AIRDROP'
          ? [this.db.prepare("UPDATE round_jackpot_draws SET status = 'CREDITED' WHERE round_id = ? AND status IN ('PENDING', 'PENDING_BIND')")
              .bind(Number(row.source_ref.slice('airdrop:'.length)))]
          : [];
        const out = await this.issuePromoCards({
          channel: row.channel,
          sourceRef: row.source_ref,
          recipientUserId: uid,
          walletAddress: wAddr,
          skuId: row.sku_id,
          cards: specs,
          extraPostStatements,
          ...reservation,
        }, nowSec);
        if (out.minted) {
          claimedJobs.push({ jobId: row.job_id, channel: row.channel, sourceRef: row.source_ref, cardCount: out.cards.length });
          if (row.channel === 'CHEST_REFERRAL') {
            await this._notifyChestReferralCards({ broadcaster, row, uid, specs, nowSec });
          }
        }
      } catch {
        // Keep unsuccessful jobs available for a later claim or reconciliation.
      }
    }
    return { claimed: claimedJobs.length, jobs: claimedJobs };
  }

  async _notifyChestReferralCards({ broadcaster, row, uid, specs, nowSec, orderLookup = null }) {
    if (typeof broadcaster?.notifyReferralCardReward !== 'function') return;
    try {
      const order = typeof orderLookup === 'function'
        ? await orderLookup(row.source_ref)
        : await bindSql(this.db,
          'SELECT order_id AS orderId, sku_id AS skuId, ton_nano AS tonNano FROM presale_orders WHERE order_id = ?',
          row.source_ref).first();
      await broadcaster.notifyReferralCardReward({ order, recipientUserId: uid, cards: specs, sourceRef: row.source_ref, nowSec });
    } catch {
      // Notification failures do not change the issuance result.
    }
  }

  async processPendingPromoJobs({ nowSec = Math.floor(Date.now() / 1000), limit = 20, identityStore = null, broadcaster = null, orderLookup = null } = {}) {
    const summary = { completed: 0, review: 0, exhausted: 0, skipped: 0 };
    let pendingRes;
    try {
      pendingRes = await bindSql(this.db,
        "SELECT * FROM quest_card_promo_jobs WHERE status = 'PENDING' ORDER BY updated_at ASC, job_id ASC LIMIT ?",
        Math.max(1, Math.min(100, Number(limit) || 20))).all();
    } catch (e) {
      if (/no such table/i.test(String(e?.message || e))) return summary;
      throw e;
    }
    for (const row of pendingRes?.results || []) {
      const markReview = async (reason) => {
        await this.db
          .prepare("UPDATE quest_card_promo_jobs SET status = 'NEEDS_REVIEW', error_detail = ?, updated_at = ? WHERE job_id = ? AND status = 'PENDING'")
          .bind(String(reason || 'NEEDS_REVIEW').slice(0, 200), nowSec, row.job_id)
          .run();
        summary.review += 1;
      };
      let specs = [];
      try { specs = normalizePromoCardSpecs(JSON.parse(row.cards_json || '[]')); } catch { specs = []; }
      if (!specs.length) {
        await markReview('UNKNOWN_SKU_OR_EMPTY_CARDS');
        continue;
      }
      let uid = String(row.recipient_user_id || '').trim();
      let walletAddress = normalizeTonAddress(uid);
      if (walletAddress) {
        uid = walletAddress;
      } else if (/^\d{1,20}$/.test(uid) && identityStore?.getBinding) {
        const binding = await identityStore.getBinding(uid, nowSec, { promotePending: false }).catch(() => null);
        walletAddress = binding?.pending ? null : normalizeTonAddress(binding?.walletAddress);
        if (walletAddress) uid = walletAddress;
      }
      if (!walletAddress) {
        await markReview('UNRESOLVABLE_RECIPIENT');
        continue;
      }
      const dupCard = await bindSql(this.db,
        'SELECT card_id FROM quest_cards WHERE source_kind = ? AND source_ref = ? LIMIT 1',
        row.channel, row.source_ref).first();
      if (dupCard) {
        await markReview('HISTORICAL_DUPLICATE_CONFLICT');
        continue;
      }
      try {
        const reservation = row.channel === 'CHEST_REFERRAL'
          ? await this._chestReferralReservation(row.source_ref, specs, row.sku_id)
          : {};
        const issued = await this.issuePromoCards({
          channel: row.channel,
          sourceRef: row.source_ref,
          recipientUserId: uid,
          walletAddress,
          skuId: row.sku_id,
          cards: specs,
          ...reservation,
        }, nowSec);
        summary.completed += 1;
        if (issued.minted && row.channel === 'CHEST_REFERRAL') {
          await this._notifyChestReferralCards({ broadcaster, row, uid, specs, nowSec, orderLookup });
        }
      } catch (e) {
        if (e?.code === 'PROMO_CARD_QUOTA_EXHAUSTED') {
          summary.exhausted += 1;
        } else if (e?.code === 'BAD_REQUEST' || e?.code === 'UNKNOWN_SKU' || e?.code === 'UNRESOLVABLE_RECIPIENT' || e?.code === 'HISTORICAL_DUPLICATE_CONFLICT') {
          await markReview(e?.code || e?.message || 'JOB_ERROR');
        } else {
          summary.retry = (summary.retry || 0) + 1;
        }
      }
    }
    return summary;
  }

  async createStakeIntent(
    { userId, walletAddress, roundId, cardIds, baselineStakeRaw = '0' },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    await this._releaseExpiredStakeIntents(nowSec);
    const uid = String(userId || '').trim();
    const rId = Number(roundId);
    if (!uid || !walletAddress || !Number.isInteger(rId) || rId < 1) {
      throw new QuestCardError('BAD_REQUEST', 'userId, walletAddress and valid roundId required', 400);
    }
    const wKey = addressKey(walletAddress);
    const ids = [...new Set((Array.isArray(cardIds) ? cardIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (ids.length < 1 || ids.length > MAX_SLOTS_PER_ROUND) {
      throw new QuestCardError('SLOT_LIMIT_EXCEEDED', `单轮最多插入 ${MAX_SLOTS_PER_ROUND} 张冲关卡`, 400);
    }

    const usedRow = await bindSql(this.db,
      `SELECT COALESCE(SUM(card_count), 0) AS used_slots, COALESCE(SUM(free_card_count), 0) AS used_free
         FROM quest_card_stake_intents
         WHERE round_id = ? AND status IN ('PENDING', 'REVIEW', 'VERIFIED') AND (user_id = ? OR wallet_key = ?)`,
      rId, uid, wKey).first();
    const usedSlots = Number(usedRow?.used_slots || 0);
    const usedFreeSlots = Number(usedRow?.used_free || 0);
    if (usedSlots > 0 || (/^\d+$/.test(String(baselineStakeRaw)) && BigInt(baselineStakeRaw) > 0n)) {
      throw new QuestCardError('ROUND_ALREADY_PARTICIPATED', '本轮已有锁仓或待核验订单，请核验原单；每轮只能参与一次', 409);
    }
    if (usedSlots + ids.length > MAX_SLOTS_PER_ROUND) {
      throw new QuestCardError('SLOT_LIMIT_EXCEEDED', `本轮已占用 ${usedSlots} 个卡槽，最多插入 ${MAX_SLOTS_PER_ROUND} 张冲关卡`, 400);
    }

    const placeholders = ids.map(() => '?').join(',');
    const rowsRes = await this.db.prepare(`SELECT * FROM quest_cards WHERE card_id IN (${placeholders})`).bind(...ids).all();
    const rows = rowsRes?.results || [];
    if (rows.length !== ids.length) throw new QuestCardError('CARD_NOT_FOUND', '部分冲关卡不存在', 404);

    let freeCount = 0;
    let totalFace = 0n;
    let highestRank = 0;
    let highestTier = 'T1';
    for (const r of rows) {
      if (r.owner_user_id !== uid) throw new QuestCardError('FORBIDDEN', '只能使用自己持有的冲关卡', 403);
      if (r.status !== 'OWNED') throw new QuestCardError('CARD_NOT_AVAILABLE', '卡片处于挂单或已使用状态', 409);
      if (r.source_kind === 'NEWBIE_FREE') freeCount += 1;
      totalFace += BigInt(r.face_value_raw);
      const rank = QUEST_CARD_TIERS[r.tier].rank;
      if (rank > highestRank) {
        highestRank = rank;
        highestTier = r.tier;
      }
    }
    if (usedFreeSlots + freeCount > MAX_NEWBIE_FREE_SLOTS_PER_ROUND) {
      throw new QuestCardError('NEWBIE_SLOT_LIMIT', `新人免费白卡单轮最多插入 ${MAX_NEWBIE_FREE_SLOTS_PER_ROUND} 张，其他符合条件的卡（含绑定 T2）可占普通槽`, 400);
    }

    const intentId = `qsi_${randomHex(6)}`;
    const expiresAt = nowSec + STAKE_INTENT_TTL_SEC;
    const safeBaseline = /^\d+$/.test(String(baselineStakeRaw || '0')) ? String(baselineStakeRaw) : '0';

    // 单批原子事务：锁卡 + 写预登记 + 事务内二次核验卡槽上限与免费卡上限，违约立即整批回滚
    const stmts = [
      this.db
        .prepare(
          `UPDATE quest_cards SET status = 'LOCKED_IN_ROUND', locked_round_id = ?, updated_at = ?
           WHERE card_id IN (${placeholders}) AND owner_user_id = ? AND status = 'OWNED'`,
        )
        .bind(rId, nowSec, ...ids, uid),
      bindSql(this.db,
        `INSERT INTO quest_card_stake_intents (
             intent_id, round_id, user_id, wallet_key, wallet_address, card_ids_json, card_count,
             free_card_count, highest_tier, total_face_raw, baseline_stake_raw, expires_at,
             stake_tx_hash, card_verified, status, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0,
             CASE WHEN (SELECT changes()) = ? THEN 'PENDING' ELSE NULL END, ?, ?
           )`,
        intentId, rId, uid, wKey, walletAddress, JSON.stringify(ids), ids.length, freeCount, highestTier, totalFace.toString(), safeBaseline, expiresAt, ids.length, nowSec, nowSec),
      this.db
        .prepare(
          `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
           VALUES (
             ?, ?,
             CASE WHEN (
               (SELECT COUNT(*) FROM quest_card_stake_intents WHERE round_id = ? AND status IN ('PENDING', 'REVIEW', 'VERIFIED') AND (user_id = ? OR wallet_key = ?)) = 1
               AND (SELECT COALESCE(SUM(free_card_count), 0) FROM quest_card_stake_intents WHERE round_id = ? AND status IN ('PENDING', 'REVIEW', 'VERIFIED') AND (user_id = ? OR wallet_key = ?)) <= ?
             ) THEN 'STAKE_INTENT' ELSE NULL END,
             ?, ?, ?
           )`,
        )
        .bind(
          `qce_${randomHex(6)}`,
          ids[0],
          rId, uid, wKey,
          rId, uid, wKey, MAX_NEWBIE_FREE_SLOTS_PER_ROUND,
          uid,
          JSON.stringify({ intentId, roundId: rId, cardIds: ids, totalFaceRaw: totalFace.toString(), expiresAt }),
          nowSec,
        ),
    ];

    try {
      await this.db.batch(stmts);
    } catch (e) {
      if (isNotNullAbortError(e)) throw new QuestCardError('SLOT_LIMIT_EXCEEDED', '并发冲突：卡槽超限或卡片状态已变更，已完整回滚', 409);
      throw e;
    }

    return {
      intentId,
      roundId: rId,
      userId: uid,
      walletKey: wKey,
      walletAddress,
      cardIds: ids,
      cardCount: ids.length,
      freeCardCount: freeCount,
      highestTier,
      totalFaceRaw: totalFace.toString(),
      baselineStakeRaw: safeBaseline,
      expiresAt,
      requiredStakeA9Raw: totalFace.toString(),
      stakeQueryId: BigInt(`0x${intentId.slice(4)}`).toString(),
      totalSlotsUsedInRound: usedSlots + ids.length,
      cardVerified: false,
      status: 'PENDING',
      createdAt: nowSec,
      updatedAt: nowSec,
    };
  }

  async cancelStakeIntent({ intentId, userId }, nowSec = Math.floor(Date.now() / 1000)) {
    await this._releaseExpiredStakeIntents(nowSec);
    const row = await this.db.prepare('SELECT * FROM quest_card_stake_intents WHERE intent_id = ?').bind(String(intentId || '').trim()).first();
    if (!row) throw new QuestCardError('INTENT_NOT_FOUND', '未找到对应插卡预登记记录', 404);
    if (userId && row.user_id !== String(userId)) throw new QuestCardError('FORBIDDEN', '无权取消他人的插卡预登记', 403);
    const cardIds = JSON.parse(row.card_ids_json || '[]');
    if (row.status === 'CANCELLED' || row.status === 'EXPIRED') {
      return { intentId: row.intent_id, status: row.status, cardIds, alreadyCancelled: true };
    }
    if (row.status !== 'PENDING') throw new QuestCardError('INVALID_STATE', `intent is ${row.status}`, 409);

    const placeholders = cardIds.map(() => '?').join(',');
    const stmts = [
      bindSql(this.db,
        "UPDATE quest_card_stake_intents SET status = 'CANCELLED', updated_at = ? WHERE intent_id = ? AND status = 'PENDING' AND signing_prepared_at IS NULL",
        nowSec, row.intent_id),
      this.db
        .prepare(
          `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
           VALUES (?, ?, CASE WHEN (SELECT changes()) > 0 THEN 'STAKE_INTENT_CANCEL' ELSE NULL END, ?, ?, ?)`,
        )
        .bind(`qce_${randomHex(6)}`, cardIds[0] || null, row.user_id, JSON.stringify({ intentId: row.intent_id }), nowSec),
      ...(cardIds.length
        ? [this.db
            .prepare(`UPDATE quest_cards SET status = 'OWNED', locked_round_id = NULL, updated_at = ? WHERE card_id IN (${placeholders}) AND status = 'LOCKED_IN_ROUND'`)
            .bind(nowSec, ...cardIds)]
        : []),
    ];
    try {
      await this.db.batch(stmts);
    } catch (e) {
      if (isNotNullAbortError(e)) throw new QuestCardError('INVALID_STATE', '插卡预登记状态已变更，无法取消', 409);
      throw e;
    }
    return { intentId: row.intent_id, status: 'CANCELLED', cardIds, alreadyCancelled: false };
  }

  async prepareStakeSigning({ intentId, userId, walletAddress }, nowSec) {
    const result = await bindSql(this.db,
      `UPDATE quest_card_stake_intents SET signing_prepared_at = ?, updated_at = ?
       WHERE intent_id = ? AND user_id = ? AND wallet_key = ? AND status = 'PENDING'
         AND signing_prepared_at IS NULL AND expires_at > ?
         AND NOT EXISTS (SELECT 1 FROM quest_card_events
           WHERE event_id = 'v17_reward_eligibility:' || quest_card_stake_intents.round_id)
         AND NOT EXISTS (
           SELECT 1 FROM quest_card_stake_intents AS other
           WHERE other.round_id = quest_card_stake_intents.round_id
             AND (other.user_id = quest_card_stake_intents.user_id OR other.wallet_key = quest_card_stake_intents.wallet_key)
             AND other.intent_id != quest_card_stake_intents.intent_id
             AND (other.status = 'VERIFIED' OR (other.status IN ('PENDING','REVIEW') AND other.signing_prepared_at IS NOT NULL))
         ) RETURNING expires_at`,
      nowSec, nowSec, intentId, userId, addressKey(walletAddress), nowSec + 30).first();
    if (!result) {
      throw new QuestCardError('STAKE_NOT_PREPARABLE', '冲关卡锁仓签名已准备或预登记已失效，请查询原单', 409);
    }
    return { intentId, prepared: true, expiresAt: Number(result.expires_at) };
  }

  // Only an explicit empty scan can be combined with a separate final
  // no-payment proof. A later index outage must not erase observed evidence.
  async _emptyStakeScan(intentId, proof) {
    if (proof?.verified !== false || Object.keys(proof).length !== 1) return false;
    return !await bindSql(this.db, 'SELECT 1 FROM quest_card_events WHERE event_id = ?', `stake_evidence:${intentId}`).first();
  }

  async reconcilePreparedStakes(nowSec, { verifyNoPayment } = {}) {
    if (!this.requireOnchainVerification || !this.stakeDepositVerifier) return;
    const fetchDue = (status, delay, limit) => bindSql(this.db,
      `SELECT intent_id, user_id, wallet_address, round_id, card_ids_json, expires_at, signing_prepared_at, created_at, status
       FROM quest_card_stake_intents WHERE status = ? AND signing_prepared_at IS NOT NULL AND updated_at <= ?
       ORDER BY updated_at, intent_id LIMIT ?`,
      status, nowSec - delay, limit).all();
    const [pending, review] = await Promise.all([fetchDue('PENDING', 30, 10), fetchDue('REVIEW', 600, 2)]);
    for (const intent of [...pending.results, ...review.results]) {
      try {
        await this.verifyStakeIntent({ intentId: intent.intent_id }, nowSec);
      } catch (error) {
        // Legacy wallet calls had a 300-second signing window.
        const proofDeadline = Math.max(Number(intent.expires_at), Number(intent.signing_prepared_at) + 300);
        if (error?.code === 'ONCHAIN_TX_PENDING' && error.emptyScan === true && nowSec > proofDeadline && verifyNoPayment) {
          const proof = await verifyNoPayment({
            senderAddress: intent.wallet_address,
            minUtime: Number(intent.created_at),
            expiresAt: proofDeadline, stakeIntentId: intent.intent_id,
          }).catch(() => null);
          if (proof?.state === 'FINAL_NO_PAYMENT' && Number(proof.coveredThrough) > proofDeadline) {
            await this._expireUnpaidPreparedStake(intent, nowSec);
            continue;
          }
        }

        if (intent.status === 'PENDING' && error?.code === 'ONCHAIN_TX_PENDING' && nowSec > proofDeadline + 86400) {
          await this.db.batch([
            this.db.prepare("UPDATE quest_card_stake_intents SET status = 'REVIEW', updated_at = ? WHERE intent_id = ? AND status = 'PENDING'")
              .bind(nowSec, intent.intent_id),
            this.db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
              SELECT ?, json_extract(card_ids_json, '$[0]'), 'STAKE_RECONCILIATION_ESCALATED', 'system', ?, ?
              FROM quest_card_stake_intents WHERE intent_id = ? AND changes() = 1`)
              .bind(`qce_stake_review_${intent.intent_id}`, JSON.stringify({ intentId: intent.intent_id, reason: 'EVIDENCE_UNRESOLVED_24H' }), nowSec, intent.intent_id),
          ]);
          continue;
        }

        await bindSql(this.db,
          "UPDATE quest_card_stake_intents SET updated_at = ? WHERE intent_id = ? AND status IN ('PENDING','REVIEW')",
          nowSec, intent.intent_id).run();
        // An individual RPC or evidence error must not prevent the remaining
        // intents in this batch from being reconciled.
        if (error?.code !== 'ONCHAIN_TX_PENDING') console.error('[stake-reconcile] intent failed');
      }
    }
  }

  async _readStakeDeposit(input) {
    try {
      const proof = await this.stakeDepositVerifier(input);
      if (proof?.pending || proof?.rejected || proof?.verified) {
        const { status, reason, depositId, ticketTxHash, txHash, ackTxHash } = proof;
        await this.db.prepare(`INSERT OR IGNORE INTO quest_card_events
          (event_id,event_type,actor_user_id,detail_json,created_at) VALUES (?, 'STAKE_EVIDENCE', 'system', ?, ?)`)
          .bind(`stake_evidence:${input.intentId}`, JSON.stringify({ intentId: input.intentId, status, reason, depositId, ticketTxHash, txHash, ackTxHash }),
            Math.floor(Date.now() / 1000)).run();
      }
      return proof;
    } catch (error) {
      if (error?.code === 'ONCHAIN_SCAN_INCOMPLETE') {
        throw new QuestCardError(error.code, '锁仓记录仍在核验，请稍后重试原单', 409);
      }
      if (error instanceof QuestCardError) throw error;
      throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '暂时无法读取锁仓记录，请稍后重试', 503);
    }
  }

  async resolvePreparedStakeNoPayment({ intentId, nowSec = Math.floor(Date.now() / 1000), audit = null } = {}) {
    if (audit?.scope !== 'admin:write' || !audit.operatorId) {
      throw new QuestCardError('FORBIDDEN', '管理写权限必需', 403);
    }
    if (!this.noPaymentVerifier) throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上无付款核验未配置', 503);
    const row = await bindSql(this.db, 'SELECT * FROM quest_card_stake_intents WHERE intent_id = ?', String(intentId || '')).first();
    if (!row || row.signing_prepared_at == null || !['PENDING', 'REVIEW'].includes(row.status)) throw new QuestCardError('STAKE_REVIEW_NOT_FOUND', '未找到可核验的锁仓意图', 404);
    const deadline = Math.max(Number(row.expires_at || 0), Number(row.signing_prepared_at || 0) + 300);
    if (nowSec <= deadline + 86400) throw new QuestCardError('STAKE_REVIEW_TOO_EARLY', '锁仓意图尚未达到人工核验等待期', 409);
    if (!this.stakeDepositVerifier) throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '锁仓入账核验未配置', 503);
    const deposit = await this._readStakeDeposit({
      intentId: row.intent_id, walletAddress: row.wallet_address, roundId: Number(row.round_id),
      amountRaw: row.total_face_raw, createdAt: Number(row.signing_prepared_at),
    });
    if (!await this._emptyStakeScan(row.intent_id, deposit)) {
      throw new QuestCardError('STAKE_PAYMENT_UNRESOLVED', '已发现锁仓链上记录，不能按无付款释放', 409);
    }
    const proof = await this.noPaymentVerifier({ senderAddress: row.wallet_address, minUtime: Number(row.created_at), expiresAt: deadline, stake: true, stakeIntentId: row.intent_id });
    if (proof?.state !== 'FINAL_NO_PAYMENT' || !Number.isSafeInteger(proof.coveredThrough) || proof.coveredThrough <= deadline) {
      throw new QuestCardError('STAKE_PAYMENT_UNRESOLVED', '链上付款状态仍无法确认，不能释放冲关卡', 409);
    }
    const ids = JSON.parse(row.card_ids_json);
    const placeholders = ids.map(() => '?').join(',');
    const statements = [
      this.db.prepare("UPDATE quest_card_stake_intents SET status = 'EXPIRED', updated_at = ? WHERE intent_id = ? AND status IN ('PENDING','REVIEW') AND signing_prepared_at = ? AND expires_at IS ? AND NOT EXISTS (SELECT 1 FROM quest_card_events WHERE event_id = 'stake_evidence:' || quest_card_stake_intents.intent_id)")
        .bind(nowSec, row.intent_id, row.signing_prepared_at, row.expires_at),
      this.db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
        VALUES (?,?, CASE WHEN changes() = 1 THEN 'STAKE_EXPIRED' ELSE NULL END, 'admin', ?, ?)`)
        .bind(`qce_stake_expire_${row.intent_id}`, ids[0] || null, JSON.stringify({ intentId: row.intent_id, proof }), nowSec),
      this.db.prepare(`UPDATE quest_cards SET status = 'OWNED', locked_round_id = NULL, updated_at = ?
        WHERE card_id IN (${placeholders}) AND owner_user_id = ? AND locked_round_id = ? AND status = 'LOCKED_IN_ROUND'`)
        .bind(nowSec, ...ids, row.user_id, row.round_id),
    ];
    statements.push(createVerifiedAuditStatement(this.db, {
      action: 'admin.cards.stake_review.resolve_no_payment', path: audit.path, method: 'POST',
      actorHint: audit.actorHint, operatorId: audit.operatorId, jti: audit.jti, clientIp: audit.clientIp,
      statusCode: 200, createdAt: nowSec, detail: { intentId: row.intent_id, verificationResult: 'FINAL_NO_PAYMENT' },
    }));
    try { await this.db.batch(statements); }
    catch (error) {
      if (isNotNullAbortError(error) || isUniqueConstraintError(error)) throw new QuestCardError('STAKE_REVIEW_CONFLICT', '锁仓意图状态已变化，请重新核验', 409);
      throw error;
    }
    return { intentId: row.intent_id, status: 'EXPIRED', releasedCards: ids.length, proof: 'FINAL_NO_PAYMENT' };
  }

  async _expireUnpaidPreparedStake(intent, nowSec) {
    const ids = JSON.parse(intent.card_ids_json);
    const placeholders = ids.map(() => '?').join(',');
    try {
      await this.db.batch([
        bindSql(this.db,
          `UPDATE quest_card_stake_intents SET status = 'EXPIRED', updated_at = ?
           WHERE intent_id = ? AND status IN ('PENDING','REVIEW') AND signing_prepared_at = ? AND expires_at IS ? AND NOT EXISTS (SELECT 1 FROM quest_card_events WHERE event_id = 'stake_evidence:' || quest_card_stake_intents.intent_id)`,
          nowSec, intent.intent_id, intent.signing_prepared_at, intent.expires_at),
        this.db.prepare(
          `UPDATE quest_cards SET status = 'OWNED', locked_round_id = NULL, updated_at = ?
           WHERE changes() = 1 AND card_id IN (${placeholders})
             AND owner_user_id = ? AND locked_round_id = ? AND status = 'LOCKED_IN_ROUND'`,
        ).bind(nowSec, ...ids, intent.user_id, intent.round_id),
        this.db.prepare(
          `INSERT INTO quest_card_events(event_id, card_id, event_type, actor_user_id, detail_json, created_at)
           VALUES (?, ?, CASE WHEN changes() = ? THEN 'STAKE_EXPIRED' ELSE NULL END, ?, ?, ?)`,
        ).bind(`qce_${randomHex(6)}`, ids[0], ids.length, intent.user_id, JSON.stringify({ intentId: intent.intent_id }), nowSec),
      ]);
    } catch (error) {
      if (!isNotNullAbortError(error)) throw error;
    }
  }

  async verifyStakeIntent(
    { intentId, userId, stakeTxHash, onchainStakeRaw },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    await this._releaseExpiredStakeIntents(nowSec);
    const row = await this.db.prepare('SELECT * FROM quest_card_stake_intents WHERE intent_id = ?').bind(String(intentId || '').trim()).first();
    if (!row) throw new QuestCardError('INTENT_NOT_FOUND', '未找到对应插卡预登记记录', 404);
    if (userId && row.user_id !== String(userId)) throw new QuestCardError('FORBIDDEN', '无权核销他人的插卡记录', 403);
    const cardIds = JSON.parse(row.card_ids_json);
    const verifiedResult = (current) => ({
        intentId: row.intent_id,
        roundId: Number(row.round_id),
        userId: row.user_id,
        walletKey: row.wallet_key,
        walletAddress: row.wallet_address,
        cardIds,
        cardCount: Number(row.card_count),
        highestTier: row.highest_tier,
        totalFaceRaw: row.total_face_raw,
        stakeTxHash: current.stake_tx_hash,
        cardVerified: true,
        status: 'VERIFIED',
        alreadyVerified: true,
        grantedDiscountVoucher: null,
    });
    if (row.status === 'VERIFIED') return verifiedResult(row);
    if (!['PENDING', 'REVIEW'].includes(row.status)) throw new QuestCardError('INVALID_STATE', `intent is ${row.status}`, 409);

    let settlement = {};
    let txHashClean = String(stakeTxHash || '').trim();
    if (this.requireOnchainVerification) {
      if (typeof this.stakeDepositVerifier !== 'function') {
        throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '本次锁仓入账核验未配置', 503);
      }
      if (row.signing_prepared_at == null) {
        throw new QuestCardError('STAKE_NOT_PREPARED', '锁仓意图尚未登记签名尝试', 409);
      }
      const proof = await this._readStakeDeposit({
        intentId: row.intent_id,
        walletAddress: row.wallet_address,
        roundId: Number(row.round_id),
        amountRaw: row.total_face_raw,
        createdAt: Number(row.signing_prepared_at),
        txHashHint: txHashClean || null,
      });
      if (!proof?.verified || !proof.txHash) {
        if (proof?.pending) {
          throw new QuestCardError('ONCHAIN_TX_PENDING', '链上入金已受理，待票据确认（ACK）完成', 409, {
            proofStatus: proof.status || 'ACK_PENDING', reason: proof.reason || null,
          });
        }
        if (proof?.rejected) {
          throw new QuestCardError('ONCHAIN_TX_PENDING', '链上入金被退回或未成功，未核销冲关卡', 409, {
            proofStatus: proof.status || 'REJECTED', reason: proof.reason || null,
          });
        }
        throw new QuestCardError('ONCHAIN_TX_PENDING', '本次锁仓入账尚未确认', 409, {
          emptyScan: await this._emptyStakeScan(row.intent_id, proof),
        });
      }
      txHashClean = proof.txHash;
      settlement = { depositId: proof.depositId, ackTxHash: proof.ackTxHash };
    } else {
      if (!txHashClean) throw new QuestCardError('TX_HASH_REQUIRED', 'stakeTxHash required', 400);
      const paid = parsePositiveBigInt(onchainStakeRaw, 'onchainStakeRaw');
      if (paid < BigInt(row.total_face_raw)) {
        throw new QuestCardError('STAKE_AMOUNT_MISMATCH', '链上锁仓金额小于所选冲关卡总额度', 400);
      }
    }

    const placeholders = cardIds.map(() => '?').join(',');
    const stmts = [
      ...this._claimTxHashStmts([txHashClean], 'STAKE_VERIFY', row.intent_id, nowSec),
      bindSql(this.db,
        `UPDATE quest_card_stake_intents SET status = 'VERIFIED', card_verified = 1, stake_tx_hash = ?, updated_at = ?
          WHERE intent_id = ? AND status IN ('PENDING','REVIEW') AND NOT EXISTS (
            SELECT 1 FROM quest_card_events WHERE event_id = ?)`,
        txHashClean, nowSec, row.intent_id, `v17_reward_eligibility:${row.round_id}`),
      this.db
        .prepare(
          `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
           VALUES (?, ?, CASE WHEN (SELECT changes()) > 0 THEN 'STAKE_VERIFIED' ELSE NULL END, ?, ?, ?)`,
        )
        .bind(`qce_${randomHex(6)}`, cardIds[0], row.user_id, JSON.stringify({ intentId: row.intent_id, stakeTxHash: txHashClean, ...settlement }), nowSec),
      this.db
        .prepare(`UPDATE quest_cards SET status = 'CONSUMED', updated_at = ? WHERE card_id IN (${placeholders}) AND status = 'LOCKED_IN_ROUND'`)
        .bind(nowSec, ...cardIds),
    ];
    try {
      await this._assertTxHashesUnusedD1([txHashClean]);
      await this.db.batch(stmts);
    } catch (e) {
      if (isUniqueConstraintError(e) || isNotNullAbortError(e) || e?.code === 'TX_HASH_ALREADY_USED') {
        const current = await bindSql(this.db,
          'SELECT status,stake_tx_hash FROM quest_card_stake_intents WHERE intent_id = ?', row.intent_id).first();
        if (current?.status === 'VERIFIED' && normalizeTxHashKey(current.stake_tx_hash) === normalizeTxHashKey(txHashClean)) {
          return verifiedResult(current);
        }
      }
      if (isUniqueConstraintError(e)) throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
      if (isNotNullAbortError(e)) throw new QuestCardError('INVALID_STATE', '插卡预登记状态已变更，无法核销', 409);
      throw e;
    }

    const slotSum = await bindSql(this.db,
      "SELECT COALESCE(SUM(card_count), 0) AS total_slots FROM quest_card_stake_intents WHERE round_id = ? AND user_id = ? AND status = 'VERIFIED'",
      Number(row.round_id), row.user_id).first();
    let grantedDiscountVoucher = null;
    if (Number(slotSum?.total_slots || 0) >= MAX_SLOTS_PER_ROUND) {
      const nextRoundId = Number(row.round_id) + 1;
      const vid = `qdv_${randomHex(6)}`;
      const ins = await bindSql(this.db,
        `INSERT OR IGNORE INTO quest_card_discount_vouchers (voucher_id, user_id, valid_round_id, fee_bps, status, used_listing_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'AVAILABLE', NULL, ?, ?)`,
        vid, row.user_id, nextRoundId, MARKET_DISCOUNT_FEE_BPS, nowSec, nowSec).run();
      if (ins?.meta?.changes) {
        grantedDiscountVoucher = {
          voucherId: vid,
          userId: row.user_id,
          validRoundId: nextRoundId,
          feeBps: MARKET_DISCOUNT_FEE_BPS,
          status: 'AVAILABLE',
          usedListingId: null,
          createdAt: nowSec,
          updatedAt: nowSec,
        };
      }
    }

    return {
      intentId: row.intent_id,
      roundId: Number(row.round_id),
      userId: row.user_id,
      walletKey: row.wallet_key,
      walletAddress: row.wallet_address,
      cardIds,
      cardCount: Number(row.card_count),
      highestTier: row.highest_tier,
      totalFaceRaw: row.total_face_raw,
      stakeTxHash: txHashClean,
      cardVerified: true,
      status: 'VERIFIED',
      alreadyVerified: false,
      eligibleForHighTierDrops: QUEST_CARD_TIERS[row.highest_tier].rank >= 3,
      grantedDiscountVoucher,
    };
  }

  async isWalletCardVerifiedForRound(walletAddress, roundId) {
    const wKey = addressKey(walletAddress);
    const res = await bindSql(this.db,
      'SELECT highest_tier FROM quest_card_stake_intents WHERE wallet_key = ? AND round_id = ? AND card_verified = 1',
      wKey, Number(roundId)).all();
    const rows = res?.results || [];
    if (!rows.length) return { verified: false, highestTier: null, eligibleForHighTierDrops: false };
    let bestTier = rows[0].highest_tier;
    for (const r of rows) {
      if (QUEST_CARD_TIERS[r.highest_tier].rank > QUEST_CARD_TIERS[bestTier].rank) bestTier = r.highest_tier;
    }
    return { verified: true, highestTier: bestTier, eligibleForHighTierDrops: QUEST_CARD_TIERS[bestTier].rank >= 3 };
  }

  async createListing(
    { userId, walletAddress, cardId, askA9Raw, operationId = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    await this._releaseExpiredLocks(nowSec);
    const uid = String(userId || '').trim();
    if (!uid || !walletAddress) throw new QuestCardError('BAD_REQUEST', 'userId and walletAddress required', 400);
    const ask = parsePositiveBigInt(askA9Raw, 'askA9Raw');
    if (ask < MIN_LISTING_PRICE_RAW) throw new QuestCardError('PRICE_TOO_LOW', '挂单价格不得低于 1 A9', 400);

    const card = await this.db.prepare('SELECT * FROM quest_cards WHERE card_id = ?').bind(String(cardId || '').trim()).first();
    if (!card) throw new QuestCardError('CARD_NOT_FOUND', '未找到对应冲关卡', 404);
    if (card.owner_user_id !== uid) throw new QuestCardError('FORBIDDEN', '只能挂售自己持有的冲关卡', 403);
    if (Number(card.tradable) !== 1) throw new QuestCardError('CARD_NOT_TRADABLE', '绑定卡不可挂售', 400);
    if (card.status !== 'OWNED') throw new QuestCardError('CARD_NOT_AVAILABLE', '该冲关卡当前不可挂售', 409);

    const listingId = `qcl_${randomHex(6)}`;
    const wKey = addressKey(walletAddress);
    try {
      await this.db.batch([
        ...await this._starterChecks(card.card_id, wKey),
        bindSql(this.db,
          "UPDATE quest_cards SET status = 'LISTED', updated_at = ? WHERE card_id = ? AND owner_user_id = ? AND status = 'OWNED' AND tradable = 1",
          nowSec, card.card_id, uid),
        bindSql(this.db,
          `INSERT INTO quest_card_listings (
               listing_id, card_id, seller_user_id, seller_wallet_key, seller_wallet_address,
               tier, face_value_raw, ask_a9_raw, fee_bps, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN (SELECT changes()) = 1 THEN 'OPEN' ELSE NULL END, ?, ?)`,
          listingId, card.card_id, uid, wKey, walletAddress, card.tier, card.face_value_raw, ask.toString(), MARKET_DEFAULT_FEE_BPS, nowSec, nowSec),
        this._eventStmt('LIST', card.card_id, uid, { listingId, askA9Raw: ask.toString() }, nowSec, operationId),
      ]);
    } catch (e) {
      if (/CHECK constraint failed: v\s*=\s*1/i.test(String(e?.cause||e)))
        throw new QuestCardError('BALANCE_PENDING', '可用余额已变动，请重试', 409);
      if (/STARTER_MINIMUM/.test(String(e?.cause||e))) throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
      if (operationId && /UNIQUE constraint failed: quest_card_events.event_id/i.test(String(e?.cause || e))) {
        throw new QuestCardError('ALREADY_PROCESSED', '该请求已执行，请刷新订单记录', 409);
      }
      if (isNotNullAbortError(e)) throw new QuestCardError('CARD_NOT_AVAILABLE', '并发冲突：卡片状态已变更，已完整回滚', 409);
      throw e;
    }
    const row = await bindSql(this.db, 'SELECT * FROM quest_card_listings WHERE listing_id = ?', listingId).first();
    return mapListingRow(row);
  }

  async cancelListing({ userId, listingId }, nowSec = Math.floor(Date.now() / 1000)) {
    await this._releaseExpiredLocks(nowSec);
    const row = await this.db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ?').bind(String(listingId || '').trim()).first();
    if (!row) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    if (row.seller_user_id !== String(userId || '').trim()) throw new QuestCardError('FORBIDDEN', '只能撤销自己的挂单', 403);
    if (row.status === 'LOCKED') throw new QuestCardError('LISTING_LOCKED', '该挂单已被买家锁定支付中，锁定期内禁止撤单', 409);
    if (row.status !== 'OPEN') throw new QuestCardError('INVALID_STATE', `listing is ${row.status}`, 409);

    try {
      await this.db.batch([
        bindSql(this.db,
          "UPDATE quest_card_listings SET status = 'CANCELLED', updated_at = ? WHERE listing_id = ? AND status = 'OPEN'",
          nowSec, row.listing_id),
        this.db
          .prepare(
            `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
             VALUES (?, ?, CASE WHEN (SELECT changes()) > 0 THEN 'CANCEL' ELSE NULL END, ?, ?, ?)`,
          )
          .bind(`qce_${randomHex(6)}`, row.card_id, row.seller_user_id, JSON.stringify({ listingId: row.listing_id }), nowSec),
        this.db.prepare("UPDATE quest_cards SET status = 'OWNED', updated_at = ? WHERE card_id = ? AND status = 'LISTED'").bind(nowSec, row.card_id),
      ]);
    } catch (e) {
      if (/STARTER_MINIMUM/.test(String(e?.cause||e))) throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
      if (isNotNullAbortError(e)) throw new QuestCardError('LISTING_LOCKED', '挂单已被锁定或成交，无法撤单', 409);
      throw e;
    }
    const updated = await bindSql(this.db, 'SELECT * FROM quest_card_listings WHERE listing_id = ?', row.listing_id).first();
    return mapListingRow(updated);
  }

  async updateListingPrice({ userId, listingId, askA9Raw }, nowSec = Math.floor(Date.now() / 1000)) {
    await this._releaseExpiredLocks(nowSec);
    const uid = String(userId || '').trim();
    const row = await this.db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ?').bind(String(listingId || '').trim()).first();
    if (!row) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    if (row.seller_user_id !== uid) throw new QuestCardError('FORBIDDEN', '只能修改自己的挂单价格', 403);
    if (row.status === 'LOCKED') throw new QuestCardError('LISTING_LOCKED', '该挂单已被买家锁定支付中，锁定期内禁止改价', 409);
    if (row.status !== 'OPEN') throw new QuestCardError('INVALID_STATE', `listing is ${row.status}`, 409);

    const ask = parsePositiveBigInt(askA9Raw, 'askA9Raw');
    if (ask < MIN_LISTING_PRICE_RAW) throw new QuestCardError('PRICE_TOO_LOW', '挂单价格不得低于 1 A9', 400);
    const split = computeMarketSplit(ask, row.fee_bps);
    // 将改价更新与 REPRICE 事件写入放入同一 D1 原子批次，防止并发锁单或事件失败导致价格与流水不一致
    try {
      await this.db.batch([
        ...await this._starterChecks(row.card_id, row.seller_wallet_key),
        bindSql(this.db,
          `UPDATE quest_card_listings
             SET ask_a9_raw = ?, seller_net_a9_raw = ?, team_fee_a9_raw = ?, updated_at = ?
             WHERE listing_id = ? AND seller_user_id = ? AND status = 'OPEN'`,
          ask.toString(), split.sellerNetA9Raw, split.teamFeeA9Raw, nowSec, row.listing_id, uid),
        this.db
          .prepare(
            `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
             VALUES (?, ?, CASE WHEN (SELECT changes()) > 0 THEN 'REPRICE' ELSE NULL END, ?, ?, ?)`,
          )
          .bind(`qce_${randomHex(6)}`, row.card_id, uid, JSON.stringify({ listingId: row.listing_id, askA9Raw: ask.toString(), feeBps: split.feeBps }), nowSec),
      ]);
    } catch (e) {
      if (/CHECK constraint failed: v\s*=\s*1/i.test(String(e?.cause||e)))
        throw new QuestCardError('BALANCE_PENDING', '可用余额已变动，请重试', 409);
      if (/STARTER_MINIMUM/.test(String(e?.cause||e))) throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
      if (isNotNullAbortError(e)) throw new QuestCardError('LISTING_LOCKED', '挂单已被锁定或成交，无法改价', 409);
      throw e;
    }
    const updated = await bindSql(this.db, 'SELECT * FROM quest_card_listings WHERE listing_id = ?', row.listing_id).first();
    return mapListingRow(updated);
  }

  async listUserMarketOrders({ userId, status = null, limit = 50, offset = 0, cursor = null, reconcileExpired = true } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    if (reconcileExpired) await this._releaseExpiredLocks(nowSec);
    const uid = String(userId || '').trim();
    const { safeLimit, safeOffset } = clampPagination({ limit, offset });
    const cursorObj = decodeMarketCursor(cursor, 'orders');
    // Merge two ordered index ranges. A row matching both roles appears once,
    // as seller, just like the original OR predicate. Page the merged result.
    let filter = '';
    const args = [];
    if (status) {
      filter += ' AND status = ?';
      args.push(status);
    }
    if (cursorObj) {
      filter += ' AND (created_at, listing_id) < (?, ?)';
      args.push(cursorObj.createdAt, cursorObj.listingId);
    }
    const res = await this.db.prepare(`
      SELECT * FROM quest_card_listings WHERE seller_user_id = ?${filter}
      UNION ALL
      SELECT * FROM quest_card_listings WHERE buyer_user_id = ? AND seller_user_id <> ?${filter}
      ORDER BY created_at DESC, listing_id DESC LIMIT ? OFFSET ?`)
      .bind(uid, ...args, uid, uid, ...args, safeLimit + 1, cursorObj ? 0 : safeOffset).all();
    return marketPage(res?.results || [], r => ({
      ...mapListingRow(r), role: r.seller_user_id === uid ? 'seller' : 'buyer',
    }), { safeLimit, safeOffset, cursorObj });
  }

  async listMarketTradeHistory(options = {}, nowSec = Math.floor(Date.now() / 1000)) {
    const query = marketTradeQuery(options, nowSec);
    // marketTradeQuery verifies the cursor is within the original time window.
    // Seek to its exact (time, id) boundary instead of rereading earlier pages.
    const upper = query.cursor ? '(updated_at, listing_id) < (?, ?)' : 'updated_at <= ?';
    const end = query.cursor ? [query.cursor.filledAt, query.cursor.listingId] : [query.rangeEnd];
    const result = await this.db.prepare(`SELECT listing_id, tier, ask_a9_raw, updated_at FROM quest_card_listings
      WHERE status = 'FILLED' AND tier = ? AND updated_at >= ? AND ${upper}
      ORDER BY updated_at DESC, listing_id DESC LIMIT ?`).bind(query.tier, query.rangeStart, ...end, query.limit + 1).all();
    return marketTradePage(query, (result?.results || []).map(mapTradeRow));
  }

  async listMarketListings({ view, tier = null, limit = 50, offset = 0, cursor = null, roundId = null, reconcileExpired = true } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    if (reconcileExpired) await this._releaseExpiredLocks(nowSec);
    const { safeLimit, safeOffset } = clampPagination({ limit, offset });
    const cursorObj = decodeMarketCursor(cursor, 'listings');
    const filterTier = tier ? normalizeTier(tier) : null;
    const local = await this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p0_market'").first();
    const visible = local ? " AND NOT EXISTS(SELECT 1 FROM p0_paused p WHERE p.listing_id=quest_card_listings.listing_id)" : "";

    if (view === 'floors') {
      const [prices] = await readBatch(this.db, [this.db.prepare(visible?FLOOR_SQL.replaceAll(" ORDER BY",visible+" ORDER BY"):FLOOR_SQL)]);
      const row = prices.results[0];
      if (prices.results.length !== 1 || TIER_ORDER.some(tier => row?.[tier] === undefined)) {
        throw new QuestCardError('CARD_READ_UNAVAILABLE', '冲关卡数据暂不可用', 503);
      }
      return marketFloors(tier => row[tier]);
    }

    // A sparse tier must seek its own prices even before ANALYZE (migration 0021).
    const source = (filterTier ? `${OPEN_TIER} ?` : "FROM quest_card_listings WHERE status = 'OPEN'")+visible;
    const args = filterTier ? [filterTier] : [];
    const size = safeLimit + 1;
    const fields = this.starterFunds
      ? "*, EXISTS(SELECT 1 FROM quest_cards c WHERE c.card_id=quest_card_listings.card_id AND c.source_kind='NEWBIE_FREE') AS starter"
      : "*";
    let page;
    if (cursorObj) {
      const { len, ask, createdAt, listingId } = cursorObj;
      // Under BINARY collation appending the smallest byte moves just past
      // the cursor. Seek there without reading the cursor row a second time.
      // SQLite can merge on equality-bound columns without sorting the
      // price tie or reading a temporary IN table. Use OPEN then T1..T5 as
      // range tags only when ordered. Only the longer range varies in length.
      // Otherwise keep length in the merge order with a singleton IN.
      const tagged = filterTier && filterTier > 'OPEN';
      page = this.db.prepare(`SELECT ${fields}, ${tagged ? 'status AS part, status' : 'LENGTH(ask_a9_raw)'} AS sort_key ${source}
        AND LENGTH(ask_a9_raw) ${tagged ? '= ?' : 'IN (SELECT ?)'} AND (${PRICE_FIELDS}) >= (?, ?, ? || char(0))
        UNION ALL
        SELECT ${fields}, ${tagged ? 'tier, ' : ''}LENGTH(ask_a9_raw) ${source} AND LENGTH(ask_a9_raw) > ?
        ORDER BY ${tagged ? 'part, ' : ''}sort_key, ${PRICE_FIELDS} LIMIT ?`)
        .bind(...args, len, ask, createdAt, listingId, ...args, len, size);
    } else {
      page = this.db.prepare(`SELECT ${fields} ${source} ORDER BY ${PRICE_ORDER} LIMIT ? OFFSET ?`).bind(...args, size, safeOffset);
    }

    const paging = { safeLimit, safeOffset, cursorObj };
    if (view === 'page') {
      const [result] = await readBatch(this.db, [page]);
      return marketPage(result.results, mapListingRow, paging, { view });
    }

    // One snapshot after lock reconciliation. Neither the page nor competition
    // state is reused across requests.
    const [pageRes, aggRes, tradesRes, capsRes] = await readBatch(this.db, [
      page,
      this.db.prepare(`SELECT counts.tier, counts.open_count,
        (SELECT ask_a9_raw FROM quest_card_listings WHERE status = 'OPEN' AND tier = counts.tier${visible}
         ORDER BY ${PRICE_ORDER} LIMIT 1) AS floor_raw
        FROM (SELECT tier, COUNT(*) AS open_count FROM quest_card_listings WHERE status = 'OPEN'${visible} GROUP BY tier) counts`),
      this.db.prepare("SELECT listing_id, tier, ask_a9_raw, updated_at FROM quest_card_listings WHERE status = 'FILLED' ORDER BY updated_at DESC, listing_id DESC LIMIT 120"),
      ...(roundId ? [this._roundCapsQuery(roundId)] : []),
    ]);

    const stats = new Map();
    let totalOpen = 0;
    for (const r of aggRes.results) {
      const openCount = Number(r.open_count || 0);
      if (!filterTier || filterTier === r.tier) totalOpen += openCount;
      stats.set(r.tier, { openCount, floorA9Raw: r.floor_raw ?? null });
    }
    const recentTrades = tradesRes.results.map(mapTradeRow);
    const supplyCaps = roundId ? this._roundCaps(roundId, capsRes) : null;
    return marketPage(pageRes.results, mapListingRow, paging, {
      totalOpen, stats, recentTrades, supplyCaps, teamWalletAddress: this.teamWalletAddress,
    });
  }

  async lockListingForBuy(
    { listingId, buyerUserId, buyerWalletAddress, currentRoundId = null, operationId = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const teamWallet = this._requireTeamWallet();
    if (!normalizeTonAddress(teamWallet)) throw new QuestCardError('TEAM_WALLET_INVALID', '团队收款钱包无效，拒绝锁单', 503);
    await this._releaseExpiredLocks(nowSec);
    const uid = String(buyerUserId || '').trim();
    if (!uid || !buyerWalletAddress) throw new QuestCardError('BAD_REQUEST', 'buyerUserId and buyerWalletAddress required', 400);
    const row = await this.db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ?').bind(String(listingId || '').trim()).first();
    if (!row) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    if (row.status !== 'OPEN') throw new QuestCardError('LISTING_UNAVAILABLE', '该挂单已被抢先锁定或成交', 409);

    const bKey = addressKey(buyerWalletAddress);
    if (row.seller_user_id === uid || row.seller_wallet_key === bKey) {
      throw new QuestCardError('SELF_TRADE_FORBIDDEN', '严禁自买自卖', 400);
    }

    let feeBps = MARKET_DEFAULT_FEE_BPS;
    let appliedVoucherId = null;
    if (currentRoundId) {
      const vRow = await bindSql(this.db,
        "SELECT * FROM quest_card_discount_vouchers WHERE user_id = ? AND valid_round_id = ? AND status = 'AVAILABLE'",
        uid, Number(currentRoundId)).first();
      if (vRow) {
        feeBps = Number(vRow.fee_bps);
        appliedVoucherId = vRow.voucher_id;
      }
    }

    requireMarketWalletSnapshot({ ...row, buyer_wallet_address: buyerWalletAddress, team_fee_wallet_address: teamWallet },
      { strict: this.requireOnchainVerification });
    const split = computeMarketSplit(row.ask_a9_raw, feeBps);
    const memo = `A9MKT:${row.listing_id}:${randomHex(4)}`;
    const lockUntil = nowSec + MARKET_LOCK_TTL_SEC;

    // 原子锁单 + 冻结专属折扣券（若券已被并发占用或挂单已被抢锁，整批回滚）
    const stmts = await this._starterChecks(row.card_id, row.seller_wallet_key, bKey, row.ask_a9_raw);
    if (appliedVoucherId) {
      stmts.push(
        bindSql(this.db,
          "UPDATE quest_card_discount_vouchers SET status = 'LOCKED', used_listing_id = ?, updated_at = ? WHERE voucher_id = ? AND status = 'AVAILABLE'",
          row.listing_id, nowSec, appliedVoucherId),
        bindSql(this.db,
          `UPDATE quest_card_listings
             SET status = CASE WHEN (SELECT changes()) > 0 THEN 'LOCKED' ELSE NULL END,
                 buyer_user_id = ?, buyer_wallet_key = ?, buyer_wallet_address = ?,
                 order_memo = ?, fee_bps = ?, seller_net_a9_raw = ?, team_fee_a9_raw = ?, team_fee_wallet_address = ?,
                 applied_voucher_id = ?, locked_round_id = ?, locked_at = ?, payment_submitted = 0, reconcile_status = NULL,
                 lock_until = ?, updated_at = ?
             WHERE listing_id = ? AND status = 'OPEN' AND ask_a9_raw = ?
               AND (SELECT COUNT(*) FROM quest_card_listings WHERE status = 'LOCKED'
                    AND (buyer_user_id = ? OR buyer_wallet_key = ?)) < ?`,
          uid, bKey, buyerWalletAddress, memo, split.feeBps, split.sellerNetA9Raw, split.teamFeeA9Raw, teamWallet, appliedVoucherId, currentRoundId ? Number(currentRoundId) : null, nowSec, lockUntil, nowSec, row.listing_id, row.ask_a9_raw, uid, bKey, MARKET_MAX_BUYER_LOCKS),
      );
    } else {
      stmts.push(
        bindSql(this.db,
          `UPDATE quest_card_listings
             SET status = 'LOCKED', buyer_user_id = ?, buyer_wallet_key = ?, buyer_wallet_address = ?,
                 order_memo = ?, fee_bps = ?, seller_net_a9_raw = ?, team_fee_a9_raw = ?, team_fee_wallet_address = ?,
                 applied_voucher_id = NULL, locked_round_id = ?, locked_at = ?, payment_submitted = 0, reconcile_status = NULL,
                 lock_until = ?, updated_at = ?
             WHERE listing_id = ? AND status = 'OPEN' AND ask_a9_raw = ?
               AND (SELECT COUNT(*) FROM quest_card_listings WHERE status = 'LOCKED'
                    AND (buyer_user_id = ? OR buyer_wallet_key = ?)) < ?`,
          uid, bKey, buyerWalletAddress, memo, split.feeBps, split.sellerNetA9Raw, split.teamFeeA9Raw, teamWallet, currentRoundId ? Number(currentRoundId) : null, nowSec, lockUntil, nowSec, row.listing_id, row.ask_a9_raw, uid, bKey, MARKET_MAX_BUYER_LOCKS),
      );
    }
    stmts.push(
      this.db
        .prepare(
          `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
           VALUES (?, ?, CASE WHEN (SELECT changes()) > 0 THEN 'LOCK' ELSE NULL END, ?, ?, ?)`,
        )
        .bind(operationId || `qce_${randomHex(6)}`, row.card_id, uid, JSON.stringify({ listingId: row.listing_id, memo, lockUntil, feeBps: split.feeBps, appliedVoucherId, teamFeeWalletAddress: teamWallet }), nowSec),
    );

    try {
      await this.db.batch(stmts);
    } catch (e) {
      if (/CHECK constraint failed: v\s*=\s*1/i.test(String(e?.cause||e)))
        throw new QuestCardError('BALANCE_PENDING', '可用余额已变动，请重试', 409);
      if (/STARTER_MINIMUM/.test(String(e?.cause||e))) throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
      if (operationId && /UNIQUE constraint failed: quest_card_events.event_id/i.test(String(e?.cause || e))) {
        throw new QuestCardError('ALREADY_PROCESSED', '该请求已执行，请刷新订单记录', 409);
      }
      if (isNotNullAbortError(e)) {
        const current = await this.db.prepare('SELECT status, ask_a9_raw FROM quest_card_listings WHERE listing_id = ?').bind(row.listing_id).first();
        if (current?.status === 'OPEN' && String(current.ask_a9_raw) !== String(row.ask_a9_raw)) {
          throw new QuestCardError('PRICE_CHANGED', '挂单价格已变化，请刷新后重新确认', 409);
        }
        if (current?.status === 'OPEN') {
          const locks = await this.db.prepare("SELECT COUNT(*) AS count FROM quest_card_listings WHERE status = 'LOCKED' AND (buyer_user_id = ? OR buyer_wallet_key = ?)")
            .bind(uid, bKey).first();
          if (Number(locks?.count || 0) >= MARKET_MAX_BUYER_LOCKS) {
            throw new QuestCardError('BUYER_LOCK_LIMIT', '待处理订单过多，请先完成或等待原订单处理', 409);
          }
        }
        throw new QuestCardError('LISTING_UNAVAILABLE', '该挂单已被其他买家抢先锁定或折扣券状态已变更', 409);
      }
      throw e;
    }

    const lockedRow = await bindSql(this.db, 'SELECT * FROM quest_card_listings WHERE listing_id = ?', row.listing_id).first();
    return {
      listing: mapListingRow(lockedRow),
      appliedVoucherId,
      frontendCountdownSec: MARKET_FRONTEND_COUNTDOWN_SEC,
      backendLockSec: MARKET_LOCK_TTL_SEC,
      dualTransferPlan: {
        memo,
        sellerTransfer: { to: row.seller_wallet_address, a9AmountRaw: split.sellerNetA9Raw, memo },
        teamFeeTransfer: { to: lockedRow.team_fee_wallet_address, a9AmountRaw: split.teamFeeA9Raw, memo },
      },
    };
  }

  async reconcileExpiredMarketPayments(nowSec, { limit = 10, verifyNoPayment = null } = {}) {
    if (!this.requireOnchainVerification || !this.onchainTransferVerifier) return [];
    const result = await bindSql(this.db,
      `SELECT listing_id, buyer_user_id, buyer_wallet_address, seller_wallet_address, seller_net_a9_raw, team_fee_a9_raw, team_fee_wallet_address, order_memo, created_at, locked_at, lock_until, reconcile_status FROM quest_card_listings
       WHERE status = 'LOCKED' AND lock_until <= ?
         AND COALESCE(reconcile_status, '') != 'REFUND_REVIEW'
         AND (team_fee_wallet_address IS NULL OR payment_submitted = 1
           OR reconcile_status IN ('PAYMENT_PREPARED', 'PAYMENT_PREPARED_BOUNDED', 'PARTIAL_PAYMENT'))
       ORDER BY updated_at, listing_id LIMIT ?`,
      nowSec, Math.min(50, Math.max(1, Number(limit) || 10))).all();
    const outcomes = [];
    for (const order of result?.results || []) {
      let wallets;
      try {
        wallets = requireMarketWalletSnapshot(order);
        await this.confirmListingTrade({
          listingId: order.listing_id,
          buyerUserId: order.buyer_user_id,
          memo: order.order_memo,
        }, nowSec);
        outcomes.push({ listingId: order.listing_id, status: 'FILLED' });
      } catch (error) {
        if (error?.code === 'MARKET_PAYMENT_CONTEXT_REVIEW') {
          // A stale order that lacks its original address must never be reopened or guessed from config.
          const review = await this.db.batch([
            this.db.prepare(`UPDATE quest_card_listings SET reconcile_status = 'REFUND_REVIEW', updated_at = ?
              WHERE listing_id = ? AND status = 'LOCKED' AND order_memo IS ? AND team_fee_wallet_address IS ?
                AND COALESCE(reconcile_status, '') != 'REFUND_REVIEW'`)
              .bind(nowSec, order.listing_id, order.order_memo, order.team_fee_wallet_address),
            this.db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
              SELECT ?,card_id,'MARKET_RECONCILIATION_ESCALATED','system',?,? FROM quest_card_listings
              WHERE listing_id = ? AND changes() = 1`)
              .bind(`qce_market_missing_wallets_${order.listing_id}`, JSON.stringify({
                listingId: order.listing_id, reason: 'PAYMENT_WALLET_SNAPSHOT_UNAVAILABLE',
              }), nowSec, order.listing_id),
          ]);
          if (Number(review?.[0]?.meta?.changes ?? review?.[0]?.changes ?? 0) === 1) {
            outcomes.push({ listingId: order.listing_id, status: 'REFUND_REVIEW' });
          }
          continue;
        }
        if (error?.code === 'ONCHAIN_TX_PENDING' && error.emptyScan === true
            && order.reconcile_status === 'PAYMENT_PREPARED_BOUNDED' && typeof verifyNoPayment === 'function') {
          const proof = await verifyNoPayment({
            orderId: order.listing_id, senderAddress: wallets.buyer,
            minUtime: marketPaymentStart(order),
            expiresAt: Number(order.lock_until),
            paymentRecipients: [wallets.seller, wallets.team], paymentMemo: order.order_memo,
          }).catch(() => null);
          if (proof?.state === 'FINAL_NO_PAYMENT' && Number.isSafeInteger(proof.coveredThrough) && proof.coveredThrough >= Number(order.lock_until)) {
            const result = await this.db.prepare(
              `UPDATE quest_card_listings SET payment_submitted = 0, reconcile_status = NULL, updated_at = ?
               WHERE listing_id = ? AND status = 'LOCKED' AND order_memo = ?
                 AND reconcile_status = 'PAYMENT_PREPARED_BOUNDED' AND team_fee_wallet_address = ?
                 AND NOT EXISTS(SELECT 1 FROM quest_card_events WHERE event_id = ?)`,
            ).bind(nowSec, order.listing_id, order.order_memo, wallets.team, marketEvidenceId(order)).run();
            if (result?.meta?.changes === 1) {
              await this._releaseExpiredLocks(nowSec);
              outcomes.push({ listingId: order.listing_id, status: 'RELEASED' });
              continue;
            }
          }
        }
        if ((error?.hasPaymentEvidence || ['ONCHAIN_TX_PENDING', 'PARTIAL_PAYMENT_DETECTED'].includes(error?.code))
            && nowSec > Number(order.lock_until) + MARKET_REVIEW_ESCALATION_SEC
            && (order.reconcile_status === null || ['PAYMENT_PREPARED', 'PAYMENT_PREPARED_BOUNDED', 'PARTIAL_PAYMENT'].includes(order.reconcile_status))) {
          const escalationEvent = `qce_market_escalated_${order.listing_id}`;
          const escalated = await this.db.batch([
            this.db.prepare(`UPDATE quest_card_listings SET reconcile_status = 'REFUND_REVIEW', updated_at = ?
              WHERE listing_id = ? AND status = 'LOCKED' AND order_memo = ?
                AND (reconcile_status IN ('PAYMENT_PREPARED', 'PAYMENT_PREPARED_BOUNDED', 'PARTIAL_PAYMENT')
                  OR (reconcile_status IS NULL AND payment_submitted = 1))`)
              .bind(nowSec, order.listing_id, order.order_memo),
            this.db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
              SELECT ?,card_id,'MARKET_RECONCILIATION_ESCALATED','system',?,? FROM quest_card_listings
              WHERE listing_id = ? AND changes() = 1`)
              .bind(escalationEvent, JSON.stringify({ listingId: order.listing_id, reason: 'EVIDENCE_UNRESOLVED_24H' }), nowSec, order.listing_id),
          ]);
          if (Number(escalated?.[0]?.meta?.changes ?? escalated?.[0]?.changes ?? 0) === 1) {
            outcomes.push({ listingId: order.listing_id, status: 'REFUND_REVIEW' });
            continue;
          }
        }
        // Only authoritative coverage through the payment deadline permits release.
        await bindSql(this.db,
          "UPDATE quest_card_listings SET updated_at = ? WHERE listing_id = ? AND status = 'LOCKED' AND order_memo = ?",
          nowSec, order.listing_id, order.order_memo).run();
        outcomes.push({ listingId: order.listing_id, status: error?.code || 'RECONCILIATION_ERROR' });
      }
    }
    return outcomes;
  }

  async prepareListingPayment({ listingId, buyerUserId, walletAddress, memo }, nowSec) {
    const row = await this.db.prepare(`SELECT card_id, seller_wallet_key, ask_a9_raw, buyer_wallet_address, seller_wallet_address, team_fee_wallet_address
      FROM quest_card_listings WHERE listing_id = ? AND status = 'LOCKED' AND buyer_user_id = ?
        AND buyer_wallet_key = ? AND order_memo = ?`).bind(listingId, buyerUserId, addressKey(walletAddress), memo).first();
    if (!row) throw new QuestCardError('PAYMENT_NOT_PREPARABLE', '该订单无法发起付款，请查询原单', 409);
    const wallets = requireMarketWalletSnapshot(row, { strict: this.requireOnchainVerification });
    const checks = this.starterFunds ? await this.starterFunds(
      this.db, row.card_id, row.seller_wallet_key, addressKey(walletAddress), row.ask_a9_raw) : [];
    const guard = checks.map(() => ' AND ' + starterGuard()).join('');
    const result = await bindSql(this.db,
      `UPDATE quest_card_listings
       SET reconcile_status = 'PAYMENT_PREPARED_BOUNDED', updated_at = ?
       WHERE listing_id = ? AND status = 'LOCKED' AND buyer_user_id = ?
         AND buyer_wallet_key = ? AND order_memo = ? AND lock_until > ?
         AND payment_submitted = 0 AND reconcile_status IS NULL AND team_fee_wallet_address = ?${guard}
       RETURNING lock_until`,
      nowSec, listingId, buyerUserId, addressKey(walletAddress), memo, nowSec + 30, wallets.team, ...checks.flatMap(c => [c.wallet, c.receipt])).first().catch(e=>{if (/STARTER_MINIMUM/.test(String(e?.cause||e))) throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);throw e});
    if (!result) {
      throw new QuestCardError('PAYMENT_NOT_PREPARABLE', '该订单无法发起付款，请查询原单', 409);
    }
    return { listingId, prepared: true, expiresAt: Number(result.lock_until) };
  }

  async confirmListingTrade(
    { listingId, buyerUserId, txHash, sellerPaidA9Raw, teamFeePaidA9Raw, memo, paymentSubmitted = false },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const row = await this.db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ?').bind(String(listingId || '').trim()).first();
    if (!row) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    const uid = String(buyerUserId || '').trim();
    // 越权保护（IDOR）：已锁定或已成交订单仅限买家本人确认或查询，严禁未授权用户读取或污染 REFUND_QUEUE
    if (row.buyer_user_id && row.buyer_user_id !== uid) {
      throw new QuestCardError('FORBIDDEN', '仅买家本人可查看或确认该订单', 403);
    }
    if (row.status === 'FILLED') {
      if (row.buyer_user_id !== uid) throw new QuestCardError('FORBIDDEN', '仅买家本人可查看或确认该订单', 403);
      return { listing: mapListingRow(row), alreadyFilled: true };
    }

    const wallets = row.status === 'LOCKED' && row.buyer_user_id === uid
      ? requireMarketWalletSnapshot(row, { strict: this.requireOnchainVerification }) : null;
    if (row.reconcile_status === 'REFUND_REVIEW') throw new QuestCardError('MARKET_REFUND_REVIEW', '该订单正在核对协商退款，禁止继续成交', 409);
    const alreadySubmitted = Number(row.payment_submitted || 0) === 1;
    const paymentPrepared = ['PAYMENT_PREPARED', 'PAYMENT_PREPARED_BOUNDED'].includes(row.reconcile_status);
    if (row.status !== 'LOCKED' || row.buyer_user_id !== uid || (row.lock_until && nowSec > Number(row.lock_until) && !alreadySubmitted && !paymentPrepared)) {
      await this._releaseExpiredLocks(nowSec);
      if (row.buyer_user_id === uid || String(txHash || '').trim()) {
        await this._eventStmt('REFUND_QUEUE', row.card_id, uid, { listingId: row.listing_id, txHash, reason: 'LOCK_EXPIRED_OR_NOT_OWNER', sellerPaidA9Raw, teamFeePaidA9Raw }, nowSec).run();
      }
      throw new QuestCardError('LOCK_EXPIRED', '锁单已超时失效，该笔支付已记入异常核对队列', 409);
    }
    if (String(memo || '').trim() !== row.order_memo) {
      throw new QuestCardError('PAYMENT_MEMO_MISMATCH', '支付备注不匹配', 400);
    }

    if (this.starterFunds && !paymentPrepared && !alreadySubmitted &&
        await this.db.prepare("SELECT 1 FROM quest_cards WHERE card_id=? AND source_kind='NEWBIE_FREE'").bind(row.card_id).first()) {
      throw new QuestCardError('PAYMENT_PREPARATION_REQUIRED', '请先核对可用余额和原订单', 409);
    }
    if (paymentSubmitted && !alreadySubmitted) {
      if (this.requireOnchainVerification && !paymentPrepared) {
        throw new QuestCardError('PAYMENT_PREPARATION_REQUIRED', '请先发起付款准备后再提交确认', 409);
      }
      await bindSql(this.db,
        "UPDATE quest_card_listings SET payment_submitted = 1, updated_at = ? WHERE listing_id = ? AND status = 'LOCKED' AND buyer_user_id = ?",
        nowSec, row.listing_id, uid).run();
    }

    let realTxHash = null;
    let feeTxHash = null;
    let txHashesToClaim = [];
    if (this.requireOnchainVerification) {
      if (txHash) await this._assertTxHashesUnusedD1([txHash]);
      let proof;
      try {
        proof = await this._requireOnchainTransfers({
          senderAddress: wallets.buyer,
          evidenceId: marketEvidenceId(row),
          expectedTransfers: [
            { destination: wallets.seller, minAmountRaw: row.seller_net_a9_raw, memo: row.order_memo },
            { destination: wallets.team, minAmountRaw: row.team_fee_a9_raw, memo: row.order_memo },
          ],
          minUtime: marketPaymentStart(row),
        });
      } catch (e) {
      if (/STARTER_MINIMUM/.test(String(e?.cause||e))) throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
        if (e?.code === 'PARTIAL_PAYMENT_DETECTED') {
          await this.db.batch([
            bindSql(this.db,
              `UPDATE quest_card_listings SET payment_submitted = 1, reconcile_status = 'PARTIAL_PAYMENT', updated_at = ?
                WHERE listing_id = ? AND status = 'LOCKED' AND buyer_user_id = ? AND order_memo = ?
                  AND COALESCE(reconcile_status, '') != 'REFUND_REVIEW'`,
              nowSec, row.listing_id, uid, row.order_memo),
            this._eventStmt('PARTIAL_PAYMENT_RECONCILE', row.card_id, uid, {
              listingId: row.listing_id,
              matchedTransfers: e.matchedTransfers || [],
              txHashes: e.txHashes || [],
            }, nowSec),
          ]);
        } else if (e?.hasPaymentEvidence && !alreadySubmitted && !paymentPrepared) {
          await this.db.prepare(`UPDATE quest_card_listings SET payment_submitted = 1, updated_at = ?
            WHERE listing_id = ? AND status = 'LOCKED' AND buyer_user_id = ? AND order_memo = ?`)
            .bind(nowSec, row.listing_id, uid, row.order_memo).run();
        }
        throw e;
      }
      realTxHash = proof.txHash;
      feeTxHash = proof.feeTxHash || proof.txHash;
      txHashesToClaim = proof.txHashes;
      await this._assertTxHashesUnusedD1(txHashesToClaim);
    } else {
      if (!String(txHash || '').trim()) throw new QuestCardError('TX_HASH_REQUIRED', 'txHash required', 400);
      const sPaid = parsePositiveBigInt(sellerPaidA9Raw, 'sellerPaidA9Raw');
      const tPaid = BigInt(String(teamFeePaidA9Raw ?? '0'));
      if (sPaid < BigInt(row.seller_net_a9_raw) || tPaid < BigInt(row.team_fee_a9_raw)) {
        await this._eventStmt('REFUND_QUEUE', row.card_id, uid, { listingId: row.listing_id, txHash, reason: 'UNDERPAID', sellerPaidA9Raw, teamFeePaidA9Raw }, nowSec).run();
        throw new QuestCardError('PAYMENT_UNDERPAID', '实付 A9 金额不足，已记入异常核对队列', 400);
      }
      realTxHash = String(txHash).trim();
      feeTxHash = realTxHash;
      txHashesToClaim = [realTxHash];
      await this._assertTxHashesUnusedD1(txHashesToClaim);
    }

    return this._commitListingTrade(row, { txHash: realTxHash, feeTxHash, txHashes: txHashesToClaim }, nowSec);
  }

  async resolvePartialMarketPayment(args, nowSec = Math.floor(Date.now() / 1000)) {
    return resolvePartialMarketPayment(this, args, nowSec);
  }

  async _commitListingTrade(row, proof, nowSec, extraStatements = [], { refundPreparationEventId = null } = {}) {
    const uid = row.buyer_user_id;
    const realTxHash = proof.txHash;
    const feeTxHash = proof.feeTxHash || realTxHash;
    const txHashesToClaim = proof.txHashes;
    // 单批真原子事务：占用全部 txHash + 条件更新挂单 FILLED + 校验 changes() > 0（否则整批回滚） + 过户卡片 + 核销绑定折扣券
    const stmts = [
      ...this._claimTxHashStmts(txHashesToClaim, 'MARKET_FILL', row.listing_id, nowSec),
      bindSql(this.db,
        `UPDATE quest_card_listings SET status = 'FILLED', buy_tx_hash = ?, fee_tx_hash = ?, reconcile_status = NULL, updated_at = ? WHERE listing_id = ? AND status = 'LOCKED' AND buyer_user_id = ?
          AND order_memo = ? AND team_fee_wallet_address = ?
          AND ((? IS NULL AND COALESCE(reconcile_status, '') != 'REFUND_REVIEW')
            OR (? IS NOT NULL AND NOT EXISTS (SELECT 1 FROM quest_card_events WHERE event_id = ?)))
          AND EXISTS (SELECT 1 FROM quest_cards WHERE card_id = quest_card_listings.card_id AND status = 'LISTED' AND owner_user_id = quest_card_listings.seller_user_id)
          AND (applied_voucher_id IS NULL OR EXISTS (
            SELECT 1 FROM quest_card_discount_vouchers WHERE voucher_id = quest_card_listings.applied_voucher_id
              AND status = 'LOCKED' AND used_listing_id = quest_card_listings.listing_id
          ))`,
        realTxHash, feeTxHash, nowSec, row.listing_id, uid, row.order_memo, row.team_fee_wallet_address,
          refundPreparationEventId, refundPreparationEventId, refundPreparationEventId),
      this.db
        .prepare(
          `INSERT INTO quest_card_events (event_id, card_id, event_type, actor_user_id, detail_json, created_at)
           VALUES (?, ?, CASE WHEN (SELECT changes()) > 0 THEN 'FILL' ELSE NULL END, ?, ?, ?)`,
        )
        .bind(`qce_${randomHex(6)}`, row.card_id, uid, JSON.stringify({ listingId: row.listing_id, txHash: realTxHash, feeTxHash, askA9Raw: row.ask_a9_raw, teamFeeA9Raw: row.team_fee_a9_raw }), nowSec),
      bindSql(this.db,
        "UPDATE quest_cards SET owner_user_id = ?, owner_wallet_key = ?, status = 'OWNED', updated_at = ? WHERE card_id = ? AND status = 'LISTED'",
        row.buyer_user_id, row.buyer_wallet_key, nowSec, row.card_id),
    ];
    if (row.applied_voucher_id) {
      stmts.push(
        bindSql(this.db,
          "UPDATE quest_card_discount_vouchers SET status = 'USED', used_listing_id = ?, updated_at = ? WHERE voucher_id = ? AND status = 'LOCKED' AND used_listing_id = ?",
          row.listing_id, nowSec, row.applied_voucher_id, row.listing_id),
      );
    }

    try {
      await this.db.batch([...stmts, ...extraStatements]);
    } catch (e) {
      if (/STARTER_MINIMUM/.test(String(e?.cause||e))) throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
      if (isUniqueConstraintError(e)) throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
      if (isNotNullAbortError(e)) throw new QuestCardError('LOCK_EXPIRED', '并发冲突：挂单状态已变更，已完整回滚', 409);
      throw e;
    }

    const updatedListing = await bindSql(this.db, 'SELECT * FROM quest_card_listings WHERE listing_id = ?', row.listing_id).first();
    const updatedCard = await bindSql(this.db, 'SELECT * FROM quest_cards WHERE card_id = ?', row.card_id).first();
    return { listing: mapListingRow(updatedListing), card: mapCardRow(updatedCard), alreadyFilled: false };
  }

  async buyOfficialCapCard(
    { userId, walletAddress, tier, txHash, paidA9Raw, memo = null, minUtime = 0, paymentIntent = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const teamWallet = paymentIntent?.recipient || this._requireTeamWallet();
    const t = normalizeTier(tier);
    const spec = QUEST_CARD_TIERS[t];
    if (!spec.officialCapPriceRaw) {
      throw new QuestCardError('CAP_VALVE_UNAVAILABLE', `${t} 无官方封顶价兜底通道，请直接在集市购买`, 400);
    }

    let realTxHash = null;
    let txHashesToClaim = [];
    let paidStr = paymentIntent?.amount_raw || spec.officialCapPriceRaw;
    if (this.requireOnchainVerification) {
      if (!memo || !new RegExp(`^cap:${t}:\\d+$`).test(String(memo).trim())) {
        throw new QuestCardError('CAP_MEMO_INVALID', `官方封顶购卡 memo 缺失或格式错误（须为 cap:${t}:<ts>）`, 400);
      }
      if (txHash) await this._assertTxHashesUnusedD1([txHash]);
      const proof = await this._requireOnchainTransfers({
        senderAddress: walletAddress,
        evidenceId: paymentIntent && 'paid_evidence:' + paymentIntent.intent_id,
        expectedTransfers: [{ destination: teamWallet, minAmountRaw: paidStr, memo: String(memo).trim() }],
        minUtime,
      });
      realTxHash = proof.txHash;
      txHashesToClaim = proof.txHashes;
      await this._assertTxHashesUnusedD1(txHashesToClaim);
    } else {
      const paid = parsePositiveBigInt(paidA9Raw, 'paidA9Raw');
      if (paid < BigInt(spec.officialCapPriceRaw)) {
        throw new QuestCardError('PAYMENT_UNDERPAID', `官方封顶价需支付 ${spec.officialCapPriceRaw} raw A9`, 400);
      }
      if (!String(txHash || '').trim()) throw new QuestCardError('TX_HASH_REQUIRED', 'txHash required', 400);
      realTxHash = String(txHash).trim();
      txHashesToClaim = [realTxHash];
      paidStr = paid.toString();
      await this._assertTxHashesUnusedD1(txHashesToClaim);
    }

    const uid = String(userId || '').trim();
    const wKey = walletAddress ? addressKey(walletAddress) : null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const cardId = `qc_${randomHex(6)}`;
      const serialNo = await this._nextSerial(t);
      const stmts = [
        ...this._batchDebit(t, false, 1, nowSec, null, 'OFFICIAL_CAP'),
        ...this._claimTxHashStmts(txHashesToClaim, 'OFFICIAL_CAP', cardId, nowSec),
        bindSql(this.db,
          `INSERT INTO quest_cards (
               card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw,
               tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'OFFICIAL_CAP', ?, 'OWNED', NULL, ?, ?)`,
          cardId, serialNo, uid, wKey, t, spec.faceValueRaw, realTxHash, nowSec, nowSec),
        this._eventStmt('OFFICIAL_CAP', cardId, uid, { tier: t, txHash: realTxHash, paidA9Raw: paidStr, teamWalletAddress: teamWallet }, nowSec),
      ];
      if (paymentIntent) stmts.push(...this._completePaidCardIntentStmt(paymentIntent, cardId, nowSec));
      try {
        await this.db.batch(stmts);
        const row = await bindSql(this.db, 'SELECT * FROM quest_cards WHERE card_id = ?', cardId).first();
        return { card: mapCardRow(row), paidA9Raw: paidStr, teamWalletAddress: teamWallet };
      } catch (e) {
        this._checkSupplyError(e);
        if (isUniqueConstraintError(e)) {
          if (/quest_card_used_tx_hashes/i.test(String(e?.message || e))) {
            throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
          }
          if (attempt < 4) continue; // serial collision retry
        }
        throw e;
      }
    }
    throw new QuestCardError('SERIAL_ALLOCATION_CONFLICT', '稀缺卡编号并发冲突，请重试', 409);
  }
}
