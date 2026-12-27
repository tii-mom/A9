// D-10 card A9 liability accounting: read-only report, CLI, monitor/overview
// integration and fail-closed behavior. No A9 refund/transfer is ever issued.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { bootstrapSql } from '../../backend/db/init-local.mjs';
import { readCardLiability } from '../lib/card-liability.mjs';
import { reconcile } from '../reconcile.mjs';
import { evaluateMonitor } from '../monitor.mjs';
import { buildOperatorOverview, defaultOperatorSettings, formatOperatorOverview } from '../../backend/src/operator-overview.mjs';

const NOW = 1_800_000_000;
const SELLER = '0:' + 'a'.repeat(64);
const TEAM = '0:' + 'b'.repeat(64);
const BUYER = '0:' + 'c'.repeat(64);
const OTHER = '0:' + 'd'.repeat(64);
const CLI = join(import.meta.dirname, '..', 'card-liability.mjs');

function emptyDb(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(bootstrapSql());
  return db;
}

function listing(db, row) {
  db.prepare(`INSERT INTO quest_card_listings
    (listing_id,card_id,seller_user_id,seller_wallet_key,seller_wallet_address,tier,face_value_raw,ask_a9_raw,
     fee_bps,status,buyer_user_id,buyer_wallet_key,buyer_wallet_address,order_memo,lock_until,locked_at,
     seller_net_a9_raw,team_fee_a9_raw,payment_submitted,reconcile_status,team_fee_wallet_address,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.listingId, row.cardId, 'seller-user', 'seller-key', row.sellerWallet ?? SELLER, row.tier ?? 'T2',
    '1000000000000', row.ask ?? '1000000000000', 400, row.status ?? 'LOCKED',
    'buyer-user', 'buyer-key', row.buyerWallet ?? BUYER, row.memo ?? ('memo:' + row.listingId),
    row.lockUntil ?? NOW - 10, NOW - 100, row.sellerNet ?? '600000000000', row.teamFee ?? '400000000000',
    row.paymentSubmitted ?? 1, row.reconcileStatus ?? null, row.teamWallet ?? TEAM,
    NOW - 200, NOW - 10,
  );
}

function event(db, id, cardId, type, detail) {
  db.prepare(`INSERT INTO quest_card_events(event_id,card_id,event_type,actor_user_id,detail_json,created_at)
    VALUES(?,?,?,?,?,?)`).run(id, cardId, type, 'tester', JSON.stringify(detail), NOW - 20);
}

function paidIntent(db, id, { kind = 'FUSE', amount = '50000000000', output = null, cancelled = null, expires = NOW - 90_000 } = {}) {
  db.prepare(`INSERT INTO quest_card_paid_intents
    (intent_id,user_id,wallet_key,wallet_address,kind,tier,memo,amount_raw,recipient,created_at,expires_at,
     cancelled_at,card_ids_json,output_card_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'user-1', 'wallet-key-1', BUYER, kind, 'T2', 'memo:' + id, amount, TEAM,
    NOW - 100_000, expires, cancelled, JSON.stringify(['card-1', 'card-2']), output,
  );
}

function stakeIntent(db, id, status, prepared) {
  db.prepare(`INSERT INTO quest_card_stake_intents
    (intent_id,round_id,user_id,wallet_key,wallet_address,card_ids_json,card_count,free_card_count,
     highest_tier,total_face_raw,stake_tx_hash,card_verified,status,created_at,updated_at,expires_at,
     baseline_stake_raw,signing_prepared_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, 1, 'user-1', 'wallet-key-1', BUYER, JSON.stringify(['card-1']), 1, 0, 'T2', '1000000000000',
    prepared ? 'stake-tx' : null, 0, status, NOW - 1000, NOW - 100, NOW + 600, '0', prepared ? NOW - 50 : null,
  );
}

function richFixture(t) {
  const db = emptyDb(t);
  // l1: partial payment — only the seller leg has arrived (600 A9). No plan yet.
  listing(db, { listingId: 'l1', cardId: 'c1', reconcileStatus: 'PARTIAL_PAYMENT', ask: '1000000000000' });
  event(db, 'e-partial-1', 'c1', 'PARTIAL_PAYMENT_RECONCILE', {
    listingId: 'l1', matchedTransfers: [{ destination: SELLER, amountRaw: '600000000000', txHash: 'tx-seller-1' }],
  });
  // l2: refund review — prepared plan for both legs (seller 600 + team 400).
  listing(db, { listingId: 'l2', cardId: 'c2', reconcileStatus: 'REFUND_REVIEW', ask: '1000000000000' });
  event(db, 'e-prepare-2', 'c2', 'MARKET_REFUND_PREPARED', {
    agreementRef: 'AGR-2',
    plan: [
      { paymentTxHash: 'tx-seller-2', senderAddress: SELLER, recipient: BUYER, amountRaw: '600000000000', memo: 'refund:l2:tx-seller-2' },
      { paymentTxHash: 'tx-team-2', senderAddress: TEAM, recipient: BUYER, amountRaw: '400000000000', memo: 'refund:l2:tx-team-2' },
    ],
  });
  // Paid intents: one review-flagged FUSE, one overdue OFFICIAL_CAP, one fulfilled, one cancelled, one in-window.
  paidIntent(db, 'pi-review', { kind: 'FUSE', amount: '50000000000' });
  event(db, 'paid-review:pi-review', null, 'PAID_CARD_REVIEW', { intentId: 'pi-review' });
  paidIntent(db, 'pi-overdue', { kind: 'OFFICIAL_CAP', amount: '500000000000' });
  paidIntent(db, 'pi-fulfilled', { amount: '90000000000', output: 'card-out' });
  paidIntent(db, 'pi-cancelled', { amount: '90000000000', cancelled: NOW - 10 });
  paidIntent(db, 'pi-window', { amount: '100000000000', expires: NOW + 600 });
  // Stake: one REVIEW, one prepared PENDING, one unprepared PENDING.
  stakeIntent(db, 'si-review', 'REVIEW', true);
  stakeIntent(db, 'si-prepared', 'PENDING', true);
  stakeIntent(db, 'si-unprepared', 'PENDING', false);
  // Fresh heartbeat so the unified GRAM reserve is computable (empty presale
  // obligations => advisory buffer only; card A9 must NOT appear in it).
  db.prepare(`INSERT INTO runner_heartbeats(runner_id,role,network,last_seen_at,meta_json) VALUES('r-card','payout_daemon','mainnet',?,?)`)
    .run(NOW, JSON.stringify({ status: 'ok', executeLive: true,
      inventory: { presale: { ok: true, network: 'mainnet', gramNano: '1000000000', fetchedAt: NOW } } }));
  return db;
}

test('card liability counts market partial/refund plan and paid intents; no A9 is included in the unified GRAM reserve', t => {
  const db = richFixture(t);
  const report = readCardLiability(db, { nowSec: NOW });
  assert.equal(report.schema, 'a9-card-liability/1');
  assert.equal(report.status, 'ACTION_REQUIRED');
  assert.equal(report.reserveIncluded, false);
  assert.equal(report.reservePolicy, 'NOT_IN_UNIFIED_GRAM_RESERVE');
  const c = report.counts;
  assert.equal(c.marketOpen, 2);
  assert.equal(c.marketPartialPayment, 1);
  assert.equal(c.marketRefundReview, 1);
  assert.equal(c.marketRefundQueueUnresolved, 0);
  assert.equal(c.paidIntentsOpen, 3, 'review + overdue + in-window open intents');
  assert.equal(c.paidIntentReview, 1);
  assert.equal(c.paidIntentOverdue, 1);
  assert.equal(c.stakeReview, 1);
  assert.equal(c.stakePrepared, 1);
  // Market: 600 + (600 + 400) = 1,600 A9; paid intents: 50 + 500 = 550 A9.
  assert.equal(report.amounts.marketExposureA9Raw, '1600000000000');
  assert.equal(report.amounts.paidIntentReviewA9Raw, '50000000000');
  assert.equal(report.amounts.paidIntentOverdueA9Raw, '500000000000');
  assert.equal(report.a9AtRiskRaw, '2150000000000');

  const l1 = report.items.find(i => i.listingId === 'l1');
  assert.equal(l1.kind, 'PARTIAL_PAYMENT');
  assert.equal(l1.exposureA9Raw, '600000000000');
  assert.equal(l1.amountBasis, 'partial_payment_evidence');
  assert.equal(l1.responsibility.sellerLegA9Raw, '600000000000');
  assert.equal(l1.responsibility.teamLegA9Raw, null);
  assert.equal(l1.reserveIncluded, false);
  assert.equal(l1.fundingSource, 'ORIGINAL_RECIPIENT_WALLET');
  assert.equal(l1.requiresOwnerDecision, true);

  const l2 = report.items.find(i => i.listingId === 'l2');
  assert.equal(l2.kind, 'REFUND_REVIEW');
  assert.equal(l2.exposureA9Raw, '1000000000000');
  assert.equal(l2.amountBasis, 'refund_plan');
  assert.equal(l2.responsibility.sellerLegA9Raw, '600000000000');
  assert.equal(l2.responsibility.teamLegA9Raw, '400000000000');
  assert.equal(l2.agreementRef, 'AGR-2');

  const review = report.items.find(i => i.intentId === 'pi-review');
  assert.equal(review.kind, 'PAID_CARD_REVIEW');
  assert.equal(review.cardKind, 'FUSE');
  assert.equal(review.amountA9Raw, '50000000000');
  assert.equal(review.reviewFlagged, true);
  assert.equal(review.paymentEvidencePersisted, false);
  assert.equal(review.reserveIncluded, false);
  const overdue = report.items.find(i => i.intentId === 'pi-overdue');
  assert.equal(overdue.kind, 'PAID_INTENT_OVERDUE_UNVERIFIED');
  assert.equal(overdue.cardKind, 'OFFICIAL_CAP');
  // Fulfilled/cancelled/intent-in-window are not liabilities.
  assert.ok(!report.items.some(i => i.intentId === 'pi-fulfilled' || i.intentId === 'pi-cancelled' || i.intentId === 'pi-window'));

  const stake = report.items.find(i => i.intentId === 'si-review');
  assert.equal(stake.category, 'STAKE_INTENT');
  assert.equal(stake.a9AmountRaw, '0');
  assert.equal(stake.fundingSource, 'NO_A9_TRANSFER_IN_STAKE_FLOW');
  assert.equal(report.ownerDecisions.length > 0, true);
  assert.equal(report.limitations.some(l => /没有持久化/.test(l)), true);
});

test('REFUND_QUEUE events are counted as unresolved manual refund exposure and never auto-refunded', t => {
  const db = emptyDb(t);
  listing(db, { listingId: 'lq', cardId: 'cq', status: 'LOCKED', reconcileStatus: null, paymentSubmitted: 0, lockUntil: NOW - 100 });
  event(db, 'e-q1', 'cq', 'REFUND_QUEUE', {
    listingId: 'lq', txHash: 'tx-q1', reason: 'UNDERPAID', sellerPaidA9Raw: '600000000000', teamFeePaidA9Raw: '0',
  });
  event(db, 'e-q2', 'cq', 'REFUND_QUEUE', {
    listingId: 'lq', txHash: 'tx-q1', reason: 'UNDERPAID', sellerPaidA9Raw: '600000000000', teamFeePaidA9Raw: '0',
  });
  const report = readCardLiability(db, { nowSec: NOW });
  assert.equal(report.status, 'ACTION_REQUIRED');
  assert.equal(report.counts.marketOpen, 1);
  assert.equal(report.counts.marketRefundQueueUnresolved, 1);
  assert.equal(report.amounts.marketExposureA9Raw, '600000000000');
  const item = report.items[0];
  assert.equal(item.kind, 'REFUND_QUEUE_UNRESOLVED');
  assert.equal(item.exposureA9Raw, '600000000000');
  assert.equal(item.responsibility.sellerLegA9Raw, '600000000000');
  assert.equal(item.responsibility.teamLegA9Raw, '0');
  assert.match(item.responsibility.note, /尚无自动退款/);
  assert.equal(report.reserveIncluded, false);
});

test('clean card tables are CLEAR; missing table/column is UNKNOWN (never a healthy zero)', t => {
  const db = emptyDb(t);
  const clean = readCardLiability(db, { nowSec: NOW });
  assert.equal(clean.status, 'CLEAR');
  assert.equal(clean.a9AtRiskRaw, '0');
  assert.equal(clean.reserveIncluded, false);

  db.exec('DROP TABLE quest_card_paid_intents');
  const missing = readCardLiability(db, { nowSec: NOW });
  assert.equal(missing.status, 'UNKNOWN');
  assert.ok(missing.missingTables.includes('quest_card_paid_intents'));
  assert.equal(missing.a9AtRiskRaw, null);
  assert.equal(missing.counts.marketOpen, null);

  const db2 = emptyDb(t);
  db2.exec('DROP INDEX IF EXISTS idx_quest_card_listings_status_lock_reconcile');
  db2.exec('ALTER TABLE quest_card_listings DROP COLUMN payment_submitted');
  const missingCol = readCardLiability(db2, { nowSec: NOW });
  assert.equal(missingCol.status, 'UNKNOWN');
  assert.ok(missingCol.missingTables.includes('quest_card_listings.payment_submitted'));
});

test('card-liability CLI is read-only, returns 1 for ACTION_REQUIRED and 2 for UNKNOWN/missing tables', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-card-liability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'ledger.sqlite');
  const db = new DatabaseSync(file);
  db.exec(bootstrapSql());
  db.close();
  // Create the rich fixture in the file DB (re-open, seed, close).
  const seedDb = new DatabaseSync(file);
  seedDb.exec('PRAGMA ignore_check_constraints = ON');
  listing(seedDb, { listingId: 'l1', cardId: 'c1', reconcileStatus: 'PARTIAL_PAYMENT', ask: '1000000000000' });
  event(seedDb, 'e-partial-1', 'c1', 'PARTIAL_PAYMENT_RECONCILE', {
    listingId: 'l1', matchedTransfers: [{ destination: SELLER, amountRaw: '600000000000', txHash: 'tx-seller-1' }],
  });
  seedDb.close();
  const cli = spawnSync(process.execPath, [CLI, '--db', file, '--now', String(NOW * 1000), '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.status, 'ACTION_REQUIRED');
  assert.equal(report.items[0].listingId, 'l1');
  // Read-only: calling the CLI twice returns the same report (no state written).
  const again = spawnSync(process.execPath, [CLI, '--db', file, '--now', String(NOW * 1000), '--json'], { encoding: 'utf8' });
  assert.equal(again.status, 1);
  assert.equal(again.stdout, cli.stdout);

  const emptyFile = join(dir, 'empty.sqlite');
  const db3 = new DatabaseSync(emptyFile);
  db3.exec(bootstrapSql());
  db3.close();
  const zero = spawnSync(process.execPath, [CLI, '--db', emptyFile, '--now', String(NOW * 1000), '--json'], { encoding: 'utf8' });
  assert.equal(zero.status, 0);
  assert.equal(JSON.parse(zero.stdout).status, 'CLEAR');

  const bad = new DatabaseSync(emptyFile);
  bad.exec('DROP TABLE quest_card_events');
  bad.close();
  const unknown = spawnSync(process.execPath, [CLI, '--db', emptyFile, '--now', String(NOW * 1000)], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stdout, /UNKNOWN/);
});

test('reconcile, monitor and operator-overview surface open card A9 liabilities without touching unified reserve', async t => {
  const db = richFixture(t);
  const nowMs = NOW * 1000;
  const report = reconcile(db, { nowMs, network: 'mainnet' });
  const codes = new Set(report.anomalies.map(a => a.code));
  assert.ok(codes.has('CARD_MARKET_LIABILITY_OPEN'), [...codes].join(','));
  assert.ok(codes.has('CARD_PAID_INTENT_REVIEW'));
  assert.ok(codes.has('CARD_PAID_INTENT_OVERDUE'));
  assert.ok(codes.has('CARD_STAKE_REVIEW'));
  assert.equal(report.summary.cardLiability.status, 'ACTION_REQUIRED');
  assert.equal(report.summary.cardLiability.reserveIncluded, false);
  assert.equal(report.summary.cardLiability.a9AtRiskRaw, '2150000000000');
  // Card A9 is NOT folded into the unified GRAM reserve fields.
  assert.equal(report.summary.reserve.refundReserveNano, '0');
  assert.equal(report.summary.reserve.requiredTotalGramNano, '100000000'); // only the 0.1 GRAM advisory buffer

  const settings = defaultOperatorSettings({ A9_NETWORK: 'mainnet' });
  const chainState = {
    network: 'mainnet', generatedAt: new Date(nowMs).toISOString(), hotWalletA9Raw: '9000000000000000',
    roleBalancesGram: { presaleHotWallet: '1' }, pendingDeposits: 0, pendingTicketConfirms: 0, failedPayouts: 0,
  };
  const alerts = evaluateMonitor({ cfg: settings, db, chainState, lastBackupAtMs: nowMs - 10_000, nowMs });
  const cardAlert = alerts.find(a => a.key === 'card:liability');
  assert.ok(cardAlert, JSON.stringify(alerts.map(a => a.key)));
  assert.match(cardAlert.detail, /未纳入统一 GRAM 准备金/);
  assert.match(cardAlert.detail, /默认卡类开关关闭/);

  const overview = await buildOperatorOverview({
    db, settings, nowSec: NOW, chainState, reconcileReport: report,
    backup: { lastBackupAtMs: nowMs - 10_000 },
  });
  assert.equal(overview.cardLiability.status, 'ACTION_REQUIRED');
  assert.equal(overview.cardLiability.a9AtRiskRaw, '2150000000000');
  assert.equal(overview.cardLiability.reserveIncluded, false);
  assert.ok(overview.risk.pauseReasons.includes('CARD_LIABILITY_REVIEW'), JSON.stringify(overview.risk.pauseReasons));
  assert.equal(overview.reserve.requiredTotalGramNano, '100000000'); // advisory buffer only
  const text = formatOperatorOverview(overview);
  assert.match(text, /\[卡类 A9 责任\]/);
  assert.match(text, /纳入统一 GRAM 准备金=否/);
});

test('history projection preserves tie order, orphan order, deduplication and the paid-review ID fallback', t => {
  const db = emptyDb(t);
  listing(db,{listingId:'l',cardId:'c',status:'OPEN',paymentSubmitted:0});
  paidIntent(db,'pi',{expires:NOW+100});
  for (let i=0;i<256;i++) event(db,'noise'+i,'c','STAKE_EVIDENCE',{intentId:'pi'});
  // An escaped key can establish the first position of an orphan.
  db.prepare('INSERT INTO quest_card_events(event_id,event_type,detail_json,created_at) VALUES(?,?,?,?)')
    .run('00','OTHER',String.raw`{"list\u0069ngId":"second"}`,NOW-100);
  event(db,'01',null,'REFUND_QUEUE',{listingId:'first'});
  event(db,'02',null,'MARKET_REFUND_PREPARED',{listingId:'second'});
  event(db,'paid-review:pi',null,'LEGACY',{});
  for (const [id,raw] of [['b','9007199254740993'],['a','1']]) {
    event(db,id,'c','REFUND_QUEUE',{txHash:'same',sellerPaidA9Raw:raw,teamFeePaidA9Raw:'0'});
  }
  const queries=[];
  const report=readCardLiability({prepare(sql){
    const stmt=db.prepare(sql);
    if (!sql.includes('FROM quest_card_events')) return stmt;
    return {all(){const rows=stmt.all(); queries.push(rows.length);return rows;}};
  }},{nowSec:NOW});
  assert.deepEqual(queries,[6]);
  assert.deepEqual(report.anomalies.map(a=>a.key),['second','first']);
  assert.equal(report.items[0].exposureA9Raw,'9007199254740993');
  assert.equal(report.items[1].reviewEventId,'paid-review:pi');
  assert.equal(report.status,'ACTION_REQUIRED');
});

test('orphaned payments never pass as CLEAR and remain visible alongside a known liability', t => {
  const db = emptyDb(t);
  const paid = {sellerPaidA9Raw:'99',teamFeePaidA9Raw:'1',txHash:'hash'};
  event(db, 'orphan', null, 'REFUND_QUEUE', {...paid,listingId:'missing'});
  const audit = () => reconcile(db,{nowMs:NOW*1000});
  assert.equal(readCardLiability(db).status,'UNKNOWN');
  assert.equal(audit().ok,false);
  listing(db,{listingId:'known',cardId:'c',status:'OPEN',paymentSubmitted:0});
  event(db, 'known', 'c', 'REFUND_QUEUE', {...paid,intentId:{toString:null}});
  const {summary,anomalies}=audit();
  assert.equal(summary.cardLiability.status,'ACTION_REQUIRED');
  assert.equal(summary.cardLiability.a9AtRiskRaw,'100');
  assert.ok(anomalies.some(a => a.code==='CARD_MARKET_ORPHAN_EVENT' && a.key==='missing'));
});

test('a release covers earlier payments and their replays, not a later distinct payment', t => {
  const db = emptyDb(t);
  listing(db,{listingId:'known',cardId:'c',status:'OPEN',paymentSubmitted:0});
  db.exec('UPDATE quest_card_listings SET created_at=0');
  const paid = {sellerPaidA9Raw:'99',teamFeePaidA9Raw:'1',txHash:'first'};
  event(db,'before','c','REFUND_QUEUE',paid);
  event(db,'release','c','MARKET_REFUND_RELEASED',{});
  db.exec("UPDATE quest_card_events SET created_at=1 WHERE event_id='before'");
  db.exec("UPDATE quest_card_events SET created_at=2 WHERE event_id='release'");
  event(db,'replay','c','REFUND_QUEUE',paid);
  assert.equal(readCardLiability(db).status,'CLEAR');
  event(db,'new','c','REFUND_QUEUE',{...paid,txHash:'second',sellerPaidA9Raw:'20'});
  assert.equal(readCardLiability(db).a9AtRiskRaw,'21');
  db.exec("UPDATE quest_card_events SET created_at=2 WHERE event_id='new'");
  assert.equal(readCardLiability(db).status,'UNKNOWN');
});

test('invalid event timestamps cannot disappear behind a projection', t => {
  const db = emptyDb(t);
  event(db, 'unknown', null, 'STAKE', {});
  db.exec("UPDATE quest_card_events SET created_at='!'");
  assert.equal(readCardLiability(db).status,'UNKNOWN');
  db.exec('UPDATE quest_card_events SET created_at=9007199254740993');
  assert.equal(reconcile(db,{nowMs:NOW*1000}).ok,false);
});

test('out of range auxiliary listing fields still fail closed in the SQLite audit', t => {
  const db = emptyDb(t);
  listing(db,{listingId:'known',cardId:'c',status:'OPEN',paymentSubmitted:0});
  db.exec('UPDATE quest_card_listings SET fee_bps=9007199254740993');
  const audit = reconcile(db,{nowMs:NOW*1000});
  assert.equal(audit.summary.cardLiability.status,'UNKNOWN');
  assert.equal(audit.ok,false);
});

test('old card-only releases and plans cannot resolve or reprice a later listing', t => {
  const db = emptyDb(t);
  // The active order is inserted last. The old logic chose it by insertion order.
  listing(db,{listingId:'old',cardId:'card',status:'CANCELLED'});
  listing(db,{listingId:'new',cardId:'card',sellerNet:'99',teamFee:'1'});
  db.exec("UPDATE quest_card_listings SET created_at=1,updated_at=10 WHERE listing_id='old'");
  db.exec("UPDATE quest_card_listings SET created_at=20,updated_at=30 WHERE listing_id='new'");
  event(db,'release','card','MARKET_REFUND_RELEASED',{});
  event(db,'plan','card','MARKET_REFUND_PREPARED',{plan:[{amountRaw:'5'}]});
  db.exec("UPDATE quest_card_events SET created_at=CASE WHEN event_id='release' THEN 10 ELSE 8 END");
  assert.equal(readCardLiability(db).a9AtRiskRaw,'100');
  event(db,'proof','card','PARTIAL_PAYMENT_RECONCILE',{listingId:'new',matchedTransfers:[{amountRaw:'90'}]});
  db.exec("UPDATE quest_card_listings SET reconcile_status='PARTIAL_PAYMENT' WHERE listing_id='new'");
  const report=readCardLiability(db);
  assert.equal(report.status,'ACTION_REQUIRED');
  assert.equal(report.items[0].amountBasis,'partial_payment_evidence');
  assert.equal(report.a9AtRiskRaw,'90');
  db.exec("UPDATE quest_card_listings SET created_at=10 WHERE listing_id='new'");
  assert.equal(readCardLiability(db).status,'UNKNOWN');
  assert.equal(reconcile(db,{nowMs:NOW*1000}).ok,false);
});

test('SQLite streams evidence and intent rows without materializing full histories', t => {
  const db = emptyDb(t);
  listing(db,{listingId:'l',cardId:'c',status:'OPEN',paymentSubmitted:0});
  paidIntent(db,'p',{expires:NOW+1});
  event(db,'review',null,'PAID_CARD_REVIEW',{intentId:'p'});
  event(db,'queue','c','REFUND_QUEUE',{sellerPaidA9Raw:'9007199254740993',teamFeePaidA9Raw:'1'});
  const expected=readCardLiability(db,{nowSec:NOW});
  const streamed=[];
  const actual=readCardLiability({prepare(sql){
    const stmt=db.prepare(sql);
    if (!/FROM quest_card_(events|paid_intents|stake_intents)\b/.test(sql)) return stmt;
    return {iterate(){streamed.push(sql);return stmt.iterate();},all(){assert.fail('unexpected full scan buffer');}};
  }},{nowSec:NOW});
  assert.equal(streamed.length,3);
  assert.deepEqual(actual,expected);
  assert.equal(actual.items[0].exposureA9Raw,'9007199254740994');
  assert.equal(actual.items[1].reviewEventId,'review');
});

test('mixed timestamp types preserve Worker diagnostics even when the audit is unknown', t => {
  const db = emptyDb(t);
  paidIntent(db, 'p');
  event(db, 'first', 'c', 'PAID_CARD_REVIEW', { intentId:'p' });
  event(db, 'malformed', 'c', 'PAID_CARD_REVIEW', { intentId:'p' });
  for (const stamp of [' ', '0x3']) {
    db.prepare("UPDATE quest_card_events SET created_at=? WHERE event_id='malformed'").run(stamp);
    const report = readCardLiability(db, { nowSec:NOW });
    assert.equal(report.status, 'UNKNOWN');
    assert.equal(report.items.find(i => i.intentId === 'p')?.reviewEventId, 'malformed');
  }
});
