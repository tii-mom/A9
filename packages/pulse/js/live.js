import {installPlan,planView,syncFirst} from './first-controls.js';
import {openReminder} from './preparation-ui.js';
import {experience} from './experience.js';
import './route-metadata.js';
import {installFinish} from '../transactions/visual/finish.js';
import {installGuide} from './install.js';
import {loadPublicData,samePublicRows,takeRetryDeadline} from './public-data.js';
import {a9Line, a9Markup, scale, usd} from './money.js';
import {bindSheet, captureNavigation, enterView, cardFace, icon, paperLink, paperPath, policyLinks, questHeading, ticketArt} from './primitives.js';
import {roundGuide} from './round-guide.js';
import {bindBoxTabs} from './box-offer.js';
import {market, periodOverview, chestDetail, updateTrade} from './live-market.js';

if (__A9_TRANSACTION_UI__) installFinish();
const app = document.querySelector('#app');
const header = document.querySelector('#header');
const modal = document.querySelector('#modal');
const root = document.documentElement;
const network = __A9_NETWORK__;
root.dataset.surface = __A9_SURFACE__;
if (location.search) {
  const preferences = new URLSearchParams(location.search);
  if (preferences.get('lang') === 'en') root.lang = 'en';
  if (preferences.get('theme') === 'light') root.dataset.theme = 'light';
}
const route = (hash = location.hash) => globalThis.__A9_ROUTE_METADATA__.matchRouteMeta(
  !hash.startsWith('#/') && experience?.launchHash ? experience.launchHash : hash);
const t = (zh,en) => root.lang === 'en' ? en : zh;
const roundName = id => t(`第 ${id} 轮`,`Round ${id}`);
const label = state => ({
  STAKING_OPEN:t('锁仓期','Staking'), OBSERVING:t('冲价期','Price challenge'),
  UNOPENED:t('未开放','Pending'), SUCCEEDED:t('已通关','Passed'),
  FAILED_PERMANENT:t('未通关','Failed'), TECHNICAL_ABORTED:t('技术中止','Aborted'),
  NO_ROUND:t('等待开轮','Pending')
})[state];
const date = ms => ms ? new Date(ms + 28800000).toISOString().slice(0,19).replace('T',' ') : '—';
const row = (name,value) => `<div class="bill-row"><span>${name}</span><strong>${value}</strong></div>`;
const navItems = [
  ['round','flag',()=>t('冲关','Quest')],['rewards','vault',()=>t('金库','Vault')],['market','bag',()=>t('市场','Market')]
];
let data, error, pending, nextRead, refreshAt, expiry, received;
// Only the read-only Squad is static. The transaction surface needs live referral drops.
const staticTeam = match => !__A9_TRANSACTION_UI__ && (match || route()).route.tab === 'team';
let onTeam = staticTeam(), disconnected = false;
let chartMode = 'qualified';
let retries = 0, retryUntil = 0, expiresAt = 0, retrying = false;
const isAborted = r => r.state === 'TECHNICAL_ABORTED';
const refundNote = () => t('有效本金可申请全额退回。','You can claim a full refund of eligible principal.');
const isActive = r => ['STAKING_OPEN','OBSERVING','UNOPENED'].includes(r.state);
const now = () => data.serverTime + performance.now() - received;

let headerStyle, walletMarkup;
function head(tab) {
  const selected = navItems.findIndex(item => item[0] === tab);
  const name = selected < 0 ? t('战队','Squad') : navItems[selected][2]();
  const index = Math.max(0,selected);
  const theme = root.dataset.theme === 'dark' ? 'sun' : 'moon';
  const style = root.lang + '/' + theme;
  const account = __A9_TRANSACTION_UI__ ? experience.account(t) : null;
  // Keep the brand, links and their keyboard focus. A wallet button may have
  // changed independently during sign-in. Always source it from the current session.
  if (headerStyle === style) {
    const nav = header.querySelector('nav');
    const link = nav.children[index];
    if (!link.hasAttribute('aria-current')) {
      nav.querySelector('[aria-current]')?.removeAttribute('aria-current');
      link.setAttribute('aria-current','page');
      nav.style.setProperty('--active',index);
    }
    if (__A9_TRANSACTION_UI__) {
      const button = header.querySelector('[data-wallet]');
      // Only the short label is rendered. Clicks read the current session
      // through the header. Keep keyboard focus on unchanged controls,
      // but replace a changed account or a transient login state.
      if (account !== walletMarkup || button.hasAttribute('aria-busy')) {
        button.outerHTML = account;
        walletMarkup = account;
      }
    }
    return name;
  }
  document.querySelector('meta[name="theme-color"]').content = theme === 'sun' ? '#03090c' : '#f4f7f4';
  const net = __A9_NETWORK__ === 'testnet' ? t('测试网 · ','Testnet · ') : '';
  header.innerHTML = `<div class="top container">
    <div class="brand-row"><a class="brand" href="#/round" aria-label="A9"><img crossorigin src="mark.svg" alt="A9" width="44" height="44"></a>${paperLink(t)}</div>
    <nav style="--active:${index}" aria-label="${t('主导航','Main')}">${navItems.map(([id,key,title],i)=>
      `<a href="#/${id}" ${index === i ? 'aria-current="page"' : ''}>${icon(key,19)} ${title()}</a>`).join('')}</nav>
    <div class="tools">
      <button data-action="language" class="locale" aria-label="${t('Switch to English','切换中文')} ${t('EN','中')}">${icon('globe',18)}${t('EN','中')}</button>
      <button data-action="theme" class="circle" aria-label="${t('切换主题','Change theme')}">${icon(theme,19)}</button>
      ${__A9_TRANSACTION_UI__ ? account : `<button data-action="network" class="account">${net}${t('只读','Read only')}</button>`}
    </div></div>`;
  headerStyle = style;
  if (__A9_TRANSACTION_UI__) walletMarkup = account;
  return name;
}

const clockEnd = r => r.state === 'STAKING_OPEN' ? r.stakeCloseAt : r.state === 'OBSERVING' ? r.observationEndAt : null;
function clock(r,at = now()) {
  const end = clockEnd(r);
  if (!end) return '—';
  const secs = Math.max(0,Math.ceil((end - at) / 1000));
  if (secs === 0) return t('待确认','Pending');
  return [Math.floor(secs / 3600),Math.floor(secs / 60) % 60,secs % 60].map(v=>String(v).padStart(2,'0')).join(':');
}

