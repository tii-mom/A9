import {CHEST_MALL_CATALOG} from '../../backend/src/chest-engine.mjs';
import {CHEST_REFERRAL_CARD_REWARDS} from '../../backend/src/quest-card-engine.mjs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyOrder} from './transactions/checkout.js';
import {wallet, team, card, fixture, payableOrder, openCandidate, activeChest} from './candidate-fixture.mjs';
function markUnpaid(state) {
  const serverNow=Math.floor(Date.now()/1000);
  Object.assign(state.orders.find(o=>o.status==='PENDING_PAYMENT'),{
    canCancel:true,serverNow,expiresAt:serverNow+600,actionReason:'READY',checkoutQuoteVersion:2
  });
}
async function waitUntil(check,label,timeout=5000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {
    if (check()) return;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail('Timed out waiting for '+label);
}

test('verifyOrder binds checkout verification to one channel and rejects stale proof',()=>{
  const raw=CHEST_MALL_CATALOG.chest_bronze;
  const sku={...raw,priceNano:BigInt(raw.priceNano),deliveryFeeNano:BigInt(raw.deliveryFeeNano),
    totalPayNano:BigInt(raw.totalPayNano),baseA9Raw:BigInt(raw.baseA9Raw),cardQuotaA9Raw:BigInt(raw.cardQuotaA9Raw)};
  const miniOnly=fixture({surface:'web',writeEnabled:true,channels:{web:false,mini:true}});
  assert.equal(verifyOrder(payableOrder(miniOnly,sku),sku,miniOnly.config,wallet,'mini').skuId,sku.skuId);
  assert.throws(()=>verifyOrder(payableOrder(miniOnly,sku),sku,miniOnly.config,wallet,'web'),/QUOTE_CHANGED/);

  const webOnly=fixture({surface:'mini',writeEnabled:true,channels:{web:true,mini:false}});
  assert.equal(verifyOrder(payableOrder(webOnly,sku),sku,webOnly.config,wallet,'web').skuId,sku.skuId);
  assert.throws(()=>verifyOrder(payableOrder(webOnly,sku),sku,webOnly.config,wallet,'mini'),/QUOTE_CHANGED/);

  const both=fixture({surface:'web',writeEnabled:true,channels:{web:true,mini:true}});
  assert.throws(()=>verifyOrder(payableOrder(both,sku),sku,both.config,wallet,'other'),/QUOTE_CHANGED/);
  both.config.syncedAt-=61000;
  assert.throws(()=>verifyOrder(payableOrder(both,sku),sku,both.config,wallet,'web'),/QUOTE_CHANGED/);
  assert.throws(()=>verifyOrder(payableOrder(both,sku),sku,both.config,wallet,'mini'),/QUOTE_CHANGED/);
});

test('full candidate web · stake, claims, chest, market, fusion, vault, language, theme and 320px layout',async t=>{
  const {page,state,errors,button,login,expectNoOverflow,origin}=
    await openCandidate(t,'web',{writeEnabled:true});
  await login();

  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').click();
  await page.locator('select').first().waitFor();
  await page.locator('select').first().selectOption('qc_000000000101');
  await button('Review stake').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/1,000 A9/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  try {await page.locator('.tx-status').filter({hasText:'Stake confirmed. Cards used.'}).waitFor();}
  catch (error) {
    throw new Error('Stake submit did not confirm: '+JSON.stringify({
      status:await page.locator('.tx-status').innerText(),
      requests:state.requests.slice(-8).map(item=>item.method+' '+item.path),
      errors,
    }),{cause:error});
  }
  await button('Claim unlocked A9').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  await button('Exit early').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();

  await page.locator('header nav a[href="#/market"]').click();
  await page.locator('[data-chest="chest_bronze"]').click();
  await button('Create order').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/1\.05 GRAM/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.instant-panel[data-state=done]').filter({hasText:'T2 × 3'}).waitFor();
  await page.locator('.instant-panel .moment-close').click();

  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.locator('.m-subtabs a[href$="view=buy"]').click();
  await button('Buy').click();
  await button('Reserve and review').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/Review both transfers/);
  assert.match(await page.locator('.tx-dialog').innerText(),/96 A9/);
  assert.match(await page.locator('.tx-dialog').innerText(),/4 A9/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await page.locator('.tx-status').filter({hasText:'Trade completed'}).waitFor();

  await page.locator('.m-tabs a[href$="fusion"]').click();
  await button('Fuse now').click();
  await button('Review fusion').click();
  const cardsToFuse=page.locator('.tx-dialog .review-cards');
  assert.equal(await cardsToFuse.locator('summary strong').innerText(),'T1 × 10');
  await cardsToFuse.locator('summary').click();
  const consumed=await cardsToFuse.locator('li').allInnerTexts();
  assert.equal(consumed.length,10);
  assert.equal(new Set(consumed).size,10);
  for (const id of consumed) assert.match(id,/^qc_[a-f0-9]{12}$/);
  await cardsToFuse.locator('summary').click();
  assert.match(await page.locator('.tx-dialog').innerText(),/5 A9/);
  await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  try {await page.locator('.tx-status').filter({hasText:'Verified and issued T2'}).waitFor();}
  catch (error) {
    throw new Error('Fusion submit did not confirm: '+JSON.stringify({
      status:await page.locator('.tx-status').innerText(),
      requests:state.requests.slice(-8).map(item=>item.method+' '+item.path),
      errors,
    }),{cause:error});
  }

  await page.locator('.fusion-result .moment-next').filter({hasText:/more eligible T2|Enough cards/}).waitFor();
  await page.locator('.fusion-result .primary').click();
  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.locator('.m-subtabs a[href$="view=sell"]').click();
  const price=page.locator('.tx-list input').first();
  await price.fill('0.5');
  await page.getByText('Minimum 1 A9. Up to 9 decimal places.').waitFor();
  await price.fill('120.5');
  await page.locator('.set-price .btn').first().click();
  await page.locator('.sale-review .btn.primary').click();
  await page.getByText('Listed',{exact:true}).waitFor();
  await page.locator('.m-subtabs a[href$="view=orders"]').click();
  await button('My listings').click();
  await button('Cancel listing').click();
  await button('Confirm cancellation').click();
  await page.getByText('Cancelled',{exact:true}).waitFor();

  markUnpaid(state);
  await page.locator('header nav a[href="#/rewards"]').click();
  await page.getByRole('heading',{name:'My vault'}).waitFor();
  const issued=page.locator('.tx-vault .tx-item').filter({has:page.locator('.order-status',{hasText:'Received · Cards issued'})});
  await issued.locator('details.refs > summary').click();
  assert.match(await issued.locator('details.refs').innerText(),/1,500 A9/);
  await button('Cancel order').click();
  assert.equal(state.requests.filter(item=>item.path.startsWith('/api/presale/orders/')&&item.method==='POST').length,0);
  await button('I have not paid · Cancel').click();
  await page.locator('#chest-orders').getByText('Closed',{exact:true}).filter({visible:true}).waitFor();

  await page.locator('[data-action=language]').click();
  assert.equal(await page.locator('html').getAttribute('lang'),'zh-CN');
  await page.getByRole('heading',{name:'我的金库'}).waitFor();
  await page.locator('#chest-orders').getByText('已关闭',{exact:true}).filter({visible:true}).waitFor();
  await page.locator('[data-action=theme]').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  assert.match(page.url(),/lang=zh/);
  assert.match(page.url(),/theme=light/);

  await page.setViewportSize({width:320,height:568});
  for(const hash of ['#/market','#/market?tab=trade&view=buy','#/market?tab=fusion','#/rewards']){
    await page.goto(origin+'/'+hash);
    await page.locator('header').waitFor();
    await page.waitForTimeout(50);
    await expectNoOverflow('candidate '+hash+' at 320px');
  }
  await page.locator('header nav a[href="#/market"]').click();
  await page.locator('[data-chest="chest_bronze"]').click();
  const sheet=await page.locator('#modal .sheet').boundingBox();
  assert.ok(sheet&&sheet.x>=0&&sheet.x+sheet.width<=320.5,'candidate chest dialog fits 320px viewport');

  assert.deepEqual(state.signingActions,['stake','claim','early_exit','presale','card_market','card_fuse']);
  assert.equal(state.submissions.length,6);
  assert.ok(state.requests.some(item=>item.path==='/api/market/listings'&&item.method==='POST'));
  assert.ok(state.requests.some(item=>item.path.endsWith('/cancel')&&item.method==='POST'));
  assert.deepEqual(errors,[]);
});

test('candidate mini enables GRAM checkout with in-memory bearer and keeps safe exits independent',async t=>{
  const {view,state,errors,button,login,expectNoOverflow}=
    await openCandidate(t,'mini',{writeEnabled:true,channels:{web:false,mini:true},viewport:{width:320,height:568}});
  await login();

  await view.locator('header nav a[href="#/round"]').click();
  await view.locator('[data-action=my-stakes]').click();
  await view.locator('select').first().waitFor();
  await view.locator('select').first().selectOption('qc_000000000101');
  await button('Review stake').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.tx-status').filter({hasText:'Stake confirmed. Cards used.'}).waitFor();

  for (const name of ['Claim unlocked A9','Exit early']) {
    await button(name).click();
    await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
    await view.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  }

  await view.locator('header nav a[href="#/market"]').click();
  await view.locator('[data-chest="chest_bronze"]').click();
  await button('Create order').click();
  assert.match(await view.locator('.tx-dialog').innerText(),/1\.05 GRAM/);
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.instant-panel[data-state=done]').filter({hasText:'T2 × 3'}).waitFor();
  await view.locator('.instant-panel .moment-close').click();

  await view.locator('.m-tabs a[href$="trade"]').click();
  await view.locator('.m-subtabs a[href$="view=buy"]').click();
  await button('Buy').click();
  await button('Reserve and review').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.tx-status').filter({hasText:'Trade completed'}).waitFor();

  await view.locator('.m-tabs a[href$="fusion"]').click();
  await button('Fuse now').click();
  await button('Review fusion').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await view.locator('.tx-status').filter({hasText:'Verified and issued T2'}).waitFor();

  assert.deepEqual(state.signingActions,['stake','claim','early_exit','presale','card_market','card_fuse']);
  assert.equal(state.submissions.length,6);
  const sessions=state.requests.filter(item=>item.method==='GET'&&item.path==='/api/auth/session');
  assert.ok(sessions.length>0);
  for (const request of sessions) {
    assert.equal(request.headers.authorization,'Bearer '+'ab'.repeat(32));
    assert.equal(request.headers.cookie,undefined);
  }
  const reviews=state.requests.filter(item=>item.method==='POST'&&item.path==='/api/wallet/signing-review');
  assert.ok(reviews.length>=6);
  for (const request of reviews) {
    assert.equal(request.headers.authorization,'Bearer '+'ab'.repeat(32));
    assert.equal(request.headers.cookie,undefined);
  }
  assert.deepEqual(await view.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
  await expectNoOverflow('enabled mini vault at 320px');
  assert.deepEqual(errors,[]);
});

test('candidate mini keeps new payments read-only when the mini channel is closed, even if web is open',async t=>{
  const {page,state,errors,button,login,expectNoOverflow}=
    await openCandidate(t,'mini',{writeEnabled:true,channels:{web:true,mini:false},viewport:{width:320,height:568}});
  await login();

  await page.locator('[data-chest="chest_bronze"]').click();
  assert.equal(await button('Create order').count(),0);
  assert.match(await page.locator('#modal').innerText(),/Ordering unavailable\. Do not send funds/);
  await page.keyboard.press('Escape');

  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.locator('.m-subtabs a[href$="view=buy"]').click();
  await page.getByText('View only. Trading paused.').first().waitFor();
  assert.equal(await button('Reserve and review').count(),0);
  await page.locator('.listing-info').click();
  await page.locator('.workbench summary').click();
  await page.getByText('qc_000000000301',{exact:true}).waitFor();
  await page.keyboard.press('Escape');

  await page.locator('.m-tabs a[href$="fusion"]').click();
  await page.getByText('View only. Trading paused.').first().waitFor();
  assert.equal(await button('Review fusion').count(),0);
  assert.equal(await button('Fuse now').count(),0);

  markUnpaid(state);
  await page.locator('header nav a[href="#/rewards"]').click();
  await button('Cancel order').click();
  assert.equal(state.requests.filter(item=>item.path.startsWith('/api/presale/orders/')&&item.method==='POST').length,0);
  await button('I have not paid · Cancel').click();
  await page.locator('#chest-orders').getByText('Closed',{exact:true}).filter({visible:true}).waitFor();

  await page.locator('[data-action=language]').click();
  assert.equal(await page.locator('html').getAttribute('lang'),'zh-CN');
  assert.match(await page.getByRole('heading',{name:'我的金库'}).innerText(),/我的金库/);
  await page.locator('[data-action=theme]').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  await expectNoOverflow('mini vault at 320px');

  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').click();
  await page.locator('main>.tx-list').waitFor();
  state.tickets.push(structuredClone(state.exitTicket));
  await button('刷新状态').click();
  await button('普通领取').waitFor();
  await button('提前解押').waitFor();

  await button('普通领取').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'复核并打开钱包',exact:true}).click();
  await waitUntil(()=>state.signingActions.includes('claim'),'mini ordinary claim signing review');
  await page.locator('.tx-status').filter({hasText:'已提交到钱包。请核对锁仓记录和钱包收款记录。'}).waitFor();

  await button('提前解押').click();
  await page.locator('.tx-dialog').getByRole('button',{name:'复核并打开钱包',exact:true}).click();
  await waitUntil(()=>state.signingActions.includes('early_exit'),'mini early exit signing review');
  await page.locator('.tx-status').filter({hasText:'已提交到钱包。请核对锁仓记录和钱包收款记录。'}).waitFor();

  assert.equal(state.submissions.length,2);
  assert.deepEqual(state.signingActions,['claim','early_exit']);
  assert.deepEqual(errors,[]);
});

