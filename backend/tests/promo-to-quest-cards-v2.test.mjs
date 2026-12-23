// A9 Protocol — Promo-to-Quest-Cards v2 Mandatory Coverage Tests (§6):
//   ① 0024→0025 sequential upgrade & 0001→latest fresh init + missing-table fail-closed
//   ② Legacy 11-to-1 fusion paid intent fulfilled after upgrade with original recipe
//   ③ Bound T2 (FUSION) + free T1 (NEWBIE_FREE) same-round staking, insufficient amount, duplicate verify, & reconcilePreparedStakes
//   ④ Chest referral job crash-retry idempotency, post-close backfill (A9_PRESALE_OPEN=0), & concurrent quota exhaustion
//   ⑤ Admin alert sentinel dedup, 30-min rate limit, recovery notice, & send-failure retry
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  A9_RAW,
  DEFAULT_TEAM_WALLET,
  QUEST_CARD_TIERS,
} from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1ChestEngine } from '../src/d1-chest-store.mjs';
import { D1V17RewardEngine } from '../src/v17-rewards.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { TelegramBroadcaster } from '../src/tg-broadcaster.mjs';
import workerEntry, {
  runAdminAlertSentinel,
  ADMIN_ALERT_RATE_LIMIT_SEC,
  ADMIN_ALERT_HEARTBEAT_STALE_SEC,
} from '../src/cf-worker.mjs';
import { createSqliteD1, MIGRATIONS, FRESH_SCHEMA } from './helpers/test-env.mjs';
import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(__dirname, '..');
const MIG_0025_SQL = fs.readFileSync(
  path.join(WORKER_DIR, 'migrations', '0025_promo_to_quest_cards_v2.sql'),
  'utf8',
);

const HOT = '0:' + '11'.repeat(32);
const W_BUYER = '0:' + '22'.repeat(32);
const W_REF = '0:' + '33'.repeat(32);
const W_USER = '0:' + '44'.repeat(32);

// =============================================================================
// ① 0024→0025 顺序升级 与 0001→最新空库初始化 + 缺表 fail-closed
// =============================================================================
test('① 0024→0025 sequential upgrade & 0001→latest fresh init: default quotas, fusable backfill, legacy paid_intent defaults, & fail-closed on missing quota table', async () => {
  // Path A: 0001..0024 -> seed legacy data -> apply 0025
  const pre0025 = MIGRATIONS.slice(0, 24);
  const dbUpgrade = createSqliteD1(pre0025);
  const nowSec = 1_780_000_000;

  // Seed legacy NEWBIE_FREE T1 (fusable=0), tradable T3 (fusable=0), tradable T4 (fusable=0), bound T4 (fusable=0)
  await dbUpgrade.batch([
    dbUpgrade.prepare(`INSERT INTO quest_cards (card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw, tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at)
      VALUES ('c_nb_1', NULL, 'u1', ?, 'T1', '100000000000', 0, 0, 'NEWBIE_FREE', 'newbie:u1', 'OWNED', NULL, ?, ?)`).bind(W_USER, nowSec, nowSec),
    dbUpgrade.prepare(`INSERT INTO quest_cards (card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw, tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at)
      VALUES ('c_t3_1', NULL, 'u1', ?, 'T3', '10000000000000', 1, 0, 'CHEST', 'ord1', 'OWNED', NULL, ?, ?)`).bind(W_USER, nowSec, nowSec),
    dbUpgrade.prepare(`INSERT INTO quest_cards (card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw, tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at)
      VALUES ('c_t4_tr', 1, 'u1', ?, 'T4', '100000000000000', 1, 0, 'CHEST', 'ord2', 'OWNED', NULL, ?, ?)`).bind(W_USER, nowSec, nowSec),
    dbUpgrade.prepare(`INSERT INTO quest_cards (card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw, tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at)
      VALUES ('c_t4_bd', 2, 'u1', ?, 'T4', '100000000000000', 0, 0, 'OFFICIAL_CAP', 'cap1', 'OWNED', NULL, ?, ?)`).bind(W_USER, nowSec, nowSec),
    dbUpgrade.prepare(`INSERT INTO quest_card_paid_intents (intent_id, user_id, wallet_key, wallet_address, kind, tier, memo, amount_raw, recipient, created_at, expires_at, card_ids_json)
      VALUES ('pi_legacy_1', 'u1', ?, ?, 'FUSE', 'T1', 'fuse:T1:123', '10000000000', ?, ?, ?, '["a1","a2"]')`).bind(W_USER, W_USER, DEFAULT_TEAM_WALLET, nowSec, nowSec + 300),
  ]);

  // Apply 0025 migration
  dbUpgrade.exec(MIG_0025_SQL);

  // Verify backfill of fusable=1 on NEWBIE_FREE T1 & tradable T3/T4, while bound T4 stays fusable=0
  const nbRow = await dbUpgrade.prepare("SELECT fusable FROM quest_cards WHERE card_id = 'c_nb_1'").first();
  const t3Row = await dbUpgrade.prepare("SELECT fusable FROM quest_cards WHERE card_id = 'c_t3_1'").first();
  const t4TrRow = await dbUpgrade.prepare("SELECT fusable FROM quest_cards WHERE card_id = 'c_t4_tr'").first();
  const t4BdRow = await dbUpgrade.prepare("SELECT fusable FROM quest_cards WHERE card_id = 'c_t4_bd'").first();
  assert.equal(Number(nbRow.fusable), 1);
  assert.equal(Number(t3Row.fusable), 1);
  assert.equal(Number(t4TrRow.fusable), 1);
  assert.equal(Number(t4BdRow.fusable), 0);

  // Verify legacy paid intent defaults (required_count=11, recipe_version='v1')
  const piRow = await dbUpgrade.prepare("SELECT required_count, recipe_version FROM quest_card_paid_intents WHERE intent_id = 'pi_legacy_1'").first();
  assert.equal(Number(piRow.required_count), 11);
  assert.equal(piRow.recipe_version, 'v1');

  // Path B: 0001..latest fresh init & schema.sql fresh init
  const dbFreshMig = createSqliteD1(MIGRATIONS);
  const dbFreshSchema = createSqliteD1(FRESH_SCHEMA);
  const expectedQuotas = [
    ['NEWBIE_FREE', 'T1', 1000000],
    ['CHEST_REFERRAL', 'T1', 20000],
    ['CHEST_REFERRAL', 'T2', 8000],
    ['CHEST_REFERRAL', 'T3', 1000],
    ['CHEST_REFERRAL', 'T4', 100],
    ['FREE_CHEST', 'T1', 30000],
    ['FREE_CHEST', 'T2', 2000],
    ['FREE_CHEST', 'T3', 100],
    ['CAPTAIN_FOUNDING', 'T2', 1000],
    ['WARMUP_CHEST', 'T1', 20000],
    ['STAKE_REFERRAL', 'T1', 30000],
    ['STAKE_REFERRAL', 'T2', 5000],
    ['STAKE_REFERRAL', 'T3', 500],
    ['ROUND_AIRDROP', 'T2', 2000],
    ['ROUND_AIRDROP', 'T3', 200],
    ['ROUND_AIRDROP', 'T4', 10],
    ['PREDICTION', 'T1', 20000],
    ['PREDICTION', 'T2', 1000],
  ];
  for (const [label, db] of [['0001->latest', dbFreshMig], ['schema.sql', dbFreshSchema]]) {
    for (const tbl of ['quest_card_promo_quotas', 'quest_card_promo_jobs', 'admin_alert_state']) {
      const t = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").bind(tbl).first();
      assert.equal(t?.name, tbl, `${label} missing ${tbl}`);
    }
    for (const [ch, tier, cap] of expectedQuotas) {
      const q = await db.prepare('SELECT cap_count FROM quest_card_promo_quotas WHERE channel = ? AND tier = ?').bind(ch, tier).first();
      assert.equal(Number(q?.cap_count), cap, `${label} quota mismatch ${ch}/${tier}`);
    }
  }
  assert.equal(Number((await dbUpgrade.prepare("SELECT cap_count FROM quest_card_promo_quotas WHERE channel='CHEST_REFERRAL' AND tier='T1'").first()).cap_count), 200000);

  // Fail-closed when quest_card_promo_quotas is missing: new referred order fails explicitly,
  // while mall order lookup & existing order verification continue working!
  const dbMissing = createSqliteD1(MIGRATIONS);
  const presale = new D1PresaleStore({ db: dbMissing, hotWalletAddress: HOT, open: true });
  const existingOrd = await presale.createOrderIntent(W_BUYER, null, nowSec, { skuId: 'chest_bronze' });
  dbMissing.exec('DROP TABLE quest_card_promo_quotas');
  await assert.rejects(
    () => presale.createOrderIntent(W_BUYER, null, nowSec + 5, { skuId: 'chest_bronze', referrerId: W_REF }),
    { code: 'PROMO_CARD_QUOTA_UNAVAILABLE' },
  );
  // Existing order lookup & inbound confirmation still succeed cleanly
  const listed = await presale.listOrders(W_BUYER);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].orderId, existingOrd.orderId);
  const ing = await presale.ingestInbound(
    { txHash: 'tx_exist_ok', finality: 'finalized', to: HOT, from: W_BUYER, valueNano: existingOrd.payTonNano, memo: existingOrd.memo },
    nowSec + 10,
  );
  assert.equal(ing.action, 'CONFIRM');
});

