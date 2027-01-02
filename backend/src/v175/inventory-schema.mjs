import {V11_HISTORY,BLIND_CHEST_HISTORY,vaultCardSlots} from '../paid-chest-rewards.mjs';
export const inventoryName='0015_inventory.sql';
export const genesis=[300000,50000,10000,800,80];
export const rewardSlots=list=>list.flatMap(pack=>pack.blindRewards.map(row=>
 [pack.skuId,row.a9Raw,row.rewardId??0,vaultCardSlots(pack.skuId),row.cards.flatMap(c=>Array(c.count).fill(c.tier))]));
const rewards=rewardSlots(V11_HISTORY);
export const allSlots=rewardSlots(BLIND_CHEST_HISTORY);
const oldJoin="LEFT JOIN quest_card_supply_reservations z ON z.batch_id='batch_1'";
const newJoin="LEFT JOIN inv_order_totals z ON 1=1";
export function upgradeAudit(sql){
 if(!sql.includes(oldJoin))throw Error('AUDIT_VERSION');
 return sql.replace(oldJoin,newJoin);
}
const d={};
function add(sql){
 const key=sql.split(' ')[2].split('(')[0];
 if(d[key])throw Error(key);
 d[key]=sql.trim();
}
add(`CREATE TABLE inv_receipts(seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),
 digest TEXT NOT NULL UNIQUE,proof TEXT NOT NULL UNIQUE,recorded INTEGER NOT NULL)`);
add(`CREATE TABLE inv_issues(batch_id TEXT PRIMARY KEY NOT NULL,seq INTEGER UNIQUE NOT NULL REFERENCES inv_receipts(seq),
 effective INTEGER NOT NULL,ends INTEGER,first_round INTEGER NOT NULL,last_round INTEGER NOT NULL,
 CHECK(first_round BETWEEN 1 AND last_round AND last_round<=53 AND (ends IS NULL OR ends>effective)))`);
add(`CREATE TABLE inv_clearances(order_id TEXT PRIMARY KEY NOT NULL REFERENCES presale_orders(order_id),
 cutoff INTEGER NOT NULL,verified INTEGER NOT NULL CHECK(verified=1))`);
add(`CREATE TABLE inv_admissions(order_id TEXT PRIMARY KEY NOT NULL REFERENCES p0_orders(order_id),
 policy INTEGER NOT NULL REFERENCES inv_receipts(seq),at INTEGER NOT NULL,deadline INTEGER NOT NULL)`);
add(`CREATE TABLE inv_promos(channel TEXT NOT NULL,ref TEXT NOT NULL,round INTEGER NOT NULL CHECK(round>0),
 at INTEGER NOT NULL,PRIMARY KEY(channel,ref))`);
add(`CREATE TABLE inv_seals(order_id TEXT PRIMARY KEY NOT NULL REFERENCES p0_orders(order_id),sku TEXT NOT NULL,
 body TEXT NOT NULL CHECK(json_valid(body) AND json_array_length(body) BETWEEN 1 AND 10))`);
add(`CREATE TABLE inv_slots(order_id TEXT NOT NULL,box_no INTEGER NOT NULL,slot_index INTEGER NOT NULL,
 pool_key TEXT NOT NULL,batch_id TEXT NOT NULL,PRIMARY KEY(order_id,slot_index),
 FOREIGN KEY(batch_id,pool_key) REFERENCES quest_card_batch_caps(batch_id,pool_key))`);
add(`CREATE TABLE inv_origins(card_id TEXT PRIMARY KEY NOT NULL REFERENCES quest_cards(card_id),
 batch_id TEXT NOT NULL,pool_key TEXT NOT NULL,channel TEXT NOT NULL,ref TEXT,at INTEGER NOT NULL,
 FOREIGN KEY(batch_id,pool_key) REFERENCES quest_card_batch_caps(batch_id,pool_key))`);
add('CREATE INDEX inv_by_pool ON inv_origins(batch_id,pool_key,channel)');
add('CREATE INDEX inv_by_owner ON quest_card_supply_reservations(owner_ref,owner_type,pool_key)');
add(`CREATE TABLE inv_moves(id INTEGER PRIMARY KEY,batch_id TEXT NOT NULL,pool_key TEXT NOT NULL,
 kind TEXT NOT NULL,ref TEXT NOT NULL,delta INTEGER NOT NULL,at INTEGER NOT NULL)`);
