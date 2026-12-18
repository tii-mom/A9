import { overview, quote, scale } from './money.js';
import { chestPlan, netChange, principalGap } from './entry-cost.js';
import * as d from './demo-market.js';
import { state, t, num, raw, icon, card, openModal, closeModal, render, toast, row, sheetSignal,
  available as wallet, balance as gram, owned as held, now, entry, total, fixture, stakeReserve, phoneLayout, infoButton } from './ui.js';

const tradeRoute = '#/market?tab=trade&view=';
const listings = () => d.demoQuestCardMarket().items.filter(c => c.sellerUserId !== 'demo_user_01');
const name = c => t(c.zh, c.en);
const cardLabel = c => t(c.labelZh, c.labelEn);
const cardName = c => cardLabel(c) + (c.serialNo ? ' #' + c.serialNo : '');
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
const chestReceipts = new Map();
let compact = false;
function layoutIcon() {
  return `<svg class="a9-icon" width="19" height="19" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" fill="none" aria-hidden="true">${compact
    ? '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>'
    : '<path d="M3 5h2M3 12h2M3 19h2M10 5h11M10 12h11M10 19h11"/>'}</svg>`;
}
const layoutLabel = () => compact ? t('切换到画廊','Show gallery') : t('切换到列表','Show list');
const networkFee = () => t('钱包网络费另计，演示不扣。', 'Network fees extra. None in this demo.');
const ownedLabel = n => t(`持有 ${n} 张`, `${n} owned`);
const errorAmount = () => t('最低 1 A9，最多 9 位小数。', 'Enter at least 1 A9, with up to 9 decimal places.');
// Reject an overlong paste in full. maxlength would silently submit a different number.
const salePrice = text => text.trim().length > 24 ? null : d.demoParseA9ToRaw(text);
const miniCard = tier => `<span class="m-card" aria-hidden="true">${card(tier)}</span>`;
const notice = message => `<p class="m-note">${message}</p>`;
const finalNotice = message => `<p class="m-final">${icon('shieldAlert',17)}${message}</p>`;
const button = (action, id, label, cls = '', disabled = false, description = '') =>
  `<button type="button" class="btn ${cls}" data-action="m-${action}" data-id="${id}" ${disabled ? 'disabled' : ''} ${description ? `aria-label="${description}"` : ''}>${label}</button>`;
const confirmButton = (action, id, label, disabled = false) =>
  button(action, id, disabled ? t('余额不足', 'Insufficient balance') : label, 'primary wide', disabled);