// =============================================================================
// ② 旧 11 合 1 合成付款单升级后按原配方核销
// =============================================================================
test('② Legacy 11-to-1 fusion paid intent created before 0025 fulfills with original 11-card recipe, amount_raw, recipient & memo after upgrade', async () => {
  const db = createSqliteD1(MIGRATIONS.slice(0, 24)); // 0001..0024
  const nowSec = 1_780_100_000;
  const userId = 'u_leg_fuse';
  const legacyMemo = 'fuse:T1:legacy_99999';
  const legacyAmountRaw = String(10n * A9_RAW); // old v1 fee = 10 A9 (new v2 T1->T2 is 5 A9)

  // Seed 11 legacy T1 cards reserved for a pre-upgrade paid intent
  const cardIds = [];
  for (let i = 0; i < 11; i += 1) {
    const cid = `qc_leg_${i}`;
    cardIds.push(cid);
    await db.prepare(
      `INSERT INTO quest_cards (card_id, serial_no, owner_user_id, owner_wallet_key, tier, face_value_raw, tradable, fusable, source_kind, source_ref, status, locked_round_id, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 'T1', '100000000000', 1, 1, 'CHEST', 'ord_leg', 'LOCKED_FOR_FUSION', NULL, ?, ?)`,
    ).bind(cid, userId, W_USER, nowSec, nowSec).run();
  }
  await db.prepare(
    `INSERT INTO quest_card_paid_intents (intent_id, user_id, wallet_key, wallet_address, kind, tier, memo, amount_raw, recipient, created_at, expires_at, card_ids_json)
     VALUES ('pi_v1_11to1', ?, ?, ?, 'FUSE', 'T1', ?, ?, ?, ?, ?, ?)`,
  ).bind(userId, W_USER, W_USER, legacyMemo, legacyAmountRaw, DEFAULT_TEAM_WALLET, nowSec, nowSec + 600, JSON.stringify(cardIds)).run();

  // Upgrade to 0025
  db.exec(MIG_0025_SQL);

  // Confirm with on-chain verifier checking that the exact stored amount_raw (10 A9), recipient, and full memo are enforced
  let seenTransfer = null;
  const engine = new D1QuestCardEngine({
    db,
    requireOnchainVerification: true,
    onchainTransferVerifier: async ({ expectedTransfers }) => {
      seenTransfer = expectedTransfers[0];
      return { verified: true, txHash: '0xlegacy_v1_fuse_tx' };
    },
  });

  const res = await engine.confirmPaidCardIntent(
    { intentId: 'pi_v1_11to1', userId, walletAddress: W_USER },
    nowSec + 60,
  );
  assert.equal(seenTransfer.destination, DEFAULT_TEAM_WALLET);
  assert.equal(seenTransfer.minAmountRaw, legacyAmountRaw, 'must verify against stored legacy 10 A9 fee');
  assert.equal(seenTransfer.memo, legacyMemo, 'must match exact stored memo');
  assert.equal(res.burnedCount, 11, 'legacy v1 intent must burn all 11 reserved cards');
  assert.equal(res.outputCard.tier, 'T2');
  assert.equal(res.outputCard.tradable, true);

  const burnedRow = await db.prepare("SELECT COUNT(*) AS c FROM quest_cards WHERE owner_user_id = ? AND status = 'FUSED_BURNED'").bind(userId).first();
  assert.equal(Number(burnedRow.c), 11);
});

