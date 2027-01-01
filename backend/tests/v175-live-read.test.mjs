// Local transport only. Exercise production code using the reviewed BOCs and fresh SQLite D1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import worker from '../src/cf-worker.mjs';
import { initLocal } from '../db/init-local.mjs';
import { createSqliteFileD1 } from '../src/d1-http-client.mjs';
import { buildReadiness } from '../src/readiness.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { createTonCenterV17ChainReader } from '../src/v17-finality-verifier.mjs';
import { createV175ChainReader } from '../src/v175/chain-reader.mjs';
import { cellFromBits, parseBoc, serializeBoc } from '../src/ton-cell.mjs';
import { encodeAddressBits, deriveTicketAddress, deriveJettonWalletAddress, V175_CODE } from '../src/v175/index.mjs';
import { loadPublicData } from '../../packages/pulse/js/public-data.js';
import { firstTime } from '../../packages/pulse/js/first-clock.js';

import {addr,rc,master,owner,rpcFixture,controller,now,num,walletCode,rcCode,masterCode,ticketCode,round,pack,bits,address} from './helpers/v175-rpc.mjs';
function client() {
  return new TonCenterClient({apiBase:'https://rpc.invalid',protocolVersion:'v17.5',fetchImpl:()=>assert.fail('network disabled')});
}

test('E1 reads 978-bit controller, 496-bit metadata and pending map with four refs, rejects drift and old code', async () => {
  const tc = client(), rpc = await rpcFixture();
  tc._request = rpc.request;
  const reader = createV175ChainReader({tonCenter:tc,network:'mainnet',roundController:rc,jettonMaster:master,teamWallet:addr('4'),nowSec:()=>now});
  const snap = await reader.readProtocolAndPool();
  const current = snap.controllerStorage.getRound(1);
  const decoded = await tc.fetchRound(rc,1);
  assert.equal(current.pendingDeposits,1);
  assert.equal(current.stakeCount,3);
  for (const k of Object.keys(decoded)) assert.equal(current[k], decoded[k], k);
  assert.equal(current.totalWeightRaw,'300000000000');
  rpc.info.sync_utime = now - 40;
  await assert.rejects(reader.readProtocolAndPool(),/stale active/);
  rpc.info.sync_utime = now;
  for (const data of [await controller(1160),await controller(116000,1n)]) {
    rpc.info.data = data;
    await assert.rejects(reader.readProtocolAndPool(),/ProtocolEcon/);
  }
  rpc.info.data = await controller();
  await assert.rejects(createV175ChainReader({tonCenter:tc,network:'mainnet',roundController:rc,jettonMaster:master,teamWallet:addr('6')}).readProtocolAndPool(), /team wallet/);
  rpc.methods.get_protocol_state[9] = num(1);
  await assert.rejects(reader.readProtocolAndPool(),/disagreement/);
  rpc.info.code = walletCode;
  await assert.rejects(reader.readProtocolAndPool(),/哈希/);
  rpc.methods.get_round.pop();
  await assert.rejects(tc.fetchRound(rc,1),/17 stack/);
});

test('E1 finality rejects pending deposits, ticket and wallet code/address substitutions fail closed', async () => {
  const tc = client(), rpc = await rpcFixture();
  tc._request = rpc.request;
  const reader = createTonCenterV17ChainReader({tonCenter:tc});
  await assert.rejects(reader.getRound(rc,1),/pending/);
  rpc.methods.get_round[0] = num(2);
  await assert.rejects(tc.fetchRound(rc,1),/inconsistent/);
  const ticket = await deriveTicketAddress({rc,owner,roundId:1,ticketCode});
  const wallet = await deriveJettonWalletAddress({owner,jettonMaster:master,jettonWalletCode:walletCode});
  const codes = { [ticket]:ticketCode,[wallet]:walletCode };
  tc.fetchWalletAccountState = async a => ({state:'active', codeBoc:codes[a]});
  rpc.methods.get_ticket_address = [await address(ticket)];
  rpc.methods.get_ticket_data = [await address(rc),await address(owner),...[1,100,20,80,0,0,0,0].map(num)];
  rpc.methods.get_wallet_address = [await address(wallet)];
  rpc.methods.get_wallet_data = [num(234),await address(owner),await address(master),['cell',{bytes:walletCode}]];
  const portfolio = () => tc.fetchUserPortfolio(owner,{jettonMasterAddress:master,roundControllerAddress:rc,roundIds:[1]});
  assert.equal((await reader.getTicketData(rc,owner,1)).ticketAddressRaw,ticket);
  assert.equal((await portfolio()).a9BalanceRaw,'234');
  codes[ticket] = walletCode;
  await assert.rejects(tc.fetchUserTicket(rc,owner,1,{verifyCodeHash:false}),/哈希/);
  rpc.methods.get_wallet_data[1] = await address(rc);
  assert.equal((await portfolio()).balanceAvailable,false);
  rpc.methods.get_ticket_address = [await address(wallet)];
  await assert.rejects(tc.fetchUserTicket(rc,owner,1),/StateInit/);
});

