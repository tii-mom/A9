import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, createMiniflareD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1PromoBudgetLedger } from '../src/promo-budget.mjs';
import { BLIND_CHEST_ARCHIVE } from '../src/chest-engine.mjs';
import { BLIND_CHEST_VERSION, BLIND_CHEST_HISTORY } from '../src/paid-chest-rewards.mjs';
import { ledgerObligations } from '../src/operator-overview.mjs';
import { parseDecimalUnits } from '../src/money.mjs';

const hot='0:'+'11'.repeat(32), buyer='0:'+'22'.repeat(32), inviter='0:'+'33'.repeat(32);
const gold='chest_v3_gold', top='chest_v3_singularity', entry='chest_v3_bronze';
const budget="SELECT spent_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'";
const spend=async db=>BigInt((await db.prepare(budget).first()).spent_raw);
function setup(db,randomFn=()=>0) {
  const budgetLedger=new D1PromoBudgetLedger({db});
  const cards=new D1QuestCardEngine({db});
  const presale=new D1PresaleStore({db, hotWalletAddress:hot, open:true, chestRewardVersion:BLIND_CHEST_VERSION,
    budgetLedger, questCardEngine:cards, randomFn});
  presale.catalog=BLIND_CHEST_ARCHIVE;
  const buy=(skuId,referrerId=null,idempotencyKey=null)=>presale.createOrderIntent(buyer,null,1000,{skuId,referrerId,idempotencyKey});
  const paid=order=>presale.ingestInbound({from:buyer,to:hot,txHash:'ab'.repeat(32),valueNano:order.payTonNano,
    memo:order.memo,utime:1001,finality:'finalized',mcBlockSeqno:2},1001);
  return {presale, cards, buy, paid, budgetLedger};
}

const maximum = {
  chest_v3_bronze: {T1:5,T2:5,T3:1},
  chest_v3_diamond: {T2:10,T3:4},
  chest_v3_gold: {T2:20,T3:10,T4:1},
  chest_v3_singularity: {T2:10,T3:20,T4:2,T5:1},
};
const held = async (db,orderId) => Object.fromEntries((await db.prepare(`SELECT pool_key,reserved_count
  FROM quest_card_supply_reservations WHERE owner_ref=? AND status='RESERVED'`).bind(orderId).all())
  .results.map(row=>[row.pool_key.slice(0,2),row.reserved_count]));
const byTier=rows=>Object.fromEntries(rows.map(({tier,count})=>[tier,count]));
const obligation=async db=>{
  const [o]= (await db.prepare('SELECT * FROM presale_orders').all()).results;
  const result=ledgerObligations([o],[],(await db.prepare('SELECT * FROM presale_payouts').all()).results,assert.fail);
  return BigInt(result.pendingOrderA9Raw);
};
// Exercise the old single-transfer model against its frozen catalogue.
for(const spec of BLIND_CHEST_HISTORY.filter(row=>Object.hasOwn(maximum,row.skuId))) {
  let start=0;
  for (const [index,row] of spec.blindRewards.entries()) {
    const sample=(start+.5)/10000;
    start+=row.weightBps;
    test('D1 '+spec.skuId+' row '+index+' releases only unused funds and cards, repeat payout is inert', async()=>{
      const db=createSqliteD1(index%2 ? MIGRATIONS : FRESH_SCHEMA);
      const {presale,buy,cards,paid}=setup(db,()=>sample);
      const order=await buy(spec.skuId,inviter,'v3-reserve');
      const oid=order.orderId,base=parseDecimalUnits(spec.baseA9),max=parseDecimalUnits(spec.maxA9);
      assert.equal((await buy(spec.skuId,inviter,'v3-reserve')).orderId,oid);
      assert.deepEqual(await held(db,oid),maximum[spec.skuId]);
      assert.deepEqual(await held(db,oid+':ref'),byTier(spec.referralCards));
      assert.equal(await spend(db),max-base);
      assert.equal((await paid(order)).action,'CONFIRM');
      assert.equal(await obligation(db),max);
      const queued=await Promise.all([presale.queueConfirmedPayouts(1002),presale.queueConfirmedPayouts(1002)]);
      assert.equal(queued[0]+queued[1],1);
      assert.equal(await presale.queueConfirmedPayouts(1003),0);
      const bonus=BigInt(row.a9Raw)-base;
      assert.equal(await spend(db),bonus);
      assert.equal(await obligation(db),BigInt(row.a9Raw));
      assert.deepEqual(await held(db,oid),byTier(row.cards));
      assert.deepEqual(await held(db,oid+':ref'),byTier(spec.referralCards));
      const r=await presale.repo.getReservation(oid), p=await presale.repo.getPayout('a9:'+oid);
      assert.equal(r.settledBonusRaw,bonus);
      assert.equal(r.releasedBonusRaw,max-BigInt(row.a9Raw));
      assert.equal(p.amount,row.a9Raw);
      const rec=confirmedA9Fixture(p,hot);
      const confirm=()=>presale.repo.completeA9(p.payoutId,oid,rec.txHash,null,1004,{a9Receipt:rec.a9Receipt});
      assert.equal(await confirm(),true);
      assert.equal(await confirm(),false);
      const job=await db.prepare("SELECT * FROM quest_card_promo_jobs WHERE source_ref=?").bind(oid).first();
      assert.deepEqual(JSON.parse(job.cards_json),spec.referralCards.map(card=>({...card,tradable:true,fusable:true})));
      assert.equal(job.recipient_user_id,inviter);
      assert.equal((await cards.processPendingPromoJobs({nowSec:1005})).completed,1);
      assert.equal((await cards.processPendingPromoJobs({nowSec:1006})).completed,0);
      assert.deepEqual(await held(db,oid+':ref'),{});
      const args={userId:buyer,walletAddress:buyer,skuId:spec.skuId,orderId:oid,
        chestRewardVersion:BLIND_CHEST_VERSION,bonusA9Raw:bonus,requireReservation:true,roundId:1};
      const minted=await cards.mintChestCards(args,1007);
      assert.deepEqual(minted.cards.map(c=>c.tier).sort(),row.cards.flatMap(c=>Array(c.count).fill(c.tier)).sort());
      assert.deepEqual(await held(db,oid),{});
      assert.equal(await spend(db),bonus);
    });
  }
}

