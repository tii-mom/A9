#!/usr/bin/env node
// A9 对账：按订单快照核对付款、出账、退款、发卡任务与卡住的记录。
// 只读 SQLite；不修改数据库。发现异常/缺表时非零退出（可用于值班定时任务）。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCheckoutQuote } from '../backend/src/presale-checkout-quote.mjs';
import { addressKey } from '../backend/src/ton-address.mjs';
import { all, hasTable, openReadOnly } from './lib/db.mjs';

const REQUIRED_TABLES = [
  'presale_inbound_txs', 'presale_orders', 'presale_payouts', 'hot_wallet_payout_debits',
  'presale_order_reservations', 'quest_card_chest_jobs', 'runner_heartbeats',
];
const ORDER_STATUSES = new Set([
  'PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'COMPLETED', 'PAYOUT_RETRY',
  'PAYOUT_NEEDS_REVIEW', 'NEEDS_REVIEW', 'REFUND_PENDING', 'REFUND_SENT', 'REFUNDED', 'EXPIRED', 'CANCELLED',
  'PENDING_TON', 'PAID_A9', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'PAYOUT_FAILED',
]);
const PENDING_PAYOUT_STATUSES = new Set(['PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_RETRY']);
const SETTLED_ORDER_STATUSES = new Set(['PAYOUT_SENT', 'COMPLETED']);
const REFUND_PENDING_STATUSES = new Set(['REFUND_PENDING']);
const REFUND_DONE_STATUSES = new Set(['REFUND_SENT', 'REFUNDED', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE']);
const PAYOUT_FINAL = new Set(['CONFIRMED']);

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

export function reconcile(db, { nowMs = Date.now(), stuckSec = 900, network = 'mainnet' } = {}) {
  const anomalies = [];
  const add = (code, detail, key = '') => anomalies.push({ code, detail, key });
  const missing = REQUIRED_TABLES.filter(t => !hasTable(db, t));
  if (missing.length) {
    return { ok: false, schemaIncomplete: missing, anomalies: [{ code: 'SCHEMA_INCOMPLETE', detail: `missing tables: ${missing.join(',')}`, key: '' }], summary: {} };
  }

  const orders = all(db, 'SELECT * FROM presale_orders');
  const inbound = new Map(all(db, 'SELECT * FROM presale_inbound_txs').map(i => [i.tx_hash, i]));
  const payouts = all(db, 'SELECT payout_id, order_id, inbound_tx_hash, recipient, kind, amount, status, attempts, ambiguous, tx_hash, updated_at FROM presale_payouts ORDER BY payout_id');
  const debits = db.prepare('SELECT tx_hash FROM hot_wallet_payout_debits WHERE network = ?').all(network);
  const debitSet = new Set(debits.map(d => d.tx_hash));
  const payoutByOrder = new Map();
  const refundByInbound = new Map();
  const payoutIdsByOrder = new Map();
  const refundIdsByInbound = new Map();
  const tracked = new Set();
  for (const p of payouts) {
    if (p.kind === 'A9' && p.order_id) {
      if (!payoutByOrder.has(p.order_id)) payoutByOrder.set(p.order_id, p);
      const ids = payoutIdsByOrder.get(p.order_id) || [];
      ids.push(p.payout_id);
      payoutIdsByOrder.set(p.order_id, ids);
    }
    if (p.kind === 'REFUND' && p.inbound_tx_hash) {
      if (!refundByInbound.has(p.inbound_tx_hash)) refundByInbound.set(p.inbound_tx_hash, p);
      const ids = refundIdsByInbound.get(p.inbound_tx_hash) || [];
      ids.push(p.payout_id);
      refundIdsByInbound.set(p.inbound_tx_hash, ids);
    }
  }
  for (const [orderId, ids] of payoutIdsByOrder) {
    if (ids.length > 1) add('PAYOUT_DUPLICATE_ORDER', `multiple A9 payout rows reference the same order: ${ids.join(',')}`, orderId);
  }
  for (const [inboundTxHash, ids] of refundIdsByInbound) {
    if (ids.length > 1) add('REFUND_DUPLICATE_INBOUND', `multiple refund rows reference the same inbound: ${ids.join(',')}`, inboundTxHash);
  }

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

    const delivery = SETTLED_ORDER_STATUSES.has(o.status) || PENDING_PAYOUT_STATUSES.has(o.status);
    const returning = REFUND_PENDING_STATUSES.has(o.status) || (REFUND_DONE_STATUSES.has(o.status) && refund > 0n);
    if (delivery || returning) {
      const payment = inbound.get(o.inbound_tx_hash);
      const quote = readCheckoutQuote({
        orderId:o.order_id, walletKey:o.wallet_key, skuId:o.sku_id, openMode:o.open_mode,
        a9AmountRaw:o.a9_amount_raw, memo:o.memo, createdAt:o.created_at, expiresAt:o.expires_at,
        tonNano:o.ton_nano, checkoutQuoteJson:o.checkout_quote_json,
      });
      if (!payment || payment.order_id !== o.order_id || !payment.sender ||
          addressKey(payment.sender) !== addressKey(o.wallet_address) ||
          (delivery ? payment.decision !== 'CONFIRM' : !['REFUND','ANOMALY'].includes(payment.decision))) {
        add('INBOUND_BINDING_MISMATCH','missing or inconsistent payment record',o.order_id);
      }
      if (payment?.decision !== 'ANOMALY' && (!quote || quote.network !== network ||
          quote.walletKey !== addressKey(o.wallet_address) || payment?.value_nano !== quote.payTonNano ||
          (returning && refund + BigInt(quote.refundFeeNano) !== BigInt(quote.payTonNano)))) {
        add('INBOUND_QUOTE_MISMATCH','checkout quote or payment mismatch',o.order_id);
      }
      const final = o.status === 'COMPLETED' || (returning && o.status !== 'REFUND_PENDING' && o.status !== 'REFUND_SENT');
      const sent = ['PAYOUT_SENT', 'REFUND_SENT'].includes(o.status);
      const p = delivery ? payoutByOrder.get(o.order_id) : refundByInbound.get(o.inbound_tx_hash);
      const duplicateIds = delivery
        ? (payoutIdsByOrder.get(o.order_id) || [])
        : (refundIdsByInbound.get(o.inbound_tx_hash) || []);
      const amount = delivery ? a9 : refund;
      if (p) {
        // Every payout row linked to this obligation is marked tracked so the
        // obligation is counted exactly once, never once per order and again per payout.
        for (const id of duplicateIds) tracked.add(id);
        if (p.order_id !== o.order_id || !o.inbound_tx_hash || o.inbound_tx_hash !== p.inbound_tx_hash ||
            (delivery && addressKey(p.recipient) !== addressKey(o.wallet_address))) {
          add('PAYOUT_BINDING_MISMATCH', 'payout belongs to a different order, inbound or recipient', o.order_id);
        }
        if (n(p.amount) !== amount) add('ORDER_PAYOUT_AMOUNT_MISMATCH', 'payout amount differs from order', o.order_id);
        if (sent && p.status !== 'SENT') add('ORDER_PAYOUT_STATE_MISMATCH', 'sent status differs', o.order_id);
        if (!final && p.status === 'CONFIRMED') add('ORDER_PAYOUT_STATE_MISMATCH', 'order not finalized', o.order_id);
      }
      if ((final || sent) && !o.payout_tx_hash) add('ORDER_MISSING_PAYOUT_TX', 'missing payout hash', o.order_id);
      // A9 delivery stores the buyer's receipt hash on the order and the hot
      // wallet debit hash on the payout; both are independently verified above.
      if (o.payout_tx_hash && p && !(delivery && p.kind === 'A9') && p.tx_hash !== o.payout_tx_hash) {
        add('ORDER_PAYOUT_TX_MISMATCH', 'transaction hash differs', o.order_id);
      }
      if (!p && returning) add('REFUND_RECORD_MISSING', 'missing refund for inbound transaction', o.order_id);
      if (!p && delivery && o.status !== 'PAYMENT_CONFIRMED') add('ORDER_PAYOUT_RECORD_MISSING', 'missing delivery', o.order_id);
      if (final && (!p?.tx_hash || p.status !== 'CONFIRMED')) {
        add(delivery ? 'ORDER_PAYOUT_NOT_FINAL' : 'REFUND_NOT_VERIFIED', 'confirmation missing', o.order_id);
      }
      // One obligation per order. Payout transitions move it between buckets, never add a second copy.
      if (!final || p?.status !== 'CONFIRMED') {
        const inFlight = sent || p?.status === 'BROADCASTING' || p?.status === 'SENT' || Number(p?.ambiguous) === 1;
        const bucket = delivery ? (inFlight ? 'inFlightOrderA9Raw' : 'pendingOrderA9Raw')
          : (inFlight ? 'inFlightRefundNano' : 'pendingRefundNano');
        obligations[bucket] += amount;
        if (nowSec - Number(o.updated_at || 0) > stuckSec) {
          add(delivery ? 'ORDER_STUCK_PENDING_PAYOUT' : 'ORDER_STUCK_REFUND', 'order pending beyond threshold', o.order_id);
        }
      }
    }
    if (o.status === 'PAYOUT_NEEDS_REVIEW' || o.status === 'NEEDS_REVIEW') add('ORDER_NEEDS_REVIEW', `order requires manual review (${o.status})`, o.order_id);
  }

  for (const p of payouts) {
    payoutsByStatus[p.status] = (payoutsByStatus[p.status] || 0) + 1;
    const amt = n(p.amount);
    if (amt === null) { add('PAYOUT_BAD_AMOUNT', 'payout amount must be integer string', p.payout_id); continue; }
    if (p.kind === 'REFUND') {
      const i = inbound.get(p.inbound_tx_hash);
      const value = n(i?.value_nano);
      const anomaly = i?.decision === 'ANOMALY' && i.anomaly_status === 'REFUND_QUEUED';
      if (!i?.sender || addressKey(i.sender) !== addressKey(p.recipient) || value === null || amt > value ||
          (p.order_id && (i.order_id !== p.order_id || !tracked.has(p.payout_id))) ||
          (anomaly ? (i.fee_nano == null || n(i.fee_nano) !== value - amt) : (!p.order_id || i.decision !== 'REFUND'))) {
        add('REFUND_INBOUND_MISMATCH','refund not bound to original sender and amount',p.payout_id);
      }
    }
    if (PAYOUT_FINAL.has(p.status)) {
      if (!p.tx_hash) add('PAYOUT_FINAL_MISSING_TX', `status ${p.status} without tx_hash`, p.payout_id);
      if (p.kind === 'A9' && p.tx_hash && !debitSet.has(p.tx_hash)) add('PAYOUT_DEBIT_MISSING', 'A9 payout missing wallet debit', p.payout_id);
    }
    if (!['A9','REFUND'].includes(p.kind) || !['BROADCASTING','SENT','PENDING','RETRY','NEEDS_REVIEW','CONFIRMED'].includes(p.status)) {
      add('PAYOUT_UNKNOWN_STATE', 'unexpected payout kind or status', p.payout_id);
    }
    if (p.kind === 'A9' && !tracked.has(p.payout_id)) add('PAYOUT_ORDER_MISMATCH', 'delivery without matching order', p.payout_id);
    if (p.status === 'SENT' && !p.tx_hash) add('PAYOUT_SENT_MISSING_TX', 'missing sent transaction', p.payout_id);
    const duplicateNonCanonical = (p.kind === 'A9' && p.order_id && payoutByOrder.get(p.order_id)?.payout_id !== p.payout_id)
      || (p.kind === 'REFUND' && p.inbound_tx_hash && refundByInbound.get(p.inbound_tx_hash)?.payout_id !== p.payout_id);
    if (!tracked.has(p.payout_id) && p.status !== 'CONFIRMED' && !duplicateNonCanonical) {
      const inFlight = ['BROADCASTING','SENT'].includes(p.status) || Number(p.ambiguous) === 1;
      const bucket = p.kind === 'A9' ? (inFlight ? 'inFlightOrderA9Raw' : 'pendingOrderA9Raw')
        : (inFlight ? 'inFlightRefundNano' : 'pendingRefundNano');
      obligations[bucket] += amt;
    }
    if (p.status === 'BROADCASTING' || p.status === 'SENT') {
      if (nowSec - Number(p.updated_at || 0) > stuckSec) add('PAYOUT_STUCK_BROADCASTING', `BROADCASTING older than ${stuckSec}s (check chain before retry)`, p.payout_id);
    }
    if (p.status === 'PENDING' || p.status === 'RETRY') {
      if (nowSec - Number(p.updated_at || 0) > stuckSec) add('PAYOUT_STUCK_RETRY', `${p.status} older than ${stuckSec}s`, p.payout_id);
      if (Number(p.attempts || 0) >= 5) add('PAYOUT_TOO_MANY_ATTEMPTS', `attempts=${p.attempts}`, p.payout_id);
    }
    if (p.status === 'NEEDS_REVIEW') add('PAYOUT_NEEDS_REVIEW', 'payout requires manual review', p.payout_id);
    if (p.status !== 'CONFIRMED' && Number(p.ambiguous || 0) === 1) add('PAYOUT_AMBIGUOUS_BROADCAST', 'ambiguous broadcast: query chain by deterministic id before any resend', p.payout_id);
    if (p.tx_hash && p.kind === 'REFUND' && p.status !== 'SENT' && !PAYOUT_FINAL.has(p.status)) add('REFUND_TX_NOT_FINAL', `refund has tx_hash but status ${p.status}`, p.payout_id);
  }

  // Orders paid but whose chest job never materialised are reported (card delivery tracked separately).
  const jobRows = all(db, 'SELECT order_id, status, last_error FROM quest_card_chest_jobs ORDER BY order_id');
  const jobsByOrder = new Map(jobRows.map(j => [j.order_id, j]));
  const ordersById = new Map(orders.map(o => [o.order_id, o]));
  for (const job of jobRows) {
    if (job.status === 'DEAD_LETTER') {
      add('CHEST_JOB_DEAD_LETTER', `card job dead-lettered${job.last_error ? ': ' + job.last_error : ''}`, job.order_id);
    } else if (job.status === 'NEEDS_REVIEW') {
      add('CHEST_JOB_NEEDS_REVIEW', `card job needs review${job.last_error ? ': ' + job.last_error : ''}`, job.order_id);
    }
    if (!ordersById.has(job.order_id)) add('CHEST_JOB_ORPHAN', 'card job has no matching order', job.order_id);
  }
  for (const o of orders) {
    const job = jobsByOrder.get(o.order_id);
    if (o.status === 'COMPLETED' && job && job.status === 'PENDING') {
      add('CHEST_JOB_NOT_DONE', `card job status ${job.status}`, o.order_id);
    }
    if (o.status === 'COMPLETED' && !job) {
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
  if (!dbPath) { console.error('usage: node operations/reconcile.mjs --db <sqlite file> [--now <ms>] [--stuck-sec 900] [--network mainnet|testnet] [--json]'); process.exit(2); }
  const network = arg('--network', 'mainnet');
  if (!['mainnet', 'testnet'].includes(network)) { console.error('--network must be mainnet or testnet'); process.exit(2); }
  const db = openReadOnly(resolve(dbPath));
  const nowMs = arg('--now') ? Number(arg('--now')) : Date.now();
  const stuckSec = Number(arg('--stuck-sec') || 900);
  const report = reconcile(db, { nowMs, stuckSec, network });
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
