import {periodCheckout} from './period-checkout.mjs';
import {cardOffers} from './card-period.mjs';
import {poolSummary} from './finite-pool.mjs';
import {POOL_SKUS} from './paid-chest-rewards.mjs';
import {approveT9,t9Entry,myStarter} from './t9-consent.mjs';
import {handleT9Reward} from './routes/t9-reward.mjs';
import { REALM_S53_SKUS, BLIND_CHEST_TIERS, hasRewardIds, SINGULARITY_SKU } from './paid-chest-rewards.mjs';
import { healthSummary } from './health-summary.mjs';
import { protectOrdinary, ordinaryRunnerReady } from './ordinary-checkout-guard.mjs';
import { mainnetMenu, isMainnetPrivate, shortcut } from './mainnet-bot-menu.mjs';
import { testnetBotMenu } from './testnet-bot-menu.mjs';
import { WalletSessions, bearerValue, cookieValue, authCookie, allowedBrowserOrigin, isValidAttemptToken, ATTEMPT_COOKIE, SESSION_COOKIE, REFERRAL_COOKIE, LOGIN_TTL, SESSION_TTL, BEARER_TTL } from './wallet-sessions.mjs';
import { evaluateRunnerHeartbeat, resolveRunnerHeartbeatMaxAgeSec } from './readiness.mjs';
import { reviewWalletTransaction } from './wallet-signing-review.mjs';
// A9 Protocol v15 — Unified API router (compatible with Cloudflare Worker & Node HTTP).
// Uses `await` on all storage/engine calls to support both sync in-memory engines and async D1 stores.
import { buildV15ConfigPayload, mapV15RoundDetail, computeTicketClaimPreview, formatServiceProtocolVersion, usesPoolSchedule } from './v15-indexer.mjs';
import { decodeTicket } from './v174-ticket.mjs';
import { evaluateV174TicketView } from './v174-chain-reader.mjs';
import { knownStakeRaw, knownRoundScore } from './round-stake-count.mjs';
import { PromoError } from './promo-hotwallet.mjs';
import { checkoutPolicy, checkoutStateFresh, hasUnresolvedReceipts, newCheckout } from './v175/checkout.mjs';
import { resolveInventoryHardStop, resolvePresaleMinA9Raw } from './live-funds.mjs';
import { PresaleError, validateInventorySnapshot } from './presale-hotwallet.mjs';
import { BudgetError } from './promo-budget.mjs';
import {
  ChestError,
  CHEST_MALL_CATALOG, ALL_CHEST_CATALOG, BLIND_CHEST_ARCHIVE, getChestCatalog,
  FREE_CHEST_CHAIN,
  CAPTAIN_FOUNDING_BONUS_RAW,
  CAPTAIN_MIN_TG_MEMBERS,
  CAPTAIN_MIN_TEAM_MEMBERS,
  CHEST_DELIVERY_GAS_GRAM,
  CHEST_DELIVERY_GAS_NANO,
  CHEST_REFUND_GAS_GRAM,
  CHEST_REFUND_GAS_NANO,
} from './chest-engine.mjs';
import { GrowthError, renderOgCardPng, renderOgCardSvg, renderOgLandingHtml } from './growth-engine.mjs';
import { SocialError, parseStartAppParam } from './social-store.mjs';
import { AuthError, MemoryIdentityStore, allowedProofDomains, createRequestAuth, expectedChainId, extractInitData, verifyTonProof, verifyTelegramInitData } from './auth.mjs';
import { maskWalletAddress, V17RewardError } from './v17-rewards.mjs';
import {
  QuestCardError,
  FREE_CHEST_CARD_REWARDS,
  QUEST_CARD_TIERS,
  CHEST_QUEST_CARD_DROPS,
  CHEST_REFERRAL_CARD_REWARDS,
  FUSION_INPUT_COUNT,
  FUSION_RECIPES,
  MAX_SLOTS_PER_ROUND,
  MAX_NEWBIE_FREE_SLOTS_PER_ROUND,
  NEWBIE_FREE_CARD_COUNT,
  MARKET_DEFAULT_FEE_BPS,
  MARKET_DISCOUNT_FEE_BPS,
  MARKET_LOCK_TTL_SEC,
  MARKET_FRONTEND_COUNTDOWN_SEC,
} from './quest-card-engine.mjs';
import { PredictionConfigError } from './prediction-config.mjs';
import { TelegramBroadcaster } from './tg-broadcaster.mjs';
import { addressKey, formatTonAddress, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { pilotDecision } from './pilot-allowlist.mjs';
import { AuditLog, clientIpFromHeaders } from './audit-log.mjs';
import { handleAdminRoutes } from './routes/admin-routes.mjs';
import {
  adminSessionFailureBucket, adminSessionTokenFromHeaders, checkAdminFailureLock,
  clearAdminFailures, issueAdminSession, parseAdminOperatorAllowlist, recordAdminFailure, revokeAdminSession, verifyAdminSession,
} from './admin-session.mjs';
import { handleChestPresaleRoutes } from './routes/chest-presale-routes.mjs';
import { handleSocialPredictionRoutes } from './routes/social-prediction-routes.mjs';
import { handleQuestCardsRoutes } from './routes/quest-cards-routes.mjs';
import { readVaultActivity } from './vault-activity.mjs';
import { chainLedger } from './vault-ledger.mjs';
import { readVaultChainActivity } from './vault-chain-activity.mjs';
import { TonCenterClient } from './toncenter.mjs';
import { acquireDeliveryLease, releaseDeliveryLease } from './delivery-lease.mjs';
import { timingSafeEqualStr } from './runtime-utils.mjs';

const CHEST_MALL_CATALOG_LIST = Object.freeze(Object.values(CHEST_MALL_CATALOG));
const FREE_CHEST_CHAIN_WITH_CARDS = Object.freeze(
  FREE_CHEST_CHAIN.map((tier) => Object.freeze({ ...tier, rewardCards: FREE_CHEST_CARD_REWARDS[tier.tier] })),
);

function ok(data, status = 200) {
  return { status, body: { ok: true, data, ts: Date.now() } };
}

// One explicitly published UTC plan for this deployment. Warmup registration,
// its targets and its private invite/reward state are not scheduling inputs.
// A withdrawal is a new revision with published:false, never an old timestamp.
function firstRoundPlan(env, nowSec) {
  const network = env.A9_NETWORK;
  const enabled = env.A9_FIRST_ROUND_PREPARATION !== '0';
  const view = { network, roundId: 1, enabled, published: false, plannedOpenAt: null,
    revision: 0, serverTime: nowSec };
  if (!enabled || !env.A9_FIRST_ROUND_PLAN) return view;
  let plan;
  try { plan = JSON.parse(env.A9_FIRST_ROUND_PLAN); } catch { return view; }
  if (plan?.network !== network || plan.roundId !== 1 ||
      !Number.isSafeInteger(plan.revision) || plan.revision < 1 ||
      typeof plan.published !== 'boolean') return view;
  const when = plan.plannedOpenAt;
  if (plan.published && (!Number.isSafeInteger(when) || when < 1e9 || when > 0xffffffff)) return view;
  return { ...view, revision: plan.revision, published: plan.published, plannedOpenAt: plan.published ? when : null };
}

// Only the actual indexer read describes the age of a round. The legacy
// updatedAt describes response assembly; it remains unchanged for old clients.
function matchesRoundSource(item, env) {
  const expected = normalizeTonAddress(env.A9_ROUND_CONTROLLER_ADDRESS);
  if (usesPoolSchedule(env.A9_PROTOCOL_VERSION)) {
    return Boolean(expected && item?.controller && normalizeTonAddress(item.controller) === expected
      && item.protocolVersion === env.A9_PROTOCOL_VERSION.trim().toLowerCase());
  }
  return !expected || !item?.controller || normalizeTonAddress(item.controller) === expected;
}

function publicRoundRead(item, stateStore, nowSec, env) {
  // Legacy candle rows are keyed by round number only. C cannot use them as score evidence.
  const isC = usesPoolSchedule(env.A9_PROTOCOL_VERSION);
  const detail = mapV15RoundDetail(
    item.roundId,
    item.round,
    isC ? [] : item.candles,
    nowSec,
    { ...stateStore.getTiming(), protocolVersion: env.A9_PROTOCOL_VERSION },
  );
  if (isC) {
    if (Number(item.round.status) < 2) detail.qualifiedCandles = null;
    detail.protocolVersion = item.protocolVersion;
    if (item.protocolVersion === 'v17.5') {
      detail.pendingDeposits = item.round.pendingDeposits;
      detail.settlementTxHash = null; // The generic cache is not receipt evidence.
    }
    detail.controller = env.A9_ROUND_CONTROLLER_ADDRESS;
    detail.network = env.A9_NETWORK;
  }
  // Only the compatibility view defaults missing fields to zero. Public reads retain unknowns.
  detail.totalAcceptedStakeRaw = knownStakeRaw(item.round.totalStakeRaw);
  detail.totalWeightRaw = knownStakeRaw(item.round.totalWeightRaw ?? item.round.totalStakeRaw);
  if (detail.state === 'SUCCEEDED' || detail.state === 'FAILED_PERMANENT') {
    detail.qualifiedCandles = knownRoundScore(item.round.qualifiedCandles);
  }
  const seconds = Math.floor(item.chainFetchedAt);
  // D1 may append a fractional second for compare-and-swap; it is not measurement precision.
  const chainReadAt = typeof item.chainFetchedAt === 'number' && Number.isSafeInteger(seconds)
    && seconds > 0 && seconds <= nowSec ? seconds * 1000 : null;
  return { ...detail, chainReadAt, chainReadStale: Boolean(stateStore.isRoundReadDegraded?.(item)) };
}

function pilotAllows(env, walletKey) {
  // 统一白名单解析：容忍空白/尾随逗号，地址别名归一，非法条目整体 fail-closed。
  // 具体规则见 worker/src/pilot-allowlist.mjs（与部署校验共用同一实现）。
  const { allowed } = pilotDecision(env, walletKey);
  return allowed;
}

function ogWebEntry(type, id, ref, env = {}) {
  const baseOrigin = /^https?:\/\//i.test(String(env?.A9_PUBLIC_ORIGIN || '').trim())
    ? String(env.A9_PUBLIC_ORIGIN).trim().replace(/\/+$/, '')
    : 'https://app.a9.lat';
  const url = new URL(`${baseOrigin}/`);
  url.searchParams.set('type', type);
  url.searchParams.set('id', id);
  url.searchParams.set('startapp', [type, id, ref].filter(Boolean).join('_'));
  if (ref) url.searchParams.set('ref', ref);
  return url.href;
}

class BadRequestError extends Error {
  constructor(message = 'invalid request parameter', code = 'BAD_REQUEST', status = 400) {
    super(message);
    this.name = 'BadRequestError';
    this.code = code;
    this.status = status;
  }
}

function safeDecodeParam(raw, label = 'path parameter') {
  try {
    return decodeURIComponent(String(raw ?? ''));
  } catch {
    throw new BadRequestError(`invalid URL encoding in ${label}`, 'INVALID_URI_ENCODING', 400);
  }
}

async function authorizeAdmin(headers = {}, env = {}, {
  allowReadOnly = false, nowSec = Math.floor(Date.now() / 1000), db = null,
} = {}) {
  const provided = extractAdminToken(headers);
  const sessionToken = adminSessionTokenFromHeaders(headers);
  const writeToken = String(env.A9_ADMIN_TOKEN || '').trim();
  const readToken = String(env.A9_ADMIN_READ_TOKEN || '').trim();
  const bucket = adminSessionFailureBucket(headers);
  const lock = await checkAdminFailureLock(db, bucket, nowSec);
  if (lock.locked) return { authorized: false, actorHint: null, code: 'ADMIN_LOCKED', retryAfter: lock.retryAfter };
  // 受控紧急后门：仅静态 token，正常写操作应使用短时管理员会话。
  if (writeToken && timingSafeEqualStr(provided, writeToken)) {
    await clearAdminFailures(db, bucket);
    return { authorized: true, actorHint: 'admin', operatorId: 'emergency-backdoor', scope: 'admin:write', source: 'backdoor' };
  }
  if (allowReadOnly && readToken && timingSafeEqualStr(provided, readToken)) {
    await clearAdminFailures(db, bucket);
    return { authorized: true, actorHint: 'admin_ro', operatorId: 'emergency-readonly', scope: 'admin:read', source: 'backdoor' };
  }
  const session = await verifyAdminSession(db, sessionToken, {
    nowSec, requiredScope: allowReadOnly ? 'admin:read' : 'admin:write',
  });
  if (session) {
    await clearAdminFailures(db, bucket);
    return {
      authorized: true, actorHint: session.operatorId, operatorId: session.operatorId,
      scope: session.scope, jti: session.jti, expiresAt: session.exp, source: 'session',
    };
  }
  return { authorized: false, actorHint: null, code: 'UNAUTHORIZED', retryAfter: 0 };
}

function sanitizePublicErrorMessage(code, rawMessage) {
  const text = String(rawMessage || '').trim();
  if (!text) return 'service temporarily unavailable';
  if (/no such table|no such column|SQLITE_|D1_ERROR|\(\d+\s*<\s*\d+\)|at\s+[^\s]+\.mjs:\d+/i.test(text)) {
    if (code === 'HOT_WALLET_LOW_INVENTORY') return '热钱包库存或手续费暂不足，请稍后再试';
    if (code === 'PAYOUT_RUNNER_OFFLINE') return '出账服务暂未就绪，请稍后再试';
    return '服务暂不可用，请稍后重试';
  }
  return text;
}

async function sha256HexStr(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function canonicalPayloadForHash(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalPayloadForHash(v)).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalPayloadForHash(value[k])}`).join(',')}}`;
}

function pilotDenied() {
  return err('PILOT_ACCESS_DENIED', '当前仅向获准的测试账户开放', 403);
}

/**
 * 战队视图权限裁剪（P0-H）：
 * 仅对战队队长本人返回内部 tgChatId 与队长 5,000 A9 创世金库真实发放状态；
 * 普通成员仅可见战队公开/成员信息，绝不泄露内部群 ID 或队长金库隐私。
 */
function sanitizeTeamView(team, viewerWalletKey, captainBonusStatus = null) {
  if (!team) return null;
  const isCaptain = Boolean(viewerWalletKey) && addressKey(team.captainWallet) === viewerWalletKey;
  const base = {
    teamId: team.teamId,
    name: team.name,
    captainWallet: team.captainWallet,
    tgGroupHandle: team.tgGroupHandle || null,
    bindStatus: team.bindStatus,
    memberCount: Number(team.memberCount || 0),
    tgMemberCount: Number(team.tgMemberCount || 0),
    role: isCaptain ? 'captain' : 'member',
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  };
  if (isCaptain) {
    base.tgChatId = team.tgChatId || null;
    if (captainBonusStatus && typeof captainBonusStatus.paid === 'boolean') {
      base.captainVaultPaid = captainBonusStatus.paid;
      base.foundingBonusPaid = captainBonusStatus.paid;
      base.captainVaultPaidAt = captainBonusStatus.createdAt || null;
    }
  }
  return base;
}

/** 公开宝箱查询脱敏：移除宝箱主 TG ID、钱包键与订单号，防隐私关联泄露。 */
function sanitizePublicChest(chest) {
  if (!chest || typeof chest !== 'object') return chest;
  const { ownerUserId: _u, ownerWalletKey: _w, orderId: _o, ...pub } = chest;
  return pub;
}

import { exactAmount, roundStatus, ruleNotice, targetPrice } from './notification-view.mjs';

// Old nine-field tickets are normalized to two tranches by TonCenter.
// Missing flags or accounting amounts must never be defaulted to unpaid.
function hasClaimInputs(t, round, nowSec) {
  const raw = v => typeof v === 'string' && /^\d{1,39}$/.test(v) && BigInt(v) < (1n << 128n);
  if (!t || ![1, 2, 3, 4].includes(round?.status) ||
      ![t.pending, t.principalDone, t.immediateClaimed, t.exited, t.forfeited].every(v => typeof v === 'boolean') ||
      ![t.amountRaw, t.earlyAmountRaw, t.lateAmountRaw, t.lockedClaimedRaw].every(raw) ||
      BigInt(t.amountRaw) !== BigInt(t.earlyAmountRaw) + BigInt(t.lateAmountRaw) ||
      t.exited !== (BigInt(t.amountRaw) === 0n)) return false;
  if (round.status === 1) return Number.isSafeInteger(round.stakeCloseAt) && round.stakeCloseAt > 0;
  if (!Number.isSafeInteger(round.settledAt) || round.settledAt <= 0 || round.settledAt > nowSec) return false;
  if (round.status !== 2) return true;
  const stake = round.totalStakeRaw ?? round.totalWeightRaw;
  return raw(stake) && BigInt(stake) > 0n && BigInt(stake) >= BigInt(t.amountRaw) && raw(round.rewardBudgetRaw);
}

