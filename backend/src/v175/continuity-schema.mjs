// Append-only extension: never reinterpret a 0016 checkout or sealed reward.
import {migration as previous} from './pool-schema.mjs';
import {POOL_SKUS} from '../paid-chest-rewards.mjs';
import {inventoryDDL} from './inventory-schema.mjs';
import {periodDDL,routedOrigins} from './period-schema.mjs';
export const continuityVersion='0017_continuity.sql';
const ddl={};
function add(s){ddl[s.split(' ')[2].split('(')[0]]=s.trim()}
add(`CREATE TABLE c17_scope(id INTEGER PRIMARY KEY CHECK(id=1),seq INTEGER NOT NULL UNIQUE REFERENCES inv_receipts(seq),
 rare TEXT NOT NULL CHECK(rare IN ('ORDER_ROUND','LEGACY_ONLY')),proof TEXT NOT NULL CHECK(length(proof)=64))`);
// At admission reserve the worst case with *no change* to award weights.
// Move to the actual load only after the immutable seal is written.
add(`CREATE TABLE c17_quotes(order_id TEXT PRIMARY KEY NOT NULL REFERENCES inv_admissions(order_id),
 sku TEXT NOT NULL,revision INTEGER NOT NULL,counts TEXT NOT NULL CHECK(json_valid(counts)),round INTEGER NOT NULL,
 t4 INTEGER NOT NULL,t5 INTEGER NOT NULL)`);
add('CREATE INDEX c17_sku ON c17_quotes(sku,revision)');
add('CREATE INDEX c17_round ON c17_quotes(round)');
add(`CREATE VIEW c17_wait AS SELECT q.order_id,q.sku,q.revision,o.status,o.inbound_tx_hash
 FROM c17_quotes q JOIN presale_orders o USING(order_id) JOIN p0_orders s USING(order_id)
 WHERE s.released=0 AND NOT EXISTS(SELECT 1 FROM inv_seals x WHERE x.order_id=q.order_id)`);
// Shared snapshot cohorts close to new buyers as soon as one payment is observed.
// No party learns any result before all members are irrevocably paid or released.
add(`CREATE VIEW c17_ready AS SELECT sku,revision FROM c17_wait GROUP BY sku,revision
 HAVING min(status='PAYMENT_CONFIRMED' AND inbound_tx_hash IS NOT NULL)=1`);
add(`CREATE VIEW c17_load AS SELECT q.round,
 sum(CASE WHEN x.order_id IS NULL THEN q.t4 ELSE json_extract(s.cards,'$[4]') END) t4,
 sum(CASE WHEN x.order_id IS NULL THEN q.t5 ELSE json_extract(s.cards,'$[5]') END) t5
 FROM c17_quotes q JOIN p0_orders s USING(order_id) LEFT JOIN inv_seals x USING(order_id)
 WHERE s.released=0 GROUP BY q.round`);
// Old cap counters and locked legacy bonus jobs share the same order-round ceiling.
add(`CREATE VIEW c17_committed AS SELECT d.round,
 (80-coalesce(l.t4,0)-coalesce(p.t4,0)-coalesce((SELECT minted_count FROM round_card_supply_caps WHERE round_id=d.round AND tier='T4'),0)) t4,
 (8-coalesce(l.t5,0)-coalesce(p.t5,0)-coalesce((SELECT minted_count FROM round_card_supply_caps WHERE round_id=d.round AND tier='T5'),0)) t5
 FROM (SELECT round_id round FROM rounds_cache) d LEFT JOIN c17_load l USING(round)
 LEFT JOIN (SELECT round,sum(qty*json_extract(cards,'$.T4')) t4,sum(qty*json_extract(cards,'$.T5')) t5
 FROM c17_live GROUP BY round) p USING(round)`);
add(`CREATE VIEW c17_limits AS SELECT d.round,
 d.t4-(SELECT count(*) FROM quest_card_chest_drop_plans WHERE round_id=d.round AND tier='T4' AND enforce_supply_cap=1 AND status='PLANNED') t4,
 d.t5-(SELECT count(*) FROM quest_card_chest_drop_plans WHERE round_id=d.round AND tier='T5' AND enforce_supply_cap=1 AND status='PLANNED') t5
 FROM c17_committed d`);
