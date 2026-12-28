import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryObserver,deliveryState,pollDelay} from './delivery.js';
import {fixture,payableOrder,wallet} from '../candidate-fixture.mjs';

const {config}=fixture({surface:'web',writeEnabled:true});
const sku=config.chestMall.skus[0];
const order=payableOrder(fixture({surface:'web',writeEnabled:true}),sku);
const purchase={wallet,order,sku,config};
const paid={...order,status:'PAYMENT_CONFIRMED',paymentAvailable:false,inboundTxHash:'12'.repeat(32)};
const credit={...paid,status:'COMPLETED',payoutTxHash:'34'.repeat(32)};
const done={...credit,cardDeliveryStatus:'DONE',issuedCards:Array(3).fill({tier:'T2'})};

test('credit and deposit need distinct evidence, exact cards, current quote and buyer',()=>{
  for (const [o,state] of [[order,'checking'],[paid,'paid'],[{...credit,status:'PAYOUT_SENT'},'sending'],
    [credit,'credit'],[done,'done'],[{...done,issuedCards:[{tier:'T1'}]},'credit'],
    [{...done,cardDeliveryStatus:'PENDING'},'credit'],[{...done,payoutTxHash:done.inboundTxHash},'review'],
    [{...done,totalA9Raw:'1'},'review'],[{...done,inboundTxHash:null},'review'],
    [{...done,status:'PAYOUT_NEEDS_REVIEW'},'review'],[{...done,status:'EXPIRED'},'closed'],
    [{...done,status:'REFUND_SENT'},'refund'],[{...done,status:'REFUNDED'},'closed']])
    assert.equal(deliveryState(o,purchase),state);
  for(const patch of [{orderId:'00'.repeat(16)},{skuId:'other'},{network:'testnet'},{walletAddress:'0:'+'9'.repeat(64)}])
    assert.throws(()=>deliveryState({...done,...patch},purchase),/SESSION_CHANGED/);
});

function observe(t,read){
  const seen=[];
  const state={wallet,session:{},visible:true,resets:0,updates:0};
  const watch=deliveryObserver({read,owner:()=>state.wallet,session:()=>state.session,active:()=>state.visible,
    paint:(p,play)=>seen.push([p.state,play]),clear:()=>{},invalid:()=>state.resets++,changed:()=>state.updates++});
  t.after(watch.close);
  return {watch,state,seen};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('first COMPLETED plays once, callback bursts coalesce, no replay after close or resume',async t=>{
  const held=Promise.withResolvers();
  let reads=0;
  const {watch,seen}=observe(t,async path=>{
    assert.equal(path,'/api/presale/delivery/'+order.orderId);
    reads++;
    return held.promise;
  });
  const returned=watch.arm(purchase);
  returned();
  await Promise.all(Array.from({length:20},watch.wake));
  held.resolve(done);
  await flush();
  returned();watch.pause();await watch.wake();
  assert.deepEqual(seen,[['checking',false],['done',true]]);
  watch.close();returned();await watch.wake();
  assert.equal(reads,1);
});

for (const code of ['TIMEOUT','API_UNAVAILABLE','RATE_LIMITED','UPSTREAM_503']) {
  test('first '+code+' recovers on the original id only, respecting cooldown across visibility',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
    const delay=code==='RATE_LIMITED'?27000:2000;
    let calls=0;
    const {watch,seen}=observe(t,async path=>{
      assert.equal(path,'/api/presale/delivery/'+order.orderId);
      if (!calls++) throw Object.assign(Error(),{code,retryAfterSec:delay/1000});
      return done;
    });
    watch.arm(purchase)();
    await flush();
    watch.pause();
    await watch.wake();
    t.mock.timers.tick(delay-1);
    await watch.wake();
    assert.equal(calls,1);
    t.mock.timers.tick(310);
    await flush();
    assert.equal(calls,2);
    assert.equal(seen.filter(([,play])=>play).length,1);
    t.mock.timers.tick(90000);
    assert.equal(calls,2);
    assert.ok(pollDelay(0,2)>pollDelay(0,1));
    assert.ok(pollDelay(29000)<3000 && pollDelay(30000)>=5000);
  });
}

