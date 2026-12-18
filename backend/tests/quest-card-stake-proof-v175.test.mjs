import test from 'node:test';
import assert from 'node:assert/strict';
import { TonCenterClient } from '../src/toncenter.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { createSqliteD1, MIGRATIONS } from './helpers/test-env.mjs';
import { cellFromBits, serializeBoc } from '../src/ton-cell.mjs';
import {
  encodeMessage, encodeAddressBits, pinnedTicketAddress,
} from '../src/v175/index.mjs';

const RC = '0:' + '1'.repeat(64);
const OWNER = '0:' + '2'.repeat(64);
const OTHER_OWNER = '0:' + '9'.repeat(64);
const MASTER = '0:' + '5'.repeat(64);
const CONTROLLER_WALLET = '0:' + '6'.repeat(64);
const ROUND = 5;
const SEQ = 7;
const AMOUNT = 100000000000n;
const INTENT_ID = 'qsi_000000000123';
const QUERY_ID = BigInt('0x' + INTENT_ID.slice(4));
const DEPOSIT_ID = (BigInt(ROUND) << 32n) | BigInt(SEQ);
const TICKET_TX_HASH = 'a'.repeat(64);
const UPSTREAM_TX_HASH = 'b'.repeat(64);
const TICKET_MSG_HASH = 'c'.repeat(64);
const ACK_TX_HASH = 'e'.repeat(64);
const ACK_MSG_HASH = 'f'.repeat(64);
const TRACE_ID = 'd'.repeat(64);
const bits = (value, width) => BigInt(value).toString(2).padStart(width, '0');

const baseTx = (account, hash, lt, block, now, { aborted = false, computeSuccess = true, exitCode = 0, actionSuccess = true } = {}) => ({
  account, hash, lt: String(lt), now, mc_block_seqno: block, trace_id: TRACE_ID,
  finality: 'finalized', emulated: false,
  description: {
    aborted,
    compute_ph: { success: computeSuccess, exit_code: exitCode },
    action: { success: actionSuccess, result_code: 0 },
  },
});

