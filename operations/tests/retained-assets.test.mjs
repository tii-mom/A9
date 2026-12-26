import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '../../packages/pulse/release-manifest.mjs';
import { retainedRouter } from '../lib/retained-assets.mjs';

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
