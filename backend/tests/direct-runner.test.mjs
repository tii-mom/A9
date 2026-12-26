import {friendlyWallet} from '../../packages/pulse/transactions/client.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {execFileSync} from 'node:child_process';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';
import {PresaleEngine} from '../src/presale-hotwallet.mjs';
import {D1PresaleRepo} from '../src/d1-presale-repo.mjs';
import {PresalePayoutRunner} from '../src/presale-runner.mjs';

const current={PresaleEngine,D1PresaleRepo,PresalePayoutRunner};
async function historical(rev,{worker=false}={}){
  const root=new URL('../../',import.meta.url),tag=(worker?'?worker=':'?runner=')+rev;
  const hook=registerHooks({
    resolve(name,ctx,next){
      const r=next(name,ctx);
      // Share only the isolated transport mock with the historical Worker.
      if(worker && r.url.endsWith('/toncenter.mjs'))return r;
      if(ctx.parentURL?.endsWith(tag)&&r.url.startsWith(root.href+'backend/src/')&&r.url.endsWith('.mjs'))
        return {...r,url:r.url+tag};
      return r;
    },
    load(url,ctx,next){
      if(!url.endsWith(tag))return next(url,ctx);
      const path=url.slice(root.href.length,-tag.length);
      const source=execFileSync('git',['--no-replace-objects','show',rev+':'+path],
        {cwd:root,encoding:'utf8',env:{...process.env,GIT_NO_LAZY_FETCH:'1'}});
      return {format:'module',shortCircuit:true,source};
    }
  });
  try{
    if(worker)return (await import('../src/cf-worker.mjs'+tag)).default;
    const mods=await Promise.all(['presale-hotwallet','d1-presale-repo','presale-runner'].map(n=>import('../src/'+n+'.mjs'+tag)));
    return Object.assign({},...mods);
  }finally{hook.deregister();}
}
const oldRevisions=['009779e056fe8002bae753fb1e9d2ee573789ae5','72071fbd5dc7dbb8ea493ac64d73cb5776b312cc'];
const oldVersions=await Promise.all(oldRevisions.map(rev=>historical(rev)));
async function fixture(t,d1=false,ordinary=false,registered=false){
  const a=await guardedCheckout(t,d1,false,registered),{wallet,DB,env}=a,origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());
  await c.login(a.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const order=await c.post(ordinary?'/api/presale/intent':'/api/presale/direct-intent',body,'runner-001');
  const now=Math.floor(Date.now()/1000);
  const tx={txHash:'bc'.repeat(32),from:wallet,to:order.payTo,valueNano:order.payTonNano,
    utime:now,lt:'20',finality:'finalized',mcBlockSeqno:2,memo:order.memo};
  const calls=[];
  let transfers=[tx];
  function runner(version,tag){
    const repo=new version.D1PresaleRepo({db:DB});
    const engine=new version.PresaleEngine({repo,hotWalletAddress:env.A9_PRESALE_HOT_WALLET_ADDRESS,
      saleWalletAddress:order.payTo,jettonMasterAddress:env.A9_JETTON_MASTER_ADDRESS,network:'mainnet',open:true});
    return new version.PresalePayoutRunner({engine,execute:true,singleCaseRefund:false,logger:{log(){}},
      tonCenter:{fetchInboundTransfersSince:async address=>({transfers:address===order.payTo?transfers:[],
        nextCursor:address===order.payTo?{lt:'20',hash:tx.txHash}:null,
        scanComplete:true,reachedCursor:true,verifiedHead:10,highestBlock:2})},
      a9Broadcaster:async()=>{calls.push(tag);return {txHash:'ab'.repeat(32)};},
      tonRefundBroadcaster:async()=>{calls.push(tag+'-refund');return {txHash:'ac'.repeat(32)};},
      payoutVerifier:async(p,opts)=>opts?.preflight?{state:'NOT_FOUND',scanComplete:true}:{state:'PENDING'}});
  }
  return {...a,c,body,order,now,tx,calls,runner,empty(){transfers=[];},
    status:async()=> (await DB.prepare('SELECT status FROM presale_orders WHERE order_id=?').bind(order.orderId).first()).status};
}
for(const [i,version] of oldVersions.entries()){
  test('V3 old runner cannot claim receipt or advance cursor '+i,async t=>{
    const f=await fixture(t,i===1);
    const old=await f.runner(version,'old').tick(f.now+1);
    assert.equal(await f.status(),'PENDING_PAYMENT',JSON.stringify(old));
    assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM presale_inbound_txs').first()).n,0);
    assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM chain_scan_cursors').first()).n,0);
    const run=await f.runner(current,'new').tick(f.now+2);
    assert.deepEqual(f.calls,['new'],JSON.stringify(run));
    assert.equal(await f.status(),'PAYOUT_SENT');
  });
  test('V3 rollback must leave sent payout recoverable '+i,async t=>{
    const f=await fixture(t);
    const run=await f.runner(current,'new').tick(f.now+1);
    assert.deepEqual(f.calls,['new'],JSON.stringify(run));
    f.empty();
    const old=await f.runner(version,'old').tick(f.now+3);
    assert.equal(await f.status(),'PAYOUT_SENT',JSON.stringify(old));
    await f.runner(current,'restart').tick(f.now+4);
    assert.deepEqual(f.calls,['new']);
    assert.equal((await f.DB.prepare('SELECT status FROM presale_payouts').first()).status,'SENT');
  });
}
test('V3 rollback cannot quarantine an accepted payment before queueing',async t=>{
  const f=await fixture(t);
  const engine=f.runner(current,'new').engine;
  assert.equal((await engine.ingestInbound(f.tx,f.now+1)).action,'CONFIRM');
  f.empty();
  const old=await f.runner(oldVersions[0],'old').tick(f.now+2);
  assert.equal(await f.status(),'PAYMENT_CONFIRMED',JSON.stringify(old));
  await f.runner(current,'new').tick(f.now+3);
  assert.deepEqual(f.calls,['new']);
});
test('V3 legacy-only heartbeat must not enable a new checkout',async t=>{
  const a=await guardedCheckout(t),origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear()); await c.login(a.connect(origin));
  await a.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.directV3')").run();
  const body={walletAddress:a.wallet,skuId:'chest_silver',openMode:'INSTANT'};
  await assert.rejects(c.post('/api/presale/direct-intent',body,'no-ready'),/CHECKOUT_CHANNEL_CLOSED/);
  assert.ok((await c.post('/api/presale/intent',body,'ordinary-ready')).orderId);
});
test('V3 mixed runners recover once and never submit a second send',async t=>{
  const f=await fixture(t,true);
  await Promise.all([f.runner(oldVersions[0],'old').tick(f.now+1),f.runner(current,'new').tick(f.now+1)]);
  await f.runner(current,'restart').tick(f.now+3);
  assert.deepEqual(f.calls.length,1);
  assert.notEqual(f.calls[0],'old');
  assert.equal((await f.DB.prepare("SELECT count(*) n FROM presale_inbound_txs WHERE decision='CONFIRM'").first()).n,1);
  assert.equal((await f.DB.prepare("SELECT count(*) n FROM presale_payouts WHERE status='SENT'").first()).n,1);
});

