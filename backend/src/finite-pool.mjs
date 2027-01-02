import {POOL_TIERS,POOL_SKUS} from './paid-chest-rewards.mjs';

import {catalogDigest} from './v175/d1-catalog.mjs';
export const poolPlans=POOL_TIERS.map(p=>({
  sku:p.skuId, price:p.priceGram, total:p.lots, referral:p.referralCards,
  rows:p.blindRewards.map(r=>({id:r.rewardId,amount:r.a9Raw,n:r.weightBps*p.lots/10000,
    cards:Array.from({length:5},(_,i)=>r.cards.find(c=>c.tier==='T'+(i+1))?.count??0)}))
}));
export const poolRead='SELECT id,remaining FROM f40_stock WHERE sku=? ORDER BY id';
export function validateLots(sku,rows){
  const plan=poolPlans.find(x=>x.sku===sku);
  if(!plan||rows.length!==plan.rows.length||rows.some(({id,remaining},i)=>id!==i+1||
    !Number.isSafeInteger(remaining)||remaining<0||remaining>plan.rows[i].n))throw Error('POOL_LEDGER');
  return rows.map(r=>r.remaining);
}
export function sampleLots(sku,rows,q,testRandom){
  const counts=validateLots(sku,rows);
  let total=counts.reduce((a,b)=>a+b,0);
  if(!Number.isInteger(q)||q<1||q>10||q>total)throw Error('POOL_EMPTY');
  const table=POOL_TIERS.find(t=>t.skuId===sku).blindRewards;
  return Array.from({length:q},()=>{
    let ticket;
    if(testRandom)ticket=Math.floor(testRandom()*total);
    else{
      const v=new Uint32Array(1);
      do{crypto.getRandomValues(v)}while(v[0]>=Math.floor(2**32/total)*total);
      ticket=v[0]%total;
    }
    if(!Number.isInteger(ticket)||ticket<0||ticket>=total)throw Error('POOL_DRAW');
    let i=0;
    while(ticket>=counts[i])ticket-=counts[i++];
    counts[i]--;total--;
    return table[i];
  });
}

// A single snapshot. Only row counts are public, never customer or pending order IDs.
export async function poolSummary(db){
  const {results}=await db.prepare(`SELECT s.sku,s.id,s.remaining,h.pending,
   p.accepting AND EXISTS(SELECT 1 FROM inv_policy WHERE json_extract(body,'$.pool')=?
   AND json_extract(body,'$.base')=370000000 AND json_extract(body,'$.bonus')=90000000)
   AND EXISTS(SELECT 1 FROM promo_budget_ledger WHERE bucket_key='presale_promo' AND cap_raw='90000000000000000')
   AND (SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=unixepoch()) BETWEEN 1 AND 10 active
   FROM f40_stock s JOIN f40_shelf h USING(sku) CROSS JOIN p0_season p WHERE p.id=1 ORDER BY s.id`).bind(await catalogDigest(poolPlans)).all();
  return Object.fromEntries(POOL_SKUS.map(sku=>{
    const plan=poolPlans.find(p=>p.sku===sku);
    const rows=results.filter(x=>x.sku===sku);
    if(!rows.length)return [sku,null];
    const counts=validateLots(sku,rows);
    const remaining=counts.reduce((a,b)=>a+b,0);
    if(!Number.isInteger(rows[0].pending)||rows[0].pending<0||rows[0].pending>remaining)throw Error('POOL_LEDGER');
    return [sku,{total:plan.total,remaining,counts,revision:plan.total-remaining,
      pending:rows[0].pending,available:remaining-rows[0].pending,active:!!rows[0].active}];
  }));
}
export async function poolOrder(db,order,qty){
  const quote=JSON.parse(order.checkoutQuoteJson);
  const shelf=(await poolSummary(db))[order.skuId];
  if(!shelf?.active||shelf.available<qty||shelf.revision!==quote.poolRevision)return null;
  // Pending orders reserve quantities against the escrow, never particular
  // prizes. The draw transaction transfers actual cards out of that escrow.
  return [0,0,0,0,0,0];
}
