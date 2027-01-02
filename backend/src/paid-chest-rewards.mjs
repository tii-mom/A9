// Immutable product data shared with the offline Pulse demo. No wallet or database code.
export const FIXED_CHEST_VERSION = 'fixed-2x-v1';
export const LEGACY_CHEST_VERSION = 'legacy-random-v1';

function fixedCards(counts) {
  const guaranteed = Object.freeze(Object.entries(counts).map(([tier, count]) => Object.freeze({ tier, count })));
  return Object.freeze({ guaranteed });
}

// Never edit an already quoted version. Add a version for future changes.
export const FIXED_CHEST_REWARDS = Object.freeze({
  chest_bronze: fixedCards({ T2: 3 }),
  chest_silver: fixedCards({ T3: 1, T2: 6 }),
  chest_gold: fixedCards({ T3: 3, T2: 5 }),
  chest_platinum: fixedCards({ T3: 7, T2: 4 }),
  chest_diamond: fixedCards({ T4: 3, T3: 9 }),
  chest_legendary: fixedCards({ T4: 20, T3: 5 }),
});

export function fixedChestDetails(skuId, baseA9Raw, tiers) {
  const { guaranteed } = FIXED_CHEST_REWARDS[skuId];
  const quota = guaranteed.reduce((sum, {tier, count}) => sum + BigInt(tiers[tier].faceValueRaw) * BigInt(count), 0n);
  if (quota !== 2n * BigInt(baseA9Raw)) throw new Error('Invalid fixed chest quota for ' + skuId);
  const label = guaranteed.map(({tier, count}) => count + '×' + tier).join(' + ');
  return {
    chestRewardVersion: FIXED_CHEST_VERSION,
    cardQuotaA9Raw: quota.toString(),
    guaranteedCardsZh: label,
    guaranteedCardsEn: label,
  };
}

export const BLIND_CHEST_VERSION = 'blind-box-v3';
const scale = 1_000_000_000n;

// Each versioned SKU is immutable. Original orders identify the outcome by
// amount alone. The expanded tiers pin a one-based ID as well, even when a
// particular amount is currently unique within the tier.
export const REALM_V10_SKUS = Object.freeze(['chest_v3_resonance','chest_v3_shift','chest_v3_prism']);
// The price and wire format stay the same. SKU + reward_id pin the exact edition.
export const REALM_S53_SKUS = Object.freeze(['chest_v3_pulse2','chest_v3_resonance2','chest_v3_shift2','chest_v3_prism2']);
export const POOL_SKUS=Object.freeze(["chest_v3_pulse3","chest_v3_resonance3","chest_v3_shift3","chest_v3_prism3"]);
export const hasRewardIds = skuId => POOL_SKUS.includes(skuId) || REALM_V10_SKUS.includes(skuId) || REALM_S53_SKUS.includes(skuId);
function blindTier(tier, zh, en, priceGram, referral, rows, skuId = 'chest_v3_' + tier) {
  let last = 0;
  const identified = hasRewardIds(skuId);
  const blindRewards = rows.map(([weightBps, amount, counts], index) => {
    if (!Number.isInteger(weightBps) || weightBps <= 0 || !Number.isSafeInteger(amount) || amount < last || (!identified && amount === last) ||
        !Object.keys(counts).length || !Object.entries(counts).every(([t, q]) =>
          /^T[1-5]$/.test(t) && Number.isSafeInteger(q) && q > 0)) throw new Error('Invalid realm row');
    last = amount;
    return Object.freeze({ ...(identified ? { rewardId: index + 1 } : {}), weightBps, a9Raw: String(BigInt(amount) * scale), cards: fixedCards(counts).guaranteed });
  });
  if (blindRewards.reduce((n, row) => n + row.weightBps, 0) !== 10_000) throw new Error('Incomplete probabilities');
  return Object.freeze({
    skuId, tier, zh, en, priceGram, baseA9: String(rows[0][1]), maxA9: String(last),
    blindRewards: Object.freeze(blindRewards), referralCards: fixedCards(referral).guaranteed,
  });
}