import {pinnedWalletAddress} from '../src/v175/address.mjs';
for(const late of [false,true])test('V3 rollback during '+(late?'late refund':'A9 delivery')+' confirms once after restart',async t=>{
  const f=await fixture(t,true);
  const at=late?f.order.expiresAt+5:f.now+1;
  if(late)f.tx.utime=at-1;
  const first=await f.runner(current,'new').tick(at);
  assert.deepEqual(f.calls,[late?'new-refund':'new'],JSON.stringify(first));
  const sent=late?'REFUND_SENT':'PAYOUT_SENT';
  assert.equal(await f.status(),sent);
  f.empty();
  await f.runner(oldVersions[1],'old').tick(at+2);
  assert.equal(await f.status(),sent);
  const recovered=f.runner(current,'restart');
  recovered.payoutVerifier=async p=>{
    const queryId=String(p.queryId),master=f.env.A9_JETTON_MASTER_ADDRESS,hot=f.env.A9_PRESALE_HOT_WALLET_ADDRESS;
    const txHash='de'.repeat(32);
    const wallet=owner=>pinnedWalletAddress({owner,jettonMaster:master});
    return {state:'CONFIRMED',matchedQueryId:queryId,scanComplete:true,txHash,
      ...(!late?{a9Receipt:{chainId:'-239',master,senderOwner:hot,recipientOwner:f.wallet,
        senderWallet:await wallet(hot),recipientWallet:await wallet(f.wallet),queryId,amountRaw:String(p.amount),
        messageHash:'34'.repeat(32),senderTxHash:'ab'.repeat(32),recipientTxHash:txHash}}:{})};
  };
  const end=await recovered.tick(at+30);
  assert.equal(await f.status(),late?'REFUNDED':'COMPLETED',JSON.stringify(end));
  await recovered.tick(at+60);
  assert.equal(f.calls.length,1);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM '+(late?'direct_refunds':'direct_receipts')).first()).n,1);
});
for(const flag of ['scanIncomplete','rpcError','error'])test('V3 contradictory realtime '+flag+' never commits',async t=>{
  const f=await fixture(t),r=f.runner(current,'new'),fetchPage=r.tonCenter.fetchInboundTransfersSince;
  r.tonCenter.fetchInboundTransfersSince=async address=>({...await fetchPage(address),[flag]:true});
  const report=await r.tick(f.now+1);
  assert.equal(report.reconcileOnly,true);
  assert.equal(await f.status(),'PENDING_PAYMENT');
  assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM chain_scan_cursors').first()).n,0);
  assert.deepEqual(f.calls,[]);
});
for(const bad of ['directSale','directMaster','directHot'])test('V3 heartbeat rejects mismatched '+bad,async t=>{
  const a=await guardedCheckout(t),origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear()); await c.login(a.connect(origin));
  await a.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,?,?)").bind('$.'+bad,'0:'+'9'.repeat(64)).run();
  const body={walletAddress:a.wallet,skuId:'chest_silver',openMode:'INSTANT'};
  await assert.rejects(c.post('/api/presale/direct-intent',body,'bad-target'),/CHECKOUT_CHANNEL_CLOSED/);
  assert.equal((await a.DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
});

