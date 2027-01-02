import { quotedRefundDue } from '../operator-overview.mjs';
import { addressKey } from '../ton-address.mjs';
import { liveFundsAllows } from '../live-funds.mjs';

// No payment authority is derived from URL parameters or a client-supplied surface.
// Browser origin is an additional channel restriction, never a substitute for authentication.
export function checkoutPolicy(env) {
  // D-02: the single authoritative live-funds switch is required in addition to
  // each channel's approval; without it BOTH checkout channels are closed.
  const ready = env.A9_NETWORK === 'mainnet' && env.A9_PROTOCOL_VERSION === 'v17.5'
    && env.A9_REQUIRE_RUNNER_HEARTBEAT === '1' && env.A9_PUBLIC_READ_ONLY !== '1'
    && liveFundsAllows(env);
  return {
    web: ready && env.A9_WEB_CHECKOUT_APPROVED === '1',
    mini: ready && env.A9_TELEGRAM_GRAM_CHECKOUT_APPROVED === '1',
  };
}
export function checkoutStateFresh(stateStore, nowSec) {
  const ps = stateStore?.getProtocolState?.();
  const syncedAt = Number(ps?.syncedAt);
  return ps?.dataAvailable === true && Number.isSafeInteger(syncedAt)
    && syncedAt <= nowSec * 1000 + 5000 && nowSec * 1000 - syncedAt <= 60000;
}
export function newCheckout(path, action) {
  return path === '/api/presale/period' || path === '/api/t9/rewards/claim' || path === '/api/presale/intent' || path === '/api/presale/direct-intent' || path === '/api/cards/payment-intents'
    || path === '/api/cards/fuse' || path === '/api/market/official-cap'
    || path === '/api/cards/stake-intent'
    || /^\/api\/cards\/stake-intent\/[^/]+\/signing-prepare$/.test(path)
    || path === '/api/market/listings' || /^\/api\/market\/listings\/[^/]+\/(lock|payment-prepare)$/.test(path)
    || (path === '/api/wallet/signing-review'
      && ['card_fuse','card_market','official_cap','presale','stake','card_period'].includes(action));
}

// Only run for new risk, not for order lookup, existing payments or refunds.
// This also covers a ledger change that happened after the last runner heartbeat.
export async function hasUnresolvedReceipts(db, network = null) {
  if (!db) return true;
  const row = await db.prepare(`SELECT EXISTS (
    SELECT 1 FROM presale_inbound_txs i
    LEFT JOIN presale_orders o ON i.order_id=o.order_id AND o.inbound_tx_hash=i.tx_hash
    WHERE (i.decision='ANOMALY' AND COALESCE(i.anomaly_status,'') NOT IN ('CLOSED_NO_REFUND','REFUND_QUEUED'))
       OR i.decision NOT IN ('CONFIRM','REFUND','IGNORE_DUST','OTHER_FLOW','ANOMALY')
       OR (i.decision='CONFIRM' AND (
         o.order_id IS NULL OR o.status NOT IN (
           'BOX_STORED','PAYMENT_CONFIRMED','PAYOUT_PENDING','PAYOUT_RETRY','PAYOUT_SENT',
           'PAYOUT_NEEDS_REVIEW','PAYOUT_FAILED','NEEDS_REVIEW','COMPLETED','PAID_A9'
         )
       ))
       OR (i.decision='REFUND' AND (
         o.order_id IS NULL OR o.status NOT IN (
           'REFUND_PENDING','REFUND_SENT','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE','NEEDS_REVIEW'
         )
       ))
       OR (i.decision='REFUND' AND o.status IN ('REFUND_PENDING','REFUND_SENT'))
       OR (i.anomaly_status='REFUND_QUEUED'
         AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.kind='REFUND' AND p.inbound_tx_hash=i.tx_hash))
       OR (i.decision='REFUND' AND o.status NOT IN ('REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')
         AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.kind='REFUND' AND p.inbound_tx_hash=i.tx_hash))
    UNION ALL SELECT 1 FROM presale_payouts WHERE status='NEEDS_REVIEW'
    UNION ALL SELECT 1 FROM quest_card_chest_jobs WHERE status IN ('DEAD_LETTER','NEEDS_REVIEW')
    UNION ALL SELECT 1 FROM presale_orders WHERE status IN ('PAYMENT_EXCEPTION','PAYOUT_NEEDS_REVIEW','NEEDS_REVIEW')
  ) AS blocked`).first();
  if (row?.blocked !== 0) return true;

  // Operator reconciliation permits a finalized zero-due refund without a payout row.
  // Check every finalized REFUND, including rows that already have a payout: a
  // zero-due order with any payout is an unresolved overpayment. Positive due
  // must match the exact verified payout, not merely any tx hash.
  const finalRefundCandidates = await db.prepare(`
    SELECT i.decision, i.anomaly_status, i.sender, i.value_nano, i.memo AS inbound_memo, o.*
    FROM presale_inbound_txs i
    JOIN presale_orders o ON i.order_id=o.order_id AND o.inbound_tx_hash=i.tx_hash
    WHERE i.decision='REFUND'
      AND o.status IN ('REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')
  `).all();
  if (finalRefundCandidates?.success === false || !Array.isArray(finalRefundCandidates?.results)) return true;
  for (const entry of finalRefundCandidates.results) {
    const due = quotedRefundDue(entry, {
      decision: entry.decision,
      anomaly_status: entry.anomaly_status,
      sender: entry.sender,
      value_nano: entry.value_nano,
      memo: entry.inbound_memo,
      order_id: entry.order_id,
      tx_hash: entry.inbound_tx_hash,
    }, network);
    const payoutRows = await db.prepare(`
      SELECT order_id, kind, recipient, amount, status, tx_hash, ambiguous
      FROM presale_payouts WHERE kind='REFUND' AND inbound_tx_hash=?
    `).bind(entry.inbound_tx_hash).all();
    if (payoutRows?.success === false || !Array.isArray(payoutRows?.results)) return true;
    const payouts = payoutRows.results;
    if (due === 0n) {
      if (payouts.length !== 0 || entry.payout_tx_hash != null) return true;
      continue;
    }
    if (due === null || due <= 0n || payouts.length !== 1) return true;
    const payout = payouts[0];
    if (payout.kind !== 'REFUND' || payout.order_id !== entry.order_id
        || !payout.recipient || !entry.sender
        || addressKey(payout.recipient) !== addressKey(entry.sender)
        || payout.amount !== due.toString() || payout.status !== 'CONFIRMED'
        || Number(payout.ambiguous) !== 0 || !payout.tx_hash
        || payout.tx_hash !== entry.payout_tx_hash) return true;
  }
  return false;
}
