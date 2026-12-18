import test from 'node:test';
import assert from 'node:assert/strict';
import { addressAliases } from '../src/ton-address.mjs';
import { D1V17RewardEngine } from '../src/v17-rewards.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';

const wallet = digit => '0:' + digit.repeat(64);
const referrer = wallet('1');
const other = wallet('2');
const raw = n => String(BigInt(n) * 1000000000n);

for (const [label, schema] of [['fresh', FRESH_SCHEMA], ['migrations', MIGRATIONS]]) {
  test(label + ' referral replay reports the original capped card receipt without another issuance', async () => {
    const db = createSqliteD1(schema);
    const questCardEngine = new D1QuestCardEngine({ db });
    const rewards = new D1V17RewardEngine({ db });
    const settle = (refereeWallet, at) => rewards.settleStakeReferral({
      roundId: 9, referrerWallet: referrer, refereeWallet, stakeRaw: raw(200000), questCardEngine,
    }, at);
    await settle(wallet('3'), 1000);
    const first = await settle(wallet('4'), 1001);
    assert.equal(first.t1Eq, 100);
    assert.equal(first.truncated, true);
    const capped = await settle(wallet('5'), 1002);
    assert.deepEqual(capped.cards, []);
    db.exec('PRAGMA query_only=ON');
    for (const [recipient, initial] of [[wallet('4'), first], [wallet('5'), capped]]) {
      const repeat = await settle(recipient, 2000);
      assert.equal(repeat.duplicate, true);
      assert.equal(repeat.createdAt, initial.createdAt);
      assert.deepEqual(repeat.cards, initial.cards);
      assert.equal(repeat.truncated, true);
      assert.equal(repeat.t1Eq, initial.t1Eq);
      assert.deepEqual(repeat.mintedCards, []);
    }
    const quota = await db.prepare('SELECT used_t1_eq FROM v17_stake_referral_caps').first();
    assert.equal(quota.used_t1_eq, 300);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_cards').first()).n, 3);
  });

  test(label + ' airdrop replay returns the committed award even when the retry requests another tier', async () => {
    const db = createSqliteD1(schema);
    const questCardEngine = new D1QuestCardEngine({ db });
    const rewards = new D1V17RewardEngine({ db });
    const draw = (isJackpot, at) => rewards.drawRoundAirdrop({
      roundId: 9, participants: [referrer, other], seedHash: 'fixture', isJackpot, questCardEngine,
    }, at);
    const first = await draw(false, 1000);
    assert.equal(first.cards[0].tier, 'T2');
    db.exec('PRAGMA query_only=ON');
    const repeat = await draw(true, 2000);
    assert.equal(repeat.duplicate, true);
    assert.equal(repeat.winnerWallet, first.winnerWallet);
    assert.equal(repeat.createdAt, first.createdAt);
    assert.deepEqual(repeat.cards, first.cards);
    assert.equal(repeat.airdropTier, 'normal');
    assert.deepEqual(repeat.mintedCards, []);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_cards').first()).n, 1);
  });
}

test('competing retries report a single issuance and the same original receipt', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const questCardEngine = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  // Pause the first caller at issuance so another worker can complete the same record.
  const first = async (method, payload) => {
    let completed;
    const competing = {
      async issuePromoCards(...args) {
        completed = await rewards[method]({ ...payload, questCardEngine }, 1010);
        return questCardEngine.issuePromoCards(...args);
      },
    };
    const concurrent = await rewards[method]({ ...payload, questCardEngine: competing }, 1000);
    assert.equal(completed.duplicate, false);
    assert.equal(completed.mintedCards.length, 1);
    assert.equal(concurrent.duplicate, true);
    assert.deepEqual(concurrent.mintedCards, []);
    assert.deepEqual(concurrent.cards, completed.cards);
  };
  await first('settleStakeReferral', { roundId: 9, referrerWallet: referrer, refereeWallet: other, stakeRaw: raw(10000) });
  await first('drawRoundAirdrop', { roundId: 9, participants: [other], seedHash: 'one', isJackpot: true });
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_cards').first()).n, 2);
});

test('competing below-threshold referrals share one zero-card receipt and timestamp', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const questCardEngine = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  const settle = at => rewards.settleStakeReferral({
    roundId: 9, referrerWallet: referrer, refereeWallet: other, stakeRaw: raw(999), questCardEngine,
  }, at);
  const receipts = await Promise.all([settle(1000), settle(1010)]);
  assert.equal(receipts.filter(r => r.duplicate).length, 1);
  assert.equal(receipts[0].createdAt, receipts[1].createdAt);
  for (const receipt of receipts) {
    assert.deepEqual(receipt.cards, []);
    assert.equal(receipt.truncated, false);
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_card_promo_jobs').first()).n, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_cards').first()).n, 0);
});

test('a conflicting recipient or malformed award requires reconciliation, never another mint', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const questCardEngine = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  const draw = () => rewards.drawRoundAirdrop({ roundId: 9, participants: [other], seedHash: 'one', questCardEngine }, 1000);
  await draw();
  for (const change of [
    "recipient_user_id='unrelated'", "status='EXHAUSTED'", "cards_json='[]'", "cards_json='{}'",
    "cards_json='[{\"tier\":\"T2\",\"count\":1.5,\"tradable\":true,\"fusable\":true}]'",
  ]) {
    db.exec('SAVEPOINT mismatch');
    db.exec('UPDATE quest_card_promo_jobs SET ' + change);
    await assert.rejects(draw(), { code: 'REWARD_RECEIPT_CONFLICT' });
    db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_cards').first()).n, 1);
});

