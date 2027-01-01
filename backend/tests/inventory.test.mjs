import {D1QuestCardEngine} from '../src/d1-quest-card-store.mjs';
import {upgradeOperating} from '../db/business/operating.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {base,setup,current,old,network,seller,buyer,secondBuyer,upgradeRealm,checkBusiness,policy,issue,proposal,trust,enact,ready} from './inventory-fixture.mjs';
import {upgradeInventory,vector} from '../db/business/inventory-upgrade.mjs';
import {importDecision} from '../db/business/inventory-governance.mjs';
const one=(db,s,...args)=>db.prepare(s).bind(...args).first();
const audit=async db=>{assert.deepEqual((await db.prepare('SELECT * FROM inv_audit').all()).results,[]);assert.deepEqual(await checkBusiness(db,network,true),[])};
for(const [k,pack] of current.entries())test('round 1: seal, hide, mint and replay '+pack.skuId,async t=>{
 const db=await ready(t);
 const user=setup(db,()=>.9999);
 const order=await user.buy(pack.skuId,1,'test-order-'+k);
 await audit(db);
 await user.pay(order);
 assert.equal((await user.vault())[0].reward,null);
 await audit(db);
 await user.deliver(order.orderId,1,pack.blindRewards.at(-1));
 await audit(db);
});

