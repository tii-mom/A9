import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMainnetRound as fixture } from './helpers/mainnet-settlement.mjs';
import { previewMainnetRewards, settleMainnetRewards } from '../src/v17-mainnet-settlement.mjs';
import { sha256HexAsync } from '../src/v17-finality-verifier.mjs';

function trace(f, fail = false) {
  const metrics = { peak:0, active:0, reads:0, groups:0, selects:0, batches:[] };
  const fetch = f.client.fetchUserTicket.bind(f.client);
  f.client.fetchUserTicket = async (...args) => {
    const n = metrics.reads++;
    if (metrics.active++ === 0) metrics.groups++;
    metrics.peak = Math.max(metrics.peak, metrics.active);
    try {
      // The first request finishes last, including when two reads fail.
      if (n % 4 === 0) await new Promise(resolve => setImmediate(resolve));
      if (fail && n < 2) throw Error('failure-' + n);
      return await fetch(...args);
    } finally {
      metrics.active--;
    }
  };
  const prepare = f.db.prepare.bind(f.db), batch = f.db.batch.bind(f.db);
  f.db.prepare = sql => {
    if (/^\s*SELECT\b/i.test(sql)) metrics.selects++;
    return prepare(sql);
  };
  f.db.batch = async statements => {
    if (statements.every(s => /^\s*SELECT\b/i.test(s._sql))) {
      assert.equal(statements.length, 2);
      metrics.batches.push(statements.map(s => s._args().length));
    }
    return batch(statements);
  };
  return metrics;
}

// Captured from c98e683 using the same deterministic fixture.
const baseline = {
  'stake-referral': [
    '0x12396be1d87d894db3b07d85488143f16b8c368e2cc413124a4320e80711426b',
    '0x5fa26405d43a1fd1e36e3e4d0f0202b7826a78993902b144b9881f49fff55d56',
    '0x1579d264ef442bbfb30417d8e8291d99f14bea8449678fa60f72bf215367716c',
  ],
  airdrop: [
    '0x3b8a952306b6e1ace07278e3b618d8953725be8b5114066c315661e0bc1bcb39',
    '0xf8d578f234758aa3d45f97672e24fe2f9620593be47983b6306539925858945a',
    '0x3ab4bfa96142348882b78c03b2e03594bf29ea6b1dc9d55bb1d9ab00f25292bb',
  ],
};

for (const action of Object.keys(baseline)) {
  for (const [index, count] of [1,10,50].entries()) {
    test(action + ' preserves prior evidence under bounded out-of-order reads for ' + count + ' participants', async () => {
      const f = await fixture(count, action), m = trace(f);
      const plan = await previewMainnetRewards(f);
      // Preserve the full pre-timing allocation and receipt baseline. The
      // only new evidence is the digest of bindings and controller times.
      const {evidenceHash, referralHash, ...original} = plan;
      assert.equal(await sha256HexAsync(original), baseline[action][index]);
      if (action === 'stake-referral') {
        assert.match(referralHash, /^0x[a-f0-9]{64}$/);
        assert.equal(evidenceHash, await sha256HexAsync({...original,referralHash}));
      } else assert.equal(evidenceHash, baseline[action][index]);
      assert.equal(m.peak, Math.min(count, 4));
      assert.equal(m.groups, Math.ceil(count / 4));
      assert.equal(m.reads, count);
      // The fixture now reads real D1 bindings instead of a constant resolver.
      assert.equal(m.selects, action === 'stake-referral' ? 2 : 1);
      f.expectedEvidenceHash = plan.evidenceHash;
      m.selects = 0;
      const first = await settleMainnetRewards(f);
      const referral = action === 'stake-referral';
      assert.equal(first.cardCount, referral ? Math.min(30,count) : 1);
      assert.equal(first.creditedCount, referral ? count : 1);
      assert.equal(m.selects, referral ? 8 : 6);
      m.selects = 0;
      const repeat = await settleMainnetRewards(f);
      assert.equal(repeat.cardCount, first.cardCount);
      assert.equal(repeat.creditedCount, 0);
      assert.equal(m.selects, referral ? 12 : 9);
      assert.equal(m.reads, 3 * count);
    });
  }
}

test('drain failed reads, preserve first error in wallet order, issue no subsequent requests or writes', async () => {
  const f = await fixture(10);
  f.expectedEvidenceHash = (await previewMainnetRewards(f)).evidenceHash;
  const before = f.db.dump(), m = trace(f, true);
  await assert.rejects(settleMainnetRewards(f), /failure-0/);
  assert.equal(m.reads, 4);
  assert.equal(m.active, 0);
  assert.equal(f.db.dump(), before);
});

test('check both sides of the delivery batch boundary including a redirected card in the last group', async () => {
  const f = await fixture(65);
  await f.db.prepare('UPDATE referrals SET referrer_id=? WHERE subject_key=?').bind('0:' + '3e7'.padStart(64,'0'),f.user).run();
  const plan = await previewMainnetRewards(f);
  f.expectedEvidenceHash = plan.evidenceHash;
  const m = trace(f);
  const first = await settleMainnetRewards(f);
  assert.equal(first.cardCount, 31);
  assert.deepEqual(m.batches, [[65,65],[2,2]]);
  const change = await f.db.prepare("UPDATE quest_cards SET owner_wallet_key='redirected' WHERE source_ref=?")
    .bind(plan.allocations.at(-1).sourceRef).run();
  assert.equal(change.meta.changes, 1);
  const before = f.db.dump();
  await assert.rejects(settleMainnetRewards(f), { code:'MAINNET_EVIDENCE_CONFLICT' });
  assert.equal(f.db.dump(), before);
});

test('failed final audit rolls back all 50 credits, quotas, supply, evidence and delivery jobs', async () => {
  const f = await fixture(50);
  f.expectedEvidenceHash = (await previewMainnetRewards(f)).evidenceHash;
  f.db.exec("CREATE TRIGGER reject_all BEFORE INSERT ON admin_audit_logs BEGIN SELECT RAISE(ABORT,'no audit'); END;");
  const before = f.db.dump();
  await assert.rejects(settleMainnetRewards(f), /no audit/);
  assert.equal(f.db.dump(), before);
});

test('batch review rejects wrong source, substituted IDs, changed permissions, missing jobs and extra cards', async () => {
  for (const sql of [
    "UPDATE quest_cards SET source_ref='other' WHERE status='OWNED'",
    "UPDATE quest_cards SET card_id='qc_changed' WHERE card_id=(SELECT min(card_id) FROM quest_cards WHERE status='OWNED')",
    "UPDATE quest_cards SET fusable=0 WHERE status='OWNED'",
    "DELETE FROM quest_card_promo_jobs WHERE channel='STAKE_REFERRAL'",
    `INSERT INTO quest_cards
       (card_id,owner_user_id,owner_wallet_key,tier,face_value_raw,tradable,fusable,source_kind,source_ref,status,created_at,updated_at)
       SELECT 'qc_extra',owner_user_id,owner_wallet_key,tier,face_value_raw,tradable,fusable,source_kind,source_ref,status,created_at,updated_at
       FROM quest_cards WHERE status='OWNED' LIMIT 1`,
  ]) {
    const f = await fixture(2);
    f.expectedEvidenceHash = (await previewMainnetRewards(f)).evidenceHash;
    await settleMainnetRewards(f);
    f.db.exec(sql);
    const before = f.db.dump();
    await assert.rejects(settleMainnetRewards(f), { code:'MAINNET_EVIDENCE_CONFLICT' });
    assert.equal(f.db.dump(), before);
  }
});
