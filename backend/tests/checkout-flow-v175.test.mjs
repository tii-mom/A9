import test from 'node:test';
import assert from 'node:assert/strict';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {privateClient,reviewAndSend} from '../../packages/pulse/transactions/client.js';
import {reviewOrder,ordersPath,verifyOrder} from '../../packages/pulse/transactions/checkout.js';
import {loadPublicData} from '../../packages/pulse/js/public-data.js';

for (const [tier,expectedCards] of Object.entries({bronze:3,silver:7,gold:8,platinum:11,diamond:12,legendary:25}))
test(tier+' Pulse → E1 Worker → same D1 → isolated delivery → cards and reconciliation, both session transports', async t=>{
  const api=await isolatedCheckout(t);
  const {wallet,account,env,DB}=api;
  const web='https://a9.lat', app='https://app.a9.lat';
  const request=api.transport(web);
  const client=privateClient({surface:'web',origin:web,request});
  const mini=privateClient({surface:'mini',origin:app,request:api.transport(app)});
  t.after(()=>{client.clear();mini.clear();});
  await client.login(api.connect(web));
  await mini.login(api.connect(app));
  const input={walletAddress:wallet,skuId:'chest_'+tier,openMode:'INSTANT'};
  const create=c=>c.post('/api/presale/intent',input,'offline-web-unique-1');
  await assert.rejects(create(mini),/CHECKOUT_CHANNEL_CLOSED/);
  await assert.rejects(mini.post('/api/wallet/signing-review',{action:'stake'}),/CHECKOUT_CHANNEL_CLOSED/);
  await assert.rejects(mini.post('/api/cards/stake-intent',{}),/CHECKOUT_CHANNEL_CLOSED/);
  for (const action of ['presale','card_fuse','official_cap','card_market'])
    await assert.rejects(mini.post('/api/wallet/signing-review',{action}),/CHECKOUT_CHANNEL_CLOSED/);
  const existingClaim=async surface=>{
    try { await surface.post('/api/wallet/signing-review',{action:'claim'}); }
    catch(error) {
      assert.notEqual(error.code,'CHECKOUT_CHANNEL_CLOSED');
      return error.code;
    }
    assert.fail('an incomplete claim fixture must fail signing validation');
  };
  await existingClaim(mini);
  await DB.prepare(`INSERT INTO presale_inbound_txs(tx_hash,value_nano,decision,created_at)
    VALUES('pending-review','1','ANOMALY',unixepoch())`).run();
  await assert.rejects(client.post('/api/cards/stake-intent',{}),/RECONCILIATION_REQUIRED/);
  await assert.rejects(client.post('/api/wallet/signing-review',{action:'stake'}),/RECONCILIATION_REQUIRED/);
  await DB.prepare("DELETE FROM presale_inbound_txs WHERE tx_hash='pending-review'").run();
  env.A9_WEB_CHECKOUT_APPROVED='0';
  await assert.rejects(create(client),/CHECKOUT_CHANNEL_CLOSED/);
  await assert.rejects(client.post('/api/cards/stake-intent',{}),/CHECKOUT_CHANNEL_CLOSED/);
  await assert.rejects(client.post('/api/cards/stake-intent/qsi_000000000001/signing-prepare',{}),/CHECKOUT_CHANNEL_CLOSED/);
  await assert.rejects(client.post('/api/wallet/signing-review',{action:'stake'}),/CHECKOUT_CHANNEL_CLOSED/);
  await existingClaim(client);
  env.A9_WEB_CHECKOUT_APPROVED='1';
  t.mock.method(globalThis,'fetch',request);
  const {config,skus}=await loadPublicData({expectedNetwork:'mainnet'});
  const sku=skus.find(s=>s.skuId===input.skuId);
  const order=await create(client);
  assert.equal((await create(client)).orderId,order.orderId);
  for (const tamper of [{memo:'other'},{walletAddress:'0:'+'f'.repeat(64)},{checkoutQuoteVersion:1},{payTonNano:'1'},{paymentAvailable:false}])
    assert.throws(()=>verifyOrder({...order,...tamper},sku,config,wallet));
  const draft=reviewOrder({order,client,wallet,t:(_,en)=>en,sku,config});
  const intent=await draft.prepare();
  let sent=0;
  const args={client,wallet,current:()=>account,intent,send:async tx=>{
    assert.equal(tx.messages[0].amount,String(sku.totalPayNano));
    assert.equal(tx.from,wallet);
    assert.equal(tx.network,'-239');
    sent++;return {boc:'isolated'};
  }};
  await assert.rejects(reviewAndSend({...args,current:()=>({...account,chain:'-3'})}),/SESSION_CHANGED/);
  await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=1").run();
  await assert.rejects(reviewAndSend(args),/PAYOUT_RUNNER_OFFLINE/);
  await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=unixepoch('now')").run();
  await reviewAndSend(args);
  assert.equal(await draft.after(),'Awaiting payment · Check any prior submission first');
  await assert.rejects(reviewAndSend(args),/SIGNING_ORDER_RECHECK_REQUIRED/);
  assert.equal(sent,1);
  await api.settle(order);
  assert.match(await draft.after(),/Cards issued/);
  const [done]=await mini.get(ordersPath(wallet));
  assert.equal(done.cardDeliveryStatus,'DONE');
  const path='/api/presale/delivery/'+order.orderId;
  const single=await mini.get(path);
  assert.equal(single.payoutTxHash,done.payoutTxHash);
  assert.equal(single.issuedCards.length,expectedCards);
  assert.equal((await request(path,{credentials:'include'})).headers.get('cache-control'),'no-store');
  assert.equal((await mini.get('/api/cards/mine')).cards.length,expectedCards);
  await client.logout();await mini.logout();
  await assert.rejects(mini.get('/api/me'),/AUTH_REQUIRED/);
});

