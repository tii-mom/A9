import {realmAttr} from './realm-art.js';
import { BLIND_CHEST_HISTORY, BLIND_CHEST_VERSION } from '../../../backend/src/paid-chest-rewards.mjs';
import { raw, scale } from './money.js';
import { chestPlan } from './entry-cost.js';

export const validQuantity = value => Number.isInteger(value) && value>=1 && value<=10;
export function boxQuote({priceNano,deliveryFeeNano},quantity) {
  if (!validQuantity(quantity)) throw new RangeError('INVALID_QUANTITY');
  const principal=BigInt(priceNano)*BigInt(quantity);
  return {priceNano:principal,totalPayNano:principal+BigInt(deliveryFeeNano)};
}
export const boxTerms = t => t('同档每单 1–10 个，发货费只收一次。收款确认后存入金库，每次免费开启 1 个，付款无法撤销。',
  'Buy 1–10 realms of one tier per order with one delivery fee. Stored in your Vault after payment is verified. Open one at a time for free. Sales are final. ');
export function pickQuantity(t,initial,onChange,max=10) {
  const picker=document.createElement('fieldset');
  picker.className='box-pick';
  const label=document.createElement('legend');
  const limit=document.createElement('span');
  limit.textContent=t('每单最多 '+max+' 个','Max '+max+' per order');
  label.append(t('购买数量','Quantity'),limit);
  picker.append(label);
  let current=initial;
  const select=next=>{
    if (picker.disabled || !validQuantity(next) || next>max || current===next) return;
    current=next;
    sync();
    onChange(current);
  };
  const step=(text,delta,aria)=>{
    const button=document.createElement('button');
    button.type='button';
    button.textContent=text;
    if (aria) button.setAttribute('aria-label',aria);
    button.onclick=()=>select(delta ? current+delta : Number(text));
    return button;
  };
  const down=step('−',-1,t('减少一个','Remove one realm'));
  const up=step('+',1,t('增加一个','Add one realm'));
  const qty=document.createElement('output');
  qty.setAttribute('aria-label',t('已选数量','Selected quantity'));
  const amounts=[1,5,10];
  const options=amounts.map(n=>step(n));
  picker.onkeydown=event=>{
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat) return;
    const next={ArrowLeft:current-1,ArrowRight:current+1,Home:1,End:max}[event.key];
    if (next===undefined) return;
    event.preventDefault();
    select(next);
    if (event.target.disabled) options[amounts.indexOf(current)]?.focus({preventScroll:true});
  };
  function sync() {
    qty.textContent=String(current);
    down.disabled=current===1;
    up.disabled=current===max;
    options.forEach((el,i)=>{
      el.disabled=amounts[i]>max;
      const pressed=String(amounts[i]===current);
      if (el.getAttribute('aria-pressed')!==pressed) el.setAttribute('aria-pressed',pressed);
    });
  }
  picker.append(down,qty,up,...options);
  sync();
  return picker;
}

const faces = Object.fromEntries(['T1','T2','T3','T4','T5'].map((tier,i) =>
  [tier,{faceValueRaw:100n * scale * 10n**BigInt(i)}]));

function sameRow(row,expected) {
  return row?.weightBps === expected.weightBps && row.rewardId === expected.rewardId && row.a9Raw === expected.a9Raw &&
    Array.isArray(row.cards) && row.cards.length === expected.cards.length &&
    expected.cards.every(({tier,count},i)=>tier===row.cards[i]?.tier && count===row.cards[i].count);
}

// Pin the advertised rewards to the immutable version. Prices and effective
// fees are still checked against the server catalog and the signed order.
export function isBlind(sku) {
  if (sku?.chestRewardVersion !== BLIND_CHEST_VERSION) return false;
  const spec = BLIND_CHEST_HISTORY.find(item=>item.skuId===sku.skuId);
  return !!spec && spec.tier===sku.tier && spec.zh===sku.zh && spec.en===sku.en &&
    String(sku.baseA9Raw)===spec.blindRewards[0].a9Raw &&
    String(sku.maxA9Raw)===spec.blindRewards.at(-1).a9Raw &&
    String(sku.maxBoostA9Raw)===String(BigInt(sku.maxA9Raw)-BigInt(sku.baseA9Raw)) &&
    sku.cardQuotaA9Raw===null && ((sku.guaranteedCardsZh==null && sku.guaranteedCardsEn==null) ||
      (sku.guaranteedCardsZh==='见完整概率表' && sku.guaranteedCardsEn==='See all outcomes')) &&
    sku.rareDropZh==null && sku.rareDropEn==null &&
    Array.isArray(sku.blindRewards) && sku.blindRewards.length===spec.blindRewards.length &&
    spec.blindRewards.every((reward,i)=>sameRow(sku.blindRewards[i],reward));
}

