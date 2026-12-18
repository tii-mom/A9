import { DEMO_A9_SCALE, DEMO_QC_TIERS, demoParseA9ToRaw, demoGetAvailableRaw, demoTxHash, setDemoAvailableRaw, movement, ensureDemoQuestCards, FIXED_CHEST_REWARDS, fixedChestDetails } from './demo-data.js';
export { DEMO_QC_TIERS, FIXED_CHEST_REWARDS, demoParseA9ToRaw, demoQuestCardsMine } from './demo-data.js';

export const DEMO_CHEST_SKUS = [
  { skuId: 'chest_bronze',    tier: 'bronze',    zh: '青铜宝箱', en: 'Bronze Chest',    priceGram: '0.99',  deliveryFeeGram: '0.06', totalPayGram: '1.05',   baseA9: 1500,    maxA9: 1500,    maxBoostPct: 0, maxBoostA9: 0, requiredAssists: 0 },
  { skuId: 'chest_silver',    tier: 'silver',    zh: '白银宝箱', en: 'Silver Chest',    priceGram: '4.99',  deliveryFeeGram: '0.06', totalPayGram: '5.05',   baseA9: 8000,    maxA9: 8000,    maxBoostPct: 0, maxBoostA9: 0, requiredAssists: 0 },
  { skuId: 'chest_gold',      tier: 'gold',      zh: '黄金宝箱', en: 'Gold Chest',      priceGram: '9.99',  deliveryFeeGram: '0.06', totalPayGram: '10.05',  baseA9: 17500,   maxA9: 17500,   maxBoostPct: 0, maxBoostA9: 0, requiredAssists: 0 },
  { skuId: 'chest_platinum',  tier: 'platinum',  zh: '白金宝箱', en: 'Platinum Chest',  priceGram: '19.99', deliveryFeeGram: '0.06', totalPayGram: '20.05',  baseA9: 37000,   maxA9: 37000,   maxBoostPct: 0, maxBoostA9: 0, requiredAssists: 0 },
  { skuId: 'chest_diamond',   tier: 'diamond',   zh: '钻石宝箱', en: 'Diamond Chest',   priceGram: '99.99', deliveryFeeGram: '0.06', totalPayGram: '100.05', baseA9: 195000,  maxA9: 195000,  maxBoostPct: 0, maxBoostA9: 0, requiredAssists: 0 },
  { skuId: 'chest_legendary', tier: 'legendary', zh: '传说宝箱', en: 'Legendary Chest', priceGram: '500',   deliveryFeeGram: '0.06', totalPayGram: '500.06', baseA9: 1025000, maxA9: 1025000, maxBoostPct: 0, maxBoostA9: 0, requiredAssists: 0 }
].map(sku => ({
  ...sku,
  ...fixedChestDetails(sku.skuId, BigInt(sku.baseA9) * DEMO_A9_SCALE, DEMO_QC_TIERS),
}));

const demoChestStore = {orderSeq: 0,instantOrders: []};

