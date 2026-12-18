import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, createMiniflareD1, MIGRATIONS, FRESH_SCHEMA, makeV4R2Wallet, proveWalletSession, TEST_APP_ORIGIN } from './helpers/test-env.mjs';
import { handleSocialPredictionRoutes } from '../src/routes/social-prediction-routes.mjs';
import { D1WarmupRewardHolds } from '../src/d1-warmup-reward-holds.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { buildSupplyReserveStatements } from '../src/d1-card-supply-reservations.mjs';
import { WARMUP_REWARD_CAMPAIGN } from '../src/warmup-reward-pool.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';

test('reward endpoints expose and deliver only the authenticated wallet and network', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const alice = `0:${'11'.repeat(32)}`;
  const bob = `0:${'22'.repeat(32)}`;
  await db.prepare("INSERT INTO warmup_reward_campaigns VALUES ('test','testnet','OPEN',1)").run();
  await db.prepare("INSERT INTO warmup_reward_inventory VALUES ('test','T1',1,0)").run();
  await db.batch(buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: 'test', requirements: { T1: 1 }, roundId: 1, nowSec: 1 }));
  await db.prepare(`INSERT INTO warmup_reservations(round_id,tg_user_id,wallet_key,wallet_active,status,created_at,updated_at)
    VALUES (1,?,?,1,'ACTIVE',1,1)`).bind(alice, alice).run();
  await db.prepare(`INSERT INTO warmup_reservations(round_id,tg_user_id,wallet_key,wallet_active,referrer_tg_id,status,created_at,updated_at)
    VALUES (1,?,?,1,?,'ACTIVE',1,1)`).bind(bob, bob, alice).run();
  const ledger = new D1WarmupRewardHolds({ db });
  const id = await ledger.reserve({ campaignId: 'test', network: 'testnet', roundId: 1, inviterKey: alice, inviteeKey: bob }, 100);
  await ledger.confirm({ campaignId: 'test', network: 'testnet', eligibilityId: id }, 1900, () => 0);
  let current = alice;
  const ctx = { env: { A9_NETWORK: 'testnet' }, socialStore: { db }, questCardEngine: new D1QuestCardEngine({ db }), nowSec: 1901,
    auth: { wallet: async () => ({ walletKey: current, walletAddress: current }) },
    ok: data => ({ status: 200, data }), err: (code, message, status) => ({ status, code, message }) };
  const list = () => handleSocialPredictionRoutes({ ...ctx, method: 'GET', pathname: '/api/warmup/rewards' });
  const claim = () => handleSocialPredictionRoutes({ ...ctx, method: 'POST', pathname: `/api/warmup/rewards/${id}/claim` });
  assert.equal((await list()).data.items.length, 1);
  current = bob;
  assert.equal((await list()).data.items.length, 0);
  assert.equal((await claim()).status, 404);
  current = alice;
  ctx.env.A9_NETWORK = 'mainnet';
  assert.equal((await list()).data.items.length, 0);
  assert.equal((await claim()).status, 404);
  ctx.env.A9_NETWORK = 'testnet';
  const first = await claim();
  assert.equal(first.status, 200);
  assert.ok(first.data.cardId);
  assert.deepEqual((await claim()).data, first.data);
});

