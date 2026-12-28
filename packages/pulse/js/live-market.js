import { icon } from './primitives.js';
import { raw,a9Line,a9Display } from './money.js';

export const html = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const tradeRoute = '#/market?tab=trade&amp;view=';
const chestArt = sku => `<span class="m-chest-art" data-metal="${html(sku.tier)}" aria-hidden="true"></span>`;
const row = (label, text, exact) => `<div class="bill-row"><span>${label}</span><strong${exact ? ' title="'+html(exact)+'"' : ''}>${html(text)}</strong></div>`;
const gram = value => raw(value) + ' GRAM';
const guaranteed = (sku, t) => t(sku.guaranteedCardsZh, sku.guaranteedCardsEn);

function choices(items, selected, route, label, cls) {
  return `<nav class="${cls}" aria-label="${label}">${items.map(([key,text]) =>
    `<a href="${route}${key}"${key === selected ? ' aria-current="page"' : ''}>${text}</a>`).join('')}</nav>`;
}

function readOnly(text, t, showCatalog = true) {
  return `<div class="m-empty m-live-empty">
    ${icon('eye', 28)}
    <p>${text}</p>
    ${showCatalog ? `<a class="btn" href="#/market?tab=chests">${t('浏览宝箱','Browse chests')} ${icon('arrowRight',16)}</a>` : ''}
  </div>`;
}

function chestCard(sku, t) {
  const name = html(t(sku.zh, sku.en));
  const total = gram(sku.totalPayNano);
  const cards = guaranteed(sku,t);
  const amount = a9Display(sku.baseA9Raw);
  return `<button type="button" class="m-sku" data-chest="${html(sku.skuId)}" data-metal="${html(sku.tier)}" aria-haspopup="dialog">
    <strong class="m-title">${name}</strong>
    <span class="m-plinth">${chestArt(sku)}</span>
    <span class="m-sku-info">
      <b title="${amount.exact}">${html(amount.text)} <small>A9</small></b>
      <span>${cards ? `${t('固定送','Incl.')} <span>${html(cards)}</span>` : t('赠卡待核实','Cards unverified')}</span>
    </span>
    <span class="m-foot"><span><span class="m-pay">${t('合计','Total')}</span> <b>${total}</b></span>
      <span class="m-circle">${icon('arrowRight',21)}</span>
    </span>
  </button>`;
}

function chests(skus, t) {
  if (!skus.length) return readOnly(t('暂时无法获取宝箱和价格。', 'Chests and prices are unavailable.'), t, false);
  return `<div class="m-caption">
    <p>${t('A9 到钱包，冲关卡入金库。','A9 to wallet · Cards to Vault')}</p>
    <p>${t('含配送费，钱包网络费另计。','Delivery included. Network fees extra.')}</p>
  </div>
  <div class="m-grid">${skus.map(sku => chestCard(sku,t)).join('')}</div>`;
}

const tradeLabel = t => t('交易选项','Trading options');
const tradeView = view => ['sell','orders'].includes(view) ? view : 'buy';

// Only the transaction build has a static trade shell. Private order lists,
// forms and actions are invalidated by the session-aware mount step.
export function updateTrade(app,t,query) {
  if (query.tab !== 'trade') return false;
  const nav = app.querySelector(':scope > .m-live > .m-subtabs');
  if (!nav || nav.getAttribute('aria-label') !== tradeLabel(t)) return false;
  const active = nav.querySelector('a[href$="view='+tradeView(query.view)+'"]');
  if (!active) return false;
  if (!active.hasAttribute('aria-current')) {
    nav.querySelector('[aria-current]')?.removeAttribute('aria-current');
    active.setAttribute('aria-current','page');
  }
  return true;
}

function trade(view,t) {
  const tabs = [['buy',t('买卡','Buy')],['sell',t('卖卡','Sell')],['orders',t('订单','Orders')]];
  const selected = tradeView(view);
  const links = choices(tabs, selected, tradeRoute, tradeLabel(t), 'm-subtabs');
  if (__A9_TRANSACTION_UI__) return links;
  const messages = {
    buy: t('暂不能查看在售卡或买卡。','Listings and purchases are unavailable.'),
    sell: t('暂不能查看持卡或寄售。','Your cards and listing tools are unavailable.'),
    orders: t('暂不能查单或撤单。','Order history and cancellations are unavailable.'),
  };
  return links + readOnly(messages[selected],t);
}

export function market(data, t, query = {}, experience = null) {
  const tab = query.tab === 'trade' ? 'trade' : ['fuse','fusion'].includes(query.tab) ? 'fusion' : 'chests';
  const tabs = [['chests',t('宝箱','Chests')],['trade',t('交易','Trade')],['fusion',t('合成','Fusion')]];
  return `<section class="m-page m-live">
    <div class="m-top">
      <h1>${t('市场','Market')}</h1>
      ${choices(tabs, tab, '#/market?tab=', t('市场分类','Market categories'), 'm-tabs')}
      ${__A9_TRANSACTION_UI__ ? experience.marketTools(t) : ''}
      ${!__A9_TRANSACTION_UI__ && tab === 'chests' ? `<div class="m-wallet">${icon('eye',18)} ${t('暂不能下单','Ordering unavailable')}</div>` : ''}
    </div>
    ${tab === 'chests' ? chests(data.skus,t) : tab === 'trade' ? trade(query.view,t) : __A9_TRANSACTION_UI__ ? '' :
      readOnly(t('暂不能合成冲关卡。','Card fusion is unavailable.'),t)}
  </section>`;
}