function fan() {
  const cards = __A9_TRANSACTION_UI__
    ? cardFace('T1',null,'back')+cardFace('T3',null,'back')+cardFace('T2',null,'front')
    : [['T1',100n],['T3',10000n],['T2',1000n]].map(([tier,n])=>cardFace(tier,n*scale)).join('');
  return `<div class="fan" aria-hidden="true">${cards}</div>`;
}

function publicTicket(r) {
  const active = r.state === 'STAKING_OPEN' || r.state === 'OBSERVING';
  const caption = r.state === 'STAKING_OPEN' ? t('锁仓剩余','Staking ends in') : t('冲价剩余','Time left');
  const open=t('开轮基准价','Opening price');
  const action=`data-round="${r.roundId}"`;
  const figures = [
    [t('本轮锁仓','Staked'),a9Markup(r.totalAcceptedStakeRaw)],
    [t('未分配奖池','Unallocated pool'),a9Markup(data.poolRemainingRaw)]
  ];
  return `<section class="participate public-ticket">
    ${ticketArt(roundName(r.roundId),label(r.state),active ? caption : '',active ? clock(r) : '',action,fan())}
    <button class="price-pair" ${action} aria-haspopup="dialog">
      <span>${open}<b>${usd(r.roundBasePriceUsdE8)}</b></span>${icon('arrowRight',16)}
      <span>${t('目标价','Target price')}<b>${usd(r.targetPriceUsdE8)}</b></span>
    </button>
    <button class="round-summary" ${action} aria-haspopup="dialog">
      ${icon('layers',17)}${t('查看本轮锁仓和奖池','View stakes and pool')}${icon('chevronRight',16)}
    </button>
    <div class="quest-facts">${figures.map(([title,value])=>
      `<button class="tile" ${action} aria-haspopup="dialog"><span>${title}</span><span><strong>${value}</strong> A9</span></button>`
    ).join('')}</div>
    ${publicRules()}
  </section>`;
}

function publicRules(){
  return `<div class="public-rules">
    <p>${__A9_TRANSACTION_UI__ ? t('自备等额 A9，另备 GRAM','Match the stake in A9 and allow GRAM for fees.') : t('暂未开放 · 自备等额 A9，另备 GRAM','Closed · Match the stake in A9 and allow GRAM for fees.')}</p>
    <button class="btn primary" data-action="rules" aria-haspopup="dialog">${t('查看规则与风险','Rules and risks')} ${icon('arrowRight',18)}</button>
    <div class="entry-risk"><small>${t('未通关损失本金 <b>5% 或 10%</b> · 提前解押损失 <b>15%</b>','Principal loss · Failure <b>5% or 10%</b> · Early exit <b>15%</b>')}</small></div>
  </div>`;
}

