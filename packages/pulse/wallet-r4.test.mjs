// Real picker, synthetic responses. No account is selected and no link opens.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {transactions} from './transactions.mjs';

test('TonConnect constructs its original offline directory only after a failed lookup', async t=>{
  const {chromium}=createRequire(import.meta.url)('../../.github/ci-tools/node_modules/playwright');
  const root=await mkdtemp(join(tmpdir(),'a9-wallet-directory-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const out=join(root,'web');
  await transactions({surface:'web',out});
  const browser=await chromium.launch({args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const origin='https://a9.lat', icon=await readFile(new URL('./pwa/192.png',import.meta.url));
  for (const offline of [false,true]) {
    const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block',hasTouch:true,isMobile:true,reducedMotion:'reduce',
      userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'});
    page.setDefaultTimeout(7000);
    const errors=[];
    let attempts=0;
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>{
      const req=route.request();
      if (req.method()==='GET') {
        if (req.url()===origin+'/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width"><body>'});
        if (req.url()===origin+'/wallet.js') return route.fulfill({contentType:'text/javascript',path:join(out,'wallet.js')});
        if (req.url()==='https://config.ton.org/wallets-v2.json') {
          attempts++;
          if (offline) return route.abort();
          return route.fulfill({headers:{'access-control-allow-origin':'*'},json:[{
            app_name:'fixture',name:'Fixture',image:'https://icons.invalid/f.png',
            about_url:'https://test.invalid/',universal_url:'https://test.invalid/connect',
            platforms:['ios','android','chrome','macos','linux','windows'],bridge:[{type:'sse',url:'https://bridge.invalid/'}],
            features:[{name:'SendTransaction',maxMessages:4}]
          }]});
        }
        // The production policy also blocks external diamond-model files.
        if (req.url().startsWith('https://s.ton-connect.io/diamond/v1/')) return route.abort();
        if (req.resourceType()==='image') return route.fulfill({contentType:'image/png',body:icon});
      }
      errors.push(new URL(req.url()).hostname);
      return route.abort();
    });
    await page.goto(origin);
    await page.evaluate(async()=>{
      const parse=JSON.parse;
      window.directories=[];
      JSON.parse=(value,...args)=>{
        const data=parse(value,...args);
        if (Array.isArray(data)&&data[0]?.app_name==='telegram') directories.push(JSON.stringify(data));
        return data;
      };
      const picker=(await import('/wallet.js')).walletProvider(()=>{},'web');
      picker.begin();
      picker.connect('fixture-only').catch(()=>{});
    });
    await page.locator('[data-tc-modal] img').first().waitFor();
    assert.equal(attempts,1);
    const snapshots=await page.evaluate(()=>directories);
    assert.equal(snapshots.length,Number(offline));
    if (offline) {
      // JSON.stringify of the 34 unmodified @tonconnect/sdk 5.1.2 fallback
      // records in source order. Check every bridge, platform and capability.
      assert.equal(JSON.parse(snapshots[0]).length,34);
      assert.equal(createHash('sha256').update(snapshots[0]).digest('hex'),
        '8ca3bf1260aaf1a58758e9fd4d0eac402fb2a35d47c321f4b1734e6df8ae1804');
    } else await page.getByText('Fixture',{exact:true}).first().waitFor();
    await page.keyboard.press('Escape');
    await page.locator('[data-tc-modal]').waitFor({state:'detached'});
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
