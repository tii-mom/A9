// A9 Protocol — Quest Card (冲关卡) & A9-Priced Secondary Market Engine (v2.1 Hardened).
//
// Design invariants (Zero changes to locked TON v17.3 contracts):
//   - Quest Cards are non-principal entry-pass cards (user brings own A9 principal + self-paid GRAM gas).
//   - 5 decimal tiers: T1 (100), T2 (1,000), T3 (10,000), T4 (100,000), T5 (1,000,000).
//   - Per-round 3-slot limit per user. Free newbie T1 cards are limited to one slot and fuse into bound T2.
//   - Fusion takes 10 cards of the same tier and an A9 fee for the next tier.
//     Existing payment orders retain their original recipe.
//   - Secondary market: A9-priced P2P exchange. 4% fee (2% with 3-slot discount voucher)
//     paid directly to teamWallet in a single dual-message TON Connect tx (0 project Gas).
//   - Pessimistic 3-minute backend lock (frontend shows 2-minute countdown for 60s broadcast buffer).
//   - Hardened replay protection (quest_card_used_tx_hashes), voucher freeze on lock, payment-submitted
//     expiry guard, partial-payment reconciliation, stake intent TTL/cancel, and persistent chest drop plans.

import { rankedPage } from './ranked-page.mjs';
import { addressKey, normalizeTonAddress } from './ton-address.mjs';
import { randomHex } from './auth.mjs';
import {
  BLIND_CHEST_HISTORY, BLIND_CHEST_VERSION, blindRewardForBonus,
  FIXED_CHEST_REWARDS, FIXED_CHEST_VERSION, LEGACY_CHEST_VERSION,
} from './paid-chest-rewards.mjs';

export const A9_RAW = 1_000_000_000n;
export const BPS = 10_000n;

export const NEWBIE_FREE_CARD_COUNT = 20;
// D-12：新人 T1 是长期活动池（batch_1 / T1_NEWBIE_BOUND），不受冲关轮次窗口约束；
// 全局 1,000,000 张名额耗尽时统一返回此错误码（409，非 5xx，消息可直接展示）。
export const NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR = Object.freeze({
  code: 'NEWBIE_CARD_QUOTA_EXHAUSTED',
  message: '新人 20 张 T1 名额已领完（全局上限 1,000,000 张）',
  status: 409,
});
export const MAX_SLOTS_PER_ROUND = 3;
export const MAX_NEWBIE_FREE_SLOTS_PER_ROUND = 1;
export const FUSION_INPUT_COUNT = 10;
export const LEGACY_FUSION_INPUT_COUNT = 11;
export const FUSION_MEMO_REGEX = /^fuse:T[1-4]:\d+$/;
export const MARKET_DEFAULT_FEE_BPS = 400; // 4% -> teamWallet
export const MARKET_DISCOUNT_FEE_BPS = 200; // 2% with 3-slot discount voucher
export const MARKET_LOCK_TTL_SEC = 180; // 3-min backend lock
export const MARKET_MAX_BUYER_LOCKS = 2;
export const MARKET_FRONTEND_COUNTDOWN_SEC = 120; // 2-min frontend countdown (60s chain buffer)
export const STAKE_INTENT_TTL_SEC = 900; // 15-min stake intent TTL before auto-release
export const MIN_LISTING_PRICE_RAW = 1n * A9_RAW; // >= 1 A9

export const DEFAULT_TEAM_WALLET = 'UQAPyr01QQ4sECK5jcJPw7h_IFyLaQaVn22D20B_ndaDbyD-';

// Fixed v3 terms for new fusions. Already quoted orders use their own recipe.
function passTier(rank, zh, en, face, fee, serialTracked = false) {
  const faceRaw = face * A9_RAW;
  return Object.freeze({
    tier: 'T' + rank, rank, zh, en,
    faceValueA9: String(face), faceValueRaw: String(faceRaw),
    fusableTo: fee === null ? null : 'T' + (rank + 1),
    fusionInputCount: fee === null ? null : FUSION_INPUT_COUNT,
    fusionFeeA9Raw: fee === null ? null : String(fee * A9_RAW),
    serialTracked,
    // Official non-tradable cap is 2.5% of face for T4 and T5 only.
    officialCapPriceRaw: rank === 4 || rank === 5 ? String(faceRaw * 250n / BPS) : null,
  });
}

export const QUEST_CARD_TIERS = Object.freeze({
  T1: passTier(1, 'T1 白卡', 'T1 White Pass Card', 100n, 5n),
  T2: passTier(2, 'T2 红卡', 'T2 Red Pass Card', 1_000n, 20n),
  T3: passTier(3, 'T3 石墨黑卡', 'T3 Graphite Pass Card', 10_000n, 200n),
  T4: passTier(4, 'T4 熔金卡', 'T4 Molten Gold Pass Card', 100_000n, 1_000n, true),
  T5: passTier(5, 'T5 幻彩透明卡', 'T5 Phantom Pass Card', 1_000_000n, null, true),
});

export const FUSION_RECIPES = Object.freeze(Object.fromEntries(
  Object.values(QUEST_CARD_TIERS).filter(t => t.fusableTo).map(t => [t.tier, Object.freeze({
    fromTier: t.tier, toTier: t.fusableTo, requiredCount: t.fusionInputCount,
    feeA9Raw: t.fusionFeeA9Raw, recipeVersion: 'v3',
  })]),
));

export function getFusionRecipe(tier) {
  const t = String(tier || '').trim().toUpperCase();
  return FUSION_RECIPES[t] || null;
}

export const GENESIS_BATCH_1_CAPS = Object.freeze({
  batchId: 'batch_1',
  startRound: 1,
  endRound: 10,
  tradableOriginalNominalCapA9: '340000000',
  nextBatchRule: Object.freeze({ consumptionThresholdBpsExclusive: 8000, beforeRound: 11, noticeHours: 48, multisigThreshold: 2, multisigOwners: 3 }),
  pools: Object.freeze({
    T1_NEWBIE_BOUND: 1_000_000,
    T1_TRADABLE: 300_000,
    T2_TRADABLE: 50_000,
    T3_TRADABLE: 10_000,
    T4_TRADABLE: 800,
    T5_TRADABLE: 80,
  }),
});

export function supplyPoolKey(tier, tradable, sourceKind = null) {
  if (tier === 'T1' && sourceKind === 'NEWBIE_FREE') return 'T1_NEWBIE_BOUND';
  if (tradable) return `${tier}_TRADABLE`;
  return null;
}

/**
 * D-12 新人名额只读视图（供 /api/cards/mine 等读取，不影响扣减路径）。
 * 可领数取“渠道配额剩余”与“供应池剩余（已扣 RESERVED 预留）”的较小值：
 * 新人领取必须同时通过 quest_card_promo_quotas 与 quest_card_batch_caps 两道 CAS。
 */
export function buildNewbieQuotaView({
  promoCap, promoMinted, promoReserved = 0,
  supplyCap, supplyMinted, supplyReserved = 0,
}) {
  const n = (value) => Math.max(0, Math.floor(Number(value) || 0));
  const capCount = n(promoCap);
  const mintedCount = n(promoMinted);
  const reservedCount = n(promoReserved);
  const supplyCapCount = n(supplyCap);
  const supplyMintedCount = n(supplyMinted);
  const supplyReservedCount = n(supplyReserved);
  const promoAvailable = Math.max(0, capCount - reservedCount - mintedCount);
  const supplyAvailable = Math.max(0, supplyCapCount - supplyMintedCount - supplyReservedCount);
  const remainingCount = Math.min(promoAvailable, supplyAvailable);
  return {
    channel: 'NEWBIE_FREE',
    tier: 'T1',
    supplyPoolKey: 'T1_NEWBIE_BOUND',
    perUserCount: NEWBIE_FREE_CARD_COUNT,
    capCount,
    mintedCount,
    reservedCount,
    remainingCount,
    remainingClaims: Math.floor(remainingCount / NEWBIE_FREE_CARD_COUNT),
    claimable: remainingCount >= NEWBIE_FREE_CARD_COUNT,
    exhausted: remainingCount < NEWBIE_FREE_CARD_COUNT,
    supplyCapCount,
    supplyMintedCount,
    supplyReservedCount,
    supplyRemainingCount: supplyAvailable,
  };
}

export const PROMO_CARD_DEFAULT_QUOTAS = Object.freeze({
  NEWBIE_FREE: Object.freeze({ T1: 1000000 }),
  CHEST_REFERRAL: Object.freeze({ T1: 20000, T2: 8000, T3: 1000, T4: 100 }),
  FREE_CHEST: Object.freeze({ T1: 30000, T2: 2000, T3: 100 }),
  CAPTAIN_FOUNDING: Object.freeze({ T2: 1000 }),
  WARMUP_CHEST: Object.freeze({ T1: 20000 }),
  STAKE_REFERRAL: Object.freeze({ T1: 30000, T2: 5000, T3: 500 }),
  ROUND_AIRDROP: Object.freeze({ T2: 2000, T3: 200, T4: 10 }),
  PREDICTION: Object.freeze({ T1: 20000, T2: 1000 }),
});

// Bound promotional cards cannot be traded or fused.
function promoCards(tier, count, tradable) {
  return Object.freeze([Object.freeze({ tier, count, tradable, fusable: tradable })]);
}

export const CHEST_REFERRAL_CARD_REWARDS = Object.freeze({
  ...Object.fromEntries(BLIND_CHEST_HISTORY.map(({ skuId, referralCards }) => [
    skuId, Object.freeze(referralCards.map(card => Object.freeze({ ...card, tradable: true, fusable: true }))),
  ])),
  chest_bronze: promoCards('T1', 2, true),
  chest_silver: promoCards('T2', 1, true),
  chest_gold: promoCards('T2', 2, true),
  chest_platinum: promoCards('T2', 4, true),
  chest_diamond: promoCards('T3', 2, true),
  chest_legendary: promoCards('T4', 1, true),
});

export const FREE_CHEST_CARD_REWARDS = Object.freeze({
  bronze: promoCards('T1', 2, false),
  silver: promoCards('T1', 5, false),
  gold: promoCards('T2', 2, true),
  platinum: promoCards('T2', 8, true),
  diamond: promoCards('T3', 2, true),
});

export const CAPTAIN_FOUNDING_CARD_REWARDS = promoCards('T2', 3, true);

export const ROUND_AIRDROP_CARD_REWARDS = Object.freeze({
  normal: promoCards('T2', 1, true),
  jackpot: promoCards('T3', 1, true),
});

export const PREDICTION_CARD_REWARDS = Object.freeze({
  win: promoCards('T1', 1, false),
  firstLoss: promoCards('T1', 1, false),
});

export const STAKE_REFERRAL_T3_UNIT_RAW = 100_000n * A9_RAW;
export const STAKE_REFERRAL_T2_UNIT_RAW = 10_000n * A9_RAW;
export const STAKE_REFERRAL_T1_UNIT_RAW = 1_000n * A9_RAW;
export const STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND = 300; // 3x T3 equivalent (T3=100, T2=10, T1=1)

export function tierToT1Equivalent(tier) {
  if (tier === 'T3') return 100;
  if (tier === 'T2') return 10;
  if (tier === 'T1') return 1;
  if (tier === 'T4') return 1000;
  if (tier === 'T5') return 10000;
  return 0;
}

export function sumCardsT1Equivalent(cards = []) {
  let total = 0;
  for (const item of cards || []) {
    total += tierToT1Equivalent(item.tier) * Math.max(0, Math.floor(Number(item.count || 0)));
  }
  return total;
}

export function computeStakeReferralCards(stakeRaw, { remainingCapT1Eq = STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND } = {}) {
  let stake = 0n;
  try { stake = BigInt(String(stakeRaw ?? '0')); } catch { stake = 0n; }
  if (stake < STAKE_REFERRAL_T1_UNIT_RAW) {
    return { cards: [], rawCards: [], t1Eq: 0, rawT1Eq: 0, truncated: false };
  }
  const rawT3 = Number(stake / STAKE_REFERRAL_T3_UNIT_RAW);
  const remAfterT3 = stake % STAKE_REFERRAL_T3_UNIT_RAW;
  const rawT2 = Number(remAfterT3 / STAKE_REFERRAL_T2_UNIT_RAW);
  const remAfterT2 = remAfterT3 % STAKE_REFERRAL_T2_UNIT_RAW;
  const rawT1 = Number(remAfterT2 / STAKE_REFERRAL_T1_UNIT_RAW);
  const rawCards = [];
  if (rawT3 > 0) rawCards.push({ tier: 'T3', count: rawT3, tradable: true, fusable: true });
  if (rawT2 > 0) rawCards.push({ tier: 'T2', count: rawT2, tradable: true, fusable: true });
  if (rawT1 > 0) rawCards.push({ tier: 'T1', count: rawT1, tradable: true, fusable: true });
  const rawT1Eq = rawT3 * 100 + rawT2 * 10 + rawT1;
  const cap = Math.max(0, Math.floor(Number(remainingCapT1Eq ?? STAKE_REFERRAL_MAX_T1_EQ_PER_ROUND)));
  if (rawT1Eq <= cap) {
    return { cards: rawCards, rawCards, t1Eq: rawT1Eq, rawT1Eq, truncated: false };
  }
  let rem = cap;
  const cards = [];
  const capT3 = Math.min(rawT3, Math.floor(rem / 100));
  if (capT3 > 0) { cards.push({ tier: 'T3', count: capT3, tradable: true, fusable: true }); rem -= capT3 * 100; }
  const capT2 = Math.min(Math.floor(rem / 10), rawT2 + (rawT3 - capT3) * 10);
  if (capT2 > 0) { cards.push({ tier: 'T2', count: capT2, tradable: true, fusable: true }); rem -= capT2 * 10; }
  const capT1 = Math.min(rem, rawT1 + Math.max(0, (rawT3 - capT3) * 100 + (rawT2 - capT2) * 10));
  if (capT1 > 0) { cards.push({ tier: 'T1', count: capT1, tradable: true, fusable: true }); rem -= capT1; }
  return { cards, rawCards, t1Eq: cap - rem, rawT1Eq, truncated: true };
}