// =============================================================================
// ③ 绑定 T2 与免费 T1 同轮锁仓、金额不足、重复核销及后台 reconcilePreparedStakes 补核销
// =============================================================================
test('③ Bound T2 (FUSION) + free T1 (NEWBIE_FREE) same-round staking, insufficient amount, duplicate verify, & background reconcilePreparedStakes', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = 1_780_200_000;
  const userId = 'u_stake_mix';
  let chainResult = { verified: false };
  const engine = new D1QuestCardEngine({
    db,
    requireOnchainVerification: true,
    stakeDepositVerifier: async (intent) => chainResult,
  });

  // 1) Claim 20 NEWBIE_FREE T1 cards (fusable=true, tradable=false) and fuse 10 -> 1 bound T2 (FUSION, tradable=false, fusable=false)
  const nb = await engine.claimNewbieCards({ userId, walletAddress: W_USER }, nowSec);
  assert.equal(nb.cards.length, 20);
  const plainEngine = new D1QuestCardEngine({ db, teamWalletAddress: DEFAULT_TEAM_WALLET });
  const boundT2Res = await plainEngine.fuseCards(
    { userId, walletAddress: W_USER, cardIds: nb.cards.slice(10, 20).map((c) => c.cardId), fusionFeeTxHash: 'tx_bt2_1' },
    nowSec + 1,
  );
  assert.equal(boundT2Res.outputCard.tier, 'T2');
  assert.equal(boundT2Res.outputCard.sourceKind, 'FUSION');
  assert.equal(boundT2Res.outputCard.tradable, false);
  assert.equal(boundT2Res.outputCard.fusable, false);

  // Also mint 1 assist-bound T1 (sourceKind='EVENT', tradable=false, fusable=false) to fill all 3 slots!
  const assistT1 = await engine.mintCard({
    userId,
    walletAddress: W_USER,
    tier: 'T1',
    tradable: false,
    fusable: false,
    sourceKind: 'EVENT',
    sourceRef: 'free_chest:1',
  }, nowSec + 2);

  // 2) Same-round 3-slot stake intent: 1 NEWBIE_FREE T1 (100 A9) + 1 bound T2 FUSION (1,000 A9) + 1 assist-bound T1 (100 A9) = 1,200 A9
  const intent = await engine.createStakeIntent({
    userId,
    walletAddress: W_USER,
    roundId: 12,
    cardIds: [nb.cards[0].cardId, boundT2Res.outputCard.cardId, assistT1.cardId],
  }, nowSec + 5);
  assert.equal(intent.cardCount, 3);
  assert.equal(intent.freeCardCount, 1, 'only NEWBIE_FREE counts toward free slot limit');
  assert.equal(intent.totalFaceRaw, String(1_200n * A9_RAW));

  // 3) Insufficient on-chain amount rejected (test on non-strict verifier path)
  await assert.rejects(
    () => plainEngine.verifyStakeIntent({
      intentId: intent.intentId,
      userId,
      stakeTxHash: 'tx_short',
      onchainStakeRaw: String(1_199n * A9_RAW),
    }, nowSec + 10),
    { code: 'STAKE_AMOUNT_MISMATCH' },
  );

  // 4) Prepare signing -> background reconcilePreparedStakes backfills once chain confirms!
  await engine.prepareStakeSigning({ intentId: intent.intentId, userId, walletAddress: W_USER }, nowSec + 12);
  // While chain still pending, reconcile leaves intent PREPARED
  await engine.reconcilePreparedStakes(nowSec + 15);
  const pendingRow = await db.prepare('SELECT status FROM quest_card_stake_intents WHERE intent_id = ?').bind(intent.intentId).first();
  assert.equal(pendingRow?.status, 'PENDING');

  // Chain confirms exact 1,200 A9 -> reconcilePreparedStakes verifies and grants next-round 2% discount voucher (even after TTL)!
  chainResult = { verified: true, txHash: '0xcanonical_stake_1200' };
  await engine.reconcilePreparedStakes(nowSec + 1500);
  const verifiedRow = await db.prepare('SELECT status, stake_tx_hash FROM quest_card_stake_intents WHERE intent_id = ?').bind(intent.intentId).first();
  assert.equal(verifiedRow?.status, 'VERIFIED');
  assert.equal(verifiedRow?.stake_tx_hash, '0xcanonical_stake_1200');

  // Check next-round 2% discount voucher was granted (3 slots full)
  const voucher = await db.prepare('SELECT valid_round_id, fee_bps, status FROM quest_card_discount_vouchers WHERE user_id = ?').bind(userId).first();
  assert.equal(Number(voucher?.valid_round_id), 13);
  assert.equal(Number(voucher?.fee_bps), 200);
  assert.equal(voucher?.status, 'AVAILABLE');

  // 5) Duplicate verify is idempotent (returns alreadyVerified=true, does not duplicate voucher or mutate cards)
  const dup = await engine.verifyStakeIntent({ intentId: intent.intentId, userId, stakeTxHash: 'tx_dup_ignored' }, nowSec + 25);
  assert.equal(dup.status, 'VERIFIED');
  assert.equal(dup.alreadyVerified, true);
  assert.equal(dup.stakeTxHash, '0xcanonical_stake_1200');
});

