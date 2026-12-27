// A9 Protocol v15 — Viral Growth Backend Engine (Zero Contract Changes):
//   1) Plan 1: 24H PASS/BURN Prediction Pool (0 TON entry, up to 2.0x invite+exact boost,
//      anti-sybil activation -> promo_balances, streak/winRate/pendingExpiresAt)
//   2) Plan 3: Dynamic OG / Twitter Card (/c/:type/:id + /c/img/:type/:id.png & .svg)
//      including 1200x630 landscape PNG (X/TG OG) & 1080x1920 9:16 portrait PNG (TG Story)

import { parseOptionalBigInt } from './runtime-utils.mjs';

export class GrowthError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const VOUCHER_TTL_MS = 2 * 86400 * 1000; // 2 rounds / 48h
export const DEFAULT_FIRST_LOSS_BONUS_RAW = 500_000_000_000n; // 500 A9（设 0 可热关闭）
export const DEFAULT_FIRST_LOSS_CAP_RAW = 200_000_000_000_000n; // 200,000 A9 / 轮硬上限
export const PRED_POOL_PER_BET_RAW = 800_000_000_000n; // 动态奖池系数：800 A9 / 有效下注
export const MAX_PRED_REWARD_PER_USER_RAW = 2_500_000_000_000n; // 单人单轮最高奖金硬上限：2,500 A9

export function computeNextPendingState(curPendingRaw, curExpiresAt, deltaRaw, nowMs) {
  const curPending = BigInt(curPendingRaw || 0n);
  const delta = BigInt(deltaRaw || 0n);
  const curExp = curExpiresAt === null || curExpiresAt === undefined ? null : Number(curExpiresAt);
  const isExpired = curPending > 0n && curExp !== null && nowMs > curExp;
  const basePending = isExpired ? 0n : curPending;
  if (delta <= 0n) {
    return {
      nextPendingRaw: basePending,
      nextExpiresAt: isExpired ? null : curExp,
    };
  }
  const nextExpiresAt = (basePending > 0n && curExp !== null) ? curExp : (nowMs + VOUCHER_TTL_MS);
  return {
    nextPendingRaw: basePending + delta,
    nextExpiresAt,
  };
}

import { PREDICTION_CARD_REWARDS } from './quest-card-engine.mjs';

export class PredictionEngine {
  constructor({
    defaultPoolA9Raw = '1000000000000000',
    firstLossBonusRaw = DEFAULT_FIRST_LOSS_BONUS_RAW,
    firstLossCapRaw = DEFAULT_FIRST_LOSS_CAP_RAW,
    maxRewardPerUserRaw = MAX_PRED_REWARD_PER_USER_RAW,
    poolPerBetRaw = PRED_POOL_PER_BET_RAW,
    budgetLedger = null,
    questCardEngine = null,
  } = {}) { // default 1,000,000 A9 per round cap
    this.defaultPoolA9Raw = BigInt(defaultPoolA9Raw);
    this.firstLossBonusRaw = parseOptionalBigInt(firstLossBonusRaw, DEFAULT_FIRST_LOSS_BONUS_RAW);
    this.firstLossCapRaw = parseOptionalBigInt(firstLossCapRaw, DEFAULT_FIRST_LOSS_CAP_RAW);
    this.maxRewardPerUserRaw = parseOptionalBigInt(maxRewardPerUserRaw, MAX_PRED_REWARD_PER_USER_RAW);
    this.poolPerBetRaw = parseOptionalBigInt(poolPerBetRaw, PRED_POOL_PER_BET_RAW);
    this.budgetLedger = budgetLedger;
    this.questCardEngine = questCardEngine;
    // key: `${roundId}:${userId}` -> bet record
    this.bets = new Map();
    // key: `${roundId}:${referrerId}` -> Set<inviteeUserId>
    this.roundInvites = new Map();
    // userId -> { pendingActivationRaw, activatedRaw, pendingExpiresAt, totalSettled, totalWon, streak }
    this.userStats = new Map();
    // roundId -> 'PASS' | 'BURN'
    this.settledRounds = new Map();
    // activationId -> { activationId, userId, walletAddress, activatedRaw }
    this.activations = new Map();
    // voucherId -> { voucherId, userId, sourceBucket, sourceKind, sourceRef, amountRaw, expiresAtMs, status, activationId, resolvedAt, createdAt, updatedAt }
    this.vouchers = new Map();
  }

  _getOrCreateStats(uid) {
    let st = this.userStats.get(uid);
    if (!st) {
      st = {
        pendingActivationRaw: 0n,
        activatedRaw: 0n,
        pendingExpiresAt: null,
        totalSettled: 0,
        totalWon: 0,
        streak: 0,
      };
      this.userStats.set(uid, st);
    }
    return st;
  }

  _reclaimExpiredForUser(uid, nowMs, budgetLedger = this.budgetLedger) {
    const nowSec = Math.floor(nowMs / 1000);
    const expired = [];
    for (const v of this.vouchers.values()) {
      if (v.userId === uid && v.status === 'PENDING' && Number(v.expiresAtMs) < nowMs) {
        expired.push(v);
      }
    }
    const st = this.userStats.get(uid);
    const bucketSums = new Map();
    let reclaimedRaw = 0n;
    for (const v of expired) {
      v.status = 'EXPIRED_RELEASED';
      v.resolvedAt = nowSec;
      v.updatedAt = nowSec;
      const amt = BigInt(v.amountRaw || '0');
      reclaimedRaw += amt;
      bucketSums.set(v.sourceBucket, (bucketSums.get(v.sourceBucket) || 0n) + amt);
    }
    if (st && st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt) {
      st.pendingActivationRaw = 0n;
      st.pendingExpiresAt = null;
    } else if (st && reclaimedRaw > 0n) {
      st.pendingActivationRaw = st.pendingActivationRaw >= reclaimedRaw ? st.pendingActivationRaw - reclaimedRaw : 0n;
      if (st.pendingActivationRaw === 0n) st.pendingExpiresAt = null;
    }
    for (const [bucket, sum] of bucketSums.entries()) {
      if (sum > 0n && budgetLedger && typeof budgetLedger.release === 'function') {
        budgetLedger.release(bucket, sum, nowSec);
      }
    }
    return { reclaimedVouchers: expired.length, reclaimedRaw, bucketSums };
  }

