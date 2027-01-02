// A9 Protocol v15/v16 — Unified Chest Mall & Viral Social Assist Engine (Zero Contract Changes).
//
// Two unified chest flows backed by one ledger & one social assist link (/c/chest/:chestId):
//   1) FREE_TIER  : Instant Bronze Starter (200 A9, 0 assists) -> Silver Co-Op (1,000 A9, 2 assists)
//                   -> Gold Squad (8,000 A9, 10 assists, >=30 GRAM self+invitees volume)
//                   -> Platinum Community (40,000 A9, 60 assists, >=300 GRAM, >=50 TG members)
//                   -> Diamond Captain (200,000 A9, 300 assists, >=2,000 GRAM, >=200 TG members).
//                   Paid friend acceleration: 1 completed paid chest order by a direct invitee = +3 assists.
//   2) Paid orders use versioned SKUs. SHOP_BOOST is only for historical orders.
//
// Anti-sybil guardrails on assistChest():
//   - Authenticated Telegram user + bound TON wallet (ton_proof)
//   - On-chain wallet account state MUST be 'active' (filters empty batch-generated wallets)
//   - Self-assist blocked (helperUserId !== ownerUserId && helperWalletKey !== ownerWalletKey)
//   - Unique per (chestId, helperWalletKey), per (chestId, helperUserId), and lifetime per (ownerUserId, helperWalletKey)
//   - Daily cap: max 3 assists per helper wallet per UTC day
//   - Auto-grants starter Bronze #1 to helpers who have not claimed starter chests yet!

import { parseDecimalUnits, formatUnits } from './money.mjs';
import { addressKey } from './ton-address.mjs';
import { fixedChestDetails, POOL_TIERS, REALM_S53_TIERS, BLIND_CHEST_TIERS, BLIND_CHEST_HISTORY, BLIND_CHEST_VERSION, FIXED_CHEST_VERSION } from './paid-chest-rewards.mjs';
import { randomHex } from './auth.mjs';
import { utcDayFromSec } from './growth-engine.mjs';
import {
  QUEST_CARD_TIERS,
  FREE_CHEST_CARD_REWARDS,
  CAPTAIN_FOUNDING_CARD_REWARDS,
  computeWarmupChestCards,
} from './quest-card-engine.mjs';

export const A9_RAW = 1_000_000_000n;
export const TON_NANO = 1_000_000_000n;
export const SHOP_BOOST_TTL_SEC = 24 * 3600;
export const MAX_DAILY_ASSISTS_PER_WALLET = 3;
export const PAID_REFERRAL_ASSIST_BONUS = 3;
export const CAPTAIN_FOUNDING_BONUS_RAW = 5_000n * A9_RAW; // 5,000 A9
export const CAPTAIN_MIN_TG_MEMBERS = 50;
export const CAPTAIN_MIN_TEAM_MEMBERS = 3;
export const WARMUP_CHEST_BASE_A9_RAW = 300n * A9_RAW; // 300 A9 at min valid invites
export const WARMUP_CHEST_STEP_A9_RAW = 200n * A9_RAW; // +200 A9 per extra valid invite
export const WARMUP_CHEST_MIN_INVITES = 2;
export const WARMUP_CHEST_MAX_INVITES = 5;
export const CHEST_DELIVERY_GAS_GRAM = '0.06';
export const CHEST_DELIVERY_GAS_NANO = String(parseDecimalUnits(CHEST_DELIVERY_GAS_GRAM));
export const CHEST_REFUND_GAS_GRAM = '0.03';
export const CHEST_REFUND_GAS_NANO = String(parseDecimalUnits(CHEST_REFUND_GAS_GRAM));

export class ChestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const PAID_CHEST_CRIT_TIERS = Object.freeze([
  { key: 'normal', labelZh: '基础区间', labelEn: 'Standard Range', weight: 75, minRatio: 0.0, maxRatio: 0.15, isCrit: false },
  { key: 'lucky', labelZh: '高区加赠', labelEn: 'High Range Bonus', weight: 20, minRatio: 0.15, maxRatio: 0.45, isCrit: false },
  { key: 'jackpot', labelZh: '手气爆棚', labelEn: 'Top Range Roll', weight: 5, minRatio: 0.45, maxRatio: 1.0, isCrit: true },
]);

function secureRandomUnit() {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0] / 0x100000000;
}

export function rollPaidChestBonusRaw(maxBoostA9Raw, randomFn = null) {
  const maxBonus = BigInt(String(maxBoostA9Raw || '0'));
  if (maxBonus <= 0n) {
    return { bonusRaw: 0n, critTier: 'normal', isCrit: false, ratioBps: 0 };
  }
  const draw = () => {
    const raw = typeof randomFn === 'function' ? Number(randomFn()) : secureRandomUnit();
    if (!Number.isFinite(raw)) return 0;
    return Math.max(0, Math.min(0.9999999999, raw));
  };
  const rollPct = draw() * 100;
  let acc = 0;
  let chosen = PAID_CHEST_CRIT_TIERS[0];
  for (const tier of PAID_CHEST_CRIT_TIERS) {
    acc += tier.weight;
    if (rollPct < acc) {
      chosen = tier;
      break;
    }
  }
  const ratio = chosen.minRatio + draw() * (chosen.maxRatio - chosen.minRatio);
  const ratioBps = Math.max(0, Math.min(10000, Math.round(ratio * 10000)));
  const maxWholeA9 = maxBonus / A9_RAW;
  const bonusRaw = maxWholeA9 > 0n
    ? ((maxWholeA9 * BigInt(ratioBps)) / 10000n) * A9_RAW
    : (maxBonus * BigInt(ratioBps)) / 10000n;
  return { bonusRaw, critTier: chosen.key, isCrit: chosen.isCrit, ratioBps };
}

export function classifyPaidCritTier(boostA9Raw, maxBoostA9Raw) {
  const boost = BigInt(String(boostA9Raw || '0'));
  const maxBonus = BigInt(String(maxBoostA9Raw || '0'));
  if (boost <= 0n || maxBonus <= 0n) {
    return { critTier: 'normal', isCrit: false, ratioBps: 0 };
  }
  const ratioBps = Number((boost * 10000n) / maxBonus);
  if (ratioBps >= 4500) return { critTier: 'jackpot', isCrit: true, ratioBps };
  if (ratioBps >= 1500) return { critTier: 'lucky', isCrit: false, ratioBps };
  return { critTier: 'normal', isCrit: false, ratioBps };
}

