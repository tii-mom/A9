import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, createMiniflareD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';
import { D1WarmupRewardHolds, runWarmupRewardJobs } from '../src/d1-warmup-reward-holds.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { buildSupplyReserveStatements } from '../src/d1-card-supply-reservations.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';

async function setup(files, capacity = 50) {
  const db = createSqliteD1(files);
  await db.prepare("INSERT INTO warmup_reward_campaigns VALUES ('test','testnet','OPEN',?)").bind(capacity).run();
  await db.prepare("INSERT INTO warmup_reward_inventory VALUES ('test','T1',?,0)").bind(capacity).run();
  await db.batch(buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: 'test', requirements: { T1: capacity }, roundId: 1, nowSec: 1 }));
  return { db, ledger: new D1WarmupRewardHolds({ db }) };
}

test('real D1 transaction: concurrent confirmation reserves exactly one prize', async (t) => {
  const fixture = await createMiniflareD1(MIGRATIONS);
  if (!fixture) return t.skip('Miniflare is not installed');
  try {
    const { db } = fixture;
    await db.prepare("INSERT INTO warmup_reward_campaigns VALUES ('test','testnet','OPEN',1)").run();
    await db.prepare("INSERT INTO warmup_reward_inventory VALUES ('test','T1',1,0)").run();
    await db.batch(buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: 'test', requirements: { T1: 1 }, roundId: 1, nowSec: 1 }));
    await addReservations(db, 1, 'alice', 'bob');
    const ledger = new D1WarmupRewardHolds({ db });
    const id = await reserve(ledger, 1, 'alice', 'bob');
    const args = { campaignId: 'test', network: 'testnet', eligibilityId: id };
    const results = await Promise.all([ledger.confirm(args, 1900, () => 0), ledger.confirm(args, 1900, () => 0)]);
    assert.deepEqual(results, [{ status: 'CONFIRMED', tier: 'T1' }, { status: 'CONFIRMED', tier: 'T1' }]);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_card_supply_reservations WHERE owner_type='WARMUP' AND status='RESERVED'").first()).n, 1);
    assert.equal((await db.prepare("SELECT allocated_count AS n FROM warmup_reward_inventory WHERE campaign_id='test'").first()).n, 1);
  } finally {
    await fixture.dispose();
  }
});

async function addReservations(db, round, inviter, invitee) {
  await db.prepare(`INSERT OR IGNORE INTO warmup_reservations
    (round_id,tg_user_id,wallet_key,wallet_active,status,created_at,updated_at)
    VALUES (?, ?, ?, 1, 'ACTIVE', 1, 1)`).bind(round, inviter, inviter).run();
  await db.prepare(`INSERT INTO warmup_reservations
    (round_id,tg_user_id,wallet_key,wallet_active,referrer_tg_id,status,created_at,updated_at)
    VALUES (?, ?, ?, 1, ?, 'ACTIVE', 1, 1)`).bind(round, invitee, invitee, inviter).run();
}

const reserve = (ledger, roundId, inviterKey, inviteeKey) => ledger.reserve({
  campaignId: 'test', network: 'testnet', roundId, inviterKey, inviteeKey,
}, 100);