// A legacy grant increments its counter *before* changing its PLANNED row to MINTED.
// Count it once here. Do not reroll a saved plan or mark it skipped on conflict.
for(const [name,event] of [['insert','INSERT'],['update','UPDATE OF minted_count,round_id,tier']])
 add(`CREATE TRIGGER c17_legacy_${name} AFTER ${event} ON round_card_supply_caps
 WHEN NEW.tier IN ('T4','T5') AND NEW.minted_count>0 AND (SELECT rare FROM c17_scope)='ORDER_ROUND'
 AND EXISTS(SELECT 1 FROM c17_committed WHERE round=NEW.round_id AND CASE NEW.tier WHEN 'T4' THEN t4 ELSE t5 END<0)
 BEGIN SELECT RAISE(ABORT,'RARE_ROUND_REVIEW'); END`);
// All prior commitments, including old non-p0 sales. Count each order only once.
add(`CREATE VIEW c17_legacy AS SELECT coalesce(sum(CAST(o.a9_amount_raw AS INTEGER)/1000000000),0) principal,
 coalesce(sum(CAST(CASE WHEN v.bonus_status='RESERVED' THEN v.reserved_bonus_raw ELSE o.bonus_a9_raw END AS INTEGER)/1000000000),0) bonus
 FROM presale_orders o LEFT JOIN presale_order_reservations v USING(order_id)
 WHERE NOT EXISTS(SELECT 1 FROM p0_orders s WHERE s.order_id=o.order_id)
 AND NOT (coalesce(v.status,'')='RELEASED' AND o.status IN ('EXPIRED','CANCELLED','REFUNDED'))`);
add(`CREATE VIEW c17_usage AS SELECT l.principal+coalesce(sum(u.principal),0) principal,
 l.bonus+coalesce(sum(u.bonus),0) bonus FROM c17_legacy l LEFT JOIN p0_usage u ON 1=1`);
// Reserve 40% of each distribution; unused protection falls as eligible units sell out.
add(`CREATE VIEW c17_protection AS WITH targets(sku,tier,target,per) AS (VALUES
 ('${POOL_SKUS[0]}','T1',40400,5),('${POOL_SKUS[1]}','T2',38000,5),
 ('${POOL_SKUS[2]}','T3',240,3),('${POOL_SKUS[3]}','T3',1440,6)),
 committed AS (SELECT sku_id,sum(promo_card_count) n FROM presale_order_reservations
 WHERE promo_card_status IN ('RESERVED','MINTED') GROUP BY sku_id)
 SELECT tier,sum(max(0,min(target-coalesce(n,0),per*(SELECT sum(remaining) FROM f40_stock WHERE sku=t.sku)))) floor
 FROM targets t LEFT JOIN committed c ON c.sku_id=t.sku GROUP BY tier`);
add(`CREATE VIEW c17_channels AS SELECT q.tier,q.cap_count,q.minted_count,q.reserved_count,b.free,p.floor,
 q.cap_count-q.minted_count-q.reserved_count remaining FROM c17_protection p JOIN quest_card_promo_quotas q USING(tier)
 JOIN inv_balance b ON b.batch_id='batch_1' AND b.pool_key=q.tier||'_TRADABLE' WHERE q.channel='CHEST_REFERRAL'`);
add(`CREATE TRIGGER c17_admit AFTER INSERT ON inv_admissions WHEN EXISTS(
 SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id AND version='F40') BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM c17_scope WHERE seq=NEW.policy) THEN RAISE(ABORT,'SCOPE_REQUIRED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM c17_wait w JOIN presale_orders o ON o.sku_id=w.sku WHERE o.order_id=NEW.order_id
 AND (w.inbound_tx_hash IS NOT NULL OR w.revision<>json_extract(o.checkout_quote_json,'$.poolRevision')))
 THEN RAISE(ABORT,'POOL_CHANGED') END;
 INSERT INTO c17_quotes SELECT s.order_id,o.sku_id,json_extract(o.checkout_quote_json,'$.poolRevision'),
 (SELECT json_group_array(remaining) FROM (SELECT remaining FROM f40_stock WHERE sku=o.sku_id ORDER BY id)),s.round,
 min(s.quantity,max(0,sum(CASE WHEN json_extract(t.cards,'$[3]')>=1 THEN t.remaining ELSE 0 END)))+
 min(s.quantity,max(0,sum(CASE WHEN json_extract(t.cards,'$[3]')=2 THEN t.remaining ELSE 0 END))),
 min(s.quantity,sum(CASE WHEN json_extract(t.cards,'$[4]')>0 THEN t.remaining ELSE 0 END))
 FROM p0_orders s JOIN presale_orders o USING(order_id) JOIN f40_stock t ON t.sku=o.sku_id
 WHERE s.order_id=NEW.order_id AND s.round BETWEEN 1 AND 10 AND s.round=(SELECT max(round_id) FROM rounds_cache
 WHERE stake_open_at>0 AND stake_open_at<=NEW.at) GROUP BY s.order_id;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'POOL_CHANGED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM c17_limits l JOIN c17_quotes q USING(round)
 WHERE q.order_id=NEW.order_id AND (l.t4<0 OR l.t5<0) AND (SELECT rare FROM c17_scope)='ORDER_ROUND')
 THEN RAISE(ABORT,'RARE_ROUND_FULL') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM c17_usage WHERE principal>370000000 OR bonus>90000000)
 THEN RAISE(ABORT,'REWARD_BUDGET') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM c17_channels WHERE remaining<floor)
 THEN RAISE(ABORT,'INVITE_FLOOR') END;
 END`);