add(`CREATE VIEW inv_policy AS SELECT seq,body FROM inv_receipts WHERE kind='policy' ORDER BY seq DESC LIMIT 1`);
add(`CREATE VIEW inv_order_totals AS SELECT owner_ref,owner_type,pool_key,sum(initial_count) initial_count,
 sum(reserved_count) reserved_count,CASE WHEN sum(reserved_count)>0 THEN 'RESERVED'
 WHEN max(status='CONSUMED') THEN 'CONSUMED' ELSE 'RELEASED' END status
 FROM quest_card_supply_reservations GROUP BY owner_ref,owner_type,pool_key`);
add(`CREATE VIEW inv_balance AS
 WITH held AS (SELECT batch_id,pool_key,sum(reserved_count) n,
 sum(CASE WHEN owner_type='CHEST' AND owner_ref NOT LIKE '%:ref' THEN reserved_count ELSE 0 END) buyer,
 sum(CASE WHEN owner_type='CHEST' AND owner_ref LIKE '%:ref' THEN reserved_count ELSE 0 END) referral
 FROM quest_card_supply_reservations WHERE status='RESERVED' GROUP BY batch_id,pool_key),
 used AS (SELECT batch_id,pool_key,count(*) minted,sum(channel='CHEST') buyer,
 sum(channel='CHEST_REFERRAL') referral FROM inv_origins GROUP BY batch_id,pool_key)
 SELECT c.*,i.seq,i.first_round,i.last_round,i.effective,i.ends,
 c.max_supply-c.minted_count-coalesce(h.n,0) free,coalesce(u.minted,0) actual,coalesce(h.n,0) held,
 json_extract(r.body,'$.buyer.'||c.tier)-coalesce(h.buyer,0)-coalesce(u.buyer,0) buyer,
 json_extract(r.body,'$.referral.'||c.tier)-coalesce(h.referral,0)-coalesce(u.referral,0) referral,
 json_extract(r.body,'$.counts.'||c.tier) promised
 FROM quest_card_batch_caps c LEFT JOIN inv_issues i USING(batch_id)
 LEFT JOIN inv_receipts r USING(seq) LEFT JOIN held h USING(batch_id,pool_key)
 LEFT JOIN used u USING(batch_id,pool_key)`);
// The catalog pins both the reward ID and the order of cards in each box.
// Tier order in a reward is independent of the order of the inventory pools.
add(`CREATE VIEW inv_draws AS SELECT i.order_id,i.box_no,
 (i.box_no-1)*json_extract(f.value,'$[3]')+k.key slot_index,k.value||'_TRADABLE' pool_key,
 row_number() OVER(PARTITION BY i.order_id,k.value ORDER BY i.box_no,k.key) ordinal
 FROM presale_box_items i JOIN presale_orders o USING(order_id) JOIN p0_orders s USING(order_id)
 JOIN json_each('${JSON.stringify(rewards)}') f ON json_extract(f.value,'$[0]')=o.sku_id
 AND json_extract(f.value,'$[1]')=i.a9_raw AND json_extract(f.value,'$[2]')=coalesce(i.reward_id,0)
 JOIN json_each(f.value,'$[4]') k`);
add(`CREATE VIEW inv_expected AS WITH lots AS (
 SELECT owner_ref,pool_key,batch_id,initial_count,sum(initial_count) OVER(
 PARTITION BY owner_ref,pool_key ORDER BY seq) upto FROM quest_card_supply_reservations JOIN inv_issues USING(batch_id)
 WHERE owner_type='CHEST')
 SELECT order_id,box_no,slot_index,pool_key,batch_id FROM inv_draws d JOIN lots l USING(pool_key)
 WHERE l.owner_ref=d.order_id AND d.ordinal BETWEEN l.upto-l.initial_count+1 AND l.upto`);
