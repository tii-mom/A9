import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { guardedCheckout } from './helpers/direct-checkout.mjs';
import { privateClient,friendlyWallet } from '../../packages/pulse/transactions/client.js';
import { buildV15PresaleTx } from '../src/vendor/v15-tx.js';
import { upgrade,upgradeVault } from '../db/drafts/direct-upgrade.mjs';
import { checkStandaloneD1 } from '../src/v175/database.mjs';
import { BLIND_CHEST_VERSION } from '../src/paid-chest-rewards.mjs';
const indexes=readFileSync(new URL('../db/drafts/vault-order-indexes.sql',import.meta.url),'utf8').replace(/^--.*$/gm,'').split(';').filter(x=>x.trim());
async function setup(t,direct,surface='web'){
 const api=await guardedCheckout(t,false,!direct,direct,{chestRewardVersion:BLIND_CHEST_VERSION});
 const {DB,env,wallet}=api;
 await DB.batch(indexes.map(s=>DB.prepare(s)));
 if(!direct)await upgradeVault(DB);
 assert.deepEqual(await checkStandaloneD1(DB),[]);
 env.A9_ORDINARY_ORDER_GUARD='1';
 env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
 const origin=surface==='mini'?'https://app.a9.lat':'https://a9.lat';
 const client=privateClient({surface,origin,request:api.transport(origin)});
 t.after(()=>client.clear());
 await client.login(api.connect(origin));
 const buy=(n,key='quantity-case-01')=>client.post('/api/presale/'+(direct?'direct-intent':'intent'),
   {skuId:'chest_v3_bronze',walletAddress:wallet,quantity:n,openMode:'INSTANT'},key);
 const order=await buy(10);
 const sign=()=>client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:order.orderId,...(direct?{startProof:order.startProof}:{}),
   transaction:buildV15PresaleTx({payTo:direct?friendlyWallet(order.payTo):order.payTo,tonNano:order.payTonNano,memo:order.memo,network:'mainnet',expiresAt:order.expiresAt})});
 const list=()=>client.get('/api/presale/orders/'+encodeURIComponent(wallet));
 const delivery=(q='')=>client.get('/api/presale/delivery/'+order.orderId+q);
 const cancel=()=>client.post('/api/presale/orders/'+order.orderId+'/cancel',{walletAddress:wallet});
 return {...api,buy,order,client,sign,list,delivery,cancel};
}
for(const [direct,surface] of [[false,'web'],[true,'web'],[false,'mini']]){
 test('Box V9.2 × vault R4 · matched owner, controls, caps and replay · '+surface+' '+direct,async t=>{
  const {order,list,delivery,DB,sign,settle,client,buy,wallet}=await setup(t,direct,surface);
  const [row]=await list();assert.equal(row.canCancel,true);assert.equal(row.paymentAvailable,!direct);
  for(const r of [row,await delivery(),await delivery('?actions=1')]){
   assert.equal(r.quantity,10);assert.equal(r.payTonNano,'19960000000');assert.equal(r.deliveryFeeNano,'60000000');
   assert.equal(r.startProof,undefined);
  }
  await assert.rejects(buy(1),{code:'IDEMPOTENCY_CONFLICT'});
  for(const field of ['blindBoxV3','blindBoxVaultV1']){
   await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$."+field+"')").run();
   await assert.rejects(sign(),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
   await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$."+field+"',json('true'))").run();
  }
  await sign();
  assert.equal((await list())[0].canCancel,false);
  await settle(order);
  for(const r of [(await list())[0],await delivery(),await delivery('?actions=1')]){
   assert.equal(r.status,'BOX_STORED');assert.equal(r.sealedCount,10);assert.equal(r.blindReward,undefined);assert.equal(r.bonusA9Raw,'0');
  }
  const items=[{orderId:order.orderId,number:1}],open=()=>client.post('/api/presale/boxes/open',{walletAddress:wallet,items},'box-open-0001');
  assert.deepEqual(await open(),await open());
  for(const r of [(await list())[0],await delivery(),await delivery('?actions=1')]){
   assert.equal(r.sealedCount,9);assert.equal(r.bonusA9Raw,'0');
  }
 });
}
for(const variant of ['delivery','history','cancel','sign'])test('Box V9.2 × R4 · same wallet inconsistent account hidden · '+variant,async t=>{
 const {DB,list,delivery,cancel,sign,order}=await setup(t,false);
 await DB.prepare("UPDATE presale_orders SET tg_user_id='foreign-owner' WHERE order_id=?").bind(order.orderId).run();
 if(variant==='delivery')for(const q of ['','?actions=1'])await assert.rejects(delivery(q),{code:'ORDER_NOT_FOUND'});
 if(variant==='history')assert.equal((await list()).length,0);
 if(variant==='cancel')await assert.rejects(cancel(),{code:'ORDER_NOT_FOUND'});
 if(variant==='sign')await assert.rejects(sign(),{code:'SIGNING_INTENT_INVALID'});
 assert.equal((await DB.prepare('SELECT status FROM presale_orders').first()).status,'PENDING_PAYMENT');
 assert.equal((await DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,0);
});