for(const mode of ['SQLite','Miniflare']) test(mode+' V3 last T4 is atomic, cancellation releases budget and approvals',async t=>{
  const fixture=mode==='SQLite'?{db:createSqliteD1(FRESH_SCHEMA)}:await createMiniflareD1();
  if(!fixture)return t.skip('Miniflare unavailable');
  if(fixture.dispose)t.after(fixture.dispose);
  const {db}=fixture;
  const {buy,presale,paid}=setup(db);
  await db.prepare("UPDATE quest_card_batch_caps SET minted_count=max_supply-1 WHERE pool_key='T4_TRADABLE'").run();
  await assert.rejects(buy(top),{code:'CARD_SUPPLY_EXHAUSTED'});
  const results=await Promise.allSettled([buy(gold,inviter),buy(gold,inviter)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'CARD_SUPPLY_EXHAUSTED');
  const order=results.find(r=>r.status==='fulfilled').value;
  assert.equal(await spend(db),parseDecimalUnits('430000'));
  await presale.cancelUnpaidOrder(buyer,order.orderId,1001);
  await presale.releaseExpiredOrRefundedReservations(9999);
  assert.equal(await spend(db),0n);
  assert.deepEqual(await held(db,order.orderId),{});
  assert.deepEqual(await held(db,order.orderId+':ref'),{});
  assert.equal((await db.prepare("SELECT reserved_count FROM quest_card_promo_quotas WHERE channel='CHEST_REFERRAL' AND tier='T3'").first()).reserved_count,0);
  const next=await buy(gold);
  assert.equal((await held(db,next.orderId)).T4,1);
  assert.ok((await buy(entry)).orderId);
  assert.equal((await paid(next)).action,'CONFIRM');
  assert.equal(await presale.queueConfirmedPayouts(1002),1);
  assert.equal(await spend(db),parseDecimalUnits('10500'));
  assert.deepEqual(await held(db,next.orderId),{T3:4,T2:10});
  assert.equal((await held(db,(await buy(gold)).orderId)).T4,1);
});

test('V3 buyer channel cap is mandatory once batch revision is installed and independent of invitation quota',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const {buy}=setup(db);
  await db.prepare(`INSERT INTO quest_card_supply_cap_revisions VALUES
    ('batch_1','testnet','{}','test','previous','tx','signer',1,1)`).run();
  await assert.rejects(buy(gold),{code:'CARD_SUPPLY_EXHAUSTED'});
  for (const [tier,count] of Object.entries(maximum[gold])) {
    await db.prepare("INSERT INTO quest_card_supply_budgets VALUES ('batch_1','CHEST',?,?)")
      .bind(tier+'_TRADABLE',count).run();
  }
  const first=await buy(gold,inviter);
  assert.deepEqual(await held(db,first.orderId),maximum[gold]);
  assert.deepEqual(await held(db,first.orderId+':ref'),{T3:1});
  await assert.rejects(buy(gold),{code:'CARD_SUPPLY_EXHAUSTED'});
  assert.equal(await spend(db),parseDecimalUnits('430000'));
});
test('V3 400,000 A9 left gates expensive tiers, invitation cap independent, expiry releases once',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const {buy,presale}=setup(db);
  await db.prepare("UPDATE promo_budget_ledger SET cap_raw=? WHERE bucket_key='presale_promo'").bind(String(parseDecimalUnits('400000'))).run();
  await assert.rejects(buy(gold),{code:'PROMO_BUDGET_EXHAUSTED'});
  await assert.rejects(buy(top),{code:'PROMO_BUDGET_EXHAUSTED'});
  await db.prepare("UPDATE quest_card_promo_quotas SET cap_count=1 WHERE channel='CHEST_REFERRAL' AND tier='T1'").run();
  await assert.rejects(buy(entry,inviter),{code:'PROMO_CARD_QUOTA_EXHAUSTED'});
  assert.equal(await spend(db),0n);
  const one=await buy(entry,buyer), two=await buy('chest_v3_diamond',inviter);
  assert.deepEqual(await held(db,one.orderId+':ref'),{});
  assert.equal(await spend(db),parseDecimalUnits('59500'));
  const expired=await presale.releaseExpiredOrRefundedReservations(two.expiresAt+4000);
  assert.equal(expired.expiredReleased,2);
  assert.equal((await presale.releaseExpiredOrRefundedReservations(two.expiresAt+4001)).releasedRaw,'0');
  assert.equal(await spend(db),0n);
});
test('V3 corrupted maximum reservation rolls payout, draw and budget change back together',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const {buy,presale,paid}=setup(db,()=>0.55);
  const order=await buy(gold);
  await paid(order);
  await db.prepare("UPDATE quest_card_supply_reservations SET reserved_count=1 WHERE pool_key='T3_TRADABLE'").run();
  await assert.rejects(presale.queueConfirmedPayouts(1002),{code:'QUEUE_PAYOUT_CONFLICT'});
  assert.equal(await spend(db),parseDecimalUnits('430000'));
  assert.equal(await presale.repo.getPayout('a9:'+order.orderId),null);
  assert.equal((await presale.repo.getOrder(order.orderId)).bonusRolled,false);
  assert.equal((await presale.repo.getReservation(order.orderId)).bonusStatus,'RESERVED');
});
test('V3 missing promo budget never reinitializes the shared pool or leaves a payable order',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const {buy}=setup(db);
  await db.prepare("DELETE FROM promo_budget_ledger WHERE bucket_key='presale_promo'").run();
  await assert.rejects(buy(entry),{code:'BUDGET_LEDGER_REQUIRED'});
  assert.equal(await db.prepare(budget).first(),null);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,0);
});

