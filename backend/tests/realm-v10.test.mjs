// Isolated SQLite and workerd fixtures. All balances and receipts are synthetic.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readVaultActivity } from '../src/vault-activity.mjs';
import { createSqliteD1, createMiniflareD1, FRESH_SCHEMA } from './helpers/test-env.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1PromoBudgetLedger } from '../src/promo-budget.mjs';
import { BLIND_CHEST_VERSION, BLIND_CHEST_TIERS, REALM_V10_SKUS, sealedReward, vaultCardSlots } from '../src/paid-chest-rewards.mjs';
import { retryPaidChestCardJobs } from '../src/presale-hotwallet.mjs';
import { listVault, openVault } from '../src/blind-vault.mjs';

const seller='0:'+'22'.repeat(32), buyer='0:'+'33'.repeat(32);
const owner={walletKey:buyer,accountId:'test-owner',network:'testnet'};
function shop(db,randomFn) {
  const engine=new D1PresaleStore({db,open:true,network:owner.network,hotWalletAddress:seller,
    jettonMasterAddress:'0:'+'a2'.repeat(32),chestRewardVersion:BLIND_CHEST_VERSION,
    budgetLedger:new D1PromoBudgetLedger({db}),randomFn});
  const buy=(skuId,quantity,key)=>engine.createOrderIntent(buyer,null,100,
    {skuId,quantity,tgUserId:owner.accountId,idempotencyKey:key});
  const pay=async({memo,payTonNano})=>{
    await engine.ingestInbound({txHash:'ab'.repeat(32),finality:'finalized',from:buyer,to:seller,
      valueNano:payTonNano,memo},101);
    assert.equal(await engine.queueConfirmedPayouts(102),1);
    assert.equal(await engine.queueConfirmedPayouts(103),0);
  };
  return {engine,buy,pay};
}
const held=async (db,orderId)=>(await db.prepare(`SELECT reserved_count AS n FROM quest_card_supply_reservations
  WHERE owner_ref=? AND pool_key='T5_TRADABLE'`).bind(orderId).first())?.n ?? 0;

test('V10 exact weighted rates and zero ambiguity across archived and current awards',()=>{
  assert.deepEqual(BLIND_CHEST_TIERS.map(p=>p.blindRewards.reduce((sum,r)=>
    sum+(r.cards.some(c=>c.tier==='T5') ? r.weightBps : 0),0)),[0,10,50,300]);
  for (const [i,p] of BLIND_CHEST_TIERS.entries()) {
    if (!i) continue;
    for (const [j,r] of p.blindRewards.entries()) {
      assert.equal(r.rewardId,j+1);
      assert.equal(sealedReward(p.skuId,r.a9Raw,r.rewardId),r);
      assert.equal(sealedReward(p.skuId,r.a9Raw),null);
      assert.equal(sealedReward(p.skuId,r.a9Raw,String(r.rewardId)),null);
      assert.equal(sealedReward(p.skuId,p.blindRewards[0].a9Raw,2),null);
      if (r.cards.some(c=>c.tier==='T5')) assert.equal(r.cards[0].tier,'T5');
    }
  }
  assert.equal(sealedReward('chest_v3_singularity','350000000000000',6),null);
  assert.equal(sealedReward('chest_v3_singularity','350000000000000').cards[0].tier,'T4');
  assert.equal(sealedReward('chest_v3_singularity','1100000000000000').cards[0].tier,'T5');
  assert.equal(sealedReward('chest_v3_legendary','1100000000000000').cards[0].tier,'T4');
});