test('readiness rejects E1 state with unverified, wrong or missing code', () => {
  const ps = {dataAvailable:true, currentRoundId:0, syncedAt:now*1000, protocolVersion:'v17.5',serviceVersion:'17.5.0',codeHash:V175_CODE.roundController,codeVerified:true};
  const ready = fields => buildReadiness({env:{A9_NETWORK:'mainnet',A9_PROTOCOL_VERSION:'v17.5'},ps:{...ps,...fields},dbOk:true,dbBound:true,nowSec:now}).ready;
  assert.equal(ready({}),true);
  for (const change of [{codeVerified:false},{codeHash:null},{codeHash:'0'.repeat(64)},{protocolMismatch:true},{protocolVersion:'v17.4-c'}]) assert.equal(ready(change),false);
});

function localEnv(DB) {
  const text = readFileSync(new URL('../wrangler.toml',import.meta.url),'utf8').split('[env.production.vars]')[1].split(/^\[/m)[0];
  return {...Object.fromEntries([...text.matchAll(/^(\w+) = "([^"]*)"/gm)].map(m=>[m[1],m[2]])), DB,
    A9_ROUND_CONTROLLER_ADDRESS:rc, A9_JETTON_MASTER_ADDRESS:master, A9_PRESALE_HOT_WALLET_ADDRESS:addr('7'), A9_TEAM_WALLET_ADDRESS:addr('4')};
}

test('fresh standalone database → Worker health/config/rounds → Pulse; fail on removed seed or migration', async t => {
  const tmp = mkdtempSync(join(tmpdir(),'a9-fresh-'));
  const file = join(tmp,'db.sqlite');
  initLocal(file);
  assert.throws(()=>initLocal(file), /EEXIST/);
  const DB = createSqliteFileD1(file);
  t.after(()=>{DB.close();rmSync(tmp,{recursive:true,force:true});});
  const env = localEnv(DB);
  const rpc = await rpcFixture();
  t.mock.method(TonCenterClient.prototype,'_request',rpc.request);
  const call = path=>worker.fetch(new Request('https://api.a9.lat'+path,{headers:{'cf-connecting-ip':'192.0.2.10'}}),env);
  t.mock.method(globalThis,'fetch', path => {
    assert.ok(['/api/config','/api/rounds'].includes(path));
    return call(path);
  });
  const health = await (await call('/api/health')).json();
  assert.equal(health.data?.ready,true,JSON.stringify(health));
  const config = (await (await call('/api/config')).json()).data;
  assert.equal(config.teamRoundRaw,null);
  assert.equal(config.ticketStorageBits,1018);
  const model = await loadPublicData({expectedNetwork:'mainnet'});
  assert.equal(model.roundId,1);
  assert.equal(model.protocolVersion,'v17.5');
  assert.equal(model.totalAcceptedStakeRaw, 300000000000n);
  DB.exec('DELETE FROM quest_card_promo_quotas');
  const missing = await (await call('/api/health')).json();
  assert.ok(JSON.stringify(missing).includes('BASELINE_SEED_MISSING'),JSON.stringify(missing));
  DB.exec('DELETE FROM d1_migrations');
  assert.match(JSON.stringify(await (await call('/api/health')).json()),/MIGRATION_BASELINE_MISSING/);
});

async function diagnosticFixture(t) {
  const rpc=await rpcFixture();
  const settings={failure:null, d1:false, calls:0, logs:[], rpc};
  // A new object per test gives each scenario its own in-memory cache bucket.
  const env=localEnv({prepare(sql){
    if (settings.d1 && sql.includes('FROM rounds_cache')) throw Error('canary-database');
    return {all:async()=>({results:[]}), bind(){return this;},first:async()=>null};
  },batch:async statements=>statements.map(()=>({meta:{changes:1}}))});
  env.TONCENTER_API_BASE='https://rpc.invalid';
  // No real transport or credentials. Exercise the actual retry loop without
  // reserving unkeyed network slots across test cases.
  const perform=TonCenterClient.prototype._requestUrl;
  t.mock.method(TonCenterClient.prototype,'_requestUrl',function(...args){
    this.minIntervalMs=0;
    return perform.apply(this,args);
  });
  settings.env=env;
  settings.read=(path,headers={},ctx,instance=worker)=>instance.fetch(new Request('https://site.invalid/api/'+path,
    {headers:{referer:'https://ref.invalid/?marker=canary-query',...headers}}),env,ctx);
  t.mock.method(console,'warn',(...args)=>{
    assert.equal(args.length,1);
    assert.doesNotMatch(args[0],/canary|https?:|0:[a-f0-9]{64}/i);
    settings.logs.push(JSON.parse(args[0]));
  });
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    const target=new URL(url);
    assert.equal(target.origin,'https://rpc.invalid');
    settings.calls++;
    if (settings.failure) return settings.failure(target.pathname+target.search,opts);
    return Response.json(await rpc.request(target.pathname+target.search,opts));
  });
  return settings;
}