test('V3 cap reduced between quote and insert is rechecked atomically',async t=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const {buy}=setup(db),batch=db.batch.bind(db);
  let reduced=false;
  t.mock.method(db,'batch',async stmts=>{
    if(!reduced && stmts[0]._sql.includes('INSERT INTO presale_orders')){
      reduced=true;
      await db.prepare("UPDATE promo_budget_ledger SET cap_raw='1' WHERE bucket_key='presale_promo'").run();
    }
    return batch(stmts);
  });
  await assert.rejects(buy(entry),{code:'PROMO_BUDGET_EXHAUSTED'});
  assert.equal(reduced,true);
  assert.equal(await spend(db),0n);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,0);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM quest_card_supply_reservations').first()).n,0);
});

test('V3 final bonus capacity is shared atomically between racing orders',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const {buy}=setup(db);
  await db.prepare("UPDATE promo_budget_ledger SET spent_raw=CAST(cap_raw-10500000000000 AS TEXT) WHERE bucket_key='presale_promo'").run();
  const results=await Promise.allSettled([buy(entry),buy(entry)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'PROMO_BUDGET_EXHAUSTED');
  assert.equal(await spend(db),parseDecimalUnits('48000000'));
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n,1);
});

for(const mode of ['SQLite','Miniflare']) test(mode+' V9.7 only one order holds the last T5 and other tiers remain open',async t=>{
  const fixture=mode==='SQLite'?{db:createSqliteD1(FRESH_SCHEMA)}:await createMiniflareD1();
  if(!fixture)return t.skip('Miniflare unavailable');
  if(fixture.dispose)t.after(fixture.dispose);
  const {db}=fixture;
  const {buy,presale,paid}=setup(db);
  await db.prepare("UPDATE quest_card_batch_caps SET minted_count=max_supply-1 WHERE pool_key='T5_TRADABLE'").run();
  const pair=await Promise.allSettled([buy(top),buy(top)]);
  assert.equal(pair.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(pair.find(r=>r.status==='rejected').reason.code,'CARD_SUPPLY_EXHAUSTED');
  const order=pair.find(r=>r.status==='fulfilled').value;
  assert.equal((await held(db,order.orderId)).T5,1);
  assert.ok((await buy(gold)).orderId);
  await presale.cancelUnpaidOrder(buyer,order.orderId,1001);
  await presale.releaseExpiredOrRefundedReservations(1002);
  const normal=await buy(top);
  assert.equal((await paid(normal)).action,'CONFIRM');
  await presale.queueConfirmedPayouts(1002);
  assert.equal((await held(db,normal.orderId)).T5,undefined);
  assert.equal((await held(db,(await buy(top)).orderId)).T5,1);
});
