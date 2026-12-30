import {markRealm} from '../js/realm-art.js';
// Display-only receipts. A first read of a historical order is never a transition.
import {realmCards} from '../js/realm-rewards.js';
import {isBlind,blindResult,cardLabel} from '../js/blind-box.js';
import {deliveryStep} from './checkout.js';
import {mainnetKey} from './client.js';
import {a9Display} from '../js/money.js';
import {icon,illuminate} from '../js/primitives.js';
import {element as node} from './workbench.js';
import {face} from './panels.js';

const tierId = /^T[1-5]$/;
const hash = value => typeof value==='string' && /^(?:[a-f\d]{64}|[a-z\d+/_-]{43}=?)$/i.test(value);
function delivered(o) {
  return deliveryStep(o)===3 && hash(o.inboundTxHash) && hash(o.payoutTxHash) && o.refundTonNano==='0' &&
    typeof o.totalA9Raw==='string' && /^[1-9]\d{0,29}$/.test(o.totalA9Raw) && Array.isArray(o.issuedCards) &&
    o.issuedCards.length>0 && o.issuedCards.every(c=>typeof c?.tier==='string' && tierId.test(c.tier));
}

// History needs no observed transition. Only return a public catalog row, never an order.
export function creditSku(o,wallet,data) {
  const config=data?.config;
  if (config?.network!=='mainnet' || o?.network!=='mainnet' || o.status!=='COMPLETED' ||
      !hash(o.inboundTxHash) || !hash(o.payoutTxHash) || o.inboundTxHash===o.payoutTxHash || o.refundTonNano!=='0' ||
      typeof o.orderId!=='string' || !/^[a-f0-9]{32}$/.test(o.orderId) || o.memo!=='buy:'+o.orderId ||
      o.quoteState!=='LOCKED' || o.paymentAvailable!==false || ![2,3].includes(o.checkoutQuoteVersion) ||
      o.openMode!=='INSTANT' || !Array.isArray(data.skus) || !Array.isArray(config.presaleHotWallet?.allowedSkus)) return null;
  const retired=config.chestMall?.legacySkus?.find(s=>s?.skuId===o.skuId);
  const sku=retired || data.skus.find(s=>s?.skuId===o.skuId);
  if (!sku || sku.chestRewardVersion!==o.chestRewardVersion ||
      (!retired && !isBlind(sku) && !config.presaleHotWallet.allowedSkus.includes(o.skuId)) ||
      o.tonNano!==String(sku.priceNano) ||
      o.deliveryFeeNano!==String(sku.deliveryFeeNano) || o.payTonNano!==String(sku.totalPayNano) ||
      (isBlind(sku) ? !blindResult(o,sku) :
        o.chestRewardVersion!=='fixed-2x-v1' || o.totalA9Raw!==String(sku.baseA9Raw) ||
        o.baseA9Raw!==o.totalA9Raw || o.bonusA9Raw!=='0' || o.cardQuotaA9Raw!==String(sku.cardQuotaA9Raw))) return null;
  try {
    const payee=mainnetKey(o.payTo);
    const sale=config.presaleSaleWallet;
    const hot=config.presaleHotWallet.address;
    if (mainnetKey(o.walletAddress)!==wallet || payee===wallet ||
      ![sale?.address||hot,sale?.legacyHotWalletAddress||hot].some(a=>a && mainnetKey(a)===payee)) return null;
  } catch { return null; } // Malformed addresses must not enable sharing.
  return sku;
}
export function receiptCards(o) {
  const counts=new Map();
  for (const {tier} of o.issuedCards) counts.set(tier,(counts.get(tier)||0)+1);
  return [...counts];
}
export function cardsMatch(o,sku) {
  if (!sku || !delivered(o)) return false;
  const cards=receiptCards(o).sort(([a],[b])=>b.localeCompare(a)).map(([tier,n])=>n+'×'+tier).join(' + ');
  if (isBlind(sku)) {
    const result=blindResult(o,sku);
    return !!result && cards===cardLabel(result.reward.cards);
  }
  return cards===sku.guaranteedCardsZh && cards===sku.guaranteedCardsEn;
}
export function receiptSku(o,wallet,data) {
  const sku=creditSku(o,wallet,data);
  return cardsMatch(o,sku) ? sku : null;
}
export function shareableSku(o,wallet,data) {
  const sku=receiptSku(o,wallet,data);
  return sku && data.skus.includes(sku) && data.config.presaleHotWallet.allowedSkus.includes(sku.skuId) ? sku : null;
}
export function receiptTracker() {
  const pending = new Map(), shown = new Set();
  return (wallet,orders)=>{
    const events=[];
    for (const o of orders) {
      const id=o.orderId;
      if (typeof id!=='string' || !/^[a-f0-9]{32}$/.test(id) || o.network!=='mainnet') continue;
      const key=wallet+'/'+id;
      if (shown.has(key)) continue;
      const step=deliveryStep(o);
      if (step===1 || step===2) {
        pending.set(key,o.skuId);
        continue;
      }
      if (o.status!=='COMPLETED') { pending.delete(key); continue; }
      if (!o.skuId || pending.get(key)!==o.skuId || !delivered(o)) continue;
      pending.delete(key);
      shown.add(key);
      const {text,exact}=a9Display(o.totalA9Raw);
      events.push({skuId:o.skuId,amount:text,exact,cards:receiptCards(o)});
    }
    return events;
  };
}

