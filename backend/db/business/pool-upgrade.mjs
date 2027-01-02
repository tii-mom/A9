import {checkBusiness} from '../../src/v175/business.mjs';
import {inventoryName} from '../../src/v175/inventory-schema.mjs';
import {migration,extra,changed,orderAudit} from '../../src/v175/pool-schema.mjs';

export async function upgradePool(db,network){
 const check=async()=>{
  const issues=await checkBusiness(db,network,true);
  if(issues.length)throw Error(issues.join(','));
 };
 await check();
 const last=await db.prepare('SELECT name,id FROM d1_migrations ORDER BY id DESC LIMIT 1').first();
 if(last.name===migration)return false;
 if(last.name!==inventoryName)throw Error('VERSION');
 const sql=s=>db.prepare(s);
 const direct=await sql("SELECT 1 FROM sqlite_master WHERE name='direct_control'").first();
 const closed=`EXISTS(SELECT 1 FROM p0_season WHERE id=1 AND accepting=0)
 AND NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch())
 AND NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())
 AND (SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1)='${inventoryName}'`+
 (direct?' AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled<>0)':'');
 if(!(await sql('SELECT '+closed+' ok').first()).ok)throw Error('NOT_STOPPED');
 const audit=orderAudit((await sql("SELECT sql FROM sqlite_master WHERE name='p3_order_audit'").first()).sql);
 // Rebuild just the leaf table inside the atomic migration. No FK toggles
 // or writable_schema. Preserve all old column values, indexes and locks.
 const related=(await sql("SELECT sql FROM sqlite_master WHERE tbl_name='presale_box_items' AND type IN ('trigger','index') AND sql IS NOT NULL").all()).results;
 const ddl=['CREATE TABLE f40_copy AS SELECT * FROM presale_box_items',
  'DROP TABLE presale_box_items',changed.presale_box_items,
  'INSERT INTO presale_box_items SELECT * FROM f40_copy',
  'INSERT INTO p3_guard SELECT NOT EXISTS(SELECT * FROM f40_copy EXCEPT SELECT * FROM presale_box_items)',
  'DROP TABLE f40_copy',...related.map(r=>r.sql),...Object.values(extra)];
 for(const [name,s] of Object.entries({...changed,p3_order_audit:audit})){
  if(name==='presale_box_items')continue;
  if(name==='direct_blind_rewards'&&!direct)continue;
  ddl.push('DROP '+s.split(' ')[1]+' '+name,s);
 }
 await db.batch([sql('INSERT INTO p3_guard SELECT '+closed),...ddl.map(sql),
  sql('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(last.id+1,migration),
  sql('INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM inv_audit) AND NOT EXISTS(SELECT 1 FROM p3_order_audit) AND NOT EXISTS(SELECT 1 FROM f40_audit)')]);
 await check();
 return true;
}
