import test from 'node:test';
import assert from 'node:assert/strict';
import {BLIND_CHEST_CATALOG} from '../../backend/src/chest-engine.mjs';
import {openCandidate,payableOrder,skus} from './candidate-fixture.mjs';
import {raw} from './js/money.js';

const [realm]=Object.values(BLIND_CHEST_CATALOG);
const count=(state,path)=>state.requests.filter(r=>r.path.startsWith(path)).length;
async function session(t,surface) {
  const width=surface==='mini'?320:390;
  const ctx=await openCandidate(t,surface,{deferNavigation:true,viewport:{width,height:width===320?568:820}});
  const {page,state,login,origin}=ctx;
  state.config.chestMall.legacySkus=skus;
  state.config.chestMall.skus=Object.values(BLIND_CHEST_CATALOG);
  await page.goto(origin+'/?lang=en&theme='+(surface==='mini'?'light':'dark')+'#/market');
  await login();
  state.requests.length=0;
  const order=(i,status,overrides={})=>{
    const orderId=i.toString(16).padStart(32,'0');
    return {...payableOrder(state,realm),orderId,memo:'buy:'+orderId,createdAt:1798651200-i,
      status,paymentAvailable:false,quantity:1,sealedCount:1,openedCount:0,...overrides};
  };
  return {...ctx,order};
}
for (const surface of ['web','mini']) {
  test(surface+' · priority order, refund tracking and old quotes stay read-only',async t=>{
    const {page,state,errors,order,expectNoOverflow}=await session(t,surface);
    const historical=order(1,'BOX_STORED',{baseA9Raw:null,a9AmountRaw:'321000000000'});
    const complete=order(2,'COMPLETED',{openedCount:1,sealedCount:0});
    const refund=order(3,'REFUND_SENT',{refundTonNano:'700800001',sealedCount:0});
    state.orders=[historical,complete,refund,order(4,'EXPIRED',{baseA9Raw:null}),
      order(5,'CANCELLED',{baseA9Raw:null,chestRewardVersion:'unidentified'})];
    await page.evaluate(()=>location.hash='/rewards');
    const rows=page.locator('#chest-orders article');
    const next=page.locator('.vault-next');
    await next.filter({hasText:'Refund sent'}).waitFor();
    await next.click();
    assert.ok(await rows.nth(2).evaluate(el=>document.activeElement===el));
    const item=rows.nth(2);
    assert.match(await item.innerText(),/0\.700800001 GRAM/);
    assert.doesNotMatch(await item.innerText(),/Amount due|Estimated|Received/);
    await item.getByRole('button',{name:'Track refund'}).click();
    const panel=page.locator('.instant-panel[data-state=refund]');
    await panel.waitFor();
    assert.match(await panel.innerText(),/0\.700800001 GRAM/);
    assert.doesNotMatch(await panel.innerText(),/A9 received|Cards|in Vault/);
    assert.equal(await panel.locator('.received').count(),0);
    await panel.locator('.moment-close').click();
    for(const [index,value] of [[0,'321 A9'],[3,raw(realm.baseA9Raw)+' A9'],[4,'—']]){
      const row=rows.nth(index);
      await row.locator('summary').press('Enter');
      const floor=row.locator('.bill-row').filter({hasText:'Minimum'});
      assert.equal(await floor.locator('strong').innerText(),value);
    }
    await expectNoOverflow('order details');
    state.orders=[complete];
    await page.locator('.refresh-vault').click();
    await next.filter({hasText:'No pending orders'}).waitFor();
    assert.equal(count(state,'/api/presale/delivery/'),1);
    assert.deepEqual(state.signingActions,[]);
    assert.deepEqual(state.submissions,[]);
    assert.deepEqual(errors,[]);
  });

  test(surface+' · transaction preview expands in memory and survives masking without crediting invalid flows',async t=>{
    const {page,errors,state,expectNoOverflow}=await session(t,surface);
    state.orders=[];
    const flow={direction:'in',asset:'A9',raw:'4321500000000'};
    state.ledger=Array.from({length:6},(_,i)=>({
      id:'receipt'+i,time:1798651200-i,type:'purchase',status:'COMPLETED',flows:[flow],
      detail:{deliveryStatus:'DONE',sku:realm.skuId,orderId:i.toString(16).padStart(32,'0')},
    }));
    state.ledger[1].flows=[null,{...flow,raw:'broken'}];
    state.ledger[2].detail=null;
    state.ledger[3].flows=[{...flow,raw:'99999999999999999999999999999'}];
    await page.evaluate(()=>location.hash='/rewards');
    const fold=page.locator('.ledger-fold'),entries=page.locator('.ledger-entry');
    await fold.waitFor();
    assert.equal(await fold.getAttribute('aria-expanded'),'false');
    assert.equal(await entries.count(),1);
    assert.match(await entries.first().innerText(),/4,321\.5 A9/);
    assert.ok((await entries.first().innerText()).includes(realm.en));
    await fold.press('Enter');
    assert.equal(await entries.count(),6);
    assert.match(await entries.nth(1).innerText(),/Receipt or cards unverified/);
    assert.doesNotMatch(await entries.nth(1).innerText(),/A9|NaN|broken/);
    assert.equal(await entries.nth(3).locator('.ledger-flow b').evaluate(n=>n.scrollWidth<=n.clientWidth+1),true);
    await page.locator('.member-wallet .privacy').click();
    await entries.last().locator('summary').press('Enter');
    await entries.last().locator('.ledger-info').waitFor();
    assert.doesNotMatch(await page.locator('.ledger-list').innerHTML(),/4,321\.5|999,999/);
    await fold.click();
    await fold.click();
    assert.equal(await entries.count(),6);
    assert.equal(count(state,'/api/cards/activity'),1);
    assert.ok(state.requests.every(r=>r.method==='GET'));
    await expectNoOverflow('ledger');
    assert.deepEqual(errors,[]);
  });
}