export function demoBuyChest(state, skuId) {
  const pack = DEMO_CHEST_SKUS.find((p) => p.skuId === skuId);
  if (!pack) return { error: '未知宝箱档位' };
  const priceRaw = demoParseA9ToRaw(pack.totalPayGram);
  const balanceRaw = demoParseA9ToRaw(state.user.tonBalance);
  if (balanceRaw === null || balanceRaw < priceRaw) return { error: 'GRAM 余额不足（需含 0.06 GRAM 配送费）' };

  const chestStore = demoChestStore;
  const orderId = `CM-${++chestStore.orderSeq}`;
  const rewards = FIXED_CHEST_REWARDS[skuId].guaranteed.map(card => ({ ...card, tradable: true }));
  const issuedCards = issueDemoChestCards(orderId, 'CHEST', rewards);
  const baseRaw = BigInt(pack.baseA9) * DEMO_A9_SCALE;
  const remaining = balanceRaw - priceRaw;
  state.user.tonBalance = `${remaining / DEMO_A9_SCALE}.${String(remaining % DEMO_A9_SCALE).padStart(9, '0')}`;
  setDemoAvailableRaw(state.user, demoGetAvailableRaw(state.user) + baseRaw);

  movement(state,'chest',baseRaw,orderId,-priceRaw);
  state.market.records.unshift({
    id: orderId,
    skuId,
    chestRewardVersion: pack.chestRewardVersion,
    cardQuotaA9Raw: pack.cardQuotaA9Raw,
    ton: pack.totalPayGram,
    a9: pack.baseA9,
    baseA9: pack.baseA9,
    bonusA9: 0,
    totalA9: pack.baseA9,
    cardDeliveryStatus: 'DONE',
    statusCode: 'COMPLETED',
    status: '模拟 A9 已入账',
    statusEn: 'Demo A9 credited',
    hash: demoTxHash('EQC'),
    time: state.settings?.language === 'en-US' ? 'Just now' : '刚刚',
  });
  chestStore.instantOrders.unshift({ orderId, tier: pack.tier, baseA9Raw: baseRaw.toString(), bonusA9Raw: '0' });
  return {
    orderId,
    pack,
    openMode: 'INSTANT',
    baseA9: pack.baseA9,
    bonusA9: 0,
    totalA9: pack.baseA9,
    receivedA9: pack.baseA9,
    issuedCards,
  };
}

function issueDemoChestCards(sourceRef, sourceKind, rewards) {
  const store = ensureDemoQuestCards();
  const createdAt = Math.floor(Date.now() / 1000);
  const cards = rewards.flatMap(({ tier, count, tradable }) => {
    const spec = DEMO_QC_TIERS[tier];
    return Array.from({ length: count }, () => ({
      cardId: `qc_demo_${++store.seq}`,
      serialNo: tier === 'T4' || tier === 'T5' ? ++store.lastSerial[tier] : null,
      tier,
      faceValueRaw: spec.faceValueRaw,
      labelZh: spec.zh,
      labelEn: spec.en,
      ownerUserId: 'demo_user_01',
      ownerWalletKey: 'UQ...489f',
      tradable,
      fusable: Boolean(tradable && spec.fusableTo),
      sourceKind,
      sourceRef,
      status: 'OWNED',
      createdAt,
      updatedAt: createdAt,
    }));
  });
  store.cards.push(...cards);
  return cards;
}

