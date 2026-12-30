import './install.js';
import { icon, cardFace, bindSheet, reduce } from './primitives.js';
export { icon };
import * as demo from './demo-data.js';
import {DEMO_GAS} from './demo-gas.js';
import { raw, usd, usdtEstimate } from './money.js';
export { raw };
export { num, usd, scale } from './money.js';

export const state = {
  round: {}, market: { records: [] }, user: {}, settings: { language: 'zh-CN' },
  range: 120, chartType: 'line', seen: false
};
import {initJoint} from './joint.js';
initJoint(state);
const params=new URLSearchParams(location.search);
if(params.get('lang')==='en') state.settings.language='en-US';
export const fixture = demo.demoFixture('early');
Object.assign(fixture.detail,state.shared.detail,{roundId:state.shared.round});
export const t = (zh,en) => state.settings.language === 'en-US' ? en : zh;
export const phoneLayout = () => document.documentElement.dataset.surface==='mini' && matchMedia('(max-width:760px)').matches;
export function infoButton(action,symbol,title,hint) {
  return `<button class="mini-info" type="button" data-action="${action}" aria-haspopup="dialog">
    <span class="info-symbol">${icon(symbol,21)}</span>
    <span>${title}${hint?`<small>${hint}</small>`:''}</span>${icon('chevronRight',17)}
  </button>`;
}
export const pad = x => String(x).padStart(2,'0');
export const roundName = x => t(`第 ${pad(x)} 轮`,`Round ${pad(x)}`);
export const owned = () => demo.demoQuestCardsMine().cards.filter(c => c.status === 'OWNED');
export const tiers = ['T1','T2','T3','T4','T5'];
export const available = () => demo.demoGetAvailableRaw(state.user);
export const estimate = () => usdtEstimate(available(),fixture.detail.priceUsdE8,fixture.detail.usdtUsdE8);
export const ticket = (at,address) => demo.demoTicket(state,at,address);
// Round only the illustration. An outstanding raw unit must never read as 100%.
export const unlockProgress = b => {
  const total=BigInt(b.totalRewardRaw);
  const locked=BigInt(b.lockedRemainingRaw);
  if(!total || locked===total)return {pct:0,text:'0%'};
  if(!locked)return {pct:100,text:'100%'};
  const scaled=(total-locked)*10000n;
  const bps=(scaled+total/2n)/total;
  if(bps===10000n)return {pct:99.99,text:'>99.99%'};
  if(!bps)return {pct:0.01,text:'<0.01%'};
  const pct=Number(bps)/100;
  return {pct,text:(scaled%total?'≈':'')+pct+'%'};
};
export const entry = () => state.certificates.find(c => c.round === fixture.detail.roundId);
export const now = () => Math.floor(Date.now()/1000);
export const isEarly = () => now() < state.round.earlyCloseAt;
export const facePath = id => id===1?'./avatar.svg':'./avatars/'+pad(id)+'.svg';
export const validFace = value => Number.isInteger(value) && value>=1 && value<=20;
const prefsKey='a9_ui_prefs_v1';
function prefs() {
  try {return JSON.parse(localStorage.getItem(prefsKey)) || {}} catch {return {}}
}
const initialPrefs=prefs().settings;
const saved=initialPrefs?.pulseAvatar;
function remember(key,value){
  try{
    const current=prefs();
    localStorage.setItem(prefsKey,JSON.stringify({...current,settings:{...current.settings,[key]:value}}));
    return true;
  }catch{return false}
}
export function applyTheme(theme,save=false){
  const light=theme==='light';
  document.documentElement.dataset.theme=light?'light':'dark';
  document.querySelector('meta[name="theme-color"]').content=light?'#f4f7f4':'#03090c';
  if(save){
    const url=new URL(location.href);
    url.searchParams.set('theme',document.documentElement.dataset.theme);
    history.replaceState(history.state,'',url);
    remember('pulseTheme',document.documentElement.dataset.theme);
  }
}
const requestedTheme=params.get('theme');
if(requestedTheme==='dark'||requestedTheme==='light')applyTheme(requestedTheme);
else if(initialPrefs?.pulseTheme==='light')applyTheme('light');
state.settings.pulseAvatar=state.shared.standalone&&validFace(saved)?saved:state.shared.avatar;
export function saveFace(id){
  if(!validFace(id)) return;
  state.settings.pulseAvatar=id;
  document.querySelector('.account img').src=facePath(id);
  render();
  return remember('pulseAvatar',id);
}
export function face(id=state.settings.pulseAvatar,size=44) {
  return `<img width="${size}" height="${size}" alt="" class="portrait" src="${facePath(id)}">`;
}
export const row = (label,value) => `<div class="bill-row"><span>${label}</span><strong>${value}</strong></div>`;
export const total = () => BigInt(fixture.detail.totalAcceptedStakeRaw) + BigInt(state.shared.peerStake) +
  (entry()?.status === 'observation' ? BigInt(entry().amountRaw) : 0n);