test('real wallet proofs: invitation, confirmation, delivery and authenticated vault query', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const alice = await makeV4R2Wallet();
  const bob = await makeV4R2Wallet();
  const cards = new D1QuestCardEngine({ db });
  await db.prepare("INSERT INTO warmup_reward_campaigns VALUES (?,'testnet','OPEN',1)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  await db.prepare("INSERT INTO warmup_reward_inventory VALUES (?,'T1',1,0)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  await db.batch(buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: WARMUP_REWARD_CAMPAIGN.id, requirements: { T1: 1 }, roundId: 3, nowSec: 1 }));
  const env = { A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet', A9_PILOT_MODE: 'public', A9_CHEST_OPEN_ENABLED: '1' };
  const router = createApiRouter({ env, identityStore: new D1IdentityStore({ db }), socialStore: new D1SocialStore({ db }),
    questCardEngine: cards, chestEngine: new D1ChestEngine({ db, questCardEngine: cards }),
    stateStore: { getProtocolState: () => ({ dataAvailable: true, currentRoundId: 2 }), listRounds: () => [], getRound: () => null },
    walletStateResolver: async () => ({ state: 'active' }) });
  const now = 1760000000;
  const aliceHeaders = await proveWalletSession(router, alice, { nowSec: now });
  const bobHeaders = await proveWalletSession(router, bob, { nowSec: now });
  const first = await router({ method: 'POST', pathname: '/api/warmup/register', headers: aliceHeaders, body: {}, nowSec: now });
  assert.equal(first.status, 200);
  const code = new URL(first.body.data.inviteDeepLink).searchParams.get('ref');
  const second = await router({ method: 'POST', pathname: '/api/warmup/register', headers: bobHeaders, body: { referrerId: code }, nowSec: now + 1 });
  assert.equal(second.status, 200);
  const pending = await router({ method: 'GET', pathname: '/api/warmup/rewards', headers: aliceHeaders, nowSec: now + 2 });
  assert.equal(pending.body.data.items[0].status, 'PENDING');
  const bobView = await router({ method: 'GET', pathname: '/api/warmup/rewards', headers: bobHeaders, nowSec: now + 2 });
  assert.equal(bobView.body.data.items.length, 0);
  const processing = await new D1WarmupRewardHolds({ db }).processDue({ campaignId: WARMUP_REWARD_CAMPAIGN.id, network: 'testnet', cardEngine: cards }, now + 1801);
  assert.equal(processing.delivered, 1);
  const delivered = await router({ method: 'GET', pathname: '/api/warmup/rewards', headers: aliceHeaders, nowSec: now + 1802 });
  assert.equal(delivered.body.data.items[0].status, 'CONFIRMED');
  assert.equal(delivered.body.data.items[0].tier, 'T1');
  assert.ok(delivered.body.data.items[0].cardId);
});

