import {icon, policyLinks, questHeading} from '../js/primitives.js';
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

// A frozen launch reference and a target are not an executable quote.
export function pricePanel(t, r) {
  const c=r.config;
  const preset=!r.roundId && String(c?.p0UsdE8)==='116000' && c.targetMultiplierBps===15000 &&
    String(c.estimatedTargetPriceUsdE8)==='174000';
  const base=r.roundId ? r.roundBasePriceUsdE8 : preset ? c.p0UsdE8 : null;
  const target=r.roundId ? r.targetPriceUsdE8 : preset ? c.estimatedTargetPriceUsdE8 : null;
  const quote=value=>value.replace(/0+$/,'').replace(/\.$/,'');
  const openPrice=usd(base), targetPrice=usd(target);
  const start=quote(openPrice),goal=quote(targetPrice);
  // Keep both prices exact. The display size adapts even at eight decimals.
  const digits=Math.max(start.length,goal.length);
  // Only the cumulative count is public. Never imply which hours qualified.
  const n=r.qualifiedCandles;
  const hits=Number.isInteger(n) && n>=0 && n<=12 &&
    ['OBSERVING','SUCCEEDED','FAILED_PERMANENT'].includes(r.state) ? n : null;
  const filled=hits??0;
  const total=hits!=null ? `<b>${t('累计达标','Hits')} ${hits}</b>`
    : r.state==='OBSERVING' ? `<span>${t('待核验','Pending')}</span>` : '';
  const text=r.roundId ? t('开轮基准 · 非实时成交价','Opening reference · No live quote')
    : preset ? t('首轮参考基准 · 待建池后接入实时价','Round 1 reference · Live prices after pool launch')
    : t('首轮参考基准待核验','Round 1 reference pending');
  return `<section class="target-scale${r.roundId?'':' price-wait'}">
    <div class="scale-caption"><b>A9 <span>/ USD</span></b><span>${t('目标价','Target')}${preset?' <em>+50%</em>':''}</span></div>
    <div class="scale-values${digits>14?' long':''}" style="--digits:${digits}"><strong title="${openPrice}">${start}</strong><i${base==null || target==null?' hidden':''}></i>
      <b title="${targetPrice}">${goal}</b></div>
    <div class="scale-goal">
      ${total}<div class="hour-track" aria-hidden="true">${'<i class="hit"></i>'.repeat(filled)}${'<i></i>'.repeat(12-filled)}</div>
      <b role="img" aria-label="${t('12 小时中至少 8 小时达标即可通关','Meet the target in at least 8 of 12 hours to pass')}">${t('通关线','Goal')} 8/12</b>
    </div>
    <div class="scale-note">${text}</div>
  </section>`;
}

function entry(t,r,signedIn) {
  const open=r.roundId && r.state==='STAKING_OPEN';
  const go=(name,attrs)=>`<button class="btn primary" ${attrs}>${name}${icon('arrowRight')}</button>`;
  return !r.roundId && r.skus.length
    ? `<a class="btn primary" href="#/market">${t('前往宝箱商城','Browse chests')}${icon('arrowRight')}</a>`
    : !r.roundId ? go(t('查看规则与风险','Rules and risks'),'data-action="rules"')
    : !signedIn ? go(t('连接钱包','Connect wallet'),'data-connect')
    : go(open?t('查看冲关卡与锁仓','View cards & stakes'):t('查看锁仓票据','View stakes'),'data-action="my-stakes"');
}

// The card backs occlude the two orbits. Keep this purely decorative, even when
// the motion preference changes mid-transition.
const orbit = `<svg class="orbit" viewBox="0 0 400 300" fill="none" focusable="false">
  <g stroke="currentColor" stroke-width=".75">
    <ellipse cx="200" cy="152" rx="205" ry="72" transform="rotate(-26 200 152)" opacity=".25"/>
    <ellipse cx="200" cy="152" rx="209" ry="77" transform="rotate(-26 200 152)" stroke-dasharray="1 6" opacity=".55"/>
    <ellipse cx="200" cy="152" rx="193" ry="80" transform="rotate(24 200 152)" opacity=".13"/>
  </g>
  <g fill="currentColor">
    <circle cx="358" cy="46" r="2.6"/><circle cx="42" cy="258" r="2.6"/>
    <path d="M76 39q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9M363 215q1 6 6 7-5 1-6 7-1-6-6-7 5-1 6-7"/>
  </g>
</svg>`;