async function buildFixture(overrides = {}) {
  const ticketKey = overrides.ticketKey || await pinnedTicketAddress({ rc: RC, owner: OWNER, roundId: ROUND });
  const queryId = overrides.queryId ?? QUERY_ID;
  const amountRaw = overrides.amountRaw ?? AMOUNT;
  const stakeFields = {
    queryId,
    depositId: overrides.depositId ?? DEPOSIT_ID,
    roundId: overrides.bodyRoundId ?? ROUND,
    amountRaw: overrides.bodyAmount ?? amountRaw,
    isEarly: true,
    owner: overrides.bodyOwner ?? OWNER,
  };
  const stakeBody = await serializeBoc(encodeMessage('TicketAddStake', stakeFields));
  const ackFields = {
    queryId,
    depositId: overrides.ackDepositId ?? stakeFields.depositId,
    roundId: overrides.ackRoundId ?? ROUND,
    owner: overrides.ackOwner ?? OWNER,
  };
  const ackBody = await serializeBoc(encodeMessage('TicketAddStakeAck', ackFields));
  const settledBody = await serializeBoc(encodeMessage('TicketDepositSettled', {
    depositId: overrides.settledDepositId ?? stakeFields.depositId,
  }));
  const notificationBody = await serializeBoc(cellFromBits(
    bits(0x7362d09c, 32) + bits(queryId, 64) + bits(8, 4) + bits(amountRaw, 64)
      + encodeAddressBits(overrides.payer ?? OWNER) + '0',
  ));

  const ticketTx = {
    ...baseTx(ticketKey, overrides.ticketHash ?? TICKET_TX_HASH, 200, 44, 95, overrides.ticketTx),
    in_msg: {
      source: RC, destination: ticketKey, hash: TICKET_MSG_HASH, bounced: false,
      message_content: { body: stakeBody },
    },
    out_msgs: overrides.noAckEmitted ? [] : [{
      source: ticketKey, destination: RC, hash: ACK_MSG_HASH, bounced: false,
      message_content: { body: ackBody },
    }],
  };
  const upstream = {
    ...baseTx(RC, UPSTREAM_TX_HASH, 100, 43, 95),
    in_msg: {
      source: CONTROLLER_WALLET, destination: RC, hash: '1'.repeat(64), bounced: false,
      message_content: { body: notificationBody },
    },
    out_msgs: [{
      source: RC, destination: ticketKey, hash: TICKET_MSG_HASH, bounced: false,
      message_content: { body: stakeBody },
    }],
  };
  const ackTx = {
    ...baseTx(RC, overrides.ackTxHash ?? ACK_TX_HASH, 300, 45, 96, overrides.ackTx),
    in_msg: {
      source: overrides.ackTxSource ?? ticketKey, destination: RC, hash: ACK_MSG_HASH, bounced: false,
      message_content: { body: ackBody },
    },
    out_msgs: overrides.noSettledOut ? [] : [{
      source: RC, destination: ticketKey, hash: '2'.repeat(64), bounced: false,
      message_content: { body: settledBody },
    }],
  };
  const state = {
    direct: { ok: true, result: { init: { workchain: -1, root_hash: 'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk=' },
      last: { workchain: -1, seqno: 50 } } },
    indexed: { last: { workchain: -1, seqno: 50, global_id: -239 } },
    ticketRows: overrides.ticketRows ?? [ticketTx],
    upstream,
    ackEnvelope: overrides.ackEnvelope ?? { transactions: [ackTx] },
  };
  const client = new TonCenterClient({
    apiBase: 'https://example.invalid/api/v2', protocolVersion: 'v17.5',
    fetchImpl: () => assert.fail('network disabled'),
  });
  client.fetchUserJettonWallet = async (master, owner) => {
    assert.equal(master, MASTER);
    assert.equal(owner, RC);
    return { jettonWallet: CONTROLLER_WALLET };
  };
  client.fetchUserTicket = async (_rc, owner, round) => {
    assert.equal(owner, OWNER);
    assert.equal(round, ROUND);
    return {
      ticketAddress: ticketKey, ticketAddressRaw: ticketKey,
      rc: RC, owner: OWNER, roundId: ROUND, amountRaw: String(amountRaw),
    };
  };
  client._request = async path => {
    assert.equal(path, '/getMasterchainInfo');
    return state.direct;
  };
  client._requestV3 = async (path) => {
    if (path === '/masterchainInfo') return state.indexed;
    const url = new URL(path, 'https://fixture.invalid');
    if (url.pathname === '/transactions') return { transactions: state.ticketRows };
    if (url.pathname === '/transactionsByMessage') {
      const hash = url.searchParams.get('msg_hash');
      const direction = url.searchParams.get('direction');
      if (direction === 'out' && hash === TICKET_MSG_HASH) return { transactions: [state.upstream] };
      if (direction === 'in' && hash === ACK_MSG_HASH) return state.ackEnvelope;
    }
    throw new Error(`unexpected v3 path ${path}`);
  };
  const intent = {
    intentId: overrides.intentId ?? INTENT_ID, walletAddress: OWNER, roundId: ROUND,
    amountRaw: String(amountRaw), createdAt: 100,
  };
  return { client, state, intent, ticketKey, ackTx };
}

test('v17.5 StakeProof: 524-bit TicketAddStake + delivered ACK + TicketDepositSettled verifies once', async () => {
  const { client, intent } = await buildFixture();
  const result = await client.verifyQuestCardStake(RC, intent, MASTER);
  assert.deepEqual(result, {
    verified: true, txHash: TICKET_TX_HASH, ackTxHash: ACK_TX_HASH,
    depositId: DEPOSIT_ID.toString(), status: 'CONFIRMED',
  });
});

