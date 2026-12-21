import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';
import { runCronStage } from '../src/cron-coordinator.mjs';
import { runAdminAlertSentinel } from '../src/cf-worker.mjs';
import { oracleConfig, runRoundOracle } from '../src/v175/round-oracle.mjs';
import { verifiedSettlementTxHash } from '../src/v175/settlement-receipt.mjs';
import { reviewSettlement } from '../../operations/settle-round.mjs';
import { EXAMPLE_POLICY } from '../../operations/lib/open-round-example.mjs';
import { buildObservationFromSources, sha256Canonical } from '../../operations/lib/market-oracle.mjs';
import { createApiRouter } from '../src/api.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { decodeMessage } from '../src/v175/codec.mjs';
import { V175_CODE } from '../src/v175/constants.mjs';

const rc='0:'+'ab'.repeat(32), signer='0:'+'cd'.repeat(32), other='0:'+'ef'.repeat(32);
const close=1800000011, end=close+43200, now=end+60;
function setup({network='testnet',controller=rc,db=createSqliteD1(['../../migrations/0050_v175_round_oracle.sql']),score=8}={}) {
  const cfg={network,controller,roundIds:[1],policy:structuredClone(EXAMPLE_POLICY),
    sources:['alpha','beta'].map(id=>({id,url:'https://'+id+'.invalid/hours'}))};
  const env={A9_ROUND_ORACLE_ENABLED:'1',A9_PROTOCOL_VERSION:'v17.5',A9_NETWORK:network,A9_ROUND_CONTROLLER_ADDRESS:controller};
  const round={roundId:1,status:1,stakeOpenAt:close-86400,stakeCloseAt:close,settledAt:0,targetPriceUsdE8:'174000',
    twap24hUsdE8:'116000',totalStakeRaw:'1000000000000',earlyStakeRaw:'1000000000000',rewardBudgetRaw:'5000000000',
    qualifiedCandles:0,candleHash:'0x'+'0'.repeat(64),immediateBps:0,vestingSeconds:1209600,earlyWindowSeconds:21600,
    lockedTotalRaw:'0',stakeCount:1,pendingDeposits:0};
  const storage={getRound:id=>id===1?round:null,timing:{...cfg.policy.timing},keeper:signer,roundOpener:signer};
  const snapshot={controller,network,protocolVersion:'v17.5',codeHash:V175_CODE.roundController,codeVerified:true,
    protocolState:{currentRoundId:1},controllerStorage:storage,syncedAt:now*1000};
  const calls=[];
  const hours=Array.from({length:12},(_,i)=>({endSec:close+3600*(i+1),priceUsdE8:i<score?'174000':'173999'}));
  const inputs={alpha:structuredClone(hours),beta:structuredClone(hours)};
  const tc={testnet:network==='testnet',_verifiedPaymentHead:async()=>105,_requestV3:async()=>({transactions:[]})};
  const tick=async(at=now,mutate=()=>{},stageDb=db)=>{
    snapshot.syncedAt=at*1000;
    env.A9_ROUND_ORACLE_CONFIG=JSON.stringify(cfg);
    return runRoundOracle({env,db:stageDb,snapshot,tc,nowSec:at,fetchImpl:async(url,opt)=>{
      const u=new URL(url), id=u.hostname.split('.')[0];
      assert.equal(opt.redirect,'error');
      assert.equal(opt.method,'GET');
      calls.push(id);
      const p={network,controller,roundId:1,sourceId:id,generatedAtSec:at,
        hours:inputs[id].filter(h=>h.endSec<=Number(u.searchParams.get('endSec')))};
      mutate(p);
      return Response.json(p);
    }});
  };
  const row=()=>db.prepare('SELECT * FROM v175_round_settlement_evidence WHERE network=? AND round_controller=? AND round_id=1').bind(network,controller).first();
  const proposal=async opts=>{
    const r=await row();
    return reviewSettlement({config:cfg,row:r,roundId:1,approve:r.evidence_digest,nowSec:now,
      snapshot:{...snapshot,currentRoundId:1,round,keeper:signer,roundOpener:signer,timing:storage.timing},...opts});
  };
  const item={round,roundId:1,controller,protocolVersion:'v17.5',chainFetchedAt:now};
  return {db,cfg,env,round,storage,snapshot,inputs,calls,tc,tick,row,proposal,item};
}
const sampleCount=async db=>(await db.prepare('SELECT COUNT(*) AS n FROM v175_round_price_samples').first()).n;

