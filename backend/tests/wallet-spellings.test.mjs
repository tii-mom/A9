import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';
import { addressAliases, addressKey } from '../src/ton-address.mjs';
import { D1SocialStore, D1PresaleRepo } from '../src/d1-growth-store.mjs';
import { SocialStore } from '../src/social-store.mjs';
import { D1PromoStore } from '../src/d1-promo-store.mjs';
import { QuestCardEngine } from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1V17RewardEngine, pickDeterministicAirdropWinner } from '../src/v17-rewards.mjs';
import { readMainnetReferrals } from '../src/mainnet-referrals.mjs';

const raw = '0:' + 'fbfe'.repeat(16);
const mixed = '0:' + 'FbFe'.repeat(16);
const other = '0:' + 'ab'.repeat(32);
const [, bounce, friendly] = addressAliases(raw);
const standard = friendly.replaceAll('-', '+').replaceAll('_', '/');
const spellings = [raw, mixed, raw.toUpperCase(), bounce, friendly, standard];
const database = () => createSqliteD1(FRESH_SCHEMA);
const promo = db => new D1PromoStore({ db, hotWalletAddress: other });

test('fixture covers the standard and URL-safe alphabets and distinct workchains', () => {
  assert.equal(new Set(spellings).size, 6);
  for (const s of spellings) assert.equal(addressKey(s), raw);
  assert.notEqual(addressKey('-1' + raw.slice(1)), raw);
  assert.notEqual(addressKey(friendly.toLowerCase()), raw);
});

for (const [label, make] of [['memory', () => new SocialStore()], ['D1', () => new D1SocialStore({ db: database() })]]) {
  test(label + ' one registration, one referral, one cancellation across spellings', async () => {
    const store = make();
    await store.registerWarmup({ walletAddress: other }, 100);
    for (const walletAddress of spellings) await store.registerWarmup({ walletAddress, referrerWallet: other }, 101);
    const board = await store.getWarmupLeaderboard();
    assert.equal(board.length, 2);
    assert.equal(board.find(r => r.walletAddress === other).validInvites, 1);
    await store.cancelWarmup({ walletAddress: standard }, 102);
    assert.equal((await store.getWarmupLeaderboard()).length, 1);
  });

  test(label + ' same member keeps original join time and cannot switch teams via an alias', async () => {
    const store = make();
    await store.createOrBindTeamGroup({ teamId: 'a', captainWallet: other }, 100);
    await store.createOrBindTeamGroup({ teamId: 'b', captainWallet: 'captain-B' }, 100);
    for (const [i, walletAddress] of [mixed, standard, ...spellings].entries()) {
      const team = await store.joinTeam({ teamId: 'a', walletAddress }, 110 + i);
      assert.equal(team.memberCount, 2);
    }
    assert.equal((await store.listTeamMembersWithJoinTime('a')).find(m => addressKey(m.walletAddress) === raw).joinedAt, 110);
    await assert.rejects(async () => store.joinTeam({ teamId: 'b', walletAddress: mixed }, 120), {code:'TEAM_SWITCH_COOLDOWN'});
  });

  test(label + ' warmup V2 counts a verified invite under a different referrer spelling', async () => {
    const store = make();
    await store.reserveWarmup({roundId:1, tgUserId:'123', walletAddress:raw, walletActive:true}, 1);
    await store.reserveWarmup({roundId:1, tgUserId:'456', walletAddress:other, walletActive:true, referrerId:mixed}, 2);
    const row = await store.getWarmupReservation(1,'123');
    assert.deepEqual([row.rawInvites,row.validInvites], [1,1]);
  });
}

test('settlement reads a mixed-case historical invite and invalidates stale evidence', async () => {
  const db = database();
  const insert = subject => db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(subject,other,5).run();
  await insert(mixed);
  const { referrals, guards } = await readMainnetReferrals(db, [{walletKey:raw}]);
  assert.equal(referrals.get(raw)?.wallet, other);
  const check = () => db.prepare('SELECT '+guards[0].predicate+' AS ok').bind(...guards[0].args).first();
  assert.equal((await check()).ok, 1);
  await insert(standard);
  assert.equal((await check()).ok, 0);
});

test('one historical promo balance and a single fee intent even with concurrent retries', async () => {
  const db = database(), engine = promo(db);
  await db.prepare("INSERT INTO promo_balances VALUES (?, '123', '0', 1)").bind(mixed).run();
  assert.equal((await engine.getBalance(raw)).claimableRaw, '123');
  await engine.creditReward(standard, 10n, 12);
  const claims = await Promise.all(spellings.map(w => engine.createClaimIntent(w, 20)));
  assert.equal(new Set(claims.map(c => c.claimId)).size, 1);
  assert.equal((await engine.getBalance(friendly)).claimableRaw, '133');
  assert.equal(await engine.hasPendingClaim(standard, 22), true);
  await assert.rejects(engine.prepareAtomicMergeBalance(bounce, other, 23), {code:'PENDING_CLAIM_ACTIVE'});
});

