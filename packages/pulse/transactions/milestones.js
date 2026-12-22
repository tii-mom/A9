// Display-only receipts. A first read of a historical order is never a transition.
import {deliveryStep} from './checkout.js';
import {mainnetKey} from './client.js';
import {a9Display} from '../js/money.js';
import {icon} from '../js/primitives.js';
import {face} from './panels.js';

const tierId = /^T[1-5]$/;
const hash = value => typeof value==='string' && /^(?:[a-f\d]{64}|[a-z\d+/_-]{43}=?)$/i.test(value);
function delivered(o) {
  return deliveryStep(o)===3 && hash(o.inboundTxHash) && hash(o.payoutTxHash) && o.refundTonNano==='0' &&
    typeof o.totalA9Raw==='string' && /^[1-9]\d{0,29}$/.test(o.totalA9Raw) && Array.isArray(o.issuedCards) &&
    o.issuedCards.length>0 && o.issuedCards.every(c=>typeof c?.tier==='string' && tierId.test(c.tier));
}

// History needs no observed transition. Only return a public catalog row, never an order.
export function shareableSku(o,wallet,data) {
  const config=data?.config;
  if (config?.network!=='mainnet' || o?.network!=='mainnet' || !delivered(o) ||
      typeof o.orderId!=='string' || !/^[a-f0-9]{32}$/.test(o.orderId) || o.memo!=='buy:'+o.orderId ||
      o.quoteState!=='LOCKED' || o.paymentAvailable!==false || o.checkoutQuoteVersion!==2 ||
      o.chestRewardVersion!=='fixed-2x-v1' || o.openMode!=='INSTANT' ||
      !Array.isArray(data.skus) || !Array.isArray(config.presaleHotWallet?.allowedSkus) ||
      !config.presaleHotWallet.allowedSkus.includes(o.skuId)) return null;
  const sku=data.skus.find(s=>s?.skuId===o.skuId);
  if (!sku || sku.chestRewardVersion!==o.chestRewardVersion || o.totalA9Raw!==String(sku.baseA9Raw) ||
      o.baseA9Raw!==o.totalA9Raw || o.bonusA9Raw!=='0' || o.tonNano!==String(sku.priceNano) ||
      o.deliveryFeeNano!==String(sku.deliveryFeeNano) || o.payTonNano!==String(sku.totalPayNano) ||
      o.cardQuotaA9Raw!==String(sku.cardQuotaA9Raw)) return null;
  const counts=new Map();
  for (const {tier} of o.issuedCards) counts.set(tier,(counts.get(tier)||0)+1);
  const cards=[...counts].sort(([a],[b])=>b.localeCompare(a)).map(([tier,n])=>n+'×'+tier).join(' + ');
  if (cards!==sku.guaranteedCardsZh || cards!==sku.guaranteedCardsEn) return null;
  try {
    const payee=mainnetKey(o.payTo);
    const sale=config.presaleSaleWallet;
    const hot=config.presaleHotWallet.address;
    if (mainnetKey(o.walletAddress)!==wallet || payee===wallet ||
      ![sale?.address||hot,sale?.legacyHotWalletAddress||hot].some(a=>a && mainnetKey(a)===payee)) return null;
  } catch { return null; } // Malformed addresses must not enable sharing.
  return sku;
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
      const counts=new Map();
      for (const {tier} of o.issuedCards) counts.set(tier,(counts.get(tier)||0)+1);
      pending.delete(key);
      shown.add(key);
      const {text,exact}=a9Display(o.totalA9Raw);
      events.push({skuId:o.skuId,amount:text,exact,cards:[...counts]});
    }
    return events;
  };
}

export function nextFusion(cards,output,wallet,recipe) {
  if (!Array.isArray(cards) || !tierId.test(output?.tier) || recipe?.recipeVersion!=='v3' || recipe.requiredCount!==10 || recipe.fromTier!==output.tier ||
      recipe.toTier!=='T'+(Number(output.tier.slice(1))+1) || !tierId.test(recipe.toTier)) return null;
  const ids=new Set(cards.filter(c=>c?.tier===output.tier && c.status==='OWNED' &&
    c.tradable===true && c.fusable===true && c.ownerWalletKey===wallet &&
    /^qc_[0-9a-f]{12}$/.test(c.cardId)).map(c=>c.cardId));
  if (!cards.some(c=>c?.cardId===output.cardId && c.tier===output.tier && c.ownerWalletKey===wallet && c.status==='OWNED')) return null;
  return Math.max(0,recipe.requiredCount-ids.size);
}

function node(tag,cls,text) {
  const n=document.createElement(tag);
  n.className=cls;
  if (text!=null) n.textContent=text;
  return n;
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

function stage(tiers,metal) {
  const art=node('div','moment-art');
  art.setAttribute('aria-hidden','true');
  art.innerHTML='<div class="moment-orbit"></div><div class="moment-rays"></div>';
  if (metal) {
    const chest=node('div','moment-case');
    chest.dataset.metal=metal;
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
  const title=t('宝箱已到账','Chest delivered');
  const dialog=panel(t,title,'delivery');
  const header=node('div','moment-label',t(sku.zh,sku.en)+' · '+title);
  const qty=node('h2','', '+'+receipt.amount);
  if (receipt.exact) qty.title=receipt.exact;
  qty.append(node('small','',' A9'));
  const line=node('div','moment-receipt',t('冲关卡已入库','Cards in Vault'));
  for (const [tier,n] of receipt.cards) line.append(node('b','',tier+' × '+n));
  const bot=node('a','moment-bot',t('去绑定 @A9_TonBot 领推送','Link @A9_TonBot for alerts'));
  bot.href='https://t.me/A9_TonBot';
  bot.target='_blank';
  bot.rel='noopener noreferrer';
  const faces=receipt.cards.map(([tier])=>tier);
  for (const [tier,n] of receipt.cards) {
    for(let i=1;i<n && faces.length<3;i++) faces.push(tier);
  }
  dialog.append(header,stage(faces.slice(0,3),sku.tier),qty,line,...actions,bot);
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
  if (tier!=='T5') remaining.then(n=>{
    if (!dialog.isConnected) return;
    desc.textContent=n==null ? t('下一档进度待核实','Progress unavailable') :
      n ? t('合成下一档还差 '+n+' 张可合成的 '+tier,'Need '+n+' more eligible '+tier+' cards') :
        t('已集齐下一档所需卡片','Enough cards for the next tier');
  });
  return dialog;
}