function payment(label, amount, isGram = false) {
  const remaining = netChange(isGram ? gram() : wallet(), amount);
  const unit = isGram ? 'GRAM' : 'A9';
  const caption = remaining < 0n ? t('还差', 'Short by') : t('付款后模拟余额', 'Demo balance left');
  return `<div class="m-payment">
    <div class="price-total">${label}<strong>${money(amount,unit)}</strong></div>
    ${state.masked ? '' : remaining === null ? notice(t('余额待核验','Balance unverified')) :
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
function chestEntry(sku, due, phase=marketPhase()) {
  const plan = chestPlan(BigInt(sku.baseA9) * scale, d.FIXED_CHEST_REWARDS[sku.skuId].guaranteed, d.DEMO_QC_TIERS);
  const combination = [...new Set(plan.cards)].map(tier =>
    plan.cards.filter(card => card === tier).length + '×' + tier).join(' + ');
  const remaining = token(plan.leftRaw);
  const unavailable = roundUnavailable(phase);
  return `<section class="m-entry" data-phase="${phase}">
    <h3>${t('只用随箱的币和卡 · 每轮最多 3 张', 'This chest alone · Up to 3 cards per round')}</h3>
    ${row(t('单轮最多可锁', 'Max stake per round'), money(plan.stakeRaw))}
    <p>${t(`用 ${combination}，余 ${remaining} 和 ${plan.cardsLeft} 张卡。`,
      `Use ${combination}, leaving ${remaining} and ${plan.cardsLeft} cards.`)}</p>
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
  const tabs = [['chests', t('宝箱', 'Chests')], ['trade', t('交易', 'Trade')], ['fusion', t('合成', 'Fusion')]];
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
const chestArt = sku => `<span class="m-chest-art" data-metal="${sku.tier}" aria-hidden="true"></span>`;
const guaranteed = sku => t(sku.guaranteedCardsZh, sku.guaranteedCardsEn);

function chests() {
  const phone=phoneLayout();
  return `<div class="m-caption">
    <p>${phone?'':`<strong>${t('A9 到钱包，赠卡入金库。', 'A9 to wallet · Cards to Vault')}</strong>`}
      <span>${t('含配送费，钱包网络费另计。','Delivery included. Network fees extra.')}</span></p>
    <a href="${tradeRoute}orders">${icon('receipt', 16)}${t('我的订单', 'My orders')}</a>
  </div>
  <div class="m-grid">${d.DEMO_CHEST_SKUS.map(sku =>
    `<button type="button" class="m-sku" aria-haspopup="dialog" data-action="m-chest" data-metal="${sku.tier}" data-id="${sku.skuId}"
      aria-label="${name(sku)} · ${num(sku.baseA9)} A9 · ${t('固定送', 'Includes')} ${guaranteed(sku)} · ${t('应付', 'Total')} ${sku.totalPayGram} GRAM">
      <strong class="m-title">${phone?name(sku).replace(/ Chest$/,''):name(sku)}</strong>
      <span class="m-plinth">${chestArt(sku)}</span>
      <span class="m-sku-info">
        <b>${num(sku.baseA9)} <small>A9</small></b>
        <span>${t('固定送', 'Incl.')} <span>${guaranteed(sku)}</span></span>
      </span>
      <span class="m-foot"><span><span class="m-pay">${t('应付', 'Total')}</span> <b>${sku.totalPayGram} GRAM</b></span>
        <span class="m-circle">${icon('arrowRight', 21)}</span>
      </span>
    </button>`).join('')}</div>
  ${phone?infoButton('m-chest-info','bag',t('宝箱详情','Chest details')):
    notice(t('演示购买后自动开箱，不扣网络费。', 'Demo purchases open automatically. No network fee is charged in the demo.'))}`;
}

function chestInfo() {
  openModal(t('宝箱详情','Chest details'),`<div class="chest-info">
    ${notice(t('A9 到钱包，赠卡入金库。应付含配送费，钱包网络费另计。','A9 to your wallet, cards to your Vault. Delivery included. Network fees extra.'))}
    ${d.DEMO_CHEST_SKUS.map(sku=>`<button data-action="m-chest" data-id="${sku.skuId}" aria-haspopup="dialog">
      ${chestArt(sku)}
      <span><strong>${name(sku)}</strong><small>${t('固定送','Includes')} ${guaranteed(sku)}</small></span>
      <span><strong>${num(sku.baseA9)} A9</strong><small>${sku.totalPayGram} GRAM</small></span>
      ${icon('chevronRight',15)}</button>`).join('')}
    ${notice(t('演示购买后自动开箱，不扣网络费。','Demo purchases open automatically with no network charge.'))}
  </div>`);
}

function showChest(sku,changed=false,back='') {
  const due = d.demoParseA9ToRaw(sku.totalPayGram);
  openModal(name(sku), `${reviewNotice(changed)}<div class="m-unbox" data-metal="${sku.tier}">
    ${chestArt(sku)}
    <div class="m-sku-info">
      <span>${t('固定发至钱包', 'Fixed amount to wallet')}</span>
      <b>${num(sku.baseA9)} <small>A9</small></b>
      <span>${t('金库固定赠卡', 'Fixed cards in Vault')} <span>${guaranteed(sku)}</span></span>
    </div>
    </div>
    ${row(t('累计冲关额度 · 2 倍', 'Entry capacity · 2×'), token(sku.cardQuotaA9Raw))}
    ${row(t('箱价', 'Chest'), sku.priceGram + ' GRAM')}
    ${row(t('配送费', 'Delivery'), sku.deliveryFeeGram + ' GRAM')}
    ${payment(t('应付（含配送费）', 'Total incl. delivery'), due, true)}
    ${chestEntry(sku, due)}
    ${notice(t('每轮限一次。自备等额 A9 本金，锁仓后卡不退。','One entry per round. Match the card value in A9. Staking consumes the cards.'))}
    ${finalNotice(t('购买后自动开箱，无法撤销。', 'Opens automatically. All sales are final.'))}
    ${confirmButton('open', sku.skuId, t('模拟购买并开箱', 'Simulate purchase & open'), gram() < due)}`,back);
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
      <a class="btn" href="#/rewards">${icon('vault',17)} ${t('查看金库','View vault')}</a>
      ${button('done', '', t('完成', 'Done'), 'primary')}
    </div>`);
}

function buyChest(sku) {
  const result = d.demoBuyChest(state, sku.skuId);
  if (result.error) throw new Error(result.error);
  const counts = new Map();
  for (const c of result.issuedCards) counts.set(c.tier, (counts.get(c.tier) ?? 0) + 1);
  const cards = Array.from(counts, ([tier, count]) => `${count}×${tier}`).join(' + ');
  const quota = result.issuedCards.reduce((sum, c) => sum + BigInt(c.faceValueRaw), 0n);
  chestReceipts.set(result.orderId, { skuId:sku.skuId, received:result.receivedA9, cards, quota, price:sku.priceGram, delivery:sku.deliveryFeeGram });
  showResult(t('模拟开箱完成', 'Demo chest opened'),
    row(t('已扣除', 'Debited'), sku.totalPayGram + ' GRAM') +
    row(t('模拟钱包收到', 'To demo wallet'), num(result.receivedA9) + ' A9') +
    row(t('金库收到', 'To vault'), cards) +
    row(t('累计冲关额度', 'Total entry capacity'), token(quota)) +
    row(t('演示订单', 'Demo order'), result.orderId) +
    chestEntry(sku, 0n), counts, { sku });
}

let highFirst = false;
const sortLabel = () => highFirst ? t('价格从高到低','High to low') : t('价格从低到高','Low to high');

function trade(view, tier) {
  const tabs = [['buy', t('买卡', 'Buy')], ['sell', t('卖卡', 'Sell')], ['orders', t('订单', 'Orders')]];
  const selected = ['sell', 'orders'].includes(view) ? view : 'buy';
  const links = choices(tabs, selected, tradeRoute, t('交易选项', 'Trading options'), 'm-subtabs');
  if (selected === 'orders') return links + orders();
  const isSale = selected === 'sell';
  const levels = Object.keys(d.DEMO_QC_TIERS);
  const filter = levels.includes(tier) ? tier : '';
  const path = tradeRoute + selected;
  const filters = choices([['', t('全部','All')], ...levels.map(key=>['&tier='+key,key])],
    filter ? '&tier='+filter : '', path, t('筛选卡片等级','Filter by tier'), 'm-filters');
  const source = isSale ? held().filter(c => c.tradable) : listings();
  const items = filter ? source.filter(c => c.tier === filter) : source;
  const stock = new Map();
  const unique = new Map();
  if (isSale) for (const c of items) {
    stock.set(c.tier, (stock.get(c.tier) || 0) + 1);
    unique.set(c.serialNo ? c.cardId : c.tier, c);
  }
  const cards = isSale ? [...unique.values()] : items;
  // demoQuestCardMarket provides ascending order in integer units.
  if (!isSale && highFirst) cards.reverse();
  const sort = isSale || cards.length < 2 ? '' :
    `<button class="m-sort" data-action="m-sort" data-desc="${highFirst}" aria-controls="m-shelf">${icon('arrowRight',16)}<span>${sortLabel()}</span></button>`;
  const html = cards.map(c => {
    const price = isSale ? ownedLabel(c.serialNo ? 1 : stock.get(c.tier))
      : money(c.askA9Raw);
    return `<article class="m-trade" data-level="${c.tier}">
      <div class="m-stage" aria-hidden="true">${miniCard(c.tier)}</div>
      <div class="m-info">
        <h3>${phoneLayout()?c.tier:cardLabel(c)}${c.serialNo ? ` <span class="m-serial">#${c.serialNo}</span>` : ''}</h3>
        <span>${phoneLayout()?t('额度','Limit'):t('参赛额度', 'Entry limit')} <span>${token(c.faceValueRaw)}</span></span>
      </div>
      <div class="m-price"><strong>${price}</strong>
        ${isSale ? button('sell', c.cardId, t('寄售', 'List'), '',false,t('寄售 ', 'List ') + cardName(c))
          : button('buy', c.listingId, t('买卡', 'Buy'), 'primary',false,t('买卡 ', 'Buy ') + cardName(c) + ' · ' + token(c.askA9Raw))}
      </div>
    </article>`;
  }).join('');
  const toolbar = `<div class="m-toolbar">${links}${sort}${filters}</div>`;
  if (html) {
    const hint = isSale
      ? t('寄售期间，卡片不能参赛或合成。', 'Listed cards cannot enter quests or be fused.')
      : t('卡只提供额度。另备等额 A9 和 GRAM 网络费。', 'Cards set your limit. Bring matching A9 and GRAM for network fees.');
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
    <a class="btn" href="${reset || '#/market?tab=chests'}">${reset ? t('查看全部等级','Show all tiers') : t('浏览宝箱','Explore chests')} ${icon('arrowRight',16)}</a>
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
    OPEN: t('寄售中', 'Listed'), CANCELLED: t('已撤单', 'Cancelled'),
    FILLED: t('已成交', 'Filled'), PENDING_PAYMENT: t('待付款', 'Awaiting payment'),
  };
  const snapshot = d.demoMarketUserOrders({limit: 100});
  const cardOrders = snapshot.items.map(item => {
    const bought = item.role === 'buy';
    const gross = item.askA9Raw === null ? null : BigInt(item.askA9Raw);
    const amount = gross === null ? t('待核验', 'Unverified') : money(gross);
    const live = item.status === 'OPEN';
    return orderSummary(miniCard(item.tier),
      (bought ? t('买入', 'Buy') : t('寄售', 'List')) + ' · ' + cardName(item),
      `<em class="${item.status === 'CANCELLED' ? '' : 'm-green'}">${status[item.status]}</em>`,
      amount,
      row(t('演示订单','Demo order'),item.listingId) +
      row(bought ? t('含手续费实付','Paid incl. fee') : t('寄售价','List price'), amount) +
      (item.status !== 'CANCELLED' ? split(gross,item.feeBps,item.feeRaw,item.status === 'FILLED') : '') +
      (item.status === 'CANCELLED' ? row(t('卡片去向','Returned to'),t('已退回金库','Vault')) : ''),
      live && !bought ? button('cancel', item.listingId, t('撤单', 'Cancel'), '',false,t('撤单 ', 'Cancel ') + cardName(item) + ' · ' + token(gross)) : ''
    );
  }).join('');
  const chestOrders = state.market.records.map(record => {
    const sku = packById(record.skuId);
    if (!sku) return '';
    const receipt = chestReceipts.get(record.id);
    const cost = raw(d.demoParseA9ToRaw(record.ton)) + ' GRAM';
    const matches = receipt?.skuId === record.skuId;
    const paid = matches && record.statusCode === 'COMPLETED' && receipt.received != null && receipt.received === record.a9;
    const delivered = matches && record.cardDeliveryStatus === 'DONE' && !!receipt.cards && receipt.quota>0n;
    return orderSummary(chestArt(sku), name(sku),
      `<em class="${paid ? 'm-green' : ''}">${paid ? t('模拟已入账','Demo credited') : t('到账待核验','Credit unverified')}</em> · ${delivered ? t('卡已入库','Cards received') : t('发卡待核验','Cards unverified')}`,
      cost,
      row(t('演示订单','Demo order'),record.id) +
      (matches ? row(t('箱价','Chest'), receipt.price + ' GRAM') + row(t('配送费','Delivery'), receipt.delivery + ' GRAM') : '') +
      row(t('应付','Total'), cost) +
      (paid ? row(t('模拟钱包收到','To demo wallet'), num(record.a9) + ' A9') : '') +
      (delivered && receipt ? row(t('金库收到','To vault'),receipt.cards) : '') +
      (delivered && receipt ? row(t('累计冲关额度','Total entry capacity'), token(receipt.quota)) : '')
    );
  }).join('');
  if (!cardOrders && !chestOrders) return empty(t('还没有演示订单', 'No demo orders yet'),
    t('可在这里核对宝箱、买卡和寄售订单。', 'Check your demo chest purchases, card purchases and listings here.'),{symbol:'receipt'});
  const section = (heading, rows) => rows ? `<div class="m-order-group"><h3>${heading}</h3><div class="m-orders">${rows}</div></div>` : '';
  return section(t('冲关卡订单', 'Card orders'), cardOrders) +
    (snapshot.total > snapshot.items.length ? notice(t('仅显示最近 100 条卡片订单。', 'Showing the latest 100 card orders.')) : '') +
    section(t('宝箱订单', 'Chest orders'), chestOrders);
}

function split(ask, feeBps, feeRaw = d.marketFee(ask, feeBps), filled = false) {
  if (ask === null || feeRaw == null || feeBps == null)
    return row(t('手续费', 'Fee'),t('待核验', 'Unverified'));
  const fee = BigInt(feeRaw);
  return row(t(`手续费 ${feeBps / 100}%`, `Fee ${feeBps / 100}%`), money(fee)) +
    row(filled ? t('卖家净收', 'Seller proceeds') : t('卖家预计净收', 'Est. seller proceeds'), money(ask - fee));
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
    ${row(t('通关奖金', 'Pass reward'), money(prize))}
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
  const gross = BigInt(item.askA9Raw);
  openModal(t('确认买卡', 'Review purchase'),
    reviewNotice(changed) + offer(item) +
    split(gross, item.feeBps) +
    payment(t('应付（已含手续费）', 'Total incl. fee'), gross) +
    cardEntry(item, gross) +
    notice(t('自备等额 A9，锁仓后卡不退。','Match the card value in A9. Staking consumes it.') + ' ' + stakeAllowance()) +
    finalNotice(t('成交后无法撤销。', 'This purchase is final.')) +
    confirmButton('buy-now', item.listingId, t('模拟买入', 'Simulate purchase'), wallet() < gross));
}

function showSell(item) {
  const floor = listings().find(c=>c.tier===item.tier);
  openModal(t('寄售冲关卡', 'List a quest card'),
    offer(item) +
    `<div class="m-pricing"><label class="m-label" for="m-price">${t('寄售价', 'Listing price')}</label>
    ${floor ? `<button type="button" class="m-floor">${t('同级最低在售','Lowest ask')} ${money(floor.askA9Raw)} ${icon('upRight',15)}</button>` : ''}</div>
    <div class="m-input"><input id="m-price" inputmode="decimal" autocomplete="off" placeholder="0" aria-describedby="m-split"><b>A9</b></div>
    <div id="m-split" aria-live="polite"></div>` +
    notice(t('买家用券，手续费降至 2%。寄售期间不能插卡或合成。', 'Buyer vouchers cut the fee to 2%. Listed cards cannot enter quests or be fused.')) +
    finalNotice(t('买家锁单前可撤单。成交后无法撤销。', 'Cancel before the buyer locks the order. Sales are final.')) +
    button('list', item.cardId, t('模拟寄售', 'Simulate listing'), 'primary wide', true));
  const field = document.querySelector('#m-price');
  const submit = document.querySelector('[data-action="m-list"]');
  const preview = document.querySelector('#m-split');
  function update() {
    const ask = salePrice(field.value);
    submit.disabled = !ask || ask < 1000000000n;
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
    (bound ? (!c.tradable && c.sourceKind === 'NEWBIE_FREE') : c.tradable));
  return { spec, bound, candidates, count: spec.fusionInputCount, dest: spec.fusableTo, fee: BigInt(spec.fusionFeeA9Raw) };
}

function fusion() {
  const forSale = new Set(listings().map(c => c.tier));
  const inventory = held();
  const ids = Object.keys(d.DEMO_QC_TIERS).filter(k => d.DEMO_QC_TIERS[k].fusableTo);
  if (recipe('T1-bound',inventory).candidates.length) ids.push('T1-bound');
  return `<div class="m-caption"><p><strong>${t('10 张同级卡合成 1 张高一级卡。', '10 same-tier cards → 1 higher-tier card')}</strong>
    <span>${t('原卡销毁。绑定卡与可交易卡不能混用。', 'Originals are destroyed. Keep bound and tradable cards separate.')}</span></p></div>
    <div class="m-trades">${ids.map(id => {
      const { spec, bound, candidates, count, dest, fee } = recipe(id, inventory);
      const missing = count - candidates.length;
      const enough = missing <= 0;
      const need = t(`还差 ${missing} 张`, `Need ${missing} more`);
      return `<article class="m-fusion${enough ? ' ready' : ''}" data-level="${dest}">
        <div class="m-recipe">${miniCard(spec.tier)} <b>× ${count}</b> ${icon('arrowRight', 24)} ${miniCard(dest)}</div>
        <div class="m-stock" aria-hidden="true"><i style="--share:${Math.min(100,candidates.length*100/count)}%"></i></div>
        <div class="m-info">
          <h3>${bound ? t('新人绑定卡', 'Newbie bound') : spec.tier + ' → ' + dest} · ${ownedLabel(candidates.length)}</h3>
          <span>${t('合成费', 'Fusion fee')} ${token(fee)}</span>
        </div>
        ${enough ? button('fuse', id, icon('layers',17)+t('合成', 'Fuse'), 'primary',false,t('合成 ', 'Fuse ')+spec.tier+' → '+dest) :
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
    finalNotice(t('合成无法撤销，原卡将被销毁。', 'Fusion is final. The original cards will be destroyed.')) +
    confirmButton('fuse-now', id, t('模拟合成', 'Simulate fusion'), wallet() < fee));
}

function finish(message) {
  closeModal();
  render();
  toast(message);
}

export function marketAction(action, target) {
  const id = target.dataset.id;
  try {
    switch (action) {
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
      case 'm-open':
        if (target.closest('.sheet')?.querySelector('[data-phase]')?.dataset.phase!==marketPhase())
          return showChest(packById(id),true,target.closest('.sheet')?.querySelector('.return[data-action=m-chest-info]')?'m-chest-info':'');
        return buyChest(packById(id));
      case 'm-buy': return showBuy(listings().find(c => c.listingId === id));
      case 'm-buy-now': {
        if (target.closest('.sheet')?.querySelector('[data-phase]')?.dataset.phase!==marketPhase())
          return showBuy(listings().find(c=>c.listingId===id),true);
        const {card: acquired} = d.demoBuyQuestCardListing(id, state);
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
        d.demoListQuestCard(id, ask);
        closeModal();
        location.hash = tradeRoute + 'orders';
        return toast(t('模拟寄售已上架', 'Demo listing active'));
      }
      case 'm-cancel': {
        const current = d.demoMarketUserOrders({role:'sell', status:'OPEN', limit:100}).items.find(item => item.listingId === id);
        if (!current) throw new Error();
        d.demoCancelQuestCardListing(id);
        return finish(t('已撤单，卡已回到金库', 'Listing cancelled. Card returned to vault.'));
      }
      case 'm-fuse': return showFusion(id);
      case 'm-fuse-now': {
        const { candidates, count, spec } = recipe(id);
        const result = d.demoFuseQuestCards(state, candidates.slice(0, count).map(c => c.cardId));
        return showResult(t('模拟合成成功', 'Demo fusion complete'),
          row(t('金库收到', 'To vault'), cardName(result.outputCard)) +
          row(t('已消耗', 'Consumed'), count + ' × ' + spec.tier) +
          row(t('已扣除', 'Debited'), token(result.fusionFeeA9Raw)), new Map([[result.outputCard.tier,1]]), { source:spec.tier });
      }
    }
  } catch (err) {
    toast(t(err.message && /[\u4e00-\u9fff]/.test(err.message) ? err.message : '操作未完成，请重新核对余额和库存。', 'Action unavailable. Review your balance and cards, then try again.'));
  }
}
