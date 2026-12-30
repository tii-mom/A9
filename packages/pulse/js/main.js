import {joint,preOpen,clean} from './joint.js';
import { t, state, face, icon, toggleLanguage, modal, closeModal, toast, isEarly, now, countdown, ticket, reports } from './ui.js';
import {captureNavigation,enterView,paperLink,paperPath,reduce as reduced} from './primitives.js';
import {dashboard,draw,switchChart,openRoundInfo} from './views.js';
function head() {
  return `<div class="top container">
    <div class="brand-row"><a href="#/round" aria-label="A9" class="brand"><img crossorigin alt="A9" src="mark.svg" width="44" height="44"></a>${paperLink(t)}</div>
    <nav aria-label="${t('主导航','Main')}">${[
      ['round','flag',t('冲关','Quest')],['rewards','vault',t('金库','Vault')],['market','bag',t('市场','Market')]
    ].map(([page,key,title])=>`<a href="#/${page}">${icon(key,19)} ${title}</a>`).join('')}</nav>
    <div class="tools">${state.shared.standalone?'':'<a class="t9-switch" href="/" aria-label="T9 双人红包">T9</a>'}
      <button class="locale" data-action="language" aria-label="${t('Switch to English','切换中文')}">${icon('globe',18)}${t('EN','中文')}</button>
      <button data-action="inbox" class="circle bell ${!state.seen?'unread':''}" aria-label="${t('通知','Notifications')}">${icon('bell',20)}</button>
      <button data-action="profile" class="account">${t('模拟','Demo')}${face(undefined,35)}</button>
    </div>
  </div>`;
}

let dialogs, pending, intent = 0;
const loadDialogs = () => pending ??= import('./actions.js')
  .then(module => dialogs=module)
  .catch(error => { pending=null; throw error; });
function invoke(key, control, hour) {
  const id=++intent;
  if (key==='close') return closeModal();
  if (key==='round-info') return openRoundInfo();
  if (key==='vault-info') return pages.rewards.openVaultInfo();
  if (key.startsWith('m-')) return pages.market.marketAction(key,control);
  const version=revision;
  // A swipe or backdrop tap may dismiss the source sheet while its child loads.
  const origin=control?.closest?.('.sheet');
  const current=()=>id===intent && version===revision && (!origin ||
    (modal.open && modal.querySelector('.sheet')===origin));
  if (key==='practice') {
    return Promise.all([loadDialogs(),import('./practice.js')]).then(([,practice])=>{
      if (current())practice.openPractice(control?.closest?.('.round-info')?'round-info':'');
    }).catch(()=>{if(current())toast(t('练习加载失败，请重试','Could not open the practice. Try again.'))});
  }
  if (dialogs) return dialogs.action(key,control,hour);
  return loadDialogs().then(module=>{
    if (current()) {
      module.action(key,control,hour);
      tick();
    }
  }).catch(()=>{if(current())toast(t('打开失败，请重试','Could not open. Try again.'))});
}

const app = document.querySelector('#app');
const header = document.querySelector('#header');
const pages={round:{dashboard,draw,switchChart}};
let route, load, timer, revision = 0;

function updateHeader(tab) {
  let nav=header.querySelector('nav');
  if (!nav || document.documentElement.lang!==state.settings.language) {
    document.documentElement.lang=state.settings.language;
    header.innerHTML=head();
    nav=header.querySelector('nav');
  }
  const book=header.querySelector('.book-link');
  if(book)book.href=paperPath(t);
  const active=nav.querySelector('a[href="#/'+tab+'"]');
  if (active.hasAttribute('aria-current')) return;
  nav.querySelector('[aria-current]')?.removeAttribute('aria-current');
  active.setAttribute('aria-current','page');
  nav.style.setProperty('--active',[...nav.children].indexOf(active));
}

