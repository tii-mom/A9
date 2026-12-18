import test from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient } from '../src/toncenter.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import { createApiRouter } from '../src/api.mjs';
import { issueAdminSession } from '../src/admin-session.mjs';

test('Quest Card stake proof matches a finalized TicketAddStake to the exact server intent', async () => {
  const rc = '0:' + '1'.repeat(64);
  const walletAddress = '0:' + '2'.repeat(64);
  const ticketAddress = '0:' + '3'.repeat(64);
  const controllerJettonWallet = '0:' + '6'.repeat(64);
  const jettonMaster = '0:' + '7'.repeat(64);
  const hash = 'a'.repeat(64);
  const upstreamHash = 'b'.repeat(64);
  const messageHash = 'c'.repeat(64);
  const intent = { intentId: 'qsi_000000000123', walletAddress, roundId: 5, amountRaw: '100000000000', createdAt: 100 };
  const bits = (value, width) => BigInt(value).toString(2).padStart(width, '0');
  const body = await serializeBoc(cellFromBits(bits(0x52540301, 32) + bits(0x123, 64) + bits(5, 32) + bits(intent.amountRaw, 64) + '0'));
  const notificationBody = await serializeBoc(cellFromBits(
    bits(0x7362d09c, 32) + bits(0x123, 64) + bits(8, 4) + bits(intent.amountRaw, 64)
      + bits(2, 2) + bits(0, 1) + bits(0, 8) + bits(BigInt(`0x${'2'.repeat(64)}`), 256) + '0',
  ));
  const transaction = {
    account: ticketAddress, now: 95, hash, mc_block_seqno: 44,
    lt: '200', trace_id: 'd'.repeat(64), finality: 'finalized', emulated: false,
    description: { aborted: false, compute_ph: { success: true, exit_code: 0 }, action: { success: true, result_code: 0 } },
    in_msg: { source: rc, destination: ticketAddress, hash: messageHash, bounced: false, message_content: { body } },
  };
  const upstream = {
    account: rc, now: 95, hash: upstreamHash, mc_block_seqno: 43,
    lt: '100', trace_id: 'd'.repeat(64), finality: 'finalized', emulated: false,
    description: { aborted: false, compute_ph: { success: true, exit_code: 0 }, action: { success: true, result_code: 0 } },
    in_msg: { source: controllerJettonWallet, destination: rc, hash: 'e'.repeat(64), bounced: false, message_content: { body: notificationBody } },
    out_msgs: [{ source: rc, destination: ticketAddress, bounced: false, hash: messageHash, message_content: { body } }],
  };
  const client = new TonCenterClient({ apiBase: 'https://example.invalid/api/v2' });
  client.fetchUserJettonWallet = async (master, owner) => {
    assert.equal(master, jettonMaster);
    assert.equal(owner, rc);
    return { jettonWallet: controllerJettonWallet };
  };
  client.fetchUserTicket = async (_rc, owner, round) => {
    assert.equal(owner, walletAddress);
    assert.equal(round, intent.roundId);
    return { ticketAddress, roundId: round, amountRaw: intent.amountRaw, snapshotSeqno: 44 };
  };
  let indexed = transaction;
  client._requestV3 = async (path) => {
    if (path.startsWith('/transactionsByMessage?')) {
      assert.match(path, new RegExp('msg_hash=' + messageHash));
      return { transactions: [upstream] };
    }
    assert.match(path, /start_utime=40/);
    assert.match(path, /account=0%3A333/);
    return { transactions: [indexed] };
  };
  assert.deepEqual(await client.verifyQuestCardStake(rc, intent, jettonMaster), { verified: true, txHash: hash });
  // A matching opcode and amount cannot compensate for contradictory receipt
  // metadata. Every malformed hop must remain unverified.
  for (const [label, patch] of [
    ['pending ticket', (tx) => { tx.finality = 'pending'; }],
    ['missing finality', (tx) => { delete tx.finality; }],
    ['emulated ticket', (tx) => { tx.emulated = true; }],
    ['missing emulation flag', (tx) => { delete tx.emulated; }],
    ['compute failure', (tx) => { tx.description.compute_ph.success = false; }],
    ['compute exit code', (tx) => { tx.description.compute_ph.exit_code = 5; }],
    ['action result code', (tx) => { tx.description.action.result_code = 5; }],
    ['ticket destination mismatch', (tx) => { tx.in_msg.destination = rc; }],
    ['ticket newer than snapshot', (tx) => { tx.mc_block_seqno = 45; }],
    ['malformed ticket hash', (tx) => { tx.hash = Buffer.from(hash, 'hex').toString('base64') + '!'; }],
  ]) {
    indexed = structuredClone(transaction);
    patch(indexed);
    assert.deepEqual(await client.verifyQuestCardStake(rc, intent, jettonMaster), { verified: false }, label);
  }
  indexed = transaction;
  // An indexed ticket with a contradictory parent is unresolved. Do not let the
  // caller treat a broken link as the absence of a payment.
  const originalRequest = client._requestV3;
  for (const [label, patch] of [
    ['controller finality mismatch', (ctl) => { ctl.finality = 'pending'; }],
    ['emulated controller', (ctl) => { ctl.emulated = true; }],
    ['controller block after ticket', (ctl) => { ctl.mc_block_seqno = 45; }],
    ['controller time after ticket', (ctl) => { ctl.now = 96; }],
    ['controller LT not earlier', (ctl) => { ctl.lt = transaction.lt; }],
    ['controller hash missing', (ctl) => { ctl.hash = ''; }],
    ['controller message hash malformed', (ctl) => { ctl.in_msg.hash = 'bad'; }],
    ['controller transfer destination mismatch', (ctl) => { ctl.in_msg.destination = ticketAddress; }],
    ['ticket output hash mismatch', (ctl) => { ctl.out_msgs[0].hash = 'f'.repeat(64); }],
    ['ticket output source mismatch', (ctl) => { ctl.out_msgs[0].source = walletAddress; }],
    ['duplicate linked output', (ctl) => { ctl.out_msgs.push(ctl.out_msgs[0]); }],
    ['output body mismatch', (ctl) => { ctl.out_msgs[0].message_content.body = notificationBody; }],
    ['trace mismatch', (ctl) => { ctl.trace_id = 'e'.repeat(64); }],
  ]) {
    const controllerTx = structuredClone(upstream);
    patch(controllerTx);
    client._requestV3 = async (path) => path.startsWith('/transactionsByMessage?')
      ? { transactions: [controllerTx] } : originalRequest(path);
    await assert.rejects(client.verifyQuestCardStake(rc, intent, jettonMaster), /Stake controller message linkage unavailable/, label);
  }
  client._requestV3 = originalRequest;
  assert.deepEqual(await client.verifyQuestCardStake(rc, { ...intent, intentId: 'qsi_000000000124' }, jettonMaster), { verified: false });
  assert.deepEqual(await client.verifyQuestCardStake(rc, { ...intent, amountRaw: '100000000001' }, jettonMaster), { verified: false });
  indexed = { ...transaction, mc_block_seqno: undefined };
  assert.deepEqual(await client.verifyQuestCardStake(rc, intent, jettonMaster), { verified: false });
  indexed = { ...transaction, in_msg: { ...transaction.in_msg, source: walletAddress } };
  assert.deepEqual(await client.verifyQuestCardStake(rc, intent, jettonMaster), { verified: false });
  const foreignPayer = { ...upstream, in_msg: { ...upstream.in_msg, message_content: { body: await serializeBoc(cellFromBits(
    bits(0x7362d09c, 32) + bits(0x123, 64) + bits(8, 4) + bits(intent.amountRaw, 64)
      + bits(2, 2) + bits(0, 1) + bits(0, 8) + bits(BigInt(`0x${'3'.repeat(64)}`), 256) + '0',
  )) } } };
  client._requestV3 = async (path) => path.startsWith('/transactionsByMessage?')
    ? { transactions: [foreignPayer] } : { transactions: [transaction] };
  assert.deepEqual(await client.verifyQuestCardStake(rc, intent, jettonMaster), { verified: false });

  const db = createSqliteD1(MIGRATIONS);
  const ticketHistory = Array.from({ length: 251 }, (_, index) => ({
    ...transaction, lt: String(index + 1), hash: index === 250 ? hash : (index + 1).toString(16).padStart(64, '0'),
    ...(index < 250 && { in_msg: { source: walletAddress } }),
  }));
  const indexedFetch = async (path) => {
    if (path.startsWith('/transactionsByMessage?')) return { transactions: [upstream] };
    const from = Number(new URL(path, 'https://fixture.invalid').searchParams.get('start_lt') || 1);
    return { transactions: ticketHistory.slice(from - 1, from - 1 + 50) };
  };
  client._requestV3 = indexedFetch;
  await assert.rejects(client.verifyQuestCardStake(rc, intent, jettonMaster, db), { code: 'ONCHAIN_SCAN_INCOMPLETE' });
  const restarted = new TonCenterClient({ apiBase: 'https://fixture.invalid' });
  restarted.fetchUserJettonWallet = client.fetchUserJettonWallet;
  restarted.fetchUserTicket = client.fetchUserTicket;
  restarted._requestV3 = indexedFetch;
  assert.deepEqual(await restarted.verifyQuestCardStake(rc, intent, jettonMaster, db), { verified: true, txHash: hash });
  assert.equal((await db.prepare("SELECT count(*) n FROM quest_card_events WHERE event_type='STAKE_PROOF_SCAN'").first()).n, 0);
});