test('candidate web cannot borrow an open mini channel and keeps records, cancellations and existing tickets working',async t=>{
  const {page,state,errors,button,login,expectNoOverflow}=
    await openCandidate(t,'web',{writeEnabled:true,channels:{web:false,mini:true}});
  await login();

  await page.locator('[data-chest="chest_bronze"]').click();
  assert.equal(await button('Create order').count(),0);
  assert.match(await page.locator('#modal').innerText(),/Ordering unavailable\. Do not send funds/);
  await page.keyboard.press('Escape');

  await page.locator('.m-tabs a[href$="trade"]').click();
  await page.getByText('View only. Trading paused.').first().waitFor();
  assert.equal(await button('Reserve and review').count(),0);
  await page.locator('.m-tabs a[href$="fusion"]').click();
  assert.equal(await button('Review fusion').count(),0);
  assert.equal(await button('Fuse now').count(),0);

  markUnpaid(state);
  await page.locator('header nav a[href="#/rewards"]').click();
  await button('Cancel order').click();
  assert.equal(state.requests.filter(item=>item.path.startsWith('/api/presale/orders/')&&item.method==='POST').length,0);
  await button('I have not paid · Cancel').click();
  await page.locator('#chest-orders').getByText('Closed',{exact:true}).filter({visible:true}).waitFor();
  await expectNoOverflow('disabled candidate vault');

  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').click();
  await page.locator('.tx-list').first().waitFor();
  state.tickets.push(structuredClone(state.exitTicket));
  await button('Refresh').click();
  for (const name of ['Claim unlocked A9','Exit early']) {
    const before=state.signingActions.length;
    await button(name).click();
    await page.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
    await waitUntil(()=>state.signingActions.length===before+1,name+' signing review');
    await page.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  }
  assert.equal(state.submissions.length,2);
  assert.deepEqual(state.signingActions,['claim','early_exit']);
  assert.equal(state.requests.some(item=>item.method==='POST'&&[
    '/api/presale/intent','/api/cards/payment-intents','/api/market/listings','/api/cards/stake-intent',
  ].includes(item.path)),false,'disabled web must not open a new payment or stake intent');
  assert.deepEqual(errors,[]);
});