test('v17.5 D1 cache exception is recoverable and still starts RPC reads',async t=>{
  const f=await diagnosticFixture(t);
  // Both detail-route warnings use the same controlled clock. Real setup time
  // must not consume part of the 31s interval before the throwing-sink test.
  t.mock.method(Date,'now',()=>now*1000);
  f.d1=true;
  const result=await f.read('rounds/1');
  assert.equal(result.status,200);
  assert.equal((await result.json()).data.roundId,1);
  assert.equal(f.calls,7);
  assert.equal(f.logs[0].reason,'D1_CACHE_READ');
  assert.equal(f.logs[0].d1Failed,true);
});

test('v17.5 identical master/controller fails before fetch, stays closed and rate-limits logs',async t=>{
  const f=await diagnosticFixture(t);
  f.env.A9_JETTON_MASTER_ADDRESS=rc;
  for (let i=0;i<2;i++) {
    const result=await f.read('rounds');
    assert.equal(result.status,503);
    assert.equal((await result.json()).error.code,'CHAIN_UNAVAILABLE');
  }
  assert.equal(f.calls,0);
  assert.equal(f.logs.length,1);
  assert.equal(f.logs[0].reason,'READER_INIT');
  assert.equal(f.logs[0].rpcAttempts,0);
});

test('shared failure keeps the owner diagnosis and clears the failed promise before retry',async t=>{
  const f=await diagnosticFixture(t);
  const held=Promise.withResolvers();
  const ready=Promise.withResolvers();
  f.failure=async ()=>{ready.resolve();await held.promise;return new Response('canary-body',{status:403});};
  const owner=f.read('config');
  await ready.promise;
  const subscriber=f.read('rounds');
  await new Promise(resolve=>setImmediate(resolve));
  held.resolve();
  const [config,rounds]=await Promise.all([owner,subscriber]);
  assert.equal(config.status,503);
  assert.equal((await config.json()).error.code,'CHAIN_UNAVAILABLE');
  assert.equal(config.headers.get('retry-after'),'2');
  assert.equal(rounds.status,503);
  assert.equal(f.calls,2);
  assert.equal(f.logs.length,2);
  const [first,second]=f.logs;
  assert.equal(first.refresh,second.refresh);
  assert.equal(first.ownRpcAttempts,2);
  assert.equal(second.ownRpcAttempts,0);
  assert.deepEqual(f.logs.map(x=>[x.route,x.shared,x.rpcAttempts,x.reason]),[
    ['/api/config',false,2,'RPC_HTTP'],['/api/rounds',true,2,'RPC_HTTP']]);
  f.failure=null;
  assert.equal((await f.read('rounds')).status,200);
  assert.equal(f.calls,9);
  assert.equal((await f.read('config')).status,200);
  assert.equal(f.calls,9);
});

for (const [kind,status] of [['RPC_429',429],['RPC_5XX',503],['RPC_TIMEOUT',0],['RPC_NETWORK',null]]) {
  test('public snapshot classifies '+kind+' after bounded transport retries without logging upstream details',async t=>{
    const f=await diagnosticFixture(t);
    t.mock.method(globalThis,'setTimeout',fn=>queueMicrotask(fn));
    f.failure=async ()=>{
      if (status===null) throw new TypeError('canary-network');
      if (!status) throw new DOMException('canary-timeout','TimeoutError');
      return new Response('canary-upstream',{status});
    };
    const response=await f.read('rounds');
    assert.equal(response.status,503);
    assert.equal((await response.json()).error.code,'CHAIN_UNAVAILABLE');
    assert.equal(f.logs.length,1);
    assert.equal(f.logs[0].reason,kind);
    assert.equal(f.logs[0].rpcAttempts,4);
  });
}

test('master code mismatch fails the public read even if the controller passed',async t=>{
  const f=await diagnosticFixture(t);
  f.rpc.methods.get_jetton_data[4]=['cell',{bytes:rcCode}];
  const result=await f.read('rounds');
  assert.equal(result.status,503);
  assert.equal(f.logs[0].stage,'master');
  assert.equal(f.logs[0].reason,'CONTRACT_MISMATCH');
});

