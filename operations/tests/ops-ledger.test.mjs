import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { bootstrapSql } from '../../backend/db/init-local.mjs';
import { buildOperatorOverview, defaultOperatorSettings } from '../../backend/src/operator-overview.mjs';
import { makeCheckoutQuote } from '../../backend/src/presale-checkout-quote.mjs';
import { evaluateMonitor, runMonitor } from '../monitor.mjs';
import { reconcile } from '../reconcile.mjs';

const configPath = join(import.meta.dirname, '../config/mainnet.example.json');
const nowSec = 1_800_000_000;
const nowMs = nowSec * 1000;
const chainState = { network: 'mainnet', generatedAt: new Date(nowMs).toISOString(), hotWalletA9Raw: '6000000000000000' };
const overview = (db, extra) => buildOperatorOverview({ db, nowSec, chainState, ...extra });
const report = db => reconcile(db, { nowMs });

function ledger(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(bootstrapSql());
  db.exec(`INSERT INTO runner_heartbeats(runner_id, role, network, last_seen_at, meta_json)
    VALUES('r1','payout_daemon','mainnet',${nowSec},'{"executeLive":true,"status":"ok"}')`);
  return db;
}

test('an unlinked receipt is reserved once while open, queued, sent and then refunded', async t => {
  const db = ledger(t);
  db.exec(`INSERT INTO presale_inbound_txs(tx_hash, sender, value_nano, decision, anomaly_status, created_at)
    VALUES ('i1','buyer','1050000000','ANOMALY','OPEN',${nowSec})`);
  async function check(pending, flight, code) {
    const audit = report(db);
    if (code) assert.ok(audit.anomalies.some(a => a.code === code));
    else assert.equal(audit.ok, true, JSON.stringify(audit.anomalies));
    assert.equal(audit.summary.obligations.pendingRefundNano, pending);
    assert.equal(audit.summary.obligations.inFlightRefundNano, flight);
    const direct = await overview(db);
    const daily = await overview(db, { reconcileReport: audit });
    assert.deepEqual(direct.obligations, daily.obligations);
    assert.equal(direct.wallets.refundReserveNano, String(BigInt(pending) + BigInt(flight)));
    if (code) assert.equal(direct.risk.pauseNewRisk, true);
  }
  await check('1050000000','0','INBOUND_ANOMALY_OPEN');
  db.exec("UPDATE presale_inbound_txs SET anomaly_status='REFUND_QUEUED',fee_nano='30000000'");
  await check('1020000000','0','REFUND_RECORD_MISSING');
  db.exec(`INSERT INTO presale_payouts(payout_id, inbound_tx_hash, kind, recipient, amount, query_id, status, created_at, updated_at)
    VALUES ('p1','i1','REFUND','buyer','1020000000','q1','PENDING',${nowSec},${nowSec})`);
  await check('1020000000','0');
  db.exec("UPDATE presale_payouts SET status='SENT', tx_hash='refund'");
  await check('0','1020000000');
  db.exec("UPDATE presale_payouts SET status='CONFIRMED'");
  await check('0','0');
  const { today } = await overview(db);
  assert.equal(today.grossReceivedNano, '1050000000');
  assert.equal(today.salesReceivedNano, '0');
  assert.equal(today.refundsPaidNano, '1020000000');
  assert.equal(today.netReceivedNano, '30000000');
});

test('orphan CONFIRM and REFUND require review, closed exceptions release the hold', async t => {
  const db = ledger(t);
  db.exec(`INSERT INTO presale_inbound_txs(tx_hash, sender, value_nano, decision, anomaly_status, created_at) VALUES
    ('i1','buyer','11','CONFIRM',NULL,${nowSec}),
    ('i2','buyer','22','REFUND',NULL,${nowSec}),
    ('i3','buyer','99','ANOMALY','CLOSED_NO_REFUND',${nowSec})`);
  assert.equal(report(db).anomalies.filter(a => a.code === 'INBOUND_ORDER_MISMATCH').length, 2);
  assert.equal(report(db).summary.obligations.pendingRefundNano, '33');
  const o = await overview(db);
  assert.equal(o.wallets.refundReserveNano, '33');
  assert.equal(o.risk.pauseNewRisk, true);
});

