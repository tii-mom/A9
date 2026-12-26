import { ordinarySettlementIdentity } from './presale-hotwallet.mjs';
import { addressAliases } from './ton-address.mjs';

// The ordinary pilot can be enabled before Direct. A Direct cutover or
// recovery must never disable protection on the two ordinary channels.
export function protectOrdinary(env) {
  return env.A9_NETWORK === 'mainnet' && env.A9_PROTOCOL_VERSION === 'v17.5' &&
    (env.A9_ORDINARY_ORDER_GUARD === '1' || ['1','recover'].includes(env.A9_DIRECT_V1));
}

// Also valid before 0006. Do not query V3 schema here: the ordinary pilot is
// independent of Direct. Repeat this predicate in the same order/review write.
// The lease epoch is monotonic per runner; never export or log its owner.
const boundRunner = `SELECT 1 FROM runner_heartbeats h
 JOIN runner_leases l ON l.lease_key='container:'||h.runner_id
 AND length(trim(h.runner_id))>0 AND typeof(l.owner_id)='text' AND length(trim(l.owner_id))>0
 AND typeof(l.lease_until)='integer' AND l.lease_until>unixepoch() AND typeof(l.lease_epoch)='integer'
 AND l.lease_epoch>0 AND json_type(h.meta_json,'$.checkoutLeaseEpoch')='integer'
 AND l.lease_epoch=json_extract(h.meta_json,'$.checkoutLeaseEpoch')
 AND json_extract(h.meta_json,'$.checkoutRunnerVersion')='a9-v175-r4-lease-v1'
 AND NOT EXISTS (SELECT 1 FROM runner_leases other WHERE other.lease_key GLOB 'container:*'
   AND other.lease_key<>l.lease_key AND other.lease_until>=unixepoch())
 WHERE h.network='mainnet' AND h.role='payout_daemon'
 AND h.last_seen_at BETWEEN unixepoch()-120 AND unixepoch()
 AND json_extract(h.meta_json,'$.status')='ok' AND json_type(h.meta_json,'$.executeLive')='true'
 AND json_type(h.meta_json,'$.signerReady')='true'
 AND json_type(h.meta_json,'$.walletMatched')='true'
 AND json_type(h.meta_json,'$.broadcastEnabled')='true'`;
export async function ordinaryRunnerReady(db) {
  try { return Boolean(await db.prepare(boundRunner).first()); }
  catch { return false; }
}

// Only the Worker can normalize TON addresses and 32-byte chain hashes.
// Bind the exact, DB-serialized tuple back into the INSERT. Identity changes
// between the two statements therefore invalidate the evidence. All financial
// predicates and the scan for newly conflicting orders stay in the INSERT.
const identity = `json_array(previous.order_id,previous.status,previous.wallet_key,
  json_extract(previous.checkout_quote_json,'$.payTo'),i.tx_hash,i.sender,i.to_address,i.refund_to,
  p.tx_hash,p.recipient,previous.payout_tx_hash,
  (SELECT target_address FROM wallet_payment_intents WHERE intent_id='web17-pay:'||previous.order_id))`;

export async function ordinaryCheckoutConflict(db, order) {
  const result = await db.prepare(`SELECT ${identity} AS evidence FROM presale_orders previous
    JOIN presale_inbound_txs i ON i.tx_hash=previous.inbound_tx_hash AND i.order_id=previous.order_id
    JOIN presale_payouts p ON p.order_id=i.order_id AND p.inbound_tx_hash=i.tx_hash
    WHERE previous.wallet_key=? AND previous.sku_id=? AND COALESCE(previous.open_mode,'INSTANT')=?
      AND previous.status IN ('COMPLETED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')`)
    .bind(order.walletKey,order.skuId,order.openMode || 'INSTANT').all();
  if (result?.success === false || !Array.isArray(result?.results)) throw Error('ORDER_HISTORY_UNAVAILABLE');
  const verified = [];
  for (const {evidence} of result.results) {
    const [,status,walletKey,payTo,inbound,sender,destination,refundTo,payout,recipient,receipt,reviewedTarget] = JSON.parse(evidence);
    if (ordinarySettlementIdentity({walletKey,payTo,inbound,sender,destination,refundTo,payout,recipient,receipt,
          reviewedTarget,completed:status==='COMPLETED'})) verified.push(evidence);
  }
  // One additional bound value for the entire set, never an unbounded list of
  // SQL parameters. A D1 read or binding failure must never bypass the guard.
  const conflict = conflictingCheckout(order, verified);
  return {...conflict,sql:conflict.sql+' UNION ALL SELECT 1 WHERE NOT EXISTS ('+boundRunner+')'};
}

