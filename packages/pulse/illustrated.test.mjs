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

test('illustrated mainnet exports under Pages CSP, including reader links and V4 reader in 80 layouts', async t=>{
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
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{
      value:{writeText:async text=>{window.copiedAddress=text;}}
    }));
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
      const hero=await page.locator('.intro > p').first().innerText();
      assert.match(hero,en?/hourly average meets the target in at least 8 of 12 hours/:/12 小时里至少有 8 个小时的均价达到目标就过关/);
      assert.match(hero,en?/10 billion issued. No more can be made/:/A9 共发行 100 亿枚，不再增发/);
      assert.match(await page.innerText('main'),en?/at most one free starter card/:/最多 1 张新人免费卡/);
      assert.match(await page.innerText('.calculator'),en?/example excludes fees/:/试算不含网络费/);
      assert.match(await page.locator('meta[name="description"]').getAttribute('content'),en?/Greenpaper/:/绿皮书/);
      assert.equal(await page.title(),en?'A9 · Greenpaper':'A9 · 绿皮书');
      assert.equal(await page.locator('head link[rel="icon"][href^="/mark.svg?v="]').count(),1);
      assert.equal(await page.locator('head link[rel="icon"][href^="/favicon.ico?v="]').count(),1);
      assert.equal(await page.locator('.hero small').first().textContent(),en?'A9 / GREENPAPER':'A9 / 图解绿皮书');
      const exampleLabel=await page.locator('.hour-example[role="img"]').getAttribute('aria-label');
      assert.match(exampleLabel,en?/30 minutes at 8¢ and 30 at 10¢ average 9¢, below the 10¢ target/:/前 30 分钟 8 美分，后 30 分钟 10 美分。整小时平均 9 美分，低于 10 美分的目标/);
      assert.deepEqual(await page.locator('.legend').evaluateAll(nodes=>nodes.map(node=>[
        node.dataset.pct,node.querySelector('span').textContent
      ])),[['70','7,000,000,000 A9'],['12','1,200,000,000 A9'],['18','1,800,000,000 A9']]);
      // Compare bar widths with the actual scenarios. Labels alone cannot catch a broken bar.
      const shares=await page.locator('.budget-bar,.refund-bar').evaluateAll(bars=>bars.map(bar=>{
        const [first,second]=bar.querySelectorAll('rect');
        const width=bar.viewBox.baseVal.width;
        const fraction=node=>Math.round(10000*(node?.width.baseVal.value||0)/width);
        return [fraction(first),fraction(second)];
      }));
      assert.deepEqual(shares,[[8333,1667],[5000,5000],[9500,500],[9000,1000],[9200,800],[8500,1500],[10000,0]]);
      // Check the parsed rows, including hidden examples, after HTML omits
      // optional end tags. No column can merge with the next cell or row.
      const tables = await page.locator('table').evaluateAll(tables=>tables.map(table=>[
        table.tHead.rows.length, table.tBodies.length, table.rows.length,
        [...new Set([...table.rows].map(row=>row.cells.length))]
      ]));
      assert.deepEqual(tables,[[1,1,4,[4]],[1,1,4,[4]],[1,1,10,[2]],[1,1,4,[4]],
        [1,1,4,[3]],[1,1,27,[4]],[1,1,6,[3]]]);
      const riskText = (await page.innerText('body')).replace(/\s+/g,' ');
      if(en){
        assert.match(riskText,/Count from the start of the round\. A deposit credited before hour 6 is early\. Exactly 6 hours or later is late\./);
        assert.match(riskText,/Miss · early 95 5 Miss · late 90 10 Miss · 40 early \+ 60 late 92 8 Exit during staking 85 15 Abort · active eligible stake 100 0/);
        assert.match(riskText,/40 early \+ 60 late gives 40×95% \+ 60×90% = 38 \+ 54 = 92/);
      } else {
        assert.match(riskText,/从开轮开始算，看每笔本金何时入账。不到 6 小时算早段，刚好满 6 小时及以后算晚段。/);
        assert.match(riskText,/没过关 · 早段 95 5 没过关 · 晚段 90 10 没过关 · 早 40 \+ 晚 60 92 8 锁仓期提前退出 85 15 技术中止 · 未退出有效本金 100 0/);
        assert.match(riskText,/40×95% \+ 60×90% = 38 \+ 54 = 92/);
      }
      for(const n of [7,8]){
        const row=page.locator('[data-hours="'+n+'"]');
        assert.equal(await row.locator('.on').count(),n);
        assert.equal(await row.locator('strong').innerText(),n+' / 12 · '+(en?(n===7?'Miss':'Pass'):(n===7?'没过关':'过关')));
      }
      assert.equal(await page.locator('script').count(),1);
      assert.equal(await page.locator('script[src="/greenpaper/reader.js"][integrity]').count(),1);
      assert.doesNotMatch(riskText,/小安|小林|未核验任何实际部署或资金状态/);
      const example=page.locator('.base-example');
      assert.match(await example.locator(':scope > p').textContent(),/≈2,874,743\.32 A9.*≈492,813\.14 A9/);
      assert.match(await example.locator('details').textContent(),/2,874,743\.326488706 A9.*492,813\.141683778 A9/s);
      const deployed=[
        'EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT',
        'EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J',
        'EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv'
      ];
      const digest='8576f3b4376a84db92508581bd9c93f355ddc8e9fbfca629332d0e597ce22d05';
      const tx='a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f';
      // An empty or blocked SVG reference must not leave the action icons blank.
      const visibleIcons=await page.locator('#verification use').evaluateAll(nodes=>nodes.filter(node=>{
        const box=node.getBBox();
        return box.width>0 && box.height>0;
      }).length);
      assert.equal(visibleIcons,11);
      const proof=page.locator('#verification .genesis-proof');
      assert.equal(await proof.locator('.contract strong').first().textContent(),en?'Card limit code':'上限核对码');
      assert.equal(await proof.locator(':scope > strong').textContent(),en?'First card issue':'首批冲关卡');
      assert.deepEqual(await proof.locator('dd').allTextContents(),['360,880','1,000,000']);
      assert.equal(await proof.locator('a').getAttribute('href'),'https://tonviewer.com/transaction/'+tx);
      assert.deepEqual(await page.locator('.contract code').allTextContents(),[...deployed,digest,tx]);
      for(const [i,value] of [digest,tx].entries()){
        await proof.locator('[data-copy]').nth(i).click();
        assert.equal(await page.evaluate(()=>window.copiedAddress),value);
      }
      for(const [i,address] of deployed.entries()){
        const item=page.locator('.contract').nth(i);
        assert.equal(await item.locator('a').getAttribute('href'),'https://tonviewer.com/'+address);
        await item.locator('[data-copy]').click();
        assert.equal(await page.evaluate(()=>window.copiedAddress),address);
      }
      for(const hash of ['#/rewards','#/round','#/market']){
        assert.equal(await page.locator('a.cta[href$="'+hash+'"]').count(),1);
      }
      for(const width of [320,360,375,390,430,760,820,1280,1380,1440]){
        await page.setViewportSize({width,height:880});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
        if(process.env.A9_UX_SHOTS && [320,375,390,760,1380].includes(width))
          await proof.screenshot({path:process.env.A9_UX_SHOTS+'/'+surface+'-paper-'+v+'-'+width+'.png'});
        assert.ok(await proof.locator('dt,dd,.compact-address').evaluateAll(nodes=>nodes.length===6 &&
          nodes.every(n=>n.offsetWidth>0 && n.scrollWidth<=n.clientWidth+1 &&
            n.offsetHeight<=Math.ceil(parseFloat(getComputedStyle(n).lineHeight))+1)),String(width));
        const layout=await page.evaluate(()=>{
          const rect=s=>document.querySelector(s).getBoundingClientRect();
          const [a,b]=document.querySelectorAll('#price table');
          return {
            mode:rect('#mode').height,
            gap:b.getBoundingClientRect().top-a.getBoundingClientRect().bottom,
            stripe:getComputedStyle(document.querySelector('.track div'),'::before').height,
            clip:getComputedStyle(document.querySelector('.track div')).overflow,
            inset:getComputedStyle(document.querySelector('.track div'),'::before').left,
            header:getComputedStyle(document.querySelector('header')).position,
            progress:rect('#progress').height
          };
        });
        assert.equal(layout.mode,44);
        assert.ok(layout.gap>=36);
        assert.equal(layout.inset,'0px');
        assert.equal(layout.stripe,'2px');
        assert.equal(layout.clip,'hidden');
        const visible=page.locator('.contract '+(width<=760?'.compact-address':'code')).first();
        assert.ok(await visible.isVisible());
        assert.equal(await visible.getAttribute('aria-label'),deployed[0]);
        assert.equal(await visible.getAttribute('title'),deployed[0]);
        assert.equal((await visible.innerText()).includes('…'),width<=760);
        assert.equal(layout.header,'sticky');
        assert.equal(layout.progress,2);
      }
      await page.setViewportSize({width:320,height:800});
      await page.click('[data-pct="12"]');
      assert.equal(await page.innerText('#pct'),'12%');
      assert.equal(await page.innerText('#pool'),en?'Team':'团队');
      assert.equal(await page.locator('.legend[aria-pressed="true"]').getAttribute('data-pct'),'12');
      await page.click('#cap');
      assert.match(await page.innerText('#flow'),/1,000/);
      // The calculator uses the same colour for next round's balance as both static outcomes.
      const matchesKey=()=>page.evaluate(()=>{
        const carry=getComputedStyle(document.querySelector('#flow .bar i:last-child')).backgroundColor;
        return [...document.querySelectorAll('.budget-bar rect:last-child')].every(bar=>getComputedStyle(bar).fill===carry);
      });
      assert.ok(await matchesKey());
      await page.selectOption('#hits','7');
      assert.ok(await matchesKey());
      assert.match(await page.innerText('#amount'),en?/Credited less than 6 hours after opening, get back 95 A9\. Credited at hour 6 or later, get back 90 A9/:/开轮后不足 6 小时入账，退 95 枚。刚好满 6 小时及之后入账，退 90 A9/);
      assert(await page.isDisabled('#time'));
      assert.equal(await page.locator('[data-day]:disabled').count(),4);
      await page.click('#reset');
      for(const day of [0,3,7,14]){
        const btn=page.locator('[data-day="'+day+'"]');
        await btn.click();
        assert.equal(await btn.getAttribute('aria-pressed'),'true');
        assert.equal(await page.inputValue('#time'),String(day*86400));
      }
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
      assert.equal(await page.locator('#plot .threshold text').textContent(),'$1.00');
      assert.equal(await page.locator('#plot #wash stop').count(),2);
      await page.locator('#plot').hover({position:{x:8,y:40}});
      assert.equal(await page.inputValue('#step'),'0');
      assert.match(await page.innerText('#point'),/0\.00116000/);
      await page.selectOption('#mode','1');
      assert.match(await page.innerText('#point'),/0\.00232000/);
      // The comparison tables keep the previous-target assumption, even in fixed mode.
      const crossing=page.locator('#price table').nth(1);
      assert.equal(await crossing.locator('th').first().textContent(),en?'Multiplier':'倍数');
      assert.match(await page.locator('#price h3').last().textContent(),en?/from the previous target/:/沿用上个目标/);
      assert.match(await page.locator('#price details summary').textContent(),en?/previous targets/:/沿用上个目标/);
      await page.locator('#price details summary').click();
      const [download]=await Promise.all([page.waitForEvent('download'),page.click('a[download]')]);
      assert.equal(download.suggestedFilename(),'steps.csv');
      checkCSV(await readFile(await download.path(),'utf8'));
      await page.click('a[href="#price"]');
      await page.waitForSelector('#paper-toc a[href="#price"][aria-current="location"]',{state:'attached'});
      assert.ok(await page.evaluate(()=>document.querySelector('#progress').getBoundingClientRect().width>0));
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
      await page.click('header .book-link[href="/greenpaper/'+suffix+'"]');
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
    assert.equal(await staticPage.locator('.story-graphic:visible').count(),8);
    await staticPage.close();
  }
});
