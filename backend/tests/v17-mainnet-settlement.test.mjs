import test from 'node:test';
import assert from 'node:assert/strict';
import { mainnetFixture } from './helpers/mainnet-settlement.mjs';
import { previewMainnetRewards, settleMainnetRewards } from '../src/v17-mainnet-settlement.mjs';
import { settleVerifiedStakeReferralsBatch, drawVerifiedRoundAirdrop } from '../src/v17-finality-verifier.mjs';

async function reviewed(action = 'stake-referral') {
  const fixture = await mainnetFixture();
  await fixture.db.prepare('INSERT INTO referrals VALUES(?,?,?)').bind(fixture.user, fixture.referrer, 1699999999).run();
  const input = { ...fixture, action };
  const before = fixture.db.dump();
  const preview = await previewMainnetRewards(input);
  assert.equal(before, fixture.db.dump());
  const audit = {operatorId:'fixture-op',scope:'admin:write',actorHint:'synthetic',jti:'fixture-sess',
    path:'/api/admin/v17/'+(action==='airdrop'?'airdrop/draw':'stake-referral/settle'),
    approvalId:'review-1',reviewerKeyIds:['fixture-a','fixture-b']};
  return {...input, expectedEvidenceHash:preview.evidenceHash, verifyBeforeWrite:async () => {}, preview, audit};
}

for (const action of ['stake-referral','airdrop']) {
  test(action + ' derives its plan, writes once, audits and verifies actual card delivery on replay', async () => {
    const f = await reviewed(action);
    const {preview, db} = f;
    assert.equal(preview.participants[0].eligibleStakeRaw,'10000000000000');
    assert.equal(preview.participants[0].computedRewardRaw,'20000000000000');
    assert.equal(preview.winnerWallet,f.user);
    assert.equal(preview.allocations.length,1);
    const recipient = action === 'airdrop' ? f.user : f.referrer;
    assert.equal(preview.allocations[0].recipient,recipient);
    assert.deepEqual(preview.allocations[0].cards,[{tier:'T2', count:1,tradable:true,fusable:true}]);
    for (const duplicate of [false,true]) {
      const result = await settleMainnetRewards(f);
      assert.equal(result.duplicate,duplicate);
      assert.equal(result.cardCount,1);
      assert.equal(result.creditedCount,duplicate?0:1);
      const {results} = await db.prepare("SELECT * FROM quest_cards WHERE status='OWNED'").all();
      assert.equal(results.length,1);
      assert.equal(results[0].owner_wallet_key,recipient);
      assert.equal(results[0].face_value_raw,'1000000000000');
      const audit = await db.prepare('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 1').first();
      assert.equal(audit.operator_id,'fixture-op');
      assert.equal(audit.jti,'fixture-sess');
      const detail = JSON.parse(audit.detail_json);
      assert.equal(detail.payloadSha256,preview.evidenceHash);
      assert.equal(detail.approvalId,'review-1');
      assert.equal(detail.reviewerKeyIds,'fixture-a,fixture-b');
    }
    db.exec("DELETE FROM quest_cards WHERE status='OWNED'");
    const before = db.dump();
    await assert.rejects(settleMainnetRewards(f),{code:'MAINNET_EVIDENCE_CONFLICT'});
    assert.equal(db.dump(),before);
  });

  test(action + ' rolls back credits, eligibility, supply and cards if audit cannot commit', async () => {
    const f = await reviewed(action);
    f.db.exec("CREATE TRIGGER fail_review BEFORE INSERT ON admin_audit_logs BEGIN SELECT RAISE(ABORT,'no audit'); END;");
    const before = f.db.dump();
    await assert.rejects(settleMainnetRewards(f),/no audit/);
    assert.equal(f.db.dump(),before);
  });
}

