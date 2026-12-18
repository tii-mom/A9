import test from 'node:test';
import assert from 'node:assert/strict';
import { previewMainnetRewards, settleMainnetRewards } from '../src/v17-mainnet-settlement.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { issueAdminSession, revokeAdminSession } from '../src/admin-session.mjs';
import { controller, mainnetFixture, makeMainnetRound } from './helpers/mainnet-settlement.mjs';

const operators = {
  '111000001': { operatorId: 'review-a', scope: 'admin:write' },
  '111000002': { operatorId: 'review-b', scope: 'admin:write' },
  '111000003': { operatorId: 'execute-c', scope: 'admin:write' },
};
const config = {
  A9_ENVIRONMENT: 'production', A9_NETWORK: 'mainnet', A9_PROTOCOL_VERSION: 'v17',
  A9_ROUND_CONTROLLER_ADDRESS: controller,
  A9_JETTON_MASTER_ADDRESS: 'EQDyBUBbZ40uzMoLd5LU-WJsn4H1dbHoVNSMXvAsN7PNCsI2',
  A9_V17_CARD_SETTLEMENT: 'reviewed', A9_V17_RELEASE_SHA: 'a'.repeat(40),
  A9_ADMIN_OPERATORS: JSON.stringify(operators),
};

function success(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.data;
}

function needsReview(response) {
  assert.equal(response.status, 403, JSON.stringify(response.body));
  assert.equal(response.body.error.code, 'MAINNET_APPROVAL_REQUIRED');
}

// Live session times are independent of the historical, fully synthetic chain receipts.
async function fixture(action) {
  const { db, roundId, questCardEngine, chainReader, client, user, referrer, transactions } = await mainnetFixture();
  const nowSec = Math.floor(Date.now() / 1000);
  const socialStore = new D1SocialStore({ db });
  await socialStore.bindReferral(user, referrer, 1699999999);
  const env = { ...config };
  const route = createApiRouter({ env, socialStore, identityStore: new D1IdentityStore({ db }),
    questCardEngine, rewardChainReader: chainReader });
  const [a, b, c] = await Promise.all(Object.values(operators).map(op => issueAdminSession(db, { ...op, nowSec })));
  const post = (step, admin, body, elapsed = 0) => route({
    method: 'POST', pathname: '/api/admin/v17/' + action + '/' + step, body,
    headers: { 'x-a9-admin-session': admin.token }, nowSec: nowSec + elapsed,
  });
  const execute = action === 'airdrop' ? 'draw' : 'settle';
  async function preview() {
    const summary = success(await post('preview', c, { roundId }));
    assert.match(summary.evidenceHash, /^0x[a-f0-9]{64}$/);
    assert.equal(summary.action, action);
    assert.equal(summary.roundId, roundId);
    assert.equal(summary.reviewSeconds, 300);
    assert.equal(summary.allocationCount, 1);
    assert.deepEqual(summary.cardCounts, { T2: 1 });
    const json = JSON.stringify(summary);
    assert.doesNotMatch(json, /"(participants|allocations|winnerWallet|recipient|intents)"\s*:/);
    assert.ok(!json.includes(user) && !json.includes(referrer));
    return { roundId, evidenceHash: summary.evidenceHash };
  }
  async function reviewed() {
    const body = await preview();
    for (const reviewer of [a, b]) success(await post('approve', reviewer, body));
    return body;
  }
  async function noDelivery() {
    assert.equal(await db.prepare("SELECT 1 FROM quest_cards WHERE status='OWNED'").first(), null);
    assert.equal(await db.prepare('SELECT 1 FROM quest_card_promo_jobs').first(), null);
    assert.equal(await db.prepare('SELECT 1 FROM v17_round_finality_snapshots').first(), null);
    assert.equal(await db.prepare("SELECT 1 FROM quest_card_events WHERE event_type='MAINNET_CARD_SETTLED'").first(), null);
  }
  return { env, db, client, nowSec, a, b, c, post, execute, preview, reviewed, noDelivery, transactions, user, referrer };
}

