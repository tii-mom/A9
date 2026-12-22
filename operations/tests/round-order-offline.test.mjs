import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrderBook } from '../round-order-offline.mjs';
import { TON_USDT_MASTER, reviewUsdtMarket, previewFromFixture, normalizeRoundView, sha256Canonical, buildObservationFromSources } from '../lib/market-oracle.mjs';
import { makeExampleFixture } from '../lib/open-round-example.mjs';
import { V175_CODE } from '../../backend/src/v175/constants.mjs';
import { oracleConfig } from '../../backend/src/v175/round-oracle.mjs';

const voters = ['a','b','c'].map(c=>'0:'+c.repeat(64));
function setup(settle=false) {
  const fixture = makeExampleFixture(settle?'active':'first');
  fixture.config.policy.validitySeconds = 86400;
  fixture.config.policy.sources.maxSampleAgeSeconds = 1200;
  const {evidence} = previewFromFixture(fixture);
  const network = evidence.network = 'mainnet';
  const {chain,policy,asOfSec:now} = evidence;
  const controller = evidence.contracts.roundController;
  const multisig = chain.governanceConfig.roundOpener;
  const roundId = 1;
  const scope = {pair:'A9/GRAM',controller,multisig,roundId,voters,openAmountNano:'123000000',evidenceDigest:sha256Canonical(evidence)};
  const deadlines = { evidence:now+5000, market:now+1500, config:now+1000, governance:now+2000 };
  const snapshot = {network,controller,codeHash:V175_CODE.roundController,codeVerified:true,protocolVersion:'v17.5',
    currentRoundId:settle?1:0,keeper:multisig,roundOpener:multisig,chain:structuredClone(chain),atSec:now};
  const base = {scope,deadlines,now,snapshot,otherOpenOrders:[]};
  if (!settle) return {...base,operation:'OpenRound',evidence};

  const round = normalizeRoundView(chain.currentRound);
  snapshot.round = {...round,roundId};
  snapshot.timing = policy.timing;
  const config = oracleConfig({network,controller,policy,roundIds:[roundId],
    sources:['x','y'].map(id=>({id,url:'https://'+id+'.invalid/'}))});
  const configDigest = sha256Canonical({network,controller,roundId,policy,sources:config.sources});
  const hours = evidence.sources[0].hours.slice(-12);
  const observation = buildObservationFromSources({roundId,round,policy,sources:config.sources.map(({id})=>({id,hours}))});
  const samples = config.sources.flatMap(({id})=>hours.map(h=>({
    source_id:id,end_sec:h.endSec,price_usd_e8:h.priceUsdE8,config_digest:configDigest,
    response_digest:sha256Canonical(h),generated_at:now,fetched_at:now,
  })));
  const record = {schema:'a9-settlement/1',network,controller,roundId,round,configDigest,through:observation.windowEndSec,
    signers:[multisig,multisig],samples,observation};
  scope.evidenceDigest = sha256Canonical(record);
  const row = {status:'READY',network,round_controller:controller,round_id:roundId,evidence_digest:scope.evidenceDigest,
    evidence_json:JSON.stringify(record),updated_at:now,candle_hash:observation.candleHash,qualified_candles:observation.qualifiedCandles};
  return {...base,operation:'SettleRound',config,row};
}

