import {state, t, icon, usd, fixture} from './ui.js';

const prices = state.round.demoRacePrices.map(p => Math.round(p * 1e8));

const ranges = () => [[30,t('30 分','30m')],[60,t('1 小时','1h')],[120,t('本轮','Round')]];
const windows = new Map([30,60,120].map(minutes=>[minutes,prices.slice(-minutes * (prices.length - 1) / 120 - 1)]));
const series = () => windows.get(state.range);
const typeLabel = () => state.chartType==='line' ? t('切换到柱状图','Show bar chart') : t('切换到折线图','Show line chart');
const toggleLabel = () => state.expanded ? t('收起行情图','Collapse price chart') : t('展开行情图','Expand price chart');
const toggleText = () => state.expanded ? t('收起','Hide') : t('行情','Chart');
let renderer, loading, failed;
function growth() {
  const data=series();
  const change=(data.at(-1)-data[0])*100/data[0];
  const range=ranges().find(([value])=>value===state.range)[1];
  return `${range} ${change>0?'+':''}${change.toFixed(2)}%`;
}

export function chart(mini=false) {
  const {priceUsdE8,targetPriceUsdE8} = fixture.detail;
  state.guide ??= matchMedia('(min-width:761px)').matches;
  const target=`<button class="quest-target" data-action="metrics" data-key="target" aria-haspopup="dialog">
      ${mini?`<span class="target-caption">${icon('target',17)}${t('A9 目标价','A9 target price')}</span>`:icon('target',17)+t('目标价','Target')}<b>${usd(targetPriceUsdE8)}</b>
    </button>`;
  return `<section class="chart panel ${state.expanded?'expanded':''}">
    <button type="button" class="chart-toggle" data-action="expand" aria-expanded="${!!state.expanded}" aria-controls="plot" aria-label="${toggleLabel()}"><span class="chart-label">${toggleText()}</span>${icon('chevronRight',17)}</button>
    ${mini?'':target}
    <div class="chart-head">
      <h2><i aria-hidden="true"></i>A9 <span>/ USD</span><span class="mini-source"> · ${t('演示','Demo')}</span></h2>
      <span class="growth" aria-live="polite">${icon('trend',16)}<span>${growth()}</span></span>
      ${mini?target:''}
    </div>
    <div class="quote"><strong>${usd(priceUsdE8)}</strong>
      <div class="ranges" style="--index:${ranges().findIndex(([v])=>v===state.range)}">
      ${ranges().map(([v,label]) =>
        `<button data-action="range" data-min="${v}" aria-pressed="${state.range===v}">${label}</button>`).join('')}
      <button data-action="guide" class="chart-guide" aria-pressed="${!!state.guide}" aria-label="${t('对照目标价','Compare target price')} ${usd(targetPriceUsdE8)}" title="${t('对照目标价','Compare target price')}">${icon('target',19)}</button>
      <button data-action="chart-type" class="chart-type" aria-label="${typeLabel()}" title="${typeLabel()}">${icon(state.chartType==='line'?'chart':'line',18)}</button>
      </div>
    </div>
    <div class="compact-price">${t('模拟现价','Demo price')} <b>${usd(priceUsdE8)}</b></div>
    <div id="plot" class="plot" aria-label="${t('演示价格，UTC+8。拖动或按方向键逐点回看，按 Esc 返回最新价','Demo prices, UTC+8. Drag or use arrow keys to explore. Escape returns to the latest price.')}"></div>
    <div class="bounds"></div>
    <div class="pass-goal"><div>${t('12 小时内，至少 <b>8 小时</b>均价达标','<b>8</b> of <b>12</b> hourly averages to pass')}</div>
      <div class="chart-source"><span>${t('模拟行情','Demo')}</span>
        <button hidden title="${t('返回最新价','Return to latest price')}" aria-label="${t('返回最新价','Return to latest price')}">${icon('x',15)}</button>
      </div></div>
  </section>`;
}