add(`CREATE TRIGGER inv_seal AFTER UPDATE OF bonus_status ON presale_order_reservations
 WHEN NEW.bonus_status='SETTLED' AND OLD.bonus_status='RESERVED'
 AND EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id) BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM p0_orders s WHERE s.order_id=NEW.order_id AND s.released=0
 AND s.quantity=(SELECT count(*) FROM presale_box_items WHERE order_id=s.order_id)
 AND EXISTS(SELECT 1 FROM inv_seals a WHERE a.order_id=s.order_id AND json_array_length(a.body)=s.quantity
 AND NOT EXISTS(SELECT 1 FROM presale_box_items i WHERE i.order_id=s.order_id AND
 (json_extract(a.body,'$['||(i.box_no-1)||'].a9Raw') IS NOT i.a9_raw OR
 json_extract(a.body,'$['||(i.box_no-1)||'].rewardId') IS NOT i.reward_id)))
 AND NOT EXISTS(SELECT 1 FROM json_each(s.cards) k LEFT JOIN inv_order_totals h
 ON h.owner_type='CHEST' AND h.owner_ref=s.order_id AND h.pool_key='T'||k.key||'_TRADABLE'
 WHERE k.key>0 AND (k.value*s.quantity<>coalesce(h.initial_count,0) OR h.reserved_count<>h.initial_count)))
 THEN RAISE(ABORT,'INVENTORY_REVIEW') END;
 INSERT INTO inv_slots SELECT * FROM inv_expected WHERE order_id=NEW.order_id;
 SELECT CASE WHEN changes()<>(SELECT count(*) FROM inv_draws WHERE order_id=NEW.order_id)
 OR (SELECT count(DISTINCT box_no) FROM inv_slots WHERE order_id=NEW.order_id)
 <>(SELECT quantity FROM p0_orders WHERE order_id=NEW.order_id) THEN RAISE(ABORT,'INVENTORY_DRAW') END;
 UPDATE quest_card_supply_reservations SET reserved_count=(SELECT count(*) FROM inv_slots x WHERE x.order_id=NEW.order_id
 AND x.batch_id=quest_card_supply_reservations.batch_id AND x.pool_key=quest_card_supply_reservations.pool_key),
 status=CASE WHEN EXISTS(SELECT 1 FROM inv_slots x WHERE x.order_id=NEW.order_id
 AND x.batch_id=quest_card_supply_reservations.batch_id AND x.pool_key=quest_card_supply_reservations.pool_key)
 THEN 'RESERVED' ELSE 'RELEASED' END,updated_at=NEW.updated_at WHERE owner_type='CHEST' AND owner_ref=NEW.order_id;
 END`);
add(`CREATE TRIGGER inv_mint AFTER UPDATE OF status ON quest_card_chest_drop_plans
 WHEN NEW.status='MINTED' AND OLD.status='PLANNED' AND EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id)
 BEGIN
 INSERT INTO inv_origins SELECT q.card_id,x.batch_id,x.pool_key,q.source_kind,q.source_ref,NEW.updated_at
 FROM inv_slots x JOIN quest_cards q ON q.card_id=NEW.card_id WHERE x.order_id=NEW.order_id AND x.slot_index=NEW.slot_index
 AND x.pool_key=NEW.tier||'_TRADABLE' AND q.tier=NEW.tier AND q.source_kind='CHEST' AND q.source_ref=x.order_id;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'INVENTORY_SLOT') END;
 END`);
add(`CREATE TRIGGER inv_invite AFTER INSERT ON quest_cards
 WHEN NEW.source_kind='CHEST_REFERRAL' AND EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.source_ref)
 BEGIN
 INSERT INTO inv_origins SELECT NEW.card_id,batch_id,pool_key,NEW.source_kind,NEW.source_ref,NEW.created_at
 FROM quest_card_supply_reservations JOIN inv_issues USING(batch_id)
 WHERE owner_type='CHEST' AND owner_ref=NEW.source_ref||':ref' AND pool_key=NEW.tier||'_TRADABLE'
 AND status='RESERVED' AND EXISTS(SELECT 1 FROM presale_orders WHERE order_id=NEW.source_ref AND status='COMPLETED')
 ORDER BY seq LIMIT 1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'INVENTORY_REFERRAL') END;
 END`);
add(`CREATE TRIGGER inv_consume AFTER INSERT ON inv_origins
 WHEN NEW.channel IN('CHEST','CHEST_REFERRAL') AND EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.ref)
 BEGIN
 UPDATE quest_card_supply_reservations SET reserved_count=reserved_count-1,
 status=CASE WHEN reserved_count=1 THEN 'CONSUMED' ELSE 'RESERVED' END,updated_at=NEW.at
 WHERE batch_id=NEW.batch_id AND pool_key=NEW.pool_key AND owner_type='CHEST' AND status='RESERVED'
 AND owner_ref=NEW.ref||CASE WHEN NEW.channel='CHEST' THEN '' ELSE ':ref' END;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'INVENTORY_DEBIT') END;
 UPDATE quest_card_batch_caps SET minted_count=minted_count+1,updated_at=NEW.at
 WHERE batch_id=NEW.batch_id AND pool_key=NEW.pool_key AND minted_count<max_supply;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'INVENTORY_CAP') END;
 END`);

