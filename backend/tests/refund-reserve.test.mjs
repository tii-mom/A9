// D-03 refund reserve: pure accounting, boundaries, six-tier advisory table and
// payout-daemon integration (fail-closed, multi-order, unknown broadcast).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRefundReserve, resolveRefundReserveConfig, buildReserveSuggestionTable,
  reserveCoverage, REFUND_GAS_RESERVE_NANO, FULFILLMENT_GAS_RESERVE_NANO,
  DEFAULT_REFUND_RESERVE_BUFFER_NANO, REFUND_RESERVE_BUFFER_ENV,
} from '../src/refund-reserve.mjs';
import { createPayoutDaemon } from '../src/payout-daemon.mjs';
import { buildOperatorOverview, defaultOperatorSettings } from '../src/operator-overview.mjs';
import { createSqliteD1, FRESH_SCHEMA } from './helpers/test-env.mjs';

const HOT = '0:' + '1'.repeat(64);
const MASTER = '0:' + '2'.repeat(64);
const JETTON = '0:' + '3'.repeat(64);
const BUYER = '0:' + '4'.repeat(64);
const ENV = {
  A9_NETWORK: 'testnet', TONCENTER_API_BASE: 'https://testnet.toncenter.invalid',
  A9_SQLITE_PATH: ':memory:',
  A9_PRESALE_HOT_WALLET_ADDRESS: HOT, A9_JETTON_MASTER_ADDRESS: MASTER,
  A9_CHECK_HOT_WALLET_INVENTORY: '1', A9_RUNNER_ID: 'reserve-daemon',
};
const G = 1_000_000_000n;
const gram = (s) => {
  const [whole, frac = ''] = String(s).split('.');
  return BigInt(whole) * G + BigInt((frac + '000000000').slice(0, 9));
};

const OBLIGATIONS = Object.freeze({
  pendingOrderA9Raw: '3000000000000', inFlightOrderA9Raw: '500000000000',
  pendingRefundNano: '1020000000', inFlightRefundNano: '2040000000',
  pendingRefundCount: 1, inFlightRefundCount: 2,
  pendingOrderCount: 3, inFlightOrderCount: 2,
});

// 1.02 + 2.04 principal + 0.09 refund gas + 0.15 pending delivery gas
// + 0.10 unconfirmed delivery gas + 0.10 buffer = 3.50 GRAM.
const REQUIRED = 3_500_000_000n;

test('pure reserve separates refund principal, refund gas, delivery gas, unconfirmed spend and buffer (no double count)', () => {
  assert.equal(REFUND_GAS_RESERVE_NANO, 30_000_000n, '0.03 GRAM read from CHEST_REFUND_GAS_NANO');
  assert.equal(FULFILLMENT_GAS_RESERVE_NANO, 50_000_000n, '0.05 GRAM read from JETTON_TRANSFER_GAS_NANO');
  assert.equal(DEFAULT_REFUND_RESERVE_BUFFER_NANO, 100_000_000n);
  const r = computeRefundReserve({ obligations: OBLIGATIONS, hotGramNano: REQUIRED + 100_000_000n });
  assert.equal(r.refundPrincipalPendingNano, '1020000000');
  assert.equal(r.refundPrincipalInFlightNano, '2040000000');
  assert.equal(r.refundPrincipalNano, '3060000000');
  assert.equal(r.refundCount, 3);
  assert.equal(r.refundGasReserveNano, '90000000');
  assert.equal(r.refundReserveNano, '3150000000');
  assert.equal(r.fulfillmentGasReserveNano, '150000000');
  assert.equal(r.unconfirmedDeliveryGasNano, '100000000');
  assert.equal(r.unconfirmedSpendNano, '100000000');
  assert.equal(r.unconfirmedOrderCount, 2);
  assert.equal(r.unconfirmedA9Raw, '500000000000');
  assert.equal(r.safetyBufferNano, '100000000');
  assert.equal(r.requiredTotalGramNano, REQUIRED.toString());
  // In-flight refund principal is inside (a); unconfirmedCommitment is
  // informational and must never be added on top of requiredTotal.
  assert.equal(r.unconfirmedRefundPrincipalNano, '2040000000');
  assert.equal(r.unconfirmedRefundGasNano, '60000000');
  assert.equal(r.unconfirmedCommitmentNano, '2200000000');
  assert.equal(r.status, 'OK');
  assert.equal(r.gateOk, true);
  assert.equal(r.gapGramNano, '0');
  assert.equal(r.surplusGramNano, '100000000');
  assert.equal(r.suggestedTopUpGramNano, '0');
  // Adversarial: requiredTotal does not depend on the unconfirmedCommitment.
  assert.notEqual(r.requiredTotalGramNano, (REQUIRED + 2_200_000_000n).toString());
});