function formatExactA9FromRaw(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const n = BigInt(String(raw));
    if (n <= 0n) return null;
    const whole = (n / 1_000_000_000n).toLocaleString('en-US');
    const frac = String(n % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : whole;
  } catch {
    return null;
  }
}

function err(code, message, status = 400) {
  return { status, body: { ok: false, error: { code, message }, ts: Date.now() } };
}

function extractAdminToken(headers = {}) {
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = k.toLowerCase();
    if (lk === 'x-a9-admin-token' && v) return String(v).trim();
    if (lk === 'authorization' && typeof v === 'string' && v.toLowerCase().startsWith('bearer ')) {
      return v.slice(7).trim();
    }
  }
  return '';
}

function extractHeader(headers = {}, targetName = '') {
  const want = String(targetName || '').toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (String(k).toLowerCase() === want && v !== undefined && v !== null) {
      return String(v).trim();
    }
  }
  return '';
}

function resolveTicketRoundRange(query = {}, stateStore = null) {
  const ps = stateStore?.getProtocolState?.() || null;
  let currentRoundId = Number(ps?.currentRoundId || 0);
  if (!Number.isInteger(currentRoundId) || currentRoundId < 0 || currentRoundId > 0xffffffff) currentRoundId = 0;
  if (currentRoundId === 0) {
    const listed = stateStore?.listRounds?.() || [];
    for (const r of listed) {
      const id = Number(r?.roundId || 0);
      if (Number.isInteger(id) && id <= 0xffffffff && id > currentRoundId) currentRoundId = id;
    }
  }

  const hasFrom = query.fromRound !== undefined && query.fromRound !== null && String(query.fromRound).trim() !== '';
  const hasTo = query.toRound !== undefined && query.toRound !== null && String(query.toRound).trim() !== '';

  let fromRound = null;
  let toRound = null;
  if (hasFrom || hasTo) {
    fromRound = hasFrom ? Number(query.fromRound) : 1;
    toRound = hasTo ? Number(query.toRound) : (currentRoundId > 0 ? currentRoundId : fromRound);
    if (!Number.isInteger(fromRound) || fromRound < 1 || !Number.isInteger(toRound) || toRound < 1 || toRound > 0xffffffff || fromRound > toRound) {
      return { error: 'fromRound and toRound must be positive uint32 integers with fromRound <= toRound' };
    }
    if (toRound - fromRound + 1 > 10) {
      return { error: 'ticket round range cannot exceed 10 rounds per request' };
    }
  } else if (currentRoundId > 0) {
    // 默认覆盖最近 8 轮，确保最坏情况也不撞穿 Workers 50 Subrequest 上限
    toRound = currentRoundId;
    fromRound = Math.max(1, currentRoundId - 7);
  }

  const roundIds = [];
  if (fromRound !== null && toRound !== null) {
    for (let id = fromRound; id <= toRound; id += 1) roundIds.push(id);
  }
  return { fromRound, toRound, currentRoundId, roundIds };
}

async function checkRunnerHeartbeatGate(roles, env, runnerHeartbeatReader, nowSec, { flow = null, requiredA9Raw = 0n, minGramNano = 100_000_000n, hardStopA9Raw = null, blindBox = false, vault = false, prism = false, realms = false, finite = false, v11 = false } = {}) {
  if (env?.A9_REQUIRE_RUNNER_HEARTBEAT !== '1') return { ok: true };
  if (typeof runnerHeartbeatReader !== 'function') {
    return { ok: false, code: 'PAYOUT_RUNNER_OFFLINE', reason: 'runner heartbeat reader unavailable' };
  }
  const maxStaleSec = resolveRunnerHeartbeatMaxAgeSec(env);
  let rows = [];
  try {
    rows = (await runnerHeartbeatReader()) || [];
  } catch (e) {
    return { ok: false, code: 'PAYOUT_RUNNER_OFFLINE', reason: e?.message || 'failed to query runner heartbeats' };
  }
  const expectedNetwork = String(env?.A9_NETWORK || '').trim().toLowerCase();
  const matched = rows.filter((r) => roles.includes(String(r.role || '').toLowerCase()));
  if (!matched.length) {
    return { ok: false, code: 'PAYOUT_RUNNER_OFFLINE', reason: `no heartbeat recorded for roles: ${roles.join('/')}` };
  }
  let newestOkAt = 0;
  let newestMeta = null;
  let newestStop = null;
  const unavailable = { ok: false, code: 'INVENTORY_SNAPSHOT_UNAVAILABLE', reason: '库存数据暂不可用，请稍后重试' };
  for (const r of matched) {
    const check = evaluateRunnerHeartbeat(r, { roles, expectedNetwork, nowSec, maxAgeSec: maxStaleSec });
    const { ts, meta } = check;
    // STATUS_NOT_OK reached only after role, network, timestamp and live runner checks.
    // A newer failed probe from a different live runner must override an older green one.
    if (!check.ok && check.reason !== 'STATUS_NOT_OK') continue;
    const inv = flow && meta?.inventory?.[flow];
    let stop = check.reason === 'STATUS_NOT_OK'
      ? { ok: false, code: 'PAYOUT_RUNNER_OFFLINE', reason: 'payout runner reported a non-ok status' }
      : null;
    if (blindBox && expectedNetwork === 'mainnet' && (meta?.blindBoxV3 !== true || (finite && meta?.realmF40 !== true) || (v11 && meta?.realmRewardsV11 !== true) || (realms && meta?.realmRewardsV10 !== true) || ((prism || realms) && meta?.singularityT5 !== true) || (vault && meta?.blindBoxVaultV1 !== true))) {
      stop = { ok: false, code: 'PAYOUT_RUNNER_OFFLINE', reason: '秘境发货服务尚未就绪' };
    } else if (inv?.ok === false) {
      const low = ['LOW_GRAM_GAS', 'LOW_A9_INVENTORY', 'LOW_INVENTORY', 'A9_BELOW_MIN_THRESHOLD', 'GRAM_BELOW_MIN_THRESHOLD'].includes(inv.reason);
      stop = low ? { ok: false, code: 'HOT_WALLET_LOW_INVENTORY', reason: '热钱包库存或手续费暂不足，请稍后再试' } : unavailable;
    } else if (flow && check.ok) {
      // Gross balances do not account for existing obligations. Only accept an
      // explicit net snapshot; integer strings avoid Number rounding of raw units.
      const digits = v => typeof v === 'string' && /^[0-9]+$/.test(v);
      if (inv?.ok !== true || !digits(inv.gramAvailableNano) || !digits(inv.a9AvailableRaw)
          || !Number.isFinite(Number(inv.fetchedAt)) || Number(inv.fetchedAt) <= 0) {
        stop = unavailable;
      } else if (hardStopA9Raw != null && BigInt(inv.a9AvailableRaw) < BigInt(hardStopA9Raw)) {
        // D-05: business hard stop. Checked before the per-SKU required amount so a
        // balance below the reviewed floor always reports the explicit hard-stop code.
        stop = { ok: false, code: 'HOT_WALLET_BELOW_HARD_STOP', reason: '热钱包可用 A9 库存低于业务硬停线，暂停新增交易' };
      } else if (BigInt(inv.gramAvailableNano) < minGramNano || BigInt(inv.a9AvailableRaw) < requiredA9Raw) {
        stop = { ok: false, code: 'HOT_WALLET_LOW_INVENTORY', reason: '热钱包库存或手续费暂不足，请稍后再试' };
      }
    }
    if (stop && (!newestStop || ts > newestStop.ts || (ts === newestStop.ts && stop === unavailable))) {
      newestStop = { ts, result: stop };
    }
    if (check.ok && ts > newestOkAt) {
      newestOkAt = ts;
      newestMeta = meta;
    }
  }
  // Tied observations are ambiguous; prefer the refusal independently of row order.
  if (newestStop && newestStop.ts >= newestOkAt) return newestStop.result;
  if (!newestOkAt || nowSec - newestOkAt > maxStaleSec) {
    return {
      ok: false,
      code: 'PAYOUT_RUNNER_OFFLINE',
      reason: newestOkAt
        ? `payout runner heartbeat stale (${Math.max(0, nowSec - newestOkAt)}s > ${maxStaleSec}s)`
        : 'payout runner has no healthy heartbeat',
    };
  }
  return { ok: true, lastSeenAt: newestOkAt, inventory: newestMeta?.inventory || null };
}

function inventoryGateMessage(code) {
  switch (code) {
    case 'HOT_WALLET_BELOW_HARD_STOP': return '热钱包可用库存低于业务硬停线，暂停新增交易';
    case 'HOT_WALLET_LOW_INVENTORY': return '热钱包库存或手续费暂不足，请稍后再试';
    case 'INVENTORY_SNAPSHOT_UNAVAILABLE': return '库存数据暂不可用，请稍后重试';
    case 'PAYOUT_RUNNER_OFFLINE': return 'Runner 心跳或发货服务不可用，暂停新增交易';
    default: return '热钱包库存待核实，暂停新增交易';
  }
}

function resolveRequestedChestSku(skuId, amount) {
  if (skuId) return Object.hasOwn(ALL_CHEST_CATALOG, skuId) ? ALL_CHEST_CATALOG[skuId] : null;
  if (amount !== undefined && amount !== null && amount !== '') {
    const clean = String(amount).trim();
    return Object.values(CHEST_MALL_CATALOG).find((s) => s.priceGram === clean) || null;
  }
  return null;
}

export function createIdempotencyRunner(dbHandle = null) {
  const memIdempotency = new Map();
  return async function runWithIdempotency({ scope, userId, headers, payload, nowSec, run }) {
    const rawKey = extractHeader(headers, 'x-idempotency-key');
    if (!rawKey) return run();
    if (rawKey.length > 128 || /[\r\n\0]/.test(rawKey)) {
      return err('BAD_REQUEST', 'invalid X-Idempotency-Key header', 400);
    }
    const reqHash = await sha256HexStr(`${scope}:${userId}:${canonicalPayloadForHash(payload ?? null)}`);
    const memKey = `${scope}\0${userId}\0${rawKey}`;
    const owner = JSON.stringify({ claim: crypto.randomUUID() });
    const replay = (row) => {
      if (row.request_hash !== reqHash) return err('IDEMPOTENCY_CONFLICT', 'idempotency key already used with different payload', 409);
      if (Number(row.status_code) === 0) return err('IN_PROGRESS', 'this request is still processing; retry with the same key', 409);
      return { status: Number(row.status_code), body: JSON.parse(row.response_json) };
    };
    if (dbHandle) {
      // Claim before any business side effect. Conditional completion/cleanup belongs only to this claim.
      try {
        await dbHandle.prepare('DELETE FROM api_idempotency_keys WHERE scope = ? AND user_id = ? AND idempotency_key = ? AND expires_at <= ? AND (status_code <> 0 OR created_at <= ?)')
          .bind(scope, userId, rawKey, nowSec, nowSec - 86400).run();
        const claim = await dbHandle.prepare(`INSERT OR IGNORE INTO api_idempotency_keys
          (scope,user_id,idempotency_key,request_hash,status_code,response_json,created_at,expires_at)
          VALUES(?,?,?,?,0,?,?,?)`).bind(scope, userId, rawKey, reqHash, owner, nowSec, nowSec + 120).run();
        if (Number(claim?.meta?.changes ?? claim?.changes ?? 0) !== 1) {
          const row = await dbHandle.prepare('SELECT request_hash,status_code,response_json FROM api_idempotency_keys WHERE scope = ? AND user_id = ? AND idempotency_key = ?')
            .bind(scope, userId, rawKey).first();
          if (!row || row.request_hash !== reqHash || Number(row.status_code) !== 0) {
            return row ? replay(row) : err('IN_PROGRESS', 'request state changed; retry with the same key', 409);
          }
          const reclaimed = await dbHandle.prepare(`UPDATE api_idempotency_keys SET response_json = ?, expires_at = ?
            WHERE scope = ? AND user_id = ? AND idempotency_key = ? AND request_hash = ? AND status_code = 0 AND expires_at <= ?`)
            .bind(owner, nowSec + 120, scope, userId, rawKey, reqHash, nowSec).run();
          if (Number(reclaimed?.meta?.changes ?? 0) !== 1) return replay(row);
        }
      } catch (e) {
        if (!/no such table:\s*(?:main\.)?api_idempotency_keys\b/i.test(String(e?.message || e))) throw e;
        return err('IDEMPOTENCY_STORE_UNAVAILABLE', 'persistent idempotency store unavailable', 503);
      }
      let completed = false, businessSucceeded = false;
      try {
        const out = await run('qce_req_' + await sha256HexStr(memKey));
        if (out?.status >= 200 && out.status < 300) {
          businessSucceeded = true;
          const saved = await dbHandle.prepare(`UPDATE api_idempotency_keys SET status_code = ?, response_json = ?, expires_at = ?
            WHERE scope = ? AND user_id = ? AND idempotency_key = ? AND request_hash = ? AND status_code = 0 AND response_json = ?`)
            .bind(out.status, JSON.stringify(out.body), nowSec + 86400, scope, userId, rawKey, reqHash, owner).run();
          completed = Number(saved?.meta?.changes ?? saved?.changes ?? 0) === 1;
          if (!completed) return err('IN_PROGRESS', 'request ownership changed; retry with the same key', 409);
        }
        return out;
      } finally {
        if (!businessSucceeded) await dbHandle.prepare(`DELETE FROM api_idempotency_keys
          WHERE scope = ? AND user_id = ? AND idempotency_key = ? AND request_hash = ? AND status_code = 0 AND response_json = ?`)
          .bind(scope, userId, rawKey, reqHash, owner).run();
      }
    }
    for (const [key, value] of memIdempotency) if (value.status_code !== 0 && value.expires_at <= nowSec) memIdempotency.delete(key);
    const cached = memIdempotency.get(memKey);
    if (cached) return replay(cached);
    if (memIdempotency.size >= 4000) return err('IN_PROGRESS', 'idempotency store busy; retry later', 503);
    const claim = { request_hash: reqHash, status_code: 0, response_json: owner, expires_at: nowSec + 120 };
    memIdempotency.set(memKey, claim);
    try {
      const out = await run();
      if (out?.status >= 200 && out.status < 300) {
        Object.assign(claim, { status_code: out.status, response_json: JSON.stringify(out.body), expires_at: nowSec + 86400 });
      }
      return out;
    } finally {
      if (claim.status_code === 0 && memIdempotency.get(memKey) === claim) memIdempotency.delete(memKey);
    }
  };
}

// Public monitoring needs the two ages, never the raw heartbeat, balances or errors.
function publicRunnerMeta(meta) {
  if (!meta) return null;
  const result = { status: meta.status === 'ok' ? 'ok' : meta.status === 'degraded' ? 'degraded' : 'invalid',
    executeLive: meta.executeLive === true };
  const { oldestOpenPayoutAgeSec, oldestPendingConfirmAgeSec } = meta.queue || {};
  if ([oldestOpenPayoutAgeSec, oldestPendingConfirmAgeSec].every(v => Number.isSafeInteger(v) && v >= 0)) {
    result.queue = { oldestOpenPayoutAgeSec, oldestPendingConfirmAgeSec };
  }
  return result;
}

export function parseApiQuery(url) {
  const query = Object.fromEntries(url.searchParams);
  // Preserve duplicate market selectors for rejection by the route.
  if (url.pathname === '/api/market/listings') {
    const views = url.searchParams.getAll('view');
    if (views.length > 1) query.view = views;
  }
  return query;
}

