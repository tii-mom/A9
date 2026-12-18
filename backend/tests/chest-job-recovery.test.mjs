import { seedBronzeOrder } from './helpers/chest-order.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryPaidChestCardJobs, PresaleEngine } from '../src/presale-hotwallet.mjs';
import { D1PresaleRepo } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { reviewSnapshot } from '../src/queue-observability.mjs';
import { createSqliteD1, createMiniflareD1, MIGRATIONS } from './helpers/test-env.mjs';

const wallet = '0:' + '12'.repeat(32);
const buyer = '0:' + '34'.repeat(32);
const job = db => db.prepare("SELECT * FROM quest_card_chest_jobs WHERE order_id='sample'").first();
const cards = async db => (await db.prepare("SELECT * FROM quest_cards WHERE source_ref='sample' ORDER BY card_id").all()).results;
const recover = (db, nowSec = 2000) => retryPaidChestCardJobs({
  db, nowSec, ownerId:'recovery', questCardEngine:{ mintChestCards:() => assert.fail('must never mint after exhaustion') },
});

async function interrupted(attempt, count, db = createSqliteD1(MIGRATIONS), roll = 0.99) {
  await seedBronzeOrder(db, 'sample', { wallet, legacy: roll === 0, status: 'COMPLETED' });
  await db.prepare("UPDATE quest_card_chest_jobs SET attempts=? WHERE order_id='sample'").bind(attempt-1).run();
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: '0:' + '56'.repeat(32) });
  const original = engine.mintCard.bind(engine);
  let n = 0;
  engine.mintCard = async (...args) => {
    if (n++ === count) throw Error('interrupted before next card');
    return original(...args);
  };
  const interruptedDb = { prepare(sql) {
    if (/UPDATE\s+quest_card_chest_jobs\s+SET\s+status\s*=/i.test(sql)) {
      return { bind:() => ({run:async () => { throw Error('final write lost'); }}) };
    }
    return db.prepare(sql);
  }};
  const questCardEngine = { mintChestCards:(args, now) => engine.mintChestCards({...args, randomFn:() => roll},now) };
  await assert.rejects(retryPaidChestCardJobs({db:interruptedDb, questCardEngine, ownerId:'first', nowSec:1000}), /final write lost/);
  engine.mintCard = original;
  assert.equal((await cards(db)).length, count);
  assert.equal((await job(db)).attempts, attempt);
  return { db, engine };
}

for (const attempt of [19,20]) for (const count of [0,1,3]) {
  test('interrupted attempt '+attempt+' with '+count+' cards, leased, concurrent and replay', async () => {
    const {db, engine} = await interrupted(attempt, count);
    const leased = db.dump();
    await recover(db, 1100);
    assert.equal(db.dump(), leased);
    const retry = () => attempt === 20 ? recover(db)
      : retryPaidChestCardJobs({ db, nowSec:2000, questCardEngine:engine, ownerId:'same-owner' });
    await Promise.all([retry(),retry()]);
    const status = attempt === 20 && count < 3 ? 'NEEDS_REVIEW' : 'DONE';
    const row = await job(db);
    assert.equal(row.status, status);
    assert.equal(row.attempts,20);
    assert.equal(row.last_error, status === 'DONE' ? null : 'CHEST_RECONCILIATION_REQUIRED');
    assert.equal(row.lease_owner,null);
    assert.equal(row.lease_until,null);
    assert.equal((await cards(db)).length, attempt === 19 ? 3 : count);
    const receipt = await new PresaleEngine({repo:new D1PresaleRepo({db}),hotWalletAddress:wallet}).getOrder('sample');
    assert.equal(receipt.status,'COMPLETED');
    assert.equal(receipt.cardDeliveryStatus,status);
    assert.deepEqual((await reviewSnapshot(db)).chestReviews,status==='DONE' ? [] : ['sample (NEEDS_REVIEW)']);
    if (attempt === 20) {
      const exceptJobs = dump => JSON.parse(dump).filter(([name]) => name !== 'quest_card_chest_jobs');
      assert.deepEqual(exceptJobs(db.dump()), exceptJobs(leased));
    }
    const after = db.dump();
    await recover(db,90000);
    assert.equal(db.dump(),after);
  });
}

