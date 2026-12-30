import {quoteSeason,counts,limits,cardVector} from './season.mjs';
// Read rev, quantities and prior buyer status in one consistent DB snapshot.
// p0_cas validates rev in the exact batch that creates the real presale intent.
export async function seasonHold(db,o,r,s,quantity){
 const sums=counts.map((_,i)=>"coalesce(sum(units*json_extract(cards,'$["+i+"]')),0) AS c"+i).join(',');
 const account=o.tgUserId||null;
 const t=await db.prepare(`SELECT rev,accepting,
  EXISTS(SELECT 1 FROM p0_orders WHERE released=0 AND (wallet=? OR account=?)) AS repeatBuyer,
  u.* FROM p0_season CROSS JOIN (SELECT coalesce(sum(principal),0) principal,coalesce(sum(bonus),0) bonus,${sums} FROM p0_usage) u WHERE id=1`)
  .bind(o.walletKey,account).first();
 if(!t?.accepting)return {reason:'paused'};
 const inventory={base:200000000-t.principal,bonus:48000000-t.bonus,cards:counts.map((n,i)=>n-t['c'+i])};
 const reason=quoteSeason(inventory,r,s,quantity,!!t.repeatBuyer);
 if(reason)return {reason};
 const awards=Object.fromEntries(s.blindRewards.map(a=>[a.a9Raw+'-'+(a.rewardId??0),
  {bonus:Number(BigInt(a.a9Raw)/1000000000n)-s.baseA9,cards:cardVector(a)}]));
 return {statement:db.prepare(`INSERT INTO p0_orders(order_id,wallet,account,round,quantity,first_buy,version,base,risk,cards,awards,expected)
  VALUES(?,?,?,?,?,?,'S53-v1',?,?,?,?,?)`).bind(o.orderId,o.walletKey,account,r,quantity,+!t.repeatBuyer,s.baseA9,
   s.maxA9-s.baseA9,JSON.stringify(limits.get(s.skuId)),JSON.stringify(awards),t.rev)};
}