test('prepared stake survives closing the app and TTL, then finalizes through Worker reconciliation', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const walletAddress = '0:' + '4'.repeat(64);
  let proof = { verified: false };
  const engine = new D1QuestCardEngine({
    db,
    requireOnchainVerification: true,
    stakeDepositVerifier: async () => proof,
  });
  const card = await engine.mintCard({ userId: '431', walletAddress, tier: 'T1' }, 100);
  const intent = await engine.createStakeIntent({ userId: '431', walletAddress, roundId: 7, cardIds: [card.cardId] }, 101);
  await engine.prepareStakeSigning({ intentId: intent.intentId, userId: '431', walletAddress }, 102);
  await engine.reconcilePreparedStakes(2000);
  const pending = await db.prepare('SELECT status FROM quest_card_stake_intents WHERE intent_id = ?').bind(intent.intentId).first();
  assert.equal(pending.status, 'PENDING');

  proof = { verified: true, txHash: 'b'.repeat(64) };
  const restarted = new D1QuestCardEngine({ db, requireOnchainVerification: true, stakeDepositVerifier: async () => proof });
  let absenceChecks = 0;
  await restarted.reconcilePreparedStakes(2100, {
    verifyNoPayment: async () => {
      absenceChecks += 1;
      return { state: 'FINAL_NO_PAYMENT', coveredThrough: 2100 };
    },
  });
  assert.equal(absenceChecks, 0, 'a finalized deposit takes priority over the no-payment scan');
  const recovered = await restarted.verifyStakeIntent({ intentId: intent.intentId, userId: '431' }, 2101);
  assert.equal(recovered.alreadyVerified, true);
  assert.equal(recovered.stakeTxHash, proof.txHash);
});

