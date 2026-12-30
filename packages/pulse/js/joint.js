// Only imported by the isolated Pulse demo bundle.
import {loadDemoCards,applyDemoInitialState,demoRoundReport,demoEarlyExit,demoFundsClaim} from './demo-data.js';
import {setDemoShelf,demoBuyChest,demoOpenBoxes,demoBuyQuestCardListing,demoListQuestCard,demoCancelQuestCardListing,demoFuseQuestCards} from './demo-market.js';
let model,pending=false,board;

// The exported static demo has no joint host. Keep its state in memory and
// never fall back to it after a malformed snapshot or a failed shared action.
function localAction(action,data){
 switch(action){
  case 'exit':return demoEarlyExit(model,data.round);
  case 'claim':return demoFundsClaim(model,data.address,data.cutoff);
  case 'buy':return demoBuyChest(model,data.sku,data.qty);
  case 'open':return demoOpenBoxes(model,[data]);
  case 'purchase':return demoBuyQuestCardListing(data.id,model);
  case 'list':return demoListQuestCard(data.id,data.ask);
  case 'cancel':return demoCancelQuestCardListing(data.id);
  case 'fuse':return demoFuseQuestCards(model,data.ids);
  case 'avatar':model.shared.avatar=data.id;return;
  default:throw Error('Unsupported standalone demo action');
 }
}
function hydrate(snapshot){
 const {settings,...ledger}=snapshot.state;
 Object.assign(model,ledger,{shared:snapshot.profile});
 model.settings.pulseAvatar=snapshot.profile.avatar;
 model.shared.after=snapshot.inventory.after;
 loadDemoCards(snapshot.inventory);
 setDemoShelf(model,snapshot.boxes,true);
}
export function initJoint(state){
 model=state;
 const initial=document.getElementById('joint-data');
 if(!initial){
  applyDemoInitialState(state);
  const {team,user,round}=state;
  state.shared={standalone:true,stage:'lock',round:round.currentRound,peerStake:'0',name:'A9',account:user.shortAddress,
   avatar:1,starter:{owned:0,listed:0},history:[2,1].map(demoRoundReport),board:[],assists:team.directInvites,
   team:{name:team.name,id:team.id,members:team.membersActive},members:team.topMembers,squadStake:team.teamStakedTon};
  return;
 }
 hydrate(JSON.parse(initial.textContent));initial.remove();
 board=typeof BroadcastChannel!=='undefined'?new BroadcastChannel('a9-t9-simulation'):null;
 let checking=false;
 const sync=async()=>{
  if(document.hidden||pending||checking||document.querySelector('dialog[open],[data-a9-film]'))return;
  checking=true;
  const old=model.shared.version;
  try{
   const res=await fetch('/api/demo/summary',{cache:'no-store'});
   if(!res.ok)return;
   const p=await res.json();
   if(p.world?.sim&&model.shared.world?.sim&&p.version===old&&model.shared.version===old&&!pending&&!document.querySelector('dialog[open],[data-a9-film]')){
    model.shared.world.supply=p.world.supply;
    model.shared.starter=p.starter;
    window.dispatchEvent(new Event('joint:supply'));
    const changed=p.team?.first!==model.shared.team?.first||p.team?.members!==model.shared.team?.members||p.squadStake!==model.shared.squadStake;
    if(p.world?.sim?.clock){
     model.shared.world.sim.clock=p.world.sim.clock;model.shared.world.sim.rate=p.world.sim.rate;
     model.shared.world.sim.syncedAt=Date.now();
    }
    Object.assign(model.shared,{peerStake:p.peerStake,team:p.team,members:p.members,squadStake:p.squadStake,board:p.board});
    if(changed&&document.querySelector('.squad-funds'))window.dispatchEvent(new CustomEvent('pulse:render',{detail:{keepView:true}}));
   }
   if(p.world?.sim&&model.shared.world?.sim&&location.hash.startsWith('#/market')&&p.version!==old&&p.account===model.shared.account&&p.revision===model.shared.revision&&(p.stage!==model.shared.stage||p.round!==model.shared.round)&&p.balance===model.shared.balance&&p.starter.tick>=model.shared.starter.tick){
    const fresh=await (await fetch('/api/demo/account')).json();
    if(model.shared.version===old&&!pending&&!document.querySelector('dialog[open],[data-a9-film]')&&fresh.profile.version===p.version&&p.revision===model.shared.revision){
     hydrate(fresh);window.dispatchEvent(new Event('joint:supply'));return;
    }
   }
   if((p.version!==old||(!p.world?.sim&&location.hash.includes('tab=trade')&&p.starter.tick!==model.shared.starter.tick))&&model.shared.version===old&&!pending&&!document.hidden&&!document.querySelector('dialog[open],[data-a9-film]'))location.reload();
  }catch{}finally{checking=false}
 };
 board?.addEventListener('message',sync);
 addEventListener('focus',sync);
 addEventListener('pageshow',event=>{if(event.persisted)sync()});
 document.addEventListener('visibilitychange',sync);
 setInterval(sync,5000);
}
export async function joint(action,data={}){
 if(pending)throw Error('正在核对，请稍候');
 pending=true;
 try{
  if(model.shared.standalone)return localAction(action,data);
  const res=await fetch('/api/demo/'+(action==='start'?'start':'action'),{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({version:model.shared.version,tradeVersion:model.shared.tradeVersion,action,data}),signal:AbortSignal.timeout(8000)
  });
  const result=await res.json();
  if(!res.ok){
   if(result.code==='STALE'||result.code==='SUPPLY'||(model.shared.world?.sim&&['GONE','SELLER'].includes(result.code)))setTimeout(()=>location.reload(),1300);
   throw Error(result.message||'状态有变化，请刷新记录');
  }
  hydrate(result);
  board?.postMessage('changed');
  return result.result;
 }finally{pending=false}
}
export const preOpen=()=>['wait','warmup'].includes(model.shared.stage);
export const clean=value=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
