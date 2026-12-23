import { confirmedA9Fixture } from './helpers/a9-receipt.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PresaleHotWalletEngine, derivePayoutQueryId } from '../src/presale-hotwallet.mjs';
import { D1PresaleStore } from '../src/d1-growth-store.mjs';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { PresalePayoutRunner } from '../src/presale-runner.mjs';
import { createPayoutDaemon } from '../src/payout-daemon.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { createApiRouter } from '../src/api.mjs';
import { issueAdminSession } from '../src/admin-session.mjs';
import worker from '../src/cf-worker.mjs';
import { runPayoutRestoreDrill } from './helpers/ops/d1-backup-drill.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '11'.repeat(32), BUYER = '0:' + '22'.repeat(32);
const SELLER = '0:' + '33'.repeat(32), TEAM = '0:' + '44'.repeat(32), MASTER = '0:' + '55'.repeat(32);
const NOW = 1700000000;
const hex = (n) => BigInt(n).toString(16).padStart(64, '0');
const quiet = { log() {}, error() {} };

for (const backend of ['memory', 'sqlite']) {
  for (const kind of ['A9', 'REFUND']) {
    test(`P1-1 ${backend} ${kind}: restored PENDING reconciles confirmed payment without rebroadcast`, async () => {
      const engine = backend === 'memory' ? new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true })
        : new D1PresaleStore({ db: createSqliteD1(FRESH_SCHEMA), hotWalletAddress: HOT, open: true });
      const order = await engine.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
      const clock = kind === 'REFUND' ? NOW + 1900 : NOW;
      await engine.ingestInbound({ txHash: 'funded-inbound', from: BUYER, to: HOT, valueNano: order.payTonNano,
        memo: order.memo, finality: 'finalized' }, clock + 1);
      await engine.queueConfirmedPayouts(clock + 2);
      let broadcasts = 0;
      const result = await engine.processPayouts(clock + 600, { verifier: async (p) => confirmedA9Fixture(p, HOT),
        a9Broadcaster: async () => { broadcasts++; }, refundBroadcaster: async () => { broadcasts++; } });
      assert.equal(broadcasts, 0); assert.equal(result.confirmed, 1);
      assert.equal((await engine.getOrder(order.orderId)).status, kind === 'A9' ? 'COMPLETED' : 'REFUNDED');
    });
  }
}

test('P1-1: PENDING preflight waits on RPC/unknown results and only sends after explicit absence', async () => {
  const engine = new PresaleHotWalletEngine({ hotWalletAddress: HOT, open: true });
  const order = await engine.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
  await engine.ingestInbound({ txHash: 'in', from: BUYER, to: HOT, valueNano: order.payTonNano,
    memo: order.memo, finality: 'finalized' }, NOW + 1);
  await engine.queueConfirmedPayouts(NOW + 2);
  let sends = 0;
  const broadcaster = async () => { sends++; return { txHash: hex(1) }; };
  for (const value of [undefined, {}, { state: 'PENDING' }, { state: 'CONFIRMED' },
    { state: 'CONFIRMED', txHash: hex(1), rpcError: true }, { state: 'NOT_FOUND', error: 'indexer failed' },
    { state: 'NOT_FOUND', rpcError: true }, { state: 'NOT_FOUND', scanIncomplete: true }, { state: 'NOT_FOUND', reason: 'V3_INVALID_TRANSFER_PAGE' }]) {
    await engine.processPayouts(NOW + 600, { a9Broadcaster: broadcaster, verifier: async () => value });
  }
  await engine.processPayouts(NOW + 600, { a9Broadcaster: broadcaster, verifier: async () => { throw new Error('RPC failed'); } });
  assert.equal(sends, 0);
  await engine.processPayouts(NOW + 601, { a9Broadcaster: broadcaster,
    verifier: async (p, options) => options?.preflight ? { state: 'NOT_FOUND' } : confirmedA9Fixture(p, HOT) });
  assert.equal(sends, 1); assert.equal((await engine.getOrder(order.orderId)).status, 'COMPLETED');
});

test('P1-1: non-empty SQLite backup restore reconciles chain payment without a second send', async () => {
  const result = await runPayoutRestoreDrill();
  assert.equal(result.broadcastsAfterRestore, 0); assert.equal(result.reconciled, 1);
  assert.ok(Object.values(result.restoredCounts).every((n) => n > 0));
});

function inboundClient(rows, pageSize = 10) {
  const requests = [];
  const tc = new TonCenterClient({ apiBase: 'https://cold-fixture.invalid/api/v2', preferV3Inbound: true, minIntervalMs: 0,
    fetchImpl: async (url) => {
      const q = new URL(url).searchParams; requests.push(Object.fromEntries(q));
      const filtered = rows.filter((x) => BigInt(x.lt) >= BigInt(q.get('start_lt') || 0)
        && x.now >= Number(q.get('start_utime') || 0));
      return Response.json({ transactions: filtered.slice(0, Number(q.get('limit') || pageSize)) });
    } });
  tc._verifiedPaymentHead = async () => 10;
  return { tc, requests };
}
const inboundRows = (count) => Array.from({ length: count }, (_, i) => ({ hash: hex(i + 1), lt: String(i + 1),
  now: NOW + i, account:HOT,description:{aborted:false,compute_ph:{success:true},action:{success:true}}, mc_block_seqno: 1, in_msg: { bounced:false,source: BUYER, destination: HOT, value: '1050000000', comment: `buy:${i}` } }));

