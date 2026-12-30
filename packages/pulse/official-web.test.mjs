// Official a9.lat surface regression. Local, read-only and deployment-free.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { release, releaseWorker, assetsFor } from './release.mjs';

const official = 'https://a9.lat';

async function build(t, network = 'mainnet', surface = 'web') {
  const base = await mkdtemp(join(tmpdir(), 'a9-official-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, 'out');
  await release({ out: dir, network, surface });
  return dir;
}

test('official web tree carries canonical, share and crawler metadata without demo or testnet strings', async t => {
  const dir = await build(t);
  const index = String(await readFile(join(dir, 'index.html')));
  const title = '价格解锁\u00a0\u00a0冲关A9';
  assert.ok(index.includes('<title>' + title + '</title>'));
  assert.ok(index.includes('<meta property="og:title" content="' + title + '">'));
  assert.ok(index.includes('<meta name="twitter:title" content="' + title + '">'));
  assert.match(index, /<meta name="robots" content="index,follow">/);
  assert.match(index, /<link rel="canonical" href="https:\/\/a9\.lat\/">/);
  assert.match(index, /hreflang="en" href="https:\/\/a9\.lat\/\?lang=en"/);
  assert.match(index, /<meta property="og:image" content="https:\/\/a9\.lat\/share\/a9-mainnet-1200x630\.png">/);
  assert.match(index, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(index, /application\/ld\+json/);
  assert.match(index, /og:image:width" content="1200"/);
  assert.doesNotMatch(index, /A9 Demo|A9 Testnet|data-surface="demo"|mode=demo|demo-data|runtime-config/i);

  const robots = String(await readFile(join(dir, 'robots.txt')));
  assert.equal(robots, 'User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: https://a9.lat/sitemap.xml\n');
  const sitemap = String(await readFile(join(dir, 'sitemap.xml')));
  for (const path of ['', 'greenpaper/', 'terms.html', 'privacy.html']) assert.ok(sitemap.includes(official + '/' + path), path);
  const share = await readFile(join(dir, 'share/a9-mainnet-1200x630.png'));
  assert.deepEqual([...share.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ico = await readFile(join(dir, 'favicon.ico'));
  assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0]);
  assert.ok(ico.length > 100);

  const live = String(await readFile(join(dir, 'live.js')));
  assert.match(live, /\/api\/config/);
  assert.match(live, /\/api\/rounds/);
  assert.doesNotMatch(live, /demo-(?:data|history|market)|\/bundle\/|sendTransaction|A9_TestnetBot/);
  assert.match(live, /SERVICE_NOT_READY/);
  assert.match(live, /开轮后不足 6 小时入账损失 5%/);
  assert.match(live, /刚好满 6 小时及之后入账损失 10%/);
  assert.match(live, /分两段到账怎么算？/);
  assert.match(live, /每段单独算。开轮后不足 6 小时到账的部分扣 5%，满 6 小时起到账的部分扣 10%。/);
  assert.match(live, /未通关时，按每笔本金的到账时间计算损失。/);
  assert.doesNotMatch(live, /锁仓后 6 小时内入账|First 6 hours after opening|6 hours or more after opening/);
});

test('official worker redirects http and www to one HTTPS origin and keeps path and query', async () => {
  const code = releaseWorker('mainnet', 'web');
  assert.match(code, /const CANONICAL = "https:\/\/a9\.lat"/);
  const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const env = { ASSETS: { fetch: () => new Response('asset', { headers: { 'content-type': 'text/html' } }) } };
  for (const [url, location] of [
    ['http://a9.lat/', 'https://a9.lat/'],
    ['http://a9.lat/greenpaper/?x=1#top', 'https://a9.lat/greenpaper/?x=1'],
    ['https://www.a9.lat/', 'https://a9.lat/'],
    ['https://www.a9.lat/terms.html?lang=en', 'https://a9.lat/terms.html?lang=en'],
  ]) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 301, url);
    assert.equal(response.headers.get('location'), location);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=3600');
    assert.equal(await response.text(), '');
  }
  // Other hosts and HTTPS apex pass through unchanged.
  for (const url of ['https://site.invalid/', 'https://a9.lat/', 'https://preview.pages.dev/']) {
    const response = await worker.fetch(new Request(url), env);
    assert.equal(response.status, 200, url);
    assert.equal(await response.text(), 'asset');
  }
});

test('legacy website paths land on the matching hash route and unknown paths still 404', async () => {
  const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(releaseWorker('mainnet', 'web')).toString('base64'));
  const env = { ASSETS: { fetch: () => new Response('asset') } };
  for (const [path, location] of [
    ['/leaderboard', '/#/leaderboard'], ['/leaderboard/', '/#/leaderboard'],
    ['/me', '/#/rewards'], ['/quest', '/#/round'], ['/vault', '/#/vault'],
    ['/market', '/#/market'], ['/team', '/#/team'], ['/squad', '/#/squad'],
    ['/leaderboard?lang=en&theme=light&ref=abc', '/?lang=en&theme=light#/leaderboard?ref=abc'],
    ['/leaderboard/?lang=en&theme=light&ref=abc', '/?lang=en&theme=light#/leaderboard?ref=abc'],
    ['/me?lang=en&theme=light&x=1', '/?lang=en&theme=light#/rewards?x=1'],
    ['/quest?ref=abc', '/#/round?ref=abc'],
    ['/squad?theme=light', '/?theme=light#/squad'],
  ]) {
    const response = await worker.fetch(new Request('https://a9.lat' + path), env);
    assert.equal(response.status, 301, path);
    assert.equal(response.headers.get('location'), location);
  }
  // Previous /terms/ and /privacy/ URLs (with or without language/theme variants) stay valid.
  for (const path of ['/terms', '/terms/', '/privacy', '/privacy/', '/terms/en/', '/terms/light/', '/privacy/en/', '/privacy/en-light/', '/greenpaper/', '/rules/', '/redpaper/']) {
    const ok = await worker.fetch(new Request('https://a9.lat' + path), env);
    assert.equal(ok.status, 200, path);
  }
  const miss = await worker.fetch(new Request('https://a9.lat/missing', { headers: { accept: 'text/html' } }), env);
  assert.equal(miss.status, 404);
  assert.match(await miss.text(), /A9 · 404/);
});

test('HTML carries no-transform so edge analytics cannot inject a CSP-blocked script', async () => {
  const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(releaseWorker('mainnet', 'web')).toString('base64'));
  const env = { ASSETS: { fetch: () => new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }) } };
  for (const path of ['/', '/greenpaper/', '/terms/', '/privacy/', '/terms/en/']) {
    const response = await worker.fetch(new Request('https://a9.lat' + path), env);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=0, must-revalidate, no-transform', path);
  }
  const favicon = await worker.fetch(new Request('https://a9.lat/favicon.ico'), { ASSETS: { fetch: () => new Response('ico', { headers: { 'content-type': 'image/x-icon' } }) } });
  assert.equal(favicon.status, 200);
  assert.equal(favicon.headers.get('cache-control'), 'public, max-age=300');
  const textMiss = await worker.fetch(new Request('https://a9.lat/missing', { headers: { accept: 'text/html' } }), env);
  assert.equal(textMiss.status, 404);
  assert.equal(textMiss.headers.get('cache-control'), 'no-store, no-transform');
  const asset = await worker.fetch(new Request('https://a9.lat/style.css'), { ASSETS: { fetch: () => new Response('body{}', { headers: { 'content-type': 'text/css' } }) } });
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
});

test('testnet and mini packages keep their closed crawler policy and no share assets', async () => {
  for (const [network, surface] of [['testnet', 'web'], ['testnet', 'mini'], ['mainnet', 'mini']]) {
    const assets = assetsFor(network, surface);
    assert.equal(assets.includes('sitemap.xml'), false, network + surface);
    assert.equal(assets.includes('share/a9-mainnet-1200x630.png'), false, network + surface);
    const code = releaseWorker(network, surface);
    assert.match(code, /const CANONICAL = null/);
    assert.doesNotMatch(code, /https:\/\/a9\.lat\/sitemap/);
  }
});
