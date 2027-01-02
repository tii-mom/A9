// Later editions are separately approved, whole-batch card entitlements, never zero-value Jetton payouts.
import {inventoryDDL} from './inventory-schema.mjs';
export const routedOrigins=inventoryDDL.inv_nonseason.replace('WHEN (NEW.source_kind',
 "WHEN NEW.source_kind NOT IN ('PERIOD_BUYER','PERIOD_INVITE') AND (NEW.source_kind");
const tables={};
function add(sql){tables[sql.split(' ')[2].split('(')[0]]=sql.trim()}
add(`CREATE TABLE c17_period(batch TEXT PRIMARY KEY NOT NULL REFERENCES inv_issues(batch_id),number INTEGER UNIQUE NOT NULL CHECK(number>=2),
 seq INTEGER NOT NULL UNIQUE REFERENCES inv_receipts(seq),basis TEXT NOT NULL,evidence TEXT NOT NULL)`);
add(`CREATE TABLE c17_offers(batch TEXT NOT NULL REFERENCES c17_period(batch),sku TEXT NOT NULL,price INTEGER NOT NULL CHECK(price>0),
 units INTEGER NOT NULL CHECK(units>0),cards TEXT NOT NULL CHECK(json_valid(cards)),tier TEXT NOT NULL,gift INTEGER NOT NULL CHECK(gift>0),
 PRIMARY KEY(batch,sku))`);
add(`CREATE TABLE c17_orders(id TEXT PRIMARY KEY NOT NULL,batch TEXT NOT NULL,sku TEXT NOT NULL,
 owner TEXT NOT NULL,wallet TEXT NOT NULL,inviter TEXT,invite_wallet TEXT,qty INTEGER NOT NULL CHECK(qty BETWEEN 1 AND 10),
 round INTEGER NOT NULL,at INTEGER NOT NULL,expires INTEGER NOT NULL,total INTEGER NOT NULL,
 CHECK(expires>at AND (inviter IS NULL)=(invite_wallet IS NULL) AND owner IS NOT inviter AND wallet IS NOT invite_wallet),
 FOREIGN KEY(batch,sku) REFERENCES c17_offers(batch,sku))`);
add('CREATE INDEX c17_history ON c17_orders(batch,sku,round)');
add(`CREATE TABLE c17_resolution(id TEXT PRIMARY KEY NOT NULL REFERENCES c17_orders(id),kind TEXT CHECK(kind IN('PAID','CLEARED','REFUNDED')) NOT NULL,
 receipt TEXT UNIQUE NOT NULL,at INTEGER NOT NULL)`);
add(`CREATE TABLE c17_opens(id TEXT NOT NULL REFERENCES c17_orders(id),box INTEGER NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(id,box))`);
add(`CREATE TABLE c17_grants(card TEXT PRIMARY KEY NOT NULL REFERENCES quest_cards(card_id),id TEXT NOT NULL,box INTEGER NOT NULL,
 channel TEXT NOT NULL,tier TEXT NOT NULL,FOREIGN KEY(id,box) REFERENCES c17_opens(id,box))`);
add(`CREATE VIEW c17_live AS SELECT o.*,f.cards,f.gift,f.tier,r.kind FROM c17_orders o JOIN c17_offers f USING(batch,sku)
 LEFT JOIN c17_resolution r USING(id) WHERE r.kind IS NULL OR r.kind='PAID'`);
add(`CREATE VIEW c17_rights AS SELECT o.batch,'PERIOD_BUYER' channel,j.key tier,sum(o.qty*j.value) n
 FROM c17_live o JOIN json_each(o.cards) j GROUP BY 1,3
 UNION ALL SELECT batch,'PERIOD_INVITE',tier,sum(qty*gift) FROM c17_live WHERE inviter IS NOT NULL GROUP BY 1,3`);
add(`CREATE VIEW c17_period_audit AS
 SELECT 'card-cap' issue FROM c17_rights x JOIN c17_period p USING(batch) JOIN inv_receipts r USING(seq)
 WHERE x.n>json_extract(r.body,CASE WHEN channel='PERIOD_BUYER' THEN '$.buyer.' ELSE '$.referral.' END||x.tier)
 UNION ALL SELECT 'missing-origin' FROM c17_grants g LEFT JOIN inv_origins x ON x.card_id=g.card
 JOIN c17_orders o ON o.id=g.id WHERE x.batch_id IS NOT o.batch OR x.channel IS NOT g.channel OR x.pool_key IS NOT (g.tier||'_TRADABLE')
 UNION ALL SELECT 'foreign-spend' FROM inv_origins x JOIN c17_period p ON p.batch=x.batch_id
 WHERE NOT EXISTS(SELECT 1 FROM c17_grants g WHERE g.card=x.card_id)
 UNION ALL SELECT 'missing-card' FROM c17_opens z JOIN c17_live l USING(id)
 WHERE (SELECT count(*) FROM c17_grants g WHERE g.id=z.id AND g.box=z.box)<>
  (SELECT sum(value) FROM json_each(l.cards))+CASE WHEN l.inviter IS NULL THEN 0 ELSE l.gift END`);