test('A9 over 2^53 stays exact and pending plus in-flight obligations reduce available inventory', async t => {
  const db = ledger(t);
  const insert = db.prepare(`INSERT INTO presale_orders(order_id, wallet_address, ton_nano, a9_amount_raw, memo, status, created_at, updated_at)
    VALUES (?, 'buyer', '1', '1001000000000001', ?, ?, ?, ?)`);
  for (let i = 0; i < 11; i++) insert.run('o' + i, 'memo' + i, i === 10 ? 'PAYOUT_SENT' : 'PAYOUT_PENDING', nowSec, nowSec);
  const o = await overview(db);
  assert.deepEqual(o.errors, []);
  assert.equal(o.obligations.pendingOrderA9Raw, '10010000000000010');
  assert.equal(o.obligations.inFlightOrderA9Raw, '1001000000000001');
  assert.equal(o.inventory.availableA9Raw, '-5011000000000011');
  assert.equal(o.inventory.status, 'HARDSTOP');
  assert.ok(o.risk.pauseReasons.includes('INVENTORY_HARDSTOP'));
  assert.ok(evaluateMonitor({ cfg: defaultOperatorSettings(), db, chainState, nowMs }).some(a => a.key === 'inventory:hardstop'));
});

test('unverified snapshots and failed database reads cannot produce healthy balances', async t => {
  const db = ledger(t);
  assert.equal((await overview(db)).risk.pauseNewRisk, false);
  for (const override of [{ network: 'testnet' }, { network: null }, { generatedAt: null },
    { generatedAt: 'invalid' }, { generatedAt: new Date(nowMs - 301000).toISOString() },
    { generatedAt: new Date(nowMs + 60000).toISOString() }, { hotWalletA9Raw: 1e18 }]) {
    const o = await overview(db, { chainState: { ...chainState, ...override } });
    assert.equal(o.risk.pauseNewRisk, true);
    assert.equal(o.inventory.status, 'UNKNOWN');
    assert.equal(o.wallets.hotWalletA9Raw, null);
  }
  db.exec('DROP TABLE presale_payouts');
  const unavailable = await overview(db);
  assert.ok(unavailable.errors.some(e => e.includes('presale_payouts')));
  assert.equal(unavailable.risk.pauseNewRisk, true);
  assert.equal(unavailable.wallets.refundReserveNano, null);
  assert.equal(unavailable.today.netReceivedNano, null);
});

test('monitor dry runs never consume state, failed recovery is retried, CLI fails closed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-monitor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json');
  const backupPath = join(dir, 'backup.json');
  const base = { configPath, statePath, nowMs };
  const dry = await runMonitor(base);
  assert.deepEqual(dry.toSend.map(a => a.key), ['backup:missing']);
  await assert.rejects(readFile(statePath), { code: 'ENOENT' });
  const received = [];
  let fail = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    received.push(JSON.parse(options.body));
    return new Response('test', { status: fail ? 503 : 200 });
  });
  const live = { ...base, send: true, webhookUrl: 'https://example.invalid' };
  assert.equal((await runMonitor(live)).delivery.sent, true);
  const state = await readFile(statePath, 'utf8');
  await writeFile(backupPath, JSON.stringify({ createdAt: chainState.generatedAt }));
  await runMonitor({ ...base, backupPath });
  assert.equal(await readFile(statePath, 'utf8'), state);
  fail = true;
  assert.equal((await runMonitor({ ...live, backupPath })).ok, false);
  assert.equal(await readFile(statePath, 'utf8'), state);
  fail = false;
  const recovered = await runMonitor({ ...live, backupPath });
  assert.equal(recovered.delivery.sent, true);
  assert.deepEqual(received.at(-1).resolved, ['backup:missing']);
  assert.match(received.at(-1).text, /恢复/);
  await runMonitor({ ...live, backupPath });
  assert.equal(received.length, 3);
  const cli = spawnSync(process.execPath, [join(import.meta.dirname, '../monitor.mjs'), '--send', '--json'], {
    encoding: 'utf8', env: { ...process.env, A9_ALERT_WEBHOOK_URL: '' },
  });
  assert.equal(cli.status, 1);
  assert.equal(JSON.parse(cli.stdout).ok, false);
});

