import {realmAttr} from './realm-art.js';
// The same order sheet serves the offline demo and both checkout paths.
// Keep the quantity controls mounted while reading the odds or rules.
import {blindLabel,tierOdds,cardValue,pickQuantity,boxQuote} from './blind-box.js';
import {tierBadge,realmCards} from './realm-rewards.js';
import {raw} from './money.js';
import {icon} from './primitives.js';

export function outcomes(sku,t) {
  const rows=sku.blindRewards;
  const minimum=rows.map(r=>cardValue(r.cards)).reduce((a,b)=>a<b?a:b);
  const tiers=[...new Set(rows.flatMap(r=>r.cards.map(c=>c.tier)))].sort().reverse();
  const previous=sku.tier==='diamond' ? ['17,500',[{tier:'T3',count:3},{tier:'T2',count:5}]] :
    sku.tier==='legendary' ? ['195,000',[{tier:'T4',count:3},{tier:'T3',count:9}]] : null;
  return `<section class="blind-odds">
    <p>${t('每个秘境独立抽取一行奖励。','Each realm independently awards one row below.')}</p>
    <table>
      <thead><tr><th scope="col">${t('概率','Odds')}</th><th scope="col" class="realm-currency">${t('实收 A9','Total A9')}</th>
        ${tiers.map(tier=>`<th scope="col" aria-label="${tier} ${t('冲关卡张数','card count')}">${tierBadge(tier)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r=>`<tr${r.cards.some(c=>c.tier==='T5')?' class="has-t5"':''}><td>${r.weightBps/100}%</td><td>${raw(r.a9Raw)}</td>${tiers.map(tier=>{
        const card=r.cards.find(c=>c.tier===tier);
        return card ? `<td class="realm-qty">${card.count}</td>` : '<td class="realm-none">–</td>';
      }).join('')}</tr>`).join('')}</tbody>
    </table>
    <p>${t('卡片单位为张。冲关额度至少 ','Card counts by tier. Minimum entry value ')}${raw(minimum)} A9${t('，高阶卡可替代低阶卡。','. Higher tiers can replace lower ones.')}</p>
    ${previous ? `<div class="blind-change">
      <p>${t('旧版对照 · 本次可能更少，以下不是保底。','Previous fixed reward · You may receive less.')}</p>
      <span>${previous[0]} A9</span>${realmCards(previous[1])}
    </div>` : ''}
  </section>`;
}

function rules(sku,t,tiers) {
  const t5=tierOdds(sku,'T5');
  const twins=tierOdds(sku,'T4',2);
  const drop=t5
    ? t('开出 T5 的概率为 '+t5+'%。使用 1 张 T5 需锁仓 1,000,000 A9。',
        'A T5 drops in '+t5+'% of realms of this tier. Using one requires a stake of 1,000,000 A9.')
    : t('本档不直接开出 T5。','This tier does not drop T5.');
  const ranks=['T1','T2','T3','T4'];
  const known=ranks.every((tier,i)=>tiers?.[tier]?.fusionInputCount===10 &&
    tiers[tier].fusableTo==='T'+(i+2) && typeof tiers[tier].fusionFeeA9Raw==='string' &&
    /^[1-9]\d{0,29}$/.test(tiers[tier].fusionFeeA9Raw));
  const split=known?raw(BigInt(tiers.T2.fusionFeeA9Raw)+BigInt(tiers.T3.fusionFeeA9Raw)):'';
  const fees=known ? `<div class="rule-fees">${ranks.map(tier=>
    `<div>${tierBadge(tier)}${icon('arrowRight',14)}${tierBadge(tiers[tier].fusableTo)}
      <b>${raw(tiers[tier].fusionFeeA9Raw)} <small>A9</small></b></div>`).join('')}</div>`
    : `<p>${t('合成费待核实，请在合成页确认。','Check the Fusion tab for current fees.')}</p>`;
  const line=(glyph,key,value)=>`<div>${icon(glyph,18)}<span>${key}</span><b>${value}</b></div>`;
  return `<div class="realm-rules">
    <section class="rule-route">
      <h3>${icon('vault',21)}${t('金库','Vault')}${icon('chevronRight',14)}${t('我的秘境','My realms')}</h3>
      <p>${t('收款确认后入库，每次免费开 1 个。可逐张或一键翻卡。','Stored on payment confirmation. Open one realm at a time for free. Reveal cards individually or all at once.')}</p>
      <div>${line('wallet','A9',t('购买钱包','Paying wallet'))}
      ${line('cards',t('冲关卡','Quest cards'),t('金库','Vault'))}</div>
    </section>
    <div class="reading-list">
      ${ruleItem(t('冲关用卡','Using cards'),t('每轮一次，最多 3 张','Once per round, up to 3'),
        `<p>${t('按卡面额度锁仓 A9，用过的卡不退。','Stake the A9 shown. Used cards are not returned.')}</p>
         <p>${t('未用卡可交易。T1–T4 可合成，T5 最高。','Trade unused cards. Fuse T1–T4 up to T5.')}</p>`)}
      ${ruleItem(t('合成费用','Fusion fees'),t('同级 10 合 1','10 of one tier → 1'),
        fees+`<p>${t('10 张 T4 可合成 1 张 T5。','Fuse 10 T4s into a T5.')}</p>`)}
      ${twins?ruleItem(t('奇点奖励','Singularity'),twins+'% '+t('双 T4','twin T4')+(t5?t(' · 含 ',' incl. ')+t5+'% T5':''),
        `<p>${t('保底 1 张 T4。'+(twins-t5)+'% 开出双 T4。','At least one T4. '+(twins-t5)+'% give two T4s.')}
         ${t5?t('另有 '+t5+'% 开出双 T4 和 1 张 T5。使用 T5 需锁仓 1,000,000 A9。','Another '+t5+'% give two T4s and a T5. Using T5 requires staking 1,000,000 A9.'):''}</p>`+
        (known?`<p>${t('若抽中 30% 的组合，先将 10 张 T2 合成 1 张 T3，再用它与另 9 张 T3 合成第二张 T4。共需 '+split+' A9。','In the 30% outcome, fuse 10 T2 into 1 T3, then combine it with the other 9 T3 for a second T4. Total fee '+split+' A9.')}</p>`:'')):
        ruleItem(t('冲关卡奖励','Card rewards'),blindLabel(sku,t),`<p>${drop}</p>`)}
    </div>
  </div>`;
}

export function ruleItem(title,hint,body) {
  return `<details name="realm-rule"><summary><b>${title}</b><span>${hint}</span>${icon('chevronRight',16)}</summary>
    <div class="reading-body">${body}</div></details>`;
}

const offerTab=(key,label)=>`<button type="button" role="tab" id="bo-tab-${key}" aria-controls="bo-${key}"
  aria-selected="${key==='buy'}" tabindex="${key==='buy'?0:-1}">${label}</button>`;
const panel=(key,body)=>`<div id="bo-${key}" role="tabpanel" aria-labelledby="bo-tab-${key}"${key==='buy'?'':' hidden'}>${body}</div>`;

// Called only for a current, purchasable realm, before the tab handlers bind.
export function addInviteTab(modal,t) {
  const offer=modal.querySelector('.box-offer');
  if (!offer) return;
  offer.querySelector('.bo-tabs').insertAdjacentHTML('beforeend',offerTab('invite',t('邀请奖励','Invite')));
  offer.querySelector('.bo-back').insertAdjacentHTML('beforebegin',panel('invite',''));
  return offer.querySelector('#bo-invite');
}

export function boxOffer(sku,t,tiers,{demo=false,notice='',action='',billing='',recipient='',alert=''}={}) {
  const tabs=[['buy',t('概览','Overview')],['odds',t('概率','Odds')],['rules',t('规则','Rules')]];
  if (billing) tabs.push(['bill',t('付款','Payment')]);
  const main=`${alert}<div class="bo-hero buy-total" data-metal="${sku.tier}">
      <div class="bo-range">
        <span>${t('单个奖励范围','Rewards per realm')}</span>
        <b>${raw(sku.baseA9Raw)} – ${raw(sku.maxA9Raw)} <small>A9</small></b>
        <span class="bo-unit">${raw(sku.priceNano)} GRAM${t(' / 个',' each')}</span>
      </div>
      <span class="bo-art"><span class="m-chest-art"${realmAttr(sku.skuId)} data-metal="${sku.tier}" aria-hidden="true"></span></span>
    </div>
    <div class="box-cost">
      <div class="bo-pricing">
        <div><span class="bo-price">${t('单价','Unit price')}</span><b>${raw(sku.priceNano)} GRAM</b></div>
        <div><span>${t('发货费（每单）','Delivery per order')}</span><b>${raw(sku.deliveryFeeNano)} GRAM</b></div>
        ${recipient}
      </div>
      <div class="bo-note">${icon('vault',16)}<span>${demo?t('存入金库，每次免费开 1 个。模拟免网络费。','Sent to your Vault. Open one at a time for free. No demo network fee.'):t('收款后入库，逐个免费开。付款不可撤销。','Stored on payment. Free to open one by one. Sales are final.')}</span></div>
      ${notice}
      ${action}
    </div>`;
  return `<div class="box-offer${demo?' bo-demo':' m-live-detail'}${billing?' direct-detail':''}">
    <div class="bo-tabs" role="tablist" aria-label="${t('秘境详情','Realm details')}">${tabs.map(([key,label])=>offerTab(key,label)).join('')}</div>
    ${panel('buy',main)}
    ${panel('odds',outcomes(sku,t))}
    ${panel('rules',rules(sku,t,tiers))}
    ${billing?panel('bill',billing):''}
    <button type="button" class="btn bo-back" hidden>${icon('arrowLeft',16)}${t('返回概览','Back to overview')}</button>
  </div>`;
}

export function bindBoxTabs(modal) {
  const offer=modal.querySelector('.box-offer');
  if (!offer) return;
  const tabs=[...offer.querySelectorAll('[role=tab]')];
  const back=offer.querySelector('.bo-back');
  function select(next) {
    // Anchor the tab bar to the overview, even on a shorter invitation panel.
    if (!next) offer.style.removeProperty('--overview-height');
    else if (back.hidden) offer.style.setProperty('--overview-height',offer.offsetHeight+'px');
    tabs.forEach((tab,i)=>{
      tab.setAttribute('aria-selected',String(i===next));
      tab.tabIndex=i===next ? 0 : -1;
      offer.querySelector('#'+tab.getAttribute('aria-controls')).hidden=i!==next;
    });
    if (tabs[next].id!=='bo-tab-rules') offer.querySelectorAll('#bo-rules details[open]').forEach(item=>{item.open=false;});
    back.hidden=next===0;
    modal.scrollTop=0;
    tabs[next].focus({preventScroll:true});
  }
  tabs.forEach((tab,i)=>{
    tab.onclick=()=>select(i);
    tab.onkeydown=e=>{
      const next={ArrowRight:(i+1)%tabs.length,ArrowLeft:(i+tabs.length-1)%tabs.length,Home:0,End:tabs.length-1}[e.key];
      if (next!==undefined) { e.preventDefault(); select(next); }
    };
  });
  back.onclick=()=>select(0);
}

// The payable amount is always calculated from the quote. Tab state, rendered
// prices and text in the quantity field are never used as payment inputs.
export function bindBoxQuote(modal,t,pricing,initial,onChange) {
  const cost=modal.querySelector('.box-cost');
  const line=cost.querySelector('.bo-price');
  let quantity=initial;
  function update(value) {
    quantity=value;
    const quote=boxQuote(pricing,quantity);
    line.textContent=t('小计','Subtotal')+' · '+raw(pricing.priceNano)+' × '+value;
    const subtotal=raw(quote.priceNano);
    line.nextElementSibling.textContent=subtotal.replace(/\.\d$/,'$&0')+' GRAM';
    onChange(quote,value);
  }
  const picker=pickQuantity(t,initial,update);
  cost.prepend(picker);
  update(initial);
  return {get quantity(){return quantity;},lock(value){picker.disabled=value;}};
}
