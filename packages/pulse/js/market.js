import {realmAttr} from './realm-art.js';
import {flowPanel,pace} from './activity.js';
import {joint,preOpen,clean} from './joint.js';
import {illuminate} from './primitives.js';
import {boxOffer,ruleItem,bindBoxQuote,bindBoxTabs} from './box-offer.js';
export {paintBoxes} from './demo-boxes.js';
import {demoStored} from './demo-boxes.js';
import {boxTotals} from './box-shelf.js';
import {realmCards,realmReward} from './realm-rewards.js';
import { blindCard,blindLabel,blindDescription,blindFee } from './blind-box.js';
import { overview, quote } from './money.js';
import { chestPlan, netChange, principalGap } from './entry-cost.js';
import * as d from './demo-market.js';
import { state, t, num, raw, icon, card, openModal, closeModal, render, toast, row, sheetSignal,
  available as wallet, balance as gram, owned as held, now, entry, total, fixture, stakeReserve, phoneLayout, infoButton } from './ui.js';

const tradeRoute = '#/market?tab=trade&view=';
const listings = () => d.demoQuestCardMarket().items.filter(c => c.sellerUserId !== 'demo_user_01');
const name = c => t(c.zh, c.en);
const cardLabel = c => t(c.labelZh, c.labelEn);
const newbie=c=>c?.sourceKind==='NEWBIE_FREE';
const group=c=>newbie(c)?'starter':c.tier;
const cardName = c => (newbie(c)?t('新人 T1','Starter T1'):cardLabel(c)) + (c.serialNo ? ' #' + c.serialNo : '');
const packById = id => d.DEMO_CHEST_SKUS.find(sku => sku.skuId === id);
const token = value => raw(value) + ' A9';
// Preserve the exact copyable text. Allow a line break at the decimal point
// on narrow tiles and keep the unit with the last part of the amount.
function money(value, unit='A9', summary=false) {
  const formatted = summary ? overview(value).text : raw(value);
  const [whole, fraction] = formatted.split('.');
  const integer = whole.length > 17 ? whole.replaceAll(',', ',<wbr>') : whole;
  const tail = fraction ? `<em>.${fraction.match(/.{1,3}/g).map(part=>`<i>${part}</i>`).join('')}</em>` : '';
  const size = formatted.length > 14 ? ' m-precise' : formatted.length > 9 ? ' m-wide' : '';
  return `<span class="m-money${size}">${integer}${tail ? '<wbr>' : ''}<span class="m-tail">${tail} <small>${unit}</small></span></span>`;
}
const privateValue = value => state.masked ? '••••••' : value;
const chestQuotes=new WeakMap();
let compact = false;
function layoutIcon() {
  return `<svg class="a9-icon" width="19" height="19" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" fill="none" aria-hidden="true">${compact
    ? '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>'
    : '<path d="M3 5h2M3 12h2M3 19h2M10 5h11M10 12h11M10 19h11"/>'}</svg>`;
}
const layoutLabel = () => compact ? t('切换到画廊','Show gallery') : t('切换到列表','Show list');
const networkFee = () => t('网络费另计，模拟免收。', 'Network fees excluded. Free in demo.');
const ownedLabel = n => t(`持有 ${n} 张`, `${n} owned`);
const errorAmount = () => t('最低 1 A9，最多 9 位小数。', 'Enter at least 1 A9, with up to 9 decimal places.');
// Reject an overlong paste in full. maxlength would silently submit a different number.
const salePrice = text => text.trim().length > 24 ? null : d.demoParseA9ToRaw(text);
const miniCard = tier => `<span class="m-card" aria-hidden="true">${card(tier)}</span>`;
const notice = message => `<p class="m-note">${message}</p>`;
const limitNotice = message => `<p class="m-limit-note">${icon('shieldAlert',16)}${message}</p>`;
const finalNotice = message => `<p class="m-final">${icon('shieldAlert',17)}${message}</p>`;
const button = (action, id, label, cls = '', disabled = false, description = '') =>
  `<button type="button" class="btn ${cls}" data-action="m-${action}" data-id="${id}" ${disabled ? 'disabled' : ''} ${description ? `aria-label="${description}"` : ''}>${label}</button>`;
const confirmButton = (action, id, label, disabled = false) =>
  button(action, id, disabled ? t('余额不足', 'Insufficient balance') : label, 'primary wide', disabled);

function payment(label, amount, isGram = false) {
  const remaining = netChange(isGram ? gram() : wallet(), amount);
  const unit = isGram ? 'GRAM' : 'A9';
  const caption = remaining < 0n ? t('还差', 'Short by') : t('付款后余额', 'Balance after payment');
  return `<div class="m-payment">
    <div class="price-total">${label}<strong>${money(amount,unit)}</strong></div>
    ${state.masked ? '' : remaining === null ? notice(t('余额待确认','Balance unverified')) :
      `<div class="m-remainder"><span>${caption}</span><b>${money(remaining < 0n ? -remaining : remaining,unit)}</b></div>`}
    <p class="m-network">${networkFee()}</p>
  </div>`;
}

function marketPhase() {
  if (entry()) return 'entered';
  const at=now();
  if (at >= state.round.stakeCloseAt) return 'closed';
  if (at < state.round.stakeOpenAt) return 'waiting';
  return at < state.round.earlyCloseAt ? 'early' : 'late';
}
function roundUnavailable(phase=marketPhase()) {
  if (phase==='entered') return t('本轮已参加，不能再用卡。', 'Already entered this round. No re-entry.');
  if (phase==='closed') return t('本轮锁仓已结束。', 'Staking has closed for this round.');
  if (phase==='waiting') return t('本轮锁仓尚未开始。', 'Staking has not started yet.');
  return '';
}
function reviewNotice(changed){
  return changed ? `<p role="alert" class="m-final">${t('锁仓阶段已变化，请重新核对后再购买。','Staking phase changed. Check the updated terms before buying.')}</p>` : '';
}

function stakeAllowance(gramSpend = 0n) {
  const gap = principalGap(gram(), gramSpend, stakeReserve);
  if (!state.masked && gap > 0n)
    return t(`锁仓网络费还差 ${raw(gap)} GRAM。`, `Short by ${raw(gap)} GRAM for staking fees.`);
  return t(`锁仓另预留 ${raw(stakeReserve)} GRAM。`, `Reserve ${raw(stakeReserve)} GRAM for staking.`);
}

// Show a separate, bounded example without counting existing assets as chest rewards.
function chestEntry(sku,due) {
  const reward=sku.blindRewards[0],phase=marketPhase();
  const plan = chestPlan(reward.a9Raw,reward.cards,d.DEMO_QC_TIERS);
  const combination = [...new Set(plan.cards)].map(tier => ({
    tier,count:plan.cards.filter(card => card === tier).length,
  }));
  const unavailable = roundUnavailable(phase);
  return `<section class="m-entry" data-phase="${phase}">
    ${row(t('单轮最多可锁','Max stake per round'),money(plan.stakeRaw))}
    ${row(t('使用冲关卡','Use cards'),realmCards(combination))}
    ${row(t('剩余 A9','A9 left'),money(plan.leftRaw))}
    ${row(t('剩余冲关卡','Cards left'),plan.cardsLeft+t(' 张卡',''))}
    <p class="${unavailable ? 'm-risk' : ''}">${unavailable || stakeAllowance(due)}</p>
  </section>`;
}

