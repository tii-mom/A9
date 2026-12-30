import { DEMO_A9_SCALE, DEMO_QC_TIERS, demoParseA9ToRaw, demoGetAvailableRaw, demoTxHash, setDemoAvailableRaw, movement, ensureDemoQuestCards,
  BLIND_CHEST_TIERS, BLIND_CHEST_VERSION, blindRewardAt } from './demo-data.js';
export { DEMO_QC_TIERS, demoParseA9ToRaw, demoQuestCardsMine } from './demo-data.js';

export const DEMO_CHEST_SKUS = BLIND_CHEST_TIERS.map(sku => {
  const baseA9=Number(sku.baseA9), maxA9=Number(sku.maxA9);
  const totalCents=demoParseA9ToRaw(sku.priceGram)/10000000n + 6n;
  return {...sku,baseA9,maxA9,deliveryFeeGram:'0.06',
    totalPayGram:String(totalCents/100n)+'.'+String(totalCents%100n).padStart(2,'0'),
    baseA9Raw:String(BigInt(baseA9)*DEMO_A9_SCALE),maxA9Raw:String(BigInt(maxA9)*DEMO_A9_SCALE),
    maxBoostA9Raw:String(BigInt(maxA9-baseA9)*DEMO_A9_SCALE),cardQuotaA9Raw:null,
    chestRewardVersion:BLIND_CHEST_VERSION};
});

// The demo alone draws locally. Reject the incomplete final block so all
// 10,000 tickets are equally likely. Live clients only reveal server receipts.
function demoTicket() {
  const ticket=new Uint16Array(1);
  do crypto.getRandomValues(ticket); while (ticket[0]>=60000);
  return ticket[0]%10000;
}

// In memory for the current demo only. The list never exposes a sealed draw.
const demoStores=new WeakMap();
function boxStore(state) {
  if (!demoStores.has(state)) demoStores.set(state,{orders:0,openings:0,boxes:[]});
  return demoStores.get(state);
}
function asBox({draw,...item}) {
  return {...item,reward:item.status==='SEALED'?null:draw};
}
export const demoBoxes=state=>boxStore(state).boxes.map(asBox);

export function demoBuyChest(state,skuId,quantity=1) {
  const pack=DEMO_CHEST_SKUS.find(p=>p.skuId===skuId);
  if (!pack || !Number.isInteger(quantity) || quantity<1 || quantity>10) return {error:'请核对秘境和购买数量'};
  const priceRaw=demoParseA9ToRaw(pack.priceGram)*BigInt(quantity)+demoParseA9ToRaw(pack.deliveryFeeGram);
  const balanceRaw=demoParseA9ToRaw(state.user.tonBalance);
  if (balanceRaw===null || balanceRaw<priceRaw) return {error:'GRAM 余额不足（需含 0.06 GRAM 发货费）'};
  const store=boxStore(state);
  const orderId='CM-'+(++store.orders);
  const createdAt=Math.floor(Date.now()/1000);
  const boxes=Array.from({length:quantity},(_,index)=>({
    orderId,skuId,quantity,number:index+1,createdAt,status:'SEALED',openingId:null,openedAt:null,
    draw:blindRewardAt(skuId,demoTicket()),a9Delivered:false,cardsDelivered:false,
  }));
  store.boxes.unshift(...boxes);
  const remaining=balanceRaw-priceRaw;
  state.user.tonBalance=String(remaining/DEMO_A9_SCALE)+'.'+String(remaining%DEMO_A9_SCALE).padStart(9,'0');
  movement(state,'chest',0n,orderId,-priceRaw);
  state.market.records.unshift({id:orderId,skuId,quantity,openedCount:0,
    ton:String(priceRaw/DEMO_A9_SCALE)+'.'+String(priceRaw%DEMO_A9_SCALE).padStart(9,'0'),
    chestRewardVersion:pack.chestRewardVersion,statusCode:'BOX_STORED',hash:demoTxHash('EQC')});
  return {orderId,skuId,quantity,pack,priceRaw,boxes:boxes.map(asBox)};
}

export function demoOpenBoxes(state,selection) {
  const store=boxStore(state);
  if (!Array.isArray(selection) || selection.length!==1 || !selection[0]) throw new Error('INVALID_BOX_SELECTION');
  const {orderId,number}=selection[0];
  const item=store.boxes.find(box=>box.orderId===orderId && box.number===number);
  if (item?.status!=='SEALED') throw new Error('INVALID_BOX_SELECTION');
  const openedAt=Math.floor(Date.now()/1000);
  const openingId='OPEN-'+(++store.openings);
  const record=state.market.records.find(o=>o.id===orderId);
  Object.assign(item,{status:'DELIVERED',openedAt,openingId,a9Delivered:true,cardsDelivered:true});
  const issuedCards=issueDemoChestCards(orderId+'/'+number,'CHEST',item.draw.cards.map(c=>({...c,tradable:true})));
  const amount=BigInt(item.draw.a9Raw);
  record.openedCount++;
  record.cardQuotaA9Raw=String(issuedCards.reduce((value,c)=>value+BigInt(c.faceValueRaw),BigInt(record.cardQuotaA9Raw||0)));
  if (record.openedCount===record.quantity) record.statusCode='COMPLETED';
  setDemoAvailableRaw(state.user,demoGetAvailableRaw(state.user)+amount);
  movement(state,'openBoxes',amount,openingId);
  return {openingId,boxes:[asBox(item)],issuedCards};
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
  const newbies=targets.filter(c=>c.sourceKind==='NEWBIE_FREE').length;
  if(newbies&&newbies!==targets.length)throw new Error('新人 T1 与其他卡不可混合合成');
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
  const outTradable = allTradable && !newbies;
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

export function demoMarketUserOrders({ role = 'all', status = null, limit = 50, includeOpen = false } = {}) {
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
      sourceKind:l.sourceKind,faceValueRaw:l.faceValueRaw,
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
  const items=includeOpen?all.filter((order,index)=>index<safeLimit||order.status==='OPEN'):all.slice(0,safeLimit);
  return { items, total: all.length };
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

// The loopback service retains the sealed draws. Clients only get asBox() views.
export function setDemoShelf(state, data, visible=false){
  demoStores.set(state,visible?{boxes:data.map(item=>({...item,draw:item.reward}))}:data);
}
