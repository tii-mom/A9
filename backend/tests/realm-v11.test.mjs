// Independent expected values. Synthetic receipts; local in-memory D1, no external wallet.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createSqliteFileD1,createRunnerD1Client} from '../src/d1-http-client.mjs';
import {reviewedScripts} from '../db/init-local.mjs';
import {upgrade} from '../db/drafts/direct-upgrade.mjs';
import {upgradeOperating} from '../db/business/operating.mjs';
import {upgradeRealm} from '../db/business/realm-upgrade.mjs';
import {checkBusiness} from '../src/v175/business.mjs';
import {D1PresaleStore} from '../src/d1-growth-store.mjs';
import {D1PromoBudgetLedger} from '../src/promo-budget.mjs';
import {D1QuestCardEngine} from '../src/d1-quest-card-store.mjs';
import {retryPaidChestCardJobs} from '../src/presale-hotwallet.mjs';
import {openVault,listVault} from '../src/blind-vault.mjs';
import {bridge} from '../../runner/containers/d1-bridge.mjs';
import {confirmedA9Fixture} from './helpers/a9-receipt.mjs';
import {BLIND_CHEST_TIERS as old, REALM_S53_TIERS as current, sealedReward,blindRewardAt} from '../src/paid-chest-rewards.mjs';
import {limits} from '../src/season.mjs';
import {createApiRouter} from '../src/api.mjs';

const amounts=[[500,550,600,750,5000],[2500,2800,3250,5000,12500,12500],
 [12500,13500,15000,20000,30000,55000,55000],[25000,26000,29000,33000,50000,50000,100000]];
const probs=[[2500,5000,2000,400,100],[2500,5000,2000,400,90,10],
 [3000,2000,4000,700,200,50,50],[2500,2500,1500,3000,200,200,100]];
