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
export function pricePanel(t, r, phone=false) {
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
  const total=hits!=null ? `<b class="score">${t('累计达标','Hits')} ${hits}</b>`
    : r.state==='OBSERVING' ? `<span>${t('待确认','Pending')}</span>` : '';
  const caption=total ? t('A9 开轮价','A9 opening price') : 'A9';
  const text=r.roundId ? t('开轮价 · 暂无实时报价','Opening price · No live price')
    : preset ? t('首轮参考价 · 暂无实时价格','Round 1 reference · No live price')
    : t('首轮参考价待确认','Round 1 reference pending');
  if(phone) {
    // These are verified round inputs. An opening price is never a live quote.
    const title=r.roundId ? t('A9 目标价','A9 target') : t('首轮参考目标价','Indicative first target');
    return `<div class="phone-goal" style="--digits:${Math.max(10,goal.length)}">
      <span>${icon('target',16)} ${title}</span><strong>${goal}</strong>
      <small>${base==null?text:(r.roundId?t('开轮价','Open'):t('首轮参考价','Reference'))+' '+start+' · '+t('暂无实时报价','No live quote')}</small>
      <small>${total} ${t('12 小时内，至少 8 小时均价达标','8 hourly averages on target in 12 hours')}</small>
    </div>`;
  }
  return `<section class="target-scale${r.roundId?'':' price-wait'}">
    <div class="scale-caption"><b>${caption} <span>/ USD</span></b><span>${t('目标价','Target')}${preset?' <em>+50%</em>':''}</span></div>
    <div class="scale-values${digits>14?' long':''}" style="--digits:${digits}"><strong title="${openPrice}">${start}</strong><i${base==null || target==null?' hidden':''}></i>
      <b title="${targetPrice}">${goal}</b></div>
    <div class="hour-track" aria-hidden="true">${'<i class="hit"></i>'.repeat(filled)}${'<i></i>'.repeat(12-filled)}</div>
    <div class="scale-caption">
      <span>${total || text}</span><b role="img" aria-label="${t('12 小时中至少 8 小时达标即可通关','Meet the target in at least 8 of 12 hours to pass')}">${t('12 小时中至少 8 小时达标','Pass 8 of 12 hours')}</b>
    </div>
  </section>`;
}

function entry(t,r,signedIn) {
  const open=r.roundId && r.state==='STAKING_OPEN';
  const go=(name,attrs)=>`<button class="btn primary" ${attrs}>${name}${icon('arrowRight')}</button>`;
  return !r.roundId && r.skus.length
    ? `<a class="btn primary" href="#/market">${r.skus.some(s=>s.blindRewards)?t('前往秘境商城','Browse realms'):t('前往宝箱商城','Browse chests')}${icon('arrowRight')}</a>`
    : !r.roundId ? go(t('查看规则与风险','Rules and risks'),'data-action="rules"')
    : !signedIn ? go(t('连接钱包','Connect wallet'),'data-connect')+'<small class="connect-note">'+t('仅登录，不扣款，也不会自动锁仓','Sign in only. No payment or automatic stake.')+'</small>'
    : go(open?t('查看冲关卡与锁仓','View cards & stakes'):t('查看锁仓记录','View stakes'),'data-action="my-stakes"');
}

export function questFrame(t,content) {
  // The old view is still mounted during a refresh. Deal only on entry or
  // when replacing the initial skeleton, never on a poll or locale repaint.
  const deal=content && !globalThis.document?.querySelector('#app > .tx-quest:not([data-pending])');
  return `<div class="tx-quest"${content?'':' data-pending role="status" aria-label="'+t('加载冲关','Loading quest')+'"'}>
    <div class="quest-status">${content?.status||''}</div>
    <div class="quest-stage" aria-hidden="true"${deal?' data-deal':''}>
      <div class="halo"></div>${content?.art||''}
    </div>
    <div class="quest-scale">${content?.prices||''}${content?.goal||''}</div>
    ${content?.gift||''}
    <div class="quest-entry">${content?.cta||''}</div>
    <div class="quest-tools">${content?.tools||''}</div>
    <div class="quest-caution">${content?.risk||''}</div>
  </div>`;
}

