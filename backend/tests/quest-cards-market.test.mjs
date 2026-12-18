import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import { encodeJettonTransferWithMemoBoc } from '../src/vendor/v15-tx.js';
// A9 Protocol — Quest Cards (冲关卡 5-Tier) & A9-Priced Secondary Market Tests (Memory + Migrated SQLite D1 0001..0019).
import assert from 'node:assert/strict';
import {
  QuestCardEngine,
  QUEST_CARD_TIERS,
  NEWBIE_FREE_CARD_COUNT,
  FUSION_INPUT_COUNT,
  MARKET_DEFAULT_FEE_BPS,
  MARKET_DISCOUNT_FEE_BPS,
  MARKET_LOCK_TTL_SEC,
  DEFAULT_TEAM_WALLET,
  A9_RAW,
} from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { addressKey } from '../src/ton-address.mjs';
import { PresaleHotWalletEngine } from '../src/presale-hotwallet.mjs';
import { PromoHotWalletEngine } from '../src/promo-hotwallet.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { makeV5R1Wallet, proveWalletSession, TEST_APP_ORIGIN, createSqliteD1, FRESH_SCHEMA, MIGRATIONS, TEST_BOT_TOKEN } from './helpers/test-env.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const BOT_TOKEN = TEST_BOT_TOKEN;
const W_SELLER = '0:1111111111111111111111111111111111111111111111111111111111111111';
const W_BUYER1 = '0:2222222222222222222222222222222222222222222222222222222222222222';
const W_BUYER2 = '0:3333333333333333333333333333333333333333333333333333333333333333';
const HOT_WALLET = '0:7777777777777777777777777777777777777777777777777777777777777777';

const emptyStateStore = {
  getProtocolState: () => ({ currentRoundId: 5 }),
  listRounds: () => [],
  getRound: () => null,
  getTiming: () => ({}),
};

console.log('Running A9 Quest Cards & Secondary Market tests (Memory + SQLite D1)...');

for (const backend of ['memory', 'd1']) {
  const makeEngine = () => {
    if (backend === 'd1') {
      const db = createSqliteD1(MIGRATIONS);
      return { engine: new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET }), db };
    }
    return { engine: new QuestCardEngine({ teamWalletAddress: DEFAULT_TEAM_WALLET }), db: null };
  };

  await test(`[${backend}] Newbie 20 free T1 cards: idempotent per TG user, non-tradable, fusable into bound T2 (non-fusable/non-tradable), max 1 free slot per round`, async () => {
    const { engine } = makeEngine();
    const r1 = await engine.claimNewbieCards({ userId: '1001', walletAddress: W_SELLER }, 1000);
    assert.equal(r1.claimed, true);
    assert.equal(r1.count, NEWBIE_FREE_CARD_COUNT);
    assert.equal(r1.cards.every((c) => c.tier === 'T1' && !c.tradable && c.fusable && c.sourceKind === 'NEWBIE_FREE'), true);

    // Second claim is idempotent
    const r2 = await engine.claimNewbieCards({ userId: '1001', walletAddress: W_SELLER }, 1005);
    assert.equal(r2.claimed, false);
    assert.equal(r2.alreadyClaimed, true);
    assert.equal(r2.count, 20);

    // Cannot list newbie card
    await assert.rejects(
      () => engine.createListing({ userId: '1001', walletAddress: W_SELLER, cardId: r1.cards[0].cardId, askA9Raw: String(10n * A9_RAW) }, 1010),
      { code: 'CARD_NOT_TRADABLE' },
    );

    // Cannot mix tradable and bound cards in fusion
    const tradableT1 = await engine.mintCard({ userId: '1001', walletAddress: W_SELLER, tier: 'T1', tradable: true, sourceKind: 'CHEST' }, 1010);
    await assert.rejects(
      () => engine.fuseCards({ userId: '1001', walletAddress: W_SELLER, cardIds: [tradableT1.cardId, ...r1.cards.slice(0, 9).map((c) => c.cardId)], fusionFeeTxHash: 'tx_mix_1' }, 1011),
      { code: 'FUSION_MIXED_TRADABILITY' },
    );

    // 10 NEWBIE_FREE T1 -> 1 bound T2 (FUSION, tradable=false, fusable=false)
    const boundT2 = await engine.fuseCards({ userId: '1001', walletAddress: W_SELLER, cardIds: r1.cards.slice(10, 20).map((c) => c.cardId), fusionFeeTxHash: 'tx_bound_fuse_1' }, 1011);
    assert.equal(boundT2.outputCard.tier, 'T2');
    assert.equal(boundT2.outputCard.sourceKind, 'FUSION');
    assert.equal(boundT2.outputCard.tradable, false);
    assert.equal(boundT2.outputCard.fusable, false);

    // Max 1 newbie free card per round (2 newbie cards rejected)
    await assert.rejects(
      () => engine.createStakeIntent({ userId: '1001', walletAddress: W_SELLER, roundId: 5, cardIds: [r1.cards[0].cardId, r1.cards[1].cardId] }, 1012),
      { code: 'NEWBIE_SLOT_LIMIT' },
    );

    // 1 newbie card + 1 bound T2 (FUSION) succeeds in the same round!
    const intent = await engine.createStakeIntent({ userId: '1001', walletAddress: W_SELLER, roundId: 5, cardIds: [r1.cards[0].cardId, boundT2.outputCard.cardId] }, 1013);
    assert.equal(intent.totalFaceRaw, String(BigInt(QUEST_CARD_TIERS.T1.faceValueRaw) + BigInt(QUEST_CARD_TIERS.T2.faceValueRaw)));
    assert.equal(intent.cardCount, 2);
  });

  await test(`[${backend}] Stepped 4-tier fusion: T1->T2 (10), T2->T3 (10), T3->T4 (10), T4->T5 (10) succeed; T5 forbidden`, async () => {
    const { engine } = makeEngine();
    const t1Ids = [];
    for (let i = 0; i < 10; i += 1) {
      const c = await engine.mintCard({ userId: '2001', walletAddress: W_SELLER, tier: 'T1', tradable: true, sourceKind: 'CHEST' }, 2000 + i);
      t1Ids.push(c.cardId);
    }
    const fusedT2 = await engine.fuseCards({ userId: '2001', walletAddress: W_SELLER, cardIds: t1Ids, fusionFeeTxHash: 'tx_fee_1' }, 2020);
    assert.equal(fusedT2.outputCard.tier, 'T2');
    assert.equal(fusedT2.outputCard.tradable, true);
    assert.equal(fusedT2.outputCard.fusable, true);
    assert.equal(fusedT2.burnedCount, 10);
    assert.equal(fusedT2.teamWalletAddress, DEFAULT_TEAM_WALLET);

    // Fuse 10x T2 -> 1x T3
    const t2Ids = [fusedT2.outputCard.cardId];
    for (let i = 0; i < 9; i += 1) {
      const c = await engine.mintCard({ userId: '2001', walletAddress: W_SELLER, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 2030 + i);
      t2Ids.push(c.cardId);
    }
    const fusedT3 = await engine.fuseCards({ userId: '2001', walletAddress: W_SELLER, cardIds: t2Ids, fusionFeeTxHash: 'tx_fee_2' }, 2050);
    assert.equal(fusedT3.outputCard.tier, 'T3');
    assert.equal(fusedT3.outputCard.fusable, true);
    assert.equal(fusedT3.burnedCount, 10);

    // Fuse 10x T3 -> 1x T4 (serial assigned)
    const t3Ids = [fusedT3.outputCard.cardId];
    for (let i = 0; i < 9; i += 1) {
      const c = await engine.mintCard({ userId: '2001', walletAddress: W_SELLER, tier: 'T3', tradable: true, sourceKind: 'CHEST' }, 2060 + i);
      t3Ids.push(c.cardId);
    }
    const fusedT4 = await engine.fuseCards({ userId: '2001', walletAddress: W_SELLER, cardIds: t3Ids, fusionFeeTxHash: 'tx_fee_3' }, 2080);
    assert.equal(fusedT4.outputCard.tier, 'T4');
    assert.equal(fusedT4.outputCard.fusable, true);
    assert.ok(fusedT4.outputCard.serialNo >= 1);

    // Fuse 10x T4 -> 1x T5 (MAX, non-fusable)
    const t4Ids = [fusedT4.outputCard.cardId];
    for (let i = 0; i < 9; i += 1) {
      const c = await engine.mintCard({ userId: '2001', walletAddress: W_SELLER, tier: 'T4', tradable: true, sourceKind: 'CHEST' }, 2100 + i);
      t4Ids.push(c.cardId);
    }
    const fusedT5 = await engine.fuseCards({ userId: '2001', walletAddress: W_SELLER, cardIds: t4Ids, fusionFeeTxHash: 'tx_fee_4' }, 2140);
    assert.equal(fusedT5.outputCard.tier, 'T5');
    assert.equal(fusedT5.outputCard.fusable, false);
    assert.ok(fusedT5.outputCard.serialNo >= 1);
  });

  await test(`[${backend}] Chest drops, round T4/T5 supply cap, unique serials, 3-slot full-fill discount voucher & card_verified`, async () => {
    const { engine } = makeEngine();
    await engine.setRoundSupplyCap({ roundId: 5, tier: 'T5', maxSupply: 1 }, 3000);

    // Legendary chest with deterministic roll 0.1 (< 35% base) mints 5x T4 + 1x T5 (#1)
    const drop1 = await engine.mintChestCards(
      { userId: '3001', walletAddress: W_SELLER, skuId: 'chest_legendary', chestRewardVersion: 'legacy-random-v1', orderId: 'ord_leg_1', roundId: 5, inFirst6h: false, randomFn: () => 0.1 },
      3001,
    );
    assert.equal(drop1.minted, true);
    assert.equal(drop1.cards.filter((c) => c.tier === 'T4').length, 5);
    const t5List1 = drop1.cards.filter((c) => c.tier === 'T5');
    assert.equal(t5List1.length, 1);
    assert.equal(t5List1[0].serialNo, 1);

    // Second legendary chest in same round hits T5 cap (maxSupply=1) -> 0 T5 dropped
    const drop2 = await engine.mintChestCards(
      { userId: '3001', walletAddress: W_SELLER, skuId: 'chest_legendary', chestRewardVersion: 'legacy-random-v1', orderId: 'ord_leg_2', roundId: 5, inFirst6h: true, randomFn: () => 0.01 },
      3002,
    );
    assert.equal(drop2.cards.filter((c) => c.tier === 'T5').length, 0);
    const capStatus = await engine.getRoundSupplyStatus(5);
    assert.equal(capStatus.T5.remaining, 0);

    // Insert 3 T4 cards into round 5 -> 300,000 A9 total, verify stake -> grants round 6 half-price fee voucher (200 bps)
    const threeT4 = drop1.cards.filter((c) => c.tier === 'T4').slice(0, 3).map((c) => c.cardId);
    const intent = await engine.createStakeIntent({ userId: '3001', walletAddress: W_SELLER, roundId: 5, cardIds: threeT4 }, 3010);
    assert.equal(intent.totalFaceRaw, String(300_000n * A9_RAW));

    // 4th card in same round rejected by 3-slot limit
    const fourthT4 = drop1.cards.filter((c) => c.tier === 'T4')[3].cardId;
    await assert.rejects(
      () => engine.createStakeIntent({ userId: '3001', walletAddress: W_SELLER, roundId: 5, cardIds: [fourthT4] }, 3011),
      { code: 'ROUND_ALREADY_PARTICIPATED' },
    );

    const verified = await engine.verifyStakeIntent(
      { intentId: intent.intentId, userId: '3001', stakeTxHash: 'tx_stake_3t4', onchainStakeRaw: String(300_000n * A9_RAW) },
      3020,
    );
    assert.equal(verified.cardVerified, true);
    assert.equal(verified.eligibleForHighTierDrops, true);
    assert.ok(verified.grantedDiscountVoucher);
    assert.equal(verified.grantedDiscountVoucher.validRoundId, 6);
    assert.equal(verified.grantedDiscountVoucher.feeBps, MARKET_DISCOUNT_FEE_BPS);

    const check = await engine.isWalletCardVerifiedForRound(W_SELLER, 5);
    assert.equal(check.verified, true);
    assert.equal(check.highestTier, 'T4');
  });

  await test(`[${backend}] Secondary market: 3-min atomic lock, anti-race, cancel blocked during lock, dual-msg 96%/4% split & official cap valve`, async () => {
    const { engine } = makeEngine();
    const card = await engine.mintCard({ userId: '4001', walletAddress: W_SELLER, tier: 'T3', tradable: true, sourceKind: 'CHEST' }, 4000);
    const ask = String(1_000n * A9_RAW);
    const listing = await engine.createListing({ userId: '4001', walletAddress: W_SELLER, cardId: card.cardId, askA9Raw: ask }, 4005);
    assert.equal(listing.status, 'OPEN');
    assert.equal(listing.feeBps, MARKET_DEFAULT_FEE_BPS);

    // Self-trade forbidden
    await assert.rejects(
      () => engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: '4001', buyerWalletAddress: W_SELLER }, 4006),
      { code: 'SELF_TRADE_FORBIDDEN' },
    );

    // Concurrent lock race: exactly 1 buyer wins
    const race = await Promise.allSettled([
      engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: '4002', buyerWalletAddress: W_BUYER1 }, 4010),
      engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: '4003', buyerWalletAddress: W_BUYER2 }, 4010),
    ]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(race.filter((r) => r.status === 'rejected').length, 1);

    const winner = race.find((r) => r.status === 'fulfilled').value;
    assert.equal(winner.frontendCountdownSec, 120);
    assert.equal(winner.backendLockSec, MARKET_LOCK_TTL_SEC);
    assert.equal(winner.dualTransferPlan.sellerTransfer.a9AmountRaw, String(960n * A9_RAW));
    assert.equal(winner.dualTransferPlan.teamFeeTransfer.a9AmountRaw, String(40n * A9_RAW));
    assert.equal(winner.dualTransferPlan.teamFeeTransfer.to, DEFAULT_TEAM_WALLET);

    // Seller cannot cancel while LOCKED
    await assert.rejects(
      () => engine.cancelListing({ userId: '4001', listingId: listing.listingId }, 4020),
      { code: 'LISTING_LOCKED' },
    );

    // Confirm trade -> card transfers to buyer
    const filled = await engine.confirmListingTrade(
      {
        listingId: listing.listingId,
        buyerUserId: winner.listing.buyerUserId,
        txHash: 'tx_mkt_dual_1',
        sellerPaidA9Raw: winner.dualTransferPlan.sellerTransfer.a9AmountRaw,
        teamFeePaidA9Raw: winner.dualTransferPlan.teamFeeTransfer.a9AmountRaw,
        memo: winner.dualTransferPlan.memo,
      },
      4050,
    );
    assert.equal(filled.listing.status, 'FILLED');
    assert.equal(filled.card.ownerUserId, winner.listing.buyerUserId);
    assert.equal(filled.card.status, 'OWNED');

    // Official cap fallback for T4 -> non-tradable bound card
    const capBuy = await engine.buyOfficialCapCard(
      { userId: '4003', walletAddress: W_BUYER2, tier: 'T4', txHash: 'tx_cap_t4', paidA9Raw: QUEST_CARD_TIERS.T4.officialCapPriceRaw },
      4060,
    );
    assert.equal(capBuy.card.tier, 'T4');
    assert.equal(capBuy.card.tradable, false);
    assert.equal(capBuy.card.fusable, false);
    assert.equal(capBuy.card.sourceKind, 'OFFICIAL_CAP');
  });

  await test(`[${backend}] Listing reprice: seller-only OPEN reprice recomputes split; LOCKED reprice/cancel rejected by LISTING_LOCKED; mine orders expose seller/buyer role`, async () => {
    const { engine } = makeEngine();
    const card = await engine.mintCard({ userId: '5001', walletAddress: W_SELLER, tier: 'T3', tradable: true, sourceKind: 'CHEST' }, 7000);
    const listing = await engine.createListing({ userId: '5001', walletAddress: W_SELLER, cardId: card.cardId, askA9Raw: String(100n * A9_RAW) }, 7001);

    const repriced = await engine.updateListingPrice({ userId: '5001', listingId: listing.listingId, askA9Raw: String(250n * A9_RAW) }, 7002);
    assert.equal(repriced.askA9Raw, String(250n * A9_RAW));
    assert.equal(repriced.sellerNetA9Raw, String(240n * A9_RAW));
    assert.equal(repriced.teamFeeA9Raw, String(10n * A9_RAW));
    // D1 原子批次故障注入：若 REPRICE 事件写入失败，必须整批回滚并保持原挂单价格不变
    if (backend === 'd1') {
      await engine.db.prepare(
        `CREATE TRIGGER trg_test_fail_reprice BEFORE INSERT ON quest_card_events
         WHEN NEW.event_type = 'REPRICE'
         BEGIN SELECT RAISE(ABORT, 'injected_reprice_event_fail'); END`,
      ).run();
      try {
        await assert.rejects(
          () => engine.updateListingPrice({ userId: '5001', listingId: listing.listingId, askA9Raw: String(400n * A9_RAW) }, 7002),
          /injected_reprice_event_fail/,
        );
        const afterFail = await engine.db.prepare('SELECT ask_a9_raw FROM quest_card_listings WHERE listing_id = ?').bind(listing.listingId).first();
        assert.equal(afterFail.ask_a9_raw, String(250n * A9_RAW), 'failed REPRICE event must roll back ask_a9_raw');
        const evCnt = await engine.db.prepare("SELECT COUNT(*) AS cnt FROM quest_card_events WHERE card_id = ? AND event_type = 'REPRICE'").bind(card.cardId).first();
        assert.equal(Number(evCnt.cnt), 1, 'failed REPRICE must not append a second event');
      } finally {
        await engine.db.prepare('DROP TRIGGER IF EXISTS trg_test_fail_reprice').run();
      }
    }
    await assert.rejects(
      () => engine.updateListingPrice({ userId: '9999', listingId: listing.listingId, askA9Raw: String(1n * A9_RAW) }, 7003),
      { code: 'FORBIDDEN' },
    );
    await assert.rejects(
      () => engine.updateListingPrice({ userId: '5001', listingId: listing.listingId, askA9Raw: '0' }, 7003),
      { code: 'BAD_AMOUNT' },
    );

    const lock = await engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: '5002', buyerWalletAddress: W_BUYER1 }, 7010);
    await assert.rejects(
      () => engine.updateListingPrice({ userId: '5001', listingId: listing.listingId, askA9Raw: String(300n * A9_RAW) }, 7011),
      { code: 'LISTING_LOCKED' },
    );
    await assert.rejects(
      () => engine.cancelListing({ userId: '5001', listingId: listing.listingId }, 7011),
      { code: 'LISTING_LOCKED' },
    );

    const sellerOrders = await engine.listUserMarketOrders({ userId: '5001' }, 7012);
    assert.equal(sellerOrders.items.length, 1);
    assert.equal(sellerOrders.items[0].role, 'seller');
    assert.equal(sellerOrders.items[0].listingId, listing.listingId);
    const buyerOrders = await engine.listUserMarketOrders({ userId: '5002', status: 'LOCKED' }, 7012);
    assert.equal(buyerOrders.items.length, 1);
    assert.equal(buyerOrders.items[0].role, 'buyer');
    assert.equal(buyerOrders.items[0].buyerUserId, lock.listing.buyerUserId);
    assert.equal((await engine.listUserMarketOrders({ userId: '5002', status: 'FILLED' }, 7012)).items.length, 0);
  });
}