import {createPayoutDaemon} from '../src/payout-daemon.mjs';
test('V3 candidate daemon alone publishes the sale, asset and stock used by Worker',async t=>{
  const {DB,env,wallet,connect,transport}=await guardedCheckout(t,true);
  await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id='isolated'").run();
  await DB.prepare("UPDATE runner_leases SET owner_id='', lease_until=0 WHERE lease_key='container:isolated'").run();
  const leader=leadership(DB,{runnerId:'isolated'});
  t.after(()=>leader.drain());
  assert.equal(await leader.acquire(),true);
  const seen=new Set();
  const jettonWallet=await pinnedWalletAddress({owner:env.A9_PRESALE_HOT_WALLET_ADDRESS,jettonMaster:env.A9_JETTON_MASTER_ADDRESS});
  const tc={fetchInboundTransfersSince:async address=>{
    seen.add(address);return {transfers:[],scanComplete:true,reachedCursor:true};
  },fetchAccountBalanceNano:async()=>600000000000n,fetchHotWalletInventoryState:async()=>({
    jettonWallet,walletLt:'100',a9BalanceRaw:'9000000000000000'}),fetchHotWalletPayoutDebitLt:async()=>'99'};
  const deny=async()=>assert.fail('no outbound operations on an empty fixture');
  const daemon=createPayoutDaemon({db:DB,checkoutTerm:leader.checkoutTerm,env:{...env,A9_RUNNER_ID:'isolated',TONCENTER_API_BASE:'https://offline.invalid',
    CLOUDFLARE_ACCOUNT_ID:'isolated',CLOUDFLARE_D1_DATABASE_ID:'isolated',CLOUDFLARE_API_TOKEN:'isolated',
    A9_PRESALE_HOT_WALLET_NAME:'isolated',OPS_EXECUTE:'1',OPS_CONFIRM:'YES',OPS_CONFIRM_MAINNET:'YES'},
    signerCheck:async()=>({signerReady:true,walletMatched:true,actonVersion:'1.1.0'}),
    tonCenter:tc,executeFlag:true,presaleA9Broadcaster:deny,presaleRefundBroadcaster:deny,payoutVerifier:deny});
  const tick=await daemon.runOnce();
  assert.deepEqual(tick.presale.errors,[]);
  assert.deepEqual(seen,new Set([env.A9_TEAM_WALLET_ADDRESS,env.A9_PRESALE_HOT_WALLET_ADDRESS]));
  assert.equal((await DB.prepare('SELECT count(*) n FROM direct_runner_ready').first()).n,1);
  const origin='https://a9.lat',c=privateClient({surface:'web',origin,request:transport(origin)});
  t.after(()=>c.clear());await c.login(connect(origin));
  const o=await c.post('/api/presale/direct-intent',{walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'},'daemon-001');
  assert.equal(o.paymentAction,'START');
});
for(const late of [true,false])test('V3 rollback inside unacknowledged send, incomplete failure cannot reissue '+(late?'refund':'A9'),async t=>{
  const f=await fixture(t,true),r=f.runner(current,'new');
  const at=late?f.order.expiresAt+5:f.now+1;
  if(late)f.tx.utime=at-1;
  let observed,after;
  const send=async()=>{
    f.calls.push('uncertain');
    observed=await f.DB.prepare('SELECT status,query_id FROM presale_payouts').first();
    f.empty();
    await f.runner(oldVersions[0],'rollback').tick(at+1);
    after=await f.DB.prepare('SELECT status,query_id FROM presale_payouts').first();
    throw Object.assign(Error('simulated lost response'),{notSent:false});
  };
  r.a9Broadcaster=r.tonRefundBroadcaster=send;
  await r.tick(at);
  assert.equal(observed?.status,'BROADCASTING');
  assert.deepEqual(after,observed);
  const record=()=>f.DB.prepare('SELECT status,attempts,ambiguous,query_id FROM presale_payouts').first();
  const pending=await record();
  assert.equal(pending.ambiguous,1);
  const restart=f.runner(current,'second-send');
  restart.payoutVerifier=async(p,opts)=>opts?.preflight?{state:'NOT_FOUND',scanComplete:true}:
    {state:'FAILED',scanComplete:false,scanIncomplete:true};
  await restart.tick(at+300);
  await restart.tick(at+600);
  assert.deepEqual(f.calls,['uncertain']);
  assert.deepEqual(await record(),pending);
  await assert.rejects(f.c.post('/api/presale/direct-intent',f.body,'repeat-001'));
});

test('V3 no verifier cannot start a broadcast',async t=>{
  const f=await fixture(t),r=f.runner(current,'new');
  r.payoutVerifier=null;
  await r.tick(f.now+1);
  assert.deepEqual(f.calls,[]);
  assert.equal((await f.DB.prepare('SELECT attempts FROM presale_payouts').first()).attempts,0);
});
test('V3 sent refund stays locked on unbound failure or wrong query',async t=>{
  const f=await fixture(t),at=f.order.expiresAt+5;
  f.tx.utime=at-1;
  await f.runner(current,'new').tick(at);
  assert.equal(await f.status(),'REFUND_SENT');
  f.empty();
  const r=f.runner(current,'retry');
  for(const proof of [{state:'FAILED',scanComplete:true},{state:'CONFIRMED',scanComplete:true,txHash:'de'.repeat(32),matchedQueryId:'0'}]){
    r.payoutVerifier=async()=>proof;
    await r.tick(at+300);
    assert.equal(await f.status(),'REFUND_SENT');
  }
  assert.deepEqual(f.calls,['new-refund']);
});

test('cutover stop closes new signing but preserves accepted V3 receipt and one broadcast',async t=>{
  const f=await fixture(t,true);
  const {buildV15PresaleTx}=await import('../src/vendor/v15-tx.js');
  const o=f.order;
  await f.c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,startProof:o.startProof,
    transaction:buildV15PresaleTx({payTo:friendlyWallet(o.payTo),tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})});
  const repo=new D1PresaleRepo({db:f.DB});
  const row=await f.DB.prepare('SELECT direct_session,wallet_key FROM presale_orders').first();
  const identity={purpose:'cookie',sessionHash:row.direct_session,walletKey:row.wallet_key};
  assert.equal(await repo.directReviewBound(o.orderId,identity),true);
  await f.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
  assert.equal(await repo.directReviewBound(o.orderId,identity),false);
  await f.runner(oldVersions[0],'old').tick(f.now+1);
  await f.runner(current,'new').tick(f.now+2);
  f.empty();
  await f.runner(current,'restart').tick(f.now+3);
  assert.deepEqual(f.calls,['new']);
  assert.equal(await f.status(),'PAYOUT_SENT');
});

