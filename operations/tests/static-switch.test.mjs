import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkSwitch,planSwitch} from '../../release/a9/static-switch.mjs';

const source=readFileSync(new URL('../../release/a9/edge.mjs',import.meta.url),'utf8');
const pins=s=>JSON.parse(s.split(' = ')[1].split(';')[0]);
const version=data=>hash('sha256',data).slice(0,16);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'a9-static-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const ids={web:'11111111',mini:'22222222'};
  for(const [key,sub] of [['web','A9-first'],['mini','Mini']]) {
    const root=join(dir,sub);
    const manifest={};
    for(const [path,refs] of Object.entries(pins(source)[key][0])) {
      if (!Object.values(refs).includes(1)) continue;
      const content=key+path;
      manifest[path]=version(content);
      const file=join(root,path);
      mkdirSync(join(file,'..'),{recursive:true});
      writeFileSync(file,content);
    }
    writeFileSync(join(root,'index.html'),'live.css?v='+manifest['/live.css']+' live.js?v='+manifest['/live.js']);
    writeFileSync(join(root,'_worker.js'),'const VERSIONS = '+JSON.stringify(manifest)+';');
  }
  const plan=planSwitch(source,dir,ids);
  return {dir,ids,plan};
}

test('old and new references survive promotion and rollback on both sites, without accepting arbitrary versions',async t=>{
  const {plan}=fixture(t);
  t.mock.method(globalThis,'fetch',async url=>new Response(new URL(url).origin,{headers:{'content-security-policy':"default-src 'none'"}}));
  for(const [i,key] of ['web','mini'].entries()){
    const {origin,target,updated}=plan.checks[i];
    const old=source.split('var '+key.toUpperCase()+' = "')[1].split('"')[0];
    const [refs,...archives]=pins(source)[key];
    for(const phase of ['bridge','promote']){
      const edge=(await import('data:text/javascript;base64,'+Buffer.from(plan[phase]).toString('base64'))).default;
      const run=path=>edge.fetch(new Request(origin+path));
      assert.equal(await (await run('/')).text(),phase==='bridge'?old:target);
      for(const [path,queries] of Object.entries(refs)) for(const [q,n] of Object.entries(queries)) {
        assert.equal(await (await run(path+q)).text(),n===1?old:archives[n-2]);
      }
      for(const [p,q] of Object.entries(updated)) assert.equal(await (await run(p+q)).text(),target);
      assert.equal((await run('/live.css?v=unknown')).status,404);
    }
  }
});

test('wrong content or incomplete propagation blocks the switch, including failure on a second sample',async t=>{
  const {plan,dir,ids}=fixture(t);
  await assert.rejects(checkSwitch(plan,'bridge',async()=>Buffer.from('wrong HTML')));
  let count=0;
  const sample={origin:'https://a9.lat',previous:{'/live.css':'?v='+version('old'),'/live.js':'?v='+version('old')},
    updated:{'/live.css':'?v='+version('new'),'/live.js':'?v='+version('new')}};
  const read=async url=>{
    if(url.endsWith('/')) return Buffer.from('live.css'+sample.previous['/live.css']+' live.js'+sample.previous['/live.js']);
    if(count && url.includes('live.js')) throw Error('HTTP 404');
    return Buffer.from(url.endsWith(version('old'))?'old':'new');
  };
  await assert.rejects(checkSwitch({checks:[sample]},'promote',read,ms=>{assert.equal(ms,120000);count++;}),/HTTP 404/);
  assert.equal(count,1);
  writeFileSync(join(dir,'Mini','live.js'),'mismatch');
  assert.throws(()=>planSwitch(source,dir,ids),/live.js/);
});