for (const pack of BLIND_CHEST_TIERS.slice(1)) test('V10 '+pack.skuId+' stores every outcome, reveals in reverse, recovers the exact slots once',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA);
  const rows=pack.blindRewards;
  let ticket=0,draws=0;
  const {engine,buy,pay}=shop(db,()=>{
    const result=(ticket+0.5)/10000;
    ticket+=rows[draws++].weightBps;
    return result;
  });
  await assert.rejects(buy(pack.skuId,undefined,'bad-request'),{code:'INVALID_BOX_QUANTITY'});
  const order=await buy(pack.skuId,rows.length,'v10-order');
  const {orderId}=order;
  assert.equal((await buy(pack.skuId,rows.length,'v10-order')).orderId,orderId);
  assert.equal(await held(db,orderId),rows.length);
  const corrupt=db.prepare('INSERT INTO presale_box_items(order_id,box_no,a9_raw,reward_id) VALUES(?,1,?,?)');
  for (const id of [null,0,2,9]) await assert.rejects(corrupt.bind(orderId,rows[0].a9Raw,id).run(),/BOX_REWARD_INVALID/);
  await pay(order);
  const {results}=await db.prepare('SELECT a9_raw, reward_id FROM presale_box_items ORDER BY box_no').all();
  assert.deepEqual(results,rows.map(r=>({a9_raw:r.a9Raw,reward_id:r.rewardId})));
  const twin=rows.find((r,j)=>j>0 && rows[j-1].a9Raw===r.a9Raw);
  await assert.rejects(db.prepare('UPDATE presale_box_items SET reward_id=? WHERE box_no=?')
    .bind(twin.rewardId-1,twin.rewardId).run(),/BOX_REWARD_IMMUTABLE/);
  await assert.rejects(db.prepare('INSERT OR REPLACE INTO presale_box_items(order_id,box_no,a9_raw,reward_id) VALUES(?,?,?,?)')
    .bind(orderId,twin.rewardId,twin.a9Raw,twin.rewardId-1).run(),/BOX_REWARD_INVALID/);
  assert.equal(await held(db,orderId),rows.filter(r=>r.cards[0].tier==='T5').length);
  const sealed=await listVault(engine.repo,owner);
  assert.ok(sealed.every(b=>b.status==='SEALED' && b.reward===null && !('reward_id' in b) && !('rewardId' in b)));
  assert.equal((await db.prepare('SELECT count(*) n FROM presale_payouts').first()).n,0);
  const cards=new D1QuestCardEngine({db});
  const mint=nowSec=>retryPaidChestCardJobs({db,questCardEngine:cards,nowSec});
  // An authenticated account ID need not be the canonical wallet string.
  const history = patch => readVaultActivity(db,{...owner,category:'chest',ledger:true,...patch});
  let issued=0;
  for (const row of rows.toReversed()) {
    const number=row.rewardId, items=[{orderId,number}], key='open-next-'+number;
    const now=200+100*(rows.length-number);
    const opened=await openVault(engine,owner,items,key,now);
    const expected={rewardId:number,a9Raw:row.a9Raw,cards:row.cards.map(({tier,count})=>({tier,count}))};
    assert.deepEqual(opened.boxes[0].reward,expected);
    assert.deepEqual(await openVault(engine,owner,items,key,now+1),opened);
    await assert.rejects(openVault(engine,owner,items,key+'-other',now+2),{code:'BOX_ALREADY_OPENED'});
    const payout=await engine.repo.getPayout('a9:'+opened.openingId);
    assert.equal(payout.amount,row.a9Raw);
    const receipt=confirmedA9Fixture(payout,seller);
    await engine._markConfirmed(payout,receipt.txHash,now+3,null,null,receipt.a9Receipt);
    await mint(now+4);
    await mint(now+5);
    const stride=vaultCardSlots(pack.skuId);
    const {results:slots}=await db.prepare(`SELECT tier, status FROM quest_card_chest_drop_plans
      WHERE order_id=? AND slot_index BETWEEN ? AND ? ORDER BY slot_index`)
      .bind(orderId,(number-1)*stride,number*stride-1).all();
    assert.deepEqual(slots,row.cards.flatMap(({count,tier})=>Array(count).fill({tier,status:'MINTED'})));
    issued+=slots.length;
    const {items:entries}=await history();
    assert.equal(entries[0].detail.cardCount,issued);
    assert.equal(entries[0].detail.boxReceipts.length,rows.length-number+1);
    assert.equal((await history({accountId:buyer})).items.length,0);
    assert.equal((await history({network:'mainnet'})).items.length,0);
  }
  assert.equal(draws,rows.length);
  assert.equal(await held(db,orderId),0);
  assert.ok((await listVault(engine.repo,owner)).every(box=>box.status==='DELIVERED'));
  assert.equal((await db.prepare('SELECT count(*) n FROM presale_payouts').first()).n,rows.length);
});

for(const workerd of [false,true]) test('V10 last T5 shared by three SKUs, no silent downgrade, Pulse unaffected. workerd='+workerd,async t=>{
  const fixture=workerd ? await createMiniflareD1() : {db:createSqliteD1(FRESH_SCHEMA)};
  if (!fixture) return t.skip('Miniflare unavailable');
  if (fixture.dispose) t.after(fixture.dispose);
  const {db}=fixture;
  const {engine,buy,pay}=shop(db,()=>0.1);
  await db.prepare("UPDATE quest_card_batch_caps SET minted_count=max_supply-1 WHERE pool_key='T5_TRADABLE'").run();
  const attempts=await Promise.allSettled(REALM_V10_SKUS.map(sku=>buy(sku,1)));
  assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1);
  for(const a of attempts.filter(a=>a.status==='rejected')) assert.equal(a.reason.code,'CARD_SUPPLY_EXHAUSTED');
  const winner=attempts.find(a=>a.status==='fulfilled').value;
  assert.equal(await held(db,winner.orderId),1);
  assert.ok((await buy('chest_v3_bronze',1)).orderId);
  await pay(winner);
  assert.equal(await held(db,winner.orderId),0);
  assert.ok((await buy('chest_v3_prism',1)).orderId);
  assert.equal((await listVault(engine.repo,owner))[0].status,'SEALED');
});

test('V10 checkout refuses the old vault schema before any funds or holds are involved',async()=>{
  const db=createSqliteD1(FRESH_SCHEMA.slice(0,-1));
  const {buy}=shop(db,()=>0);
  await assert.rejects(buy('chest_v3_prism',1),{code:'BOX_VAULT_UNAVAILABLE'});
  assert.equal((await db.prepare('SELECT count(*) n FROM presale_orders').first()).n,0);
  assert.equal((await db.prepare('SELECT count(*) n FROM quest_card_supply_reservations').first()).n,0);
  assert.ok((await buy('chest_v3_bronze',1)).orderId);
});