test('expired prepared stake releases cards only after complete no-payment proof', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const walletAddress = '0:' + '5'.repeat(64);
  const engine = new D1QuestCardEngine({
    db,
    requireOnchainVerification: true,
    stakeDepositVerifier: async () => ({ verified: false }),
  });
  const userId = '432';
  const card = await engine.mintCard({ userId, walletAddress, tier: 'T1' }, 100);
  const intent = await engine.createStakeIntent({ userId, walletAddress, roundId: 7, cardIds: [card.cardId] }, 101);
  const preparation = await engine.prepareStakeSigning({ intentId: intent.intentId, userId, walletAddress }, 102);
  const { expiresAt } = preparation;
  const intentStatus = () => db.prepare('SELECT status FROM quest_card_stake_intents WHERE intent_id = ?').bind(intent.intentId).first();
  const cardStatus = () => db.prepare('SELECT status, locked_round_id FROM quest_cards WHERE card_id = ?').bind(card.cardId).first();
  await engine.reconcilePreparedStakes(expiresAt + 31, { verifyNoPayment: async () => ({ state: 'PENDING' }) });
  assert.equal((await intentStatus()).status, 'PENDING');
  assert.deepEqual(await cardStatus(), { status: 'LOCKED_IN_ROUND', locked_round_id: 7 });

  await engine.reconcilePreparedStakes(expiresAt + 62, {
    verifyNoPayment: async (args) => {
      assert.deepEqual(args, { senderAddress: walletAddress, minUtime: 101, expiresAt, stakeIntentId: intent.intentId });
      return { state: 'FINAL_NO_PAYMENT', coveredThrough: expiresAt };
    },
  });
  assert.equal((await intentStatus()).status, 'PENDING');
  await engine.reconcilePreparedStakes(expiresAt + 93, {
    verifyNoPayment: async () => ({ state: 'FINAL_NO_PAYMENT', coveredThrough: expiresAt + 1 }),
  });
  assert.equal((await intentStatus()).status, 'EXPIRED');
  assert.deepEqual(await cardStatus(), { status: 'OWNED', locked_round_id: null });
});