export const cardValue = cards => cards.reduce((sum,c)=>sum+BigInt(c.count)*faces[c.tier].faceValueRaw,0n);
export const cardLabel = cards => cards.map(c=>c.count+'×'+c.tier).join(' + ');

// A zero bonus is a real draw, so the mere presence of a total is insufficient.
export function blindResult(o,sku) {
  if (!isBlind(sku) || o?.skuId!==sku.skuId || o.bonusRolled!==true || o.chestRewardVersion!==sku.chestRewardVersion ||
    o.baseA9Raw!==String(sku.baseA9Raw)) return null;
  // A9 totals can be identical for rows with and without a T5.
  const reward=sku.blindRewards.find(row=>row.a9Raw===o.totalA9Raw && sameRow(o.blindReward,row));
  if (!reward ||
    o.bonusA9Raw!==String(BigInt(reward.a9Raw)-BigInt(sku.baseA9Raw)) ||
    o.cardQuotaA9Raw!==String(cardValue(reward.cards))) return null;
  return { reward, stakeRaw:chestPlan(reward.a9Raw,reward.cards,faces).stakeRaw };
}

export function orderSku(config,id) {
  return config?.chestMall?.skus?.find(s=>s.skuId===id) ??
    config?.chestMall?.legacySkus?.find(s=>s.skuId===id);
}

// Count every matching outcome once, even if it contains two of the tier.
// Retired products keep the odds on the version the buyer purchased.
export function liveOdds(sku,match){
  const n=sku.pool.counts.reduce((sum,v,i)=>sum+(match(sku.blindRewards[i],i)?v:0),0);
  return sku.pool.remaining?Number((100*n/sku.pool.remaining).toFixed(4)):0;
}
export function liveRange(sku){
  const rows=sku.pool?.remaining?sku.blindRewards.filter((r,i)=>sku.pool.counts[i]):null;
  return rows?[rows[0].a9Raw,rows.at(-1).a9Raw]:[sku.baseA9Raw,sku.maxA9Raw];
}
export function tierOdds(sku,tier,minimum=1) {
  if(sku.pool)return liveOdds(sku,r=>r.cards.some(c=>c.tier===tier&&c.count>=minimum));
  return sku.blindRewards.reduce((sum,r)=>
    sum+(r.cards.some(c=>c.tier===tier && c.count>=minimum)?r.weightBps:0),0)/100;
}

export function blindLabel(sku,t) {
  if(sku.pool&&!sku.pool.remaining)return t('已售罄','Sold out');
  const tier=sku.pool?[...sku.blindRewards.at(-1).cards].reverse().find(c=>c.tier!=='T5').tier:sku.blindRewards.at(-1).cards.find(c=>c.tier!=='T5').tier;
  const odds=tierOdds(sku,tier);
  const top=tierOdds(sku,'T5');
  const base=odds===100 ? t('保底 '+tier,'1+ '+tier) : t(odds+'% 开出 '+tier,odds+'% for '+tier);
  return top ? base+' · '+top+'% T5' : base;
}

export function blindDescription(sku,t) {
  const price=sku.priceNano==null?sku.priceGram:raw(sku.priceNano);
  const total=sku.totalPayNano==null?sku.totalPayGram:raw(sku.totalPayNano);
  return [t(sku.zh,sku.en),t('单价 ','Unit price ')+price+' GRAM',
    t('保底 ','Min ')+raw(liveRange(sku)[0])+' A9',t('最高 ','Max ')+raw(liveRange(sku)[1])+' A9',
    t('买 1 个应付 ','Total for one ')+total+' GRAM'].join(' · ');
}

export function blindCard(sku,t) {
  const title=t(sku.zh,sku.en).replace(/(?:秘境| Realm)$/,'');
  const price=sku.priceNano==null?sku.priceGram:raw(sku.priceNano);
  return `<strong class="m-title">${title}</strong>
    <span class="m-plinth" aria-hidden="true"><span class="m-float"><span class="m-chest-art"${realmAttr(sku.skuId)} data-metal="${sku.tier}"></span></span></span>
    <span class="m-sku-info">
      <b>${price} <small>GRAM</small></b>
      <span class="blind-high">${raw(liveRange(sku)[0])} – ${raw(liveRange(sku)[1])} A9</span>
    </span>`;
}
