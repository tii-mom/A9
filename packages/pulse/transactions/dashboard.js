import {icon, questHeading} from '../js/primitives.js';
import {a9Markup, usd} from '../js/money.js';

export function detailButton(action, symbol, name) {
  return `<button class="mini-info" data-action="${action}" aria-haspopup="dialog">
    <span class="info-symbol">${icon(symbol)}</span>${name}${icon('chevronRight',16)}</button>`;
}

export function priceStatus(t, r) {
  return `<div class="verified-prices">
    <span>A9 / USD · ${t('暂无实时行情','No live quote')}</span>
    <span>${icon('target',16)} ${t('目标价','Target')} <b>${usd(r.targetPriceUsdE8)}</b></span>
  </div>`;
}

// There is no ordered price feed in the public API. Do not reinterpret an
// opening average, a count of qualifying hours, or practice tiles as prices.
function pricePanel(t, r) {
  const wait = t('待真实行情接入','Awaiting live prices');
  const target = t('目标价','Target');
  return `<section class="chart panel price-wait">
    <button type="button" class="chart-toggle" data-action="expand-price" aria-expanded="false" aria-controls="price-slot">
      <span class="chart-label">${t('行情','Chart')}</span>${icon('chevronRight',17)}</button>
    <div class="chart-head"><h2><i aria-hidden="true"></i>A9 <span>/ USD</span></h2>
      <span class="price-state"><span class="mini-pair">${icon('target',17)} A9 / USD</span>${wait}</span>
      <span class="price-target">${icon('target',17)} ${target} <b>${usd(r.targetPriceUsdE8)}</b></span>
    </div>
    <div class="quote"><strong>—</strong>
      <div class="ranges" aria-label="${wait}">
        ${[t('30 分','30m'),t('1 小时','1h'),t('本轮','Round')].map(s=>`<button disabled>${s}</button>`).join('')}
        <button disabled class="chart-guide" aria-label="${t('对照目标价','Compare target price')}">${icon('target',19)}</button>
        <button disabled class="chart-type" aria-label="${t('切换折线图与柱状图','Line or bar chart')}">${icon('chart',18)}</button>
      </div>
    </div>
    <div id="price-slot" class="price-slot">
      <span class="price-mark">${icon('line',25)}</span>
      <strong>${t('行情尚未开放','Price feed pending')}</strong><span>${t('开轮后启用达标与锁仓统计','Round statistics appear when staking opens')}</span>
    </div>
    <div class="pass-goal"><div>${t('冲价 12 小时，至少 <b>8 个小时</b>均价达标','<b>8</b> of <b>12</b> hourly averages to pass')}</div>
      <button data-action="refresh">${t('刷新','Refresh')}</button></div>
  </section>`;
}

function entry(t, r, signedIn) {
  const open = r.state === 'STAKING_OPEN';
  const terms = t('自备等额 A9 和 GRAM 网络费','Match in A9 + GRAM network fees');
  const risk = `<button class="entry-risk" data-action="rules" aria-haspopup="dialog">
    ${icon('shieldAlert',17)}<small>
      <span>${t('未通关扣','Failure')} <b>5% / 10%</b></span>
      <span>${t('提前解押扣','Early exit')} <b>15%</b></span>
    </small>${icon('chevronRight',16)}</button>`;
  const go = (label,attributes) => `<button class="btn primary" ${attributes}>${label} ${icon('arrowRight',20)}</button>`;
  const action = !r.roundId && r.skus.length
    ? `<a class="btn primary" href="#/market">${t('前往宝箱商城','Browse chests')} ${icon('arrowRight',20)}</a>`
    : !r.roundId ? go(t('查看规则与风险','Rules and risks'),'data-action="rules"')
    : !signedIn ? go(t('连接钱包','Connect wallet'),'data-connect')
    : go(open ? t('查看冲关卡与锁仓','View cards & stakes') : t('查看锁仓票据','View stakes'),'data-action="my-stakes"');
  const info = `<div class="entry-info"><strong>${icon('cards',19)}${t('每轮限一次','Once per round')}
    <button class="entry-limit" data-action="rules">${t('查看规则与风险','Rules and risks')} ${icon('chevronRight',14)}</button>
    </strong></div>`;
  return `<section class="participate quest-entry">${info}
    ${action}<div id="entry-terms"><span>${terms}</span>${risk}</div>
    </section>`;
}