test('all six offline chest tiers preserve immutable prices, recovery and exactly-once delivery', async () => {
  const { runAllSkuFlows } = await import('../drill-flow.mjs');
  const { results } = await runAllSkuFlows();
  assert.deepEqual(results.map(r => [r.skuId, r.payTonNano, r.deliveredA9Raw, r.cards]), [
    ['chest_bronze', '1050000000', '1500000000000', 3],
    ['chest_silver', '5050000000', '8000000000000', 7],
    ['chest_gold', '10050000000', '17500000000000', 8],
    ['chest_platinum', '20050000000', '37000000000000', 11],
    ['chest_diamond', '100050000000', '195000000000000', 12],
    ['chest_legendary', '500060000000', '1025000000000000', 25],
  ]);
  for (const result of results) {
    assert.equal(result.sends, 1);
    assert.equal(result.deliveryFeeNano, '60000000');
    assert.equal(result.refundFeeNano, '30000000');
    assert.ok(result.stages.includes('duplicate_intent_and_inbound_ignored'));
    assert.ok(result.stages.includes('restore_verified'));
  }
});

function refundedOrder(t, { fee = 10000000n, missing = false, network = 'mainnet' } = {}) {
  const db = ledger(t);
  const buyer = '0:' + '1'.repeat(64);
  const order = { orderId: 'o', walletKey: buyer, skuId: null, openMode: 'INSTANT', a9AmountRaw: '100000000000',
    memo: 'buy:o', createdAt: nowSec - 90000, expiresAt: nowSec - 89900, tonNano: '990000000' };
  const quote = missing ? null : makeCheckoutQuote(order, { network, jettonMasterAddress: '0:' + '2'.repeat(64),
    hotWalletAddress: '0:' + '3'.repeat(64), deliveryFeeNano: 10000000n, refundFeeNano: fee, userFaultFeeNano: null });
  db.prepare(`INSERT INTO presale_orders(order_id,wallet_key,wallet_address,status,ton_nano,a9_amount_raw,
    memo,inbound_tx_hash,created_at,updated_at,expires_at,refund_ton_nano,checkout_quote_json)
    VALUES('o',?,?,'REFUNDED',?,?,'buy:o','i',?,?,?,'0',?)`)
    .run(buyer, buyer, order.tonNano, order.a9AmountRaw, order.createdAt, order.createdAt, order.expiresAt, quote);
  db.prepare(`INSERT INTO presale_inbound_txs(tx_hash,order_id,sender,value_nano,decision,memo,created_at,to_address)
    VALUES('i','o',?,'1000000000','REFUND','buy:o',?,?)`).run(buyer, order.createdAt, '0:' + '3'.repeat(64));
  return { db, buyer };
}

async function checkRefund(db, reserve, code) {
  const checked = report(db);
  const direct = await overview(db);
  const daily = await overview(db, { reconcileReport: checked });
  assert.equal(checked.ok, !code, JSON.stringify(checked.anomalies));
  if (code) {
    assert.ok(checked.anomalies.some(a => a.code === code), JSON.stringify(checked.anomalies));
    assert.ok(direct.exceptions.items.some(e => e.code === code), JSON.stringify(direct.exceptions.items));
    assert.ok(direct.risk.pauseReasons.includes('RECONCILE_ANOMALIES'));
  } else assert.equal(direct.exceptions.items.length, 0);
  assert.deepEqual(direct.obligations, daily.obligations);
  assert.equal(direct.wallets.refundReserveNano, reserve);
}