test('Telegram GRAM checkout stays closed by default and uses only the approved Bearer channel', async t=>{
  const api=await isolatedCheckout(t);
  const {env,DB}=api;
  const app='https://app.a9.lat',apiRequest=api.transport(app);
  const mini=privateClient({surface:'mini',origin:app,request:apiRequest});
  t.after(()=>mini.clear());
  await mini.login(api.connect(app));
  const input={walletAddress:api.wallet,skuId:'chest_bronze',openMode:'INSTANT'};
  await assert.rejects(mini.post('/api/presale/intent',input,'telegram-bronze-1'),/CHECKOUT_CHANNEL_CLOSED/);
  env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED='1';
  await assert.rejects(mini.post('/api/wallet/signing-review',{action:'claim'}),error=>{
    assert.notEqual(error.code,'CHECKOUT_CHANNEL_CLOSED');
    return true;
  });
  t.mock.method(globalThis,'fetch',api.transport('https://a9.lat'));
  const {config,skus}=await loadPublicData({expectedNetwork:'mainnet'});
  assert.equal(config.checkoutChannels.web,true);
  assert.equal(config.checkoutChannels.mini,true);
  const sku=skus.find(item=>item.skuId===input.skuId);
  const order=await mini.post('/api/presale/intent',input,'telegram-bronze-1');
  assert.equal((await mini.post('/api/presale/intent',input,'telegram-bronze-1')).orderId,order.orderId);
  const draft=reviewOrder({order,sku,client:mini,wallet:api.wallet,t:(_,en)=>en,config,channel:'mini'});
  const intent=await draft.prepare();
  let sent=0;
  await reviewAndSend({client:mini,wallet:api.wallet,current:()=>api.account,intent,send:async tx=>{
    assert.equal(tx.from,api.wallet);assert.equal(tx.network,'-239');
    assert.equal(tx.messages[0].amount,String(sku.totalPayNano));sent++;return {boc:'isolated-gram'};
  }});
  assert.equal(sent,1);
  assert.equal(await draft.after(),'Awaiting payment · Check any prior submission first');
  await api.settle(order);
  assert.match(await draft.after(),/Cards issued/);
  assert.equal((await mini.get('/api/cards/mine')).cards.length,3);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM presale_inbound_txs').first()).n,1);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM presale_payouts').first()).n,1);
});

test('newer degraded live heartbeat from another runner overrides an older healthy runner', async t=>{
  const api=await isolatedCheckout(t);
  const {env,DB}=api;
  const web='https://a9.lat';
  const client=privateClient({surface:'web',origin:web,request:api.transport(web)});
  t.after(()=>client.clear());
  await client.login(api.connect(web));
  const prior=await DB.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='isolated'").first();
  const meta=JSON.parse(prior.meta_json);
  const nowSec=Math.floor(Date.now()/1000);
  await DB.prepare("UPDATE runner_heartbeats SET last_seen_at=? WHERE runner_id='isolated'")
    .bind(nowSec-10).run();
  await DB.prepare('INSERT INTO runner_heartbeats(runner_id,role,network,last_seen_at,meta_json) VALUES(?,?,?,?,?)')
    .bind('degraded-new','payout_daemon','mainnet',nowSec,JSON.stringify({...meta,status:'degraded'})).run();
  await assert.rejects(client.post('/api/presale/intent',{
    walletAddress:api.wallet,skuId:'chest_bronze',openMode:'INSTANT',
  },'multi-runner-degraded-1'),error=>{
    assert.equal(error.code,'PAYOUT_RUNNER_OFFLINE');
    return true;
  });
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n,0);
});
