import assert from 'node:assert/strict';
import test from 'node:test';
import {firstTime} from './js/first-clock.js';
import {loadPublicData} from './js/public-data.js';
import {buildV15ConfigPayload,mapV15RoundDetail} from '../../backend/src/v15-indexer.mjs';

const N = 1900000000;
const controller = '0:'+'3'.repeat(64);
const prep = (ahead,revision=1) => ({
  network:'mainnet',roundId:1,published:ahead!==null,plannedOpenAt:ahead===null?null:N+ahead,
  serverTime:N,revision,enabled:true,
});

function setup(t) {
  const config = buildV15ConfigPayload({
    A9_NETWORK:'mainnet', A9_PROTOCOL_VERSION:'v17.5', A9_ROUND_CONTROLLER_ADDRESS:controller,
  }, {syncedAt:N*1000,currentRoundId:0,poolRemainingRaw:'17000000000000'});
  config.firstRound = prep(100);
  const calls=[], storage=new Map();
  const env = {config,calls,storage,rounds:[],ts:N*1000};
  const actual = (elapsed,roundId=1,status=1) => {
    const start = N-elapsed;
    const item = {...mapV15RoundDetail(roundId,{
      status,stakeOpenAt:start,stakeCloseAt:start+86400,qualifiedCandles:8,
      twap24hUsdE8:'116000',targetPriceUsdE8:'174000',totalStakeRaw:'300000000000',
      settledAt:status===2 ? start+129610 : 0,
    },[],N), chainReadAt:N*1000,chainReadStale:false,protocolVersion:'v17.5',network:'mainnet',controller};
    config.poolState.currentRoundId = roundId;
    env.rounds = [item];
    return item;
  };
  const stash = name => {
    const desc = Object.getOwnPropertyDescriptor(globalThis,name);
    t.after(()=>desc?Object.defineProperty(globalThis,name,desc):delete globalThis[name]);
  };
  stash('document'); stash('localStorage');
  globalThis.document={hidden:false};
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),
  }});
  t.mock.method(Date,'now',()=>N*1000);
  t.mock.method(globalThis,'fetch',async (path,opts)=>{
    calls.push(path);
    assert.equal(opts.method,'GET');
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.mode,'same-origin');
    assert.equal(opts.cache,'no-store');
    assert.match(path,/^\/api\/(config|rounds)(\?fresh=1)?$/);
    const data = path.includes('config') ? config : env.rounds;
    return env.reply?.(path,data) ?? Response.json({data,ok:true,ts:env.ts},{headers:env.headers});
  });
  return Object.assign(env,{actual,read:(extra={})=>loadPublicData({expectedNetwork:'mainnet',...extra})});
}

test('A9-01 no plan, unpublished and withdrawn plans have neither a countdown nor a transaction', async t=>{
  const {config,read,storage} = setup(t);
  delete config.firstRound;
  const first = await read();
  assert.equal(first.serverTime,null);
  assert.equal(firstTime(first).phase,'pending');
  assert.equal(first.first.reminders,false);
  config.firstRound = {...prep(400),published:false};
  assert.equal(firstTime(await read()).target,null);
  config.firstRound = prep(400,2);
  config.firstRoundReminder = true;
  const set = await read();
  assert.equal(set.first.reminders,true);
  assert.equal(firstTime(set).target,(N+400)*1000);
  config.firstRound = prep(null,3);
  const withdrawn = await read();
  assert.equal(withdrawn.first.changed,true);
  assert.equal(firstTime(withdrawn).phase,'pending');
  assert.equal(firstTime(withdrawn).seconds,null);
  assert.equal(storage.size,0);
});

