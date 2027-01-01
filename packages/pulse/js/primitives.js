import { icon as originalIcon } from './icons.js';
import {views} from '../box-film/plate.js';
import { a9Markup } from './money.js';
const custom = {
  send:'<path d="M21 3 3 10.4l7.7 2.9L14 21l7-18Z"/><path d="M10.7 13.3 21 3"/>',
  book: '<path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/>',
  share:'<path d="M12 3v12m-5-7 5-5 5 5M5 11H3v10h18V11h-2"/>',
  download:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  link:'<path d="m9 15 6-6m-5 9-1 1a4.95 4.95 0 0 1-7-7l4-4a5 5 0 0 1 6-1m2-2 1-1a5 5 0 0 1 7 7l-4 4a5 5 0 0 1-6 1"/>',
  eye:'<path d="M2 12C7 3 17 3 22 12C17 21 7 21 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  concealed:'<path d="M2 12C7 3 17 3 22 12C17 21 7 21 2 12ZM3 3l18 18"/>',
  upRight: '<path d="M5 19 19 5M5 5h14v14"/>',
  vault: '<rect x="3" y="3" width="18" height="17" rx="4"/><path d="M6 20v1m12-1v1M3 9h1m-1 5h1"/><circle cx="13" cy="11.5" r="3.5"/><path d="m15 9 2-2m-2 7 2 2m-7-2-2 2m2-7L8 7"/>',
  bag: '<path d="M6 7h12a2 2 0 0 1 2 2l1 10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2L4 9a2 2 0 0 1 2-2ZM8 10V6a4 4 0 0 1 8 0v4"/>',
  flag: '<path d="M5 22V4c5-5 9 4 15-1v11c-5 5-10-4-15 1"/><path d="M5 4q2-1.8 5-.8v5.5q-3-1-5 .8Zm5 4.7q2.5.8 5 1v5.5q-2.5-.2-5-1Zm5-4.5q3 1 5-1.2v5.5q-2 2-5 1.2Z" fill="currentColor" stroke="none"/>',
  history: '<path d="M3 11a9 9 0 1 1 2 7M3 4v7h6M12 7v5l3 2"/>',
  refresh: '<path d="M21 3v6h-6M3 21v-6h6M4 9a8.5 8.5 0 0 1 14-3l3 3M20 15a8.5 8.5 0 0 1-14 3l-3-3"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1" fill="currentColor"/>',
  timer: '<path d="M9 2h6m-3 0v3m7 1 1-1m-8 8 3-4"/><circle cx="12" cy="13.5" r="8.5"/>',
  help: '<circle cx="12" cy="12" r="9.5"/><path d="M9 9a3 3 0 1 1 4.5 2.6c-1.1.5-1.5 1.1-1.5 2.4M12 17h.01"/>',
  cards:'<rect x="8" y="4" width="13" height="17" rx="2"/><path d="M5 18 2 5a2 2 0 0 1 2-2l7-1m1 14h5"/>',
  // Both live builds define the transaction flag. Only the demo uses these controls.
  ...(typeof __A9_TRANSACTION_UI__ === 'undefined' && {
    play:'<path d="M6 4L20 12L6 20Z" fill="currentColor"/>',
    pause:'<path d="M8 5v14M16 5v14" stroke-width="4"/>',
    edit:'<path d="m15 5 4 4M4 16l-1 5 5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0Z"/>',
    trend: '<path d="m2 17 7-7 4 4 8-9m-7 0h7v7"/>',
    line: '<path d="M3 3v17h18M6 14l5-6 4 4 6-8"/>',
    minus:'<path d="M5 12h14"/>',
    coins:'<ellipse cx="9" cy="6" rx="7" ry="3"/><path d="M2 6v9c0 2 4 3 6 3m8-12v3M2 10c0 2 3 3 6 3"/><circle cx="16" cy="16" r="6"/><path d="M16 14v4"/>'
  }),
};
export function icon(name, size=20) {
  return custom[name] ? `<svg class="a9-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${custom[name]}</svg>` : originalIcon(name, size);
}
// Keep the printed card ranks explicit. Decorative fans need neither an
// amount nor the stamp on the occluded cards. All other cards keep both.
const ranks = ['pass-1','pass-2','pass-3','pass-4','pass-5'];
// The public read-only renderer, old browsers and the no-script export
// keep the original sheets. The two transaction surfaces register one shared
// element, even if a mobile action bundle also imports the UI helpers.
const prints=typeof __A9_TRANSACTION_UI__!=='undefined' && __A9_TRANSACTION_UI__ &&
  globalThis.customElements && globalThis.ResizeObserver && globalThis.Path2D;
