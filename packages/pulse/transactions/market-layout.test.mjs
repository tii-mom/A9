import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate,wallet} from '../candidate-fixture.mjs';

// A visible box can still be underneath the fixed navigation bar. Hit-test
// both edges before any click or scroll that would bring it into view.
async function uncovered(locator) {
  const result=await locator.evaluate(el=>{
    const {top,bottom,left,right}=el.getBoundingClientRect();
    const x=(left+right)/2;
    if(left<0 || right>innerWidth || top<0 || bottom>innerHeight ||
       ![top+1,bottom-1].every(y=>el.contains(document.elementFromPoint(x,y))))
      return {text:el.innerText,top,bottom,left,right};
    return null;
  });
  assert.equal(result,null);
}

for(const [surface,lang,theme] of [['web','en','light'],['mini','zh','dark']]){
  test(surface+' · 320×568 market shows the price, recipients and original order without initiating payment',async t=>{
    const {page,state,origin,login,button,errors,expectNoOverflow}=await openCandidate(t,surface,{
      deferNavigation:true,viewport:{width:320,height:568},channels:{web:true,mini:true},
    });
    const label=(zh,en)=>lang==='zh'?zh:en;
    await page.goto(origin+'/?lang='+lang+'&theme='+theme+'#/market');
    await login();
    await page.evaluate(()=>location.hash='/market?tab=trade&view=buy');
    await page.locator('.listing .btn.primary').click();
    await page.evaluate(()=>document.fonts.ready);
    const reserve=button(label('锁定并核对','Reserve and review'));
    await uncovered(reserve);
    const values=page.locator('.workbench .bill-row strong');
    assert.deepEqual(await values.allTextContents(),['1,000 A9','100 A9']);
    assert.equal(await values.last().getAttribute('title'),'100.000000000 A9');
    await reserve.click();

    const dialog=page.locator('.tx-dialog[open]');
    await dialog.locator('h2:focus').waitFor();
    assert.equal(await dialog.evaluate(el=>el.scrollTop),0);
    const recipients=dialog.locator('.verify-row');
    assert.equal(await recipients.count(),3);
    for(const row of await recipients.all())await uncovered(row);
    for(const amount of ['96 A9','4 A9','100 A9']){
      await uncovered(dialog.getByText(amount,{exact:true}));
    }
    await uncovered(dialog.getByText(label('请在此时间前确认','Confirm by'),{exact:true}));
    await page.keyboard.press('Enter');
    const dismiss=button(label('关闭核对','Close review'));
    await page.keyboard.press('Tab');
    await uncovered(dismiss);
    assert.equal(await dismiss.evaluate(el=>el===document.activeElement),true);
    if(surface==='mini'){
      const submit=dialog.locator('.btn.primary');
      for(let i=0;i<12 && !await submit.evaluate(el=>el===document.activeElement);i++)await page.keyboard.press('Tab');
      assert.equal(await submit.evaluate(el=>el===document.activeElement),true);
      await uncovered(submit);
      await page.keyboard.press('Tab');
      await dialog.locator('.btn:not(.primary):focus').waitFor();
    }
    await page.keyboard.press('Enter');
    await dialog.waitFor({state:'detached'});

    assert.equal(state.listings[0].status,'LOCKED');
    state.listings[0].reconcileStatus='PARTIAL_PAYMENT';
    await page.evaluate(()=>location.hash='/market?tab=trade&view=orders');
    await uncovered(page.locator('.exchange .clock'));
    await uncovered(page.getByText(label('锁单截止','Lock expires'),{exact:true}));
    await uncovered(page.getByText(/仅收到部分款项。保留原单待处理，请勿补付。|Partial payment\. Keep the order for review\. Do not pay again\./));
    await uncovered(button(label('核对原订单','Check original order')));
    await expectNoOverflow('reserved order');
    assert.equal(state.requests.filter(r=>r.path.endsWith('/lock')).length,1);
    assert.equal(state.requests.some(r=>r.path.endsWith('/payment-prepare')),false);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}

test('market · a changed ask reports a single accessible error on each retry without preparing payment',async t=>{
  const {page,state,login,button,errors}=await openCandidate(t,'web');
  await login();
  await page.evaluate(()=>location.hash='/market?tab=trade&view=buy');
  await page.locator('.listing .btn.primary').click();
  const reserve=button('Reserve and review');
  const status=page.locator('dialog.workbench [role=status]');
  assert.equal(await status.count(),0);
  // The mock server now has a different quote from the displayed listing.
  state.listings[0].askA9Raw='101000000000';
  for(let attempt=0;attempt<2;attempt++){
    const pending=await reserve.evaluate(el=>{
      el.click();
      el.click();
      return [el.disabled,el.getAttribute('aria-busy')];
    });
    assert.deepEqual(pending,[true,'true']);
    await status.waitFor();
    assert.equal(await reserve.getAttribute('aria-busy'),null);
    assert.match(await status.innerText(),/Order changed[.] Action stopped[.] Refresh and review the order[.]/);
    assert.equal(await reserve.isEnabled(),true);
    assert.equal(await page.locator('.tx-dialog').count(),0);
  }
  assert.equal(state.requests.filter(r=>r.path.endsWith('/lock')).length,2);
  assert.equal(state.requests.some(r=>r.path.endsWith('/payment-prepare')),false);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});

async function openUnansweredTrade(t,holdWallet=false) {
  const candidate=await openCandidate(t,'web',{
    deferNavigation:true,viewport:{width:320,height:568},channels:{web:true,mini:true},
  });
  const {page,state,origin,login,button}=candidate;
  await page.goto(origin+'/?lang=en&theme=light#/market');
  await login();
  await page.evaluate(hold=>{
    const send=window.candidateSend;
    window.candidateSend=async tx=>{
      await send(tx);
      if (hold) await new Promise(resolve=>{window.finishWalletReply=resolve;});
      throw new Error('Missing wallet reply');
    };
    location.hash='/market?tab=trade&view=buy';
  },holdWallet);
  await page.locator('.listing .btn.primary').click();
  await button('Reserve and review').click();
  await button('Verify and open wallet').click();
  const notice=page.locator('.tx-status');
  if(holdWallet) await page.waitForFunction(()=>typeof window.finishWalletReply==='function');
  else await notice.filter({hasText:'Do not sign again.'}).waitFor();
  await page.locator('.m-subtabs a[href$="view=orders"]').click();
  const check=button('Check original order');
  await check.waitFor();

  const {listingId,orderMemo}=state.listings[0];
  assert.equal(state.listings[0].status,'LOCKED');
  assert.equal(state.submissions.length,1);
  assert.equal(state.requests.filter(r=>r.path.endsWith('/confirm')).length,0);
  return {...candidate,check,notice,listingId,orderMemo};
}

async function assertOriginalReceipt({page,state,check,notice,listingId,orderMemo,errors}) {
  const filled=page.locator('.exchange .trade-order');
  await filled.getByText('Filled',{exact:true}).waitFor();
  assert.equal(await filled.count(),1);
  assert.equal(await page.locator('.reservation,.clock').count(),0);
  assert.equal(await check.count(),0);
  assert.equal(await notice.textContent(),'');
  assert.equal(await notice.getAttribute('data-signing'),null);
  assert.deepEqual(await filled.locator('details.refs [data-copy-ref]').evaluateAll(
    nodes=>nodes.map(node=>node.dataset.copyRef)),[listingId,'56'.repeat(32),'78'.repeat(32)]);
  const path='/api/market/listings/'+listingId;
  assert.deepEqual(state.requests.filter(r=>r.path.endsWith('/confirm')).map(r=>[r.method,r.path,r.body]),[
    ['POST',path+'/confirm',{walletAddress:wallet,memo:orderMemo,paymentSubmitted:false}],
  ]);
  assert.deepEqual(state.requests.filter(r=>r.path.endsWith('/payment-prepare')).map(r=>r.path),[path+'/payment-prepare']);
  assert.deepEqual(state.signingActions,['card_market']);
  assert.equal(state.submissions.length,1);
  assert.deepEqual(errors,[]);
}

test('market · a missing wallet reply is resolved by checking the same order once, with no second payment',async t=>{
  const trade=await openUnansweredTrade(t);
  const {page,check,expectNoOverflow}=trade;
  await uncovered(check);
  // A third line at 320px reproduces the taller system font used in Linux CI.
  await trade.notice.evaluate(el=>{el.style.maxWidth='184px';});
  assert.ok(await trade.notice.evaluate(el=>el.clientHeight>=3*parseFloat(getComputedStyle(el).lineHeight)));
  await uncovered(check);
  assert.ok(await check.evaluate(el=>el.offsetHeight>=44));
  await check.evaluate(el=>{el.click();el.click();});
  const filled=page.locator('.trade-order');
  await filled.getByText('Both payments verified. Trade completed.').waitFor();
  await assertOriginalReceipt(trade);
  assert.ok(await filled.locator('h3').evaluate(h=>h.offsetHeight<=48));
  assert.ok(await filled.locator('.bill-row strong').evaluate(price=>price.offsetHeight<=30));
  await expectNoOverflow('confirmed receipt');
});

test('market · checking a reserved order updates History even if the buyer switches filters before the reply',async t=>{
  const trade=await openUnansweredTrade(t);
  const {page,button,listingId,check}=trade;
  const endpoint='https://api.a9.lat/api/market/listings/'+listingId+'/confirm';
  const gate=Promise.withResolvers();
  // Delay only this check. The next handler is the isolated candidate API.
  await page.route(endpoint,async route=>{
    if(route.request().method()==='POST') await gate.promise;
    await route.fallback();
  });
  const history=button('History');
  try {
    const posted=page.waitForRequest(r=>r.method()==='POST' && r.url()===endpoint);
    await Promise.all([posted,check.click()]);
    await history.click();
    assert.equal(await history.getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('.trade-order,.reservation').count(),0);
    await button('Active').click();
    assert.equal(await check.isDisabled(),true);
    await history.click();
  } finally {
    gate.resolve();
  }
  await assertOriginalReceipt(trade);
  assert.equal(await history.getAttribute('aria-pressed'),'true');
  await button('Active').click();
  assert.equal(await check.count(),0);
  assert.equal(await page.locator('.reservation,.clock').count(),0);
  await history.click();
  await assertOriginalReceipt(trade);
});

test('market · a late wallet error cannot undo a trade confirmed via the original order',async t=>{
  const trade=await openUnansweredTrade(t,true);
  const {page,check}=trade;
  await check.click();
  await page.locator('.trade-order').getByText('Both payments verified. Trade completed.').waitFor();
  await assertOriginalReceipt(trade);
  // Release the mock only after the receipt is visible. The next frame follows
  // the rejected wallet promise and its synchronous error-handling microtasks.
  await page.evaluate(async()=>{
    window.finishWalletReply();
    await new Promise(resolve=>requestAnimationFrame(resolve));
  });
  await assertOriginalReceipt(trade);
  await page.getByRole('button',{name:'History',exact:true}).click();
  await assertOriginalReceipt(trade);
});

test('market keeps the first listing, rejects malformed rows and orders exact prices and ratios above 2^53',async t=>{
  const {page,state,login,errors}=await openCandidate(t,'web');
  await login();
  const price=2n**53n;
  const offer=(serialNo,ask,tier='T1')=>{
    const id=String(serialNo).padStart(12,'0');
    return {...state.listingTemplate,serialNo,tier,listingId:'qcl_'+id,cardId:'qc_'+id,
      faceValueRaw:state.config.questCards.tiers[tier].faceValueRaw,askA9Raw:String(ask)};
  };
  const invalid=[{askA9Raw:'0'},{askA9Raw:'-5'},{askA9Raw:'01'},{askA9Raw:'1.2'},{askA9Raw:123},
    {askA9Raw:String(1n<<120n)},{faceValueRaw:'0'},{faceValueRaw:null},{tier:'T6'},
    {cardId:'bad'},{listingId:['qcl_000000000111']},{cardId:['qc_000000000111']}];
  state.listings=[offer(1,price+1n),offer(2,price*10n,'T2'),offer(3,price),offer(4,price*10n-1n,'T2'),
    offer(1,1000000000n),...invalid.map((bad,i)=>({...offer(i+100,price),...bad})),offer(100,price)];
  await page.evaluate(()=>location.hash='/market?tab=trade&view=buy');
  const grid=page.locator('.offer-grid');
  await grid.waitFor();
  const order=()=>grid.locator('.between b').evaluateAll(nodes=>nodes.map(n=>Number(n.textContent.split('#')[1])));
  assert.deepEqual(await order(),[3,1,4,2]);
  await page.getByLabel('Sort',{exact:true}).selectOption({index:1});
  assert.deepEqual(await order(),[4,2,3,1]);
  await page.getByLabel('Sort',{exact:true}).selectOption({index:0});
  assert.deepEqual(await order(),[3,1,4,2]);
  assert.equal(await grid.locator('.btn.primary').count(),4);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});
