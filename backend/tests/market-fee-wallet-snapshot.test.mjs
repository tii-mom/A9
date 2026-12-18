import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { createSqliteD1, FRESH_SCHEMA, MIGRATIONS } from './helpers/test-env.mjs';

const sender = '0:' + '1'.repeat(64);
const seller = '0:' + '2'.repeat(64);
const original = '0:' + '3'.repeat(64);
const rotated = '0:' + '4'.repeat(64);
const now = 1_800_000_000;
const audit = { scope: 'admin:write', operatorId: 'fixture-admin', actorHint: 'fixture',
  path: '/api/admin/market/resolve-partial', jti: 'fixture-jti', clientIp: '127.0.0.1' };
const completeProof = ({ senderAddress, expectedTransfers }) => {
  assert.equal(senderAddress, sender);
  assert.deepEqual(expectedTransfers.map(x => x.destination), [seller, original]);
  const txHashes = ['5'.repeat(64), '6'.repeat(64)];
  return {
    verified: true, txHash: txHashes[0], txHashes,
    matchedTransfers: expectedTransfers.map((leg, i) => ({
      txHash: txHashes[i], destination: leg.destination, amountRaw: leg.minAmountRaw,
    })),
  };
};
const fetchListing = (db, listingId) => db.prepare('SELECT * FROM quest_card_listings WHERE listing_id = ?').bind(listingId).first();

async function lockFixture(db) {
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: original, requireOnchainVerification: true });
  const card = await engine.mintCard({ userId: 'seller', walletAddress: seller, tier: 'T1', tradable: true, sourceKind: 'CHEST' }, now);
  const listing = await engine.createListing({ userId: 'seller', walletAddress: seller, cardId: card.cardId, askA9Raw: '12500000000' }, now + 1);
  const lock = await engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: 'buyer', buyerWalletAddress: sender }, now + 2);
  assert.equal(lock.dualTransferPlan.teamFeeTransfer.to, original);
  assert.equal((await fetchListing(db, listing.listingId)).team_fee_wallet_address, original);
  return { lock, listingId: listing.listingId, cardId: card.cardId, memo: lock.dualTransferPlan.memo };
}

for (const [kind, schema] of [['fresh', FRESH_SCHEMA], ['migrated', MIGRATIONS]]) {
  test(`F03: ${kind} freeze survives receiver rotation and the trade commits ownership exactly once`, async () => {
    const db = createSqliteD1(schema);
    const { listingId, cardId, memo } = await lockFixture(db);
    const next = new D1QuestCardEngine({ db, teamWalletAddress: rotated, requireOnchainVerification: true,
      onchainTransferVerifier: async (request) => completeProof(request) });
    await assert.rejects(db.prepare('UPDATE quest_card_listings SET team_fee_wallet_address = ? WHERE listing_id = ?')
      .bind(rotated, listingId).run(), /MARKET_FEE_WALLET_SNAPSHOT_IMMUTABLE/);
    await next.prepareListingPayment({ listingId, buyerUserId: 'buyer', walletAddress: sender, memo }, now + 3);
    const request = { listingId, buyerUserId: 'buyer', memo, paymentSubmitted: true };
    const result = await next.confirmListingTrade(request, now + 4);
    assert.equal(result.listing.status, 'FILLED');
    assert.equal((await next.confirmListingTrade(request, now + 5)).alreadyFilled, true);
    assert.equal((await db.prepare('SELECT owner_user_id FROM quest_cards WHERE card_id = ?').bind(cardId).first()).owner_user_id, 'buyer');
    assert.equal((await fetchListing(db, listingId)).team_fee_wallet_address, original);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM quest_card_used_tx_hashes').first()).n, 2);
  });
}

test('F03: authoritative no-payment verification covers the original two recipients before a lock is released', async () => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const { listingId, memo } = await lockFixture(db);
  const next = new D1QuestCardEngine({ db, requireOnchainVerification: true,
    onchainTransferVerifier: async ({ expectedTransfers }) => {
      assert.deepEqual(expectedTransfers.map(x => x.destination), [seller, original]);
      return { verified: false, pending: true };
    } });
  const prepared = await next.prepareListingPayment({ listingId, buyerUserId: 'buyer', walletAddress: sender, memo }, now + 3);
  const verifyNoPayment = async (request) => {
    assert.deepEqual(request.paymentRecipients, [seller, original]);
    assert.equal(request.senderAddress, sender);
    return { state: 'FINAL_NO_PAYMENT', coveredThrough: prepared.expiresAt + 2 };
  };
  const result = await next.reconcileExpiredMarketPayments(prepared.expiresAt + 3, { verifyNoPayment });
  assert.deepEqual(result, [{ listingId, status: 'RELEASED' }]);
  assert.equal((await fetchListing(db, listingId)).status, 'OPEN');
  assert.equal((await fetchListing(db, listingId)).team_fee_wallet_address, null);
  const later = new D1QuestCardEngine({ db, teamWalletAddress: rotated });
  const lock = await later.lockListingForBuy({ listingId, buyerUserId: 'new-buyer', buyerWalletAddress: sender }, prepared.expiresAt + 4);
  assert.equal(lock.dualTransferPlan.teamFeeTransfer.to, rotated);
  assert.notEqual(lock.dualTransferPlan.memo, memo);
});

