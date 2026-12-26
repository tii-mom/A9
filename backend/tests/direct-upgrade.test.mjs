import {friendlyWallet} from '../../packages/pulse/transactions/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync,backup} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {upgrade,switchDirect} from '../db/drafts/direct-upgrade.mjs';
import {createSqliteFileD1} from '../src/d1-http-client.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';
import {checkStandaloneD1} from '../src/v175/database.mjs';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';

async function setup(t){
  const a=await isolatedCheckout(t),origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());await c.login(a.connect(origin));
  a.env.A9_DIRECT_V1='1';
  await a.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.directV3',json('true'),'$.directSale',?,'$.directHot',?,'$.directMaster',?) WHERE runner_id='isolated'")
    .bind(a.env.A9_TEAM_WALLET_ADDRESS,a.env.A9_PRESALE_HOT_WALLET_ADDRESS,a.env.A9_JETTON_MASTER_ADDRESS).run();
  const buy=path=>c.post('/api/presale/'+path,{walletAddress:a.wallet,skuId:'chest_silver',openMode:'INSTANT'},'upgrade-001');
  return {...a,c,buy};
}
test('cutover stale enable must not backfill a wallet',async t=>{
  const {DB,buy}=await setup(t);
  await buy('intent');
  await DB.prepare('UPDATE presale_orders SET wallet_key=NULL').run();
  await upgrade(DB);
  await assert.rejects(switchDirect(DB,2,true),/STALE_SWITCH/);
  assert.equal((await DB.prepare('SELECT wallet_key FROM presale_orders').first()).wallet_key,null);
});
test('cutover physical backup retains signed order, control and readiness CLI',async t=>{
  const {DB,file,c,buy}=await setup(t);
  await upgrade(DB);await switchDirect(DB,0,true);
  const o=await buy('direct-intent');
  await c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,startProof:o.startProof,
    transaction:buildV15PresaleTx({payTo:friendlyWallet(o.payTo),tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})});
  await switchDirect(DB,1,false);
  const src=new DatabaseSync(file,{readOnly:true}),copy=file+'.copy';
  try{await backup(src,copy);}finally{src.close();}
  const restored=createSqliteFileD1(copy);t.after(()=>restored.close());
  assert.deepEqual(await checkStandaloneD1(restored),[]);
  assert.equal(await upgrade(restored),false);
  for(const table of ['presale_orders','wallet_payment_intents','direct_authorizations','direct_control','direct_order_epoch','d1_migrations']){
    const query='SELECT * FROM '+table;
    const rows=(await DB.prepare(query).all()).results;
    assert.ok(rows.length);
    assert.deepEqual((await restored.prepare(query).all()).results,rows);
  }
  const run=spawnSync(process.execPath,[import.meta.dirname+'/../db/check-schema.mjs','--db',copy],{encoding:'utf8'});
  assert.equal(run.status,0,run.stderr+run.stdout.slice(-400));
});
test('cutover stop while paused invalidates an outstanding enable',async t=>{
  const {DB}=await setup(t);
  await upgrade(DB);
  assert.equal(await switchDirect(DB,0,false),1);
  await assert.rejects(switchDirect(DB,0,true),/STALE_SWITCH/);
  assert.deepEqual(await DB.prepare('SELECT enabled,epoch FROM direct_control').first(),{enabled:0,epoch:1});
});
for(const race of ['stop','old order'])test('cutover barrier before activation commit rejects '+race,async t=>{
  const {DB,buy}=await setup(t);
  await upgrade(DB);
  let entered=false;
  const interleaved={prepare:DB.prepare.bind(DB),batch:async statements=>{
    entered=true;
    if(race==='stop')assert.equal(await switchDirect(DB,0,false),1);
    else await buy('intent');
    return DB.batch(statements);
  }};
  await assert.rejects(switchDirect(interleaved,0,true),/CHECK constraint/);
  assert.ok(entered);
  assert.deepEqual(await DB.prepare('SELECT enabled,epoch FROM direct_control').first(),
    {enabled:0,epoch:Number(race==='stop')});
  assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,Number(race==='old order'));
});

test('shadow preflight rejects deadline and reports bounded plan',async t=>{
  const {DB,buy}=await setup(t);
  await buy('intent');
  await assert.rejects(import('../db/drafts/direct-upgrade.mjs').then(({shadowPreflight})=>shadowPreflight(DB,{deadlineMs:0})),/SHADOW_TIMEOUT/);
  const {shadowPreflight}=await import('../db/drafts/direct-upgrade.mjs');
  const plan=await shadowPreflight(DB,{deadlineMs:5000,maxRows:128,maxBatch:64});
  assert.equal(plan.readOnly,true);assert.ok(plan.rows>0);assert.ok(plan.batch<=64);assert.ok(plan.page<=128);
});