test('P1-2: 35 cold-start payments resume contiguous prefixes; no early payment or reservation is lost', async () => {
  const { tc } = inboundClient(inboundRows(35));
  let cursor = null, released = 0; const seen = [];
  const engine = { hotWalletAddress: HOT, repo: { getScanCursor: async () => cursor,
    saveScanCursor: async (_w, next) => { cursor = next; }, countOrdersByStatus: async () => 0 },
    ingestInbound: async (tx) => { seen.push(tx.lt); return { action: 'CONFIRM' }; },
    releaseExpiredOrRefundedReservations: async () => { released++; }, queueConfirmedPayouts: async () => 0,
    processPayouts: async () => ({ broadcast: 0, retry: 0, review: 0, errors: [] }),
    processReferralCredits: async () => ({ credited: 0, review: 0 }) };
  const runner = new PresalePayoutRunner({ engine, execute: true, a9Broadcaster: async () => {}, logger: quiet,
    tonCenter: { fetchInboundTransfersSince: (w, args) => tc.fetchInboundTransfersSince(w, { ...args, pageSize: 10, maxPages: 1 }) } });
  for (let i = 0; i < 3; i++) { await runner.tick(NOW + 100); assert.equal(released, 0); }
  await runner.tick(NOW + 100);
  assert.deepEqual(seen, Array.from({ length: 35 }, (_, i) => String(i + 1)));
  assert.equal(cursor.lt, '35'); assert.equal(released, 1);
});

test('P1-2: explicit startUtime and unfinalized/malformed boundaries never skip an unknown prefix', async () => {
  const rows = inboundRows(35), { tc, requests } = inboundClient(rows);
  const result = await tc.fetchInboundTransfersSince(HOT, { startUtime: NOW + 5 });
  assert.equal(result.transfers[0].lt, '6'); assert.equal(requests[0].sort, 'asc');
  rows[6].mc_block_seqno = 0;
  const paused = await tc.fetchInboundTransfersSince(HOT);
  assert.equal(paused.nextCursor.lt, '6'); assert.equal(paused.scanComplete, false);
  rows[6].mc_block_seqno = 1;
  const continued = await tc.fetchInboundTransfersSince(HOT, { cursorLt: '6', cursorHash: hex(6) });
  assert.equal(continued.transfers[0].lt, '7');
  const bad = inboundClient([]);
  bad.tc._requestV3 = async () => ({ transactions: [{ ...rows[0], lt: 'invalid' }] });
  await assert.rejects(bad.tc.fetchInboundTransfersSince(HOT), /boundary/);
  for (const error of [{ success: false }, { errors: ['RPC unavailable'] }, { code: 503 }]) {
    bad.tc._requestV3 = async () => ({ ...error, transactions: [] });
    await assert.rejects(bad.tc.fetchInboundTransfersSince(HOT), /Invalid inbound transaction page/);
  }
  const empty = await inboundClient([]).tc.fetchInboundTransfersSince(HOT);
  assert.equal(empty.scanComplete, true); assert.equal(empty.canAdvanceCursor, true);
});

function transfer(n, source, destination, amount, memo, now = NOW + 10) {
  return { source, destination, amount: String(amount), query_id: String(n), transaction_hash: hex(n), transaction_now: now, comment: memo };
}
function transferClient(records, offsets = []) {
  return new TonCenterClient({ apiBase: 'https://transfer-fixture.invalid/api/v2', minIntervalMs: 0, maxRetries: 0,
    fetchImpl: async (url) => {
      const q = new URL(url).searchParams; const offset = Number(q.get('offset') || 0); offsets.push(offset);
      const rows = records.filter((x) => x.source === q.get('owner_address') && x.transaction_now >= Number(q.get('start_utime') || 0));
      return Response.json({ jetton_transfers: rows.slice(offset, offset + Number(q.get('limit'))) });
    } });
}
async function marketFixture() {
  const db = createSqliteD1(FRESH_SCHEMA), records = [], offsets = [];
  const tc = transferClient(records, offsets);
  const makeEngine = () => new D1QuestCardEngine({ db, teamWalletAddress: TEAM, requireOnchainVerification: true,
    onchainTransferVerifier: (args) => tc.verifyA9JettonTransfers({ ...args, jettonMasterAddress: MASTER }) });
  const engine = makeEngine();
  const card = await engine.mintCard({ userId: SELLER, walletAddress: SELLER, tier: 'T2' }, NOW);
  const listing = await engine.createListing({ userId: SELLER, walletAddress: SELLER, cardId: card.cardId, askA9Raw: '100000000000' }, NOW + 1);
  const locked = await engine.lockListingForBuy({ listingId: listing.listingId, buyerUserId: BUYER, buyerWalletAddress: BUYER }, NOW + 2);
  const memo = locked.dualTransferPlan.memo;
  await engine.prepareListingPayment({ listingId: listing.listingId, buyerUserId: BUYER, walletAddress: BUYER, memo }, NOW + 3);
  const confirm = (e = engine) => e.confirmListingTrade({ listingId: listing.listingId, buyerUserId: BUYER, memo, paymentSubmitted: true }, NOW + 20);
  const router = createApiRouter({ env: { A9_NETWORK: 'testnet', A9_ADMIN_TOKEN: 'write-fixture', A9_ADMIN_READ_TOKEN: 'read-fixture' },
    identityStore: { db }, questCardEngine: engine, stateStore: { getProtocolState: () => ({}), listRounds: () => [], getTiming: () => ({}) } });
  const resolve = (body, token = 'write-fixture') => router({ method: 'POST', pathname: `/api/admin/market/listings/${listing.listingId}/resolve-partial`,
    headers: { 'x-a9-admin-token': token }, nowSec: NOW + 1000, body: { agreementRef: 'case-fixture-1', ...body } });
  const partial = async () => { records.push(transfer(1, BUYER, SELLER, '96000000000', memo));
    await assert.rejects(confirm(), { code: 'PARTIAL_PAYMENT_DETECTED' }); };
  return { db, records, offsets, engine, makeEngine, card, listing, memo, confirm, resolve, partial, router };
}