test('recompute the actual plan and reject different action, recipients, proof and expiry before writes', async () => {
  const f = await reviewed();
  const before = f.db.dump();
  for (const replacement of [
    {action:'airdrop'}, {expectedEvidenceHash:f.preview.snapshotHash},
    {chainReader:{...f.chainReader}}, {chainReader:JSON.parse(JSON.stringify(f.chainReader))},
    {verifyBeforeWrite:undefined}, {verifyBeforeWrite:async () => {throw new Error('expired');}},
    {audit:{...f.audit,reviewerKeyIds:['a','a']}}, {audit:{...f.audit,jti:null}},
  ]) {
    await assert.rejects(settleMainnetRewards({...f,...replacement}));
    assert.equal(f.db.dump(),before);
  }
  await f.db.prepare('UPDATE referrals SET referrer_id=?').bind('0:'+'64'.repeat(32)).run();
  const changed = f.db.dump();
  await assert.rejects(settleMainnetRewards(f),{code:'MAINNET_EVIDENCE_MISMATCH'});
  assert.equal(f.db.dump(),changed);
  await f.db.prepare('UPDATE referrals SET referrer_id=?').bind(f.referrer).run();
  f.client.testnet=true;
  await assert.rejects(settleMainnetRewards(f),{code:'MAINNET_READER_REQUIRED'});
  assert.equal(f.db.dump(),before);
});

test('mainnet cannot be credited through earlier unaudited settlement paths', async () => {
  const f = await reviewed();
  const input = {...f,expectedNetwork:'mainnet',expectedRoundController:f.preview.controller};
  for (const fn of [settleVerifiedStakeReferralsBatch,drawVerifiedRoundAirdrop]) {
    await assert.rejects(fn(input),{code:'MAINNET_APPROVAL_REQUIRED'});
  }
});

test('reject missing evidence, quotas and mixed ledger state without incremental writes', async () => {
  for (const sql of [
    "DELETE FROM quest_card_used_tx_hashes",
    "DELETE FROM quest_card_promo_quotas WHERE channel='STAKE_REFERRAL'",
    "UPDATE quest_cards SET status='OWNED'",
    "UPDATE quest_card_stake_intents SET total_face_raw='1'",
    "UPDATE quest_card_stake_intents SET status='REVIEW'",
    "INSERT INTO v17_stake_referral_caps VALUES(1,'other',1,0)",
    "INSERT INTO quest_card_promo_jobs(job_id,channel,source_ref,recipient_user_id,cards_json,status,created_at,updated_at) SELECT 'other','STAKE_REFERRAL','stake_ref:1:'||wallet_key,'elsewhere','[]','COMPLETED',0,0 FROM quest_card_stake_intents",
  ]) {
    const f = await reviewed();
    f.db.exec(sql);
    const before = f.db.dump();
    await assert.rejects(settleMainnetRewards(f));
    assert.equal(f.db.dump(),before,sql);
  }
});

test('input changes between review and D1 commit abort all new writes', async () => {
  const f = await reviewed('airdrop');
  let afterExternalChange;
  await assert.rejects(settleMainnetRewards({...f,verifyBeforeWrite:async () => {
    f.db.exec("UPDATE quest_cards SET face_value_raw='1'");
    afterExternalChange = f.db.dump();
  }}));
  assert.equal(f.db.dump(),afterExternalChange);
});

test('concurrent copies credit once and each returns a verified receipt', async () => {
  const f = await reviewed();
  const results = await Promise.all([settleMainnetRewards(f),settleMainnetRewards(f)]);
  assert.deepEqual(results.map(r => r.creditedCount).sort(),[0,1]);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM quest_card_promo_jobs').first()).n,1);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM admin_audit_logs').first()).n,2);
});

test('replay refuses lost frozen evidence, partial or redirected delivery', async () => {
  for (const sql of [
    'DELETE FROM v17_round_finality_snapshots',
    "UPDATE v17_round_finality_snapshots SET reward_budget_raw='1'",
    "DELETE FROM quest_card_events WHERE event_type='V17_REWARD_ELIGIBILITY_FROZEN'",
    "UPDATE quest_cards SET owner_wallet_key='other' WHERE status='OWNED'",
    "UPDATE quest_card_promo_jobs SET cards_json='[]'",
    "UPDATE round_jackpot_draws SET seed_hash='other'",
  ]) {
    const f = await reviewed('airdrop');
    await settleMainnetRewards(f);
    f.db.exec(sql);
    const before = f.db.dump();
    await assert.rejects(settleMainnetRewards(f));
    assert.equal(f.db.dump(),before,sql);
  }
});