test('Mini · a slow My realms link aligns the first sealed batch without opening or reloading it',async t=>{
  const {state,page,origin,errors,order}=await session(t,'mini');
  const batch=order(6,'BOX_STORED',{quantity:10,sealedCount:10});
  state.orders=[batch];
  const boxes=Array.from({length:10},(_,i)=>({
    orderId:batch.orderId,skuId:realm.skuId,quantity:10,number:i+1,status:'SEALED',
    createdAt:batch.createdAt,a9Delivered:false,cardsDelivered:false,reward:null,openingId:null,openedAt:null,
  }));
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  let reads=0;
  await page.route('**/api/presale/boxes?**',async route=>{
    const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true',
      'access-control-allow-headers':'content-type,authorization','access-control-allow-methods':'GET,OPTIONS'};
    if (route.request().method()==='OPTIONS') return route.fulfill({status:204,headers});
    reads++;
    await gate.promise;
    return route.fulfill({headers,json:{ok:true,data:{boxes}}});
  });
  const frame=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await page.evaluate(()=>location.hash='/rewards?view=boxes');
  await page.locator('.box-shelf .loading-sheen').waitFor();
  await frame();
  gate.resolve();
  const open=page.locator('.box-batch .box-actions .primary');
  await open.waitFor();
  await frame();
  assert.ok(await open.evaluate(btn=>{
    const r=btn.getBoundingClientRect();
    return r.y>0 && r.bottom<=innerHeight && btn.contains(document.elementFromPoint(r.x+r.width/2,r.bottom-6));
  }));
  assert.equal(reads,1);
  await page.locator('.vault-tabs [data-view=orders]').click();
  await page.locator('#chest-orders .order-compact>a.btn').click();
  await open.waitFor();
  assert.equal(reads,2);
  assert.equal(await page.locator('.box-slot').count(),10);
  assert.ok(state.requests.every(r=>r.method==='GET'));
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});