test('candidate web requires a top-level window for new payments while existing exits remain available',async t=>{
  const {page,view,state,errors,button,login}=
    await openCandidate(t,'web',{writeEnabled:true,channels:{web:true,mini:true},embedded:true});
  await login();

  await view.locator('[data-chest="chest_bronze"]').click();
  assert.equal(await button('Create order').count(),0);
  assert.match(await view.locator('#modal').innerText(),/Ordering unavailable\. Do not send funds/);
  await page.keyboard.press('Escape');

  await view.locator('.m-tabs a[href$="trade"]').click();
  await view.locator('.m-subtabs a[href$="view=buy"]').click();
  await view.getByText('View only. Trading paused.').first().waitFor();
  assert.equal(await button('Reserve and review').count(),0);

  state.tickets.push(structuredClone(state.exitTicket));
  await view.locator('header nav a[href="#/round"]').click();
  await view.locator('[data-action=my-stakes]').click();
  await button('Claim unlocked A9').click();
  await view.locator('.tx-dialog').getByRole('button',{name:'Verify and open wallet',exact:true}).click();
  await waitUntil(()=>state.signingActions.includes('claim'),'embedded web ordinary claim');
  await view.locator('.tx-status').filter({hasText:'Submitted to wallet'}).waitFor();
  assert.equal(state.signingActions.includes('presale'),false);
  assert.equal(state.signingActions.includes('card_market'),false);
  assert.deepEqual(errors,[]);
});