let scenes,attempt=0;
function sceneModule(){
  if (typeof __A9_TRANSACTION_UI__!=='undefined' && __A9_TRANSACTION_UI__) return scenes??=import(new URL('./box-film/scenes.js'+(document.documentElement.dataset.worlds?'?v='+document.documentElement.dataset.worlds:'')+(attempt?'#'+attempt:''),document.baseURI).href)
    .catch(error=>{scenes=undefined;attempt++;throw error});
}
if(prints && !customElements.get('a9-crystal')){
  customElements.define('a9-crystal',class extends HTMLElement {
    connectedCallback() {
      sceneModule().then(({mount})=>mount(this)).catch(()=>this.fallback());
    }
    disconnectedCallback(){this.release?.()}
    fallback(){
      if(!this.isConnected)return;
      this.style.removeProperty('--card-print');
      this.style.removeProperty('--pair-view');
      this.removeAttribute('data-print');
    }
  });
}
export async function fullPrint(level) {
  if(prints)return (await sceneModule()).fullPrint(level);
}
export function cardFace(tier, valueRaw, fan = false) {
  const rank = ranks[['T1','T2','T3','T4','T5'].indexOf(tier)];
  if (!rank) return '';
  const stamp = fan === 'back' ? '' : '<span class="stamp"></span>';
  const amount = fan ? '' : ` <b>${a9Markup(valueRaw)} A9</b>`;
  const level=tier[1];
  const scene=prints
    ? `<a9-crystal class="emblem" data-level="${level}" style="${views[level]};--card-print:none" aria-hidden="true"></a9-crystal>`
    : `<span class="emblem" style="${views[level]}" aria-hidden="true"></span>`;
  return `<span class="pass ${rank}">${scene}<span class="pass-tier">${tier}</span>${stamp}${amount}</span>`;
}

// Read the versioned URL already resolved by the stylesheet. The large
// specimen and both crystal lenses share the same decoded pixels.
let atlas;
function crystalPrint(face){
  const layer=face.querySelector('.emblem');
  if(!layer)return;
  const url=/url\("([^"]+)"\)/.exec(getComputedStyle(layer).backgroundImage)?.[1];
  if(!url)return;
  if(!atlas||atlas.src!==url){
    atlas=new Image();
    atlas.src=url;
  }
  return atlas;
}

// A single animated overlay for the enlarged specimen. Grids, piles and
// lists use shared static prints, even if the user owns thousands of cards.
export async function illuminate(host,tier,{swipe=false}={}) {
  const face=host?.querySelector('.pass');
  if(!face||!/^T[1-5]$/.test(tier))return;
  const level=Number(tier[1]),motion=matchMedia('(prefers-reduced-motion: reduce)');
  if(motion.matches)return;
  const dialog=host.closest('dialog');
  const visible=()=>face.isConnected&&(!dialog||dialog.open);
  let draw,plate;
  face.querySelector('a9-crystal')?.setAttribute('data-large-print','');
  try {
    [{drawCrystal:draw},plate]=await Promise.all([
      import(new URL('./box-film/crystal.js',document.baseURI).href),
      level>=4?fullPrint(level).catch(()=>null):null
    ]);
  } catch {return} // The printed card and amount work offline without the lens.
  if(!visible()||motion.matches||face.querySelector('canvas'))return;
  if(level>=4 && !plate)plate=crystalPrint(face);
  const glass=document.createElement('canvas');
  // Occlusion in the arch or eclipse must be able to darken the scene.
  if(plate)glass.style.mixBlendMode='normal';
  glass.setAttribute('aria-hidden','true');
  glass.width=432;glass.height=600;
  const c=glass.getContext('2d');
  if(!c)return;
  face.append(glass);
  let aim=0,tilt=0;
  const move=e=>{
    if(!e.isPrimary||motion.matches)return;
    const box=host.getBoundingClientRect();
    aim=Math.max(-1,Math.min(1,2*(e.clientX-box.left)/box.width-1));
    if(!swipe){
      host.style.setProperty('--rx',(0.5-(e.clientY-box.top)/box.height)*21+'deg');
      host.style.setProperty('--ry',aim*13+'deg');
    }
  };
  const rest=()=>{
    aim=0;
    if(!swipe){host.style.removeProperty('--rx');host.style.removeProperty('--ry')}
  };
  const events=new AbortController();
  const on=(type,handler)=>host.addEventListener(type,handler,{passive:true,signal:events.signal});
  on('pointerdown',move);on('pointermove',move);
  for(const event of ['pointerup','pointerleave','pointercancel'])on(event,rest);
  let start,last;
  function frame(ms){
    if(!visible()||motion.matches){
      events.abort();glass.remove();glass.width=glass.height=0;
      if(!swipe&&host.contains(face))rest();
      return;
    }
    requestAnimationFrame(frame);
    if(document.hidden||ms-last<15)return;
    start??=ms;
    const dt=ms-(last??ms-16);
    last=ms;
    tilt+=(1-Math.exp(-dt/72))*(aim-tilt);
    c.clearRect(0,0,432,600);
    draw(c,level,(ms-start)/1000,tilt,1,plate?.naturalWidth?plate:null);
  }
  requestAnimationFrame(frame);
}

