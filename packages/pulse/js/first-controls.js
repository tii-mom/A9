import {clockBlock,paintClocks,reminderButton} from './preparation-ui.js';

export const firstOpen = data=>data?.roundId===1 && data.state==='STAKING_OPEN';
export function planView(data,{route,query}) {
  if(route.path!=='/round' || query.view==='stakes') return;
  if(!data?.first && (!firstOpen(data) || data.config.firstRound?.enabled===false)) return;
  if(query.plan==='saved' || query.plan==='edit' && !data.first) return 'saved';
  return query.plan==='edit'?'edit':'home';
}

export function syncFirst(data,app,t,stale) {
  if(!app.querySelector('.first-prep,.first-open,[data-plan-view]') && !document.querySelector('.first-details')) return;
  const time=paintClocks(t,data,stale);
  if(!firstOpen(data)) return time;
  const stopped=time.phase==='paused';
  const active=time.phase==='open' && !stopped;
  const label=stopped?t('锁仓暂停','Staking paused'):
    active?t('已开放锁仓','Staking open'):time.phase==='closing'?t('临近截止 · 已停止新签','No new signatures'):
    time.phase==='closed'?t('锁仓已截止','Staking closed'):t('暂时无法核实','Unable to verify');
  const status=app.querySelector('.actual-deadline');
  const end=new Date(data.stakeCloseAt+28800000).toISOString().slice(0,19).replace('T',' ');
  const value=label+' · '+t('截止 ','Until ')+end+' UTC+8';
  if(status && status.textContent!==value) status.textContent=value;
  const review=app.querySelector('.plan-next a[href*="view=stakes"]');
  if(review) {
    const href=active?'#/round?view=stakes&from=plan':'#/round?view=stakes';
    if(review.hash!==href) {
      review.textContent=active?t('核对本轮记录与实卡','Check records and cards'):t('查看锁仓记录','View stakes');
      review.href=href;
    }
  }
  const button=app.querySelector('[data-action=my-stakes]');
  const next=active?t('查看冲关卡与锁仓','View cards & stakes'):t('查看锁仓记录','View stakes');
  if(button?.firstChild?.nodeType===3 && button.firstChild.data!==next) button.firstChild.data=next;
  return time;
}

// Back from an editor discards just the in-memory changes. A previous draft
// remains available. No automatic submission or login on back navigation.
let back;
function returnFromPlan() {
  const modal=document.querySelector('dialog[open]');
  if(modal) return modal.close();
  location.hash=document.querySelector('.plan-top a')?.hash||'#/round';
}
export function planBack(enabled) {
  const key=globalThis.Telegram?.WebApp?.BackButton;
  if(key===back && enabled) return;
  try{
    if(back){back.offClick(returnFromPlan);back.hide();back=null;}
    if(key && enabled){key.onClick(returnFromPlan);key.show();back=key;}
  } catch { /* The on-screen return button stays available. */ }
}

export function installPlan({app,match,data,t,experience,surface,show,restorePlan,tickClock}) {
  const view=planView(data,match);
  if(surface==='mini') planBack(view==='edit'||view==='saved');
  if(!view) return;
  const host=app.querySelector(view==='home'?'.tx-quest':'[data-plan-view]');
  if(!host) return;
  if(view!=='home' && experience.suspended?.()) {
    host.setAttribute('role','status');
    host.textContent=t('正在核实当前账户…','Checking this session…');
    return;
  }
  const wallet=experience.owner();
  const hash=location.hash;
  const current=()=>host.isConnected && hash===location.hash && wallet===experience.owner() && !document.hidden;
  const timing=view==='saved'?clockBlock(t,data):'';
  experience.plans.mountPlan({host,t,data,wallet,getCards:experience.readCards,checkOwner:experience.checkPlanOwner,current,view,
    surface,show,timing,reminder:reminderButton(t,true),restorePlan}).then(()=>{
    if(current() && view==='saved') tickClock();
  }).catch(()=>{
    if(current() && view!=='home') {
      const link=document.createElement('a');
      link.href='#/round';
      link.textContent=t('暂时无法读取预选，返回首页重试','Plan unavailable. Return to Quest and retry.');
      host.replaceChildren(link);
    }
  });
}