test('two historical balances require reconciliation, no automatic sum or new fee intent', async () => {
  const db = database(), engine = promo(db);
  for (const w of [standard,raw]) await db.prepare("INSERT INTO promo_balances VALUES (?, '123', '0', 1)").bind(w).run();
  await assert.rejects(engine.createClaimIntent(raw, 12), {code:'CONFLICT'});
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM promo_claims').first()).n, 0);
});

test('legacy null-key orders count toward quota, conversion and buyer totals once', async () => {
  const db = database(), repo = new D1PresaleRepo({db});
  for (const [i, wallet] of [mixed,standard].entries()) await db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES(?,?,NULL,'10','1',?,'COMPLETED',1,1)`).bind('old'+i,wallet,'memo'+i).run();
  const order = {orderId:'new',walletKey:raw,walletAddress:raw,tonNano:1n,a9AmountRaw:1n,memo:'new',expiresAt:100,createdAt:2,updatedAt:2};
  assert.equal(await repo.insertOrderIfCapacity(order,{capA9Raw:1000n,userQuotaNano:20n,nowSec:2}),false);
  assert.deepEqual(await repo.listCompletedWalletKeys(),[raw]);
  await new D1SocialStore({db}).reserveWarmup({roundId:1,tgUserId:'123',walletAddress:raw,walletActive:true}, 2);
  assert.equal(await repo.countReadyWarmupWallets(1), 1);
});

for (const [label,schema] of [['fresh',FRESH_SCHEMA],['migrations',MIGRATIONS]]) {
  test(label + ' referral history, replay, self-referral and airdrop use one identity', async () => {
    const db = createSqliteD1(schema);
    const questCardEngine = new D1QuestCardEngine({db}), rewards = new D1V17RewardEngine({db});
    const settle = (referrerWallet,refereeWallet) => rewards.settleStakeReferral({
      roundId:1,referrerWallet,refereeWallet,stakeRaw:'200000000000000',questCardEngine
    },1000);
    await settle(mixed,other);
    assert.equal((await settle(standard,addressAliases(other)[1])).duplicate,true);
    await assert.rejects(settle(raw,standard),{code:'SELF_REFERRAL'});
    for (const s of spellings) assert.equal((await rewards.getUserStakeReferrals(s)).count,1);
    const winner = await pickDeterministicAirdropWinner(1,spellings,'a'.repeat(64));
    assert.equal(winner.participantCount,1);
  });
}

test('32 concurrent enrollments share one join time, switch cooldown and reward attribution', async () => {
  const db = database();
  const store = new D1SocialStore({db});
  for (const teamId of ['a','b']) await store.createOrBindTeamGroup({teamId,captainWallet:teamId},1);
  await Promise.all(Array.from({length:32}, (_,i) => store.joinTeam({
    teamId:'a', walletAddress:spellings[i%spellings.length], referrerId:other
  }, 10+i)));
  assert.equal((await store.getTeamByWallet(standard)).memberCount,2);
  assert.equal((await store.listTeamMembersWithJoinTime('a')).find(r => r.walletAddress===raw).joinedAt,10);
  assert.deepEqual(await store.listDirectReferees([other]),[raw]);
  await assert.rejects(store.createOrBindTeamGroup({teamId:'new',captainWallet:standard},20),{code:'TEAM_SWITCH_COOLDOWN'});
  await store.joinTeam({teamId:'b',walletAddress:mixed},604810);
  assert.equal((await store.getTeamByWallet(raw)).teamId,'b');
  assert.equal((await store.getTeamByWallet('a')).memberCount,1);
});

test('parallel signups and re-registrations never multiply invite credit', async () => {
  const db = database(), store = new D1SocialStore({db});
  await store.registerWarmup({walletAddress:other},1);
  const enroll = (walletAddress, i) => store.registerWarmup({walletAddress,referrerWallet:other}, i+2);
  await Promise.all(spellings.map(enroll));
  await store.cancelWarmup({walletAddress:standard},20);
  await Promise.all(spellings.map(enroll));
  const board = await store.getWarmupLeaderboard();
  assert.equal(board.length,2);
  assert.equal(board[0].validInvites,1);
});

test('mainnet attribution rejects conflicting spellings and keeps workchains and byte case distinct', async () => {
  const db = database();
  const add = (s, r) => db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(s,r,4).run();
  const read = () => readMainnetReferrals(db,[{walletKey:raw}]);
  await add('-1'+raw.slice(1),other);
  await add(friendly.toLowerCase(),other);
  assert.equal((await read()).referrals.size,0);
  await add(mixed,other);
  await add(standard,'0:'+'13'.repeat(32));
  await assert.rejects(read(),{code:'REFERRER_UNRESOLVED'});
  await assert.rejects(new D1SocialStore({db}).getReferrer(raw),{code:'REFERRAL_CHANGED'});
});

test('warmup reward holds recognize original alias and never hold twice or allow a self-invite', async () => {
  const { D1WarmupRewardHolds } = await import('../src/d1-warmup-reward-holds.mjs');
  const { buildSupplyReserveStatements } = await import('../src/d1-card-supply-reservations.mjs');
  const db = database(), store = new D1SocialStore({db});
  const ledger = new D1WarmupRewardHolds({db});
  db.exec("INSERT INTO warmup_reward_campaigns VALUES ('test','testnet','OPEN',5)");
  db.exec("INSERT INTO warmup_reward_inventory VALUES ('test','T1',5,0)");
  await db.batch(buildSupplyReserveStatements(db,{ownerType:'WARMUP_POOL',ownerRef:'test',requirements:{T1:5},roundId:1,nowSec:1}));
  await store.reserveWarmup({roundId:1,tgUserId:raw,walletAddress:raw,walletActive:true},2);
  await db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(other,standard,3).run();
  await store.reserveWarmup({roundId:1,tgUserId:other,walletAddress:other,walletActive:true,
    rewardCampaign:{network:'testnet',campaignId:'test'}},4);
  const args={campaignId:'test',network:'testnet',roundId:1,inviterKey:mixed,inviteeKey:other};
  assert.equal(await ledger.reserve(args,5),null);
  assert.throws(() => ledger.buildReserveStatement({...args,inviteeKey:friendly},6),/invalid reward/);
  assert.throws(() => ledger.buildReserveStatement({...args,network:'mainnet',inviterKey:addressAliases(raw)[3]},6),/invalid reward/);
  const holds = await db.prepare('SELECT inviter_key,invitee_key FROM warmup_reward_eligibilities').all();
  assert.equal(holds.results.length,1);
  assert.equal(holds.results[0].inviter_key,raw);
  assert.equal(holds.results[0].invitee_key,other);
});

test('operator counts first attribution once across days, without wallet disclosure', async t => {
  const { fixture, env, now, midnight } = await import('./helpers/ops-fixture.mjs');
  const { readOpsDashboard } = await import('../src/ops-dashboard.mjs');
  const f = fixture(t);
  f.run('INSERT INTO wallet_bindings(tg_user_id,wallet_address,wallet_key,bound_at,updated_at) VALUES(?,?,?,?,?)',
    'owner',bounce,raw,midnight,midnight);
  for(const [i,s] of [standard,mixed,raw].entries()) f.run('INSERT INTO referrals VALUES(?,?,?)',s,other,midnight-1+i);
  const report = await readOpsDashboard({db:f.db,env,nowSec:now});
  assert.equal(report.day.referralBindings,0);
  assert.equal(report.cumulative.referralBindings,1);
  assert.equal(report.cumulative.referralsWithWallet,1);
  assert.equal(report.day.invitedBoundUsers,1);
  for (const form of spellings) assert.ok(!JSON.stringify(report).includes(form));
});

test('mainnet referral entry rejects a test-only tag before any binding', async () => {
  const { makeV5R1Wallet, proveWalletSession, TEST_APP_ORIGIN } = await import('./helpers/test-env.mjs');
  const { createApiRouter } = await import('../src/api.mjs');
  const db = database(), socialStore = new D1SocialStore({db});
  const env = {A9_NETWORK:'mainnet', A9_PUBLIC_ORIGIN:TEST_APP_ORIGIN, A9_PILOT_MODE:'public'};
  const router = createApiRouter({env,socialStore});
  const user = await makeV5R1Wallet({network:'-239'});
  const headers = await proveWalletSession(router,user,{network:'-239'});
  const bind = ref => router({method:'POST',pathname:'/api/referral/attribution',headers,body:{ref},nowSec:1001});
  const blocked = await bind(addressAliases(raw)[3]);
  assert.equal(blocked.status,400,JSON.stringify(blocked.body));
  assert.equal(await socialStore.getReferrer(user.address),null);
  assert.equal((await bind(standard)).status,200);
  assert.equal(await socialStore.getReferrer(user.address),raw);
});

test('a late claim under an alias rolls the entire wallet transfer back', async () => {
  const db = database(), engine = promo(db);
  await engine.creditReward(raw, 100n, 1);
  const plan = await engine.prepareAtomicMergeBalance(mixed,other,2);
  await engine.createClaimIntent(standard, 3);
  await assert.rejects(db.batch(plan.buildStmts()), /constraint/i);
  assert.equal((await engine.getBalance(bounce)).claimableRaw,'100');
  assert.equal((await engine.getBalance(other)).claimableRaw,'0');
});

test('mixed legacy edges cannot create a referral cycle', async () => {
  const db = database(), store = new D1SocialStore({db});
  await db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(mixed,other,1).run();
  assert.equal(await store.bindReferral(other,standard,2),null);
  assert.equal(await store.getReferrer(other),null);
});

test('newbie cards cannot be claimed twice by changing spelling and user ID', async () => {
  const db = database(), cards = new D1QuestCardEngine({db});
  const claims = await Promise.all(spellings.map((walletAddress,i) =>
    cards.claimNewbieCards({userId:'user'+i,walletAddress},1000+i)));
  assert.equal(claims.filter(c => c.claimed).length,1);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM quest_cards WHERE source_kind='NEWBIE_FREE'").first()).n,20);
});

test('a seller under a different ID and address spelling cannot lock their own listing', async () => {
  const db = database(), cards = new D1QuestCardEngine({db, teamWalletAddress:other});
  const seller = {userId:'4001',walletAddress:mixed};
  const card = await cards.mintCard({...seller,tier:'T3',tradable:true,sourceKind:'CHEST'},4000);
  const listing = await cards.createListing({...seller,cardId:card.cardId,askA9Raw:'1000000000000'},4001);
  for (const buyerWalletAddress of spellings) {
    await assert.rejects(cards.lockListingForBuy({listingId:listing.listingId,buyerUserId:'4002',buyerWalletAddress},4010),
      {code:'SELF_TRADE_FORBIDDEN'});
  }
  assert.equal((await db.prepare('SELECT status FROM quest_card_listings').first()).status,'OPEN');
});

test('in-memory newbie quota is wallet-bound across IDs and subsequent retries', async () => {
  const cards = new QuestCardEngine();
  const attempts = await Promise.all(spellings.map((walletAddress,i) =>
    cards.claimNewbieCards({userId:'other'+i,walletAddress},1000+i)));
  assert.equal(attempts.filter(c => c.claimed).length,1);
  assert.ok(attempts.slice(1).every(c => c.alreadyClaimed && !c.cards.length));
});

test('legacy newbie claims cannot mint again or reveal cards to a different ID', async () => {
  const db = database(), cards = new D1QuestCardEngine({db});
  await db.prepare('INSERT INTO quest_card_newbie_claims VALUES (?,?,20,1)').bind('legacy',mixed).run();
  const result = await cards.claimNewbieCards({userId:raw,walletAddress:standard},2);
  assert.equal(result.alreadyClaimed,true);
  assert.deepEqual(result.cards,[]);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM quest_cards').first()).n,0);
});

test('local workerd D1 rolls back losing claims, including both supply counters', async t => {
  const { createMiniflareD1 } = await import('./helpers/test-env.mjs');
  const fixture = await createMiniflareD1(MIGRATIONS);
  if (!fixture) return t.skip('Miniflare is not installed');
  t.after(() => fixture.dispose());
  const { db } = fixture;
  const cards = new D1QuestCardEngine({db});
  const attempts = await Promise.all(spellings.map((walletAddress,i) =>
    cards.claimNewbieCards({userId:'legacy'+i,walletAddress},1000+i)));
  assert.equal(attempts.filter(c => c.claimed).length,1);
  assert.ok(attempts.filter(c => !c.claimed).every(c => c.alreadyClaimed && !c.cards.length));
  const read = async sql => (await db.prepare(sql).first()).n;
  assert.equal(await read("SELECT COUNT(*) n FROM quest_cards WHERE source_kind='NEWBIE_FREE'"),20);
  assert.equal(await read('SELECT COUNT(*) n FROM quest_card_newbie_claims'),1);
  assert.equal(await read("SELECT minted_count n FROM quest_card_promo_quotas WHERE channel='NEWBIE_FREE' AND tier='T1'"),20);
  assert.equal(await read("SELECT minted_count n FROM quest_card_batch_caps WHERE batch_id='batch_1' AND pool_key='T1_NEWBIE_BOUND'"),20);
});