test('market resolution accepts verified write sessions and records the actual operator', async () => {
  const f = await marketFixture();
  await f.partial();
  f.records.push(transfer(2, BUYER, TEAM, '4000000000', f.memo));
  const read = await issueAdminSession(f.db, { operatorId: 'reader', scope: 'admin:read', nowSec: NOW + 500 });
  const write = await issueAdminSession(f.db, { operatorId: 'operator-one', scope: 'admin:write', nowSec: NOW + 500 });
  const call = token => f.router({ method: 'POST', pathname: `/api/admin/market/listings/${f.listing.listingId}/resolve-partial`,
    headers: { 'x-a9-admin-session': token }, nowSec: NOW + 1000,
    body: { decision: 'COMPLETE', paymentTxHashes: [hex(1), hex(2)], agreementRef: 'case-fixture-1', operatorId: 'forged' } });
  assert.equal((await call(read.token)).status, 401);
  assert.equal((await call(write.token)).status, 200);
  const audit = await f.db.prepare("SELECT actor_hint, operator_id, jti FROM admin_audit_logs WHERE action='admin.market.resolve_partial'").first();
  assert.deepEqual(audit, { actor_hint: 'operator-one', operator_id: 'operator-one', jti: write.jti });
});

test('P1-4: payment 151 resumes after Worker restart and retains the first matched payment', async () => {
  const f = await marketFixture();
  f.records.push(transfer(1, BUYER, SELLER, '96000000000', f.memo));
  for (let i = 2; i <= 150; i++) f.records.push(transfer(i, BUYER, TEAM, 1, 'unrelated'));
  f.records.push(transfer(151, BUYER, TEAM, '4000000000', f.memo));
  await assert.rejects(f.confirm(), { code: 'ONCHAIN_SCAN_INCOMPLETE' });
  assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM quest_card_events WHERE event_type='PAYMENT_SCAN_PROGRESS'").first()).n, 1);
  const beforeFailure = await f.db.prepare("SELECT detail_json FROM quest_card_events WHERE event_type='PAYMENT_SCAN_PROGRESS'").first();
  const failedEngine = f.makeEngine();
  failedEngine.onchainTransferVerifier = async () => ({ rpcError: true });
  await assert.rejects(f.confirm(failedEngine), { code: 'ONCHAIN_VERIFIER_UNAVAILABLE' });
  assert.deepEqual(await f.db.prepare("SELECT detail_json FROM quest_card_events WHERE event_type='PAYMENT_SCAN_PROGRESS'").first(), beforeFailure);
  assert.equal((await f.confirm(f.makeEngine())).listing.status, 'FILLED');
  assert.deepEqual(f.offsets, [0, 50, 100, 150]);
  assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM quest_card_events WHERE event_type='PAYMENT_SCAN_PROGRESS'").first()).n, 0);
});

test('P1-3: partial order completes only with both real payments and atomic admin audit', async () => {
  const f = await marketFixture(); await f.partial();
  assert.equal((await f.resolve({ decision: 'COMPLETE', paymentTxHashes: [hex(1), hex(2)] }, 'read-fixture')).status, 401);
  assert.equal((await f.resolve({ decision: 'COMPLETE', paymentTxHashes: [hex(1), hex(2)] }, '')).status, 401);
  assert.notEqual((await f.resolve({ decision: 'COMPLETE', paymentTxHashes: [hex(1), hex(2)] })).status, 200);
  f.records.push(transfer(2, BUYER, TEAM, '4000000000', f.memo));
  assert.notEqual((await f.resolve({ decision: 'COMPLETE', paymentTxHashes: [hex(1), hex(99)] })).status, 200);
  const body = { decision: 'COMPLETE', paymentTxHashes: [hex(1), hex(2)] };
  assert.equal((await f.resolve(body)).status, 200);
  assert.equal((await f.resolve(body)).body.data.alreadyResolved, true);
  assert.equal((await f.db.prepare('SELECT owner_user_id FROM quest_cards WHERE card_id=?').bind(f.card.cardId).first()).owner_user_id, BUYER);
  const audit = await f.db.prepare("SELECT detail_json FROM admin_audit_logs WHERE action='admin.market.resolve_partial'").first();
  assert.equal(JSON.parse(audit.detail_json).listingId, f.listing.listingId);
});

