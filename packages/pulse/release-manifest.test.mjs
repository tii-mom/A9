import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildReleaseManifest, writeReleaseManifest, verifyReleaseTree, manifestPathFor,
} from './release-manifest.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const releaseCli = join(root, 'release.mjs');
const transactionsCli = join(root, 'transactions.mjs');
const verifyCli = join(root, 'verify-release.mjs');

async function makeTree(dir, files) {
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
}

test('release manifest is deterministic and verifies synthetic transaction packages', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tree = join(dir, 'tx-web');
  await makeTree(tree, {
    'index.html': '<!doctype html>',
    'live.js': 'export const x=1;fetch("/api/wallet/signing-review");fetch("/api/auth/ton-proof/verify")',
    'wallet.js': 'sendTransaction',
    '_worker.js': `const PUBLIC = new Set(["/wallet.js"]);\nconst CSP = "frame-ancestors 'none'";`,
    'tonconnect-manifest.json': JSON.stringify({ url: 'https://a9.lat' }),
  });
  const { manifest, manifestPath } = await writeReleaseManifest({ dir: tree, kind: 'transactions-web', network: 'mainnet', surface: 'web' });
  assert.equal(manifest.schema, 'a9-pulse-release-manifest/1');
  assert.match(manifest.version, /^[0-9a-f]{16}$/);
  assert.equal(manifest.version, manifest.treeSha256.slice(0, 16));
  assert.equal(manifest.fileCount, 5);
  assert.equal(manifestPath, manifestPathFor(tree));
  const again = await buildReleaseManifest({ dir: tree, kind: 'transactions-web', network: 'mainnet', surface: 'web' });
  assert.deepEqual(again, manifest, 'manifest must not contain timestamps/paths and must be reproducible');

  const ok = await verifyReleaseTree({ dir: tree, manifest });
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));

  // tampering any byte is detected by the manifest hash.
  await writeFile(join(tree, 'live.js'), 'export const x=2;fetch("/api/wallet/signing-review");fetch("/api/auth/ton-proof/verify")');
  const tampered = await verifyReleaseTree({ dir: tree, manifest });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.problems.includes('treeSha256 mismatch'));
  assert.ok(tampered.problems.includes('hash mismatch live.js'));
  // extra file is detected.
  await writeFile(join(tree, 'live.js'), 'export const x=1;fetch("/api/wallet/signing-review");fetch("/api/auth/ton-proof/verify")');
  await writeFile(join(tree, 'extra.js'), 'x');
  const extra = await verifyReleaseTree({ dir: tree, manifest });
  assert.ok(extra.problems.includes('unexpected file extra.js'));
  await rm(join(tree, 'extra.js'));

  // web manifest URL must be the apex; moving it to app.a9.lat is rejected.
  await writeFile(join(tree, 'tonconnect-manifest.json'), JSON.stringify({ url: 'https://app.a9.lat' }));
  const badUrl = await verifyReleaseTree({ dir: tree, manifest });
  assert.ok(badUrl.problems.some((p) => p.includes('tonconnect manifest url')));
});

test('read-only packages are isolated from wallet code; transaction packages require it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-manifest-ro-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ro = join(dir, 'ro');
  await makeTree(ro, { 'index.html': '<html>', 'live.js': 'export const x=1;', '_worker.js': 'const PUBLIC=new Set(["/"]);' });
  await writeReleaseManifest({ dir: ro, kind: 'readonly-web', network: 'mainnet', surface: 'web' });
  const manifestRo = JSON.parse(await readFile(manifestPathFor(ro), 'utf8'));
  assert.equal((await verifyReleaseTree({ dir: ro, manifest: manifestRo })).ok, true);
  await writeFile(join(ro, 'wallet.js'), 'sendTransaction');
  await writeReleaseManifest({ dir: ro, kind: 'readonly-web', network: 'mainnet', surface: 'web' });
  const withWallet = await verifyReleaseTree({ dir: ro, manifest: JSON.parse(await readFile(manifestPathFor(ro), 'utf8')) });
  assert.ok(withWallet.problems.includes('read-only package must not contain wallet.js'));
  await rm(join(ro, 'wallet.js'));
  await writeFile(join(ro, 'live.js'), 'fetch("/api/wallet/signing-review")');
  await writeReleaseManifest({ dir: ro, kind: 'readonly-web', network: 'mainnet', surface: 'web' });
  const withClient = await verifyReleaseTree({ dir: ro, manifest: JSON.parse(await readFile(manifestPathFor(ro), 'utf8')) });
  assert.ok(withClient.problems.some((p) => p.includes('read-only live.js contains the signing client')));

  // transaction package without wallet.js fails even if its manifest matches.
  const tx = join(dir, 'tx');
  await makeTree(tx, { 'index.html': '<html>', 'live.js': 'fetch("/api/wallet/signing-review");fetch("/api/auth/ton-proof/verify")', '_worker.js': 'const PUBLIC = new Set(["/wallet.js"]);frame-ancestors' });
  await writeReleaseManifest({ dir: tx, kind: 'transactions-mini', network: 'mainnet', surface: 'mini' });
  const missing = await verifyReleaseTree({ dir: tx, manifest: JSON.parse(await readFile(manifestPathFor(tx), 'utf8')) });
  assert.ok(missing.problems.includes('transaction package is missing wallet.js'));
});