test('session change, background, logout and dismissal discard late receipts',async t=>{
  for (const action of ['wallet','hidden','close','expired']){
    const held=Promise.withResolvers();
    const {state,watch,seen}=observe(t,()=>held.promise);
    watch.arm(purchase)();
    if (action==='wallet') state.wallet='other';
    if (action==='hidden') {state.visible=false;watch.pause();}
    if (action==='close') watch.close();
    if (action==='expired') held.reject({code:'AUTH_REQUIRED'});
    else held.resolve(done);
    await flush();
    await watch.wake();
    assert.equal(state.resets,Number(action==='expired'));
    assert.equal(seen.some(([,play])=>play),false);
  }
});

function clock(t) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const armed=new Set(), later=globalThis.setTimeout, cancel=globalThis.clearTimeout;
  globalThis.setTimeout=(fn,ms)=>{
    const id=later(()=>{armed.delete(id);fn();},ms);
    armed.add(id);
    return id;
  };
  globalThis.clearTimeout=id=>{armed.delete(id);cancel(id);};
  t.after(()=>{globalThis.setTimeout=later;globalThis.clearTimeout=cancel;});
  return {count:()=>armed.size,tick:async ms=>{t.mock.timers.tick(ms);await flush();}};
}
const background=o=>{o.state.visible=false;o.watch.pause();};
function resume(o) {
  o.state.visible=true;
  for(let i=0;i<12;i++)void o.watch.wake();
}

for (const early of [false,true]) {
  test('P1 900ms HTTP 429, resume '+(early?'before':'after')+' response, full 60s cooldown',async t=>{
    const {tick,count}=clock(t), pending=Promise.withResolvers(), starts=[];
    const o=observe(t,async path=>{
      assert.equal(path,'/api/presale/delivery/'+order.orderId);
      starts.push(Date.now());
      return starts.length===1?pending.promise:done;
    });
    o.watch.arm(purchase)();
    await tick(100);
    background(o);
    if(early) for(let i=0;i<8;i++){resume(o);background(o);resume(o)}
    await tick(800);
    assert.equal(starts.length,1);
    pending.reject({code:'RATE_LIMITED',status:429,retryAfterSec:60});
    await flush();
    assert.equal(count(),early?1:0);
    assert.deepEqual(o.seen,[['checking',false]]);
    assert.equal(o.state.updates+o.state.resets,0);
    await tick(2000);
    resume(o);
    assert.equal(starts.length,1);
    assert.equal(count(),1);
    await tick(57999);
    for(let i=0;i<10;i++){background(o);resume(o)}
    assert.equal(starts.length,1);
    assert.equal(count(),1);
    await tick(1);
    assert.deepEqual(starts,[1000000,1060900]);
    assert.deepEqual(o.seen,[['checking',false],['done',true]]);
    assert.equal(o.state.updates,1);
    resume(o);
    await tick(120000);
    assert.equal(count(),0);
    assert.equal(starts.length,2);
  });
}

function storage(t) {
  const prev=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  const store={value:null,getItem(){return this.value;},setItem(_,value){this.value=value;},removeItem(){this.value=null;}};
  Object.defineProperty(globalThis,'sessionStorage',{value:store,configurable:true});
  t.after(()=>{
    if (prev) Object.defineProperty(globalThis,'sessionStorage',prev);
    else delete globalThis.sessionStorage;
  });
  return store;
}
async function settleDigest(check){
  // WebCrypto completion is independent of the mocked business clock and loop count.
  const deadline=performance.now()+2000;
  while(!check() && performance.now()<deadline) await flush();
  assert.ok(check());
}