// Part of the INSERT itself, never a read-then-write decision. During review,
// two *existing* orders must not deadlock: the first verified intent wins.
// Do not infer a safe release from the browser clock, cancellation or TTL.
export function conflictingCheckout({walletKey,skuId,openMode,reviewOrderId}, verified = null) {
  // A legacy row can be missing its canonical key. Never case-fold a
  // friendly address. Only raw ASCII hex has case-insensitive identity.
  const aliases = [...new Set(addressAliases(walletKey).flatMap(x => [x,x.replace(/-/g,'+').replace(/_/g,'/')]))];
  // The synchronous SQL-only probe accepts only the original exact raw/hex
  // shape. The live writer always supplies the independently verified set.
  const linked = verified === null ? `
    length(previous.inbound_tx_hash)=64 AND length(previous.payout_tx_hash)=64
    AND previous.inbound_tx_hash NOT GLOB '*[^0-9a-fA-F]*'
    AND previous.payout_tx_hash NOT GLOB '*[^0-9a-fA-F]*'
    AND length(p.tx_hash)=64 AND p.tx_hash NOT GLOB '*[^0-9a-fA-F]*'
    AND i.sender=previous.wallet_key AND p.recipient=previous.wallet_key
    AND i.to_address=json_extract(previous.checkout_quote_json,'$.payTo')
    AND COALESCE(i.refund_to,i.sender)=p.recipient
    AND lower(previous.inbound_tx_hash) NOT IN (lower(previous.payout_tx_hash),lower(p.tx_hash))
    AND (previous.status='COMPLETED')=(lower(p.tx_hash)<>lower(previous.payout_tx_hash))`
    : `EXISTS (SELECT 1 FROM json_each(?) AS seen WHERE seen.value=${identity})`;
  const sql = `SELECT 1 FROM presale_orders previous
    WHERE (previous.wallet_key=? COLLATE NOCASE OR previous.wallet_address=? COLLATE NOCASE
      OR previous.wallet_address IN (${aliases.map(()=>'?').join(',')})
      OR json_extract(previous.checkout_quote_json,'$.walletKey')=? COLLATE NOCASE
      OR EXISTS (SELECT 1 FROM wallet_payment_intents prior
        WHERE prior.intent_id='web17-pay:'||previous.order_id AND prior.wallet_key=? COLLATE NOCASE))
      AND previous.sku_id=? AND COALESCE(previous.open_mode,'INSTANT')=?
      ${reviewOrderId ? `AND previous.order_id<>? AND EXISTS (
        SELECT 1 FROM wallet_payment_intents w WHERE w.intent_id='web17-pay:'||previous.order_id)` : ''}
      AND NOT COALESCE((
        (previous.status IN ('COMPLETED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')
           AND previous.last_error IS NULL AND previous.wallet_address=previous.wallet_key
           AND json_extract(previous.checkout_quote_json,'$.network')='mainnet'
           AND json_extract(previous.checkout_quote_json,'$.principalNano')=previous.ton_nano
           AND json_extract(previous.checkout_quote_json,'$.createdAt')=previous.created_at
           AND json_extract(previous.checkout_quote_json,'$.expiresAt')>=previous.expires_at
           AND json_extract(previous.checkout_quote_json,'$.orderId')=previous.order_id
           AND json_extract(previous.checkout_quote_json,'$.walletKey')=previous.wallet_key
           AND json_extract(previous.checkout_quote_json,'$.skuId')=previous.sku_id
           AND json_extract(previous.checkout_quote_json,'$.openMode')=previous.open_mode
           AND json_extract(previous.checkout_quote_json,'$.memo')=previous.memo
           AND json_extract(previous.checkout_quote_json,'$.baseA9Raw')=previous.a9_amount_raw
           AND (SELECT count(*) FROM presale_inbound_txs i
             WHERE i.order_id=previous.order_id OR i.memo=previous.memo)=1
           AND (SELECT count(*) FROM presale_payouts p
             WHERE p.order_id=previous.order_id OR p.inbound_tx_hash=previous.inbound_tx_hash)=1
           AND EXISTS (SELECT 1 FROM presale_inbound_txs i JOIN presale_payouts p
             ON p.order_id=i.order_id AND p.inbound_tx_hash=i.tx_hash
             WHERE i.order_id=previous.order_id AND i.tx_hash=previous.inbound_tx_hash
             AND i.memo=previous.memo AND i.anomaly_status IS NULL
             AND (${linked})
             AND i.value_nano=json_extract(previous.checkout_quote_json,'$.payTonNano')
             AND p.status='CONFIRMED' AND p.ambiguous=0 AND p.last_error IS NULL
             AND ((previous.status='COMPLETED' AND i.decision='CONFIRM' AND p.kind='A9'
               AND p.payout_id='a9:'||previous.order_id
               AND (previous.bonus_a9_raw='0' OR (previous.open_mode='BOOST' AND previous.bonus_rolled=1
                 AND previous.bonus_a9_raw NOT GLOB '*[^0-9]*' AND length(previous.bonus_a9_raw) BETWEEN 1 AND 18))
               AND p.amount=CAST(previous.a9_amount_raw+previous.bonus_a9_raw AS TEXT))
             OR (previous.status<>'COMPLETED' AND i.decision='REFUND' AND p.kind='REFUND'
               AND p.payout_id='refund:'||i.tx_hash
               AND p.amount=previous.refund_ton_nano AND CAST(p.amount AS INTEGER)>0
               AND p.amount=CAST(i.value_nano-json_extract(previous.checkout_quote_json,'$.refundFeeNano') AS TEXT)))))
        OR (previous.status IN ('CANCELLED','EXPIRED') AND previous.expires_at>0
          AND previous.inbound_tx_hash IS NULL AND previous.payout_tx_hash IS NULL
          AND previous.last_error IS NULL AND previous.memo IS NOT NULL AND previous.memo<>''
          AND EXISTS (SELECT 1 FROM presale_gram_reservations g WHERE g.order_id=previous.order_id
            AND g.status='RELEASED' AND g.release_reason='UNPAID_AFTER_GRACE'
            AND g.updated_at>previous.expires_at+3600)
          AND NOT EXISTS (SELECT 1 FROM presale_inbound_txs i
            WHERE i.order_id=previous.order_id OR i.memo=previous.memo)
          AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=previous.order_id)
          AND NOT EXISTS (SELECT 1 FROM presale_referral_credits c WHERE c.order_id=previous.order_id))
      ),0)`;
  return {sql,args:[walletKey,walletKey,...aliases,walletKey,walletKey,skuId,openMode || 'INSTANT',...(reviewOrderId?[reviewOrderId]:[]),
      ...(verified === null ? [] : [JSON.stringify(verified)])]};
}