test('real builders produce verified, deterministic packages for read-only web and both transaction surfaces', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-manifest-build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const roOut = join(dir, 'readonly-web');
  let r = spawnSync(process.execPath, [releaseCli, '--out', roOut, '--network', 'mainnet', '--surface', 'web'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const roManifest = JSON.parse(await readFile(manifestPathFor(roOut), 'utf8'));
  assert.equal(roManifest.kind, 'readonly-web');
  assert.equal(roManifest.network, 'mainnet');
  assert.ok(!(await readdir(roOut)).includes('wallet.js'));
  r = spawnSync(process.execPath, [verifyCli, '--dir', roOut, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(JSON.parse(r.stdout).ok, true);

  for (const surface of ['web', 'mini']) {
    const out = join(dir, `tx-${surface}`);
    r = spawnSync(process.execPath, [transactionsCli, '--out', out, '--surface', surface], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const manifest = JSON.parse(await readFile(manifestPathFor(out), 'utf8'));
    assert.equal(manifest.kind, `transactions-${surface}`);
    assert.equal(manifest.surface, surface);
    assert.ok((await readdir(out)).includes('wallet.js'));
    const verified = spawnSync(process.execPath, [verifyCli, '--dir', out, '--json'], { encoding: 'utf8' });
    assert.equal(verified.status, 0, verified.stderr + verified.stdout);
    assert.equal(JSON.parse(verified.stdout).ok, true);
    // Rebuild the same surface and prove the version/tree hash is reproducible.
    const out2 = join(dir, `tx-${surface}-repeat`);
    r = spawnSync(process.execPath, [transactionsCli, '--out', out2, '--surface', surface], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const manifest2 = JSON.parse(await readFile(manifestPathFor(out2), 'utf8'));
    assert.equal(manifest2.treeSha256, manifest.treeSha256, `${surface} build must be reproducible`);
    assert.equal(manifest2.version, manifest.version);
  }
});

test('worker declarations must serve the SDK and enforce the matching surface, regardless of comments', async t=>{
  const dir = await mkdtemp(join(tmpdir(), 'a9-worker-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for (const surface of ['web','mini']) {
    const kind = 'transactions-'+surface;
    const host = surface==='mini' ? 'https://app.a9.lat' : 'https://a9.lat';
    const web = "frame-ancestors 'none'", mini = 'frame-ancestors https://web.telegram.org https://*.telegram.org';
    const frames = surface==='mini' ? mini : web;
    await makeTree(dir, {
      'index.html':'<html>', 'wallet.js':'sendTransaction',
      'live.js':'fetch("/api/wallet/signing-review");fetch("/api/auth/ton-proof/verify")',
      'tonconnect-manifest.json':JSON.stringify({url:host}),
    });
    const inspect = async (policy, routes=['/wallet.js'])=>{
      const worker = [
        'const PUBLIC = new Set('+JSON.stringify(routes)+');',
        'const CSP = '+JSON.stringify("object-src 'none'; "+policy)+';',
        '// "/wallet.js" frame-ancestors',
      ].join('\n');
      await writeFile(join(dir,'_worker.js'),worker);
      const manifest = await buildReleaseManifest({dir,kind,surface,network:'mainnet'});
      return (await verifyReleaseTree({dir,manifest})).ok;
    };
    assert.ok(await inspect(frames));
    assert.equal(await inspect(frames,[]),false);
    assert.equal(await inspect(surface==='mini'?web:mini),false);
    assert.equal(await inspect('frame-ancestors *'),false);
    assert.equal(await inspect(frames+'; frame-ancestors *'),false);
  }
});

for (const [surface,file,feature] of [['web','poster-art.js','poster'],['mini','account-actions.js','account'],['mini','stake-actions.js','stake'],['mini','vault-actions.js','vault']])
test('rebuilding the manifest cannot hide a missing '+feature+' route, mismatched retry or stale bytes',async t=>{
  const {transactions}=await import('./transactions.mjs');
  const root=await mkdtemp(join(tmpdir(),feature+'-release-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=join(root,surface);
  await transactions({surface,out:dir,direct:surface==='web'});
  const verify=async()=>{
    const manifest=await buildReleaseManifest({dir,kind:'transactions-'+surface,network:'mainnet',surface});
    return verifyReleaseTree({dir,manifest});
  };
  assert.equal((await verify()).ok,true);
  for(const [name,change] of [
    ['_worker.js',s=>s.replace('"/'+file+'",','')],
    ['live.js',s=>s.replace(file+'?v=',file+'?v=stale')],
    [file,s=>s+' '],
    [file,()=>null],
  ]){
    const path=join(dir,name),data=await readFile(path,'utf8');
    const next=change(data);
    assert.notEqual(next,data);
    if(next===null)await rm(path);else await writeFile(path,next);
    const result=await verify();
    assert.equal(result.ok,false);
    assert.ok(result.problems.includes('transaction '+feature+' module is missing or unbound'));
    await writeFile(path,data);
  }
  assert.equal((await verify()).ok,true);
});
