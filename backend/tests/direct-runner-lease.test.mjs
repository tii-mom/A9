import test from 'node:test';
import assert from 'node:assert/strict';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {ordinaryCheckoutConflict} from '../src/ordinary-checkout-guard.mjs';
import {leadership} from '../../runner/containers/runtime.mjs';

const origin='https://a9.lat';
async function setup(t,d1,baseline=false) {
  const a=await guardedCheckout(t,d1,baseline),{DB,env,wallet}=a;
  env.A9_ORDINARY_ORDER_GUARD='1';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());await c.login(a.connect(origin));
  const body=skuId=>({walletAddress:wallet,skuId,openMode:'INSTANT'});
  const buy=(direct,key)=>c.post('/api/presale/'+(direct?'direct-intent':'intent'),
    body(direct?'chest_silver':'chest_bronze'),key);
  const review=o=>c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,
    ...(o.startProof?{startProof:o.startProof}:{}),transaction:buildV15PresaleTx({
      payTo:o.startProof?friendlyWallet(o.payTo):o.payTo,tonNano:o.payTonNano,memo:o.memo,
      network:'mainnet',expiresAt:o.expiresAt})});
  const release=()=>DB.prepare("UPDATE runner_leases SET lease_until=0,owner_id='' WHERE lease_key='container:isolated'").run();
  return {DB,c,wallet,env,buy,review,body,release};
}

