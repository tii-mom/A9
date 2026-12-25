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
async function historical(rev){
  const root=new URL('../../',import.meta.url),tag='?runner='+rev;
  const hook=registerHooks({
    resolve(name,ctx,next){
      const r=next(name,ctx);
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
    const mods=await Promise.all(['presale-hotwallet','d1-presale-repo','presale-runner'].map(n=>import('../src/'+n+'.mjs'+tag)));
    return Object.assign({},...mods);
  }finally{hook.deregister();}
}
const oldVersions=await Promise.all(['009779e056fe8002bae753fb1e9d2ee573789ae5','72071fbd5dc7dbb8ea493ac64d73cb5776b312cc'].map(historical));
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
  const seen=new Set();
  const jettonWallet=await pinnedWalletAddress({owner:env.A9_PRESALE_HOT_WALLET_ADDRESS,jettonMaster:env.A9_JETTON_MASTER_ADDRESS});
  const tc={fetchInboundTransfersSince:async address=>{
    seen.add(address);return {transfers:[],scanComplete:true,reachedCursor:true};
  },fetchAccountBalanceNano:async()=>600000000000n,fetchHotWalletInventoryState:async()=>({
    jettonWallet,walletLt:'100',a9BalanceRaw:'9000000000000000'}),fetchHotWalletPayoutDebitLt:async()=>'99'};
  const deny=async()=>assert.fail('no outbound operations on an empty fixture');
  const daemon=createPayoutDaemon({db:DB,env:{...env,TONCENTER_API_BASE:'https://offline.invalid',
    CLOUDFLARE_ACCOUNT_ID:'isolated',CLOUDFLARE_D1_DATABASE_ID:'isolated',CLOUDFLARE_API_TOKEN:'isolated',
    A9_PRESALE_HOT_WALLET_NAME:'isolated',OPS_EXECUTE:'1',OPS_CONFIRM:'YES',OPS_CONFIRM_MAINNET:'YES'},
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
async function ordinaryPair(t,f){
  const a=await isolatedCheckout(t);a.env.DB=f.DB;a.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
  const pair=[];
  for(const [surface,origin] of [['web','https://a9.lat'],['mini','https://app.a9.lat']]){
    const c=privateClient({surface,origin,request:a.transport(origin)});
    t.after(()=>c.clear());await c.login(a.connect(origin));
    const o=await c.post('/api/presale/intent',{...f.body,walletAddress:a.wallet},'return-'+surface);
    pair.push({o,sign:()=>c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,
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
    assert.equal((await rollbackPlan(f.DB)).mode,ordinary?'LEGACY':'RETAIN_V3');
    await f.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.directV3')").run();
    if(!ordinary)assert.equal((await rollbackPlan(f.DB)).mode,'BLOCKED');
  }
});

test('full old rollback with V3 ledger fails closed before ordinary signing',async t=>{
  const f=await fixture(t,true);
  const a=await isolatedCheckout(t),origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());await c.login(a.connect(origin));
  await f.DB.prepare('UPDATE direct_control SET enabled=0,epoch=epoch+1').run();
  await f.DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.directV3')").run();
  const o=await c.post('/api/presale/intent',{walletAddress:a.wallet,skuId:'chest_silver',openMode:'INSTANT'},'rollback-ordinary');
  await assert.rejects(c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,transaction:{}}));
  assert.equal((await f.DB.prepare('SELECT COUNT(*) n FROM wallet_payment_intents').first()).n,0);
});