  placeBet({ roundId, userId, side, guessSlots = null, referrerId = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const rId = Number(roundId);
    const uid = String(userId || '').trim();
    const normSide = String(side || '').toUpperCase();
    if (!uid || !Number.isInteger(rId) || rId < 1) throw new GrowthError('BAD_REQUEST', 'valid roundId and userId required');
    if (normSide !== 'PASS' && normSide !== 'BURN') throw new GrowthError('BAD_REQUEST', 'side must be PASS or BURN');
    if (this.settledRounds.has(rId)) throw new GrowthError('ROUND_SETTLED', `round ${rId} prediction already settled`);

    const key = `${rId}:${uid}`;
    if (this.bets.has(key)) throw new GrowthError('ALREADY_BET', 'user already placed a prediction for this round');

    const slots = guessSlots === null || guessSlots === undefined ? null : Number(guessSlots);
    if (slots !== null && (!Number.isInteger(slots) || slots < 0 || slots > 12)) {
      throw new GrowthError('BAD_REQUEST', 'guessSlots must be 0..12');
    }

    const cleanRef = referrerId && String(referrerId).trim() !== uid ? String(referrerId).trim() : null;
    if (cleanRef) {
      const invKey = `${rId}:${cleanRef}`;
      let set = this.roundInvites.get(invKey);
      if (!set) {
        set = new Set();
        this.roundInvites.set(invKey, set);
      }
      set.add(uid);
    }

    const rec = {
      roundId: rId,
      userId: uid,
      side: normSide,
      guessSlots: slots,
      referrerId: cleanRef,
      status: 'OPEN',
      rewardRaw: '0',
      createdAt: nowSec,
    };
    this.bets.set(key, rec);
    return rec;
  }

  getInviteBoostCount(roundId, userId) {
    if (!roundId || !userId) return 0;
    const set = this.roundInvites.get(`${Number(roundId)}:${String(userId).trim()}`);
    return set ? Math.min(5, set.size) : 0;
  }

  getRoundStats(roundId) {
    const rId = Number(roundId);
    let passCount = 0;
    let burnCount = 0;
    for (const b of this.bets.values()) {
      if (b.roundId !== rId) continue;
      if (b.side === 'PASS') passCount += 1;
      else burnCount += 1;
    }
    const total = passCount + burnCount;
    const winningSide = this.settledRounds.get(rId) || null;
    return {
      roundId: rId,
      passCount,
      burnCount,
      total,
      passPct: total > 0 ? Math.round((passCount / total) * 100) : 50,
      burnPct: total > 0 ? Math.round((burnCount / total) * 100) : 50,
      settled: winningSide !== null,
      winningSide,
    };
  }

  /**
   * Settle all predictions for roundId once the round finishes.
   * Weight base = 10n (1.0x):
   *   +5n (+0.5x) for exact qualified slot guess
   *   +min(5, inviteBoostCount) (+0.1x per friend invited in roundId, max +0.5x)
   *   Capped at 20n (2.0x).
   * Updates streak, winRate, pendingExpiresAt (nowMs + 48h), and per-voucher records.
   */
  async settleRoundBets(roundId, passed, actualQualified, poolA9Raw = this.defaultPoolA9Raw, nowMs = Date.now(), { budgetLedger = this.budgetLedger, questCardEngine = this.questCardEngine } = {}) {
    const rId = Number(roundId);
    if (this.settledRounds.has(rId)) throw new GrowthError('ROUND_SETTLED', `round ${rId} already settled`);
    const winSide = passed ? 'PASS' : 'BURN';
    const rawPool = BigInt(poolA9Raw);
    const nowSec = Math.floor(nowMs / 1000);

    const roundBets = [];
    for (const b of this.bets.values()) {
      if (b.roundId === rId) roundBets.push(b);
    }

    if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
      let winnersCount = 0;
      let firstLossBonusCount = 0;
      let mintedCardsCount = 0;
      for (const b of roundBets) {
        if (b.status !== 'OPEN') continue;
        const st = this._getOrCreateStats(b.userId);
        if (b.side === winSide) {
          const res = await questCardEngine.issuePromoCards(
            {
              channel: 'PREDICTION',
              sourceRef: `win:${rId}:${b.userId}`,
              recipientUserId: b.userId,
              cards: PREDICTION_CARD_REWARDS.win,
              roundId: rId,
            },
            nowSec,
          );
          if (res?.minted) mintedCardsCount += (res.cards || []).length;
          st.totalSettled += 1;
          st.totalWon += 1;
          st.streak += 1;
          b.status = 'WON_CARD_ISSUED';
          b.rewardRaw = '0';
          winnersCount += 1;
        } else {
          const flRef = `first_loss:${b.userId}`;
          const prevFl = typeof questCardEngine.getPromoJob === 'function'
            ? await questCardEngine.getPromoJob('PREDICTION', flRef)
            : null;
          if (!prevFl || prevFl.status !== 'COMPLETED') {
            const res = await questCardEngine.issuePromoCards(
              {
                channel: 'PREDICTION',
                sourceRef: flRef,
                recipientUserId: b.userId,
                cards: PREDICTION_CARD_REWARDS.firstLoss,
                roundId: rId,
              },
              nowSec,
            );
            if (res?.minted) mintedCardsCount += (res.cards || []).length;
            b.status = 'LOST_FIRST_BONUS';
            b.rewardRaw = '0';
            firstLossBonusCount += 1;
          } else {
            b.status = 'LOST';
            b.rewardRaw = '0';
          }
          st.totalSettled += 1;
          st.streak = 0;
        }
      }
      this.settledRounds.set(rId, winSide);
      return {
        roundId: rId,
        winSide,
        winnersCount,
        effectivePoolRaw: '0',
        distributedRaw: '0',
        firstLossBonusCount,
        firstLossBonusDistributedRaw: '0',
        mintedCardsCount,
        rewardMode: 'QUEST_CARDS',
      };
    }

    const dynamicCap = this.poolPerBetRaw > 0n ? BigInt(roundBets.length) * this.poolPerBetRaw : rawPool;
    const effectivePool = rawPool < dynamicCap ? rawPool : dynamicCap;

    const winners = [];
    const losers = [];
    let totalWeight = 0n;
    let firstLossRemaining = this.firstLossCapRaw;
    let firstLossBonusCount = 0;
    let firstLossBonusDistributed = 0n;

    for (const b of roundBets) {
      const st = this._getOrCreateStats(b.userId);
      if (b.side === winSide) {
        const exactBoost = b.guessSlots !== null && b.guessSlots === Number(actualQualified) ? 5n : 0n;
        const inviteBoost = BigInt(this.getInviteBoostCount(rId, b.userId));
        const rawW = 10n + exactBoost + inviteBoost;
        const weight = rawW > 20n ? 20n : rawW;
        winners.push({ bet: b, weight });
        totalWeight += weight;
      } else {
        const isFirstSettled = st.totalSettled === 0;
        if (isFirstSettled && this.firstLossBonusRaw > 0n && firstLossRemaining >= this.firstLossBonusRaw) {
          firstLossRemaining -= this.firstLossBonusRaw;
          firstLossBonusCount += 1;
          firstLossBonusDistributed += this.firstLossBonusRaw;
          losers.push({ bet: b, bonusRaw: this.firstLossBonusRaw });
        } else {
          losers.push({ bet: b, bonusRaw: 0n });
        }
      }
    }

    let distributed = 0n;
    const winnerPayouts = [];
    for (const { bet, weight } of winners) {
      let amt = totalWeight > 0n ? (effectivePool * weight) / totalWeight : 0n;
      if (this.maxRewardPerUserRaw > 0n && amt > this.maxRewardPerUserRaw) {
        amt = this.maxRewardPerUserRaw;
      }
      distributed += amt;
      winnerPayouts.push({ bet, amt });
    }

    const totalBudgetNeed = distributed + firstLossBonusDistributed;
    if (totalBudgetNeed > 0n && budgetLedger && typeof budgetLedger.reserve === 'function') {
      await budgetLedger.reserve('prediction', totalBudgetNeed, nowSec);
    }

    for (const { bet, bonusRaw } of losers) {
      await this._reclaimExpiredForUser(bet.userId, nowMs, budgetLedger);
      const st = this._getOrCreateStats(bet.userId);
      st.totalSettled += 1;
      st.streak = 0;
      if (bonusRaw > 0n) {
        const next = computeNextPendingState(st.pendingActivationRaw, st.pendingExpiresAt, bonusRaw, nowMs);
        st.pendingActivationRaw = next.nextPendingRaw;
        st.pendingExpiresAt = next.nextExpiresAt;
        bet.status = 'LOST_FIRST_BONUS';
        bet.rewardRaw = bonusRaw.toString();
        const vId = `pred_fl:${rId}:${bet.userId}`;
        if (!this.vouchers.has(vId)) {
          this.vouchers.set(vId, {
            voucherId: vId,
            userId: bet.userId,
            sourceBucket: 'prediction',
            sourceKind: 'PREDICTION_FIRST_LOSS',
            sourceRef: `round:${rId}`,
            amountRaw: bonusRaw.toString(),
            expiresAtMs: next.nextExpiresAt,
            status: 'PENDING',
            activationId: null,
            resolvedAt: null,
            createdAt: nowSec,
            updatedAt: nowSec,
          });
        }
      } else {
        bet.status = 'LOST';
        bet.rewardRaw = '0';
      }
    }

    for (const { bet, amt } of winnerPayouts) {
      await this._reclaimExpiredForUser(bet.userId, nowMs, budgetLedger);
      const st = this._getOrCreateStats(bet.userId);
      st.totalSettled += 1;
      st.totalWon += 1;
      st.streak += 1;
      const next = computeNextPendingState(st.pendingActivationRaw, st.pendingExpiresAt, amt, nowMs);
      st.pendingActivationRaw = next.nextPendingRaw;
      st.pendingExpiresAt = next.nextExpiresAt;
      bet.status = 'WON_PENDING_ACTIVATION';
      bet.rewardRaw = amt.toString();
      if (amt > 0n) {
        const vId = `pred_win:${rId}:${bet.userId}`;
        if (!this.vouchers.has(vId)) {
          this.vouchers.set(vId, {
            voucherId: vId,
            userId: bet.userId,
            sourceBucket: 'prediction',
            sourceKind: 'PREDICTION_WIN',
            sourceRef: `round:${rId}`,
            amountRaw: amt.toString(),
            expiresAtMs: next.nextExpiresAt,
            status: 'PENDING',
            activationId: null,
            resolvedAt: null,
            createdAt: nowSec,
            updatedAt: nowSec,
          });
        }
      }
    }

    this.settledRounds.set(rId, winSide);
    return {
      roundId: rId,
      winSide,
      winnersCount: winners.length,
      effectivePoolRaw: effectivePool.toString(),
      distributedRaw: distributed.toString(),
      firstLossBonusCount,
      firstLossBonusDistributedRaw: firstLossBonusDistributed.toString(),
    };
  }

