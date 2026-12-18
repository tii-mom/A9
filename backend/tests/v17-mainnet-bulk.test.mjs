// Local receipts and D1-compatible SQLite. Cross both the 100-transaction
// history page and two 64-wallet groups, leaving one wallet in the last group.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMainnetRound } from './helpers/mainnet-settlement.mjs';
import { previewMainnetRewards, settleMainnetRewards } from '../src/v17-mainnet-settlement.mjs';

const size = 129;
const stakeRaw = '10000000000000';
const award = [{ tier:'T2', count:1, tradable:true, fusable:true }];
const rows = async (db, sql) => (await db.prepare(sql).all()).results;

async function expectedAllocations(db, distinct) {
  const bindings = await rows(db, 'SELECT subject_key, referrer_id FROM referrals ORDER BY subject_key');
  assert.equal(bindings.length, size);
  assert.equal(new Set(bindings.map(b => b.referrer_id)).size, distinct ? size : 1);
  // A T3 stake earns one T2 card. A single inviter may receive at most
  // 300 T1 equivalents, or 30 T2 cards, in canonical referee order.
  return bindings.map(({subject_key:referee, referrer_id:recipient}, i) => {
    const truncated = !distinct && i >= 30;
    return { sourceRef:'stake_ref:1:' + referee, recipient, referee, stakeRaw, cards:truncated ? [] : award, truncated };
  });
}

async function verifyLedger(db, expected, distinct) {
  const deliveries = await rows(db, `SELECT r.credit_id, r.referrer_wallet, r.referee_wallet, r.referee_reward_raw,
      r.commission_raw, r.status, j.recipient_user_id, j.status AS job_status, j.cards_json,
      c.card_id, c.owner_wallet_key, c.owner_user_id, c.tier, c.face_value_raw, c.status AS card_status
    FROM stake_referral_credits r
    LEFT JOIN quest_card_promo_jobs j ON j.channel='STAKE_REFERRAL' AND j.source_ref=r.credit_id
    LEFT JOIN quest_cards c ON c.source_kind='STAKE_REFERRAL' AND c.source_ref=r.credit_id
    WHERE r.round_id=1 ORDER BY r.referee_wallet`);
  assert.equal(deliveries.length, size);
  const ids = new Set();
  for (const [i, entry] of deliveries.entries()) {
    const {sourceRef, recipient, referee, cards} = expected[i];
    assert.deepEqual([entry.credit_id, entry.referrer_wallet, entry.referee_wallet, entry.referee_reward_raw,
      entry.commission_raw, entry.status, entry.recipient_user_id, entry.job_status, JSON.parse(entry.cards_json)],
    [sourceRef, recipient, referee, stakeRaw, '0', 'CREDITED', recipient, 'COMPLETED', cards]);
    if (!cards.length) {
      assert.equal(entry.card_id, null);
      continue;
    }
    assert.ok(entry.card_id);
    ids.add(entry.card_id);
    assert.deepEqual([entry.owner_wallet_key, entry.owner_user_id, entry.tier, entry.face_value_raw, entry.card_status],
      [recipient, recipient, 'T2', '1000000000000', 'OWNED']);
  }
  const count = distinct ? size : 30;
  assert.equal(ids.size, count);
  const caps = await rows(db, 'SELECT referrer_key, used_t1_eq FROM v17_stake_referral_caps WHERE round_id=1');
  assert.equal(caps.length, distinct ? size : 1);
  assert.deepEqual(new Map(caps.map(row => [row.referrer_key, row.used_t1_eq])),
    new Map(expected.map(item => ['wallet:' + item.recipient, distinct ? 10 : 300])));
  const totals = await db.prepare(`SELECT
    (SELECT count(*) FROM quest_card_promo_jobs WHERE channel='STAKE_REFERRAL') jobs,
    (SELECT count(*) FROM quest_cards WHERE source_kind='STAKE_REFERRAL') cards,
    (SELECT minted_count FROM quest_card_promo_quotas WHERE channel='STAKE_REFERRAL' AND tier='T2') quota,
    (SELECT minted_count FROM quest_card_batch_caps WHERE batch_id='batch_1' AND pool_key='T2_TRADABLE') supply,
    (SELECT count(*) FROM quest_card_events WHERE event_type='MAINNET_CARD_SETTLED') receipts`).first();
  assert.deepEqual(totals, { jobs:size, cards:count, quota:count, supply:count, receipts:1 });
  return deliveries;
}

for (const distinctReferrers of [false, true]) {
  const label = distinctReferrers ? '129 independent inviters' : 'one capped inviter';
  test('129 referrals with ' + label + ' match preview, physical cards, counters and replay', async () => {
    const f = await makeMainnetRound(size, 'stake-referral', { distinctReferrers });
    const { db } = f;
    const before = db.dump();
    const plan = await previewMainnetRewards(f);
    assert.equal(db.dump(), before);
    const expected = await expectedAllocations(db, distinctReferrers);
    assert.deepEqual(plan.allocations, expected);
    f.expectedEvidenceHash = plan.evidenceHash;
    let original;
    for (const duplicate of [false, true]) {
      const result = await settleMainnetRewards(f);
      assert.equal(result.evidenceHash, plan.evidenceHash);
      assert.equal(result.duplicate, duplicate);
      assert.equal(result.creditedCount, duplicate ? 0 : size);
      assert.equal(result.cardCount, distinctReferrers ? size : 30);
      const delivered = await verifyLedger(db, expected, distinctReferrers);
      if (duplicate) assert.deepEqual(delivered, original);
      original = delivered;
    }
    const audits = await rows(db, 'SELECT detail_json FROM admin_audit_logs ORDER BY id');
    assert.deepEqual(audits.map(a => JSON.parse(a.detail_json).decision), ['credited', 'duplicate']);
    assert.ok(audits.every(a => JSON.parse(a.detail_json).payloadSha256 === plan.evidenceHash));
  });
}

test('a final audit failure rolls back all 129 deliveries and a retry delivers exactly once', async () => {
  const f = await makeMainnetRound(size, 'stake-referral', { distinctReferrers:true });
  const { db } = f;
  f.expectedEvidenceHash = (await previewMainnetRewards(f)).evidenceHash;
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON admin_audit_logs BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");
  const before = db.dump();
  await assert.rejects(settleMainnetRewards(f), /audit unavailable/);
  assert.equal(db.dump(), before);
  db.exec('DROP TRIGGER reject_audit');
  assert.equal((await settleMainnetRewards(f)).creditedCount, size);
  await verifyLedger(db, await expectedAllocations(db, true), true);
});

test('silently skipping the last card rolls back the earlier groups before commit', async () => {
  const f = await makeMainnetRound(size, 'stake-referral', { distinctReferrers:true });
  const { db } = f;
  f.expectedEvidenceHash = (await previewMainnetRewards(f)).evidenceHash;
  // RAISE(IGNORE) skips a row without failing its INSERT. Detecting a
  // short delivery during the post-commit read would already be too late.
  db.exec(`CREATE TRIGGER skip_last BEFORE INSERT ON quest_cards
    WHEN NEW.source_kind='STAKE_REFERRAL'
      AND NEW.source_ref=(SELECT 'stake_ref:1:' || max(subject_key) FROM referrals)
    BEGIN SELECT RAISE(IGNORE); END;`);
  const before = db.dump();
  await assert.rejects(settleMainnetRewards(f), /NOT NULL constraint failed: quest_card_events\.event_type/);
  assert.equal(db.dump(), before);
});