test('P1-3: missing audit table rolls back market completion and every claimed payment hash', async () => {
  const f = await marketFixture(); await f.partial(); f.records.push(transfer(2, BUYER, TEAM, '4000000000', f.memo));
  f.db.exec('DROP TABLE admin_audit_logs');
  assert.equal((await f.resolve({ decision: 'COMPLETE', paymentTxHashes: [hex(1), hex(2)] })).status, 500);
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_listings').first()).status, 'LOCKED');
  assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM quest_card_used_tx_hashes').first()).n, 0);
});

test('zero-payment market resolution requires final absence proof, is audited and rejects stale state', async () => {
  const f = await marketFixture();
  await f.db.prepare("UPDATE quest_card_listings SET locked_at = NULL, reconcile_status = 'REFUND_REVIEW' WHERE listing_id = ?")
    .bind(f.listing.listingId).run();
  const write = await issueAdminSession(f.db, { operatorId: 'operator-zero', scope: 'admin:write', nowSec: NOW + 500 });
  const body = { decision: 'REFUND', paymentTxHashes: [], agreementRef: 'case-zero' };
  const call = () => f.router({ method: 'POST', pathname: `/api/admin/market/listings/${f.listing.listingId}/resolve-partial`,
    headers: { 'x-a9-admin-session': write.token }, nowSec: NOW + 1000, body });
  f.engine.noPaymentVerifier = async () => ({ state: 'PENDING' });
  assert.notEqual((await call()).status, 200);
  const listing = await f.db.prepare('SELECT created_at FROM quest_card_listings WHERE listing_id = ?').bind(f.listing.listingId).first();
  f.engine.noPaymentVerifier = async ({ minUtime }) => {
    assert.equal(minUtime, listing.created_at);
    return { state: 'FINAL_NO_PAYMENT', coveredThrough: NOW + 1000 };
  };
  assert.equal((await call()).status, 200);
  assert.equal((await call()).body.data.alreadyResolved, true);
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_listings').first()).status, 'CANCELLED');
  assert.equal((await f.db.prepare('SELECT status FROM quest_cards WHERE card_id = ?').bind(f.card.cardId).first()).status, 'OWNED');
  assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE action = 'admin.market.resolve_partial'").first()).n, 1);

  const raced = await marketFixture();
  await raced.db.prepare("UPDATE quest_card_listings SET reconcile_status = 'REFUND_REVIEW' WHERE listing_id = ?")
    .bind(raced.listing.listingId).run();
  raced.engine.noPaymentVerifier = async () => {
    await raced.db.prepare("UPDATE quest_card_listings SET status = 'FILLED' WHERE listing_id = ?").bind(raced.listing.listingId).run();
    return { state: 'FINAL_NO_PAYMENT', coveredThrough: NOW + 1000 };
  };
  const raceWrite = await issueAdminSession(raced.db, { operatorId: 'operator-zero', scope: 'admin:write', nowSec: NOW + 500 });
  const response = await raced.router({ method: 'POST', pathname: `/api/admin/market/listings/${raced.listing.listingId}/resolve-partial`,
    headers: { 'x-a9-admin-session': raceWrite.token }, nowSec: NOW + 1000, body });
  assert.notEqual(response.status, 200);
  assert.equal((await raced.db.prepare('SELECT status FROM quest_cards WHERE card_id = ?').bind(raced.card.cardId).first()).status, 'LISTED');
  assert.equal((await raced.db.prepare("SELECT COUNT(*) n FROM quest_card_events WHERE event_type = 'MARKET_ZERO_PAYMENT_RELEASED'").first()).n, 0);
});

test('P1-3: negotiated refund blocks fills and only releases after exact sender/recipient/amount/hash/memo evidence', async () => {
  const f = await marketFixture(); await f.partial();
  const base = { paymentTxHashes: [hex(1)] };
  assert.notEqual((await f.resolve({ ...base, decision: 'REFUND', refunds: [] })).status, 200);
  const prepared = await f.resolve({ ...base, decision: 'PREPARE_REFUND' });
  assert.equal(prepared.status, 200);
  await assert.rejects(f.confirm(), { code: 'MARKET_REFUND_REVIEW' });
  const plan = prepared.body.data.refundPlan[0];
  const body = { ...base, decision: 'REFUND', refunds: [{ paymentTxHash: hex(1), refundTxHash: hex(3) }] };
  for (const wrong of [transfer(3, TEAM, BUYER, plan.amountRaw, plan.memo), transfer(3, SELLER, TEAM, plan.amountRaw, plan.memo),
    transfer(3, SELLER, BUYER, '95999999999', plan.memo), transfer(3, SELLER, BUYER, plan.amountRaw, 'wrong-memo'),
    transfer(4, SELLER, BUYER, plan.amountRaw, plan.memo),
    ...[{ aborted: true }, { trace_incomplete: true }, { bounced: 'false' }].map((flags) => ({
      ...transfer(3, SELLER, BUYER, plan.amountRaw, plan.memo), ...flags }))]) {
    f.records.splice(1, Infinity, wrong);
    assert.notEqual((await f.resolve(body)).status, 200);
    assert.equal((await f.db.prepare('SELECT status FROM quest_card_listings').first()).status, 'LOCKED');
  }
  // TonCenter can return base64; compare it correctly with the admin's hex evidence.
  f.records.splice(1, Infinity, { ...transfer(3, SELLER, BUYER, plan.amountRaw, plan.memo),
    transaction_hash: Buffer.from(hex(3), 'hex').toString('base64') });
  assert.equal((await f.resolve(body)).status, 200);
  assert.equal((await f.resolve(body)).body.data.alreadyResolved, true);
  assert.equal((await f.db.prepare('SELECT status,reconcile_status FROM quest_card_listings').first()).status, 'CANCELLED');
  assert.equal((await f.db.prepare('SELECT status,owner_user_id FROM quest_cards WHERE card_id=?').bind(f.card.cardId).first()).status, 'OWNED');
  assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM quest_card_used_tx_hashes').first()).n, 2);
});