const originalTiers = Object.freeze([
  blindTier('bronze', '脉冲秘境', 'Pulse Realm', '1.99', { T1: 2 }, [
    [2500, 2000, { T2: 2 }],
    [5000, 2500, { T2: 3 }],
    [2000, 3000, { T2: 3, T1: 5 }],
    [400, 4000, { T2: 5 }],
    [100, 12500, { T3: 1 }],
  ]),
  blindTier('diamond', '共振秘境', 'Resonance Realm', '9.99', { T2: 2 }, [
    [2500, 11000, { T3: 1, T2: 1 }],
    [5000, 12000, { T3: 1, T2: 3 }],
    [2000, 20000, { T3: 2, T2: 1 }],
    [400, 30000, { T3: 2, T2: 10 }],
    [100, 60000, { T3: 4, T2: 10 }],
  ]),
  blindTier('gold', '跃迁秘境', 'Shift Realm', '49.99', { T3: 1 }, [
    [3000, 70000, { T3: 4, T2: 10 }],
    [2000, 75000, { T3: 5, T2: 20 }],
    [4000, 100000, { T4: 1 }],
    [700, 110000, { T4: 1, T3: 1 }],
    [200, 150000, { T4: 1, T3: 5 }],
    [100, 500000, { T4: 1, T3: 10 }],
  ]),
  blindTier('legendary', '奇点秘境', 'Singularity Realm', '99.99', { T3: 2 }, [
    [2500, 150000, { T4: 1, T3: 2, T2: 10 }],
    [2500, 155000, { T4: 1, T3: 4, T2: 10 }],
    [1500, 165000, { T4: 1, T3: 7, T2: 10 }],
    [3000, 205000, { T4: 1, T3: 9, T2: 10 }],
    [400, 350000, { T4: 2, T3: 5, T2: 10 }],
    [100, 1100000, { T4: 2, T3: 20, T2: 10 }],
  ]),
]);

// A sealed box stores the SKU and the award amount. Never reinterpret either
// an old 1,100,000 receipt or the 32-slot blocks already assigned to it.
export const SINGULARITY_SKU = 'chest_v3_singularity';
const previous = originalTiers[3];
const singularity = blindTier(previous.tier, previous.zh, previous.en, previous.priceGram, {T3:2},
  previous.blindRewards.map(({weightBps,a9Raw,cards})=>[
    weightBps, Number(BigInt(a9Raw)/scale),
    {...(weightBps===100 ? {T5:1} : {}), ...Object.fromEntries(cards.map(c=>[c.tier,c.count]))},
  ]), SINGULARITY_SKU);