test('a failing diagnostic sink cannot turn a D1 cache miss into a failed public read',async t=>{
  const f=await diagnosticFixture(t);
  // Separate this detail-route warning from the preceding 30s log limiter bucket.
  t.mock.method(Date,'now',()=>(now+31)*1000);
  f.rpc.info.sync_utime=now+31;
  console.warn.mock.mockImplementation(()=>{throw Error('canary-sink');});
  f.d1=true;
  assert.equal((await f.read('rounds/1')).status,200);
  assert.equal(console.warn.mock.callCount(),1);
  assert.equal(f.calls,7);
});

for (const kind of ['SYNC_MISSING','SYNC_STALE','CONTRACT_MISMATCH']) {
  test('snapshot verification rejects '+kind+' without a stale fallback',async t=>{
    const f=await diagnosticFixture(t);
    if (kind==='SYNC_MISSING') delete f.rpc.info.sync_utime;
    if (kind==='SYNC_STALE') f.rpc.info.sync_utime=now-61;
    if (kind==='CONTRACT_MISMATCH') f.rpc.methods.get_protocol_state[9]=num(1);
    const result=await f.read('rounds');
    assert.equal(result.status,503);
    assert.equal((await result.json()).error.code,'CHAIN_UNAVAILABLE');
    assert.equal(f.logs[0].reason,kind);
    assert.equal(f.logs[0].rpcAttempts,kind==='CONTRACT_MISMATCH'?7:4);
  });
}

async function publicFixture(t) {
  const f=await diagnosticFixture(t);
  let instant=now*1000;
  t.mock.method(Date,'now',()=>instant);
  f.advance=seconds=>{instant+=1000*seconds;};
  const entries=new Map(), jobs=[];
  Object.assign(f,{hits:0,puts:0,matches:0,entries,ctx:{waitUntil(p){jobs.push(p);}},
    flush:async()=>{while (jobs.length) await Promise.all(jobs.splice(0));}});
  const previous=Object.getOwnPropertyDescriptor(globalThis,'caches');
  Object.defineProperty(globalThis,'caches',{configurable:true,value:{default:{
    async match(key) {
      f.matches++;
      if (f.hung) return new Promise(()=>{});
      if(f.cacheDown) throw Error('unavailable');
      const hit=entries.get(key.url);
      if(hit) f.hits++;
      return hit?.clone();
    },
    async put(key,response) {
      if(f.cacheDown) throw Error('unavailable');
      f.puts++;
      entries.set(key.url,response.clone());
    },
  }}});
  t.after(()=>previous?Object.defineProperty(globalThis,'caches',previous):delete globalThis.caches);
  return f;
}

test('shared verified chain cache survives an isolate change, rebinds CORS, contains no account or config response',async t=>{
  const f=await publicFixture(t);
  const first=await f.read('config',{origin:'https://a9.lat'},f.ctx);
  await f.flush();
  assert.equal(first.status,200);
  assert.equal(f.puts,1);
  assert.equal(f.calls,7);
  const [key,entry]=[...f.entries][0];
  assert.doesNotMatch(key,/canary|rpc\.invalid|0:[a-f0-9]{64}/);
  assert.equal(entry.headers.get('set-cookie'),null);
  assert.doesNotMatch(await entry.clone().text(),/canary|checkoutChannels|walletKey|owner|adminToken|session|tg_user_id|meta_json/i);
  // A different ESM instance gets fresh memory but the same simulated edge.
  const isolated=(await import('../src/cf-worker.mjs?other-isolate')).default;
  const hit=await f.read('rounds',{origin:'https://app.a9.lat'},f.ctx,isolated);
  assert.equal(hit.status,200);
  assert.equal(hit.headers.get('access-control-allow-origin'),'https://app.a9.lat');
  assert.equal((await hit.json()).data[0].roundId,1);
  assert.equal(f.hits,1);
  assert.equal(f.calls,7);
  f.env.A9_TEAM_WALLET_ADDRESS=addr('9');
  assert.equal((await f.read('rounds',{},f.ctx,isolated)).status,503);
  assert.equal(f.hits,1);
  assert.equal(f.puts,1);
});

test('cold concurrent pair coalesces; soft-age waitUntil refresh never blocks the visitor',async t=>{
  const f=await publicFixture(t);
  const group=()=>Promise.all(Array.from({length:16},(_,i)=>f.read(i%2?'config':'rounds',{},f.ctx)));
  assert.ok((await group()).every(r=>r.status===200));
  await f.flush();
  assert.equal(f.calls,7);
  assert.equal(f.puts,1);
  f.advance(9);
  const barrier=Promise.withResolvers();
  f.failure=async (path,opts)=>{
    await barrier.promise;
    return Response.json(await f.rpc.request(path,opts));
  };
  const warm=await group();
  assert.ok(warm.every(r=>r.status===200 && r.headers.get('cache-control')==='no-store'));
  assert.equal(f.calls,9);
  f.rpc.info.sync_utime=now+9;
  barrier.resolve();
  await f.flush();
  assert.equal(f.calls,14);
  assert.equal(f.puts,2);
  const after=await f.read('config');
  assert.equal((await after.json()).data.syncedAt,(now+9)*1000);
});