export function maskCritActor(userId, walletKey = null) {
  const w = String(walletKey || '').trim();
  if (w.length >= 10) {
    const tail = w.includes(':') ? w.split(':').pop() : w;
    if (tail && tail.length >= 8) return `${tail.slice(0, 4)}...${tail.slice(-4)}`;
  }
  const u = String(userId || '').trim();
  if (u.length >= 4) return `TG·**${u.slice(-4)}`;
  return 'A9·玩家';
}

// Only the tier, labels, principal and fixed delivery vary by product.
// Keep the price lookup keyed by principal, never by the fee-inclusive total.
function paidChest(tier, zh, en, priceGram, baseA9) {
  const skuId = 'chest_' + tier;
  const price = parseDecimalUnits(priceGram);
  const total = price + BigInt(CHEST_DELIVERY_GAS_NANO);
  const baseA9Raw = String(parseDecimalUnits(baseA9));
  return Object.freeze({
    skuId, tier, zh, en, priceGram, priceNano: String(price),
    deliveryFeeGram: CHEST_DELIVERY_GAS_GRAM, deliveryFeeNano: CHEST_DELIVERY_GAS_NANO,
    totalPayGram: formatUnits(total), totalPayNano: String(total),
    baseA9, baseA9Raw, maxA9: baseA9,
    requiredAssists: 0, initBoostBps: 0, maxBoostBps: 0,
    maxBoostA9: '0', maxBoostA9Raw: '0', maxSupply: null,
    ...fixedChestDetails(skuId, baseA9Raw, QUEST_CARD_TIERS),
  });
}

const shopTiers = new Map([
  paidChest('bronze', '青铜宝箱', 'Bronze Chest', '0.99', '1500'),
  paidChest('silver', '白银宝箱', 'Silver Chest', '4.99', '8000'),
  paidChest('gold', '黄金宝箱', 'Gold Chest', '9.99', '17500'),
  paidChest('platinum', '白金宝箱', 'Platinum Chest', '19.99', '37000'),
  paidChest('diamond', '钻石宝箱', 'Diamond Chest', '99.99', '195000'),
  paidChest('legendary', '传说宝箱', 'Legendary Chest', '500', '1025000'),
].map(sku => [sku.tier, sku]));
export const shopChestSpec = tier => shopTiers.get(tier) || null;
export const CHEST_HOLDING_TIERS = Object.freeze([...shopTiers.keys()]);
export const CHEST_MALL_CATALOG = Object.freeze(Object.fromEntries(
  [...shopTiers.values()].map(sku => [sku.skuId, sku]),
));
export const CHEST_MALL_NANO_TO_SKU = Object.freeze(Object.fromEntries(
  [...shopTiers.values()].map(sku => [sku.priceNano, sku.skuId]),
));

// Never infer a V3 SKU from the principal. Two prices overlap with the old catalog.
export const BLIND_CHEST_ARCHIVE = Object.freeze(Object.fromEntries(BLIND_CHEST_HISTORY.map(spec => {
  const price = parseDecimalUnits(spec.priceGram);
  const total = price + BigInt(CHEST_DELIVERY_GAS_NANO);
  const base = parseDecimalUnits(spec.baseA9);
  const cap = parseDecimalUnits(spec.maxA9) - base;
  return [spec.skuId, Object.freeze({
    ...spec, chestRewardVersion: BLIND_CHEST_VERSION,
    priceNano: String(price), deliveryFeeGram: CHEST_DELIVERY_GAS_GRAM, deliveryFeeNano: CHEST_DELIVERY_GAS_NANO,
    totalPayGram: formatUnits(total), totalPayNano: String(total),
    baseA9Raw: String(base), maxA9Raw: String(base + cap), maxBoostA9: formatUnits(cap), maxBoostA9Raw: String(cap),
    requiredAssists: 0, initBoostBps: 0, maxBoostBps: 0, maxSupply: null, cardQuotaA9Raw: null,
    guaranteedCardsZh: '见完整概率表', guaranteedCardsEn: 'See all outcomes',
  })];
})));
export const BLIND_CHEST_CATALOG = Object.freeze(Object.fromEntries(
  BLIND_CHEST_TIERS.map(({skuId})=>[skuId,BLIND_CHEST_ARCHIVE[skuId]])));
export const POOL_CATALOG=Object.freeze(Object.fromEntries(POOL_TIERS.map(p=>[p.skuId,BLIND_CHEST_ARCHIVE[p.skuId]])));
export const REALM_S53_CATALOG = Object.freeze(Object.fromEntries(
  REALM_S53_TIERS.map(({skuId})=>[skuId,BLIND_CHEST_ARCHIVE[skuId]])));
export const ALL_CHEST_CATALOG = Object.freeze({ ...CHEST_MALL_CATALOG, ...BLIND_CHEST_ARCHIVE });
export function getChestCatalog(version = FIXED_CHEST_VERSION, edition = 'v10') {
  if (edition==='f40' && version===BLIND_CHEST_VERSION) return POOL_CATALOG;
  if (edition==='v11' && version===BLIND_CHEST_VERSION) return REALM_S53_CATALOG;
  if (edition!=='v10') throw Error('Unsupported realm edition');
  if (version === BLIND_CHEST_VERSION) return BLIND_CHEST_CATALOG;
  if (version === FIXED_CHEST_VERSION) return CHEST_MALL_CATALOG;
  throw new Error('Unknown paid chest reward version');
}

function freeChest(tier, zh, en, reward, { assists, volume = 0n, members = 0, pending = false }) {
  return {
    key: tier + ':1', tier, slotIndex: 1, zh, en, rewardA9Raw: String(reward * A9_RAW),
    requiredAssists: assists, minVolumeNano: String(volume * TON_NANO),
    minTgMembers: members, goesToPendingVault: pending,
  };
}

