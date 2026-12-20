// D-03 operations: refund reserve CLI/report, monitor alerting, overview fields,
// legacy hot payTo + new teamWallet payTo classification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { bootstrapSql } from '../../backend/db/init-local.mjs';
import { makeCheckoutQuote } from '../../backend/src/presale-checkout-quote.mjs';
import { buildOperatorOverview, defaultOperatorSettings, formatOperatorOverview } from '../../backend/src/operator-overview.mjs';
import { buildRefundReserveReport } from '../lib/refund-reserve.mjs';
import { reconcile } from '../reconcile.mjs';
import { evaluateMonitor } from '../monitor.mjs';

const NOW = 1_800_000_000;
const HOT = '0:' + '1'.repeat(64);
const TEAM = '0:' + '2'.repeat(64);
const MASTER = '0:' + '3'.repeat(64);
const BUYER = '0:' + '4'.repeat(64);
const CLI = join(import.meta.dirname, '..', 'refund-reserve.mjs');
const CLI_ENV = {
  PATH: process.env.PATH || '',
  A9_PRESALE_HOT_WALLET_ADDRESS: HOT,
  A9_TEAM_WALLET_ADDRESS: TEAM,
};
const REQUIRED = 2_240_000_000n; // 1.98 principal + 0.06 refund gas + 0.05 pending delivery + 0.05 unconfirmed + 0.10 buffer
const FLOOR = 100_000_000n;

