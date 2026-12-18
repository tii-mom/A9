#!/usr/bin/env node
// A9 Protocol v16.1 — Actuarial & Anti-Abuse Hardening Regression Suite (M-1 ~ M-5)
// Tests 1:1 parity across both in-memory engines and migrated SQLite D1 (0001..0012).
import assert from 'node:assert/strict';
import { createApiRouter } from '../src/api.mjs';
import { MemoryIdentityStore, D1IdentityStore, REBIND_DELAY_SEC } from '../src/auth.mjs';
import { ChestEngine, CHEST_MALL_CATALOG, PAID_CHEST_CRIT_TIERS, FREE_CHEST_CHAIN, CAPTAIN_FOUNDING_BONUS_RAW, CAPTAIN_MIN_TEAM_MEMBERS } from '../src/chest-engine.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { PresaleHotWalletEngine, REFERRAL_BPS } from '../src/presale-hotwallet.mjs';
import { PromoHotWalletEngine } from '../src/promo-hotwallet.mjs';
import { D1PromoStore } from '../src/d1-promo-store.mjs';
import { SocialStore, TEAM_SWITCH_COOLDOWN_SEC } from '../src/social-store.mjs';
import { PredictionEngine, VOUCHER_TTL_MS, MAX_PRED_REWARD_PER_USER_RAW, PRED_POOL_PER_BET_RAW } from '../src/growth-engine.mjs';
import { D1SocialStore, D1PredictionEngine, D1PresaleStore } from '../src/d1-growth-store.mjs';
import { MemoryPromoBudgetLedger, D1PromoBudgetLedger, PROMO_BUDGET_BUCKETS } from '../src/promo-budget.mjs';
import { TEST_BOT_TOKEN, createSqliteD1, MIGRATIONS, completePurchase, makeV4R2Wallet, proveWalletSession, TEST_APP_ORIGIN } from './helpers/test-env.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const HOT = '0:' + '11'.repeat(32);
const A9 = 1_000_000_000n;
const W = (hexByte) => '0:' + hexByte.repeat(32);

function makeStateStore() {
  const round1 = { status: 1, stakeOpenAt: 500, stakeCloseAt: 50000, qualifiedCandles: 0 };
  return {
    round1,
    stateStore: {
      getTiming: () => ({ observationSeconds: 86400 }),
      getProtocolState: () => ({ dataAvailable: true, currentRoundId: 1, successCount: 0 }),
      listRounds: () => [{ roundId: 1, round: round1, candles: [] }],
      getRound: (id) => (Number(id) === 1 ? { roundId: 1, round: round1, candles: [] } : null),
    },
  };
}