// A fast second tap starts from the card's current on-screen position.
const movingRows=new WeakMap();
export function switchChart(key,control) {
  const panel=control.closest('.chart');
  const slide=key==='expand' && panel.animate && !matchMedia('(prefers-reduced-motion:reduce)').matches;
  const rows=slide && [...panel.parentElement.children]
    .filter(el=>el.offsetTop>panel.offsetTop)
    .map(el=>[el,el.getBoundingClientRect().top]);
  if(key==='expand') {
    state.expanded=!state.expanded;
    control.setAttribute('aria-expanded',state.expanded);
    control.setAttribute('aria-label',toggleLabel());
    control.querySelector('.chart-label').textContent=toggleText();
    panel.classList.toggle('expanded',state.expanded);
  } else if(key==='guide') {
    state.guide=!state.guide;
    control.setAttribute('aria-pressed',state.guide);
  } else if(key==='range') {
    if (Number(control.dataset.min)===state.range) return;
    state.range=Number(control.dataset.min);
    delete panel.querySelector('.plot').dataset.pinned;
    control.parentElement.style.setProperty('--index',ranges().findIndex(([v])=>v===state.range));
    for(const button of control.parentElement.querySelectorAll('[data-min]')) {
      button.setAttribute('aria-pressed',button===control);
    }
  } else {
    state.chartType=state.chartType==='line'?'pixels':'line';
    control.title=typeLabel();
    control.setAttribute('aria-label',control.title);
    control.innerHTML=icon(state.chartType==='line'?'chart':'line',18);
  }
  draw(true);
  if (slide) {
    for (const [el] of rows) movingRows.get(el)?.cancel();
    const moves=rows.map(([el,top])=>[el,top,el.getBoundingClientRect().top]);
    for(const [el,from,to] of moves) {
      if(Math.min(from,to)>innerHeight || Math.abs(from-to)<1)continue;
      movingRows.set(el,el.animate([{translate:'0 '+(from-to)+'px'},{translate:'0 0'}],
        {duration:245,easing:'cubic-bezier(.19,.75,.21,1)'}));
    }
  }
}

function sparkline(plot,data) {
  const count=data.length-1, low=Math.min(...data), high=Math.max(...data);
  const width=Math.max(1,plot.clientWidth-8);
  const dots=data.map((v,i)=>[(i*width/count).toFixed(1), (41-(v-low)*32/(high-low||1)).toFixed(1)]);
  const path=dots.join(' ');
  plot.innerHTML=`<svg viewBox="0 0 ${width+8} 50" width="100%" height="100%" stroke-width="1.8" preserveAspectRatio="none" aria-hidden="true">
    <linearGradient id="mini" x2="0" y2="1"><stop stop-color="var(--accent)" stop-opacity=".36"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient>
    <polygon points="0,49 ${path} ${width},49" fill="url(#mini)"/>
    <use href="#spark" stroke-width="5" opacity=".1"/>
    <polyline id="spark" points="${path}" stroke="var(--accent)" fill="none" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
    <circle cx="${width}" cy="${dots.at(-1)[1]}" r="7" fill="var(--accent)" opacity=".22"/><circle cx="${width}" cy="${dots.at(-1)[1]}" r="3.8" fill="var(--accent)" stroke="var(--panel)" stroke-width="1.2"/></svg>`;
}

export function draw(animate=false) {
  const plot = document.querySelector('.plot');
  if (!plot) return;
  const compact = plot.clientHeight < 80;
  plot.classList.remove('show');
  const data = series();
  if (!compact && renderer) return renderer(plot,data,growth(),animate);
  if (compact) {
    const toggle=plot.parentElement.querySelector('.chart-toggle');
    if (plot.parentElement.contains(document.activeElement) && document.activeElement!==toggle) {
      toggle.focus({preventScroll:true});
    }
    delete plot.dataset.pinned;
    plot.parentElement.querySelector('.quote strong').textContent=usd(data.at(-1));
    plot.removeAttribute('aria-busy');
    const bounds=plot.nextElementSibling;
    const badge=plot.parentElement.querySelector('.growth');
    const readout=badge.querySelector('span');
    const source=plot.parentElement.querySelector('.pass-goal span');
    source.textContent=t('模拟行情','Demo');
    source.nextElementSibling.hidden=true;
    source.nextElementSibling.onclick=null;
    badge.classList.remove('comparing','reading');
    badge.setAttribute('aria-live','polite');
    readout.textContent=growth();
    bounds.replaceChildren();
    bounds.onclick=null;
    plot.parentElement.onfocusout=null;
    plot.parentElement.onkeydown=null;
    sparkline(plot,data);
    for(const attr of ['role','aria-valuemin','aria-valuemax','aria-valuenow','aria-valuetext'])plot.removeAttribute(attr);
    plot.removeAttribute('tabindex');
    plot.setAttribute('aria-hidden','true');
    plot.onpointerenter=plot.onpointerleave=plot.onpointermove=plot.onpointerdown=
    plot.onfocus=plot.onpointercancel=plot.onkeydown=null;
    return;
  }
  sparkline(plot,data);
  plot.removeAttribute('aria-hidden');
  plot.setAttribute('aria-busy','true');
  if (loading) return;
  // Failed module URLs can stay cached. Request a fresh copy of the same build on retry.
  loading=failed ? import(new URL('./shared-chart-detail.js?retry='+Date.now(),import.meta.url)) : import('./chart-detail.js');
  loading.then(module=>{
    renderer=module.drawDetail;
    draw(animate);
  },()=>{
    failed=true;
    loading=null;
    const current=document.querySelector('.plot[aria-busy]');
    if(!current)return;
    current.removeAttribute('aria-busy');
    current.innerHTML=`<button class="btn">${t('图表加载失败，点此重试','Chart unavailable. Retry')}</button>`;
    current.firstChild.onclick=()=>draw(true);
  });
}