test('signed vault · true amounts, private display, tier detail and fusion route are read-only',async t=>{
  const {page,state,login,expectNoOverflow,errors}=await openCandidate(t,'web');
  await login();
  await page.locator('header nav a[href="#/rewards"]').click();
  const amount=page.locator('.member-amount');
  await amount.waitFor();
  assert.equal(await amount.innerText(),'1,100 A9');
  assert.equal(await page.locator('.member-dial b').textContent(),'100%');
  await page.locator('.member-wallet .privacy').click();
  assert.doesNotMatch(await amount.textContent(),/1,100/);
  assert.equal(await page.locator('.member-dial b').textContent(),'—');
  await page.locator('.member-wallet .privacy').click();
  assert.match(await amount.textContent(),/1,100/);
  const tiers=page.locator('.member-tier');
  await tiers.first().waitFor();
  assert.equal(await tiers.count(),5);
  assert.match(await tiers.first().getAttribute('aria-label'),/Owned × 10/);
  assert.match(await tiers.last().getAttribute('aria-label'),/None/);
  for(const width of [320,375,390,760,820,1380]){
    await page.setViewportSize({width,height:844});
    await expectNoOverflow('vault '+width);
    assert.equal(await tiers.evaluateAll(nodes=>new Set(nodes.map(n=>n.getBoundingClientRect().y)).size),1);
  }
  await tiers.first().click();
  await page.locator('dialog.workbench').getByText('Tradable').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.member-assets a[href="#/market?tab=fusion"]').click();
  await page.locator('.m-tabs a[aria-current][href$="tab=fusion"]').waitFor();
  assert.equal(state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

for (const surface of ['web','mini']) test(surface+' · referral, assist, welcome claim and six chest shares stay separate from checkout',async t=>{
  const mini=surface==='mini';
  const {page,origin,state,errors,expectNoOverflow}=await openCandidate(t,surface,{
    deferNavigation:true,viewport:mini?{width:390,height:844}:{width:1380,height:900},
  });
  const calls=path=>state.requests.filter(r=>r.path===path);
  state.freeChests=[activeChest(),{...activeChest(),status:'READY',chestId:'ch_ffffffffffff'}];
  state.newbie={newbieClaimed:false,newbieQuota:{claimable:true,perUserCount:20}};
  const drops=structuredClone(CHEST_REFERRAL_CARD_REWARDS);
  drops.chest_bronze=[{tier:'T3',count:6}];
  state.config.questCards.chestReferralDrops=drops;
  await page.addInitScript(mini=>{
    window.shared=[];
    if (mini) window.Telegram={WebApp:{openTelegramLink:url=>shared.push(new URL(url).searchParams.get('url'))}};
    else Object.defineProperty(navigator,'share',{value:async ({url})=>shared.push(url)});
  },mini);
  await page.goto(origin+'/?lang=zh'+(mini?'#tgWebAppStartParam=assist_ch_123456789abc_ABC123':'#/rewards?chestId=ch_123456789abc&ref=ABC123'));
  await page.locator('.tx-vault').waitFor();
  assert.equal(state.requests.some(r=>r.method!=='GET'||!['/api/config','/api/rounds','/api/cards/supply-transparency','/api/auth/session'].includes(r.path)),false);
  await page.locator('[data-wallet]').click();
  await page.locator('.gift-banner.newbie').waitFor();
  const assist='/api/chests/ch_123456789abc/assist';
  await page.locator('.gift-banner.assist').waitFor();
  assert.deepEqual(calls('/api/referral/attribution').map(r=>r.body),[{ref:'ABC123'}]);
  assert.equal(calls(assist).length,0);
  await expectNoOverflow('assist card');
  await page.locator('.gift-banner.assist button').click();
  await page.locator('.gift-banner.assist').waitFor({state:'detached'});
  assert.deepEqual(calls(assist).map(r=>r.body),[{walletAddress:wallet}]);
  const share=page.locator('.tx-item .share-action');
  await share.waitFor();
  assert.equal(await share.count(),1);
  await share.click();
  assert.equal(await page.evaluate(()=>shared[0]),mini?'https://t.me/A9_TonBot?startapp=assist_ch_abcdef123456_CAND01':
    'https://a9.lat/#/rewards?chestId=ch_abcdef123456&ref=CAND01');
  await page.evaluate(()=>location.hash='/round');
  await page.locator('.tx-quest').waitFor();
  assert.equal(await page.locator('.newbie').count(),0);
  await page.evaluate(()=>location.hash='/rewards?view=benefits');
  await page.locator('.newbie button').click();
  await page.locator('.newbie-result').waitFor();
  assert.equal(await page.locator('.gift-card').count(),20);
  await page.keyboard.press('Escape');
  await waitUntil(()=>state.newbie.newbieClaimed,'gift claimed');
  await page.locator('.newbie').waitFor({state:'detached'});
  assert.equal(calls('/api/cards/claim-newbie').length,1);
  state.freeChests=[];
  await page.locator('.refresh-vault').click();
  await page.locator('.gift-banner.starter button').click();
  await page.locator('.tx-item .share-action').waitFor();
  assert.equal(await page.locator('.gift-banner').count(),0);
  await page.evaluate(()=>location.hash='/team');
  await page.locator('.drop-row').first().waitFor();
  assert.equal(await page.locator('.drop-row').count(),6);
  assert.equal(await page.locator('.drop-row strong').first().innerText(),'T3 × 6');
  await page.locator('.drop-row .share-action').first().click();
  await expectNoOverflow('team rewards');
  await page.evaluate(()=>location.hash='/market');
  await page.locator('.chest-offer').first().waitFor();
  assert.equal(await page.locator('.chest-offer').count(),6);
  // The supply read starts only on intersection. Finish it in this document
  // before changing documents, keeping requestfailed and HTTP errors observable.
  await page.locator('.supply').scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>performance.getEntriesByType('resource').some(r=>r.name.endsWith('/api/cards/supply-transparency')));
  const bronze=page.locator('[data-sku="chest_bronze"]');
  assert.equal(await bronze.locator('.referral-strip strong').innerText(),'T3 × 6');
  await bronze.locator('.share-action').click();
  assert.equal(await page.locator('dialog[open]').count(),0);
  await bronze.locator('[data-chest]').click();
  await page.locator('dialog .share-action').click();
  assert.equal(await page.locator('dialog .referral-strip strong').innerText(),'T3 × 6');
  assert.deepEqual(await page.evaluate(()=>shared.slice(1)),Array(3).fill(mini?
    'https://t.me/A9_TonBot?startapp=shop_chest_bronze_CAND01':'https://a9.lat/#/market?sku=chest_bronze&ref=CAND01'));
  await expectNoOverflow('market shares');
  await page.goto(origin+'/?lang=en'+(mini?'#tgWebAppStartParam=shop_chest_bronze_CAND01':'#/market?sku=chest_bronze&ref=CAND01'));
  await page.locator('dialog[open] .referral-strip').waitFor();
  assert.equal(calls('/api/referral/attribution').length,1);
  assert.equal(calls('/api/presale/intent').length+state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

test('guest and signed-in links · safe copy fallback, inactive wallet, first referral and self guards',async t=>{
  const {page,state,origin,errors}=await openCandidate(t,'web',{deferNavigation:true,viewport:{width:390,height:844}});
  state.config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
  state.assistError='WALLET_NOT_ACTIVE';
  state.freeChests=[activeChest()];
  state.newbie={newbieClaimed:false,newbieQuota:{claimable:false,perUserCount:20,remainingCount:1}};
  await page.goto(origin+'/?lang=zh#/team?ref=FIRST1');
  await page.locator('.drop-row').first().waitFor();
  const publicOnly=state.requests.filter(r=>!['/api/cards/supply-transparency','/api/auth/session'].includes(r.path));
  assert.deepEqual([...new Set(publicOnly.map(r=>r.path))].sort(),['/api/config','/api/rounds']);
  assert.ok(state.requests.every(r=>r.method==='GET' && !r.headers.authorization && !r.headers.cookie));
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'share',{value:undefined});
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value;}}});
    location.hash='/rewards?chestId=ch_123456789abc&ref=SECOND';
  });
  await page.locator('.tx-vault [data-connect]').click();
  await page.locator('.gift-banner.assist button').click();
  await page.locator('.tx-status').filter({hasText:'激活 TON 钱包'}).waitFor();
  await page.locator('.tx-item .share-action').click();
  assert.equal(await page.evaluate(()=>window.copied),'https://a9.lat/#/rewards?chestId=ch_abcdef123456&ref=CAND01');
  await page.evaluate(()=>location.hash='/rewards?chestId=ch_abcdef123456&ref=CAND01');
  await page.locator('.gift-banner.assist').waitFor({state:'detached'});
  await page.locator('.member-tier').first().waitFor();
  assert.equal(await page.locator('.gift-banner.newbie').count(),0);
  assert.deepEqual(state.requests.filter(r=>r.path==='/api/referral/attribution').map(r=>r.body),[{ref:'FIRST1'}]);
  assert.equal(state.requests.filter(r=>r.path.endsWith('/assist')).length,1);
  assert.equal(state.submissions.length,0);
  // Chromium reports the intentional HTTP 400 for an inactive TON wallet.
  assert.deepEqual(errors.filter(line=>!/^Failed to load resource: .*status of 400\b/.test(line)),[]);
});

