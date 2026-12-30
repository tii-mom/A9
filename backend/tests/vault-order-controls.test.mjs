import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {privateClient, friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import {createSqliteD1, FRESH_SCHEMA} from './helpers/test-env.mjs';
import {D1PresaleStore} from '../src/d1-growth-store.mjs';
import {PresaleHotWalletEngine} from '../src/presale-hotwallet.mjs';
import {PresalePayoutRunner} from '../src/presale-runner.mjs';

const indexes = readFileSync(new URL('../db/drafts/vault-order-indexes.sql', import.meta.url), 'utf8')
  .replace(/^--.*$/gm, '').trim().split(';').filter(s => s.trim());
const install = db => db.batch(indexes.map(sql => db.prepare(sql)));
const origin = 'https://a9.lat';
const skuId = 'chest_silver';

async function fixture(t, direct = false, workerd = false) {
  const api = await guardedCheckout(t, workerd, !direct);
  const {wallet, DB} = api;
  await install(DB);
  const client = privateClient({surface:'web', origin, request:api.transport(origin)});
  t.after(()=>client.clear());
  await client.login(api.connect(origin));
  const data = {walletAddress:wallet, skuId, openMode:'INSTANT'};
  const order = await client.post('/api/presale/'+(direct?'direct-intent':'intent'),data,'original-001');
  const list = async()=>(await client.get('/api/presale/orders/'+encodeURIComponent(wallet)))[0];
  const check = ()=>client.get('/api/presale/delivery/'+order.orderId+'?actions=1');
  const sign = ()=>client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:order.orderId,
    ...(direct?{startProof:order.startProof}:{}),
    transaction:buildV15PresaleTx({payTo:direct?friendlyWallet(order.payTo):order.payTo,
      tonNano:order.payTonNano,memo:order.memo,network:'mainnet',expiresAt:order.expiresAt})});
  const cancel = ()=>client.post('/api/presale/orders/'+order.orderId+'/cancel',{walletAddress:wallet});
  return {...api, order, list, check, sign, cancel};
}

for (const direct of [false,true]) {
  test('vault · eligibility and payment intent survive reload, direct='+direct,async t=>{
    const a=await fixture(t,direct);
    const initial=await a.list();
    assert.equal(initial.canCancel,true);
    assert.equal(initial.paymentAvailable,!direct);
    assert.equal(initial.actionReason,direct?'DIRECT':'READY');
    assert.equal(Object.hasOwn(initial,'startProof'),false);
    assert.ok(initial.serverNow>=a.order.createdAt && initial.serverNow<a.order.expiresAt);
    assert.equal((await a.check()).paymentAvailable,!direct);
    a.env.A9_WEB_CHECKOUT_APPROVED='0';
    assert.equal((await a.list()).paymentAvailable,false);
    a.env.A9_WEB_CHECKOUT_APPROVED='1';
    await a.sign();
    const pending=await a.list();
    assert.equal(pending.canCancel,false);
    assert.equal(pending.paymentAvailable,false);
    assert.equal(pending.actionReason,'CHECKING');
    assert.equal((await a.check()).paymentAvailable,false);
    await assert.rejects(a.cancel(),/ORDER_NOT_CANCELLABLE/);
    await assert.rejects(a.sign());
    const row=await a.DB.prepare('SELECT count(*) AS n FROM wallet_payment_intents').first();
    assert.equal(row.n,1);
  });

  test('vault · atomic sign/cancel race in workerd, direct='+direct,async t=>{
    const a=await fixture(t,direct,true);
    const [paid,closed]=await Promise.allSettled([a.sign(),a.cancel()]);
    assert.notEqual(paid.status,closed.status);
    const row=await a.DB.prepare(`SELECT status,
       (SELECT COUNT(*) FROM wallet_payment_intents) AS n FROM presale_orders WHERE order_id=?`)
      .bind(a.order.orderId).first();
    assert.deepEqual([row.status,row.n],paid.status==='fulfilled'?['PENDING_PAYMENT',1]:['EXPIRED',0]);
    await assert.rejects(a.cancel(),/ORDER_NOT_CANCELLABLE/);
    await assert.rejects(a.sign());
  });
}

test('vault · direct authorization alone denies cancellation even without the wallet review row',async t=>{
  const a=await fixture(t,true);
  await a.DB.prepare('INSERT INTO direct_authorizations(order_id,valid_until,payload_hash) VALUES(?,?,?)')
    .bind(a.order.orderId,a.order.expiresAt,'91'.repeat(32)).run();
  assert.equal((await a.list()).canCancel,false);
  assert.equal((await a.check()).paymentAvailable,false);
  await assert.rejects(a.cancel(),/ORDER_NOT_CANCELLABLE/);
  assert.equal((await a.list()).status,'PENDING_PAYMENT');
});