for (const action of ['stake-referral', 'airdrop']) {
  test(action + ' requires two distinct reviewers and an independent executor, then delivers once', async () => {
    const f = await fixture(action);
    const { db, post, execute, a, b, c } = f;
    const body = await f.preview();
    needsReview(await post(execute, c, body));
    success(await post('approve', a, body));
    needsReview(await post(execute, c, body));
    const sameOperator = await issueAdminSession(db, { ...operators['111000001'], nowSec: f.nowSec });
    success(await post('approve', sameOperator, body));
    needsReview(await post(execute, c, body));
    success(await post('approve', b, body));
    needsReview(await post(execute, a, body));
    await f.noDelivery();

    for (const duplicate of [false, true]) {
      const result = success(await post(execute, c, body));
      assert.equal(result.evidenceHash, body.evidenceHash);
      assert.equal(result.duplicate, duplicate);
      assert.equal(result.creditedCount, duplicate ? 0 : 1);
      const { results } = await db.prepare("SELECT owner_wallet_key, tier FROM quest_cards WHERE status='OWNED'").all();
      assert.deepEqual(results, [{ owner_wallet_key: action === 'airdrop' ? f.user : f.referrer, tier: 'T2' }]);
      const audit = await db.prepare('SELECT * FROM admin_audit_logs WHERE action=? ORDER BY id DESC LIMIT 1')
        .bind('v17.mainnet.' + action).first();
      assert.equal(audit.operator_id, c.operatorId);
      assert.equal(audit.jti, c.jti);
      const detail = JSON.parse(audit.detail_json);
      assert.equal(detail.payloadSha256, body.evidenceHash);
      assert.equal(detail.decision, duplicate ? 'duplicate' : 'credited');
      assert.deepEqual(detail.reviewerKeyIds.split(',').sort(), [a.operatorId, b.operatorId]);
    }
  });

  test(action + ' stops after a reviewer revokes the approving session', async () => {
    const f = await fixture(action);
    const body = await f.reviewed();
    assert.equal(await revokeAdminSession(f.db, f.a.token, f.nowSec + 1), true);
    needsReview(await f.post(f.execute, f.c, body, 2));
    await f.noDelivery();
  });

  test(action + ' expires approvals after five minutes while all three sessions are still valid', async () => {
    const f = await fixture(action);
    const body = await f.preview();
    const first = success(await f.post('approve', f.a, body));
    success(await f.post('approve', f.b, body, 20));
    const elapsed = first.expiresAt - f.nowSec;
    assert.ok(elapsed >= 300 && elapsed < 320);
    needsReview(await f.post(f.execute, f.c, body, elapsed));
    await f.noDelivery();
  });

  test(action + ' drops approval if its short session expires before the review window ends', async () => {
    const f = await fixture(action);
    const body = await f.preview();
    const short = await issueAdminSession(f.db, { ...operators['111000001'], nowSec: f.nowSec, ttlSec: 60 });
    success(await f.post('approve', short, body));
    success(await f.post('approve', f.b, body));
    needsReview(await f.post(f.execute, f.c, body, 60));
    await f.noDelivery();
  });

  test(action + ' requires fresh approval on a new release even when the plan is unchanged', async () => {
    const f = await fixture(action);
    const body = await f.reviewed();
    f.env.A9_V17_RELEASE_SHA = 'b'.repeat(40);
    assert.deepEqual(await f.preview(), body);
    needsReview(await f.post(f.execute, f.c, body));
    await f.noDelivery();
  });

  test(action + ' requires fresh approval when the settlement receipt changes', async () => {
    const f = await fixture(action);
    const body = await f.reviewed();
    f.transactions[0].hash = 'ef'.repeat(32);
    const revised = await f.preview();
    assert.notEqual(revised.evidenceHash, body.evidenceHash);
    for (const step of ['approve', f.execute]) {
      const stale = await f.post(step, f.c, body);
      assert.equal(stale.status, 409);
      assert.equal(stale.body.error.code, 'MAINNET_EVIDENCE_MISMATCH');
    }
    needsReview(await f.post(f.execute, f.c, revised));
    await f.noDelivery();
  });

  test(action + ' rejects malformed bodies and incomplete deployment configuration', async () => {
    const f = await fixture(action);
    const round = { roundId: 1 };
    const body = { ...round, evidenceHash: '0x' + 'ef'.repeat(32) };
    for (const [step, valid, invalid] of [
      ['preview', round, [{ roundId: 0 }, body]],
      ['approve', body, [round, { ...body, evidenceHash: 'invalid' }]],
      [f.execute, body, [round, { ...body, roundId: '1' }]],
    ]) {
      for (const malformed of [...invalid, { ...valid, allocations: [] }]) {
        assert.equal((await f.post(step, f.a, malformed)).status, 400, step);
      }
      for (const key of ['A9_V17_CARD_SETTLEMENT', 'A9_V17_RELEASE_SHA', 'A9_JETTON_MASTER_ADDRESS',
        'A9_ROUND_CONTROLLER_ADDRESS', 'A9_PROTOCOL_VERSION', 'A9_ADMIN_OPERATORS']) {
        delete f.env[key];
        assert.equal((await f.post(step, f.a, valid)).status, 503, key + ' ' + step);
        f.env[key] = config[key];
      }
    }
    await f.noDelivery();
  });
}