export const FREE_CHEST_CHAIN = Object.freeze([
  freeChest('bronze', '青铜新手箱', 'Bronze Starter Chest', 200n, { assists: 0, pending: true }),
  freeChest('silver', '白银双人箱', 'Silver Co-Op Chest', 1_000n, { assists: 2, pending: true }),
  freeChest('gold', '黄金小队长箱', 'Gold Squad Chest', 8_000n, { assists: 10, volume: 30n }),
  freeChest('platinum', '白金社区长箱', 'Platinum Community Chest', 40_000n, { assists: 60, volume: 300n, members: 50 }),
  freeChest('diamond', '钻石大群主箱', 'Diamond Captain Chest', 200_000n, { assists: 300, volume: 2_000n, members: 200 }),
]);

export function findFreeChestSpec(tier, slotIndex = 1) {
  return FREE_CHEST_CHAIN.find((c) => c.tier === tier && c.slotIndex === Number(slotIndex)) || null;
}

export function nextFreeChestSpec(tier, slotIndex = 1) {
  const idx = FREE_CHEST_CHAIN.findIndex((c) => c.tier === tier && c.slotIndex === Number(slotIndex));
  return idx >= 0 && idx + 1 < FREE_CHEST_CHAIN.length ? FREE_CHEST_CHAIN[idx + 1] : null;
}

/**
 * 统一统计用户累计持有的 6 种宝箱数量（用于图鉴「宝箱持有」系列解锁）：
 * - FREE_TIER（免费助力链）：仅已开启（OPENED）计入
 * - SHOP_BOOST（商城膨胀箱）：非 CANCELLED 计入，按 orderId 去重
 * - completedShopOrders（含 INSTANT 直接开箱与 BOOST 已成交商城订单）：按 orderId 去重补齐
 */
export function summarizeUserChestHoldings({ freeChests = [], shopChests = [], completedShopOrders = [] } = {}) {
  const counts = { bronze: 0, silver: 0, gold: 0, platinum: 0, diamond: 0, legendary: 0 };
  const seenOrderIds = new Set();

  for (const c of Array.isArray(freeChests) ? freeChests : []) {
    const t = String(c?.tier || '').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(counts, t) && c?.status === 'OPENED') {
      counts[t] += 1;
    }
  }

  for (const c of Array.isArray(shopChests) ? shopChests : []) {
    if (c?.status === 'CANCELLED') continue;
    const t = String(c?.tier || '').toLowerCase();
    if (c?.orderId) seenOrderIds.add(String(c.orderId));
    if (Object.prototype.hasOwnProperty.call(counts, t)) {
      counts[t] += 1;
    }
  }

  for (const o of Array.isArray(completedShopOrders) ? completedShopOrders : []) {
    if (o?.status !== 'COMPLETED') continue;
    const oid = o?.orderId ? String(o.orderId) : null;
    if (oid && seenOrderIds.has(oid)) continue;
    const skuId = o?.skuId || CHEST_MALL_NANO_TO_SKU[String(o?.tonNano ?? '')] || null;
    const tier = String(o?.tier || (skuId ? ALL_CHEST_CATALOG[skuId]?.tier : '') || '').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(counts, tier)) {
      if (oid) seenOrderIds.add(oid);
      counts[tier] += o.orderId === 0 ? (o.quantity ?? 1) : 1;
    }
  }

  const distinctTypes = CHEST_HOLDING_TIERS.filter((k) => counts[k] > 0).length;
  const total = CHEST_HOLDING_TIERS.reduce((sum, k) => sum + counts[k], 0);
  return { ...counts, distinctTypes, total };
}

export function computeShopBoostForAssists(pack, assistsCount) {
  const base = BigInt(pack.baseA9Raw);
  const maxBoost = BigInt(pack.maxBoostA9Raw);
  const initBoost = (base * BigInt(pack.initBoostBps)) / 10000n;
  const req = Math.max(1, Number(pack.requiredAssists));
  const clamped = Math.max(0, Math.min(req, Number(assistsCount || 0)));
  if (clamped >= req) return maxBoost;
  const remaining = maxBoost > initBoost ? maxBoost - initBoost : 0n;
  return initBoost + (remaining * BigInt(clamped)) / BigInt(req);
}

export function computeWarmupChestReward(validInvites, cfg = {}) {
  const minInv = Math.max(1, Math.floor(Number(cfg.minInvites ?? WARMUP_CHEST_MIN_INVITES) || WARMUP_CHEST_MIN_INVITES));
  const maxInv = Math.max(minInv, Math.floor(Number(cfg.maxInvites ?? WARMUP_CHEST_MAX_INVITES) || WARMUP_CHEST_MAX_INVITES));
  const base = BigInt(String(cfg.baseA9Raw ?? WARMUP_CHEST_BASE_A9_RAW));
  const step = BigInt(String(cfg.stepA9Raw ?? WARMUP_CHEST_STEP_A9_RAW));
  const maxBoost = BigInt(maxInv - minInv) * step;
  const cur = Math.max(0, Math.floor(Number(validInvites || 0) || 0));
  if (cur <= minInv) {
    return { baseA9Raw: base, boostA9Raw: 0n, maxBoostA9Raw: maxBoost, totalA9Raw: cur >= minInv ? base : 0n, minInvites: minInv, maxInvites: maxInv };
  }
  const extra = Math.min(cur - minInv, maxInv - minInv);
  const boost = BigInt(extra) * step;
  return { baseA9Raw: base, boostA9Raw: boost, maxBoostA9Raw: maxBoost, totalA9Raw: base + boost, minInvites: minInv, maxInvites: maxInv };
}

export function formatChestRecord(c) {
  if (!c) return null;
  const isWarmup = c.source === 'WARMUP_ROUND';
  const slot = Number(c.slotIndex || 1);
  const spec = c.source === 'FREE_TIER'
    ? findFreeChestSpec(c.tier, c.slotIndex)
    : isWarmup
      ? null
      : shopChestSpec(c.tier);
  return {
    chestId: c.chestId,
    ownerUserId: c.ownerUserId,
    ownerWalletKey: c.ownerWalletKey || null,
    source: c.source,
    tier: c.tier,
    slotIndex: slot,
    labelZh: isWarmup ? `第 ${slot} 轮预约预热宝箱` : (spec?.zh || c.tier),
    labelEn: isWarmup ? `R${slot} Warm-up Chest` : (spec?.en || c.tier),
    orderId: c.orderId || null,
    baseA9Raw: String(c.baseA9Raw || '0'),
    boostA9Raw: String(c.boostA9Raw || '0'),
    maxBoostA9Raw: String(c.maxBoostA9Raw || '0'),
    requiredAssists: Number(c.requiredAssists || 0),
    currentAssists: Number(c.currentAssists || 0),
    minVolumeNano: spec?.minVolumeNano || '0',
    minTgMembers: Number(spec?.minTgMembers || 0),
    status: c.status,
    expiresAt: c.expiresAt ? Number(c.expiresAt) : null,
    openedAt: c.openedAt ? Number(c.openedAt) : null,
    createdAt: Number(c.createdAt || 0),
    updatedAt: Number(c.updatedAt || 0),
  };
}

