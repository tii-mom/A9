import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcile} from '../../operations/reconcile.mjs';
import {openReadOnly} from '../../operations/lib/db.mjs';
function report(api,count,raw) {
  const db=openReadOnly(api.file);
  try {
    const {anomalies,summary}=reconcile(db,{network:'mainnet'});
    assert.deepEqual(anomalies,[]);
    assert.equal(summary.obligations.pendingOrderCount,count);
    assert.equal(summary.obligations.pendingOrderA9Raw,raw);
  } finally {db.close();}
}
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {upgradeVault} from '../db/drafts/direct-upgrade.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {createHash} from 'node:crypto';
import {derivePayoutQueryId,PresaleEngine} from '../src/presale-hotwallet.mjs';
import {BLIND_CHEST_VERSION} from '../src/paid-chest-rewards.mjs';

async function setup(t,direct=false,surface='web') {
  const api=await guardedCheckout(t,false,!direct,direct,{chestRewardVersion:BLIND_CHEST_VERSION});
  const {DB,env,wallet}=api;
  if (!direct) await upgradeVault(DB);
  env.A9_ORDINARY_ORDER_GUARD='1';
  if (surface==='mini') env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
  const origin=surface==='mini'?'https://app.a9.lat':'https://a9.lat';
  const client=privateClient({surface,origin,request:api.transport(origin)});
  t.after(()=>client.clear());
  await client.login(api.connect(origin));
  const post=(quantity,key='box-purchase-one',skuId='chest_v3_bronze')=>client.post(
    '/api/presale/'+(direct?'direct-intent':'intent'),{walletAddress:wallet,skuId,openMode:'INSTANT',quantity},key);
  const buy=async(...args)=>{
    const order=await post(...args);
    await client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:order.orderId,
      ...(direct?{startProof:order.startProof}:{}),transaction:buildV15PresaleTx({
        payTo:direct?friendlyWallet(order.payTo):order.payTo,tonNano:order.payTonNano,memo:order.memo,
        network:'mainnet',expiresAt:order.expiresAt})});
    await api.settle(order);
    return order;
  };
  const original=PresaleEngine.prototype.queueConfirmedPayouts;
  let draws=0;
  t.mock.method(PresaleEngine.prototype,'queueConfirmedPayouts',function(...args){
    this.randomFn=()=>{draws++;return 0.55;};
    return original.apply(this,args);
  });
  return {...api,client,post,buy,draws:()=>draws,
    list:async()=>(await client.get('/api/presale/boxes?walletAddress='+encodeURIComponent(wallet))).boxes,
    delivery:id=>client.get('/api/presale/delivery/'+id),
    open:(items,key='box-open-one')=>client.post('/api/presale/boxes/open',{walletAddress:wallet,items},key)};
}

for (const [direct,surface] of [[false,'web'],[true,'web'],[false,'mini']]) {
  test('V9.9 '+surface+' direct='+direct+' purchase ten, open individually with replay and receipt',async t=>{
    const api=await setup(t,direct,surface);
    const {DB,open,list,delivery}=api;
    const order=await api.buy(10);
    const {orderId}=order;
    assert.equal(order.quantity,10);
    assert.equal(order.payTonNano,'19960000000');
    assert.equal(order.deliveryFeeNano,'60000000');
    assert.equal(api.draws(),10);
    const stored=await delivery(orderId);
    assert.equal(stored.sealedCount,10);
    assert.equal(stored.status,'BOX_STORED');
    assert.equal(stored.bonusA9Raw,'0');
    assert.equal(stored.blindReward,undefined);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,0);
    report(api,10,'25000000000000');
    const boxes=await list();
    assert.equal(boxes.length,10);
    assert.ok(boxes.every(b=>b.reward===null && b.status==='SEALED'));
    const all=boxes.map(({orderId,number})=>({orderId,number}));
    await assert.rejects(open(all),{code:'INVALID_BOX_SELECTION',status:400});
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_box_openings').first()).n,0);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,0);
    const selected=[{orderId,number:3}];
    const [first,retried]=await Promise.all([open(selected),open(selected)]);
    assert.deepEqual(retried,first);
    assert.equal(first.boxes[0].reward.a9Raw,'2500000000000');
    assert.equal(first.boxes[0].status,'PENDING');
    assert.deepEqual(await open(selected),first);
    await assert.rejects(open([{orderId,number:5}]),{code:'IDEMPOTENCY_CONFLICT'});
    await assert.rejects(open([...selected,{orderId,number:6}],'box-duplicate'),{code:'INVALID_BOX_SELECTION'});
    assert.equal((await delivery(orderId)).sealedCount,9);
    const replay = await api.post(10);
    assert.equal(replay.openedCount,1);
    assert.equal(replay.sealedCount,9);
    assert.equal(replay.bonusA9Raw,'0');
    await api.deliverBoxes();
    assert.equal((await list())[2].status,'DELIVERED');
    report(api,9,'22500000000000');
    assert.equal((await DB.prepare('SELECT COUNT(*) n FROM quest_cards').first()).n,3);
    const remaining=all.filter(b=>b.number!==3);
    await assert.rejects(open(remaining,'box-rest-all'),{code:'INVALID_BOX_SELECTION'});
    const ids=new Set([first.openingId]);
    for (const item of remaining) {
      const result=await open([item],'box-rest-'+item.number);
      assert.equal(result.boxes.length,1);
      assert.equal(result.boxes[0].number,item.number);
      ids.add(result.openingId);
      await api.deliverBoxes();
    }
    assert.equal(ids.size,10);
    assert.equal((await delivery(orderId)).status,'COMPLETED');
    report(api,0,'0');
    assert.ok((await list()).every(b=>b.status==='DELIVERED' && b.cardsDelivered && b.a9Delivered));
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_payouts').first()).n,10);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_box_openings WHERE json_array_length(items_json)=1').first()).n,10);
    assert.equal((await DB.prepare('SELECT COUNT(*) n FROM quest_cards').first()).n,30);
    assert.equal(api.draws(),10);
  });
}

