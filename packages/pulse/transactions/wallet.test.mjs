// Run the release SDK against a synthetic catalogue only. Never select a wallet.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {transactions} from '../transactions.mjs';

test('TonConnect loads icons on demand and releases the closed wallet list',async t=>{
  const {chromium}=createRequire(import.meta.url)('../../../.github/ci-tools/node_modules/playwright');
  const root=await mkdtemp(join(tmpdir(),'a9-picker-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const out=join(root,'web');
  await transactions({surface:'web',out});
  const bundle=await readFile(join(out,'wallet.js'),'utf8');
  // No hosted account dropdown or telemetry transport. The picker and payment
  // confirmations remain in the same self-contained, lazy-loaded module.
  assert.doesNotMatch(bundle,/analytics\.ton\.org|data-tc-dropdown|data-tc-list-notifications/);
  for (const marker of ['ton-connect-ui-request-version','data-tc-confirm-modal','data-tc-transaction-canceled-modal','data-tc-transaction-sent-modal'])
    assert.ok(bundle.includes(marker),marker);
  const origin='https://a9.lat', icons=new Set(), errors=[];
  const wallets=Array.from({length:40},(_,i)=>({
    app_name:'fixture'+i, name:'Test Wallet '+i, image:'https://icons.invalid/'+i+'.png',
    about_url:'https://test.invalid/'+i, universal_url:'https://test.invalid/'+i+'/connect',
    platforms:['ios','android','chrome'], bridge:[{type:'sse',url:'https://bridge.invalid/'+i}],
    features:[{name:'SendTransaction',maxMessages:4}]
  }));
  const icon=await readFile(new URL('../pwa/192.png',import.meta.url));
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const session=await page.context().newCDPSession(page);
  page.on('pageerror',error=>errors.push(error.message));
  const directory=Promise.withResolvers();
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if (route.request().method()==='GET') {
      if (url.href===origin+'/') return route.fulfill({body:'<!doctype html><body>',contentType:'text/html'});
      if (url.href===origin+'/wallet.js') return route.fulfill({path:join(out,'wallet.js'),contentType:'text/javascript'});
      if (url.href==='https://config.ton.org/wallets-v2.json') {
        await directory.promise;
        return route.fulfill({json:wallets,headers:{'access-control-allow-origin':'*'}});
      }
      if (url.origin==='https://icons.invalid') {
        icons.add(url.pathname);
        return route.fulfill({body:icon,contentType:'image/png'});
      }
    }
    errors.push(url.hostname);
    return route.abort();
  });
  const requested=page.waitForRequest('https://config.ton.org/wallets-v2.json');
  await page.goto(origin);
  await page.evaluate(async()=>{
    window.picker=(await import('/wallet.js')).walletProvider(()=>{},'web');
    picker.begin();
  });
  // Simulate a failed server challenge before the catalogue arrives.
  await requested;
  await page.evaluate(()=>picker.cancel());
  directory.resolve();
  await page.waitForLoadState('networkidle');
  assert.equal(await page.locator('[data-tc-modal]').count(),0);
  assert.equal(icons.size,0);
  // A cancelled cached lookup must not reject the fresh retry.
  await page.evaluate(()=>{picker.begin();picker.cancel();picker.begin();});
  await page.locator('[data-tc-modal]').waitFor();
  await page.evaluate(()=>{window.result=picker.connect('local-test').catch(error=>error.message);});
  const loaded=count=>page.waitForFunction(n=>document.images.length===n &&
    Array.from(document.images).every(i=>i.complete && i.naturalWidth),count);
  await loaded(7);
  assert.equal(icons.size,7);
  await page.getByText('View all',{exact:true}).click();
  await loaded(wallets.length);
  assert.equal(icons.size,wallets.length);
  await page.evaluate(()=>{window.refs=Array.from(document.images,i=>new WeakRef(i));});
  await page.keyboard.press('Escape');
  await page.locator('[data-tc-modal]').waitFor({state:'detached'});
  assert.match(await page.evaluate(()=>result),/not connected/);
  // The animation may have one last frame queued after detachment.
  for (let i=0;i<4;i++) {
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    await session.send('HeapProfiler.collectGarbage');
    if (!await page.evaluate(()=>refs.some(ref=>ref.deref()))) break;
  }
  assert.equal(await page.evaluate(()=>refs.filter(ref=>ref.deref()).length),0);
  // The pinned Solid delegate must retain bubbling, target identity and
  // propagation control, including when the same event is dispatched twice.
  assert.deepEqual(await page.evaluate(()=>{
    const host=document.createElement('div'), child=document.createElement('button'), seen=[];
    host.append(child);
    document.body.append(host);
    child.$$click=e=>seen.push(e.target===child && e.currentTarget===child);
    host.$$click=e=>seen.push(e.target===child && e.currentTarget===host);
    const click=new MouseEvent('click',{bubbles:true});
    child.dispatchEvent(click);
    child.$$click=e=>{e.stopPropagation();seen.push(e.currentTarget===child);};
    child.dispatchEvent(click);
    return seen;
  }),[true,true,true]);
  assert.deepEqual(errors,[]);
});