  /**
   * Credit pending activation bonus into the user's 48h vault (used by free bronze/silver chests,
   * warmup chests, and captain founding bonus). Reclaims any expired vouchers before opening a new window,
   * and NEVER extends an active earlier pendingExpiresAt.
   */
  async creditPendingBonus(
    userId,
    amountRaw,
    nowMs = Date.now(),
    { sourceBucket = null, sourceKind = null, sourceRef = null, voucherId = null, budgetLedger = this.budgetLedger } = {},
  ) {
    const uid = String(userId || '').trim();
    const amt = BigInt(amountRaw || 0n);
    if (!uid || amt <= 0n) return { userId: uid, pendingActivationRaw: '0' };
    await this._reclaimExpiredForUser(uid, nowMs, budgetLedger);
    const st = this._getOrCreateStats(uid);
    const next = computeNextPendingState(st.pendingActivationRaw, st.pendingExpiresAt, amt, nowMs);
    st.pendingActivationRaw = next.nextPendingRaw;
    st.pendingExpiresAt = next.nextExpiresAt;
    if (sourceBucket) {
      const nowSec = Math.floor(nowMs / 1000);
      const vId = voucherId ? String(voucherId) : `v_${sourceKind || 'BONUS'}_${uid}_${nowMs}_${this.vouchers.size}`;
      if (!this.vouchers.has(vId)) {
        this.vouchers.set(vId, {
          voucherId: vId,
          userId: uid,
          sourceBucket: String(sourceBucket),
          sourceKind: String(sourceKind || 'PENDING_BONUS'),
          sourceRef: String(sourceRef || vId),
          amountRaw: amt.toString(),
          expiresAtMs: next.nextExpiresAt,
          status: 'PENDING',
          activationId: null,
          resolvedAt: null,
          createdAt: nowSec,
          updatedAt: nowSec,
        });
      }
    }
    return { userId: uid, pendingActivationRaw: st.pendingActivationRaw.toString(), pendingExpiresAt: st.pendingExpiresAt };
  }

