// All identities, receipts, approvals and card records in this suite are local fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { issueAdminSession } from '../src/admin-session.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { controller, mainnetFixture } from './helpers/mainnet-settlement.mjs';

const master = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')
  .split('[env.production.vars]')[1].split(/^\[/m)[0].match(/^A9_JETTON_MASTER_ADDRESS\s*=\s*"([^"]+)"/m)[1];
const firstAt = 1700000100;
const secondAt = firstAt + 100;
const firstAmount = '10000000000000';
const secondAmount = '1000000000000';
const referral = 'stake-referral';
const pack = fields => serializeBoc(cellFromBits(
  fields.map(([n, width]) => BigInt(n).toString(2).padStart(width, '0')).join(''),
));

async function fixture(t, boundAt) {
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const f = await mainnetFixture();
  assert.equal(f.transactions[1].now, firstAt);
  const { db, user, referrer, questCardEngine, chainReader } = f;
  const socialStore = new D1SocialStore({ db });
  await socialStore.bindReferral(user, referrer, boundAt ?? f.round.settledAt + 1);
  const operators = Object.fromEntries(['review-a', 'review-b', 'execute-c'].map((operatorId, i) =>
    [String(710000000 + i), { operatorId, scope: 'admin:write' }]));
  const env = {
    A9_ENVIRONMENT: 'production', A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17',
    A9_ROUND_CONTROLLER_ADDRESS: controller, A9_JETTON_MASTER_ADDRESS: master,
    A9_V17_CARD_SETTLEMENT: 'reviewed', A9_V17_RELEASE_SHA: 'a'.repeat(40),
    A9_ADMIN_OPERATORS: JSON.stringify(operators),
  };
  const route = createApiRouter({ env, socialStore, identityStore: new D1IdentityStore({ db }),
    questCardEngine, rewardChainReader: chainReader });
  const nowSec = Math.floor(Date.now() / 1000);
  const [a, b, c] = await Promise.all(Object.values(operators).map(o => issueAdminSession(db, { ...o, nowSec })));
  f.post = (action, step, body, admin = c) => route({
    method: 'POST', pathname: '/api/admin/v17/' + action + '/' + step, body,
    headers: { 'x-a9-admin-session': admin.token }, nowSec,
  });
  f.rows = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
  f.approve = async (action, summary) => {
    const body = { roundId: f.roundId, evidenceHash: summary.evidenceHash };
    for (const reviewer of [a, b]) {
      const approval = success(await f.post(action, 'approve', body, reviewer));
      assert.equal(approval.approvalId, summary.approvalId);
      assert.equal(approval.evidenceHash, body.evidenceHash);
    }
    return body;
  };
  return f;
}

function success(response) {
  assert.equal(response.status, 200, response.body.error?.code);
  return response.body.data;
}

