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
    transaction:buildV15PresaleTx({payTo:o.payTo,tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})});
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
  const plan=await shadowPreflight(DB,{maxLedgerRows:100,maxRows:1,maxBatch:1,deadlineMs:5000});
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
