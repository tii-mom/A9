import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { release, releaseAssets, releaseWorker } from './release.mjs';

const cli = fileURLToPath(new URL('release.mjs', import.meta.url));
const appMetadata = ['a9.json', 'tonconnect-manifest.json', 'assets/token/a9-token-2048.png'];
const tmp = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-export-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
};
const snapshot = async dir => {
  const files = new Map();
  for (const name of (await readdir(dir, {recursive: true})).sort()) {
    const file = join(dir, name);
    if ((await stat(file)).isFile()) files.set(name, await readFile(file));
  }
  return files;
};

test('release CLI checks scope and refuses ambiguous arguments and existing paths', async t => {
  const dir = await tmp(t);
  for (const args of [
    [], ['--out',dir,'--network','auto','--surface','mini'],
    ['--out',dir,'--network','testnet','--surface','unknown'],
    ['--out',dir,'--network','mainnet','--surface','web','--network','testnet'],
  ]) {
    const result = spawnSync(process.execPath, [cli,...args], { encoding:'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Supply --out|Expected --out/);
  }
  await assert.rejects(release({out:dir, network:'testnet',surface:'mini'}), {code:'EEXIST'});
  assert.deepEqual(await readdir(dir), []);
});

test('public Pages trees are deterministic, self-contained and isolated from preview and legacy UI', async t => {
  const dir = await tmp(t);
  const files = new Map();
  for (const network of ['testnet','mainnet']) {
    for (const surface of ['mini','web']) {
      const out = join(dir, network + surface);
      const result = spawnSync(process.execPath, [cli,'--out',out,'--network',network,'--surface',surface], { encoding:'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const tree = await snapshot(out);
      const repeat = out + '-repeat';
      await release({out:repeat, network,surface});
      assert.deepEqual(tree, await snapshot(repeat));
      const extra = network === 'mainnet' && surface === 'mini' ? appMetadata : [];
      const illustrated = network === 'mainnet';
      const icons = ['favicon.ico','mark.svg'].map(name =>
        name+'?v='+createHash('sha256').update(tree.get(name)).digest('hex').slice(0,12));
      const shell = await readFile(new URL('./index.html',import.meta.url),'utf8');
      for (const [path,bytes] of [...tree, ['demo/index.html',shell]]) {
        if (!path.endsWith('.html')) continue;
        const head = String(bytes).split('</head>')[0];
        const links = [...head.matchAll(/<link rel="icon"[^>]* href="\/?([^"]+)"/g)];
        assert.deepEqual(links.map(m=>m[1]),icons,path);
        if (illustrated) assert.doesNotMatch(String(bytes), /v17\.4|v174-chain-reader|测试网|testnet/i, path);
      }
      const mark = String(tree.get('mark.svg'));
      assert.match(mark, /<rect [^>]*rx="\d+" fill="#04090C"\/>[\s\S]*<path fill="#31F92E"/);
      assert.doesNotMatch(String(tree.get('style.css')), /mask:[^;{}]*mark\.svg|\.brand img\{filter:/);

      const official = network === 'mainnet' && surface === 'web';
      const siteFiles = official ? ['sitemap.xml','share/a9-mainnet-1200x630.png'] : [];
      const paperFiles = illustrated ? ['greenpaper/reader.js','greenpaper/steps.csv',
        ...['en','light','en-light'].map(v=>'greenpaper/'+v+'/index.html')] : [];
      assert.deepEqual(Array.from(tree.keys()).filter(k => k.endsWith('.js')),
        illustrated ? ['_worker.js','greenpaper/reader.js','live.js'] : ['_worker.js','live.js']);
      for (const key of tree.keys()) {
        if (paperFiles.includes(key)) continue;
        if (extra.includes(key)) {
          assert.deepEqual(tree.get(key), await readFile(new URL('../protocol/' + key, import.meta.url)));
          continue;
        }
        if (key === 'a9.webmanifest' || key.startsWith('pwa/')) {
          assert.match(key,/^(?:a9\.webmanifest|pwa\/(?:192|512|maskable|apple-touch-icon|launch-(?:640x1136|750x1334|1125x2436|1170x2532|1179x2556|1206x2622|828x1792|1242x2688|1284x2778|1290x2796|1320x2868))\.png)$/);
          continue;
        }
        assert.match(key,/^(?:_worker\.js|live\.js|(?:style|market|live|live-market|account)\.css|(?:mark|avatar)\.svg|favicon\.ico|robots\.txt|sitemap\.xml|share\/a9-mainnet-1200x630\.png|(?:greenpaper\/index|index|privacy|terms|404)\.html|fonts\/(?:Rubik-OFL\.txt|rubik-ui\.woff2)|foil\/(?:levels|mint|round|crest)\.(?:avif|webp)|foil\/greenpaper\.webp|chests\/cases\.(?:avif|webp))$/);
        if (key.endsWith('.css')) {
          const css = String(tree.get(key));
          assert.doesNotMatch(css, /@import/i);
          for (const [,path] of css.matchAll(/url\(['"]?(.*?)['"]?\)/g)) {
            if (!path.startsWith('data:')) assert.ok(tree.has(path.replace(/^\.\//,'')), path);
          }
        }
      }
      const index = String(tree.get('index.html'));
      assert.match(index, /connect-src 'self'/);
      assert.match(index, /src="\.\/live\.js"/);
      assert.doesNotMatch(index, /bundle\/|demo|preview|mode=|runtime-config/i);
      for (const [,path] of index.matchAll(/(?:src|href)="([^"]+)"/g)) {
        if (/^https?:/.test(path)) continue;
        const asset = icons.find(icon=>path==='/'+icon);
        assert.ok(tree.has(asset ? asset.split('?')[0] : path.replace(/^\.\//,'')),path);
      }
      assert.deepEqual([...tree.keys()].sort(), [...releaseAssets,...extra,...paperFiles,...siteFiles,'_worker.js'].sort());
      assert.equal(String(tree.get('_worker.js')),releaseWorker(network, surface));
      assert.match(String(tree.get('404.html')), /href="\/"/);
      assert.equal(String(tree.get('robots.txt')), official
        ? 'User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: https://a9.lat/sitemap.xml\n'
        : 'User-agent: *\nDisallow: ' + (surface==='web' && network==='mainnet' ? '/api/' : '/') + '\n');
      const live = String(tree.get('live.js'));
      assert.doesNotMatch(live,/__A9_NETWORK__|__A9_SURFACE__|demo-(?:data|history|market)|sendTransaction|\/bundle\//);
      assert.match(live,/\/api\/config/);
      assert.match(live,/\/api\/rounds/);
      files.set(network+surface, live);
      // Resolve all nine preference paths through the exported handler and the actual tree.
      const {default:handler}=await import('data:text/javascript;base64,'+tree.get('_worker.js').toString('base64'));
      for (const name of appMetadata) {
        const request = new Request('https://app.a9.lat/' + name, {headers:{origin:'https://wallet.invalid',cookie:'ignored=1'}});
        const response = await handler.fetch(request, {ASSETS:{fetch(req) {
          assert.ok(extra.includes(name));
          assert.equal(req.url, request.url);
          assert.deepEqual(Object.fromEntries(req.headers), {});
          return new Response(tree.get(name), {headers:{'content-type':name.endsWith('.png') ? 'image/png' : 'application/json'}});
        }}});
        assert.equal(response.status, extra.includes(name) ? 200 : 404);
        assert.equal(response.headers.get('access-control-allow-origin'), extra.includes(name) ? '*' : null);
        if (extra.includes(name)) assert.deepEqual(Buffer.from(await response.arrayBuffer()),tree.get(name));
      }
      const aliases=new Map([['/greenpaper/','greenpaper/index.html']]);
      const env={ASSETS:{fetch(req){
        const path=new URL(req.url).pathname;
        const key=path.startsWith('/greenpaper/')?path.slice(1)+'index.html':path.slice(1)+'.html';
        assert.ok(tree.has(key),key);
        return new Response(tree.get(key));
      }}};
      for(const page of ['terms','privacy','greenpaper']){
        const key=page==='greenpaper'?'greenpaper/index.html':page+'.html';
        for(const variant of ['en','light','en-light']){
          const path='/'+page+'/'+variant+'/';
          const res=await handler.fetch(new Request('https://site.invalid'+path),env);
          assert.equal(res.status,200,path);
          const view=await res.text();
          if (illustrated && page==='greenpaper') {
            const target=path.slice(1)+'index.html';
            assert.equal(view,String(tree.get(target)));
            assert.ok(view.includes('<html lang="'+(variant.startsWith('en')?'en':'zh-CN')+'" class="'+(variant.endsWith('light')?'light':'')+'">'));
            aliases.set(path,target);
            continue;
          }
          assert.equal(view.includes('<details class="language" open>'),variant.startsWith('en'));
          assert.equal(view.includes('<details class="light" open>'),variant.endsWith('light'));
          const base=String(tree.get(key));
          assert.equal(view.slice(view.indexOf('<main')),base.slice(base.indexOf('<main')));
          aliases.set(path,key);
        }
      }
      for (const name of ['terms.html','privacy.html','greenpaper/index.html',...paperFiles.filter(f=>f.endsWith('.html'))]) {
        const html = String(tree.get(name));
        if (illustrated && name.startsWith('greenpaper/')) {
          const hash=createHash('sha256').update(tree.get('greenpaper/reader.js')).digest('base64');
          const tag='<script defer src="/greenpaper/reader.js" integrity="sha256-'+hash+'"></script>';
          assert.ok(html.includes(tag));
          assert.doesNotMatch(html.replace(tag,''),/<script|<iframe|<form\b|<object|<embed|\bon\w+\s*=|javascript:/i);
          assert.match(html,/href="\/\?(?:lang=en&amp;)?theme=(?:dark|light)"/);
          assert.match(html,/id="time"/);
          assert.match(html,/id="step"/);
        } else {
          assert.doesNotMatch(html,/<script|<button|<input|<iframe|<form\b/i);
          assert.match(html,/lang="en"/);
          assert.match(html,/href="(?:\/|\.\.\/)"/);
        }
        // CSS selectors like [href="#section-4"] are not document links.
        const markup=html.replace(/<style>.*?<\/style>/gs,'');
        for (const [,link] of markup.matchAll(/(?:href|src|srcset)="([^"]+)"/g)) {
          const resolved = new URL(link,'https://site.invalid/'+name);
          if (illustrated && name.startsWith('greenpaper/') && [
            'https://tonviewer.com/EQD5ERoni3ivh1NENIOFB7LqvkCZxCukHEnMxDJQvGabgDmT',
            'https://tonviewer.com/EQDS2JL7UTzLH7DBcWoOugjY83IATPoQa3fcGt-3a-fdiK4J',
            'https://tonviewer.com/transaction/a724d51698cb9b6832797ae250e7b4b6c5c7e3f7625340ab17c14c26da17261f',
            'https://tonviewer.com/EQDvqsqV4wxrwZlvY1Iwfc5T4bs8zn86xK1r-YdZIvLk1uBv',
            'https://t.me/a9lat','https://x.com/A9_Ton',
          ].includes(link)) {
            const tags=markup.match(/<[^>]*>/g).filter(tag=>tag.includes('"'+link+'"'));
            assert.ok(tags.length && tags.every(tag=>tag.startsWith('<a ') && tag.includes('href="'+link+'"') &&
              tag.includes('target="_blank"') && tag.includes('rel="noopener noreferrer"')));
            continue;
          }
          assert.equal(resolved.origin,'https://site.invalid');
          const target = aliases.get(resolved.pathname) || resolved.pathname.slice(1) || 'index.html';
          assert.ok(tree.has(target),link);
          if (illustrated && name.startsWith('greenpaper/') && ['#/rewards','#/market','#/round?practice=1'].includes(resolved.hash)) {
            assert.equal(target,'index.html');
            assert.match(link,/^\/\?(?:lang=en&amp;)?theme=(?:light|dark)#/);
          } else if (resolved.hash==='#/rules') {
            assert.equal(target,'index.html');
            assert.ok(String(tree.get('live.js')).includes('/rules'));
          } else if (resolved.hash) assert.ok(String(tree.get(target)).includes('id="'+resolved.hash.slice(1)+'"'),link);
        }
      }
      const greenpaper = String(tree.get('greenpaper/index.html'));
      assert.doesNotMatch(greenpaper,/红皮书|redpaper/i);
      if (illustrated) {
        assert.match(greenpaper, /<title>A9 · 绿皮书/);
        assert.match(String(tree.get('greenpaper/en/index.html')), /<title>A9 · Greenpaper/);
      } else assert.match(greenpaper, /绿皮书.*Greenpaper/);
      for (const text of ['id="model"','id="bp-principal-risk"','principal-risk','1,000 A9','0.30 GRAM','0.22 GRAM','0.34 GRAM','链下计算']) assert.ok(greenpaper.includes(text),text);
    }
  }
  assert.notEqual(files.get('testnetmini'),files.get('mainnetmini'));
  assert.notEqual(files.get('testnetweb'),files.get('testnetmini'));
});

test('mainnet mini keeps the frozen token URI without opening other routes or relabeling HTML', async () => {
  // The legacy ops/deploy-console bundle is not part of this repository. The
  // migrated public token metadata in packages/protocol is the source of truth:
  // the token URI base stays https://app.a9.lat and release() verifies a9.json.
  const token = JSON.parse(await readFile(new URL('../protocol/a9.json', import.meta.url)));
  const manifest = JSON.parse(await readFile(new URL('../protocol/tonconnect-manifest.json', import.meta.url)));
  assert.equal(manifest.url, 'https://app.a9.lat');
  assert.equal(manifest.iconUrl, 'https://app.a9.lat/assets/token/a9-token-2048.png');
  const png = await readFile(new URL('../protocol/assets/token/a9-token-2048.png', import.meta.url));
  const version = createHash('sha256').update(png).digest('hex').slice(0,16);
  assert.equal(token.image, manifest.iconUrl + '?v=' + version);
  const code = releaseWorker('mainnet','mini');
  const {default:worker} = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const icon = await worker.fetch(new Request(token.image), {ASSETS:{fetch:request => {
    assert.equal(request.url, manifest.iconUrl);
    return new Response(png, {headers:{'content-type':'image/png'}});
  }}});
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()), png);
  const env = {ASSETS:{fetch:() => new Response('fallback', {headers:{'content-type':'text/html'}})}};
  for (const name of appMetadata) {
    const url = 'https://app.a9.lat/' + name;
    const wrong = await worker.fetch(new Request(url),env);
    assert.equal(wrong.status,502);
    assert.equal(wrong.headers.has('access-control-allow-origin'),false);
    assert.equal(await wrong.text(),'');
    assert.equal((await worker.fetch(new Request(url,{method:'POST'}),env)).status,405);
  }
  for (const path of ['/assets/token/a9-token.svg','/tonconnect-ui.min.js','/api/me','/api/auth','/a9.json/']) {
    assert.equal((await worker.fetch(new Request('https://app.a9.lat'+path),env)).status,404);
  }
});

test('Pages forwards exactly the two fixed public GETs to the selected origin, omitting caller data', async t => {
  const dir = await tmp(t);
  for (const [network,origin] of Object.entries({
    testnet:'https://a9-readonly-20261212-62e4e24.pages.dev',mainnet:'https://api.a9.lat',
  })) {
    const out = join(dir, network);
    await release({out, network, surface:'web'});
    const code = await readFile(join(out,'_worker.js'),'utf8');
    const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
    const seen = [];
    let answer = () => Response.json({ok:true, data:[]}, {headers:{'set-cookie':'must-not-copy=1','x-canary':'hidden'}});
    const stub = t.mock.method(globalThis, 'fetch', async (url,init) => {
      seen.push(new Request(url,init));
      return answer();
    });
    const assets = [];
    const env = {ASSETS:{async fetch(request){assets.push(request); return new Response('asset');}}};
    const call = (path, method='GET') => worker.fetch(new Request('https://site.invalid' + path,{
      method,headers:{cookie:'ignored=1',authorization:'ignored',referer:'https://ref.invalid/',origin:'https://ref.invalid','x-canary':'ignored'}
    }),env);
    for (const path of ['/api/config','/api/rounds']) {
      const response = await call(path);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {ok:true, data:[]});
      assert.equal(response.headers.has('set-cookie'), false);
      assert.equal(response.headers.has('x-canary'), false);
      assert.equal(response.headers.get('cache-control'),'no-store');
      const sent = seen.at(-1);
      assert.equal(sent.url, origin+path+'?fresh=1');
      assert.equal(sent.redirect,'manual');
      assert.equal(sent.method,'GET');
      assert.deepEqual(Object.fromEntries(sent.headers),{accept:'application/json'});
      for (const method of ['POST','HEAD','OPTIONS','PUT','DELETE']) assert.equal((await call(path,method)).status,405);
    }
    for (const path of ['/api/config?x=1','/api/config?','/api/rounds?x=1','/api/config/','/api/health','/api/admin','/api/other','/demo','/js/live.js','/_worker.js','/bundle/boot.js']) {
      assert.ok((await call(path)).status >= 400,path);
    }
    assert.equal(seen.length,2);
    assert.equal(assets.length,0);
    for (const path of ['/?mode=demo','/greenpaper/','/privacy','/terms.html','/live.js']) {
      const response = await call(path);
      assert.equal(await response.text(),'asset');
      assert.equal(assets.at(-1).url,'https://site.invalid'+path.split('?')[0]);
      assert.deepEqual(Object.fromEntries(assets.at(-1).headers),{});
      assert.match(response.headers.get('content-security-policy'),/connect-src 'self'/);
    }
    for (const path of ['/rules','/rules/','/redpaper','/redpaper/','/redpaper/index.html','/greenpaper','/greenpaper/','/greenpaper/index.html']) {
      const res = await call(path);
      assert.equal(await res.text(),'asset');
      assert.equal(assets.at(-1).url,'https://site.invalid/greenpaper/');
    }
    const miss = await worker.fetch(new Request('https://site.invalid/missing', {headers:{accept:'text/html'}}),env);
    assert.equal(miss.status,404);
    assert.match(await miss.text(),/href="\/"/);
    for (const [handler,status] of [
      [()=>Response.redirect('https://redirect.invalid/'),502],
      [()=>new Response('unexpected HTML'),502],
      [()=>new Response('private upstream body',{status:503}),503],
      [()=>{throw new Error('transport failure');},502],
    ]) {
      answer=handler;
      const failure=await call('/api/config');
      assert.equal(failure.status,status);
      assert.deepEqual(await failure.json(),{ok:false});
    }
    assert.equal(seen.length,6);
    for (const value of ['27','Tue, 22 Dec 2026 10:30:00 GMT','-1','later','123abc']) {
      answer=()=>new Response('not for public clients',{status:429,headers:{'retry-after':value,'x-canary':'hidden'}});
      const limited=await call('/api/rounds');
      assert.equal(limited.status,429);
      assert.equal(limited.headers.get('retry-after'),value==='27' || value.startsWith('Tue') ? value : null);
      assert.equal(limited.headers.has('x-canary'),false);
      assert.deepEqual(await limited.json(),{ok:false});
    }
    const policy='public, max-age=5, s-maxage=10, must-revalidate';
    const guest=path=>worker.fetch(new Request('https://site.invalid'+path),env);
    answer=()=>Response.json({ok:true,data:[]},{headers:{'cache-control':policy,age:'3'}});
    const hot=await guest('/api/rounds');
    assert.equal(hot.headers.get('cache-control'),policy);
    assert.equal(hot.headers.get('age'),'3');
    assert.equal(seen.at(-1).url,origin+'/api/rounds');
    assert.equal((await call('/api/config')).headers.get('cache-control'),'no-store');
    assert.equal((await guest('/api/config?fresh=1')).headers.get('cache-control'),'no-store');
    assert.equal(seen.at(-1).url,origin+'/api/config?fresh=1');
    for (const extra of [{'set-cookie':'redacted'},{'cache-control':'public, max-age=31536000, immutable'}]) {
      answer=()=>Response.json({ok:true},{headers:{'cache-control':policy,...extra}});
      assert.equal((await guest('/api/config')).headers.get('cache-control'),'no-store');
    }
    answer=()=>new Response('hidden',{status:503,headers:{'cache-control':policy,'retry-after':'2'}});
    const unavailable=await guest('/api/config');
    assert.equal(unavailable.status,503);
    assert.equal(unavailable.headers.get('retry-after'),'2');
    assert.equal(unavailable.headers.get('cache-control'),'no-store');
    stub.mock.restore();
  }
});

test('the exported Pages module runs on local workerd with isolated service bindings', async t => {
  const runtime = createRequire(import.meta.url)('../../.github/ci-tools/node_modules/miniflare');
  const requests = [];
  const options = {
    host:'127.0.0.1', port:0, modules:true, script:releaseWorker('testnet'), compatibilityDate:'2025-01-01',
    outboundService:async req => {
      requests.push(new URL(req.url).pathname);
      return Response.json({ok:true, data:[]});
    },
    serviceBindings:{ASSETS:async req => new Response(new URL(req.url).pathname)},
  };
  const mf = new runtime.Miniflare(runtime.convertV4MiniflareOptions ? runtime.convertV4MiniflareOptions(options) : options);
  t.after(() => mf.dispose());
  const get = path => mf.dispatchFetch('https://site.invalid'+path);
  for (const path of ['/','/greenpaper/','/terms.html','/privacy.html','/robots.txt','/live.js']) {
    assert.equal(await (await get(path)).text(),path);
  }
  for (const path of ['/api/config','/api/rounds']) assert.equal((await get(path)).status,200);
  assert.equal((await get('/api/config?ref=ignored')).status,400);
  assert.equal((await get('/api/health')).status,404);
  assert.equal((await get('/_worker.js')).status,404);
  assert.deepEqual(requests,['/api/config','/api/rounds']);
});

test('early public reads match the release CSP policy and stay separate from the account bundle',async t=>{
  const { createHash } = await import('node:crypto');
  const dir = await tmp(t);
  const out = join(dir,'public');
  await release({out,network:'testnet',surface:'mini'});
  const page = String(await readFile(join(out,'index.html')));
  const early = page.match(/<script>([\s\S]+?)<\/script>/)?.[1];
  assert.ok(early && page.indexOf(early) < page.indexOf('rel="stylesheet"'));
  const token = 'sha256-'+createHash('sha256').update(early).digest('base64');
  assert.ok(page.includes(token) && releaseWorker('testnet').includes(token));
  assert.doesNotMatch(page + String(await readFile(join(out,'live.js'))),/TON_CONNECT_UI|tonconnect-ui|\/api\/auth|\/api\/vault|data-account=/);
});

test('transaction assets · exact content hashes only, with lazy wallet and unchanged CSP boundary',async t=>{
  const {transactions}=await import('./transactions.mjs');
  const dir=await tmp(t);
  for(const surface of ['web','mini']){
    const out=join(dir,surface);
    await transactions({out,surface});
    const files=await snapshot(out);
    const {default:worker}=await import('data:text/javascript;base64,'+files.get('_worker.js').toString('base64'));
    const html=String(files.get('index.html'));
    const version=path=>createHash('sha256').update(files.get(path)).digest('hex').slice(0,16);
    const get=async (path,type='text/javascript',status=200)=>{
      const url=new URL(path,'https://local.invalid/');
      return worker.fetch(new Request(url),{ASSETS:{fetch:request=>{
        assert.equal(new URL(request.url).search,'');
        return new Response('local',{status,headers:{'content-type':type}});
      }}});
    };
    const home=await get('/','text/html');
    const early=html.match(/<script data-art="[^"]+">([\s\S]+?)<\/script>/)[1];
    const hash=createHash('sha256').update(early).digest('base64');
    const script="script-src 'self' 'sha256-"+hash+"';";
    assert.ok(html.includes(script) && home.headers.get('content-security-policy').includes(script));
    assert.doesNotMatch(html,/wallet\.js/);
    assert.ok(String(files.get('live.js')).includes('import("./wallet.js?v='+version('wallet.js')+'")'));
    const bundle=[html,...['live.js','style.css','market.css','account.css','live.css','live-market.css'].map(p=>String(files.get(p)))].join('\n');
    for (const path of ['live.js','wallet.js','style.css','market.css','account.css','live.css','live-market.css',
      'fonts/rubik-ui.woff2',...['foil/round','foil/levels','foil/crest','foil/mint','chests/cases'].flatMap(p=>[p+'.avif',p+'.webp'])]) {
      const query='?v='+version(path);
      assert.ok(bundle.includes(path+query),path);
      assert.equal((await get(path+query)).headers.get('cache-control'),'public, max-age=31536000, immutable');
      for(const other of ['', '?v=0000000000000000',query+'&x=1',query+'&'+query.slice(1)])
        assert.doesNotMatch((await get(path+other)).headers.get('cache-control'),/immutable|31536000/);
    }
    const query='?v='+version('live.js');
    for(const path of ['/','index.html','a9.json','tonconnect-manifest.json','/api/config','/api/rounds','privacy.html','mark.svg'])
      assert.doesNotMatch((await get(path+query,path.endsWith('json')?'application/json':'text/html')).headers.get('cache-control'),/immutable|31536000/);
    assert.doesNotMatch((await get('live.js'+query,'text/html')).headers.get('cache-control'),/immutable/);
    assert.doesNotMatch((await get('live.js'+query,'text/javascript',503)).headers.get('cache-control'),/immutable/);
  }
});
