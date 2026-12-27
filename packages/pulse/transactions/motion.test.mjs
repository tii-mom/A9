import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate,payableOrder,skus} from '../candidate-fixture.mjs';

for (const [surface,motion] of [['web','no-preference'],['mini','reduce']]) {
  test(surface+' · wallet feedback follows verification, including cancel, retry and a route change',async t=>{
    const {page,state,origin,errors,expectNoOverflow}=await openCandidate(t,surface,{
      deferNavigation:true,viewport:{width:390,height:844},motion,
    });
    const reduced=motion==='reduce';
    state.gramNano='32061948273';
    state.orders=[payableOrder(state,skus[0])];
    await page.goto(origin+'/?lang=en#/round');
    const wallet=page.locator('[data-wallet]');
    const connect=page.locator('[data-connect]');
    await connect.waitFor();
    const btn=page.locator('.quest-stage .pass').first();
    assert.equal(await btn.evaluate(el=>getComputedStyle(el).animationName),reduced?'none':'deal-cards');
    await page.locator('[data-action=language]').click();
    assert.equal(await page.locator('.quest-stage[data-deal]').count(),0);
    await page.locator('[data-action=language]').click();

    // Pause only the fixture. The app must not show a linked account while
    // confirming the proof, even if the visitor changes pages or retries.
    await page.evaluate(()=>{
      const connect=window.candidateConnect;
      window.candidateConnect=payload=>new Promise((resolve,reject)=>{
        window.finishLink=ok=>{
          delete window.finishLink;
          if(ok)resolve(connect(payload));
          else reject(new Error('cancelled'));
        };
      });
    });
    for (const accept of [false,true]) {
      await wallet.click();
      await page.waitForFunction(()=>!!window.finishLink);
      assert.equal(await wallet.getAttribute('aria-busy'),'true');
      assert.equal(await connect.innerText(),'Connecting');
      assert.equal(await wallet.evaluate(el=>getComputedStyle(el.lastElementChild,'::before').animationName),
        reduced?'none':'wallet-pair');
      if (accept) {
        await page.locator('header a[href="#/rewards"]').click();
        await page.locator('.tx-guest').waitFor();
        assert.equal(await connect.getAttribute('aria-busy'),'true');
        assert.equal(await wallet.getAttribute('data-linked'),null);
      }
      await connect.click();
      await page.evaluate(ok=>window.finishLink(ok),accept);
      if (!accept) {
        await page.locator('.tx-status:not(:empty)').waitFor();
        assert.equal(await wallet.getAttribute('aria-busy'),null);
        assert.equal(await connect.innerText(),'Connect wallet');
        assert.equal(state.loggedIn,false);
      }
    }
    await page.locator('.member-amount[title]').waitFor();
    assert.equal(await wallet.getAttribute('aria-busy'),null);
    assert.match(await wallet.innerText(),/UQ/);
    assert.equal(state.requests.filter(r=>r.path.endsWith('/ton-proof/verify')).length,1);
    for (const [selector,key] of [['.member-amount','Enter'],['.gram','Space']]) {
      const amount=page.locator(selector);
      const title=await amount.getAttribute('title');
      await amount.press(key);
      assert.equal(await page.locator('.workbench strong').innerText(),title);
      await page.keyboard.press('Escape');
      await page.locator('.workbench').waitFor({state:'detached'});
      assert.ok(await amount.evaluate(el=>document.activeElement===el));
    }
    await page.locator('.member-wallet .privacy').click();
    for (const node of [page.locator('.member-amount'),page.locator('.gram')]) {
      assert.equal(await node.isDisabled(),true);
      assert.equal(await node.getAttribute('aria-label'),null);
      assert.equal(await node.getAttribute('title'),null);
    }
    await page.getByRole('button',{name:'Track delivery'}).click();
    const receipt=page.locator('.instant-panel');
    await receipt.locator('.instant-note').waitFor();
    const expanded=await receipt.boundingBox();
    const fold=receipt.locator('.instant-fold');
    // The first poll may replace the button while the panel stays mounted.
    const moving=await receipt.evaluate(panel=>{
      panel.querySelector('.instant-fold').click();
      return panel.getAnimations().some(a=>a.id==='a9-receipt');
    });
    assert.equal(moving,!reduced);
    assert.equal(await fold.getAttribute('aria-expanded'),'false');
    await receipt.evaluate(node=>Promise.allSettled(node.getAnimations().map(a=>a.finished)));
    assert.ok((await receipt.boundingBox()).width<expanded.width);
    await fold.click();
    assert.equal(await fold.getAttribute('aria-expanded'),'true');
    await fold.press('Enter');
    assert.equal(await fold.getAttribute('aria-expanded'),'false');
    await page.getByRole('button',{name:'Track delivery'}).click();
    assert.equal(await fold.getAttribute('aria-expanded'),'true');
    await receipt.locator('.moment-close').click();
    await expectNoOverflow('wallet & receipt');
    assert.equal(state.submissions.length+state.signingActions.length,0);
    assert.deepEqual(errors,[]);
  });
}

test('card motion follows actual selections, retains the order filter focus and never submits',async t=>{
  const {page,state,login,errors}=await openCandidate(t,'web',{viewport:{width:320,height:650},motion:'no-preference'});
  await login();
  await page.locator('header nav a[href="#/round"]').click();
  await page.locator('[data-action=my-stakes]').click();
  const select=page.locator('.stake-slot select').first();
  await select.selectOption('qc_000000000101');
  assert.equal(await page.locator('.slot-face .pass-tier').textContent(),'T2');
  await select.selectOption('');
  assert.equal(await page.locator('.slot-face .pass').count(),0);
  const dust=()=>page.locator('.slot-face.released').evaluate(el=>getComputedStyle(el,'::after').animationName);
  assert.equal(await dust(),'slot-dust');
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await dust(),'none');
  await page.evaluate(()=>location.hash='/market?tab=fusion');
  await page.locator('.forge-row.ready .primary').first().click();
  const sheet=page.locator('.workbench');
  assert.equal(await sheet.locator('.stack-quantity').textContent(),'×10');
  await sheet.locator('summary').click();
  await sheet.locator('input[type=checkbox]').first().uncheck();
  assert.equal(await sheet.locator('.stack-quantity').textContent(),'×9');
  assert.ok(await sheet.locator('.primary').isDisabled());
  await page.keyboard.press('Escape');
  await page.evaluate(()=>location.hash='/market?tab=trade&view=orders');
  const filter=page.locator('.exchange .segments button').nth(1);
  await filter.press('Space');
  assert.ok(await filter.evaluate(el=>el.matches(':focus[aria-pressed=true]')));
  assert.equal(state.submissions.length+state.signingActions.length,0);
  assert.deepEqual(errors,[]);
});