test('active campaign reserves one invitation and cancels pending eligibility when friend cancels', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const alice = `0:${'11'.repeat(32)}`;
  const bob = `0:${'22'.repeat(32)}`;
  await db.prepare("INSERT INTO warmup_reward_campaigns VALUES (?,'testnet','OPEN',1)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  await db.prepare("INSERT INTO warmup_reward_inventory VALUES (?,'T1',1,0)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  await db.batch(buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: WARMUP_REWARD_CAMPAIGN.id, requirements: { T1: 1 }, roundId: 2, nowSec: 1 }));
  let current = alice;
  let legacyChestCreations = 0;
  const ctx = { env: { A9_NETWORK: 'testnet', A9_CHEST_OPEN_ENABLED: '1' }, socialStore: new D1SocialStore({ db }),
    questCardEngine: new D1QuestCardEngine({ db }), nowSec: 100,
    chestEngine: { getWarmupRoundChest: async () => null, ensureWarmupRoundChest: async () => { legacyChestCreations += 1; } },
    stateStore: { getProtocolState: () => ({ dataAvailable: true, currentRoundId: 1 }) },
    auth: { wallet: async () => ({ accountId: current, walletKey: current, walletAddress: current, network: '-3' }) },
    resolveUpcomingWarmupRoundId: () => 2, resolveReferrer: async v => v || null,
    buildWarmupInviteLink: async () => 'https://example.test/invite', walletStateResolver: async () => ({ state: 'active' }),
    pilotAllows: () => true, ok: data => ({ status: 200, data }), err: (code, message, status) => ({ status, code, message }) };
  const register = body => handleSocialPredictionRoutes({ ...ctx, method: 'POST', pathname: '/api/warmup/register', body });
  assert.equal((await register({ roundId: 2 })).status, 200);
  current = bob;
  ctx.walletStateResolver = async () => { throw new Error('rpc unavailable'); };
  assert.equal((await register({ roundId: 2, referrerId: alice })).code, 'WARMUP_WALLET_UNAVAILABLE');
  assert.equal(await ctx.socialStore.getWarmupReservation(2, bob), null);
  ctx.walletStateResolver = async () => ({ state: 'uninitialized' });
  assert.equal((await register({ roundId: 2, referrerId: alice })).code, 'WARMUP_WALLET_INACTIVE');
  assert.equal(await ctx.socialStore.getWarmupReservation(2, bob), null);
  ctx.walletStateResolver = async () => ({ state: 'active' });
  assert.equal((await register({ roundId: 2, referrerId: alice })).status, 200);
  assert.equal((await register({ roundId: 2, referrerId: alice })).status, 200);
  assert.equal(legacyChestCreations, 0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM warmup_reward_eligibilities WHERE status='PENDING'").first()).n, 1);
  const cancelled = await handleSocialPredictionRoutes({ ...ctx, method: 'POST', pathname: '/api/warmup/cancel', body: { roundId: 2 } });
  assert.equal(cancelled.status, 200);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM warmup_reward_eligibilities WHERE status='PENDING'").first()).n, 0);
  ctx.env.A9_CHEST_OPEN_ENABLED = '0';
  assert.equal((await register({ roundId: 2, referrerId: alice })).status, 200);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM warmup_reward_eligibilities WHERE status='PENDING'").first()).n, 0);
  assert.equal((await register({ roundId: 3, referrerId: alice })).code, 'WARMUP_ROUND_CHANGED');
  ctx.stateStore = { getProtocolState: () => ({ dataAvailable: false, currentRoundId: null }) };
  assert.equal((await register({ roundId: 2, referrerId: alice })).code, 'WARMUP_ROUND_UNAVAILABLE');
  ctx.env.A9_CHEST_OPEN_ENABLED = '1';
  ctx.stateStore = { getProtocolState: () => ({ dataAvailable: true, currentRoundId: 10 }) };
  ctx.resolveUpcomingWarmupRoundId = () => 11;
  current = alice;
  assert.equal((await register({ roundId: 11 })).status, 200);
  current = bob;
  assert.equal((await register({ roundId: 11, referrerId: alice })).status, 200);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM warmup_reward_eligibilities WHERE status='PENDING'").first()).n, 0);
});

test('failed reward hold rolls back the reservation in the same transaction', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const alice = `0:${'11'.repeat(32)}`;
  const bob = `0:${'22'.repeat(32)}`;
  const social = new D1SocialStore({ db });
  await db.prepare("INSERT INTO warmup_reward_campaigns VALUES (?,'testnet','OPEN',1)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  await db.prepare("INSERT INTO warmup_reward_inventory VALUES (?,'T1',1,0)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  await db.batch(buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: WARMUP_REWARD_CAMPAIGN.id, requirements: { T1: 1 }, roundId: 2, nowSec: 1 }));
  await social.reserveWarmup({ roundId: 2, tgUserId: alice, walletAddress: alice, walletActive: true }, 100);
  db.exec("CREATE TRIGGER reject_reward BEFORE INSERT ON warmup_reward_eligibilities BEGIN SELECT RAISE(ABORT,'test reward write failure'); END;");
  await assert.rejects(social.reserveWarmup({ roundId: 2, tgUserId: bob, walletAddress: bob, walletActive: true, referrerId: alice,
    rewardCampaign: { campaignId: WARMUP_REWARD_CAMPAIGN.id, network: 'testnet' } }, 101));
  assert.equal(await social.getWarmupReservation(2, bob), null);
  assert.equal(await social.getReferrer(bob), null, 'failed reservation must roll back newly created referral binding');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM warmup_reward_eligibilities').first()).n, 0);
});