test('P1-3: a stale buyer verification cannot reopen or fill an order after refund preparation', async () => {
  for (const fullPayment of [false, true]) {
    const f = await marketFixture(); await f.partial();
    if (fullPayment) f.records.push(transfer(2, BUYER, TEAM, '4000000000', f.memo));
    const stale = f.makeEngine(), verifier = stale.onchainTransferVerifier;
    stale.onchainTransferVerifier = async (args) => {
      const proof = await verifier(args);
      const prepared = await f.resolve({ decision: 'PREPARE_REFUND', paymentTxHashes: fullPayment ? [hex(1), hex(2)] : [hex(1)] });
      assert.equal(prepared.status, 200);
      return proof;
    };
    await assert.rejects(f.confirm(stale));
    assert.equal((await f.db.prepare('SELECT reconcile_status FROM quest_card_listings').first()).reconcile_status, 'REFUND_REVIEW');
    assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM quest_card_used_tx_hashes').first()).n, 0);
    await assert.rejects(f.confirm(), { code: 'MARKET_REFUND_REVIEW' });
  }
});

test('P1-3: newly indexed second payment and previously prepared evidence cannot be omitted on refund release', async () => {
  const f = await marketFixture(); await f.partial();
  const prepared = await f.resolve({ decision: 'PREPARE_REFUND', paymentTxHashes: [hex(1)] });
  const plan = prepared.body.data.refundPlan[0];
  f.records.push(transfer(3, SELLER, BUYER, plan.amountRaw, plan.memo));
  f.records.push(transfer(2, BUYER, TEAM, '4000000000', f.memo));
  assert.notEqual((await f.resolve({ decision: 'REFUND', paymentTxHashes: [hex(1)],
    refunds: [{ paymentTxHash: hex(1), refundTxHash: hex(3) }] })).status, 200);
  const both = await f.resolve({ decision: 'PREPARE_REFUND', paymentTxHashes: [hex(1), hex(2)] });
  assert.equal(both.status, 200);
  // A temporary indexer omission cannot erase the fee already registered in the prepared plan.
  f.records.pop();
  assert.notEqual((await f.resolve({ decision: 'PREPARE_REFUND', paymentTxHashes: [hex(1)] })).status, 200);
  assert.notEqual((await f.resolve({ decision: 'REFUND', paymentTxHashes: [hex(1)],
    refunds: [{ paymentTxHash: hex(1), refundTxHash: hex(3) }] })).status, 200);
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_listings').first()).status, 'LOCKED');
});

test('P1-3: missing audit table rolls back refund preparation and refund release', async () => {
  const f = await marketFixture(); await f.partial();
  const schema = (await f.db.prepare("SELECT sql FROM sqlite_master WHERE name='admin_audit_logs'").first()).sql;
  f.db.exec('DROP TABLE admin_audit_logs');
  const args = { decision: 'PREPARE_REFUND', paymentTxHashes: [hex(1)] };
  assert.equal((await f.resolve(args)).status, 500);
  assert.equal((await f.db.prepare('SELECT reconcile_status FROM quest_card_listings').first()).reconcile_status, 'PARTIAL_PAYMENT');
  f.db.exec(schema);
  const prepared = await f.resolve(args), plan = prepared.body.data.refundPlan[0];
  f.records.push(transfer(3, SELLER, BUYER, plan.amountRaw, plan.memo));
  f.db.exec('DROP TABLE admin_audit_logs');
  assert.equal((await f.resolve({ decision: 'REFUND', paymentTxHashes: [hex(1)],
    refunds: [{ paymentTxHash: hex(1), refundTxHash: hex(3) }] })).status, 500);
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_listings').first()).status, 'LOCKED');
  assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM quest_card_used_tx_hashes').first()).n, 0);
});

