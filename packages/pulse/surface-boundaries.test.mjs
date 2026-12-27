// The transaction shell is shared. Verify what the browser actually receives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transactions } from './transactions.mjs';
import { openCandidate } from './candidate-fixture.mjs';
import { verifyReleaseTree } from './release-manifest.mjs';

for (const [surface, direct] of [['web',true],['web',false],['mini',true]]) {
  test(surface + (direct ? ' with direct flag' : ' legacy') + ' · anonymous views need no SDK, one first login still works', async t=>{
    const root = await mkdtemp(join(tmpdir(),'a9-surface-'));
    t.after(()=>rm(root,{force:true,recursive:true}));
    const source = join(root,surface);
    const build = await transactions({surface,direct,out:source});
    const js = await readFile(join(source,'live.js'),'utf8');
    const enabled = surface==='web' && direct;
    // Inspect the HTML before the controller runs, even on a cold, slow load.
    const html = await readFile(join(source,'index.html'),'utf8');
    const shell = html.match(/<p id="direct-recovery"[^>]*>[^<]*<\/p>/)?.[0];
    if (enabled) assert.match(shell,/ hidden><\/p>$/);
    else assert.equal(shell,undefined);
    assert.ok(html.indexOf('<script async type="module"') > html.indexOf('id="notice"'));
    for (const marker of ['a9.direct.v1','/api/presale/direct-intent','directCheck=','direct-recovery','bridgechange']) {
      assert.equal(js.includes(marker),enabled,marker);
    }
    const manifest = JSON.parse(await readFile(build.manifest,'utf8'));
    const verify = changes=>verifyReleaseTree({dir:source,manifest:{...manifest,...changes}});
    assert.equal((await verify({})).ok,true);
    for (const changes of [{surface:surface==='web'?'mini':'web'}, {totalBytes:1}, {network:'testnet'}, {files:[null]}])
      assert.equal((await verify(changes)).ok,false,JSON.stringify(changes));

    const saveData = !direct;
    const {page,login,state,errors,origin} = await openCandidate(t,surface,{source,deferNavigation:true});
    const imports = [];
    page.on('request',req=>{if (new URL(req.url()).pathname==='/wallet.js') imports.push(req.url());});
    await page.addInitScript(saveData=>{
      window.attemptReads=0;
      const get=Storage.prototype.getItem;
      Storage.prototype.getItem=function(key) {
        if(key==='a9.direct.v1') window.attemptReads++;
        return get.call(this,key);
      };
      // Execute idle tasks immediately, so this test catches unconditional preloads.
      window.requestIdleCallback = fn=>setTimeout(fn,0);
      if (saveData) Object.defineProperty(navigator,'connection',{value:{saveData:true}});
    },saveData);
    await page.goto(origin+'/?lang=en#/market');
    const preview=page.locator('[data-chest]').first();
    await preview.focus();
    await preview.click();
    await page.locator('#modal[open] .buy-summary').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#modal[open]').waitFor({state:'detached'});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.deepEqual(imports,[],'browsing an offer must not import the wallet');
    assert.equal(await page.evaluate(()=>window.attemptReads),0,'guest cannot match a stored order');
    assert.ok(state.requests.every(r=>r.method==='GET'));
    await page.locator('[data-wallet]').focus();
    if (saveData) await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    else await page.waitForFunction(()=>performance.getEntriesByType('resource').some(r=>r.name.includes('/wallet.js')));
    assert.equal(imports.length,saveData?0:1);
    assert.ok(state.requests.every(r=>r.method==='GET'));
    await login();
    const revision=manifest.files.find(f=>f.path==='wallet.js').sha256.slice(0,16);
    assert.deepEqual(imports,[origin+'/wallet.js?v='+revision]);
    assert.deepEqual(state.submissions,[]);
    assert.deepEqual(errors,[]);
  });
}

for (const supported of [true,false]) {
  test('wallet focus · '+(supported?'parse without execution':'fallback import')+' and reuse on demand',async t=>{
    const {page,state,origin,errors}=await openCandidate(t,'web',{deferNavigation:true});
    if(!supported)await page.addInitScript(()=>{
      const supports=DOMTokenList.prototype.supports;
      DOMTokenList.prototype.supports=function(token){
        return token==='modulepreload'?false:supports.call(this,token);
      };
    });
    let reads=0;
    await page.route('**/wallet.js*',route=>{
      reads++;
      return route.fulfill({contentType:'text/javascript',body:
        'window.evaluations=(window.evaluations||0)+1;export function walletProvider(){window.provided=(window.provided||0)+1;throw Error("Mock provider stop")}'});
    });
    await page.goto(origin+'/?lang=en#/market');
    await page.locator('[data-chest]').first().waitFor();
    assert.equal(reads,0);
    const wallet=page.locator('[data-wallet]');
    await wallet.focus();
    await page.waitForFunction(supported=>performance.getEntriesByType('resource').some(r=>r.name.includes('/wallet.js?'))
      && (supported?!document.querySelector('link[rel=modulepreload][href*="wallet.js"]'):window.evaluations===1),supported);
    assert.equal(await page.evaluate(()=>window.evaluations||0),supported?0:1);
    await wallet.blur();
    await wallet.focus();
    assert.equal(await page.evaluate(()=>window.provided||0),0);
    await wallet.click();
    await page.waitForFunction(()=>window.provided===1);
    assert.equal(await page.evaluate(()=>window.evaluations),1);
    assert.equal(reads,1);
    assert.ok(state.requests.every(r=>r.method==='GET'));
    assert.deepEqual(state.submissions,[]);
    assert.deepEqual(errors,[]);
  });
}

for (const surface of ['web','mini']) {
  test(surface+' · first click retries a failed wallet hint once at the same URL',async t=>{
    const {page,state,login,origin,errors}=await openCandidate(t,surface,{deferNavigation:true});
    const urls=[];
    await page.route('**/wallet.js*',route=>{
      urls.push(route.request().url());
      return urls.length===1 ? route.fulfill({status:503,contentType:'text/javascript',body:''}) : route.fallback();
    });
    await page.goto(origin+'/?lang=en#/market');
    await page.locator('[data-chest]').first().waitFor();
    const failed=page.waitForResponse(r=>r.url().includes('/wallet.js?')&&r.status()===503);
    await page.locator('[data-wallet]').focus();
    await failed;
    await page.locator('link[rel=modulepreload][href*="wallet.js"]').waitFor({state:'detached'});
    assert.ok(state.requests.every(r=>r.method==='GET'));
    await login();
    assert.equal(urls.length,2);
    assert.equal(urls[0],urls[1]);
    assert.equal(state.signingActions.length+state.submissions.length,0);
    assert.deepEqual(errors.filter(e=>!e.includes('status of 503')&&e!=='request failed '+urls[0]),[]);
  });
}