for (const fault of [503,'timeout']) test('18s supply snapshot survives '+fault+' as a labelled, uncacheable object',async t=>{
  const f=await publicFixture(t);
  const dir=mkdtempSync(join(tmpdir(),'a9-supply-'));
  const file=join(dir,'db.sqlite');
  initLocal(file);
  const db=createSqliteFileD1(file);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  Object.assign(f.env,{DB:db,A9_PUBLIC_READ_ONLY:'0',A9_LAUNCH_STAGE:'',A9_LIVE_FUNDS_ENABLED:''});
  t.mock.method(globalThis,'setTimeout',fn=>queueMicrotask(fn));
  assert.equal((await f.read('rounds')).status,200);
  f.advance(18);
  f.failure=async()=>{
    if (fault==='timeout') throw new DOMException('offline','TimeoutError');
    return new Response('',{status:fault});
  };
  const res=await f.read('cards/supply-transparency');
  assert.equal(res.status,200);
  assert.equal(res.headers.get('cache-control'),'no-store');
  const body=await res.json();
  assert.equal(body.ok,true);
  assert.ok(Array.isArray(body.data.pools));
  for (const item of [body,body.data]) {
    assert.equal(item.degraded,true);
    assert.equal(item.stale,true);
    assert.equal(item.syncedAt,now*1000);
    assert.equal(item.ageSec,18);
  }
  f.advance(43);
  assert.equal((await f.read('cards/supply-transparency')).status,503);
  await f.flush();
  assert.equal(f.puts,1);
});

for (const fault of ['timeout',429,503]) test('bounded display fallback on '+fault+' retains actual sync time, then expires',async t=>{
  const f=await publicFixture(t);
  t.mock.method(globalThis,'setTimeout',fn=>queueMicrotask(fn));
  assert.equal((await f.read('rounds')).status,200);
  f.advance(19);
  f.failure=async()=>{
    if (fault==='timeout') throw new DOMException('offline','TimeoutError');
    return new Response('',{status:fault});
  };
  const pair=await Promise.all([f.read('config'),f.read('rounds')]);
  for (const res of pair) {
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    const body=await res.json();
    assert.equal(body.stale,true);
    assert.equal(body.degraded,true);
    assert.equal(body.syncedAt,now*1000);
    assert.equal(body.ageSec,19);
    if (Array.isArray(body.data)) {
      assert.equal(body.data[0].chainReadStale,true);
      assert.equal(body.data[0].secondsRemaining,null);
    } else assert.equal(body.data.stale,true);
  }
  assert.equal(f.puts,1);
  for (const path of ['config?fresh=1','rounds?fresh=1','cards/supply-transparency?fresh=1']) {
    assert.equal((await f.read(path)).status,503);
  }
  f.advance(42);
  for (const path of ['config','rounds']) {
    const res=await f.read(path);
    assert.equal(res.status,503);
    assert.equal(res.headers.get('retry-after'),'2');
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal((await res.json()).data,undefined);
  }
  assert.equal(f.puts,1);
});

test('private, fresh, authenticated and write requests cannot read or populate display cache',async t=>{
  const f=await publicFixture(t);
  await f.read('config');
  const count=f.matches;
  for (const headers of [{cookie:'canary'},{authorization:'canary'},{'x-a9-admin-session':'canary'},
    {'x-telegram-init-data':'canary'},{'x-a9-session':''}]) {
    const calls=f.calls;
    const res=await f.read('rounds',headers);
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(f.calls-calls,7);
  }
  for (const path of ['config?fresh=1','rounds?fresh=1','health?fresh=1','health?fresh=1']) {
    const calls=f.calls;
    const res=await f.read(path);
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(f.calls-calls,7);
  }
  for (const path of ['auth/session','cards/mine','presale/orders']) {
    assert.equal((await f.read(path)).headers.get('cache-control'),'no-store');
  }
  for (const method of ['POST','PATCH','DELETE']) {
    const r=await worker.fetch(new Request('https://site.invalid/api/wallet/signing-review',{method}),f.env,f.ctx);
    assert.equal(r.status,405); // read-only deployment gate still runs first
    assert.equal(r.headers.get('cache-control'),'no-store');
  }
  assert.equal(f.matches,count);
  assert.equal(f.puts,1);
});