const privateLabels=new WeakMap();
function privacy(hidden,animate=false) {
  const control=app.querySelector('[data-action=privacy]');
  if (!control) return;
  control.innerHTML=icon(hidden?'concealed':'eye',20);
  if(animate && !reduced.matches) control.querySelector('svg').classList.add('blink');
  control.setAttribute('aria-pressed',hidden);
  control.setAttribute('aria-label',hidden?t('显示余额','Show balances'):t('隐藏余额','Hide balances'));
  pages.rewards.paintFunds();
  app.querySelectorAll('[data-private]:not(.inspect-amount *)').forEach(value=>{
    if (hidden) {
      if(!privateLabels.has(value))privateLabels.set(value,value.textContent);
      value.textContent='••••••';
    } else {
      if(!privateLabels.has(value))return;
      value.textContent=privateLabels.get(value);
      privateLabels.delete(value);
    }
  });
}
let early = isEarly();
function tick(first=false) {
  clearTimeout(timer);
  if (document.hidden) return;
  const clock = document.getElementById('timer');
  const panel = modal.open && modal.querySelector('[data-clock]');
  const vault=(first || !modal.open) && app.querySelector('.claim');
  const liveSheet=modal.open && modal.querySelector('[data-reward]');
  // The visible sheet and the vault summary can refer to different tickets.
  const at=now();
  const capture=node=>node?.dataset?.ticket ? ticket(at,node.dataset.ticket) : null;
  const summary=capture(vault);
  const detail=liveSheet && capture(liveSheet.closest('.sheet'));
  if(summary)pages.rewards.refreshReward(vault,summary,!reduced.matches);
  if(detail)dialogs.refreshReward(detail);
  const bill=modal.open ? detail : summary;
  const active=bill?.dynamicVesting && !bill.pending && BigInt(bill.lockedRemainingRaw)>0n;
  const guide=modal.open && modal.querySelector('.loss-guide');
  const text=(clock||panel||guide)&&countdown();
  if(active || text && text!=='00:00:00') timer=setTimeout(tick,1005-Date.now()%1000);
  if(!text)return;
  if (clock && text==='00:00:00' && clock.textContent!==text) {
    closeModal();
    paint();
    return;
  }
  if (clock && clock.textContent!==text) clock.textContent=text;
  if (panel && panel.textContent!==text) panel.textContent=text;
  if (early!==isEarly() || ((guide || panel?.id==='countdown-more') && text==='00:00:00')) {
    early=isEarly();
    const rate=app.querySelector('[data-rate]');
    if(rate && !state.certificates.some(c=>c.round===state.round.currentRound))rate.textContent=early?'5%':'10%';
    dialogs?.refreshStage();
  }
  if (panel?.id==='countdown-more') {
    const progress = Math.min(100,Math.max(0,(now()-state.round.stakeOpenAt)/864));
    modal.querySelector('.meter i').style.setProperty('--progress',progress+'%');
  }
}

// Keep scroll offsets in memory per history entry. No portfolio data is recorded.
let viewId=0, sequence=Date.now();
const offsets=new Map();
function identifyEntry(){
  const known=history.state?.pulseView;
  if(!known)history.replaceState({...history.state,pulseView:++sequence},'');
  viewId=history.state.pulseView;
  sequence=Math.max(sequence,viewId);
}
function paint(navigate=false,keepView=false) {
  const version=++revision;
  const {view,query,param,path,tab}=route();
  const withinMarket=tab==='market' && app.querySelector('.m-page');
  const glide=navigate ? captureNavigation() : null;
  updateHeader(tab);
  const page=pages[view];
  if (!page) {
    clearTimeout(timer);
    if(!app.querySelector('.loading'))app.innerHTML='<div class="loading" role="status" aria-label="'+t('载入中','Loading')+'"><i></i><i></i><i></i></div>';
    glide?.();
    load(view).then(module=>{
      pages[view]=module;
      if(version===revision)paint(navigate);
    }).catch(()=>{
      if(version===revision)app.innerHTML='<div class="empty">'+t('页面加载失败','View unavailable')+' <button class="btn" data-action="retry">'+t('重试','Retry')+'</button></div>';
    });
    return;
  }
  const focused=app.contains(document.activeElement) && document.activeElement.closest('nav a');
  const marketView=keepView && withinMarket ? page.marketView(withinMarket) : undefined;
  app.innerHTML=tab==='market'?page.market(query):tab==='rewards'?page.vault():
    view==='rewards'?page.team():page.dashboard();
  document.title='A9 · '+app.querySelector('h1').textContent+' · '+t('演示','Demo');
  if(app.querySelector('.vault')) privacy(!!state.masked);
  if(tab==='market')page.pageMarket(0,marketView);
  if(tab==='rewards')page.paintBoxes(app.querySelector('.box-shelf'),navigate && query.view==='boxes');
  page.draw?.();
  tick(true);
  if (!navigate) {
    if(keepView && focused) [...app.querySelectorAll('nav a')].find(a=>a.hash===focused.hash)?.focus({preventScroll:true});
    return;
  }
  glide?.();
  if(!withinMarket) enterView(app);
  window.scrollTo(0,offsets.get(viewId)||0);
  if(focused) {
    const active=[...app.querySelectorAll('nav a[aria-current]')].find(a=>a.hash===location.hash);
    if(active)active.focus({preventScroll:true});
  }
  const show = {
    '/profile':'profile','/settings':'profile','/rules':'rules','/records':'records',
    '/proof':'records','/team/invite':'invite','/challenge/confirm':'choose','/challenge/success':'records'
  }[path];
  const proof=path==='/proof' && state.certificates.find(c=>c.id===param);
  if (proof) return invoke('details',{dataset:{id:proof.round,ticket:proof.id}});
  if (show) invoke(show);
  else if(path==='/round' && query.panel==='practice')invoke('practice');
  else if(path==='/round' && query.panel==='report'){
    const id=query.roundId ?? query.id ?? String(reports[0]?.roundId);
    if(reports.some(r=>String(r.roundId)===id))invoke('report',{dataset:{id}});
    else toast(t('找不到这份战报，请从往期战报选择。','Report unavailable. Choose a past round.'));
  }
  else if(path==='/rewards' && query.panel==='vesting')invoke('vesting');
}