import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {buildV15PresaleTx as rollbackTx} from '../src/vendor/v15-tx.js';
async function ordinaryPair(t,f,dispatch){
  const web=await isolatedCheckout(t);
  const recovering=f.env.A9_DIRECT_V1==='recover';
  const pair=[];
  for(const [surface,origin] of [['web','https://a9.lat'],['mini','https://app.a9.lat']]){
    // The old writer allowed two simultaneous orders from one buyer. During
    // recovery use distinct buyers so the takeover still settles all three.
    const a=recovering && surface==='mini' ? await isolatedCheckout(t) : web;
    if(a!==web)assert.notEqual(a.wallet,web.wallet);
    a.env.DB=f.DB;
    a.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
    if(recovering)a.env.A9_DIRECT_V1='recover';
    const c=privateClient({surface,origin,request:a.transport(origin,{dispatch})});
    t.after(()=>c.clear());await c.login(a.connect(origin));
    const o=await c.post('/api/presale/intent',{...f.body,walletAddress:a.wallet},'return-'+surface);
    pair.push({surface,o,sign:()=>c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,
      transaction:rollbackTx({payTo:o.payTo,tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})}),
      tx:{...f.tx,memo:o.memo,from:a.wallet,utime:Math.floor(Date.now()/1000),
        lt:String(18+pair.length),txHash:('d'+pair.length).repeat(32)}});
  }
  return pair;
}
test('fallback old-only cannot invite new ordinary payments into a stranded queue',async t=>{
  const f=await fixture(t,true),pair=await ordinaryPair(t,f);
  const saved=await f.DB.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='isolated'").first();
  await f.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
  await f.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.directV3')").run();
  for(const p of pair)await assert.rejects(p.sign());
  assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM wallet_payment_intents').first()).n,0);
  await f.DB.prepare("UPDATE runner_heartbeats SET meta_json=? WHERE runner_id='isolated'").bind(saved.meta_json).run();
  for(const p of pair)await p.sign();
  assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM wallet_payment_intents').first()).n,2);
});
test('fallback legacy scan stalls and compatible restart pays Web Mini V3 once',async t=>{
  const f=await fixture(t,true),pair=await ordinaryPair(t,f),orders=[...pair.map(p=>p.o),f.order];
  for(const p of pair)await p.sign();
  await f.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
  const now=Math.floor(Date.now()/1000)+1;
  const calls=[];
  function start(v){
    const r=f.runner(v,'unexpected');
    r.tonCenter.fetchInboundTransfersSince=async address=>({transfers:address===f.order.payTo?[...pair.map(p=>p.tx),f.tx]:[],
      nextCursor:address===f.order.payTo?{lt:'20',hash:f.tx.txHash}:null,
      scanComplete:true,reachedCursor:true,verifiedHead:10,highestBlock:2});
    r.a9Broadcaster=async p=>{calls.push(p.orderId);return {txHash:('e'+calls.length).repeat(32)};};
    return r;
  }
  const before=await start(oldVersions[0]).tick(now);
  assert.deepEqual(calls,[],JSON.stringify(before));
  assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM chain_scan_cursors').first()).n,0);
  t.diagnostic('legacy-only broadcasts='+calls.length+' errors='+JSON.stringify(before.errors));
  const after=await start(current).tick(now+2);
  await start(current).tick(now+5);
  assert.deepEqual(calls.sort(),orders.map(o=>o.orderId).sort(),JSON.stringify(after));
  assert.deepEqual(f.calls,[]);
  assert.equal((await f.DB.prepare("SELECT COUNT(*) n FROM presale_payouts WHERE status='SENT'").first()).n,3);
});
test('fallback old-only without V3 keeps ordinary payout working',async t=>{
  const f=await fixture(t,true,true);
  await f.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
  await f.runner(oldVersions[0],'ordinary').tick(f.now+1);
  assert.deepEqual(f.calls,['ordinary']);
});
test('fallback rollback plan requires compatible service only when V3 exists',async t=>{
  const {rollbackPlan}=await import('../db/drafts/direct-upgrade.mjs');
  for(const ordinary of [false,true]){
    const f=await fixture(t,false,ordinary,true);
    await f.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
    if(ordinary)await f.DB.prepare("UPDATE runner_leases SET owner_id='',lease_until=0 WHERE lease_key='container:isolated'").run();
    assert.equal((await rollbackPlan(f.DB)).mode,ordinary?'LEGACY':'RETAIN_V3');
    await f.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.directV3')").run();
    if(!ordinary)assert.equal((await rollbackPlan(f.DB)).mode,'BLOCKED');
  }
});

