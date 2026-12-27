import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReleaseManifest, sha256Hex } from '../../packages/pulse/release-manifest.mjs';
import { collectAssets, retainedRouter } from '../lib/retained-assets.mjs';

const origin = 'https://web.example.test';
const config = {origin, surface:'web', network:'testnet'};
const asset = value => {
  const sha = sha256Hex(value);
  return {path:'/live.js',type:'text/javascript',version:sha.slice(0,16),sha,bytes:Buffer.from(value)};
};
const url = row => row.path+'?v='+row.version;
const request = (target, changes={}) => ({host:new URL(origin).host,method:'GET',target,...changes});
const release = (...entries) => ({...config,entries});

test('old and new versions coexist; unapproved or malformed routes stay closed', async()=>{
  const old = asset('before'), current = asset('after');
  const router = retainedRouter({...config,releases:[release(old),release(current)]});
  old.bytes.fill(0);
  assert.equal(await router.serve(request(url(old))).text(), 'before');
  assert.equal(await router.serve(request(url(current))).text(), 'after');
  assert.equal(router.serve(request(url(old),{host:'mini.example.test'})).status,421);
  assert.equal(router.serve(request(url(old),{method:'POST'})).status,405);
  for (const target of ['/live.js','/live.js?%76='+old.version,url(old)+'&v=1','/x/../'+url(old).slice(1),
    '/missing.webp?v=x','/live.js?v=unknown','/wallet.js?v='+old.version,'/live.js?v=','//web.example.test'+url(old)]) {
    const r = router.serve(request(target));
    assert.equal(r.status,404);
    assert.equal(r.headers.get('cache-control'),'no-store');
    assert.equal(await r.text(),'');
  }
});

test('active router keeps API, account, invitation and legacy routes',()=>{
  const router = retainedRouter({...config,releases:[release(asset('current'))]});
  for (const target of ['/api/auth/session','/api/presale/direct-intent','/api/config?fresh=1',
    '/api/x.js?v=y','/auth/callback?code=demo','/?lang=en&ref=a','/vault','/terms','/greenpaper/reader.js','/mark.svg']) {
    assert.equal(router.serve(request(target)),null);
  }
});

test('reject a mixed registry, corrupt bytes or any ambiguous route',()=>{
  const row = asset('current');
  const build = other => retainedRouter({...config,releases:[release(row),other]});
  assert.throws(()=>build({...release(row),surface:'mini'}), /mixed/);
  assert.throws(()=>build({...release(row),network:'other'}), /mixed/);
  assert.throws(()=>build(release({...row,bytes:Buffer.from('wrong')})), /integrity/);
  assert.throws(()=>build(release({...row,sha:'0'.repeat(64)})), /ambiguous/);
});

test('retired HTML is a non-cacheable recovery page with no scripts',async()=>{
  const router = retainedRouter({...config,releases:[release(asset('current'))]});
  const result = router.shell('<script src="/live.js?v=old"></script>',{
    'content-security-policy':"default-src 'none'",'etag':'stale','set-cookie':'demo'
  });
  assert.equal(result.headers.get('content-security-policy'),"default-src 'none'");
  assert.equal(result.headers.has('etag'),false);
  assert.equal(result.headers.has('set-cookie'),false);
  assert.equal(result.status,503);
  assert.match(result.headers.get('cache-control'),/no-store/);
  const text = await result.text();
  assert.doesNotMatch(text,/<script|<button/);
  assert.match(text,/核对原订单/);
});

test('collect only pinned assets from a single approved tree and bind both entry points', async t=>{
  const dir = await mkdtemp(join(tmpdir(),'a9-retained-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const options = {dir,kind:'transactions-web',surface:'web',network:'testnet'};
  const pin = async () => (await buildReleaseManifest(options)).treeSha256;
  const version = text => sha256Hex(text).slice(0,16);
  const wallet = 'export const ok = true';
  const live = 'import("./wallet.js?v='+version(wallet)+'")';
  const html = '<script src="./live.js?v='+version(live)+'"></script>';
  const versions = {'/live.js':version(live),'/wallet.js':version(wallet)};
  const worker = () => 'const VERSIONS = '+JSON.stringify(versions)+';\nthrow Error("never execute");';
  for (const [name,data] of Object.entries({
    'index.html':html, 'live.js':live, 'wallet.js':wallet, '_worker.js':worker(),
    'mark.svg':'<svg/>', 'favicon.ico':Buffer.from([0,255,1]),'unlisted.js':'unused', 'file.txt':'ignored'
  })) await writeFile(join(dir,name),data);
  const expectedTree = await pin();
  const collected = await collectAssets({...options,expectedTree});
  assert.equal(collected.htmlSha,sha256Hex(html));
  assert.deepEqual(collected.entries.map(x=>x.path),['/live.js','/wallet.js','/mark.svg','/favicon.ico']);
  for (const entry of collected.entries) assert.equal(sha256Hex(entry.bytes),entry.sha);
  await writeFile(join(dir,'file.txt'),'altered');
  await assert.rejects(collectAssets({...options,expectedTree}),/unapproved/);
  await writeFile(join(dir,'wallet.js'),'altered');
  assert.equal(collected.entries[1].bytes.toString(),wallet);
  await assert.rejects(collectAssets({...options,expectedTree:await pin()}),/invalid asset/);
  versions['/wallet.js'] = version('altered');
  await writeFile(join(dir,'_worker.js'),worker());
  await assert.rejects(collectAssets({...options,expectedTree:await pin()}),/unbound entrypoint/);
});

test('identical bytes may have different URLs, but every release must verify',async()=>{
  const original = asset('content');
  const alias = {...asset('content'),path:'/style.css',type:'text/css',version:original.version.slice(0,12)};
  const router = retainedRouter({...config,releases:[release(original),release(alias)]});
  original.bytes.fill(0);
  alias.bytes.fill(0);
  for (const row of [original,alias]) {
    const response = router.serve(request(url(row)));
    assert.equal(response.headers.get('content-type'),row.type);
    assert.equal(await response.text(),'content');
  }
  assert.throws(()=>retainedRouter({...config,releases:[release(asset('content')),release(alias)]}),/integrity/);
});
