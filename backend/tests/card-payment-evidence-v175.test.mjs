import test from 'node:test';
import assert from 'node:assert/strict';
import { D1QuestCardEngine } from '../src/d1-quest-card-store.mjs';
import { TonCenterClient } from '../src/toncenter.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const hex = n => n.toString(16).padStart(64, '0');
const address = n => '0:' + hex(n);
const buyer = address(1), seller = address(2), team = address(3), master = address(4);
const actor = { userId: 'buyer', walletAddress: buyer };
const audit = { scope: 'admin:write', operatorId: 'operator', actorHint: 'operator', jti: 'test', path: '/test' };
const now = 1_800_000_000;
const client = () => new TonCenterClient({ apiBase: 'https://fixture.invalid/api/v2', protocolVersion: 'v17.5',
  fetchImpl: () => assert.fail('offline fixture') });

function fixture() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const rows = [], received = new Set();
  let absenceChecks = 0;
  const verifyNoPayment = async () => {
    ++absenceChecks;
    return { state: 'FINAL_NO_PAYMENT', coveredThrough: now + 200000 };
  };
  const engine = () => {
    const tc = client();
    tc._requestV3 = async path => {
      const params = new URL(path, 'https://fixture.invalid').searchParams;
      const offset = Number(params.get('offset'));
      return { jetton_transfers: rows.slice(offset, offset + Number(params.get('limit'))) };
    };
    // Two-hop cryptographic verification is covered separately by card-delivery-v175.
    tc._verifyA9Delivery = async ({ candidate }) => {
      const hash = candidate.transaction_hash;
      assert.ok((await db.prepare("SELECT 1 FROM quest_card_events WHERE event_type='PAYMENT_EVIDENCE' AND instr(detail_json, ?) > 0")
        .bind(hash).first()), 'the candidate must survive a restart before looking up the receipt');
      if (candidate.offline) throw new Error('fixture unavailable');
      return received.has(hash) ? { recipientTxHash: hex(55) } : null;
    };
    return new D1QuestCardEngine({ db, teamWalletAddress: team, requireOnchainVerification: true,
      noPaymentVerifier: verifyNoPayment,
      onchainTransferVerifier: args => tc.verifyA9JettonTransfers({ ...args, jettonMasterAddress: master }) });
  };
  const transfer = (n, memo, destination, amount, extra = {}) => ({
    source: buyer, destination, amount, query_id: String(n), transaction_hash: hex(n),
    transaction_now: now + 5, comment: memo, jetton_master: master, ...extra,
  });
  return { db, rows, received, engine, transfer, verifyNoPayment, checks: () => absenceChecks };
}

async function market() {
  const f = fixture();
  const engine = f.engine();
  const owner = { userId: 'seller', walletAddress: seller };
  const card = await engine.mintCard({ ...owner, tier: 'T1', tradable: true, sourceKind: 'CHEST' }, now);
  const { listingId } = await engine.createListing({ ...owner, cardId: card.cardId, askA9Raw: '12500000000' }, now + 1);
  const order = { listingId, buyerUserId: 'buyer' };
  const { dualTransferPlan: plan } = await engine.lockListingForBuy({ ...order, buyerWalletAddress: buyer }, now + 2);
  order.memo = plan.memo;
  const { expiresAt } = await engine.prepareListingPayment({ ...order, walletAddress: buyer }, now + 3);
  const transfer = (n, leg, extra) => f.transfer(n, order.memo, leg.to, leg.a9AmountRaw, extra);
  return { ...f, order, expiresAt, sellerTx: (n, extra) => transfer(n, plan.sellerTransfer, extra),
    teamTx: n => transfer(n, plan.teamFeeTransfer),
    confirm: () => f.engine().confirmListingTrade(order, now + 6),
    reconcile: (delay, verifyNoPayment = f.verifyNoPayment) =>
      f.engine().reconcileExpiredMarketPayments(expiresAt + delay, { verifyNoPayment }),
    resolve: (decision, paymentTxHashes) => f.engine().resolvePartialMarketPayment({
      listingId, decision, paymentTxHashes, agreementRef: 'test', audit }, expiresAt + 90000) };
}