async function preview(f, action, cardCounts) {
  const summary = success(await f.post(action, 'preview', { roundId: f.roundId }));
  assert.equal(summary.action, action);
  assert.equal(summary.roundId, f.roundId);
  assert.match(summary.evidenceHash, /^0x[0-9a-f]{64}$/);
  assert.match(summary.approvalId, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(summary.cardCounts, cardCounts);
  assert.equal(summary.allocationCount, Number(Object.keys(cardCounts).length > 0));
  return summary;
}

for (const [label, boundAt, applies] of [
  ['before receipt', firstAt - 1, true],
  ['same second as receipt', firstAt, true],
  ['one second after receipt', firstAt + 1, false],
  ['after successful settlement', null, false],
]) {
  test('mainnet referral binding ' + label, async t => {
    const f = await fixture(t, boundAt);
    await checkDelivery(f, applies ? firstAmount : null, applies ? { T2: 1 } : {});
  });
}

// The first verified card is a T3 for 10,000 A9. The second is a T2 for 1,000.
// Keep independent approval, deposit and ticket times so an intent timestamp
// cannot stand in for the controller's actual deposit timestamp.
async function addSecond(f, { exit = false } = {}) {
  const { user, db, round, client, transactions, questCardEngine } = f;
  const who = { userId: user, walletAddress: user };
  const card = await questCardEngine.mintCard({ ...who, tier: 'T2' }, firstAt - 1);
  await db.prepare("UPDATE quest_cards SET status='CONSUMED',locked_round_id=1 WHERE card_id=?").bind(card.cardId).run();
  const id = 'qsi_000000000124', receipt = 'ac'.repeat(32);
  await db.prepare("INSERT INTO quest_card_stake_intents (intent_id,round_id,user_id,wallet_key,wallet_address," +
    "card_ids_json,card_count,highest_tier,total_face_raw,stake_tx_hash,card_verified,status,signing_prepared_at,created_at,updated_at)" +
    " VALUES (?,1,?,?,?,?,1,'T2',?,?,1,'VERIFIED',?,?,?)")
    .bind(id, user, user, user, JSON.stringify([card.cardId]), secondAmount, receipt,
      firstAt + 30, firstAt + 20, secondAt + 10).run();
  await db.prepare("INSERT INTO quest_card_used_tx_hashes VALUES (?,'STAKE_VERIFY',?,?)")
    .bind(receipt, id, secondAt + 10).run();

  const address = [[2, 2], [0, 1], [0, 8], ['0x' + user.slice(2), 256]];
  const [settlement, original] = transactions;
  const second = structuredClone(original);
  Object.assign(second, { hash: 'de'.repeat(32), lt: '1500', now: secondAt });
  second.in_msg.message_content.body = await pack([[0x7362d09c, 32], [0x124, 64], [5, 4], [secondAmount, 40], ...address]);
  second.out_msgs[0].message_content.body = await pack([[0x52540103, 32], [1, 32], ...address, [secondAmount, 128], [1, 1]]);
  if (exit) {
    const earlyExit = structuredClone(original);
    Object.assign(earlyExit, { hash: 'df'.repeat(32), lt: '1100', now: firstAt + 10 });
    delete earlyExit.in_msg;
    earlyExit.out_msgs[0].message_content.body = await pack([[0x52540109, 32], ...address, [1, 32],
      [8500000000000n, 128], [1500000000000n, 128]]);
    transactions.splice(1, 0, earlyExit);
  }
  transactions.splice(1, 0, second);
  const stake = String(BigInt(secondAmount) + (exit ? 0n : BigInt(firstAmount)));
  round.totalStakeRaw = stake;
  round.rewardBudgetRaw = String(BigInt(stake) * 2n);
  settlement.out_msgs[0].message_content.body = await pack([[0x52540102, 32], [1, 32], [2, 8], [9, 8],
    [round.candleHash, 256], [stake, 128], [round.rewardBudgetRaw, 128], [0, 128], [0, 128], [0, 128]]);
  const originalTicket = client.fetchUserTicket;
  client.fetchUserTicket = async (...args) => ({
    ...await originalTicket(...args), amountRaw: stake, earlyAmountRaw: stake,
  });
}

async function checkDelivery(f, stakeRaw, expected, action = referral) {
  const summary = await preview(f, action, expected);
  const body = await f.approve(action, summary);
  const isReferral = action === referral;
  const channel = isReferral ? 'STAKE_REFERRAL' : 'ROUND_AIRDROP';
  const recipient = isReferral ? f.referrer : f.user;
  const tiers = Object.entries(expected).flatMap(([tier, n]) => Array(n).fill(tier)).sort();
  const step = isReferral ? 'settle' : 'draw';
  let ids;
  for (const duplicate of [false, true]) {
    const outcome = success(await f.post(action, step, body));
    assert.equal(outcome.evidenceHash, body.evidenceHash);
    assert.equal(outcome.snapshotHash, summary.snapshotHash);
    assert.equal(outcome.duplicate, duplicate);
    assert.equal(outcome.cardCount, tiers.length);
    assert.equal(outcome.creditedCount, duplicate ? 0 : summary.allocationCount);
    const cards = await f.rows('SELECT * FROM quest_cards WHERE source_kind=? ORDER BY tier,card_id', channel);
    assert.deepEqual(cards.map(c => c.tier), tiers);
    for (const c of cards) {
      assert.equal(c.owner_wallet_key, recipient);
      assert.equal(c.owner_user_id, recipient);
      assert.equal(c.status, 'OWNED');
      assert.equal(c.face_value_raw, { T1: '100000000000', T2: '1000000000000' }[c.tier]);
    }
    const current = cards.map(c => c.card_id);
    if (duplicate) assert.deepEqual(current, ids);
    ids = current;
    const jobs = await f.rows('SELECT * FROM quest_card_promo_jobs WHERE channel=?', channel);
    assert.equal(jobs.length, summary.allocationCount);
    for (const job of jobs) {
      assert.equal(job.status, 'COMPLETED');
      assert.equal(job.recipient_user_id, recipient);
      assert.deepEqual(JSON.parse(job.cards_json).flatMap(c => Array(c.count).fill(c.tier)).sort(), tiers);
    }
    if (isReferral) {
      const credits = await f.rows('SELECT * FROM stake_referral_credits');
      const caps = await f.rows('SELECT * FROM v17_stake_referral_caps');
      assert.equal(credits.length, stakeRaw ? 1 : 0);
      assert.equal(caps.length, stakeRaw ? 1 : 0);
      if (stakeRaw) {
        assert.equal(credits[0].referee_reward_raw, stakeRaw);
        assert.equal(credits[0].commission_raw, '0');
        assert.equal(credits[0].referrer_wallet, f.referrer);
        assert.equal(credits[0].referee_wallet, f.user);
        assert.equal(credits[0].status, 'CREDITED');
        assert.equal(caps[0].used_t1_eq, (expected.T2 || 0) * 10 + (expected.T1 || 0));
        assert.equal(caps[0].referrer_key, 'wallet:' + f.referrer);
      }
    } else {
      const draws = await f.rows('SELECT * FROM round_jackpot_draws');
      assert.equal(draws.length, 1);
      assert.equal(draws[0].winner_wallet, f.user);
      assert.equal(draws[0].status, 'CREDITED');
    }
  }
}

test('only the later of two deposits counts when the invitation was bound between receipts', async t => {
  const f = await fixture(t, secondAt - 1);
  await addSecond(f);
  await checkDelivery(f, secondAmount, { T1: 1 });
});

test('a timely invite covers both receipts in a single reward', async t => {
  const f = await fixture(t, firstAt);
  await addSecond(f);
  await checkDelivery(f, '11000000000000', { T1: 1, T2: 1 });
});

test('an early exit removes the first stake and keeps the verified re-deposit', async t => {
  const f = await fixture(t, firstAt);
  await addSecond(f, { exit: true });
  await checkDelivery(f, secondAmount, { T1: 1 });
});

test('a late invitation leaves the ordinary airdrop intact', async t => {
  const f = await fixture(t, firstAt + 1);
  await checkDelivery(f, null, { T2: 1 }, 'airdrop');
  assert.deepEqual(await f.rows('SELECT * FROM stake_referral_credits'), []);
});

test('a missing receipt time at execution invalidates the approved referral', async t => {
  const f = await fixture(t, firstAt);
  const body = await f.approve(referral, await preview(f, referral, { T2: 1 }));
  delete f.transactions[1].now;
  for (const [step, payload] of [['preview', { roundId: 1 }], ['settle', body]]) {
    const result = await f.post(referral, step, payload);
    assert.notEqual(result.status, 200);
    assert.equal(result.body.error.code, 'INCOMPLETE_CHAIN_HISTORY');
  }
  assert.deepEqual(await f.rows('SELECT * FROM stake_referral_credits'), []);
  assert.deepEqual(await f.rows('SELECT * FROM quest_card_promo_jobs'), []);
  assert.deepEqual(await f.rows("SELECT * FROM quest_cards WHERE status='OWNED'"), []);
});

test('a changed deposit second must invalidate earlier approvals before any cards are delivered', async t => {
  const f = await fixture(t, firstAt);
  const initial = await preview(f, referral, { T2: 1 });
  const body = await f.approve(referral, initial);
  f.transactions[1].now = firstAt - 1;
  const changed = await preview(f, referral, {});
  assert.notEqual(changed.evidenceHash, initial.evidenceHash);
  assert.notEqual(changed.approvalId, initial.approvalId);
  const refused = await f.post(referral, 'settle', body);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'MAINNET_EVIDENCE_MISMATCH');
  assert.deepEqual(await f.rows('SELECT * FROM stake_referral_credits'), []);
  assert.deepEqual(await f.rows("SELECT * FROM quest_cards WHERE status='OWNED'"), []);
});

