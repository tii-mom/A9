import {firstTime} from './first-clock.js';
import {icon} from './primitives.js';
import {usd} from './money.js';

const pad = n=>String(n).padStart(2,'0');
const date = time=>{
  const d=new Date(time+28800000);
  return d.toISOString().slice(0,16).replace('T',' ')+(d.getUTCSeconds()?':'+pad(d.getUTCSeconds()):'')+' UTC+8';
};
const bell = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.7" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 6-3 8-3 8h18s-3-2-3-8M10 21h4"/></svg>';
const gift = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M4 11v10h16V11M2 7h20v4H2zM12 7v14M12 7C1 7 5-4 12 7S23 7 12 7"/></svg>';

export function phaseName(t,phase) {
  return phase==='countdown'?t('第 1 轮 · 7 天全民准备期','Round 1 · 7-day warm-up'):
    phase==='early'?t('第 1 轮 · 计划已公布','Round 1 · Scheduled'):
    t('第 1 轮 · 开轮准备','Round 1 · Preparation');
}
function title(t,phase) {
  return ({
    pending:t('开放时间待公布','Opening time to be announced'),
    early:t('计划开放锁仓','Scheduled opening'),
    countdown:t('距开放锁仓','Staking opens in'),
    verifying:t('正在核实开轮状态','Checking round status'),
    waiting:t('暂未开放锁仓','Staking has not opened'),
    unsynced:t('暂时无法核实，请刷新','Unable to verify. Refresh to check.'),
    paused:t('锁仓暂停，仅可查记录','Staking paused · Records only'),
    open:t('已开放锁仓 · 距锁仓截止','Staking open · Closes in'),
    closing:t('临近截止 · 已停止新签','Closing · New signatures paused'),
    closed:t('锁仓已截止','Staking closed'),
  })[phase]||'';
}
function digits(s) {
  return [Math.floor(s/86400),Math.floor(s/3600)%24,Math.floor(s/60)%60,s%60].map(pad);
}
function displayTime(data) {
  const time=firstTime(data);
  const c=data.config, surface=globalThis.document?.documentElement?.dataset?.surface;
  if(time.phase==='open' && (c.paused || c.emergencyPaused || c.degraded || c.stale ||
      c.questCards?.enabled===false || c.questCards?.stakeEnabled===false ||
      c.contracts?.stakingEnabled===false || c.checkoutChannels?.[surface]===false ||
      data.rawRounds?.find(row=>row.roundId===1)?.paused)) time.phase='paused';
  return time;
}
export function clockBlock(t,data,time=displayTime(data)) {
  const {phase,seconds,target,start}=time;
  const active=seconds!=null;
  const [d,h,m,s]=active?digits(seconds):[];
  const text=active?`<div class="first-count" role="timer" aria-live="off"><b>${d}</b><small>${t('天','d')}</small><b>${h}</b><i>:</i><b>${m}</b><i>:</i><b>${s}</b></div>`:'';
  const retry=['unsynced','waiting'].includes(phase);
  const prefix=data.first?t('计划 ','Planned '):t('截止 ','Closes ');
  return `<div class="plan-clock" data-phase="${phase}">
    <div class="first-label">${icon('timer',16)}${title(t,phase)}${retry?`<button data-action="refresh" aria-label="${t('刷新','Refresh')}">${icon('refresh',17)}</button>`:''}</div>
    ${text}${target?`<div class="first-date">${prefix}${date(target)}</div>`:''}
    ${phase==='early'?`<div class="first-date">${t('准备期开始 ','Preparation starts ')}${date(start)}</div>`:''}
    <small class="first-change" role="status">${data.first?.changed?t('开放时间已更新','Opening time updated'):''}</small>
  </div>`;
}

// Only replace markup on a change of phase, date or synchronisation status.
// The four digit groups are independent text nodes. Never re-deal on a tick.
export function paintClocks(t,data,stale=false) {
  const time=displayTime(data);
  if(stale) Object.assign(time,{phase:'unsynced',seconds:null,delay:null});
  const parts=time.seconds==null?[]:digits(time.seconds);
  for (const block of document.querySelectorAll('.plan-clock')) {
    const key=[time.phase,time.target,!!data.first?.changed].join('/');
    if(block.dataset.clock!==key) {
      const temp=document.createElement('template');
      temp.innerHTML=clockBlock(t,data,time);
      const el=temp.content.firstElementChild;
      el.dataset.clock=key;
      block.replaceWith(el);
    } else block.querySelectorAll('.first-count b').forEach((node,i)=>{
      if(node.textContent!==parts[i]) node.firstChild.data=parts[i];
    });
  }
  const label=document.querySelector('[data-first-label]');
  if(label && label.textContent!==phaseName(t,time.phase)) label.textContent=phaseName(t,time.phase);
  return time;
}

