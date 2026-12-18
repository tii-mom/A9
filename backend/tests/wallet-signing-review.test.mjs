import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewWalletTransaction } from '../src/wallet-signing-review.mjs';
import { buildA9FusionFeeTx, buildV15ClaimTx, buildV15StakeTx, buildV17EarlyExitTx } from '../src/vendor/v15-tx.js';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

test('server review reconstructs payment from the persisted order and fresh wallet state', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  const address = '0:' + '1'.repeat(64);
  const recipient = '0:' + '2'.repeat(64);
  const jetton = '0:' + '3'.repeat(64);
  await db.prepare(`INSERT INTO quest_card_paid_intents
    (intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind('qpi_a', address, address, address, 'FUSE', 'T1', 'fuse:T1:1', '5000000000', recipient, now, now + 300, '[]').run();
  const wallet = { walletKey: address, walletAddress: address, accountId: address, network: '-3' };
  const env = { A9_NETWORK: 'testnet', A9_CARD_FUSE_ENABLED: '1' };
  const tx = buildA9FusionFeeTx({ userJettonWallet: jetton, userAddress: address, teamWallet: recipient,
    fusionFeeA9Raw: '5000000000', memo: 'fuse:T1:1', queryId: 7n, network: 'testnet', expiresAt: now + 300 });
  let reads = 0;
  const userReader = async (_wallet, opts) => {
    assert.equal(opts.fresh, true);
    reads++;
    return { balanceAvailable: true, jettonWallet: jetton };
  };
  const context = { db, env, wallet, userReader, nowSec: now,
    body: { action: 'card_fuse', refId: 'qpi_a', queryId: '7', transaction: tx } };
  const result = await reviewWalletTransaction(context);
  assert.ok(result.intentId);
  assert.equal(reads, 1);
  const stored = await db.prepare('SELECT wallet_key, action, payload_hash FROM wallet_payment_intents WHERE intent_id = ?').bind(result.intentId).first();
  assert.equal(stored.wallet_key, address);
  assert.equal(stored.action, 'card_fuse');
  assert.match(stored.payload_hash, /^[a-f0-9]{64}$/);
  await assert.rejects(reviewWalletTransaction(context), /SIGNING_ORDER_RECHECK_REQUIRED/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM wallet_payment_intents').first()).total, 1);
  const tx8 = buildA9FusionFeeTx({ userJettonWallet: jetton, userAddress: address, teamWallet: recipient,
    fusionFeeA9Raw: '5000000000', memo: 'fuse:T1:1', queryId: 8n, network: 'testnet', expiresAt: now + 300 });
  const changedContext = { ...context, body: { ...context.body, queryId: '8', transaction: tx8 } };
  await assert.rejects(reviewWalletTransaction(changedContext), /SIGNING_ORDER_RECHECK_REQUIRED/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM wallet_payment_intents').first()).total, 1);
  const altered = { ...context, body: { ...context.body, transaction: structuredClone(tx) } };
  altered.body.transaction.messages[0].amount = '1';
  await assert.rejects(reviewWalletTransaction(altered), /SIGNING_TRANSACTION_MISMATCH/);
  await db.prepare('UPDATE wallet_payment_intents SET expires_at = ? WHERE intent_id = ?').bind(now - 1, result.intentId).run();
  await assert.rejects(reviewWalletTransaction(changedContext), /SIGNING_ORDER_RECHECK_REQUIRED/);
  const racedContext = { ...context, userReader: async () => {
    await db.prepare('UPDATE quest_card_paid_intents SET cancelled_at = ? WHERE intent_id = ?').bind(now, 'qpi_a').run();
    return { balanceAvailable: true, jettonWallet: jetton };
  } };
  await assert.rejects(reviewWalletTransaction(racedContext), /SIGNING_ORDER_RECHECK_REQUIRED/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM wallet_payment_intents').first()).total, 1);
});

test('official cap issues one signing intent and rejects exact or changed duplicates', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  const address = '0:' + '1'.repeat(64), recipient = '0:' + '2'.repeat(64), jetton = '0:' + '3'.repeat(64);
  await db.prepare(`INSERT INTO quest_card_paid_intents
    (intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,card_ids_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('qpi_cap', address, address, address, 'OFFICIAL_CAP', 'T4', 'cap:T4:1', '99900000000',
      recipient, now, now + 300, '[]').run();
  const wallet = { walletKey: address, walletAddress: address, accountId: address, network: '-3' };
  const env = { A9_NETWORK: 'testnet', A9_CARD_OFFICIAL_CAP_ENABLED: '1' };
  const userReader = async () => ({ balanceAvailable: true, jettonWallet: jetton });
  const makeBody = queryId => ({ action: 'official_cap', refId: 'qpi_cap', queryId: String(queryId),
    transaction: buildA9FusionFeeTx({ userJettonWallet: jetton, userAddress: address, teamWallet: recipient,
      fusionFeeA9Raw: '99900000000', memo: 'cap:T4:1', queryId: BigInt(queryId), network: 'testnet',
      expiresAt: now + 300 }) });
  const context = { db, env, wallet, userReader, nowSec: now, body: makeBody(9) };
  const first = await reviewWalletTransaction(context);
  assert.match(first.intentId, /^review:official_cap:/);
  await assert.rejects(reviewWalletTransaction(context), /SIGNING_ORDER_RECHECK_REQUIRED/);
  await assert.rejects(reviewWalletTransaction({ ...context, body: makeBody(10) }), /SIGNING_ORDER_RECHECK_REQUIRED/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM wallet_payment_intents').first()).total, 1);
});

test('retired discounted claims are rejected before wallet reads or intent creation', async () => {
  const now = Math.floor(Date.now() / 1000);
  const walletAddress = '0:' + '1'.repeat(64);
  const base = { db: { prepare() { assert.fail('unexpected intent write'); } }, userReader() { assert.fail('unexpected wallet read'); },
    env: { A9_NETWORK: 'testnet' }, wallet: { walletAddress }, nowSec: now };
  const body = { action: 'claim', roundId: 2, queryId: '7', transaction: { validUntil: now + 60, messages: [] } };
  await assert.rejects(reviewWalletTransaction({ ...base, body: { ...body, instantDiscount: true } }), { message: 'SIGNING_ACTION_DISABLED' });
  for (const invalid of [undefined, null, 'false', 'true']) {
    await assert.rejects(reviewWalletTransaction({ ...base, body: { ...body, instantDiscount: invalid } }), { message: 'INVALID_SIGNING_REQUEST' });
  }
});

test('claim targets the ticket derived from the verified wallet and selected round', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  const address = '0:' + '1'.repeat(64);
  const ticket = '0:' + '4'.repeat(64);
  const wallet = { walletKey: address, walletAddress: address, accountId: address, network: '-3' };
  const userReader = async (_wallet, opts) => {
    assert.deepEqual(opts, { roundIds: [2], fresh: true });
    return { ticketsAvailable: true, tickets: [{ roundId: 2, ticketAddress: ticket, pending: false, exited: false }] };
  };
  const tx = buildV15ClaimTx(ticket, 7n, { network: 'testnet' });
  const context = { db, env: { A9_NETWORK: 'testnet' }, wallet, userReader, nowSec: now,
    body: { action: 'claim', roundId: 2, instantDiscount: false, queryId: '7', transaction: tx } };
  assert.ok((await reviewWalletTransaction(context)).intentId);
  context.body.transaction.messages[0].address = '0:' + '5'.repeat(64);
  await assert.rejects(reviewWalletTransaction(context), /SIGNING_TRANSACTION_MISMATCH/);
});

test('legacy claim intent ignores queryId and rotates only after the ticket state changes', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  const owner = '0:' + '1'.repeat(64);
  const ticketAddress = '0:' + '4'.repeat(64);
  const wallet = { walletKey: owner, walletAddress: owner, accountId: owner, network: '-3' };
  const ticketState = {
    roundId: 2, ticketAddress, pending: false, exited: false, amountRaw: '1000000000000',
    principalDone: false, rewardClaimedRaw: '0', immediateClaimed: false, lockedClaimedRaw: '0',
  };
  const review = queryId => {
    const transaction = buildV15ClaimTx(ticketAddress, BigInt(queryId), { network: 'testnet' });
    transaction.validUntil = now + 60;
    return reviewWalletTransaction({
      db, env: { A9_NETWORK: 'testnet' }, wallet, nowSec: now,
      userReader: async () => ({ ticketsAvailable: true, tickets: [{ ...ticketState }] }),
      body: { action: 'claim', roundId: 2, instantDiscount: false, queryId: String(queryId), transaction },
    });
  };

  const first = await review(7);
  await assert.rejects(review(8), /SIGNING_ORDER_RECHECK_REQUIRED/);
  Object.assign(ticketState, { principalDone: true, rewardClaimedRaw: '123', immediateClaimed: true,
    lockedClaimedRaw: '1000000000000' });
  const later = await review(9);
  assert.notEqual(later.intentId, first.intentId);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM wallet_payment_intents').first()).n, 2);
});

