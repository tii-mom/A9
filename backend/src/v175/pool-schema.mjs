import {inventoryDDL as inv,inventoryName,rewardSlots,allSlots} from './inventory-schema.mjs';
import {realmDDL,poolRealmDDL,oldItems} from './realm-revision.mjs';
import {V11_HISTORY,POOL_SKUS} from '../paid-chest-rewards.mjs';
import {catalogDigest} from './d1-catalog.mjs';
import {poolPlans} from '../finite-pool.mjs';
export const migration='0016_f40.sql';
const previous='k.value*s.quantity expected';
const expected="k.value*CASE WHEN s.version='F40' THEN 1 ELSE s.quantity END expected";
export function orderAudit(sql){
 if(!sql.includes(previous))throw Error('AUDIT_VERSION');
 return sql.replace(previous,expected);
}
const skus=POOL_SKUS.map(s=>"'"+s+"'").join(',');
const drawnCards=Array.from({length:5},(_,i)=>
 "(SELECT sum(json_extract(t.cards,'$["+i+"]')) FROM json_each(NEW.body) d JOIN f40_stock t ON t.sku=NEW.sku AND t.id=json_extract(d.value,'$.rewardId'))");
const take="json_extract((SELECT cards FROM p0_orders WHERE order_id=NEW.order_id),'$['||substr(pool_key,2,1)||']')";
// The escrow lives in the same physical ledger as other channels. Pending orders
// reserve units. A sealed draw transfers its exact cards, only once.
export const changed={
 ...poolRealmDDL,
 inv_draws:inv.inv_draws.replace(JSON.stringify(rewardSlots(V11_HISTORY)),JSON.stringify(allSlots)),
 inv_audit_delivery:inv.inv_audit_delivery.replace('a>200000000 OR b>48000000',
  "a>coalesce((SELECT json_extract(body,'$.base') FROM inv_policy),200000000) OR b>coalesce((SELECT json_extract(body,'$.bonus') FROM inv_policy),48000000)"),
 inv_protect:inv.inv_protect.replace("WHEN NEW.owner_type='CHEST'",`WHEN NEW.owner_type='CHEST' AND NOT
  (NEW.batch_id='batch_1' AND EXISTS(SELECT 1 FROM f40_shelf f WHERE NEW.owner_ref='f40:'||f.sku AND NEW.initial_count=NEW.reserved_count
   AND NEW.initial_count=(SELECT sum(remaining*json_extract(cards,'$['||(substr(NEW.pool_key,2,1)-1)||']')) FROM f40_stock WHERE sku=f.sku)
   AND NEW.initial_count<=(SELECT free FROM inv_balance WHERE batch_id='batch_1' AND pool_key=NEW.pool_key)))`),
 inv_seal:inv.inv_seal.replace('k.value*s.quantity',"k.value*CASE WHEN s.version='F40' THEN 1 ELSE s.quantity END")

};
// DB verifies each draw against its exact immutable SKU, ID, amount and remaining count.
export const extra={
 f40_shelf:`CREATE TABLE f40_shelf(sku TEXT PRIMARY KEY CHECK(sku IN (${skus})),pending INTEGER NOT NULL DEFAULT 0 CHECK(pending>=0))`,
 f40_stock:`CREATE TABLE f40_stock(sku TEXT REFERENCES f40_shelf(sku),id INTEGER NOT NULL,amount TEXT NOT NULL,
 cards TEXT NOT NULL,original INTEGER NOT NULL CHECK(original>0),remaining INTEGER NOT NULL CHECK(remaining BETWEEN 0 AND original),
 PRIMARY KEY(sku,id))`,
 f40_index:'CREATE INDEX f40_index ON inv_seals(sku)',
 f40_quote:`CREATE TRIGGER f40_quote AFTER INSERT ON inv_admissions
 WHEN EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id AND version='F40') BEGIN
 UPDATE f40_shelf SET pending=pending+(SELECT quantity FROM p0_orders WHERE order_id=NEW.order_id) WHERE 1
 AND EXISTS(SELECT 1 FROM presale_orders o JOIN p0_orders s USING(order_id) JOIN inv_policy p ON p.seq=NEW.policy
 WHERE o.order_id=NEW.order_id AND o.sku_id=f40_shelf.sku AND s.round BETWEEN 1 AND 10
 AND json_extract(p.body,'$.pool') IS NOT NULL
 AND json_extract(o.checkout_quote_json,'$.poolRevision')=(SELECT sum(original-remaining) FROM f40_stock WHERE sku=o.sku_id)
 AND pending+s.quantity<=(SELECT sum(remaining) FROM f40_stock WHERE sku=o.sku_id));
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'POOL_CHANGED') END;
 END`,
 f40_account:`CREATE TRIGGER f40_account BEFORE INSERT ON inv_admissions WHEN EXISTS(
 SELECT 1 FROM p0_orders s JOIN p0_orders r ON s.wallet=r.wallet OR s.account=r.account
 JOIN presale_order_reservations v ON v.order_id=r.order_id WHERE s.order_id=NEW.order_id AND s.version='F40' AND s.order_id<>r.order_id
 AND v.bonus_status='RESERVED') BEGIN SELECT RAISE(ABORT,'INVENTORY_PENDING'); END`,
 f40_cancel:`CREATE TRIGGER f40_cancel AFTER UPDATE OF released ON p0_orders WHEN NEW.version='F40' AND NEW.released=1 AND OLD.released=0 BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM inv_seals WHERE order_id=NEW.order_id) THEN RAISE(ABORT,'POOL_SEALED') END;
 UPDATE f40_shelf SET pending=pending-NEW.quantity WHERE sku=(SELECT sku_id FROM presale_orders WHERE order_id=NEW.order_id);
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'POOL_MISSING') END; END`,
 f40_draw:`CREATE TRIGGER f40_draw AFTER INSERT ON inv_seals WHEN NEW.sku IN (${skus}) BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM f40_shelf h JOIN p0_orders s ON s.order_id=NEW.order_id
 JOIN presale_orders o ON o.order_id=s.order_id WHERE h.sku=NEW.sku AND o.sku_id=h.sku AND s.version='F40' AND s.released=0 AND h.pending>=s.quantity
 AND o.status='PAYMENT_CONFIRMED' AND o.inbound_tx_hash IS NOT NULL AND s.quantity=json_array_length(NEW.body))
 OR EXISTS(SELECT 1 FROM json_each(NEW.body) d LEFT JOIN f40_stock t ON t.sku=NEW.sku
 AND t.id=json_extract(d.value,'$.rewardId') AND t.amount=json_extract(d.value,'$.a9Raw')
 WHERE t.id IS NULL OR json_type(d.value,'$.rewardId')<>'integer' OR json_type(d.value,'$.a9Raw')<>'text')
 THEN RAISE(ABORT,'POOL_DRAW') END;
 UPDATE f40_stock SET remaining=remaining-(SELECT count(*) FROM json_each(NEW.body) d
 WHERE json_extract(d.value,'$.rewardId')=f40_stock.id) WHERE sku=NEW.sku;
 UPDATE f40_shelf SET pending=pending-json_array_length(NEW.body) WHERE sku=NEW.sku;
 UPDATE p0_orders SET cards=json_array(0,${drawnCards.join(',')}) WHERE order_id=NEW.order_id;
 UPDATE quest_card_supply_reservations SET reserved_count=reserved_count-${take},
 status=CASE WHEN reserved_count=${take} THEN 'RELEASED' ELSE 'RESERVED' END
 WHERE owner_type='CHEST' AND owner_ref='f40:'||NEW.sku AND batch_id='batch_1' AND ${take}>0;
 INSERT INTO quest_card_supply_reservations
 SELECT 'batch_1','T'||k.key||'_TRADABLE','CHEST',NEW.order_id,s.round,k.value,k.value,'RESERVED',a.at,a.at
 FROM p0_orders s JOIN inv_admissions a USING(order_id) JOIN json_each(s.cards) k
 WHERE s.order_id=NEW.order_id AND k.value>0;
 SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'POOL_MISSING') END;
 END`,
 f40_frozen:`CREATE TRIGGER f40_frozen BEFORE UPDATE OF sku,id,amount,cards,original ON f40_stock BEGIN SELECT RAISE(ABORT,'POOL_IMMUTABLE'); END`,
 f40_keep:`CREATE TRIGGER f40_keep BEFORE DELETE ON f40_stock BEGIN SELECT RAISE(ABORT,'POOL_IMMUTABLE'); END`,
 f40_audit:`CREATE VIEW f40_audit AS
 WITH used AS (SELECT sku,json_extract(j.value,'$.rewardId') id,count(*) n FROM inv_seals s JOIN json_each(s.body) j
 WHERE sku IN (${skus}) GROUP BY sku,json_extract(j.value,'$.rewardId'))
 SELECT 'lot' issue FROM f40_stock t LEFT JOIN used u USING(sku,id) WHERE t.remaining+coalesce(u.n,0)<>t.original
 UNION ALL SELECT 'missing' FROM presale_orders o LEFT JOIN p0_orders s USING(order_id)
 LEFT JOIN f40_shelf h ON h.sku=o.sku_id WHERE o.sku_id IN (${skus}) AND
 (s.version IS NOT 'F40' OR h.sku IS NULL OR NOT EXISTS(SELECT 1 FROM inv_admissions a WHERE a.order_id=o.order_id))
 UNION ALL SELECT 'pending' FROM f40_shelf h WHERE h.pending>(SELECT sum(remaining) FROM f40_stock WHERE sku=h.sku)
 OR h.pending<>(SELECT coalesce(sum(s.quantity),0) FROM presale_orders o JOIN p0_orders s USING(order_id)
 WHERE o.sku_id=h.sku AND s.released=0 AND NOT EXISTS(SELECT 1 FROM inv_seals x WHERE x.order_id=s.order_id))
 UNION ALL SELECT 'escrow' FROM f40_shelf h JOIN quest_card_supply_reservations q ON q.owner_ref='f40:'||h.sku
 WHERE q.reserved_count IS NOT (SELECT sum(remaining*json_extract(cards,'$['||(substr(q.pool_key,2,1)-1)||']'))
 FROM f40_stock WHERE sku=h.sku)`
};
export function poolPrefix(rows){
 const chain=rows.filter(r=>r.part===0),last=chain.at(-1);
 if(last?.name!==migration)return rows;
 if(chain.at(-2)?.name!==inventoryName||chain.at(-2).id+1!==last.id)return null;
 const direct=rows.some(r=>r.name==='direct_authorizations');
 for(const [k,v] of Object.entries({...changed,...extra})){
   if(k==='direct_blind_rewards'&&!direct)continue;
   if(!rows.some(r=>r.part===1&&r.name===k&&r.sql===v))return null;
 }
 return rows.filter(r=>r!==last&&!(r.part===1&&Object.hasOwn(extra,r.name))).map(r=>{
   if(r.name==='p3_order_audit')return r.sql?.includes(expected)?{...r,sql:r.sql.replace(expected,previous)}:r;
   return Object.hasOwn(changed,r.name)?{...r,sql:inv[r.name]??realmDDL[r.name]??(r.name==='presale_box_items'?oldItems:null)}:r;
 });
}
export async function auditPool(db){
 const {results}=await db.prepare('SELECT * FROM f40_stock ORDER BY sku,id').all();
 const active=await db.prepare("SELECT body FROM inv_policy WHERE json_extract(body,'$.pool') IS NOT NULL").first();
 if(!active)return !results.length && !await db.prepare('SELECT 1 FROM f40_shelf').first();
 const policy=JSON.parse(active.body);
 if(policy.pool!==await catalogDigest(poolPlans)||policy.base!==370000000||policy.bonus!==90000000||
    !await db.prepare("SELECT 1 FROM promo_budget_ledger WHERE bucket_key='presale_promo' AND cap_raw='90000000000000000'").first())return false;
 if(results.length!==34||await db.prepare('SELECT 1 FROM f40_audit LIMIT 1').first())return false;
 for(const p of poolPlans){
   for(const t of p.rows){
     const row=results.find(r=>r.sku===p.sku&&r.id===t.id);
     if(row?.amount!==t.amount||row.original!==t.n||row.cards!==JSON.stringify(t.cards))return false;
   }
   const holds=(await db.prepare("SELECT pool_key,initial_count FROM quest_card_supply_reservations WHERE batch_id='batch_1' AND owner_type='CHEST' AND owner_ref=?").bind('f40:'+p.sku).all()).results;
   for(let i=0;i<5;i++)if((holds.find(h=>h.pool_key==='T'+(i+1)+'_TRADABLE')?.initial_count??0)!==p.rows.reduce((s,r)=>s+r.n*r.cards[i],0))return false;
 }
 return true;
}