export const historicalOrigins=`SELECT card_id,'batch_1',CASE WHEN source_kind='NEWBIE_FREE' THEN 'T1_NEWBIE_BOUND'
 ELSE tier||'_TRADABLE' END,source_kind,source_ref,created_at FROM quest_cards
 WHERE source_kind<>'FUSION' AND (tradable=1 OR source_kind IN ('NEWBIE_FREE','T9'))`;
add(`CREATE TRIGGER inv_nonseason AFTER INSERT ON quest_cards
 WHEN (NEW.source_kind NOT IN ('CHEST','CHEST_REFERRAL') OR NOT EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.source_ref))
 AND NOT (NEW.tradable=1 AND EXISTS(SELECT 1 FROM inv_promos WHERE channel=NEW.source_kind AND ref=NEW.source_ref))
 BEGIN INSERT INTO inv_origins ${historicalOrigins} AND card_id=NEW.card_id; END`);
add(`CREATE TRIGGER inv_promo_debit AFTER INSERT ON quest_cards WHEN NEW.tradable=1 AND EXISTS(
 SELECT 1 FROM inv_promos WHERE channel=NEW.source_kind AND ref=NEW.source_ref) BEGIN
 INSERT INTO inv_origins SELECT NEW.card_id,c.batch_id,c.pool_key,j.channel,j.ref,j.at
 FROM inv_promos j JOIN inv_balance c ON c.pool_key=NEW.tier||'_TRADABLE'
 JOIN inv_receipts d ON d.seq=c.seq WHERE j.channel=NEW.source_kind AND j.ref=NEW.source_ref
 AND c.free>0 AND c.minted_count=c.actual AND c.promised=c.max_supply
 AND j.at>=c.effective AND (c.ends IS NULL OR j.at<c.ends) AND j.round BETWEEN c.start_round AND c.end_round
 AND (c.seq=1 OR (SELECT count(*) FROM inv_origins x WHERE x.channel=j.channel AND x.pool_key=c.pool_key
 AND x.batch_id=c.batch_id)<json_extract(d.body,'$.grants.'||j.channel||'.'||NEW.tier)) ORDER BY c.seq LIMIT 1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'BATCH_SUPPLY_CAP_REACHED') END;
 UPDATE quest_card_batch_caps SET minted_count=minted_count+1,updated_at=NEW.created_at
 WHERE pool_key=NEW.tier||'_TRADABLE' AND batch_id=(SELECT batch_id FROM inv_origins WHERE card_id=NEW.card_id)
 AND minted_count<max_supply;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'BATCH_SUPPLY_CAP_REACHED') END;
 END`);
add(`CREATE TRIGGER inv_protect BEFORE INSERT ON quest_card_supply_reservations
 WHEN NEW.owner_type='CHEST' BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM inv_admissions a JOIN p0_orders s USING(order_id)
 JOIN inv_balance c ON c.batch_id=NEW.batch_id AND c.pool_key=NEW.pool_key
 WHERE a.order_id=CASE WHEN NEW.owner_ref LIKE '%:ref' THEN substr(NEW.owner_ref,1,length(NEW.owner_ref)-4) ELSE NEW.owner_ref END
 AND s.released=0 AND a.at=NEW.created_at AND c.effective<=a.at AND (c.ends IS NULL OR c.ends>a.at)
 AND s.round=NEW.batch_round_id AND s.round BETWEEN first_round AND last_round AND c.free>=NEW.initial_count
 AND NEW.initial_count=NEW.reserved_count AND c.promised=c.max_supply AND c.actual=c.minted_count
 AND (CASE WHEN NEW.owner_ref LIKE '%:ref' THEN c.referral ELSE c.buyer END)>=NEW.initial_count)
 THEN RAISE(ABORT,'INVENTORY_SHORT') END; END`);
add(`CREATE TRIGGER inv_require_scan BEFORE UPDATE OF status ON presale_order_reservations
 WHEN NEW.status='RELEASED' AND OLD.status='ACTIVE' AND EXISTS(SELECT 1 FROM p0_orders WHERE order_id=NEW.order_id)
 AND NOT EXISTS(SELECT 1 FROM inv_clearances WHERE order_id=NEW.order_id AND verified=1)
 BEGIN SELECT RAISE(ABORT,'INVENTORY_SCAN_REQUIRED'); END`);
