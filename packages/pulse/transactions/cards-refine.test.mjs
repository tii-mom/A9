import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate,card,wallet} from '../candidate-fixture.mjs';
import {failureNotice} from './notices.js';
import {failureNotice as miniNotice} from './notices-mini.js';
import {canTrade} from '../../../backend/src/season.mjs';

const starters=()=>Array.from({length:20},(_,i)=>
  card('qc_'+String(500+i).padStart(12,'0'),'T1',wallet,{sourceKind:'NEWBIE_FREE'}));
const market='/api/market/listings';
const goto=(page,tab)=>page.evaluate(tab=>location.hash='/market?tab='+tab,tab);
const options={channels:{web:true,mini:true},viewport:{width:320,height:568}};

test('Web and Mini distinguish a blocked new order from an uncertain existing payment',()=>{
  for (const notice of [failureNotice,miniNotice]) {
    assert.match(notice({code:'CARD_SUPPLY_EXHAUSTED'},zh=>zh),/原单.*勿重复付款/);
    assert.match(notice({code:'CHEST_CARD_SHORTAGE'},zh=>zh),/未创建订单/);
    for(const code of ['SIGNING_ORDER_RECHECK_REQUIRED','SIGNING_REVIEW_UNKNOWN','SUBMISSION_UNKNOWN'])
      assert.match(notice({code},(_,en)=>en),/Do not sign again/);
  }
});

test('Mini seller chooses one of 20 starter cards, keeps the precise quote and can still cancel below the threshold',async t=>{
  const {state,login,page,button,origin,expectNoOverflow}=await openCandidate(t,'mini',options);
  state.cards=starters();
  const last=state.cards.at(-1).cardId;
  const floor=100000000000n;
  let balance=floor-1n;
  await page.route('**/api/market/listings',route=>{
    if (route.request().method()!=='POST'||canTrade(balance))return route.fallback();
    return route.fulfill({status:409,headers:{'access-control-allow-origin':origin},
      json:{ok:false,error:{code:'STARTER_MINIMUM'}}});
  });
  await login();
  await goto(page,'trade&view=sell');
  const sale=page.locator('.sale-card');
  await sale.waitFor();
  assert.equal(await sale.locator('[data-group=starter]').getAttribute('aria-label'),'Starter T1 × 20');
  await sale.locator('select').selectOption(last);
  assert.equal(await sale.locator('[data-copy-ref]').getAttribute('data-copy-ref'),last);
  const input=sale.locator('input');
  await input.evaluate(el=>el.scrollIntoView({block:'center'}));
  await input.fill('10.000000001');
  await page.setViewportSize({width:320,height:310});
  await page.waitForFunction(()=>{const box=document.activeElement.getBoundingClientRect();
    return document.activeElement.matches('.set-price input') && box.top>=0 &&
      box.bottom<document.querySelector('#header nav').getBoundingClientRect().top;
  });
  await page.setViewportSize(options.viewport);
  assert.equal(await input.inputValue(),'10.000000001');
  assert.match(await sale.locator('.proceeds').innerText(),/9\.600000001 A9/);
  await sale.locator('.set-price .btn').click();
  const review=page.locator('.sale-review');
  assert.match(await review.innerText(),/Starter T1/);
  const send=review.locator('.btn.primary');
  await send.click();
  await review.locator('[role=status]').filter({hasText:'at least 100 A9'}).waitFor();
  assert.equal(state.listings.length,1);
  balance=floor;
  await send.evaluate(el=>{el.click();el.click();});
  await sale.getByText('Listed',{exact:true}).waitFor();
  const posts=state.requests.filter(r=>r.path===market && r.method==='POST');
  assert.deepEqual(posts.map(r=>[r.body.cardId,r.body.askA9Raw]),[[last,'10000000001']]);
  balance=floor-1n;
  await goto(page,'trade&view=orders');
  await button('My listings').click();
  await button('Cancel listing').click();
  await button('Confirm cancellation').click();
  await page.getByText('Cancelled',{exact:true}).waitFor();
  assert.equal(state.listings.at(-1).status,'CANCELLED');
  assert.deepEqual(state.submissions,[]);
  await expectNoOverflow('seller');
});