export function createApiRouter({
  periodAuthority = null,
  env = {},
  stateStore,
  promoEngine = null,
  presaleEngine = null,
  socialStore = null,
  predictionEngine = null,
  progressionEngine = null,
  chestEngine = null,
  questCardEngine = null,
  budgetLedger = null,
  v17RewardEngine = null,
  rewardChainReader = null,
  userReader = null,
  identityStore = new MemoryIdentityStore(),
  walletSessions = new WalletSessions(identityStore.db),
  auditLog = new AuditLog({ db: identityStore?.db || null }),
  publicKeyResolver = null,
  walletStateResolver = null,
  supplyAnchorVerifier = null,
  telegramGroupVerifier = null,
  broadcaster = null,
  healthChecker = null,
  settlementReader = null,
  runnerHeartbeatReader = null,
  candleWriter = null,
  telegramBindingReader = null,
}) {
  const dbHandle = identityStore?.db || questCardEngine?.db || chestEngine?.db || presaleEngine?.repo?.db || null;
  const memWebhookUpdates = new Set();

  // D-13：读取钱包是否已有经 initData 验签的 Telegram 绑定。高频只读会话探针（/api/auth/session）
  // 由 Worker 轻量路径提供 telegramBindingReader（直接查 D1）；其余路径回退到 identityStore。
  const readTelegramBinding = async (walletAddress) => {
    if (!walletAddress) return null;
    try {
      if (typeof telegramBindingReader === 'function') {
        const id = await telegramBindingReader(walletAddress);
        return id ? String(id) : null;
      }
      if (typeof identityStore?.getTelegramUserIdByWallet === 'function') {
        const id = await identityStore.getTelegramUserIdByWallet(walletAddress);
        return id ? String(id) : null;
      }
    } catch { return null; }
    return null;
  };

  async function claimWebhookUpdateOnce(updateId, nowSec) {
    const id = Number(updateId);
    if (!Number.isSafeInteger(id) || id < 0) return { accepted: false, invalid: true };
    const done = async () => dbHandle
      ? Boolean(await dbHandle.prepare('SELECT update_id FROM telegram_webhook_updates WHERE update_id=?').bind(id).first())
      : memWebhookUpdates.has(id);
    if (await done()) return { accepted: false };
    const lease = await acquireDeliveryLease(dbHandle, `telegram:webhook:${id}`, nowSec);
    if (!lease) return { accepted: false, inProgress: true };
    if (await done()) { await releaseDeliveryLease(dbHandle, lease); return { accepted: false }; }
    return { accepted: true, id, lease };
  }

  const runWithIdempotency = createIdempotencyRunner(dbHandle);

  const handleRequest = async function ({ method, pathname, query = {}, body = null, headers = {}, origin = '', nowSec = Math.floor(Date.now() / 1000) }) {
    let webhookClaim = null, webhookCompleted = false, adminIdentity = null;
    const auth = createRequestAuth({ env, headers, walletSessions, nowSec });
    async function walletAccount(claimedWallet = null) {
      const wallet = await auth.wallet(claimedWallet);
      return { ...wallet, identity: wallet, binding: wallet };
    }
    async function resolveReferrer(ref, network) {
      const value = String(ref || '').trim();
      if (/^[A-Z0-9]{6}$/i.test(value)) {
        const match = await walletSessions.resolveReferralCode(value.toUpperCase(), network);
        if (match) return match;
      }
      // Normalizing loses the test-only tag. Check it at the input boundary.
      if (network === '-239' && parseTonAddress(value)?.testOnly) return null;
      const wallet = normalizeTonAddress(value);
      if (wallet || !/^[1-9]\d{0,19}$/.test(value)) return wallet;
      const legacy = await identityStore.getBinding(value, nowSec, { promotePending: false });
      if (legacy?.pending || (network === '-239' && parseTonAddress(legacy?.walletAddress)?.testOnly)) return null;
      return normalizeTonAddress(legacy?.walletAddress);
    }
    const browserOrigin = allowedBrowserOrigin(extractHeader(headers, 'origin'), env);
    if (!['GET', 'HEAD'].includes(method) && pathname.startsWith('/api/') &&
        !pathname.startsWith('/api/admin/') && pathname !== '/api/telegram/webhook' && !browserOrigin) {
      return err('ORIGIN_FORBIDDEN', 'request origin is not allowed', 403);
    }
    try {
    // Only the final pre-dispatch read takes on new risk. Tracking stays available.
    const directReview = method==='GET' && query?.review==='1' &&
      /^\/api\/presale\/delivery\/[a-f0-9]{32}$/.test(pathname);
    const directRecovery = method === 'POST' && pathname === '/api/presale/direct-intent'
      && Object.hasOwn(body ?? {}, 'recoverOnly') && body.recoverOnly === true;
    const gatedCheckout = directReview || (env.A9_NETWORK === 'mainnet' && env.A9_PROTOCOL_VERSION === 'v17.5'
        && ['POST','PATCH'].includes(method) && (newCheckout(pathname, body?.action)
          || (method === 'PATCH' && pathname.startsWith('/api/market/listings/'))));
    if (gatedCheckout) {
      const authorization = extractHeader(headers, 'authorization') || '';
      const policy = checkoutPolicy(env);
      const webChannel = browserOrigin === 'https://a9.lat' && !authorization
        && auth.transport === 'cookie' && policy.web;
      const miniChannel = browserOrigin === 'https://app.a9.lat' && /^Bearer [a-f0-9]{64}$/i.test(authorization)
        && auth.transport === 'bearer' && policy.mini;
      if (!(webChannel || (miniChannel && !directReview && pathname !== '/api/presale/direct-intent'))) return err('CHECKOUT_CHANNEL_CLOSED', '当前渠道暂未开放支付', 403);
      const channelWallet = await auth.wallet();
      if (miniChannel) {
        // D-13：仅凭 app.a9.lat Origin + 任意钱包 Bearer 不再足以使用 Telegram 批准的 mini 渠道。
        // 必须是“经 A9_BOT_TOKEN 验签的 initData 建立过 Telegram 绑定”的钱包；普通浏览器
        // 且无任何 Telegram 身份的钱包 Bearer 会话一律拒绝 mini 新支付（web 批准不受影响）。
        // 绑定只能由 /api/auth/ton-proof/verify（带 telegramInitData）或 /api/me/telegram
        // （initData 验签）建立，两者都要求有效 Telegram WebApp initData。
        const boundTg = channelWallet.telegramUserId || null;
        if (!boundTg) {
          return err(
            'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA',
            'Telegram 渠道需要已验证的 Telegram 身份：请在 Telegram 内重新打开并登录，或改用网页渠道支付',
            403,
          );
        }
      }
      if (!checkoutStateFresh(stateStore, nowSec)) return err('CHECKOUT_STATE_STALE', '配置快照已过期，暂停新增交易', 503);
      if (await hasUnresolvedReceipts(dbHandle, String(env.A9_NETWORK || '').trim().toLowerCase())) {
        return err('RECONCILIATION_REQUIRED', '账目待核对，暂停新增交易', 503);
      }
    }
    // An authenticated lookup by original key cannot create or authorize a payment.
    // Pass the same decision to the route so it must stop before the write path.
    if (gatedCheckout && !directRecovery) {
      // D-05/D-06: EVERY new-risk checkout path shares one Runner heartbeat + fresh
      // inventory gate, not just presale. Card/fuse/market/stake do not pay out through
      // the Runner, but we still refuse new risk while the Runner is stale, the
      // inventory snapshot is unusable, or available A9 is below the business hard stop
      // (conservative policy). Existing orders, claims, exits, refunds and order lookup
      // are not newCheckout paths and stay available.
      const hardStop = resolveInventoryHardStop(env);
      if (!hardStop.ok) return err(hardStop.code, '库存硬停线配置无效，暂停新增交易', 503);
      const presaleMinRaw = resolvePresaleMinA9Raw(env);
      let requiredA9Raw = 0n;
      let blindBox = false;
      if (pathname === '/api/presale/intent' || pathname === '/api/presale/direct-intent') {
        // Exact per-SKU A9 requirement (base + max boost); the hard-stop floor is an
        // additional AND condition, never a replacement for this check.
        const sku = resolveRequestedChestSku(body?.skuId, body?.tonAmount ?? body?.gramAmount);
        blindBox = Boolean(sku?.blindRewards);
        if (body?.quantity !== undefined && (!blindBox || !Number.isInteger(body.quantity) || body.quantity < 1 || body.quantity > 10))
          return err('INVALID_BOX_QUANTITY','每单可选同档 1–10 个',400);
        requiredA9Raw = sku ? (BigInt(sku.baseA9Raw) + BigInt(sku.maxBoostA9Raw || '0')) * BigInt(body?.quantity ?? 1) : presaleMinRaw;
      } else if (directReview || (pathname === '/api/wallet/signing-review' && body?.action === 'presale')) {
        // The signing-review route verifies the exact order/SKU; keep the Runner's
        // executable floor as the minimum bound here (inventory.presale.ok uses it too).
        requiredA9Raw = presaleMinRaw;
      }
      const health = await checkRunnerHeartbeatGate(['payout_daemon'], env, runnerHeartbeatReader, nowSec, {
        flow: 'presale',
        blindBox, prism:body?.skuId===SINGULARITY_SKU, realms:hasRewardIds(body?.skuId), finite:POOL_SKUS.includes(body?.skuId), v11:REALM_S53_SKUS.includes(body?.skuId), vault: blindBox && body?.quantity !== undefined, requiredA9Raw,
        minGramNano: BigInt(env.A9_HOT_WALLET_MIN_GRAM_NANO || '100000000'),
        hardStopA9Raw: hardStop.value,
      });
      if (!health.ok) {
        return err(health.code || 'PAYOUT_RUNNER_OFFLINE', inventoryGateMessage(health.code), 503);
      }
      if (protectOrdinary(env) && (pathname==='/api/presale/intent' ||
          (pathname==='/api/wallet/signing-review' && body?.action==='presale' && !body?.startProof)) &&
          !await ordinaryRunnerReady(dbHandle)) {
        return err('PAYOUT_RUNNER_OFFLINE',inventoryGateMessage('PAYOUT_RUNNER_OFFLINE'),503);
      }
      if (!health.inventory) return err('INVENTORY_SNAPSHOT_UNAVAILABLE', '库存数据暂不可用，请稍后重试', 503);
      try {
        validateInventorySnapshot(health.inventory, {
          nowSec, maxStaleSec: resolveRunnerHeartbeatMaxAgeSec(env),
          expectedNetwork: 'mainnet', expectedJettonMaster: env.A9_JETTON_MASTER_ADDRESS,
          expectedPresaleWallet: env.A9_PRESALE_HOT_WALLET_ADDRESS,
        });
      } catch (error) {
        if (error instanceof PresaleError) {
          return err(error.code || 'INVENTORY_SNAPSHOT_UNAVAILABLE', '热钱包库存快照待核实，暂停新增交易', 503);
        }
        throw error;
      }
    }
    const resolveUpcomingWarmupRoundId = () => {
      const ps = stateStore?.getProtocolState?.() || null;
      const curId = Number(ps?.currentRoundId || 0);
      if (!Number.isInteger(curId) || curId <= 0) return 1;
      return curId + 1;
    };
    const getReferralCode = (wallet) => env.A9_PUBLIC_READ_ONLY === '1'
      ? walletSessions.readReferralCode(wallet, wallet.network)
      : walletSessions.referralCode(wallet, wallet.network, nowSec);
    const buildWarmupInviteLink = async (roundId, wallet) => {
      const code = await getReferralCode(wallet);
      return code ? ogWebEntry('warmup', String(roundId), code, env) : null;
    };
    // Opaque per-attempt comparison only. Both endpoints use the same
    // authenticated cookie session. Neither endpoint accepts the tag as auth.
    const directCheckTag = async (identity, transport) => {
      const nonce = query?.directCheck;
      if (!identity?.sessionHash || transport !== 'cookie' || identity.purpose !== 'cookie' ||
          browserOrigin !== 'https://a9.lat' || env.A9_DIRECT_V1 !== '1' ||
          env.A9_NETWORK !== 'mainnet' || env.A9_PROTOCOL_VERSION !== 'v17.5' ||
          identity.network !== '-239' || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) return null;
      return sha256HexStr('a9:direct:continuity:v1:' + nonce + ':' + identity.sessionHash);
    };
    const periodEnabled=env.A9_REALM_EDITION==='f40'&&env.A9_CARD_PERIOD_CHECKOUT==='1'&&
      env.A9_BRONZE_LAUNCH_ONLY!=='1'&&env.A9_NETWORK==='mainnet'&&env.A9_PROTOCOL_VERSION==='v17.5'&&
      !!periodAuthority&&presaleEngine?.open===true&&presaleEngine.bronzeLaunchOnly!==true&&
      presaleEngine.network==='mainnet'&&presaleEngine.repo?.db===dbHandle&&
      presaleEngine.deliveryFeeNano===60000000n&&typeof env.A9_CARD_PERIOD_RECIPIENT==='string'&&
      normalizeTonAddress(presaleEngine.saleWalletAddress)===env.A9_CARD_PERIOD_RECIPIENT&&
      normalizeTonAddress(env.A9_TEAM_WALLET_ADDRESS)===env.A9_CARD_PERIOD_RECIPIENT;
    const periodService=()=>periodCheckout(dbHandle,{network:env.A9_NETWORK,recipient:env.A9_CARD_PERIOD_RECIPIENT,
      authority:periodAuthority,now:()=>nowSec});
    const routeCtx = {
      directCheckTag,
      method, pathname, query, body, headers, origin, nowSec, browserOrigin, directRecovery,
      env, stateStore, promoEngine, presaleEngine, socialStore, predictionEngine,
      progressionEngine, chestEngine, questCardEngine, budgetLedger, v17RewardEngine, rewardChainReader,
      userReader, identityStore, walletSessions, auditLog, healthChecker,
      runnerHeartbeatReader, candleWriter, publicKeyResolver, walletStateResolver,
      supplyAnchorVerifier, telegramGroupVerifier, broadcaster, auth, walletAccount, resolveReferrer,
      resolveUpcomingWarmupRoundId, buildWarmupInviteLink, ok, err, pilotAllows,
      pilotDenied, safeDecodeParam, authorizeAdmin: (h, e, opts = {}) => authorizeAdmin(h, e, { nowSec, db: dbHandle, ...opts }), sanitizePublicErrorMessage,
      sanitizeTeamView, sanitizePublicChest, runWithIdempotency,
      checkRunnerHeartbeatGate, resolveRequestedChestSku, extractAdminToken,
      timingSafeEqualStr, extractHeader,
    };
      if(method==='POST'&&(pathname==='/api/presale/period'||(pathname==='/api/wallet/signing-review'&&body?.action==='card_period'))){
        if(!periodEnabled||!gatedCheckout)return err('PERIOD_CLOSED','纯卡期暂未开放',403);
        const {identity}=await walletAccount(body?.walletAddress??null);
        if(!identity?.accountId||identity.network!=='-239'||!identity.walletKey||!pilotAllows(env,identity.accountId))return pilotDenied();
        const actor={owner:String(identity.accountId),wallet:identity.walletKey.toLowerCase()};
        try{
          const checkout=periodService();
          return ok(pathname==='/api/presale/period'
            ?await checkout.reserve(actor,body,extractHeader(headers,'x-idempotency-key'))
            :await checkout.review(actor,body));
        }catch{return err('PERIOD_REVIEW','请刷新纯卡库存并在金库核对原订单，请勿重复付款',409)}
      }
      if (method === 'POST' && pathname === '/api/wallet/signing-review') {
        const wallet = await auth.wallet();
        if (!['claim', 'early_exit'].includes(body?.action) && !pilotAllows(env, wallet.walletKey)) return pilotDenied();
        try {
          return ok(await reviewWalletTransaction({ db: dbHandle, env, stateStore, userReader, wallet, body, nowSec }));
        } catch (error) {
          const code = String(error?.message || '');
          if (code === 'SIGNING_ACTION_DISABLED' && body?.action === 'claim' && body.instantDiscount === true) {
            return err(code, '已停止折价急提；已解锁部分仍可普通领取', 409);
          }
          if (code.startsWith('SIGNING_') || code === 'INVALID_SIGNING_REQUEST') {
            return err(code, '交易信息无法核验，请刷新后重试', code === 'SIGNING_STATE_UNAVAILABLE' ? 503 : 409);
          }
          return err('SIGNING_STATE_UNAVAILABLE', '交易信息暂不可核验，请稍后重试', 503);
        }
      }
      if (method === 'GET' && pathname === '/api/health') {
        const defaultServiceVersion = formatServiceProtocolVersion(env.A9_PROTOCOL_VERSION || 'v17');
        if (typeof healthChecker === 'function') {
          const checks = await healthChecker({ nowSec });
          const healthy = checks?.ok !== false;
          const summary = healthSummary(env, checks);
          // 公共 /api/health 永不按请求头提权暴露内部数据库报错或堆栈细节（运维诊断请走受审计的 /api/admin/health）
          const safeChecks = {
            ok: healthy,
            ready: checks?.ready === true,
            alive: true,
            network: checks?.network || env.A9_NETWORK || null,
            ...summary,
            phase: checks?.phase || null,
            chain: checks?.chain || null,
            runner: checks?.runner || null,
            reasons: checks?.reasons || [],
            db: checks?.db ? { bound: Boolean(checks.db.bound), ok: Boolean(checks.db.ok) } : undefined,
            cacheAgeSec: checks?.cacheAgeSec ?? null,
            // D-07：只暴露非敏感布尔/枚举；告警未配置或 Webhook 缺失在公开健康页也可见（不改变 ready）。
            alertsConfigured: checks?.alertsConfigured === true,
            webhookConfigured: checks?.webhookConfigured === true,
            refundReserveStatus: checks?.refundReserve?.status || 'UNKNOWN',
            payouts: checks?.payouts ? {
              degraded: checks.payouts.degraded === true,
              pending: Number.isSafeInteger(checks.payouts.pending) ? checks.payouts.pending : null,
              failed: Number.isSafeInteger(checks.payouts.failed) ? checks.payouts.failed : null,
              ambiguous: Number.isSafeInteger(checks.payouts.ambiguous) ? checks.payouts.ambiguous : null,
              reason: ['BROADCAST_UNKNOWN', 'PAYOUT_NEEDS_REVIEW', 'PAYOUT_RETRY', 'PAYOUT_DATA_UNAVAILABLE']
                .includes(checks.payouts.reason) ? checks.payouts.reason : null,
            } : undefined,
            runnerHeartbeats: Array.isArray(checks?.runnerHeartbeats)
              ? checks.runnerHeartbeats.map((r) => ({
                  runnerId: r.runnerId,
                  role: r.role,
                  network: r.network,
                  lastSeenAt: r.lastSeenAt,
                  meta: publicRunnerMeta(r.meta),
                }))
              : [],
          };
          const result = ok(
            {
              service: 'a9mini-v15-worker',
              status: healthy ? 'ok' : 'degraded',
              version: summary.serviceVersion,
              ...summary,
              alive: true,
              ready: checks?.ready === true,
              checks: safeChecks,
            },
            healthy ? 200 : 503,
          );
          if (!healthy) {
            result.body.ok = false;
            result.body.error = { code: 'NOT_READY', message: 'service is alive but not ready' };
          }
          return result;
        }
        return ok({ service: 'a9mini-v15-worker', status: 'ok', version: defaultServiceVersion });
      }

      // Bearer 钱包会话绝不能访问管理接口（含只读管理路由与 401/5xx 失败路径）。
      if (pathname.startsWith('/api/admin/')) {
        const adminBearer = bearerValue(headers);
        const adminNetwork = expectedChainId(env);
        if (adminBearer && adminNetwork
            && await walletSessions.get(adminBearer, adminNetwork, nowSec, { purpose: 'bearer' })) {
          return err('ADMIN_BEARER_FORBIDDEN', 'wallet bearer tokens cannot access admin routes', 403);
        }
      }
      // 管理员会话签发：operatorId/scope 只能来自「已验证 Telegram 身份 → 服务端 allowlist」，
      // 绝不接受 body.operatorId/body.scope，也不因持有共享静态 token 而允许调用方自报身份。
      // 静态 A9_ADMIN_TOKEN 仅作为紧急后门直接授权（authorizeAdmin），不用于签发会话。
      if (method === 'POST' && pathname === '/api/admin/sessions') {
        const bucket = adminSessionFailureBucket(headers, 'issue');
        const lock = await checkAdminFailureLock(dbHandle, bucket, nowSec);
        if (lock.locked) return err('ADMIN_LOCKED', 'too many failed session issuances', 429);
        const allowlist = parseAdminOperatorAllowlist(env);
        if (!allowlist) {
          return err('ADMIN_SESSION_UNAVAILABLE', 'admin operator allowlist is not configured', 503);
        }
        if (!dbHandle) return err('ADMIN_SESSION_UNAVAILABLE', 'persistent ledger required', 503);
        const initData = extractInitData(headers) || String(body?.initData || '').trim();
        let identity = null;
        try {
          identity = await verifyTelegramInitData(initData, env.A9_BOT_TOKEN, { nowSec });
        } catch {
          await recordAdminFailure(dbHandle, bucket, nowSec);
          return err('UNAUTHORIZED', 'verified Telegram identity is required to issue an admin session', 401);
        }
        const allowed = allowlist.get(identity.telegramUserId);
        if (!allowed) {
          await recordAdminFailure(dbHandle, bucket, nowSec);
          return err('FORBIDDEN', 'this Telegram identity is not an allowed admin operator', 403);
        }
        // operatorId/scope 取自服务端配置，body 中的同名字段被彻底忽略。
        const session = await issueAdminSession(dbHandle, {
          operatorId: allowed.operatorId, scope: allowed.scope, nowSec,
        });
        await clearAdminFailures(dbHandle, bucket);
        await auditLog.record({
          action: 'admin.session.issue', path: pathname, method, statusCode: 200,
          actorHint: allowed.operatorId, operatorId: allowed.operatorId, jti: session.jti,
          clientIp: clientIpFromHeaders(headers), createdAt: nowSec,
          detail: { target: 'admin_session', actorRole: allowed.scope },
        });
        return ok({ token: session.token, operatorId: session.operatorId, scope: session.scope,
          iat: session.issuedAt, exp: session.expiresAt, jti: session.jti });
      }
      if (method === 'POST' && pathname === '/api/admin/sessions/revoke-self') {
        const sessionToken = adminSessionTokenFromHeaders(headers);
        if (!sessionToken) return err('UNAUTHORIZED', 'admin session token required', 401);
        if (!dbHandle) return err('ADMIN_SESSION_UNAVAILABLE', 'persistent ledger required', 503);
        const session = await verifyAdminSession(dbHandle, sessionToken, { nowSec, requiredScope: 'admin:read' });
        if (!session) return err('UNAUTHORIZED', 'admin session invalid or expired', 401);
        await revokeAdminSession(dbHandle, sessionToken, nowSec);
        await auditLog.record({
          action: 'admin.session.revoke', path: pathname, method, statusCode: 200,
          actorHint: session.operatorId, operatorId: session.operatorId, jti: session.jti,
          clientIp: clientIpFromHeaders(headers), createdAt: nowSec,
          detail: { target: 'admin_session', sessionScope: session.scope },
        });
        return ok({ revoked: true });
      }
      const adminHealthOrRoute = (method === 'GET' && pathname === '/api/admin/health') ? await handleAdminRoutes(routeCtx) : null;
      if (adminHealthOrRoute) return adminHealthOrRoute;
      if (method === 'GET' && pathname === '/api/config') {
        const ps = stateStore.getProtocolState();
        const base = buildV15ConfigPayload(env, ps);
        if (env.A9_PROTOCOL_VERSION === 'v17.5') {
          const first = ps?.currentRoundId === 1 ? stateStore.getRound?.(1) : null;
          if (base.poolState.dataAvailable && !base.poolState.endAt && ps.codeVerified === true &&
              ['mainnet', 'testnet'].includes(env.A9_NETWORK) &&
              (ps.currentRoundId === 0 || (first?.roundId === 1 && first.round?.status === 0 && matchesRoundSource(first, env)))) {
            base.firstRound = firstRoundPlan(env, nowSec);
          } else if (ps?.currentRoundId === 1 && env.A9_FIRST_ROUND_PREPARATION === '0') {
            // Rollback also suppresses saved draft prefills after opening,
            // without projecting a plan or changing the actual round.
            base.firstRound = { enabled: false };
          }
          // Frozen launch reference only. Never a live quote or a staking input.
          const p0 = 116000n, multiplier = 15000n;
          base.p0UsdE8 = p0.toString();
          base.targetMultiplierBps = Number(multiplier);
          base.estimatedTargetPriceUsdE8 = (p0 * multiplier / 10000n).toString();
        }
        const bronzeLaunchOnly = env.A9_BRONZE_LAUNCH_ONLY === '1' || presaleEngine?.bronzeLaunchOnly === true;
        const activeCatalog = presaleEngine?.catalog ?? getChestCatalog(env.A9_CHEST_REWARD_VERSION,env.A9_REALM_EDITION);
        const finite=POOL_SKUS.includes(Object.keys(activeCatalog)[0]);
        let live,cardEditions=[];
        if(finite&&dbHandle){
          try{
            live=await poolSummary(dbHandle);
            if(!Object.values(live).some(x=>x?.active)){
              cardEditions=await cardOffers(dbHandle,nowSec);
              if(cardEditions.length&&periodEnabled&&(checkoutPolicy(env).web||checkoutPolicy(env).mini))
                cardEditions=await periodService().offers();
            }
          }catch{ /* unavailable inventory must not disrupt old receipt lookup */ }
        }
        const activeSkus = Object.values(activeCatalog).map(s=>finite?{...s,pool:live?.[s.skuId]??null}:s);
        const blind = Boolean(activeSkus[0].blindRewards);
        // Cached V10 clients reject the entire receipt list on one unknown SKU.
        // Keep the recovery extension separate and never add it to checkout.
        const splitHistory = blind && BLIND_CHEST_TIERS.some(s=>s.skuId===activeSkus[0].skuId);
        const retired = Object.values(BLIND_CHEST_ARCHIVE).filter(old=>
          !POOL_SKUS.includes(old.skuId) && !activeSkus.some(s=>s.skuId===old.skuId));
        const allowedSkus = bronzeLaunchOnly ? [activeSkus[0].skuId] : Object.keys(activeCatalog);
        if (env.A9_PROTOCOL_VERSION === 'v17.5') base.checkoutChannels = checkoutPolicy(env);
        base.presaleHotWallet = presaleEngine
          ? {
              enabled: true,
              address: presaleEngine.hotWalletAddress,
              pricingModel: 'CHEST_MALL_SKUS',
              minOrderNano: presaleEngine.minOrderNano.toString(),
              maxOrderNano: presaleEngine.maxOrderNano.toString(),
              deliveryFeeNano: presaleEngine.deliveryFeeNano.toString(),
              refundFeeNano: presaleEngine.refundFeeNano.toString(),
              open: presaleEngine.open,
              launchOnly: bronzeLaunchOnly,
              allowedSkus,
            }
          : {
              enabled: false,
              address: null,
              pricingModel: 'CHEST_MALL_SKUS',
              open: false,
              launchOnly: bronzeLaunchOnly,
              allowedSkus,
              deliveryFeeNano: /^\d+$/.test(String(env.A9_PRESALE_DELIVERY_FEE_NANO ?? ''))
                ? String(env.A9_PRESALE_DELIVERY_FEE_NANO) : CHEST_DELIVERY_GAS_NANO,
              refundFeeNano: /^\d+$/.test(String(env.A9_PRESALE_REFUND_FEE_NANO ?? ''))
                ? String(env.A9_PRESALE_REFUND_FEE_NANO) : CHEST_REFUND_GAS_NANO,
            };
        // D-03：新购箱 GRAM 的权威收款地址来自报价快照 payTo，当前配置的销售钱包
        // 是 teamWallet（presaleHotWallet 地址仅用于旧订单快照核验与退款/发货 gas）。
        // 前端以订单 quote.payTo 为准，不得把 hot wallet 硬编码为收款人。
        base.presaleSaleWallet = presaleEngine
          ? {
              address: presaleEngine.saleWalletAddress,
              legacyHotWalletAddress: presaleEngine.hotWalletAddress,
              sameAsHotWallet: presaleEngine.saleWalletIsLegacyHotWallet === true,
              note: 'New purchases pay to this address (teamWallet). presaleHotWallet is kept for legacy order verification, fulfilment and refunds.',
            }
          : { address: null, legacyHotWalletAddress: null, sameAsHotWallet: false };
        // D-08（d07-ops 只读口径统一，不改费率/额度/合约）：/api/config 暴露的箱类费用必须与
        // 引擎有效值一致（A9_PRESALE_DELIVERY_FEE_NANO / A9_PRESALE_REFUND_FEE_NANO 可覆盖）。
        // 默认值下与历史目录完全相同；覆盖时 skus[].deliveryFeeNano / totalPayNano 随有效值更新，
        // 前端可据此 fail-closed；服务端报价/签名校验本来就用同一引擎有效值。
        const configDeliveryFeeNano = /^\d+$/.test(String(presaleEngine?.deliveryFeeNano ?? ''))
          ? String(presaleEngine.deliveryFeeNano)
          : (/^\d+$/.test(String(env.A9_PRESALE_DELIVERY_FEE_NANO ?? ''))
            ? String(env.A9_PRESALE_DELIVERY_FEE_NANO) : CHEST_DELIVERY_GAS_NANO);
        const configRefundFeeNano = /^\d+$/.test(String(presaleEngine?.refundFeeNano ?? ''))
          ? String(presaleEngine.refundFeeNano)
          : (/^\d+$/.test(String(env.A9_PRESALE_REFUND_FEE_NANO ?? ''))
            ? String(env.A9_PRESALE_REFUND_FEE_NANO) : CHEST_REFUND_GAS_NANO);
        const nanoToGramText = (raw) => {
          try {
            const n = BigInt(String(raw));
            if (n < 0n) return null;
            const whole = n / 1_000_000_000n;
            const frac = String(n % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
            return frac ? `${whole}.${frac}` : `${whole}`;
          } catch { return null; }
        };
        const configSkus = activeSkus.map((sku) => {
          if (String(sku.deliveryFeeNano) === configDeliveryFeeNano) return sku;
          const totalPayNano = (BigInt(sku.priceNano) + BigInt(configDeliveryFeeNano)).toString();
          return Object.freeze({
            ...sku,
            deliveryFeeNano: configDeliveryFeeNano,
            deliveryFeeGram: nanoToGramText(configDeliveryFeeNano) ?? sku.deliveryFeeGram,
            totalPayNano,
            totalPayGram: nanoToGramText(totalPayNano) ?? sku.totalPayGram,
          });
        });
        base.chestMall = {
          enabled: Boolean(chestEngine),
          openEnabled: !bronzeLaunchOnly && env.A9_CHEST_OPEN_ENABLED === '1',
          bronzeOnly: bronzeLaunchOnly,
          // A cached fixed-chest client must not discard a verified round
          // when it sees an unfamiliar realm. Never re-offer retired items.
          skus: blind ? [] : configSkus,
          ...(blind ? { realmSkus: configSkus } : {}),
          ...(cardEditions.length?{cardEditions}:{}),
          // Retired products are for receipts and recovery only, even after a rollback.
          ...(blind ? { maxQuantity:10, feePerOrder:true, storeInVault:true,
            chestRewardVersion: activeSkus[0].chestRewardVersion,
            legacySkus: [...CHEST_MALL_CATALOG_LIST, ...retired.filter(old=>!splitHistory || !REALM_S53_SKUS.includes(old.skuId))],
            ...(splitHistory ? {s53Receipts:retired.filter(old=>REALM_S53_SKUS.includes(old.skuId))} : {}) }
            : env.A9_CHEST_REWARD_VERSION ? { legacySkus: Object.values(BLIND_CHEST_ARCHIVE).filter(s=>!POOL_SKUS.includes(s.skuId)) } : {}),
          deliveryFeeGram: nanoToGramText(configDeliveryFeeNano) ?? CHEST_DELIVERY_GAS_GRAM,
          deliveryFeeNano: configDeliveryFeeNano,
          refundFeeGram: nanoToGramText(configRefundFeeNano) ?? CHEST_REFUND_GAS_GRAM,
          refundFeeNano: configRefundFeeNano,
          freeTiers: questCardEngine ? FREE_CHEST_CHAIN_WITH_CARDS : FREE_CHEST_CHAIN,
          captainFoundingBonusRaw: CAPTAIN_FOUNDING_BONUS_RAW.toString(),
          captainMinTgMembers: CAPTAIN_MIN_TG_MEMBERS,
          captainMinTeamMembers: CAPTAIN_MIN_TEAM_MEMBERS,
        };
        if(t9Entry(env)){
          base.t9Entry=t9Entry(env);
          if(env.A9_T9_ACCOUNT_ONLY==='0')base.t9Starter=true;
        }
        base.questCards = {
          enabled: Boolean(questCardEngine),
          marketEnabled: env.A9_CARD_MARKET_ENABLED === '1',
          fuseEnabled: env.A9_CARD_FUSE_ENABLED === '1',
          officialCapEnabled: env.A9_CARD_OFFICIAL_CAP_ENABLED === '1',
          stakeEnabled: env.A9_CARD_STAKE_ENABLED === '1',
          tiers: QUEST_CARD_TIERS,
          chestDrops: blind ? Object.fromEntries(activeSkus.map(sku => [sku.skuId, { blindRewards: sku.blindRewards }])) : CHEST_QUEST_CARD_DROPS,
          chestReferralDrops: Object.fromEntries(activeSkus.map(sku => [sku.skuId, CHEST_REFERRAL_CARD_REWARDS[sku.skuId]])),
          newbieFreeCount: NEWBIE_FREE_CARD_COUNT,
          maxSlotsPerRound: MAX_SLOTS_PER_ROUND,
          maxNewbieSlotsPerRound: MAX_NEWBIE_FREE_SLOTS_PER_ROUND,
          fusionInputCount: FUSION_INPUT_COUNT,
          fusionRecipes: FUSION_RECIPES,
          marketFeeBps: MARKET_DEFAULT_FEE_BPS,
          marketDiscountFeeBps: MARKET_DISCOUNT_FEE_BPS,
          marketLockSec: MARKET_LOCK_TTL_SEC,
          marketFrontendCountdownSec: MARKET_FRONTEND_COUNTDOWN_SEC,
          teamWalletAddress: questCardEngine?.teamWalletAddress || null,
        };
        return ok(base);
      }

      if (method === 'GET' && pathname === '/api/rounds') {
        const ps = stateStore?.getProtocolState?.() || null;
        if (ps && ps.dataAvailable === false) {
          return err('CHAIN_UNAVAILABLE', '链上轮次状态暂不可用，请稍后重试', 503);
        }
        const rawList = stateStore.listRounds();
        if (rawList.some((item) => !matchesRoundSource(item, env))) {
          return err('CHAIN_UNAVAILABLE', '链上轮次主控合约归属不匹配，请稍后重试', 503);
        }
        const list = rawList.map((item) => {
          const detail = publicRoundRead(item, stateStore, nowSec, env);
          if (!stateStore.isRoundStale?.(item)) return detail;
          return { ...detail, snapshotStale: true, totalAcceptedStakeRaw: null, earlyStakeRaw: null,
            totalWeightRaw: null, entryCount: null };
        });
        return ok(list);
      }

      const roundMatch = method === 'GET' && pathname.match(/^\/api\/rounds\/(\d+)$/);
      if (roundMatch) {
        const id = Number(roundMatch[1]);
        const item = stateStore.getRound(id);
        if (!item) return err('NOT_FOUND', `round ${id} not found`, 404);
        if (!matchesRoundSource(item, env)) {
          return err('CHAIN_UNAVAILABLE', '链上轮次主控合约归属不匹配，请稍后重试', 503);
        }
        const detail = publicRoundRead(item, stateStore, nowSec, env);
        if (item.protocolVersion === 'v17.5' && settlementReader && !detail.chainReadStale) {
          try { detail.settlementTxHash = await settlementReader(item); } catch { /* optional read */ }
        }
        return ok(detail);
      }

      // ---------------------------------------------------------------------
      // Wallet session and optional Telegram notifications
      // ---------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/me') {
        const wallet = await auth.wallet();
        // F-09 / D-13：严格区分「当前会话已通过 Telegram 认证」与「钱包存在历史 Telegram 绑定」。
        // telegramBound 与支付入口保持 100% 一致，仅由当前令牌的 telegramUserId 决定；
        // telegramWalletLinked 仅反映历史钱包绑定状态，普通浏览器会话不得借此显示已认证。
        const sessionTg = wallet.telegramUserId ? String(wallet.telegramUserId) : null;
        const walletLinkedTg = await readTelegramBinding(wallet.walletAddress);
        // Match checkout's wallet attribution. A legacy ref may be a Telegram ID:
        // only expose an existing short code and a masked, parsed wallet address.
        const ref = await socialStore?.getReferrer?.(wallet.walletKey);
        const referrerKey = ref ? await resolveReferrer(ref, wallet.network) : null;
        const parent = parseTonAddress(referrerKey);
        return ok({
          ...wallet,
          referralCode: await walletSessions.readReferralCode(wallet, wallet.network),
          hasReferrer: Boolean(ref),
          referrerCode: parent ? await walletSessions.readReferralCode({ walletKey: referrerKey }, wallet.network) : null,
          referrerWalletMasked: parent ? maskWalletAddress(formatTonAddress(parent.workchain, parent.hash,
            { bounceable: false, testOnly: wallet.network === '-3' })) : null,
          telegramBound: Boolean(sessionTg),
          telegramSessionAuthenticated: Boolean(sessionTg),
          telegramWalletLinked: Boolean(walletLinkedTg),
          ...(sessionTg ? { telegramUserId: sessionTg } : {}),
        });
      }

      if (method === 'GET' && pathname === '/api/auth/session') {
        // 轻量会话探针：永远 200，只回答「当前 Cookie / Bearer 是否还是一个有效会话」。
        // 双端首屏用它避免用 401 判断登录态（浏览器会把它记成控制台错误）。
        const probeBearer = bearerValue(headers);
        const probeTransport = probeBearer ? 'bearer' : 'cookie';
        const probeToken = probeBearer || cookieValue(headers, SESSION_COOKIE);
        const probeNetwork = expectedChainId(env);
        const probe = probeToken && probeNetwork
          ? await walletSessions.get(probeToken, probeNetwork, nowSec, { purpose: probeTransport })
          : null;
        // F-09 / D-13：会话级 Telegram 认证状态与 /api/me、支付门禁严格一致；
        // telegramWalletLinked 仅作历史绑定提示，不代表当前会话持有 Telegram 支付权限。
        const probeSessionTg = Boolean(probe?.telegramUserId);
        const probeWalletLinked = probe ? Boolean(await readTelegramBinding(probe.walletAddress)) : false;
        // Only a Web direct checkout can request this per-attempt comparison.
        // It is not the session hash, a credential or a stable cross-attempt ID.
        const directSessionCheck = await directCheckTag(probe, probeTransport);
        return ok(probe
          ? {
              authenticated: true,
              ...(directSessionCheck ? {directSessionCheck} : {}),
              walletKey: probe.walletKey,
              walletAddress: probe.walletAddress,
              network: probeNetwork,
              transport: probeTransport,
              telegramBound: probeSessionTg,
              telegramSessionAuthenticated: probeSessionTg,
              telegramWalletLinked: probeWalletLinked,
              purpose: probe.purpose,
            }
          : { authenticated: false });
      }

      if (method === 'POST' && pathname === '/api/me/telegram') {
        const wallet = await auth.wallet();
        const tg = await verifyTelegramInitData(body?.initData, env.A9_BOT_TOKEN, { nowSec });
        const binding = await identityStore.linkTelegramRecipient(tg.telegramUserId, wallet.walletAddress, nowSec);
        return ok({ linked: true, tgUserId: binding.telegramUserId, walletKey: wallet.walletKey });
      }

      if (method === 'GET' && pathname === '/api/me/notifications') {
        const id = await auth.wallet();
        const telegramId = await identityStore.getTelegramUserIdByWallet(id.walletAddress);
        if (!telegramId || !socialStore || typeof socialStore.getNotificationPrefs !== 'function') {
          return ok({
            tgUserId: null,
            settlementPush: true,
            hourlyCandlePush: false,
            subscribedExplicitly: false,
            updatedAt: null,
          });
        }
        return ok(await socialStore.getNotificationPrefs(telegramId));
      }

      if (method === 'POST' && pathname === '/api/me/notifications') {
        const id = await auth.wallet();
        if (typeof body?.settlementPush !== 'boolean') {
          return err('BAD_REQUEST', 'settlementPush boolean is required', 400);
        }
        if (!socialStore || typeof socialStore.setNotificationPrefs !== 'function') {
          return err('SERVICE_UNAVAILABLE', 'notification store unavailable', 503);
        }
        const telegramId = await identityStore.getTelegramUserIdByWallet(id.walletAddress);
        if (!telegramId) return err('TELEGRAM_NOT_LINKED', 'this wallet has no verified Telegram notification recipient', 409);
        return ok(await socialStore.setNotificationPrefs(telegramId, { settlementPush: body.settlementPush }, nowSec));
      }

      if (method === 'POST' && pathname === '/api/telegram/webhook') {
        const expectedSecret = String(env.A9_TG_WEBHOOK_SECRET || '').trim();
        if (!expectedSecret) {
          return err('WEBHOOK_NOT_CONFIGURED', 'telegram webhook secret is not configured', 503);
        }
        const providedSecret = extractHeader(headers, 'x-telegram-bot-api-secret-token');
        if (!timingSafeEqualStr(providedSecret, expectedSecret)) {
          return err('UNAUTHORIZED', 'invalid telegram webhook secret token', 401);
        }

        if (body?.update_id !== undefined && body?.update_id !== null) {
          const dedup = await claimWebhookUpdateOnce(body.update_id, nowSec);
          if (dedup.invalid) {
            return err('BAD_REQUEST', 'invalid telegram webhook update_id', 400);
          }
          if (!dedup.accepted) {
            if (dedup.inProgress) return err('IN_PROGRESS', 'Telegram update is still processing; retry later', 503);
            return ok({ handled: false, ignored: true, duplicate: true, updateId: Number(body.update_id) });
          }
          webhookClaim = dedup;
        }

        const msg = body?.message || body?.edited_message || null;
        if (!msg?.text || msg?.chat?.id === undefined || msg?.chat?.id === null) {
          webhookCompleted = true;
          return ok({ handled: false, ignored: true });
        }

        const cmdMatch = String(msg.text).trim().match(/^\/(start|status|market|team|profile|rules|help|vault|orders|trade|sell|history|fusion)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
        if (!cmdMatch) {
          webhookCompleted = true;
          return ok({ handled: false, ignored: true });
        }

        const command = cmdMatch[1].toLowerCase();
        const rawArg = String(cmdMatch[2] || '').trim().split(/\s+/)[0] || '';
        const chatId = String(msg.chat.id);
        const chatType = String(msg.chat.type || 'private').toLowerCase();
        const fromUserId = msg.from?.id ? String(msg.from.id) : null;
        const replyToMessageId = msg.message_id ?? null;
        const botHandle = String(env.A9_TG_BOT_HANDLE || 'A9_TonBot').replace(/^@/, '').trim() || 'A9_TonBot';
        const formal = isMainnetPrivate(env,msg.chat.type,botHandle);
        const addressee = String(msg.text).trim().split(/\s/)[0].split('@')[1];
        if ((shortcut(command) && !formal) || (formal && addressee && addressee.toLowerCase()!==botHandle.toLowerCase())) {
          webhookCompleted = true;
          return ok({ handled: false, ignored: true });
        }
        const entry = (label, payload, style = null) => ({
          text: label,
          ...(chatType === 'private' && /^https:\/\//.test(String(env.A9_PUBLIC_ORIGIN || ''))
            ? { web_app: { url: `${String(env.A9_PUBLIC_ORIGIN).replace(/\/+$/, '')}/?startapp=${encodeURIComponent(payload)}` } }
            : { url: `https://t.me/${botHandle}?startapp=${encodeURIComponent(payload)}` }),
          ...(style ? { style } : {}),
        });

        const isEn = /^en/i.test(String(msg.from?.language_code || ''));
        const blindShop = (presaleEngine?.chestRewardVersion ?? env.A9_CHEST_REWARD_VERSION) === 'blind-box-v3';
        const tBot = (zh, en) => (isEn ? en : zh);
        let replyText = '';
        let buttonText = null;
        let buttonUrl = null;
        let inlineKeyboard = null;
        let welcomePhoto = null;

        const safePayload = /^[A-Za-z0-9_-]{1,64}$/.test(rawArg) ? rawArg : null;
        if (command === 'start') {
          if (chatType === 'private' && fromUserId && socialStore && typeof socialStore.ensureDefaultNotificationPrefs === 'function') {
            try {
              await socialStore.ensureDefaultNotificationPrefs(fromUserId, nowSec);
            } catch {
              // ignore non-critical notification init error
            }
          }
          if (safePayload && fromUserId && socialStore && typeof socialStore.bindReferral === 'function') {
            const parsed = parseStartAppParam(safePayload);
            if (parsed?.referrerId) {
              try {
                await socialStore.bindReferral(fromUserId, parsed.referrerId, nowSec);
              } catch {
                // ignore self/cycle referral rejections
              }
            }
          }
        }
        const menu = formal ? mainnetMenu({entry,command,safePayload,isEn,blindShop,t9:t9Entry(env)})
          : testnetBotMenu({ env, botHandle, chatType, command, rawArg, isEn });
        if (menu) {
          ({ replyText, inlineKeyboard, welcomePhoto } = menu);
        } else if (command === 'start') {
          const isTestnet = String(env.A9_NETWORK || '').toLowerCase() === 'testnet';
          if (/^https:\/\//.test(String(env.A9_PUBLIC_ORIGIN || ''))) welcomePhoto = `${String(env.A9_PUBLIC_ORIGIN).replace(/\/+$/, '')}/assets/brand/bot-welcome.png`;
          replyText = isEn
            ? [
                isTestnet ? 'A9  /  Testnet' : 'A9',
                blindShop ? 'Price-Unlock Quest · Vault · Realms · Squad' : 'Price-Unlock Quest · Vault · Chest Mall · Squad',
                'Tap below to open the Mini App.',
              ].join('\n\n')
            : [
                isTestnet ? 'A9  /  测试网' : 'A9',
                blindShop ? '开启秘境 · 冲关 · 与战队同行' : '开宝箱 · 冲关 · 与战队同行',
                '点击下方，开始你的冒险。',
              ].join('\n\n');
          inlineKeyboard = [
            [entry(tBot('开始冒险', 'Open A9'), safePayload || 'round', 'danger')],
            [entry(blindShop ? tBot('秘境', 'Realms') : tBot('宝箱商城', 'Chest Mall'), 'market', 'primary'), entry(tBot('轮次冲关', 'Quest Round'), 'round', 'success')],
            [entry(tBot('我的战队', 'My Squad'), 'team'), entry(tBot('我的资产', 'My Vault'), 'profile')],
            [entry(tBot('用户指南', 'Rules & Guide'), 'rules'), { text: tBot('A9 官网', 'A9 Website'), url: 'https://a9.lat' }],
          ];
        } else if (command === 'status') {
          const ps = stateStore?.getProtocolState?.() || null;
          const rawCurId = ps?.currentRoundId;
          // 严格校验链上轮号：仅接受 [0, 0xffffffff] 范围内的整数或纯十进制数字字符串，缺失与非法值统一归为待核验
          let curId = null;
          if (typeof rawCurId === 'number') {
            if (Number.isSafeInteger(rawCurId) && rawCurId >= 0 && rawCurId <= 0xffffffff) curId = rawCurId;
          } else if (typeof rawCurId === 'string') {
            const trimmed = rawCurId.trim();
            if (/^\d+$/.test(trimmed)) {
              const parsed = Number(trimmed);
              if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff) curId = parsed;
            }
          }
          const item = curId !== null && curId > 0 ? stateStore?.getRound?.(curId) : null;
          const detail = item ? mapV15RoundDetail(curId, item.round, item.candles, nowSec, stateStore.getTiming()) : null;
          if (!ps?.dataAvailable || curId === null) {
            replyText = tBot(
              '当前链上轮次数据待核验（暂未连接到链上节点或轮次编号异常，绝不展示模拟数值）。请稍后再试或进入冲关页核验。',
              'On-chain round data is pending verification (chain RPC unavailable or invalid round ID; never shows mock values). Retry later or open the Quest status page.'
            );
            buttonText = tBot('查看轮次状态', 'View Round Status');
            buttonUrl = `https://t.me/${botHandle}?startapp=round`;
          } else if (curId === 0) {
            replyText = tBot(
              '已核验链上合约：首轮尚未开启。请等待官方开轮通知或进入冲关页查看规则。',
              'Verified on-chain: the first round has not opened yet. Check the Quest page for rules and launch updates.'
            );
            buttonText = tBot('查看轮次状态', 'View Round Status');
            buttonUrl = `https://t.me/${botHandle}?startapp=round`;
          } else if (!detail) {
            replyText = tBot(
              `第 ${curId} 关详情待核验（链上已开启，正在同步轮次详情，绝不展示模拟数值）。请稍后再试或进入冲关页核验。`,
              `Stage #${curId} details pending verification (round is open on-chain; syncing details, never shows mock values). Retry later or open the Quest status page.`
            );
            buttonText = tBot(`查看第 #${curId} 关状态`, `View Stage #${curId} Status`);
            buttonUrl = `https://t.me/${botHandle}?startapp=${encodeURIComponent(`round_${curId}`)}`;
          } else {
            // The compatibility mapper defaults missing totals and scores to zero.
            // A notification must distinguish absent data from a verified empty round.
            replyText = roundStatus(curId, {
              ...detail,
              totalAcceptedStakeRaw: item.round.totalStakeRaw,
              qualifiedCandles: ['SUCCEEDED', 'FAILED_PERMANENT'].includes(detail.state)
                ? item.round.qualifiedCandles : detail.qualifiedCandles,
            }, nowSec, isEn);
            buttonText = tBot(`查看第 #${curId} 关战报`, `View Stage #${curId} Report`);
            buttonUrl = `https://t.me/${botHandle}?startapp=${encodeURIComponent(`round_${curId}`)}`;
          }
        } else if (command === 'market') {
          const odds = (blindShop && presaleEngine?.catalog ? Object.values(presaleEngine.catalog) : BLIND_CHEST_TIERS).map(pack => {
            const bps = pack.blindRewards.reduce((n,r) =>
              n + (r.cards.some(c=>c.tier==='T5') ? r.weightBps : 0), 0);
            return (isEn ? pack.en.replace(/ Realm$/, '') : pack.zh.replace(/秘境$/, '')) + ' ' + bps/100 + '%';
          }).join(' · ');
          replyText = isEn
            ? [
                blindShop ? 'A9 Realms & Free Chests' : 'A9 Chest Mall & Free Chests',
                blindShop ? [
                  '1.99–99.99 GRAM each. Buy up to 10 of one tier with one 0.06 GRAM delivery fee.',
                  'Open one at a time in your Vault. A9 goes to your wallet and tradable Quest Cards go to your Vault.',
                  'T5 odds per new Realm\n' + odds,
                  'The 3% for Singularity includes the 1% jackpot. Review all odds before paying. Bring your own stake.',
                ].join('\n\n') : 'Each of the 6 paid chest tiers sends a fixed amount of A9 to your wallet. Fixed Quest Cards in your Vault give you entry capacity equal to twice that amount. You supply the A9 to stake. Check the conditions for the 5 free tiers.',
                'Verify live availability, pricing, and order receipts inside the Mini App.',
              ].join('\n\n')
            : [
                blindShop ? 'A9 秘境与免费宝箱' : 'A9 宝箱商城与免费宝箱',
                blindShop ? [
                  '秘境有 1.99、9.99、49.99、99.99 GRAM 四档。每单最多 10 个同档秘境，只收一次 0.06 GRAM 发货费。',
                  '到账后在「金库 → 我的秘境」逐个开启。A9 到钱包，可交易冲关卡进金库。',
                  '新版秘境每个开出 T5 的概率\n' + odds,
                  '奇点的 3% 已包含 1% 最高奖。购买前可查看保底和全部概率。冲关本金需自备。',
                ].join('\n\n') : '6 档付费宝箱的固定 A9 发到钱包，金库固定收到冲关卡，累计额度为到账 A9 的 2 倍。冲关本金需自备。另有 5 阶免费箱，开启条件见市场。',
                '实际开售状态、档位与订单小票请在小程序内核验。',
              ].join('\n\n');
          inlineKeyboard = [
            [entry(blindShop ? tBot('查看秘境与概率', 'View Realms & Odds') : tBot('打开宝箱商城', 'Open Chest Mall'), 'market', 'primary')],
            [entry(tBot('下轮预热', 'Next-Stage Warm-Up'), 'warmup'), entry(tBot('冲关', 'Quest'), 'round', 'success')],
          ];
        } else if (command === 'team') {
          replyText = isEn
            ? [
                'A9 Squad & Referral Rebates',
                'View round reports, join a squad, and track Quest Cards earned from referrals.',
                'Group binding and Founding Vault verification follow live server records.',
              ].join('\n\n')
            : [
                'A9 战队与推广返佣',
                '查看本轮战报、加入或管理战队，并查看好友购买商品或通关获得的冲关卡返佣。',
                '群绑定与创世金库核验状态以小程序服务端返回为准。',
              ].join('\n\n');
          inlineKeyboard = [
            [entry(tBot('进入我的战队', 'Open My Squad'), 'team', 'danger')],
            [entry(tBot('查看冲关战报', 'View Round Report'), 'round', 'success'), entry(blindShop ? tBot('秘境', 'Realms') : tBot('宝箱商城', 'Chest Mall'), 'market', 'primary')],
          ];
        } else if (command === 'profile') {
          replyText = isEn
            ? [
                'My Vault, Tickets & Claims',
                'Personal balances, StakeTickets, and claimable amounts are shown only after Telegram + wallet verification inside the Mini App.',
                'Tap below to open your Vault.',
              ].join('\n\n')
            : [
                '我的资产、凭证与领奖中心',
                '个人余额、StakeTicket 凭证与可领取金额仅在小程序完成身份与钱包验签后展示。',
                '点击下方按钮直接进入我的页面核验。',
              ].join('\n\n');
          inlineKeyboard = [
            [entry(tBot('打开我的资产', 'Open My Assets'), 'profile', 'danger')],
            [entry(tBot('金库领奖', 'Open Vault'), 'claim', 'success'), entry(tBot('用户指南', 'Rules & Guide'), 'rules')],
          ];
        } else if (command === 'rules') {
          replyText = isEn
            ? [
                'A9 Rules & Guide',
                ruleNotice(true, stateStore?.getTiming?.()),
                'Read full rules, fees, and on-chain verification inside the Mini App.',
              ].join('\n\n')
            : [
                'A9用户指南',
                ruleNotice(false, stateStore?.getTiming?.()),
                '完整规则、费用说明与链上合约验真请在小程序内查看。',
              ].join('\n\n');
          inlineKeyboard = [
            [entry(tBot('阅读用户指南', 'Read Rules & Guide'), 'rules', 'primary')],
            [entry(tBot('查看冲关', 'Open Quest'), 'round', 'success')],
          ];
        } else {
          replyText = isEn
            ? [
                'A9 Bot Commands & Safety Guide',
                '/start — Open main menu and bind referral attribution (Quest Card rebates)',
                '/status — Check round status, staking times and challenge progress',
                blindShop ? '/market — Open Realms and free task chests' : '/market — Open Chest Mall and free task chests',
                '/team — Open Squad and referral earnings',
                '/profile — Open my assets, tickets, and Vault',
                '/rules — Read rules and fee disclosures',
                '/help — Show all commands and safety boundaries',
                ruleNotice(true, stateStore?.getTiming?.()),
                'Create an order first. Delivery costs 0.06 GRAM. Eligible refunds normally deduct 0.03 GRAM. Unmatched payments require review.',
              ].join('\n')
            : [
                'A9 Bot 命令与安全指南',
                '/start — 打开主菜单并绑定邀请归因（好友购买商品或通关获冲关卡返佣）',
                '/status — 查看轮次、锁仓时间和冲价进度',
                blindShop ? '/market — 直达秘境与免费宝箱入口' : '/market — 直达宝箱商城与免费宝箱入口',
                '/team — 直达我的战队与推广返佣明细',
                '/profile — 直达我的资产、凭证与领奖中心',
                '/rules — 查看用户指南与费用说明',
                '/help — 查看全部命令与资金安全红线',
                ruleNotice(false, stateStore?.getTiming?.()),
                '请先下单。配送费 0.06 GRAM，符合退款条件时通常扣 0.03 GRAM 退回费，异常款项需核对。',
              ].join('\n');
          buttonText = tBot('阅读完整用户指南', 'Read Full Rules & Guide');
          buttonUrl = `https://t.me/${botHandle}?startapp=rules`;
        }

        if (!inlineKeyboard && buttonText && buttonUrl) {
          const target = new URL(buttonUrl);
          const payload = target.hostname === 't.me' && target.pathname.toLowerCase() === `/${botHandle.toLowerCase()}`
            ? target.searchParams.get('startapp') : null;
          if (payload) inlineKeyboard = [[entry(buttonText, payload)]];
        }
        if (formal && command==='market') inlineKeyboard.push([
          entry(tBot('买卡','Buy cards'),'a9_trade'),entry(tBot('卖卡','Sell cards'),'a9_sell'),entry(tBot('合成','Fusion'),'a9_fusion')]);
        if (formal && command==='profile') inlineKeyboard.push([
          entry(tBot('购买订单','Purchase orders'),'a9_orders'),entry(tBot('交易订单','Trade orders'),'a9_history')]);
        if (formal && command==='help') replyText += tBot(
          '\n/vault 金库 · /orders 购买订单 · /history 交易订单\n/trade 买卡 · /sell 卖卡 · /fusion 合成',
          '\n/vault Vault · /orders Purchases · /history Trades\n/trade Buy · /sell Sell · /fusion Fusion');
        const replySender =
          broadcaster && typeof broadcaster.sendBotReply === 'function'
            ? broadcaster
            : (env.A9_BOT_TOKEN
                ? new TelegramBroadcaster({ enabled: false, botToken: env.A9_BOT_TOKEN, botHandle })
                : null);
        const sendRes = replySender
          ? await replySender.sendBotReply({ chatId, text: replyText, photoUrl: welcomePhoto, buttonText, buttonUrl, replyToMessageId: command === 'start' ? null : replyToMessageId, inlineKeyboard })
          : { sent: false, reason: 'NO_BROADCASTER' };

        if (!sendRes?.sent) return err('TELEGRAM_DELIVERY_FAILED', 'Telegram reply failed; retry this update', 503);
        webhookCompleted = true;

        return ok({
          handled: true,
          command,
          lang: isEn ? 'en' : 'zh',
          chatId,
          replied: Boolean(sendRes?.sent),
          sendReason: sendRes?.reason || null,
          replyText,
          buttonText,
          buttonUrl,
          inlineKeyboard,
        });
      }

      if (method === 'POST' && pathname.startsWith('/api/auth/')) {
        if (!browserOrigin) return err('ORIGIN_FORBIDDEN', 'request origin is not allowed', 403);
        const domain = new URL(browserOrigin).host;
        const network = expectedChainId(env);
        const iframe = body?.transport === 'bearer';
        const bearer = bearerValue(headers);
        const oldSession = iframe ? bearer : cookieValue(headers, SESSION_COOKIE);
        if (pathname === '/api/auth/logout') {
          const session = oldSession && network ? await walletSessions.get(oldSession, network, nowSec) : null;
          const changed = await walletSessions.revoke(oldSession, nowSec);
          // A concurrent logout is idempotent. Never acknowledge an active session
          // if the store did not confirm the write and it is still present.
          if (session && !changed && await walletSessions.get(oldSession, network, nowSec)) {
            return err('LOGOUT_UNCONFIRMED', 'Sign-out could not be confirmed', 503);
          }
          await auditLog.record({
            action: 'auth.logout', path: pathname, method, statusCode: 200,
            actorHint: session?.walletKey || null, clientIp: clientIpFromHeaders(headers), createdAt: nowSec,
            detail: { walletKey: session?.walletKey || null, network, sessionScope: iframe ? 'bearer' : 'current' },
          });
          return { ...ok({ revoked: true, transport: iframe ? 'bearer' : 'cookie' }), cookies: iframe ? [] : [authCookie(SESSION_COOKIE, '', 0), authCookie(ATTEMPT_COOKIE, '', 0), authCookie(REFERRAL_COOKIE, '', 0)] };
        }
        if (pathname === '/api/auth/logout-all') {
          const cleared = iframe ? [] : [authCookie(SESSION_COOKIE, '', 0), authCookie(ATTEMPT_COOKIE, '', 0), authCookie(REFERRAL_COOKIE, '', 0)];
          if (!network) return err('AUTH_NETWORK_NOT_CONFIGURED', 'wallet proof network is not configured', 503);
          const session = oldSession ? await walletSessions.get(oldSession, network, nowSec) : null;
          // 重复退出必须是可理解的成功态，而不是 401：客户端清理逻辑不该因此报错。
          if (!session) return { ...ok({ revoked: 0, alreadyLoggedOut: true }), cookies: cleared };
          const revoked = await walletSessions.revokeAll(session.walletKey, network, nowSec);
          const audit = await auditLog.record({
            action: 'auth.logout_all', path: pathname, method, statusCode: 200,
            actorHint: addressKey(session.walletKey), clientIp: clientIpFromHeaders(headers), createdAt: nowSec,
            detail: { walletKey: session.walletKey, network, revokedCount: revoked, sessionScope: 'all' },
          });
          return { ...ok({ revoked, alreadyLoggedOut: false, audit: audit.ok ? 'recorded' : audit.code }), cookies: cleared };
        }
        if (!network) return err('AUTH_NETWORK_NOT_CONFIGURED', 'wallet proof network is not configured', 503);
        if (!allowedProofDomains(env).includes(domain)) return err('ORIGIN_FORBIDDEN', 'wallet proof domain is not allowed', 403);
        // iframe 无 Cookie：一次性 attempt 令牌由前端内存生成并随 payload/verify 请求显式携带。
        // 顶层浏览器继续只使用 __Host-a9_attempt HttpOnly Cookie，流程完全兼容。
        const cookieAttempt = cookieValue(headers, ATTEMPT_COOKIE);
        const bodyAttempt = isValidAttemptToken(body?.attempt) ? body.attempt : null;
        const attempt = iframe ? bodyAttempt : (cookieAttempt || bodyAttempt);
        if (iframe && !bodyAttempt) return err('ATTESTATION_REQUIRED', 'iframe attempt token is required', 400);
        if (pathname === '/api/auth/ton-proof/payload') {
          const { payload, browserToken, expiresAt } = await walletSessions.issue(attempt, domain, network, nowSec);
          return iframe
            ? ok({ payload, expiresAt, attemptToken: browserToken, transport: 'bearer' })
            : { ...ok({ payload, expiresAt }), cookies: [authCookie(ATTEMPT_COOKIE, browserToken, LOGIN_TTL)] };
        }
        if (pathname === '/api/auth/ton-proof/verify') {
          const address = normalizeTonAddress(body?.address);
          const proof = body?.proof;
          if (!address || !proof?.payload || (body?.purpose && body.purpose !== 'bind')) return err('BAD_REQUEST', 'address and ton_proof are required', 400);
          const challenge = await walletSessions.challenge(proof.payload, attempt, domain, network, nowSec);
          if (!challenge) return err('PROOF_INVALID', 'challenge is invalid, expired or already used', 400);
          const verified = await verifyTonProof({
            address: body.address, network: body.network, publicKey: body.publicKey || null,
            proof: { ...proof, state_init: proof.state_init || body.walletStateInit || null },
            expectedNetwork: network, allowedDomains: [domain],
            chainPublicKeyResolver: publicKeyResolver, walletStateResolver, nowSec,
          });
          // D-13：普通浏览器（无 Telegram 身份）只拿到钱包/Bearer 会话；mini 支付渠道额外要求
          // 经 A9_BOT_TOKEN 验签的 Telegram 身份绑定。initData 由 Mini App 在 ton-proof 登录时透传
          // （body.telegramInitData 主字段；body.initData / Authorization: tma / X-Telegram-Init-Data 兼容）。
          // 未提供 initData 时登录仍成功（只读查询/网页通知绑定不受影响），但 mini 新支付会被拒绝。
          const rawTelegramInitData = String(
            body?.telegramInitData ?? body?.initData ?? extractInitData(headers) ?? '',
          ).trim();
          let telegramIdentity = null;
          if (rawTelegramInitData) {
            try {
              telegramIdentity = await verifyTelegramInitData(rawTelegramInitData, env.A9_BOT_TOKEN, { nowSec });
            } catch {
              return err(
                'TELEGRAM_INIT_DATA_INVALID',
                'Telegram initData 验签失败或已过期，请从 Telegram 内重新打开后再试',
                401,
              );
            }
            try {
              // 钱包↔Telegram 绑定不可变；同一钱包已绑定其他 Telegram 账号时直接拒绝本次登录。
              if (env.A9_PUBLIC_READ_ONLY === '1') {
                // Existing Telegram sign-ins only. No new binding or wallet migration during the hold.
                const linked = await dbHandle.prepare('SELECT 1 AS ok FROM wallet_bindings WHERE tg_user_id=? AND wallet_key=? AND pending_wallet_key IS NULL')
                  .bind(String(telegramIdentity.telegramUserId), addressKey(address)).first();
                if (!linked?.ok) return err('TELEGRAM_LINK_REQUIRED', 'Use an existing linked account or sign in on a9.lat', 403);
              } else {
                await identityStore.linkTelegramRecipient(telegramIdentity.telegramUserId, address, nowSec);
              }
            } catch (error) {
              if (error instanceof AuthError && error.code === 'TELEGRAM_LINK_CONFLICT') {
                return err('TELEGRAM_LINK_CONFLICT', '该钱包已绑定其他 Telegram 账号，无法通过当前 Telegram 身份验证', 409);
              }
              throw error;
            }
          }
          const telegramBound = Boolean(telegramIdentity);
          const wallet = { accountId: address, walletKey: address, walletAddress: address, network };
          const referralCode = await getReferralCode(wallet);
          const login = await walletSessions.login(challenge, body.address, nowSec, iframe ? null : oldSession,
            iframe
              ? { purpose: 'bearer', ttlSec: BEARER_TTL, tgUserId: telegramIdentity?.telegramUserId || null }
              : { purpose: 'cookie', tgUserId: telegramIdentity?.telegramUserId || null });
          if (!login) return err('PROOF_INVALID', 'challenge has already been used', 400);
          return iframe
            ? ok({ ...wallet, referralCode, keySource: verified.keySource, bearerToken: login.sessionToken, expiresAt: login.expiresAt, transport: 'bearer',
                telegramBound, ...(telegramBound ? { telegramUserId: telegramIdentity.telegramUserId } : {}) })
            : { ...ok({ ...wallet, referralCode, keySource: verified.keySource,
                telegramBound, ...(telegramBound ? { telegramUserId: telegramIdentity.telegramUserId } : {}) }),
              cookies: [authCookie(SESSION_COOKIE, login.sessionToken, SESSION_TTL)] };
        }
      }

      // On-chain data is public. Private balances and team information require the matching wallet session.
      const userMatch = method === 'GET' && pathname.match(/^\/api\/user\/(.+)$/);
      if (userMatch) {
        const wallet = safeDecodeParam(userMatch[1], 'wallet');
        const envName = String(env.A9_ENVIRONMENT || '').trim().toLowerCase();
        const netName = String(env.A9_NETWORK || '').trim().toLowerCase();
        const strictWalletCheck =
          Boolean(String(env.TONCENTER_API_BASE || '').trim()) ||
          envName === 'production' ||
          envName === 'candidate' ||
          netName === 'mainnet';
        if (strictWalletCheck && !normalizeTonAddress(wallet)) {
          return err('BAD_REQUEST', 'invalid TON wallet address', 400);
        }
        const view = query.view;
        if (view !== undefined && view !== 'balance' && view !== 'tickets') {
          return err('BAD_REQUEST', 'unsupported wallet view', 400);
        }
        const range = resolveTicketRoundRange(query, stateStore);
        if (range.error) return err('BAD_REQUEST', range.error, 400);
        // Session-bound views never fall back to the anonymous legacy response.
        if (view) {
          const parsed = parseTonAddress(wallet);
          if (!parsed || (env.A9_NETWORK === 'mainnet' && parsed.testOnly))
            return err('BAD_REQUEST', 'invalid wallet for network', 400);
          await walletAccount(wallet);
        }
        let onchain = { jettonWallet: null, a9BalanceRaw: null, balanceAvailable: false, tickets: [], ticketsAvailable: false, onchainAvailable: false };
        if (userReader) {
          try {
            const read = await userReader(wallet, {
              ...(view && query.fresh === '1' ? {fresh:true} : {}),
              fromRound: range.fromRound,
              toRound: range.toRound,
              roundIds: range.roundIds,
            });
            if (read && typeof read === 'object') onchain = read;
          } catch (_) {
            // 链上查询异常时保留 null 与不可用标记，绝不返回余额 0（P0-G）。
          }
        }
        const psForPreview = stateStore?.getProtocolState?.() || null;
        const timingForPreview = stateStore?.getTiming?.() || {};
        // Without a known round, an empty scan is not evidence of an empty vault.
        // Keep any wallet balance that was read independently.
        const currentKnown = psForPreview?.dataAvailable !== false &&
          Number.isInteger(psForPreview?.currentRoundId) && psForPreview.currentRoundId >= 0 &&
          psForPreview.currentRoundId <= 0xffffffff;
        if (!currentKnown && !range.roundIds.length) {
          onchain = { ...onchain, ticketsAvailable:false, onchainAvailable:false };
        }
        let totalsKnown = onchain.ticketsAvailable === true && Array.isArray(onchain.tickets);
        let totalClaimableRaw = 0n;
        let totalLockedRaw = 0n;
        const enrichedTickets = Array.isArray(onchain.tickets)
          ? onchain.tickets.map((t) => {
              const roundItem = t && stateStore?.getRound?.(t.roundId);
              const round = roundItem?.round;
              const isV174Ticket = Boolean(
                t && (t.protocolLayout === 'v17.4-10' || usesPoolSchedule(t.protocolVersion) || usesPoolSchedule(env.A9_PROTOCOL_VERSION)),
              );
              if (isV174Ticket) {
                try {
                  const rcRaw = normalizeTonAddress(t.rc || env.A9_ROUND_CONTROLLER_ADDRESS);
                  const ownerRaw = normalizeTonAddress(t.owner || wallet);
                  const tuple = [
                    rcRaw, ownerRaw, t.roundId, t.amountRaw, t.earlyAmountRaw, t.lateAmountRaw,
                    t.principalDone, t.rewardClaimedRaw, t.exited, t.pending,
                  ];
                  const decoded = decodeTicket(tuple);
                  const view = evaluateV174TicketView({
                    protocolVersion: env.A9_PROTOCOL_VERSION === 'v17.5' ? 'v17.5' : 'v17.4-c',
                    decoded,
                    tuple,
                    ticketAddress: t.ticketAddress,
                    round,
                    timing: timingForPreview?.stakeDurationSeconds ? timingForPreview : null,
                    nowSec,
                    controller: rcRaw,
                    network: String(env.A9_NETWORK || 'testnet').toLowerCase(),
                  });
                  if (view.state === 'unknown') throw new Error(view.reason || 'V174_TICKET_UNKNOWN');
                  if (view.state === 'pending') {
                    return {
                      ...t,
                      roundState: view.roundState,
                      canClaim: false,
                      canEarlyExit: false,
                      actionableClaimRaw: '0',
                      claimablePrincipalRaw: null,
                      claimableRewardRaw: null,
                      claimableTotalRaw: null,
                      lockedRemainingRaw: view.lockedRemainingRaw ?? '0',
                      pendingAmountRaw: null,
                      actualPrincipalReceivedRaw: null,
                      actualRewardReceivedRaw: null,
                      rewardReceiptStatus: 'AWAITING_WALLET_RECEIPT',
                    };
                  }
                  const claimable = BigInt(view.claimableRaw ?? '0');
                  const lockedRem = BigInt(view.lockedRemainingRaw ?? '0');
                  if (view.canClaim) totalClaimableRaw += claimable;
                  totalLockedRaw += lockedRem;
                  const noSettledReward = BigInt(t.rewardClaimedRaw || '0') === 0n && !t.pending;
                  return {
                    ...t,
                    roundState: view.roundState,
                    canClaim: view.canClaim,
                    canEarlyExit: view.canEarlyExit,
                    earlyExitRefundRaw: view.earlyExitRefundRaw ?? '0',
                    earlyExitBurnRaw: view.earlyExitBurnRaw ?? '0',
                    claimablePrincipalRaw: view.principalRaw ?? '0',
                    claimableRewardRaw: view.rewardRaw ?? '0',
                    claimableTotalRaw: view.claimableRaw ?? '0',
                    totalRewardRaw: view.totalRewardRaw ?? '0',
                    immediateRewardRaw: view.immediateRaw ?? '0',
                    lockedRemainingRaw: lockedRem.toString(),
                    actionableClaimRaw: view.canClaim ? claimable.toString() : '0',
                    pendingAmountRaw: '0',
                    actualPrincipalReceivedRaw: null,
                    actualRewardReceivedRaw: noSettledReward ? '0' : null,
                    rewardReceiptStatus: noSettledReward ? 'NO_REWARD_SETTLED' : 'AWAITING_WALLET_RECEIPT',
                  };
                } catch {
                  totalsKnown = false;
                  return { ...t, roundState: 'UNKNOWN', canClaim: false, canEarlyExit: false, actionableClaimRaw: null,
                    rewardClaimedRaw: t?.rewardClaimedRaw ?? null, claimableTotalRaw: null, claimablePrincipalRaw: null,
                    claimableRewardRaw: null, lockedRemainingRaw: null, pendingAmountRaw: null,
                    actualPrincipalReceivedRaw: null, actualRewardReceivedRaw: null, rewardReceiptStatus: 'AWAITING_WALLET_RECEIPT' };
                }
              }
              // Pending previews keep vesting and cannot tell us what was submitted.
              const valid = hasClaimInputs(t, round, nowSec);
              const preview = computeTicketClaimPreview(t, valid ? round : null, psForPreview, nowSec, timingForPreview);
              if (!valid || preview.roundState === 'UNKNOWN') {
                totalsKnown = false;
                return { ...t, ...preview, canClaim: false, canEarlyExit: false, actionableClaimRaw: null,
                  lockedClaimedRaw: t?.lockedClaimedRaw ?? null, settledQuotaTotalRaw: null, settledLockedQuotaRaw: null,
                  totalRewardRaw: null, immediateRewardRaw: null, immediateClaimedRaw: null,
                  claimableTotalRaw: null, claimablePrincipalRaw: null, claimableRewardRaw: null,
                  lockedRemainingRaw: null, pendingAmountRaw: null, actualPrincipalReceivedRaw: null,
                  actualRewardReceivedRaw: null, rewardReceiptStatus: 'AWAITING_WALLET_RECEIPT' };
              }
              const canClaim = !t.pending && preview.canClaim === true;
              if (canClaim) totalClaimableRaw += BigInt(preview.claimableTotalRaw);
              totalLockedRaw += BigInt(preview.lockedRemainingRaw);
              return { ...t, ...preview, canClaim,
                actionableClaimRaw: canClaim ? preview.claimableTotalRaw : '0',
                pendingAmountRaw: t.pending === false ? '0' : null,
                actualPrincipalReceivedRaw: null, // Ticket state alone never proves a wallet credit.
              };
            })
          : [];
        if (view) {
          // Project after ticket enrichment. The existing cache stores only the original chain read.
          const base = {
            walletAddress: wallet,
            privateDataVisible: true,
            balanceAvailable: onchain.balanceAvailable === true,
            a9BalanceRaw: onchain.a9BalanceRaw ?? null,
            ticketsAvailable: onchain.ticketsAvailable === true && Array.isArray(onchain.tickets),
          };
          const gramNano = onchain.gramBalanceAvailable === true && typeof onchain.gramNano === 'string' &&
            /^(0|[1-9]\d*)$/.test(onchain.gramNano) ? onchain.gramNano : null;
          if (view === 'balance') return ok({
            ...base,
            gramNano,
            gramBalanceAvailable: gramNano !== null,
            // The vault dial consumes only these reward fields.
            tickets: enrichedTickets.map(({roundState,exited,pending,rewardClaimedRaw,claimableRewardRaw,lockedRemainingRaw}) =>
              ({roundState,exited,pending,rewardClaimedRaw,claimableRewardRaw,lockedRemainingRaw})),
            claimableRaw: totalsKnown ? totalClaimableRaw.toString() : null,
            lockedRaw: totalsKnown ? totalLockedRaw.toString() : null,
          });
          // Include the identity and quote inputs checked again by the review UI.
          const fields = [
            'roundId','roundState','amountRaw','owner','rc','protocolVersion','ticketAddress','ticketAddressRaw',
            'pending','exited','principalDone','rewardClaimedRaw','canEarlyExit','earlyExitRefundRaw','earlyExitBurnRaw',
            'canClaim','claimablePrincipalRaw','claimableRewardRaw','claimableTotalRaw','actionableClaimRaw','lockedRemainingRaw',
          ];
          return ok({
            ...base,
            protocolVersion: onchain.protocolVersion,
            jettonWallet: onchain.jettonWallet ?? null,
            tickets: enrichedTickets.map(ticket => Object.fromEntries(
              fields.filter(key => Object.hasOwn(ticket,key)).map(key => [key,ticket[key]]))),
            ticketRange: {
              fromRound: range.fromRound, toRound: range.toRound,
              currentRoundId: currentKnown ? range.currentRoundId : null,
            },
          });
        }
        let owner = false;
        let viewerKey = null;
        try {
          const verifiedWallet = await walletAccount(wallet);
          owner = true;
          viewerKey = verifiedWallet.binding.walletKey;
        } catch (_) {
          owner = false;
        }
        // Only start private reads after verifying ownership. The captain
        // check below depends on the actual team and authenticated viewer.
        const [promo, presaleQuota, rawTeam] = owner ? await Promise.all([
          promoEngine ? promoEngine.getBalance(wallet) : null,
          presaleEngine ? presaleEngine.getQuota(wallet, nowSec) : null,
          socialStore ? socialStore.getTeamByWallet(wallet) : null,
        ]) : [null, null, null];
        let captainBonusStatus = null;
        if (
          rawTeam &&
          viewerKey &&
          addressKey(rawTeam.captainWallet) === viewerKey &&
          chestEngine &&
          typeof chestEngine.getCaptainFoundingBonusStatus === 'function'
        ) {
          try {
            captainBonusStatus = await chestEngine.getCaptainFoundingBonusStatus({
              teamId: rawTeam.teamId,
              captainWallet: rawTeam.captainWallet,
            });
          } catch (_) {
            captainBonusStatus = null;
          }
        }
        const team = sanitizeTeamView(rawTeam, viewerKey, captainBonusStatus);
        // Native balance is exposed only by the authenticated balance projection.
        const {gramNano, gramBalanceAvailable, ...legacyPortfolio} = onchain;
        return ok({
          walletAddress: wallet,
          ...legacyPortfolio,
          tickets: enrichedTickets,
          claimableRaw: totalsKnown ? totalClaimableRaw.toString() : null,
          lockedRaw: totalsKnown ? totalLockedRaw.toString() : null,
          ticketRange: {
            fromRound: range.fromRound,
            toRound: range.toRound,
            currentRoundId: currentKnown ? range.currentRoundId : null,
          },
          promo,
          presaleQuota,
          team,
          privateDataVisible: owner,
        });
      }

      if (method === 'GET' && pathname === '/api/cards/chain-activity') {
        const identity = await auth.wallet();
        if (!env.TONCENTER_API_BASE || !env.A9_ROUND_CONTROLLER_ADDRESS) {
          return err('ACTIVITY_UNAVAILABLE', 'Chain activity is unavailable', 503);
        }
        try {
          const tc = new TonCenterClient({
            apiBase: env.TONCENTER_API_BASE,
            v3ApiBase: env.TONCENTER_V3_API_BASE || null,
            apiKey: env.TONCENTER_API_KEY || '',
            testnet: String(env.A9_NETWORK || '').toLowerCase() === 'testnet',
            maxRetries: 1,
            timeoutMs: 5000,
          });
          const page = await readVaultChainActivity(tc, env.A9_ROUND_CONTROLLER_ADDRESS, identity.walletAddress, query.cursor || null);
          return ok(query.view === 'ledger' ? chainLedger(page, identity.walletKey) : page);
        } catch (error) {
          if (error instanceof TypeError) return err('BAD_REQUEST', 'Invalid chain activity query', 400);
          throw error;
        }
      }

      if (method === 'GET' && pathname === '/api/cards/activity') {
        const identity = await auth.wallet();
        if (!dbHandle) return err('ACTIVITY_UNAVAILABLE', 'Activity records are unavailable', 503);
        try {
          return ok(await readVaultActivity(dbHandle, {
            ledger: query.view === 'ledger',
            network: identity.network === '-239' ? 'mainnet' : identity.network === '-3' ? 'testnet' : null,
            accountId: identity.accountId,
            walletKey: identity.walletKey,
            category: query.category || 'all',
            cursor: query.cursor || null,
            limit: query.limit || 20,
          }));
        } catch (error) {
          if (error instanceof TypeError) return err('BAD_REQUEST', 'Invalid activity query', 400);
          throw error;
        }
      }

      if(pathname==='/api/t9/rewards/link')return approveT9(routeCtx,dbHandle);
      if(env.A9_T9_ACCOUNT_ONLY==='1'&&pathname.startsWith('/api/t9/rewards/'))return err('PAUSED','奖励未开放',503);
      if(pathname==='/api/t9/rewards/mine')return myStarter(routeCtx,dbHandle);
      // Mainnet claims and signed certificates stay on the private T9Authority binding.
      if(env.A9_NETWORK==='mainnet'&&pathname.startsWith('/api/t9/rewards/'))return err('CONSENT','请在 T9 核对奖励',403);
      const rewardReply=await handleT9Reward(routeCtx,dbHandle);
      if(rewardReply)return rewardReply;
      const chestPresaleRes = await handleChestPresaleRoutes(routeCtx);
      if (chestPresaleRes) return chestPresaleRes;
      const socialPredRes = await handleSocialPredictionRoutes(routeCtx);
      if (socialPredRes) return socialPredRes;
      const adminRes = await handleAdminRoutes(routeCtx);
      if (adminRes) return adminRes;
      // Plan 3: Dynamic OG / Story PNG raster image (/c/img/:type/:id.png)
      const ogPngMatch = method === 'GET' && pathname.match(/^\/c\/img\/(round|burn|proof|bet|chest)\/([^/]+)\.png$/);
      if (ogPngMatch) {
        const [, type, id] = ogPngMatch;
        const ratio = query.ratio === '9x16' ? '9x16' : '16x9';
        if (type === 'chest') {
          const chest = chestEngine ? await chestEngine.getChest(id) : null;
          const rewardStr = chest ? formatExactA9FromRaw(chest.source === 'SHOP_BOOST' ? (BigInt(chest.baseA9Raw) + BigInt(chest.boostA9Raw)).toString() : chest.baseA9Raw) : null;
          const pngBytes = await renderOgCardPng({
            type: 'chest',
            roundId: null,
            hasData: Boolean(chest),
            state: chest ? `${chest.currentAssists}/${chest.requiredAssists} ASSISTS` : 'CHEST ASSIST',
            qualified: chest ? chest.currentAssists : null,
            totalSlots: chest ? chest.requiredAssists : 2,
            targetUsd: chest ? `${chest.labelEn}` : 'A9 CHEST',
            budgetA9: rewardStr,
            ratio,
          });
          return { status: 200, contentType: 'image/png', rawBody: pngBytes };
        }
        const parsedId = Number(id);
        const curId = Number(stateStore.getProtocolState()?.currentRoundId || 0);
        const rId = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : (curId > 0 ? curId : null);
        const item = rId ? stateStore.getRound(rId) : null;
        const detail = item ? mapV15RoundDetail(rId, item.round, item.candles, nowSec, stateStore.getTiming()) : null;
        const pngBytes = await renderOgCardPng({
          type,
          roundId: rId,
          hasData: Boolean(detail),
          state: detail?.state || 'UNVERIFIED',
          qualified: detail ? detail.qualifiedCandles : null,
          totalSlots: detail?.candleCount || 12,
          targetUsd: targetPrice(detail?.targetPriceUsdE8, '--'),
          budgetA9: exactAmount(detail?.rewardBudgetRaw),
          ratio,
        });
        return { status: 200, contentType: 'image/png', rawBody: pngBytes };
      }

      // Backward-compatible SVG card (/c/img/:type/:id.svg)
      const ogImgMatch = method === 'GET' && pathname.match(/^\/c\/img\/(round|burn|proof|bet|chest)\/([^/]+)\.svg$/);
      if (ogImgMatch) {
        const [, type, id] = ogImgMatch;
        if (type === 'chest') {
          const chest = chestEngine ? await chestEngine.getChest(id) : null;
          const rewardStr = chest ? formatExactA9FromRaw(chest.source === 'SHOP_BOOST' ? (BigInt(chest.baseA9Raw) + BigInt(chest.boostA9Raw)).toString() : chest.baseA9Raw) : null;
          const svg = renderOgCardSvg({
            type: 'chest',
            roundId: null,
            hasData: Boolean(chest),
            state: chest ? `${chest.currentAssists}/${chest.requiredAssists} ASSISTS` : 'CHEST ASSIST',
            qualified: chest ? chest.currentAssists : null,
            totalSlots: chest ? chest.requiredAssists : 2,
            targetUsd: chest ? `${chest.labelEn}` : 'A9 CHEST',
            budgetA9: rewardStr,
          });
          return { status: 200, contentType: 'image/svg+xml; charset=utf-8', rawBody: svg };
        }
        const parsedId = Number(id);
        const curId = Number(stateStore.getProtocolState()?.currentRoundId || 0);
        const rId = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : (curId > 0 ? curId : null);
        const item = rId ? stateStore.getRound(rId) : null;
        const detail = item ? mapV15RoundDetail(rId, item.round, item.candles, nowSec, stateStore.getTiming()) : null;
        const svg = renderOgCardSvg({
          type,
          roundId: rId,
          hasData: Boolean(detail),
          state: detail?.state || 'UNVERIFIED',
          qualified: detail ? detail.qualifiedCandles : null,
          totalSlots: detail?.candleCount || 12,
          targetUsd: targetPrice(detail?.targetPriceUsdE8, '—'),
          budgetA9: exactAmount(detail?.rewardBudgetRaw),
        });
        return { status: 200, contentType: 'image/svg+xml; charset=utf-8', rawBody: svg };
      }

      const ogPageMatch = method === 'GET' && pathname.match(/^\/c\/(round|burn|proof|bet|chest)\/([^/]+)$/);
      if (ogPageMatch) {
        const [, type, id] = ogPageMatch;
        const imgBase = (env.A9_API_ORIGIN || origin || env.A9_PUBLIC_ORIGIN || '').replace(/\/+$/, '');
        const ref = String(query.ref ?? '').replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 128);
        if (type === 'chest') {
          const chest = chestEngine ? await chestEngine.getChest(id) : null;
          const title = chest ? `A9 · ${chest.labelEn}` : 'A9 · Chest assist';
          const description = chest
            ? `${chest.currentAssists}/${chest.requiredAssists} friends have helped. Open A9 to view this chest.`
            : 'Open A9 to check this chest and see how you can help.';
          const html = renderOgLandingHtml({
            type: 'chest',
            id,
            title,
            description,
            imageUrl: `${imgBase}/c/img/chest/${encodeURIComponent(id)}.png`,
            tgDeepLink: ogWebEntry(type, id, ref, env),
            width: 1200,
            height: 630,
          });
          return { status: 200, contentType: 'text/html; charset=utf-8', rawBody: html };
        }
        const parsedId = Number(id);
        const curId = Number(stateStore.getProtocolState()?.currentRoundId || 0);
        const rId = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : (curId > 0 ? curId : null);
        const item = rId ? stateStore.getRound(rId) : null;
        const detail = item ? mapV15RoundDetail(rId, item.round, item.candles, nowSec, stateStore.getTiming()) : null;
        const budgetA9 = exactAmount(detail?.rewardBudgetRaw);
        const roundLabel = rId ? `Stage ${rId} report` : 'Quest report';
        // 无真实链上数据源时，绝不输出硬编码的固定奖池数字（P0-G）。
        const description = detail
          ? `${detail.qualifiedCandles ?? '—'}/${detail.candleCount || 12} qualified hours${budgetA9 ? ` · ${budgetA9} A9 pool` : ''}. View the public report.`
          : 'Round data pending verification. Open A9 to view the report.';
        const html = renderOgLandingHtml({
          type,
          id,
          title: `A9 · ${roundLabel}`,
          description,
          imageUrl: `${imgBase}/c/img/${type}/${encodeURIComponent(id)}.png`,
          tgDeepLink: ogWebEntry(type, id, ref, env),
          width: 1200,
          height: 630,
        });
        return { status: 200, contentType: 'text/html; charset=utf-8', rawBody: html };
      }

      const questCardsRes = await handleQuestCardsRoutes(routeCtx);
      if (questCardsRes) return questCardsRes;

      return err('NOT_FOUND', `route not found: ${method} ${pathname}`, 404);
    } catch (e) {
      if (e instanceof BadRequestError) return err(e.code, e.message, e.status || 400);
      if (e instanceof AuthError) return err(e.code, e.message, e.status || 401);
      if (e instanceof BudgetError) {
        const st = e.code === 'PROMO_BUDGET_EXHAUSTED' ? 503 : 400;
        return err(e.code, st === 503 ? sanitizePublicErrorMessage(e.code, e.message) : e.message, st);
      }
      if (e instanceof SocialError) return err(e.code, e.message, e.code === 'NOT_CAPTAIN' ? 403 : 400);
      if (e instanceof ChestError) {
        const st = e.status || (e.code === 'FORBIDDEN' ? 403 : (e.code === 'CONCURRENT_OPEN' ? 409 : (e.code === 'MIGRATION_0017_REQUIRED' ? 503 : 400)));
        return err(e.code, st >= 500 ? sanitizePublicErrorMessage(e.code, e.message) : e.message, st);
      }
      if (e instanceof QuestCardError) {
        const st = e.status || 400;
        const result = err(e.code, st >= 500 ? sanitizePublicErrorMessage(e.code, e.message) : e.message, st);
        if (e.code === 'ONCHAIN_TX_PENDING' && ['ACK_PENDING', 'REJECTED'].includes(e.proofStatus)) {
          result.body.error.proofStatus = e.proofStatus;
        }
        return result;
      }
      if (e instanceof PredictionConfigError) {
        return err(e.code, e.message, 400);
      }
      if (e instanceof GrowthError && e.code === 'MIGRATION_0017_REQUIRED') {
        return err(e.code, sanitizePublicErrorMessage(e.code, e.message), 503);
      }
      if (e instanceof PresaleError && ['PAYOUT_RUNNER_OFFLINE', 'BUDGET_LEDGER_REQUIRED', 'HOT_WALLET_LOW_INVENTORY', 'PROMO_WALLET_LOW_INVENTORY', 'CARD_INVENTORY_RECONCILIATION_REQUIRED', 'CARD_SUPPLY_EXHAUSTED', 'INVENTORY_SNAPSHOT_UNAVAILABLE', 'INVENTORY_SNAPSHOT_STALE', 'INVENTORY_SNAPSHOT_MISMATCH', 'MIGRATION_0017_REQUIRED', 'MIGRATION_0018_REQUIRED', 'MIGRATION_0028_REQUIRED', 'MIGRATION_0038_REQUIRED'].includes(e.code)) {
        return err(e.code, sanitizePublicErrorMessage(e.code, e.message), 503);
      }
      // 幂等键冲突 -> 409（同一意图换了业务参数）；新单超出未支付上限 -> 429（可重试，读原订单）。
      // 两个错误码保持不变，避免旧客户端映射失效。
      if (e instanceof PresaleError && (e.code === 'SKU_NOT_OPEN' || e.code === 'OPEN_MODE_NOT_OPEN')) {
        return err(e.code, e.message, 403);
      }
      if (e instanceof PresaleError && (e.code === 'DIRECT_ORDER_UNRESOLVED' || e.code === 'IDEMPOTENCY_CONFLICT' || e.code === 'PAYOUT_CONFLICT')) return err(e.code, e.message, 409);
      if (e instanceof PresaleError && e.code === 'PENDING_ORDER_LIMIT') {
        return err(e.code, 'too many unpaid orders for this wallet; finish or wait for expiry', 429);
      }
      if (e instanceof PromoError || e instanceof PresaleError || e instanceof GrowthError || e instanceof V17RewardError) {
        return err(e.code, e.message, 400);
      }
      console.error('[a9-api] unhandled internal error');
      return err('INTERNAL_ERROR', 'internal server error', 500);
    } finally {
      if (webhookClaim) {
        try {
          if (webhookCompleted) {
            if (dbHandle) await dbHandle.prepare(`INSERT OR IGNORE INTO telegram_webhook_updates(update_id,received_at)
              SELECT ?,? WHERE EXISTS(SELECT 1 FROM runner_leases WHERE lease_key=? AND owner_id=?)`)
              .bind(webhookClaim.id, nowSec, webhookClaim.lease.key, webhookClaim.lease.owner).run();
            else memWebhookUpdates.add(webhookClaim.id);
          }
        } finally { await releaseDeliveryLease(dbHandle, webhookClaim.lease); }
      }
    }
  };
  return async function auditedRequest(request) {
    let result = await handleRequest(request);
    const { pathname, method, headers = {}, nowSec = Math.floor(Date.now() / 1000) } = request;
    const adminRequest = pathname.startsWith('/api/admin/');
    const adminIdentity = adminRequest
      ? await authorizeAdmin(headers, env, { nowSec, db: dbHandle, allowReadOnly: method === 'GET' })
      : null;
    if (adminRequest && result.status === 401 && adminIdentity?.code === 'ADMIN_LOCKED') {
      result = err('ADMIN_LOCKED', 'too many failed admin requests', 429);
    }
    if (adminRequest && result.status === 401 && adminIdentity?.code !== 'ADMIN_LOCKED') {
      await recordAdminFailure(dbHandle, adminSessionFailureBucket(headers), nowSec);
    }
    const anchorAtomicAudited = (
      pathname === '/api/admin/cards/supply-anchors'
      && method === 'POST'
      && result.status === 200
      && Boolean(questCardEngine?.db)
    );
    // 异常退款/关单在路由内已把审计与业务写放进同一 D1 batch 原子提交，避免重复旁路审计。
    const anomalyAtomicAudited = (
      method === 'POST'
      && /^\/api\/admin\/presale\/anomalies\/[^/]+\/resolve$/.test(pathname)
      && result.status === 200
      && result.body?.data?.__atomicAudit === true
    );
    // 所有 /api/admin/*（含 GET 只读运维查询与 401/5xx 失败访问）全部落盘审计日志
    if (adminRequest && pathname !== '/api/admin/sessions/revoke' && !anchorAtomicAudited && !anomalyAtomicAudited) {
      await auditLog.record({
        action: method === 'GET' ? 'admin.read' : 'admin.request',
        path: pathname,
        method,
        statusCode: result.status,
        actorHint: result.status === 401 ? null : adminIdentity?.actorHint,
        operatorId: result.status === 401 ? null : adminIdentity?.operatorId,
        jti: result.status === 401 ? null : adminIdentity?.jti,
        clientIp: clientIpFromHeaders(headers),
        createdAt: nowSec,
        detail: { code: result.body?.error?.code || null },
      });
    }
    if (method === 'POST' && /^\/api\/admin\/presale\/anomalies\/[^/]+\/resolve$/.test(pathname)
        && result.body?.data && Object.hasOwn(result.body.data, '__atomicAudit')) {
      const { __atomicAudit, ...publicData } = result.body.data;
      result.body.data = publicData;
    }
    return result;
  };
}