export function computeWarmupChestCards(validInvites, config = {}) {
  const minInvites = Math.max(1, Math.floor(Number(config.minInvites ?? config.chestMinInvites ?? 2)));
  const maxInvites = Math.max(minInvites, Math.floor(Number(config.maxInvites ?? config.chestMaxInvites ?? 5)));
  const invites = Math.max(0, Math.floor(Number(validInvites || 0)));
  if (invites < minInvites) return [];
  const clamped = Math.min(invites, maxInvites);
  const cardBase = config.cardBaseCount != null ? Math.max(1, Math.floor(Number(config.cardBaseCount))) : minInvites;
  const cardStep = config.cardStepCount != null ? Math.max(0, Math.floor(Number(config.cardStepCount))) : 1;
  const count = cardBase + (clamped - minInvites) * cardStep;
  return count > 0 ? [{ tier: 'T1', count, tradable: false, fusable: false }] : [];
}

export function normalizePromoCardSpecs(cards) {
  const list = Array.isArray(cards) ? cards : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const tier = normalizeTier(item.tier);
    const count = Math.floor(Number(item.count || 0));
    if (!Number.isInteger(count) || count <= 0) continue;
    const tradable = Boolean(item.tradable);
    const spec = QUEST_CARD_TIERS[tier];
    const fusable = item.fusable !== undefined ? Boolean(item.fusable) : Boolean(tradable && spec.fusableTo !== null);
    out.push({ tier, count, tradable, fusable: Boolean(fusable && spec.fusableTo !== null) });
  }
  return out;
}

export const TIER_ORDER = Object.freeze(['T1', 'T2', 'T3', 'T4', 'T5']);

export const CHEST_QUEST_CARD_DROPS = FIXED_CHEST_REWARDS;

// Quoted before the cutover. Never expose these odds in the current store.
const LEGACY_CHEST_DROPS = Object.freeze({
  chest_bronze: Object.freeze({
    guaranteed: Object.freeze([{ tier: 'T2', count: 1 }, { tier: 'T1', count: 2 }]),
    bonusDrops: Object.freeze([{ tier: 'T2', count: 1, baseProbBps: 500 }]),
  }),
  chest_silver: Object.freeze({
    guaranteed: Object.freeze([{ tier: 'T2', count: 6 }]),
    bonusDrops: Object.freeze([{ tier: 'T3', count: 1, baseProbBps: 1200 }]),
  }),
  chest_gold: Object.freeze({
    guaranteed: Object.freeze([{ tier: 'T3', count: 1 }, { tier: 'T2', count: 4 }]),
    bonusDrops: Object.freeze([
      { tier: 'T3', count: 1, baseProbBps: 1500 },
      { tier: 'T4', count: 1, baseProbBps: 100 },
    ]),
  }),
  chest_platinum: Object.freeze({
    guaranteed: Object.freeze([{ tier: 'T3', count: 3 }]),
    bonusDrops: Object.freeze([{ tier: 'T4', count: 1, baseProbBps: 800 }]),
  }),
  chest_diamond: Object.freeze({
    guaranteed: Object.freeze([{ tier: 'T4', count: 1 }, { tier: 'T3', count: 5 }]),
    bonusDrops: Object.freeze([{ tier: 'T5', count: 1, baseProbBps: 500 }]),
  }),
  chest_legendary: Object.freeze({
    guaranteed: Object.freeze([{ tier: 'T4', count: 5 }]),
    bonusDrops: Object.freeze([{ tier: 'T5', count: 1, baseProbBps: 3500 }]),
  }),
});

export const DEFAULT_ROUND_SUPPLY_CAPS = Object.freeze({
  T4: 80,
  T5: 8,
});

export class QuestCardError extends Error {
  constructor(code, message, status = 400, extra = null) {
    super(message);
    this.code = code;
    this.status = status;
    if (extra && typeof extra === 'object') Object.assign(this, extra);
  }
}

export function normalizeTier(tier) {
  const t = String(tier || '').trim().toUpperCase();
  if (!QUEST_CARD_TIERS[t]) throw new QuestCardError('INVALID_TIER', `unsupported quest card tier: ${tier}`, 400);
  return t;
}

export function normalizeTxHashKey(hash) {
  const raw = String(hash || '').trim();
  if (/^0x[0-9a-f]{1,64}$/i.test(raw)) return raw.slice(2).toLowerCase().padStart(64, '0');
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(raw)) {
    const bytes = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    return Array.from(bytes, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  }
  return raw.toLowerCase();
}

// Earlier D1 records lowercased the provider's original representation.
export function legacyTxHashKeys(key) {
  if (!/^[a-f0-9]{64}$/.test(key)) return [key];
  const base64 = btoa(String.fromCharCode(...key.match(/../g).map((byte) => parseInt(byte, 16)))).toLowerCase();
  const url = base64.replace(/\+/g, '-').replace(/\//g, '_');
  const aliases = new Set([key, base64, url, base64.slice(0, -1), url.slice(0, -1)]);
  for (let offset = 0; offset < 64; offset++) {
    aliases.add('0x' + key.slice(offset));
    if (key[offset] !== '0') break;
  }
  return [...aliases];
}

export function parsePositiveBigInt(val, fieldName = 'amount') {
  const s = String(val ?? '').trim();
  if (!/^\d+$/.test(s)) throw new QuestCardError('BAD_AMOUNT', `${fieldName} must be a non-negative integer string`, 400);
  const bi = BigInt(s);
  if (bi <= 0n) throw new QuestCardError('BAD_AMOUNT', `${fieldName} must be > 0`, 400);
  return bi;
}

export function computeMarketSplit(askA9Raw, feeBps = MARKET_DEFAULT_FEE_BPS) {
  const gross = parsePositiveBigInt(askA9Raw, 'askA9Raw');
  const bps = BigInt(Math.max(0, Math.min(2000, Number(feeBps))));
  const teamFee = (gross * bps) / BPS;
  const sellerNet = gross - teamFee;
  return {
    grossA9Raw: gross.toString(),
    teamFeeA9Raw: teamFee.toString(),
    sellerNetA9Raw: sellerNet.toString(),
    feeBps: Number(bps),
  };
}

export function secureRandomBps(randomFn = null) {
  if (typeof randomFn === 'function') {
    const r = Number(randomFn());
    if (!Number.isFinite(r)) return 0;
    return Math.floor(Math.max(0, Math.min(0.999999, r)) * 10000);
  }
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / 10000) * 10000;
  do { globalThis.crypto.getRandomValues(buf); } while (buf[0] >= limit);
  return buf[0] % 10000;
}

export function chestRewardSpec(skuId, version, bonusA9Raw, rewardId) {
  if (version === BLIND_CHEST_VERSION) {
    // The payout fixes the entire row. No card in it is optional, including T4.
    const row = (typeof bonusA9Raw === 'bigint' || typeof bonusA9Raw === 'string')
      && blindRewardForBonus(skuId, bonusA9Raw, rewardId);
    if (!row) throw new QuestCardError('CHEST_RECONCILIATION_REQUIRED', '秘境奖励与已结算金额不匹配', 409);
    return { guaranteed: row.cards };
  }
  const table = version === FIXED_CHEST_VERSION ? FIXED_CHEST_REWARDS
    : version === LEGACY_CHEST_VERSION ? LEGACY_CHEST_DROPS : null;
  if (!table) throw new QuestCardError('CHEST_RECONCILIATION_REQUIRED', 'unknown reward version', 409);
  if (!Object.hasOwn(table, skuId)) throw new QuestCardError('UNKNOWN_SKU', 'unknown chest SKU', 400);
  return table[skuId];
}

// The only valid slot sequences for this order. Reading a plan never rolls again.
export function chestPlanShapes(skuId, version, bonusA9Raw, rewardId) {
  const { guaranteed, bonusDrops = [] } = chestRewardSpec(skuId, version, bonusA9Raw, rewardId);
  const slots = (item, bonus) => Array.from({ length: item.count }, () => [item.tier, bonus]);
  let shapes = [guaranteed.flatMap(item => slots(item, 0))];
  for (const bonus of bonusDrops) {
    shapes = shapes.concat(shapes.map(shape => [...shape, ...slots(bonus, 1)]));
  }
  return shapes;
}

export function buildChestDropPlanSlots({ skuId, chestRewardVersion = FIXED_CHEST_VERSION, bonusA9Raw, rewardId, inFirst6h = false, roundId = null, randomFn = null }) {
  const spec = chestRewardSpec(skuId, chestRewardVersion, bonusA9Raw, rewardId);
  const slots = [];
  let idx = 0;
  for (const item of spec.guaranteed) {
    for (let i = 0; i < item.count; i += 1) {
      slots.push({ slotIndex: idx, tier: item.tier, isBonus: false, roundId, enforceSupplyCap: false });
      idx += 1;
    }
  }
  if (chestRewardVersion !== LEGACY_CHEST_VERSION) return slots;
  for (const drop of spec.bonusDrops) {
    const probBps = inFirst6h ? Math.min(10000, Math.floor((drop.baseProbBps * 3) / 2)) : drop.baseProbBps;
    const roll = secureRandomBps(randomFn);
    if (roll < probBps) {
      for (let i = 0; i < drop.count; i += 1) {
        slots.push({ slotIndex: idx, tier: drop.tier, isBonus: true, roundId, enforceSupplyCap: true });
        idx += 1;
      }
    }
  }
  return slots;
}

export function formatCardRecord(c) {
  if (!c) return null;
  const spec = QUEST_CARD_TIERS[c.tier] || null;
  return {
    cardId: c.cardId,
    serialNo: c.serialNo !== null && c.serialNo !== undefined ? Number(c.serialNo) : null,
    ownerUserId: c.ownerUserId,
    ownerWalletKey: c.ownerWalletKey || null,
    tier: c.tier,
    labelZh: spec?.zh || c.tier,
    labelEn: spec?.en || c.tier,
    faceValueRaw: String(c.faceValueRaw),
    tradable: Boolean(c.tradable),
    fusable: Boolean(c.fusable),
    sourceKind: c.sourceKind,
    sourceRef: c.sourceRef || null,
    status: c.status,
    lockedRoundId: c.lockedRoundId !== null && c.lockedRoundId !== undefined ? Number(c.lockedRoundId) : null,
    createdAt: Number(c.createdAt || 0),
    updatedAt: Number(c.updatedAt || 0),
  };
}

// Both stores count only the returned cards. Unknown historical tiers remain
// visible in the inventory but cannot change the five published counters.
export function summarizeCardsByTier(cards) {
  const summary = {};
  for (const tier of TIER_ORDER) summary[tier] = { owned: 0, tradableOwned: 0, fusableOwned: 0, listed: 0 };
  for (const card of cards) {
    if (!Object.hasOwn(summary, card.tier)) continue;
    const counts = summary[card.tier];
    if (card.status === 'LISTED') counts.listed++;
    if (card.status !== 'OWNED') continue;
    counts.owned++;
    if (card.tradable) counts.tradableOwned++;
    if (card.fusable) counts.fusableOwned++;
  }
  return summary;
}

export const MAX_PAGINATION_LIMIT = 100;
export const MAX_PAGINATION_OFFSET = 2000;

export function clampPagination({ limit = 50, offset = 0 } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_PAGINATION_LIMIT, Math.floor(Number(limit) || 50)));
  const safeOffset = Math.max(0, Math.min(MAX_PAGINATION_OFFSET, Math.floor(Number(offset) || 0)));
  return { safeLimit, safeOffset };
}

export function encodeMarketCursor(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeMarketCursor(raw, kind) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const str = String(raw).trim();
  if (str.length > 512) throw new QuestCardError('BAD_REQUEST', '分页游标过长', 400);
  try {
    const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (!data || typeof data !== 'object') throw new Error('invalid');
    if (kind === 'orders' || kind === 'listings') {
      const createdAt = Number(data.createdAt);
      const listingId = String(data.listingId || '').trim();
      if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !listingId) throw new Error('invalid');
      if (kind === 'orders') return { createdAt, listingId };
      const ask = String(data.ask || '').trim();
      if (!/^\d+$/.test(ask)) throw new Error('invalid');
      return { len: ask.length, ask, createdAt, listingId };
    }
    if (kind === 'trades') {
      if (!Number.isSafeInteger(data.rangeEnd) || !Number.isSafeInteger(data.filledAt)
          || typeof data.listingId !== 'string' || !data.listingId || data.listingId.length > 200
          || typeof data.tier !== 'string' || typeof data.period !== 'string') throw new Error('invalid');
      return data;
    }
    throw new Error('invalid');
  } catch {
    throw new QuestCardError('BAD_REQUEST', '无效的分页游标', 400);
  }
}

