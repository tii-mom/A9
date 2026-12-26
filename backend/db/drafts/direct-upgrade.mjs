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
// Planning and execution use exactly the same atomic batch. Splitting this DDL
// into smaller commits would invalidate the guard on the starting schema.
// Isolated cutover candidate. No bindings or credentials. Check the funding boundary
// inside the first DDL assertion so a concurrent accepted transfer aborts the whole batch.
// A payout queued with zero attempts is still unsettled. No repeat sending or ledger changes.
const unsettledAtCutover=`EXISTS (SELECT 1 FROM (
SELECT
 (SELECT count(*) FROM presale_payouts
    WHERE status IS NOT 'CONFIRMED' OR ambiguous IS NOT 0 OR last_error IS NOT NULL
       OR length(trim(coalesce(tx_hash,'')))=0) AS openPayouts,
 (SELECT count(*) FROM presale_orders
    WHERE inbound_tx_hash IS NOT NULL AND status NOT IN ('COMPLETED','REFUNDED')) AS openPaidOrders,
 (SELECT count(*) FROM presale_inbound_txs i
    WHERE i.decision IN ('CONFIRM','REFUND') AND NOT EXISTS (
      SELECT 1 FROM presale_orders o JOIN presale_payouts p ON p.order_id=o.order_id
      WHERE o.order_id=i.order_id AND o.inbound_tx_hash=i.tx_hash AND p.inbound_tx_hash=i.tx_hash
        AND p.status='CONFIRMED' AND p.ambiguous=0 AND p.last_error IS NULL
        AND ((i.decision='CONFIRM' AND o.status='COMPLETED' AND p.kind='A9')
          OR (i.decision='REFUND' AND o.status='REFUNDED' AND p.kind='REFUND')))) AS unmatchedPaidTransfers
) WHERE openPayouts<>0 OR openPaidOrders<>0 OR unmatchedPaidTransfers<>0)`;

