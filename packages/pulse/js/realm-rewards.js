import {cardFace} from './primitives.js';
import {raw} from './money.js';

// Render structured values only. Never parse a localized string or infer a
// reward from the artwork, amount, order quantity or probability table.
export function tierBadge(tier) {
  if (typeof tier!=='string' || !/^T[1-5]$/.test(tier)) throw new TypeError('INVALID_CARD_TIER');
  return `<span class="realm-tier pass-${tier[1]}">${tier}</span>`;
}

export function realmCards(cards) {
  return '<span class="realm-cards">'+cards.map(({tier,count})=>{
    if (!Number.isSafeInteger(count) || count<1) throw new TypeError('INVALID_CARD_COUNT');
    return `<span class="realm-card">${tierBadge(tier)} <span class="realm-count">× ${count}</span></span>`;
  }).join(' ')+'</span>';
}

export const realmAmount = (amount,plus=true) =>
  `<span class="realm-amount">${plus?'+':''}${raw(amount)} <span class="realm-unit">A9</span></span>`;

export function realmReward(t,amount,cards) {
  return `<div class="realm-reward">
    ${realmAmount(amount)}
    <span class="realm-caption">${t('冲关卡','Quest cards')}</span>
    ${realmCards(cards)}
  </div>`;
}

// The large receipt uses the existing quest card art, with counts separate
// from the artwork. Preserve the supplied order, including mixed inventories of all five tiers.
export function realmInventory(t,cards) {
  const total=cards.reduce((sum,c)=>sum+c.count,0);
  const grades=cards.map(({tier,count})=>{
    if (!Number.isSafeInteger(count) || count<1) throw new TypeError('INVALID_CARD_COUNT');
    const face=cardFace(tier,null,'back');
    if (!face) throw new TypeError('INVALID_CARD_TIER');
    return `<div class="realm-grade">
      <span class="realm-thumb" aria-hidden="true">${face}</span>
      <div><span>${tier}</span><b>${count}${t('<small>张</small>','')}</b></div>
    </div>`;
  });
  return `<div class="realm-tally"><h3>${t('冲关卡','Quest cards')}</h3>
      <span>${t('共 ','')}<b>${total}</b>${t(' 张',total===1?' card':' cards')}</span></div>
    <div class="realm-grades">${grades.join('')}</div>`;
}
