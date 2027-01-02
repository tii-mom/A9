// Privileged, read-only projections. Never include in a public API response.
import {claimsSQL,firstPlan} from './genesis-gates.mjs';
import {progress,operations,protectedProbe} from './continuity.mjs';
import {poolSummary} from './finite-pool.mjs';
import {checkBusiness} from './v175/business.mjs';
export async function inventorySnapshot(db,network,now,round){
 const queries=[
  `SELECT i.*,r.body,r.digest,r.proof,r.recorded FROM inv_issues i JOIN inv_receipts r USING(seq) ORDER BY seq`,
  `SELECT * FROM inv_balance ORDER BY seq,pool_key`,
  `SELECT h.batch_id,h.pool_key,CASE WHEN h.owner_type<>'CHEST' THEN h.owner_type
   WHEN h.owner_ref LIKE '%:ref' THEN 'referral' ELSE 'buyer' END channel,
   CASE WHEN h.owner_ref LIKE 'f40:%' THEN 'pool' WHEN h.owner_type<>'CHEST' THEN 'other'
   WHEN v.bonus_status='SETTLED' OR o.inbound_tx_hash IS NOT NULL THEN 'paid' ELSE 'pending' END phase,
   sum(h.reserved_count) n FROM quest_card_supply_reservations h
   LEFT JOIN presale_orders o ON o.order_id=CASE WHEN h.owner_ref LIKE '%:ref' THEN substr(h.owner_ref,1,length(h.owner_ref)-4) ELSE h.owner_ref END
   LEFT JOIN presale_order_reservations v ON v.order_id=o.order_id WHERE h.status='RESERVED'
   GROUP BY 1,2,3,4`,
  'SELECT * FROM quest_card_promo_quotas ORDER BY channel,tier',
  'SELECT count(*) n FROM presale_box_items WHERE opening_id IS NULL',
  'SELECT coalesce(sum(principal),0) principal,coalesce(sum(bonus),0) bonus FROM p0_usage',
  'SELECT * FROM inv_policy',
  'SELECT issue,count(*) n FROM inv_audit GROUP BY issue',
  `SELECT s.round,o.sku_id,(SELECT i.created_at FROM presale_inbound_txs i WHERE i.tx_hash=o.inbound_tx_hash) paid,s.quantity,o.order_id,s.base,
   CAST(v.settled_bonus_raw AS INTEGER)/1000000000 bonus FROM p0_orders s JOIN presale_orders o USING(order_id)
   JOIN presale_order_reservations v USING(order_id) WHERE v.bonus_status='SETTLED'`,
  `SELECT order_id,substr(pool_key,1,2) tier,count(*) n FROM inv_slots GROUP BY 1,2`,
  `SELECT order_id,promo_card_tier tier,promo_card_count n FROM presale_order_reservations
    WHERE bonus_status='SETTLED' AND promo_card_status IN('RESERVED','MINTED')`,
  `SELECT kind,count(*) actions,sum(delta) qty FROM inv_moves GROUP BY kind`,
  `SELECT spent_raw,cap_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'`,
  `SELECT count(*) n FROM presale_box_items WHERE opening_id IS NOT NULL AND cards_delivered_at IS NULL`
 ];
 const [history,pools,holds,quotas,[sealed],[used],[latest],audit,orders,slots,refs,moves,[ledger],[delivering]]=
  (await db.batch(queries.map(q=>db.prepare(q)))).map(x=>x.results);
 const policy=latest?JSON.parse(latest.body):null;
 const rates={};
 for(const key of ['24h','72h','7d',...Array.from({length:Math.min(5,round)},(_,i)=>'R'+(round-i))])
   rates[key]={boxes:0,T1:0,T2:0,T3:0,T4:0,T5:0,base:0,bonus:0};
 const byId=new Map(orders.map(o=>[o.order_id,{...o,cards:{}}]));
 for(const {order_id,tier,n} of [...slots,...refs]){
  const cards=byId.get(order_id)?.cards;
  if(cards)cards[tier]=(cards[tier]||0)+n;
 }
 for(const o of byId.values()){
  const buckets=[rates['R'+o.round]];
  for(const [key,span] of [['24h',86400],['72h',259200],['7d',604800]])if(o.paid&&o.paid<=now&&o.paid>now-span)buckets.push(rates[key]);
  for(const dest of buckets.filter(Boolean)){
   dest.boxes+=o.quantity;dest.base+=o.quantity*o.base;dest.bonus+=o.bonus;
   for(const [tier,n] of Object.entries(o.cards))dest[tier]+=n;
  }
 }
 const errors=await checkBusiness(db,network,true);
 const continuity=await db.prepare(protectedProbe).first()?await operations(db):null;
 if(continuity){
  Object.assign(used,continuity.usage);
  for(const entry of [...history,...pools])if(entry.batch_id==='batch_1'&&entry.tradable!==0)entry.last_round=10;
 }
 const budget={base:(policy?.pool?policy.base:200000000)-used.principal,bonus:(policy?.pool?policy.bonus:48000000)-used.bonus,approvedBase:(policy?.base??0)-used.principal,
  approvedBonus:(policy?.bonus??0)-used.bonus,ledger};
 const meter=progress(pools);
 const plan=continuity?firstPlan(meter,await db.prepare(claimsSQL).first(),continuity.tiers,round,
  !!(await db.prepare("SELECT 1 FROM sqlite_master WHERE name='g18_approvals'").first())&&
  !!(await db.prepare("SELECT 1 FROM c17_period p JOIN g18_approvals a USING(seq) WHERE p.number=2 AND a.kind='SIX_AND_DUAL' AND a.evidence=p.evidence").first())):null;
 return {continuity,progress:meter,plan,...(policy?.pool&&continuity?{realms:await poolSummary(db)}:{}),now,round,history,pools,holds,quotas,sealed:sealed.n,delivering:delivering.n,budget,policy,errors,audit,rates,moves};
}
