import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate} from './candidate-fixture.mjs';

for (const surface of ['web','mini']) {
  test(surface+' · wallet focus survives repeat visits, never sign-out',async t=>{
    const {page,login,state,errors}=await openCandidate(t,surface,{viewport:{width:393,height:710}});
    await login();
    const wallet=await page.locator('#header [data-linked]').elementHandle();
    await wallet.focus();
    for (let visit=0;visit<2;visit++) {
      await page.evaluate(()=>{location.hash='/rewards';});
      await page.locator('.member-amount').waitFor();
      assert.ok(await wallet.evaluate(node=>node===document.activeElement));
      await page.evaluate(()=>{location.hash='/round';});
      await page.locator('.tx-quest:not([data-pending]) [data-action=guide]').waitFor();
      assert.ok(await wallet.evaluate(node=>node===document.activeElement));
    }
    await page.keyboard.press('Enter');
    await page.locator('.wallet-menu .disconnect').click();
    await page.locator('#header [data-wallet]:not([data-linked],[aria-busy])').waitFor();
    assert.equal(await wallet.evaluate(node=>node.isConnected),false);
    assert.equal(await page.locator('#header [data-wallet]').innerText(),'Connect wallet');
    await page.locator('.wallet-menu').waitFor({state:'detached'});
    assert.equal(await page.locator('.full-wallet,.tx-member').count(),0);
    assert.deepEqual(state.signingActions,[]);
    assert.deepEqual(errors,[]);
  });
}