export function dashboard({t, data:r, fan, roundName, label, clock, chart, historyRows}, signedIn, details) {
  const name = r.roundId ? roundName(r.roundId) : label('NO_ROUND');
  const active = ['STAKING_OPEN','OBSERVING'].includes(r.state);
  const tryIt = `<button class="try-round" data-practice="start" aria-haspopup="dialog">
    <span>${icon('play',14)}${t('30 秒试玩','Try 30s')}</span></button>`;
  const heading = questHeading(t,name,tryIt+detailButton('round-info','trophy',t('本轮详情','Round details')));
  const phase = r.roundId ? label(r.state) : t('主网','Mainnet');
  const more = r.roundId ? `data-round="${r.roundId}"` : 'data-action="rules"';
  const time = active ? clock(r) : '';
  const art = `<div class="round-timing"><button class="ticket-info status" ${more} aria-haspopup="dialog">
        <strong>${name}</strong><span class="ticket-phase"><i></i>${phase}${time?`<b id="timer">${time}</b>`:''}${icon('chevronRight',15)}</span>
      </button></div><div class="ticket-hero quest-art quest-stage" aria-hidden="true">${fan()}</div>`;
  const tile = (key,title,value) => `<button class="tile" ${more} aria-haspopup="dialog">
    <i class="instrument ${key}" aria-hidden="true"></i>
    <span>${title}${icon('chevronRight',15)}</span>
    <span><strong>${value}</strong></span></button>`;
  const stats = `<section class="quest-facts" aria-label="${t('本轮数据','Round data')}">
    ${tile('trophy',t('未分配奖池','Unallocated pool'),a9Markup(r.poolRemainingRaw)+' A9')}
    ${tile('layers',t('本轮锁仓','Staked'),r.roundId?a9Markup(r.totalAcceptedStakeRaw)+' A9':t('开轮后启用','Awaiting round'))}
    ${r.roundId ? tile('target',t('开轮基准价 / 目标价','Open / Target'),usd(r.roundBasePriceUsdE8)+' / '+usd(r.targetPriceUsdE8)):''}
    </section>`;
  const previous = r.rounds.slice(0,-1).reverse();
  const past = `<section class="panel past"><div class="between"><h2>${t('往期战报','Past rounds')}</h2>
    ${previous.length ? `<button class="all-rounds" data-action="history">${t('全部','All')} ${icon('chevronRight',16)}</button>` : icon('history',19)}</div>
    ${previous.length ? historyRows(previous.slice(0,3)) : `<div class="empty-reports">${icon('flag',22)}
      <div>${t('暂无已核验的往期战报','No verified reports yet')}<small>${t('轮次结算后可查看达标次数和锁仓量','Qualifying intervals and stakes appear after settlement')}</small></div></div>`}</section>`;
  if (details) return `<div class="quest-grid mini-round round-info">${questHeading(t,name,tryIt,true)}${stats}${past}</div>`;
  return `${signedIn?'<div class="welcome-slot" data-welcome></div>':''}<div class="quest-grid tx-quest mini-round">
    ${art}${r.roundId?chart(r):pricePanel(t,r)}${entry(t,r,signedIn)}
    ${heading}${stats}${past}</div>`;
}

// A guide links to existing flows. It cannot grant cards or submit an order.
export function guide(t) {
  const steps = items=>'<ol>'+items.map(([title,note],i)=>
    `<li><span>${i+1}</span><div><strong>${title}</strong><small>${note}</small></div></li>`).join('')+'</ol>';
  return `<section class="start-guide">
    <article class="panel">
      <h2>${icon('cards',24)}${t('如何拿更多 A9 与冲关卡','Get A9 and pass cards')}</h2>
      ${steps([
        [t('新人免费领 20 张 T1','Claim 20 free T1 cards'),t('限量，每人一次。开宝箱也能拿 A9 和卡。','One starter pack per person, while available. Chests include A9 and cards.')],
        [t('同级卡 10 合 1','Fuse 10 cards into 1'),t('用可合成的同级卡升级，单张额度变为 10 倍。','Fuse eligible cards of one tier for 10× the limit per card.')],
        [t('邀请好友开宝箱','Invite friends to open chests'),t('好友绑定邀请后购箱，你按宝箱档位获赠卡。','Get cards when a linked friend buys a chest. The tier sets the gift.')],
      ])}
      <div class="guide-actions"><a class="btn primary" href="#/rewards">${t('领新人卡','Starter cards')}</a>
        <a class="btn" href="#/market">${t('开宝箱','Get chests')}</a></div>
    </article>
    <article class="panel">
      <h2>${icon('trophy',24)}${t('怎么参与 70 亿 A9 奖池','Join the 7B A9 reward pool')}</h2>
      ${steps([
        [t('开轮后，24 小时内锁仓','Stake during the 24h window'),t('选卡，按卡面额度锁入自己的 A9。','Choose cards and stake the matching A9 from your wallet.')],
        [t('冲价 12 小时，点亮至少 8 格','Light up 8 of 12 hours'),t('每小时均价达标亮一格，满 8 格就通关。','Each hour at or above the target average counts. Eight pass the round.')],
        [t('通关后，奖励 20% 可立领','Claim 20% of rewards on a pass'),t('本金可领，剩余 80% 奖励在 14 天内逐步解锁。','Claim your stake. The remaining 80% unlocks over 14 days.')],
      ])}
      <div class="guide-actions"><button class="btn primary" data-practice="start" aria-haspopup="dialog">${icon('play',15)}${t('30 秒试玩','Try 30s')}</button>
        <a class="btn" href="#/team">${t('邀好友赚卡','Invite friends')}</a></div>
    </article>
    <button class="guide-risk" data-action="rules">${icon('shieldAlert',16)}${t('未通关或提前解押会损失部分本金，查看规则与风险','Failing or exiting early costs part of your stake. See risks')}${icon('chevronRight',14)}</button>
  </section>`;
}