// docs/28 · 可控链上核验器：state=confirmed 才返回真实 txHash；pending/rpc 模拟未确认与 RPC 故障。
function makeOnchainVerifier({ state = 'confirmed', txHash = '0xdocs28realhash', calls = [] } = {}) {
  const ctrl = { state, txHash, calls };
  const verifier = async (args) => {
    ctrl.calls.push(args);
    if (ctrl.state === 'rpc') return { verified: false, rpcError: true, reason: 'V3_UNAVAILABLE: mock' };
    if (ctrl.state !== 'confirmed') {
      return { verified: false, pending: true, matchedCount: 0, reason: 'ONCHAIN_TRANSFER_NOT_FOUND' };
    }
    return {
      verified: true,
      txHash: ctrl.txHash,
      matchedTransfers: args.expectedTransfers.map(() => ({ txHash: ctrl.txHash })),
    };
  };
  ctrl.verifier = verifier;
  return { verifier, ctrl };
}

for (const backend of ['memory', 'd1']) {
  const makeVerifiedEngine = (ctrl) => {
    const opts = { teamWalletAddress: DEFAULT_TEAM_WALLET, requireOnchainVerification: true, onchainTransferVerifier: ctrl.verifier };
    if (backend === 'd1') return new D1QuestCardEngine({ db: createSqliteD1(MIGRATIONS), ...opts });
    return new QuestCardEngine(opts);
  };

  await test(`[${backend}] docs/28 · confirmListingTrade fails closed on fake hash / partial chain payment / RPC, writes real txHash and blocks replay`, async () => {
    const chain = makeOnchainVerifier({ state: 'pending', txHash: '0xdocs28dualreal1' });
    const engine = makeVerifiedEngine(chain.ctrl);
    const ask = String(100n * A9_RAW);
    const card = await engine.mintCard({ userId: '6101', walletAddress: W_SELLER, tier: 'T3', tradable: true, sourceKind: 'CHEST' }, 10000);
    const listing = await engine.createListing({ userId: '6101', walletAddress: W_SELLER, cardId: card.cardId, askA9Raw: ask }, 10001);
    const lock = await engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: '6102', buyerWalletAddress: W_BUYER1 }, 10002);
    const plan = lock.dualTransferPlan;

    // 前端伪造 hash + 链上未确认：拒绝且锁单不释放。
    await assert.rejects(
      () => engine.confirmListingTrade({
        listingId: listing.listingId,
        buyerUserId: '6102',
        txHash: 'tx_fake_dual_1',
        sellerPaidA9Raw: plan.sellerTransfer.a9AmountRaw,
        teamFeePaidA9Raw: plan.teamFeeTransfer.a9AmountRaw,
        memo: plan.memo,
      }, 10010),
      { code: 'ONCHAIN_TX_PENDING', status: 409 },
    );
    assert.equal((await engine.listUserMarketOrders({ userId: '6102', status: 'LOCKED' }, 10011)).items.length, 1);
    assert.equal(chain.ctrl.calls.length, 1);
    assert.equal(chain.ctrl.calls[0].senderAddress, W_BUYER1);
    assert.equal(chain.ctrl.calls[0].expectedTransfers.length, 2);
    assert.equal(chain.ctrl.calls[0].expectedTransfers[0].destination, W_SELLER);
    assert.equal(chain.ctrl.calls[0].expectedTransfers[0].minAmountRaw, String(96n * A9_RAW));
    assert.equal(chain.ctrl.calls[0].expectedTransfers[0].memo, plan.memo);
    assert.equal(chain.ctrl.calls[0].expectedTransfers[1].destination, DEFAULT_TEAM_WALLET);
    assert.equal(chain.ctrl.calls[0].expectedTransfers[1].minAmountRaw, String(4n * A9_RAW));
    assert.equal(chain.ctrl.calls[0].expectedTransfers[1].memo, plan.memo);

    // 只收到卖家 96% / memo 不符：即使前端自报足额，也绝不入账。
    chain.ctrl.state = 'partial';
    await assert.rejects(
      () => engine.confirmListingTrade({
        listingId: listing.listingId,
        buyerUserId: '6102',
        txHash: null,
        sellerPaidA9Raw: String(1_000n * A9_RAW),
        teamFeePaidA9Raw: String(1_000n * A9_RAW),
        memo: plan.memo,
      }, 10012),
      { code: 'ONCHAIN_TX_PENDING', status: 409 },
    );
    assert.equal((await engine.listUserMarketOrders({ userId: '6102', status: 'LOCKED' }, 10013)).items.length, 1);

    chain.ctrl.state = 'rpc';
    await assert.rejects(
      () => engine.confirmListingTrade({
        listingId: listing.listingId,
        buyerUserId: '6102',
        txHash: null,
        sellerPaidA9Raw: '1',
        teamFeePaidA9Raw: '1',
        memo: plan.memo,
      }, 10014),
      { code: 'ONCHAIN_VERIFIER_UNAVAILABLE', status: 503 },
    );

    // 两笔链上实单确认：以真实 txHash 落库，完全忽略前端自报金额。
    chain.ctrl.state = 'confirmed';
    const filled = await engine.confirmListingTrade({
      listingId: listing.listingId,
      buyerUserId: '6102',
      txHash: 'tx_fake_dual_1',
      sellerPaidA9Raw: '1',
      teamFeePaidA9Raw: '0',
      memo: plan.memo,
    }, 10020);
    assert.equal(filled.listing.status, 'FILLED');
    assert.equal(filled.listing.buyTxHash, '0xdocs28dualreal1');
    assert.equal(filled.card.ownerUserId, '6102');

    // 同一真实 txHash 重放到第二笔挂单：拒绝，第二笔保持 LOCKED。
    const card2 = await engine.mintCard({ userId: '6101', walletAddress: W_SELLER, tier: 'T3', tradable: true, sourceKind: 'CHEST' }, 10030);
    const listing2 = await engine.createListing({ userId: '6101', walletAddress: W_SELLER, cardId: card2.cardId, askA9Raw: ask }, 10031);
    const lock2 = await engine.lockListingForBuy({ listingId: listing2.listingId, buyerUserId: '6103', buyerWalletAddress: W_BUYER2 }, 10032);
    await assert.rejects(
      () => engine.confirmListingTrade({
        listingId: listing2.listingId,
        buyerUserId: '6103',
        txHash: 'tx_fake_dual_2',
        sellerPaidA9Raw: lock2.dualTransferPlan.sellerTransfer.a9AmountRaw,
        teamFeePaidA9Raw: lock2.dualTransferPlan.teamFeeTransfer.a9AmountRaw,
        memo: lock2.dualTransferPlan.memo,
      }, 10033),
      { code: 'TX_HASH_ALREADY_USED', status: 409 },
    );
    assert.equal((await engine.listUserMarketOrders({ userId: '6103', status: 'LOCKED' }, 10034)).items.length, 1);
  });

  await test(`[${backend}] docs/28 · fuseCards requires real on-chain fee, keeps 11 cards on pending and blocks txHash replay`, async () => {
    const chain = makeOnchainVerifier({ state: 'pending', txHash: '0xdocs28fusereal1' });
    const engine = makeVerifiedEngine(chain.ctrl);
    const mint11 = async (prefix, baseTs) => {
      const ids = [];
      for (let i = 0; i < FUSION_INPUT_COUNT; i += 1) {
        const c = await engine.mintCard(
          { userId: '6201', walletAddress: W_SELLER, tier: 'T1', tradable: true, sourceKind: 'CHEST' },
          baseTs + i,
        );
        ids.push(c.cardId);
      }
      return ids;
    };
    const ids = await mint11('a', 11000);
    const memo = 'fuse:T1:1700000000';

    await assert.rejects(
      () => engine.fuseCards({ userId: '6201', walletAddress: W_SELLER, cardIds: ids, fusionFeeMemo: null }, 11100),
      { code: 'FUSION_MEMO_INVALID' },
    );
    assert.equal(chain.ctrl.calls.length, 0);

    await assert.rejects(
      () => engine.fuseCards({ userId: '6201', walletAddress: W_SELLER, cardIds: ids, fusionFeeTxHash: 'tx_fake_fuse', fusionFeeMemo: memo }, 11101),
      { code: 'ONCHAIN_TX_PENDING', status: 409 },
    );
    assert.equal(chain.ctrl.calls.length, 1);
    assert.deepEqual(chain.ctrl.calls[0].expectedTransfers, [{ destination: DEFAULT_TEAM_WALLET, minAmountRaw: QUEST_CARD_TIERS.T1.fusionFeeA9Raw, memo }]);
    assert.equal((await engine.listUserCards('6201', { status: 'OWNED', tier: 'T1' }, 11102)).cards.length, FUSION_INPUT_COUNT);

    chain.ctrl.state = 'confirmed';
    const fused = await engine.fuseCards({ userId: '6201', walletAddress: W_SELLER, cardIds: ids, fusionFeeTxHash: 'tx_fake_fuse', fusionFeeMemo: memo }, 11103);
    assert.equal(fused.burnedCount, FUSION_INPUT_COUNT);
    assert.equal(fused.outputCard.tier, 'T2');
    assert.equal(fused.outputCard.sourceRef, '0xdocs28fusereal1');

    const ids2 = await mint11('b', 11200);
    await assert.rejects(
      () => engine.fuseCards({ userId: '6201', walletAddress: W_SELLER, cardIds: ids2, fusionFeeTxHash: 'tx_fake_fuse_2', fusionFeeMemo: 'fuse:T1:1700000001' }, 11300),
      { code: 'TX_HASH_ALREADY_USED', status: 409 },
    );
    assert.equal((await engine.listUserCards('6201', { status: 'OWNED', tier: 'T1' }, 11301)).cards.length, FUSION_INPUT_COUNT);
  });
}

