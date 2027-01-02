import {realmAttr} from './realm-art.js';
// The same order sheet serves the offline demo and both checkout paths.
// Keep the quantity controls mounted while reading the odds or rules.
import {liveRange,liveOdds,blindLabel,tierOdds,cardValue,pickQuantity,boxQuote} from './blind-box.js';
import {fixedCards} from './public-data.js';
import {tierBadge,realmCards} from './realm-rewards.js';
import {raw} from './money.js';
import {icon} from './primitives.js';

// Compare only a verified, retired fixed offer at the same unit price. A past
// reward never supplies the new floor, price, card mix or checkout SKU.
function fixedComparison(sku,legacySkus) {
  if (!Array.isArray(legacySkus)) return;
  const old=legacySkus.find(s=>s?.chestRewardVersion==='fixed-2x-v1' &&
    String(s.priceNano)===String(sku.priceNano));
  const label=old && fixedCards[old.tier];
  if (typeof label!=='string' || old.skuId!=='chest_'+old.tier || label!==old.guaranteedCardsZh || old.guaranteedCardsEn!==label ||
      String(old.maxBoostA9Raw)!=='0' || !/^[1-9]\d{0,35}$/.test(old.baseA9Raw)) return;
  const cards=label.split(' + ').map(group=>{
    const [count,tier]=group.split('×');
    return {tier,count:Number(count)};
  });
  const quota=cardValue(cards);
  if (String(quota)===String(old.cardQuotaA9Raw) && quota===2n*BigInt(old.baseA9Raw))
    return {amount:raw(old.baseA9Raw),cards};
}