export function demoFuseQuestCards(state, cardIds) {
  const s = ensureDemoQuestCards();
  const ids = [...new Set(Array.isArray(cardIds) ? cardIds : [])];
  if (!ids.length) throw new Error('请选择同级冲关卡参与阶梯合成');
  const targets = ids.map((id) => s.cards.find((c) => c.cardId === id)).filter(Boolean);
  if (targets.length !== ids.length) throw new Error('部分冲关卡不存在');
  const baseTier = targets[0].tier;
  const spec = DEMO_QC_TIERS[baseTier];
  if (!spec?.fusableTo || !spec.fusionInputCount) throw new Error(`${baseTier} 已达最高档位，不可向上合成`);
  const requiredCount = spec.fusionInputCount;
  if (targets.length !== requiredCount) throw new Error(`${baseTier} → ${spec.fusableTo} 阶梯合成需要正好 ${requiredCount} 张同级冲关卡`);
  const allTradable = targets.every((c) => Boolean(c.tradable));
  const allBound = targets.every((c) => !c.tradable);
  if (!allTradable && !allBound) throw new Error('严禁混用可交易卡与绑定卡进行合成');
  for (const c of targets) {
    if (c.tier !== baseTier || c.status !== 'OWNED' || !c.fusable) {
      throw new Error('仅支持同级、可用且允许合成的冲关卡');
    }
    if (allBound && (baseTier !== 'T1' || c.sourceKind !== 'NEWBIE_FREE')) {
      throw new Error('绑定卡仅支持新人免费 T1（NEWBIE_FREE）合成绑定 T2');
    }
  }
  const availableRaw = demoGetAvailableRaw(state.user);
  const feeRaw = BigInt(spec.fusionFeeA9Raw);
  if (availableRaw < feeRaw) {
    throw new Error(state.settings?.language === 'en-US' ? 'Insufficient A9 for the fusion fee' : 'A9 余额不足以支付合成费');
  }
  const now = Math.floor(Date.now() / 1000);
  setDemoAvailableRaw(state.user, availableRaw - feeRaw);
  for (const c of targets) c.status = 'FUSED_BURNED';
  const outSpec = DEMO_QC_TIERS[spec.fusableTo];
  s.seq += 1;
  const outTradable = allTradable;
  const outCard = {
    cardId: `qc_demo_fused_${s.seq}`,
    serialNo: (outSpec.tier === 'T4' || outSpec.tier === 'T5') ? ++s.lastSerial[outSpec.tier] : null,
    ownerUserId: 'demo_user_01',
    ownerWalletKey: 'UQ...489f',
    tier: outSpec.tier,
    labelZh: outSpec.zh,
    labelEn: outSpec.en,
    faceValueRaw: outSpec.faceValueRaw,
    tradable: outTradable,
    fusable: outTradable ? Boolean(outSpec.fusableTo) : false,
    sourceKind: 'FUSION',
    status: 'OWNED',
    lockedRoundId: null,
    createdAt: now,
    updatedAt: now,
  };
  s.cards.unshift(outCard);
  movement(state,'fuse',-feeRaw,baseTier+' → '+outCard.tier);
  return { outputCard: { ...outCard }, burnedCount: requiredCount, fusionFeeA9Raw: spec.fusionFeeA9Raw };
}

export function demoQuestCardMarket(tier = null) {
  const s = ensureDemoQuestCards();
  const openAll = s.listings.filter((l) => l.status === 'OPEN');
  const items = openAll
    .filter((l) => (!tier ? true : l.tier === tier))
    .sort((a, b) => (BigInt(a.askA9Raw) < BigInt(b.askA9Raw) ? -1 : 1));
  return {items:items.map(row=>({...row}))};
}

export const LIST_FEE_BPS = 400;
export function demoListQuestCard(cardId, askA9Raw) {
  const s = ensureDemoQuestCards();
  const card = s.cards.find((c) => c.cardId === cardId);
  if (!card || card.status !== 'OWNED' || !card.tradable) throw new Error('该冲关卡不可挂售');
  if (!/^\d+$/.test(String(askA9Raw)) || BigInt(askA9Raw) < DEMO_A9_SCALE) throw new Error('寄售价格不得低于 1 A9');
  const now = Math.floor(Date.now() / 1000);
  card.status = 'LISTED';
  s.seq += 1;
  const listing = {
    listingId: `qcl_demo_${s.seq}`,
    cardId: card.cardId,
    serialNo: card.serialNo,
    sellerUserId: 'demo_user_01',
    sellerWalletAddress: 'UQ...489f',
    tier: card.tier,
    labelZh: card.labelZh,
    labelEn: card.labelEn,
    faceValueRaw: card.faceValueRaw,
    askA9Raw: String(askA9Raw),
    feeBps: LIST_FEE_BPS,
    status: 'OPEN',
    createdAt: now,
  };
  s.listings.unshift(listing);
  return { ...listing };
}

export function demoCancelQuestCardListing(listingId) {
  const s = ensureDemoQuestCards();
  const l = s.listings.find((x) => x.listingId === listingId);
  if (!l || l.status !== 'OPEN' || l.sellerUserId !== 'demo_user_01') throw new Error('挂单不存在或不可撤销');
  l.status = 'CANCELLED';
  const card = s.cards.find((c) => c.cardId === l.cardId);
  if (card && card.status === 'LISTED') card.status = 'OWNED';
  return { ...l };
}