export function dashboard({t,data:r,fan,roundName,label,clock,historyRows},signedIn,details) {
  const name=r.roundId?roundName(r.roundId):label('NO_ROUND');
  const active=['STAKING_OPEN','OBSERVING'].includes(r.state);
  const more=r.roundId?`data-round="${r.roundId}"`:'data-action="rules"';
  if(!details) return questFrame(t,{
    status:`<strong><i${['FAILED_PERMANENT','TECHNICAL_ABORTED'].includes(r.state)?' class="miss"':''}></i>${name}${r.roundId?' · '+label(r.state):''}${active?` <b id="timer" role="timer">${clock(r)}</b>`:''}</strong>
      <button data-action="expand-price" aria-haspopup="dialog">${icon('chart',16)}${t('行情','Prices')}</button>`,
    art:fan(),prices:pricePanel(t,r),goal:pricePanel(t,r,true),cta:entry(t,r,signedIn),
    gift:`<div class="phone-gift"><a href="#/rewards?view=benefits">${icon('cards',17)}${t('查看新人领卡资格','Check starter cards')}${icon('arrowRight',15)}</a><span>${t('在金库核对','In Vault')}</span></div>`,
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
    ${tile('trophy',t('尚未分配的奖池','Unallocated pool'),a9Markup(r.poolRemainingRaw)+' A9')}
    ${tile('layers',t('本轮锁仓','Staked'),r.roundId?a9Markup(r.totalAcceptedStakeRaw)+' A9':t('开轮后启用','Awaiting round'))}
    ${r.roundId ? tile('target',t('开轮基准价 / 目标价','Open / Target'),usd(r.roundBasePriceUsdE8)+' / '+usd(r.targetPriceUsdE8)):''}
    </section>`;
  const previous = r.rounds.slice(-4,-1).reverse();
  const past = `<section class="panel past"><div class="between"><h2>${t('已结算战报','Past rounds')}</h2>
    ${previous.length ? `<button class="all-rounds" data-action="history">${t('全部','All')} ${icon('chevronRight',16)}</button>` : icon('history',19)}</div>
    ${previous.length ? historyRows(previous) : `<div class="empty-reports">${icon('flag',22)}
      <div>${t('还没有已确认的往期战报','No verified reports yet')}<small>${t('轮次结算后可查看达标次数和锁仓量','Qualifying intervals and stakes appear after settlement')}</small></div></div>`}</section>`;
  return `<div class="quest-grid mini-round round-info">${questHeading(t,name,'',true)}${stats}${past}
    <a class="inline" href="#/round?view=stakes">${t('我的锁仓和待确认订单','Stakes & pending orders')}</a></div>`;
}

export function resources(t) {
  return `<div class="resource-links">${policyLinks(t)}
    <button data-action="about">${t('核对地址','Check addresses')}</button>
    <button data-action="network">${t('数据来源','Data source')}</button></div>`;
}

function steps(items) {
  return '<ol role="list">'+items.map(([title,note],i)=>
    `<li><span>${i+1}</span><div><strong>${title}</strong><small>${note}</small></div></li>`).join('')+'</ol>';
}

// A guide links to existing flows. It cannot grant cards or submit an order.
export function guide(t) {
  return `<section class="start-guide">
    <nav class="segments" aria-label="${t('玩法指南','Guide')}">
      <button id="guide-cards" data-guide="0" aria-pressed="true">${t('拿 A9 与冲关卡','A9 & cards')}</button>
      <button id="guide-pool" data-guide="1" aria-pressed="false">${t('70 亿奖池规则','7B pool rules')}</button></nav>
    <article class="panel" aria-labelledby="guide-cards">
      ${steps([
        [t('新人免费领 20 张 T1','Claim 20 free T1 cards'),t('限量，每人一次。秘境按公示概率发放 A9 和卡。','One pack per person, while available. Realms award A9 and cards at published odds.')],
        [t('合成 · 同级卡 10 合 1','Fuse 10 cards into 1'),t('用 10 张可合成的同级卡，换 1 张高一级的卡。','Fuse eligible cards of one tier for 10× the limit per card.')],
        [t('邀请好友开启秘境','Invite friends to open realms'),t('好友绑定邀请并完成整单后，你按购买数量得卡，送完为止。','Your friend must link your invite. Earn cards per realm after the entire order completes, while supplies last.')],
      ])}
      <div class="guide-actions"><a class="btn primary" href="#/rewards?view=benefits">${t('领新人卡','Starter cards')}</a>
        <a class="btn" href="#/market">${t('开启秘境','Get realms')}</a></div>
    </article>
    <button class="guide-risk" data-action="rules">${icon('shieldAlert',16)}${t('未通关或提前解押会损失本金 · 查看规则','Failing or exiting early costs part of your stake. See risks')}${icon('chevronRight',14)}</button>
    ${resources(t)}
  </section>`;
}

// Build the pool rules on the first switch, then reuse them until close.
export function guidePool(t) {
  return `<article class="panel" aria-labelledby="guide-pool">
      ${steps([
        [t('开轮后，24 小时内锁仓','Stake during the 24h window'),t('选卡，按卡面额度锁入自己的 A9。','Choose cards and stake the matching A9 from your wallet.')],
        [t('12 小时里至少 8 小时达标','Meet the target in 8 of 12 hours'),t('每小时均价达到目标就亮一格。满 8 格通关，不用连续。','Each hourly average that reaches the target earns a mark. Any 8 marks pass.')],
        [t('过关结算后可领 20% 奖金','After a pass, claim 20% of the bonus at settlement'),t('本金也可领。余下 80% 奖金分 14 天逐秒解锁。','Claim your stake too. The other 80% unlocks every second over 14 days.')],
      ])}
      <div class="guide-actions"><a class="btn primary" href="#/market">${t('开启秘境','Get realms')}</a>
        <a class="btn" href="#/team">${t('邀好友赚卡','Invite friends')}</a></div>
    </article>`;
}
