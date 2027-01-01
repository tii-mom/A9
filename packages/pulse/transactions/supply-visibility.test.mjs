import test from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const t=(_,en)=>en;
function stock(count) {
  return {ok:true,data:{
    migrationRequired:false,batch:{batchId:'batch_1'},
    pools:Array.from({length:5},(_,i)=>({tier:'T'+(i+1),poolKey:'T'+(i+1)+'_TRADABLE',tradable:true,
      maxSupply:1000,mintedCount:1000-count,reservedCount:0,availableCount:count,remainingCount:count})),
    conservation:{tradableMaxSupplyCards:5000,tradableOriginalMintedCards:5000-count*5,tradableRemainingCards:count*5},
  }};
}
async function fixture(context) {
  context.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const doc=Object.assign(new EventTarget(),{hidden:false});
  let reads=0,gate;
  const globals={
    document:doc,location:{origin:'https://app.a9.lat'},window:{IntersectionObserver:true},
    MutationObserver:class {
      constructor(notify){this.notify=notify;}
      observe(node){this.node=node;node.removal=this;}
      disconnect(){this.node=null;}
    },
    IntersectionObserver:class {
      constructor(notify){this.notify=notify;}
      observe(node){this.node=node;node.observer=this;}
      disconnect(){this.node=null;}
    },
    fetch:async()=>{
      const qty=800-++reads;
      await gate;
      return {ok:true,json:async()=>stock(qty)};
    }
  };
  for (const [key,value] of Object.entries(globals)) {
    const prior=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    context.after(()=>{if(prior)Object.defineProperty(globalThis,key,prior);else delete globalThis[key];});
  }
  const {supplyPanel}=await import('./supply.js?'+encodeURIComponent(context.name));
  function mount(dialog=true){
    const modal=Object.assign(new EventTarget(),{open:true});
    const panel={parentNode:{},isConnected:true,html:'',writes:0,
      set innerHTML(value){this.html=value;this.writes++;},
      replaceChildren(){this.html='';}
    };
    doc.createElement=()=>panel;
    supplyPanel({matches:()=>false,append:()=>{},closest:()=>dialog?modal:null},t);
    const intersect=isIntersecting=>panel.observer.notify([{isIntersecting}]);
    intersect(true);
    return {panel,intersect,modal};
  }
  return {mount,reads:()=>reads,hold(promise){gate=promise;},
    listeners:()=>getEventListeners(doc,'visibilitychange').length,
    hide(hidden){doc.hidden=hidden;doc.dispatchEvent(new Event('visibilitychange'));},
    tick:ms=>context.mock.timers.tick(ms)};
}

test('a still-intersecting panel resumes once after expiring behind the lock screen',async context=>{
  const {mount,hide,tick,reads}=await fixture(context);
  const {panel}=mount();
  await flush();
  assert.match(panel.html,/>799</);
  hide(true);
  tick(61000);
  await flush();
  assert.equal(panel.html,'');
  assert.equal(reads(),1);
  hide(false);
  hide(false);
  await flush();
  assert.equal(reads(),2);
  assert.match(panel.html,/>798</);
});

test('scrolling away and back reuses the same verified snapshot without replacing nodes',async context=>{
  const {mount,reads}=await fixture(context);
  const {panel,intersect}=mount();
  await flush();
  intersect(false);
  intersect(true);
  await flush();
  assert.equal(reads(),1);
  assert.equal(panel.writes,1);
});

test('two panels share a read, suppress hidden results and reuse the cache when visible',async context=>{
  const {mount,hide,reads,hold,tick}=await fixture(context);
  const wait=Promise.withResolvers();
  hold(wait.promise);
  const {panel:a}=mount(),{panel:b,intersect}=mount(false);
  hide(true);
  wait.resolve();
  await flush();
  assert.equal(reads(),1);
  assert.equal(a.writes+b.writes,0);
  intersect(false);
  hide(false);
  await flush();
  assert.equal(a.writes,1);
  assert.equal(b.writes,0);
  intersect(true);
  await flush();
  assert.equal(b.writes,1);
  assert.equal(reads(),1);
  tick(60000);
  assert.equal(a.html+b.html,'');
  await flush();
  assert.equal(reads(),2);
  assert.match(a.html,/>798</);
  assert.equal(a.html,b.html);
});

test('a frozen timer cannot expose stale counts while the foreground read is pending',async context=>{
  const {mount,hide,hold,reads}=await fixture(context);
  const {panel}=mount();
  await flush();
  hide(true);
  context.mock.timers.setTime(Date.now()+65000);
  const wait=Promise.withResolvers();
  hold(wait.promise);
  hide(false);
  assert.equal(panel.html,'');
  assert.equal(reads(),2);
  wait.resolve();
  await flush();
  assert.match(panel.html,/>798</);
});

for(const exit of ['close','replace','navigate'])test(exit+' releases listeners and ignores late stock',async context=>{
  const {mount,hide,hold,tick,reads,listeners}=await fixture(context);
  const wait=Promise.withResolvers();
  hold(wait.promise);
  const {panel,modal}=mount(exit!=='navigate');
  if(exit==='close'){
    modal.open=false;
    modal.dispatchEvent(new Event('close'));
  }else{
    panel.isConnected=false;
    panel.parentNode.removal?.notify();
  }
  wait.resolve();
  await flush();
  assert.equal(listeners(),0);
  assert.equal(getEventListeners(modal,'close').length,0);
  assert.equal(panel.observer.node,null);
  assert.equal(panel.parentNode.removal?.node??null,null);
  tick(61000);
  hide(true);
  hide(false);
  await flush();
  assert.equal(reads(),1);
  assert.equal(panel.writes,0);
});

test('a queued close from a previous sheet does not retire the newly open one',async context=>{
  const {mount,tick,reads}=await fixture(context);
  const {panel,modal}=mount();
  modal.dispatchEvent(new Event('close'));
  await flush();
  assert.match(panel.html,/>799</);
  tick(60000);
  await flush();
  assert.equal(reads(),2);
  assert.match(panel.html,/>798</);
});

test('off-screen expiration clears the figures and waits for intersection',async context=>{
  const {mount,tick,hide,reads}=await fixture(context);
  const {panel,intersect}=mount();
  await flush();
  intersect(false);
  tick(61000);
  hide(true);
  hide(false);
  await flush();
  assert.equal(panel.html,'');
  assert.equal(reads(),1);
  intersect(true);
  await flush();
  assert.match(panel.html,/>798</);
  assert.equal(reads(),2);
});