test('shadow rollback preflight rejects writes and legacy-only V3 rollback',async t=>{
  const {DB,buy}=await setup(t);
  await (await import('../db/drafts/direct-upgrade.mjs')).upgrade(DB);
  await DB.prepare('UPDATE direct_control SET enabled=1,epoch=1').run();
  await buy('direct-intent');
  const {shadowRollbackPreflight}=await import('../db/drafts/direct-upgrade.mjs');
  await assert.rejects(shadowRollbackPreflight(DB,{writeAttempt:true}),/SHADOW_READ_ONLY/);
  const plan=await shadowRollbackPreflight(DB,{writeAttempt:false});
  assert.equal(plan.readOnly,true);
  assert.equal(plan.mode,'RETAIN_V3');
  assert.equal(plan.oldRunnerCanWrite,false);
});

test('shadow capacity preflight rejects oversized ledger and reports timeout budget',async t=>{
  const {DB,buy}=await setup(t); await buy('intent');
  const {shadowPreflight}=await import('../db/drafts/direct-upgrade.mjs');
  await assert.rejects(shadowPreflight(DB,{maxLedgerRows:0}),/SHADOW_CAPACITY/);
  await assert.rejects(shadowPreflight(DB,{maxLedgerRows:100,maxRows:1,maxBatch:1}),/SHADOW_BATCH_LIMIT/);
  const plan=await shadowPreflight(DB,{maxLedgerRows:100,maxRows:1,maxBatch:64,deadlineMs:5000});
  assert.equal(plan.readOnly,true);assert.ok(plan.timeoutBudgetMs>0);assert.equal(plan.capacityRows,100);
});

test('shadow full preflight aggregates capacity timeout recovery and rollback',async t=>{
  const {DB,buy}=await setup(t); await (await import('../db/drafts/direct-upgrade.mjs')).upgrade(DB); await DB.prepare('UPDATE direct_control SET enabled=1,epoch=1').run(); await buy('direct-intent');
  const {shadowFullPreflight}=await import('../db/drafts/direct-upgrade.mjs');
  const report=await shadowFullPreflight(DB,{maxLedgerRows:100,maxRows:64,maxBatch:64,deadlineMs:5000});
  assert.equal(report.readOnly,true);
  assert.ok(report.capacity && report.timeout && report.rollback);
  assert.equal(report.rollback.oldRunnerCanWrite,false);
  assert.ok(report.recovery.retrySafe);
});

test('shadow interruption preflight requires fresh snapshot retry',async t=>{
  const {DB}=await setup(t); await (await import('../db/drafts/direct-upgrade.mjs')).upgrade(DB);
  const {shadowInterruptionPreflight}=await import('../db/drafts/direct-upgrade.mjs');
  const report=await shadowInterruptionPreflight(DB,{interruptedBatch:3,writeAttempt:false});
  assert.equal(report.readOnly,true);assert.equal(report.retryFromFreshSnapshot,true);
  await assert.rejects(shadowInterruptionPreflight(DB,{writeAttempt:true}),/SHADOW_READ_ONLY/);
});

test('shadow final audit is read-only and complete',async t=>{
  const {DB,buy}=await setup(t); await (await import('../db/drafts/direct-upgrade.mjs')).upgrade(DB); await DB.prepare('UPDATE direct_control SET enabled=1,epoch=1').run(); await buy('direct-intent');
  const {shadowFinalAudit}=await import('../db/drafts/direct-upgrade.mjs');
  const before=(await DB.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n;
  const report=await shadowFinalAudit(DB,{maxLedgerRows:100,maxRows:64,maxBatch:64,deadlineMs:5000});
  assert.equal(report.readOnly,true);assert.equal(report.complete,true);assert.equal(report.rollback.mode,'RETAIN_V3');
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,before);
  await assert.rejects(shadowFinalAudit(DB,{writeAttempt:true}),/SHADOW_READ_ONLY/);
});

test('shadow final audit refuses remote binding',async t=>{
  const {DB}=await setup(t); await (await import('../db/drafts/direct-upgrade.mjs')).upgrade(DB);
  const {shadowFinalAudit}=await import('../db/drafts/direct-upgrade.mjs');
  await assert.rejects(shadowFinalAudit(DB,{remote:true}),/SHADOW_REMOTE_FORBIDDEN/);
});