for(const d1 of [false,true]){
  for(const field of ['lease','signerReady','walletMatched','broadcastEnabled'])
  test('checkout requires verified '+field+' for the active version and term D1='+d1,async t=>{
    const {DB,buy}=await setup(t,d1);
    const initial=(await DB.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='isolated'").first()).meta_json;
    const mutations=field==='lease'?[
      "UPDATE runner_leases SET lease_until=unixepoch()",
      "UPDATE runner_leases SET lease_epoch=2,owner_id='successor'",
      "UPDATE runner_leases SET owner_id=''",
      "UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.checkoutLeaseEpoch')",
      "UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.checkoutLeaseEpoch','1')",
      "UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.checkoutRunnerVersion','obsolete')",
      "INSERT INTO runner_leases VALUES('container:another','other',unixepoch()+60,unixepoch(),1)",
    ]:[
      "UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$."+field+"')",
      "UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$."+field+"',json('false'))",
      "UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$."+field+"','true')",
    ];
    for (const [i,sql] of mutations.entries()){
      await DB.prepare(sql).run();
      assert.equal(await DB.prepare('SELECT 1 FROM direct_runner_ready').first(),null);
      await assert.rejects(buy(true,'direct-lost-'+i),{code:'CHECKOUT_CHANNEL_CLOSED'});
      await assert.rejects(buy(false,'ordinary-lost-'+i),{code:'PAYOUT_RUNNER_OFFLINE'});
      await DB.prepare("UPDATE runner_leases SET lease_until=unixepoch()+60,lease_epoch=1,owner_id='local-only' WHERE lease_key='container:isolated'").run();
      await DB.prepare("UPDATE runner_heartbeats SET meta_json=? WHERE runner_id='isolated'").bind(initial).run();
    }
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_order_reservations').first()).n,0);
  });
  for (const direct of [true,false]) test('takeover closes new reviews but preserves old snapshots and lookup D1='+d1+' direct='+direct,async t=>{
    const {DB,buy,review,release,c,body,env}=await setup(t,d1);
    const a=await buy(direct,'direct-before');
    const rows=async()=>JSON.stringify((await DB.prepare('SELECT * FROM presale_orders ORDER BY order_id').all()).results);
    const before=await rows();
    await release();
    await assert.rejects(review(a),{code:direct?'SIGNING_ORDER_RECHECK_REQUIRED':'PAYOUT_RUNNER_OFFLINE'});
    if(direct){
      env.A9_DIRECT_V1='recover';
      const rec=await c.post('/api/presale/direct-intent',{...body('chest_silver'),recoverOnly:true},'direct-before');
      assert.equal(rec.paymentAction,'RECOVER');assert.equal(rec.paymentAvailable,false);
      assert.equal(rec.orderId,a.orderId);assert.equal(rec.startProof,undefined);
    }
    assert.equal(before===await rows(),true);
    assert.equal((await DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,0);
  });
  test('loss after review prevents final direct dispatch and never replaces the review D1='+d1,async t=>{
    const {DB,c,buy,review,release}=await setup(t,d1);
    const o=await buy(true,'direct-reviewed');
    await review(o);
    const check=()=>c.get('/api/presale/delivery/'+o.orderId+'?review=1');
    assert.equal((await check()).reviewBound,true);
    await release();
    assert.equal((await check()).reviewBound,false);
    assert.equal((await DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,1);
  });
  test('ordinary pre-0006 guard is atomic; disabled legacy operation unaffected D1='+d1,async t=>{
    const {DB,env,buy,wallet,release}=await setup(t,d1,true);
    const conflict=await ordinaryCheckoutConflict(DB,{walletKey:wallet,skuId:'chest_bronze',openMode:'INSTANT'});
    const probe=()=>DB.prepare('SELECT 1 AS blocked WHERE EXISTS ('+conflict.sql+')').bind(...conflict.args).first();
    assert.equal(await probe(),null);
    await release();
    assert.equal((await probe()).blocked,1);
    await assert.rejects(buy(false,'blocked-ordinary'),{code:'PAYOUT_RUNNER_OFFLINE'});
    env.A9_ORDINARY_ORDER_GUARD='0';env.A9_DIRECT_V1='0';
    assert.ok((await buy(false,'original-ordinary')).orderId);
  });
}

test('checkout witness is read-only, does not expose owner or revive a draining leader',async t=>{
  const {DB,release}=await setup(t,false);
  await release();
  const leader=leadership(DB,{runnerId:'isolated'});
  try{
    assert.equal(await leader.checkoutTerm('isolated'),null);
    assert.equal(await leader.acquire(),true);
    const lease=()=>DB.prepare("SELECT * FROM runner_leases WHERE lease_key='container:isolated'").first();
    const before=await lease();
    assert.equal(await leader.checkoutTerm('isolated'),before.lease_epoch);
    assert.equal(await leader.checkoutTerm('other'),null);
    assert.equal(JSON.stringify(await lease())===JSON.stringify(before),true);
    assert.equal(await DB.prepare('SELECT 1 FROM direct_runner_ready').first(),null);
    leader.drain();assert.equal(await leader.checkoutTerm('isolated'),null);
  }finally{await leader.close()}
});

for(const d1 of [false,true])for(const kind of ['order','review'])
test('ordinary '+kind+' rechecks after passing its preflight and immediately before writing D1='+d1,async t=>{
  const {DB,env,buy,review,release}=await setup(t,d1);
  const order=kind==='review'?await buy(false,'prior-'+kind):null;
  let armed=false,fired=0,preflight=0;
  // Simulate a lease release in another request, after the first read.
  env.DB={
    prepare(sql){
      const stmt=DB.prepare(sql);
      if(sql.startsWith('SELECT 1 FROM runner_heartbeats h') && sql.includes('checkoutRunnerVersion'))preflight++;
      if(kind==='order' && sql.includes('INSERT INTO presale_orders'))armed=true;
      if(kind==='review' && sql.includes('INSERT INTO wallet_payment_intents'))return {
        bind(...args){
          const write=stmt.bind(...args);
          return {run:async()=>{fired++;await release();return write.run()}};
        }
      };
      return stmt;
    },
    async batch(list){
      if(armed){armed=false;fired++;await release()}
      return DB.batch(list);
    }
  };
  try{
    await assert.rejects(order?review(order):buy(false,'interrupted-order'),
      {code:order?'SIGNING_ORDER_RECHECK_REQUIRED':'DIRECT_ORDER_UNRESOLVED'});
    assert.equal(preflight,1);assert.equal(fired,1);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,order?1:0);
    assert.equal((await DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,0);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_order_reservations').first()).n,order?1:0);
  }finally{env.DB=DB}
});
