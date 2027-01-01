// Independent expected values. Synthetic receipts; local in-memory D1, no external wallet.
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
import {BLIND_CHEST_TIERS as old, REALM_S53_TIERS as current} from '../src/paid-chest-rewards.mjs';
const network='mainnet', seller='0:'+'22'.repeat(32), buyer='0:'+'33'.repeat(32);
const secondBuyer='0:'+'44'.repeat(32);
async function base(t,round=53,path=":memory:"){
 t?.mock.method(globalThis,'fetch',()=>assert.fail('External call'));
 const db=createSqliteFileD1(path);db.localInventoryLab=true;
 t?.after(()=>db.close());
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
 const buy=(skuId,quantity,key,opts={})=>sales.createOrderIntent(wallet,null,200100,
   {skuId,quantity,tgUserId:wallet,idempotencyKey:key,...opts});
 const pay=async(order,tx='ab')=>{
   await runner.ingestInbound({txHash:tx.repeat(32),finality:'finalized',from:wallet,to:seller,valueNano:order.payTonNano,memo:order.memo},200101);
   assert.equal(await runner.queueConfirmedPayouts(200102),1);
   assert.equal(await runner.queueConfirmedPayouts(200103),0);
 };
 const cards=new D1QuestCardEngine({db:client});
 const deliver=async(orderId,number,reward)=>{
   const key='open-'+orderId+'-'+number;
   const open=()=>openVault(sales,owner,[{orderId,number}],key,200110+number);
   const opened=await open();
   assert.equal((await open()).openingId,opened.openingId);
   const payout=await runner.repo.getPayout('a9:'+opened.openingId);
   assert.equal(String(payout.amount),reward.a9Raw);
   const receipt=confirmedA9Fixture(payout,seller,{chainId:'-239'});
   const confirm=()=>runner._markConfirmed(payout,receipt.txHash,200140+number,null,null,receipt.a9Receipt);
   await confirm();await assert.rejects(confirm(),{code:'BOX_REVIEW_REQUIRED'});
   for(const nowSec of [200210,200310])await retryPaidChestCardJobs({db:client,questCardEngine:cards,nowSec});
   const b=(await listVault(sales.repo,owner)).find(r=>r.orderId===orderId&&r.number===number);
   assert.equal(b.status,'DELIVERED');
   assert.deepEqual(b.reward.cards,reward.cards);assert.equal(b.reward.rewardId,reward.rewardId);
 };
 return {sales,buy,pay,deliver,cards,runner,vault:()=>listVault(sales.repo,owner)};
}
export {base,setup,current,old,network,seller,buyer,secondBuyer,upgradeRealm,checkBusiness};

import {upgradeInventory,vector} from '../db/business/inventory-upgrade.mjs';
import {issueFace,importDecision} from '../db/business/inventory-governance.mjs';
export const policy={kind:'policy',base:200000000,bonus:48000000,firstBase:500,firstBonus:4500,quotas:[]};
export function issue(batch,a,opts={}){
 const counts=vector(a);
 return {kind:'issue',batch,counts,buyer:counts,referral:counts,face:issueFace(counts),first:1,last:53,ends:null,...opts};
}
export async function proposal(db,fields){
 const prev=await db.prepare('SELECT seq,digest FROM inv_receipts ORDER BY seq DESC LIMIT 1').first();
 return {seq:prev.seq+1,previous:prev.digest,issued:190000,effective:200000,announced:1,...fields};
}
export const trust={network,now:200000,verify:async({network,digest})=>({synthetic:true,approved:true,published:true,anchored:true,owners:3,verifiedOwners:['lab1','lab2'],digest,network})};
export async function enact(db,spec){
 const doc=await proposal(db,spec);
 return importDecision(db,doc,'simulation-'+doc.seq,trust);
}
export async function ready(t,r=1,path){
 const db=await base(t,r,path);
 await upgradeRealm(db,network);
 await upgradeInventory(db,network);
 await enact(db,policy);
 db.exec('UPDATE p0_season SET accepting=1');
 return db;
}


// A second committed activity occupies the complement. This never edits caps,
// manufactures delivered cards or impersonates a real buyer.
export async function pressure(db,free){
 for(const [tier,left] of Object.entries(free)){
  const pool=tier+'_TRADABLE';
  const c=await db.prepare("SELECT free FROM inv_balance WHERE batch_id='batch_1' AND pool_key=?").bind(pool).first();
  assert.ok(c.free>=left);
  if(c.free===left)continue;
  await db.prepare("INSERT INTO quest_card_supply_reservations VALUES('batch_1',?,'WARMUP_POOL',?,1,?,?,'RESERVED',200000,200000)")
   .bind(pool,'simulated-activity-'+tier,c.free-left,c.free-left).run();
 }
}
export async function round(db,r){
 await db.prepare("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(?,'OPEN','1','1',1,5000,1)").bind(r).run();
}
