import {POOL_SKUS} from './paid-chest-rewards.mjs';
import { fullChainHash, ordinarySettlementIdentity } from './presale-hotwallet.mjs';
import { addressAliases, normalizeTonAddress, parseTonAddress } from './ton-address.mjs';
import { REALM_S53_SKUS, hasRewardIds, blindChestSpec, BLIND_CHEST_VERSION, SINGULARITY_SKU } from './paid-chest-rewards.mjs';
import { parseDecimalUnits } from './money.mjs';
import { vaultIdentity, vaultOrderGuard } from './vault-order-guard.mjs';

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

// A Direct v3 heartbeat predates blind boxes. Require the specific capability
// again inside the write, so a runner handover cannot race a green preflight.
// Do not replace the Direct or ordinary lease checks with this predicate.
export function blindBoxRunnerSql(skuId, {network, required, vault = false}) {
  if (!required || !blindChestSpec(skuId)) return '';
  return blindBoxHeartbeatSql(network, vault, skuId===SINGULARITY_SKU || hasRewardIds(skuId), hasRewardIds(skuId), REALM_S53_SKUS.includes(skuId),POOL_SKUS.includes(skuId));
}

export function blindBoxHeartbeatSql(network, vault = false, prism = false, realms = false, v11 = false, finite = false) {
  if (!['mainnet','testnet'].includes(network)) return 'SELECT 1 WHERE 0';
  return `SELECT 1 FROM runner_heartbeats h
    WHERE h.network='${network}' AND h.role='payout_daemon'
      AND h.last_seen_at BETWEEN unixepoch()-120 AND unixepoch()
      AND json_extract(h.meta_json,'$.status')='ok'
      AND json_type(h.meta_json,'$.executeLive')='true'
      AND json_type(h.meta_json,'$.blindBoxV3')='true'
      ${vault ? "AND json_type(h.meta_json,'$.blindBoxVaultV1')='true'" : ''}
      ${finite ? "AND json_type(h.meta_json,'$.realmF40')='true'" : ''}
      ${v11 ? "AND json_type(h.meta_json,'$.realmRewardsV11')='true'" : ''}
      ${realms ? "AND json_type(h.meta_json,'$.realmRewardsV10')='true'" : ''}
      ${prism ? "AND json_type(h.meta_json,'$.singularityT5')='true'" : ''}
      AND NOT EXISTS (SELECT 1 FROM runner_heartbeats r
        WHERE r.network=h.network AND r.role=h.role
          AND r.last_seen_at BETWEEN unixepoch()-120 AND unixepoch()
          AND json_type(r.meta_json,'$.executeLive')='true'
          AND (json_type(r.meta_json,'$.blindBoxV3') IS NOT 'true'
            ${finite ? "OR json_type(r.meta_json,'$.realmF40') IS NOT 'true'" : ''}
            ${v11 ? "OR json_type(r.meta_json,'$.realmRewardsV11') IS NOT 'true'" : ''}
            ${realms ? "OR json_type(r.meta_json,'$.realmRewardsV10') IS NOT 'true'" : ''}
            ${prism ? "OR json_type(r.meta_json,'$.singularityT5') IS NOT 'true'" : ''}
            ${vault ? "OR json_type(r.meta_json,'$.blindBoxVaultV1') IS NOT 'true'" : ''}
            OR (r.last_seen_at>=h.last_seen_at AND json_extract(r.meta_json,'$.status') IS NOT 'ok')))`;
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
  const blind = blindChestSpec(order.skuId);
  const criteria = [order.walletKey,order.skuId,order.openMode || 'INSTANT'];
  const stored = blind ? ` UNION ALL SELECT ${vaultIdentity} AS evidence,1 AS vault FROM presale_orders o
    JOIN presale_inbound_txs i ON i.tx_hash=o.inbound_tx_hash AND i.order_id=o.order_id
    WHERE o.wallet_key=? AND o.sku_id=? AND o.open_mode=? AND o.status IN ('BOX_STORED','COMPLETED')
      AND json_type(o.checkout_quote_json,'$.quantity')='integer'` : '';
  const result = await db.prepare(`SELECT ${identity} AS evidence,0 AS vault FROM presale_orders previous
    JOIN presale_inbound_txs i ON i.tx_hash=previous.inbound_tx_hash AND i.order_id=previous.order_id
    JOIN presale_payouts p ON p.order_id=i.order_id AND p.inbound_tx_hash=i.tx_hash
    WHERE previous.wallet_key=? AND previous.sku_id=? AND COALESCE(previous.open_mode,'INSTANT')=?
      AND previous.status IN ('COMPLETED','REFUNDED','REFUNDED_FREE','REFUNDED_MINUS_FEE')${stored}`)
    .bind(...criteria,...(blind ? criteria : [])).all();
  if (result?.success === false || !Array.isArray(result?.results)) throw Error('ORDER_HISTORY_UNAVAILABLE');
  const verified = [], vaultPayments = [];
  for (const {evidence,vault} of result.results) {
    if (vault) {
      const [,status,wallet,payTo,inbound,sender,destination,refundTo,receipt,review] = JSON.parse(evidence);
      const raw = value => {
        if (typeof value !== 'string' || value !== value.trim()) return null;
        const parsed = parseTonAddress(value);
        return parsed?.workchain===0 && !parsed.testOnly ? normalizeTonAddress(value) : null;
      };
      const target = raw(payTo), paid = fullChainHash(inbound), received = fullChainHash(receipt);
      if (paid && raw(wallet)===wallet && raw(sender)===wallet && target && target!==wallet &&
          target===raw(destination) && refundTo===null && (review===null || target===raw(review)) &&
          (status==='COMPLETED' ? received && received!==paid : receipt===null)) vaultPayments.push(evidence);
      continue;
    }
    const [,status,walletKey,payTo,inbound,sender,destination,refundTo,payout,recipient,receipt,reviewedTarget] = JSON.parse(evidence);
    if (ordinarySettlementIdentity({walletKey,payTo,inbound,sender,destination,refundTo,payout,recipient,receipt,
          reviewedTarget,completed:status==='COMPLETED'})) verified.push(evidence);
  }
  // One additional bound value for the entire set, never an unbounded list of
  // SQL parameters. A D1 read or binding failure must never bypass the guard.
  const conflict = conflictingCheckout(order, verified, vaultPayments);
  return {...conflict,sql:conflict.sql+' UNION ALL SELECT 1 WHERE NOT EXISTS ('+boundRunner+')'};
}