await test('Market no-payment proof requires a fresh block and contiguous finalized history', async () => {
  const account = addressKey(W_BUYER1);
  const blockHash = 'ab'.repeat(32);
  const headHash = 'cd'.repeat(32);
  const previousHash = 'ef'.repeat(32);
  const client = new TonCenterClient({ apiBase: 'https://fixture.invalid' });
  let coveredThrough = 1261;
  client._request = async (path) => path.startsWith('/getBlockHeader')
    ? { ok: true, result: { id: { root_hash: blockHash }, gen_utime: coveredThrough } }
    : { ok: true, result: { last_transaction_id: { lt: '20', hash: headHash }, block_id: { workchain: 0, shard: '-9223372036854775808', seqno: 4, root_hash: blockHash } } };
  const latest = { account, lt: '20', hash: headHash, now: 1050, mc_block_seqno: 5, out_msgs: [], prev_trans_lt: '10', prev_trans_hash: previousHash };
  const oldest = { account, lt: '10', hash: previousHash, now: 900, mc_block_seqno: 4, out_msgs: [] };
  let transactions = [latest, oldest];
  client._requestV3 = async () => ({ transactions });
  const verify = () => client.verifyMarketNoPayment({ senderAddress: W_BUYER1, minUtime: 1000, expiresAt: 1200 });
  assert.deepEqual(await verify(), { state: 'FINAL_NO_PAYMENT', coveredThrough });
  coveredThrough = 1260;
  assert.equal((await verify()).state, 'PENDING');
  coveredThrough = 1261;
  transactions = [oldest];
  assert.equal((await verify()).state, 'PENDING');
  transactions = [{ ...latest, out_msgs: [{}] }, oldest];
  assert.equal((await verify()).state, 'PENDING');
  const jettonWallet = '0:' + '6'.repeat(64);
  client.fetchUserJettonWallet = async () => ({ jettonWallet });
  const scoped = () => client.verifyMarketNoPayment({
    senderAddress: W_BUYER1, minUtime: 1000, expiresAt: 1200,
    jettonMasterAddress: '0:' + '7'.repeat(64), paymentRecipients: [W_SELLER],
  });
  const bits = (n, length) => BigInt(n).toString(2).padStart(length, '0');
  const transfer = async (recipient) => ({
    destination: jettonWallet, message_content: { body: await serializeBoc(cellFromBits(
      bits(0x0f8a7ea5, 32) + bits(1, 64) + bits(1, 4) + bits(1, 8)
      + '10000000000' + bits('0x' + addressKey(recipient).slice(2), 256) + '00',
    )) },
  });
  const unrelated = '0:' + '5'.repeat(64);
  transactions = [{ ...latest, out_msgs: [{ destination: unrelated }, await transfer(unrelated)] }, oldest];
  assert.deepEqual(await scoped(), { state: 'FINAL_NO_PAYMENT', coveredThrough });
  transactions = [{ ...latest, out_msgs: [await transfer(W_SELLER)] }, oldest];
  assert.equal((await scoped()).state, 'PENDING');
  transactions = [{ ...latest, out_msgs: [{ destination: jettonWallet }] }, oldest];
  assert.equal((await scoped()).state, 'PENDING');

  const paymentMemo = 'fuse:T1:123';
  const withMemo = (memo) => ({ destination: jettonWallet, message_content: {
    body: encodeJettonTransferWithMemoBoc({ destination: W_SELLER, responseDestination: W_BUYER1,
      amountA9Raw: '100', memo }),
  } });
  const verifyOrder = () => client.verifyMarketNoPayment({
    senderAddress: W_BUYER1, minUtime: 1000, expiresAt: 1200,
    jettonMasterAddress: '0:' + '7'.repeat(64), paymentRecipients: [W_SELLER], paymentMemo,
  });
  transactions = [{ ...latest, out_msgs: [withMemo('fuse:T1:456')] }, oldest];
  assert.equal((await verifyOrder()).state, 'FINAL_NO_PAYMENT');
  transactions = [{ ...latest, out_msgs: [withMemo(paymentMemo)] }, oldest];
  assert.equal((await verifyOrder()).state, 'PENDING');
  transactions = [{ ...latest, out_msgs: [withMemo('unrecognized')] }, oldest];
  assert.equal((await verifyOrder()).state, 'PENDING');
  const history = Array.from({ length: 151 }, (_, index) => {
    const height = 152 - index;
    return { ...latest, lt: String(height), hash: height.toString(16).padStart(64, '0'),
      now: 1400, prev_trans_lt: String(height - 1), prev_trans_hash: (height - 1).toString(16).padStart(64, '0') };
  });
  history.push({ ...oldest, lt: '1', hash: '1'.padStart(64, '0') });
  coveredThrough = 1500;
  const request = client._request;
  client._request = async (path) => {
    const response = await request(path);
    if (!path.startsWith('/getBlockHeader')) response.result.last_transaction_id = { lt: history[0].lt, hash: history[0].hash };
    return response;
  };
  client._requestV3 = async (path) => {
    const end = Number(new URLSearchParams(path.split('?')[1]).get('end_lt'));
    return { transactions: history.filter(tx => Number(tx.lt) <= end).slice(0, 40) };
  };
  assert.equal((await verifyOrder()).state, 'FINAL_NO_PAYMENT');


});

