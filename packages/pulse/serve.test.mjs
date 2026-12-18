import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { release, releaseAssets, releaseWorker } from './release.mjs';
import { startPreview } from './serve.mjs';

async function fixture(t, network = 'testnet') {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-local-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  await writeFile(join(dir, '_worker.js'), releaseWorker(network));
  for (const name of releaseAssets) {
    await mkdir(dirname(join(dir, name)), { recursive:true });
    await writeFile(join(dir, name), name);
  }
  return dir;
}

async function preview(t, network) {
  const dir = await fixture(t, network);
  await writeFile(join(dir, 'not-public.txt'), 'must stay hidden');
  const server = await startPreview({ dir, port:0 });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  return (path, { method='GET', headers={} } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname:address, port, path, method, headers, agent:false }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', s => { body += s; });
      res.on('end', () => resolve({ status:res.statusCode, headers:res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function cacheFor(name) {
  if (/\.html$/.test(name)) return 'public, max-age=0, must-revalidate, no-transform';
  if (/\.(?:js|css)$/.test(name) || name === 'a9.webmanifest') return 'public, max-age=0, must-revalidate';
  if (name.startsWith('fonts/')) return 'public, max-age=86400';
  return 'public, max-age=300';
}

test('loopback serves only exported resources and Pages aliases, with matching headers', async t => {
  const call = await preview(t);
  for (const [path, expected] of [
    ['/', 'index.html'], ['/privacy', 'privacy.html'], ['/terms', 'terms.html'],
    ...['/greenpaper','/greenpaper/','/greenpaper/index.html','/rules','/rules/','/redpaper','/redpaper/','/redpaper/index.html'].map(path=>[path,'greenpaper/index.html']),
    ...releaseAssets.map(name => ['/' + name, name]),
  ]) {
    const res = await call(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.body, expected);
    assert.match(res.headers['content-security-policy'], /connect-src 'self'/);
    assert.equal(res.headers['cache-control'], cacheFor(expected), path);
    if (expected === 'favicon.ico') assert.equal(res.headers['content-type'], 'image/x-icon');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
  for (const path of ['/_worker.js', '/not-public.txt', '/api/me', '/js/live.js']) {
    assert.equal((await call(path)).status, 404);
  }
});

test('invalid local requests are rejected before an upstream call', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected external fetch'); });
  const call = await preview(t);
  for (const [path, opts, status] of [
    ['/api/config', { method:'POST' }, 405], ['/api/rounds', { method:'HEAD' }, 405],
    ['/api/rounds', { headers:{host:'external.invalid'} }, 403],
    ['/api/config', { headers:{origin:'https://external.invalid'} }, 403],
    ['/api/config', { headers:{'sec-fetch-site':'cross-site'} }, 403],
    ['/api/rounds?wallet=private', {}, 400], ['/api/config?', {}, 400],
    ['//example.invalid/api/config', {}, 400], ['/other/../api/rounds', {}, 400],
    ['/%61pi/config', {}, 400], ['/api%2Fconfig', {}, 400],
  ]) {
    const res = await call(path, opts);
    assert.equal(res.status, status, path);
    assert.doesNotMatch(res.body, /external|private/);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('mainnet mini preview serves only the public token and manifest files with CORS', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pulse-metadata-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const dir = join(root, 'mini');
  await release({out:dir, network:'mainnet', surface:'mini'});
  const server = await startPreview({dir, port:0});
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  for (const name of ['a9.json','tonconnect-manifest.json','assets/token/a9-token-2048.png']) {
    const res = await fetch(base + name, {headers:{origin:'https://wallet.invalid'}});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('access-control-allow-origin'),'*');
    assert.equal(res.headers.get('content-type'), name.endsWith('.png') ? 'image/png' : 'application/json; charset=utf-8');
    assert.equal(res.headers.get('x-content-type-options'),'nosniff');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), await readFile(new URL('../protocol/'+name,import.meta.url)));
  }
  assert.equal((await fetch(base+'live.js')).headers.has('access-control-allow-origin'),false);
  assert.equal((await fetch(base+'tonconnect-ui.min.js')).status,404);
});

test('original worker handles the two public GETs, strips cookies and never follows redirects', async t => {
  const seen = [];
  const stub = t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push([url, options]);
    return Response.json({ok:true}, { headers:{ 'set-cookie':'do-not-return=1' } });
  });
  const call = await preview(t);
  for (const path of ['/api/config', '/api/rounds']) {
    const res = await call(path, { headers:{ cookie:'test=1', authorization:'fixture' } });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), {ok:true});
    assert.equal(res.headers['set-cookie'], undefined);
    const [url, init] = seen.at(-1);
    assert.equal(url, 'https://a9-readonly-20261212-62e4e24.pages.dev' + path);
    assert.equal(init.method, 'GET');
    assert.deepEqual(init.headers, { accept:'application/json' });
    assert.equal(init.redirect, 'manual');
  }
  stub.mock.mockImplementation(async () => Response.redirect('https://unrelated.invalid/'));
  const redirect = await call('/api/config');
  assert.equal(redirect.status, 502);
  assert.equal(redirect.headers.location, undefined);
  assert.equal(stub.mock.callCount(), 3);
});

test('preview refuses unexpected worker source and linked release resources', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, '_worker.js'), 'throw Error("never run")');
  await assert.rejects(startPreview({dir, port:0}), /Unexpected release worker/);
  await writeFile(join(dir, '_worker.js'), releaseWorker('mainnet'));
  await rm(join(dir, 'live.js'));
  await symlink(join(dir, 'index.html'), join(dir, 'live.js'));
  await assert.rejects(startPreview({dir, port:0}), /Invalid release file/);
});
