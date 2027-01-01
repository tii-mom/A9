// Run the shipped service worker against a loopback-only static server. No upstream proxy.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {extname,join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildV15ConfigPayload} from '../../backend/src/v15-indexer.mjs';

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.A9_PLAYWRIGHT_MODULE||'../../.github/ci-tools/node_modules/playwright');
const types={'.js':'text/javascript','.html':'text/html','.css':'text/css','.webmanifest':'application/manifest+json',
  '.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon','.webp':'image/webp','.woff2':'font/woff2'};

test('offline shell, foreground reads and safe PWA updates',{timeout:45000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-network-'));
  const site=join(dir,'site');
  const root=join(site,'publish','A9-first');
  let server,browser;
  t.after(async()=>{
    await browser?.close();
    if(server)await new Promise(resolve=>{
      server.close(resolve);
      server.closeAllConnections();
    });
    await rm(dir,{recursive:true,force:true});
  });
  execFileSync(process.execPath,[fileURLToPath(new URL('../../release/a9/web.mjs',import.meta.url)),site]);
  const sw=await readFile(join(root,'sw.js'),'utf8');
  const config=JSON.parse(sw.split('\n')[0].slice('const config='.length,-1));
  let revision=config.ver;
  const errors=[];
  server=createServer(async(req,res)=>{
    const reply=(code,body='',type='text/plain')=>{
      res.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store'});
      res.end(body);
    };
    if(req.method!=='GET'||req.headers.host!=='127.0.0.1:'+server.address().port){
      errors.push(req.method);
      return reply(403);
    }
    const url=new URL(req.url,'http://127.0.0.1');
    const path=url.pathname==='/'?'/index.html':url.pathname;
    if(!/^\/[\w./-]+$/.test(path)||path.includes('..')||req.headers.authorization)return reply(403);
    if(path==='/api/config'||path==='/api/rounds'){
      const data=path==='/api/rounds'?[]:buildV15ConfigPayload(
        {A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5',A9_ROUND_CONTROLLER_ADDRESS:'0:'+'1'.repeat(64)},
        {syncedAt:Date.now(),currentRoundId:0,poolRemainingRaw:'5103000000000000000'});
      return reply(200,JSON.stringify({ok:true,data}),'application/json');
    }
    if(path.startsWith('/api/'))return reply(401,'{"ok":false}','application/json');
    if(path==='/sw.js')return reply(200,sw.replace(config.ver,revision),types['.js']);
    if(path==='/pwa/retry.js'&&revision==='broken')return reply(200,'incomplete',types['.js']);
    try{reply(200,await readFile(join(root,path)),types[extname(path)])}catch{reply(404)}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({executablePath:process.env.A9_CHROMIUM_EXECUTABLE,
    args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page=await browser.newPage({viewport:{width:320,height:600},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(7000);
  page.on('pageerror',e=>errors.push(e.message));
  const entry=origin+'/?lang=en&theme=light#/market';
  const market=()=>page.locator('#app h1').filter({hasText:'Market'}).waitFor();
  await page.goto(entry);
  await market();
  await page.waitForFunction(()=>navigator.serviceWorker.controller!==null);

  await t.test('one pair of public GETs on resume, none while offline',async()=>{
    const wake=()=>page.evaluate(()=>{
      const reads=[],fetchOriginal=window.fetch;
      window.fetch=(url,options)=>{
        if(/^\/api\/(?:config|rounds)(?:\?|$)/.test(url))reads.push(url);
        return fetchOriginal(url,options);
      };
      for(const hidden of [true,false]){
        Object.defineProperty(document,'hidden',{value:hidden,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
        if(hidden)dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
      }
      dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
      if(navigator.onLine)dispatchEvent(new Event('online'));
      window.fetch=fetchOriginal;
      delete document.hidden;
      return reads.sort();
    });
    assert.deepEqual(await wake(),['/api/config?fresh=1','/api/rounds?fresh=1']);
    await market();
    await page.context().setOffline(true);
    await page.waitForFunction(()=>!navigator.onLine&&document.documentElement.hasAttribute('data-pwa-offline'));
    assert.deepEqual(await wake(),[]);
    await page.locator('#app h1').filter({hasText:'offline'}).waitFor();
    assert.ok(await page.evaluate(()=>document.querySelector('.pwa-notice').getBoundingClientRect().top>=
      document.querySelector('#header').getBoundingClientRect().bottom));
    await page.locator('[data-action=language]').click();
    await page.locator('.pwa-notice').filter({hasText:'已离线'}).waitFor();
    await page.locator('[data-action=language]').click();
  });

  await t.test('offline recovery keeps the page and language, drops private parameters',async()=>{
    await page.evaluate(()=>history.replaceState(null,'','/?lang=en&theme=light&session=sample#/market?order=sample'));
    await page.reload();
    await page.locator('#retry').click();
    assert.match(await page.locator('[role=status]').innerText(),/Still offline/);
    assert.equal(await page.locator('#retry').getAttribute('href'),entry);
    assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
    assert.match(await page.locator('#receipt').innerText(),/Do not pay again/);
    await page.context().setOffline(false);
    await page.waitForFunction(()=>navigator.onLine);
    await page.locator('#retry').click();
    await market();
    assert.equal(page.url(),entry);
    assert.equal(await page.evaluate(async()=>(
      await fetch('/pwa/retry.js',{headers:{Authorization:'test-only'}})).status),403);
    const cached=await page.evaluate(async()=>(
      await Promise.all((await caches.keys()).map(async name=>(await (await caches.open(name)).keys()).map(r=>r.url.slice(location.origin.length))))
    ).flat().sort());
    assert.deepEqual(cached,Object.keys(config.assets).sort());
    assert.ok(cached.every(path=>/^\/(offline\.html|pwa\/(shell\.css|retry\.js|\d+\.png)|favicon\.svg|a9-[\w.-]+\.(png|ico))$/.test(path)));
  });

  await t.test('a damaged update rolls back and a valid update waits for open pages',async()=>{
    const update=async version=>{
      revision=version;
      await page.evaluate(async()=>{await (await navigator.serviceWorker.ready).update()});
      await page.waitForFunction(async()=>!(await navigator.serviceWorker.ready).installing);
    };
    await update('broken');
    assert.deepEqual(await page.evaluate(()=>caches.keys()),[config.prefix+config.ver]);
    await update('next');
    await page.locator('.pwa-notice').filter({hasText:'Update ready'}).waitFor();
    assert.ok(await page.evaluate(async()=>!!(await navigator.serviceWorker.ready).waiting));
    assert.equal(page.url(),entry);
    assert.deepEqual(errors,[]);
    await page.context().close();
  });

  await t.test('blocked worker keeps bilingual controls usable, an inaccurate offline hint still allows a public read',async()=>{
    const blocked=await browser.newPage({viewport:{width:320,height:568},isMobile:true,hasTouch:true});
    blocked.setDefaultTimeout(7000);
    await blocked.addInitScript(()=>{
      navigator.serviceWorker.register=()=>Promise.reject(Error('storage disabled'));
    });
    await blocked.goto(entry);
    await blocked.locator('.pwa-notice').filter({hasText:'Offline mode unavailable'}).waitFor();
    await blocked.locator('[data-action=language]').click();
    await blocked.locator('.pwa-notice').filter({hasText:'离线功能暂不可用'}).waitFor();
    assert.ok(await blocked.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
      document.querySelector('.pwa-notice').getBoundingClientRect().top>=document.querySelector('#header').getBoundingClientRect().bottom));
    await blocked.addInitScript(()=>Object.defineProperty(navigator,'onLine',{value:false}));
    await blocked.goto(entry);
    await blocked.locator('#app h1').filter({hasText:'Market'}).waitFor();
    await blocked.close();
  });
});
