import {checkPeriodApi} from './helpers/period-api.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ready,network,round,seller,buyer,policy,checkBusiness,issue} from './inventory-fixture.mjs';
import {signed} from './helpers/continuity.mjs';
import {seedHistory,seedNewcomers} from './helpers/period-history.mjs';
import {poolPolicy} from '../db/business/pool-policy.mjs';
import {upgradeProtectedPool,upgradeThrough17} from '../db/business/continuity-upgrade.mjs';
import {ddl} from '../src/v175/genesis-schema.mjs';
import {progress,minimum,basePools,firstPlan} from '../src/genesis-gates.mjs';
import {periodCheckout} from '../src/period-checkout.mjs';
import {encodeTextCommentBoc} from '../src/vendor/v15-tx.js';
const rows=(bound,t1,t5=80)=>Object.entries(basePools).map(([pool_key,max_supply],i)=>{
 const n=[bound,t1,50000,10000,800,t5][i];
 return {batch_id:'batch_1',seq:1,pool_key,max_supply,tier:pool_key.slice(0,2),tradable:+!!i,
  actual:n,minted_count:n,held:0,free:max_supply-n};
});
test('three independent integer gates include a one-basis-point safety margin',()=>{
 assert.deepEqual(minimum,{all:1088841,count:288741,face:272034000});
 assert.equal(progress(rows(800100,227861)).triple,true);
 for(const a of [rows(800099,227861),rows(800101,227860),rows(800100,260339,16)]){
  const p=progress(a);assert(p.metrics.every(m=>m.over80));assert(!p.triple);
 }
 assert.equal(progress(rows(800100,260340,16)).triple,true);
 assert.equal(progress(rows(800100,260000,16)).facePass,false);
 assert.equal(progress(rows(800000,227824)).allPass,false);
 assert.equal(progress(rows(800000,227824)).countPass,false);
});
test('held inventory, other periods and broken counters cannot unlock genesis',()=>{
 const a=rows(800080,227861);a[0].held=20;a[0].free-=20;
 const p=progress([...a,...a.map(r=>({...r,batch_id:'batch_2'}))]);
 assert.equal(p.all,1088821);assert.equal(p.triple,false);
 a[0].minted_count+=20;assert(!progress(a).consistent);
 assert(!progress(a.slice(1)).triple);
});
test('planning data and sales do not stand in for genuine issuance and claims',()=>{
 const c={cards:800000,claims:40000,wallets:40000,assigned:40000,malformed:0};
 const g=progress(rows(800000,230000));
 const plan=(v,r)=>firstPlan(g,v,[{paid:40000,invited:14000,cents:30000000}],r,false);
 assert.equal(plan(c,10).state,'REQUIRES_APPROVAL');
 assert.equal(plan(c,10).coverageBps,3500);
 assert.equal(plan({...c,assigned:39999,wallets:39999},10).state,'REVIEW');
 assert.equal(plan(c,11).state,'CLOSED');
 assert.equal(plan({...c,claims:39999},10).state,'REVIEW');
});
async function setup(t,through=18){
 const db=await ready(t,1);db.exec('UPDATE p0_season SET accepting=0');
 await (through===17?upgradeThrough17:upgradeProtectedPool)(db,network);return db;
}
test('0017 interrupted upgrade leaves previous ledger intact and 0018 is idempotent',async t=>{
 const db=await setup(t,17);
 await assert.rejects(async()=>db.batch([...Object.values(ddl).map(sql=>db.prepare(sql)),db.prepare('INSERT INTO p3_guard VALUES(0)')]));
 assert.equal(await db.prepare("SELECT 1 FROM sqlite_master WHERE name='g18_approvals'").first(),null);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
 assert.equal(await upgradeProtectedPool(db,network),true);
 assert.equal(await upgradeProtectedPool(db,network),false);
});
test('general approval never removes the T4/T5 round caps and publication is compulsory',async t=>{
 const db=await setup(t);
 const r=await signed(db,{...policy,...await poolPolicy('LEGACY_ONLY')});
 for(const key of ['independent','legacyDropsOnly','evidence','digest','revoked']){
  const saved=r.ledger.rareReview[key];r.ledger.rareReview[key]=null;
  await assert.rejects(r.apply(),/RARE_CLEARANCE/);r.ledger.rareReview[key]=saved;
 }
 r.ledger.publicationFinal=false;await assert.rejects(r.apply(),/SCOPE_EVIDENCE/);
 const p={...policy,...await poolPolicy(),announced:17200};
 assert.equal(p.rare,'ORDER_ROUND');
 await (await signed(db,p)).apply();
 assert.throws(()=>db.exec("UPDATE g18_approvals SET kind='LEGACY_ONLY'"),/IMMUTABLE/);
});
const period=()=>issue('batch_cards',[70,0,0,0,0],{buyer:{T1:20,T2:0,T3:0,T4:0,T5:0},
 referral:{T1:50,T2:0,T3:0,T4:0,T5:0},first:11,last:15,ends:null,
 period:{number:2,basis:'SIX_AND_DUAL',offers:[{sku:'bronze',price:1990000000,units:10,cards:{T1:2}}]}});
