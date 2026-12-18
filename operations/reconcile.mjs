#!/usr/bin/env node
// A9 对账：按订单快照核对付款、出账、退款、发卡任务与卡住的记录。
// 只读 SQLite；不修改数据库。发现异常/缺表时非零退出（可用于值班定时任务）。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, hasTable, openReadOnly } from './lib/db.mjs';

const REQUIRED_TABLES = [
  'presale_orders', 'presale_payouts', 'hot_wallet_payout_debits',
  'presale_order_reservations', 'quest_card_chest_jobs', 'runner_heartbeats',
];
const ORDER_STATUSES = new Set([
  'PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'COMPLETED', 'PAYOUT_RETRY',
  'PAYOUT_NEEDS_REVIEW', 'NEEDS_REVIEW', 'REFUND_PENDING', 'REFUND_SENT', 'REFUNDED', 'EXPIRED', 'CANCELLED',
  'PENDING_TON', 'PAID_A9', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'PAYOUT_FAILED',
]);
const PAID_STATUSES = new Set(['PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'COMPLETED', 'PAYOUT_RETRY']);
const PENDING_PAYOUT_STATUSES = new Set(['PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_RETRY']);
const SETTLED_ORDER_STATUSES = new Set(['PAYOUT_SENT', 'COMPLETED']);
const REFUND_PENDING_STATUSES = new Set(['REFUND_PENDING']);
const REFUND_DONE_STATUSES = new Set(['REFUND_SENT', 'REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE']);
const PAYOUT_FINAL = new Set(['SENT', 'CONFIRMED']);

function n(value) {
  const s = String(value ?? '0');
  if (!/^\d+$/.test(s)) return null;
  try { return BigInt(s); } catch { return null; }
}

export function dec(value) {
  const b = n(value);
  if (b === null) return 'invalid';
  return b.toString();
}

export function reconcile(db, { nowMs = Date.now(), stuckSec = 900 } = {}) {
  const anomalies = [];
  const add = (code, detail, key = '') => anomalies.push({ code, detail, key });
  const missing = REQUIRED_TABLES.filter(t => !hasTable(db, t));
  if (missing.length) {
    return { ok: false, schemaIncomplete: missing, anomalies: [{ code: 'SCHEMA_INCOMPLETE', detail: `missing tables: ${missing.join(',')}`, key: '' }], summary: {} };
  }

  const orders = all(db, 'SELECT order_id, wallet_address, ton_nano, a9_amount_raw, status, inbound_tx_hash, payout_tx_hash, refund_ton_nano, created_at, updated_at FROM presale_orders');
  const payouts = all(db, 'SELECT payout_id, order_id, kind, amount, status, attempts, ambiguous, tx_hash, updated_at FROM presale_payouts');
  const debits = all(db, 'SELECT tx_hash FROM hot_wallet_payout_debits');
  const debitSet = new Set(debits.map(d => d.tx_hash));
  const payoutByOrder = new Map();
  for (const p of payouts) if (p.order_id && p.kind === 'A9') payoutByOrder.set(p.order_id, p);

  const ordersByStatus = {};
  const payoutsByStatus = {};
  const obligations = { pendingOrderA9Raw: 0n, pendingRefundNano: 0n, inFlightOrderA9Raw: 0n, inFlightRefundNano: 0n };
  const nowSec = Math.floor(nowMs / 1000);

  for (const o of orders) {
    ordersByStatus[o.status] = (ordersByStatus[o.status] || 0) + 1;
    if (!ORDER_STATUSES.has(o.status)) add('ORDER_UNKNOWN_STATUS', `unknown order status ${o.status}`, o.order_id);
    const a9 = n(o.a9_amount_raw);
    const ton = n(o.ton_nano);
    const refund = n(o.refund_ton_nano);
    if (a9 === null || ton === null || refund === null) { add('ORDER_BAD_AMOUNT', 'order amount fields must be integer strings', o.order_id); continue; }

    if (SETTLED_ORDER_STATUSES.has(o.status)) {
      if (!o.payout_tx_hash) add('ORDER_MISSING_PAYOUT_TX', `status ${o.status} requires payout_tx_hash`, o.order_id);
      const p = payoutByOrder.get(o.order_id);
      if (!p) add('ORDER_PAYOUT_RECORD_MISSING', `status ${o.status} has no A9 payout record`, o.order_id);
      else {
        if (!PAYOUT_FINAL.has(p.status)) add('ORDER_PAYOUT_NOT_FINAL', `order ${o.status} but payout ${p.status}`, o.order_id);
        if (o.payout_tx_hash && p.tx_hash !== o.payout_tx_hash) add('ORDER_PAYOUT_TX_MISMATCH', 'order payout_tx_hash differs from payout record', o.order_id);
        if (n(p.amount) !== a9) add('ORDER_PAYOUT_AMOUNT_MISMATCH', `payout ${p.amount} != order ${o.a9_amount_raw}`, o.order_id);
        if (!debitSet.has(p.tx_hash)) add('PAYOUT_DEBIT_MISSING', 'A9 payout tx not found in hot_wallet_payout_debits', o.order_id);
      }
    } else if (PENDING_PAYOUT_STATUSES.has(o.status)) {
      obligations.pendingOrderA9Raw += a9;
      if (nowSec - Number(o.updated_at || 0) > stuckSec) {
        add('ORDER_STUCK_PENDING_PAYOUT', `pending payout status ${o.status} older than ${stuckSec}s`, o.order_id);
      }
    }
    if (REFUND_PENDING_STATUSES.has(o.status)) {
      obligations.pendingRefundNano += refund;
      const rp = payouts.find(p => p.kind === 'REFUND' && p.order_id === o.order_id);
      if (!rp) add('REFUND_RECORD_MISSING', 'REFUND_PENDING order has no refund payout record', o.order_id);
      if (nowSec - Number(o.updated_at || 0) > stuckSec) add('ORDER_STUCK_REFUND', 'refund pending older than threshold', o.order_id);
    }
    if (REFUND_DONE_STATUSES.has(o.status) && refund > 0n) {
      const rp = payouts.find(p => p.kind === 'REFUND' && p.order_id === o.order_id);
      if (!rp || !rp.tx_hash || !PAYOUT_FINAL.has(rp.status)) add('REFUND_NOT_VERIFIED', 'refund marked done without a final refund payout record', o.order_id);
    }
    if (o.status === 'PAYOUT_NEEDS_REVIEW' || o.status === 'NEEDS_REVIEW') add('ORDER_NEEDS_REVIEW', `order requires manual review (${o.status})`, o.order_id);
  }

  for (const p of payouts) {
    payoutsByStatus[p.status] = (payoutsByStatus[p.status] || 0) + 1;
    const amt = n(p.amount);
    if (amt === null) { add('PAYOUT_BAD_AMOUNT', 'payout amount must be integer string', p.payout_id); continue; }
    if (PAYOUT_FINAL.has(p.status)) {
      if (!p.tx_hash) add('PAYOUT_FINAL_MISSING_TX', `status ${p.status} without tx_hash`, p.payout_id);
      if (p.kind === 'A9' && p.tx_hash && !debitSet.has(p.tx_hash)) add('PAYOUT_DEBIT_MISSING', 'A9 payout missing wallet debit', p.payout_id);
    }
    if (p.status === 'BROADCASTING') {
      if (nowSec - Number(p.updated_at || 0) > stuckSec) add('PAYOUT_STUCK_BROADCASTING', `BROADCASTING older than ${stuckSec}s (check chain before retry)`, p.payout_id);
      if (p.kind === 'A9') obligations.inFlightOrderA9Raw += amt; else obligations.inFlightRefundNano += amt;
    }
    if (p.status === 'PENDING' || p.status === 'RETRY') {
      if (p.kind === 'A9') obligations.pendingOrderA9Raw += amt; else obligations.pendingRefundNano += amt;
      if (nowSec - Number(p.updated_at || 0) > stuckSec) add('PAYOUT_STUCK_RETRY', `${p.status} older than ${stuckSec}s`, p.payout_id);
      if (Number(p.attempts || 0) >= 5) add('PAYOUT_TOO_MANY_ATTEMPTS', `attempts=${p.attempts}`, p.payout_id);
    }
    if (p.status === 'NEEDS_REVIEW') add('PAYOUT_NEEDS_REVIEW', 'payout requires manual review', p.payout_id);
    if (p.status === 'BROADCASTING' && Number(p.ambiguous || 0) === 1) add('PAYOUT_AMBIGUOUS_BROADCAST', 'ambiguous broadcast: query chain by deterministic id before any resend', p.payout_id);
    if (p.tx_hash && p.kind === 'REFUND' && !PAYOUT_FINAL.has(p.status)) add('REFUND_TX_NOT_FINAL', `refund has tx_hash but status ${p.status}`, p.payout_id);
  }

  // Orders paid but whose chest job never materialised are reported (card delivery tracked separately).
  const jobsByOrder = new Map(all(db, 'SELECT order_id, status FROM quest_card_chest_jobs').map(j => [j.order_id, j]));
  for (const o of orders) {
    if (o.status === 'COMPLETED' && !jobsByOrder.has(o.order_id)) {
      add('COMPLETED_WITHOUT_CHEST_JOB', 'order completed without chest card job record (verify card delivery source)', o.order_id);
    }
  }

  const summary = {
    orders: orders.length,
    ordersByStatus,
    payouts: payouts.length,
    payoutsByStatus,
    obligations: {
      pendingOrderA9Raw: obligations.pendingOrderA9Raw.toString(),
      pendingRefundNano: obligations.pendingRefundNano.toString(),
      inFlightOrderA9Raw: obligations.inFlightOrderA9Raw.toString(),
      inFlightRefundNano: obligations.inFlightRefundNano.toString(),
    },
  };
  return { ok: anomalies.length === 0, schemaIncomplete: [], anomalies, summary };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback = null) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : fallback;
  };
  const dbPath = arg('--db');
  if (!dbPath) { console.error('usage: node operations/reconcile.mjs --db <sqlite file> [--now <ms>] [--stuck-sec 900] [--json]'); process.exit(2); }
  const db = openReadOnly(resolve(dbPath));
  const nowMs = arg('--now') ? Number(arg('--now')) : Date.now();
  const stuckSec = Number(arg('--stuck-sec') || 900);
  const report = reconcile(db, { nowMs, stuckSec });
  db.close();
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.ok ? 'A9 对账通过' : `A9 对账发现 ${report.anomalies.length} 项异常`);
    if (report.schemaIncomplete?.length) console.log('  缺表:', report.schemaIncomplete.join(', '));
    console.log('  订单:', JSON.stringify(report.summary.ordersByStatus || {}));
    console.log('  出账:', JSON.stringify(report.summary.payoutsByStatus || {}));
    for (const a of report.anomalies) console.log(`  [${a.code}] ${a.key} ${a.detail}`);
  }
  process.exit(report.ok ? 0 : 1);
}