// =============================================================================
// ④ 购箱返佣任务崩溃重跑幂等、关单后补发、渠道额度并发耗尽
// =============================================================================
test('④ Chest referral persistent job: crash-retry idempotency, post-close backfill (A9_PRESALE_OPEN=0), & concurrent quota exhaustion', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = 1_780_300_000;
  const idStore = new D1IdentityStore({ db });
  await idStore.bindVerifiedWallet('8001', W_BUYER, nowSec);
  await idStore.bindVerifiedWallet('8002', W_REF, nowSec);

  const qce = new D1QuestCardEngine({ db });
  const tgAlerts = [];
  const broadcaster = {
    notifyReferralCardReward: async (payload) => { tgAlerts.push(payload); return { ok: true }; },
  };
  const presale = new D1PresaleStore({
    db,
    hotWalletAddress: HOT,
    open: true,
    identityStore: idStore,
    questCardEngine: qce,
    broadcaster,
  });

  // 1) Order created with referrer -> reserves CHEST_REFERRAL T2=1 (chest_silver)
  const ord = await presale.createOrderIntent(W_BUYER, null, nowSec + 1, {
    skuId: 'chest_silver',
    tgUserId: '8001',
    referrerId: '8002',
  });
  const qResv = await db.prepare("SELECT reserved_count, minted_count FROM quest_card_promo_quotas WHERE channel = 'CHEST_REFERRAL' AND tier = 'T2'").first();
  assert.equal(Number(qResv.reserved_count), 1);
  assert.equal(Number(qResv.minted_count), 0);

  // A finalized payment can queue delivery, but broadcast alone cannot enqueue the referral card.
  await presale.ingestInbound(
    { txHash: 'tx_ref_sil_1', finality: 'finalized', utime: nowSec + 4, to: HOT, from: W_BUYER, valueNano: ord.payTonNano, memo: ord.memo },
    nowSec + 5,
  );
  await presale.queueConfirmedPayouts(nowSec + 6);
  let broadcasts = 0;
  const a9Broadcaster = async () => {
    broadcasts += 1;
    return { txHash: 'synthetic-wallet-broadcast' };
  };
  const readJob = () => db.prepare("SELECT status FROM quest_card_promo_jobs WHERE channel = 'CHEST_REFERRAL' AND source_ref = ?").bind(ord.orderId).first();
  const awaitingReceipt = await presale.processPayouts(nowSec + 7, {
    a9Broadcaster,
    verifier: async (_payout, opts) => opts?.preflight
      ? { state: 'NOT_FOUND', scanComplete: true }
      : { state: 'PENDING', scanComplete: false },
  });
  assert.equal(awaitingReceipt.broadcast, 1);
  assert.equal(awaitingReceipt.confirmed, 0);
  assert.equal(await readJob(), null);

  const delivered = await presale.processPayouts(nowSec + 8, {
    a9Broadcaster,
    verifier: async (payout) => confirmedA9Fixture(payout, HOT),
  });
  assert.equal(broadcasts, 1, 'receipt reconciliation must not send a second payout');
  assert.equal(delivered.confirmed, 1);
  assert.equal((await readJob())?.status, 'PENDING');

  // 2) Close presale (open = false, simulating A9_PRESALE_OPEN=0) & simulate mid-batch crash on first run
  presale.open = false;
  const origBatch = db.batch.bind(db);
  let crashOnce = true;
  db.batch = async (stmts) => {
    if (crashOnce) {
      crashOnce = false;
      throw new Error('SIMULATED_CRASH_DURING_PROMO_JOB');
    }
    return origBatch(stmts);
  };
  const run1 = await qce.processPendingPromoJobs({ nowSec: nowSec + 10, identityStore: idStore, broadcaster });
  assert.equal(run1.completed, 0);
  // Job must remain PENDING & 0 cards minted after crash
  assert.equal((await qce.listUserCards(W_REF, { status: 'OWNED', tier: 'T2' })).cards.length, 0);

  // 3) Retry via PresalePayoutRunner while presale.open === false -> completes cleanly, mints exactly 1x T2 tradable, debits quota once, sends TG notice
  db.batch = origBatch;
  const runner = new PresalePayoutRunner({
    engine: presale,
    tonCenter: { fetchInboundTransfersSince: async () => ({ transfers: [], nextCursor: null, scanComplete: true, reachedCursor: true, truncated: false, canAdvanceCursor: true }) },
    a9Broadcaster: async () => ({ txHash: 'unused' }),
    execute: true,
    logger: { log() {}, error() {} },
  });
  await runner.tick(nowSec + 20);
  // Idempotent second tick
  await runner.tick(nowSec + 25);

  const refCards = await qce.listUserCards(W_REF, { status: 'OWNED', tier: 'T2' });
  assert.equal(refCards.cards.length, 1);
  assert.equal(refCards.cards[0].tradable, true);
  const qAfter = await db.prepare("SELECT reserved_count, minted_count FROM quest_card_promo_quotas WHERE channel = 'CHEST_REFERRAL' AND tier = 'T2'").first();
  assert.equal(Number(qAfter.reserved_count), 0);
  assert.equal(Number(qAfter.minted_count), 1);
  assert.equal(tgAlerts.length, 1);

  // 4) Concurrent channel quota exhaustion: cap_count = 3 (1 minted, 2 remaining -> exactly 1 more chest_gold [2x T2] succeeds, concurrent racers get PROMO_CARD_QUOTA_EXHAUSTED)
  presale.open = true;
  await db.prepare("UPDATE quest_card_promo_quotas SET cap_count = 3 WHERE channel = 'CHEST_REFERRAL' AND tier = 'T2'").run();
  const race = await Promise.allSettled([
    presale.createOrderIntent('0:' + 'a1'.repeat(32), null, nowSec + 30, { skuId: 'chest_gold', referrerId: '8002' }),
    presale.createOrderIntent('0:' + 'a2'.repeat(32), null, nowSec + 30, { skuId: 'chest_gold', referrerId: '8002' }),
    presale.createOrderIntent('0:' + 'a3'.repeat(32), null, nowSec + 30, { skuId: 'chest_gold', referrerId: '8002' }),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = race.filter((r) => r.status === 'rejected').map((r) => r.reason);
  assert.equal(rejected.length, 2);
  for (const err of rejected) {
    assert.equal(err.code, 'PROMO_CARD_QUOTA_EXHAUSTED');
  }
});

// =============================================================================
// ⑤ 一人值守私人 TG 告警哨兵：去重、30 分钟限频、恢复通知与发送失败重试
// =============================================================================
test('⑤ Admin alert sentinel: dedup, 30-min rate limit, recovery notice, send-failure retry, & all 4 alert checks', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const t0 = 1_780_400_000;
  const sent = [];
  let failSend = false;

  const broadcaster = new TelegramBroadcaster({
    enabled: false, // independent of A9_BROADCAST_ENABLED!
    botToken: '999:ALERT_TEST_TOKEN',
    fetchImpl: async (_url, opts) => {
      if (failSend) {
        return { ok: false, status: 500, json: async () => ({ ok: false, description: 'TG_500' }) };
      }
      const body = JSON.parse(opts.body);
      sent.push({ chatId: body.chat_id, text: body.text });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: sent.length, chat: { id: Number(body.chat_id) } } }) };
    },
    logger: { log() {}, error() {} },
  });

  const envSilent = { A9_NETWORK: 'testnet', A9_ENVIRONMENT: 'candidate' }; // A9_ADMIN_ALERT_TG_ID unset
  const silentRes = await runAdminAlertSentinel({ db, env: envSilent, broadcaster, nowSec: t0 });
  assert.equal(silentRes.skipped, true);
  assert.equal(sent.length, 0);

  const env = {
    A9_NETWORK: 'testnet',
    A9_ENVIRONMENT: 'candidate',
    A9_ADMIN_ALERT_TG_ID: '999888777',
    A9_HOT_WALLET_MIN_GRAM_NANO: '1000000000',
    A9_PRESALE_MIN_A9_RAW: '5000000000000',
  };

  // Seed: stale heartbeat (>3m), probe failed (missing inventory), 1 NEEDS_REVIEW order, 1 NEEDS_REVIEW promo job, 1 overdue ACTIVE round #7
  await db.prepare(
    `INSERT INTO runner_heartbeats (runner_id, role, network, last_seen_at, meta_json)
     VALUES ('d_alert', 'payout_daemon', 'testnet', ?, ?)`,
  ).bind(t0 - ADMIN_ALERT_HEARTBEAT_STALE_SEC - 30, JSON.stringify({ status: 'ok', inventory: { presale: { probeFailed: true, reason: 'RPC_TIMEOUT' } } })).run();
  await db.prepare(
    `INSERT INTO presale_orders (order_id, wallet_address, wallet_key, ton_nano, a9_amount_raw, memo, status, expires_at, refund_ton_nano, created_at, updated_at)
     VALUES ('ord_rev_1', ?, ?, '990000000', '1500000000000', 'buy:ord_rev_1', 'NEEDS_REVIEW', ?, '0', ?, ?)`,
  ).bind(W_BUYER, W_BUYER, t0 + 1800, t0 - 10, t0 - 10).run();
  await db.prepare(
    `INSERT INTO quest_card_promo_jobs (job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at)
     VALUES ('job_rev_1', 'CHEST_REFERRAL', 'ord_rev_1', '8002', 'chest_bronze', '[]', 'NEEDS_REVIEW', 'UNKNOWN_SKU', ?, ?)`,
  ).bind(t0 - 10, t0 - 10).run();

  const overdueRounds = [{ roundId: 7, round: { status: 1, stakeCloseAt: t0 - 50_000 } }]; // past 43200s obs window

  // 1) Send failure -> rolls back state so next tick retries immediately!
  failSend = true;
  const rFail = await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds: overdueRounds, nowSec: t0, obsSec: 43200 });
  assert.equal(sent.length, 0);
  assert.ok(rFail.results.some((r) => r.action === 'send_failed_rolled_back'));

  // 2) Next tick succeeds -> fires all 4 alerts (heartbeat, unknown inventory, NEEDS_REVIEW agg, overdue round #7)
  failSend = false;
  await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds: overdueRounds, nowSec: t0 + 60, obsSec: 43200 });
  assert.equal(sent.length, 4);
  assert.ok(sent.every((m) => m.chatId === '999888777'));
  assert.ok(sent.some((m) => m.text.includes('心跳超时')));
  assert.ok(sent.some((m) => m.text.includes('库存未知')));
  assert.ok(sent.some((m) => m.text.includes('ord_rev_1') && m.text.includes('job_rev_1')));
  assert.ok(sent.some((m) => m.text.includes('第 7 轮') || m.text.includes('轮次 #7') || m.text.includes('7')));

  // 3) Within 30-min rate limit -> 0 duplicate messages!
  await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds: overdueRounds, nowSec: t0 + 60 + 600, obsSec: 43200 });
  assert.equal(sent.length, 4, 'rate limit must suppress repeat alerts within 30 minutes');

  // 4) After 30 minutes -> heartbeat/unknown/review re-alert, while overdue round #7 stays per-round deduplicated!
  await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds: overdueRounds, nowSec: t0 + 60 + ADMIN_ALERT_RATE_LIMIT_SEC + 10, obsSec: 43200 });
  const countAfterRateLimit = sent.length;
  assert.ok(countAfterRateLimit > 4, 'sustained alerts should re-notify after 30-min cooldown');

  // 5) Recover heartbeat + inventory (still low A9 first -> fires inventory low, recovers unknown), then full recovery -> recovery notices!
  const tRec1 = t0 + 60 + ADMIN_ALERT_RATE_LIMIT_SEC + 60;
  await db.prepare('UPDATE runner_heartbeats SET last_seen_at = ?, meta_json = ? WHERE runner_id = ?').bind(
    tRec1 - 10,
    JSON.stringify({ status: 'ok', inventory: { presale: { ok: false, gramAvailableNano: '2000000000', a9AvailableRaw: '1000000000000', reason: 'A9_LOW' } } }),
    'd_alert',
  ).run();
  await db.prepare("UPDATE presale_orders SET status = 'COMPLETED' WHERE order_id = 'ord_rev_1'").run();
  await db.prepare("UPDATE quest_card_promo_jobs SET status = 'COMPLETED' WHERE job_id = 'job_rev_1'").run();

  const beforeRec1 = sent.length;
  await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds: [{ roundId: 7, round: { status: 2, stakeCloseAt: t0 - 50_000 } }], nowSec: tRec1, obsSec: 43200 });
  const recMsgs = sent.slice(beforeRec1).map((m) => m.text);
  assert.ok(recMsgs.some((t) => t.includes('心跳已恢复')), 'must send heartbeat recovery notice');
  assert.ok(recMsgs.some((t) => t.includes('库存探测已恢复')), 'must send unknown-inventory recovery notice');
  assert.ok(recMsgs.some((t) => t.includes('低于低水位')), 'must fire low-inventory alert');
  assert.ok(recMsgs.some((t) => t.includes('恢复') && t.includes('NEEDS_REVIEW')), 'must send NEEDS_REVIEW recovery notice');

  // Recover inventory to healthy -> sends inventory recovery notice
  const tRec2 = tRec1 + 60;
  await db.prepare('UPDATE runner_heartbeats SET last_seen_at = ?, meta_json = ? WHERE runner_id = ?').bind(
    tRec2 - 5,
    JSON.stringify({ status: 'ok', inventory: { presale: { ok: true, gramAvailableNano: '5000000000', a9AvailableRaw: '10000000000000' } } }),
    'd_alert',
  ).run();
  const beforeRec2 = sent.length;
  await runAdminAlertSentinel({ db, env, broadcaster, syncedRounds: [], nowSec: tRec2, obsSec: 43200 });
  assert.ok(sent.slice(beforeRec2).some((m) => m.text.includes('库存已恢复')), 'must send inventory recovery notice');
});