test('late first binding cannot change a reviewed zero allocation before or after execution', async t => {
  const f = await fixture(t, firstAt + 1);
  f.db.exec('DELETE FROM referrals');
  const none = await preview(f, referral, {});
  const body = await f.approve(referral, none);
  await f.db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(f.user, f.referrer, firstAt + 1).run();
  assert.equal((await preview(f, referral, {})).evidenceHash, none.evidenceHash);
  assert.equal(success(await f.post(referral, 'settle', body)).creditedCount, 0);
  f.db.exec("UPDATE referrals SET referrer_id='UNUSED'");
  const replay = success(await f.post(referral, 'settle', body));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.cardCount, 0);
  assert.deepEqual(await f.rows('SELECT * FROM stake_referral_credits'), []);
});

test('re-approval is required even when a changed receipt second would keep the same payout', async t => {
  const f = await fixture(t, firstAt - 1);
  const plan = await preview(f, referral, { T2: 1 });
  const body = await f.approve(referral,plan);
  f.transactions[1].now++;
  const fresh = await preview(f, referral, { T2: 1 });
  assert.notEqual(fresh.evidenceHash,plan.evidenceHash);
  const result = await f.post(referral, 'settle', body);
  assert.equal(result.status, 409);
  assert.deepEqual(await f.rows('SELECT * FROM stake_referral_credits'), []);
});