// Reading preferences travel with the link. No account data is included.
export function paperPath(t, page='greenpaper') {
  const day = document.documentElement.dataset.theme === 'light';
  const variant=day ? t('light','en-light') : t('','en');
  if(variant)return '/'+page+'/'+variant+'/';
  return page==='greenpaper'?'/greenpaper/':'/'+page+'.html';
}
export function policyLinks(t) {
  return `<a data-document="terms" href="${paperPath(t,'terms')}">${t('使用条款','Terms of Use')}</a>
    <a data-document="privacy" href="${paperPath(t,'privacy')}">${t('隐私政策','Privacy Policy')}</a>`;
}
export function paperLink(t) {
  return `<a class="book-link" href="${paperPath(t)}" aria-label="${t('绿皮书','Greenpaper')}">${icon('book',18)}<span>${t('绿皮书','Greenpaper')}</span></a>`;
}

export const reduce=globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');

// Market navigation is rebuilt on every route. Follow the visible marker across
// renders, including a second tap while the first move is still in progress.
export function captureNavigation() {
  if (reduce?.matches || document.hidden || !Element.prototype.animate) return;
  const before = [];
  for (const selector of ['.top nav', '.m-tabs', '.m-subtabs']) {
    const current = document.querySelector(selector+' a[aria-current]');
    if (!current) continue;
    const marker = current.parentElement.querySelector('.nav-glide');
    const box = (marker || current).getBoundingClientRect();
    before.push({selector, hash:current.hash, center:box.left+box.width/2});
  }
  return () => {
    for (const {selector,hash,center} of before) {
      const next = document.querySelector(selector+' a[aria-current]');
      if (!next || next.hash === hash) continue;
      const nav = next.parentElement;
      const box = next.getBoundingClientRect();
      const x = box.left + box.width/2;
      const dx = center - x;
      nav.querySelector('.nav-glide')?.remove();
      if (!box.width || Math.abs(dx) < 1) continue;
      const mark = document.createElement('span');
      mark.className = 'nav-glide';
      mark.setAttribute('aria-hidden','true');
      mark.style.left = (x - nav.getBoundingClientRect().left)+'px';
      mark.style.setProperty('--tab-width',box.width+'px');
      nav.append(mark);
      // Stretch along the path, then gather under the new label. The marker
      // alone travels. Hit targets, text and keyboard focus stay in place.
      const pill=selector==='.m-tabs';
      const move = mark.animate([
        {transform:`translateX(${dx}px)`},
        {transform:`translateX(${dx*.48}px) scale(${pill?'1.14,.93':'1.85,.78'})`,offset:.32},
        {transform:`translateX(${Math.sign(dx)*-2}px) scale(.95,1.08)`,offset:.76},
        {transform:'none'}
      ],{duration:310,easing:'cubic-bezier(.24,.61,.29,1)'});
      move.onfinish = move.oncancel = () => mark.remove();
    }
  };
}

