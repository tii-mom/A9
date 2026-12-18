// A9 Protocol v17 — On-chain state mapper (RoundController v17 Price-Unlock -> a9-mini-app API view).

import { isIsolatedFast } from './isolated-fast.mjs';
import { TICKET_STORAGE_INIT_BITS } from './v175/address.mjs';
import { V175_CODE, V175_PROTOCOL_VERSION, V175_ROUND_CONTROLLER_VERSION } from './v175/constants.mjs';
import {
  ticketPrincipal, earlyExitAmounts, missedRoundAmounts, settledTicketAmounts,
} from './v17-ticket-rules.mjs';
import {
  V174_RC_CODE_HASH,
  V174_TICKET_CODE_HASH,
  V174_SCHEDULED_ROUNDS,
  V174_TICKET_STORAGE_BITS,
  V174_SERVICE_VERSION,
} from './v174-chain-reader.mjs';

// Compatibility keys for old clients: the app no longer quotes discounted claims.
// Historical receipt amounts are decoded independently, not from this preview.
const RETIRED_CASHOUT_PREVIEW = Object.freeze({
  canInstantCashout: false,
  instantCashoutTotalRaw: '0',
  instantCashoutBonusRaw: '0',
  instantCashoutBurnRaw: '0',
});


const isDigitRaw = (value) => typeof value === 'string' && /^\d+$/.test(value);

/** 将非负整数 raw 值规范化为十进制字符串，未知或非法值返回 null（保留 '0'）。 */
function digitRawOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'string') return isDigitRaw(value) ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  return null;
}

/**
 * 严格解析轮次即时释放比例（0..10000 基点），明确区分零值、缺失与非法值。
 */
export function parseImmediateBps(rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return { state: 'missing', value: null };
  }
  let num = NaN;
  if (typeof rawValue === 'number') {
    num = rawValue;
  } else if (typeof rawValue === 'bigint') {
    if (rawValue < 0n || rawValue > 10_000n) return { state: 'invalid', value: null };
    num = Number(rawValue);
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!/^\d+$/.test(trimmed)) return { state: 'invalid', value: null };
    num = Number(trimmed);
  } else {
    return { state: 'invalid', value: null };
  }
  if (!Number.isSafeInteger(num) || num < 0 || num > 10_000) {
    return { state: 'invalid', value: null };
  }
  return { state: 'known', value: num };
}

/**
 * 解析对外轮次视图的 immediateBps：
 * - 显式合法值（含未通关/空轮/中止的 0）始终原样保留；
 * - 非法值始终返回 null，不回退默认值；
 * - 缺失值在 v17.4 C 下返回 null（未知），在 v16/v17.3 兼容路径对未通关/中止返回 0、其余沿用历史默认 2000。
 */
export function resolveRoundImmediateBps(round, timing = {}) {
  const parsed = parseImmediateBps(round?.immediateBps);
  if (parsed.state === 'known') return { value: parsed.value, source: 'onchain' };
  if (parsed.state === 'invalid') return { value: null, source: 'unknown' };
  if (usesPoolSchedule(timing?.protocolVersion)) {
    return { value: null, source: 'unknown' };
  }
  const statusCode = Number(round?.status);
  if (statusCode === 3 || statusCode === 4) {
    return { value: 0, source: 'status_zero' };
  }
  return { value: 2000, source: 'legacy_default' };
}

