import { BLIND_CHEST_ARCHIVE } from '../src/chest-engine.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLIND_CHEST_VERSION, BLIND_CHEST_HISTORY } from '../src/paid-chest-rewards.mjs';
import {
  buildChestDropPlanSlots, chestPlanShapes, QuestCardEngine, CHEST_REFERRAL_CARD_REWARDS, GENESIS_BATCH_1_CAPS,
} from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { activateCapRevision } from '../src/card-supply-revision.mjs';
import { maximumChestCardRequirements } from '../src/chest-card-inventory.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1PromoBudgetLedger, MemoryPromoBudgetLedger } from '../src/promo-budget.mjs';
import { PresaleHotWalletEngine, retryPaidChestCardJobs } from '../src/presale-hotwallet.mjs';
import { createMiniflareD1, createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';

const wallet = '0:' + '12'.repeat(32);
const seller = '0:' + '34'.repeat(32);
const inviter = '0:' + '56'.repeat(32);
const raw = n => BigInt(n) * 1_000_000_000n;
const noDraw = () => assert.fail('the card worker must never redraw the paid result');
const review = { code: 'CHEST_RECONCILIATION_REQUIRED' };
const expand = counts => Object.entries(counts).flatMap(([tier, n]) => Array(n).fill(tier));

// Independent V3 acceptance table. A9 values include the floor, even for a zero bonus.
const offers = [
  ['bronze', 'T1', 2, [
    [2000, {T2:2}], [2500, {T2:3}], [3000, {T2:3,T1:5}], [4000, {T2:5}], [12500, {T3:1}],
  ]],
  ['diamond', 'T2', 2, [
    [11000, {T3:1,T2:1}], [12000, {T3:1,T2:3}], [20000, {T3:2,T2:1}], [30000, {T3:2,T2:10}], [60000, {T3:4,T2:10}],
  ]],
  ['gold', 'T3', 1, [
    [70000, {T3:4,T2:10}], [75000, {T3:5,T2:20}], [100000, {T4:1}], [110000, {T4:1,T3:1}],
    [150000, {T4:1,T3:5}], [500000, {T4:1,T3:10}],
  ]],
  ['singularity', 'T3', 2, [
    [150000, {T4:1,T3:2,T2:10}], [155000, {T4:1,T3:4,T2:10}], [165000, {T4:1,T3:7,T2:10}],
    [205000, {T4:1,T3:9,T2:10}], [350000, {T4:2,T3:5,T2:10}], [1100000, {T5:1,T4:2,T3:20,T2:10}],
  ]],
];

for (const [tier, refTier, refCount, rows] of offers) {
  const skuId = 'chest_v3_' + tier;
  test('V3 ' + tier + ' derives each immutable buyer plan and separate invitation reward', async () => {
    const engine = new QuestCardEngine();
    await engine.setRoundSupplyCap({ roundId: 1, tier: 'T4', maxSupply: 0 });
    assert.deepEqual(CHEST_REFERRAL_CARD_REWARDS[skuId], [{tier:refTier, count:refCount, tradable:true, fusable:true}]);
    const products = BLIND_CHEST_HISTORY.find(x => x.skuId === skuId).blindRewards;
    assert.deepEqual(products.map(row => row.a9Raw), rows.map(([total]) => String(raw(total))));
    const max = maximumChestCardRequirements(skuId, BLIND_CHEST_VERSION);
    for (const t of Object.keys(max)) assert.equal(max[t], Math.max(...rows.map(([, counts]) => counts[t] ?? 0)));
    for (const [total, counts] of rows) {
      const expected = expand(counts);
      const bonusA9Raw = raw(total - rows[0][0]);
      const args = { userId: 'buyer', orderId: skuId + total, walletAddress: wallet, skuId, bonusA9Raw,
        chestRewardVersion: BLIND_CHEST_VERSION, inFirst6h: true, roundId: 1, randomFn: noDraw };
      const slots = buildChestDropPlanSlots(args);
      assert.deepEqual(slots.map(x => x.tier), expected);
      assert.ok(slots.every(x => !x.isBonus && !x.enforceSupplyCap));
      assert.deepEqual(chestPlanShapes(skuId, BLIND_CHEST_VERSION, bonusA9Raw), [expected.map(t => [t, 0])]);
      const result = await engine.mintChestCards(args, 200);
      assert.deepEqual(result.cards.map(c => c.tier), expected);
      assert.equal(result.rareDropped, !!counts.T4);
      assert.ok(result.cards.every(c => c.tradable && c.fusable===(c.tier!=='T5') && c.sourceKind === 'CHEST'));
      const retry = await engine.mintChestCards({ ...args, bonusA9Raw: String(bonusA9Raw), inFirst6h: false }, 500);
      assert.equal(retry.newlyMintedCount, 0);
      assert.deepEqual(retry.cards, result.cards);
      const swapped = bonusA9Raw ? 0n : raw(rows[1][0] - rows[0][0]);
      await assert.rejects(engine.mintChestCards({ ...args, bonusA9Raw: swapped }), review);
      await assert.rejects(engine.mintChestCards({ ...args, walletAddress: inviter }), review);
    }
  });
}

test('V3 fails closed on invalid or missing results and never skips unavailable T4', async () => {
  const engine = new QuestCardEngine();
  const args = { userId:'buyer', walletAddress:wallet, orderId:'missing', skuId:'chest_v3_singularity',
    chestRewardVersion:BLIND_CHEST_VERSION, randomFn:noDraw };
  for (const bonusA9Raw of [null, undefined, 0, false, {}, [0], '00', '', '-1', '1', 1n, '0.0', '0e1', ' 0']) {
    await assert.rejects(engine.mintChestCards({ ...args, bonusA9Raw }), review);
  }
  await assert.rejects(engine.mintChestCards({ ...args, skuId:'chest_legendary', bonusA9Raw:'0' }), review);
  assert.equal(engine.chestDropPlans.size, 0);
  const cap = GENESIS_BATCH_1_CAPS.pools.T4_TRADABLE;
  engine.batchMinted.set('T4_TRADABLE', cap - 1);
  const jackpot = { ...args, bonusA9Raw: raw(950000) };
  await assert.rejects(engine.mintChestCards(jackpot), {code:'BATCH_SUPPLY_CAP_REACHED'});
  assert.equal(engine.cards.size, 0);
  assert.ok(engine.chestDropPlans.get(args.orderId).every(s => s.status === 'PLANNED'));
  engine.batchMinted.set('T4_TRADABLE', cap - 2);
  const retry = await engine.mintChestCards(jackpot);
  assert.equal(retry.cards.filter(c => c.tier === 'T4').length, 2);
  assert.equal(engine.batchMinted.get('T4_TRADABLE'), cap);
});

// Exercise production checkout, reservation, settlement and receipt code with
// a synthetic local payment. No live wallets, broadcasts or network requests.
async function paidOrder(db, tier, sample, expectedTotal, referrerId = null) {
  let draws = 0;
  const sales = new D1PresaleStore({ db, hotWalletAddress: seller, open: true, chestRewardVersion: BLIND_CHEST_VERSION,
    budgetLedger: new D1PromoBudgetLedger({ db }), randomFn: () => { draws++; return sample; } });
  sales.catalog = BLIND_CHEST_ARCHIVE; // Historical orders predate vault checkout.
  const skuId = 'chest_v3_' + tier;
  const order = await sales.createOrderIntent(wallet, null, 100, { skuId, tgUserId:'buyer', referrerId });
  const orderId = order.orderId;
  assert.equal(draws, 0);
  await sales.ingestInbound({ txHash:'ab'.repeat(32), finality:'finalized', from:wallet, to:seller,
    valueNano: order.payTonNano, memo:order.memo }, 101);
  await sales.queueConfirmedPayouts(102);
  await sales.queueConfirmedPayouts(103);
  assert.equal(draws, 1);
  const payout = await sales.repo.getPayout('a9:' + orderId);
  assert.equal(String(payout.amount), String(raw(expectedTotal)));
  const proof = confirmedA9Fixture(payout, seller);
  assert.equal(await sales.repo.completeA9(payout.payoutId, orderId, proof.txHash, null, 104, { a9Receipt: proof.a9Receipt }), true);
  const job = () => db.prepare('SELECT * FROM quest_card_chest_jobs WHERE order_id=?').bind(orderId).first();
  assert.equal((await job()).status, 'PENDING');
  const engine = new D1QuestCardEngine({ db });
  const base = offers.find(x => x[0] === tier)[3][0][0];
  const args = { orderId, userId:'buyer', walletAddress:wallet, skuId, chestRewardVersion:BLIND_CHEST_VERSION,
    bonusA9Raw:String(raw(expectedTotal - base)), randomFn:noDraw };
  const retry = (nowSec, questCardEngine = engine) => retryPaidChestCardJobs({ db, questCardEngine, onlyOrderId:orderId, nowSec });
  return { engine, args, orderId, job, retry, sales };
}

test('V3 D1 resumes a legendary two-T4 delivery after interruption and a worker race', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const { engine, args, orderId, job, retry, sales } = await paidOrder(db, 'singularity', 0.99, 1100000, inviter);
  const mint = engine.mintCard.bind(engine);
  let minted = 0;
  engine.mintCard = async (...values) => {
    if (minted++ === 1) throw Error('interrupted between T5 and T4');
    return mint(...values);
  };
  await retry(105);
  assert.equal((await job()).status, 'PENDING');
  const before = await db.prepare("SELECT card_id, tier FROM quest_cards WHERE source_kind='CHEST'").first();
  assert.equal(before.tier, 'T5');
  engine.mintCard = mint;
  await assert.rejects(engine.mintChestCards({ ...args, bonusA9Raw:'0' }, 110), review);
  await Promise.all([retry(170), retry(170)]);
  assert.equal((await job()).status, 'DONE');
  const replay = await engine.mintChestCards(args, 180);
  assert.equal(replay.newlyMintedCount, 0);
  assert.deepEqual(replay.cards.map(c => c.tier), expand({T5:1,T4:2,T3:20,T2:10}));
  assert.equal(replay.cards[0].cardId, before.card_id);
  assert.ok(replay.cards.every(c => c.tradable && c.fusable===(c.tier!=='T5')));
  assert.equal((await sales.getOrder(orderId)).issuedCards.length, 33);
  const promo = await engine.processPendingPromoJobs({nowSec:181});
  assert.equal(promo.completed, 1);
  assert.equal((await engine.processPendingPromoJobs({nowSec:182})).completed, 0);
  const invited = (await db.prepare("SELECT tier,tradable,fusable FROM quest_cards WHERE source_kind='CHEST_REFERRAL'").all()).results;
  assert.deepEqual(invited, Array(2).fill({tier:'T3',tradable:1,fusable:1}));
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_card_supply_reservations WHERE reserved_count<>0").first()).n, 0);
});