test('cache outage is a miss, verification failures cannot be masked by a warm snapshot',async t=>{
  const f=await publicFixture(t);
  f.cacheDown=true;
  assert.equal((await f.read('config')).status,200);
  f.advance(16);
  f.rpc.info.sync_utime=now+16;
  f.rpc.methods.get_protocol_state[9]=num(1);
  const res=await f.read('config');
  assert.equal(res.status,503);
  assert.equal(res.headers.get('cache-control'),'no-store');
  assert.equal(f.puts,0);
});

test('no prior snapshot: non-200 never enters cache and a new job immediately recovers',async t=>{
  const f=await publicFixture(t);
  f.failure=async()=>new Response('',{status:403});
  for(const r of await Promise.all([f.read('config'),f.read('rounds')])) {
    assert.equal(r.status,503);
    assert.equal(r.headers.get('retry-after'),'2');
  }
  assert.equal(f.entries.size,0);
  assert.equal(f.calls,2);
  f.failure=null;
  assert.equal((await f.read('config')).status,200);
  assert.equal(f.calls,9);
  assert.equal(f.puts,1);
});

test('public whole-job deadline aborts stalled transport, including the retry; normal client keeps its defaults',async t=>{
  const f=await publicFixture(t);
  const normal=client();
  assert.equal(normal.maxRetries,3);
  assert.equal(normal.timeoutMs,8000);
  let aborted=0;
  f.failure=(_,opts)=>new Promise((resolve,reject)=>{
    opts.signal.addEventListener('abort',()=>{aborted++;reject(opts.signal.reason);},{once:true});
  });
  const keepAlive=setTimeout(()=>{},7000);
  t.after(()=>clearTimeout(keepAlive));
  const start=performance.now();
  const res=await f.read('rounds');
  const elapsed=performance.now()-start;
  assert.equal(res.status,503);
  assert.ok(elapsed>=4900 && elapsed<5800,String(elapsed));
  assert.equal(f.calls,4);
  assert.equal(aborted,4);
  assert.equal(f.puts,0);
  f.failure=null;
  assert.equal((await f.read('rounds')).status,200);
});

async function noRoundFixture(t) {
  const f=await publicFixture(t);
  const [config,,aux]=parseBoc(f.rpc.info.data)[0].refs;
  const protocol=[0,0,2435000,0,0,0,0,0,0,0];
  f.rpc.info.data=await serializeBoc(cellFromBits('0'+pack(protocol,[32,32,128,128,128,128,64,64,128,128])
    +'0'+bits(0,16),[config,aux]));
  f.rpc.methods.get_protocol_state=protocol.map(num);
  f.rpc.methods.get_pool_schedule=[2435,0,2435,0,0].map(num);
  return f;
}

test('A9-05/06: date revisions do not reuse JSON or fetch another block until a fresh probe',async t=>{
  const f=await noRoundFixture(t);
  const probe=probeAs(f,'192.0.2.85');
  const plan={network:'mainnet',roundId:1,revision:1,published:true,plannedOpenAt:now+1};
  const read=async (value,path='config')=>{
    f.env.A9_FIRST_ROUND_PLAN=JSON.stringify(value);
    const response=await probe(path);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    return (await response.json()).data;
  };
  const initial=await read(plan);
  assert.deepEqual(initial.firstRound,{...plan,serverTime:now,enabled:true});
  const calls=f.calls;
  f.advance(1);
  const delayed={...plan,revision:2,plannedOpenAt:now+60};
  assert.deepEqual((await read(delayed)).firstRound,{...delayed,serverTime:now+1,enabled:true});
  const withdrawal={...plan,revision:3,published:false};
  assert.deepEqual((await read(withdrawal)).firstRound,{...withdrawal,plannedOpenAt:null,serverTime:now+1,enabled:true});
  assert.equal(f.calls,calls);
  assert.equal((await read(withdrawal,'config?fresh=1')).poolState.currentRoundId,0);
  assert.ok(f.calls>calls);
  assert.deepEqual(await read(withdrawal,'rounds?fresh=1'),[]);
});

function pulseReader(t,probe) {
  // Route only the two public GETs into the local Worker. The existing mock
  // underneath it remains the sole RPC transport, including fresh probes.
  const simulatedRpc=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(path,init)=>{
    if (/^\/api\/(config|rounds)(\?fresh=1)?$/.test(path)) {
      assert.equal(init.method,'GET');
      assert.equal(init.credentials,'omit');
      return probe(path.slice(5));
    }
    return simulatedRpc(path,init);
  });
  return ()=>loadPublicData({expectedNetwork:'mainnet',forceFresh:true});
}