// Only an independent server-side receipt reconciler may supply this aggregate.
// completeThroughSnapshot attests to coverage, not that every settled payment arrived.
// This is a consistency check, not a chain verifier; ticket/event fields never stand in for it.
function verifiedRewardReceipt(proof, ticketAddress, settledTotal, settledLocked) {
  if (!ticketAddress || proof?.ticketAddress !== ticketAddress ||
      proof?.completeThroughSnapshot !== true || proof?.finalized !== true || proof?.source !== 'recipient-jetton-wallet' ||
      !isDigitRaw(proof.totalRaw) ||
      !Array.isArray(proof.recipientTxHashes) || proof.recipientTxHashes.length === 0 ||
      !proof.recipientTxHashes.every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash)) ||
      new Set(proof.recipientTxHashes.map((hash) => hash.toLowerCase())).size !== proof.recipientTxHashes.length) return null;
  const total = BigInt(proof.totalRaw);
  if (total === 0n || total > settledTotal) return null;
  if (proof.lockedRaw != null && !isDigitRaw(proof.lockedRaw)) return null;
  const locked = proof.lockedRaw == null ? null : BigInt(proof.lockedRaw);
  if (locked !== null && (locked > total || locked > settledLocked || total - locked > settledTotal - settledLocked)) return null;
  return { totalRaw: total.toString(), lockedRaw: locked?.toString() ?? null };
}

export const V15_STATUS = Object.freeze({
  0: 'UNOPENED',
  1: 'ACTIVE',
  2: 'SUCCEEDED',
  3: 'FAILED',
  4: 'ABORTED',
});

/**
 * Derive UI-compatible round state from v17's 4-state contract + current timestamp.
 * 24H Lock (First 6H 5% Stop-Loss / Late 10% Stop-Loss) -> 12H Push (locked, no entry/exit) -> SettleRound.
 */
export function deriveRoundStage(round, nowSec, observationSeconds = 43200) {
  const statusCode = Number(round.status);
  if (statusCode === 0) return { state: 'UNOPENED', nextState: 'STAKING_OPEN', secondsRemaining: null };
  if (statusCode === 2) return { state: 'SUCCEEDED', nextState: null, secondsRemaining: 0 };
  if (statusCode === 3) return { state: 'FAILED_PERMANENT', nextState: null, secondsRemaining: 0 };
  if (statusCode === 4) return { state: 'TECHNICAL_ABORTED', nextState: null, secondsRemaining: 0 };

  const closeAt = Number(round.stakeCloseAt);
  const obsEnd = closeAt + Number(observationSeconds);
  if (nowSec < closeAt) {
    return { state: 'STAKING_OPEN', nextState: 'OBSERVING', secondsRemaining: closeAt - nowSec };
  }
  if (nowSec < obsEnd) {
    return { state: 'OBSERVING', nextState: 'SETTLED', secondsRemaining: obsEnd - nowSec };
  }
  return { state: 'OBSERVING', nextState: 'AWAITING_SETTLE', secondsRemaining: 0 };
}

