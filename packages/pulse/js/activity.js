// Only the loopback demo imports this module. Keep the order under the pointer stable.
import {state,t,toast} from './ui.js';
const fmt=n=>Number(n||0).toLocaleString('en-US');
import {raw as money} from './money.js';
const who=n=>'SIM·'+String(n).padStart(4,'0');
const set=(sel,value)=>{const e=document.querySelector(sel);if(e&&e.textContent!==String(value))e.textContent=value};
const field=(k,v)=>set('[data-flow="'+k+'"]',v);
const rates={pause:0,normal:1,fast:3};
let request=0;
export function flowPanel(w){
 const s=w.sim;
 if(!s)return '';
 const control=(id,label)=>'<button type="button" data-action="m-pace" data-id="'+id+'" aria-pressed="'+(s.rate===rates[id])+'">'+label+'</button>';
 const metric=(id,name)=>'<div><small>'+name+'</small><b data-flow="'+id+'">—</b></div>';
 queueMicrotask(()=>update());
 return `<section class="flow-live">
 <div class="flow-bar"><b data-flow="status">${t('动态模拟','Simulation')}</b>
 ${state.shared.host?'<div class="flow-switch">'+control('pause',t('暂停','Pause'))+control('normal','1×')+control('fast','3×')+'</div>':''}</div>
 <a class="flow-data" href="/web/economy.html"><span>${t('实时经济看板','Live dashboard')} ↗</span><span data-flow="timer"></span></a>
 <div class="flow-figures">${metric('list',t('新挂','Listed'))}${metric('purchase',t('成交','Sold'))}${metric('cancel',t('撤单','Cancelled'))}${metric('buy',t('购盒','Boxes'))}${metric('stake',t('冲关','Stakes'))}</div>
 <div class="flow-trend"><span data-flow="net"></span><svg viewBox="0 0 160 28" preserveAspectRatio="none" aria-hidden="true"><polyline points="" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg></div>
 <div class="flow-news" data-flow="event">…</div>
 <div class="flow-own" data-flow="mine"></div>
 <details><summary data-flow="summary">${t('查看市场详情','Market details')}</summary>
 <p data-flow="depth"></p><div class="flow-recent" data-flow="history"></div><p data-flow="activity"></p><p data-flow="suspended"></p>
 <p>${t('2 万名模拟用户分批交易，也可能买走你的挂单。可用余额不足 100 A9 时，新人卡挂单暂停。每轮解锁 7 天奖金。可在看板关闭自动跨轮，改由 T9「模拟」手动推进。','20,000 simulated users act in batches. Offers pause below 100 A9. Your listings can sell. Change auto rounds in the dashboard. Each round advances vesting by seven days. Use T9 for manual control.')}</p>
 </details></section>`;
}
function draw(s){
 const w=s.market;
 Object.assign(state.shared.world,{...w,group:state.shared.world.group,sim:{seq:s.seq,rate:s.rate,counts:s.counts}});
 set('[data-market=total]',fmt(w.total));set('[data-market=sellers]',fmt(w.sellers));set('[data-market=floor]',w.floor||'—');
 const meter=document.querySelector('.world-meter meter');if(meter)meter.value=w.total?w.atFloor/w.total*100:0;
 field('low',t('最低价 ','At low ')+fmt(w.atFloor)+t(' 张',''));field('above',t('更高价 ','Above ')+fmt(w.total-w.atFloor)+t(' 张',''));
 field('filled',t('累计成交 ','Sold ')+fmt(w.filled)+t(' 张',''));
 field('available',t('可买 ','Available ')+fmt(w.canBuy)+t(' 张',''));
 const last=Math.max(1,Math.ceil(w.canBuy/24)),page=Number(document.querySelector('#world-page')?.defaultValue||1);
 field('last',fmt(last));
 const nav=document.querySelectorAll('.world-nav button');
 if(nav.length===5){nav[4].dataset.id=last;nav[4].disabled=page===last;nav[3].disabled=page>=last}
 field('timer',s.clock.auto?({wait:t('开轮','Open'),warmup:t('开轮','Open'),lock:t('锁仓结束','Close'),price:t('结算','Settle'),settle:t('下一轮','Next')})[s.stage]+' · '+s.clock.left+t(' 模拟秒','s'):t('手动跨轮','Manual'));
 field('status',s.fault?t('异常暂停','Stopped'):!s.rate?t('已暂停','Paused'):t('2 万人模拟','20k live')+' · '+s.rate+'×');
 document.querySelectorAll('[data-action=m-pace]').forEach(b=>b.setAttribute('aria-pressed',String(rates[b.dataset.id]===s.rate)));
 for(const k of ['list','purchase','cancel','buy','stake'])field(k,fmt(s.recent[k]));
 const points=s.series.map(x=>x.n),net=w.total-(points[0]??w.total);
 field('net',t('近 ','Last ')+Math.min(60,s.seq)+t(' 模拟秒 · 在售 ','s · Active ')+(net>0?'+':'')+fmt(net));
 const lo=Math.min(...points),hi=Math.max(...points);
 document.querySelector('.flow-trend polyline')?.setAttribute('points',points.map((n,i)=>[i*160/Math.max(1,points.length-1),hi===lo?14:26-(n-lo)*24/(hi-lo)].join(',')).join(' '));
 const e=s.events[0];
 const name={list:t('挂售','Listed'),cancel:t('撤单','Cancelled'),purchase:t('买入','Bought'),buy:t('购买秘境','Bought'),open:t('开启秘境','Opened'),stake:t('冲关','Staked'),exit:t('解押','Exited'),claim:t('领取','Claimed')};
 const names={chest_v3_bronze:t('脉冲','Pulse'),chest_v3_resonance:t('共振','Resonance'),chest_v3_shift:t('跃迁','Shift'),chest_v3_prism:t('奇点','Singularity')};
 Object.assign(names,{chest_v3_pulse2:names.chest_v3_bronze,chest_v3_resonance2:names.chest_v3_resonance,
  chest_v3_shift2:names.chest_v3_shift,chest_v3_prism2:names.chest_v3_prism});
 for(const tier of ['pulse','resonance','shift','prism'])names['chest_v3_'+tier+'3']=names['chest_v3_'+tier+'2'];
 const describe=x=>who(x.person)+'  '+(name[x.kind]||t('资产变动','Transfer'))+' · '+(x.price?money(x.price)+' A9':x.kind==='open'||x.kind==='buy'?(names[x.sku]||'')+' × '+x.qty:t('金库','Vault'));
 field('event',e?describe(e):t('等待第一笔动态','Waiting for activity'));
 field('history',s.events.slice(1).map(x=>describe(x)+(x.peer?'  ←  '+who(x.peer):'')).join('\n'));
 field('mine',s.mine?t('你的卡已售出 · ','Your card sold · ')+money(s.mine.price)+' A9 · '+who(s.mine.person):'');
 field('summary',t('第 ','R')+s.round+t(' 轮 · ',' · ')+(s.wait?t('距开轮 ','Opens in ')+s.wait+t(' 模拟秒','s'):fmt(s.playing)+t(' 人在冲关',' active'))+t(' · 供需详情',' · Details'));
 field('depth',t('最低四档（A9 × 张）  ','Price × offers  ')+s.depth.map(x=>money(x.price)+' × '+fmt(x.n)).join('  /  '));
 const c=s.counts;
 field('activity',t('本场累计 · 挂售 ','Total · Listed ')+fmt(c.list)+t(' · 撤单 ',' · Pulled ')+fmt(c.cancel)+t(' · 购盒 ',' · Boxes ')+fmt(c.buy)+t(' · 已开 ',' · Opened ')+fmt(c.open));
 field('suspended',t('余额不足暂停 ','Paused offers ')+fmt(s.inactive)+t(' 张 · 已轮到 ',' · Evaluated ')+fmt(s.checked)+' / 20,000'+t(' 人',''));
 for(const b of document.querySelectorAll('.world-offer [data-action=m-buy]')){
  const off=s.closed?.includes(b.dataset.id);if(!s.closed)continue;
  b.disabled=off;b.textContent=off?t('已失效','Closed'):t('买卡','Buy');
 }
}
async function update(action){
 const panel=document.querySelector('.flow-live');
 if(!panel||document.hidden&&!action)return;
 const id=++request;
 const query=new URLSearchParams();
 document.querySelectorAll('.world-offer [data-action=m-buy]').forEach(b=>query.append('order',b.dataset.id));
 try{
  const r=await fetch('/api/demo/'+(action?'pace':'live?'+query),action?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action})}:{cache:'no-store'});
  if(!r.ok)throw Error();
  const s=await r.json();
  if(id===request&&panel.isConnected)draw(s);
 }catch{if(id===request){field('status',t('同步中断','Offline'));if(action)toast(t('速度未确认，请重试','Try again'))}}
}
export const pace=action=>update(action);
if(!state.shared.standalone){
 setInterval(()=>update(),2000);
 document.addEventListener('visibilitychange',()=>update());
}
