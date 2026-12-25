import {friendlyWallet} from '../../packages/pulse/transactions/client.js';
import test from 'node:test';
import {createRequire} from 'node:module';
import {realpathSync} from 'node:fs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {registerHooks} from 'node:module';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient,reviewAndSend} from '../../packages/pulse/transactions/client.js';
import {reviewOrder} from '../../packages/pulse/transactions/checkout.js';
import {loadPublicData} from '../../packages/pulse/js/public-data.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';

// In-memory historical ESM graph. Share only unchanged dependencies and the mocked RPC adapter.
async function legacyWorker(){
  const root=new URL('../../',import.meta.url),base='009779e056fe8002bae753fb1e9d2ee573789ae5';
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'});
  const changed=new Set(git('diff','--name-only',base,'--','backend/src').trim().split('\n'));
  const hook=registerHooks({
    resolve(name,context,next){
      const r=next(name,context);
      if(context.parentURL?.endsWith('?legacy') && r.url.startsWith(root.href+'backend/src/') &&
        !r.url.endsWith('/toncenter.mjs') && r.url.endsWith('.mjs'))return {...r,url:r.url+'?legacy'};
      return r;
    },
    load(url,context,next){
      if(url.endsWith('?legacy')){
        const path=url.slice(root.href.length,-7);
        if(changed.has(path)) return {format:'module',shortCircuit:true,source:git('show',base+':'+path)};
      }
      return next(url,context);
    }
  });
  try{return (await import('../src/cf-worker.mjs?legacy')).default;}
  finally{hook.deregister();}
}