test('admin stake review requires final proof and atomically releases the original card with audit', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const walletAddress = '0:' + '8'.repeat(64);
  let proof = { state: 'PENDING' };
  const engine = new D1QuestCardEngine({ db, requireOnchainVerification: true,
    stakeDepositVerifier: async () => ({ verified: false }), noPaymentVerifier: async () => proof });
  const card = await engine.mintCard({ userId: '433', walletAddress, tier: 'T1' }, 100);
  const intent = await engine.createStakeIntent({ userId: '433', walletAddress, roundId: 7, cardIds: [card.cardId] }, 101);
  const prepared = await engine.prepareStakeSigning({ intentId: intent.intentId, userId: '433', walletAddress }, 102);
  const now = Math.max(prepared.expiresAt, 402) + 86401;
  await db.prepare("UPDATE quest_card_stake_intents SET expires_at = NULL, status = 'REVIEW' WHERE intent_id = ?")
    .bind(intent.intentId).run();
  assert.ok((await engine.hasActiveObligations({ userId: '433' }, now)).reasons.includes(`stake_intent:${intent.intentId}:REVIEW`));
  const mine = await engine.listUserCards('433', {}, now);
  assert.equal(mine.pendingStakeIntents[0].status, 'PENDING');
  assert.equal(mine.pendingStakeIntents[0].reconciliationStatus, 'REVIEW');
  const write = await issueAdminSession(db, { operatorId: 'stake-operator', scope: 'admin:write', nowSec: now - 1 });
  const route = createApiRouter({ env: { A9_NETWORK: 'testnet' }, identityStore: { db }, questCardEngine: engine,
    stateStore: { getProtocolState: () => ({}), listRounds: () => [], getTiming: () => ({}) } });
  const call = () => route({ method: 'POST', pathname: `/api/admin/cards/stake-intents/${intent.intentId}/resolve-no-payment`,
    headers: { 'x-a9-admin-session': write.token }, body: {}, nowSec: now });
  const originalVerifier = engine.stakeDepositVerifier;
  engine.stakeDepositVerifier = async () => { throw Object.assign(new Error(), { code: 'ONCHAIN_SCAN_INCOMPLETE' }); };
  const scanning = await call();
  assert.equal(scanning.status, 409);
  assert.equal(scanning.body.error.code, 'ONCHAIN_SCAN_INCOMPLETE');
  engine.stakeDepositVerifier = async () => { throw new Error('provider unavailable'); };
  assert.equal((await call()).status, 503);
  engine.stakeDepositVerifier = originalVerifier;
  assert.notEqual((await call()).status, 200);
  assert.equal((await db.prepare('SELECT status FROM quest_cards WHERE card_id = ?').bind(card.cardId).first()).status, 'LOCKED_IN_ROUND');
  proof = { state: 'FINAL_NO_PAYMENT', coveredThrough: now };
  assert.equal((await call()).status, 200);
  assert.equal((await db.prepare('SELECT status FROM quest_cards WHERE card_id = ?').bind(card.cardId).first()).status, 'OWNED');
  assert.equal((await db.prepare('SELECT status FROM quest_card_stake_intents WHERE intent_id = ?').bind(intent.intentId).first()).status, 'EXPIRED');
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE action = 'admin.cards.stake_review.resolve_no_payment'").first()).n, 1);
});

test('concurrent exact stake verification consumes the card and registers the chain transaction once', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const walletAddress = '0:' + '5'.repeat(64);
  const txHash = 'a'.repeat(64);
  let count = 0;
  let release;
  const bothVerifying = new Promise((resolve) => { release = resolve; });
  const engine = new D1QuestCardEngine({ db, requireOnchainVerification: true,
    stakeDepositVerifier: async () => {
      if (++count === 2) release();
      await bothVerifying;
      return { verified: true, txHash };
    },
  });
  const userId = 'concurrent';
  const card = await engine.mintCard({ userId, walletAddress, tier: 'T1' }, 100);
  const { intentId } = await engine.createStakeIntent({ userId, walletAddress, roundId: 7, cardIds: [card.cardId] }, 101);
  await engine.prepareStakeSigning({ intentId, userId, walletAddress }, 102);
  const results = await Promise.all([engine.verifyStakeIntent({ intentId }, 103), engine.verifyStakeIntent({ intentId }, 103)]);
  assert.deepEqual(results.map((r) => r.alreadyVerified).sort(), [false, true]);
  assert.ok(results.every((r) => r.stakeTxHash === txHash));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM quest_card_events WHERE event_type='STAKE_VERIFIED'").first()).n, 1);
});

test('exchange encodings share one D1 receipt key, including historical lowercase Base64', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db });
  const bytes = Buffer.alloc(32, 251);
  const base64 = bytes.toString('base64');
  const hex = bytes.toString('hex');
  await db.batch(engine._claimTxHashStmts([base64], 'FUSE', 'new', 1));
  for (const key of [bytes.toString('base64url'), hex.toUpperCase(), '0x' + hex]) {
    await assert.rejects(engine._assertTxHashesUnusedD1(key), { code: 'TX_HASH_ALREADY_USED' });
  }
  await engine._assertTxHashesUnusedD1(base64.replace('v', 'V'));
  await db.prepare('UPDATE quest_card_used_tx_hashes SET tx_hash = ?').bind(base64.toLowerCase()).run();
  await assert.rejects(engine._assertTxHashesUnusedD1(hex), { code: 'TX_HASH_ALREADY_USED' });
  await assert.rejects(db.batch(engine._claimTxHashStmts(hex, 'FUSE', 'second', 2)), /UNIQUE/i);
});
