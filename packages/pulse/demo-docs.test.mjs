import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {demoDocument} from './demo-docs.mjs';
import {greenpaper,policies,readerView,release} from './release.mjs';

test('demo overrides reject changed or repeated source clauses',async()=>{
  const book=await greenpaper(), terms=(await policies()).get('terms.html');
  for(const [key,source,phrase] of [
    ['greenpaper',book,'700,000,000 A9'],['greenpaper',book,'early exit 0.34 GRAM'],
    ['terms.html',terms,'低于最低开轮额度'],['terms.html',terms,'after a miss']
  ]){
    assert.throws(()=>demoDocument(key,source.replace(phrase,'changed')),/Review demo/);
    assert.throws(()=>demoDocument(key,source+source),/Review demo/);
  }
});

for(const surface of ['mini','web'])test(surface+' exports v17.4 C rules only for the local demo',async t=>{
  const root=await mkdtemp(join(tmpdir(),'a9-demo-docs-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const demo=join(root,'demo'), out=join(root,'public');
  const read=(dir,file)=>readFile(join(dir,file),'utf8');
  execFileSync(process.execPath,[fileURLToPath(new URL('./demo.mjs',import.meta.url)),surface,demo]);
  const shell=await read(demo,'index.html');
  if(surface==='mini'){
    const version=shell.match(/data-assets="([a-f0-9]{16})"/)?.[1];
    assert.ok(version);
    assert.ok(shell.includes('style.css?v='+version));
    const entries=[...shell.matchAll(/(?:src|href)="\.\/bundle\/([^"]+)"/g)].map(m=>m[1]);
    assert.equal(entries.length,4);
    for(const path of entries){
      assert.ok(path.startsWith(version+'/'));
      assert.ok((await read(demo,'bundle/'+path)).length>0);
    }
    for(const file of ['market.js','shared-actions.js','shared-chart-detail.js','shared-practice.js']){
      assert.ok((await read(demo,'bundle/'+version+'/'+file)).length>0);
    }
  }else{
    assert.match(shell,/src="\.\/bundle\/boot\.js"/);
    assert.doesNotMatch(shell,/data-assets=/);
  }
  await release({surface,out,network:'testnet'});
  const book=await read(demo,'greenpaper/index.html'),terms=await read(demo,'terms.html');
  for(const [doc,html] of [['greenpaper',book],['terms',terms]]){
    for(const text of ['v17.4 C 本地演示','v17.4 C local demo','2,435 个名额','2,435 slots',
      '空轮和中止不占名额','Empty and aborted rounds use no slot','终局后旧票仍可','Earlier tickets remain claimable',
      '用户池未划拨余额和用户滚存同时归零','both the unallocated user balance and user carryover are zero',
      '若本轮进入终局则全部销毁','all team carryover burns','不能折价急提','cannot be withdrawn early at a discount',
      '锁仓期内仍可提前解押','still exit during the staking window'])assert.ok(html.includes(text),doc+' '+text);
    assert.doesNotMatch(html,/最低开轮额度|minimum round budget|一次性向轮次合约|funds the round contract once|700,000,000 A9|120,000,000 A9/);
    for(const variant of ['','en','light','en-light']){
      assert.equal(await read(demo,join(doc,variant,'index.html')),readerView(html,variant));
    }
  }
  for(const alias of ['redpaper','rules'])assert.equal(await read(demo,alias+'/index.html'),book);
  for(const text of ['分批注资','fund the pools in batches','未划拨余额除以剩余名额','divides its unallocated balance by the remaining slots',
    '附款下限为 0.22 GRAM','提前解押为 0.34 GRAM','存储欠费','Outstanding storage fees','扣除退回款','Subtract returned funds'])
    assert.ok(book.includes(text),text);
  for(const pool of [7_000_000_000n,1_200_000_000n]){
    const scale=1_000_000_000n,raw=pool*scale/2435n;
    const amount=(raw/scale).toLocaleString('en-US')+'.'+String(raw%scale).padStart(9,'0')+' A9';
    assert.equal(book.split(amount).length,3,amount);
  }
  const publicBook=await read(out,'greenpaper/index.html'),publicTerms=await read(out,'terms.html');
  assert.match(publicBook,/700,000,000 A9/);
  assert.match(publicTerms,/最低开轮额度/);
  assert.doesNotMatch(publicBook+publicTerms,/v17\.4 C|2,435 slots/);
  assert.equal(await read(demo,'privacy.html'),(await read(out,'privacy.html')).replaceAll('href="/"','href="/?theme=dark"'));
});