test('v17.5 StakeProof: wrong owner, zero/incorrect depositId and wrong ticket address never verify', async () => {
  {
    const { client, intent } = await buildFixture({ bodyOwner: OTHER_OWNER });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.rejected, true);
    assert.equal(result.reason, 'STAKE_MESSAGE_MISMATCH');
  }
  {
    const wrongHigh = (BigInt(ROUND + 1) << 32n) | BigInt(SEQ);
    const { client, intent } = await buildFixture({ depositId: wrongHigh });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.rejected, true);
  }
  {
    const zeroLow = BigInt(ROUND) << 32n;
    const { client, intent } = await buildFixture({ depositId: zeroLow });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.rejected, true);
  }
  {
    const { client, intent, ticketKey } = await buildFixture();
    client.fetchUserTicket = async () => ({
      ticketAddress: '0:' + '8'.repeat(64), ticketAddressRaw: ticketKey,
      rc: RC, owner: OWNER, roundId: ROUND, amountRaw: String(AMOUNT),
    });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.deepEqual(result, { verified: false, reason: 'TICKET_ADDRESS_MISMATCH' });
  }
});

test('v17.5 StakeProof: delayed ACK stays pending and verifies only after controller settlement', async () => {
  const { client, state, intent } = await buildFixture({ ackEnvelope: { transactions: [] } });
  const pending = await client.verifyQuestCardStake(RC, intent, MASTER);
  assert.equal(pending.verified, false);
  assert.equal(pending.pending, true);
  assert.equal(pending.status, 'ACK_PENDING');
  assert.equal(pending.reason, 'ACK_DELIVERY_PENDING');
  assert.equal(pending.ticketTxHash, TICKET_TX_HASH);
  assert.equal(pending.depositId, DEPOSIT_ID.toString());

  const full = await buildFixture();
  state.ackEnvelope = full.state.ackEnvelope;
  const confirmed = await client.verifyQuestCardStake(RC, intent, MASTER);
  assert.equal(confirmed.verified, true);
  assert.equal(confirmed.status, 'CONFIRMED');
  assert.equal(confirmed.ackTxHash, ACK_TX_HASH);
});

test('v17.5 StakeProof: missing/replayed ACK or unprocessed ACK never verifies', async () => {
  {
    const { client, intent } = await buildFixture({ noAckEmitted: true });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.pending, true);
    assert.equal(result.reason, 'ACK_NOT_FOUND');
  }
  {
    // A stale ACK for another depositId cannot confirm this deposit.
    const { client, intent } = await buildFixture({ ackDepositId: DEPOSIT_ID + 1n });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.pending, true);
    assert.equal(result.reason, 'ACK_NOT_FOUND');
  }
  {
    const { client, intent } = await buildFixture({ ackTx: { aborted: true } });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.pending, true);
    assert.equal(result.reason, 'ACK_TX_UNCONFIRMED');
  }
  {
    const { client, intent } = await buildFixture({ noSettledOut: true });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.pending, true);
    assert.equal(result.reason, 'ACK_NOT_PROCESSED');
  }
});

test('v17.5 StakeProof: bounced ticket sample and acceptance-only history never verify', async () => {
  {
    const { client, intent } = await buildFixture({ ticketTx: { aborted: true } });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.rejected, true);
    assert.equal(result.reason, 'STAKE_TICKET_FAILED');
  }
  {
    const { client, intent } = await buildFixture({
      ticketTx: { computeSuccess: false, exitCode: 237 },
    });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.equal(result.verified, false);
    assert.equal(result.rejected, true);
    assert.equal(result.reason, 'STAKE_TICKET_FAILED');
  }
  {
    // Controller acceptance existed (upstream fixture), but no ticket credit.
    const { client, intent } = await buildFixture({ ticketRows: [] });
    const result = await client.verifyQuestCardStake(RC, intent, MASTER);
    assert.deepEqual(result, { verified: false });
  }
});