test('V3 D1 settles zero bonus for all four tiers, releases unused holds and issues only the agreed referral cards', async () => {
  for (const [tier, refTier, refCount, [[total, counts]]] of offers) {
    const db = createSqliteD1(MIGRATIONS);
    const { engine, orderId, job, retry } = await paidOrder(db, tier, 0, total, inviter);
    const rows = (await db.prepare('SELECT * FROM quest_card_supply_reservations WHERE owner_ref=?').bind(orderId).all()).results;
    for (const row of rows) {
      const held = counts[row.pool_key.slice(0, 2)] || 0;
      assert.equal(row.reserved_count, held);
      assert.equal(row.status, held ? 'RESERVED' : 'RELEASED');
    }
    assert.equal((await db.prepare("SELECT spent_raw FROM promo_budget_ledger WHERE bucket_key='presale_promo'").first()).spent_raw, '0');
    await retry(105);
    assert.equal((await job()).status, 'DONE');
    const slots = (await db.prepare('SELECT * FROM quest_card_chest_drop_plans ORDER BY slot_index').all()).results;
    assert.deepEqual(slots.map(x => x.tier), expand(counts));
    assert.ok(slots.every(x => !x.is_bonus && !x.enforce_supply_cap && x.status === 'MINTED'));
    assert.equal((await engine.processPendingPromoJobs({nowSec:120})).completed, 1);
    const promo = (await db.prepare("SELECT tier FROM quest_cards WHERE source_kind='CHEST_REFERRAL'").all()).results;
    assert.deepEqual(promo.map(c => c.tier), Array(refCount).fill(refTier));
    assert.equal((await db.prepare('SELECT SUM(reserved_count) n FROM quest_card_supply_reservations').first()).n, 0);
  }
});