// =============================================================================
// ⑥ 验收阻塞项全覆盖回归测试（空库履约 / 存量迁移与历史查单 / 并发防超发 / 待绑定认领 / 告警限频）
// =============================================================================
test('mainnet inventory alerts fire before the daemon hard floor and recover', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const nowSec = 1800000000;
  const messages = [];
  const broadcaster = { sendAdminAlert: async ({ text }) => { messages.push(text); return { sent: true }; } };
  const snapshot = (gram, a9) => JSON.stringify({ status: 'ok', inventory: { presale: {
    ok: true, gramAvailableNano: gram, a9AvailableRaw: a9,
  } } });
  await db.prepare(`INSERT INTO runner_heartbeats (runner_id, role, network, last_seen_at, meta_json)
    VALUES ('mainnet-alert', 'payout_daemon', 'mainnet', ?, ?)`)
    .bind(nowSec, snapshot('1500000000', '1500000000000000')).run();
  const env = { A9_NETWORK: 'mainnet', A9_ADMIN_ALERT_TG_ID: '123',
    A9_HOT_WALLET_MIN_GRAM_NANO: '100000000', A9_PRESALE_MIN_A9_RAW: '2500000000000' };
  const low = await runAdminAlertSentinel({ db, env, broadcaster, nowSec });
  assert.ok(low.results.some(r => r.alertKey === 'presale_hot_wallet_inventory' && r.action === 'fired'));
  assert.ok(messages.some(text => text.includes('2000000000') && text.includes('2000000000000000')));
  await db.prepare('UPDATE runner_heartbeats SET last_seen_at = ?, meta_json = ? WHERE runner_id = ?')
    .bind(nowSec + 60, snapshot('3000000000', '3000000000000000'), 'mainnet-alert').run();
  const recovered = await runAdminAlertSentinel({ db, env, broadcaster, nowSec: nowSec + 60 });
  assert.ok(recovered.results.some(r => r.alertKey === 'presale_hot_wallet_inventory' && r.action === 'recovered'));
});