const hot='0:'+'91'.repeat(32), wallet='0:'+'84'.repeat(32);
const options={open:true,hotWalletAddress:hot};
const create=(e,sec=1000,buyer=wallet)=>e.createOrderIntent(buyer,null,sec,{skuId});
const controls=nowSec=>({nowSec,allowPay:true,walletKey:wallet});
for(const type of ['memory','sqlite']) {
  const make=()=>type==='memory'?new PresaleHotWalletEngine(options):
    new D1PresaleStore({...options,db:createSqliteD1(FRESH_SCHEMA)});
  test('vault · '+type+' expiry waits for a complete scan after cutoff and cancellation touches only this order',async()=>{
    const e=make();
    const o=await create(e);
    const list=async at=>(await e.listOrders(wallet,controls(at))).find(row=>row.orderId===o.orderId);
    assert.equal((await list(o.expiresAt-30)).paymentAvailable,false);
    assert.equal((await list(o.expiresAt)).canCancel,false);
    assert.equal((await list(o.expiresAt)).actionReason,'EXPIRED');
    await assert.rejects(e.cancelUnpaidOrder(wallet,o.orderId,o.expiresAt,{live:true}),{code:'ORDER_NOT_CANCELLABLE'});
    const later=await create(e,o.expiresAt+1);
    await e.cancelUnpaidOrder(wallet,later.orderId,o.expiresAt+2);
    assert.equal((await e.getOrder(o.orderId)).status,'PENDING_PAYMENT');
    assert.equal((await e.getOrderReservation(o.orderId)).status,'ACTIVE');
    let clock=0,failed=true;
    const runner=new PresalePayoutRunner({engine:e,execute:true,clockMs:()=>clock,
      a9Broadcaster:()=>assert.fail('unexpected send'),logger:{log(){},error(){}},
      tonCenter:{fetchInboundTransfers:async()=>{clock+=9000;if(failed)throw Error('offline');return [];}}});
    assert.equal((await runner.tick(o.expiresAt+1)).reconcileOnly,true);
    assert.equal((await e.getOrder(o.orderId)).status,'PENDING_PAYMENT');
    failed=false;
    await runner.tick(o.expiresAt-2);
    assert.equal((await e.getOrder(o.orderId)).status,'PENDING_PAYMENT');
    await runner.tick(o.expiresAt+12);
    assert.equal((await e.getOrder(o.orderId)).status,'EXPIRED');
    assert.equal((await e.getOrderReservation(o.orderId)).status,'RELEASED');
  });
  test('vault · '+type+' delayed on-time payment cannot be cancelled or silently closed',async()=>{
    const e=make(), o=await create(e);
    const result=await e.ingestInbound({txHash:'09'.repeat(32),memo:o.memo,from:wallet,to:hot,
      valueNano:o.payTonNano,utime:o.expiresAt-1,finality:'finalized'},o.expiresAt+1,{requireIndexedTime:true});
    assert.equal(result.reason,'on_time_payment_seen_after_expiry');
    await e.releaseExpiredOrRefundedReservations(o.expiresAt+10);
    assert.equal((await e.getOrder(o.orderId)).status,'PENDING_PAYMENT');
    await assert.rejects(e.cancelUnpaidOrder(wallet,o.orderId,o.expiresAt+10),{code:'ORDER_NOT_CANCELLABLE'});
    assert.equal((await e.repo.listOpenPayouts()).length,0);
  });
}

test('vault · pending controls use one bounded indexed query, reject memo-only evidence and other wallets',async t=>{
  const db=createSqliteD1(FRESH_SCHEMA), e=new D1PresaleStore({...options,db});
  const first=await create(e), other=await create(e,1001);
  await db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,memo,decision,created_at)
     VALUES('unknown','1',?,'ANOMALY',1002)`).bind(first.memo).run();
  const list=()=>e.listOrders(wallet,controls(1003));
  assert.ok((await list()).every(o=>!o.canCancel && !o.paymentAvailable),'missing indexes do not enable controls');
  await install(db);
  const prepare=db.prepare.bind(db), probes=[];
  t.mock.method(db,'prepare',sql=>{
    const q=prepare(sql);
    if(sql.includes('INDEXED BY idx_vault_'))probes.push(q);
    return q;
  });
  const rows=await list();
  assert.equal(rows.find(o=>o.orderId===other.orderId).canCancel,true);
  assert.equal(rows.find(o=>o.orderId===first.orderId).canCancel,false);
  assert.equal(probes.length,1);
  const [probe]=probes;
  const plan=(await prepare('EXPLAIN QUERY PLAN '+probe._sql).bind(...probe._args()).all()).results.map(r=>r.detail);
  assert.ok(plan.some(line=>line.startsWith('SEARCH o USING') && line.includes('(order_id=?)')),plan.join(' | '));
  assert.ok(!plan.some(line=>/SCAN (o|presale_|wallet_payment_intents)/.test(line)));
  for(const name of ['inbound_order','inbound_memo','payout_order'])assert.ok(plan.some(line=>line.includes('idx_vault_'+name)));
  t.diagnostic(plan.join(' | '));
  await assert.rejects(e.cancelUnpaidOrder(hot,first.orderId,1003),{code:'ORDER_NOT_FOUND'});
  await assert.rejects(e.cancelUnpaidOrder(wallet,first.orderId,1003),{code:'ORDER_NOT_CANCELLABLE'});
  await e.cancelUnpaidOrder(wallet,other.orderId,1003);
  await assert.rejects(e.cancelUnpaidOrder(wallet,other.orderId,1003),{code:'ORDER_NOT_CANCELLABLE'});
});