export function start(match, fetchView) {
  route=match; load=fetchView;
  history.scrollRestoration='manual';
  identifyEntry();
  let trigger, lastHash=location.hash;
  function navigate(){
    if(lastHash===location.hash && viewId===history.state?.pulseView)return;
    const leavingInvitation=app.querySelector('.guest-round') && !history.state?.pulseView;
    lastHash=location.hash;
    if(viewId)offsets.set(viewId,scrollY);
    if(offsets.size>60)offsets.delete(offsets.keys().next().value);
    identifyEntry();
    // Keep the selected language when returning to a route visited before switching.
    const url=new URL(location.href);
    // Preserve the invite on Back, while a fresh visit to Squad opens the demo account.
    if(leavingInvitation && url.searchParams.has('ref')){
      url.searchParams.delete('ref');
      url.searchParams.delete('from');
      history.replaceState(history.state,'',url);
    }
    const lang=state.settings.language.slice(0,2);
    const theme=document.documentElement.dataset.theme;
    if((url.searchParams.get('lang')||'zh')!==lang || (url.searchParams.has('theme') && url.searchParams.get('theme')!==theme)){
      url.searchParams.set('lang',lang);
      url.searchParams.set('theme',theme);
      history.replaceState(history.state,'',url);
    }
    trigger=null;
    closeModal();
    paint(true);
  }
  // A history traversal that changes both search and hash can omit hashchange.
  window.addEventListener('popstate',navigate);
  window.addEventListener('hashchange',navigate);
  document.addEventListener('pointerdown',e=>{
    const link=e.target.closest('a[href^="#/"]');
    if(link) {
      const {view}=route(link.hash);
      if(!pages[view])load(view).catch(()=>{});
      return;
    }
    const key=e.target.closest('button[data-action]')?.dataset.action;
    if (key && !dialogs && !key.startsWith('m-') && !['expand','range','guide','chart-type','close','privacy','language'].includes(key)) {
      loadDialogs().catch(()=>{});
    }
  },{passive:true});
  document.addEventListener('click',e=>{
    const anchor=e.target.closest('a');
    if(anchor && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey){
      if(modal.open)closeModal();
      if(anchor.hash!==location.hash)offsets.set(viewId,scrollY);
    }
    if(anchor && anchor.hash===location.hash && anchor.closest('header nav'))window.scrollTo(0,0);
    const btn=e.target.closest('button[data-action]');
    if (!btn || btn.disabled) return;
    if(!modal.open) trigger=btn;
    const key=btn.dataset.action;
    if(key==='language') {
      toggleLanguage();
      header.querySelector('.locale').focus({preventScroll:true});
      return;
    }
    if(key==='privacy') {privacy(state.masked=!state.masked,true);return tick()}
    if(key==='retry') return paint(true);
    if(key==='range' || key==='guide' || key==='chart-type' || key==='expand') return pages.round.switchChart(key,btn);
    try {
      invoke(key,btn,e.target.dataset.hour);
      if (modal.open && modal.querySelector('[data-reward],[data-clock],.loss-guide'))tick();
      if (!btn.isConnected && !modal.open && btn===trigger) restore();
    } catch(error) {
      console.error(error);
      toast(t('操作未完成，请核对当前状态','Operation failed. Check your current state.'));
    }
  });
  function restore(){
    if(!trigger || modal.open) return;
    const old=trigger;
    trigger=null;
    // WebKit taps can leave focus on the page instead of the button that opened the sheet.
    if(old.isConnected) {
      const focused=document.activeElement;
      if(focused===app || focused===document.body || modal.contains(focused))old.focus({preventScroll:true});
      return;
    }
    const replacement=[...document.querySelectorAll('header button[data-action],main button[data-action]')].find(b=>!b.disabled&&JSON.stringify(b.dataset)===JSON.stringify(old.dataset));
    (replacement || app.querySelector('.participate .primary,.m-layout') || app).focus({preventScroll:true});
  }
  modal.addEventListener('close',()=>{restore();tick()});
  document.addEventListener('visibilitychange',()=>tick());
  let resize, chartWidth=innerWidth;
  header.addEventListener('pointerover',e=>{
    if(!pages.market && e.target.closest('a[href="#/market"]')) load('market').catch(()=>{});
  });
  window.addEventListener('resize',()=>{
    // Browser toolbars change viewport height on scroll. Only the compact sparkline has fixed height.
    if(chartWidth===innerWidth && innerWidth<=760 && !state.expanded)return;
    chartWidth=innerWidth;
    cancelAnimationFrame(resize);
    if(app.querySelector('.plot'))resize=requestAnimationFrame(()=>pages.round.draw());
  });
  window.addEventListener('pulse:render',e=>paint(false,e.detail?.keepView));
  // The adaptive Web shell ships both existing styles, selected by this same media query.
  // Keep the current route, account, and pending sheet when crossing the breakpoint.
  const root=document.documentElement;
  const adaptive=root.dataset.layout==='adaptive';
  if(adaptive || root.dataset.surface==='mini'){
    const phone=matchMedia('(max-width:760px)');
    const selectSurface=()=>{
      if(adaptive) root.dataset.surface=phone.matches?'mini':'web';
    };
    selectSurface();
    phone.addEventListener('change',()=>{
      selectSurface();
      paint(false,true);
    });
  }
  paint(true);
}
