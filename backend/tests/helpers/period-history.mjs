// Standalone synthetic prehistory. No copied wallets or real issuer. Only local, empty fixtures.
export function seedHistory(db){
 if(db.localInventoryLab!==true || typeof db.exec!=='function')throw Error('ONLY_LOCAL_HISTORY');
 db.exec(`INSERT INTO c17_scope VALUES(1,2,'ORDER_ROUND',printf('%064d',0));
 UPDATE p0_season SET accepting=1;
 INSERT INTO quest_cards(card_id,serial_no,owner_user_id,owner_wallet_key,tier,face_value_raw,tradable,fusable,source_kind,source_ref,status,created_at,updated_at)
 WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM x WHERE n<230000),
 sizes(t,k,value) AS (VALUES ('T1',230000,'100000000000'),('T2',50000,'1000000000000'),('T3',10000,'10000000000000'),
 ('T4',800,'100000000000000'),('T5',80,'1000000000000000'))
 SELECT t||n,CASE WHEN t IN ('T4','T5') THEN n END,'historical',NULL,t,value,1,1,'EVENT','historical-'||n,'CONSUMED',1,2
 FROM x JOIN sizes ON n<=k;
 UPDATE quest_card_batch_caps SET minted_count=CASE WHEN tier='T1' THEN 230000 ELSE max_supply END WHERE tradable=1;`);
}
