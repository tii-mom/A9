import {version,ddl} from '../../src/v175/genesis-schema.mjs';
import {upgradePool as upgradePrevious} from './pool-upgrade.mjs';
import {migration} from '../../src/v175/pool-schema.mjs';
import {continuityDDL,continuityVersion} from '../../src/v175/continuity-schema.mjs';
import {routedOrigins} from '../../src/v175/period-schema.mjs';
import {checkBusiness} from '../../src/v175/business.mjs';

// Each boundary remains independently recoverable. Old snapshots are never restored over new orders.
export async function upgradeProtectedPool(db,network){
 const latest=()=>db.prepare('SELECT id,name FROM d1_migrations ORDER BY id DESC LIMIT 1').first();
 const verify=async()=>{const issues=await checkBusiness(db,network,true);if(issues.length)throw Error(issues.join(','))};
 await verify();
 if((await latest()).name===version)return false;
 await upgradeThrough17(db,network);
 const prev=await latest();
 const stopped=`(SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1)='${continuityVersion}' AND
 EXISTS(SELECT 1 FROM p0_season WHERE accepting=0 AND id=1) AND
 NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch()) AND
 NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())`+
 (await db.prepare("SELECT 1 FROM sqlite_master WHERE name='direct_control'").first()?' AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled<>0)':'');
 if(!(await db.prepare('SELECT '+stopped+' ok').first()).ok)throw Error('NOT_STOPPED');
 await db.batch([db.prepare('INSERT INTO p3_guard SELECT '+stopped),
  ...Object.values(ddl).map(sql=>db.prepare(sql)),
  db.prepare('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(prev.id+1,version)]);
 await verify();
 return true;
}
export async function upgradeThrough17(db,network){
 const last=()=>db.prepare('SELECT name,id FROM d1_migrations ORDER BY id DESC LIMIT 1').first();
 const verify=async()=>{const errors=await checkBusiness(db,network,true);if(errors.length)throw Error(errors.join(','))};
 await verify();
 if((await last()).name===continuityVersion)return false;
 if((await last()).name!==migration)await upgradePrevious(db,network);
 const prev=await last();
 const direct=await db.prepare("SELECT 1 FROM sqlite_master WHERE name='direct_control'").first();
 const closed=`(SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1)='${migration}' AND
 EXISTS(SELECT 1 FROM p0_season WHERE accepting=0 AND id=1) AND
 NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch()) AND
 NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())`+
 (direct?' AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled<>0)':'');
 if(!(await db.prepare('SELECT '+closed+' ok').first()).ok)throw Error('NOT_STOPPED');
 await db.batch([db.prepare('INSERT INTO p3_guard SELECT '+closed),
  db.prepare('DROP TRIGGER inv_nonseason'),db.prepare(routedOrigins),
  ...Object.values(continuityDDL).map(sql=>db.prepare(sql)),
  db.prepare('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(prev.id+1,continuityVersion),
  db.prepare('INSERT INTO p3_guard SELECT NOT EXISTS(SELECT 1 FROM c17_audit)')]);
 await verify();
 return true;
}