test('all shadow entrypoints refuse remote binding',async t=>{
  const {DB}=await setup(t); await (await import('../db/drafts/direct-upgrade.mjs')).upgrade(DB);
  const mod=await import('../db/drafts/direct-upgrade.mjs');
  for(const name of ['shadowPreflight','shadowRollbackPreflight','shadowInterruptionPreflight','shadowFullPreflight'])
    await assert.rejects(mod[name](DB,{remote:true}),/SHADOW_REMOTE_FORBIDDEN/);
});

test('shadow counts actual atomic DDL statements including both guards and registration',async t=>{
  const {DB}=await setup(t);
  const {shadowPreflight}=await import('../db/drafts/direct-upgrade.mjs');
  const report=await shadowPreflight(DB);
  let actual=0;
  await assert.rejects(shadowPreflight(DB,{maxBatch:1}),/SHADOW_BATCH_LIMIT/);
  await upgrade({prepare:DB.prepare.bind(DB),batch(items){actual=items.length;return DB.batch(items);}});
  assert.equal(report.statements,actual);
  assert.equal(report.batch,actual);
});
test('post-upgrade shadow counts all rows, respects time and denies an enabled legacy rollback',async t=>{
  const {DB,buy}=await setup(t);
  const {shadowFinalAudit}=await import('../db/drafts/direct-upgrade.mjs');
  await buy('intent');
  await upgrade(DB);
  await switchDirect(DB,0,true);
  const report=await shadowFinalAudit(DB);
  assert.equal(report.capacity.rows,1);
  assert.equal(report.rollback.oldRunnerCanWrite,false);
  assert.equal(report.rollback.mode,'BLOCKED');
  await assert.rejects(shadowFinalAudit(DB,{deadlineMs:0.001}),/SHADOW_TIMEOUT/);
});

test('shadow checks batch and row ceilings at the boundary on both sides of cutover',async t=>{
  const {DB,buy}=await setup(t);
  const {shadowPreflight,shadowFinalAudit}=await import('../db/drafts/direct-upgrade.mjs');
  await buy('intent');
  await DB.prepare(`INSERT INTO presale_orders(order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    SELECT 'other',wallet_address,wallet_key,ton_nano,a9_amount_raw,'other','PENDING_PAYMENT',created_at,updated_at FROM presale_orders`).run();
  const {statements}=await shadowPreflight(DB);
  await assert.rejects(shadowPreflight(DB,{maxBatch:statements-1}),/SHADOW_BATCH_LIMIT/);
  assert.equal((await shadowPreflight(DB,{maxBatch:statements})).batch,statements);
  await assert.rejects(shadowPreflight(DB,{maxLedgerRows:1}),/SHADOW_CAPACITY/);
  await upgrade(DB);
  await assert.rejects(shadowFinalAudit(DB,{maxLedgerRows:1}),/SHADOW_CAPACITY/);
  const {capacity}=await shadowFinalAudit(DB,{maxLedgerRows:2,maxRows:1,maxBatch:1});
  assert.deepEqual([capacity.rows,capacity.page,capacity.batch,capacity.statements],[2,2,0,0]);
});

test('only disabled ledgers without active payout or container leases allow legacy turnover',async t=>{
  const {DB}=await setup(t);
  const {shadowRollbackPreflight,rollbackPlan}=await import('../db/drafts/direct-upgrade.mjs');
  await DB.prepare("UPDATE runner_leases SET owner_id='',lease_until=0 WHERE lease_key='container:isolated'").run();
  await upgrade(DB);
  const check=async mode=>{
    const plan=await shadowRollbackPreflight(DB);
    assert.equal(plan.mode,mode);
    assert.equal(plan.oldRunnerCanWrite,mode==='LEGACY');
    const rollback=await rollbackPlan(DB);
    assert.equal(rollback.mode,mode);
    for(const result of [plan,rollback]){
      assert.equal(result.fullLegacyStackReady,false);
      assert.equal(result.requiresCompatibleWorker,true);
    }
  };
  await check('LEGACY');
  for(const [key,owner] of [['presale_payout:1','old'],['presale_payout:2','v3:new'],['container:fixture','container-owner']]){
    await DB.prepare('INSERT INTO runner_leases(lease_key,owner_id,lease_until,updated_at,lease_epoch) VALUES(?,?,unixepoch()+120,unixepoch(),1)').bind(key,owner).run();
    await check('BLOCKED');
    await DB.prepare('UPDATE runner_leases SET lease_until=unixepoch()-1 WHERE lease_key=?').bind(key).run();
    await check('LEGACY');
  }
  await switchDirect(DB,0,true);
  await check('BLOCKED');
  await switchDirect(DB,1,false);
  await check('LEGACY');
  const stale=await shadowRollbackPreflight(DB,{expectedEpoch:1});
  assert.equal(stale.epoch,2);
  assert.equal(stale.mode,'BLOCKED');
  assert.equal(stale.oldRunnerCanWrite,false);
  await DB.prepare("INSERT INTO direct_order_epoch VALUES('orphan',1)").run();
  await check('BLOCKED');
});