add(`CREATE TRIGGER c17_exclusive BEFORE INSERT ON quest_card_supply_reservations
 WHEN EXISTS(SELECT 1 FROM c17_period WHERE batch=NEW.batch_id) BEGIN SELECT RAISE(ABORT,'BATCH_DEDICATED'); END`);
add(`CREATE TRIGGER c17_origins BEFORE INSERT ON inv_origins WHEN EXISTS(SELECT 1 FROM c17_period WHERE batch=NEW.batch_id)
 AND NEW.channel NOT IN ('PERIOD_BUYER','PERIOD_INVITE') BEGIN SELECT RAISE(ABORT,'BATCH_DEDICATED'); END`);
add(`CREATE TRIGGER c17_checkout AFTER INSERT ON c17_orders BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM c17_period p JOIN inv_issues i ON i.batch_id=p.batch
 JOIN c17_offers f ON f.batch=p.batch WHERE f.sku=NEW.sku AND p.batch=NEW.batch AND NEW.round>=11
 AND NEW.round BETWEEN i.first_round AND i.last_round AND NEW.at>=i.effective AND (i.ends IS NULL OR NEW.at<i.ends)
 AND NEW.round=(SELECT max(round_id) FROM rounds_cache WHERE stake_open_at>0 AND stake_open_at<=NEW.at)
 AND NOT EXISTS(SELECT 1 FROM presale_orders WHERE order_id=NEW.id)
 AND NEW.total=f.price*NEW.qty+60000000 AND (SELECT accepting FROM p0_season WHERE id=1)=1
 AND f.units>=(SELECT sum(qty) FROM c17_live WHERE batch=p.batch AND sku=f.sku))
 THEN RAISE(ABORT,'PERIOD_CLOSED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM c17_period_audit) THEN RAISE(ABORT,'PERIOD_INVENTORY') END;
 SELECT CASE WHEN (SELECT rare FROM c17_scope)='ORDER_ROUND' AND EXISTS(
 SELECT 1 FROM c17_live l JOIN json_each(l.cards) j WHERE l.round=NEW.round AND j.key IN ('T4','T5')
 GROUP BY j.key HAVING sum(l.qty*j.value)>(SELECT CASE j.key WHEN 'T4' THEN t4 ELSE t5 END
  FROM c17_limits WHERE round=NEW.round))
 THEN RAISE(ABORT,'RARE_ROUND_FULL') END;
 END`);
add(`CREATE TRIGGER c17_card_open BEFORE INSERT ON c17_opens WHEN NOT EXISTS(
 SELECT 1 FROM c17_live WHERE id=NEW.id AND kind='PAID' AND NEW.box BETWEEN 1 AND qty)
 BEGIN SELECT RAISE(ABORT,'NOT_PAID'); END`);
add(`CREATE TRIGGER c17_deliver AFTER INSERT ON c17_grants BEGIN
 INSERT INTO inv_origins SELECT c.card_id,o.batch,c.tier||'_TRADABLE',c.source_kind,c.source_ref,c.created_at
 FROM quest_cards c JOIN c17_live o ON o.id=NEW.id
 WHERE c.card_id=NEW.card AND c.source_kind=NEW.channel AND c.tier=NEW.tier AND c.source_ref=NEW.id
 AND c.owner_user_id=CASE NEW.channel WHEN 'PERIOD_BUYER' THEN o.owner ELSE o.inviter END
 AND c.owner_wallet_key=CASE NEW.channel WHEN 'PERIOD_BUYER' THEN o.wallet ELSE o.invite_wallet END
 AND (SELECT count(*) FROM c17_grants WHERE id=NEW.id AND box=NEW.box AND tier=NEW.tier AND channel=NEW.channel)
 <=CASE WHEN NEW.channel='PERIOD_BUYER' THEN json_extract(o.cards,'$.'||NEW.tier)
 WHEN NEW.channel='PERIOD_INVITE' AND o.tier=NEW.tier THEN o.gift END;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'CARD_BINDING') END;
 UPDATE quest_card_batch_caps SET minted_count=minted_count+1,updated_at=(SELECT at FROM c17_opens WHERE id=NEW.id AND box=NEW.box)
 WHERE batch_id=(SELECT batch FROM c17_orders WHERE id=NEW.id) AND tier=NEW.tier AND minted_count<max_supply;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'CARD_STOCK') END;
 END`);
for(const name of ['c17_period','c17_offers','c17_orders','c17_resolution','c17_opens','c17_grants'])for(const op of ['UPDATE','DELETE'])
 add(`CREATE TRIGGER ${name}_lock_${op} BEFORE ${op} ON ${name} BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END`);
export const periodDDL=Object.freeze(tables);