test('claim and early exit fail closed when the fresh ticket cannot accept a new action', async () => {
  const now = Math.floor(Date.now() / 1000);
  const walletAddress = '0:' + '1'.repeat(64);
  const ticketAddress = '0:' + '4'.repeat(64);
  const cases = [
    [{ pending: true, exited: false }, 'SIGNING_INTENT_INVALID'],
    [{ pending: false, exited: true }, 'SIGNING_INTENT_INVALID'],
    [{ pending: undefined, exited: false }, 'SIGNING_STATE_UNAVAILABLE'],
    [{ pending: false, exited: undefined }, 'SIGNING_STATE_UNAVAILABLE'],
    [{ pending: 'false', exited: false }, 'SIGNING_STATE_UNAVAILABLE'],
    [{ pending: false, exited: 0 }, 'SIGNING_STATE_UNAVAILABLE'],
  ];
  for (const action of ['claim', 'early_exit']) {
    for (const [flags, message] of cases) {
      let reads = 0;
      await assert.rejects(reviewWalletTransaction({
        db: { prepare() { assert.fail('no signing intent may be saved'); } },
        env: { A9_NETWORK: 'testnet' },
        wallet: { walletAddress },
        stateStore: { getRound: () => ({ round: { status: 1, stakeCloseAt: now + 300 } }) },
        async userReader(wallet, opts) {
          assert.equal(wallet, walletAddress);
          assert.deepEqual(opts, { roundIds: [2], fresh: true });
          reads++;
          return { ticketsAvailable: true, tickets: [{ roundId: 2, ticketAddress, ...flags }] };
        },
        nowSec: now,
        body: { action, roundId: 2, instantDiscount: false, queryId: '7', transaction: { validUntil: now + 60, messages: [] } },
      }), { message });
      assert.equal(reads, 1);
    }
  }
});