test('v17.5 StakeProof: engine keeps accepted/ticket-booked stake pending until ACK confirms, then consumes cards', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({ db, requireOnchainVerification: true });
  const card = await engine.mintCard({ userId: '701', walletAddress: OWNER, tier: 'T1' }, 100);
  const intent = await engine.createStakeIntent({ userId: '701', walletAddress: OWNER, roundId: ROUND, cardIds: [card.cardId] }, 101);
  await engine.prepareStakeSigning({ intentId: intent.intentId, userId: '701', walletAddress: OWNER }, 102);
  const queryId = BigInt('0x' + intent.intentId.slice(4));
  const fixture = await buildFixture({
    intentId: intent.intentId, queryId, amountRaw: BigInt(intent.totalFaceRaw),
    ackEnvelope: { transactions: [] },
  });
  engine.stakeDepositVerifier = args => fixture.client.verifyQuestCardStake(RC, args, MASTER);
  await assert.rejects(
    engine.verifyStakeIntent({ intentId: intent.intentId, userId: '701' }, 110),
    (error) => error.code === 'ONCHAIN_TX_PENDING' && error.status === 409
      && /待票据确认/.test(error.message) && error.proofStatus === 'ACK_PENDING',
  );
  assert.equal((await db.prepare('SELECT status FROM quest_card_stake_intents WHERE intent_id = ?')
    .bind(intent.intentId).first()).status, 'PENDING');
  assert.equal((await db.prepare('SELECT status FROM quest_cards WHERE card_id = ?')
    .bind(card.cardId).first()).status, 'LOCKED_IN_ROUND');

  // Delayed ACK arrives: controller settled the deposit, proof now confirms.
  const confirmed = await buildFixture({
    intentId: intent.intentId, queryId, amountRaw: BigInt(intent.totalFaceRaw),
  });
  fixture.state.ackEnvelope = confirmed.state.ackEnvelope;
  const verified = await engine.verifyStakeIntent({ intentId: intent.intentId, userId: '701' }, 120);
  assert.equal(verified.status, 'VERIFIED');
  assert.equal(verified.stakeTxHash, TICKET_TX_HASH);
  assert.equal((await db.prepare('SELECT status FROM quest_cards WHERE card_id = ?')
    .bind(card.cardId).first()).status, 'CONSUMED');
});

test('v17.5 StakeProof: rejected/bounced proof cannot be marked verified and blocks no-payment release', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const engine = new D1QuestCardEngine({
    db, requireOnchainVerification: true,
    stakeDepositVerifier: async () => ({
      verified: false, rejected: true, status: 'REJECTED', reason: 'STAKE_TICKET_FAILED',
    }),
    noPaymentVerifier: async () => ({ state: 'FINAL_NO_PAYMENT', coveredThrough: 300000 }),
  });
  const card = await engine.mintCard({ userId: '702', walletAddress: OWNER, tier: 'T1' }, 100);
  const intent = await engine.createStakeIntent({ userId: '702', walletAddress: OWNER, roundId: ROUND, cardIds: [card.cardId] }, 101);
  await engine.prepareStakeSigning({ intentId: intent.intentId, userId: '702', walletAddress: OWNER }, 102);
  await assert.rejects(
    engine.verifyStakeIntent({ intentId: intent.intentId, userId: '702' }, 110),
    (error) => error.code === 'ONCHAIN_TX_PENDING' && /退回/.test(error.message),
  );
  assert.equal((await db.prepare('SELECT status FROM quest_cards WHERE card_id = ?')
    .bind(card.cardId).first()).status, 'LOCKED_IN_ROUND');
  await db.prepare("UPDATE quest_card_stake_intents SET status = 'REVIEW', expires_at = NULL, signing_prepared_at = 1 WHERE intent_id = ?")
    .bind(intent.intentId).run();
  await assert.rejects(
    engine.resolvePreparedStakeNoPayment({
      intentId: intent.intentId, nowSec: 200000,
      audit: { scope: 'admin:write', operatorId: 'op', path: '/x', method: 'POST', jti: 'j1', createdAt: 1 },
    }),
    { code: 'STAKE_PAYMENT_UNRESOLVED', status: 409 },
  );
});

