import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryObserver} from './delivery.js';
import {fixture,payableOrder,wallet} from '../candidate-fixture.mjs';

const data=fixture({surface:'web',writeEnabled:true}),config=data.config,sku=config.chestMall.skus[0];
const order=payableOrder(data,sku);
const checking={...order,deliveryVersion:1};
const paid={...order,deliveryVersion:2,status:'PAYMENT_CONFIRMED',paymentAvailable:false,inboundTxHash:'12'.repeat(32)};
const done={...paid,deliveryVersion:5,status:'COMPLETED',payoutTxHash:'34'.repeat(32),
  cardDeliveryStatus:'DONE',issuedCards:Array(3).fill({tier:'T2'})};
const flush=()=>new Promise(r=>setImmediate(r));

function scenario(t,responses){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const seen=[],paths=[],identity={};
  const session={user:identity,visible:true};
  const watch=deliveryObserver({owner:()=>wallet,session:()=>session.user,active:()=>session.visible,
    read:async path=>{paths.push(path);return responses.shift()();},paint:(p,play)=>seen.push([p.state,play]),
    changed:()=>{},invalid:()=>{},clear:()=>{}});
  t.after(watch.close);
  watch.arm({wallet,config,sku,order})();
  const tick=async ms=>{t.mock.timers.tick(ms);await flush();};
  return {seen,paths,session,watch,tick};
}
test('V2 uses the original id only, rolls back to immediate snapshots after disconnection and never replays',async t=>{
  const {paths,seen,tick,watch}=scenario(t,[()=>checking,()=>{throw {code:'API_UNAVAILABLE'}},()=>done]);
  await flush();await tick(450);
  assert.equal(paths[1],paths[0]+'?after=1');
  await tick(2400);await watch.wake();await tick(10000);
  assert.equal(paths[2],paths[0]);
  assert.equal(paths.length,3);
  assert.equal(seen.filter(x=>x[1]).length,1);
});
test('V2 rejects a stale or conflicting version, then rereads the authoritative snapshot',async t=>{
  const {paths,seen,tick}=scenario(t,[()=>paid,()=>checking,()=>({...done,deliveryVersion:1}),()=>done]);
  await flush();await tick(450);
  assert.ok(paths[1].endsWith('?after=2'));
  await tick(2400);
  assert.equal(paths[2],paths[0]);
  assert.equal(seen.some(x=>x[1]),false);
  await tick(4400);
  assert.deepEqual(seen.at(-1),['done',true]);
});
test('V2 waiting request preserves late 429 across suspension and foreground wake bursts',async t=>{
  const held=Promise.withResolvers();
  const {paths,session,tick,watch,seen}=scenario(t,[()=>checking,()=>held.promise,()=>done]);
  await flush();await tick(450);session.visible=false;watch.pause();
  await tick(900);held.reject({status:429,retryAfterSec:60});await flush();
  session.visible=true;
  for(let i=0;i<20;i++)void watch.wake();
  await tick(59999);assert.equal(paths.length,2);
  await tick(1);assert.equal(paths.length,3);assert.equal(paths[2],paths[0]);
  assert.deepEqual(seen.at(-1),['done',true]);
});
test('V2 late private wait cannot complete a later same-address session',async t=>{
  const held=Promise.withResolvers();
  const {paths,session,tick,watch,seen}=scenario(t,[()=>checking,()=>held.promise]);
  await flush();await tick(450);
  session.user={};held.resolve(done);
  await tick(60000);await watch.wake();
  assert.equal(paths.length,2);assert.equal(seen.some(x=>x[1]),false);
});