test('shadow requires V3 dispatch evidence after disable and never grants a legacy lease',async t=>{
  const {DB,buy}=await setup(t);
  const {shadowFinalAudit}=await import('../db/drafts/direct-upgrade.mjs');
  await upgrade(DB);await switchDirect(DB,0,true);await buy('direct-intent');await switchDirect(DB,1,false);
  const ready=(await shadowFinalAudit(DB)).rollback;
  assert.equal(ready.mode,'RETAIN_V3');
  assert.equal(ready.oldRunnerCanWrite,false);
  assert.equal(ready.fullLegacyStackReady,false);
  assert.equal(ready.requiresCompatibleWorker,true);
  assert.equal(ready.epoch,2);
  await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.directV3')").run();
  const blocked=(await shadowFinalAudit(DB)).rollback;
  assert.equal(blocked.mode,'BLOCKED');
  assert.equal(blocked.oldRunnerCanWrite,false);
});

test('all shadow probes reject write attempts and bound even a stalled database read',async t=>{
  const {DB}=await setup(t);
  await upgrade(DB);
  const mod=await import('../db/drafts/direct-upgrade.mjs');
  const stalled={prepare:()=>({first:()=>new Promise(()=>{})})};
  for(const name of ['shadowPreflight','shadowRollbackPreflight','shadowInterruptionPreflight','shadowFullPreflight','shadowFinalAudit']){
    await assert.rejects(mod[name](DB,{writeAttempt:true}),/SHADOW_READ_ONLY/);
    await assert.rejects(mod[name](stalled,{deadlineMs:10}),/SHADOW_TIMEOUT/);
  }
});

test('Miniflare shadow stays read-only and refuses legacy turnover with an unsettled dispatch or scan gap',async t=>{
  const {guardedCheckout}=await import('./helpers/direct-checkout.mjs');
  const {DB}=await guardedCheckout(t,true,true);
  await DB.prepare("UPDATE runner_leases SET owner_id='',lease_until=0 WHERE lease_key='container:isolated'").run();
  const {shadowPreflight,shadowFinalAudit}=await import('../db/drafts/direct-upgrade.mjs');
  const reader={prepare(sql){
    assert.match(sql.trim(),/^(SELECT|WITH)\s/i);
    return DB.prepare(sql);
  }};
  const before=await shadowPreflight(reader);
  assert.ok(before.batch>1);
  await upgrade(DB);
  const check=async (mode,label)=>{
    const report=await shadowFinalAudit(reader);
    assert.equal(report.capacity.batch,0);
    assert.equal(report.rollback.mode,mode,label);
    assert.equal(report.rollback.oldRunnerCanWrite,mode==='LEGACY');
  };
  await check('LEGACY');
  await DB.prepare(`INSERT INTO presale_payouts(payout_id,kind,recipient,amount,query_id,status,created_at,updated_at)
    VALUES('fixture','REFUND','synthetic','1','17','PENDING',1,1)`).run();
  await check('LEGACY','ordinary unattempted payout');
  for(const status of ['BROADCASTING','SENT','RETRY','NEEDS_REVIEW','UNKNOWN']){
    await DB.prepare("UPDATE presale_payouts SET status=?,attempts=1 WHERE payout_id='fixture'").bind(status).run();
    await check('BLOCKED',status);
  }
  await DB.prepare("UPDATE presale_payouts SET status='CONFIRMED',ambiguous=1,tx_hash='local' WHERE payout_id='fixture'").run();
  await check('BLOCKED','ambiguous confirmation');
  await DB.prepare("UPDATE presale_payouts SET ambiguous=0 WHERE payout_id='fixture'").run();
  await check('LEGACY');
  await DB.prepare("INSERT INTO chain_scan_cursors(wallet_address,last_lt,last_hash,updated_at) VALUES('v2-gap:test','0','a',1)").run();
  await check('BLOCKED','scan gap');
});
