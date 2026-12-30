import {t, state, fixture, usd, pad} from './ui.js';

const clock = seconds => {
  const at = new Date((seconds + 28800) * 1000);
  return pad(at.getUTCHours()) + ':' + pad(at.getUTCMinutes());
};
function gap(price){
  const diff=Number(fixture.detail.targetPriceUsdE8)-price;
  return (diff<0?t('高出目标 ','Above by '):t('距目标 ','Gap '))+usd(Math.abs(diff));
}

export function drawDetail(plot, data, change, animate) {
  const count=data.length-1;
  const low=Math.min(...data), high=Math.max(...data);
  const panel=plot.parentElement;
  const bounds=plot.nextElementSibling;
  const quote=panel.querySelector('.quote strong');
  const badge=panel.querySelector('.growth');
  const source=panel.querySelector('.chart-source span');
  const reset=source.nextElementSibling;
  const live=t('演示行情','Demo');
  const history=t('演示回看','Replay');
  const trailing=usd(data[count]);
  const readout=badge.querySelector('span');
  const compare=!!state.guide;
  badge.classList.toggle('comparing',compare);
  const summary=compare?gap(data[count]):change;
  const lowIndex=data.indexOf(low), highIndex=data.lastIndexOf(high);
  // Flat pre-opening quotes are a snapshot, not a two-hour forecast.
  const preOpen=state.shared?.stage==='wait'||state.shared?.stage==='warmup';
  const endTime=preOpen?state.round.stakeOpenAt:state.round.stakeOpenAt+7200;
  const time = i => clock(endTime - state.range * 60 * (1-i/count));
  // Keep the buttons (and keyboard focus) in place across viewport changes.
  if(!bounds.children.length || bounds.dataset.range!==String(state.range)){
    bounds.dataset.range=state.range;
    bounds.innerHTML=`<button data-idx="${lowIndex}" title="${time(lowIndex)} · UTC+8">${low===high?t('起点','Start'):t('低','Low')} <b>${usd(low)}</b></button>
      <button data-idx="${highIndex}" title="${time(highIndex)} · UTC+8">${low===high?t('当前','Now'):t('高','High')} <b>${usd(high)}</b></button>`;
  }
  plot.setAttribute('role','slider');
  plot.removeAttribute('aria-busy');
  plot.tabIndex=0;
  plot.removeAttribute('aria-hidden');
  const fullWidth = plot.clientWidth;
  const width = fullWidth - (fullWidth < 440 ? 60 : 70);
  const height = plot.clientHeight - 32;
  const target=Number(fixture.detail.targetPriceUsdE8);
  // Keep grid labels exact at five places, with breathing room around both extremes.
  const top=compare?Math.max(target,high):high;
  const unit=top-low>=70000?5000:1000;
  const delta = Math.max(1,Math.ceil((top-low) / (3.5*unit))) * unit;
  const lower = Math.round((top+low)/(2*unit))*unit - 2*delta;
  const upper = lower + 4*delta;
  const pixels = state.chartType==='pixels';
  const step = width / (pixels ? count+1 : count);
  const xs = i => Math.round((pixels?i+.5:i)*step*10)/10;
  const ys = value => Math.round(10 + (upper-value)*(height-10)/(upper-lower));
  const last = ys(data[count]);
  const ticks=width<235?2:4;
  const axis=Array.from({length:ticks+1},(_,i)=>
    `<text x="${xs(i*count/ticks)}" y="${height+24}" text-anchor="${!i?'start':i===ticks?'end':'middle'}">${time(i*count/ticks)}</text>`).join('');
  const grid = Array.from({length:5}, (_,i) => {
    const price = lower + i*delta;
    return `<path d="M0 ${ys(price)}H${width+6}" stroke="var(--line)" stroke-dasharray="3 5"/>
      <text x="${fullWidth-1}" y="${ys(price)+4}" text-anchor="end">${(price/1e8).toFixed(5)}</text>`;
  }).join('');
  const path = pixels ? '' : data.map((value,i) => [xs(i),ys(value)]).join(' ');
  const bars = pixels ? data.map((p,i) => {
    const w=step*.76, y=ys(p);
    return `<rect x="${xs(i)-w/2}" y="${y}" width="${w}" height="${height-y}" rx="${Math.min(3,w/2)}"/>`;
  }).join('') : '';
  plot.innerHTML = `<svg width="100%" height="100%" aria-hidden="true">
    <defs>
      <linearGradient id="column" x2="0" y2="1">
        <stop stop-color="var(--accent)"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".22"/>
      </linearGradient>
      <linearGradient id="mist" x2="0" y2="1">
        <stop stop-color="var(--accent)" stop-opacity=".34"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".01"/>
      </linearGradient>
      <pattern id="grid" width="7" height="7" patternUnits="userSpaceOnUse">
        <circle cx="3" cy="3" r="1" fill="var(--accent)" opacity=".135"/>
      </pattern>
      ${pixels?'':`<polygon id="area" points="0,${height} ${path} ${width},${height}"/>
        <polyline id="price-line" points="${path}" fill="none" stroke="var(--accent)" stroke-linejoin="round" stroke-linecap="round"/>`}
    </defs>
    ${grid}<g class="times">${axis}</g>
    <g><text x="${fullWidth-1}" y="${height+24}" text-anchor="end">UTC+8</text></g>
    <g class="trace ${animate && plot.dataset.pinned==null?'replot':''}">
    ${pixels ? `<g fill="url(#column)">${bars}</g>` :
      `<use href="#area" fill="url(#mist)"/>
       <use href="#area" fill="url(#grid)"/>
       <use href="#price-line" stroke-width="7" opacity=".105"/>
       <use href="#price-line" stroke-width="2.3"/>`}
    <g class="latest-point">
      <path d="M0,${last}H${xs(count)}" stroke="var(--accent)" stroke-dasharray="3 5" opacity=".4"/>
      <circle class="halo" cx="${xs(count)}" cy="${last}" r="10" fill="var(--accent)" opacity=".23"/>
      <circle cx="${xs(count)}" cy="${last}" r="5" fill="var(--accent)" stroke="var(--panel)" stroke-width="1.5"/>
    </g></g>
    <path class="price-rule" d="M0 0H${width+5}" stroke="var(--muted)" stroke-dasharray="3 4"/>
    ${compare?`<g class="target-guide" transform="translate(0 ${ys(target)})">
      <path d="M0 0H${width}" stroke="currentColor" stroke-width="1.25" stroke-dasharray="5 4"/>
      <rect x="0" y="-12" rx="8" width="139" height="24" fill="currentColor"/>
      <text x="9" y="4">${t('目标价','Target')}  ${usd(target)}</text></g>`:''}
    </svg><span class="cross"></span><output aria-hidden="true"></output>`;
  plot.setAttribute('aria-valuemin','0');
  plot.setAttribute('aria-valuemax',count);
  const output = plot.querySelector('output');
  const cross = plot.querySelector('.cross');
  const rule = plot.querySelector('.price-rule');
  const times=plot.querySelectorAll('.times text');
  const valueLabel = i => time(i) + ' · ' + usd(data[i]) + (compare?' · '+gap(data[i]):'') +
    (i===lowIndex?t(' · 最低价',' · Low'):i===highIndex?t(' · 最高价',' · High'):'');
  let idx = count;
  function show(i,pin=false) {
    const next = Math.max(0,Math.min(count,i));
    if(pin && plot.dataset.pinned!==String(next)) {
      plot.dataset.pinned=next;
      reset.hidden=false;
    }
    if (next === idx && plot.classList.contains('show')) return;
    idx = next;
    const x = xs(idx), y = ys(data[idx]);
    const stamp=time(idx);
    const pct=(data[idx]-data[0])*100/data[0];
    quote.textContent=usd(data[idx]);
    const label=idx===count?live:history;
    if(source.textContent!==label)source.textContent=label;
    badge.classList.add('reading');
    badge.setAttribute('aria-live','off');
    readout.textContent=compare?gap(data[idx]):(idx===count?t('区间 ','Change '):stamp+' · ')+(pct>0?'+':'')+pct.toFixed(2)+'%';
    plot.setAttribute('aria-valuenow',idx);
    plot.setAttribute('aria-valuetext',valueLabel(idx));
    cross.style.transform='translateX('+x+'px)';
    cross.style.setProperty('--point',y+'px');
    rule.setAttribute('transform','translate(0 '+y+')');
    output.textContent=stamp;
    const left=Math.max(0,Math.min(width-62,x-31));
    output.style.transform='translateX('+left+'px)';
    // Keep context around the cursor without measuring text on every move.
    times.forEach((tick,j)=>{
      const center=xs(j*count/ticks)+(j===0?18:j===ticks?-18:0);
      tick.style.opacity=Math.abs(center-left-31)<55?'0':'';
    });
    bounds.firstElementChild.setAttribute('aria-current',idx===lowIndex);
    bounds.lastElementChild.setAttribute('aria-current',idx===highIndex);
    plot.classList.add('show');
  }
  const hide = () => {
    delete plot.dataset.pinned;
    reset.hidden=true;
    plot.classList.remove('show');
    times.forEach(tick=>tick.style.opacity='');
    for(const button of bounds.children)button.removeAttribute('aria-current');
    quote.textContent=trailing;
    source.textContent=live;
    badge.classList.remove('reading');
    readout.textContent=summary;
    badge.setAttribute('aria-live',compare?'off':'polite');
    idx=count;
    plot.setAttribute('aria-valuenow',count);
    plot.setAttribute('aria-valuetext',valueLabel(count));
  };
  if(plot.dataset.pinned!=null)show(Number(plot.dataset.pinned),true);
  else hide();
  reset.onclick=()=>{
    plot.focus({preventScroll:true});
    hide();
  };
  bounds.onclick=e=>{
    const button=e.target.closest('[data-idx]');
    if(!button)return;
    plot.focus({preventScroll:true});
    show(Number(button.dataset.idx),true);
  };
  let left;
  plot.onpointerenter=()=>{left=plot.getBoundingClientRect().left};
  plot.onpointermove = plot.onpointerdown = e => {
    if(!e.isPrimary || e.type==='pointerdown' && e.button!==0)return;
    if(e.type==='pointerdown'||left==null)left=plot.getBoundingClientRect().left;
    if(e.type==='pointerdown'){
      plot.setPointerCapture(e.pointerId);
      plot.focus({preventScroll:true});
    }
    const drag=plot.hasPointerCapture(e.pointerId);
    if(!drag && plot.dataset.pinned!=null)return;
    const offset=e.clientX-left;
    if(!drag && offset>width+8){
      if(plot.classList.contains('show'))hide();
      return;
    }
    show(Math.round(offset/step-(pixels ? .5 : 0)),drag);
  };
  plot.onfocus = () => {if(plot.matches(':focus-visible'))show(idx)};
  plot.onpointercancel=hide;
  plot.onpointerleave=()=>{if(plot.dataset.pinned==null)hide()};
  panel.onfocusout=e=>{
    if(plot.dataset.pinned==null || (e.relatedTarget && !panel.contains(e.relatedTarget)))hide();
  };
  panel.onkeydown=e=>{
    if(e.key==='Escape' && plot.classList.contains('show')){
      e.preventDefault();
      if(e.target===reset)plot.focus({preventScroll:true});
      hide();
    }
  };
  plot.onkeydown = e => {
    const jump=Math.max(1,Math.round(count/10));
    const next={ArrowRight:idx+1,ArrowLeft:idx-1,ArrowUp:idx+1,ArrowDown:idx-1,
      PageUp:idx+jump,PageDown:idx-jump,Home:0,End:count}[e.key];
    if (Number.isInteger(next)) {
      e.preventDefault();
      show(next,true);
    }
  };
}
