import {inventoryDDL,inventoryName,upgradeAudit,historicalOrigins,genesis} from '../../src/v175/inventory-schema.mjs';
import {catalogDigest} from '../../src/v175/d1-catalog.mjs';
import {checkBusiness} from '../../src/v175/business.mjs';
import {editionMigration} from '../../src/v175/realm-revision.mjs';

export const tiers=['T1','T2','T3','T4','T5'];
export const vector=a=>Object.fromEntries(tiers.map((t,i)=>[t,a[i]]));
export async function upgradeInventory(db,network){
 const check=async()=>{
  const issues=await checkBusiness(db,network,true);
  if(issues.length)throw Error(issues.join(','));
 };
 await check();
 const last=await db.prepare('SELECT name,id FROM d1_migrations ORDER BY id DESC LIMIT 1').first();
 if(last.name===inventoryName)return false;
 if(last.name!==editionMigration)throw Error('VERSION');
 const direct=await db.prepare("SELECT 1 FROM sqlite_master WHERE name='direct_control'").first();
 const closed=`EXISTS(SELECT 1 FROM p0_season WHERE id=1 AND accepting=0)
 AND NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch())
 AND NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())
 AND NOT EXISTS(SELECT 1 FROM quest_card_supply_cap_revisions)
 AND NOT EXISTS(SELECT 1 FROM quest_card_supply_budgets)
 AND (SELECT count(*) FROM quest_card_batch_caps)=6
 AND (SELECT count(*) FROM quest_card_batch_caps WHERE batch_id='batch_1' AND start_round=1 AND end_round=10)=6
 AND (SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1)='0014_realm_v11.sql'`+
 (direct?' AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled<>0)':'');
 if(!(await db.prepare('SELECT '+closed+' ok').first()).ok)throw Error('NOT_STOPPED_OR_REVISED');
 const audit=upgradeAudit((await db.prepare("SELECT sql FROM sqlite_master WHERE name='p3_order_audit'").first()).sql);
 const caps=vector(genesis);
 const seed={batch:'batch_1',counts:caps,buyer:caps,referral:caps,scope:'S53-v1',nominal:'340000000'};
 const sql=s=>db.prepare(s);
 const ddls=Object.values(inventoryDDL);
 await db.batch([
  sql('INSERT INTO p3_guard SELECT '+closed),
  ...ddls.filter(s=>!s.startsWith('CREATE TRIGGER')).map(sql),
  sql("INSERT INTO inv_receipts VALUES(1,'genesis',?,?,'existing:batch_1',0)").bind(JSON.stringify(seed),await catalogDigest(seed)),
  sql("INSERT INTO inv_issues VALUES('batch_1',1,0,NULL,1,53)"),
  sql('INSERT INTO inv_origins '+historicalOrigins),
  sql('INSERT INTO inv_slots SELECT * FROM inv_expected'),
  sql(`INSERT INTO inv_moves(batch_id,pool_key,kind,ref,delta,at)
   SELECT batch_id,pool_key,'OPENING',owner_ref,reserved_count,updated_at FROM quest_card_supply_reservations`),
  sql("INSERT INTO inv_moves(batch_id,pool_key,kind,ref,delta,at) SELECT batch_id,pool_key,'MINT',card_id,1,at FROM inv_origins"),
  sql('DROP VIEW p3_order_audit'),sql(audit),
  ...ddls.filter(s=>s.startsWith('CREATE TRIGGER')).map(sql),
  sql('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(last.id+1,inventoryName),
  sql("UPDATE quest_card_transparency_state SET ledger_seq=ledger_seq+1 WHERE batch_id='batch_1'"),
  sql('INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM inv_audit) AND NOT EXISTS(SELECT 1 FROM p3_order_audit)')
 ]);
 await check();
 return true;
}
