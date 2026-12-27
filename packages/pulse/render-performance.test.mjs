import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openCandidate} from './candidate-fixture.mjs';
import {transactions} from './transactions.mjs';

for (const surface of ['web','mini']) {
  test(surface+' · replace the empty quest without measuring or restoring placeholder scroll',async t=>{
    const {page,state,origin,errors}=await openCandidate(t,surface,{deferNavigation:true});
    const config=Promise.withResolvers();
    state.configGate=config.promise;
    try {
      await page.addInitScript(()=>{
        const observer=new MutationObserver(()=>{
          const skeleton=document.querySelector('#app > .tx-quest[data-pending]');
          if (skeleton) { window.initialQuest=skeleton; observer.disconnect(); }
        });
        observer.observe(document,{subtree:true,childList:true});
      });
      await page.goto(origin+'/#/round');
      await page.locator('#header [data-wallet]').waitFor();
      const pending=page.locator('#app > .tx-quest[data-pending]');
      await pending.waitFor();
      assert.ok(await pending.evaluate(node=>node===window.initialQuest));
      await page.locator('#header [data-action=language]').click();
      assert.match(await page.title(),/^Price Unlock · A9 Quest$/);
      assert.equal(await pending.getAttribute('aria-label'),'Loading quest');
      assert.ok(await pending.evaluate(node=>node===window.initialQuest));
      assert.equal(await page.locator('#app [data-action=guide]').count(),0);
      await page.evaluate(()=>{
        window.scrollCalls=[];
        const read=Object.getOwnPropertyDescriptor(window,'scrollY').get;
        const write=window.scrollTo;
        Object.defineProperty(window,'scrollY',{get(){scrollCalls.push('read');return read.call(window);}});
        window.scrollTo=(...args)=>{scrollCalls.push('write');write(...args);};
      });
    } finally { config.resolve(); }
    await page.locator('.tx-quest:not([data-pending]) [data-action=guide]').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.scrollCalls),[]);
    assert.deepEqual(errors,[]);
  });
  test(surface+' · navigation survives repaints while wallet and closed sheets release old controls',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'a9-render-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const source=join(dir,surface);
    await transactions({surface,out:source,direct:surface==='web'});
    const {page,login,errors,state}=await openCandidate(t,surface,{source,channels:{mini:surface==='mini'},motion:surface==='web'?'no-preference':'reduce'});
    await page.locator('[data-chest]').first().waitFor();
    const guest=await page.locator('#header [data-wallet]').elementHandle();
    await page.locator('.m-tabs a[href$=trade]').click();
    const tabs=await page.locator('.m-subtabs').elementHandle();
    const oldOutlet=await page.locator('.tx-list').elementHandle();
    const oldAction=await page.locator('.tx-list button').elementHandle();
    await page.locator('.m-subtabs a[href$=sell]').focus();
    await page.keyboard.press('Enter');
    await page.locator('.m-subtabs [aria-current][href$=sell]:focus').waitFor();
    assert.match(await page.title(),/^Market · Price Unlock · A9 Quest$/);
    assert.ok(await guest.evaluate(el=>el.isConnected));
    assert.ok(await tabs.evaluate(el=>el.isConnected));
    assert.ok(await oldOutlet.evaluate(el=>el.isConnected));
    assert.equal(await oldAction.evaluate(el=>el.isConnected),false);
    await page.locator('#header [data-action=language]').click();
    assert.match(await page.title(),/^市场 · 价格解锁\u00a0\u00a0冲关A9$/);
    assert.equal(await page.locator('.m-subtabs [aria-current]').innerText(),'卖卡');
    assert.equal(await page.locator('.tx-list button').innerText(),'连接钱包');
    assert.equal(await oldOutlet.evaluate(el=>el.isConnected),false);
    await page.locator('#header [data-action=language]').click();
    await page.locator('.m-tabs a[href$=chests]').click();
    const nav=await page.locator('#header nav').elementHandle();
    const beforeLogin=await page.locator('#header [data-wallet]').elementHandle();
    await login();
    assert.equal(await beforeLogin.evaluate(el=>el.isConnected),false);
    await page.locator('.m-tabs a[href$=trade]').click();
    await page.locator('.m-subtabs a[href$=sell]').click();
    const field=await page.locator('.tx-list input').first().elementHandle();
    await field.fill('123.45');
    await page.locator('.m-subtabs a[href$=orders]').click();
    await page.locator('.m-subtabs [aria-current][href$=orders]').waitFor();
    assert.equal(await field.evaluate(el=>el.isConnected),false);
    assert.equal(await page.locator('#app > .tx-list').count(),1);
    assert.equal(await guest.evaluate(el=>el.isConnected),false);
    await page.locator('#header nav a[href="#/round"]').focus();
    await page.keyboard.press('Enter');
    await page.locator('#app .tx-quest').waitFor();
    assert.ok(await nav.evaluate(el=>el.isConnected));
    assert.equal(await page.locator('#header nav [aria-current]:focus').getAttribute('href'),'#/round');
    assert.equal(await page.locator('#header [data-linked]').count(),1);
    assert.equal(await nav.evaluate(el=>el.style.getPropertyValue('--active')),'0');

    await page.locator('#header .nav-glide').waitFor({state:'detached'});
    await page.locator('[data-action=guide]').click();
    // Give the note the full column. WebKit rounds a shrink-wrapped line
    // down by a fraction of a pixel and can push its last words to a new line.
    assert.ok(await page.locator('.start-guide article:not([hidden]) li>div').evaluateAll(nodes =>
      nodes.length === 3 && nodes.every(el => Math.abs(el.getBoundingClientRect().right -
        el.parentElement.getBoundingClientRect().right) < 1 && el.scrollWidth <= el.clientWidth + 1)));
    // close() posts an asynchronous close event. It must not clear the next sheet.
    await page.evaluate(()=>new Promise(resolve=>{
      const modal=document.querySelector('#modal');
      modal.addEventListener('close',()=>resolve(),{once:true});
      modal.close();
      document.querySelector('[data-action=round-info]').click();
    }));
    await page.locator('#modal[open] .round-info').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#modal .sheet').waitFor({state:'detached'});
    await page.locator('#header [data-wallet]').click();
    await page.locator('.wallet-menu .disconnect').click();
    await page.locator('#header [data-wallet]:not([data-linked])').waitFor();
    assert.ok(await nav.evaluate(el=>el.isConnected));
    assert.match(await page.locator('#header [data-wallet]').innerText(),/Connect wallet/);
    await page.locator('#header [data-action=language]').click();
    await page.locator('#header [data-action=theme]').click();
    assert.equal(await page.locator('#header nav [aria-current]').innerText(),'冲关');
    assert.equal(await page.locator('#header .book-link').getAttribute('href'),'/greenpaper/light/');
    assert.deepEqual(state.submissions,[]);
    assert.deepEqual(errors,[]);
  });
}