import {pressure,round} from './inventory-fixture.mjs';
const hold=(db,tier='T5')=>one(db,"SELECT sum(free) free,sum(held) held,sum(minted_count) minted FROM inv_balance WHERE pool_key=?",tier+'_TRADABLE');
const id=i=>'0:'+i.toString(16).padStart(2,'0').repeat(32);
test('013→014→015 history, paused fulfillment beyond 53 and repeat migration',async t=>{
 const db=await base(t,1);
 db.exec('UPDATE p0_season SET accepting=1');
 const u=setup(db,()=>.9995,'v10'),p=old[1];
 const o=await u.buy(p.skuId,1,'v10-sealed');
 await u.pay(o);
 const snapshot=()=>db.prepare('SELECT * FROM presale_box_items').all(),before=await snapshot();
 db.exec('UPDATE p0_season SET accepting=0');await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 await assert.rejects(upgradeInventory(db,network),/NOT_STOPPED/);
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradeInventory(db,network);
 assert.equal(await upgradeInventory(db,network),false);
 assert.deepEqual(await snapshot(),before);
 await enact(db,policy);await enact(db,issue('batch_2',[0,10,5,2,0]));await enact(db,issue('batch_3',[0,0,0,0,1]));
 await round(db,54);
 await assert.rejects(u.buy(p.skuId,1,'paused-order'));
 await u.deliver(o.orderId,1,p.blindRewards.at(-1));await audit(db);
 assert.equal((await one(db,"SELECT batch_id FROM inv_origins WHERE pool_key='T5_TRADABLE'")).batch_id,'batch_1');
 await assert.rejects(upgradeRealm(db,network),/NOT_STOPPED/);
 assert.throws(()=>db.exec("DELETE FROM inv_issues WHERE batch_id='batch_3'"),/IMMUTABLE/);
});
test('governance: unauthorized, missing proof, duplicate, future, notice, channel cap, changed schema',async t=>{
 const db=await ready(t),newBatch=issue('batch_extra',[0,3,0,0,0]);
 const doc=await proposal(db,newBatch);
 for(const bad of [{},{...trust,verify:async()=>({})},{...trust,verify:async a=>({...await trust.verify(a),verifiedOwners:['a','a']})}]){
  await assert.rejects(importDecision(db,doc,'anchor',bad),/NOT_AUTHORIZED/);
 }
 for(const change of [{announced:199000},{effective:200001},{face:{}}])await assert.rejects(importDecision(db,{...doc,...change},'anchor',trust));
 db.localInventoryLab=false;await assert.rejects(importDecision(db,doc,'anchor',trust),/GOVERNANCE_REQUIRED/);db.localInventoryLab=true;
 assert.equal(await importDecision(db,doc,'anchor',trust),true);
 assert.equal(await importDecision(db,doc,'anchor',trust),false);
 await assert.rejects(importDecision(db,{...doc,batch:'batch_y'},'anchor',trust),/REPLAY/);
 await assert.rejects(enact(db,{...policy,base:200000001}),/BUDGET/);
 await assert.rejects(enact(db,{...policy,bonus:48000001}),/BUDGET/);
 await assert.rejects(enact(db,{...policy,quotas:[['CHEST_REFERRAL','T3',10001]]}));
 assert.equal((await hold(db,'T2')).free,50003);
 assert.throws(()=>db.exec("UPDATE quest_card_batch_caps SET max_supply=500000"),/IMMUTABLE/);
 db.exec('DROP TRIGGER inv_consume');
 assert.deepEqual(await checkBusiness(db,network,true),['BUSINESS_SCHEMA']);
});
test('two later issues, cross-batch T2 T3 T4 T5 in same order, ten boxes, out-of-order mint',async t=>{
 const db=await ready(t,2);
 await pressure(db,{T2:3,T3:3,T4:1,T5:1});
 const u=setup(db,()=>.9999),p=current[3];
 const buy=()=>u.buy(p.skuId,10,'test-ten');
 await assert.rejects(buy(),{code:'CARD_SUPPLY_EXHAUSTED'});
 await enact(db,issue('batch_2',[0,49,98,12,0],{last:2}));
 await assert.rejects(buy(),{code:'CARD_SUPPLY_EXHAUSTED'});
 await enact(db,issue('batch_3',[0,48,99,7,9]));
 const o=await buy();await audit(db);
 assert.equal((await hold(db)).free,0);
 await u.pay(o);await round(db,53);await audit(db);
 assert.equal((await hold(db)).free,0);
 await assert.rejects(setup(db,()=>0,'v11',secondBuyer).buy(current[1].skuId,1,'last-t5-busy'),{code:'CARD_SUPPLY_EXHAUSTED'});
 db.exec('UPDATE p0_season SET accepting=0');
 for(const i of [10,2,1,8,5,7,4,3,9,6])await u.deliver(o.orderId,i,p.blindRewards.at(-1));
 assert.deepEqual(await one(db,"SELECT count(*) n,count(DISTINCT batch_id) batches FROM inv_origins"),{n:330,batches:3});
 assert.deepEqual(await one(db,"SELECT count(*) n FROM inv_origins WHERE batch_id='batch_3' AND pool_key='T5_TRADABLE'"),{n:9});
 await audit(db);
});
test('T2 exhausted, later lots continue all four; T4 only restricts upper two',async t=>{
 const db=await ready(t,10);
 await pressure(db,{T2:0,T4:0});
 const u=setup(db,()=>0);
 await assert.rejects(u.buy(current[0].skuId,1,'t2-blocked'),{code:'CARD_SUPPLY_EXHAUSTED'});
 await enact(db,issue('batch_two',[0,5,0,0,0]));
 await enact(db,issue('batch_three',[0,300,50,0,0]));
 for(const [i,p] of current.entries()){
  if(i===2){
   await assert.rejects(u.buy(p.skuId,1,'t4-blocked'),{code:'CARD_SUPPLY_EXHAUSTED'});
   await enact(db,issue('batch_four',[0,0,0,30,0]));
  }
  const o=await u.buy(p.skuId,1,'continue-'+i);
  await u.pay(o,'a'+i);await u.deliver(o.orderId,1,p.blindRewards[0]);
 }
 await audit(db);
});
test('32 buyers, last T5, account limit, ordinary cancellation, no release until complete scan + grace',async t=>{
 const db=await ready(t);
 await pressure(db,{T5:1});
 const users=Array.from({length:32},(_,i)=>setup(db,()=>0,'v11',id(i+60)));
 const outcomes=await Promise.allSettled(users.map((u,i)=>u.buy(current[3].skuId,1,'last-card-'+i)));
 const winners=outcomes.filter(x=>x.status==='fulfilled');
 assert.equal(winners.length,1);
 const user=users[outcomes.indexOf(winners[0])],o=winners[0].value;
 assert.equal((await hold(db)).free,0);
 await assert.rejects(user.buy(current[1].skuId,1,'duplicate-pending'),{code:'PENDING_ORDER_LIMIT'});
 const deadline=(await one(db,'SELECT deadline FROM inv_admissions')).deadline;
 await user.sales.cancelUnpaidOrder(o.walletAddress,o.orderId,200110);
 await assert.rejects(user.sales.cancelUnpaidOrder(o.walletAddress,o.orderId,200111));
 const scan=scanThroughSec=>user.runner.releaseExpiredOrRefundedReservations(deadline+4000,{scanThroughSec});
 await scan(0);await scan(deadline+3600);
 assert.equal((await hold(db)).free,0);
 await scan(deadline+3601);await scan(deadline+3601);
 assert.equal((await hold(db)).free,1);await audit(db);
});
test('interrupted settlement rolls back draw, confirmed intent retained, replay idempotent',async t=>{
 const db=await ready(t);await pressure(db,{T5:1});
 const u=setup(db,()=>0),p=current[1],o=await u.buy(p.skuId,1,'paid-unknown');
 const tx={txHash:'af'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:o.payTonNano,memo:o.memo};
 await u.runner.ingestInbound(tx,200101);await u.runner.ingestInbound(tx,200102);
 db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON inv_slots BEGIN SELECT RAISE(ABORT,'TEST_FAILURE');END");
 await assert.rejects(u.runner.queueConfirmedPayouts(200103));
 assert.equal((await hold(db)).free,0);assert.equal((await one(db,'SELECT count(*) n FROM presale_box_items')).n,0);
 db.exec('DROP TRIGGER interrupt');
 const fresh=setup(db,()=>assert.fail('must not reroll'));
 assert.equal(await fresh.runner.queueConfirmedPayouts(200104),1);
 assert.equal(await fresh.runner.queueConfirmedPayouts(200105),0);
 assert.equal((await hold(db)).free,1);await audit(db);
 assert.throws(()=>db.exec("UPDATE presale_box_items SET reward_id=1"),/IMMUTABLE/);
});
test('53 real D1 rounds, 212 sales, late openings after round 53',async t=>{
 const db=await ready(t),u=setup(db,()=>0),stored=[];
 for(let r=1;r<=53;r++){
  if(r>1)await round(db,r);
  if([3,9,35].includes(r))await enact(db,issue('batch_'+r,[0,r*4,200,0,0]));
  for(const [i,p] of current.entries()){
   const o=await u.buy(p.skuId,1,'continuous-'+r+'-'+i);
   await u.pay(o,((r-1)*4+i+1).toString(16).padStart(2,'0'));
   stored.push([o.orderId,p.blindRewards[0]]);
  }
 }
 await audit(db);await round(db,54);
 await assert.rejects(u.buy(current[0].skuId,1,'outside-season'));
 for(const [order,reward] of stored.slice(0,8).reverse())await u.deliver(order,1,reward);
 assert.equal((await one(db,'SELECT count(*) n FROM presale_box_items WHERE opening_id IS NULL')).n,204);
 await audit(db);
});
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
for (const channel of ['direct','web','mini'])test('Inventory Worker and isolated signing review '+channel,async t=>{
 const api=await guardedCheckout(t,channel==='direct',false,true,{chestRewardVersion:'blind-box-v3'});
 const {DB,env,wallet}=api;
 await DB.prepare('UPDATE runner_leases SET lease_until=0').run();
 await DB.prepare('UPDATE direct_control SET enabled=0').run();
 await upgradeOperating(DB);
 await upgradeRealm(DB,network);
 await upgradeInventory(DB,network);
 await importDecision(DB,await proposal(DB,policy),'isolated-policy',{...trust,verify:async a=>({...await trust.verify(a),synthetic:false})});
 await DB.prepare('UPDATE direct_control SET enabled=1').run();
 await DB.prepare('UPDATE p0_season SET accepting=1').run();
 await DB.prepare('UPDATE runner_leases SET lease_until=unixepoch()+600').run();
 Object.assign(env,{A9_BUSINESS_VERSION:'S53-v1',A9_REALM_EDITION:'v11',A9_ORDINARY_ORDER_GUARD:'1',A9_TELEGRAM_GRAM_CHECKOUT_APPROVED:'1'});
 const direct=channel==='direct',surface=channel==='mini'?'mini':'web';
 const origin=surface==='web'?'https://a9.lat':'https://app.a9.lat';
 const client=privateClient({surface,origin,request:api.transport(origin)});
 t.after(()=>client.clear());
 await client.login(api.connect(origin));
 const post=(skuId,key)=>client.post('/api/presale/'+(direct?'direct-intent':'intent'),
   {walletAddress:wallet,skuId,openMode:'INSTANT',quantity:1},key);
 const sku=current[3].skuId;
 await assert.rejects(post(sku,'missing-capability'),{code:'PAYOUT_RUNNER_OFFLINE'});
 assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
 const enable=()=>DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.realmRewardsV11',json('true'))").run();
 await enable();
 await assert.rejects(post(old[3].skuId,'old-rejected'),{code:'UNKNOWN_SKU'});
 const order=await post(sku,'v11-checkout');
 assert.equal(order.skuId,sku);assert.equal(order.payTonNano,'100050000000');
 assert.equal((await post(sku,'v11-checkout')).orderId,order.orderId);
 const review=()=>client.post('/api/wallet/signing-review',
   {action:'presale',queryId:'0',refId:order.orderId,...(direct?{startProof:order.startProof}:{}),
     transaction:buildV15PresaleTx({payTo:direct?friendlyWallet(order.payTo):order.payTo,
     tonNano:order.payTonNano,memo:order.memo,network,expiresAt:order.expiresAt})});
 await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.realmRewardsV11')").run();
 await assert.rejects(review(),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
 await enable();
 await review();
 assert.deepEqual(await checkBusiness(DB,network,true),[]);
});

import {inventorySnapshot} from '../src/inventory-operations.mjs';
import {readTransparency} from '../src/card-supply-transparency.mjs';
test('referral: blocked before payment, separate channel decision, cross-issue split and mint',async t=>{
 const db=await ready(t);
 const referrerId=id(111),p=current[1],u=setup(db,()=>0);
 const set=n=>enact(db,{...policy,quotas:[['CHEST_REFERRAL','T2',n]]});
 await pressure(db,{T2:11});await enact(db,issue('batch_ref',[0,1,0,0,0]));
 await set(1);
 await assert.rejects(u.buy(p.skuId,1,'reject-no-ref',{referrerId}),{code:'PROMO_CARD_QUOTA_EXHAUSTED'});
 assert.equal((await one(db,'SELECT count(*) n FROM p0_orders')).n,0);
 await set(2);
 const o=await u.buy(p.skuId,1,'accept-ref-yes',{referrerId});
 assert.equal((await one(db,"SELECT count(*) n FROM quest_card_supply_reservations WHERE owner_ref LIKE '%:ref'")).n,2);
 await assert.rejects(set(1));await u.pay(o);await audit(db);
 const view=await inventorySnapshot(db,network,200102,1);
 assert.equal(view.rates['24h'].T2,3);
 assert.equal(view.sealed,1);
 assert.equal(view.holds.filter(x=>x.channel==='referral').reduce((s,x)=>s+x.n,0),2);
 const projection=()=>readTransparency({db},null,{publicRead:true});
 const pre=await projection();
 assert.ok(!/reservedCount|availableCount|rewardId|orders|inv_slots/i.test(JSON.stringify(pre)));
 assert.equal(pre.issued[1].issued,50001);
 await u.deliver(o.orderId,1,p.blindRewards[0]);
 const cards=p.referralCards.map(c=>({...c,tradable:true,fusable:true}));
 const authorized=await u.cards._chestReferralReservation(o.orderId,cards,p.skuId);
 const send=()=>u.cards.issuePromoCards({...authorized,channel:'CHEST_REFERRAL',sourceRef:o.orderId,
   recipientUserId:referrerId,walletAddress:referrerId,skuId:p.skuId,cards},200500);
 assert.ok((await send()).minted);await send();
 assert.equal((await projection()).issued[1].minted,3);
 assert.equal((await readTransparency({db})).pools.find(p=>p.poolKey==='T2_TRADABLE').mintedCount,2);
 assert.equal((await one(db,"SELECT count(*) n FROM inv_origins WHERE channel='CHEST_REFERRAL'")).n,2);
 await audit(db);
});
test('approved A9 release, maximum risk and first purchase protection, channel scopes',async t=>{
 const db=await ready(t);
 const u=setup(db,()=>0),p=current[0],v=setup(db,()=>0,'v11',secondBuyer);
 await enact(db,{...policy,base:1000,bonus:9000});
 await assert.rejects(u.buy(current[1].skuId,1,'budget-block'),{code:'CARD_SUPPLY_EXHAUSTED'});
 const o=await u.buy(p.skuId,1,'first-user');await u.pay(o);
 await assert.rejects(u.buy(p.skuId,1,'repeat-u'),{code:'CARD_SUPPLY_EXHAUSTED'});
 const other=await v.buy(p.skuId,1,'first-visitor');await v.pay(other,'ce');
 await pressure(db,{T2:0});await enact(db,policy);
 await enact(db,issue('batch_later',[0,20,0,0,0],{first:2,buyer:vector([0,5,0,0,0])}));
 await assert.rejects(u.buy(p.skuId,1,'out-of-range'),{code:'CARD_SUPPLY_EXHAUSTED'});
 await round(db,2);
 await assert.rejects(u.buy(p.skuId,2,'insufficient-channel'),{code:'CARD_SUPPLY_EXHAUSTED'});
 await u.buy(p.skuId,1,'limited-channel');await audit(db);
});
test('inbound uncertainty, unresolved refund and late payment do not unlock a card for resale',async t=>{
 const db=await ready(t);await pressure(db,{T5:1});
 const u=setup(db,()=>.9999),p=current[1],o=await u.buy(p.skuId,1,'uncertain');
 await u.runner.ingestInbound({txHash:'8b'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:o.payTonNano,memo:o.memo},o.expiresAt+1);
 const r=await one(db,'SELECT status,inbound_tx_hash FROM presale_orders');
 assert.ok(r.inbound_tx_hash);
 await u.runner.releaseExpiredOrRefundedReservations(o.expiresAt+7200,{scanThroughSec:o.expiresAt+7200});
 assert.equal((await hold(db)).free,0);
 assert.ok(['REFUND_PENDING','PAYMENT_CONFIRMED','NEEDS_REVIEW'].includes(r.status),r.status);
 await audit(db);
});
test('migration interruption rolls DDL, proof, version and holds back together',async t=>{
 const db=await base(t,1);await upgradeRealm(db,network);
 const failing={prepare:s=>db.prepare(s),batch:s=>db.batch([...s,db.prepare('INSERT INTO p3_guard VALUES(0)')])};
 await assert.rejects(upgradeInventory(failing,network),/CHECK constraint/);
 assert.equal(await db.prepare("SELECT 1 FROM sqlite_master WHERE name='inv_issues'").first(),null);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
 assert.ok(await upgradeInventory(db,network));await audit(db);
});

test('free activity uses only authorized scopes, failed job rolls back quota; bound starter pool stays separate',async t=>{
 const db=await ready(t);
 const u=setup(db,()=>0);
 await pressure(db,{T2:0});
 const engine=new D1QuestCardEngine({db});
 const gift=(ref,api=engine)=>api.issuePromoCards({channel:'FREE_CHEST',sourceRef:ref,recipientUserId:buyer,walletAddress:buyer,
   cards:[{tier:'T2',count:1,tradable:true,fusable:true}],roundId:1},200501);
 await enact(db,issue('batch_unavailable',[0,300,0,0,0]));
 await assert.rejects(gift('gift-first'),{code:'BATCH_SUPPLY_CAP_REACHED'});
 assert.throws(()=>db.exec("UPDATE quest_card_promo_quotas SET cap_count=2001 WHERE channel='FREE_CHEST' AND tier='T2'"),/APPROVAL_REQUIRED/);
 const grants={FREE_CHEST:vector([0,1,0,0,0])};
 await enact(db,issue('batch_free',[0,6,0,0,0],{grants}));
 await enact(db,{...policy,quotas:[['FREE_CHEST','T2',2001]]});
 await gift('gift-first',u.cards);await gift('gift-first');await assert.rejects(gift('gift-second'),{code:'BATCH_SUPPLY_CAP_REACHED'});
 assert.equal((await one(db,"SELECT batch_id FROM inv_origins WHERE channel='FREE_CHEST'")).batch_id,'batch_free');
 assert.equal((await one(db,"SELECT minted_count FROM quest_card_promo_quotas WHERE channel='FREE_CHEST' AND tier='T2'")).minted_count,1);
 assert.equal((await one(db,"SELECT free FROM inv_balance WHERE tradable=0")).free,1000000);
 await audit(db);
});
test('all 25 outcomes use real stores and preserve the same price, version, slots and cards',async t=>{
 const db=await ready(t),orders=[];
 let i=1;
 for(const pack of current){
  let start=0;
  for(const reward of pack.blindRewards){
   const ticket=(start+.5)/10000;start+=reward.weightBps;
   const u=setup(db,()=>ticket);
   const o=await u.buy(pack.skuId,1,'outcome-'+i);await u.pay(o,(i++).toString(16).padStart(2,'0'));
   orders.push({u,o,reward});
  }
 }
 assert.equal(orders.length,25);
 await audit(db);
 for(const {o,u,reward} of orders.reverse())await u.deliver(o.orderId,1,reward);
 await audit(db);
});
test('late cancellation cannot bypass scan with a legacy update; restoring damaged ledger requires review',async t=>{
 const db=await ready(t),u=setup(db,()=>0);
 await u.buy(current[1].skuId,1,'unsafe-rollback');
 assert.throws(()=>db.exec("UPDATE presale_order_reservations SET status='RELEASED'"),/SCAN_REQUIRED/);
 await audit(db);
 db.exec("UPDATE quest_card_batch_caps SET minted_count=1 WHERE pool_key='T4_TRADABLE'");
 assert.ok((await checkBusiness(db,network,true)).includes('INVENTORY_LEDGER'));
 await assert.rejects(enact(db,issue('batch_fail',[0,20,0,0,0])),/INVENTORY_REVIEW/);
});

test('nonuniform sample only, two full imports, T5 unchanged then pooled; single-tier T3 release',async t=>{
 const db=await ready(t);
 await pressure(db,{T3:0});
 const u=setup(db,()=>0);
 await assert.rejects(u.buy(current[0].skuId,1,'short-t3'),{code:'CARD_SUPPLY_EXHAUSTED'});
 await enact(db,issue('batch_only3',[0,0,1,0,0]));
 const order=await u.buy(current[0].skuId,1,'t3-back-1');
 await u.pay(order);await u.deliver(order.orderId,1,current[0].blindRewards[0]);
 await round(db,3);await enact(db,issue('batch_2',[0,20000,7000,900,0]));
 assert.equal((await hold(db)).free,80);
 await round(db,8);await enact(db,issue('batch_3',[0,20000,7000,900,20]));
 assert.equal((await hold(db)).free,100);await audit(db);
});
test('V11 upgrade retains pending, partially opened and minted slots across the policy transition',async t=>{
 const db=await base(t,53);await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const u=setup(db,()=>.9999),p=current[1];
 const o=await u.buy(p.skuId,2,'partial-history');await u.pay(o);
 await u.deliver(o.orderId,2,p.blindRewards.at(-1));
 const other=await u.buy(p.skuId,1,'pending-history');
 const read=()=>db.prepare('SELECT * FROM presale_box_items ORDER BY box_no').all();
 const before=await read();
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradeInventory(db,network);
 assert.deepEqual(await read(),before);await audit(db);
 await u.pay(other,'d5');
 await u.deliver(o.orderId,1,p.blindRewards.at(-1));await u.deliver(other.orderId,1,p.blindRewards.at(-1));
 await audit(db);assert.equal((await hold(db)).minted,3);
});
test('clock eligibility and proof gates block sales before effective time, without a policy or after expiry',async t=>{
 const db=await ready(t);
 await pressure(db,{T2:0});
 const rejected=await proposal(db,issue('batch_2',[0,10,0,0,0]));
 await assert.rejects(importDecision(db,rejected,'bad',{...trust,verify:async a=>({...await trust.verify(a),digest:'unrelated'})}),/NOT_AUTHORIZED/);
 await assert.rejects(importDecision(db,rejected,'bad',{...trust,verify:async a=>({...await trust.verify(a),published:false})}),/NOT_AUTHORIZED/);
 await enact(db,issue('batch_2',[0,10,0,0,0],{ends:200050}));
 await assert.rejects(setup(db,()=>0).buy(current[0].skuId,1,'too-late'),{code:'CARD_SUPPLY_EXHAUSTED'});
 assert.equal((await one(db,'SELECT count(*) n FROM presale_orders')).n,0);await audit(db);
});