add(`CREATE TRIGGER c17_before_draw BEFORE INSERT ON inv_seals
 WHEN EXISTS(SELECT 1 FROM c17_quotes WHERE order_id=NEW.order_id) BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM c17_quotes q JOIN c17_ready r USING(sku,revision)
 WHERE q.order_id=NEW.order_id AND q.sku=NEW.sku) THEN RAISE(ABORT,'COHORT_WAIT') END;
 END`);
add(`CREATE TRIGGER c17_promo_window BEFORE INSERT ON inv_origins WHEN NEW.batch_id='batch_1'
 AND EXISTS(SELECT 1 FROM c17_scope) AND EXISTS(SELECT 1 FROM inv_promos WHERE ref=NEW.ref AND channel=NEW.channel AND round>10)
 BEGIN SELECT RAISE(ABORT,'BATCH_CLOSED'); END`);
// No other promotion or inventory reservation may spend protected invitation stock.
for(const [table,event,prefix] of [['quest_card_supply_reservations','INSERT','hold'],['quest_card_batch_caps','UPDATE OF minted_count','mint']])
 add(`CREATE TRIGGER c17_${prefix} AFTER ${event} ON ${table} WHEN NEW.batch_id='batch_1'
 AND NEW.pool_key IN ('T1_TRADABLE','T2_TRADABLE','T3_TRADABLE') AND EXISTS(SELECT 1 FROM c17_scope)
 BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM c17_channels WHERE tier||'_TRADABLE'=NEW.pool_key AND free<floor)
 THEN RAISE(ABORT,'INVITE_FLOOR') END; END`);
for(const name of ['c17_quotes','c17_scope'])for(const op of ['UPDATE','DELETE'])
 add(`CREATE TRIGGER ${name}_lock_${op} BEFORE ${op} ON ${name} BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END`);
add(`CREATE VIEW c17_audit AS SELECT 'round' issue FROM c17_limits WHERE (SELECT rare FROM c17_scope)='ORDER_ROUND' AND (t4<0 OR t5<0)
 UNION ALL SELECT 'budget' FROM c17_usage WHERE principal>370000000 OR bonus>90000000
 UNION ALL SELECT 'channels' FROM c17_channels WHERE (free<floor OR remaining<floor) AND EXISTS(SELECT 1 FROM c17_scope)
 UNION ALL SELECT 'quote' FROM c17_quotes q JOIN presale_orders o USING(order_id) JOIN p0_orders s USING(order_id)
 WHERE o.sku_id<>q.sku OR s.round<>q.round OR q.revision IS NOT json_extract(o.checkout_quote_json,'$.poolRevision')
 OR q.revision<>(SELECT sum(original) FROM f40_stock WHERE sku=q.sku)-(SELECT sum(value) FROM json_each(q.counts))`);
export const continuityDDL=Object.freeze({...ddl,...periodDDL});
export function continuityPrefix(rows){
 const chain=rows.filter(r=>r.part===0),last=chain.at(-1);
 if(last?.name!==continuityVersion)return rows;
 if(chain.at(-2)?.name!==previous||chain.at(-2).id+1!==last.id)return null;
 for(const [name,sql] of Object.entries(continuityDDL))
  if(!rows.some(r=>r.part===1&&r.name===name&&r.sql===sql))return null;
 if(!rows.some(r=>r.name==='inv_nonseason'&&r.sql===routedOrigins))return null;
 return rows.filter(r=>r!==last&&!(r.part===1&&Object.hasOwn(continuityDDL,r.name)))
  .map(r=>r.name==='inv_nonseason'?{...r,sql:inventoryDDL.inv_nonseason}:r);
}