for (const who of ['a','c']) {
  test('session revoked at batch commit rolls back all card delivery for operator ' + who, async () => {
    const f = await fixture('stake-referral');
    const body = await f.reviewed();
    const commit = f.db.batch.bind(f.db);
    let interrupted = false;
    f.db.batch = async statements => {
      if (statements.length > 3 && !interrupted) {
        interrupted = true;
        await revokeAdminSession(f.db,f[who].token,f.nowSec);
      }
      return commit(statements);
    };
    const result = await f.post(f.execute,f.c,body);
    assert.equal(interrupted,true);
    assert.notEqual(result.status,200);
    await f.noDelivery();
  });
}

test('referral review cannot commit if the inviter changes after the final read', async () => {
  const f = await fixture('stake-referral');
  const body = await f.reviewed();
  const commit = f.db.batch.bind(f.db);
  let changed = false;
  f.db.batch = async statements => {
    if (!changed && statements.some(s => s._sql.includes("'MAINNET_CARD_SETTLED'"))) {
      changed = true;
      await f.db.prepare('UPDATE referrals SET referrer_id=? WHERE subject_key=?')
        .bind('0:' + '55'.repeat(32), f.user).run();
    }
    return commit(statements);
  };
  const result = await f.post(f.execute, f.c, body);
  assert.equal(changed, true);
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, 'MAINNET_REVIEW_CONFLICT');
  await f.noDelivery();
  assert.equal(await f.db.prepare('SELECT 1 FROM stake_referral_credits').first(), null);
  assert.equal(await f.db.prepare('SELECT 1 FROM v17_stake_referral_caps').first(), null);
  assert.equal((await f.post(f.execute, f.c, body)).status, 409);
});

test('binding time is part of reviewed referral evidence, independent of airdrop eligibility', async () => {
  const f = await fixture('stake-referral');
  const body = await f.reviewed();
  f.db.exec('UPDATE referrals SET bound_at=bound_at-1');
  assert.equal((await f.post('approve', f.a, body)).status, 409);
  assert.equal((await f.post(f.execute, f.c, body)).status, 409);
  await f.noDelivery();
  const draw = await fixture('airdrop');
  const approved = await draw.reviewed();
  draw.db.exec('DELETE FROM referrals');
  assert.equal(success(await draw.post(draw.execute, draw.c, approved)).cardCount, 1);
});

test('a previously uninvited wallet cannot acquire a new referral while a zero-award plan commits', async () => {
  const f = await fixture('stake-referral');
  f.db.exec('DELETE FROM referrals');
  const plan = success(await f.post('preview', f.c, { roundId: 1 }));
  assert.equal(plan.allocationCount, 0);
  const body = { roundId: 1, evidenceHash: plan.evidenceHash };
  for (const reviewer of [f.a, f.b]) success(await f.post('approve', reviewer, body));
  const commit = f.db.batch.bind(f.db);
  f.db.batch = async statements => {
    if (statements.some(s => s._sql.includes("'MAINNET_CARD_SETTLED'"))) {
      await f.db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(f.user, f.referrer, 1699999999).run();
    }
    return commit(statements);
  };
  assert.equal((await f.post(f.execute, f.c, body)).body.error.code, 'MAINNET_REVIEW_CONFLICT');
  await f.noDelivery();
});

test('legacy numeric references require one consistent recipient and a code that already existed', async () => {
  const f = await fixture('stake-referral');
  f.db.exec("UPDATE referrals SET referrer_id='234567'");
  await f.db.prepare('INSERT INTO wallet_bindings(tg_user_id,wallet_key,wallet_address,bound_at,updated_at) VALUES(?,?,?,?,?)')
    .bind('234567',f.referrer,f.referrer,1699999900,1699999900).run();
  const original = await f.preview();
  const check = async () => {
    const res = await f.post('preview', f.c, { roundId: 1 });
    assert.equal(res.body.error?.code, 'REFERRER_UNRESOLVED');
    await f.noDelivery();
  };
  await f.db.prepare('INSERT INTO referral_short_codes(code,wallet_key,network,wallet_address,created_at) VALUES(?,?,?,?,?)')
    .bind('234567', f.user, '-239', f.user, 1700000000).run();
  await check();
  f.db.exec('UPDATE referral_short_codes SET created_at=1699999900');
  await check();
  await f.db.prepare('UPDATE referral_short_codes SET wallet_key=?,wallet_address=?').bind(f.referrer,f.referrer).run();
  assert.notEqual((await f.preview()).evidenceHash, original.evidenceHash);
  f.db.exec('UPDATE referral_short_codes SET created_at=1700000000');
  await check();
  f.db.exec("UPDATE referral_short_codes SET created_at=1699999900,network='-3'");
  await check();
  f.db.exec("DELETE FROM referral_short_codes; UPDATE wallet_bindings SET pending_wallet_key='pending'");
  await check();
});

