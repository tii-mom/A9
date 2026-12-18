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
  client._requestV3 = async (path) => {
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