for (const [name, files] of [['fresh', FRESH_SCHEMA], ['migrated', MIGRATIONS]]) {
  test(`${name}: inviter cancellation releases pending rewards but keeps confirmed rewards`, async () => {
    const { db, ledger } = await setup(files, 2);
    const alice = `0:${'11'.repeat(32)}`;
    const bob = `0:${'22'.repeat(32)}`;
    const carol = `0:${'33'.repeat(32)}`;
    await addReservations(db, 1, alice, bob);
    await addReservations(db, 1, alice, carol);
    const confirmed = await reserve(ledger, 1, alice, bob);
    const pending = await reserve(ledger, 1, alice, carol);
    await ledger.confirm({ campaignId: 'test', network: 'testnet', eligibilityId: confirmed }, 1900, () => 0);
    await new D1SocialStore({ db }).cancelWarmupReservation({ roundId: 1, tgUserId: alice, network: 'testnet' }, 1901);
    assert.equal((await db.prepare('SELECT status FROM warmup_reward_eligibilities WHERE eligibility_id=?').bind(confirmed).first()).status, 'CONFIRMED');
    assert.equal((await db.prepare('SELECT status FROM warmup_reward_eligibilities WHERE eligibility_id=?').bind(pending).first()).status, 'CANCELLED');
    assert.equal(await ledger.confirm({ campaignId: 'test', network: 'testnet', eligibilityId: pending }, 1901, () => 0), null);
  });
  test(`${name}: holds enforce campaign capacity and cancellation releases only pending holds`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    await addReservations(db, 1, 'alice', 'carol');
    const first = await reserve(ledger, 1, 'alice', 'bob');
    assert.ok(first);
    assert.equal(await reserve(ledger, 1, 'alice', 'bob'), null);
    assert.equal(await reserve(ledger, 1, 'alice', 'carol'), null);
    assert.equal(await ledger.cancelPending({ campaignId: 'test', network: 'testnet', roundId: 1, inviteeKey: 'bob' }, 150), true);
    assert.ok(await reserve(ledger, 1, 'alice', 'carol'));
    const row = await db.prepare('SELECT status, confirm_after FROM warmup_reward_eligibilities WHERE eligibility_id = ?').bind(first).first();
    assert.deepEqual(row, { status: 'CANCELLED', confirm_after: 1900 });
  });

  test(`${name}: simultaneous requests cannot reserve the last place twice`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    await addReservations(db, 1, 'alice', 'carol');
    const results = await Promise.all([reserve(ledger, 1, 'alice', 'bob'), reserve(ledger, 1, 'alice', 'carol')]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM warmup_reward_eligibilities WHERE status = 'PENDING'").first()).n, 1);
  });

  test(`${name}: confirmed reward cannot be released by cancellation`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    const id = await reserve(ledger, 1, 'alice', 'bob');
    await db.prepare("UPDATE warmup_reward_eligibilities SET status = 'CONFIRMED', prize_tier = 'T1' WHERE eligibility_id = ?").bind(id).run();
    assert.equal(await ledger.cancelPending({ campaignId: 'test', network: 'testnet', roundId: 1, inviteeKey: 'bob' }, 200), false);
    assert.equal((await db.prepare('SELECT status FROM warmup_reward_eligibilities WHERE eligibility_id = ?').bind(id).first()).status, 'CONFIRMED');
  });

  test(`${name}: confirmation waits 30 minutes, selects once and survives retries`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    const id = await reserve(ledger, 1, 'alice', 'bob');
    const args = { campaignId: 'test', network: 'testnet', eligibilityId: id };
    assert.equal(await ledger.confirm(args, 1899, () => 0), null);
    const results = await Promise.all([ledger.confirm(args, 1900, () => 0), ledger.confirm(args, 1900, () => 0)]);
    assert.deepEqual(results, [{ status: 'CONFIRMED', tier: 'T1' }, { status: 'CONFIRMED', tier: 'T1' }]);
    assert.equal((await db.prepare("SELECT allocated_count AS n FROM warmup_reward_inventory WHERE campaign_id='test' AND tier='T1'").first()).n, 1);
    assert.equal((await db.prepare("SELECT SUM(reserved_count) AS n FROM quest_card_supply_reservations WHERE status='RESERVED' AND owner_ref=?").bind(id).first()).n, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_card_events WHERE event_type='WARMUP_REWARD_CONFIRMED'").first()).n, 1);
  });

  test(`${name}: a second confirmation returns a prize assigned between its reads`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    const id = await reserve(ledger, 1, 'alice', 'bob');
    const args = { campaignId: 'test', network: 'testnet', eligibilityId: id };
    // Wait at the duplicate call's inventory read, after it saw PENDING.
    let reachedInventory, releaseInventory;
    const paused = new Promise(resolve => { reachedInventory = resolve; });
    const gate = new Promise(resolve => { releaseInventory = resolve; });
    const secondLedger = new D1WarmupRewardHolds({
      db: {
        prepare(sql) {
          const statement = db.prepare(sql);
          if (!sql.includes('SELECT tier, initial_count, allocated_count')) return statement;
          return { bind(...parameters) { return { async all() {
            reachedInventory();
            await gate;
            return statement.bind(...parameters).all();
          } }; } };
        },
        batch() { assert.fail('the duplicate must not allocate a second prize'); },
      },
    });
    const duplicate = secondLedger.confirm(args, 1900, () => 0);
    try {
      await Promise.race([paused, duplicate.then(() => assert.fail('duplicate did not read inventory'))]);
      assert.deepEqual(await ledger.confirm(args, 1900, () => 0), { status: 'CONFIRMED', tier: 'T1' });
    } finally {
      releaseInventory();
    }
    assert.deepEqual(await duplicate, { status: 'CONFIRMED', tier: 'T1' });
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_card_events WHERE event_type='WARMUP_REWARD_CONFIRMED'").first()).n, 1);
    assert.equal((await db.prepare("SELECT SUM(reserved_count) AS n FROM quest_card_supply_reservations WHERE status='RESERVED' AND owner_ref=?").bind(id).first()).n, 1);
  });

  test(`${name}: a pending hold still fails closed when its inventory is exhausted`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    const id = await reserve(ledger, 1, 'alice', 'bob');
    await db.prepare("UPDATE warmup_reward_inventory SET allocated_count=initial_count WHERE campaign_id='test'").run();
    await assert.rejects(ledger.confirm({ campaignId: 'test', network: 'testnet', eligibilityId: id }, 1900, () => 0), /reward inventory exhausted/);
    assert.deepEqual(await db.prepare('SELECT status, prize_tier FROM warmup_reward_eligibilities WHERE eligibility_id=?').bind(id).first(),
      { status: 'PENDING', prize_tier: null });
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_card_supply_reservations WHERE owner_type='WARMUP'").first()).n, 0);
  });

  test(`${name}: cancellation and reactivation during confirmation delay cannot confirm the old hold`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    const id = await reserve(ledger, 1, 'alice', 'bob');
    await db.prepare("UPDATE warmup_reservations SET status='CANCELLED', updated_at=200 WHERE tg_user_id='bob'").run();
    await db.prepare("UPDATE warmup_reservations SET status='ACTIVE', updated_at=200 WHERE tg_user_id='bob'").run();
    assert.equal(await ledger.confirm({ campaignId: 'test', network: 'testnet', eligibilityId: id }, 1900, () => 0), null);
    assert.equal((await db.prepare("SELECT allocated_count AS n FROM warmup_reward_inventory WHERE campaign_id='test' AND tier='T1'").first()).n, 0);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_card_supply_reservations WHERE owner_type='WARMUP'").first()).n, 0);
  });

  test(`${name}: failed global stock reservation cannot confirm or consume a campaign prize`, async () => {
    const { db, ledger } = await setup(files, 1);
    await addReservations(db, 1, 'alice', 'bob');
    const id = await reserve(ledger, 1, 'alice', 'bob');
    await db.prepare("UPDATE quest_card_batch_caps SET max_supply=1,minted_count=1 WHERE pool_key='T1_TRADABLE'").run();
    await assert.rejects(ledger.confirm({ campaignId: 'test', network: 'testnet', eligibilityId: id }, 1900, () => 0));
    assert.equal((await db.prepare('SELECT status FROM warmup_reward_eligibilities WHERE eligibility_id=?').bind(id).first()).status, 'PENDING');
    assert.equal((await db.prepare("SELECT allocated_count AS n FROM warmup_reward_inventory WHERE campaign_id='test'").first()).n, 0);
  });

  test(`${name}: confirmed prize is delivered once and retries recover the same card`, async () => {
    const { db, ledger } = await setup(files, 1);
    const alice = `0:${'11'.repeat(32)}`;
    const bob = `0:${'22'.repeat(32)}`;
    await addReservations(db, 1, alice, bob);
    const id = await reserve(ledger, 1, alice, bob);
    await ledger.confirm({ campaignId: 'test', network: 'testnet', eligibilityId: id }, 1900, () => 0);
    const args = { campaignId: 'test', network: 'testnet', eligibilityId: id, inviterKey: alice, walletAddress: alice, cardEngine: new D1QuestCardEngine({ db }) };
    await assert.rejects(ledger.claim({ ...args, walletAddress: bob }, 1901), /wallet mismatch/);
    const first = await ledger.claim(args, 1901);
    assert.ok(first.cardId);
    assert.deepEqual(await ledger.claim(args, 1902), first);
    await db.prepare("UPDATE quest_cards SET owner_user_id='new-owner' WHERE card_id=?").bind(first.cardId).run();
    assert.deepEqual(await ledger.claim(args, 1903), first);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE source_kind='WARMUP_REWARD'").first()).n, 1);
    assert.equal((await db.prepare('SELECT status FROM quest_card_supply_reservations WHERE owner_ref=?').bind(id).first()).status, 'CONSUMED');
  });

  test(`${name}: bounded processing confirms due holds and repairs a failed delivery`, async () => {
    const { db, ledger } = await setup(files, 1);
    const alice = `0:${'11'.repeat(32)}`;
    const bob = `0:${'22'.repeat(32)}`;
    await addReservations(db, 1, alice, bob);
    const id = await reserve(ledger, 1, alice, bob);
    const broken = { mintCard: async () => { throw new Error('temporary error'); } };
    const first = await ledger.processDue({ campaignId: 'test', network: 'testnet', cardEngine: broken }, 1900);
    assert.deepEqual(first, { confirmed: 1, cancelled: 0, delivered: 0, errors: 1 });
    assert.equal((await db.prepare('SELECT status FROM warmup_reward_eligibilities WHERE eligibility_id=?').bind(id).first()).status, 'CONFIRMED');
    const engine = new D1QuestCardEngine({ db });
    const tooSoon = await ledger.processDue({ campaignId: 'test', network: 'testnet', cardEngine: engine }, 1959);
    assert.deepEqual(tooSoon, { confirmed: 0, cancelled: 0, delivered: 0, errors: 0 });
    const retry = await ledger.processDue({ campaignId: 'test', network: 'testnet', cardEngine: engine }, 1960);
    assert.deepEqual(retry, { confirmed: 0, cancelled: 0, delivered: 1, errors: 0 });
    const again = await ledger.processDue({ campaignId: 'test', network: 'testnet', cardEngine: engine }, 1961);
    assert.deepEqual(again, { confirmed: 0, cancelled: 0, delivered: 0, errors: 0 });
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE source_kind='WARMUP_REWARD'").first()).n, 1);
  });

  test(`${name}: campaign job resumes closed campaigns but never another network`, async () => {
    const { db, ledger } = await setup(files, 1);
    const alice = `0:${'11'.repeat(32)}`;
    const bob = `0:${'22'.repeat(32)}`;
    await addReservations(db, 1, alice, bob);
    assert.ok(await reserve(ledger, 1, alice, bob));
    await db.prepare("UPDATE warmup_reward_campaigns SET status='CLOSED' WHERE campaign_id='test'").run();
    const cardEngine = new D1QuestCardEngine({ db });
    assert.equal((await runWarmupRewardJobs({ db, network: 'mainnet', cardEngine, nowSec: 1900 })).campaigns, 0);
    const result = await runWarmupRewardJobs({ db, network: 'testnet', cardEngine, nowSec: 1900 });
    assert.equal(result.confirmed, 1);
    assert.equal(result.delivered, 1);
    assert.equal(result.errors, 0);
  });

  test(`${name}: holds reject repeated invitees, cross-network and reverse referrals`, async () => {
    const { db, ledger } = await setup(files);
    await addReservations(db, 1, 'alice', 'bob');
    assert.ok(await reserve(ledger, 1, 'alice', 'bob'));
    await addReservations(db, 2, 'alice', 'bob');
    assert.equal(await reserve(ledger, 2, 'alice', 'bob'), null);
    await db.prepare("UPDATE warmup_reservations SET referrer_tg_id = 'bob' WHERE round_id = 1 AND tg_user_id = 'alice'").run();
    assert.equal(await reserve(ledger, 1, 'bob', 'alice'), null);
    assert.equal(await ledger.reserve({ campaignId: 'test', network: 'mainnet', roundId: 1, inviterKey: 'alice', inviteeKey: 'bob' }, 100), null);
  });

  test(`${name}: three-wallet referral cycles do not earn another reward`, async () => {
    const { db, ledger } = await setup(files);
    await addReservations(db, 1, 'alice', 'bob');
    assert.ok(await reserve(ledger, 1, 'alice', 'bob'));
    await addReservations(db, 1, 'bob', 'carol');
    assert.ok(await reserve(ledger, 1, 'bob', 'carol'));
    await db.prepare("UPDATE warmup_reservations SET referrer_tg_id='carol' WHERE round_id=1 AND tg_user_id='alice'").run();
    assert.equal(await reserve(ledger, 1, 'carol', 'alice'), null);
  });

  test(`${name}: per-round and campaign limits include pending holds`, async () => {
    const { db, ledger } = await setup(files);
    for (let round = 1; round <= 4; round += 1) {
      for (let i = 0; i < 5; i += 1) {
        const invitee = `friend-${round}-${i}`;
        await addReservations(db, round, 'alice', invitee);
        assert.ok(await reserve(ledger, round, 'alice', invitee));
      }
      if (round === 1) {
        await addReservations(db, round, 'alice', 'extra-round');
        assert.equal(await reserve(ledger, round, 'alice', 'extra-round'), null);
      }
    }
    await addReservations(db, 5, 'alice', 'extra-campaign');
    assert.equal(await reserve(ledger, 5, 'alice', 'extra-campaign'), null);
  });
}
