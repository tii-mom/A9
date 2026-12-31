// Non-interactive artwork. Existing links, controls and hit areas stay in place.
export function installFinish(){
const html=document.documentElement;
html.classList.add('pulse');
const $=s=>document.querySelector(s), $$=s=>Array.from(document.querySelectorAll(s));
const sheet=$('link[data-finish]');
if(!sheet)return;
// Set media even when the stylesheet has not arrived. Disabling a pending
// stylesheet can leave a newly loaded dark sheet active in a light view.
function syncTheme(){
  const light=html.dataset.theme==='light';
  if ((sheet.media==='not all')!==light) sheet.media=light ? 'not all' : 'all';
}
syncTheme();
new MutationObserver(()=>{
  syncTheme();
  if (sheet.media!=='not all') schedule();
}).observe(html,{attributes:true,attributeFilter:['data-theme']});
function add(node,markup){
 if(node && !node.querySelector(':scope > .art,:scope > .shine'))node.insertAdjacentHTML('beforeend',markup);
}
 const paths={
 flag:'<path class="gl" d="M5 4c5-4 9 3 15 0v10c-5 3-10-4-15 0Z"/><path d="M5 3v18M2 21h6M8 6l.1 3m3-2v3"/>',
 safe:'<rect class="gl" x="2.4" y="3.2" width="19.2" height="17" rx="4"/><path d="M6 20.7v1M18 20.7v1M2 9h2m-2 6h2"/><circle cx="13" cy="11.6" r="3.8"/><path d="M13 6.4v1.4m0 7.6v1.4M8 11.6h1m8 0h1M13 11.6h.1"/>',
 shop:'<path class="gl" d="M6.6 6.4h10.8q2.5 0 2.6 2.8l.7 8.3c.2 2.3-.7 3.5-3.1 3.5H6.4q-3.4 0-3.1-3.5L4 9.2q.1-2.8 2.6-2.8Z"/><path d="M8.3 9V6a3.7 3.7 0 0 1 7.4 0v3M9 14l3 3 3-3"/>',
 group:'<path class="gl" d="M12 2.1 21 5v5c0 5.2-3.4 9.3-9 11.9C6.4 19.3 3 15.2 3 10V5Z"/><path d="m8.5 12 3.5-4 3.5 4m-3.5-3v7"/>',
 bell:'<path class="gl" d="M4.6 10a7.4 7.4 0 0 1 14.8 0v2.3l1.6 3q.9 2.2-1.6 2.2H4.6q-2.5 0-1.6-2.2l1.6-3Z"/><path d="M9.6 20.3a3.4 3.4 0 0 0 4.8 0M12 1.4v1.1"/>',
 book:'<path class="gl" d="M12 5.1q-5-2.7-10-1v15q5-1.7 10 1 5-2.7 10-1v-15q-5-1.7-10 1Z"/><path d="M12 5v15m3-12 3-.6M6 7.4l3 .6"/>',
 wallet:'<path class="gl" d="M4 6h14q3 0 3 3v9q0 3-3 3H6q-3 0-3-3V6.5Q3 4 5.4 3.7L17 2v4"/><path d="M21 11h-5a2.5 2.5 0 0 0 0 5h5m-4.5-2.5h.1"/>',
 guide:'<circle class="gl" cx="12" cy="12" r="9.5"/><path d="M9 9a3 3 0 1 1 4.8 2.4q-1.8.9-1.8 2.3m0 3.2v.1"/>',
 cup:'<path class="gl" d="M6 3h12v4q0 8-6 8T6 7Z"/><path d="M6 5H2q0 6 5 6m11-6h4q0 6-5 6M12 15v5m-4 1h8m-6-14h4"/>',
 gift:'<path class="gl" d="M4 10h16v9q0 2-2 2H6q-2 0-2-2Z"/><rect x="2" y="6.8" width="20" height="4.8" rx="1.6"/><path d="M12 7v14M12 7C8 7 5 6.6 5 4.5 5 .5 11 2 12 7c4 0 7-.4 7-2.5C19 .5 13 2 12 7Z"/>',
 send:'<path class="gl" d="M21.8 3.6c.3-1.1-.4-1.6-1.5-1.2L2.9 9.7c-1.1.5-1.2 1.3 0 1.7l7 2.5 2.7 6.8q.6 1.6 1.6.1Z"/><path d="M10 14 21 3"/>',
 right:'<path d="M4 12h16m-7-7 7 7-7 7"/>',
 shield:'<path class="gl" d="M12 2.3 21 6v4c0 5.5-3.8 9.6-9 11.6C6.8 19.6 3 15.5 3 10V6Z"/><path d="M12 7.4v5.2m0 3.5v.2"/>'
 }

// Build the static highlights once per document, only when a matching view is visible.
let frame=0, waves, podium, rig;
function schedule(){if(!frame)frame=requestAnimationFrame(decorate)}
function decorate(){
 frame=0;
 function icon(n,k){if(!n||!paths[k]||n.dataset.badge===k)return;n.innerHTML=paths[k];n.setAttribute('viewBox','0 0 24 24');n.setAttribute('data-badge',k);n.setAttribute('aria-hidden','true')}
 $$('nav a[href*="#/"] svg').forEach((v,i)=>icon(v,({round:'flag',rewards:'safe',market:'shop'})[v.closest('a').hash.slice(2).split('?')[0]]))
 for(let [s,k] of [['.book-link svg','book'],['.bell svg,.remind svg','bell'],['.account-icon svg,.wallet-line svg,.m-balance svg','wallet'],['.quest-tools [data-action=guide] svg,.rules svg','guide'],['.quest-tools [data-action=round-info] svg','cup'],['.quest-tools a svg','group'],['.quest-entry .btn.primary svg:last-child','right'],['.quest-caution svg:first-child','shield'],['.starter svg:first-child,.mini svg,.twins>span svg','gift'],['.btn[data-act=share] svg','send']])$$(s).forEach(v=>icon(v,k))
 // The base stylesheet hides this artwork in light mode. Icons above still apply.
 if(sheet.media==='not all')return;
 const star='<path d="M0 -7 Q.8 -.8 5 0 Q.8 .8 0 7 Q-.8 .8 -5 0 Q-.8 -.8 0 -7" fill="currentColor"/>'
 function stars(seed,w,h,n,shade){
  let rnd=()=>{seed=(seed*16807)%2147483647;return seed/2147483647}
  return Array.from({length:n},(_,i)=>{let x=rnd()*w,y=rnd()*h,z=.22+rnd()*.6,o=.15+rnd()*.72;return '<g class="mote" opacity="'+o+'" style="--i:'+(i%9)+'" transform="translate('+x+' '+y+') scale('+z+')" color="'+shade+'">'+(i%9?'<circle fill="currentColor" r="'+(.65+rnd()*1.4)+'"/>':star)+'</g>'}).join('')
 }
 // Each tick is a disjoint segment. Batch by opacity, preserving all
 // 144 angles, both lengths, the inherited stroke and the rotating group.
 function ticks(){
   const segments=['',''];
   for(let i=0;i<144;i++){
     const angle=i*Math.PI/72, major=i%6===0;
     const point=r=>(180+r*Math.sin(angle))+' '+(-r*Math.cos(angle));
     segments[major ? 1 : 0]+='M'+point(140)+'L'+point(major?153:149);
   }
   return segments.map((d,i)=>`<path d="${d}" stroke-opacity="${i ? .96 : .4}"/>`).join('');
 }
 let stage=$('.tx-quest .quest-stage,.mini-round .ticket-hero')
 if(stage&&!stage.querySelector(".rig")){
 add(stage,rig ??= `<svg aria-hidden="true" class="art rig" viewBox="0 0 360 312" preserveAspectRatio="none">
 <defs>
 <radialGradient id="lume"><stop stop-color="#bbffd2" stop-opacity=".8"/><stop offset=".33" stop-color="#22ef90" stop-opacity=".38"/><stop offset=".76" stop-color="#06bc6d" stop-opacity=".17"/><stop offset="1" stop-color="#1db396" stop-opacity="0"/></radialGradient>
 <linearGradient id="steel"><stop stop-color="#2a514c"/><stop offset=".09" stop-color="#9bdbbe"/><stop offset=".15" stop-color="#144838"/><stop offset=".3" stop-color="#0b231d"/><stop offset=".47" stop-color="#498673"/><stop offset=".67" stop-color="#07130f"/><stop offset=".82" stop-color="#285342"/><stop offset=".94" stop-color="#83cda0"/><stop offset="1" stop-color="#1f4432"/></linearGradient>
 <linearGradient id="strip"><stop stop-color="#21ef85" stop-opacity=".06"/><stop offset=".32" stop-color="#37fe8b"/><stop offset=".5" stop-color="#dcffe4"/><stop offset=".68" stop-color="#37fe8b"/><stop offset="1" stop-color="#21ef85" stop-opacity=".06"/></linearGradient>
 <linearGradient id="horizon" x2="0" y2="1"><stop stop-color="#32fb8c" stop-opacity="0"/><stop offset="1" stop-color="#3cf69e" stop-opacity=".15"/></linearGradient>
 </defs>
 <ellipse cx="180" cy="171" rx="185" ry="148" fill="url(#lume)" opacity=".68"/>
 <g opacity=".65">${stars(175,358,255,70,'#abffde')}</g>
 <path d="M25 78L74 248H286L335 78Z" fill="url(#horizon)"/>
 <ellipse cx="180" cy="268" rx="172" ry="44" fill="url(#lume)" opacity=".52"/>
 <path d="M21 246 A159 33 0 1 1 339 246 V255 A159 34 0 0 1 21 255Z" fill="url(#steel)" opacity=".78"/>
 <ellipse cx="180" cy="250" rx="159" ry="35" fill="#041913" stroke="url(#strip)" stroke-width="1.5"/>
 <ellipse cx="180" cy="246" rx="159" ry="34" fill="#061c17" stroke="url(#steel)" stroke-width="2"/>
 <ellipse cx="180" cy="246" rx="158" ry="34.5" fill="url(#lume)" stroke="url(#strip)" stroke-width=".95"/>
 <g transform="translate(0 246) scale(1 .222)" fill="none"><g class="indexwheel" stroke="#6effc3" stroke-width="1.2">${ticks()}</g>
 <circle cx="180" cy="0" r="133" stroke="#31de82" stroke-width="2"/><circle cx="180" cy="0" r="124" stroke="#66ebad" opacity=".46" stroke-width="3"/></g>
 <ellipse cx="180" cy="246" rx="120" ry="24" fill="url(#lume)"/>
 <path d="M94 280 Q180 291.5 266 280" fill="none" stroke="url(#strip)" stroke-width="2"/>
 <g transform="translate(263 275)" color="#d9ffed">${star}</g></svg>`)
 }
 for(let n of $$('.fan .pass,.spend .pass,.slot.filled .pass'))add(n,'<i class="shine" aria-hidden="true"></i>')
 const surfaces=$$('.quest-grid:not(.mini-round) .ticket-hero,.panel.funds,.summary.quest-art,.launch-card,.wallet.surface,.teamtop,.claim.vesting,.slots.quest-art,.account-summary,.team-hero');
 if(surfaces.length && !waves){
   let paths='';
   for(let j=0;j<24;j++)paths+='<path d="M-5 '+(120+j*5)+' Q117 '+(0+j*8)+' 199 '+(80+j*3)+'T372 '+(23+j*5)+'" fill="none" opacity=".21" stroke="currentColor" stroke-width=".55"/>';
   waves=`<svg class="art waves" viewBox="0 0 360 162" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>`;
 }
 for(const c of surfaces)add(c,waves);
 $$('.m-sku').forEach((c,i)=>{
 if(c.querySelector(".podium"))return;let rgb=['255,152,83','131,175,255','255,201,89','66,248,182'][i%4]
 c.style.setProperty('--tone',rgb)
 add(c.querySelector('.m-plinth'),podium ??= `<svg class="art podium" viewBox="0 0 184 130" preserveAspectRatio="none" aria-hidden="true"><g fill="none" stroke="currentColor"><ellipse cx="92" cy="104" rx="79" ry="17" opacity=".33"/><ellipse cx="92" cy="104" rx="72" ry="14" opacity=".8" stroke-width="1.12"/><ellipse cx="92" cy="104" rx="85" ry="21" opacity=".44" stroke-dasharray="1 5"/></g>${stars(398,178,92,20,'currentColor')}</svg>`)
 })
}
// The live routes replace their content on navigation and asynchronous refresh.
// A clock tick, icon paths or our own artwork never trigger another pass.
new MutationObserver(changes=>{
 for(const change of changes){
   for(const node of change.addedNodes){
     if(node.nodeType!==1 || !node.isConnected || node.closest('svg[data-badge],.art,.shine,[data-a9-film]'))continue;
     // Form status, amounts and ledger text have no artwork to decorate.
     if(!node.matches('svg,.pass,.m-sku,.quest-stage,.ticket-hero,.funds,.quest-art,.teamtop') &&
        !node.querySelector('svg,.pass,.m-sku,.quest-stage,.ticket-hero,.funds,.quest-art,.teamtop'))continue;
     schedule();return;
   }
 }
}).observe(document.body,{childList:true,subtree:true});
// Coalesce the initial shell and a fast public response into the same
// pre-paint pass. A slow response still gets a decorated placeholder.
schedule();
}
