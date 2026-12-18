import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {release} from './release.mjs';
import {startPreview} from './serve.mjs';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.A9_PLAYWRIGHT_MODULE || '../../.github/ci-tools/node_modules/playwright');

async function exportApp(t,channel) {
  const root = await mkdtemp(join(tmpdir(),'pulse-pwa-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const out = join(root,channel);
  if (channel === 'demo') {
    execFileSync(process.execPath,[fileURLToPath(new URL('demo.mjs',import.meta.url)),'mini',out]);
  } else await release({network:channel,surface:'web',out});
  return out;
}

test('installable shells launch without user parameters and keep wallet metadata isolated',async t=>{
  for (const [channel,label] of [['demo','A9 Demo'],['testnet','A9 Testnet'],['mainnet','A9']]) {
    const out = await exportApp(t,channel);
    const shell = await readFile(join(out,'index.html'),'utf8');
    assert.ok(shell.includes('name="apple-mobile-web-app-title" content="'+label+'"'));
    assert.match(shell,/rel="manifest" href="\.\/a9\.webmanifest"/);
    assert.match(shell,/manifest-src 'self'/);
    assert.match(shell,/worker-src 'none'/);
    const manifest = JSON.parse(await readFile(join(out,'a9.webmanifest'),'utf8'));
    assert.deepEqual([manifest.name,manifest.short_name,manifest.id,manifest.scope,manifest.start_url,manifest.display],
      [label,label,'./a9-'+channel,'./','./','standalone']);
    assert.deepEqual(manifest.icons.map(i=>[i.sizes,i.purpose]),[['192x192','any'],['512x512','any'],['512x512','maskable']]);
    async function png(path) {
      const data = await readFile(join(out,path));
      assert.equal(data.toString('hex',0,8),'89504e470d0a1a0a');
      return data.readUInt32BE(16)+'x'+data.readUInt32BE(20);
    }
    for (const icon of manifest.icons) assert.equal(await png(icon.src),icon.sizes);
    assert.equal(await png('pwa/apple-touch-icon.png'),'180x180');
    const launches = [...shell.matchAll(/rel="apple-touch-startup-image" media="\(device-width: (\d+)px\) and \(device-height: (\d+)px\) and \(-webkit-device-pixel-ratio: (\d+)\) and \(orientation: portrait\)" href="([^"]+)"/g)];
    assert.equal(launches.length,11);
    for (const [,width,height,ratio,path] of launches) assert.equal(await png(path),width*ratio+'x'+height*ratio);
    if (channel !== 'demo') {
      const server = await startPreview({dir:out,port:0});
      try {
        const res = await fetch('http://127.0.0.1:'+server.address().port+'/a9.webmanifest');
        assert.match(res.headers.get('content-type'),/^application\/manifest\+json/);
        assert.match(res.headers.get('cache-control'),/must-revalidate/);
        assert.deepEqual(await res.json(),manifest);
      } finally { await new Promise(resolve=>server.close(resolve)); }
    }
  }
});

test('mobile install help handles prompts, Safari, Telegram and installed windows without persistence',async t=>{
  const browser = await chromium.launch({executablePath:process.env.A9_CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  const demo = await exportApp(t,'demo');
  const live = await exportApp(t,'testnet');
  const origin = 'https://pulse.invalid';
  const errors = [];
  async function guide(out,{ios=false,installed=false,telegram=false,secure=true}={}) {
    const site = secure ? origin : 'http://pulse.invalid';
    const page = await browser.newPage({
      viewport:{width:320,height:568},isMobile:true,hasTouch:true,reducedMotion:'reduce',
      userAgent:ios ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) Mobile/15E148 Safari/604.1' : 'Android Chrome/132.0 Mobile',
    });
    page.setDefaultTimeout(4000);
    page.on('pageerror',e=>errors.push(e.message));
    if (installed) await page.addInitScript(()=>Object.defineProperty(navigator,'standalone',{value:true}));
    await page.route('**/*',route=>{
      const url = new URL(route.request().url());
      if (url.origin!==site || route.request().method()!=='GET') {
        errors.push(url.pathname);
        return route.abort();
      }
      if (out===live && ['/api/config','/api/rounds'].includes(url.pathname)) return route.fulfill({status:503,json:{ok:false}});
      return route.fulfill({path:join(out,url.pathname==='/'?'index.html':url.pathname)});
    });
    await page.goto(site+'/?lang='+(ios?'zh':'en')+(telegram?'&tgWebAppPlatform=ios':'')+'#/team');
    await page.locator(out===live?'#header [data-action=network]':'[data-action=profile]').tap();
    await page.locator('dialog[open]').waitFor();
    if (!installed) {
      if (out===demo) assert.ok(await page.locator('.legal-links').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
      await page.locator('.install-guide summary').tap();
      assert.ok(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth));
    }
    return page;
  }
  const android = await guide(demo);
  const cdp = await android.context().newCDPSession(android);
  const result = await cdp.send('Page.getAppManifest');
  assert.deepEqual(result.errors,[]);
  assert.equal(JSON.parse(result.data).name,'A9 Demo');
  assert.deepEqual((await cdp.send('Page.getInstallabilityErrors')).installabilityErrors,[]);
  const install = android.locator('.install-guide button');
  assert.match(await android.locator('.install-guide').innerText(),/Chrome/);
  assert.ok(await android.evaluate(()=>{
    window.prompts = 0;
    const event = new Event('beforeinstallprompt',{cancelable:true});
    event.prompt=async()=>{ window.prompts++; };
    return !dispatchEvent(event);
  }));
  await install.tap();
  assert.equal(await android.evaluate(()=>window.prompts),1);
  assert.ok(await install.isHidden());
  assert.equal(await android.evaluate(()=>localStorage.length+sessionStorage.length),0);
  assert.deepEqual(await android.evaluate(()=>caches.keys()),[]);
  assert.equal(await android.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).length),0);
  await android.evaluate(()=>dispatchEvent(new Event('appinstalled')));
  assert.equal(await android.locator('.install-guide').count(),0);
  const safari = await guide(live,{ios:true});
  assert.match(await safari.locator('.install-guide').innerText(),/Safari.*分享.*添加到主屏幕/);
  const telegram = await guide(demo,{ios:true,telegram:true});
  assert.match(await telegram.locator('.install-guide').innerText(),/在浏览器打开/);
  const standalone = await guide(demo,{ios:true,installed:true});
  assert.equal(await standalone.locator('.install-guide').count(),0);
  const lan = await guide(demo,{secure:false});
  assert.match(await lan.locator('.install-guide').innerText(),/HTTPS/);
  assert.deepEqual(errors,[]);
});