  /**
   * Anti-sybil activation: requires qualified === true and non-expired voucher (nowMs <= pendingExpiresAt).
   * Atomically marks PENDING vouchers ACTIVATED and moves pending rewards into promoEngine.
   */
  activateToPromo(userId, walletAddress, promoEngine, { qualified = false, nowMs = Date.now(), activationId = null, budgetLedger = this.budgetLedger } = {}) {
    const uid = String(userId || '').trim();
    if (qualified !== true) {
      throw new GrowthError(
        'ACTIVATION_REQUIREMENT_UNMET',
        '请先在宝箱商城购任意宝箱（0.99 GRAM 起）、链上锁仓，或直邀 1 位好友购箱后再激活',
      );
    }

    if (activationId && this.activations.has(String(activationId))) {
      const prev = this.activations.get(String(activationId));
      if (prev.userId !== uid) throw new GrowthError('ACTIVATION_ID_CONFLICT', 'activationId belongs to another user');
      return { ...prev, idempotent: true };
    }

    const st = this.userStats.get(uid);
    if (!st || st.pendingActivationRaw <= 0n) {
      return { userId: uid, walletAddress, activatedRaw: '0', activationId: null, idempotent: false };
    }

    if (st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt) {
      this._reclaimExpiredForUser(uid, nowMs, budgetLedger);
      throw new GrowthError('VOUCHER_EXPIRED', '待激活预言奖励已过期');
    }

    const amt = st.pendingActivationRaw;
    const nowSec = Math.floor(nowMs / 1000);
    const actId = activationId ? String(activationId) : `act:${uid}:${nowMs}`;
    st.pendingActivationRaw = 0n;
    st.pendingExpiresAt = null;
    st.activatedRaw += amt;
    for (const v of this.vouchers.values()) {
      if (v.userId === uid && v.status === 'PENDING' && Number(v.expiresAtMs) >= nowMs) {
        v.status = 'ACTIVATED';
        v.activationId = actId;
        v.resolvedAt = nowSec;
        v.updatedAt = nowSec;
      }
    }
    const result = { userId: uid, walletAddress, activatedRaw: amt.toString(), activationId: actId, idempotent: false };
    this.activations.set(actId, result);
    if (promoEngine && typeof promoEngine.creditReward === 'function') {
      promoEngine.creditReward(walletAddress, amt);
    }
    return result;
  }

  async reclaimExpiredVouchers(nowMs = Date.now(), { budgetLedger = this.budgetLedger, userId = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit || 50))));
    const targetUsers = new Set();
    if (userId) {
      targetUsers.add(String(userId).trim());
    } else {
      for (const v of this.vouchers.values()) {
        if (v.status === 'PENDING' && Number(v.expiresAtMs) < nowMs) {
          targetUsers.add(v.userId);
          if (targetUsers.size >= safeLimit) break;
        }
      }
      if (targetUsers.size < safeLimit) {
        for (const [uid, st] of this.userStats.entries()) {
          if (st.pendingActivationRaw > 0n && st.pendingExpiresAt !== null && nowMs > st.pendingExpiresAt) {
            targetUsers.add(uid);
            if (targetUsers.size >= safeLimit) break;
          }
        }
      }
    }
    let processedUsers = 0;
    let reclaimedVouchers = 0;
    let reclaimedRaw = 0n;
    const byBucket = {};
    for (const uid of targetUsers) {
      const r = await this._reclaimExpiredForUser(uid, nowMs, budgetLedger);
      if (r.reclaimedVouchers > 0 || r.reclaimedRaw > 0n) processedUsers += 1;
      reclaimedVouchers += r.reclaimedVouchers;
      reclaimedRaw += r.reclaimedRaw;
      for (const [b, amt] of r.bucketSums.entries()) {
        byBucket[b] = (BigInt(byBucket[b] || '0') + amt).toString();
      }
    }
    return { processedUsers, reclaimedVouchers, reclaimedRaw: reclaimedRaw.toString(), byBucket };
  }

  listPendingVouchers(userId = null, { status = null } = {}) {
    const out = [];
    for (const v of this.vouchers.values()) {
      if (userId && v.userId !== String(userId).trim()) continue;
      if (status && v.status !== status) continue;
      out.push({ ...v });
    }
    return out;
  }

  getUserSummary(userId, roundId = null) {
    const uid = String(userId || '').trim();
    const st = this.userStats.get(uid) || {
      pendingActivationRaw: 0n,
      activatedRaw: 0n,
      pendingExpiresAt: null,
      totalSettled: 0,
      totalWon: 0,
      streak: 0,
    };
    const currentBet = roundId ? (this.bets.get(`${Number(roundId)}:${uid}`) || null) : null;
    const inviteBoostCount = roundId ? this.getInviteBoostCount(roundId, uid) : 0;
    const winRate = st.totalSettled > 0 ? Math.round((st.totalWon / st.totalSettled) * 100) : null;
    return {
      userId: uid,
      pendingActivationRaw: st.pendingActivationRaw.toString(),
      activatedRaw: st.activatedRaw.toString(),
      currentBet,
      streak: st.streak,
      winRate,
      inviteBoostCount,
      pendingExpiresAt: st.pendingExpiresAt,
    };
  }

  listExpiringPendingVaults({ nowMs = Date.now(), windowMs = 6 * 3600 * 1000, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const deadlineMs = Number(nowMs) + Number(windowMs);
    const matches = [];
    for (const [uid, st] of this.userStats.entries()) {
      if (st.pendingActivationRaw <= 0n || st.pendingExpiresAt === null) continue;
      const exp = Number(st.pendingExpiresAt);
      if (exp > nowMs && exp <= deadlineMs) {
        matches.push({
          userId: uid,
          pendingActivationRaw: st.pendingActivationRaw.toString(),
          pendingExpiresAt: exp,
        });
      }
    }
    matches.sort((a, b) => a.pendingExpiresAt - b.pendingExpiresAt);
    return matches.slice(0, safeLimit);
  }
}

