import {reference} from './verification.js';
import {num} from '../js/money.js';

export function verifiedPools(data) {
  if (data?.stale || data?.degraded || data?.migrationRequired!==false || data.batch?.batchId!=='batch_1' ||
      (data.batch.capRevision && data.batch.capRevision.network!=='mainnet') ||
      !Array.isArray(data.pools)) return null;
  const pools=data.pools.filter(p=>p?.tradable===true);
  if(pools.length!==5) return null;
  pools.sort((a,b)=>String(a.tier).localeCompare(String(b.tier)));
  for(const [i,p] of pools.entries()) {
    const {tier,poolKey,maxSupply,mintedCount,reservedCount,availableCount,remainingCount}=p;
    if(tier!=='T'+(i+1) || poolKey!==tier+'_TRADABLE' || maxSupply<=0 ||
        ![maxSupply,mintedCount,reservedCount,availableCount,remainingCount].every(n=>Number.isSafeInteger(n)&&n>=0) ||
        remainingCount!==maxSupply-mintedCount || availableCount!==remainingCount-reservedCount) return null;
  }
  const sum=k=>pools.reduce((n,p)=>n+p[k],0);
  const totals=data.conservation;
  return totals?.tradableMaxSupplyCards===sum('maxSupply') && totals.tradableOriginalMintedCards===sum('mintedCount') &&
    totals.tradableRemainingCards===sum('remainingCount') ? pools : null;
}

// Immutable public evidence also printed in Greenpaper chapter 07.
const digest='8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05';
const execution='a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f';
function certificate(t) {
  return '<section class="genesis"><strong>'+t('首批冲关卡上限','First batch card limits')+'</strong>'+
    '<small>'+t('可交易 360,880 张 · 新人 T1 1,000,000 张','360,880 tradable · 1,000,000 starter T1')+'</small>'+
    reference(t,t('上限核对码','Card limit code'),'digest',digest)+
    reference(t,t('登记交易','Registration'),'tx',execution,true)+'</section>';
}

// The public ledger includes registered executions only. Pin the original
// commitment independently of any later cap revision or supply snapshot.
export function genesisReference(data,t) {
  if (data?.batch?.batchId!=='batch_1' || data.stale || data.degraded || data.migrationRequired ||
      (data.batch.capRevision && data.batch.capRevision.network!=='mainnet') || !Array.isArray(data.anchors)) return '';
  const genesis=data.anchors.filter(a=>a?.anchorKind==='GENESIS_CAP_COMMITMENT');
  const a=genesis[0];
  if (genesis.length!==1 || a.batchId!=='batch_1' || a.snapshotSeq!==0 || a.roundId!==null ||
      a.merkleRoot!=='0'.repeat(64) || !Number.isSafeInteger(a.anchoredAt) || a.anchoredAt<=0 ||
      a.anchorAddress!=='EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv' ||
      a.payloadSha256!==digest || a.chainTxHash!==execution) return '';
  return certificate(t);
}

let snapshot,validUntil=0,inflight;
async function readPools() {
  if (Date.now()<validUntil) return snapshot;
  if (!inflight) inflight=(async()=>{
    const res=await fetch('https://api.a9.lat/api/cards/supply-transparency',{
      priority:'low',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
      signal:AbortSignal.timeout(8500),
    });
    if (!res.ok) return null;
    const body=await res.json();
    if (body?.ok!==true || body.stale || body.degraded) return null;
    const rows=body.data?.issued;
    // Never infer available inventory from published issuance. Sealed outcomes
    // belong to their owners until revealed.
    if(rows){
      if(body.data.batch?.batchId!=='batch_1'||body.data.stale||body.data.degraded||body.data.migrationRequired!==false||
        !Array.isArray(rows)||rows.length!==5||!rows.every((r,i)=>r.tier==='T'+(i+1)&&
         Number.isSafeInteger(r.issued)&&Number.isSafeInteger(r.minted)&&r.issued>0&&r.minted>=0&&r.minted<=r.issued))return null;
      return {pools:rows,issued:true,ledger:body.data};
    }
    const pools=verifiedPools(body.data);
    return body.data ? {pools,ledger:body.data} : null;
  })().catch(()=>null).then(rows=>{
    inflight=null;
    snapshot=rows;
    validUntil=Date.now()+(rows?60000:0);
    return rows;
  });
  return inflight;
}

