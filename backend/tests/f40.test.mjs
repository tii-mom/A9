import {signed} from './helpers/continuity.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {network,ready,setup,current,old,policy,proposal,trust,enact,round,checkBusiness,upgradeRealm,buyer,seller} from './inventory-fixture.mjs';
import {upgradeOperating} from '../db/business/operating.mjs';
import {upgradeInventory} from '../db/business/inventory-upgrade.mjs';
import {importDecision} from '../db/business/inventory-governance.mjs';
import {upgradeProtectedPool as upgradePool} from '../db/business/continuity-upgrade.mjs';
import {poolPolicy} from '../db/business/pool-policy.mjs';
import {POOL_TIERS as packs} from '../src/paid-chest-rewards.mjs';
import {poolPlans,sampleLots,poolSummary} from '../src/finite-pool.mjs';
import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
for (const channel of ['direct','web','mini'])test('F40 Worker and isolated signing review '+channel,async t=>{
 const api=await guardedCheckout(t,channel==='direct',false,true,{chestRewardVersion:'blind-box-v3'});
 const {DB,env,wallet}=api;
 await DB.prepare('UPDATE runner_leases SET lease_until=0').run();
 await DB.prepare('UPDATE direct_control SET enabled=0').run();
 await upgradeOperating(DB);
 await upgradeRealm(DB,network);
 await upgradeInventory(DB,network);
 await upgradePool(DB,network);
 await DB.prepare("INSERT OR IGNORE INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(1,'OPEN','1','1',1,5000,1)").run();
 await (await signed(DB,{...policy,...await poolPolicy()})).apply();
 await DB.prepare('UPDATE direct_control SET enabled=1').run();
 await DB.prepare('UPDATE p0_season SET accepting=1').run();
 await DB.prepare('UPDATE runner_leases SET lease_until=unixepoch()+600').run();
 Object.assign(env,{A9_BUSINESS_VERSION:'S53-v1',A9_REALM_EDITION:'f40',A9_ORDINARY_ORDER_GUARD:'1',A9_TELEGRAM_GRAM_CHECKOUT_APPROVED:'1'});
 const direct=channel==='direct',surface=channel==='mini'?'mini':'web';
 const origin=surface==='web'?'https://a9.lat':'https://app.a9.lat';
 const client=privateClient({surface,origin,request:api.transport(origin)});
 t.after(()=>client.clear());
 await client.login(api.connect(origin));
 const post=(skuId,key)=>client.post('/api/presale/'+(direct?'direct-intent':'intent'),
   {walletAddress:wallet,skuId,openMode:'INSTANT',quantity:1,poolRevision:0},key);
 const sku=packs[3].skuId;
 await assert.rejects(post(sku,'missing-capability'),{code:'PAYOUT_RUNNER_OFFLINE'});
 assert.equal((await DB.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
 const enable=()=>DB.prepare("UPDATE runner_heartbeats SET meta_json=json_set(meta_json,'$.realmF40',json('true'))").run();
 await enable();
 await assert.rejects(post(old[3].skuId,'old-rejected'),{code:'UNKNOWN_SKU'});
 const order=await post(sku,'f40-checkout');
 assert.equal(order.skuId,sku);assert.equal(order.payTonNano,'100050000000');
 assert.equal((await post(sku,'f40-checkout')).orderId,order.orderId);
 const review=()=>client.post('/api/wallet/signing-review',
   {action:'presale',queryId:'0',refId:order.orderId,...(direct?{startProof:order.startProof}:{}),
     transaction:buildV15PresaleTx({payTo:direct?friendlyWallet(order.payTo):order.payTo,
     tonNano:order.payTonNano,memo:order.memo,network,expiresAt:order.expiresAt})});
 await DB.prepare("UPDATE runner_heartbeats SET meta_json=json_remove(meta_json,'$.realmF40')").run();
 await assert.rejects(review(),{code:'SIGNING_ORDER_RECHECK_REQUIRED'});
 await enable();
 await review();
 assert.deepEqual(await checkBusiness(DB,network,true),[]);
});

import {createApiRouter} from '../src/api.mjs';
import {inventorySnapshot} from '../src/inventory-operations.mjs';
const one=(db,s,...args)=>db.prepare(s).bind(...args).first();
const audit=async db=>assert.deepEqual(await checkBusiness(db,network,true),[]);
const id=i=>'0:'+i.toString(16).padStart(2,'0').repeat(32);
const init=async(db)=>{
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradePool(db,network);
 await (await signed(db,{...policy,...await poolPolicy('LEGACY_ONLY')})).apply();
 db.exec('UPDATE p0_season SET accepting=1');
 await audit(db);
 return db;
};
const quote={poolRevision:0};
test('fixed plan exhausted exactly once, including all rare outcomes and the last box',()=>{
 let revenue=0,base=0,awards=0;
 const cards=[0,0,0,0,0];
 for(const [i,p] of poolPlans.entries()){
  const rows=p.rows.map(({id,n})=>({id,remaining:n}));
  assert.equal(p.total,[20200,19000,200,600][i]);
  assert.deepEqual(p.referral,[{tier:['T1','T2','T3','T3'][i],count:[5,5,3,6][i]}]);
  revenue+=Math.round(Number(p.price)*100)*p.total;
  base+=packs[i].baseA9*p.total;
  assert.equal(Number(packs[i].baseA9),Math.round(Number(p.price)*1200));
  for(let left=p.total;left;){
   const n=Math.min(left,left%10|| (left===10?9:10));
   for(const row of sampleLots(p.sku,rows,n)){
    assert.ok(--rows[row.rewardId-1].remaining>=0);
    awards+=Number(BigInt(row.a9Raw)/1000000000n);
    for(const c of row.cards)cards[Number(c.tier[1])-1]+=c.count;
   }
   left-=n;
  }
  assert.ok(rows.every(r=>!r.remaining));
  assert.throws(()=>sampleLots(p.sku,rows,1),/POOL_EMPTY/);
 }
 assert.deepEqual({cards,revenue,base,awards},{cards:[256420,10204,7968,795,38],revenue:30000000,base:360000000,awards:432455880});
});
test('closed upgrade, independent approval, quotas, escrow, immutable manifest and audit',async t=>{
 const db=await ready(t);
 await assert.rejects(upgradePool(db,network),/NOT_STOPPED/);
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradePool(db,network);assert.equal(await upgradePool(db,network),false);
 const fields={...policy,...await poolPolicy()};
 await assert.rejects(enact(db,{...fields,bonus:90000001}),/POOL_DOCUMENT/);
 await assert.rejects(importDecision(db,await proposal(db,fields),'invalid',
  {...trust,verify:async x=>({...await trust.verify(x),synthetic:false})}),/GOVERNANCE_REQUIRED/);
 assert.equal((await one(db,'SELECT count(*) n FROM f40_stock')).n,0);
 assert.equal((await one(db,"SELECT cap_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'")).cap_raw,'48000000000000000');
 const u=setup(db,()=>0,'f40');
 await assert.rejects(u.buy(packs[1].skuId,1,'not-active',quote));
 await init(db);await assert.rejects(enact(db,fields),/POOL_ALREADY_ACTIVE/);
 const view=await inventorySnapshot(db,network,200100,1);
 assert.equal(view.budget.base,370000000);assert.equal(view.budget.bonus,90000000);
 assert.deepEqual(Object.values(view.realms).map(r=>r.remaining),[20200,19000,200,600]);
 assert.deepEqual(view.pools.filter(x=>x.tradable).map(x=>x.held),[256420,10204,7968,795,38]);
 assert.deepEqual(view.quotas.filter(x=>x.channel==='CHEST_REFERRAL').slice(0,3).map(x=>x.cap_count),[43400,39750,2020]);
 assert.throws(()=>db.exec('UPDATE f40_stock SET original=1'),/IMMUTABLE/);
 db.exec('UPDATE f40_stock SET remaining=remaining-1 WHERE id=1');
 assert.ok((await checkBusiness(db,network,true)).includes('POOL_LEDGER'));
});
for(const [i,p] of packs.entries())test('every row settles, opens, pays and mints exactly once including referrals '+p.skuId,async t=>{
 const db=await init(await ready(t));
 const referrerId=id(111);
 let ticket=0;
 const u=setup(db,()=>ticket,'f40');
 const api=createApiRouter({env:{A9_CHEST_REWARD_VERSION:'blind-box-v3',A9_REALM_EDITION:'f40'},presaleEngine:u.sales,
  stateStore:{getProtocolState:()=>({currentRoundId:1}),listRounds:()=>[],getTiming:()=>({})}});
 const config=async()=> (await api({method:'GET',pathname:'/api/config',nowSec:200100})).body.data.chestMall;
 assert.deepEqual((await config()).realmSkus.map(x=>x.pool.total),[20200,19000,200,600]);
 assert.equal((await config()).legacySkus.length,18);
 await assert.rejects(u.buy(p.skuId,1,'no-revision'),{code:'POOL_CHANGED'});
 let cumulative=0;
 for(const [k,reward] of p.blindRewards.entries()){
   ticket=(cumulative+.25)/(p.lots-k);
   cumulative+=poolPlans[i].rows[k].n-1;
   const key='first-sale-'+i+'-'+k;
   const opts={poolRevision:k,referrerId};
   const o=await u.buy(p.skuId,1,key,opts);
   assert.equal((await u.buy(p.skuId,1,key,opts)).orderId,o.orderId);
   const before=(await config()).realmSkus[i].pool;
   assert.equal(before.pending,1);assert.equal(before.revision,k);
   await audit(db);
   await u.pay(o,(k+10).toString(16).padStart(2,'0'));
   assert.equal((await u.vault()).find(b=>b.orderId===o.orderId).reward,null);
   await u.deliver(o.orderId,1,reward);
   const cards=p.referralCards.map(c=>({...c,tradable:true,fusable:true}));
   const auth=await u.cards._chestReferralReservation(o.orderId,cards,p.skuId);
   const send=()=>u.cards.issuePromoCards({...auth,channel:'CHEST_REFERRAL',sourceRef:o.orderId,
    recipientUserId:referrerId,walletAddress:referrerId,skuId:p.skuId,cards},200500);
   assert.ok((await send()).minted);await send();
   assert.equal((await one(db,"SELECT count(*) n FROM inv_origins WHERE channel='CHEST_REFERRAL'")).n,(k+1)*[5,5,3,6][i]);
   const after=(await config()).realmSkus[i].pool;
   assert.equal(after.counts[k],before.counts[k]-1);assert.equal(after.pending,0);
   await assert.rejects(u.buy(p.skuId,1,'stale-key-'+k,opts),{code:'POOL_CHANGED'});
   await audit(db);
 }
});
test('sealed V11 + unpaid old order survive upgrade; both editions deliver after round 53',async t=>{
 const db=await ready(t);
 const oldUser=setup(db,()=>0),v=setup(db,()=>0,'v11',id(63));
 const a=await oldUser.buy(current[0].skuId,2,'historical-A');await oldUser.pay(a);
 await oldUser.deliver(a.orderId,1,current[0].blindRewards[0]);
 const b=await v.buy(current[0].skuId,1,'historical-B');
 const snapshot=()=>db.prepare('SELECT * FROM presale_box_items ORDER BY order_id,box_no').all();
 const before=(await snapshot()).results;
 await init(db);
 assert.deepEqual((await snapshot()).results,before);
 await v.pay(b,'bc');
 const u=setup(db,()=>0,'f40');
 await round(db,10);const f=await u.buy(packs[0].skuId,1,'last-round',quote);
 await round(db,11);await u.pay(f,'cd');
 await assert.rejects(u.buy(packs[1].skuId,1,'closed-round',quote),{code:'POOL_CHANGED'});
 await round(db,54);
 await u.deliver(a.orderId,2,current[0].blindRewards[0]);
 await setup(db,()=>0,'f40',id(63)).deliver(b.orderId,1,current[0].blindRewards[0]);
 await u.deliver(f.orderId,1,packs[0].blindRewards[0]);await audit(db);
});
test('one interrupted ten-pack, no redraw, no overdraw of six grand prizes',async t=>{
 const db=await init(await ready(t));
 const p=packs[3],u=setup(db,()=>.99999999,'f40');
 const o=await u.buy(p.skuId,10,'retry-order',quote);
 const tx={txHash:'af'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:o.payTonNano,memo:o.memo};
 await u.runner.ingestInbound(tx,200101);await u.runner.ingestInbound(tx,200102);
 db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON inv_slots BEGIN SELECT RAISE(ABORT,'TEST_FAILURE');END");
 await assert.rejects(u.runner.queueConfirmedPayouts(200103));
 db.exec('DROP TRIGGER interrupt');
 await audit(db);
 const fresh=setup(db,()=>assert.fail('must not reroll'),'f40');
 assert.equal(await fresh.runner.queueConfirmedPayouts(200104),1);
 assert.equal(await fresh.runner.queueConfirmedPayouts(200105),0);
 assert.deepEqual((await poolSummary(db))[p.skuId].counts.slice(-2),[8,0]);
 for(let i=10;i>=1;i--)await fresh.deliver(o.orderId,i,p.blindRewards[i<=6?7:6]);
 await audit(db);
});
test('same tier concurrent orders, last ten, verified cancellation and end of stock',async t=>{
 const db=await init(await ready(t));
 const p=packs[2],read=async()=> (await poolSummary(db))[p.skuId];
 const users=Array.from({length:24},(_,i)=>setup(db,()=>0,'f40',id(i+100)));
 const buy=(i,key)=>users[i].buy(p.skuId,10,key,quote);
 const accepted=[];
 for(let i=0;i<19;i++)accepted.push(await buy(i,'paid-orders-'+i));
 const result=await Promise.allSettled(users.slice(19).map((_,i)=>buy(i+19,'last-ten-'+i)));
 const winners=result.filter(r=>r.status==='fulfilled');
 assert.equal(winners.length,1);assert.equal((await read()).available,0);
 const u=users[result.indexOf(winners[0])+19],o=winners[0].value;
 const deadline=(await one(db,'SELECT deadline FROM inv_admissions WHERE order_id=?',o.orderId)).deadline;
 await u.sales.cancelUnpaidOrder(o.walletAddress,o.orderId,200110);
 const scan=scanThroughSec=>u.runner.releaseExpiredOrRefundedReservations(deadline+4000,{scanThroughSec});
 await scan(0);await scan(deadline+3600);assert.equal((await read()).available,0);
 for(const [i,a] of accepted.entries())await users[i].runner.ingestInbound({
  txHash:(i+10).toString(16).padStart(2,'0').repeat(32),finality:'finalized',from:id(i+100),to:seller,valueNano:a.payTonNano,memo:a.memo},200101);
 assert.equal(await users[0].runner.queueConfirmedPayouts(200102),0);
 await scan(deadline+3601);await scan(deadline+3601);
 assert.equal(await users[0].runner.queueConfirmedPayouts(200103),19);
 assert.equal((await read()).available,10);
 const opts={poolRevision:190};
 const last=await users[0].buy(p.skuId,10,'last-cleared',opts);
 await users[0].pay(last,'c1');
 assert.equal((await read()).remaining,0);
 await assert.rejects(users[1].buy(p.skuId,1,'no-more-left',{poolRevision:200}),{code:'POOL_CHANGED'});
 await audit(db);
});
test('migration interrupted after rebuilding the leaf table restores the prior active and sealed rights',async t=>{
 const db=await ready(t);
 const legacy=setup(db,()=>0);
 const order=await legacy.buy(current[0].skuId,1,'before-f40');await legacy.pay(order);
 db.exec('UPDATE p0_season SET accepting=0');
 const snapshot=async()=>(await db.prepare('SELECT * FROM presale_box_items').all()).results;
 const before=await snapshot();
 const abort={prepare:s=>db.prepare(s),batch:stmts=>db.batch([...stmts,db.prepare('INSERT INTO p3_guard VALUES(0)')])};
 await assert.rejects(upgradePool(abort,network),/CHECK constraint/);
 assert.deepEqual(await snapshot(),before);
 assert.equal(await one(db,"SELECT 1 FROM sqlite_master WHERE name='f40_shelf'"),null);
 await audit(db);
 await legacy.deliver(order.orderId,1,current[0].blindRewards[0]);
 await audit(db);
});
test('late payment with unresolved return cannot release the invitation or resell the lot',async t=>{
 const db=await init(await ready(t));
 const u=setup(db,()=>0,'f40'),p=packs[1];
 const o=await u.buy(p.skuId,2,'late-uncertain',{...quote,referrerId:id(110)});
 await u.runner.ingestInbound({txHash:'8b'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:o.payTonNano,memo:o.memo},o.expiresAt+1);
 await u.runner.releaseExpiredOrRefundedReservations(o.expiresAt+7200,{scanThroughSec:o.expiresAt+7200});
 const r=await one(db,'SELECT status,inbound_tx_hash FROM presale_orders');
 assert.ok(r.inbound_tx_hash);assert.ok(['REFUND_PENDING','PAYMENT_CONFIRMED','NEEDS_REVIEW'].includes(r.status));
 assert.equal((await poolSummary(db))[p.skuId].pending,2);
 assert.equal((await one(db,"SELECT reserved_count n FROM quest_card_promo_quotas WHERE tier='T2' AND channel='CHEST_REFERRAL'")).n,10);
 await audit(db);
});
test('two payment workers race for the last rare lot at equal A9, no double draw',async t=>{
 const db=await init(await ready(t));
 const p=packs[2],users=[setup(db,()=>.99999999,'f40',id(71)),setup(db,()=>.99999999,'f40',id(72))];
 const orders=[];
 for(const [i,u] of users.entries()){
  const o=await u.buy(p.skuId,1,'parallel-draw-'+i,quote);orders.push(o);
 }
 for(const [i,u] of users.entries()){
  const o=orders[i];
  await u.runner.ingestInbound({txHash:['5e','5f'][i].repeat(32),finality:'finalized',from:id(i+71),to:seller,valueNano:o.payTonNano,memo:o.memo},200101);
 }
 const draw=(i)=>users[i].runner.repo.sealOnce(orders[i].orderId,p.skuId,()=>assert.fail(),1,()=>.99999999);
 const draws=await Promise.all([draw(0),draw(1),draw(0)]);
 assert.deepEqual(draws[0],draws[2]);
 assert.deepEqual(draws.slice(0,2).map(x=>x[0].rewardId).sort(),[6,7]);
 assert.equal((await poolSummary(db))[p.skuId].remaining,198);
 await audit(db);assert.equal(await users[0].runner.queueConfirmedPayouts(200102),2);await audit(db);
});
test('workerd D1 full ten-pack settlement and 60 T3 from one referral, verified retry',async t=>{
 const {DB:db}=await guardedCheckout(t,true,false,true,{chestRewardVersion:'blind-box-v3'});
 await db.prepare('UPDATE runner_leases SET lease_until=0').run();
 await db.prepare('UPDATE direct_control SET enabled=0').run();
 await upgradeOperating(db);await upgradeRealm(db,network);await upgradeInventory(db,network);
 await upgradePool(db,network);
 await db.prepare("INSERT OR IGNORE INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(1,'OPEN','1','1',1,5000,1)").run();
 await (await signed(db,{...policy,...await poolPolicy('LEGACY_ONLY')})).apply();
 await db.prepare('UPDATE p0_season SET accepting=1').run();
 const u=setup(db,()=>.99999,'f40'),p=packs[3],referrerId=id(110);
 const o=await u.buy(p.skuId,10,'workerd-ten',{...quote,referrerId});
 assert.equal(o.payTonNano,'999960000000');
 await u.pay(o);
 const cards=[{tier:'T3',count:60,tradable:true,fusable:true}];
 await assert.rejects(u.cards._chestReferralReservation(o.orderId,cards,p.skuId));
 for(let i=1;i<=10;i++)await u.deliver(o.orderId,i,p.blindRewards[i<=6?7:6]);
 const auth=await u.cards._chestReferralReservation(o.orderId,cards,p.skuId);
 const send=()=>u.cards.issuePromoCards({...auth,channel:'CHEST_REFERRAL',sourceRef:o.orderId,
  recipientUserId:referrerId,walletAddress:referrerId,skuId:p.skuId,cards},200500);
 assert.ok((await send()).minted);await send();
 assert.equal((await one(db,"SELECT count(*) n FROM inv_origins WHERE channel='CHEST_REFERRAL'")).n,60);
 await audit(db);
});
test('activation cannot take cards held for earlier buyers and funding guard fails closed',async t=>{
 const db=await ready(t);
 db.exec("INSERT INTO quest_card_supply_reservations VALUES('batch_1','T4_TRADABLE','WARMUP_POOL','historical-event',1,6,6,'RESERVED',200000,200000)");
 db.exec('UPDATE p0_season SET accepting=0');await upgradePool(db,network);
 await assert.rejects(enact(db,{...policy,...await poolPolicy()}),/INVENTORY_SHORT/);
 assert.equal((await one(db,"SELECT cap_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'")).cap_raw,'48000000000000000');
 assert.equal((await one(db,'SELECT count(*) n FROM f40_stock')).n,0);
 await audit(db);
});
test('a mismatched budget blocks new F40 intents while earlier sealed boxes stay available',async t=>{
 const db=await init(await ready(t));
 const u=setup(db,()=>0,'f40'),p=packs[0];
 const o=await u.buy(p.skuId,1,'pre-pause',quote);
 await u.pay(o);
 db.exec("UPDATE promo_budget_ledger SET cap_raw='48000000000000000' WHERE bucket_key='presale_promo'");
 assert.ok((await checkBusiness(db,network,true)).includes('POOL_LEDGER'));
 await assert.rejects(u.buy(p.skuId,1,'after-pause',{poolRevision:1}));
 await u.deliver(o.orderId,1,p.blindRewards[0]);
});