test('a zero refund requires an original fee covering the actual receipt, including historical orders', async t => {
  const { db } = refundedOrder(t);
  await checkRefund(db, '990000000', 'INBOUND_QUOTE_MISMATCH');
  assert.ok(report(db).anomalies.some(a => a.code === 'REFUND_RECORD_MISSING'));
  db.exec("UPDATE presale_orders SET refund_ton_nano='990000000'");
  await checkRefund(db, '990000000', 'REFUND_RECORD_MISSING');
  db.exec("UPDATE presale_orders SET refund_ton_nano='0'; UPDATE presale_inbound_txs SET value_nano='1050000000'");
  await checkRefund(db, '1050000000', 'INBOUND_QUOTE_MISMATCH');
  for (const opts of [{ missing: true }, { network: 'testnet' }]) {
    await checkRefund(refundedOrder(t, opts).db, '1000000000', 'INBOUND_QUOTE_MISMATCH');
  }
  for (const fee of [1000000000n, 1000000001n]) {
    const covered = refundedOrder(t, { fee }).db;
    await checkRefund(covered, '0');
    covered.exec("UPDATE presale_orders SET payout_tx_hash='phantom'");
    await checkRefund(covered, '0', 'REFUND_UNEXPECTED_PAYOUT');
  }
});

test('only a verified refund to the original sender releases the amount actually paid', async t => {
  const { db, buyer } = refundedOrder(t);
  db.exec("UPDATE presale_orders SET refund_ton_nano='990000000', payout_tx_hash='paid'");
  db.prepare(`INSERT INTO presale_payouts(payout_id,order_id,inbound_tx_hash,kind,recipient,amount,
    status,query_id,tx_hash,created_at,updated_at) VALUES('p','o','i','REFUND',?,'980000000','CONFIRMED','q','paid',?,?)`)
    .run(buyer, nowSec, nowSec);
  await checkRefund(db, '10000000', 'REFUND_NOT_VERIFIED');
  db.exec("UPDATE presale_payouts SET amount='990000000', recipient='different'");
  await checkRefund(db, '990000000', 'REFUND_NOT_VERIFIED');
  db.prepare('UPDATE presale_payouts SET recipient=?, tx_hash=?').run(buyer, 'wrong');
  await checkRefund(db, '990000000', 'REFUND_NOT_VERIFIED');
  db.exec("UPDATE presale_payouts SET tx_hash='paid'");
  await checkRefund(db, '0');
  db.exec(`UPDATE presale_orders SET status='REFUND_SENT', updated_at=${nowSec}; UPDATE presale_payouts SET status='SENT'`);
  await checkRefund(db, '990000000');
  assert.equal((await overview(db)).obligations.inFlightRefundNano, '990000000');
});