export function mapV15RoundDetail(roundId, round, candles = [], nowSec = Math.floor(Date.now() / 1000), timing = {}) {
  const obsSec = Number(timing.observationSeconds ?? 43200);
  const earlyWindowSec = Number(round.earlyWindowSeconds ?? timing.earlyWindowSeconds ?? 21600);
  const vestingSec = Number(round.vestingSeconds ?? timing.vestingSeconds ?? 1209600);
  const derived = deriveRoundStage(round, nowSec, obsSec);
  const qualifiedFromCandles = candles.filter((c) => Boolean(c.qualified)).length;
  const qualified = Number(round.status) >= 2 ? Number(round.qualifiedCandles || 0) : qualifiedFromCandles;

  const stakeOpenAt = Number(round.stakeOpenAt || 0);
  const earlyCloseAt = stakeOpenAt > 0 ? stakeOpenAt + earlyWindowSec : 0;
  const inFirst6h = derived.state === 'STAKING_OPEN' && earlyCloseAt > 0 && nowSec < earlyCloseAt;
  const earlySecondsRemaining = inFirst6h ? Math.max(0, earlyCloseAt - nowSec) : 0;

  const twapRaw = BigInt(round.twap24hUsdE8 || 0);
  const totalStakeRaw = String(round.totalStakeRaw ?? '0');
  const earlyStakeRaw = String(round.earlyStakeRaw ?? '0');
  const toMsOrNull = (ts) => {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e12 ? n * 1000 : n;
  };
  const rawPriceSampledAt = toMsOrNull(round.priceSampledAt ?? round.twapUpdatedAt ?? round.oracleUpdatedAt);
  const candleEnds = (candles || []).map((c) => toMsOrNull(c?.periodEnd)).filter((v) => v !== null);
  const lastConfirmedCandleAt = candleEnds.length ? Math.max(...candleEnds) : null;
  const priceSampledAt = rawPriceSampledAt ?? lastConfirmedCandleAt;

  const immediateBpsResolved = resolveRoundImmediateBps(round, timing);
  const isV174Round = usesPoolSchedule(timing?.protocolVersion);

  return {
    roundId: Number(roundId),
    state: derived.state,
    nextState: derived.nextState,
    secondsRemaining: derived.secondsRemaining,
    targetLocked: Number(round.status) !== 0,
    targetPriceUsdE8: String(round.targetPriceUsdE8 ?? '0'),
    priceUsdE8: twapRaw > 0n ? twapRaw.toString() : null,
    priceValid: twapRaw > 0n,
    priceSampledAt,
    lastConfirmedCandleAt,
    stakeOpenAt,
    stakeCloseAt: Number(round.stakeCloseAt || 0),
    earlyCloseAt,
    earlyWindowSeconds: earlyWindowSec,
    inFirst6h,
    earlySecondsRemaining,
    settledAt: Number(round.settledAt || 0),
    totalAcceptedStakeRaw: totalStakeRaw,
    earlyStakeRaw,
    totalWeightRaw: String(round.totalWeightRaw ?? totalStakeRaw),
    rewardBudgetRaw: round.rewardBudgetRaw == null ? null : String(round.rewardBudgetRaw),
    candlesSeen: candles.length,
    qualifiedCandles: qualified,
    candles,
    candleHash: round.candleHash || '0x0',
    observationStart: Number(round.stakeCloseAt || 0) || null,
    settlementTxHash: round.settlementTxHash || null,
    oracleSource: round.oracleSource || null,
    unlock: {
      model: timing.isolatedFast ? 'LINEAR_600S' : 'LINEAR_14D',
      immediateBps: immediateBpsResolved.value,
      ...(isV174Round ? { immediateBpsSource: immediateBpsResolved.source } : {}),
      // Rounded display hint only. Vesting uses elapsed seconds and integer units.
      dailyUnlockBps: timing.isolatedFast ? null : 571,
      vestingSeconds: vestingSec,
      lockedTotalRaw: String(round.lockedTotalRaw ?? '0'),
      instantDiscountBps: 3000, // historical contract parameter, not availability
      instantCashoutEnabled: false,
      lockedSlices: 0,
      unlockedSlices: 0,
      burnedSlices: 0,
    },
    ...(isV174Round
      ? {
          teamAllocation: {
            roundBaseRaw: digitRawOrNull(round.teamBaseRaw),
            roundAccruedReleaseRaw: digitRawOrNull(round.teamReleasedRaw),
            roundBurnRaw: digitRawOrNull(round.teamBurnRaw),
            actualReceivedRaw: null,
            receiptStatus: 'UNVERIFIED_WALLET_RECEIPT',
          },
        }
      : {}),
    stopLoss: {
      earlyBurnBps: 500,
      lateBurnBps: 1000,
      earlyExitBurnBps: 1500,
    },
    entryCount: round.stakeCount == null ? null : Number(round.stakeCount),
    updatedAt: nowSec * 1000,
  };
}

export function isV174Protocol(rawValue) {
  const raw = String(rawValue ?? '').trim().toLowerCase();
  return raw === 'v17.4' || raw === 'v17.4-c';
}

/** v17.5 is the standalone A9 candidate; its ABI/read-model differ from v17.4 C. */
export function isV175Protocol(rawValue) {
  return String(rawValue ?? '').trim().toLowerCase() === V175_PROTOCOL_VERSION;
}

export function usesPoolSchedule(version) {
  return isV174Protocol(version) || isV175Protocol(version);
}

