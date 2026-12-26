import { addressAliases } from './ton-address.mjs';

// The ordinary pilot can be enabled before Direct. A Direct cutover or
// recovery must never disable protection on the two ordinary channels.
export function protectOrdinary(env) {
  return env.A9_NETWORK === 'mainnet' && env.A9_PROTOCOL_VERSION === 'v17.5' &&
    (env.A9_ORDINARY_ORDER_GUARD === '1' || ['1','recover'].includes(env.A9_DIRECT_V1));
}

// Part of the INSERT itself, never a read-then-write decision. During review,
// two *existing* orders must not deadlock: the first verified intent wins.
// Do not infer a safe release from the browser clock, cancellation or TTL.
export function conflictingCheckout({walletKey,skuId,openMode,reviewOrderId}) {
  const aliases = addressAliases(walletKey);
  const sql = `SELECT 1 FROM presale_orders previous
    WHERE (previous.wallet_key=? OR previous.wallet_address IN (${aliases.map(()=>'?').join(',')}))
      AND previous.sku_id=? AND COALESCE(previous.open_mode,'INSTANT')=?
      ${reviewOrderId ? `AND previous.order_id<>? AND EXISTS (
        SELECT 1 FROM wallet_payment_intents w WHERE w.intent_id='web17-pay:'||previous.order_id)` : ''}
      AND NOT COALESCE((
        (previous.status IN ('COMPLETED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')
           AND previous.inbound_tx_hash IS NOT NULL AND previous.payout_tx_hash IS NOT NULL
           AND EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=previous.order_id
             AND p.status='CONFIRMED' AND p.ambiguous=0
             AND p.kind=CASE WHEN previous.status='COMPLETED' THEN 'A9' ELSE 'REFUND' END)
           AND NOT EXISTS (SELECT 1 FROM presale_payouts p WHERE p.order_id=previous.order_id
             AND (p.status IS NOT 'CONFIRMED' OR p.ambiguous IS NOT 0)))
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
  return {sql,args:[walletKey,...aliases,skuId,openMode || 'INSTANT',...(reviewOrderId?[reviewOrderId]:[])]};
}