test('v17.5: an unconfirmed market debit survives empty scans and admin review until both receipts arrive', async () => {
  const f = await market();
  f.rows.push(f.sellerTx(1));
  await assert.rejects(f.confirm(), { code: 'ONCHAIN_TX_PENDING', emptyScan: false, reason: 'A9_RECIPIENT_RECEIPT_UNVERIFIED' });
  f.rows.length = 0;
  assert.equal((await f.reconcile(10))[0].status, 'ONCHAIN_TX_PENDING');
  assert.equal((await f.reconcile(86401))[0].status, 'REFUND_REVIEW');
  await assert.rejects(f.resolve('REFUND', []), { code: 'PAYMENT_STATE_UNRESOLVED' });
  assert.equal(f.checks(), 0);
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_listings').first()).status, 'LOCKED');
  f.rows.push(f.sellerTx(1), f.teamTx(2));
  f.received.add(hex(1)).add(hex(2));
  assert.equal((await f.resolve('COMPLETE', [hex(1), hex(2)])).status, 'FILLED');
  assert.equal((await f.db.prepare('SELECT owner_user_id FROM quest_cards').first()).owner_user_id, 'buyer');
});

test('v17.5: a missing first receipt cannot hide a second real payment or permit a partial refund', async () => {
  const f = await market();
  f.rows.push(f.sellerTx(1), f.teamTx(2));
  f.received.add(hex(2));
  await assert.rejects(f.confirm(), error => error.code === 'PARTIAL_PAYMENT_DETECTED'
    && error.matchedTransfers[0].txHash === hex(2));
  f.rows.shift();
  await assert.rejects(f.resolve('PREPARE_REFUND', [hex(2)]), { code: 'PAYMENT_EVIDENCE_MISMATCH' });
  f.rows.unshift(f.sellerTx(1));
  f.received.add(hex(1));
  assert.equal((await f.reconcile(30))[0].status, 'FILLED');
  assert.equal(f.checks(), 0);
});

test('v17.5: a different JettonMaster is never evidence, even when every other field matches', async () => {
  const f = await market();
  f.rows.push(f.sellerTx(1, { jetton_master: address(90) }));
  assert.equal((await f.reconcile(10))[0].status, 'RELEASED');
  assert.equal(f.checks(), 1);
  assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM quest_card_events WHERE event_type='PAYMENT_EVIDENCE'").first()).n, 0);
});

test('v17.5: competing payment observation wins over an in-flight negative market scan', async () => {
  const f = await market();
  const result = await f.reconcile(30, async () => {
    f.rows.push(f.sellerTx(1, { decoded_payload: { comment: 'different-order' } }));
    await assert.rejects(f.confirm(), { emptyScan: false });
    return f.verifyNoPayment();
  });
  assert.equal(result[0].status, 'ONCHAIN_TX_PENDING');
  assert.equal((await f.db.prepare('SELECT status FROM quest_card_listings').first()).status, 'LOCKED');
});

for (const kind of ['OFFICIAL_CAP', 'FUSE']) {
  test('v17.5: ' + kind + ' preserves the order across restart, manual review and a delayed receipt', async () => {
    const f = fixture();
    const engine = f.engine();
    const cardIds = [];
    if (kind === 'FUSE') {
      for (let i = 0; i < 10; i++) cardIds.push((await engine.mintCard({ ...actor, tier: 'T1' }, now)).cardId);
    }
    const order = await engine.createPaidCardIntent({ ...actor, kind, tier: 'T4', cardIds }, now + 1);
    const original = f.transfer(1, order.memo, team, order.amountRaw);
    f.rows.push(original);
    const check = () => f.engine().confirmPaidCardIntent({ ...actor, intentId: order.intentId }, now + 8);
    await assert.rejects(check(), { code: 'ONCHAIN_TX_PENDING', emptyScan: false });
    f.rows.length = 0;
    await f.engine().reconcileExpiredPaidCardIntents(now + 1000, f.verifyNoPayment);
    await f.engine().reconcileExpiredPaidCardIntents(now + 90000, f.verifyNoPayment);
    const review = () => f.engine().resolvePaidCardIntent({ intentId: order.intentId, audit, nowSec: now + 90001 });
    await assert.rejects(review(), { code: 'PAID_INTENT_UNRESOLVED' });
    assert.equal((await f.engine().listPaidCardIntents(actor.userId)).items[0].status, 'REVIEW');
    assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM quest_cards WHERE status='LOCKED_FOR_FUSION'").first()).n, cardIds.length);
    assert.equal(f.checks(), 0);
    f.rows.push(original);
    f.received.add(hex(1));
    assert.equal((await review()).status, 'FULFILLED');
    assert.equal((await review()).status, 'FULFILLED');
    assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM quest_card_used_tx_hashes').first()).n, 1);
  });
}