test('full old rollback with V3 ledger pauses valid Web and Mini signing until compatible heartbeat',async t=>{
  const worker=await historical(oldRevisions[0],{worker:true});
  const f=await fixture(t,true,false,true);
  const saved=await f.DB.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='isolated'").first();
  await f.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
  await f.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.directV3')").run();
  await f.runner(oldVersions[0],'legacy').tick(f.now+1);
  assert.deepEqual(f.calls,[]);
  assert.equal(await f.status(),'PENDING_PAYMENT');

  const pair=await ordinaryPair(t,f,worker);
  const orders=await f.DB.prepare('SELECT order_id,direct_entry FROM presale_orders').all();
  assert.equal(orders.results.length,3);
  assert.deepEqual(orders.results.filter(o=>o.direct_entry===0).map(o=>o.order_id).sort(),
    pair.map(p=>p.o.orderId).sort(),'Both ordinary orders must be on the V3 rollback ledger');
  const approvals=()=>f.DB.prepare('SELECT intent_id FROM wallet_payment_intents').all();
  for(const p of pair){
    await assert.rejects(p.sign(),{code:'SIGNING_STATE_UNAVAILABLE'},p.surface);
    assert.deepEqual((await approvals()).results,[]);
  }
  // Change only the runner evidence. Retrying both unchanged signing requests
  // with the old Worker must now succeed for the very same order IDs.
  await f.DB.prepare("UPDATE runner_heartbeats SET meta_json=? WHERE runner_id='isolated'").bind(saved.meta_json).run();
  for(const p of pair)await p.sign();
  assert.deepEqual((await approvals()).results.map(row=>row.intent_id).sort(),
    pair.map(p=>'web17-pay:'+p.o.orderId).sort());
  assert.deepEqual(f.calls,[]);
});