// Split a single existing row. Price, bonus, cards, referrals and all other
// rows stay fixed. The original 1% Singularity jackpot already includes T5.
const expanded = [originalTiers[1],originalTiers[2],singularity].map((pack,i) => {
  const [target, share] = [[60000,10],[500000,50],[350000,200]][i];
  const rows = pack.blindRewards.flatMap(({weightBps,a9Raw,cards})=>{
    const amount = Number(BigInt(a9Raw)/scale);
    const counts = Object.fromEntries(cards.map(c=>[c.tier,c.count]));
    return amount === target ? [
      [weightBps-share,amount,counts],
      [share,amount,{T5:1,...counts}],
    ] : [[weightBps,amount,counts]];
  });
  const referral = Object.fromEntries(pack.referralCards.map(c=>[c.tier,c.count]));
  return blindTier(pack.tier,pack.zh,pack.en,pack.priceGram,referral,rows,REALM_V10_SKUS[i]);
});
export const BLIND_CHEST_TIERS = Object.freeze([originalTiers[0],...expanded]);
// Preserve all prior weights, splits, card order and referrals. Never change a sealed row.
const nextAmounts = [
  [500,550,600,750,5000],
  [2500,2800,3250,5000,12500,12500],
  [12500,13500,15000,20000,30000,55000,55000],
  [25000,26000,29000,33000,50000,50000,100000],
];
export const REALM_S53_TIERS = Object.freeze(BLIND_CHEST_TIERS.map((pack,i)=>{
  const counts = cards=>Object.fromEntries(cards.map(({tier,count})=>[tier,count]));
  const rows = pack.blindRewards.map(({weightBps,cards},j)=>{
    const amount = nextAmounts[i][j], drops = counts(cards);
    if (i===0 && !drops.T1) drops.T1=1;
    if (i===2 && j===2) drops.T2=1;
    if (!Object.keys(drops).some(k=>10**(Number(k[1])+1)<=amount)) throw Error('Unusable realm reward');
    return [weightBps,amount,drops];
  });
  return blindTier(pack.tier,pack.zh,pack.en,pack.priceGram,counts(pack.referralCards),rows,REALM_S53_SKUS[i]);
}));
export const V10_HISTORY = Object.freeze([...originalTiers,singularity,...expanded]);
// First edition only. Basis points here define original integer lots, never live odds.
// Columns: initial bps, total A9, T1, T2, T3, T4, T5.
const poolRows=[
  [
    [2500, 2388, 5, 0, 0, 0, 0],
    [5000, 2640, 5, 0, 0, 0, 0],
    [1500, 2880, 5, 0, 0, 0, 0],
    [300, 2880, 6, 0, 0, 0, 0],
    [200, 2880, 6, 1, 0, 0, 0],
    [400, 3600, 6, 1, 0, 0, 0],
    [100, 24000, 6, 1, 1, 0, 0]
  ],
  [
    [2500, 11988, 9, 0, 0, 0, 0],
    [2500, 13440, 9, 0, 0, 0, 0],
    [2000, 13440, 8, 1, 0, 0, 0],
    [500, 13440, 7, 1, 0, 0, 0],
    [400, 15600, 7, 1, 0, 0, 0],
    [100, 15600, 7, 1, 1, 0, 0],
    [300, 15600, 6, 1, 1, 0, 0],
    [1200, 15600, 6, 0, 1, 0, 0],
    [400, 24000, 6, 0, 1, 0, 0],
    [70, 60000, 6, 0, 1, 0, 0],
    [20, 60000, 6, 0, 1, 1, 0],
    [10, 60000, 6, 0, 1, 0, 1]
  ],
  [
    [3000, 59988, 7, 3, 4, 0, 0],
    [2000, 64800, 7, 3, 5, 0, 0],
    [4000, 72000, 7, 3, 0, 1, 0],
    [700, 96000, 7, 3, 1, 1, 0],
    [200, 144000, 7, 3, 5, 1, 0],
    [50, 264000, 7, 3, 10, 1, 0],
    [50, 264000, 7, 3, 10, 1, 1]
  ],
  [
    [2500, 119988, 0, 5, 2, 1, 0],
    [2500, 124800, 0, 5, 4, 1, 0],
    [1500, 139200, 0, 1, 7, 1, 0],
    [2550, 158400, 0, 1, 9, 1, 0],
    [450, 158400, 0, 1, 5, 2, 0],
    [200, 240000, 0, 5, 5, 2, 0],
    [200, 240000, 0, 5, 5, 2, 1],
    [100, 480000, 0, 5, 20, 2, 1]
  ]
];
export const POOL_TIERS=Object.freeze(poolRows.map((rows,i)=>{
  const {tier,zh,en,priceGram}=REALM_S53_TIERS[i];
  const lots=[20200,19000,200,600][i];
  const rewards=rows.map(([bp,amount,...cards])=>{
    if(!Number.isInteger(bp*lots/10000))throw Error('Invalid lot size');
    return [bp,amount,Object.fromEntries(cards.map((v,k)=>['T'+(k+1),v]).filter(([,n])=>n))];
  });
  return Object.freeze({...blindTier(tier,zh,en,priceGram,[{T1:5},{T2:5},{T3:3},{T3:6}][i],rewards,POOL_SKUS[i]),lots});
}));
export const V11_HISTORY=Object.freeze([...V10_HISTORY,...REALM_S53_TIERS]);
export const BLIND_CHEST_HISTORY = Object.freeze([...V11_HISTORY,...POOL_TIERS]);
export const vaultCardSlots = skuId => skuId===POOL_SKUS[3] || skuId===SINGULARITY_SKU || skuId===REALM_V10_SKUS[2] || skuId===REALM_S53_SKUS[3] ? 33 : 32;

export function blindChestSpec(skuId) {
  return BLIND_CHEST_HISTORY.find(pack => pack.skuId === skuId) ?? null;
}

export function sealedReward(skuId, amount, rewardId) {
  const rows = blindChestSpec(skuId)?.blindRewards;
  if (!rows || hasRewardIds(skuId) !== (rewardId != null)) return null;
  return rows.find(row=>row.a9Raw===amount && row.rewardId===(rewardId ?? undefined)) ?? null;
}

export function blindRewardForBonus(skuId, bonusA9Raw, rewardId) {
  const spec = blindChestSpec(skuId);
  if (!spec || !/^(0|[1-9]\d{0,35})$/.test(String(bonusA9Raw))) return null;
  const amount = String(BigInt(spec.baseA9) * scale + BigInt(bonusA9Raw));
  return sealedReward(skuId,amount,rewardId);
}

export function blindRewardAt(skuId, ticketBps) {
  if(POOL_SKUS.includes(skuId))throw Error('Finite pool required');
  const spec = blindChestSpec(skuId);
  if (!spec || !Number.isInteger(ticketBps) || ticketBps < 0 || ticketBps >= 10_000) throw new RangeError('Invalid realm ticket');
  for (const row of spec.blindRewards) {
    ticketBps -= row.weightBps;
    if (ticketBps < 0) return row;
  }
  throw new Error('Invalid realm rewards');
}
