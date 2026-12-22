import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {releaseBlockers} from '../release-health.mjs';

function snapshot() {
  const ts = Date.now();
  const checks = {network:'mainnet',protocolVersion:'v17.5',ready:true,ok:true,reasons:[],
    db:{bound:true,ok:true},chain:{dataAvailable:true},alertsConfigured:true,webhookConfigured:true,
    alertDeliveryDegraded:false,refundReserveStatus:'OK',payouts:{degraded:false,pending:1,failed:0,ambiguous:0},
    runner:{required:true,status:'READY',maxAgeSec:120},runnerHeartbeats:[{role:'payout_daemon',
      network:'mainnet',runnerId:'a9-v175-prod-runner',lastSeenAt:Math.floor(ts/1000),meta:{status:'ok',executeLive:true}}]};
  return {ts,ok:true,data:{status:'ok',ready:true,checks}};
}
for (const [name,change,reason] of [
  ['healthy',()=>{},''],
  ['missing',c=>c.runnerHeartbeats.pop(),'RUNNER'],
  ['double LIVE',c=>c.runnerHeartbeats.push({...c.runnerHeartbeats[0],runnerId:'other'}),'RUNNER'],
  ['shortfall',c=>c.refundReserveStatus='SHORTFALL','REFUND'],
  ['stuck',c=>c.alertDeliveryDegraded=true,'ALERTS']
]) test('release CLI '+name,()=>{
  const input=snapshot();
  change(input.data.checks);
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../release-health.mjs',import.meta.url)),'--stdin'],
    {input:JSON.stringify(input),encoding:'utf8'});
  assert.equal(result.status,reason?1:0);
  assert.equal(result.stdout.trim(),reason?'BLOCK '+reason:'PASS release health');
});
test('malformed, wrong chain, stale and optimistic summaries fail closed',()=>{
  for (const edit of [c=>c.ready='true',c=>c.reasons={},c=>c.reasons.push('WAIT'),c=>c.network='testnet',
    c=>c.protocolVersion='v17',c=>c.payouts.failed=1,c=>c.payouts.degraded=true,c=>c.payouts.ambiguous=null,
    c=>c.alertsConfigured=false,c=>c.runnerHeartbeats={},c=>c.runnerHeartbeats[0].meta.executeLive='true',
    c=>c.runnerHeartbeats[0].lastSeenAt-=121,c=>c.runnerHeartbeats[0].lastSeenAt+=30,c=>c.publicReady=false]){
    const b=snapshot();edit(b.data.checks);assert.ok(releaseBlockers(b,b.ts).length);
  }
  const b=snapshot();
  for(const x of [null,{}, {...b,ts:b.ts-31000},{...b,stale:true}])assert.ok(releaseBlockers(x).length);
});
