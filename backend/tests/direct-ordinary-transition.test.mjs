import {TonCenterClient} from '../src/toncenter.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {addressAliases,addressKey} from '../src/ton-address.mjs';
import {friendlyWallet,privateClient} from '../../packages/pulse/transactions/client.js';
import {reviewAndSend} from '../../packages/pulse/transactions/client.js';
import {reviewOrder} from '../../packages/pulse/transactions/checkout.js';
import {loadPublicData} from '../../packages/pulse/js/public-data.js';

const origin='https://a9.lat';
for(const variant of ['friendly','same-raw','different-raw'])for(const direct of [false,true]){
 test('Synthetic Worker '+variant+' '+(direct?'direct':'ordinary'),async t=>{
  const a=await guardedCheckout(t,false,false,true,{formatTransfer:tx=>({...tx,
    txHash:Buffer.from(tx.txHash,'hex').toString('base64'),
    from:addressKey(tx.from).toUpperCase(),to:addressKey(tx.to).toUpperCase()})});
  const {DB,env,wallet}=a,role=env.A9_TEAM_WALLET_ADDRESS;
  const sale=addressKey(role),hot=addressKey(env.A9_PRESALE_HOT_WALLET_ADDRESS),master=addressKey(env.A9_JETTON_MASTER_ADDRESS);
  env.A9_ORDINARY_ORDER_GUARD='1';
  env.A9_TEAM_WALLET_ADDRESS=friendlyWallet(sale);
  env.A9_JETTON_MASTER_ADDRESS=friendlyWallet(master);
  env.A9_PRESALE_HOT_WALLET_ADDRESS=friendlyWallet(hot);
  // The fixture RPC compares raw addresses literally. Accept the same account in friendly form.
  const oldRPC=TonCenterClient.prototype._request;
  t.mock.method(TonCenterClient.prototype,'_request',async function(path,opts){
    if(path.startsWith('/getAddressInformation?')){
      const url=new URL(path,'https://rpc.invalid');
      const raw=addressKey(url.searchParams.get('address'));
      if(raw===master)url.searchParams.set('address',raw);
      path=url.pathname+url.search;
    }
    return oldRPC.call(this,path,opts);
  });
  const fields={};
  for(const [key,val] of Object.entries({directSale:sale,directHot:hot,directMaster:master})){
   fields[key]=val;fields[key+'Aliases']=addressAliases(val).slice(0,3);
  }
  await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_patch(meta_json,?) WHERE runner_id='isolated'").bind(JSON.stringify(fields)).run();
  const request=a.transport(origin);
  t.mock.method(globalThis,'fetch',request);
  const c=privateClient({surface:'web',origin,request});
  t.after(()=>c.clear());await c.login(a.connect(origin));
  const body={walletAddress:wallet,skuId:'chest_silver',openMode:'INSTANT'};
  if(variant!=='friendly')env.A9_PRESALE_SALE_WALLET_ADDRESS=variant==='same-raw'?sale:hot;
  const create=(instant,key)=>c.post('/api/presale/'+(instant?'direct-intent':'intent'),body,key);
  if(variant==='different-raw'){
    await assert.rejects(create(direct,'synthetic-disallowed'),/PRESALE_SALE_WALLET_MISMATCH/);
    assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
    return;
  }
  const o=await create(direct,'synthetic-first');
  const quote=JSON.parse((await DB.prepare("SELECT checkout_quote_json FROM presale_orders").first()).checkout_quote_json);
  assert.equal(quote.payTo,direct||variant==='same-raw'?sale:friendlyWallet(sale));
  assert.equal(quote.jettonMasterAddress,direct?master:friendlyWallet(master));
  assert.equal(addressKey(o.payTo),sale);
  assert.equal(quote.version,direct?3:2);
  const {config,skus}=await loadPublicData({expectedNetwork:'mainnet'});
  const intent=await reviewOrder({order:o,client:c,wallet,t:(_,en)=>en,config,sku:skus.find(s=>s.skuId===body.skuId)}).prepare();
  if(direct)intent.startProof=o.startProof;
  let mockSends=0;
  const expectedWire=direct?friendlyWallet(sale):quote.payTo;
  const review=()=>reviewAndSend({client:c,wallet,current:()=>a.account,intent,strictReview:true,
    send:async tx=>{assert.equal(tx.messages[0].address,expectedWire);mockSends++;return {boc:'isolated'};}});
  if(expectedWire===sale) {
    const wire=structuredClone(intent);wire.transaction.messages[0].address=friendlyWallet(sale);
    await assert.rejects(c.post('/api/wallet/signing-review',wire),/SIGNING_TRANSACTION_MISMATCH/);
  }
  await review();await assert.rejects(review());
  assert.equal(mockSends,1);
  await a.settle(o);
  const evidence=await DB.prepare(`SELECT status, (SELECT count(*) FROM direct_receipts) receipts,
   (SELECT count(*) FROM presale_inbound_txs WHERE to_address=?) matches,
   (SELECT count(*) FROM wallet_payment_intents) reviews,(SELECT count(*) FROM presale_payouts) payouts
   FROM presale_orders`).bind(quote.payTo).first();

  assert.deepEqual(evidence,{status:'COMPLETED',receipts:1,matches:1,reviews:1,payouts:1});
  assert.equal((await create(true,'synthetic-next')).paymentAction,'START');
 });
}