test('A9-02 exact T-604801, T-604800, T-1, T and the last fractional second', async t=>{
  const {config,read} = setup(t);
  config.firstRound = prep(604801);
  const d = await read();
  const when = ms=>firstTime(d,d.first.received+ms);
  assert.equal(when(0).phase,'early');
  assert.equal(when(0).start,(N+1)*1000);
  assert.equal(when(0).seconds,null);
  assert.equal(when(0).delay,1000);
  assert.equal(when(1000).phase,'countdown');
  assert.equal(when(1000).seconds,604800);
  assert.equal(when(604800000).seconds,1);
  assert.equal(when(604800999).delay,1);
  assert.equal(when(604800999).seconds,1);
  assert.equal(when(604801000).phase,'verifying');
  assert.equal(when(604801000).seconds,null);
});

test('A9-03 service time survives device changes and client differences, cache Age is counted', async t=>{
  const s = setup(t);
  const a = await s.read();
  Date.now.mock.mockImplementation(()=>N*1000-86400000*365);
  s.headers={Age:'6'};
  const b=await s.read();
  assert.equal(firstTime(a).target,firstTime(b).target);
  assert.equal(firstTime(b).seconds,94);
  Date.now.mock.mockImplementation(()=>N*1000+86400000*365);
  assert.equal(firstTime(b,b.first.received+8000).seconds,92);
  assert.ok((await s.read()).validForMs<=54000);
  await assert.rejects(s.read({forceFresh:true}),{code:'STALE_CONFIG'});
  s.headers={Age:'11'};
  await assert.rejects(s.read(),{code:'STALE_CONFIG'});
});

test('A9-04 missing time, conflicting networks, invalid units, fallback and cooldowns', async t=>{
  const s = setup(t);
  for (const patch of [
    {serverTime:null},{serverTime:N*1000},{serverTime:N-3600},{plannedOpenAt:N*1000},
    {plannedOpenAt:0},{published:1},{network:'testnet'},{roundId:2},{stale:true},{revision:null},
  ]) {
    s.config.firstRound = {...prep(200),...patch};
    const view=firstTime(await s.read());
    assert.equal(view.phase,'unsynced');
    assert.equal(view.seconds,null);
  }
  s.config.firstRound=prep(200);
  s.reply=()=>{throw TypeError('offline');};
  await assert.rejects(s.read(),{code:'API_UNAVAILABLE',transient:true});
  s.reply=path=>new Response(null,{status:path.endsWith('config')?503:429,headers:{'retry-after':path.endsWith('config')?'23':'10'}});
  await assert.rejects(s.read(),{code:'RATE_LIMITED',retryAfterMs:23000});
  s.reply=()=>new Response(null,{status:503,headers:{'retry-after':'42'}});
  await assert.rejects(s.read(),{code:'SERVICE_NOT_READY',retryAfterMs:42000});
  s.reply=()=>Response.json({data:s.config,stale:true,ok:true});
  await assert.rejects(s.read(),{code:'SERVICE_NOT_READY'});
  delete s.reply;
  assert.equal(firstTime(await s.read()).phase,'countdown');
});

test('A9-05 delayed older reads, reordered revisions and two targets at one revision cannot replace the update', async t=>{
  const s=setup(t);
  await s.read();
  const gate=Promise.withResolvers();
  s.reply=(path,data)=>{
    const response=Response.json({data,ok:true,ts:s.ts});
    return gate.promise.then(()=>response);
  };
  const old=s.read();
  delete s.reply;
  s.config.firstRound=prep(270,2);
  const changed=await s.read({forceFresh:true});
  assert.equal(changed.first.changed,true);
  assert.equal(firstTime(changed).target,(N+270)*1000);
  gate.resolve();
  await assert.rejects(old,{code:'STALE_CONFIG'});
  for (const revision of [1,2]) {
    s.config.firstRound=prep(100,revision);
    await assert.rejects(s.read(),{code:'STALE_CONFIG'});
  }
  s.config.firstRound=prep(null,3);
  assert.equal(firstTime(await s.read()).phase,'pending');
  assert.deepEqual(s.calls.slice(4,6),['/api/config?fresh=1','/api/rounds?fresh=1']);
});