export function marketTradeQuery({ tier, period = '7d', cursor = null, limit = 50 } = {}, nowSec = Math.floor(Date.now() / 1000)) {
  const normalizedTier = normalizeTier(tier);
  if (!['today', '7d'].includes(period)) throw new QuestCardError('BAD_REQUEST', '无效的行情时间范围', 400);
  if (!/^\d+$/.test(String(limit)) || Number(limit) < 1 || Number(limit) > MAX_PAGINATION_LIMIT) {
    throw new QuestCardError('BAD_REQUEST', '无效的分页数量', 400);
  }
  const decoded = decodeMarketCursor(cursor, 'trades');
  const rangeEnd = decoded ? decoded.rangeEnd : nowSec;
  const rangeStart = period === 'today' ? Math.floor(rangeEnd / 86400) * 86400 : Math.max(0, rangeEnd - 7 * 86400);
  if (rangeEnd > nowSec || rangeEnd < 0 || (decoded && (decoded.tier !== normalizedTier || decoded.period !== period
      || decoded.filledAt < rangeStart || decoded.filledAt > rangeEnd))) {
    throw new QuestCardError('BAD_REQUEST', '无效的分页游标', 400);
  }
  return { tier: normalizedTier, period, rangeStart, rangeEnd, limit: Number(limit), cursor: decoded };
}

export function marketTradePage(query, records) {
  const hasMore = records.length > query.limit;
  const items = records.slice(0, query.limit);
  const last = items[items.length - 1];
  return {
    tier: query.tier, period: query.period, rangeStart: query.rangeStart, rangeEnd: query.rangeEnd,
    items, hasMore,
    nextCursor: hasMore ? encodeMarketCursor({ tier: query.tier, period: query.period, rangeEnd: query.rangeEnd,
      filledAt: last.filledAt, listingId: last.listingId }) : null,
  };
}

function afterListingCursor(listing, cursor) {
  const ask = String(listing.askA9Raw);
  if (ask.length !== cursor.len) return ask.length > cursor.len;
  if (ask !== cursor.ask) return ask > cursor.ask;
  if (listing.createdAt !== cursor.createdAt) return listing.createdAt > cursor.createdAt;
  return listing.listingId > cursor.listingId;
}

export function marketFloors(price) {
  return { floorByTier: Object.fromEntries(TIER_ORDER.map(tier => [tier, { floorA9Raw: price(tier) ?? null }])) };
}

// Both stores fetch one extra entry to detect the next page. Never publish
// that entry or derive a cursor from it. Only public listings sort by price.
export function marketPage(rows, format, { safeLimit, safeOffset, cursorObj }, listings = null) {
  const items = rows.slice(0, safeLimit).map(format);
  const last = rows.length > safeLimit && items.at(-1);
  const key = last && { createdAt: last.createdAt, listingId: last.listingId };
  const page = {
    limit: safeLimit,
    offset: cursorObj ? 0 : safeOffset,
    nextOffset: !cursorObj && last ? safeOffset + safeLimit : null,
    nextCursor: last ? encodeMarketCursor(listings ? { ask: String(last.askA9Raw), ...key } : key) : null,
  };
  if (!listings || listings.view === 'page') return { items, ...page };

  const { totalOpen, stats, recentTrades, supplyCaps, teamWalletAddress } = listings;
  const floorByTier = {};
  for (const tier of TIER_ORDER) {
    const { openCount = 0, floorA9Raw = null } = stats.get(tier) || {};
    floorByTier[tier] = {
      openCount, floorA9Raw: floorA9Raw === null ? null : String(floorA9Raw),
      lowStockPulse: (tier === 'T4' || tier === 'T5') && openCount > 0 && openCount < 5,
      officialCapPriceRaw: QUEST_CARD_TIERS[tier].officialCapPriceRaw,
    };
  }
  return { items, totalOpen, ...page, floorByTier, recentTrades: recentTrades.slice(0, 10),
    tradeHistory: recentTrades, supplyCaps, teamWalletAddress };
}

export function formatListingRecord(l) {
  if (!l) return null;
  const spec = QUEST_CARD_TIERS[l.tier] || null;
  return {
    ...(l.starter ? {starter:true} : {}),
    listingId: l.listingId,
    cardId: l.cardId,
    sellerUserId: l.sellerUserId,
    sellerWalletKey: l.sellerWalletKey,
    sellerWalletAddress: l.sellerWalletAddress,
    tier: l.tier,
    labelZh: spec?.zh || l.tier,
    labelEn: spec?.en || l.tier,
    faceValueRaw: String(l.faceValueRaw),
    askA9Raw: String(l.askA9Raw),
    feeBps: Number(l.feeBps),
    status: l.status,
    buyerUserId: l.buyerUserId || null,
    buyerWalletKey: l.buyerWalletKey || null,
    buyerWalletAddress: l.buyerWalletAddress || null,
    orderMemo: l.orderMemo || null,
    lockUntil: l.lockUntil ? Number(l.lockUntil) : null,
    buyTxHash: l.buyTxHash || null,
    feeTxHash: l.feeTxHash || null,
    appliedVoucherId: l.appliedVoucherId || null,
    lockedRoundId: l.lockedRoundId ? Number(l.lockedRoundId) : null,
    lockedAt: l.lockedAt ? Number(l.lockedAt) : null,
    paymentSubmitted: Boolean(l.paymentSubmitted),
    reconcileStatus: l.reconcileStatus || null,
    sellerNetA9Raw: l.sellerNetA9Raw ? String(l.sellerNetA9Raw) : null,
    teamFeeA9Raw: l.teamFeeA9Raw ? String(l.teamFeeA9Raw) : null,
    createdAt: Number(l.createdAt || 0),
    updatedAt: Number(l.updatedAt || 0),
  };
}

/**
 * 链上实单核验门禁（Batch 2 加固版）：
 * - requireOnchainVerification 下强制核验器可用并严格核验；
 * - RPC 故障 503、双笔单边到账 409 PARTIAL_PAYMENT_DETECTED（携带 matchedTransfers 供对账）、未确认 409 ONCHAIN_TX_PENDING；
 * - 返回 { txHash, feeTxHash, txHashes, matchedTransfers }，每笔真实链上哈希均参与防重放。
 */
export async function requireOnchainTransfers({ verifier, required, senderAddress, expectedTransfers, minUtime = 0 }) {
  if (!required) return null;
  if (!verifier || typeof verifier !== 'function') {
    throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上核验器未配置，实盘环境拒绝放行', 503);
  }
  let res;
  try {
    res = await verifier({ senderAddress, expectedTransfers, minUtime });
  } catch (e) {
    throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', `链上核验 RPC 故障: ${e?.message || e}`, 503);
  }
  const evidence = { hasPaymentEvidence: Boolean(res?.hasPaymentEvidence || res?.candidateTxHashes?.length) };
  if (res?.rpcError) throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上核验 RPC 故障，请稍后重试', 503, evidence);
  if (res?.scanIncomplete) throw new QuestCardError('ONCHAIN_SCAN_INCOMPLETE', '付款记录尚未扫描完毕，请继续核验原单，不要重复付款', 409, evidence);
  if (!res?.verified) {
    if (res?.partialMatch || (Number(res?.matchedCount || 0) > 0 && expectedTransfers.length > 1)) {
      throw new QuestCardError(
        'PARTIAL_PAYMENT_DETECTED',
        '检测到双笔付款仅部分到账，订单已进入对账保护状态，请勿重复支付',
        409,
        { matchedTransfers: res.matchedTransfers || [], txHashes: res.txHashes || [], matchedCount: Number(res.matchedCount || 0) },
      );
    }
    const emptyScan = res?.verified === false && !res.hasPaymentEvidence
      && (res.reason === undefined || res.reason === 'ONCHAIN_TRANSFER_NOT_FOUND')
      && !res.txHash && !res.txHashes?.length && !res.matchedTransfers?.length && !res.candidateTxHashes?.length
      && !res.matchedCount && !res.rejected && !res.conflict;
    throw new QuestCardError('ONCHAIN_TX_PENDING', '链上 A9 实单转账尚未确认，请稍后重试', 409,
      { ...evidence, emptyScan, reason: res?.reason ?? null });
  }
  const matchedList = Array.isArray(res.matchedTransfers) ? res.matchedTransfers : [];
  const txHash = String(res.txHash || matchedList[0]?.txHash || '').trim();
  if (!txHash) throw new QuestCardError('ONCHAIN_TX_PENDING', '链上核验未返回真实交易哈希，请稍后重试', 409);
  const feeTxHash = matchedList[1]?.txHash ? String(matchedList[1].txHash).trim() : null;
  const txHashes = [...new Set([
    txHash,
    ...(Array.isArray(res.txHashes) ? res.txHashes : []),
    ...matchedList.map((m) => m?.txHash),
  ].map((h) => String(h || '').trim()).filter(Boolean))];
  return { txHash, feeTxHash, txHashes, matchedTransfers: matchedList };
}

// User IDs can be legacy Telegram IDs. Only a verified wallet is a
// second identity. Never return another user's cards on a wallet replay.
export function newbieIdentity(userId, walletAddress) {
  const uid = addressKey(userId);
  if (!uid) throw new QuestCardError('BAD_REQUEST', 'userId required', 400);
  const account = normalizeTonAddress(uid);
  const wKey = walletAddress ? addressKey(walletAddress) : account;
  if (account && account !== wKey) throw new QuestCardError('WALLET_MISMATCH', '请核对当前钱包', 403);
  return { uid, wKey };
}

import {canTrade,starterCard} from './season.mjs';
export class QuestCardEngine {
  _eligible(id,wallet) {
    return canTrade(this.localBalances?.get(id+'|'+wallet));
  }
  _gate(card,l,buyer,who){
    if(!starterCard(card))return;
    if(!this._eligible(l.sellerUserId,l.sellerWalletKey)||
      (card.ownerWalletKey && card.ownerWalletKey!==l.sellerWalletKey)||
      (buyer&&!this._eligible(buyer,who)))
      throw new QuestCardError('STARTER_MINIMUM','新人卡交易双方须各有至少 100 A9 可用余额',409);
  }
  constructor({ teamWalletAddress = null, onchainTransferVerifier = null, requireOnchainVerification = false,localBalances=null } = {}) {
    this.localBalances=localBalances;
    this.teamWalletAddress = teamWalletAddress ? String(teamWalletAddress).trim() : null;
    this.teamWalletKey = this.teamWalletAddress ? addressKey(this.teamWalletAddress) : null;
    this.onchainTransferVerifier = onchainTransferVerifier;
    this.requireOnchainVerification = Boolean(requireOnchainVerification);
    this.batchMinted = new Map();
    this.anchors = [];
    this.cards = new Map();
    this.newbieClaims = new Map();
    this.newbieWallets = new Set();
    this.listings = new Map();
    this.stakeIntents = new Map();
    this.discountVouchers = new Map(); // `${userId}:${roundId}` -> record
    this.supplyCaps = new Map(); // `${roundId}:${tier}` -> { maxSupply, mintedCount }
    this.usedTxHashes = new Map(); // txHashLower -> { purpose, refId, createdAt }
    this.chestDropPlans = new Map(); // orderId -> [{ slotIndex, tier, isBonus, roundId, enforceSupplyCap, status, cardId }]
    this.promoQuotas = new Map(); // `${channel}:${tier}` -> { channel, tier, capCount, reservedCount, mintedCount, updatedAt }
    for (const [ch, tiers] of Object.entries(PROMO_CARD_DEFAULT_QUOTAS)) {
      for (const [t, cap] of Object.entries(tiers)) {
        this.promoQuotas.set(`${ch}:${t}`, { channel: ch, tier: t, capCount: cap, reservedCount: 0, mintedCount: 0, updatedAt: 0 });
      }
    }
    this.promoJobs = new Map(); // `${channel}:${sourceRef}` -> job record
    this.serialCounters = { T4: 0, T5: 0 };
    this.events = [];
  }

  _requireTeamWallet() {
    if (!this.teamWalletAddress) {
      throw new QuestCardError('TEAM_WALLET_NOT_CONFIGURED', '团队收款钱包未配置，拒绝执行资金操作', 503);
    }
    return this.teamWalletAddress;
  }