// The signed-off reference is independent of inventory and network availability.
// Never label it a live match until the single registered execution agrees.
function proofPanel(host,t) {
  const status=document.createElement('p');
  status.className='ledger-status';
  status.setAttribute('role','status');
  host.insertAdjacentHTML('beforeend',certificate(t));
  const proof=host.querySelector('.genesis');
  proof.append(status);
  const modal=host.closest('dialog');
  const current=()=>host.isConnected && (!modal || modal.open);
  let pending=false;
  async function refresh(){
    if (!current() || pending) return;
    pending=true;
    status.textContent=t('正在比对公开记录…','Comparing public records…');
    const data=await readPools();
    pending=false;
    if (!current()) return;
    const verified=Boolean(data && genesisReference(data.ledger,t));
    status.dataset.match=String(verified);
    status.textContent=verified ? t('与公开记录一致','Matches the public record') :
      data ? t('未能匹配公开记录，请核对登记交易。','Could not match the public record. Check the registration.') :
        t('暂时无法联网核对。以上记录来自绿皮书第 07 章。','Could not check online. The record above is from chapter 07 of the Greenpaper.');
    if (!verified) {
      const retry=document.createElement('button');
      retry.textContent=t('重新核对','Retry');
      retry.onclick=()=>{ validUntil=0; void refresh(); };
      status.append(retry);
    }
  }
  void refresh();
}

// Inventory is optional and lazy. Opening verification never waits for it.

export function supplyPanel(host,t) {
  if (!host || !['https://a9.lat','https://app.a9.lat'].includes(location.origin)) return;
  const verification=host.matches('.verify-project');
  if (verification && host.querySelector('.verify-warning')) {
    host.insertAdjacentHTML('beforeend',certificate(t));
    return;
  }
  if (verification) proofPanel(host,t);
  if (!window.IntersectionObserver) return;
  const panel=document.createElement('section');
  panel.className='supply';
  host.append(panel);
  const modal=host.closest('dialog');
  let timer,visible=false,reading=false,closed=false,painted,expires;
  const current=()=>!closed && panel.isConnected && (!modal || modal.open);
  const low=p=>p.availableCount<=p.maxSupply/10;
  const badge=p=>low(p) ?
    '<em>'+ (p.availableCount ? t('余量 ≤ 10%','≤ 10% left') : t('暂无余量','None available'))+'</em>' : '';
  async function refresh(){
    if(!current())return dispose();
    // Timers can be suspended across a lock. Check the displayed snapshot's
    // own deadline before using a cache another panel may already have renewed.
    if(painted && Date.now()>=expires){
      clearTimeout(timer);
      panel.replaceChildren();
      painted=null;
    }
    if(reading || !visible || document.hidden ||
        (painted && painted===snapshot && Date.now()<validUntil))return;
    reading=true;
    const data=await readPools();
    reading=false;
    if(!current())return dispose();
    if(!visible || document.hidden || !data?.pools || data!==snapshot || Date.now()>=validUntil)return;
    clearTimeout(timer);
    painted=data;
    expires=validUntil;
    if(data.issued){
      panel.innerHTML='<header><strong>'+t('各期可交易卡','Tradable cards · All issues')+'</strong><span>'+
        t('已发放 / 已发行','Delivered / issued')+'</span></header><div>'+data.pools.map(p=>
        '<div><b>'+p.tier+'</b><strong>'+num(p.minted)+'</strong><small> / '+num(p.issued)+
        '</small><progress aria-label="'+p.tier+'" max="'+p.issued+'" value="'+p.minted+'"></progress></div>').join('')+'</div>';
      schedule();
      return;
    }
    panel.innerHTML='<header><strong>'+t('首批可交易卡','Batch 1 · Tradable cards')+'</strong><span>'+
      t('可用 / 上限 · 已扣预留','Available / cap · Excludes reserves')+'</span></header><div>'+
      data.pools.map(p=>'<div'+(low(p)?' class="low"':'')+'><b>'+p.tier+'</b><strong>'+num(p.availableCount)+'</strong><small> / '+num(p.maxSupply)+badge(p)+
        '</small><progress aria-label="'+p.tier+'" max="'+p.maxSupply+'" value="'+p.availableCount+'"></progress></div>').join('')+'</div>';
    schedule();
  }
  function schedule(){
    const remaining=expires-Date.now();
    if(remaining>0)timer=setTimeout(schedule,remaining);
    else void refresh();
  }
  function check(){
    // A queued close may belong to the sheet this one replaced.
    if(!current())dispose();
  }
  function dispose(){
    if(closed)return;
    closed=true;
    observer.disconnect();
    removal.disconnect();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange',refresh);
    modal?.removeEventListener('close',check);
  }
  const observer=new IntersectionObserver(entries=>{
    if(!current())return dispose();
    visible=entries[entries.length-1].isIntersecting;
    if(visible)void refresh();
  });
  // Replacing a sheet in an open dialog or changing routes need not fire
  // close or cross an intersection threshold. Watch only the parent chain.
  const removal=new MutationObserver(check);
  for(let node=panel.parentNode;node;node=node.parentNode)removal.observe(node,{childList:true});
  modal?.addEventListener('close',check);
  document.addEventListener('visibilitychange',refresh);
  observer.observe(panel);
}
