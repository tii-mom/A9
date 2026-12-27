import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {transactions} from './transactions.mjs';
import {writeTree} from './release.mjs';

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