function choices(items, selected, route, label, cls) {
  return `<nav class="${cls}" aria-label="${label}">${items.map(([key, text]) =>
    `<a href="${route}${key}" ${key === selected ? 'aria-current="page"' : ''}>${text}</a>`).join('')}</nav>`;
}

const marketRows='.m-trade,.m-order,.m-fusion';
const pageSize=2;
const shortScreen=matchMedia('(max-height:565px)');
shortScreen.addEventListener('change',()=>{
  const page=document.querySelector('.m-phone');
  if(page)pageMarket(0,marketView(page));
});

// Only translation and responsive reflow reuse the same ordered snapshot.
// Navigation, filtering and mutations must never inherit another receipt.
export function marketView(page) {
  const rows=[...page.querySelectorAll(marketRows)];
  const focused=rows.findIndex(row=>row.contains(document.activeElement));
  const expanded=[...page.querySelectorAll('.m-order details')].map(item=>item.open);
  const anchor=focused>=0 ? focused : rows.findIndex(row=>!row.hidden && row.querySelector('details[open]'));
  return {
    index:anchor>=0 ? Math.floor(anchor/pageSize) : Number(page.dataset.index || 0),
    expanded,focused,summary:document.activeElement?.tagName==='SUMMARY'
  };
}

export function pageMarket(delta=0,view) {
  const page=document.querySelector('.m-page');
  if(!page)return;
  const rows=[...page.querySelectorAll(marketRows)];
  const orders=page.querySelector('.m-order-group');
  const count=Math.ceil(rows.length/pageSize);
  const requested=delta ? Number(page.dataset.index)+delta : view?.index ?? 0;
  const index=Math.max(0,Math.min(count-1,requested));
  page.dataset.index=index;
  if(page.classList.contains('m-phone') && rows.length>(orders||shortScreen.matches?pageSize:4)){
    paginate(page,rows,index,count);
  } else if(page.querySelector('.m-pager')){
    page.querySelector('.m-pager').remove();
    rows.forEach(row=>row.hidden=false);
  }
  if(view){
    page.querySelectorAll('.m-order details').forEach((item,i)=>{item.open=!!view.expanded[i]});
    const row=rows[view.focused];
    if(row) (row.querySelector(view.summary?'summary':'button:enabled,a') || row.querySelector('summary'))?.focus({preventScroll:true});
  }
}

function paginate(page,rows,index,count) {
  let pager=page.querySelector('.m-pager');
  if(!pager){
    pager=document.createElement('div');
    pager.className='m-pager';
    pager.innerHTML=`<button data-action="m-prev" aria-label="${t('上一页','Previous page')}">${icon('arrowLeft',17)}</button>
      <span aria-live="polite"></span>
      <button data-action="m-next" aria-label="${t('下一页','Next page')}">${icon('arrowRight',17)}</button>`;
    page.append(pager);
  }
  rows.forEach((row,i)=>row.hidden=Math.floor(i/pageSize)!==index);
  for(const group of page.querySelectorAll('.m-order-group'))group.hidden=!group.querySelector('.m-order:not([hidden])');
  pager.querySelector('span').textContent=`${index+1} / ${count}`;
  pager.firstElementChild.disabled=index===0;
  pager.lastElementChild.disabled=index===count-1;
}

export function market(query = {}) {
  const q = query instanceof URLSearchParams ? Object.fromEntries(query) : query;
  const history = location.hash.split('?')[0] === '#/market/history';
  const tab = history || q.tab === 'trade' ? 'trade' : ['fuse', 'fusion'].includes(q.tab) ? 'fusion' : 'chests';
  const view = history ? 'orders' : q.view;
  const tabs = [['chests', t('秘境', 'Realms')], ['trade', t('交易', 'Trade')], ['fusion', t('合成', 'Fusion')]];
  const [amount,unit] = tab === 'chests' ? [gram(),'GRAM'] : [wallet(),'A9'];
  return `<section class="m-page${phoneLayout()?' m-phone':''}${compact ? ' m-compact' : ''}">
    <div class="m-top">
      <h1>${t('市场', 'Market')}</h1>
      ${choices(tabs, tab, '#/market?tab=', t('市场分类', 'Market categories'), 'm-tabs')}
      <div class="m-wallet">
        <a class="m-balance" href="#/rewards" aria-label="${t('我的金库','My vault')} · ${privateValue(raw(amount)+' '+unit)}">${icon('wallet', 18)} ${privateValue(money(amount,unit,true))}</a>
        ${tab === 'chests' || (tab === 'trade' && view !== 'orders') ?
          `<button class="m-layout" data-action="m-layout" aria-label="${layoutLabel()}" title="${layoutLabel()}">${layoutIcon()}</button>` : ''}
      </div>
    </div>
    ${tab === 'chests' ? chests() : tab === 'trade' ? trade(view, q.tier) : fusion()}
  </section>`;
}

// Each metal finish occupies a fixed cell in one local 3×2 atlas.
const chestArt = sku => `<span class="m-chest-art"${realmAttr(sku.skuId)} data-metal="${sku.tier}" aria-hidden="true"></span>`;


// A quota belongs to the product, not to its position in the catalogue.
function quotaText(n){
  return n>0?t('限 '+n+' 个','Max '+n):t('暂不可购','Unavailable');
}
function supplyLabel(s){
  return t('第 '+s.round+' 轮','Round '+s.round)+' · '+(s.first?t('首购','First order'):t('复购','Repeat order'));
}
function liveLimits(s){
  if(!s)return '';
  return '<a class="joint-limits" href="/web/economy.html#supply"><strong>'+
    supplyLabel(s)+
    '</strong><b>'+t('供应明细','Supply')+' ↗</b></a>';
}
function quotaBadge(sku){
  const q=state.shared.world?.supply?.quotas.find(v=>v.id===sku.skuId);
  return q?'<span class="m-availability" data-max="'+q.max+'">'+quotaText(q.max)+'</span>':'';
}
window.addEventListener('joint:supply',()=>{
 const panel=document.querySelector('[data-live-limits]');
 if(!panel)return;
 const s=state.shared.world?.supply;
 const label=panel.querySelector('strong');
 if(!s||!label){panel.innerHTML=liveLimits(s);return}
 const text=supplyLabel(s);
 if(label.textContent!==text)label.textContent=text;
 for(const tile of panel.parentElement.querySelectorAll('[data-action=m-chest]')){
   const q=s.quotas.find(v=>v.id===tile.dataset.id),badge=tile.querySelector('.m-availability');
   if(q&&badge&&badge.dataset.max!==String(q.max)){
     badge.dataset.max=String(q.max);badge.textContent=quotaText(q.max);
   }
 }
});
function chests() {
  const phone=phoneLayout();
  return `<div class="m-caption">
    <a href="#/rewards?view=boxes">${icon('vault',16)}${t('我的秘境','My realms')}</a>
    <a href="${tradeRoute}orders">${icon('receipt', 16)}${t('我的订单', 'My orders')}</a>
  </div>
  <div data-live-limits>${liveLimits(state.shared.world?.supply)}</div>
  <div class="m-grid blind-grid">${d.DEMO_CHEST_SKUS.map(sku =>
    `<button type="button" class="m-sku" aria-haspopup="dialog" data-action="m-chest" data-metal="${sku.tier}" data-id="${sku.skuId}"
      aria-label="${blindDescription(sku,t)}" aria-describedby="availability-${sku.skuId}">${blindCard(sku,t)}<span class="m-limit" id="availability-${sku.skuId}">${quotaBadge(sku)}</span></button>`).join('')}</div>
  ${blindFee(d.DEMO_CHEST_SKUS,t)}
  ${phone?infoButton('m-chest-info','bag',t('秘境详情','Details')):
    notice(t('每单同档最多 10 个 · 存入金库，逐个开启','Up to 10 of one tier per order. Open individually in your Vault.'))}`;
}

