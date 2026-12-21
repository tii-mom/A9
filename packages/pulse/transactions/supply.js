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

// The public ledger includes registered executions only. Pin the original
// commitment independently of any later cap revision or supply snapshot.
export function genesisReference(data,t) {
  if (data?.batch?.batchId!=='batch_1' || data.stale || data.degraded || !Array.isArray(data.anchors)) return '';
  const genesis=data.anchors.filter(a=>a?.anchorKind==='GENESIS_CAP_COMMITMENT');
  const a=genesis[0];
  if (genesis.length!==1 || a.batchId!=='batch_1' || a.snapshotSeq!==0 || a.roundId!==null ||
      a.merkleRoot!=='0'.repeat(64) || !Number.isSafeInteger(a.anchoredAt) || a.anchoredAt<=0 ||
      a.anchorAddress!=='EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv' ||
      a.payloadSha256!=='8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05' ||
      typeof a.chainTxHash!=='string' || !/^[a-f0-9]{64}$/.test(a.chainTxHash) || /^0+$/.test(a.chainTxHash)) return '';
  return '<section class="genesis"><strong>'+t('创世发行上限','Genesis issuance cap')+' · batch_1</strong>'+
    reference(t,t('上限摘要','Cap digest')+' · SHA-256','digest',a.payloadSha256)+
    reference(t,t('执行交易','Execution'),'tx',a.chainTxHash,true)+'</section>';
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
    if (body?.ok!==true || body.stale || body.degraded) return null;
    const pools=verifiedPools(body.data);
    return pools ? {pools,batch:body.data.batch,anchors:body.data.anchors} : null;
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
    const data=await readPools();
    reading=false;
    if(!panel.isConnected)return;
    if(!data || Date.now()>=validUntil){panel.replaceChildren();return;}
    clearTimeout(timer);
    panel.innerHTML='<header><strong>'+t('首批可交易卡','Batch 1 · Tradable cards')+'</strong><span>'+
      t('可用 / 上限 · 已扣预留','Available / cap · Excludes reserves')+'</span></header><div>'+
      data.pools.map(p=>'<div'+(low(p)?' class="low"':'')+'><b>'+p.tier+'</b><strong>'+num(p.availableCount)+'</strong><small> / '+num(p.maxSupply)+badge(p)+
        '</small><progress aria-label="'+p.tier+'" max="'+p.maxSupply+'" value="'+p.availableCount+'"></progress></div>').join('')+'</div>'+
      (host.matches('.verify-project') ? genesisReference(data,t) : '');
    timer=setTimeout(()=>{panel.replaceChildren();void refresh();},Math.max(0,validUntil-Date.now()));
  }
  const observer=new IntersectionObserver(([entry])=>{
    if(!panel.isConnected){observer.disconnect();clearTimeout(timer);return;}
    visible=entry.isIntersecting;
    if(visible)void refresh();
  });
  observer.observe(panel);
}
