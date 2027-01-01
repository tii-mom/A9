import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate,payableOrder} from '../candidate-fixture.mjs';
import {BLIND_CHEST_CATALOG} from '../../../backend/src/chest-engine.mjs';

const moduleURL=/\/vault-actions\.js\?v=[a-f0-9]{16}$/;
const readCount=(state,path)=>state.requests.filter(r=>r.method==='GET' && r.path===path).length;

test('Mini Vault loads its view and private reads together, retrying only the failed module',async t=>{
  const {page,state,login,errors}=await openCandidate(t,'mini');
  const urls=[],gate=Promise.withResolvers();
  await page.route(moduleURL,async route=>{
    urls.push(route.request().url());
    if (urls.length>1) return route.fallback();
    await gate.promise;
    return route.abort();
  });
  await login();
  assert.deepEqual(urls,[]);
  state.ledger=[{id:'1',time:1716000000,type:'reward',status:'COMPLETED',flows:[{asset:'A9',direction:'in',raw:'7500000000'}]}];
  const ready=page.waitForRequest(r=>r.url().includes('/api/cards/activity?view=ledger'));
  await page.evaluate(()=>location.hash='/rewards');
  await ready;
  await page.locator('.member-amount').waitFor();
  await page.locator('.member-tier:enabled').first().waitFor();
  assert.equal(urls.length,1);
  assert.equal(readCount(state,'/api/cards/activity'),1);
  assert.equal(readCount(state,'/api/chests/me'),1);
  await page.locator('.member-wallet .privacy').click();
  gate.resolve();
  await page.locator('.vault-ledger').getByText('Could not load. Retry').click();
  const row=page.locator('.ledger-entry');
  await row.waitFor();
  assert.doesNotMatch(await row.innerText(),/7\.5/);
  assert.equal(readCount(state,'/api/cards/activity'),1);
  assert.deepEqual(urls,[urls[0],urls[0]]);
  await page.locator('.member-wallet .privacy').click();
  assert.match(await row.innerText(),/7\.5/);
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors.filter(e=>!e.includes('request failed') && !e.includes('Failed to load resource')),[]);
});

for (const surface of ['web','mini']) test(surface+' · a first purchase can be opened before any Vault visit',async t=>{
  const {page,state,login,errors,origin}=await openCandidate(t,surface,{deferNavigation:true,channels:{mini:true,web:true}});
  const sku=Object.values(BLIND_CHEST_CATALOG)[0];
  state.config.chestMall={enabled:true,skus:Object.values(BLIND_CHEST_CATALOG),chestRewardVersion:'blind-box-v3'};
  state.config.presaleHotWallet.allowedSkus=state.config.chestMall.skus.map(x=>x.skuId);
  const gate=Promise.withResolvers(),urls=[];
  await page.route(moduleURL,async route=>{
    urls.push(route.request().url());
    await gate.promise;
    return route.fallback();
  });
  // Extend the local, intercepted legacy fixture to a one-item sealed batch.
  const reply=(route,data)=>route.fulfill({json:{ok:true,data},headers:{
    'access-control-allow-origin':origin,'access-control-allow-credentials':'true'
  }});
  await page.route('**/api/presale/intent',route=>{
    if(route.request().method()!=='POST')return route.fallback();
    const item={...payableOrder(state,sku),quantity:1};
    state.orders.unshift(item);
    return reply(route,item);
  });
  await page.route('**/api/presale/delivery/**',route=>{
    if (route.request().method()!=='GET' || !state.signingActions.length) return route.fallback();
    return reply(route,{...state.orders[0],status:'BOX_STORED',bonusRolled:true,openedCount:0,sealedCount:1,
      refundTonNano:'0',inboundTxHash:'a1'.repeat(32),paymentAvailable:false});
  });
  await page.goto(origin+'/?lang=en#/market');
  await login();
  await page.locator('[data-chest="'+sku.skuId+'"]').click();
  await page.getByRole('button',{name:/Create order/}).click();
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet'}).click();
  const panel=page.locator('.instant-panel[data-state=stored]');
  await panel.waitFor();
  if(surface==='mini') {
    const link=panel.locator('a.btn');
    assert.equal(await link.getAttribute('href'),'#/rewards?view=boxes');
    assert.equal(await panel.locator('.box-actions').count(),0);
  }
  gate.resolve();
  const open=panel.getByRole('button',{name:'Open first'});
  await open.waitFor();
  assert.equal(await panel.locator('a.btn').count(),0);
  assert.equal(urls.length,surface==='mini'?1:0);
  assert.deepEqual(state.signingActions,['presale']);
  assert.equal(state.submissions.length,1);
  assert.equal(readCount(state,'/api/cards/activity'),0);
  assert.ok(!state.requests.some(r=>r.path==='/api/presale/boxes/open'));
  assert.deepEqual(errors,[]);
});
