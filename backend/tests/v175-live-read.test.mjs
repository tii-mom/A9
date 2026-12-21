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
  settings.read=path=>worker.fetch(new Request('https://site.invalid/api/'+path+'?marker=canary-query'),env);
  t.mock.method(console,'warn',(...args)=>{
    assert.equal(args.length,1);
    assert.doesNotMatch(args[0],/canary|https?:|0:[a-f0-9]{64}/i);
    settings.logs.push(JSON.parse(args[0]));
  });
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    const target=new URL(url);
    assert.equal(target.origin,'https://rpc.invalid');
    settings.calls++;
    if (settings.failure) return settings.failure(target.pathname,opts);
    return Response.json(await rpc.request(target.pathname+target.search,opts));
  });
  return settings;
}

test('v17.5 D1 cache exception is recoverable and still starts RPC reads',async t=>{
  const f=await diagnosticFixture(t);
  f.d1=true;
  const result=await f.read('rounds');
  assert.equal(result.status,200);
  assert.equal((await result.json()).data.length,1);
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
  assert.equal(config.status,200);
  assert.equal((await config.json()).data.poolState.dataAvailable,false);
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
    assert.equal(f.logs[0].rpcAttempts,8);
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
  console.warn.mock.mockImplementation(()=>{throw Error('canary-sink');});
  f.d1=true;
  assert.equal((await f.read('config')).status,200);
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