// ---------------------------------------------------------------------------
// Phase 3: Handbook Stamp & Non-Financial Progression Engine
// ---------------------------------------------------------------------------
export const EXP_PER_LEVEL = 200;

export const DAILY_STAMP_KEYS = Object.freeze([
  'daily_checkin',
  'daily_prediction',
  'daily_observe',
  'daily_share',
]);

export const PROGRESSION_TASKS = Object.freeze({
  daily_checkin: {
    key: 'daily_checkin',
    kind: 'daily',
    exp: 30,
    periodType: 'DAILY',
    zh: '广场打卡章',
    en: 'Plaza Check-in Stamp',
  },
  daily_prediction: {
    key: 'daily_prediction',
    kind: 'daily',
    exp: 50,
    periodType: 'DAILY',
    zh: '12H 竞猜章',
    en: '12H Prediction Stamp',
  },
  daily_observe: {
    key: 'daily_observe',
    kind: 'daily',
    exp: 30,
    periodType: 'DAILY',
    zh: '12H 巡视章',
    en: '12H Logbook Stamp',
  },
  daily_share: {
    key: 'daily_share',
    kind: 'daily',
    exp: 40,
    periodType: 'DAILY',
    zh: '纸艺分享章',
    en: 'Paper Share Stamp',
  },
  daily_full_bonus: {
    key: 'daily_full_bonus',
    kind: 'bonus',
    exp: 80,
    periodType: 'DAILY',
    zh: '今日满章加赠',
    en: 'Daily Full Stamp Bonus',
  },
  ach_first_stamp: {
    key: 'ach_first_stamp',
    kind: 'achievement',
    exp: 50,
    periodType: 'ONCE',
    zh: '初入手账',
    en: 'First Stamp',
  },
  ach_streak_3: {
    key: 'ach_streak_3',
    kind: 'achievement',
    exp: 120,
    periodType: 'ONCE',
    zh: '三日连签章',
    en: '3-Day Streak',
  },
  ach_pred_pioneer: {
    key: 'ach_pred_pioneer',
    kind: 'achievement',
    exp: 100,
    periodType: 'ONCE',
    zh: '竞猜观星者',
    en: 'Prediction Pioneer',
  },
  ach_stamp_10: {
    key: 'ach_stamp_10',
    kind: 'achievement',
    exp: 200,
    periodType: 'ONCE',
    zh: '十章收藏家',
    en: '10-Stamp Collector',
  },
});

export function utcDayFromSec(nowSec = Math.floor(Date.now() / 1000)) {
  const sec = Number.isFinite(Number(nowSec)) ? Number(nowSec) : Math.floor(Date.now() / 1000);
  return new Date(sec * 1000).toISOString().slice(0, 10);
}

export function prevUtcDay(dayStr) {
  if (!dayStr || !/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) return null;
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - 86400 * 1000).toISOString().slice(0, 10);
}

export function levelFromExp(exp) {
  const safeExp = Math.max(0, Math.floor(Number(exp) || 0));
  return Math.floor(safeExp / EXP_PER_LEVEL) + 1;
}

export function computeEffectiveStreak(checkinStreak, lastCheckinDay, todayStr) {
  const s = Math.max(0, Number(checkinStreak) || 0);
  if (!lastCheckinDay || s === 0) return 0;
  if (lastCheckinDay === todayStr || lastCheckinDay === prevUtcDay(todayStr) || lastCheckinDay > todayStr) {
    return s;
  }
  return 0;
}

export function buildProgressionSummary({
  userId,
  exp = 0,
  checkinStreak = 0,
  lastCheckinDay = null,
  totalStamps = 0,
  todayStr,
  todayClaims = [],
  onceClaims = [],
  hasPredictionBet = false,
  hasEverPredicted = false,
}) {
  const safeExp = Math.max(0, Math.floor(Number(exp) || 0));
  const level = levelFromExp(safeExp);
  const currentLevelExp = safeExp % EXP_PER_LEVEL;
  const effectiveStreak = computeEffectiveStreak(checkinStreak, lastCheckinDay, todayStr);
  const todaySet = new Set(todayClaims);
  const onceSet = new Set(onceClaims);
  const dailyDoneCount = DAILY_STAMP_KEYS.filter((k) => todaySet.has(k)).length;
  const allDailyStampsDone = dailyDoneCount === DAILY_STAMP_KEYS.length;

  return {
    userId: String(userId),
    assetNature: 'NON_FINANCIAL_GAME_PROGRESSION',
    tradable: false,
    convertibleToA9: false,
    todayUtc: todayStr,
    exp: safeExp,
    level,
    expPerLevel: EXP_PER_LEVEL,
    currentLevelExp,
    nextLevelExp: EXP_PER_LEVEL,
    progressPct: Math.min(100, Math.round((currentLevelExp / EXP_PER_LEVEL) * 100)),
    checkinStreak: effectiveStreak,
    lastCheckinDay: lastCheckinDay || null,
    totalStamps: Math.max(0, Number(totalStamps) || 0),
    dailyDoneCount,
    dailyTotalCount: DAILY_STAMP_KEYS.length,
    allDailyStampsDone,
    dailyFullBonusClaimed: todaySet.has('daily_full_bonus'),
    todayClaims: Array.from(todaySet),
    achievementsClaimed: Array.from(onceSet),
    unlockableAchievements: [
      ...(totalStamps >= 1 && !onceSet.has('ach_first_stamp') ? ['ach_first_stamp'] : []),
      ...(effectiveStreak >= 3 && !onceSet.has('ach_streak_3') ? ['ach_streak_3'] : []),
      ...((hasPredictionBet || hasEverPredicted || todaySet.has('daily_prediction')) && !onceSet.has('ach_pred_pioneer') ? ['ach_pred_pioneer'] : []),
      ...(totalStamps >= 10 && !onceSet.has('ach_stamp_10') ? ['ach_stamp_10'] : []),
    ],
  };
}