export function formatServiceProtocolVersion(rawValue, defaultVersion = 'v17') {
  const raw = String(rawValue ?? '').trim().toLowerCase() || defaultVersion;
  if (isV175Protocol(raw)) return V175_ROUND_CONTROLLER_VERSION;
  return isV174Protocol(raw) ? V174_SERVICE_VERSION : '17.3.0';
}

export function resolveProtocolVersion(rawValue, defaultVersion = 'v17') {
  const raw = String(rawValue ?? '').trim().toLowerCase();
  if (!raw) return defaultVersion;
  if (raw === 'v17' || raw === 'v16' || raw === 'v17.4' || raw === 'v17.4-c' || isV175Protocol(raw)) return raw;
  throw new Error(`Unsupported A9_PROTOCOL_VERSION: "${rawValue}" (expected "v17", "v17.4", "v17.4-c", "v17.5" or "v16")`);
}

// Preserve the public preview shape and receipt status separately from contract arithmetic.
export function computeTicketClaimPreview(
  ticket,
  round,
  _protocolState = null,
  nowSec = Math.floor(Date.now() / 1000),
  { observationSeconds = 43200, vestingSeconds = 14 * 86400, verifiedWalletRewardReceipt = null } = {},
) {
  const defaultVestSec = Number(round?.vestingSeconds ?? vestingSeconds ?? 14 * 86400);
  const empty = (roundState = 'UNKNOWN', noSettledReward = false) => ({
    roundState,
    canClaim: false,
    canEarlyExit: false,
    earlyExitRefundRaw: '0',
    earlyExitBurnRaw: '0',
    claimablePrincipalRaw: '0',
    burnedPrincipalRaw: '0',
    claimableRewardRaw: '0',
    claimableTotalRaw: '0',
    totalRewardRaw: '0',
    immediateRewardRaw: '0',
    immediateClaimedRaw: '0',
    lockedClaimedRaw: '0',
    settledLockedQuotaRaw: '0',
    settledQuotaTotalRaw: '0',
    actualLockedReceivedRaw: noSettledReward ? '0' : null,
    actualRewardReceivedRaw: noSettledReward ? '0' : null,
    totalRewardClaimedRaw: noSettledReward ? '0' : null,
    rewardReceiptStatus: noSettledReward ? 'NO_REWARD_SETTLED' : 'AWAITING_WALLET_RECEIPT',
    historicalCashoutUnknown: false,
    lockedRemainingRaw: '0',
    ...RETIRED_CASHOUT_PREVIEW,
    burnedLockedRaw: '0',
    vestingSeconds: defaultVestSec,
    unlockedPctBps: 0,
    vestingStartAt: null,
    vestingPrincipalRaw: null,
  });

  if (!ticket || !round) return empty('UNKNOWN');
  const derived = deriveRoundStage(round, nowSec, observationSeconds);
  const status = Number(round.status);

  const principal = ticketPrincipal(ticket);
  if (status === 1) {
    const { canEarlyExit, refund, burn } = earlyExitAmounts(principal.total, ticket, round.stakeCloseAt, nowSec);
    return {
      ...empty(derived.state, !ticket.pending),
      canEarlyExit,
      earlyExitRefundRaw: refund.toString(),
      earlyExitBurnRaw: burn.toString(),
    };
  }

  if (status === 3) {
    if (ticket.principalDone || ticket.exited || principal.total <= 0n) {
      return empty(derived.state, !ticket.pending);
    }
    const { refund, burn } = missedRoundAmounts(principal);
    return {
      ...empty(derived.state, !ticket.pending),
      canClaim: !ticket.pending && refund > 0n,
      claimablePrincipalRaw: refund.toString(),
      burnedPrincipalRaw: burn.toString(),
      claimableTotalRaw: refund.toString(),
    };
  }

  if (status !== 2 && status !== 4) return empty(derived.state);

  const {
    payPrincipal, payReward, totalReward, immReward, immClaimedRaw,
    lockedClaimed, lockedRemaining, unlockedPctBps, vestingPrincipalRaw, vestingStartAt,
  } = settledTicketAmounts(ticket, round, principal.total, nowSec, defaultVestSec);
  const claimableTotal = payPrincipal + payReward;
  const settledQuotaTotal = immClaimedRaw + lockedClaimed;

  let burnedLockedRaw = '0';
  if (ticket.forfeited) {
    // Preserve independently known historical burn amounts, without using them to infer delivery.
    const observedBurn = [ticket.cashoutBurnedRaw, ticket.actualBurnedLockedRaw,
      isDigitRaw(ticket.burnedLockedRaw) && BigInt(ticket.burnedLockedRaw) > 0n ? ticket.burnedLockedRaw : null]
      .find((raw) => isDigitRaw(raw) && BigInt(raw) <= lockedClaimed);
    burnedLockedRaw = observedBurn == null ? null : BigInt(observedBurn).toString();
  }
  // Settled quota is contract bookkeeping, not evidence of credit in a wallet.
  const observedBurn = BigInt(burnedLockedRaw ?? '0');
  const proof = !ticket.pending && verifiedRewardReceipt(verifiedWalletRewardReceipt, ticket.ticketAddress,
    settledQuotaTotal - observedBurn, lockedClaimed - observedBurn);
  const noSettledReward = settledQuotaTotal === 0n && !ticket.pending && !ticket.forfeited && !ticket.immediateClaimed
    && isDigitRaw(ticket.lockedClaimedRaw ?? ticket.rewardClaimedRaw)
    && BigInt(ticket.lockedClaimedRaw ?? ticket.rewardClaimedRaw) === 0n;
  const rewardReceiptStatus = proof ? 'WALLET_RECEIPT_VERIFIED'
    : (noSettledReward ? 'NO_REWARD_SETTLED' : 'AWAITING_WALLET_RECEIPT');
  const actualRewardReceivedRaw = proof?.totalRaw ?? (noSettledReward ? '0' : null);
  const actualLockedReceivedRaw = proof?.lockedRaw ?? (noSettledReward ? '0' : null);
  const historicalCashoutUnknown = Boolean(ticket.forfeited)
    && (burnedLockedRaw === null || actualRewardReceivedRaw === null);

  return {
    roundState: derived.state,
    canClaim: !ticket.pending && claimableTotal > 0n,
    canEarlyExit: false,
    earlyExitRefundRaw: '0',
    earlyExitBurnRaw: '0',
    claimablePrincipalRaw: payPrincipal.toString(),
    burnedPrincipalRaw: '0',
    claimableRewardRaw: payReward.toString(),
    claimableTotalRaw: claimableTotal.toString(),
    totalRewardRaw: totalReward.toString(),
    immediateRewardRaw: immReward.toString(),
    immediateClaimedRaw: immClaimedRaw.toString(),
    lockedClaimedRaw: lockedClaimed.toString(),
    settledLockedQuotaRaw: lockedClaimed.toString(),
    settledQuotaTotalRaw: settledQuotaTotal.toString(),
    actualLockedReceivedRaw,
    actualRewardReceivedRaw,
    totalRewardClaimedRaw: actualRewardReceivedRaw,
    rewardReceiptStatus,
    historicalCashoutUnknown,
    lockedRemainingRaw: lockedRemaining.toString(),
    ...RETIRED_CASHOUT_PREVIEW,
    burnedLockedRaw,
    vestingSeconds: defaultVestSec,
    unlockedPctBps,
    vestingStartAt,
    vestingPrincipalRaw,
  };
}

