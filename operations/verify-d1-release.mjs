// Input: a complete, privately exported Wrangler SQL dump. No Cloudflare credentials or remote writes.
// node operations/verify-d1-release.mjs <export.sql> <new-private-directory> 0001|0002|0003|0004|0005 [expected-sha256]
import {createHash} from 'node:crypto';
import {DatabaseSync,constants as C,backup} from 'node:sqlite';
import {readFileSync,writeFileSync,mkdirSync,realpathSync,lstatSync} from 'node:fs';
import {resolve,join,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {RELEASE_MIGRATIONS as releases} from './lib/production-env.mjs';
import {reviewedScripts} from '../backend/db/init-local.mjs';
import {isD1Metadata,checkStandaloneD1,checkStandaloneSeeds,STANDALONE_RELEASE_MIGRATIONS,ORACLE_MIGRATION} from '../backend/src/v175/database.mjs';
import {schemaSnapshot,compareSnapshots} from '../backend/db/check-schema.mjs';
import {reconcile} from './reconcile.mjs';

const root = resolve(import.meta.dirname,'..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const requireOk = (ok,code) => { if (!ok) throw Error('D1_CHECK_'+code); };
const series = [...releases.map(r=>r.name),ORACLE_MIGRATION];
const business = db => schemaSnapshot(db).filter(t=>!['d1_migrations','_cf_KV'].includes(t.name) && !isD1Metadata(t));
const totals = db => ['presale_orders','presale_payouts','presale_inbound_txs','chain_scan_cursors','quest_cards']
  .map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);

function restore(sql) {
  const db = new DatabaseSync(':memory:',{allowExtension:false});
  try {
    // Dumps cannot attach databases, load extensions or change host paths.
    db.setAuthorizer((action,a,b) => {
      if ([C.SQLITE_ATTACH,C.SQLITE_DETACH,C.SQLITE_CREATE_VTABLE,C.SQLITE_DROP_VTABLE].includes(action)
          || (action===C.SQLITE_FUNCTION && String(b).toLowerCase()==='load_extension')
          || (action===C.SQLITE_PRAGMA && !['foreign_keys','defer_foreign_keys'].includes(String(a).toLowerCase()))) return C.SQLITE_DENY;
      return C.SQLITE_OK;
    });
    db.exec(sql);
    db.setAuthorizer(null);
    requireOk(!db.isTransaction,'UNCOMMITTED');
    return db;
  } catch (e) { db.close(); throw e; }
}

async function verify(db,ref,n) {
  const rows = db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
  requireOk(rows.length === n && rows.every((r,i)=>r.name===series[i]),'SEQUENCE');
  requireOk(compareSnapshots(business(ref),business(db)).equal,'SCHEMA');
  requireOk(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok'
    && db.prepare('PRAGMA foreign_key_check').all().length===0,'INTEGRITY');
  const missing = await (n < 4 ? checkStandaloneSeeds : checkStandaloneD1)({prepare(sql){
    const stmt = db.prepare(sql);
    return {all:()=>({results:stmt.all()}),first:()=>stmt.get()};
  }});
  requireOk(!missing.length,'SEEDS');
  requireOk(!db.prepare("SELECT 1 FROM runner_heartbeats WHERE network!='mainnet' LIMIT 1").get(),'NETWORK');
}

export async function backupAndVerify(source,output,expected,sha) {
  requireOk(/^000[1-5]$/.test(expected) && releases.length===4
    && series.slice(0,4).join()===STANDALONE_RELEASE_MIGRATIONS.join(),'EXPECTED_VERSION');
  const n=Number(expected);
  const scripts = releases.map(m=>{
    const bytes=readFileSync(join(root,m.path));
    requireOk(bytes.length===m.bytes && hash(bytes)===m.sha256,'RELEASE_DIGEST');
    return bytes.toString();
  });
  scripts.push(reviewedScripts(5)[4].sql);
  const stat=lstatSync(source);
  requireOk(stat.isFile() && (stat.mode&0o077)===0,'DUMP_PERMISSIONS');
  const dir=join(realpathSync(dirname(resolve(output))),basename(resolve(output)));
  requireOk(!dir.startsWith(root+'/') && dir!==root,'OUTSIDE_REPOSITORY_REQUIRED');
  const bytes=readFileSync(source);
  const digest=hash(bytes);
  requireOk(bytes.length>0 && (sha===undefined || sha===digest),'DUMP_DIGEST');
  mkdirSync(dir,{mode:0o700});
  const write=(name,data)=>writeFileSync(join(dir,name),data,{mode:0o600,flag:'wx'});
  write('export.sql',bytes);
  const copy=readFileSync(join(dir,'export.sql'));
  requireOk(hash(copy)===digest,'COPY');
  const db=restore(copy.toString('utf8'));
  const ref=new DatabaseSync(':memory:');
  try {
    for (const sql of scripts.slice(0,n)) ref.exec(sql);
    await verify(db,ref,n);
    const before=totals(db);
    // Keep the restored copy at its original version. Rehearse increments only in RAM.
    write('restored.sqlite','');
    const target=join(dir,'restored.sqlite');
    await backup(db,target);
    const disk=new DatabaseSync(target,{readOnly:true});
    try {
      await verify(disk,ref,n);
      requireOk(before.join()===totals(disk).join(),'RESTORE_COUNTS');
    } finally {disk.close()}
    for (let i=n;i<scripts.length;i++) {
      ref.exec(scripts[i]);
      db.exec('BEGIN IMMEDIATE');
      db.exec(scripts[i]);
      db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').run(series[i]);
      db.exec('COMMIT');
      await verify(db,ref,i+1);
      requireOk(before.join()===totals(db).join(),'DATA_CHANGED');
    }
    const report=reconcile(db,{network:'mainnet'});
    const result={ok:report.ok,sourceVersion:expected,planned:series.slice(n),rehearsedThrough:'0005',
      integrity:'ok',foreignKeyViolations:0,businessTables:business(db).filter(o=>o.type==='table').length,
      dumpSha256:digest,sqliteSha256:hash(readFileSync(target)),counts:before,
      anomalies:report.anomalies?.length,recipientCheck:report.summary?.quotes?.inboundRecipientCheck};
    write('verification.json',JSON.stringify(result,null,2)+'\n');
    return result;
  } finally {db.close();ref.close()}
}
if (resolve(process.argv[1] || '')===fileURLToPath(import.meta.url)) {
  try {
    const r=await backupAndVerify(...process.argv.slice(2));
    console.log(JSON.stringify(r));
    if (!r.ok) process.exitCode=1;
  } catch(e) {
    console.error(/^D1_CHECK_[A-Z_]+$/.test(e.message)?e.message:'D1_CHECK_FAILED');
    process.exitCode=1;
  }
}