test('V3 D1 mismatched or missing evidence goes to review before any issuance', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const { engine, args, job, retry } = await paidOrder(db, 'gold', 0.50, 100000);
  for (const override of [{ bonusA9Raw:undefined }, { bonusA9Raw:'0' }, { bonusA9Raw:'30000000000001' },
    {userId:'other'}, {walletAddress:inviter}, {skuId:'chest_v3_singularity',bonusA9Raw:'0'}]) {
    await assert.rejects(engine.mintChestCards({...args,...override}, 105), review);
  }
  for (const sql of [
    'UPDATE presale_orders SET bonus_rolled=0',
    "UPDATE presale_orders SET bonus_a9_raw='0'",
    "UPDATE presale_order_reservations SET settled_bonus_raw='0'",
    "UPDATE presale_payouts SET amount='70000000000000'",
    "UPDATE presale_payouts SET status='SENT'",
    "UPDATE presale_payouts SET recipient='other'",
    "DELETE FROM quest_card_supply_reservations WHERE pool_key='T4_TRADABLE'",
    "UPDATE quest_card_supply_reservations SET reserved_count=0, status='RELEASED' WHERE pool_key='T4_TRADABLE'",
  ]) {
    db.exec('SAVEPOINT invalid; ' + sql);
    await retry(105);
    assert.equal((await job()).status, 'NEEDS_REVIEW', sql);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM quest_card_chest_drop_plans').first()).n, 0, sql);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM quest_cards').first()).n, 0, sql);
    db.exec('ROLLBACK TO invalid; RELEASE invalid');
  }
  await retry(105);
  assert.equal((await job()).status, 'DONE');
  assert.equal((await db.prepare('SELECT tier FROM quest_cards').first()).tier, 'T4');
});