test('consecutive limits use the later absolute or relative deadline, with persistent failure count',async t=>{
  const {tick}=clock(t), store=storage(t), starts=[];
  const o=observe(t,async ()=>{
    const at=Date.now();
    starts.push(at);
    if (starts.length===1) throw {status:429,retryAfterSec:60,retryAt:at+80000};
    if (starts.length===2) throw {status:429,retryAfterSec:60,retryAt:at+5000};
    return done;
  });
  o.watch.arm(purchase)();
  await settleDigest(()=>store.value?.endsWith('|1080000|1'));
  await tick(79999);
  resume(o);
  assert.equal(starts.length,1);
  await tick(1);
  assert.ok(store.value.endsWith('|1140000|2'));
  background(o);resume(o);
  await tick(59999);
  assert.equal(starts.length,2);
  await tick(1);
  assert.deepEqual(starts,[1000000,1080000,1140000]);
  assert.equal(store.value,null);
});

test('background absolute deadline survives reload, revalidates history once and cannot replay',async t=>{
  const {tick}=clock(t), store=storage(t), held=Promise.withResolvers();
  const original=observe(t,()=>held.promise);
  original.watch.arm(purchase)();
  background(original);
  await tick(900);
  held.reject({retryAt:Date.now()+60000});
  await settleDigest(()=>store.value?.endsWith('|1060900|1'));
  assert.match(store.value,/^[A-Za-z0-9+/]{43}=\|1060900\|1$/);
  const paths=[];
  // Recovery must also find a receipt beyond the first batch of history.
  const history=Array.from({length:75},(_,i)=>({...order,orderId:String(i).padStart(32,'0')}));
  history[68]=order;
  const fresh=observe(t,async path=>{
    paths.push(path);
    return paths.length===1?history:done;
  });
  fresh.watch.restore(config);
  await tick(59999);
  resume(fresh);
  assert.equal(paths.length,0);
  await tick(1);
  await settleDigest(()=>fresh.state.updates===1);
  assert.deepEqual(paths,['/api/presale/orders/'+encodeURIComponent(wallet),'/api/presale/delivery/'+order.orderId]);
  assert.deepEqual(fresh.seen,[['checking',false],['done',false]]);
  assert.equal(store.value,null);
});

for(const action of ['close','logout-login','new order','new wallet','expired','session replaced']){
  test('ignore old 429 after '+action,async t=>{
    const {tick,count}=clock(t), store=storage(t), held=Promise.withResolvers();
    let calls=0;
    const o=observe(t,async ()=>++calls===1?held.promise:done);
    o.watch.arm(purchase)();
    await settleDigest(()=>store.value);
    background(o);
    if (action==='expired'||action==='session replaced') {
      o.state.session=action==='expired'?null:{};
    } else o.watch.close();
    if (action==='logout-login'||action==='new order'||action==='new wallet'){
      if (action!=='new order') o.state.session={};
      if (action==='new wallet') o.state.wallet='0:'+'7'.repeat(64);
      const next=action==='new order'?{...order,orderId:'f'.repeat(32)}:order;
      o.watch.arm({...purchase,wallet:o.state.wallet,order:next});
      await settleDigest(()=>store.value);
    }
    const marker=store.value;
    held.reject({status:429,retryAfterSec:60});
    await tick(900);
    assert.equal(store.value,marker);
    assert.equal(count(),0);
    assert.equal(o.state.updates+o.state.resets,0);
    assert.deepEqual(o.seen,[['checking',false]]);
    if (action==='logout-login'){
      resume(o);await flush();
      assert.equal(calls,2);
      assert.equal(o.seen.at(-1)[1],true);
    }
  });
}

test('storage exceptions cannot shorten the in-memory deadline or restart closed work',async t=>{
  const {tick}=clock(t), store=storage(t), held=Promise.withResolvers();
  let calls=0;
  const o=observe(t,async ()=>++calls===1?held.promise:done);
  store.getItem=store.setItem=store.removeItem=()=>{throw new Error('disabled')};
  o.watch.restore(config);
  assert.equal(calls,0);
  o.watch.arm(purchase)();
  background(o);
  held.reject({retryAfterSec:60});
  await flush();
  resume(o);
  await tick(59999);
  assert.equal(calls,1);
  await tick(1);
  assert.equal(calls,2);
  o.watch.close();resume(o);
  assert.equal(calls,2);
});