test('C01 default off and excluded rounds do not touch D1 or external sources',async()=>{
  const s=setup({db:null});
  delete s.env.A9_ROUND_ORACLE_ENABLED;
  assert.equal((await s.tick()).skipped,true);
  s.env.A9_ROUND_ORACLE_ENABLED='1';
  s.cfg.roundIds=[2];
  assert.deepEqual((await s.tick()).rounds,[]);
  assert.equal(s.calls.length,0);
});
test('C02 reject wrong network, unverified controller and accelerated policy before I/O',async()=>{
  for (const bad of [s=>s.env.A9_NETWORK='mainnet',s=>s.snapshot.codeVerified=false,s=>s.cfg.controller=other,
    s=>s.storage.timing.observationSeconds=180,s=>s.cfg.policy.timing.stakeDurationSeconds=300]) {
    const s=setup(); bad(s);
    await assert.rejects(s.tick());
    assert.equal(s.calls.length,0);
  }
});
test('C03 source independence, HTTPS and explicit policy are mandatory',()=>{
  for (const bad of [c=>c.sources.pop(), c=>c.sources[1].id='alpha', c=>c.sources[1].url=c.sources[0].url,
    c=>c.sources[0].url='http://alpha.invalid',c=>delete c.policy.sources.maxSourceGapBps]) {
    const {cfg}=setup(); bad(cfg);
    assert.throws(()=>oracleConfig(cfg));
  }
});
test('C04 close-anchored hourly buckets, including non-hour aligned stake close',async()=>{
  const s=setup();
  await s.tick(close+3599);
  assert.equal(s.calls.length,0);
  await s.tick(close+3600);
  assert.equal(await sampleCount(s.db),2);
  assert.equal((await s.row()).status,'COLLECTING');
  await s.tick(end-1);
  assert.equal(await sampleCount(s.db),22);
  assert.equal((await s.row()).qualified_candles,null);
});
test('C05 duplicate ticks keep original timestamps, row count and canonical digest',async()=>{
  const s=setup();
  await s.tick();
  const a=await s.row();
  assert.equal(a.status,'READY');
  await s.tick(now+60);
  assert.equal(await sampleCount(s.db),24);
  assert.deepEqual(await s.row(),a);
});
test('C06 network and controller are independent namespaces for the same round number',async()=>{
  const a=setup(),b=setup({db:a.db,network:'mainnet'}),c=setup({db:a.db,controller:other});
  for (const s of [a,b,c]) await s.tick();
  assert.equal(await sampleCount(a.db),72);
  assert.equal(new Set((await Promise.all([a.row(),b.row(),c.row()])).map(r=>r.evidence_digest)).size,3);
});
test('C07 one provider fails, missing samples are backfilled without a failing score',async()=>{
  const s=setup();
  await s.tick(now,p=>{if(p.sourceId==='beta') throw Error('transport');});
  const row=await s.row();
  assert.equal(row.status,'INCOMPLETE');
  assert.equal(row.qualified_candles,null);
  assert.equal(row.candle_hash,null);
  await assert.rejects(s.proposal());
  await s.tick(now+60);
  assert.equal((await s.row()).status,'READY');
});
test('C08 reject stale, future, wrong-scope, duplicated and malformed quotes',async()=>{
  for (const bad of [p=>p.generatedAtSec-=121,p=>p.generatedAtSec++,p=>p.roundId++,p=>p.network='mainnet',
    p=>p.controller=other,p=>p.hours[1]=p.hours[0],p=>p.hours[0].endSec++,p=>p.hours[0].priceUsdE8='0',
    p=>p.hours[0].priceUsdE8=123,p=>p.hours[0].priceUsdE8='9'.repeat(40)]) {
    const s=setup();
    await s.tick(now,bad);
    assert.equal(await sampleCount(s.db),0);
    assert.equal((await s.row()).qualified_candles,null);
  }
});
test('C09 threshold disagreement and excessive cross-source gap both halt review',async()=>{
  for(const price of ['173999','181000']) {
    const s=setup(); s.inputs.beta[0].priceUsdE8=price;
    await s.tick();
    const r=await s.row();
    assert.equal(r.status,'DISPUTED');
    assert.equal(r.candle_hash,null);
    await assert.rejects(s.proposal());
  }
});
test('C10 feed correction is append-only, sticky and blocks an earlier ready record',async()=>{
  const s=setup();
  await s.tick();
  s.inputs.alpha[0].priceUsdE8='174001';
  await s.tick(now+60);
  assert.equal(await sampleCount(s.db),25);
  assert.equal((await s.row()).status,'DISPUTED');
  s.inputs.alpha[0].priceUsdE8='174000';
  await s.tick(now+120);
  assert.equal((await s.row()).status,'DISPUTED');
});
test('C11 pending deposits block signing until confirmed, empty stake stays blocked',async()=>{
  const s=setup(); s.round.pendingDeposits=1;
  await s.tick();
  assert.equal((await s.row()).reason,'PENDING_DEPOSITS');
  s.round.pendingDeposits=0;
  await s.tick(now+60);
  assert.equal((await s.row()).status,'READY');
  const empty=setup(); empty.round.totalStakeRaw='0';empty.round.earlyStakeRaw='0';
  await empty.tick();
  assert.equal((await empty.row()).status,'BLOCKED');
});
test('C12 8/12 at the target passes, 7/12 fails only with complete data, exact D-04 hash parity',async()=>{
  for (const score of [0,7,8,12]) {
    const s=setup({score});
    await s.tick();
    const r=await s.row();
    const expected=buildObservationFromSources({round:s.round,roundId:1,policy:s.cfg.policy,
      sources:Object.entries(s.inputs).map(([id,hours])=>({id,hours}))});
    assert.equal(r.status,'READY');
    assert.equal(r.candle_hash,expected.candleHash);
    assert.equal(r.qualified_candles,score);
    assert.equal((await s.proposal({approve:undefined})).observation.passed,score>=8);
  }
});
test('C13 offline review returns no signed data, an explicit digest produces a canonical unsigned payload',async()=>{
  const s=setup(); await s.tick();
  const preview=await s.proposal({approve:undefined});
  assert.equal(preview.authorized,false);
  assert.equal(preview.unsigned,undefined);
  const result=await s.proposal();
  const {fields}=decodeMessage(result.unsigned.bodyBocBase64,{expectedName:'SettleRound'});
  assert.equal(fields.roundId,1n);
  assert.equal(fields.qualifiedCandles,8n);
  assert.equal(fields.candleHash,BigInt(preview.observation.candleHash));
  assert.equal(result.unsigned.destination,rc);
  assert.equal(result.unsigned.amountNano,'350000000');
  await assert.rejects(s.proposal({approve:'invalid'}));
  await assert.rejects(s.proposal({nowSec:now+16}));
});
test('C14 digest replay rejects changed scores, config drift and a changed snapshot',async()=>{
  const s=setup();await s.tick();
  const row=await s.row(),e=JSON.parse(row.evidence_json);
  e.observation.qualifiedCandles=1;
  await assert.rejects(s.proposal({row:{...row,evidence_json:JSON.stringify(e),evidence_digest:sha256Canonical(e),qualified_candles:1},approve:undefined}));
  s.round.pendingDeposits=2;
  await assert.rejects(s.proposal());
  s.cfg.sources.reverse();
  await assert.rejects(s.proposal({approve:undefined}));
});
async function settled(score=8) {
  const s=setup({score}); await s.tick();
  const p=await s.proposal();
  Object.assign(s.round,{status:score>=8?2:3,qualifiedCandles:score,candleHash:p.observation.candleHash,settledAt:now+1});
  const fields=[[0x52540102,32],[1,32],[s.round.status,8],[score,8],[s.round.candleHash,256],
    [s.round.totalStakeRaw,128],[s.round.rewardBudgetRaw,128],[0,128],[0,128],[0,128]];
  const body=await serializeBoc(cellFromBits(fields.map(([n,len])=>BigInt(n).toString(2).padStart(len,'0')).join('')));
  const tx={account:rc,hash:'ab'.repeat(32),mc_block_seqno:100,now:now+1,
    description:{aborted:false,compute_ph:{success:true,exit_code:0},action:{success:true,result_code:0}},
    in_msg:{source:signer,destination:rc,bounced:false,value:'350000000',message_content:{body:p.unsigned.bodyBocBase64}},
    out_msgs:[{source:rc,destination:null,message_content:{body}}]};
  const transactions=[tx];
  s.tc._requestV3=async path=>{assert.ok(path.startsWith('/transactions?'));return {transactions};};
  return {...s,tx,transactions};
}
test('C15 receipt requires finality, controller, sender, correct message, successful action and a unique event',async()=>{
  const s=await settled();
  for (const bad of [t=>t.account=other,t=>t.mc_block_seqno=106,t=>t.description.aborted=true,
    t=>t.description.compute_ph.exit_code=2,t=>t.description.action.success=false,t=>t.in_msg.source=other,
    t=>t.in_msg.destination=other,t=>t.in_msg.bounced=true,t=>t.in_msg.value='349999999',t=>t.in_msg.message_content.body='bad',
    t=>t.out_msgs[0].source=other,t=>t.out_msgs=[],t=>t.out_msgs.push(t.out_msgs[0]),t=>t.now++]) {
    const changed=structuredClone(s.tx);bad(changed);s.transactions[0]=changed;
    await s.tick(now+15);
    assert.equal((await s.row()).settlement_tx_hash,null);
  }
  s.transactions.splice(0,1,s.tx,s.tx);
  await s.tick(now+20);
  assert.equal((await s.row()).settlement_tx_hash,null);
});
test('C16 both legitimate outcomes reconcile once after an indexer delay and remain immutable',async()=>{
  for (const score of [7,8]) {
    const s=await settled(score);
    s.tc._verifiedPaymentHead=async()=>null;
    assert.equal((await s.tick(now+10)).rounds[0].status,'RECEIPT_PENDING');
    s.tc._verifiedPaymentHead=async()=>105;
    await s.tick(now+70);
    const row=await s.row();
    assert.equal(row.status,'VERIFIED');
    assert.equal(row.settlement_tx_hash,s.tx.hash);
    assert.equal(await verifiedSettlementTxHash(s.db,s.env,s.item),'0x'+s.tx.hash);
    await s.tick(now+130);
    assert.deepEqual(await s.row(),row);
  }
});
test('C17 round detail attaches a verified hash, stale or mismatched evidence never becomes a link',async()=>{
  const s=await settled();await s.tick(now+10);
  const stateStore={getRound:()=>s.item,getTiming:()=>s.storage.timing,getProtocolState:()=>({currentRoundId:1})};
  const api=createApiRouter({env:s.env,stateStore,settlementReader:item=>verifiedSettlementTxHash(s.db,s.env,item)});
  const detail=async()=>{const res=await api({method:'GET',pathname:'/api/rounds/1',nowSec:now+15});
    assert.equal(res.status,200);return res.body.data.settlementTxHash;};
  assert.equal(await detail(),'0x'+s.tx.hash);
  stateStore.isRoundReadDegraded=()=>true;
  assert.equal(await detail(),null);
  stateStore.isRoundReadDegraded=()=>false;
  assert.equal(await verifiedSettlementTxHash(s.db,{...s.env,A9_NETWORK:'mainnet'},s.item),null);
  s.round.candleHash='0x'+'01'.repeat(32);
  assert.equal(await detail(),null);
});
test('C18 missing migration and source outage remain isolated, no invented result for a settled round',async()=>{
  const a=setup({db:createSqliteD1()});
  assert.equal((await a.tick()).rounds[0].status,'UNAVAILABLE');
  assert.equal(await verifiedSettlementTxHash(a.db,a.env,a.item),null);
  const b=setup();
  await b.tick(now,()=>{throw Error('offline');});
  assert.equal((await b.row()).status,'INCOMPLETE');
  b.round.status=3;
  assert.equal((await b.tick(now+60)).rounds[0].status,'MISSING_EVIDENCE');
  assert.equal((await b.row()).qualified_candles,null);
  assert.equal(await verifiedSettlementTxHash(b.db,b.env,b.item),null);
});