test('evidence conflicts or an unproven transfer go to review, including attempts beyond twenty', async () => {
  const { db } = await interrupted(20,3);
  for (const sql of [
    'DELETE FROM quest_card_supply_reservations',
    'UPDATE quest_card_supply_reservations SET initial_count=2',
    'DELETE FROM quest_card_chest_drop_plans',
    'DELETE FROM quest_card_chest_drop_plans WHERE slot_index=2',
    "UPDATE quest_card_chest_drop_plans SET card_id=(SELECT card_id FROM quest_card_chest_drop_plans WHERE slot_index=0) WHERE slot_index=1",
    "UPDATE quest_card_chest_drop_plans SET sku_id='chest_gold'",
    "UPDATE quest_card_chest_drop_plans SET wallet_key='wrong'",
    "UPDATE quest_card_chest_drop_plans SET tier='T5' WHERE slot_index=0",
    "UPDATE quest_card_chest_drop_plans SET round_id=NULL",
    "UPDATE quest_cards SET fusable=0",
    "UPDATE quest_cards SET status='UNKNOWN'",
    "UPDATE quest_card_supply_reservations SET reserved_count=1,status='RESERVED' WHERE owner_ref='sample'",
    "UPDATE quest_cards SET owner_user_id='unproven'",
    "UPDATE quest_cards SET owner_wallet_key='unproven'",
    "UPDATE quest_cards SET source_ref='other'",
    "UPDATE quest_cards SET face_value_raw='1'",
    "DELETE FROM quest_card_events WHERE event_type='MINT'",
    "UPDATE quest_card_events SET actor_user_id='other' WHERE event_type='CHEST_SLOT_MINTED'",
    "UPDATE quest_card_events SET detail_json='invalid' WHERE event_type='MINT'",
    "INSERT INTO quest_card_events SELECT 'duplicate',card_id,event_type,actor_user_id,detail_json,created_at FROM quest_card_events WHERE event_type='MINT' LIMIT 1",
    "UPDATE presale_orders SET status='REFUNDED'",
    "UPDATE presale_orders SET sku_id='unknown'",
  ]) {
    db.exec('SAVEPOINT evidence');
    db.exec("UPDATE quest_card_chest_jobs SET attempts=21,lease_until=NULL");
    db.exec(sql);
    await recover(db);
    assert.equal((await job(db)).status,'NEEDS_REVIEW',sql);
    assert.equal((await job(db)).attempts,21);
    db.exec('ROLLBACK TO evidence; RELEASE evidence');
  }
});

test('a completed resale proves the change of owner without taking the card back', async () => {
  const { db, engine } = await interrupted(20, 4, undefined, 0);
  const {card_id:cardId} = (await cards(db))[0];
  const listing = await engine.createListing({ userId:'buyer',walletAddress:wallet,cardId,askA9Raw:'2000000000' },1200);
  await engine.lockListingForBuy({ listingId:listing.listingId,buyerUserId:'second',buyerWalletAddress:buyer },1201);
  const locked = await db.prepare('SELECT * FROM quest_card_listings').first();
  const txHash='cd'.repeat(32);
  await engine._commitListingTrade(locked,{txHash,txHashes:[txHash]},1202);
  db.exec("SAVEPOINT missing; DELETE FROM quest_card_events WHERE event_type='FILL'");
  await recover(db);
  assert.equal((await job(db)).status,'NEEDS_REVIEW');
  db.exec('ROLLBACK TO missing; RELEASE missing');
  await recover(db);
  assert.equal((await job(db)).status,'DONE');
  assert.equal((await cards(db))[0].owner_user_id,'second');
});

test('lease renewal and evidence changes between selection and commit are respected', async () => {
  const {db} = await interrupted(20,3);
  const race = sql => recover({prepare(statement) {
    if (statement.includes('WITH input AS')) db.exec(sql);
    return db.prepare(statement);
  }});
  await race("UPDATE quest_card_chest_jobs SET lease_owner='other',lease_until=2200");
  assert.equal((await job(db)).lease_owner,'other');
  db.exec('UPDATE quest_card_chest_jobs SET lease_until=1300');
  await race("DELETE FROM quest_card_events WHERE event_type='CHEST_SLOT_MINTED'");
  assert.equal((await job(db)).status,'NEEDS_REVIEW');
});

test('local workerd D1 handles the same atomic recovery query', async t => {
  const local = await createMiniflareD1();
  if (!local) return t.skip('local Miniflare unavailable');
  t.after(() => local.dispose());
  const { db } = await interrupted(20,3,local.db);
  await recover(db);
  assert.equal((await job(db)).status,'DONE');
});

test('legacy bonus marked minted without its card needs review and never rerolls', async () => {
  const { db, engine } = await interrupted(19, 4, undefined, 0);
  db.exec("DELETE FROM quest_cards WHERE card_id IN (SELECT card_id FROM quest_card_chest_drop_plans WHERE is_bonus=1)");
  await retryPaidChestCardJobs({db, nowSec:2000, questCardEngine:engine, ownerId:'retry'});
  assert.equal((await job(db)).status, 'NEEDS_REVIEW');
  assert.equal((await cards(db)).length, 3);
});

test('incomplete, unknown or downgraded reward identities never trigger a draw or issue', async () => {
  for (const change of [{chestRewardVersion:undefined}, {version:3}, {version:1},
    {version:1,chestRewardVersion:undefined}, {chestRewardVersion:'unknown'}]) {
    const { db, engine } = await interrupted(1, 0);
    // Simulate corrupt read evidence without modifying the immutable quote.
    const view = { prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes('SELECT jobs.order_id')) return stmt;
      return { bind: (...args) => ({ all: async () => {
        const result = await stmt.bind(...args).all();
        const row = result.results[0];
        row.checkout_quote_json = JSON.stringify({ ...JSON.parse(row.checkout_quote_json), ...change });
        return result;
      } }) };
    } };
    await retryPaidChestCardJobs({db:view, nowSec:2000, questCardEngine:engine, ownerId:'check'});
    assert.equal((await job(db)).status, 'NEEDS_REVIEW');
    assert.equal((await cards(db)).length, 0);
  }
});