for(const late of ['success','401','503']){
  test('a background '+late+' cannot paint, invalidate or publish an old result',async t=>{
    const {tick,count}=clock(t), held=Promise.withResolvers();
    let calls=0;
    const o=observe(t,async ()=>++calls===1?held.promise:done);
    o.watch.arm(purchase)();
    background(o);
    await tick(900);
    if(late==='success') held.resolve(done);
    else held.reject({status:Number(late)});
    await flush();
    assert.equal(count(),0);
    assert.equal(o.state.resets+o.state.updates,0);
    assert.deepEqual(o.seen,[['checking',false]]);
    resume(o);await flush();
    assert.equal(calls,2);
    assert.deepEqual(o.seen.at(-1),['done',true]);
  });
}

test('quota error removes a shorter stored marker while memory still enforces the 429',async t=>{
  const {tick}=clock(t), store=storage(t), held=Promise.withResolvers();
  let calls=0;
  const o=observe(t,async ()=>++calls===1?held.promise:done);
  o.watch.arm(purchase)();
  await settleDigest(()=>store.value);
  store.setItem=()=>{throw new Error('quota')};
  background(o);
  held.reject({status:429});
  await flush();
  assert.equal(store.value,null);
  resume(o);
  await tick(59999);
  assert.equal(calls,1);
  await tick(1);
  assert.equal(calls,2);
});

test('P1 business state is isolated from UI version: re-arm same wallet+order never bypasses retryAt or duplicates in-flight',async t=>{
  const {tick,count}=clock(t), store=storage(t), held=Promise.withResolvers();
  const starts=[];
  const o=observe(t,async path=>{
    assert.equal(path,'/api/presale/delivery/'+order.orderId);
    starts.push(Date.now());
    return starts.length===1?held.promise:done;
  });
  o.watch.arm(purchase)();
  await settleDigest(()=>store.value);
  // 同一 wallet+order 在请求飞行中重复 arm 不得并发重复请求
  o.watch.arm(purchase)();
  assert.equal(starts.length,1);
  assert.equal(o.watch.state().inFlight,true);

  await tick(100);
  background(o);
  const vAfterBg=o.watch.state().uiVersion;
  await tick(800);
  held.reject({status:429,headers:{get:name=>name.toLowerCase()==='retry-after'?'60':null}});
  await flush();
  assert.equal(o.watch.state().failures,1);
  assert.equal(o.watch.state().retryAt,1060900);
  assert.equal(o.watch.state().uiVersion,vAfterBg);
  assert.ok(store.value.endsWith('|1060900|1'));

  // 回到前台并再次 arm 同一 wallet+order：不得清零 retryAt，不得提前重发
  resume(o);
  o.watch.arm(purchase)();
  assert.equal(starts.length,1);
  assert.equal(count(),1);
  await tick(59999);
  assert.equal(starts.length,1);
  await tick(1);
  assert.deepEqual(starts,[1000000,1060900]);
  assert.equal(o.watch.state().failures,0);
  assert.equal(o.watch.state().retryAt,0);
  assert.equal(store.value,null);
});

