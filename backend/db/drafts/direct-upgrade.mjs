// Offline rehearsals only. No binding, credentials, remote client or CLI.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {checkStandaloneD1,DIRECT_HASH,DIRECT_MIGRATION} from '../../src/v175/database.mjs';
import {normalizeHistory} from './direct-history.mjs';

const snapshot=`SELECT json_group_array(json_array(type,name,sql)) FROM (
 SELECT type,name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'
 UNION ALL SELECT 'migration',name,id FROM d1_migrations ORDER BY type,name)`;
async function inspect(db){
  const {state,n,last}=await db.prepare(`SELECT (${snapshot}) state,count(*) n,
    (SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1) last FROM d1_migrations`).first();
  const errors=await checkStandaloneD1(db);
  if(errors.length)throw Error(errors.join(','));
  return {state,n,last};
}
export async function upgrade(db){
  const sql=readFileSync(new URL('./direct-wallet-v1.sql',import.meta.url),'utf8');
  if(createHash('sha256').update(sql).digest('hex')!==DIRECT_HASH)throw Error('DIRECT_SOURCE_DRIFT');
  const {last,n,state}=await inspect(db);
  if(last===DIRECT_MIGRATION)return false;
  // Explicit id and duplicate baseline on snapshot mismatch abort the entire D1 batch.
  await db.batch([
    db.prepare(`INSERT INTO d1_migrations(id,name) SELECT 1,'stale' WHERE (${snapshot}) IS NOT ?`).bind(state),
    ...sql.split('-- statement').map(s=>db.prepare(s.trim())),
    db.prepare('INSERT INTO direct_control VALUES(1,0,0)'),
    db.prepare('INSERT INTO d1_migrations(id,name) VALUES(?,?)').bind(n+1,DIRECT_MIGRATION)
  ]);
  if((await inspect(db)).last!==DIRECT_MIGRATION)throw Error('DIRECT_SCHEMA_MISSING');
  return true;
}
export async function switchDirect(db,epoch,enabled){
  if(typeof enabled!=='boolean'||!Number.isSafeInteger(epoch)||epoch<0)throw Error('INVALID_SWITCH');
  // Never require a healthy runner, history or intact catalog for emergency stop.
  if(!enabled){
    const row=await db.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1 WHERE id=1 AND epoch=? RETURNING epoch')
      .bind(epoch).first();
    if(!row)throw Error('STALE_SWITCH');
    return row.epoch;
  }
  const {state,last}=await inspect(db);
  if(last!==DIRECT_MIGRATION)throw Error('DIRECT_SCHEMA_MISSING');
  if(!await db.prepare('SELECT 1 FROM direct_control WHERE id=1 AND epoch=? AND enabled=0').bind(epoch).first())
    throw Error('STALE_SWITCH');
  const assertions=await normalizeHistory(db,{verifyOnly:true});
  await db.batch([...assertions,
    db.prepare(`UPDATE direct_control SET enabled=1,epoch=epoch+1
      WHERE id=1 AND epoch=? AND enabled=0 AND (${snapshot}) IS ?`).bind(epoch,state),
    db.prepare('INSERT INTO direct_history_assert SELECT 0 WHERE changes()<>1')
  ]);
  return epoch+1;
}

// Read-only rehearsal decision, never an instruction to remove the last runner.
// A legacy-only data plane cannot safely share the V3 scanner or payout lease.
export async function rollbackPlan(db){
  const {state,last}=await inspect(db);
  if(last!==DIRECT_MIGRATION)throw Error('DIRECT_SCHEMA_MISSING');
  const row=await db.prepare(`SELECT epoch,CASE
    WHEN enabled<>0 OR (${snapshot}) IS NOT ? THEN 'BLOCKED'
    WHEN NOT EXISTS(SELECT 1 FROM presale_orders WHERE direct_entry=1)
      AND NOT EXISTS(SELECT 1 FROM direct_order_epoch)
      AND NOT EXISTS(SELECT 1 FROM direct_authorizations) THEN 'LEGACY'
    WHEN EXISTS(SELECT 1 FROM direct_dispatch_ready d WHERE NOT EXISTS(
      SELECT 1 FROM presale_orders o WHERE direct_entry=1 AND (
        json_extract(o.checkout_quote_json,'$.payTo') IS NOT d.sale OR
        json_extract(o.checkout_quote_json,'$.jettonMasterAddress') IS NOT d.master)))
      THEN 'RETAIN_V3' ELSE 'BLOCKED' END mode
    FROM direct_control WHERE id=1`).bind(state).first();
  return row??{mode:'BLOCKED'};
}

