// Isolated legacy ledger, no production transport. Exercise the real conditional
// INSERT (including signing review) as well as the normalized snapshot fence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
import * as guard from '../src/ordinary-checkout-guard.mjs';
import * as presale from '../src/presale-hotwallet.mjs';
const debit='ab'.repeat(32),credit='de'.repeat(32),payment='bc'.repeat(32);
const base64=hex=>Buffer.from(hex,'hex').toString('base64');
const origin='https://a9.lat';

async function history(t) {
  const a=await isolatedCheckout(t);
  const {DB,wallet,env}=a;
  const sale=env.A9_TEAM_WALLET_ADDRESS;
  env.A9_TEAM_WALLET_ADDRESS=friendlyWallet(sale);
  env.A9_DIRECT_V1='0';
  env.A9_ORDINARY_ORDER_GUARD='0';
  const client=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>client.clear());await client.login(a.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const create=k=>client.post('/api/presale/intent',body,k);
  const sign=o=>client.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:o.orderId,
    transaction:buildV15PresaleTx({payTo:o.payTo,tonNano:o.payTonNano,memo:o.memo,network:'mainnet',expiresAt:o.expiresAt})});
  const first=await create('ordinary-old-a');
  await sign(first);
  await a.settle(first);
  await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1 WHERE runner_id<>'isolated'").run();
  // Reproduce transport spellings. Preserve exact PK/FK and quote bytes.
  const hash=base64(payment);
  await DB.prepare('UPDATE presale_orders SET inbound_tx_hash=?').bind(hash).run();
  await DB.prepare('UPDATE presale_payouts SET inbound_tx_hash=?').bind(hash).run();
  await DB.prepare('UPDATE presale_inbound_txs SET tx_hash=?,sender=?,to_address=?').bind(hash,wallet.toUpperCase(),sale.toUpperCase()).run();
  env.A9_ORDINARY_ORDER_GUARD='1';
  return {DB,sale,env,wallet,create,sign,first,body,hash};
}
test('ordinary old standard Base64 payment, uppercase raw sender, friendly quote: repeat and sign once',async t=>{
  const {create,sign,DB,first}=await history(t);
  const read=()=>DB.prepare('SELECT * FROM presale_orders WHERE order_id=?').bind(first.orderId).first();
  const before=await read();
  const second=await create('ordinary-new-001');
  assert.notEqual(second.orderId,first.orderId);
  await sign(second);
  await assert.rejects(sign(second));
  await assert.rejects(create('ordinary-new-002'),{code:'DIRECT_ORDER_UNRESOLVED'});
  assert.equal((await DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,2);
  assert.deepEqual(await read(),before);
});

test('ordinary mixed hash identities and friendly targets stay exact across encoding changes',async t=>{
  const {wallet,sale,hash}=await history(t);
  const entry={walletKey:wallet,sender:wallet.toUpperCase(),destination:sale.toUpperCase(),recipient:wallet,
    payTo:friendlyWallet(sale),reviewedTarget:sale,inbound:hash,payout:debit,receipt:credit,completed:true};
  const check=patch=>presale.ordinarySettlementIdentity({...entry,...patch});
  assert.equal(check({}),true);
  assert.equal(check({inbound:Buffer.from(payment,'hex').toString('base64url')}),true);
  assert.equal(check({payout:base64(debit),receipt:credit.toUpperCase()}),true);
  for(const patch of [
    {inbound:base64(debit)},{inbound:credit},{receipt:base64(payment)},{receipt:base64(debit)},
    {payout:credit.toUpperCase()},{payout:payment},{sender:sale},{recipient:sale},{destination:wallet},
    {payTo:wallet},{reviewedTarget:wallet},{refundTo:sale},{payTo:friendlyWallet(sale).slice(0,47)+'!'},
    {inbound:hash.slice(0,42)+'B='},{inbound:' '+hash},{inbound:hash+'='},{receipt:' '},{completed:false},
  ])assert.equal(check(patch),false);
  assert.equal(check({completed:false,payout:base64(credit),refundTo:wallet.toUpperCase()}),true);
});

test('ordinary stored aliases cannot widen the fence after an intervening change',async t=>{
  const {wallet,DB}=await history(t);
  const run=text=>DB.prepare(text).run();
  const state=reviewOrderId=>guard.ordinaryCheckoutConflict(DB,{walletKey:wallet,skuId:'chest_silver',reviewOrderId});
  const blocked=async({sql,args})=>Boolean(await DB.prepare(sql).bind(...args).first());
  for (const review of [undefined,'other-order']) {
    const saved=await state(review);
    assert.equal(await blocked(saved),false);
    for(const bad of [
      "UPDATE presale_inbound_txs SET sender='other'",
      "UPDATE presale_inbound_txs SET to_address=sender",
      "UPDATE presale_inbound_txs SET sender=lower(sender)",
      "UPDATE presale_payouts SET tx_hash=(SELECT payout_tx_hash FROM presale_orders)",
      "UPDATE presale_payouts SET amount='3'",
      "UPDATE presale_payouts SET tx_hash=upper(tx_hash)",
      "UPDATE presale_payouts SET tx_hash=(SELECT inbound_tx_hash FROM presale_orders)",
      "UPDATE presale_payouts SET ambiguous=1",
      "UPDATE presale_payouts SET recipient='different'",
      "UPDATE presale_orders SET payout_tx_hash=upper(payout_tx_hash)",
      "UPDATE wallet_payment_intents SET target_address=wallet_key",
      "UPDATE presale_orders SET status='PAYOUT_SENT'",
      "DELETE FROM presale_inbound_txs",
    ]) {
      await run('SAVEPOINT concurrent_edit');
      try {
        await run(bad);
        assert.equal(await blocked(saved),true,bad);
        const isEquivalent=/=lower\(|=upper\(/.test(bad);
        assert.equal(await blocked(await state(review)),!isEquivalent,bad);
      } finally {
        await run('ROLLBACK TO concurrent_edit');await run('RELEASE concurrent_edit');
      }
    }
  }
});
test('ordinary normalized old purchase does not allow two simultaneous new purchase keys',async t=>{
  const {create,DB}=await history(t);
  const pair=await Promise.allSettled([create('race-retry-01'),create('race-retry-02')]);
  assert.equal(pair.filter(o=>o.status==='fulfilled').length,1);
  assert.equal(pair.find(o=>o.status==='rejected').reason.code,'DIRECT_ORDER_UNRESOLVED');
  assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,2);
});

test('legacy address spellings and stale owner fields cannot hide an existing reviewed order',async t=>{
  const a=await isolatedCheckout(t),{DB,wallet,env}=a;
  env.A9_DIRECT_V1='0';env.A9_ORDINARY_ORDER_GUARD='0';
  const c=privateClient({surface:'web',origin,request:a.transport(origin)});
  t.after(()=>c.clear());await c.login(a.connect(origin));
  const create=k=>c.post('/api/presale/intent',{walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'},k);
  const first=await create('initial-silver');
  await c.post('/api/wallet/signing-review',{action:'presale',queryId:'0',refId:first.orderId,
    transaction:buildV15PresaleTx({payTo:first.payTo,tonNano:first.payTonNano,memo:first.memo,network:'mainnet',expiresAt:first.expiresAt})});
  env.A9_ORDINARY_ORDER_GUARD='1';
  const uppercase=wallet.toUpperCase(),f=friendlyWallet(wallet),other='0:'+'12'.repeat(32);
  const forms=[[wallet,wallet],[uppercase,uppercase],[null,wallet],[null,uppercase],[null,f],
    [null,f.replace(/-/g,'+').replace(/_/g,'/')],[other,other]];
  for(const [i,form] of forms.entries()){
    await DB.prepare("UPDATE presale_orders SET wallet_key=?,wallet_address=?").bind(...form).run();
    await assert.rejects(create('attempt-key-'+i),{code:'DIRECT_ORDER_UNRESOLVED'});
    assert.equal((await DB.prepare('SELECT count(*) n FROM wallet_payment_intents').first()).n,1);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,1);
  }
});