test('Mini vault · localized free chest progress and a single missing Telegram identity hint',async t=>{
  const {page,state,login,errors,expectNoOverflow}=await openCandidate(t,'mini');
  state.freeChests=['ACTIVE','LOCKED','READY','OPENED','EXPIRED','UNRECOGNIZED'].map((status,index)=>({
    ...activeChest(),status,chestId:'ch_'+String(index).padStart(12,'0'),
  }));
  await login();
  await page.evaluate(()=>location.hash='/rewards');
  for (const zh of [false,true]) {
    if (zh) await page.locator('[data-action=language]').click();
    await page.locator('[data-view=benefits]').click();
    const free=page.locator('.tx-block').filter({has:page.getByRole('heading',{name:zh?'输入助力码帮好友':'Free chests & assists',exact:true})});
    const alerts=page.locator('.tx-block').filter({has:page.getByRole('heading',{name:zh?'设置与通知':'Alerts & settings'})});
    await free.locator('.tx-item').last().waitFor();

    const labels=zh?['进行中','待解锁','可开启','已开启','已关闭','状态待核实']:
      ['In progress','Locked','Ready to open','Opened','Closed','Status unavailable'];
    assert.deepEqual(await free.locator('.tx-item .bill-row:first-child strong').allTextContents(),
      labels.map(label=>label+' · 1/3'));
    assert.equal(await free.locator('.tx-item .share-action').count(),1);
    assert.equal(await free.getByRole('button',{name:zh?'箱子已入库 · 暂未开放':'In Vault · Opening paused',exact:true}).count(),1);
    await page.locator('[data-view=settings]').click();
    await alerts.locator('p').filter({hasText:/Loading|正在读取/}).waitFor({state:'detached'});
    await alerts.locator('p').filter({hasText:'a9.lat'}).waitFor();
    assert.deepEqual(await alerts.locator('p').allTextContents(),[zh?
      '请在 Telegram 内重新打开 A9 以开启通知与支付，或改用网页版 a9.lat。':
      'Reopen A9 in Telegram to enable alerts and payments, or use a9.lat in your browser.']);
    await expectNoOverflow('free chest labels');
  }
  assert.equal(state.requests.some(r=>r.method==='POST'&&!r.path.startsWith('/api/auth/')),false);
  assert.deepEqual(errors,[]);
});

for(const surface of ['web','mini']) test('V4 · '+surface+' · verified receipt, reduced motion, private poster export and safe return',async t=>{
  const {page,state,origin,login,button,errors,expectNoOverflow}=await openCandidate(t,surface);
  state.config.questCards.chestReferralDrops=CHEST_REFERRAL_CARD_REWARDS;
  Object.assign(state.orders[0],payableOrder(state,CHEST_MALL_CATALOG.chest_bronze),{paymentAvailable:false,status:'PAYOUT_SENT',inboundTxHash:'92'.repeat(32)});
  await login();
  const go=path=>page.evaluate(p=>location.hash='/'+p,path);
  await go('rewards');
  await page.locator('.delivery-steps li:nth-child(2)[aria-current=step]').first().waitFor();
  assert.equal(await page.locator('.moment').count(),0);
  Object.assign(state.orders[0],{status:'COMPLETED',cardDeliveryStatus:'DONE',
    payoutTxHash:'94'.repeat(32),issuedCards:[{tier:'T2'},{tier:'T2'},{tier:'T2'}]});
  await button('Refresh records').click();
  const popup=page.locator('.delivery[open]');
  const receiptSummary=page.locator('#chest-orders details summary').filter({hasText:'Received'}).first();
  await receiptSummary.waitFor();
  assert.equal(await popup.count(),0); // History never autoplays.
  await receiptSummary.click();
  await page.locator('.delivery-steps li:nth-child(3)[aria-current=step]').first().waitFor();
  await button('View receipt').click();
  await popup.waitFor();
  assert.match(await popup.innerText(),/T2 × 3/);
  assert.equal(await popup.locator('.moment-bot').getAttribute('href'),'https://t.me/A9_TonBot');
  assert.equal(await popup.locator('.moment-art').evaluate(el=>el.getAnimations({subtree:true}).length),0);
  assert.equal(await popup.locator('.moment-card').count(),3);
  await expectNoOverflow('delivery');
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'canShare',{value:({files})=>files.length===1});
    Object.defineProperty(navigator,'share',{value:async({files})=>{window.sharedPNG=files[0].type;}});
  });
  const poster=page.locator('dialog.poster[open]');
  await popup.locator('.make-poster').click();
  await poster.waitFor({timeout:15000});
  assert.deepEqual(await poster.locator('img').evaluate(i=>[i.naturalWidth,i.naturalHeight]),[1080,1440]);
  await poster.getByRole('button',{name:'Share poster'}).click();
  assert.equal(await page.evaluate(()=>window.sharedPNG),'image/png');
  if(surface==='web'){
    const [download]=await Promise.all([page.waitForEvent('download'),poster.locator('a[download]').click()]);
    const png=await readFile(await download.path());
    assert.equal(download.suggestedFilename(),'A9-bronze-CAND01.png');
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[1080,1440]);
  }else{
    await poster.getByRole('button',{name:'Save to Photos'}).tap();
    assert.equal(await poster.locator('[role=status]').innerText(),'Check your photos.');
  }
  await poster.locator('.moment-close').click();
  await popup.locator('.moment-close').click();
  const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname.startsWith('/api/presale/orders/')&&r.ok());
  await button('Refresh records').click();
  await refreshed;
  await receiptSummary.waitFor();
  // A refreshed completed row is compact. Open its receipt before checking the final step.
  if (!await receiptSummary.evaluate(s=>s.closest('details').open)) await receiptSummary.click();
  await page.locator('.delivery-steps li:nth-child(3)[aria-current=step]').first().waitFor();
  assert.equal(await page.locator('dialog.moment[open]').count(),0);
  await go('team');
  await page.locator('.make-poster').click();
  await poster.waitFor({timeout:15000});
  await expectNoOverflow('invite poster');
  await poster.locator('.moment-close').click();
  await go('round?practice=1');
  await page.locator('.tx-quest').waitFor();
  assert.equal(await page.locator('dialog[open], [data-practice]').count(),0);
  assert.equal(new URL(page.url()).origin,origin);
  assert.equal(state.submissions.length+state.signingActions.length,0);
  assert.deepEqual(errors,[]);
});