test('⑥ Acceptance blocker regressions: schema.sql trigger, 0024→0025 legacy referral backfill + retired-wallet read, concurrent captain/stake caps, wallet delivery, & alert rate-limit', async () => {
  const nowSec = 1_780_500_000;

  // --- Blocker 1: schema.sql fresh DB actually triggers & fulfills CHEST_REFERRAL job on COMPLETED ---
  const dbSchema = createSqliteD1(FRESH_SCHEMA);
  const idSchema = new D1IdentityStore({ db: dbSchema });
  await idSchema.bindVerifiedWallet('9001', W_BUYER, nowSec);
  await idSchema.bindVerifiedWallet('9002', W_REF, nowSec);
  const qceSchema = new D1QuestCardEngine({ db: dbSchema });
  const presaleSchema = new D1PresaleStore({
    db: dbSchema,
    hotWalletAddress: HOT,
    open: true,
    identityStore: idSchema,
    questCardEngine: qceSchema,
  });
  const ordSchema = await presaleSchema.createOrderIntent(W_BUYER, null, nowSec + 1, {
    skuId: 'chest_silver',
    tgUserId: '9001',
    referrerId: '9002',
  });
  await dbSchema.prepare("UPDATE presale_orders SET status = 'COMPLETED', updated_at = ? WHERE order_id = ?").bind(nowSec + 2, ordSchema.orderId).run();
  const schemaJob = await qceSchema.getPromoJob('CHEST_REFERRAL', ordSchema.orderId);
  assert.equal(schemaJob?.status, 'PENDING', 'schema.sql DB must enqueue referral job via trigger');
  const schemaProc = await qceSchema.processPendingPromoJobs({ nowSec: nowSec + 3, identityStore: idSchema });
  assert.equal(schemaProc.completed, 1);
  assert.equal((await qceSchema.listUserCards(W_REF, { status: 'OWNED', tier: 'T2' })).cards.length, 1);

  // --- Blocker 2: 0024 COMPLETED order + PENDING presale_referral_credits backfilled on 0025 + read-only promo balance does not 503 ---
  const dbLeg = createSqliteD1(MIGRATIONS.slice(0, 24));
  await dbLeg.batch([
    dbLeg.prepare(
      `INSERT INTO presale_orders (order_id, wallet_address, wallet_key, ton_nano, a9_amount_raw, memo, status, expires_at, refund_ton_nano, sku_id, referrer_id, created_at, updated_at)
       VALUES ('ord_pre25_1', ?, ?, '4990000000', '10000000000000', 'buy:ord_pre25_1', 'COMPLETED', ?, '0', 'chest_silver', '9102', ?, ?)`,
    ).bind(W_BUYER, W_BUYER, nowSec + 1800, nowSec - 100, nowSec - 50),
    dbLeg.prepare(
      `INSERT INTO presale_referral_credits (order_id, referrer, amount_raw, status, created_at, updated_at)
       VALUES ('ord_pre25_1', '9102', '600000000000', 'PENDING', ?, ?)`,
    ).bind(nowSec - 50, nowSec - 50),
  ]);
  dbLeg.exec(MIG_0025_SQL);
  // Exercise the same post-backfill schema that this runtime requires.
  const migrationBase = new URL('./helpers/test-env.mjs', import.meta.url);
  for (const migration of MIGRATIONS.slice(25)) {
    dbLeg.exec(fs.readFileSync(new URL(migration, migrationBase), 'utf8'));
  }
  const legJob = await dbLeg.prepare("SELECT status, recipient_user_id FROM quest_card_promo_jobs WHERE channel = 'CHEST_REFERRAL' AND source_ref = 'ord_pre25_1'").first();
  assert.equal(legJob?.status, 'PENDING');
  assert.equal(legJob?.recipient_user_id, '9102');
  const legCredit = await dbLeg.prepare("SELECT status FROM presale_referral_credits WHERE order_id = 'ord_pre25_1'").first();
  assert.equal(legCredit?.status, 'MIGRATED_TO_QUEST_CARDS');
  const qceLeg = new D1QuestCardEngine({ db: dbLeg });
  const legIdentity = new D1IdentityStore({ db: dbLeg });
  await legIdentity.bindVerifiedWallet('9102', W_REF, nowSec + 4);
  const legProc = await qceLeg.processPendingPromoJobs({ nowSec: nowSec + 5, identityStore: legIdentity });
  assert.equal(legProc.completed, 1);
  assert.equal((await qceLeg.listUserCards(W_REF, { status: 'OWNED', tier: 'T2' })).cards.length, 1);

  // Without A9_PROMO_HOT_WALLET_ADDRESS, GET /api/promo/balance/:wallet must NOT return 503 PROMO_DISABLED
  const respNoPromoHot = await workerEntry.fetch(
    new Request(`https://api.example.test/api/promo/balance/${encodeURIComponent(W_BUYER)}`, { method: 'GET' }),
    { DB: dbSchema, A9_NETWORK: 'testnet' },
    { waitUntil() {} },
  );
  assert.notEqual(respNoPromoHot.status, 503, 'historical read-only promo balance must not 503 after hot wallet retirement');
  assert.equal(respNoPromoHot.status, 401, 'unauthenticated request hits auth (401), proving promoEngine is initialized');

  // --- Blocker 3: Concurrency oversell guards (captain founding + stake referral per-round cap) ---
  const dbRace = createSqliteD1(MIGRATIONS);
  const qceRace = new D1QuestCardEngine({ db: dbRace });
  const chestRace = new D1ChestEngine({ db: dbRace });
  const capRes = await Promise.all([
    chestRace.grantCaptainFoundingBonus({
      teamId: 'team_race_1',
      tgChatId: '-100555666',
      captainUserId: '9201',
      captainWallet: W_USER,
      tgMemberCount: 60,
      teamMemberCount: 5,
      questCardEngine: qceRace,
    }, nowSec),
    chestRace.grantCaptainFoundingBonus({
      teamId: 'team_race_2',
      tgChatId: '-100555666',
      captainUserId: '9201',
      captainWallet: W_USER,
      tgMemberCount: 60,
      teamMemberCount: 5,
      questCardEngine: qceRace,
    }, nowSec),
  ]);
  assert.equal(capRes.filter((r) => r.granted).length, 1);
  const capCards = await qceRace.listUserCards('9201', { status: 'OWNED', tier: 'T2' });
  assert.equal(capCards.cards.length, 3, 'concurrent captain founding must mint strictly 3 T2 cards (not 6)');

  const v17Race = new D1V17RewardEngine({ db: dbRace });
  const W_FEE_1 = '0:' + '55'.repeat(32);
  const W_FEE_2 = '0:' + '66'.repeat(32);
  const stakeRes = await Promise.all([
    v17Race.settleStakeReferral({
      roundId: 8,
      referrerWallet: W_REF,
      refereeWallet: W_FEE_1,
      stakeRaw: String(200_000n * A9_RAW), // 2x T3 = 200 T1-eq
      recipientUserId: '9202',
      questCardEngine: qceRace,
    }, nowSec),
    v17Race.settleStakeReferral({
      roundId: 8,
      referrerWallet: W_REF,
      refereeWallet: W_FEE_2,
      stakeRaw: String(200_000n * A9_RAW), // 2x T3 = 200 T1-eq -> capped to 1x T3 = 100 T1-eq
      recipientUserId: '9202',
      questCardEngine: qceRace,
    }, nowSec),
  ]);
  const totalT3 = (await qceRace.listUserCards(W_REF, { status: 'OWNED', tier: 'T3' })).cards.length;
  assert.equal(totalT3, 3, 'concurrent stake referral must respect 3x T3 eq per-round cap (not 4)');
  assert.equal(stakeRes.reduce((s, r) => s + Number(r.t1Eq || 0), 0), 300);

  // --- Blocker 4: A wallet with no Telegram mapping receives both card rewards immediately ---
  const dbBind = createSqliteD1(MIGRATIONS);
  const qceBind = new D1QuestCardEngine({ db: dbBind });
  const idBind = new D1IdentityStore({ db: dbBind });
  const v17Bind = new D1V17RewardEngine({ db: dbBind });
  const W_UNBOUND = '0:' + '77'.repeat(32);

  const adPending = await v17Bind.drawRoundAirdrop({
    roundId: 9,
    participants: [W_UNBOUND],
    seedHash: 'seed_unbound_9',
    questCardEngine: qceBind,
    identityStore: idBind,
  }, nowSec);
  assert.equal(adPending.status, 'CREDITED');
  assert.equal(adPending.mintedCards.length, 1);

  const srPending = await v17Bind.settleStakeReferral({
    roundId: 9,
    referrerWallet: W_UNBOUND,
    refereeWallet: W_FEE_1,
    stakeRaw: String(10_000n * A9_RAW), // 1x T2
    questCardEngine: qceBind,
    identityStore: idBind,
  }, nowSec);
  assert.equal(srPending.status, 'CREDITED');
  assert.equal(srPending.mintedCards.length, 1);

  const claimed = await qceBind.claimPendingWalletPromoJobs({ userId: W_UNBOUND, walletAddress: W_UNBOUND, nowSec: nowSec + 11 });
  assert.equal(claimed.claimed, 0);
  const vaultCards = await qceBind.listUserCards(W_UNBOUND, { status: 'OWNED' });
  assert.equal(vaultCards.cards.length, 2);
  const adRowAfter = await dbBind.prepare('SELECT status FROM round_jackpot_draws WHERE round_id = 9').first();
  assert.equal(adRowAfter?.status, 'CREDITED');
  const srRowAfter = await dbBind.prepare('SELECT status FROM stake_referral_credits WHERE credit_id = ?').bind(srPending.creditId).first();
  assert.equal(srRowAfter?.status, 'CREDITED');

  // --- Blocker 5: NEEDS_REVIEW 30-min rate limit holds even when new item arrives 60s later ---
  const dbAlert = createSqliteD1(MIGRATIONS);
  const sent5 = [];
  const bc5 = new TelegramBroadcaster({
    enabled: false,
    botToken: '999:ALERT5',
    fetchImpl: async (_url, opts) => {
      sent5.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: sent5.length, chat: { id: Number(sent5.at(-1).chat_id) } } }) };
    },
    logger: { log() {}, error() {} },
  });
  const env5 = { A9_NETWORK: 'testnet', A9_ENVIRONMENT: 'candidate', A9_ADMIN_ALERT_TG_ID: '555444' };
  await dbAlert.prepare(
    `INSERT INTO runner_heartbeats (runner_id, role, network, last_seen_at, meta_json)
     VALUES ('d_ok', 'payout_daemon', 'testnet', ?, ?)`,
  ).bind(nowSec - 10, JSON.stringify({ status: 'ok', inventory: { presale: { ok: true, gramAvailableNano: '5000000000', a9AvailableRaw: '10000000000000' } } })).run();
  await dbAlert.prepare(
    `INSERT INTO quest_card_promo_jobs (job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at)
     VALUES ('j_r1', 'CHEST_REFERRAL', 'ord_r1', '8002', 'chest_bronze', '[]', 'NEEDS_REVIEW', 'UNKNOWN_SKU', ?, ?)`,
  ).bind(nowSec - 5, nowSec - 5).run();

  await runAdminAlertSentinel({ db: dbAlert, env: env5, broadcaster: bc5, nowSec });
  assert.equal(sent5.length, 1);

  // Add a second NEEDS_REVIEW item 60s later -> MUST be suppressed by 30-min rate limit!
  await dbAlert.prepare(
    `INSERT INTO quest_card_promo_jobs (job_id, channel, source_ref, recipient_user_id, sku_id, cards_json, status, error_detail, created_at, updated_at)
     VALUES ('j_r2', 'CHEST_REFERRAL', 'ord_r2', '8002', 'chest_bronze', '[]', 'NEEDS_REVIEW', 'UNKNOWN_SKU', ?, ?)`,
  ).bind(nowSec + 30, nowSec + 30).run();
  await runAdminAlertSentinel({ db: dbAlert, env: env5, broadcaster: bc5, nowSec: nowSec + 60 });
  assert.equal(sent5.length, 1, 'second NEEDS_REVIEW item within 30 min must NOT bypass rate limit');
});