async function buildStack(backend, { budgetOverrides = null, walletStateResolver = null, telegramGroupVerifier = null } = {}) {
  const activeWallets = new Set();
  const { round1, stateStore } = makeStateStore();
  const stateResolver = walletStateResolver || (async (addr) => ({ state: activeWallets.has(addr) ? 'active' : 'uninitialized' }));
  if (backend === 'memory') {
    const budgetLedger = new MemoryPromoBudgetLedger(budgetOverrides ? { caps: budgetOverrides } : undefined);
    const promoEngine = new PromoHotWalletEngine({ hotWalletAddress: HOT });
    const socialStore = new SocialStore();
    const predictionEngine = new PredictionEngine({ budgetLedger });
    const chestEngine = new ChestEngine({ budgetLedger });
    const identityStore = new MemoryIdentityStore({
      onWalletRebound: ({ fromWalletAddress, toWalletAddress, nowSec }) => promoEngine.mergeBalance(fromWalletAddress, toWalletAddress, nowSec),
    });
    const presaleEngine = new PresaleHotWalletEngine({
      hotWalletAddress: HOT, open: true, promoEngine, socialStore, identityStore, chestEngine, budgetLedger,
    });
    const router = createApiRouter({
      env: { A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_ADMIN_TOKEN: 'adm-act', A9_PILOT_MODE: 'public', A9_CHEST_OPEN_ENABLED: '1', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet' },
      stateStore, promoEngine, presaleEngine, socialStore, predictionEngine, chestEngine, budgetLedger, identityStore,
      walletStateResolver: stateResolver,
      telegramGroupVerifier,
    });
    return { db: null, router, round1, budgetLedger, promoEngine, presaleEngine, socialStore, predictionEngine, chestEngine, identityStore, activeWallets };
  }
  const db = createSqliteD1(MIGRATIONS);
  if (budgetOverrides) {
    for (const [bucket, cap] of Object.entries(budgetOverrides)) {
      await db.prepare('UPDATE promo_budget_ledger SET cap_raw = ?, spent_raw = ? WHERE bucket_key = ?').bind(String(cap), '0', bucket).run();
    }
  }
  const budgetLedger = new D1PromoBudgetLedger({ db });
  const promoEngine = new D1PromoStore({ db, hotWalletAddress: HOT });
  const socialStore = new D1SocialStore({ db });
  const predictionEngine = new D1PredictionEngine({ db, budgetLedger });
  const chestEngine = new D1ChestEngine({ db, budgetLedger });
  const identityStore = new D1IdentityStore({
    db,
    onWalletRebound: ({ fromWalletAddress, toWalletAddress, nowSec }) => promoEngine.mergeBalance(fromWalletAddress, toWalletAddress, nowSec),
  });
  const presaleEngine = new D1PresaleStore({
    db, hotWalletAddress: HOT, open: true, promoEngine, socialStore, identityStore, chestEngine, budgetLedger,
  });
  const router = createApiRouter({
    env: { A9_BOT_TOKEN: TEST_BOT_TOKEN, A9_ADMIN_TOKEN: 'adm-act', A9_PILOT_MODE: 'public', A9_CHEST_OPEN_ENABLED: '1', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN, A9_NETWORK: 'testnet' },
    stateStore, promoEngine, presaleEngine, socialStore, predictionEngine, chestEngine, budgetLedger, identityStore,
    walletStateResolver: stateResolver,
    telegramGroupVerifier,
  });
  return { db, router, round1, budgetLedger, promoEngine, presaleEngine, socialStore, predictionEngine, chestEngine, identityStore, activeWallets };
}

console.log('Running A9 v16.1 Actuarial & Anti-Abuse Hardening tests (Memory + D1 0001..0012)...');

await test('M-4 constants & warmup leaderboard alignment (6% referral, 6-tier integer chest catalog, 5-tier free chests, 300M budget cap)', async () => {
  assert.equal(REFERRAL_BPS, 6n);
  assert.equal(CHEST_MALL_CATALOG.chest_bronze.maxBoostBps, 0);
  assert.equal(CHEST_MALL_CATALOG.chest_silver.maxBoostBps, 0);
  assert.equal(CHEST_MALL_CATALOG.chest_gold.maxBoostBps, 0);
  assert.equal(CHEST_MALL_CATALOG.chest_platinum.maxBoostBps, 0);
  assert.equal(CHEST_MALL_CATALOG.chest_diamond.maxBoostBps, 0);
  assert.equal(CHEST_MALL_CATALOG.chest_legendary.maxBoostBps, 0);

  const totalCritWeight = PAID_CHEST_CRIT_TIERS.reduce((s, t) => s + Number(t.weight || 0), 0);
  assert.equal(totalCritWeight, 100);
  const expectedRatio = PAID_CHEST_CRIT_TIERS.reduce((s, t) => s + (t.weight / 100) * ((t.minRatio + t.maxRatio) / 2), 0);
  assert.ok(expectedRatio <= 0.155, `expectedRatio ${expectedRatio} exceeded 0.155`);
  const legendaryExpectedBoost = (CHEST_MALL_CATALOG.chest_legendary.maxBoostBps / 10000) * expectedRatio;
  assert.ok(legendaryExpectedBoost < 0.05, `legendaryExpectedBoost ${legendaryExpectedBoost} exceeded 0.05`);
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'bronze').rewardA9Raw, String(200n * A9));
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'bronze').requiredAssists, 0);
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'silver').rewardA9Raw, String(1_000n * A9));
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'silver').minVolumeNano, '0');
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'gold').rewardA9Raw, String(8_000n * A9));
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'gold').minVolumeNano, String(30n * A9));
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'platinum').rewardA9Raw, String(40_000n * A9));
  assert.equal(FREE_CHEST_CHAIN.find((c) => c.tier === 'diamond').rewardA9Raw, String(200_000n * A9));

  const legacyFourBudget =
    BigInt(PROMO_BUDGET_BUCKETS.presale_promo) +
    BigInt(PROMO_BUDGET_BUCKETS.free_chest_captain) +
    BigInt(PROMO_BUDGET_BUCKETS.prediction) +
    BigInt(PROMO_BUDGET_BUCKETS.warmup);
  assert.equal(legacyFourBudget, 300_000_000n * A9);
  assert.equal(PROMO_BUDGET_BUCKETS.stake_referral, String(200_000_000n * A9));
  assert.equal(PROMO_BUDGET_BUCKETS.round_airdrop, String(50_000_000n * A9));
  const totalBudget = Object.values(PROMO_BUDGET_BUCKETS).reduce((s, v) => s + BigInt(v), 0n);
  assert.equal(totalBudget, 550_000_000n * A9);

  // GET /api/warmup/leaderboard must NOT fall back to legacy 8,000,000 A9 WARMUP_TIERS
  const { router, socialStore } = await buildStack('memory');
  await socialStore.registerWarmup({ roundId: 2, walletAddress: W('aa') }, 1000);
  const lbRes = await router({ method: 'GET', pathname: '/api/warmup/leaderboard', query: { roundId: '2' }, nowSec: 1005 });
  assert.equal(lbRes.status, 200);
  assert.deepEqual(lbRes.body.data, []);
});