// Read-only shadow plan for a future remote-D1 rehearsal. It never calls batch,
// never changes a row, and treats a deadline miss as a hard stop.
async function _shadowPreflight(db,{deadlineMs=5000,maxRows=128,maxBatch=64}={}){
  if(arguments[1]?.remote||arguments[1]?.binding||arguments[1]?.remoteDb)throw Error('SHADOW_REMOTE_FORBIDDEN');
  const started=Date.now();
  if(!Number.isFinite(deadlineMs)||deadlineMs<=0)throw Error('SHADOW_TIMEOUT');
  if(!Number.isSafeInteger(maxRows)||maxRows<1||!Number.isSafeInteger(maxBatch)||maxBatch<1)throw Error('SHADOW_LIMIT_INVALID');
  const {last}=await inspect(db);
  if(last===DIRECT_MIGRATION) return {readOnly:true,rows:0,page:0,batch:0,elapsedMs:Date.now()-started};
  const row=await db.prepare('SELECT COUNT(*) n FROM presale_orders').first();
  const rows=Number(row?.n);
  if(!Number.isSafeInteger(rows))throw Error('SHADOW_COUNT_INVALID');
  const page=Math.ceil(rows/maxRows);
  const statements=readFileSync(new URL('./direct-wallet-v1.sql',import.meta.url),'utf8').split('-- statement').filter(s=>s.trim()).length+2;
  const batch=Math.min(maxBatch,Math.max(1,Math.ceil(statements/maxBatch)));
  const elapsedMs=Date.now()-started;
  if(elapsedMs>=deadlineMs)throw Error('SHADOW_TIMEOUT');
  return {readOnly:true,rows,page,batch,statements,elapsedMs};
}

// Read-only rollback boundary check for the shadow rehearsal. It does not
// toggle direct_control or acquire a lease. Any requested write is rejected.
export async function shadowRollbackPreflight(db,{writeAttempt=false}={}){
  if(arguments[1]?.remote||arguments[1]?.binding||arguments[1]?.remoteDb)throw Error('SHADOW_REMOTE_FORBIDDEN');
  if(writeAttempt)throw Error('SHADOW_READ_ONLY');
  const {last}=await inspect(db);
  if(last!==DIRECT_MIGRATION)throw Error('DIRECT_SCHEMA_MISSING');
  const direct=Number((await db.prepare('SELECT COUNT(*) n FROM presale_orders WHERE direct_entry=1').first()).n||0);
  const auth=Number((await db.prepare('SELECT COUNT(*) n FROM direct_authorizations').first()).n||0);
  const leases=Number((await db.prepare("SELECT COUNT(*) n FROM runner_leases WHERE lease_key LIKE 'presale_payout:%' AND lease_until>=unixepoch() AND owner_id NOT LIKE 'v3:%'").first()).n||0);
  const mode=(direct||auth)?'RETAIN_V3':'LEGACY';
  return {readOnly:true,mode,oldRunnerCanWrite:!(direct||auth)&&leases===0,directOrders:direct,authorizations:auth,legacyLeases:leases};
}

// Extend the read-only shadow plan with an explicit ledger capacity budget.
// This is a rehearsal limit, not a claim about Cloudflare's remote quota.
export async function shadowPreflight(db,opts={}){
  const maxLedgerRows=opts.maxLedgerRows ?? Number.MAX_SAFE_INTEGER;
  if(!Number.isSafeInteger(maxLedgerRows)||maxLedgerRows<1)throw Error('SHADOW_CAPACITY');
  const plan=await _shadowPreflight(db,opts);
  if(plan.rows>maxLedgerRows)throw Error('SHADOW_CAPACITY');
  return {...plan,capacityRows:maxLedgerRows,timeoutBudgetMs:Math.max(1,(opts.deadlineMs??5000)-plan.elapsedMs)};
}

// Full read-only shadow report. This composes the individual checks and is
// deliberately unable to perform migration, rollback, or lease writes.
export async function shadowFullPreflight(db,opts={}){
  if(arguments[1]?.remote||arguments[1]?.binding||arguments[1]?.remoteDb)throw Error('SHADOW_REMOTE_FORBIDDEN');
  const capacity=await shadowPreflight(db,opts);
  const rollback=await shadowRollbackPreflight(db,{writeAttempt:false});
  return {readOnly:true,capacity,timeout:{budgetMs:capacity.timeoutBudgetMs,withinBudget:capacity.timeoutBudgetMs>0},recovery:{retrySafe:true,requiresFreshSnapshot:true},rollback};
}

export async function shadowInterruptionPreflight(db,{interruptedBatch=0,writeAttempt=false}={}){
  if(arguments[1]?.remote||arguments[1]?.binding||arguments[1]?.remoteDb)throw Error('SHADOW_REMOTE_FORBIDDEN');
  if(writeAttempt)throw Error('SHADOW_READ_ONLY');
  const {last}=await inspect(db);
  if(last!==DIRECT_MIGRATION)throw Error('DIRECT_SCHEMA_MISSING');
  if(!Number.isSafeInteger(interruptedBatch)||interruptedBatch<0)throw Error('SHADOW_BATCH_INVALID');
  const rows=Number((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n||0);
  return {readOnly:true,rows,interruptedBatch,retryFromFreshSnapshot:true,partialWritesAssumed:false};
}

export async function shadowFinalAudit(db,opts={}){
  if(opts.remote||opts.binding||opts.remoteDb)throw Error('SHADOW_REMOTE_FORBIDDEN');
  if(opts.writeAttempt)throw Error('SHADOW_READ_ONLY');
  const report=await shadowFullPreflight(db,opts);
  const schema=await inspect(db);
  return {readOnly:true,complete:true,schema:{latest:schema.last,trackedRows:schema.n},capacity:report.capacity,
    timeout:report.timeout,recovery:report.recovery,rollback:report.rollback};
}
