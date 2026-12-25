// Synthetic isolation benchmark. This measures shadow-audit CPU/D1-local work only.
// It is not a user-facing latency or real remote-D1 measurement.
import {writeFileSync,mkdirSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import test from 'node:test';
import {isolatedCheckout} from './helpers/checkout-worker.mjs';
import {upgrade,shadowFinalAudit} from '../db/drafts/direct-upgrade.mjs';
await test('synthetic shadow performance sample', async t=>{
const a=await isolatedCheckout(t);
await upgrade(a.DB);
await a.DB.prepare('UPDATE direct_control SET enabled=1,epoch=1').run();
const samples=[];
for(let i=0;i<120;i++){
  const start=performance.now();
  await shadowFinalAudit(a.DB,{maxLedgerRows:1000,maxRows:64,maxBatch:64,deadlineMs:5000});
  samples.push(Number((performance.now()-start).toFixed(3)));
}
const sorted=[...samples].sort((a,b)=>a-b);
const percentile=p=>sorted[Math.min(sorted.length-1,Math.ceil(p*sorted.length)-1)];
const report={kind:'isolated-shadow-audit',sampleCount:samples.length,unit:'ms',p50:percentile(.5),p95:percentile(.95),p99:percentile(.99),min:sorted[0],max:sorted.at(-1),conditions:{database:'local SQLite via Worker fixture',remoteD1:false,chain:false,wallet:false,ios:false},samples};
mkdirSync('output/evidence',{recursive:true});
writeFileSync('output/evidence/shadow-performance-120.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
});