function seed(db, hotGramNano) {
  const quoteOrder = (id, memo) => ({
    orderId: id, walletKey: BUYER, skuId: null, openMode: 'INSTANT', a9AmountRaw: '1500000000000',
    memo, createdAt: NOW - 10, expiresAt: NOW + 1700, tonNano: '990000000',
  });
  const quoteNew = makeCheckoutQuote(quoteOrder('o1', 'buy:o1'), {
    network: 'mainnet', jettonMasterAddress: MASTER, saleWalletAddress: TEAM, hotWalletAddress: HOT,
    deliveryFeeNano: 60_000_000n, refundFeeNano: 30_000_000n, userFaultFeeNano: null,
  });
  const quoteOld = makeCheckoutQuote(quoteOrder('o2', 'buy:o2'), {
    network: 'mainnet', jettonMasterAddress: MASTER, hotWalletAddress: HOT,
    deliveryFeeNano: 60_000_000n, refundFeeNano: 30_000_000n, userFaultFeeNano: null,
  });
  const order = db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,inbound_tx_hash,payout_tx_hash,
     created_at,updated_at,expires_at,checkout_quote_json,open_mode,sku_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  // o1: new teamWallet quote, paid, delivery not broadcast -> pending delivery gas.
  order.run('o1', BUYER, BUYER, '990000000', '1500000000000', 'buy:o1', 'PAYMENT_CONFIRMED', 'in-o1', null,
    NOW - 10, NOW, NOW + 1700, quoteNew, 'INSTANT', null);
  // o2: legacy hot-wallet quote, A9 payout SENT but unconfirmed -> in-flight gas.
  order.run('o2', BUYER, BUYER, '990000000', '1500000000000', 'buy:o2', 'PAYOUT_SENT', 'in-o2', 'tx-o2',
    NOW - 10, NOW, NOW + 1700, quoteOld, 'INSTANT', null);
  const inbound = db.prepare(`INSERT INTO presale_inbound_txs
    (tx_hash,order_id,sender,value_nano,memo,decision,anomaly_status,fee_nano,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  inbound.run('in-o1', 'o1', BUYER, '1050000000', 'buy:o1', 'CONFIRM', null, null, NOW - 5);
  inbound.run('in-o2', 'o2', BUYER, '1050000000', 'buy:o2', 'CONFIRM', null, null, NOW - 5);
  db.prepare('UPDATE presale_inbound_txs SET to_address=? WHERE tx_hash=?').run(TEAM,'in-o1');
  db.prepare('UPDATE presale_inbound_txs SET to_address=? WHERE tx_hash=?').run(HOT,'in-o2');
  // Refund obligations: i1 pending, i2 sent/in-flight (unknown broadcast).
  inbound.run('i1', null, BUYER, '1050000000', null, 'ANOMALY', 'REFUND_QUEUED', '30000000', NOW - 20);
  inbound.run('i2', null, BUYER, '990000000', null, 'ANOMALY', 'REFUND_QUEUED', '30000000', NOW - 20);
  const payout = db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,ambiguous,tx_hash,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  payout.run('a9:o2', 'o2', 'in-o2', 'A9', BUYER, '1500000000000', 'q-o2', 'SENT', 1, 0, 'tx-o2', NOW - 3, NOW);
  payout.run('refund:i1', null, 'i1', 'REFUND', BUYER, '1020000000', 'r1', 'PENDING', 0, 0, null, NOW - 19, NOW);
  payout.run('refund:i2', null, 'i2', 'REFUND', BUYER, '960000000', 'r2', 'SENT', 1, 0, 'rtx-i2', NOW - 18, NOW);
  const meta = JSON.stringify({
    status: 'ok', executeLive: true,
    inventory: { presale: { ok: true, network: 'mainnet', gramNano: String(hotGramNano), fetchedAt: NOW } },
  });
  db.prepare(`INSERT INTO runner_heartbeats(runner_id,role,network,last_seen_at,meta_json) VALUES('r1','payout_daemon','mainnet',?,?)`)
    .run(NOW, meta);
}

function inMemoryLedger(t, hotGramNano = REQUIRED + FLOOR) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(bootstrapSql());
  seed(db, hotGramNano);
  return db;
}

async function fileLedger(t, hotGramNano = REQUIRED + FLOOR) {
  const dir = await mkdtemp(join(tmpdir(), 'a9-refund-reserve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'ledger.sqlite');
  const db = new DatabaseSync(file);
  db.exec(bootstrapSql());
  seed(db, hotGramNano);
  db.close();
  return { dir, file };
}

function runCli(args, env = CLI_ENV) {
  const res = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
  let json = null;
  try { json = JSON.parse(res.stdout); } catch {}
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

test('refund-reserve CLI: exact reserve+floor is OK, reports every bucket, tier advisory table and old/new payTo quotes', async t => {
  const { file } = await fileLedger(t, REQUIRED + FLOOR);
  const res = runCli(['--db', file, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const r = res.json;
  assert.equal(r.schema, 'a9-refund-reserve-report/1');
  assert.equal(r.status, 'OK');
  assert.equal(r.gateOk, true);
  assert.equal(r.hotWalletSource, 'runner_heartbeat');
  const rv = r.reserve;
  assert.equal(rv.hotWalletGramNano, (REQUIRED + FLOOR).toString());
  assert.equal(rv.refundPrincipalNano, '1980000000');
  assert.equal(rv.refundGasReserveNano, '60000000');
  assert.equal(rv.refundReserveNano, '2040000000');
  assert.equal(rv.fulfillmentGasReserveNano, '50000000');
  assert.equal(rv.unconfirmedSpendNano, '50000000');
  assert.equal(rv.unconfirmedA9Raw, '1500000000000');
  assert.equal(rv.safetyBufferNano, '100000000');
  assert.equal(rv.requiredTotalGramNano, REQUIRED.toString());
  assert.equal(rv.gapGramNano, '0');
  assert.equal(rv.surplusGramNano, FLOOR.toString());
  assert.equal(rv.suggestedTopUpGramNano, '0');
  assert.equal(rv.refundCount, 2);
  assert.equal(rv.pendingOrderCount, 1);
  assert.equal(rv.unconfirmedOrderCount, 1);
  // Both legacy hot-wallet and new teamWallet quote snapshots are recognised.
  assert.equal(r.quotes.payToCounts[HOT], 1);
  assert.equal(r.quotes.payToCounts[TEAM], 1);
  assert.equal(r.quotes.inboundRecipientCheck, 'VERIFIED');
  assert.equal(r.quotes.checked, 2);
  // Tier table is advisory only.
  assert.equal(r.tierSuggestion.advisoryOnly, true);
  assert.equal(r.tierSuggestion.productionRule, false);
  assert.deepEqual(r.tierSuggestion.tiers.map(x => x.totalGram), ['1.2', '5.2', '10.2', '20.2', '100.2', '500.21']);
  const text = runCli(['--db', file, '--network', 'mainnet', '--now', String(NOW * 1000)]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /\[退款准备金\]/);
  assert.match(text.stdout, /\[热钱包 GRAM\]/);
  assert.match(text.stdout, /\[普通 gas 预算\]/);
  assert.match(text.stdout, /\[总储备\/缺口\]/);
  assert.match(text.stdout, /每档参考/);
  assert.match(text.stdout, /订单收款快照分类/);
  assert.match(text.stdout, /quote\.payTo.*0002.*presale_inbound_txs\.to_address.*reconcile\.mjs.*旧库缺列时无法确认/);
  assert.doesNotMatch(text.stdout, /入站表无 to 列/);
});

test('refund-reserve CLI: 1 nano short of reserve is SHORTFALL; 1 nano short of the gas floor is GAS_FLOOR_LOW', async t => {
  const shortReserve = await fileLedger(t, REQUIRED - 1n);
  const a = runCli(['--db', shortReserve.file, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(a.status, 1);
  assert.equal(a.json.status, 'SHORTFALL');
  assert.equal(a.json.reserve.gapGramNano, '1');
  assert.equal(a.json.reserve.suggestedTopUpGramNano, (FLOOR + 1n).toString());
  assert.equal(a.json.refundReserveOk, false);
  assert.equal(a.json.reserve.gateOk, false);
  const dir2 = await mkdtemp(join(tmpdir(), 'a9-refund-reserve-'));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const file2 = join(dir2, 'ledger.sqlite');
  const db2 = new DatabaseSync(file2);
  db2.exec(bootstrapSql());
  seed(db2, REQUIRED + FLOOR - 1n);
  db2.close();
  const b = runCli(['--db', file2, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(b.status, 1);
  assert.equal(b.json.status, 'GAS_FLOOR_LOW');
  assert.equal(b.json.reserve.gapGramNano, '0');
  assert.equal(b.json.reserve.suggestedTopUpGramNano, '1');
  assert.equal(b.json.refundReserveOk, false);
});

test('refund-reserve CLI: chain snapshot overrides heartbeat, stale snapshot and missing tables fail closed', async t => {
  const { dir, file } = await fileLedger(t, 1n); // heartbeat balance far too low
  const freshChain = join(dir, 'chain.json');
  await writeFile(freshChain, JSON.stringify({
    network: 'mainnet', generatedAt: new Date(NOW * 1000).toISOString(),
    roleBalancesGram: { presaleHotWallet: '2.44' },
  }));
  const ok = runCli(['--db', file, '--chain-state', freshChain, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.equal(ok.json.status, 'OK');
  assert.equal(ok.json.hotWalletSource, 'chain_snapshot');
  assert.equal(ok.json.reserve.hotWalletGramNano, '2440000000');
  // Also accepts operations/mainnet-wallet-state.mjs snapshot shape.
  const walletState = join(dir, 'wallet-state.json');
  await writeFile(walletState, JSON.stringify({
    schema: 'a9-mainnet-wallet-state/1', network: 'mainnet', generatedAt: new Date(NOW * 1000).toISOString(),
    wallets: [{ address: HOT, roles: ['presaleHotWallet', 'teamWallet'], balanceNano: '2440000000', balanceGram: 2.44 }],
  }));
  const okWalletState = runCli(['--db', file, '--chain-state', walletState, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(okWalletState.status, 0, okWalletState.stderr + okWalletState.stdout);
  assert.equal(okWalletState.json.reserve.hotWalletGramNano, '2440000000');

  const staleChain = join(dir, 'chain-stale.json');
  await writeFile(staleChain, JSON.stringify({
    network: 'mainnet', generatedAt: new Date((NOW - 600) * 1000).toISOString(),
    roleBalancesGram: { presaleHotWallet: '100' },
  }));
  const stale = runCli(['--db', file, '--chain-state', staleChain, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(stale.status, 1);
  assert.equal(stale.json.status, 'UNKNOWN');

  // Missing obligation table -> UNKNOWN, non-zero exit.
  const db = new DatabaseSync(file);
  db.exec('DROP TABLE presale_inbound_txs');
  db.close();
  const missing = runCli(['--db', file, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(missing.status, 1);
  assert.equal(missing.json.status, 'UNKNOWN');
  assert.ok(missing.json.errors.some(e => /SCHEMA_INCOMPLETE/.test(e)), JSON.stringify(missing.json.errors));
});

test('refund-reserve CLI: offline JSON snapshot is recomputable; missing counts are UNKNOWN', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a9-refund-snapshot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const obligations = {
    pendingOrderA9Raw: '0', inFlightOrderA9Raw: '0',
    pendingRefundNano: '1020000000', inFlightRefundNano: '0',
    pendingRefundCount: 1, inFlightRefundCount: 0, pendingOrderCount: 0, inFlightOrderCount: 0,
  };
  const snap = join(dir, 'snapshot.json');
  await writeFile(snap, JSON.stringify({ network: 'mainnet', hotWalletGramNano: '1150000000', obligations }));
  const ok = runCli(['--snapshot', snap, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  // required = 1.02 + 0.03 + 0.10 buffer = 1.15; hot 1.15 exactly covers required but
  // leaves 0 free (< 0.10 gas floor), so gateOk=false (the Worker also requires the floor).
  assert.equal(ok.status, 1);
  assert.equal(ok.json.status, 'GAS_FLOOR_LOW');
  assert.equal(ok.json.reserve.requiredTotalGramNano, '1150000000');
  const ok2 = runCli(['--snapshot', snap, '--network', 'mainnet', '--now', String(NOW * 1000)]);
  assert.equal(ok2.status, 1);
  await writeFile(snap, JSON.stringify({ network: 'mainnet', hotWalletGramNano: '1250000000', obligations }));
  const good = runCli(['--snapshot', snap, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(good.status, 0);
  assert.equal(good.json.status, 'OK');
  assert.equal(good.json.reserve.requiredTotalGramNano, '1150000000');

  await writeFile(snap, JSON.stringify({ network: 'mainnet', hotWalletGramNano: '1250000000', obligations: { pendingRefundNano: '1020000000' } }));
  const missing = runCli(['--snapshot', snap, '--network', 'mainnet', '--now', String(NOW * 1000), '--json']);
  assert.equal(missing.status, 1);
  assert.equal(missing.json.status, 'UNKNOWN');
});

test('operator-overview and monitor both surface the total reserve shortfall and suggested top-up', async t => {
  const db = inMemoryLedger(t, REQUIRED + FLOOR);
  const nowMs = NOW * 1000;
  const chainState = {
    network: 'mainnet', generatedAt: new Date(nowMs).toISOString(),
    hotWalletA9Raw: '9000000000000000',
    roleBalancesGram: { presaleHotWallet: '1' }, // 1 GRAM < 2.24 required
    pendingDeposits: 0, pendingTicketConfirms: 0, failedPayouts: 0,
  };
  const report = reconcile(db, { nowMs, network: 'mainnet' });
  assert.deepEqual(report.anomalies, [], JSON.stringify(report.anomalies));
  assert.equal(report.summary.quotes.payToCounts[HOT], 1);
  assert.equal(report.summary.quotes.payToCounts[TEAM], 1);
  assert.equal(report.summary.reserve.status, 'OK'); // heartbeat snapshot is fine; chain snapshot below is low

  const settings = defaultOperatorSettings({ A9_NETWORK: 'mainnet', A9_HOT_WALLET_MIN_GRAM_NANO: '100000000', A9_REFUND_RESERVE_BUFFER_NANO: '100000000' });
  const overview = await buildOperatorOverview({
    db, settings, nowSec: NOW, chainState, reconcileReport: report,
    backup: { lastBackupAtMs: nowMs - 60_000 },
  });
  assert.equal(overview.reserve.status, 'SHORTFALL');
  assert.equal(overview.reserve.requiredTotalGramNano, REQUIRED.toString());
  assert.equal(overview.reserve.hotWalletGramNano, '1000000000');
  assert.equal(overview.reserve.gapGramNano, (REQUIRED - 1000000000n).toString());
  assert.equal(overview.reserve.suggestedTopUpGramNano, (REQUIRED + FLOOR - 1000000000n).toString());
  assert.equal(overview.wallets.refundReserveOk, false);
  assert.equal(overview.wallets.requiredReserveGramNano, REQUIRED.toString());
  assert.equal(overview.wallets.refundReserveShortfallNano, overview.reserve.suggestedTopUpGramNano);
  assert.ok(overview.risk.pauseReasons.includes('REFUND_RESERVE_SHORTFALL'), JSON.stringify(overview.risk.pauseReasons));
  const text = formatOperatorOverview(overview);
  assert.match(text, /\[hot 钱包总储备\]/);
  assert.match(text, /所需总储备 2\.240000000 GRAM/);
  assert.match(text, /建议补足 1\.340000000 GRAM/);

  const alerts = evaluateMonitor({ cfg: settings, db, chainState, lastBackupAtMs: nowMs - 60_000, nowMs });
  const reserveAlert = alerts.find(a => a.key === 'refund:reserve');
  assert.ok(reserveAlert, JSON.stringify(alerts.map(a => a.key)));
  assert.match(reserveAlert.detail, /所需总储备 2\.24 GRAM/);
  assert.match(reserveAlert.detail, /建议补足 1\.34 GRAM/);
  assert.match(reserveAlert.detail, /SHORTFALL/);
  // The old GRAM-only coverage helper is no longer the sole trigger: it would
  // have compared 1 GRAM against 1.98 principal and missed gas/buffer.
  assert.ok(alerts.some(a => a.key === 'refund:reserve'));
});

test('reconcile flags quotes whose payTo is not a configured hot/sale wallet', async t => {
  const db = inMemoryLedger(t, 5_000_000_000n);
  const priorHot = process.env.A9_PRESALE_HOT_WALLET_ADDRESS;
  const priorTeam = process.env.A9_TEAM_WALLET_ADDRESS;
  try {
    process.env.A9_PRESALE_HOT_WALLET_ADDRESS = HOT;
    process.env.A9_TEAM_WALLET_ADDRESS = TEAM;
    // Add a third order with a valid quote pointing at an unrelated address.
    const other = '0:' + '9'.repeat(64);
    const quote = makeCheckoutQuote({
      orderId: 'o3', walletKey: BUYER, skuId: null, openMode: 'INSTANT', a9AmountRaw: '1500000000000',
      memo: 'buy:o3', createdAt: NOW - 10, expiresAt: NOW + 1700, tonNano: '990000000',
    }, {
      network: 'mainnet', jettonMasterAddress: MASTER, hotWalletAddress: other,
      deliveryFeeNano: 60_000_000n, refundFeeNano: 30_000_000n, userFaultFeeNano: null,
    });
    db.prepare(`INSERT INTO presale_orders
      (order_id,wallet_address,wallet_key,ton_nano,a9_amount_raw,memo,status,inbound_tx_hash,payout_tx_hash,
       created_at,updated_at,expires_at,checkout_quote_json,open_mode,sku_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('o3', BUYER, BUYER, '990000000', '1500000000000', 'buy:o3', 'PAYMENT_CONFIRMED', 'in-o3', null,
        NOW - 10, NOW, NOW + 1700, quote, 'INSTANT', null);
    db.prepare(`INSERT INTO presale_inbound_txs
      (tx_hash,order_id,sender,value_nano,memo,decision,anomaly_status,fee_nano,created_at)
      VALUES('in-o3','o3',?, '1050000000','buy:o3','CONFIRM',NULL,NULL,?)`).run(BUYER, NOW - 5);
    const report = reconcile(db, { nowMs: NOW * 1000, network: 'mainnet' });
    assert.ok(report.anomalies.some(a => a.code === 'QUOTE_PAYTO_UNKNOWN' && a.key === 'o3'), JSON.stringify(report.anomalies.map(a => a.code)));
    const r = buildRefundReserveReport({ db, network: 'mainnet', nowSec: NOW, env: process.env });
    assert.equal(r.status, 'OK'); // reserve can still be computed; quote anomaly is surfaced separately
    assert.ok(r.anomalies.some(a => a.code === 'QUOTE_PAYTO_UNKNOWN'));
  } finally {
    if (priorHot === undefined) delete process.env.A9_PRESALE_HOT_WALLET_ADDRESS; else process.env.A9_PRESALE_HOT_WALLET_ADDRESS = priorHot;
    if (priorTeam === undefined) delete process.env.A9_TEAM_WALLET_ADDRESS; else process.env.A9_TEAM_WALLET_ADDRESS = priorTeam;
  }
});

test('reconcile binds each receipt to its own destination, flags swapped roles and missing destinations',t=>{
  const db=inMemoryLedger(t);
  const report=()=>reconcile(db,{nowMs:NOW*1000,network:'mainnet'});
  assert.equal(report().summary.quotes.inboundRecipientCheck,'VERIFIED');
  db.prepare("UPDATE presale_inbound_txs SET to_address=? WHERE tx_hash='in-o1'").run(HOT);
  assert.equal(report().summary.quotes.inboundRecipientCheck,'FAILED');
  assert.ok(report().anomalies.some(x=>x.code==='INBOUND_TO_ADDRESS_MISMATCH'));
  db.exec("UPDATE presale_inbound_txs SET to_address=NULL WHERE tx_hash='in-o2'");
  assert.ok(report().anomalies.some(x=>x.code==='INBOUND_TO_ADDRESS_MISSING'));
  assert.equal(report().summary.quotes.failed,2);
});
