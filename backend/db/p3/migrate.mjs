// Local, reviewed-script runner. Deliberately has no Wrangler configuration or remote binding discovery.
import {readFileSync} from 'node:fs';
import {hash} from 'node:crypto';
import {P3} from '../../src/v175/p3-pins.mjs';
import {checkP3} from '../../src/v175/p3-readiness.mjs';
import {checkStandaloneD1} from '../../src/v175/database.mjs';
export const read=n=>readFileSync(new URL(n,import.meta.url),'utf8');
export async function migrate(db,{cut=-1}={}){
 const scripts=read('statements.json');
 if(hash('sha256',scripts)!==P3.batch||hash('sha256',read(P3.name))!==P3.sql)throw Error('SOURCE_DRIFT');
 if(await db.prepare('SELECT id FROM d1_migrations WHERE name=?').bind(P3.name).first()){
  if((await checkP3(db)).length)throw Error('P3_MISMATCH');
  return false;
 }
 const base=await checkStandaloneD1(db);
 if(base.length)throw Error(base.join(','));
 const old=await db.prepare('SELECT id,name FROM d1_migrations ORDER BY id').all();
 if(!P3.paths.some(p=>JSON.stringify(p)===JSON.stringify(old.results.map(v=>v.name))))throw Error('UNSUPPORTED_HISTORY');
 const direct=old.results.some(x=>x.name==='0006_direct_v3.sql');
 const stopped="NOT EXISTS(SELECT 1 FROM runner_leases WHERE lease_until>unixepoch())"+
  (direct?" AND NOT EXISTS(SELECT 1 FROM direct_control WHERE enabled=1)":"");
 if(!(await db.prepare("SELECT "+stopped+" AS stopped").first()).stopped)throw Error('WRITERS_ACTIVE');
 const batch=JSON.parse(scripts).map(s=>db.prepare(s));
 // Validate the maintenance barrier again inside the atomic batch. Never change a writer's state.
 batch.push(db.prepare('INSERT INTO p3_guard SELECT '+stopped));
 if(cut>=0)batch.splice(cut,0,db.prepare("INSERT INTO d1_migrations(id,name) VALUES(1,'INTERRUPT')"));
 batch.push(db.prepare('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(old.results.length+1,P3.name));
 await db.batch(batch);
 if((await checkP3(db)).length)throw Error('P3_POSTCHECK_MAINTENANCE');
 return true;
}