async function exhaustedDelivery(db) {
  const { args, engine, job, retry } = await paidOrder(db, 'gold', 0.5, 100000);
  const minted = await engine.mintChestCards(args, 105);
  assert.deepEqual(minted.cards.map(c => c.tier), ['T4']);
  await db.prepare('UPDATE quest_card_chest_jobs SET attempts=20').run();
  const recover = async () => {
    await retry(200, {mintChestCards:noDraw});
    return (await job()).status;
  };
  return recover;
}

test('V3 exhausted job accepts only the original paid row and cannot skip or substitute T4', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const recover = await exhaustedDelivery(db);
  for (const sql of [
    'UPDATE presale_orders SET bonus_rolled=0',
    "UPDATE presale_orders SET bonus_a9_raw='0'",
    "UPDATE presale_payouts SET amount='70000000000000'",
    "UPDATE quest_card_chest_drop_plans SET status='SKIPPED_CAP', is_bonus=1, enforce_supply_cap=1, card_id=NULL",
    "UPDATE quest_card_supply_reservations SET status='RELEASED' WHERE pool_key='T4_TRADABLE'",
    "UPDATE quest_cards SET fusable=0",
  ]) {
    db.exec('SAVEPOINT invalid; ' + sql);
    assert.equal(await recover(), 'NEEDS_REVIEW', sql);
    db.exec('ROLLBACK TO invalid; RELEASE invalid');
  }
  assert.equal(await recover(), 'DONE');
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE tier='T4'").first()).n, 1);
});

test('V3 local workerd D1 matches SQLite settlement, issuance and exhausted-job reconciliation', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('local Miniflare unavailable');
  t.after(() => local.dispose());
  const recover = await exhaustedDelivery(local.db);
  assert.equal(await recover(), 'DONE');
});

test('V3 checkout protects the last T4 in both the global pool and the buyer channel', async () => {
  for (const scope of ['global', 'channel']) {
    const db = createSqliteD1(MIGRATIONS);
    if (scope === 'global') {
      await db.prepare("UPDATE quest_card_batch_caps SET minted_count=max_supply-1 WHERE pool_key='T4_TRADABLE'").run();
    } else {
      await db.prepare("INSERT INTO quest_card_supply_budgets(batch_id,owner_type,pool_key,max_count) VALUES ('batch_1','CHEST','T4_TRADABLE',1)").run();
    }
    const sales = new D1PresaleStore({ db, hotWalletAddress:seller, open:true, chestRewardVersion:BLIND_CHEST_VERSION,
      budgetLedger:new D1PromoBudgetLedger({ db }), randomFn:noDraw });
    sales.catalog = BLIND_CHEST_ARCHIVE; // Historical orders predate vault checkout.
    const buy = (address, tier) => sales.createOrderIntent(address, null, 100, {skuId:'chest_v3_' + tier});
    await assert.rejects(buy(wallet, 'singularity'), {code:'CARD_SUPPLY_EXHAUSTED'});
    const buyers = [wallet, inviter];
    const race = await Promise.allSettled(buyers.map(address => buy(address, 'gold')));
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(race.find(result => result.status === 'rejected').reason.code, 'CARD_SUPPLY_EXHAUSTED');
    assert.equal((await sales.budgetLedger.getBucket('presale_promo')).spentRaw, String(raw(430000)));
    const winner = race.findIndex(result => result.status === 'fulfilled');
    await sales.cancelUnpaidOrder(buyers[winner], race[winner].value.orderId, 101);
    assert.ok((await buy(inviter, 'gold')).orderId);
    assert.ok((await buy(wallet, 'bronze')).orderId);
    const t4 = await db.prepare("SELECT SUM(reserved_count) n FROM quest_card_supply_reservations WHERE pool_key='T4_TRADABLE'").first();
    assert.equal(t4.n, 1);
  }
});