test('Wallet stake referrals use one job per friend and share one round cap', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const cards = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  const base = { roundId: 9, referrerWallet: W_REF, stakeRaw: String(200_000n * A9_RAW), questCardEngine: cards };
  const refs = [W_BUYER, W_USER, '0:' + '77'.repeat(32)];
  const referrals = await Promise.all(refs.map((refereeWallet) =>
    rewards.settleStakeReferral({ ...base, refereeWallet }, 1000)));
  assert.ok(referrals.every((referral) => referral.status === 'CREDITED'));
  const jobs = await cards.listPromoJobs({ channel: 'STAKE_REFERRAL' });
  assert.equal(new Set(jobs.map((job) => job.jobId)).size, 3);
  assert.ok(jobs.every((job) => job.recipientUserId === W_REF && job.status === 'COMPLETED'));
  assert.equal((await cards.claimPendingWalletPromoJobs({ userId: W_REF, walletAddress: W_REF, nowSec: 1003 })).claimed, 0);
  assert.equal((await cards.listUserCards(W_REF)).cards.length, 3);
  const cap = await db.prepare('SELECT used_t1_eq FROM v17_stake_referral_caps WHERE round_id = 9').first();
  assert.equal(cap.used_t1_eq, 300);
  const history = await rewards.getUserStakeReferrals(W_REF);
  assert.equal(history.items.length, 3);
  assert.ok(history.items.every((item) => item.status === 'CREDITED' && item.rewardMode === 'QUEST_CARDS'));
  assert.equal(history.items.reduce((n, item) => n + item.cards.reduce((sum, card) => sum + card.count, 0), 0), 3);
});

