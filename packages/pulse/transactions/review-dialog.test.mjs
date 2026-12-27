import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate} from '../candidate-fixture.mjs';

for (const surface of ['web','mini']) {
  test(surface+' · long reviews start at the title and retain a visible, safe keyboard exit',async t=>{
    const {page,state,errors,login,button}=await openCandidate(t,surface,{
      viewport:{width:320,height:568},channels:{web:true,mini:true},
    });
    const dialog=page.locator('.tx-dialog[open]');
    const dismiss=dialog.getByRole('button',{name:'Close review'});
    const check=async (key)=>{
      await dialog.locator('h2:focus').waitFor();
      assert.equal(await dialog.evaluate(el=>el.scrollTop),0);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      assert.equal(await dismiss.evaluate(el=>el===document.activeElement),true);
      await dialog.evaluate(el=>el.scrollTop=el.scrollHeight);
      assert.equal(await dismiss.evaluate(el=>{
        const {left,right,top,bottom}=el.getBoundingClientRect();
        return [top+1,bottom-1].every(y=>el.contains(document.elementFromPoint((left+right)/2,y)));
      }),true);
      await page.keyboard.press(key);
      await dialog.waitFor({state:'detached'});
    };
    await login();
    await page.evaluate(()=>location.hash='/round');
    await page.locator('[data-action=my-stakes]').click();
    await page.locator('select').first().selectOption('qc_000000000101');
    await button('Review stake').click();
    await check('Enter');

    await page.evaluate(()=>location.hash='/market?tab=fusion');
    await button('Fuse now').click();
    await button('Review fusion').click();
    await check('Escape');

    await page.evaluate(()=>location.hash='/market?tab=trade&view=buy');
    await page.locator('.listing .btn.primary').first().click();
    await button('Reserve and review').click();
    await check('Enter');
    assert.match(await page.locator(':focus').innerText(),/Reserved\. Check Orders/);
    assert.equal(state.listings[0].status,'LOCKED');
    assert.equal(state.requests.some(r=>r.path.endsWith('/payment-prepare')),false);

    await page.evaluate(()=>location.hash='/market');
    await page.locator('[data-chest="chest_bronze"]').click();
    await page.locator('#modal[open] .m-live-detail .btn.primary.wide').click();
    await check('Escape');
    assert.equal(state.submissions.length+state.signingActions.length,0);
    assert.deepEqual(errors,[]);
  });
}