function chestInfo() {
  openModal(t('秘境详情','Realm details'),`<div class="chest-info">
    <div class="catalog-terms"><b>${t('每单 1–10 个','1–10 per order')}</b><span>${t('发货费每单一次','One delivery fee')}</span></div>
    ${notice(t('收款后入库，开启免费。付款无法撤销。','Stored on confirmation. Free to open. Sales are final.'))}
    ${d.DEMO_CHEST_SKUS.map(sku=>`<button data-action="m-chest" data-id="${sku.skuId}" aria-haspopup="dialog">
      ${chestArt(sku)}
      <span><strong>${name(sku)}</strong><small>${blindLabel(sku,t)}</small><small>${t('单个应付 ','One incl. fee ')}${sku.totalPayGram} GRAM</small></span>
      <span><strong>${t('保底 ','Min ')}${num(sku.baseA9)} A9</strong><small>${t('最高 ','Max ')}${num(sku.maxA9)} A9</small></span>
      ${icon('chevronRight',15)}</button>`).join('')}
    ${notice(t('本机模拟，不扣网络费。','Local demo. No network fees.'))}
  </div>`);
}

function showChest(sku,changed=false,back='',initial=1) {
  const priceNano=d.demoParseA9ToRaw(sku.priceGram);
  const deliveryFeeNano=d.demoParseA9ToRaw(sku.deliveryFeeGram);
  const pricing={priceNano,deliveryFeeNano};
  openModal(name(sku),boxOffer({...sku,...pricing},t,d.DEMO_QC_TIERS,{
    demo:true,alert:reviewNotice(changed),
    notice:'<div class="bo-balance"></div><div class="joint-quote" role="status"></div>',
    action:confirmButton('open',sku.skuId,t('模拟购买','Simulate purchase')),
  }),back);
  const modal=document.querySelector('#modal');
  const button=modal.querySelector('[data-action=m-open]');
  modal.querySelector('#bo-rules .reading-list').insertAdjacentHTML('beforeend',
    ruleItem(t('冲关示例','Stake example'),t('按概率表首行举例','First outcome only'),'<div class="bo-example"></div>'));
  const example=modal.querySelector('.bo-example'),balance=modal.querySelector('.bo-balance');
  bindBoxTabs(modal);
  bindBoxQuote(modal,t,pricing,initial,({totalPayNano:due},quantity)=>{
    chestQuotes.set(button,{sku,quantity});
    const rule=state.shared.world?.supply?.quotas.find(q=>q.id===sku.skuId);
    const blocked=rule&&quantity>rule.max;
    const quote=modal.querySelector('.joint-quote');
    quote.classList.toggle('m-risk',!!blocked);
    quote.id='bo-availability';
    button.setAttribute('aria-describedby',quote.id);
    if(rule){
      const picker=modal.querySelector('.box-pick');
      picker.querySelector('legend').textContent=rule.max?t('购买数量 · 本次最多 '+rule.max+' 个','Quantity · Up to '+rule.max+' now'):t('本档暂不可购','Currently unavailable');
      for(const preset of picker.querySelectorAll('button[aria-pressed]'))preset.classList.toggle('over-limit',Number(preset.textContent)>rule.max);
    }
    quote.textContent=rule?(blocked?(rule.max?t('本次最多可买 '+rule.max+' 个，点减号调整数量。','Select up to '+rule.max+' for this order.'):t(rule.why,'No stock available for this order. Check supply later.')):
      t('提交时核对库存，缺货不扣款。','Stock checked at checkout. No charge if unavailable.')):'';
    button.disabled=gram()<due||!!blocked;
    button.textContent=(blocked?(rule.max?t(rule.max===1?'请改为 1 个':'请改为 1–'+rule.max+' 个','Reduce to '+rule.max+' or fewer'):t('暂不可购','Unavailable')):button.disabled?t('余额不足','Insufficient balance'):t('模拟购买','Buy in demo'))+(blocked?'':' · '+raw(due)+' GRAM');
    example.innerHTML=chestEntry(sku,due);
    if (!state.masked) {
      const left=gram()-due;
      balance.innerHTML=row(left<0n?t('还差','Short by'):t('付款后余额','Balance after payment'),money(left<0n?-left:left,'GRAM'));
    }
  });
}

// Render each delivered tier once, with its real quantity. No animated counters for money.
function showResult(title, body, counts, { sku, source } = {}) {
  const spread = Array.from(counts, ([tier, amount], i) =>
    `<span class="m-award" style="--index:${i};--offset:${i - (counts.size-1)/2}">
      ${miniCard(tier)}${sku ? `<span class="m-qty">× ${amount}</span>` : ''}
    </span>`).join('');
  const merging = source && !matchMedia('(prefers-reduced-motion:reduce)').matches
    ? [-1,1].map(side=>`<span class="m-merge" style="--side:${side}">${miniCard(source)}</span>`).join('') : '';
  render();
  openModal(title, `<div class="m-reveal ${sku ? 'm-opened' : source ? 'm-upgrade' : ''}" data-level="${[...counts.keys()].sort().at(-1)}" data-count="${counts.size}" aria-hidden="true">
    ${sku ? chestArt(sku) : merging}${spread}
    <div class="m-result">${icon('check', 18)}</div></div>${body}
    <div class="pair m-finish">
      <a class="btn" href="#/rewards">${icon('vault',17)} ${sku?t('查看金库','View vault'):t('去金库查卡','Check cards')}</a>
      ${button('done', '', t('完成', 'Done'), 'primary')}
    </div>`);
  if(counts.size===1) illuminate(document.querySelector('#modal .m-award'),counts.keys().next().value,{swipe:true});
}

async function buyChest(target) {
  const quote=chestQuotes.get(target);
  if (!quote || !target.isConnected || target.disabled) return;
  const {sku,quantity}=quote;
  if (target.closest('.sheet')?.querySelector('[data-phase]')?.dataset.phase!==marketPhase())
    return showChest(sku,true,target.closest('.sheet')?.querySelector('.return[data-action=m-chest-info]')?'m-chest-info':'',quantity);
  const order=await joint('buy',{sku:sku.skuId,qty:quantity});
  if (order.error) throw new Error(order.error);
  chestQuotes.delete(target);
  render();
  openModal(t(quantity+' 个秘境已入库','In Vault × '+quantity),`<div class="box-winnings">
    <strong class="box-stored">${chestArt(sku)}${name(sku)}${t(' · '+quantity+' 个',' × '+quantity)}</strong>
    <b>${t('模拟扣款','Demo payment')} · ${raw(order.priceRaw)} GRAM</b>
    <small>${t('发货费已含，开启不再收费。','Delivery included. No opening fee.')}</small>
    <small>${state.shared.standalone?t('仅本次演示有效，刷新后重置。','Stored for this demo session only.'):t('已同步至金库和 Mini，稍后可继续。','Stored for this demo session only.')}</small>
  </div><div class="box-choice"></div>`);
  demoStored(document.querySelector('#modal .box-choice'),order,closeModal);
}

