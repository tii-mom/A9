import assert from 'node:assert/strict';
import test from 'node:test';
import {openCandidate} from '../candidate-fixture.mjs';

// The existing candidate fixture blocks DNS and service workers. Every fetch,
// wallet and account is synthetic. No live SDK, signing or payment is made.
async function pendingStake(t,surface) {
  const c=await openCandidate(t,surface,{viewport:{width:390,height:844},channels:{web:true,mini:true}});
  const {page,state,login,button}=c;
  await login();
  await page.evaluate(()=>{
    const submit=window.candidateSend;
    window.candidateSend=async tx=>{
      const reply=await submit(tx);
      return new Promise(resolve=>{window.releaseOld=()=>resolve(reply);});
    };
    location.hash='/round';
  });
  await page.locator('[data-action=my-stakes]').click();
  await page.locator('select').first().selectOption('qc_000000000101');
  await button('Review stake').click();
  const go=button('Verify and open wallet');
  await go.evaluate(b=>{b.click();b.click()});
  await page.waitForFunction(()=>typeof window.releaseOld==='function');
  assert.equal(state.signingActions.length,1);
  assert.equal(state.submissions.length,1);
  return c;
}
for (const surface of ['web','mini']) {
  test(surface+' | revoke while wallet pending, sign in again, late old reply is inert',async t=>{
    const {page,state,errors}=await pendingStake(t,surface);
    state.loggedIn=false;
    if (surface==='web') {
      await page.evaluate(()=>{
        const channel=new BroadcastChannel('a9-session');
        channel.postMessage(null);
        setTimeout(()=>channel.close(),100);
      });
    } else {
      await page.evaluate(()=>{
        dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
        dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
      });
    }
    const wallet=page.locator('[data-wallet]');
    await page.locator('[data-wallet]:not([data-linked])').waitFor();
    const calls=()=>state.requests.filter(r=>r.path.endsWith('/ton-proof/payload')).length;
    assert.equal(calls(),1);
    await wallet.click();
    try {
      await page.locator('[data-wallet][data-linked]').waitFor({timeout:2500});
    } catch(error) {
      t.diagnostic('Wallet sign-in attempts including initial login = '+calls());
      t.diagnostic('Status while signed out: '+await page.locator('.tx-status').textContent());
      throw error;
    }
    assert.equal(calls(),2);
    const message=await page.locator('.tx-status').textContent();
    await page.evaluate(async()=>{
      window.releaseOld();
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    });
    assert.equal(await page.locator('.tx-status').textContent(),message);
    assert.equal(state.requests.filter(r=>r.path.endsWith('/stake-verify')).length,0);
    assert.equal(state.signingActions.length,1);
    assert.equal(state.submissions.length,1);
    assert.deepEqual(errors,[]);
  });
}

for (const surface of ['web','mini']) {
  test(surface+' | verified original market order no longer blocks account controls when the wallet never returns',async t=>{
    const {page,state,errors,button,login}=await openCandidate(t,surface,{viewport:{width:390,height:844},channels:{web:true,mini:true}});
    await login();
    await page.evaluate(()=>{
      const send=window.candidateSend;
      window.candidateSend=async tx=>{
        await send(tx);
        await new Promise(resolve=>{window.returnWallet=resolve});
        throw new Error('Simulated late reply');
      };
      location.hash='/market?tab=trade&view=buy';
    });
    await page.locator('.listing .btn.primary').click();
    await button('Reserve and review').click();
    await button('Verify and open wallet').click();
    await page.waitForFunction(()=>typeof window.returnWallet==='function');
    await page.locator('.m-subtabs a[href$="view=orders"]').click();
    await button('Check original order').evaluate(b=>{b.click();b.click()});
    await page.locator('.trade-order').getByText('Both payments verified. Trade completed.').waitFor();
    assert.equal(state.requests.filter(r=>r.path.endsWith('/confirm')).length,1);
    assert.equal(state.submissions.length,1);
    assert.equal(await page.locator('.tx-status').textContent(),'');
    await page.locator('[data-wallet]').click();
    await page.locator('dialog.wallet-menu[open]').waitFor({timeout:1500});
    await page.locator('dialog.wallet-menu button.disconnect').click();
    await page.locator('[data-wallet]:not([data-linked])').waitFor();
    await page.evaluate(async()=>{window.returnWallet();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
    assert.equal(state.requests.filter(r=>r.path.endsWith('/logout')).length,1);
    assert.equal(state.requests.filter(r=>r.path.endsWith('/confirm')).length,1);
    assert.equal(state.submissions.length,1);
    assert.equal(await page.locator('.tx-status').textContent(),'');
    assert.deepEqual(errors,[]);
  });
}

for (const phase of ['sign in','restore']) {
  test('web | a tab invalidation during '+phase+' cannot revive a delayed profile',async t=>{
    const {page,state,origin,errors}=await openCandidate(t,'web',{deferNavigation:true,viewport:{width:390,height:844}});
    const arrived=Promise.withResolvers(),gate=Promise.withResolvers();
    state.loggedIn=phase==='restore';
    await page.route('**/api/me',async r=>{
      if (r.request().method()==='GET') {
        arrived.resolve();
        await gate.promise;
      }
      await r.fallback();
    });
    await page.goto(origin+'/?lang=en&theme=light#/market');
    await page.locator('[data-chest]').first().waitFor();
    if (phase==='sign in') await page.locator('[data-wallet]').click();
    await arrived.promise;
    const done=page.waitForResponse(r=>r.url().endsWith('/api/me'));
    state.loggedIn=false;
    await page.evaluate(async()=>{
      const sender=new BroadcastChannel('a9-session');
      const witness=new BroadcastChannel('a9-session');
      await new Promise(resolve=>{
        witness.onmessage=resolve;
        sender.postMessage(null);
      });
      sender.close();
      witness.close();
      await new Promise(r=>requestAnimationFrame(r));
    });
    gate.resolve();
    await (await done).finished();
    await page.waitForFunction(()=>!document.querySelector('[data-wallet][aria-busy="true"]'));
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.equal(await page.locator('[data-wallet][data-linked]').count(),0);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors,[]);
  });
}
