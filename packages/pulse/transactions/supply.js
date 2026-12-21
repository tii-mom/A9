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

let snapshot,validUntil=0,inflight;
async function readPools() {
  if (Date.now()<validUntil) return snapshot;
  if (!inflight) inflight=(async()=>{
    const res=await fetch('https://api.a9.lat/api/cards/supply-transparency',{
      priority:'low',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
      signal:AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body=await res.json();
    return body?.ok===true && !body.stale && !body.degraded ? verifiedPools(body.data) : null;
  })().catch(()=>null).then(rows=>{
    inflight=null;
    snapshot=rows;
    validUntil=Date.now()+(rows?60000:20000);
    return rows;
  });
  return inflight;
}

// Only ask for the public ledger when visible. Never join or retry the first paint reads.
export function supplyPanel(host,t) {
  if(!host || !window.IntersectionObserver || !['https://a9.lat','https://app.a9.lat'].includes(location.origin))return;
  const panel=document.createElement('section');
  panel.className='supply';
  host.append(panel);
  let timer,visible=false,reading=false;
  const low=p=>p.availableCount<=p.maxSupply/10;
  const badge=p=>low(p) ?
    '<em>'+ (p.availableCount ? t('余量 ≤ 10%','≤ 10% left') : t('暂无余量','None available'))+'</em>' : '';
  async function refresh(){
    if(reading || !visible || !panel.isConnected || document.hidden)return;
    reading=true;
    const rows=await readPools();
    reading=false;
    if(!panel.isConnected)return;
    if(!rows || Date.now()>=validUntil){panel.replaceChildren();return;}
    clearTimeout(timer);
    panel.innerHTML='<header><strong>'+t('首批可交易卡','Batch 1 · Tradable cards')+'</strong><span>'+
      t('可用 / 上限 · 已扣预留','Available / cap · Excludes reserves')+'</span></header><div>'+
      rows.map(p=>'<div'+(low(p)?' class="low"':'')+'><b>'+p.tier+'</b><strong>'+num(p.availableCount)+'</strong><small> / '+num(p.maxSupply)+badge(p)+
        '</small><progress aria-label="'+p.tier+'" max="'+p.maxSupply+'" value="'+p.availableCount+'"></progress></div>').join('')+'</div>';
    timer=setTimeout(()=>{panel.replaceChildren();void refresh();},Math.max(0,validUntil-Date.now()));
  }
  const observer=new IntersectionObserver(([entry])=>{
    if(!panel.isConnected){observer.disconnect();clearTimeout(timer);return;}
    visible=entry.isIntersecting;
    if(visible)void refresh();
  });
  observer.observe(panel);
}