export function demoMarketUserOrders({ role = 'all', status = null, limit = 50 } = {}) {
  const s = ensureDemoQuestCards();
  const all = [];
  for (const l of s.listings) {
    const sell = l.sellerUserId === 'demo_user_01';
    const buy = l.buyerUserId === 'demo_user_01';
    if (!sell && !buy) continue;
    const card = s.cards.find((c) => c.cardId === l.cardId);
    const statusText = l.status === 'FILLED'
      ? 'FILLED'
      : l.status === 'CANCELLED'
        ? 'CANCELLED'
        : l.status === 'LOCKED'
          ? 'PENDING_PAYMENT'
          : 'OPEN';
    if (status && statusText !== String(status).toUpperCase()) continue;
    const receipt = buy && l.status === 'FILLED' ? l.purchase : null;
    const row = {
      orderId: `${l.listingId}_${sell ? 'sell' : 'buy'}`,
      role: buy && !sell ? 'buy' : 'sell',
      listingId: l.listingId,
      cardId: l.cardId,
      serialNo: l.serialNo || card?.serialNo || null,
      tier: l.tier,
      labelZh: l.labelZh,
      labelEn: l.labelEn,
      askA9Raw: buy ? receipt?.paidRaw ?? null : l.askA9Raw,
      feeBps: buy ? receipt?.feeBps ?? null : l.feeBps,
      feeRaw: buy ? receipt?.feeRaw ?? null : marketFee(l.askA9Raw, l.feeBps)?.toString() ?? null,
      status: statusText,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt || l.createdAt,
      expiresAt: l.status === 'LOCKED' ? l.lockUntil || null : null,
    };
    if (role === 'buy' && row.role !== 'buy') continue;
    if (role === 'sell' && row.role !== 'sell') continue;
    all.push(row);
  }
  all.sort((a, b) => b.updatedAt - a.updatedAt);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  return { items: all.slice(0, safeLimit), total: all.length };
}

export function marketFee(grossRaw, bps) {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10000) return null;
  if ((typeof grossRaw !== 'bigint' && typeof grossRaw !== 'string') || !/^\d+$/.test(grossRaw)) return null;
  return BigInt(grossRaw) * BigInt(bps) / 10000n;
}

export function demoBuyQuestCardListing(listingId, state = null) {
  const s = ensureDemoQuestCards();
  const l = s.listings.find((x) => x.listingId === listingId && x.status === 'OPEN');
  if (!l) throw new Error('该挂单已被抢走或已下架');
  if (l.sellerUserId === 'demo_user_01') throw new Error('严禁自买自卖');
  const ask = BigInt(l.askA9Raw);
  if (!state?.user) throw new Error('模拟余额不可用');
  const avail = demoGetAvailableRaw(state.user);
  if (avail < ask) throw new Error('可用 A9 余额不足');
  const purchase = Object.freeze({
    listingId, cardId: l.cardId, paidRaw: ask.toString(),
    feeBps: l.feeBps, feeRaw: marketFee(ask, l.feeBps)?.toString() ?? null,
  });
  setDemoAvailableRaw(state.user, avail - ask);
  movement(state,'buy',-ask,l.tier);
  const now = Math.floor(Date.now() / 1000);
  l.status = 'FILLED';
  l.purchase = purchase;
  l.buyerUserId = 'demo_user_01';
  l.buyerWalletAddress = 'UQ...489f';
  l.updatedAt = now;
  s.seq += 1;
  const bought = {
    cardId: l.cardId,
    serialNo: l.serialNo || null,
    ownerUserId: 'demo_user_01',
    ownerWalletKey: 'UQ...489f',
    tier: l.tier,
    labelZh: l.labelZh,
    labelEn: l.labelEn,
    faceValueRaw: l.faceValueRaw,
    tradable: true,
    fusable: Boolean(DEMO_QC_TIERS[l.tier]?.fusableTo),
    sourceKind: 'MARKET',
    purchase,
    status: 'OWNED',
    lockedRoundId: null,
    createdAt: now,
    updatedAt: now,
  };
  s.cards.unshift(bought);
  return { listing: { ...l }, card: { ...bought } };
}