export function questFrame(t,content) {
  // The old view is still mounted during a refresh. Deal only on entry or
  // when replacing the initial skeleton, never on a poll or locale repaint.
  const deal=content && !globalThis.document?.querySelector('#app > .tx-quest:not([data-pending])');
  return `<div class="tx-quest"${content?'':' data-pending role="status" aria-label="'+t('加载冲关','Loading quest')+'"'}>
    <div class="quest-status">${content?.status||''}</div>
    <div class="quest-stage" aria-hidden="true"${deal?' data-deal':''}>
      <div class="halo"></div>${content?.art ? orbit+content.art : ''}
    </div>
    <div class="quest-scale">${content?.prices||''}</div>
    <div class="quest-entry">${content?.cta||''}</div>
    <div class="quest-tools">${content?.tools||''}</div>
    <div class="quest-caution">${content?.risk||''}</div>
  </div>`;
}

export function dashboard({t,data:r,fan,roundName,label,clock,historyRows},signedIn,details) {
  const name=r.roundId?roundName(r.roundId):label('NO_ROUND');
  const active=['STAKING_OPEN','OBSERVING'].includes(r.state);
  const more=r.roundId?`data-round="${r.roundId}"`:'data-action="rules"';
  const symbol=active?'live':r.state==='SUCCEEDED'?'check':
    ['FAILED_PERMANENT','TECHNICAL_ABORTED'].includes(r.state)?'shieldAlert':'clock';
  if(!details) return questFrame(t,{
    status:`<strong data-phase="${symbol}">${active?'<i></i>':icon(symbol,17)}
      <span>${name}${r.roundId?` <span>${label(r.state)}</span>`:''}</span>
      ${active?`<b id="timer" role="timer">${clock(r)}</b>`:''}</strong>
      <button data-action="expand-price" aria-haspopup="dialog">${icon('chart',16)}${t('行情','Prices')}</button>`,
    art:fan(),prices:pricePanel(t,r),cta:entry(t,r,signedIn),
    tools:`<button data-action="guide" aria-haspopup="dialog">${icon('help',17)}${t('玩法指南','Guide')}</button>
      <button data-action="round-info" aria-haspopup="dialog">${icon('trophy',17)}${t('本轮详情','Details')}</button>
      <a href="#/team">${icon('team',17)}${t('战队','Squad')}</a>`,
    risk:`<button data-action="rules" aria-haspopup="dialog">${icon('shieldAlert',14)}<span>${t('未通关损失本金 <b>5% / 10%</b> · 提前解押损失 <b>15%</b>','Stake loss · Failure <b>5% / 10%</b> · Early exit <b>15%</b>')}</span>${icon('chevronRight',13)}</button>`
  });
  const tile = (key,title,value) => `<button class="tile" ${more} aria-haspopup="dialog">
    <i class="instrument ${key}" aria-hidden="true"></i>
    <span>${title}${icon('chevronRight',15)}</span>
    <span><strong>${value}</strong></span></button>`;
  const stats = `<section class="quest-facts" aria-label="${t('本轮数据','Round data')}">
    ${tile('trophy',t('未分配奖池','Unallocated pool'),a9Markup(r.poolRemainingRaw)+' A9')}
    ${tile('layers',t('本轮锁仓','Staked'),r.roundId?a9Markup(r.totalAcceptedStakeRaw)+' A9':t('开轮后启用','Awaiting round'))}
    ${r.roundId ? tile('target',t('开轮基准价 / 目标价','Open / Target'),usd(r.roundBasePriceUsdE8)+' / '+usd(r.targetPriceUsdE8)):''}
    </section>`;
  const previous = r.rounds.slice(-4,-1).reverse();
  const past = `<section class="panel past"><div class="between"><h2>${t('往期战报','Past rounds')}</h2>
    ${previous.length ? `<button class="all-rounds" data-action="history">${t('全部','All')} ${icon('chevronRight',16)}</button>` : icon('history',19)}</div>
    ${previous.length ? historyRows(previous) : `<div class="empty-reports">${icon('flag',22)}
      <div>${t('暂无已核验的往期战报','No verified reports yet')}<small>${t('轮次结算后可查看达标次数和锁仓量','Qualifying intervals and stakes appear after settlement')}</small></div></div>`}</section>`;
  return `<div class="quest-grid mini-round round-info">${questHeading(t,name,'',true)}${stats}${past}
    <a class="inline" href="#/round?view=stakes">${t('我的锁仓与待核验订单','Stakes & pending orders')}</a></div>`;
}

