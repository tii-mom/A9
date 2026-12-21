import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {release} from './release.mjs';
import {startPreview} from './serve.mjs';
import {model} from './illustrated/math.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.A9_PLAYWRIGHT_MODULE || '../../.github/ci-tools/node_modules/playwright');

test('C integer examples and processed claims', () => {
  const {base,settle,budget,refund,claim,unit}=model();
  assert.equal(base(1,0n),116000n);
  assert.equal(base(1,10n),10n);
  assert.equal(base(2,11n),11n);
  assert.throws(()=>base(2,0n));
  assert.equal(budget(7000000000n*unit,0,0n),2874743326488706n);
  assert.equal(budget(0n,2435,9n),9n);
  assert.equal(settle(400n,0n,0n,7).restore,400n);
  assert.deepEqual(settle(400n,200n,100n,8,true),{restore:400n,slot:0,refund:100n});
  assert.equal(settle(1201n,200n,100n,7).burn,601n);
  assert.equal(settle(1200n,200n,100n,8).carry,200n);
  assert.equal(settle(5n,3n,1n,8).bonus,1n);
  assert.equal(refund(40n,21599)+refund(60n,21600),92n);
  assert.equal(claim(100n,200n,604800n,140n),80n);
  assert.deepEqual([0n,1209599n,1209600n].map(s=>claim(100n,9n,s)),[101n,108n,109n]);
});

// Recompute every row independently, including the three fixed-base controls.
function checkCSV(text) {
  const [header,...rows]=text.trim().split('\n');
  assert.equal(header,'fixed,factor_pct,step,base_E8,target_E8');
  for (const fixed of [0,1]) for (const [k,last] of [[130,26],[150,17],[200,10]]) {
    let base=116000n;
    for(let step=1;step<=(fixed?26:last);step++){
      const price=base*BigInt(k)/100n;
      assert.equal(rows.shift(),[fixed,k,step,base,price].join(','));
      assert.equal(price>=100000000n,!fixed && step===last);
      if(!fixed)base=price;
    }
  }
  assert.equal(rows.length,0);
}