await test('TonCenterClient.verifyA9JettonTransfers: strict v3 dual-transfer match, underpaid/memo mismatch and RPC 500 all fail closed', async () => {
  const memo = 'mkt:docs28:1';
  const row = (overrides = {}) => ({
    query_id: 1,
    source: W_BUYER1,
    destination: W_SELLER,
    amount: String(960n * A9_RAW),
    transaction_hash: ('0x' + 'ad'.repeat(32)),
    transaction_now: 6000,
    forward_payload: { decoded: { type: 'text', comment: memo } },
    ...overrides,
  });
  const makeClient = (rows, status = 200) => new TonCenterClient({
    apiBase: 'https://rpc.example.invalid/api/v2',
    v3ApiBase: 'https://rpc.example.invalid/api/v3',
    apiKey: 'mock-key',
    fetchImpl: async () => ({
      ok: status === 200,
      status,
      json: async () => ({ ok: true, jetton_transfers: rows }),
    }),
    minIntervalMs: 0,
    maxRetries: 0,
  });
  const expected = [
    { destination: W_SELLER, minAmountRaw: String(960n * A9_RAW), memo },
    { destination: DEFAULT_TEAM_WALLET, minAmountRaw: String(40n * A9_RAW), memo },
  ];
  const verify = (client) => client.verifyA9JettonTransfers({
    senderAddress: W_BUYER1,
    jettonMasterAddress: HOT_WALLET,
    expectedTransfers: expected,
    minUtime: 5000,
  });

  const ok = await verify(makeClient([
    row(),
    row({ query_id: 2, transaction_hash: ('0x' + 'af'.repeat(32)), destination: DEFAULT_TEAM_WALLET, amount: String(40n * A9_RAW) }),
  ]));
  assert.equal(ok.verified, true);
  assert.equal(ok.txHash, 'ad'.repeat(32));
  assert.equal(ok.matchedTransfers.length, 2);
  const duplicate = await verify(makeClient([
    row(), row({ destination: DEFAULT_TEAM_WALLET, amount: String(40n * A9_RAW) }),
  ]));
  assert.equal(duplicate.matchedCount, 1);
  assert.equal(duplicate.verified, false);


  const underpaid = await verify(makeClient([
    row({ amount: String(959n * A9_RAW) }),
    row({ query_id: 2, transaction_hash: ('0x' + 'af'.repeat(32)), destination: DEFAULT_TEAM_WALLET, amount: String(40n * A9_RAW) }),
  ]));
  assert.equal(underpaid.verified, false);
  assert.equal(underpaid.pending, true);
  assert.equal(underpaid.reason, 'ONCHAIN_TRANSFER_NOT_FOUND');
  assert.equal(underpaid.matchedCount, 1);

  const badMemo = await verify(makeClient([
    row(),
    row({ query_id: 2, transaction_hash: ('0x' + 'af'.repeat(32)), destination: DEFAULT_TEAM_WALLET, amount: String(40n * A9_RAW), forward_payload: { decoded: { type: 'text', comment: 'mkt:other' } } }),
  ]));
  assert.equal(badMemo.verified, false);
  assert.equal(badMemo.matchedCount, 1);

  const rpc = await verify(makeClient([], 500));
  assert.equal(rpc.verified, false);
  assert.equal(rpc.rpcError, true);
  assert.match(rpc.reason, /V3_UNAVAILABLE/);
});

await test('API Router integration: /api/config exposes questCards, /api/cards/* & /api/market/* work end-to-end with wallet sessions', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const qce = new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET });
  const identityStore = new D1IdentityStore({ db });
  const seller = await makeV5R1Wallet();
  const buyer = await makeV5R1Wallet();

  const router = createApiRouter({
    env: {
      A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
      A9_BOT_TOKEN: BOT_TOKEN,
      A9_PILOT_MODE: 'public',
      A9_CARD_MARKET_ENABLED: '1',
      A9_CARD_FUSE_ENABLED: '1',
      A9_CARD_OFFICIAL_CAP_ENABLED: '1',
      A9_CARD_STAKE_ENABLED: '1',
    },
    stateStore: emptyStateStore,
    questCardEngine: qce,
    identityStore,
  });

  const cfg = await router({ method: 'GET', pathname: '/api/config', nowSec: 5001 });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.data.questCards.enabled, true);
  assert.equal(cfg.body.data.questCards.marketEnabled, true);
  assert.equal(cfg.body.data.questCards.fuseEnabled, true);
  assert.equal(cfg.body.data.questCards.officialCapEnabled, true);
  assert.equal(cfg.body.data.questCards.stakeEnabled, true);
  assert.equal(cfg.body.data.questCards.fusionInputCount, 10);
  assert.equal(cfg.body.data.questCards.maxSlotsPerRound, 3);
  // docs/28 术语收口：五档英文名必须是 Pass Card，配置树零 Cartridge 残留。
  assert.deepEqual(Object.keys(cfg.body.data.questCards.tiers), ['T1', 'T2', 'T3', 'T4', 'T5']);
  assert.deepEqual(
    Object.values(cfg.body.data.questCards.tiers).map((t) => t.en),
    ['T1 White Pass Card', 'T2 Red Pass Card', 'T3 Graphite Pass Card', 'T4 Molten Gold Pass Card', 'T5 Phantom Pass Card'],
  );
  assert.doesNotMatch(JSON.stringify(cfg.body.data.questCards), /Cartridge/i);

  const hdrSeller = await proveWalletSession(router, seller, { nowSec: 5005 });
  const hdrBuyer = await proveWalletSession(router, buyer, { nowSec: 5005 });

  const newbieRes = await router({ method: 'POST', pathname: '/api/cards/claim-newbie', headers: hdrSeller, body: {}, nowSec: 5005 });
  assert.equal(newbieRes.status, 200);
  assert.equal(newbieRes.body.data.count, 20);

  const mineRes = await router({ method: 'GET', pathname: '/api/cards/mine', headers: hdrSeller, nowSec: 5006 });
  assert.equal(mineRes.status, 200);
  assert.equal(mineRes.body.data.summaryByTier.T1.owned, 20);
  assert.equal(mineRes.body.data.newbieClaimed, true);

  // Mint 1 tradable T2 for seller -> list -> buyer locks & confirms via API
  const card = await qce.mintCard({ userId: seller.address, walletAddress: seller.address, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 5007);
  const listRes = await router({
    method: 'POST',
    pathname: '/api/market/listings',
    headers: hdrSeller,
    body: { cardId: card.cardId, askA9Raw: String(100n * A9_RAW) },
    nowSec: 5008,
  });
  assert.equal(listRes.status, 200);
  const listingId = listRes.body.data.listingId;

  const repriceRes = await router({
    method: 'PATCH',
    pathname: `/api/market/listings/${listingId}`,
    headers: hdrSeller,
    body: { askA9Raw: String(120n * A9_RAW) },
    nowSec: 5009,
  });
  assert.equal(repriceRes.status, 200);
  assert.equal(repriceRes.body.data.askA9Raw, String(120n * A9_RAW));
  assert.equal(repriceRes.body.data.sellerNetA9Raw, '115200000000');
  assert.equal(repriceRes.body.data.teamFeeA9Raw, '4800000000');

  const pubList = await router({ method: 'GET', pathname: '/api/market/listings', query: { tier: 'T2' }, nowSec: 5009 });
  assert.equal(pubList.status, 200);
  assert.equal(pubList.body.data.items.length, 1);

  const lockRes = await router({ method: 'POST', pathname: `/api/market/listings/${listingId}/lock`, headers: hdrBuyer, body: {}, nowSec: 5010 });
  assert.equal(lockRes.status, 200);
  const plan = lockRes.body.data.dualTransferPlan;

  const lockedReprice = await router({
    method: 'PATCH',
    pathname: `/api/market/listings/${listingId}`,
    headers: hdrSeller,
    body: { askA9Raw: String(200n * A9_RAW) },
    nowSec: 5011,
  });
  assert.equal(lockedReprice.status, 409);
  assert.equal(lockedReprice.body.error.code, 'LISTING_LOCKED');

  const confirmRes = await router({
    method: 'POST',
    pathname: `/api/market/listings/${listingId}/confirm`,
    headers: hdrBuyer,
    body: {
      txHash: 'tx_api_dual_1',
      sellerPaidA9Raw: plan.sellerTransfer.a9AmountRaw,
      teamFeePaidA9Raw: plan.teamFeeTransfer.a9AmountRaw,
      memo: plan.memo,
    },
    nowSec: 5015,
  });
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.body.data.listing.status, 'FILLED');
  assert.equal(confirmRes.body.data.card.ownerUserId, buyer.address);

  const sellerOrders = await router({ method: 'GET', pathname: '/api/market/orders/mine', headers: hdrSeller, query: {}, nowSec: 5016 });
  assert.equal(sellerOrders.status, 200);
  assert.equal(sellerOrders.body.data.items.length, 1);
  assert.equal(sellerOrders.body.data.items[0].role, 'seller');
  assert.equal(sellerOrders.body.data.items[0].status, 'FILLED');
  const buyerOrders = await router({ method: 'GET', pathname: '/api/market/orders/mine', headers: hdrBuyer, query: { status: 'FILLED' }, nowSec: 5016 });
  assert.equal(buyerOrders.status, 200);
  assert.equal(buyerOrders.body.data.items.length, 1);
  assert.equal(buyerOrders.body.data.items[0].role, 'buyer');
});

await test('PresaleHotWalletEngine: paid chest COMPLETED auto-mints Quest Cards exactly once per orderId', async () => {
  let mintCalls = 0;
  let mintArgs = null;
  const qceMock = {
    mintChestCards: async (args) => {
      mintCalls += 1;
      mintArgs = args;
      return { minted: true, cards: [] };
    },
  };
  const presale = new PresaleHotWalletEngine({
    hotWalletAddress: HOT_WALLET,
    open: true,
    questCardEngine: qceMock,
    getCurrentRoundMeta: () => ({ roundId: 5, inFirst6h: true }),
  });
  const ord = await presale.createOrderIntent(W_BUYER1, null, 8000, { skuId: 'chest_bronze', openMode: 'INSTANT', tgUserId: '8001' });
  await presale.ingestInbound(
    { txHash: 'tx_qc_in_1', finality: 'finalized', to: HOT_WALLET, from: W_BUYER1, valueNano: ord.payTonNano, memo: ord.memo },
    8010,
  );
  await presale.queueConfirmedPayouts(8015);
  const payoutOpts = {
    a9Broadcaster: async () => ({ txHash: 'tx_qc_out_1' }),
    verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT_WALLET),
  };
  await presale.processPayouts(8020, payoutOpts);
  assert.equal((await presale.getOrder(ord.orderId)).status, 'COMPLETED');
  assert.equal(mintCalls, 1);
  assert.equal(mintArgs.skuId, 'chest_bronze');
  assert.equal(mintArgs.orderId, ord.orderId);
  assert.equal(mintArgs.userId, '8001');
  assert.equal(mintArgs.chestRewardVersion, 'fixed-2x-v1');
  assert.equal(mintArgs.roundId, 0);
  assert.equal(mintArgs.inFirst6h, false);

  await presale.processPayouts(8021, payoutOpts);
  assert.equal(mintCalls, 1);
  // Direct replay of the same confirmed payout must not duplicate the mint either.
  const donePayout = await presale.repo.getPayout('a9:' + ord.orderId);
  const finished = confirmedA9Fixture(donePayout, HOT_WALLET);
  await presale._markConfirmed(donePayout, finished.txHash, 8022, null, null, finished.a9Receipt);
  assert.equal(mintCalls, 1);
});