// Both stores read oldest first. Keep the free progression in that order,
// and show paid and warm-up history newest first, including timestamp ties.
export function groupChests(rows, format) {
  const freeChests = [], shopChests = [], warmupChests = [];
  for (const row of rows) {
    const chest = format(row);
    if (chest.source === 'FREE_TIER') freeChests.push(chest);
    else if (chest.source === 'SHOP_BOOST') shopChests.push(chest);
    else if (chest.source === 'WARMUP_ROUND') warmupChests.push(chest);
  }
  return { freeChests, shopChests: shopChests.reverse(), warmupChests: warmupChests.reverse() };
}

export function parseAssist({ chestId, helperUserId, helperWalletAddress, walletActive }) {
  const cId = String(chestId || '').trim();
  const hUid = String(helperUserId || '').trim();
  const hWallet = String(helperWalletAddress || '').trim();
  if (!cId || !hUid || !hWallet) throw new ChestError('BAD_REQUEST', 'chestId, helperUserId and helperWalletAddress required');
  if (walletActive !== true) {
    throw new ChestError('WALLET_NOT_ACTIVE', '助力钱包须为链上已激活（active）TON 钱包，暂不支持未激活空钱包');
  }
  return { cId, hUid, hWallet };
}

// Paid chests reject assists before any state changes. An accepted assist
// contributes progress only, never a paid boost. Quotas stay in each store.
export function checkAssistTarget(chest, hUid, hWallet) {
  if (!chest) throw new ChestError('CHEST_NOT_FOUND', '未找到对应宝箱');
  if (chest.source === 'WARMUP_ROUND') {
    throw new ChestError('ASSIST_NOT_ALLOWED', '预热宝箱仅可通过邀请好友预约并绑定活跃钱包解锁');
  }
  if (chest.source === 'SHOP_BOOST') {
    throw new ChestError('ASSIST_NOT_ALLOWED', '商城订单无需好友助力。A9 发到钱包，冲关卡发到金库。');
  }
  if (chest.status === 'LOCKED') throw new ChestError('CHEST_LOCKED', '该宝箱尚未解锁，请先开启上一个宝箱');
  if (chest.status === 'OPENED' || chest.status === 'EXPIRED') {
    throw new ChestError('CHEST_CLOSED', '该宝箱已开启或已结束助力');
  }
  if (chest.currentAssists >= chest.requiredAssists) {
    throw new ChestError('ASSIST_FULL', '该宝箱助力人数已满');
  }

  const hKey = addressKey(hWallet);
  if (hUid === chest.ownerUserId || (chest.ownerWalletKey && hKey === chest.ownerWalletKey)) {
    throw new ChestError('SELF_ASSIST_FORBIDDEN', '不能为自己的宝箱助力');
  }
  return hKey;
}

export function checkChestOwnerAndState(chest, uid) {
  if (!chest) throw new ChestError('CHEST_NOT_FOUND', '未找到对应宝箱');
  if (chest.ownerUserId !== uid) throw new ChestError('FORBIDDEN', '只能开启自己的宝箱');
  if (chest.status === 'LOCKED') throw new ChestError('CHEST_LOCKED', '请先开启上一个宝箱后再激活当前宝箱');
  if (chest.status === 'OPENED') throw new ChestError('ALREADY_OPENED', '该宝箱已开启');
}

export function checkWarmupAssists(chest) {
  if (chest.currentAssists < chest.requiredAssists) {
    throw new ChestError('ASSISTS_UNMET', `还需 ${chest.requiredAssists - chest.currentAssists} 位已绑活跃钱包的预热好友方可开启`);
  }
}

export function checkFreeChest(chest, teamVolumeNano, teamTgMemberCount) {
  const spec = findFreeChestSpec(chest.tier, chest.slotIndex);
  if (!spec) throw new ChestError('BAD_STATE', '未知的免费宝箱档位');
  if (chest.currentAssists < chest.requiredAssists) {
    throw new ChestError('ASSISTS_UNMET', `还需 ${chest.requiredAssists - chest.currentAssists} 位真实活跃钱包助力后方可开启`);
  }
  if (BigInt(teamVolumeNano || 0n) < BigInt(spec.minVolumeNano)) {
    throw new ChestError('VOLUME_UNMET', '直邀/战队累计真实商城兑换额尚未达到该档位要求');
  }
  if (Number(teamTgMemberCount || 0) < Number(spec.minTgMembers)) {
    throw new ChestError('TG_GROUP_UNMET', `该档位需绑定真实核验 TG 群且群人数不少于 ${spec.minTgMembers} 人`);
  }
  return spec;
}

export function captainBonusRequest(engine, {
  teamId, captainUserId, captainWallet, tgChatId = null, tgMemberCount, teamMemberCount = null,
  predictionEngine = null, questCardEngine = engine.questCardEngine, budgetLedger = engine.budgetLedger,
}) {
  const tId = String(teamId || '').trim();
  const cUid = String(captainUserId || '').trim();
  const chatId = tgChatId ? String(tgChatId).trim() : null;
  const count = Number(tgMemberCount || 0);
  if (!tId || !cUid || count < CAPTAIN_MIN_TG_MEMBERS) {
    return { rejected: { granted: false, reason: 'BELOW_MIN_MEMBERS', amountRaw: '0', issuedCards: [] } };
  }
  if (teamMemberCount !== null && teamMemberCount !== undefined && Number(teamMemberCount) < CAPTAIN_MIN_TEAM_MEMBERS) {
    return { rejected: { granted: false, reason: 'BELOW_MIN_TEAM_MEMBERS', amountRaw: '0', issuedCards: [] } };
  }
  return { tId, cUid, chatId, count, captainWallet, predictionEngine, questCardEngine, budgetLedger };
}