test('P1 scenario B order invariance: 429-before-bg vs bg-before-429 vs bg-fg-before-429 produce identical business state',async t=>{
  async function runOrder(mode){
    const {tick,count}=clock(t), store=storage(t), held=Promise.withResolvers();
    const starts=[];
    const o=observe(t,async ()=>{
      starts.push(Date.now());
      return starts.length===1?held.promise:done;
    });
    o.watch.arm(purchase)();
    await settleDigest(()=>store.value);
    if (mode==='429-first') {
      await tick(900);
      held.reject({code:'RATE_LIMITED',status:429,retryAfterSec:'60'});
      await flush();
      background(o);
      await tick(1000);
      resume(o);
    } else if (mode==='bg-first') {
      await tick(100);
      background(o);
      await tick(800);
      held.reject({code:'RATE_LIMITED',status:429,retryAfterSec:'60'});
      await flush();
      await tick(1000);
      resume(o);
    } else {
      await tick(100);
      background(o);
      await tick(300);
      resume(o);
      await tick(500);
      held.reject({code:'RATE_LIMITED',status:429,retryAfterSec:'60'});
      await flush();
      await tick(1000);
    }
    const midState={...o.watch.state(),markerVal:store.value,timers:count()};
    assert.equal(starts.length,1);
    assert.equal(midState.retryAt,1060900);
    assert.equal(midState.failures,1);
    assert.equal(midState.timers,1);
    await tick(58999);
    assert.equal(starts.length,1);
    await tick(1);
    assert.deepEqual(starts,[1000000,1060900]);
    assert.equal(store.value,null);
    o.watch.close();
    t.mock.timers.reset();
    return {retryAt:midState.retryAt,failures:midState.failures,timers:midState.timers,starts};
  }
  const r1=await runOrder('429-first');
  const r2=await runOrder('bg-first');
  const r3=await runOrder('bg-fg-first');
  assert.deepEqual(r1,r2);
  assert.deepEqual(r2,r3);
});

test('P1 scenario C consecutive 429s update backoff, failures and marker with at most one active timer',async t=>{
  const {tick,count}=clock(t), store=storage(t);
  const starts=[];
  const o=observe(t,async ()=>{
    starts.push(Date.now());
    if (starts.length===1) throw {status:429,code:'RATE_LIMITED',retryAfterSec:60};
    if (starts.length===2) throw {status:429,code:'RATE_LIMITED',retryAfterSec:90};
    return done;
  });
  o.watch.arm(purchase)();
  await settleDigest(()=>store.value?.endsWith('|1060000|1'));
  assert.equal(count(),1);
  assert.equal(o.watch.state().failures,1);
  background(o);
  await tick(30000);
  resume(o);
  assert.equal(count(),1);
  assert.equal(starts.length,1);
  await tick(29999);
  assert.equal(starts.length,1);
  await tick(1);
  assert.equal(starts.length,2);
  assert.equal(o.watch.state().failures,2);
  assert.equal(o.watch.state().retryAt,1150000);
  assert.ok(store.value.endsWith('|1150000|2'));
  assert.equal(count(),1);
  for (let i=0;i<5;i++) { background(o); resume(o); }
  assert.equal(count(),1);
  await tick(89999);
  assert.equal(starts.length,2);
  await tick(1);
  assert.deepEqual(starts,[1000000,1060000,1150000]);
  assert.equal(count(),0);
  assert.equal(store.value,null);
});

test('P1 explicit cancel or order switch clears business marker immediately without relying on UI version',async t=>{
  const {tick,count}=clock(t), store=storage(t), held=Promise.withResolvers();
  const orderB={...order,orderId:'b'.repeat(32),memo:'buy:'+'b'.repeat(32)};
  const doneB={...done,orderId:orderB.orderId,memo:orderB.memo};
  const paths=[];
  const o=observe(t,async path=>{
    paths.push(path);
    if (path.endsWith(order.orderId)) return held.promise;
    return doneB;
  });
  o.watch.arm(purchase)();
  await settleDigest(()=>store.value);
  const oldMarker=store.value;
  // 切换订单：显式清理旧订单 marker 并为新订单建立独立业务状态
  o.watch.arm({...purchase,order:orderB})();
  await settleDigest(()=>o.watch.current()?.order?.orderId===orderB.orderId);
  assert.notEqual(store.value,oldMarker);
  // 旧订单迟到的 429 绝不能污染新订单
  held.reject({status:429,code:'RATE_LIMITED',retryAfterSec:60});
  await flush();
  await tick(10);
  assert.equal(o.watch.state().failures,0);
  assert.equal(o.watch.state().retryAt,0);
  assert.equal(count(),0);
  assert.deepEqual(paths,['/api/presale/delivery/'+order.orderId,'/api/presale/delivery/'+orderB.orderId]);
});