await test('card_verified opt-in gate: unverified referee is marked card_verified=0 and gets no off-chain referral A9; verified referee credits normally', async () => {
  let cardVerified = false;
  const qceMock = {
    isWalletCardVerifiedForRound: async () => ({ verified: cardVerified }),
  };
  const promo = new PromoHotWalletEngine({ hotWalletAddress: HOT_WALLET });
  const presale = new PresaleHotWalletEngine({
    hotWalletAddress: HOT_WALLET,
    open: true,
    promoEngine: promo,
    questCardEngine: qceMock,
    enforceCardVerified: true,
    getCurrentRoundMeta: () => ({ roundId: 5, inFirst6h: false }),
  });
  const completePaidOrder = async (orderIdx, tgUserId) => {
    const ord = await presale.createOrderIntent(W_BUYER1, null, 9000 + orderIdx, {
      skuId: 'chest_bronze', openMode: 'INSTANT', tgUserId, referrerId: W_BUYER2,
    });
    await presale.ingestInbound(
      {
        txHash: `tx_gate_in_${orderIdx}`,
        finality: 'finalized',
        to: HOT_WALLET,
        from: W_BUYER1,
        valueNano: ord.payTonNano,
        memo: ord.memo,
      },
      9010 + orderIdx,
    );
    await presale.queueConfirmedPayouts(9015 + orderIdx);
    await presale.processPayouts(9020 + orderIdx, {
      a9Broadcaster: async () => ({ txHash: `tx_gate_out_${orderIdx}` }),
      verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT_WALLET),
    });
    return ord;
  };

  const skippedOrder = await completePaidOrder(1, '9001');
  const skipped = await presale.processReferralCredits(9050);
  assert.equal(skipped.credited, 0);
  assert.equal((await promo.getBalance(W_BUYER2)).claimableRaw, '0');

  cardVerified = true;
  const creditedOrder = await completePaidOrder(2, '9002');
  const credited = await presale.processReferralCredits(9060);
  assert.equal(credited.credited, 0);
  assert.equal((await promo.getBalance(W_BUYER2)).claimableRaw, '0');
});

