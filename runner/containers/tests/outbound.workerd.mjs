import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Native workerd, with a local mock service instead of Internet access. No real bindings.
const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const config = read('wrangler.staging.toml');
const date = /^compatibility_date = "([\d-]+)"/m.exec(config)[1];
const flags = JSON.parse(/^compatibility_flags = (\[.*\])/m.exec(config)?.[1] ?? '[]');
const mock = `
export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/v2/redirect/')) {
      return Response.redirect('https://other.invalid/api/v2/forbidden', Number(path.split('/').pop()));
    }
    return Response.json({path,method:request.method,header:request.headers.has('x-api-key')});
  }
};`;
const suite = `
import { Testnet, default as worker } from './worker.mjs';
const origin='https://testnet.toncenter.com';
function call(url,method='GET',mode='live',events,headers={}){
  const req=new Request(url,{method,headers:{'x-api-key':'fixture',...headers}});
  return Testnet.prototype.fetch.call({env:{RUNNER_MODE:mode,A9_DELIVERY_EVENTS_V2:events}},req);
}
function check(value,label){ if(!value) throw Error(label); }
export default {
  async test(){
    check(worker.fetch().status===404,'public entry');
    for (const bad of ['http://testnet.toncenter.com/api/v2/a', origin+':8443/api/v2/a',
      origin+'.invalid/api/v2/a',origin+'/api/v20/a',origin+'/api/v3/../admin',origin+'/api/v1/a']){
      check((await call(bad)).status===403,'denied origin or path');
    }
    check((await call(origin+'/api/v2/a','PATCH')).status===403,'denied method');
    check((await call(origin+'/api/v2/a','GET','probe')).status===403,'probe');
    for (const [path,method] of [['/api/v2/getAddressInformation','GET'],['/api/v3/transactions','GET'],['/api/v2/runGetMethod','POST']]){
      const res=await call(origin+path,method);
      const got=await res.json();
      check(res.ok&&got.method===method&&got.path===path&&got.header,'forwarding');
    }
    const stream=origin+'/api/streaming/v2/sse';
    const h={accept:'text/event-stream','content-type':'application/json'};
    for(const opts of [[stream,'POST','live',undefined,h],[stream,'GET','live','1',h],
      [stream,'POST','probe','1',h],[stream,'POST','live','1',{}],
      [stream+'?x=1','POST','live','1',h],[stream+'/extra','POST','live','1',h],
      [stream.replace('https:', 'http:'),'POST','live','1',h]]) {
      check((await call(...opts)).status===403,'stream must fail closed');
    }
    check((await call(stream,'POST','live','1',h)).ok,'explicit private SSE');
    for(const code of [301,302,303,307,308]){
      let rejected=false;
      try { await call(origin+'/api/v2/redirect/'+code); }
      catch (error) { rejected=error instanceof TypeError; }
      check(rejected,'redirect must fail closed');
    }
  }
};`;

test('workerd enforces the actual staging allowlist and rejects redirected requests',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'runner-egress-'));
  try {
    const sources=['worker.mjs','staging.mjs','controller.mjs','d1-bridge.mjs'];
    const {build}=await import('../../../.github/ci-tools/node_modules/esbuild/lib/main.js');
    for(const file of sources) {
      if(file==='d1-bridge.mjs') await build({entryPoints:[join(import.meta.dirname,'..',file)],
        bundle:true,format:'esm',outfile:join(dir,file)});
      else writeFileSync(join(dir,file),read(file));
    }
    writeFileSync(join(dir,'suite.mjs'),suite);
    writeFileSync(join(dir,'mock.mjs'),mock);
    const modules=names=>names.map(n=>`(name="${n}",esModule=embed "${n}")`).join(',');
    const script=join(dir,'egress.capnp');
    writeFileSync(script,`using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (services=[
        (name="test",worker=(compatibilityDate="${date}",compatibilityFlags=${JSON.stringify(flags)},
          modules=[${modules(['suite.mjs',...sources])}],globalOutbound="mock")),
        (name="mock",worker=(compatibilityDate="${date}",modules=[${modules(['mock.mjs'])}],globalOutbound="mock"))
      ]);`);
    const result=spawnSync(process.env.WORKERD_BIN || 'workerd',['test',script],
      {cwd:dir,timeout:15000,encoding:'utf8'});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr+result.stdout);
    assert.ok(flags.includes('fetch_redirect_error'));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('workerd exercises bundled production interception with mock services, no public ingress or redirects',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mainnet-egress-'));
  try {
    const {build}=await import('../../../.github/ci-tools/node_modules/esbuild/lib/main.js');
    const prodConfig=read('wrangler.production.toml');
    const activeFlags=JSON.parse(/^compatibility_flags = (\[.*\])/m.exec(prodConfig)[1]);
    const version=/^compatibility_date = "([\d-]+)"/m.exec(prodConfig)[1];
    const main=join(import.meta.dirname,'../worker.production.mjs');
    await build({entryPoints:[main],bundle:true,format:'esm',target:'es2022',platform:'neutral',
      external:['cloudflare:*'],outfile:join(dir,'worker.mjs')});
    const checks=suite.replace('import { Testnet,','import { Mainnet as Testnet,')
      .replace("const origin='https://testnet.toncenter.com'","const origin='https://toncenter.com'")
      .replace('RUNNER_MODE:mode',"RUNNER_MODE:mode,OPS_CONFIRM_MAINNET:'YES'")
      .replace('http://testnet.toncenter.com/api/v2/a',"http://toncenter.com/api/v2/a','https://testnet.toncenter.com/api/v3/a");
    writeFileSync(join(dir,'suite.mjs'),checks);
    writeFileSync(join(dir,'mock.mjs'),mock);
    const script=join(dir,'test.capnp');
    writeFileSync(script,`using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (services=[
        (name="test",worker=(compatibilityDate="${version}",compatibilityFlags=${JSON.stringify(activeFlags)},
          modules=[(name="suite.mjs",esModule=embed "suite.mjs"),(name="worker.mjs",esModule=embed "worker.mjs")],globalOutbound="mock")),
        (name="mock",worker=(compatibilityDate="${version}",modules=[(name="mock.mjs",esModule=embed "mock.mjs")],globalOutbound="mock"))
      ]);`);
    const result=spawnSync(process.env.WORKERD_BIN || 'workerd',['test',script],{cwd:dir,timeout:15000,encoding:'utf8'});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr+result.stdout);
  } finally {rmSync(dir,{recursive:true,force:true})}
});