export function buildV15ConfigPayload(env = {}, protocolState = null) {
  const fast = isIsolatedFast(env);
  const A9 = 1_000_000_000n;
  const proto = resolveProtocolVersion(env.A9_PROTOCOL_VERSION, 'v17');
  const isV174 = usesPoolSchedule(proto);
  const e1 = isV175Protocol(proto);
  const maxRoundId = 4294967295;
  const ps = protocolState && typeof protocolState === 'object' ? protocolState : null;
  const dataAvailable = Boolean(
    ps &&
      ps.dataAvailable !== false &&
      (ps.poolRemainingRaw !== undefined && ps.poolRemainingRaw !== null),
  );
  const cTeamAllocation = isV174
    ? {
        model: 'PROPORTIONAL_WITH_CARRYOVER',
        // 当轮基础额：仅按剩余名额切分的本轮预留基础份额，不等于固定到账或实收。
        roundBaseRaw: dataAvailable ? digitRawOrNull(ps?.rewardPoolBudget?.teamBaseRaw) : null,
        // 既有团队结转：历史未释放并结转至当前/后续轮次的团队余额。
        carryRaw: dataAvailable ? digitRawOrNull(ps?.teamCarryRaw) : null,
        // 合约已计提待释放额：通关按用户可分配额占比计提后的合约记账余额，不等于团队钱包实收。
        pendingAccruedReleaseRaw: dataAvailable ? digitRawOrNull(ps?.pendingTeamReleaseRaw) : null,
        // 实际到账需由团队接收钱包链上收款回执独立核验，主控配置接口始终保持 null。
        actualReceivedRaw: null,
        receiptStatus: 'UNVERIFIED_WALLET_RECEIPT',
        legacyTeamRoundRaw: null,
        legacyTeamRoundRawMeaning: 'DEPRECATED_IN_V174_C_DO_NOT_SUBSTITUTE_BASE_OR_RECEIPT',
      }
    : null;
  const v174Meta = isV174
    ? {
        serviceVersion: e1 ? V175_ROUND_CONTROLLER_VERSION : V174_SERVICE_VERSION,
        scheduledRounds: V174_SCHEDULED_ROUNDS,
        ticketStorageBits: e1 ? TICKET_STORAGE_INIT_BITS : V174_TICKET_STORAGE_BITS,
        ticketFieldCount: 10,
        contractCodeHashes: e1 ? V175_CODE : {
          roundController: V174_RC_CODE_HASH,
          stakeTicket: V174_TICKET_CODE_HASH,
        },
        teamAllocation: cTeamAllocation,
        legacyCompatibilityFields: {
          teamRoundRaw: 'deprecated_null_in_v174_c',
          instantDiscountBps: 'historical_parameter_only_instant_cashout_disabled',
          dailyUnlockBps: 'rounded_display_hint_only_not_for_integer_sums',
        },
      }
    : {};
  const v174PoolExtras = isV174
    ? {
        poolSchedule: dataAvailable && ps?.poolSchedule ? ps.poolSchedule : null,
        rewardPoolBudget: dataAvailable && ps?.rewardPoolBudget ? ps.rewardPoolBudget : null,
        teamAllocation: cTeamAllocation,
      }
    : {};
  return {
    protocolVersion: proto,
    stakeProtocolVersion: proto,
    ...v174Meta,
    maxRoundId,
    network: env.A9_NETWORK || 'testnet',
    botHandle: String(env.A9_TG_BOT_HANDLE || 'A9_TonBot').replace(/^@/, '').trim() || 'A9_TonBot',
    openEnded: true,
    roundCount: null,
    stakeDurationSeconds: Number(env.A9_STAKE_SECONDS || 86400),
    earlyWindowSeconds: Number(env.A9_EARLY_WINDOW_SECONDS || 21600),
    observationSeconds: Number(env.A9_OBS_SECONDS || 43200),
    abortTimeoutSeconds: Number(env.A9_ABORT_TIMEOUT_SECONDS || 604800),
    candleCount: 12,
    minQualifiedCandles: 8,
    maxRewardCapMultiplier: 5,
    corridorMinBps: 13000,
    corridorMaxBps: 20000,
    unlockModel: fast ? 'LINEAR_600S' : 'LINEAR_14D',
    immediateBps: 2000,
    // Legacy display hint, never sum this over the vesting period.
    dailyUnlockBps: fast ? null : 571,
    vestingSeconds: Number(env.A9_VESTING_SECONDS || 1209600),
    failEarlyBurnBps: 500,
    failLateBurnBps: 1000,
    earlyExitBurnBps: 1500,
    instantDiscountBps: 3000, // historical contract parameter, not availability
    instantCashoutEnabled: false,
    referralRebateBps: null,
    roundRewardRaw: proto === 'v16' ? String(700_000_000n * A9) : null,
    // C 版按比例计提并结转，清除旧版 120,000,000 A9 顶层固定值（禁止用基础额替代实收）；
    // v16 / v17.3 保留既有兼容行为。
    teamRoundRaw: isV174
      ? null
      : (fast
          ? (dataAvailable && String(ps.teamPoolRemainingRaw) === '0' && String(ps.teamCarryRaw) === '0' ? '0' : null)
          : String(120_000_000n * A9)),
    minStakeRaw: String(100n * A9),
    token: { symbol: 'A9', decimals: 9 },
    syncedAt: ps?.syncedAt ? Number(ps.syncedAt) : null,
    contracts: {
      jettonMaster: env.A9_JETTON_MASTER_ADDRESS || null,
      roundController: env.A9_ROUND_CONTROLLER_ADDRESS || null,
      stakingEnabled: Boolean(env.A9_ROUND_CONTROLLER_ADDRESS),
      adminRenounced: typeof ps?.adminRenounced === 'boolean' ? ps.adminRenounced : null,
    },
    promoHotWallet: { enabled: false, address: null, userFeeNano: null, userFeeTon: null },
    poolState: dataAvailable
      ? {
          dataAvailable: true,
          currentRoundId: Number(ps.currentRoundId || 0),
          successCount: Number(ps.successCount || 0),
          poolRemainingRaw: String(ps.poolRemainingRaw),
          carryRaw: ps.carryRaw !== undefined && ps.carryRaw !== null ? String(ps.carryRaw) : null,
          teamPoolRemainingRaw: ps.teamPoolRemainingRaw !== undefined && ps.teamPoolRemainingRaw !== null ? String(ps.teamPoolRemainingRaw) : null,
          teamCarryRaw: ps.teamCarryRaw !== undefined && ps.teamCarryRaw !== null ? String(ps.teamCarryRaw) : null,
          lastSuccessAt: Number(ps.lastSuccessAt || 0),
          endAt: Number(ps.endAt || 0),
          pendingTeamReleaseRaw: isV174
            ? digitRawOrNull(ps.pendingTeamReleaseRaw)
            : (ps.pendingTeamReleaseRaw !== undefined && ps.pendingTeamReleaseRaw !== null ? String(ps.pendingTeamReleaseRaw) : '0'),
          pendingBurnRaw: isV174
            ? digitRawOrNull(ps.pendingBurnRaw)
            : (ps.pendingBurnRaw !== undefined && ps.pendingBurnRaw !== null ? String(ps.pendingBurnRaw) : '0'),
          activeLockedRoundsRaw: ps.activeLockedRoundsRaw !== undefined && ps.activeLockedRoundsRaw !== null
            ? String(ps.activeLockedRoundsRaw)
            : (ps.activeLockedRounds !== undefined && ps.activeLockedRounds !== null ? String(ps.activeLockedRounds) : '0'),
          ...v174PoolExtras,
        }
      : {
          dataAvailable: false,
          currentRoundId: null,
          successCount: null,
          poolRemainingRaw: null,
          carryRaw: null,
          teamPoolRemainingRaw: null,
          teamCarryRaw: null,
          lastSuccessAt: null,
          endAt: null,
          pendingTeamReleaseRaw: null,
          pendingBurnRaw: null,
          activeLockedRoundsRaw: null,
          ...v174PoolExtras,
        },
  };
}