test('stake and early exit must leave 30 seconds before controller close even with a longer order', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const now = Math.floor(Date.now() / 1000);
  const address = '0:' + '1'.repeat(64);
  const jetton = '0:' + '2'.repeat(64);
  const controller = '0:' + '3'.repeat(64);
  const ticket = '0:' + '4'.repeat(64);
  const face = '1000000000000';
  const round = { status: 1, stakeOpenAt: now, stakeCloseAt: now + 120 };
  const wallet = { walletKey: address, walletAddress: address, accountId: address, network: '-3' };
  const env = { A9_NETWORK: 'testnet', A9_CARD_STAKE_ENABLED: '1', A9_ROUND_CONTROLLER_ADDRESS: controller };
  const stateStore = { getProtocolState: () => ({ currentRoundId: 1 }), getRound: () => ({round}) };
  const userReader = async () => ({ balanceAvailable: true, jettonWallet: jetton, ticketsAvailable: true,
    tickets: [{ roundId: 1, ticketAddress: ticket, pending: false, exited: false }] });
  await db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,highest_tier,total_face_raw,
     created_at,updated_at,expires_at,signing_prepared_at)
    VALUES ('qsi_07',1,?,?,?,'["test"]',1,'T2',?,?,?,?,?)`)
    .bind(address, address, address, face, now, now, now + 900, now).run();
  for (const action of ['stake', 'early_exit']) {
    const transaction = action === 'stake'
      ? buildV15StakeTx({userJettonWallet:jetton, userAddress:address, roundController:controller,
          amountA9Raw:face, roundId:1, queryId:7n, network:'testnet'})
      : buildV17EarlyExitTx(ticket, 7n, {network:'testnet'});
    const review = (seconds, store = stateStore) => reviewWalletTransaction({
      db, env, stateStore:store, wallet, userReader, nowSec:now,
      body:{action, roundId:1, refId:'qsi_07', queryId:'7', transaction:{...transaction, validUntil:now + seconds}},
    });
    for (const end of [91, 120, 300]) await assert.rejects(review(end), /SIGNING_INTENT_EXPIRED/);
    for (const bad of [{stakeCloseAt:'unknown'}, {stakeCloseAt:(now + 120) * 1000},
      {stakeOpenAt:null}, {stakeOpenAt:now + 1}, {status:2}]) {
      await assert.rejects(review(60, {...stateStore, getRound:() => ({round:{...round,...bad}})}), /SIGNING_INTENT_INVALID/);
    }
    await assert.rejects(review(60, {...stateStore, getProtocolState:() => ({currentRoundId:2})}), /SIGNING_INTENT_INVALID/);
    assert.equal((await review(90)).expiresAt, now + 90);
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM wallet_payment_intents').first()).total, 2);
});