// Part of the INSERT itself, never a read-then-write decision. During review,
// two *existing* orders must not deadlock: the first verified intent wins.
// Do not infer a safe release from the browser clock, cancellation or TTL.
export function conflictingCheckout({walletKey,skuId,openMode,reviewOrderId}, verified = null, vaultPayments = []) {
  const blind = blindChestSpec(skuId);
  const base = blind ? BigInt(blind.blindRewards[0].a9Raw) : null;
  const rewards = blind ? [BLIND_CHEST_VERSION, String(base),
    String(BigInt(blind.blindRewards.at(-1).a9Raw)-base),
    JSON.stringify(blind.blindRewards.map(row=>String(BigInt(row.a9Raw)-base)))] : [];
  // Old databases have no vault tables. Only attach the extra predicate if
  // we actually observed a valid payment. A newly stored order then fails
  // closed on a stale attempt, just as a concurrently issued receipt does.
  const vault = blind && vaultPayments.length > 0;
  const vaultArgs = vault ? [walletKey,skuId,JSON.stringify([{sku:skuId, principal:String(parseDecimalUnits(blind.priceGram)),
    base:String(base),maximum:rewards[2],awards:blind.blindRewards.map(({a9Raw,rewardId})=>hasRewardIds(skuId)?{a9Raw,rewardId}:a9Raw)}]),
    JSON.stringify(vaultPayments)] : [];
  // A zero bonus is a legitimate draw only after the combined award was
  // committed. Never permit an arbitrary positive bonus on an INSTANT order.
  const settledAward = blind ? `
    json_extract(previous.checkout_quote_json,'$.chestRewardVersion')=?
    AND previous.bonus_rolled=1 AND previous.a9_amount_raw=?
    AND json_extract(previous.checkout_quote_json,'$.maxBoostA9Raw')=?
    AND previous.bonus_a9_raw IN (SELECT value FROM json_each(?))
    AND EXISTS (SELECT 1 FROM presale_order_reservations a
      WHERE a.order_id=previous.order_id AND a.sku_id=previous.sku_id AND a.bonus_status='SETTLED'
        AND a.base_a9_raw=previous.a9_amount_raw AND a.settled_bonus_raw=previous.bonus_a9_raw
        AND a.reserved_bonus_raw=json_extract(previous.checkout_quote_json,'$.maxBoostA9Raw')
        AND a.released_bonus_raw=CAST(a.reserved_bonus_raw-a.settled_bonus_raw AS TEXT))` :
    `previous.bonus_a9_raw='0' OR (previous.open_mode='BOOST' AND previous.bonus_rolled=1
       AND previous.bonus_a9_raw NOT GLOB '*[^0-9]*' AND length(previous.bonus_a9_raw) BETWEEN 1 AND 18)`;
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
  // EXCEPT removes only the exact revalidated orders inside this statement.
  // Keeping the two arms separate stays under D1's expression depth limit.
  const sql = `SELECT previous.order_id FROM presale_orders previous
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
             AND ((previous.status='COMPLETED' AND json_type(previous.checkout_quote_json,'$.quantity') IS NULL
               AND i.decision='CONFIRM' AND p.kind='A9'
               AND p.payout_id='a9:'||previous.order_id
               AND (${settledAward})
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
      ),0)
    ${vault ? `EXCEPT SELECT o.order_id FROM presale_orders o
      WHERE o.wallet_key=? AND o.sku_id=?
        AND ((json_extract(o.checkout_quote_json,'$.version')=2 AND json_type(o.checkout_quote_json,'$.entry') IS NULL)
          OR (json_extract(o.checkout_quote_json,'$.version')=3 AND json_extract(o.checkout_quote_json,'$.entry')='direct-v1'))
        AND ${vaultOrderGuard(false,hasRewardIds(skuId))}` : ''}`;
  return {sql,args:[walletKey,walletKey,...aliases,walletKey,walletKey,skuId,openMode || 'INSTANT',...(reviewOrderId?[reviewOrderId]:[]),
      ...(verified === null ? [] : [JSON.stringify(verified)]), ...rewards, ...vaultArgs]};
}