test('boundaries: exact reserve+floor is OK, one nano short is fail-closed, unknown obligation fields never default to zero', () => {
  const env = { [REFUND_RESERVE_BUFFER_ENV]: '100000000' };
  // Exact enough: requiredTotal + pre-existing A9_HOT_WALLET_MIN_GRAM_NANO floor.
  const exact = computeRefundReserve({ obligations: OBLIGATIONS, hotGramNano: REQUIRED + 100_000_000n, env });
  assert.equal(exact.status, 'OK'); assert.equal(exact.gateOk, true); assert.equal(exact.suggestedTopUpGramNano, '0');
  // 1 nano below the gate threshold: reserve covered, free balance below gas floor.
  const shortFloor = computeRefundReserve({ obligations: OBLIGATIONS, hotGramNano: REQUIRED + 100_000_000n - 1n, env });
  assert.equal(shortFloor.status, 'GAS_FLOOR_LOW');
  assert.equal(shortFloor.gateOk, false);
  assert.equal(shortFloor.gapGramNano, '0');
  assert.equal(shortFloor.suggestedTopUpGramNano, '1');
  // 1 nano below the total reserve: actual shortfall.
  const shortReserve = computeRefundReserve({ obligations: OBLIGATIONS, hotGramNano: REQUIRED - 1n, env });
  assert.equal(shortReserve.status, 'SHORTFALL');
  assert.equal(shortReserve.gateOk, false);
  assert.equal(shortReserve.gapGramNano, '1');
  assert.equal(shortReserve.suggestedTopUpGramNano, '100000001');
  // Exactly total reserve but no floor: not ok (Worker also demands >= min gram).
  const noFloor = computeRefundReserve({ obligations: OBLIGATIONS, hotGramNano: REQUIRED, env });
  assert.equal(noFloor.status, 'GAS_FLOOR_LOW'); assert.equal(noFloor.gateOk, false);

  // Missing counts / amounts => UNKNOWN, never a healthy zero.
  for (const bad of [
    { ...OBLIGATIONS, pendingRefundCount: undefined },
    { ...OBLIGATIONS, inFlightOrderCount: null },
    { ...OBLIGATIONS, pendingRefundNano: '1x' },
    { ...OBLIGATIONS, pendingOrderCount: -1 },
    null,
  ]) {
    const r = computeRefundReserve({ obligations: bad, hotGramNano: REQUIRED + 200_000_000n });
    assert.equal(r.status, 'UNKNOWN');
    assert.equal(r.gateOk, false);
    assert.equal(r.requiredTotalGramNano, null);
  }
  // Malformed config fails closed.
  assert.throws(() => resolveRefundReserveConfig({ [REFUND_RESERVE_BUFFER_ENV]: '-1' }), /A9_REFUND_RESERVE_BUFFER_NANO/);
  const badConfig = computeRefundReserve({ obligations: OBLIGATIONS, hotGramNano: REQUIRED + 200_000_000n, env: { [REFUND_RESERVE_BUFFER_ENV]: 'abc' } });
  assert.equal(badConfig.status, 'UNKNOWN');
  assert.equal(badConfig.gateOk, false);
  // Legacy helper still works.
  assert.equal(reserveCoverage('100', '100'), 'COVERED');
  assert.equal(reserveCoverage('99', '100'), 'SHORTFALL');
  assert.equal(reserveCoverage(null, '100'), 'UNKNOWN');
});

