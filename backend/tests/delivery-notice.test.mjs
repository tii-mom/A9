import test from 'node:test';
import assert from 'node:assert/strict';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {privateClient} from '../../packages/pulse/transactions/client.js';
import {createApiRouter} from '../src/api.mjs';
import {isolatedOrderSignals,waitForOrder} from '../src/delivery-notice.mjs';

const flush=()=>new Promise(r=>setImmediate(r));
async function until(ok){
  for(let i=0;i<300&&!ok();i++)await flush();
  assert.ok(ok());
}

test('one private wake serves Cookie and Mini with actual committed D1 snapshots only',async t=>{
  const api=await isolatedCheckout(t);
  const bus=isolatedOrderSignals();
  const web='https://a9.lat',app='https://app.a9.lat';
  const a=privateClient({surface:'web',origin:web,request:api.transport(web)});
  const b=privateClient({surface:'mini',origin:app,request:api.transport(app)});
  t.after(()=>{a.clear();b.clear()});
  await a.login(api.connect(web));
  await b.login(api.connect(app));
  const order=await a.post('/api/presale/intent',{walletAddress:api.wallet,skuId:'chest_bronze',openMode:'INSTANT'},'delivery-notice-1');
  const path='/api/presale/delivery/'+order.orderId;
  api.env.A9_DELIVERY_SIGNAL=bus;
  assert.equal((await a.get(path)).deliveryVersion,undefined);
  api.env.A9_DELIVERY_WAIT_V2='1';
  assert.equal((await a.get(path)).deliveryVersion,1);
  const waits=[a.get(path+'?after=1'),b.get(path+'?after=1')];
  await until(()=>bus.size()===2);
  bus.notify('testnet/'+order.orderId);
  assert.equal(bus.size(),2);
  await api.settle(order);
  for(const snapshot of await Promise.all(waits)){
    assert.equal(snapshot.deliveryVersion,5);
    assert.equal(snapshot.cardDeliveryStatus,'DONE');
    assert.equal(snapshot.issuedCards.length,3);
    assert.equal(snapshot.orderId,order.orderId);
  }
  assert.equal(bus.size(),0);
  delete api.env.A9_DELIVERY_WAIT_V2;
  assert.equal((await b.get(path)).deliveryVersion,undefined);
});

for(const fault of ['foreign','revoked','wallet','network','order','spurious','disconnected']){
  test('private order wait fails closed: '+fault,async()=>{
    const bus=isolatedOrderSignals(),wallet='0:'+'1'.repeat(64),other='0:'+'2'.repeat(64);
    const id='a'.repeat(32);
    let identity={walletKey:wallet,network:'-3'};
    const item={orderId:id,walletAddress:wallet,network:'testnet',status:'PENDING_PAYMENT'};
    if(fault==='foreign')item.walletAddress=other;
    if(fault==='disconnected')bus.listen=()=>{throw Error('offline')};
    const router=createApiRouter({env:{A9_NETWORK:'testnet',A9_DELIVERY_SIGNAL:bus,A9_DELIVERY_WAIT_V2:'1'},
      presaleEngine:{getOrder:async()=>item},walletSessions:{get:async()=>identity}});
    const response=router({method:'GET',pathname:'/api/presale/delivery/'+id,query:{after:'1'}});
    if(!['foreign','disconnected'].includes(fault)){
      await until(()=>bus.size()===1);
      if(fault==='revoked') identity=null;
      if(fault==='wallet') identity={...identity,walletKey:other};
      if(fault==='network') identity={...identity,network:'-239'};
      if(fault==='order') item.walletAddress=other;
      bus.notify('testnet/'+id);
    }
    const result=await response;
    if(fault==='foreign'||fault==='order') assert.equal(result.status,404);
    else if(fault==='spurious'||fault==='disconnected'){
      assert.equal(result.body.data.status,'PENDING_PAYMENT');
      assert.equal(result.body.data.deliveryVersion,fault==='spurious'?1:undefined);
    }else assert.equal(result.status,401);
    assert.equal(bus.size(),0);
  });
}
test('bounded wait expiry, capacity, and change before registration',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const bus=isolatedOrderSignals({limit:1});
  const held=waitForOrder(bus,'x',1,async()=>({status:'PENDING_PAYMENT'}));
  await flush();
  assert.equal(bus.size(),1);
  assert.equal(await waitForOrder(bus,'y',1,async()=>{}),false);
  t.mock.timers.tick(3000);assert.equal(await held,true);
  assert.equal(bus.size(),0);
  assert.equal(await waitForOrder(bus,'z',1,async()=>({status:'COMPLETED'})),true);
  assert.equal(bus.size(),0);
});
