import {normalizeFixture} from './helpers/direct-preflight.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';

test('before cutover ordinary Web and Mini remain independent with both guards disabled',async t=>{
  const api=await guardedCheckout(t,true);
  api.env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
  api.env.A9_DIRECT_V1='0';
  const clients=[];
  for(const [surface,origin] of [['web','https://a9.lat'],['mini','https://app.a9.lat']]){
    const c=privateClient({surface,origin,request:api.transport(origin)});
    t.after(()=>c.clear());
    await c.login(api.connect(origin));
    clients.push(c);
  }
  const body={walletAddress:api.wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const old='/api/presale/intent',direct='/api/presale/direct-intent';
  await assert.rejects(clients[1].post(direct,body,'mini-direct'),/CHECKOUT_CHANNEL_CLOSED/);
  const orders=await Promise.all(clients.map((c,i)=>c.post(old,body,'ordinary-'+i)));
  assert.notEqual(orders[0].orderId,orders[1].orderId);
  api.env.A9_DIRECT_V1='1';
  await assert.rejects(clients[0].post(direct,body,'direct-03'),/DIRECT_ORDER_UNRESOLVED/);
});

test('legacy NULL and mismatched rows isolate only implicated addresses',async t=>{
  const api=await guardedCheckout(t);
  const origin='https://a9.lat',c=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>c.clear());
  await c.login(api.connect(origin));
  const body={walletAddress:api.wallet,skuId:'chest_silver',openMode:'INSTANT'};
  const o=await c.post('/api/presale/intent',body,'historical');
  const change=(key,address)=>api.DB.prepare('UPDATE presale_orders SET wallet_key=?,wallet_address=? WHERE order_id=?').bind(key,address,o.orderId).run();
  const post=()=>c.post('/api/presale/direct-intent',body,'fresh-001');
  const other='0:'+'8'.repeat(64);
  await change(null,friendlyWallet(api.wallet));
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  await change(other,friendlyWallet(api.wallet));
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  await assert.rejects(normalizeFixture(api.DB),/UNVERIFIED_HISTORY/);
  await change(null,'invalid');
  await assert.rejects(normalizeFixture(api.DB),/UNVERIFIED_HISTORY/);
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  await change(null,friendlyWallet(other));
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  await assert.rejects(normalizeFixture(api.DB),/UNVERIFIED_HISTORY/);
  await change(null,friendlyWallet(api.wallet));
  await normalizeFixture(api.DB);
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  assert.equal((await api.DB.prepare('SELECT wallet_key FROM presale_orders').first()).wallet_key,api.wallet);
});

for(const mode of ['direct','legacy','cross-key'])test('Miniflare D1 two independent sessions '+mode,async t=>{
  const api=await guardedCheckout(t,true);
  const origin='https://a9.lat';
  const clients=[];
  for(let i=0;i<2;i++){
    const c=privateClient({surface:'web',origin,request:api.transport(origin)});
    t.after(()=>c.clear());
    await c.login(api.connect(origin));
    clients.push(c);
  }
  const body={walletAddress:api.wallet,skuId:'chest_bronze',openMode:'INSTANT'};
  const direct='/api/presale/direct-intent';
  const result=await Promise.allSettled([clients[0].post(direct,body,'first-key'),
    clients[1].post(mode==='direct'?direct:'/api/presale/intent',body,mode==='cross-key'?'first-key':'second-key')]);
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(result.find(r=>r.status==='rejected').reason.code,'DIRECT_ORDER_UNRESOLVED');
  const {DB}=api;
  const row=await DB.prepare('SELECT order_id,direct_entry FROM presale_orders').first();
  const winner=result.findIndex(r=>r.status==='fulfilled');
  assert.equal(row.order_id,result[winner].value.orderId);
  assert.equal(row.direct_entry,Number(mode==='direct' || winner===0));
  assert.equal(result[winner].value.paymentAction,row.direct_entry?'START':undefined);
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,1);
  assert.equal((await DB.prepare('SELECT COUNT(*) n FROM presale_order_reservations').first()).n,1);
  if(row.direct_entry){
    const retry=await clients[1-winner].post(direct,body,winner===0?'first-key':'second-key');
    assert.equal(retry.paymentAction,'RECOVER');
    assert.equal(retry.startProof,undefined);
  }
});

test('old writer inserts NULL with friendly alias after preflight, and cannot bypass an active direct order',async t=>{
  const api=await guardedCheckout(t,true);
  const {DB,wallet}=api;
  const origin='https://a9.lat',c=privateClient({surface:'web',origin,request:api.transport(origin)});
  t.after(()=>c.clear());
  await c.login(api.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_bronze',openMode:'INSTANT'};
  const post=()=>c.post('/api/presale/direct-intent',body,'late-old-01');
  const old=(id,address)=>DB.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES (?,?,'1','1',?,'EXPIRED',unixepoch(),unixepoch())`).bind(id,address,'buy:'+id).run();
  await normalizeFixture(DB);
  await old('1'.repeat(32),friendlyWallet('0:'+'9'.repeat(64)));
  await assert.rejects(post(),/DIRECT_ORDER_UNRESOLVED/);
  await assert.rejects(normalizeFixture(DB),/UNVERIFIED_HISTORY/);
  assert.ok((await c.post('/api/presale/intent',body,'ordinary-02')).orderId);
});

test('unrelated verified historical alias permits direct and fences old NULL writes',async t=>{
  const {DB,wallet,connect,transport}=await guardedCheckout(t,true);
  const origin='https://a9.lat',c=privateClient({surface:'web',origin,request:transport(origin)});
  t.after(()=>c.clear());
  await c.login(connect(origin));
  const body={walletAddress:wallet,skuId:'chest_bronze',openMode:'INSTANT'};
  const other='0:'+'9'.repeat(64);
  const old=(id,address)=>DB.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,expires_at,sku_id,open_mode,checkout_quote_json)
    VALUES (?,?,'1','1',?,'EXPIRED',1,1,2,'chest_bronze','INSTANT',?)`).bind(id,address,'buy:'+id,JSON.stringify({
      version:2,chestRewardVersion:'fixed-2x-v1',policy:'return-gas-minimum-v1',network:'mainnet',
      walletKey:other,orderId:id,skuId:'chest_bronze',openMode:'INSTANT',baseA9Raw:'1',memo:'buy:'+id,
      createdAt:1,expiresAt:2,principalNano:'1',payTo:'0:'+'4'.repeat(64),jettonMasterAddress:null,
      deliveryFeeNano:'0',payTonNano:'1',refundFeeNano:'0',userFaultFeeNano:null})).run();
  await old('1'.repeat(32),friendlyWallet(other));
  await normalizeFixture(DB);
  assert.equal((await c.post('/api/presale/direct-intent',body,'fresh-002')).paymentAction,'START');
  await assert.rejects(old('2'.repeat(32),friendlyWallet(wallet)),/DIRECT_ORDER_UNRESOLVED/);
});