// Only aggregate counts are public. Do not infer hourly order or draw artificial price points.
function chart(r) {
  const counts = chartMode === 'qualified';
  const rounds = data.rounds.slice(-6);
  const max = counts ? 12n : rounds.reduce((a,b)=>a > b.totalAcceptedStakeRaw ? a : b.totalAcceptedStakeRaw,1n);
  const value = item => counts ? item.qualifiedCandles : item.totalAcceptedStakeRaw;
  const formatted = item => value(item) == null ? '—' : counts ? String(value(item)) : a9Markup(value(item));
  const aborted = counts && isAborted(r);
  const waiting = counts && r.qualifiedCandles == null;
  const phase = r.state === 'STAKING_OPEN' ? t('等待冲价','Awaiting challenge') : t('达标次数待确认','Results pending');
  const figure = aborted
    ? `<b>${label(r.state)}</b><small>${refundNote()}</small>`
    : waiting
    ? `<b>${t('12 段中至少 8 段','8 of 12 needed')}</b><small>${t('均价达到目标价','with averages at or above target')}</small>`
    : `${formatted(r)} <small>${counts ? '/ 12' : 'A9'}</small>`;
  return `<section class="chart panel public-chart">
    ${__A9_TRANSACTION_UI__ ? experience.priceStatus(t,r) : ''}
    <div class="between"><h2>${aborted ? t('成绩不适用','Score N/A') : waiting ? phase : counts ? t('达标次数','Qualifying intervals') : t('各轮锁仓','Stake by round')}</h2>
    <div class="ranges">${[['qualified',t('达标','Hits')],['stake',t('锁仓','Stake')]].map(([mode,text])=>
      `<button data-chart="${mode}" aria-pressed="${chartMode === mode}">${text}</button>`).join('')}</div></div>
    <button class="public-figure${waiting?' threshold':''}" data-round="${r.roundId}">${figure}${counts&&!waiting?`<small class="goal">${t('至少 8 段达标，冲价结束后结算','8 required · Settled after the challenge')}</small>`:''}</button>
    <div class="public-bars${counts?' counts':''}">${rounds.map(item => {
      const v = value(item);
      const pct = v == null ? 0 : Number(BigInt(v)*10000n/max)/100;
      const [compact,exact]=counts ? [] : a9Line(v);
      const detail = counts && isAborted(item) ? label(item.state) : v == null ? t('待确认','Pending') : counts ? v+' / 12' : compact;
      return `<button data-round="${item.roundId}" ${exact?'title="'+exact+'"':''} aria-label="${roundName(item.roundId)} · ${detail}">
        <i style="--height:${pct}%" class="${v == null ? 'unknown' : counts && v < 8 ? 'below' : ''}"><b>${counts ? formatted(item) : ''}</b></i>
        <span>#${item.roundId}</span></button>`;
    }).join('')}</div></section>`;
}

function historyRows(items) {
  return items.map(item=>`<button class="history-item public-row" data-round="${item.roundId}">
    <span>${roundName(item.roundId)}</span><span>${label(item.state)}</span>
    <b>${isAborted(item) ? t('不适用','N/A') : `${item.qualifiedCandles ?? '—'}<span> / 12</span>`}</b>${icon('chevronRight',16)}</button>`).join('') ||
    `<p>${t('还没有已确认的往期数据','No verified history available')}</p>`;
}

function participation(loading=false) {
  return `<section class="participate public-ticket">
    <div class="quest-art ticket-hero waiting-art"><h2>${t('通关解锁 A9','Unlock A9')}</h2>${fan()}</div>
    ${loading?'<div class="ticket-reserve" aria-hidden="true"></div>':''}
    ${publicRules()}
  </section>`;
}

function quest(details=false) {
  // Both transaction clients provide the dashboard on every route, even
  // before login. Public builds retain the separate read-only views.
  return __A9_TRANSACTION_UI__
    ? experience.dashboard({t,data,fan,roundName,label,clock,historyRows},details)
    : publicQuest(data);
}

function publicQuest(r) {
  if (!r.roundId) return questNotice(t('等待开轮','Waiting for a round'),
    t('开轮后显示锁仓信息。','Staking details appear when the round opens.'),true);
  const previous = r.rounds.slice(-4,-1).reverse();
  return `${questHeading(t,roundName(r.roundId))}
    <div class="quest-grid public-grid">
    ${publicTicket(r)}${chart(r)}
    <section class="panel past"><div class="between"><h2>${t('往期战报','Past rounds')}</h2>
      <button class="arrow" data-action="history" aria-label="${t('全部往期战报','All past rounds')}">${icon('upRight')}</button></div>
      ${historyRows(previous)}</section>
    </div>`;
}

function duration(seconds) {
  if (seconds % 3600 === 0) return seconds/3600 + t(' 小时',' h');
  if (seconds % 60 === 0) return seconds/60 + t(' 分钟',' min');
  return seconds + t(' 秒',' s');
}

function testPeriods() {
  if (!data?.timing) return t('测试网周期待确认。下方为正式规则。','Testnet timing is unverified. Standard rules follow.');
  const {stakeSeconds, earlySeconds, observationSeconds, vestingSeconds} = data.timing;
  return `<b>${roundName(data.roundId)} · ${t('测试网','Testnet')}</b>
    ${t(`锁仓 ${duration(stakeSeconds)}，冲价 ${duration(observationSeconds)}。开轮后不足 ${duration(earlySeconds)} 入账，未通关损失 5%；刚好满 ${duration(earlySeconds)} 起入账，损失 10%。通关后剩余 80% 奖金分 ${duration(vestingSeconds)} 解锁。`,
        `Staking lasts ${duration(stakeSeconds)}, followed by a ${duration(observationSeconds)} challenge. Failure costs 5% if principal is credited less than ${duration(earlySeconds)} after opening, and 10% if credited at ${duration(earlySeconds)} or later. On a pass, the remaining 80% unlocks over ${duration(vestingSeconds)}.`)}`;
}
const periods = () => __A9_NETWORK__ === 'testnet' ? `<aside class="test-periods">${testPeriods()}</aside>
  <h3 class="standard-label">${t('正式规则','Standard rules')}</h3>` : '';

function rules() {
  return `<div class="public-copy">${periods()}
    ${roundGuide(t,row)}
    <details><summary>${t('奖金与结算','Rewards and settlement')}</summary>
    <p>${t('奖金取决于锁仓占比和本轮上限。小时均价在链下计算，规则管理方提交达标次数，合约自动结算。','Rewards depend on your stake share and the round cap. Hourly averages are calculated off-chain. The contract settles using the qualifying hours reported by the rules administrator.')}</p></details>
    <a class="btn wide" href="${paperPath(t)}">${t('阅读绿皮书','Read the Greenpaper')} ${icon('upRight',16)}</a></div>`;
}

function vault() {
  return `<div class="page-head"><h1>${t('我的金库','My vault')}</h1></div>
    <div class="vault vault-preview">
      <section class="panel funds">
        <h2>${t('金库仅供预览','Vault preview')}</h2>
        <p>${t('暂不能查询余额或领取 A9。','Balances and claims are unavailable here.')}</p>
      </section>
      <section class="panel claim-guide"><h2>${t('通关后怎么领？','How do I claim?')}</h2>
        ${periods()}
        <div class="unlock-split" aria-hidden="true"><span>20%</span><span>80%</span></div>
        ${row(t('结算后可申请','At settlement'),t('本金 + 20% 个人奖金','Principal + 20% of your reward'))}
        ${row(t('14 天逐秒解锁','Over 14 days'),t('其余 80% 奖金','Remaining 80%, every second'))}
        <p>${t('图中仅含奖金，按本轮预算和锁仓占比分配。通关结算后可一并领取本金，到账请查钱包。','The chart shows rewards only, based on your stake share and the round budget. Claim your principal too after a pass. Check your wallet for receipt.')}</p>
        <button class="btn" data-action="rules">${t('查看规则与风险','Rules and risks')} ${icon('upRight',16)}</button>
      </section>
    </div>`;
}

function prepFacts(){
  const rows = [
    [t('周期','Timing'), t('锁仓 24 小时，随后冲价 12 小时（12 段，每段 1 小时）。','24 h staking, then a 12 h challenge in 12 one-hour intervals.')],
    [t('通关门槛','Pass mark'), t('12 段中至少 8 段均价达到目标价。','8 of 12 intervals at or above target.')],
    [t('奖励','Rewards'), t('通关后可申请本金与 20% 奖金，其余 80% 分 14 天逐秒解锁。','Claim principal and 20% of the reward; the remaining 80% unlocks over 14 days.')],
    [t('未通关','Failure'), t('开轮后不足 6 小时入账损失 5%，刚好满 6 小时及之后入账损失 10%；锁仓期内提前解押损失 15%。','Principal credited less than 6 hours after the round opens loses 5%; credited at hour 6 or later loses 10%. Early exit during staking loses 15%.')],
  ];
  return `<dl class="prep-facts">${rows.map(([name,value])=>`<div><dt>${name}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}

function questNotice(title,details,empty=false,prep=false) {
  const actions = prep
    ? `<button class="btn primary" data-action="refresh">${t('重试','Retry')}</button>
       <button class="btn" data-action="rules">${t('查看规则与风险','Rules and risks')}</button>
       <a class="btn" href="${paperPath(t)}">${t('阅读绿皮书','Read the Greenpaper')} ${icon('upRight',16)}</a>`
    : `<button class="btn primary" data-action="refresh">${empty ? t('刷新','Refresh') : t('重试','Retry')}</button>`;
  return `<div class="quest-heading"><h1>${title}</h1><a href="#/team">${icon('team',18)}${t('战队','Squad')}</a></div>
    <div class="quest-grid quest-notice"><section class="panel public-info" role="status">
      <p>${details}</p>${prep ? prepFacts() : ''}<div class="notice-actions">${actions}</div>
    </section>${participation()}</div>`;
}

function squad() {
  return `<section class="panel public-info public-squad">
    <h1>${t('战队','Squad')}</h1>
    <p>${t('当前仅供查看，暂不能查询成员、邀请和卡片奖励记录。','Member lists, referrals and card rewards are private and unavailable in read-only mode.')}</p>
    <h2>${t('邀请何时生效？','When does an invite count?')}</h2>
    <p>${t('以合约确认锁仓到账的时间为准。此前或同一秒已绑定邀请人，本笔才计入。之后绑定，从下一笔有效锁仓起计算，不补发历史奖励。','The contract’s stake receipt sets the cutoff. An invite must be linked before or in the same second as the receipt. Later links count from the next eligible stake. Past rewards are not credited retroactively.')}</p>
    <h2>${t('通关后奖励到哪里？','Where do rewards go?')}</h2>
    <p>${t('符合条件的邀请奖励以冲关卡发到邀请人的金库，受发卡额度限制。空投单独核算。','Eligible referral rewards are Quest Cards in the inviter’s vault, subject to issuance limits. Airdrops are calculated separately.')}</p>
    <a class="btn" href="#/round">${icon('arrowLeft',17)}${t('返回冲关','Back to Quest')}</a>
  </section>`;
}

function message(title,details,retry=false) {
  return `<section class="panel public-info" role="status"><h1>${title}</h1><p>${details}</p>
    ${retry ? `<button class="btn primary" data-action="refresh">${t('重试','Retry')}</button>
        <button class="btn" data-action="rules">${t('查看规则与风险','Rules and risks')}</button>`
      : `<a class="btn" href="#/round">${icon('arrowLeft',17)}${t('返回冲关','Back to Quest')}</a>`}</section>`;
}

const syncing = () => t('正在同步链上数据，请稍候','Syncing on-chain data. Please wait.');
function errorView(code) {
  if (code === 'SERVICE_NOT_READY' || code === 'RATE_LIMITED') return {prep:true, title:syncing(),
    details:t('正在重试。规则、风险和绿皮书仍可查看。','Retrying. Rules, risks and the Greenpaper are still available.')};
  if (code === 'OFFLINE') return {title:t('网络已断开','You are offline'),
    details:t('联网后自动刷新。','Refreshes on reconnect.')};
  if (code === 'TIMEOUT') return {title:t('读取超时','Read timed out'),
    details:t('服务未响应，稍后重试。','No response. Try again shortly.')};
  if (code === 'NETWORK_MISMATCH' || code === 'PROTOCOL_MISMATCH') return {title:t('数据与规则不符','Data does not match the rules'),
    details:t('数据与规则不符，已隐藏。请稍后重试。','Data conflicts with the rules and is hidden. Try again later.')};
  if (code === 'STALE_ROUND' || code === 'STALE_CONFIG') return {prep:true, title:location.hash.startsWith('#/market')?t('市场报价已过期','Quotes expired'):t('本轮数据已过期','Round data expired'),
    details:location.hash.startsWith('#/market')?t('报价已过期，正在刷新挂单。','Quotes expired. Updating listings.'):t('数据已过期，正在核对本轮结果。','Data expired. Checking this round.')};
  if (code === 'ROUND_MISMATCH') return {title:t('轮次正在切换','Round changing'),
    details:t('轮次正在同步，请稍后重试。','The round is changing. Please retry.')};
  return {title:t('服务暂不可用','Service unavailable'),
    details:t('数据暂不可用，恢复后自动刷新。','Data unavailable. Refreshes on recovery.')};
}

const marketQuery = ({route,query}) => route.path === '/market/history' ? {tab:'trade',view:'orders'} : query;
function body(match) {
  const {route:r} = match;
  if (__A9_TRANSACTION_UI__ && ['/rewards','/profile','/settings','/records'].includes(r.path)) return experience.vault(t);
  if (r.path === '/rules') return `<section class="panel public-info"><h1>${t('玩法规则','Rules')}</h1>${rules()}</section>`;
  if (r.tab === 'team') return __A9_TRANSACTION_UI__ ? experience.team(t) : squad();
  if (!__A9_TRANSACTION_UI__ && r.path === '/rewards') return vault();
  if (r.path === '/404') return message(t('找不到页面','Page not found'),t('请从冲关页重新进入。','Open Quest to continue.'));
  if (r.path !== '/round' && r.tab !== 'market') return message(t('仅限查看','Read only'),t('当前未开放钱包登录，不能查看个人记录、提交订单或签名。','Wallet login, personal records, orders and signing are unavailable.'));
  if (error) {
    const view = errorView(error);
    return r.path === '/round' ? questNotice(view.title,view.details,false,view.prep) : message(view.title,view.details,true);
  }
  if (!data && r.path === '/round') return __A9_TRANSACTION_UI__ ? experience.questFrame(t) :
    `${questHeading(t,'')}<div class="quest-grid public-grid" data-pending>${participation(true)}</div>`;
  if (!data) return `<div class="loading" role="status" aria-label="${t('读取中','Loading')}"><i></i><i></i><i></i></div>`;
  if (r.tab === 'market') return market(data,t,marketQuery(match),experience);
  if (__A9_TRANSACTION_UI__ && ['edit','saved'].includes(planView(data,match)))
    return '<section data-plan-view></section>';
  return quest();
}

function showReadStatus() {
  app.querySelector('[data-read-retry]')?.remove();
  if (!retrying || !data) return;
  const r = route().route;
  if (r.path !== '/round' && r.tab !== 'market') return;
  const hint = document.createElement('p');
  hint.className = 'live-note';
  hint.dataset.readRetry = '';
  hint.setAttribute('role','status');
  hint.textContent = syncing()+t('。正在重试，当前显示上次确认的数据。',' Retrying. Showing the last verified data.');
  app.prepend(hint);
}

let suspendedPlan, verifyTarget, offlineFirst;
let paintedHash, sheetReturn, sheetActive = false;
function render(repaint = false, match = route(), previous) {
  // The empty Quest skeleton has no draft or focus target. Reading scrollY
  // here would force a layout of the placeholder just before replacing it.
  const skeleton = __A9_TRANSACTION_UI__ && app.firstElementChild?.matches('.tx-quest[data-pending]');
  // Only a verified poll can reuse the Quest. Totals and history are read
  // from the new snapshot when Details opens. A new price, score, round,
  // session, locale or route still renders normally. Leave stake forms and
  // the open sheet's focus restoration path alone.
  const keepQuest = __A9_TRANSACTION_UI__ && previous?.roundId && !modal.open && paintedHash === location.hash &&
    match.route.path === '/round' && match.query.view !== 'stakes' &&
    app.firstElementChild?.matches('.tx-quest:not([data-pending])') &&
    previous.roundId === data.roundId && previous.state === data.state &&
    (data.roundId!==1 || transactionView(previous)===transactionView(data)) &&
    previous.roundBasePriceUsdE8 === data.roundBasePriceUsdE8 &&
    previous.targetPriceUsdE8 === data.targetPriceUsdE8 && previous.qualifiedCandles === data.qualifiedCandles;
  const preserve = repaint === true && paintedHash === location.hash && !skeleton && !keepQuest;
  const restorePlan = __A9_TRANSACTION_UI__ && match.query.plan==='edit' ?
    (preserve && experience.plans.capturePlan(app)) || (suspendedPlan?.hash===location.hash && suspendedPlan.draft) : null;
  if(__A9_TRANSACTION_UI__ && (suspendedPlan?.hash!==location.hash || data && !experience.suspended?.()))
    suspendedPlan=null;
  const restore = preserve && experience ? experience.captureDraft(app) : undefined;
  const top = preserve && scrollY;
  paintedHash = location.hash;
  const focused = document.activeElement?.closest('nav a');
  const name = head(match.route.tab);
  const netSuffix = __A9_NETWORK__ === 'testnet' ? t(' · 测试网',' · Testnet') : '';
  const site = t('价格解锁\u00a0\u00a0冲关A9','Price Unlock · A9 Quest');
  const title = (match.route.tab === 'round' ? site : name+' · '+site) + netSuffix;
  if (document.title !== title) document.title = title;
  // Retain the already decoded art and the focused rules button during the first public read.
  const pendingRules = !__A9_TRANSACTION_UI__ && data?.roundId && app.querySelector('[data-pending] .public-rules');
  const pendingFan = pendingRules && app.querySelector('[data-pending] .fan');
  const restoreFocus = pendingRules && pendingRules.contains(document.activeElement);
  const reuseTrade = __A9_TRANSACTION_UI__ && data && !error && match.route.tab === 'market' && updateTrade(app,t,marketQuery(match));
  // The initial HTML already includes questFrame. Keep its animation and
  // nodes while the public read is pending, including on a locale change.
  if (skeleton && !error && !data && match.route.path === '/round') {
    app.firstElementChild.setAttribute('aria-label',t('加载冲关','Loading quest'));
  } else if (!reuseTrade && !keepQuest) {
    app.innerHTML = body(match);
    if (sheetReturn) sheetReturn.replaced = true;
  }
  experience?.mount({app,match,t,data,render,restore,openChest,reuseTrade});
  if(__A9_TRANSACTION_UI__ && offlineFirst && error==='OFFLINE' && match.route.path==='/round') {
    const target=app.querySelector('.public-info');
    if(target) experience.plans.offlinePlan(offlineFirst).then(html=>{
      if(html && target.isConnected && error==='OFFLINE') target.insertAdjacentHTML('beforeend',html);
    }).catch(()=>{ /* A restricted browser may block even local reads. */ });
  }
  if(__A9_TRANSACTION_UI__ && !keepQuest)
    installPlan({app,match,data,t,experience,surface:__A9_SURFACE__,show,restorePlan,tickClock});
  tickClock();
  if (preserve && document.activeElement === document.body) window.scrollTo(0,top);
  showReadStatus();
  if (focused && !focused.isConnected) {
    const group = focused.parentElement.className;
    const links = group ? app.querySelectorAll('nav a') : header.querySelectorAll('nav a');
    [...links].find(link=>link.href===focused.href)?.focus({preventScroll:true});
  }
  if (!__A9_TRANSACTION_UI__ && pendingRules) {
    app.querySelector('.public-rules')?.replaceWith(pendingRules);
    if (pendingFan) app.querySelector(".ticket-hero .fan")?.replaceWith(pendingFan);
    if (restoreFocus) pendingRules.querySelector('button').focus({preventScroll:true});
  }
}

const resetSheet = bindSheet(modal,()=>modal.close());
modal.addEventListener('close',()=>{
  // A queued close can arrive after another sheet has opened.
  if (modal.open) return;
  const target = sheetReturn;
  sheetReturn = null;
  sheetActive = false;
  resetSheet();
  modal.replaceChildren();
  // Let native focus restoration and any later focus choice win.
  if (target?.replaced && target.hash === location.hash && !document.hidden &&
      document.activeElement === document.body && !document.querySelector('dialog[open]')) {
    app.querySelector(target.selector)?.focus({preventScroll:true});
  }
});
function show(title,html,back='',opener) {
  if (!modal.open) {
    // Polls can replace the opener. Retain only its location, including
    // when the guide opens another page inside this same dialog.
    const section = opener === document.activeElement && app.contains(opener) &&
      ['.quest-tools','.quest-caution','.quest-entry','.participate','.quest-heading','.claim-guide','.public-info']
        .find(selector=>opener.closest(selector));
    sheetReturn = section && {hash:location.hash, selector:section+' [data-action='+opener.dataset.action+']'};
  }
  // Skip the synchronous animation query on a fresh sheet. Reset when
  // replacing a sheet, even before its queued close event has run.
  if (sheetActive) resetSheet();
  sheetActive = true;
  modal.innerHTML = `<div class="sheet"><div class="sheet-head">
    ${back ? `<button class="circle return" data-action="history" data-restore="${back}" aria-label="${t('返回往期战报','Back to past rounds')}">${icon('arrowLeft',19)}</button>` : ''}
    <h2 id="modal-title">${title}</h2>
    <button class="circle" data-action="close" aria-label="${t('关闭','Close')}">${icon('x')}</button></div>${html}</div>`;
  if (!modal.open) modal.showModal();
  modal.scrollTop = 0;
  // Native showModal normally focuses the first button already. Keep the
  // fallback for replacing an open sheet and engines with different focus rules.
  const first = modal.querySelector('button');
  if (document.activeElement !== first) first.focus({preventScroll:true});
}

function score(r) {
  if (isAborted(r)) return `<section class="public-score pending">
    <div class="between"><b>${label(r.state)}</b><span>${t('达标成绩不适用','Score not applicable')}</span></div>
    <p>${refundNote()}</p></section>`;
  const n = r.qualifiedCandles;
  const pending = n == null;
  const text = pending ? t('达标次数待确认','Results pending')
    : n < 8 ? t(`距门槛差 ${8-n} 段`,`${8-n} short of target`)
    : n === 8 ? t('刚好达到门槛','Target met') : t(`超过门槛 ${n-8} 段`,`${n-8} above target`);
  return `<section class="public-score ${pending?'pending':n>=8?'reached':'short'}">
    <div class="between"><span>${t('累计达标','Qualifying intervals')}</span><b>${label(r.state)}</b></div>
    <strong>${pending?'—':n} <small>/ 12</small></strong>
    <div class="score-track" aria-hidden="true">${pending?'':`<i style="width:${n*100/12}%"></i>`}</div>
    <div class="between"><span>${text}</span><span>${t('门槛 8 段','Target 8')}</span></div></section>`;
}

function report(r,fromList) {
  const events = [[t('锁仓开始','Staking opens'),r.stakeOpenAt]];
  if (isAborted(r)) {
    events.push([t('中止时间','Aborted at'),r.settledAt]);
  } else {
    events.push([t('锁仓结束','Staking closes'),r.stakeCloseAt],
      [t('冲价结束','Challenge ends'),r.observationEndAt],
      [t('结算','Settlement'),r.settledAt]);
  }
  const at = now();
  show(roundName(r.roundId) + ' · ' + t('战报','Report'),
    score(r) + '<div class="round-ledger">' +
    row(t('本轮锁仓','Staked'),a9Markup(r.totalAcceptedStakeRaw)+' A9') +
    (r === data ? row(t('未分配奖池','Unallocated pool'),a9Markup(data.poolRemainingRaw)+' A9') : '') +
    row(t('目标价','Target price'),usd(r.targetPriceUsdE8)) +
    row(t('开轮基准价','Opening price'),usd(r.roundBasePriceUsdE8)) +
    `</div><section class="round-times"><h3 class="between">${t('轮次时间线','Timeline')}<small>UTC+8</small></h3>
    ${events.map(([name,ms])=>`<div class="between${ms && ms<=at?' elapsed':''}"><span>${name}</span><b>${date(ms)}</b></div>`).join('')}</section>
    <p class="live-note">${t('开轮价仅供参考，暂无实时行情。','Opening price only. No live quote.')}</p>`,fromList ? r.roundId : '');
  experience?.teamReturn(modal.querySelector('.sheet'));
}

// A launch or login return can only open this read-only detail sheet.
function openChest(id,recover=false,quantity) {
  if (!recover && data?.config?.chestMall?.cardEditions) return;
  const sku = data?.skus.find(s=>s.skuId === id) || (recover && data?.legacySkus?.find(s=>s.skuId===id));
  if (!sku) return;
  show(t(sku.zh,sku.en),experience?.detail(sku,data.config) ?? chestDetail(sku,t,(experience || sku.blindRewards) && data.config));
  experience?.chest({sku,t,modal,data,render,quantity});
  bindBoxTabs(modal);
}

document.addEventListener('click',e=>{
  const button = e.target.closest('button');
  if (!button) return;
  const {action,chart:mode,round,chest,restore} = button.dataset;
  if (__A9_TRANSACTION_UI__ && action === 'plan-reminder' && data?.first) {
    const wallet=experience.owner(), hash=location.hash;
    void openReminder({t,show,button,data,modal,current:()=>!document.hidden && hash===location.hash &&
      wallet===experience.owner() && !!data?.first && button.isConnected});
    return;
  }
  if (__A9_TRANSACTION_UI__ && action === 'about') {
    show(t('核对 A9 信息','Safety & verification'),experience.about(t,data?.config,true));
    experience.supplyPanel(modal.querySelector('.verify-project'),t);
    return;
  }
  if (__A9_TRANSACTION_UI__ && action === 'guide') return show(t('玩法指南','Guide'),experience.guide(t,data?.config),'',button);
  if (__A9_TRANSACTION_UI__ && button.dataset.guide) {
    const guide=button.closest('.start-guide');
    if (button.getAttribute('aria-pressed') === 'true') return;
    if (button.dataset.guide === '1' && !guide.querySelector('[aria-labelledby="guide-pool"]')) {
      guide.querySelector('article').insertAdjacentHTML('afterend', experience.guidePool(t));
    }
    for (const tab of guide.querySelectorAll('[data-guide]')) tab.setAttribute('aria-pressed',String(tab===button));
    for (const article of guide.querySelectorAll('article')) article.hidden = article.getAttribute('aria-labelledby') !== button.id;
    return;
  }
  if (__A9_TRANSACTION_UI__ && action === 'expand-price' && data) {
    show(t('行情','Prices'),experience.pricePanel(t,data)+(data.roundId ? chart(data) :
      `<p class="price-explain">${t('首轮参考价非成交价。12 小时中至少 8 小时均价达标才通关。','The first target is a reference, not a quote. At least 8 of 12 hourly averages must reach it to pass.')}</p>`));
    return;
  }
  if (__A9_TRANSACTION_UI__ && action === 'my-stakes') {
    location.hash='/round?view=stakes';
    return;
  }
  if (action === 'close') modal.close();
  if (action === 'language') {
    const editing = document.activeElement?.matches('input[data-draft]');
    root.lang = t('en','zh-CN');
    render(true);
    if (!editing) header.querySelector('[data-action=language]').focus({preventScroll:true});
  }
  if (action === 'theme') {
    root.dataset.theme = root.dataset.theme === 'light' ? 'dark' : 'light';
    head(route().route.tab);
    for(const link of app.querySelectorAll('a[href^="/greenpaper/"],a[data-document]')) link.href=paperPath(t,link.dataset.document);
    if (document.activeElement?.matches('input[data-draft]'))
      document.activeElement.scrollIntoView({block:'center',behavior:'instant'});
    else header.querySelector('[data-action=theme]').focus({preventScroll:true});
  }
  if (action === 'language' || action === 'theme') {
    const url = new URL(location.href);
    url.searchParams.set('lang',t('zh','en'));
    url.searchParams.set('theme',root.dataset.theme);
    history.replaceState(history.state,'',url);
  }
  if (action === 'rules') return show(t('玩法规则','Rules'),rules(),'',button);
  if (action === 'network') show(t('数据来源','Data source'),
    (__A9_TRANSACTION_UI__?'':policyLinks(t)) + row(t('网络','Network'), __A9_NETWORK__ === 'testnet' ? 'TON · Testnet' : 'TON') + row(t('上次更新','Last updated'),'<span data-read>'+date(data?.chainReadAt)+' UTC+8</span>') +
    `<p class="live-note">${__A9_TRANSACTION_UI__ ? t('数据来自 A9 和链上。提交后请查订单确认到账。','Data from A9 and the blockchain. Check your order for receipt after submitting.') : t('本页只显示已确认的数据，不能连接钱包或付款。','Public data only. Wallet connection and transactions are disabled.')}</p>
      <button class="btn wide" data-action="refresh">${t('刷新','Refresh')}</button>${installGuide(t)}`);
  if (onTeam && (action === 'refresh' || (action === 'network' && !data))) {
    refresh(false,true);
    return;
  }
  if (action === 'refresh') { modal.close(); refresh(true,false,true); }
  if (!data) return;
  if (__A9_TRANSACTION_UI__ && action === 'round-info') show(t('冲关详情','Round details'),quest(true));
  if (__A9_TRANSACTION_UI__ && action === 'chest-info') {
    const blind=data.skus.some(s=>s.blindRewards);
    const stock=blind && data.config?.network==='mainnet'
      ? `<button type="button" class="btn wide bo-supply-link" data-action="box-supply">${t('查看冲关卡库存','View card supply')} ${icon('chevronRight',16)}</button>` : '';
    if(data.config?.chestMall?.cardEditions){
      const info=periodOverview(data.skus,data.config.chestMall.cardEditions,t,true);
      return show(t('秘境详情','Realm details'),info+stock);
    }
    return show(blind?t('秘境详情','Realm details'):t('宝箱详情','Chest details'),experience.catalogSummary(data.skus,t)+stock);
  }
  if (__A9_TRANSACTION_UI__ && action === 'box-supply' && data.config?.network==='mainnet') {
    show(t('冲关卡库存','Card supply'),`<div class="bo-supply"><p>${t('库存数据暂未获取','Supply data unavailable')}</p></div>
      <button type="button" class="btn wide" data-action="chest-info">${icon('arrowLeft',16)} ${t('返回秘境详情','Back to realm details')}</button>`);
    experience.supplyPanel(modal.querySelector('.bo-supply'),t);
    return;
  }
  if (mode && mode !== chartMode) {
    chartMode = mode;
    button.closest('.public-chart').outerHTML=chart(data);
    document.querySelector('[data-chart][aria-pressed=true]').focus({preventScroll:true});
  }
  if (action === 'history') {
    show(t('往期战报','Past rounds'),historyRows(data.rounds.slice(0,-1).reverse()));
    if(restore) modal.querySelector(`[data-round="${restore}"]`)?.focus();
  }
  if (round) {
    const item = data.rounds.find(r=>String(r.roundId) === round);
    if (item) report(item.roundId === data.roundId ? data : item,modal.contains(button));
  }
  if (chest) openChest(chest);
});

// Vault orders and balances use the authenticated session. Expiry or refresh
// of the public round snapshot must not restart their observer or reset forms.
const activeVault = () => experience && app.querySelector('.tx-vault.tx-member');
function clear(code) {
  if (__A9_TRANSACTION_UI__ && data?.first && app.querySelector('.plan-editor'))
    suspendedPlan={hash:location.hash,draft:experience.plans.capturePlan(app)};
  if(__A9_TRANSACTION_UI__ && data) offlineFirst=data.first || data.roundId===1 && data.state==='STAKING_OPEN' && data.config.firstRound?.enabled!==false ? data : null;
  expiresAt = 0;
  retrying = false;
  clearTimeout(expiry);
  data = null;
  experience?.updateOffers(null);
  experience?.teamRewards(app,null);
  error = code;
  if (code && onTeam && modal.open && modal.querySelector('[data-read]')) {
    modal.querySelector('[data-read]').textContent = t('待确认','Pending');
    return;
  }
  // The historical certificate stays readable if the round feed goes offline.
  if (!modal.open || !modal.querySelector('.verify-project')) {
    if (modal.open) modal.close();
    modal.replaceChildren();
  }
  if (!onTeam && !activeVault() && !app.querySelector('.tx-squad')) render();
}
function stop(code) {
  clearTimeout(nextRead);
  clearTimeout(clockTick);
  pending?.abort();
  if (data || error !== code || paintedHash === undefined || modal.open) clear(code);
}
function transactionView({config}) {
  return JSON.stringify([config.checkoutChannels,config.presaleHotWallet,config.presaleSaleWallet,
    config.p0UsdE8,config.targetMultiplierBps,config.estimatedTargetPriceUsdE8,config.chestMall?.openEnabled,
    config.questCards?.enabled,config.questCards?.chestReferralDrops,config.firstRoundReminder,
    config.firstRound?.enabled,config.questCards?.newbieFreeCount,config.questCards?.tiers,
    config.earlyWindowSeconds,config.failEarlyBurnBps,config.failLateBurnBps,config.earlyExitBurnBps,
    config.paused,config.emergencyPaused,config.questCards?.stakeEnabled,config.contracts?.stakingEnabled]);
}
async function refresh(reset = false, manual = false, forceFresh = false) {
  if (document.hidden || (onTeam && !manual)) return;
  // Local networks can serve the first read even when onLine reports false.
  if (disconnected) return stop('OFFLINE');
  // A single foreground return may fire visibilitychange, pageshow and online.
  // Share the two public GETs, including any Retry-After response already in flight.
  if (pending && !pending.signal.aborted) return;
  clearTimeout(nextRead);
  // Manual retries and foreground resumes must also respect Retry-After.
  retryUntil = Math.max(retryUntil,takeRetryDeadline());
  const cooldown = retryUntil - Date.now();
  if (cooldown > 0) {
    if (!data && !onTeam) clear('RATE_LIMITED');
    if (!onTeam) nextRead = setTimeout(refresh,Math.min(cooldown,2147483647));
    return;
  }
  const current = pending = new AbortController();
  if (reset && (!data || Date.now() >= expiresAt)) clear();
  try {
    const update = await loadPublicData({
      expectedNetwork:network,forceFresh,signal:current.signal,onPending:paintedHash===undefined ? render : undefined,
    });
    if (current.signal.aborted) return;
    const duration = update.validForMs;
    const deadline = Date.now()+duration;
    if (duration <= 0) throw Object.assign(new Error('Expired'), {code:'STALE_ROUND'});
    const changed = !data || !!data.first!==!!update.first || (experience && transactionView(data) !== transactionView(update)) ||
      data.roundId !== update.roundId || data.state !== update.state ||
      data.poolRemainingRaw !== update.poolRemainingRaw ||
      !samePublicRows(data.rounds,update.rounds) || !samePublicRows(data.skus,update.skus) ||
      !samePublicRows(data.legacySkus,update.legacySkus);
    retries = 0;
    retryUntil = 0;
    retrying = false;
    expiresAt = deadline;
    showReadStatus();
    const previous = data;
    data = update;
    offlineFirst=null;
    if (data.first?.plannedOpenAt!==previous?.first?.plannedOpenAt) verifyTarget=null;
    if (changed) experience?.updateOffers(data);
    received = performance.now() - update.roundAgeMs;
    if (!changed) tickClock();
    error = null;
    if (experience && app.querySelector('.tx-squad')) {
      if (changed) experience.teamRewards(app,data);
      const read = modal.querySelector('[data-read]');
      if (read) read.textContent = date(data.chainReadAt)+' UTC+8';
    } else if (changed && !onTeam) {
      if (modal.open && modal.querySelector('.verify-project')) {
        const block=modal.querySelector('.verify-project');
        const html=experience.about(t,data.config,true);
        // A fresh config can invalidate a provisional verification view.
        if (Boolean(block.querySelector('.verify-warning'))!==html.includes('verify-warning')) {
          block.outerHTML=html;
          experience.supplyPanel(modal.querySelector('.verify-project'),t);
        }
      } else if (!modal.open || !modal.querySelector('.public-copy,.start-guide')) {
        modal.close();
        modal.replaceChildren();
      }
      if (__A9_NETWORK__ === 'testnet') {
        const timing = modal.querySelector('.test-periods');
        if (timing) timing.innerHTML = testPeriods();
      }
      if (!activeVault()) render(true,route(),previous);
    } else if (modal.open && modal.querySelector('[data-read]')) {
      modal.querySelector('[data-read]').textContent = date(data.chainReadAt)+' UTC+8';
    }
    clearTimeout(expiry);
    expiry = setTimeout(()=>clear('STALE_ROUND'),duration);
    const delay = Math.min(isActive(data) ? 8000 : 30000, Math.max(1000,duration - 4500));
    refreshAt = Date.now() + delay;
    if (!onTeam) nextRead = setTimeout(refresh,delay);
  } catch (err) {
    if (current.signal.aborted) return;
    const stale = err.code === 'STALE_ROUND' || err.code === 'STALE_CONFIG';
    const transient = err.transient || err.code === 'RATE_LIMITED' || err.code === 'TIMEOUT';
    const delay = transient || stale ? [1500,3500,7500][retries] ?? 15000 + Math.floor(Math.random()*15001) : 15000;
    retries = transient || stale ? Math.min(3,retries+1) : 0;
    const wait = Math.max(delay,err.retryAfterMs || 0);
    refreshAt = Date.now() + wait;
    if (err.code === 'RATE_LIMITED' || err.retryAfterMs > 0) retryUntil = refreshAt;
    // Keep the original expiry timer. Never extend validity or reuse data after a validation failure.
    if (transient && data && Date.now() < expiresAt && !onTeam) {
      retrying = true;
      showReadStatus();
      if (__A9_TRANSACTION_UI__ && data.first) tickClock();
    } else clear(err.code || 'API_UNAVAILABLE');
    if (!onTeam) nextRead = setTimeout(refresh,Math.min(wait,2147483647));
  } finally {
    if (pending === current) pending = null;
  }
}
header.addEventListener('mousedown',event=>{
  if (document.activeElement?.matches('input[data-draft]') &&
      event.target.closest('[data-action=language],[data-action=theme]')) event.preventDefault();
});
window.addEventListener('hashchange',()=>{
  if (paintedHash === location.hash) return;
  // Read the old position before changing the DOM. A no-op scroll after
  // mount would synchronously lay out the entire loading view.
  const scrolled = window.scrollY || window.scrollX;
  const glide = captureNavigation();
  const match = route();
  const withinMarket = match.route.tab === 'market' && app.querySelector('.m-live');
  modal.close();
  const wasTeam = onTeam;
  onTeam = staticTeam(match);
  if (onTeam) {
    clearTimeout(nextRead);
    pending?.abort();
  }
  // A quick detour keeps the original deadline. Never paint expired data on return.
  if (wasTeam && !onTeam) {
    const remaining = refreshAt - Date.now();
    if (!data || remaining <= 0) {
      data = null;
      error = null;
    }
    if (!pending || pending.signal.aborted) {
      if (data) nextRead = setTimeout(refresh,remaining);
      else refresh();
    }
  }
  render(false,match);
  glide?.();
  if (!withinMarket) enterView(app);
  if (scrolled) window.scrollTo(0,0);
});
document.addEventListener('visibilitychange',()=>document.hidden ? stop() : refresh(true,false,true));
window.addEventListener('offline',()=>{ disconnected=true; stop('OFFLINE'); });
window.addEventListener('online',()=>{ disconnected=false; refresh(true,false,true); });
window.addEventListener('pagehide',()=>stop());
window.addEventListener('pageshow',e=>{ if (e.persisted) refresh(true,false,true); });
// The display clock is independent of polling and expiry. Re-anchor to every
// fresh server timestamp, and sleep on pages without a visible countdown.
let clockTick;
function tickClock() {
  clearTimeout(clockTick);
  if (__A9_TRANSACTION_UI__ && !document.hidden && (data?.first || data?.roundId===1 && data.state==='STAKING_OPEN')) {
    const time=syncFirst(data,app,t,retrying || disconnected);
    if (time) {
      if ((time.phase==='verifying'||time.phase==='closed') && verifyTarget!==time.target) {
        // Stagger the reconfirmation. Never enter a transaction or send a reminder here.
        clockTick=setTimeout(()=>{
          // A poll in flight will repaint, or respect the server's retry window.
          if(pending && !pending.signal.aborted) return;
          verifyTarget=time.target;
          refresh(false,false,true);
        },100+Math.random()*550);
      } else if (time.delay!=null) clockTick=setTimeout(tickClock,Math.max(1,time.delay));
      if(data.first || !document.getElementById('timer')) return;
      const next=clock(data,time.at ?? now());
      const timer=document.getElementById('timer');
      if(timer.textContent!==next) timer.textContent=next;
      return;
    }
  }
  const timer = document.getElementById('timer');
  if (!timer || !data || document.hidden) return;
  const at = now();
  const next = clock(data,at);
  if (timer.textContent !== next) timer.textContent = next;
  const left = clockEnd(data) - at;
  if (left > 0) clockTick = setTimeout(tickClock,Math.ceil(left % 1000 || 1000));
}
// The transaction shell is in the HTML. When both early reads have settled,
// paint the verified Quest (or error) directly. A slow first read still
// activates navigation and sign-in synchronously through onPending.
if (!__A9_TRANSACTION_UI__ || document.hidden || route().route.path!=='/round') render();
refresh();