for (const paidOnChain of [false, true]) {
test(`P1-5: closed gates ${paidOnChain ? 'fulfill paid' : 'release unpaid'} card and stake obligations`, async (t) => {
  const db = createSqliteD1(FRESH_SCHEMA);
  const engine = new D1QuestCardEngine({ db, teamWalletAddress: TEAM, requireOnchainVerification: true });
  const cards = [];
  for (let i = 0; i < 10; i++) cards.push(await engine.mintCard({ userId: BUYER, walletAddress: BUYER, tier: 'T1' }, NOW));
  const paid = await engine.createPaidCardIntent({ userId: BUYER, walletAddress: BUYER, kind: 'FUSE', cardIds: cards.map((c) => c.cardId) }, NOW);
  const stakeCard = await engine.mintCard({ userId: SELLER, walletAddress: SELLER, tier: 'T2' }, NOW);
  const stake = await engine.createStakeIntent({ userId: SELLER, walletAddress: SELLER, roundId: 1, cardIds: [stakeCard.cardId] }, NOW);
  await engine.prepareStakeSigning({ intentId: stake.intentId, userId: SELLER, walletAddress: SELLER }, NOW + 1);
  t.mock.method(TonCenterClient.prototype, 'fetchProtocolState', async () => ({ currentRoundId: 0 }));
  t.mock.method(TonCenterClient.prototype, 'verifyA9JettonTransfers', async (args) => paidOnChain
    ? { verified: true, txHash: hex(71), txHashes: [hex(71)], matchedTransfers: [{ txHash: hex(71), destination: TEAM, amountRaw: args.expectedTransfers[0].minAmountRaw }] }
    : { verified: false });
  t.mock.method(TonCenterClient.prototype, 'verifyQuestCardStake', async () => paidOnChain ? { verified: true, txHash: hex(72) } : { verified: false });
  t.mock.method(TonCenterClient.prototype, 'verifyMarketNoPayment', async () => ({ state: 'FINAL_NO_PAYMENT', coveredThrough: Math.floor(Date.now() / 1000) }));
  await worker.scheduled({}, { DB: db, A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://fixture.invalid/api/v2',
    A9_ROUND_CONTROLLER_ADDRESS: HOT, A9_JETTON_MASTER_ADDRESS: MASTER, A9_TEAM_WALLET_ADDRESS: TEAM,
    A9_CARD_FUSE_ENABLED: '0', A9_CARD_OFFICIAL_CAP_ENABLED: '0', A9_CARD_STAKE_ENABLED: '0', A9_CARD_MARKET_ENABLED: '0' });
  const paidState = await db.prepare('SELECT cancelled_at, output_card_id FROM quest_card_paid_intents WHERE intent_id=?').bind(paid.intentId).first();
  if (paidOnChain) {
    assert.ok(paidState.output_card_id); assert.equal(paidState.cancelled_at, null);
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE status='FUSED_BURNED'").first()).n, 10);
  } else {
    assert.ok(paidState.cancelled_at);
    assert.equal((await db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE status='OWNED'").first()).n, 11);
  }
  assert.equal((await db.prepare('SELECT status FROM quest_card_stake_intents WHERE intent_id=?').bind(stake.intentId).first()).status,
    paidOnChain ? 'VERIFIED' : 'EXPIRED');
  const route = createApiRouter({ env: { A9_PUBLIC_ORIGIN: 'https://app.fixture', A9_CARD_FUSE_ENABLED: '0', A9_CARD_STAKE_ENABLED: '0' },
    identityStore: { db }, questCardEngine: { requireOnchainVerification: true, onchainTransferVerifier() {}, createPaidCardIntent() {} },
    stateStore: { getProtocolState: () => ({}), getTiming: () => ({}) } });
  for (const [pathname, body] of [['/api/cards/payment-intents', { kind: 'FUSE' }], ['/api/cards/stake-intent', {}]]) {
    assert.equal((await route({ method: 'POST', pathname, body, headers: { origin: 'https://app.fixture' } })).status, 403);
  }
});
}

test('P0-2 & P1-7: createPayoutDaemon forwards preflight opts for 0s fresh order send, keeps 300s fail-closed on incomplete/RPC errors, and reconciles attempt>=2 across snapshot restore', async () => {
  // 1) Daemon default payoutVerifier forwards preflight/nowSec so fresh orders broadcast immediately (at t+3s, no 300s wait)
  const db = createSqliteD1(FRESH_SCHEMA);
  // Quote the order through the same synthetic network, master and hot wallet as the daemon.
  const checkout = { network: 'testnet', jettonMasterAddress: MASTER, hotWalletAddress: HOT, open: true };
  const presaleStore = new D1PresaleStore({ db, ...checkout });
  const order = await presaleStore.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
  assert.equal(order.quoteState, 'LOCKED');
  assert.equal(order.network, 'testnet');
  assert.equal(order.payTo, HOT);

  let inboundDelivered = false;
  let v3Mode = 'empty'; // 'empty' | 'rpc_error' | 'truncated'
  const daemonTc = new TonCenterClient({
    apiBase: 'https://daemon-fixture.invalid/api/v2',
    v3ApiBase: 'https://daemon-fixture.invalid/api/v3',
    minIntervalMs: 0,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/jetton/transfers')) {
        if (v3Mode === 'rpc_error') return { ok: false, status: 502, json: async () => ({ error: 'bad gateway' }) };
        if (v3Mode === 'truncated') {
          const fakePage = Array.from({ length: 50 }, (_, idx) => ({
            query_id: String(900000 + idx),
            destination: BUYER,
            amount: '1',
            transaction_aborted: false,
            trace_incomplete: false,
            transaction_hash: hex(800 + idx),
          }));
          return { ok: true, status: 200, json: async () => ({ jetton_transfers: fakePage }) };
        }
        return { ok: true, status: 200, json: async () => ({ jetton_transfers: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
    },
  });
  daemonTc.fetchInboundTransfersSince = async () => {
    if (inboundDelivered) return { transfers: [], nextCursor: { lt: '1001', hash: hex(501) }, canAdvanceCursor: true, scanComplete: true };
    inboundDelivered = true;
    return {
      transfers: [{
        txHash: hex(501),
        lt: '1001',
        utime: NOW + 1,
        finality: 'finalized',
        from: BUYER,
        to: HOT,
        valueNano: order.payTonNano,
        memo: order.memo,
      }],
      nextCursor: { lt: '1001', hash: hex(501) },
      canAdvanceCursor: true,
      scanComplete: true,
    };
  };
  daemonTc.fetchAccountBalanceNano = async () => 50_000_000_000n;
  daemonTc.fetchHotWalletInventoryState = async () => ({
    jettonWallet: '0:' + '77'.repeat(32),
    walletLt: '100',
    a9BalanceRaw: '10000000000000000',
    balanceAvailable: true,
  });

  const sentInstructions = [];
  const daemon = createPayoutDaemon({
    db,
    env: {
      A9_NETWORK: 'testnet',
      A9_SQLITE_PATH: ':memory:',
      TONCENTER_API_BASE: 'https://daemon-fixture.invalid/api/v2',
      A9_PRESALE_HOT_WALLET_ADDRESS: HOT,
      A9_PRESALE_HOT_WALLET_NAME: 'presale-w',
      A9_JETTON_MASTER_ADDRESS: MASTER,
      A9_PRESALE_OPEN: '1',
      OPS_EXECUTE: '1',
      OPS_CONFIRM: 'YES',
    },
    executeFlag: true,
    tonCenter: daemonTc,
    presaleA9Broadcaster: async (inst) => {
      sentInstructions.push(inst);
      return { txHash: hex(502) };
    },
    presaleRefundBroadcaster: async () => assert.fail('fresh checkout fixture must not enter real refund handling'),
    logger: quiet,
  });

  // Fail-closed when scan is RPC error or truncated even at NOW + 5s (fresh order)
  v3Mode = 'rpc_error';
  await daemon.runOnce(NOW + 2);
  assert.equal(sentInstructions.length, 0, 'RPC failure during preflight must NOT authorize send');
  v3Mode = 'truncated';
  await daemon.runOnce(NOW + 3);
  assert.equal(sentInstructions.length, 0, 'truncated scan during preflight must NOT authorize send');

  // Complete clean scan on fresh order (attempts === 0) at NOW + 4s (only 4s old, < 300s!) authorizes immediate send!
  v3Mode = 'empty';
  await daemon.runOnce(NOW + 4);
  assert.equal(sentInstructions.length, 1, 'fresh order must broadcast immediately without waiting 300s');
  const expectedQid1 = await derivePayoutQueryId({ kind: 'A9', orderId: order.orderId, inboundTxHash: hex(501), attempt: 1 });
  assert.equal(sentInstructions[0].queryId, expectedQid1);

  // Non-preflight verification (SENT state) at NOW + 10s (< 300s) MUST still return PENDING (preserving 300s window)
  const sentPayout = await daemon.presaleEngine.repo.getPayout(`a9:${order.orderId}`);
  const midCheck = await daemonTc.verifyOutboundPayout(HOT, sentPayout, { jettonMasterAddress: MASTER, nowSec: NOW + 10 });
  assert.equal(midCheck.state, 'PENDING', 'non-preflight SENT check within 300s must stay PENDING');

  // 2) Snapshot restore double-spend defense across attempt=2 (both A9 & REFUND)
  for (const [kind, status] of [['A9', 'PENDING'], ['A9', 'RETRY'], ['REFUND', 'PENDING'], ['REFUND', 'RETRY']]) {
    const restoreDb = createSqliteD1(FRESH_SCHEMA);
    const store = new D1PresaleStore({ db: restoreDb, ...checkout });
    const ord = await store.createOrderIntent(BUYER, null, NOW, { skuId: 'chest_bronze' });
    const inHash = hex(kind === 'A9' ? 601 : 602);
    const paySec = kind === 'A9' ? NOW + 1 : NOW + 2000; // late payment triggers REFUND
    const credited = await store.ingestInbound({
      txHash: inHash,
      from: BUYER,
      to: HOT,
      valueNano: ord.payTonNano,
      memo: ord.memo,
      utime: paySec,
      finality: 'finalized',
    }, paySec, { requireIndexedTime: true });
    assert.equal(credited.action, kind === 'A9' ? 'CONFIRM' : 'REFUND');
    if (kind === 'A9') await store.queueConfirmedPayouts(paySec + 3601);
    if (status === 'RETRY') await restoreDb.prepare("UPDATE presale_payouts SET status='RETRY', attempts=1").run();

    // At this moment DB has status='PENDING', attempts=0, queryId=attempt1.
    // Suppose real life crashed on attempt 1 (aborted on-chain) and succeeded on attempt 2 (confirmed on-chain),
    // and then ops restored this exact PENDING (attempts=0) DB snapshot!
    const [pendingRow] = await store.repo.listOpenPayouts();
    const qidAttempt1 = await derivePayoutQueryId({ kind, orderId: ord.orderId, inboundTxHash: inHash, attempt: 1 });
    const qidAttempt2 = await derivePayoutQueryId({ kind, orderId: ord.orderId, inboundTxHash: inHash, attempt: 2 });
    assert.notEqual(qidAttempt1, qidAttempt2);
    assert.equal(pendingRow.queryId, qidAttempt1);

    const tcRestore = new TonCenterClient({
      apiBase: 'https://restore-fixture.invalid/api/v2',
      v3ApiBase: 'https://restore-fixture.invalid/api/v3',
      minIntervalMs: 0,
      fetchImpl: async (url) => {
        const u = String(url);
        if (new URL(u).pathname.endsWith('/transactions')) {
          const qs = new URL(u).searchParams;
          assert.equal(qs.get('account'), BUYER);
          assert.equal(qs.get('hash'), hex(712));
          return Response.json({ transactions: [{
            hash: hex(712), account: BUYER, mc_block_seqno: 18,
            description: { aborted: false, action: { success: true } },
            in_msg: { hash: hex(722), source: HOT, destination: BUYER, value: pendingRow.amount, bounced: false },
          }] });
        }
        assert.ok(Number(new URL(u).searchParams.get('start_utime')) <= paySec);
        if (u.includes('/jetton/transfers')) {
          assert.equal(new URL(u).searchParams.get('jetton_master'), MASTER);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              jetton_transfers: [
                { query_id: qidAttempt1, source: HOT, destination: BUYER, jetton_master: MASTER, amount: pendingRow.amount, transaction_aborted: true, trace_incomplete: false, transaction_hash: hex(701) },
                { query_id: qidAttempt2, source: HOT, destination: BUYER, jetton_master: MASTER, amount: pendingRow.amount, transaction_aborted: false, trace_incomplete: false, transaction_hash: hex(702) },
              ],
            }),
          };
        }
        if (u.includes('/messages')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              messages: [
                { destination: BUYER, value: pendingRow.amount, bounced: true, aborted: true, trace_incomplete: false, in_msg_tx_hash: hex(711), message_content: { decoded: { comment: `refund:${qidAttempt1}` } } },
                { destination: BUYER, value: pendingRow.amount, bounced: false, aborted: false, trace_incomplete: false, hash: hex(722), in_msg_tx_hash: hex(712), message_content: { decoded: { comment: `refund:${qidAttempt2}` } } },
              ],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });

    let rebroadcasts = 0;
    const res = await store.processPayouts(paySec + 4000, {
      verifier: (p, opts) => tcRestore.verifyOutboundPayout(HOT, p, { ...opts, jettonMasterAddress: MASTER }),
      a9Broadcaster: async () => { rebroadcasts += 1; return { txHash: hex(799) }; },
      refundBroadcaster: async () => { rebroadcasts += 1; return { txHash: hex(799) }; },
      logger: quiet,
    });
    assert.equal(rebroadcasts, 0, `${kind} restored snapshot must NOT rebroadcast when attempt=2 already landed`);
    if (kind === 'A9') {
      // The restored index summary prevents rebroadcast, but cannot prove buyer credit.
      assert.equal(res.confirmed, 0);
      assert.equal((await store.getOrder(ord.orderId)).status, 'PAYOUT_PENDING');
      // A late, complete verified receipt for attempt 2 can still settle the restored order.
      const recovered = await store.processPayouts(paySec + 4001, {
        verifier: async (p) => confirmedA9Fixture({ ...p, queryId: qidAttempt2 }, HOT, { master: MASTER }),
        a9Broadcaster: async () => { rebroadcasts += 1; return { txHash: hex(799) }; },
        logger: quiet,
      });
      assert.equal(recovered.confirmed, 1);
      assert.equal(rebroadcasts, 0);
      assert.equal((await store.getOrder(ord.orderId)).status, 'COMPLETED');
    } else {
      assert.equal(res.confirmed, 1);
      assert.equal((await store.getOrder(ord.orderId)).status, 'REFUNDED');
    }
  }
});

test('unresolved historical random identifiers require reconciliation before a new transfer', async () => {
  const tc = new TonCenterClient({ apiBase: 'https://legacy-fixture.invalid/api/v2', minIntervalMs: 0,
    fetchImpl: async () => Response.json({ jetton_transfers: [], messages: [] }) });
  for (const kind of ['A9', 'REFUND']) {
    const result = await tc.verifyOutboundPayout(HOT, { kind, amount: '42', recipient: BUYER,
      orderId: 'historic', inboundTxHash: hex(900), queryId: '81', attempts: 1, createdAt: NOW,
    }, { nowSec: NOW + 1200, preflight: true });
    assert.equal(result.reason, 'LEGACY_QUERY_ID_REQUIRES_RECONCILIATION');
    assert.equal(result.state, 'PENDING');
  }
});

test('a reviewed market order can settle on verified full payment until refund preparation', async () => {
  for (const prepareRefund of [false, true]) {
    const f = await marketFixture();
    await f.partial();
    await f.db.prepare("UPDATE quest_card_listings SET reconcile_status = 'REFUND_REVIEW' WHERE listing_id = ?")
      .bind(f.listing.listingId).run();
    f.records.push(transfer(2, BUYER, TEAM, '4000000000', f.memo));
    const paymentTxHashes = [hex(1), hex(2)];
    if (prepareRefund) assert.equal((await f.resolve({ decision: 'PREPARE_REFUND', paymentTxHashes })).status, 200);
    const result = await f.resolve({ decision: 'COMPLETE', paymentTxHashes });
    assert.equal(result.status, prepareRefund ? 409 : 200);
    const listing = await f.db.prepare('SELECT status FROM quest_card_listings WHERE listing_id = ?')
      .bind(f.listing.listingId).first();
    assert.equal(listing.status, prepareRefund ? 'LOCKED' : 'FILLED');
  }
});