test('v17.5 StakeProof: confirmed proof consumes cards once and rejects replayed tx hash across intents', async () => {
  const db = createSqliteD1(MIGRATIONS);
  const walletA = OWNER;
  const walletB = '0:' + '4'.repeat(64);
  const txHash = '7'.repeat(64);
  const proofs = new Map();
  const engine = new D1QuestCardEngine({
    db, requireOnchainVerification: true,
    stakeDepositVerifier: async ({ intentId }) => proofs.get(intentId) || { verified: false },
  });
  const cardA = await engine.mintCard({ userId: '801', walletAddress: walletA, tier: 'T1' }, 100);
  const cardB = await engine.mintCard({ userId: '802', walletAddress: walletB, tier: 'T1' }, 100);
  const intentA = await engine.createStakeIntent({ userId: '801', walletAddress: walletA, roundId: ROUND, cardIds: [cardA.cardId] }, 101);
  const intentB = await engine.createStakeIntent({ userId: '802', walletAddress: walletB, roundId: ROUND, cardIds: [cardB.cardId] }, 101);
  await engine.prepareStakeSigning({ intentId: intentA.intentId, userId: '801', walletAddress: walletA }, 102);
  await engine.prepareStakeSigning({ intentId: intentB.intentId, userId: '802', walletAddress: walletB }, 102);
  proofs.set(intentA.intentId, {
    verified: true, txHash, ackTxHash: ACK_TX_HASH, depositId: DEPOSIT_ID.toString(), status: 'CONFIRMED',
  });
  proofs.set(intentB.intentId, {
    verified: true, txHash, ackTxHash: ACK_TX_HASH, depositId: DEPOSIT_ID.toString(), status: 'CONFIRMED',
  });
  const verified = await engine.verifyStakeIntent({ intentId: intentA.intentId, userId: '801' }, 110);
  assert.equal(verified.status, 'VERIFIED');
  assert.equal(verified.alreadyVerified, false);
  const replay = await engine.verifyStakeIntent({ intentId: intentA.intentId, userId: '801' }, 111);
  assert.equal(replay.alreadyVerified, true);
  await assert.rejects(
    engine.verifyStakeIntent({ intentId: intentB.intentId, userId: '802' }, 112),
    { code: 'TX_HASH_ALREADY_USED', status: 409 },
  );
  assert.equal((await db.prepare('SELECT status FROM quest_cards WHERE card_id = ?').bind(cardB.cardId).first()).status, 'LOCKED_IN_ROUND');
  assert.equal((await db.prepare('SELECT status FROM quest_cards WHERE card_id = ?').bind(cardA.cardId).first()).status, 'CONSUMED');
});

test('v17.5: retry probe may change trace and queryId but cannot substitute the original payment', async () => {
  const { client, intent, state, ticketKey } = await buildFixture({ ackEnvelope: { transactions: [] } });
  const fields = { owner: OWNER, roundId: ROUND, depositId: DEPOSIT_ID, queryId: 9999n };
  const msg = async (source, destination, key, type) => ({
    source, destination, bounced: false, hash: key.repeat(64),
    message_content: { body: await serializeBoc(encodeMessage(type, fields)) },
  });
  const probe = await msg(RC, ticketKey, '3', 'TicketDepositAckReq');
  const reply = await msg(ticketKey, RC, '4', 'TicketAddStakeAck');
  const retryTx = (account, key, lt, in_msg, out) => ({
    ...baseTx(account, key.repeat(64), lt, 48, 98), trace_id: '8'.repeat(64), in_msg, out_msgs: [out],
  });
  const retry = retryTx(RC, '5', 400, await msg(OTHER_OWNER, RC, '0', 'RetryDepositAck'), probe);
  const request = retryTx(ticketKey, '6', 500, structuredClone(probe), reply);
  const ack = retryTx(RC, '7', 600, structuredClone(reply), (await buildFixture()).ackTx.out_msgs[0]);
  state.ticketRows.push(request);
  const rpc = client._requestV3;
  client._requestV3 = async path => {
    if (path.includes('msg_hash=' + probe.hash)) return { transactions: [retry] };
    if (path.includes('msg_hash=' + reply.hash)) return { transactions: [ack] };
    return rpc(path);
  };
  const check = () => client.verifyQuestCardStake(RC, intent, MASTER);
  assert.deepEqual(await check(), { verified: true, txHash: TICKET_TX_HASH, ackTxHash: ack.hash,
    depositId: DEPOSIT_ID.toString(), status: 'CONFIRMED' });
  retry.finality = 'pending';
  assert.equal((await check()).status, 'ACK_PENDING');
  retry.finality = 'finalized';
  ack.out_msgs[0].message_content.hash = '0'.repeat(64);
  assert.equal((await check()).status, 'ACK_PENDING');
  delete ack.out_msgs[0].message_content.hash;
  retry.in_msg.message_content.body = await serializeBoc(encodeMessage('RetryDepositAck', { ...fields, depositId: DEPOSIT_ID + 1n }));
  assert.equal((await check()).status, 'ACK_PENDING');
  state.ticketRows.shift();
  assert.equal((await check()).verified, false);
});

