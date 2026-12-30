// Use from backend/tests. Synthetic auth + local D1 only. Stop at durable review.
import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';
import {reviewOrder} from '../../packages/pulse/transactions/checkout.js';
import {loadPublicData} from '../../packages/pulse/js/public-data.js';

import {D1PresaleRepo} from '../src/d1-presale-repo.mjs';
import {LATE_PAYMENT_RESERVE_GRACE_SEC} from '../src/presale-hotwallet.mjs';

async function fixture(t, policy, mini = false, migrated = false) {
  const api = await guardedCheckout(t, true, !migrated, migrated);
  const {wallet, DB, env} = api;
  const enable = value => {
    env.A9_ORDINARY_ORDER_GUARD = value === 'ordinary' ? '1' : '0';
    env.A9_DIRECT_V1 = value === 'direct' ? '1' : value === 'recover' ? 'recover' : '0';
  };
  enable(policy);
  if (mini) env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED = '1';
  const tabs = [];
  for (const surface of ['web', mini ? 'mini' : 'web']) {
    const origin = surface === 'web' ? 'https://a9.lat' : 'https://app.a9.lat';
    const request = api.transport(origin);
    if (!tabs.length) t.mock.method(globalThis, 'fetch', request);
    const client = privateClient({surface,origin,request});
    t.after(() => client.clear());
    await client.login(api.connect(origin));
    tabs.push(client);
  }
  const {config, skus} = await loadPublicData({expectedNetwork:'mainnet'});
  const create = (i, key, skuId = 'chest_bronze') => tabs[i].post('/api/presale/intent',
    {walletAddress:wallet, skuId, openMode:'INSTANT'}, key);
  const prepare = (i,order) => reviewOrder({
    order, wallet, client:tabs[i], config, t:(_,en)=>en,
    sku:skus.find(s=>s.skuId===order.skuId), channel:mini&&i===1?'mini':'web',
  }).prepare();
  const review = (i,intent) => tabs[i].post('/api/wallet/signing-review',intent);
  const counts = async (orders, reviews) => {
    const row = await DB.prepare(`SELECT
      (SELECT count(*) FROM presale_orders) orders,
      (SELECT count(*) FROM presale_order_reservations) reservations,
      (SELECT count(*) FROM wallet_payment_intents) reviews,
      (SELECT count(DISTINCT o.order_id) FROM presale_orders o
        JOIN presale_order_reservations r ON r.order_id=o.order_id
        JOIN wallet_payment_intents p ON p.intent_id='web17-pay:'||o.order_id
        WHERE o.status='PENDING_PAYMENT' AND p.action='presale') matched`).first();
    assert.deepEqual([row.orders,row.reservations,row.reviews,row.matched],
      [orders,orders,reviews,reviews]);
  };
  return {enable,create,prepare,review,counts,DB,wallet,tabs};
}
function winner(results,code) {
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,code);
  return results.findIndex(r=>r.status==='fulfilled');
}
for (const [policy,mini,migrated] of [
  ['ordinary',false,false], ['direct',false,true], ['recover',true,true],
]) test('ordinary '+policy+' two sessions, two keys, only one order and reservation',async t=>{
  const {create,counts}=await fixture(t,policy,mini,migrated);
  const keys=['first-buyer-key','second-buyer-key'];
  const attempts=await Promise.allSettled(keys.map((k,i)=>create(i,k)));
  const i=winner(attempts,'DIRECT_ORDER_UNRESOLVED');
  assert.equal((await create(1-i,keys[i])).orderId,attempts[i].value.orderId);
  await assert.rejects(create(1-i,keys[i],'chest_silver'),{code:'IDEMPOTENCY_CONFLICT'});
  await counts(1,0);
});
test('ordinary same key replays one order, different SKU remains independently payable',async t=>{
  const {create,prepare,review,counts}=await fixture(t,'ordinary');
  const [one,replay]=await Promise.all([create(0,'key-retry'),create(1,'key-retry')]);
  assert.equal(one.orderId,replay.orderId);
  await counts(1,0);
  const two=await create(1,'key-silver','chest_silver');
  assert.notEqual(one.orderId,two.orderId);
  const intents=await Promise.all([prepare(0,one),prepare(1,two)]);
  await Promise.all(intents.map((v,i)=>review(i,v)));
  await counts(2,2);
});
test('ordinary pre-existing pair keeps both snapshots, only one durable review across orders',async t=>{
  const {enable,create,prepare,review,counts,DB}=await fixture(t,'off');
  const keys=['legacy-0001','legacy-0002'];
  const old=await Promise.all(keys.map((k,i)=>create(i,k)));
  assert.notEqual(old[0].orderId,old[1].orderId);
  const snapshot=async()=>(await DB.prepare('SELECT * FROM presale_orders ORDER BY order_id').all()).results;
  const before=await snapshot();
  enable('ordinary');
  const replay=await Promise.all(keys.map((k,i)=>create(i,k)));
  assert.deepEqual(replay.map(o=>o.orderId),old.map(o=>o.orderId));
  const prepared=await Promise.all(replay.map((o,i)=>prepare(i,o)));
  const result=await Promise.allSettled(prepared.map((body,i)=>review(i,body)));
  winner(result,'SIGNING_ORDER_RECHECK_REQUIRED');
  await assert.rejects(create(1,'legacy-0003'),{code:'DIRECT_ORDER_UNRESOLVED'});
  await counts(2,1);
  assert.equal(JSON.stringify(await snapshot())===JSON.stringify(before),true);
});
test('ordinary prior review still blocks another old order and a new key after activation',async t=>{
  const {enable,create,prepare,review,counts}=await fixture(t,'off');
  const one=await create(0,'old-order-1');
  const two=await create(1,'old-order-2');
  await review(0,await prepare(0,one));
  enable('ordinary');
  await assert.rejects(review(1,await prepare(1,two)),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
  await assert.rejects(create(1,'old-order-3'),{code:'DIRECT_ORDER_UNRESOLVED'});
  await counts(2,1);
});

test('ordinary old single order stays payable after activation, even with a competing new request',async t=>{
  const {enable,create,prepare,review,counts}=await fixture(t,'off');
  const first=await create(0,'precut-0001');
  enable('ordinary');
  const [prior,other]=await Promise.allSettled([create(1,'precut-0001'),create(0,'precut-0002')]);
  assert.equal(prior.value?.orderId,first.orderId);
  assert.equal(other.reason?.code,'DIRECT_ORDER_UNRESOLVED');
  await review(1,await prepare(1,prior.value));
  await counts(1,1);
});
test('ordinary no-key retry and amount-only request on same wallet+SKU remain guarded',async t=>{
  const {create,tabs,wallet,counts}=await fixture(t,'ordinary');
  const one=await create(0,'guarded-one');
  assert.equal(one.tonNano,'990000000');
  const attempts=await Promise.allSettled([create(1,undefined),
    tabs[1].post('/api/presale/intent',{walletAddress:wallet,tonAmount:'0.99',openMode:'INSTANT'},'amount-two')]);
  assert.deepEqual(attempts.map(r=>r.reason?.code),['DIRECT_ORDER_UNRESOLVED','DIRECT_ORDER_UNRESOLVED']);
  await counts(1,0);
});
for(const signed of [false,true]) test('ordinary cancellation or scan-only expiry respects GRAM release and strict grace boundary, priorReview='+signed,async t=>{
  const {create,prepare,review,DB,tabs,wallet}=await fixture(t,'ordinary');
  const one=await create(0,'reserve-001');
  if(signed)await review(0,await prepare(0,one));
  const repo=new D1PresaleRepo({db:DB});
  const status=async()=>(await DB.prepare('SELECT status FROM presale_gram_reservations WHERE order_id=?').bind(one.orderId).first()).status;
  assert.equal(await status(),'RESERVED');
  const cancel=()=>tabs[0].post('/api/presale/orders/'+one.orderId+'/cancel',{walletAddress:wallet});
  if (signed) {
    // A wallet review is payment evidence. Only the scanner may expire it.
    await assert.rejects(cancel(),{code:'ORDER_NOT_CANCELLABLE'});
    assert.equal((await repo.getOrder(one.orderId)).status,'PENDING_PAYMENT');
    assert.equal(await status(),'RESERVED');
    await repo.releaseExpiredOrRefundedReservations(one.expiresAt+1);
  } else assert.equal((await cancel()).status,'EXPIRED');
  const expired=await repo.getOrder(one.orderId);
  assert.equal(expired.status,'EXPIRED');
  if (signed) assert.equal(expired.expiresAt,one.expiresAt);
  const until=expired.expiresAt+LATE_PAYMENT_RESERVE_GRACE_SEC;
  assert.equal(await repo.releaseExpiredGramReservations(until),0);
  assert.equal(await status(),'RESERVED');
  await assert.rejects(create(1,'reserve-002'),{code:'DIRECT_ORDER_UNRESOLVED'});
  assert.equal(await repo.releaseExpiredGramReservations(until+1),1);
  assert.equal(await status(),'RELEASED');
  const next=await create(1,'reserve-003');
  assert.notEqual(next.orderId,one.orderId);
});

// A completed status alone cannot clear the fence. Use the real dispatcher,
// test signer and simulated daemon to generate an internally consistent sale.
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
for (const refund of [false,true]) test('ordinary requires matching evidence before repeat, refund='+refund, async t=>{
  const api=await isolatedCheckout(t);
  const {DB,wallet,env}=api;
  env.A9_DIRECT_V1='0';
  env.A9_ORDINARY_ORDER_GUARD='1';
  const origin='https://a9.lat';
  const client=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>client.clear());
  await client.login(api.connect(origin));
  const create=k=>client.post('/api/presale/intent',{walletAddress:wallet,skuId:'chest_bronze',openMode:'INSTANT'},k);
  const original=await create('ordinary-closed');
  await api.settle(original);
  const run=sql=>DB.prepare(sql).run();
  await run("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id<>'isolated'");
  // Construct the passive refund branch on this disposable ledger only.
  if(refund){
    await run("UPDATE presale_inbound_txs SET decision='REFUND'");
    await run(`UPDATE presale_orders SET status='REFUNDED',refund_ton_nano=
      json_extract(checkout_quote_json,'$.payTonNano')-json_extract(checkout_quote_json,'$.refundFeeNano')`);
    await run(`UPDATE presale_payouts SET kind='REFUND',payout_id='refund:'||inbound_tx_hash,
      amount=(SELECT refund_ton_nano FROM presale_orders),tx_hash=(SELECT payout_tx_hash FROM presale_orders)`);
  }
  const {conflictingCheckout}=await import('../src/ordinary-checkout-guard.mjs');
  const {sql,args}=conflictingCheckout({walletKey:wallet,skuId:original.skuId,openMode:'INSTANT'});
  const blocked=async()=>Boolean(await DB.prepare(sql).bind(...args).first());
  assert.equal(await blocked(),false);
  for(const bad of [
    'DELETE FROM presale_inbound_txs',"UPDATE presale_inbound_txs SET memo='other'",
    "UPDATE presale_inbound_txs SET sender='other'","UPDATE presale_inbound_txs SET value_nano='1'",
    "UPDATE presale_inbound_txs SET to_address='other'","UPDATE presale_inbound_txs SET decision='ANOMALY'",
    "UPDATE presale_payouts SET amount='1'","UPDATE presale_payouts SET recipient='other'",
    'UPDATE presale_payouts SET ambiguous=1','UPDATE presale_payouts SET tx_hash=NULL',
    'UPDATE presale_payouts SET inbound_tx_hash=NULL',"UPDATE presale_orders SET last_error='review'",
    refund ? "UPDATE presale_payouts SET tx_hash=hex(randomblob(32))"
           : 'UPDATE presale_payouts SET tx_hash=(SELECT payout_tx_hash FROM presale_orders)',
  ]){
    await run('SAVEPOINT damage');
    try{await run(bad);assert.equal(await blocked(),true,bad);}
    finally{await run('ROLLBACK TO damage');await run('RELEASE damage');}
  }
  assert.notEqual((await create('ordinary-next')).orderId,original.orderId);
});