  _assertAndClaimTxHashes(hashes, purpose, refId, nowSec) {
    const clean = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).map(normalizeTxHashKey).filter(Boolean))];
    for (const key of clean) {
      if (this.usedTxHashes.has(key)) {
        throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
      }
    }
    for (const key of clean) {
      this.usedTxHashes.set(key, { purpose, refId: String(refId), createdAt: nowSec });
    }
  }

  _assertTxHashesUnused(hashes) {
    const clean = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).map(normalizeTxHashKey).filter(Boolean))];
    for (const key of clean) {
      if (this.usedTxHashes.has(key)) {
        throw new QuestCardError('TX_HASH_ALREADY_USED', '该链上交易哈希已被使用，拒绝重放', 409);
      }
    }
  }

  _logEvent(eventType, cardId, actorUserId, detail, nowSec) {
    this.events.push({
      eventId: `qce_${randomHex(6)}`,
      cardId: cardId || null,
      eventType,
      actorUserId: actorUserId ? String(actorUserId) : null,
      detail,
      createdAt: nowSec,
    });
  }

  _nextSerial(tier) {
    if (!QUEST_CARD_TIERS[tier]?.serialTracked) return null;
    this.serialCounters[tier] = (this.serialCounters[tier] || 0) + 1;
    return this.serialCounters[tier];
  }

  _releaseExpiredLocks(nowSec) {
    for (const l of this.listings.values()) {
      // 已提交付款或处于对账中的锁单绝不因超时自动释放给其他买家
      if (l.status === 'LOCKED' && l.lockUntil && nowSec >= l.lockUntil && !l.paymentSubmitted && !l.reconcileStatus) {
        if (l.appliedVoucherId) {
          for (const v of this.discountVouchers.values()) {
            if (v.voucherId === l.appliedVoucherId && v.status === 'LOCKED') {
              v.status = 'AVAILABLE';
              v.usedListingId = null;
              v.updatedAt = nowSec;
            }
          }
        }
        l.status = 'OPEN';
        l.buyerUserId = null;
        l.buyerWalletKey = null;
        l.buyerWalletAddress = null;
        l.orderMemo = null;
        l.lockUntil = null;
        l.appliedVoucherId = null;
        l.lockedRoundId = null;
        l.lockedAt = null;
        l.feeBps = MARKET_DEFAULT_FEE_BPS;
        l.sellerNetA9Raw = null;
        l.teamFeeA9Raw = null;
        l.updatedAt = nowSec;
      }
    }
  }

  _releaseExpiredStakeIntents(nowSec) {
    for (const it of this.stakeIntents.values()) {
      if (it.status === 'PENDING' && it.expiresAt && nowSec >= it.expiresAt) {
        it.status = 'EXPIRED';
        it.updatedAt = nowSec;
        for (const cid of it.cardIds) {
          const c = this.cards.get(cid);
          if (c && c.status === 'LOCKED_IN_ROUND') {
            c.status = 'OWNED';
            c.lockedRoundId = null;
            c.updatedAt = nowSec;
          }
        }
      }
    }
  }

  async hasActiveObligations({ userId, walletAddress = null }, nowSec = Math.floor(Date.now() / 1000)) {
    this._releaseExpiredLocks(nowSec);
    this._releaseExpiredStakeIntents(nowSec);
    const uid = String(userId || '').trim();
    const wKey = walletAddress ? addressKey(walletAddress) : null;
    const reasons = [];
    for (const l of this.listings.values()) {
      const isParty = l.sellerUserId === uid || l.buyerUserId === uid || (wKey && (l.sellerWalletKey === wKey || l.buyerWalletKey === wKey));
      if (!isParty) continue;
      if (l.status === 'OPEN' || l.status === 'LOCKED') reasons.push(`listing:${l.listingId}:${l.status}`);
      else if (l.reconcileStatus) reasons.push(`listing:${l.listingId}:${l.reconcileStatus}`);
    }
    for (const it of this.stakeIntents.values()) {
      const isParty = it.userId === uid || (wKey && it.walletKey === wKey);
      if (isParty && it.status === 'PENDING') reasons.push(`stake_intent:${it.intentId}:PENDING`);
    }
    return { active: reasons.length > 0, reasons };
  }

  async getRoundSupplyStatus(roundId) {
    const rId = Number(roundId);
    const out = {};
    for (const tier of ['T4', 'T5']) {
      const key = `${rId}:${tier}`;
      const rec = this.supplyCaps.get(key) || { maxSupply: DEFAULT_ROUND_SUPPLY_CAPS[tier], mintedCount: 0 };
      out[tier] = {
        roundId: rId,
        tier,
        maxSupply: rec.maxSupply,
        mintedCount: rec.mintedCount,
        remaining: Math.max(0, rec.maxSupply - rec.mintedCount),
      };
    }
    return out;
  }

  async setRoundSupplyCap({ roundId, tier, maxSupply }, nowSec = Math.floor(Date.now() / 1000)) {
    const t = normalizeTier(tier);
    if (t !== 'T4' && t !== 'T5') throw new QuestCardError('BAD_REQUEST', 'supply cap only applies to T4/T5', 400);
    const rId = Number(roundId);
    const cap = Math.max(0, Math.floor(Number(maxSupply)));
    const key = `${rId}:${t}`;
    const cur = this.supplyCaps.get(key) || { maxSupply: cap, mintedCount: 0 };
    cur.maxSupply = cap;
    cur.updatedAt = nowSec;
    this.supplyCaps.set(key, cur);
    return { roundId: rId, tier: t, maxSupply: cur.maxSupply, mintedCount: cur.mintedCount, remaining: Math.max(0, cur.maxSupply - cur.mintedCount) };
  }

  _checkBatch(poolKey, count, roundId = null) {
    if (!poolKey) return;
    const hasRound = roundId !== null && roundId !== undefined && roundId !== '';
    const effectiveRound = hasRound ? Math.max(1, Number(roundId)) : null;
    // D-12：T1_NEWBIE_BOUND 是长期新人池，不受 batch_1 rounds 1–10 窗口约束（该窗口只约束按轮直发池）；
    // 仍校验池上限，保持 1,000,000 张全局封顶。
    const roundBound = poolKey !== 'T1_NEWBIE_BOUND';
    if ((roundBound && effectiveRound !== null && (effectiveRound < GENESIS_BATCH_1_CAPS.startRound || effectiveRound > GENESIS_BATCH_1_CAPS.endRound)) ||
        (this.batchMinted.get(poolKey) || 0) + count > GENESIS_BATCH_1_CAPS.pools[poolKey]) {
      throw new QuestCardError('BATCH_SUPPLY_CAP_REACHED', '本批直发额度已用完或已结束', 409);
    }
  }

  getNewbieQuota() {
    const quota = this.promoQuotas.get('NEWBIE_FREE:T1');
    if (!quota) return null;
    return buildNewbieQuotaView({
      promoCap: quota.capCount,
      promoMinted: quota.mintedCount,
      promoReserved: quota.reservedCount,
      supplyCap: GENESIS_BATCH_1_CAPS.pools.T1_NEWBIE_BOUND,
      supplyMinted: this.batchMinted.get('T1_NEWBIE_BOUND') || 0,
    });
  }

  mintCard(args, nowSec) {
    return Promise.resolve().then(() => this._mintCard(args, nowSec));
  }

  _mintCard(
    { userId, walletAddress = null, tier, tradable = true, fusable = null, sourceKind = 'EVENT', sourceRef = null, roundId = null, enforceSupplyCap = false },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const uid = String(userId || '').trim();
    if (!uid) throw new QuestCardError('BAD_REQUEST', 'userId required', 400);
    const t = normalizeTier(tier);
    const spec = QUEST_CARD_TIERS[t];
    const hasRound = roundId !== null && roundId !== undefined && roundId !== '';
    const rId = hasRound ? Number(roundId) : null;

    const poolKey = supplyPoolKey(t, tradable, sourceKind);
    if (poolKey && sourceKind !== 'FUSION') this._checkBatch(poolKey, 1, rId);
    if (enforceSupplyCap && rId && rId > 0 && (t === 'T4' || t === 'T5')) {
      const key = `${rId}:${t}`;
      const capRec = this.supplyCaps.get(key) || { maxSupply: DEFAULT_ROUND_SUPPLY_CAPS[t], mintedCount: 0 };
      if (capRec.mintedCount >= capRec.maxSupply) {
        return null; // Supply cap exhausted for this round
      }
      capRec.mintedCount += 1;
      capRec.updatedAt = nowSec;
      this.supplyCaps.set(key, capRec);
    }

    const canFuse = fusable !== null ? Boolean(fusable) : Boolean(tradable && spec.fusableTo !== null);
    const rec = {
      cardId: `qc_${randomHex(6)}`,
      serialNo: this._nextSerial(t),
      ownerUserId: uid,
      ownerWalletKey: walletAddress ? addressKey(walletAddress) : null,
      tier: t,
      faceValueRaw: spec.faceValueRaw,
      tradable: Boolean(tradable),
      fusable: Boolean(canFuse && spec.fusableTo !== null),
      sourceKind: String(sourceKind || 'EVENT'),
      sourceRef: sourceRef ? String(sourceRef) : null,
      status: 'OWNED',
      lockedRoundId: null,
      createdAt: nowSec,
      updatedAt: nowSec,
    };
    if (poolKey && sourceKind !== 'FUSION') this.batchMinted.set(poolKey, (this.batchMinted.get(poolKey) || 0) + 1);
    this.cards.set(rec.cardId, rec);
    this._logEvent('MINT', rec.cardId, uid, { tier: t, tradable: rec.tradable, fusable: rec.fusable, sourceKind: rec.sourceKind, sourceRef: rec.sourceRef }, nowSec);
    return formatCardRecord(rec);
  }

  async claimNewbieCards({ userId, walletAddress = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const { uid, wKey } = newbieIdentity(userId, walletAddress);
    if (this.newbieClaims.has(uid) || (wKey && this.newbieWallets.has(wKey))) {
      const existing = [...this.cards.values()]
        .filter((c) => c.ownerUserId === uid && c.sourceKind === 'NEWBIE_FREE')
        .map(formatCardRecord);
      return { claimed: false, alreadyClaimed: true, count: existing.length, cards: existing, newbieQuota: this.getNewbieQuota() };
    }
    // D-12：新人 20 张 T1 为长期活动池，不检查轮次（rounds_cache 到第 11 轮及以后仍可领）；
    // 供应池上限耗尽 -> NEWBIE_CARD_QUOTA_EXHAUSTED；渠道配额不足仍沿用 PROMO_CARD_QUOTA_EXHAUSTED。
    if ((this.batchMinted.get('T1_NEWBIE_BOUND') || 0) + NEWBIE_FREE_CARD_COUNT > GENESIS_BATCH_1_CAPS.pools.T1_NEWBIE_BOUND) {
      throw new QuestCardError(NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR.code, NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR.message, NEWBIE_CARD_QUOTA_EXHAUSTED_ERROR.status);
    }
    const quota = this.promoQuotas.get('NEWBIE_FREE:T1');
    if (!quota || quota.reservedCount + quota.mintedCount + NEWBIE_FREE_CARD_COUNT > quota.capCount) {
      throw new QuestCardError('PROMO_CARD_QUOTA_EXHAUSTED', '新人冲关卡渠道额度已用完', 503);
    }
    quota.mintedCount += NEWBIE_FREE_CARD_COUNT;
    quota.updatedAt = nowSec;
    if (wKey) this.newbieWallets.add(wKey);
    this.newbieClaims.set(uid, {
      userId: uid,
      walletKey: wKey,
      cardCount: NEWBIE_FREE_CARD_COUNT,
      claimedAt: nowSec,
    });
    const cards = [];
    for (let i = 0; i < NEWBIE_FREE_CARD_COUNT; i += 1) {
      const card = this._mintCard(
        {
          userId: uid,
          walletAddress,
          tier: 'T1',
          tradable: Boolean(this.localBalances),
          fusable: true,
          sourceKind: 'NEWBIE_FREE',
          sourceRef: `newbie:${uid}:${i + 1}`,
        },
        nowSec,
      );
      cards.push(card);
    }
    this._logEvent('NEWBIE_CLAIM', null, uid, { count: cards.length }, nowSec);
    return { claimed: true, alreadyClaimed: false, count: cards.length, cards, newbieQuota: this.getNewbieQuota() };
  }

  async mintChestCards(
    { userId, walletAddress = null, skuId, orderId, chestRewardVersion = FIXED_CHEST_VERSION, bonusA9Raw, rewardId, roundId = null, inFirst6h = false, randomFn = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const uid = String(userId || '').trim();
    const oid = String(orderId || '').trim();
    if (!uid || !oid) throw new QuestCardError('BAD_REQUEST', 'userId and orderId required', 400);

    // 重试只补原计划未完成的部分，旧订单不重抽。
    const blind = chestRewardVersion === BLIND_CHEST_VERSION;
    const walletKey = walletAddress ? addressKey(walletAddress) : null;
    let plan = this.chestDropPlans.get(oid);
    if (!plan) {
      const slots = buildChestDropPlanSlots({ skuId, chestRewardVersion, bonusA9Raw, rewardId, inFirst6h, roundId, randomFn });
      plan = slots.map((s) => ({
        ...s, skuId, chestRewardVersion, uid, status: 'PLANNED', cardId: null,
        ...(blind ? { walletKey, ...(rewardId ? {rewardId} : {}), bonusA9Raw: String(bonusA9Raw) } : {}),
      }));
      this.chestDropPlans.set(oid, plan);
    } else if (plan[0]?.skuId !== skuId || plan[0].chestRewardVersion !== chestRewardVersion || plan[0].uid !== uid) {
      throw new QuestCardError('CHEST_RECONCILIATION_REQUIRED', '原发卡计划不匹配', 409);
    }
    if (blind) {
      const [shape] = chestPlanShapes(skuId, chestRewardVersion, bonusA9Raw, rewardId);
      if (plan.length !== shape.length || plan.some((slot, i) =>
        slot.slotIndex !== i || slot.tier !== shape[i][0] || slot.isBonus || slot.enforceSupplyCap
        || slot.walletKey !== walletKey || slot.rewardId !== rewardId || slot.bonusA9Raw !== String(bonusA9Raw)
        || (slot.status === 'MINTED' ? !this.cards.has(slot.cardId) : slot.status !== 'PLANNED' || slot.cardId !== null))) {
        throw new QuestCardError('CHEST_RECONCILIATION_REQUIRED', '秘境原发卡计划不匹配', 409);
      }
      const pending = new Map();
      for (const slot of plan) if (slot.status === 'PLANNED') pending.set(slot.tier, (pending.get(slot.tier) || 0) + 1);
      for (const [tier, count] of pending) this._checkBatch(tier + '_TRADABLE', count, plan[0].roundId);
    }

    let newlyMinted = 0;
    for (const slot of plan) {
      if (slot.status !== 'PLANNED') continue;
      const card = this._mintCard(
        {
          userId: uid,
          walletAddress,
          tier: slot.tier,
          tradable: true,
          sourceKind: 'CHEST',
          sourceRef: oid,
          roundId: slot.roundId,
          enforceSupplyCap: slot.enforceSupplyCap,
        },
        nowSec,
      );
      if (card) {
        slot.status = 'MINTED';
        slot.cardId = card.cardId;
        newlyMinted += 1;
      } else if (blind) {
        throw new QuestCardError('CHEST_RECONCILIATION_REQUIRED', '秘境奖励未能完整发放', 409);
      } else {
        slot.status = 'SKIPPED_CAP';
      }
    }

    const cards = plan
      .filter((s) => s.status === 'MINTED' && s.cardId)
      .map((s) => this.cards.get(s.cardId))
      .filter(Boolean)
      .map(formatCardRecord);
    return {
      minted: newlyMinted > 0,
      newlyMintedCount: newlyMinted,
      cards,
      rareDropped: plan.some(s => (blind || s.isBonus) && s.status === 'MINTED' && ['T4', 'T5'].includes(s.tier)),
    };
  }

  async listUserCards(userId, { status = null, tier = null, reconcileExpired = true } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    if (reconcileExpired) {
      this._releaseExpiredLocks(nowSec);
      this._releaseExpiredStakeIntents(nowSec);
    }
    const uid = String(userId || '').trim();
    const items = [];
    let tierKey;
    for (const card of this.cards.values()) {
      if (card.ownerUserId !== uid || (status ? card.status !== status : card.status === 'FUSED_BURNED')) continue;
      if (tier && card.tier !== (tierKey ??= normalizeTier(tier))) continue;
      items.push(card);
    }
    const vouchers = [];
    for (const v of this.discountVouchers.values()) {
      if (v.userId === uid && v.status === 'AVAILABLE') vouchers.push(v);
    }
    const pendingStakeIntents = [];
    for (const it of this.stakeIntents.values()) {
      if (it.userId === uid && it.status === 'PENDING') pendingStakeIntents.push({ ...it });
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    for (let i = 0; i < items.length; i++) items[i] = formatCardRecord(items[i]);
    return {
      cards: items,
      summaryByTier: summarizeCardsByTier(items),
      newbieClaimed: this.newbieClaims.has(uid),
      newbieQuota: this.getNewbieQuota(),
      discountVouchers: vouchers,
      pendingStakeIntents,
    };
  }

  async fuseCards(
    { userId, walletAddress, cardIds, fusionFeeTxHash = null, fusionFeeMemo = null, minUtime = 0, requiredCountOverride = null, feeAmountRawOverride = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const teamWallet = this._requireTeamWallet();
    const uid = String(userId || '').trim();
    if (!uid || !walletAddress) throw new QuestCardError('BAD_REQUEST', 'userId and walletAddress required', 400);
    if (this.requireOnchainVerification) {
      if (!fusionFeeMemo || !FUSION_MEMO_REGEX.test(String(fusionFeeMemo))) {
        throw new QuestCardError('FUSION_MEMO_INVALID', '合成费 memo 缺失或格式错误（须为 fuse:T1..T4:<ts>）', 400);
      }
    }
    const ids = [...new Set((Array.isArray(cardIds) ? cardIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (!ids.length) {
      throw new QuestCardError('FUSION_COUNT_INVALID', '请选择同档位冲关卡参与合成', 400);
    }

    const targets = ids.map((id) => this.cards.get(id)).filter(Boolean);
    if (targets.length !== ids.length) {
      throw new QuestCardError('CARD_NOT_FOUND', '部分冲关卡不存在', 404);
    }
    const baseTier = targets[0].tier;
    const spec = QUEST_CARD_TIERS[baseTier];
    if (!spec?.fusableTo) {
      throw new QuestCardError('FUSION_TIER_FORBIDDEN', `${baseTier} 为最高档位，不可再向上合成`, 400);
    }
    const requiredCount = requiredCountOverride != null ? Number(requiredCountOverride) : Number(spec.fusionInputCount);
    if (ids.length !== requiredCount) {
      throw new QuestCardError('FUSION_COUNT_INVALID', `${baseTier} → ${spec.fusableTo} 合成需要正好 ${requiredCount} 张同档位冲关卡`, 400);
    }
    const expectedFeeRaw = feeAmountRawOverride ? String(feeAmountRawOverride) : spec.fusionFeeA9Raw;

    let hasTradable = false;
    let hasBound = false;
    for (const c of targets) {
      if (c.ownerUserId !== uid) throw new QuestCardError('FORBIDDEN', '只能合成自己持有的冲关卡', 403);
      if (c.tier !== baseTier) throw new QuestCardError('FUSION_TIER_MISMATCH', `合成的 ${requiredCount} 张卡必须为同一档位`, 400);
      if (c.status !== 'OWNED') throw new QuestCardError('CARD_NOT_AVAILABLE', '挂单中或已锁定的冲关卡不可合成', 409);
      if (c.tradable) hasTradable = true;
      else hasBound = true;
    }
    if (hasTradable && hasBound) {
      throw new QuestCardError('FUSION_MIXED_TRADABILITY', '严禁混用可交易卡与绑定卡进行合成', 400);
    }
    if(targets.some(starterCard)&&!targets.every(starterCard))throw new QuestCardError('FUSION_MIXED_TRADABILITY','新人卡需单独合成',400);
    for (const c of targets) {
      if (!c.fusable) throw new QuestCardError('CARD_NOT_FUSABLE', '该绑定卡不可参与合成', 400);
      if (!c.tradable && (baseTier !== 'T1' || c.sourceKind !== 'NEWBIE_FREE')) {
        throw new QuestCardError('CARD_NOT_FUSABLE', '仅新人免费 T1 绑定卡可合成绑定 T2，其他绑定卡不可合成', 400);
      }
    }

    let verifiedFusionTxHash = null;
    if (this.requireOnchainVerification) {
      const proof = await requireOnchainTransfers({
        verifier: this.onchainTransferVerifier,
        required: true,
        senderAddress: walletAddress,
        expectedTransfers: [{ destination: teamWallet, minAmountRaw: expectedFeeRaw, memo: fusionFeeMemo }],
        minUtime,
      });
      verifiedFusionTxHash = proof.txHash;
      this._assertTxHashesUnused(proof.txHashes);
    } else if (fusionFeeTxHash) {
      this._assertTxHashesUnused([fusionFeeTxHash]);
    }

    const effectiveTxHash = verifiedFusionTxHash || fusionFeeTxHash || null;
    if (effectiveTxHash) {
      this._assertAndClaimTxHashes([effectiveTxHash], 'FUSE', ids[0], nowSec);
    }

    for (const c of targets) {
      c.status = 'FUSED_BURNED';
      c.updatedAt = nowSec;
    }
    const outTradable = hasTradable && !targets.some(starterCard);
    const outSpec = QUEST_CARD_TIERS[spec.fusableTo];
    const outFusable = outTradable && outSpec.fusableTo !== null;
    const output = this._mintCard(
      {
        userId: uid,
        walletAddress,
        tier: spec.fusableTo,
        tradable: outTradable,
        fusable: outFusable,
        sourceKind: 'FUSION',
        sourceRef: effectiveTxHash || ids[0],
        enforceSupplyCap: false,
      },
      nowSec,
    );
    this._logEvent(
      'FUSE',
      output.cardId,
      uid,
      {
        fromTier: baseTier,
        toTier: spec.fusableTo,
        requiredCount,
        outputTradable: outTradable,
        burnedCardIds: ids,
        fusionFeeA9Raw: expectedFeeRaw,
        teamWalletAddress: teamWallet,
        fusionFeeTxHash: effectiveTxHash,
      },
      nowSec,
    );
    return {
      outputCard: output,
      burnedCount: requiredCount,
      fusionFeeA9Raw: expectedFeeRaw,
      teamWalletAddress: teamWallet,
    };
  }

  async getPromoQuota(channel, tier) {
    const ch = String(channel || '').trim().toUpperCase();
    const t = normalizeTier(tier);
    const rec = this.promoQuotas.get(`${ch}:${t}`);
    if (!rec) return null;
    return { ...rec, remaining: Math.max(0, rec.capCount - rec.reservedCount - rec.mintedCount) };
  }

  async setPromoQuotaCap({ channel, tier, capCount }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const t = normalizeTier(tier);
    const cap = Math.max(0, Math.floor(Number(capCount)));
    const key = `${ch}:${t}`;
    const cur = this.promoQuotas.get(key) || { channel: ch, tier: t, capCount: cap, reservedCount: 0, mintedCount: 0, updatedAt: nowSec };
    cur.capCount = cap;
    cur.updatedAt = nowSec;
    this.promoQuotas.set(key, cur);
    return { ...cur, remaining: Math.max(0, cur.capCount - cur.reservedCount - cur.mintedCount) };
  }

  async reservePromoQuota({ channel, cards }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const specs = normalizePromoCardSpecs(cards);
    if (!specs.length) return { reserved: true, specs: [] };
    const agg = new Map();
    for (const s of specs) agg.set(s.tier, (agg.get(s.tier) || 0) + s.count);
    for (const [tier, cnt] of agg.entries()) {
      const rec = this.promoQuotas.get(`${ch}:${tier}`);
      if (!rec || rec.reservedCount + rec.mintedCount + cnt > rec.capCount) {
        throw new QuestCardError('PROMO_CARD_QUOTA_EXHAUSTED', `推广发卡渠道 ${ch} 的 ${tier} 额度已耗尽`, 503);
      }
    }
    for (const [tier, cnt] of agg.entries()) {
      const rec = this.promoQuotas.get(`${ch}:${tier}`);
      rec.reservedCount += cnt;
      rec.updatedAt = nowSec;
    }
    return { reserved: true, specs };
  }

  async releasePromoQuota({ channel, cards }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const specs = normalizePromoCardSpecs(cards);
    for (const s of specs) {
      const rec = this.promoQuotas.get(`${ch}:${s.tier}`);
      if (rec) {
        rec.reservedCount = Math.max(0, rec.reservedCount - s.count);
        rec.updatedAt = nowSec;
      }
    }
    return { released: true };
  }

  async getPromoJob(channel, sourceRef) {
    const job = this.promoJobs.get(`${String(channel || '').trim().toUpperCase()}:${String(sourceRef || '').trim()}`);
    return job ? { ...job } : null;
  }

  async listPromoJobs({ status = null, channel = null, limit = 50 } = {}) {
    return rankedPage(this.promoJobs.values(), limit, (a, b) => b.createdAt - a.createdAt,
      j => (!status || j.status === status) && (!channel || j.channel === channel))
      .map((j) => ({ ...j }));
  }

  async enqueuePromoJob({ channel, sourceRef, recipientUserId, skuId = null, cards = [], roundId = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const ch = String(channel || '').trim().toUpperCase();
    const ref = String(sourceRef || '').trim();
    const key = `${ch}:${ref}`;
    if (this.promoJobs.has(key)) return { enqueued: false, job: { ...this.promoJobs.get(key) } };
    const job = {
      jobId: `qcpj_${randomHex(6)}`,
      channel: ch,
      sourceRef: ref,
      recipientUserId: String(recipientUserId || '').trim(),
      skuId: skuId ? String(skuId) : null,
      roundId: roundId !== null && roundId !== undefined ? Number(roundId) : null,
      cardsJson: JSON.stringify(Array.isArray(cards) ? cards : []),
      status: 'PENDING',
      errorDetail: null,
      createdAt: nowSec,
      updatedAt: nowSec,
    };
    this.promoJobs.set(key, job);
    return { enqueued: true, job: { ...job } };
  }

  async issuePromoCards(
    { channel, sourceRef, recipientUserId, walletAddress = null, skuId = null, cards, preReserved = false, sourceKind = null, roundId = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const ch = String(channel || '').trim().toUpperCase();
    const ref = String(sourceRef || '').trim();
    const uid = String(recipientUserId || '').trim();
    const cardSource = String(sourceKind || ch);
    if (!ch || !ref || !uid) throw new QuestCardError('BAD_REQUEST', 'channel, sourceRef, recipientUserId required', 400);
    const key = `${ch}:${ref}`;
    const existing = this.promoJobs.get(key);
    if (existing?.status === 'COMPLETED') {
      const existingCards = [...this.cards.values()]
        .filter((c) => c.sourceKind === cardSource && c.sourceRef === ref)
        .map(formatCardRecord);
      return { minted: false, alreadyCompleted: true, job: { ...existing }, cards: existingCards };
    }
    const specs = normalizePromoCardSpecs(cards);
    if (!specs.length) throw new QuestCardError('BAD_REQUEST', 'at least one valid card spec required', 400);
    const batchCounts = new Map();
    for (const spec of specs) {
      const pKey = supplyPoolKey(spec.tier, spec.tradable, cardSource);
      if (pKey) batchCounts.set(pKey, (batchCounts.get(pKey) || 0) + spec.count);
    }
    for (const [pKey, count] of batchCounts) this._checkBatch(pKey, count, roundId);
    const agg = new Map();
    for (const s of specs) agg.set(s.tier, (agg.get(s.tier) || 0) + s.count);
    for (const [tier, cnt] of agg.entries()) {
      const rec = this.promoQuotas.get(`${ch}:${tier}`);
      const ok = rec && (preReserved ? rec.reservedCount >= cnt : (rec.reservedCount + rec.mintedCount + cnt <= rec.capCount));
      if (!ok) {
        const exJob = existing || {
          jobId: `qcpj_${randomHex(6)}`,
          channel: ch,
          sourceRef: ref,
          recipientUserId: uid,
          skuId: skuId ? String(skuId) : null,
          cardsJson: JSON.stringify(specs),
          status: 'EXHAUSTED',
          errorDetail: `PROMO_CARD_QUOTA_EXHAUSTED:${ch}:${tier}`,
          createdAt: nowSec,
          updatedAt: nowSec,
        };
        exJob.status = 'EXHAUSTED';
        exJob.errorDetail = `PROMO_CARD_QUOTA_EXHAUSTED:${ch}:${tier}`;
        exJob.updatedAt = nowSec;
        this.promoJobs.set(key, exJob);
        throw new QuestCardError('PROMO_CARD_QUOTA_EXHAUSTED', `推广发卡渠道 ${ch} 的 ${tier} 额度已耗尽`, 503);
      }
    }
    for (const [tier, cnt] of agg.entries()) {
      const rec = this.promoQuotas.get(`${ch}:${tier}`);
      if (preReserved) rec.reservedCount -= cnt;
      rec.mintedCount += cnt;
      rec.updatedAt = nowSec;
    }
    const mintedCards = [];
    for (const s of specs) {
      for (let i = 0; i < s.count; i += 1) {
        const c = this._mintCard({
          userId: uid,
          walletAddress,
          tier: s.tier,
          tradable: s.tradable,
          fusable: s.fusable,
          sourceKind: cardSource,
          sourceRef: ref,
          roundId,
          enforceSupplyCap: false,
        }, nowSec);
        mintedCards.push(c);
      }
    }
    const job = existing || {
      jobId: `qcpj_${randomHex(6)}`,
      channel: ch,
      sourceRef: ref,
      recipientUserId: uid,
      skuId: skuId ? String(skuId) : null,
      cardsJson: JSON.stringify(specs),
      status: 'COMPLETED',
      errorDetail: null,
      createdAt: nowSec,
      updatedAt: nowSec,
    };
    job.status = 'COMPLETED';
    job.errorDetail = null;
    job.cardsJson = JSON.stringify(specs);
    job.updatedAt = nowSec;
    this.promoJobs.set(key, job);
    return { minted: true, alreadyCompleted: false, job: { ...job }, cards: mintedCards };
  }

  async processPendingPromoJobs({ nowSec = Math.floor(Date.now() / 1000), limit = 20, identityStore = null, broadcaster = null, orderLookup = null, preReservedLookup = null } = {}) {
    const summary = { completed: 0, review: 0, exhausted: 0, skipped: 0 };
    const pending = [...this.promoJobs.values()].filter((j) => j.status === 'PENDING').slice(0, limit);
    for (const job of pending) {
      let specs = [];
      try { specs = normalizePromoCardSpecs(JSON.parse(job.cardsJson || '[]')); } catch { specs = []; }
      if (!specs.length) {
        job.status = 'NEEDS_REVIEW';
        job.errorDetail = 'UNKNOWN_SKU_OR_EMPTY_CARDS';
        job.updatedAt = nowSec;
        summary.review += 1;
        continue;
      }
      const legacyId = String(job.recipientUserId || '').trim();
      let walletAddress = normalizeTonAddress(legacyId);
      if (!walletAddress && /^\d{1,20}$/.test(legacyId) && identityStore?.getBinding) {
        const binding = await identityStore.getBinding(legacyId, nowSec, { promotePending: false }).catch(() => null);
        if (!binding?.pending) walletAddress = normalizeTonAddress(binding?.walletAddress);
      }
      if (!walletAddress) {
        job.status = 'NEEDS_REVIEW';
        job.errorDetail = 'UNRESOLVABLE_RECIPIENT';
        job.updatedAt = nowSec;
        summary.review += 1;
        continue;
      }
      const uid = walletAddress;
      const dupCard = [...this.cards.values()].some((c) => c.sourceKind === job.channel && c.sourceRef === job.sourceRef);
      if (dupCard) {
        job.status = 'NEEDS_REVIEW';
        job.errorDetail = 'HISTORICAL_DUPLICATE_CONFLICT';
        job.updatedAt = nowSec;
        summary.review += 1;
        continue;
      }
      const preReserved = typeof preReservedLookup === 'function' ? Boolean(await preReservedLookup(job)) : false;
      const order = job.channel === 'CHEST_REFERRAL' && typeof orderLookup === 'function'
        ? await orderLookup(job.sourceRef).catch(() => null)
        : null;
      let jobRoundId = job.roundId ?? null;
      if (jobRoundId === null) {
        const airMatch = job.channel === 'ROUND_AIRDROP' ? /^airdrop:(\d+)$/.exec(job.sourceRef) : null;
        const srMatch = job.channel === 'STAKE_REFERRAL' ? /^(?:stake_ref|v17_sr):(\d+):/.exec(job.sourceRef) : null;
        const winMatch = job.channel === 'PREDICTION' ? /^win:(\d+):/.exec(job.sourceRef) : null;
        if (airMatch) jobRoundId = Number(airMatch[1]);
        else if (srMatch) jobRoundId = Number(srMatch[1]);
        else if (winMatch) jobRoundId = Number(winMatch[1]);
        else if (order?.roundId !== undefined && order?.roundId !== null) jobRoundId = Number(order.roundId);
      }
      try {
        await this.issuePromoCards({
          channel: job.channel,
          sourceRef: job.sourceRef,
          recipientUserId: uid,
          walletAddress,
          skuId: job.skuId,
          cards: specs,
          preReserved,
          roundId: jobRoundId,
        }, nowSec);
        summary.completed += 1;
        if (job.channel === 'CHEST_REFERRAL' && broadcaster) {
          if (typeof broadcaster.notifyReferralCardReward === 'function') {
            await broadcaster.notifyReferralCardReward({ order, recipientUserId: uid, cards: specs, sourceRef: job.sourceRef, nowSec }).catch(() => {});
          }
        }
      } catch (e) {
        if (e?.code === 'PROMO_CARD_QUOTA_EXHAUSTED') summary.exhausted += 1;
        else {
          job.status = 'NEEDS_REVIEW';
          job.errorDetail = String(e?.code || e?.message || 'JOB_ERROR').slice(0, 200);
          job.updatedAt = nowSec;
          summary.review += 1;
        }
      }
    }
    return summary;
  }

  async createStakeIntent(
    { userId, walletAddress, roundId, cardIds, baselineStakeRaw = '0' },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    this._releaseExpiredStakeIntents(nowSec);
    const uid = String(userId || '').trim();
    const rId = Number(roundId);
    if (!uid || !walletAddress || !Number.isInteger(rId) || rId < 1) {
      throw new QuestCardError('BAD_REQUEST', 'userId, walletAddress and valid roundId required', 400);
    }
    const wKey = addressKey(walletAddress);
    if (/^\d+$/.test(String(baselineStakeRaw)) && BigInt(baselineStakeRaw) > 0n) {
      throw new QuestCardError('ROUND_ALREADY_PARTICIPATED', '每轮只能锁仓冲关一次，不可追加或再次参与', 409);
    }
    const ids = [...new Set((Array.isArray(cardIds) ? cardIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (ids.length < 1 || ids.length > MAX_SLOTS_PER_ROUND) {
      throw new QuestCardError('SLOT_LIMIT_EXCEEDED', `单轮最多插入 ${MAX_SLOTS_PER_ROUND} 张冲关卡`, 400);
    }

    let usedSlots = 0;
    let usedFreeSlots = 0;
    for (const intent of this.stakeIntents.values()) {
      if (intent.roundId === rId && (intent.status === 'PENDING' || intent.status === 'VERIFIED') && (intent.userId === uid || intent.walletKey === wKey)) {
        usedSlots += intent.cardCount;
        usedFreeSlots += intent.freeCardCount;
      }
    }
    if (usedSlots > 0) {
      throw new QuestCardError('ROUND_ALREADY_PARTICIPATED', '本轮已有锁仓或待核验订单，请核验原单；每轮只能参与一次', 409);
    }
    if (usedSlots + ids.length > MAX_SLOTS_PER_ROUND) {
      throw new QuestCardError('SLOT_LIMIT_EXCEEDED', `本轮已占用 ${usedSlots} 个卡槽，最多插入 ${MAX_SLOTS_PER_ROUND} 张冲关卡`, 400);
    }

    const cards = ids.map((id) => this.cards.get(id)).filter(Boolean);
    if (cards.length !== ids.length) throw new QuestCardError('CARD_NOT_FOUND', '部分冲关卡不存在', 404);

    let freeCount = 0;
    let totalFace = 0n;
    let highestRank = 0;
    let highestTier = 'T1';
    for (const c of cards) {
      if (c.ownerUserId !== uid) throw new QuestCardError('FORBIDDEN', '只能使用自己持有的冲关卡', 403);
      if (c.status !== 'OWNED') throw new QuestCardError('CARD_NOT_AVAILABLE', '卡片处于挂单或已使用状态', 409);
      if (c.sourceKind === 'NEWBIE_FREE') freeCount += 1;
      totalFace += BigInt(c.faceValueRaw);
      const rank = QUEST_CARD_TIERS[c.tier].rank;
      if (rank > highestRank) {
        highestRank = rank;
        highestTier = c.tier;
      }
    }
    if (usedFreeSlots + freeCount > MAX_NEWBIE_FREE_SLOTS_PER_ROUND) {
      throw new QuestCardError('NEWBIE_SLOT_LIMIT', `新人免费白卡单轮最多插入 ${MAX_NEWBIE_FREE_SLOTS_PER_ROUND} 张，其他符合条件的卡（含绑定 T2）可占普通槽`, 400);
    }

    for (const c of cards) {
      c.status = 'LOCKED_IN_ROUND';
      c.lockedRoundId = rId;
      c.updatedAt = nowSec;
    }

    const safeBaseline = /^\d+$/.test(String(baselineStakeRaw || '0')) ? String(baselineStakeRaw) : '0';
    const intent = {
      intentId: `qsi_${randomHex(6)}`,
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
      expiresAt: nowSec + STAKE_INTENT_TTL_SEC,
      stakeTxHash: null,
      cardVerified: false,
      status: 'PENDING',
      createdAt: nowSec,
      updatedAt: nowSec,
    };
    this.stakeIntents.set(intent.intentId, intent);
    this._logEvent('STAKE_INTENT', ids[0], uid, { intentId: intent.intentId, roundId: rId, cardIds: ids, totalFaceRaw: intent.totalFaceRaw, expiresAt: intent.expiresAt }, nowSec);
    return { ...intent, requiredStakeA9Raw: intent.totalFaceRaw, totalSlotsUsedInRound: usedSlots + ids.length };
  }

  async cancelStakeIntent({ intentId, userId }, nowSec = Math.floor(Date.now() / 1000)) {
    this._releaseExpiredStakeIntents(nowSec);
    const intent = this.stakeIntents.get(String(intentId || '').trim());
    if (!intent) throw new QuestCardError('INTENT_NOT_FOUND', '未找到对应插卡预登记记录', 404);
    if (userId && intent.userId !== String(userId)) throw new QuestCardError('FORBIDDEN', '无权取消他人的插卡预登记', 403);
    if (intent.status === 'CANCELLED' || intent.status === 'EXPIRED') {
      return { ...intent, alreadyCancelled: true };
    }
    if (intent.status !== 'PENDING') throw new QuestCardError('INVALID_STATE', `intent is ${intent.status}`, 409);

    intent.status = 'CANCELLED';
    intent.updatedAt = nowSec;
    for (const cid of intent.cardIds) {
      const c = this.cards.get(cid);
      if (c && c.status === 'LOCKED_IN_ROUND') {
        c.status = 'OWNED';
        c.lockedRoundId = null;
        c.updatedAt = nowSec;
      }
    }
    this._logEvent('STAKE_INTENT_CANCEL', intent.cardIds[0], intent.userId, { intentId: intent.intentId }, nowSec);
    return { ...intent, alreadyCancelled: false };
  }

  async verifyStakeIntent(
    { intentId, userId, stakeTxHash, onchainStakeRaw, userReader = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    this._releaseExpiredStakeIntents(nowSec);
    const intent = this.stakeIntents.get(String(intentId || '').trim());
    if (!intent) throw new QuestCardError('INTENT_NOT_FOUND', '未找到对应插卡预登记记录', 404);
    if (userId && intent.userId !== String(userId)) throw new QuestCardError('FORBIDDEN', '无权核销他人的插卡记录', 403);
    if (intent.status === 'VERIFIED') return { ...intent, alreadyVerified: true, grantedDiscountVoucher: null };
    if (intent.status !== 'PENDING') throw new QuestCardError('INVALID_STATE', `intent is ${intent.status}`, 409);

    const txHashClean = String(stakeTxHash || '').trim();
    if (!txHashClean) {
      throw new QuestCardError('TX_HASH_REQUIRED', 'stakeTxHash required', 400);
    }

    if (this.requireOnchainVerification) {
      if (typeof userReader !== 'function') {
        throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上锁仓凭证读取器未配置，拒绝核销', 503);
      }
      let portfolio;
      try {
        portfolio = await userReader(intent.walletAddress, {
          fromRound: intent.roundId,
          toRound: intent.roundId,
          roundIds: [intent.roundId],
        });
      } catch (e) {
        throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', `链上锁仓凭证读取失败: ${e?.message || e}`, 503);
      }
      if (!portfolio?.ticketsAvailable) {
        throw new QuestCardError('ONCHAIN_VERIFIER_UNAVAILABLE', '链上锁仓凭证不可用，请稍后重试', 503);
      }
      const ticket = (portfolio.tickets || []).find((t) => Number(t.roundId) === intent.roundId);
      const chainPrincipal = BigInt(String(ticket?.amountRaw ?? ticket?.principalRaw ?? '0'));
      const requiredTotal = BigInt(intent.baselineStakeRaw || '0') + BigInt(intent.totalFaceRaw);
      if (chainPrincipal < requiredTotal) {
        throw new QuestCardError('ONCHAIN_TX_PENDING', '链上本轮锁仓金额尚未达到插卡所需额度，请稍后重试', 409);
      }
    } else {
      const paid = parsePositiveBigInt(onchainStakeRaw, 'onchainStakeRaw');
      if (paid < BigInt(intent.totalFaceRaw)) {
        throw new QuestCardError('STAKE_AMOUNT_MISMATCH', '链上锁仓金额小于所选冲关卡总额度', 400);
      }
    }

    this._assertAndClaimTxHashes([txHashClean], 'STAKE_VERIFY', intent.intentId, nowSec);

    intent.status = 'VERIFIED';
    intent.cardVerified = true;
    intent.stakeTxHash = txHashClean;
    intent.updatedAt = nowSec;
    for (const cid of intent.cardIds) {
      const c = this.cards.get(cid);
      if (c) {
        c.status = 'CONSUMED';
        c.updatedAt = nowSec;
      }
    }

    // 3-slot full-fill reward: grant 1 next-round 50% off market fee voucher (4% -> 2%)
    let totalVerifiedSlots = 0;
    for (const it of this.stakeIntents.values()) {
      if (it.roundId === intent.roundId && it.userId === intent.userId && it.status === 'VERIFIED') {
        totalVerifiedSlots += it.cardCount;
      }
    }
    let grantedDiscountVoucher = null;
    if (totalVerifiedSlots >= MAX_SLOTS_PER_ROUND) {
      const nextRoundId = intent.roundId + 1;
      const vKey = `${intent.userId}:${nextRoundId}`;
      if (!this.discountVouchers.has(vKey)) {
        grantedDiscountVoucher = {
          voucherId: `qdv_${randomHex(6)}`,
          userId: intent.userId,
          validRoundId: nextRoundId,
          feeBps: MARKET_DISCOUNT_FEE_BPS,
          status: 'AVAILABLE',
          usedListingId: null,
          createdAt: nowSec,
          updatedAt: nowSec,
        };
        this.discountVouchers.set(vKey, grantedDiscountVoucher);
      }
    }

    this._logEvent('STAKE_VERIFIED', intent.cardIds[0], intent.userId, { intentId: intent.intentId, stakeTxHash: intent.stakeTxHash, totalVerifiedSlots }, nowSec);
    return {
      ...intent,
      alreadyVerified: false,
      eligibleForHighTierDrops: QUEST_CARD_TIERS[intent.highestTier].rank >= 3,
      grantedDiscountVoucher,
    };
  }

  async isWalletCardVerifiedForRound(walletAddress, roundId) {
    const wKey = addressKey(walletAddress);
    const rId = Number(roundId);
    for (const it of this.stakeIntents.values()) {
      if (it.walletKey === wKey && it.roundId === rId && it.cardVerified) {
        return { verified: true, highestTier: it.highestTier, eligibleForHighTierDrops: QUEST_CARD_TIERS[it.highestTier].rank >= 3 };
      }
    }
    return { verified: false, highestTier: null, eligibleForHighTierDrops: false };
  }

  async createListing(
    { userId, walletAddress, cardId, askA9Raw },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    this._releaseExpiredLocks(nowSec);
    const uid = String(userId || '').trim();
    if (!uid || !walletAddress) throw new QuestCardError('BAD_REQUEST', 'userId and walletAddress required', 400);
    const ask = parsePositiveBigInt(askA9Raw, 'askA9Raw');
    if (ask < MIN_LISTING_PRICE_RAW) throw new QuestCardError('PRICE_TOO_LOW', '挂单价格不得低于 1 A9', 400);

    const card = this.cards.get(String(cardId || '').trim());
    if (!card) throw new QuestCardError('CARD_NOT_FOUND', '未找到对应冲关卡', 404);
    if (card.ownerUserId !== uid) throw new QuestCardError('FORBIDDEN', '只能挂售自己持有的冲关卡', 403);
    if (!card.tradable) throw new QuestCardError('CARD_NOT_TRADABLE', '新人免费白卡或官方兜底绑定卡不可挂售', 400);
    if (card.status !== 'OWNED') throw new QuestCardError('CARD_NOT_AVAILABLE', '该冲关卡当前不可挂售', 409);

    this._gate(card,{sellerUserId:uid,sellerWalletKey:addressKey(walletAddress)});
    card.status = 'LISTED';
    card.updatedAt = nowSec;
    const listing = {
      listingId: `qcl_${randomHex(6)}`,
      cardId: card.cardId,
      sellerUserId: uid,
      sellerWalletKey: addressKey(walletAddress),
      sellerWalletAddress: walletAddress,
      tier: card.tier,
      faceValueRaw: card.faceValueRaw,
      askA9Raw: ask.toString(),
      feeBps: MARKET_DEFAULT_FEE_BPS,
      status: 'OPEN',
      buyerUserId: null,
      buyerWalletKey: null,
      buyerWalletAddress: null,
      orderMemo: null,
      lockUntil: null,
      buyTxHash: null,
      feeTxHash: null,
      appliedVoucherId: null,
      lockedRoundId: null,
      lockedAt: null,
      paymentSubmitted: false,
      reconcileStatus: null,
      sellerNetA9Raw: null,
      teamFeeA9Raw: null,
      createdAt: nowSec,
      updatedAt: nowSec,
    };
    this.listings.set(listing.listingId, listing);
    this._logEvent('LIST', card.cardId, uid, { listingId: listing.listingId, askA9Raw: listing.askA9Raw }, nowSec);
    return formatListingRecord(listing);
  }

  async cancelListing({ userId, listingId }, nowSec = Math.floor(Date.now() / 1000)) {
    this._releaseExpiredLocks(nowSec);
    const listing = this.listings.get(String(listingId || '').trim());
    if (!listing) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    if (listing.sellerUserId !== String(userId || '').trim()) throw new QuestCardError('FORBIDDEN', '只能撤销自己的挂单', 403);
    if (listing.status === 'LOCKED') {
      throw new QuestCardError('LISTING_LOCKED', '该挂单已被买家锁定支付中，锁定期内禁止撤单', 409);
    }
    if (listing.status !== 'OPEN') throw new QuestCardError('INVALID_STATE', `listing is ${listing.status}`, 409);

    listing.status = 'CANCELLED';
    listing.updatedAt = nowSec;
    const card = this.cards.get(listing.cardId);
    if (card && card.status === 'LISTED') {
      card.status = 'OWNED';
      card.updatedAt = nowSec;
    }
    this._logEvent('CANCEL', listing.cardId, listing.sellerUserId, { listingId: listing.listingId }, nowSec);
    return formatListingRecord(listing);
  }

  async updateListingPrice({ userId, listingId, askA9Raw }, nowSec = Math.floor(Date.now() / 1000)) {
    this._releaseExpiredLocks(nowSec);
    const uid = String(userId || '').trim();
    const listing = this.listings.get(String(listingId || '').trim());
    if (!listing) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    if (listing.sellerUserId !== uid) throw new QuestCardError('FORBIDDEN', '只能修改自己的挂单价格', 403);
    if (listing.status === 'LOCKED') throw new QuestCardError('LISTING_LOCKED', '该挂单已被买家锁定支付中，锁定期内禁止改价', 409);
    if (listing.status !== 'OPEN') throw new QuestCardError('INVALID_STATE', `listing is ${listing.status}`, 409);

    const ask = parsePositiveBigInt(askA9Raw, 'askA9Raw');
    if (ask < MIN_LISTING_PRICE_RAW) throw new QuestCardError('PRICE_TOO_LOW', '挂单价格不得低于 1 A9', 400);
    this._gate(this.cards.get(listing.cardId),listing);
    const split = computeMarketSplit(ask, listing.feeBps);
    listing.askA9Raw = ask.toString();
    listing.sellerNetA9Raw = split.sellerNetA9Raw;
    listing.teamFeeA9Raw = split.teamFeeA9Raw;
    listing.updatedAt = nowSec;
    this._logEvent('REPRICE', listing.cardId, uid, { listingId: listing.listingId, askA9Raw: listing.askA9Raw, feeBps: split.feeBps }, nowSec);
    return formatListingRecord(listing);
  }

  async listUserMarketOrders({ userId, status = null, limit = 50, offset = 0, cursor = null } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    this._releaseExpiredLocks(nowSec);
    const uid = String(userId || '').trim();
    const { safeLimit, safeOffset } = clampPagination({ limit, offset });
    const cursorObj = decodeMarketCursor(cursor, 'orders');
    const offsetStart = cursorObj ? 0 : safeOffset;
    const rows = rankedPage(this.listings.values(), offsetStart + safeLimit + 1,
      (a, b) => b.createdAt - a.createdAt || (a.listingId < b.listingId ? 1 : a.listingId > b.listingId ? -1 : 0),
      l => (l.sellerUserId === uid || l.buyerUserId === uid) && (!status || l.status === status)
        && (!cursorObj || l.createdAt < cursorObj.createdAt
          || (l.createdAt === cursorObj.createdAt && l.listingId < cursorObj.listingId))).slice(offsetStart);
    return marketPage(rows, l => ({
      ...formatListingRecord(l), role: l.sellerUserId === uid ? 'seller' : 'buyer',
    }), { safeLimit, safeOffset, cursorObj });
  }

  async listMarketTradeHistory(options = {}, nowSec = Math.floor(Date.now() / 1000)) {
    const query = marketTradeQuery(options, nowSec);
    const items = rankedPage(this.listings.values(), query.limit + 1,
      (a, b) => b.updatedAt - a.updatedAt || (a.listingId < b.listingId ? 1 : a.listingId > b.listingId ? -1 : 0),
      listing => listing.status === 'FILLED' && listing.tier === query.tier
        && listing.updatedAt >= query.rangeStart && listing.updatedAt <= query.rangeEnd
        && (!query.cursor || listing.updatedAt < query.cursor.filledAt
          || (listing.updatedAt === query.cursor.filledAt && listing.listingId < query.cursor.listingId)))
      .map((listing) => ({ listingId: listing.listingId, tier: listing.tier, askA9Raw: String(listing.askA9Raw), filledAt: listing.updatedAt }));
    return marketTradePage(query, items);
  }

  async listMarketListings({ view, tier = null, limit = 50, offset = 0, cursor = null, roundId = null } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    this._releaseExpiredLocks(nowSec);
    const { safeLimit, safeOffset } = clampPagination({ limit, offset });
    const cursorObj = decodeMarketCursor(cursor, 'listings');
    const filterTier = tier ? normalizeTier(tier) : null;
    const stats = new Map();
    const offsetStart = cursorObj ? 0 : safeOffset;
    let totalOpen = 0;
    const include = l => {
      if (l.status !== 'OPEN') return false;
      if(starterCard(this.cards.get(l.cardId))&&!this._eligible(l.sellerUserId,l.sellerWalletKey))return false;
      if (view !== 'page' && TIER_ORDER.includes(l.tier)) {
        const stat = stats.get(l.tier);
        const value = BigInt(l.askA9Raw);
        if (!stat) stats.set(l.tier, { openCount: 1, floorA9Raw: value });
        else {
          stat.openCount++;
          if (value < stat.floorA9Raw) stat.floorA9Raw = value;
        }
      }
      if (view === 'floors' || (filterTier && l.tier !== filterTier)) return false;
      totalOpen++;
      return !cursorObj || afterListingCursor(l, cursorObj);
    };
    const rows = rankedPage(this.listings.values(), offsetStart + safeLimit + 1, (a, b) => {
      const diff = BigInt(a.askA9Raw) - BigInt(b.askA9Raw);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.listingId < b.listingId ? -1 : (a.listingId > b.listingId ? 1 : 0);
    }, include).slice(offsetStart);
    if (view === 'floors') return marketFloors(tier => stats.get(tier)?.floorA9Raw.toString());
    const paging = { safeLimit, safeOffset, cursorObj };
    if (view === 'page') return marketPage(rows, formatListingRecord, paging, { view });
    const recentTrades = rankedPage(this.listings.values(), 120,
      (a, b) => b.updatedAt - a.updatedAt || b.listingId.localeCompare(a.listingId), l => l.status === 'FILLED')
      .map(({ listingId, tier, askA9Raw, updatedAt }) => ({ listingId, tier, askA9Raw, filledAt: updatedAt }));
    const supplyCaps = roundId ? await this.getRoundSupplyStatus(roundId) : null;
    return marketPage(rows, formatListingRecord, paging, {
      totalOpen, stats, recentTrades, supplyCaps, teamWalletAddress: this.teamWalletAddress,
    });
  }

  async lockListingForBuy(
    { listingId, buyerUserId, buyerWalletAddress, currentRoundId = null },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const teamWallet = this._requireTeamWallet();
    this._releaseExpiredLocks(nowSec);
    const uid = String(buyerUserId || '').trim();
    if (!uid || !buyerWalletAddress) throw new QuestCardError('BAD_REQUEST', 'buyerUserId and buyerWalletAddress required', 400);
    const listing = this.listings.get(String(listingId || '').trim());
    if (!listing) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    if (listing.status !== 'OPEN') throw new QuestCardError('LISTING_UNAVAILABLE', '该挂单已被抢先锁定或成交', 409);

    const bKey = addressKey(buyerWalletAddress);
    this._gate(this.cards.get(listing.cardId),listing,uid,bKey);
    if (listing.sellerUserId === uid || listing.sellerWalletKey === bKey) {
      throw new QuestCardError('SELF_TRADE_FORBIDDEN', '严禁自买自卖', 400);
    }
    const activeLocks = [...this.listings.values()].filter(item => item.status === 'LOCKED'
      && (item.buyerUserId === uid || item.buyerWalletKey === bKey)).length;
    if (activeLocks >= MARKET_MAX_BUYER_LOCKS) {
      throw new QuestCardError('BUYER_LOCK_LIMIT', '待处理订单过多，请先完成或等待原订单处理', 409);
    }

    let feeBps = MARKET_DEFAULT_FEE_BPS;
    let appliedVoucherId = null;
    if (currentRoundId) {
      const vKey = `${uid}:${Number(currentRoundId)}`;
      const voucher = this.discountVouchers.get(vKey);
      if (voucher && voucher.status === 'AVAILABLE') {
        voucher.status = 'LOCKED';
        voucher.usedListingId = listing.listingId;
        voucher.updatedAt = nowSec;
        feeBps = voucher.feeBps;
        appliedVoucherId = voucher.voucherId;
      }
    }

    const split = computeMarketSplit(listing.askA9Raw, feeBps);
    const memo = `A9MKT:${listing.listingId}:${randomHex(4)}`;
    listing.status = 'LOCKED';
    listing.buyerUserId = uid;
    listing.buyerWalletKey = bKey;
    listing.buyerWalletAddress = buyerWalletAddress;
    listing.orderMemo = memo;
    listing.feeBps = split.feeBps;
    listing.sellerNetA9Raw = split.sellerNetA9Raw;
    listing.teamFeeA9Raw = split.teamFeeA9Raw;
    listing.appliedVoucherId = appliedVoucherId;
    listing.lockedRoundId = currentRoundId ? Number(currentRoundId) : null;
    listing.lockedAt = nowSec;
    listing.paymentSubmitted = false;
    listing.reconcileStatus = null;
    listing.lockUntil = nowSec + MARKET_LOCK_TTL_SEC;
    listing.updatedAt = nowSec;

    this._logEvent('LOCK', listing.cardId, uid, { listingId: listing.listingId, memo, lockUntil: listing.lockUntil, feeBps: split.feeBps, appliedVoucherId }, nowSec);
    return {
      listing: formatListingRecord(listing),
      appliedVoucherId,
      frontendCountdownSec: MARKET_FRONTEND_COUNTDOWN_SEC,
      backendLockSec: MARKET_LOCK_TTL_SEC,
      dualTransferPlan: {
        memo,
        sellerTransfer: { to: listing.sellerWalletAddress, a9AmountRaw: split.sellerNetA9Raw, memo },
        teamFeeTransfer: { to: teamWallet, a9AmountRaw: split.teamFeeA9Raw, memo },
      },
    };
  }

  async prepareListingPayment({ listingId, buyerUserId, walletAddress, memo }, nowSec = Math.floor(Date.now() / 1000)) {
    const listing = this.listings.get(String(listingId || '').trim());
    const uid = String(buyerUserId || '').trim();
    if (!listing || listing.status !== 'LOCKED' || listing.buyerUserId !== uid
        || addressKey(listing.buyerWalletAddress) !== addressKey(walletAddress)
        || listing.orderMemo !== String(memo || '').trim()
        || !listing.lockUntil || listing.lockUntil <= nowSec + 30
        || listing.paymentSubmitted || listing.reconcileStatus) {
      throw new QuestCardError('PAYMENT_NOT_PREPARABLE', '该订单无法发起付款，请查询原单', 409);
    }
    this._gate(this.cards.get(listing.cardId),listing,uid,listing.buyerWalletKey);
    listing.reconcileStatus = 'PAYMENT_PREPARED_BOUNDED';
    listing.updatedAt = nowSec;
    return { prepared: true, lockUntil: listing.lockUntil };
  }

  async confirmListingTrade(
    { listingId, buyerUserId, txHash, sellerPaidA9Raw, teamFeePaidA9Raw, memo, paymentSubmitted = false },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const teamWallet = this._requireTeamWallet();
    const listing = this.listings.get(String(listingId || '').trim());
    if (!listing) throw new QuestCardError('LISTING_NOT_FOUND', '未找到对应挂单', 404);
    const uid = String(buyerUserId || '').trim();
    // 越权保护（IDOR）：已由其他人锁定或已成交的订单，仅买家本人有权查看或确认，严禁污染退款队列
    if (listing.buyerUserId && listing.buyerUserId !== uid) {
      throw new QuestCardError('FORBIDDEN', '仅买家本人可查看或确认该订单', 403);
    }
    if (listing.status === 'FILLED') {
      if (listing.buyerUserId !== uid) throw new QuestCardError('FORBIDDEN', '仅买家本人可查看或确认该订单', 403);
      return { listing: formatListingRecord(listing), alreadyFilled: true };
    }

    const alreadySubmitted = Boolean(listing.paymentSubmitted);
    const paymentPrepared = ['PAYMENT_PREPARED', 'PAYMENT_PREPARED_BOUNDED'].includes(listing.reconcileStatus);
    if (listing.status !== 'LOCKED' || listing.buyerUserId !== uid) {
      if (String(txHash || '').trim()) {
        this._logEvent('REFUND_QUEUE', listing.cardId, uid, { listingId: listing.listingId, txHash, reason: 'LOCK_EXPIRED_OR_NOT_OWNER', sellerPaidA9Raw, teamFeePaidA9Raw }, nowSec);
      }
      throw new QuestCardError('LOCK_EXPIRED', '锁单已超时失效，该笔支付已记入异常核对队列', 409);
    }
    if (listing.lockUntil && nowSec > listing.lockUntil && !alreadySubmitted && !paymentPrepared) {
      this._releaseExpiredLocks(nowSec);
      this._logEvent('REFUND_QUEUE', listing.cardId, uid, { listingId: listing.listingId, txHash, reason: 'LOCK_EXPIRED_AT_CONFIRM', sellerPaidA9Raw, teamFeePaidA9Raw }, nowSec);
      throw new QuestCardError('LOCK_EXPIRED', '锁单已超时失效，该笔支付已记入异常核对队列', 409);
    }
    if (String(memo || '').trim() !== listing.orderMemo) {
      throw new QuestCardError('PAYMENT_MEMO_MISMATCH', '支付备注不匹配', 400);
    }

    if (paymentSubmitted && !alreadySubmitted) {
      if (this.requireOnchainVerification && !paymentPrepared) {
        throw new QuestCardError('PAYMENT_PREPARATION_REQUIRED', '请先发起付款准备后再提交确认', 409);
      }
      listing.paymentSubmitted = true;
      listing.updatedAt = nowSec;
    }

    let realTxHash = null;
    let feeTxHash = null;
    let txHashesToClaim = [];
    if (this.requireOnchainVerification) {
      if (txHash) this._assertTxHashesUnused([txHash]);
      let proof;
      try {
        proof = await requireOnchainTransfers({
          verifier: this.onchainTransferVerifier,
          required: true,
          senderAddress: listing.buyerWalletAddress,
          expectedTransfers: [
            { destination: listing.sellerWalletAddress, minAmountRaw: listing.sellerNetA9Raw, memo: listing.orderMemo },
            { destination: teamWallet, minAmountRaw: listing.teamFeeA9Raw, memo: listing.orderMemo },
          ],
          minUtime: listing.lockedAt || listing.createdAt,
        });
      } catch (e) {
        if (e?.code === 'PARTIAL_PAYMENT_DETECTED') {
          listing.paymentSubmitted = true;
          listing.reconcileStatus = 'PARTIAL_PAYMENT';
          listing.updatedAt = nowSec;
          this._logEvent('PARTIAL_PAYMENT_RECONCILE', listing.cardId, uid, {
            listingId: listing.listingId,
            matchedTransfers: e.matchedTransfers || [],
            txHashes: e.txHashes || [],
          }, nowSec);
        } else if (e?.hasPaymentEvidence || (e?.code === 'ONCHAIN_TX_PENDING' && paymentSubmitted)) {
          listing.paymentSubmitted = true;
          listing.updatedAt = nowSec;
        }
        throw e;
      }
      realTxHash = proof.txHash;
      feeTxHash = proof.feeTxHash || proof.txHash;
      txHashesToClaim = proof.txHashes;
    } else {
      if (!String(txHash || '').trim()) throw new QuestCardError('TX_HASH_REQUIRED', 'txHash required', 400);
      const sPaid = parsePositiveBigInt(sellerPaidA9Raw, 'sellerPaidA9Raw');
      const tPaid = BigInt(String(teamFeePaidA9Raw ?? '0'));
      if (sPaid < BigInt(listing.sellerNetA9Raw) || tPaid < BigInt(listing.teamFeeA9Raw)) {
        this._logEvent('REFUND_QUEUE', listing.cardId, uid, { listingId: listing.listingId, txHash, reason: 'UNDERPAID', sellerPaidA9Raw, teamFeePaidA9Raw }, nowSec);
        throw new QuestCardError('PAYMENT_UNDERPAID', '实付 A9 金额不足，已记入异常核对队列', 400);
      }
      realTxHash = String(txHash).trim();
      feeTxHash = realTxHash;
      txHashesToClaim = [realTxHash];
    }

    this._gate(this.cards.get(listing.cardId),listing,uid,listing.buyerWalletKey);
    this._assertAndClaimTxHashes(txHashesToClaim, 'MARKET_FILL', listing.listingId, nowSec);

    listing.status = 'FILLED';
    listing.buyTxHash = realTxHash;
    listing.feeTxHash = feeTxHash;
    listing.reconcileStatus = null;
    listing.updatedAt = nowSec;
    const card = this.cards.get(listing.cardId);
    if (card) {
      card.ownerUserId = listing.buyerUserId;
      card.ownerWalletKey = listing.buyerWalletKey;
      card.status = 'OWNED';
      card.updatedAt = nowSec;
    }
    // 消费锁单时冻结的专属折扣券（跨轮确认也严格按锁单快照执行）
    if (listing.appliedVoucherId) {
      for (const v of this.discountVouchers.values()) {
        if (v.voucherId === listing.appliedVoucherId && (v.status === 'LOCKED' || v.status === 'AVAILABLE')) {
          v.status = 'USED';
          v.usedListingId = listing.listingId;
          v.updatedAt = nowSec;
        }
      }
    }
    this._logEvent('FILL', listing.cardId, uid, { listingId: listing.listingId, txHash: listing.buyTxHash, feeTxHash: listing.feeTxHash, askA9Raw: listing.askA9Raw, teamFeeA9Raw: listing.teamFeeA9Raw }, nowSec);
    return { listing: formatListingRecord(listing), card: formatCardRecord(card), alreadyFilled: false };
  }

  async buyOfficialCapCard(
    { userId, walletAddress, tier, txHash, paidA9Raw, memo = null, minUtime = 0 },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const teamWallet = this._requireTeamWallet();
    const t = normalizeTier(tier);
    const spec = QUEST_CARD_TIERS[t];
    if (!spec.officialCapPriceRaw) {
      throw new QuestCardError('CAP_VALVE_UNAVAILABLE', `${t} 无官方封顶价兜底通道，请直接在集市购买`, 400);
    }

    let realTxHash = null;
    let paidStr = spec.officialCapPriceRaw;
    if (this.requireOnchainVerification) {
      if (!memo || !new RegExp(`^cap:${t}:\\d+$`).test(String(memo).trim())) {
        throw new QuestCardError('CAP_MEMO_INVALID', `官方封顶购卡 memo 缺失或格式错误（须为 cap:${t}:<ts>）`, 400);
      }
      if (txHash) this._assertTxHashesUnused([txHash]);
      const proof = await requireOnchainTransfers({
        verifier: this.onchainTransferVerifier,
        required: true,
        senderAddress: walletAddress,
        expectedTransfers: [{ destination: teamWallet, minAmountRaw: spec.officialCapPriceRaw, memo: String(memo).trim() }],
        minUtime,
      });
      realTxHash = proof.txHash;
      this._assertAndClaimTxHashes(proof.txHashes, 'OFFICIAL_CAP', `${userId}:${t}`, nowSec);
    } else {
      const paid = parsePositiveBigInt(paidA9Raw, 'paidA9Raw');
      if (paid < BigInt(spec.officialCapPriceRaw)) {
        throw new QuestCardError('PAYMENT_UNDERPAID', `官方封顶价需支付 ${spec.officialCapPriceRaw} raw A9`, 400);
      }
      if (!String(txHash || '').trim()) throw new QuestCardError('TX_HASH_REQUIRED', 'txHash required', 400);
      realTxHash = String(txHash).trim();
      paidStr = paid.toString();
      this._assertAndClaimTxHashes([realTxHash], 'OFFICIAL_CAP', `${userId}:${t}`, nowSec);
    }

    const card = this._mintCard(
      {
        userId,
        walletAddress,
        tier: t,
        tradable: false, // Official cap card is strictly bound & non-tradable
        fusable: false,
        sourceKind: 'OFFICIAL_CAP',
        sourceRef: realTxHash,
      },
      nowSec,
    );
    this._logEvent('OFFICIAL_CAP', card.cardId, userId, { tier: t, txHash: realTxHash, paidA9Raw: paidStr, teamWalletAddress: teamWallet }, nowSec);
    return { card, paidA9Raw: paidStr, teamWalletAddress: teamWallet };
  }
}