test('V9.9 purchase limits and order idempotency remain independent of the single-opening limit',async t=>{
  const {buy,post}=await setup(t);
  for (const bad of [null,false,'1',0,-1,1.1,11,99]) await assert.rejects(post(bad));
  await buy(2);
  await assert.rejects(post(1),{code:'IDEMPOTENCY_CONFLICT'});
});

test('V9.9 rejects missing, multiple or forged selections and admits just one concurrent opener',async t=>{
  const {DB,buy,open,list}=await setup(t);
  const {orderId}=await buy(2);
  const a={orderId,number:1}, b={orderId,number:2};
  for (const items of [undefined,null,[],a,[a,a],[a,b],[a,{...b,orderId:'f'.repeat(32)}],
      [{orderId}],[{...a,a9Raw:'99'}],[{...a,number:0}],[{...a,number:'1'}]]) {
    await assert.rejects(open(items),{code:'INVALID_BOX_SELECTION',status:400});
  }
  await assert.rejects(open([{...b,orderId:'f'.repeat(32)}]),{code:'BOX_NOT_FOUND'});
  assert.equal((await list()).filter(b=>b.status==='SEALED').length,2);
  const race=await Promise.allSettled([open([a],'pick-a-001'),open([a],'pick-a-002')]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(race.find(r=>r.status==='rejected').reason.code,'BOX_ALREADY_OPENED');
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_box_openings').first()).n,1);
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_payouts').first()).n,1);
  assert.deepEqual((await list()).map(b=>b.status),['PENDING','SEALED']);
  await assert.rejects(DB.prepare("UPDATE presale_box_items SET a9_raw='1'").run());
});

test('V9.1 10 opens across 10 separate receipts, user fee remains 0.06',async t=>{
  const api=await setup(t);
  const {orderId}=await api.buy(10);
  for (let number=10;number>0;number--) {
    await api.open([{orderId,number}],'one-open-'+number);
    await api.deliverBoxes();
    const receipt=await api.delivery(orderId);
    assert.equal(receipt.sealedCount,number-1);
    assert.equal(receipt.deliveryFeeNano,'60000000');
    assert.equal(receipt.payTonNano,'19960000000');
    report(api,number-1,String(BigInt(number-1)*2500000000000n));
  }
  assert.equal((await api.DB.prepare("SELECT COUNT(*) n FROM presale_payouts WHERE status='CONFIRMED'").first()).n,10);
  assert.equal(api.draws(),10);
});

// Both historical test cases use the same frozen 2500 A9 draw per serial.
async function priorBatch(DB,items,key) {
  const order=await DB.prepare('SELECT wallet_key,tg_user_id,wallet_address FROM presale_orders LIMIT 1').first();
  const id='box_'+createHash('sha256').update(JSON.stringify(
    ['box-open-v1','mainnet',order.wallet_key,String(order.tg_user_id),key])).digest('hex').slice(0,32);
  const query=await derivePayoutQueryId({orderId:id});
  items.sort((a,b)=>a.orderId.localeCompare(b.orderId)||a.number-b.number);
  const now=Math.floor(Date.now()/1000);
  await DB.batch([
    DB.prepare(`INSERT INTO presale_box_openings (opening_id,wallet_key,account_id,network,items_json,created_at)
      VALUES(?,?,?,'mainnet',?,?)`).bind(id,order.wallet_key,order.tg_user_id,JSON.stringify(items),now),
    DB.prepare('UPDATE presale_box_items SET opening_id=? WHERE opening_id IS NULL').bind(id),
    DB.prepare(`INSERT INTO presale_payouts (payout_id,order_id,kind,recipient,amount,query_id,status,created_at,updated_at)
      VALUES(?,?,'A9',?,?,?,'PENDING',?,?)`).bind('a9:'+id,id,order.wallet_address,String(BigInt(items.length)*2500000000000n),query,now,now),
  ]);
  return id;
}

test('V9.9 rejects a new cross-order request but replays and settles a pre-upgrade batch exactly once',async t=>{
  const api=await setup(t);
  await api.buy(2);
  await api.buy(3,'box-second-batch');
  const items=(await api.list()).map(({orderId,number})=>({orderId,number}));
  assert.equal(items.length,5);
  await assert.rejects(api.open(items),{code:'INVALID_BOX_SELECTION',status:400});
  assert.equal((await api.list()).filter(b=>b.status==='SEALED').length,5);

  // Simulate an already accepted V9.8 request at the cutover. Its original
  // idempotency key, digest and sorted snapshot remain binding on retry.
  const {DB}=api;
  const key='prior-open-001';
  const id=await priorBatch(DB,items,key);
  const opened=await api.open(items,key);
  assert.equal(opened.openingId,id);
  assert.equal(opened.boxes.length,5);
  assert.deepEqual(await api.open([...items].reverse(),key),opened);
  await assert.rejects(api.open([items[0]],key),{code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(api.open(items,'other-open-002'),{code:'INVALID_BOX_SELECTION'});
  await assert.rejects(api.open([items[0]],'other-open-003'),{code:'BOX_ALREADY_OPENED'});
  report(api,1,'12500000000000');
  await api.deliverBoxes();
  report(api,0,'0');
  assert.equal((await api.DB.prepare("SELECT COUNT(*) n FROM presale_orders WHERE status='COMPLETED'").first()).n,2);
  assert.ok((await api.open(items,key)).boxes.every(b=>b.status==='DELIVERED'));
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_payouts').first()).n,1);
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM quest_cards').first()).n,15);
});

import {readVaultActivity} from '../src/vault-activity.mjs';

test('V9.2 ledger attributes partial and combined opening receipts exactly once, with account and network isolation',async t=>{
  const {DB,buy,open,deliverBoxes}=await setup(t);
  const a=await buy(2,'ledger-order-1'),b=await buy(2,'ledger-order-2');
  const {walletKey,accountId}=await DB.prepare('SELECT wallet_key walletKey,tg_user_id accountId FROM presale_orders WHERE order_id=?').bind(a.orderId).first();
  const page=async (opts={})=>(await readVaultActivity(DB,{walletKey,accountId,network:'mainnet',category:'chest',ledger:true,...opts})).items;
  const inspect=async order=>(await page()).find(i=>i.detail.orderId===order.orderId);
  const first=[{orderId:a.orderId,number:1}];
  const check=async (order,raw,n)=>{
    const item=await inspect(order);
    assert.deepEqual(item.flows.filter(f=>f.asset==='A9'),n?[{asset:'A9',direction:'in',raw}]:[]);
    assert.equal(item.detail.boxReceipts?.length??0,n);
    if(n)assert.equal(String(item.detail.boxReceipts.reduce((s,r)=>s+BigInt(r.raw),0n)),raw);
  };
  await check(a,null,0);
  assert(!JSON.stringify(await page()).includes('2500000000000'));
  await open(first,'ledger-open-1');
  await check(a,null,0);
  await deliverBoxes();
  await check(a,'2500000000000',1);
  const next=[{orderId:a.orderId,number:2},{orderId:b.orderId,number:1},{orderId:b.orderId,number:2}];
  await assert.rejects(open(next,'ledger-open-2'),{code:'INVALID_BOX_SELECTION',status:400});
  const previous=await priorBatch(DB,next,'ledger-open-2');
  const reply=await open(next,'ledger-open-2');
  assert.equal(reply.openingId,previous);
  await deliverBoxes();
  await open(next,'ledger-open-2');
  await check(a,'5000000000000',2);
  await check(b,'5000000000000',1);
  assert.equal((await inspect(a)).detail.cardCount,6);
  for(const ledger of [false,true]){
    assert.equal((await page({ledger})).length,2);
    assert.equal((await page({ledger,accountId:'another'})).length,0);
    assert.equal((await page({ledger,network:null})).length,0);
    assert.equal((await page({ledger,network:'testnet'})).length,0);
  }
  assert.equal((await page({accountId:'another'})).length,0);
  assert.equal((await page({network:'testnet'})).length,0);
  await DB.prepare("UPDATE presale_payouts SET amount='1' WHERE order_id=?").bind(reply.openingId).run();
  await check(a,'2500000000000',1);
  await check(b,null,0);
});
