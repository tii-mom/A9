// Only these two fixed reads cross the runner boundary. All stock mutations
// happen in the same transactions as the corresponding business transitions.
export const inventoryProbe="SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1";
export const inventoryOrder="SELECT 1 AS ok FROM p0_orders WHERE order_id=? AND released=0 LIMIT 1";
export const hasInventory=async db=>(await db.prepare(inventoryProbe).bind('inv_issues').first())?.ok===1;
export const hasAllocatedOrder=async(db,id)=>await hasInventory(db)&&(await db.prepare(inventoryOrder).bind(id).first())?.ok===1;

export function allocate(db,order,round,now,policy,requirements,invite,firstOnly=false){
 const out=[db.prepare(`INSERT INTO inv_admissions SELECT order_id,?,?,expires_at FROM presale_orders WHERE order_id=?`)
  .bind(policy,now,order.orderId)];
 for(const [channel,spec] of [['buyer',requirements],['referral',invite]]){
  if(!spec)continue;
  const ref=order.orderId+(channel==='buyer'?'':':ref');
  for(const [tier,n] of Object.entries(spec)){
   if(!n)continue;
   if(!/^T[1-5]$/.test(tier)||!Number.isSafeInteger(n)||n<1)throw Error('INVENTORY_REQUIREMENT');
   // Re-evaluate remaining physical and per-channel stock inside the write
   // transaction, including any earlier allocation to this order's buyer.
   out.push(db.prepare(`INSERT INTO quest_card_supply_reservations
    (batch_id,pool_key,owner_type,owner_ref,batch_round_id,initial_count,reserved_count,status,created_at,updated_at)
    SELECT batch_id,pool_key,'CHEST',?,?,take,take,'RESERVED',?,? FROM (
     SELECT batch_id,pool_key,min(v,?-coalesce(sum(v) OVER(ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)) take
     FROM (SELECT batch_id,pool_key,seq,min(free,${channel}) v FROM inv_balance
     WHERE pool_key=? AND free>0 ${firstOnly?'AND seq=1':''} AND ${channel}>0 AND ? BETWEEN first_round AND last_round
     AND effective<=? AND (ends IS NULL OR ends>?))) WHERE take>0`)
    .bind(ref,round,now,now,n,tier+'_TRADABLE',round,now,now),
    db.prepare(`INSERT INTO p3_guard SELECT coalesce(sum(reserved_count),0)=? FROM quest_card_supply_reservations
     WHERE owner_type='CHEST' AND owner_ref=? AND pool_key=?`).bind(n,ref,tier+'_TRADABLE'));
  }
 }
 return out;
}