test('v17.5: missing first receipt cannot hide a later valid transfer for the same order after pagination', async () => {
  const f = fixture();
  const order = await f.engine().createPaidCardIntent({ ...actor, kind: 'OFFICIAL_CAP', tier: 'T4' }, now + 1);
  f.rows.push(f.transfer(1, order.memo, team, order.amountRaw));
  for (let i = 2; i <= 150; i++) f.rows.push(f.transfer(i, 'other', team, '1'));
  f.rows.push(f.transfer(151, order.memo, team, order.amountRaw));
  f.received.add(hex(151));
  const check = () => f.engine().confirmPaidCardIntent({ ...actor, intentId: order.intentId }, now + 6);
  await assert.rejects(check(), { code: 'ONCHAIN_SCAN_INCOMPLETE' });
  assert.equal((await check()).card.tier, 'T4');
  assert.equal((await f.db.prepare('SELECT tx_hash FROM quest_card_used_tx_hashes').first()).tx_hash, hex(151));
});

test('v17.5: neither an unavailable receipt nor an empty later index can authorize release', async () => {
  const f = await market();
  f.rows.push(f.sellerTx(1, { offline: true }));
  await assert.rejects(f.confirm(), { code: 'ONCHAIN_VERIFIER_UNAVAILABLE', hasPaymentEvidence: true });
  f.rows.length = 0;
  assert.equal((await f.reconcile(30))[0].status, 'ONCHAIN_TX_PENDING');
  assert.equal(f.checks(), 0);
});

test('v17.5: absence requires both networks, verified heads and bounded account history, including an empty wallet', async () => {
  const tc = client();
  const direct = { ok: true, result: { init: { workchain: -1, root_hash: 'F6OpKZKqvqeFp6CQmFomXNMfMj2EnaUSOXN+Mh+wVWk=' },
    last: { workchain: -1, seqno: 50 } } };
  const indexed = { last: { workchain: -1, seqno: 51, global_id: -239 } };
  const block = { workchain: -1, shard: '-9223372036854775808', seqno: 50, root_hash: hex(2) };
  const head = { lt: '0', hash: hex(0) };
  const tx = { account: buyer, lt: '1', hash: hex(1), prev_trans_lt: '0', now: now + 20,
    mc_block_seqno: 50, out_msgs: [], finality: 'finalized', emulated: false };
  tc._request = async path => {
    if (path === '/getMasterchainInfo') return direct;
    if (path.startsWith('/getAddressInformation')) return { ok: true, result: { block_id: block, last_transaction_id: head } };
    if (path.startsWith('/getBlockHeader')) return { ok: true, result: { id: { ...block }, gen_utime: now + 1000 } };
    throw Error(path);
  };
  tc._requestV3 = async path => path === '/masterchainInfo' ? indexed : { transactions: [tx] };
  const state = async () => (await tc.verifyMarketNoPayment({ senderAddress: buyer, minUtime: now, expiresAt: now + 300,
    paymentRecipients: [team], paymentMemo: 'cap:T4:999', jettonMasterAddress: master })).state;
  for (const empty of [true, false]) {
    if (!empty) Object.assign(head, { lt: tx.lt, hash: tx.hash });
    assert.equal(await state(), 'FINAL_NO_PAYMENT');
    for (const [obj, key, value] of [[direct.result.init, 'root_hash', hex(7)], [indexed.last, 'global_id', -3],
      [direct.result.last, 'seqno', 49], [indexed.last, 'seqno', 49], [direct.result, 'last', undefined],
      [indexed, 'errors', ['unavailable']], [block, 'workchain', 0], [block, 'seqno', 51]]) {
      const prev = obj[key];
      obj[key] = value;
      assert.equal(await state(), 'PENDING', key);
      obj[key] = prev;
    }
  }
  for (const changes of [{ mc_block_seqno: 51 }, { finality: 'pending' }, { emulated: true }, { now: now + 2000 }]) {
    const original = { ...tx };
    Object.assign(tx, changes);
    assert.equal(await state(), 'PENDING');
    Object.assign(tx, original);
  }
});