function upgradeStatements({state,n}){
  const sql=readFileSync(new URL('./direct-wallet-v1.sql',import.meta.url),'utf8');
  if(createHash('sha256').update(sql).digest('hex')!==DIRECT_HASH)throw Error('DIRECT_SOURCE_DRIFT');
  return [
    [`INSERT INTO d1_migrations(id,name) SELECT 1,'stale' WHERE (${snapshot}) IS NOT ? OR ${unsettledAtCutover}`,state],
    ...sql.split('-- statement').map(s=>[s.trim()]),
    ['INSERT INTO direct_control VALUES(1,0,0)'],
    ['INSERT INTO d1_migrations(id,name) VALUES(?,?)',n+1,DIRECT_MIGRATION]
  ];
}
export async function upgrade(db){
  const schema=await inspect(db);
  const statements=upgradeStatements(schema);
  if(schema.last===DIRECT_MIGRATION)return false;
  await db.batch(statements.map(([sql,...args])=>{
    const stmt=db.prepare(sql);
    return args.length ? stmt.bind(...args) : stmt;
  }));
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

// All turnover facts, including the count used by the capacity check, come
// from the same read snapshot. A report is an observation, never a write lease.
const turnoverSql=`WITH active AS (
  SELECT lease_key,owner_id FROM runner_leases
  WHERE lease_until>=unixepoch() AND (lease_key GLOB 'presale_payout:*' OR lease_key GLOB 'container:*')
)
SELECT (${snapshot}) IS ? AS unchanged, c.enabled,c.epoch,
  (SELECT count(*) FROM presale_orders) AS rows,
  (SELECT count(*) FROM presale_orders WHERE direct_entry=1) AS directOrders,
  (SELECT count(*) FROM direct_order_epoch) AS stamps,
  (SELECT count(*) FROM direct_authorizations) AS authorizations,
  (SELECT count(*) FROM active) AS activeLeases,
  (SELECT count(*) FROM active WHERE lease_key GLOB 'presale_payout:*' AND owner_id NOT GLOB 'v3:*') AS legacyLeases,
  EXISTS(SELECT 1 FROM chain_scan_cursors WHERE wallet_address LIKE 'v2-gap:%') AS scanGap,
  EXISTS(SELECT 1 FROM presale_payouts WHERE ambiguous<>0 OR last_error IS NOT NULL OR NOT (
    (status='PENDING' AND attempts=0 AND tx_hash IS NULL) OR
    (status='CONFIRMED' AND length(trim(coalesce(tx_hash,'')))>0))) AS unsettled,
  EXISTS(SELECT 1 FROM direct_order_epoch e LEFT JOIN presale_orders o ON e.order_id=o.order_id
    WHERE o.direct_entry IS NOT 1 OR typeof(e.epoch)<>'integer' OR e.epoch<1 OR e.epoch>c.epoch
      OR (c.enabled=0 AND e.epoch=c.epoch)) AS invalidStamp,
  EXISTS(SELECT 1 FROM direct_authorizations a LEFT JOIN direct_order_epoch e ON e.order_id=a.order_id
    WHERE e.order_id IS NULL) AS orphanAuth,
  EXISTS(SELECT 1 FROM wallet_payment_intents w WHERE w.direct_proof IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM direct_authorizations a WHERE a.order_id=substr(w.intent_id,11)
      AND w.intent_id='web17-pay:'||a.order_id)) AS orphanReview,
  EXISTS(SELECT 1 FROM direct_dispatch_ready d WHERE NOT EXISTS(
    SELECT 1 FROM presale_orders o WHERE o.direct_entry=1 AND (
      json_extract(o.checkout_quote_json,'$.payTo') IS NOT d.sale OR
      json_extract(o.checkout_quote_json,'$.jettonMasterAddress') IS NOT d.master))) AS dispatchReady
  FROM direct_control c WHERE c.id=1`;

// LEGACY describes only the payout data path. The old Worker's catalog
// guard cannot start on the upgraded database, even with direct disabled.
const workerBoundary={fullLegacyStackReady:false,requiresCompatibleWorker:true};
function turnover(row,expectedEpoch){
  const {enabled,epoch,directOrders,stamps,authorizations,activeLeases,legacyLeases}=row;
  const valid=Number.isSafeInteger(epoch) && epoch>=0 &&
    (expectedEpoch===undefined || epoch===expectedEpoch) &&
    (enabled===0 || (enabled===1 && epoch>0)) && directOrders===stamps &&
    row.invalidStamp===0 && row.orphanAuth===0 && row.orphanReview===0;
  let mode='BLOCKED';
  if(valid && directOrders>0 && row.dispatchReady===1 && legacyLeases===0) mode='RETAIN_V3';
  if(valid && enabled===0 && directOrders===0 && authorizations===0 && activeLeases===0 &&
     row.scanGap===0 && row.unsettled===0) mode='LEGACY';
  return {readOnly:true,mode,oldRunnerCanWrite:mode==='LEGACY',...workerBoundary,enabled,epoch,directOrders,
    authorizations,stamps,activeLeases,legacyLeases};
}

// Enforce one monotonic budget for schema, capacity and turnover together.
// The timer bounds pending asynchronous reads; the elapsed check also covers
// synchronous SQLite work and callbacks that complete after the deadline.
async function audit(db,opts,requireUpgrade){
  if(opts.remote||opts.binding||opts.remoteDb)throw Error('SHADOW_REMOTE_FORBIDDEN');
  if(opts.writeAttempt)throw Error('SHADOW_READ_ONLY');
  const {deadlineMs=5000,maxRows=128,maxBatch=64,maxLedgerRows=Number.MAX_SAFE_INTEGER}=opts;
  if(!Number.isFinite(deadlineMs)||deadlineMs<=0||deadlineMs>2147483647)throw Error('SHADOW_TIMEOUT');
  if(!Number.isSafeInteger(maxLedgerRows)||maxLedgerRows<1)throw Error('SHADOW_CAPACITY');
  if(!Number.isSafeInteger(maxRows)||maxRows<1||!Number.isSafeInteger(maxBatch)||maxBatch<1)throw Error('SHADOW_LIMIT_INVALID');
  const started=performance.now();
  let timer;
  const timeout=new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('SHADOW_TIMEOUT')),Math.ceil(deadlineMs));
  });
  function elapsed(){
    const ms=performance.now()-started;
    if(ms>=deadlineMs)throw Error('SHADOW_TIMEOUT');
    return ms;
  }
  try{
    const schema=await Promise.race([inspect(db),timeout]);
    elapsed();
    const migrated=schema.last===DIRECT_MIGRATION;
    if(requireUpgrade && !migrated)throw Error('DIRECT_SCHEMA_MISSING');
    const statements=migrated ? 0 : upgradeStatements(schema).length;
    if(statements>maxBatch)throw Error('SHADOW_BATCH_LIMIT');
    const query=migrated ? turnoverSql :
      `SELECT (${snapshot}) IS ? AS unchanged,count(*) AS rows FROM presale_orders`;
    const row=await Promise.race([db.prepare(query).bind(schema.state).first(),timeout]);
    const elapsedMs=elapsed();
    if(row?.unchanged!==1)throw Error('SHADOW_STALE_SNAPSHOT');
    const {rows}=row;
    if(!Number.isSafeInteger(rows)||rows<0)throw Error('SHADOW_COUNT_INVALID');
    if(rows>maxLedgerRows)throw Error('SHADOW_CAPACITY');
    const capacity={readOnly:true,rows,page:Math.ceil(rows/maxRows),batch:statements,statements,
      elapsedMs,capacityRows:maxLedgerRows,timeoutBudgetMs:deadlineMs-elapsedMs};
    return {readOnly:true,schema:{latest:schema.last,trackedRows:schema.n},capacity,
      timeout:{budgetMs:capacity.timeoutBudgetMs,withinBudget:true},
      recovery:{retrySafe:true,requiresFreshSnapshot:true},
      rollback:migrated ? turnover(row,opts.expectedEpoch) : null};
  }finally{clearTimeout(timer);}
}

// An enabled ledger may already need a V3 service, but actual rollback planning
// requires a successful pause and a fresh read of the new control epoch.
export async function rollbackPlan(db,opts={}){
  const {epoch,enabled,mode}=await shadowRollbackPreflight(db,opts);
  return {epoch,mode:enabled===0?mode:'BLOCKED',...workerBoundary};
}
export async function shadowPreflight(db,opts={}){
  return (await audit(db,opts,false)).capacity;
}
export async function shadowRollbackPreflight(db,opts={}){
  return (await audit(db,opts,true)).rollback;
}
export async function shadowFullPreflight(db,opts={}){
  return audit(db,opts,true);
}
export async function shadowInterruptionPreflight(db,opts={}){
  const {interruptedBatch=0}=opts;
  if(!Number.isSafeInteger(interruptedBatch)||interruptedBatch<0)throw Error('SHADOW_BATCH_INVALID');
  const {capacity}=await audit(db,opts,true);
  return {readOnly:true,rows:capacity.rows,interruptedBatch,retryFromFreshSnapshot:true,partialWritesAssumed:false};
}
export async function shadowFinalAudit(db,opts={}){
  return {...await audit(db,opts,true),complete:true};
}
