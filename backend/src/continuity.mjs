// Exclude waiting cohorts from the runner page, so a disputed transfer cannot starve another tier.
export const protectedProbe="SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'c17_quotes' LIMIT 1";
export const paymentPage=`SELECT o.* FROM presale_orders o WHERE o.status='PAYMENT_CONFIRMED' AND
 (NOT EXISTS(SELECT 1 FROM c17_wait w WHERE w.order_id=o.order_id) OR EXISTS(
 SELECT 1 FROM c17_wait w JOIN c17_ready r USING(sku,revision) WHERE w.order_id=o.order_id))
 ORDER BY o.created_at,o.order_id LIMIT ?`;
export const blockedQuote=`SELECT 1 blocked FROM c17_wait w LEFT JOIN c17_ready r USING(sku,revision)
 WHERE w.order_id=? AND r.sku IS NULL`;
export function progress(pools){
 const first=pools.filter(p=>p.batch_id==='batch_1');
 const tradable=first.filter(p=>p.tradable===1);
 const minted=rows=>rows.reduce((n,p)=>n+p.minted_count,0);
 const count=minted(tradable),all=minted(first);
 const face=tradable.reduce((n,p)=>n+p.minted_count*10**(Number(p.tier[1])+1),0);
 const consistent=first.length===6&&tradable.length===5&&first.every(p=>p.actual===p.minted_count&&p.free>=0);
 return {count,face,all,countPass:count*5>360880*4,facePass:face*5>340000000*4,allPass:all*5>1360880*4,
   consistent,dual:consistent&&count>288704&&face>272000000};
}
export async function operations(db){
 const [use,quota,load,scope,held,waiting,tiers]= (await db.batch([
  'SELECT * FROM c17_usage','SELECT * FROM c17_channels ORDER BY tier','SELECT * FROM c17_load ORDER BY round',
  'SELECT seq,rare FROM c17_scope',
  'SELECT coalesce(sum(CAST(a9_raw AS INTEGER)/1000000000),0) due FROM presale_box_items WHERE opening_id IS NULL',
  'SELECT sku,count(*) waiting FROM c17_wait GROUP BY sku',
  `SELECT o.sku_id,sum(s.quantity) paid,sum(CASE WHEN v.promo_card_count>0 THEN s.quantity ELSE 0 END) invited
   FROM p0_orders s JOIN presale_orders o USING(order_id) JOIN presale_order_reservations v USING(order_id)
   WHERE s.version='F40' AND s.released=0 AND v.bonus_status='SETTLED' GROUP BY o.sku_id`
 ].map(q=>db.prepare(q)))).map(r=>r.results);
 return {usage:use[0],scope:scope[0]??null,load,waiting,unopenedA9:held[0].due,tiers,channels:quota.map(q=>{
  const available=Math.min(q.free,q.remaining),bps=Math.floor((q.cap_count-q.remaining)*10000/q.cap_count);
  return {...q,available,bps,state:available<(q.tier==='T3'?60:50)?'LIMIT':bps>=9000?'REVIEW':bps>=8000?'WARN':'OK'};
 })};
}