test('previously bound invitee without referrerId in body gets 503 when wallet state is unavailable', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const alice = `0:${'31'.repeat(32)}`;
  const bob = `0:${'32'.repeat(32)}`;
  const social = new D1SocialStore({ db });
  await social.bindReferral(bob, alice, 50);
  await db.prepare("INSERT INTO warmup_reward_campaigns VALUES (?,'testnet','OPEN',10)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  await db.prepare("INSERT INTO warmup_reward_inventory VALUES (?,'T1',10,0)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
  const res = await handleSocialPredictionRoutes({
    method: 'POST', pathname: '/api/warmup/register', query: {}, body: { roundId: 2 }, headers: {}, nowSec: 100,
    env: { A9_NETWORK: 'testnet', A9_CHEST_OPEN_ENABLED: '1' },
    socialStore: social,
    questCardEngine: new D1QuestCardEngine({ db }),
    chestEngine: { getWarmupRoundChest: async () => null },
    stateStore: { getProtocolState: () => ({ dataAvailable: true, currentRoundId: 1 }) },
    walletStateResolver: async () => { throw new Error('rpc down'); },
    auth: { wallet: async () => ({ accountId: bob, walletKey: bob, walletAddress: bob, network: 'testnet' }) },
    resolveReferrer: async () => null,
    resolveUpcomingWarmupRoundId: () => 2,
    pilotAllows: () => true, pilotDenied: () => ({ status: 403 }),
    ok: (data) => ({ status: 200, body: { ok: true, data } }),
    err: (code, message, status = 400) => ({ status, body: { ok: false, error: { code, message } } }),
  });
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'WARMUP_WALLET_UNAVAILABLE');
  assert.equal(await social.getWarmupReservation(2, bob), null);
});

test('D1 concurrent invitations leave one consistent referral and reservation', async (t) => {
  const fixture = await createMiniflareD1(MIGRATIONS);
  if (!fixture) return t.skip('Miniflare is not installed');
  try {
    const social = new D1SocialStore({ db: fixture.db });
    const a = `0:${'41'.repeat(32)}`, b = `0:${'42'.repeat(32)}`, invited = `0:${'43'.repeat(32)}`;
    const db = fixture.db;
    await db.prepare("INSERT INTO warmup_reward_campaigns VALUES (?,'testnet','OPEN',2)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
    await db.prepare("INSERT INTO warmup_reward_inventory VALUES (?,'T1',2,0)").bind(WARMUP_REWARD_CAMPAIGN.id).run();
    await db.batch(buildSupplyReserveStatements(db, { ownerType: 'WARMUP_POOL', ownerRef: WARMUP_REWARD_CAMPAIGN.id,
      requirements: { T1: 2 }, roundId: 2, nowSec: 1 }));
    for (const wallet of [a, b]) await social.reserveWarmup({ roundId: 2, tgUserId: wallet, walletAddress: wallet, walletActive: true }, 90);
    const results = await Promise.allSettled([a, b].map(referrerId => social.reserveWarmup({
      roundId: 2, tgUserId: invited, walletAddress: invited, walletActive: true, referrerId,
      rewardCampaign: { campaignId: WARMUP_REWARD_CAMPAIGN.id, network: 'testnet' },
    }, 100)));
    assert.ok(results.some(result => result.status === 'fulfilled'));
    const ref = await social.getReferrer(invited);
    const reservation = await fixture.db.prepare('SELECT referrer_tg_id FROM warmup_reservations WHERE round_id=2 AND tg_user_id=?').bind(invited).first();
    assert.ok([a, b].includes(ref));
    assert.equal(reservation.referrer_tg_id, ref);
    const holds = await db.prepare("SELECT inviter_key FROM warmup_reward_eligibilities WHERE invitee_key=? AND status='PENDING'").bind(invited).all();
    assert.deepEqual(holds.results.map(row => row.inviter_key), [ref]);
  } finally { await fixture.dispose(); }
});