test('A9-35: rollback after opening signals disabled draft prefills without changing the live round',async t=>{
  const f=await publicFixture(t);
  const probe=probeAs(f,'192.0.2.86');
  f.env.A9_FIRST_ROUND_PLAN=JSON.stringify({network:'mainnet',roundId:1,revision:1,published:true,plannedOpenAt:now+604800});
  const read=pulseReader(t,probe);
  const open=await read();
  assert.equal(open.state,'STAKING_OPEN');
  assert.equal(open.config.firstRound,undefined);
  f.env.A9_FIRST_ROUND_PREPARATION='0';
  const cached=await probe('config');
  assert.equal(cached.headers.get('cache-control'),'no-store');
  assert.deepEqual((await cached.json()).data.firstRound,{enabled:false});
  const disabled=await read();
  assert.deepEqual(disabled.config.firstRound,{enabled:false});
  assert.equal(disabled.first,null);
  assert.equal(disabled.state,open.state);
  assert.deepEqual(disabled.rawRounds,open.rawRounds);
  assert.equal(firstTime(disabled,disabled.roundReceived).target,round[4]*1000);
  delete f.env.A9_FIRST_ROUND_PREPARATION;
  assert.equal((await read()).config.firstRound,undefined);
});

test('A9-02/06/35: local Worker → Pulse sees the same T, zero only checks the round, rollback removes the plan',async t=>{
  const f=await noRoundFixture(t);
  const plan={network:'mainnet',roundId:1,revision:1,published:true,plannedOpenAt:now+604800};
  f.env.A9_FIRST_ROUND_PLAN=JSON.stringify(plan);
  const read=pulseReader(t,probeAs(f,'192.0.2.87'));
  const first=await read();
  assert.equal(firstTime(first,first.first.received).seconds,604800);
  f.env.A9_FIRST_ROUND_PLAN=JSON.stringify({...plan,plannedOpenAt:now,revision:2});
  const zero=await read();
  assert.equal(zero.state,'NO_ROUND');
  assert.equal(firstTime(zero).phase,'waiting');
  f.env.A9_FIRST_ROUND_PREPARATION='0';
  assert.equal((await read()).first,null);
});

test('verified NO_ROUND is cacheable for 5/10 seconds; a 60s-old display never gains age on read',async t=>{
  const f=await noRoundFixture(t);
  const a=await f.read('config');
  const b=await f.read('rounds');
  for(const res of [a,b]) {
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'public, max-age=5, s-maxage=10, must-revalidate');
  }
  assert.equal((await a.json()).data.poolState.currentRoundId,0);
  assert.deepEqual((await b.json()).data,[]);
  f.advance(60);
  t.mock.method(globalThis,'setTimeout',fn=>queueMicrotask(fn));
  f.failure=async()=>new Response('',{status:503});
  const fallback=await (await f.read('rounds')).json();
  assert.equal(fallback.stale,true);
  assert.equal(fallback.ageSec,60);
  assert.deepEqual(fallback.data,[]);
  f.advance(0.001);
  assert.equal((await f.read('rounds')).status,503);
  assert.equal(f.puts,1);
});

test('actual D1 adapter, admin authentication failure and payment gates cannot use stale or public results',async t=>{
  const f=await publicFixture(t);
  const dir=mkdtempSync(join(tmpdir(),'a9-public-'));
  const file=join(dir,'db.sqlite');
  initLocal(file);
  const db=createSqliteFileD1(file);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  Object.assign(f.env,{DB:db,A9_PUBLIC_READ_ONLY:'0',A9_LAUNCH_STAGE:'',A9_LIVE_FUNDS_ENABLED:''});
  const res=await f.read('rounds');
  assert.equal(res.status,200);
  assert.equal(f.puts,1);
  const publicSupply = await (await f.read('cards/supply-transparency')).json();
  assert.equal(publicSupply.ok,true);
  assert.doesNotMatch(JSON.stringify(publicSupply), /walletKey|accountId|owner_wallet|tg_user_id/);
  const count=f.matches;
  f.failure=async()=>new Response('',{status:403});
  const admin=await f.read('admin/health');
  assert.ok([401,403,503].includes(admin.status));
  assert.equal(admin.headers.get('cache-control'),'no-store');
  for (const [path,action] of [['wallet/signing-review','stake'],['wallet/signing-review','claim'],
    ['wallet/signing-review','early_exit'],['cards/stake-intent','stake'],['presale/intent','presale']]) {
    const request=new Request('https://site.invalid/api/'+path,{method:'POST',
      headers:{origin:'https://a9.lat','content-type':'application/json'},body:JSON.stringify({action})});
    const result=await worker.fetch(request,f.env,f.ctx);
    assert.ok(result.status>=400);
    assert.equal(result.headers.get('cache-control'),'no-store');
  }
  assert.equal(f.matches,count);
  assert.equal(f.puts,1);
  await f.flush();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM presale_orders').first()).n,0);
});