test('Web keeps the grid across sorts and shows exact prices and starter terms before a single reservation',async t=>{
  const {state,login,page,button,expectNoOverflow}=await openCandidate(t,'web',options);
  const item={...state.listingTemplate,tier:'T1',starter:true,askA9Raw:'10000000001',
    faceValueRaw:state.config.questCards.tiers.T1.faceValueRaw};
  state.listings=[item,...[2,3].map(i=>({...item,listingId:'qcl_'+String(i).padStart(12,'0'),createdAt:item.createdAt+i}))];
  state.listingsPageSize=2;
  await login();
  await goto(page,'trade&view=buy');
  const grid=await page.locator('.offer-grid').elementHandle();
  await page.getByLabel('Sort',{exact:true}).selectOption({index:2});
  await page.getByText('Sorted within loaded listings').waitFor();
  await button('Load more').click();
  await page.locator('.listing').nth(2).waitFor();
  assert.ok(await grid.evaluate(el=>el.isConnected));
  assert.equal(await page.getByText('Sorted within loaded listings').count(),0);
  const buy=button('Buy').first();
  await buy.click();
  const sheet=page.locator('dialog.workbench[open]');
  assert.match(await sheet.innerText(),/10\.000000001 A9/);
  assert.match(await sheet.innerText(),/100 A9 before trading starter cards/);
  assert.match(await sheet.innerText(),/one starter card per round/);
  const hold=Promise.withResolvers();
  const path='**/api/market/listings/*/lock';
  await page.route(path,async route=>{
    if(route.request().method()==='POST')await hold.promise;
    await route.fallback();
  });
  try {
    const request=page.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/lock'));
    await Promise.all([request,button('Reserve and review').click()]);
    await page.keyboard.press('Escape');
    await sheet.waitFor({state:'detached'});
    assert.ok(await buy.isDisabled());
  } finally {hold.resolve();}
  await page.locator('.listing a[href="#/market/history"]').waitFor();
  assert.equal(state.requests.filter(r=>r.path.endsWith('/lock')).length,1);
  assert.equal(state.submissions.length+state.signingActions.length,0);
  await expectNoOverflow('buyer');
});

test('Starter fusion excludes duplicate and locked IDs, supports clearing and restoring a batch, and reviews a bound T2',async t=>{
  const {state,login,page,button,errors}=await openCandidate(t,'mini',options);
  const cards=starters();
  state.cards=[...cards,cards[0],{...cards[0],cardId:'qc_123456789012',status:'LOCKED_FOR_FUSION'}];
  await login();
  await goto(page,'fusion');
  await button('Fuse now').click();
  const sheet=page.locator('dialog.workbench');
  await sheet.locator('summary').click();
  assert.equal(await sheet.locator('input').count(),20);
  await button('Clear').click();
  assert.ok(await button('Review fusion').isDisabled());
  await button('Reset').click();
  await button('Review fusion').click();
  const review=page.locator('dialog.tx-review');
  await review.locator('summary').click();
  assert.deepEqual(await review.locator('li').allTextContents(),cards.slice(0,10).map(c=>c.cardId));
  assert.match(await review.innerText(),/T2 × 1 · Bound, non-tradable/);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

test('Vault and Sell agree on mixed T1 holdings and stop if the reviewed card changes source',async t=>{
  const {page,state,errors,login}=await openCandidate(t,'web',options);
  const batch=(count,offset,fields)=>Array.from({length:count},(_,i)=>
    card('qc_'+String(offset+i).padStart(12,'0'),'T1',wallet,fields));
  const regular=batch(24,100),starter=starters();
  state.cards=[...regular,...starter,starter[0],...batch(1,201,{tradable:false}),...batch(1,202,{status:'LISTED'})];
  state.listings=[{...state.listingTemplate,tier:'T1',faceValueRaw:'100000000000',askA9Raw:'5000000000'}];
  await login();
  await page.evaluate(()=>location.hash='/rewards');
  await page.locator('.member-tier[data-tier=T1]:enabled').click();
  const detail=page.locator('.trade-detail'),sale=page.locator('.trade-first');
  for(const panel of [detail,sale]){
    await panel.waitFor();
    assert.deepEqual(await panel.locator('.trade-totals strong').allTextContents(),['44','1']);
    assert.deepEqual(await panel.locator('.trade-group strong').allTextContents(),['24','20']);
    if(panel===detail)await detail.locator('a.btn[href*="view=sell"]').click();
  }
  const input=sale.locator('input');
  const choose=async(group,cards)=>{
    await sale.locator('[aria-current=true][data-group='+group+']').waitFor();
    assert.deepEqual(await sale.locator('option').evaluateAll(options=>options.map(o=>o.value)),cards.map(c=>c.cardId));
    assert.equal(await input.inputValue(),'');
    assert.equal(await sale.locator('.proceeds strong').count(),0);
  };
  await choose('regular',regular);
  await input.fill('88');
  await sale.locator('[data-group=starter]').click();
  await choose('starter',starter);
  const item=starter[7];
  await sale.locator('select').selectOption(item.cardId);
  await sale.locator('.price-chips button').first().click();
  assert.equal(await input.inputValue(),'10');
  await sale.locator('.set-price .btn.primary').click();
  const review=page.locator('.sale-review');
  assert.deepEqual(await review.locator('.bill-row strong').allTextContents(),
    ['1 Starter T1',item.cardId,'10 A9','0.4 A9','9.6 A9']);
  item.sourceKind='CHEST';
  await review.locator('.btn.primary').click();
  await review.locator('[role=status]').filter({hasText:'choose again'}).waitFor();
  await review.locator('.btn:not(.primary)').click();
  assert.equal(await input.inputValue(),'10');
  assert.equal(state.requests.filter(r=>r.path===market&&r.method==='POST').length,0);
  assert.deepEqual(errors,[]);
});