let highFirst = false;
const sortLabel = () => ((extraPage||state.shared.after)?t('本批 · ','Page · '):'')+(highFirst ? t('价格从高到低','High to low') : t('价格从低到高','Low to high'));

function infoLine(){
 if(state.shared.standalone)return '';
 const g=state.shared.starter;
 const status=g.eligible?t('可交易','Eligible'):t('未达门槛','Below minimum');
 const link=!state.shared.newbie||g.canClaim?'<a href="/#me">'+t('去 T9 领取','Claim in T9')+' ↗</a>':'<a href="#/rewards">'+t('去金库','Vault')+' ↗</a>';
 return `<div class="starter-info"><div><b>${t('新人 T1','Starter T1')} · ${status}</b>
 <span>${t('可用 '+g.owned+' 张 · 寄售 '+g.listed+' 张','Owned '+g.owned+' · Listed '+g.listed)}</span></div>
 ${link}${g.coupon?'<p>'+t('本轮下一笔购卡自动用券，手续费 2%。','Next purchase this round · 2% fee with voucher.')+'</p>':''}<p>${t('买卖双方需各有 100 A9 可用余额，不冻结。冲关每轮限用 1 张新人卡。','Both sides need 100 available A9. No hold. Stake one starter card per round.')}${g.listed&&!g.eligible?t(' 挂单暂停，可随时撤单。',' Listing paused. You can still cancel.'):''}</p></div>`;
}
function deny(item){
 if(!newbie(item)||state.shared.starter.eligible)return false;
 openModal(t('新人卡交易需 100 A9 可用','Trading starter cards'),offer(item)+
 row(t('当前可用','Available'),privateValue(money(wallet())))+
 row(t('还差','Shortfall'),privateValue(money(100000000000n-wallet())))+
 notice(t('买卖前要有 100 A9 可用余额。仍可领取、查看和撤单。','Trading requires 100 available A9. You can still claim, view and cancel.'))+
 (state.shared.starter.canClaim?'<a class="btn primary wide" href="/#me">'+t('去 T9 领起步奖励','Get starter reward')+' ↗</a>':'<a class="btn primary wide" href="#/rewards">'+t('查看可用余额','Available balance')+'</a>'));
 return true;
}
const worldRoute=tradeRoute+'buy&tier=starter';
const comma=n=>Number(n).toLocaleString('en-US');
const sellPerson=c=>'SIM·'+String(c.sellerUserId).slice(4).padStart(4,'0');
let crowdPage=null,bookSeq=0;
function worldNav(w,p){
 const last=Math.max(1,Math.ceil(w.canBuy/24));
 const step=(n,label,off=false)=>button('index',n,label,'',off,label==='‹'?t('上一页','Previous page'):label==='›'?t('下一页','Next page'):'');
 return `<div class="world-nav">
 ${step(1,t('首页','First'),p===1)}${step(p-1,'‹',p===1)}
 <label><input aria-label="${t('跳到第几页','Page number')}" inputmode="numeric" enterkeyhint="go" type="text" maxlength="5" value="${p}" id="world-page"> / <span data-flow="last">${comma(last)}</span></label>
 ${step('go',t('跳转','Go'))}${step(p+1,'›',p>=last)}${step(last,t('末页','Last'),p===last)}</div>`;
}
document.addEventListener('keydown',e=>{
 if(e.key==='Enter'&&!e.isComposing&&e.target.id==='world-page'){
   e.preventDefault();
   e.target.closest('.world-nav')?.querySelector('[data-id=go]')?.click();
 }
});
function worldMarket(links,w){
 const g=state.shared.starter;
 if(crowdPage?.version!==state.shared.version||(!w.sim&&crowdPage?.tick!==g.tick))crowdPage=null;
 const page=crowdPage?.page||1,desc=!!crowdPage?.desc;
 const cards=crowdPage?.items||listings().filter(newbie);
 const percent=w.total?(w.atFloor/w.total*100):0;
 const mode=t('模拟市场','Local market');
 const header=`<div class="world-panel">
 <div class="world-meta"><b>${t('新人 T1','Starter T1')} · ${mode}</b><a href="${tradeRoute}buy">${t('全部卡种','All cards')} ↗</a></div>
 <div class="world-metrics">
 <div><small>${t('在售','Listed')}</small><strong data-market="total">${comma(w.total)}</strong></div>
 <div><small>${t('卖家','Sellers')}</small><strong data-market="sellers">${comma(w.sellers)}</strong></div>
 <div><small>${t('每张最低','Floor')} · A9</small><strong data-market="floor">${w.floor||'—'}</strong></div></div>
 <div class="world-meter"><meter aria-label="${t('最低价占比','Share at floor')}" value="${percent}" min="0" max="100"></meter></div>
 <div class="world-meta"><span data-flow="low">${t('最低价','At low')} ${comma(w.atFloor)} ${t('张','')}</span><span data-flow="above">${t('更高价','Above low')} ${comma(w.total-w.atFloor)} ${t('张','')}</span><span data-flow="filled">${t('成交','Sold')} ${comma(w.filled)} ${t('张','')}</span></div>
 ${flowPanel(w)}<div class="world-owner">${clean(state.shared.account)} · ${g.eligible?t('可交易','Eligible'):t('未达 100 A9','Below 100 A9')} · ${t('可用','Owned')} ${g.owned} · ${t('寄售','Listed')} ${g.listed}</div>
 <div class="world-links">
 ${!state.shared.newbie||g.canClaim?'<a href="/#me">'+t('T9 领取','Claim')+' ↗</a>':'<a href="#/rewards">'+t('金库','Vault')+' ↗</a>'}
 <a href="/#team">${state.shared.team?t('我的战队','Squad'):t('万人战队','10k team')} ↗</a>
 <a href="#/round">${t('选卡冲关','Quest')} ↗</a>
 ${(!w.pocket&&!g.canClaim&&(g.claimed||g.eligible))?button('practice','',t('模拟补充','Practice')):''}</div>
 </div>`;
 const html=cards.map(c=>`<article class="world-offer" data-level="T1" data-origin="starter">
 ${miniCard(c.tier)}<div><b>${t('新人 T1','Starter T1')}</b><small>${clean(sellPerson(c))} · #${clean(c.cardId.split('_').at(-1))}</small></div>
 <strong>${money(c.askA9Raw)}</strong>${button('buy',c.listingId,t('买卡','Buy'),'primary',false,t('买卡 ','Buy ')+sellPerson(c)+' · '+token(c.askA9Raw))}</article>`).join('');
 return links+'<div class="world-desk">'+header+`<section class="world-list"><div class="world-meta world-line"><span data-flow="available">${t('可买','Available')} ${comma(w.canBuy)} ${t('张','')}</span>${w.sim?button('index',page,t('刷新本页','Refresh')):''}${button('direction','',desc?t('高价优先 ↓','High first ↓'):t('价格升序 ↑','Low first ↑'))}</div>`+
 worldNav(w,page)+`<div class="world-book" aria-live="polite" aria-label="${t('新人卡挂单','Starter listings')}">${html||notice(t('暂无挂单，稍后可刷新本页。','No cards for sale. Try refreshing this page later.'))}</div>`+
 `<p class="m-note">${t('每页最多 24 张。买卖前双方各需 100 A9 可用余额，卖出后按实际成交入账。','24 per page. Both participants need 100 available A9 before the trade.')}</p></section></div>`;
}
async function getWorldPage(n,desc){
 const {version,starter:{tick},world}=state.shared;
 const last=Math.max(1,Math.ceil(world.canBuy/24));
 if(!Number.isSafeInteger(n)||n<1||n>last)return toast(t('请输入 1 至 '+last+' 的页码','Enter a page from 1 to '+last));
 const seq=++bookSeq,route=location.hash;
 const res=await fetch('/api/demo/book?page='+n+'&dir='+(desc?'desc':'asc'));
 if(!res.ok)throw Error(t('请刷新市场','Refresh the market'));
 const data=await res.json();
 if(seq!==bookSeq||route!==location.hash||state.shared.version!==version||(!world.sim&&data.tick!==tick))return toast(t('挂单已变动，请刷新本页。','Listings changed. Refresh this page.'));
 if(data.world)Object.assign(world,{...data.world,group:world.group});
 crowdPage={...data,version,tick};render();
}