export function outcomes(sku,t,legacySkus) {
  const rows=sku.blindRewards;
  const p=sku.pool;
  const odds=i=>p?(p.remaining?liveOdds(sku,(_,k)=>k===i)+'%<br><small>'+p.counts[i]+t(' 份',' left')+'</small>':'–'):rows[i].weightBps/100+'%';
  const minimum=rows.map(r=>cardValue(r.cards)).reduce((a,b)=>a<b?a:b);
  const tiers=[...new Set(rows.flatMap(r=>r.cards.map(c=>c.tier)))].sort().reverse();
  const previous=fixedComparison(sku,legacySkus);
  return `<section class="blind-odds">
    <p>${p?t('未抽 '+p.remaining+' / '+p.total+' 份。下单锁定下表概率。同档同批付款核清后逐盒随机抽取，不放回。','Undrawn '+p.remaining+' / '+p.total+'. Odds lock at checkout. Each group draws without replacement once payments clear.'):sku.pool===null?t('暂时无法核对余量。以下为期初占比。','Stock unavailable. Initial shares below.'):t('每个秘境独立抽取一行奖励。','One independent draw per realm.')}</p>
    <table aria-label="${t('单个秘境的奖励概率','Odds per realm')}">
      <thead><tr><th scope="col">${t('概率','Odds')}</th><th scope="col" class="realm-currency">${t('实收 A9','Total A9')}</th>
        ${tiers.map(tier=>`<th scope="col" aria-label="${tier} ${t('冲关卡张数','card count')}">${tierBadge(tier)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((r,i)=>`<tr${r.cards.some(c=>c.tier==='T5')?' class="has-t5"':''}><td>${odds(i)}</td><td>${raw(r.a9Raw)}</td>${tiers.map(tier=>{
        const card=r.cards.find(c=>c.tier===tier);
        return card ? `<td class="realm-qty">${card.count}</td>` : '<td class="realm-none">–</td>';
      }).join('')}</tr>`).join('')}</tbody>
    </table>
    <p>${t('卡片张数按等级列出。卡面总额度至少 ','Card counts by tier. Combined card limits from ')}${raw(minimum)} A9${t('。按选用卡片的面额锁仓。','. Stake the value of the cards you use.')}</p>
    ${previous ? `<div class="blind-change">
      <p>${t('同价旧版对照 · 本次可能更少，以下不是保底。','Previous fixed reward · You may receive less.')}</p>
      <span>${previous.amount} A9</span>${realmCards(previous.cards)}
    </div>` : !legacySkus?.length ? `<p>${t('旧版奖励不作为本次保底。','Past rewards are not guaranteed.')}</p>` : ''}
  </section>`;
}

function fusionExample(rows,tiers,t) {
  const example=rows.find(({cards})=>cards.length===3 && cards.some(c=>c.tier==='T4'&&c.count===1) &&
    cards.some(c=>c.tier==='T3'&&c.count===9) && cards.some(c=>c.tier==='T2'&&c.count===10));
  if (!example) return '';
  const odds=example.weightBps/100+'%';
  const fee=raw(BigInt(tiers.T2.fusionFeeA9Raw)+BigInt(tiers.T3.fusionFeeA9Raw));
  return `<p>${t('以 '+odds+' 这组为例，10 张 T2 合成 1 张 T3，再与另 9 张 T3 合成第二张 T4。共需 '+fee+' A9。',
    'For the '+odds+' outcome, fuse 10 T2s into a T3, then combine it with the other 9 T3s for a second T4. Total fee '+fee+' A9.')}</p>`;
}

function rules(sku,t,tiers) {
  const t5=tierOdds(sku,'T5');
  const twins=tierOdds(sku,'T4',2);
  const withT5=sku.pool?liveOdds(sku,r=>r.cards.some(c=>c.tier==='T4'&&c.count>=2)&&r.cards.some(c=>c.tier==='T5')):sku.blindRewards.reduce((bps,r)=>bps+(r.cards.some(c=>c.tier==='T4'&&c.count>=2) &&
    r.cards.some(c=>c.tier==='T5') ? r.weightBps : 0),0)/100;
  const limit=raw(cardValue([{tier:'T5',count:1}]));
  const drop=t5
    ? t('开出 T5 的概率为 '+t5+'%。使用 1 张 T5 需锁仓 '+limit+' A9。',
        'A T5 drops in '+t5+'% of draws. Using one requires a stake of '+limit+' A9.')
    : t('本档不直接开出 T5。','This tier does not drop T5.');
  const ranks=['T1','T2','T3','T4'];
  const known=ranks.every((tier,i)=>tiers?.[tier]?.fusionInputCount===10 &&
    tiers[tier].fusableTo==='T'+(i+2) && typeof tiers[tier].fusionFeeA9Raw==='string' &&
    /^[1-9]\d{0,29}$/.test(tiers[tier].fusionFeeA9Raw));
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
      ${ruleItem(t('冲关卡奖励','Card rewards'),blindLabel(sku,t),
        `<p>${twins?t(twins+'% 开出至少 2 张 T4。',twins+'% give at least two T4s. '):''}${drop}
        ${withT5?t('同时获得双 T4 和 T5 的概率为 '+withT5+'%，已计入上述概率。',withT5+'% give both. This is included in both rates.'):''}</p>`+
        (known&&twins&&!sku.pool?fusionExample(sku.blindRewards,tiers,t):''))}
    </div>
  </div>`;
}

export function ruleItem(title,hint,body) {
  return `<details name="realm-rule"><summary><b>${title}</b><span>${hint}</span>${icon('chevronRight',16)}</summary>
    <div class="reading-body">${body}</div></details>`;
}

const offerTab=(key,label)=>`<button type="button" role="tab" id="bo-tab-${key}" aria-controls="bo-${key}"
  aria-selected="${key==='buy'}" tabindex="${key==='buy'?0:-1}">${label}</button>`;
const panel=(key,body)=>`<div id="bo-${key}" role="tabpanel" aria-labelledby="bo-tab-${key}"${key==='buy'?'':' hidden inert'}>${body}</div>`;

// Called only for a current, purchasable realm, before the tab handlers bind.
export function addInviteTab(modal,t,sku) {
  const offer=modal.querySelector('.box-offer');
  if (!offer) return;
  offer.querySelector('.bo-tabs').insertAdjacentHTML('beforeend',offerTab('invite',t('邀请奖励','Invite')));
  const preview=`<div class="bo-shared">
    <span class="m-chest-art"${realmAttr(sku.skuId)} aria-hidden="true"></span>
    <span>${t('好友直达同款秘境','Link to this realm')}</span>
    <b>${raw(sku.priceNano)} GRAM${t(' / 个',' each')}</b>
  </div>`;
  offer.querySelector('.bo-back').insertAdjacentHTML('beforebegin',panel('invite',preview));
  return offer.querySelector('#bo-invite');
}