add(`CREATE TRIGGER inv_protect_quota BEFORE UPDATE OF cap_count ON quest_card_promo_quotas
 WHEN NEW.cap_count<>OLD.cap_count AND (NEW.channel='NEWBIE_FREE' OR NOT EXISTS(
 SELECT 1 FROM inv_policy p JOIN json_each(p.body,'$.quotas') q
 WHERE json_extract(q.value,'$[0]')=NEW.channel AND json_extract(q.value,'$[1]')=NEW.tier
 AND json_extract(q.value,'$[2]')=NEW.cap_count AND NEW.cap_count>=OLD.minted_count+OLD.reserved_count))
 BEGIN SELECT RAISE(ABORT,'INVENTORY_APPROVAL_REQUIRED'); END`);
add(`CREATE TRIGGER inv_pending BEFORE INSERT ON inv_admissions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM inv_policy WHERE seq=NEW.policy)
 THEN RAISE(ABORT,'SEASON_CHANGED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM p0_orders s JOIN p0_orders r ON s.wallet=r.wallet OR s.account=r.account
 JOIN presale_order_reservations v ON v.order_id=r.order_id WHERE s.order_id=NEW.order_id AND s.order_id<>r.order_id
 AND json_extract(s.cards,'$[5]')>0 AND json_extract(r.cards,'$[5]')>0 AND v.bonus_status='RESERVED')
 THEN RAISE(ABORT,'INVENTORY_PENDING') END; END`);
for(const [action,event,delta] of [['INSERT','hold','NEW.reserved_count'],['UPDATE','adjust','NEW.reserved_count-OLD.reserved_count']])
 add(`CREATE TRIGGER inv_${event} AFTER ${action} ON quest_card_supply_reservations
 BEGIN INSERT INTO inv_moves(batch_id,pool_key,kind,ref,delta,at)
 VALUES(NEW.batch_id,NEW.pool_key,NEW.owner_type||':'||NEW.status,NEW.owner_ref,${delta},NEW.updated_at); END`);
add(`CREATE TRIGGER inv_trace AFTER INSERT ON inv_origins BEGIN
 INSERT INTO inv_moves(batch_id,pool_key,kind,ref,delta,at) VALUES(NEW.batch_id,NEW.pool_key,'MINT',NEW.card_id,1,NEW.at); END`);
for(const table of ['inv_receipts','inv_issues','inv_clearances','inv_promos','inv_seals','inv_slots','inv_origins','inv_moves','inv_admissions','presale_box_items','quest_card_batch_caps']){
 for(const op of ['UPDATE','DELETE']){
 const action=op==='DELETE'?op:table==='presale_box_items'?'UPDATE OF order_id,box_no,a9_raw,reward_id':
 table==='quest_card_batch_caps'?'UPDATE OF batch_id,pool_key,max_supply,tier,tradable,start_round,end_round':op;
 add(`CREATE TRIGGER inv_lock_${table}_${op} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'INVENTORY_IMMUTABLE'); END`);
 }}
