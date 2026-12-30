import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {freshSchema} from '../../../backend/db/build-fresh.mjs';
import {createRunnerD1Client,createSqliteFileD1} from '../../../backend/src/d1-http-client.mjs';
import {D1PresaleStore} from '../../../backend/src/d1-growth-store.mjs';
import {D1PromoBudgetLedger} from '../../../backend/src/promo-budget.mjs';
import {D1QuestCardEngine} from '../../../backend/src/d1-quest-card-store.mjs';
import {BLIND_CHEST_VERSION} from '../../../backend/src/paid-chest-rewards.mjs';
import {retryPaidChestCardJobs} from '../../../backend/src/presale-hotwallet.mjs';
import {openVault,listVault} from '../../../backend/src/blind-vault.mjs';
import {confirmedA9Fixture} from '../../../backend/tests/helpers/a9-receipt.mjs';
import {bridge} from '../d1-bridge.mjs';

import {reviewedScripts} from '../../../backend/db/init-local.mjs';
import {upgrade} from '../../../backend/db/drafts/direct-upgrade.mjs';
import {upgradeOperating} from '../../../backend/db/business/operating.mjs';
import {checkStandaloneD1} from '../../../backend/src/v175/database.mjs';

function setup(t) {
  const db=createSqliteFileD1(':memory:');
  t.after(()=>db.close());
  db.exec(freshSchema());
  db.exec(readFileSync(new URL('../../../backend/migrations/0051_presale_box_vault.sql',import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('../../../backend/migrations/0052_presale_box_reward_id.sql',import.meta.url),'utf8'));
  return stores(db, 'testnet', 'buyer');
}

function stores(db, network, accountId, businessNetwork = null) {
  const seller='0:'+'22'.repeat(32), buyer='0:'+'33'.repeat(32);
  const owner={walletKey:buyer,network,accountId:accountId ?? buyer};
  const client=createRunnerD1Client((url,init)=>bridge(new Request(url,init),db,'live',network),network);
  const master='0:'+'a2'.repeat(32);
  const engine=store=>new D1PresaleStore({db:store,hotWalletAddress:seller,open:true,network,businessNetwork,
    jettonMasterAddress:master,chestRewardVersion:BLIND_CHEST_VERSION,
    budgetLedger:new D1PromoBudgetLedger({db:store}),randomFn:()=>0.995});
  return {db,client,buyer,seller,owner,sales:engine(db),runner:engine(client)};
}

test('V10 ten maximum Singularity rewards use one payment, ten individual transfers and 330 unique card slots',async t=>{
  const {db,client,buyer,seller,owner,sales,runner}=setup(t);
  const {orderId,payTonNano,memo}=await sales.createOrderIntent(buyer,null,100,{
    skuId:'chest_v3_prism',tgUserId:'buyer',quantity:10});
  assert.equal(payTonNano,'999960000000');
  await runner.ingestInbound({txHash:'ab'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:payTonNano,memo},101);
  await runner.queueConfirmedPayouts(102);
  const items=Array.from({length:10},(_,n)=>({orderId,number:n+1}));
  await assert.rejects(openVault(sales,owner,items,'full-batch',103),{code:'INVALID_BOX_SELECTION'});
  const pending=[];
  for (const item of items) {
    const opened=await openVault(sales,owner,[item],'single-open-'+item.number,103);
    const p=await runner.repo.getPayout('a9:'+opened.openingId);
    assert.equal(p.amount,'1100000000000000');
    pending.push(p);
  }
  assert.equal(new Set(pending.map(p=>p.queryId)).size,10);
  for (const p of pending.reverse()) {
    const receipt=confirmedA9Fixture(p,seller);
    await runner._markConfirmed(p,receipt.txHash,104,null,null,receipt.a9Receipt);
  }
  const cards=new D1QuestCardEngine({db:client});
  for (const nowSec of [110,210]) await retryPaidChestCardJobs({db:client,questCardEngine:cards,nowSec});
  const list=await listVault(sales.repo,owner);
  assert.equal(list.length,10);
  assert.ok(list.every(b=>b.status==='DELIVERED'));
  assert.equal((await db.prepare("SELECT count(*) n FROM presale_payouts WHERE status='CONFIRMED'").first()).n,10);
  const rows=await db.prepare('SELECT tier, count(DISTINCT card_id) n FROM quest_cards GROUP BY tier ORDER BY tier').all();
  assert.deepEqual(rows.results.map(r=>[r.tier,r.n]),[['T2',100],['T3',200],['T4',20],['T5',10]]);
  assert.equal((await db.prepare('SELECT SUM(reserved_count) n FROM quest_card_supply_reservations').first()).n,0);
});

test('V9.1 private bridge pays selected boxes only, recovers interrupted T4 issuance and settles referral once',async t=>{
  const {db,client,buyer,seller,owner,sales,runner}=setup(t);
  const {orderId,payTonNano,memo}=await sales.createOrderIntent(buyer,null,100,{
    skuId:'chest_v3_prism',tgUserId:'buyer',referrerId:'0:'+'56'.repeat(32),quantity:2});
  const notices=[],assists=[];
  runner.broadcaster={broadcastWhaleExchange:async ({order})=>notices.push(order.orderId)};
  runner.chestEngine={creditPaidReferralAssist:async ({orderId})=>assists.push(orderId)};
  assert.equal(payTonNano,'200040000000');
  await runner.ingestInbound({txHash:'ac'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:payTonNano,memo},101);
  await runner.queueConfirmedPayouts(102);
  assert.equal((await listVault(sales.repo,owner)).length,2);
  assert.equal((await listVault(sales.repo,{...owner,accountId:'someone'})).length,0);
  await assert.rejects(openVault(sales,{...owner,network:'mainnet'},[{orderId,number:1}],'bad-net-1',103));
  const cards=new D1QuestCardEngine({db:client});
  const retry=nowSec=>retryPaidChestCardJobs({db:client,questCardEngine:cards,nowSec});
  const send=async (number,now)=>{
    const opened=await openVault(sales,owner,[{orderId,number}],'bridge-open-'+number,now);
    const p=await runner.repo.getPayout('a9:'+opened.openingId);
    assert.equal(p.amount,'1100000000000000');
    await runner._markConfirmed(p,confirmedA9Fixture(p,seller).txHash,now+1,null,null,confirmedA9Fixture(p,seller).a9Receipt);
  };
  await send(2,104);
  assert.equal(notices.length+assists.length,0);
  const mint=cards.mintCard.bind(cards);
  let n=0;
  cards.mintCard=(...args)=>{if (++n===3) throw Error('simulated interruption');return mint(...args);};
  await retry(106);
  assert.equal((await db.prepare('SELECT count(*) n FROM quest_cards').first()).n,2);
  assert.equal((await db.prepare('SELECT count(*) n FROM quest_card_promo_jobs').first()).n,0);
  await retry(180);
  const after=await listVault(sales.repo,owner);
  assert.equal(after[0].status,'SEALED');
  assert.equal(after[1].status,'DELIVERED');
  await send(1,181);
  assert.deepEqual(notices,[orderId]);
  assert.deepEqual(assists,[orderId]);
  await retry(185);
  await retry(186);
  assert.equal((await cards.processPendingPromoJobs({nowSec:190})).completed,1);
  assert.equal((await cards.processPendingPromoJobs({nowSec:191})).completed,0);
  const count=async source=>(await db.prepare('SELECT count(*) n FROM quest_cards WHERE source_kind=?').bind(source).first()).n;
  await db.prepare("UPDATE quest_card_chest_jobs SET attempts=20,status='PENDING'").run();
  await retry(200);
  assert.equal((await db.prepare('SELECT status FROM quest_card_chest_jobs').first()).status,'DONE');
  await db.prepare("UPDATE quest_card_chest_jobs SET attempts=20,status='PENDING'").run();
  await db.prepare("UPDATE quest_card_chest_drop_plans SET card_id=NULL,status='PLANNED' WHERE slot_index=0").run();
  await retry(210);
  assert.equal((await db.prepare('SELECT status FROM quest_card_chest_jobs').first()).status,'NEEDS_REVIEW');
  assert.equal(await count('CHEST'),66);
  assert.equal(await count('CHEST_REFERRAL'),4);
  assert.equal((await db.prepare('SELECT SUM(reserved_count) n FROM quest_card_supply_reservations').first()).n,0);
});

test('a previously quoted Singularity still settles out of order with its original 32 slots and no extra T5',async t=>{
  const {BLIND_CHEST_ARCHIVE}=await import('../../../backend/src/chest-engine.mjs');
  const {db,client,buyer,seller,owner,sales,runner}=setup(t);
  const old='chest_v3_legendary',active=sales.catalog;
  const buy=()=>sales.createOrderIntent(buyer,null,100,{skuId:old,tgUserId:'buyer',quantity:2});
  await assert.rejects(buy(),{code:'UNKNOWN_SKU'});
  // Simulate the earlier shop only when obtaining the quote. Use the current
  // runner and the current shop for payment, storage, both reveals and retries.
  sales.catalog={[old]:BLIND_CHEST_ARCHIVE[old]};
  const {orderId,payTonNano,memo}=await buy();
  sales.catalog=active;
  await runner.ingestInbound({txHash:'ad'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:payTonNano,memo},101);
  await runner.queueConfirmedPayouts(102);
  const engine=new D1QuestCardEngine({db:client});
  for (const [number,now] of [[2,105],[1,205]]){
    const opening=await openVault(sales,owner,[{orderId,number}],'legacy-open-'+number,now);
    const payout=await runner.repo.getPayout('a9:'+opening.openingId);
    const proof=confirmedA9Fixture(payout,seller);
    await runner._markConfirmed(payout,proof.txHash,now+1,null,null,proof.a9Receipt);
    await retryPaidChestCardJobs({db:client,questCardEngine:engine,nowSec:now+2});
    const row=await db.prepare("SELECT min(slot_index) first,max(slot_index) last,count(*) n FROM quest_card_chest_drop_plans WHERE status='MINTED'").first();
    assert.deepEqual(row,{first:number===2?32:0,last:63,n:number===2?32:64});
  }
  assert.equal((await db.prepare("SELECT count(*) n FROM quest_cards WHERE tier='T5'").first()).n,0);
  assert.equal((await listVault(sales.repo,owner)).filter(i=>i.status==='DELIVERED').length,2);
});

// Offline, synthetic mainnet profile. No wallet, broadcast or external service.
for (const round of [10, 11, 27, 53]) test('S53 receipt, card and retry in round ' + round, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No network'));
  const db = createSqliteFileD1(':memory:');
  t.after(() => db.close());
  const network = 'mainnet';
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  for (const {name, sql} of reviewedScripts(4)) {
    db.exec(sql);
    await db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(name).run();
  }
  await upgrade(db);
  await upgradeOperating(db);
  const check = () => checkStandaloneD1(db, {businessNetwork: network});
  assert.deepEqual(await check(), []);
  const {buyer, seller, owner, client, sales, runner} = stores(db, network, null, network);
  const existing = round === 11 || round === 27;
  if (existing) await db.prepare("INSERT INTO p0_balances(account,wallet,available) VALUES(?,?,'0')").bind(buyer,buyer).run();
  await db.prepare("INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at) VALUES(?,'OPEN','1','1',1,5000,1)").bind(round).run();
  db.exec('UPDATE p0_season SET accepting=1');
  const {orderId,payTonNano,memo} = await sales.createOrderIntent(buyer,null,100,{
    skuId: 'chest_v3_bronze', tgUserId: buyer, quantity: 1, idempotencyKey: 'offline-receipt',
    referrerId: '0:' + '56'.repeat(32),
  });
  db.exec('UPDATE p0_season SET accepting=0');
  await runner.ingestInbound({txHash:'ab'.repeat(32),finality:'finalized',from:buyer,to:seller,valueNano:payTonNano,memo},101);
  await runner.queueConfirmedPayouts(102);
  const opened = await openVault(sales,owner,[{orderId,number:1}],'offline-opening',103);
  const payout = await runner.repo.getPayout('a9:' + opened.openingId);
  const receipt = confirmedA9Fixture(payout,seller,{chainId:'-239'});
  const confirm = () => runner._markConfirmed(payout,receipt.txHash,104,null,null,receipt.a9Receipt);
  await confirm();
  await assert.rejects(confirm(), {code:'BOX_REVIEW_REQUIRED'});
  const cards = new D1QuestCardEngine({db:client});
  for (const nowSec of [110, 210]) await retryPaidChestCardJobs({db:client,questCardEngine:cards,nowSec});
  assert.equal((await listVault(sales.repo,owner))[0].status,'DELIVERED');
  assert.equal((await cards.processPendingPromoJobs({nowSec:220})).completed,1);
  assert.equal((await cards.processPendingPromoJobs({nowSec:221})).completed,0);
  const result = await db.prepare(`SELECT
    (SELECT round FROM p0_orders) AS round,
    (SELECT count(*) FROM presale_payouts) AS payouts,
    (SELECT count(*) FROM presale_payouts WHERE status='CONFIRMED') AS confirmed,
    (SELECT count(*) FROM presale_box_openings WHERE recipient_tx_hash IS NOT NULL) AS openings,
    (SELECT count(*) FROM p0_box_credits) AS credits,
    (SELECT count(*) FROM p1_deferred_credit WHERE posted=0) AS deferred,
    (SELECT count(*) FROM quest_cards WHERE source_kind='CHEST') AS buyer,
    (SELECT count(*) FROM quest_cards WHERE source_kind='CHEST_REFERRAL') AS referral`).first();
  assert.deepEqual(result,{round,payouts:1,confirmed:1,openings:1,credits:+existing,deferred:+!existing,buyer:1,referral:2});
  assert.deepEqual(await check(), []);
  await assert.rejects(client.prepare('SELECT changes() AS affected').first(), /STATEMENT_DENIED/);
  await assert.rejects(client.prepare('SELECT round FROM p0_orders').first(), /STATEMENT_DENIED/);
});