export function paidBatchOptions({
  userId, walletAddress, tier = null, promoEngine = null, budgetLedger, randomFn = null,
}, defaultBudget) {
  const uid = String(userId || '').trim();
  const filterTier = tier ? String(tier).trim().toLowerCase() : null;
  if (!uid) throw new ChestError('BAD_REQUEST', 'userId required');
  if (!walletAddress) throw new ChestError('WALLET_REQUIRED', '一键开启付费宝箱需绑定钱包地址');
  const budget = budgetLedger === undefined ? defaultBudget : budgetLedger;
  return { filterTier, options: { userId: uid, walletAddress, promoEngine, budgetLedger: budget, randomFn } };
}

// Each opening must finish before the next starts. Never retry a batch here.
export async function openPaidBatch(engine, targets, { filterTier: tier, options }, nowSec) {
  let totalRewardRaw = 0n;
  let totalBaseRaw = 0n;
  let critCount = 0;
  let legendaryCount = 0;
  let budgetCappedCount = 0;
  const results = [];

  for (const target of targets) {
    const res = await engine.openChest({ chestId: target.chestId, ...options }, nowSec);
    totalRewardRaw += BigInt(res.rewardA9Raw || '0');
    totalBaseRaw += BigInt(res.chest?.baseA9Raw || '0');
    if (res.isCrit) critCount += 1;
    if (res.critTier === 'jackpot' || res.critTier === 'legendary') legendaryCount += 1;
    if (res.budgetCapped) budgetCappedCount += 1;
    results.push(res);
  }

  return {
    openedCount: results.length,
    tier,
    totalBaseA9Raw: totalBaseRaw.toString(),
    totalRewardA9Raw: totalRewardRaw.toString(),
    critCount,
    legendaryCount,
    budgetCappedCount,
    results,
  };
}

export function critFeed(opened, safeLimit) {
  const items = [];
  for (const c of opened) {
    const { critTier, isCrit, ratioBps } = classifyPaidCritTier(c.boostA9Raw, c.maxBoostA9Raw);
    if (!isCrit) continue;
    const spec = shopChestSpec(c.tier);
    items.push({
      chestId: c.chestId,
      actor: maskCritActor(c.ownerUserId, c.ownerWalletKey),
      tier: c.tier,
      labelZh: spec?.zh || c.tier,
      labelEn: spec?.en || c.tier,
      boostA9Raw: String(c.boostA9Raw),
      maxBoostA9Raw: String(c.maxBoostA9Raw || '0'),
      critTier,
      ratioBps,
      openedAt: Number(c.openedAt || c.updatedAt || 0),
    });
    if (items.length >= safeLimit) break;
  }
  return items;
}

export function paidReferral({ ownerUserId, orderId, helperUserId = null, bonusAssists }) {
  return {
    uid: String(ownerUserId || '').trim(),
    oid: String(orderId || '').trim(),
    helperUserId,
    add: Math.max(1, Math.floor(Number(bonusAssists || PAID_REFERRAL_ASSIST_BONUS))),
  };
}

export function checkDailyAssists(count) {
  if (count >= MAX_DAILY_ASSISTS_PER_WALLET) {
    throw new ChestError('DAILY_ASSIST_LIMIT', `同一钱包每日最多助力 ${MAX_DAILY_ASSISTS_PER_WALLET} 次`);
  }
}

export function assistResult(chest, starter) {
  return {
    chest,
    boostDeltaRaw: '0',
    helperGrantedStarter: starter.created,
    helperBronzeChest: starter.chests[0] || null,
  };
}

export class ChestEngine {
  constructor({ budgetLedger = null, questCardEngine = null } = {}) {
    this.budgetLedger = budgetLedger;
    this.questCardEngine = questCardEngine;
    this.chests = new Map(); // chestId -> record
    this.assists = [];       // { chestId, ownerUserId, helperUserId, helperWalletKey, assistDay, boostDeltaRaw, createdAt }
    this.captainBonuses = new Map(); // teamId -> record
    this.captainBonusChatIds = new Set();
    this.captainBonusUsers = new Set();
    this.captainBonusWallets = new Set();
    this._openingChestIds = new Set();
  }