test('hung edge lookup releases its slot and never blocks the verified source',async t=>{
  const f=await publicFixture(t);
  const keepAlive=setTimeout(()=>{},2000);
  t.after(()=>clearTimeout(keepAlive));
  f.hung=true;
  assert.equal((await f.read('config')).status,200);
  assert.equal(f.calls,7);
  f.advance(16);
  f.rpc.info.sync_utime=now+16;
  f.hung=false;
  assert.equal((await f.read('config')).status,200);
  assert.equal(f.puts,1);
});

test('a failed background refresh does not advance syncedAt; the next foreground read can recover',async t=>{
  const f=await publicFixture(t);
  assert.equal((await f.read('rounds')).status,200);
  f.advance(9);
  f.failure=async()=>new Response('',{status:403});
  const warm=await f.read('config',{},f.ctx);
  assert.equal((await warm.json()).data.syncedAt,now*1000);
  await f.flush();
  assert.equal(f.puts,1);
  assert.ok(f.logs.some(x=>x.outcome==='background' && x.cacheSource==='memory'));
  f.advance(7);
  assert.equal((await f.read('config')).status,503);
  assert.equal(f.puts,1);
  f.failure=null;
  f.rpc.info.sync_utime=now+16;
  const recovered=await f.read('config');
  assert.equal(recovered.status,200);
  assert.equal((await recovered.json()).data.syncedAt,(now+16)*1000);
  assert.equal(f.puts,2);
});

async function releaseFixture(t) {
  const f = await publicFixture(t);
  const dir = mkdtempSync(join(tmpdir(),'a9-probe-'));
  const file = join(dir,'db.sqlite');
  initLocal(file);
  const db = createSqliteFileD1(file);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  f.env.DB = db;
  return f;
}

// Keep the new scenarios out of the other fixtures' shared request budget.
function probeAs(f, ip) {
  return (path, headers={})=>f.read(path,{'cf-connecting-ip':ip,...headers});
}

const freshPaths = ['config','health','rounds'];
test('parallel anonymous release probes use one new read without touching the display cache',async t=>{
  const f = await releaseFixture(t);
  const read = probeAs(f,'192.0.2.81');
  const responses = await Promise.all(freshPaths.map(name => read(name+'?fresh=1&stamp=1')));
  assert.deepEqual(responses.map(r=>r.status),[200,200,200]);
  assert.equal(f.calls,7);
  assert.equal(f.matches+f.puts,0);
  for (const r of responses) assert.equal(r.headers.get('cache-control'),'no-store');
  assert.equal((await read('rounds?fresh=1')).status,200);
  assert.equal(f.calls,14);
});

test('parallel anonymous release probes fit one verified snapshot under a limited RPC budget',async t=>{
  const f = await releaseFixture(t);
  const read = probeAs(f,'192.0.2.82');
  f.failure=async (path,opts)=> f.calls>7 ? new Response(null,{status:503}) : Response.json(await f.rpc.request(path,opts));
  const responses = await Promise.all(freshPaths.map(name => read(name+'?fresh=1')));
  assert.deepEqual(responses.map(r=>r.status),[200,200,200]);
  assert.equal(f.calls,7);
});

test('fresh release reads exclude identity headers and late arrivals, even during a slow read',async t=>{
  const f = await publicFixture(t);
  const read = probeAs(f,'192.0.2.83');
  const started = Promise.withResolvers(), unblock = Promise.withResolvers();
  f.failure = async (path,opts)=>{
    if (f.calls===1) {
      started.resolve();
      await unblock.promise;
    }
    return Response.json(await f.rpc.request(path,opts));
  };
  const first = read('config?fresh=1');
  await started.promise;
  try {
    const results = await Promise.all([read('rounds?fresh=1'),read('config?fresh=1',{cookie:'canary'})]);
    assert.deepEqual(results.map(r=>r.status),[200,200]);
  } finally {
    unblock.resolve();
  }
  assert.equal((await first).status,200);
  assert.equal(f.calls,21);
  assert.equal(f.matches+f.puts,0);
});

test('failed fresh batch never serves cached data and cannot poison recovery',async t=>{
  const f = await publicFixture(t);
  const read = probeAs(f,'192.0.2.84');
  assert.equal((await read('config')).status,200);
  f.failure=async ()=>new Response(null,{status:503});
  const results=await Promise.all(['config','rounds'].map(p=>read(p+'?fresh=1')));
  for (const r of results) {
    assert.equal(r.status,503);
    const b=await r.json();
    assert.equal(b.error.code,'CHAIN_UNAVAILABLE');
    assert.equal(b.data,undefined);
  }
  f.failure=null;
  assert.equal((await read('rounds?fresh=1')).status,200);
});