export const balance = () => demo.demoParseA9ToRaw(state.user.tonBalance);
export const stakeReserve = BigInt(DEMO_GAS.STAKE_TOTAL_NANO);
export const modal = document.querySelector('#modal');
export function card(tier) {
  return cardFace(tier, demo.DEMO_QC_TIERS[tier]?.faceValueRaw);
}
function passStatus(cert) {
  if(cert.pending===true)return t('领取处理中','Pending');
  switch(cert.status) {
    case 'observation': return t('已锁仓','Staked');
    case 'exited': return t('已解押','Exited');
    case 'failed': return t('未通关','Failed');
    case 'aborted': return t('技术中止','Aborted');
    case 'passed':
    case 'settled': return t('已结算','Settled');
    default: return t('待确认','Unverified');
  }
}
export function passStub(cert,hide=false) {
  const status=passStatus(cert);
  return `<div class="stub ${cert.status}">
    <div class="between"><span class="stub-owner">${face(undefined,31)}<span class="ticket-logo"></span></span><b>${roundName(cert.round)} · ${status}</b></div>
    <strong>${hide?'••••••':raw(cert.amountRaw)} <small>A9</small></strong>
    <div class="serial">${hide?'':cert.id}<span aria-hidden="true">${icon('flag',20)}</span></div>
  </div>`;
}
export function toggleLanguage() {
  clearTimeout(hide);
  notice.classList.remove('show');
  notice.textContent='';
  state.settings.language=t('en-US','zh-CN');
  const url=new URL(location.href);
  url.searchParams.set('lang',state.settings.language.slice(0,2));
  history.replaceState(history.state,'',url);
  render({keepView:true});
}
// A sheet may be replaced in place. Dispose listeners and animations on both paths.
const resetSheet=bindSheet(modal,closeModal);
let scope;
function releaseSheet() {
  scope?.abort();
  scope=undefined;
  resetSheet();
}
modal.addEventListener('close',()=>{if(!modal.open) releaseSheet()});
export function sheetSignal(){return scope.signal}
export function openModal(title, content, back='') {
  const previous=modal.open;
  releaseSheet();
  scope=new AbortController();
  const returning=previous&&modal.querySelector('.return')===document.activeElement;
  modal.innerHTML = `<div class="sheet"><div class="sheet-head">${back?`<button class="circle return" data-action="${back}" aria-label="${t('返回','Back')}">${icon('arrowLeft',19)}</button>`:''}<h2 id="modal-title">${title}</h2><button data-action="close" class="circle" aria-label="${t('关闭','Close')}">${icon('x')}</button></div>${content}</div>`;
  if (!previous) modal.showModal();
  else if(!reduce.matches && !modal.querySelector('.switcher,.identity')){
    // Full-width sheets must not create horizontal scroll during a transition.
    const offset=returning ? '0 -6px' : '0 6px';
    modal.querySelector('.sheet').animate([{opacity:.72,translate:offset},{opacity:1,translate:'0 0'}],
      {duration:175,easing:'cubic-bezier(.2,.78,.2,1)'});
  }
  modal.scrollTop = 0;
  modal.querySelector('[data-action=close]').focus({preventScroll:true});
}
export function closeModal() {
  if(modal.open){releaseSheet();modal.close()}
}
let hide;
const notice = document.querySelector("#notice");
export function toast(message) {
  const el = notice;
  (modal.open ? modal : document.body).append(el);
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(hide);
  hide = setTimeout(() => el.classList.remove('show'), 2900);
}
export const reports = state.shared.history??[];
export const nameOf = tier => t(demo.DEMO_QC_TIERS[tier].zh, demo.DEMO_QC_TIERS[tier].en);
export const priceOf = tier => raw(demo.DEMO_QC_TIERS[tier].faceValueRaw);
export const countdown = (end=state.round.stakeCloseAt) => {
  const sim=state.shared.world?.sim;
  if(sim?.clock?.auto&&end===state.round.stakeCloseAt){
    if(!sim.rate)return sim.fault?t('已中断','Stopped'):t('已暂停','Paused');
    sim.syncedAt??=Date.now();
    const passed=Math.max(0,Math.floor((Date.now()-sim.syncedAt)*sim.rate/1000));
    return Math.max(0,sim.clock.left-passed)+t(' 模拟秒',' sim s');
  }
  if(['wait','warmup'].includes(state.shared.stage))return t('待开启','Ready');
  const time = Math.max(0,end - now());
  return [time/3600,time/60%60,time%60].map(n=>pad(Math.floor(n))).join(':');
};
export const candleStrip = report => `<span class="strip">${report.candles.map(c =>
  `<i data-hour="${c.candleIndex}" class="${!c.qualified?'miss':BigInt(c.twapPriceUsdE8)*1000n >= BigInt(report.targetPriceUsdE8)*1065n?'high':'pass-hour'}" data-detail="${t('第 '+(c.candleIndex+1)+' 小时均价','Hour '+(c.candleIndex+1)+' avg')}　${usd(c.twapPriceUsdE8)}　${c.qualified?t('达标','Passed'):t('未达标','Missed')}"></i>`).join('')}</span>`;
export function certificates(inSheet=false) {
  if(!state.certificates.length)return `<p class="fine empty-passes">${t('暂无冲关记录','No quest passes yet')}</p>`;
  return state.certificates.map(c=>`<button class="record" data-action="details" data-id="${c.round}" data-ticket="${c.id}">${icon('receipt')}<b>${roundName(c.round)}</b>
    <span>${passStatus(c)}</span>
    <strong><span data-private>${inSheet&&state.masked?'••••••':raw(c.amountRaw)}</span> A9</strong>${icon('chevronRight',16)}</button>`).join('');
}

export function render({keepView=false}={}) {
  window.dispatchEvent(new CustomEvent('pulse:render',{detail:{keepView}}));
}