export function nextFusion(cards,output,wallet,recipe) {
  if (!Array.isArray(cards) || !tierId.test(output?.tier) || recipe?.recipeVersion!=='v3' || recipe.requiredCount!==10 || recipe.fromTier!==output.tier ||
      recipe.toTier!=='T'+(Number(output.tier.slice(1))+1) || !tierId.test(recipe.toTier)) return null;
  // Ten unique cards suffice, but the delivered card must also be present.
  const ids=new Set();
  let found=false;
  for (const c of cards) {
    if (c?.tier!==output.tier || c.status!=='OWNED' || c.ownerWalletKey!==wallet) continue;
    if (c.cardId===output.cardId) found=true;
    if (ids.size<recipe.requiredCount && c.tradable===true && c.fusable===true && /^qc_[0-9a-f]{12}$/.test(c.cardId)) ids.add(c.cardId);
    if (found && ids.size===recipe.requiredCount) return 0;
  }
  return found ? recipe.requiredCount-ids.size : null;
}

export function panel(t,title,kind) {
  const dialog=node('dialog','moment '+kind);
  dialog.setAttribute('aria-label',title);
  const close=node('button','moment-close');
  close.setAttribute('aria-label',t('关闭','Close'));
  close.innerHTML=icon('x',19);
  close.onclick=()=>dialog.close();
  dialog.append(close);
  dialog.onclose=()=>dialog.remove();
  document.body.append(dialog);
  return dialog;
}

function momentArt() {
  const art=node('div','moment-art');
  art.setAttribute('aria-hidden','true');
  art.innerHTML='<div class="moment-orbit"></div><div class="moment-rays"></div>';
  return art;
}

export function stage(tiers,metal,skuId) {
  const art=momentArt();
  if (metal) {
    const chest=node('div','moment-case');
    chest.dataset.metal=metal;
    markRealm(chest,skuId);
    chest.innerHTML='<i class="m-chest-art lid"></i><i class="m-chest-art base"></i><i class="seam"></i>';
    art.append(chest);
  }
  const fan=node('div','moment-fan');
  if (!metal) {
    const input='T'+(Number(tiers[0][1])-1);
    for (let i=0;i<10;i++) {
      const tile=node('div','fusion-input');
      tile.innerHTML=face(input);
      fan.append(tile);
    }
  }
  for (const tier of tiers) {
    const card=node('div','moment-card');
    card.innerHTML=face(tier);
    fan.append(card);
  }
  art.append(fan);
  return art;
}

export function showReceipt(t,receipt,sku,actions) {
  const title=isBlind(sku)?t('秘境已到账','Realm delivered'):t('宝箱已到账','Chest delivered');
  const dialog=panel(t,title,'delivery');
  const header=node('div','moment-label',t(sku.zh,sku.en)+' · '+(isBlind(sku)?t('已到账','Delivered'):title));
  const qty=node('h2','', '+'+receipt.amount);
  if (receipt.exact) qty.title=receipt.exact;
  qty.append(node('small','',' A9'));
  const line=node('div','moment-receipt',t('冲关卡已入库','Cards in Vault'));
  if (isBlind(sku)) {
    qty.className='realm-amount';
    line.insertAdjacentHTML('beforeend',realmCards(receipt.cards.map(([tier,count])=>({tier,count}))));
  } else for (const [tier,n] of receipt.cards) line.append(node('b','',tier+' × '+n));
  const bot=node('a','moment-bot',t('去绑定 @A9_TonBot 领推送','Link @A9_TonBot for alerts'));
  bot.href='https://t.me/A9_TonBot';
  bot.target='_blank';
  bot.rel='noopener noreferrer';
  const faces=receipt.cards.map(([tier])=>tier);
  for (const [tier,n] of receipt.cards) {
    for(let i=1;i<n && faces.length<3;i++) faces.push(tier);
  }
  if (isBlind(sku)) faces.sort(); // The front card is drawn last.
  dialog.append(header,stage(faces.slice(0,3),sku.tier,sku.skuId),qty,line);
  for (const text of receipt.details||[]) dialog.append(node('small','moment-terms',text));
  dialog.append(...actions,bot);
  const feedback=node('div','share-feedback');
  feedback.setAttribute('role','status');
  dialog.append(feedback);
  dialog.showModal();
}