for (const [role, ttlSec] of [['reviewer', 60], ['executor', 60], ['approval', 300]]) {
  test('stops before ticket reads when the earliest deadline is the ' + role, async t => {
    const f = await fixture('stake-referral');
    const body = await f.preview();
    const short = op => issueAdminSession(f.db, { ...operators[op], nowSec:f.nowSec, ttlSec });
    const a = role === 'reviewer' ? await short('111000001') : f.a;
    const c = role === 'executor' ? await short('111000003') : f.c;
    const approval = success(await f.post('approve', a, body));
    success(await f.post('approve', f.b, body));
    const expiry = role === 'approval' ? approval.expiresAt : f.nowSec + ttlSec;
    // The next slot has 200 ms left to wait. The second read needs another 1,100 ms.
    const now = expiry * 1000 - 1300;
    t.mock.method(Date, 'now', () => now);
    f.client._nextAllowedAt = now + 200;
    const reads = t.mock.method(f.client, 'fetchUserTicket');
    const denied = await f.post(f.execute, c, body);
    assert.equal(denied.status, 409);
    assert.equal(denied.body.error.code, 'MAINNET_REVIEW_TIME_INSUFFICIENT');
    assert.equal(reads.mock.callCount(), 0);
    await f.noDelivery();
    f.client._nextAllowedAt--;
    assert.equal(success(await f.post(f.execute, c, body)).creditedCount, 1);
    assert.equal(reads.mock.callCount(), 1);
  });
}

test('a renewed approval contributes only one reviewer and retains the longest valid window', async t => {
  const f = await fixture('airdrop');
  const body = await f.preview();
  const short = await issueAdminSession(f.db, { ...operators['111000001'], nowSec:f.nowSec, ttlSec:60 });
  for (const reviewer of [f.a, short]) success(await f.post('approve', reviewer, body));
  needsReview(await f.post(f.execute, f.c, body));
  success(await f.post('approve', f.b, body));
  t.mock.method(Date, 'now', () => (f.nowSec + 59) * 1000);
  assert.equal(success(await f.post(f.execute, f.c, body)).creditedCount, 1);
});

test('approval expiry during the last ticket read still stops all delivery', async t => {
  const f = await fixture('airdrop');
  const body = await f.reviewed();
  const read = f.client.fetchUserTicket;
  f.client.fetchUserTicket = async (...args) => {
    const ticket = await read(...args);
    t.mock.method(Date, 'now', () => (f.nowSec + 310) * 1000);
    return ticket;
  };
  needsReview(await f.post(f.execute, f.c, body));
  await f.noDelivery();
});

for (const [budgets, expectedReads, error, interval = 1100] of [
  [[18700], 0, 'MAINNET_REVIEW_TIME_INSUFFICIENT'],
  [[18701, 9900], 4, 'MAINNET_REVIEW_TIME_INSUFFICIENT'],
  [[18701, 9901, 1100], 8, 'MAINNET_REVIEW_TIME_INSUFFICIENT'],
  [[1, 0], 4, 'MAINNET_APPROVAL_REQUIRED', 0],
  [[18701, 9901, 1101], 9, null],
]) {
  test('rechecks remaining time between ticket groups with budgets ' + budgets.join('/'), async t => {
    const f = await makeMainnetRound(9);
    f.expectedEvidenceHash = (await previewMainnetRewards(f)).evidenceHash;
    f.client.minIntervalMs = interval;
    const reads = t.mock.method(f.client, 'fetchUserTicket');
    const before = f.db.dump();
    let i = 0;
    f.reviewBudgetMs = () => budgets[i++];
    if (error) {
      await assert.rejects(settleMainnetRewards(f), { code:error });
      assert.equal(f.db.dump(), before);
    } else {
      assert.equal((await settleMainnetRewards(f)).creditedCount, 9);
    }
    assert.equal(i, budgets.length);
    assert.equal(reads.mock.callCount(), expectedReads);
  });
}