test('Wallet delivery consumes the original mall reservation and retries quota-exhausted airdrops', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const cards = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  const mall = new D1PresaleStore({ db, hotWalletAddress: HOT, open: true, questCardEngine: cards });
  await cards.setPromoQuotaCap({ channel: 'CHEST_REFERRAL', tier: 'T2', capCount: 1 }, 1000);
  const order = await mall.createOrderIntent(W_BUYER, null, 1000, {
    skuId: 'chest_silver', tgUserId: W_BUYER, referrerId: W_REF,
  });
  await db.prepare("UPDATE presale_orders SET status = 'COMPLETED' WHERE order_id = ?").bind(order.orderId).run();
  const notices = [];
  const broadcaster = { notifyReferralCardReward: async (notice) => { notices.push(notice); } };
  assert.equal((await cards.processPendingPromoJobs({ nowSec: 1001, broadcaster })).completed, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].order.skuId, 'chest_silver');
  const quota = await cards.getPromoQuota('CHEST_REFERRAL', 'T2');
  assert.equal(quota.reservedCount, 0);
  assert.equal(quota.mintedCount, 1);
  assert.equal((await mall.getOrderReservation(order.orderId)).promoCardStatus, 'MINTED');
  await cards.setPromoQuotaCap({ channel: 'ROUND_AIRDROP', tier: 'T2', capCount: 0 }, 1002);
  await assert.rejects(rewards.drawRoundAirdrop({
    roundId: 10, participants: [W_REF], seedHash: 'seed-10', questCardEngine: cards,
  }, 1002), { code: 'PROMO_CARD_QUOTA_EXHAUSTED' });
  assert.equal((await cards.getPromoJob('ROUND_AIRDROP', 'airdrop:10')).status, 'EXHAUSTED');
  const claim = () => cards.claimPendingWalletPromoJobs({ userId: W_REF, walletAddress: W_REF, nowSec: 1003 });
  assert.equal((await claim()).claimed, 0);
  await cards.setPromoQuotaCap({ channel: 'ROUND_AIRDROP', tier: 'T2', capCount: 1 }, 1004);
  assert.equal((await claim()).claimed, 1);
  assert.equal((await claim()).claimed, 0);
  const { items } = await rewards.listAirdropDraws({ roundId: 10 });
  assert.equal(items[0].status, 'CREDITED');
  assert.equal(items[0].rewardMode, 'QUEST_CARDS');
  assert.deepEqual(items[0].cards.map(({ tier, count }) => [tier, count]), [['T2', 1]]);
});

test('A recovery does not reset the 30-minute interval between alerts of the same type', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const sent = [];
  const cfg = {
    db,
    env: { A9_ADMIN_ALERT_TG_ID: '9404' },
    broadcaster: { sendAdminAlert: async ({ text }) => { sent.push(text); return { sent: true }; } },
  };
  await db.prepare(`INSERT INTO presale_orders (order_id, wallet_address, ton_nano, a9_amount_raw, memo, status, created_at, updated_at)
    VALUES ('review-recurrence', ?, '1', '1', 'review-recurrence', 'NEEDS_REVIEW', 1000, 1000)`).bind(W_BUYER).run();
  const setStatus = (status) => db.prepare("UPDATE presale_orders SET status = ? WHERE order_id = 'review-recurrence'").bind(status).run();
  await runAdminAlertSentinel({ ...cfg, nowSec: 1000 });
  await setStatus('COMPLETED');
  await runAdminAlertSentinel({ ...cfg, nowSec: 1060 });
  await setStatus('NEEDS_REVIEW');
  await runAdminAlertSentinel({ ...cfg, nowSec: 1120 });
  assert.equal(sent.filter((text) => text.includes('存在待人工复核')).length, 1);
  assert.equal(sent.filter((text) => text.includes('队列已全部清零')).length, 1);
  await runAdminAlertSentinel({ ...cfg, nowSec: 1000 + ADMIN_ALERT_RATE_LIMIT_SEC });
  assert.equal(sent.filter((text) => text.includes('存在待人工复核')).length, 2);
});