export function boxOffer(sku,t,tiers,{demo=false,notice='',action='',billing='',recipient='',alert='',legacySkus}={}) {
  const tabs=[['buy',t('概览','Overview')],['odds',t('概率','Odds')],['rules',t('规则','Rules')]];
  if (billing) tabs.push(['bill',t('付款','Payment')]);
  const p=sku.pool;
  const stock=p?(p.active?p.available&&p.maxQuantity===0?t('本轮稀有卡名额已用完','Rare card limit reached this round'):p.available?t('可订 '+p.available+' / '+p.total+(p.maxQuantity<p.available&&p.maxQuantity<10?' · 本单最多 '+p.maxQuantity:''),'Available '+p.available+' / '+p.total+(p.maxQuantity<p.available&&p.maxQuantity<10?' · Up to '+p.maxQuantity:'')):p.remaining?t('待付款占满','Fully reserved'):t('已售罄','Sold out'):t('暂停销售','Paused')):t('暂未开放','Unavailable');
  const main=`${alert}<div class="bo-hero buy-total" data-metal="${sku.tier}">
      <div class="bo-range">
        <span>${t('单个奖励范围','Rewards per realm')}</span>
        <b>${raw(liveRange(sku)[0])} – ${raw(liveRange(sku)[1])} <small>A9</small></b>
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
      ${sku.pool!==undefined?`<div class="bo-note"><span>${stock} · ${t('首期含 A9 和冲关卡，第二期起仅含冲关卡。下单锁定概率，同批付款核清后抽取，可能需等候。','First edition includes A9 and cards. Later editions contain cards only. Odds lock at checkout. Draws may wait for group payments to clear.')}</span></div>`:''}
      ${notice}
      ${action}
    </div>`;
  return `<div class="box-offer${demo?' bo-demo':' m-live-detail'}${billing?' direct-detail':''}">
    <div class="bo-tabs" role="tablist" aria-label="${t('秘境详情','Realm details')}">${tabs.map(([key,label])=>offerTab(key,label)).join('')}</div>
    ${panel('buy',main)}
    ${panel('odds',outcomes(sku,t,legacySkus))}
    ${panel('rules',rules(sku,t,tiers))}
    ${billing?panel('bill','<div class="bo-due"><span></span><b></b></div>'+billing):''}
    <button type="button" class="btn bo-back" hidden inert>${icon('arrowLeft',16)}${t('返回概览','Back to overview')}</button>
  </div>`;
}

export function bindBoxTabs(modal) {
  const offer=modal.querySelector('.box-offer');
  if (!offer) return;
  const tabs=[...offer.querySelectorAll('[role=tab]')];
  const panels=tabs.map(tab=>offer.querySelector('#'+tab.getAttribute('aria-controls')));
  const back=offer.querySelector('.bo-back');
  let active=0;
  function select(next) {
    if (active===next) return;
    if (panels[active].id==='bo-rules')
      panels[active].querySelectorAll('details[open]').forEach(item=>{item.open=false;});
    for (const i of [active,next]) {
      tabs[i].setAttribute('aria-selected',String(i===next));
      tabs[i].tabIndex=i===next ? 0 : -1;
      panels[i].hidden=i!==next;
      panels[i].inert=i!==next;
    }
    if (!active || !next) back.inert=back.hidden=next===0;
    active=next;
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
  const unit=raw(pricing.priceNano);
  const due=modal.querySelector('.bo-due');
  const max=Math.min(pricing.available??10,10);
  initial=Math.min(initial,max);
  let quantity=initial;
  function update(value) {
    quantity=value;
    const quote=boxQuote(pricing,quantity);
    line.textContent=t('小计','Subtotal')+' · '+unit+' × '+value;
    const subtotal=raw(quote.priceNano);
    line.nextElementSibling.textContent=subtotal.replace(/\.\d$/,'$&0')+' GRAM';
    if (due) {
      due.firstElementChild.textContent=t(value+' 个 · 含发货费','× '+value+' incl. delivery');
      due.lastElementChild.textContent=raw(quote.totalPayNano)+' GRAM';
    }
    onChange(quote,value);
  }
  const picker=pickQuantity(t,initial,update,max);
  cost.prepend(picker);
  update(initial);
  return {get quantity(){return quantity;},lock(value){picker.disabled=value;}};
}