for (const settle of [false,true]) {
  const name = settle?'settle':'open';
  test(name+' exact single action, two distinct checks, no authorization',()=>{
    const p=setup(settle), book=createOrderBook(), order=book.propose(p);
    const [a]=order.actions;
    assert.equal(order.expiresAt,p.now+600);
    assert.equal(a.amountNano,settle?'350000000':'123000000');
    assert.equal(a.payload[0][1],settle?'0x52540002':'0x52540001');
    assert.deepEqual(a.payload.slice(2),settle?[['uint32',1],['uint8',8],['uint256',p.row.candle_hash]]:
      [['uint128','116000'],['uint128','174000']]);
    assert.throws(()=>book.propose(p),/DUPLICATE_PROPOSAL/);
    book.checkVote(p,order,voters[0]);
    assert.throws(()=>book.checkVote(p,order,voters[0]),/INVALID_VOTER/);
    p.now+=10;
    p.snapshot.chain.observedAtSec=p.now;
    assert.deepEqual(book.checkVote(p,order,voters[1]),{simulatedVotes:2,authorized:false});
    assert.throws(()=>book.checkVote(p,order,voters[2]),/CLOSED/);
  });
  test(name+' both votes require strict 120s headroom, including E-120 cap',()=>{
    const p=setup(settle), book=createOrderBook();
    p.deadlines.config=p.now+240;
    assert.throws(()=>book.propose(p),/REBUILD/);
    p.deadlines.config++;
    const order=book.propose(p);
    assert.equal(order.expiresAt,p.now+121);
    book.checkVote(p,order,voters[0]);
    p.snapshot.atSec=++p.now;
    assert.throws(()=>book.checkVote(p,order,voters[1]),/REBUILD/);
    assert.throws(()=>book.checkVote(p,order,voters[1]),/HALTED/);
    p.now+=250;
    p.snapshot.atSec=p.snapshot.chain.observedAtSec=p.now;
    assert.throws(()=>createOrderBook().propose(p),/REBUILD/);
  });
  test(name+' reject changed order, stale evidence, overlap, wrong round, role or target',()=>{
    const p=setup(settle);
    function afterFirstVote() {
      const book=createOrderBook(),order=book.propose(p);
      book.checkVote(p,order,voters[0]);
      return {book,order};
    }
    for (const change of [
      o=>o.actions.push(o.actions[0]),o=>o.expiresAt+=2592000,o=>o.actions[0].bounced=true,
      o=>o.actions[0].refs.push(0),o=>o.actions[0].payFeesSeparately=false,o=>o.actions[0].amountNano='1',
      o=>o.actions[0].to=voters[1],o=>o.actions[0].from=voters[1],o=>o.actions[0].payload.push(['uint8',0]),
      o=>o.actions[0].payload[1][1]='0',o=>o.actions[0].payload[2][1]=123,
    ]) {
      const {book,order}=afterFirstVote();
      const copy=structuredClone(order);
      change(copy);
      assert.throws(()=>book.checkVote(p,copy,voters[1]),/ORDER_CHANGED/);
    }
    for (const change of [
      q=>q.snapshot.currentRoundId++,q=>q.snapshot.controller=voters[0],q=>q.otherOpenOrders.push({}),
      q=>q.scope.multisig=voters[0],q=>q.deadlines.market=q.now,q=>q.scope.roundId++,
      q=>q.deadlines.governance++,q=>q.snapshot.atSec-=16,
    ]) {
      const {book,order}=afterFirstVote();
      const copy=structuredClone(p);
      change(copy);
      assert.throws(()=>book.checkVote(copy,order,voters[1]));
    }
    assert.throws(()=>createOrderBook().propose(p,2592000),/INVALID_DEADLINE/);
  });
}
test('READY replay rejects disputes, missing samples, pending deposits and expired observation',()=>{
  for (const change of [
    p=>p.row.status='DISPUTED',p=>p.row.status='INCOMPLETE',p=>p.snapshot.round.pendingDeposits++,
    p=>p.row.qualified_candles=0,p=>p.row.candle_hash='0x'+'0'.repeat(64),
    p=>{p.now+=604800;p.snapshot.atSec=p.now;},
    p=>{
      const e=JSON.parse(p.row.evidence_json);
      e.samples.pop();
      p.row.evidence_json=JSON.stringify(e);
      p.row.evidence_digest=p.scope.evidenceDigest=sha256Canonical(e);
    },
  ]) {
    const p=setup(true);
    change(p);
    assert.throws(()=>createOrderBook().propose(p));
  }
});

function usdtSetup(settle) {
  const p=setup(settle);
  const {contracts,policy,expected,chain,asOfSec,window,sources}=settle
    ? previewFromFixture(makeExampleFixture('active')).evidence : p.evidence;
  if (settle) {
    chain.governanceConfig.keeper=expected.keeper=p.scope.multisig;
    Object.assign(policy,p.config.policy);
  }
  const bindings=['d','e'].map(id=>({address:'0:'+id.repeat(64),fxMarket:id}));
  const config={mode:'dual-independent',network:'mainnet',...contracts,poolAddress:bindings[0].address,bindings,
    policy,expected,usdtMaster:TON_USDT_MASTER,maxDepegBps:50,minPoolUsdtMicro:'1000000000'};
  const spot={reserveA9Raw:'1000000000000000',reserveUsdtMicro:'1160000000',usdtUsdE8:'100000000'};
  const markets=bindings.map(binding=>({...binding,network:'mainnet',deployed:true,jettonMaster:config.jettonMaster,
    usdtMaster:TON_USDT_MASTER,a9Decimals:9,usdtDecimals:6,observedAtSec:p.now,fxObservedAtSec:p.now,...spot,
    hours:Array.from({length:24},(_,i)=>({...spot,endSec:window.windowStartSec+3600*(i+1)}))}));
  if (settle) {
    for (const m of markets) {
      for (const [i,row] of m.hours.entries()) row.reserveUsdtMicro=String(BigInt(sources[0].hours[i].priceUsdE8)*10000n);
      m.reserveUsdtMicro=m.hours.at(-1).reserveUsdtMicro;
    }
  }
  p.market={config,markets,chain,asOfSec,nowSec:p.now};
  p.scope.pair='A9/USDT';
  p.scope.marketDigest=reviewUsdtMarket(p.market).decision.evidenceHash;
  if (!settle) p.scope.evidenceDigest=p.scope.marketDigest;
  delete p.evidence;
  return p;
}

for (const settle of [false,true]) test('USDT '+(settle?'settle':'open')+' vote two replays market and halts on depeg',()=>{
  const p=usdtSetup(settle);
  const {markets}=p.market;
  const book=createOrderBook(),order=book.propose(p,300);
  assert.equal(order.expiresAt,p.now+300);
  book.checkVote(p,order,voters[0]);
  markets[1].usdtUsdE8='99000000';
  assert.throws(()=>book.checkVote(p,order,voters[1]),/outside reviewed band/);
  markets[1].usdtUsdE8='100000000';
  assert.throws(()=>book.checkVote(p,order,voters[1]),/HALTED/);
});