// Animate only the arriving content. No captured screen, stale amount or
// outgoing wallet address survives a render. Keep fixed layers outside it.
export function enterView(app) {
  if (reduce?.matches || document.hidden || !app.animate) return;
  const sections=app.querySelectorAll(':scope > :is(.page-head,.tx-list,.m-page,.dashboard,.panel,.empty)');
  for (const [i,node] of Array.from(sections).slice(0,3).entries()) {
    node.animate([
      {opacity:.68, transform:'perspective(960px) translateY(8px) rotateX(-2.5deg) scale(.989)'},
      {opacity:1, transform:'none'}
    ],{id:'a9-enter',duration:230,delay:i*28,fill:'backwards',easing:'cubic-bezier(.19,.78,.24,1)'});
  }
}

// Only the handle drags. Keep scrolling available over the sheet's contents.
export function bindSheet(modal,dismissSheet) {
  let drag;
  function reset() {
    drag=null;
    modal.style.removeProperty('transform');
    modal.getAnimations().forEach(a=>a.cancel());
  }
  // Consecutive Escape presses may produce a non-cancelable native close.
  // Handle the key here and keep the cancel event for platform back gestures.
  const backOne=e=>{
    const back=modal.querySelector('.return');
    if(back && e.cancelable){e.preventDefault();back.click()}
  };
  modal.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.defaultPrevented)backOne(e)});
  modal.addEventListener('cancel',backOne);
  modal.addEventListener('click',e=>{
    if(e.target!==modal)return;
    const box=modal.getBoundingClientRect();
    if(e.clientX<box.left||e.clientX>box.right||e.clientY<box.top||e.clientY>box.bottom)dismissSheet();
  });
  const phone=matchMedia('(max-width:760px)');
  modal.addEventListener('pointerdown',e=>{
    if (!phone.matches || !e.isPrimary || e.button!==0 || !e.target.closest('.sheet-head') || e.target.closest('button'))return;
    reset();
    drag={id:e.pointerId,y:e.clientY,start:e.timeStamp,dy:0};
    modal.setPointerCapture(e.pointerId);
  });
  modal.addEventListener('pointermove',e=>{
    if (!drag || drag.id!==e.pointerId) return;
    drag.dy=Math.max(0,e.clientY-drag.y);
    if(!reduce.matches)modal.style.transform='translateY('+drag.dy+'px)';
  });
  function settle(e){
    if(!drag||drag.id!==e.pointerId)return;
    const {dy,start}=drag;
    drag=null;
    const dismiss=e.type==='pointerup' && (dy>Math.min(112,modal.clientHeight*.24) || (dy>40 && dy/Math.max(1,e.timeStamp-start)>.65));
    modal.style.removeProperty('transform');
    if(dismiss){
      if(reduce.matches)return dismissSheet();
      const slide=modal.animate([{transform:'translateY('+dy+'px)'},{transform:'translateY(104%)'}],{duration:135,easing:'ease-out'});
      slide.onfinish=dismissSheet;
      return;
    }
    if(dy && !reduce.matches) modal.animate([{transform:'translateY('+dy+'px)'},{transform:'translateY(0)'}],
      {duration:270,easing:'cubic-bezier(.18,.86,.24,1.16)'});
  }
  for(const key of ['pointerup','pointercancel','lostpointercapture'])modal.addEventListener(key,settle);
  return reset;
}

// The two builds share the ticket frame only. The caller supplies all round data and actions.
export function questHeading(t,name,shortcut='',inSheet=false) {
  return `<div class="${inSheet?'round-tools':'quest-heading'}">
    ${inSheet?'':`<h1><span class="quest-name">${name} </span>${t('冲关','Quest')}</h1>`}
    ${shortcut}
    <button data-action="rules" aria-label="${t('玩法规则','Rules')}">${icon('help',18)}${t('规则','Rules')}</button>
    <a href="#/team">${icon('team',19)}${t('战队','Squad')}</a>
  </div>`;
}

export function ticketArt(name,phase,caption,time,action,art) {
  return `<div class="ticket-hero quest-art">
    <button class="ticket-info status" ${action} aria-haspopup="dialog">
      <span class="ticket-phase"> <i></i>${phase} ${icon('chevronRight',15)}</span>
      <strong>${name}</strong>
      ${time?`<span class="ticket-caption">${caption}</span><b id="timer">${time}</b>`:''}
    </button>${art}
  </div>`;
}
