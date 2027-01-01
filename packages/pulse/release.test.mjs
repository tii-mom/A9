import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compactStyle, release, releaseAssets, releaseWorker, transactionMarketStyles, transactionShellStyles, writeTree } from './release.mjs';
import { transactionPruner } from './transaction-pruning.mjs';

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

test('partial output is removed after concurrent writes collide and the path can be reused', async t => {
  const root = await tmp(t);
  const out = join(root, 'candidate');
  const files = new Map(Array.from({length:12}, (_,i) => ['batch/' + i, Buffer.alloc(65536, i)]));
  // The alias collides in the second batch after the first has succeeded.
  files.set('batch/./0', 'must never overwrite');
  await assert.rejects(writeTree(files, out, 'mainnet', 'web'), {code:'EEXIST'});
  assert.deepEqual(await readdir(root), []);
  const fresh = new Map([['batch/0',Buffer.from('replacement')]]);
  await writeTree(fresh, out, 'mainnet', 'web');
  assert.deepEqual(await snapshot(out), fresh);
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
        assert.match(key,/^(?:_worker\.js|live\.js|(?:style|market|live|live-market|account)\.css|(?:mark|avatar)\.svg|favicon\.ico|robots\.txt|sitemap\.xml|share\/a9-mainnet-1200x630\.png|(?:greenpaper\/index|index|privacy|terms|404)\.html|fonts\/(?:Rubik-OFL\.txt|rubik-ui\.woff2)|foil\/(?:mint|round|crest)\.(?:avif|webp)|foil\/(?:greenpaper|crystal)\.webp|chests\/(?:cases|orbits)\.(?:avif|webp)|chests\/realm-[0-3]\.webp)$/);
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
      const cover = 'foil/greenpaper.webp';
      const expected = releaseAssets.filter(name=>!illustrated || name!==cover);
      assert.deepEqual([...tree.keys()].sort(), [...expected,...extra,...paperFiles,...siteFiles,'_worker.js'].sort());
      assert.equal(String(tree.get('greenpaper/index.html')).includes(cover),!illustrated);
      assert.equal(String(tree.get('_worker.js')).includes(cover),!illustrated);
      assert.equal(String(tree.get('_worker.js')),releaseWorker(network, surface));
      assert.match(String(tree.get('404.html')), /href="\/"/);
      assert.equal(String(tree.get('robots.txt')), official
        ? 'User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: https://a9.lat/sitemap.xml\n'
        : 'User-agent: *\nDisallow: ' + (surface==='web' && network==='mainnet' ? '/api/' : '/') + '\n');
      const live = String(tree.get('live.js'));
      assert.doesNotMatch(live,/__A9_NETWORK__|__A9_SURFACE__|demo-(?:data|history|market)|sendTransaction|\/bundle\//);
      assert.doesNotMatch(live,/__A9_TRANSACTION_UI__/);
      for (const view of ['vault-preview','public-squad','public-grid']) assert.ok(live.includes(view),view);
      assert.equal(live.includes('test-periods'),network === 'testnet');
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
          if (illustrated && name.startsWith('greenpaper/') && ['#/rewards','#/market','#/round'].includes(resolved.hash)) {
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
  const qrLicense=(await readFile(new URL('js/vendor/qrcode.mjs',import.meta.url),'utf8')).match(/\/\*![^]*?\*\//)[0];
  const dir=await tmp(t);
  let wallet;
  for(const [surface,direct] of [['web',true],['web',false],['mini',false]]){
    const out=join(dir,direct?'direct':surface);
    await transactions({out,surface,direct});
    const files=await snapshot(out);
    const {default:worker}=await import('data:text/javascript;base64,'+files.get('_worker.js').toString('base64'));
    const staticDir=out+'-standalone';
    await transactions({surface,direct,out:staticDir,standalone:true});
    const standalone=await snapshot(staticDir);
    assert.equal(standalone.size,files.size+2);
    for(const [path,body] of files) if(path!=='_worker.js') assert.ok(body.equals(standalone.get(path)),path);
    const html=String(files.get('index.html'));
    const version=path=>createHash('sha256').update(files.get(path)).digest('hex').slice(0,16);
    const get=async (path,type='text/javascript',status=200)=>{
      const url=new URL(path,'https://local.invalid/');
      return worker.fetch(new Request(url),{ASSETS:{fetch:request=>{
        assert.equal(new URL(request.url).search,'');
        return new Response('local',{status,headers:{'content-type':type}});
      }}});
    };
    const worlds=version('box-film/scenes.js'),plate=version('box-film/plate.js');
    assert.ok(html.includes('data-worlds="'+worlds+'"'));
    for(const n of ['scenes','player','crystal'])
      assert.ok(String(files.get('box-film/'+n+'.js')).includes('./plate.js?v='+plate));
    assert.ok(String(files.get('box-film/player.js')).includes('./scenes.js?v='+worlds));
    for(const path of ['box-film/plate.js','box-film/scenes.js']) {
      assert.match((await get('/'+path+'?v='+version(path))).headers.get('cache-control'),/immutable/);
      assert.doesNotMatch((await get('/'+path+'?v=old')).headers.get('cache-control'),/immutable/);
    }
    const web=surface==='web';
    const canonical=await get('https://www.a9.lat/?lang=en','text/html');
    assert.equal(canonical.headers.get('location'),web?'https://a9.lat/?lang=en':null);
    const legacy=await get('/vault?theme=light&item=1');
    assert.equal(legacy.status,web?301:404);
    assert.equal(legacy.headers.get('location'),web?'/?theme=light#/vault?item=1':null);
    const token=await get('/a9.json','application/json');
    assert.equal(token.status,web?404:200);
    assert.equal(token.headers.get('access-control-allow-origin'),web?null:'*');
    assert.equal((await get('/a9.json','text/html')).status,web?404:502);
    const home=await get('/','text/html');
    const early=html.match(/<script data-art="[^"]+" data-rare="[^"]+">([\s\S]+?)<\/script>/)[1];
    const hash=createHash('sha256').update(early).digest('base64');
    const script="script-src 'self' 'sha256-"+hash+"';";
    assert.ok(html.includes(script) && home.headers.get('content-security-policy').includes(script));
    assert.doesNotMatch(html,/wallet\.js/);
    assert.ok(String(files.get('live.js')).includes('import("./wallet.js?v='+version('wallet.js')+'")'));
    const live = String(files.get('live.js'));
    assert.doesNotMatch(live,/createTableTag|createSvgTag|createDataURL|createImgTag|createASCII|renderTo2dContext/);
    assert.doesNotMatch(live,/__A9_TRANSACTION_UI__|vault-preview|public-squad|public-grid|test-periods/);
    // Offline and stale-data notices still share the public rules and retry UI.
    for (const view of ['quest-notice','public-rules','tx-vault','tx-squad','tx-quest'])
      assert.ok(live.includes(view),view);
    for (const [name,action] of [['account-actions.js','/api/cards/payment-intents'],['stake-actions.js','/api/cards/stake-intent'],['vault-actions.js','ledger-fold']]) {
      assert.equal(files.has(name),!web);
      if (web) {
        assert.ok(!live.includes(name) && live.includes(action));
        continue;
      }
      assert.equal((await get('/'+name+'?v=stale')).status,404);
      assert.equal((await get('/'+name)).status,404);
      const actions=String(files.get(name));
      assert.equal(live.split(name+'?v='+version(name)).length,3);
      assert.ok(!html.includes(name));
      assert.doesNotMatch(actions,/direct-intent|directCheck=|a9\.direct\.v1/);
      assert.ok(actions.includes(action) && !live.includes(action));
    }
    const poster=String(files.get('poster-art.js'));
    assert.ok(!live.includes(qrLicense) && poster.includes(qrLicense));
    assert.doesNotMatch(poster,/createTableTag|createSvgTag|createDataURL|createImgTag|createASCII|renderTo2dContext/);
    assert.doesNotMatch(poster,/sendTransaction|localStorage|sessionStorage|fetch\(|\/api\//);
    assert.equal(live.split('poster-art.js?v='+version('poster-art.js')).length,3);
    assert.doesNotMatch(html,/poster-art\.js/);
    assert.doesNotMatch(String(files.get('wallet.js')),/createTableTag|createSvgTag|createDataURL|createImgTag|createASCII|renderTo2dContext/);
    const sdk=String(files.get('wallet.js'));
    assert.doesNotMatch(sdk,/console\.(?:error|warn|debug|log)\s*\(/);
    assert.equal(sdk,wallet ??= sdk,'all clients must share the same wallet asset');
    await checkWalletShaders(sdk);
    await checkTransactionStyles(files,html,surface,version,worker,standalone);
    for(const path of ['/greenpaper/light/','/greenpaper/en-light/']) {
      for(const [type,status] of [['text/html',404],['text/javascript',200],['text/html',200]]){
        const failure=await get(path,type,status);
        assert.equal(failure.status,502);
        assert.match(failure.headers.get('cache-control'),/no-store/);
      }
    }
    const bundle=[html,...['live.js','live.css','greenpaper/index.html','greenpaper/reader.css','terms.html','legal.css'].map(p=>String(files.get(p)))].join('\n');
    assert.ok(!files.has('foil/greenpaper.webp'));
    for (const [name,bytes] of files) if (/\.(?:js|html|css)$/.test(name))
      assert.ok(!String(bytes).includes('foil/greenpaper.webp'),name);
    for (const path of ['live.js','wallet.js','poster-art.js',...(web?[]:['account-actions.js','stake-actions.js','vault-actions.js']),'live.css','greenpaper/reader.css','greenpaper/reader.js','legal.css',
      'fonts/rubik-ui.woff2','foil/crystal.webp','foil/deal.webp','foil/rare.webp',...['foil/round','foil/crest','foil/mint','chests/cases'].flatMap(p=>[p+'.avif',p+'.webp'])]) {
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

test('poster matrix equals the unmodified library on every QR module',async ()=>{
  const {posterMatrix} = await import('./transactions.mjs');
  const {default:full} = await import('./js/vendor/qrcode.mjs');
  const source=await readFile(new URL('js/vendor/qrcode.mjs',import.meta.url),'utf8');
  assert.throws(()=>posterMatrix(source+' '),/Review poster QR library/);
  const {default:poster} = await import('data:text/javascript;base64,'+Buffer.from(posterMatrix(source)).toString('base64'));
  const encode=(qr,link,type=0)=>{
    const matrix=qr(type,'H');
    matrix.addData(link);
    matrix.make();
    const n=matrix.getModuleCount();
    return Array.from({length:n},(_,i)=>Array.from({length:n},(_,j)=>matrix.isDark(i,j)));
  };
  for(const link of ['https://a9.lat/?invite=test','https://t.me/A9_bot?startapp='+'a'.repeat(64),'x'.repeat(200)])
    assert.deepEqual(encode(poster,link),encode(full,link));
  for(let version=1;version<=40;version++)
    assert.deepEqual(encode(poster,'A9',version),encode(full,'A9',version));
  for(const level of ['L','M','Q']){
    const matrix=poster(1,level);
    matrix.addData('A9');
    assert.throws(()=>matrix.make());
  }
});

// Compare each generated line with the locked SDK, preserving its line
// number and all non-comment content, including preprocessor directives.
async function checkWalletShaders(wallet) {
  const sdk = await readFile(new URL('../../.github/ci-tools/node_modules/@tonconnect/ui/lib/index.mjs',import.meta.url),'utf8');
  const shaders = [...sdk.matchAll(/^const \w+Shader = ("#version.*");$/gm)].map(m=>JSON.parse(m[1]));
  const encoded = [...wallet.matchAll(/`(#version 300 es\n[^`]+)`/g)].map(m=>m[1]);
  assert.equal(shaders.length,4);
  assert.deepEqual(encoded,shaders.map(s=>s.split('\n').map(line=>line.split('//')[0].trim()).join('\n')));
  assert.ok(shaders.join('').length-encoded.join('').length>10000);
  assert.match(wallet,/Bundled license information/);
}

// Rebuild the five old layers independently to catch changes to order, media
// boundaries, or any omitted style. Check every nested fingerprint, too.
async function checkTransactionStyles(files, html, surface, version, worker, standalone) {
  const read = name => readFile(new URL(name, import.meta.url), 'utf8');
  const compact = async names => compactStyle((await Promise.all(names.map(read))).join(''));
  assert.equal(html.includes('<html data-mini '),surface==='mini');
  const detail = await read('mini-details.css');
  const pages = await read('mini-pages.css');
  const wide = await read('mini-wide.css');
  const extra = [await read('quest-mini.css'),`@media(max-width:760px){${detail}${pages}}`,
    `:where([data-mini]){@media not all and (max-width:760px){${detail}}${wide}}`,
    ...await Promise.all(['transactions/style.css','transactions/dashboard.css',
      'transactions/flagship.css','transactions/motion.css',
      'transactions/visual/base.css','transactions/visual/phone.css',
      'transactions/newcomer.css','transactions/trade-detail.css','transactions/preselection.css','transactions/preparation.css'].map(read))];
  const client = [html,files.get('live.js'),files.get('wallet.js'),files.get('account-actions.js')||'',files.get('stake-actions.js')||'',files.get('vault-actions.js')||''].join('\n');
  assert.doesNotMatch(client,/<img crossorigin [^>]*src="mark\.svg"/);
  const source = async names => (await Promise.all(names.map(n=>read('js/'+n+'.js')))).join('\n');
  const marketDemo = await source(['market','actions','demo-market']);
  const shellDemo = await source(['account','views','panels','chart','chart-detail','actions','main','ui','identity','activity','market','joint']);
  // Independently account for every omitted selector and rebuild the cascade.
  function audit(css, kept, demo, pattern) {
    // A suffix of another selector is not proof that this entire rule survived.
    const exactRules=new Set(Array.from(kept.matchAll(/([^{}]+)\{[^{}]*\}/g), m=>m[0]));
    const rebuilt = css.replace(/([^{}]+)\{[^{}]*\}/g, (rule,selectors) => {
      if (exactRules.has(rule)) return rule;
      const list=selectors.replace(/\([^()]*\)/g, part=>part.replaceAll(',', ' '));
      for (const selector of list.split(',')) {
        // Produce independent evidence outside all functional pseudo-classes
        // and attributes, including negative matches.
        const plain = selector.replace(/^:where\(\[data-mini\]\) /,'').replace(/:[\w-]+\([^()]*\)|\[[^\]]*\]/g,' ');
        if (!pattern) assert.doesNotMatch(plain,/[()\[\]\\]/);
        const required = pattern ? [selector.match(pattern)?.[1]]
          : [...plain.matchAll(/\.([\w-]+)/g)].map(m=>m[1]);
        assert.ok(required.some(name => name && demo.includes(name) && !client.includes(name)),selector);
      }
      return '';
    });
    assert.equal(rebuilt,kept,'only demo-specific rules removed');
    return kept;
  }
  const market = await compact(['market.css']);
  const retained = audit(market,transactionMarketStyles(market,client),marketDemo,/^\.(m-[\w-]+)/);
  assert.ok(retained.length < market.length - 10000);
  const shell = await Promise.all([
    compact(['style.css','pwa.css','motion.css','quest-motion.css','cards-motion.css']),
    compact(['js/account.css']),
  ]);
  const checked = shell.map(css => audit(css,transactionShellStyles(css,client),shellDemo,/^\.([\w-]+)/));
  assert.ok(shell.join('').length - checked.join('').length > 9000);
  const phone = await compactStyle(extra.join('\n'));
  assert.ok(phone.includes(':where([data-mini]) .mini-info{'));
  assert.ok(phone.includes(':where([data-mini]) .top{height:58px}'));
  const demo = shellDemo+'\n'+marketDemo;
  // The one short-height block in the phone sheet also matched wide Mini.
  // Recheck that it contains only unused demo selectors before narrowing it.
  const overrides = audit(phone,transactionShellStyles(phone,client,true),demo);
  assert.ok(overrides.includes('@media(max-width:379px),(max-height:650px){}'));
  assert.ok(phone.length - overrides.length > 5000);
  const layers = (await Promise.all([
    checked[0],retained,checked[1],compact(['live.css']),phone,compact(['live-market.css']),
  ])).join('');
  const previews = ['public-grid','public-squad','vault-preview','unlock-split',
    'standard-label','test-periods','price-pair','round-summary'];
  const template = await read('js/live.js');
  for (const name of previews) {
    assert.ok(template.includes(name),name);
    assert.ok(!client.includes(name),name);
  }
  const expected = audit(layers,transactionShellStyles(layers,client,true),demo+'\n'+previews.join(' '));
  assert.ok(layers.length - expected.length > 13000);
  const sheets = [...files.keys()].filter(name => name.endsWith('.css'));
  assert.deepEqual(sheets.sort(), ['chests/motion.css','finish.css','greenpaper/reader.css','legal.css','live.css']);
  const links = page => [...page.matchAll(/<link rel="stylesheet"(?: data-finish)? href="([^"]+)">/g)].map(m=>m[1]);
  assert.deepEqual(links(html), ['./live.css?v='+version('live.css'),'./finish.css?v='+version('finish.css')]);
  const entry=String(files.get('live.js'))+(files.get('account-actions.js')||'')+(files.get('stake-actions.js')||'')+(files.get('vault-actions.js')||'');
  const prune=transactionPruner(entry,html);
  // Independently verify the final pass against the bundled entry and markup.
  // The gradient ID and the legend tag are not class names.
  const used=new Set((entry+'\n'+html).replace(/id="strip"|url\(#strip\)|createElement\("legend"\)/g,' ').match(/[\w-]+/g));
  const demoTokens=new Set((demo+'\n'+await source(['vault-account','practice'])).match(/[\w-]+/g));
  const legacyArt=new Set(('ticket-caption awaiting to-a9 social round-label roundstrip headline hero orbit fireworks '+
    'progress-caption mutelink prizeglow side-link eyebrow rankrow podium-rank section-title launch-tag launch-line '+
    'launch-links a-packet b-packet rewardline info inside').split(' '));
  // Only the details sheet has mini-round. Neither that sheet nor the
  // offline ticket contains the transaction stage, CTA or the prices chart.
  const separateViews=new Map([
    ['mini-round',['quest-entry','chart','quest-stage','entry-risk','ticket-hero']],
    ['quest-grid',['quest-entry','chart','quote']],
    ['quest-entry',['entry-risk']], ['public-ticket',['quest-facts']],
  ]);
  function auditFinal(original,shipped) {
    assert.ok(prune(original)===shipped,'final export matches the pruned cascade');
    const retained=new Set([...shipped.matchAll(/[^{}]+\{[^{}]*\}/g)].map(m=>m[0]));
    const rebuilt=original.replace(/([^{}]+)\{[^{}]*\}/g,(rule,selectors)=>{
      if (retained.has(rule)) return rule;
      const plain=selectors.replace(/:[\w-]+\([^()]*\)|\[[^\]]*\]/g,' ');
      assert.doesNotMatch(plain,/[()\[\]\\]/);
      for (const branch of plain.split(',')) {
        const classes=[...branch.matchAll(/\.([\w-]+)/g)].map(m=>m[1]);
        const obsolete=classes.some(name=>!used.has(name) && (demoTokens.has(name)||legacyArt.has(name)));
        const separate=separateViews.get(classes[0])?.includes(classes[1]);
        assert.ok(obsolete||separate,selectors);
      }
      return '';
    });
    assert.ok(rebuilt===shipped,'only entire reviewed rules removed in original cascade order');
  }
  auditFinal(await compact(['transactions/visual/finish.css']),String(files.get('finish.css')));
  const unstamp = name => String(files.get(name)).replace(/url\(([^)]+)\?v=([a-f0-9]{16})\)/g, (_,path,hash) => {
    if (name !== 'live.css') assert.ok(path.startsWith('/'),path);
    assert.equal(hash,version(path.replace(/^\.?\//,'')));
    return 'url('+path+')';
  });
  auditFinal(await compactStyle(expected),unstamp('live.css'));
  const readability=await compact(['transactions/visual/reader.css']);
  assert.equal(unstamp('legal.css'),await compact(['reader.css','policy.css']) + readability);
  for (const doc of ['terms.html','privacy.html']) {
    const page = String(files.get(doc));
    assert.deepEqual(links(page), ['/legal.css?v='+version('legal.css')]);
    assert.doesNotMatch(page,/<style\b/i);
  }
  assert.ok(unstamp('greenpaper/reader.css')===await compact(['illustrated/style.css']) + readability);
  // Independently reconstruct all four original pages and check the
  // HTTP output of the compiled Worker, including the two shared variants.
  const {commonAssetsFor}=await import('./release.mjs');
  const originals=await commonAssetsFor('mainnet');
  for (const view of ['','en/','light/','en-light/']) {
    const name='greenpaper/'+view+'index.html';
    const src=view.startsWith('en')?'/greenpaper/en/':'/greenpaper/';
    const light=view.endsWith('light/');
    assert.equal(files.has(name),!light);
    let reads=0;
    const req=new Request('https://local.invalid/greenpaper/'+view+'?x=1',{headers:{cookie:'dummy'}});
    const res=await worker.fetch(req,{ASSETS:{fetch(request) {
      reads++;
      assert.equal(request.url,'https://local.invalid'+src);
      assert.equal(request.headers.has('cookie'),false);
      return new Response(files.get(src.slice(1)+'index.html'),{headers:{
        'content-type':'text/html; charset=utf-8',etag:'original'}});
    }}});
    assert.equal(reads,1);
    assert.equal(res.status,200);
    assert.match(res.headers.get('content-security-policy'),/script-src 'self'/);
    assert.match(res.headers.get('cache-control'),/must-revalidate, no-transform/);
    if(light) assert.equal(res.headers.get('etag'),null);
    const page=await res.text();
    const expected=String(originals.get(name))
      .replace(/<style>[^]*?<\/style>/,'<link rel="stylesheet" href="/greenpaper/reader.css?v='+version('greenpaper/reader.css')+'">')
      .replace(/"\/(greenpaper\/reader\.js|foil\/mint\.(?:avif|webp))"/g,(_,path)=>'"/'+path+'?v='+version(path)+'"');
    assert.ok(page===expected,'exact HTML for '+name);
    assert.ok(page===String(standalone.get(name)),'standalone HTML for '+name);
    assert.deepEqual(links(page), ['/greenpaper/reader.css?v='+version('greenpaper/reader.css')]);
    assert.ok(page.includes('src="/greenpaper/reader.js?v='+version('greenpaper/reader.js')+'"'));
    assert.ok(page.includes('integrity="sha256-'+createHash('sha256').update(files.get('greenpaper/reader.js')).digest('base64')+'"'));
  }
}

test('transaction styles preserve shared, nested, runtime and unknown market selectors', () => {
  const shared = '.m-price,.m-sku{top:0}.m-page:not(.m-price){top:1px}.m-unreviewed{top:2px}';
  const demo = '.m-reveal .m-sku,.m-order>div{top:3px}';
  const css = '@media(hover:hover){'+demo+shared+'}';
  assert.equal(transactionMarketStyles(css,''),'@media(hover:hover){'+shared+'}');
  for (const client of ['m-order','m-reveal','m-${state}',"class='m-' + name"])
    assert.equal(transactionMarketStyles(css,client),css);
  const longer = '.m-order-group{display:flex}';
  assert.equal(transactionMarketStyles(longer,'m-order-group'),longer);
  const quoted = '.m-price:after{content:"{example}"}';
  assert.equal(transactionMarketStyles(quoted,''),quoted);
});

test('transaction shell keeps dynamic, mixed and unreviewed selectors', () => {
  const demo = '.guest-copy b,.chart-toggle:hover{color:red}';
  const keep = '.guest-copy,.active{color:green}.guest-unknown{display:none}.panel .plot{top:1px}';
  assert.equal(transactionShellStyles(demo+keep,''),keep);
  for (const client of ['guest-copy','chart-toggle','guest-${type}',"class='chart-' + key"])
    assert.equal(transactionShellStyles(demo+keep,client),demo+keep);
});

test('phone overrides require a positive, unused demo class in every selector', () => {
  const keep = '.m-page:not(.m-order){color:red}.mini-round[data-mode=".plot"]{display:block}' +
    '.mini-round .plot,.live{display:grid}.m-page-other .m-trade{display:none}';
  const demo = '.mini-round .plot,.m-page .m-trade:hover{display:none}';
  assert.equal(transactionShellStyles(demo+keep,'',true),keep);
  for (const client of ['plot','m-trade','m-${type}'])
    assert.equal(transactionShellStyles(demo+keep,client,true),demo+keep);
});

test('transaction layers only omit rules requiring an unused positive demo class', () => {
  const keep = '.m-page:not(.m-compact) .m-sku{top:0}.sheet:has(.m-entry) .offer{top:1px}' +
    '.mini-round:is(.plot,.active){top:2px}.chart:not(:is(.plot,.active)){top:3px}' +
    '.chart .plot,.chart .active{top:4px}.chart-other .plot{top:5px}';
  const demo = '.chart:not(.expanded) .plot,.m-pager span,.claim .inspect-amount[data-size=sm]{top:6px}';
  assert.equal(transactionShellStyles(keep+demo,'',true),keep);
  for (const client of ['plot','m-pager','inspect-amount','m-${name}',"class='inspect-' + key"])
    assert.equal(transactionShellStyles(keep+demo,client,true),keep+demo);
});

test('public ticket and mobile countdown rules require an unused ticket class', () => {
  const keep='.public-ticket:not(.ticket-info) #timer{opacity:1}.mini-round #timer{color:white}';
  const demo='.public-ticket .ticket-info:has(#timer) .ticket-phase,.mini-round .ticket-phase #timer{color:red}';
  assert.equal(transactionShellStyles(keep+demo,'',true),keep);
  for(const client of ['ticket-info ticket-phase','ticket-${type}'])
    assert.equal(transactionShellStyles(keep+demo,client,true),keep+demo);
});

test('demo chart and ticket styles survive mixed selectors and dynamic client prefixes', () => {
  const shared='.bounds,.chart{color:red}.ticket-info-row{width:100%}';
  const demo='.bounds button{color:blue}.ticket-info.status{gap:4px}.ticket-phase{margin:0}';
  assert.equal(transactionShellStyles(demo+shared,''),shared);
  assert.equal(transactionShellStyles(demo+shared,'bounds ticket-${key}'),demo+shared);
  const phone='.mini-round .ticket-info strong{display:block}';
  assert.equal(transactionShellStyles(phone,'',true),'');
  assert.equal(transactionShellStyles(phone,'ticket-info',true),phone);
});

test('only required preview classes can exclude transaction styles', () => {
  const keep = '.public-ticket .public-rules{top:1px}.public-grid,.quest-notice{top:2px}' +
    '.public-ticket:not(.price-pair){top:3px}.other .public-squad{top:4px}' +
    '.public-copy[data-kind=".standard-label"]{top:5px}.public-grid-next{top:6px}';
  const preview = '.public-grid,.public-ticket .price-pair,.claim-guide .standard-label{top:7px}';
  assert.equal(transactionShellStyles(keep+preview,'',true),keep);
  for (const client of ['public-grid','standard-label','price-pair','public-${state}',"class='price-' + name"])
    assert.equal(transactionShellStyles(keep+preview,client,true),keep+preview);
});

test('wallet draws the same SVG with or without a logo after removing private QR exporters',async()=>{
  const {walletMatrix}=await import('./transactions.mjs');
  const source=await readFile(new URL('../../.github/ci-tools/node_modules/@tonconnect/ui/lib/index.mjs',import.meta.url),'utf8');
  assert.throws(()=>walletMatrix(source+' '),/Review TonConnect UI source/);
  const adapter=async text=>{
    const encoder=text.slice(text.indexOf('function getDefaultExportFromCjs('),text.indexOf('function copyToClipboard('));
    const renderer=text.slice(text.indexOf('const FINDER_SIZE ='),text.indexOf('var _tmpl$$p ='));
    const code='const __pow=Math.pow;'+encoder+renderer+'export {qrcode,renderSquircleQr};';
    return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  };
  const full=await adapter(source), trimmed=await adapter(walletMatrix(source));
  const render=({qrcode,renderSquircleQr},url)=>{
    const qr=qrcode(0,'L');
    qr.addData(url);
    qr.make();
    const n=qr.getModuleCount();
    return {n,bits:Array.from({length:n*n},(_,i)=>qr.isDark(Math.floor(i/n),i%n)),
      plain:renderSquircleQr(qr,4),logo:renderSquircleQr(qr,4,{start:(n-5)/2,size:5})};
  };
  for(const url of ['tc://example.invalid','https://example.invalid/?v=2&r='+encodeURIComponent('本地测试'),'x'.repeat(650)]){
    const baseline=render(full,url);
    assert.ok(baseline.plain.startsWith('<svg '));
    assert.notEqual(baseline.plain,baseline.logo);
    assert.deepEqual(render(trimmed,url),baseline);
  }
});

test('an outer demo class is required even with multiple alternatives inside a condition',()=>{
  const shared='.m-page:has(.m-precise,.m-wide){color:white}.m-trade:is(:hover,:focus),.m-live{color:blue}';
  const demo='.m-trade:is(:hover,:focus-within) .m-card{color:red}';
  assert.equal(transactionMarketStyles(shared+demo,''),shared);
  assert.equal(transactionMarketStyles(shared+demo,'m-trade'),shared+demo);
  const goal='.pass-goal{color:red}.mini-round .chart:not(.expanded) .pass-goal{color:white}';
  assert.equal(transactionShellStyles(goal,'',true),'');
  assert.equal(transactionShellStyles(goal,'pass-${state}',true),goal);
});
