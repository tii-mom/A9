import test from 'node:test';
import assert from 'node:assert/strict';
import { QuestCardEngine, FUSION_RECIPES } from '../src/quest-card-engine.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const walletAddress = '0:' + 'ab'.repeat(32);
const userId = 'once-per-round';
for (const backend of ['memory', 'd1']) {
  const make = () => backend === 'memory' ? new QuestCardEngine({ teamWalletAddress: walletAddress })
    : new D1QuestCardEngine({ db: createSqliteD1(FRESH_SCHEMA), teamWalletAddress: walletAddress });
  test(`${backend}: every fusion consumes ten cards and keeps its existing fee`, async () => {
    const engine = make();
    for (const [tier, fee] of [['T1', 5], ['T2', 20], ['T3', 200], ['T4', 1000]]) {
      const cards = [];
      for (let i = 0; i < 10; i++) cards.push(await engine.mintCard({ userId, walletAddress, tier, tradable: true }));
      assert.equal(FUSION_RECIPES[tier].requiredCount, 10);
      assert.equal(FUSION_RECIPES[tier].feeA9Raw, String(BigInt(fee) * 1000000000n));
      const result = await engine.fuseCards({ userId, walletAddress, cardIds: cards.map(c => c.cardId), fusionFeeTxHash: `fee-${tier}` });
      assert.equal(result.burnedCount, 10);
      assert.equal(result.outputCard.tier, FUSION_RECIPES[tier].toTier);
    }
  });
  test(`${backend}: one entry blocks another pending or verified entry, including after exit`, async () => {
    const engine = make();
    const cards = [];
    for (let i = 0; i < 3; i++) cards.push(await engine.mintCard({ userId, walletAddress, tier: 'T1' }, 100));
    const request = { userId, walletAddress, roundId: 7, cardIds: [cards[0].cardId] };
    const first = await engine.createStakeIntent(request, 101);
    await assert.rejects(engine.createStakeIntent({ ...request, cardIds: [cards[1].cardId] }, 102), { code: 'ROUND_ALREADY_PARTICIPATED' });
    await engine.verifyStakeIntent({ intentId: first.intentId, userId, stakeTxHash: 'entry-seven', onchainStakeRaw: first.totalFaceRaw }, 103);
    await assert.rejects(engine.createStakeIntent({ ...request, cardIds: [cards[1].cardId] }, 104), { code: 'ROUND_ALREADY_PARTICIPATED' });
    // A fresh next-round entry may combine the remaining two cards in one submission.
    const next = await engine.createStakeIntent({ ...request, roundId: 8, cardIds: cards.slice(1).map(c => c.cardId) }, 105);
    assert.equal(next.cardCount, 2);
  });
  test(`${backend}: cancellation before payment permits retry; nonzero chain baseline blocks an entry`, async () => {
    const engine = make();
    const card = await engine.mintCard({ userId, walletAddress, tier: 'T2' }, 100);
    const request = { userId, walletAddress, roundId: 9, cardIds: [card.cardId] };
    const first = await engine.createStakeIntent(request, 101);
    await engine.cancelStakeIntent({ intentId: first.intentId, userId }, 102);
    const retry = await engine.createStakeIntent(request, 103);
    assert.notEqual(retry.intentId, first.intentId);
    await engine.cancelStakeIntent({ intentId: retry.intentId, userId }, 104);
    await assert.rejects(engine.createStakeIntent({ ...request, baselineStakeRaw: '100000000000' }, 105), { code: 'ROUND_ALREADY_PARTICIPATED' });
  });
}

test('D1: simultaneous disjoint card submissions reserve exactly one entry atomically', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const a = new D1QuestCardEngine({ db, teamWalletAddress: walletAddress });
  const b = new D1QuestCardEngine({ db, teamWalletAddress: walletAddress });
  const cards = [];
  for (let i = 0; i < 2; i++) cards.push(await a.mintCard({ userId, walletAddress, tier: 'T2' }, 100));
  const results = await Promise.allSettled([a, b].map((engine, i) => engine.createStakeIntent({ userId, walletAddress, roundId: 10, cardIds: [cards[i].cardId] }, 101)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_card_stake_intents WHERE status = 'PENDING'").first()).n, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_cards WHERE status = 'OWNED'").first()).n, 1);
});

test('D1: an existing v2 paid fusion keeps its original fifteen-card snapshot', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: walletAddress });
  const ids = [];
  for (let i = 0; i < 15; i++) ids.push((await engine.mintCard({ userId, walletAddress, tier: 'T2', tradable: true }, 100)).cardId);
  await db.prepare("UPDATE quest_cards SET status = 'LOCKED_FOR_FUSION' WHERE owner_user_id = ?").bind(userId).run();
  await db.prepare(`INSERT INTO quest_card_paid_intents
    (intent_id, user_id, wallet_key, wallet_address, kind, tier, memo, amount_raw, recipient,
     created_at, expires_at, card_ids_json, required_count, recipe_version)
    VALUES ('old-v2-order', ?, ?, ?, 'FUSE', 'T2', 'fuse:T2:old-order', '20000000000', ?, 100, 1000, ?, 15, 'v2')`)
    .bind(userId, walletAddress, walletAddress, walletAddress, JSON.stringify(ids)).run();
  const result = await engine.fuseCards({ userId, walletAddress, cardIds: ids, paymentIntent: {
    intent_id: 'old-v2-order', user_id: userId, required_count: 15, amount_raw: '20000000000', recipient: walletAddress, recipe_version: 'v2',
  } }, 101);
  assert.equal(result.burnedCount, 15);
  assert.equal(result.outputCard.tier, 'T3');
});

test('D1: legacy simultaneous pending entries cannot both prepare a wallet signature', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const engine = new D1QuestCardEngine({ db });
  const card = await engine.mintCard({ userId, walletAddress, tier: 'T1' }, 100);
  const intent = await engine.createStakeIntent({ userId, walletAddress, roundId: 11, cardIds: [card.cardId] }, 101);
  await db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id, round_id, user_id, wallet_key, wallet_address, card_ids_json, card_count, free_card_count,
     highest_tier, total_face_raw, baseline_stake_raw, expires_at, status, created_at, updated_at)
    SELECT 'qsi_legacy_second', round_id, user_id, wallet_key, wallet_address, card_ids_json, card_count,
     free_card_count, highest_tier, total_face_raw, baseline_stake_raw, expires_at, status, created_at, updated_at
    FROM quest_card_stake_intents WHERE intent_id = ?`).bind(intent.intentId).run();
  const results = await Promise.allSettled([intent.intentId, 'qsi_legacy_second'].map(intentId =>
    engine.prepareStakeSigning({ intentId, userId, walletAddress }, 102)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'STAKE_NOT_PREPARABLE');
});