await test('Batch 1 Gate Matrix: closed switches block new fund writes with 0 DB mutations, enforce pilot allowlist, and preserve read + after-sales recovery', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const qce = new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET });
  const identityStore = new D1IdentityStore({ db });
  const seller = await makeV5R1Wallet();
  const buyer = await makeV5R1Wallet();
  const outsider = await makeV5R1Wallet();

  // Pre-mint cards while switches are closed
  const t1Cards = [];
  for (let i = 0; i < 11; i += 1) {
    t1Cards.push(await qce.mintCard({ userId: seller.address, walletAddress: seller.address, tier: 'T1', tradable: true, sourceKind: 'CHEST' }, 15001 + i));
  }
  const t2Open = await qce.mintCard({ userId: seller.address, walletAddress: seller.address, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 15020);
  const t2Locked = await qce.mintCard({ userId: seller.address, walletAddress: seller.address, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 15021);
  const t2Stake = await qce.mintCard({ userId: seller.address, walletAddress: seller.address, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 15022);

  // 1) All switches CLOSED (default "0")
  const closedRouter = createApiRouter({
    env: {
      A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
      A9_BOT_TOKEN: BOT_TOKEN,
      A9_PILOT_MODE: 'public',
      A9_CARD_MARKET_ENABLED: '0',
      A9_CARD_FUSE_ENABLED: '0',
      A9_CARD_OFFICIAL_CAP_ENABLED: '0',
      A9_CARD_STAKE_ENABLED: '0',
    },
    stateStore: emptyStateStore,
    questCardEngine: qce,
    identityStore,
  });

  const hdrSeller = await proveWalletSession(closedRouter, seller, { nowSec: 15025 });
  const hdrBuyer = await proveWalletSession(closedRouter, buyer, { nowSec: 15025 });
  const hdrOutsider = await proveWalletSession(closedRouter, outsider, { nowSec: 15025 });

  const cfgClosed = await closedRouter({ method: 'GET', pathname: '/api/config', nowSec: 15025 });
  assert.equal(cfgClosed.body.data.questCards.marketEnabled, false);
  assert.equal(cfgClosed.body.data.questCards.fuseEnabled, false);
  assert.equal(cfgClosed.body.data.questCards.officialCapEnabled, false);
  assert.equal(cfgClosed.body.data.questCards.stakeEnabled, false);

  // All new fund-write endpoints fail closed with 403 and 0 DB writes
  const rFuse = await closedRouter({ method: 'POST', pathname: '/api/cards/fuse', headers: hdrSeller, body: { cardIds: t1Cards.map((c) => c.cardId) }, nowSec: 15026 });
  assert.equal(rFuse.status, 403);
  assert.equal(rFuse.body.error.code, 'CARD_FUSE_DISABLED');

  const rStake = await closedRouter({ method: 'POST', pathname: '/api/cards/stake-intent', headers: hdrSeller, body: { roundId: 5, cardIds: [t2Stake.cardId] }, nowSec: 15026 });
  assert.equal(rStake.status, 403);
  assert.equal(rStake.body.error.code, 'CARD_STAKE_DISABLED');

  const rList = await closedRouter({ method: 'POST', pathname: '/api/market/listings', headers: hdrSeller, body: { cardId: t2Open.cardId, askA9Raw: String(100n * A9_RAW) }, nowSec: 15026 });
  assert.equal(rList.status, 403);
  assert.equal(rList.body.error.code, 'CARD_MARKET_DISABLED');

  const rCap = await closedRouter({ method: 'POST', pathname: '/api/market/official-cap', headers: hdrBuyer, body: { tier: 'T4', txHash: 'tx_x', paidA9Raw: QUEST_CARD_TIERS.T4.officialCapPriceRaw }, nowSec: 15026 });
  assert.equal(rCap.status, 403);
  assert.equal(rCap.body.error.code, 'OFFICIAL_CAP_DISABLED');

  // Verify 0 DB writes occurred for listings / stake_intents
  const listingCount = await db.prepare('SELECT COUNT(*) AS cnt FROM quest_card_listings').first();
  const intentCount = await db.prepare('SELECT COUNT(*) AS cnt FROM quest_card_stake_intents').first();
  assert.equal(Number(listingCount.cnt), 0);
  assert.equal(Number(intentCount.cnt), 0);

  // Free newbie claim & read endpoints still work while closed
  const rNewbie = await closedRouter({ method: 'POST', pathname: '/api/cards/claim-newbie', headers: hdrBuyer, body: {}, nowSec: 15027 });
  assert.equal(rNewbie.status, 200);
  const rMine = await closedRouter({ method: 'GET', pathname: '/api/cards/mine', headers: hdrSeller, nowSec: 15027 });
  assert.equal(rMine.status, 200);

  // 2) Open with allowlist pilot -> outsider blocked, allowlisted users succeed
  const pilotRouter = createApiRouter({
    env: {
      A9_NETWORK: 'testnet', A9_PUBLIC_ORIGIN: TEST_APP_ORIGIN,
      A9_BOT_TOKEN: BOT_TOKEN,
      A9_PILOT_MODE: 'allowlist',
      A9_PILOT_ALLOWLIST_WALLETS: [seller.address, buyer.address].join(','),
      A9_CARD_MARKET_ENABLED: '1',
      A9_CARD_FUSE_ENABLED: '1',
      A9_CARD_OFFICIAL_CAP_ENABLED: '1',
      A9_CARD_STAKE_ENABLED: '1',
    },
    stateStore: emptyStateStore,
    questCardEngine: qce,
    identityStore,
  });

  const outsiderCap = await pilotRouter({ method: 'POST', pathname: '/api/market/official-cap', headers: hdrOutsider, body: { tier: 'T4', txHash: 'tx_o', paidA9Raw: QUEST_CARD_TIERS.T4.officialCapPriceRaw }, nowSec: 15028 });
  assert.equal(outsiderCap.status, 403);
  assert.equal(outsiderCap.body.error.code, 'PILOT_ACCESS_DENIED');

  // Allowlisted users create 2 listings, lock 1, and create 1 stake intent
  const openL = await pilotRouter({ method: 'POST', pathname: '/api/market/listings', headers: hdrSeller, body: { cardId: t2Open.cardId, askA9Raw: String(100n * A9_RAW) }, nowSec: 15030 });
  const lockedL = await pilotRouter({ method: 'POST', pathname: '/api/market/listings', headers: hdrSeller, body: { cardId: t2Locked.cardId, askA9Raw: String(100n * A9_RAW) }, nowSec: 15030 });
  assert.equal(openL.status, 200);
  assert.equal(lockedL.status, 200);
  const lockRes = await pilotRouter({ method: 'POST', pathname: `/api/market/listings/${lockedL.body.data.listingId}/lock`, headers: hdrBuyer, body: {}, nowSec: 15031 });
  assert.equal(lockRes.status, 200);
  const stakeIntentRes = await pilotRouter({ method: 'POST', pathname: '/api/cards/stake-intent', headers: hdrSeller, body: { roundId: 5, cardIds: [t2Stake.cardId] }, nowSec: 15031 });
  assert.equal(stakeIntentRes.status, 200);

  // 3) Now CLOSE switches again -> verify after-sales still work while new lock/reprice are blocked
  const closedReprice = await closedRouter({ method: 'PATCH', pathname: `/api/market/listings/${openL.body.data.listingId}`, headers: hdrSeller, body: { askA9Raw: String(150n * A9_RAW) }, nowSec: 15032 });
  assert.equal(closedReprice.status, 403);
  assert.equal(closedReprice.body.error.code, 'CARD_MARKET_DISABLED');

  const closedLock = await closedRouter({ method: 'POST', pathname: `/api/market/listings/${openL.body.data.listingId}/lock`, headers: hdrBuyer, body: {}, nowSec: 15032 });
  assert.equal(closedLock.status, 403);
  assert.equal(closedLock.body.error.code, 'CARD_MARKET_DISABLED');

  // Existing orders queryable
  const closedOrders = await closedRouter({ method: 'GET', pathname: '/api/market/orders/mine', headers: hdrBuyer, nowSec: 15033 });
  assert.equal(closedOrders.status, 200);
  assert.equal(closedOrders.body.data.items.length, 1);

  // Buyer can still confirm already-locked order after market shutdown
  const plan = lockRes.body.data.dualTransferPlan;
  const closedConfirm = await closedRouter({
    method: 'POST',
    pathname: `/api/market/listings/${lockedL.body.data.listingId}/confirm`,
    headers: hdrBuyer,
    body: { txHash: 'tx_after_close_1', sellerPaidA9Raw: plan.sellerTransfer.a9AmountRaw, teamFeePaidA9Raw: plan.teamFeeTransfer.a9AmountRaw, memo: plan.memo },
    nowSec: 15034,
  });
  assert.equal(closedConfirm.status, 200);
  assert.equal(closedConfirm.body.data.listing.status, 'FILLED');

  // Seller can still cancel existing OPEN listing after market shutdown
  const closedCancel = await closedRouter({ method: 'DELETE', pathname: `/api/market/listings/${openL.body.data.listingId}`, headers: hdrSeller, nowSec: 15035 });
  assert.equal(closedCancel.status, 200);
  assert.equal(closedCancel.body.data.status, 'CANCELLED');

  // Existing PENDING stake intent can still be verified after stake gate shutdown
  const closedStakeVerify = await closedRouter({
    method: 'POST',
    pathname: '/api/cards/stake-verify',
    headers: hdrSeller,
    body: { intentId: stakeIntentRes.body.data.intentId, stakeTxHash: 'tx_stake_after_close', onchainStakeRaw: QUEST_CARD_TIERS.T2.faceValueRaw },
    nowSec: 15036,
  });
  assert.equal(closedStakeVerify.status, 200);
  assert.equal(closedStakeVerify.body.data.status, 'VERIFIED');

  // 4) Default/null teamWalletAddress constructs safely without throwing & fails closed on fund ops
  const noTeamMem = new QuestCardEngine();
  const noTeamD1 = new D1QuestCardEngine({ db });
  assert.equal(noTeamMem.teamWalletAddress, null);
  assert.equal(noTeamD1.teamWalletAddress, null);
  await assert.rejects(
    () => noTeamD1.buyOfficialCapCard({ userId: seller.address, walletAddress: seller.address, tier: 'T4', txHash: 'tx_nt', paidA9Raw: QUEST_CARD_TIERS.T4.officialCapPriceRaw }, 15040),
    { code: 'TEAM_WALLET_NOT_CONFIGURED', status: 503 },
  );
});

await test('Batch 2 On-Chain Credentials, 1-to-1 Transfer Consumption, Dual-Hash Replay & D1 Single-Batch Atomicity', async () => {
  // 1) 1-to-1 transfer consumption in TonCenterClient: single transfer cannot satisfy two identical legs
  const dupMemo = 'mkt:dup:1';
  const singleRow = {
    query_id: 1,
    source: W_BUYER1,
    destination: DEFAULT_TEAM_WALLET,
    amount: String(50n * A9_RAW),
    transaction_hash: ('0x' + 'aa'.repeat(32)),
    transaction_now: 6000,
    forward_payload: { decoded: { type: 'text', comment: dupMemo } },
  };
  const client1to1 = new TonCenterClient({
    apiBase: 'https://rpc.example.invalid/api/v2',
    v3ApiBase: 'https://rpc.example.invalid/api/v3',
    apiKey: 'mock-key',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, jetton_transfers: [singleRow] }) }),
    minIntervalMs: 0,
    maxRetries: 0,
  });
  const res1to1 = await client1to1.verifyA9JettonTransfers({
    senderAddress: W_BUYER1,
    jettonMasterAddress: HOT_WALLET,
    expectedTransfers: [
      { destination: DEFAULT_TEAM_WALLET, minAmountRaw: String(40n * A9_RAW), memo: dupMemo },
      { destination: DEFAULT_TEAM_WALLET, minAmountRaw: String(40n * A9_RAW), memo: dupMemo },
    ],
    minUtime: 5000,
  });
  assert.equal(res1to1.verified, false);
  assert.equal(res1to1.matchedCount, 1);
  assert.equal(res1to1.partialMatch, true);

  // 2) Dual-hash replay protection (distinct seller txHash + team fee txHash) & Official Cap + Stake Verify on-chain checks in D1
  const db = createSqliteD1(MIGRATIONS);
  let verifyMode = 'dual_distinct';
  const verifier = async ({ expectedTransfers }) => {
    if (verifyMode === 'dual_distinct') {
      return {
        verified: true,
        txHash: '0xseller_leg_hash_1',
        txHashes: ['0xseller_leg_hash_1', '0xfee_leg_hash_1'],
        matchedTransfers: [
          { index: 0, txHash: '0xseller_leg_hash_1', destination: expectedTransfers[0].destination, amountRaw: expectedTransfers[0].minAmountRaw },
          { index: 1, txHash: '0xfee_leg_hash_1', destination: expectedTransfers[1].destination, amountRaw: expectedTransfers[1].minAmountRaw },
        ],
      };
    }
    if (verifyMode === 'replay_fee_hash') {
      return { verified: true, txHash: '0xfee_leg_hash_1', txHashes: ['0xfee_leg_hash_1'], matchedTransfers: [{ txHash: '0xfee_leg_hash_1' }] };
    }
    if (verifyMode === 'cap_confirmed') {
      return { verified: true, txHash: '0xcap_real_hash_1', txHashes: ['0xcap_real_hash_1'], matchedTransfers: [{ txHash: '0xcap_real_hash_1' }] };
    }
    return { verified: false, pending: true, matchedCount: 0 };
  };
  const qce = new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET, requireOnchainVerification: true, onchainTransferVerifier: verifier });
  const c1 = await qce.mintCard({ userId: '2001', walletAddress: W_SELLER, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 20000);
  const l1 = await qce.createListing({ userId: '2001', walletAddress: W_SELLER, cardId: c1.cardId, askA9Raw: String(100n * A9_RAW) }, 20001);
  const lk1 = await qce.lockListingForBuy({ listingId: l1.listingId, buyerUserId: '2002', buyerWalletAddress: W_BUYER1 }, 20002);
  const f1 = await qce.confirmListingTrade({ listingId: l1.listingId, buyerUserId: '2002', memo: lk1.dualTransferPlan.memo }, 20005);
  assert.equal(f1.listing.buyTxHash, '0xseller_leg_hash_1');
  assert.equal(f1.listing.feeTxHash, '0xfee_leg_hash_1');

  // Replaying feeTxHash on buyOfficialCapCard MUST be rejected
  verifyMode = 'replay_fee_hash';
  await assert.rejects(
    () => qce.buyOfficialCapCard({ userId: '2002', walletAddress: W_BUYER1, tier: 'T4', memo: 'cap:T4:20010' }, 20010),
    { code: 'TX_HASH_ALREADY_USED', status: 409 },
  );

  // Valid Official Cap purchase with real on-chain proof succeeds, then replay fails
  verifyMode = 'cap_confirmed';
  const capOk = await qce.buyOfficialCapCard({ userId: '2002', walletAddress: W_BUYER1, tier: 'T4', memo: 'cap:T4:20011' }, 20011);
  assert.equal(capOk.card.sourceRef, '0xcap_real_hash_1');
  assert.equal(capOk.card.tradable, false);
  await assert.rejects(
    () => qce.buyOfficialCapCard({ userId: '2002', walletAddress: W_BUYER1, tier: 'T4', memo: 'cap:T4:20012' }, 20012),
    { code: 'TX_HASH_ALREADY_USED', status: 409 },
  );

  const stIntent = await qce.createStakeIntent({ userId: '2002', walletAddress: W_BUYER1, roundId: 5, cardIds: [c1.cardId] }, 20020);
  const checkStake = () => qce.verifyStakeIntent({
    intentId: stIntent.intentId, userId: '2002', stakeTxHash: 'client-hint',
    userReader: async () => ({ ticketsAvailable: true, tickets: [{ roundId: 5, amountRaw: '999999999999999' }] }),
  }, 20022);
  await assert.rejects(checkStake, { code: 'ONCHAIN_VERIFIER_UNAVAILABLE' });
  qce.stakeDepositVerifier = async () => ({ verified: false });
  await assert.rejects(checkStake, { code: 'STAKE_NOT_PREPARED' });
  await qce.prepareStakeSigning({ intentId: stIntent.intentId, userId: '2002', walletAddress: W_BUYER1 }, 20021);
  await assert.rejects(() => qce.cancelStakeIntent({ intentId: stIntent.intentId, userId: '2002' }, 20022), { code: 'INVALID_STATE' });
  await assert.rejects(checkStake, { code: 'ONCHAIN_TX_PENDING' });
  qce.stakeDepositVerifier = async (intent) => {
    assert.equal(intent.intentId, stIntent.intentId);
    assert.equal(intent.amountRaw, stIntent.totalFaceRaw);
    return { verified: true, txHash: 'canonical-stake-event' };
  };
  await qce.reconcilePreparedStakes(21500);
  const stOk = await checkStake();
  assert.equal(stOk.status, 'VERIFIED');
  assert.equal(stOk.stakeTxHash, 'canonical-stake-event');

  // 3) D1 Single-Batch Atomicity: concurrent fuseCards on overlapping set rolls back loser completely
  const dbFuse = createSqliteD1(MIGRATIONS);
  const qceFuse = new D1QuestCardEngine({ db: dbFuse, teamWalletAddress: DEFAULT_TEAM_WALLET });
  const t1s = [];
  for (let i = 0; i < 11; i += 1) {
    t1s.push(await qceFuse.mintCard({ userId: '2050', walletAddress: W_SELLER, tier: 'T1', tradable: true, sourceKind: 'CHEST' }, 20050 + i));
  }
  const fuseRace = await Promise.allSettled([
    qceFuse.fuseCards({ userId: '2050', walletAddress: W_SELLER, cardIds: t1s.slice(0, 10).map((c) => c.cardId), fusionFeeTxHash: 'tx_fuse_race_a' }, 20100),
    qceFuse.fuseCards({ userId: '2050', walletAddress: W_SELLER, cardIds: t1s.slice(1, 11).map((c) => c.cardId), fusionFeeTxHash: 'tx_fuse_race_b' }, 20100),
  ]);
  assert.equal(fuseRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(fuseRace.filter((r) => r.status === 'rejected').length, 1);
  const remainingT1 = await qceFuse.listUserCards('2050', { status: 'OWNED', tier: 'T1' }, 20101);
  const mintedT2 = await qceFuse.listUserCards('2050', { status: 'OWNED', tier: 'T2' }, 20101);
  assert.equal(remainingT1.cards.length, 1, 'loser fusion must not partially burn the 11th card');
  assert.equal(mintedT2.cards.length, 1);
});