test('six-tier advisory table uses live code constants and is explicitly not a production rule', () => {
  const table = buildReserveSuggestionTable();
  assert.equal(table.advisoryOnly, true);
  assert.equal(table.productionRule, false);
  assert.equal(table.tiers.length, 6);
  const expected = [
    ['chest_bronze', 'bronze', '1.05', '1.02', '1.2'],
    ['chest_silver', 'silver', '5.05', '5.02', '5.2'],
    ['chest_gold', 'gold', '10.05', '10.02', '10.2'],
    ['chest_platinum', 'platinum', '20.05', '20.02', '20.2'],
    ['chest_diamond', 'diamond', '100.05', '100.02', '100.2'],
    ['chest_legendary', 'legendary', '500.06', '500.03', '500.21'],
  ];
  for (const [i, [sku, tier, pay, principal, total]] of expected.entries()) {
    const t = table.tiers[i];
    assert.equal(t.skuId, sku);
    assert.equal(t.tier, tier);
    assert.equal(t.totalPayGram, pay);
    assert.equal(t.totalPayNano, gram(pay).toString());
    assert.equal(t.refundPrincipalNano, gram(principal).toString());
    assert.equal(t.refundGasNano, '30000000');
    assert.equal(t.deliveryGasNano, '50000000');
    assert.equal(t.bufferNano, '100000000');
    assert.equal(t.totalNano, gram(total).toString());
    assert.equal(t.totalGram, total);
    assert.match(t.note, /建议/);
  }
  // Buffer env is reflected but still advisory only.
  const custom = buildReserveSuggestionTable({ env: { [REFUND_RESERVE_BUFFER_ENV]: '200000000' } });
  assert.equal(custom.tiers[0].bufferNano, '200000000');
  assert.equal(custom.tiers[0].totalNano, '1300000000');
  assert.equal(custom.advisoryOnly, true);
});

function baseDaemon(db, hotNano, envPatch = {}, executeFlag = false) {
  const env = { ...ENV, ...envPatch };
  const d = createPayoutDaemon({
    db, env, executeFlag,
    presaleA9Broadcaster: async () => assert.fail('inventory-only fixture'),
    presaleRefundBroadcaster: async () => assert.fail('inventory-only fixture'),
    tonCenter: {
      fetchAccountBalanceNano: async () => BigInt(hotNano),
      fetchHotWalletInventoryState: async () => ({ jettonWallet: JETTON, walletLt: '9000', a9BalanceRaw: '90000000000000000' }),
      fetchHotWalletPayoutDebitLt: async () => null,
    },
    logger: { log() {}, error() {} },
  });
  // Isolate the inventory probe from chain scanning / wallet actions.
  d.presaleRunner.tick = async () => ({ errors: [] });
  return d;
}