// Shared by the offer and the verified payment review. Never derive a quote from display text.
export function buySummary(sku,t,config,total=sku.totalPayNano,received=sku.baseA9Raw) {
  const amount = a9Display(received);
  const beforeLaunch = config.network==='mainnet' && config.poolState?.currentRoundId===0;
  const notice = beforeLaunch
    ? t('第 1 轮尚未开始。A9 还没有公开交易池，可能卖不出去。',
        'Round 1 has not started. No public trading pool yet, so A9 may be hard to sell.')
    : t('A9 价格会波动，也可能卖不出去。','The price of A9 can change, and you may have trouble selling it.');
  return `<section class="buy-summary" aria-label="${t('购买说明','Purchase summary')}" data-metal="${html(sku.tier)}">
    <div class="buy-total">${chestArt(sku)}<div>
      <span>${t('实付（含配送费）','Total incl. delivery')}</span>
      <strong>${html(gram(total))}</strong>
      <small>${t('钱包网络费另计','Wallet network fee extra')}</small>
    </div></div>
    <div class="buy-line"><span>${t('钱包实收','To wallet')}</span>
      <strong title="${html(amount.exact)}">${html(amount.text)} A9</strong></div>
    <div class="buy-line"><span>${t('金库固定赠卡','Fixed Vault cards')}</span>
      <strong>${html(guaranteed(sku,t))}</strong></div>
    <p>${t('冲关时需另备与卡面总额相同的 A9。','Entering a round requires A9 equal to the cards’ face value.')}
      <span>${notice}</span></p>
  </section>`;
}

export function chestDetail(sku,t,config) {
  const cards = guaranteed(sku,t);
  if (config && sku.chestRewardVersion==='fixed-2x-v1' && cards) {
    return `<div class="m-live-detail">
      ${buySummary(sku,t,config)}
      <div class="buy-breakdown">
        ${row(t('箱价','Chest'),gram(sku.priceNano))}
        ${row(t('配送费','Delivery'),gram(sku.deliveryFeeNano))}
        ${row(t('累计冲关额度','Total entry capacity'),...a9Line(sku.cardQuotaA9Raw))}
      </div>
      <p class="m-note">${t('每轮最多 3 张卡。购买后自动开箱，无法撤销。',
        'Up to 3 cards per round. Chests open automatically. All sales are final.')}</p>
      <p class="m-final">${icon('shieldAlert',17)}${t('暂不能下单，请勿转账。','Ordering unavailable. Do not send funds.')}</p>
    </div>`;
  }
  const amount = a9Display(sku.baseA9Raw);
  const unknown = t('待核实','Unverified');
  return `<div class="m-live-detail">
    <div class="m-unbox" data-metal="${html(sku.tier)}">
      ${chestArt(sku)}
      <div class="m-sku-info">
        <span>${sku.maxBoostA9Raw > 0n ? t('发至钱包的基础数量','Base amount to wallet') : t('固定发至钱包','Fixed amount to wallet')}</span>
        <b title="${amount.exact}">${html(amount.text)} <small>A9</small></b>
        <span>${cards ? t('金库固定赠卡','Fixed cards in Vault') : t('赠卡','Cards')} <span>${html(cards || unknown)}</span></span>
      </div>
    </div>
    ${sku.maxBoostA9Raw > 0n ? row(t('额外 A9 上限','Maximum bonus'), ...a9Line(sku.maxBoostA9Raw)) : ''}
    ${row(t('累计冲关额度','Total entry capacity'),...(cards ? a9Line(sku.cardQuotaA9Raw) : [unknown]))}
    ${row(t('箱价','Chest'),gram(sku.priceNano))}
    ${row(t('配送费','Delivery'),gram(sku.deliveryFeeNano))}
    <div class="m-payment">
      <div class="price-total">${t('合计（含配送费）','Total including delivery')}<strong>${gram(sku.totalPayNano)}</strong></div>
      <p>${t('钱包网络费另计。','Wallet network fees are extra.')}</p>
    </div>
    <p class="m-note">${t('每轮最多 3 张卡，需自备与卡面总额相同的 A9 本金。购买后自动开箱，无法撤销。',
      'Use up to 3 cards per round. Supply A9 equal to their total face value. Chests open automatically. All sales are final.')}</p>
    <p class="m-final">${icon('shieldAlert',17)}${t('暂不能下单，请勿转账。','Ordering unavailable. Do not send funds.')}</p>
  </div>`;
}