let extraPage=null;
function trade(view, tier) {
  const tabs = [['buy', t('买卡', 'Buy')], ['sell', t('卖卡', 'Sell')], ['orders', t('订单', 'Orders')]];
  const selected = ['sell', 'orders'].includes(view) ? view : 'buy';
  const links = choices(tabs, selected, tradeRoute, t('交易选项', 'Trading options'), 'm-subtabs');
  const w=state.shared.world;
  if(w&&selected==='buy'&&tier==='starter')return worldMarket(links,w);
  const hintBar=(w?'<a class="world-back" href="'+worldRoute+'">'+t('新人 T1 市场','Starter market')+' · '+comma(w.total)+' '+t('张在售','active')+' ↗</a>':'')+infoLine();
  if (selected === 'orders') return links + hintBar + orders();
  const isSale = selected === 'sell';
  const levels = Object.keys(d.DEMO_QC_TIERS);
  const filter = levels.includes(tier) ? tier : '';
  const path = tradeRoute + selected;
  const filters = choices([['', t('全部','All')], ...levels.map(key=>['&tier='+key,key])],
    filter ? '&tier='+filter : '', path, t('筛选卡片等级','Filter by tier'), 'm-filters');
  const source = isSale ? held().filter(c => c.tradable) : listings();
  if(extraPage?.version!==state.shared.version||(!w?.sim&&extraPage?.tick!==state.shared.starter.tick))extraPage=null;
  const shown=(!isSale&&extraPage)?[...extraPage.items,...source.filter(c=>!newbie(c))].sort((a,b)=>BigInt(a.askA9Raw)<BigInt(b.askA9Raw)?-1:BigInt(a.askA9Raw)>BigInt(b.askA9Raw)?1:0):source;
  const items = filter ? shown.filter(c => c.tier === filter) : shown;
  const stock = new Map();
  const unique = new Map();
  if (isSale) for (const c of items) {
    stock.set(group(c), (stock.get(group(c)) || 0) + 1);
    unique.set(c.serialNo ? c.cardId : group(c), c);
  }
  const cards = isSale ? [...unique.values()] : items;
  // demoQuestCardMarket provides ascending order in integer units.
  if (!isSale && highFirst) cards.reverse();
  const sort = isSale || cards.length < 2 ? '' :
    `<button class="m-sort" data-action="m-sort" data-desc="${highFirst}" aria-controls="m-shelf">${icon('arrowRight',16)}<span>${sortLabel()}</span></button>`;
  const html = cards.map(c => {
    const price = isSale ? ownedLabel(c.serialNo ? 1 : stock.get(group(c)))
      : money(c.askA9Raw);
    return `<article class="m-trade" data-level="${c.tier}" data-origin="${group(c)}">
      <div class="m-stage" aria-hidden="true">${miniCard(c.tier)}</div>
      <div class="m-info">
        <h3>${newbie(c)?t('新人 T1','Starter T1'):phoneLayout()?c.tier:cardLabel(c)}${c.serialNo ? ` <span class="m-serial">#${c.serialNo}</span>` : ''}</h3>
        <span>${phoneLayout()?t('额度','Limit'):t('锁仓额度', 'Entry limit')} <span>${token(c.faceValueRaw)}</span></span>
      </div>
      <div class="m-price"><strong>${price}</strong>
        ${isSale ? button('sell', c.cardId, t('寄售', 'List'), '',false,t('寄售 ', 'List ') + cardName(c))
          : button('buy', c.listingId, t('买卡', 'Buy'), 'primary',false,t('买卡 ', 'Buy ') + cardName(c) + ' · ' + token(c.askA9Raw))}
      </div>
    </article>`;
  }).join('');
  const after=extraPage?extraPage.after:state.shared.after;
  const more=!isSale&&(!filter||filter==='T1')&&(after||extraPage)?'<div class="starter-turn">'+
   (extraPage?button('book-first','',t('回到首批','First offers')):'')+
   (after?button('book-next',after,t('下一批新人卡','Next starter offers')):'')+'</div>':'';
  const toolbar = `<div class="m-toolbar">${links}${sort}${filters}</div>`+hintBar+more;
  if (html) {
    const hint = isSale
      ? t('寄售中的卡暂时不能冲关或合成。', 'Listed cards cannot enter quests or be fused.')
      : t('卡价不含本金。另备等额 A9 和 GRAM 网络费。', 'Cards set your limit. Bring matching A9 and GRAM for network fees.');
    return toolbar + notice(hint) + `<div class="m-shelf" id="m-shelf">${html}</div>`;
  }
  const message = !filter ? t('暂无可交易的卡', 'No cards available to trade')
    : isSale ? t(`没有可寄售的 ${filter} 卡`, `No ${filter} cards to list`) : t(`暂无在售 ${filter} 卡`, `No ${filter} cards for sale`);
  const hint = isSale
    ? t('只有金库中可交易的闲置卡能寄售。','You can only list unused, tradable cards from your Vault.')
    : t('有人寄售时，这里会显示卡片和价格。','Cards and prices appear here when sellers list them.');
  return toolbar + empty(message,hint,{reset:filter && path});
}

const empty = (text,description,{reset,symbol='cards'}) => `<div class="m-empty">
    ${icon(symbol, 28)}
    <h2>${text}</h2>
    <p>${description}</p>
    <a class="btn" href="${reset || '#/market?tab=chests'}">${reset ? t('查看全部等级','Show all tiers') : t('浏览秘境','Explore realms')} ${icon('arrowRight',16)}</a>
  </div>`;

// Keep receipts in memory. Historical delivery details must not depend on today's inventory.
function orderSummary(art, title, status, value, detail, action = '') {
  return `<div class="m-order">
    <details>
      <summary>
        ${art}
        <span class="m-order-title"><b>${title}</b><span>${status}</span></span>
        <strong>${value}</strong>${icon('chevronRight',18)}
      </summary>
      <div class="m-ticket">${detail}</div>
    </details>
    ${action}
  </div>`;
}

function orders() {
  const status = {
    OPEN: t('寄售中 · 未成交', 'Listed · Not sold'), CANCELLED: t('已撤单 · 已退卡', 'Cancelled · Returned'),
    FILLED: t('已成交', 'Filled'), PENDING_PAYMENT: t('待付款', 'Awaiting payment'),
  };
  const snapshot = d.demoMarketUserOrders({limit: 100,includeOpen:true});
  const cardOrders = snapshot.items.map(item => {
    const bought = item.role === 'buy';
    const gross = item.askA9Raw === null ? null : BigInt(item.askA9Raw);
    const amount = gross === null ? t('待确认', 'Unverified') : money(gross);
    const live = item.status === 'OPEN';
    const paused = live && !bought && newbie(item) && !state.shared.starter.eligible;
    return orderSummary(miniCard(item.tier),
      (bought ? t('买入', 'Buy') : t('寄售', 'List')) + ' · ' + cardName(item),
      `<em class="${paused?'m-paused':item.status === 'CANCELLED' ? '' : 'm-green'}">${paused?t('余额不足 · 已暂停','Paused · Low balance'):status[item.status]}</em>`,
      amount,
      row(t('演示订单','Demo order'),item.listingId) +
      (paused ? notice(t('可用余额达到 100 A9 后自动恢复，可随时撤单。','Listing resumes at 100 available A9. Cancel at any time.')) : '') +
      row(bought ? t('含手续费实付','Paid incl. fee') : t('寄售价','List price'), amount) +
      (item.status !== 'CANCELLED' ? split(gross,item.feeBps,item.feeRaw,item.status === 'FILLED') : '') +
      (item.status === 'CANCELLED' ? row(t('卡片去向','Returned to'),t('已退回金库','Vault')) : ''),
      live && !bought ? (newbie(item)&&state.shared.starter.eligible?button('simulate',item.listingId,t('模拟好友买下','Simulate buyer'),'primary'):'')+button('cancel', item.listingId, t('撤单', 'Cancel'), '',false,t('撤单 ', 'Cancel ') + cardName(item) + ' · ' + token(gross)) : ''
    );
  }).join('');
  const chestOrders = state.market.records.map(record => {
    const sku = packById(record.skuId);
    if (!sku) return '';
    const cost = raw(d.demoParseA9ToRaw(record.ton)) + ' GRAM';
    const opened=d.demoBoxes(state).filter(item=>item.orderId===record.id && item.reward);
    const {amount,cards}=boxTotals(opened);
    const remaining=record.quantity-opened.length;
    const credited=t('模拟已入账 · 卡已入库','Demo credited · Cards in Vault');
    return orderSummary(chestArt(sku),name(sku)+t(' · '+record.quantity+' 个',' × '+record.quantity),
      remaining?t('金库还剩 '+remaining+' 个',remaining+' sealed in Vault'):credited,cost,
      row(t('演示订单','Demo order'),record.id)+
      row(t('整单发货费 · 只收一次','Delivery · once per order'),sku.deliveryFeeGram+' GRAM')+
      row(t('应付','Total'),cost)+
      row(t('已开 / 总数','Opened / total'),opened.length+' / '+record.quantity)+
      (opened.length ? realmReward(t,amount,cards)+
        row(t('累计冲关额度','Total entry capacity'),token(record.cardQuotaA9Raw)) : '')+
      `<a class="btn" href="#/rewards?view=boxes">${t('我的秘境','My realms')}</a>`);
  }).join('');
  if (!cardOrders && !chestOrders) return empty(t('还没有购买或寄售记录', 'No orders yet'),
    t('购买秘境、买卡或寄售后，订单都会出现在这里。', 'Track realm purchases, card orders and listings here.'),{symbol:'receipt'});
  const section = (heading, rows) => rows ? `<div class="m-order-group"><h3>${heading}</h3><div class="m-orders">${rows}</div></div>` : '';
  return section(t('我的冲关卡订单', 'Card orders'), cardOrders) +
    (snapshot.total > snapshot.items.length ? notice(t('显示最近 100 条卡片订单及全部未撤挂单。', 'Showing the latest 100 card orders and all open listings.')) : '') +
    section(t('秘境购买记录', 'Realm orders'), chestOrders);
}

function split(ask, feeBps, feeRaw = d.marketFee(ask, feeBps), filled = false) {
  if (ask === null || feeRaw == null || feeBps == null)
    return row(t('手续费', 'Fee'),t('待确认', 'Unverified'));
  const fee = BigInt(feeRaw);
  return row(t(`手续费 ${feeBps / 100}%`, `Fee ${feeBps / 100}%`), money(fee)) +
    row(filled ? t('卖家净收', 'Seller proceeds') : t('扣费后预计净收', 'Est. seller proceeds'), money(ask - fee));
}

function cardEntry(item, gross, bought = false) {
  const phase=marketPhase();
  const unavailable = roundUnavailable(phase);
  if (unavailable) return `<div data-phase="${phase}">${notice(unavailable)}</div>`;
  const stake = BigInt(item.faceValueRaw);
  const gap = principalGap(wallet(), bought ? 0n : gross, stake);
  const early = phase==='early';
  const {prize, failLoss, exitLoss} = quote(stake, total(), BigInt(fixture.detail.rewardBudgetRaw),
    early, BigInt(fixture.config.maxRewardCapMultiplier));
  const period = early ? t('开轮不足 6 小时入账', 'Before hour 6') : t('开轮满 6 小时起入账', 'From hour 6');
  const net = netChange(prize, gross);
  const status = state.masked ? t('余额已隐藏', 'Balance hidden') :
    gap === null ? t('买卡余额不足', 'Insufficient balance to buy') :
    gap > 0n ? t(`本金还差 ${token(gap)}`, `Need ${token(gap)} more to stake`) :
    t('本金充足', 'Enough principal');
  return `<section class="m-entry" data-phase="${phase}">
    <h3>${t('本轮单卡试算', 'One-card estimate')} · <span class="${!state.masked && gap !== 0n ? 'm-risk' : ''}">${status}</span></h3>
    ${row(t('通关奖金试算', 'Estimated reward'), money(prize))}
    ${row(t('扣卡价后净变化', 'Net after card price'),
      `<span class="${net < 0n ? 'm-risk' : ''}">${money(net)}</span>`)}
    <p>${t('按当前份额、通关奖金全部解锁试算，不含 GRAM。', 'Current share after full unlock. Excludes GRAM.')}</p>
    <p class="m-risk">${t(`${period}，未过损失 ${token(failLoss + gross)}，提前解押损失 ${token(exitLoss + gross)}，均含卡价。`,
      `${period} · Loss including card price · Fail ${token(failLoss + gross)} · Early exit ${token(exitLoss + gross)}.`)}</p>
  </section>`;
}

function offer(item) {
  return `<div class="offer" data-level="${item.tier}">${miniCard(item.tier)}
    <div><h3>${cardName(item)}</h3><small>${t('单张参赛额度','Entry per card')}</small><strong>${token(item.faceValueRaw)}</strong></div></div>`;
}
function showBuy(item,changed=false) {
  if(deny(item))return;
  const gross = BigInt(item.askA9Raw);
  openModal(t('确认买卡', 'Review purchase'),
    reviewNotice(changed) + offer(item) +
    (newbie(item)&&state.shared.world?row(t('模拟卖家','Seller'),clean(sellPerson(item)))+row(t('卡号','Card ID'),clean(item.cardId)):'')+
    (newbie(item)&&!state.masked&&wallet()>=gross&&wallet()-gross<100000000000n?limitNotice(t('买后可用余额不足 100 A9，暂停新人卡交易，T1 本金也不足。','Below 100 A9 after purchase. Starter trading and T1 staking pause.')):newbie(item)&&state.masked?limitNotice(t('可用余额低于 100 A9 会暂停新人卡交易。','Starter trading pauses below 100 available A9.')):'')+
    split(gross, item.feeBps) +
    payment(t('应付（已含手续费）', 'Total incl. fee'), gross) +
    cardEntry(item, gross) +
    notice(t('自备等额 A9，锁仓后卡不退。','Match the card value in A9. Staking consumes it.') + ' ' + stakeAllowance()) +
    finalNotice(t('卡片成交后不能撤销。', 'This purchase is final.')) +
    confirmButton('buy-now', item.listingId, t('模拟买入 · 支付 '+token(gross), 'Pay '+token(gross)+' in demo'), wallet() < gross));
}

function showSell(item) {
  if(deny(item))return;
  const floor = listings().find(c=>group(c)===group(item));
  openModal(t('寄售冲关卡', 'List a quest card'),
    offer(item) +
    `<div class="m-pricing"><label class="m-label" for="m-price">${t('寄售价', 'Listing price')}</label>
    ${floor ? `<button type="button" class="m-floor">${t('填入最低价','Use lowest ask')} ${money(floor.askA9Raw)} ${icon('upRight',15)}</button>` : ''}</div>
    <div class="m-input"><input id="m-price" inputmode="decimal" autocomplete="off" placeholder="0" aria-describedby="m-split"><b>A9</b></div>
    <div id="m-split" aria-live="polite"></div>` +
    notice(t('买家用券后手续费 2%。寄售期间不能冲关或合成。', 'Buyer voucher fee · 2%. Listed cards cannot enter quests or be fused.')) +
    finalNotice(t('锁单前可撤单，成交后不可撤销。', 'Cancel before the buyer locks the order. Sales are final.')) +
    button('list', item.cardId, t('模拟挂价', 'Simulate listing'), 'primary wide', true));
  const field = document.querySelector('#m-price');
  const submit = document.querySelector('[data-action="m-list"]');
  const preview = document.querySelector('#m-split');
  function update() {
    const ask = salePrice(field.value);
    submit.disabled = !ask || ask < 1000000000n;
    submit.textContent=t('模拟挂价','List in demo')+(submit.disabled||field.value.length>11?'':' · '+token(ask));
    field.setAttribute('aria-invalid', Boolean(field.value && submit.disabled));
    field.classList.toggle('m-lengthy', field.value.length >= 16);
    const full = field.value.length >= 12 && !submit.disabled ? row(t('完整报价','Full price'), money(ask)) : '';
    const hint = field.value.trim().length > 24 ? t('报价最多 24 个字符，含小数点。','Use up to 24 characters including the decimal point.') : errorAmount();
    preview.innerHTML = submit.disabled ? notice(hint) : full + split(ask, d.LIST_FEE_BPS);
  }
  document.querySelector('.m-floor')?.addEventListener('click',()=>{
    field.value = raw(floor.askA9Raw).replaceAll(',', '');
    update();
    field.focus();
    field.select();
  });
  update();
  field.addEventListener('input', update);
  field.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) submit.click();
  });
  // Some mobile keyboards only resize the visual viewport.
  const viewport=window.visualViewport;
  function keepVisible(){
    if(document.activeElement!==field || !field.isConnected)return;
    const box=field.getBoundingClientRect();
    const bottom=viewport.offsetTop+viewport.height-12;
    const top=Math.max(viewport.offsetTop,field.closest('.sheet').querySelector('.sheet-head').getBoundingClientRect().bottom)+8;
    field.closest('dialog').scrollTop+=box.bottom>bottom ? box.bottom-bottom : Math.min(0,box.top-top);
  }
  viewport?.addEventListener('resize',keepVisible,{signal:sheetSignal()});
  field.focus();
  if(viewport)requestAnimationFrame(keepVisible);
}

function recipe(id, inventory = held()) {
  const [tier, kind] = id.split('-');
  const spec = d.DEMO_QC_TIERS[tier];
  const bound = kind === 'bound';
  const candidates = inventory.filter(c => c.tier === tier && c.fusable &&
    (bound ? newbie(c) : c.tradable&&!newbie(c)));
  return { spec, bound, candidates, count: spec.fusionInputCount, dest: spec.fusableTo, fee: BigInt(spec.fusionFeeA9Raw) };
}

function fusion() {
  const forSale = new Set(listings().filter(c=>!newbie(c)).map(c => c.tier));
  const inventory = held();
  const ids = Object.keys(d.DEMO_QC_TIERS).filter(k => d.DEMO_QC_TIERS[k].fusableTo);
  if (recipe('T1-bound',inventory).candidates.length) ids.push('T1-bound');
  return `<div class="m-caption"><p><strong>${t('同级 10 张 → 高一级 1 张', '10 of one tier → 1 of the next')}</strong>
    <span>${t('新人 T1 需单独合成，获得绑定 T2。', 'Fuse starter T1s separately for a bound T2.')}</span></p></div>
    <div class="m-trades">${ids.map(id => {
      const { spec, bound, candidates, count, dest, fee } = recipe(id, inventory);
      const missing = count - candidates.length;
      const enough = missing <= 0;
      const need = t(`缺 ${missing} 张 ${spec.tier}`, `Need ${missing} more`);
      return `<article class="m-fusion${enough ? ' ready' : ''}" data-level="${dest}">
        <div class="m-recipe">${miniCard(spec.tier)} <b>× ${count}</b> ${icon('arrowRight', 24)} ${miniCard(dest)}</div>
        <div class="m-stock" aria-hidden="true"><i style="--share:${Math.min(100,candidates.length*100/count)}%"></i></div>
        <div class="m-info">
          <h3>${bound ? t('新人 T1 → 绑定 T2', 'Starter → bound T2') : spec.tier + ' → ' + dest} · ${ownedLabel(candidates.length)}</h3>
          <span>${t('合成费', 'Fusion fee')} ${token(fee)}</span>
        </div>
        ${enough ? button('fuse', id, icon('layers',17)+t('合成', 'Fuse'), 'primary',false,(bound?t('合成新人 T1 → 绑定 T2','Fuse starter T1 → bound T2'):t('合成 ', 'Fuse ')+spec.tier+' → '+dest)) :
          !bound && forSale.has(spec.tier)
            ? `<a class="m-gap" href="${tradeRoute}buy&tier=${spec.tier}" aria-label="${need} · ${t('查看在售','View listings for')} ${spec.tier}">${need}${icon('arrowRight',16)}</a>`
            : `<span class="m-gap">${need}</span>`}
      </article>`;
    }).join('')}</div>
    ${notice(networkFee())}`;
}

function showFusion(id) {
  const { spec, bound, count, dest, fee, candidates } = recipe(id);
  const serials = candidates.slice(0, count).filter(c => c.serialNo).map(c => '#' + c.serialNo);
  openModal(t('确认合成', 'Review fusion'),
    `<div class="m-recipe fusion-view" data-level="${dest}">${miniCard(spec.tier)} × ${count} ${icon('arrowRight')} ${miniCard(dest)}</div>` +
    row(t('永久消耗', 'Permanently used'), count + ' × ' + spec.tier) +
    (serials.length ? row(t('原卡编号', 'Card numbers'), serials.join(' ')) : '') +
    row(t('合成获得', 'You receive'), '1 × ' + dest + (bound ? t('（绑定）', ' (bound)') : '')) +
    payment(t('应付合成费', 'Fusion fee'), fee) +
    finalNotice(t('确认后销毁 '+count+' 张 '+spec.tier+'，无法撤销。', 'Fusion is final. The original cards will be destroyed.')) +
    confirmButton('fuse-now', id, t('模拟合成 · '+count+' 张 '+spec.tier+' 换 1 张 '+dest,'Fuse '+count+' '+spec.tier+' → 1 '+dest), wallet() < fee));
}

function finish(message) {
  closeModal();
  render();
  toast(message);
}

export async function marketAction(action, target) {
  const id = target.dataset.id;
  try {
    switch (action) {
      case 'm-pace':return pace(id);
      case 'm-index':return await getWorldPage(Number(id==='go'?document.querySelector('#world-page').value:id),!!crowdPage?.desc);
      case 'm-direction':return await getWorldPage(1,!crowdPage?.desc);
      case 'm-practice':return openModal(t('补充本机模拟余额','Local practice balance'),
       notice(t('每个账户仅可补充一次。仅供本场体验，不占 T9 名额，不涉及真实转账。','Once per account in this demo. No T9 quota or real transfer.'))+
       button('practice-now','',t('确认补充 1,000 模拟 A9','Add 1,000 demo A9'),'primary wide'));
      case 'm-practice-now':await joint('practice');return finish(t('已补充 1,000 模拟 A9','Added 1,000 demo A9'));
      case 'm-book-first':extraPage=null;return render();
      case 'm-book-next':{
        const {version,starter:{tick}}=state.shared;
        const res=await fetch('/api/demo/book?after='+encodeURIComponent(id));
        if(!res.ok)throw Error(t('挂单已更新，请刷新市场。','Listings changed. Refresh the market.'));
        extraPage={...await res.json(),version,tick};
        return render();
      }
      case 'm-simulate':{
        const o=d.demoMarketUserOrders({role:'sell',status:'OPEN',limit:100,includeOpen:true}).items.find(x=>x.listingId===id);
        return openModal(t('模拟好友买下','Simulate a buyer'),offer(o)+split(BigInt(o.askA9Raw),o.feeBps)+
         notice(t('本机模拟好友将按挂单价买下这张卡，扣除手续费后记入你的模拟金库。','The simulated buyer pays your asking price. Net proceeds go to your local vault.'))+
         button('match',id,t('确认模拟成交','Confirm demo trade'),'primary wide'));
      }
      case 'm-match':{
       const x=await joint('match',{id});
       closeModal();render();
       return openModal(t('卖出成功','Sold'),row(t('净收','Net proceeds'),money(x.net))+row(t('当前可用','Available'),privateValue(money(wallet())))+
         '<a class="btn primary wide" href="#/rewards">'+t('去金库查卡','Check cards')+'</a>');
      }
      case 'm-prev': return pageMarket(-1);
      case 'm-next': return pageMarket(1);
      case 'm-layout': {
        compact = !compact;
        const page = target.closest('.m-page');
        page.classList.toggle('m-compact',compact);
        target.innerHTML = layoutIcon();
        target.title = layoutLabel();
        target.setAttribute('aria-label',target.title);
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
          page.querySelector('.m-grid,.m-shelf')?.animate([{opacity:.6,transform:'translateY(5px)'},{opacity:1,transform:'none'}],{duration:185,easing:'ease-out'});
        }
        return;
      }
      case 'm-sort': {
        const shelf = document.getElementById('m-shelf');
        highFirst = !highFirst;
        const cards=[...shelf.children];
        const motion=!matchMedia('(prefers-reduced-motion: reduce)').matches && cards.length<=8 && !shelf.querySelector('[hidden]');
        const start=motion && cards.map(card=>card.getBoundingClientRect());
        shelf.replaceChildren(...cards.slice().reverse());
        pageMarket();
        if(motion) {
          const end=cards.map(card=>card.getBoundingClientRect());
          cards.forEach((card,i)=>{
            card.getAnimations().forEach(animation=>animation.cancel());
            const x=start[i].left-end[i].left, y=start[i].top-end[i].top;
            card.animate([{transform:`translate(${x}px,${y}px)`},{transform:'none'}],
              {duration:245,easing:'cubic-bezier(.2,.72,.24,1)'});
          });
        }
        target.dataset.desc = highFirst;
        target.querySelector('span').textContent = sortLabel();
        return;
      }
      case 'm-done': return closeModal();
      case 'm-chest-info': return chestInfo();
      case 'm-chest': return showChest(packById(id),false,target.closest('.chest-info')?'m-chest-info':'');
      case 'm-open': return await buyChest(target);
      case 'm-buy': return showBuy([...(crowdPage?.items||[]),...(extraPage?.items||[]),...listings()].find(c => c.listingId === id));
      case 'm-buy-now': {
        if (target.closest('.sheet')?.querySelector('[data-phase]')?.dataset.phase!==marketPhase())
          return showBuy([...(crowdPage?.items||[]),...(extraPage?.items||[]),...listings()].find(c=>c.listingId===id),true);
        const {card: acquired} = await joint('purchase',{id});
        return showResult(t('模拟买入成功', 'Demo purchase complete'),
          row(t('金库收到', 'To vault'), cardName(acquired)) +
          row(t('已扣除', 'Debited'), money(acquired.purchase.paidRaw)) +
          row(t('剩余余额', 'Balance'), privateValue(money(wallet()))) +
          cardEntry(acquired, BigInt(acquired.purchase.paidRaw), true), new Map([[acquired.tier,1]]));
      }
      case 'm-sell': return showSell(held().find(c => c.cardId === id));
      case 'm-list': {
        const ask = salePrice(document.querySelector('#m-price').value);
        if (!ask || ask < 1000000000n) return toast(errorAmount());
        await joint('list',{id,ask:String(ask)});
        closeModal();
        location.hash = tradeRoute + 'orders';
        return toast(t('模拟寄售已上架', 'Demo listing active'));
      }
      case 'm-cancel': {
        const current = d.demoMarketUserOrders({role:'sell', status:'OPEN', limit:100,includeOpen:true}).items.find(item => item.listingId === id);
        if (!current) throw new Error();
        await joint('cancel',{id});
        return finish(t('已撤单，卡已回到金库', 'Listing cancelled. Card returned to vault.'));
      }
      case 'm-fuse': return showFusion(id);
      case 'm-fuse-now': {
        const { candidates, count, spec } = recipe(id);
        const result = await joint('fuse',{ids:candidates.slice(0, count).map(c=>c.cardId)});
        return showResult(t('模拟合成成功', 'Demo fusion complete'),
          row(t('金库收到', 'To vault'), cardName(result.outputCard)) +
          row(t('已消耗', 'Consumed'), count + ' × ' + spec.tier) +
          row(t('已扣合成费', 'Fusion fee'), token(result.fusionFeeA9Raw)), new Map([[result.outputCard.tier,1]]), { source:spec.tier });
      }
    }
  } catch (err) {
    toast(t(err.message && /[\u4e00-\u9fff]/.test(err.message) ? err.message : '操作未完成，请重新核对余额和库存。', 'Action unavailable. Review your balance and cards, then try again.'));
  }
}