test('monitor must see the ledger and every linked chain signal before resolving active alerts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-monitor-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json'), chainStatePath = join(dir, 'chain.json'), dbPath = join(dir, 'db.sqlite');
  const active = ['inventory:hardstop','refund:reserve','chain:failedPayouts'];
  const state = { alerts: Object.fromEntries(active.map(key => [key, { severity: 'critical' }])) };
  await writeFile(statePath, JSON.stringify(state));
  const input = { configPath, statePath, chainStatePath, nowMs };
  await writeFile(chainStatePath, JSON.stringify({ ...chainState, failedPayouts: 0 }));
  assert.deepEqual((await runMonitor(input)).resolved, []);
  assert.deepEqual((await runMonitor({ ...input, dbPath })).resolved, []);
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec(bootstrapSql());
  db.exec(`INSERT INTO presale_inbound_txs(tx_hash, decision, value_nano, created_at)
    VALUES('broken','REFUND','invalid',${nowSec})`);
  assert.deepEqual((await runMonitor({ ...input, dbPath })).resolved, []);
  db.exec('DELETE FROM presale_inbound_txs');
  const clean = { ...chainState, failedPayouts: 0, pendingTeamReleaseRaw: '0', pendingBurnRaw: '0',
    roleBalancesGram: { presaleHotWallet: '1' } };
  for (const key of ['failedPayouts','pendingTeamReleaseRaw','pendingBurnRaw']) {
    for (const value of [undefined, 'invalid', false, -1, 1.5, '1']) {
      await writeFile(chainStatePath, JSON.stringify({ ...clean, [key]: value }));
      const check = await runMonitor({ ...input, dbPath });
      assert.deepEqual(check.resolved, active.slice(0, 2));
      if (value === '1') assert.ok(check.active.some(a => a.key === 'chain:failedPayouts'));
    }
  }
  await writeFile(chainStatePath, JSON.stringify(clean));
  assert.deepEqual((await runMonitor({ ...input, dbPath })).resolved, active);
});

test('terminal orders retain counts, job bindings, invalid amounts and late receipt holds', t => {
  const db = ledger(t);
  db.exec(`INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES('old','buyer','1','2','old','EXPIRED',1,1),('bad','buyer','1','oops','bad','CANCELLED',1,1);
    INSERT INTO quest_card_chest_jobs(order_id,completed_at,next_attempt_at,status) VALUES('old',1,1,'DONE');
    INSERT INTO presale_inbound_txs(tx_hash,order_id,sender,value_nano,decision,created_at)
    VALUES('late','old','buyer','11','CONFIRM',1)`);
  const { summary, anomalies } = report(db);
  assert.equal(summary.orders, 2);
  assert.deepEqual(summary.ordersByStatus, { EXPIRED: 1, CANCELLED: 1 });
  assert.equal(summary.obligations.pendingRefundNano, '11');
  assert.deepEqual(anomalies.map(a => [a.code, a.key]), [
    ['INBOUND_ORDER_MISMATCH', 'late'], ['ORDER_BAD_AMOUNT', 'bad'],
  ]);
});

test('terminal scan preserves malformed amounts, range failures and an outer transaction', t => {
  const db = ledger(t);
  const add = db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES(?,'buyer','1',?,?,'EXPIRED',1,1)`);
  db.exec('BEGIN');
  for (const [id, value] of [['empty',''], ['negative','-1'], ['suffix','1x'], ['huge','9'.repeat(50)]]) {
    add.run(id, value, id);
  }
  const result = report(db);
  assert.equal(result.summary.ordersByStatus.EXPIRED, 4);
  assert.deepEqual(result.anomalies.map(a => a.key), ['empty','negative','suffix']);
  db.exec("UPDATE presale_orders SET expires_at=9007199254740993 WHERE order_id='huge'");
  assert.throws(() => report(db), { code:'ERR_OUT_OF_RANGE' });
  db.exec('ROLLBACK');
  assert.equal(report(db).summary.orders, 0);
});

test('an orphan job and a job on a clean cancelled order remain distinct', t => {
  const db = ledger(t);
  // Reproduce a damaged historical import only in this in-memory fixture.
  db.exec('PRAGMA foreign_keys=OFF');
  db.exec(`INSERT INTO presale_orders(order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at)
    VALUES ('old','buyer','1','2','m','CANCELLED',1,1);
    INSERT INTO quest_card_chest_jobs(order_id,completed_at,next_attempt_at,status)
    VALUES ('old',1,1,'DONE'),('lost',1,1,'DONE'); PRAGMA foreign_keys=ON`);
  assert.deepEqual(report(db).anomalies.map(a => [a.code,a.key]), [['CHEST_JOB_ORPHAN','lost']]);
});