test('V4 · supply is a separate anonymous read, optional and shared between renders',async t=>{
  const pools=Array.from({length:5},(_,i)=>({tier:'T'+(i+1),poolKey:'T'+(i+1)+'_TRADABLE',
    tradable:true,maxSupply:100,mintedCount:89,reservedCount:4,remainingCount:11,availableCount:7}));
  pools[0]={...pools[0],reservedCount:0,availableCount:11};
  pools[1]={...pools[1],reservedCount:1,availableCount:10};
  const supply={migrationRequired:false,batch:{batchId:'batch_1'},pools,conservation:{
    tradableMaxSupplyCards:500,tradableOriginalMintedCards:445,tradableRemainingCards:55}};
  const {page,state,errors}=await openCandidate(t,'web',{supply});
  const reads=()=>state.requests.filter(r=>r.path==='/api/cards/supply-transparency');
  const panel=page.locator('.supply');
  await panel.scrollIntoViewIfNeeded();
  await panel.locator('progress').first().waitFor();
  assert.equal(await panel.locator('progress[value="7"][max="100"]').count(),3);
  assert.equal(await panel.locator('.low em').count(),4);
  assert.equal(await panel.locator('.low progress[value="10"]').count(),1);
  const colors=()=>panel.locator('progress').evaluateAll(bars=>bars.map(bar=>getComputedStyle(bar).getPropertyValue('--stock').trim()));
  for(const low of ['#ffb64e','#994305']) {
    assert.deepEqual(await colors(),['#31f92e',low,low,low,low]);
    await page.locator('header [data-action=theme]').click();
    await panel.locator('progress').first().waitFor();
  }
  const before=reads().length;
  assert.ok(before>=1 && reads().every(r=>r.method==='GET'&&!r.headers.authorization&&!r.headers.cookie&&!r.headers.referer));
  await page.evaluate(()=>location.hash='/team');
  await page.locator('.tx-squad').waitFor();
  await page.evaluate(()=>location.hash='/market');
  await panel.scrollIntoViewIfNeeded();
  await panel.locator('progress').first().waitFor();
  assert.equal(reads().length,before);
  for (const response of [{migrationRequired:true},{...supply,stale:true,degraded:true,ageSec:18}]) {
    state.supply=response;
    await page.reload();
    await panel.scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>performance.getEntriesByType('resource').some(r=>r.name.endsWith('/api/cards/supply-transparency')));
    assert.equal(await panel.innerText(),'');
    assert.equal(await page.locator('[data-chest]').count(),6);
  }
  assert.deepEqual(errors,[]);
});

for (const surface of ['web','mini']) test(surface+' · genesis proof reuses the public read, copy and explorer',async t=>{
  const pools=Array.from({length:5},(_,i)=>({tier:'T'+(i+1),poolKey:'T'+(i+1)+'_TRADABLE',
    tradable:true,maxSupply:100,mintedCount:0,reservedCount:0,remainingCount:100,availableCount:100}));
  const anchor={anchorKind:'GENESIS_CAP_COMMITMENT',batchId:'batch_1',snapshotSeq:0,roundId:null,
    merkleRoot:'0'.repeat(64),anchoredAt:100,chainTxHash:'a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f',
    anchorAddress:'EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv',
    payloadSha256:'8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05'};
  const supply={migrationRequired:false,batch:{batchId:'batch_1'},pools,anchors:[anchor],conservation:{
    tradableMaxSupplyCards:500,tradableOriginalMintedCards:0,tradableRemainingCards:500}};
  const {page,state,errors,origin,expectNoOverflow}=await openCandidate(t,surface,{supply,deferNavigation:true});
  Object.assign(state.config.contracts,{roundController:'EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J',
    jettonMaster:'EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT',adminRenounced:true});
  for(const round of state.rounds) round.controller=state.config.contracts.roundController;
  await page.goto(origin+'/?lang=en&theme=dark#/round');
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>window.copied=text}}));
  const proof=page.locator('dialog .verify-project .genesis');
  for (const label of ['First batch card limits','首批冲关卡上限']) {
    assert.equal(await page.locator('main .verify-project').count(),0);
    await page.locator('[data-action=guide]').click();
    await page.locator('.start-guide [data-action=about]').click();
    await proof.locator('[data-match=true]').waitFor();
    await proof.waitFor();
    assert.equal(await proof.locator('strong').first().textContent(),label);
    assert.match(await proof.locator('small').textContent(),/360,880.*1,000,000/);
    assert.doesNotMatch(await proof.innerText(),/A9_CARD_V1|batch_1|SHA-256/);
    assert.equal(await proof.locator('a').getAttribute('href'),'https://tonviewer.com/transaction/'+anchor.chainTxHash);
    for (const id of [anchor.payloadSha256,anchor.chainTxHash]) {
      await proof.locator('[data-copy-ref="'+id+'"]').click();
      assert.equal(await page.evaluate(()=>window.copied),id);
    }
    await expectNoOverflow('genesis');
    await page.keyboard.press('Escape');
    if (label.startsWith('First')) {
      await page.locator('header [data-action=theme]').first().click();
      await page.locator('[data-action=language]').first().click();
    }
  }
  assert.equal(state.requests.filter(r=>r.path==='/api/cards/supply-transparency').length,1);
  assert.deepEqual(errors,[]);
});

test('V4 · private reads, exact balance privacy, squad guidance and copying the full original stake ID without submission',async t=>{
  const {page,state,login,errors,expectNoOverflow}=await openCandidate(t,'web',{viewport:{width:390,height:844}});
  const go=route=>page.evaluate(p=>location.hash='/'+p,route);
  const id='qsi_123456789abc';
  state.balance='112345678912';
  state.team={name:'My squad',teamId:'A9-SQUAD-01',bindStatus:'VERIFYING',captainWallet:wallet,memberCount:3};
  state.pendingStakeIntents=[{intentId:id,walletKey:wallet,roundId:2,totalFaceRaw:'1000000000000',reconciliationStatus:'PENDING'}];
  await login();
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>window.copied=text}}));
  await go('team');
  const profile=page.locator('.member-squad');
  await profile.getByText('Admin check pending',{exact:true}).waitFor();
  assert.doesNotMatch(await profile.innerText(),/VERIFYING/);
  const join=page.locator('form[aria-label="Join squad"] input[name=teamId]');
  await join.fill(' A9- \tSQUAD- 01 ');
  assert.equal(await join.inputValue(),state.team.teamId);
  assert.equal(await page.locator('form:has([name=tgChatId]) [name=teamId]').inputValue(),state.team.teamId);
  assert.match(await page.locator('#guide-tgChatId').innerText(),/@A9_TonBot.*-100/);
  for(const width of [320,390,820,1380]){
    await page.setViewportSize({width,height:844});
    await expectNoOverflow('squad form at '+width);
    const crest=await profile.locator('.crest').boundingBox();
    const copy=await profile.locator('[data-copy-ref]').boundingBox();
    assert.ok(crest.y+crest.height<=copy.y,'squad ID must stay clear of the emblem');
  }
  await page.setViewportSize({width:390,height:844});
  const gate=Promise.withResolvers();
  state.balanceGate=gate.promise;
  await go('rewards');
  const skeleton=page.locator('.member-wallet .loading-sheen');
  await skeleton.waitFor();
  assert.equal(await skeleton.evaluate(node=>getComputedStyle(node,'::after').animationName),'none');
  gate.resolve();
  const amount=page.locator('.member-amount');
  await amount.waitFor();
  assert.match(await amount.textContent(),/≈112\.34 A9/);
  assert.equal(await amount.getAttribute('title'),'112.345678912 A9');
  await page.evaluate(()=>{
    window.originalDial=document.querySelector('.member-dial');
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await page.locator('.member-amount').isVisible(),false);
  state.gramNano='32061948273';
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{configurable:true,value:false});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await page.locator('.gram[title="32.061948273 GRAM"]').innerText(),'≈32.06 GRAM');
  state.gramNano='1';
  await page.locator('.refresh-vault').click();
  assert.equal(await page.locator('.gram[title="0.000000001 GRAM"]').innerText(),'<0.01 GRAM');
  assert.ok(await page.evaluate(()=>window.originalDial===document.querySelector('.member-dial')));
  await page.locator('.member-wallet .privacy').click();
  assert.equal(await page.locator('.gram').getAttribute('title'),null);
  for(const attr of ['title','aria-label','tabindex'])assert.equal(await amount.getAttribute(attr),null);
  assert.doesNotMatch(await page.locator('.member-wallet').innerHTML(),/112\.34/);
  await go('round?view=stakes');
  const copy=page.locator('[data-copy-ref="'+id+'"]');
  await copy.waitFor();
  assert.equal(await copy.locator('..').locator('b').innerText(),'qsi_12…789abc');
  await copy.click();
  assert.equal(await page.evaluate(()=>window.copied),id);
  await go('market?tab=fusion');
  await page.locator('.fusion-hint').waitFor();
  assert.match(await page.locator('.fusion-hint').innerText(),/3 cards.*10×/);
  assert.deepEqual(state.signingActions,[]);
  assert.deepEqual(errors,[]);
});