async function reserveLedger() {
  const db = createSqliteD1(FRESH_SCHEMA);
  const ins = db.prepare(`INSERT INTO presale_orders
    (order_id,wallet_address,ton_nano,a9_amount_raw,memo,status,created_at,updated_at,bonus_rolled,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  // o1: paid, no payout yet -> pending delivery (1). o2: pending payout -> pending delivery (1).
  await ins.bind('o1', BUYER, '1050000000', '1500000000000', 'buy:o1', 'PAYMENT_CONFIRMED', 1, 1, 0, 0).run();
  await ins.bind('o2', BUYER, '1050000000', '1500000000000', 'buy:o2', 'PAYMENT_CONFIRMED', 1, 1, 0, 0).run();
  // o3: broadcast sent, unconfirmed -> in-flight delivery (1), unknown spend 0.05 gas.
  await ins.bind('o3', BUYER, '1050000000', '1500000000000', 'buy:o3', 'PAYOUT_SENT', 1, 1, 0, 0).run();
  const pay = db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,ambiguous,tx_hash,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  await pay.bind('a9:o2', 'o2', 'in:o2', 'A9', BUYER, '1500000000000', 'q2', 'PENDING', 0, 0, null, 1, 1).run();
  await pay.bind('a9:o3', 'o3', 'in:o3', 'A9', BUYER, '1500000000000', 'q3', 'SENT', 1, 0, 'a'.repeat(64), 1, 1).run();
  // Two refund obligations: one pending (1.02 GRAM), one broadcast-unknown (0.96 GRAM).
  const inb = db.prepare(`INSERT INTO presale_inbound_txs
    (tx_hash,sender,value_nano,decision,anomaly_status,fee_nano,created_at)
    VALUES(?,?,?,?,?,?,?)`);
  await inb.bind('i1', BUYER, '1050000000', 'ANOMALY', 'REFUND_QUEUED', '30000000', 1).run();
  await inb.bind('i2', BUYER, '990000000', 'ANOMALY', 'REFUND_QUEUED', '30000000', 1).run();
  const rp = db.prepare(`INSERT INTO presale_payouts
    (payout_id,order_id,inbound_tx_hash,kind,recipient,amount,query_id,status,attempts,ambiguous,tx_hash,created_at,updated_at)
    VALUES(?,NULL,?,?,?,?,?,?,?,?,?,?,?)`);
  await rp.bind('refund:i1', 'i1', 'REFUND', BUYER, '1020000000', 'r1', 'PENDING', 0, 0, null, 1, 1).run();
  await rp.bind('refund:i2', 'i2', 'REFUND', BUYER, '960000000', 'r2', 'SENT', 1, 0, 'b'.repeat(64), 1, 1).run();
  return db;
}

// Expected total for the fixture: pending refunds 1.02 + in-flight 0.96 = 1.98
// principal; refund gas 2 x 0.03 = 0.06; pending delivery gas 2 x 0.05 = 0.10;
// unconfirmed delivery gas 1 x 0.05 = 0.05; buffer 0.10 => 2.29 GRAM.
const FIXTURE_REQUIRED = 2_290_000_000n;
const FLOOR = 100_000_000n;

test('daemon reserve counts every pending order, in-flight refund and unconfirmed broadcast; exact threshold and 1-nano-short boundaries', async () => {
  const db = await reserveLedger();
  // Exact: required + min gas floor => ok=true, free = floor.
  const exact = await baseDaemon(db, FIXTURE_REQUIRED + FLOOR).runOnce(1000);
  const inv = exact.inventory.presale;
  assert.equal(inv.ok, true, JSON.stringify(inv));
  assert.equal(inv.reason, null);
  assert.equal(inv.requiredGramNano, '2290000000');
  assert.equal(inv.reservedGramNano, '2290000000');
  assert.equal(inv.gramAvailableNano, '100000000');
  assert.equal(inv.refundReserveOk, true);
  assert.equal(inv.refundReserveCoverage, 'COVERED');
  assert.equal(inv.refundReserveStatus, 'OK');
  assert.equal(inv.refundReserveShortfallNano, '0');
  assert.equal(inv.reserve.refundPrincipalNano, '1980000000');
  assert.equal(inv.reserve.refundGasReserveNano, '60000000');
  assert.equal(inv.reserve.refundReserveNano, '2040000000');
  assert.equal(inv.reserve.fulfillmentGasReserveNano, '100000000');
  assert.equal(inv.reserve.pendingOrderCount, 2);
  assert.equal(inv.reserve.unconfirmedSpendNano, '50000000');
  assert.equal(inv.reserve.unconfirmedOrderCount, 1);
  assert.equal(inv.reserve.unconfirmedA9Raw, '1500000000000');
  assert.equal(inv.reserve.safetyBufferNano, '100000000');
  assert.equal(inv.reserve.requiredTotalGramNano, '2290000000');
  assert.equal(inv.reserve.refundCount, 2);

  // 1 nano below the threshold (still covers total reserve, lacks gas floor).
  const shortFloor = await baseDaemon(db, FIXTURE_REQUIRED + FLOOR - 1n).runOnce(1001);
  const s1 = shortFloor.inventory.presale;
  assert.equal(s1.ok, false);
  assert.equal(s1.reason, 'LOW_GRAM_GAS');
  assert.equal(s1.refundReserveOk, false);
  assert.equal(s1.refundReserveStatus, 'GAS_FLOOR_LOW');
  assert.equal(s1.refundReserveShortfallNano, '1');
  // Reserve itself is covered; 99,999,999 nanoGRAM is free, one nano below the
  // 0.1 GRAM minimum gas floor that the Worker gate also enforces.
  assert.equal(s1.gramAvailableNano, '99999999');

  // 1 nano below the total reserve itself.
  const shortReserve = await baseDaemon(db, FIXTURE_REQUIRED - 1n).runOnce(1002);
  const s2 = shortReserve.inventory.presale;
  assert.equal(s2.ok, false);
  assert.equal(s2.reason, 'LOW_REFUND_RESERVE');
  assert.equal(s2.refundReserveStatus, 'SHORTFALL');
  assert.equal(s2.refundReserveCoverage, 'SHORTFALL');
  assert.equal(s2.refundReserveShortfallNano, '100000001');
  assert.equal(s2.reserve.gapGramNano, '1');
  assert.equal(s2.gramAvailableNano, '0');

  // The heartbeat carries the same fields the Worker gate consumes (ok=false).
  const beat = JSON.parse((await db.prepare("SELECT meta_json FROM runner_heartbeats WHERE runner_id='reserve-daemon'").first()).meta_json);
  assert.equal(beat.status, 'degraded');
  assert.equal(beat.inventory.presale.ok, false);
  assert.equal(beat.inventory.presale.refundReserveOk, false);
});

test('daemon fails closed when obligation tables are missing (never reports a healthy reserve)', async () => {
  const db = await reserveLedger();
  db.exec('DROP TABLE presale_inbound_txs');
  const out = await baseDaemon(db, FIXTURE_REQUIRED + FLOOR).runOnce(1100);
  const inv = out.inventory.presale;
  assert.equal(inv.ok, false);
  assert.match(String(inv.reason), /SCHEMA_MISSING/);
  assert.equal(inv.requiredGramNano, undefined);
  assert.ok(out.errors.some(e => String(e).includes('SCHEMA_MISSING')));
});

test('daemon heartbeats do not silently drop buffer override; invalid buffer fails closed', async () => {
  const db = await reserveLedger();
  const bigger = await baseDaemon(db, FIXTURE_REQUIRED + FLOOR, { A9_REFUND_RESERVE_BUFFER_NANO: '300000000' }).runOnce(1200);
  const inv = bigger.inventory.presale;
  // buffer 0.10 -> 0.30 raises required by 0.20 GRAM; the old exact balance is now short.
  assert.equal(inv.ok, false);
  assert.equal(inv.reason, 'LOW_REFUND_RESERVE');
  assert.equal(inv.requiredGramNano, '2490000000');
  assert.equal(inv.reserve.safetyBufferNano, '300000000');
  assert.equal(inv.reserve.gapGramNano, '100000000');
  const bad = await baseDaemon(db, FIXTURE_REQUIRED + FLOOR, { A9_REFUND_RESERVE_BUFFER_NANO: 'not-a-number' }).runOnce(1201);
  assert.equal(bad.inventory.presale.ok, false);
  assert.match(String(bad.inventory.presale.reason), /REFUND_RESERVE_BUFFER_INVALID/);
});

test('concurrent daemon ticks are serialized: a second tick is skipped and cannot spend the same reserve snapshot twice', async () => {
  const db = await reserveLedger();
  const d = baseDaemon(db, FIXTURE_REQUIRED + FLOOR);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let ticks = 0;
  d.presaleRunner.tick = async () => { ticks += 1; entered.resolve(); await release.promise; return { errors: [] }; };
  const first = d.runOnce(1300);
  await entered.promise;
  const second = await d.runOnce(1300);
  assert.equal(second.skipped, true);
  release.resolve();
  const out = await first;
  assert.equal(out.inventory.presale.ok, true);
  assert.equal(out.inventory.presale.reservedGramNano, '2290000000');
  assert.equal(ticks, 1);
});

test('operator overview reads the new daemon reserve fields: degraded shortfall is visible, exact recovery is trusted and no mismatch is raised', async () => {
  const db = await reserveLedger();
  const settings = defaultOperatorSettings({ A9_NETWORK: 'testnet' });
  const runnerSource = { jettonMaster: MASTER, walletAddress: HOT };
  const liveEnv = { OPS_EXECUTE: '1', OPS_CONFIRM: 'YES', A9_PRESALE_HOT_WALLET_NAME: 'reserve-test' };

  await baseDaemon(db, FIXTURE_REQUIRED + FLOOR - 1n, liveEnv, true).runOnce(2000);
  const degraded = await buildOperatorOverview({ db, settings, nowSec: 2000, runnerSource });
  // ok=false -> inventory snapshot is not trusted for admission, but the
  // reserve breakdown and shortfall remain visible to the operator.
  assert.equal(degraded.inventory.status, 'UNKNOWN');
  assert.equal(degraded.inventory.runnerReportedInventoryOk, false);
  assert.equal(degraded.reserve.status, 'GAS_FLOOR_LOW');
  assert.equal(degraded.reserve.hotWalletGramNano, (FIXTURE_REQUIRED + FLOOR - 1n).toString());
  assert.equal(degraded.reserve.requiredTotalGramNano, FIXTURE_REQUIRED.toString());
  assert.equal(degraded.reserve.suggestedTopUpGramNano, '1');
  assert.equal(degraded.wallets.refundReserveOk, false);
  assert.ok(degraded.risk.pauseReasons.includes('REFUND_RESERVE_GAS_FLOOR_LOW'), JSON.stringify(degraded.risk.pauseReasons));
  assert.ok(degraded.risk.pauseReasons.includes('INVENTORY_UNKNOWN'));

  await baseDaemon(db, FIXTURE_REQUIRED + FLOOR, liveEnv, true).runOnce(2001);
  const healthy = await buildOperatorOverview({ db, settings, nowSec: 2001, runnerSource });
  assert.equal(healthy.inventory.status, 'OK');
  assert.equal(healthy.inventory.availableA9Raw !== null, true);
  assert.equal(healthy.reserve.status, 'OK');
  assert.equal(healthy.reserve.requiredTotalGramNano, FIXTURE_REQUIRED.toString());
  assert.equal(healthy.reserve.hotWalletGramNano, (FIXTURE_REQUIRED + FLOOR).toString());
  assert.equal(healthy.wallets.roleBalancesGram.presaleHotWallet, '2.39');
  assert.equal(healthy.wallets.refundReserveOk, true);
  assert.equal(healthy.wallets.refundReserveShortfallNano, '0');
  assert.ok(!healthy.risk.pauseReasons.includes('REFUND_RESERVE_MISMATCH'), JSON.stringify(healthy.risk.pauseReasons));
  assert.ok(!healthy.risk.pauseReasons.includes('REFUND_RESERVE_SHORTFALL'));
  assert.equal(healthy.wallets.runnerReservedGramNano, FIXTURE_REQUIRED.toString());
});
