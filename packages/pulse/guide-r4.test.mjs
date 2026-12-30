import test from 'node:test';
import assert from 'node:assert/strict';
import {openCandidate} from './candidate-fixture.mjs';

for (const surface of ['web','mini']) {
  test(surface+' guide survives a queued close and releases its panels and focus',async t=>{
    const mini=surface==='mini';
    const {page,origin,errors,state}=await openCandidate(t,surface,{
      deferNavigation:true,viewport:{width:mini?320:1280,height:mini?568:880},
      motion:mini?'reduce':'no-preference',
    });
    const requests=[];
    page.on('request',request=>requests.push(new URL(request.url()).pathname));
    await page.goto(origin+(mini?'/?lang=en&theme=light':'/?lang=zh&theme=dark')+'#/round');
    const opener=page.locator('.tx-quest:not([data-pending]) [data-action=guide]');
    const guide=page.locator('#modal[open] .start-guide');
    const close=page.locator('#modal [data-action=close]');
    await opener.press('Enter');
    await guide.waitFor();
    assert.ok(await close.evaluate(button=>button===document.activeElement));
    for (const tab of ['cards','pool']) {
      if (tab==='pool') await page.locator('#guide-pool').press('Enter');
      const actions=guide.locator('article:visible .guide-actions a');
      assert.equal(await actions.count(),2);
      assert.ok(await actions.evaluateAll(links=>{
        for (const link of links) link.style.fontSize=2*parseFloat(getComputedStyle(link).fontSize)+'px';
        return links.every(link=>link.scrollWidth<=link.clientWidth && link.clientHeight>=44);
      }),tab+' actions fit with enlarged text');
    }
    assert.equal(await guide.locator('article').count(),2);

    // A second open in one turn must cancel gestures from the first visit.
    await opener.evaluate(button=>{
      const modal=document.getElementById('modal');
      modal.style.transform='translateY(42px)';
      modal.animate([{opacity:.5},{opacity:1}],{id:'old-sheet',duration:10000});
      modal.scrollTop=modal.scrollHeight;
      modal.close();
      button.focus();
      button.click();
      return new Promise(resolve=>modal.addEventListener('close',()=>resolve(),{once:true}));
    });
    assert.ok(await close.evaluate(button=>button===document.activeElement));
    assert.equal(await guide.locator('article').count(),1);
    assert.equal(await guide.locator('#guide-cards').getAttribute('aria-pressed'),'true');
    assert.ok(await guide.evaluate(node=>{
      const modal=node.closest('dialog');
      return modal.matches(':modal') && !modal.style.transform && !modal.scrollTop &&
        modal.scrollWidth<=modal.clientWidth && !modal.getAnimations().some(a=>a.id==='old-sheet');
    }));
    await guide.evaluate(async node=>{
      await Promise.all(node.closest('dialog').getAnimations().map(animation=>animation.finished));
    });
    assert.ok((await guide.locator('.guide-risk').boundingBox()).height>=44);
    if(mini) await guide.locator('.guide-risk').tap();
    else await guide.locator('.guide-risk').press('Enter');
    await page.locator('#modal[open] .loss-guide').waitFor();
    await page.keyboard.press('Escape');
    await close.waitFor({state:'detached'});
    assert.ok(await opener.evaluate(button=>button===document.activeElement));
    assert.equal(requests.includes('/wallet.js'),false);
    assert.deepEqual(state.signingActions,[]);
    assert.deepEqual(errors,[]);
  });
}