export function resources(t) {
  return `<div class="resource-links">${policyLinks(t)}
    <button data-action="about">${t('链上核验','Verify on chain')}</button>
    <button data-action="network">${t('数据来源','Data source')}</button></div>`;
}

function steps(items) {
  return '<ol role="list">'+items.map(([symbol,title,note])=>
    `<li><span>${icon(symbol,19)}</span><div><strong>${title}</strong><small>${note}</small></div></li>`).join('')+'</ol>';
}

// A guide links to existing flows. It cannot grant cards or submit an order.
export function guide(t) {
  return `<section class="start-guide">
    <nav class="segments" aria-label="${t('玩法指南','Guide')}">
      <button id="guide-cards" data-guide="0" aria-pressed="true">${t('拿 A9 与冲关卡','A9 & cards')}</button>
      <button id="guide-pool" data-guide="1" aria-pressed="false">${t('70 亿奖池规则','7B pool rules')}</button></nav>
    <article class="panel" aria-labelledby="guide-cards">
      ${steps([
        ['cards',t('新人免费领 20 张 T1','Claim 20 free T1 cards'),t('限量，每人一次。开宝箱也能拿 A9 和卡。','One pack per person, while available. Chests also include A9 and cards.')],
        ['layers',t('同级卡 10 合 1','Fuse 10 cards into 1'),t('用可合成的同级卡升级，单张额度变为 10 倍。','Fuse eligible cards of one tier for 10× the limit per card.')],
        ['team',t('邀请好友开宝箱','Invite friends to open chests'),t('好友绑定邀请后购箱，你按宝箱档位获赠卡。','Earn cards from linked friends’ chest purchases. Gifts vary by tier.')],
      ])}
      <div class="guide-actions"><a class="btn primary" href="#/rewards?view=benefits">${t('领新人卡','Starter cards')}</a>
        <a class="btn" href="#/market">${t('开宝箱','Get chests')}</a></div>
    </article>
    <button class="guide-risk" data-action="rules">${icon('shieldAlert',16)}${t('未通关或提前解押会损失部分本金，查看规则与风险','Failing or exiting early costs part of your stake. See risks')}${icon('chevronRight',14)}</button>
    ${resources(t)}
  </section>`;
}

// Build the pool rules on the first switch, then reuse them until close.
export function guidePool(t) {
  return `<article class="panel" aria-labelledby="guide-pool">
      ${steps([
        ['clock',t('开轮后，24 小时内锁仓','Stake during the 24h window'),t('选卡，按卡面额度锁入自己的 A9。','Choose cards and stake the matching A9 from your wallet.')],
        ['chart',t('冲价 12 小时，点亮至少 8 格','Light up 8 of 12 hours'),t('每小时均价达标亮一格，满 8 格就通关。','Each hour at or above the target average counts. Eight pass the round.')],
        ['trophy',t('通关后，奖励 20% 可立领','Claim 20% of rewards on a pass'),t('本金可领，剩余 80% 奖励在 14 天内逐步解锁。','Claim your stake. The remaining 80% unlocks over 14 days.')],
      ])}
      <div class="guide-actions"><a class="btn primary" href="#/market">${t('开宝箱','Get chests')}</a>
        <a class="btn" href="#/team">${t('邀好友赚卡','Invite friends')}</a></div>
    </article>`;
}