export class ProgressionEngine {
  constructor() {
    // userId -> { exp, level, checkinStreak, lastCheckinDay, totalStamps, updatedAt }
    this.users = new Map();
    // `${userId}:${taskKey}:${periodKey}` -> { userId, taskKey, periodKey, expAwarded, claimedAt }
    this.claims = new Map();
  }

  _getOrCreateUser(uid) {
    let u = this.users.get(uid);
    if (!u) {
      u = {
        userId: uid,
        exp: 0,
        level: 1,
        checkinStreak: 0,
        lastCheckinDay: null,
        totalStamps: 0,
        updatedAt: 0,
      };
      this.users.set(uid, u);
    }
    return u;
  }

  getUserSummary(userId, nowSec = Math.floor(Date.now() / 1000), { hasPredictionBet = false } = {}) {
    const uid = String(userId || '').trim();
    if (!uid) throw new GrowthError('BAD_REQUEST', 'userId required');
    const todayStr = utcDayFromSec(nowSec);
    const u = this._getOrCreateUser(uid);
    const todayClaims = [];
    const onceClaims = [];
    let hasEverPredicted = Boolean(hasPredictionBet);
    for (const c of this.claims.values()) {
      if (c.userId !== uid) continue;
      if (c.periodKey === todayStr) todayClaims.push(c.taskKey);
      if (c.periodKey === 'ONCE') onceClaims.push(c.taskKey);
      if (c.taskKey === 'daily_prediction') hasEverPredicted = true;
    }
    return buildProgressionSummary({
      userId: uid,
      exp: u.exp,
      checkinStreak: u.checkinStreak,
      lastCheckinDay: u.lastCheckinDay,
      totalStamps: u.totalStamps,
      todayStr,
      todayClaims,
      onceClaims,
      hasPredictionBet,
      hasEverPredicted,
    });
  }

  claimTask({ userId, taskKey, hasPredictionBet = false }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(userId || '').trim();
    const tKey = String(taskKey || '').trim();
    if (!uid || !tKey) throw new GrowthError('BAD_REQUEST', 'userId and taskKey required');
    const task = PROGRESSION_TASKS[tKey];
    if (!task) throw new GrowthError('UNKNOWN_TASK', `unknown progression task: ${tKey}`);

    const todayStr = utcDayFromSec(nowSec);
    const periodKey = task.periodType === 'ONCE' ? 'ONCE' : todayStr;
    const claimId = `${uid}:${tKey}:${periodKey}`;
    if (this.claims.has(claimId)) {
      throw new GrowthError('ALREADY_CLAIMED', '该手账印章已盖章领取，不可重复领取');
    }

    const u = this._getOrCreateUser(uid);
    const curStreak = computeEffectiveStreak(u.checkinStreak, u.lastCheckinDay, todayStr);

    // 校验任务前置条件
    if (tKey === 'daily_prediction' && !hasPredictionBet) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '请先参与本轮 0 GRAM 12H 达标竞猜后再盖章');
    }
    if (tKey === 'daily_full_bonus') {
      const allDone = DAILY_STAMP_KEYS.every((k) => this.claims.has(`${uid}:${k}:${todayStr}`));
      if (!allDone) {
        throw new GrowthError('TASK_PREREQUISITE_UNMET', '集齐今日全部 4 枚日常印章后方可领取满章加赠');
      }
    }
    if (tKey === 'ach_first_stamp' && u.totalStamps < 1) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '需至少完成 1 次手账盖章后解锁');
    }
    if (tKey === 'ach_streak_3' && curStreak < 3) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '连续打卡满 3 天后解锁');
    }
    if (tKey === 'ach_pred_pioneer') {
      let hasEverPred = Boolean(hasPredictionBet);
      if (!hasEverPred) {
        for (const c of this.claims.values()) {
          if (c.userId === uid && c.taskKey === 'daily_prediction') {
            hasEverPred = true;
            break;
          }
        }
      }
      if (!hasEverPred) {
        throw new GrowthError('TASK_PREREQUISITE_UNMET', '需完成至少 1 次 12H 达标竞猜后解锁');
      }
    }
    if (tKey === 'ach_stamp_10' && u.totalStamps < 10) {
      throw new GrowthError('TASK_PREREQUISITE_UNMET', '累计集齐 10 枚手账印章后解锁');
    }

    this.claims.set(claimId, {
      userId: uid,
      taskKey: tKey,
      periodKey,
      expAwarded: task.exp,
      claimedAt: nowSec,
    });

    if (tKey === 'daily_checkin') {
      if (u.lastCheckinDay === todayStr) {
        u.checkinStreak = Math.max(1, u.checkinStreak);
      } else if (u.lastCheckinDay === prevUtcDay(todayStr)) {
        u.checkinStreak += 1;
      } else {
        u.checkinStreak = 1;
      }
      u.lastCheckinDay = todayStr;
    }

    u.exp += task.exp;
    u.level = levelFromExp(u.exp);
    if (task.kind === 'daily') {
      u.totalStamps += 1;
    }
    u.updatedAt = nowSec;

    return {
      claimedTask: tKey,
      periodKey,
      expAwarded: task.exp,
      progression: this.getUserSummary(uid, nowSec, { hasPredictionBet }),
    };
  }
}