test('F03: applying the additive SQL to a local legacy lock does not invent an address or allow zero-payment release', async () => {
  const db = createSqliteD1(MIGRATIONS.slice(0, 44));
  const listingId = 'old-listing';
  await db.prepare(`INSERT INTO quest_card_listings
    (listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,tier,face_value_raw,ask_a9_raw,
     status,buyer_user_id,buyer_wallet_key,buyer_wallet_address,order_memo,lock_until,seller_net_a9_raw,team_fee_a9_raw,
     created_at,updated_at,locked_at,payment_submitted,reconcile_status)
    VALUES (?,?,?,?,?,'T2','100','100','LOCKED',?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(listingId, 'old-card', 'seller', seller, seller,
      'buyer', sender, sender, 'old-memo', now - 180, '96', '4', now - 400, now - 400, now - 200, 0, null).run();
  db.exec(readFileSync(new URL('../migrations/0045_market_fee_wallet_snapshot.sql', import.meta.url), 'utf8'));
  let verificationCalls = 0;
  const verifyNoPayment = async () => { verificationCalls++; return { state: 'FINAL_NO_PAYMENT', coveredThrough: now + 10 }; };
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: rotated, requireOnchainVerification: true, noPaymentVerifier: verifyNoPayment,
    onchainTransferVerifier: async () => { verificationCalls++; return { verified: false, pending: true }; } });
  await engine._releaseExpiredLocks(now);
  const request = { listingId, buyerUserId: 'buyer', walletAddress: sender, memo: 'old-memo' };
  await assert.rejects(engine.prepareListingPayment(request, now), { code: 'MARKET_PAYMENT_CONTEXT_REVIEW' });
  await assert.rejects(engine.confirmListingTrade(request, now), { code: 'MARKET_PAYMENT_CONTEXT_REVIEW' });
  assert.deepEqual(await engine.reconcileExpiredMarketPayments(now, { verifyNoPayment }), [{ listingId, status: 'REFUND_REVIEW' }]);
  await assert.rejects(engine.resolvePartialMarketPayment({ listingId, decision: 'REFUND', agreementRef: 'fixture',
    paymentTxHashes: [], refunds: [], audit }, now), { code: 'MARKET_PAYMENT_CONTEXT_REVIEW' });
  const row = await fetchListing(db, listingId);
  assert.equal(row.status, 'LOCKED');
  assert.equal(row.reconcile_status, 'REFUND_REVIEW');
  assert.equal(row.team_fee_wallet_address, null);
  assert.equal(verificationCalls, 0);
});

test('F03: signing review pins the original fee wallet after rotation and rejects a missing snapshot', async t => {
  t.mock.timers.enable({apis:['Date'],now:(now + 4)*1000});
  const { reviewWalletTransaction } = await import('../src/wallet-signing-review.mjs');
  const { buildDualA9MarketTransferTx } = await import('../src/vendor/v15-tx.js');
  const db = createSqliteD1(FRESH_SCHEMA);
  const { listingId, memo } = await lockFixture(db);
  const next = new D1QuestCardEngine({ db, teamWalletAddress: rotated, requireOnchainVerification: true });
  await next.prepareListingPayment({ listingId, buyerUserId: 'buyer', walletAddress: sender, memo }, now + 3);
  const row = await fetchListing(db, listingId);
  const jettonWallet = '0:' + 'b'.repeat(64);
  const review = (teamWallet, database = db, queryId = 42) => reviewWalletTransaction({
    db: database, env:{ A9_NETWORK:'mainnet', A9_CARD_MARKET_ENABLED:'1', A9_TEAM_WALLET_ADDRESS:rotated },
    userReader:async () => ({ balanceAvailable:true, jettonWallet }), nowSec: now + 4,
    wallet:{accountId:'buyer',walletKey:sender,walletAddress:sender,network:'-239'},
    body:{ refId:listingId, action:'card_market', queryId:String(queryId), transaction: buildDualA9MarketTransferTx({
      userJettonWallet:jettonWallet,userAddress:sender,sellerAddress:seller,sellerA9Raw:row.seller_net_a9_raw,
      teamWallet, teamFeeA9Raw:row.team_fee_a9_raw, memo, queryId:BigInt(queryId), expiresAt:row.lock_until, network:'mainnet',
    }) },
  });
  const first = await review(original);
  assert.ok(first.intentId);
  await assert.rejects(review(original), /SIGNING_ORDER_RECHECK_REQUIRED/);
  await assert.rejects(review(original, db, 43), /SIGNING_ORDER_RECHECK_REQUIRED/);
  await assert.rejects(review(rotated), /SIGNING_TRANSACTION_MISMATCH/);
  const missing = {prepare:()=>({bind:()=>({first:async()=>({...row, team_fee_wallet_address:null})})})};
  await assert.rejects(review(rotated,missing), /SIGNING_INTENT_INVALID/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM wallet_payment_intents').first()).n, 1);
});