export function showFusion(t,output,remaining) {
  const tier=output.tier;
  const title=t('升级为 '+tier+' 冲关卡','Upgraded to '+tier);
  const dialog=panel(t,title,'fusion-result');
  const desc=node('p','moment-next',tier==='T5'?t('已达最高等级','Highest tier reached'):t('正在核对下一档进度…','Checking progress…'));
  const done=node('button','btn primary wide',t('收下','Done'));
  done.onclick=()=>dialog.close();
  dialog.append(node('div','moment-label',t('10 合 1 · 合成成功','10 into 1 · Fusion complete')),
    stage([tier],null),node('h2','',title),node('strong','moment-factor',t('锁仓额度 ×10','Stake capacity ×10')),desc,done);
  dialog.showModal();
  illuminate(dialog.querySelector('.moment-card'),tier,{swipe:true});
  if (tier!=='T5') remaining.then(n=>{
    if (!dialog.isConnected) return;
    desc.textContent=n==null ? t('下一档进度待核实','Progress unavailable') :
      n ? t('合成下一档还差 '+n+' 张可合成的 '+tier,'Need '+n+' more eligible '+tier+' cards') :
        t('已集齐下一档所需卡片','Enough cards for the next tier');
  });
  return dialog;
}

// These moments are only called from authenticated, user-initiated claims.
function giftActions(dialog,t,share) {
  const link=(text,path,primary=false)=>{
    const a=node('a','btn wide'+(primary?' primary':''),text);
    a.href=path;
    a.onclick=()=>dialog.close();
    return a;
  };
  dialog.append(link(dialog.classList.contains('newbie-result')?t('去合成升级 T2','Fuse into T2'):t('去合成','Fuse cards'),'#/market?tab=fusion',true),
    share || link(t('去秘境商城','Browse realms'),'#/market'),
    link(t('查看金库','View vault'),'#/rewards'),node('div','share-feedback'));
  dialog.showModal();
}

export function newbieReceipt(result,wallet) {
  const cards=result?.cards;
  if (result?.claimed!==true || result.alreadyClaimed || !Array.isArray(cards) || !cards.length ||
      (result.count!=null && cards.length!==result.count) ||
      !cards.every(c=>c?.tier==='T1' && /^qc_[a-f0-9]{12}$/.test(c.cardId) && c.status==='OWNED' &&
        (!c.ownerWalletKey || c.ownerWalletKey===wallet) && c.faceValueRaw==='100000000000') ||
      new Set(cards.map(c=>c.cardId)).size!==cards.length) return null;
  return {count:cards.length,limit:a9Display(BigInt(cards.length)*BigInt(cards[0].faceValueRaw))};
}

export function showNewbie(t,{count,limit}) {
  const title=t('新人冲关卡已入库','Starter cards delivered');
  const dialog=panel(t,title,'gift-result newbie-result');
  const art=momentArt();
  const n=Math.min(count,20);
  for(let i=0;i<n;i++){
    const tile=node('div','gift-card');
    tile.innerHTML=face('T1');
    tile.style.setProperty('--turn',((i-(n-1)/2)*5)+'deg');
    tile.style.setProperty('--delay',i*28+'ms');
    art.append(tile);
  }
  const qty=node('h2','');
  const roll=node('span','gift-roll');
  const track=node('span','');
  for(let i=0;i<=n;i++) track.append(node('b','','+'+Math.floor(count*i/n)));
  roll.append(track);
  qty.append(roll,node('small','',t(' 张 T1 冲关卡',' T1 cards')));
  qty.setAttribute('aria-label','+'+count+' T1');
  const quota=node('strong','moment-factor',limit.text+t(' A9 额度',' A9 capacity'));
  quota.title=limit.exact;
  dialog.append(node('div','moment-label',title),art,qty,quota,
    node('p','moment-next',t('10 张新人卡可合成 1 张绑定 T2','Fuse 10 starter cards into one bound T2')));
  giftActions(dialog,t);
}

export function chestReceipt(result,id,wallet) {
  const c=result?.chest;
  if (c?.chestId!==id || c.status!=='OPENED' || (c.ownerWalletKey && c.ownerWalletKey!==wallet) ||
      !/^(0|[1-9]\d{0,36})$/.test(result.rewardA9Raw) || typeof result.rewardA9Raw!=='string' ||
      !Array.isArray(result.issuedCards)) return null;
  const counts=new Map();
  for (const card of result.issuedCards) {
    if (!tierId.test(card?.tier) || (card.ownerWalletKey && card.ownerWalletKey!==wallet)) return null;
    counts.set(card.tier,(counts.get(card.tier)||0)+1);
  }
  return {amount:a9Display(result.rewardA9Raw),counts};
}

export function showFreeChest(t,receipt,chest,share) {
  const title=t('宝箱已开启','Chest opened');
  const dialog=panel(t,title,'delivery gift-result');
  const cardsOnly=receipt.amount.text==='0';
  const total=[...receipt.counts.values()].reduce((n,q)=>n+q,0);
  const qty=node('h2','',cardsOnly?'+'+total+t(' 张冲关卡',' cards'):'+'+receipt.amount.text+' A9');
  const line=node('div','moment-receipt',cardsOnly?'':t('获得冲关卡','Cards received'));
  if (!cardsOnly) qty.title=receipt.amount.exact;
  if (!receipt.counts.size && !cardsOnly) line.append(node('b','','0'));
  for (const [tier,n] of receipt.counts) line.append(node('b','',tier+' × '+n));
  dialog.append(node('div','moment-label',title),stage([...receipt.counts.keys()].slice(0,3),chest.tier),qty,line);
  giftActions(dialog,t,share);
}