// ---------------------------------------------------------------------------
// Dynamic OG Card SVG & Landing HTML
// ---------------------------------------------------------------------------
function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const CARD_INK = '#141720';
const CARD_RED = '#E60012';
const CARD_WHITE = '#FFFFFF';
const CARD_MUTED = '#485468';
const CARD_SURFACE = '#F4F5F8';

function socialCardLayout({
  type = 'round', roundId = null, hasData = true, state = 'UNVERIFIED',
  qualified = null, totalSlots = 12, targetUsd = '—', budgetA9 = null, ratio = '16x9',
} = {}) {
  const story = ratio === '9x16';
  const width = story ? 1080 : 1200;
  const height = story ? 1920 : 630;
  const chest = type === 'chest';
  const redpaper = type === 'redpaper';
  const brand = type === 'brand' || redpaper;
  const verified = Boolean(hasData && (chest || roundId));
  const total = Number.isInteger(totalSlots) && totalSlots > 0 ? totalSlots : 12;
  const count = verified && Number.isInteger(qualified) && qualified >= 0 && qualified <= total ? qualified : null;
  const failed = !chest && verified && ['FAILED_PERMANENT', 'FAILED', 'FAILED_SETTLED'].includes(state);
  const passed = !chest && verified && ['SUCCEEDED', 'PASSED', 'SETTLED_PASSED'].includes(state);
  const heading = redpaper ? 'A9 REDPAPER' : chest ? (verified ? targetUsd : 'A9 Chest') : (roundId ? `Stage ${roundId}` : 'A9 Quest');
  const category = brand ? 'TON' : chest ? 'CHEST ASSIST' : 'ROUND REPORT';
  const value = redpaper ? '8 / 12' : brand ? 'A9' : count === null ? '—' : `${count} / ${total}`;
  const caption = redpaper ? 'QUALIFYING HOURS TO PASS' : brand ? 'PRICE UNLOCK' : chest ? 'FRIENDS WHO HELPED' : 'QUALIFIED HOURS';
  const status = brand ? '24H Lock' : chest
    ? (verified ? 'Help a friend open this chest' : 'Chest unavailable')
    : (!verified ? 'DATA PENDING' : failed ? 'Missed · Claim required' : passed ? 'Passed & settled' : 'Round progress');
  const primary = brand ? '12H Price Push' : chest
    ? (budgetA9 && verified ? `${budgetA9} A9 Reward` : 'Quest Card rewards')
    : (failed ? 'Principal loss 5% or 10%' : (verified && /^\$\d/.test(targetUsd) ? `Target ${targetUsd}` : 'Target pending'));
  const secondary = redpaper ? 'RULES, RISKS AND FEES' : chest ? 'Open A9 to view details' : (verified && budgetA9 ? `Pool ${budgetA9} A9` : '8 / 12 hourly slots to pass');

  const commands = [];
  const rect = (x, y, w, h, radius, color) => commands.push({ x, y, w, h, radius, color });
  const text = (x, y, maxWidth, size, color, content) => commands.push({ x, y, maxWidth, size, color, content: String(content) });
  rect(0, 0, width, height, 0, CARD_SURFACE);
  rect(30, 37, width - 60, height - 70, 34, CARD_INK);
  rect(35, 30, width - 70, height - 70, 29, CARD_WHITE);
  const heroY = story ? 294 : 125;
  const heroH = story ? 590 : 350;
  const heroW = story ? 920 : 580;
  const headerY = story ? 177 : 56;
  rect(80, headerY, 82, 50, 17, CARD_RED);
  text(100, headerY + 12, 52, 26, CARD_WHITE, 'A9');
  text(182, headerY + 14, 790, 25, CARD_INK, category);
  rect(80, heroY, heroW, heroH, 31, CARD_RED);
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 5; col += 1) rect(80 + heroW - 112 + col * 16, heroY + 22 + row * 16, 3, 3, 1, '#FF8290');
  }
  text(112, heroY + (story ? 83 : 40), heroW - 64, story ? 61 : 48, CARD_WHITE, heading);
  text(112, heroY + (story ? 220 : 118), heroW - 64, story ? 163 : 108, CARD_WHITE, value);
  text(116, heroY + (story ? 438 : 263), heroW - 72, story ? 33 : 28, CARD_WHITE, caption);

  const infoX = story ? 80 : 704;
  const infoY = story ? 1000 : 148;
  const infoW = story ? 920 : 414;
  text(infoX, infoY, infoW, story ? 43 : 31, CARD_INK, status);
  text(infoX, infoY + (story ? 89 : 67), infoW, story ? 48 : 35, CARD_INK, primary);
  text(infoX, infoY + (story ? 183 : 136), infoW, story ? 35 : 25, CARD_MUTED, secondary);
  const cells = chest ? Math.min(total, 12) : 12;
  const filled = count === null ? 0 : Math.round(cells * count / total);
  const cellW = (infoW - (cells - 1) * 7) / cells;
  if (count !== null) {
    for (let i = 0; i < cells; i += 1) {
      rect(infoX + i * (cellW + 7), infoY + (story ? 298 : 234), cellW, story ? 32 : 22, 6, i < filled ? CARD_RED : '#E4E7EF');
    }
  }
  const footerY = story ? 1526 : 504;
  rect(80, footerY, width - 160, story ? 160 : 71, 24, CARD_SURFACE);
  text(106, footerY + (story ? 62 : 25), width - 220, story ? 33 : 23, CARD_INK, redpaper ? 'READ THE REDPAPER' : brand ? 'OPEN A9' : chest ? 'OPEN A9 TO HELP' : 'OPEN A9 TO VIEW THE REPORT');
  return { width, height, commands };
}

