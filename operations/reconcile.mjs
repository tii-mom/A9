#!/usr/bin/env node
// A9 对账：按订单快照核对付款、出账、退款、发卡任务与卡住的记录。
// 只读 SQLite；不修改数据库。发现异常/缺表时非零退出（可用于值班定时任务）。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerObligations, quotedRefundDue } from '../backend/src/operator-overview.mjs';
import { readCheckoutQuote } from '../backend/src/presale-checkout-quote.mjs';
import { addressKey, parseTonAddress, normalizeTonAddress } from '../backend/src/ton-address.mjs';
import { computeRefundReserve } from '../backend/src/refund-reserve.mjs';
import { resolveRunnerHeartbeatMaxAgeSec } from '../backend/src/readiness.mjs';
import { readCardLiability, CARD_LIABILITY_TABLES } from './lib/card-liability.mjs';
import { all, hasTable, openReadOnly } from './lib/db.mjs';

const REQUIRED_TABLES = [
  'presale_inbound_txs', 'presale_orders', 'presale_payouts', 'hot_wallet_payout_debits',
  'presale_order_reservations', 'quest_card_chest_jobs', 'runner_heartbeats',
];
const ORDER_STATUSES = new Set([
  'PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'PAYOUT_PENDING', 'PAYOUT_SENT', 'COMPLETED', 'PAYOUT_RETRY',
  'PAYOUT_NEEDS_REVIEW', 'NEEDS_REVIEW', 'REFUND_PENDING', 'REFUND_SENT', 'REFUNDED', 'EXPIRED', 'CANCELLED',
  'PAYMENT_EXCEPTION', 'DUST_IGNORED', 'PENDING_TON', 'PAID_A9', 'REFUNDED_FREE', 'REFUNDED_MINUS_FEE', 'PAYOUT_FAILED',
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

// Best-effort read of the hot-wallet GRAM balance from the freshest
// payout_daemon heartbeat. Used only for the reserve summary; stale/missing
// evidence yields UNKNOWN (never a healthy zero).
function latestHotGramFromHeartbeat(db, network, nowSec) {
  try {
    const rows = all(db, "SELECT runner_id, role, network, last_seen_at, meta_json FROM runner_heartbeats WHERE role = 'payout_daemon' ORDER BY last_seen_at DESC, runner_id LIMIT 20");
    const maxAgeSec = resolveRunnerHeartbeatMaxAgeSec({ A9_RUNNER_HEARTBEAT_MAX_STALE_SEC: process.env.A9_RUNNER_HEARTBEAT_MAX_STALE_SEC });
    for (const row of rows) {
      if (String(row.network || '').toLowerCase() !== network) continue;
      let meta;
      try { meta = JSON.parse(row.meta_json || '{}'); } catch { continue; }
      const p = meta?.inventory?.presale;
      if (!p || p.network !== network) continue;
      const fetchedAt = Number(p.fetchedAt);
      const seenAt = Number(row.last_seen_at) || 0;
      if (typeof p.gramNano !== 'string' || !/^\d+$/.test(p.gramNano) || !Number.isSafeInteger(fetchedAt) || fetchedAt <= 0) continue;
      const fresh = fetchedAt <= nowSec && fetchedAt <= seenAt && nowSec - fetchedAt <= maxAgeSec;
      return { gramNano: fresh ? p.gramNano : null, observedGramNano: p.gramNano, fetchedAt, fresh, runnerId: row.runner_id || null };
    }
  } catch { /* heartbeat table missing/unreadable -> UNKNOWN */ }
  return null;
}

// Keep counts, job links and ledger evidence on one read snapshot, including
// when called inside an operator's existing transaction.
export function reconcile(db, options) {
  db.exec('SAVEPOINT a9_read_ledger');
  try { return readLedger(db, options); }
  finally { db.exec('RELEASE a9_read_ledger'); }
}

// A terminal order may skip the JS trust checks only if SQLite can prove
// all three amounts contain ASCII digits alone. Unusual types take the old
// path, including values whose conversion to a JS number would throw.
function relevantOrders(db) {
  const fields = all(db, 'PRAGMA table_info(presale_orders)');
  const amounts = ['a9_amount_raw', 'ton_nano', 'refund_ton_nano'];
  const columns = new Set(fields.map(f => f.name));
  if (![...amounts, 'inbound_tx_hash', 'payout_tx_hash'].every(k => columns.has(k))) {
    return all(db, 'SELECT * FROM presale_orders');
  }
  const safe = [
    "status COLLATE BINARY IN ('EXPIRED','CANCELLED')",
    "inbound_tx_hash IS NULL AND payout_tx_hash IS NULL",
    ...amounts.map(k => `typeof(${k})='text' AND ${k} != '' AND ${k} NOT GLOB '*[^0-9]*' AND instr(${k},char(0))=0`),
  ];
  for (const { name, type } of fields) {
    if (type.toUpperCase() === 'TEXT') continue;
    const column = '"' + name.replaceAll('"','""') + '"';
    safe.push(`${column} BETWEEN -9007199254740991 AND 9007199254740991`);
  }
  return all(db, `SELECT * FROM presale_orders WHERE (${safe.join(' AND ')}) IS NOT TRUE`);
}

function readLedger(db, { nowMs = Date.now(), stuckSec = 900, network = 'mainnet' } = {}) {
  const anomalies = [];
  const add = (code, detail, key = '') => anomalies.push({ code, detail, key });
  const missing = REQUIRED_TABLES.filter(t => !hasTable(db, t));
  if (missing.length) {
    return { ok: false, schemaIncomplete: missing, anomalies: [{ code: 'SCHEMA_INCOMPLETE', detail: `missing tables: ${missing.join(',')}`, key: '' }], summary: {} };
  }

  const counts = all(db, 'SELECT status, COUNT(*) AS n FROM presale_orders GROUP BY status ORDER BY MIN(rowid)');
  const ordersByStatus = Object.fromEntries(counts.map(r => [r.status, r.n]));
  const orderCount = counts.reduce((total, row) => total + row.n, 0);
  const orders = relevantOrders(db);
  const inbound = new Map();
  for (const i of db.prepare('SELECT * FROM presale_inbound_txs').iterate()) inbound.set(i.tx_hash, i);
  const payouts = all(db, 'SELECT payout_id, order_id, inbound_tx_hash, recipient, kind, amount, status, attempts, ambiguous, tx_hash, updated_at FROM presale_payouts ORDER BY payout_id');
  const debitSet = new Set();
  for (const row of db.prepare('SELECT tx_hash FROM hot_wallet_payout_debits WHERE network = ?').iterate(network)) {
    debitSet.add(row.tx_hash);
  }
  const payoutByOrder = new Map(), refundByInbound = new Map(), tracked = new Set();
  // Payouts are sorted by ID. Keep the first for binding checks and every
  // linked ID for duplicate reporting and obligation accounting.
  for (const p of payouts) {
    if (p.kind !== 'A9' && p.kind !== 'REFUND') continue;
    const index = p.kind === 'A9' ? payoutByOrder : refundByInbound;
    const key = p.kind === 'A9' ? p.order_id : p.inbound_tx_hash;
    if (!key) continue;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(p);
  }
  for (const [orderId, linked] of payoutByOrder) {
    if (linked.length > 1) add('PAYOUT_DUPLICATE_ORDER', `multiple A9 payout rows reference the same order: ${linked.map(p => p.payout_id).join(',')}`, orderId);
  }
  for (const [hash, linked] of refundByInbound) {
    if (linked.length > 1) add('REFUND_DUPLICATE_INBOUND', `multiple refund rows reference the same inbound: ${linked.map(p => p.payout_id).join(',')}`, hash);
  }

  const payoutsByStatus = {};
  const quotePayToCounts = {};
  const hasTo = all(db, 'PRAGMA table_info(presale_inbound_txs)').some(c=>c.name === 'to_address');
  let checked = 0, failed = 0;
  function verifyPayTo(payment, quote, id) {
    if (!hasTo) return;
    const to = parseTonAddress(payment?.to_address);
    const expected = parseTonAddress(quote?.payTo);
    if (!to || !expected || to.workchain !== 0 || expected.workchain !== 0
        || (network === 'mainnet' && (to.testOnly || expected.testOnly))
        || normalizeTonAddress(payment.to_address) !== normalizeTonAddress(quote.payTo)) {
      failed++;
      add(!payment?.to_address ? 'INBOUND_TO_ADDRESS_MISSING' : 'INBOUND_TO_ADDRESS_MISMATCH',
        'receipt destination missing, invalid or not the order quote recipient', id);
    } else checked++;
  }
  const allowedPayTo = [process.env.A9_PRESALE_HOT_WALLET_ADDRESS, process.env.A9_PRESALE_SALE_WALLET_ADDRESS, process.env.A9_TEAM_WALLET_ADDRESS]
    .filter(Boolean).map(v => { try { return addressKey(v); } catch { return null; } }).filter(Boolean);
  const allowedPayToSet = new Set(allowedPayTo);
  const obligations = ledgerObligations(orders, inbound, payouts, add, network);
  const nowSec = Math.floor(nowMs / 1000);

  for (const o of orders) {
    if (!ORDER_STATUSES.has(o.status)) add('ORDER_UNKNOWN_STATUS', `unknown order status ${o.status}`, o.order_id);
    const a9 = n(o.a9_amount_raw);
    const ton = n(o.ton_nano);
    const refund = n(o.refund_ton_nano);
    if (a9 === null || ton === null || refund === null) { add('ORDER_BAD_AMOUNT', 'order amount fields must be integer strings', o.order_id); continue; }

    const delivery = SETTLED_ORDER_STATUSES.has(o.status) || PENDING_PAYOUT_STATUSES.has(o.status);
    const payment = inbound.get(o.inbound_tx_hash);
    const feeCovered = refund === 0n && REFUND_DONE_STATUSES.has(o.status) && o.status !== 'REFUND_SENT'
      && !o.payout_tx_hash && !refundByInbound.has(o.inbound_tx_hash) && quotedRefundDue(o, payment, network) === 0n;
    const returning = REFUND_PENDING_STATUSES.has(o.status) || (REFUND_DONE_STATUSES.has(o.status) && !feeCovered);
    if (delivery || returning || feeCovered) {
      const quote = readCheckoutQuote({
        orderId:o.order_id, walletKey:o.wallet_key, skuId:o.sku_id, openMode:o.open_mode,
        a9AmountRaw:o.a9_amount_raw, memo:o.memo, createdAt:o.created_at, expiresAt:o.expires_at,
        tonNano:o.ton_nano, checkoutQuoteJson:o.checkout_quote_json,
      });
      // Compare to the immutable per-order destination, including pre-cutover hot-wallet orders.
      verifyPayTo(payment, quote, o.order_id);
      if (quote) {
        const payToKey = addressKey(quote.payTo);
        if (payToKey) {
          quotePayToCounts[payToKey] = (quotePayToCounts[payToKey] || 0) + 1;
          if (allowedPayToSet.size && !allowedPayToSet.has(payToKey)) {
            add('QUOTE_PAYTO_UNKNOWN', `quote payTo ${payToKey} is not a configured presale hot/sale wallet`, o.order_id);
          }
        }
      }
      if (!payment || payment.order_id !== o.order_id || !payment.sender ||
          addressKey(payment.sender) !== addressKey(o.wallet_address) ||
          (delivery ? payment.decision !== 'CONFIRM' : !['REFUND','ANOMALY'].includes(payment.decision))) {
        add('INBOUND_BINDING_MISMATCH','missing or inconsistent payment record',o.order_id);
      }
      if (feeCovered) continue;
      if (delivery && (!quote || quote.network !== network ||
          quote.walletKey !== addressKey(o.wallet_address) || payment?.value_nano !== quote.payTonNano)) {
        add('INBOUND_QUOTE_MISMATCH','checkout quote or payment mismatch',o.order_id);
      }
      const final = o.status === 'COMPLETED' || (returning && o.status !== 'REFUND_PENDING' && o.status !== 'REFUND_SENT');
      const sent = ['PAYOUT_SENT', 'REFUND_SENT'].includes(o.status);
      const linked = delivery ? payoutByOrder.get(o.order_id) : refundByInbound.get(o.inbound_tx_hash);
      const p = linked?.[0];
      const amount = delivery ? a9 : refund;
      if (p) {
        // Every payout row linked to this obligation is marked tracked so the
        // obligation is counted exactly once, never once per order and again per payout.
        for (const row of linked) tracked.add(row.payout_id);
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
      if (!p && returning && payment?.decision !== 'REFUND') add('REFUND_RECORD_MISSING', 'missing refund for inbound transaction', o.order_id);
      if (!p && delivery && o.status !== 'PAYMENT_CONFIRMED') add('ORDER_PAYOUT_RECORD_MISSING', 'missing delivery', o.order_id);
      if (final && (!p?.tx_hash || p.status !== 'CONFIRMED')) {
        add(delivery ? 'ORDER_PAYOUT_NOT_FINAL' : 'REFUND_NOT_VERIFIED', 'confirmation missing', o.order_id);
      }
      if ((!final || p?.status !== 'CONFIRMED') && nowSec - Number(o.updated_at || 0) > stuckSec) {
        add(delivery ? 'ORDER_STUCK_PENDING_PAYOUT' : 'ORDER_STUCK_REFUND', 'order pending beyond threshold', o.order_id);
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
  const jobsByOrder = new Map();
  const jobs = db.prepare(`SELECT j.order_id, j.status, j.last_error,
      EXISTS (SELECT 1 FROM presale_orders o WHERE o.order_id IS j.order_id
        AND typeof(j.order_id) != 'blob') AS linked
    FROM quest_card_chest_jobs j ORDER BY j.order_id`);
  for (const job of jobs.iterate()) {
    jobsByOrder.set(job.order_id, job);
    if (job.status === 'DEAD_LETTER') {
      add('CHEST_JOB_DEAD_LETTER', `card job dead-lettered${job.last_error ? ': ' + job.last_error : ''}`, job.order_id);
    } else if (job.status === 'NEEDS_REVIEW') {
      add('CHEST_JOB_NEEDS_REVIEW', `card job needs review${job.last_error ? ': ' + job.last_error : ''}`, job.order_id);
    }
    if (!job.linked) add('CHEST_JOB_ORPHAN', 'card job has no matching order', job.order_id);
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
    orders: orderCount,
    ordersByStatus,
    payouts: payouts.length,
    payoutsByStatus,
    obligations,
    quotes: {
      payToCounts: quotePayToCounts,
      allowedPayTo: allowedPayTo.length ? allowedPayTo : null,
      inboundRecipientCheck: !hasTo ? 'UNAVAILABLE_PRESALE_INBOUND_TXS_HAS_NO_TO_COLUMN'
        : failed ? 'FAILED' : checked ? 'VERIFIED' : 'NO_RECEIPTS',
      checked, failed,
      note: '按订单快照 payTo 核对实际入账 to_address，旧库缺列时无法确认。',
    },
  };

  // D-03: reserve summary (GRAM). Missing/stale balance evidence stays
  // UNKNOWN; only a known shortfall becomes a reconciliation anomaly.
  const hot = latestHotGramFromHeartbeat(db, network, nowSec);
  let reserve;
  try {
    reserve = computeRefundReserve({ obligations, hotGramNano: hot?.gramNano ?? null, env: process.env });
  } catch (error) {
    reserve = computeRefundReserve({ obligations: null, hotGramNano: null });
    reserve.reason = error?.code || 'REFUND_RESERVE_CALC_FAILED';
  }
  if (hot && !hot.fresh) {
    reserve.status = 'UNKNOWN';
    reserve.coverage = 'UNKNOWN';
    reserve.gateOk = false;
    reserve.reason = 'HOT_WALLET_SNAPSHOT_STALE';
  }
  summary.reserve = reserve;
  if (reserve.status === 'SHORTFALL') {
    add('REFUND_RESERVE_SHORTFALL', `hot wallet GRAM shortfall ${reserve.gapGramNano} nanoGRAM (required ${reserve.requiredTotalGramNano})`, 'refund-reserve');
  } else if (reserve.status === 'GAS_FLOOR_LOW') {
    add('REFUND_RESERVE_GAS_FLOOR_LOW', `hot wallet GRAM after reserve below minimum floor (required top-up ${reserve.suggestedTopUpGramNano})`, 'refund-reserve');
  }

  // D-10: card A9 liability accounting is read-only and EXPLICITLY outside the
  // unified GRAM reserve until the owner decides the funding rules. Missing
  // card tables/columns yield UNKNOWN and keep the preset card switches off.
  let cardLiability;
  try {
    cardLiability = readCardLiability(db, { nowSec });
  } catch (error) {
    cardLiability = {
      status: 'UNKNOWN', counts: null, amounts: null, a9AtRiskRaw: null,
      reservePolicy: 'NOT_IN_UNIFIED_GRAM_RESERVE', missingTables: [],
      anomalies: [{ code: 'CARD_LIABILITY_READ_FAILED', detail: String(error?.message || error) }],
    };
  }
  summary.cardLiability = {
    status: cardLiability.status,
    counts: cardLiability.counts,
    amounts: cardLiability.amounts,
    a9AtRiskRaw: cardLiability.a9AtRiskRaw,
    reserveIncluded: false,
    reservePolicy: cardLiability.reservePolicy,
    missingTables: cardLiability.missingTables || [],
  };
  for (const issue of cardLiability.anomalies) {
    if (issue.code === 'CARD_MARKET_ORPHAN_EVENT') add(issue.code, issue.detail, issue.key);
  }
  if (cardLiability.status === 'ACTION_REQUIRED') {
    const c = cardLiability.counts;
    if (c.marketOpen > 0) add('CARD_MARKET_LIABILITY_OPEN', `card market open/refund items: ${c.marketOpen} (partial=${c.marketPartialPayment}, refundReview=${c.marketRefundReview}, refundQueue=${c.marketRefundQueueUnresolved})`, 'card-liability');
    if (c.paidIntentReview > 0) add('CARD_PAID_INTENT_REVIEW', `${c.paidIntentReview} paid card intent(s) flagged PAID_CARD_REVIEW; manual reconciliation only`, 'card-liability');
    if (c.paidIntentOverdue > 0) add('CARD_PAID_INTENT_OVERDUE', `${c.paidIntentOverdue} paid card intent(s) overdue without verification`, 'card-liability');
    if (c.stakeReview > 0) add('CARD_STAKE_REVIEW', `${c.stakeReview} stake intent(s) in REVIEW (card lock only; no A9 transfer)`, 'card-liability');
  } else if (cardLiability.status === 'UNKNOWN') {
    const partial = (cardLiability.missingTables || []).length > 0
      && CARD_LIABILITY_TABLES.some(t => hasTable(db, t));
    if (!(cardLiability.missingTables || []).length || partial) {
      add('CARD_LIABILITY_UNKNOWN', `card liability cannot be computed (${(cardLiability.missingTables || []).join(',') || cardLiability.anomalies?.[0]?.code || 'UNKNOWN'})`, 'card-liability');
    }
  }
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
    if (report.summary.reserve) console.log('  准备金:', report.summary.reserve.status, 'required', report.summary.reserve.requiredTotalGramNano, 'gap', report.summary.reserve.gapGramNano, 'topUp', report.summary.reserve.suggestedTopUpGramNano);
    if (report.summary.cardLiability) console.log('  卡类 A9 责任:', report.summary.cardLiability.status, JSON.stringify(report.summary.cardLiability.counts));
    for (const a of report.anomalies) console.log(`  [${a.code}] ${a.key} ${a.detail}`);
  }
  process.exit(report.ok ? 0 : 1);
}