const raw=n=>String(BigInt(n)*1000000000n);
const network='mainnet', seller='0:'+'22'.repeat(32), buyer='0:'+'33'.repeat(32);
const secondBuyer='0:'+'44'.repeat(32);
async function base(t,round=53){
 t.mock.method(globalThis,'fetch',()=>assert.fail('External call'));
 const db=createSqliteFileD1(':memory:');
 t.after(()=>db.close());
 db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY,name TEXT UNIQUE)');
 for(const {name,sql} of reviewedScripts(4)){
   db.exec(sql);
   await db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(name).run();
 }
 await upgrade(db);
 await upgradeOperating(db);
 await db.prepare("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(?,'OPEN','1','1',1,5000,1)").bind(round).run();
 return db;
}
function setup(db,rng,edition='v11',wallet=buyer){
 const owner={walletKey:wallet,accountId:wallet,network};
 const client=createRunnerD1Client((url,init)=>bridge(new Request(url,init),db,'live',network),network);
 const store=d=>new D1PresaleStore({db:d,open:true,network,businessNetwork:network,hotWalletAddress:seller,
   jettonMasterAddress:'0:'+'a2'.repeat(32),chestRewardVersion:'blind-box-v3',realmEdition:edition,
   budgetLedger:new D1PromoBudgetLedger({db:d}),randomFn:rng});
 const sales=store(db),runner=store(client);
 const buy=(skuId,quantity,key,opts={})=>sales.createOrderIntent(wallet,null,100,
   {skuId,quantity,tgUserId:wallet,idempotencyKey:key,...opts});
 const pay=async(order,tx='ab')=>{
   await runner.ingestInbound({txHash:tx.repeat(32),finality:'finalized',from:wallet,to:seller,valueNano:order.payTonNano,memo:order.memo},101);
   assert.equal(await runner.queueConfirmedPayouts(102),1);
   assert.equal(await runner.queueConfirmedPayouts(103),0);
 };
 const cards=new D1QuestCardEngine({db:client});
 const deliver=async(orderId,number,reward)=>{
   const key='open-'+orderId+'-'+number;
   const open=()=>openVault(sales,owner,[{orderId,number}],key,110+number);
   const opened=await open();
   assert.equal((await open()).openingId,opened.openingId);
   const payout=await runner.repo.getPayout('a9:'+opened.openingId);
   assert.equal(String(payout.amount),reward.a9Raw);
   const receipt=confirmedA9Fixture(payout,seller,{chainId:'-239'});
   const confirm=()=>runner._markConfirmed(payout,receipt.txHash,140+number,null,null,receipt.a9Receipt);
   await confirm();await assert.rejects(confirm(),{code:'BOX_REVIEW_REQUIRED'});
   for(const nowSec of [210,310])await retryPaidChestCardJobs({db:client,questCardEngine:cards,nowSec});
   const b=(await listVault(sales.repo,owner)).find(r=>r.orderId===orderId&&r.number===number);
   assert.equal(b.status,'DELIVERED');
   assert.deepEqual(b.reward.cards,reward.cards);assert.equal(b.reward.rewardId,reward.rewardId);
 };
 return {sales,buy,pay,deliver,cards,runner,vault:()=>listVault(sales.repo,owner)};
}
const ready=async t=>{
 const db=await base(t);
 assert.equal(await upgradeRealm(db,network),true);
 assert.equal(await upgradeRealm(db,network),false);
 db.exec('UPDATE p0_season SET accepting=1');
 return db;
};
test('V11 exact 40,000 weighted tickets and same-price edition isolation',()=>{
 assert.deepEqual(current.map(p=>p.priceGram),['1.99','9.99','49.99','99.99']);
 for(const [i,p] of current.entries()){
   assert.notEqual(p.skuId,old[i].skuId);assert.deepEqual(p.referralCards,old[i].referralCards);
   assert.deepEqual(limits.get(p.skuId),limits.get(old[i].skuId));
   const bins=Array(amounts[i].length).fill(0);
   for(let n=0;n<10000;n++)bins[blindRewardAt(p.skuId,n).rewardId-1]++;
   assert.deepEqual(bins,probs[i]);
   let avg=0,t5=0;
   for(const [j,r] of p.blindRewards.entries()){
     assert.equal(r.a9Raw,raw(amounts[i][j]));
     const cards=[...old[i].blindRewards[j].cards];
     if(i===0&&j!==2)cards.push({tier:'T1',count:1});
     if(i===2&&j===2)cards.push({tier:'T2',count:1});
     assert.deepEqual(r.cards,cards);
     assert(cards.some(c=>10**(+c.tier[1]+1)<=amounts[i][j]));
     assert.equal(sealedReward(p.skuId,r.a9Raw,null),null);
     avg+=bins[j]*amounts[i][j];
     if(cards.some(c=>c.tier==='T5'))t5+=bins[j];
   }
   assert.equal(avg/10000,[600,3000,15000,30000][i]);
   assert.equal(t5,[0,10,50,300][i]);
 }
});
test('V11 exact migration, closed gate, no DDL drift, history and offers separated',async t=>{
 const db=await base(t);
 assert.deepEqual(await checkBusiness(db,network,true),['BUSINESS_SCHEMA']);
 db.exec('UPDATE p0_season SET accepting=1');
 await assert.rejects(upgradeRealm(db,network),/NOT_STOPPED/);
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradeRealm(db,network);
 const {sales}=setup(db,()=>0);
 const api=createApiRouter({env:{A9_CHEST_REWARD_VERSION:'blind-box-v3',A9_REALM_EDITION:'v11'},presaleEngine:sales,
   stateStore:{getProtocolState:()=>({currentRoundId:0}),listRounds:()=>[],getTiming:()=>({})}});
 const {body}=await api({method:'GET',pathname:'/api/config',nowSec:1000});
 const {chestMall,presaleHotWallet}=body.data;
 assert.deepEqual(presaleHotWallet.allowedSkus,current.map(s=>s.skuId));
 assert.equal(chestMall.legacySkus.length,14);
 assert.deepEqual(chestMall.realmSkus.map(p=>p.blindRewards),current.map(p=>p.blindRewards));
 const view=await db.prepare('SELECT * FROM direct_blind_rewards').all();
 assert.equal(view.results.length,73);
 for(const [i,p] of current.entries())for(const [j,reward] of p.blindRewards.entries()){
   const row=view.results.find(v=>v.sku===p.skuId&&v.reward_id===j+1);
   assert.deepEqual(row,{sku:p.skuId,principal:String(BigInt([199,999,4999,9999][i])*10000000n),
     base:raw(amounts[i][0]),max_bonus:raw(amounts[i].at(-1)-amounts[i][0]),bonus:raw(amounts[i][j]-amounts[i][0]),
     cards:JSON.stringify(Object.fromEntries(reward.cards.map(c=>[c.tier,c.count]))),reward_id:j+1});
 }
 assert.equal((await db.prepare('SELECT enabled FROM p3_scope').first()).enabled,0);
 db.exec('DROP TRIGGER validate_box_reward');
 assert.deepEqual(await checkBusiness(db,network,true),['BUSINESS_SCHEMA']);
});
for(const [i,pack] of current.entries())test('V11 live-format local ledger, exact payouts, card mint and retry '+pack.skuId,async t=>{
 const db=await ready(t);
 let n=0,k=0;
 const {buy,pay,deliver}=setup(db,()=>{const x=(k+.5)/10000;k+=probs[i][n++];return x});
 const q=amounts[i].length;
 const order=await buy(pack.skuId,q,'all-outcomes');
 assert.equal((await buy(pack.skuId,q,'all-outcomes')).orderId,order.orderId);
 assert.equal(order.payTonNano,String((BigInt([199,999,4999,9999][i])*BigInt(q)+6n)*10000000n));
 const use=()=>db.prepare('SELECT sum(principal) principal,sum(bonus) bonus FROM p0_usage').first();
 assert.deepEqual(await use(),{principal:q*amounts[i][0],bonus:q*(amounts[i].at(-1)-amounts[i][0])});
 await assert.rejects(db.prepare('INSERT INTO presale_box_items(order_id,box_no,a9_raw,reward_id) VALUES(?,1,?,?)')
   .bind(order.orderId,raw(amounts[i][0]),2).run(),/BOX_REWARD_INVALID/);
 await pay(order);
 const minted={};
 for(let j=q-1;j>=0;j--){
   const reward=pack.blindRewards[j];
   await deliver(order.orderId,j+1,reward);
   for(const c of reward.cards)minted[c.tier]=(minted[c.tier]||0)+c.count;
 }
 const rows=await db.prepare("SELECT tier,count(DISTINCT card_id) n FROM quest_cards WHERE source_kind='CHEST' GROUP BY tier").all();
 assert.deepEqual(Object.fromEntries(rows.results.map(r=>[r.tier,r.n])),minted);
 assert.equal(n,q);
 assert.equal((await use()).bonus,amounts[i].reduce((a,v)=>a+v-amounts[i][0],0));
 assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_card_supply_reservations WHERE status='RESERVED' AND reserved_count>0").first()).n,0);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});
for (const [i,stage] of ['pending','paid','sealed','partial'].entries())test('V10 '+stage+' survives migration, retries and V11 same-price order', async t=>{
 const db=await base(t);
 db.exec('UPDATE p0_season SET accepting=1');
 const v10=setup(db,()=>.9995,'v10');
 const legacy=old[i],qty=stage==='partial'?2:1;
 const order=await v10.buy(legacy.skuId,qty,'historical');
 const {orderId,memo,payTonNano}=order;
 if(stage==='paid')await v10.sales.ingestInbound({txHash:'de'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:payTonNano,memo},101);
 if(i>=2)await v10.pay(order,'bc');
 if(qty>1)await v10.deliver(orderId,1,legacy.blindRewards.at(-1));
 db.exec('UPDATE p0_season SET accepting=0');
 const before=()=>Promise.all(['presale_orders','presale_order_reservations','p0_orders','presale_box_items','presale_payouts','quest_cards'].map(t=>db.prepare('SELECT * FROM '+t).all()));
 const snap=await before();
 await upgradeRealm(db,network);
 assert.deepEqual(await before(),snap);
 db.exec('UPDATE p0_season SET accepting=1');
 const v11=setup(db,()=>.9995);
 const lookup={skuId:legacy.skuId,quantity:qty,accountId:buyer,idempotencyKey:'historical'};
 assert.equal((await v11.sales.getIdempotentOrder(buyer,lookup)).orderId,orderId);
 await assert.rejects(v11.sales.getIdempotentOrder(buyer,{...lookup,skuId:current[i].skuId}),{code:'IDEMPOTENCY_CONFLICT'});
 await assert.rejects(v11.buy(legacy.skuId,1,'new-order'),{code:'UNKNOWN_SKU'});
 if(stage==='pending')await v11.pay(order,'bd');
 if(stage==='paid')assert.equal(await v11.sales.queueConfirmedPayouts(102),1);
 await v11.deliver(orderId,qty,legacy.blindRewards.at(-1));
 const newer=await v11.buy(current[i].skuId,1,'new-order');
 await v11.pay(newer,'cd');
 // A new receipt still honours its own award when old sales resume.
 await v10.deliver(newer.orderId,1,current[i].blindRewards.at(-1));
 const credits=await db.prepare("SELECT count(*) n FROM presale_payouts WHERE status='CONFIRMED'").first();
 assert.equal(credits.n,qty+1);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});
test('V11 first round, last T5, parallel intent, cancellation releases both caps, referral and bonus once',async t=>{
 const db=await base(t,1);await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const {sales,buy}=setup(db,()=>0);
 const sku=current[3].skuId,referrerId='0:'+'56'.repeat(32);
 const results=await Promise.allSettled(['concurrent-1','concurrent-2'].map(k=>buy(sku,1,k,{referrerId})));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 const order=results.find(r=>r.status==='fulfilled').value;
 const counters=()=>db.prepare(`SELECT (SELECT spent_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo') spent,
 (SELECT coalesce(sum(reserved_count),0) FROM quest_card_supply_reservations WHERE status='RESERVED' AND pool_key='T5_TRADABLE') t5,
 (SELECT reserved_count FROM quest_card_promo_quotas WHERE channel='CHEST_REFERRAL' AND tier='T3') ref,
 (SELECT coalesce(sum(principal),0) FROM p0_usage) base,(SELECT coalesce(sum(bonus),0) FROM p0_usage) bonus`).first();
 assert.deepEqual(await counters(),{base:25000,bonus:75000,spent:raw(75000),ref:2,t5:1});
 await sales.cancelUnpaidOrder(buyer,order.orderId,101);
 await sales.releaseExpiredOrRefundedReservations(102);
 await sales.releaseExpiredOrRefundedReservations(103);
 assert.deepEqual(await counters(),{base:0,bonus:0,spent:'0',ref:0,t5:0});
 const retry=await buy(sku,1,'replacement');
 assert.ok(retry.orderId);
 await sales.releaseExpiredOrRefundedReservations(retry.expiresAt+4000);
 assert.deepEqual(await counters(),{base:0,bonus:0,spent:'0',ref:0,t5:0});
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

import {guardedCheckout} from './helpers/direct-checkout.mjs';
import {privateClient,friendlyWallet} from '../../packages/pulse/transactions/client.js';
import {buildV15PresaleTx} from '../src/vendor/v15-tx.js';
for (const channel of ['direct','web','mini'])test('V11 Worker and isolated signing review '+channel,async t=>{
 const api=await guardedCheckout(t,channel==='direct',false,true,{chestRewardVersion:'blind-box-v3'});
 const {DB,env,wallet}=api;
 await DB.prepare('UPDATE runner_leases SET lease_until=0').run();
 await DB.prepare('UPDATE direct_control SET enabled=0').run();
 await upgradeOperating(DB);
 await upgradeRealm(DB,network);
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

test('V11 two accounts, equal A9 amounts: non-T5 frees stock at seal, winning T5 stays reserved',async t=>{
 const db=await base(t,1);await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const pack=current[1];
 const {buy,pay,deliver}=setup(db,()=>.995);
 const held=async()=> (await db.prepare("SELECT coalesce(sum(units*json_extract(cards,'$[5]')),0) t5 FROM p0_usage").first()).t5;
 const first=await buy(pack.skuId,1,'plain-award');
 const other=setup(db,()=>.9995,'v11',secondBuyer);
 assert.equal(await held(),1);
 await assert.rejects(other.buy(current[3].skuId,1,'busy-before-payment'),{code:'CARD_SUPPLY_EXHAUSTED'});
 await pay(first,'a1');
 assert.equal(await held(),0);
 const second=await other.buy(pack.skuId,1,'t5-award');
 await other.pay(second,'a2');
 assert.equal(await held(),1);
 assert.equal((await other.vault()).length,1);
 assert.equal((await other.vault())[0].reward,null);
 assert.equal((await db.prepare('SELECT count(*) n FROM p0_opened').first()).n,0);
 assert.equal((await db.prepare('SELECT count(*) n FROM presale_payouts').first()).n,0);
 await assert.rejects(buy(current[2].skuId,1,'busy-winning'),{code:'CARD_SUPPLY_EXHAUSTED'});
 await deliver(first.orderId,1,pack.blindRewards[4]);
 assert.equal(await held(),1);
 await other.deliver(second.orderId,1,pack.blindRewards[5]);
 assert.equal(await held(),1);
 await assert.rejects(buy(current[2].skuId,1,'no-more-t5'));
 assert.equal((await db.prepare("SELECT count(*) n FROM quest_cards WHERE tier='T5'").first()).n,1);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});
test('V11 D1 all 53 rounds, all four tiers with real local reservations, no extra season or double release',async t=>{
 const db=await base(t,1);
 await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const {buy,pay,deliver}=setup(db,()=>0);
 const used=()=>db.prepare('SELECT sum(principal) base,sum(bonus) bonus FROM p0_usage').first();
 for(let r=1;r<=53;r++){
   if(r>1)await db.prepare("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(?,'OPEN','1','1',1,5000,1)").bind(r).run();
   for(const [i,s] of current.entries()){
     const key='round-'+r+'-pack-'+i;
     const o=await buy(s.skuId,1,key);
     const res=await db.prepare('SELECT round,quantity,base,risk,cards FROM p0_orders WHERE order_id=?').bind(o.orderId).first();
     assert.deepEqual([res.round,res.quantity,res.base,res.risk],[r,1,amounts[i][0],amounts[i].at(-1)-amounts[i][0]]);
     assert.deepEqual(JSON.parse(res.cards),[[0,5,5,1,0,0],[0,0,10,4,0,1],[0,0,20,10,1,1],[0,0,10,20,2,1]][i]);
     await pay(o,((r-1)*4+i+1).toString(16).padStart(2,'0'));
     await deliver(o.orderId,1,s.blindRewards[0]);
   }
   assert.deepEqual(await used(),{base:40500*r,bonus:0});
   assert.deepEqual(await checkBusiness(db,network,true),[]);
 }
 assert.equal((await db.prepare('SELECT count(*) n FROM p0_opened').first()).n,212);
 assert.equal((await db.prepare('SELECT enabled FROM p3_scope').first()).enabled,0);
 db.exec("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(54,'OPEN','1','1',1,5000,1)");
 await assert.rejects(buy(current[0].skuId,1,'out-of-season'));
 assert.deepEqual(await used(),{base:40500*53,bonus:0});
});

test('V11 10 maximum Singularity rewards use 330 distinct card slots and one fee',async t=>{
 const db=await ready(t);
 const {buy,pay,deliver}=setup(db,()=>.9995);
 const pack=current[3];
 const order=await buy(pack.skuId,10,'ten-of-ten');
 assert.equal(order.payTonNano,'999960000000');
 await pay(order);
 for(let n=10;n>0;n--)await deliver(order.orderId,n,pack.blindRewards.at(-1));
 assert.deepEqual(await db.prepare("SELECT count(DISTINCT card_id) n,sum(tier='T5') rare FROM quest_cards WHERE source_kind='CHEST'").first(),{n:330,rare:10});
 assert.deepEqual(await db.prepare("SELECT sum(principal) base,sum(bonus) bonus FROM p0_usage").first(),{base:250000,bonus:750000});
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

test('Before round one a sealed V10 non-winner frees stock on upgrade, unupgraded V11 is denied',async t=>{
 const db=await base(t);
 db.exec('DELETE FROM rounds_cache;UPDATE p0_season SET accepting=1');
 const before=setup(db,()=>0,'v10');
 const after=setup(db,()=>0);
 await assert.rejects(after.buy(current[1].skuId,1,'too-early'));
 assert.equal((await db.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
 assert.equal((await db.prepare('SELECT count(*) n FROM p0_orders').first()).n,0);
 const legacy=await before.buy(old[1].skuId,1,'sealed-legacy');
 await before.pay(legacy,'ad');
 await assert.rejects(before.buy(old[2].skuId,1,'pre-upgrade-blocked'),{code:'CARD_SUPPLY_EXHAUSTED'});
 db.exec('UPDATE p0_season SET accepting=0');
 await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const next=await setup(db,()=>0,'v11',secondBuyer).buy(current[2].skuId,1,'released-legacy');
 assert.equal((await after.vault())[0].reward,null);
 assert.equal((await db.prepare('SELECT count(*) n FROM p0_opened').first()).n,0);
 const pulse=await after.buy(current[0].skuId,1,'pulse-independent');
 assert.equal((await db.prepare('SELECT round FROM p0_orders WHERE order_id=?').bind(pulse.orderId).first()).round,1);
 await after.deliver(legacy.orderId,1,old[1].blindRewards[0]);
 await assert.rejects(after.buy(current[2].skuId,1,'still-held'),{code:'CARD_SUPPLY_EXHAUSTED'});
 assert.equal((await db.prepare('SELECT round FROM p0_orders WHERE order_id=?').bind(next.orderId).first()).round,1);
 assert.equal((await db.prepare('SELECT count(*) n FROM rounds_cache').first()).n,0);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

// Independent ledger checks. These do not call the catalog's reservation calculator.
const usage=db=>db.prepare(`SELECT coalesce(sum(principal),0) base,coalesce(sum(bonus),0) bonus,
 ${[1,2,3,4,5].map(k=>"coalesce(sum(units*json_extract(cards,'$["+k+"]')),0) t"+k).join(',')} FROM p0_usage`).first();
const lockedT5=async db=>(await db.prepare("SELECT coalesce(sum(reserved_count),0) n FROM quest_card_supply_reservations WHERE owner_type='CHEST' AND pool_key='T5_TRADABLE' AND status='RESERVED'").first()).n;
const noReveal=async db=>{
 for(const table of ['p0_opened','presale_box_openings','presale_payouts','quest_card_chest_jobs','quest_cards']){
  assert.equal((await db.prepare('SELECT count(*) n FROM '+table).first()).n,0,table);
 }
};

test('12 different customers can leave ordinary rewards sealed across all three high tiers in round one',async t=>{
 const db=await base(t,1);await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const orders=[];
 for(let n=0;n<12;n++){
   const wallet='0:'+(128+n).toString(16).repeat(32);
   const user=setup(db,()=>0,'v11',wallet),pack=current[n%3+1];
   const order=await user.buy(pack.skuId,1,'separate-'+n);
   assert.equal((await usage(db)).t5,1);
   await user.pay(order,(160+n).toString(16));
   assert.equal(await lockedT5(db),0);
   assert.equal((await usage(db)).t5,0);
   const items=await user.vault();
   assert.equal(items.length,1);
   assert.equal(items[0].status,'SEALED');assert.equal(items[0].reward,null);
   assert.equal(items[0].a9Delivered,false);assert.equal(items[0].cardsDelivered,false);
   orders.push({order,user,pack});
 }
 const totals={base:160000,bonus:0,t1:0,t2:84,t3:28,t4:4,t5:0};
 assert.deepEqual(await usage(db),totals);
 assert.equal(await orders[0].user.sales.repo._presaleOutstandingA9(103,null),160000000000000n);
 await noReveal(db);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
 for(const {order,user,pack} of orders.reverse()){
   await user.deliver(order.orderId,1,pack.blindRewards[0]);
   assert.deepEqual(await usage(db),totals);
 }
 assert.equal((await db.prepare("SELECT count(*) n FROM presale_payouts WHERE status='CONFIRMED'").first()).n,12);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

test('mixed quantity 10: no phantom T5, reservation and bonus unchanged during out-of-order openings',async t=>{
 const db=await ready(t);
 const tickets=[.995,.9995,0,0,0,0,0,0,0,.9995];
 const user=setup(db,()=>tickets.shift()),pack=current[1];
 const order=await user.buy(pack.skuId,10,'ten-mixed');
 assert.deepEqual(await usage(db),{base:25000,bonus:100000,t1:0,t2:100,t3:40,t4:0,t5:10});
 await user.pay(order);
 await noReveal(db);
 const actual={base:25000,bonus:30000,t1:0,t2:37,t3:19,t4:0,t5:2};
 assert.deepEqual(await usage(db),actual);
 assert.equal(await lockedT5(db),2);
 assert.equal(await user.sales.repo._presaleOutstandingA9(103,null),55000000000000n);
 assert.equal((await db.prepare("SELECT spent_raw n FROM promo_budget_ledger WHERE bucket_key='presale_promo'").first()).n,raw(30000));
 for(const n of [10,5,1,4,9,7,3,2,6,8]){
   await user.deliver(order.orderId,n,pack.blindRewards[n===1?4:n===2||n===10?5:0]);
   assert.deepEqual(await usage(db),actual);
   assert.equal(await lockedT5(db)+(await db.prepare("SELECT count(*) n FROM quest_cards WHERE tier='T5'").first()).n,2);
 }
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

test('unsettled paid intent keeps full stock across a failed seal, then releases unused risk exactly once',async t=>{
 const db=await base(t,1);await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const user=setup(db,()=>0),other=setup(db,()=>0,'v11',secondBuyer);
 const order=await user.buy(current[3].skuId,1,'interrupted');
 const full=await usage(db);
 await user.runner.ingestInbound({txHash:'af'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:order.payTonNano,memo:order.memo},101);
 assert.deepEqual(await usage(db),full);
 await assert.rejects(other.buy(current[2].skuId,1,'paid-unsettled'),{code:'CARD_SUPPLY_EXHAUSTED'});
 db.exec("CREATE TRIGGER abort_settlement BEFORE INSERT ON quest_card_events WHEN NEW.event_type='SUPPLY_SETTLE' BEGIN SELECT RAISE(ABORT,'LOCAL_INTERRUPTION');END");
 await assert.rejects(user.runner.queueConfirmedPayouts(102),/LEDGER_RESULT_UNKNOWN/);
 assert.deepEqual(await usage(db),full);
 assert.equal(await lockedT5(db),1);
 assert.equal((await db.prepare('SELECT count(*) n FROM presale_box_items').first()).n,0);
 db.exec('DROP TRIGGER abort_settlement');
 assert.equal(await user.runner.queueConfirmedPayouts(103),1);
 assert.equal(await user.runner.queueConfirmedPayouts(104),0);
 assert.deepEqual(await usage(db),{base:25000,bonus:0,t1:0,t2:10,t3:2,t4:1,t5:0});
 assert.equal(await lockedT5(db),0);
 await noReveal(db);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

test('pre-upgrade sealed T5 keeps its exact right in the next round and cannot be reserved twice',async t=>{
 const db=await base(t,1);db.exec('UPDATE p0_season SET accepting=1');
 const legacy=setup(db,()=>.9995,'v10');
 const order=await legacy.buy(old[1].skuId,1,'old-winner');
 await legacy.pay(order);
 const snap=()=>db.prepare('SELECT * FROM presale_box_items').all();
 const before=await snap();
 db.exec('UPDATE p0_season SET accepting=0');await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 assert.deepEqual(await snap(),before);
 const other=setup(db,()=>0,'v11',secondBuyer);
 assert.equal(await lockedT5(db),1);
 assert.equal((await usage(db)).t5,1);
 await assert.rejects(other.buy(current[1].skuId,1,'old-block'),{code:'CARD_SUPPLY_EXHAUSTED'});
 db.exec("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(2,'OPEN','1','1',1,5000,1)");
 const newer=await other.buy(current[2].skuId,2,'next-two');
 assert.equal((await usage(db)).t5,3);
 await other.pay(newer,'ad');
 assert.equal((await usage(db)).t5,1);
 assert.deepEqual((await snap()).results.filter(r=>r.order_id===order.orderId),before.results);
 await setup(db,()=>0).deliver(order.orderId,1,old[1].blindRewards.at(-1));
 assert.equal((await usage(db)).t5,1);
 assert.equal(await lockedT5(db),0);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

test('after a sealed release concurrent buyers cannot share the same last T5',async t=>{
 const db=await base(t,1);await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 const first=setup(db,()=>0);
 const order=await first.buy(current[1].skuId,1,'original-non-t5');
 await first.pay(order);
 const state=await usage(db);
 const buyers=Array.from({length:12},(_,i)=>setup(db,()=>0,'v11','0:'+(100+i).toString(16).repeat(32)));
 const requests=await Promise.allSettled(buyers.map((u,i)=>u.buy(current[1+i%3].skuId,1,'concurrent-reserve-'+i)));
 assert.equal(requests.filter(x=>x.status==='fulfilled').length,1,requests.map(x=>x.reason?.code||x.status).join(','));
 for(const r of requests)if(r.status==='rejected')assert.equal(r.reason.code,'CARD_SUPPLY_EXHAUSTED');
 assert.equal((await db.prepare('SELECT count(*) n FROM presale_orders').first()).n,2);
 assert.equal((await usage(db)).t5,1);assert.equal(await lockedT5(db),1);
 const winner=requests.find(x=>x.status==='fulfilled').value;
 await first.sales.releaseExpiredOrRefundedReservations(winner.expiresAt+5000);
 await first.sales.releaseExpiredOrRefundedReservations(winner.expiresAt+5001);
 assert.deepEqual(await usage(db),state);assert.equal(await lockedT5(db),0);
 assert.equal((await first.vault())[0].status,'SEALED');
 await noReveal(db);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});

test('unverifiable stored quantity or amount retains the full maximum and fails audit',async t=>{
 const db=await ready(t);
 const user=setup(db,()=>0);
 const order=await user.buy(current[2].skuId,3,'inconsistent');
 const risk=await usage(db);assert.equal(risk.t5,3);
 await user.pay(order);
 const settled=await usage(db);assert.equal(settled.t5,0);
 for(const fault of ["DELETE FROM presale_box_items WHERE box_no=3","UPDATE presale_order_reservations SET settled_bonus_raw='7'"]){
   db.exec('SAVEPOINT restore_good_fixture');
   db.exec(fault);
   assert.deepEqual(await usage(db),risk);
   assert.ok((await checkBusiness(db,network,true)).includes('BUSINESS_LEDGER'));
   db.exec('ROLLBACK TO restore_good_fixture; RELEASE restore_good_fixture');
   assert.deepEqual(await usage(db),settled);
 }
 assert.deepEqual(await checkBusiness(db,network,true),[]);
 db.exec('DROP VIEW p0_usage; CREATE VIEW p0_usage AS SELECT 0 principal,0 bonus,0 units,json_array(0,0,0,0,0,0) cards');
 assert.deepEqual(await checkBusiness(db,network,true),['BUSINESS_SCHEMA']);
 await assert.rejects(user.buy(current[1].skuId,1,'schema-drift-probe'));
 assert.equal((await db.prepare('SELECT count(*) n FROM presale_orders').first()).n,1);
});

test('local workerd D1: sealed non-winner and T5 winner share the same A9 amount across wallets',async t=>{
 const {DB}=await guardedCheckout(t,true,false,true,{chestRewardVersion:'blind-box-v3'});
 await DB.prepare('UPDATE runner_leases SET lease_until=0').run();
 await DB.prepare('UPDATE direct_control SET enabled=0').run();
 await upgradeOperating(DB);await upgradeRealm(DB,network);
 await DB.prepare('UPDATE p0_season SET accepting=1').run();
 const a=setup(DB,()=>.995),b=setup(DB,()=>.9995,'v11',secondBuyer);
 const first=await a.buy(current[1].skuId,1,'workerd-plain');
 await a.pay(first);
 assert.equal((await usage(DB)).t5,0);
 const second=await b.buy(current[1].skuId,1,'workerd-rare');
 await b.pay(second,'ce');
 assert.equal((await usage(DB)).t5,1);
 assert.equal((await usage(DB)).bonus,20000);
 assert.equal(await lockedT5(DB),1);
 assert.equal((await a.vault())[0].reward,null);
 assert.equal((await b.vault())[0].reward,null);
 await assert.rejects(a.buy(current[3].skuId,1,'workerd-no-room'),{code:'CARD_SUPPLY_EXHAUSTED'});
 await b.deliver(second.orderId,1,current[1].blindRewards[5]);
 await a.deliver(first.orderId,1,current[1].blindRewards[4]);
 assert.equal(await lockedT5(DB),0);
 assert.equal((await usage(DB)).t5,1);
 assert.deepEqual(await checkBusiness(DB,network,true),[]);
});

test('53 rounds, 212 stored ordinary draws, no manual openings required to continue selling',async t=>{
 const db=await base(t,1);
 await upgradeRealm(db,network);
 db.exec('UPDATE p0_season SET accepting=1');
 let earliest;
 for(let round=1;round<=53;round++){
   if(round>1)await db.prepare("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(?,'OPEN','1','1',1,5000,1)").bind(round).run();
   for(const [i,pack] of current.entries()){
     const serial=4*(round-1)+i+1;
     const wallet='0:'+serial.toString(16).padStart(64,'0');
     const user=setup(db,()=>0,'v11',wallet);
     const order=await user.buy(pack.skuId,1,'sealed-through-round-'+serial);
     if(serial===2)earliest={user,order,pack};
     await user.pay(order,serial.toString(16).padStart(2,'0'));
   }
   assert.deepEqual(await usage(db),{base:40500*round,bonus:0,t1:round,t2:23*round,t3:7*round,t4:round,t5:0});
   assert.equal(await lockedT5(db),0);
 }
 assert.equal((await db.prepare('SELECT count(*) n FROM presale_box_items WHERE opening_id IS NULL').first()).n,212);
 await noReveal(db);
 assert.equal(await earliest.user.sales.repo._presaleOutstandingA9(105,null),2146500000000000n);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
 const before=await usage(db);
 await earliest.user.deliver(earliest.order.orderId,1,earliest.pack.blindRewards[0]);
 assert.deepEqual(await usage(db),before);
 assert.equal((await db.prepare('SELECT count(*) n FROM presale_box_items WHERE opening_id IS NULL').first()).n,211);
 assert.deepEqual(await checkBusiness(db,network,true),[]);
});