/** SVG links are kept for older clients. PNG and SVG use the same card layout. */
export function renderOgCardSvg(options) {
  const { width, height, commands } = socialCardLayout(options);
  const shapes = commands.map(({ x, y, w, h, radius, color, content, maxWidth, size }) => {
    if (content === undefined) return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" fill="${color}"/>`;
    const fontSize = Math.min(size, maxWidth / (Math.max(1, content.length) * 0.62));
    return `<text x="${x}" y="${y + fontSize}" fill="${color}" font-family="system-ui,sans-serif" font-size="${fontSize}" font-weight="800">${escapeXml(content)}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n${shapes.join('\n')}\n</svg>`;
}

/** Generate OG / Twitter Card HTML landing page with PNG og:image & Telegram Mini App deep-link. */
export function renderOgLandingHtml({ type, id, title, description, imageUrl, tgDeepLink, width = 1200, height = 630 }) {
  const safeTitle = escapeXml(title);
  const safeDesc = escapeXml(description);
  const safeImg = escapeXml(imageUrl);
  const safeLink = escapeXml(tgDeepLink);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:image" content="${safeImg}" />
  <meta property="og:image:alt" content="${safeTitle}" />
  <meta property="og:image:width" content="${width}" />
  <meta property="og:image:height" content="${height}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${safeImg}" />
  <meta http-equiv="refresh" content="1;url=${safeLink}" />
  <style>
    body{margin:0;display:grid;min-height:100svh;place-items:center;background:#03090c;color:#fbfbfc;font:16px/1.55 system-ui,sans-serif}
    main{width:min(90%,440px);box-sizing:border-box;padding:clamp(20px,6vw,32px);border-radius:26px;border:1px solid #2a3036;
      background:radial-gradient(ellipse at 100% 0,#31f92e17,transparent 65%),#111417;overflow-wrap:anywhere}
    h1{margin:0;font-size:clamp(24px,6vw,32px);line-height:1.25;letter-spacing:-.035em;text-wrap:balance}
    p{margin:12px 0 24px;color:#afb7bd;text-wrap:pretty}
    a{display:flex;align-items:center;justify-content:center;gap:12px;border-radius:28px;padding:13px 16px;background:#31f92e;
      color:#04090c;text-decoration:none;font-weight:650}
    a:after{content:"";width:8px;height:8px;transform:rotate(45deg);border:solid;border-width:2px 2px 0 0}
    a:focus-visible{outline:2px solid white;outline-offset:4px}
    @media(prefers-reduced-motion:no-preference){
      main{animation:arrive .24s ease-out}a{transition:transform .18s}
      @keyframes arrive{from{opacity:.72;transform:translateY(6px)}}a:active{transform:scale(.98)}
    }
  </style>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p>${safeDesc}</p>
    <a href="${safeLink}">Open A9 Web</a>
  </main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Zero-Dependency Pure-JS PNG Raster Card Renderer (Node 18+ & Cloudflare Worker)
// Supports 1200x630 (X / TG OG Card) and 1080x1920 (ratio='9x16' TG Story)
// ---------------------------------------------------------------------------
const FONT_5X7 = {
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  ',': [0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c, 0x08],
  '·': [0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00],
  '&': [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
  '#': [0x0a, 0x0a, 0x1f, 0x0a, 0x1f, 0x0a, 0x0a],
  '/': [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  '$': [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
  '%': [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ':': [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
};

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function zlibCompress(raw) {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  writer.write(raw);
  writer.close();
  const chunks = [];
  const reader = cs.readable.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.length;
  }
  return merged;
}

/**
 * Render an OG / Story PNG raster card (returns Uint8Array).
 * Default: 1200x630 (X / TG OG Card). Pass ratio: '9x16' for 1080x1920 (TG Story).
 */
export async function renderOgCardPng(options) {
  const { width, height, commands } = socialCardLayout(options);
  const stride = 1 + width * 3;
  const raw = new Uint8Array(height * stride);
  const rgb = (color) => color.slice(1).match(/../g).map(value => parseInt(value, 16));

  const fillRect = (x0, y0, w, h, color) => {
    const xStart = Math.round(x0);
    const yStart = Math.round(y0);
    const xEnd = Math.min(width, Math.round(x0 + w));
    const yEnd = Math.min(height, Math.round(y0 + h));
    for (let y = yStart; y < yEnd; y += 1) {
      let p = y * stride + 1 + xStart * 3;
      for (let x = xStart; x < xEnd; x += 1) {
        raw[p++] = color[0];
        raw[p++] = color[1];
        raw[p++] = color[2];
      }
    }
  };

  const fillRoundedRect = ({ x, y, w, h, radius }, color) => {
    const r = Math.min(radius, Math.floor(w / 2), Math.floor(h / 2));
    fillRect(x, y + r, w, h - 2 * r, color);
    for (let row = 0; row < r; row += 1) {
      const inset = r - Math.sqrt(r * r - (r - row - 0.5) ** 2);
      fillRect(x + inset, y + row, w - 2 * inset, 1, color);
      fillRect(x + inset, y + h - row - 1, w - 2 * inset, 1, color);
    }
  };

  for (const command of commands) {
    const color = rgb(command.color);
    if (command.content === undefined) {
      fillRoundedRect(command, color);
      continue;
    }
    const text = command.content.toUpperCase().replaceAll('—', '-');
    const scale = Math.max(1, Math.min(command.size / 7, command.maxWidth / (6 * text.length)));
    for (let i = 0; i < text.length; i += 1) {
      const glyph = FONT_5X7[text[i]] || FONT_5X7[' '];
      for (let row = 0; row < 7; row += 1) {
        for (let col = 0; col < 5; col += 1) {
          if (glyph[row] & (1 << (4 - col))) {
            fillRect(command.x + (i * 6 + col) * scale, command.y + row * scale, scale, scale, color);
          }
        }
      }
    }
  }

  // 3. Encode PNG
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const compressed = await zlibCompress(raw);
  const ihdr = pngChunk('IHDR', ihdrData);
  const idat = pngChunk('IDAT', compressed);
  const iend = pngChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(sig.length + ihdr.length + idat.length + iend.length);
  let pos = 0;
  for (const part of [sig, ihdr, idat, iend]) {
    png.set(part, pos);
    pos += part.length;
  }
  return png;
}