test('illustrated mainnet exports under Pages CSP, including reader links and all 48 layouts', async t=>{
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const root=await mkdtemp(join(tmpdir(),'paper-release-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const surface of ['mini','web']){
    const dir=join(root,surface);
    await release({out:dir,network:'mainnet',surface});
    const server=await startPreview({dir,port:0});
    t.after(()=>server.close());
    const origin='http://127.0.0.1:'+server.address().port;
    const page=await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    page.on('console',msg=>{if(/content security policy/i.test(msg.text()))errors.push(msg.text());});
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin){errors.push(url.href);return route.abort();}
      // Never connect to an upstream, including when following links into the app.
      if(url.pathname.startsWith('/api/'))return route.fulfill({status:503,json:{ok:false}});
      return route.continue();
    });
    for(const alias of ['/rules/','/redpaper/','/greenpaper/index.html','/redpaper/index.html']){
      assert.equal((await page.goto(origin+alias+'#bp-principal-risk')).status(),200);
      assert.equal(await page.locator('#bp-principal-risk:target').count(),1);
      assert.match(await page.innerText('#flow'),/200/);
    }
    for(const v of ['','en','light','en-light']){
      const suffix=v?v+'/':'';
      const book=origin+'/greenpaper/'+suffix;
      const en=v.startsWith('en'), light=v.endsWith('light');
      const response=await page.goto(book);
      assert.equal(response.status(),200);
      const policy=response.headers()['content-security-policy'];
      assert.match(policy,/script-src 'self' 'sha256-[^']+';/);
      assert.match(policy,/connect-src 'self';/);
      assert.equal(await page.locator('html').getAttribute('lang'),en?'en':'zh-CN');
      assert.equal(await page.locator('html').getAttribute('class'),light?'light':'');
      assert.match(await page.locator('meta[name="description"]').getAttribute('content'),en?/Greenpaper/:/绿皮书/);
      assert.equal(await page.title(),en?'A9 · Greenpaper · v17.5':'A9 · 绿皮书 · v17.5');
      assert.equal(await page.locator('head link[rel="icon"][href^="/mark.svg?v="]').count(),1);
      assert.equal(await page.locator('head link[rel="icon"][href^="/favicon.ico?v="]').count(),1);
      assert.match(await page.locator('.hero small').first().textContent(),/v17\.5/);
      const riskText = (await page.innerText('body')).replace(/\s+/g,' ');
      if(en){
        assert.match(riskText,/Each stake is tiered by when it was credited after the round opened: credited less than 6 hours after opening is early; credited at hour 6 or later \(including exactly at hour 6\) is late\./);
        assert.match(riskText,/Miss · credited less than 6 hours after opening 95 5 Miss · credited at hour 6 or later 90 10 Miss · 40 early \+ 60 late \(mixed tiers\) 92 8/);
        assert.match(riskText,/40 early \+ 60 late: 40×95% \+ 60×90% = 38 \+ 54 = 92/);
      } else {
        assert.match(riskText,/每笔本金按开轮后的入账时间分档：不足 6 小时入账按早段，刚好满 6 小时及之后入账按晚段。/);
        assert.match(riskText,/失败 · 开轮后不足 6 小时入账 95 5 失败 · 开轮满 6 小时起入账（含 6 小时整） 90 10 失败 · 早 40 \+ 晚 60（混合分段） 92 8/);
        assert.match(riskText,/40×95% \+ 60×90% = 38 \+ 54 = 92/);
      }
      for(const n of [7,8]){
        const row=page.locator('[data-hours="'+n+'"]');
        assert.equal(await row.locator('.on').count(),n);
        assert.equal(await row.locator('strong').innerText(),n+' / 12 · '+(en?(n===7?'Miss':'Pass'):(n===7?'没过关':'过关')));
      }
      for(const width of [320,360,375,390,430,1440]){
        await page.setViewportSize({width,height:880});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
      }
      await page.setViewportSize({width:320,height:800});
      await page.click('[data-pct="12"]');
      assert.equal(await page.innerText('#pct'),'12%');
      await page.click('#cap');
      assert.match(await page.innerText('#flow'),/1,000/);
      await page.selectOption('#hits','7');
      assert.match(await page.innerText('#amount'),en?/Credited less than 6 hours after opening, get back 95 A9\. Credited at hour 6 or later, get back 90 A9/:/开轮后不足 6 小时入账，退 95 枚。刚好满 6 小时及之后入账，退 90 A9/);
      assert(await page.isDisabled('#time'));
      await page.click('#reset');
      for(const [sec,sum] of [[0,140],[604800,220],[1209600,300]]){
        await page.fill('#time',String(sec));
        assert.match(await page.innerText('#amount'),new RegExp('= '+sum+' A9'));
      }
      await page.locator('input[inputmode]').first().fill('6999999999.999999999');
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
      for(const [k,price] of [[130,'1.06410123'],[150,'1.14290253'],[200,'1.18784000']]){
        await page.click('[data-k="'+k+'"]');
        assert.ok((await page.innerText('#point')).includes(price));
      }
      await page.selectOption('#mode','1');
      assert.match(await page.innerText('#point'),/0\.00232000/);
      await page.locator('#price details summary').click();
      const [download]=await Promise.all([page.waitForEvent('download'),page.click('a[download]')]);
      assert.equal(download.suggestedFilename(),'steps.csv');
      checkCSV(await readFile(await download.path(),'utf8'));
      await page.click('a[href="#price"]');
      for(const index of [0,1,0,1]){
        const switcher=page.locator('.switch').nth(index);
        const next=await switcher.getAttribute('href');
        await switcher.click();
        assert.equal(page.url(),origin+next+'#price');
      }
      assert.equal(page.url(),book+'#price');
      for(const policy of ['terms','privacy']){
        const path='/'+policy+(v?'/'+suffix:'.html');
        await page.click('footer a[href="'+path+'"]');
        assert.equal(page.url(),origin+path);
        const anchor=policy==='terms'?'#scenarios':'';
        await page.locator('a[href="/greenpaper/'+suffix+anchor+'"]:visible').first().click();
        assert.equal(page.url(),book+anchor);
        if(anchor)assert.match(await page.innerText('#scenarios'),/1,000 A9.*5,000 A9/s);
      }
      await page.click('footer a[href$="#/rules"]');
      await page.locator('.public-info h1').waitFor();
      assert.equal(await page.locator('html').getAttribute('lang'),en?'en':'zh-CN');
      assert.equal(await page.locator('html').getAttribute('data-theme'),light?'light':'dark');
      await page.click('footer a[href="/greenpaper/'+suffix+'"]');
      assert.equal(page.url(),book);
      await page.click('header nav a:first-child');
      await page.locator('#header .book-link').waitFor();
      assert.equal(await page.locator('#header .book-link').getAttribute('href'),'/greenpaper/'+suffix);
    }
    assert.deepEqual(errors,[]);
    await page.close();
    const staticPage=await browser.newPage({javaScriptEnabled:false});
    await staticPage.goto(origin+'/greenpaper/en/');
    assert.match(await staticPage.innerText('body'),/0\.81853941/);
    assert.match(await staticPage.innerText('body'),/2,435/);
    assert.equal(await staticPage.locator('table:visible').count(),6);
    await staticPage.close();
  }
});