import { leadership } from '../../runner/containers/runtime.mjs';
import { observeRetention, captureTakeover } from '../db/drafts/direct-retention.mjs';
import { switchDirect } from '../db/drafts/direct-upgrade.mjs';

for(const padded of [false,true])test('R1 retained V3 handover fences previous instance, preserves both cursors and settles three orders once'+(padded?' (Base64)':''), async t=>{
  const f=await fixture(t,true,false,true);
  const {DB,env,order,body,c}=f;
  const runnerId='isolated', sale=order.payTo, hot=env.A9_PRESALE_HOT_WALLET_ADDRESS;
  const master=env.A9_JETTON_MASTER_ADDRESS;
  await DB.prepare("UPDATE runner_leases SET owner_id='',lease_until=0 WHERE lease_key='container:isolated'").run();
  const first=leadership(DB,{runnerId}), next=leadership(DB,{runnerId});
  try {
    assert.equal(await first.acquire(),true);
    await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.checkoutLeaseEpoch',CAST(? AS INTEGER)) WHERE runner_id='isolated'")
      .bind(await first.checkoutTerm(runnerId)).run();
    assert.equal(await next.acquire(),false);
    const repo=new D1PresaleRepo({db:DB});
    const cursor=(n,b)=>({lt:String(n),hash:padded?Buffer.from(b.repeat(32),'hex').toString('base64'):b.repeat(32)});
    const oldSale=cursor(12,'12'),oldHot=cursor(7,'07');
    const anchor=async a=>{const {lt,hash}=await repo.getScanCursor(a);return {lt,hash};};
    await repo.saveScanCursor(sale,oldSale,f.now);
    await repo.saveScanCursor(hot,oldHot,f.now);
    const post='/api/presale/direct-intent';
    env.A9_DIRECT_V1='recover';
    const expectedEpoch=await switchDirect(DB,1,false);
    const scope={expectedEpoch,runnerId,sale,hot,master};
    const observe=(leader,opts={})=>observeRetention(DB,{...scope,leader,...opts});
    await assert.rejects(c.post(post,body,'r1-another-key'),{code:'CHECKOUT_CHANNEL_CLOSED'});
    const recovered=await c.post(post,{...body,recoverOnly:true},'runner-001');
    assert.equal(recovered.orderId,order.orderId);
    assert.equal(recovered.paymentAvailable,false);
    assert.equal(recovered.paymentAction,'RECOVER');
    // Leave room for a final valid heartbeat by the outgoing instance.
    await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=last_seen_at-2 WHERE runner_id='isolated'").run();
    const previous=await observe(first);
    assert.equal(previous.mode,'RETAIN_V3',previous.reason);
    assert.equal((await observe(first,{expectedEpoch:1})).mode,'BLOCKED');
    const rogue=leadership(DB,{runnerId:'conflicting'});
    try{
      assert.equal(await rogue.acquire(),true);
      assert.equal((await observe(first)).mode,'BLOCKED');
    }finally{await rogue.close();}
    const pair=await ordinaryPair(t,f);
    await pair[0].sign();
    const forbidden=first.guard(()=>assert.fail('stale sender called'));
    await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=unixepoch() WHERE runner_id='isolated'").run();
    first.drain();
    assert.equal(await next.acquire(),false);
    await first.close();
    assert.equal(await next.acquire(),true);
    const takeover=await captureTakeover(DB,{runnerId,leader:next,previous});
    await assert.rejects(forbidden(),/FENCED/);
    await assert.rejects(observe(first),/FENCED/);
    assert.equal((await observe(next,{previous,takeover})).mode,'BLOCKED','successor needs a fresh heartbeat');
    // Run the real daemon once against the synthetic D1 ledger, without a signer or network.
    const jettonWallet=await pinnedWalletAddress({owner:hot,jettonMaster:master});
    const tc={fetchInboundTransfersSince:async()=>({transfers:[],scanComplete:true,reachedCursor:true}),
      fetchAccountBalanceNano:async()=>600000000000n,fetchHotWalletInventoryState:async()=>({
        jettonWallet,walletLt:'100',a9BalanceRaw:'9000000000000000'}),fetchHotWalletPayoutDebitLt:async()=>'99'};
    const deny=async()=>assert.fail('no payment during empty scan');
    const daemon=createPayoutDaemon({db:DB,checkoutTerm:next.checkoutTerm,env:{...env,A9_RUNNER_ID:runnerId,TONCENTER_API_BASE:'https://offline.invalid',
      CLOUDFLARE_ACCOUNT_ID:'isolated',CLOUDFLARE_D1_DATABASE_ID:'isolated',CLOUDFLARE_API_TOKEN:'isolated',
      A9_PRESALE_HOT_WALLET_NAME:'isolated',OPS_EXECUTE:'1',OPS_CONFIRM:'YES',OPS_CONFIRM_MAINNET:'YES'},
      signerCheck:async()=>({signerReady:true,walletMatched:true,actonVersion:'1.1.0'}),
      tonCenter:tc,executeFlag:true,presaleA9Broadcaster:deny,presaleRefundBroadcaster:deny,payoutVerifier:deny});
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,(takeover.acquired+1)*1000-Date.now()+25)));
    const tick=await daemon.runOnce();
    assert.deepEqual(tick.presale.errors,[]);
    assert.equal((await observe(next,{previous})).mode,'BLOCKED','missing takeover sample');
    assert.equal((await observe(next,{previous,takeover:{...takeover,term:takeover.term+1}})).mode,'BLOCKED');
    const successor=await observe(next,{previous,takeover});
    assert.equal(successor.mode,'RETAIN_V3',successor.reason);
    await pair[1].sign();
    const orders=[...pair.map(p=>p.o),order],ids=orders.map(o=>o.orderId);
    const transfers=[...pair.map(p=>p.tx),f.tx], calls=[];
    const currentSale=cursor(20,'bc'), currentHot=cursor(8,'08');
    const at=Math.floor(Date.now()/1000);
    const make=(initial,partial=false)=>{
      const r=f.runner(current,'unexpected');
      r.tonCenter.fetchInboundTransfersSince=async(address,opts)=>{
        const primary=address===sale;
        assert.ok(primary || address===hot);
        const prior=initial?(primary?oldSale:oldHot):(primary?currentSale:currentHot);
        assert.deepEqual({lt:opts.cursorLt,hash:opts.cursorHash},prior);
        return {transfers:primary && initial?transfers:[],nextCursor:primary?currentSale:currentHot,
          scanComplete:primary || !partial,reachedCursor:true,verifiedHead:10,highestBlock:2};
      };
      r.a9Broadcaster=next.guard(async p=>{
        assert.ok(ids.includes(p.orderId)); calls.push(p.orderId);
        return {txHash:('e'+ids.indexOf(p.orderId)).repeat(32)};
      });
      r.payoutVerifier=async(p,opts)=>{
        if(opts?.preflight)return {state:'NOT_FOUND',scanComplete:true};
        if(initial)return {state:'PENDING'};
        const i=ids.indexOf(p.orderId),queryId=String(p.queryId),txHash=('f'+i).repeat(32);
        const wallet=owner=>pinnedWalletAddress({owner,jettonMaster:master});
        return {state:'CONFIRMED',scanComplete:true,matchedQueryId:queryId,txHash,
          a9Receipt:{chainId:'-239',master,senderOwner:hot,recipientOwner:p.recipient,
          senderWallet:await wallet(hot),recipientWallet:await wallet(p.recipient),queryId,amountRaw:String(p.amount),
          messageHash:('a'+i).repeat(32),senderTxHash:('e'+i).repeat(32),recipientTxHash:txHash}};
      };
      return r;
    };
    const partial=await make(true,true).tick(at);
    assert.ok(partial.errors.length);
    assert.deepEqual(calls,[]);
    assert.deepEqual(await anchor(sale),oldSale);
    assert.deepEqual(await anchor(hot),oldHot);
    const sent=await make(true).tick(at+2);
    assert.deepEqual([...calls].sort(),[...ids].sort(),JSON.stringify(sent.errors));
    assert.deepEqual(await anchor(sale),currentSale);
    assert.deepEqual(await anchor(hot),currentHot);
    assert.equal((await observe(next,{previous,takeover})).mode,'RETAIN_V3');
    const broken=structuredClone(previous);
    Object.values(broken.cursors)[0].last_hash='ff'.repeat(32);
    assert.equal((await observe(next,{previous:broken,takeover})).reason,'CURSOR_DISCONTINUITY');
    for(const offset of [30,60])await make(false).tick(at+offset);
    assert.deepEqual(f.calls,[]);
    assert.equal(calls.length,3);
    const rows=async sql=>(await DB.prepare(sql).all()).results;
    const inputs=await rows('SELECT order_id,value_nano,decision FROM presale_inbound_txs');
    const outputs=await rows('SELECT order_id,amount,status,attempts FROM presale_payouts');
    assert.equal(inputs.length,3);
    assert.equal(outputs.length,3);
    for(const o of orders){
      const tx=inputs.find(x=>x.order_id===o.orderId),paid=outputs.find(x=>x.order_id===o.orderId);
      assert.equal(tx.decision,'CONFIRM');
      assert.equal(tx.value_nano,o.payTonNano);
      assert.equal(paid.status,'CONFIRMED');
      assert.equal(paid.attempts,1);
      assert.equal(paid.amount,o.totalA9Raw);
    }
    assert.equal((await rows("SELECT 1 FROM presale_orders WHERE status='COMPLETED'")).length,3);
    // direct_receipts stores evidence for ordinary orders too on an upgraded ledger.
    const receipts=await rows(`SELECT o.order_id,o.direct_entry FROM direct_receipts r
      JOIN presale_orders o USING(order_id) JOIN presale_payouts p USING(order_id)
      WHERE r.inbound=o.inbound_tx_hash AND p.inbound_tx_hash=r.inbound AND r.debit=p.tx_hash
        AND r.credit=o.payout_tx_hash AND r.amount=p.amount AND r.recipient=o.wallet_key
        AND r.query_id=CAST(p.query_id AS TEXT) AND r.quote=o.checkout_quote_json`);
    assert.deepEqual(receipts.map(r=>r.order_id).sort(),[...ids].sort());
    assert.deepEqual(receipts.filter(r=>r.direct_entry===1).map(r=>r.order_id),[order.orderId]);
    assert.equal((await rows('SELECT 1 FROM wallet_payment_intents')).length,2);
    t.diagnostic('3 matched orders, 3 debits, 3 receipts (1 direct), 2 ordinary reviews, 2 advancing cursors');
  } finally {
    await first.close();
    await next.close();
  }
});