test('V3 missing referral stock or a changed reward cannot fall back to unreserved cards', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const { engine } = await paidOrder(db, 'gold', 0.5, 100000, inviter);
  for (const sql of [
    "DELETE FROM quest_card_supply_reservations WHERE owner_ref LIKE '%:ref'",
    "UPDATE quest_card_promo_jobs SET sku_id='chest_gold'",
    "UPDATE quest_card_promo_jobs SET cards_json=json_set(cards_json,'$[0].tier','T4')",
    "UPDATE quest_card_promo_jobs SET cards_json=json_set(cards_json,'$[0].tradable',0)",
  ]) {
    db.exec('SAVEPOINT invalid; ' + sql);
    assert.equal((await engine.processPendingPromoJobs({nowSec:150})).review, 1, sql);
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE source_kind='CHEST_REFERRAL'").first()).n, 0, sql);
    db.exec('ROLLBACK TO invalid; RELEASE invalid');
  }
  assert.equal((await engine.processPendingPromoJobs({nowSec:151})).completed, 1);
});

test('V3 memory fulfillment waits for the recipient proof before granting tradable cards exactly once', async () => {
  const questCardEngine = new QuestCardEngine();
  const budgetLedger = new MemoryPromoBudgetLedger();
  let draws = 0, sends = 0, confirmed = false;
  const sales = new PresaleHotWalletEngine({ questCardEngine, budgetLedger, hotWalletAddress:seller, open:true,
    jettonMasterAddress:'0:' + 'a2'.repeat(32), network:'testnet',
    chestRewardVersion:BLIND_CHEST_VERSION, randomFn:() => { draws++; return 0.5; } });
  sales.catalog = BLIND_CHEST_ARCHIVE; // Historical orders predate vault checkout.
  const order = await sales.createOrderIntent(wallet, null, 100, { skuId:'chest_v3_gold', tgUserId:'buyer', referrerId:inviter });
  await sales.ingestInbound({ txHash:'ab'.repeat(32), finality:'finalized', from:wallet, to:seller,
    valueNano:order.payTonNano, memo:order.memo }, 101);
  await sales.queueConfirmedPayouts(102);
  const callbacks = {
    a9Broadcaster: async () => { sends++; return { txHash: 'a3'.repeat(32) }; },
    verifier: async (payout, options) => {
      if (options?.preflight) return {state:'NOT_FOUND', scanComplete:true};
      if (!confirmed) return {state:'PENDING', scanComplete:true};
      return confirmedA9Fixture(payout, seller);
    },
  };
  await sales.processPayouts(103, callbacks);
  assert.equal(questCardEngine.cards.size, 0);
  assert.equal(questCardEngine.promoJobs.size, 0);
  confirmed = true;
  await sales.processPayouts(104, callbacks);
  await sales.processPayouts(105, callbacks);
  assert.equal((await sales.getOrder(order.orderId)).status, 'COMPLETED');
  assert.equal(draws, 1);
  assert.equal(sends, 1);
  assert.equal((await budgetLedger.getBucket('presale_promo')).spentRaw, String(raw(30000)));
  assert.deepEqual([...questCardEngine.cards.values()].map(c => c.tier), ['T4']);
  assert.equal(questCardEngine.promoJobs.size, 1);
  const issued = await questCardEngine.processPendingPromoJobs({nowSec:106});
  assert.equal(issued.completed, 1);
  assert.deepEqual([...questCardEngine.cards.values()].map(c => c.tier), ['T4','T3']);
});

test('V3 stops a buyer reservation when an activated channel budget is missing', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await activateCapRevision({db, network:'testnet', chainTxHash:'ab'.repeat(32), signerAddress:seller,
    verifier: async () => ({verified:true, anchoredUtime:98}), nowSec:99});
  const before = await db.prepare("SELECT max_count FROM quest_card_supply_budgets WHERE pool_key='T4_TRADABLE'").first();
  assert.equal(before.max_count, 900);
  await db.prepare("DELETE FROM quest_card_supply_budgets WHERE pool_key='T4_TRADABLE'").run();
  const sales = new D1PresaleStore({ db, hotWalletAddress:seller, open:true, chestRewardVersion:BLIND_CHEST_VERSION,
    budgetLedger:new D1PromoBudgetLedger({ db }), randomFn:noDraw });
  sales.catalog = BLIND_CHEST_ARCHIVE; // Historical orders predate vault checkout.
  await assert.rejects(sales.createOrderIntent(wallet, null, 100, {skuId:'chest_v3_gold'}), {code:'CARD_SUPPLY_EXHAUSTED'});
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM presale_orders').first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM quest_card_supply_reservations').first()).n, 0);
  assert.ok((await sales.createOrderIntent(wallet, null, 101, {skuId:'chest_v3_bronze'})).orderId);
});

