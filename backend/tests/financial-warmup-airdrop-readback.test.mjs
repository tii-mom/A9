import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSocialPredictionRoutes } from '../src/routes/social-prediction-routes.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { D1PromoBudgetLedger } from '../src/promo-budget.mjs';
import { D1V17RewardEngine } from '../src/v17-rewards.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const owner = `0:${'a1'.repeat(32)}`;
const ok = data => ({ status: 200, data });
const err = (code, message, status) => ({ status, code, message });

function warmupFixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const socialStore = new D1SocialStore({ db });
  const questCardEngine = new D1QuestCardEngine({ db });
  const chestEngine = new D1ChestEngine({ db, questCardEngine });
  const context = {
    method: 'POST', pathname: '/api/warmup/register', body: { roundId: 2 },
    env: { A9_NETWORK: 'testnet' },
    socialStore, questCardEngine, chestEngine, ok, err,
    auth: { wallet: async () => ({ accountId: owner, walletAddress: owner, network: 'testnet' }) },
    resolveReferrer: async () => null, pilotAllows: () => true,
    walletStateResolver: async () => ({ state: 'active' }),
    buildWarmupInviteLink: async () => 'https://example.test/invite',
  };
  return { db, socialStore, context, register: (nowSec = 100) => handleSocialPredictionRoutes({ ...context, nowSec }) };
}

test('a sold-out starter gift never turns a saved warmup reservation into a failure', async () => {
  const { db, socialStore, register } = warmupFixture();
  await db.prepare("UPDATE quest_card_promo_quotas SET cap_count=0 WHERE channel='FREE_CHEST' AND tier='T1'").run();

  for (const nowSec of [100, 110]) {
    const result = await register(nowSec);
    assert.equal(result.status, 200);
    assert.equal(result.data.reservation.status, 'ACTIVE');
    assert.equal(result.data.starterGiftStatus, 'QUOTA_EXHAUSTED');
    assert.equal(result.data.starterGranted, false);
  }
  assert.equal((await socialStore.getWarmupReservation(2, owner)).status, 'ACTIVE');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM warmup_reservations').first()).n, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM user_chests WHERE source='FREE_TIER'").first()).n, 0);
});

test('a successful gift stays idempotent on repeated warmup registration', async () => {
  const { db, register } = warmupFixture();
  const first = await register(100);
  const before = (await db.prepare("SELECT COUNT(*) AS n FROM user_chests WHERE source='FREE_TIER'").first()).n;
  assert.equal(first.data.starterGranted, true);
  assert.equal(first.data.starterGiftStatus, 'GRANTED');
  assert.ok(before > 0);
  const again = await register(120);
  assert.equal(again.data.starterGranted, false);
  assert.equal(again.data.starterGiftStatus, 'ALREADY_GRANTED');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM user_chests WHERE source='FREE_TIER'").first()).n, before);
});

test('optional post-reservation failures do not hide committed state or expose error data', async t => {
  const { socialStore, context, register } = warmupFixture();
  const warning = t.mock.method(console, 'warn', () => {});
  const internalError = new Error('fixture-internal-details');
  const unavailable = () => { throw internalError; };
  context.chestEngine.ensureWarmupRoundChest = unavailable;
  context.chestEngine.claimStarterBronzeChests = unavailable;
  context.buildWarmupInviteLink = unavailable;
  const result = await register();
  assert.equal(result.status, 200);
  assert.equal(result.data.reservation.status, 'ACTIVE');
  assert.equal((await socialStore.getWarmupReservation(2, owner)).status, 'ACTIVE');
  assert.equal(result.data.starterGiftStatus, 'UNAVAILABLE');
  assert.equal(result.data.warmupChest, null);
  assert.equal(result.data.inviteDeepLink, null);
  assert.doesNotMatch(JSON.stringify(result), /fixture-internal-details/);
  const warningSteps = warning.mock.calls.map(call => call.arguments[1].step);
  assert.deepEqual(warningSteps, ['warmup_chest', 'starter_gift', 'invite_link']);
  assert.doesNotMatch(JSON.stringify(warning.mock.calls.map(call => call.arguments)), /fixture-internal-details|a1a1/);
});

test('errors from reservation itself are not converted into success or create a gift', async t => {
  const { context, socialStore, register } = warmupFixture();
  const err = new Error('reservation rejected');
  socialStore.reserveWarmup = async () => { throw err; };
  const gift = t.mock.method(context.chestEngine, 'claimStarterBronzeChests', async () => ({ created: true }));
  await assert.rejects(register(), error => error === err);
  assert.equal(gift.mock.callCount(), 0);
});

function publicAirdrop(db, budgetLedger) {
  return handleSocialPredictionRoutes({
    method: 'GET', pathname: '/api/v17/airdrop/draws', query: {},
    v17RewardEngine: new D1V17RewardEngine({ db }), budgetLedger, ok, err,
  });
}

test('public airdrop budget is read-only and keeps a verified zero distinct from unknown', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const queries = [];
  const readDb = { prepare(sql) { queries.push(sql); return db.prepare(sql); } };
  const budgetLedger = new D1PromoBudgetLedger({ db: readDb });
  await db.prepare("DELETE FROM promo_budget_ledger WHERE bucket_key='round_airdrop'").run();
  const missing = await publicAirdrop(db, budgetLedger);
  assert.deepEqual(missing, { status: 200, data: {
    items: [], bucketCapRaw: null, bucketRemainingRaw: null, bucketStatus: 'UNKNOWN',
  } });
  assert.equal(await db.prepare("SELECT bucket_key FROM promo_budget_ledger WHERE bucket_key='round_airdrop'").first(), null);
  await db.prepare("INSERT INTO promo_budget_ledger VALUES ('round_airdrop','71200','71200',1)").run();
  const zero = await publicAirdrop(db, budgetLedger);
  assert.equal(zero.status, 200);
  assert.equal(zero.data.bucketRemainingRaw, '0');
  assert.equal(zero.data.bucketCapRaw, '71200');
  assert.equal(zero.data.bucketStatus, 'AVAILABLE');
  assert.equal(queries.length, 2);
  for (const sql of queries) assert.ok(sql.startsWith('SELECT '), sql);
});

test('public airdrop history survives a budget read outage without substituting a nominal balance', async t => {
  const db = createSqliteD1(FRESH_SCHEMA);
  await db.prepare("INSERT INTO round_jackpot_draws VALUES (1,'seed',?,'0','PENDING',1)").bind(owner).run();
  const budgetLedger = {
    readBucket: async () => { throw new Error('fixture-ledger-unavailable'); },
    getBucket: t.mock.fn(async () => ({ capRaw: '99', remainingRaw: '99' })),
  };
  const warning = t.mock.method(console, 'warn', () => {});
  const result = await publicAirdrop(db, budgetLedger);
  assert.equal(result.status, 200);
  assert.equal(result.data.items.length, 1);
  assert.equal(result.data.items[0].roundId, 1);
  assert.equal(result.data.bucketStatus, 'UNKNOWN');
  assert.equal(result.data.bucketRemainingRaw, null);
  assert.equal(result.data.bucketCapRaw, null);
  assert.equal(budgetLedger.getBucket.mock.callCount(), 0);
  assert.equal(warning.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warning.mock.calls[0].arguments), /fixture-ledger-unavailable/);
});