  #owned(uid, include) {
    const rows = [];
    for (const c of this.chests.values()) {
      if (c.ownerUserId === uid && (!include || include(c))) rows.push(c);
    }
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  #addChest(ownerUserId, ownerWalletKey, nowSec, spec) {
    const chest = {
      chestId: `ch_${randomHex(6)}`,
      ownerUserId, ownerWalletKey,
      source: spec.source, tier: spec.tier, slotIndex: spec.slotIndex,
      orderId: spec.orderId ?? null,
      baseA9Raw: spec.baseA9Raw,
      boostA9Raw: spec.boostA9Raw ?? '0',
      maxBoostA9Raw: spec.maxBoostA9Raw ?? '0',
      requiredAssists: spec.requiredAssists ?? 0,
      currentAssists: spec.currentAssists ?? 0,
      status: spec.status,
      expiresAt: null, openedAt: null,
      createdAt: spec.createdAt ?? nowSec, updatedAt: nowSec,
    };
    this.chests.set(chest.chestId, chest);
    return chest;
  }

  async claimStarterBronzeChests({ userId, walletAddress = null }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(userId || '').trim();
    if (!uid) throw new ChestError('BAD_REQUEST', 'userId required');
    const walletKey = walletAddress ? addressKey(walletAddress) : null;

    let quotaAvailable = true;
    if (this.questCardEngine) {
      for (const reward of FREE_CHEST_CARD_REWARDS.bronze) {
        const quota = await this.questCardEngine.getPromoQuota('FREE_CHEST', reward.tier);
        if (!quota || quota.remaining < reward.count) quotaAvailable = false;
      }
    }

    const existing = this.#owned(uid, c => c.source === 'FREE_TIER');
    if (existing.length > 0) {
      return { created: false, chests: existing.map(formatChestRecord) };
    }
    if (!quotaAvailable) throw new ChestError('PROMO_CARD_QUOTA_EXHAUSTED', '新人宝箱发卡额度已用完', 503);

    const created = FREE_CHEST_CHAIN.map((spec, i) => this.#addChest(uid, walletKey, nowSec, {
      source: 'FREE_TIER',
      tier: spec.tier,
      slotIndex: spec.slotIndex,
      baseA9Raw: spec.rewardA9Raw,
      requiredAssists: spec.requiredAssists,
      status: i === 0 ? (spec.requiredAssists <= 0 ? 'READY' : 'ACTIVE') : 'LOCKED',
      createdAt: nowSec + i,
    }));
    return { created: true, chests: created.map(formatChestRecord) };
  }

  async createShopBoostChest({ userId, walletAddress = null, skuId, orderId }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(userId || '').trim();
    const pack = CHEST_MALL_CATALOG[String(skuId || '').trim()];
    if (!uid || !pack || !orderId) throw new ChestError('BAD_REQUEST', 'valid userId, skuId, orderId required');

    for (const c of this.chests.values()) {
      if (c.orderId === String(orderId)) return formatChestRecord(c);
    }
    const rec = this.#addChest(uid, walletAddress ? addressKey(walletAddress) : null, nowSec, {
      source: 'SHOP_BOOST',
      tier: pack.tier,
      slotIndex: 1,
      orderId: String(orderId),
      baseA9Raw: pack.baseA9Raw,
      maxBoostA9Raw: pack.maxBoostA9Raw,
      status: 'READY',
    });
    return formatChestRecord(rec);
  }

  async getChest(chestId) {
    return formatChestRecord(this.chests.get(String(chestId || '').trim()));
  }

  #warmup(uid, roundId) {
    for (const c of this.chests.values()) {
      if (c.ownerUserId === uid && c.source === 'WARMUP_ROUND' && Number(c.slotIndex) === roundId) return c;
    }
    return null;
  }

  #refreshWarmup(c, walletAddress, validInvites, nowSec, config, reward) {
    if (walletAddress && !c.ownerWalletKey) c.ownerWalletKey = addressKey(walletAddress);
    if (c.status !== 'OPENED') {
      // Ensure uses the campaign defaults. Sync preserves the stored floor.
      reward ??= computeWarmupChestReward(validInvites, {
        baseA9Raw: config.baseA9Raw ?? c.baseA9Raw,
        stepA9Raw: config.stepA9Raw,
        minInvites: config.minInvites ?? c.requiredAssists,
        maxInvites: config.maxInvites,
      });
      c.currentAssists = Math.max(0, Number(validInvites || 0));
      c.boostA9Raw = reward.boostA9Raw.toString();
      c.status = c.currentAssists >= c.requiredAssists ? 'READY' : 'ACTIVE';
      c.updatedAt = nowSec;
    }
    return formatChestRecord(c);
  }

  async ensureWarmupRoundChest({ userId, roundId, walletAddress = null, validInvites = 0, config = {} }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(userId || '').trim();
    const rId = Number(roundId);
    if (!uid || !Number.isInteger(rId) || rId < 1) throw new ChestError('BAD_REQUEST', 'valid userId and roundId required');
    const reward = computeWarmupChestReward(validInvites, config);
    const existing = this.#warmup(uid, rId);
    if (existing) {
      const chest = this.#refreshWarmup(existing, walletAddress, validInvites, nowSec, config, reward);
      return { created: false, chest };
    }
    const cur = Math.max(0, Number(validInvites || 0));
    const rec = this.#addChest(uid, walletAddress ? addressKey(walletAddress) : null, nowSec, {
      source: 'WARMUP_ROUND',
      tier: 'warmup',
      slotIndex: rId,
      baseA9Raw: reward.baseA9Raw.toString(),
      boostA9Raw: reward.boostA9Raw.toString(),
      maxBoostA9Raw: reward.maxBoostA9Raw.toString(),
      requiredAssists: reward.minInvites,
      currentAssists: cur,
      status: cur >= reward.minInvites ? 'READY' : 'ACTIVE',
    });
    return { created: true, chest: formatChestRecord(rec) };
  }

  async syncWarmupChestProgress({ userId, roundId, validInvites = 0, walletAddress = null, config = {} }, nowSec = Math.floor(Date.now() / 1000)) {
    const uid = String(userId || '').trim();
    const rId = Number(roundId);
    if (!uid || !Number.isInteger(rId) || rId < 1) return null;
    const chest = this.#warmup(uid, rId);
    return chest && this.#refreshWarmup(chest, walletAddress, validInvites, nowSec, config);
  }

  async getWarmupRoundChest(userId, roundId) {
    return formatChestRecord(this.#warmup(String(userId || '').trim(), Number(roundId)));
  }

  async listUserChests(userId) {
    const uid = String(userId || '').trim();
    return groupChests(this.#owned(uid), formatChestRecord);
  }

  async assistChest(input, nowSec = Math.floor(Date.now() / 1000)) {
    const { cId, hUid, hWallet } = parseAssist(input);
    const chest = this.chests.get(cId);
    const hKey = checkAssistTarget(chest, hUid, hWallet);
    const today = utcDayFromSec(nowSec);
    let dailyCount = 0, paired = false;
    // Preserve duplicate > owner pair > daily limit error priority.
    for (const a of this.assists) {
      if (a.chestId === cId && (a.helperWalletKey === hKey || a.helperUserId === hUid)) {
        throw new ChestError('ALREADY_ASSISTED', '你已经助力过该宝箱');
      }
      if (a.helperWalletKey !== hKey) continue;
      if (a.ownerUserId === chest.ownerUserId) paired = true;
      if (a.assistDay === today) dailyCount++;
    }
    if (paired) throw new ChestError('OWNER_PAIR_LIMIT', '同一钱包终身仅可为同一宝箱主助力 1 次');
    checkDailyAssists(dailyCount);

    chest.currentAssists += 1;
    if (chest.currentAssists >= chest.requiredAssists) {
      chest.status = 'READY';
    }
    chest.updatedAt = nowSec;

    this.assists.push({
      chestId: cId,
      ownerUserId: chest.ownerUserId,
      helperUserId: hUid,
      helperWalletKey: hKey,
      assistDay: today,
      boostDeltaRaw: '0',
      createdAt: nowSec,
    });

    // 病毒自复制闭环：助力者若尚未领取过青铜新手箱，立即发放可秒开的青铜新手箱（200 A9，0 助力）！
    const starter = await this.claimStarterBronzeChests({ userId: hUid, walletAddress: hWallet }, nowSec);

    return assistResult(formatChestRecord(chest), starter);
  }

  /** 付费好友加速：直邀好友完成任意付费宝箱订单时，幂等为邀请人当前进行中的免费宝箱 +3 点助力进度。 */
  async creditPaidReferralAssist(input, nowSec = Math.floor(Date.now() / 1000)) {
    const { uid, oid, helperUserId, add } = paidReferral(input);
    if (!uid || !oid) return { credited: false, reason: 'BAD_REQUEST' };
    const synthKey = `paid_ref:${oid}`;
    if (this.assists.some((a) => a.ownerUserId === uid && a.helperWalletKey === synthKey)) {
      return { credited: false, reason: 'ALREADY_CREDITED' };
    }
    const [activeChest] = this.#owned(uid, c =>
      c.source === 'FREE_TIER' && c.status === 'ACTIVE' && c.currentAssists < c.requiredAssists);
    if (!activeChest) return { credited: false, reason: 'NO_ACTIVE_FREE_CHEST' };
    const prev = Number(activeChest.currentAssists || 0);
    const next = Math.min(Number(activeChest.requiredAssists || 0), prev + add);
    const delta = next - prev;
    if (delta <= 0) return { credited: false, reason: 'ASSIST_FULL' };
    activeChest.currentAssists = next;
    if (activeChest.currentAssists >= activeChest.requiredAssists) activeChest.status = 'READY';
    activeChest.updatedAt = nowSec;
    this.assists.push({
      chestId: activeChest.chestId,
      ownerUserId: uid,
      helperUserId: helperUserId ? String(helperUserId) : synthKey,
      helperWalletKey: synthKey,
      assistDay: utcDayFromSec(nowSec),
      boostDeltaRaw: '0',
      createdAt: nowSec,
    });
    return { credited: true, addedAssists: delta, chest: formatChestRecord(activeChest) };
  }

  async openChest(
    {
      chestId,
      userId,
      walletAddress,
      teamVolumeNano = 0n,
      teamTgMemberCount = 0,
      promoEngine = null,
      predictionEngine = null,
      questCardEngine = this.questCardEngine,
      budgetLedger = this.budgetLedger,
      warmupConfig = null,
      randomFn = null,
    },
    nowSec = Math.floor(Date.now() / 1000),
  ) {
    const cId = String(chestId || '').trim();
    const uid = String(userId || '').trim();
    if (this._openingChestIds.has(cId)) {
      throw new ChestError('CONCURRENT_OPEN', '宝箱正在开启处理中，请勿重复提交');
    }
    this._openingChestIds.add(cId);
    try {
    const chest = this.chests.get(cId);
    checkChestOwnerAndState(chest, uid);

    let rewardRaw = 0n;
    let destination = 'PROMO_BALANCE';
    let nextUnlocked = null;
    let budgetBucket = 'free_chest_captain';
    let nextSpec = null;
    let critTier = null;
    let isCrit = false;
    let budgetCapped = false;
    let issuedCards = [];

    if (chest.source === 'SHOP_BOOST') {
      if (!walletAddress) {
        throw new ChestError('WALLET_REQUIRED', '请先绑定收款钱包。');
      }
      const rolled = rollPaidChestBonusRaw(chest.maxBoostA9Raw, randomFn);
      rewardRaw = rolled.bonusRaw;
      critTier = rolled.critTier;
      isCrit = rolled.isCrit;
      budgetBucket = 'presale_promo';
    } else if (chest.source === 'WARMUP_ROUND') {
      checkWarmupAssists(chest);
      if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
        const cardSpecs = computeWarmupChestCards(chest.currentAssists, warmupConfig || { minInvites: chest.requiredAssists });
        const res = await questCardEngine.issuePromoCards({
          channel: 'WARMUP_CHEST',
          sourceRef: chest.chestId,
          recipientUserId: uid,
          walletAddress,
          cards: cardSpecs,
        }, nowSec);
        issuedCards = res.cards || [];
        destination = 'QUEST_CARDS';
        rewardRaw = 0n;
      } else {
        rewardRaw = BigInt(chest.baseA9Raw || '0') + BigInt(chest.boostA9Raw || '0');
        destination = 'PENDING_VAULT';
        budgetBucket = 'warmup';
      }
    } else {
      const spec = checkFreeChest(chest, teamVolumeNano, teamTgMemberCount);
      nextSpec = nextFreeChestSpec(chest.tier, chest.slotIndex);
      if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
        const cardSpecs = FREE_CHEST_CARD_REWARDS[chest.tier] || [];
        const res = await questCardEngine.issuePromoCards({
          channel: 'FREE_CHEST',
          sourceRef: chest.chestId,
          recipientUserId: uid,
          walletAddress,
          cards: cardSpecs,
        }, nowSec);
        issuedCards = res.cards || [];
        destination = 'QUEST_CARDS';
        rewardRaw = 0n;
      } else {
        rewardRaw = BigInt(chest.baseA9Raw || '0');
        destination = spec.goesToPendingVault ? 'PENDING_VAULT' : 'PROMO_BALANCE';
        budgetBucket = 'free_chest_captain';
        if (destination === 'PROMO_BALANCE' && rewardRaw > 0n && !walletAddress) {
          throw new ChestError('WALLET_REQUIRED', '领取该档位宝箱奖励需绑定钱包地址');
        }
      }
    }

    if (destination !== 'QUEST_CARDS' && rewardRaw > 0n && budgetLedger && typeof budgetLedger.reserve === 'function') {
      try {
        await budgetLedger.reserve(budgetBucket, rewardRaw, nowSec);
      } catch (e) {
        if (chest.source === 'SHOP_BOOST' && e?.code === 'PROMO_BUDGET_EXHAUSTED') {
          rewardRaw = 0n;
          critTier = 'normal';
          isCrit = false;
          budgetCapped = true;
        } else {
          throw e;
        }
      }
    }

    if (chest.source === 'SHOP_BOOST') {
      chest.boostA9Raw = rewardRaw.toString();
    }
    chest.status = 'OPENED';
    chest.openedAt = nowSec;
    chest.updatedAt = nowSec;

    if (destination === 'PENDING_VAULT') {
      if (rewardRaw > 0n && predictionEngine && typeof predictionEngine.creditPendingBonus === 'function') {
        await predictionEngine.creditPendingBonus(uid, rewardRaw, nowSec * 1000, {
          sourceBucket: budgetBucket,
          sourceKind: chest.source === 'WARMUP_ROUND' ? 'WARMUP_CHEST' : 'FREE_CHEST',
          sourceRef: chest.chestId,
          voucherId: `chest:${chest.chestId}`,
          budgetLedger,
        });
      }
    } else if (destination === 'PROMO_BALANCE' && rewardRaw > 0n && promoEngine && walletAddress && typeof promoEngine.creditReward === 'function') {
      await promoEngine.creditReward(walletAddress, rewardRaw, nowSec);
    }

    if (nextSpec) {
      for (const other of this.chests.values()) {
        if (
          other.ownerUserId === uid &&
          other.source === 'FREE_TIER' &&
          other.tier === nextSpec.tier &&
          other.slotIndex === nextSpec.slotIndex &&
          other.status === 'LOCKED'
        ) {
          other.status = nextSpec.requiredAssists <= 0 ? 'READY' : 'ACTIVE';
          other.updatedAt = nowSec;
          nextUnlocked = formatChestRecord(other);
          break;
        }
      }
    }

    return {
      chest: formatChestRecord(chest),
      rewardA9Raw: rewardRaw.toString(),
      issuedCards,
      destination,
      nextUnlocked,
      critTier,
      isCrit,
      budgetCapped,
    };
    } finally {
      this._openingChestIds.delete(cId);
    }
  }

  async openAllChests(input, nowSec = Math.floor(Date.now() / 1000)) {
    const batch = paidBatchOptions(input, this.budgetLedger);
    const { filterTier, options: { userId: uid } } = batch;
    const targets = this.#owned(uid, c => c.source === 'SHOP_BOOST' &&
      (c.status === 'ACTIVE' || c.status === 'READY') &&
      (!filterTier || String(c.tier || '').toLowerCase() === filterTier));
    return openPaidBatch(this, targets, batch, nowSec);
  }

  async listRecentCritFeed({ limit = 15 } = {}) {
    const safeLimit = Math.max(1, Math.min(30, Math.floor(Number(limit) || 15)));
    const opened = [...this.chests.values()]
      .filter((c) => c.source === 'SHOP_BOOST' && c.status === 'OPENED' && BigInt(String(c.boostA9Raw || '0')) > 0n)
      .sort((a, b) => Number(b.openedAt || b.updatedAt || 0) - Number(a.openedAt || a.updatedAt || 0));
    return critFeed(opened, safeLimit);
  }

  async grantCaptainFoundingBonus(input, nowSec = Math.floor(Date.now() / 1000)) {
    const request = captainBonusRequest(this, input);
    if (request.rejected) return request.rejected;
    const { tId, cUid, chatId, count, captainWallet, predictionEngine, questCardEngine, budgetLedger } = request;
    const walletKey = addressKey(captainWallet || cUid);
    if (
      this.captainBonuses.has(tId) ||
      this.captainBonusUsers.has(cUid) ||
      this.captainBonusWallets.has(walletKey) ||
      (chatId && this.captainBonusChatIds.has(chatId))
    ) {
      return { granted: false, reason: 'ALREADY_GRANTED', amountRaw: '0', issuedCards: [] };
    }
    if (questCardEngine && typeof questCardEngine.issuePromoCards === 'function') {
      const minted = await questCardEngine.issuePromoCards({
        channel: 'CAPTAIN_FOUNDING',
        sourceRef: tId,
        recipientUserId: cUid,
        walletAddress: captainWallet || null,
        cards: CAPTAIN_FOUNDING_CARD_REWARDS,
      }, nowSec);
      const rec = {
        teamId: tId,
        captainUserId: cUid,
        captainWalletKey: walletKey,
        tgChatId: chatId,
        tgMemberCount: count,
        amountRaw: '0',
        status: 'CREDITED_CARDS',
        createdAt: nowSec,
      };
      this.captainBonuses.set(tId, rec);
      this.captainBonusUsers.add(cUid);
      this.captainBonusWallets.add(walletKey);
      if (chatId) this.captainBonusChatIds.add(chatId);
      return { granted: true, amountRaw: '0', destination: 'QUEST_CARDS', issuedCards: minted.cards || [], bonus: rec };
    }
    if (budgetLedger && typeof budgetLedger.reserve === 'function') {
      await budgetLedger.reserve('free_chest_captain', CAPTAIN_FOUNDING_BONUS_RAW, nowSec);
    }
    const rec = {
      teamId: tId,
      captainUserId: cUid,
      captainWalletKey: walletKey,
      tgChatId: chatId,
      tgMemberCount: count,
      amountRaw: CAPTAIN_FOUNDING_BONUS_RAW.toString(),
      status: 'CREDITED_PENDING',
      createdAt: nowSec,
    };
    this.captainBonuses.set(tId, rec);
    this.captainBonusUsers.add(cUid);
    this.captainBonusWallets.add(walletKey);
    if (chatId) this.captainBonusChatIds.add(chatId);
    if (predictionEngine && typeof predictionEngine.creditPendingBonus === 'function') {
      await predictionEngine.creditPendingBonus(cUid, CAPTAIN_FOUNDING_BONUS_RAW, nowSec * 1000, {
        sourceBucket: 'free_chest_captain',
        sourceKind: 'CAPTAIN_FOUNDING',
        sourceRef: tId,
        voucherId: `captain:${tId}`,
        budgetLedger,
      });
    }
    return { granted: true, amountRaw: rec.amountRaw, issuedCards: [], bonus: rec };
  }

  /** 只读查询队长 5,000 A9 创世金库真实发放状态（内存态单源真值）。 */
  async getCaptainFoundingBonusStatus({ teamId = null, captainWallet = null } = {}) {
    const tId = String(teamId || '').trim();
    const wKey = captainWallet ? addressKey(captainWallet) : null;
    let rec = tId ? this.captainBonuses.get(tId) || null : null;
    if (!rec && wKey) {
      for (const item of this.captainBonuses.values()) {
        if (item.captainWalletKey === wKey) {
          rec = item;
          break;
        }
      }
    }
    return {
      paid: Boolean(rec),
      amountRaw: rec ? String(rec.amountRaw || CAPTAIN_FOUNDING_BONUS_RAW.toString()) : '0',
      createdAt: rec ? Number(rec.createdAt || 0) || null : null,
    };
  }
}
