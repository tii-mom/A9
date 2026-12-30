// Offline library only. No endpoint discovery, secrets, account selection or remote execution.
import {checkStandaloneD1} from '../../src/v175/database.mjs';
import {catalogDigest} from '../../src/v175/d1-catalog.mjs';
import {profiles} from '../../src/v175/business-profiles.mjs';
import {checkBusiness} from '../../src/v175/business.mjs';
import {statements,releaseName} from './compile.mjs';
export async function migrateClosed(db,network){
 const rows=(await db.prepare('SELECT id,name FROM d1_migrations ORDER BY id').all()).results;
 const check=async()=>{const errors=await checkBusiness(db,network); if(errors.length)throw Error(errors.join(','))};
 if(rows.at(-1)?.name===releaseName){await check();return false}
 const batch=statements(network);
 if((await checkStandaloneD1(db)).length||await catalogDigest(batch)!==profiles[network].digest)throw Error('BASE_MISMATCH');
 const barrier=`NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>=unixepoch())
 AND NOT EXISTS(SELECT 1 FROM cron_stage_leases WHERE lease_until>=unixepoch())
 AND NOT EXISTS(SELECT 1 FROM runner_heartbeats WHERE network<>?)
 AND NOT EXISTS(SELECT 1 FROM presale_orders WHERE json_extract(checkout_quote_json,'$.network')<>?)
 AND (SELECT COUNT(*) FROM d1_migrations)=?`+
 (rows.some(r=>r.name==='0006_direct_v3.sql')?' AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled<>0)':'');
 const args=[network,network,rows.length];
 if(!(await db.prepare('SELECT '+barrier+' AS stopped').bind(...args).first()).stopped)throw Error('NOT_STOPPED');
 await db.batch([...batch.map(q=>db.prepare(q)),db.prepare('INSERT INTO p3_guard SELECT '+barrier).bind(...args),
   db.prepare('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(rows.length+1,releaseName)]);
 await check();return true
}