test('missing or stale independent window evidence fails before issue',async t=>{
 const db=await setup(t),r=await signed(db,period());
 for(const key of ['originBasis','newbieClaimsVerified','deadline','final','noticeBeforeDeadline','thresholdAtIssue','pendingRevocation','digest']){
  const val=r.ledger.window[key];r.ledger.window[key]=null;
  await assert.rejects(r.apply(),/WINDOW_EVIDENCE/);r.ledger.window[key]=val;
 }
});
test('pure sale rejects unbound host, changed transaction, duplicate review, stale clearance, late receipt and false memo',async t=>{
 assert.throws(()=>periodCheckout(null,{}),/PERIOD_CLOSED/);
 const db=await setup(t);seedHistory(db);seedNewcomers(db);
 const r=await signed(db,period());
 r.ledger.window.deadline=200000;await assert.rejects(r.apply(),/INDEPENDENT_ROUND/);
 r.ledger.window.deadline=300000;
 r.ledger.window.round=2;await assert.rejects(r.apply(),/INDEPENDENT_ROUND/);
 r.ledger.window.round=1;await r.apply();await round(db,11);
 let bad={},revoked=false,at=200101;
 const authority={check:async a=>({...a,approved:true,revoked,independent:true,round:11,intakeReady:true,reconciliationReady:true}),
  attribution:async()=>null,inspect:async({order:o,network,recipient,reference,memo})=>({
    kind:'PAID',id:o.id,verified:true,final:true,receivedAt:o.at,sender:o.wallet,
    recipient,network,reference,amountNano:String(o.total),memo,digest:o.digest,exclusive:true,...bad})};
 const svc=periodCheckout(db,{network,recipient:seller,authority,now:()=>at});
 const [{digest,batch,sku}]=await svc.offers(),actor={owner:'alice',wallet:buyer};
 const reserve=(k='unique-key')=>svc.reserve(actor,{walletAddress:buyer,sku,batch,digest,qty:2},k);
 const o=await reserve();assert.deepEqual(o,await reserve());assert.equal(o.total,'4040000000');
 await assert.rejects(reserve('second-key'),/PERIOD_PENDING/);
 const intent={action:'card_period',refId:o.id,transaction:{validUntil:o.expires,
  messages:[{address:seller,amount:o.total,payload:encodeTextCommentBoc('A9_CARDS:'+o.id)}]}};
 const fake=structuredClone(intent);fake.transaction.messages[0].amount='1';
 await assert.rejects(svc.review(actor,fake),/PERIOD_REVIEW/);
 revoked=true;await assert.rejects(svc.review(actor,intent),/PERIOD_CLOSED/);revoked=false;
 assert.equal((await svc.review(actor,intent)).intentId,'a9cards:'+o.id);
 await assert.rejects(svc.review(actor,intent));
 await assert.rejects(reserve(),/ALREADY_REVIEWED/);
 at=o.expires+100;
 const pay=()=>svc.reconcile(o.id,'41'.repeat(32));
 bad={memo:'other'};await assert.rejects(pay(),/UNVERIFIED/);
 bad={sender:seller};await assert.rejects(pay(),/REVIEW_PAYMENT/);
 bad={receivedAt:o.expires+1};await assert.rejects(pay(),/REVIEW_PAYMENT/);
 revoked=true;bad={};assert.equal((await pay()).kind,'PAID');assert.equal((await pay()).kind,'PAID');
 revoked=false;
 const fromApi=await checkPeriodApi(db,authority,{batch,digest,sku},at);
 bad={kind:'CLEARED',noInbound:true,scanThrough:fromApi.expires+3600};at=fromApi.expires+3602;
 const clear=()=>svc.reconcile(fromApi.id,'42'.repeat(32));
 await assert.rejects(clear(),/SCAN_REQUIRED/);
 bad.scanThrough++;assert.equal((await clear()).kind,'CLEARED');
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});