for(const mixed of [false,true]) test(mixed?'P0-4 baseline Worker cannot offer or review direct payment':'P0-6 Web prepares only original START after authenticated readback',async t=>{
  const a=await guardedCheckout(t,mixed),origin='https://a9.lat',wallet=a.wallet;
  const request=a.transport(origin);
  t.mock.method(globalThis,'fetch',request);
  const client=privateClient({surface:'web',origin,request});
  t.after(()=>client.clear());
  await client.login(a.connect(origin));
  const generation=client.generation();
  const body={walletAddress:wallet,skuId:'chest_bronze',openMode:'INSTANT'};
  const order=await client.post('/api/presale/direct-intent',body,'mixed-001');
  if(mixed){
    const dispatch=await legacyWorker(),old=privateClient({surface:'web',origin,request:a.transport(origin,{dispatch})});
    t.after(()=>old.clear());
    await old.login(a.connect(origin));
    const replay=await old.post('/api/presale/intent',body,'mixed-001');
    assert.equal(replay.orderId,order.orderId);
    assert.equal(replay.startProof,undefined);
    const transaction=buildV15PresaleTx({payTo:friendlyWallet(order.payTo),tonNano:order.payTonNano,memo:order.memo,network:'mainnet',expiresAt:order.expiresAt});
    await assert.rejects(old.post('/api/wallet/signing-review',{action:'presale',refId:order.orderId,queryId:'0',transaction}));
    await assert.rejects(old.post('/api/presale/intent',body,'mixed-002'));
    assert.equal((await a.DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,1);
    assert.equal((await a.DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,0);
    assert.equal(replay.paymentAvailable,false);
    return;
  }
  const {config,skus}=await loadPublicData({expectedNetwork:'mainnet'});
  const args={client,wallet,t:(_,en)=>en,sku:skus.find(s=>s.skuId===body.skuId),config};
  const intent=await reviewOrder({...args,order}).prepare();
  intent.startProof=order.startProof;
  const original=intent.transaction.messages[0];
  for(const address of [order.payTo,friendlyWallet('0:'+'9'.repeat(64))]){
    const invalid={...intent,transaction:{...intent.transaction,messages:[{...original,address}]}};
    await assert.rejects(client.post('/api/wallet/signing-review',invalid),/SIGNING_INTENT_INVALID|SIGNING_TRANSACTION_MISMATCH/);
  }
  let calls=0;
  await reviewAndSend({client,wallet,current:()=>a.account,intent,strictReview:true,send:async tx=>{
    // Use the SDK shipped with the pinned UI. Halt immediately after input
    // validation and before looking up a connection, adapter or wallet.
    const ui=new URL('../../.github/ci-tools/node_modules/@tonconnect/ui',import.meta.url);
    const {TonConnect,isQaModeEnabled}=createRequire(realpathSync(ui)+'/package.json')('@tonconnect/sdk');
    assert.equal(isQaModeEnabled(),false);
    const validate=msg=>TonConnect.prototype.sendTransaction.call({
      checkConnection(){throw Error('STOP_BEFORE_WALLET');}
    },msg);
    await assert.rejects(validate({...tx,messages:[{...tx.messages[0],address:order.payTo}]}),/Wrong 'address' format/);
    await assert.rejects(validate(tx),/STOP_BEFORE_WALLET/);
    assert.equal(client.generation(),generation);
    calls++;
    assert.ok(!JSON.stringify(tx).includes(order.startProof));
    return {boc:'isolated'};
  }});
  assert.equal(calls,1);
  const recover=await client.post('/api/presale/direct-intent',body,'mixed-001');
  assert.throws(()=>reviewOrder({...args,order:recover}));
  client.clear();
  assert.notEqual(client.generation(),generation);
});
test('P0-6 logged out during review never enters SDK',async()=>{
  const wallet='0:'+'3'.repeat(64);
  const intent={action:'presale',refId:'b'.repeat(32),startProof:'a'.repeat(64),transaction:{validUntil:Math.floor(Date.now()/1000)+60}};
  let signedIn=true,calls=0;
  const client={check:async()=>{if(!signedIn)throw Error('SESSION_CHANGED')},post:async()=>{
    signedIn=false;
    return {intentId:'web17-pay:'+intent.refId,expiresAt:intent.transaction.validUntil};
  }};
  await assert.rejects(reviewAndSend({client,wallet,current:()=>({address:wallet,chain:'-239'}),intent,strictReview:true,send:async()=>{
    calls++;return {boc:'mock'};
  }}),/SESSION_CHANGED/);
  assert.equal(calls,0);
});
for(const change of [{quoteState:'REVIEW_REQUIRED'},{payTo:'0:'+'9'.repeat(64)},{payTonNano:'101'},{reviewBound:false}]){
  test('P0-6 final read rejects '+Object.keys(change)[0],async()=>{
    const wallet='0:'+'3'.repeat(64),payTo='0:'+'4'.repeat(64),refId='a'.repeat(32);
    const intent={action:'presale',refId,startProof:'b'.repeat(64),transaction:{
      validUntil:Math.floor(Date.now()/1000)+60,messages:[{address:friendlyWallet(payTo),amount:'100'}]}};
    const client={check:async()=>{},post:async()=>({intentId:'web17-pay:'+refId,expiresAt:intent.transaction.validUntil}),
      get:async()=>({reviewBound:true,orderId:refId,quoteState:'LOCKED',checkoutQuoteVersion:3,paymentAvailable:false,
        payTo,payTonNano:'100',status:'PENDING_PAYMENT',walletAddress:wallet,...change})};
    let calls=0;
    await assert.rejects(reviewAndSend({client,wallet,current:()=>({address:wallet,chain:'-239'}),intent,strictReview:true,
      send:async()=>{calls++;return {boc:'mock'};}}),/SIGNING_ORDER_RECHECK_REQUIRED/);
    assert.equal(calls,0);
  });
}

import {checkStandaloneD1,ORACLE_MIGRATION} from '../src/v175/database.mjs';
import {reviewedScripts} from '../db/init-local.mjs';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
const migration=()=>import('../db/drafts/direct-upgrade.mjs');
for(const version of [4,5])test('cutover atomic ledger '+version+' interrupted, repeated and drifted',async t=>{
  const {DB}=await guardedCheckout(t,version===4,true);
  if(version===5){
    const {sql}=reviewedScripts(5)[4];
    await DB.batch([...sql.split(';').filter(s=>s.trim()).map(s=>DB.prepare(s)),
      DB.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(ORACLE_MIGRATION)]);
  }
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  const {upgrade}=await migration();
  const interrupted={prepare:DB.prepare.bind(DB),batch:stmts=>DB.batch([...stmts,
    DB.prepare("INSERT INTO d1_migrations(id,name) VALUES(1,'collision')")])};
  await assert.rejects(upgrade(interrupted),/UNIQUE/);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  assert.equal(await upgrade(DB),true);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
  assert.equal(await upgrade(DB),false);
  assert.equal((await DB.prepare('SELECT count(*) n FROM d1_migrations').first()).n,version+1);
  await DB.prepare('CREATE TABLE unrelated_drift(id INTEGER)').run();
  assert.deepEqual(await checkStandaloneD1(DB),['MIGRATION_SCHEMA_MISMATCH']);
  await assert.rejects(upgrade(DB));
});
import {PresaleEngine} from '../src/presale-hotwallet.mjs';
import {D1PresaleRepo} from '../src/d1-presale-repo.mjs';
import {pinnedWalletAddress} from '../src/v175/address.mjs';
for(const pre of [true,false])test('cutover old Web and Mini across V3 rollback preexisting='+pre,async t=>{
  const a=await guardedCheckout(t,true,true),{DB}=a,old=await legacyWorker();
  const ordinary='/api/presale/intent',direct='/api/presale/direct-intent';
  async function login(api,surface,dispatch){
    const origin=surface==='mini'?'https://app.a9.lat':'https://a9.lat';
    const c=privateClient({surface,origin,request:api.transport(origin,{dispatch})});
    t.after(()=>c.clear());await c.login(api.connect(origin));
    return (path,key)=>c.post(path,{walletAddress:api.wallet,skuId:'chest_silver',openMode:'INSTANT'},key);
  }
  a.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
  const web=await login(a,'web',old),mini=await login(a,'mini',old);
  const buy=()=>Promise.all([web(ordinary,'web-before'),mini(ordinary,'mini-before')]);
  const before=pre?await buy():null;
  const {upgrade,switchDirect}=await migration();
  await upgrade(DB);
  const b=await isolatedCheckout(t);
  b.env.DB=DB;b.env.A9_DIRECT_V1='1';
  assert.notEqual(a.wallet,b.wallet);
  const buyer=await login(b,'web');
  await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.directV3',json('true'),'$.directSale',?,'$.directHot',?,'$.directMaster',?) WHERE runner_id='isolated'")
    .bind(b.env.A9_TEAM_WALLET_ADDRESS,b.env.A9_PRESALE_HOT_WALLET_ADDRESS,b.env.A9_JETTON_MASTER_ADDRESS).run();
  await assert.rejects(buyer(direct,'paused-start'));
  await switchDirect(DB,0,true);
  const order=await buyer(direct,'v3-start');
  assert.equal(order.paymentAction,'START');
  await switchDirect(DB,1,false);
  await assert.rejects(switchDirect(DB,0,true));
  const legacy=await login(b,'web',old);
  await assert.rejects(legacy(ordinary,'same-wallet'));
  const next=await buy();
  if(pre)assert.deepEqual(next.map(o=>o.orderId),before.map(o=>o.orderId));
  const orders=[...next,order],ids=orders.map(o=>o.orderId);
  assert.equal(new Set(ids).size,3);
  assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,3);
  const master=a.env.A9_JETTON_MASTER_ADDRESS,hot=a.env.A9_PRESALE_HOT_WALLET_ADDRESS;
  const engine=()=>new PresaleEngine({repo:new D1PresaleRepo({db:DB}),hotWalletAddress:hot,
    saleWalletAddress:order.payTo,jettonMasterAddress:master,network:'mainnet',open:true});
  const now=Math.floor(Date.now()/1000),e=engine(),calls=[];
  for(const [i,o] of orders.entries()){
    const tx={txHash:('a'+i).repeat(32),from:i===2?b.wallet:a.wallet,to:o.payTo,valueNano:o.payTonNano,
      utime:now,lt:String(40+i),finality:'finalized',mcBlockSeqno:2,memo:o.memo};
    assert.equal((await e.ingestInbound(tx,now+1)).action,'CONFIRM');
    await e.ingestInbound(tx,now+1);
  }
  await e.queueConfirmedPayouts(now+2);
  const token=owner=>pinnedWalletAddress({owner,jettonMaster:master});
  const opts={a9Broadcaster:async p=>{
    calls.push(p.orderId);
    return {txHash:('b'+ids.indexOf(p.orderId)).repeat(32)};
  },verifier:async(p,opt)=>{
    if(opt?.preflight)return {state:'NOT_FOUND',scanComplete:true};
    if(calls.length<3)return {state:'PENDING'};
    const i=ids.indexOf(p.orderId),queryId=String(p.queryId),txHash=('c'+i).repeat(32);
    return {state:'CONFIRMED',scanComplete:true,matchedQueryId:queryId,txHash,
      a9Receipt:{chainId:'-239',master,senderOwner:hot,recipientOwner:p.recipient,
        senderWallet:await token(hot),recipientWallet:await token(p.recipient),queryId,amountRaw:String(p.amount),
        messageHash:('d'+i).repeat(32),senderTxHash:('b'+i).repeat(32),recipientTxHash:txHash}};
  }};
  await e.processPayouts(now+3,opts);
  await engine().processPayouts(now+30,opts);
  await engine().processPayouts(now+60,opts);
  assert.deepEqual(calls.sort(),ids.slice().sort());
  assert.equal((await DB.prepare("SELECT count(*) n FROM presale_payouts WHERE status='CONFIRMED'").first()).n,3);
  assert.equal((await DB.prepare("SELECT count(*) n FROM presale_orders WHERE status='COMPLETED'").first()).n,3);
  assert.equal((await DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,0);
  assert.deepEqual(await checkStandaloneD1(DB),[]);
});