test('v17.5: a late candidate during a no-payment scan rolls back cancellation and all audit writes', async () => {
  const f = fixture();
  const engine = f.engine();
  const order = await engine.createPaidCardIntent({ ...actor, kind: 'OFFICIAL_CAP', tier: 'T4' }, now + 1);
  engine.noPaymentVerifier = async () => {
    f.rows.push(f.transfer(1, order.memo, team, order.amountRaw));
    await assert.rejects(f.engine().confirmPaidCardIntent({ ...actor, intentId: order.intentId }, now + 90001),
      { code: 'ONCHAIN_TX_PENDING', emptyScan: false });
    return f.verifyNoPayment();
  };
  await assert.rejects(engine.resolvePaidCardIntent({ intentId: order.intentId, audit, nowSec: now + 90000 }),
    { code: 'PAID_INTENT_UNRESOLVED' });
  assert.equal((await f.db.prepare('SELECT cancelled_at FROM quest_card_paid_intents').first()).cancelled_at, null);
  assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM admin_audit_logs').first()).n, 0);
});

test('v17.5: even a verifier reporting only the receipt conflict reason protects an order across restart', async () => {
  const f = await market();
  const engine = f.engine();
  engine.onchainTransferVerifier = async () => ({
    verified: false, pending: true, reason: 'A9_RECIPIENT_RECEIPT_UNVERIFIED', matchedCount: 0, matchedTransfers: [],
  });
  await assert.rejects(engine.confirmListingTrade(f.order, now + 6), { emptyScan: false });
  assert.equal((await f.reconcile(100))[0].status, 'ONCHAIN_TX_PENDING');
  assert.equal(f.checks(), 0);
});

test('fusion · a missing receipt, two concurrent confirmations and a replay issue one upgrade', async () => {
  const f = fixture(), store = f.engine();
  const cardIds = [];
  for (let i=0; i<10; i++) cardIds.push((await store.mintCard({ ...actor, tier:'T1' },now)).cardId);
  const order = await store.createPaidCardIntent({ ...actor, kind:'FUSE', tier:'T1', cardIds }, now + 1);
  assert.equal(order.amountRaw,'5000000000');
  const confirm = () => f.engine().confirmPaidCardIntent({ ...actor, intentId:order.intentId }, now + 8);
  f.rows.push(f.transfer(1,order.memo,team,order.amountRaw));
  await assert.rejects(confirm(), {code:'ONCHAIN_TX_PENDING'});
  const count = async clause => (await f.db.prepare('SELECT COUNT(*) AS n FROM quest_cards WHERE '+clause).first()).n;
  assert.equal(await count("status='LOCKED_FOR_FUSION'"),10);
  assert.equal(await count("tier='T2'"),0);
  f.received.add(hex(1));
  const results = await Promise.all([confirm(),confirm()]);
  const again = await confirm();
  assert.ok(again.alreadyCompleted);
  assert.ok(results.every(r=>r.outputCard.cardId===again.outputCard.cardId));
  assert.equal(await count("status='FUSED_BURNED'"),10);
  assert.equal(await count("tier='T2' AND status='OWNED'"),1);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM quest_card_used_tx_hashes').first()).n,1);
});
