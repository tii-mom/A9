// Synthetic chain, local sessions, real router and in-memory SQLite. No signing or RPC.
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mainnetFixture, controller } from './helpers/mainnet-settlement.mjs';
import { createApiRouter } from '../src/api.mjs';
import { D1IdentityStore } from '../src/auth.mjs';
import { D1SocialStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { WalletSessions } from '../src/wallet-sessions.mjs';
import { issueAdminSession } from '../src/admin-session.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { addressKey } from '../src/ton-address.mjs';

const pack = fields => serializeBoc(cellFromBits(fields.map(([n, bits]) =>
  BigInt(n).toString(2).padStart(bits, '0')).join('')));
const stake = '10000000000000';
const referral = 'stake-referral', airdrop = 'airdrop';
const master = 'EQDyBUBbZ40uzMoLd5LU-WJsn4H1dbHoVNSMXvAsN7PNCsI2'; // Historical route pin, isolated from the new production config.
const operators = Object.fromEntries(['first', 'second', 'executor'].map((operatorId,i) =>
  [String(700000000 + i), { operatorId, scope:'admin:write' }]));

async function setup() {
  const f = await mainnetFixture();
  const { db, round, transactions, user, referrer } = f;
  const invited = '0:' + '22'.repeat(32), unverified = '0:' + '44'.repeat(32);
  const socialStore = new D1SocialStore({ db }), walletSessions = new WalletSessions(db);
  const code = await walletSessions.referralCode({ walletKey:referrer, walletAddress:referrer }, '-239', 1699999900);
  assert.equal(await walletSessions.resolveReferralCode(code, '-3'), null);
  for (const wallet of [invited,unverified]) await socialStore.bindReferral(wallet, code, 1699999910);
  // First binding wins. The original fixture participant has no inviter.
  await socialStore.bindReferral(invited, user, 1699999920);
  assert.ok((await socialStore.getReferrer(invited)) === code);
  assert.equal(await socialStore.getReferrer(user), null);

  // Record a local prepared intent, then recover its proof through a fresh
  // store. The verifier is synthetic and never signs or sends a transfer.
  const who = { userId:invited, walletAddress:invited };
  const card = await f.questCardEngine.mintCard({ ...who, tier:'T3' }, 1700000000);
  const { intentId } = await f.questCardEngine.createStakeIntent({ ...who, roundId:1, cardIds:[card.cardId] }, 1700000001);
  await f.questCardEngine.prepareStakeSigning({ ...who, intentId }, 1700000002);
  const engine = new D1QuestCardEngine({ db, requireOnchainVerification:true,
    stakeDepositVerifier:async request => {
      assert.equal(request.intentId, intentId);
      assert.equal(request.amountRaw, stake);
      return { verified:true, txHash:'fa'.repeat(32) };
    } });
  await engine.verifyStakeIntent({ intentId }, 1700000100);
  assert.ok((await engine.verifyStakeIntent({ intentId }, 1700000101)).alreadyVerified);

  // Three equal active tickets. Two have consumed T3 cards, only one of
  // those two also has a valid invitation. Keep chain order unsorted.
  round.totalStakeRaw = String(3n * BigInt(stake));
  transactions[0].out_msgs[0].message_content.body = await pack([
    [0x52540102,32],[1,32],[2,8],[9,8],[round.candleHash,256],[round.totalStakeRaw,128],
    [round.rewardBudgetRaw,128],[0,128],[0,128],[0,128],
  ]);
  for (const [index,wallet] of [unverified,invited].entries()) {
    const addr = [[2,2],[0,1],[0,8],['0x' + wallet.slice(2),256]];
    const query = wallet === invited ? '0x' + intentId.slice(4) : 0x124;
    const tx = structuredClone(transactions[1]);
    tx.hash = (index ? 'e1' : 'e2').repeat(32);
    tx.lt = String(999 - index);
    tx.out_msgs[0].message_content.body = await pack([[0x52540103,32],[1,32],...addr,[stake,128],[1,1]]);
    tx.in_msg.message_content.body = await pack([[0x7362d09c,32],[query,64],[6,4],[stake,48],...addr]);
    transactions.push(tx);
  }

  const env = { A9_ENVIRONMENT:'production', A9_NETWORK:'mainnet', A9_PROTOCOL_VERSION:'v17',
    A9_ROUND_CONTROLLER_ADDRESS:controller, A9_JETTON_MASTER_ADDRESS:master,
    A9_V17_CARD_SETTLEMENT:'reviewed', A9_V17_RELEASE_SHA:'a'.repeat(40),
    A9_ADMIN_OPERATORS:JSON.stringify(operators) };
  const nowSec = Math.floor(Date.now() / 1000);
  const sessions = await Promise.all(Object.values(operators).map(op => issueAdminSession(db, { ...op, nowSec })));
  const router = () => createApiRouter({ env, identityStore:new D1IdentityStore({ db }), socialStore,
    questCardEngine:new D1QuestCardEngine({ db }), rewardChainReader:f.chainReader, walletSessions });
  let route = router();
  const post = (action, step, body, actor = 2) => route({
    method:'POST', pathname:'/api/admin/v17/' + action + '/' + step, body, nowSec,
    headers:{ 'x-a9-admin-session':sessions[actor].token },
  });
  async function review(action) {
    const summary = success(await post(action, 'preview', { roundId:1 }));
    assert.equal(summary.eligibleCount, 2);
    assert.equal(summary.allocationCount, 1);
    assert.deepEqual(summary.cardCounts, { T2:1 });
    const body = { roundId:1, evidenceHash:summary.evidenceHash };
    for (const actor of [0,1]) assert.ok(success(await post(action,'approve',body,actor)).reviewed);
    return { summary, execute:() => post(action, action === referral ? 'settle' : 'draw', body) };
  }
  return { ...f, invited, unverified, env, review, post, restart:() => { route = router(); } };
}

function success(response) {
  assert.equal(response.status, 200, response.body?.error?.code);
  return response.body.data;
}

async function inventory(db) {
  const { results } = await db.prepare(`SELECT channel,minted_count FROM quest_card_promo_quotas
    WHERE tier='T2' AND channel IN ('ROUND_AIRDROP','STAKE_REFERRAL') ORDER BY channel`).all();
  const supply = await db.prepare("SELECT minted_count FROM quest_card_batch_caps WHERE pool_key='T2_TRADABLE' AND batch_id='batch_1'").first();
  return [...results.map(row => row.minted_count), supply.minted_count];
}

for (const first of [referral,airdrop]) {
  test(first + ' recovers a lost commit acknowledgement and shares one verified snapshot across both actions', async () => {
    const f = await setup();
    const { db, user, invited, referrer, unverified, transactions, round } = f;
    const second = first === referral ? airdrop : referral;
    const a = await f.review(first), b = await f.review(second);
    assert.equal(a.summary.snapshotHash, b.summary.snapshotHash);
    assert.notEqual(a.summary.evidenceHash, b.summary.evidenceHash);
    assert.deepEqual(await inventory(db), [0,0,0]);

    const commit = db.batch.bind(db);
    let interrupted = 0;
    db.batch = async statements => {
      const rows = await commit(statements);
      if (statements.some(s => s._sql.includes("'MAINNET_CARD_SETTLED'"))) {
        interrupted++;
        throw Error('synthetic lost acknowledgement after commit');
      }
      return rows;
    };
    const recovered = success(await a.execute());
    db.batch = commit;
    assert.equal(interrupted, 1);
    assert.equal(recovered.duplicate, true);
    assert.equal(recovered.creditedCount, 0);
    assert.equal(recovered.cardCount, 1);
    assert.deepEqual(await inventory(db), first === referral ? [0,1,1] : [1,0,1]);

    f.restart();
    // A previous successful action cannot waive current finality for the other.
    transactions[0].finality = 'pending';
    const failed = await b.execute();
    assert.equal(failed.body.error.code, 'INCOMPLETE_CHAIN_HISTORY');
    assert.deepEqual(await inventory(db), first === referral ? [0,1,1] : [1,0,1]);
    transactions[0].finality = 'finalized';
    assert.equal(success(await b.execute()).creditedCount, 1);
    const before = await db.prepare("SELECT card_id FROM quest_cards WHERE status='OWNED' ORDER BY card_id").all();
    assert.equal(before.results.length, 2);
    for (const plan of [a,b]) {
      const repeat = success(await plan.execute());
      assert.equal(repeat.duplicate, true);
      assert.equal(repeat.creditedCount, 0);
      assert.equal(repeat.cardCount, 1);
    }
    assert.deepEqual(await inventory(db), [1,1,2]);
    assert.deepEqual((await db.prepare("SELECT card_id FROM quest_cards WHERE status='OWNED' ORDER BY card_id").all()).results, before.results);
    const snapshot = await db.prepare('SELECT * FROM v17_round_finality_snapshots').all();
    assert.equal(snapshot.results.length, 1);
    const [s] = snapshot.results;
    assert.equal(s.evidence_hash, a.summary.snapshotHash);
    assert.equal(s.total_stake_raw, '30000000000000');
    assert.equal(s.participant_count, 3);
    const digest = text => createHash('sha256').update(text).digest();
    const seed = '0x' + digest('a9-v17-airdrop-seed:mainnet:' + addressKey(controller) +
      ':1:0x' + transactions[0].hash + ':' + round.candleHash).toString('hex');
    assert.equal(s.airdrop_seed_hash, seed);
    const winner = [user,invited].sort()[Number(digest(seed + ':1').readBigUInt64BE() % 2n)];
    const draw = await db.prepare('SELECT * FROM round_jackpot_draws').all();
    assert.equal(draw.results.length, 1);
    assert.ok(draw.results[0].winner_wallet === winner && draw.results[0].seed_hash === seed);
    assert.equal(draw.results[0].prize_raw, '0');
    const credits = await db.prepare('SELECT * FROM stake_referral_credits').all();
    assert.equal(credits.results.length, 1);
    assert.ok(credits.results[0].referrer_wallet === referrer && credits.results[0].referee_wallet === invited);
    assert.equal(credits.results[0].referee_reward_raw, stake);
    assert.equal(credits.results[0].commission_raw, '0');
    assert.deepEqual((await db.prepare('SELECT used_t1_eq FROM v17_stake_referral_caps').all()).results, [{ used_t1_eq:10 }]);
    for (const [wallet,source] of [[referrer,'STAKE_REFERRAL'],[winner,'ROUND_AIRDROP'],[unverified,null]]) {
      const { cards } = await f.questCardEngine.listUserCards(wallet, { status:'OWNED', reconcileExpired:false });
      assert.equal(cards.length, source ? 1 : 0);
      if (source) {
        assert.equal(cards[0].sourceKind, source);
        assert.equal(cards[0].tier, 'T2');
        assert.equal(cards[0].faceValueRaw, '1000000000000');
        assert.ok(cards[0].tradable && cards[0].fusable);
      }
    }
    for (const action of [first,second]) {
      const { results } = await db.prepare(`SELECT json_extract(detail_json,'$.decision') decision
        FROM admin_audit_logs WHERE action=? AND status_code=200 ORDER BY id`).bind('v17.mainnet.' + action).all();
      assert.deepEqual(results.map(r => r.decision), action === first ? ['credited','duplicate','duplicate'] : ['credited','duplicate']);
    }
  });
}

test('production defaults stay closed and a review cannot transfer to a different action, payout type or release', async () => {
  const deployment = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')
    .split('[env.production.vars]')[1].split(/^\[/m)[0];
  assert.doesNotMatch(deployment, /^A9_V17_(?:CARD_SETTLEMENT|RELEASE_SHA)\s*=/m);
  const f = await setup();
  const reviewed = await f.review(referral);
  const body = { roundId:1, evidenceHash:reviewed.summary.evidenceHash };
  const cross = await f.post(airdrop, 'draw', body);
  assert.equal(cross.status, 403);
  assert.equal(cross.body.error.code, 'MAINNET_APPROVAL_REQUIRED');
  for (const extra of [{ isJackpot:true }, { prizeRaw:'1' }, { airdropTier:'jackpot' }]) {
    assert.equal((await f.post(airdrop, 'draw', { ...body, ...extra })).status, 400);
  }
  f.env.A9_V17_RELEASE_SHA = 'b'.repeat(40);
  assert.equal((await reviewed.execute()).status, 403);
  delete f.env.A9_V17_CARD_SETTLEMENT;
  delete f.env.A9_V17_RELEASE_SHA;
  for (const [action,step] of [[referral,'settle'],[airdrop,'draw']]) {
    const response = await f.post(action, step, body);
    assert.equal(response.status, 503);
    assert.equal(response.body.error.code, 'V17_CHAIN_SETTLEMENT_UNAVAILABLE');
  }
  assert.deepEqual(await inventory(f.db), [0,0,0]);
  assert.equal(await f.db.prepare('SELECT 1 FROM v17_round_finality_snapshots').first(), null);
});