add(`CREATE VIEW inv_audit_supply AS
 SELECT 'supply' issue FROM inv_balance WHERE seq IS NULL OR free<0 OR actual<>minted_count OR
 (tradable=1 AND (promised IS NOT max_supply OR buyer<0 OR referral<0 OR pool_key<>tier||'_TRADABLE'))
 OR (tradable=0 AND (pool_key<>'T1_NEWBIE_BOUND' OR max_supply<>1000000 OR seq<>1))
 UNION ALL SELECT 'missing' FROM inv_issues i JOIN inv_receipts r USING(seq) JOIN json_each(r.body,'$.counts') k
 WHERE k.value>0 AND NOT EXISTS(SELECT 1 FROM quest_card_batch_caps c WHERE c.batch_id=i.batch_id AND c.pool_key=k.key||'_TRADABLE')
 UNION ALL SELECT 'origin' FROM quest_cards q WHERE q.source_kind<>'FUSION' AND (q.tradable=1 OR q.source_kind IN('NEWBIE_FREE','T9'))
 AND NOT EXISTS(SELECT 1 FROM inv_origins x WHERE x.card_id=q.card_id AND x.channel=q.source_kind AND x.ref IS q.source_ref
 AND substr(x.pool_key,1,2)=q.tier)
 UNION ALL SELECT 'allocation' FROM inv_expected e LEFT JOIN inv_slots s USING(order_id,slot_index)
 WHERE s.batch_id IS NOT e.batch_id OR e.pool_key<>s.pool_key OR e.box_no<>s.box_no
`);
add(`CREATE VIEW inv_audit_delivery AS SELECT 'delivery' issue FROM inv_slots s JOIN quest_card_chest_drop_plans p USING(order_id,slot_index)
 LEFT JOIN inv_origins x USING(card_id) WHERE p.status='MINTED' AND (x.batch_id IS NOT s.batch_id OR x.pool_key IS NOT s.pool_key)
 UNION ALL SELECT 'outstanding' FROM quest_card_supply_reservations h JOIN p0_orders s ON s.order_id=h.owner_ref
 JOIN presale_order_reservations v USING(order_id) WHERE h.owner_type='CHEST' AND v.bonus_status='SETTLED'
 AND h.reserved_count<>(SELECT count(*) FROM inv_slots x LEFT JOIN quest_card_chest_drop_plans p USING(order_id,slot_index)
 WHERE x.order_id=s.order_id AND x.pool_key=h.pool_key AND x.batch_id=h.batch_id AND p.status IS NOT 'MINTED')
 UNION ALL SELECT 'quota' FROM quest_card_promo_quotas q WHERE q.reserved_count+q.minted_count>q.cap_count
 OR (q.channel='CHEST_REFERRAL' AND q.reserved_count<>(SELECT coalesce(sum(reserved_count),0) FROM quest_card_supply_reservations
 WHERE owner_type='CHEST' AND owner_ref LIKE '%:ref' AND pool_key=q.tier||'_TRADABLE'))
 UNION ALL SELECT 'revision' FROM quest_card_supply_cap_revisions
 UNION ALL SELECT 'budget' FROM (SELECT sum(principal) a,sum(bonus) b FROM p0_usage) WHERE a>200000000 OR b>48000000`);
add(`CREATE VIEW inv_audit_journal AS
 WITH totals AS (SELECT batch_id,pool_key,sum(CASE WHEN kind='MINT' THEN delta ELSE 0 END) minted,
 sum(CASE WHEN kind NOT IN('MINT','ISSUE') THEN delta ELSE 0 END) reserved FROM inv_moves GROUP BY batch_id,pool_key)
 SELECT 'journal' issue FROM inv_balance b LEFT JOIN totals t USING(batch_id,pool_key)
 WHERE b.held<>coalesce(t.reserved,0) OR b.minted_count<>coalesce(t.minted,0)
 UNION ALL SELECT 'receipt' FROM inv_issues i JOIN inv_receipts r USING(seq) WHERE i.batch_id IS NOT json_extract(body,'$.batch')
 OR (i.seq>1 AND (r.kind<>'issue' OR i.effective IS NOT json_extract(body,'$.effective')
 OR i.first_round IS NOT json_extract(body,'$.first') OR i.last_round IS NOT json_extract(body,'$.last')
 OR i.ends IS NOT json_extract(body,'$.ends') OR i.effective>r.recorded))
 UNION ALL SELECT 'referral' FROM quest_card_promo_quotas q WHERE q.channel='CHEST_REFERRAL' AND
 q.minted_count<>(SELECT count(*) FROM inv_origins x WHERE x.channel='CHEST_REFERRAL' AND x.pool_key=q.tier||'_TRADABLE')
 UNION ALL SELECT 'chain' FROM inv_receipts r LEFT JOIN inv_receipts p ON p.seq=r.seq-1 WHERE r.seq>1
 AND (p.seq IS NULL OR p.digest IS NOT json_extract(r.body,'$.previous') OR r.seq IS NOT json_extract(r.body,'$.seq'))`);
add('CREATE VIEW inv_audit AS SELECT * FROM inv_audit_supply UNION ALL SELECT * FROM inv_audit_delivery UNION ALL SELECT * FROM inv_audit_journal');
export const inventoryDDL=Object.freeze(d);
export function inventoryPrefix(rows){
 const chain=rows.filter(r=>r.part===0),last=chain.at(-1);
 if(last?.name!==inventoryName)return rows;
 const prior=chain.at(-2);
 if(prior?.name!=='0014_realm_v11.sql'||last.id!==prior.id+1)return null;
 if(!Object.entries(d).every(([name,sql])=>rows.some(r=>r.part===1&&r.name===name&&r.sql===sql)))return null;
 const audit=rows.find(r=>r.name==='p3_order_audit');
 if(!audit?.sql.includes(newJoin))return null;
 return rows.filter(r=>r!==last&&!(r.part===1&&Object.hasOwn(d,r.name))).map(r=>r!==audit?r:{...r,sql:r.sql.replace(newJoin,oldJoin)});
}
