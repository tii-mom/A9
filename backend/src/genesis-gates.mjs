// All amounts below are original issue units, not transferable Jetton balances.
// Integer comparison also agrees with the public ledger's floor(10,000 * n / cap).
export const genesisBasis='SIX_AND_DUAL';
export const operationalBps=8001;
export const targets=Object.freeze({members:40000,boxes:40000,gram:300000,invitedBps:3500});
export const basePools=Object.freeze({T1_NEWBIE_BOUND:1000000,T1_TRADABLE:300000,T2_TRADABLE:50000,
 T3_TRADABLE:10000,T4_TRADABLE:800,T5_TRADABLE:80});
export const limits=Object.freeze({count:360880,face:340000000,all:1360880});
export const minimum=Object.freeze(Object.fromEntries(Object.entries(limits).map(([k,v])=>[k,Math.ceil(v*operationalBps/10000)])));
const metric=(id,value)=>{
 const cap=limits[id],bps=Math.floor(value*10000/cap);
 return {id,value,cap,bps,minimum:minimum[id],gap:Math.max(0,minimum[id]-value),
  over80:value*5>cap*4,safe:bps>=operationalBps};
};
export function progress(pools){
 const first=pools.filter(p=>p.batch_id==='batch_1');
 const consistent=first.length===6&&new Set(first.map(p=>p.pool_key)).size===6&&first.every(p=>
   Object.hasOwn(basePools,p.pool_key)&&basePools[p.pool_key]===p.max_supply&&p.tier===p.pool_key.slice(0,2)&&
   p.tradable===+(p.pool_key!=='T1_NEWBIE_BOUND')&&p.seq===1&&Number.isSafeInteger(p.minted_count)&&
   p.minted_count>=0&&p.minted_count<=p.max_supply&&p.actual===p.minted_count&&
   Number.isSafeInteger(p.free)&&p.free>=0&&p.held>=0&&p.free+p.held+p.actual===p.max_supply);
 const five=first.filter(p=>p.tradable===1);
 const sum=rows=>rows.reduce((n,p)=>n+p.minted_count,0);
 const count=sum(five),all=sum(first);
 const face=five.reduce((n,p)=>n+p.minted_count*10**(Number(p.tier[1])+1),0);
 const metrics=[metric('count',count),metric('face',face),metric('all',all)];
 const [c,f,a]=metrics;
 return {count,face,all,countPass:c.over80,facePass:f.over80,allPass:a.over80,metrics,
  consistent,dual:consistent&&c.over80&&f.over80,triple:consistent&&metrics.every(m=>m.safe)};
}
// Claims are aggregate witnesses, not an alternative numerator. Old transfers do not change original attribution.
export const claimsSQL=`SELECT count(*) claims,coalesce(sum(card_count),0) cards,
 count(DISTINCT lower(wallet_key)) wallets,count(wallet_key) assigned,
 coalesce(sum(card_count<>20 OR user_id IS NULL OR trim(user_id)='' OR trim(coalesce(wallet_key,''))=''),0) malformed FROM quest_card_newbie_claims`;
export function validClaims(row,m){
 return !!row&&row.cards===m.all-m.count&&row.cards===row.claims*20&&row.malformed===0&&row.assigned===row.claims&&row.assigned===row.wallets;
}
export function firstPlan(m,claims,tiers,round,approved){
 const paid=tiers.reduce((s,t)=>s+t.paid,0),invited=tiers.reduce((s,t)=>s+t.invited,0);
 const cents=tiers.reduce((s,t)=>s+t.cents,0);
 const reconciled=validClaims(claims,m);
 const state=!m.consistent||!reconciled?'REVIEW':approved?'APPROVED':round>=11?'CLOSED':
  !round?'PREPARE':m.triple?'REQUIRES_APPROVAL':'BELOW';
 return {state,targets,members:claims.claims,reconciled,paid,cents,invited,
  coverageBps:paid?Math.floor(10000*invited/paid):null,windowHours:48,planningHours:72};
}