test('V3 exhausted delivery recognizes active fusion locks and never refills consumed original cards', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const { args, job, retry } = await paidOrder(db, 'singularity', 0.65, 205000);
  const engine = new D1QuestCardEngine({db, teamWalletAddress:seller});
  const { cards } = await engine.mintChestCards(args, 105);
  const buyer = {userId:'buyer', walletAddress:wallet};
  const inputs = tier => cards.filter(c => c.tier === tier).map(c => c.cardId);
  const usage = async () => (await db.prepare('SELECT pool_key,minted_count FROM quest_card_batch_caps ORDER BY pool_key').all()).results;
  const original = await usage();
  await db.prepare('UPDATE quest_card_chest_jobs SET attempts=20').run();
  const recover = async () => {
    await retry(120, {mintChestCards:noDraw});
    return (await job()).status;
  };
  await engine.createPaidCardIntent({...buyer, kind:'FUSE',cardIds:inputs('T2')}, 106);
  db.exec('SAVEPOINT remove_lock; DELETE FROM quest_card_paid_intents');
  assert.equal(await recover(), 'NEEDS_REVIEW');
  db.exec('ROLLBACK TO remove_lock; RELEASE remove_lock');
  db.exec('SAVEPOINT check_lock');
  assert.equal(await recover(), 'DONE');
  db.exec('ROLLBACK TO check_lock; RELEASE check_lock');
  const paymentIntent = await db.prepare('SELECT * FROM quest_card_paid_intents').first();
  const t3 = await engine.fuseCards({...buyer, cardIds:inputs('T2'), paymentIntent}, 107);
  const t4 = await engine.fuseCards({...buyer, cardIds:[...inputs('T3'),t3.outputCard.cardId]}, 108);
  assert.equal(BigInt(t3.fusionFeeA9Raw) + BigInt(t4.fusionFeeA9Raw), raw(220));
  assert.equal(t4.outputCard.tier, 'T4');
  assert.ok(t4.outputCard.tradable && t4.outputCard.fusable);
  assert.equal(await recover(), 'DONE');
  assert.equal((await engine.mintChestCards(args, 121)).newlyMintedCount, 0);
  assert.deepEqual(await usage(), original);
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE tier='T4' AND status='OWNED'").first()).n, 2);
});

test('V3 honors round 10 orders across the batch boundary and declines all new round 11 offers', async () => {
  const db = createSqliteD1(MIGRATIONS);
  await db.prepare(`INSERT INTO rounds_cache(round_id,status,target_price_usd_e8,twap_24h_usd_e8,stake_open_at,stake_close_at,updated_at)
    VALUES(10,'ACTIVE','1','1',1,101,1),(11,'ACTIVE','1','1',101,201,101)`).run();
  await db.prepare("INSERT INTO round_card_supply_caps(round_id,tier,max_supply,minted_count,updated_at) VALUES(10,'T4',0,0,1)").run();
  const {engine, sales, retry, job} = await paidOrder(db, 'singularity', 0.99, 1100000, inviter);
  for (const [tier] of offers) {
    await assert.rejects(sales.createOrderIntent(wallet, null, 105, {skuId:'chest_v3_' + tier}), {code:'CARD_SUPPLY_EXHAUSTED'});
  }
  await retry(106);
  assert.equal((await job()).status, 'DONE');
  assert.equal((await engine.processPendingPromoJobs({nowSec:107})).completed, 1);
  const held = (await db.prepare('SELECT * FROM quest_card_supply_reservations').all()).results;
  assert.equal(held.length, 5);
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE tier='T5' AND tradable=1 AND fusable=0").first()).n, 1);
  assert.ok(held.every(row => row.batch_round_id === 10 && row.status === 'CONSUMED'));
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE tier='T4'").first()).n, 2);
  assert.equal((await db.prepare('SELECT minted_count FROM round_card_supply_caps WHERE round_id=10').first()).minted_count, 0);
});