test('settlement rejects duplicate, stale and incomplete indexer evidence before delivery', async () => {
  for (const alter of [
    txs => txs[0].now++,
    txs => txs[0].out_msgs.push(txs[0].out_msgs[0]),
    txs => txs[1].lt = '3000',
    txs => txs[1].hash = txs[0].hash,
    txs => txs[0].mc_block_seqno = 0,
    txs => delete txs[1].in_msg,
  ]) {
    const f = await reviewed();
    const before = f.db.dump();
    alter(f.transactions);
    await assert.rejects(settleMainnetRewards(f));
    assert.equal(f.db.dump(),before);
  }
});

test('each reviewed execution checks the TON v2 genesis, v3 network and usable masterchain heads', async () => {
  const f = await reviewed();
  const before = f.db.dump();
  const direct = structuredClone(f.direct), indexed = structuredClone(f.indexed);
  for (const alter of [
    d => { d.result.init.root_hash = 'gj+B8wb/AmlPk1z1AhVI484rhrUpgSr2oSFIh56VoSg='; },
    d => { delete d.result.init; },
    d => { d.result.last.workchain = 0; },
    d => { d.result.last.seqno = '100'; },
    d => { d.ok = false; },
    (_, i) => { i.last.global_id = -3; },
    (_, i) => { i.last.workchain = 0; },
    (_, i) => { i.last.seqno = 0; },
    (_, i) => { i.errors = ['incomplete']; },
  ]) {
    const d = structuredClone(direct), i = structuredClone(indexed);
    alter(d, i);
    f.client._request = async () => d;
    f.client._requestV3 = async path => path === '/masterchainInfo' ? i : {transactions:f.transactions};
    await assert.rejects(settleMainnetRewards(f), { code:'CHAIN_EVIDENCE_MISMATCH' });
    assert.equal(f.db.dump(), before);
  }
});

test('mainnet settlement and deposits both require a finalized, non-emulated, successful transaction', async () => {
  const f = await reviewed('airdrop');
  const before = f.db.dump();
  for (const [index, original] of f.transactions.entries()) {
    for (const alter of [
      tx => { tx.finality = 'pending'; },
      tx => { delete tx.finality; },
      tx => { tx.emulated = true; },
      tx => { delete tx.emulated; },
      tx => { tx.description.compute_ph.success = false; },
      tx => { tx.description.compute_ph.exit_code = 1; },
      tx => { delete tx.description.compute_ph.exit_code; },
      tx => { tx.description.action.success = false; },
      tx => { tx.description.action.result_code = 1; },
      tx => { delete tx.description.action.result_code; },
      tx => { tx.mc_block_seqno = f.indexed.last.seqno + 1; },
    ]) {
      const tx = structuredClone(original);
      alter(tx);
      f.transactions[index] = tx;
      await assert.rejects(settleMainnetRewards(f), { code:'INCOMPLETE_CHAIN_HISTORY' });
      assert.equal(f.db.dump(), before);
    }
    f.transactions[index] = original;
  }
});

test('the lower verified head bounds the scan, and head advancement alone preserves a review', async () => {
  const f = await reviewed();
  const before = f.db.dump();
  f.direct.result.last.seqno = 99;
  await assert.rejects(settleMainnetRewards(f), { code:'INCOMPLETE_CHAIN_HISTORY' });
  assert.equal(f.db.dump(), before);
  f.direct.result.last.seqno = 200;
  f.indexed.last.seqno = 201;
  const result = await settleMainnetRewards(f);
  assert.equal(result.evidenceHash, f.expectedEvidenceHash);
  assert.equal(result.creditedCount, 1);
});
