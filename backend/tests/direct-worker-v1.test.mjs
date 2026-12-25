import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
for(const workerd of [false,true]) test('Worker direct race, recovery and closure '+(workerd?'Miniflare D1':'SQLite'),async t=>{
  const api=await guardedCheckout(t,workerd);
  const {wallet,DB,env}=api;
  const origin='https://a9.lat';
  const c=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>c.clear());
  await c.login(api.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const post=(key,params=body)=>c.post('/api/presale/direct-intent',params,key);
  env.A9_DIRECT_V1='0';
  await assert.rejects(post('disabled1'),/CHECKOUT_CHANNEL_CLOSED/);
  env.A9_DIRECT_V1='1';
  const [one,two]=await Promise.all([post('direct-01'),post('direct-01')]);
  assert.deepEqual([one.paymentAction,two.paymentAction].sort(),['RECOVER','START']);
  assert.equal(one.orderId,two.orderId);
  assert.equal((await post('direct-01')).paymentAvailable,false);
  await assert.rejects(post('direct-02',{...body,walletAddress:friendlyWallet(wallet)}),/DIRECT_ORDER_UNRESOLVED/);
  await assert.rejects(post('direct-01',{...body,skuId:'chest_gold'}),/IDEMPOTENCY_CONFLICT/);
  await assert.rejects(c.post('/api/presale/intent',body,'direct-01'),/DIRECT_ORDER_UNRESOLVED/);
  const start=[one,two].find(o=>o.paymentAction==='START');
  const recovered=[one,two].find(o=>o.paymentAction==='RECOVER');
  assert.equal(recovered.startProof,undefined);
  const transaction=buildV15PresaleTx({payTo:friendlyWallet(start.payTo),tonNano:start.payTonNano,memo:start.memo,network:'mainnet',expiresAt:start.expiresAt});
  const sign=proof=>c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:start.orderId,transaction,startProof:proof});
  await assert.rejects(sign(recovered.startProof),/SIGNING_INTENT_INVALID/);
  await assert.rejects(sign('a'.repeat(64)),/SIGNING_INTENT_INVALID/);
  await assert.rejects(DB.prepare(`INSERT INTO wallet_payment_intents
    (intent_id,wallet_key,network,action,target_address,amount,payload_hash,expires_at,created_at,status)
    VALUES (?,?,'-239','presale',?,?,'x',?,unixepoch(),'VERIFIED')`)
    .bind('web17-pay:'+start.orderId,wallet,start.payTo,start.payTonNano,start.expiresAt).run(),/DIRECT_REVIEW_REQUIRED/);
  await sign(start.startProof);
  await assert.rejects(sign(start.startProof),/SIGNING_ORDER_RECHECK_REQUIRED/);
  if(workerd){
    await assert.rejects(c.post('/api/presale/orders/'+one.orderId+'/cancel',{walletAddress:wallet}),/ORDER_NOT_CANCELLABLE/);
    await assert.rejects(post('direct-03'),/DIRECT_ORDER_UNRESOLVED/);
  } else {
    await api.settle(one);
    await DB.prepare("UPDATE presale_payouts SET ambiguous=1 WHERE order_id=?").bind(one.orderId).run();
    await assert.rejects(post('direct-03'),/DIRECT_ORDER_UNRESOLVED/);
    await DB.prepare("UPDATE presale_payouts SET ambiguous=0 WHERE order_id=?").bind(one.orderId).run();
    await DB.prepare("UPDATE quest_card_chest_drop_plans SET status='PLANNED' WHERE order_id=?").bind(one.orderId).run();
    await assert.rejects(post('direct-03'),/DIRECT_ORDER_UNRESOLVED/);
    await DB.prepare("UPDATE quest_card_chest_drop_plans SET status='MINTED' WHERE order_id=?").bind(one.orderId).run();
    assert.equal((await post('direct-03')).paymentAction,'START');
  }
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_order_reservations').first()).n,workerd?1:2);
});

test('zero-row direct INSERT SELECT cannot retag a legacy row or reserve against it',async t=>{
  const api=await guardedCheckout(t);
  const {DB,wallet}=api;
  const origin='https://a9.lat',c=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>c.clear());
  await c.login(api.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const old=await c.post('/api/presale/intent',body,'old-0001');
  const batch=DB.batch.bind(DB);
  let forced=0;
  t.mock.method(DB,'batch',async statements=>{
    const first=statements[0];
    if(first.sql.includes('INSERT INTO presale_orders') && first.sql.includes('direct_entry')){
      forced++;
      const args=[...first.args];
      args[0]=old.orderId;
      statements[0]=DB.prepare(first.sql+' AND 0').bind(...args);
    }
    return batch(statements);
  });
  await assert.rejects(c.post('/api/presale/direct-intent',body,'new-0001'));
  assert.ok(forced>0);
  assert.deepEqual(await DB.prepare('SELECT order_id,direct_entry,direct_proof FROM presale_orders').first(),
    {order_id:old.orderId,direct_entry:0,direct_proof:null});
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_order_reservations').first()).n,1);
});

test('partial migration without triggers denies direct checkout and preserves legacy inserts',async t=>{
  const {isolatedCheckout}=await import('./helpers/checkout-worker.mjs');
  const api=await isolatedCheckout(t);
  const {DB,wallet,env}=api;
  env.A9_DIRECT_V1='1';
  const origin='https://a9.lat',c=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>c.clear());
  await c.login(api.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  await DB.prepare('ALTER TABLE presale_orders ADD COLUMN direct_entry INTEGER NOT NULL DEFAULT 0').run();
  await DB.prepare('ALTER TABLE presale_orders ADD COLUMN direct_proof TEXT').run();
  await assert.rejects(c.post('/api/presale/direct-intent',body,'direct-01'));
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,0);
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_order_reservations').first()).n,0);
  assert.ok((await c.post('/api/presale/intent',body,'legacy-01')).orderId);
});

test('guard schedule matches the immutable six-tier fixed reward schedule',async t=>{
  const {FIXED_CHEST_REWARDS}=await import('../src/paid-chest-rewards.mjs');
  const {DB}=await guardedCheckout(t);
  const expected=Object.entries(FIXED_CHEST_REWARDS).flatMap(([sku,v])=>v.guaranteed.map(({tier,count})=>[sku,tier,count]));
  const {results}=await DB.prepare('SELECT * FROM direct_fixed_rewards').all();
  assert.deepEqual(results.map(r=>[r.sku,r.tier,r.qty]).sort(),expected.sort());
});
