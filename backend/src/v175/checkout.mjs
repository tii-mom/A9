// No payment authority is derived from URL parameters or a client-supplied surface.
// Browser origin is an additional channel restriction, never a substitute for authentication.
export function checkoutPolicy(env) {
  const ready = env.A9_NETWORK === 'mainnet' && env.A9_PROTOCOL_VERSION === 'v17.5'
    && env.A9_REQUIRE_RUNNER_HEARTBEAT === '1' && env.A9_PUBLIC_READ_ONLY !== '1';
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
  return path === '/api/presale/intent' || path === '/api/cards/payment-intents'
    || path === '/api/cards/fuse' || path === '/api/market/official-cap'
    || path === '/api/cards/stake-intent'
    || /^\/api\/cards\/stake-intent\/[^/]+\/signing-prepare$/.test(path)
    || path === '/api/market/listings' || /^\/api\/market\/listings\/[^/]+\/(lock|payment-prepare)$/.test(path)
    || (path === '/api/wallet/signing-review'
      && ['card_fuse','card_market','official_cap','presale','stake'].includes(action));
}

// Only run for new risk, not for order lookup, existing payments or refunds.
// This also covers a ledger change that happened after the last runner heartbeat.
export async function hasUnresolvedReceipts(db) {
  if (!db) return true;
  const row = await db.prepare(`SELECT EXISTS (
    SELECT 1 FROM presale_inbound_txs i
    LEFT JOIN presale_orders o ON i.order_id=o.order_id AND o.inbound_tx_hash=i.tx_hash
    WHERE (i.decision='ANOMALY' AND COALESCE(i.anomaly_status,'') NOT IN ('CLOSED_NO_REFUND','REFUND_QUEUED'))
       OR i.decision NOT IN ('CONFIRM','REFUND','IGNORE_DUST','OTHER_FLOW','ANOMALY')
       OR (i.decision IN ('CONFIRM','REFUND') AND o.order_id IS NULL)
       OR ((i.decision='REFUND' OR i.anomaly_status='REFUND_QUEUED')
         AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.kind='REFUND' AND p.inbound_tx_hash=i.tx_hash))
    UNION ALL SELECT 1 FROM presale_payouts WHERE status='NEEDS_REVIEW'
    UNION ALL SELECT 1 FROM quest_card_chest_jobs WHERE status IN ('DEAD_LETTER','NEEDS_REVIEW')
    UNION ALL SELECT 1 FROM presale_orders WHERE status IN ('PAYMENT_EXCEPTION','PAYOUT_NEEDS_REVIEW','NEEDS_REVIEW')
  ) AS blocked`).first();
  return row?.blocked !== 0;
}