export function reminderButton(t,primary=false) {
  return `<button class="plan-reminder${primary?' btn primary':''}" data-action="plan-reminder" aria-haspopup="dialog">${bell}<span>${primary?t('开轮时提醒我','Remind me at opening'):t('开轮提醒','Reminder')}</span></button>`;
}
// Only quote both values supplied by the service. Reject inconsistent pairs.
export function launchQuote(config) {
  const {p0UsdE8,estimatedTargetPriceUsdE8,targetMultiplierBps:bps}=config||{};
  const usable=v=>typeof v==='string' && /^[1-9]\d{0,17}$/.test(v);
  return usable(p0UsdE8) && usable(estimatedTargetPriceUsdE8) &&
    Number.isSafeInteger(bps) && bps>=13000 && bps<=20000 &&
    BigInt(p0UsdE8)*BigInt(bps)/10000n===BigInt(estimatedTargetPriceUsdE8);
}
export function prepare(t,data) {
  const q=data.config.questCards;
  const n=q?.enabled===true && Number.isSafeInteger(q.newbieFreeCount) && q.newbieFreeCount>0?q.newbieFreeCount:null;
  const price=data.config.estimatedTargetPriceUsdE8;
  const valid=launchQuote(data.config);
  const priceText=valid?usd(price).replace(/0+$/,'').replace(/\.$/,''):t('待公布','Pending');
  return {
    name:`<span data-first-label>${phaseName(t,firstTime(data).phase)}</span>`,
    prices:clockBlock(t,data)+`<div class="first-target">${icon('target',14)}${t('首轮参考目标价','Indicative target')} <b>${priceText}</b></div>`,
    gift:`<div class="first-actions"><a href="#/rewards?view=benefits&amp;gift=starter">${gift}${n?t('免费领 '+n+' 张新人卡','Get '+n+' starter cards'):t('查看领卡资格','Check eligibility')}</a>${reminderButton(t)}</div>`,
    cta:`<a class="btn primary" data-plan-start href="#/round?plan=edit">${t('提前选择冲关卡','Choose cards early')}${icon('arrowRight')}</a>
      <small>${t('先试选，不扣款。开轮后再确认锁仓。','Try for free. Confirm staking after opening.')}</small>`,
  };
}

// A dedicated opt-in contract only. The production site has no such channel
// until the corresponding service is enabled. Never call warm-up or rewards.
export async function openReminder({t,show,button,data,modal,current}) {
  show(t('开轮提醒','Opening reminder'),`<section class="first-consent">
    <p>${t('仅在第 1 轮实际开放且仍可锁仓时提醒一次。改期不提前发送。','One reminder when Round 1 is open for staking. A delay postpones the reminder.')}</p>
    <p>${t('提醒与预选、领卡和结算通知相互独立，可随时取消。','Independent of plans, gifts and settlement alerts. Cancel at any time.')}</p>
    <p data-channel hidden></p><strong role="status"></strong><button class="btn primary" hidden></button></section>`,'',button);
  const box=modal.querySelector('.first-consent'),status=box.querySelector('strong'),action=box.querySelector('button');
  const valid=()=>current() && box.isConnected && modal.open;
  const unavailable=t('提醒暂不可用','Reminders unavailable');
  if(!data.first?.reminders){ status.textContent=unavailable; return; }
  async function request(enabled) {
    const send=enabled!==undefined;
    const res=await fetch('/api/opening-reminders/1',{method:send?'PUT':'GET',credentials:'same-origin',
      mode:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
      headers:send?{'Content-Type':'application/json'}:{},signal:AbortSignal.timeout(8000),
      body:send?JSON.stringify({enabled,authorized:enabled}):undefined});
    const result=await res.json(),r=result?.data;
    if(!res.ok || res.redirected || result?.ok!==true || r?.roundId!==1 || r.network!==data.network ||
      r.event!=='STAKING_OPEN' || typeof r.enabled!=='boolean' || r.authorized!==r.enabled ||
      (send && r.enabled!==enabled)) throw Error(result?.error?.code);
    if(!send && valid()){
      const channel=box.querySelector('[data-channel]');
      channel.hidden=r.channel!=='local';
      channel.textContent=channel.hidden?'':t('仅送到此浏览器的本地收件箱，不发送真实消息。','Only the local inbox in this browser receives this alert. No messages are sent.');
    }
    return r.enabled;
  }
  async function update(value) {
    if(!valid()) return;
    action.disabled=true;
    status.textContent=t('正在核对…','Checking…');
    try {
      if(value!==undefined) await request(value);
      if(!valid()) return;
      const enabled=await request();
      if(!valid()) return;
      if(value!==undefined && value!==enabled) throw Error();
      status.textContent=enabled?t('已设置提醒','Reminder enabled'):value===false?t('提醒已取消','Reminder cancelled'):t('提醒未开启','Reminder off');
      action.textContent=enabled?t('取消开轮提醒','Cancel reminder'):t('授权并开启提醒','Allow and enable');
      action.onclick=()=>update(!enabled);
      for(const btn of document.querySelectorAll('.plan-reminder')) {
        btn.querySelector('span').textContent=enabled?t('已设置提醒','Reminder on'):btn.classList.contains('primary')?t('开轮时提醒我','Remind me at opening'):t('开轮提醒','Reminder');
      }
    } catch(e) {
      if(!valid()) return;
      status.textContent=e.message==='PERMISSION_DENIED'?t('未获授权，提醒未开启','Permission denied. Reminder off.'):
        e.message==='CHANNEL_UNAVAILABLE'?unavailable:t('未能确认，请重试','Could not confirm. Please retry.');
      action.textContent=t('重新核对','Check again');
      action.onclick=()=>update();
    }
    action.hidden=false;
    action.disabled=false;
  }
  await update();
}