test('Cron fences D1 batches and the receipt alarm recovers only on VERIFIED', async()=>{
  const s=setup({db:createSqliteD1(FRESH_SCHEMA)});
  const stage=await runCronStage({db:s.db,stage:'round_oracle',run:ctx=>s.tick(now,undefined,ctx.db)});
  assert.equal(stage.status,'OK');
  assert.equal(stage.detail.rounds[0].status,'READY');
  const messages=[];
  const sent=async (status,t)=>runAdminAlertSentinel({db:s.db,env:{...s.env,A9_ADMIN_ALERT_TG_ID:'test'},
    broadcaster:{async sendAdminAlert({text}){if(text.includes('第 #1 轮')) messages.push(text);return {sent:true};}},
    syncedRounds:[s.item],oracleRounds:[{roundId:1,status}],nowSec:t});
  await sent('INCOMPLETE',now);
  assert.match(messages[0],/暂停结算/);
  assert.doesNotMatch(messages.join(' '),/扫码|提交多签/);
  await sent('READY',now+60);
  assert.match(messages.join(' '),/离线复算/);
  messages.length=0;
  s.round.status=2;
  await sent('RECEIPT_PENDING',now+7200);
  await sent('RECEIPT_PENDING',now+7260);
  assert.equal(messages.length,1);
  assert.match(messages[0],/勿重复提交/);
  await sent('VERIFIED',now+7320);
  assert.match(messages.join(' '),/回执已核验/);
});
