import {createRequire} from 'node:module';
import {createServer,get} from 'node:http';
import {readFileSync} from 'node:fs';
import {extname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {buildReleaseManifest, sha256Hex} from '../packages/pulse/release-manifest.mjs';
import { collectAssets, retainedRouter } from './lib/retained-assets.mjs';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const {chromium} = require('playwright');
const baseline = process.argv[2];
if (!baseline) throw Error('Pass read-only directory containing tx-web and tx-mini');
const paths = {oldWeb:baseline+'/tx-web',oldMini:baseline+'/tx-mini',web:'output/pinned-web', direct:'output/pinned-direct', mini:'output/pinned-mini'};
const build = {}, machines = {}, types = {'.css':'text/css','.js':'text/javascript','.html':'text/html','.ico':'image/x-icon','.webmanifest':'application/manifest+json','.woff2':'font/woff2','.svg':'image/svg+xml','.json':'application/json','.avif':'image/avif','.webp':'image/webp','.png':'image/png'};
// Frozen, reviewed offline inputs. R3 includes late catalog handling across Web and Mini.
const pinned = {
  "oldWeb": "54e6c9038f26dcc94f68bd18c9d56c0ea032c7f30d829248edd412e1c87e7d6d",
  "oldMini": "8a4161e8557cb43146e9b0aaff819e4f820cedae0ff3744c1b54f07a9432f064",
  "web": "d1574a07af83370482c5d1189dc995c662f4fdbb2db7b5f48adbc46f78013a36",
  "direct": "6725a82560fcc5cbb1cc24c6cf075a37627588f769c8df230afdf151463767cd",
  "mini": "872746506a4c351ab99876241f8c99d2627b92d6a0bcd2a76cafaaa24fdbd085"
};
const surface = k => k==='oldMini'||k==='mini' ? 'mini' : 'web';
const groups={web:[],mini:[]},routers={};
let simulated = 0;
globalThis.fetch = async () => { simulated++; return new Response('{"ok":false}',{status:503,headers:{'Content-Type':'application/json'}}) };
for (const [key,dir] of Object.entries(paths)) {
  const registration = await collectAssets({dir, surface:surface(key), network:'mainnet', expectedTree:pinned[key]});
  groups[surface(key)].push(registration);
  const actual = await buildReleaseManifest({dir,kind:'transactions-'+surface(key),surface:surface(key),network:'mainnet'});
  assert.equal(actual.treeSha256,pinned[key]);
  const files = new Map(actual.files.map(f=>{
    const bytes = readFileSync(dir+'/'+f.path);
    assert.equal(sha256Hex(bytes),f.sha256);
    return ['/'+f.path,bytes];
  }));
  const html = files.get('/index.html').toString();
  const live = files.get('/live.js').toString();
  const worker = (await import('data:text/javascript;base64,'+files.get('/_worker.js').toString('base64'))).default;
  build[key] = {tree:actual.treeSha256, html:sha256Hex(html), worker:sha256Hex(files.get('/_worker.js')), live:sha256Hex(live), wallet:sha256Hex(files.get('/wallet.js')), direct:live.includes('/api/presale/direct-intent')};
  if (build[key].direct!==(key==='direct') || !live.includes('wallet.js?v='+build[key].wallet.slice(0,16))) throw Error('bundle mismatch '+key);
  machines[key] = req=>worker.fetch(req, {ASSETS:{fetch:async r=>{
    let p = new URL(r.url).pathname;
    if (p==='/') p='/index.html';
    if (!files.has(p)) return new Response(null,{status:404});
    return new Response(files.get(p),{headers:{'content-type':types[extname(p)]||'application/octet-stream'}});
  }}});
}

let selected, afterHtml, requests=[], errors=0;
const servers={}, origins={};
let guard=false, missing=false;
for (const [scope,releases] of Object.entries(groups)){
  const server=createServer(async (req,res)=>{
    const reject=(status=404)=>{res.writeHead(status,{'cache-control':'no-store','content-type':'text/plain'});res.end()};
    try {
      const here = origins[scope];
      const router=routers[scope];
      const match = router.serve({host:req.headers.host, method:req.method, target:req.url});
      const u=new URL(req.url,here);
      const active=u.pathname==='/' ? selected : (afterHtml||selected);
      if (!active || surface(active)!==scope) return reject();
      if (missing && u.pathname==='/live.js') return reject();
      if (req.method!=='GET') return reject(405);
      let response = match ?? await machines[active](new Request(u));
      if (guard && u.pathname==='/' && response.status===200) {
        response = router.shell(await response.text(),response.headers);
      }
      const body=Buffer.from(await response.arrayBuffer());
      if (['/','/live.js'].includes(u.pathname)) requests.push({file:u.pathname, active, retained:!!match,
        status:response.status, cache:response.headers.get('cache-control')});
      res.writeHead(response.status,Object.fromEntries(response.headers));
      res.end(body);
    } catch { errors++; reject(500); }
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  origins[scope]='http://127.0.0.1:'+server.address().port;
  servers[scope]=server;
  routers[scope] = retainedRouter({origin:origins[scope],surface:scope,network:'mainnet',releases});
}
function probe(scope,path,badHost=false){
  return new Promise((ok,fail)=>{
    const port=servers[scope].address().port;
    get({hostname:'127.0.0.1',port,path,headers:badHost?{Host:'127.0.0.1:1'}:{}},res=>{
      const chunks=[];
      res.on('data',c=>chunks.push(c));
      res.on('end',()=>{const body=Buffer.concat(chunks);ok({status:res.statusCode,bytes:body.length,cache:res.headers['cache-control'],sha:sha256Hex(body)})});
    }).on('error',fail)
  });
}
const browser = await chromium.launch({channel:'chrome',headless:true,args:['--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=127.0.0.1','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disable-quic','--disable-background-networking','--disable-extensions']});
const result = {head:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),node:process.version,os:process.platform,arch:process.arch,chrome:browser.version(),playwright:require('playwright/package.json').version,build,valid:[],rejected:[],switchDuringLoad:[]};
try {
  async function step(context, version, target=null) {
    const origin=origins[surface(version)];
    const page = await context.newPage(), cdp=await context.newCDPSession(page);
    const pageErrors = [];
    page.on('pageerror',e=>pageErrors.push(e.name));
    let parsed;
    await cdp.send('Debugger.enable');
    cdp.on('Debugger.scriptParsed',e=>{if(e.url.startsWith(origin+'/live.js?')) parsed=e});
    selected = version; afterHtml=target; requests=[];
    const nav=await page.goto(origin+'/',{waitUntil:'load',timeout:10000});
    const htmlSha=sha256Hex(await nav.body());
    if (!parsed) throw Error('missing parsed source '+version);
    const source=(await cdp.send('Debugger.getScriptSource',{scriptId:parsed.scriptId})).scriptSource;
    const jsSha=sha256Hex(source);
    const dom=await page.evaluate(()=>({
      urlVersion:new URL(document.querySelector('script[type=module]').src).searchParams.get('v'),
      preloadVersion:new URL(document.querySelector('link[rel=modulepreload]').href).searchParams.get('v'),
      transfer:performance.getEntriesByType('resource').filter(r=>new URL(r.name).pathname==='/live.js').map(r=>r.transferSize),
      headerMounted:!!document.querySelector('#header button, #header a')
    }));
    const direct=source.includes('/api/presale/direct-intent');
    const input=build[version],expected=build[version];
    // Request the lazy wallet asset after the shell switch; never execute it.
    const walletSha=await page.evaluate(async version=>{
      window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
      const response=await fetch('/wallet.js?v='+version,{credentials:'omit'});
      if (!response.ok) throw Error('wallet resource unavailable');
      const digest=await crypto.subtle.digest('SHA-256',await response.arrayBuffer());
      return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    },input.wallet.slice(0,16));
    const pass = walletSha===input.wallet && htmlSha===input.html && dom.urlVersion===input.live.slice(0,16) && dom.preloadVersion===dom.urlVersion &&
      new URL(parsed.url).searchParams.get('v')===dom.urlVersion && jsSha===expected.live && expected.direct===direct &&
      dom.headerMounted && pageErrors.length===0 && requests.some(r=>r.file==="/live.js" && r.retained && r.active===(target||version) && r.status===200 && r.cache.includes("immutable")) && requests.some(r=>r.file==='/' && r.status===200 && r.cache.includes('must-revalidate'));
    const info={version,target,...dom,htmlSha,jsSha,walletSha,direct,requests,pageErrors,observedExpectedBytes:pass,matchedHtml:input.live===jsSha};
    await page.close();
    return info;
  }

  for (const scope of ['web','mini']){
    selected=scope; afterHtml=null;
    for (const entry of routers[scope].routes) {
      const path=entry.target;
      const r=await probe(scope,path);
      result.valid.push({scope,path,...r,pass:r.status===200 && r.sha===entry.sha});
    }
    const use=build[scope].live.slice(0,16), other=build[scope==='web'?'mini':'direct'];
    const cases={
      'bad-host':'/live.js?v='+use,
      'wrong-surface':'/live.js?v='+other.live.slice(0,16),
      'wallet-wrong-surface':'/wallet.js?v='+other.wallet.slice(0,16),
      'unknown-version':'/live.js?v=0000000000000000',
      'wrong-path':'/wallet.js?v='+use,
      'missing-version':'/live.js',
      'unknown-path':'/missing.js?v='+use,
      'empty-version':'/live.js?v=',
      'short-version':'/live.js?v='+use.slice(0,12),
      'duplicate-version':'/live.js?v='+use+'&v='+use,
      'extra-query':'/live.js?v='+use+'&x=1',
      'encoded-key':'/live.js?%76='+use,
      'case-change':'/live.js?v='+use.toUpperCase()
    };
    for(const [label,path] of Object.entries(cases)){
      const bad=label==='bad-host',r=await probe(scope,path,bad);
      result.rejected.push({scope,label,status:r.status,bytes:r.bytes,cache:r.cache,pass:r.status===(bad?421:404)&&r.bytes===0&&r.cache==='no-store'});
    }
  }
  for(const [start,finish] of [['web','direct'],['direct','web'],['oldWeb','direct'],['direct','oldWeb'],['oldMini','mini'],['mini','oldMini']]){
    const fresh=await browser.newContext();
    result.switchDuringLoad.push({during:await step(fresh,start,finish),next:await step(fresh,finish)});
    await fresh.close();
  }

  assert.equal(result.valid.length,45);
  assert.equal(result.rejected.length,26);
  guard=true;
  result.recovery=[];
  for(const key of ['direct','mini']){
    const scope=surface(key), origin=origins[scope];
    selected=key;
    afterHtml=key==='direct'?'web':'oldMini';
    const ctx=await browser.newContext();
    const page=await ctx.newPage();
    const events=[];
    page.on('request',r=>{if(r.method()!=='GET')events.push(r.method())});
    missing=true;
    const failed=page.waitForResponse(r=>r.url().startsWith(origin+'/live.js?')&&r.status()===404);
    await page.goto(origin+'/',{waitUntil:'load'});
    await failed;
    const tip=page.locator('#a9wait');
    await tip.waitFor({state:'visible',timeout:10000});
    assert.match(await tip.textContent(),/勿重复付款/);
    assert.equal(await page.locator('button').count(),0);
    missing=false;
    selected=afterHtml;
    afterHtml=null;
    await Promise.all([page.waitForURL(origin+'/?lang=zh#/vault'),tip.locator('a').click()]);
    await page.locator('#header button,#header a:not(#a9wait a)').first().waitFor();
    assert.equal(await page.locator('#a9wait').count(),0);
    // Same-tab app resume and a fresh open are distinct events. No wallet
    // transport or transaction request is allowed in this simulation.
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
    const version=await page.locator('script[type=module]').getAttribute('src');
    assert.ok(version.includes(build[selected].live.slice(0,16)));
    assert.deepEqual(events,[]);
    result.recovery.push({entry:key,after:selected,missingBlocked:true,reopenedVault:true,syntheticPageshow:true,nonGet:events});
    await ctx.close();
  }
  const states={allow:result.valid.map(r=>r.pass),deny:result.rejected.map(r=>r.pass),split:result.switchDuringLoad.map(r=>r.during.observedExpectedBytes && r.during.matchedHtml),next:result.switchDuringLoad.map(r=>r.next.observedExpectedBytes && r.next.matchedHtml)};
  result.summary={errors,simulated};
  for(const [name,flags] of Object.entries(states)){
    result.summary[name]={total:flags.length,pass:flags.filter(Boolean).length,fail:flags.filter(x=>!x).length};
    if (!flags.length || flags.some(x=>!x)) process.exitCode=1;
  }
  if(errors) process.exitCode=1;
  console.log(JSON.stringify(result,null,2));
} finally {await browser.close(); for (const srv of Object.values(servers)) srv.close()}