function referralFixture(schema = FRESH_SCHEMA) {
  const db = createSqliteD1(schema);
  const questCardEngine = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  const settle = (refereeWallet, amount, extra = {}) => rewards.settleStakeReferral({
    roundId: 9, referrerWallet: referrer, refereeWallet, stakeRaw: raw(amount), questCardEngine, ...extra,
  }, 1000);
  return { db, settle };
}

test('referral receipts must match actual source tiers even after resale and fusion', async () => {
  const { db, settle } = referralFixture();
  const original = await settle(other, 10000);
  assert.deepEqual(original.cards.map(c => [c.tier, c.count]), [['T2', 1]]);
  await db.prepare("UPDATE quest_cards SET owner_user_id=?, owner_wallet_key=?, status='FUSED_BURNED'")
    .bind(wallet('6'), wallet('6')).run();
  assert.deepEqual((await settle(other, 10000)).cards, original.cards);
  for (const replacement of [[], [{ tier: 'T1', count: 10, tradable: true, fusable: true }]]) {
    await db.prepare('UPDATE quest_card_promo_jobs SET cards_json=?').bind(JSON.stringify(replacement)).run();
    const before = db.dump();
    await assert.rejects(settle(other, 10000), { code: 'REWARD_RECEIPT_CONFLICT' });
    await assert.rejects(settle(wallet('7'), 300000), { code: 'REWARD_RECEIPT_CONFLICT' });
    assert.equal(db.dump(), before);
  }
});

for (const [label, schema] of [['fresh', FRESH_SCHEMA], ['migrations', MIGRATIONS]]) {
  test(label + ' a historical TG referral and a wallet alias share the 300 limit without using current bindings', async () => {
    const { db, settle } = referralFixture(schema);
    await settle(other, 10000, { referrerWallet: addressAliases(referrer)[1] });
    db.exec("UPDATE quest_card_promo_jobs SET recipient_user_id='12345'; UPDATE v17_stake_referral_caps SET referrer_key='tg:12345'");
    const identityStore = { getTelegramUserIdByWallet() { assert.fail('must not use a later binding'); } };
    await assert.rejects(settle(other, 10000, { identityStore }), { code: 'REWARD_RECEIPT_CONFLICT' });
    const next = await settle(wallet('4'), 300000, { identityStore });
    assert.equal(next.t1Eq, 290);
    assert.equal(next.truncated, true);
    assert.equal((await settle(wallet('5'), 10000)).t1Eq, 0);
    const count = await db.prepare('SELECT used_t1_eq FROM v17_stake_referral_caps WHERE referrer_key=?').bind('wallet:' + referrer).first();
    assert.equal(count.used_t1_eq, 300);
  });
}

test('unreconciled historical recipient or counter prevents another grant', async () => {
  for (const change of [
    "UPDATE v17_stake_referral_caps SET used_t1_eq=9",
    "UPDATE quest_card_promo_jobs SET recipient_user_id='12345'; UPDATE v17_stake_referral_caps SET referrer_key='tg:12345', used_t1_eq=20",
    "UPDATE quest_card_promo_jobs SET recipient_user_id='12345'; DELETE FROM v17_stake_referral_caps",
    "DELETE FROM quest_card_promo_jobs",
    "UPDATE stake_referral_credits SET referrer_wallet=''; DELETE FROM v17_stake_referral_caps",
  ]) {
    const { db, settle } = referralFixture();
    await settle(other, 10000);
    db.exec(change);
    const before = db.dump();
    await assert.rejects(settle(wallet('3'), 300000), { code: 'REWARD_RECEIPT_CONFLICT' });
    assert.equal(db.dump(), before);
  }
});

test('airdrop tier must match the physical award even if another valid tier is recorded', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const questCardEngine = new D1QuestCardEngine({ db });
  const rewards = new D1V17RewardEngine({ db });
  const draw = () => rewards.drawRoundAirdrop({ roundId: 9, participants: [other], seedHash: 'one', questCardEngine }, 1000);
  assert.equal((await draw()).airdropTier, 'normal');
  db.exec("UPDATE quest_card_promo_jobs SET cards_json=replace(cards_json,'T2','T3')");
  db.exec('PRAGMA query_only=ON');
  await assert.rejects(draw(), { code: 'REWARD_RECEIPT_CONFLICT' });
});

test('legacy TG credit with mixed-case raw hex still consumes the same wallet cap', async () => {
  const { db, settle } = referralFixture(MIGRATIONS);
  const owner = '0:' + 'ab'.repeat(32);
  await settle(other, 10000, { referrerWallet: owner });
  db.exec("UPDATE quest_card_promo_jobs SET recipient_user_id='12345'; UPDATE v17_stake_referral_caps SET referrer_key='tg:12345'");
  await db.prepare('UPDATE stake_referral_credits SET referrer_wallet=?').bind('0:' + 'aB'.repeat(32)).run();
  const next = await settle(wallet('4'), 300000, { referrerWallet: owner });
  assert.equal(next.t1Eq, 290);
  assert.equal((await settle(wallet('5'), 10000, { referrerWallet: owner })).t1Eq, 0);
});
