import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate} from '../candidate-fixture.mjs';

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
    await uncovered(page.getByText(/勿补付|Do not pay again/));
    await uncovered(button(label('核验原单','Check original order')));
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
    await reserve.click();
    await status.waitFor();
    assert.match(await status.innerText(),/Order details changed/);
    assert.equal(await reserve.isEnabled(),true);
    assert.equal(await page.locator('.tx-dialog').count(),0);
  }
  assert.equal(state.requests.filter(r=>r.path.endsWith('/lock')).length,2);
  assert.equal(state.requests.some(r=>r.path.endsWith('/payment-prepare')),false);
  assert.equal(state.signingActions.length+state.submissions.length,0);
  assert.deepEqual(errors,[]);
});