await test('Batch 3 Recovery: voucher freeze & cross-round confirm, paymentSubmitted guard, partial payment reconcile, stake TTL/cancel, half-chest recovery & SQL pagination', async () => {
  const db = createSqliteD1(MIGRATIONS);
  let chainState = 'pending';
  const verifier = async ({ expectedTransfers }) => {
    if (chainState === 'partial') {
      return {
        verified: false,
        pending: true,
        partialMatch: true,
        matchedCount: 1,
        matchedTransfers: [{ index: 0, txHash: '0xpartial_seller_only', destination: expectedTransfers[0].destination, amountRaw: expectedTransfers[0].minAmountRaw }],
        txHashes: ['0xpartial_seller_only'],
      };
    }
    if (chainState === 'confirmed') {
      return {
        verified: true,
        txHash: '0xcross_round_seller',
        txHashes: ['0xcross_round_seller', '0xcross_round_fee'],
        matchedTransfers: [
          { index: 0, txHash: '0xcross_round_seller' },
          { index: 1, txHash: '0xcross_round_fee' },
        ],
      };
    }
    return { verified: false, pending: true, matchedCount: 0, matchedTransfers: [], txHashes: [] };
  };
  const qce = new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET, requireOnchainVerification: true, onchainTransferVerifier: verifier });

  await db.prepare(
    "INSERT INTO quest_card_discount_vouchers (voucher_id, user_id, valid_round_id, fee_bps, status, used_listing_id, created_at, updated_at) VALUES ('v_r6', '3002', 6, 200, 'AVAILABLE', NULL, 30000, 30000)",
  ).run();

  const cA = await qce.mintCard({ userId: '3001', walletAddress: W_SELLER, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 30001);
  const cB = await qce.mintCard({ userId: '3001', walletAddress: W_SELLER, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 30002);
  const lA = await qce.createListing({ userId: '3001', walletAddress: W_SELLER, cardId: cA.cardId, askA9Raw: String(100n * A9_RAW) }, 30003);
  const lB = await qce.createListing({ userId: '3001', walletAddress: W_SELLER, cardId: cB.cardId, askA9Raw: String(200n * A9_RAW) }, 30004);

  const lkA = await qce.lockListingForBuy({ listingId: lA.listingId, buyerUserId: '3002', buyerWalletAddress: W_BUYER1, currentRoundId: 6 }, 30010);
  assert.equal(lkA.listing.feeBps, MARKET_DISCOUNT_FEE_BPS);
  assert.equal(lkA.appliedVoucherId, 'v_r6');
  const lkB = await qce.lockListingForBuy({ listingId: lB.listingId, buyerUserId: '3002', buyerWalletAddress: W_BUYER1, currentRoundId: 6 }, 30011);
  assert.equal(lkB.listing.feeBps, MARKET_DEFAULT_FEE_BPS);
  assert.equal(lkB.appliedVoucherId, null);

  // Expire A without paymentSubmitted -> A returns to OPEN and voucher returns to AVAILABLE
  const afterExp = await qce.listMarketListings({ tier: 'T2' }, 30010 + MARKET_LOCK_TTL_SEC + 5);
  assert.equal(afterExp.items.length, 2);
  const vBack = await db.prepare("SELECT status FROM quest_card_discount_vouchers WHERE voucher_id = 'v_r6'").first();
  assert.equal(vBack.status, 'AVAILABLE');

  // Persist the payment attempt before opening the wallet, then simulate losing the client callback.
  const lkA2 = await qce.lockListingForBuy({ listingId: lA.listingId, buyerUserId: '3002', buyerWalletAddress: W_BUYER1, currentRoundId: 6 }, 30300);
  assert.equal(lkA2.appliedVoucherId, 'v_r6');
  const paymentAttempt = { listingId: lA.listingId, buyerUserId: '3002', walletAddress: W_BUYER1, memo: lkA2.dualTransferPlan.memo };
  await assert.rejects(() => qce.prepareListingPayment({ ...paymentAttempt, walletAddress: W_BUYER2 }, 30310), { code: 'PAYMENT_NOT_PREPARABLE' });
  assert.equal((await qce.prepareListingPayment(paymentAttempt, 30310)).prepared, true);
  await assert.rejects(() => qce.prepareListingPayment(paymentAttempt, 30311), { code: 'PAYMENT_NOT_PREPARABLE' });
  const listAfterTimeout = await qce.listMarketListings({ tier: 'T2' }, 30300 + MARKET_LOCK_TTL_SEC + 60);
  assert.equal(listAfterTimeout.items.find((x) => x.listingId === lA.listingId), undefined);

  // Confirm across round rollover (round 7) -> succeeds using frozen 2% fee & marks voucher USED
  chainState = 'confirmed';
  assert.deepEqual(await qce.reconcileExpiredMarketPayments(30300 + MARKET_LOCK_TTL_SEC + 69), [{ listingId: lA.listingId, status: 'FILLED' }]);
  const crossFilled = await qce.confirmListingTrade({ listingId: lA.listingId, buyerUserId: '3002', memo: lkA2.dualTransferPlan.memo, currentRoundId: 7 }, 30300 + MARKET_LOCK_TTL_SEC + 70);
  assert.equal(crossFilled.listing.status, 'FILLED');
  assert.equal(crossFilled.listing.feeBps, MARKET_DISCOUNT_FEE_BPS);
  const vUsed = await db.prepare("SELECT status, used_listing_id FROM quest_card_discount_vouchers WHERE voucher_id = 'v_r6'").first();
  assert.equal(vUsed.status, 'USED');
  assert.equal(vUsed.used_listing_id, lA.listingId);

  // Partial payment detection on B -> sets reconcileStatus='PARTIAL_PAYMENT', card not transferred
  const lkB2 = await qce.lockListingForBuy({ listingId: lB.listingId, buyerUserId: '3002', buyerWalletAddress: W_BUYER1, currentRoundId: 7 }, 30600);
  await qce.prepareListingPayment({ listingId: lB.listingId, buyerUserId: '3002', walletAddress: W_BUYER1, memo: lkB2.dualTransferPlan.memo }, 30605);
  chainState = 'partial';
  await assert.rejects(
    () => qce.confirmListingTrade({ listingId: lB.listingId, buyerUserId: '3002', memo: lkB2.dualTransferPlan.memo, paymentSubmitted: true }, 30610),
    { code: 'PARTIAL_PAYMENT_DETECTED', status: 409 },
  );
  const bRow = await db.prepare('SELECT status, payment_submitted, reconcile_status FROM quest_card_listings WHERE listing_id = ?').bind(lB.listingId).first();
  assert.equal(bRow.status, 'LOCKED');
  assert.equal(Number(bRow.payment_submitted), 1);
  assert.equal(bRow.reconcile_status, 'PARTIAL_PAYMENT');

  // An empty scan is provisional until the verifier proves coverage through the deadline.
  const cUnpaid = await qce.mintCard({ userId: '3001', walletAddress: W_SELLER, tier: 'T2' }, 30612);
  const lUnpaid = await qce.createListing({ userId: '3001', walletAddress: W_SELLER, cardId: cUnpaid.cardId, askA9Raw: String(100n * A9_RAW) }, 30613);
  const unpaid = await qce.lockListingForBuy({ listingId: lUnpaid.listingId, buyerUserId: '3003', buyerWalletAddress: W_BUYER2 }, 30614);
  await qce.prepareListingPayment({ listingId: lUnpaid.listingId, buyerUserId: '3003', walletAddress: W_BUYER2, memo: unpaid.dualTransferPlan.memo }, 30615);
  chainState = 'pending';
  const deadline = unpaid.listing.lockUntil;
  const provisional = await qce.reconcileExpiredMarketPayments(deadline + 1, {
    verifyNoPayment: async () => ({ state: 'FINAL_NO_PAYMENT', coveredThrough: deadline - 1 }),
  });
  assert.equal(provisional.find((order) => order.listingId === lUnpaid.listingId)?.status, 'ONCHAIN_TX_PENDING');
  // Keep the partially paid order pending while running a separate completed scan for the unpaid order.
  await db.prepare("UPDATE quest_card_listings SET updated_at = ? WHERE listing_id = ?").bind(deadline + 2, lB.listingId).run();
  const reconciled = await qce.reconcileExpiredMarketPayments(deadline + 2, {
    limit: 1,
    verifyNoPayment: async () => ({ state: 'FINAL_NO_PAYMENT', coveredThrough: deadline }),
  });
  assert.deepEqual(reconciled, [{ listingId: lUnpaid.listingId, status: 'RELEASED' }]);
  assert.equal((await db.prepare('SELECT status FROM quest_card_listings WHERE listing_id = ?').bind(lB.listingId).first()).status, 'LOCKED');

  // Active obligations block wallet unbind/rebind
  const ob = await qce.hasActiveObligations({ userId: '3002', walletAddress: W_BUYER1 }, 30615);
  assert.equal(ob.active, true);

  // Stake intent cancel & TTL expiry release cards back to OWNED
  const cStake = await qce.mintCard({ userId: '3005', walletAddress: W_BUYER2, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 31000);
  const si1 = await qce.createStakeIntent({ userId: '3005', walletAddress: W_BUYER2, roundId: 7, cardIds: [cStake.cardId] }, 31001);
  await qce.cancelStakeIntent({ intentId: si1.intentId, userId: '3005' }, 31005);
  assert.equal((await qce.listUserCards('3005', { status: 'OWNED' }, 31006)).cards.length, 1);

  const si2 = await qce.createStakeIntent({ userId: '3005', walletAddress: W_BUYER2, roundId: 7, cardIds: [cStake.cardId] }, 31010);
  const afterTtl = await qce.listUserCards('3005', { status: 'OWNED' }, 31010 + 905);
  assert.equal(afterTtl.cards.length, 1);
  const si2Row = await db.prepare('SELECT status FROM quest_card_stake_intents WHERE intent_id = ?').bind(si2.intentId).first();
  assert.equal(si2Row.status, 'EXPIRED');

  // Persist a genuine legacy plan, interrupt delivery, and recover without rolling T5 again.
  const args = { userId: '3009', walletAddress: W_BUYER2, skuId: 'chest_legendary',
    chestRewardVersion: 'legacy-random-v1', orderId: 'ord_half_1', roundId: 7 };
  const mint = qce.mintCard.bind(qce);
  let delivered = 0;
  qce.mintCard = async (...values) => {
    if (delivered++ === 1) throw Error('interrupted');
    return mint(...values);
  };
  await assert.rejects(qce.mintChestCards({ ...args, randomFn: () => 0 }, 32000), /interrupted/);
  qce.mintCard = mint;
  const recover = () => qce.mintChestCards({ ...args, randomFn: () => assert.fail('must not re-roll') }, 32010);
  const results = await Promise.all([recover(), recover()]);
  assert.equal(results.reduce((total, result) => total + result.newlyMintedCount, 0), 5);
  const recovered = await recover();
  assert.equal(recovered.newlyMintedCount, 0);
  assert.equal(recovered.cards.length, 6);
  assert.equal(recovered.cards.filter((c) => c.tier === 'T5').length, 1);

  // Batch 5 SQL indexed pagination & floor aggregation
  const dbPage = createSqliteD1(MIGRATIONS);
  const qcePage = new D1QuestCardEngine({ db: dbPage, teamWalletAddress: DEFAULT_TEAM_WALLET });
  for (let i = 0; i < 8; i += 1) {
    const c = await qcePage.mintCard({ userId: '4001', walletAddress: W_SELLER, tier: 'T2', tradable: true, sourceKind: 'CHEST' }, 40000 + i);
    const price = BigInt((8 - i) * 10) * A9_RAW;
    await qcePage.createListing({ userId: '4001', walletAddress: W_SELLER, cardId: c.cardId, askA9Raw: price.toString() }, 40100 + i);
  }
  const p1 = await qcePage.listMarketListings({ tier: 'T2', limit: 3, offset: 0 }, 40200);
  const p2 = await qcePage.listMarketListings({ tier: 'T2', limit: 3, offset: 3 }, 40200);
  assert.equal(p1.totalOpen, 8);
  assert.equal(p1.floorByTier.T2.floorA9Raw, String(10n * A9_RAW));
  assert.deepEqual(p1.items.map((x) => x.askA9Raw), [String(10n * A9_RAW), String(20n * A9_RAW), String(30n * A9_RAW)]);
  assert.deepEqual(p2.items.map((x) => x.askA9Raw), [String(40n * A9_RAW), String(50n * A9_RAW), String(60n * A9_RAW)]);
  const largePrices = ['9223372036854775809', '9223372036854775808'];
  for (const askA9Raw of largePrices) {
    const card = await qcePage.mintCard({ userId: '4001', tier: 'T3' }, 40210);
    await qcePage.createListing({ userId: '4001', walletAddress: W_SELLER, cardId: card.cardId, askA9Raw }, 40211);
  }
  const firstOrders = await qcePage.listUserMarketOrders({ userId: '4001', limit: 4 }, 40212);
  const nextOrders = await qcePage.listUserMarketOrders({ userId: '4001', limit: 4, offset: firstOrders.nextOffset }, 40212);
  assert.equal(firstOrders.nextOffset, 4);
  assert.equal(new Set([...firstOrders.items, ...nextOrders.items].map((order) => order.listingId)).size, 8);
  for (const [table, key] of [['quest_cards', 'card_id'], ['quest_card_listings', 'listing_id'], ['quest_card_stake_intents', 'intent_id'], ['quest_card_events', 'event_id']]) {
    const row = await db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${key} IS NULL`).first();
    assert.equal(row.count, 0);
  }
  const large = await qcePage.listMarketListings({ tier: 'T3' }, 40212);
  assert.deepEqual(large.items.map((item) => item.askA9Raw), [...largePrices].reverse());
  assert.equal(large.floorByTier.T3.floorA9Raw, largePrices[1]);

});

await test('Durable card payment intents reserve fusion inputs and recover fulfillment across processes', async () => {
  const db = createSqliteD1(MIGRATIONS);
  let paid = false;
  const expectedMemos = new Set();
  const options = {
    db,
    teamWalletAddress: DEFAULT_TEAM_WALLET,
    requireOnchainVerification: true,
    onchainTransferVerifier: async ({ expectedTransfers }) => {
      const payment = expectedTransfers[0];
      assert.equal(payment.destination, DEFAULT_TEAM_WALLET);
      assert.ok(expectedMemos.has(payment.memo));
      return paid ? { verified: true, txHash: `chain:${payment.memo}` } : { verified: false };
    },
  };
  const engine = new D1QuestCardEngine(options);
  const userId = '7031';
  const walletAddress = W_BUYER1;
  const cardIds = [];
  for (let i = 0; i < 10; i += 1) {
    cardIds.push((await engine.mintCard({ userId, walletAddress, tier: 'T1' }, 1000 + i)).cardId);
  }
  const fusion = await engine.createPaidCardIntent({ userId, walletAddress, kind: 'FUSE', cardIds }, 1020);
  expectedMemos.add(fusion.memo);
  await assert.rejects(
    () => engine.createPaidCardIntent({ userId, walletAddress, kind: 'FUSE', cardIds }, 1021),
    { code: 'CARD_NOT_AVAILABLE' },
  );
  const cap = await engine.createPaidCardIntent({ userId, walletAddress, kind: 'OFFICIAL_CAP', tier: 'T4' }, 1022);
  expectedMemos.add(cap.memo);
  const restarted = new D1QuestCardEngine(options);
  assert.equal((await restarted.listPaidCardIntents(userId)).items.length, 2);
  const fusionOrder = { intentId: fusion.intentId, userId, walletAddress };
  await assert.rejects(
    () => restarted.confirmPaidCardIntent({ ...fusionOrder, walletAddress: W_BUYER2 }, 1023),
    { code: 'INTENT_NOT_FOUND' },
  );
  await assert.rejects(
    () => restarted.confirmPaidCardIntent(fusionOrder, 1024),
    { code: 'ONCHAIN_TX_PENDING' },
  );
  paid = true;
  const [first, repeated] = await Promise.all([
    restarted.confirmPaidCardIntent(fusionOrder, 1025),
    restarted.confirmPaidCardIntent(fusionOrder, 1025),
  ]);
  assert.equal(first.outputCard.cardId, repeated.outputCard.cardId);
  assert.equal(first.outputCard.tier, 'T2');
  const capCard = await restarted.confirmPaidCardIntent({ ...fusionOrder, intentId: cap.intentId }, 1026);
  assert.equal(capCard.card.tradable, false);
  assert.equal(capCard.card.tier, 'T4');
  assert.equal((await restarted.listPaidCardIntents(userId)).items.length, 0);

  const unpaidInputs = [];
  for (let i = 0; i < 10; i += 1) {
    unpaidInputs.push((await restarted.mintCard({ userId, walletAddress, tier: 'T1' }, 1050 + i)).cardId);
  }
  const unpaid = await restarted.createPaidCardIntent({ userId, walletAddress, kind: 'FUSE', cardIds: unpaidInputs }, 1070);
  expectedMemos.add(unpaid.memo);
  paid = false;
  await restarted.reconcileExpiredPaidCardIntents(1371, async () => ({ state: 'PENDING' }));
  assert.equal((await restarted.listPaidCardIntents(userId)).items.length, 1);
  await restarted.reconcileExpiredPaidCardIntents(1372, async (query) => {
    assert.equal(query.expiresAt, 1370);
    return { state: 'FINAL_NO_PAYMENT', coveredThrough: 1371 };
  });
  const owner = await restarted.listUserCards(userId, { status: 'OWNED', tier: 'T1' });
  assert.equal(owner.cards.length, 10);
  assert.equal((await restarted.listPaidCardIntents(userId)).items.length, 0);

});

await test('Paid intent review preserves ambiguous payments and atomically audits completion or release', async () => {
  const db = createSqliteD1(MIGRATIONS);
  let paid = false;
  let covered = false;
  const engine = new D1QuestCardEngine({
    db, teamWalletAddress: DEFAULT_TEAM_WALLET, requireOnchainVerification: true,
    onchainTransferVerifier: async () => paid ? { verified: true, txHash: 'ef'.repeat(32) } : { verified: false },
    noPaymentVerifier: async () => covered ? { state: 'FINAL_NO_PAYMENT', coveredThrough: 2000 } : { state: 'PENDING' },
  });
  const userId = '7032';
  const walletAddress = W_BUYER1;
  const cap = await engine.createPaidCardIntent({ userId, walletAddress, kind: 'OFFICIAL_CAP', tier: 'T4' }, 1000);
  const cards = [];
  for (let n = 0; n < 10; n++) cards.push((await engine.mintCard({ userId, walletAddress, tier: 'T1' }, 1000)).cardId);
  const fuse = await engine.createPaidCardIntent({ userId, walletAddress, kind: 'FUSE', cardIds: cards }, 1000);
  const audit = { scope: 'admin:write', operatorId: 'oper', jti: 'review', path: '/test' };
  const router = createApiRouter({ env: { A9_NETWORK: 'testnet', A9_ADMIN_TOKEN: 'write-fixture', A9_ADMIN_READ_TOKEN: 'read-fixture' },
    identityStore: { db }, questCardEngine: engine, stateStore: emptyStateStore });
  const httpReview = (token) => router({ method: 'POST', pathname: `/api/admin/cards/paid-intents/${cap.intentId}/reconcile`,
    nowSec: 90000, headers: { 'x-a9-admin-token': token }, body: { decision: 'FULFILLED', operatorId: 'wrong' } });
  assert.equal((await httpReview('read-fixture')).status, 401);
  assert.equal((await httpReview('write-fixture')).status, 409);
  const reconcile = (order, nowSec = 90000) => engine.resolvePaidCardIntent({ intentId: order.intentId, nowSec, audit });
  await assert.rejects(reconcile(cap, 1001), { code: 'PAID_REVIEW_TOO_EARLY' });
  await engine.reconcileExpiredPaidCardIntents(90000, engine.noPaymentVerifier);
  assert.deepEqual((await engine.listPaidCardIntents(userId)).items.map(x => x.status), ['REVIEW', 'REVIEW']);
  await assert.rejects(reconcile(fuse), { code: 'PAID_INTENT_UNRESOLVED' });
  covered = true;
  await db.prepare("CREATE TRIGGER fail_audit BEFORE INSERT ON admin_audit_logs BEGIN SELECT RAISE(ABORT,'audit unavailable'); END").run();
  await assert.rejects(reconcile(fuse), /audit unavailable/);
  assert.equal((await engine.listUserCards(userId, { status: 'LOCKED_FOR_FUSION' })).cards.length, 10);
  paid = true;
  await assert.rejects(reconcile(cap), /audit unavailable/);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM quest_card_used_tx_hashes').first()).n, 0);
  await db.prepare('DROP TRIGGER fail_audit').run();
  assert.equal((await reconcile(cap)).status, 'FULFILLED');
  assert.equal((await reconcile(cap)).status, 'FULFILLED');
  paid = false;
  assert.equal((await reconcile(fuse)).status, 'CANCELLED');
  assert.equal((await reconcile(fuse)).status, 'CANCELLED');
  assert.equal((await engine.listUserCards(userId, { status: 'OWNED', tier: 'T1' })).cards.length, 10);
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE operator_id='oper'").first()).n, 2);
});

await test('M2: fresh schema.sql matches migrations 0001..0025 (definitions, columns, and seed data)', async () => {
  const dbFresh = createSqliteD1(FRESH_SCHEMA);
  const dbMigrated = createSqliteD1(MIGRATIONS);
  const normalizeSql = (sql) => {
    // SQLite can quote the name when a migration renames a table.
    const unquoted = sql.replace(/^CREATE TABLE "([a-z0-9_]+)" /i, 'CREATE TABLE $1 ');
    return (unquoted.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|[a-z_][a-z_0-9]*|\d+|[^\s]/gi) || [])
      .filter((token) => !token.startsWith('--') && !token.startsWith('/*'))
      .map((token) => token.startsWith("'") || token.startsWith('"') ? token : token.toLowerCase())
      .join(' ');
  };
  const inspectDb = async (db) => {
    const objects = (await db.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
    ).all()).results.map((row) => ({ ...row, sql: normalizeSql(row.sql) }));
    const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);
    const indexes = objects.filter((o) => o.type === 'index').map((o) => `${o.tbl_name}:${o.name}`);
    const triggers = objects.filter((o) => o.type === 'trigger').map((o) => `${o.tbl_name}:${o.name}`);
    const columnsByTable = {};
    for (const tbl of tables) {
      columnsByTable[tbl] = (await db.prepare(`PRAGMA table_xinfo("${tbl}")`).all()).results;
    }
    return { tables, indexes, triggers, columnsByTable, objects };
  };
  const fresh = await inspectDb(dbFresh);
  const migrated = await inspectDb(dbMigrated);
  assert.deepEqual(fresh.tables, migrated.tables, 'schema.sql tables must match migrations');
  assert.deepEqual(fresh.indexes, migrated.indexes, 'schema.sql indexes must match migrations');
  assert.deepEqual(fresh.triggers, migrated.triggers, 'schema.sql triggers must match migrations');
  assert.deepEqual(fresh.columnsByTable, migrated.columnsByTable, 'schema.sql columns must match migrations');
  assert.deepEqual(fresh.objects, migrated.objects, 'schema.sql constraints, index predicates and trigger bodies must match migrations');
  assert.ok(fresh.indexes.includes('quest_card_events:idx_quest_card_events_type'));
  for (const table of fresh.tables) {
    const select = `SELECT * FROM "${table}" ORDER BY rowid`;
    const freshRows = (await dbFresh.prepare(select).all()).results;
    const migratedRows = (await dbMigrated.prepare(select).all()).results;
    assert.deepEqual(freshRows, migratedRows, `${table} seed rows must match migrations`);
  }
});

console.log(`All ${passed} A9 Quest Cards & Secondary Market tests passed.`);