test('A9-06 planned zero, warmup open and a full quota never change actual state or send anything',async t=>{
  const s=setup(t);
  s.config.firstRound={...prep(-1),open:true,targetUsers:10,totalRegistered:12};
  const model=await s.read({forceFresh:true});
  assert.equal(firstTime(model).phase,'waiting');
  assert.equal(model.state,'NO_ROUND');
  assert.equal(model.roundId,0);
  assert.deepEqual(model.rawRounds,[]);
  assert.deepEqual(s.calls,['/api/config?fresh=1','/api/rounds?fresh=1']);
});

test('A9-07 both an early and delayed actual opening use only the real 24 hour window', async t=>{
  const s=setup(t);
  for (const ahead of [1200,-1200]) {
    s.config.firstRound=prep(ahead);
    s.actual(60);
    const d=await s.read(), v=firstTime(d);
    assert.equal(d.first,null);
    assert.equal(v.phase,'open');
    assert.equal(v.target,(N-60+86400)*1000);
    assert.equal(v.seconds,86340);
    assert.equal(d.observationEndAt-d.stakeCloseAt,43200000);
  }
});

test('A9-08 closing buffer, expiry, observation and settlement follow verified rows',async t=>{
  const s=setup(t);
  s.actual(86400-31);
  const d=await s.read();
  for (const [ms,phase] of [[0,'open'],[999,'open'],[1000,'closing'],[31000,'closed']]) {
    assert.equal(firstTime(d,d.roundReceived+ms).phase,phase);
  }
  s.actual(86400);
  assert.equal((await s.read()).state,'OBSERVING');
  s.actual(129640,1,2);
  const settled=await s.read();
  assert.equal(settled.state,'SUCCEEDED');
  assert.equal(settled.first,null);
  assert.equal(firstTime(settled).phase,'inactive');
});

test('A9-09 wrong actual network, inconsistent round, stale no-round and backwards phase fail closed', async t=>{
  const s=setup(t);
  s.actual(100).network='testnet';
  await assert.rejects(s.read(),{code:'NETWORK_MISMATCH'});
  s.actual(100).roundId=2;
  await assert.rejects(s.read(),{code:'ROUND_MISMATCH'});
  s.actual(87000);
  await s.read();
  s.actual(30);
  await assert.rejects(s.read(),{code:'ROUND_MISMATCH'});
  globalThis.document={hidden:false};
  s.rounds=[]; s.config.poolState.currentRoundId=0;
  await assert.rejects(s.read(),{code:'ROUND_MISMATCH'});
  s.actual(30,2);
  const next=await s.read();
  assert.equal(next.first,null);
  assert.equal(firstTime(next).phase,'inactive');
  assert.equal(s.storage.size,1);
  assert.deepEqual([...s.storage.values()],['4']);
});

test('A9-09 no storage still blocks a backwards transition in memory', async t=>{
  const s=setup(t);
  Object.defineProperty(globalThis,'localStorage',{get(){throw Error('storage denied');}});
  s.actual(100);
  assert.equal(firstTime(await s.read()).phase,'open');
  s.rounds=[];s.config.poolState.currentRoundId=0;
  await assert.rejects(s.read(),{code:'ROUND_MISMATCH'});
});

test('A9-35 disabling preparation leaves real rounds and individual channel switches independent',async t=>{
  const s=setup(t);
  s.config.firstRound.enabled=false;
  s.config.firstRoundReminder=true;
  assert.equal((await s.read()).first,null);
  s.config.firstRoundReminder=false;
  s.config.firstRound.enabled=true;
  assert.equal((await s.read()).first.reminders,false);
  // A running first round only carries the rollback flag, never T.
  s.config.firstRound={enabled:false};
  s.actual(60);
  const onChain=await s.read();
  assert.equal(onChain.first,null);
  assert.equal(onChain.config.firstRound.enabled,false);
  assert.equal(firstTime(onChain).phase,'open');
});