for (const backend of ['memory', 'd1']) {
  await test(`[${backend}] M-1: regular team member cannot inherit team volume/TG count; captain counts only post-join orders; 7-day team switch cooldown`, async () => {
    const stack = await buildStack(backend, {
      telegramGroupVerifier: async () => ({ botInGroup: true, operatorIsAdmin: true, chatId: '-100777', groupHandle: '@squad777', tgMemberCount: 150 }),
    });
    const { router, identityStore, socialStore, presaleEngine, chestEngine } = stack;
    const captain = await makeV4R2Wallet();
    const member = await makeV4R2Wallet();
    const W_CAP = captain.address;
    const W_MEM = member.address;
    const W_WHALE = W('a3');
    const W_CAP2 = W('a4');

    await identityStore.bindWallet('101', W_CAP, 900);
    await identityStore.bindWallet('102', W_MEM, 900);
    await identityStore.bindWallet('103', W_WHALE, 900);
    await identityStore.bindWallet('104', W_CAP2, 900);

    // Whale completes 99.99 GRAM (chest_diamond) purchase BEFORE joining captain's team (at t=1000)
    await completePurchase(presaleEngine, W_WHALE, '99.99', 1000, { txHash: `pre-join-${backend}` });

    // Captain creates & binds TG group, MEM and WHALE join at t=2000
    await socialStore.createOrBindTeamGroup({ teamId: 'TM-M1', name: 'M1 Squad', captainWallet: W_CAP, tgGroupHandle: '@squad777' }, 1500);
    await socialStore.createOrBindTeamGroup({ teamId: 'TM-M1B', name: 'M1 Squad B', captainWallet: W_CAP2, tgGroupHandle: '@squad778' }, 1500);
    await socialStore.joinTeam({ teamId: 'TM-M1', walletAddress: W_MEM }, 2000);
    await socialStore.joinTeam({ teamId: 'TM-M1', walletAddress: W_WHALE }, 2000);

    // 7-day switch cooldown blocks MEM switching from TM-M1 to TM-M1B at t=2000 + 3 days
    await assert.rejects(
      async () => socialStore.joinTeam({ teamId: 'TM-M1B', walletAddress: W_MEM }, 2000 + 3 * 86400),
      { code: 'TEAM_SWITCH_COOLDOWN' },
    );

    // Unlock free Gold chest (>=30 GRAM volume gate) for both MEM and CAP: Bronze Starter (0 assists) -> Silver (2 assists) -> Gold (10 assists)
    for (const [uid, wallet] of [[W_MEM, W_MEM], [W_CAP, W_CAP]]) {
      const st = await chestEngine.claimStarterBronzeChests({ userId: uid, walletAddress: wallet }, 2100);
      const bronze = st.chests.find((x) => x.tier === 'bronze');
      await chestEngine.openChest({ chestId: bronze.chestId, userId: uid, walletAddress: wallet, predictionEngine: stack.predictionEngine }, 2105);
      const silver = (await chestEngine.listUserChests(uid)).freeChests.find((x) => x.tier === 'silver');
      await chestEngine.assistChest({ chestId: silver.chestId, helperUserId: `hs_${uid}_1`, helperWalletAddress: W('b1'), walletActive: true }, 2110);
      await chestEngine.assistChest({ chestId: silver.chestId, helperUserId: `hs_${uid}_2`, helperWalletAddress: W('b2'), walletActive: true }, 2111);
      await chestEngine.openChest({ chestId: silver.chestId, userId: uid, walletAddress: wallet, predictionEngine: stack.predictionEngine }, 2115);
      const gold = (await chestEngine.listUserChests(uid)).freeChests.find((x) => x.tier === 'gold');
      for (let k = 0; k < 10; k += 1) {
        const hx = (0xd0 + k).toString(16).padStart(2, '0');
        await chestEngine.assistChest({ chestId: gold.chestId, helperUserId: `hg_${uid}_${k}`, helperWalletAddress: '0:' + hx.repeat(32), walletActive: true }, 2200 + k);
      }
    }

    const capGold = (await chestEngine.listUserChests(W_CAP)).freeChests.find((x) => x.tier === 'gold');
    const memGold = (await chestEngine.listUserChests(W_MEM)).freeChests.find((x) => x.tier === 'gold');

    // Captain tries to open Gold before WHALE has any post-join order -> MUST FAIL (pre-join 100 GRAM excluded!)
    const capFailPre = await router({
      method: 'POST', pathname: `/api/chests/${capGold.chestId}/open`,
      headers: await proveWalletSession(router, captain, { nowSec: 2500 }), body: {}, nowSec: 2500,
    });
    assert.equal(capFailPre.status, 400);
    assert.equal(capFailPre.body.error.code, 'VOLUME_UNMET');

    // WHALE completes 99.99 GRAM (chest_diamond) purchase AFTER joining (at t=2600)
    await completePurchase(presaleEngine, W_WHALE, '99.99', 2600, { txHash: `post-join-${backend}` });

    // Regular member MEM STILL cannot inherit WHALE's team volume -> MUST FAIL
    const memFail = await router({
      method: 'POST', pathname: `/api/chests/${memGold.chestId}/open`,
      headers: await proveWalletSession(router, member, { nowSec: 2700 }), body: {}, nowSec: 2700,
    });
    assert.equal(memFail.status, 400);
    assert.equal(memFail.body.error.code, 'VOLUME_UNMET');

    // Captain CAN open Gold (8,000 A9) now that WHALE's post-join order is >= 30 GRAM!
    const capOk = await router({
      method: 'POST', pathname: `/api/chests/${capGold.chestId}/open`,
      headers: await proveWalletSession(router, captain, { nowSec: 2700 }), body: {}, nowSec: 2700,
    });
    assert.equal(capOk.status, 200);
    assert.equal(capOk.body.data.rewardA9Raw, String(8_000n * A9));

    // After 7-day cooldown expires, MEM can switch to TM-M1B cleanly
    const switched = await socialStore.joinTeam({ teamId: 'TM-M1B', walletAddress: W_MEM }, 2000 + TEAM_SWITCH_COOLDOWN_SEC + 1);
    assert.equal(switched.teamId, 'TM-M1B');
  });

  await test(`[${backend}] M-2: captain 5,000 A9 bonus requires >=3 bound members and deduplicates across team_id / tg_chat_id / captain_user_id / captain_wallet`, async () => {
    let verifierResp = { botInGroup: true, operatorIsAdmin: true, chatId: '-100888', groupHandle: '@g888', tgMemberCount: 80 };
    const { router, identityStore, socialStore, predictionEngine } = await buildStack(backend, {
      telegramGroupVerifier: async () => verifierResp,
    });
    const captain1 = await makeV4R2Wallet();
    const captain2 = await makeV4R2Wallet();
    const W_CAP1 = captain1.address;
    const W_CAP2 = captain2.address;
    const W_M1 = W('e3');
    const W_M2 = W('e4');
    const W_M3 = W('e5');
    const W_M4 = W('e6');

    await identityStore.bindWallet('201', W_CAP1, 900);
    await identityStore.bindWallet('202', W_CAP2, 900);

    // 1) Only 1 member (captain) -> blocked by TEAM_MEMBERS_BELOW_MIN
    await router({ method: 'POST', pathname: '/api/team/bind-tg', headers: await proveWalletSession(router, captain1, { nowSec: 1000 }), body: { teamId: 'TM-C1', name: 'C1', tgGroupHandle: '@g888' }, nowSec: 1000 });
    const v1 = await router({ method: 'POST', pathname: '/api/team/verify-tg', headers: await proveWalletSession(router, captain1, { nowSec: 1005 }), body: { teamId: 'TM-C1' }, nowSec: 1005 });
    assert.equal(v1.status, 200);
    assert.equal(v1.body.data.captainBonus.granted, false);
    assert.equal(v1.body.data.captainBonus.reason, 'BELOW_MIN_TEAM_MEMBERS');
    assert.equal(CAPTAIN_MIN_TEAM_MEMBERS, 3);

    // 2) Add 2 members (total 3) -> granted 5,000 A9
    await socialStore.joinTeam({ teamId: 'TM-C1', walletAddress: W_M1 }, 1010);
    await socialStore.joinTeam({ teamId: 'TM-C1', walletAddress: W_M2 }, 1011);
    const v2 = await router({ method: 'POST', pathname: '/api/team/verify-tg', headers: await proveWalletSession(router, captain1, { nowSec: 1015 }), body: { teamId: 'TM-C1' }, nowSec: 1015 });
    assert.equal(v2.body.data.captainBonus.granted, true);
    assert.equal(v2.body.data.captainBonus.amountRaw, CAPTAIN_FOUNDING_BONUS_RAW.toString());
    assert.equal((await predictionEngine.getUserSummary(W_CAP1)).pendingActivationRaw, String(5_000n * A9));

    // 3) Bot kicked from TM-C1 -> TM-C1 becomes expired; CAP2 creates TM-C2 and binds the SAME tgChatId (-100888) -> blocked!
    verifierResp = { botInGroup: false, operatorIsAdmin: false, chatId: '-100888', groupHandle: '@g888', tgMemberCount: 80 };
    await router({ method: 'POST', pathname: '/api/team/verify-tg', headers: await proveWalletSession(router, captain1, { nowSec: 1020 }), body: { teamId: 'TM-C1' }, nowSec: 1020 });
    verifierResp = { botInGroup: true, operatorIsAdmin: true, chatId: '-100888', groupHandle: '@g888', tgMemberCount: 80 };
    await router({ method: 'POST', pathname: '/api/team/bind-tg', headers: await proveWalletSession(router, captain2, { nowSec: 1025 }), body: { teamId: 'TM-C2', name: 'C2', tgGroupHandle: '@g888' }, nowSec: 1025 });
    await socialStore.joinTeam({ teamId: 'TM-C2', walletAddress: W_M3 }, 1026);
    await socialStore.joinTeam({ teamId: 'TM-C2', walletAddress: W_M4 }, 1027);
    const vRebindGroup = await router({ method: 'POST', pathname: '/api/team/verify-tg', headers: await proveWalletSession(router, captain2, { nowSec: 1030 }), body: { teamId: 'TM-C2' }, nowSec: 1030 });
    assert.equal(vRebindGroup.status, 200);
    assert.equal(vRebindGroup.body.data.captainBonus.granted, false);
    assert.equal((await predictionEngine.getUserSummary(W_CAP2)).pendingActivationRaw, '0');

    // 4a) Same captain 201 trying to create a new team within 7-day cooldown must be blocked (cannot bypass joinTeam cooldown via bind-tg)
    verifierResp = { botInGroup: true, operatorIsAdmin: true, chatId: '-100999', groupHandle: '@g999', tgMemberCount: 90 };
    if (backend === 'd1') {
      const rCooldown = await router({ method: 'POST', pathname: '/api/team/bind-tg', headers: await proveWalletSession(router, captain1, { nowSec: 1035 }), body: { teamId: 'TM-C3', name: 'C3', tgGroupHandle: '@g999' }, nowSec: 1035 });
      assert.equal(rCooldown.status, 400);
      assert.equal(rCooldown.body.error.code, 'TEAM_SWITCH_COOLDOWN');
    }

    // 4b) After 7-day cooldown, captain 201 creates TM-C3 with a BRAND NEW group (-100999) -> still blocked by captain_user_id/wallet dedup!
    const afterCooldownSec = 1000 + 7 * 86400 + 60;
    const rBindC3 = await router({ method: 'POST', pathname: '/api/team/bind-tg', headers: await proveWalletSession(router, captain1, { nowSec: afterCooldownSec }), body: { teamId: 'TM-C3', name: 'C3', tgGroupHandle: '@g999' }, nowSec: afterCooldownSec });
    assert.equal(rBindC3.status, 200);
    await socialStore.joinTeam({ teamId: 'TM-C3', walletAddress: W('e7') }, afterCooldownSec + 1);
    await socialStore.joinTeam({ teamId: 'TM-C3', walletAddress: W('e8') }, afterCooldownSec + 2);
    const vSameCap = await router({ method: 'POST', pathname: '/api/team/verify-tg', headers: await proveWalletSession(router, captain1, { nowSec: afterCooldownSec + 5 }), body: { teamId: 'TM-C3' }, nowSec: afterCooldownSec + 5 });
    assert.equal(vSameCap.status, 200);
    assert.equal(vSameCap.body.data.captainBonus.granted, false);
    assert.equal((await predictionEngine.getUserSummary(W_CAP1)).pendingActivationRaw, String(5_000n * A9));
  });

  await test(`[${backend}] M-3: active wallet gate on prediction bet, dynamic pool + 2,500 A9 per-user cap, and pending TTL anti-extension`, async () => {
    const { router, round1, predictionEngine, activeWallets } = await buildStack(backend);

    // 1) A request without a wallet session is rejected
    const rUnbound = await router({ method: 'POST', pathname: '/api/prediction/bet', headers: { origin: TEST_APP_ORIGIN }, body: { roundId: 1, side: 'PASS' }, nowSec: 1000 });
    assert.equal(rUnbound.status, 401);
    assert.equal(rUnbound.body.error.code, 'AUTH_REQUIRED');

    // 2) Bound but uninitialized wallet -> 400 WALLET_NOT_ACTIVE
    const winner = await makeV4R2Wallet();
    const winnerHeaders = await proveWalletSession(router, winner);
    const rUninit = await router({ method: 'POST', pathname: '/api/prediction/bet', headers: winnerHeaders, body: { roundId: 1, side: 'PASS' }, nowSec: 1000 });
    assert.equal(rUninit.status, 400);
    assert.equal(rUninit.body.error.code, 'WALLET_NOT_ACTIVE');

    // 3) 10 active wallets bet: 1 PASS winner, 9 BURN losers -> dynamic pool = 10 * 800 = 8,000 A9, capped at 2,500 A9 for the sole winner
    activeWallets.add(winner.address);
    const rWin = await router({ method: 'POST', pathname: '/api/prediction/bet', headers: winnerHeaders, body: { roundId: 1, side: 'PASS' }, nowSec: 1000 });
    assert.equal(rWin.status, 200);
    for (let i = 2; i <= 10; i += 1) {
      const w = await makeV4R2Wallet();
      activeWallets.add(w.address);
      const rLose = await router({ method: 'POST', pathname: '/api/prediction/bet', headers: await proveWalletSession(router, w, { nowSec: 1000 + i }), body: { roundId: 1, side: 'BURN' }, nowSec: 1000 + i });
      assert.equal(rLose.status, 200);
    }
    // Unfinalized on-chain round (status === 1) must be blocked before prediction settlement
    const settleEarly = await router({
      method: 'POST', pathname: '/api/admin/prediction/settle',
      headers: { 'x-a9-admin-token': 'adm-act' },
      body: { roundId: 1, passed: true, actualQualified: 10 },
      nowSec: 1500,
    });
    assert.equal(settleEarly.status, 409);
    assert.equal(settleEarly.body.error.code, 'ROUND_NOT_FINALIZED');

    round1.status = 2;
    round1.qualifiedCandles = 10;
    const settleMismatch = await router({
      method: 'POST', pathname: '/api/admin/prediction/settle',
      headers: { 'x-a9-admin-token': 'adm-act' },
      body: { roundId: 1, passed: false, actualQualified: 10 },
      nowSec: 1999,
    });
    assert.equal(settleMismatch.status, 409);
    assert.equal(settleMismatch.body.error.code, 'CHAIN_OUTCOME_MISMATCH');

    const settleRes = await router({
      method: 'POST', pathname: '/api/admin/prediction/settle',
      headers: { 'x-a9-admin-token': 'adm-act' },
      body: { roundId: 1, passed: true, actualQualified: 10 },
      nowSec: 2000,
    });
    assert.equal(settleRes.status, 200);
    assert.equal(PRED_POOL_PER_BET_RAW, 800n * A9);
    assert.equal(settleRes.body.data.distributedRaw, MAX_PRED_REWARD_PER_USER_RAW.toString());
    assert.equal((await predictionEngine.getUserSummary(winner.address)).pendingActivationRaw, String(2_500n * A9));

    // 4) TTL anti-extension: credit at t0 -> credit again at t0+24h keeps t0+48h; credit after t0+49h purges expired balance
    const t0 = 1_700_000_000_000;
    await predictionEngine.creditPendingBonus('ttl_u', 500n * A9, t0);
    const s1 = await predictionEngine.getUserSummary('ttl_u');
    assert.equal(s1.pendingActivationRaw, String(500n * A9));
    assert.equal(s1.pendingExpiresAt, t0 + VOUCHER_TTL_MS);

    await predictionEngine.creditPendingBonus('ttl_u', 300n * A9, t0 + 24 * 3600 * 1000);
    const s2 = await predictionEngine.getUserSummary('ttl_u');
    assert.equal(s2.pendingActivationRaw, String(800n * A9));
    assert.equal(s2.pendingExpiresAt, t0 + VOUCHER_TTL_MS, 'new bonus must NOT extend existing unexpired TTL');

    const afterExpiry = t0 + VOUCHER_TTL_MS + 3600 * 1000;
    await predictionEngine.creditPendingBonus('ttl_u', 400n * A9, afterExpiry);
    const s3 = await predictionEngine.getUserSummary('ttl_u');
    assert.equal(s3.pendingActivationRaw, String(400n * A9), 'expired pending balance must be purged on new credit');
    assert.equal(s3.pendingExpiresAt, afterExpiry + VOUCHER_TTL_MS);
  });

  await test(`[${backend}] M-5: promo_budget_ledger BigInt+CAS circuit breaker writes zero partial state when exhausted`, async () => {
    const stack = await buildStack(backend, {
      budgetOverrides: {
        free_chest_captain: String(100n * A9), // < 200 A9 Starter Bronze
        prediction: String(500n * A9),         // < 800 A9 single bet settlement
        presale_promo: String(100n * A9),      // < 6% of 5 GRAM (600.6 A9)
        warmup: String(100n * A9),
      },
    });
    const { router, chestEngine, predictionEngine, presaleEngine, promoEngine, activeWallets } = stack;
    const user = await makeV4R2Wallet();
    const W_U = user.address;
    const W_REF = W('72');
    activeWallets.add(W_U);
    const headers = await proveWalletSession(router, user);

    // 1) Starter Bronze (0-assist READY) open hits PROMO_BUDGET_EXHAUSTED (503) -> chest stays READY, pending stays 0
    const st = await chestEngine.claimStarterBronzeChests({ userId: W_U, walletAddress: W_U }, 1000);
    const b1 = st.chests[0];
    const openFail = await router({
      method: 'POST', pathname: `/api/chests/${b1.chestId}/open`,
      headers, body: {}, nowSec: 1005,
    });
    assert.equal(openFail.status, 503);
    assert.equal(openFail.body.error.code, 'PROMO_BUDGET_EXHAUSTED');
    assert.equal((await chestEngine.getChest(b1.chestId)).status, 'READY');
    assert.equal((await predictionEngine.getUserSummary(W_U)).pendingActivationRaw, '0');

    // 2) Prediction settle hits PROMO_BUDGET_EXHAUSTED (503) -> round stays unsettled, pending stays 0
    await router({ method: 'POST', pathname: '/api/prediction/bet', headers, body: { roundId: 1, side: 'PASS' }, nowSec: 1010 });
    stack.round1.status = 2;
    stack.round1.qualifiedCandles = 10;
    const settleFail = await router({
      method: 'POST', pathname: '/api/admin/prediction/settle',
      headers: { 'x-a9-admin-token': 'adm-act' },
      body: { roundId: 1, passed: true, actualQualified: 10 },
      nowSec: 1020,
    });
    assert.equal(settleFail.status, 503);
    assert.equal(settleFail.body.error.code, 'PROMO_BUDGET_EXHAUSTED');
    assert.equal((await predictionEngine.getRoundStats(1)).settled, false);
    assert.equal((await predictionEngine.getUserSummary(W_U)).pendingActivationRaw, '0');

    // 3) Presale cash referral budget retired: createOrderIntent succeeds with 0 cash promo_balances credit
    const ordSilver = await presaleEngine.createOrderIntent(W_U, null, 1030, { skuId: 'chest_silver', referrerId: W_REF });
    assert.equal(ordSilver.status, 'PENDING_PAYMENT');
    assert.equal((await promoEngine.getBalance(W_REF)).claimableRaw, '0');
  });

  await test(`[${backend}] Wallet sessions keep historical balances separate and do not promote an old rebind`, async () => {
    const { router, promoEngine, identityStore } = await buildStack(backend);
    const oldWallet = await makeV4R2Wallet();
    const newWallet = await makeV4R2Wallet();
    const t0 = 50_000;
    await identityStore.bindVerifiedWallet('601', oldWallet.address, t0);
    await identityStore.bindVerifiedWallet('601', newWallet.address, t0 + 1);
    await promoEngine.creditReward(oldWallet.address, 4_200n * A9, t0 + 1);
    await promoEngine.creditReward(newWallet.address, 800n * A9, t0 + 2);
    const nowSec = t0 + REBIND_DELAY_SEC + 2;
    const headers = await proveWalletSession(router, newWallet, { nowSec });

    const me = await router({ method: 'GET', pathname: '/api/me', headers, nowSec });
    assert.equal(me.body.data.walletAddress, newWallet.address);
    const oldBalance = await router({
      method: 'GET', pathname: `/api/promo/balance/${encodeURIComponent(oldWallet.address)}`, headers, nowSec,
    });
    assert.equal(oldBalance.status, 403);
    assert.equal((await promoEngine.getBalance(oldWallet.address)).claimableRaw, String(4_200n * A9));
    assert.equal((await promoEngine.getBalance(newWallet.address)).claimableRaw, String(800n * A9));
    const binding = await identityStore.getBinding('601', nowSec, { promotePending: false });
    assert.equal(binding.walletAddress, oldWallet.address);
    assert.equal(binding.pending.walletAddress, newWallet.address);
  });

  await test(`[${backend}] v17.1 merged direct payout: concurrent queueConfirmedPayouts idempotency & compensating presale_promo budget release`, async () => {
    const { presaleEngine, budgetLedger } = await buildStack(backend);
    const W_BUY = W('91');
    const ord = await presaleEngine.createOrderIntent(W_BUY, null, 60_000, { skuId: 'chest_gold', openMode: 'INSTANT', tgUserId: '701' });
    await presaleEngine.ingestInbound(
      { txHash: `v171-race-${backend}`, finality: 'finalized', to: HOT, from: W_BUY, valueNano: ord.payTonNano, memo: ord.memo },
      60_005,
    );

    // 1) Two concurrent queueConfirmedPayouts calls race on the same CONFIRMED order -> exactly 1 queues, budget deducted ONCE
    const [qA, qB] = await Promise.all([
      presaleEngine.queueConfirmedPayouts(60_010),
      presaleEngine.queueConfirmedPayouts(60_010),
    ]);
    assert.equal(qA + qB, 1);
    const ordAfter = await presaleEngine.getOrder(ord.orderId);
    assert.equal(ordAfter.a9AmountRaw, '17500000000000');
    assert.equal(ordAfter.bonusRolled, true);
    const bonusRaw = BigInt(ordAfter.bonusA9Raw);
    const payout = await presaleEngine.repo.getPayout(`a9:${ord.orderId}`);
    assert.ok(payout);
    assert.equal(BigInt(payout.amount), 17_500_000_000_000n + bonusRaw);
    const bucketAfterRace = await budgetLedger.getBucket('presale_promo');
    assert.equal(bucketAfterRace.spentRaw, bonusRaw.toString(), 'concurrent loser must release reserved presale_promo budget');

    // 2) Simulated queuePayout failure -> reserved budget MUST be released back to exact pre-call spent
    const ordFail = await presaleEngine.createOrderIntent(W_BUY, null, 60_020, { skuId: 'chest_silver', openMode: 'INSTANT', tgUserId: '701' });
    await presaleEngine.ingestInbound(
      { txHash: `v171-fail-${backend}`, finality: 'finalized', to: HOT, from: W_BUY, valueNano: ordFail.payTonNano, memo: ordFail.memo },
      60_025,
    );
    const spentBeforeFail = (await budgetLedger.getBucket('presale_promo')).spentRaw;
    const origQueuePayout = presaleEngine.repo.queuePayout.bind(presaleEngine.repo);
    const origQueuePayoutAtomic = presaleEngine.repo.queuePayoutAtomic.bind(presaleEngine.repo);
    presaleEngine.repo.queuePayout = async () => false;
    presaleEngine.repo.queuePayoutAtomic = async () => false;
    try {
      const qFail = await presaleEngine.queueConfirmedPayouts(60_030);
      assert.equal(qFail, 0);
    } finally {
      presaleEngine.repo.queuePayout = origQueuePayout;
      presaleEngine.repo.queuePayoutAtomic = origQueuePayoutAtomic;
    }
    assert.equal((await budgetLedger.getBucket('presale_promo')).spentRaw, spentBeforeFail, 'failed queuePayout must leave presale_promo budget unchanged');

    // 3) D1 legacy pre-0015 DB: new orders fail-closed with MIGRATION_0017_REQUIRED, and existing pre-0015 paid orders fail-closed with MIGRATION_0015_REQUIRED
    if (backend === 'd1') {
      const pre0015Db = createSqliteD1(MIGRATIONS.slice(0, 14));
      const legacyLedger = new D1PromoBudgetLedger({ db: pre0015Db });
      const legacyPresale = new D1PresaleStore({ db: pre0015Db, hotWalletAddress: HOT, open: true, budgetLedger: legacyLedger });
      await assert.rejects(
        () => legacyPresale.createOrderIntent(W_BUY, null, 61_000, { skuId: 'chest_gold', openMode: 'INSTANT', tgUserId: '702' }),
        { code: 'MIGRATION_0017_REQUIRED' },
      );
      await pre0015Db
        .prepare(
          `INSERT INTO presale_orders (order_id, wallet_address, wallet_key, tg_user_id, referrer_id, sku_id, open_mode, ton_nano, a9_amount_raw, memo, status, inbound_tx_hash, refund_ton_nano, expires_at, created_at, updated_at)
           VALUES ('leg_pre0015', ?, ?, '702', NULL, 'chest_gold', 'INSTANT', '9990000000', '17500000000000', 'A9P-LEG0015', 'PAYMENT_CONFIRMED', 'v171-pre0015', '0', 62000, 61000, 61005)`,
        )
        .bind(W_BUY, W_BUY)
        .run();
      await assert.rejects(
        () => legacyPresale.queueConfirmedPayouts(61_010),
        { code: 'MIGRATION_0015_REQUIRED' },
      );
      assert.equal((await legacyLedger.getBucket('presale_promo')).spentRaw, '0', 'schema preflight must not reserve or release promo budget');
      assert.equal(await legacyPresale.repo.getPayout('a9:leg_pre0015'), null);
      assert.equal((await legacyPresale.repo.listOpenPayouts()).length, 0);
      const guarded = await legacyPresale.repo.getOrder('leg_pre0015');
      assert.equal(guarded.status, 'PAYMENT_CONFIRMED', 'schema failure must leave the paid state held');
      assert.equal(guarded.inboundTxHash, 'v171-pre0015');
      assert.deepEqual(await legacyPresale.repo.sumReserved(63_001, W_BUY), {
        reservedA9Raw: 17_500n * A9, userReservedNano: 9_990_000_000n,
      });
    }
  });
}

console.log(`All ${passed} A9 v16.1 Actuarial & Anti-Abuse Hardening tests passed.`);