test('verified pre-round keeps inventory recovery and skips the unused portfolio, team and market stay separate',async t=>{
  const {page,state,login,errors,origin}=await openCandidate(t,'web',{deferNavigation:true});
  state.config.poolState.currentRoundId=0;
  state.rounds=[];
  await page.goto(origin+'/?lang=en#/market');
  await login();
  const privatePaths=()=>state.requests.map(r=>r.path).filter(p=>/^\/api\/(user\/|team\/|market\/listings|cards\/mine)/.test(p));
  state.requests.length=0;
  await page.evaluate(()=>location.hash='/market?tab=invalid');
  await page.locator('[data-chest]').first().waitFor();
  await page.evaluate(()=>location.hash='/team');
  await page.locator('.member-squad .bill-row').first().waitFor();
  assert.equal(privatePaths().length,1);
  assert.ok(privatePaths()[0].startsWith('/api/team/'));
  state.requests.length=0;
  state.pendingStakeIntents=[{intentId:'qsi_123456789abc',walletKey:wallet,roundId:1,totalFaceRaw:'1000000000',reconciliationStatus:'PENDING'}];
  await page.evaluate(()=>location.hash='/round?view=stakes');
  await page.locator('[data-copy-ref="qsi_123456789abc"]').waitFor();
  assert.deepEqual(privatePaths(),['/api/cards/mine']);
  assert.deepEqual(errors,[]);
});

for (const surface of ['web','mini']) test(surface+' · repaint keeps unsent drafts, selection and scroll only in this view',async t=>{
  const {page,state,login,expectNoOverflow,errors}=await openCandidate(t,surface,{channels:{web:true,mini:true},viewport:{width:390,height:844}});
  await login();
  const go=p=>page.evaluate(p=>location.hash='/'+p,p);
  await go('team');
  const first=page.locator('input[name=teamId]').first();
  const second=page.locator('input[name=teamId]').last();
  await second.fill('Captain');
  await first.fill('Member');
  await first.evaluate(n=>n.setSelectionRange(1,4));
  const action=name=>page.locator('#header [data-action='+name+']');
  for(const width of [320,375,390,760,1380]){
    await page.setViewportSize({width,height:844});
    for(const lang of ['zh-CN','en']){
      await first.evaluate(n=>n.scrollIntoView({block:'center'}));
      await action('language').click();
      assert.equal(await page.locator('html').getAttribute('lang'),lang);
      for(const theme of ['light','dark']){
        await action('theme').click();
        assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
        assert.deepEqual(await first.evaluate(n=>[n.value,n.selectionStart,n.selectionEnd,n===document.activeElement,
          n.getBoundingClientRect().bottom>0 && n.getBoundingClientRect().top<innerHeight]),['Member',1,4,true,true]);
        assert.equal(await second.inputValue(),'Captain');
        await expectNoOverflow(surface+' '+width+' '+lang+' '+theme);
        if(process.env.A9_UX_SHOTS) await page.screenshot({path:join(process.env.A9_UX_SHOTS,[surface,width,lang,theme].join('-')+'.png')});
      }
    }
  }
  assert.equal(state.requests.filter(r=>r.path.startsWith('/api/user/')).length,0);
  await go('market?tab=trade&view=sell');
  const price=page.locator('input[inputmode=decimal]').first();
  await price.fill('3.17');
  await action('language').click();
  assert.equal(await price.inputValue(),'3.17');
  await go('team');
  assert.equal(await first.inputValue(),'');
  await go('rewards');
  await page.locator('.member-amount').waitFor();
  assert.equal(state.requests.filter(r=>r.path.startsWith('/api/user/')).at(-1).query,'?view=balance');
  await go('round?view=stakes');
  await waitUntil(()=>state.requests.some(r=>r.path.startsWith('/api/user/')&&r.query.includes('view=tickets')),'ticket projection');
  assert.deepEqual(state.submissions,[]);
  assert.deepEqual(errors,[]);
});

for(const reward of ['0','12000000001'])test('starter chest shows cards and only positive A9 rewards: '+reward,async t=>{
  const {page,state,login,origin,errors}=await openCandidate(t,'web',{deferNavigation:true});
  state.config.chestMall.openEnabled=true;
  state.starterReward=reward;
  state.starter=[
    {chestId:'ch_000000000011',tier:'bronze',slotIndex:1,status:'READY',currentAssists:0,requiredAssists:0,labelZh:'免费青铜箱',labelEn:'Bronze'},
    {chestId:'ch_000000000012',tier:'silver',slotIndex:1,status:'LOCKED',currentAssists:0,requiredAssists:2,labelZh:'白银双人箱',labelEn:'Silver'}
  ];
  await page.goto(origin+'/?lang=en#/market');
  await login();
  await page.evaluate(()=>location.hash='/rewards?view=benefits');
  await page.locator('.starter button').click();
  const result=page.locator('.gift-result.delivery');
  const heading=result.locator('h2');
  await heading.waitFor({timeout:5000});
  assert.equal(await heading.innerText(),reward==='0'?'+2 cards':'+≈12 A9');
  assert.equal(await heading.getAttribute('title'),reward==='0'?null:'12.000000001 A9');
  assert.match(await result.locator('.moment-receipt').innerText(),/T1 × 2/);
  assert.deepEqual(errors,[]);
});