test('v17.5: Cron never releases a paid or disputed card on a contradictory absence scan, even after restart', async () => {
  for (const proof of [
    { verified: false, pending: true, status: 'ACK_PENDING' },
    { verified: false, rejected: true, status: 'REJECTED' },
    { verified: false, reason: 'TICKET_ADDRESS_MISMATCH' }, null,
  ]) {
    const db = createSqliteD1(MIGRATIONS);
    const create = value => new D1QuestCardEngine({ db, requireOnchainVerification: true, stakeDepositVerifier: async () => value });
    const engine = create(proof);
    const args = { userId: '904', walletAddress: OWNER };
    const card = await engine.mintCard({ ...args, tier: 'T1' }, 100);
    const intent = await engine.createStakeIntent({ ...args, roundId: ROUND, cardIds: [card.cardId] }, 101);
    await engine.prepareStakeSigning({ ...args, intentId: intent.intentId }, 102);
    let calls = 0;
    const verifyNoPayment = async () => { ++calls; return { state: 'FINAL_NO_PAYMENT', coveredThrough: 500000 }; };
    await engine.reconcilePreparedStakes(2000, { verifyNoPayment });
    const restarted = create(proof?.pending || proof?.rejected ? { verified: false } : proof);
    await restarted.reconcilePreparedStakes(200000, { verifyNoPayment });
    assert.equal(calls, 0);
    assert.equal((await db.prepare('SELECT status FROM quest_card_stake_intents').first()).status, 'REVIEW');
    assert.equal((await db.prepare('SELECT status FROM quest_cards').first()).status, 'LOCKED_IN_ROUND');
  }
});

test('v17.5: missing, ambiguous and oversized pending counts cannot open settlement', async () => {
  const { evaluateSettleGate } = await import('../src/v175/ops.mjs');
  for (const count of [null, undefined, false, '', ' ', [], [0], -1, 4294967296, 1.2]) {
    assert.throws(() => evaluateSettleGate({pendingDeposits:count}), { code:'INVALID_ROUND_VIEW' });
    assert.throws(() => evaluateSettleGate(count), { code:'INVALID_ROUND_VIEW' });
  }
  assert.equal(evaluateSettleGate('0').canSettleOrAbort, true);
});

test('v17.5 stake requires both network identities and the lower masterchain head, even when the ticket index is empty', async () => {
  const { client, intent, state } = await buildFixture();
  const verify = () => client.verifyQuestCardStake(RC, intent, MASTER);
  for (const [obj, key, value] of [[state.direct.result.init, 'root_hash', TRACE_ID],
    [state.indexed.last, 'global_id', -3], [state.direct.result, 'last', undefined],
    [state.indexed.last, 'seqno', 0], [state.direct, 'errors', ['conflict']]]) {
    const before = obj[key];
    obj[key] = value;
    assert.deepEqual(await verify(), { verified: false, reason: 'CHAIN_EVIDENCE_MISMATCH' });
    obj[key] = before;
  }
  for (const head of [state.direct.result.last, state.indexed.last]) {
    head.seqno = 44;
    assert.equal((await verify()).status, 'ACK_PENDING');
    head.seqno = 50;
  }
  assert.equal((await verify()).verified, true);
  state.ticketRows = [];
  state.indexed.last.global_id = -3;
  assert.deepEqual(await verify(), { verified: false, reason: 'CHAIN_EVIDENCE_MISMATCH' });
});
