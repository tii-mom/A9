import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {transactions} from './transactions.mjs';
import {collectAssets, versionAssets, writeTree} from './release.mjs';

for (const direct of [false,true]) test('paired release equals two independent builds · direct '+direct,async t=>{
  const root=await mkdtemp(join(tmpdir(),'a9-pair-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const out=join(root,'both');
  const pair=await transactions({surface:'both',out,direct});
  for(const surface of ['web','mini']){
    const one=await transactions({surface,out:join(root,surface),direct:direct && surface==='web'});
    assert.deepEqual(await readFile(pair[surface].manifest),await readFile(one.manifest));
  }
  assert.deepEqual(await readFile(join(out,'web/live.css')),await readFile(join(out,'mini/live.css')));
  const web=join(out,'web/wallet.js'),mini=join(out,'mini/wallet.js');
  const sdk=await readFile(mini);
  assert.deepEqual(await readFile(web),sdk);
  assert.notEqual((await stat(web,{bigint:true})).ino,(await stat(mini,{bigint:true})).ino);
  await writeFile(web,'changed');
  await assert.rejects(transactions({surface:'both',out,direct}),{code:'EEXIST'});
  assert.equal(await readFile(web,'utf8'),'changed');
  assert.deepEqual(await readFile(mini),sdk);
});

test('a changed sibling cannot substitute bytes of a shared file',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'a9-sibling-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const files=new Map([['wallet.js','intended']]);
  await writeFile(join(dir,'wallet.js'),'other');
  const out=join(dir,'mini');
  await assert.rejects(writeTree(files,out,'mainnet','mini',{dir,files}),/Shared release asset changed/);
  await assert.rejects(stat(out),{code:'ENOENT'});
});

test('raw assets retain separate inodes, and changed buffers cannot reuse old bytes', async t=>{
  const root = await mkdtemp(join(tmpdir(),'a9-source-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source = new URL('./mark.svg',import.meta.url);
  const out = join(root,'web');
  const assets = await collectAssets({network:'mainnet',surface:'web',out});
  const logo = assets.get('mark.svg');
  const files = new Map([['mark.svg',logo],['alias.svg',logo]]);
  await writeTree(files,out,'mainnet','web');
  const paths = [source,join(out,'mark.svg'),join(out,'alias.svg')];
  const inodes = await Promise.all(paths.map(async path=>{
    const {dev,ino} = await stat(path,{bigint:true});
    return dev+':'+ino;
  }));
  assert.equal(new Set(inodes).size,3);
  for (const path of paths) assert.deepEqual(await readFile(path),logo);
  logo[0] ^= 1;
  const bad = join(root,'mismatch');
  await assert.rejects(writeTree(files,bad,'mainnet','web'),/Shared release asset changed/);
  await assert.rejects(stat(bad),{code:'ENOENT'});
});

test('reusing a cascade requires identical source styles and matching selector use',async ()=>{
  const cache = {};
  const base = await collectAssets({network:'mainnet',surface:'web',out:'unused'},()=> '');
  base.set('wallet.js','export const value = 42;');
  const render = async (used, color) => {
    const files = new Map(base);
    files.set('live.js','import("./wallet.js");a.href="./wallet.js";'+used);
    files.set('style.css','.live{color:white}.chart-toggle{color:'+color+'}');
    await versionAssets(files,cache);
    return files.get('live.css');
  };
  assert.doesNotMatch(await render('','red'),/\.chart-toggle\{/);
  assert.match(await render('chart-toggle','red'),/\.chart-toggle\{color:red\}/);
  assert.match(await render('chart-toggle','green'),/\.chart-toggle\{color:green\}/);
});

test('a symlink cannot substitute a directory during asset reuse', async t=>{
  const root = await mkdtemp(join(tmpdir(),'a9-stage-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir = join(root,'web'), out = join(root,'mini');
  await mkdir(dir);
  await writeFile(join(root,'input'),'ok');
  await symlink(root,join(dir,'raw'));
  const files = new Map([['raw/input','ok']]);
  await assert.rejects(writeTree(files,out,'mainnet','mini',{dir,files}),/Invalid shared asset/);
  await assert.rejects(stat(out),{code:'ENOENT'});
});