for(const enabled of [false,true])test('starter chest stays in Vault when opening is '+(enabled?'rejected':'paused'),async t=>{
  const {page,state,login,origin}=await openCandidate(t,'web',{deferNavigation:true,viewport:{width:320,height:568}});
  state.config.chestMall.openEnabled=enabled;
  state.starter=[{chestId:'ch_000000000011',tier:'bronze',slotIndex:1,status:'READY',
    currentAssists:0,requiredAssists:0,labelZh:'免费青铜箱',labelEn:'Bronze'}];
  state.newbie={newbieClaimed:false,newbieQuota:{claimable:true,perUserCount:20}};
  state.claimed=true;
  state.blockOpen=true;
  await page.goto(origin+'/?lang=en#/market');
  await login();
  await page.evaluate(()=>location.hash='/rewards?view=benefits');
  await page.locator('.member-amount').waitFor();
  assert.equal(await page.locator('.gram').innerText(),'GRAM pending');
  await page.locator('.newbie button').click();
  await page.locator('.tx-status').filter({hasText:'Already claimed'}).waitFor();
  assert.equal(await page.locator('dialog.gift-result').count(),0);
  await page.locator('.starter button').click();
  const open=page.locator('.free-chain button.primary');
  await open.waitFor();
  if(enabled)await page.locator('.tx-status').filter({hasText:'Opening not yet confirmed'}).waitFor();
  assert.equal(await open.isEnabled(),enabled);
  assert.match(await open.innerText(),/In Vault/);
  assert.equal(state.requests.filter(r=>r.path.endsWith('/open')).length,Number(enabled));
  assert.equal(await page.locator('dialog.gift-result[open]').count(),0);
  await page.locator('[data-view=settings]').click();
  assert.equal(await page.locator('.tx-vault .resource-links>*').count(),4);
  assert.equal(await page.locator('main footer, .links').count(),0);
  assert.equal(state.submissions.length,0);
});

for (const surface of ['web','mini']) {
  test(`market tier filter pages before filtering · ${surface}`,async t=>{
    const {page,state,errors,button,login,expectNoOverflow}=await openCandidate(t,surface,{writeEnabled:true,
      channels:{web:true,mini:true}});
    await login();
    const sample=state.listings[0], synthetic=[];
    const add=(tier,count,start)=>{
      for(let i=0;i<count;i++){
        const serial=String(start+i).padStart(12,'0');
        synthetic.push({...sample,tier,listingId:'qcl_'+serial,cardId:'qc_'+serial,
          askA9Raw:(BigInt(start+i)*1000000000n).toString(),
          faceValueRaw:state.config.questCards.tiers[tier].faceValueRaw,
          createdAt:sample.createdAt+i});
      }
    };
    add('T1',50,1);
    add('T2',1,51);
    add('T3',1,52);
    add('T4',1,53);
    add('T5',51,54);
    state.listings=synthetic;
    state.listingsPageSize=50;
    state.requests.length=0;
    const request=(tier,cursor=null)=>state.requests.some(r=>{
      if(r.method!=='GET'||r.path!=='/api/market/listings')return false;
      const params=new URLSearchParams(r.query);
      return params.get('view')==='page'&&params.get('tier')===tier&&params.get('cursor')===cursor;
    });
    const listings=page.locator('.offer-grid .listing');
    const waitTier=(tier,count)=>page.waitForFunction(({tier,count})=>{
      const cards=[...document.querySelectorAll('.offer-grid .listing')];
      return cards.length===count&&cards.every(c=>c.querySelector('.between b').textContent.startsWith(tier+' ·'));
    },{tier,count});
    const selectTier=tier=>page.locator('.tier-filter').getByRole('button',{name:tier,exact:true}).click();
    await page.evaluate(()=>{location.hash='#/market?tab=trade&view=buy';});
    await waitTier('T1',50);
    assert.equal(request(null),true);
    // Sorting retains existing controls, moving the old first listing to the end.
    const first=await listings.first().elementHandle();
    // Sort remains selected across a fresh query; T5 is absent from the first unfiltered page.
    await page.getByLabel('Sort',{exact:true}).selectOption({index:2});
    assert.equal(await first.evaluate(n=>n.isConnected && !n.nextElementSibling),true);
    assert.match(await first.evaluate(n=>n.querySelector('.between b').textContent),/No\. 50$/);
    await selectTier('T5');
    await waitTier('T5',50);
    assert.equal(await first.evaluate(n=>n.isConnected),false);
    assert.equal(request('T5'),true);
    assert.equal(await page.getByLabel('Sort',{exact:true}).evaluate(e=>e.selectedIndex),2);
    const beforeAppend=await listings.first().elementHandle();
    // A repriced listing may reappear past the cursor. Keep one Buy control.
    const priorPage=synthetic.find(item=>item.tier==='T5');
    state.listings=[...synthetic,{...priorPage,askA9Raw:'999000000000'}];
    await button('Load more').click();
    await waitTier('T5',51);
    assert.equal(await beforeAppend.evaluate(n=>n.isConnected && n.previousElementSibling?.previousElementSibling===null),true);
    assert.match(await beforeAppend.evaluate(n=>n.querySelector('.between b').textContent),/No\. 2$/);
    assert.doesNotMatch(await page.locator('.offer-grid').innerText(),/999 A9/);
    state.listings=synthetic;
    assert.equal(request('T5','50'),true);
    assert.equal(await button('Load more').count(),0);
    for(const tier of ['T2','T3','T4']){
      await selectTier(tier);
      await waitTier(tier,1);
      assert.equal(request(tier),true);
    }
    // A previous tier's slow response must not repaint or advance the active tier's cursor.
    let release;
    const held=new Promise(resolve=>{release=resolve;});
    state.listingsReadGate=tier=>tier==='T2'?held:undefined;
    const prior=state.requests.filter(r=>r.path==='/api/market/listings'&&new URLSearchParams(r.query).get('tier')==='T2').length;
    try {
      await selectTier('T2');
      await waitUntil(()=>state.requests.filter(r=>r.path==='/api/market/listings'&&new URLSearchParams(r.query).get('tier')==='T2').length>prior,'delayed T2');
      await selectTier('T5');
      await waitTier('T5',50);
      const returned=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/market/listings'&&
        new URL(r.url()).searchParams.get('tier')==='T2');
      release();
      await returned;
      await page.evaluate(()=>new Promise(requestAnimationFrame));
      await waitTier('T5',50);
      await button('Load more').click();
      await waitTier('T5',51);
    } finally {release();state.listingsReadGate=null;}
    assert.equal(await page.locator('.tier-filter button[aria-pressed=true]').textContent(),'T5');
    // Direct fusion-to-market tier link uses the same server-side filter.
    await page.evaluate(()=>{location.hash='#/market?tab=trade&view=sell';});
    await page.locator('.sale-card').first().waitFor();
    const floors=state.requests.filter(r=>r.path==='/api/market/listings' && new URLSearchParams(r.query).get('view')==='floors');
    assert.equal(floors.length,1);
    // T2's floor is not in the first unfiltered page.
    assert.match(await page.locator('.sale-card').filter({hasText:'T2'}).innerText(),/Floor price\s+51\b/);
    await page.evaluate(()=>{location.hash='#/market?tab=trade&view=buy&tier=T5';});
    await waitTier('T5',50);
    assert.equal(await page.locator('.tier-filter button[aria-pressed=true]').textContent(),'T5');
    assert.equal(state.requests.filter(r=>r.path.startsWith('/api/market/listings')&&r.method!=='GET').length,0);
    assert.equal(state.submissions.length,0);
    assert.deepEqual(errors,[]);
    await expectNoOverflow(surface+' filtered market');
  });
}
